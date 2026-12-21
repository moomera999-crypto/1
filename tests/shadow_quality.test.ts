/// <reference types="node" />
import test, { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-quality-'));
process.env.ZECPULSE_DISABLE_AUTOSTART = '1';
process.env.ZECPULSE_DISABLE_JOURNAL_WRITE = '1';
process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
process.env.ZECPULSE_SHADOW_STORE_PATH = path.join(tmpDir, 'shadow_observations.json');
process.env.ZECPULSE_SHADOW_ARCHIVE_PATH = path.join(tmpDir, 'shadow_archive.jsonl');

import {
  resetLifecycleStateForTest,
  shutdown,
  startServer,
  trackOperation,
} from '../server.ts';
import {
  BLOCKING_SIGNATURE_BUCKET_CAP,
  BLOCKING_SIGNATURE_OTHER_KEY,
  SHADOW_QUALITY_DISCLAIMER,
  SHADOW_SUFFICIENCY_NOTE,
  SUFFICIENCY_INSUFFICIENT_BELOW,
  SUFFICIENCY_LIMITED_DESCRIPTIVE_BELOW,
  evaluateShadowQuality,
  type ShadowQualitySummaryMetadata,
} from '../server/shadowQualityEvaluator.ts';
import type {
  ShadowObservationRecord,
  ShadowPopulationGapWindow,
  ShadowQualityModelMetrics,
  ShadowQualityReport,
} from '../src/types/trading.ts';

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  resetLifecycleStateForTest();
});

afterEach(() => {
  resetLifecycleStateForTest();
});

const BASE_OPEN_TS = 1_795_651_200_000;
const FIFTEEN_MIN_MS = 900_000;

function makeGapWindow(overrides?: Partial<ShadowPopulationGapWindow>): ShadowPopulationGapWindow {
  return {
    totalGapEventsInWindow: 0,
    totalMissingCyclesInWindow: 0,
    earliestObservationCandleOpenTs: null,
    latestObservationCandleOpenTs: null,
    latestEvaluationCandleOpenTs: null,
    hasGapsInWindow: false,
    hasUnresolvedPendingCycles: false,
    retentionTruncated: false,
    globalGapCountOutsideRetention: 0,
    ...overrides,
  };
}

function makeMeta(
  overrides?: Partial<ShadowQualitySummaryMetadata>
): ShadowQualitySummaryMetadata {
  return {
    generatedAt: '2026-12-18T17:00:00.000Z',
    includesRecoveredArchivedInKpis: false,
    archiveRetentionScope: {
      maxLines: 5000,
      maxBytes: 5 * 1024 * 1024,
      rotationStrategy: 'ATOMIC_TAIL_TRIM',
      archiveRecordsExcludedFromKpis: 0,
    },
    continuity: {
      watermarkInitialized: true,
      legacyWatermarkBootstrap: false,
      lastCommittedCycleCandleOpenTs: BASE_OPEN_TS,
      lastCommittedCycleCandleCloseTs: BASE_OPEN_TS + FIFTEEN_MIN_MS - 1,
      totalGapEvents: 0,
      totalMissingCycles: 0,
      totalOverflowDroppedCycles: 0,
      retainedGapCount: 0,
      maxRetainedGaps: 200,
      hasGaps: false,
      lastGapAt: null,
      recentGaps: [],
      continuityDegraded: false,
      continuityDegradedReasons: [],
      pendingNonBinanceInterruption: false,
    },
    persistenceState: {
      health: 'HEALTHY',
      readOnly: false,
      dirtyPersist: false,
      hasPendingCommit: false,
      pendingCycleCount: 0,
      maxPendingCycles: 16,
      pendingOverflowCount: 0,
      commitSeq: 1,
      lastCommittedCycleCandleOpenTs: BASE_OPEN_TS,
      lastCommittedCycleCandleCloseTs: BASE_OPEN_TS + FIFTEEN_MIN_MS - 1,
      lastCommitAt: '2026-12-18T17:00:00.000Z',
      lastFailureAt: null,
      lastFailureMessage: null,
      consecutiveFailures: 0,
      pendingCommit: null,
    },
    populationGapWindows: {
      confirmedEligible: makeGapWindow(),
      counterfactual: makeGapWindow(),
      diagnosticLifecycle: makeGapWindow(),
    },
    ...overrides,
  };
}

function makeRecord(
  idx: number,
  overrides?: {
    market?: ShadowObservationRecord['market'];
    direction?: ShadowObservationRecord['direction'];
    state?: ShadowObservationRecord['opportunityStateAtCapture'];
    population?: ShadowObservationRecord['population'];
    transitionReason?: ShadowObservationRecord['transitionReason'];
    blockingSignature?: string;
    hadActiveLiveTradeAtCapture?: boolean;
    regime?: ShadowObservationRecord['frozenContext']['regime'];
    activeScenarioId?: ShadowObservationRecord['frozenContext']['activeScenarioId'];
    frictionInR?: number;
    evaluationProgress?: Partial<ShadowObservationRecord['evaluationProgress']>;
    structuralOutcome?: Partial<ShadowObservationRecord['structuralOutcome']>;
    managedOutcome?: Partial<ShadowObservationRecord['managedOutcome']>;
  }
): ShadowObservationRecord {
  const openTs = BASE_OPEN_TS + idx * FIFTEEN_MIN_MS;
  const closeTs = openTs + FIFTEEN_MIN_MS - 1;
  const market = overrides?.market ?? 'FUTURES';
  const direction = overrides?.direction ?? 'LONG';
  const state = overrides?.state ?? 'CONFIRMED';
  const population = overrides?.population ?? 'CONFIRMED_ELIGIBLE';

  return {
    schemaVersion: 1,
    id: `shadow-q-${idx}-${market.toLowerCase()}`,
    dedupKey: `dedup-q-${idx}-${market.toLowerCase()}`,
    sourceKind: 'ZEC_RADAR',
    transitionReason: overrides?.transitionReason ?? 'INITIAL',
    symbol: 'ZECUSDT',
    timeframe: '15m',
    candleOpenTs: openTs,
    candleCloseTs: closeTs,
    candleIsoTime: new Date(openTs).toISOString(),
    recordedAt: new Date(closeTs).toISOString(),
    candleProvider: 'BINANCE',
    hadActiveLiveTradeAtCapture: overrides?.hadActiveLiveTradeAtCapture ?? false,
    market,
    direction,
    opportunityStateAtCapture: state,
    population,
    blockingReasonsAtCapture: [],
    blockingSignature: overrides?.blockingSignature ?? 'NONE',
    frozenContext: {
      spotPriceAtCapture: 50,
      regime: overrides?.regime ?? 'ACCUMULATION',
      regimeConfidence: 70,
      positioningState: 'NEW_LONGS',
      liquiditySupportState: 'SUPPORTED',
      executionEligibilityState: 'ELIGIBLE',
      activeScenarioId: overrides?.activeScenarioId ?? 'LONG_BUILDUP',
      fourAxesScores: { directional: 80, positioning: 75, liquidity: 70, execution: 85 },
      hardFilterPassed: true,
      hardFilterBlockedReason: null,
      dataIntegritySummary: { overallStatus: 'AVAILABLE', spotReady: true, futuresReady: true },
      availability: {
        oiObserved: true,
        spotCvdObserved: true,
        futuresCvdObserved: true,
        fundingObserved: true,
        whalesObserved: true,
        depthObserved: true,
        relObserved: true,
      },
    },
    frozenPlan: {
      entryLow: 49,
      entryHigh: 50,
      entryOptimal: 49.5,
      stopLoss: 48,
      invalidationLevel: 47.5,
      tp1: 52,
      tp2: 54,
      tp3: 56,
      riskDist: 1.5,
      stopDistPct: 3,
      rawRrTp1: 1.67,
      rawRrTp2: 3,
      rawRrTp3: 4.33,
      netRrTp1: 1.55,
      netRrTp2: 2.88,
      estimatedFeePct: 0.1,
      fundingCostPct: 0.02,
      slippageBufferPct: 0.05,
      estimatedFrictionPct: 0.17,
      frictionInR: overrides?.frictionInR ?? 0.1,
      entryExpiresAtTs: closeTs + 4 * 3_600_000,
      maxHorizonCloseTs: closeTs + 48 * 3_600_000,
    },
    evaluationProgress: {
      evaluationMode: '15M_BINANCE_OHLC_CONSERVATIVE',
      lastEvaluatedCandleOpenTs: openTs,
      lastEvaluatedCandleCloseTs: closeTs,
      candlesEvaluated: 1,
      entryStatus: 'FILLED',
      entryZoneTouchedAtTs: openTs,
      entryZoneTouchCandleOpenTs: openTs,
      entryFilledAtTs: openTs,
      entryFillCandleOpenTs: openTs,
      entryFillPrice: 49.5,
      mfePrice: null,
      maePrice: null,
      mfeR: null,
      maeR: null,
      ambiguities: [],
      incompleteReason: null,
      ...overrides?.evaluationProgress,
    },
    structuralOutcome: {
      status: 'CLOSED_TP3',
      partialExitsModeled: false,
      tp1Reached: true,
      tp1ReachedAtTs: closeTs,
      tp1PlanR: 1.67,
      tp2Reached: true,
      tp2ReachedAtTs: closeTs,
      tp2PlanR: 3,
      tp3Reached: true,
      tp3ReachedAtTs: closeTs,
      tp3PlanR: 4.33,
      highestMilestone: 'TP3',
      closedAtTs: closeTs,
      exitPrice: 56,
      realizedR: 3,
      netRealizedR: 2.9,
      markToMarketRAtHorizon: null,
      durationMinutesToClose: 60,
      mfePrice: 56.5,
      maePrice: 49,
      mfeR: 3.2,
      maeR: -0.3,
      ...overrides?.structuralOutcome,
    },
    managedOutcome: {
      status: 'CLOSED_TP3',
      outcomeModelParity: 'CONSERVATIVE_15M_OHLC_APPROXIMATION',
      partialExitsModeled: false,
      effectiveStopLoss: 49.5,
      trailingStage: 'PROFIT_LOCK_0_5R',
      tp1HitAtTs: closeTs,
      trailingLockedAtTs: closeTs,
      closedAtTs: closeTs,
      exitPrice: 56,
      realizedR: 3,
      netRealizedR: 2.9,
      markToMarketRAtHorizon: null,
      durationMinutesToClose: 60,
      mfePrice: 56.5,
      maePrice: 49,
      mfeR: 3.2,
      maeR: -0.3,
      ...overrides?.managedOutcome,
    },
  };
}

function assertNoNonFiniteNumbers(value: unknown, trail = 'root'): void {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `Non-finite number at ${trail}: ${String(value)}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => assertNoNonFiniteNumbers(v, `${trail}[${i}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      assertNoNonFiniteNumbers(v, `${trail}.${k}`);
    }
  }
}

function allModelMetrics(report: ShadowQualityReport): ShadowQualityModelMetrics[] {
  return [
    report.slices.confirmedEligible.futures.structural,
    report.slices.confirmedEligible.futures.managed,
    report.slices.confirmedEligible.spot.structural,
    report.slices.confirmedEligible.spot.managed,
    report.slices.counterfactual.futures.structural,
    report.slices.counterfactual.futures.managed,
    report.slices.counterfactual.spot.structural,
    report.slices.counterfactual.spot.managed,
    report.slices.diagnosticLifecycle.futures.structural,
    report.slices.diagnosticLifecycle.futures.managed,
    report.slices.diagnosticLifecycle.spot.structural,
    report.slices.diagnosticLifecycle.spot.managed,
  ];
}

test('Q1: empty dataset returns null for undefined ratios/means, INSUFFICIENT, and zero NaN/Infinity', () => {
  const report = evaluateShadowQuality([], makeMeta());
  assertNoNonFiniteNumbers(report);
  assert.equal(report.analyticsKind, 'DESCRIPTIVE_ONLY');
  assert.equal(report.disclaimer, SHADOW_QUALITY_DISCLAIMER);
  assert.equal(report.sufficiencyThresholds.insufficientBelow, SUFFICIENCY_INSUFFICIENT_BELOW);
  assert.equal(
    report.sufficiencyThresholds.limitedDescriptiveBelow,
    SUFFICIENCY_LIMITED_DESCRIPTIVE_BELOW
  );
  assert.equal(report.sufficiencyThresholds.note, SHADOW_SUFFICIENCY_NOTE);
  assert.equal(report.blockingSignatureBucketCap, BLOCKING_SIGNATURE_BUCKET_CAP);

  for (const m of allModelMetrics(report)) {
    assert.equal(m.totalObservations, 0);
    assert.equal(m.decidedCount, 0);
    assert.equal(m.decidedWinRatePct, null);
    assert.equal(m.breakevenRatePct, null);
    assert.equal(m.sampleSufficiency, 'INSUFFICIENT');
    assert.equal(m.interpretationNote, SHADOW_SUFFICIENCY_NOTE);
    assert.equal(m.actionableShare, null);
    assert.equal(m.noTradeRate, null);
    assert.equal(m.incompleteDataRate, null);
    assert.equal(m.unfilledExpiryInvalidationRate, null);
    assert.equal(m.fillRateActionable, null);
    assert.equal(m.zoneTouchConversionRate, null);
    assert.equal(m.rawRealizedRTotal, null);
    assert.equal(m.netRealizedRTotal, null);
    assert.equal(m.meanRawRealizedR, null);
    assert.equal(m.meanNetRealizedR, null);
    assert.equal(m.profitFactorRaw, null);
    assert.equal(m.profitFactorNet, null);
    assert.equal(m.meanFrictionDragR, null);
    assert.equal(m.meanPlannedFrictionInR, null);
    assert.equal(m.durationMinutesToClose.mean, null);
    assert.equal(m.excursions.mfeR.mean, null);
    assert.equal(m.excursions.maeR.mean, null);
    assert.equal(m.expiredMarkToMarket.meanMarkToMarketR, null);
    assert.equal(m.ambiguities.ambiguityIncidenceRate, null);
    assert.deepEqual(m.incompleteReasonCounts, {});
    assert.deepEqual(m.stratifications.regime.buckets, []);
  }
});

test('Q2: live-like insufficient dataset preserves per-record incomplete warning when global continuity has zero gaps', () => {
  const records: ShadowObservationRecord[] = [
    makeRecord(1, {
      population: 'COUNTERFACTUAL',
      market: 'FUTURES',
      direction: 'SHORT',
      state: 'BLOCKED',
      evaluationProgress: { entryStatus: 'UNTOUCHED', candlesEvaluated: 0 },
      structuralOutcome: { status: 'PENDING_ENTRY', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
      managedOutcome: { status: 'PENDING_ENTRY', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
    }),
    makeRecord(2, {
      population: 'COUNTERFACTUAL',
      market: 'SPOT',
      direction: 'NO_TRADE',
      state: 'BLOCKED',
      evaluationProgress: { entryStatus: 'NO_TRADE_SKIPPED', candlesEvaluated: 0 },
      structuralOutcome: { status: 'NO_TRADE_SKIPPED', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
      managedOutcome: { status: 'NO_TRADE_SKIPPED', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
    }),
    makeRecord(3, {
      population: 'CONFIRMED_ELIGIBLE',
      market: 'FUTURES',
      direction: 'LONG',
      state: 'CONFIRMED',
      evaluationProgress: {
        entryStatus: 'INCOMPLETE_DATA',
        candlesEvaluated: 0,
        incompleteReason: 'MISSING_15M_CANDLE_GAP',
      },
      structuralOutcome: { status: 'INCOMPLETE_DATA', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
      managedOutcome: { status: 'INCOMPLETE_DATA', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
    }),
    makeRecord(4, {
      population: 'COUNTERFACTUAL',
      market: 'SPOT',
      direction: 'NO_TRADE',
      state: 'WATCH',
      evaluationProgress: { entryStatus: 'NO_TRADE_SKIPPED', candlesEvaluated: 0 },
      structuralOutcome: { status: 'NO_TRADE_SKIPPED', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
      managedOutcome: { status: 'NO_TRADE_SKIPPED', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
    }),
    makeRecord(5, {
      population: 'COUNTERFACTUAL',
      market: 'FUTURES',
      direction: 'NO_TRADE',
      state: 'WATCH',
      evaluationProgress: { entryStatus: 'NO_TRADE_SKIPPED', candlesEvaluated: 0 },
      structuralOutcome: { status: 'NO_TRADE_SKIPPED', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
      managedOutcome: { status: 'NO_TRADE_SKIPPED', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
    }),
  ];

  const report = evaluateShadowQuality(records, makeMeta());
  assertNoNonFiniteNumbers(report);
  assert.equal(report.globalWarnings.hasGapsInWindow, false);
  assert.equal(report.globalWarnings.continuityDegraded, false);
  assert.equal(report.globalWarnings.hasPerRecordIncompleteData, true);
  assert.equal(report.globalWarnings.incompleteRecordCount, 1);

  const ceFut = report.slices.confirmedEligible.futures;
  assert.equal(ceFut.warnings.hasPerRecordIncompleteData, true);
  assert.equal(ceFut.warnings.incompleteRecordCount, 1);
  assert.deepEqual(ceFut.structural.incompleteReasonCounts, { MISSING_15M_CANDLE_GAP: 1 });
  assert.deepEqual(ceFut.managed.incompleteReasonCounts, { MISSING_15M_CANDLE_GAP: 1 });
  assert.equal(ceFut.structural.decidedCount, 0);
  assert.equal(ceFut.structural.decidedWinRatePct, null);
  assert.equal(ceFut.structural.sampleSufficiency, 'INSUFFICIENT');

  const cfSpot = report.slices.counterfactual.spot;
  assert.equal(cfSpot.totalObservations, 2);
  assert.equal(cfSpot.structural.noTradeSkippedCount, 2);
  assert.equal(cfSpot.structural.actionableCount, 0);
  assert.equal(cfSpot.structural.fillRateActionable, null);
  assert.equal(cfSpot.warnings.hasPerRecordIncompleteData, false);
});

test('Q3: population, market, and model slices remain strictly isolated', () => {
  const records: ShadowObservationRecord[] = [
    makeRecord(1, { population: 'CONFIRMED_ELIGIBLE', market: 'FUTURES', structuralOutcome: { status: 'CLOSED_TP3', realizedR: 4, netRealizedR: 3.9 }, managedOutcome: { status: 'STOPPED_OUT', realizedR: -1, netRealizedR: -1.1 } }),
    makeRecord(2, { population: 'CONFIRMED_ELIGIBLE', market: 'SPOT', structuralOutcome: { status: 'STOPPED_OUT', realizedR: -1, netRealizedR: -1.05 }, managedOutcome: { status: 'CLOSED_TP2', realizedR: 2, netRealizedR: 1.95 } }),
    makeRecord(3, { population: 'COUNTERFACTUAL', market: 'FUTURES', structuralOutcome: { status: 'CLOSED_TP3', realizedR: 5, netRealizedR: 4.8 }, managedOutcome: { status: 'TRAILING_STOP_WIN', realizedR: 1.2, netRealizedR: 1.0 } }),
    makeRecord(4, { population: 'COUNTERFACTUAL', market: 'SPOT', structuralOutcome: { status: 'STOPPED_OUT', realizedR: -1, netRealizedR: -1.1 }, managedOutcome: { status: 'BREAKEVEN_EXIT', realizedR: 0, netRealizedR: -0.1 } }),
    makeRecord(5, { population: 'DIAGNOSTIC_LIFECYCLE', market: 'FUTURES', state: 'EXPIRED', structuralOutcome: { status: 'EXPIRED_UNFILLED', realizedR: null, netRealizedR: null }, managedOutcome: { status: 'EXPIRED_UNFILLED', realizedR: null, netRealizedR: null }, evaluationProgress: { entryStatus: 'EXPIRED_UNFILLED' } }),
    makeRecord(6, { population: 'DIAGNOSTIC_LIFECYCLE', market: 'SPOT', state: 'INVALIDATED', structuralOutcome: { status: 'INVALIDATED_BEFORE_FILL', realizedR: null, netRealizedR: null }, managedOutcome: { status: 'INVALIDATED_BEFORE_FILL', realizedR: null, netRealizedR: null }, evaluationProgress: { entryStatus: 'INVALIDATED_BEFORE_FILL' } }),
  ];

  const r = evaluateShadowQuality(records, makeMeta());
  assert.equal(r.slices.confirmedEligible.futures.totalObservations, 1);
  assert.equal(r.slices.confirmedEligible.spot.totalObservations, 1);
  assert.equal(r.slices.counterfactual.futures.totalObservations, 1);
  assert.equal(r.slices.counterfactual.spot.totalObservations, 1);
  assert.equal(r.slices.diagnosticLifecycle.futures.totalObservations, 1);
  assert.equal(r.slices.diagnosticLifecycle.spot.totalObservations, 1);

  assert.equal(r.slices.confirmedEligible.futures.structural.wins, 1);
  assert.equal(r.slices.confirmedEligible.futures.structural.losses, 0);
  assert.equal(r.slices.confirmedEligible.futures.managed.wins, 0);
  assert.equal(r.slices.confirmedEligible.futures.managed.losses, 1);

  assert.equal(r.slices.confirmedEligible.spot.structural.losses, 1);
  assert.equal(r.slices.confirmedEligible.spot.managed.wins, 1);
  assert.equal(r.slices.confirmedEligible.spot.managed.losses, 0);

  assert.equal(r.slices.counterfactual.futures.managed.trailingWins, 1);
  assert.equal(r.slices.counterfactual.futures.managed.wins, 0);
  assert.equal(r.slices.counterfactual.futures.managed.decidedWinRatePct, 100);

  assert.equal(r.slices.counterfactual.spot.managed.breakevens, 1);
  assert.equal(r.slices.counterfactual.spot.managed.decidedCount, 0);
  assert.equal(r.slices.counterfactual.spot.managed.decidedWinRatePct, null);
  assert.equal(r.slices.counterfactual.spot.managed.closedFilledCount, 1);
  assert.equal(r.slices.counterfactual.spot.managed.netRealizedRTotal, -0.1);
});

test('Q4: exact hand-calculated metrics, breakeven handling, profit factor edge cases, durations, and expired MTM separation', () => {
  const records: ShadowObservationRecord[] = [
    // Closed TP3 (win)
    makeRecord(1, {
      frictionInR: 0.1,
      structuralOutcome: { status: 'CLOSED_TP3', realizedR: 3.0, netRealizedR: 2.9, durationMinutesToClose: 30 },
      managedOutcome: { status: 'CLOSED_TP2', realizedR: 2.0, netRealizedR: 1.8, durationMinutesToClose: 30 },
    }),
    // Trailing stop win (managed) vs stopped out (structural)
    makeRecord(2, {
      frictionInR: 0.2,
      structuralOutcome: { status: 'STOPPED_OUT', realizedR: -1.0, netRealizedR: -1.2, durationMinutesToClose: 60 },
      managedOutcome: { status: 'TRAILING_STOP_WIN', realizedR: 1.0, netRealizedR: 0.8, durationMinutesToClose: 45 },
    }),
    // Breakeven exit (managed) vs stopped out (structural)
    makeRecord(3, {
      frictionInR: 0.1,
      structuralOutcome: { status: 'STOPPED_OUT', realizedR: -1.0, netRealizedR: -1.1, durationMinutesToClose: 90 },
      managedOutcome: { status: 'BREAKEVEN_EXIT', realizedR: 0.0, netRealizedR: -0.1, durationMinutesToClose: 75 },
    }),
    // Managed loss with missing netRealizedR -> excluded from realized-R aggregate (never replaced by 0)
    makeRecord(4, {
      frictionInR: 0.2,
      structuralOutcome: { status: 'CLOSED_TP3', realizedR: 2.0, netRealizedR: 1.9, durationMinutesToClose: 120 },
      managedOutcome: { status: 'STOPPED_OUT', realizedR: -1.0, netRealizedR: null, durationMinutesToClose: 120 },
    }),
    // Zone touched only, expired unfilled
    makeRecord(5, {
      frictionInR: 0.1,
      evaluationProgress: { entryStatus: 'ZONE_TOUCHED_ONLY' },
      structuralOutcome: { status: 'EXPIRED_UNFILLED', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
      managedOutcome: { status: 'EXPIRED_UNFILLED', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
    }),
    // Expired in progress -> markToMarketRAtHorizon kept strictly separate from realized outcomes
    makeRecord(6, {
      frictionInR: 0.1,
      evaluationProgress: { entryStatus: 'FILLED' },
      structuralOutcome: { status: 'EXPIRED_IN_PROGRESS', realizedR: null, netRealizedR: null, markToMarketRAtHorizon: 0.4, durationMinutesToClose: null },
      managedOutcome: { status: 'EXPIRED_IN_PROGRESS', realizedR: null, netRealizedR: null, markToMarketRAtHorizon: -0.2, durationMinutesToClose: null },
    }),
    // NO_TRADE skipped
    makeRecord(7, {
      direction: 'NO_TRADE',
      frictionInR: 9.9, // ignored because not actionable
      evaluationProgress: { entryStatus: 'NO_TRADE_SKIPPED' },
      structuralOutcome: { status: 'NO_TRADE_SKIPPED', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
      managedOutcome: { status: 'NO_TRADE_SKIPPED', realizedR: null, netRealizedR: null, durationMinutesToClose: null },
    }),
  ];

  const report = evaluateShadowQuality(records, makeMeta());
  assertNoNonFiniteNumbers(report);

  const s = report.slices.confirmedEligible.futures.structural;
  assert.equal(s.totalObservations, 7);
  assert.equal(s.actionableCount, 6);
  assert.equal(s.filledCount, 5); // records 1,2,3,4,6
  assert.equal(s.zoneTouchedOnlyCount, 1); // record 5
  assert.equal(s.closedFilledCount, 4); // records 1,2,3,4
  assert.equal(s.wins, 2);
  assert.equal(s.losses, 2);
  assert.equal(s.breakevens, 0);
  assert.equal(s.decidedCount, 4);
  assert.equal(s.decidedWinRatePct, 50);
  assert.equal(s.fillRateActionable, 0.8333); // 5/6
  assert.equal(s.zoneTouchConversionRate, 0.8333); // 5/(5+1)
  assert.equal(s.unfilledExpiryInvalidationRate, 0.1667); // 1/6
  assert.equal(s.actionableShare, 0.8571); // 6/7
  assert.equal(s.noTradeRate, 0.1429); // 1/7
  assert.equal(s.realizedEligibleCount, 4);
  assert.equal(s.missingRealizedDataCount, 0);
  assert.equal(s.rawRealizedRTotal, 3); // 3 - 1 - 1 + 2
  assert.equal(s.netRealizedRTotal, 2.5); // 2.9 - 1.2 - 1.1 + 1.9
  assert.equal(s.meanRawRealizedR, 0.75);
  assert.equal(s.meanNetRealizedR, 0.625);
  assert.equal(s.grossPositiveRawR, 5);
  assert.equal(s.grossNegativeAbsRawR, 2);
  assert.equal(s.profitFactorRaw, 2.5);
  assert.equal(s.grossPositiveNetR, 4.8);
  assert.equal(s.grossNegativeAbsNetR, 2.3);
  assert.equal(s.profitFactorNet, 2.087); // 4.8 / 2.3 = 2.086956...
  assert.equal(s.meanFrictionDragR, 0.125); // (0.1+0.2+0.1+0.1)/4
  assert.equal(s.meanPlannedFrictionInR, 0.1333); // (0.1+0.2+0.1+0.2+0.1+0.1)/6
  assert.deepEqual(s.durationMinutesToClose, {
    count: 4,
    mean: 75,
    median: 75,
    p90: 111, // 90 + 0.7 * (120 - 90)
    min: 30,
    max: 120,
  });
  assert.deepEqual(s.expiredMarkToMarket, {
    expiredInProgressCount: 1,
    recordsWithMarkToMarketR: 1,
    meanMarkToMarketR: 0.4,
    medianMarkToMarketR: 0.4,
  });

  const m = report.slices.confirmedEligible.futures.managed;
  assert.equal(m.wins, 1); // CLOSED_TP2
  assert.equal(m.trailingWins, 1); // TRAILING_STOP_WIN
  assert.equal(m.losses, 1); // record 4 STOPPED_OUT
  assert.equal(m.breakevens, 1); // record 3 BREAKEVEN_EXIT
  assert.equal(m.decidedCount, 3); // wins + trailingWins + losses (excludes BREAKEVEN_EXIT)
  assert.equal(m.decidedWinRatePct, 66.7); // (1+1)/3 * 100
  assert.equal(m.closedFilledCount, 4); // 3 decided + 1 breakeven
  assert.equal(m.breakevenRatePct, 25); // 1/4 * 100
  assert.equal(m.realizedEligibleCount, 3); // records 1,2,3 (record 4 missing netRealizedR)
  assert.equal(m.missingRealizedDataCount, 1);
  assert.equal(m.rawRealizedRTotal, 3); // 2 + 1 + 0
  assert.equal(m.netRealizedRTotal, 2.5); // 1.8 + 0.8 - 0.1
  assert.equal(m.meanRawRealizedR, 1);
  assert.equal(m.meanNetRealizedR, 0.8333);
  assert.equal(m.profitFactorRaw, null); // zero gross negative raw R -> null, never Infinity
  assert.equal(m.profitFactorNet, 26); // 2.6 / 0.1
  assert.equal(m.meanFrictionDragR, 0.1667); // (0.2 + 0.2 + 0.1) / 3
  assert.deepEqual(m.expiredMarkToMarket, {
    expiredInProgressCount: 1,
    recordsWithMarkToMarketR: 1,
    meanMarkToMarketR: -0.2,
    medianMarkToMarketR: -0.2,
  });

  // All-loss slice -> profitFactor === 0 (genuine zero, not null)
  const allLossReport = evaluateShadowQuality(
    [makeRecord(1, { structuralOutcome: { status: 'STOPPED_OUT', realizedR: -1, netRealizedR: -1.1 } })],
    makeMeta()
  );
  assert.equal(allLossReport.slices.confirmedEligible.futures.structural.profitFactorRaw, 0);
  assert.equal(allLossReport.slices.confirmedEligible.futures.structural.profitFactorNet, 0);
});

test('Q5: distinguishes per-model zero MFE/MAE from missing and tracks legacy-envelope-only separately', () => {
  const records: ShadowObservationRecord[] = [
    // Explicit zero per-model MFE/MAE
    makeRecord(1, {
      structuralOutcome: { mfeR: 0, maeR: 0 },
      managedOutcome: { mfeR: 0, maeR: 0 },
    }),
    // Missing per-model, legacy envelope present -> must NOT contaminate per-model summaries
    makeRecord(2, {
      evaluationProgress: { mfeR: 5, maeR: -2 },
      structuralOutcome: { mfeR: undefined, maeR: null },
      managedOutcome: { mfeR: null, maeR: undefined },
    }),
    // Finite per-model value
    makeRecord(3, {
      structuralOutcome: { mfeR: 2, maeR: -1 },
      managedOutcome: { mfeR: 1, maeR: -0.5 },
    }),
  ];

  const report = evaluateShadowQuality(records, makeMeta());
  const se = report.slices.confirmedEligible.futures.structural.excursions;
  assert.equal(se.recordsWithPerModelMfe, 2);
  assert.equal(se.recordsMissingPerModelMfe, 1);
  assert.equal(se.recordsWithPerModelMae, 2);
  assert.equal(se.recordsMissingPerModelMae, 1);
  assert.equal(se.recordsWithLegacyEnvelopeOnly, 1);
  assert.equal(se.mfeR.mean, 1); // (0 + 2) / 2 (legacy 5 excluded)
  assert.equal(se.maeR.mean, -0.5); // (0 + -1) / 2 (legacy -2 excluded)
});

test('Q6: ambiguity counts isolate ENTRY+model events and avoid cross-model leakage', () => {
  const records: ShadowObservationRecord[] = [
    makeRecord(1, {
      evaluationProgress: {
        entryStatus: 'FILLED',
        ambiguities: [
          { candleOpenTs: BASE_OPEN_TS, candleCloseTs: BASE_OPEN_TS + 1, code: 'ENTRY_AND_SL_SAME_CANDLE', model: 'ENTRY', resolution: 'stop' },
          { candleOpenTs: BASE_OPEN_TS, candleCloseTs: BASE_OPEN_TS + 1, code: 'SL_AND_TP_SAME_CANDLE', model: 'STRUCTURAL', resolution: 'sl' },
          { candleOpenTs: BASE_OPEN_TS, candleCloseTs: BASE_OPEN_TS + 1, code: 'TP1_AND_BE_SAME_CANDLE', model: 'MANAGED', resolution: 'be' },
        ],
      },
    }),
    makeRecord(2, {
      evaluationProgress: { entryStatus: 'FILLED', ambiguities: [] },
    }),
  ];

  const r = evaluateShadowQuality(records, makeMeta());
  const sa = r.slices.confirmedEligible.futures.structural.ambiguities;
  const ma = r.slices.confirmedEligible.futures.managed.ambiguities;
  assert.equal(sa.filledRecordCount, 2);
  assert.equal(sa.recordsWithAmbiguity, 1);
  assert.equal(sa.ambiguityIncidenceRate, 0.5);
  assert.equal(sa.totalAmbiguityEvents, 2);
  assert.deepEqual(sa.byCode, { ENTRY_AND_SL_SAME_CANDLE: 1, SL_AND_TP_SAME_CANDLE: 1 });

  assert.equal(ma.totalAmbiguityEvents, 2);
  assert.deepEqual(ma.byCode, { ENTRY_AND_SL_SAME_CANDLE: 1, TP1_AND_BE_SAME_CANDLE: 1 });
});

test('Q7: sample sufficiency boundaries 29 / 30 / 99 / 100 and warning propagation', () => {
  const mkN = (n: number) => Array.from({ length: n }, (_, i) => makeRecord(i));
  assert.equal(evaluateShadowQuality(mkN(29), makeMeta()).slices.confirmedEligible.futures.structural.sampleSufficiency, 'INSUFFICIENT');
  assert.equal(evaluateShadowQuality(mkN(30), makeMeta()).slices.confirmedEligible.futures.structural.sampleSufficiency, 'LIMITED_DESCRIPTIVE');
  assert.equal(evaluateShadowQuality(mkN(99), makeMeta()).slices.confirmedEligible.futures.structural.sampleSufficiency, 'LIMITED_DESCRIPTIVE');
  assert.equal(evaluateShadowQuality(mkN(100), makeMeta()).slices.confirmedEligible.futures.structural.sampleSufficiency, 'DESCRIPTIVE_ONLY');

  const meta = makeMeta({
    archiveRetentionScope: {
      maxLines: 5000,
      maxBytes: 5 * 1024 * 1024,
      rotationStrategy: 'ATOMIC_TAIL_TRIM',
      archiveRecordsExcludedFromKpis: 12,
    },
    continuity: {
      ...makeMeta().continuity!,
      continuityDegraded: true,
      continuityDegradedReasons: ['OVERFLOW_EXACT_TRACKING_CAPPED', 'CORRUPT_STORE_ARCHIVE_ONLY_RECOVERY'],
      hasGaps: true,
      totalGapEvents: 3,
    },
    persistenceState: {
      ...makeMeta().persistenceState!,
      hasPendingCommit: true,
    },
    populationGapWindows: {
      confirmedEligible: makeGapWindow({ hasGapsInWindow: true, retentionTruncated: true }),
      counterfactual: makeGapWindow({ hasGapsInWindow: false, retentionTruncated: false }),
      diagnosticLifecycle: makeGapWindow({ hasGapsInWindow: false, hasUnresolvedPendingCycles: true }),
    },
  });

  const report = evaluateShadowQuality(mkN(1), meta);
  assert.equal(report.globalWarnings.hasArchiveExcluded, true);
  assert.equal(report.globalWarnings.archiveRecordsExcludedFromKpis, 12);
  assert.equal(report.globalWarnings.continuityDegraded, true);
  assert.deepEqual(report.globalWarnings.continuityDegradedReasons, [
    'CORRUPT_STORE_ARCHIVE_ONLY_RECOVERY',
    'OVERFLOW_EXACT_TRACKING_CAPPED',
  ]);
  assert.equal(report.globalWarnings.hasPendingCommit, true);
  assert.equal(report.globalWarnings.hasGapsInWindow, true);
  assert.equal(report.globalWarnings.retentionTruncated, true);

  assert.equal(report.slices.confirmedEligible.futures.warnings.hasGapsInWindow, true);
  assert.equal(report.slices.confirmedEligible.futures.warnings.retentionTruncated, true);
  assert.equal(report.slices.counterfactual.futures.warnings.hasGapsInWindow, false);
  assert.equal(report.slices.counterfactual.futures.warnings.retentionTruncated, false);
});

test('Q8: deterministic stratification ordering, blockingSignature cap at 20, input immutability, and repeatability', () => {
  const records: ShadowObservationRecord[] = [];
  // 25 distinct blocking signatures: sig-00 has count 3, sig-01 has count 2, sig-02..sig-24 have count 1
  for (let i = 0; i < 25; i++) {
    const count = i === 0 ? 3 : i === 1 ? 2 : 1;
    for (let c = 0; c < count; c++) {
      records.push(
        makeRecord(records.length, {
          blockingSignature: `sig-${String(i).padStart(2, '0')}`,
          regime: i % 2 === 0 ? 'ACCUMULATION' : 'DISTRIBUTION',
          hadActiveLiveTradeAtCapture: i % 3 === 0,
        })
      );
    }
  }

  const before = structuredClone(records);
  const meta = makeMeta();
  const metaBefore = structuredClone(meta);
  const r1 = evaluateShadowQuality(records, meta);
  const r2 = evaluateShadowQuality(records, meta);

  assert.deepEqual(records, before, 'Input records must not be mutated');
  assert.deepEqual(meta, metaBefore, 'Input summary metadata must not be mutated');
  assert.deepEqual(r1, r2, 'Repeated evaluation must be byte-for-byte deterministic');

  const sigSet = r1.slices.confirmedEligible.futures.structural.stratifications.blockingSignature;
  assert.equal(sigSet.totalDistinctKeys, 25);
  assert.equal(sigSet.truncatedBucketCount, 5);
  assert.equal(sigSet.buckets.length, BLOCKING_SIGNATURE_BUCKET_CAP + 1);
  assert.equal(sigSet.buckets[0].key, 'sig-00');
  assert.equal(sigSet.buckets[0].totalObservations, 3);
  assert.equal(sigSet.buckets[1].key, 'sig-01');
  assert.equal(sigSet.buckets[1].totalObservations, 2);
  // Ties broken lexicographically
  assert.equal(sigSet.buckets[2].key, 'sig-02');
  assert.equal(sigSet.buckets[19].key, 'sig-19');
  const other = sigSet.buckets[20];
  assert.equal(other.key, BLOCKING_SIGNATURE_OTHER_KEY);
  assert.equal(other.totalObservations, 5);

  // Sum of bucket observations equals parent slice totalObservations
  const totalFromBuckets = sigSet.buckets.reduce((s, b) => s + b.totalObservations, 0);
  assert.equal(totalFromBuckets, records.length);
});

test('Q9: GET /api/shadow/quality returns 200 with report shape while running and 503 during shutdown', async () => {
  const server = await startServer({
    port: 0,
    skipVite: true,
    skipInitialCycle: true,
    registerSignals: false,
    scanIntervalMs: 60_000,
  });
  assert.ok(server);
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  const res = await fetch(`http://127.0.0.1:${addr.port}/api/shadow/quality`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as ShadowQualityReport;
  assertNoNonFiniteNumbers(body);
  assert.equal(body.analyticsKind, 'DESCRIPTIVE_ONLY');
  assert.equal(body.includesArchivedInKpis, false);
  assert.equal(body.blockingSignatureBucketCap, BLOCKING_SIGNATURE_BUCKET_CAP);
  assert.ok(body.slices.confirmedEligible.futures);
  assert.ok(body.slices.confirmedEligible.spot);
  assert.ok(body.slices.counterfactual.futures);
  assert.ok(body.slices.counterfactual.spot);
  assert.ok(body.slices.diagnosticLifecycle.futures);
  assert.ok(body.slices.diagnosticLifecycle.spot);

  // Verify existing summary endpoint contract still responds 200 intact
  const sumRes = await fetch(`http://127.0.0.1:${addr.port}/api/shadow/summary`);
  assert.equal(sumRes.status, 200);

  let releaseOp!: () => void;
  void trackOperation(
    new Promise<void>((resolve) => {
      releaseOp = resolve;
    })
  );
  const shutdownInFlight = shutdown('SIGTERM', { timeoutMs: 400 });

  const stoppingRes = await fetch(`http://127.0.0.1:${addr.port}/api/shadow/quality`);
  assert.equal(stoppingRes.status, 503);
  assert.deepEqual(await stoppingRes.json(), { error: 'Server is shutting down' });

  releaseOp();
  await shutdownInFlight;
});
