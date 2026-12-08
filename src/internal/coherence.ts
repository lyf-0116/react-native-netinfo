/**
 * Copyright (c) Facebook, Inc. and its affiliates.
 *
 * This source code is licensed under the MIT license found in the
 * LICENSE file in the root directory of this source tree.
 *
 * @format
 */

import type {NetInfoState} from './types';
import type {NetInfoNativeModuleState} from './privateTypes';

/**
 * One grouped system callback observation. The native layer delivers a single
 * payload per connectivity callback; the fields the reading-app pages render
 * are grouped here as `type` (raw connection type), `carrier` (operator) and
 * `reachability`, together with the WiFi signal cell (`strength`) and SSID.
 *
 * This projection is what gets persisted to disk by the verification harness
 * and compared, field by field, with the full `NetInfoState` handed to pages.
 */
export interface RawConnectivityGroup {
  /** Monotonic id shared with the delivery that was derived from this raw callback. */
  seq: number;
  /** `performance.now()` timestamp taken at the JS boundary. */
  recordedAt: number;
  /** The exact `type` string sent by the native end (`wifi`, `cellular`, `vpn`, ...). */
  type: string;
  /** Operator name from `details.carrier`, or `null` when the callback had none. */
  carrier: string | null;
  /** WiFi SSID from `details.ssid`, or `null` when the callback had none. */
  ssid: string | null;
  /** Signal cell from `details.strength` (0-100 on Android), or `null`. */
  signal: number | null;
  /** Reachability as sent by the native callback (`undefined` when omitted). */
  reachability: boolean | null | undefined;
  /**
   * Canonical underlying access hint. Some ends report a VPN network as
   * `type: 'vpn'`; others never emit the `vpn` value and keep reporting the
   * underlying `wifi`/`cellular` type. When a `vpn` payload still carries
   * access details this hint recovers the underlying transport.
   */
  accessHint: 'wifi' | 'cellular' | 'ethernet' | 'other' | 'vpn';
  /** The untouched raw payload, kept for full field-by-field alignment. */
  raw: NetInfoNativeModuleState;
}

export interface FieldComparison {
  field: string;
  match: boolean;
  rawValue: unknown;
  deliveredValue: unknown;
  /** True when the delivered value was derived by the JS layer (e.g. reachability fallback). */
  derived?: boolean;
}

export interface FieldAlignment {
  seq: number;
  matched: boolean;
  comparisons: FieldComparison[];
  mismatches: FieldComparison[];
  /**
   * The three detail cells external pages render must survive every mapping:
   * SSID, carrier/operator and signal strength. Each flag is true when the
   * raw callback carried a non-null value and the delivered state kept it.
   */
  preservedCells: {
    ssid: boolean;
    carrier: boolean;
    signal: boolean;
  };
}

export type DiagnosticsEvent =
  | {kind: 'raw'; group: RawConnectivityGroup}
  | {kind: 'delivery'; seq: number; alignment: FieldAlignment; at: number}
  | {kind: 'subscriber-error'; at: number; error: unknown};

export type DiagnosticsSink = (event: DiagnosticsEvent) => void;

const DISPLAY_CELL_KEYS = ['ssid', 'carrier', 'strength'] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readDetail(details: unknown, key: string): unknown {
  return isRecord(details) ? details[key] : undefined;
}

/**
 * Recover the underlying access family from a raw callback. This never rewrites
 * the public `type`: callers keep the exact native type (including `vpn` on
 * ends that send it) while tooling and alignment can reason about the transport
 * underneath a VPN.
 */
export function resolveAccessHint(
  rawType: string,
  details: unknown,
): RawConnectivityGroup['accessHint'] {
  if (rawType === 'wifi') {
    return 'wifi';
  }
  if (rawType === 'cellular') {
    return 'cellular';
  }
  if (rawType === 'ethernet') {
    return 'ethernet';
  }
  if (rawType === 'vpn') {
    const hasCarrier = readDetail(details, 'carrier') != null;
    const hasCellularGeneration =
      readDetail(details, 'cellularGeneration') != null;
    const hasSsid = readDetail(details, 'ssid') != null;
    if (hasCarrier || hasCellularGeneration) {
      return 'cellular';
    }
    if (hasSsid) {
      return 'wifi';
    }
    return 'vpn';
  }
  return 'other';
}

/**
 * Convert a native-shaped callback into the public `NetInfoState`.
 *
 * The mapping is deliberately field-preserving: every `details` key sent by the
 * native end (SSID, BSSID, strength, carrier, cellular generation, IP, ...) is
 * carried through untouched. The only value the JS layer may fill in is
 * `isInternetReachable` when the native callback omits it, using the current
 * reachability cache.
 */
export function normalizeNativeState(
  input: NetInfoNativeModuleState,
  reachabilityFallback: boolean | null | undefined,
): NetInfoState {
  if (typeof input.isInternetReachable === 'boolean') {
    return input as NetInfoState;
  }

  return {
    ...input,
    isInternetReachable:
      typeof reachabilityFallback === 'boolean'
        ? reachabilityFallback
        : null,
  } as NetInfoState;
}

/**
 * Build the compact grouped projection used for disk logging and alignment.
 */
export function buildRawGroup(
  seq: number,
  raw: NetInfoNativeModuleState,
  now: number = performance.now(),
): RawConnectivityGroup {
  const details = raw.details;
  const carrierValue = readDetail(details, 'carrier');
  const ssidValue = readDetail(details, 'ssid');
  const signalValue = readDetail(details, 'strength');

  return {
    seq,
    recordedAt: now,
    type: String(raw.type ?? 'unknown'),
    carrier: typeof carrierValue === 'string' ? carrierValue : null,
    ssid: typeof ssidValue === 'string' ? ssidValue : null,
    signal: typeof signalValue === 'number' ? signalValue : null,
    reachability: raw.isInternetReachable,
    accessHint: resolveAccessHint(String(raw.type ?? 'unknown'), details),
    raw,
  };
}

function valuesEqual(rawValue: unknown, deliveredValue: unknown): boolean {
  if (rawValue === deliveredValue) {
    return true;
  }
  // `null`/`undefined` are treated as the same absence for optional cells.
  if (
    (rawValue === null || rawValue === undefined) &&
    (deliveredValue === null || deliveredValue === undefined)
  ) {
    return true;
  }
  return false;
}

/**
 * Align one raw system callback with the full state delivered to a page.
 * Every top-level scalar and every `details` key from the raw payload is
 * compared, so a wrong-type or stale-carrier mapping shows up as a concrete
 * mismatch instead of an anecdotal UI report.
 */
export function alignObservation(
  seq: number,
  raw: NetInfoNativeModuleState,
  delivered: NetInfoState,
): FieldAlignment {
  const comparisons: FieldComparison[] = [];

  const compare = (
    field: string,
    rawValue: unknown,
    deliveredValue: unknown,
    derived = false,
  ): void => {
    const match = valuesEqual(rawValue, deliveredValue);
    comparisons.push({field, match, rawValue, deliveredValue, derived});
  };

  compare('type', raw.type, delivered.type);
  compare('isConnected', raw.isConnected, delivered.isConnected);
  compare(
    'isInternetReachable',
    raw.isInternetReachable,
    delivered.isInternetReachable,
    typeof raw.isInternetReachable !== 'boolean',
  );

  const rawDetails = isRecord(raw.details) ? raw.details : null;
  const deliveredDetails = isRecord(delivered.details)
    ? delivered.details
    : null;

  if (rawDetails) {
    Object.keys(rawDetails).forEach((key): void => {
      compare(
        `details.${key}`,
        rawDetails[key],
        deliveredDetails ? deliveredDetails[key] : undefined,
      );
    });
  }

  const preservedCells = {ssid: true, carrier: true, signal: true};
  DISPLAY_CELL_KEYS.forEach((key): void => {
    const rawCell = rawDetails ? rawDetails[key] : undefined;
    const hasRawCell = rawCell !== null && rawCell !== undefined;
    if (hasRawCell) {
      const comparison = comparisons.find(
        (item): boolean => item.field === `details.${key}`,
      );
      preservedCells[key === 'strength' ? 'signal' : key] = Boolean(
        comparison?.match,
      );
    }
  });

  const mismatches = comparisons.filter((item): boolean => !item.match);
  return {
    seq,
    matched: mismatches.length === 0,
    comparisons,
    mismatches,
    preservedCells,
  };
}

/**
 * Bounded in-memory diagnostic trail. The library never touches the filesystem
 * on the callback path: verification harnesses read these records and persist
 * them (JSONL/JSON) themselves, keeping the hot path allocation-light.
 */
export class NetworkDiagnostics {
  private _groups: RawConnectivityGroup[] = [];
  private _alignments: FieldAlignment[] = [];
  private _subscriberErrors: unknown[] = [];
  private _sinks = new Set<DiagnosticsSink>();
  private _seq = 0;

  constructor(private readonly _maxRecords = 5000) {}

  public nextSeq(): number {
    this._seq += 1;
    return this._seq;
  }

  public recordRaw(raw: NetInfoNativeModuleState): RawConnectivityGroup {
    const group = buildRawGroup(this.nextSeq(), raw);
    this._groups.push(group);
    if (this._groups.length > this._maxRecords) {
      this._groups.splice(0, this._groups.length - this._maxRecords);
    }
    this._emitSink({kind: 'raw', group});
    return group;
  }

  public recordDelivery(alignment: FieldAlignment): void {
    this._alignments.push(alignment);
    if (this._alignments.length > this._maxRecords) {
      this._alignments.splice(0, this._alignments.length - this._maxRecords);
    }
    this._emitSink({
      kind: 'delivery',
      seq: alignment.seq,
      alignment,
      at: performance.now(),
    });
  }

  public recordSubscriberError(error: unknown): void {
    this._subscriberErrors.push(error);
    if (this._subscriberErrors.length > this._maxRecords) {
      this._subscriberErrors.splice(0, this._subscriberErrors.length - this._maxRecords);
    }
    this._emitSink({kind: 'subscriber-error', at: performance.now(), error});
  }

  public attachSink(sink: DiagnosticsSink): () => void {
    this._sinks.add(sink);
    return (): void => {
      this._sinks.delete(sink);
    };
  }

  public reset(): void {
    this._groups = [];
    this._alignments = [];
    this._subscriberErrors = [];
    this._seq = 0;
  }

  public get groups(): readonly RawConnectivityGroup[] {
    return this._groups;
  }

  public get alignments(): readonly FieldAlignment[] {
    return this._alignments;
  }

  public get subscriberErrors(): readonly unknown[] {
    return this._subscriberErrors;
  }

  private _emitSink(event: DiagnosticsEvent): void {
    this._sinks.forEach((sink): void => {
      try {
        sink(event);
      } catch {
        // A diagnostic sink must never affect network state delivery.
      }
    });
  }
}

/** Shared diagnostic trail for the global singleton `State`. */
export const networkDiagnostics = new NetworkDiagnostics();
