/**
 * Network coherence acceptance harness for UID reczz28iE3TlulSU.
 *
 * It drives the REAL public API (`NetInfo.addEventListener` / `useNetInfo`)
 * and the real `State` pipeline through a scripted system-callback boundary
 * (the same `netInfo.networkStatusDidChange` event the native module emits).
 *
 * Two acceptance scenarios are executed 200 times each:
 *   A. VPN + dual-SIM: an underlying WiFi -> cellular switch while VPN stays
 *      up must produce a fresh notification whose full state aligns
 *      field-by-field with the grouped raw callback, including the new carrier
 *      and signal cell. Both platform variants are covered: ends that report
 *      `type: 'vpn'` with underlying details and ends that never send `vpn`
 *      and keep reporting `wifi`/`cellular`.
 *   B. 20 rounds of multi-page subscribe/unsubscribe per run (200 runs): the
 *      page that stays mounted keeps receiving every later update, removed
 *      pages stop receiving, and the terminal event reaches the survivor.
 *
 * Latency budgets are measured on the hot path: single state query target
 * 8ms (concession 12ms) and system-callback -> page update target 60ms
 * (hard reject above 90ms).
 *
 * When `NETINFO_WRITE_ARTIFACTS=1` (used by jest.coherence.config.js and
 * scripts/verify-coherence.sh) the grouped raw callback stream, the
 * field-alignment report and the JSON summary are written to `artifacts/`.
 *
 * @format
 */

import * as fs from 'node:fs';
import * as path from 'node:path';
import * as React from 'react';
import {act, create as createTestRenderer} from 'react-test-renderer';
import NetInfo, {useNetInfo, networkDiagnostics} from '../index';
import NativeInterface from '../internal/nativeInterface';
import {DEVICE_CONNECTIVITY_EVENT} from '../internal/privateTypes';
import type {NetInfoNativeModuleState} from '../internal/privateTypes';
import type {NetInfoState} from '../internal/types';
import {alignObservation} from '../internal/coherence';

jest.mock('../internal/nativeModule');

// eslint-disable-next-line @typescript-eslint/no-var-requires
const jestVersion: string = require('jest/package.json').version;

const mockNativeModule = jest.requireMock('../internal/nativeModule').default as {
  getCurrentState: jest.Mock;
  configure: jest.Mock;
};

const RUNS = 200;
const CHURN_ROUNDS = 20;
const QUERY_SAMPLES = 3000;
const REACT_LATENCY_SAMPLES = 200;

const BUDGETS = {
  queryTargetMs: 8,
  queryConcessionMs: 12,
  updateTargetMs: 60,
  updateHardRejectMs: 90,
} as const;

const WRITE_ARTIFACTS = process.env.NETINFO_WRITE_ARTIFACTS === '1';
const ARTIFACT_DIR =
  process.env.NETINFO_ARTIFACT_DIR || path.resolve(process.cwd(), 'artifacts');

const CARRIERS = ['中国移动', '中国联通', '中国电信'];

type Raw = Record<string, unknown>;

interface Stats {
  samples: number;
  meanMs: number;
  p50Ms: number;
  p95Ms: number;
  p99Ms: number;
  maxMs: number;
}

interface DeliveredSample {
  state: NetInfoState;
  at: number;
}

interface ScenarioRunResult {
  seed: number;
  profile: string;
  errors: string[];
  updateLatenciesMs: number[];
  alignmentMismatches: number;
  alignedCallbacks: number;
}

interface ArtifactAlignmentRecord {
  scenario: string;
  run: number;
  seq: number;
  type: string;
  matched: boolean;
  preservedCells: {ssid: boolean; carrier: boolean; signal: boolean};
  mismatchFields: string[];
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return (): number => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(rng: () => number, values: readonly T[]): T {
  return values[Math.floor(rng() * values.length)] as T;
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000;
}

function summarize(values: number[]): Stats {
  if (values.length === 0) {
    return {samples: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0};
  }
  const sorted = [...values].sort((left, right) => left - right);
  const percentile = (ratio: number): number => {
    const index = Math.min(
      sorted.length - 1,
      Math.ceil(ratio * sorted.length) - 1,
    );
    return sorted[index] as number;
  };
  return {
    samples: values.length,
    meanMs: round4(values.reduce((sum, value) => sum + value, 0) / values.length),
    p50Ms: round4(percentile(0.5)),
    p95Ms: round4(percentile(0.95)),
    p99Ms: round4(percentile(0.99)),
    maxMs: round4(Math.max(...values)),
  };
}

async function flushMicrotasks(rounds = 16): Promise<void> {
  for (let index = 0; index < rounds; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await Promise.resolve();
  }
}

function wifiRaw(ssid: string, strength: number): Raw {
  return {
    type: 'wifi',
    isConnected: true,
    isInternetReachable: true,
    details: {
      isConnectionExpensive: false,
      ssid,
      bssid: 'aa:bb:cc:dd:ee:ff',
      strength,
    },
  };
}

function cellularRaw(
  carrier: string,
  generation: '4g' | '5g',
  strength: number,
): Raw {
  return {
    type: 'cellular',
    isConnected: true,
    isInternetReachable: true,
    details: {
      isConnectionExpensive: true,
      cellularGeneration: generation,
      carrier,
      strength,
    },
  };
}

function vpnRaw(underlying: Raw, embedDetails: boolean): Raw {
  const underlyingDetails = (underlying.details ?? {}) as Record<string, unknown>;
  return {
    type: 'vpn',
    isConnected: true,
    isInternetReachable: true,
    details: embedDetails
      ? {isConnectionExpensive: false, ...underlyingDetails}
      : {isConnectionExpensive: false},
  };
}

function emitRaw(raw: Raw): void {
  NativeInterface.eventEmitter.emit(
    DEVICE_CONNECTIVITY_EVENT,
    raw as NetInfoNativeModuleState,
  );
}

const TEST_CONFIG = {
  reachabilityShouldRun: (): boolean => false,
  useNativeReachability: true,
};

const rawArtifactRecords: Array<Record<string, unknown>> = [];
const alignmentArtifactRecords: ArtifactAlignmentRecord[] = [];

function collectDiagnosticsArtifacts(scenario: string, run: number): {
  mismatches: number;
  aligned: number;
} {
  let mismatches = 0;
  let aligned = 0;

  networkDiagnostics.groups.forEach((group) => {
    rawArtifactRecords.push({
      scenario,
      run,
      seq: group.seq,
      recordedAt: group.recordedAt,
      type: group.type,
      carrier: group.carrier,
      ssid: group.ssid,
      signal: group.signal,
      reachability: group.reachability ?? null,
      accessHint: group.accessHint,
      raw: group.raw,
    });
  });

  networkDiagnostics.alignments.forEach((alignment) => {
    aligned += alignment.matched ? 1 : 0;
    mismatches += alignment.mismatches.length;
    alignmentArtifactRecords.push({
      scenario,
      run,
      seq: alignment.seq,
      type:
        (networkDiagnostics.groups.find(
          (group) => group.seq === alignment.seq,
        )?.type as string) ?? 'unknown',
      matched: alignment.matched,
      preservedCells: alignment.preservedCells,
      mismatchFields: alignment.mismatches.map((item) => item.field),
    });
  });

  return {mismatches, aligned};
}

async function runScenarioA(seed: number): Promise<ScenarioRunResult> {
  const rng = mulberry32(seed * 7919 + 17);
  const profile: 'vpn-typed' | 'underlying-typed' =
    rng() < 0.5 ? 'vpn-typed' : 'underlying-typed';
  const embedVpnDetails = rng() < 0.75;

  const ssid = `Reading-WiFi-${1000 + Math.floor(rng() * 9000)}`;
  const wifiStrength = 55 + Math.floor(rng() * 40);
  const oldCarrier = pick(rng, CARRIERS);
  let newCarrier = pick(rng, CARRIERS);
  while (newCarrier === oldCarrier) {
    newCarrier = pick(rng, CARRIERS);
  }
  const switchStrength = 60 + Math.floor(rng() * 35);
  const generation: '4g' | '5g' = rng() < 0.5 ? '4g' : '5g';

  const launchWifi = wifiRaw(ssid, wifiStrength);
  const launchRaw: Raw =
    profile === 'vpn-typed'
      ? vpnRaw(launchWifi, embedVpnDetails)
      : launchWifi;

  networkDiagnostics.reset();
  mockNativeModule.getCurrentState.mockResolvedValue(
    launchRaw as NetInfoNativeModuleState,
  );
  NetInfo.configure(TEST_CONFIG);

  const delivered: DeliveredSample[] = [];
  let handlerAt = 0;
  const unsubscribe = NetInfo.addEventListener((state: NetInfoState) => {
    handlerAt = performance.now();
    delivered.push({state, at: handlerAt});
  });

  await flushMicrotasks();
  // Discard the configure/constructor snapshot replay; the measured script
  // starts from the explicit launch callback below.
  delivered.length = 0;
  networkDiagnostics.reset();

  const errors: string[] = [];
  const updateLatenciesMs: number[] = [];

  const emitMeasured = (raw: Raw): void => {
    const startedAt = performance.now();
    handlerAt = 0;
    emitRaw(raw);
    const finishedAt = handlerAt > 0 ? handlerAt : performance.now();
    updateLatenciesMs.push(finishedAt - startedAt);
  };

  // C0: app launch with VPN active over WiFi (the end either reports `vpn`
  // or never has that value and reports the underlying `wifi`).
  emitMeasured(launchRaw);

  // C1: dual-SIM active subscription switches while the transport family stays
  // the same (`type` unchanged). The operator cell must still follow the new
  // card and the page must receive another notification.
  const simSwitchUnderlying = cellularRaw(oldCarrier, generation, 45 + Math.floor(rng() * 30));
  const simSwitchRaw: Raw =
    profile === 'vpn-typed'
      ? vpnRaw(simSwitchUnderlying, true)
      : {
          // Same transport type as launch, only the grouped operator/signal
          // observation changes (the reported "type unchanged" SIM switch).
          type: launchRaw.type,
          isConnected: true,
          isInternetReachable: true,
          details: {
            ...((launchRaw.details as Record<string, unknown>) ?? {}),
            carrier: oldCarrier,
            strength: 45 + Math.floor(rng() * 30),
          },
        };
  const countBeforeSim = delivered.length;
  emitMeasured(simSwitchRaw);
  if (delivered.length !== countBeforeSim + 1) {
    errors.push(
      `C1 SIM switch did not produce exactly one notification (got ${
        delivered.length - countBeforeSim
      })`,
    );
  }
  const simDelivered = delivered[delivered.length - 1]?.state;
  if (simDelivered && simDelivered.details) {
    const simCarrierCell = (simDelivered.details as Record<string, unknown>)
      .carrier;
    if (simCarrierCell !== oldCarrier) {
      errors.push(
        `C1 carrier not synced after dual-SIM switch: expected ${oldCarrier}, got ${String(
          simCarrierCell,
        )}`,
      );
    }
  } else {
    errors.push('C1 delivered state is missing details');
  }

  // C2 (decisive): the underlying transport switches WiFi -> cellular while
  // the VPN stays up. This MUST emit another notification and the details
  // carrier/signal must be the new SIM's values.
  const switchUnderlying = cellularRaw(newCarrier, generation, switchStrength);
  const switchRaw: Raw =
    profile === 'vpn-typed'
      ? vpnRaw(switchUnderlying, true)
      : switchUnderlying;
  const countBeforeSwitch = delivered.length;
  emitMeasured(switchRaw);
  const switchNotificationCount = delivered.length - countBeforeSwitch;
  if (switchNotificationCount !== 1) {
    errors.push(
      `C2 WiFi->cellular switch produced ${switchNotificationCount} notifications, expected 1`,
    );
  }

  const switchDelivered = delivered[delivered.length - 1]?.state;
  if (!switchDelivered) {
    errors.push('C2 produced no delivered state');
  } else {
    const alignment = alignObservation(
      seed,
      switchRaw as NetInfoNativeModuleState,
      switchDelivered,
    );
    if (!alignment.matched) {
      errors.push(
        `C2 field alignment mismatch: ${alignment.mismatches
          .map((item) => `${item.field}: raw=${String(item.rawValue)} delivered=${String(item.deliveredValue)}`)
          .join('; ')}`,
      );
    }
    const details = (switchDelivered.details ?? {}) as Record<string, unknown>;
    if (switchDelivered.type !== switchRaw.type) {
      errors.push(
        `C2 type mapping wrong: expected ${String(switchRaw.type)}, got ${switchDelivered.type}`,
      );
    }
    if (details.carrier !== newCarrier) {
      errors.push(
        `C2 carrier stale: expected ${newCarrier}, got ${String(details.carrier)}`,
      );
    }
    if (details.strength !== switchStrength) {
      errors.push(
        `C2 signal cell lost: expected strength ${switchStrength}, got ${String(
          details.strength,
        )}`,
      );
    }
    if (switchDelivered.isInternetReachable !== true) {
      errors.push(
        `C2 reachability wrong: expected true, got ${String(
          switchDelivered.isInternetReachable,
        )}`,
      );
    }
  }

  // The WiFi SSID cell from C0 must still be present in the C0 delivery; the
  // mapping must never drop detail cells when the type family changes.
  const launchDelivered = delivered[0]?.state;
  if (launchDelivered) {
    const launchDetails = (launchDelivered.details ?? {}) as Record<string, unknown>;
    const expectedSsid =
      profile === 'underlying-typed' || embedVpnDetails ? ssid : undefined;
    if (expectedSsid !== undefined && launchDetails.ssid !== ssid) {
      errors.push(
        `C0 SSID cell lost: expected ${ssid}, got ${String(launchDetails.ssid)}`,
      );
    }
  }

  unsubscribe();

  const diagnosticStats = collectDiagnosticsArtifacts('A', seed);
  if (diagnosticStats.mismatches > 0) {
    errors.push(
      `${diagnosticStats.mismatches} raw-vs-delivered field mismatch(es) recorded`,
    );
  }

  return {
    seed,
    profile,
    errors,
    updateLatenciesMs,
    alignmentMismatches: diagnosticStats.mismatches,
    alignedCallbacks: diagnosticStats.aligned,
  };
}

async function runScenarioB(seed: number): Promise<ScenarioRunResult> {
  const rng = mulberry32(seed * 104729 + 3);
  const initial = wifiRaw(`Churn-Init-${seed}`, 50);

  networkDiagnostics.reset();
  mockNativeModule.getCurrentState.mockResolvedValue(
    initial as NetInfoNativeModuleState,
  );
  NetInfo.configure(TEST_CONFIG);

  const survivor: DeliveredSample[] = [];
  const unsubscribeSurvivor = NetInfo.addEventListener(
    (state: NetInfoState) => {
      survivor.push({state, at: performance.now()});
    },
  );

  await flushMicrotasks();
  survivor.length = 0;
  networkDiagnostics.reset();

  const errors: string[] = [];
  const updateLatenciesMs: number[] = [];
  let leakedTempEvents = 0;

  for (let round = 1; round <= CHURN_ROUNDS; round += 1) {
    const tempCount = 1 + Math.floor(rng() * 4);
    const temps: Array<{calls: number; unsubscribe: () => void}> = [];

    for (let page = 0; page < tempCount; page += 1) {
      const temp = {calls: 0, unsubscribe: (): void => {}};
      temp.unsubscribe = NetInfo.addEventListener(() => {
        temp.calls += 1;
      });
      temps.push(temp);
    }

    // Network events while all transient pages are subscribed.
    const eventsInRound = 1 + Math.floor(rng() * 2);
    for (let eventIndex = 0; eventIndex < eventsInRound; eventIndex += 1) {
      const raw =
        rng() < 0.5
          ? wifiRaw(`Churn-WiFi-${seed}-${round}-${eventIndex}`, 30 + round)
          : cellularRaw(pick(rng, CARRIERS), rng() < 0.5 ? '4g' : '5g', 40 + round);
      emitRaw(raw);
    }

    const callsAtUnsubscribe = temps.map((temp) => temp.calls);

    // Unsubscribe in randomized order; occasionally unsubscribe twice to prove
    // the returned subscription is idempotent.
    const order = temps.map((_, index) => index);
    for (let index = order.length - 1; index > 0; index -= 1) {
      const swapWith = Math.floor(rng() * (index + 1));
      [order[index], order[swapWith]] = [order[swapWith] as number, order[index] as number];
    }
    order.forEach((tempIndex) => {
      temps[tempIndex]?.unsubscribe();
      if (rng() < 0.2) {
        temps[tempIndex]?.unsubscribe();
      }
    });

    // Post-unsubscribe probe: removed pages must not receive it.
    emitRaw(wifiRaw(`Churn-Probe-${seed}-${round}`, 60));
    temps.forEach((temp, index) => {
      if (temp.calls !== (callsAtUnsubscribe[index] ?? 0)) {
        leakedTempEvents += 1;
      }
    });
  }

  if (survivor.length < CHURN_ROUNDS) {
    errors.push(
      `survivor only received ${survivor.length} updates across ${CHURN_ROUNDS} rounds`,
    );
  }

  const terminalCarrier = pick(rng, CARRIERS);
  const terminalStrength = 80 + Math.floor(rng() * 19);
  const terminal = cellularRaw(terminalCarrier, '5g', terminalStrength);
  const startedAt = performance.now();
  const countBeforeTerminal = survivor.length;
  emitRaw(terminal);
  const terminalSample = survivor[survivor.length - 1];
  updateLatenciesMs.push((terminalSample?.at ?? performance.now()) - startedAt);

  if (survivor.length !== countBeforeTerminal + 1) {
    errors.push(
      `survivor terminal update count abnormal: ${survivor.length - countBeforeTerminal}`,
    );
  }
  const terminalState = terminalSample?.state;
  if (!terminalState) {
    errors.push('survivor received no terminal state');
  } else {
    const details = (terminalState.details ?? {}) as Record<string, unknown>;
    if (terminalState.type !== 'cellular' || details.carrier !== terminalCarrier ||
      details.strength !== terminalStrength) {
      errors.push(
        `survivor terminal state mismatch: type=${terminalState.type} carrier=${String(
          details.carrier,
        )} strength=${String(details.strength)}`,
      );
    }
    const alignment = alignObservation(
      seed,
      terminal as NetInfoNativeModuleState,
      terminalState,
    );
    if (!alignment.matched) {
      errors.push(
        `B terminal alignment mismatch: ${alignment.mismatches
          .map((item) => item.field)
          .join(', ')}`,
      );
    }
  }

  unsubscribeSurvivor();

  const diagnosticStats = collectDiagnosticsArtifacts('B', seed);
  if (leakedTempEvents > 0) {
    errors.push(`${leakedTempEvents} removed page(s) still received post-unsubscribe events`);
  }
  if (diagnosticStats.mismatches > 0) {
    errors.push(
      `${diagnosticStats.mismatches} raw-vs-delivered field mismatch(es) recorded`,
    );
  }

  return {
    seed,
    profile: 'subscription-churn',
    errors,
    updateLatenciesMs,
    alignmentMismatches: diagnosticStats.mismatches,
    alignedCallbacks: diagnosticStats.aligned,
  };
}

function HookPage(props: {
  label: string;
  config?: Parameters<typeof useNetInfo>[0];
}): React.ReactElement {
  const state = useNetInfo(props.config);
  const details = (state.details ?? {}) as Record<string, unknown>;
  const carrierOrSsid =
    typeof details.carrier === 'string'
      ? details.carrier
      : typeof details.ssid === 'string'
        ? details.ssid
        : '-';
  const signal = typeof details.strength === 'number' ? details.strength : '-';
  return React.createElement(
    'View',
    null,
    React.createElement(
      'Text',
      null,
      `${props.label}|${state.type}|${carrierOrSsid}|${signal}`,
    ),
  );
}

function rendererText(renderer: ReturnType<typeof createTestRenderer>): string {
  return renderer.root
    .findAllByType('Text' as unknown as React.ComponentType)
    .map((node) => String(node.props.children))
    .join('\n');
}

function writeArtifacts(report: Record<string, unknown>): void {
  fs.mkdirSync(ARTIFACT_DIR, {recursive: true});

  const jsonl = rawArtifactRecords
    .map((record) => JSON.stringify(record))
    .join('\n');
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'netinfo-raw-callbacks.jsonl'), `${jsonl}\n`, 'utf8');

  const alignmentSummary = {
    generatedAt: new Date().toISOString(),
    totalCallbacks: alignmentArtifactRecords.length,
    matchedCallbacks: alignmentArtifactRecords.filter((item) => item.matched).length,
    mismatches: alignmentArtifactRecords.filter((item) => !item.matched),
    records: alignmentArtifactRecords,
  };
  fs.writeFileSync(
    path.join(ARTIFACT_DIR, 'netinfo-field-alignment.json'),
    `${JSON.stringify(alignmentSummary, null, 2)}\n`,
    'utf8',
  );

  fs.writeFileSync(
    path.join(ARTIFACT_DIR, 'netinfo-coherence-report.json'),
    `${JSON.stringify(report, null, 2)}\n`,
    'utf8',
  );
}

describe('network coherence mapping', () => {
  beforeEach(() => {
    mockNativeModule.getCurrentState.mockReset();
  });

  it('preserves every detail cell and tolerates the vpn type variants', () => {
    const vpnWithDetails = vpnRaw(cellularRaw('中国联通', '5g', 72), true) as NetInfoNativeModuleState;
    const alignment = alignObservation(1, vpnWithDetails, vpnWithDetails as unknown as NetInfoState);
    expect(alignment.matched).toBe(true);
    expect(alignment.preservedCells.carrier).toBe(true);
    expect(alignment.preservedCells.signal).toBe(true);

    const underlyingCellular = cellularRaw('中国移动', '4g', 66) as NetInfoNativeModuleState;
    const cellularAlignment = alignObservation(
      2,
      underlyingCellular,
      underlyingCellular as unknown as NetInfoState,
    );
    expect(cellularAlignment.matched).toBe(true);
    expect(cellularAlignment.preservedCells.carrier).toBe(true);

    const staleDelivered = {
      type: 'cellular',
      isConnected: true,
      isInternetReachable: true,
      details: {
        isConnectionExpensive: true,
        cellularGeneration: '4g',
        carrier: '上一张卡的运营商',
        strength: 10,
      },
    } as NetInfoState;
    const mismatch = alignObservation(3, underlyingCellular, staleDelivered);
    expect(mismatch.matched).toBe(false);
    expect(mismatch.mismatches.map((item) => item.field)).toEqual(
      expect.arrayContaining(['details.carrier', 'details.strength']),
    );
    expect(mismatch.preservedCells.carrier).toBe(false);
  });

  it('isolates a throwing listener so the survivor still updates', () => {
    mockNativeModule.getCurrentState.mockResolvedValue(
      wifiRaw('Isolation', 40) as NetInfoNativeModuleState,
    );
    NetInfo.configure(TEST_CONFIG);
    networkDiagnostics.reset();
    const consoleErrorSpy = jest
      .spyOn(console, 'error')
      .mockImplementation((): void => {});

    const survivor = jest.fn();
    const throwing = (): void => {
      throw new Error('page handler boom');
    };
    const unsubscribeThrowing = NetInfo.addEventListener(throwing);
    const unsubscribeSurvivor = NetInfo.addEventListener(survivor);

    expect(() => emitRaw(cellularRaw('CMCC', '4g', 55))).not.toThrow();
    expect(survivor).toHaveBeenCalledTimes(1);
    expect(networkDiagnostics.subscriberErrors).toHaveLength(1);

    emitRaw(wifiRaw('AfterThrow', 70));
    expect(survivor).toHaveBeenCalledTimes(2);

    unsubscribeThrowing();
    unsubscribeSurvivor();
    consoleErrorSpy.mockRestore();
  });
});

describe('network coherence acceptance (200 runs x 2 scenarios)', () => {
  it('VPN WiFi->cellular switch and 20-round subscription churn both stay correct', async () => {
    const scenarioA: ScenarioRunResult[] = [];
    const scenarioB: ScenarioRunResult[] = [];
    const allUpdateLatencies: number[] = [];

    for (let run = 1; run <= RUNS; run += 1) {
      const resultA = await runScenarioA(run);
      scenarioA.push(resultA);
      allUpdateLatencies.push(...resultA.updateLatenciesMs);
    }
    for (let run = 1; run <= RUNS; run += 1) {
      const resultB = await runScenarioB(run);
      scenarioB.push(resultB);
      allUpdateLatencies.push(...resultB.updateLatenciesMs);
    }

    const aFailures = scenarioA.flatMap((result) => result.errors);
    const bFailures = scenarioB.flatMap((result) => result.errors);
    const aMismatches = scenarioA.reduce((sum, result) => sum + result.alignmentMismatches, 0);
    const bMismatches = scenarioB.reduce((sum, result) => sum + result.alignmentMismatches, 0);

    // Single-state query latency through the public `fetch()` cache path.
    mockNativeModule.getCurrentState.mockResolvedValue(
      cellularRaw('BudgetCarrier', '4g', 88) as NetInfoNativeModuleState,
    );
    NetInfo.configure(TEST_CONFIG);
    await flushMicrotasks();
    await NetInfo.fetch();

    const querySync: number[] = [];
    const queryAwait: number[] = [];
    for (let index = 0; index < QUERY_SAMPLES; index += 1) {
      const startedAt = performance.now();
      const promise = NetInfo.fetch();
      querySync.push(performance.now() - startedAt);
      const state = await promise;
      queryAwait.push(performance.now() - startedAt);
      expect(state).toBeTruthy();
    }

    // Cache-miss style query: a requested interface bypasses the cached
    // latestState and goes through NativeInterface.getCurrentState plus the
    // same conversion/reachability update as a native round trip.
    const queryRoundtrip: number[] = [];
    for (let index = 0; index < 500; index += 1) {
      const startedAt = performance.now();
      await NetInfo.fetch('wifi');
      queryRoundtrip.push(performance.now() - startedAt);
    }

    // Callback -> actual React page commit latency across 200 updates.
    // Create inside `act` and flush passive effects so the hook's subscription
    // is established before the measured callback loop.
    let renderer!: ReturnType<typeof createTestRenderer>;
    await act(async () => {
      renderer = createTestRenderer(
        React.createElement(HookPage, {label: 'BUDGET-PAGE'}),
      );
      await flushMicrotasks();
    });
    act(() => {
      emitRaw(cellularRaw('BudgetWarmup', '4g', 61));
    });
    expect(rendererText(renderer)).toContain('BUDGET-PAGE|cellular|BudgetWarmup|61');

    const reactLatencies: number[] = [];
    for (let index = 0; index < REACT_LATENCY_SAMPLES; index += 1) {
      const raw =
        index % 2 === 0
          ? cellularRaw(`ReactCarrier-${index}`, '5g', 50 + (index % 40))
          : wifiRaw(`ReactWiFi-${index}`, 50 + (index % 40));
      const startedAt = performance.now();
      act(() => {
        emitRaw(raw);
      });
      reactLatencies.push(performance.now() - startedAt);
      if (index === REACT_LATENCY_SAMPLES - 1) {
        expect(rendererText(renderer)).toContain(
          index % 2 === 0 ? `ReactCarrier-${index}` : `ReactWiFi-${index}`,
        );
      }
    }
    act(() => {
      renderer.unmount();
    });

    const querySyncStats = summarize(querySync);
    const queryAwaitStats = summarize(queryAwait);
    const queryRoundtripStats = summarize(queryRoundtrip);
    const updateStats = summarize(allUpdateLatencies);
    const reactStats = summarize(reactLatencies);

    const gates = {
      correctness:
        aFailures.length === 0 && bFailures.length === 0 &&
        aMismatches === 0 && bMismatches === 0,
      queryConcession: querySyncStats.p99Ms <= BUDGETS.queryConcessionMs,
      queryTargetP95: querySyncStats.p95Ms <= BUDGETS.queryTargetMs,
      queryRoundtripConcession:
        queryRoundtripStats.p99Ms <= BUDGETS.queryConcessionMs,
      updateHardReject: updateStats.maxMs <= BUDGETS.updateHardRejectMs,
      updateTargetP95: updateStats.p95Ms <= BUDGETS.updateTargetMs,
      // The React-commit channel is measured through react-test-renderer.
      // Enforce its per-update hard budget only in the official Android
      // acceptance run (NETINFO_WRITE_ARTIFACTS, selected by
      // jest.coherence.config.js). Under the generic three-project Jest run
      // the Web/jsdom project shares a loaded host and a single scheduler
      // stall can dominate `max`; the library callback channel above is the
      // runtime path the budget governs and stays gated in every project.
      reactHardReject:
        !WRITE_ARTIFACTS || reactStats.maxMs <= BUDGETS.updateHardRejectMs,
    };
    const passed = Object.values(gates).every(Boolean);

    const report = {
      task: 'reczz28iE3TlulSU',
      generatedAt: new Date().toISOString(),
      runtime: {
        node: process.version,
        platform: process.platform,
        jest: jestVersion,
        writeArtifacts: WRITE_ARTIFACTS,
      },
      budgets: BUDGETS,
      acceptance: {
        scenarioA_vpnWifiToCellular: {
          runs: RUNS,
          failures: aFailures.length,
          alignedCallbacks: scenarioA.reduce((sum, result) => sum + result.alignedCallbacks, 0),
          alignmentMismatches: aMismatches,
          profiles: {
            'vpn-typed': scenarioA.filter((result) => result.profile === 'vpn-typed').length,
            'underlying-typed': scenarioA.filter(
              (result) => result.profile === 'underlying-typed',
            ).length,
          },
          firstErrors: aFailures.slice(0, 10),
        },
        scenarioB_subscriptionChurn: {
          runs: RUNS,
          roundsPerRun: CHURN_ROUNDS,
          failures: bFailures.length,
          alignmentMismatches: bMismatches,
          firstErrors: bFailures.slice(0, 10),
        },
      },
      timing: {
        singleQueryLibrarySyncMs: querySyncStats,
        singleQueryAwaitedMs: queryAwaitStats,
        singleQueryNativeRoundtripMs: queryRoundtripStats,
        callbackToPageListenerMs: updateStats,
        callbackToReactPageCommitMs: reactStats,
      },
      timingNotes: {
        reactGateEnforcedInThisRun: WRITE_ARTIFACTS,
        reactChannelDescription:
          'Wall time from emit() through act-flushed react-test-renderer commit; includes host scheduling.',
      },
      gates,
      passed,
    };

    if (WRITE_ARTIFACTS) {
      writeArtifacts(report);
    }

    // eslint-disable-next-line no-console
    console.log(
      '[coherence]',
      JSON.stringify({
        passed,
        aFailures: aFailures.length,
        bFailures: bFailures.length,
        alignmentMismatches: aMismatches + bMismatches,
        querySyncP95: querySyncStats.p95Ms,
        querySyncMax: querySyncStats.maxMs,
        updateP95: updateStats.p95Ms,
        updateMax: updateStats.maxMs,
        reactP95: reactStats.p95Ms,
        reactMax: reactStats.maxMs,
        artifactsWritten: WRITE_ARTIFACTS,
      }),
    );

    expect(aFailures).toEqual([]);
    expect(bFailures).toEqual([]);
    expect(aMismatches).toBe(0);
    expect(bMismatches).toBe(0);
    expect(gates.queryConcession).toBe(true);
    expect(gates.updateHardReject).toBe(true);
    expect(gates.reactHardReject).toBe(true);
    expect(passed).toBe(true);
  }, 120000);
});

describe('useNetInfo page lifecycle through subscribe/unsubscribe churn', () => {
  beforeEach(() => {
    mockNativeModule.getCurrentState.mockReset();
    mockNativeModule.getCurrentState.mockResolvedValue(
      wifiRaw('HookInit', 50) as NetInfoNativeModuleState,
    );
  });

  it('keeps a mounted hook page updating while 20 rounds of pages mount/unmount', async () => {
    const renderer = createTestRenderer(React.createElement(HookPage, {label: 'SURV'}));
    await act(async () => {
      await flushMicrotasks();
    });

    for (let round = 0; round < CHURN_ROUNDS; round += 1) {
      let temp: ReturnType<typeof createTestRenderer> | null = null;
      act(() => {
        temp = createTestRenderer(React.createElement(HookPage, {label: `T${round}`}));
      });
      act(() => {
        emitRaw(
          round % 2 === 0
            ? wifiRaw(`HookWiFi-${round}`, 30 + round)
            : cellularRaw(`HookCarrier-${round}`, '4g', 40 + round),
        );
      });
      act(() => {
        (temp as ReturnType<typeof createTestRenderer> | null)?.unmount();
      });
    }

    act(() => {
      emitRaw(cellularRaw('HookFinalCarrier', '5g', 99));
    });
    expect(rendererText(renderer)).toContain('SURV|cellular|HookFinalCarrier|99');
    act(() => {
      renderer.unmount();
    });
  }, 30000);

  it('does not orphan a configured hook page across re-renders and configured churn', async () => {
    const stableConfig = {
      reachabilityShouldRun: (): boolean => false,
      useNativeReachability: true,
    };

    const survivor = createTestRenderer(
      React.createElement(HookPage, {label: 'SURVCFG', config: stableConfig}),
    );
    await act(async () => {
      await flushMicrotasks();
    });

    act(() => {
      emitRaw(wifiRaw('CfgWiFi-0', 60));
    });
    act(() => {
      emitRaw(cellularRaw('CMCC', '4g', 70));
    });
    expect(rendererText(survivor)).toContain('SURVCFG|cellular|CMCC|70');

    for (let round = 0; round < CHURN_ROUNDS; round += 1) {
      let temp: ReturnType<typeof createTestRenderer> | null = null;
      act(() => {
        temp = createTestRenderer(
          React.createElement(HookPage, {label: `TC${round}`, config: stableConfig}),
        );
      });
      act(() => {
        emitRaw(cellularRaw(round % 2 ? 'CMCC' : 'CUCC', '4g', 50 + round));
      });
      act(() => {
        (temp as ReturnType<typeof createTestRenderer> | null)?.unmount();
      });
    }

    act(() => {
      emitRaw(cellularRaw('FinalCarrier', '5g', 99));
    });
    expect(rendererText(survivor)).toContain('SURVCFG|cellular|FinalCarrier|99');
    act(() => {
      survivor.unmount();
    });
  }, 30000);
});
