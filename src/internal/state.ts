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
import {
  alignObservation,
  NetworkDiagnostics,
  networkDiagnostics,
  normalizeNativeState,
} from './coherence';

export default class State {
  private _nativeEventSubscription: NativeEventSubscription | null = null;
  private _subscriptions = new Set<Types.NetInfoChangeHandler>();
  private _latestState: Types.NetInfoState | null = null;
  private _internetReachability: InternetReachability;
  // Monotonic ordering domain shared by native pushes and fetch snapshots.
  // An in-flight fetch dispatched before a newer native push must not roll the
  // committed state backwards when its promise resolves.
  private _revisionCounter = 0;
  private _latestRevision = 0;
  private readonly _diagnostics: NetworkDiagnostics;

  constructor(
    configuration: Types.NetInfoConfiguration,
    diagnostics: NetworkDiagnostics = networkDiagnostics,
  ) {
    this._diagnostics = diagnostics;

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

  // Fan a committed state out to every page. A throwing listener belongs to
  // one page and must not stop the remaining pages from receiving the update;
  // the error is recorded on the diagnostic trail instead of killing the round.
  private _emit = (state: Types.NetInfoState): void => {
    this._subscriptions.forEach((handler): void => {
      try {
        handler(state);
      } catch (error) {
        this._diagnostics.recordSubscriberError(error);
        // eslint-disable-next-line no-console
        console.error(
          '@react-native-community/netinfo: a network listener threw an error:',
          error,
        );
      }
    });
  };

  // Commit a coherent snapshot unless an older async snapshot is trying to
  // overwrite a newer revision. Returns whether the state was broadcast.
  private _commitState = (
    state: Types.NetInfoState,
    revision: number,
  ): boolean => {
    if (revision < this._latestRevision) {
      return false;
    }

    this._latestRevision = revision;
    this._latestState = state;
    this._emit(state);
    return true;
  };

  private _recordAlignment = (
    seq: number,
    raw: PrivateTypes.NetInfoNativeModuleState,
    convertedState: Types.NetInfoState,
  ): void => {
    this._diagnostics.recordDelivery(
      alignObservation(seq, raw, convertedState),
    );
  };

  private _handleNativeStateUpdate = (
    state: PrivateTypes.NetInfoNativeModuleState,
  ): void => {
    const revision = this._nextRevision();

    // Grouped observation at the system callback boundary: raw type, carrier
    // and reachability captured together for disk logging and alignment.
    const group = this._diagnostics.recordRaw(state);

    // Update the internet reachability module. Calling it before conversion is
    // intentional: its synchronous cache update is read by `_convertState`.
    this._internetReachability.update(state);

    // Convert the state from native to JS shape
    const convertedState = this._convertState(state);

    // Update the listeners
    const committed = this._commitState(convertedState, revision);
    if (committed) {
      this._recordAlignment(group.seq, state, convertedState);
    }
  };

  private _handleInternetReachabilityUpdate = (
    isInternetReachable: boolean | null | undefined,
  ): void => {
    if (!this._latestState) {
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
    // Reserve the ordering token before awaiting the native snapshot so a
    // native push processed while the request is in flight compares newer.
    const revision = this._nextRevision();

    const state = await NativeInterface.getCurrentState(requestedInterface);

    // Update the internet reachability module
    this._internetReachability.update(state);
    // Convert and store the new state
    const convertedState = this._convertState(state);
    if (!requestedInterface) {
      const group = this._diagnostics.recordRaw(state);
      const committed = this._commitState(convertedState, revision);
      if (committed) {
        this._recordAlignment(group.seq, state, convertedState);
      }
    }

    return convertedState;
  };

  private _convertState = (
    input: PrivateTypes.NetInfoNativeModuleState,
  ): Types.NetInfoState => {
    return normalizeNativeState(
      input,
      this._internetReachability.currentState(),
    );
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

    // Send it the latest data we have. The replay is the authoritative
    // committed snapshot and is therefore ordered after every broadcast that
    // already reached existing handlers.
    if (this._latestState) {
      handler(this._latestState);
    }
    // When no snapshot exists yet the constructor's fetch (or an explicit
    // fetch/refresh) commits and broadcasts through the Set, which now
    // includes this handler. We deliberately do not resolve a second, separate
    // fetch directly to `handler`: that replay could land after a newer native
    // broadcast and deliver the older snapshot last to the same page.
  };

  public remove = (handler: Types.NetInfoChangeHandler): void => {
    this._subscriptions.delete(handler);
  };

  // Apply a new configuration to the live singleton without tearing down the
  // native event bridge or the subscriber set. Subscribe/unsubscribe churn and
  // configuration updates from other pages must not orphan a page that stayed
  // mounted: only the reachability engine is replaced and the ordering domain
  // is reset, after which a fresh snapshot is fetched and broadcast.
  public reconfigure = (configuration: Types.NetInfoConfiguration): void => {
    this._internetReachability.tearDown();
    this._internetReachability = new InternetReachability(
      configuration,
      this._handleInternetReachabilityUpdate,
    );

    this._revisionCounter = 0;
    this._latestRevision = 0;
    this._latestState = null;

    this._fetchCurrentState();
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
