import fs from 'fs';
import path from 'path';
import type {
  BehaviorIntelligence,
  CandleProvider,
  DataIntegrityReport,
  HardFilterStatus,
  OpportunityState,
  ShadowAmbiguityCode,
  ShadowAmbiguityEvent,
  ShadowContinuityMetadata,
  ShadowDataCompletenessStatus,
  ShadowDataGapReason,
  ShadowDataGapRecord,
  ShadowEntryEventStatus,
  ShadowManagedStatus,
  ShadowObservationRecord,
  ShadowOutcomeBucketStats,
  ShadowPendingCommitSummary,
  ShadowPendingWalCommitSummary,
  ShadowPersistenceHealth,
  ShadowPersistenceState,
  ShadowPopulation,
  ShadowPopulationGapWindow,
  ShadowPopulationSummary,
  ShadowStructuralStatus,
  ShadowSummaryReport,
  ShadowTransitionReason,
  TradePlan,
  TradePlanMarket,
  ZecIntelligenceRadar,
} from '../src/types/trading.ts';

export const SHADOW_SCHEMA_VERSION = 1 as const;
export const FIFTEEN_MIN_MS = 900_000;
export const ENTRY_VALIDITY_MS = 90 * 60_000; // 6 x 15m closed bars
export const OBSERVATION_HORIZON_MS = 48 * 3_600_000; // 192 x 15m closed bars
export const SHADOW_CLOCK_SKEW_BUFFER_MS = 15_000;
export const MATERIAL_LEVEL_SHIFT_PCT = 0.0045;
export const MAX_TERMINAL_ACTIVE_RECORDS = 300;
export const MAX_ARCHIVE_LINES = 5000;
export const MAX_ARCHIVE_BYTES = 5 * 1024 * 1024;
export const MAX_PENDING_CYCLES = 16;
export const MAX_DATA_GAPS = 200;
const MAX_PENDING_NON_BINANCE_SLOTS = 64;
export const MAX_PENDING_OVERFLOW_EXACT_TIMESTAMPS = 1024;

export interface ShadowEvalCandle {
  timestamp: number;
  closeTime?: number;
  open: number;
  high: number;
  low: number;
  close: number;
  provider?: CandleProvider;
}

export interface ShadowSnapshotInput {
  closedRaw15m: ShadowEvalCandle[];
  latestClosed15m: ShadowEvalCandle & { isoTime?: string };
  behaviorIntelligence: BehaviorIntelligence;
  hardFilter: HardFilterStatus;
  zecRadar: ZecIntelligenceRadar;
  dataIntegrity?: DataIntegrityReport;
  spotCvdObserved: boolean;
  hasActiveLiveTrade: boolean;
  evalNow?: number;
  candlesAlreadySkewConfirmed?: boolean;
}

interface PersistedShadowStoreV1 {
  schemaVersion: 1;
  updatedAt: string;
  archivedTerminalCount: number;
  activeObservations: ShadowObservationRecord[];
  recentTerminalObservations: ShadowObservationRecord[];
  commitSeq?: number;
  recoveredArchiveIds?: string[];
  lastCommittedCycleCandleOpenTs?: number | null;
  lastCommittedCycleCandleCloseTs?: number | null;
  dataGaps?: ShadowDataGapRecord[];
  totalGapEvents?: number;
  totalMissingCycles?: number;
  totalOverflowDroppedCycles?: number;
  continuityDegraded?: boolean;
  continuityDegradedReasons?: string[];
  pendingNonBinanceInterruption?: boolean;
  pendingNonBinanceCandleOpenTs?: number[];
}

interface ShadowPendingCycleEntry {
  candleOpenTs: number;
  candleCloseTs: number;
  snapshot: ShadowSnapshotInput;
}

type InternalShadowDataGapRecord = ShadowDataGapRecord & {
  /** Witness interior dropped timestamp proving non-alignment when overflow endpoints align to the anchor grid. */
  overflowNonAlignedSampleOpenTs?: number;
};

interface ShadowPendingOverflow {
  count: number;
  firstDroppedOpenTs: number;
  lastDroppedOpenTs: number;
  /** True when disjoint drops spanning an unrecorded gap were coalesced at the bucket cap. */
  mergedSpan?: boolean;
  /** Exact dropped candleOpenTs values tracked up to MAX_PENDING_OVERFLOW_EXACT_TIMESTAMPS for exact-once accounting. */
  droppedTimestamps?: number[];
  /** True once exact timestamp deduplication exceeded MAX_PENDING_OVERFLOW_EXACT_TIMESTAMPS; count is a lower bound. */
  exactTrackingCapped?: boolean;
  /** Witness dropped timestamp in this bucket whose offset from firstDroppedOpenTs is not a multiple of FIFTEEN_MIN_MS. */
  nonAlignedSampleOpenTs?: number;
}

interface ShadowCycleCommitMeta {
  cycleCandleOpenTs: number | null;
  cycleCandleCloseTs: number | null;
  dataGaps: ShadowDataGapRecord[];
  totalGapEvents: number;
  totalMissingCycles: number;
  totalOverflowDroppedCycles: number;
  extraContinuityDegradedReasons?: string[];
}

interface ShadowPendingCommitInternal {
  activeObservations: ShadowObservationRecord[];
  recentTerminalObservations: ShadowObservationRecord[];
  lastCycleCandleOpenTs: number | null;
  lastCycleCandleCloseTs: number | null;
}

interface ShadowPendingWalState {
  commitSeq: number;
  activeObservations: ShadowObservationRecord[];
  recentTerminalObservations: ShadowObservationRecord[];
  archivedTerminalCount: number;
  retainedArchivedCount: number;
  archivedRecordIds: Set<string>;
  archivedDedupKeys: Set<string>;
  recoveredArchiveIds: Set<string>;
  dedupKeys: Set<string>;
  lastByMarket: Record<TradePlanMarket, ShadowObservationRecord | null>;
  meta: ShadowCycleCommitMeta;
}

interface ShadowPersistOptions {
  isPendingReplay?: boolean;
  preserveNonBinanceFlag?: boolean;
  nextPendingNonBinance?: boolean;
  nextPendingNonBinanceSlots?: number[];
  preservePendingOverflow?: boolean;
  nextPendingOverflows?: ShadowPendingOverflow[];
}

export interface ShadowCycleProcessResult {
  evaluatedCount: number;
  recordedIds: string[];
  skippedReason?: string;
  gapDetected?: boolean;
  flushedPendingCycles?: number;
}

export interface ShadowLoadResult {
  loaded: boolean;
  recoveredCorrupt: boolean;
  droppedMalformed: number;
  droppedMalformedGaps?: number;
  readError?: boolean;
  readErrorMessage?: string;
  recoveredFromWal?: boolean;
  recoveredFromArchiveCount?: number;
  repairedArchiveLines?: number;
  deduplicatedCount?: number;
  unresolvedRecoveryLimitation?: boolean;
}

const STRUCTURAL_TERMINAL_STATUSES = new Set<ShadowStructuralStatus>([
  'CLOSED_TP3',
  'STOPPED_OUT',
  'EXPIRED_UNFILLED',
  'EXPIRED_IN_PROGRESS',
  'INVALIDATED_BEFORE_FILL',
  'NO_TRADE_SKIPPED',
  'INCOMPLETE_DATA',
]);

const MANAGED_TERMINAL_STATUSES = new Set<ShadowManagedStatus>([
  'CLOSED_TP2',
  'CLOSED_TP3',
  'BREAKEVEN_EXIT',
  'TRAILING_STOP_WIN',
  'STOPPED_OUT',
  'EXPIRED_UNFILLED',
  'EXPIRED_IN_PROGRESS',
  'INVALIDATED_BEFORE_FILL',
  'NO_TRADE_SKIPPED',
  'INCOMPLETE_DATA',
]);

const ALL_ENTRY_STATUSES = new Set<ShadowEntryEventStatus>([
  'UNTOUCHED',
  'ZONE_TOUCHED_ONLY',
  'FILLED',
  'ENTRY_FILLED_THEN_STOPPED_OUT',
  'EXPIRED_UNFILLED',
  'INVALIDATED_BEFORE_FILL',
  'NO_TRADE_SKIPPED',
  'INCOMPLETE_DATA',
]);

const ALL_STRUCTURAL_STATUSES = new Set<ShadowStructuralStatus>([
  'PENDING_ENTRY',
  'ACTIVE',
  ...STRUCTURAL_TERMINAL_STATUSES,
]);

const ALL_MANAGED_STATUSES = new Set<ShadowManagedStatus>([
  'PENDING_ENTRY',
  'ACTIVE',
  'TP1_HIT',
  ...MANAGED_TERMINAL_STATUSES,
]);

const ALL_TRAILING_STAGES = new Set<'INITIAL_SL' | 'BREAKEVEN' | 'PROFIT_LOCK_0_5R'>([
  'INITIAL_SL',
  'BREAKEVEN',
  'PROFIT_LOCK_0_5R',
]);

const ALL_DATA_GAP_REASONS = new Set<ShadowDataGapReason>([
  'CYCLE_SKIPPED',
  'NON_ALIGNED_CYCLE_TIMESTAMP',
  'NON_BINANCE_PROVIDER_INTERRUPTION',
  'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION',
  'PENDING_QUEUE_OVERFLOW',
]);

const IMMEDIATE_INCOMPLETE_REASONS = new Set<string>([
  'INVALID_FROZEN_PLAN_LEVELS',
  'INVALID_FROZEN_PLAN_FRICTION',
]);

function buildRecordIndexes(
  active: ShadowObservationRecord[],
  terminal: ShadowObservationRecord[]
): {
  dedupKeys: Set<string>;
  lastByMarket: Record<TradePlanMarket, ShadowObservationRecord | null>;
} {
  const dedupKeys = new Set<string>();
  const lastByMarket: Record<TradePlanMarket, ShadowObservationRecord | null> = {
    SPOT: null,
    FUTURES: null,
  };
  const combined = [...active, ...terminal].sort((a, b) => a.candleOpenTs - b.candleOpenTs);
  for (const r of combined) {
    dedupKeys.add(r.dedupKey);
    lastByMarket[r.market] = r;
  }
  return { dedupKeys, lastByMarket };
}

function pruneRecoveredArchiveIdsFromSet(
  terminal: ShadowObservationRecord[],
  archivedIds: Set<string>,
  recoveredIds: Set<string>
): Set<string> {
  const next = new Set<string>();
  if (recoveredIds.size === 0) return next;
  const retainedTerminalIds = new Set(terminal.map((r) => r.id));
  for (const id of recoveredIds) {
    if (retainedTerminalIds.has(id) && archivedIds.has(id)) {
      next.add(id);
    }
  }
  return next;
}

function tryStructuredClone<T>(value: T): { ok: true; value: T } | { ok: false; error: unknown } {
  try {
    return { ok: true, value: structuredClone(value) };
  } catch (error) {
    return { ok: false, error };
  }
}

function cloneSnapshotSafely(snapshot: ShadowSnapshotInput): ShadowSnapshotInput | null {
  const direct = tryStructuredClone(snapshot);
  if (direct.ok) return direct.value;

  if (!snapshot || typeof snapshot !== 'object') return null;

  let rawClosed: unknown;
  let rawLatest: unknown;
  let rawBehavior: unknown;
  let rawHardFilter: unknown;
  let rawRadar: unknown;
  let rawIntegrity: unknown;
  let spotCvdObserved: boolean;
  let hasActiveLiveTrade: boolean;
  let evalNow: number | undefined;
  let candlesAlreadySkewConfirmed: boolean | undefined;
  try {
    rawClosed = snapshot.closedRaw15m;
    rawLatest = snapshot.latestClosed15m;
    rawBehavior = snapshot.behaviorIntelligence;
    rawHardFilter = snapshot.hardFilter;
    rawRadar = snapshot.zecRadar;
    rawIntegrity = snapshot.dataIntegrity;
    spotCvdObserved = Boolean(snapshot.spotCvdObserved);
    hasActiveLiveTrade = Boolean(snapshot.hasActiveLiveTrade);
    evalNow = snapshot.evalNow;
    candlesAlreadySkewConfirmed = snapshot.candlesAlreadySkewConfirmed;
  } catch {
    return null;
  }

  try {
    if (!Array.isArray(rawClosed)) return null;
  } catch {
    return null;
  }
  const closedClone = tryStructuredClone(rawClosed as ShadowEvalCandle[]);
  const latestClone = tryStructuredClone(rawLatest as ShadowSnapshotInput['latestClosed15m']);
  const behaviorClone = tryStructuredClone(rawBehavior as BehaviorIntelligence);
  const hardFilterClone = tryStructuredClone(rawHardFilter as HardFilterStatus);
  if (!closedClone.ok || !latestClone.ok || !behaviorClone.ok || !hardFilterClone.ok) {
    return null;
  }

  let integrityValue: DataIntegrityReport | undefined;
  if (rawIntegrity !== undefined) {
    const integrityClone = tryStructuredClone(rawIntegrity as DataIntegrityReport);
    if (!integrityClone.ok) return null;
    integrityValue = integrityClone.value;
  }

  let radarValue: ZecIntelligenceRadar;
  const radarDirect = tryStructuredClone(rawRadar as ZecIntelligenceRadar);
  if (radarDirect.ok) {
    radarValue = radarDirect.value;
  } else {
    let isPlainRadarObj = false;
    try {
      isPlainRadarObj = Boolean(rawRadar && typeof rawRadar === 'object' && !Array.isArray(rawRadar));
    } catch {
      return null;
    }
    if (!isPlainRadarObj) return null;

    const source = rawRadar as Record<string, unknown>;
    let keys: string[];
    try {
      keys = Object.keys(source);
    } catch {
      return null;
    }
    const clonedRadar: Record<string, unknown> = {};
    for (const key of keys) {
      if (key === 'futuresPlan' || key === 'spotPlan') {
        try {
          const planClone = tryStructuredClone(source[key]);
          if (planClone.ok) {
            clonedRadar[key] = planClone.value;
          } else {
            const msg = planClone.error instanceof Error ? planClone.error.message : String(planClone.error);
            console.warn(`[ShadowObserver] Isolating non-cloneable ${key}: ${msg}`);
            clonedRadar[key] = undefined;
          }
        } catch (planErr) {
          const msg = planErr instanceof Error ? planErr.message : String(planErr);
          console.warn(`[ShadowObserver] Isolating throwing ${key} getter: ${msg}`);
          clonedRadar[key] = undefined;
        }
      } else {
        try {
          const fieldClone = tryStructuredClone(source[key]);
          if (!fieldClone.ok) return null;
          clonedRadar[key] = fieldClone.value;
        } catch {
          return null;
        }
      }
    }
    radarValue = clonedRadar as unknown as ZecIntelligenceRadar;
  }

  return {
    closedRaw15m: closedClone.value,
    latestClosed15m: latestClone.value,
    behaviorIntelligence: behaviorClone.value,
    hardFilter: hardFilterClone.value,
    zecRadar: radarValue,
    ...(integrityValue !== undefined ? { dataIntegrity: integrityValue } : {}),
    spotCvdObserved,
    hasActiveLiveTrade,
    ...(evalNow !== undefined ? { evalNow } : {}),
    ...(candlesAlreadySkewConfirmed !== undefined ? { candlesAlreadySkewConfirmed } : {}),
  };
}

function isFiniteNum(v: unknown): boolean {
  return typeof v === 'number' && Number.isFinite(v);
}

function isFinitePos(v: unknown): boolean {
  return isFiniteNum(v) && Number(v) > 0;
}

function isSafePosInt(v: unknown): boolean {
  return typeof v === 'number' && Number.isSafeInteger(v) && v > 0;
}

function isFiniteNonNeg(v: unknown): boolean {
  return isFiniteNum(v) && Number(v) >= 0;
}

function roundPrice(v: number): number {
  return Number(v.toFixed(4));
}

function roundR(v: number): number {
  return Number(v.toFixed(4));
}

export function resolveShadowCandleCloseTs(candle: {
  timestamp: number;
  closeTime?: number;
}): number {
  return isFinitePos(candle.closeTime)
    ? Number(candle.closeTime)
    : Number(candle.timestamp) + FIFTEEN_MIN_MS - 1;
}

function isValidShadowCandleShape(candle: ShadowEvalCandle): boolean {
  if (
    !isSafePosInt(candle.timestamp) ||
    !isFinitePos(candle.open) ||
    !isFinitePos(candle.high) ||
    !isFinitePos(candle.low) ||
    !isFinitePos(candle.close)
  ) {
    return false;
  }
  if (candle.closeTime !== undefined) {
    if (!isSafePosInt(candle.closeTime) || Number(candle.closeTime) < Number(candle.timestamp)) {
      return false;
    }
  }
  if (
    candle.high < candle.low ||
    candle.open > candle.high ||
    candle.open < candle.low ||
    candle.close > candle.high ||
    candle.close < candle.low
  ) {
    return false;
  }
  return true;
}

export function isConfirmedBinanceClosedCandle(
  candle: ShadowEvalCandle,
  isTrailingBar: boolean,
  nowMs?: number
): boolean {
  if (candle.provider !== 'BINANCE') return false;
  if (!isValidShadowCandleShape(candle)) return false;
  if (nowMs === undefined) return true;
  const closeTs = resolveShadowCandleCloseTs(candle);
  const skew = isTrailingBar ? SHADOW_CLOCK_SKEW_BUFFER_MS : 0;
  return closeTs + skew <= nowMs;
}

export function isStructuralTerminal(status: ShadowStructuralStatus): boolean {
  return STRUCTURAL_TERMINAL_STATUSES.has(status);
}

export function isManagedTerminal(status: ShadowManagedStatus): boolean {
  return MANAGED_TERMINAL_STATUSES.has(status);
}

export function isBothModelsTerminal(record: ShadowObservationRecord): boolean {
  return (
    isStructuralTerminal(record.structuralOutcome.status) &&
    isManagedTerminal(record.managedOutcome.status)
  );
}

export function classifyPopulation(state: OpportunityState): ShadowPopulation {
  if (state === 'CONFIRMED') return 'CONFIRMED_ELIGIBLE';
  if (state === 'INVALIDATED' || state === 'EXPIRED') return 'DIAGNOSTIC_LIFECYCLE';
  return 'COUNTERFACTUAL';
}

export function normalizeBlockingSignature(reasons: string[]): string {
  if (!Array.isArray(reasons) || reasons.length === 0) return 'NONE';
  const normalized = reasons
    .map((r) =>
      String(r)
        .trim()
        .toLowerCase()
        // Strip dynamic millisecond / timestamp / decimal / ADX telemetry drift so steady-state blocks stay deduped
        .replace(/\(\s*spot\s+\d+\s+vs\s+futures\s+[^)]+\)/gi, '(misaligned)')
        .replace(/(\badx\s*[=:]?\s*)-?\d+(?:\.\d+)?/gi, '$1<num>')
        .replace(/-?\d+\.\d+/g, '<num>')
        .replace(/\d+(?:\.\d+)?\s*(ms|%|x|:1)/gi, '<num>$1')
        .replace(/\$\d+(?:\.\d+)?/g, '$<num>')
        .replace(/\b\d{10,13}\b/g, '<ts>')
        .replace(/\s+/g, ' ')
    )
    .filter(Boolean);
  return Array.from(new Set(normalized)).sort().join('|') || 'NONE';
}

export function computeRawR(
  direction: 'LONG' | 'SHORT',
  entryPrice: number,
  riskDist: number,
  targetPrice: number
): number {
  if (riskDist <= 0 || !Number.isFinite(targetPrice) || !Number.isFinite(entryPrice)) {
    return 0;
  }
  const signed = direction === 'LONG' ? targetPrice - entryPrice : entryPrice - targetPrice;
  const raw = signed / riskDist;
  return Number.isFinite(raw) ? roundR(raw) : 0;
}

function appendAmbiguity(
  record: ShadowObservationRecord,
  candleOpenTs: number,
  candleCloseTs: number,
  code: ShadowAmbiguityCode,
  model: 'ENTRY' | 'STRUCTURAL' | 'MANAGED',
  resolution: string
): void {
  record.evaluationProgress.ambiguities.push({
    candleOpenTs,
    candleCloseTs,
    code,
    model,
    resolution,
  });
}

function computeDurationMin(startTs: number | null, endTs: number | null): number | null {
  if (startTs === null || endTs === null || endTs < startTs) return null;
  return Number(((endTs - startTs) / 60_000).toFixed(2));
}

type ActiveCandleExitKind = 'NONE' | 'AT_OPEN' | 'INTRABAR_STOP' | 'INTRABAR_TARGET';

function updateExcursionTarget(
  direction: 'LONG' | 'SHORT',
  fillPrice: number,
  riskDist: number,
  target: {
    mfePrice?: number | null;
    maePrice?: number | null;
    mfeR?: number | null;
    maeR?: number | null;
  },
  high: number,
  low: number
): void {
  const isLong = direction === 'LONG';
  const prevMfe = isFinitePos(target.mfePrice) ? Number(target.mfePrice) : fillPrice;
  const prevMae = isFinitePos(target.maePrice) ? Number(target.maePrice) : fillPrice;

  const nextMfe = isLong ? Math.max(prevMfe, high) : Math.min(prevMfe, low);
  const nextMae = isLong ? Math.min(prevMae, low) : Math.max(prevMae, high);

  target.mfePrice = roundPrice(nextMfe);
  target.maePrice = roundPrice(nextMae);
  target.mfeR = computeRawR(direction, fillPrice, riskDist, nextMfe);
  target.maeR = computeRawR(direction, fillPrice, riskDist, nextMae);
}

function syncLegacyCombinedExcursion(record: ShadowObservationRecord): void {
  const fillPrice = record.evaluationProgress.entryFillPrice;
  const riskDist = record.frozenPlan.riskDist;
  if (
    fillPrice === null ||
    !isFinitePos(fillPrice) ||
    riskDist <= 0 ||
    record.direction === 'NO_TRADE'
  ) {
    return;
  }
  const isLong = record.direction === 'LONG';
  const mfeCandidates: number[] = [];
  const maeCandidates: number[] = [];
  for (const obj of [record.structuralOutcome, record.managedOutcome]) {
    if (isFinitePos(obj.mfePrice)) mfeCandidates.push(Number(obj.mfePrice));
    if (isFinitePos(obj.maePrice)) maeCandidates.push(Number(obj.maePrice));
  }
  if (mfeCandidates.length > 0) {
    const combinedMfe = isLong ? Math.max(...mfeCandidates) : Math.min(...mfeCandidates);
    record.evaluationProgress.mfePrice = roundPrice(combinedMfe);
    record.evaluationProgress.mfeR = computeRawR(record.direction, fillPrice, riskDist, combinedMfe);
  }
  if (maeCandidates.length > 0) {
    const combinedMae = isLong ? Math.min(...maeCandidates) : Math.max(...maeCandidates);
    record.evaluationProgress.maePrice = roundPrice(combinedMae);
    record.evaluationProgress.maeR = computeRawR(record.direction, fillPrice, riskDist, combinedMae);
  }
}

interface LegacyExcursionBaseline {
  mfePrice: number | null;
  maePrice: number | null;
  mfeR: number | null;
  maeR: number | null;
}

interface ExcursionUpdateOptions {
  legacyBaseline?: LegacyExcursionBaseline;
  deferLegacySync?: boolean;
}

function updateModelExcursion(
  record: ShadowObservationRecord,
  model: 'STRUCTURAL' | 'MANAGED',
  high: number,
  low: number,
  options?: ExcursionUpdateOptions
): void {
  const fillPrice = record.evaluationProgress.entryFillPrice;
  const riskDist = record.frozenPlan.riskDist;
  if (
    fillPrice === null ||
    !isFinitePos(fillPrice) ||
    riskDist <= 0 ||
    record.direction === 'NO_TRADE'
  ) {
    return;
  }
  const target = model === 'STRUCTURAL' ? record.structuralOutcome : record.managedOutcome;
  const baseline = options?.legacyBaseline ?? record.evaluationProgress;
  // Seed from pre-candle legacy combined fields if loading a pre-3.4.2.3 active record lacking per-model MFE/MAE
  if (target.mfePrice == null && isFinitePos(baseline.mfePrice)) {
    target.mfePrice = baseline.mfePrice;
    target.mfeR = baseline.mfeR;
  }
  if (target.maePrice == null && isFinitePos(baseline.maePrice)) {
    target.maePrice = baseline.maePrice;
    target.maeR = baseline.maeR;
  }
  updateExcursionTarget(record.direction, fillPrice, riskDist, target, high, low);
  if (!options?.deferLegacySync) {
    syncLegacyCombinedExcursion(record);
  }
}

function applyPostEntryModelExcursion(
  record: ShadowObservationRecord,
  model: 'STRUCTURAL' | 'MANAGED',
  exitKind: ActiveCandleExitKind,
  candle: ShadowEvalCandle,
  options?: ExcursionUpdateOptions
): void {
  if (exitKind === 'AT_OPEN') {
    updateModelExcursion(record, model, candle.open, candle.open, options);
  } else if (exitKind === 'INTRABAR_STOP') {
    // Do not credit unsupported intrabar favorable movement beyond candle.open on same-candle stop-outs
    if (record.direction === 'LONG') {
      updateModelExcursion(record, model, candle.open, candle.low, options);
    } else {
      updateModelExcursion(record, model, candle.high, candle.open, options);
    }
  } else {
    updateModelExcursion(record, model, candle.high, candle.low, options);
  }
}

function validateFrozenPlanGeometry(
  direction: 'LONG' | 'SHORT',
  plan: {
    entryLow: unknown;
    entryHigh: unknown;
    entryOptimal: unknown;
    stopLoss: unknown;
    invalidationLevel: unknown;
    tp1: unknown;
    tp2: unknown;
    tp3: unknown;
    riskDist: unknown;
    stopDistPct: unknown;
    estimatedFeePct: unknown;
    fundingCostPct: unknown;
    slippageBufferPct: unknown;
    estimatedFrictionPct: unknown;
    frictionInR: unknown;
    entryExpiresAtTs?: unknown;
    maxHorizonCloseTs?: unknown;
  },
  candleCloseTs?: number
): string | null {
  if (typeof plan !== 'object' || plan === null || Array.isArray(plan)) {
    return 'INVALID_FROZEN_PLAN_LEVELS';
  }
  if (
    !isFinitePos(plan.entryLow) ||
    !isFinitePos(plan.entryHigh) ||
    !isFinitePos(plan.entryOptimal) ||
    !isFinitePos(plan.stopLoss) ||
    !isFinitePos(plan.invalidationLevel) ||
    !isFinitePos(plan.tp1) ||
    !isFinitePos(plan.tp2) ||
    !isFinitePos(plan.tp3) ||
    !isFinitePos(plan.riskDist)
  ) {
    return 'INVALID_FROZEN_PLAN_LEVELS';
  }
  const entryLow = Number(plan.entryLow);
  const entryHigh = Number(plan.entryHigh);
  const entryOptimal = Number(plan.entryOptimal);
  const stopLoss = Number(plan.stopLoss);
  const invalidationLevel = Number(plan.invalidationLevel);
  const tp1 = Number(plan.tp1);
  const tp2 = Number(plan.tp2);
  const tp3 = Number(plan.tp3);
  const riskDist = Number(plan.riskDist);

  if (!(entryLow <= entryOptimal && entryOptimal <= entryHigh)) {
    return 'INVALID_FROZEN_PLAN_LEVELS';
  }

  const expectedRiskDist = roundPrice(Math.abs(entryOptimal - stopLoss));
  if (!(expectedRiskDist > 0) || Math.abs(riskDist - expectedRiskDist) > 1e-4) {
    return 'INVALID_FROZEN_PLAN_LEVELS';
  }

  if (direction === 'LONG') {
    if (
      !(
        stopLoss < entryOptimal &&
        invalidationLevel <= entryLow &&
        invalidationLevel < entryOptimal &&
        entryOptimal < tp1 &&
        tp1 < tp2 &&
        tp2 < tp3
      )
    ) {
      return 'INVALID_FROZEN_PLAN_LEVELS';
    }
  } else {
    if (
      !(
        stopLoss > entryOptimal &&
        invalidationLevel >= entryHigh &&
        invalidationLevel > entryOptimal &&
        tp3 < tp2 &&
        tp2 < tp1 &&
        tp1 < entryOptimal
      )
    ) {
      return 'INVALID_FROZEN_PLAN_LEVELS';
    }
  }

  if (
    !isFiniteNonNeg(plan.estimatedFeePct) ||
    !isFiniteNum(plan.fundingCostPct) ||
    !isFiniteNonNeg(plan.slippageBufferPct) ||
    !isFiniteNonNeg(plan.stopDistPct) ||
    !isFiniteNonNeg(plan.estimatedFrictionPct) ||
    !isFiniteNonNeg(plan.frictionInR) ||
    (Number(plan.estimatedFrictionPct) > 0 && !(Number(plan.stopDistPct) > 0))
  ) {
    return 'INVALID_FROZEN_PLAN_FRICTION';
  }

  if (plan.entryExpiresAtTs !== undefined || plan.maxHorizonCloseTs !== undefined) {
    if (!isFinitePos(plan.entryExpiresAtTs) || !isFinitePos(plan.maxHorizonCloseTs)) {
      return 'INVALID_FROZEN_PLAN_TIMESTAMPS';
    }
    const exp = Number(plan.entryExpiresAtTs);
    const hor = Number(plan.maxHorizonCloseTs);
    if (candleCloseTs !== undefined && isFinitePos(candleCloseTs) && exp < candleCloseTs) {
      return 'INVALID_FROZEN_PLAN_TIMESTAMPS';
    }
    if (hor < exp) {
      return 'INVALID_FROZEN_PLAN_TIMESTAMPS';
    }
  }

  return null;
}

function isNonNullObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function hasRequiredDirectionalPlanGeometry(
  plan: TradePlan | null | undefined
): boolean {
  const rawPlan: unknown = plan;
  if (!isNonNullObject(rawPlan)) return false;

  const direction = rawPlan.direction;
  if (direction === 'NO_TRADE') return true;
  if (direction !== 'LONG' && direction !== 'SHORT') return false;

  const entryZone = rawPlan.entryZone;
  const stopLoss = rawPlan.stopLoss;
  const targets = rawPlan.targets;
  const riskReward = rawPlan.riskReward;
  if (
    !isNonNullObject(entryZone) ||
    !isNonNullObject(stopLoss) ||
    !isNonNullObject(targets) ||
    !isNonNullObject(riskReward)
  ) {
    return false;
  }

  const rawEntryOptimal = entryZone.optimal;
  const rawStopLoss = stopLoss.price;
  const riskDist =
    isFinitePos(rawEntryOptimal) && isFinitePos(rawStopLoss)
      ? roundPrice(Math.abs(Number(rawEntryOptimal) - Number(rawStopLoss)))
      : 0;

  const rawEstimatedFeePct = riskReward.estimatedFeePct;
  const rawFundingCostPct = riskReward.fundingCostPct;
  const rawSlippageBufferPct = riskReward.slippageBufferPct;
  const rawStopDistPct = stopLoss.distancePct;

  const frictionInputsValid =
    isFiniteNonNeg(rawEstimatedFeePct) &&
    isFiniteNum(rawFundingCostPct) &&
    isFiniteNonNeg(rawSlippageBufferPct) &&
    isFiniteNonNeg(rawStopDistPct);
  const estimatedFrictionPct = frictionInputsValid
    ? Number(
        (
          Number(rawEstimatedFeePct) +
          Math.max(0, Number(rawFundingCostPct)) +
          Number(rawSlippageBufferPct)
        ).toFixed(4)
      )
    : NaN;
  const frictionInR = frictionInputsValid
    ? Number(rawStopDistPct) > 0
      ? roundR(estimatedFrictionPct / Number(rawStopDistPct))
      : 0
    : NaN;

  return (
    validateFrozenPlanGeometry(direction, {
      entryLow: entryZone.low,
      entryHigh: entryZone.high,
      entryOptimal: rawEntryOptimal,
      stopLoss: rawStopLoss,
      invalidationLevel: stopLoss.invalidationLevel,
      tp1: targets.tp1,
      tp2: targets.tp2,
      tp3: targets.tp3,
      riskDist,
      stopDistPct: rawStopDistPct,
      estimatedFeePct: rawEstimatedFeePct,
      fundingCostPct: rawFundingCostPct,
      slippageBufferPct: rawSlippageBufferPct,
      estimatedFrictionPct,
      frictionInR,
    }) === null
  );
}

function isValidPopulation(pop: unknown): pop is ShadowPopulation {
  return (
    pop === 'CONFIRMED_ELIGIBLE' ||
    pop === 'COUNTERFACTUAL' ||
    pop === 'DIAGNOSTIC_LIFECYCLE'
  );
}

function hasFinitePlanRs(so: {
  tp1PlanR?: unknown;
  tp2PlanR?: unknown;
  tp3PlanR?: unknown;
}): boolean {
  return isFiniteNum(so.tp1PlanR) && isFiniteNum(so.tp2PlanR) && isFiniteNum(so.tp3PlanR);
}

function isValidActiveObservationState(
  direction: 'LONG' | 'SHORT',
  fp: { tp2: unknown },
  ep: {
    entryStatus?: unknown;
    entryFillPrice?: unknown;
    entryFillCandleOpenTs?: unknown;
    entryFilledAtTs?: unknown;
  },
  structStatus: ShadowStructuralStatus,
  mo: {
    status: ShadowManagedStatus;
    effectiveStopLoss?: unknown;
    trailingStage?: unknown;
  }
): boolean {
  const structActive = structStatus === 'ACTIVE';
  const managedActive = mo.status === 'ACTIVE' || mo.status === 'TP1_HIT';
  if (!structActive && !managedActive) return true;

  if (
    ep.entryStatus !== 'FILLED' ||
    !isFinitePos(ep.entryFillPrice) ||
    !isFinitePos(ep.entryFillCandleOpenTs) ||
    !isFinitePos(ep.entryFilledAtTs) ||
    Number(ep.entryFilledAtTs) < Number(ep.entryFillCandleOpenTs)
  ) {
    return false;
  }

  if (!managedActive) return true;

  if (!isFinitePos(mo.effectiveStopLoss)) return false;
  const fill = Number(ep.entryFillPrice);
  const effSl = Number(mo.effectiveStopLoss);
  const isLong = direction === 'LONG';

  if (mo.status === 'ACTIVE') {
    if (mo.trailingStage !== 'INITIAL_SL') return false;
    return isLong ? effSl < fill : effSl > fill;
  }

  // mo.status === 'TP1_HIT'
  if (mo.trailingStage !== 'BREAKEVEN' && mo.trailingStage !== 'PROFIT_LOCK_0_5R') {
    return false;
  }
  const tp2 = Number(fp.tp2);
  if (!isFinitePos(tp2)) return false;
  if (mo.trailingStage === 'BREAKEVEN') {
    return isLong ? effSl >= fill - 1e-4 && effSl < tp2 : effSl <= fill + 1e-4 && effSl > tp2;
  }
  // PROFIT_LOCK_0_5R: locked strictly on favorable side of fill and inside tp2
  return isLong ? effSl > fill && effSl < tp2 : effSl < fill && effSl > tp2;
}

function hasTriggeredCondition(plan: TradePlan, keyword: string): boolean {
  if (!Array.isArray(plan.invalidationConditions)) return false;
  return plan.invalidationConditions.some(
    (c) => Boolean(c?.triggered) && String(c?.label ?? '').includes(keyword)
  );
}

function resolveBlockingReasonsForMarket(
  market: TradePlanMarket,
  plan: TradePlan,
  zecRadar: ZecIntelligenceRadar,
  dataIntegrity?: DataIntegrityReport,
  hardFilter?: HardFilterStatus
): string[] {
  const reasons: string[] = [];
  const radarUsesSpot =
    Boolean(dataIntegrity) &&
    !dataIntegrity!.futuresActionableAllowed &&
    Boolean(dataIntegrity!.spotActionableAllowed) &&
    zecRadar?.futuresPlan?.direction === 'LONG';

  if (market === 'FUTURES') {
    if (dataIntegrity && !dataIntegrity.futuresActionableAllowed) {
      reasons.push(...dataIntegrity.futuresBlockedReasons);
    }
    if (!radarUsesSpot && zecRadar.fourAxes.executionEligibility.blockingReasons.length > 0) {
      if (plan.opportunityState === 'BLOCKED' || !zecRadar.fourAxes.executionEligibility.eligible) {
        for (const r of zecRadar.fourAxes.executionEligibility.blockingReasons) {
          if (!reasons.includes(r)) reasons.push(r);
        }
      }
    }
    if (reasons.length === 0) {
      if (hardFilter && !hardFilter.passed && hardFilter.blockedReason) {
        reasons.push(hardFilter.blockedReason);
      }
      if ((plan.entryZone?.distancePct ?? 0) > 2.2) {
        reasons.push(`السعر بعيد عن منطقة الدخول الهيكلية (${plan.entryZone.distancePct}%)`);
      }
      const futSlDistPct = plan.stopLoss?.distancePct;
      if (futSlDistPct !== undefined && (futSlDistPct < 0.6 || futSlDistPct > 4.5)) {
        reasons.push(`نطاق الوقف الهيكلي (${futSlDistPct}%) خارج الحدود الآمنة`);
      }
      if (plan.riskReward && !plan.riskReward.acceptable) {
        reasons.push(`العائد للمخاطرة الصافي (${plan.riskReward.netRrTp1}:1) دون الحد المطلوب`);
      }
      if (zecRadar.fourAxes.executionEligibility.volatilityOk === false) {
        reasons.push('بيئة التذبذب/السيولة غير مؤهلة');
      }
      if (hasTriggeredCondition(plan, 'CVD')) {
        reasons.push('تدهور تدفق السيولة يعاكس الاتجاه (Flow Deteriorating)');
      }
      if (hasTriggeredCondition(plan, 'Fake Breakout')) {
        reasons.push('رُصد اختراق كاذب (Fake Breakout) — إلغاء صلاحية الدخول');
      }
    }
  } else {
    if (dataIntegrity && !dataIntegrity.spotActionableAllowed) {
      reasons.push(...dataIntegrity.spotBlockedReasons);
    }
    if (plan.direction === 'NO_TRADE' || zecRadar?.futuresPlan?.direction === 'SHORT') {
      reasons.push('السوق الفوري (Spot) يدعم صفقات الشراء LONG فقط');
    }
    if (radarUsesSpot && zecRadar.fourAxes.executionEligibility.blockingReasons.length > 0) {
      for (const r of zecRadar.fourAxes.executionEligibility.blockingReasons) {
        if (!reasons.includes(r)) reasons.push(r);
      }
    } else {
      if (hardFilter && !hardFilter.passed && hardFilter.blockedReason) {
        reasons.push(hardFilter.blockedReason);
      }
      if ((plan.entryZone?.distancePct ?? 0) > 2.2) {
        reasons.push(`السعر بعيد عن منطقة الدخول الهيكلية (${plan.entryZone.distancePct}%)`);
      }
      const spotSlDistPct = plan.stopLoss?.distancePct;
      if (spotSlDistPct !== undefined && (spotSlDistPct < 0.6 || spotSlDistPct > 4.5)) {
        reasons.push(`نطاق الوقف الهيكلي (${spotSlDistPct}%) خارج الحدود الآمنة`);
      }
      if (plan.riskReward && !plan.riskReward.acceptable) {
        reasons.push(`العائد للمخاطرة الصافي (${plan.riskReward.netRrTp1}:1) دون الحد المطلوب`);
      }
      if (zecRadar.fourAxes.executionEligibility.volatilityOk === false) {
        reasons.push('بيئة التذبذب/السيولة غير مؤهلة');
      }
      if (hasTriggeredCondition(plan, 'CVD')) {
        reasons.push('تدهور تدفق السيولة الفوري (Spot CVD سلبي) يعاكس خطة الشراء');
      }
      if (hasTriggeredCondition(plan, 'Fake Breakout')) {
        reasons.push('رُصد اختراق كاذب (Fake Breakout) — إلغاء صلاحية الدخول');
      }
    }
  }

  if (reasons.length === 0 && plan.opportunityState === 'BLOCKED') {
    reasons.push(plan.versionReason || `Blocked (${market})`);
  }
  return Array.from(new Set(reasons.filter(Boolean)));
}

export function shouldRecordRadarObservation(
  plan: TradePlan,
  candleOpenTs: number,
  blockingReasons: string[],
  prevForMarket: ShadowObservationRecord | null,
  existingDedupKeys: ReadonlySet<string>,
  options?: { postGapRebaseline?: boolean }
): ShadowTransitionReason | null {
  if (
    !plan ||
    typeof plan !== 'object' ||
    Array.isArray(plan) ||
    (plan.market !== 'FUTURES' && plan.market !== 'SPOT')
  ) {
    return null;
  }

  const dedupKey = `${candleOpenTs}:ZEC_RADAR:${plan.market}`;
  if (existingDedupKeys.has(dedupKey)) {
    return null;
  }

  const geometryValid = hasRequiredDirectionalPlanGeometry(plan);

  if (!prevForMarket) {
    return geometryValid ? 'INITIAL' : 'INCOMPLETE_PLAN_GEOMETRY';
  }

  if (plan.opportunityState !== prevForMarket.opportunityStateAtCapture) {
    return 'STATE_CHANGE';
  }

  if (plan.direction !== prevForMarket.direction) {
    return 'DIRECTION_CHANGE';
  }

  const nextSig = normalizeBlockingSignature(blockingReasons);
  if (nextSig !== prevForMarket.blockingSignature) {
    return 'BLOCK_REASON_CHANGE';
  }

  const prevIncompleteReason = prevForMarket.evaluationProgress?.incompleteReason ?? null;
  const prevWasIncompleteGeometry =
    prevForMarket.evaluationProgress?.entryStatus === 'INCOMPLETE_DATA' &&
    (prevIncompleteReason === 'INVALID_FROZEN_PLAN_LEVELS' ||
      prevIncompleteReason === 'INVALID_FROZEN_PLAN_FRICTION');

  if (!geometryValid) {
    return prevWasIncompleteGeometry ? null : 'INCOMPLETE_PLAN_GEOMETRY';
  }

  if (prevWasIncompleteGeometry) {
    return 'PLAN_GEOMETRY_RECOVERED';
  }

  // Post-gap transition barrier: prevent stale lastByMarket state from suppressing a genuine
  // current-bar observation after an intervening confirmed Binance 15m cycle was missed.
  if (options?.postGapRebaseline) {
    return 'POST_GAP_REBASELINE';
  }

  if (plan.opportunityState === 'CONFIRMED' && isBothModelsTerminal(prevForMarket)) {
    return 'PRIOR_OBSERVATION_CLOSED';
  }

  if (
    (plan.opportunityState === 'CONFIRMED' || plan.opportunityState === 'DEVELOPING') &&
    plan.direction !== 'NO_TRADE' &&
    prevForMarket.direction !== 'NO_TRADE'
  ) {
    const prevEntry = prevForMarket.frozenPlan?.entryOptimal;
    const prevSl = prevForMarket.frozenPlan?.stopLoss;
    const nextEntry = plan.entryZone?.optimal;
    const nextSl = plan.stopLoss?.price;
    const entryDelta =
      isFinitePos(prevEntry) && isFinitePos(nextEntry)
        ? Math.abs(Number(nextEntry) - Number(prevEntry)) / Number(prevEntry)
        : 0;
    const slDelta =
      isFinitePos(prevSl) && isFinitePos(nextSl)
        ? Math.abs(Number(nextSl) - Number(prevSl)) / Number(prevSl)
        : 0;
    if (entryDelta >= MATERIAL_LEVEL_SHIFT_PCT || slDelta >= MATERIAL_LEVEL_SHIFT_PCT) {
      return 'MATERIAL_LEVEL_SHIFT';
    }
  }

  return null;
}

export function createShadowObservationRecord(params: {
  plan: TradePlan;
  transitionReason: ShadowTransitionReason;
  signalCandle: ShadowEvalCandle & { isoTime?: string };
  snapshot: ShadowSnapshotInput;
}): ShadowObservationRecord {
  const { plan, transitionReason, signalCandle, snapshot } = params;
  const candleOpenTs = Number(signalCandle.timestamp);
  const candleCloseTs = resolveShadowCandleCloseTs(signalCandle);
  const entryExpiresAtTs = candleCloseTs + ENTRY_VALIDITY_MS;
  const maxHorizonCloseTs = candleCloseTs + OBSERVATION_HORIZON_MS;

  const market = plan.market;
  const blockingReasons = resolveBlockingReasonsForMarket(
    market,
    plan,
    snapshot.zecRadar,
    snapshot.dataIntegrity,
    snapshot.hardFilter
  );
  const blockingSignature = normalizeBlockingSignature(blockingReasons);

  const entryOptimal = Number(plan.entryZone?.optimal ?? NaN);
  const entryLow = Number(plan.entryZone?.low ?? NaN);
  const entryHigh = Number(plan.entryZone?.high ?? NaN);
  const stopLoss = Number(plan.stopLoss?.price ?? NaN);
  const invalidationLevel = Number(plan.stopLoss?.invalidationLevel ?? NaN);
  const tp1 = Number(plan.targets?.tp1 ?? NaN);
  const tp2 = Number(plan.targets?.tp2 ?? NaN);
  const tp3 = Number(plan.targets?.tp3 ?? NaN);
  const riskDist =
    isFinitePos(entryOptimal) && isFinitePos(stopLoss)
      ? roundPrice(Math.abs(entryOptimal - stopLoss))
      : 0;

  const rawEstimatedFeePct = plan.riskReward?.estimatedFeePct;
  const rawFundingCostPct = plan.riskReward?.fundingCostPct;
  const rawSlippageBufferPct = plan.riskReward?.slippageBufferPct;
  const rawStopDistPct = plan.stopLoss?.distancePct;

  const estimatedFeePct = Number(rawEstimatedFeePct);
  const fundingCostPct = Number(rawFundingCostPct);
  const slippageBufferPct = Number(rawSlippageBufferPct);
  const stopDistPct = Number(rawStopDistPct);
  const frictionInputsValid =
    isFiniteNonNeg(rawEstimatedFeePct) &&
    isFiniteNum(rawFundingCostPct) &&
    isFiniteNonNeg(rawSlippageBufferPct) &&
    isFiniteNonNeg(rawStopDistPct);
  const estimatedFrictionPct = frictionInputsValid
    ? Number((estimatedFeePct + Math.max(0, fundingCostPct) + slippageBufferPct).toFixed(4))
    : 0;
  const frictionInR =
    frictionInputsValid && stopDistPct > 0 ? roundR(estimatedFrictionPct / stopDistPct) : 0;

  const isNoTrade = plan.direction === 'NO_TRADE';
  const rawRrTp1 = isNoTrade
    ? 0
    : computeRawR(plan.direction as 'LONG' | 'SHORT', entryOptimal, riskDist, tp1);
  const rawRrTp2 = isNoTrade
    ? 0
    : computeRawR(plan.direction as 'LONG' | 'SHORT', entryOptimal, riskDist, tp2);
  const rawRrTp3 = isNoTrade
    ? 0
    : computeRawR(plan.direction as 'LONG' | 'SHORT', entryOptimal, riskDist, tp3);

  let planInvalidReason: string | null = null;
  if (!isNoTrade) {
    if (!isFinitePos(candleOpenTs) || !isFinitePos(candleCloseTs) || candleCloseTs < candleOpenTs) {
      planInvalidReason = 'INVALID_FROZEN_PLAN_TIMESTAMPS';
    } else if (plan.direction !== 'LONG' && plan.direction !== 'SHORT') {
      planInvalidReason = 'INVALID_FROZEN_PLAN_LEVELS';
    } else {
      planInvalidReason = validateFrozenPlanGeometry(
        plan.direction,
        {
          entryLow: plan.entryZone?.low,
          entryHigh: plan.entryZone?.high,
          entryOptimal: plan.entryZone?.optimal,
          stopLoss: plan.stopLoss?.price,
          invalidationLevel: plan.stopLoss?.invalidationLevel,
          tp1: plan.targets?.tp1,
          tp2: plan.targets?.tp2,
          tp3: plan.targets?.tp3,
          riskDist,
          stopDistPct: rawStopDistPct,
          estimatedFeePct: rawEstimatedFeePct,
          fundingCostPct: rawFundingCostPct,
          slippageBufferPct: rawSlippageBufferPct,
          estimatedFrictionPct: frictionInputsValid ? estimatedFrictionPct : NaN,
          frictionInR: frictionInputsValid ? frictionInR : NaN,
          entryExpiresAtTs,
          maxHorizonCloseTs,
        },
        candleCloseTs
      );
    }
  }
  const levelsValid = !isNoTrade && planInvalidReason === null;

  const initialEntryStatus: ShadowEntryEventStatus = isNoTrade
    ? 'NO_TRADE_SKIPPED'
    : !levelsValid
      ? 'INCOMPLETE_DATA'
      : 'UNTOUCHED';
  const initialStructStatus: ShadowStructuralStatus = isNoTrade
    ? 'NO_TRADE_SKIPPED'
    : !levelsValid
      ? 'INCOMPLETE_DATA'
      : 'PENDING_ENTRY';
  const initialManagedStatus: ShadowManagedStatus = isNoTrade
    ? 'NO_TRADE_SKIPPED'
    : !levelsValid
      ? 'INCOMPLETE_DATA'
      : 'PENDING_ENTRY';

  const behavior = snapshot.behaviorIntelligence;
  const radar = snapshot.zecRadar;
  const integrity = snapshot.dataIntegrity;

  return {
    schemaVersion: SHADOW_SCHEMA_VERSION,
    id: `shadow-${candleOpenTs}-radar-${market.toLowerCase()}`,
    dedupKey: `${candleOpenTs}:ZEC_RADAR:${market}`,
    sourceKind: 'ZEC_RADAR',
    transitionReason,

    symbol: 'ZECUSDT',
    timeframe: '15m',
    candleOpenTs,
    candleCloseTs,
    candleIsoTime:
      signalCandle.isoTime ||
      (isFinitePos(candleOpenTs) ? new Date(candleOpenTs).toISOString() : 'INVALID_DATE'),
    recordedAt: new Date(snapshot.evalNow ?? Date.now()).toISOString(),
    candleProvider: signalCandle.provider ?? 'BINANCE',
    hadActiveLiveTradeAtCapture: snapshot.hasActiveLiveTrade,

    market,
    direction: plan.direction,
    opportunityStateAtCapture: plan.opportunityState,
    population: classifyPopulation(plan.opportunityState),
    blockingReasonsAtCapture: blockingReasons,
    blockingSignature,

    frozenContext: {
      spotPriceAtCapture: radar.spotIntelligence.price,
      regime: behavior.regime,
      regimeConfidence: behavior.regimeConfidence,
      positioningState: behavior.fourPillars.positioning.state,
      liquiditySupportState: behavior.fourPillars.liquiditySupport.state,
      executionEligibilityState: behavior.fourPillars.executionEligibility.state,
      activeScenarioId: radar.crossMarket.activeScenarioId,
      fourAxesScores: {
        directional: radar.fourAxes.directionalBias.score,
        positioning: radar.fourAxes.positioningQuality.score,
        liquidity: radar.fourAxes.liquidityConfirmation.score,
        execution: radar.fourAxes.executionEligibility.score,
      },
      hardFilterPassed: snapshot.hardFilter.passed,
      hardFilterBlockedReason: snapshot.hardFilter.blockedReason,
      dataIntegritySummary: {
        overallStatus: integrity?.overallStatus ?? 'AVAILABLE',
        spotReady: integrity?.spotActionableAllowed ?? true,
        futuresReady: integrity?.futuresActionableAllowed ?? true,
      },
      availability: {
        oiObserved: Boolean(behavior.engines.openInterest.oiObserved),
        spotCvdObserved: Boolean(snapshot.spotCvdObserved),
        futuresCvdObserved: Boolean(behavior.engines.cvd.futuresCvdObserved),
        fundingObserved: Boolean(behavior.engines.openInterest.fundingObserved),
        whalesObserved: Boolean(behavior.engines.whaleActivity.whalesObserved),
        depthObserved: Boolean(behavior.engines.whaleActivity.depthObserved),
        relObserved: Boolean(behavior.engines.relativeStrength.relObserved),
      },
    },

    frozenPlan: {
      entryLow,
      entryHigh,
      entryOptimal,
      stopLoss,
      invalidationLevel,
      tp1,
      tp2,
      tp3,
      riskDist,
      stopDistPct,
      rawRrTp1,
      rawRrTp2,
      rawRrTp3,
      netRrTp1: isFiniteNum(Number(plan.riskReward?.netRrTp1)) ? Number(plan.riskReward?.netRrTp1) : 0,
      netRrTp2: isFiniteNum(Number(plan.riskReward?.netRrTp2)) ? Number(plan.riskReward?.netRrTp2) : 0,
      estimatedFeePct: isFiniteNum(estimatedFeePct) ? estimatedFeePct : 0,
      fundingCostPct: isFiniteNum(fundingCostPct) ? fundingCostPct : 0,
      slippageBufferPct: isFiniteNum(slippageBufferPct) ? slippageBufferPct : 0,
      estimatedFrictionPct,
      frictionInR,
      entryExpiresAtTs,
      maxHorizonCloseTs,
    },

    evaluationProgress: {
      evaluationMode: '15M_BINANCE_OHLC_CONSERVATIVE',
      lastEvaluatedCandleOpenTs: null,
      lastEvaluatedCandleCloseTs: null,
      candlesEvaluated: 0,
      entryStatus: initialEntryStatus,
      entryZoneTouchedAtTs: null,
      entryZoneTouchCandleOpenTs: null,
      entryFilledAtTs: null,
      entryFillCandleOpenTs: null,
      entryFillPrice: null,
      mfePrice: null,
      maePrice: null,
      mfeR: null,
      maeR: null,
      ambiguities: [],
      incompleteReason: !isNoTrade ? planInvalidReason : null,
    },

    structuralOutcome: {
      status: initialStructStatus,
      partialExitsModeled: false,
      tp1Reached: false,
      tp1ReachedAtTs: null,
      tp1PlanR: rawRrTp1,
      tp2Reached: false,
      tp2ReachedAtTs: null,
      tp2PlanR: rawRrTp2,
      tp3Reached: false,
      tp3ReachedAtTs: null,
      tp3PlanR: rawRrTp3,
      highestMilestone: 'NONE',
      closedAtTs: null,
      exitPrice: null,
      realizedR: null,
      netRealizedR: null,
      markToMarketRAtHorizon: null,
      durationMinutesToClose: null,
      mfePrice: null,
      maePrice: null,
      mfeR: null,
      maeR: null,
    },

    managedOutcome: {
      status: initialManagedStatus,
      outcomeModelParity: 'CONSERVATIVE_15M_OHLC_APPROXIMATION',
      partialExitsModeled: false,
      effectiveStopLoss: isFiniteNum(stopLoss) ? stopLoss : 0,
      trailingStage: 'INITIAL_SL',
      tp1HitAtTs: null,
      trailingLockedAtTs: null,
      closedAtTs: null,
      exitPrice: null,
      realizedR: null,
      netRealizedR: null,
      markToMarketRAtHorizon: null,
      durationMinutesToClose: null,
      mfePrice: null,
      maePrice: null,
      mfeR: null,
      maeR: null,
    },
  };
}

function markIncomplete(
  record: ShadowObservationRecord,
  reason: string
): ShadowObservationRecord {
  if (!isStructuralTerminal(record.structuralOutcome.status)) {
    record.structuralOutcome.status = 'INCOMPLETE_DATA';
    record.structuralOutcome.closedAtTs = null;
    record.structuralOutcome.exitPrice = null;
    record.structuralOutcome.realizedR = null;
    record.structuralOutcome.netRealizedR = null;
  }
  if (!isManagedTerminal(record.managedOutcome.status)) {
    record.managedOutcome.status = 'INCOMPLETE_DATA';
    record.managedOutcome.closedAtTs = null;
    record.managedOutcome.exitPrice = null;
    record.managedOutcome.realizedR = null;
    record.managedOutcome.netRealizedR = null;
  }
  if (
    record.evaluationProgress.entryStatus === 'UNTOUCHED' ||
    record.evaluationProgress.entryStatus === 'ZONE_TOUCHED_ONLY'
  ) {
    record.evaluationProgress.entryStatus = 'INCOMPLETE_DATA';
  }
  record.evaluationProgress.incompleteReason = reason;
  return record;
}

function expirePendingEntry(
  record: ShadowObservationRecord,
  closeTs: number
): ShadowObservationRecord {
  const closedTs = Math.min(closeTs, record.frozenPlan.entryExpiresAtTs);
  record.evaluationProgress.entryStatus = 'EXPIRED_UNFILLED';
  if (!isStructuralTerminal(record.structuralOutcome.status)) {
    record.structuralOutcome.status = 'EXPIRED_UNFILLED';
    record.structuralOutcome.closedAtTs = closedTs;
    record.structuralOutcome.exitPrice = null;
    record.structuralOutcome.realizedR = null;
    record.structuralOutcome.netRealizedR = null;
    record.structuralOutcome.durationMinutesToClose = computeDurationMin(
      record.candleCloseTs,
      closedTs
    );
  }
  if (!isManagedTerminal(record.managedOutcome.status)) {
    record.managedOutcome.status = 'EXPIRED_UNFILLED';
    record.managedOutcome.closedAtTs = closedTs;
    record.managedOutcome.exitPrice = null;
    record.managedOutcome.realizedR = null;
    record.managedOutcome.netRealizedR = null;
    record.managedOutcome.durationMinutesToClose = computeDurationMin(
      record.candleCloseTs,
      closedTs
    );
  }
  return record;
}

function invalidateBeforeFill(
  record: ShadowObservationRecord,
  evalOpenTs: number,
  evalCloseTs: number,
  code: ShadowAmbiguityCode,
  resolution: string
): ShadowObservationRecord {
  record.evaluationProgress.entryStatus = 'INVALIDATED_BEFORE_FILL';
  record.evaluationProgress.entryFilledAtTs = null;
  record.evaluationProgress.entryFillPrice = null;
  appendAmbiguity(record, evalOpenTs, evalCloseTs, code, 'ENTRY', resolution);

  if (!isStructuralTerminal(record.structuralOutcome.status)) {
    record.structuralOutcome.status = 'INVALIDATED_BEFORE_FILL';
    record.structuralOutcome.closedAtTs = evalOpenTs;
    record.structuralOutcome.exitPrice = null;
    record.structuralOutcome.realizedR = null;
    record.structuralOutcome.netRealizedR = null;
    record.structuralOutcome.durationMinutesToClose = computeDurationMin(
      record.candleCloseTs,
      evalOpenTs
    );
  }
  if (!isManagedTerminal(record.managedOutcome.status)) {
    record.managedOutcome.status = 'INVALIDATED_BEFORE_FILL';
    record.managedOutcome.closedAtTs = evalOpenTs;
    record.managedOutcome.exitPrice = null;
    record.managedOutcome.realizedR = null;
    record.managedOutcome.netRealizedR = null;
    record.managedOutcome.durationMinutesToClose = computeDurationMin(
      record.candleCloseTs,
      evalOpenTs
    );
  }
  return record;
}

function applyEntryFilledThenStoppedOut(
  record: ShadowObservationRecord,
  candle: ShadowEvalCandle,
  evalOpenTs: number,
  evalCloseTs: number
): ShadowObservationRecord {
  const opt = record.frozenPlan.entryOptimal;
  const sl = record.frozenPlan.stopLoss;
  const frictionInR = record.frozenPlan.frictionInR;

  record.evaluationProgress.entryStatus = 'ENTRY_FILLED_THEN_STOPPED_OUT';
  record.evaluationProgress.entryZoneTouchedAtTs ??= evalCloseTs;
  record.evaluationProgress.entryZoneTouchCandleOpenTs ??= evalOpenTs;
  record.evaluationProgress.entryFilledAtTs = evalCloseTs;
  record.evaluationProgress.entryFillCandleOpenTs = evalOpenTs;
  record.evaluationProgress.entryFillPrice = opt;

  // Conservative excursion: favorable capped at entryOptimal on SL-same-candle, MAE tracks adverse extreme
  if (record.direction === 'LONG') {
    updateModelExcursion(record, 'STRUCTURAL', opt, candle.low);
    updateModelExcursion(record, 'MANAGED', opt, candle.low);
  } else {
    updateModelExcursion(record, 'STRUCTURAL', candle.high, opt);
    updateModelExcursion(record, 'MANAGED', candle.high, opt);
  }

  appendAmbiguity(
    record,
    evalOpenTs,
    evalCloseTs,
    'ENTRY_AND_SL_SAME_CANDLE',
    'ENTRY',
    'Candle opened on favorable side of entryOptimal and hit stopLoss intrabar; entry filled before stop'
  );

  record.structuralOutcome.status = 'STOPPED_OUT';
  record.structuralOutcome.closedAtTs = evalCloseTs;
  record.structuralOutcome.exitPrice = sl;
  record.structuralOutcome.realizedR = -1.0;
  record.structuralOutcome.netRealizedR = roundR(-1.0 - frictionInR);
  record.structuralOutcome.durationMinutesToClose = computeDurationMin(evalCloseTs, evalCloseTs);

  record.managedOutcome.status = 'STOPPED_OUT';
  record.managedOutcome.closedAtTs = evalCloseTs;
  record.managedOutcome.exitPrice = sl;
  record.managedOutcome.realizedR = -1.0;
  record.managedOutcome.netRealizedR = roundR(-1.0 - frictionInR);
  record.managedOutcome.durationMinutesToClose = computeDurationMin(evalCloseTs, evalCloseTs);

  return record;
}

function evaluateStructuralActiveCandle(
  record: ShadowObservationRecord,
  candle: ShadowEvalCandle,
  evalOpenTs: number,
  evalCloseTs: number
): ActiveCandleExitKind {
  const s = record.structuralOutcome;
  if (isStructuralTerminal(s.status) || s.status !== 'ACTIVE') return 'NONE';

  const dir = record.direction as 'LONG' | 'SHORT';
  const isLong = dir === 'LONG';
  const fillPrice = record.evaluationProgress.entryFillPrice!;
  const riskDist = record.frozenPlan.riskDist;
  const frictionInR = record.frozenPlan.frictionInR;
  const sl = record.frozenPlan.stopLoss;
  const { tp1, tp2, tp3 } = record.frozenPlan;

  const closeStructural = (
    status: ShadowStructuralStatus,
    closedAtTs: number,
    exitPrice: number,
    realizedR: number
  ) => {
    s.status = status;
    s.closedAtTs = closedAtTs;
    s.exitPrice = roundPrice(exitPrice);
    s.realizedR = roundR(realizedR);
    s.netRealizedR = roundR(realizedR - frictionInR);
    s.durationMinutesToClose = computeDurationMin(
      record.evaluationProgress.entryFilledAtTs,
      closedAtTs
    );
  };

  // 1. Open temporal precedence (t = 0)
  if ((isLong && candle.open <= sl) || (!isLong && candle.open >= sl)) {
    appendAmbiguity(
      record,
      evalOpenTs,
      evalCloseTs,
      'GAP_THROUGH_STOP',
      'STRUCTURAL',
      'Candle opened beyond original structural stopLoss; closed at gap open'
    );
    const gapR = computeRawR(dir, fillPrice, riskDist, candle.open);
    closeStructural('STOPPED_OUT', evalOpenTs, candle.open, Math.min(-1.0, gapR));
    return 'AT_OPEN';
  }

  if ((isLong && candle.open >= tp3) || (!isLong && candle.open <= tp3)) {
    if (!s.tp1Reached) {
      s.tp1Reached = true;
      s.tp1ReachedAtTs = evalOpenTs;
    }
    if (!s.tp2Reached) {
      s.tp2Reached = true;
      s.tp2ReachedAtTs = evalOpenTs;
    }
    s.tp3Reached = true;
    s.tp3ReachedAtTs = evalOpenTs;
    s.highestMilestone = 'TP3';
    closeStructural('CLOSED_TP3', evalOpenTs, tp3, s.tp3PlanR);
    return 'AT_OPEN';
  }

  // Open already past tp2 or tp1 at t=0 guarantees those milestones occurred before any intrabar SL
  if ((isLong && candle.open >= tp2) || (!isLong && candle.open <= tp2)) {
    if (!s.tp1Reached) {
      s.tp1Reached = true;
      s.tp1ReachedAtTs = evalOpenTs;
    }
    if (!s.tp2Reached) {
      s.tp2Reached = true;
      s.tp2ReachedAtTs = evalOpenTs;
    }
    s.highestMilestone = 'TP2';
  } else if ((isLong && candle.open >= tp1) || (!isLong && candle.open <= tp1)) {
    if (!s.tp1Reached) {
      s.tp1Reached = true;
      s.tp1ReachedAtTs = evalOpenTs;
    }
    if (s.highestMilestone === 'NONE') s.highestMilestone = 'TP1';
  }

  // 2. Remaining intrabar path: SL conservatively beats unreached intrabar targets
  const hitSlIntrabar = isLong ? candle.low <= sl : candle.high >= sl;
  const hitTp1Intrabar = isLong ? candle.high >= tp1 : candle.low <= tp1;
  const hitTp2Intrabar = isLong ? candle.high >= tp2 : candle.low <= tp2;
  const hitTp3Intrabar = isLong ? candle.high >= tp3 : candle.low <= tp3;

  if (hitSlIntrabar) {
    const anyTargetAlsoTouched =
      (!s.tp1Reached && hitTp1Intrabar) ||
      (!s.tp2Reached && hitTp2Intrabar) ||
      (!s.tp3Reached && hitTp3Intrabar);
    if (anyTargetAlsoTouched) {
      appendAmbiguity(
        record,
        evalOpenTs,
        evalCloseTs,
        'SL_AND_TP_SAME_CANDLE',
        'STRUCTURAL',
        'Candle touched both structural SL and unreached TP target intrabar; SL resolved first'
      );
    }
    closeStructural('STOPPED_OUT', evalCloseTs, sl, -1.0);
    return 'INTRABAR_STOP';
  }

  // No SL hit anywhere on candle: record milestones safely
  if (hitTp1Intrabar && !s.tp1Reached) {
    s.tp1Reached = true;
    s.tp1ReachedAtTs = evalCloseTs;
    if (s.highestMilestone === 'NONE') s.highestMilestone = 'TP1';
  }
  if (hitTp2Intrabar && !s.tp2Reached) {
    s.tp2Reached = true;
    s.tp2ReachedAtTs = evalCloseTs;
    if (s.highestMilestone !== 'TP3') s.highestMilestone = 'TP2';
  }
  if (hitTp3Intrabar && !s.tp3Reached) {
    s.tp3Reached = true;
    s.tp3ReachedAtTs = evalCloseTs;
    s.highestMilestone = 'TP3';
    closeStructural('CLOSED_TP3', evalCloseTs, tp3, s.tp3PlanR);
    return 'INTRABAR_TARGET';
  }
  return 'NONE';
}

function evaluateManagedActiveCandle(
  record: ShadowObservationRecord,
  candle: ShadowEvalCandle,
  evalOpenTs: number,
  evalCloseTs: number
): ActiveCandleExitKind {
  const m = record.managedOutcome;
  if (isManagedTerminal(m.status) || (m.status !== 'ACTIVE' && m.status !== 'TP1_HIT')) {
    return 'NONE';
  }

  const dir = record.direction as 'LONG' | 'SHORT';
  const isLong = dir === 'LONG';
  const fillPrice = record.evaluationProgress.entryFillPrice!;
  const riskDist = record.frozenPlan.riskDist;
  const frictionInR = record.frozenPlan.frictionInR;
  const { tp1, tp2, tp3 } = record.frozenPlan;
  const twoRPrice = isLong ? fillPrice + 2.0 * riskDist : fillPrice - 2.0 * riskDist;
  const profitFloorPrice = isLong ? fillPrice + 0.5 * riskDist : fillPrice - 0.5 * riskDist;

  const closeManaged = (
    status: ShadowManagedStatus,
    closedAtTs: number,
    exitPrice: number,
    realizedR: number
  ) => {
    m.status = status;
    m.closedAtTs = closedAtTs;
    m.exitPrice = roundPrice(exitPrice);
    m.realizedR = roundR(realizedR);
    m.netRealizedR = roundR(realizedR - frictionInR);
    m.durationMinutesToClose = computeDurationMin(
      record.evaluationProgress.entryFilledAtTs,
      closedAtTs
    );
  };

  // 1. Open temporal precedence (t = 0)
  if (
    (isLong && candle.open <= m.effectiveStopLoss) ||
    (!isLong && candle.open >= m.effectiveStopLoss)
  ) {
    appendAmbiguity(
      record,
      evalOpenTs,
      evalCloseTs,
      'GAP_THROUGH_STOP',
      'MANAGED',
      `Candle opened beyond managed effectiveStopLoss (${m.trailingStage}); closed at gap open`
    );
    const gapR = computeRawR(dir, fillPrice, riskDist, candle.open);
    const stopStatus: ShadowManagedStatus =
      m.trailingStage === 'INITIAL_SL'
        ? 'STOPPED_OUT'
        : m.trailingStage === 'BREAKEVEN'
          ? 'BREAKEVEN_EXIT'
          : 'TRAILING_STOP_WIN';
    const cappedR =
      m.trailingStage === 'INITIAL_SL'
        ? Math.min(-1.0, gapR)
        : m.trailingStage === 'BREAKEVEN'
          ? Math.min(0.0, gapR)
          : Math.min(0.5, gapR);
    closeManaged(stopStatus, evalOpenTs, candle.open, cappedR);
    return 'AT_OPEN';
  }

  if ((isLong && candle.open >= tp3) || (!isLong && candle.open <= tp3)) {
    closeManaged('CLOSED_TP3', evalOpenTs, tp3, computeRawR(dir, fillPrice, riskDist, tp3));
    return 'AT_OPEN';
  }

  if ((isLong && candle.open >= tp2) || (!isLong && candle.open <= tp2)) {
    closeManaged('CLOSED_TP2', evalOpenTs, tp2, computeRawR(dir, fillPrice, riskDist, tp2));
    return 'AT_OPEN';
  }

  // Open between TP1 and TP2 promotes ACTIVE -> TP1_HIT & arms BE at t = 0
  let promotedToTp1AtOpen = false;
  if (
    m.status === 'ACTIVE' &&
    ((isLong && candle.open >= tp1) || (!isLong && candle.open <= tp1))
  ) {
    m.status = 'TP1_HIT';
    m.tp1HitAtTs = evalOpenTs;
    m.effectiveStopLoss = fillPrice;
    m.trailingStage = 'BREAKEVEN';
    promotedToTp1AtOpen = true;
  }

  // TP1_HIT already active at candle open (from prior bar or open >= tp1) & open >= +2.0R arms +0.5R at t = 0
  let trailingArmedAtOpen = false;
  if (
    m.status === 'TP1_HIT' &&
    !promotedToTp1AtOpen &&
    m.trailingStage === 'BREAKEVEN' &&
    ((isLong && candle.open >= twoRPrice) || (!isLong && candle.open <= twoRPrice))
  ) {
    m.effectiveStopLoss = roundPrice(profitFloorPrice);
    m.trailingStage = 'PROFIT_LOCK_0_5R';
    m.trailingLockedAtTs = evalOpenTs;
    trailingArmedAtOpen = true;
  }

  // 2. Remaining intrabar range: stop check ALWAYS precedes target checks
  const hitSlIntrabar = isLong
    ? candle.low <= m.effectiveStopLoss
    : candle.high >= m.effectiveStopLoss;
  const hitTp1Intrabar = isLong ? candle.high >= tp1 : candle.low <= tp1;
  const hitTp2Intrabar = isLong ? candle.high >= tp2 : candle.low <= tp2;
  const hitTwoRIntrabar = isLong ? candle.high >= twoRPrice : candle.low <= twoRPrice;

  if (hitSlIntrabar) {
    if (m.trailingStage === 'INITIAL_SL') {
      if (hitTp1Intrabar || hitTp2Intrabar) {
        appendAmbiguity(
          record,
          evalOpenTs,
          evalCloseTs,
          'SL_AND_TP_SAME_CANDLE',
          'MANAGED',
          'Candle touched both initial stopLoss and TP intrabar; STOPPED_OUT resolved conservatively'
        );
      }
      closeManaged('STOPPED_OUT', evalCloseTs, m.effectiveStopLoss, -1.0);
    } else if (m.trailingStage === 'BREAKEVEN') {
      if (hitTp2Intrabar || (!trailingArmedAtOpen && hitTwoRIntrabar)) {
        appendAmbiguity(
          record,
          evalOpenTs,
          evalCloseTs,
          'BE_AND_TP2_SAME_CANDLE',
          'MANAGED',
          'Candle touched breakeven SL and TP2/+2R intrabar; BREAKEVEN_EXIT (0.0R) resolved conservatively'
        );
      }
      closeManaged('BREAKEVEN_EXIT', evalCloseTs, fillPrice, 0.0);
    } else {
      if (hitTp2Intrabar) {
        appendAmbiguity(
          record,
          evalOpenTs,
          evalCloseTs,
          'BE_AND_TP2_SAME_CANDLE',
          'MANAGED',
          'Candle touched +0.5R trailing stop and TP2 intrabar; TRAILING_STOP_WIN (+0.5R) resolved conservatively'
        );
      }
      closeManaged('TRAILING_STOP_WIN', evalCloseTs, m.effectiveStopLoss, 0.5);
    }
    return 'INTRABAR_STOP';
  }

  // !hitSlIntrabar: progress targets conservatively
  if (m.status === 'ACTIVE') {
    if (hitTp1Intrabar) {
      const touchedEntryIntrabar = isLong ? candle.low <= fillPrice : candle.high >= fillPrice;
      const closedBeyondEntry = isLong ? candle.close <= fillPrice : candle.close >= fillPrice;
      if (hitTp2Intrabar) {
        if (touchedEntryIntrabar) {
          appendAmbiguity(
            record,
            evalOpenTs,
            evalCloseTs,
            'TP1_AND_BE_SAME_CANDLE',
            'MANAGED',
            'Candle touched entry, TP1, and TP2 intrabar without hitting SL; conservatively closed at BREAKEVEN_EXIT'
          );
          closeManaged('BREAKEVEN_EXIT', evalCloseTs, fillPrice, 0.0);
          return 'INTRABAR_STOP';
        }
        // Continuous path from <tp1 to >=tp2 without touching SL or BE
        closeManaged('CLOSED_TP2', evalCloseTs, tp2, computeRawR(dir, fillPrice, riskDist, tp2));
        return 'INTRABAR_TARGET';
      }

      if (closedBeyondEntry) {
        appendAmbiguity(
          record,
          evalOpenTs,
          evalCloseTs,
          'TP1_AND_BE_SAME_CANDLE',
          'MANAGED',
          'Candle hit TP1 and closed back beyond entry; conservatively closed as BREAKEVEN_EXIT (0.0R)'
        );
        closeManaged('BREAKEVEN_EXIT', evalCloseTs, fillPrice, 0.0);
        return 'INTRABAR_STOP';
      }

      m.status = 'TP1_HIT';
      m.tp1HitAtTs = evalCloseTs;
      m.effectiveStopLoss = fillPrice;
      m.trailingStage = 'BREAKEVEN';
      return 'NONE';
    }
    return 'NONE';
  }

  // m.status === 'TP1_HIT'
  if (hitTp2Intrabar) {
    closeManaged('CLOSED_TP2', evalCloseTs, tp2, computeRawR(dir, fillPrice, riskDist, tp2));
    return 'INTRABAR_TARGET';
  }

  if (hitTwoRIntrabar && m.trailingStage === 'BREAKEVEN' && !promotedToTp1AtOpen) {
    const closeAboveFloor = isLong
      ? candle.close > profitFloorPrice
      : candle.close < profitFloorPrice;
    if (closeAboveFloor) {
      m.effectiveStopLoss = roundPrice(profitFloorPrice);
      m.trailingStage = 'PROFIT_LOCK_0_5R';
      m.trailingLockedAtTs = evalCloseTs;
    } else {
      appendAmbiguity(
        record,
        evalOpenTs,
        evalCloseTs,
        'TP1_AND_TRAILING_UPGRADE_SAME_CANDLE',
        'MANAGED',
        'Candle reached +2.0R but closed back past +0.5R floor; kept BREAKEVEN without claiming +0.5R lock'
      );
    }
  }

  return 'NONE';
}

export function evaluateObservationOnCandle(
  inputRecord: ShadowObservationRecord,
  candle: ShadowEvalCandle,
  nowMs?: number,
  options?: { skipTrailingSkew?: boolean }
): ShadowObservationRecord {
  const record: ShadowObservationRecord = structuredClone(inputRecord);

  // Guard completely malformed record envelopes before dereferencing nested structures
  if (
    typeof record !== 'object' ||
    record === null ||
    typeof record.evaluationProgress !== 'object' ||
    record.evaluationProgress === null ||
    typeof record.structuralOutcome !== 'object' ||
    record.structuralOutcome === null ||
    typeof record.managedOutcome !== 'object' ||
    record.managedOutcome === null
  ) {
    return record;
  }

  if (isBothModelsTerminal(record)) {
    return record;
  }

  // Validate enums, frozen plan geometry, timestamps, and active-state invariants before evaluating any candle
  if (!Array.isArray(record.evaluationProgress.ambiguities)) {
    record.evaluationProgress.ambiguities = [];
  }
  if (
    !isValidPopulation(record.population) ||
    !ALL_ENTRY_STATUSES.has(record.evaluationProgress.entryStatus) ||
    !ALL_STRUCTURAL_STATUSES.has(record.structuralOutcome.status) ||
    !ALL_MANAGED_STATUSES.has(record.managedOutcome.status) ||
    !ALL_TRAILING_STAGES.has(record.managedOutcome.trailingStage)
  ) {
    return markIncomplete(record, 'INVALID_OBSERVATION_STATUS');
  }
  if (
    (record.structuralOutcome.status === 'PENDING_ENTRY') !==
    (record.managedOutcome.status === 'PENDING_ENTRY')
  ) {
    return markIncomplete(record, 'INVALID_ACTIVE_OBSERVATION_STATE');
  }
  if (record.direction !== 'LONG' && record.direction !== 'SHORT') {
    return markIncomplete(record, 'INVALID_FROZEN_PLAN_LEVELS');
  }
  if (!hasFinitePlanRs(record.structuralOutcome)) {
    return markIncomplete(record, 'INVALID_FROZEN_PLAN_LEVELS');
  }
  if (
    !isFinitePos(record.candleOpenTs) ||
    !isFinitePos(record.candleCloseTs) ||
    record.candleCloseTs < record.candleOpenTs
  ) {
    return markIncomplete(record, 'INVALID_FROZEN_PLAN_TIMESTAMPS');
  }
  if (
    typeof record.frozenPlan !== 'object' ||
    record.frozenPlan === null ||
    Array.isArray(record.frozenPlan)
  ) {
    return markIncomplete(record, 'INVALID_FROZEN_PLAN_LEVELS');
  }
  const invalidPlanReason = validateFrozenPlanGeometry(
    record.direction,
    record.frozenPlan,
    record.candleCloseTs
  );
  if (invalidPlanReason) {
    return markIncomplete(record, invalidPlanReason);
  }
  if (
    !isValidActiveObservationState(
      record.direction,
      record.frozenPlan,
      record.evaluationProgress,
      record.structuralOutcome.status,
      record.managedOutcome
    )
  ) {
    return markIncomplete(record, 'INVALID_ACTIVE_OBSERVATION_STATE');
  }

  // Binance confirmed closed 15m candles ONLY — never evaluate CryptoCompare or unclosed bars
  if (!isConfirmedBinanceClosedCandle(candle, !options?.skipTrailingSkew, nowMs)) {
    return record;
  }

  const evalOpenTs = Number(candle.timestamp);
  const evalCloseTs = resolveShadowCandleCloseTs(candle);

  // Zero look-ahead guard: ignore signal candle and anything prior
  if (evalOpenTs <= record.candleCloseTs) {
    return record;
  }

  // Idempotency guard: never re-evaluate same or earlier candle
  if (
    record.evaluationProgress.lastEvaluatedCandleOpenTs !== null &&
    evalOpenTs <= record.evaluationProgress.lastEvaluatedCandleOpenTs
  ) {
    return record;
  }

  // Sequence continuity guard: detect missing 15m slots immediately
  const expectedNextOpenTs =
    (record.evaluationProgress.lastEvaluatedCandleOpenTs ?? record.candleOpenTs) + FIFTEEN_MIN_MS;
  if (evalOpenTs !== expectedNextOpenTs) {
    return markIncomplete(record, 'MISSING_15M_CANDLE_GAP');
  }

  record.evaluationProgress.lastEvaluatedCandleOpenTs = evalOpenTs;
  record.evaluationProgress.lastEvaluatedCandleCloseTs = evalCloseTs;
  record.evaluationProgress.candlesEvaluated += 1;

  // Entry Phase
  const pendingEntry =
    record.structuralOutcome.status === 'PENDING_ENTRY' &&
    record.managedOutcome.status === 'PENDING_ENTRY';

  if (pendingEntry) {
    // Reject straddling or post-expiry bars strictly using evalCloseTs <= entryExpiresAtTs
    if (evalCloseTs > record.frozenPlan.entryExpiresAtTs) {
      return expirePendingEntry(record, evalCloseTs);
    }

    const dir = record.direction as 'LONG' | 'SHORT';
    const isLong = dir === 'LONG';
    const opt = record.frozenPlan.entryOptimal;
    const sl = record.frozenPlan.stopLoss;
    const lowZ = record.frozenPlan.entryLow;
    const highZ = record.frozenPlan.entryHigh;

    // 1. Open at/beyond SL
    if ((isLong && candle.open <= sl) || (!isLong && candle.open >= sl)) {
      return invalidateBeforeFill(
        record,
        evalOpenTs,
        evalCloseTs,
        'GAP_OPEN_BEYOND_STOP',
        'Candle opened beyond original stopLoss before valid entry could be established'
      );
    }

    // 2. Open beyond entryOptimal (toward SL) and hits SL on same bar -> ordering unknowable
    const openedPastOptBeforeSl = isLong
      ? candle.open > sl && candle.open < opt
      : candle.open < sl && candle.open > opt;

    if (openedPastOptBeforeSl) {
      const hitSl = isLong ? candle.low <= sl : candle.high >= sl;
      if (hitSl) {
        return invalidateBeforeFill(
          record,
          evalOpenTs,
          evalCloseTs,
          'OPEN_PAST_ENTRY_AND_STOP_SAME_CANDLE',
          'Candle opened past entryOptimal toward stopLoss and hit SL intrabar; entry/stop ordering unknowable'
        );
      }
      const tradedOpt = isLong ? candle.high >= opt : candle.low <= opt;
      if (!tradedOpt) {
        const touchedZone = isLong ? candle.high >= lowZ : candle.low <= highZ;
        if (touchedZone) {
          record.evaluationProgress.entryStatus = 'ZONE_TOUCHED_ONLY';
          record.evaluationProgress.entryZoneTouchedAtTs ??= evalCloseTs;
          record.evaluationProgress.entryZoneTouchCandleOpenTs ??= evalOpenTs;
        }
        if (evalCloseTs === record.frozenPlan.entryExpiresAtTs) {
          return expirePendingEntry(record, evalCloseTs);
        }
        return record;
      }

      // Filled conservatively at entryOptimal (SL untouched); targets suppressed on entry bar
      record.evaluationProgress.entryStatus = 'FILLED';
      record.evaluationProgress.entryZoneTouchedAtTs ??= evalCloseTs;
      record.evaluationProgress.entryZoneTouchCandleOpenTs ??= evalOpenTs;
      record.evaluationProgress.entryFilledAtTs = evalCloseTs;
      record.evaluationProgress.entryFillCandleOpenTs = evalOpenTs;
      record.evaluationProgress.entryFillPrice = opt;
      if (isLong) {
        updateModelExcursion(record, 'STRUCTURAL', opt, candle.low);
        updateModelExcursion(record, 'MANAGED', opt, candle.low);
      } else {
        updateModelExcursion(record, 'STRUCTURAL', candle.high, opt);
        updateModelExcursion(record, 'MANAGED', candle.high, opt);
      }
      if (
        (isLong && candle.high >= record.frozenPlan.tp1) ||
        (!isLong && candle.low <= record.frozenPlan.tp1)
      ) {
        appendAmbiguity(
          record,
          evalOpenTs,
          evalCloseTs,
          'ENTRY_AND_TP_SAME_CANDLE',
          'ENTRY',
          'Entry and target touched on same candle; target evaluation deferred to next closed bar'
        );
      }
      record.structuralOutcome.status = 'ACTIVE';
      record.managedOutcome.status = 'ACTIVE';
      return record;
    }

    // 3. Open on favorable side of entryOptimal
    const hitSlOnFavSide = isLong ? candle.low <= sl : candle.high >= sl;
    if (hitSlOnFavSide) {
      return applyEntryFilledThenStoppedOut(record, candle, evalOpenTs, evalCloseTs);
    }

    const hitOptOnFavSide = isLong ? candle.low <= opt : candle.high >= opt;
    if (hitOptOnFavSide) {
      record.evaluationProgress.entryStatus = 'FILLED';
      record.evaluationProgress.entryZoneTouchedAtTs ??= evalCloseTs;
      record.evaluationProgress.entryZoneTouchCandleOpenTs ??= evalOpenTs;
      record.evaluationProgress.entryFilledAtTs = evalCloseTs;
      record.evaluationProgress.entryFillCandleOpenTs = evalOpenTs;
      record.evaluationProgress.entryFillPrice = opt;
      if (isLong) {
        updateModelExcursion(record, 'STRUCTURAL', opt, candle.low);
        updateModelExcursion(record, 'MANAGED', opt, candle.low);
      } else {
        updateModelExcursion(record, 'STRUCTURAL', candle.high, opt);
        updateModelExcursion(record, 'MANAGED', candle.high, opt);
      }
      if (
        (isLong && candle.high >= record.frozenPlan.tp1) ||
        (!isLong && candle.low <= record.frozenPlan.tp1)
      ) {
        appendAmbiguity(
          record,
          evalOpenTs,
          evalCloseTs,
          'ENTRY_AND_TP_SAME_CANDLE',
          'ENTRY',
          'Candle opened beyond/above target or touched target and entryOptimal on same bar; targets deferred to next bar'
        );
      }
      record.structuralOutcome.status = 'ACTIVE';
      record.managedOutcome.status = 'ACTIVE';
      return record;
    }

    // Outer zone edge touch without reaching entryOptimal
    const touchedOuterEdge = isLong
      ? candle.low <= highZ && candle.low > opt
      : candle.high >= lowZ && candle.high < opt;
    if (touchedOuterEdge) {
      record.evaluationProgress.entryStatus = 'ZONE_TOUCHED_ONLY';
      record.evaluationProgress.entryZoneTouchedAtTs ??= evalCloseTs;
      record.evaluationProgress.entryZoneTouchCandleOpenTs ??= evalOpenTs;
    }

    if (evalCloseTs === record.frozenPlan.entryExpiresAtTs) {
      return expirePendingEntry(record, evalCloseTs);
    }
    return record;
  }

  // Post-entry active evaluation (runs strictly on candles after entryFillCandleOpenTs)
  if (
    record.evaluationProgress.entryFillCandleOpenTs !== null &&
    evalOpenTs <= record.evaluationProgress.entryFillCandleOpenTs
  ) {
    return record;
  }

  // Horizon boundary check: if candle straddles strictly past maxHorizon without closing at exact horizon
  if (evalOpenTs > record.frozenPlan.maxHorizonCloseTs) {
    const dir = record.direction as 'LONG' | 'SHORT';
    const fill = record.evaluationProgress.entryFillPrice!;
    const mtm = computeRawR(dir, fill, record.frozenPlan.riskDist, candle.open);
    if (!isStructuralTerminal(record.structuralOutcome.status)) {
      record.structuralOutcome.status = 'EXPIRED_IN_PROGRESS';
      record.structuralOutcome.closedAtTs = record.frozenPlan.maxHorizonCloseTs;
      record.structuralOutcome.exitPrice = roundPrice(candle.open);
      record.structuralOutcome.markToMarketRAtHorizon = mtm;
      record.structuralOutcome.durationMinutesToClose = computeDurationMin(
        record.evaluationProgress.entryFilledAtTs,
        record.frozenPlan.maxHorizonCloseTs
      );
    }
    if (!isManagedTerminal(record.managedOutcome.status)) {
      record.managedOutcome.status = 'EXPIRED_IN_PROGRESS';
      record.managedOutcome.closedAtTs = record.frozenPlan.maxHorizonCloseTs;
      record.managedOutcome.exitPrice = roundPrice(candle.open);
      record.managedOutcome.markToMarketRAtHorizon = mtm;
      record.managedOutcome.durationMinutesToClose = computeDurationMin(
        record.evaluationProgress.entryFilledAtTs,
        record.frozenPlan.maxHorizonCloseTs
      );
    }
    return record;
  }

  const structWasActive = !isStructuralTerminal(record.structuralOutcome.status);
  const managedWasActive = !isManagedTerminal(record.managedOutcome.status);

  const structExitKind = evaluateStructuralActiveCandle(record, candle, evalOpenTs, evalCloseTs);
  const managedExitKind = evaluateManagedActiveCandle(record, candle, evalOpenTs, evalCloseTs);

  // Snapshot pre-candle legacy evaluationProgress baseline before updating either model so
  // STRUCTURAL cannot overwrite evaluationProgress before MANAGED seeds from it; sync after both finish.
  if (structWasActive || managedWasActive) {
    const legacyBaseline: LegacyExcursionBaseline = {
      mfePrice: record.evaluationProgress.mfePrice,
      maePrice: record.evaluationProgress.maePrice,
      mfeR: record.evaluationProgress.mfeR,
      maeR: record.evaluationProgress.maeR,
    };
    const excursionOpts: ExcursionUpdateOptions = { legacyBaseline, deferLegacySync: true };
    if (structWasActive) {
      applyPostEntryModelExcursion(record, 'STRUCTURAL', structExitKind, candle, excursionOpts);
    }
    if (managedWasActive) {
      applyPostEntryModelExcursion(record, 'MANAGED', managedExitKind, candle, excursionOpts);
    }
    syncLegacyCombinedExcursion(record);
  }

  // 48-hour exact horizon close check at bar #192
  if (evalCloseTs >= record.frozenPlan.maxHorizonCloseTs) {
    const dir = record.direction as 'LONG' | 'SHORT';
    const fill = record.evaluationProgress.entryFillPrice!;
    const mtm = computeRawR(dir, fill, record.frozenPlan.riskDist, candle.close);
    const horizonTs = record.frozenPlan.maxHorizonCloseTs;

    if (!isStructuralTerminal(record.structuralOutcome.status)) {
      record.structuralOutcome.status = 'EXPIRED_IN_PROGRESS';
      record.structuralOutcome.closedAtTs = horizonTs;
      record.structuralOutcome.exitPrice = roundPrice(candle.close);
      record.structuralOutcome.markToMarketRAtHorizon = mtm;
      record.structuralOutcome.durationMinutesToClose = computeDurationMin(
        record.evaluationProgress.entryFilledAtTs,
        horizonTs
      );
    }
    if (!isManagedTerminal(record.managedOutcome.status)) {
      record.managedOutcome.status = 'EXPIRED_IN_PROGRESS';
      record.managedOutcome.closedAtTs = horizonTs;
      record.managedOutcome.exitPrice = roundPrice(candle.close);
      record.managedOutcome.markToMarketRAtHorizon = mtm;
      record.managedOutcome.durationMinutesToClose = computeDurationMin(
        record.evaluationProgress.entryFilledAtTs,
        horizonTs
      );
    }
  }

  return record;
}

export function evaluateObservationOnCandles(
  inputRecord: ShadowObservationRecord,
  candles: ShadowEvalCandle[],
  nowMs?: number,
  options?: { skipTrailingSkew?: boolean }
): ShadowObservationRecord {
  const sorted = [...candles]
    .filter((c) => isFinitePos(c.timestamp))
    .sort((a, b) => Number(a.timestamp) - Number(b.timestamp));

  let latestBinanceOpenTs = -1;
  for (const c of sorted) {
    if (c.provider === 'BINANCE' && isValidShadowCandleShape(c)) {
      latestBinanceOpenTs = Math.max(latestBinanceOpenTs, Number(c.timestamp));
    }
  }

  let current = structuredClone(inputRecord);
  for (let i = 0; i < sorted.length; i++) {
    if (
      typeof current?.structuralOutcome !== 'object' ||
      current.structuralOutcome === null ||
      typeof current?.managedOutcome !== 'object' ||
      current.managedOutcome === null ||
      isBothModelsTerminal(current)
    ) {
      break;
    }
    const c = sorted[i];
    if (Number(c.timestamp) <= current.candleCloseTs) continue;
    if (c.provider !== 'BINANCE') {
      // Do not evaluate CryptoCompare bars; pause safely until Binance resumes
      break;
    }
    // Use latestBinanceOpenTs so duplicate timestamps or trailing non-Binance bars cannot relax the 15s guard
    const applyTrailingSkew =
      !options?.skipTrailingSkew && Number(c.timestamp) === latestBinanceOpenTs;
    if (!isConfirmedBinanceClosedCandle(c, applyTrailingSkew, nowMs)) {
      continue;
    }
    current = evaluateObservationOnCandle(current, c, nowMs, {
      ...options,
      skipTrailingSkew: !applyTrailingSkew,
    });
  }
  return current;
}

function emptyBucketStats(): ShadowOutcomeBucketStats {
  return {
    total: 0,
    resolved: 0,
    unresolved: 0,
    wins: 0,
    losses: 0,
    breakevens: 0,
    trailingWins: 0,
    expiredUnfilled: 0,
    expiredInProgress: 0,
    invalidatedBeforeFill: 0,
    incompleteData: 0,
    noTradeSkipped: 0,
    decidedCount: 0,
    decidedWinRatePct: null,
    netRealizedRTotal: 0,
    rawRealizedRTotal: 0,
  };
}

function summarizePopulationRecords(records: ShadowObservationRecord[]): ShadowPopulationSummary {
  const structural = emptyBucketStats();
  const managed = emptyBucketStats();
  let filledCount = 0;
  let zoneTouchedOnlyCount = 0;

  for (const r of records) {
    if (
      r.evaluationProgress.entryStatus === 'FILLED' ||
      r.evaluationProgress.entryStatus === 'ENTRY_FILLED_THEN_STOPPED_OUT'
    ) {
      filledCount += 1;
    } else if (r.evaluationProgress.entryStatus === 'ZONE_TOUCHED_ONLY') {
      zoneTouchedOnlyCount += 1;
    }

    // Structural bucket
    structural.total += 1;
    const ss = r.structuralOutcome.status;
    if (isStructuralTerminal(ss)) structural.resolved += 1;
    else structural.unresolved += 1;

    if (ss === 'CLOSED_TP3') structural.wins += 1;
    else if (ss === 'STOPPED_OUT') structural.losses += 1;
    else if (ss === 'EXPIRED_UNFILLED') structural.expiredUnfilled += 1;
    else if (ss === 'EXPIRED_IN_PROGRESS') structural.expiredInProgress += 1;
    else if (ss === 'INVALIDATED_BEFORE_FILL') structural.invalidatedBeforeFill += 1;
    else if (ss === 'INCOMPLETE_DATA') structural.incompleteData += 1;
    else if (ss === 'NO_TRADE_SKIPPED') structural.noTradeSkipped += 1;

    if (r.structuralOutcome.realizedR !== null) {
      structural.rawRealizedRTotal = roundR(
        structural.rawRealizedRTotal + r.structuralOutcome.realizedR
      );
    }
    if (r.structuralOutcome.netRealizedR !== null) {
      structural.netRealizedRTotal = roundR(
        structural.netRealizedRTotal + r.structuralOutcome.netRealizedR
      );
    }

    // Managed bucket
    managed.total += 1;
    const ms = r.managedOutcome.status;
    if (isManagedTerminal(ms)) managed.resolved += 1;
    else managed.unresolved += 1;

    if (ms === 'CLOSED_TP2' || ms === 'CLOSED_TP3') managed.wins += 1;
    else if (ms === 'TRAILING_STOP_WIN') managed.trailingWins += 1;
    else if (ms === 'BREAKEVEN_EXIT') managed.breakevens += 1;
    else if (ms === 'STOPPED_OUT') managed.losses += 1;
    else if (ms === 'EXPIRED_UNFILLED') managed.expiredUnfilled += 1;
    else if (ms === 'EXPIRED_IN_PROGRESS') managed.expiredInProgress += 1;
    else if (ms === 'INVALIDATED_BEFORE_FILL') managed.invalidatedBeforeFill += 1;
    else if (ms === 'INCOMPLETE_DATA') managed.incompleteData += 1;
    else if (ms === 'NO_TRADE_SKIPPED') managed.noTradeSkipped += 1;

    if (r.managedOutcome.realizedR !== null) {
      managed.rawRealizedRTotal = roundR(managed.rawRealizedRTotal + r.managedOutcome.realizedR);
    }
    if (r.managedOutcome.netRealizedR !== null) {
      managed.netRealizedRTotal = roundR(
        managed.netRealizedRTotal + r.managedOutcome.netRealizedR
      );
    }
  }

  const structDecided = structural.wins + structural.losses;
  structural.decidedCount = structDecided;
  structural.decidedWinRatePct =
    structDecided > 0 ? Number(((structural.wins / structDecided) * 100).toFixed(1)) : null;

  const managedPositive = managed.wins + managed.trailingWins;
  const managedDecided = managedPositive + managed.losses;
  managed.decidedCount = managedDecided;
  managed.decidedWinRatePct =
    managedDecided > 0 ? Number(((managedPositive / managedDecided) * 100).toFixed(1)) : null;

  return {
    totalObservations: records.length,
    filledCount,
    zoneTouchedOnlyCount,
    structural,
    managed,
  };
}

function getGapMissingInterior(gap: ShadowDataGapRecord): { start: number; end: number } {
  const leftInclusive =
    Boolean(gap.intervalLeftInclusive) ||
    (gap.reason === 'PENDING_QUEUE_OVERFLOW' &&
      gap.intervalLeftInclusive === undefined &&
      gap.firstMissingCandleOpenTs === gap.fromCandleOpenTs);
  return {
    start: leftInclusive ? gap.fromCandleOpenTs : gap.fromCandleOpenTs + 1,
    end: gap.toCandleOpenTs - 1,
  };
}

function computePopulationGapWindow(
  records: ShadowObservationRecord[],
  continuity: ShadowContinuityMetadata,
  hasUnresolvedPendingCycles: boolean
): ShadowPopulationGapWindow {
  const gaps = continuity.recentGaps;
  const globalGapCountOutsideRetention = Math.max(0, continuity.totalGapEvents - gaps.length);

  if (records.length === 0) {
    return {
      totalGapEventsInWindow: 0,
      totalMissingCyclesInWindow: 0,
      earliestObservationCandleOpenTs: null,
      latestObservationCandleOpenTs: null,
      latestEvaluationCandleOpenTs: null,
      hasGapsInWindow: false,
      hasUnresolvedPendingCycles,
      retentionTruncated: false,
      globalGapCountOutsideRetention,
    };
  }

  let earliest = Number.POSITIVE_INFINITY;
  let latest = Number.NEGATIVE_INFINITY;
  let latestEval = Number.NEGATIVE_INFINITY;
  for (const r of records) {
    if (r.candleOpenTs < earliest) earliest = r.candleOpenTs;
    if (r.candleOpenTs > latest) latest = r.candleOpenTs;

    let recEnd = r.candleOpenTs;
    if (r.evaluationProgress.lastEvaluatedCandleOpenTs !== null) {
      recEnd = Math.max(recEnd, r.evaluationProgress.lastEvaluatedCandleOpenTs);
    }

    if (!isBothModelsTerminal(r)) {
      if (continuity.lastCommittedCycleCandleOpenTs !== null) {
        recEnd = Math.max(recEnd, continuity.lastCommittedCycleCandleOpenTs);
      }
    } else {
      const closedCandidates = [r.structuralOutcome.closedAtTs, r.managedOutcome.closedAtTs].filter(
        (ts): ts is number => ts !== null && isFinitePos(ts) && ts > r.candleCloseTs
      );
      const lastEvalOpen = r.evaluationProgress.lastEvaluatedCandleOpenTs;
      for (const closedAt of closedCandidates) {
        // R5: Handle exact exclusive boundary closeTime (open + 900_000) without shifting recEnd to open + 1.
        const closedOpenEstimate =
          lastEvalOpen !== null && closedAt <= lastEvalOpen + FIFTEEN_MIN_MS
            ? lastEvalOpen
            : closedAt % FIFTEEN_MIN_MS === 0 || (closedAt - r.candleOpenTs) % FIFTEEN_MIN_MS === 0
              ? closedAt - FIFTEEN_MIN_MS
              : closedAt - (FIFTEEN_MIN_MS - 1);
        recEnd = Math.max(recEnd, closedOpenEstimate);
      }
      if (
        (r.structuralOutcome.status === 'INCOMPLETE_DATA' ||
          r.managedOutcome.status === 'INCOMPLETE_DATA') &&
        !IMMEDIATE_INCOMPLETE_REASONS.has(r.evaluationProgress.incompleteReason ?? '')
      ) {
        recEnd = Math.max(
          recEnd,
          (r.evaluationProgress.lastEvaluatedCandleOpenTs ?? r.candleOpenTs) + FIFTEEN_MIN_MS
        );
      }
    }

    if (recEnd > latestEval) latestEval = recEnd;
  }

  const overlapping: Array<{ gap: ShadowDataGapRecord; start: number; end: number }> = [];
  for (const g of gaps) {
    const interior = getGapMissingInterior(g);
    if (interior.end >= earliest && interior.start <= latestEval) {
      overlapping.push({ gap: g, start: interior.start, end: interior.end });
    }
  }
  overlapping.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));

  let totalGapEventsInWindow = 0;
  let totalMissingCyclesInWindow = 0;
  let cluster: Array<{ gap: ShadowDataGapRecord; start: number; end: number }> = [];
  let clusterStart = 0;
  let clusterEnd = 0;

  const flushCluster = () => {
    if (cluster.length === 0) return;
    totalGapEventsInWindow += 1;
    if (cluster.length === 1) {
      totalMissingCyclesInWindow += cluster[0].gap.missingCycleCount;
    } else {
      const leftInclusive = cluster.some(
        (item) => item.start === clusterStart && Boolean(item.gap.intervalLeftInclusive)
      );
      const mergedFrom = leftInclusive ? clusterStart : clusterStart - 1;
      const mergedTo = clusterEnd + 1;
      const mergedDelta = Math.max(0, mergedTo - mergedFrom);
      const maxMemberMissing = cluster.reduce(
        (max, item) => Math.max(max, item.gap.missingCycleCount),
        0
      );
      const unionSlots =
        mergedDelta % FIFTEEN_MIN_MS === 0
          ? Math.max(0, Math.floor(mergedDelta / FIFTEEN_MIN_MS) - (leftInclusive ? 0 : 1))
          : Math.max(0, Math.floor((mergedDelta - 1) / FIFTEEN_MIN_MS) + (leftInclusive ? 1 : 0));
      totalMissingCyclesInWindow += Math.max(unionSlots, maxMemberMissing);
    }
    cluster = [];
  };

  for (const item of overlapping) {
    if (cluster.length === 0) {
      cluster = [item];
      clusterStart = item.start;
      clusterEnd = item.end;
    } else if (item.start <= clusterEnd) {
      cluster.push(item);
      if (item.end > clusterEnd) clusterEnd = item.end;
    } else {
      flushCluster();
      cluster = [item];
      clusterStart = item.start;
      clusterEnd = item.end;
    }
  }
  flushCluster();

  let oldestRetainedGapFrom = Number.POSITIVE_INFINITY;
  for (const g of gaps) {
    if (g.fromCandleOpenTs < oldestRetainedGapFrom) oldestRetainedGapFrom = g.fromCandleOpenTs;
  }
  const retentionTruncated =
    globalGapCountOutsideRetention > 0 && (gaps.length === 0 || earliest < oldestRetainedGapFrom);

  return {
    totalGapEventsInWindow,
    totalMissingCyclesInWindow,
    earliestObservationCandleOpenTs: earliest,
    latestObservationCandleOpenTs: latest,
    latestEvaluationCandleOpenTs: latestEval,
    hasGapsInWindow: totalGapEventsInWindow > 0,
    hasUnresolvedPendingCycles,
    retentionTruncated,
    globalGapCountOutsideRetention,
  };
}

function buildDefaultContinuityMetadata(): ShadowContinuityMetadata {
  return {
    watermarkInitialized: false,
    legacyWatermarkBootstrap: false,
    lastCommittedCycleCandleOpenTs: null,
    lastCommittedCycleCandleCloseTs: null,
    totalGapEvents: 0,
    totalMissingCycles: 0,
    totalOverflowDroppedCycles: 0,
    retainedGapCount: 0,
    maxRetainedGaps: MAX_DATA_GAPS,
    hasGaps: false,
    lastGapAt: null,
    recentGaps: [],
    continuityDegraded: false,
    continuityDegradedReasons: [],
    pendingNonBinanceInterruption: false,
  };
}

export function computeShadowSummary(
  allRecords: ShadowObservationRecord[],
  meta: {
    activeCount: number;
    terminalCount: number;
    archivedTerminalCount: number;
    retainedArchivedCount?: number;
    recoveredArchivedInMemoryCount?: number;
    continuity?: ShadowContinuityMetadata;
    persistenceState?: ShadowPersistenceState;
    nowMs?: number;
  }
): ShadowSummaryReport {
  const confirmed = allRecords.filter((r) => r.population === 'CONFIRMED_ELIGIBLE');
  const counterfactual = allRecords.filter((r) => r.population === 'COUNTERFACTUAL');
  const diagnostic = allRecords.filter((r) => r.population === 'DIAGNOSTIC_LIFECYCLE');
  const recoveredCount = Math.max(0, meta.recoveredArchivedInMemoryCount ?? 0);
  const retainedCount = Math.max(0, meta.retainedArchivedCount ?? 0);
  const archiveRecordsExcludedFromKpis = Math.max(0, meta.archivedTerminalCount - recoveredCount);

  const continuity = meta.continuity ? structuredClone(meta.continuity) : buildDefaultContinuityMetadata();
  const persistenceState = meta.persistenceState ? structuredClone(meta.persistenceState) : undefined;
  const hasUnresolvedPending = Boolean(
    persistenceState?.hasPendingCommit ||
      persistenceState?.health === 'DEGRADED_POST_WAL_FAILURE' ||
      Boolean(persistenceState?.pendingWalCommit) ||
      persistenceState?.hasUnsavedReadOnlyUpdates ||
      meta.terminalCount > MAX_TERMINAL_ACTIVE_RECORDS
  );

  let dataCompleteness: ShadowDataCompletenessStatus = 'COMPLETE';
  if (hasUnresolvedPending) {
    dataCompleteness = 'DEGRADED_PENDING_COMMIT';
  } else if (continuity.continuityDegraded) {
    dataCompleteness = 'DEGRADED_RECOVERY_LIMITED';
  } else if (continuity.totalGapEvents > 0) {
    dataCompleteness = 'INCOMPLETE_GAPS_RECORDED';
  } else if (continuity.legacyWatermarkBootstrap) {
    dataCompleteness = 'COMPLETE_WITH_LEGACY_START';
  }

  return {
    schemaVersion: SHADOW_SCHEMA_VERSION,
    generatedAt: new Date(meta.nowMs ?? Date.now()).toISOString(),
    evaluationMode: '15M_BINANCE_OHLC_CONSERVATIVE',
    managedParityLabel: 'CONSERVATIVE_15M_OHLC_APPROXIMATION',
    summaryScope: 'RETAINED_IN_MEMORY_WINDOW_ONLY',
    includesArchivedInKpis: false,
    includesRecoveredArchivedInKpis: recoveredCount > 0,
    retainedTerminalWindowLimit: MAX_TERMINAL_ACTIVE_RECORDS,
    archivedCountSemantics: 'CUMULATIVE_EVER_ARCHIVED',
    totalActiveInMemory: meta.activeCount,
    totalTerminalInMemory: meta.terminalCount,
    archivedTerminalCount: meta.archivedTerminalCount,
    retainedArchivedCount: retainedCount,
    recoveredArchivedInMemoryCount: recoveredCount,
    archiveRetentionScope: {
      maxLines: MAX_ARCHIVE_LINES,
      maxBytes: MAX_ARCHIVE_BYTES,
      rotationStrategy: 'ATOMIC_TAIL_TRIM',
      archiveRecordsExcludedFromKpis,
    },
    dataCompleteness,
    continuity,
    ...(persistenceState ? { persistenceState } : {}),
    populationGapWindows: {
      confirmedEligible: computePopulationGapWindow(confirmed, continuity, hasUnresolvedPending),
      counterfactual: computePopulationGapWindow(counterfactual, continuity, hasUnresolvedPending),
      diagnosticLifecycle: computePopulationGapWindow(diagnostic, continuity, hasUnresolvedPending),
    },
    populations: {
      confirmedEligible: {
        all: summarizePopulationRecords(confirmed),
        futures: summarizePopulationRecords(confirmed.filter((r) => r.market === 'FUTURES')),
        spot: summarizePopulationRecords(confirmed.filter((r) => r.market === 'SPOT')),
      },
      counterfactual: {
        all: summarizePopulationRecords(counterfactual),
        futures: summarizePopulationRecords(counterfactual.filter((r) => r.market === 'FUTURES')),
        spot: summarizePopulationRecords(counterfactual.filter((r) => r.market === 'SPOT')),
        byState: {
          DEVELOPING: summarizePopulationRecords(
            counterfactual.filter((r) => r.opportunityStateAtCapture === 'DEVELOPING')
          ),
          WATCH: summarizePopulationRecords(
            counterfactual.filter((r) => r.opportunityStateAtCapture === 'WATCH')
          ),
          BLOCKED: summarizePopulationRecords(
            counterfactual.filter((r) => r.opportunityStateAtCapture === 'BLOCKED')
          ),
        },
      },
      diagnosticLifecycle: {
        all: summarizePopulationRecords(diagnostic),
        futures: summarizePopulationRecords(diagnostic.filter((r) => r.market === 'FUTURES')),
        spot: summarizePopulationRecords(diagnostic.filter((r) => r.market === 'SPOT')),
      },
    },
  };
}

export function isValidPersistedDataGap(raw: unknown): raw is ShadowDataGapRecord {
  if (!isNonNullObject(raw)) return false;
  if (typeof raw.id !== 'string' || raw.id.length === 0) return false;
  if (typeof raw.reason !== 'string' || !ALL_DATA_GAP_REASONS.has(raw.reason as ShadowDataGapReason)) {
    return false;
  }
  const reason = raw.reason as ShadowDataGapReason;
  if (!isSafePosInt(raw.fromCandleOpenTs) || !isSafePosInt(raw.fromCandleCloseTs)) return false;
  const fromOpen = Number(raw.fromCandleOpenTs);
  const fromClose = Number(raw.fromCandleCloseTs);
  if (fromClose < fromOpen) return false;
  if (!isSafePosInt(raw.toCandleOpenTs)) return false;
  const toOpen = Number(raw.toCandleOpenTs);
  if (toOpen <= fromOpen) return false;

  if (raw.intervalLeftInclusive !== undefined && typeof raw.intervalLeftInclusive !== 'boolean') {
    return false;
  }
  const leftInc = raw.intervalLeftInclusive === true;
  if (leftInc && reason !== 'PENDING_QUEUE_OVERFLOW') return false;

  if (!isFiniteNonNeg(raw.missingCycleCount) || !Number.isInteger(Number(raw.missingCycleCount))) {
    return false;
  }
  const missingCycleCount = Number(raw.missingCycleCount);
  if (reason !== 'NON_ALIGNED_CYCLE_TIMESTAMP' && missingCycleCount < 1) {
    return false;
  }

  if (raw.firstMissingCandleOpenTs !== null && !isSafePosInt(raw.firstMissingCandleOpenTs)) {
    return false;
  }
  const firstMissing = raw.firstMissingCandleOpenTs === null ? null : Number(raw.firstMissingCandleOpenTs);
  if (missingCycleCount > 0 && firstMissing === null) return false;
  if (missingCycleCount === 0 && firstMissing !== null) return false;

  if (typeof raw.nonAligned !== 'boolean') return false;
  const nonAligned = raw.nonAligned;
  const deltaMs = toOpen - fromOpen;
  if (!isFinitePos(raw.deltaMs) || Number(raw.deltaMs) !== deltaMs) return false;
  const deltaAligned = deltaMs % FIFTEEN_MIN_MS === 0;

  // R3: Backward-compatible acceptance for exact pre-3.4.2.8b.2 contiguous fresh-store overflow shape
  // that omitted intervalLeftInclusive and the 8b.2 overflow* metadata fields.
  const isLegacyFreshOverflow =
    reason === 'PENDING_QUEUE_OVERFLOW' &&
    raw.intervalLeftInclusive === undefined &&
    raw.overflowDroppedCount === undefined &&
    raw.overflowFirstDroppedOpenTs === undefined &&
    raw.overflowLastDroppedOpenTs === undefined &&
    raw.overflowNonAlignedSampleOpenTs === undefined &&
    firstMissing === fromOpen &&
    !nonAligned &&
    deltaAligned &&
    missingCycleCount === Math.floor(deltaMs / FIFTEEN_MIN_MS);
  const effectiveLeftInc = leftInc || isLegacyFreshOverflow;

  if (firstMissing !== null) {
    if (effectiveLeftInc) {
      if (firstMissing !== fromOpen) return false;
    } else {
      if (firstMissing <= fromOpen || firstMissing >= toOpen) return false;
    }
  }

  if (reason === 'NON_ALIGNED_CYCLE_TIMESTAMP') {
    if (!nonAligned || deltaAligned) return false;
    const expectedEstimated = Math.max(0, Math.floor((deltaMs - 1) / FIFTEEN_MIN_MS));
    if (missingCycleCount !== expectedEstimated) return false;
  } else if (
    reason === 'CYCLE_SKIPPED' ||
    reason === 'NON_BINANCE_PROVIDER_INTERRUPTION' ||
    reason === 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION'
  ) {
    if (nonAligned || !deltaAligned || deltaMs < 2 * FIFTEEN_MIN_MS) return false;
    const expectedSkipped = Math.floor(deltaMs / FIFTEEN_MIN_MS) - 1;
    if (missingCycleCount !== expectedSkipped) return false;
    if (firstMissing !== fromOpen + FIFTEEN_MIN_MS) return false;
  } else if (reason === 'PENDING_QUEUE_OVERFLOW') {
    if (!deltaAligned && !nonAligned) return false;
    if (!nonAligned && !effectiveLeftInc) {
      if (deltaMs === FIFTEEN_MIN_MS) return false;
      if (missingCycleCount !== Math.floor(deltaMs / FIFTEEN_MIN_MS) - 1) return false;
      if (firstMissing !== fromOpen + FIFTEEN_MIN_MS) return false;
    } else if (!nonAligned && effectiveLeftInc) {
      if (missingCycleCount !== Math.floor(deltaMs / FIFTEEN_MIN_MS)) return false;
    }
  }

  if (reason === 'PENDING_QUEUE_OVERFLOW') {
    const hasOvfCount = raw.overflowDroppedCount !== undefined;
    let ovfCount: number | null = null;
    if (hasOvfCount) {
      if (
        !isFinitePos(raw.overflowDroppedCount) ||
        !Number.isInteger(Number(raw.overflowDroppedCount)) ||
        Number(raw.overflowDroppedCount) > missingCycleCount
      ) {
        return false;
      }
      ovfCount = Number(raw.overflowDroppedCount);
    }
    const rawOvfFirst = raw.overflowFirstDroppedOpenTs;
    const rawOvfLast = raw.overflowLastDroppedOpenTs;
    if (rawOvfFirst === null || rawOvfLast === null) return false;
    if (rawOvfFirst !== undefined && !isSafePosInt(rawOvfFirst)) return false;
    if (rawOvfLast !== undefined && !isSafePosInt(rawOvfLast)) return false;
    const hasOvfFirst = rawOvfFirst !== undefined;
    const hasOvfLast = rawOvfLast !== undefined;
    if (hasOvfFirst !== hasOvfLast) return false;
    if (hasOvfFirst && !hasOvfCount) return false;

    let ovfFirst: number | null = null;
    let ovfLast: number | null = null;
    if (hasOvfFirst && hasOvfLast) {
      ovfFirst = Number(rawOvfFirst);
      ovfLast = Number(rawOvfLast);
      if ((effectiveLeftInc ? ovfFirst < fromOpen : ovfFirst <= fromOpen) || ovfFirst >= toOpen) {
        return false;
      }
      if ((effectiveLeftInc ? ovfLast < fromOpen : ovfLast <= fromOpen) || ovfLast >= toOpen) {
        return false;
      }
      if (ovfFirst > ovfLast) return false;
      if (effectiveLeftInc && ovfFirst !== fromOpen) return false;
      if (firstMissing !== null && firstMissing > ovfFirst) return false;
      if (ovfCount !== null && ovfFirst === ovfLast && ovfCount > 1) return false;
      if (!nonAligned) {
        if ((ovfFirst - fromOpen) % FIFTEEN_MIN_MS !== 0) return false;
        if ((ovfLast - fromOpen) % FIFTEEN_MIN_MS !== 0) return false;
        const maxAlignedSlots = Math.floor((ovfLast - ovfFirst) / FIFTEEN_MIN_MS) + 1;
        if (ovfCount !== null && ovfCount > maxAlignedSlots) return false;
      } else {
        // R7: Producer enforces distinct safe-integer millisecond timestamps; exact 1 ms pigeonhole bound.
        const maxNonAlignedInSpan = ovfLast - ovfFirst + 1;
        if (ovfCount !== null && ovfCount > maxNonAlignedInSpan) return false;
      }
    }

    const rawOvfSample = raw.overflowNonAlignedSampleOpenTs;
    let ovfNonAlignedSample: number | null = null;
    if (rawOvfSample !== undefined) {
      if (
        !isSafePosInt(rawOvfSample) ||
        !nonAligned ||
        ovfFirst === null ||
        ovfLast === null ||
        ovfCount === null ||
        ovfCount < 3
      ) {
        return false;
      }
      const sampleTs = Number(rawOvfSample);
      if (
        sampleTs <= ovfFirst ||
        sampleTs >= ovfLast ||
        (sampleTs - fromOpen) % FIFTEEN_MIN_MS === 0
      ) {
        return false;
      }
      ovfNonAlignedSample = sampleTs;
    }

    if (nonAligned) {
      const baseMissing = effectiveLeftInc
        ? deltaAligned
          ? Math.floor(deltaMs / FIFTEEN_MIN_MS)
          : Math.ceil(deltaMs / FIFTEEN_MIN_MS)
        : deltaMs === FIFTEEN_MIN_MS
          ? 0
          : Math.max(0, Math.floor((deltaMs - 1) / FIFTEEN_MIN_MS));
      if (deltaAligned) {
        if (ovfFirst !== null && ovfLast !== null && ovfCount !== null) {
          const ovfAligned =
            (ovfFirst - fromOpen) % FIFTEEN_MIN_MS === 0 &&
            (ovfLast - fromOpen) % FIFTEEN_MIN_MS === 0 &&
            ovfCount <= Math.floor((ovfLast - ovfFirst) / FIFTEEN_MIN_MS) + 1;
          if (ovfAligned && ovfNonAlignedSample === null) return false;
        } else {
          const firstAligned =
            effectiveLeftInc ||
            (firstMissing !== null && (firstMissing - fromOpen) % FIFTEEN_MIN_MS === 0);
          if (firstAligned && (ovfCount === null || ovfCount <= baseMissing)) return false;
        }
      }
      const maxDistinctInWindow = effectiveLeftInc ? deltaMs : Math.max(0, deltaMs - 1);
      if (ovfCount !== null) {
        if (missingCycleCount !== Math.max(baseMissing, ovfCount)) return false;
        if (!hasOvfFirst && ovfCount > maxDistinctInWindow) return false;
      } else {
        if (missingCycleCount < baseMissing) return false;
        const maxWindowNonAligned = Math.max(baseMissing, maxDistinctInWindow);
        if (missingCycleCount > maxWindowNonAligned) return false;
      }
      if (!effectiveLeftInc && ovfFirst !== null && firstMissing !== null) {
        const gridFirst = fromOpen + FIFTEEN_MIN_MS;
        const expectedFirst = gridFirst < toOpen ? Math.min(gridFirst, ovfFirst) : ovfFirst;
        if (firstMissing !== expectedFirst) return false;
      }
    }
  } else {
    if (
      raw.overflowDroppedCount !== undefined ||
      raw.overflowFirstDroppedOpenTs !== undefined ||
      raw.overflowLastDroppedOpenTs !== undefined ||
      raw.overflowNonAlignedSampleOpenTs !== undefined
    ) {
      return false;
    }
  }

  if (raw.providerInterruptedSlots !== undefined) {
    if (
      !isFiniteNonNeg(raw.providerInterruptedSlots) ||
      !Number.isInteger(Number(raw.providerInterruptedSlots))
    ) {
      return false;
    }
    const slots = Number(raw.providerInterruptedSlots);
    if (slots > missingCycleCount) return false;
    if (reason === 'NON_BINANCE_PROVIDER_INTERRUPTION' && slots !== missingCycleCount) return false;
    if (
      reason === 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION' &&
      (slots < 1 || slots >= missingCycleCount)
    ) {
      return false;
    }
    if (
      reason !== 'NON_BINANCE_PROVIDER_INTERRUPTION' &&
      reason !== 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION'
    ) {
      return false;
    }
  }

  if (typeof raw.detectedAt !== 'string' || !Number.isFinite(Date.parse(raw.detectedAt))) {
    return false;
  }
  return true;
}

export function isValidPersistedRecord(raw: unknown): raw is ShadowObservationRecord {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return false;
  const r = raw as Partial<ShadowObservationRecord>;
  if (
    r.schemaVersion !== SHADOW_SCHEMA_VERSION ||
    typeof r.id !== 'string' ||
    r.id.length === 0 ||
    typeof r.dedupKey !== 'string' ||
    r.dedupKey.length === 0 ||
    (r.market !== 'SPOT' && r.market !== 'FUTURES') ||
    (r.direction !== 'LONG' && r.direction !== 'SHORT' && r.direction !== 'NO_TRADE') ||
    !isFinitePos(r.candleOpenTs) ||
    !isFinitePos(r.candleCloseTs) ||
    Number(r.candleCloseTs) < Number(r.candleOpenTs)
  ) {
    return false;
  }

  if (
    typeof r.frozenContext !== 'object' ||
    r.frozenContext === null ||
    Array.isArray(r.frozenContext) ||
    typeof r.frozenPlan !== 'object' ||
    r.frozenPlan === null ||
    Array.isArray(r.frozenPlan) ||
    typeof r.evaluationProgress !== 'object' ||
    r.evaluationProgress === null ||
    Array.isArray(r.evaluationProgress) ||
    typeof r.structuralOutcome !== 'object' ||
    r.structuralOutcome === null ||
    Array.isArray(r.structuralOutcome) ||
    typeof r.managedOutcome !== 'object' ||
    r.managedOutcome === null ||
    Array.isArray(r.managedOutcome)
  ) {
    return false;
  }

  const ep = r.evaluationProgress;
  const so = r.structuralOutcome;
  const mo = r.managedOutcome;
  const fp = r.frozenPlan;

  if (
    !isFinitePos(fp.entryExpiresAtTs) ||
    !isFinitePos(fp.maxHorizonCloseTs) ||
    Number(fp.maxHorizonCloseTs) < Number(fp.entryExpiresAtTs) ||
    !ALL_ENTRY_STATUSES.has(ep.entryStatus as ShadowEntryEventStatus) ||
    !ALL_STRUCTURAL_STATUSES.has(so.status as ShadowStructuralStatus) ||
    !ALL_MANAGED_STATUSES.has(mo.status as ShadowManagedStatus) ||
    !ALL_TRAILING_STAGES.has(mo.trailingStage as 'INITIAL_SL' | 'BREAKEVEN' | 'PROFIT_LOCK_0_5R') ||
    !Array.isArray(ep.ambiguities) ||
    !isFiniteNonNeg(ep.candlesEvaluated)
  ) {
    return false;
  }

  if (!isValidPopulation(r.population)) {
    return false;
  }
  if (
    typeof so.tp1Reached !== 'boolean' ||
    typeof so.tp2Reached !== 'boolean' ||
    typeof so.tp3Reached !== 'boolean' ||
    !hasFinitePlanRs(so) ||
    (so.highestMilestone !== 'NONE' &&
      so.highestMilestone !== 'TP1' &&
      so.highestMilestone !== 'TP2' &&
      so.highestMilestone !== 'TP3') ||
    (so.realizedR !== null && !isFiniteNum(so.realizedR)) ||
    (so.netRealizedR !== null && !isFiniteNum(so.netRealizedR)) ||
    (mo.realizedR !== null && !isFiniteNum(mo.realizedR)) ||
    (mo.netRealizedR !== null && !isFiniteNum(mo.netRealizedR))
  ) {
    return false;
  }

  if (ep.lastEvaluatedCandleOpenTs !== null && !isFinitePos(ep.lastEvaluatedCandleOpenTs)) {
    return false;
  }
  if (ep.lastEvaluatedCandleCloseTs !== null && !isFinitePos(ep.lastEvaluatedCandleCloseTs)) {
    return false;
  }
  if (ep.entryFillCandleOpenTs !== null && !isFinitePos(ep.entryFillCandleOpenTs)) {
    return false;
  }
  if (ep.entryFilledAtTs !== null && !isFinitePos(ep.entryFilledAtTs)) {
    return false;
  }

  const structStatus = so.status as ShadowStructuralStatus;
  const managedStatus = mo.status as ShadowManagedStatus;
  if ((structStatus === 'PENDING_ENTRY') !== (managedStatus === 'PENDING_ENTRY')) {
    return false;
  }
  const bothTerminal = isStructuralTerminal(structStatus) && isManagedTerminal(managedStatus);

  if (r.direction === 'NO_TRADE') {
    return bothTerminal;
  }

  // Preserve already-recorded terminal INCOMPLETE_DATA rows (e.g. rejected malformed upstream plans)
  const bothIncompleteTerminal =
    structStatus === 'INCOMPLETE_DATA' && managedStatus === 'INCOMPLETE_DATA';
  if (!bothIncompleteTerminal) {
    if (validateFrozenPlanGeometry(r.direction, fp, Number(r.candleCloseTs)) !== null) {
      return false;
    }
  }

  if (
    !isValidActiveObservationState(r.direction, fp, ep, structStatus, {
      status: managedStatus,
      effectiveStopLoss: mo.effectiveStopLoss,
      trailingStage: mo.trailingStage,
    })
  ) {
    return false;
  }

  return true;
}

function readTextFileSafe(filePath: string): {
  exists: boolean;
  content: string;
  readError: boolean;
  readErrorMessage?: string;
} {
  try {
    const content = fs.readFileSync(filePath, 'utf-8');
    return { exists: true, content, readError: false };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | null)?.code;
    if (code === 'ENOENT') {
      return { exists: false, content: '', readError: false };
    }
    return {
      exists: true,
      content: '',
      readError: true,
      readErrorMessage: err instanceof Error ? err.message : String(err),
    };
  }
}

function parsePersistedStoreJson(
  rawText: string
): { ok: true; data: PersistedShadowStoreV1 } | { ok: false; error: unknown } {
  try {
    const parsed = JSON.parse(rawText) as Partial<PersistedShadowStoreV1>;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      parsed.schemaVersion !== SHADOW_SCHEMA_VERSION ||
      !Array.isArray(parsed.activeObservations) ||
      !Array.isArray(parsed.recentTerminalObservations)
    ) {
      return { ok: false, error: new Error('Invalid shadow store schema or missing arrays') };
    }
    return { ok: true, data: parsed as PersistedShadowStoreV1 };
  } catch (err) {
    return { ok: false, error: err };
  }
}

interface ArchiveInspectionResult {
  exists: boolean;
  readError: boolean;
  readErrorMessage?: string;
  cleanLines: string[];
  validTerminalRecords: ShadowObservationRecord[];
  seenIds: Set<string>;
  validRecordIds: Set<string>;
  validDedupKeys: Set<string>;
  corruptLines: string[];
  duplicateIdCount: number;
  endsWithNewline: boolean;
}

function inspectArchiveText(exists: boolean, content: string): ArchiveInspectionResult {
  const cleanLines: string[] = [];
  const validTerminalRecords: ShadowObservationRecord[] = [];
  const seenIds = new Set<string>();
  const validRecordIds = new Set<string>();
  const validDedupKeys = new Set<string>();
  const corruptLines: string[] = [];
  let duplicateIdCount = 0;

  const endsWithNewline = content.length === 0 || content.endsWith('\n');
  if (exists && content.length > 0) {
    const rawLines = content.split('\n');
    for (const rawLine of rawLines) {
      const line = rawLine.trim();
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        corruptLines.push(line);
        continue;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        corruptLines.push(line);
        continue;
      }
      const obj = parsed as Record<string, unknown>;
      // Only valid terminal ShadowObservationRecord entries may stay in archive or contribute IDs to seenIds
      if (obj.schemaVersion === undefined || !isValidPersistedRecord(obj) || !isBothModelsTerminal(obj)) {
        corruptLines.push(line);
        continue;
      }
      if (seenIds.has(obj.id)) {
        duplicateIdCount += 1;
        continue;
      }
      seenIds.add(obj.id);
      validTerminalRecords.push(obj);
      validRecordIds.add(obj.id);
      validDedupKeys.add(obj.dedupKey);
      cleanLines.push(line);
    }
  }

  return {
    exists,
    readError: false,
    cleanLines,
    validTerminalRecords,
    seenIds,
    validRecordIds,
    validDedupKeys,
    corruptLines,
    duplicateIdCount,
    endsWithNewline,
  };
}

function pickPreferredRecord(
  existing: ShadowObservationRecord,
  candidate: ShadowObservationRecord
): ShadowObservationRecord {
  const existingTerm = isBothModelsTerminal(existing);
  const candidateTerm = isBothModelsTerminal(candidate);
  if (candidateTerm !== existingTerm) return candidateTerm ? candidate : existing;
  if (candidate.evaluationProgress.candlesEvaluated !== existing.evaluationProgress.candlesEvaluated) {
    return candidate.evaluationProgress.candlesEvaluated > existing.evaluationProgress.candlesEvaluated
      ? candidate
      : existing;
  }
  const existingLast = existing.evaluationProgress.lastEvaluatedCandleOpenTs ?? 0;
  const candidateLast = candidate.evaluationProgress.lastEvaluatedCandleOpenTs ?? 0;
  return candidateLast > existingLast ? candidate : existing;
}

export class ShadowObserverManager {
  private activeObservations: ShadowObservationRecord[] = [];
  private recentTerminalObservations: ShadowObservationRecord[] = [];
  private archivedTerminalCount = 0;
  private retainedArchivedCount = 0;
  private archivedRecordIds = new Set<string>();
  private archivedDedupKeys = new Set<string>();
  private recoveredArchiveIds = new Set<string>();
  private commitSeq = 0;
  private dedupKeys = new Set<string>();
  private lastByMarket: Record<TradePlanMarket, ShadowObservationRecord | null> = {
    SPOT: null,
    FUTURES: null,
  };
  private writeQueue: Promise<void> = Promise.resolve();
  private customStorePath: string | null = null;
  private customArchivePath: string | null = null;
  private disableWriteOverride: boolean | null = null;
  private dirtyPersist = false;
  private lastCommittedCycleCandleOpenTs: number | null = null;
  private lastCommittedCycleCandleCloseTs: number | null = null;
  private legacyWatermarkBootstrap = false;
  private dataGaps: ShadowDataGapRecord[] = [];
  private totalGapEvents = 0;
  private totalMissingCycles = 0;
  private totalOverflowDroppedCycles = 0;
  private pendingCycles: ShadowPendingCycleEntry[] = [];
  private pendingCommit: ShadowPendingCommitInternal | null = null;
  private pendingOverflows: ShadowPendingOverflow[] = [];
  private pendingWalState: ShadowPendingWalState | null = null;
  private pendingNonBinanceInterruption = false;
  private pendingNonBinanceCandleOpenTs: number[] = [];
  private continuityDegraded = false;
  private continuityDegradedReasons: string[] = [];
  private hasUnsavedReadOnlyUpdates = false;
  private hasUnreconciledWalRecovery = false;
  private postWalFailure = false;
  private lastCommitAt: string | null = null;
  private lastFailureAt: string | null = null;
  private lastFailureMessage: string | null = null;
  private consecutiveFailures = 0;

  constructor(options?: {
    storePath?: string;
    archivePath?: string;
    disableWrite?: boolean;
  }) {
    if (options?.storePath) this.customStorePath = options.storePath;
    if (options?.archivePath) this.customArchivePath = options.archivePath;
    if (options?.disableWrite !== undefined) this.disableWriteOverride = options.disableWrite;
  }

  public getStorePath(): string {
    return (
      this.customStorePath ||
      process.env.ZECPULSE_SHADOW_PATH ||
      path.join(process.cwd(), 'shadow_observations.json')
    );
  }

  public getArchivePath(): string {
    return (
      this.customArchivePath ||
      process.env.ZECPULSE_SHADOW_ARCHIVE_PATH ||
      path.join(process.cwd(), 'shadow_archive.jsonl')
    );
  }

  private getWalPath(): string {
    return `${this.getStorePath()}.wal.json`;
  }

  private isWriteDisabled(): boolean {
    if (this.disableWriteOverride !== null) return this.disableWriteOverride;
    return (
      process.env.ZECPULSE_DISABLE_SHADOW_WRITE === '1' ||
      process.env.ZECPULSE_DISABLE_JOURNAL_WRITE === '1'
    );
  }

  private pruneRecoveredArchiveIds(): void {
    this.recoveredArchiveIds = pruneRecoveredArchiveIdsFromSet(
      this.recentTerminalObservations,
      this.archivedRecordIds,
      this.recoveredArchiveIds
    );
  }

  private rebuildIndexes(): void {
    const indexes = buildRecordIndexes(this.activeObservations, this.recentTerminalObservations);
    this.dedupKeys = indexes.dedupKeys;
    this.lastByMarket = indexes.lastByMarket;
  }

  public reset(): void {
    this.activeObservations = [];
    this.recentTerminalObservations = [];
    this.archivedTerminalCount = 0;
    this.retainedArchivedCount = 0;
    this.archivedRecordIds.clear();
    this.archivedDedupKeys.clear();
    this.recoveredArchiveIds.clear();
    this.commitSeq = 0;
    this.dedupKeys.clear();
    this.lastByMarket = { SPOT: null, FUTURES: null };
    this.dirtyPersist = false;
    this.lastCommittedCycleCandleOpenTs = null;
    this.lastCommittedCycleCandleCloseTs = null;
    this.legacyWatermarkBootstrap = false;
    this.dataGaps = [];
    this.totalGapEvents = 0;
    this.totalMissingCycles = 0;
    this.totalOverflowDroppedCycles = 0;
    this.pendingCycles = [];
    this.pendingCommit = null;
    this.pendingOverflows = [];
    this.pendingWalState = null;
    this.pendingNonBinanceInterruption = false;
    this.pendingNonBinanceCandleOpenTs = [];
    this.continuityDegraded = false;
    this.continuityDegradedReasons = [];
    this.hasUnsavedReadOnlyUpdates = false;
    this.hasUnreconciledWalRecovery = false;
    this.postWalFailure = false;
    this.lastCommitAt = null;
    this.lastFailureAt = null;
    this.lastFailureMessage = null;
    this.consecutiveFailures = 0;
  }

  private quarantineFile(filePath: string, suffix: string): void {
    if (this.isWriteDisabled()) return;
    try {
      const corruptPath = `${filePath}.corrupt.${Date.now()}.${Math.random()
        .toString(36)
        .slice(2, 6)}${suffix}`;
      fs.renameSync(filePath, corruptPath);
    } catch {
      // ignore quarantine rename error
    }
  }

  private quarantineArchiveLines(archivePath: string, corruptLines: string[]): void {
    if (corruptLines.length === 0 || this.isWriteDisabled()) return;
    try {
      const corruptPath = `${archivePath}.corrupt.${Date.now()}.${Math.random()
        .toString(36)
        .slice(2, 6)}.jsonl`;
      this.writeAtomicTextFile(corruptPath, corruptLines.join('\n') + '\n');
    } catch {
      // ignore quarantine write error
    }
  }

  public loadFromDisk(): ShadowLoadResult {
    const storePath = this.getStorePath();
    const archivePath = this.getArchivePath();
    const walPath = this.getWalPath();
    const readOnly = this.isWriteDisabled();

    if (!readOnly) {
      this.cleanupStaleTemps(storePath);
      this.cleanupStaleTemps(archivePath);
      this.cleanupStaleTemps(walPath);
    }

    const storeRead = readTextFileSafe(storePath);
    if (storeRead.readError) {
      console.warn('Transient error reading shadow store; preserving existing state without quarantine:', storeRead.readErrorMessage);
      return {
        loaded: false,
        recoveredCorrupt: false,
        droppedMalformed: 0,
        readError: true,
        readErrorMessage: storeRead.readErrorMessage,
      };
    }

    const walRead = readTextFileSafe(walPath);
    if (walRead.readError) {
      console.warn('Transient error reading shadow WAL; preserving existing state without quarantine:', walRead.readErrorMessage);
      return {
        loaded: false,
        recoveredCorrupt: false,
        droppedMalformed: 0,
        readError: true,
        readErrorMessage: walRead.readErrorMessage,
      };
    }

    const archiveRead = readTextFileSafe(archivePath);
    if (archiveRead.readError) {
      console.warn('Transient error reading shadow archive; preserving existing state without quarantine:', archiveRead.readErrorMessage);
      return {
        loaded: false,
        recoveredCorrupt: false,
        droppedMalformed: 0,
        readError: true,
        readErrorMessage: archiveRead.readErrorMessage,
      };
    }

    const storeParsed = storeRead.exists ? parsePersistedStoreJson(storeRead.content) : null;
    const walParsed = walRead.exists ? parsePersistedStoreJson(walRead.content) : null;
    const storeCorrupt = storeParsed !== null && !storeParsed.ok;
    const walCorrupt = walParsed !== null && !walParsed.ok;

    if (walCorrupt) {
      console.warn('Corrupt shadow WAL detected; quarantining:', walParsed.error);
      if (!readOnly) this.quarantineFile(walPath, '.json');
    }

    const archiveInfo = inspectArchiveText(archiveRead.exists, archiveRead.content);
    let repairedArchiveLines = 0;
    const archiveNeedsRewrite =
      archiveInfo.exists &&
      (archiveInfo.corruptLines.length > 0 ||
        archiveInfo.duplicateIdCount > 0 ||
        !archiveInfo.endsWithNewline);

    if (archiveNeedsRewrite && !readOnly) {
      try {
        const cleaned =
          archiveInfo.cleanLines.length > 0 ? archiveInfo.cleanLines.join('\n') + '\n' : '';
        this.writeAtomicTextFile(archivePath, cleaned);
        this.quarantineArchiveLines(archivePath, archiveInfo.corruptLines);
        repairedArchiveLines = archiveInfo.corruptLines.length + archiveInfo.duplicateIdCount;
        console.warn(
          `Repaired shadow archive (${archiveInfo.corruptLines.length} corrupt line(s) quarantined, ${archiveInfo.duplicateIdCount} duplicate ID(s) removed).`
        );
      } catch (err) {
        console.warn('Failed to repair shadow archive during startup:', err);
      }
    }

    if (storeCorrupt) {
      console.warn('Corrupt shadow store detected; quarantining:', storeParsed.error);
      if (!readOnly) this.quarantineFile(storePath, '.json');
    }

    let chosenStore: PersistedShadowStoreV1 | null = null;
    let recoveredFromWal = false;
    if (storeParsed?.ok && walParsed?.ok) {
      const storeSeq = isFiniteNonNeg(storeParsed.data.commitSeq)
        ? Number(storeParsed.data.commitSeq)
        : 0;
      const walSeq = isFiniteNonNeg(walParsed.data.commitSeq)
        ? Number(walParsed.data.commitSeq)
        : 0;
      const storeUpdated = Date.parse(String(storeParsed.data.updatedAt ?? '')) || 0;
      const walUpdated = Date.parse(String(walParsed.data.updatedAt ?? '')) || 0;
      if (walSeq > storeSeq || (walSeq === storeSeq && walUpdated > storeUpdated)) {
        chosenStore = walParsed.data;
        recoveredFromWal = true;
      } else {
        chosenStore = storeParsed.data;
        if (!readOnly) {
          try {
            fs.unlinkSync(walPath);
          } catch {
            // ignore stale WAL unlink error
          }
        }
      }
    } else if (walParsed?.ok) {
      chosenStore = walParsed.data;
      recoveredFromWal = true;
    } else if (storeParsed?.ok) {
      chosenStore = storeParsed.data;
    }

    if (chosenStore === null) {
      this.reset();
      this.archivedRecordIds = new Set(archiveInfo.validRecordIds);
      this.archivedDedupKeys = new Set(archiveInfo.validDedupKeys);
      this.retainedArchivedCount = archiveInfo.validRecordIds.size;

      if (archiveInfo.validTerminalRecords.length > 0) {
        const recovered = [...archiveInfo.validTerminalRecords]
          .sort((a, b) => b.candleOpenTs - a.candleOpenTs)
          .slice(0, MAX_TERMINAL_ACTIVE_RECORDS);
        this.recentTerminalObservations = recovered;
        this.recoveredArchiveIds = new Set(recovered.map((r) => r.id));
        this.archivedTerminalCount = archiveInfo.validRecordIds.size;
        this.legacyWatermarkBootstrap = false;
        this.continuityDegraded = true;
        this.continuityDegradedReasons = [
          storeCorrupt ? 'CORRUPT_STORE_ARCHIVE_ONLY_RECOVERY' : 'MISSING_STORE_ARCHIVE_ONLY_RECOVERY',
        ];
        this.rebuildIndexes();
        this.dirtyPersist = true;
        console.warn(
          `Recovered ${recovered.length} valid terminal record(s) from shadow archive because the main store was ${storeCorrupt ? 'corrupt and quarantined' : 'missing'}. Limitation: unresolved active observations that existed only in the main store cannot be recovered from the archive.`
        );
        return {
          loaded: true,
          recoveredCorrupt: storeCorrupt,
          droppedMalformed: 0,
          recoveredFromWal: false,
          recoveredFromArchiveCount: recovered.length,
          repairedArchiveLines,
          deduplicatedCount: archiveInfo.duplicateIdCount,
          unresolvedRecoveryLimitation: true,
        };
      }

      if (storeCorrupt) {
        this.continuityDegraded = true;
        this.continuityDegradedReasons = ['CORRUPT_STORE_UNRECOVERABLE'];
        console.warn(
          'Main shadow store was corrupt and quarantined with no recoverable WAL or archive records. Limitation: unresolved active observations that existed only in the quarantined store cannot be automatically recovered.'
        );
      }

      return {
        loaded: false,
        recoveredCorrupt: storeCorrupt,
        droppedMalformed: 0,
        recoveredFromWal: false,
        recoveredFromArchiveCount: 0,
        repairedArchiveLines,
        deduplicatedCount: archiveInfo.duplicateIdCount,
        unresolvedRecoveryLimitation: storeCorrupt,
      };
    }

    let droppedMalformed = 0;
    let deduplicatedCount = archiveInfo.duplicateIdCount;
    let internalDuplicateCount = 0;
    const byId = new Map<string, ShadowObservationRecord>();

    for (const item of [...chosenStore.activeObservations, ...chosenStore.recentTerminalObservations]) {
      if (!isValidPersistedRecord(item)) {
        droppedMalformed += 1;
        continue;
      }
      const existing = byId.get(item.id);
      if (existing) {
        deduplicatedCount += 1;
        internalDuplicateCount += 1;
        byId.set(item.id, pickPreferredRecord(existing, item));
      } else {
        byId.set(item.id, item);
      }
    }

    const declaredRecoveredIds = new Set<string>(
      Array.isArray(chosenStore.recoveredArchiveIds)
        ? chosenStore.recoveredArchiveIds.filter(
            (x): x is string => typeof x === 'string' && x.length > 0
          )
        : []
    );

    const reconciledActive: ShadowObservationRecord[] = [];
    const reconciledTerminal: ShadowObservationRecord[] = [];
    let deduplicatedFromArchive = 0;

    for (const record of byId.values()) {
      if (isBothModelsTerminal(record)) {
        if (archiveInfo.validRecordIds.has(record.id) && !declaredRecoveredIds.has(record.id)) {
          deduplicatedFromArchive += 1;
          deduplicatedCount += 1;
          continue;
        }
        reconciledTerminal.push(record);
      } else {
        if (archiveInfo.validRecordIds.has(record.id)) {
          deduplicatedFromArchive += 1;
          deduplicatedCount += 1;
          continue;
        }
        reconciledActive.push(record);
      }
    }

    reconciledTerminal.sort((a, b) => b.candleOpenTs - a.candleOpenTs);

    const parsedArchivedCount = isFiniteNonNeg(chosenStore.archivedTerminalCount)
      ? Number(chosenStore.archivedTerminalCount)
      : 0;
    const nextArchivedCount = Math.max(
      parsedArchivedCount + deduplicatedFromArchive,
      archiveInfo.validRecordIds.size
    );

    let droppedMalformedGaps = 0;
    let duplicateGapCount = 0;
    let gapsMalformedContainer = false;
    let gapsTrimmedOnLoad = false;
    let continuityInconsistent = false;
    const degradedReasons = new Set<string>();
    if (Array.isArray(chosenStore.continuityDegradedReasons)) {
      for (const r of chosenStore.continuityDegradedReasons) {
        if (typeof r === 'string' && r.length > 0 && r.length <= 120) {
          degradedReasons.add(r);
        }
      }
    }
    let continuityDegraded = Boolean(chosenStore.continuityDegraded) || degradedReasons.size > 0;
    const markDegraded = (reason: string) => {
      continuityDegraded = true;
      degradedReasons.add(reason);
    };

    const gapsById = new Map<string, ShadowDataGapRecord>();
    if (chosenStore.dataGaps !== undefined) {
      if (!Array.isArray(chosenStore.dataGaps)) {
        gapsMalformedContainer = true;
        droppedMalformed += 1;
        markDegraded('MALFORMED_DATA_GAPS_CONTAINER');
      } else {
        for (const rawGap of chosenStore.dataGaps) {
          if (!isValidPersistedDataGap(rawGap)) {
            droppedMalformedGaps += 1;
            droppedMalformed += 1;
            continue;
          }
          if (gapsById.has(rawGap.id)) {
            duplicateGapCount += 1;
            continue;
          }
          gapsById.set(rawGap.id, structuredClone(rawGap));
        }
        if (droppedMalformedGaps > 0) {
          markDegraded('MALFORMED_DATA_GAPS');
        }
      }
    }
    const allValidGaps = Array.from(gapsById.values());
    const gapsAsc = allValidGaps
      .map((g) => ({ g, ...getGapMissingInterior(g) }))
      .sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
    let prevGapEnd = Number.NEGATIVE_INFINITY;
    for (const item of gapsAsc) {
      if (item.start <= prevGapEnd) {
        markDegraded('OVERLAPPING_PERSISTED_DATA_GAPS');
        continuityInconsistent = true;
        break;
      }
      if (item.end > prevGapEnd) prevGapEnd = item.end;
    }

    let reconciledGaps = allValidGaps.slice().sort((a, b) => b.toCandleOpenTs - a.toCandleOpenTs);
    if (reconciledGaps.length > MAX_DATA_GAPS) {
      reconciledGaps = reconciledGaps.slice(0, MAX_DATA_GAPS);
      gapsTrimmedOnLoad = true;
    }
    const retainedMissingSum = allValidGaps.reduce((sum, g) => sum + g.missingCycleCount, 0);
    // F1: Never reconstruct totalOverflowDroppedCycles from missingCycleCount; sum explicit overflowDroppedCount only.
    const retainedOverflowSum = allValidGaps
      .filter((g) => g.reason === 'PENDING_QUEUE_OVERFLOW')
      .reduce(
        (sum, g) =>
          sum + (isFiniteNonNeg(g.overflowDroppedCount) ? Math.floor(Number(g.overflowDroppedCount)) : 0),
        0
      );

    const rawTotalGapEvents = chosenStore.totalGapEvents;
    const rawTotalMissing = chosenStore.totalMissingCycles;
    const rawTotalOverflow = chosenStore.totalOverflowDroppedCycles;
    const validRawGapEvents =
      rawTotalGapEvents === undefined ||
      (isFiniteNonNeg(rawTotalGapEvents) && Number.isInteger(Number(rawTotalGapEvents)));
    const validRawMissing =
      rawTotalMissing === undefined ||
      (isFiniteNonNeg(rawTotalMissing) && Number.isInteger(Number(rawTotalMissing)));
    const validRawOverflow =
      rawTotalOverflow === undefined ||
      (isFiniteNonNeg(rawTotalOverflow) && Number.isInteger(Number(rawTotalOverflow)));
    if (!validRawGapEvents || !validRawMissing || !validRawOverflow) {
      markDegraded('MALFORMED_GAP_COUNTERS');
      continuityInconsistent = true;
    }
    const parsedGapEvents =
      rawTotalGapEvents !== undefined && isFiniteNonNeg(rawTotalGapEvents)
        ? Math.floor(Number(rawTotalGapEvents))
        : 0;
    const parsedMissing =
      rawTotalMissing !== undefined && isFiniteNonNeg(rawTotalMissing)
        ? Math.floor(Number(rawTotalMissing))
        : 0;
    const parsedOverflow =
      rawTotalOverflow !== undefined && isFiniteNonNeg(rawTotalOverflow)
        ? Math.floor(Number(rawTotalOverflow))
        : 0;

    if (gapsById.size > 0 && rawTotalGapEvents === undefined) {
      markDegraded('INCONSISTENT_GAP_EVENT_COUNTER');
      continuityInconsistent = true;
    }
    if (rawTotalMissing === undefined && (gapsById.size > 0 || parsedGapEvents > 0)) {
      markDegraded('INCONSISTENT_MISSING_CYCLE_COUNTER');
      continuityInconsistent = true;
    }
    const hasOverflowGap = allValidGaps.some((g) => g.reason === 'PENDING_QUEUE_OVERFLOW');
    if (rawTotalOverflow === undefined && (retainedOverflowSum > 0 || hasOverflowGap)) {
      markDegraded('INCONSISTENT_OVERFLOW_COUNTER');
      continuityInconsistent = true;
    }
    if (rawTotalGapEvents !== undefined && parsedGapEvents < gapsById.size) {
      markDegraded('INCONSISTENT_GAP_EVENT_COUNTER');
      continuityInconsistent = true;
    }
    if (parsedGapEvents === 0 && parsedMissing > 0) {
      markDegraded('INCONSISTENT_MISSING_CYCLE_COUNTER');
      continuityInconsistent = true;
    }
    if (parsedGapEvents === 0 && parsedOverflow > 0) {
      markDegraded('INCONSISTENT_OVERFLOW_COUNTER');
      continuityInconsistent = true;
    }
    // R6: Retention truncation is only valid when the retention cap (MAX_DATA_GAPS) is actually reached.
    if (parsedGapEvents > gapsById.size && gapsById.size < MAX_DATA_GAPS) {
      markDegraded('MISSING_PERSISTED_DATA_GAPS');
      continuityInconsistent = true;
    }
    if (rawTotalMissing !== undefined && parsedMissing < retainedMissingSum) {
      markDegraded('INCONSISTENT_MISSING_CYCLE_COUNTER');
      continuityInconsistent = true;
    }
    const allGapsRetained =
      rawTotalGapEvents !== undefined &&
      parsedGapEvents === gapsById.size &&
      !gapsTrimmedOnLoad &&
      !gapsMalformedContainer &&
      droppedMalformedGaps === 0;
    if (allGapsRetained && rawTotalMissing !== undefined && parsedMissing !== retainedMissingSum) {
      markDegraded('INCONSISTENT_MISSING_CYCLE_COUNTER');
      continuityInconsistent = true;
    }
    if (rawTotalOverflow !== undefined && parsedOverflow < retainedOverflowSum) {
      markDegraded('INCONSISTENT_OVERFLOW_COUNTER');
      continuityInconsistent = true;
    }
    if (rawTotalMissing === undefined && parsedOverflow > 0) {
      markDegraded('INCONSISTENT_OVERFLOW_COUNTER');
      continuityInconsistent = true;
    }
    if (rawTotalMissing !== undefined && parsedOverflow > parsedMissing) {
      markDegraded('INCONSISTENT_OVERFLOW_COUNTER');
      continuityInconsistent = true;
    }
    const allOverflowExplicit = allValidGaps
      .filter((g) => g.reason === 'PENDING_QUEUE_OVERFLOW')
      .every((g) => g.overflowDroppedCount !== undefined);
    if (
      allGapsRetained &&
      allOverflowExplicit &&
      rawTotalOverflow !== undefined &&
      parsedOverflow !== retainedOverflowSum
    ) {
      markDegraded('INCONSISTENT_OVERFLOW_COUNTER');
      continuityInconsistent = true;
    }

    const nextTotalGapEvents = Math.max(parsedGapEvents, gapsById.size);
    const nextTotalMissingCycles = Math.max(parsedMissing, retainedMissingSum);
    // R6: When all gaps are retained and overflow counts are explicit, reconcile strictly to
    // validated overflow evidence rather than inflating from unrelated missing-cycle counts.
    const nextTotalOverflowDropped =
      allGapsRetained && allOverflowExplicit
        ? Math.min(retainedOverflowSum, nextTotalMissingCycles)
        : Math.min(Math.max(parsedOverflow, retainedOverflowSum), nextTotalMissingCycles);

    let maxLoadedRecord: ShadowObservationRecord | null = null;
    for (const r of [...reconciledActive, ...reconciledTerminal]) {
      if (!isSafePosInt(r.candleOpenTs)) continue;
      if (!maxLoadedRecord || r.candleOpenTs > maxLoadedRecord.candleOpenTs) {
        maxLoadedRecord = r;
      }
    }
    const safeRecordCloseTs = (rec: ShadowObservationRecord | null, floorOpen: number): number =>
      rec &&
      rec.candleOpenTs === floorOpen &&
      isSafePosInt(rec.candleCloseTs) &&
      rec.candleCloseTs >= floorOpen
        ? rec.candleCloseTs
        : floorOpen + FIFTEEN_MIN_MS - 1;
    const maxValidGap = reconciledGaps.length > 0 ? reconciledGaps[0] : null;
    // R6: Never advance any watermark from malformed, overlapping, duplicate, or counter-inconsistent gap data.
    const canTrustGapEndpointsForRecovery =
      !continuityInconsistent &&
      !gapsMalformedContainer &&
      droppedMalformedGaps === 0 &&
      duplicateGapCount === 0 &&
      rawTotalGapEvents !== undefined &&
      rawTotalMissing !== undefined;

    let nextWmOpen: number | null = null;
    let nextWmClose: number | null = null;
    let nextLegacyBootstrap = false;
    let watermarkAdjusted = false;
    const rawWmOpen = chosenStore.lastCommittedCycleCandleOpenTs;
    const rawWmClose = chosenStore.lastCommittedCycleCandleCloseTs;
    if (rawWmOpen === undefined || rawWmOpen === null) {
      if (maxValidGap !== null) {
        const floorOpen = Math.max(
          maxLoadedRecord?.candleOpenTs ?? -1,
          canTrustGapEndpointsForRecovery ? maxValidGap.toCandleOpenTs : -1
        );
        if (floorOpen > 0) {
          nextWmOpen = floorOpen;
          nextWmClose = safeRecordCloseTs(maxLoadedRecord, floorOpen);
          watermarkAdjusted = true;
        } else {
          nextWmOpen = null;
          nextWmClose = null;
        }
        nextLegacyBootstrap = false;
        markDegraded('MISSING_WATERMARK_WITH_DATA_GAPS');
        if (
          !canTrustGapEndpointsForRecovery &&
          (nextWmOpen === null || maxValidGap.toCandleOpenTs > nextWmOpen)
        ) {
          markDegraded('UNSAFE_WATERMARK_CLAMP_SKIPPED');
        }
      } else {
        // Legacy pre-3.4.2.8b store: initialize without inventing a pre-upgrade gap.
        nextWmOpen = null;
        nextWmClose = null;
        nextLegacyBootstrap =
          !continuityDegraded &&
          (reconciledActive.length > 0 || reconciledTerminal.length > 0 || nextArchivedCount > 0);
      }
    } else if (isSafePosInt(rawWmOpen)) {
      nextWmOpen = Number(rawWmOpen);
      if (isSafePosInt(rawWmClose) && Number(rawWmClose) >= nextWmOpen) {
        nextWmClose = Number(rawWmClose);
      } else {
        nextWmClose = nextWmOpen + FIFTEEN_MIN_MS - 1;
        if (rawWmClose !== undefined && rawWmClose !== null) {
          watermarkAdjusted = true;
          markDegraded('MALFORMED_WATERMARK_CLOSE');
        }
      }
      // Preserve watermark >= max valid persisted gap endpoint only when gap continuity is completely trustworthy.
      if (maxValidGap && maxValidGap.toCandleOpenTs > nextWmOpen) {
        markDegraded('WATERMARK_BEHIND_PERSISTED_GAP');
        if (canTrustGapEndpointsForRecovery) {
          nextWmOpen = maxValidGap.toCandleOpenTs;
          nextWmClose = maxValidGap.toCandleOpenTs + FIFTEEN_MIN_MS - 1;
          watermarkAdjusted = true;
        } else {
          continuityInconsistent = true;
          markDegraded('UNSAFE_WATERMARK_CLAMP_SKIPPED');
        }
      }
      if (maxLoadedRecord && maxLoadedRecord.candleOpenTs > nextWmOpen) {
        nextWmOpen = maxLoadedRecord.candleOpenTs;
        nextWmClose = safeRecordCloseTs(maxLoadedRecord, nextWmOpen);
        watermarkAdjusted = true;
      }
    } else {
      droppedMalformed += 1;
      watermarkAdjusted = true;
      markDegraded('MALFORMED_WATERMARK');
      nextLegacyBootstrap = false;
      const floorOpen = Math.max(
        maxLoadedRecord?.candleOpenTs ?? -1,
        canTrustGapEndpointsForRecovery ? (maxValidGap?.toCandleOpenTs ?? -1) : -1
      );
      if (floorOpen > 0) {
        nextWmOpen = floorOpen;
        nextWmClose = safeRecordCloseTs(maxLoadedRecord, floorOpen);
      } else {
        nextWmOpen = null;
        nextWmClose = null;
      }
      if (
        maxValidGap &&
        !canTrustGapEndpointsForRecovery &&
        (nextWmOpen === null || maxValidGap.toCandleOpenTs > nextWmOpen)
      ) {
        markDegraded('UNSAFE_WATERMARK_CLAMP_SKIPPED');
      }
    }

    const restoredNonBinanceSlots = Array.isArray(chosenStore.pendingNonBinanceCandleOpenTs)
      ? Array.from(
          new Set(
            chosenStore.pendingNonBinanceCandleOpenTs
              .filter(
                (ts): ts is number =>
                  isSafePosInt(ts) && (nextWmOpen === null || Number(ts) > nextWmOpen)
              )
              .map((ts) => Number(ts))
          )
        )
          .sort((a, b) => a - b)
          .slice(-MAX_PENDING_NON_BINANCE_SLOTS)
      : [];

    this.activeObservations = reconciledActive;
    this.recentTerminalObservations = reconciledTerminal;
    this.archivedTerminalCount = nextArchivedCount;
    this.archivedRecordIds = new Set(archiveInfo.validRecordIds);
    this.archivedDedupKeys = new Set(archiveInfo.validDedupKeys);
    this.retainedArchivedCount = archiveInfo.validRecordIds.size;
    this.recoveredArchiveIds = declaredRecoveredIds;
    this.pruneRecoveredArchiveIds();
    this.commitSeq = isFiniteNonNeg(chosenStore.commitSeq) ? Number(chosenStore.commitSeq) : 0;
    this.lastCommittedCycleCandleOpenTs = nextWmOpen;
    this.lastCommittedCycleCandleCloseTs = nextWmClose;
    this.legacyWatermarkBootstrap = nextLegacyBootstrap;
    this.dataGaps = reconciledGaps;
    this.totalGapEvents = nextTotalGapEvents;
    this.totalMissingCycles = nextTotalMissingCycles;
    this.totalOverflowDroppedCycles = nextTotalOverflowDropped;
    this.continuityDegraded = continuityDegraded;
    this.continuityDegradedReasons = Array.from(degradedReasons);
    this.pendingCycles = [];
    this.pendingCommit = null;
    this.pendingOverflows = [];
    this.pendingWalState = null;
    this.pendingNonBinanceCandleOpenTs = restoredNonBinanceSlots;
    this.pendingNonBinanceInterruption = Array.isArray(chosenStore.pendingNonBinanceCandleOpenTs)
      ? restoredNonBinanceSlots.length > 0
      : Boolean(chosenStore.pendingNonBinanceInterruption);
    this.hasUnsavedReadOnlyUpdates = false;
    this.hasUnreconciledWalRecovery = recoveredFromWal;
    this.postWalFailure = false;
    this.lastFailureAt = null;
    this.lastFailureMessage = null;
    this.consecutiveFailures = 0;
    this.dirtyPersist =
      recoveredFromWal ||
      deduplicatedFromArchive > 0 ||
      internalDuplicateCount > 0 ||
      droppedMalformed > 0 ||
      duplicateGapCount > 0 ||
      gapsMalformedContainer ||
      gapsTrimmedOnLoad ||
      continuityInconsistent ||
      watermarkAdjusted ||
      reconciledTerminal.length > MAX_TERMINAL_ACTIVE_RECORDS ||
      nextArchivedCount !== parsedArchivedCount;
    this.rebuildIndexes();

    if (recoveredFromWal || deduplicatedFromArchive > 0) {
      console.warn(
        `Reconciled shadow store on startup (recoveredFromWal=${recoveredFromWal}, deduplicatedFromArchive=${deduplicatedFromArchive}, archivedTerminalCount=${nextArchivedCount}, retainedArchivedCount=${this.retainedArchivedCount}).`
      );
    }

    return {
      loaded: true,
      recoveredCorrupt: storeCorrupt,
      droppedMalformed,
      droppedMalformedGaps,
      recoveredFromWal,
      recoveredFromArchiveCount: 0,
      repairedArchiveLines,
      deduplicatedCount,
      unresolvedRecoveryLimitation: false,
    };
  }

  private cleanupStaleTemps(targetPath: string): void {
    try {
      const dir = path.dirname(targetPath);
      const base = path.basename(targetPath);
      if (!fs.existsSync(dir)) return;
      for (const name of fs.readdirSync(dir)) {
        if (name.startsWith(`${base}.tmp.`)) {
          try {
            fs.unlinkSync(path.join(dir, name));
          } catch {
            // ignore
          }
        }
      }
    } catch {
      // ignore
    }
  }

  // Atomic temp-write + rename provides process-crash safety (assuming POSIX atomic rename and
  // surviving kernel page cache), NOT OS-crash or sudden power-loss durability (no fs.fsyncSync).
  private writeAtomicTextFile(targetPath: string, content: string): void {
    const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2, 8)}`;
    try {
      fs.writeFileSync(tmpPath, content, 'utf-8');
      fs.renameSync(tmpPath, targetPath);
    } catch (err) {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore temp cleanup failure
      }
      throw err;
    }
  }

  private appendToArchive(
    records: ShadowObservationRecord[],
    knownArchivedIds?: ReadonlySet<string>
  ): {
    newlyAppendedCount: number;
    reconciledExistingCount: number;
    retainedIds: Set<string>;
    retainedDedupKeys: Set<string>;
  } {
    if (records.length === 0 || this.isWriteDisabled()) {
      return {
        newlyAppendedCount: 0,
        reconciledExistingCount: 0,
        retainedIds: new Set(this.archivedRecordIds),
        retainedDedupKeys: new Set(this.archivedDedupKeys),
      };
    }
    const archivePath = this.getArchivePath();
    fs.mkdirSync(path.dirname(archivePath), { recursive: true });

    let existingContent = '';
    let archiveExists = false;
    let existingSize = 0;
    const readRes = readTextFileSafe(archivePath);
    if (readRes.readError) {
      throw new Error(readRes.readErrorMessage || 'Failed to read shadow archive');
    }
    if (readRes.exists) {
      archiveExists = true;
      existingContent = readRes.content;
      existingSize = Buffer.byteLength(existingContent, 'utf-8');
    }

    const info = inspectArchiveText(archiveExists, existingContent);
    const seenIds = new Set(info.seenIds);
    const reconciledIds = new Set<string>();
    const dedupedNewRecords: ShadowObservationRecord[] = [];
    for (const r of records) {
      if (info.validRecordIds.has(r.id) && !(knownArchivedIds?.has(r.id) ?? false)) {
        reconciledIds.add(r.id);
      }
      if (seenIds.has(r.id)) continue;
      seenIds.add(r.id);
      dedupedNewRecords.push(r);
    }
    const reconciledExistingCount = reconciledIds.size;

    const needsRewrite =
      archiveExists &&
      (info.corruptLines.length > 0 || info.duplicateIdCount > 0 || !info.endsWithNewline);

    const buildRetainedFromLines = (lines: string[]) => {
      const retainedIds = new Set<string>();
      const retainedDedupKeys = new Set<string>();
      for (const line of lines) {
        try {
          const obj = JSON.parse(line) as unknown;
          if (isValidPersistedRecord(obj) && isBothModelsTerminal(obj)) {
            retainedIds.add(obj.id);
            retainedDedupKeys.add(obj.dedupKey);
          }
        } catch {
          // ignore
        }
      }
      return { retainedIds, retainedDedupKeys };
    };

    if (dedupedNewRecords.length === 0) {
      if (needsRewrite) {
        const cleaned = info.cleanLines.length > 0 ? info.cleanLines.join('\n') + '\n' : '';
        this.writeAtomicTextFile(archivePath, cleaned);
        this.quarantineArchiveLines(archivePath, info.corruptLines);
      }
      return {
        newlyAppendedCount: 0,
        reconciledExistingCount,
        retainedIds: info.validRecordIds,
        retainedDedupKeys: info.validDedupKeys,
      };
    }

    const newLines = dedupedNewRecords.map((r) => JSON.stringify(r));
    const linesText = newLines.join('\n') + '\n';
    const totalLines = info.cleanLines.length + newLines.length;
    const cleanExistingBytes =
      info.cleanLines.length > 0 ? Buffer.byteLength(info.cleanLines.join('\n') + '\n', 'utf-8') : 0;
    const projectedBytes =
      (needsRewrite ? cleanExistingBytes : existingSize) + Buffer.byteLength(linesText, 'utf-8');

    if (projectedBytes > MAX_ARCHIVE_BYTES) {
      const combined = [...info.cleanLines, ...newLines];
      const keepCount = Math.min(Math.floor(MAX_ARCHIVE_LINES / 2), Math.ceil(combined.length / 2));
      let kept = combined.slice(-Math.max(1, keepCount));
      let trimmed = kept.join('\n') + '\n';
      while (kept.length > 1 && Buffer.byteLength(trimmed, 'utf-8') > MAX_ARCHIVE_BYTES) {
        kept = kept.slice(1);
        trimmed = kept.join('\n') + '\n';
      }
      this.writeAtomicTextFile(archivePath, trimmed);
      this.quarantineArchiveLines(archivePath, info.corruptLines);
      const { retainedIds, retainedDedupKeys } = buildRetainedFromLines(kept);
      return {
        newlyAppendedCount: dedupedNewRecords.length,
        reconciledExistingCount,
        retainedIds,
        retainedDedupKeys,
      };
    }

    if (totalLines > MAX_ARCHIVE_LINES) {
      const combined = [...info.cleanLines, ...newLines];
      const keepCount = Math.floor(MAX_ARCHIVE_LINES * 0.8);
      const kept = combined.slice(-keepCount);
      const trimmed = kept.join('\n') + '\n';
      this.writeAtomicTextFile(archivePath, trimmed);
      this.quarantineArchiveLines(archivePath, info.corruptLines);
      const { retainedIds, retainedDedupKeys } = buildRetainedFromLines(kept);
      return {
        newlyAppendedCount: dedupedNewRecords.length,
        reconciledExistingCount,
        retainedIds,
        retainedDedupKeys,
      };
    }

    const nextRetainedIds = new Set(info.validRecordIds);
    const nextRetainedDedupKeys = new Set(info.validDedupKeys);
    for (const r of dedupedNewRecords) {
      nextRetainedIds.add(r.id);
      nextRetainedDedupKeys.add(r.dedupKey);
    }

    if (!archiveExists || needsRewrite) {
      const combined = [...info.cleanLines, ...newLines].join('\n') + '\n';
      this.writeAtomicTextFile(archivePath, combined);
      this.quarantineArchiveLines(archivePath, info.corruptLines);
      return {
        newlyAppendedCount: dedupedNewRecords.length,
        reconciledExistingCount,
        retainedIds: nextRetainedIds,
        retainedDedupKeys: nextRetainedDedupKeys,
      };
    }

    fs.appendFileSync(archivePath, linesText, 'utf-8');
    return {
      newlyAppendedCount: dedupedNewRecords.length,
      reconciledExistingCount,
      retainedIds: nextRetainedIds,
      retainedDedupKeys: nextRetainedDedupKeys,
    };
  }

  private computeStagedPartition(
    candidateActive: ShadowObservationRecord[],
    candidateTerminal: ShadowObservationRecord[]
  ): {
    stillUnresolved: ShadowObservationRecord[];
    nextTerminal: ShadowObservationRecord[];
    overflow: ShadowObservationRecord[];
    mergedTerminal: ShadowObservationRecord[];
  } {
    const stillUnresolved: ShadowObservationRecord[] = [];
    const newlyTerminal: ShadowObservationRecord[] = [];
    for (const r of candidateActive) {
      if (isBothModelsTerminal(r)) newlyTerminal.push(r);
      else stillUnresolved.push(r);
    }

    const seenTerminalIds = new Set<string>();
    const mergedTerminal: ShadowObservationRecord[] = [];
    for (const r of [...newlyTerminal, ...candidateTerminal]) {
      if (seenTerminalIds.has(r.id)) continue;
      seenTerminalIds.add(r.id);
      mergedTerminal.push(r);
    }
    mergedTerminal.sort((a, b) => b.candleOpenTs - a.candleOpenTs);

    const nextTerminal = mergedTerminal.slice(0, MAX_TERMINAL_ACTIVE_RECORDS);
    const overflow = mergedTerminal.slice(MAX_TERMINAL_ACTIVE_RECORDS);

    return {
      stillUnresolved,
      nextTerminal,
      overflow,
      mergedTerminal,
    };
  }

  private getEffectiveState(): ShadowPendingWalState {
    if (this.pendingWalState) {
      return this.pendingWalState;
    }
    return {
      commitSeq: this.commitSeq,
      activeObservations: this.activeObservations,
      recentTerminalObservations: this.recentTerminalObservations,
      archivedTerminalCount: this.archivedTerminalCount,
      retainedArchivedCount: this.retainedArchivedCount,
      archivedRecordIds: this.archivedRecordIds,
      archivedDedupKeys: this.archivedDedupKeys,
      recoveredArchiveIds: this.recoveredArchiveIds,
      dedupKeys: this.dedupKeys,
      lastByMarket: this.lastByMarket,
      meta: {
        cycleCandleOpenTs: this.lastCommittedCycleCandleOpenTs,
        cycleCandleCloseTs: this.lastCommittedCycleCandleCloseTs,
        dataGaps: this.dataGaps,
        totalGapEvents: this.totalGapEvents,
        totalMissingCycles: this.totalMissingCycles,
        totalOverflowDroppedCycles: this.totalOverflowDroppedCycles,
      },
    };
  }

  private getEffectiveCommitMeta(): ShadowCycleCommitMeta {
    const meta = this.getEffectiveState().meta;
    return {
      cycleCandleOpenTs: meta.cycleCandleOpenTs,
      cycleCandleCloseTs: meta.cycleCandleCloseTs,
      dataGaps: structuredClone(meta.dataGaps),
      totalGapEvents: meta.totalGapEvents,
      totalMissingCycles: meta.totalMissingCycles,
      totalOverflowDroppedCycles: meta.totalOverflowDroppedCycles,
      ...(meta.extraContinuityDegradedReasons && meta.extraContinuityDegradedReasons.length > 0
        ? { extraContinuityDegradedReasons: [...meta.extraContinuityDegradedReasons] }
        : {}),
    };
  }

  private buildContinuityPayloadFields(
    meta: ShadowCycleCommitMeta,
    pendingNonBinance: boolean,
    pendingNonBinanceSlots: number[]
  ) {
    const extraReasons = meta.extraContinuityDegradedReasons ?? [];
    const mergedReasons =
      extraReasons.length > 0
        ? Array.from(new Set([...this.continuityDegradedReasons, ...extraReasons]))
        : [...this.continuityDegradedReasons];
    const isDegraded = this.continuityDegraded || mergedReasons.length > 0;
    return {
      lastCommittedCycleCandleOpenTs: meta.cycleCandleOpenTs,
      lastCommittedCycleCandleCloseTs: meta.cycleCandleCloseTs,
      dataGaps: meta.dataGaps,
      totalGapEvents: meta.totalGapEvents,
      totalMissingCycles: meta.totalMissingCycles,
      totalOverflowDroppedCycles: meta.totalOverflowDroppedCycles,
      ...(isDegraded
        ? {
            continuityDegraded: true,
            continuityDegradedReasons: mergedReasons,
          }
        : {}),
      ...(pendingNonBinance ? { pendingNonBinanceInterruption: true } : {}),
      ...(pendingNonBinanceSlots.length > 0
        ? { pendingNonBinanceCandleOpenTs: [...pendingNonBinanceSlots] }
        : {}),
    };
  }

  private applyCommittedMeta(
    meta: ShadowCycleCommitMeta,
    nowIso: string,
    options?: {
      preserveNonBinanceFlag?: boolean;
      nextPendingNonBinance?: boolean;
      nextPendingNonBinanceSlots?: number[];
      preservePendingOverflow?: boolean;
      nextPendingOverflows?: ShadowPendingOverflow[];
      durable?: boolean;
    }
  ): void {
    this.lastCommittedCycleCandleOpenTs = meta.cycleCandleOpenTs;
    this.lastCommittedCycleCandleCloseTs = meta.cycleCandleCloseTs;
    this.dataGaps = structuredClone(meta.dataGaps);
    this.totalGapEvents = meta.totalGapEvents;
    this.totalMissingCycles = meta.totalMissingCycles;
    this.totalOverflowDroppedCycles = meta.totalOverflowDroppedCycles;
    if (meta.extraContinuityDegradedReasons && meta.extraContinuityDegradedReasons.length > 0) {
      const merged = new Set(this.continuityDegradedReasons);
      for (const r of meta.extraContinuityDegradedReasons) {
        if (r.length > 0) merged.add(r);
      }
      this.continuityDegraded = true;
      this.continuityDegradedReasons = Array.from(merged);
    }
    this.pendingCommit = null;
    if (!options?.preservePendingOverflow) {
      this.pendingOverflows =
        options?.nextPendingOverflows !== undefined
          ? options.nextPendingOverflows.map((b) => ShadowObserverManager.cloneOverflowBucket(b))
          : [];
    }
    if (options?.nextPendingNonBinanceSlots !== undefined) {
      this.pendingNonBinanceInterruption = Boolean(options.nextPendingNonBinance);
      this.pendingNonBinanceCandleOpenTs = [...options.nextPendingNonBinanceSlots];
    } else if (!options?.preserveNonBinanceFlag) {
      this.pendingNonBinanceInterruption = false;
      this.pendingNonBinanceCandleOpenTs = [];
    }
    this.postWalFailure = false;
    if (options?.durable !== false) {
      this.lastCommitAt = nowIso;
      this.hasUnsavedReadOnlyUpdates = false;
    } else {
      this.hasUnsavedReadOnlyUpdates = true;
    }
    this.lastFailureAt = null;
    this.lastFailureMessage = null;
    this.consecutiveFailures = 0;
  }

  private commitWalState(
    walState: ShadowPendingWalState,
    nowIso: string,
    options?: {
      preserveNonBinanceFlag?: boolean;
      nextPendingNonBinance?: boolean;
      nextPendingNonBinanceSlots?: number[];
      preservePendingOverflow?: boolean;
      nextPendingOverflows?: ShadowPendingOverflow[];
    }
  ): void {
    this.commitSeq = walState.commitSeq;
    this.activeObservations = walState.activeObservations;
    this.recentTerminalObservations = walState.recentTerminalObservations;
    this.archivedTerminalCount = walState.archivedTerminalCount;
    this.retainedArchivedCount = walState.retainedArchivedCount;
    this.archivedRecordIds = walState.archivedRecordIds;
    this.archivedDedupKeys = walState.archivedDedupKeys;
    this.recoveredArchiveIds = walState.recoveredArchiveIds;
    this.dedupKeys = walState.dedupKeys;
    this.lastByMarket = walState.lastByMarket;
    this.pendingWalState = null;
    this.hasUnreconciledWalRecovery = false;
    this.applyCommittedMeta(walState.meta, nowIso, {
      preserveNonBinanceFlag: options?.preserveNonBinanceFlag,
      nextPendingNonBinance: options?.nextPendingNonBinance,
      nextPendingNonBinanceSlots: options?.nextPendingNonBinanceSlots,
      preservePendingOverflow: options?.preservePendingOverflow,
      nextPendingOverflows: options?.nextPendingOverflows,
      durable: true,
    });
  }

  private persistProviderInterruptionBestEffort(): void {
    if (this.isWriteDisabled()) return;
    if (
      this.pendingCycles.length > 0 ||
      this.pendingCommit !== null ||
      this.pendingWalState !== null ||
      this.postWalFailure ||
      this.hasUnsavedReadOnlyUpdates ||
      this.hasUnreconciledWalRecovery ||
      this.recentTerminalObservations.length > MAX_TERMINAL_ACTIVE_RECORDS ||
      this.dirtyPersist
    ) {
      return;
    }
    const storePath = this.getStorePath();
    if (this.lastCommittedCycleCandleOpenTs === null && !fs.existsSync(storePath)) {
      return;
    }
    try {
      const nowIso = new Date().toISOString();
      const meta = this.getEffectiveCommitMeta();
      const continuityFields = this.buildContinuityPayloadFields(
        meta,
        this.pendingNonBinanceInterruption,
        this.pendingNonBinanceCandleOpenTs
      );
      const payload: PersistedShadowStoreV1 = {
        schemaVersion: SHADOW_SCHEMA_VERSION,
        updatedAt: nowIso,
        commitSeq: this.commitSeq,
        archivedTerminalCount: this.archivedTerminalCount,
        activeObservations: this.activeObservations,
        recentTerminalObservations: this.recentTerminalObservations,
        ...(this.recoveredArchiveIds.size > 0
          ? { recoveredArchiveIds: Array.from(this.recoveredArchiveIds) }
          : {}),
        ...continuityFields,
      };
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      this.writeAtomicTextFile(storePath, JSON.stringify(payload, null, 2));
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[ShadowObserver] Best-effort provider interruption persist failed: ${msg}`);
    }
  }

  private persistStagedState(
    stagedActive: ShadowObservationRecord[],
    stagedTerminal: ShadowObservationRecord[],
    cycleMeta: ShadowCycleCommitMeta,
    options?: ShadowPersistOptions
  ): void {
    const { stillUnresolved, nextTerminal, overflow, mergedTerminal } =
      this.computeStagedPartition(stagedActive, stagedTerminal);
    const nowIso = new Date().toISOString();
    const preserveNonBinance = Boolean(options?.isPendingReplay || options?.preserveNonBinanceFlag);
    const preservePendingOverflow = Boolean(options?.preservePendingOverflow);
    const nextPendingOverflows =
      options?.nextPendingOverflows !== undefined
        ? options.nextPendingOverflows.map((b) => ShadowObserverManager.cloneOverflowBucket(b))
        : undefined;
    const nextPendingNonBinance =
      options?.nextPendingNonBinanceSlots !== undefined
        ? Boolean(options.nextPendingNonBinance)
        : preserveNonBinance
          ? this.pendingNonBinanceInterruption
          : false;
    const nextPendingNonBinanceSlots =
      options?.nextPendingNonBinanceSlots !== undefined
        ? [...options.nextPendingNonBinanceSlots]
        : preserveNonBinance
          ? [...this.pendingNonBinanceCandleOpenTs]
          : [];
    const base = this.getEffectiveState();

    if (this.isWriteDisabled()) {
      // R4: Promote only the already-durable archive/commitSeq metadata from pendingWalState,
      // and retain ALL mergedTerminal rows (> MAX_TERMINAL_ACTIVE_RECORDS included) in memory
      // without evicting unarchived overflow or fabricating archivedTerminalCount/archivedRecordIds.
      // When writes resume, the next persistStagedState() archives overflow durably via WAL first.
      if (this.pendingWalState !== null) {
        this.commitSeq = base.commitSeq;
        this.archivedTerminalCount = base.archivedTerminalCount;
        this.retainedArchivedCount = base.retainedArchivedCount;
        this.archivedRecordIds = new Set(base.archivedRecordIds);
        this.archivedDedupKeys = new Set(base.archivedDedupKeys);
        this.recoveredArchiveIds = new Set(base.recoveredArchiveIds);
        this.pendingWalState = null;
      }
      this.activeObservations = stillUnresolved;
      this.recentTerminalObservations = mergedTerminal;
      this.pruneRecoveredArchiveIds();
      this.rebuildIndexes();
      this.applyCommittedMeta(cycleMeta, nowIso, {
        preserveNonBinanceFlag: preserveNonBinance,
        nextPendingNonBinance,
        nextPendingNonBinanceSlots,
        preservePendingOverflow,
        nextPendingOverflows,
        durable: false,
      });
      this.dirtyPersist = true;
      return;
    }

    this.dirtyPersist = true;
    const storePath = this.getStorePath();
    const walPath = this.getWalPath();
    const nextCommitSeq = base.commitSeq + 1;
    const continuityFields = this.buildContinuityPayloadFields(
      cycleMeta,
      nextPendingNonBinance,
      nextPendingNonBinanceSlots
    );

    // 0. Write pre-commit WAL (fail-closed) BEFORE touching the archive or mutating committed
    //    in-memory state, archive counters, archive dedup state, commitSeq, or watermark.
    const preCommitRecovered = mergedTerminal
      .filter((r) => base.recoveredArchiveIds.has(r.id))
      .map((r) => r.id);
    const preCommitPayload: PersistedShadowStoreV1 = {
      schemaVersion: SHADOW_SCHEMA_VERSION,
      updatedAt: nowIso,
      commitSeq: nextCommitSeq,
      archivedTerminalCount: base.archivedTerminalCount,
      activeObservations: stillUnresolved,
      recentTerminalObservations: mergedTerminal,
      ...(preCommitRecovered.length > 0 ? { recoveredArchiveIds: preCommitRecovered } : {}),
      ...continuityFields,
    };
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true });
      this.writeAtomicTextFile(walPath, JSON.stringify(preCommitPayload));
    } catch (walErr) {
      // Pre-commit WAL failed: keep committed in-memory state, counters, commitSeq, watermark,
      // pendingWalState, and archive untouched. Isolate uncommitted staged state inside pendingCommit.
      this.pendingCommit = {
        activeObservations: structuredClone(stillUnresolved),
        recentTerminalObservations: structuredClone(mergedTerminal),
        lastCycleCandleOpenTs: cycleMeta.cycleCandleOpenTs,
        lastCycleCandleCloseTs: cycleMeta.cycleCandleCloseTs,
      };
      this.postWalFailure = this.pendingWalState !== null;
      this.lastFailureAt = new Date().toISOString();
      this.lastFailureMessage = walErr instanceof Error ? walErr.message : String(walErr);
      this.consecutiveFailures += 1;
      throw walErr;
    }

    // WAL is now durable on disk. Hold the WAL-committed snapshot inside pendingWalState so
    // committed public readers remain atomically aligned with the main store until step 5 succeeds.
    const preWalIndexes = buildRecordIndexes(stillUnresolved, mergedTerminal);
    const walState: ShadowPendingWalState = {
      commitSeq: nextCommitSeq,
      activeObservations: stillUnresolved,
      recentTerminalObservations: mergedTerminal,
      archivedTerminalCount: base.archivedTerminalCount,
      retainedArchivedCount: base.retainedArchivedCount,
      archivedRecordIds: new Set(base.archivedRecordIds),
      archivedDedupKeys: new Set(base.archivedDedupKeys),
      recoveredArchiveIds: new Set(base.recoveredArchiveIds),
      dedupKeys: preWalIndexes.dedupKeys,
      lastByMarket: preWalIndexes.lastByMarket,
      meta: {
        cycleCandleOpenTs: cycleMeta.cycleCandleOpenTs,
        cycleCandleCloseTs: cycleMeta.cycleCandleCloseTs,
        dataGaps: structuredClone(cycleMeta.dataGaps),
        totalGapEvents: cycleMeta.totalGapEvents,
        totalMissingCycles: cycleMeta.totalMissingCycles,
        totalOverflowDroppedCycles: cycleMeta.totalOverflowDroppedCycles,
        ...(cycleMeta.extraContinuityDegradedReasons &&
        cycleMeta.extraContinuityDegradedReasons.length > 0
          ? { extraContinuityDegradedReasons: [...cycleMeta.extraContinuityDegradedReasons] }
          : {}),
      },
    };
    this.pendingWalState = walState;
    this.pendingCommit = null;
    if (!preservePendingOverflow) {
      this.pendingOverflows =
        nextPendingOverflows !== undefined
          ? nextPendingOverflows.map((b) => ShadowObserverManager.cloneOverflowBucket(b))
          : [];
    }
    this.pendingNonBinanceInterruption = nextPendingNonBinance;
    this.pendingNonBinanceCandleOpenTs = [...nextPendingNonBinanceSlots];

    // 1. Archive overflow FIRST before evicting from walState or incrementing archivedTerminalCount
    if (overflow.length > 0) {
      try {
        const archRes = this.appendToArchive(overflow, base.archivedRecordIds);
        walState.archivedRecordIds = archRes.retainedIds;
        walState.archivedDedupKeys = archRes.retainedDedupKeys;
        walState.retainedArchivedCount = archRes.retainedIds.size;
        walState.archivedTerminalCount =
          base.archivedTerminalCount + archRes.newlyAppendedCount + archRes.reconciledExistingCount;
      } catch (archiveErr) {
        // Retain all unresolved AND overflow terminal records inside pendingWalState without
        // mutating committed in-memory observations, counters, commitSeq, or watermark.
        this.postWalFailure = true;
        this.lastFailureAt = new Date().toISOString();
        this.lastFailureMessage =
          archiveErr instanceof Error ? archiveErr.message : String(archiveErr);
        this.consecutiveFailures += 1;
        throw archiveErr;
      }
    }

    // 2. Record archival eviction inside walState so overflow isn't duplicated if main store write fails
    walState.recentTerminalObservations = nextTerminal;
    walState.recoveredArchiveIds = pruneRecoveredArchiveIdsFromSet(
      nextTerminal,
      walState.archivedRecordIds,
      walState.recoveredArchiveIds
    );
    const postWalIndexes = buildRecordIndexes(stillUnresolved, nextTerminal);
    walState.dedupKeys = postWalIndexes.dedupKeys;
    walState.lastByMarket = postWalIndexes.lastByMarket;

    // 3. Final payload & best-effort post-archive WAL update when overflow was archived
    const payload: PersistedShadowStoreV1 = {
      schemaVersion: SHADOW_SCHEMA_VERSION,
      updatedAt: nowIso,
      commitSeq: nextCommitSeq,
      archivedTerminalCount: walState.archivedTerminalCount,
      activeObservations: stillUnresolved,
      recentTerminalObservations: nextTerminal,
      ...(walState.recoveredArchiveIds.size > 0
        ? { recoveredArchiveIds: Array.from(walState.recoveredArchiveIds) }
        : {}),
      ...continuityFields,
    };
    if (overflow.length > 0) {
      try {
        this.writeAtomicTextFile(walPath, JSON.stringify(payload));
      } catch (walErr) {
        console.warn('Failed to update shadow post-archive WAL:', walErr);
      }
    }

    // 4. Atomic temp write + rename for main store (prior store file untouched if this throws)
    try {
      this.writeAtomicTextFile(storePath, JSON.stringify(payload, null, 2));
    } catch (storeErr) {
      this.postWalFailure = true;
      this.lastFailureAt = new Date().toISOString();
      this.lastFailureMessage = storeErr instanceof Error ? storeErr.message : String(storeErr);
      this.consecutiveFailures += 1;
      throw storeErr;
    }

    // 5. Commit complete -> atomically publish walState to committed memory & unlink WAL
    this.commitWalState(walState, nowIso, {
      preserveNonBinanceFlag: preserveNonBinance,
      nextPendingNonBinance,
      nextPendingNonBinanceSlots,
      preservePendingOverflow,
      nextPendingOverflows,
    });
    try {
      if (fs.existsSync(walPath)) fs.unlinkSync(walPath);
    } catch {
      // ignore WAL cleanup error; commitSeq prevents stale replay
    }
    this.dirtyPersist = false;
  }

  public async enqueueProcessCycleSnapshot(
    snapshot: ShadowSnapshotInput,
    options?: { isStopping?: () => boolean }
  ): Promise<ShadowCycleProcessResult> {
    const frozenSnapshot = cloneSnapshotSafely(snapshot);
    if (frozenSnapshot === null) {
      throw new Error('Shadow snapshot is not cloneable');
    }
    let result: ShadowCycleProcessResult = {
      evaluatedCount: 0,
      recordedIds: [],
    };
    const work = this.writeQueue.then(async () => {
      if (options?.isStopping?.()) {
        result = { evaluatedCount: 0, recordedIds: [], skippedReason: 'RUNTIME_STOPPING' };
        return;
      }
      result = this.processCycleSnapshotSync(frozenSnapshot);
    });
    this.writeQueue = work.catch(() => undefined);
    await work;
    return result;
  }

  /**
   * Serializes a pending-cycle / dirty-WAL flush on the internal writeQueue so
   * graceful shutdown cannot race with an in-flight enqueueProcessCycleSnapshot.
   */
  public async enqueueFlushPendingCycles(options?: {
    shouldSkip?: () => boolean;
  }): Promise<{
    flushedCount: number;
    recordedIds: string[];
    remainingPendingCount: number;
    dirtyFlushed?: boolean;
    skipped?: boolean;
  }> {
    let result: {
      flushedCount: number;
      recordedIds: string[];
      remainingPendingCount: number;
      dirtyFlushed?: boolean;
      skipped?: boolean;
    } = {
      flushedCount: 0,
      recordedIds: [],
      remainingPendingCount: this.pendingCycles.length,
    };
    const work = this.writeQueue.then(() => {
      if (options?.shouldSkip?.()) {
        result = {
          flushedCount: 0,
          recordedIds: [],
          remainingPendingCount: this.pendingCycles.length,
          skipped: true,
        };
        return;
      }
      result = this.flushPendingCycles();
    });
    this.writeQueue = work.catch(() => undefined);
    await work;
    return result;
  }

  private getTotalPendingOverflowCount(): number {
    return this.pendingOverflows.reduce((sum, b) => sum + b.count, 0);
  }

  private hasPendingCycleStrictlyBetween(leftTs: number, rightTs: number): boolean {
    if (leftTs >= rightTs) return false;
    return this.pendingCycles.some(
      (entry) => entry.candleOpenTs > leftTs && entry.candleOpenTs < rightTs
    );
  }

  private static cloneOverflowBucket(b: ShadowPendingOverflow): ShadowPendingOverflow {
    return {
      count: b.count,
      firstDroppedOpenTs: b.firstDroppedOpenTs,
      lastDroppedOpenTs: b.lastDroppedOpenTs,
      ...(b.mergedSpan ? { mergedSpan: true } : {}),
      ...(b.droppedTimestamps ? { droppedTimestamps: [...b.droppedTimestamps] } : {}),
      ...(b.exactTrackingCapped ? { exactTrackingCapped: true } : {}),
      ...(b.nonAlignedSampleOpenTs !== undefined
        ? { nonAlignedSampleOpenTs: b.nonAlignedSampleOpenTs }
        : {}),
    };
  }

  private static mergeOverflowBuckets(
    a: ShadowPendingOverflow,
    b: ShadowPendingOverflow,
    disjointCapMerge: boolean
  ): ShadowPendingOverflow {
    const [left, right] = a.firstDroppedOpenTs <= b.firstDroppedOpenTs ? [a, b] : [b, a];
    const mergedSpan = Boolean(a.mergedSpan || b.mergedSpan || disjointCapMerge);
    let droppedTimestamps: number[] | undefined;
    if (
      left.droppedTimestamps &&
      right.droppedTimestamps &&
      left.droppedTimestamps.length + right.droppedTimestamps.length <= MAX_PENDING_OVERFLOW_EXACT_TIMESTAMPS
    ) {
      droppedTimestamps =
        left.lastDroppedOpenTs < right.firstDroppedOpenTs
          ? [...left.droppedTimestamps, ...right.droppedTimestamps]
          : Array.from(new Set([...left.droppedTimestamps, ...right.droppedTimestamps])).sort(
              (x, y) => x - y
            );
    }
    const exactTrackingCapped = Boolean(
      left.exactTrackingCapped || right.exactTrackingCapped || !droppedTimestamps
    );
    const nonAlignedCandidates = [
      left.nonAlignedSampleOpenTs,
      right.firstDroppedOpenTs,
      right.nonAlignedSampleOpenTs,
      right.lastDroppedOpenTs,
    ];
    const nonAlignedSampleOpenTs = nonAlignedCandidates.find(
      (ts): ts is number => ts !== undefined && (ts - left.firstDroppedOpenTs) % FIFTEEN_MIN_MS !== 0
    );
    return {
      count: droppedTimestamps ? droppedTimestamps.length : a.count + b.count,
      firstDroppedOpenTs: left.firstDroppedOpenTs,
      lastDroppedOpenTs: Math.max(left.lastDroppedOpenTs, right.lastDroppedOpenTs),
      ...(mergedSpan ? { mergedSpan: true } : {}),
      ...(droppedTimestamps ? { droppedTimestamps } : {}),
      ...(exactTrackingCapped ? { exactTrackingCapped: true } : {}),
      ...(nonAlignedSampleOpenTs !== undefined ? { nonAlignedSampleOpenTs } : {}),
    };
  }

  private recordPendingOverflow(droppedOpenTs: number): void {
    const enclosing = this.pendingOverflows.find(
      (b) => droppedOpenTs >= b.firstDroppedOpenTs && droppedOpenTs <= b.lastDroppedOpenTs
    );
    if (enclosing) {
      if (
        enclosing.nonAlignedSampleOpenTs === undefined &&
        (droppedOpenTs - enclosing.firstDroppedOpenTs) % FIFTEEN_MIN_MS !== 0
      ) {
        enclosing.nonAlignedSampleOpenTs = droppedOpenTs;
      }
      if (enclosing.droppedTimestamps) {
        if (enclosing.droppedTimestamps.includes(droppedOpenTs)) {
          return;
        }
        if (enclosing.droppedTimestamps.length < MAX_PENDING_OVERFLOW_EXACT_TIMESTAMPS) {
          enclosing.droppedTimestamps.push(droppedOpenTs);
          enclosing.droppedTimestamps.sort((a, b) => a - b);
          enclosing.count += 1;
        } else {
          enclosing.droppedTimestamps = undefined;
          enclosing.exactTrackingCapped = true;
          enclosing.count = Math.min(
            enclosing.count + 1,
            enclosing.lastDroppedOpenTs - enclosing.firstDroppedOpenTs + 1
          );
        }
      } else {
        enclosing.exactTrackingCapped = true;
      }
      return;
    }
    this.pendingOverflows.push({
      count: 1,
      firstDroppedOpenTs: droppedOpenTs,
      lastDroppedOpenTs: droppedOpenTs,
      droppedTimestamps: [droppedOpenTs],
    });
    this.pendingOverflows.sort((a, b) => a.firstDroppedOpenTs - b.firstDroppedOpenTs);

    // R1: Merge only adjacent overflow ranges not separated by a queued pending cycle,
    // preserving distinct intervals so older queued cycles never consume later drops.
    let i = 0;
    while (i < this.pendingOverflows.length - 1) {
      const a = this.pendingOverflows[i];
      const b = this.pendingOverflows[i + 1];
      if (
        !this.hasPendingCycleStrictlyBetween(a.lastDroppedOpenTs, b.firstDroppedOpenTs) &&
        b.firstDroppedOpenTs <= a.lastDroppedOpenTs + FIFTEEN_MIN_MS
      ) {
        this.pendingOverflows.splice(
          i,
          2,
          ShadowObserverManager.mergeOverflowBuckets(a, b, false)
        );
      } else {
        i += 1;
      }
    }

    // Keep bucket count strictly bounded to MAX_PENDING_CYCLES + 1 by merging oldest
    // non-separated adjacent buckets when disjoint drops accumulate.
    while (this.pendingOverflows.length > MAX_PENDING_CYCLES + 1) {
      let merged = false;
      for (let j = 0; j < this.pendingOverflows.length - 1; j++) {
        const a = this.pendingOverflows[j];
        const b = this.pendingOverflows[j + 1];
        if (!this.hasPendingCycleStrictlyBetween(a.lastDroppedOpenTs, b.firstDroppedOpenTs)) {
          this.pendingOverflows.splice(
            j,
            2,
            ShadowObserverManager.mergeOverflowBuckets(a, b, true)
          );
          merged = true;
          break;
        }
      }
      if (!merged) break;
    }
  }

  private clearEvictedPendingCommit(): void {
    const stagedTs = this.pendingCommit?.lastCycleCandleOpenTs ?? null;
    if (
      stagedTs !== null &&
      this.pendingOverflows.some(
        (b) => stagedTs >= b.firstDroppedOpenTs && stagedTs <= b.lastDroppedOpenTs
      )
    ) {
      this.pendingCommit = null;
    }
  }

  private enqueuePendingCycle(
    snapshot: ShadowSnapshotInput,
    candleOpenTs: number,
    candleCloseTs: number
  ): void {
    const effectiveWmOpen = this.getEffectiveCommitMeta().cycleCandleOpenTs;
    if (effectiveWmOpen !== null && candleOpenTs <= effectiveWmOpen) {
      return;
    }
    if (
      this.pendingOverflows.some(
        (b) => candleOpenTs >= b.firstDroppedOpenTs && candleOpenTs <= b.lastDroppedOpenTs
      )
    ) {
      // R1: Account for a previously unseen cycle strictly inside a merged overflow span
      // exactly once and always clear any pendingCommit projection pointing at an overflowed candle.
      this.recordPendingOverflow(candleOpenTs);
      this.clearEvictedPendingCommit();
      return;
    }
    if (this.pendingCycles.some((entry) => entry.candleOpenTs === candleOpenTs)) {
      return;
    }
    const cloned = cloneSnapshotSafely(snapshot);
    if (cloned === null) {
      console.warn(
        `[ShadowObserver] Unable to clone pending snapshot at ${candleOpenTs}; accounting in pendingOverflow`
      );
      this.recordPendingOverflow(candleOpenTs);
      this.clearEvictedPendingCommit();
      return;
    }
    this.pendingCycles.push({ candleOpenTs, candleCloseTs, snapshot: cloned });
    this.pendingCycles.sort((a, b) => a.candleOpenTs - b.candleOpenTs);

    while (this.pendingCycles.length > MAX_PENDING_CYCLES) {
      const dropped = this.pendingCycles.shift()!;
      this.recordPendingOverflow(dropped.candleOpenTs);
    }
    this.clearEvictedPendingCommit();
  }

  public flushPendingCycles(): {
    flushedCount: number;
    recordedIds: string[];
    remainingPendingCount: number;
    dirtyFlushed?: boolean;
  } {
    let flushedCount = 0;
    const recordedIds: string[] = [];

    while (this.pendingCycles.length > 0) {
      const next = this.pendingCycles[0];
      try {
        const res = this.processSingleCycleSnapshot(next.snapshot, { isPendingReplay: true });
        this.pendingCycles.shift();
        if (
          !res.skippedReason ||
          res.skippedReason === 'DUPLICATE_CYCLE_CANDLE' ||
          res.skippedReason === 'OUT_OF_ORDER_CYCLE' ||
          res.skippedReason === 'MERGED_OVERFLOW_RANGE'
        ) {
          if (!res.skippedReason) {
            flushedCount += 1;
            recordedIds.push(...res.recordedIds);
          }
        }
      } catch (err) {
        // Shift ONLY if THIS entry itself achieved WAL durability (pendingCommit === null)
        // before a post-WAL archive/store failure. If it failed pre-commit WAL while
        // postWalFailure was already set from an earlier cycle, keep it queued.
        if (this.pendingCommit === null && this.postWalFailure) {
          this.pendingCycles.shift();
        }
        throw err;
      }
    }

    let dirtyFlushed = false;
    if (
      (this.dirtyPersist ||
        this.pendingCommit !== null ||
        this.pendingWalState !== null ||
        this.hasUnsavedReadOnlyUpdates ||
        this.hasUnreconciledWalRecovery ||
        this.recentTerminalObservations.length > MAX_TERMINAL_ACTIVE_RECORDS) &&
      !this.isWriteDisabled()
    ) {
      const base = this.getEffectiveState();
      const meta = this.getEffectiveCommitMeta();
      this.persistStagedState(
        structuredClone(base.activeObservations),
        structuredClone(base.recentTerminalObservations),
        meta,
        {
          preserveNonBinanceFlag: true,
          preservePendingOverflow: this.pendingOverflows.length > 0,
        }
      );
      dirtyFlushed = true;
    }

    return dirtyFlushed
      ? {
          flushedCount,
          recordedIds,
          remainingPendingCount: this.pendingCycles.length,
          dirtyFlushed: true,
        }
      : {
          flushedCount,
          recordedIds,
          remainingPendingCount: this.pendingCycles.length,
        };
  }

  public processCycleSnapshotSync(snapshot: ShadowSnapshotInput): ShadowCycleProcessResult {
    const nowMs = snapshot.evalNow ?? Date.now();
    const latest = snapshot.latestClosed15m;
    const alreadySkewConfirmed = Boolean(snapshot.candlesAlreadySkewConfirmed);

    // Validate latest candle explicitly with accurate skip reason taxonomy
    if (!latest) {
      return {
        evaluatedCount: 0,
        recordedIds: [],
        skippedReason: 'MISSING_LATEST_CANDLE',
      };
    }

    if (latest.provider !== 'BINANCE') {
      const alreadyInterrupted = this.pendingNonBinanceInterruption;
      const slotTs = isSafePosInt(latest.timestamp) ? Number(latest.timestamp) : null;
      const effectiveWmOpen = this.getEffectiveCommitMeta().cycleCandleOpenTs;
      // R8: Ignore stale non-Binance timestamps at or below the effective committed watermark
      // (and missing/invalid timestamps) so they never contaminate future unrelated gaps.
      const isStaleOrInvalid =
        slotTs === null || (effectiveWmOpen !== null && slotTs <= effectiveWmOpen);
      if (!isStaleOrInvalid) {
        let slotAdded = false;
        if (!this.pendingNonBinanceCandleOpenTs.includes(slotTs)) {
          this.pendingNonBinanceCandleOpenTs.push(slotTs);
          this.pendingNonBinanceCandleOpenTs.sort((a, b) => a - b);
          if (this.pendingNonBinanceCandleOpenTs.length > MAX_PENDING_NON_BINANCE_SLOTS) {
            this.pendingNonBinanceCandleOpenTs = this.pendingNonBinanceCandleOpenTs.slice(
              -MAX_PENDING_NON_BINANCE_SLOTS
            );
          }
          slotAdded = true;
        }
        this.pendingNonBinanceInterruption = true;
        if (!alreadyInterrupted || slotAdded) {
          this.persistProviderInterruptionBestEffort();
        }
      }
      return {
        evaluatedCount: 0,
        recordedIds: [],
        skippedReason: 'NON_BINANCE_CANDLE_PROVIDER',
      };
    }

    if (!isValidShadowCandleShape(latest)) {
      return {
        evaluatedCount: 0,
        recordedIds: [],
        skippedReason: 'INVALID_CANDLE_TIMESTAMPS_OR_OHLC',
      };
    }

    const applyLatestSkew = !alreadySkewConfirmed;
    if (!isConfirmedBinanceClosedCandle(latest, applyLatestSkew, nowMs)) {
      return {
        evaluatedCount: 0,
        recordedIds: [],
        skippedReason: 'CANDLE_NOT_CONFIRMED_CLOSED',
      };
    }

    const candleOpenTs = Number(latest.timestamp);
    const candleCloseTs = resolveShadowCandleCloseTs(latest);

    // Reject strictly out-of-order replays older than the effective committed watermark
    const initialWmOpen = this.getEffectiveCommitMeta().cycleCandleOpenTs;
    if (initialWmOpen !== null && candleOpenTs < initialWmOpen) {
      return {
        evaluatedCount: 0,
        recordedIds: [],
        skippedReason: 'OUT_OF_ORDER_CYCLE',
      };
    }

    // Retry pending buffered cycles in strict ascending candle order before processing a newer cycle
    let flushedPendingCycles = 0;
    if (this.pendingCycles.length > 0) {
      try {
        const flushRes = this.flushPendingCycles();
        flushedPendingCycles = flushRes.flushedCount;
      } catch (flushErr) {
        // Buffer the incoming newer/unique snapshot (bounded to MAX_PENDING_CYCLES) whether the
        // flush failed pre-commit WAL or post-WAL archive/store write (never drop incoming cycle).
        if (this.pendingCommit !== null || this.postWalFailure) {
          this.enqueuePendingCycle(snapshot, candleOpenTs, candleCloseTs);
        }
        throw flushErr;
      }
    }

    try {
      const res = this.processSingleCycleSnapshot(snapshot, { isPendingReplay: false });
      return flushedPendingCycles > 0 ? { ...res, flushedPendingCycles } : res;
    } catch (err) {
      if (this.pendingCommit !== null) {
        this.enqueuePendingCycle(snapshot, candleOpenTs, candleCloseTs);
      }
      throw err;
    }
  }

  private processSingleCycleSnapshot(
    snapshot: ShadowSnapshotInput,
    options?: { isPendingReplay?: boolean }
  ): ShadowCycleProcessResult {
    const nowMs = snapshot.evalNow ?? Date.now();
    const closed15m = snapshot.closedRaw15m;
    const latest = snapshot.latestClosed15m;
    const alreadySkewConfirmed = Boolean(snapshot.candlesAlreadySkewConfirmed);
    const candleOpenTs = Number(latest.timestamp);
    const candleCloseTs = resolveShadowCandleCloseTs(latest);

    const base = this.getEffectiveState();
    const effectiveMeta = this.getEffectiveCommitMeta();
    const prevWmOpen = effectiveMeta.cycleCandleOpenTs;
    const prevWmClose = effectiveMeta.cycleCandleCloseTs;

    if (prevWmOpen !== null && candleOpenTs < prevWmOpen) {
      return {
        evaluatedCount: 0,
        recordedIds: [],
        skippedReason: 'OUT_OF_ORDER_CYCLE',
      };
    }

    if (prevWmOpen !== null && candleOpenTs === prevWmOpen) {
      if (
        (!this.dirtyPersist &&
          !this.hasUnreconciledWalRecovery &&
          this.recentTerminalObservations.length <= MAX_TERMINAL_ACTIVE_RECORDS) ||
        this.isWriteDisabled()
      ) {
        return {
          evaluatedCount: 0,
          recordedIds: [],
          skippedReason: 'DUPLICATE_CYCLE_CANDLE',
        };
      }
      const stagedActive = structuredClone(base.activeObservations);
      const stagedTerminal = structuredClone(base.recentTerminalObservations);
      this.persistStagedState(stagedActive, stagedTerminal, effectiveMeta, {
        preserveNonBinanceFlag: true,
        preservePendingOverflow: this.pendingOverflows.length > 0,
      });
      return { evaluatedCount: 0, recordedIds: [] };
    }

    // R1: Guard against cycles landing inside an irreversible multi-cycle merged overflow bucket.
    // Record previously unseen interior cycles exactly once and classify explicitly instead of
    // conflating with OUT_OF_ORDER_CYCLE or silently dropping accounting.
    const straddlesMergedOverflow = this.pendingOverflows.some(
      (b) =>
        (b.firstDroppedOpenTs < candleOpenTs && b.lastDroppedOpenTs >= candleOpenTs) ||
        (b.firstDroppedOpenTs === candleOpenTs && b.lastDroppedOpenTs > candleOpenTs)
    );
    if (straddlesMergedOverflow) {
      this.recordPendingOverflow(candleOpenTs);
      this.clearEvictedPendingCommit();
      return {
        evaluatedCount: 0,
        recordedIds: [],
        skippedReason: 'MERGED_OVERFLOW_RANGE',
      };
    }

    // 1. Validate Binance closed 15m candles (single authoritative skew gate)
    const binanceCandles = closed15m.filter((c, idx) => {
      const applySkew = !alreadySkewConfirmed && idx === closed15m.length - 1;
      return isConfirmedBinanceClosedCandle(c, applySkew, nowMs);
    });

    const stagedActive = structuredClone(base.activeObservations);
    const stagedTerminal = structuredClone(base.recentTerminalObservations);
    const stagedDedupKeys = new Set(base.dedupKeys);
    for (const k of base.archivedDedupKeys) stagedDedupKeys.add(k);
    const stagedLastByMarket: Record<TradePlanMarket, ShadowObservationRecord | null> = {
      SPOT: base.lastByMarket.SPOT ? structuredClone(base.lastByMarket.SPOT) : null,
      FUTURES: base.lastByMarket.FUTURES ? structuredClone(base.lastByMarket.FUTURES) : null,
    };

    // Detect explicit cycle gaps against the effective watermark (never fabricating observations)
    const stagedDataGaps = structuredClone(effectiveMeta.dataGaps);
    let stagedTotalGapEvents = effectiveMeta.totalGapEvents;
    let stagedTotalMissingCycles = effectiveMeta.totalMissingCycles;
    let stagedTotalOverflowDropped = effectiveMeta.totalOverflowDroppedCycles;
    let gapDetected = false;

    // R1: Consume only overflow buckets strictly inside the interval being committed; preserve later ones.
    const eligibleOverflows: ShadowPendingOverflow[] = [];
    const remainingOverflows: ShadowPendingOverflow[] = [];
    for (const bucket of this.pendingOverflows) {
      if (bucket.lastDroppedOpenTs < candleOpenTs) {
        if (prevWmOpen === null || bucket.firstDroppedOpenTs > prevWmOpen) {
          eligibleOverflows.push(bucket);
        }
      } else if (bucket.firstDroppedOpenTs > candleOpenTs) {
        remainingOverflows.push(ShadowObserverManager.cloneOverflowBucket(bucket));
      }
      // Exact single-cycle bucket (first === last === candleOpenTs) is now being committed itself.
    }
    const overflow: ShadowPendingOverflow | null =
      eligibleOverflows.length > 0
        ? {
            count: eligibleOverflows.reduce((sum, b) => sum + b.count, 0),
            firstDroppedOpenTs: eligibleOverflows.reduce(
              (min, b) => Math.min(min, b.firstDroppedOpenTs),
              Number.POSITIVE_INFINITY
            ),
            lastDroppedOpenTs: eligibleOverflows.reduce(
              (max, b) => Math.max(max, b.lastDroppedOpenTs),
              Number.NEGATIVE_INFINITY
            ),
          }
        : null;
    const overflowCount = overflow && overflow.count > 0 ? overflow.count : 0;

    // R2: Match provider interruption slots strictly against the interval being committed,
    // even during pending replays, preserving only future slots > candleOpenTs.
    const hasLegacyNonBinanceFlagOnly =
      this.pendingNonBinanceInterruption && this.pendingNonBinanceCandleOpenTs.length === 0;
    const inIntervalNonBinanceSlots = this.pendingNonBinanceCandleOpenTs.filter(
      (ts) => ts < candleOpenTs && (prevWmOpen === null || ts > prevWmOpen)
    );
    const futureNonBinanceSlots = this.pendingNonBinanceCandleOpenTs.filter(
      (ts) => ts > candleOpenTs
    );
    const nextPendingNonBinanceSlots = futureNonBinanceSlots;
    const nextPendingNonBinance =
      futureNonBinanceSlots.length > 0 ||
      (hasLegacyNonBinanceFlagOnly && Boolean(options?.isPendingReplay));

    const isOverflowEndpointsAndCountAligned = (anchorOpen: number): boolean => {
      if (!overflow || overflowCount <= 0) return false;
      if ((overflow.firstDroppedOpenTs - anchorOpen) % FIFTEEN_MIN_MS !== 0) return false;
      if ((overflow.lastDroppedOpenTs - anchorOpen) % FIFTEEN_MIN_MS !== 0) return false;
      const maxSlotsInSpan =
        Math.floor((overflow.lastDroppedOpenTs - overflow.firstDroppedOpenTs) / FIFTEEN_MIN_MS) + 1;
      return overflowCount <= maxSlotsInSpan;
    };
    const findInteriorNonAlignedSample = (anchorOpen: number): number | null => {
      if (!overflow) return null;
      for (const b of eligibleOverflows) {
        const candidates = [b.firstDroppedOpenTs, b.nonAlignedSampleOpenTs, b.lastDroppedOpenTs];
        for (const ts of candidates) {
          if (
            ts !== undefined &&
            ts > overflow.firstDroppedOpenTs &&
            ts < overflow.lastDroppedOpenTs &&
            (ts - anchorOpen) % FIFTEEN_MIN_MS !== 0
          ) {
            return ts;
          }
        }
      }
      return null;
    };
    const isOverflowGridAligned = (anchorOpen: number, requireStrictlyAfterAnchor: boolean): boolean => {
      if (!overflow || overflowCount <= 0) return false;
      if (requireStrictlyAfterAnchor ? overflow.firstDroppedOpenTs <= anchorOpen : overflow.firstDroppedOpenTs < anchorOpen) {
        return false;
      }
      if (overflow.lastDroppedOpenTs >= candleOpenTs) return false;
      if (!isOverflowEndpointsAndCountAligned(anchorOpen)) return false;
      return findInteriorNonAlignedSample(anchorOpen) === null;
    };

    let newGap: InternalShadowDataGapRecord | null = null;
    if (prevWmOpen !== null && prevWmClose !== null) {
      const deltaMs = candleOpenTs - prevWmOpen;
      if (deltaMs === FIFTEEN_MIN_MS) {
        if (overflowCount > 0 && overflow) {
          newGap = {
            id: `gap-${prevWmOpen}-${candleOpenTs}-pending_queue_overflow`,
            reason: 'PENDING_QUEUE_OVERFLOW',
            fromCandleOpenTs: prevWmOpen,
            fromCandleCloseTs: prevWmClose,
            toCandleOpenTs: candleOpenTs,
            firstMissingCandleOpenTs: overflow.firstDroppedOpenTs,
            missingCycleCount: overflowCount,
            nonAligned: true,
            deltaMs,
            detectedAt: new Date(nowMs).toISOString(),
            overflowDroppedCount: overflowCount,
            overflowFirstDroppedOpenTs: overflow.firstDroppedOpenTs,
            overflowLastDroppedOpenTs: overflow.lastDroppedOpenTs,
          };
        }
      } else if (deltaMs > FIFTEEN_MIN_MS && deltaMs % FIFTEEN_MIN_MS === 0) {
        const skippedCycles = Math.floor(deltaMs / FIFTEEN_MIN_MS) - 1;
        if (overflowCount > 0 && overflow) {
          const nonAligned = !isOverflowGridAligned(prevWmOpen, true);
          const interiorSample =
            nonAligned && isOverflowEndpointsAndCountAligned(prevWmOpen)
              ? findInteriorNonAlignedSample(prevWmOpen)
              : null;
          const firstMissing = nonAligned
            ? Math.min(prevWmOpen + FIFTEEN_MIN_MS, overflow.firstDroppedOpenTs)
            : prevWmOpen + FIFTEEN_MIN_MS;
          newGap = {
            id: `gap-${prevWmOpen}-${candleOpenTs}-pending_queue_overflow`,
            reason: 'PENDING_QUEUE_OVERFLOW',
            fromCandleOpenTs: prevWmOpen,
            fromCandleCloseTs: prevWmClose,
            toCandleOpenTs: candleOpenTs,
            firstMissingCandleOpenTs: firstMissing,
            missingCycleCount: Math.max(skippedCycles, overflowCount),
            nonAligned,
            deltaMs,
            detectedAt: new Date(nowMs).toISOString(),
            overflowDroppedCount: overflowCount,
            overflowFirstDroppedOpenTs: overflow.firstDroppedOpenTs,
            overflowLastDroppedOpenTs: overflow.lastDroppedOpenTs,
            ...(interiorSample !== null ? { overflowNonAlignedSampleOpenTs: interiorSample } : {}),
          };
        } else {
          const interruptedBuckets = new Set<number>();
          for (const ts of inIntervalNonBinanceSlots) {
            const bucket = Math.floor((ts - prevWmOpen) / FIFTEEN_MIN_MS);
            if (bucket >= 1 && bucket <= skippedCycles) {
              interruptedBuckets.add(bucket);
            }
          }
          const interruptedSlots = Math.min(skippedCycles, interruptedBuckets.size);
          if (interruptedSlots > 0) {
            const reason: ShadowDataGapReason =
              interruptedSlots >= skippedCycles
                ? 'NON_BINANCE_PROVIDER_INTERRUPTION'
                : 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION';
            newGap = {
              id: `gap-${prevWmOpen}-${candleOpenTs}-${reason.toLowerCase()}`,
              reason,
              fromCandleOpenTs: prevWmOpen,
              fromCandleCloseTs: prevWmClose,
              toCandleOpenTs: candleOpenTs,
              firstMissingCandleOpenTs: prevWmOpen + FIFTEEN_MIN_MS,
              missingCycleCount: skippedCycles,
              nonAligned: false,
              deltaMs,
              detectedAt: new Date(nowMs).toISOString(),
              providerInterruptedSlots: interruptedSlots,
            };
          } else if (hasLegacyNonBinanceFlagOnly && !options?.isPendingReplay) {
            const reason: ShadowDataGapReason =
              skippedCycles === 1
                ? 'NON_BINANCE_PROVIDER_INTERRUPTION'
                : 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION';
            newGap = {
              id: `gap-${prevWmOpen}-${candleOpenTs}-${reason.toLowerCase()}`,
              reason,
              fromCandleOpenTs: prevWmOpen,
              fromCandleCloseTs: prevWmClose,
              toCandleOpenTs: candleOpenTs,
              firstMissingCandleOpenTs: prevWmOpen + FIFTEEN_MIN_MS,
              missingCycleCount: skippedCycles,
              nonAligned: false,
              deltaMs,
              detectedAt: new Date(nowMs).toISOString(),
              ...(skippedCycles === 1 ? { providerInterruptedSlots: 1 } : {}),
            };
          } else {
            newGap = {
              id: `gap-${prevWmOpen}-${candleOpenTs}-cycle_skipped`,
              reason: 'CYCLE_SKIPPED',
              fromCandleOpenTs: prevWmOpen,
              fromCandleCloseTs: prevWmClose,
              toCandleOpenTs: candleOpenTs,
              firstMissingCandleOpenTs: prevWmOpen + FIFTEEN_MIN_MS,
              missingCycleCount: skippedCycles,
              nonAligned: false,
              deltaMs,
              detectedAt: new Date(nowMs).toISOString(),
            };
          }
        }
      } else {
        // Non-aligned forward timestamp (either 0 < deltaMs < 15m or > 15m with remainder)
        const estimatedSkipped = Math.max(0, Math.floor((deltaMs - 1) / FIFTEEN_MIN_MS));
        const missingCycleCount = Math.max(estimatedSkipped, overflowCount);
        const isOverflow = overflowCount > 0 && overflow !== null;
        const reason: ShadowDataGapReason = isOverflow
          ? 'PENDING_QUEUE_OVERFLOW'
          : 'NON_ALIGNED_CYCLE_TIMESTAMP';
        let firstMissing: number | null = null;
        if (isOverflow && overflow) {
          firstMissing =
            estimatedSkipped > 0 && prevWmOpen + FIFTEEN_MIN_MS < candleOpenTs
              ? Math.min(prevWmOpen + FIFTEEN_MIN_MS, overflow.firstDroppedOpenTs)
              : overflow.firstDroppedOpenTs;
        } else if (missingCycleCount > 0) {
          firstMissing = prevWmOpen + FIFTEEN_MIN_MS;
        }
        newGap = {
          id: `gap-${prevWmOpen}-${candleOpenTs}-${reason.toLowerCase()}`,
          reason,
          fromCandleOpenTs: prevWmOpen,
          fromCandleCloseTs: prevWmClose,
          toCandleOpenTs: candleOpenTs,
          firstMissingCandleOpenTs: firstMissing,
          missingCycleCount,
          nonAligned: true,
          deltaMs,
          detectedAt: new Date(nowMs).toISOString(),
          ...(isOverflow && overflow
            ? {
                overflowDroppedCount: overflowCount,
                overflowFirstDroppedOpenTs: overflow.firstDroppedOpenTs,
                overflowLastDroppedOpenTs: overflow.lastDroppedOpenTs,
              }
            : {}),
        };
      }
    } else if (overflowCount > 0 && overflow && candleOpenTs > overflow.firstDroppedOpenTs) {
      const deltaMs = candleOpenTs - overflow.firstDroppedOpenTs;
      const deltaAligned = deltaMs % FIFTEEN_MIN_MS === 0;
      const nonAligned = !deltaAligned || !isOverflowGridAligned(overflow.firstDroppedOpenTs, false);
      const interiorSample =
        nonAligned && deltaAligned && isOverflowEndpointsAndCountAligned(overflow.firstDroppedOpenTs)
          ? findInteriorNonAlignedSample(overflow.firstDroppedOpenTs)
          : null;
      const slotSpan = deltaAligned
        ? Math.floor(deltaMs / FIFTEEN_MIN_MS)
        : Math.ceil(deltaMs / FIFTEEN_MIN_MS);
      newGap = {
        id: `gap-${overflow.firstDroppedOpenTs}-${candleOpenTs}-pending_queue_overflow`,
        reason: 'PENDING_QUEUE_OVERFLOW',
        fromCandleOpenTs: overflow.firstDroppedOpenTs,
        fromCandleCloseTs: overflow.firstDroppedOpenTs + FIFTEEN_MIN_MS - 1,
        toCandleOpenTs: candleOpenTs,
        firstMissingCandleOpenTs: overflow.firstDroppedOpenTs,
        missingCycleCount: Math.max(overflowCount, slotSpan),
        nonAligned,
        deltaMs,
        detectedAt: new Date(nowMs).toISOString(),
        intervalLeftInclusive: true,
        overflowDroppedCount: overflowCount,
        overflowFirstDroppedOpenTs: overflow.firstDroppedOpenTs,
        overflowLastDroppedOpenTs: overflow.lastDroppedOpenTs,
        ...(interiorSample !== null ? { overflowNonAlignedSampleOpenTs: interiorSample } : {}),
      };
    }

    if (newGap) {
      gapDetected = true;
      stagedDataGaps.unshift(newGap);
      stagedDataGaps.sort((a, b) => b.toCandleOpenTs - a.toCandleOpenTs);
      if (stagedDataGaps.length > MAX_DATA_GAPS) {
        stagedDataGaps.length = MAX_DATA_GAPS;
      }
      stagedTotalGapEvents += 1;
      stagedTotalMissingCycles += newGap.missingCycleCount;
      stagedTotalOverflowDropped += overflowCount;
    }

    let evaluatedCount = 0;
    let mutated = gapDetected;

    if (binanceCandles.length > 0) {
      for (let i = 0; i < stagedActive.length; i++) {
        const prev = stagedActive[i];
        const next = evaluateObservationOnCandles(prev, binanceCandles, nowMs, {
          skipTrailingSkew: alreadySkewConfirmed,
        });
        if (
          next.evaluationProgress.candlesEvaluated !== prev.evaluationProgress.candlesEvaluated ||
          next.structuralOutcome.status !== prev.structuralOutcome.status ||
          next.managedOutcome.status !== prev.managedOutcome.status ||
          next.evaluationProgress.entryStatus !== prev.evaluationProgress.entryStatus
        ) {
          stagedActive[i] = next;
          evaluatedCount += 1;
          mutated = true;
        }
      }
    }

    // 2. Independently evaluate FUTURES and SPOT ZEC_RADAR plans (never gated by activeTrade or Gemini)
    const recordedIds: string[] = [];
    const plans: Array<TradePlan | null | undefined> = [
      snapshot.zecRadar?.futuresPlan,
      snapshot.zecRadar?.spotPlan,
    ];

    for (const plan of plans) {
      if (
        !plan ||
        typeof plan !== 'object' ||
        Array.isArray(plan) ||
        (plan.market !== 'FUTURES' && plan.market !== 'SPOT')
      ) {
        continue;
      }

      try {
        const blockingReasons = resolveBlockingReasonsForMarket(
          plan.market,
          plan,
          snapshot.zecRadar,
          snapshot.dataIntegrity,
          snapshot.hardFilter
        );
        const prevForMarket = stagedLastByMarket[plan.market];
        const transition = shouldRecordRadarObservation(
          plan,
          candleOpenTs,
          blockingReasons,
          prevForMarket,
          stagedDedupKeys,
          gapDetected ? { postGapRebaseline: true } : undefined
        );
        if (!transition) continue;

        const record = createShadowObservationRecord({
          plan,
          transitionReason: transition,
          signalCandle: latest,
          snapshot,
        });

        stagedDedupKeys.add(record.dedupKey);
        stagedLastByMarket[record.market] = record;
        if (isBothModelsTerminal(record)) {
          stagedTerminal.unshift(record);
        } else {
          stagedActive.push(record);
        }
        recordedIds.push(record.id);
        mutated = true;
      } catch (planErr) {
        const msg = planErr instanceof Error ? planErr.message : String(planErr);
        console.warn(
          `[ShadowObserver] Skipping malformed ${plan.market} plan at ${candleOpenTs}: ${msg}`
        );
      }
    }

    const watermarkAdvanced = prevWmOpen === null || candleOpenTs > prevWmOpen;
    const hasCappedEligibleOverflow = eligibleOverflows.some((b) => b.exactTrackingCapped);
    const nextExtraDegradedReasons = Array.from(
      new Set([
        ...(effectiveMeta.extraContinuityDegradedReasons ?? []),
        ...(hasCappedEligibleOverflow ? ['OVERFLOW_EXACT_TRACKING_CAPPED'] : []),
      ])
    );
    const nextMeta: ShadowCycleCommitMeta = {
      cycleCandleOpenTs: candleOpenTs,
      cycleCandleCloseTs: candleCloseTs,
      dataGaps: stagedDataGaps,
      totalGapEvents: stagedTotalGapEvents,
      totalMissingCycles: stagedTotalMissingCycles,
      totalOverflowDroppedCycles: stagedTotalOverflowDropped,
      ...(nextExtraDegradedReasons.length > 0
        ? { extraContinuityDegradedReasons: nextExtraDegradedReasons }
        : {}),
    };

    if (mutated || watermarkAdvanced || this.dirtyPersist || this.hasUnreconciledWalRecovery) {
      this.persistStagedState(stagedActive, stagedTerminal, nextMeta, {
        isPendingReplay: options?.isPendingReplay,
        nextPendingNonBinance,
        nextPendingNonBinanceSlots,
        nextPendingOverflows: remainingOverflows,
      });
    }

    return gapDetected ? { evaluatedCount, recordedIds, gapDetected: true } : { evaluatedCount, recordedIds };
  }

  public getAllObservations(): ShadowObservationRecord[] {
    return [...this.activeObservations, ...this.recentTerminalObservations].sort(
      (a, b) => b.candleOpenTs - a.candleOpenTs
    );
  }

  public getFilteredObservations(filters?: {
    market?: TradePlanMarket | 'ALL';
    population?: ShadowPopulation | 'ALL';
    state?: OpportunityState | 'ALL';
    limit?: number;
  }): ShadowObservationRecord[] {
    let items = this.getAllObservations();
    if (filters?.market && filters.market !== 'ALL') {
      items = items.filter((r) => r.market === filters.market);
    }
    if (filters?.population && filters.population !== 'ALL') {
      items = items.filter((r) => r.population === filters.population);
    }
    if (filters?.state && filters.state !== 'ALL') {
      items = items.filter((r) => r.opportunityStateAtCapture === filters.state);
    }
    const limit = Math.max(1, Math.min(500, filters?.limit ?? 100));
    return items.slice(0, limit).map((r) => structuredClone(r));
  }

  public getDataGaps(): ShadowDataGapRecord[] {
    return structuredClone(this.dataGaps);
  }

  public getContinuityMetadata(): ShadowContinuityMetadata {
    const hasPendingCappedOverflow = this.pendingOverflows.some((b) => b.exactTrackingCapped);
    const reasons = hasPendingCappedOverflow
      ? Array.from(new Set([...this.continuityDegradedReasons, 'OVERFLOW_EXACT_TRACKING_CAPPED']))
      : [...this.continuityDegradedReasons];
    return {
      watermarkInitialized: this.lastCommittedCycleCandleOpenTs !== null,
      legacyWatermarkBootstrap: this.legacyWatermarkBootstrap,
      lastCommittedCycleCandleOpenTs: this.lastCommittedCycleCandleOpenTs,
      lastCommittedCycleCandleCloseTs: this.lastCommittedCycleCandleCloseTs,
      totalGapEvents: this.totalGapEvents,
      totalMissingCycles: this.totalMissingCycles,
      totalOverflowDroppedCycles: this.totalOverflowDroppedCycles,
      retainedGapCount: this.dataGaps.length,
      maxRetainedGaps: MAX_DATA_GAPS,
      hasGaps: this.totalGapEvents > 0,
      lastGapAt: this.dataGaps.length > 0 ? this.dataGaps[0].detectedAt : null,
      recentGaps: structuredClone(this.dataGaps),
      continuityDegraded: this.continuityDegraded || hasPendingCappedOverflow,
      continuityDegradedReasons: reasons,
      pendingNonBinanceInterruption: this.pendingNonBinanceInterruption,
    };
  }

  public getPersistenceState(): ShadowPersistenceState {
    const readOnly = this.isWriteDisabled();
    const overflowDroppedCycles = this.getTotalPendingOverflowCount();
    const hasPendingCommit =
      this.pendingCommit !== null ||
      this.pendingCycles.length > 0 ||
      this.pendingOverflows.length > 0;

    let health: ShadowPersistenceHealth = 'HEALTHY';
    if (readOnly) {
      health = 'READ_ONLY';
    } else if (hasPendingCommit) {
      health = 'DEGRADED_PENDING_WRITE';
    } else if (this.postWalFailure) {
      health = 'DEGRADED_POST_WAL_FAILURE';
    } else if (
      this.hasUnsavedReadOnlyUpdates ||
      this.hasUnreconciledWalRecovery ||
      this.recentTerminalObservations.length > MAX_TERMINAL_ACTIVE_RECORDS
    ) {
      health = 'DEGRADED_PENDING_WRITE';
    }

    const pendingSummary: ShadowPendingCommitSummary | null = hasPendingCommit
      ? {
          pendingCycleCount: this.pendingCycles.length,
          oldestPendingCandleOpenTs:
            this.pendingCycles.length > 0 ? this.pendingCycles[0].candleOpenTs : null,
          newestPendingCandleOpenTs:
            this.pendingCycles.length > 0
              ? this.pendingCycles[this.pendingCycles.length - 1].candleOpenTs
              : null,
          stagedActiveCount: this.pendingCommit?.activeObservations.length ?? 0,
          stagedTerminalCount: this.pendingCommit?.recentTerminalObservations.length ?? 0,
          stagedProjectionCycleOpenTs: this.pendingCommit?.lastCycleCandleOpenTs ?? null,
          overflowDroppedCycles,
          lastFailureAt: this.lastFailureAt,
          lastFailureMessage: this.lastFailureMessage,
          consecutiveFailures: this.consecutiveFailures,
        }
      : null;

    const pendingWalCommit: ShadowPendingWalCommitSummary | null = this.pendingWalState
      ? {
          commitSeq: this.pendingWalState.commitSeq,
          cycleCandleOpenTs: this.pendingWalState.meta.cycleCandleOpenTs,
          cycleCandleCloseTs: this.pendingWalState.meta.cycleCandleCloseTs,
          activeCount: this.pendingWalState.activeObservations.length,
          terminalCount: this.pendingWalState.recentTerminalObservations.length,
          archivedTerminalCount: this.pendingWalState.archivedTerminalCount,
          gapCount: this.pendingWalState.meta.dataGaps.length,
        }
      : this.hasUnreconciledWalRecovery
        ? {
            commitSeq: this.commitSeq,
            cycleCandleOpenTs: this.lastCommittedCycleCandleOpenTs,
            cycleCandleCloseTs: this.lastCommittedCycleCandleCloseTs,
            activeCount: this.activeObservations.length,
            terminalCount: this.recentTerminalObservations.length,
            archivedTerminalCount: this.archivedTerminalCount,
            gapCount: this.dataGaps.length,
          }
        : null;

    const lastCommittedCycleIsDurable =
      this.lastCommittedCycleCandleOpenTs !== null &&
      !this.hasUnsavedReadOnlyUpdates &&
      !this.hasUnreconciledWalRecovery;

    return {
      health,
      readOnly,
      dirtyPersist: this.dirtyPersist,
      hasPendingCommit,
      pendingCycleCount: this.pendingCycles.length,
      maxPendingCycles: MAX_PENDING_CYCLES,
      pendingOverflowCount: overflowDroppedCycles,
      commitSeq: this.commitSeq,
      lastCommittedCycleCandleOpenTs: this.lastCommittedCycleCandleOpenTs,
      lastCommittedCycleCandleCloseTs: this.lastCommittedCycleCandleCloseTs,
      lastCommitAt: this.lastCommitAt,
      lastFailureAt: this.lastFailureAt,
      lastFailureMessage: this.lastFailureMessage,
      consecutiveFailures: this.consecutiveFailures,
      pendingCommit: pendingSummary,
      pendingWalCommit,
      hasUnsavedReadOnlyUpdates: this.hasUnsavedReadOnlyUpdates,
      lastCommittedCycleIsDurable,
    };
  }

  public getSummary(nowMs?: number): ShadowSummaryReport {
    return computeShadowSummary(this.getAllObservations(), {
      activeCount: this.activeObservations.length,
      terminalCount: this.recentTerminalObservations.length,
      archivedTerminalCount: this.archivedTerminalCount,
      retainedArchivedCount: this.retainedArchivedCount,
      recoveredArchivedInMemoryCount: this.recoveredArchiveIds.size,
      continuity: this.getContinuityMetadata(),
      persistenceState: this.getPersistenceState(),
      nowMs,
    });
  }

  public getStateSnapshotForTest() {
    const persistenceState = this.getPersistenceState();
    return {
      activeCount: this.activeObservations.length,
      terminalCount: this.recentTerminalObservations.length,
      archivedTerminalCount: this.archivedTerminalCount,
      retainedArchivedCount: this.retainedArchivedCount,
      recoveredArchivedInMemoryCount: this.recoveredArchiveIds.size,
      dedupKeys: Array.from(this.dedupKeys),
      activeObservations: structuredClone(this.activeObservations),
      recentTerminalObservations: structuredClone(this.recentTerminalObservations),
      commitSeq: this.commitSeq,
      dirtyPersist: this.dirtyPersist,
      lastCommittedCycleCandleOpenTs: this.lastCommittedCycleCandleOpenTs,
      lastCommittedCycleCandleCloseTs: this.lastCommittedCycleCandleCloseTs,
      pendingCycleCount: this.pendingCycles.length,
      pendingOverflowCount: this.getTotalPendingOverflowCount(),
      pendingCommit: this.pendingCommit
        ? {
            activeCount: this.pendingCommit.activeObservations.length,
            terminalCount: this.pendingCommit.recentTerminalObservations.length,
            activeObservations: structuredClone(this.pendingCommit.activeObservations),
            recentTerminalObservations: structuredClone(this.pendingCommit.recentTerminalObservations),
            lastCycleCandleOpenTs: this.pendingCommit.lastCycleCandleOpenTs,
            lastCycleCandleCloseTs: this.pendingCommit.lastCycleCandleCloseTs,
            overflowDroppedCycles: this.getTotalPendingOverflowCount(),
          }
        : null,
      pendingWalCommit: persistenceState.pendingWalCommit ?? null,
      dataGaps: structuredClone(this.dataGaps),
      totalGapEvents: this.totalGapEvents,
      totalMissingCycles: this.totalMissingCycles,
      totalOverflowDroppedCycles: this.totalOverflowDroppedCycles,
      continuityDegraded: this.continuityDegraded,
      continuityDegradedReasons: [...this.continuityDegradedReasons],
      pendingNonBinanceInterruption: this.pendingNonBinanceInterruption,
      hasUnsavedReadOnlyUpdates: this.hasUnsavedReadOnlyUpdates,
      lastCommittedCycleIsDurable: persistenceState.lastCommittedCycleIsDurable ?? false,
      persistenceState,
    };
  }
}

export const defaultShadowObserver = new ShadowObserverManager();
