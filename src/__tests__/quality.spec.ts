/**
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

import fetchMock from 'jest-fetch-mock';
import InternetReachability from '../internal/internetReachability';
import DEFAULT_CONFIGURATION from '../internal/defaultConfiguration';
import type {NetInfoNativeModuleState} from '../internal/privateTypes';
import {NetInfoStateType, NetInfoQualityState} from '../internal/types';

fetchMock.enableMocks();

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

async function flushMicrotasks(rounds = 20): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
}

const onlineCellular: NetInfoNativeModuleState = {
  type: NetInfoStateType.cellular,
  isConnected: true,
  isInternetReachable: true,
  details: {
    isConnectionExpensive: true,
    cellularGeneration: null,
    carrier: null,
  },
};

beforeEach(() => {
  jest.useFakeTimers();
  fetchMock.resetMocks();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('network quality measurement', () => {
  it('stays null until the whole sliding window is filled', async () => {
    const qualityListener = jest.fn<void, [NetInfoQualityState]>();
    const reachability = new InternetReachability(
      {
        ...DEFAULT_CONFIGURATION,
        useNativeReachability: true,
        qualitySampleInterval: 1000,
        qualityWindowSize: 3,
      },
      jest.fn(),
      qualityListener,
    );

    reachability.update(onlineCellular);
    fetchMock.mockImplementation(
      () => Promise.resolve(new Response(null, {status: 204})),
    );

    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(qualityListener).toHaveBeenLastCalledWith(null);

    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(qualityListener).toHaveBeenLastCalledWith(null);

    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(qualityListener).toHaveBeenLastCalledWith({
      latency: 0,
      packetLoss: 0,
    });

    reachability.tearDown();
  });

  it('excludes canceled probes from loss', async () => {
    const qualityListener = jest.fn<void, [NetInfoQualityState]>();
    const reachability = new InternetReachability(
      {
        ...DEFAULT_CONFIGURATION,
        useNativeReachability: true,
        reachabilityRequestTimeout: 600000,
        qualitySampleInterval: 1000,
        qualityWindowSize: 2,
      },
      jest.fn(),
      qualityListener,
    );

    const probes: Array<Deferred<Response>> = [];
    fetchMock.mockImplementation(() => {
      const probe = deferred<Response>();
      probes.push(probe);
      return probe.promise;
    });

    reachability.update(onlineCellular);
    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(probes).toHaveLength(1);

    // Probe 1 is canceled by a native update. Probe 2 succeeds and contributes
    // one sample; the cancellation must not look like packet loss.
    reachability.update(onlineCellular);
    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(probes).toHaveLength(2);
    probes[1].resolve(new Response(null, {status: 204}));
    await flushMicrotasks();
    expect(qualityListener).toHaveBeenLastCalledWith(null);

    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(probes).toHaveLength(3);
    probes[2].resolve(new Response(null, {status: 204}));
    await flushMicrotasks();

    expect(qualityListener).toHaveBeenLastCalledWith({
      latency: 0,
      packetLoss: 0,
    });

    reachability.tearDown();
  });

  it('counts timeouts as loss', async () => {
    const qualityListener = jest.fn<void, [NetInfoQualityState]>();
    const reachability = new InternetReachability(
      {
        ...DEFAULT_CONFIGURATION,
        useNativeReachability: true,
        reachabilityRequestTimeout: 500,
        qualitySampleInterval: 1000,
        qualityWindowSize: 2,
      },
      jest.fn(),
      qualityListener,
    );

    reachability.update(onlineCellular);
    fetchMock.mockImplementation(
      () => new Promise<Response>((): void => {}),
    );

    jest.advanceTimersByTime(1000);
    jest.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(qualityListener).toHaveBeenLastCalledWith(null);

    jest.advanceTimersByTime(500);
    jest.advanceTimersByTime(500);
    await flushMicrotasks();
    expect(qualityListener).toHaveBeenLastCalledWith({
      latency: 500,
      packetLoss: 1,
    });

    reachability.tearDown();
  });

  it('samples on a fixed cadence instead of the reachability long timeout', async () => {
    const qualityListener = jest.fn<void, [NetInfoQualityState]>();
    const reachability = new InternetReachability(
      {
        ...DEFAULT_CONFIGURATION,
        useNativeReachability: true,
        reachabilityLongTimeout: 60000,
        qualitySampleInterval: 1000,
        qualityWindowSize: 5,
      },
      jest.fn(),
      qualityListener,
    );

    reachability.update(onlineCellular);
    fetchMock.mockImplementation(
      () => Promise.resolve(new Response(null, {status: 204})),
    );

    jest.advanceTimersByTime(5000);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(5);

    reachability.tearDown();
  });

  it('does not keep probing after tearDown', async () => {
    const reachability = new InternetReachability(
      {
        ...DEFAULT_CONFIGURATION,
        useNativeReachability: true,
        qualitySampleInterval: 100,
        qualityWindowSize: 5,
      },
      jest.fn(),
    );

    reachability.update(onlineCellular);
    fetchMock.mockImplementation(() => deferred<Response>().promise);

    jest.advanceTimersByTime(100);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    reachability.tearDown();
    jest.advanceTimersByTime(1000);
    await flushMicrotasks();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
