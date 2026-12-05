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

interface InternetReachabilityProbeHandler {
  result: Promise<Types.NetInfoProbeResult>;
  cancel: () => void;
}

interface ProbeRaceResult {
  outcome: 'response' | 'timeout' | 'canceled' | 'error';
  response?: Response;
  error?: unknown;
}

const DEFAULT_QUALITY_SAMPLE_INTERVAL = 10 * 1000;
const DEFAULT_QUALITY_WINDOW_SIZE = 10;

export default class InternetReachability {
  private _configuration: Types.NetInfoConfiguration;
  private _listener: PrivateTypes.NetInfoInternetReachabilityChangeListener;
  private _qualityListener: PrivateTypes.NetInfoQualityChangeListener;
  private _isInternetReachable: boolean | null | undefined = undefined;
  private _currentInternetReachabilityCheckHandler: InternetReachabilityCheckHandler | null =
    null;
  private _currentTimeoutHandle: ReturnType<typeof setTimeout> | null = null;

  private _qualitySampleInterval: number;
  private _qualityWindowSize: number;
  private _qualityWindow: Types.NetInfoProbeResult[] = [];
  private _qualityState: Types.NetInfoQualityState = null;
  private _qualitySampleTimer: ReturnType<typeof setInterval> | null = null;
  private _currentQualityProbes = new Set<InternetReachabilityProbeHandler>();
  private _expectsQualityConnection = false;
  private _qualityNetworkType: string | null = null;
  private _isTornDown = false;

  constructor(
    configuration: Types.NetInfoConfiguration,
    listener: PrivateTypes.NetInfoInternetReachabilityChangeListener,
    qualityListener: PrivateTypes.NetInfoQualityChangeListener = (): void => {
      // no-op
    },
  ) {
    this._configuration = configuration;
    this._listener = listener;
    this._qualityListener = qualityListener;

    const configuredInterval =
      configuration.qualitySampleInterval ??
      configuration.qualityCheckInterval;
    const configuredWindowSize =
      configuration.qualityWindowSize ??
      configuration.qualityWindowLength;

    this._qualitySampleInterval =
      typeof configuredInterval === 'number' && configuredInterval > 0
        ? configuredInterval
        : DEFAULT_QUALITY_SAMPLE_INTERVAL;
    this._qualityWindowSize =
      typeof configuredWindowSize === 'number' && configuredWindowSize > 0
        ? Math.floor(configuredWindowSize)
        : DEFAULT_QUALITY_WINDOW_SIZE;
  }

  private _setIsInternetReachable = (
    isInternetReachable: boolean | null,
  ): void => {
    if (this._isInternetReachable === isInternetReachable) {
      return;
    }

    this._isInternetReachable = isInternetReachable;
    this._listener(this._isInternetReachable);
  };

  private _setExpectsConnection = (expectsConnection: boolean | null): void => {
    // A native connectivity change supersedes every pending reachability
    // check. Cancellation is recorded as its own probe outcome, not as packet
    // loss, so a noisy weak network cannot drive the loss rate to 100%.
    if (this._currentInternetReachabilityCheckHandler !== null) {
      this._currentInternetReachabilityCheckHandler.cancel();
      this._currentInternetReachabilityCheckHandler = null;
    }
    if (this._currentTimeoutHandle !== null) {
      clearTimeout(this._currentTimeoutHandle);
      this._currentTimeoutHandle = null;
    }

    this._cancelQualityProbes();

    if (expectsConnection && this._configuration.reachabilityShouldRun()) {
      // If we expect a connection, start the process for finding if we have one
      // Set the state to "null" if it was previously false
      if (!this._isInternetReachable) {
        this._setIsInternetReachable(null);
      }
      // Start a network request to check for internet
      this._currentInternetReachabilityCheckHandler =
        this._checkInternetReachability();
    } else {
      // If we don't expect a connection or don't run reachability check, just change the state to "false"
      this._setIsInternetReachable(false);
    }
  };

  private _runProbe = (): InternetReachabilityProbeHandler => {
    const controller = new AbortController();
    const startedAt = Date.now();
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let resolveCancel: (() => void) | null = null;

    const responsePromise = fetch(this._configuration.reachabilityUrl, {
      headers: this._configuration.reachabilityHeaders,
      method: this._configuration.reachabilityMethod,
      cache: 'no-cache',
      signal: controller.signal,
    }).then(
      (response): ProbeRaceResult => ({outcome: 'response', response}),
      (error): ProbeRaceResult => ({outcome: 'error', error}),
    );

    const timeoutPromise = new Promise<ProbeRaceResult>((resolve): void => {
      timeoutHandle = setTimeout((): void => {
        resolve({outcome: 'timeout'});
        controller.abort();
      }, this._configuration.reachabilityRequestTimeout);
    });

    const cancelPromise = new Promise<ProbeRaceResult>((resolve): void => {
      resolveCancel = (): void => {
        resolve({outcome: 'canceled'});
        controller.abort();
      };
    });

    const result = Promise.race([
      responsePromise,
      timeoutPromise,
      cancelPromise,
    ]).then((raceResult): Types.NetInfoProbeResult => {
      if (timeoutHandle !== null) {
        clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }

      const endedAt = Date.now();
      const latency = endedAt - startedAt;

      switch (raceResult.outcome) {
        case 'response':
          return {
            outcome: 'success',
            startedAt,
            endedAt,
            latency,
            response: raceResult.response,
          };
        case 'timeout':
          return {outcome: 'timeout', startedAt, endedAt, latency};
        case 'canceled':
          return {outcome: 'canceled', startedAt, endedAt, latency};
        default:
          return {
            outcome: 'error',
            startedAt,
            endedAt,
            latency,
            error: raceResult.error,
          };
      }
    });

    return {
      result,
      cancel: (): void => {
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
        if (resolveCancel) {
          resolveCancel();
          resolveCancel = null;
        }
      },
    };
  };

  private _computeQuality = (): Types.NetInfoQualityState => {
    if (this._qualityWindow.length < this._qualityWindowSize) {
      return null;
    }

    const totalLatency = this._qualityWindow.reduce(
      (sum, sample): number => sum + sample.latency,
      0,
    );
    const lostSamples = this._qualityWindow.reduce(
      (count, sample): number =>
        sample.outcome === 'timeout' || sample.outcome === 'error'
          ? count + 1
          : count,
      0,
    );

    return {
      latency: totalLatency / this._qualityWindow.length,
      packetLoss: lostSamples / this._qualityWindow.length,
    };
  };

  private _emitQuality = (): void => {
    this._qualityState = this._computeQuality();
    this._qualityListener(this._qualityState);
  };

  private _recordProbeResult = (result: Types.NetInfoProbeResult): void => {
    if (this._isTornDown) {
      return;
    }

    // A canceled probe never became a network observation: it was superseded
    // before a response or a timeout arrived. Keeping it out of the window is
    // what prevents native connectivity churn from looking like packet loss.
    if (result.outcome === 'canceled') {
      return;
    }

    this._qualityWindow.push(result);
    if (this._qualityWindow.length > this._qualityWindowSize) {
      this._qualityWindow.splice(
        0,
        this._qualityWindow.length - this._qualityWindowSize,
      );
    }
    this._emitQuality();
  };

  private _resetQuality = (): void => {
    const hadState = this._qualityState !== null;
    this._qualityWindow = [];
    this._qualityState = null;
    if (hadState) {
      this._qualityListener(null);
    }
  };

  private _cancelQualityProbes = (): void => {
    this._currentQualityProbes.forEach((probe): void => probe.cancel());
    this._currentQualityProbes.clear();
  };

  private _sampleQuality = (): void => {
    if (this._isTornDown || !this._expectsQualityConnection) {
      return;
    }

    // Quality samples intentionally use their own fixed-cadence probes. The
    // reachability schedule may be as slow as reachabilityLongTimeout, which
    // would make a small sliding window span many minutes and hide a trend.
    const probe = this._runProbe();
    this._currentQualityProbes.add(probe);
    probe.result.then(
      (result): void => {
        this._currentQualityProbes.delete(probe);
        this._recordProbeResult(result);
      },
      (): void => {
        this._currentQualityProbes.delete(probe);
      },
    );
  };

  private _startQualitySampling = (): void => {
    if (this._qualitySampleTimer !== null || this._isTornDown) {
      return;
    }

    this._qualitySampleTimer = setInterval(
      this._sampleQuality,
      this._qualitySampleInterval,
    );
  };

  private _stopQualitySampling = (): void => {
    if (this._qualitySampleTimer !== null) {
      clearInterval(this._qualitySampleTimer);
      this._qualitySampleTimer = null;
    }
  };

  private _setQualityConnection = (
    isConnected: boolean | null,
    type?: string,
  ): void => {
    if (isConnected !== true) {
      if (this._expectsQualityConnection) {
        this._expectsQualityConnection = false;
        this._qualityNetworkType = null;
        this._cancelQualityProbes();
        this._stopQualitySampling();
        this._resetQuality();
      }
      return;
    }

    const networkChanged =
      !this._expectsQualityConnection ||
      (type !== undefined &&
        this._qualityNetworkType !== null &&
        this._qualityNetworkType !== type);

    if (networkChanged && this._qualityWindow.length > 0) {
      this._cancelQualityProbes();
      this._resetQuality();
    }

    this._expectsQualityConnection = true;
    this._qualityNetworkType = type ?? null;
    this._startQualitySampling();
  };

  private _scheduleNextReachabilityCheck = (
    isInternetReachable: boolean,
  ): void => {
    if (this._isTornDown) {
      return;
    }

    this._currentTimeoutHandle = setTimeout(
      this._checkInternetReachability,
      isInternetReachable
        ? this._configuration.reachabilityLongTimeout
        : this._configuration.reachabilityShortTimeout,
    );
  };

  private _handleReachabilityResult = (
    isInternetReachable: boolean,
  ): void => {
    this._setIsInternetReachable(isInternetReachable);
    this._scheduleNextReachabilityCheck(this._isInternetReachable === true);
  };

  private _checkInternetReachability = (): InternetReachabilityCheckHandler => {
    const probe = this._runProbe();

    const promise = probe.result.then((result): Promise<void> | void => {
      if (result.outcome === 'canceled') {
        return;
      }

      if (result.outcome === 'success' && result.response) {
        return this._configuration.reachabilityTest(result.response).then(
          (isReachable): void => this._handleReachabilityResult(isReachable),
          (): void => this._handleReachabilityResult(false),
        );
      }

      this._handleReachabilityResult(false);
    });

    return {
      promise,
      cancel: probe.cancel,
    };
  };

  public update = (state: PrivateTypes.NetInfoNativeModuleState): void => {
    this._cancelQualityProbes();
    this._setQualityConnection(state.isConnected, state.type);

    if (
      typeof state.isInternetReachable === 'boolean' &&
      this._configuration.useNativeReachability
    ) {
      this._setIsInternetReachable(state.isInternetReachable);
    } else {
      this._setExpectsConnection(state.isConnected);
    }
  };

  public currentState = (): boolean | null | undefined => {
    return this._isInternetReachable;
  };

  public currentQuality = (): Types.NetInfoQualityState => {
    return this._qualityState;
  };

  public tearDown = (): void => {
    this._isTornDown = true;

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

    this._cancelQualityProbes();
    this._stopQualitySampling();
  };
}
