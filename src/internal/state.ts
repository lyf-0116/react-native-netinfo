/**
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

import {NativeEventSubscription} from 'react-native';
import NativeInterface from './nativeInterface';
import InternetReachability from './internetReachability';
import * as Types from './types';
import * as PrivateTypes from './privateTypes';

export default class State {
  private _nativeEventSubscription: NativeEventSubscription | null = null;
  private _subscriptions = new Set<Types.NetInfoChangeHandler>();
  private _latestState: Types.NetInfoState | null = null;
  private _internetReachability: InternetReachability;
  // Single monotonic ordering domain for every connectivity observation:
  // native pushes, fetch snapshots (tagged at dispatch) and the reachability
  // probes launched for one of those observations. Probes inherit the token of
  // the generation they check instead of using a second, incomparable counter.
  private _revisionCounter = 0;
  // Revision of the base state currently stored in `_latestState`. Reachability
  // patches do not advance it, so a late result for the current generation is
  // still accepted while an older generation's result is discarded.
  private _latestRevision = 0;

  constructor(configuration: Types.NetInfoConfiguration) {
    // Add the listener to the internet connectivity events
    this._internetReachability = new InternetReachability(
      configuration,
      this._handleInternetReachabilityUpdate,
    );

    // Add the subscription to the native events
    this._nativeEventSubscription = NativeInterface.eventEmitter.addListener(
      PrivateTypes.DEVICE_CONNECTIVITY_EVENT,
      this._handleNativeStateUpdate,
    );

    // Fetch the current state from the native module
    this._fetchCurrentState();
  }

  private _nextRevision = (): number => {
    this._revisionCounter += 1;
    return this._revisionCounter;
  };

  private _emit = (state: Types.NetInfoState): void => {
    this._subscriptions.forEach((handler): void => handler(state));
  };

  // Store and broadcast a base connectivity snapshot if its ordering token is
  // not older than the revision already committed. This is what stops a fetch
  // snapshot that was dispatched before a native push from overwriting the
  // newer state when its promise resolves.
  private _commitState = (
    state: Types.NetInfoState,
    revision: number,
  ): void => {
    if (revision < this._latestRevision) {
      return;
    }

    this._latestRevision = revision;
    this._latestState = state;
    this._emit(state);
  };

  // Feed a native-shaped observation into the reachability checker, convert it
  // to the public state shape and commit it as one coherent update. Calling
  // the reachability module before assigning the state is intentional: its
  // synchronous cache update is read by `_convertState`, and its asynchronous
  // probe results come back through `_handleInternetReachabilityUpdate`.
  private _applyNativeState = (
    state: PrivateTypes.NetInfoNativeModuleState,
    revision: number,
  ): Types.NetInfoState => {
    this._internetReachability.update(state, revision);
    const convertedState = this._convertState(state);
    this._commitState(convertedState, revision);
    return convertedState;
  };

  private _handleNativeStateUpdate = (
    state: PrivateTypes.NetInfoNativeModuleState,
  ): void => {
    // Reserve the ordering token when the push is processed so a fetch that is
    // still in flight and was dispatched earlier compares as older.
    const revision = this._nextRevision();
    this._applyNativeState(state, revision);
  };

  private _handleInternetReachabilityUpdate = (
    isInternetReachable: boolean | null | undefined,
    sequence?: number,
  ): void => {
    if (!this._latestState) {
      return;
    }

    // The token shares the State revision domain. Drop only results belonging
    // to a superseded connectivity round; the probe for the current round carries
    // the current revision and must always be applied, otherwise a late but
    // valid probe could leave the banner stuck offline forever.
    if (sequence !== undefined && sequence < this._latestRevision) {
      return;
    }

    const nextState = {
      ...this._latestState,
      isInternetReachable,
    } as Types.NetInfoState;
    this._latestState = nextState;
    this._emit(nextState);
  };

  public _fetchCurrentState = async (
    requestedInterface?: string,
  ): Promise<Types.NetInfoState> => {
    // Record the departure token before awaiting the native snapshot.
    const revision = this._nextRevision();

    const state = await NativeInterface.getCurrentState(requestedInterface);

    if (!requestedInterface) {
      // A newer native push or fetch committed while this request was in flight.
      // Return the snapshot to the caller, but never let it roll the shared
      // state or the reachability generation backwards.
      if (revision < this._latestRevision) {
        return this._convertState(state);
      }

      return this._applyNativeState(state, revision);
    }

    // Targeted interface queries resolve to their own snapshot and historically
    // also feed the reachability checker, but they never replace the shared
    // latest state or broadcast to subscribers.
    this._internetReachability.update(state, revision);
    return this._convertState(state);
  };

  private _convertState = (
    input: PrivateTypes.NetInfoNativeModuleState,
  ): Types.NetInfoState => {
    if (typeof input.isInternetReachable === 'boolean') {
      return input as Types.NetInfoState;
    } else {
      return {
        ...input,
        isInternetReachable: this._internetReachability.currentState(),
      } as Types.NetInfoState;
    }
  };

  public latest = (
    requestedInterface?: string,
  ): Promise<Types.NetInfoState> => {
    if (requestedInterface) {
      return this._fetchCurrentState(requestedInterface);
    } else if (this._latestState) {
      return Promise.resolve(this._latestState);
    } else {
      return this._fetchCurrentState();
    }
  };

  public add = (handler: Types.NetInfoChangeHandler): void => {
    // Add the subscription handler to our set
    this._subscriptions.add(handler);

    // Send it the latest data we have. This is the authoritative committed
    // snapshot, so the synchronous replay is always ordered after every state
    // already broadcast to existing handlers.
    if (this._latestState) {
      handler(this._latestState);
    }
    // When no snapshot exists yet the constructor's fetch (or an explicit
    // `fetch`/`refresh`) will commit and broadcast through the Set, which now
    // includes this handler. We deliberately do not also resolve a separate
    // fetch directly to `handler`: that replay could land after a newer native
    // broadcast and make the same handler receive the new state first and the
    // older snapshot last.
  };

  public remove = (handler: Types.NetInfoChangeHandler): void => {
    this._subscriptions.delete(handler);
  };

  public tearDown = (): void => {
    if (this._internetReachability) {
      this._internetReachability.tearDown();
    }

    if (this._nativeEventSubscription) {
      this._nativeEventSubscription.remove();
    }

    this._subscriptions.clear();
  };
}
