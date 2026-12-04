/**
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

import * as PrivateTypes from './privateTypes';
import * as Types from './types';

interface InternetReachabilityCheckHandler {
  promise: Promise<void>;
  cancel: () => void;
}

export default class InternetReachability {
  private _configuration: Types.NetInfoConfiguration;
  private _listener: PrivateTypes.NetInfoInternetReachabilityChangeListener;
  private _isInternetReachable: boolean | null | undefined = undefined;
  // Ordering token of the connectivity generation currently being checked.
  // Every probe (including the periodic re-checks) reports back with the
  // token it was launched with.
  private _currentSequence: number | undefined = undefined;
  private _currentInternetReachabilityCheckHandler: InternetReachabilityCheckHandler | null =
    null;
  private _currentTimeoutHandle: ReturnType<typeof setTimeout> | null = null;

  constructor(
    configuration: Types.NetInfoConfiguration,
    listener: PrivateTypes.NetInfoInternetReachabilityChangeListener,
  ) {
    this._configuration = configuration;
    this._listener = listener;
  }

  // Update the cached reachability value without notifying the listener. This
  // is used by the synchronous `update` path: `State` folds the new value into
  // the converted snapshot and broadcasts that single coherent state itself,
  // instead of letting the callback merge into the previous `_latestState`.
  private _storeIsInternetReachable = (
    isInternetReachable: boolean | null,
  ): boolean => {
    if (this._isInternetReachable === isInternetReachable) {
      return false;
    }

    this._isInternetReachable = isInternetReachable;
    return true;
  };

  private _setIsInternetReachable = (
    isInternetReachable: boolean | null,
    sequence?: number,
  ): void => {
    if (!this._storeIsInternetReachable(isInternetReachable)) {
      return;
    }

    this._listener(
      this._isInternetReachable,
      sequence ?? this._currentSequence,
    );
  };

  private _setExpectsConnection = (
    expectsConnection: boolean | null,
    sequence?: number,
  ): void => {
    // Cancel any pending check
    if (this._currentInternetReachabilityCheckHandler !== null) {
      this._currentInternetReachabilityCheckHandler.cancel();
      this._currentInternetReachabilityCheckHandler = null;
    }
    // Cancel any pending timeout
    if (this._currentTimeoutHandle !== null) {
      clearTimeout(this._currentTimeoutHandle);
      this._currentTimeoutHandle = null;
    }

    this._currentSequence = sequence;

    if (expectsConnection && this._configuration.reachabilityShouldRun()) {
      // If we expect a connection, start the process for finding if we have one
      // Set the state to "null" if it was previously false
      if (!this._isInternetReachable) {
        this._storeIsInternetReachable(null);
      }
      // Start a network request to check for internet
      this._currentInternetReachabilityCheckHandler =
        this._checkInternetReachability(sequence);
    } else {
      // If we don't expect a connection or don't run reachability check, just change the state to "false"
      this._storeIsInternetReachable(false);
    }
  };

  private _checkInternetReachability = (
    sequence: number | undefined = this._currentSequence,
  ): InternetReachabilityCheckHandler => {
    // Capture the generation this probe belongs to so its result carries the
    // same ordering token even if a newer connectivity round started while the
    // request was in flight.
    const probeSequence = sequence;
    const controller = new AbortController();

    const responsePromise = fetch(this._configuration.reachabilityUrl, {
      headers: this._configuration.reachabilityHeaders,
      method: this._configuration.reachabilityMethod,
      cache: 'no-cache',
      signal: controller.signal,
    });

    // Create promise that will reject after the request timeout has been reached
    let timeoutHandle: ReturnType<typeof setTimeout>;
    const timeoutPromise = new Promise<Response>((_, reject): void => {
      timeoutHandle = setTimeout(
        (): void => reject('timedout'),
        this._configuration.reachabilityRequestTimeout,
      );
    });

    // Create promise that makes it possible to cancel a pending request through a reject
    // eslint-disable-next-line @typescript-eslint/no-empty-function
    let cancel: () => void = (): void => {};
    const cancelPromise = new Promise<Response>((_, reject): void => {
      cancel = (): void => reject('canceled');
    });

    const promise = Promise.race([
      responsePromise,
      timeoutPromise,
      cancelPromise,
    ])
      .then((response): Promise<boolean> => {
        return this._configuration.reachabilityTest(response);
      })
      .then((result): void => {
        this._setIsInternetReachable(result, probeSequence);
        const nextTimeoutInterval = this._isInternetReachable
          ? this._configuration.reachabilityLongTimeout
          : this._configuration.reachabilityShortTimeout;
        this._currentTimeoutHandle = setTimeout(
          this._checkInternetReachability,
          nextTimeoutInterval,
        );
      })
      .catch((error: Error | 'timedout' | 'canceled'): void => {
        if ('canceled' === error) {
          controller.abort();
        } else {
          if ('timedout' === error) {
            controller.abort();
          }

          this._setIsInternetReachable(false, probeSequence);
          this._currentTimeoutHandle = setTimeout(
            this._checkInternetReachability,
            this._configuration.reachabilityShortTimeout,
          );
        }
      })
      // Clear request timeout and propagate any errors
      .then(
        (): void => {
          clearTimeout(timeoutHandle);
        },
        (error: Error): void => {
          clearTimeout(timeoutHandle);
          throw error;
        },
      );

    return {
      promise,
      cancel,
    };
  };

  public update = (
    state: PrivateTypes.NetInfoNativeModuleState,
    sequence?: number,
  ): void => {
    if (
      typeof state.isInternetReachable === 'boolean' &&
      this._configuration.useNativeReachability
    ) {
      this._storeIsInternetReachable(state.isInternetReachable);
    } else {
      this._setExpectsConnection(state.isConnected, sequence);
    }
  };

  public currentState = (): boolean | null | undefined => {
    return this._isInternetReachable;
  };

  public tearDown = (): void => {
    // Cancel any pending check
    if (this._currentInternetReachabilityCheckHandler !== null) {
      this._currentInternetReachabilityCheckHandler.cancel();
      this._currentInternetReachabilityCheckHandler = null;
    }

    // Cancel any pending timeout
    if (this._currentTimeoutHandle !== null) {
      clearTimeout(this._currentTimeoutHandle);
      this._currentTimeoutHandle = null;
    }
  };
}
