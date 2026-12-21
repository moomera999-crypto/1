import type {
  ShadowObservationRecord,
  ShadowPopulation,
  ShadowPopulationGapWindow,
  ShadowQualityAmbiguityStats,
  ShadowQualityExcursionStats,
  ShadowQualityExpiredMarkToMarket,
  ShadowQualityMarketSlice,
  ShadowQualityModel,
  ShadowQualityModelMetrics,
  ShadowQualityNumericSummary,
  ShadowQualityReport,
  ShadowQualityStratificationBucket,
  ShadowQualityStratificationSet,
  ShadowQualityWarnings,
  ShadowSampleSufficiencyStatus,
  ShadowSummaryReport,
  TradePlanMarket,
} from '../src/types/trading.ts';

export const SHADOW_QUALITY_SCHEMA_VERSION = 1 as const;
export const SUFFICIENCY_INSUFFICIENT_BELOW = 30;
export const SUFFICIENCY_LIMITED_DESCRIPTIVE_BELOW = 100;
export const BLOCKING_SIGNATURE_BUCKET_CAP = 20;
export const BLOCKING_SIGNATURE_OTHER_KEY = '__OTHER__';

export const SHADOW_QUALITY_DISCLAIMER =
  'Descriptive evaluation only over the retained in-memory observation window using conservative 15m OHLC simulation. Not predictive, not causal, and not a strategy validation or recommendation.';

export const SHADOW_SUFFICIENCY_NOTE =
  'Provisional descriptive thresholds only; not statistical significance, predictive confidence, profitability, or strategy validation.';

export type ShadowQualitySummaryMetadata = Pick<
  ShadowSummaryReport,
  | 'generatedAt'
  | 'includesRecoveredArchivedInKpis'
  | 'archiveRetentionScope'
  | 'continuity'
  | 'persistenceState'
  | 'populationGapWindows'
>;

function isFiniteNum(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function roundFinite(value: number, decimals: number): number | null {
  if (!Number.isFinite(value)) return null;
  const factor = 10 ** decimals;
  const rounded = Math.round((value + Number.EPSILON) * factor) / factor;
  if (!Number.isFinite(rounded)) return null;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function safeDivide(numerator: number, denominator: number, decimals: number): number | null {
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || denominator <= 0) {
    return null;
  }
  return roundFinite(numerator / denominator, decimals);
}

function percentileSorted(sorted: number[], p: number): number | null {
  const n = sorted.length;
  if (n === 0) return null;
  if (n === 1) return sorted[0];
  const rank = p * (n - 1);
  const lo = Math.floor(rank);
  const hi = Math.ceil(rank);
  const frac = rank - lo;
  const val = sorted[lo] + (sorted[hi] - sorted[lo]) * frac;
  return Number.isFinite(val) ? val : null;
}

function summarizeNumbers(values: readonly number[], decimals: number): ShadowQualityNumericSummary {
  const finiteValues = values.filter(isFiniteNum);
  if (finiteValues.length === 0) {
    return { count: 0, mean: null, median: null, p90: null, min: null, max: null };
  }
  const sorted = [...finiteValues].sort((a, b) => a - b);
  let sum = 0;
  for (const v of sorted) sum += v;
  const median = percentileSorted(sorted, 0.5);
  const p90 = percentileSorted(sorted, 0.9);
  return {
    count: sorted.length,
    mean: safeDivide(sum, sorted.length, decimals),
    median: median === null ? null : roundFinite(median, decimals),
    p90: p90 === null ? null : roundFinite(p90, decimals),
    min: roundFinite(sorted[0], decimals),
    max: roundFinite(sorted[sorted.length - 1], decimals),
  };
}

function classifySampleSufficiency(decidedCount: number): ShadowSampleSufficiencyStatus {
  if (decidedCount < SUFFICIENCY_INSUFFICIENT_BELOW) return 'INSUFFICIENT';
  if (decidedCount < SUFFICIENCY_LIMITED_DESCRIPTIVE_BELOW) return 'LIMITED_DESCRIPTIVE';
  return 'DESCRIPTIVE_ONLY';
}

function isFilledEntry(record: ShadowObservationRecord): boolean {
  const status = record.evaluationProgress.entryStatus;
  return status === 'FILLED' || status === 'ENTRY_FILLED_THEN_STOPPED_OUT';
}

function isActionable(record: ShadowObservationRecord): boolean {
  return record.direction !== 'NO_TRADE';
}

function isRecordIncomplete(record: ShadowObservationRecord): boolean {
  return (
    record.evaluationProgress.entryStatus === 'INCOMPLETE_DATA' ||
    record.structuralOutcome.status === 'INCOMPLETE_DATA' ||
    record.managedOutcome.status === 'INCOMPLETE_DATA'
  );
}

interface ModelOutcomeClassification {
  status: string;
  isWin: boolean;
  isTrailingWin: boolean;
  isLoss: boolean;
  isBreakeven: boolean;
  isExpiredUnfilled: boolean;
  isExpiredInProgress: boolean;
  isInvalidatedBeforeFill: boolean;
  isIncompleteData: boolean;
  isNoTradeSkipped: boolean;
  isUnresolved: boolean;
  isClosedFilled: boolean;
  realizedR: number | null;
  netRealizedR: number | null;
  markToMarketRAtHorizon: number | null;
  durationMinutesToClose: number | null;
  mfeR: number | null;
  maeR: number | null;
}

function classifyModelOutcome(
  record: ShadowObservationRecord,
  model: ShadowQualityModel
): ModelOutcomeClassification {
  if (model === 'STRUCTURAL') {
    const o = record.structuralOutcome;
    const status = o.status;
    const isWin = status === 'CLOSED_TP3';
    const isLoss = status === 'STOPPED_OUT';
    const isClosedFilled = isWin || isLoss;
    const isUnresolved = status === 'PENDING_ENTRY' || status === 'ACTIVE';
    return {
      status,
      isWin,
      isTrailingWin: false,
      isLoss,
      isBreakeven: false,
      isExpiredUnfilled: status === 'EXPIRED_UNFILLED',
      isExpiredInProgress: status === 'EXPIRED_IN_PROGRESS',
      isInvalidatedBeforeFill: status === 'INVALIDATED_BEFORE_FILL',
      isIncompleteData: status === 'INCOMPLETE_DATA',
      isNoTradeSkipped: status === 'NO_TRADE_SKIPPED',
      isUnresolved,
      isClosedFilled,
      realizedR: isFiniteNum(o.realizedR) ? o.realizedR : null,
      netRealizedR: isFiniteNum(o.netRealizedR) ? o.netRealizedR : null,
      markToMarketRAtHorizon: isFiniteNum(o.markToMarketRAtHorizon) ? o.markToMarketRAtHorizon : null,
      durationMinutesToClose: isFiniteNum(o.durationMinutesToClose) ? o.durationMinutesToClose : null,
      mfeR: isFiniteNum(o.mfeR) ? o.mfeR : null,
      maeR: isFiniteNum(o.maeR) ? o.maeR : null,
    };
  }

  const o = record.managedOutcome;
  const status = o.status;
  const isWin = status === 'CLOSED_TP2' || status === 'CLOSED_TP3';
  const isTrailingWin = status === 'TRAILING_STOP_WIN';
  const isLoss = status === 'STOPPED_OUT';
  const isBreakeven = status === 'BREAKEVEN_EXIT';
  const isClosedFilled = isWin || isTrailingWin || isLoss || isBreakeven;
  const isUnresolved = status === 'PENDING_ENTRY' || status === 'ACTIVE' || status === 'TP1_HIT';
  return {
    status,
    isWin,
    isTrailingWin,
    isLoss,
    isBreakeven,
    isExpiredUnfilled: status === 'EXPIRED_UNFILLED',
    isExpiredInProgress: status === 'EXPIRED_IN_PROGRESS',
    isInvalidatedBeforeFill: status === 'INVALIDATED_BEFORE_FILL',
    isIncompleteData: status === 'INCOMPLETE_DATA',
    isNoTradeSkipped: status === 'NO_TRADE_SKIPPED',
    isUnresolved,
    isClosedFilled,
    realizedR: isFiniteNum(o.realizedR) ? o.realizedR : null,
    netRealizedR: isFiniteNum(o.netRealizedR) ? o.netRealizedR : null,
    markToMarketRAtHorizon: isFiniteNum(o.markToMarketRAtHorizon) ? o.markToMarketRAtHorizon : null,
    durationMinutesToClose: isFiniteNum(o.durationMinutesToClose) ? o.durationMinutesToClose : null,
    mfeR: isFiniteNum(o.mfeR) ? o.mfeR : null,
    maeR: isFiniteNum(o.maeR) ? o.maeR : null,
  };
}

function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function sortRecordKeys(counts: Map<string, number>): Record<string, number> {
  const sorted = Array.from(counts.entries()).sort((a, b) => compareLex(a[0], b[0]));
  const result: Record<string, number> = {};
  for (const [k, v] of sorted) {
    result[k] = v;
  }
  return result;
}

interface BucketAccumulator {
  totalObservations: number;
  actionableCount: number;
  filledCount: number;
  closedFilledCount: number;
  wins: number;
  trailingWins: number;
  losses: number;
  breakevens: number;
  realizedEligibleCount: number;
  rawRealizedSum: number;
  netRealizedSum: number;
}

function emptyBucketAccumulator(): BucketAccumulator {
  return {
    totalObservations: 0,
    actionableCount: 0,
    filledCount: 0,
    closedFilledCount: 0,
    wins: 0,
    trailingWins: 0,
    losses: 0,
    breakevens: 0,
    realizedEligibleCount: 0,
    rawRealizedSum: 0,
    netRealizedSum: 0,
  };
}

function addToBucket(
  acc: BucketAccumulator,
  record: ShadowObservationRecord,
  outcome: ModelOutcomeClassification
): void {
  acc.totalObservations += 1;
  if (isActionable(record)) acc.actionableCount += 1;
  if (isFilledEntry(record)) acc.filledCount += 1;
  if (outcome.isClosedFilled) acc.closedFilledCount += 1;
  if (outcome.isWin) acc.wins += 1;
  if (outcome.isTrailingWin) acc.trailingWins += 1;
  if (outcome.isLoss) acc.losses += 1;
  if (outcome.isBreakeven) acc.breakevens += 1;
  if (outcome.isClosedFilled && outcome.realizedR !== null && outcome.netRealizedR !== null) {
    acc.realizedEligibleCount += 1;
    acc.rawRealizedSum += outcome.realizedR;
    acc.netRealizedSum += outcome.netRealizedR;
  }
}

function finalizeBucket(key: string, acc: BucketAccumulator): ShadowQualityStratificationBucket {
  const positive = acc.wins + acc.trailingWins;
  const decidedCount = positive + acc.losses;
  return {
    key,
    totalObservations: acc.totalObservations,
    actionableCount: acc.actionableCount,
    filledCount: acc.filledCount,
    closedFilledCount: acc.closedFilledCount,
    wins: acc.wins,
    trailingWins: acc.trailingWins,
    losses: acc.losses,
    breakevens: acc.breakevens,
    decidedCount,
    decidedWinRatePct: safeDivide(positive * 100, decidedCount, 1),
    realizedEligibleCount: acc.realizedEligibleCount,
    meanNetRealizedR: safeDivide(acc.netRealizedSum, acc.realizedEligibleCount, 4),
    meanRawRealizedR: safeDivide(acc.rawRealizedSum, acc.realizedEligibleCount, 4),
    sampleSufficiency: classifySampleSufficiency(decidedCount),
  };
}

function buildStratification(
  items: ReadonlyArray<{ record: ShadowObservationRecord; outcome: ModelOutcomeClassification }>,
  keyFn: (record: ShadowObservationRecord) => string,
  cap?: number
): ShadowQualityStratificationSet {
  const map = new Map<string, BucketAccumulator>();
  for (const item of items) {
    const key = keyFn(item.record);
    let acc = map.get(key);
    if (!acc) {
      acc = emptyBucketAccumulator();
      map.set(key, acc);
    }
    addToBucket(acc, item.record, item.outcome);
  }

  const orderedEntries = Array.from(map.entries()).sort((a, b) => {
    if (b[1].totalObservations !== a[1].totalObservations) {
      return b[1].totalObservations - a[1].totalObservations;
    }
    return compareLex(a[0], b[0]);
  });

  const totalDistinctKeys = orderedEntries.length;
  if (cap !== undefined && orderedEntries.length > cap) {
    const head = orderedEntries.slice(0, cap).map(([k, acc]) => finalizeBucket(k, acc));
    const tailAcc = emptyBucketAccumulator();
    for (const [, acc] of orderedEntries.slice(cap)) {
      tailAcc.totalObservations += acc.totalObservations;
      tailAcc.actionableCount += acc.actionableCount;
      tailAcc.filledCount += acc.filledCount;
      tailAcc.closedFilledCount += acc.closedFilledCount;
      tailAcc.wins += acc.wins;
      tailAcc.trailingWins += acc.trailingWins;
      tailAcc.losses += acc.losses;
      tailAcc.breakevens += acc.breakevens;
      tailAcc.realizedEligibleCount += acc.realizedEligibleCount;
      tailAcc.rawRealizedSum += acc.rawRealizedSum;
      tailAcc.netRealizedSum += acc.netRealizedSum;
    }
    head.push(finalizeBucket(BLOCKING_SIGNATURE_OTHER_KEY, tailAcc));
    return {
      buckets: head,
      totalDistinctKeys,
      truncatedBucketCount: orderedEntries.length - cap,
    };
  }

  return {
    buckets: orderedEntries.map(([k, acc]) => finalizeBucket(k, acc)),
    totalDistinctKeys,
    truncatedBucketCount: 0,
  };
}

function computeModelMetrics(
  records: ReadonlyArray<ShadowObservationRecord>,
  model: ShadowQualityModel
): ShadowQualityModelMetrics {
  const classified = records.map((record) => ({
    record,
    outcome: classifyModelOutcome(record, model),
  }));

  let actionableCount = 0;
  let noTradeSkippedCount = 0;
  let incompleteDataCount = 0;
  let expiredUnfilledCount = 0;
  let expiredInProgressCount = 0;
  let invalidatedBeforeFillCount = 0;
  let filledCount = 0;
  let zoneTouchedOnlyCount = 0;
  let unresolvedCount = 0;
  let closedFilledCount = 0;
  let wins = 0;
  let trailingWins = 0;
  let losses = 0;
  let breakevens = 0;

  let realizedEligibleCount = 0;
  let missingRealizedDataCount = 0;
  let rawRealizedRTotal = 0;
  let netRealizedRTotal = 0;
  let grossPositiveRawR = 0;
  let grossNegativeAbsRawR = 0;
  let grossPositiveNetR = 0;
  let grossNegativeAbsNetR = 0;
  let frictionDragSum = 0;

  const plannedFrictions: number[] = [];
  const durations: number[] = [];
  const mfeValues: number[] = [];
  const maeValues: number[] = [];
  let recordsWithPerModelMfe = 0;
  let recordsWithPerModelMae = 0;
  let recordsMissingPerModelMfe = 0;
  let recordsMissingPerModelMae = 0;
  let recordsWithLegacyEnvelopeOnly = 0;

  const expiredMtmValues: number[] = [];

  let recordsWithAmbiguity = 0;
  let totalAmbiguityEvents = 0;
  const ambiguityCodeCounts = new Map<string, number>();
  const incompleteReasonMap = new Map<string, number>();

  for (const { record, outcome } of classified) {
    const actionable = isActionable(record);
    if (actionable) {
      actionableCount += 1;
      if (isFiniteNum(record.frozenPlan.frictionInR)) {
        plannedFrictions.push(record.frozenPlan.frictionInR);
      }
    }

    const filled = isFilledEntry(record);
    if (filled) filledCount += 1;
    else if (record.evaluationProgress.entryStatus === 'ZONE_TOUCHED_ONLY') {
      zoneTouchedOnlyCount += 1;
    }

    if (outcome.isNoTradeSkipped) noTradeSkippedCount += 1;
    if (outcome.isIncompleteData) {
      incompleteDataCount += 1;
      const reason = record.evaluationProgress.incompleteReason ?? 'NONE';
      incompleteReasonMap.set(reason, (incompleteReasonMap.get(reason) ?? 0) + 1);
    }
    if (outcome.isExpiredUnfilled) expiredUnfilledCount += 1;
    if (outcome.isExpiredInProgress) {
      expiredInProgressCount += 1;
      if (outcome.markToMarketRAtHorizon !== null) {
        expiredMtmValues.push(outcome.markToMarketRAtHorizon);
      }
    }
    if (outcome.isInvalidatedBeforeFill) invalidatedBeforeFillCount += 1;
    if (outcome.isUnresolved) unresolvedCount += 1;
    if (outcome.isWin) wins += 1;
    if (outcome.isTrailingWin) trailingWins += 1;
    if (outcome.isLoss) losses += 1;
    if (outcome.isBreakeven) breakevens += 1;

    if (outcome.isClosedFilled) {
      closedFilledCount += 1;
      if (outcome.realizedR !== null && outcome.netRealizedR !== null) {
        realizedEligibleCount += 1;
        rawRealizedRTotal += outcome.realizedR;
        netRealizedRTotal += outcome.netRealizedR;
        frictionDragSum += outcome.realizedR - outcome.netRealizedR;

        if (outcome.realizedR > 0) grossPositiveRawR += outcome.realizedR;
        else if (outcome.realizedR < 0) grossNegativeAbsRawR += Math.abs(outcome.realizedR);

        if (outcome.netRealizedR > 0) grossPositiveNetR += outcome.netRealizedR;
        else if (outcome.netRealizedR < 0) grossNegativeAbsNetR += Math.abs(outcome.netRealizedR);
      } else {
        missingRealizedDataCount += 1;
      }

      if (outcome.durationMinutesToClose !== null) {
        durations.push(outcome.durationMinutesToClose);
      }
    }

    if (outcome.mfeR !== null) {
      recordsWithPerModelMfe += 1;
      mfeValues.push(outcome.mfeR);
    } else {
      recordsMissingPerModelMfe += 1;
    }

    if (outcome.maeR !== null) {
      recordsWithPerModelMae += 1;
      maeValues.push(outcome.maeR);
    } else {
      recordsMissingPerModelMae += 1;
    }

    const hasLegacyEnvelope =
      isFiniteNum(record.evaluationProgress.mfeR) || isFiniteNum(record.evaluationProgress.maeR);
    if (outcome.mfeR === null && outcome.maeR === null && hasLegacyEnvelope) {
      recordsWithLegacyEnvelopeOnly += 1;
    }

    const relevantAmbiguities = record.evaluationProgress.ambiguities.filter(
      (a) => a.model === 'ENTRY' || a.model === model
    );
    if (filled && relevantAmbiguities.length > 0) {
      recordsWithAmbiguity += 1;
    }
    if (relevantAmbiguities.length > 0) {
      totalAmbiguityEvents += relevantAmbiguities.length;
      for (const amb of relevantAmbiguities) {
        ambiguityCodeCounts.set(amb.code, (ambiguityCodeCounts.get(amb.code) ?? 0) + 1);
      }
    }
  }

  const positive = wins + trailingWins;
  const decidedCount = positive + losses;
  const totalObservations = records.length;
  const sampleSufficiency = classifySampleSufficiency(decidedCount);

  let plannedFrictionSum = 0;
  for (const f of plannedFrictions) plannedFrictionSum += f;

  const excursions: ShadowQualityExcursionStats = {
    mfeR: summarizeNumbers(mfeValues, 4),
    maeR: summarizeNumbers(maeValues, 4),
    recordsWithPerModelMfe,
    recordsWithPerModelMae,
    recordsMissingPerModelMfe,
    recordsMissingPerModelMae,
    recordsWithLegacyEnvelopeOnly,
  };

  const expiredMtmSorted = [...expiredMtmValues].sort((a, b) => a - b);
  let expiredMtmSum = 0;
  for (const v of expiredMtmSorted) expiredMtmSum += v;
  const expiredMtmMedian = percentileSorted(expiredMtmSorted, 0.5);
  const expiredMarkToMarket: ShadowQualityExpiredMarkToMarket = {
    expiredInProgressCount,
    recordsWithMarkToMarketR: expiredMtmSorted.length,
    meanMarkToMarketR: safeDivide(expiredMtmSum, expiredMtmSorted.length, 4),
    medianMarkToMarketR: expiredMtmMedian === null ? null : roundFinite(expiredMtmMedian, 4),
  };

  const ambiguities: ShadowQualityAmbiguityStats = {
    filledRecordCount: filledCount,
    recordsWithAmbiguity,
    ambiguityIncidenceRate: safeDivide(recordsWithAmbiguity, filledCount, 4),
    totalAmbiguityEvents,
    byCode: sortRecordKeys(ambiguityCodeCounts),
  };

  return {
    model,
    totalObservations,
    actionableCount,
    noTradeSkippedCount,
    incompleteDataCount,
    expiredUnfilledCount,
    expiredInProgressCount,
    invalidatedBeforeFillCount,
    filledCount,
    zoneTouchedOnlyCount,
    unresolvedCount,
    closedFilledCount,
    wins,
    trailingWins,
    losses,
    breakevens,
    decidedCount,
    decidedWinRatePct: safeDivide(positive * 100, decidedCount, 1),
    breakevenRatePct: safeDivide(breakevens * 100, closedFilledCount, 1),
    sampleSufficiency,
    interpretationNote: SHADOW_SUFFICIENCY_NOTE,

    actionableShare: safeDivide(actionableCount, totalObservations, 4),
    noTradeRate: safeDivide(noTradeSkippedCount, totalObservations, 4),
    incompleteDataRate: safeDivide(incompleteDataCount, totalObservations, 4),
    unfilledExpiryInvalidationRate: safeDivide(
      expiredUnfilledCount + invalidatedBeforeFillCount,
      actionableCount,
      4
    ),
    fillRateActionable: safeDivide(filledCount, actionableCount, 4),
    zoneTouchConversionRate: safeDivide(filledCount, filledCount + zoneTouchedOnlyCount, 4),

    realizedEligibleCount,
    missingRealizedDataCount,
    rawRealizedRTotal: realizedEligibleCount > 0 ? roundFinite(rawRealizedRTotal, 4) : null,
    netRealizedRTotal: realizedEligibleCount > 0 ? roundFinite(netRealizedRTotal, 4) : null,
    meanRawRealizedR: safeDivide(rawRealizedRTotal, realizedEligibleCount, 4),
    meanNetRealizedR: safeDivide(netRealizedRTotal, realizedEligibleCount, 4),
    grossPositiveRawR: realizedEligibleCount > 0 ? roundFinite(grossPositiveRawR, 4) : null,
    grossNegativeAbsRawR: realizedEligibleCount > 0 ? roundFinite(grossNegativeAbsRawR, 4) : null,
    grossPositiveNetR: realizedEligibleCount > 0 ? roundFinite(grossPositiveNetR, 4) : null,
    grossNegativeAbsNetR: realizedEligibleCount > 0 ? roundFinite(grossNegativeAbsNetR, 4) : null,
    profitFactorRaw:
      realizedEligibleCount > 0 ? safeDivide(grossPositiveRawR, grossNegativeAbsRawR, 4) : null,
    profitFactorNet:
      realizedEligibleCount > 0 ? safeDivide(grossPositiveNetR, grossNegativeAbsNetR, 4) : null,
    meanFrictionDragR: safeDivide(frictionDragSum, realizedEligibleCount, 4),
    meanPlannedFrictionInR: safeDivide(plannedFrictionSum, plannedFrictions.length, 4),

    durationMinutesToClose: summarizeNumbers(durations, 2),
    excursions,
    expiredMarkToMarket,
    ambiguities,
    incompleteReasonCounts: sortRecordKeys(incompleteReasonMap),

    stratifications: {
      regime: buildStratification(classified, (r) => r.frozenContext.regime),
      direction: buildStratification(classified, (r) => r.direction),
      opportunityStateAtCapture: buildStratification(classified, (r) => r.opportunityStateAtCapture),
      activeScenarioId: buildStratification(classified, (r) => r.frozenContext.activeScenarioId),
      transitionReason: buildStratification(classified, (r) => r.transitionReason),
      hadActiveLiveTradeAtCapture: buildStratification(classified, (r) =>
        String(r.hadActiveLiveTradeAtCapture)
      ),
      blockingSignature: buildStratification(
        classified,
        (r) => r.blockingSignature || 'NONE',
        BLOCKING_SIGNATURE_BUCKET_CAP
      ),
    },
  };
}

function buildWarnings(
  records: ReadonlyArray<ShadowObservationRecord>,
  summaryMeta: ShadowQualitySummaryMetadata,
  gapWindow?: ShadowPopulationGapWindow,
  isGlobal = false
): ShadowQualityWarnings {
  const archiveRecordsExcludedFromKpis = Math.max(
    0,
    summaryMeta.archiveRetentionScope?.archiveRecordsExcludedFromKpis ?? 0
  );
  const incompleteRecordCount = records.filter(isRecordIncomplete).length;
  const persistence = summaryMeta.persistenceState;
  const continuity = summaryMeta.continuity;
  const reasons = Array.from(new Set(continuity?.continuityDegradedReasons ?? [])).sort(compareLex);

  const globalGapWindows = summaryMeta.populationGapWindows
    ? Object.values(summaryMeta.populationGapWindows)
    : [];
  const hasGapsInWindow = isGlobal
    ? Boolean(continuity?.hasGaps) || globalGapWindows.some((w) => w.hasGapsInWindow)
    : Boolean(gapWindow?.hasGapsInWindow);
  const retentionTruncated = isGlobal
    ? globalGapWindows.some((w) => Boolean(w.retentionTruncated))
    : Boolean(gapWindow?.retentionTruncated);
  const hasUnresolvedPendingInWindow = isGlobal
    ? globalGapWindows.some((w) => w.hasUnresolvedPendingCycles)
    : Boolean(gapWindow?.hasUnresolvedPendingCycles);

  const hasPendingCommit = Boolean(
    persistence?.hasPendingCommit ||
      Boolean(persistence?.pendingWalCommit) ||
      persistence?.health === 'DEGRADED_POST_WAL_FAILURE' ||
      persistence?.hasUnsavedReadOnlyUpdates ||
      hasUnresolvedPendingInWindow
  );

  return {
    hasArchiveExcluded: archiveRecordsExcludedFromKpis > 0,
    archiveRecordsExcludedFromKpis,
    hasGapsInWindow,
    retentionTruncated,
    continuityDegraded: Boolean(continuity?.continuityDegraded),
    continuityDegradedReasons: reasons,
    hasPerRecordIncompleteData: incompleteRecordCount > 0,
    incompleteRecordCount,
    hasPendingCommit,
  };
}

function buildMarketSlice(
  allRecords: ReadonlyArray<ShadowObservationRecord>,
  population: ShadowPopulation,
  market: TradePlanMarket,
  summaryMeta: ShadowQualitySummaryMetadata,
  gapWindow?: ShadowPopulationGapWindow
): ShadowQualityMarketSlice {
  const sliceRecords = allRecords.filter(
    (r) => r.population === population && r.market === market
  );
  return {
    population,
    market,
    totalObservations: sliceRecords.length,
    warnings: buildWarnings(sliceRecords, summaryMeta, gapWindow, false),
    structural: computeModelMetrics(sliceRecords, 'STRUCTURAL'),
    managed: computeModelMetrics(sliceRecords, 'MANAGED'),
  };
}

export function evaluateShadowQuality(
  records: ReadonlyArray<ShadowObservationRecord>,
  summaryMeta: ShadowQualitySummaryMetadata
): ShadowQualityReport {
  const popGaps = summaryMeta.populationGapWindows;
  return {
    schemaVersion: SHADOW_QUALITY_SCHEMA_VERSION,
    generatedAt: summaryMeta.generatedAt,
    evaluationMode: '15M_BINANCE_OHLC_CONSERVATIVE',
    managedParityLabel: 'CONSERVATIVE_15M_OHLC_APPROXIMATION',
    summaryScope: 'RETAINED_IN_MEMORY_WINDOW_ONLY',
    includesArchivedInKpis: false,
    includesRecoveredArchivedInKpis: Boolean(summaryMeta.includesRecoveredArchivedInKpis),
    analyticsKind: 'DESCRIPTIVE_ONLY',
    disclaimer: SHADOW_QUALITY_DISCLAIMER,
    sufficiencyThresholds: {
      insufficientBelow: SUFFICIENCY_INSUFFICIENT_BELOW,
      limitedDescriptiveBelow: SUFFICIENCY_LIMITED_DESCRIPTIVE_BELOW,
      note: SHADOW_SUFFICIENCY_NOTE,
    },
    blockingSignatureBucketCap: BLOCKING_SIGNATURE_BUCKET_CAP,
    globalWarnings: buildWarnings(records, summaryMeta, undefined, true),
    slices: {
      confirmedEligible: {
        futures: buildMarketSlice(
          records,
          'CONFIRMED_ELIGIBLE',
          'FUTURES',
          summaryMeta,
          popGaps?.confirmedEligible
        ),
        spot: buildMarketSlice(
          records,
          'CONFIRMED_ELIGIBLE',
          'SPOT',
          summaryMeta,
          popGaps?.confirmedEligible
        ),
      },
      counterfactual: {
        futures: buildMarketSlice(
          records,
          'COUNTERFACTUAL',
          'FUTURES',
          summaryMeta,
          popGaps?.counterfactual
        ),
        spot: buildMarketSlice(
          records,
          'COUNTERFACTUAL',
          'SPOT',
          summaryMeta,
          popGaps?.counterfactual
        ),
      },
      diagnosticLifecycle: {
        futures: buildMarketSlice(
          records,
          'DIAGNOSTIC_LIFECYCLE',
          'FUTURES',
          summaryMeta,
          popGaps?.diagnosticLifecycle
        ),
        spot: buildMarketSlice(
          records,
          'DIAGNOSTIC_LIFECYCLE',
          'SPOT',
          summaryMeta,
          popGaps?.diagnosticLifecycle
        ),
      },
    },
  };
}
