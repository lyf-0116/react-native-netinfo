/**
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

import fetchMock from 'jest-fetch-mock';
import NetInfo from '../index';
import State from '../internal/state';
import NativeInterface from '../internal/nativeInterface';
import DEFAULT_CONFIGURATION from '../internal/defaultConfiguration';
import {DEVICE_CONNECTIVITY_EVENT} from '../internal/privateTypes';
import {NetInfoStateType} from '../internal/types';
import type {NetInfoNativeModuleState} from '../internal/privateTypes';

fetchMock.enableMocks();
jest.mock('../internal/nativeModule');
const mockNativeModule = jest.requireMock('../internal/nativeModule').default;

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res): void => {
    resolve = res;
  });
  return {promise, resolve};
}

async function flushMicrotasks(rounds = 30): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
}

const onlineWifi: NetInfoNativeModuleState = {
  type: NetInfoStateType.wifi,
  isConnected: true,
  isInternetReachable: true,
  details: {
    isConnectionExpensive: false,
    ssid: 'Home',
    bssid: '00:00:00:00:00:00',
    strength: 80,
    ipAddress: '192.168.1.10',
    subnet: '255.255.255.0',
    frequency: 2437,
    linkSpeed: 144,
    rxLinkSpeed: 144,
    txLinkSpeed: 144,
  },
};

const onlineWifiWithoutReachability: NetInfoNativeModuleState = {
  type: NetInfoStateType.wifi,
  isConnected: true,
  details: {
    isConnectionExpensive: false,
    ssid: 'Home',
    bssid: null,
    strength: null,
    ipAddress: null,
    subnet: null,
    frequency: null,
    linkSpeed: null,
    rxLinkSpeed: null,
    txLinkSpeed: null,
  },
};

const airplaneMode: NetInfoNativeModuleState = {
  type: NetInfoStateType.none,
  isConnected: false,
  isInternetReachable: false,
  details: null,
};

const airplaneModeWithoutReachability: NetInfoNativeModuleState = {
  type: NetInfoStateType.none,
  isConnected: false,
  details: null,
};

const reachabilityConfig = {
  ...DEFAULT_CONFIGURATION,
  useNativeReachability: false,
  reachabilityTest: (response: Response): Promise<boolean> =>
    Promise.resolve(response.status === 204),
  reachabilityRequestTimeout: 600000,
  reachabilityShortTimeout: 600000,
  reachabilityLongTimeout: 600000,
};

interface StateInternals {
  _handleNativeStateUpdate(state: NetInfoNativeModuleState): void;
  _handleInternetReachabilityUpdate(
    isInternetReachable: boolean | null | undefined,
    sequence?: number,
  ): void;
  tearDown(): void;
}

afterEach(() => {
  mockNativeModule.getCurrentState.mockReset();
  mockNativeModule.getCurrentState.mockResolvedValue(onlineWifi);
  fetchMock.resetMocks();
  NetInfo.configure({});
});

describe('state sequence ordering', () => {
  it('does not let a fetch snapshot older than an in-flight native push overwrite the new state', async () => {
    const initialSnapshot = deferred<NetInfoNativeModuleState>();
    mockNativeModule.getCurrentState.mockImplementation(
      () => initialSnapshot.promise,
    );

    NetInfo.configure({});
    const listener = jest.fn();
    NetInfo.addEventListener(listener);

    NativeInterface.eventEmitter.emit(DEVICE_CONNECTIVITY_EVENT, airplaneMode);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(airplaneMode);

    // The initial fetch resolves late with the pre-airplane online snapshot.
    initialSnapshot.resolve(onlineWifi);
    await flushMicrotasks();

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(airplaneMode);
  });

  it('delivers a native event as one coherent state without a stale-base reachability callback', async () => {
    mockNativeModule.getCurrentState.mockResolvedValue(onlineWifi);

    NetInfo.configure({});
    const listener = jest.fn();
    NetInfo.addEventListener(listener);
    await flushMicrotasks();
    listener.mockClear();

    NativeInterface.eventEmitter.emit(DEVICE_CONNECTIVITY_EVENT, airplaneMode);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith(airplaneMode);
  });

  it('replays the committed latest snapshot once to a late subscriber', async () => {
    mockNativeModule.getCurrentState.mockResolvedValue(onlineWifi);

    NetInfo.configure({});
    await NetInfo.fetch();

    const listener = jest.fn();
    const unsubscribe = NetInfo.addEventListener(listener);

    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(onlineWifi);

    unsubscribe();
  });

  it('keeps probe results in the shared sequence domain and never wedges offline', async () => {
    const probes: Array<Deferred<Response>> = [];
    fetchMock.mockImplementation(() => {
      const probe = deferred<Response>();
      probes.push(probe);
      return probe.promise;
    });
    mockNativeModule.getCurrentState.mockResolvedValue(
      onlineWifiWithoutReachability,
    );

    NetInfo.configure(reachabilityConfig);
    const listener = jest.fn();
    NetInfo.addEventListener(listener);
    await flushMicrotasks();
    listener.mockClear();
    probes.length = 0;

    // Connected round: the native push commits a "checking" state and launches
    // the probe for this generation.
    NativeInterface.eventEmitter.emit(
      DEVICE_CONNECTIVITY_EVENT,
      onlineWifiWithoutReachability,
    );
    expect(listener).toHaveBeenLastCalledWith({
      ...onlineWifiWithoutReachability,
      isInternetReachable: null,
    });

    probes[0].resolve(new Response(null, {status: 204}));
    await flushMicrotasks();
    expect(listener).toHaveBeenLastCalledWith({
      ...onlineWifiWithoutReachability,
      isInternetReachable: true,
    });

    // Airplane mode turns connectivity off immediately.
    NativeInterface.eventEmitter.emit(
      DEVICE_CONNECTIVITY_EVENT,
      airplaneModeWithoutReachability,
    );
    expect(listener).toHaveBeenLastCalledWith({
      ...airplaneModeWithoutReachability,
      isInternetReachable: false,
    });

    // Connectivity returns: a new generation starts with a fresh probe.
    NativeInterface.eventEmitter.emit(
      DEVICE_CONNECTIVITY_EVENT,
      onlineWifiWithoutReachability,
    );
    expect(listener).toHaveBeenLastCalledWith({
      ...onlineWifiWithoutReachability,
      isInternetReachable: null,
    });
    const currentProbe = probes[probes.length - 1];
    expect(currentProbe).toBeDefined();

    // Any late results from superseded probes must not roll the state back...
    probes.slice(0, -1).forEach((probe): void => {
      probe.resolve(new Response(null, {status: 500}));
    });
    // ...while the current generation's successful probe is applied even
    // though it arrives after the base commit.
    currentProbe.resolve(new Response(null, {status: 204}));
    await flushMicrotasks();

    expect(listener).toHaveBeenLastCalledWith({
      ...onlineWifiWithoutReachability,
      isInternetReachable: true,
    });
  });

  it('drops an older-generation probe callback but accepts the current generation token', async () => {
    mockNativeModule.getCurrentState.mockResolvedValue(onlineWifi);
    fetchMock.mockImplementation(() => deferred<Response>().promise);

    const state = new State(reachabilityConfig);
    const listener = jest.fn();
    state.add(listener);
    await flushMicrotasks();
    listener.mockClear();

    const internals = state as unknown as StateInternals;

    // Commit a reconnect generation directly (revision 2 after the initial
    // fetch's revision 1).
    internals._handleNativeStateUpdate(onlineWifiWithoutReachability);
    listener.mockClear();

    // A late probe carrying the previous generation's token is discarded.
    internals._handleInternetReachabilityUpdate(false, 1);
    expect(listener).not.toHaveBeenCalled();

    // The current generation's probe result carries the matching token and is
    // applied: this is the case that a cross-counter "drop old sequence"
    // implementation would wrongly reject, leaving the banner offline.
    internals._handleInternetReachabilityUpdate(true, 2);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenLastCalledWith({
      ...onlineWifiWithoutReachability,
      isInternetReachable: true,
    });

    state.tearDown();
  });
});
