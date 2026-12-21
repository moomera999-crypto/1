/// <reference types="node" />
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import os from 'os';
import path from 'path';

process.env.ZECPULSE_DISABLE_AUTOSTART = '1';
process.env.ZECPULSE_DISABLE_JOURNAL_WRITE = '1';
process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';

import {
  buildFullSnapshot,
  getLifecycleStateForTest,
  getShadowStateForTest,
  getShadowSummaryForTest,
  resetLifecycleStateForTest,
  runAutonomousCycle,
  setGeminiEvaluatorOverrideForTest,
  setRequestTimeoutForTest,
  shutdown,
  startServer,
} from '../server.ts';
import {
  ENTRY_VALIDITY_MS,
  FIFTEEN_MIN_MS,
  MAX_ARCHIVE_BYTES,
  MAX_ARCHIVE_LINES,
  MAX_DATA_GAPS,
  MAX_PENDING_CYCLES,
  MAX_PENDING_OVERFLOW_EXACT_TIMESTAMPS,
  MAX_TERMINAL_ACTIVE_RECORDS,
  OBSERVATION_HORIZON_MS,
  SHADOW_CLOCK_SKEW_BUFFER_MS,
  ShadowObserverManager,
  computeShadowSummary,
  createShadowObservationRecord,
  evaluateObservationOnCandle,
  evaluateObservationOnCandles,
  hasRequiredDirectionalPlanGeometry,
  isConfirmedBinanceClosedCandle,
  isValidPersistedDataGap,
  isValidPersistedRecord,
  normalizeBlockingSignature,
  resolveShadowCandleCloseTs,
  shouldRecordRadarObservation,
  type ShadowCycleProcessResult,
  type ShadowEvalCandle,
  type ShadowSnapshotInput,
} from '../server/shadowObserver.ts';
import type {
  BehaviorIntelligence,
  DataIntegrityReport,
  HardFilterStatus,
  OpportunityState,
  ShadowDataGapRecord,
  ShadowObservationRecord,
  SourceHealth,
  TradePlan,
  TradePlanMarket,
  ZecIntelligenceRadar,
} from '../src/types/trading.ts';

const originalFetch = globalThis.fetch;

function makeOkHealth(provider = 'BINANCE'): SourceHealth {
  return {
    status: 'AVAILABLE',
    observed: true,
    sourceTimestamp: Date.now(),
    fetchedAt: Date.now(),
    cacheAgeMs: 0,
    isStale: false,
    validationOk: true,
    provider,
  };
}

function makePlanFixture(params: {
  market?: TradePlanMarket;
  direction?: 'LONG' | 'SHORT' | 'NO_TRADE';
  opportunityState?: OpportunityState;
  entryLow?: number;
  entryHigh?: number;
  entryOptimal?: number;
  stopLoss?: number;
  tp1?: number;
  tp2?: number;
  tp3?: number;
  frictionPct?: number;
  stopDistPct?: number;
}): TradePlan {
  const dir = params.direction ?? 'LONG';
  const opt = params.entryOptimal ?? 100.0;
  const sl = params.stopLoss ?? (dir === 'SHORT' ? 102.0 : 98.0);
  const low = params.entryLow ?? 99.5;
  const high = params.entryHigh ?? 100.5;
  const tp1 = params.tp1 ?? (dir === 'SHORT' ? 97.0 : 103.0);
  const tp2 = params.tp2 ?? (dir === 'SHORT' ? 94.0 : 106.0);
  const tp3 = params.tp3 ?? (dir === 'SHORT' ? 90.0 : 110.0);
  const stopDistPct = params.stopDistPct ?? 2.0; // default 2% -> 0.2% friction = 0.1R
  const feePct = params.frictionPct !== undefined ? params.frictionPct : 0.2;
  const riskDist = Math.abs(opt - sl);
  const rawRrTp1 = riskDist > 0 ? Math.abs(tp1 - opt) / riskDist : 0;
  const rawRrTp2 = riskDist > 0 ? Math.abs(tp2 - opt) / riskDist : 0;
  const rawRrTp3 = riskDist > 0 ? Math.abs(tp3 - opt) / riskDist : 0;

  return {
    id: `test-plan-${params.market ?? 'FUTURES'}`,
    version: 1,
    market: params.market ?? 'FUTURES',
    direction: dir,
    opportunityState: params.opportunityState ?? 'CONFIRMED',
    entryZone: {
      low,
      high,
      optimal: opt,
      structureBasis: 'Test fixture OB',
      distancePct: 0.4,
    },
    stopLoss: {
      price: sl,
      invalidationLevel: sl,
      atrBuffer: 0.5,
      distancePct: stopDistPct,
      basis: 'Test fixture SL',
    },
    targets: {
      tp1,
      tp2,
      tp3,
      tp1Basis: 'TP1',
      tp2Basis: 'TP2',
      tp3Basis: 'TP3',
    },
    riskReward: {
      rawRrTp1,
      rawRrTp2,
      rawRrTp3,
      netRrTp1: Math.max(0, rawRrTp1 - feePct / stopDistPct),
      netRrTp2: Math.max(0, rawRrTp2 - feePct / stopDistPct),
      estimatedFeePct: feePct,
      fundingCostPct: 0,
      slippageBufferPct: 0,
      acceptable: true,
    },
    invalidationConditions: [],
    tradeManagementRules: [],
    manualDecisionNotice: 'Shadow test fixture',
    versionReason: 'Fixture',
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + ENTRY_VALIDITY_MS).toISOString(),
  };
}

function makeSnapshotFixture(params: {
  signalCandle: ShadowEvalCandle;
  futuresPlan?: TradePlan;
  spotPlan?: TradePlan;
  hasActiveLiveTrade?: boolean;
  closedRaw15m?: ShadowEvalCandle[];
  dataIntegrity?: DataIntegrityReport;
}): ShadowSnapshotInput {
  const futuresPlan =
    params.futuresPlan ?? makePlanFixture({ market: 'FUTURES', direction: 'LONG' });
  const spotPlan = params.spotPlan ?? makePlanFixture({ market: 'SPOT', direction: 'LONG' });

  const integrity: DataIntegrityReport = params.dataIntegrity ?? {
    overallStatus: 'AVAILABLE',
    evaluatedAt: new Date().toISOString(),
    spotMarketReady: true,
    futuresMarketReady: true,
    spotActionableAllowed: true,
    futuresActionableAllowed: true,
    actionableSignalAllowed: true,
    spotBlockedReasons: [],
    futuresBlockedReasons: [],
    blockedReasons: [],
    degradedReasons: [],
    zecSpot: makeOkHealth(),
    btcContext: makeOkHealth(),
    openInterest: makeOkHealth(),
    futuresCvd: makeOkHealth(),
    fundingAndMark: makeOkHealth(),
    futuresDepth: makeOkHealth(),
    spotFlowAndWhales: makeOkHealth(),
    ema200WarmupOk: true,
  };

  const behavior = {
    regime: 'FRESH_LONG_BUILDUP',
    regimeConfidence: 82,
    regimeSummary: 'Test fixture',
    fourPillars: {
      directionalBias: { bias: 'BULLISH', bullishProbPct: 75, bearishProbPct: 25, summary: '' },
      positioning: { state: 'NEW_LONGS', label: '', detail: '' },
      liquiditySupport: { state: 'SUPPORTED', detail: '' },
      executionEligibility: { state: 'ELIGIBLE', reason: '' },
    },
    engines: {
      relativeStrength: { relObserved: true, btcObserved: true },
      whaleActivity: { whalesObserved: true, depthObserved: true },
      openInterest: { oiObserved: true, fundingObserved: true },
      cvd: { spotCvdObserved: true, futuresCvdObserved: true },
    },
  } as unknown as BehaviorIntelligence;

  const radar = {
    spotIntelligence: { price: 100.5 },
    crossMarket: { activeScenarioId: 'LONG_BUILDUP' },
    fourAxes: {
      directionalBias: { score: 85 },
      positioningQuality: { score: 80 },
      liquidityConfirmation: { score: 78 },
      executionEligibility: {
        score: 90,
        eligible: true,
        blockingReasons: [],
      },
    },
    futuresPlan,
    spotPlan,
  } as unknown as ZecIntelligenceRadar;

  const hardFilter: HardFilterStatus = {
    passed: true,
    adxPass: true,
    adxValue: 28,
    mtfOrDivPass: true,
    reasons: [],
    blockedReason: null,
  };

  return {
    closedRaw15m: params.closedRaw15m ?? [params.signalCandle],
    latestClosed15m: params.signalCandle,
    behaviorIntelligence: behavior,
    hardFilter,
    zecRadar: radar,
    dataIntegrity: integrity,
    spotCvdObserved: true,
    hasActiveLiveTrade: params.hasActiveLiveTrade ?? false,
    evalNow: resolveShadowCandleCloseTs(params.signalCandle) + 20_000,
  };
}

function makeRecord(params?: {
  direction?: 'LONG' | 'SHORT';
  signalOpenTs?: number;
  tp1?: number;
  tp2?: number;
  tp3?: number;
  stopLoss?: number;
  entryOptimal?: number;
  entryLow?: number;
  entryHigh?: number;
}): ShadowObservationRecord {
  const signalOpenTs = params?.signalOpenTs ?? Date.UTC(2026, 11, 16, 12, 0, 0, 0);
  const signalCandle: ShadowEvalCandle = {
    timestamp: signalOpenTs,
    closeTime: signalOpenTs + FIFTEEN_MIN_MS - 1,
    open: 100.0,
    high: 101.0,
    low: 99.0,
    close: 100.5,
    provider: 'BINANCE',
  };
  const dir = params?.direction ?? 'LONG';
  const plan = makePlanFixture({
    market: 'FUTURES',
    direction: dir,
    entryLow: params?.entryLow ?? 99.5,
    entryHigh: params?.entryHigh ?? 100.5,
    entryOptimal: params?.entryOptimal ?? 100.0,
    stopLoss: params?.stopLoss ?? (dir === 'SHORT' ? 102.0 : 98.0),
    tp1: params?.tp1 ?? (dir === 'SHORT' ? 97.0 : 103.0),
    tp2: params?.tp2 ?? (dir === 'SHORT' ? 94.0 : 106.0),
    tp3: params?.tp3 ?? (dir === 'SHORT' ? 90.0 : 110.0),
    frictionPct: 0.2,
    stopDistPct: 2.0, // frictionInR = 0.1
  });
  return createShadowObservationRecord({
    plan,
    transitionReason: 'INITIAL',
    signalCandle,
    snapshot: makeSnapshotFixture({ signalCandle, futuresPlan: plan }),
  });
}

function barAt(
  signalOpenTs: number,
  barIndex: number,
  o: number,
  h: number,
  l: number,
  c: number,
  provider: 'BINANCE' | 'CRYPTOCOMPARE' = 'BINANCE'
): ShadowEvalCandle {
  const openTs = signalOpenTs + barIndex * FIFTEEN_MIN_MS;
  return {
    timestamp: openTs,
    closeTime: openTs + FIFTEEN_MIN_MS - 1,
    open: o,
    high: h,
    low: l,
    close: c,
    provider,
  };
}

function makeMockBinanceCandles(count: number, basePrice = 720, intervalMs = 900_000) {
  const rows: Array<Array<string | number>> = [];
  const currentBucket = Math.floor(Date.now() / intervalMs) * intervalMs;
  const startTs = currentBucket - (count - 1) * intervalMs;
  for (let i = 0; i < count; i++) {
    const open = basePrice + i * 0.25;
    const close = open + 0.2;
    const high = close + 0.5;
    const low = open - 0.5;
    const vol = 1800 + (i % 3) * 200;
    const quoteVol = vol * close;
    rows.push([
      startTs + i * intervalMs,
      open.toFixed(4),
      high.toFixed(4),
      low.toFixed(4),
      close.toFixed(4),
      vol.toFixed(2),
      startTs + (i + 1) * intervalMs - 1,
      quoteVol.toFixed(2),
      150,
      (vol * 0.58).toFixed(2),
      (quoteVol * 0.58).toFixed(2),
      '0',
    ]);
  }
  return rows;
}

function buildHealthyFetchMock(options?: {
  latestCloseShiftBars?: number;
  priceDrift?: number;
}) {
  const shiftMs = (options?.latestCloseShiftBars ?? 0) * FIFTEEN_MIN_MS;
  const baseShift = options?.priceDrift ?? 0;
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.startsWith('http://127.0.0.1') || url.startsWith('http://localhost')) {
      return originalFetch(input, init);
    }
    const nowShifted = Date.now() + shiftMs;

    if (url.includes('/api/v3/klines')) {
      const intervalMs = url.includes('interval=1d')
        ? 86_400_000
        : url.includes('interval=4h')
          ? 14_400_000
          : url.includes('interval=1h')
            ? 3_600_000
            : 900_000;
      const base = url.includes('BTCUSDT') ? 95000 : url.includes('ETHUSDT') ? 3400 : 725 + baseShift;
      const match = url.match(/limit=(\d+)/);
      const count = match ? Number(match[1]) : 250;
      const currentBucket = Math.floor(nowShifted / intervalMs) * intervalMs;
      const startTs = currentBucket - (count - 1) * intervalMs;
      const rows = makeMockBinanceCandles(count, base, intervalMs).map((r, idx) => {
        const ts = startTs + idx * intervalMs;
        return [ts, r[1], r[2], r[3], r[4], r[5], ts + intervalMs - 1, r[7], r[8], r[9], r[10], r[11]];
      });
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (url.includes('/api/v3/ticker/24hr')) {
      if (url.includes('BTCUSDT')) {
        return new Response(JSON.stringify({ priceChangePercent: '1.2' }), { status: 200 });
      }
      if (url.includes('ETHUSDT')) {
        return new Response(JSON.stringify({ lastPrice: '3400', priceChangePercent: '1.1' }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          lastPrice: (785 + baseShift).toFixed(2),
          priceChange: '10.0',
          priceChangePercent: '1.4',
          highPrice: (795 + baseShift).toFixed(2),
          lowPrice: (715 + baseShift).toFixed(2),
          quoteVolume: '55000000',
          closeTime: Date.now(),
        }),
        { status: 200 }
      );
    }
    if (url.includes('/fapi/v1/openInterest')) {
      return new Response(JSON.stringify({ openInterest: '465000', time: Date.now() }), { status: 200 });
    }
    if (url.includes('/futures/data/openInterestHist')) {
      const closed15 = Math.floor(nowShifted / 900_000) * 900_000 - 900_000;
      const out = Array.from({ length: 96 }, (_, i) => ({
        sumOpenInterest: String(440000 + i * 250),
        sumOpenInterestValue: String((440000 + i * 250) * 780),
        timestamp: closed15 - (95 - i) * 900_000,
      }));
      return new Response(JSON.stringify(out), { status: 200 });
    }
    if (url.includes('/futures/data/takerlongshortRatio')) {
      return new Response(
        JSON.stringify([{ buySellRatio: '1.18', timestamp: Date.now() }]),
        { status: 200 }
      );
    }
    if (url.includes('/futures/data/topLongShortPositionRatio') || url.includes('/futures/data/globalLongShortAccountRatio')) {
      return new Response(
        JSON.stringify([{ longShortRatio: '1.35', timestamp: Date.now() }]),
        { status: 200 }
      );
    }
    if (url.includes('/fapi/v1/ticker/24hr')) {
      return new Response(JSON.stringify({ quoteVolume: '110000000', closeTime: Date.now() }), { status: 200 });
    }
    if (url.includes('/fapi/v1/premiumIndex')) {
      return new Response(
        JSON.stringify({ lastFundingRate: '0.0001', markPrice: (785 + baseShift).toFixed(2), time: Date.now() }),
        { status: 200 }
      );
    }
    if (url.includes('/fapi/v1/klines')) {
      const currentBucket = Math.floor(nowShifted / 900_000) * 900_000;
      const startTs = currentBucket - 19 * 900_000;
      const rows = makeMockBinanceCandles(20, 725 + baseShift, 900_000).map((r, idx) => {
        const ts = startTs + idx * 900_000;
        return [ts, r[1], r[2], r[3], r[4], r[5], ts + 899_999, r[7], r[8], r[9], r[10], r[11]];
      });
      return new Response(JSON.stringify(rows), { status: 200 });
    }
    if (url.includes('/aggTrades')) {
      return new Response(
        JSON.stringify([
          { p: '785.0', q: '60', m: false, T: Date.now() },
          { p: '784.5', q: '20', m: true, T: Date.now() },
        ]),
        { status: 200 }
      );
    }
    if (url.includes('/depth')) {
      return new Response(
        JSON.stringify({
          bids: [['784.9', '220'], ['784.5', '180']],
          asks: [['785.2', '120'], ['785.5', '100']],
          E: Date.now(),
        }),
        { status: 200 }
      );
    }
    return new Response(JSON.stringify({}), { status: 404 });
  };
}

beforeEach(() => {
  resetLifecycleStateForTest();
  setRequestTimeoutForTest(null);
  setGeminiEvaluatorOverrideForTest(null);
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  setGeminiEvaluatorOverrideForTest(null);
  await shutdown('TEST_CLEANUP', { timeoutMs: 1000, exitProcess: false });
  resetLifecycleStateForTest();
});

// ---------------------------------------------------------------------------
// 1. Exact Timestamp Formulas, Zero Look-Ahead & 6-Bar Boundary
// ---------------------------------------------------------------------------
test('S1. Exact UTC 6-bar 90m boundary, zero look-ahead on signal candle, and unclosed bar rejection', () => {
  const signalOpenTs = Date.UTC(2026, 11, 16, 12, 0, 0, 0); // 12:00:00.000Z
  const rec = makeRecord({ direction: 'LONG', signalOpenTs });

  assert.equal(rec.candleOpenTs, Date.UTC(2026, 11, 16, 12, 0, 0, 0));
  assert.equal(rec.candleCloseTs, Date.UTC(2026, 11, 16, 12, 14, 59, 999));
  assert.equal(rec.frozenPlan.entryExpiresAtTs, Date.UTC(2026, 11, 16, 13, 44, 59, 999));
  assert.equal(rec.frozenPlan.maxHorizonCloseTs, Date.UTC(2026, 11, 18, 12, 14, 59, 999));

  // Signal candle itself touches entryOptimal, SL, and TP3 -> strictly ignored (zero look-ahead)
  const afterSignal = evaluateObservationOnCandle(rec, {
    timestamp: signalOpenTs,
    closeTime: signalOpenTs + FIFTEEN_MIN_MS - 1,
    open: 100.0,
    high: 112.0,
    low: 97.0,
    close: 105.0,
    provider: 'BINANCE',
  });
  assert.equal(afterSignal.evaluationProgress.candlesEvaluated, 0);
  assert.equal(afterSignal.structuralOutcome.status, 'PENDING_ENTRY');
  assert.equal(afterSignal.managedOutcome.status, 'PENDING_ENTRY');

  // Trailing bar still inside 15s clock skew guard is rejected
  const c1 = barAt(signalOpenTs, 1, 102.0, 102.5, 99.8, 100.2);
  const stillForming = evaluateObservationOnCandle(rec, c1, c1.closeTime! + 5_000);
  assert.equal(stillForming.evaluationProgress.candlesEvaluated, 0);

  // Bars 1..5 stay untouched above entryZone, Bar 6 (13:30:00Z..13:44:59.999Z) hits entryOptimal cleanly -> FILLED!
  const bars1to6 = [
    barAt(signalOpenTs, 1, 101.5, 102.0, 101.0, 101.4),
    barAt(signalOpenTs, 2, 101.4, 101.8, 100.9, 101.2),
    barAt(signalOpenTs, 3, 101.2, 101.6, 100.8, 101.1),
    barAt(signalOpenTs, 4, 101.1, 101.5, 100.7, 101.0),
    barAt(signalOpenTs, 5, 101.0, 101.3, 100.6, 100.8),
    barAt(signalOpenTs, 6, 100.8, 101.0, 99.9, 100.6), // closes exactly at entryExpiresAtTs
  ];
  const filledAtBar6 = evaluateObservationOnCandles(rec, bars1to6);
  assert.equal(filledAtBar6.evaluationProgress.entryStatus, 'FILLED');
  assert.equal(filledAtBar6.evaluationProgress.entryFillPrice, 100.0);
  assert.equal(filledAtBar6.evaluationProgress.entryFilledAtTs, rec.frozenPlan.entryExpiresAtTs);
  assert.equal(filledAtBar6.structuralOutcome.status, 'ACTIVE');

  // If Bar 6 does NOT fill, entry expires right at minute 90 (EXPIRED_UNFILLED)
  const missedBar6 = barAt(signalOpenTs, 6, 101.0, 101.4, 100.2, 100.9); // outer edge touched only
  const expiredAt6 = evaluateObservationOnCandles(rec, [...bars1to6.slice(0, 5), missedBar6]);
  assert.equal(expiredAt6.evaluationProgress.entryStatus, 'EXPIRED_UNFILLED');
  assert.ok(expiredAt6.evaluationProgress.entryZoneTouchedAtTs !== null);
  assert.equal(expiredAt6.structuralOutcome.status, 'EXPIRED_UNFILLED');
  assert.equal(expiredAt6.managedOutcome.status, 'EXPIRED_UNFILLED');
  assert.equal(expiredAt6.structuralOutcome.realizedR, null);

  // Straddling candle (opens before expiry, closes after expiry) MUST be rejected -> EXPIRED_UNFILLED
  const after5 = evaluateObservationOnCandles(rec, bars1to6.slice(0, 5));
  const straddling: ShadowEvalCandle = {
    timestamp: signalOpenTs + 6 * FIFTEEN_MIN_MS, // opens at 13:30:00Z <= 13:44:59.999Z
    closeTime: rec.frozenPlan.entryExpiresAtTs + 60_000, // closes 1m AFTER expiry!
    open: 100.8,
    high: 101.0,
    low: 99.0,
    close: 100.5,
    provider: 'BINANCE',
  };
  const rejectedStraddle = evaluateObservationOnCandle(after5, straddling);
  assert.equal(rejectedStraddle.evaluationProgress.entryStatus, 'EXPIRED_UNFILLED');
  assert.equal(rejectedStraddle.structuralOutcome.status, 'EXPIRED_UNFILLED');
  assert.equal(rejectedStraddle.evaluationProgress.entryFillPrice, null);
});

// ---------------------------------------------------------------------------
// 2. Entry Ordering, Gap-Through-Stop & Partial Penetration (LONG & SHORT)
// ---------------------------------------------------------------------------
test('S2. Gap beyond SL, open past entry+SL unknowable order, partial penetration, and ENTRY_FILLED_THEN_STOPPED_OUT', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);

  // LONG 1: Open beyond SL (C.open <= 98) -> INVALIDATED_BEFORE_FILL, no fabricated fill or R
  const longRec = makeRecord({ direction: 'LONG', signalOpenTs: t0 });
  const gapBeyondSlLong = evaluateObservationOnCandle(
    longRec,
    barAt(t0, 1, 97.5, 101.0, 97.0, 100.5)
  );
  assert.equal(gapBeyondSlLong.evaluationProgress.entryStatus, 'INVALIDATED_BEFORE_FILL');
  assert.equal(gapBeyondSlLong.evaluationProgress.entryFillPrice, null);
  assert.equal(gapBeyondSlLong.structuralOutcome.status, 'INVALIDATED_BEFORE_FILL');
  assert.equal(gapBeyondSlLong.structuralOutcome.realizedR, null);
  assert.equal(gapBeyondSlLong.managedOutcome.realizedR, null);

  // SHORT 1: Open beyond SL (C.open >= 102) -> INVALIDATED_BEFORE_FILL, no fabricated fill or R
  const shortRec = makeRecord({ direction: 'SHORT', signalOpenTs: t0 });
  const gapBeyondSlShort = evaluateObservationOnCandle(
    shortRec,
    barAt(t0, 1, 102.5, 103.0, 99.0, 99.5)
  );
  assert.equal(gapBeyondSlShort.evaluationProgress.entryStatus, 'INVALIDATED_BEFORE_FILL');
  assert.equal(gapBeyondSlShort.evaluationProgress.entryFillPrice, null);
  assert.equal(gapBeyondSlShort.structuralOutcome.realizedR, null);

  // LONG 2: Open in (SL, entryOptimal) AND hits SL intrabar -> ordering unknowable -> INVALIDATED_BEFORE_FILL
  const unknowableLong = evaluateObservationOnCandle(
    longRec,
    barAt(t0, 1, 99.0, 100.8, 97.8, 98.2)
  );
  assert.equal(unknowableLong.evaluationProgress.entryStatus, 'INVALIDATED_BEFORE_FILL');
  assert.equal(unknowableLong.structuralOutcome.realizedR, null);

  // SHORT 2: Open in (entryOptimal, SL) AND hits SL intrabar -> INVALIDATED_BEFORE_FILL
  const unknowableShort = evaluateObservationOnCandle(
    shortRec,
    barAt(t0, 1, 101.0, 102.3, 99.2, 101.8)
  );
  assert.equal(unknowableShort.evaluationProgress.entryStatus, 'INVALIDATED_BEFORE_FILL');
  assert.equal(unknowableShort.managedOutcome.realizedR, null);

  // LONG 3: Open in (SL, entryOptimal), SL untouched, crosses entryOptimal -> FILLED at entryOptimal
  const retestFillLong = evaluateObservationOnCandle(
    longRec,
    barAt(t0, 1, 99.2, 104.0, 98.9, 103.5) // also hits TP1, must defer TP on entry candle
  );
  assert.equal(retestFillLong.evaluationProgress.entryStatus, 'FILLED');
  assert.equal(retestFillLong.evaluationProgress.entryFillPrice, 100.0);
  assert.equal(retestFillLong.structuralOutcome.status, 'ACTIVE');
  assert.equal(retestFillLong.structuralOutcome.tp1Reached, false);
  assert.ok(retestFillLong.evaluationProgress.ambiguities.some((a) => a.code === 'ENTRY_AND_TP_SAME_CANDLE'));

  // LONG 4: Open >= entryOptimal AND hits SL intrabar -> ENTRY_FILLED_THEN_STOPPED_OUT (-1.0R)
  const filledThenStopLong = evaluateObservationOnCandle(
    longRec,
    barAt(t0, 1, 100.6, 100.8, 97.9, 98.1)
  );
  assert.equal(filledThenStopLong.evaluationProgress.entryStatus, 'ENTRY_FILLED_THEN_STOPPED_OUT');
  assert.equal(filledThenStopLong.evaluationProgress.entryFillPrice, 100.0);
  assert.equal(filledThenStopLong.structuralOutcome.status, 'STOPPED_OUT');
  assert.equal(filledThenStopLong.structuralOutcome.realizedR, -1.0);
  assert.equal(filledThenStopLong.managedOutcome.status, 'STOPPED_OUT');
  assert.equal(filledThenStopLong.managedOutcome.realizedR, -1.0);
  assert.ok(filledThenStopLong.evaluationProgress.ambiguities.some((a) => a.code === 'ENTRY_AND_SL_SAME_CANDLE'));

  // SHORT 4: Open <= entryOptimal AND hits SL intrabar -> ENTRY_FILLED_THEN_STOPPED_OUT (-1.0R)
  const filledThenStopShort = evaluateObservationOnCandle(
    shortRec,
    barAt(t0, 1, 99.6, 102.2, 99.4, 101.9)
  );
  assert.equal(filledThenStopShort.evaluationProgress.entryStatus, 'ENTRY_FILLED_THEN_STOPPED_OUT');
  assert.equal(filledThenStopShort.structuralOutcome.realizedR, -1.0);
  assert.equal(filledThenStopShort.managedOutcome.realizedR, -1.0);

  // Partial outer edge touch (100.3 inside [99.5, 100.5]) without reaching 100.0, then hits TP3 -> MUST NOT FILL!
  const outerTouchOnly = evaluateObservationOnCandles(longRec, [
    barAt(t0, 1, 101.0, 101.2, 100.3, 101.1),
    barAt(t0, 2, 101.1, 111.0, 101.0, 110.5),
    barAt(t0, 3, 110.5, 111.0, 109.0, 109.5),
    barAt(t0, 4, 109.5, 110.0, 108.0, 108.5),
    barAt(t0, 5, 108.5, 109.0, 107.0, 107.5),
    barAt(t0, 6, 107.5, 108.0, 106.0, 106.5),
  ]);
  assert.equal(outerTouchOnly.evaluationProgress.entryStatus, 'EXPIRED_UNFILLED');
  assert.equal(outerTouchOnly.evaluationProgress.entryFillPrice, null);
  assert.equal(outerTouchOnly.structuralOutcome.realizedR, null);
  assert.equal(outerTouchOnly.managedOutcome.realizedR, null);
});

// ---------------------------------------------------------------------------
// 3. Exact Phase 3.4.0.3 G1–G6 Gap-Open Regression Suite (LONG & SHORT)
// ---------------------------------------------------------------------------
test('S3. Phase 3.4.0.3 G1-G6 LONG and SHORT gap-open & intrabar precedence matrix', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);

  // G1-L & G1-S: PENDING_ENTRY opening beyond TP3 pulling back to entryOptimal
  const g1L = evaluateObservationOnCandle(
    makeRecord({ direction: 'LONG', signalOpenTs: t0 }),
    barAt(t0, 1, 111.0, 112.0, 99.5, 101.0)
  );
  assert.equal(g1L.managedOutcome.status, 'ACTIVE');
  assert.equal(g1L.managedOutcome.exitPrice, null);
  assert.equal(g1L.managedOutcome.realizedR, null);
  assert.equal(g1L.structuralOutcome.status, 'ACTIVE');
  assert.equal(g1L.structuralOutcome.tp1Reached, false);

  const g1S = evaluateObservationOnCandle(
    makeRecord({ direction: 'SHORT', signalOpenTs: t0 }),
    barAt(t0, 1, 89.0, 100.5, 88.5, 99.0)
  );
  assert.equal(g1S.managedOutcome.status, 'ACTIVE');
  assert.equal(g1S.managedOutcome.realizedR, null);
  assert.equal(g1S.structuralOutcome.tp1Reached, false);

  // Clean entry bars (Bar 1 fills at 100.0 without touching SL or TPs)
  const cleanLongFill = barAt(t0, 1, 101.0, 101.2, 99.8, 100.5);
  const cleanShortFill = barAt(t0, 1, 99.0, 100.2, 98.8, 99.5);

  // G2-L & G2-S: ACTIVE opening beyond TP3 even when later touching SL intrabar
  const g2L = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    cleanLongFill,
    barAt(t0, 2, 111.0, 112.0, 97.0, 97.5),
  ]);
  assert.equal(g2L.managedOutcome.status, 'CLOSED_TP3');
  assert.equal(g2L.managedOutcome.exitPrice, 110.0);
  assert.equal(g2L.managedOutcome.realizedR, 5.0);
  assert.equal(g2L.managedOutcome.netRealizedR, 4.9);
  assert.equal(g2L.structuralOutcome.status, 'CLOSED_TP3');
  assert.equal(g2L.structuralOutcome.exitPrice, 110.0);
  assert.equal(g2L.structuralOutcome.realizedR, 5.0);

  const g2S = evaluateObservationOnCandles(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), [
    cleanShortFill,
    barAt(t0, 2, 89.0, 103.0, 88.5, 102.5),
  ]);
  assert.equal(g2S.managedOutcome.status, 'CLOSED_TP3');
  assert.equal(g2S.managedOutcome.exitPrice, 90.0);
  assert.equal(g2S.managedOutcome.realizedR, 5.0);
  assert.equal(g2S.managedOutcome.netRealizedR, 4.9);
  assert.equal(g2S.structuralOutcome.status, 'CLOSED_TP3');
  assert.equal(g2S.structuralOutcome.realizedR, 5.0);

  // G3-L & G3-S: ACTIVE opening in [tp2, tp3) with intrabar excursion to TP3 & SL
  const g3L = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    cleanLongFill,
    barAt(t0, 2, 106.5, 111.0, 97.5, 108.0),
  ]);
  assert.equal(g3L.managedOutcome.status, 'CLOSED_TP2');
  assert.equal(g3L.managedOutcome.exitPrice, 106.0);
  assert.equal(g3L.managedOutcome.realizedR, 3.0);
  assert.equal(g3L.managedOutcome.netRealizedR, 2.9);
  assert.equal(g3L.structuralOutcome.status, 'STOPPED_OUT');
  assert.equal(g3L.structuralOutcome.exitPrice, 98.0);
  assert.equal(g3L.structuralOutcome.realizedR, -1.0);
  assert.equal(g3L.structuralOutcome.tp1Reached, true);
  assert.equal(g3L.structuralOutcome.tp2Reached, true);
  assert.equal(g3L.structuralOutcome.tp3Reached, false);

  const g3S = evaluateObservationOnCandles(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), [
    cleanShortFill,
    barAt(t0, 2, 93.5, 102.5, 89.0, 92.0),
  ]);
  assert.equal(g3S.managedOutcome.status, 'CLOSED_TP2');
  assert.equal(g3S.managedOutcome.exitPrice, 94.0);
  assert.equal(g3S.managedOutcome.realizedR, 3.0);
  assert.equal(g3S.structuralOutcome.status, 'STOPPED_OUT');
  assert.equal(g3S.structuralOutcome.exitPrice, 102.0);
  assert.equal(g3S.structuralOutcome.realizedR, -1.0);
  assert.equal(g3S.structuralOutcome.tp1Reached, true);
  assert.equal(g3S.structuralOutcome.tp2Reached, true);
  assert.equal(g3S.structuralOutcome.tp3Reached, false);

  // G4-L: ACTIVE opening in [tp1, tp2) pulling back to BE (beats intrabar TP2)
  const g4L = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    cleanLongFill,
    barAt(t0, 2, 103.5, 106.5, 99.9, 105.0),
  ]);
  assert.equal(g4L.managedOutcome.status, 'BREAKEVEN_EXIT');
  assert.equal(g4L.managedOutcome.exitPrice, 100.0);
  assert.equal(g4L.managedOutcome.realizedR, 0.0);
  assert.equal(g4L.managedOutcome.netRealizedR, -0.1);
  assert.equal(g4L.structuralOutcome.status, 'ACTIVE');
  assert.equal(g4L.structuralOutcome.tp1Reached, true);
  assert.equal(g4L.structuralOutcome.tp2Reached, true);

  // G4-S: ACTIVE opening in (tp2, tp1] rallying without touching entry (100), then hits TP2 (94)
  const g4S = evaluateObservationOnCandles(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), [
    cleanShortFill,
    barAt(t0, 2, 96.5, 99.5, 93.8, 94.2),
  ]);
  assert.equal(g4S.managedOutcome.status, 'CLOSED_TP2');
  assert.equal(g4S.managedOutcome.exitPrice, 94.0);
  assert.equal(g4S.managedOutcome.realizedR, 3.0);
  assert.equal(g4S.structuralOutcome.status, 'ACTIVE');
  assert.equal(g4S.structuralOutcome.tp1Reached, true);
  assert.equal(g4S.structuralOutcome.tp2Reached, true);

  // G5-L & G5-S: Intrabar SL + TP3 after opening before TP1 -> conservative SL beats all TPs
  const g5L = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    cleanLongFill,
    barAt(t0, 2, 101.0, 111.0, 97.5, 109.0),
  ]);
  assert.equal(g5L.managedOutcome.status, 'STOPPED_OUT');
  assert.equal(g5L.managedOutcome.exitPrice, 98.0);
  assert.equal(g5L.managedOutcome.realizedR, -1.0);
  assert.equal(g5L.structuralOutcome.status, 'STOPPED_OUT');
  assert.equal(g5L.structuralOutcome.realizedR, -1.0);
  assert.equal(g5L.structuralOutcome.tp1Reached, false);
  assert.ok(g5L.evaluationProgress.ambiguities.some((a) => a.code === 'SL_AND_TP_SAME_CANDLE'));

  const g5S = evaluateObservationOnCandles(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), [
    cleanShortFill,
    barAt(t0, 2, 99.0, 102.5, 89.0, 91.0),
  ]);
  assert.equal(g5S.managedOutcome.status, 'STOPPED_OUT');
  assert.equal(g5S.managedOutcome.realizedR, -1.0);
  assert.equal(g5S.structuralOutcome.status, 'STOPPED_OUT');
  assert.equal(g5S.structuralOutcome.tp1Reached, false);

  // G6-L & G6-S: TP1_HIT opening beyond +2.0R (104 / 96) and pulling back to +0.5R floor (101 / 99)
  const g6L = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    cleanLongFill,
    barAt(t0, 2, 100.6, 103.4, 100.4, 103.1), // promotes to TP1_HIT cleanly
    barAt(t0, 3, 104.5, 105.0, 100.8, 102.0), // open >= +2.0R (104), pulls back to +0.5R (101)
  ]);
  assert.equal(g6L.managedOutcome.status, 'TRAILING_STOP_WIN');
  assert.equal(g6L.managedOutcome.exitPrice, 101.0);
  assert.equal(g6L.managedOutcome.realizedR, 0.5);
  assert.equal(g6L.managedOutcome.netRealizedR, 0.4);
  assert.equal(g6L.structuralOutcome.status, 'ACTIVE');

  const g6S = evaluateObservationOnCandles(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), [
    cleanShortFill,
    barAt(t0, 2, 99.4, 99.6, 96.6, 96.9), // promotes to TP1_HIT cleanly
    barAt(t0, 3, 95.5, 99.2, 95.0, 98.0), // open <= 96 (-2R), pulls back to 99 (+0.5R)
  ]);
  assert.equal(g6S.managedOutcome.status, 'TRAILING_STOP_WIN');
  assert.equal(g6S.managedOutcome.exitPrice, 99.0);
  assert.equal(g6S.managedOutcome.realizedR, 0.5);
  assert.equal(g6S.managedOutcome.netRealizedR, 0.4);
  assert.equal(g6S.structuralOutcome.status, 'ACTIVE');
});

// ---------------------------------------------------------------------------
// 4. Actual Frozen Target R, Parity Label, CryptoCompare Exclusion & 48h Horizon
// ---------------------------------------------------------------------------
test('S4. Actual plan R multiples (no 2.5R/4R hardcoding), CryptoCompare skip, gap INCOMPLETE_DATA, and 48h horizon', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
  const customRec = makeRecord({
    direction: 'LONG',
    signalOpenTs: t0,
    tp1: 103.4, // 1.7R
    tp2: 106.2, // 3.1R
    tp3: 110.4, // 5.2R
  });

  assert.equal(customRec.managedOutcome.outcomeModelParity, 'CONSERVATIVE_15M_OHLC_APPROXIMATION');
  assert.equal(customRec.managedOutcome.partialExitsModeled, false);
  assert.equal(customRec.structuralOutcome.partialExitsModeled, false);
  assert.equal(customRec.structuralOutcome.tp1PlanR, 1.7);
  assert.equal(customRec.structuralOutcome.tp2PlanR, 3.1);
  assert.equal(customRec.structuralOutcome.tp3PlanR, 5.2);

  // CryptoCompare bars never evaluate or advance record
  const ccSkipped = evaluateObservationOnCandles(customRec, [
    barAt(t0, 1, 100.5, 101.0, 99.5, 100.2, 'CRYPTOCOMPARE'),
  ]);
  assert.equal(ccSkipped.evaluationProgress.candlesEvaluated, 0);
  assert.equal(ccSkipped.structuralOutcome.status, 'PENDING_ENTRY');

  // Missing 15m slot transitions to INCOMPLETE_DATA
  const gapped = evaluateObservationOnCandles(customRec, [
    barAt(t0, 1, 100.5, 101.0, 99.5, 100.2, 'BINANCE'),
    barAt(t0, 3, 100.2, 104.0, 100.1, 103.8, 'BINANCE'), // skipped bar 2!
  ]);
  assert.equal(gapped.structuralOutcome.status, 'INCOMPLETE_DATA');
  assert.equal(gapped.managedOutcome.status, 'INCOMPLETE_DATA');
  assert.equal(gapped.evaluationProgress.incompleteReason, 'MISSING_15M_CANDLE_GAP');

  // 48-hour horizon (192 bars) closes unresolved observation as EXPIRED_IN_PROGRESS with MTM R
  const bars193: ShadowEvalCandle[] = [barAt(t0, 1, 100.5, 101.0, 99.5, 100.2)];
  for (let i = 2; i <= 193; i++) {
    bars193.push(barAt(t0, i, 100.5, 102.0, 99.2, 101.5));
  }
  const atHorizon = evaluateObservationOnCandles(customRec, bars193);
  assert.equal(atHorizon.structuralOutcome.status, 'EXPIRED_IN_PROGRESS');
  assert.equal(atHorizon.managedOutcome.status, 'EXPIRED_IN_PROGRESS');
  assert.equal(atHorizon.structuralOutcome.closedAtTs, t0 + FIFTEEN_MIN_MS - 1 + OBSERVATION_HORIZON_MS);
  assert.equal(atHorizon.structuralOutcome.realizedR, null);
  assert.equal(atHorizon.structuralOutcome.markToMarketRAtHorizon, 0.75);
  assert.equal(atHorizon.evaluationProgress.candlesEvaluated, 192);
});

// ---------------------------------------------------------------------------
// 5. Independent Populations, Anti-Inflation Dedup, Atomic Persistence & Recovery
// ---------------------------------------------------------------------------
test('S5. Anti-inflation transition dedup, separated populations, atomic persistence, corrupt recovery, and bounded archive', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-'));
  const storePath = path.join(tmpDir, 'shadow_observations.json');
  const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');

  try {
    const manager = new ShadowObserverManager({
      storePath,
      archivePath,
      disableWrite: false,
    });

    const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
    // 10 consecutive unchanged WATCH candles -> only 1 counterfactual observation recorded!
    for (let i = 0; i < 10; i++) {
      const c = barAt(t0, i, 100.5, 101.0, 100.1, 100.6);
      const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'WATCH' });
      const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'WATCH' });
      manager.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: c,
          futuresPlan: watchFut,
          spotPlan: watchSpot,
          closedRaw15m: [c],
        })
      );
    }
    assert.equal(manager.getAllObservations().length, 2); // 1 FUTURES WATCH + 1 SPOT WATCH

    // Transition into CONFIRMED -> creates new CONFIRMED_ELIGIBLE records even when hasActiveLiveTrade=true
    const c10 = barAt(t0, 10, 100.5, 101.2, 99.6, 100.9);
    const confRes = manager.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: c10,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'CONFIRMED' }),
        hasActiveLiveTrade: true,
        closedRaw15m: [c10],
      })
    );
    assert.equal(confRes.recordedIds.length, 2);

    const summary = manager.getSummary();
    assert.equal(summary.populations.confirmedEligible.futures.totalObservations, 1);
    assert.equal(summary.populations.confirmedEligible.spot.totalObservations, 1);
    assert.equal(summary.populations.counterfactual.byState.WATCH.totalObservations, 2);
    assert.ok(fs.existsSync(storePath));

    // Reload from disk into fresh manager -> unresolved preserved cleanly
    const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const loadInfo = reloaded.loadFromDisk();
    assert.equal(loadInfo.loaded, true);
    assert.equal(loadInfo.recoveredCorrupt, false);
    assert.equal(reloaded.getAllObservations().length, 4);

    // Corrupt store file recovery -> quarantined to .corrupt.<ts>.json cleanly
    fs.writeFileSync(storePath, '{bad json', 'utf-8');
    const corruptLoad = reloaded.loadFromDisk();
    assert.equal(corruptLoad.recoveredCorrupt, true);
    const filesInTmp = fs.readdirSync(tmpDir);
    assert.ok(filesInTmp.some((f) => f.includes('.corrupt.')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. Full Integration: GET /api/dashboard Non-Mutation, ActiveTrade Independence & Execution Isolation
// ---------------------------------------------------------------------------
test('S6. Dashboard polling never mutates shadow store; repeated autonomous cycles dedup cleanly; live execution isolated', async () => {
  globalThis.fetch = buildHealthyFetchMock() as typeof fetch;
  setGeminiEvaluatorOverrideForTest(async () => null);

  const port = 3491;
  await startServer({ port, skipVite: true, skipInitialCycle: true, registerSignals: false });

  // Run autonomous cycle twice on the same closed candle
  await runAutonomousCycle();
  const afterFirstCycle = getShadowStateForTest();
  assert.equal(afterFirstCycle.activeCount + afterFirstCycle.terminalCount, 2); // SPOT + FUTURES

  await runAutonomousCycle();
  const afterSecondCycle = getShadowStateForTest();
  assert.equal(afterSecondCycle.dedupKeys.length, 2, 'Repeated cycle on same candle must not duplicate shadow rows');
  assert.deepEqual(afterSecondCycle, afterFirstCycle);

  // Lifecycle/journal must be untouched
  const lifecycleBeforeDash = getLifecycleStateForTest();
  assert.equal(lifecycleBeforeDash.lastTelegramAlertedCandleTs, null);

  // Poll GET /api/dashboard 5 times -> must NEVER create or mutate shadow observations
  for (let i = 0; i < 5; i++) {
    const dashRes = await fetch(`http://127.0.0.1:${port}/api/dashboard`);
    assert.equal(dashRes.status, 200);
    await dashRes.json();
  }
  const afterDash = getShadowStateForTest();
  assert.deepEqual(afterDash, afterSecondCycle, 'GET /api/dashboard polling must never mutate shadow store');

  // Read-only /api/shadow/observations & /api/shadow/summary return separated SPOT/FUTURES records
  const obsRes = await fetch(`http://127.0.0.1:${port}/api/shadow/observations?market=ALL`);
  assert.equal(obsRes.status, 200);
  const obsBody = (await obsRes.json()) as { observations: ShadowObservationRecord[]; count: number };
  assert.equal(obsBody.count, 2);
  assert.ok(obsBody.observations.some((r) => r.market === 'FUTURES'));
  assert.ok(obsBody.observations.some((r) => r.market === 'SPOT'));

  const sumRes = await fetch(`http://127.0.0.1:${port}/api/shadow/summary`);
  assert.equal(sumRes.status, 200);
  const sumBody = await sumRes.json();
  assert.equal(sumBody.evaluationMode, '15M_BINANCE_OHLC_CONSERVATIVE');
  assert.equal(sumBody.managedParityLabel, 'CONSERVATIVE_15M_OHLC_APPROXIMATION');

  // Verify buildFullSnapshot standalone also leaves shadow store untouched
  await buildFullSnapshot();
  assert.deepEqual(getShadowStateForTest(), afterSecondCycle);
  assert.equal(getShadowSummaryForTest().evaluationMode, '15M_BINANCE_OHLC_CONSERVATIVE');
});

// ---------------------------------------------------------------------------
// 7. Active Live Trade Non-Blocking, >300 Terminal Rotation (Unresolved Kept) & Write Guard
// ---------------------------------------------------------------------------
test('S7. Active live trade does not block shadow capture; >300 terminal rotates to archive while preserving unresolved; write guard honored', async () => {
  globalThis.fetch = buildHealthyFetchMock() as typeof fetch;
  setGeminiEvaluatorOverrideForTest(async () => null);

  const port = 3492;
  await startServer({ port, skipVite: true, skipInitialCycle: true, registerSignals: false });

  // Open an active live trade via POST /api/alerts
  const alertRes = await fetch(`http://127.0.0.1:${port}/api/alerts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      signal: 'LONG',
      market: 'FUTURES',
      entry: 780,
      stopLoss: 765,
      tp1: 800,
      tp2: 820,
      tp3: 845,
      score: 88,
      candleTimestamp: Date.now() - FIFTEEN_MIN_MS,
      forwardToTelegram: false,
    }),
  });
  assert.equal(alertRes.status, 201);
  const tradesBefore = await (await fetch(`http://127.0.0.1:${port}/api/trades`)).json();
  assert.ok(tradesBefore.activeTrade !== null);

  // Run autonomous cycle while activeTrade is open -> shadow still records SPOT & FUTURES with hadActiveLiveTradeAtCapture=true
  await runAutonomousCycle();
  const obsBody = (await (
    await fetch(`http://127.0.0.1:${port}/api/shadow/observations?market=ALL`)
  ).json()) as { observations: ShadowObservationRecord[]; count: number };
  assert.equal(obsBody.count, 2);
  assert.ok(obsBody.observations.every((r) => r.hadActiveLiveTradeAtCapture === true));

  // Active live trade & tradesHistory remain completely unaltered by shadow recording
  const tradesAfter = await (await fetch(`http://127.0.0.1:${port}/api/trades`)).json();
  assert.equal(tradesAfter.activeTrade.id, tradesBefore.activeTrade.id);
  assert.deepEqual(tradesAfter.tradesHistory, tradesBefore.tradesHistory);
  assert.deepEqual(tradesAfter.performance, tradesBefore.performance);

  // Terminal retention > 300 rotates terminal rows into shadow_archive.jsonl without ever dropping unresolved rows
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-rot-'));
  const storePath = path.join(tmpDir, 'shadow_observations.json');
  const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');
  try {
    const manager = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const t0 = Date.UTC(2026, 11, 10, 0, 0, 0, 0);

    // Seed 2 ACTIVE observations (filled on bar 1, SL=50 / TP1=150 untouched for < 48h)
    const unresolvedBar = barAt(t0, 0, 100.5, 101.0, 100.2, 100.6);
    manager.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: unresolvedBar,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'WATCH', entryOptimal: 100.0, entryLow: 99.5, entryHigh: 100.5, stopLoss: 50, tp1: 150, tp2: 200, tp3: 250 }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'WATCH', entryOptimal: 100.0, entryLow: 99.5, entryHigh: 100.5, stopLoss: 50, tp1: 150, tp2: 200, tp3: 250 }),
        closedRaw15m: [unresolvedBar],
      })
    );
    // Bar 1 touches entryOptimal=100.0 -> transitions to ACTIVE; then generate 160 bars * 2 markets = 320 terminal NO_TRADE_SKIPPED records (< 192-bar 48h horizon)
    const fillBar = barAt(t0, 1, 100.5, 101.0, 99.8, 100.6);
    manager.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: fillBar,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
        closedRaw15m: [fillBar],
      })
    );

    for (let i = 2; i <= 160; i++) {
      const c = barAt(t0, i, 100.5, 101.0, 100.2, 100.6);
      manager.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: c,
          futuresPlan: makePlanFixture({
            market: 'FUTURES',
            direction: 'NO_TRADE',
            opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED',
          }),
          spotPlan: makePlanFixture({
            market: 'SPOT',
            direction: 'NO_TRADE',
            opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED',
          }),
          closedRaw15m: [c],
        })
      );
    }

    const st = manager.getStateSnapshotForTest();
    assert.equal(st.activeCount, 2, 'Unresolved ACTIVE SPOT & FUTURES records must never be silently dropped');
    assert.equal(st.terminalCount, 300, 'Terminal buffer capped at 300');
    assert.equal(st.archivedTerminalCount, 20, 'Overflow 20 terminal records rotated to archive');
    assert.ok(fs.existsSync(archivePath));
    const archiveLines = fs.readFileSync(archivePath, 'utf-8').trim().split('\n').filter(Boolean);
    assert.equal(archiveLines.length, 20);

    // ZECPULSE_DISABLE_JOURNAL_WRITE=1 suppresses disk writes on default-configured manager
    const guardedStore = path.join(tmpDir, 'guarded_shadow.json');
    const guardedArchive = path.join(tmpDir, 'guarded_archive.jsonl');
    const guardedManager = new ShadowObserverManager({ storePath: guardedStore, archivePath: guardedArchive });
    guardedManager.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: barAt(t0, 0, 100.5, 101.0, 100.2, 100.6),
        closedRaw15m: [barAt(t0, 0, 100.5, 101.0, 100.2, 100.6)],
      })
    );
    assert.equal(fs.existsSync(guardedStore), false, 'Write guard must prevent creating shadow store file');
    assert.equal(fs.existsSync(guardedArchive), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. Quarter-Hour :00–:15s Boundary Recording & Skip-Reason Taxonomy
// ---------------------------------------------------------------------------
test('S8. Deterministic :00-:15s boundary recording via single skew gate and accurate skip-reason taxonomy', async () => {
  const boundaryMs = Date.UTC(2026, 11, 16, 12, 30, 3, 0); // 12:30:03Z (3s after 12:15..12:29:59.999 closed!)
  const realDateNow = Date.now;
  Date.now = () => boundaryMs;

  try {
    globalThis.fetch = buildHealthyFetchMock() as typeof fetch;
    setGeminiEvaluatorOverrideForTest(async () => null);

    const port = 3493;
    await startServer({ port, skipVite: true, skipInitialCycle: true, registerSignals: false });

    // Full server cycle at :30:03Z -> closedSpot15m & latestClosed15m already cleared server skew gate
    await runAutonomousCycle();
    const st = getShadowStateForTest();
    assert.equal(st.activeCount + st.terminalCount, 2, 'First valid cycle at :03s after 15m boundary must record SPOT & FUTURES');

    // Direct manager checks: distinguish NON_BINANCE_CANDLE_PROVIDER vs CANDLE_NOT_CONFIRMED_CLOSED vs candlesAlreadySkewConfirmed
    const mgr = new ShadowObserverManager({ disableWrite: true });
    const barOpen = Date.UTC(2026, 11, 16, 12, 15, 0, 0);
    const closedBar = barAt(barOpen, 0, 100.5, 101.0, 100.2, 100.6, 'BINANCE');
    const ccBar = barAt(barOpen, 0, 100.5, 101.0, 100.2, 100.6, 'CRYPTOCOMPARE');

    // Without candlesAlreadySkewConfirmed, a bar closed 3s ago hits the manager's 15s skew guard -> CANDLE_NOT_CONFIRMED_CLOSED
    const rawUnconfirmed = mgr.processCycleSnapshotSync({
      ...makeSnapshotFixture({ signalCandle: closedBar, closedRaw15m: [closedBar] }),
      evalNow: boundaryMs,
      candlesAlreadySkewConfirmed: false,
    });
    assert.equal(rawUnconfirmed.recordedIds.length, 0);
    assert.equal(rawUnconfirmed.skippedReason, 'CANDLE_NOT_CONFIRMED_CLOSED');

    // CryptoCompare provider returns NON_BINANCE_CANDLE_PROVIDER cleanly
    const ccSkipped = mgr.processCycleSnapshotSync({
      ...makeSnapshotFixture({ signalCandle: ccBar, closedRaw15m: [ccBar] }),
      evalNow: boundaryMs,
      candlesAlreadySkewConfirmed: true,
    });
    assert.equal(ccSkipped.recordedIds.length, 0);
    assert.equal(ccSkipped.skippedReason, 'NON_BINANCE_CANDLE_PROVIDER');

    // With candlesAlreadySkewConfirmed: true (from server extractConfirmedClosedCandles), 12:30:03Z succeeds
    const prevBarOpen = barOpen - FIFTEEN_MIN_MS;
    const prevBar = barAt(prevBarOpen, 0, 100.5, 101.0, 100.2, 100.6, 'BINANCE');
    const evalMgr = new ShadowObserverManager({ disableWrite: true });
    evalMgr.processCycleSnapshotSync({
      ...makeSnapshotFixture({
        signalCandle: prevBar,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'WATCH', entryOptimal: 100.0 }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'WATCH', entryOptimal: 100.0 }),
        closedRaw15m: [prevBar],
      }),
      evalNow: barOpen + 20_000,
      candlesAlreadySkewConfirmed: true,
    });
    const fillBarAtBoundary = barAt(barOpen, 0, 100.5, 101.0, 99.8, 100.6, 'BINANCE');
    const confirmedBoundary = evalMgr.processCycleSnapshotSync({
      ...makeSnapshotFixture({
        signalCandle: fillBarAtBoundary,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 100.0 }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 100.0 }),
        closedRaw15m: [prevBar, fillBarAtBoundary],
      }),
      evalNow: boundaryMs,
      candlesAlreadySkewConfirmed: true,
    });
    assert.equal(confirmedBoundary.recordedIds.length, 2);
    assert.equal(confirmedBoundary.evaluatedCount, 2, 'Active prior observations must also evaluate at :00-:15s when server already confirmed closed candle');
  } finally {
    Date.now = realDateNow;
  }
});

// ---------------------------------------------------------------------------
// 9. Transactional Archive & Persistence Under Simulated Filesystem Failures
// ---------------------------------------------------------------------------
test('S9. Transactional persistence & archive failure recovery preserve overflow, archivedTerminalCount, unresolved, and clean temp files', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-tx-'));
  const storePath = path.join(tmpDir, 'shadow_observations.json');
  const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');

  const origAppendFileSync = fs.appendFileSync;
  const origWriteFileSync = fs.writeFileSync;

  try {
    const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const t0 = Date.UTC(2026, 11, 10, 0, 0, 0, 0);

    // Seed 2 ACTIVE observations + 150 bars * 2 = 300 terminal observations (fills buffer exactly to 300)
    const bar0 = barAt(t0, 0, 100.5, 101.0, 100.2, 100.6);
    mgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: bar0,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'WATCH', entryOptimal: 100.0, entryLow: 99.5, entryHigh: 100.5, stopLoss: 50, tp1: 150, tp2: 200, tp3: 250 }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'WATCH', entryOptimal: 100.0, entryLow: 99.5, entryHigh: 100.5, stopLoss: 50, tp1: 150, tp2: 200, tp3: 250 }),
        closedRaw15m: [bar0],
      })
    );
    const bar1 = barAt(t0, 1, 100.5, 101.0, 99.8, 100.6); // fills ACTIVE
    mgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: bar1,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
        closedRaw15m: [bar1],
      })
    );
    for (let i = 2; i <= 150; i++) {
      const c = barAt(t0, i, 100.5, 101.0, 100.2, 100.6);
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: c,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED' }),
          closedRaw15m: [c],
        })
      );
    }

    // Also create initial archive file before simulating append failure
    const bar151 = barAt(t0, 151, 100.5, 101.0, 100.2, 100.6);
    mgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: bar151,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
        closedRaw15m: [bar151],
      })
    );
    assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 2);

    // A) Simulate archive appendFileSync failure -> overflow MUST NOT be evicted & archivedTerminalCount stays 2
    fs.appendFileSync = (() => {
      throw new Error('SIMULATED_ENOSPC_ARCHIVE_APPEND');
    }) as typeof fs.appendFileSync;

    const bar152 = barAt(t0, 152, 100.5, 101.0, 100.2, 100.6);
    assert.throws(() => {
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: bar152,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'DEVELOPING' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'DEVELOPING' }),
          closedRaw15m: [bar152],
        })
      );
    }, /SIMULATED_ENOSPC_ARCHIVE_APPEND/);

    const duringArchiveErr = mgr.getStateSnapshotForTest();
    assert.equal(duringArchiveErr.archivedTerminalCount, 2, 'archivedTerminalCount must not increment on archive failure');
    assert.equal(duringArchiveErr.terminalCount, 300, 'Committed terminal window stays at 300 until atomic store commit succeeds (F3)');
    assert.equal(duringArchiveErr.pendingWalCommit?.terminalCount, 302, 'Overflow terminal rows retained inside pendingWalCommit until archival succeeds');
    assert.equal(duringArchiveErr.pendingWalCommit?.archivedTerminalCount, 2);
    assert.equal(mgr.getAllObservations().length, 302, 'Committed API readers stay aligned (2 active + 300 committed terminal)');
    assert.equal(mgr.getSummary().totalTerminalInMemory, 300);
    assert.equal(duringArchiveErr.activeCount, 2, 'Unresolved ACTIVE rows untouched');

    // Restore appendFileSync and run a no-new-record cycle -> dirtyPersist flushes pending overflow cleanly!
    fs.appendFileSync = origAppendFileSync;
    mgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: bar152,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'DEVELOPING' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'DEVELOPING' }),
        closedRaw15m: [bar152],
      })
    );
    const afterArchiveRecover = mgr.getStateSnapshotForTest();
    assert.equal(afterArchiveRecover.archivedTerminalCount, 4);
    assert.equal(afterArchiveRecover.terminalCount, 300);

    // B) Simulate archive rotation failure when archive exceeds MAX_ARCHIVE_LINES -> existing archive untouched
    const existingArchiveLines = Array.from({ length: MAX_ARCHIVE_LINES }, (_, idx) =>
      makeCompactTerminalArchiveLine(idx, t0)
    ).join('\n') + '\n';
    fs.writeFileSync(archivePath, existingArchiveLines, 'utf-8');

    fs.writeFileSync = ((filePath: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (String(filePath).includes('shadow_archive.jsonl.tmp.')) {
        throw new Error('SIMULATED_ARCHIVE_ROTATION_FAIL');
      }
      return origWriteFileSync(filePath, data, opts);
    }) as typeof fs.writeFileSync;

    const bar153 = barAt(t0, 153, 100.5, 101.0, 100.2, 100.6);
    assert.throws(() => {
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: bar153,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
          closedRaw15m: [bar153],
        })
      );
    }, /SIMULATED_ARCHIVE_ROTATION_FAIL/);

    assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 4);
    assert.equal(mgr.getStateSnapshotForTest().terminalCount, 300, 'Committed terminal window remains 300 on post-WAL archive rotation failure (F3)');
    assert.equal(mgr.getStateSnapshotForTest().pendingWalCommit?.terminalCount, 302);
    // Original archive intact on disk
    assert.equal(fs.readFileSync(archivePath, 'utf-8').trim().split('\n').length, MAX_ARCHIVE_LINES);

    // Restore writeFileSync and verify rotation succeeds atomically on next cycle
    fs.writeFileSync = origWriteFileSync;
    mgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: bar153,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
        closedRaw15m: [bar153],
      })
    );
    assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 6);
    assert.equal(mgr.getStateSnapshotForTest().terminalCount, 300);
    assert.equal(
      fs.readFileSync(archivePath, 'utf-8').trim().split('\n').length,
      Math.floor(MAX_ARCHIVE_LINES * 0.8),
      'Atomic archive rotation trims cleanly to 80% of MAX_ARCHIVE_LINES'
    );

    // C) Simulate main-store writeFileSync failure after archive succeeds -> prior store untouched & overflow NOT double-archived on recovery
    const prevDiskStoreRaw = fs.readFileSync(storePath, 'utf-8');
    fs.writeFileSync = ((filePath: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (String(filePath).includes('shadow_observations.json.tmp.')) {
        throw new Error('SIMULATED_MAIN_STORE_FAIL');
      }
      return origWriteFileSync(filePath, data, opts);
    }) as typeof fs.writeFileSync;

    const bar154 = barAt(t0, 154, 100.5, 101.0, 100.2, 100.6);
    assert.throws(() => {
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: bar154,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'DEVELOPING' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'DEVELOPING' }),
          closedRaw15m: [bar154],
        })
      );
    }, /SIMULATED_MAIN_STORE_FAIL/);

    assert.equal(fs.readFileSync(storePath, 'utf-8'), prevDiskStoreRaw, 'Prior valid store must remain intact on temp write failure');
    assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 6, 'Committed archivedTerminalCount stays aligned with disk until store rename succeeds (F3)');
    assert.equal(mgr.getStateSnapshotForTest().pendingWalCommit?.archivedTerminalCount, 8);

    // Plant stale archive temp file + restore writeFileSync -> recovery flushes store once without double-archiving + loadFromDisk cleans both tmp types
    fs.writeFileSync = origWriteFileSync;
    const staleArchiveTmp = `${archivePath}.tmp.99999.123`;
    fs.writeFileSync(staleArchiveTmp, 'stale', 'utf-8');
    mgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: bar154,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'DEVELOPING' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'DEVELOPING' }),
        closedRaw15m: [bar154],
      })
    );
    assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 8, 'Overflow must not be archived twice after main store recovery');

    const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const loadRes = reloaded.loadFromDisk();
    assert.equal(loadRes.loaded, true);
    assert.equal(fs.existsSync(staleArchiveTmp), false, 'loadFromDisk must clean stale archive temp files');
    assert.equal(reloaded.getStateSnapshotForTest().activeCount, 2);
    // S9B seeds valid terminal records (4000 retained after rotation) plus 2 overflow records from S9C;
    // reload reconciles archivedTerminalCount up to the 4002 valid terminal IDs present in shadow_archive.jsonl.
    const expectedRetainedValid = Math.floor(MAX_ARCHIVE_LINES * 0.8) + 2;
    assert.equal(reloaded.getStateSnapshotForTest().archivedTerminalCount, expectedRetainedValid);
    assert.equal(reloaded.getStateSnapshotForTest().retainedArchivedCount, expectedRetainedValid);
  } finally {
    fs.appendFileSync = origAppendFileSync;
    fs.writeFileSync = origWriteFileSync;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 10. Post-Enqueue Snapshot Immutability & Concurrent Enqueue Ordering + Queue Isolation
// ---------------------------------------------------------------------------
test('S10. Enqueue deep-clones snapshot against post-enqueue mutation and preserves FIFO ordering across queue errors', async () => {
  const mgr = new ShadowObserverManager({ disableWrite: true });
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
  const c0 = barAt(t0, 0, 100.5, 101.0, 100.2, 100.6);
  const c1 = barAt(t0, 1, 100.6, 101.2, 100.3, 100.9);

  const snap0 = makeSnapshotFixture({
    signalCandle: c0,
    futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'WATCH', entryOptimal: 100.0 }),
    spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'WATCH', entryOptimal: 100.0 }),
    closedRaw15m: [c0],
  });
  const snap1 = makeSnapshotFixture({
    signalCandle: c1,
    futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 100.5 }),
    spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 100.5 }),
    closedRaw15m: [c0, c1],
  });

  // Concurrently enqueue snap0 and snap1 WITHOUT awaiting snap0 first, then mutate snap0 synchronously!
  const p0 = mgr.enqueueProcessCycleSnapshot(snap0);
  snap0.zecRadar.futuresPlan.opportunityState = 'INVALIDATED';
  snap0.zecRadar.futuresPlan.entryZone.optimal = 9999;
  snap0.closedRaw15m.length = 0;

  // Enqueue a failing task in between by throwing from a custom stopping callback? Better: enqueue normal snap1 after snap0
  const p1 = mgr.enqueueProcessCycleSnapshot(snap1);
  const [r0, r1] = await Promise.all([p0, p1]);

  assert.equal(r0.recordedIds.length, 2);
  assert.equal(r1.recordedIds.length, 2);

  const all = mgr.getAllObservations();
  const rec0Fut = all.find((r) => r.candleOpenTs === c0.timestamp && r.market === 'FUTURES')!;
  assert.equal(rec0Fut.opportunityStateAtCapture, 'WATCH', 'Post-enqueue mutation must not alter queued state');
  assert.equal(rec0Fut.frozenPlan.entryOptimal, 100.0, 'Post-enqueue mutation must not alter queued entryOptimal');
  assert.equal(rec0Fut.population, 'COUNTERFACTUAL');

  // Verify observable queue failure does not poison subsequent concurrent enqueues
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-qerr-'));
  const origWriteFileSync = fs.writeFileSync;
  try {
    const qMgr = new ShadowObserverManager({
      storePath: path.join(tmpDir, 'shadow.json'),
      archivePath: path.join(tmpDir, 'archive.jsonl'),
      disableWrite: false,
    });
    let failCount = 0;
    fs.writeFileSync = ((filePath: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
      if (String(filePath).includes('shadow.json.tmp.') && failCount === 0) {
        failCount += 1;
        throw new Error('SIMULATED_QUEUE_WRITE_ERROR');
      }
      return origWriteFileSync(filePath, data, opts);
    }) as typeof fs.writeFileSync;

    const errPromise = qMgr.enqueueProcessCycleSnapshot(
      makeSnapshotFixture({
        signalCandle: c0,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'WATCH' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'WATCH' }),
        closedRaw15m: [c0],
      })
    );
    const okPromise = qMgr.enqueueProcessCycleSnapshot(
      makeSnapshotFixture({
        signalCandle: c1,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'CONFIRMED' }),
        closedRaw15m: [c0, c1],
      })
    );
    await assert.rejects(errPromise, /SIMULATED_QUEUE_WRITE_ERROR/);
    const okRes = await okPromise;
    assert.equal(okRes.recordedIds.length, 2, 'Queue must remain operational after an observed task rejection');
  } finally {
    fs.writeFileSync = origWriteFileSync;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 11. SPOT Per-Market Block Attribution & ADX Decimal Normalization
// ---------------------------------------------------------------------------
test('S11. SPOT keeps independent per-market blocking reasons; ADX decimal drift does not inflate BLOCKED count', () => {
  const mgr = new ShadowObserverManager({ disableWrite: true });
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);

  const c0 = barAt(t0, 0, 100.5, 101.0, 100.2, 100.6);
  const snap0 = makeSnapshotFixture({
    signalCandle: c0,
    futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' }),
    spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'BLOCKED' }),
    closedRaw15m: [c0],
  });
  // Inject a triggered Spot CVD invalidation condition & Spot-only RR failure
  snap0.spotCvdObserved = true;
  snap0.zecRadar.spotPlan.riskReward.acceptable = false;
  snap0.zecRadar.spotPlan.invalidationConditions = [
    { label: 'تدهور تدفق السيولة (CVD & Whales)', triggered: true, detail: 'Spot CVD سلبي' },
  ];
  snap0.zecRadar.fourAxes.executionEligibility.eligible = true;
  snap0.zecRadar.fourAxes.executionEligibility.blockingReasons = ['FUTURES_ONLY_REASON_MUST_NOT_LEAK_TO_SPOT'];

  mgr.processCycleSnapshotSync(snap0);
  const spot0 = mgr.getAllObservations().find((r) => r.market === 'SPOT')!;
  assert.ok(spot0.blockingReasonsAtCapture.some((r) => r.includes('العائد للمخاطرة الصافي')));
  assert.ok(spot0.blockingReasonsAtCapture.some((r) => r.includes('Spot CVD')));
  assert.ok(!spot0.blockingReasonsAtCapture.includes('FUTURES_ONLY_REASON_MUST_NOT_LEAK_TO_SPOT'));

  // ADX decimal normalization check
  assert.equal(
    normalizeBlockingSignature(['بيئة التذبذب غير مؤهلة (NORMAL · ADX 14.2)']),
    normalizeBlockingSignature(['بيئة التذبذب غير مؤهلة (NORMAL · ADX 14.3)'])
  );

  // Two consecutive BLOCKED candles with ADX 14.2 vs 14.3 must NOT trigger false BLOCK_REASON_CHANGE
  const mgrBlock = new ShadowObserverManager({ disableWrite: true });
  const b0 = barAt(t0, 0, 100.5, 101.0, 100.2, 100.6);
  const sA = makeSnapshotFixture({
    signalCandle: b0,
    futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'BLOCKED' }),
    spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'BLOCKED' }),
    closedRaw15m: [b0],
  });
  sA.hardFilter.passed = false;
  sA.hardFilter.adxPass = false;
  sA.hardFilter.blockedReason = 'ADX = 14.2 < 18';
  sA.zecRadar.fourAxes.executionEligibility.eligible = false;
  sA.zecRadar.fourAxes.executionEligibility.blockingReasons = ['ADX = 14.2 < 18'];
  mgrBlock.processCycleSnapshotSync(sA);

  const b1 = barAt(t0, 1, 100.5, 101.0, 100.2, 100.6);
  const sB = makeSnapshotFixture({
    signalCandle: b1,
    futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'BLOCKED' }),
    spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'BLOCKED' }),
    closedRaw15m: [b0, b1],
  });
  sB.hardFilter.passed = false;
  sB.hardFilter.adxPass = false;
  sB.hardFilter.blockedReason = 'ADX = 14.3 < 18';
  sB.zecRadar.fourAxes.executionEligibility.eligible = false;
  sB.zecRadar.fourAxes.executionEligibility.blockingReasons = ['ADX = 14.3 < 18'];
  const resB = mgrBlock.processCycleSnapshotSync(sB);
  assert.equal(resB.recordedIds.length, 0, 'ADX decimal jitter 14.2 -> 14.3 must not inflate BLOCKED count');

  // Genuine new blocking reason (Fake Breakout) DOES trigger BLOCK_REASON_CHANGE
  const b2 = barAt(t0, 2, 100.5, 101.0, 100.2, 100.6);
  const sC = makeSnapshotFixture({
    signalCandle: b2,
    futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'BLOCKED' }),
    spotPlan: makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'BLOCKED' }),
    closedRaw15m: [b0, b1, b2],
  });
  sC.hardFilter.passed = false;
  sC.hardFilter.blockedReason = 'ADX = 14.3 < 18';
  sC.zecRadar.fourAxes.executionEligibility.eligible = false;
  sC.zecRadar.fourAxes.executionEligibility.blockingReasons = [
    'ADX = 14.3 < 18',
    'رُصد اختراق كاذب (Fake Breakout) — إلغاء صلاحية الدخول',
  ];
  sC.zecRadar.spotPlan.invalidationConditions = [
    { label: 'فشل تأكيد الاختراق (Fake Breakout)', triggered: true, detail: 'Sweep مضاد' },
  ];
  const resC = mgrBlock.processCycleSnapshotSync(sC);
  assert.equal(resC.recordedIds.length, 2, 'Genuine new block reason must emit BLOCK_REASON_CHANGE for both FUTURES and SPOT');
});

// ---------------------------------------------------------------------------
// 12. CryptoCompare Outage -> Binance Recovery, Post-Fill GAP_THROUGH_STOP, Restart Non-Replay & G3 MAE Integrity
// ---------------------------------------------------------------------------
test('S12. CryptoCompare outage->Binance recovery, post-fill GAP_THROUGH_STOP, restart non-replay, and dual-model MAE integrity', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);

  // A) CryptoCompare outage followed by Binance recovery (pauses cleanly, catches up without false INCOMPLETE_DATA)
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s12-'));
  const storePath = path.join(tmpDir, 'shadow_observations.json');
  const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');
  try {
    const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const bar0 = barAt(t0, 0, 100.5, 101.0, 100.2, 100.6, 'BINANCE');
    mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: bar0, closedRaw15m: [bar0] }));

    // Outage bar 1 comes from CryptoCompare -> skipped without corrupting or marking INCOMPLETE_DATA
    const cc1 = barAt(t0, 1, 100.5, 101.0, 99.8, 100.4, 'CRYPTOCOMPARE');
    const outageRes = mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: cc1, closedRaw15m: [bar0, cc1] }));
    assert.equal(outageRes.skippedReason, 'NON_BINANCE_CANDLE_PROVIDER');
    assert.equal(mgr.getAllObservations()[0].structuralOutcome.status, 'PENDING_ENTRY');

    // Recovery at bar 2 with Binance returning [bar0, bar1, bar2] -> catches up cleanly!
    const bn1 = barAt(t0, 1, 100.5, 101.0, 99.8, 100.4, 'BINANCE');
    const bn2 = barAt(t0, 2, 100.4, 103.5, 100.2, 103.2, 'BINANCE');
    const recRes = mgr.processCycleSnapshotSync(
      makeSnapshotFixture({ signalCandle: bn2, closedRaw15m: [bar0, bn1, bn2] })
    );
    assert.equal(recRes.evaluatedCount, 2);

    // B) Restart recovery without replaying already evaluated candle (bar 1 & bar 2 already evaluated!)
    const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    restarted.loadFromDisk();
    const bar0AfterRestart = restarted
      .getAllObservations()
      .find((r) => r.candleOpenTs === bar0.timestamp && r.market === 'FUTURES')!;
    assert.equal(bar0AfterRestart.evaluationProgress.candlesEvaluated, 2);
    const bn2Rebaseline = restarted
      .getAllObservations()
      .find((r) => r.candleOpenTs === bn2.timestamp && r.market === 'FUTURES');
    assert.equal(bn2Rebaseline?.transitionReason, 'POST_GAP_REBASELINE');
    assert.equal(restarted.getDataGaps()[0]?.reason, 'NON_BINANCE_PROVIDER_INTERRUPTION');

    // Re-presenting [bar0, bar1, bar2] + new bar3 -> bar1 & bar2 MUST NOT replay (candlesEvaluated becomes 3, NOT 5!)
    const bn3 = barAt(t0, 3, 103.2, 103.8, 102.5, 102.9, 'BINANCE');
    restarted.processCycleSnapshotSync(
      makeSnapshotFixture({ signalCandle: bn3, closedRaw15m: [bar0, bn1, bn2, bn3] })
    );
    const afterRestartObs = restarted.getAllObservations().find((r) => r.candleOpenTs === bar0.timestamp && r.market === 'FUTURES')!;
    assert.equal(afterRestartObs.evaluationProgress.candlesEvaluated, 3, 'Restart must not replay already-evaluated candles');
    assert.equal(afterRestartObs.evaluationProgress.lastEvaluatedCandleOpenTs, bn3.timestamp);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // C) Post-fill GAP_THROUGH_STOP for ACTIVE (INITIAL_SL), TP1_HIT (BREAKEVEN), and PROFIT_LOCK_0_5R
  const cleanLongFill = barAt(t0, 1, 101.0, 101.2, 99.8, 100.5);
  const cleanShortFill = barAt(t0, 1, 99.0, 100.2, 98.8, 99.5);

  // ACTIVE gap below SL (open = 96.0 -> -2.0R)
  const gapActiveL = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    cleanLongFill,
    barAt(t0, 2, 96.0, 100.5, 95.8, 99.0),
  ]);
  assert.equal(gapActiveL.structuralOutcome.status, 'STOPPED_OUT');
  assert.equal(gapActiveL.structuralOutcome.exitPrice, 96.0);
  assert.equal(gapActiveL.structuralOutcome.realizedR, -2.0);
  assert.equal(gapActiveL.managedOutcome.status, 'STOPPED_OUT');
  assert.equal(gapActiveL.managedOutcome.realizedR, -2.0);
  assert.ok(gapActiveL.evaluationProgress.ambiguities.some((a) => a.code === 'GAP_THROUGH_STOP' && a.model === 'MANAGED'));

  // TP1_HIT gap through BE (SHORT: fill=100, SL=102, TP1=97; bar 2 hits TP1 cleanly, bar 3 gaps to 101 -> >BE (100), <SL (102))
  const gapBeS = evaluateObservationOnCandles(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), [
    cleanShortFill,
    barAt(t0, 2, 99.4, 99.6, 96.6, 97.1), // promotes to TP1_HIT (BE=100)
    barAt(t0, 3, 101.0, 101.2, 99.8, 100.5), // gap through BE (100) at 101 (-0.5R!), while structural (SL=102) stays ACTIVE!
  ]);
  assert.equal(gapBeS.managedOutcome.status, 'BREAKEVEN_EXIT');
  assert.equal(gapBeS.managedOutcome.exitPrice, 101.0);
  assert.equal(gapBeS.managedOutcome.realizedR, -0.5);
  assert.equal(gapBeS.structuralOutcome.status, 'ACTIVE');

  // PROFIT_LOCK_0_5R gap through +0.5R floor (LONG: floor=101, bar 3 arms +0.5R without pulling back, bar 4 gaps to 100.6 (+0.3R))
  const gapTrailL = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    cleanLongFill,
    barAt(t0, 2, 100.6, 103.4, 100.4, 103.1), // promotes to TP1_HIT
    barAt(t0, 3, 103.1, 104.5, 102.8, 104.2), // reaches +2.0R (104), closes > 101 -> arms PROFIT_LOCK_0_5R (101)
    barAt(t0, 4, 100.6, 101.5, 100.2, 101.0), // gaps below 101 floor to 100.6 (+0.3R)
  ]);
  assert.equal(gapTrailL.managedOutcome.status, 'TRAILING_STOP_WIN');
  assert.equal(gapTrailL.managedOutcome.exitPrice, 100.6);
  assert.equal(gapTrailL.managedOutcome.realizedR, 0.3);

  // D) Dual-model MAE integrity on G3-L (managed closes CLOSED_TP2 at open 106.5; structural drops to low 97.5 <= SL 98)
  const g3Mae = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    cleanLongFill,
    barAt(t0, 2, 106.5, 111.0, 97.5, 108.0),
  ]);
  assert.equal(g3Mae.managedOutcome.status, 'CLOSED_TP2');
  assert.equal(g3Mae.managedOutcome.realizedR, 3.0);
  assert.equal(g3Mae.structuralOutcome.status, 'STOPPED_OUT');
  assert.equal(g3Mae.structuralOutcome.realizedR, -1.0);
  assert.equal(g3Mae.evaluationProgress.maePrice, 97.5, 'Shared MAE must capture intrabar low when structural stays live past t=0');
  assert.equal(g3Mae.evaluationProgress.maeR, -1.25);

  // When BOTH models close at open (G2-L open >= tp3), post-close intrabar extremes MUST NOT pollute MAE
  const g2BothAtOpen = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    cleanLongFill, // low = 99.8 -> mae = -0.1R
    barAt(t0, 2, 111.0, 112.0, 96.0, 96.5), // both close TP3 at t=0 (111.0)
  ]);
  assert.equal(g2BothAtOpen.managedOutcome.status, 'CLOSED_TP3');
  assert.equal(g2BothAtOpen.structuralOutcome.status, 'CLOSED_TP3');
  assert.equal(g2BothAtOpen.evaluationProgress.maePrice, 99.8, 'Post-close candle range must not corrupt MAE when both models closed at open');
});

// ---------------------------------------------------------------------------
// 13. Phase 3.4.2.3 — Crash-Recovery Reconciliation (Archive -> Store Fail -> Restart -> Retry) & Partial Archive Repair
// ---------------------------------------------------------------------------
test('S13. Archive-before-store crash recovery (WAL intact, pre-commit WAL, and no-WAL) prevents duplicates and preserves new records', () => {
  const t0 = Date.UTC(2026, 10, 1, 0, 0, 0, 0);

  const seedFullTerminalWindow = (mgr: ShadowObserverManager, startIdx: number, countBars: number) => {
    for (let i = 0; i < countBars; i++) {
      const idx = startIdx + i;
      const c = barAt(t0, idx, 100.5, 101.0, 100.2, 100.6);
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: c,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED' }),
          closedRaw15m: [c],
        })
      );
    }
  };

  // A) Archive succeeds, post-archive WAL succeeds, main-store fails -> fresh instance restarts -> retries cleanly (no duplicates, no lost records)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s13a-'));
    const storePath = path.join(tmpDir, 'shadow_observations.json');
    const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');
    const origWriteFileSync = fs.writeFileSync;
    try {
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      seedFullTerminalWindow(mgr, 0, 150); // 300 terminal records
      assert.equal(mgr.getStateSnapshotForTest().terminalCount, 300);

      fs.writeFileSync = ((filePath: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
        if (String(filePath).includes('shadow_observations.json.tmp.')) {
          throw new Error('CRASH_ON_MAIN_STORE_WRITE');
        }
        return origWriteFileSync(filePath, data, opts);
      }) as typeof fs.writeFileSync;

      const bar150 = barAt(t0, 150, 100.5, 101.0, 100.2, 100.6);
      assert.throws(() => {
        mgr.processCycleSnapshotSync(
          makeSnapshotFixture({
            signalCandle: bar150,
            futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' }),
            spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
            closedRaw15m: [bar150],
          })
        );
      }, /CRASH_ON_MAIN_STORE_WRITE/);

      // Restore fs and simulate full process restart with a brand-new manager
      fs.writeFileSync = origWriteFileSync;
      const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const loadRes = restarted.loadFromDisk();
      assert.equal(loadRes.loaded, true);
      assert.equal(loadRes.recoveredFromWal, true);
      const st = restarted.getStateSnapshotForTest();
      assert.equal(st.activeCount, 1, 'Newly created active observation must survive crash via WAL');
      assert.equal(st.terminalCount, 300);
      assert.equal(st.archivedTerminalCount, 1);
      assert.equal(st.retainedArchivedCount, 1);

      // Re-run bar150 -> flushes store & unlinks WAL without duplicating archive entry or re-creating bar150
      const retryRes = restarted.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: bar150,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
          closedRaw15m: [bar150],
        })
      );
      assert.equal(retryRes.recordedIds.length, 0);
      assert.equal(fs.existsSync(`${storePath}.wal.json`), false, 'WAL must be removed after clean retry commit');
      const archLines = fs.readFileSync(archivePath, 'utf-8').trim().split('\n').filter(Boolean);
      const archIds = archLines.map((l) => JSON.parse(l).id);
      assert.equal(archIds.length, 1);
      assert.equal(new Set(archIds).size, 1);
    } finally {
      fs.writeFileSync = origWriteFileSync;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // B) Crash AFTER pre-commit WAL + archive write, BEFORE post-archive WAL update & main-store write
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s13b-'));
    const storePath = path.join(tmpDir, 'shadow_observations.json');
    const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');
    const origWriteFileSync = fs.writeFileSync;
    try {
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      seedFullTerminalWindow(mgr, 0, 150);

      let walWrites = 0;
      fs.writeFileSync = ((filePath: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
        const p = String(filePath);
        if (p.includes('shadow_observations.json.wal.json.tmp.')) {
          walWrites += 1;
          if (walWrites >= 2) throw new Error('FAIL_POST_ARCHIVE_WAL');
        }
        if (p.includes('shadow_observations.json.tmp.')) {
          throw new Error('FAIL_MAIN_STORE');
        }
        return origWriteFileSync(filePath, data, opts);
      }) as typeof fs.writeFileSync;

      const bar150 = barAt(t0, 150, 100.5, 101.0, 100.2, 100.6);
      assert.throws(() => {
        mgr.processCycleSnapshotSync(
          makeSnapshotFixture({
            signalCandle: bar150,
            futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
            spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
            closedRaw15m: [bar150],
          })
        );
      }, /FAIL_MAIN_STORE/);

      fs.writeFileSync = origWriteFileSync;
      const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const loadRes = restarted.loadFromDisk();
      assert.equal(loadRes.loaded, true);
      assert.equal(loadRes.recoveredFromWal, true);
      assert.equal(loadRes.deduplicatedCount, 2, 'Two already-archived overflow IDs must be reconciled out of pre-commit WAL');
      const st = restarted.getStateSnapshotForTest();
      assert.equal(st.terminalCount, 300);
      assert.equal(st.archivedTerminalCount, 2);
      assert.equal(st.retainedArchivedCount, 2);
      assert.ok(st.recentTerminalObservations.some((r) => r.candleOpenTs === bar150.timestamp));

      // Replay + archive check -> zero duplicate IDs anywhere
      const archIds = fs.readFileSync(archivePath, 'utf-8').trim().split('\n').map((l) => JSON.parse(l).id);
      const memIds = new Set(st.recentTerminalObservations.map((r) => r.id));
      assert.equal(new Set(archIds).size, 2);
      for (const id of archIds) {
        assert.equal(memIds.has(id), false, `Archived ID ${id} must not remain duplicated in memory`);
      }
    } finally {
      fs.writeFileSync = origWriteFileSync;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // C) Partial archive write (truncated trailing JSON, no newline) + duplicate ID inside archive -> repaired & quarantined atomically
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s13c-'));
    const storePath = path.join(tmpDir, 'shadow_observations.json');
    const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');
    try {
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      seedFullTerminalWindow(mgr, 0, 151); // 2 archived records
      const cleanLines = fs.readFileSync(archivePath, 'utf-8').trim().split('\n');
      assert.equal(cleanLines.length, 2);

      // Inject duplicate line 0 + truncated corrupt trailing line with NO trailing newline
      fs.writeFileSync(
        archivePath,
        `${cleanLines[0]}\n${cleanLines[0]}\n${cleanLines[1]}\n{"schemaVersion":1,"id":"partial-trunc`,
        'utf-8'
      );

      const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const loadRes = restarted.loadFromDisk();
      assert.equal(loadRes.loaded, true);
      assert.equal(loadRes.repairedArchiveLines, 2, '1 corrupt truncated line + 1 duplicate ID repaired');
      const repairedRaw = fs.readFileSync(archivePath, 'utf-8');
      assert.ok(repairedRaw.endsWith('\n'), 'Repaired archive must end with trailing newline');
      const repairedLines = repairedRaw.trim().split('\n');
      assert.equal(repairedLines.length, 2);
      assert.ok(
        fs.readdirSync(tmpDir).some((f) => f.includes('shadow_archive.jsonl.corrupt.')),
        'Corrupt archive line must be quarantined, not silently dropped'
      );
      assert.equal(restarted.getStateSnapshotForTest().retainedArchivedCount, 2);
      assert.equal(restarted.getStateSnapshotForTest().archivedTerminalCount, 2);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // D) Both WAL and main-store writes fail while archive is writable -> pre-commit WAL fails closed BEFORE archive append (zero split, zero lost committed records)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s13d-'));
    const storePath = path.join(tmpDir, 'shadow_observations.json');
    const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');
    const origWriteFileSync = fs.writeFileSync;
    const origAppendFileSync = fs.appendFileSync;
    let archiveWriteCalls = 0;
    try {
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      seedFullTerminalWindow(mgr, 0, 150);

      fs.writeFileSync = ((filePath: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
        const p = String(filePath);
        if (p.includes('shadow_observations.json.wal.json.tmp.') || p.includes('shadow_observations.json.tmp.')) {
          throw new Error('FAIL_ALL_STORE_WRITES');
        }
        if (p.includes('shadow_archive.jsonl')) archiveWriteCalls += 1;
        return origWriteFileSync(filePath, data, opts);
      }) as typeof fs.writeFileSync;
      fs.appendFileSync = ((filePath: fs.PathOrFileDescriptor, data: string | Uint8Array, opts?: fs.WriteFileOptions) => {
        if (String(filePath) === archivePath) archiveWriteCalls += 1;
        return origAppendFileSync(filePath, data, opts);
      }) as typeof fs.appendFileSync;

      const bar150 = barAt(t0, 150, 100.5, 101.0, 100.2, 100.6);
      assert.throws(() => {
        mgr.processCycleSnapshotSync(
          makeSnapshotFixture({
            signalCandle: bar150,
            futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
            spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
            closedRaw15m: [bar150],
          })
        );
      }, /FAIL_ALL_STORE_WRITES/);

      fs.writeFileSync = origWriteFileSync;
      fs.appendFileSync = origAppendFileSync;
      assert.equal(archiveWriteCalls, 0, 'appendToArchive must NOT be called after pre-commit WAL failure');
      assert.equal(fs.existsSync(archivePath), false, 'Archive file must not be created when WAL fails closed');
      assert.equal(fs.existsSync(`${storePath}.wal.json`), false);
      // Pre-commit WAL failure keeps committed state at 300 and isolates the 302 staged rows in pendingCommit
      const stWalFail = mgr.getStateSnapshotForTest();
      assert.equal(stWalFail.terminalCount, 300);
      assert.equal(stWalFail.archivedTerminalCount, 0);
      assert.equal(stWalFail.pendingCycleCount, 1);
      assert.equal(stWalFail.pendingCommit?.terminalCount, 302);
      assert.equal(mgr.getAllObservations().length, 300);
      assert.equal(mgr.getSummary().totalTerminalInMemory, 300);

      // Fresh restart sees intact pre-transaction store (300 terminal, 0 archived — no 298/2 split)
      const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const loadRes = restarted.loadFromDisk();
      assert.equal(loadRes.loaded, true);
      assert.equal(loadRes.recoveredFromWal, false);
      assert.equal(loadRes.deduplicatedCount, 0);
      assert.equal(restarted.getStateSnapshotForTest().terminalCount, 300);
      assert.equal(restarted.getStateSnapshotForTest().archivedTerminalCount, 0);
      assert.equal(restarted.getStateSnapshotForTest().retainedArchivedCount, 0);
    } finally {
      fs.writeFileSync = origWriteFileSync;
      fs.appendFileSync = origAppendFileSync;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 14. Phase 3.4.2.3 — Archive Rotation (Write/Rename Failure, Byte & Line), Corrupt/Missing Store Recovery, Transient Read Error, Read-Only Startup
// ---------------------------------------------------------------------------
test('S14. Archive rotation boundaries, corrupt-store archive recovery, transient read errors, and strict read-only startup isolation', () => {
  const t0 = Date.UTC(2026, 10, 5, 0, 0, 0, 0);

  // A) Archive rotation renameSync failure -> original archive intact, tmp cleaned, overflow kept, then byte-based rotation enforces MAX_ARCHIVE_BYTES
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s14a-'));
    const storePath = path.join(tmpDir, 'shadow_observations.json');
    const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');
    const origRenameSync = fs.renameSync;
    try {
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      for (let i = 0; i < 150; i++) {
        const c = barAt(t0, i, 100.5, 101.0, 100.2, 100.6);
        mgr.processCycleSnapshotSync(
          makeSnapshotFixture({
            signalCandle: c,
            futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED' }),
            spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED' }),
            closedRaw15m: [c],
          })
        );
      }

      // Seed 6 valid terminal lines of ~1.2 MB each (= ~7.2 MB > 5 MB) so byte-based rotation enforces MAX_ARCHIVE_BYTES
      const pad = 'x'.repeat(1_200_000);
      const seededBig = Array.from({ length: 6 }, (_, i) => makeCompactTerminalArchiveLine(i, t0, pad)).join('\n') + '\n';
      fs.writeFileSync(archivePath, seededBig, 'utf-8');
      const beforeSize = fs.statSync(archivePath).size;

      fs.renameSync = ((oldPath: fs.PathLike, newPath: fs.PathLike) => {
        if (String(newPath) === archivePath && String(oldPath).includes('shadow_archive.jsonl.tmp.')) {
          throw new Error('SIMULATED_ARCHIVE_RENAME_FAIL');
        }
        return origRenameSync(oldPath, newPath);
      }) as typeof fs.renameSync;

      const bar150 = barAt(t0, 150, 100.5, 101.0, 100.2, 100.6);
      assert.throws(() => {
        mgr.processCycleSnapshotSync(
          makeSnapshotFixture({
            signalCandle: bar150,
            futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
            spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
            closedRaw15m: [bar150],
          })
        );
      }, /SIMULATED_ARCHIVE_RENAME_FAIL/);

      assert.equal(fs.statSync(archivePath).size, beforeSize, 'Archive must remain untouched when renameSync fails');
      assert.equal(
        fs.readdirSync(tmpDir).some((f) => f.includes('shadow_archive.jsonl.tmp.')),
        false,
        'Failed archive temp file must be cleaned up on rename failure'
      );
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 0);
      assert.equal(mgr.getStateSnapshotForTest().terminalCount, 300, 'Committed terminal window remains 300 on post-WAL archive rename failure (F3)');
      assert.equal(mgr.getStateSnapshotForTest().pendingWalCommit?.terminalCount, 302);

      // Restore renameSync -> byte-based rotation succeeds and enforces size <= MAX_ARCHIVE_BYTES
      fs.renameSync = origRenameSync;
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: bar150,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
          closedRaw15m: [bar150],
        })
      );
      const afterSize = fs.statSync(archivePath).size;
      assert.ok(afterSize <= MAX_ARCHIVE_BYTES, `Rotated archive (${afterSize} bytes) must be <= MAX_ARCHIVE_BYTES`);
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 2);
      assert.equal(mgr.getStateSnapshotForTest().terminalCount, 300);

      // Line-based rotation: 5000 compact valid terminal lines (~3.1 MB < 5 MB) + 2 new -> 4000 retained, cumulative stays cumulative
      const manyLines = Array.from({ length: MAX_ARCHIVE_LINES }, (_, idx) => makeCompactTerminalArchiveLine(idx, t0)).join('\n') + '\n';
      fs.writeFileSync(archivePath, manyLines, 'utf-8');
      const bar151 = barAt(t0, 151, 100.5, 101.0, 100.2, 100.6);
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: bar151,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
          closedRaw15m: [bar151],
        })
      );
      const lineCount = fs.readFileSync(archivePath, 'utf-8').trim().split('\n').length;
      assert.equal(lineCount, Math.floor(MAX_ARCHIVE_LINES * 0.8));
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 4);
      assert.equal(
        mgr.getStateSnapshotForTest().retainedArchivedCount,
        Math.floor(MAX_ARCHIVE_LINES * 0.8),
        'All 4000 retained lines are valid terminal ShadowObservationRecord rows'
      );
    } finally {
      fs.renameSync = origRenameSync;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // B) Corrupt/truncated main store with valid archive -> quarantine preserved, terminal archive rows recovered, subsequent reload & eviction do NOT strip or double-count
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s14b-'));
    const storePath = path.join(tmpDir, 'shadow_observations.json');
    const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');
    try {
      const archivedRows: ShadowObservationRecord[] = [];
      for (let i = 0; i < 4; i++) {
        const c = barAt(t0, i, 100, 101, 99, 100.5);
        const plan = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' });
        archivedRows.push(createShadowObservationRecord({
          plan,
          transitionReason: i === 0 ? 'INITIAL' : 'STATE_CHANGE',
          signalCandle: c,
          snapshot: makeSnapshotFixture({ signalCandle: c, futuresPlan: plan }),
        }));
      }
      fs.writeFileSync(archivePath, archivedRows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
      fs.writeFileSync(storePath, '{"schemaVersion":1,"activeObservations":[{"broken', 'utf-8');

      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const res = mgr.loadFromDisk();
      assert.equal(res.loaded, true);
      assert.equal(res.recoveredCorrupt, true);
      assert.equal(res.recoveredFromArchiveCount, 4);
      assert.equal(res.unresolvedRecoveryLimitation, true);
      assert.ok(fs.readdirSync(tmpDir).some((f) => f.includes('shadow_observations.json.corrupt.')));

      const sumAfterRecover = mgr.getSummary();
      assert.equal(sumAfterRecover.totalTerminalInMemory, 4);
      assert.equal(sumAfterRecover.archivedTerminalCount, 4);
      assert.equal(sumAfterRecover.retainedArchivedCount, 4);
      assert.equal(sumAfterRecover.recoveredArchivedInMemoryCount, 4);
      assert.equal(sumAfterRecover.includesArchivedInKpis, false);
      assert.equal(sumAfterRecover.includesRecoveredArchivedInKpis, true);
      assert.equal(sumAfterRecover.archiveRetentionScope?.archiveRecordsExcludedFromKpis, 0);

      // Flush to disk (triggers persistence of recoveredArchiveIds) and reload in a fresh manager
      const bar10 = barAt(t0, 10, 100.5, 101.0, 100.2, 100.6);
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: bar10,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'DEVELOPING' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'DEVELOPING' }),
          closedRaw15m: [bar10],
        })
      );
      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const res2 = reloaded.loadFromDisk();
      assert.equal(res2.loaded, true);
      assert.equal(res2.deduplicatedCount, 0, 'Recovered archive records tracked in recoveredArchiveIds must not be stripped on reload');
      assert.equal(reloaded.getStateSnapshotForTest().terminalCount, 6);
      assert.equal(reloaded.getStateSnapshotForTest().archivedTerminalCount, 4);

      // Re-push 298 more terminal records (total 304 -> oldest 4 evicted are the recovered archive rows!) -> NO duplicate archive lines & archivedTerminalCount stays 4!
      for (let i = 11; i < 11 + 149; i++) {
        const c = barAt(t0, i, 100.5, 101.0, 100.2, 100.6);
        reloaded.processCycleSnapshotSync(
          makeSnapshotFixture({
            signalCandle: c,
            futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED' }),
            spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED' }),
            closedRaw15m: [c],
          })
        );
      }
      assert.equal(reloaded.getStateSnapshotForTest().archivedTerminalCount, 4, 'Re-evicting recovered archive rows must not double-count');
      assert.equal(reloaded.getStateSnapshotForTest().recoveredArchivedInMemoryCount, 0);
      assert.equal(reloaded.getSummary().includesRecoveredArchivedInKpis, false);
      assert.equal(reloaded.getSummary().archiveRetentionScope?.archiveRecordsExcludedFromKpis, 4);
      assert.equal(fs.readFileSync(archivePath, 'utf-8').trim().split('\n').length, 4, 'No duplicate lines appended for already-archived records');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // C) Transient read error (EMFILE) -> never quarantines or resets existing in-memory state
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s14c-'));
    const storePath = path.join(tmpDir, 'shadow_observations.json');
    const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');
    const origReadFileSync = fs.readFileSync;
    try {
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const c0 = barAt(t0, 0, 100.5, 101.0, 100.2, 100.6);
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: c0, closedRaw15m: [c0] }));
      assert.equal(mgr.getAllObservations().length, 2);

      fs.readFileSync = ((filePath: fs.PathOrFileDescriptor, opts?: unknown) => {
        if (String(filePath) === storePath) {
          throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
        }
        return origReadFileSync(filePath, opts as BufferEncoding);
      }) as typeof fs.readFileSync;

      const errRes = mgr.loadFromDisk();
      assert.equal(errRes.loaded, false);
      assert.equal(errRes.readError, true);
      assert.equal(errRes.recoveredCorrupt, false);
      assert.equal(mgr.getAllObservations().length, 2, 'Transient read error must not reset in-memory state');
      assert.equal(fs.existsSync(storePath), true, 'Transient read error must not quarantine or delete store file');
      assert.equal(fs.readdirSync(tmpDir).some((f) => f.includes('.corrupt.')), false);

      // EACCES on archive read also preserves state without quarantining
      fs.writeFileSync(archivePath, '{"seed":1}\n', 'utf-8');
      fs.readFileSync = ((filePath: fs.PathOrFileDescriptor, opts?: unknown) => {
        if (String(filePath) === archivePath) {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
        }
        return origReadFileSync(filePath, opts as BufferEncoding);
      }) as typeof fs.readFileSync;
      const archErrRes = mgr.loadFromDisk();
      assert.equal(archErrRes.readError, true);
      assert.equal(archErrRes.loaded, false);
      assert.equal(mgr.getAllObservations().length, 2);
      assert.equal(fs.existsSync(archivePath), true);
    } finally {
      fs.readFileSync = origReadFileSync;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // D) Read-only startup preserves stale .tmp files and does not quarantine corrupt store or rewrite partial archive
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s14d-'));
    const storePath = path.join(tmpDir, 'shadow_observations.json');
    const archivePath = path.join(tmpDir, 'shadow_archive.jsonl');
    const walPath = `${storePath}.wal.json`;
    const tmpStore = `${storePath}.tmp.1234.1`;
    const tmpArchive = `${archivePath}.tmp.1234.2`;
    const tmpWal = `${walPath}.tmp.1234.3`;
    try {
      const partialArchive = '{"seed":1}\n{"truncated';
      fs.writeFileSync(storePath, '{corrupt', 'utf-8');
      fs.writeFileSync(walPath, '{corrupt-wal', 'utf-8');
      fs.writeFileSync(archivePath, partialArchive, 'utf-8');
      fs.writeFileSync(tmpStore, 'keep', 'utf-8');
      fs.writeFileSync(tmpArchive, 'keep', 'utf-8');
      fs.writeFileSync(tmpWal, 'keep', 'utf-8');

      // Explicit disableWrite: true
      const roMgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: true });
      const roRes = roMgr.loadFromDisk();
      assert.equal(roRes.recoveredCorrupt, true);
      assert.equal(fs.existsSync(tmpStore), true);
      assert.equal(fs.existsSync(tmpArchive), true);
      assert.equal(fs.existsSync(tmpWal), true);
      assert.equal(fs.existsSync(storePath), true);
      assert.equal(fs.existsSync(walPath), true);
      assert.equal(fs.readFileSync(archivePath, 'utf-8'), partialArchive);
      assert.equal(fs.readdirSync(tmpDir).some((f) => f.includes('.corrupt.')), false);

      // Env-based ZECPULSE_DISABLE_SHADOW_WRITE=1 (already set at top of test file)
      const envRoMgr = new ShadowObserverManager({ storePath, archivePath });
      envRoMgr.loadFromDisk();
      assert.equal(fs.existsSync(tmpStore), true);
      assert.equal(fs.existsSync(tmpArchive), true);
      assert.equal(fs.existsSync(tmpWal), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 15. Phase 3.4.2.3 — Complete Frozen Plan & Persisted-Record Validation (Creation, Reload, Eval Entry)
// ---------------------------------------------------------------------------
test('S15. Frozen plan and persisted-record validation catches all invalid geometry, friction, enum, active-state, and timestamp cases while preserving valid rebates and terminal INCOMPLETE_DATA', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
  const sig = barAt(t0, 0, 100, 101, 99, 100.5);
  const nextBar = barAt(t0, 1, 100.5, 101, 99.8, 100.2);

  const buildFromPlan = (plan: TradePlan, signalCandle: ShadowEvalCandle = sig) =>
    createShadowObservationRecord({
      plan,
      transitionReason: 'INITIAL',
      signalCandle,
      snapshot: makeSnapshotFixture({ signalCandle, futuresPlan: plan }),
    });

  // Valid LONG with negative finite fundingCostPct (rebate) MUST pass
  const rebatePlan = makePlanFixture({ direction: 'LONG' });
  rebatePlan.riskReward.fundingCostPct = -0.02;
  const rebateRec = buildFromPlan(rebatePlan);
  assert.equal(rebateRec.structuralOutcome.status, 'PENDING_ENTRY');
  assert.equal(isValidPersistedRecord(rebateRec), true);

  // Valid SHORT with valid invalidationLevel >= entryHigh MUST pass
  const validShort = buildFromPlan(makePlanFixture({ direction: 'SHORT' }));
  assert.equal(validShort.structuralOutcome.status, 'PENDING_ENTRY');
  assert.equal(isValidPersistedRecord(validShort), true);

  // 1-8. Creation-time invalid plans -> INCOMPLETE_DATA on both models
  const creationCases: Array<[string, () => TradePlan]> = [
    ['NaN price', () => makePlanFixture({ entryOptimal: Number.NaN })],
    ['Infinity price', () => makePlanFixture({ tp3: Number.POSITIVE_INFINITY })],
    ['Zero/negative price', () => makePlanFixture({ stopLoss: -1 })],
    ['entryLow > entryOptimal', () => makePlanFixture({ entryLow: 100.2, entryOptimal: 100.0, entryHigh: 100.5 })],
    ['entryOptimal > entryHigh', () => makePlanFixture({ entryLow: 99.5, entryOptimal: 100.8, entryHigh: 100.5 })],
    ['LONG invalidationLevel NaN', () => { const p = makePlanFixture({ direction: 'LONG' }); p.stopLoss.invalidationLevel = Number.NaN; return p; }],
    ['LONG invalidationLevel > entryLow', () => { const p = makePlanFixture({ direction: 'LONG', entryLow: 99.5, entryOptimal: 100.0 }); p.stopLoss.invalidationLevel = 99.7; return p; }],
    ['SHORT invalidationLevel < entryHigh', () => { const p = makePlanFixture({ direction: 'SHORT', entryHigh: 100.5, entryOptimal: 100.0 }); p.stopLoss.invalidationLevel = 100.2; return p; }],
    ['LONG SL above entryOptimal', () => makePlanFixture({ direction: 'LONG', stopLoss: 101.0 })],
    ['SHORT SL below entryOptimal', () => makePlanFixture({ direction: 'SHORT', stopLoss: 99.0 })],
    ['LONG TP2 <= TP1', () => makePlanFixture({ direction: 'LONG', tp1: 104, tp2: 103, tp3: 110 })],
    ['SHORT TP3 >= TP2', () => makePlanFixture({ direction: 'SHORT', tp1: 97, tp2: 92, tp3: 95 })],
    ['Negative estimatedFeePct', () => { const p = makePlanFixture({}); p.riskReward.estimatedFeePct = -0.1; return p; }],
    ['NaN estimatedFeePct', () => { const p = makePlanFixture({}); p.riskReward.estimatedFeePct = Number.NaN; return p; }],
    ['Negative slippageBufferPct', () => { const p = makePlanFixture({}); p.riskReward.slippageBufferPct = -0.05; return p; }],
    ['Infinity fundingCostPct', () => { const p = makePlanFixture({}); p.riskReward.fundingCostPct = Number.POSITIVE_INFINITY; return p; }],
    ['Negative stopDistPct', () => makePlanFixture({ stopDistPct: -1.0 })],
  ];

  for (const [label, makeBad] of creationCases) {
    const rec = buildFromPlan(makeBad());
    assert.equal(rec.structuralOutcome.status, 'INCOMPLETE_DATA', `Creation case failed (structural): ${label}`);
    assert.equal(rec.managedOutcome.status, 'INCOMPLETE_DATA', `Creation case failed (managed): ${label}`);
    assert.ok(rec.evaluationProgress.incompleteReason, `Expected incompleteReason for ${label}`);
    // Terminal INCOMPLETE_DATA rows created from malformed upstream plans MUST still survive JSON round-trip & reload!
    const roundTripped = JSON.parse(JSON.stringify(rec));
    assert.equal(isValidPersistedRecord(roundTripped), true, `Terminal INCOMPLETE_DATA row must remain reloadable: ${label}`);
  }

  // Invalid persisted-record reload & evaluateObservationOnCandle entry guards
  const basePending = makeRecord({ direction: 'LONG', signalOpenTs: t0 });
  const baseActive = evaluateObservationOnCandle(basePending, nextBar);
  assert.equal(baseActive.structuralOutcome.status, 'ACTIVE');

  const mutateAndCheckRejected = (label: string, mut: (r: ShadowObservationRecord) => void, base = basePending) => {
    const clone = structuredClone(base);
    mut(clone);
    assert.equal(isValidPersistedRecord(clone), false, `isValidPersistedRecord must reject: ${label}`);
    const evalRes = evaluateObservationOnCandle(clone, barAt(t0, 2, 100.2, 101.0, 99.9, 100.4));
    if (clone.structuralOutcome.status === 'PENDING_ENTRY' || clone.structuralOutcome.status === 'ACTIVE') {
      assert.equal(evalRes.structuralOutcome.status, 'INCOMPLETE_DATA', `evaluateObservationOnCandle must mark INCOMPLETE_DATA: ${label}`);
    }
  };

  mutateAndCheckRejected('mismatched riskDist', (r) => { r.frozenPlan.riskDist = 9.99; });
  mutateAndCheckRejected('zero riskDist', (r) => { r.frozenPlan.riskDist = 0; });
  mutateAndCheckRejected('negative frictionInR', (r) => { r.frozenPlan.frictionInR = -0.2; });
  mutateAndCheckRejected('negative estimatedFrictionPct', (r) => { r.frozenPlan.estimatedFrictionPct = -0.1; });
  mutateAndCheckRejected('inverted entryExpiresAtTs', (r) => { r.frozenPlan.entryExpiresAtTs = r.candleCloseTs - 1000; });
  mutateAndCheckRejected('inverted maxHorizonCloseTs', (r) => { r.frozenPlan.maxHorizonCloseTs = r.frozenPlan.entryExpiresAtTs - 1000; });
  mutateAndCheckRejected('candleCloseTs < candleOpenTs', (r) => { r.candleCloseTs = r.candleOpenTs - 1; });
  mutateAndCheckRejected('ACTIVE missing entryFillPrice', (r) => { r.evaluationProgress.entryFillPrice = null; }, baseActive);
  mutateAndCheckRejected('ACTIVE missing effectiveStopLoss', (r) => { (r.managedOutcome as { effectiveStopLoss: number | null }).effectiveStopLoss = null; }, baseActive);
  mutateAndCheckRejected('ACTIVE wrong-side effectiveStopLoss', (r) => { r.managedOutcome.effectiveStopLoss = 105; }, baseActive);

  // Enum & non-array ambiguities reload rejections
  const badEnum1 = structuredClone(basePending);
  (badEnum1.evaluationProgress as { entryStatus: string }).entryStatus = 'BOGUS';
  assert.equal(isValidPersistedRecord(badEnum1), false);

  const badEnum2 = structuredClone(basePending);
  (badEnum2.structuralOutcome as { status: string }).status = 'BOGUS';
  assert.equal(isValidPersistedRecord(badEnum2), false);

  const badEnum3 = structuredClone(basePending);
  (badEnum3.managedOutcome as { status: string }).status = 'BOGUS';
  assert.equal(isValidPersistedRecord(badEnum3), false);

  const badEnum4 = structuredClone(basePending);
  (badEnum4.managedOutcome as { trailingStage: string }).trailingStage = 'BOGUS';
  assert.equal(isValidPersistedRecord(badEnum4), false);

  const badAmbig = structuredClone(basePending);
  (badAmbig.evaluationProgress as { ambiguities: unknown }).ambiguities = null;
  assert.equal(isValidPersistedRecord(badAmbig), false);

  // Half-filled inconsistent status, null frozenPlan, and bogus enum at evaluateObservationOnCandle entry
  const halfFilled = structuredClone(baseActive);
  halfFilled.structuralOutcome.status = 'PENDING_ENTRY';
  assert.equal(isValidPersistedRecord(halfFilled), false);
  assert.equal(
    evaluateObservationOnCandle(halfFilled, barAt(t0, 2, 100.2, 101.0, 99.9, 100.4)).structuralOutcome.status,
    'INCOMPLETE_DATA'
  );

  const nullPlan = structuredClone(basePending);
  (nullPlan as { frozenPlan: unknown }).frozenPlan = null;
  assert.equal(isValidPersistedRecord(nullPlan), false);
  assert.equal(
    evaluateObservationOnCandle(nullPlan, nextBar).structuralOutcome.status,
    'INCOMPLETE_DATA'
  );

  assert.equal(
    evaluateObservationOnCandle(badEnum2, nextBar).managedOutcome.status,
    'INCOMPLETE_DATA'
  );

  // Reloading a store file with a tampered active record drops it and logs droppedMalformed = 1
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s15-'));
  const storePath = path.join(tmpDir, 'shadow.json');
  const archivePath = path.join(tmpDir, 'archive.jsonl');
  try {
    const tampered = structuredClone(baseActive);
    tampered.frozenPlan.riskDist = -5;
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date().toISOString(),
        archivedTerminalCount: 0,
        activeObservations: [basePending, tampered],
        recentTerminalObservations: [],
      }),
      'utf-8'
    );
    const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const res = mgr.loadFromDisk();
    assert.equal(res.loaded, true);
    assert.equal(res.droppedMalformed, 1);
    assert.equal(mgr.getStateSnapshotForTest().activeCount, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 16. Phase 3.4.2.3 — Independent Structural & Managed MFE/MAE + Conservative Intrabar Stop-Out Bounds (G3/G5/Trailing)
// ---------------------------------------------------------------------------
test('S16. Structural and managed MFE/MAE track independently, freeze on terminal, and avoid unsupported MFE inflation on G3/G5/trailing stop-outs', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
  const fillL = barAt(t0, 1, 101.0, 101.2, 99.8, 100.5); // fill=100, sl=98, risk=2, tp1=103, tp2=106, tp3=110
  const fillS = barAt(t0, 1, 99.0, 100.2, 98.8, 99.5);  // fill=100, sl=102, risk=2, tp1=97, tp2=94, tp3=90

  // A) Different close candles (LONG): managed hits TP2 on bar 2; structural continues on bar 3 (high=109.5, low=98.5) and hits TP3 on bar 4
  const diffL = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    fillL,
    barAt(t0, 2, 101.0, 106.4, 100.8, 106.1), // managed CLOSED_TP2 (106.4 high, 100.8 low), structural ACTIVE
    barAt(t0, 3, 106.1, 109.5, 98.5, 102.0),  // managed FROZEN, structural updates mfe=109.5, mae=98.5
    barAt(t0, 4, 102.0, 110.5, 101.5, 110.2), // structural CLOSED_TP3 (mfe=110.5)
  ]);
  assert.equal(diffL.managedOutcome.status, 'CLOSED_TP2');
  assert.equal(diffL.managedOutcome.mfePrice, 106.4);
  assert.equal(diffL.managedOutcome.maePrice, 99.8);
  assert.equal(diffL.structuralOutcome.status, 'CLOSED_TP3');
  assert.equal(diffL.structuralOutcome.mfePrice, 110.5);
  assert.equal(diffL.structuralOutcome.maePrice, 98.5);
  assert.equal(diffL.evaluationProgress.mfePrice, 110.5, 'Legacy envelope tracks max MFE');
  assert.equal(diffL.evaluationProgress.maePrice, 98.5, 'Legacy envelope tracks worst MAE');

  // B) G3-L & G3-S: gap open past TP2, intrabar wick past TP3 AND stop-out -> structural MFE capped at open (not TP3 wick!)
  const g3L = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    fillL,
    barAt(t0, 2, 106.5, 111.0, 97.5, 108.0),
  ]);
  assert.equal(g3L.managedOutcome.status, 'CLOSED_TP2');
  assert.equal(g3L.managedOutcome.mfePrice, 106.5);
  assert.equal(g3L.managedOutcome.maePrice, 99.8, 'Managed closed at open must not absorb structural low 97.5');
  assert.equal(g3L.structuralOutcome.status, 'STOPPED_OUT');
  assert.equal(g3L.structuralOutcome.mfePrice, 106.5, 'Structural MFE must NOT inflate to unsupported intrabar high 111.0 on stop-out');
  assert.equal(g3L.structuralOutcome.maePrice, 97.5);

  const g3S = evaluateObservationOnCandles(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), [
    fillS,
    barAt(t0, 2, 93.5, 102.5, 89.0, 92.0),
  ]);
  assert.equal(g3S.managedOutcome.status, 'CLOSED_TP2');
  assert.equal(g3S.managedOutcome.mfePrice, 93.5);
  assert.equal(g3S.managedOutcome.maePrice, 100.2, 'Managed closed at open must not absorb structural high 102.5');
  assert.equal(g3S.structuralOutcome.status, 'STOPPED_OUT');
  assert.equal(g3S.structuralOutcome.mfePrice, 93.5, 'SHORT structural MFE must NOT inflate to unsupported low 89.0 on stop-out');
  assert.equal(g3S.structuralOutcome.maePrice, 102.5);

  // C) G5-L & G5-S: open between TP1 & TP2, promotes managed to BE at open, hits BE intrabar while wicking toward TP3
  const g5L = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    fillL,
    barAt(t0, 2, 103.5, 109.0, 99.2, 101.0),
  ]);
  assert.equal(g5L.managedOutcome.status, 'BREAKEVEN_EXIT');
  assert.equal(g5L.managedOutcome.mfePrice, 103.5, 'G5-L managed BE exit must cap MFE at open 103.5, not 109.0');
  assert.equal(g5L.managedOutcome.maePrice, 99.2);
  assert.equal(g5L.structuralOutcome.status, 'ACTIVE');
  assert.equal(g5L.structuralOutcome.mfePrice, 109.0, 'Structural stays ACTIVE and records full intrabar high 109.0');

  const g5S = evaluateObservationOnCandles(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), [
    fillS,
    barAt(t0, 2, 96.5, 100.8, 91.0, 99.0),
  ]);
  assert.equal(g5S.managedOutcome.status, 'BREAKEVEN_EXIT');
  assert.equal(g5S.managedOutcome.mfePrice, 96.5, 'G5-S managed BE exit must cap MFE at open 96.5, not 91.0');
  assert.equal(g5S.managedOutcome.maePrice, 100.8);
  assert.equal(g5S.structuralOutcome.status, 'ACTIVE');
  assert.equal(g5S.structuralOutcome.mfePrice, 91.0);

  // D) TRAILING_STOP_WIN intrabar stop-out (LONG) does not inflate MFE beyond open
  const trailStopL = evaluateObservationOnCandles(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), [
    fillL,
    barAt(t0, 2, 100.6, 103.4, 100.4, 103.1), // TP1_HIT
    barAt(t0, 3, 103.1, 104.5, 102.8, 104.2), // +2R -> arms +0.5R floor (101)
    barAt(t0, 4, 104.0, 105.9, 100.9, 102.0), // hits 101 floor intrabar -> TRAILING_STOP_WIN
  ]);
  assert.equal(trailStopL.managedOutcome.status, 'TRAILING_STOP_WIN');
  assert.equal(trailStopL.managedOutcome.mfePrice, 104.5, 'Trailing stop-out must not credit intrabar wick 105.9');
  assert.equal(trailStopL.structuralOutcome.mfePrice, 105.9);

  // E) SHORT mirror: managed closes TP2 on bar 2; structural continues on bar 3 -> managed frozen, structural updates
  const diffS = evaluateObservationOnCandles(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), [
    fillS,
    barAt(t0, 2, 99.0, 99.2, 93.6, 93.9), // managed CLOSED_TP2 (low 93.6, high 99.2), structural ACTIVE
    barAt(t0, 3, 93.9, 101.5, 90.5, 98.0), // managed FROZEN, structural mfe=90.5, mae=101.5
  ]);
  assert.equal(diffS.managedOutcome.status, 'CLOSED_TP2');
  assert.equal(diffS.managedOutcome.mfePrice, 93.6);
  assert.equal(diffS.managedOutcome.maePrice, 100.2);
  assert.equal(diffS.structuralOutcome.mfePrice, 90.5);
  assert.equal(diffS.structuralOutcome.maePrice, 101.5);

  // F) Pre-3.4.2.3 active record without per-model mfe/mae seeds cleanly from legacy evaluationProgress
  const legacyActive = evaluateObservationOnCandle(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), fillL);
  legacyActive.evaluationProgress.mfePrice = 102.5;
  legacyActive.evaluationProgress.mfeR = 1.25;
  delete legacyActive.structuralOutcome.mfePrice;
  delete legacyActive.managedOutcome.mfePrice;
  const legacyNext = evaluateObservationOnCandle(legacyActive, barAt(t0, 2, 100.5, 101.8, 100.2, 101.0));
  assert.equal(legacyNext.structuralOutcome.mfePrice, 102.5);
  assert.equal(legacyNext.managedOutcome.mfePrice, 102.5);
});

// ---------------------------------------------------------------------------
// 17. Phase 3.4.2.3 — Standalone Non-Trailing Candle Skew & OHLC/closeTime Hardening
// ---------------------------------------------------------------------------
test('S17. Standalone evaluateObservationOnCandles evaluates confirmed non-trailing bars inside 15s skew while guarding latest trailing bar and invalid OHLC/closeTime', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
  const bar1 = barAt(t0, 1, 101.0, 101.2, 99.8, 100.5);
  const bar2Forming = barAt(t0, 2, 100.5, 103.5, 100.4, 103.2);
  const nowInsideSkew = resolveShadowCandleCloseTs(bar1) + 5_000; // 5s after bar1 close (< 15s buffer)

  // Non-trailing bar1 (followed by bar2Forming) IS evaluated; bar2Forming is NOT evaluated
  const multiRes = evaluateObservationOnCandles(
    makeRecord({ direction: 'LONG', signalOpenTs: t0 }),
    [bar1, bar2Forming],
    nowInsideSkew
  );
  assert.equal(multiRes.evaluationProgress.candlesEvaluated, 1, 'Confirmed non-trailing bar1 must not be silently dropped inside 15s skew');
  assert.equal(multiRes.structuralOutcome.status, 'ACTIVE');
  assert.equal(multiRes.evaluationProgress.lastEvaluatedCandleOpenTs, bar1.timestamp);

  // Latest trailing bar1 alone is STILL rejected inside 15s skew when skipTrailingSkew is not set
  const singleRes = evaluateObservationOnCandles(
    makeRecord({ direction: 'LONG', signalOpenTs: t0 }),
    [bar1],
    nowInsideSkew
  );
  assert.equal(singleRes.evaluationProgress.candlesEvaluated, 0, 'Latest trailing bar must remain rejected inside 15s skew window');

  // At exact 15s boundary (or with skipTrailingSkew: true), bar1 IS evaluated
  const atBoundary = evaluateObservationOnCandles(
    makeRecord({ direction: 'LONG', signalOpenTs: t0 }),
    [bar1],
    resolveShadowCandleCloseTs(bar1) + SHADOW_CLOCK_SKEW_BUFFER_MS
  );
  assert.equal(atBoundary.evaluationProgress.candlesEvaluated, 1);

  const skipSkew = evaluateObservationOnCandles(
    makeRecord({ direction: 'LONG', signalOpenTs: t0 }),
    [bar1],
    nowInsideSkew,
    { skipTrailingSkew: true }
  );
  assert.equal(skipSkew.evaluationProgress.candlesEvaluated, 1);

  // Duplicate-timestamp [bar1, bar1] and trailing CryptoCompare bar [bar1, ccBar2] cannot relax 15s guard on bar1
  const dupTsRes = evaluateObservationOnCandles(
    makeRecord({ direction: 'LONG', signalOpenTs: t0 }),
    [bar1, { ...bar1 }],
    nowInsideSkew
  );
  assert.equal(dupTsRes.evaluationProgress.candlesEvaluated, 0);
  const ccTrailingRes = evaluateObservationOnCandles(
    makeRecord({ direction: 'LONG', signalOpenTs: t0 }),
    [bar1, barAt(t0, 2, 100.5, 103.5, 100.4, 103.2, 'CRYPTOCOMPARE')],
    nowInsideSkew
  );
  assert.equal(ccTrailingRes.evaluationProgress.candlesEvaluated, 0);

  // OHLC & closeTime shape hardening
  const baseTs = t0 + FIFTEEN_MIN_MS;
  assert.equal(isConfirmedBinanceClosedCandle({ timestamp: baseTs, closeTime: baseTs - 1, open: 100, high: 101, low: 99, close: 100, provider: 'BINANCE' }, false), false);
  assert.equal(isConfirmedBinanceClosedCandle({ timestamp: baseTs, closeTime: Number.NaN, open: 100, high: 101, low: 99, close: 100, provider: 'BINANCE' }, false), false);
  assert.equal(isConfirmedBinanceClosedCandle({ timestamp: baseTs, closeTime: baseTs + 1000, open: 102, high: 101, low: 99, close: 100, provider: 'BINANCE' }, false), false);
  assert.equal(isConfirmedBinanceClosedCandle({ timestamp: baseTs, closeTime: baseTs + 1000, open: 98, high: 101, low: 99, close: 100, provider: 'BINANCE' }, false), false);
  assert.equal(isConfirmedBinanceClosedCandle({ timestamp: baseTs, closeTime: baseTs + 1000, open: 100, high: 101, low: 99, close: 102, provider: 'BINANCE' }, false), false);
  assert.equal(isConfirmedBinanceClosedCandle({ timestamp: baseTs, closeTime: baseTs + 1000, open: 100, high: 101, low: 99, close: 98, provider: 'BINANCE' }, false), false);

  const mgr = new ShadowObserverManager({ disableWrite: true });
  const badShapeRes = mgr.processCycleSnapshotSync(
    makeSnapshotFixture({
      signalCandle: { timestamp: baseTs, closeTime: baseTs + 1000, open: 105, high: 101, low: 99, close: 100, provider: 'BINANCE' },
      closedRaw15m: [],
    })
  );
  assert.equal(badShapeRes.skippedReason, 'INVALID_CANDLE_TIMESTAMPS_OR_OHLC');
});

// ---------------------------------------------------------------------------
// 18. Phase 3.4.2.3 — Restart/Replay Archive Dedup, Excess Terminal Load Preservation & Summary Scope Metadata
// ---------------------------------------------------------------------------
test('S18. Restart blocks replay of archived dedupKeys, preserves >300 loaded terminal rows without silent drop, and exposes accurate summary scope metadata', () => {
  const t0 = Date.UTC(2026, 9, 1, 0, 0, 0, 0);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s18-'));
  const storePath = path.join(tmpDir, 'shadow.json');
  const archivePath = path.join(tmpDir, 'archive.jsonl');
  try {
    const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const bar0 = barAt(t0, 0, 100.5, 101.0, 100.2, 100.6);
    for (let i = 0; i < 151; i++) {
      const c = barAt(t0, i, 100.5, 101.0, 100.2, 100.6);
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: c,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: i % 2 === 0 ? 'DEVELOPING' : 'BLOCKED' }),
          closedRaw15m: [c],
        })
      );
    }

    const sum = mgr.getSummary();
    assert.equal(sum.summaryScope, 'RETAINED_IN_MEMORY_WINDOW_ONLY');
    assert.equal(sum.includesArchivedInKpis, false);
    assert.equal(sum.includesRecoveredArchivedInKpis, false);
    assert.equal(sum.retainedTerminalWindowLimit, MAX_TERMINAL_ACTIVE_RECORDS);
    assert.equal(sum.archivedCountSemantics, 'CUMULATIVE_EVER_ARCHIVED');
    assert.equal(sum.archivedTerminalCount, 2);
    assert.equal(sum.retainedArchivedCount, 2);
    assert.equal(sum.recoveredArchivedInMemoryCount, 0);
    assert.deepEqual(sum.archiveRetentionScope, {
      maxLines: MAX_ARCHIVE_LINES,
      maxBytes: MAX_ARCHIVE_BYTES,
      rotationStrategy: 'ATOMIC_TAIL_TRIM',
      archiveRecordsExcludedFromKpis: 2,
    });

    // Restart from disk and attempt to replay archived bar0 -> MUST NOT re-record!
    const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    assert.equal(restarted.loadFromDisk().loaded, true);
    const replayRes = restarted.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: bar0,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
        closedRaw15m: [bar0],
      })
    );
    assert.equal(replayRes.recordedIds.length, 0, 'Archived dedupKeys must prevent replay after restart');

    // Oversized store (> 300 terminal rows) must NOT silently slice/drop on loadFromDisk; flushes to archive on next cycle
    const extra1 = createShadowObservationRecord({
      plan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
      transitionReason: 'STATE_CHANGE',
      signalCandle: barAt(t0, 500, 100, 101, 99, 100.5),
      snapshot: makeSnapshotFixture({ signalCandle: barAt(t0, 500, 100, 101, 99, 100.5) }),
    });
    const extra2 = createShadowObservationRecord({
      plan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
      transitionReason: 'STATE_CHANGE',
      signalCandle: barAt(t0, 501, 100, 101, 99, 100.5),
      snapshot: makeSnapshotFixture({ signalCandle: barAt(t0, 501, 100, 101, 99, 100.5) }),
    });
    const diskStore = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
    diskStore.recentTerminalObservations.unshift(extra1, extra2);
    fs.writeFileSync(storePath, JSON.stringify(diskStore), 'utf-8');

    const bigMgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    bigMgr.loadFromDisk();
    assert.equal(bigMgr.getStateSnapshotForTest().terminalCount, 302, 'Excess terminal rows must be retained in memory on load until archived');
    bigMgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: barAt(t0, 501, 100, 101, 99, 100.5),
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
        closedRaw15m: [barAt(t0, 501, 100, 101, 99, 100.5)],
      })
    );
    assert.equal(bigMgr.getStateSnapshotForTest().terminalCount, 300);
    assert.equal(bigMgr.getStateSnapshotForTest().archivedTerminalCount, 4);

    // Cross-array duplicate ID on loadFromDisk prefers terminal record over stale active copy
    const dupActive = makeRecord({ direction: 'LONG', signalOpenTs: t0 + 600 * FIFTEEN_MIN_MS });
    const dupTerm = evaluateObservationOnCandle(
      evaluateObservationOnCandle(dupActive, barAt(t0, 601, 101, 101.2, 99.8, 100.5)),
      barAt(t0, 602, 100.5, 100.8, 97.0, 97.5)
    );
    const dupStore = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
    dupStore.activeObservations = [dupActive];
    dupStore.recentTerminalObservations = [dupTerm];
    fs.writeFileSync(storePath, JSON.stringify(dupStore), 'utf-8');
    const dupMgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const dupLoad = dupMgr.loadFromDisk();
    assert.equal(dupLoad.deduplicatedCount, 1);
    assert.equal(dupMgr.getStateSnapshotForTest().activeCount, 0);
    assert.equal(dupMgr.getStateSnapshotForTest().terminalCount, 1);

    // Missing main store (ENOENT) with valid archive recovers archived terminal rows
    fs.unlinkSync(storePath);
    const missingMgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const missingRes = missingMgr.loadFromDisk();
    assert.equal(missingRes.loaded, true);
    assert.equal(missingRes.recoveredCorrupt, false);
    assert.equal(missingRes.recoveredFromArchiveCount, 4);
    assert.equal(missingRes.unresolvedRecoveryLimitation, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Compact valid terminal archive line helper (~610 bytes) so 5000 lines (~3.05 MB) stay below MAX_ARCHIVE_BYTES (5 MB)
function makeCompactTerminalArchiveLine(idx: number, baseTs: number, pad?: string): string {
  const openTs = baseTs - (idx + 10) * FIFTEEN_MIN_MS;
  const closeTs = openTs + FIFTEEN_MIN_MS - 1;
  return JSON.stringify({
    schemaVersion: 1,
    id: `shadow-seed-arch-${idx}`,
    dedupKey: `${openTs}:ZEC_RADAR:SPOT`,
    market: 'SPOT',
    direction: 'NO_TRADE',
    population: 'COUNTERFACTUAL',
    candleOpenTs: openTs,
    candleCloseTs: closeTs,
    frozenContext: pad ? { pad } : {},
    frozenPlan: {
      entryExpiresAtTs: closeTs + ENTRY_VALIDITY_MS,
      maxHorizonCloseTs: closeTs + OBSERVATION_HORIZON_MS,
    },
    evaluationProgress: {
      entryStatus: 'NO_TRADE_SKIPPED',
      ambiguities: [],
      candlesEvaluated: 0,
      lastEvaluatedCandleOpenTs: null,
      lastEvaluatedCandleCloseTs: null,
      entryFillCandleOpenTs: null,
      entryFilledAtTs: null,
    },
    structuralOutcome: {
      status: 'NO_TRADE_SKIPPED',
      tp1Reached: false,
      tp2Reached: false,
      tp3Reached: false,
      tp1PlanR: 0,
      tp2PlanR: 0,
      tp3PlanR: 0,
      highestMilestone: 'NONE',
      realizedR: null,
      netRealizedR: null,
    },
    managedOutcome: {
      status: 'NO_TRADE_SKIPPED',
      trailingStage: 'INITIAL_SL',
      realizedR: null,
      netRealizedR: null,
    },
  });
}

// ---------------------------------------------------------------------------
// 19. Phase 3.4.2.5 (Fix A) — Pre-Commit WAL Fail-Closed, Retry Idempotency & Bar-150/Bar-151 Regression
// ---------------------------------------------------------------------------
test('S19. Pre-commit WAL failures (mkdir, tmp write, rename, combined WAL+store) fail closed before archive append and preserve staged state', () => {
  const t0 = Date.UTC(2026, 10, 10, 0, 0, 0, 0);

  const seed300PlusActive = (storePath: string) => {
    const terminals: ShadowObservationRecord[] = [];
    for (let i = 0; i < 150; i++) {
      const c = barAt(t0, i, 100.5, 101.0, 100.2, 100.6);
      const state: OpportunityState = i % 2 === 0 ? 'BLOCKED' : 'WATCH';
      const fp = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: state });
      const sp = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: state });
      const snap = makeSnapshotFixture({ signalCandle: c, futuresPlan: fp, spotPlan: sp, closedRaw15m: [c] });
      terminals.push(
        createShadowObservationRecord({ plan: fp, transitionReason: 'STATE_CHANGE', signalCandle: c, snapshot: snap }),
        createShadowObservationRecord({ plan: sp, transitionReason: 'STATE_CHANGE', signalCandle: c, snapshot: snap })
      );
    }
    const bar149 = barAt(t0, 149, 100.8, 101.2, 100.6, 100.9);
    const activeRec = makeRecord({ direction: 'LONG', signalOpenTs: bar149.timestamp });
    activeRec.id = 'shadow-active-wal-1';
    activeRec.dedupKey = `${t0 - FIFTEEN_MIN_MS}:ZEC_RADAR:FUTURES`;
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date(bar149.timestamp).toISOString(),
        commitSeq: 10,
        archivedTerminalCount: 0,
        activeObservations: [activeRec],
        recentTerminalObservations: terminals.sort((a, b) => b.candleOpenTs - a.candleOpenTs),
      }),
      'utf-8'
    );
  };

  const makeBar150Snap = (bar150: ShadowEvalCandle) =>
    makeSnapshotFixture({
      signalCandle: bar150,
      futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
      spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
      closedRaw15m: [bar150],
    });

  const bar150 = barAt(t0, 150, 101.0, 101.2, 99.8, 100.5); // fills activeRec @ 100.0
  const bar151 = barAt(t0, 151, 100.5, 101.8, 100.2, 101.5); // activeRec stays ACTIVE, 2 new WATCH terminals

  // 1-3. WAL creation (mkdirSync), WAL tmp write (writeFileSync), WAL rename (renameSync) failures
  for (const mode of ['mkdir', 'wal_tmp_write', 'wal_rename'] as const) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `zecpulse-shadow-s19-${mode}-`));
    const storePath = path.join(tmpDir, 'shadow.json');
    const archivePath = path.join(tmpDir, 'archive.jsonl');
    const walPath = `${storePath}.wal.json`;
    const origMkdir = fs.mkdirSync;
    const origWrite = fs.writeFileSync;
    const origRename = fs.renameSync;
    const origAppend = fs.appendFileSync;
    let archiveTouches = 0;
    try {
      seed300PlusActive(storePath);
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      assert.equal(mgr.loadFromDisk().loaded, true);

      if (mode === 'mkdir') {
        fs.mkdirSync = ((p: fs.PathLike, opts?: fs.MakeDirectoryOptions | fs.Mode | null) => {
          if (String(p) === tmpDir) throw new Error('FAIL_WAL_MKDIR');
          return origMkdir(p, opts as fs.MakeDirectoryOptions);
        }) as typeof fs.mkdirSync;
      } else if (mode === 'wal_tmp_write') {
        fs.writeFileSync = ((p: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
          const s = String(p);
          if (s.includes('.wal.json.tmp.')) {
            origWrite(p, '{"partial', 'utf-8');
            throw new Error('FAIL_WAL_TMP_WRITE');
          }
          if (s.includes('archive.jsonl')) archiveTouches += 1;
          return origWrite(p, data, opts);
        }) as typeof fs.writeFileSync;
      } else {
        fs.renameSync = ((oldP: fs.PathLike, newP: fs.PathLike) => {
          if (String(newP) === walPath) throw new Error('FAIL_WAL_RENAME');
          return origRename(oldP, newP);
        }) as typeof fs.renameSync;
      }
      fs.appendFileSync = ((p: fs.PathOrFileDescriptor, data: string | Uint8Array, opts?: fs.WriteFileOptions) => {
        if (String(p) === archivePath) archiveTouches += 1;
        return origAppend(p, data, opts);
      }) as typeof fs.appendFileSync;

      assert.throws(() => mgr.processCycleSnapshotSync(makeBar150Snap(bar150)), /FAIL_WAL_/);

      fs.mkdirSync = origMkdir;
      fs.writeFileSync = origWrite;
      fs.renameSync = origRename;
      fs.appendFileSync = origAppend;

      assert.equal(archiveTouches, 0, `${mode}: archive must never be touched on WAL failure`);
      assert.equal(fs.existsSync(archivePath), false, `${mode}: archive file must not be created`);
      assert.equal(fs.existsSync(walPath), false, `${mode}: WAL must not exist`);
      assert.equal(
        fs.readdirSync(tmpDir).some((f) => f.includes('.tmp.')),
        false,
        `${mode}: failed WAL temp file must be cleaned up`
      );
      const stFail = mgr.getStateSnapshotForTest();
      assert.equal(stFail.terminalCount, 300, `${mode}: committed terminalCount remains unchanged on WAL failure`);
      assert.equal(stFail.archivedTerminalCount, 0, `${mode}: archivedTerminalCount unchanged`);
      assert.equal(stFail.retainedArchivedCount, 0, `${mode}: retainedArchivedCount unchanged`);
      assert.equal(
        stFail.activeObservations[0].evaluationProgress.entryStatus,
        'UNTOUCHED',
        `${mode}: committed active observation unchanged`
      );
      assert.equal(stFail.pendingCycleCount, 1, `${mode}: failed bar150 queued in pendingCycles`);
      assert.equal(
        stFail.pendingCommit?.terminalCount,
        302,
        `${mode}: staged bar150 rows isolated in pendingCommit`
      );
      assert.equal(
        stFail.pendingCommit?.activeObservations[0].evaluationProgress.entryStatus,
        'FILLED',
        `${mode}: active transition preserved in pendingCommit`
      );

      // Idempotent retry of same bar150 after storage recovers
      const retry = mgr.processCycleSnapshotSync(makeBar150Snap(bar150));
      assert.equal(retry.recordedIds.length, 0, `${mode}: retry must not duplicate bar150`);
      const stOk = mgr.getStateSnapshotForTest();
      assert.equal(stOk.terminalCount, 300);
      assert.equal(stOk.archivedTerminalCount, 2);
      assert.equal(stOk.retainedArchivedCount, 2);
      assert.equal(fs.existsSync(walPath), false);
      const archLines = fs.readFileSync(archivePath, 'utf-8').trim().split('\n');
      assert.equal(archLines.length, 2);
    } finally {
      fs.mkdirSync = origMkdir;
      fs.writeFileSync = origWrite;
      fs.renameSync = origRename;
      fs.appendFileSync = origAppend;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 4-6a. Bar-150/bar-151 in-process regression: combined WAL+store fail (archive writable) -> recover -> bar151 without replaying bar150 -> restart
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s19-150-151-'));
    const storePath = path.join(tmpDir, 'shadow.json');
    const archivePath = path.join(tmpDir, 'archive.jsonl');
    const origWrite = fs.writeFileSync;
    try {
      seed300PlusActive(storePath);
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
        const s = String(p);
        if (s.includes('.wal.json.tmp.') || s.includes('shadow.json.tmp.')) {
          throw new Error('ENOSPC_STORE_DIR');
        }
        return origWrite(p, data, opts);
      }) as typeof fs.writeFileSync;

      assert.throws(() => mgr.processCycleSnapshotSync(makeBar150Snap(bar150)), /ENOSPC_STORE_DIR/);
      fs.writeFileSync = origWrite;
      assert.equal(fs.existsSync(archivePath), false, 'Archive must remain untouched while WAL+store fail');

      // Advance directly to bar151 in-process (storage recovered)
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: bar151,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' }),
          closedRaw15m: [bar150, bar151],
        })
      );

      // Restart from disk and verify zero lost records (300 + 2@150 + 2@151 = 304), zero duplicates, active FILLED
      const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      assert.equal(restarted.loadFromDisk().loaded, true);
      const st = restarted.getStateSnapshotForTest();
      assert.equal(st.terminalCount, 300);
      assert.equal(st.archivedTerminalCount, 4);
      assert.equal(st.retainedArchivedCount, 4);
      assert.equal(st.terminalCount + st.archivedTerminalCount, 304);
      assert.ok(st.recentTerminalObservations.some((r) => r.candleOpenTs === bar150.timestamp && r.market === 'FUTURES'));
      assert.ok(st.recentTerminalObservations.some((r) => r.candleOpenTs === bar150.timestamp && r.market === 'SPOT'));
      assert.equal(st.activeObservations[0].evaluationProgress.entryStatus, 'FILLED');
      assert.equal(st.activeObservations[0].evaluationProgress.candlesEvaluated, 2);
      const archIds = fs.readFileSync(archivePath, 'utf-8').trim().split('\n').map((l) => JSON.parse(l).id);
      const allIds = [...st.recentTerminalObservations.map((r) => r.id), ...archIds];
      assert.equal(allIds.length, new Set(allIds).size, 'Zero duplicate IDs across store and archive');
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 4-6b. Restart directly on bar151 after combined WAL+store crash on bar150 -> committed 300 intact (no 298/2 split), active fills cleanly from closedRaw15m
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s19-crash-151-'));
    const storePath = path.join(tmpDir, 'shadow.json');
    const archivePath = path.join(tmpDir, 'archive.jsonl');
    const origWrite = fs.writeFileSync;
    try {
      seed300PlusActive(storePath);
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, data: string | NodeJS.ArrayBufferView, opts?: fs.WriteFileOptions) => {
        const s = String(p);
        if (s.includes('.wal.json.tmp.') || s.includes('shadow.json.tmp.')) {
          throw new Error('ENOSPC_STORE_DIR');
        }
        return origWrite(p, data, opts);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(makeBar150Snap(bar150)), /ENOSPC_STORE_DIR/);
      fs.writeFileSync = origWrite;

      // Simulate hard restart before in-process retry could flush
      const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const loadRes = restarted.loadFromDisk();
      assert.equal(loadRes.loaded, true);
      assert.equal(loadRes.deduplicatedCount, 0);
      assert.equal(restarted.getStateSnapshotForTest().terminalCount, 300, 'Previously committed 300 records stay intact (no 298/2 split)');
      assert.equal(restarted.getStateSnapshotForTest().archivedTerminalCount, 0);

      // Process bar151 carrying [bar150, bar151] -> active observation catches up with zero gap error and bar151 commits cleanly
      restarted.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: bar151,
          futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
          spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
          closedRaw15m: [bar150, bar151],
        })
      );
      const st = restarted.getStateSnapshotForTest();
      assert.equal(st.terminalCount, 300);
      assert.equal(st.archivedTerminalCount, 2);
      assert.equal(st.retainedArchivedCount, 2);
      assert.equal(st.activeObservations[0].evaluationProgress.entryStatus, 'FILLED');
      assert.equal(st.activeObservations[0].evaluationProgress.candlesEvaluated, 2);
      const archIds = fs.readFileSync(archivePath, 'utf-8').trim().split('\n').map((l) => JSON.parse(l).id);
      const allIds = [...st.recentTerminalObservations.map((r) => r.id), ...archIds];
      assert.equal(allIds.length, new Set(allIds).size);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

// ---------------------------------------------------------------------------
// 20. Phase 3.4.2.5 (Fix B) — Legacy Dual-Active MFE/MAE Baseline Isolation (LONG & SHORT)
// ---------------------------------------------------------------------------
test('S20. Legacy pre-3.4.2.3 dual-active records seed both models from pre-candle baseline without cross-model contamination', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
  const fillL = barAt(t0, 1, 101.0, 101.2, 99.8, 100.5); // fill=100, sl=98, tp1=103, tp2=106, tp3=110
  const fillS = barAt(t0, 1, 99.0, 100.2, 98.8, 99.5);  // fill=100, sl=102, tp1=97, tp2=94, tp3=90

  const stripPerModel = (r: ShadowObservationRecord, epMfe: number, epMae: number) => {
    r.evaluationProgress.mfePrice = epMfe;
    r.evaluationProgress.maePrice = epMae;
    r.evaluationProgress.mfeR = null;
    r.evaluationProgress.maeR = null;
    delete r.structuralOutcome.mfePrice;
    delete r.structuralOutcome.maePrice;
    delete r.structuralOutcome.mfeR;
    delete r.structuralOutcome.maeR;
    delete r.managedOutcome.mfePrice;
    delete r.managedOutcome.maePrice;
    delete r.managedOutcome.mfeR;
    delete r.managedOutcome.maeR;
  };

  // A) LONG — managed INTRABAR_STOP (BREAKEVEN_EXIT) while structural remains ACTIVE
  const longIntra = evaluateObservationOnCandle(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), fillL);
  longIntra.managedOutcome.status = 'TP1_HIT';
  longIntra.managedOutcome.trailingStage = 'BREAKEVEN';
  longIntra.managedOutcome.effectiveStopLoss = 100;
  stripPerModel(longIntra, 103.2, 99.8);
  const longIntraRes = evaluateObservationOnCandle(longIntra, barAt(t0, 2, 101.5, 109.5, 99.1, 101.0));
  assert.equal(longIntraRes.managedOutcome.status, 'BREAKEVEN_EXIT');
  assert.equal(longIntraRes.structuralOutcome.status, 'ACTIVE');
  assert.equal(longIntraRes.managedOutcome.mfePrice, 103.2, 'LONG managed INTRABAR_STOP must NOT inherit structural high 109.5');
  assert.equal(longIntraRes.managedOutcome.maePrice, 99.1);
  assert.equal(longIntraRes.structuralOutcome.mfePrice, 109.5);
  assert.equal(longIntraRes.structuralOutcome.maePrice, 99.1);
  assert.equal(longIntraRes.evaluationProgress.mfePrice, 109.5);
  // Subsequent bar updates structural only; managed stays frozen
  const longIntraNext = evaluateObservationOnCandle(longIntraRes, barAt(t0, 3, 101.0, 111.0, 98.5, 110.5));
  assert.equal(longIntraNext.managedOutcome.mfePrice, 103.2);
  assert.equal(longIntraNext.managedOutcome.maePrice, 99.1);
  assert.equal(longIntraNext.structuralOutcome.mfePrice, 111.0);

  // B) LONG — managed AT_OPEN gap exit while structural remains ACTIVE
  const longOpen = evaluateObservationOnCandle(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), fillL);
  longOpen.managedOutcome.status = 'TP1_HIT';
  longOpen.managedOutcome.trailingStage = 'BREAKEVEN';
  longOpen.managedOutcome.effectiveStopLoss = 100;
  stripPerModel(longOpen, 103.2, 99.8);
  const longOpenRes = evaluateObservationOnCandle(longOpen, barAt(t0, 2, 99.4, 109.0, 98.3, 105.0));
  assert.equal(longOpenRes.managedOutcome.status, 'BREAKEVEN_EXIT');
  assert.equal(longOpenRes.managedOutcome.mfePrice, 103.2, 'LONG managed AT_OPEN must NOT inherit structural high 109.0');
  assert.equal(longOpenRes.managedOutcome.maePrice, 99.4, 'LONG managed AT_OPEN must NOT inherit structural low 98.3');
  assert.equal(longOpenRes.structuralOutcome.mfePrice, 109.0);
  assert.equal(longOpenRes.structuralOutcome.maePrice, 98.3);
  assert.equal(longOpenRes.evaluationProgress.mfePrice, 109.0);
  assert.equal(longOpenRes.evaluationProgress.maePrice, 98.3);

  // C) SHORT — managed INTRABAR_STOP (BREAKEVEN_EXIT) while structural remains ACTIVE
  const shortIntra = evaluateObservationOnCandle(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), fillS);
  shortIntra.managedOutcome.status = 'TP1_HIT';
  shortIntra.managedOutcome.trailingStage = 'BREAKEVEN';
  shortIntra.managedOutcome.effectiveStopLoss = 100;
  stripPerModel(shortIntra, 96.8, 100.2);
  const shortIntraRes = evaluateObservationOnCandle(shortIntra, barAt(t0, 2, 98.5, 100.9, 90.5, 99.0));
  assert.equal(shortIntraRes.managedOutcome.status, 'BREAKEVEN_EXIT');
  assert.equal(shortIntraRes.structuralOutcome.status, 'ACTIVE');
  assert.equal(shortIntraRes.managedOutcome.mfePrice, 96.8, 'SHORT managed INTRABAR_STOP must NOT inherit structural low 90.5');
  assert.equal(shortIntraRes.managedOutcome.maePrice, 100.9);
  assert.equal(shortIntraRes.structuralOutcome.mfePrice, 90.5);
  assert.equal(shortIntraRes.structuralOutcome.maePrice, 100.9);

  // D) SHORT — managed AT_OPEN gap exit while structural remains ACTIVE
  const shortOpen = evaluateObservationOnCandle(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), fillS);
  shortOpen.managedOutcome.status = 'TP1_HIT';
  shortOpen.managedOutcome.trailingStage = 'BREAKEVEN';
  shortOpen.managedOutcome.effectiveStopLoss = 100;
  stripPerModel(shortOpen, 96.8, 100.2);
  const shortOpenRes = evaluateObservationOnCandle(shortOpen, barAt(t0, 2, 100.6, 101.7, 91.0, 95.0));
  assert.equal(shortOpenRes.managedOutcome.status, 'BREAKEVEN_EXIT');
  assert.equal(shortOpenRes.managedOutcome.mfePrice, 96.8, 'SHORT managed AT_OPEN must NOT inherit structural low 91.0');
  assert.equal(shortOpenRes.managedOutcome.maePrice, 100.6, 'SHORT managed AT_OPEN must NOT inherit structural high 101.7');
  assert.equal(shortOpenRes.structuralOutcome.mfePrice, 91.0);
  assert.equal(shortOpenRes.structuralOutcome.maePrice, 101.7);
});

// ---------------------------------------------------------------------------
// 21. Phase 3.4.2.5 (Fix C) — decidedWinRatePct is null when decidedCount === 0
// ---------------------------------------------------------------------------
test('S21. decidedWinRatePct returns null when zero observations are decided and stays distinct from a genuine 0% win rate', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
  const mk = (idx: number, ss: ShadowObservationRecord['structuralOutcome']['status'], ms: ShadowObservationRecord['managedOutcome']['status']) => {
    const r = makeRecord({ direction: 'LONG', signalOpenTs: t0 + idx * FIFTEEN_MIN_MS });
    r.structuralOutcome.status = ss;
    r.managedOutcome.status = ms;
    return r;
  };
  const summarize = (rows: ShadowObservationRecord[]) =>
    computeShadowSummary(rows, { activeCount: 0, terminalCount: rows.length, archivedTerminalCount: 0 }).populations.confirmedEligible.all;

  // Empty
  const empty = summarize([]);
  assert.equal(empty.structural.decidedCount, 0);
  assert.equal(empty.structural.decidedWinRatePct, null);
  assert.equal(empty.managed.decidedCount, 0);
  assert.equal(empty.managed.decidedWinRatePct, null);

  // Expired-only
  const expired = summarize([mk(1, 'EXPIRED_UNFILLED', 'EXPIRED_UNFILLED'), mk(2, 'EXPIRED_IN_PROGRESS', 'EXPIRED_IN_PROGRESS')]);
  assert.equal(expired.structural.decidedCount, 0);
  assert.equal(expired.structural.decidedWinRatePct, null);
  assert.equal(expired.managed.decidedCount, 0);
  assert.equal(expired.managed.decidedWinRatePct, null);

  // Breakeven-only
  const beOnly = summarize([mk(1, 'EXPIRED_IN_PROGRESS', 'BREAKEVEN_EXIT')]);
  assert.equal(beOnly.managed.breakevens, 1);
  assert.equal(beOnly.managed.decidedCount, 0);
  assert.equal(beOnly.managed.decidedWinRatePct, null);

  // Two losses -> genuine 0% win rate (strictly distinct from null)
  const twoLosses = summarize([mk(1, 'STOPPED_OUT', 'STOPPED_OUT'), mk(2, 'STOPPED_OUT', 'STOPPED_OUT')]);
  assert.equal(twoLosses.structural.decidedCount, 2);
  assert.equal(twoLosses.structural.decidedWinRatePct, 0);
  assert.equal(twoLosses.managed.decidedCount, 2);
  assert.equal(twoLosses.managed.decidedWinRatePct, 0);
  assert.notEqual(empty.structural.decidedWinRatePct, twoLosses.structural.decidedWinRatePct);

  // Mixed wins, trailing wins, breakevens, and losses
  const mixed = summarize([
    mk(1, 'CLOSED_TP3', 'CLOSED_TP2'),
    mk(2, 'STOPPED_OUT', 'STOPPED_OUT'),
    mk(3, 'STOPPED_OUT', 'TRAILING_STOP_WIN'),
    mk(4, 'EXPIRED_IN_PROGRESS', 'BREAKEVEN_EXIT'),
  ]);
  assert.equal(mixed.structural.decidedCount, 3);
  assert.equal(mixed.structural.decidedWinRatePct, 33.3);
  assert.equal(mixed.managed.decidedCount, 3);
  assert.equal(mixed.managed.decidedWinRatePct, 66.7);
});

// ---------------------------------------------------------------------------
// 22. Phase 3.4.2.5 (Fix D) — Archive Quarantine & No ID Shadowing
// ---------------------------------------------------------------------------
test('S22. inspectArchiveText quarantines non-terminal, schema-less, primitive, array, and malformed lines without shadowing terminal IDs', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s22-'));
  const storePath = path.join(tmpDir, 'shadow.json');
  const archivePath = path.join(tmpDir, 'archive.jsonl');
  try {
    const activeCopy = makeRecord({ direction: 'LONG', signalOpenTs: t0 });
    const termCopy1 = evaluateObservationOnCandle(
      evaluateObservationOnCandle(activeCopy, barAt(t0, 1, 101.0, 101.2, 99.8, 100.5)),
      barAt(t0, 2, 100.5, 100.6, 97.5, 97.8)
    );
    assert.equal(termCopy1.structuralOutcome.status, 'STOPPED_OUT');

    const c2 = barAt(t0, 3, 100, 101, 99, 100.5);
    const p2 = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' });
    const termCopy2 = createShadowObservationRecord({
      plan: p2,
      transitionReason: 'INITIAL',
      signalCandle: c2,
      snapshot: makeSnapshotFixture({ signalCandle: c2, spotPlan: p2 }),
    });

    // Inject 8 invalid/non-terminal archive lines including two shadowing the exact IDs of termCopy1 and termCopy2
    const junkLines = [
      JSON.stringify(activeCopy),
      JSON.stringify({ id: termCopy2.id }),
      '123',
      '"hello"',
      'true',
      'null',
      '[1,2,3]',
      '{"schemaVersion":1,"id":"broken-invalid"}',
    ];
    fs.writeFileSync(archivePath, junkLines.join('\n') + '\n', 'utf-8');

    const fillers: ShadowObservationRecord[] = [];
    for (let i = 0; i < 300; i++) {
      const cf = barAt(t0, 10 + i, 100, 101, 99, 100.5);
      const pf = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' });
      fillers.push(createShadowObservationRecord({ plan: pf, transitionReason: 'STATE_CHANGE', signalCandle: cf, snapshot: makeSnapshotFixture({ signalCandle: cf, spotPlan: pf }) }));
    }
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date(t0).toISOString(),
        commitSeq: 1,
        archivedTerminalCount: 0,
        activeObservations: [],
        recentTerminalObservations: [...fillers.reverse(), termCopy2, termCopy1],
      }),
      'utf-8'
    );

    const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const loadRes = mgr.loadFromDisk();
    assert.equal(loadRes.repairedArchiveLines, junkLines.length, 'All 8 invalid/non-terminal archive lines must be quarantined');
    assert.ok(fs.readdirSync(tmpDir).some((f) => f.includes('archive.jsonl.corrupt.')));
    assert.equal(fs.readFileSync(archivePath, 'utf-8'), '');

    // Trigger overflow archival (no new record needed since 302 > 300 sets dirtyPersist)
    const cLast = barAt(t0, 309, 100, 101, 99, 100.5);
    // Re-inject junk directly right before overflow to verify appendToArchive also refuses to shadow without a prior loadFromDisk
    fs.writeFileSync(archivePath, `${JSON.stringify(activeCopy)}\n${JSON.stringify({ id: termCopy2.id })}\n42\n`, 'utf-8');
    mgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: cLast,
        futuresPlan: makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
        spotPlan: makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' }),
        closedRaw15m: [cLast],
      })
    );
    const archived = fs.readFileSync(archivePath, 'utf-8').trim().split('\n').map((l) => JSON.parse(l) as ShadowObservationRecord);
    const archivedIds = new Set(archived.map((r) => r.id));
    assert.equal(archivedIds.has(termCopy1.id), true, 'Terminal record must NOT be shadowed by non-terminal archive line');
    assert.equal(archivedIds.has(termCopy2.id), true, 'Terminal record must NOT be shadowed by schema-less {id} archive line');
    assert.equal(archived.find((r) => r.id === termCopy1.id)?.structuralOutcome.status, 'STOPPED_OUT');
    assert.ok(archived.every((r) => isValidPersistedRecord(r) && r.structuralOutcome.status !== 'PENDING_ENTRY'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 23. Phase 3.4.2.5 (Fix E) — Persisted, Pre-Eval, Creation-Time Validation & Internal-Dup dirtyPersist
// ---------------------------------------------------------------------------
test('S23. Hardened validation enforces population, TP1_HIT bounds, ACTIVE fill metadata, finite plan Rs, friction/stopDistPct, missing plan fields, and internal-dup dirtyPersist', () => {
  const t0 = Date.UTC(2026, 11, 16, 12, 0, 0, 0);
  const sig = barAt(t0, 0, 100, 101, 99, 100.5);
  const nextL = barAt(t0, 1, 101.0, 101.2, 99.8, 100.5); // fill=100, tp1=103, tp2=106
  const nextS = barAt(t0, 1, 99.0, 100.2, 98.8, 99.5);  // fill=100, tp1=97, tp2=94
  const bar2 = barAt(t0, 2, 100.5, 101.0, 100.1, 100.4);

  const activeL = evaluateObservationOnCandle(makeRecord({ direction: 'LONG', signalOpenTs: t0 }), nextL);
  const activeS = evaluateObservationOnCandle(makeRecord({ direction: 'SHORT', signalOpenTs: t0 }), nextS);

  const expectRejected = (label: string, mut: (r: ShadowObservationRecord) => void, base = activeL) => {
    const clone = structuredClone(base);
    mut(clone);
    assert.equal(isValidPersistedRecord(clone), false, `isValidPersistedRecord must reject: ${label}`);
    const ev = evaluateObservationOnCandle(clone, bar2);
    assert.equal(ev.structuralOutcome.status, 'INCOMPLETE_DATA', `evaluateObservationOnCandle must mark INCOMPLETE_DATA: ${label}`);
  };

  expectRejected('undefined population', (r) => { delete (r as Partial<ShadowObservationRecord>).population; });
  expectRejected('invalid population', (r) => { (r as { population: string }).population = 'BOGUS'; });
  expectRejected('ACTIVE entryStatus UNTOUCHED', (r) => { r.evaluationProgress.entryStatus = 'UNTOUCHED'; });
  expectRejected('ACTIVE entryFillCandleOpenTs null', (r) => { r.evaluationProgress.entryFillCandleOpenTs = null; });
  expectRejected('ACTIVE entryFilledAtTs null', (r) => { r.evaluationProgress.entryFilledAtTs = null; });
  expectRejected('ACTIVE entryFilledAtTs < entryFillCandleOpenTs', (r) => { r.evaluationProgress.entryFilledAtTs = (r.evaluationProgress.entryFillCandleOpenTs ?? 0) - 1; });
  expectRejected('ACTIVE trailingStage BREAKEVEN', (r) => { r.managedOutcome.trailingStage = 'BREAKEVEN'; });
  expectRejected('TP1_HIT trailingStage INITIAL_SL (LONG)', (r) => {
    r.managedOutcome.status = 'TP1_HIT';
    r.managedOutcome.trailingStage = 'INITIAL_SL';
    r.managedOutcome.effectiveStopLoss = 100;
  });
  expectRejected('TP1_HIT BREAKEVEN SL below fill (LONG)', (r) => {
    r.managedOutcome.status = 'TP1_HIT';
    r.managedOutcome.trailingStage = 'BREAKEVEN';
    r.managedOutcome.effectiveStopLoss = 95;
  });
  expectRejected('TP1_HIT BREAKEVEN SL >= tp2 (LONG)', (r) => {
    r.managedOutcome.status = 'TP1_HIT';
    r.managedOutcome.trailingStage = 'BREAKEVEN';
    r.managedOutcome.effectiveStopLoss = 106;
  });
  expectRejected('TP1_HIT PROFIT_LOCK_0_5R SL <= fill (LONG)', (r) => {
    r.managedOutcome.status = 'TP1_HIT';
    r.managedOutcome.trailingStage = 'PROFIT_LOCK_0_5R';
    r.managedOutcome.effectiveStopLoss = 100;
  });
  expectRejected('TP1_HIT BREAKEVEN SL above fill (SHORT)', (r) => {
    r.managedOutcome.status = 'TP1_HIT';
    r.managedOutcome.trailingStage = 'BREAKEVEN';
    r.managedOutcome.effectiveStopLoss = 103;
  }, activeS);
  expectRejected('TP1_HIT BREAKEVEN SL <= tp2 (SHORT)', (r) => {
    r.managedOutcome.status = 'TP1_HIT';
    r.managedOutcome.trailingStage = 'BREAKEVEN';
    r.managedOutcome.effectiveStopLoss = 94;
  }, activeS);
  expectRejected('TP1_HIT PROFIT_LOCK_0_5R SL >= fill (SHORT)', (r) => {
    r.managedOutcome.status = 'TP1_HIT';
    r.managedOutcome.trailingStage = 'PROFIT_LOCK_0_5R';
    r.managedOutcome.effectiveStopLoss = 100;
  }, activeS);
  expectRejected('tp1PlanR NaN', (r) => { r.structuralOutcome.tp1PlanR = Number.NaN; });
  expectRejected('tp2PlanR Infinity', (r) => { r.structuralOutcome.tp2PlanR = Number.POSITIVE_INFINITY; });
  expectRejected('tp3PlanR NaN', (r) => { r.structuralOutcome.tp3PlanR = Number.NaN; });

  // Valid TP1_HIT states pass both checks (LONG & SHORT)
  const validTp1L = structuredClone(activeL);
  validTp1L.managedOutcome.status = 'TP1_HIT';
  validTp1L.managedOutcome.trailingStage = 'PROFIT_LOCK_0_5R';
  validTp1L.managedOutcome.effectiveStopLoss = 101;
  assert.equal(isValidPersistedRecord(validTp1L), true);
  assert.equal(evaluateObservationOnCandle(validTp1L, bar2).structuralOutcome.status, 'ACTIVE');

  const validTp1S = structuredClone(activeS);
  validTp1S.managedOutcome.status = 'TP1_HIT';
  validTp1S.managedOutcome.trailingStage = 'BREAKEVEN';
  validTp1S.managedOutcome.effectiveStopLoss = 100;
  assert.equal(isValidPersistedRecord(validTp1S), true);
  assert.equal(evaluateObservationOnCandle(validTp1S, barAt(t0, 2, 99.5, 99.9, 98.5, 99.0)).structuralOutcome.status, 'ACTIVE');

  // frozenContext null/array rejected by isValidPersistedRecord
  const nullCtx = structuredClone(activeL);
  (nullCtx as { frozenContext: unknown }).frozenContext = null;
  assert.equal(isValidPersistedRecord(nullCtx), false);
  const arrCtx = structuredClone(activeL);
  (arrCtx as { frozenContext: unknown }).frozenContext = [];
  assert.equal(isValidPersistedRecord(arrCtx), false);

  // Creation-time: stopDistPct === 0 with non-zero fee -> INCOMPLETE_DATA; missing riskReward/entryZone -> INCOMPLETE_DATA without throwing
  const zeroStopDist = makePlanFixture({ direction: 'LONG', stopDistPct: 0, frictionPct: 0.2 });
  const zeroRec = createShadowObservationRecord({
    plan: zeroStopDist,
    transitionReason: 'INITIAL',
    signalCandle: sig,
    snapshot: makeSnapshotFixture({ signalCandle: sig, futuresPlan: zeroStopDist }),
  });
  assert.equal(zeroRec.structuralOutcome.status, 'INCOMPLETE_DATA');
  assert.equal(zeroRec.evaluationProgress.incompleteReason, 'INVALID_FROZEN_PLAN_FRICTION');

  const missingRr = makePlanFixture({ direction: 'LONG' });
  (missingRr as Partial<TradePlan>).riskReward = undefined;
  const missingRrRec = createShadowObservationRecord({
    plan: missingRr,
    transitionReason: 'INITIAL',
    signalCandle: sig,
    snapshot: makeSnapshotFixture({ signalCandle: sig, futuresPlan: missingRr }),
  });
  assert.equal(missingRrRec.structuralOutcome.status, 'INCOMPLETE_DATA');
  assert.equal(isValidPersistedRecord(JSON.parse(JSON.stringify(missingRrRec))), true);

  const missingEz = makePlanFixture({ direction: 'LONG' });
  (missingEz as Partial<TradePlan>).entryZone = undefined;
  const missingEzRec = createShadowObservationRecord({
    plan: missingEz,
    transitionReason: 'INITIAL',
    signalCandle: sig,
    snapshot: makeSnapshotFixture({ signalCandle: sig, futuresPlan: missingEz }),
  });
  assert.equal(missingEzRec.structuralOutcome.status, 'INCOMPLETE_DATA');
  assert.equal(isValidPersistedRecord(JSON.parse(JSON.stringify(missingEzRec))), true);

  // Internal duplicate ID in main store sets dirtyPersist so next no-mutation cycle rewrites deduplicated store to disk
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s23-'));
  const storePath = path.join(tmpDir, 'shadow.json');
  const archivePath = path.join(tmpDir, 'archive.jsonl');
  try {
    const pSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' });
    const termSpot = createShadowObservationRecord({
      plan: pSpot,
      transitionReason: 'INITIAL',
      signalCandle: sig,
      snapshot: makeSnapshotFixture({ signalCandle: sig, spotPlan: pSpot }),
    });
    const pFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'BLOCKED' });
    const termFut = createShadowObservationRecord({
      plan: pFut,
      transitionReason: 'INITIAL',
      signalCandle: sig,
      snapshot: makeSnapshotFixture({ signalCandle: sig, futuresPlan: pFut }),
    });
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date(t0).toISOString(),
        commitSeq: 1,
        archivedTerminalCount: 0,
        activeObservations: [],
        recentTerminalObservations: [termSpot, termSpot, termFut],
      }),
      'utf-8'
    );
    const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
    const loadRes = mgr.loadFromDisk();
    assert.equal(loadRes.deduplicatedCount, 1);
    assert.equal(mgr.getStateSnapshotForTest().terminalCount, 2);
    // Run same-candle cycle with both markets already present (mutated=false) -> dirtyPersist flushes deduped store to disk
    const noMutRes = mgr.processCycleSnapshotSync(
      makeSnapshotFixture({ signalCandle: sig, futuresPlan: pFut, spotPlan: pSpot, closedRaw15m: [sig] })
    );
    assert.equal(noMutRes.evaluatedCount, 0);
    assert.equal(noMutRes.recordedIds.length, 0);
    const onDisk = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
    assert.equal(onDisk.recentTerminalObservations.length, 2);
    const spotRowsOnDisk = onDisk.recentTerminalObservations.filter((r: ShadowObservationRecord) => r.id === termSpot.id);
    assert.equal(spotRowsOnDisk.length, 1, 'Deduplicated store must be persisted on next cycle via dirtyPersist');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S24: defensive plan geometry guard prevents crashes, deduplicates incomplete transitions, recovers cleanly, and isolates markets', () => {
  const t0 = Date.now() - 40 * FIFTEEN_MIN_MS;
  const b0 = barAt(t0, 0, 101, 101.5, 100.8, 101.2);
  const b1 = barAt(t0, 1, 101.2, 101.6, 100.9, 101.1);
  const b2 = barAt(t0, 2, 101.1, 101.4, 100.7, 101.0);
  const b3 = barAt(t0, 3, 101.0, 101.5, 100.8, 101.3);
  const b4 = barAt(t0, 4, 101.3, 101.7, 100.9, 101.2);
  const b5 = barAt(t0, 5, 101.2, 101.6, 100.8, 101.4);

  const clone = <T,>(v: T): T => structuredClone(v);

  type DefectCase = { label: string; mutate: (p: Record<string, unknown>) => void; expectedReason: string };
  const defectCases: DefectCase[] = [
    { label: 'missing entryZone', mutate: (p) => { delete p.entryZone; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'null entryZone', mutate: (p) => { p.entryZone = null; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'NaN entryZone.optimal', mutate: (p) => { (p.entryZone as Record<string, unknown>).optimal = Number.NaN; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'Infinity entryZone.optimal', mutate: (p) => { (p.entryZone as Record<string, unknown>).optimal = Number.POSITIVE_INFINITY; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: '-Infinity entryZone.low', mutate: (p) => { (p.entryZone as Record<string, unknown>).low = Number.NEGATIVE_INFINITY; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'null entryZone.optimal', mutate: (p) => { (p.entryZone as Record<string, unknown>).optimal = null; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'missing stopLoss', mutate: (p) => { delete p.stopLoss; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'null stopLoss', mutate: (p) => { p.stopLoss = null; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'NaN stopLoss.price', mutate: (p) => { (p.stopLoss as Record<string, unknown>).price = Number.NaN; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'Infinity stopLoss.price', mutate: (p) => { (p.stopLoss as Record<string, unknown>).price = Number.POSITIVE_INFINITY; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'null stopLoss.price', mutate: (p) => { (p.stopLoss as Record<string, unknown>).price = null; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'missing targets', mutate: (p) => { delete p.targets; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'null targets', mutate: (p) => { p.targets = null; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'NaN targets.tp1', mutate: (p) => { (p.targets as Record<string, unknown>).tp1 = Number.NaN; }, expectedReason: 'INVALID_FROZEN_PLAN_LEVELS' },
    { label: 'missing riskReward', mutate: (p) => { delete p.riskReward; }, expectedReason: 'INVALID_FROZEN_PLAN_FRICTION' },
    { label: 'null riskReward', mutate: (p) => { p.riskReward = null; }, expectedReason: 'INVALID_FROZEN_PLAN_FRICTION' },
  ];

  // Validator edge cases
  assert.equal(hasRequiredDirectionalPlanGeometry(null), false);
  assert.equal(hasRequiredDirectionalPlanGeometry(undefined), false);
  assert.equal(hasRequiredDirectionalPlanGeometry([] as unknown as TradePlan), false);
  assert.equal(
    hasRequiredDirectionalPlanGeometry(
      makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'BLOCKED' })
    ),
    true
  );
  const badDir = makePlanFixture({ market: 'FUTURES', direction: 'LONG' }) as unknown as Record<string, unknown>;
  badDir.direction = 'SIDEWAYS';
  assert.equal(hasRequiredDirectionalPlanGeometry(badDir as unknown as TradePlan), false);

  // Guarded invalid/unsupported inputs to shouldRecordRadarObservation
  assert.equal(shouldRecordRadarObservation(null as unknown as TradePlan, b0.timestamp, [], null, new Set()), null);
  assert.equal(shouldRecordRadarObservation(undefined as unknown as TradePlan, b0.timestamp, [], null, new Set()), null);
  assert.equal(shouldRecordRadarObservation([] as unknown as TradePlan, b0.timestamp, [], null, new Set()), null);
  const badMarketPlan = makePlanFixture({ market: 'FUTURES', direction: 'LONG' }) as unknown as Record<string, unknown>;
  badMarketPlan.market = 'OPTIONS';
  assert.equal(shouldRecordRadarObservation(badMarketPlan as unknown as TradePlan, b0.timestamp, [], null, new Set()), null);

  // Full matrix: (CONFIRMED | DEVELOPING) x (LONG | SHORT) x all defectCases
  const states: OpportunityState[] = ['CONFIRMED', 'DEVELOPING'];
  const dirs: Array<'LONG' | 'SHORT'> = ['LONG', 'SHORT'];

  for (const opportunityState of states) {
    for (const direction of dirs) {
      const validPlan = makePlanFixture({ market: 'FUTURES', direction, opportunityState });
      assert.equal(hasRequiredDirectionalPlanGeometry(validPlan), true, `${opportunityState} ${direction} valid`);
      assert.equal(
        shouldRecordRadarObservation(validPlan, b0.timestamp, [], null, new Set()),
        'INITIAL'
      );

      const prevValidRec = createShadowObservationRecord({
        plan: validPlan,
        transitionReason: 'INITIAL',
        signalCandle: b0,
        snapshot: makeSnapshotFixture({ signalCandle: b0, futuresPlan: validPlan }),
      });

      for (const defect of defectCases) {
        const broken = clone(validPlan) as unknown as Record<string, unknown>;
        defect.mutate(broken);
        const brokenPlan = broken as unknown as TradePlan;

        assert.equal(
          hasRequiredDirectionalPlanGeometry(brokenPlan),
          false,
          `Expected invalid geometry for ${opportunityState} ${direction} ${defect.label}`
        );

        // Initial broken plan emits INCOMPLETE_PLAN_GEOMETRY without throwing
        assert.equal(
          shouldRecordRadarObservation(brokenPlan, b0.timestamp, [], null, new Set()),
          'INCOMPLETE_PLAN_GEOMETRY',
          `Initial transition for ${opportunityState} ${direction} ${defect.label}`
        );

        // Transition from valid -> broken emits INCOMPLETE_PLAN_GEOMETRY without throwing
        assert.equal(
          shouldRecordRadarObservation(brokenPlan, b1.timestamp, [], prevValidRec, new Set()),
          'INCOMPLETE_PLAN_GEOMETRY',
          `Valid->broken transition for ${opportunityState} ${direction} ${defect.label}`
        );

        // Created record is INCOMPLETE_DATA and round-trip valid with no fabricated prices
        const brokenRec = createShadowObservationRecord({
          plan: brokenPlan,
          transitionReason: 'INCOMPLETE_PLAN_GEOMETRY',
          signalCandle: b1,
          snapshot: makeSnapshotFixture({ signalCandle: b1, futuresPlan: brokenPlan }),
        });
        assert.equal(brokenRec.evaluationProgress.entryStatus, 'INCOMPLETE_DATA');
        assert.equal(brokenRec.structuralOutcome.status, 'INCOMPLETE_DATA');
        assert.equal(brokenRec.managedOutcome.status, 'INCOMPLETE_DATA');
        assert.equal(brokenRec.evaluationProgress.incompleteReason, defect.expectedReason);

        const roundTripped = JSON.parse(JSON.stringify(brokenRec));
        assert.equal(isValidPersistedRecord(roundTripped), true);
        if (defect.label.includes('entryZone') && !defect.label.includes('.low')) {
          assert.equal(roundTripped.frozenPlan.entryOptimal, null, `No fabricated entryOptimal for ${defect.label}`);
        }
        if (defect.label.includes('stopLoss')) {
          assert.equal(roundTripped.frozenPlan.stopLoss, null, `No fabricated stopLoss for ${defect.label}`);
        }
        if (defect.label.includes('targets')) {
          assert.equal(roundTripped.frozenPlan.tp1, null, `No fabricated tp1 for ${defect.label}`);
        }

        // Consecutive broken bar is suppressed (no spam, even for CONFIRMED where prior is terminal)
        assert.equal(
          shouldRecordRadarObservation(brokenPlan, b2.timestamp, [], brokenRec, new Set()),
          null,
          `Consecutive broken suppression for ${opportunityState} ${direction} ${defect.label}`
        );

        // Restored valid geometry emits PLAN_GEOMETRY_RECOVERED
        assert.equal(
          shouldRecordRadarObservation(validPlan, b3.timestamp, [], brokenRec, new Set()),
          'PLAN_GEOMETRY_RECOVERED',
          `Recovery transition for ${opportunityState} ${direction} ${defect.label}`
        );
      }

      // Normal tracking resumes after recovery: identical bar -> null, shifted bar -> MATERIAL_LEVEL_SHIFT
      const recoveredRec = createShadowObservationRecord({
        plan: validPlan,
        transitionReason: 'PLAN_GEOMETRY_RECOVERED',
        signalCandle: b3,
        snapshot: makeSnapshotFixture({ signalCandle: b3, futuresPlan: validPlan }),
      });
      assert.equal(
        shouldRecordRadarObservation(validPlan, b4.timestamp, [], recoveredRec, new Set()),
        null
      );
      const shiftedPlan = makePlanFixture({
        market: 'FUTURES',
        direction,
        opportunityState,
        entryLow: 100.5,
        entryHigh: 101.5,
        entryOptimal: 101.0,
        stopLoss: direction === 'SHORT' ? 103.0 : 99.0,
        tp1: direction === 'SHORT' ? 98.0 : 104.0,
        tp2: direction === 'SHORT' ? 95.0 : 107.0,
        tp3: direction === 'SHORT' ? 91.0 : 111.0,
      });
      assert.equal(
        shouldRecordRadarObservation(shiftedPlan, b5.timestamp, [], recoveredRec, new Set()),
        'MATERIAL_LEVEL_SHIFT'
      );
    }
  }

  // Non-geometry INCOMPLETE_DATA (e.g. MISSING_15M_CANDLE_GAP) preserves PRIOR_OBSERVATION_CLOSED on CONFIRMED
  const confLong = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' });
  const gapRec = createShadowObservationRecord({
    plan: confLong,
    transitionReason: 'INITIAL',
    signalCandle: b0,
    snapshot: makeSnapshotFixture({ signalCandle: b0, futuresPlan: confLong }),
  });
  gapRec.evaluationProgress.entryStatus = 'INCOMPLETE_DATA';
  gapRec.evaluationProgress.incompleteReason = 'MISSING_15M_CANDLE_GAP';
  gapRec.structuralOutcome.status = 'INCOMPLETE_DATA';
  gapRec.managedOutcome.status = 'INCOMPLETE_DATA';
  assert.equal(
    shouldRecordRadarObservation(confLong, b1.timestamp, [], gapRec, new Set()),
    'PRIOR_OBSERVATION_CLOSED'
  );

  // Valid-plan transition behavior unchanged
  const baseValid = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'WATCH' });
  const baseRec = createShadowObservationRecord({
    plan: baseValid,
    transitionReason: 'INITIAL',
    signalCandle: b0,
    snapshot: makeSnapshotFixture({ signalCandle: b0, futuresPlan: baseValid }),
  });
  assert.equal(shouldRecordRadarObservation(baseValid, b1.timestamp, [], baseRec, new Set()), null);
  assert.equal(
    shouldRecordRadarObservation(
      makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' }),
      b1.timestamp,
      [],
      baseRec,
      new Set()
    ),
    'STATE_CHANGE'
  );
  assert.equal(
    shouldRecordRadarObservation(
      makePlanFixture({ market: 'FUTURES', direction: 'SHORT', opportunityState: 'WATCH' }),
      b1.timestamp,
      [],
      baseRec,
      new Set()
    ),
    'DIRECTION_CHANGE'
  );
  assert.equal(
    shouldRecordRadarObservation(baseValid, b1.timestamp, ['High spread'], baseRec, new Set()),
    'BLOCK_REASON_CHANGE'
  );

  // End-to-end manager test: lifecycle, cross-market & same-market active fills, missing futuresPlan, unsupported elements
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-shadow-s24-'));
  try {
    const mgr = new ShadowObserverManager({
      storePath: path.join(tmpDir, 'shadow.json'),
      archivePath: path.join(tmpDir, 'archive.jsonl'),
      disableWrite: false,
    });

    const futLong = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' });
    const spotLong = makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'CONFIRMED' });

    // Bar 0: both FUTURES and SPOT record valid INITIAL observations (entry zone 99.5-100.5, b0 low 100.8 -> UNTOUCHED)
    const r0 = mgr.processCycleSnapshotSync(
      makeSnapshotFixture({ signalCandle: b0, futuresPlan: futLong, spotPlan: spotLong, closedRaw15m: [b0] })
    );
    assert.equal(r0.recordedIds.length, 2);

    // Bar 1: FUTURES has missing entryZone, SPOT transitions to WATCH; candle fills BOTH active bar-0 observations (low 99.8 <= 100.0)
    const fillBar = barAt(t0, 1, 101.0, 101.2, 99.8, 100.6);
    const brokenFut = clone(futLong) as unknown as Record<string, unknown>;
    delete brokenFut.entryZone;
    const spotWatch = makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'WATCH' });

    const r1 = mgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: fillBar,
        futuresPlan: brokenFut as unknown as TradePlan,
        spotPlan: spotWatch,
        closedRaw15m: [b0, fillBar],
      })
    );
    assert.equal(r1.evaluatedCount, 2, 'Both active FUTURES (same-market) and SPOT (cross-market) observations must update');
    assert.equal(r1.recordedIds.length, 2, 'Malformed FUTURES emits once and valid SPOT WATCH transition is preserved');

    const allAfterR1 = mgr.getAllObservations();
    const fut0 = allAfterR1.find((o) => o.id === `shadow-${b0.timestamp}-radar-futures`);
    const spot0 = allAfterR1.find((o) => o.id === `shadow-${b0.timestamp}-radar-spot`);
    const fut1 = allAfterR1.find((o) => o.id === `shadow-${fillBar.timestamp}-radar-futures`);
    const spot1 = allAfterR1.find((o) => o.id === `shadow-${fillBar.timestamp}-radar-spot`);
    assert.equal(fut0?.evaluationProgress.entryStatus, 'FILLED', 'Same-market active FUTURES observation filled');
    assert.equal(spot0?.evaluationProgress.entryStatus, 'FILLED', 'Cross-market active SPOT observation filled');
    assert.equal(fut1?.transitionReason, 'INCOMPLETE_PLAN_GEOMETRY');
    assert.equal(fut1?.evaluationProgress.entryStatus, 'INCOMPLETE_DATA');
    assert.equal(spot1?.transitionReason, 'STATE_CHANGE');
    assert.equal(spot1?.opportunityStateAtCapture, 'WATCH');

    // Bar 2: FUTURES still missing entryZone (suppressed), SPOT has missing stopLoss (emits INCOMPLETE_PLAN_GEOMETRY once)
    const brokenSpot = clone(spotWatch) as unknown as Record<string, unknown>;
    brokenSpot.stopLoss = null;
    const r2 = mgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: b2,
        futuresPlan: brokenFut as unknown as TradePlan,
        spotPlan: brokenSpot as unknown as TradePlan,
        closedRaw15m: [b0, fillBar, b2],
      })
    );
    assert.equal(r2.recordedIds.length, 1, 'Repeated malformed FUTURES suppressed; first malformed SPOT recorded');
    assert.equal(r2.recordedIds[0], `shadow-${b2.timestamp}-radar-spot`);

    // Bar 3: Reverse isolation — SPOT still malformed (suppressed), FUTURES recovers valid geometry (PLAN_GEOMETRY_RECOVERED)
    const r3 = mgr.processCycleSnapshotSync(
      makeSnapshotFixture({
        signalCandle: b3,
        futuresPlan: futLong,
        spotPlan: brokenSpot as unknown as TradePlan,
        closedRaw15m: [b0, fillBar, b2, b3],
      })
    );
    assert.equal(r3.recordedIds.length, 1, 'Malformed SPOT suppressed; valid FUTURES recovery preserved');
    const fut3 = mgr.getAllObservations().find((o) => o.id === `shadow-${b3.timestamp}-radar-futures`);
    assert.equal(fut3?.transitionReason, 'PLAN_GEOMETRY_RECOVERED');
    assert.equal(fut3?.evaluationProgress.entryStatus, 'UNTOUCHED');

    // Bar 4: Missing (undefined) futuresPlan does not crash SPOT recovery or fabricate SHORT blocking reason
    const snapMissingFut = makeSnapshotFixture({
      signalCandle: b4,
      futuresPlan: futLong,
      spotPlan: spotWatch,
      closedRaw15m: [b0, fillBar, b2, b3, b4],
    });
    delete (snapMissingFut.zecRadar as unknown as Record<string, unknown>).futuresPlan;
    const r4 = mgr.processCycleSnapshotSync(snapMissingFut);
    assert.equal(r4.recordedIds.length, 1);
    const spot4 = mgr.getAllObservations().find((o) => o.id === `shadow-${b4.timestamp}-radar-spot`);
    assert.equal(spot4?.transitionReason, 'PLAN_GEOMETRY_RECOVERED');
    assert.equal(spot4?.blockingSignature, 'NONE', 'Missing futuresPlan must not fabricate a SHORT blocking reason');

    // Bar 5: null futuresPlan + valid SPOT transition to CONFIRMED
    const snapNullFut = makeSnapshotFixture({
      signalCandle: b5,
      futuresPlan: futLong,
      spotPlan: spotLong,
      closedRaw15m: [b0, fillBar, b2, b3, b4, b5],
    });
    (snapNullFut.zecRadar as unknown as Record<string, unknown>).futuresPlan = null;
    const r5 = mgr.processCycleSnapshotSync(snapNullFut);
    assert.equal(r5.recordedIds.length, 1);
    const spot5 = mgr.getAllObservations().find((o) => o.id === `shadow-${b5.timestamp}-radar-spot`);
    assert.equal(spot5?.transitionReason, 'STATE_CHANGE');
    assert.equal(spot5?.opportunityStateAtCapture, 'CONFIRMED');
    assert.equal(spot5?.blockingSignature, 'NONE');

    // Unsupported plan element (bad market) and throwing getter in one market are skipped cleanly without aborting sibling
    const b6 = barAt(t0, 6, 101.4, 101.6, 101.0, 101.3);
    const snapBadMarket = makeSnapshotFixture({
      signalCandle: b6,
      futuresPlan: badMarketPlan as unknown as TradePlan,
      spotPlan: spotWatch,
      closedRaw15m: [b0, fillBar, b2, b3, b4, b5, b6],
    });
    const r6 = mgr.processCycleSnapshotSync(snapBadMarket);
    assert.equal(r6.recordedIds.length, 1);
    assert.equal(r6.recordedIds[0], `shadow-${b6.timestamp}-radar-spot`);

    const b7 = barAt(t0, 7, 101.3, 101.5, 101.0, 101.2);
    const throwingFut = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' });
    Object.defineProperty(throwingFut, 'entryZone', {
      enumerable: true,
      get() {
        throw new Error('simulated getter failure');
      },
    });
    const warnings: string[] = [];
    const origWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '));
    };
    try {
      const r7 = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({
          signalCandle: b7,
          futuresPlan: throwingFut,
          spotPlan: spotLong,
          closedRaw15m: [b0, fillBar, b2, b3, b4, b5, b6, b7],
        })
      );
      assert.equal(r7.recordedIds.length, 1);
      assert.equal(r7.recordedIds[0], `shadow-${b7.timestamp}-radar-spot`);
      assert.ok(warnings.some((w) => w.includes('Skipping malformed FUTURES plan')));
    } finally {
      console.warn = origWarn;
    }

    // Reload from disk succeeds cleanly with zero quarantined/dropped records
    const reloaded = new ShadowObserverManager({
      storePath: path.join(tmpDir, 'shadow.json'),
      archivePath: path.join(tmpDir, 'archive.jsonl'),
      disableWrite: false,
    });
    const loadRes = reloaded.loadFromDisk();
    assert.equal(loadRes.loaded, true);
    assert.equal(loadRes.recoveredCorrupt, false);
    assert.equal(loadRes.droppedMalformed, 0);
    assert.equal(reloaded.getAllObservations().length, mgr.getAllObservations().length);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S25: Phase 3.4.2.8b durable cycle watermark, gap detection, POST_GAP_REBASELINE, ordering, bounds & summary completeness', () => {
  const t0 = Date.UTC(2026, 10, 1, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });

  // 1) Quiet-bar watermark advancement + 2) Duplicate same-candle polls produce 0 writes
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s25-wm-'));
    const origWrite = fs.writeFileSync;
    const origRename = fs.renameSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      const b1 = barAt(t0, 1, 100.5, 101, 100, 100.6);
      const b2 = barAt(t0, 2, 100.6, 101, 100, 100.4);

      const r0 = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] })
      );
      assert.equal(r0.recordedIds.length, 2);
      const st0 = mgr.getStateSnapshotForTest();
      assert.equal(st0.lastCommittedCycleCandleOpenTs, b0.timestamp);
      assert.equal(st0.lastCommittedCycleCandleCloseTs, b0.closeTime);
      assert.equal(st0.commitSeq, 1);

      // Quiet bar1 & bar2: unchanged WATCH produces 0 new observations, yet watermark & commitSeq advance on disk
      const r1 = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1] })
      );
      assert.equal(r1.recordedIds.length, 0);
      assert.equal(r1.evaluatedCount, 0);
      assert.equal(mgr.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, b1.timestamp);
      assert.equal(mgr.getStateSnapshotForTest().commitSeq, 2);

      const r2 = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b2, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2] })
      );
      assert.equal(r2.recordedIds.length, 0);
      assert.equal(r2.evaluatedCount, 0);
      assert.equal(mgr.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, b2.timestamp);
      assert.equal(mgr.getStateSnapshotForTest().lastCommittedCycleCandleCloseTs, b2.closeTime);
      assert.equal(mgr.getStateSnapshotForTest().commitSeq, 3);

      const disk = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
      assert.equal(disk.lastCommittedCycleCandleOpenTs, b2.timestamp);
      assert.equal(disk.lastCommittedCycleCandleCloseTs, b2.closeTime);
      assert.equal(disk.commitSeq, 3);

      // Duplicate same-candle polls produce 0 filesystem writes
      let writeCalls = 0;
      let renameCalls = 0;
      fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        writeCalls += 1;
        return origWrite(...args);
      }) as typeof fs.writeFileSync;
      fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
        renameCalls += 1;
        return origRename(...args);
      }) as typeof fs.renameSync;

      const beforeDup = mgr.getStateSnapshotForTest();
      const dup1 = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b2, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2] })
      );
      const dup2 = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b2, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2] })
      );
      fs.writeFileSync = origWrite;
      fs.renameSync = origRename;

      assert.equal(dup1.skippedReason, 'DUPLICATE_CYCLE_CANDLE');
      assert.equal(dup2.skippedReason, 'DUPLICATE_CYCLE_CANDLE');
      assert.equal(writeCalls, 0, 'Duplicate same-candle poll must not write to disk');
      assert.equal(renameCalls, 0, 'Duplicate same-candle poll must not rename files');
      assert.deepEqual(mgr.getStateSnapshotForTest(), beforeDup);

      // Out-of-order replay after newer committed watermark is rejected with 0 writes
      let oooWrites = 0;
      fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        oooWrites += 1;
        return origWrite(...args);
      }) as typeof fs.writeFileSync;
      const ooo = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1] })
      );
      fs.writeFileSync = origWrite;
      assert.equal(ooo.skippedReason, 'OUT_OF_ORDER_CYCLE');
      assert.equal(oooWrites, 0);
      assert.equal(mgr.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, b2.timestamp);
      assert.equal(mgr.getDataGaps().length, 0);
    } finally {
      fs.writeFileSync = origWrite;
      fs.renameSync = origRename;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 3) Legacy store without watermark initializes without fabricating a pre-upgrade gap
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s25-legacy-'));
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const legacyRec = makeRecord({ signalOpenTs: t0 });
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 1,
          archivedTerminalCount: 0,
          activeObservations: [legacyRec],
          recentTerminalObservations: [],
        }),
        'utf-8'
      );

      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const loadRes = mgr.loadFromDisk();
      assert.equal(loadRes.loaded, true);
      assert.equal(loadRes.droppedMalformed, 0);
      const cont0 = mgr.getContinuityMetadata();
      assert.equal(cont0.watermarkInitialized, false);
      assert.equal(cont0.legacyWatermarkBootstrap, true);
      assert.equal(cont0.lastCommittedCycleCandleOpenTs, null);
      assert.equal(cont0.totalGapEvents, 0);
      assert.equal(mgr.getSummary().dataCompleteness, 'COMPLETE_WITH_LEGACY_START');

      // First cycle 50 bars later produces 0 invented gaps and initializes watermark
      const b50 = barAt(t0, 50, 100.5, 101.0, 100.2, 100.6);
      const res50 = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b50, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b50] })
      );
      assert.equal(res50.gapDetected, undefined);
      assert.equal(mgr.getDataGaps().length, 0);
      assert.equal(mgr.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, b50.timestamp);
      assert.equal(mgr.getSummary().dataCompleteness, 'COMPLETE_WITH_LEGACY_START');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 4) SIGKILL-equivalent restart gap detection + 5) WATCH -> gap -> WATCH emits POST_GAP_REBASELINE
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s25-sigkill-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      const b1 = barAt(t0, 1, 100.5, 101, 100, 100.6);
      const b2 = barAt(t0, 2, 100.6, 101, 100, 100.4);

      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] })
      );

      // Fail WAL on b1
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_SIGKILL');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => {
        mgr.processCycleSnapshotSync(
          makeSnapshotFixture({ signalCandle: b1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1] })
        );
      }, /EIO_WAL_SIGKILL/);
      fs.writeFileSync = origWrite;

      // Simulate SIGKILL: discard in-memory instance and restart cleanly from disk
      const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const lr = restarted.loadFromDisk();
      assert.equal(lr.loaded, true);
      assert.equal(restarted.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, b0.timestamp);
      assert.equal(restarted.getAllObservations().length, 2);

      // b2 arrives -> detects CYCLE_SKIPPED (missingCycleCount = 1), never fabricates b1, emits POST_GAP_REBASELINE
      const r2 = restarted.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b2, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2] })
      );
      assert.equal(r2.gapDetected, true);
      assert.equal(r2.recordedIds.length, 2);
      const gaps = restarted.getDataGaps();
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0].reason, 'CYCLE_SKIPPED');
      assert.equal(gaps[0].fromCandleOpenTs, b0.timestamp);
      assert.equal(gaps[0].toCandleOpenTs, b2.timestamp);
      assert.equal(gaps[0].firstMissingCandleOpenTs, b1.timestamp);
      assert.equal(gaps[0].missingCycleCount, 1);
      assert.equal(gaps[0].nonAligned, false);
      assert.equal(gaps[0].deltaMs, 2 * FIFTEEN_MIN_MS);

      const allObs = restarted.getAllObservations();
      assert.equal(allObs.some((r) => r.candleOpenTs === b1.timestamp), false, 'Must never fabricate skipped bar1');
      const b2Obs = allObs.filter((r) => r.candleOpenTs === b2.timestamp);
      assert.equal(b2Obs.length, 2);
      assert.ok(b2Obs.every((r) => r.transitionReason === 'POST_GAP_REBASELINE'));

      const sum = restarted.getSummary();
      assert.equal(sum.dataCompleteness, 'INCOMPLETE_GAPS_RECORDED');
      assert.equal(sum.continuity?.totalGapEvents, 1);
      assert.equal(sum.continuity?.totalMissingCycles, 1);
      assert.equal(sum.populationGapWindows?.counterfactual.hasGapsInWindow, true);
      assert.equal(sum.populationGapWindows?.counterfactual.totalGapEventsInWindow, 1);
      assert.equal(sum.populationGapWindows?.confirmedEligible.hasGapsInWindow, false);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 6) CONFIRMED & DEVELOPING after a gap emit POST_GAP_REBASELINE while existing active CONFIRMED stays unclosed
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s25-rebaseline-'));
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const confFut = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' });
      const devSpot = makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'DEVELOPING' });
      const b0 = barAt(t0, 0, 100.8, 101.2, 100.6, 100.9);
      const b1 = barAt(t0, 1, 100.9, 101.1, 100.7, 100.8);
      const b2 = barAt(t0, 2, 100.8, 101.0, 100.6, 100.7);

      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b0, futuresPlan: confFut, spotPlan: devSpot, closedRaw15m: [b0] })
      );
      const b0Conf = mgr.getAllObservations().find((r) => r.candleOpenTs === b0.timestamp && r.market === 'FUTURES')!;
      assert.equal(b0Conf.structuralOutcome.status, 'PENDING_ENTRY');

      // Jump directly to b2 (skipping b1)
      const r2 = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b2, futuresPlan: confFut, spotPlan: devSpot, closedRaw15m: [b0, b1, b2] })
      );
      assert.equal(r2.gapDetected, true);
      assert.equal(r2.recordedIds.length, 2);

      const b0ConfAfter = mgr.getAllObservations().find((r) => r.id === b0Conf.id)!;
      assert.equal(
        b0ConfAfter.structuralOutcome.status,
        'PENDING_ENTRY',
        'Existing active CONFIRMED observation must remain unclosed across POST_GAP_REBASELINE'
      );
      const b2Fut = mgr.getAllObservations().find((r) => r.candleOpenTs === b2.timestamp && r.market === 'FUTURES')!;
      const b2Spot = mgr.getAllObservations().find((r) => r.candleOpenTs === b2.timestamp && r.market === 'SPOT')!;
      assert.equal(b2Fut.transitionReason, 'POST_GAP_REBASELINE');
      assert.equal(b2Spot.transitionReason, 'POST_GAP_REBASELINE');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 7) Explicit ordered replay (0 gaps) + 8) Non-aligned timestamps (+5m, +20m)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s25-align-'));
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      const b1 = barAt(t0, 1, 100, 101, 99, 100.5);
      const b2 = barAt(t0, 2, 100, 101, 99, 100.5);
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1] }));
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b2, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2] }));
      assert.equal(mgr.getDataGaps().length, 0);

      // +5m non-aligned forward bar -> missingCycleCount = 0
      const plus5mOpen = b2.timestamp + 5 * 60_000;
      const bPlus5m: ShadowEvalCandle = {
        timestamp: plus5mOpen,
        closeTime: plus5mOpen + FIFTEEN_MIN_MS - 1,
        open: 100,
        high: 101,
        low: 99,
        close: 100.5,
        provider: 'BINANCE',
      };
      const r5 = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: bPlus5m, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b2, bPlus5m] })
      );
      assert.equal(r5.gapDetected, true);
      const g5 = mgr.getDataGaps()[0];
      assert.equal(g5.reason, 'NON_ALIGNED_CYCLE_TIMESTAMP');
      assert.equal(g5.nonAligned, true);
      assert.equal(g5.deltaMs, 5 * 60_000);
      assert.equal(g5.missingCycleCount, 0);
      assert.equal(g5.firstMissingCandleOpenTs, null);

      // +20m non-aligned forward bar -> missingCycleCount = 1
      const plus20mOpen = plus5mOpen + 20 * 60_000;
      const bPlus20m: ShadowEvalCandle = {
        timestamp: plus20mOpen,
        closeTime: plus20mOpen + FIFTEEN_MIN_MS - 1,
        open: 100,
        high: 101,
        low: 99,
        close: 100.5,
        provider: 'BINANCE',
      };
      const r20 = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: bPlus20m, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [bPlus5m, bPlus20m] })
      );
      assert.equal(r20.gapDetected, true);
      const g20 = mgr.getDataGaps()[0];
      assert.equal(g20.reason, 'NON_ALIGNED_CYCLE_TIMESTAMP');
      assert.equal(g20.nonAligned, true);
      assert.equal(g20.deltaMs, 20 * 60_000);
      assert.equal(g20.missingCycleCount, 1);
      assert.equal(g20.firstMissingCandleOpenTs, plus5mOpen + FIFTEEN_MIN_MS);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 9) Non-Binance provider interruption (with skip vs exact next bar recovery & pending replay preservation)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s25-prov-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const b0 = barAt(t0, 0, 100, 101, 99, 100.5, 'BINANCE');
      const cc0 = barAt(t0, 0, 100, 101, 99, 100.5, 'CRYPTOCOMPARE');
      const b1 = barAt(t0, 1, 100, 101, 99, 100.5, 'BINANCE');
      const b3 = barAt(t0, 3, 100, 101, 99, 100.5, 'BINANCE');

      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      assert.equal(
        mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: cc0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [cc0] })).skippedReason,
        'NON_BINANCE_CANDLE_PROVIDER'
      );
      // Exact next bar b1 emits NO gap and clears pendingNonBinanceInterruption
      const r1 = mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1] }));
      assert.equal(r1.gapDetected, undefined);
      assert.equal(mgr.getDataGaps().length, 0);

      // Subsequent skip b1 -> b3 emits CYCLE_SKIPPED (not stale NON_BINANCE_PROVIDER_INTERRUPTION)
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b3, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b3] }));
      assert.equal(mgr.getDataGaps()[0].reason, 'CYCLE_SKIPPED');

      // Now verify b4 -> cc5 -> b6 emits NON_BINANCE_PROVIDER_INTERRUPTION
      const b4 = barAt(t0, 4, 100, 101, 99, 100.5, 'BINANCE');
      const cc5 = barAt(t0, 5, 100, 101, 99, 100.5, 'CRYPTOCOMPARE');
      const b6 = barAt(t0, 6, 100, 101, 99, 100.5, 'BINANCE');
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b4, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b4] }));
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: cc5, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [cc5] }));
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b6, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b6] }));
      assert.equal(mgr.getDataGaps()[0].reason, 'NON_BINANCE_PROVIDER_INTERRUPTION');
      assert.equal(mgr.getDataGaps()[0].missingCycleCount, 1);

      // Pending replay does not clobber an interleaved NON_BINANCE flag: b7 fails WAL -> cc8 -> recover on b9
      const b7 = barAt(t0, 7, 100, 101, 99, 100.5, 'BINANCE');
      const cc8 = barAt(t0, 8, 100, 101, 99, 100.5, 'CRYPTOCOMPARE');
      const b9 = barAt(t0, 9, 100, 101, 99, 100.5, 'BINANCE');
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_TMP');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => {
        mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b7, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b7] }));
      }, /EIO_WAL_TMP/);
      fs.writeFileSync = origWrite;

      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: cc8, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [cc8] }));
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b9, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b9] }));
      assert.equal(mgr.getDataGaps()[0].reason, 'NON_BINANCE_PROVIDER_INTERRUPTION');
      assert.equal(mgr.getDataGaps()[0].fromCandleOpenTs, b7.timestamp);
      assert.equal(mgr.getDataGaps()[0].toCandleOpenTs, b9.timestamp);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 10) Bounded dataGaps retention with monotonic cumulative totals across reload
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s25-bound-'));
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const totalGapsToCreate = MAX_DATA_GAPS + 5;
      const start = t0 - 1000 * FIFTEEN_MIN_MS;
      const first = barAt(start, 0, 100, 101, 99, 100.5);
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: first, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [first] })
      );
      for (let i = 1; i <= totalGapsToCreate; i++) {
        // Advance by 2 bars each time -> 1 skipped cycle per gap
        const bi = barAt(start, i * 2, 100, 101, 99, 100.5);
        mgr.processCycleSnapshotSync(
          makeSnapshotFixture({ signalCandle: bi, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [bi] })
        );
      }

      assert.equal(mgr.getDataGaps().length, MAX_DATA_GAPS);
      const cont = mgr.getContinuityMetadata();
      assert.equal(cont.totalGapEvents, totalGapsToCreate);
      assert.equal(cont.totalMissingCycles, totalGapsToCreate);
      assert.equal(cont.retainedGapCount, MAX_DATA_GAPS);
      assert.equal(cont.maxRetainedGaps, MAX_DATA_GAPS);

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      reloaded.loadFromDisk();
      assert.equal(reloaded.getDataGaps().length, MAX_DATA_GAPS);
      assert.equal(reloaded.getContinuityMetadata().totalGapEvents, totalGapsToCreate);
      assert.equal(reloaded.getContinuityMetadata().totalMissingCycles, totalGapsToCreate);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 11) Malformed persisted gap rejection + 12) Summary completeness & archive scope preservation
  {
    const validGap: ShadowDataGapRecord = {
      id: `gap-${t0}-${t0 + 2 * FIFTEEN_MIN_MS}-cycle_skipped`,
      reason: 'CYCLE_SKIPPED',
      fromCandleOpenTs: t0,
      fromCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
      toCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
      firstMissingCandleOpenTs: t0 + FIFTEEN_MIN_MS,
      missingCycleCount: 1,
      nonAligned: false,
      deltaMs: 2 * FIFTEEN_MIN_MS,
      detectedAt: new Date(t0 + 2 * FIFTEEN_MIN_MS).toISOString(),
    };
    assert.equal(isValidPersistedDataGap(validGap), true);
    assert.equal(isValidPersistedDataGap(null), false);
    assert.equal(isValidPersistedDataGap({ ...validGap, id: '' }), false);
    assert.equal(isValidPersistedDataGap({ ...validGap, reason: 'BOGUS' }), false);
    assert.equal(isValidPersistedDataGap({ ...validGap, missingCycleCount: 0 }), false);
    assert.equal(isValidPersistedDataGap({ ...validGap, deltaMs: 123 }), false);
    assert.equal(isValidPersistedDataGap({ ...validGap, toCandleOpenTs: t0 }), false);
    assert.equal(isValidPersistedDataGap({ ...validGap, detectedAt: 'not-a-date' }), false);

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s25-malformed-'));
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 2,
          archivedTerminalCount: 3,
          lastCommittedCycleCandleOpenTs: -50,
          activeObservations: [],
          recentTerminalObservations: [],
          dataGaps: [validGap, validGap, { ...validGap, id: 'bad-1', reason: 'NOPE' }, 'not-an-object'],
          totalGapEvents: 1,
          totalMissingCycles: 1,
        }),
        'utf-8'
      );

      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const lr = mgr.loadFromDisk();
      assert.equal(lr.loaded, true);
      assert.equal(lr.droppedMalformedGaps, 2);
      assert.ok(lr.droppedMalformed >= 3); // 2 bad gaps + 1 malformed watermark
      assert.equal(mgr.getDataGaps().length, 1);
      assert.equal(mgr.getDataGaps()[0].id, validGap.id);
      assert.equal(mgr.getStateSnapshotForTest().dirtyPersist, true);

      const sum = mgr.getSummary();
      assert.equal(sum.populations.confirmedEligible.all.structural.decidedCount, 0);
      assert.equal(sum.populations.confirmedEligible.all.structural.decidedWinRatePct, null);
      assert.equal(sum.includesArchivedInKpis, false);
      assert.equal(sum.archiveRetentionScope?.archiveRecordsExcludedFromKpis, 3);
      assert.equal(sum.dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
      assert.equal(sum.continuity?.continuityDegraded, true);
      assert.ok(sum.continuity?.continuityDegradedReasons?.includes('MALFORMED_WATERMARK'));
      assert.ok(sum.continuity?.continuityDegradedReasons?.includes('MALFORMED_DATA_GAPS'));
      assert.ok(sum.continuity?.continuityDegradedReasons?.includes('UNSAFE_WATERMARK_CLAMP_SKIPPED'));
      // R6: Malformed watermark is NOT clamped to gap endpoints when malformed/duplicate gaps were dropped
      assert.equal(mgr.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, null);

      // Next cycle cleans persisted file and clears dirtyPersist without fabricating a gap from an untrusted endpoint
      const b5 = barAt(t0, 5, 100, 101, 99, 100.5);
      mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b5, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b5] })
      );
      assert.equal(mgr.getStateSnapshotForTest().dirtyPersist, false);
      assert.equal(mgr.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, b5.timestamp);
      const cleaned = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
      assert.equal(cleaned.dataGaps.length, 1);
      assert.equal(cleaned.dataGaps[0].id, validGap.id);

      // Non-array dataGaps container handled safely without throwing
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 3,
          archivedTerminalCount: 0,
          activeObservations: [],
          recentTerminalObservations: [],
          dataGaps: { bad: true },
        }),
        'utf-8'
      );
      const mgr2 = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const lr2 = mgr2.loadFromDisk();
      assert.equal(lr2.loaded, true);
      assert.equal(mgr2.getDataGaps().length, 0);
      assert.equal(mgr2.getStateSnapshotForTest().dirtyPersist, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('S26: Phase 3.4.2.8b committed/pending isolation, FIFO retry queue, overflow gaps, flushPendingCycles & read-only mode', () => {
  const t0 = Date.UTC(2026, 10, 2, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });

  // 1) WAL failure preserves committed memory & disk state + 2) getSummary/getAll/getFiltered exclude pending KPIs
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s26-iso-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const longFut = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 100, entryLow: 99.5, entryHigh: 100.5, stopLoss: 98, tp1: 103, tp2: 106, tp3: 110 });
      const longSpot = makePlanFixture({ market: 'SPOT', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 100, entryLow: 99.5, entryHigh: 100.5, stopLoss: 98, tp1: 103, tp2: 106, tp3: 110 });
      const shortFut = makePlanFixture({ market: 'FUTURES', direction: 'SHORT', opportunityState: 'CONFIRMED', entryOptimal: 97.5, entryLow: 97.2, entryHigh: 97.8, stopLoss: 99.5, tp1: 94.5, tp2: 91.5, tp3: 87.5 });
      const shortSpot = makePlanFixture({ market: 'SPOT', direction: 'SHORT', opportunityState: 'CONFIRMED', entryOptimal: 97.5, entryLow: 97.2, entryHigh: 97.8, stopLoss: 99.5, tp1: 94.5, tp2: 91.5, tp3: 87.5 });

      const b0 = barAt(t0, 0, 100.6, 101.0, 100.6, 100.8);
      const b1 = barAt(t0, 1, 100.8, 100.9, 99.7, 100.1); // fills LONG entry
      const b2 = barAt(t0, 2, 100.1, 100.2, 97.0, 97.5); // hits SL -> LOSS + triggers new SHORT plans

      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: longFut, spotPlan: longSpot, closedRaw15m: [b0] }));
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b1, futuresPlan: longFut, spotPlan: longSpot, closedRaw15m: [b0, b1] }));

      const beforeBytes = fs.readFileSync(storePath, 'utf-8');
      const beforeSnap = mgr.getStateSnapshotForTest();
      assert.equal(beforeSnap.activeCount, 2);
      assert.equal(beforeSnap.terminalCount, 0);
      assert.equal(beforeSnap.commitSeq, 2);

      // Fail WAL on b2
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_ISO');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      assert.throws(() => {
        mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b2, futuresPlan: shortFut, spotPlan: shortSpot, closedRaw15m: [b0, b1, b2] }));
      }, /EIO_WAL_ISO/);
      fs.writeFileSync = origWrite;

      // Disk bytes and committed memory state untouched
      assert.equal(fs.readFileSync(storePath, 'utf-8'), beforeBytes);
      const failSnap = mgr.getStateSnapshotForTest();
      assert.equal(failSnap.activeCount, beforeSnap.activeCount);
      assert.equal(failSnap.terminalCount, beforeSnap.terminalCount);
      assert.equal(failSnap.archivedTerminalCount, beforeSnap.archivedTerminalCount);
      assert.equal(failSnap.commitSeq, beforeSnap.commitSeq);
      assert.equal(failSnap.lastCommittedCycleCandleOpenTs, b1.timestamp);
      assert.equal(failSnap.pendingCycleCount, 1);

      const ps = mgr.getPersistenceState();
      assert.equal(ps.health, 'DEGRADED_PENDING_WRITE');
      assert.equal(ps.hasPendingCommit, true);
      assert.equal(ps.pendingCommit?.stagedActiveCount, 2);
      assert.equal(ps.pendingCommit?.stagedTerminalCount, 2);

      // Public readers exclude pending observations and pending loss KPIs
      assert.equal(mgr.getAllObservations().length, 2);
      assert.ok(mgr.getAllObservations().every((r) => r.candleOpenTs === b0.timestamp));
      assert.equal(mgr.getFilteredObservations({ state: 'CONFIRMED' }).length, 2);
      const sum = mgr.getSummary();
      assert.equal(sum.dataCompleteness, 'DEGRADED_PENDING_COMMIT');
      assert.equal(sum.totalActiveInMemory, 2);
      assert.equal(sum.totalTerminalInMemory, 0);
      assert.equal(sum.populations.confirmedEligible.all.structural.decidedCount, 0);
      assert.equal(sum.populations.confirmedEligible.all.structural.losses, 0);
      assert.equal(sum.populations.confirmedEligible.all.structural.decidedWinRatePct, null);
      assert.equal(sum.populationGapWindows?.confirmedEligible.hasUnresolvedPendingCycles, true);
      assert.equal(sum.persistenceState?.health, 'DEGRADED_PENDING_WRITE');
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 3) Multiple failed cycles queue in ascending FIFO + 4) dup/stale do not inflate + 5) exact recovery & partial recovery + 8) flushPendingCycles
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s26-fifo-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      const b1 = barAt(t0, 1, 100, 101, 99, 100.5);
      const b2 = barAt(t0, 2, 100, 101, 99, 100.5);
      const b3 = barAt(t0, 3, 100, 101, 99, 100.5);

      const p1 = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 101.0, entryLow: 100.8, entryHigh: 101.2, stopLoss: 99.0, tp1: 104.0, tp2: 107.0, tp3: 111.0 });
      const p2 = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'DEVELOPING', entryOptimal: 105.0, entryLow: 104.8, entryHigh: 105.2, stopLoss: 103.0, tp1: 108.0, tp2: 111.0, tp3: 115.0 });
      const p3 = makePlanFixture({ market: 'FUTURES', direction: 'SHORT', opportunityState: 'CONFIRMED', entryOptimal: 95.0, entryLow: 94.8, entryHigh: 95.2, stopLoss: 97.0, tp1: 92.0, tp2: 89.0, tp3: 85.0 });

      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));

      let failWal = true;
      let walSuccessLimit = Number.POSITIVE_INFINITY;
      let walSuccessCount = 0;
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) {
          if (failWal || walSuccessCount >= walSuccessLimit) {
            throw new Error('EIO_WAL_FIFO');
          }
          walSuccessCount += 1;
        }
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      for (const [bar, plan] of [[b1, p1], [b2, p2], [b3, p3]] as const) {
        assert.throws(() => {
          mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: bar, futuresPlan: plan, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2, b3].filter((c) => c.timestamp <= bar.timestamp) }));
        }, /EIO_WAL_FIFO/);
      }

      // Duplicate pending polls (b1, b2) and stale/committed b0 must not inflate queue
      for (const dupBar of [b0, b1, b2]) {
        assert.throws(() => {
          mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: dupBar, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [dupBar] }));
        }, /EIO_WAL_FIFO/);
      }

      const ps = mgr.getPersistenceState();
      assert.equal(ps.pendingCycleCount, 3);
      assert.equal(ps.pendingCommit?.oldestPendingCandleOpenTs, b1.timestamp);
      assert.equal(ps.pendingCommit?.newestPendingCandleOpenTs, b3.timestamp);

      // Partial recovery via explicit flushPendingCycles(): allow b1 WAL, fail b2 WAL
      failWal = false;
      walSuccessLimit = 1;
      assert.throws(() => {
        mgr.flushPendingCycles();
      }, /EIO_WAL_FIFO/);
      assert.equal(mgr.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, b1.timestamp);
      assert.equal(mgr.getPersistenceState().pendingCycleCount, 2);
      assert.equal(mgr.getPersistenceState().pendingCommit?.oldestPendingCandleOpenTs, b2.timestamp);

      // Complete recovery via explicit flushPendingCycles() (no newer candle required)
      walSuccessLimit = Number.POSITIVE_INFINITY;
      const flushRes = mgr.flushPendingCycles();
      assert.equal(flushRes.flushedCount, 2);
      assert.equal(flushRes.remainingPendingCount, 0);
      assert.equal(mgr.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, b3.timestamp);
      assert.equal(mgr.getDataGaps().length, 0);
      assert.equal(mgr.getPersistenceState().health, 'HEALTHY');
      assert.equal(mgr.getSummary().dataCompleteness, 'COMPLETE');

      // Each original buffered snapshot preserved its exact point-in-time entryOptimal & opportunityState
      const futObs = mgr.getAllObservations().filter((r) => r.market === 'FUTURES');
      const r1 = futObs.find((r) => r.candleOpenTs === b1.timestamp)!;
      const r2 = futObs.find((r) => r.candleOpenTs === b2.timestamp)!;
      const r3 = futObs.find((r) => r.candleOpenTs === b3.timestamp)!;
      assert.equal(r1.frozenPlan.entryOptimal, 101.0);
      assert.equal(r1.opportunityStateAtCapture, 'CONFIRMED');
      assert.equal(r2.frozenPlan.entryOptimal, 105.0);
      assert.equal(r2.opportunityStateAtCapture, 'DEVELOPING');
      assert.equal(r3.frozenPlan.entryOptimal, 95.0);
      assert.equal(r3.opportunityStateAtCapture, 'CONFIRMED');
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 6) Queue overflow (18 failed cycles -> 16 retained, 2 evicted) + dup suppression + recovery + reload
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s26-overflow-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));

      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_OVF');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      const totalFailed = MAX_PENDING_CYCLES + 2; // 18
      for (let i = 1; i <= totalFailed; i++) {
        const bi = barAt(t0, i, 100, 101, 99, 100.5);
        const pi = makePlanFixture({
          market: 'FUTURES',
          direction: 'LONG',
          opportunityState: 'CONFIRMED',
          entryOptimal: 100 + i * 2,
          entryLow: 99.8 + i * 2,
          entryHigh: 100.2 + i * 2,
          stopLoss: 98 + i * 2,
          tp1: 103 + i * 2,
          tp2: 106 + i * 2,
          tp3: 110 + i * 2,
        });
        assert.throws(() => {
          mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: bi, futuresPlan: pi, spotPlan: watchSpot, closedRaw15m: [bi] }));
        }, /EIO_WAL_OVF/);
      }

      // Duplicate polls of both already-evicted bar1 and currently-queued bar5 cause no extra overflow
      for (const dupIdx of [1, 5, 18]) {
        const bd = barAt(t0, dupIdx, 100, 101, 99, 100.5);
        assert.throws(() => {
          mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: bd, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [bd] }));
        }, /EIO_WAL_OVF/);
      }

      const ps = mgr.getPersistenceState();
      assert.equal(ps.pendingCycleCount, MAX_PENDING_CYCLES);
      assert.equal(ps.pendingOverflowCount, 2);
      assert.equal(ps.pendingCommit?.oldestPendingCandleOpenTs, barAt(t0, 3, 100, 101, 99, 100.5).timestamp);
      assert.equal(ps.pendingCommit?.newestPendingCandleOpenTs, barAt(t0, 18, 100, 101, 99, 100.5).timestamp);

      // Recover on bar19
      fs.writeFileSync = origWrite;
      const b19 = barAt(t0, 19, 100, 101, 99, 100.5);
      const p19 = makePlanFixture({
        market: 'FUTURES',
        direction: 'LONG',
        opportunityState: 'CONFIRMED',
        entryOptimal: 138,
        entryLow: 137.8,
        entryHigh: 138.2,
        stopLoss: 136,
        tp1: 141,
        tp2: 144,
        tp3: 148,
      });
      const rec = mgr.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b19, futuresPlan: p19, spotPlan: watchSpot, closedRaw15m: [b19] })
      );
      assert.equal(rec.flushedPendingCycles, MAX_PENDING_CYCLES);
      assert.equal(mgr.getPersistenceState().health, 'HEALTHY');
      assert.equal(mgr.getPersistenceState().pendingCycleCount, 0);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 0);

      const gaps = mgr.getDataGaps();
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0].reason, 'PENDING_QUEUE_OVERFLOW');
      assert.equal(gaps[0].missingCycleCount, 2);
      assert.equal(mgr.getContinuityMetadata().totalOverflowDroppedCycles, 2);

      // Verify bar3..bar19 committed once each (bar1 & bar2 were dropped and never fabricated)
      const futTs = mgr
        .getAllObservations()
        .filter((r) => r.market === 'FUTURES' && r.candleOpenTs > b0.timestamp)
        .map((r) => r.candleOpenTs)
        .sort((a, b) => a - b);
      assert.equal(futTs.length, 17);
      for (let i = 3; i <= 19; i++) {
        assert.equal(futTs[i - 3], t0 + i * FIFTEEN_MIN_MS);
      }

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const lr = reloaded.loadFromDisk();
      assert.equal(lr.loaded, true);
      assert.equal(lr.droppedMalformedGaps, 0);
      assert.equal(reloaded.getDataGaps()[0].reason, 'PENDING_QUEUE_OVERFLOW');
      assert.equal(reloaded.getContinuityMetadata().totalOverflowDroppedCycles, 2);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 7) Queue overflow on a fresh store (watermark === null) emits PENDING_QUEUE_OVERFLOW on recovery
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s26-fresh-ovf-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_FRESH');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      for (let i = 1; i <= MAX_PENDING_CYCLES + 2; i++) {
        const bi = barAt(t0, i, 100, 101, 99, 100.5);
        assert.throws(() => {
          mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: bi, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [bi] }));
        }, /EIO_WAL_FRESH/);
      }
      assert.equal(mgr.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, null);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 2);

      fs.writeFileSync = origWrite;
      const b19 = barAt(t0, 19, 100, 101, 99, 100.5);
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b19, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b19] }));
      assert.equal(mgr.getDataGaps().length, 1);
      assert.equal(mgr.getDataGaps()[0].reason, 'PENDING_QUEUE_OVERFLOW');
      assert.equal(mgr.getDataGaps()[0].missingCycleCount, 2);
      assert.equal(mgr.getContinuityMetadata().totalOverflowDroppedCycles, 2);
      assert.equal(isValidPersistedDataGap(mgr.getDataGaps()[0]), true);

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
      assert.equal(reloaded.getDataGaps()[0].reason, 'PENDING_QUEUE_OVERFLOW');
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // 9) Read-only mode (disableWrite: true and env ZECPULSE_DISABLE_SHADOW_WRITE=1) causes 0 filesystem mutations
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s26-ro-'));
    const origWrite = fs.writeFileSync;
    const origAppend = fs.appendFileSync;
    const origRename = fs.renameSync;
    const origUnlink = fs.unlinkSync;
    const origMkdir = fs.mkdirSync;
    const origEnv = process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
    try {
      const storePath = path.join(tmpDir, 'nested', 'shadow.json');
      const archivePath = path.join(tmpDir, 'nested', 'archive.jsonl');
      let fsMutations = 0;
      fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        fsMutations += 1;
        return origWrite(...args);
      }) as typeof fs.writeFileSync;
      fs.appendFileSync = ((...args: Parameters<typeof fs.appendFileSync>) => {
        fsMutations += 1;
        return origAppend(...args);
      }) as typeof fs.appendFileSync;
      fs.renameSync = ((...args: Parameters<typeof fs.renameSync>) => {
        fsMutations += 1;
        return origRename(...args);
      }) as typeof fs.renameSync;
      fs.unlinkSync = ((...args: Parameters<typeof fs.unlinkSync>) => {
        fsMutations += 1;
        return origUnlink(...args);
      }) as typeof fs.unlinkSync;
      fs.mkdirSync = ((...args: Parameters<typeof fs.mkdirSync>) => {
        fsMutations += 1;
        return origMkdir(...args);
      }) as typeof fs.mkdirSync;

      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      const b2 = barAt(t0, 2, 100, 101, 99, 100.5);

      const roFlagMgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: true });
      roFlagMgr.loadFromDisk();
      roFlagMgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      roFlagMgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b2, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b2] }));
      assert.equal(roFlagMgr.getPersistenceState().health, 'READ_ONLY');
      assert.equal(roFlagMgr.getPersistenceState().readOnly, true);
      assert.equal(roFlagMgr.getStateSnapshotForTest().lastCommittedCycleCandleOpenTs, b2.timestamp);
      assert.equal(roFlagMgr.getDataGaps().length, 1);

      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      const roEnvMgr = new ShadowObserverManager({ storePath, archivePath });
      roEnvMgr.loadFromDisk();
      roEnvMgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      assert.equal(roEnvMgr.getPersistenceState().health, 'READ_ONLY');

      assert.equal(fsMutations, 0, 'Read-only mode must perform zero filesystem mutations');
    } finally {
      fs.writeFileSync = origWrite;
      fs.appendFileSync = origAppend;
      fs.renameSync = origRename;
      fs.unlinkSync = origUnlink;
      fs.mkdirSync = origMkdir;
      if (origEnv === undefined) delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      else process.env.ZECPULSE_DISABLE_SHADOW_WRITE = origEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('S27: Phase 3.4.2.8b.2 targeted durability and continuity remediation (F1-F10)', async () => {
  const t0 = Date.UTC(2026, 10, 10, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });

  const makeBarTs = (openTs: number, o = 100, h = 101, l = 99, c = 100.5, provider: 'BINANCE' | 'CRYPTOCOMPARE' = 'BINANCE'): ShadowEvalCandle => ({
    timestamp: openTs,
    closeTime: openTs + FIFTEEN_MIN_MS - 1,
    open: o,
    high: h,
    low: l,
    close: c,
    provider,
  });

  // F1: Mixed skipped-cycle (bar1, bar2) + overflow (bar3..bar20, 2 dropped bar3 & bar4) -> no inflation across reload
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s27-f1-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));

      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_F1');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      // Skip bar1 & bar2 completely; fail WAL for bar3..bar20 (18 cycles -> bar3 & bar4 evicted, bar5..bar20 retained)
      for (let i = 3; i <= 20; i++) {
        const bi = barAt(t0, i, 100, 101, 99, 100.5);
        assert.throws(() => {
          mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: bi, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [bi] }));
        }, /EIO_WAL_F1/);
      }

      fs.writeFileSync = origWrite;
      const b21 = barAt(t0, 21, 100, 101, 99, 100.5);
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b21, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b21] }));

      const gaps = mgr.getDataGaps();
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0].reason, 'PENDING_QUEUE_OVERFLOW');
      assert.equal(gaps[0].missingCycleCount, 4);
      assert.equal(gaps[0].overflowDroppedCount, 2);
      assert.equal(gaps[0].overflowFirstDroppedOpenTs, t0 + 3 * FIFTEEN_MIN_MS);
      assert.equal(gaps[0].overflowLastDroppedOpenTs, t0 + 4 * FIFTEEN_MIN_MS);
      assert.equal(gaps[0].firstMissingCandleOpenTs, t0 + FIFTEEN_MIN_MS);
      assert.equal(mgr.getContinuityMetadata().totalOverflowDroppedCycles, 2);
      assert.equal(isValidPersistedDataGap(gaps[0]), true);

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const lr = reloaded.loadFromDisk();
      assert.equal(lr.loaded, true);
      assert.equal(lr.droppedMalformedGaps, 0);
      assert.equal(reloaded.getContinuityMetadata().totalOverflowDroppedCycles, 2, 'Reload must not inflate totalOverflowDroppedCycles to missingCycleCount (4)');
      assert.equal(reloaded.getContinuityMetadata().totalMissingCycles, 4);
      assert.equal(reloaded.getDataGaps()[0].overflowDroppedCount, 2);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // F2: Post-WAL store failure during flushPendingCycles preserves incoming cycle; pre-commit WAL failure while postWalFailure is set does not shift pending entry
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s27-f2-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      const b1 = barAt(t0, 1, 100, 101, 99, 100.5);
      const b2 = barAt(t0, 2, 100, 101, 99, 100.5);
      const b3 = barAt(t0, 3, 100, 101, 99, 100.5);
      const p1 = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 101, entryLow: 100.8, entryHigh: 101.2, stopLoss: 99, tp1: 104, tp2: 107, tp3: 111 });
      const p2 = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'DEVELOPING', entryOptimal: 105, entryLow: 104.8, entryHigh: 105.2, stopLoss: 103, tp1: 108, tp2: 111, tp3: 115 });
      const p3 = makePlanFixture({ market: 'FUTURES', direction: 'SHORT', opportunityState: 'CONFIRMED', entryOptimal: 95, entryLow: 94.8, entryHigh: 95.2, stopLoss: 97, tp1: 92, tp2: 89, tp3: 85 });

      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));

      let failMode: 'NONE' | 'WAL' | 'STORE' = 'WAL';
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        const s = String(p);
        if (failMode === 'WAL' && s.includes('.wal.json')) throw new Error('EIO_WAL_F2');
        if (failMode === 'STORE' && s.includes('shadow.json.tmp.')) throw new Error('EIO_STORE_F2');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      // b1 fails pre-commit WAL -> queued
      assert.throws(() => {
        mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b1, futuresPlan: p1, spotPlan: watchSpot, closedRaw15m: [b0, b1] }));
      }, /EIO_WAL_F2/);
      assert.equal(mgr.getPersistenceState().pendingCycleCount, 1);

      // b2 arrives while b1 WAL succeeds and main store fails -> b1 in pendingWalCommit, b2 preserved in pendingCycles!
      failMode = 'STORE';
      assert.throws(() => {
        mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b2, futuresPlan: p2, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2] }));
      }, /EIO_STORE_F2/);
      assert.equal(mgr.getPersistenceState().pendingCycleCount, 1, 'Incoming b2 must be queued when b1 flush fails post-WAL');
      assert.equal(mgr.getPersistenceState().pendingCommit?.oldestPendingCandleOpenTs, b2.timestamp);
      assert.equal(mgr.getPersistenceState().pendingWalCommit?.cycleCandleOpenTs, b1.timestamp);

      // Now WAL fails while postWalFailure is already true -> flushPendingCycles must NOT shift b2 off the queue!
      failMode = 'WAL';
      assert.throws(() => {
        mgr.flushPendingCycles();
      }, /EIO_WAL_F2/);
      assert.equal(mgr.getPersistenceState().pendingCycleCount, 1, 'Pre-commit WAL failure on b2 must not drop b2 even when postWalFailure was true');
      assert.equal(mgr.getPersistenceState().pendingCommit?.oldestPendingCandleOpenTs, b2.timestamp);
      assert.equal(mgr.getPersistenceState().pendingWalCommit?.cycleCandleOpenTs, b1.timestamp);

      // Disk recovers -> b3 arrives -> commits [b0, b1, b2, b3] with 0 gaps!
      failMode = 'NONE';
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b3, futuresPlan: p3, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2, b3] }));
      assert.equal(mgr.getDataGaps().length, 0);
      assert.equal(mgr.getPersistenceState().health, 'HEALTHY');
      assert.equal(mgr.getPersistenceState().pendingWalCommit, null);
      const futTs = mgr.getAllObservations().filter((r) => r.market === 'FUTURES').map((r) => r.candleOpenTs).sort((a, b) => a - b);
      assert.deepEqual(futTs, [b0.timestamp, b1.timestamp, b2.timestamp, b3.timestamp]);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // F3: Public API reads remain atomically consistent during post-WAL store failure; WAL recovers cleanly on restart
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s27-f3-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.loadFromDisk();

      const longFut = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 100, entryLow: 99.5, entryHigh: 100.5, stopLoss: 98, tp1: 103, tp2: 106, tp3: 110 });
      const b0 = barAt(t0, 0, 100.6, 101.0, 100.6, 100.8);
      const b1 = barAt(t0, 1, 100.8, 100.9, 99.7, 100.1); // fills LONG
      const b3 = barAt(t0, 3, 100.1, 100.2, 97.0, 97.5); // creates gap + terminates

      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: longFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b1, futuresPlan: longFut, spotPlan: watchSpot, closedRaw15m: [b0, b1] }));

      const beforeSeq = mgr.getPersistenceState().commitSeq;
      const beforeObs = mgr.getAllObservations();

      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('shadow.json.tmp.')) throw new Error('EIO_STORE_F3');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      assert.throws(() => {
        mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b3, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b3] }));
      }, /EIO_STORE_F3/);
      fs.writeFileSync = origWrite;

      // Committed APIs stay completely consistent with bar1 & beforeSeq (no split-brain leak of bar3 observations or gap)
      const ps = mgr.getPersistenceState();
      assert.equal(ps.health, 'DEGRADED_POST_WAL_FAILURE');
      assert.equal(ps.commitSeq, beforeSeq);
      assert.equal(ps.lastCommittedCycleCandleOpenTs, b1.timestamp);
      assert.equal(mgr.getDataGaps().length, 0);
      assert.equal(mgr.getAllObservations().length, beforeObs.length);
      assert.equal(mgr.getFilteredObservations({ state: 'CONFIRMED' }).length, 1);
      assert.equal(mgr.getAllObservations().some((r) => r.candleOpenTs === b3.timestamp), false);
      const sum = mgr.getSummary();
      assert.equal(sum.dataCompleteness, 'DEGRADED_PENDING_COMMIT');
      assert.equal(sum.continuity?.lastCommittedCycleCandleOpenTs, b1.timestamp);
      assert.equal(sum.continuity?.totalGapEvents, 0);
      assert.equal(sum.totalActiveInMemory, 1);

      // In-flight WAL state is exposed separately via pendingWalCommit
      assert.equal(ps.pendingWalCommit?.commitSeq, beforeSeq + 1);
      assert.equal(ps.pendingWalCommit?.cycleCandleOpenTs, b3.timestamp);
      assert.equal(ps.pendingWalCommit?.gapCount, 1);

      // Restart recovers WAL atomically
      const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const lr = restarted.loadFromDisk();
      assert.equal(lr.loaded, true);
      assert.equal(lr.recoveredFromWal, true);
      assert.equal(restarted.getPersistenceState().lastCommittedCycleCandleOpenTs, b3.timestamp);
      assert.equal(restarted.getDataGaps().length, 1);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // F4: flushPendingCycles retries dirtyPersist/pendingCommit/pendingWalCommit even when pendingCycles is empty
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s27-f4-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);

      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));

      // Inject duplicate gap / internal inconsistency by planting WAL with same watermark so loadFromDisk sets dirtyPersist = true
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
      raw.commitSeq = 5;
      fs.writeFileSync(`${storePath}.wal.json`, JSON.stringify(raw), 'utf-8');

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().recoveredFromWal, true);
      assert.equal(reloaded.getPersistenceState().dirtyPersist, true);

      // Fail WAL on duplicate b0 flush -> pendingCommit is set while pendingCycles remains empty!
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_F4');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => {
        reloaded.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      }, /EIO_WAL_F4/);
      fs.writeFileSync = origWrite;

      assert.equal(reloaded.getPersistenceState().pendingCycleCount, 0);
      assert.equal(reloaded.getPersistenceState().hasPendingCommit, true);
      assert.equal(reloaded.getPersistenceState().health, 'DEGRADED_PENDING_WRITE');

      // flushPendingCycles clears stuck pendingCommit with empty queue
      const fRes = reloaded.flushPendingCycles();
      assert.equal(fRes.flushedCount, 0);
      assert.equal(fRes.dirtyFlushed, true);
      assert.equal(fRes.remainingPendingCount, 0);
      assert.equal(reloaded.getPersistenceState().health, 'HEALTHY');
      assert.equal(reloaded.getPersistenceState().dirtyPersist, false);
      assert.equal(reloaded.getPersistenceState().pendingCommit, null);

      // Also verify flushPendingCycles materializes a pendingWalCommit with empty pendingCycles
      const b1 = barAt(t0, 1, 100, 101, 99, 100.5);
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('shadow.json.tmp.')) throw new Error('EIO_STORE_F4');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => {
        reloaded.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1] }));
      }, /EIO_STORE_F4/);
      fs.writeFileSync = origWrite;

      assert.equal(reloaded.getPersistenceState().pendingCycleCount, 0);
      assert.equal(reloaded.getPersistenceState().pendingWalCommit?.cycleCandleOpenTs, b1.timestamp);
      const fRes2 = reloaded.flushPendingCycles();
      assert.equal(fRes2.dirtyFlushed, true);
      assert.equal(reloaded.getPersistenceState().health, 'HEALTHY');
      assert.equal(reloaded.getPersistenceState().pendingWalCommit, null);
      assert.equal(reloaded.getPersistenceState().lastCommittedCycleCandleOpenTs, b1.timestamp);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // F5: Corrupt store + archive-only recovery, corrupt store unrecoverable, and malformed watermark -> DEGRADED_RECOVERY_LIMITED
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s27-f5-'));
    try {
      // a) Archive-only recovery from corrupt store
      const storeA = path.join(tmpDir, 'a-shadow.json');
      const archA = path.join(tmpDir, 'a-archive.jsonl');
      const seedMgr = new ShadowObserverManager({ storePath: storeA, archivePath: archA, disableWrite: false });
      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      seedMgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      const termRec = seedMgr.getAllObservations()[0];
      fs.writeFileSync(archA, JSON.stringify(termRec) + '\n', 'utf-8');
      fs.writeFileSync(storeA, '{corrupt json', 'utf-8');

      const mgrA = new ShadowObserverManager({ storePath: storeA, archivePath: archA, disableWrite: false });
      const lrA = mgrA.loadFromDisk();
      assert.equal(lrA.loaded, true);
      assert.equal(lrA.recoveredCorrupt, true);
      assert.equal(mgrA.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
      assert.equal(mgrA.getContinuityMetadata().legacyWatermarkBootstrap, false);
      assert.ok(mgrA.getContinuityMetadata().continuityDegradedReasons?.includes('CORRUPT_STORE_ARCHIVE_ONLY_RECOVERY'));

      // Persists across flush & reload
      mgrA.flushPendingCycles();
      const mgrA2 = new ShadowObserverManager({ storePath: storeA, archivePath: archA, disableWrite: false });
      mgrA2.loadFromDisk();
      assert.equal(mgrA2.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
      assert.equal(mgrA2.getContinuityMetadata().continuityDegraded, true);

      // b) Corrupt store with no WAL or archive
      const storeB = path.join(tmpDir, 'b-shadow.json');
      const archB = path.join(tmpDir, 'b-archive.jsonl');
      fs.writeFileSync(storeB, 'NOT JSON', 'utf-8');
      const mgrB = new ShadowObserverManager({ storePath: storeB, archivePath: archB, disableWrite: false });
      const lrB = mgrB.loadFromDisk();
      assert.equal(lrB.loaded, false);
      assert.equal(lrB.recoveredCorrupt, true);
      assert.equal(mgrB.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
      assert.ok(mgrB.getContinuityMetadata().continuityDegradedReasons?.includes('CORRUPT_STORE_UNRECOVERABLE'));

      // c) Malformed watermark on store with records -> NOT COMPLETE_WITH_LEGACY_START, watermark initialized to max record
      const storeC = path.join(tmpDir, 'c-shadow.json');
      const archC = path.join(tmpDir, 'c-archive.jsonl');
      fs.writeFileSync(
        storeC,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 1,
          archivedTerminalCount: 0,
          lastCommittedCycleCandleOpenTs: 'bad-wm',
          activeObservations: [],
          recentTerminalObservations: [termRec],
        }),
        'utf-8'
      );
      const mgrC = new ShadowObserverManager({ storePath: storeC, archivePath: archC, disableWrite: false });
      mgrC.loadFromDisk();
      assert.equal(mgrC.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
      assert.equal(mgrC.getContinuityMetadata().legacyWatermarkBootstrap, false);
      assert.equal(mgrC.getContinuityMetadata().lastCommittedCycleCandleOpenTs, termRec.candleOpenTs);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // F6: Fresh-store non-contiguous overflow, sub-15m non-aligned overflow, and deltaMs === 15m sub-grid overflow
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s27-f6-'));
    const origWrite = fs.writeFileSync;
    try {
      const blockWal = () => {
        fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
          if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_F6');
          return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
        }) as typeof fs.writeFileSync;
      };

      // a) Fresh-store non-contiguous overflow: bar1, bar2 dropped; bar3, bar4 unseen; bar5..bar20 queued
      const mgrA = new ShadowObserverManager({ storePath: path.join(tmpDir, 'a.json'), archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
      blockWal();
      for (const idx of [1, 2, ...Array.from({ length: 16 }, (_, k) => k + 5)]) {
        const bi = barAt(t0, idx, 100, 101, 99, 100.5);
        assert.throws(() => mgrA.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: bi, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [bi] })), /EIO_WAL_F6/);
      }
      fs.writeFileSync = origWrite;
      const b21 = barAt(t0, 21, 100, 101, 99, 100.5);
      mgrA.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b21, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b21] }));
      const gA = mgrA.getDataGaps()[0];
      assert.equal(gA.intervalLeftInclusive, true);
      assert.equal(gA.missingCycleCount, 4);
      assert.equal(gA.overflowDroppedCount, 2);
      assert.equal(gA.overflowFirstDroppedOpenTs, t0 + FIFTEEN_MIN_MS);
      assert.equal(gA.overflowLastDroppedOpenTs, t0 + 2 * FIFTEEN_MIN_MS);
      assert.equal(isValidPersistedDataGap(gA), true);

      // b) Sub-15m non-aligned overflow: bar0 committed, bar0+1m..bar0+18m fail WAL -> bar0+1m, bar0+2m evicted
      const mgrB = new ShadowObserverManager({ storePath: path.join(tmpDir, 'b.json'), archivePath: path.join(tmpDir, 'b.jsonl'), disableWrite: false });
      const b0 = makeBarTs(t0);
      mgrB.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      blockWal();
      for (let m = 1; m <= 18; m++) {
        const bm = makeBarTs(t0 + m * 60_000);
        assert.throws(() => mgrB.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: bm, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [bm] })), /EIO_WAL_F6/);
      }
      fs.writeFileSync = origWrite;
      const b19m = makeBarTs(t0 + 19 * 60_000);
      mgrB.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b19m, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b19m] }));
      const gB = mgrB.getDataGaps().find((g) => g.reason === 'PENDING_QUEUE_OVERFLOW')!;
      assert.equal(gB.firstMissingCandleOpenTs, t0 + 60_000);
      assert.ok(gB.firstMissingCandleOpenTs! < gB.toCandleOpenTs);
      assert.equal(gB.nonAligned, true);
      assert.equal(isValidPersistedDataGap(gB), true);

      // c) deltaMs === 15m sub-grid overflow: bar0 committed; bar0+1m, bar0+2m then bar1..bar16 fail WAL
      const mgrC = new ShadowObserverManager({ storePath: path.join(tmpDir, 'c.json'), archivePath: path.join(tmpDir, 'c.jsonl'), disableWrite: false });
      mgrC.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      blockWal();
      for (const ts of [t0 + 60_000, t0 + 120_000, ...Array.from({ length: 16 }, (_, k) => t0 + (k + 1) * FIFTEEN_MIN_MS)]) {
        const bt = makeBarTs(ts);
        assert.throws(() => mgrC.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: bt, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [bt] })), /EIO_WAL_F6/);
      }
      fs.writeFileSync = origWrite;
      const b17 = barAt(t0, 17, 100, 101, 99, 100.5);
      mgrC.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b17, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b17] }));
      const gC = mgrC.getDataGaps()[0];
      assert.equal(gC.deltaMs, FIFTEEN_MIN_MS);
      assert.equal(gC.nonAligned, true);
      assert.equal(gC.firstMissingCandleOpenTs, t0 + 60_000);
      assert.equal(gC.overflowDroppedCount, 2);
      assert.equal(isValidPersistedDataGap(gC), true);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // F7: Population gap windows (active lifetime, INCOMPLETE_DATA lifetime, strict interior boundary, overlap merging, retention truncation)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s27-f7-'));
    try {
      // a) Active CONFIRMED + INCOMPLETE_DATA-terminated CONFIRMED spanning a gap
      const mgr = new ShadowObserverManager({ storePath: path.join(tmpDir, 'a.json'), archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
      const longFut = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 100, entryLow: 99.5, entryHigh: 100.5, stopLoss: 98, tp1: 103, tp2: 106, tp3: 110 });
      const b0 = barAt(t0, 0, 100.6, 101.0, 100.6, 100.8);
      const b1 = barAt(t0, 1, 100.8, 100.9, 99.7, 100.1); // fills LONG
      const b3 = barAt(t0, 3, 100.1, 100.5, 99.8, 100.2); // bar2 missing in closedRaw15m -> INCOMPLETE_DATA

      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: longFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b1, futuresPlan: longFut, spotPlan: watchSpot, closedRaw15m: [b0, b1] }));
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b3, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b3] }));

      const confRec = mgr.getAllObservations().find((r) => r.population === 'CONFIRMED_ELIGIBLE')!;
      assert.equal(confRec.structuralOutcome.status, 'INCOMPLETE_DATA');
      const win = mgr.getSummary().populationGapWindows!.confirmedEligible;
      assert.equal(win.hasGapsInWindow, true, 'INCOMPLETE_DATA record terminated by missing bar2 must overlap gap (bar1, bar3)');
      assert.equal(win.totalGapEventsInWindow, 1);
      assert.equal(win.totalMissingCyclesInWindow, 1);
      assert.equal(win.latestEvaluationCandleOpenTs, t0 + 2 * FIFTEEN_MIN_MS);

      // b) Active CONFIRMED still open across a gap (when bar2 IS in closedRaw15m so evaluation keeps it active, while cycle skipped bar2)
      const mgrAct = new ShadowObserverManager({ storePath: path.join(tmpDir, 'act.json'), archivePath: path.join(tmpDir, 'act.jsonl'), disableWrite: false });
      const b2 = barAt(t0, 2, 100.1, 100.5, 99.8, 100.2);
      mgrAct.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: longFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      mgrAct.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b1, futuresPlan: longFut, spotPlan: watchSpot, closedRaw15m: [b0, b1] }));
      mgrAct.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b3, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2, b3] }));
      const actWin = mgrAct.getSummary().populationGapWindows!.confirmedEligible;
      assert.equal(actWin.hasGapsInWindow, true, 'Active observation lifetime extends to watermark and overlaps gap (bar1, bar3)');
      assert.equal(actWin.latestEvaluationCandleOpenTs, b3.timestamp);

      // c) Terminal bar0 WATCH followed strictly later by gap (bar0, bar2) -> false
      const watchRec = mgr.getAllObservations().find((r) => r.population === 'COUNTERFACTUAL' && r.candleOpenTs === b0.timestamp)!;
      const gap02: ShadowDataGapRecord = {
        id: 'g02',
        reason: 'CYCLE_SKIPPED',
        fromCandleOpenTs: t0,
        fromCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
        toCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
        firstMissingCandleOpenTs: t0 + FIFTEEN_MIN_MS,
        missingCycleCount: 1,
        nonAligned: false,
        deltaMs: 2 * FIFTEEN_MIN_MS,
        detectedAt: new Date(t0 + 2 * FIFTEEN_MIN_MS).toISOString(),
      };
      const baseCont = mgr.getContinuityMetadata();
      const strictlyLaterSum = computeShadowSummary([watchRec], {
        activeCount: 0,
        terminalCount: 1,
        archivedTerminalCount: 0,
        continuity: { ...baseCont, recentGaps: [gap02], totalGapEvents: 1, totalMissingCycles: 1, retainedGapCount: 1, lastCommittedCycleCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS },
      });
      assert.equal(strictlyLaterSum.populationGapWindows!.counterfactual.hasGapsInWindow, false);

      // d) Overlapping gaps merge before counting events & missing cycles
      const gap04: ShadowDataGapRecord = {
        id: 'g04',
        reason: 'CYCLE_SKIPPED',
        fromCandleOpenTs: t0,
        fromCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
        toCandleOpenTs: t0 + 4 * FIFTEEN_MIN_MS,
        firstMissingCandleOpenTs: t0 + FIFTEEN_MIN_MS,
        missingCycleCount: 3,
        nonAligned: false,
        deltaMs: 4 * FIFTEEN_MIN_MS,
        detectedAt: new Date(t0 + 4 * FIFTEEN_MIN_MS).toISOString(),
      };
      const watchRec5 = { ...structuredClone(watchRec), id: 'w5', dedupKey: 'w5', candleOpenTs: t0 + 5 * FIFTEEN_MIN_MS, candleCloseTs: t0 + 6 * FIFTEEN_MIN_MS - 1 };
      const mergedSum = computeShadowSummary([watchRec, watchRec5], {
        activeCount: 0,
        terminalCount: 2,
        archivedTerminalCount: 0,
        continuity: { ...baseCont, recentGaps: [gap04, gap02], totalGapEvents: 2, totalMissingCycles: 4, retainedGapCount: 2, lastCommittedCycleCandleOpenTs: t0 + 5 * FIFTEEN_MIN_MS },
      });
      assert.equal(mergedSum.populationGapWindows!.counterfactual.totalGapEventsInWindow, 1);
      assert.equal(mergedSum.populationGapWindows!.counterfactual.totalMissingCyclesInWindow, 3);

      // e) Retention truncation reporting when totalGapEvents > recentGaps.length
      const recentOnlyGap: ShadowDataGapRecord = {
        ...gap02,
        id: 'g-recent',
        fromCandleOpenTs: t0 + 100 * FIFTEEN_MIN_MS,
        fromCandleCloseTs: t0 + 101 * FIFTEEN_MIN_MS - 1,
        toCandleOpenTs: t0 + 102 * FIFTEEN_MIN_MS,
        firstMissingCandleOpenTs: t0 + 101 * FIFTEEN_MIN_MS,
      };
      const truncSum = computeShadowSummary([watchRec], {
        activeCount: 0,
        terminalCount: 1,
        archivedTerminalCount: 0,
        continuity: { ...baseCont, recentGaps: [recentOnlyGap], totalGapEvents: 205, totalMissingCycles: 205, retainedGapCount: 1 },
      });
      assert.equal(truncSum.populationGapWindows!.counterfactual.retentionTruncated, true);
      assert.equal(truncSum.populationGapWindows!.counterfactual.globalGapCountOutsideRetention, 204);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // F8: Strict persisted data-gap validation and cross-field loadFromDisk checks
  {
    const baseGap: ShadowDataGapRecord = {
      id: 'g-base',
      reason: 'CYCLE_SKIPPED',
      fromCandleOpenTs: t0,
      fromCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
      toCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
      firstMissingCandleOpenTs: t0 + FIFTEEN_MIN_MS,
      missingCycleCount: 1,
      nonAligned: false,
      deltaMs: 2 * FIFTEEN_MIN_MS,
      detectedAt: new Date(t0 + 2 * FIFTEEN_MIN_MS).toISOString(),
    };
    assert.equal(isValidPersistedDataGap({ ...baseGap, firstMissingCandleOpenTs: t0 + 3 * FIFTEEN_MIN_MS }), false);
    assert.equal(isValidPersistedDataGap({ ...baseGap, firstMissingCandleOpenTs: t0 }), false);
    assert.equal(isValidPersistedDataGap({ ...baseGap, missingCycleCount: 999 }), false);
    assert.equal(isValidPersistedDataGap({ ...baseGap, nonAligned: true }), false);
    assert.equal(
      isValidPersistedDataGap({
        ...baseGap,
        reason: 'PENDING_QUEUE_OVERFLOW',
        toCandleOpenTs: t0 + FIFTEEN_MIN_MS,
        deltaMs: FIFTEEN_MIN_MS,
        firstMissingCandleOpenTs: t0 + 60_000,
        nonAligned: false,
      }),
      false
    );
    assert.equal(
      isValidPersistedDataGap({
        ...baseGap,
        reason: 'PENDING_QUEUE_OVERFLOW',
        overflowDroppedCount: 5,
      }),
      false
    );

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s27-f8-'));
    try {
      // Counter mismatch: totalGapEvents: 0 with totalMissingCycles: 10
      const storeA = path.join(tmpDir, 'a.json');
      fs.writeFileSync(
        storeA,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 1,
          archivedTerminalCount: 0,
          lastCommittedCycleCandleOpenTs: t0,
          activeObservations: [],
          recentTerminalObservations: [],
          dataGaps: [],
          totalGapEvents: 0,
          totalMissingCycles: 10,
        }),
        'utf-8'
      );
      const mgrA = new ShadowObserverManager({ storePath: storeA, archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
      mgrA.loadFromDisk();
      assert.equal(mgrA.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
      assert.equal(mgrA.getPersistenceState().dirtyPersist, true);
      assert.ok(mgrA.getContinuityMetadata().continuityDegradedReasons?.includes('INCONSISTENT_MISSING_CYCLE_COUNTER'));

      // Watermark behind persisted gap [bar5..bar10] -> clamped to bar10, bar8 rejected as OUT_OF_ORDER_CYCLE
      const gap510: ShadowDataGapRecord = {
        id: 'g510',
        reason: 'CYCLE_SKIPPED',
        fromCandleOpenTs: t0 + 5 * FIFTEEN_MIN_MS,
        fromCandleCloseTs: t0 + 6 * FIFTEEN_MIN_MS - 1,
        toCandleOpenTs: t0 + 10 * FIFTEEN_MIN_MS,
        firstMissingCandleOpenTs: t0 + 6 * FIFTEEN_MIN_MS,
        missingCycleCount: 4,
        nonAligned: false,
        deltaMs: 5 * FIFTEEN_MIN_MS,
        detectedAt: new Date(t0 + 10 * FIFTEEN_MIN_MS).toISOString(),
      };
      const storeB = path.join(tmpDir, 'b.json');
      fs.writeFileSync(
        storeB,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 1,
          archivedTerminalCount: 0,
          lastCommittedCycleCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
          activeObservations: [],
          recentTerminalObservations: [],
          dataGaps: [gap510],
          totalGapEvents: 1,
          totalMissingCycles: 4,
        }),
        'utf-8'
      );
      const mgrB = new ShadowObserverManager({ storePath: storeB, archivePath: path.join(tmpDir, 'b.jsonl'), disableWrite: false });
      mgrB.loadFromDisk();
      assert.equal(mgrB.getPersistenceState().lastCommittedCycleCandleOpenTs, t0 + 10 * FIFTEEN_MIN_MS);
      assert.equal(mgrB.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
      assert.equal(mgrB.getPersistenceState().dirtyPersist, true);
      const b8 = barAt(t0, 8, 100, 101, 99, 100.5);
      assert.equal(
        mgrB.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b8, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b8] })).skippedReason,
        'OUT_OF_ORDER_CYCLE'
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // F9: Provider interruption persistence across restart, dirty duplicate flush preservation, and mixed outage classification
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s27-f9-'));
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const b0 = barAt(t0, 0, 100, 101, 99, 100.5, 'BINANCE');
      const cc1 = barAt(t0, 1, 100, 101, 99, 100.5, 'CRYPTOCOMPARE');
      const b2 = barAt(t0, 2, 100, 101, 99, 100.5, 'BINANCE');

      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: cc1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [cc1] }));

      // Restart preserves NON_BINANCE_PROVIDER_INTERRUPTION
      const restarted = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      restarted.loadFromDisk();
      assert.equal(restarted.getContinuityMetadata().pendingNonBinanceInterruption, true);
      restarted.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b2, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b2] }));
      assert.equal(restarted.getDataGaps()[0].reason, 'NON_BINANCE_PROVIDER_INTERRUPTION');
      assert.equal(restarted.getDataGaps()[0].providerInterruptedSlots, 1);

      // Dirty duplicate flush between cc3 and b4 preserves NON_BINANCE_PROVIDER_INTERRUPTION
      const cc3 = barAt(t0, 3, 100, 101, 99, 100.5, 'CRYPTOCOMPARE');
      const b4 = barAt(t0, 4, 100, 101, 99, 100.5, 'BINANCE');
      restarted.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: cc3, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [cc3] }));
      const rawDisk = JSON.parse(fs.readFileSync(storePath, 'utf-8'));
      rawDisk.commitSeq = (rawDisk.commitSeq ?? 0) + 1;
      fs.writeFileSync(`${storePath}.wal.json`, JSON.stringify(rawDisk), 'utf-8');
      const dirtyMgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      dirtyMgr.loadFromDisk();
      assert.equal(dirtyMgr.getPersistenceState().dirtyPersist, true);
      dirtyMgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b2, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b2] }));
      assert.equal(dirtyMgr.getContinuityMetadata().pendingNonBinanceInterruption, true);
      dirtyMgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b4, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b4] }));
      assert.equal(dirtyMgr.getDataGaps()[0].reason, 'NON_BINANCE_PROVIDER_INTERRUPTION');

      // Mixed outage: b4 -> cc5 -> (missed b6) -> b7 -> CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION (providerInterruptedSlots = 1)
      const cc5 = barAt(t0, 5, 100, 101, 99, 100.5, 'CRYPTOCOMPARE');
      const b7 = barAt(t0, 7, 100, 101, 99, 100.5, 'BINANCE');
      dirtyMgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: cc5, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [cc5] }));
      dirtyMgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b7, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b7] }));
      const mixedGap = dirtyMgr.getDataGaps()[0];
      assert.equal(mixedGap.reason, 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION');
      assert.equal(mixedGap.missingCycleCount, 2);
      assert.equal(mixedGap.providerInterruptedSlots, 1);
      assert.equal(isValidPersistedDataGap(mixedGap), true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // F10: Evicted pendingCommit cleared, safe snapshot cloning isolates throwing market getter, non-cloneable WAL failure records overflow, read-only durability honesty
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s27-f10-'));
    const origWrite = fs.writeFileSync;
    try {
      // a) Evicted pendingCommit cleared on overflow
      const mgrA = new ShadowObserverManager({ storePath: path.join(tmpDir, 'a.json'), archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      mgrA.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_F10');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      for (let i = 1; i <= MAX_PENDING_CYCLES + 1; i++) {
        const bi = barAt(t0, i, 100, 101, 99, 100.5);
        assert.throws(() => mgrA.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: bi, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [bi] })), /EIO_WAL_F10/);
      }
      fs.writeFileSync = origWrite;
      const snapA = mgrA.getStateSnapshotForTest();
      assert.equal(snapA.pendingCommit, null, 'pendingCommit pointing to evicted bar1 must be cleared');
      assert.equal(snapA.persistenceState.pendingCommit?.stagedProjectionCycleOpenTs, null);

      // b) enqueueProcessCycleSnapshot isolates throwing getter on futuresPlan and returns ShadowCycleProcessResult
      const mgrB = new ShadowObserverManager({ storePath: path.join(tmpDir, 'b.json'), archivePath: path.join(tmpDir, 'b.jsonl'), disableWrite: false });
      const badFut = structuredClone(watchFut);
      Object.defineProperty(badFut, 'entryZone', {
        enumerable: true,
        get() {
          throw new Error('BOOM_PLAN_GETTER');
        },
      });
      const enqRes: ShadowCycleProcessResult = await mgrB.enqueueProcessCycleSnapshot(
        makeSnapshotFixture({ signalCandle: b0, futuresPlan: badFut, spotPlan: watchSpot, closedRaw15m: [b0] })
      );
      assert.equal(enqRes.recordedIds.length, 1);
      assert.equal(mgrB.getAllObservations()[0].market, 'SPOT');

      // c) Non-cloneable snapshot on direct processCycleSnapshotSync WAL failure records pendingOverflow
      const mgrC = new ShadowObserverManager({ storePath: path.join(tmpDir, 'c.json'), archivePath: path.join(tmpDir, 'c.jsonl'), disableWrite: false });
      mgrC.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      const b1 = barAt(t0, 1, 100, 101, 99, 100.5);
      const b2 = barAt(t0, 2, 100, 101, 99, 100.5);
      const nonCloneSnap = makeSnapshotFixture({ signalCandle: b1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b1] });
      (nonCloneSnap.hardFilter as unknown as Record<string, unknown>).uncloneableFn = () => 123;
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_NC');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgrC.processCycleSnapshotSync(nonCloneSnap), /EIO_WAL_NC/);
      fs.writeFileSync = origWrite;
      assert.equal(mgrC.getPersistenceState().pendingOverflowCount, 1);
      assert.equal(mgrC.getStateSnapshotForTest().pendingCommit, null);
      mgrC.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b2, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b2] }));
      assert.equal(mgrC.getDataGaps()[0].reason, 'PENDING_QUEUE_OVERFLOW');
      assert.equal(mgrC.getDataGaps()[0].overflowDroppedCount, 1);
      assert.equal(mgrC.getDataGaps()[0].overflowFirstDroppedOpenTs, b1.timestamp);

      // d) Read-only mode leaves lastCommitAt null, commitSeq 0, hasUnsavedReadOnlyUpdates true, lastCommittedCycleIsDurable false
      const roStore = path.join(tmpDir, 'ro', 'shadow.json');
      const mgrRo = new ShadowObserverManager({ storePath: roStore, archivePath: path.join(tmpDir, 'ro', 'archive.jsonl'), disableWrite: true });
      mgrRo.loadFromDisk();
      mgrRo.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
      const roPs = mgrRo.getPersistenceState();
      assert.equal(roPs.health, 'READ_ONLY');
      assert.equal(roPs.lastCommitAt, null);
      assert.equal(roPs.commitSeq, 0);
      assert.equal(roPs.hasUnsavedReadOnlyUpdates, true);
      assert.equal(roPs.lastCommittedCycleIsDurable, false);
      assert.equal(fs.existsSync(roStore), false);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

// Phase 3.4.2.8b.4 targeted regression tests (R1–R9)

test('S28 (R1): pending overflow consumption respects cycle ordering (existing watermark, fresh store, interleaved drops, reload)', () => {
  const t0 = Date.UTC(2026, 10, 12, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const mkSnap = (idx: number, nonCloneable = false) => {
    const b = barAt(t0, idx, 100, 101, 99, 100.5);
    const s = makeSnapshotFixture({ signalCandle: b, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b] });
    if (nonCloneable) (s.hardFilter as unknown as Record<string, unknown>).fn = () => idx;
    return s;
  };

  // a) Existing watermark: b0 committed, b1 queued, b2 non-cloneable -> flush b1 preserves b2 -> b3 emits valid gap(1->3)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s28-r1-wm-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));

      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R1');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(1)), /EIO_WAL_R1/);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(2, true)), /EIO_WAL_R1/);
      assert.equal(mgr.getPersistenceState().pendingCycleCount, 1);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 1);

      fs.writeFileSync = origWrite;
      // Flushing b1 alone must NOT consume b2 overflow or emit an invalid (0->1) gap
      const flushRes = mgr.flushPendingCycles();
      assert.equal(flushRes.flushedCount, 1);
      assert.equal(mgr.getDataGaps().length, 0);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 1);
      assert.equal(mgr.getPersistenceState().health, 'DEGRADED_PENDING_WRITE');

      // b3 commits -> consumes b2 overflow on exact interval (1->3)
      mgr.processCycleSnapshotSync(mkSnap(3));
      const gaps = mgr.getDataGaps();
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0].reason, 'PENDING_QUEUE_OVERFLOW');
      assert.equal(gaps[0].fromCandleOpenTs, t0 + FIFTEEN_MIN_MS);
      assert.equal(gaps[0].toCandleOpenTs, t0 + 3 * FIFTEEN_MIN_MS);
      assert.equal(gaps[0].firstMissingCandleOpenTs, t0 + 2 * FIFTEEN_MIN_MS);
      assert.equal(gaps[0].missingCycleCount, 1);
      assert.equal(gaps[0].overflowDroppedCount, 1);
      assert.equal(gaps[0].nonAligned, false);
      assert.equal(isValidPersistedDataGap(gaps[0]), true);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 0);
      assert.equal(mgr.getContinuityMetadata().totalMissingCycles, 1);
      assert.equal(mgr.getContinuityMetadata().totalOverflowDroppedCycles, 1);

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      const lr = reloaded.loadFromDisk();
      assert.equal(lr.droppedMalformedGaps, 0);
      assert.equal(reloaded.getContinuityMetadata().continuityDegraded, false);
      assert.equal(reloaded.getDataGaps().length, 1);
      assert.equal(reloaded.getContinuityMetadata().totalMissingCycles, 1);
      assert.equal(reloaded.getContinuityMetadata().totalOverflowDroppedCycles, 1);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // b) Fresh store (no watermark): b1 queued, b2 non-cloneable -> b3 emits gap(1->3) without silently wiping b2
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s28-r1-fresh-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });

      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R1F');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(1)), /EIO_WAL_R1F/);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(2, true)), /EIO_WAL_R1F/);

      fs.writeFileSync = origWrite;
      mgr.processCycleSnapshotSync(mkSnap(3));
      const gaps = mgr.getDataGaps();
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0].reason, 'PENDING_QUEUE_OVERFLOW');
      assert.equal(gaps[0].fromCandleOpenTs, t0 + FIFTEEN_MIN_MS);
      assert.equal(gaps[0].toCandleOpenTs, t0 + 3 * FIFTEEN_MIN_MS);
      assert.equal(gaps[0].firstMissingCandleOpenTs, t0 + 2 * FIFTEEN_MIN_MS);
      assert.equal(gaps[0].overflowDroppedCount, 1);
      assert.equal(isValidPersistedDataGap(gaps[0]), true);
      assert.equal(mgr.getContinuityMetadata().totalOverflowDroppedCycles, 1);

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
      assert.equal(reloaded.getContinuityMetadata().totalOverflowDroppedCycles, 1);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // c) Interleaved drops around queued cycles: b0, [b1 queued, b2 drop, b3 queued, b4 drop], b5 recovers
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s28-r1-interleaved-'));
    const origWrite = fs.writeFileSync;
    try {
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));

      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R1I');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(1)), /EIO_WAL_R1I/);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(2, true)), /EIO_WAL_R1I/);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(3)), /EIO_WAL_R1I/);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(4, true)), /EIO_WAL_R1I/);
      assert.equal(mgr.getPersistenceState().pendingCycleCount, 2);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 2);

      fs.writeFileSync = origWrite;
      mgr.processCycleSnapshotSync(mkSnap(5));
      const gaps = mgr.getDataGaps().sort((a, b) => a.fromCandleOpenTs - b.fromCandleOpenTs);
      assert.equal(gaps.length, 2);
      assert.equal(gaps[0].fromCandleOpenTs, t0 + FIFTEEN_MIN_MS);
      assert.equal(gaps[0].toCandleOpenTs, t0 + 3 * FIFTEEN_MIN_MS);
      assert.equal(gaps[0].overflowDroppedCount, 1);
      assert.equal(gaps[1].fromCandleOpenTs, t0 + 3 * FIFTEEN_MIN_MS);
      assert.equal(gaps[1].toCandleOpenTs, t0 + 5 * FIFTEEN_MIN_MS);
      assert.equal(gaps[1].overflowDroppedCount, 1);
      assert.equal(gaps.every((g) => isValidPersistedDataGap(g)), true);
      assert.equal(mgr.getContinuityMetadata().totalMissingCycles, 2);
      assert.equal(mgr.getContinuityMetadata().totalOverflowDroppedCycles, 2);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('S29 (R2): provider interruption matches exact interval during pending replay and preserves future slots', () => {
  const t0 = Date.UTC(2026, 10, 13, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const mkSnap = (idx: number, provider: 'BINANCE' | 'CRYPTOCOMPARE' = 'BINANCE') => {
    const b = barAt(t0, idx, 100, 101, 99, 100.5, provider);
    return makeSnapshotFixture({ signalCandle: b, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b] });
  };

  // a) b0 -> cc1 -> b2 (WAL fail) -> flushPendingCycles() -> b4 (unrelated skip)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s29-r2a-'));
    const origWrite = fs.writeFileSync;
    try {
      const mgr = new ShadowObserverManager({ storePath: path.join(tmpDir, 's.json'), archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      mgr.processCycleSnapshotSync(mkSnap(1, 'CRYPTOCOMPARE'));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R2A');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(2)), /EIO_WAL_R2A/);
      fs.writeFileSync = origWrite;

      mgr.flushPendingCycles();
      assert.equal(mgr.getDataGaps().length, 1);
      assert.equal(mgr.getDataGaps()[0].reason, 'NON_BINANCE_PROVIDER_INTERRUPTION');
      assert.equal(mgr.getDataGaps()[0].providerInterruptedSlots, 1);
      assert.equal(mgr.getContinuityMetadata().pendingNonBinanceInterruption, false);

      mgr.processCycleSnapshotSync(mkSnap(4));
      assert.equal(mgr.getDataGaps()[0].reason, 'CYCLE_SKIPPED');
      assert.equal(mgr.getDataGaps()[0].providerInterruptedSlots, undefined);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // b) b0 -> cc1 -> b2 (WAL fail) -> b3 (replays b2 then commits b3)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s29-r2b-'));
    const origWrite = fs.writeFileSync;
    try {
      const mgr = new ShadowObserverManager({ storePath: path.join(tmpDir, 's.json'), archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      mgr.processCycleSnapshotSync(mkSnap(1, 'CRYPTOCOMPARE'));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R2B');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(2)), /EIO_WAL_R2B/);
      fs.writeFileSync = origWrite;

      mgr.processCycleSnapshotSync(mkSnap(3));
      assert.equal(mgr.getDataGaps().length, 1);
      assert.equal(mgr.getDataGaps()[0].reason, 'NON_BINANCE_PROVIDER_INTERRUPTION');
      assert.equal(mgr.getDataGaps()[0].providerInterruptedSlots, 1);
      assert.equal(mgr.getContinuityMetadata().pendingNonBinanceInterruption, false);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // c) Two interruptions bracketing a queued cycle: b0 -> cc1 -> b2 (WAL fail) -> cc3 -> b4
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s29-r2c-'));
    const origWrite = fs.writeFileSync;
    try {
      const mgr = new ShadowObserverManager({ storePath: path.join(tmpDir, 's.json'), archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      mgr.processCycleSnapshotSync(mkSnap(1, 'CRYPTOCOMPARE'));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R2C');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(2)), /EIO_WAL_R2C/);
      fs.writeFileSync = origWrite;

      mgr.processCycleSnapshotSync(mkSnap(3, 'CRYPTOCOMPARE'));
      mgr.processCycleSnapshotSync(mkSnap(4));
      const gaps = mgr.getDataGaps().sort((a, b) => a.fromCandleOpenTs - b.fromCandleOpenTs);
      assert.equal(gaps.length, 2);
      assert.equal(gaps[0].reason, 'NON_BINANCE_PROVIDER_INTERRUPTION');
      assert.equal(gaps[0].providerInterruptedSlots, 1);
      assert.equal(gaps[1].reason, 'NON_BINANCE_PROVIDER_INTERRUPTION');
      assert.equal(gaps[1].providerInterruptedSlots, 1);
      assert.equal(mgr.getContinuityMetadata().pendingNonBinanceInterruption, false);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // d) Future interruption only: b0 -> b1 (WAL fail) -> cc2 -> b3 preserves cc2 across b1 replay
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s29-r2d-'));
    const origWrite = fs.writeFileSync;
    try {
      const mgr = new ShadowObserverManager({ storePath: path.join(tmpDir, 's.json'), archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R2D');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(1)), /EIO_WAL_R2D/);
      fs.writeFileSync = origWrite;

      mgr.processCycleSnapshotSync(mkSnap(2, 'CRYPTOCOMPARE'));
      mgr.processCycleSnapshotSync(mkSnap(3));
      assert.equal(mgr.getDataGaps().length, 1);
      assert.equal(mgr.getDataGaps()[0].fromCandleOpenTs, t0 + FIFTEEN_MIN_MS);
      assert.equal(mgr.getDataGaps()[0].toCandleOpenTs, t0 + 3 * FIFTEEN_MIN_MS);
      assert.equal(mgr.getDataGaps()[0].reason, 'NON_BINANCE_PROVIDER_INTERRUPTION');
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('S30 (R3): legacy single-slot and multi-slot fresh-store overflow records remain accepted without weakening new records', () => {
  const t0 = Date.UTC(2026, 10, 14, 0, 0, 0, 0);
  const legacySingle: ShadowDataGapRecord = {
    id: 'g-leg-fresh-1',
    reason: 'PENDING_QUEUE_OVERFLOW',
    fromCandleOpenTs: t0,
    fromCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
    toCandleOpenTs: t0 + FIFTEEN_MIN_MS,
    firstMissingCandleOpenTs: t0,
    missingCycleCount: 1,
    nonAligned: false,
    deltaMs: FIFTEEN_MIN_MS,
    detectedAt: new Date(t0 + FIFTEEN_MIN_MS).toISOString(),
  };
  const legacyMulti: ShadowDataGapRecord = {
    ...legacySingle,
    id: 'g-leg-fresh-3',
    toCandleOpenTs: t0 + 3 * FIFTEEN_MIN_MS,
    missingCycleCount: 3,
    deltaMs: 3 * FIFTEEN_MIN_MS,
  };
  assert.equal(isValidPersistedDataGap(legacySingle), true);
  assert.equal(isValidPersistedDataGap(legacyMulti), true);

  // Explicit intervalLeftInclusive: false, 8b.2 overflowDroppedCount without intervalLeftInclusive, or mismatched count stay rejected
  assert.equal(isValidPersistedDataGap({ ...legacySingle, intervalLeftInclusive: false }), false);
  assert.equal(isValidPersistedDataGap({ ...legacySingle, overflowDroppedCount: 1 }), false);
  assert.equal(isValidPersistedDataGap({ ...legacyMulti, missingCycleCount: 2 }), false);
  assert.equal(isValidPersistedDataGap({ ...legacySingle, reason: 'CYCLE_SKIPPED' }), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s30-r3-'));
  try {
    const storePath = path.join(tmpDir, 'shadow.json');
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date(t0 + 3 * FIFTEEN_MIN_MS).toISOString(),
        commitSeq: 2,
        archivedTerminalCount: 0,
        lastCommittedCycleCandleOpenTs: t0 + 3 * FIFTEEN_MIN_MS,
        activeObservations: [],
        recentTerminalObservations: [],
        dataGaps: [legacyMulti],
        totalGapEvents: 1,
        totalMissingCycles: 3,
        totalOverflowDroppedCycles: 3,
      }),
      'utf-8'
    );
    const mgr = new ShadowObserverManager({ storePath, archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
    const lr = mgr.loadFromDisk();
    assert.equal(lr.loaded, true);
    assert.equal(lr.droppedMalformedGaps, 0);
    assert.equal(mgr.getDataGaps().length, 1);
    assert.equal(mgr.getContinuityMetadata().continuityDegraded, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S31 (R4): dynamic read-only ON/OFF during pendingWalState preserves archived counts, clears stale WAL, and keeps incoming cycles', () => {
  const t0 = Date.UTC(2026, 10, 15, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const longFut = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 100, entryLow: 99.5, entryHigh: 100.5, stopLoss: 98, tp1: 103, tp2: 106, tp3: 110 });
  const origShadowEnv = process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
  const origJournalEnv = process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;

  // a) Archived counts & commitSeq preserved across read-only ON/OFF during store_rename post-WAL failure
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s31-r4a-'));
    const origRename = fs.renameSync;
    const origWrite = fs.writeFileSync;
    try {
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const recs: ShadowObservationRecord[] = [];
      for (let i = 0; i <= MAX_TERMINAL_ACTIVE_RECORDS / 2; i++) {
        const c = barAt(t0, i, 100, 101, 99, 100.5);
        recs.push(createShadowObservationRecord({ plan: watchFut, transitionReason: 'INITIAL', signalCandle: c, snapshot: makeSnapshotFixture({ signalCandle: c, futuresPlan: watchFut, spotPlan: watchSpot }) }));
        recs.push(createShadowObservationRecord({ plan: watchSpot, transitionReason: 'INITIAL', signalCandle: c, snapshot: makeSnapshotFixture({ signalCandle: c, futuresPlan: watchFut, spotPlan: watchSpot }) }));
      }
      fs.writeFileSync(archivePath, recs.slice(0, 2).map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
      const c150 = barAt(t0, 150, 100, 101, 99, 100.5);
      fs.writeFileSync(
        storePath,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 11,
          archivedTerminalCount: 2,
          lastCommittedCycleCandleOpenTs: c150.timestamp,
          lastCommittedCycleCandleCloseTs: c150.closeTime,
          activeObservations: [],
          recentTerminalObservations: recs.slice(2),
        }),
        'utf-8'
      );

      const mgr = new ShadowObserverManager({ storePath, archivePath });
      mgr.loadFromDisk();

      fs.renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
        if (String(b) === storePath) throw new Error('EIO_RENAME_R4');
        return origRename(a, b);
      }) as typeof fs.renameSync;
      const c152 = barAt(t0, 152, 100, 101, 99, 100.5);
      assert.throws(() => mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: c152, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [c152] })), /EIO_RENAME_R4/);
      fs.renameSync = origRename;
      assert.equal(mgr.getPersistenceState().pendingWalCommit?.archivedTerminalCount, 4);

      // Toggle read-only ON and verify zero writes on c153 + accurate state promotion
      let writesInRo = 0;
      fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        writesInRo += 1;
        return origWrite(...args);
      }) as typeof fs.writeFileSync;
      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      const c153 = barAt(t0, 153, 100, 101, 99, 100.5);
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: c153, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [c153] }));
      assert.equal(writesInRo, 0);
      fs.writeFileSync = origWrite;

      const roSnap = mgr.getStateSnapshotForTest();
      assert.equal(roSnap.persistenceState.health, 'READ_ONLY');
      assert.equal(roSnap.archivedTerminalCount, 4);
      assert.equal(roSnap.retainedArchivedCount, 4);
      assert.equal(roSnap.commitSeq, 12);
      assert.equal(roSnap.pendingWalCommit, null);
      assert.equal(roSnap.dirtyPersist, true);
      assert.equal(roSnap.hasUnsavedReadOnlyUpdates, true);
      assert.equal(roSnap.lastCommittedCycleIsDurable, false);

      // Toggle read-only OFF -> must still report non-durable until flushed
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      const offPs = mgr.getPersistenceState();
      assert.equal(offPs.health, 'DEGRADED_PENDING_WRITE');
      assert.equal(offPs.lastCommittedCycleIsDurable, false);
      assert.equal(offPs.hasUnsavedReadOnlyUpdates, true);
      assert.equal(offPs.dirtyPersist, true);
      assert.equal(mgr.getSummary().dataCompleteness, 'DEGRADED_PENDING_COMMIT');

      const flushRes = mgr.flushPendingCycles();
      assert.equal(flushRes.dirtyFlushed, true);
      assert.equal(mgr.getPersistenceState().health, 'HEALTHY');
      assert.equal(mgr.getPersistenceState().lastCommittedCycleIsDurable, true);
      assert.equal(mgr.getPersistenceState().commitSeq, 13);
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 4);
    } finally {
      fs.renameSync = origRename;
      fs.writeFileSync = origWrite;
      if (origShadowEnv === undefined) delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      else process.env.ZECPULSE_DISABLE_SHADOW_WRITE = origShadowEnv;
      if (origJournalEnv === undefined) delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      else process.env.ZECPULSE_DISABLE_JOURNAL_WRITE = origJournalEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // b) Incoming CONFIRMED cycle recorded while read-only is NOT discarded on subsequent write-enabled cycle
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s31-r4b-'));
    const origRename = fs.renameSync;
    try {
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      const storePath = path.join(tmpDir, 'shadow.json');
      const mgr = new ShadowObserverManager({ storePath, archivePath: path.join(tmpDir, 'a.jsonl') });
      const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
      const b1 = barAt(t0, 1, 100, 101, 99, 100.5);
      const b2 = barAt(t0, 2, 100.6, 101, 100.6, 100.8);
      const b3 = barAt(t0, 3, 100.8, 101, 100.6, 100.9);
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));

      fs.renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
        if (String(b) === storePath) throw new Error('EIO_RENAME_R4B');
        return origRename(a, b);
      }) as typeof fs.renameSync;
      assert.throws(() => mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b1] })), /EIO_RENAME_R4B/);
      fs.renameSync = origRename;

      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b2, futuresPlan: longFut, spotPlan: watchSpot, closedRaw15m: [b2] }));
      assert.equal(mgr.getAllObservations().some((r) => r.candleOpenTs === b2.timestamp), true);

      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b3, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b2, b3] }));
      assert.equal(mgr.getAllObservations().some((r) => r.candleOpenTs === b2.timestamp), true);
      assert.equal(mgr.getDataGaps().length, 0);
      assert.equal(mgr.getPersistenceState().lastCommittedCycleIsDurable, true);
    } finally {
      fs.renameSync = origRename;
      if (origShadowEnv === undefined) delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      else process.env.ZECPULSE_DISABLE_SHADOW_WRITE = origShadowEnv;
      if (origJournalEnv === undefined) delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      else process.env.ZECPULSE_DISABLE_JOURNAL_WRITE = origJournalEnv;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('S32 (R5): exact closeTime boundary open + 900000 does not falsely overlap a strictly later gap', () => {
  const t0 = Date.UTC(2026, 10, 16, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const longFut = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED', entryOptimal: 100, entryLow: 99.5, entryHigh: 100.5, stopLoss: 98, tp1: 103, tp2: 106, tp3: 110 });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s32-r5-'));
  try {
    const mgr = new ShadowObserverManager({ storePath: path.join(tmpDir, 's.json'), archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
    const b0 = barAt(t0, 0, 100.6, 101.0, 100.6, 100.8);
    const b1 = barAt(t0, 1, 100.8, 100.9, 99.7, 100.1);
    const b2Exact: ShadowEvalCandle = {
      timestamp: t0 + 2 * FIFTEEN_MIN_MS,
      closeTime: t0 + 3 * FIFTEEN_MIN_MS, // exact open + 900_000
      open: 100.1,
      high: 111.0,
      low: 100.0,
      close: 110.5,
      provider: 'BINANCE',
    };
    const b4 = barAt(t0, 4, 110.5, 111.0, 110.0, 110.2);

    mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: longFut, spotPlan: watchSpot, closedRaw15m: [b0] }));
    mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b1, futuresPlan: longFut, spotPlan: watchSpot, closedRaw15m: [b0, b1] }));
    mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b2Exact, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2Exact] }));
    mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b4, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0, b1, b2Exact, b4] }));

    const win = mgr.getSummary().populationGapWindows!.confirmedEligible;
    assert.equal(win.latestEvaluationCandleOpenTs, b2Exact.timestamp);
    assert.equal(win.hasGapsInWindow, false);
    assert.equal(win.totalGapEventsInWindow, 0);

    // Also verify legacy record with null lastEvaluatedCandleOpenTs and exact boundary closedAtTs
    const confRec = structuredClone(mgr.getAllObservations().find((r) => r.population === 'CONFIRMED_ELIGIBLE')!);
    confRec.evaluationProgress.lastEvaluatedCandleOpenTs = null;
    confRec.structuralOutcome.closedAtTs = t0 + 3 * FIFTEEN_MIN_MS;
    confRec.managedOutcome.closedAtTs = t0 + 3 * FIFTEEN_MIN_MS;
    const legacySum = computeShadowSummary([confRec], {
      activeCount: 0,
      terminalCount: 1,
      archivedTerminalCount: 0,
      continuity: mgr.getContinuityMetadata(),
    });
    assert.equal(legacySum.populationGapWindows!.confirmedEligible.latestEvaluationCandleOpenTs, b2Exact.timestamp);
    assert.equal(legacySum.populationGapWindows!.confirmedEligible.hasGapsInWindow, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S33 (R6): loadFromDisk refuses unsafe watermark clamping on inconsistent continuity and reconciles counter contradictions', () => {
  const t0 = Date.UTC(2026, 10, 17, 0, 0, 0, 0);
  const mkGap = (id: string, a: number, b: number): ShadowDataGapRecord => ({
    id,
    reason: 'CYCLE_SKIPPED',
    fromCandleOpenTs: t0 + a * FIFTEEN_MIN_MS,
    fromCandleCloseTs: t0 + (a + 1) * FIFTEEN_MIN_MS - 1,
    toCandleOpenTs: t0 + b * FIFTEEN_MIN_MS,
    firstMissingCandleOpenTs: t0 + (a + 1) * FIFTEEN_MIN_MS,
    missingCycleCount: b - a - 1,
    nonAligned: false,
    deltaMs: (b - a) * FIFTEEN_MIN_MS,
    detectedAt: new Date(t0 + b * FIFTEEN_MIN_MS).toISOString(),
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s33-r6-'));
  try {
    const loadCase = (name: string, payload: Record<string, unknown>) => {
      const sp = path.join(tmpDir, `${name}.json`);
      fs.writeFileSync(
        sp,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 1,
          archivedTerminalCount: 0,
          activeObservations: [],
          recentTerminalObservations: [],
          ...payload,
        }),
        'utf-8'
      );
      const m = new ShadowObserverManager({ storePath: sp, archivePath: path.join(tmpDir, `${name}.jsonl`), disableWrite: false });
      const lr = m.loadFromDisk();
      return { lr, m, c: m.getContinuityMetadata(), ps: m.getPersistenceState(), sum: m.getSummary() };
    };

    // a) Overlapping gaps must NOT advance watermark from bar2 to bar50
    const overlap = loadCase('overlap', {
      lastCommittedCycleCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
      dataGaps: [mkGap('g1', 0, 2), mkGap('g2', 1, 50)],
      totalGapEvents: 2,
      totalMissingCycles: 49,
    });
    assert.equal(overlap.c.lastCommittedCycleCandleOpenTs, t0 + 2 * FIFTEEN_MIN_MS);
    assert.equal(overlap.c.continuityDegraded, true);
    assert.ok(overlap.c.continuityDegradedReasons?.includes('OVERLAPPING_PERSISTED_DATA_GAPS'));
    assert.ok(overlap.c.continuityDegradedReasons?.includes('UNSAFE_WATERMARK_CLAMP_SKIPPED'));
    assert.equal(overlap.sum.dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');

    // b) Zeroed counters with high-endpoint gap must NOT advance watermark to bar50
    const zeroed = loadCase('zeroed', {
      lastCommittedCycleCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
      dataGaps: [mkGap('g1', 0, 50)],
      totalGapEvents: 0,
      totalMissingCycles: 0,
    });
    assert.equal(zeroed.c.lastCommittedCycleCandleOpenTs, t0 + 2 * FIFTEEN_MIN_MS);
    assert.equal(zeroed.c.continuityDegraded, true);
    assert.ok(zeroed.c.continuityDegradedReasons?.includes('UNSAFE_WATERMARK_CLAMP_SKIPPED'));

    // c) Missing watermark with overlapping gaps must NOT advance to bar50
    const missWm = loadCase('miss-wm', {
      dataGaps: [mkGap('g1', 0, 2), mkGap('g2', 1, 50)],
      totalGapEvents: 2,
      totalMissingCycles: 49,
    });
    assert.equal(missWm.c.lastCommittedCycleCandleOpenTs, null);
    assert.equal(missWm.c.continuityDegraded, true);

    // d) Omitted totalMissingCycles with non-zero overflow is flagged degraded and never exposes overflow > missing
    const omitMiss = loadCase('omit-miss', {
      lastCommittedCycleCandleOpenTs: t0,
      dataGaps: [],
      totalGapEvents: 0,
      totalOverflowDroppedCycles: 5,
    });
    assert.equal(omitMiss.c.continuityDegraded, true);
    assert.ok(omitMiss.c.continuityDegradedReasons?.includes('INCONSISTENT_OVERFLOW_COUNTER'));
    assert.ok(omitMiss.c.totalOverflowDroppedCycles <= omitMiss.c.totalMissingCycles);

    // e) totalOverflowDroppedCycles > totalMissingCycles is flagged degraded and reconciled strictly to validated overflow evidence
    const ovfGtMiss = loadCase('ovf-gt-miss', {
      lastCommittedCycleCandleOpenTs: t0 + 3 * FIFTEEN_MIN_MS,
      dataGaps: [mkGap('g1', 0, 3)],
      totalGapEvents: 1,
      totalMissingCycles: 2,
      totalOverflowDroppedCycles: 5,
    });
    assert.equal(ovfGtMiss.c.continuityDegraded, true);
    assert.ok(ovfGtMiss.c.continuityDegradedReasons?.includes('INCONSISTENT_OVERFLOW_COUNTER'));
    assert.equal(ovfGtMiss.c.totalMissingCycles, 2);
    assert.equal(ovfGtMiss.c.totalOverflowDroppedCycles, 0);

    // f) Un-trimmed store with totalMissingCycles exceeding retained sum is flagged degraded
    const untrimmedExcess = loadCase('untrimmed-excess', {
      lastCommittedCycleCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
      dataGaps: [mkGap('g1', 0, 2)],
      totalGapEvents: 1,
      totalMissingCycles: 999,
    });
    assert.equal(untrimmedExcess.c.continuityDegraded, true);
    assert.ok(untrimmedExcess.c.continuityDegradedReasons?.includes('INCONSISTENT_MISSING_CYCLE_COUNTER'));

    // g) Valid retention truncation (> MAX_DATA_GAPS) is NOT falsely flagged degraded
    const retained200 = Array.from({ length: MAX_DATA_GAPS }, (_, i) => mkGap(`gr-${i}`, i * 2, i * 2 + 2));
    const truncated = loadCase('valid-trunc', {
      lastCommittedCycleCandleOpenTs: t0 + MAX_DATA_GAPS * 2 * FIFTEEN_MIN_MS,
      dataGaps: retained200,
      totalGapEvents: MAX_DATA_GAPS + 5,
      totalMissingCycles: MAX_DATA_GAPS + 5,
      totalOverflowDroppedCycles: 10,
    });
    assert.equal(truncated.c.continuityDegraded, false);
    assert.equal(truncated.c.totalGapEvents, MAX_DATA_GAPS + 5);
    assert.equal(truncated.c.totalOverflowDroppedCycles, 10);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S34 (R7): isValidPersistedDataGap rejects all 12 contradictory A6 shapes while preserving valid records', () => {
  const t0 = Date.UTC(2026, 10, 18, 0, 0, 0, 0);
  const base: Record<string, unknown> = {
    id: 'g-r7',
    reason: 'PENDING_QUEUE_OVERFLOW',
    fromCandleOpenTs: t0,
    fromCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
    toCandleOpenTs: t0 + 5 * FIFTEEN_MIN_MS,
    firstMissingCandleOpenTs: t0 + FIFTEEN_MIN_MS,
    missingCycleCount: 4,
    nonAligned: false,
    deltaMs: 5 * FIFTEEN_MIN_MS,
    detectedAt: new Date(t0 + 5 * FIFTEEN_MIN_MS).toISOString(),
  };

  const invalidCases: Record<string, Record<string, unknown>> = {
    eqFirstLast_ovf3: { ...base, overflowDroppedCount: 3, overflowFirstDroppedOpenTs: t0 + FIFTEEN_MIN_MS, overflowLastDroppedOpenTs: t0 + FIFTEEN_MIN_MS },
    misalignedOvf_alignedFlag: { ...base, overflowDroppedCount: 1, overflowFirstDroppedOpenTs: t0 + 60_000, overflowLastDroppedOpenTs: t0 + 60_000 },
    ovfExceedsSpan_aligned: { ...base, overflowDroppedCount: 3, overflowFirstDroppedOpenTs: t0 + FIFTEEN_MIN_MS, overflowLastDroppedOpenTs: t0 + 2 * FIFTEEN_MIN_MS },
    unpairedOvfFirstOnly: { ...base, overflowDroppedCount: 1, overflowFirstDroppedOpenTs: t0 + FIFTEEN_MIN_MS },
    unpairedOvfLastOnly: { ...base, overflowDroppedCount: 1, overflowLastDroppedOpenTs: t0 + FIFTEEN_MIN_MS },
    ovfTsNullWithoutCount: { ...base, overflowFirstDroppedOpenTs: null, overflowLastDroppedOpenTs: null },
    leftInc_firstNotFrom: { ...base, intervalLeftInclusive: true, missingCycleCount: 5, firstMissingCandleOpenTs: t0 + FIFTEEN_MIN_MS },
    firstGtOvfFirst: { ...base, firstMissingCandleOpenTs: t0 + 3 * FIFTEEN_MIN_MS, overflowDroppedCount: 1, overflowFirstDroppedOpenTs: t0 + FIFTEEN_MIN_MS, overflowLastDroppedOpenTs: t0 + FIFTEEN_MIN_MS },
    nonAlignedOvf_hugeMiss: { ...base, nonAligned: true, missingCycleCount: 999999, overflowDroppedCount: 1, overflowFirstDroppedOpenTs: t0 + 60_000, overflowLastDroppedOpenTs: t0 + 60_000, firstMissingCandleOpenTs: t0 + 60_000 },
    nonAlignedOvf_hugeOvf: { ...base, nonAligned: true, missingCycleCount: 999999, overflowDroppedCount: 999999, overflowFirstDroppedOpenTs: t0 + 60_000, overflowLastDroppedOpenTs: t0 + 120_000, firstMissingCandleOpenTs: t0 + 60_000 },
    nonAlignedOvf_zeroSpanMiss: { ...base, nonAligned: true, missingCycleCount: 1, overflowDroppedCount: 1, overflowFirstDroppedOpenTs: t0 + 60_000, overflowLastDroppedOpenTs: t0 + 60_000, firstMissingCandleOpenTs: t0 + 60_000 },
    mixedSlotsZero: { ...base, reason: 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION', providerInterruptedSlots: 0 },
  };
  for (const [name, candidate] of Object.entries(invalidCases)) {
    assert.equal(isValidPersistedDataGap(candidate), false, `Expected ${name} to be rejected`);
  }

  // Valid legacy and 8b.2 shapes stay accepted
  assert.equal(isValidPersistedDataGap(base), true);
  assert.equal(isValidPersistedDataGap({ ...base, overflowDroppedCount: 2, overflowFirstDroppedOpenTs: t0 + FIFTEEN_MIN_MS, overflowLastDroppedOpenTs: t0 + 2 * FIFTEEN_MIN_MS }), true);
  assert.equal(isValidPersistedDataGap({ ...base, nonAligned: true, missingCycleCount: 4, overflowDroppedCount: 1, overflowFirstDroppedOpenTs: t0 + 60_000, overflowLastDroppedOpenTs: t0 + 60_000, firstMissingCandleOpenTs: t0 + 60_000 }), true);
  assert.equal(isValidPersistedDataGap({ ...base, reason: 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION', providerInterruptedSlots: 2 }), true);
});

test('S35 (R8): stale non-Binance candle at or below watermark is ignored and does not poison later gaps', () => {
  const t0 = Date.UTC(2026, 10, 19, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s35-r8-'));
  const origWrite = fs.writeFileSync;
  try {
    const mgr = new ShadowObserverManager({ storePath: path.join(tmpDir, 's.json'), archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
    const b4 = barAt(t0, 4, 100, 101, 99, 100.5, 'BINANCE');
    mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b4, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b4] }));

    let writesOnStale = 0;
    fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
      writesOnStale += 1;
      return origWrite(...args);
    }) as typeof fs.writeFileSync;
    const cc1 = barAt(t0, 1, 100, 101, 99, 100.5, 'CRYPTOCOMPARE');
    const cc4 = barAt(t0, 4, 100, 101, 99, 100.5, 'CRYPTOCOMPARE');
    assert.equal(mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: cc1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [cc1] })).skippedReason, 'NON_BINANCE_CANDLE_PROVIDER');
    assert.equal(mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: cc4, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [cc4] })).skippedReason, 'NON_BINANCE_CANDLE_PROVIDER');
    fs.writeFileSync = origWrite;

    assert.equal(writesOnStale, 0);
    assert.equal(mgr.getContinuityMetadata().pendingNonBinanceInterruption, false);

    const b6 = barAt(t0, 6, 100, 101, 99, 100.5, 'BINANCE');
    mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b6, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b6] }));
    assert.equal(mgr.getDataGaps()[0].reason, 'CYCLE_SKIPPED');
    assert.equal(mgr.getDataGaps()[0].providerInterruptedSlots, undefined);
  } finally {
    fs.writeFileSync = origWrite;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S36 (R9): throwing Proxy ownKeys trap during WAL failure preserves WAL error and records overflow', async () => {
  const t0 = Date.UTC(2026, 10, 20, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s36-r9-'));
  const origWrite = fs.writeFileSync;
  try {
    const mgr = new ShadowObserverManager({ storePath: path.join(tmpDir, 's.json'), archivePath: path.join(tmpDir, 'a.jsonl'), disableWrite: false });
    const b0 = barAt(t0, 0, 100, 101, 99, 100.5);
    mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b0, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b0] }));

    const b1 = barAt(t0, 1, 100, 101, 99, 100.5);
    const s1 = makeSnapshotFixture({ signalCandle: b1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b1] });
    s1.zecRadar = new Proxy(s1.zecRadar, {
      ownKeys() {
        throw new Error('OWNKEYS_BOOM_R9');
      },
    });

    fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
      if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R9');
      return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
    }) as typeof fs.writeFileSync;

    assert.throws(() => mgr.processCycleSnapshotSync(s1), /EIO_WAL_R9/);
    fs.writeFileSync = origWrite;

    assert.equal(mgr.getPersistenceState().pendingOverflowCount, 1);
    assert.equal(mgr.getPersistenceState().pendingCycleCount, 0);
    assert.equal(mgr.getStateSnapshotForTest().pendingCommit, null);

    // Revoked proxy radar also rejects cleanly without throwing raw TypeError
    const revoked = Proxy.revocable(s1.zecRadar, {});
    revoked.revoke();
    const s1Rev = makeSnapshotFixture({ signalCandle: b1, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b1] });
    s1Rev.zecRadar = revoked.proxy;
    await assert.rejects(() => mgr.enqueueProcessCycleSnapshot(s1Rev), /Shadow snapshot is not cloneable/);

    // Recovery emits valid PENDING_QUEUE_OVERFLOW gap for b1
    const b2 = barAt(t0, 2, 100, 101, 99, 100.5);
    mgr.processCycleSnapshotSync(makeSnapshotFixture({ signalCandle: b2, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b2] }));
    assert.equal(mgr.getDataGaps()[0].reason, 'PENDING_QUEUE_OVERFLOW');
    assert.equal(mgr.getDataGaps()[0].overflowDroppedCount, 1);
    assert.equal(isValidPersistedDataGap(mgr.getDataGaps()[0]), true);
  } finally {
    fs.writeFileSync = origWrite;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// Phase 3.4.2.8b.6 targeted regression tests (R4, R6, R7, R1)

test('S37 (R4): dynamic read-only transitions preserve unarchived terminal overflow, accurate archive counts, WAL safety, and completeness', () => {
  const t0 = Date.UTC(2026, 10, 21, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const origShadowEnv = process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
  const origJournalEnv = process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
  const restoreEnv = () => {
    if (origShadowEnv === undefined) delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
    else process.env.ZECPULSE_DISABLE_SHADOW_WRITE = origShadowEnv;
    if (origJournalEnv === undefined) delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
    else process.env.ZECPULSE_DISABLE_JOURNAL_WRITE = origJournalEnv;
  };
  const seedFullStore = (storePath: string, archivePath: string) => {
    const recs: ShadowObservationRecord[] = [];
    for (let i = 0; i <= MAX_TERMINAL_ACTIVE_RECORDS / 2; i++) {
      const c = barAt(t0, i, 100, 101, 99, 100.5);
      recs.push(
        createShadowObservationRecord({
          plan: watchFut,
          transitionReason: 'INITIAL',
          signalCandle: c,
          snapshot: makeSnapshotFixture({ signalCandle: c, futuresPlan: watchFut, spotPlan: watchSpot }),
        })
      );
      recs.push(
        createShadowObservationRecord({
          plan: watchSpot,
          transitionReason: 'INITIAL',
          signalCandle: c,
          snapshot: makeSnapshotFixture({ signalCandle: c, futuresPlan: watchFut, spotPlan: watchSpot }),
        })
      );
    }
    fs.writeFileSync(archivePath, recs.slice(0, 2).map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
    const c150 = barAt(t0, 150, 100, 101, 99, 100.5);
    fs.writeFileSync(
      storePath,
      JSON.stringify({
        schemaVersion: 1,
        updatedAt: new Date(t0).toISOString(),
        commitSeq: 11,
        archivedTerminalCount: 2,
        lastCommittedCycleCandleOpenTs: c150.timestamp,
        lastCommittedCycleCandleCloseTs: c150.closeTime,
        activeObservations: [],
        recentTerminalObservations: recs.slice(2),
      }),
      'utf-8'
    );
    return {
      bar1Ids: recs.slice(2, 4).map((r) => r.id),
      bar2Ids: recs.slice(4, 6).map((r) => r.id),
    };
  };
  const readArchiveIds = (archivePath: string): string[] =>
    fs
      .readFileSync(archivePath, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as ShadowObservationRecord).id);
  const mkSnap = (idx: number, provider: 'BINANCE' | 'CRYPTOCOMPARE' = 'BINANCE') => {
    const b = barAt(t0, idx, 100, 101, 99, 100.5, provider);
    return makeSnapshotFixture({ signalCandle: b, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b] });
  };

  // a) B4a: archive_append failure -> RO ON -> bar153 -> RO reload check -> RO OFF -> append fails once -> append recovers -> flush
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s37-r4a-'));
    const origAppend = fs.appendFileSync;
    const origWrite = fs.writeFileSync;
    try {
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const walPath = `${storePath}.wal.json`;
      const { bar1Ids } = seedFullStore(storePath, archivePath);

      const mgr = new ShadowObserverManager({ storePath, archivePath });
      mgr.loadFromDisk();

      fs.appendFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p) === archivePath) throw new Error('EIO_ARCH_B4A_1');
        return (origAppend as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.appendFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(152)), /EIO_ARCH_B4A_1/);
      fs.appendFileSync = origAppend;
      assert.equal(fs.existsSync(walPath), true);
      assert.equal(readArchiveIds(archivePath).length, 2);

      // Toggle RO ON: zero writes, 302 rows retained in memory, no fabricated archive counts
      let roWrites = 0;
      let roAppends = 0;
      fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        roWrites += 1;
        return origWrite(...args);
      }) as typeof fs.writeFileSync;
      fs.appendFileSync = ((...args: Parameters<typeof fs.appendFileSync>) => {
        roAppends += 1;
        return origAppend(...args);
      }) as typeof fs.appendFileSync;
      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      mgr.processCycleSnapshotSync(mkSnap(153));
      assert.equal(roWrites, 0);
      assert.equal(roAppends, 0);
      fs.writeFileSync = origWrite;
      fs.appendFileSync = origAppend;

      const roSnap = mgr.getStateSnapshotForTest();
      assert.equal(roSnap.terminalCount, MAX_TERMINAL_ACTIVE_RECORDS + 2);
      assert.equal(roSnap.archivedTerminalCount, 2);
      assert.equal(roSnap.retainedArchivedCount, 2);
      assert.equal(roSnap.lastCommittedCycleIsDurable, false);
      assert.equal(mgr.getSummary().dataCompleteness, 'DEGRADED_PENDING_COMMIT');
      const roMemIds = new Set(roSnap.recentTerminalObservations.map((r) => r.id));
      for (const id of bar1Ids) assert.equal(roMemIds.has(id), true);
      const walDuringRo = JSON.parse(fs.readFileSync(walPath, 'utf-8')) as {
        recentTerminalObservations: ShadowObservationRecord[];
      };
      assert.equal(walDuringRo.recentTerminalObservations.length, MAX_TERMINAL_ACTIVE_RECORDS + 2);

      // Simulated crash/reload while in RO recovers WAL's 302 rows without losing bar1Ids
      const roReload = new ShadowObserverManager({ storePath, archivePath, disableWrite: true });
      const roLr = roReload.loadFromDisk();
      assert.equal(roLr.recoveredFromWal, true);
      assert.equal(roReload.getStateSnapshotForTest().terminalCount, MAX_TERMINAL_ACTIVE_RECORDS + 2);
      assert.equal(roReload.getStateSnapshotForTest().archivedTerminalCount, 2);
      for (const id of bar1Ids) {
        assert.equal(roReload.getStateSnapshotForTest().recentTerminalObservations.some((r) => r.id === id), true);
      }

      // Toggle RO OFF -> fail appendFileSync once on flushPendingCycles()
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      assert.equal(mgr.getPersistenceState().health, 'DEGRADED_PENDING_WRITE');
      let failOnce = true;
      fs.appendFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (failOnce && String(p) === archivePath) {
          failOnce = false;
          throw new Error('EIO_ARCH_B4A_2');
        }
        return (origAppend as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.appendFileSync;
      assert.throws(() => mgr.flushPendingCycles(), /EIO_ARCH_B4A_2/);
      fs.appendFileSync = origAppend;

      assert.equal(fs.existsSync(walPath), true);
      const postFailPs = mgr.getPersistenceState();
      assert.equal(postFailPs.health, 'DEGRADED_POST_WAL_FAILURE');
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 2);
      assert.equal(postFailPs.pendingWalCommit?.terminalCount, MAX_TERMINAL_ACTIVE_RECORDS + 2);

      // Recover appendFileSync -> flush completes atomically
      const flushRes = mgr.flushPendingCycles();
      assert.equal(flushRes.dirtyFlushed, true);
      const archIds = readArchiveIds(archivePath);
      assert.equal(archIds.length, 4);
      for (const id of bar1Ids) assert.equal(archIds.includes(id), true);
      assert.equal(fs.existsSync(walPath), false);
      const diskStore = JSON.parse(fs.readFileSync(storePath, 'utf-8')) as {
        recentTerminalObservations: ShadowObservationRecord[];
        archivedTerminalCount: number;
      };
      assert.equal(diskStore.recentTerminalObservations.length, MAX_TERMINAL_ACTIVE_RECORDS);
      assert.equal(diskStore.archivedTerminalCount, 4);
      assert.equal(mgr.getPersistenceState().health, 'HEALTHY');
      assert.equal(mgr.getPersistenceState().lastCommittedCycleIsDurable, true);

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      reloaded.loadFromDisk();
      assert.equal(reloaded.getStateSnapshotForTest().archivedTerminalCount, 4);
      assert.equal(reloaded.getStateSnapshotForTest().retainedArchivedCount, 4);
      assert.equal(reloaded.getStateSnapshotForTest().terminalCount, MAX_TERMINAL_ACTIVE_RECORDS);
    } finally {
      fs.appendFileSync = origAppend;
      fs.writeFileSync = origWrite;
      restoreEnv();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // b) B4h: archive_append failure -> RO ON -> bar153 -> RO OFF -> normal bar154 cycle archives overflow
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s37-r4h-'));
    const origAppend = fs.appendFileSync;
    try {
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const walPath = `${storePath}.wal.json`;
      const { bar1Ids } = seedFullStore(storePath, archivePath);

      const mgr = new ShadowObserverManager({ storePath, archivePath });
      mgr.loadFromDisk();

      fs.appendFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p) === archivePath) throw new Error('EIO_ARCH_B4H');
        return (origAppend as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.appendFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(152)), /EIO_ARCH_B4H/);
      fs.appendFileSync = origAppend;

      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      mgr.processCycleSnapshotSync(mkSnap(153));
      assert.equal(mgr.getStateSnapshotForTest().terminalCount, MAX_TERMINAL_ACTIVE_RECORDS + 2);

      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      mgr.processCycleSnapshotSync(mkSnap(154));
      const archIds = readArchiveIds(archivePath);
      assert.equal(archIds.length, 4);
      for (const id of bar1Ids) assert.equal(archIds.includes(id), true);
      assert.equal(fs.existsSync(walPath), false);
      const diskStore = JSON.parse(fs.readFileSync(storePath, 'utf-8')) as {
        archivedTerminalCount: number;
      };
      assert.equal(diskStore.archivedTerminalCount, 4);

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      reloaded.loadFromDisk();
      assert.equal(reloaded.getStateSnapshotForTest().archivedTerminalCount, 4);
      assert.equal(reloaded.getStateSnapshotForTest().retainedArchivedCount, 4);
    } finally {
      fs.appendFileSync = origAppend;
      restoreEnv();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // c) B4b: store_rename failure -> RO ON -> bar153 + bar155 (302 rows) -> RO OFF -> cc156 must NOT overwrite store directly -> flush
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s37-r4b-'));
    const origRename = fs.renameSync;
    const origWrite = fs.writeFileSync;
    try {
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const walPath = `${storePath}.wal.json`;
      const { bar2Ids } = seedFullStore(storePath, archivePath);

      const mgr = new ShadowObserverManager({ storePath, archivePath });
      mgr.loadFromDisk();

      fs.renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
        if (String(b) === storePath) throw new Error('EIO_RENAME_B4B');
        return origRename(a, b);
      }) as typeof fs.renameSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(152)), /EIO_RENAME_B4B/);
      fs.renameSync = origRename;
      assert.equal(readArchiveIds(archivePath).length, 4);

      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      mgr.processCycleSnapshotSync(mkSnap(153));
      mgr.processCycleSnapshotSync(mkSnap(155)); // gap emits 2 new terminal rows -> 302
      assert.equal(mgr.getStateSnapshotForTest().terminalCount, MAX_TERMINAL_ACTIVE_RECORDS + 2);
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 4);

      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      let writesOnCc = 0;
      fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        writesOnCc += 1;
        return origWrite(...args);
      }) as typeof fs.writeFileSync;
      const ccRes = mgr.processCycleSnapshotSync(mkSnap(156, 'CRYPTOCOMPARE'));
      fs.writeFileSync = origWrite;
      assert.equal(ccRes.skippedReason, 'NON_BINANCE_CANDLE_PROVIDER');
      assert.equal(writesOnCc, 0);
      assert.equal((JSON.parse(fs.readFileSync(storePath, 'utf-8')) as { commitSeq: number }).commitSeq, 11);

      mgr.flushPendingCycles();
      const archIds = readArchiveIds(archivePath);
      assert.equal(archIds.length, 6);
      for (const id of bar2Ids) assert.equal(archIds.includes(id), true);
      assert.equal(fs.existsSync(walPath), false);
      const diskStore = JSON.parse(fs.readFileSync(storePath, 'utf-8')) as {
        archivedTerminalCount: number;
      };
      assert.equal(diskStore.archivedTerminalCount, 6);
      assert.equal(mgr.getContinuityMetadata().pendingNonBinanceInterruption, true);

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      reloaded.loadFromDisk();
      assert.equal(reloaded.getStateSnapshotForTest().archivedTerminalCount, 6);
      assert.equal(reloaded.getStateSnapshotForTest().retainedArchivedCount, 6);
    } finally {
      fs.renameSync = origRename;
      fs.writeFileSync = origWrite;
      restoreEnv();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // d) B4b2: plain dynamic RO ON/OFF (no prior failure) retains 302 rows with 0 writes and archives cleanly on flush
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s37-r4b2-'));
    const origWrite = fs.writeFileSync;
    const origAppend = fs.appendFileSync;
    try {
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const { bar1Ids } = seedFullStore(storePath, archivePath);

      const mgr = new ShadowObserverManager({ storePath, archivePath });
      mgr.loadFromDisk();

      let diskWrites = 0;
      fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        diskWrites += 1;
        return origWrite(...args);
      }) as typeof fs.writeFileSync;
      fs.appendFileSync = ((...args: Parameters<typeof fs.appendFileSync>) => {
        diskWrites += 1;
        return origAppend(...args);
      }) as typeof fs.appendFileSync;
      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      mgr.processCycleSnapshotSync(mkSnap(152));
      assert.equal(diskWrites, 0);
      fs.writeFileSync = origWrite;
      fs.appendFileSync = origAppend;

      assert.equal(mgr.getStateSnapshotForTest().terminalCount, MAX_TERMINAL_ACTIVE_RECORDS + 2);
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 2);

      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      mgr.flushPendingCycles();
      const archIds = readArchiveIds(archivePath);
      assert.equal(archIds.length, 4);
      for (const id of bar1Ids) assert.equal(archIds.includes(id), true);
      const diskStore = JSON.parse(fs.readFileSync(storePath, 'utf-8')) as {
        archivedTerminalCount: number;
      };
      assert.equal(diskStore.archivedTerminalCount, 4);

      const reloaded = new ShadowObserverManager({ storePath, archivePath, disableWrite: false });
      reloaded.loadFromDisk();
      assert.equal(reloaded.getStateSnapshotForTest().archivedTerminalCount, 4);
      assert.equal(reloaded.getStateSnapshotForTest().retainedArchivedCount, 4);
    } finally {
      fs.writeFileSync = origWrite;
      fs.appendFileSync = origAppend;
      restoreEnv();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // e) B4c: store_rename failure -> RO ON -> b2 reports DEGRADED_PENDING_COMMIT -> RO OFF -> WAL fail on flush keeps non-durable -> recovers
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s37-r4c-'));
    const origRename = fs.renameSync;
    const origWrite = fs.writeFileSync;
    try {
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      const storePath = path.join(tmpDir, 'shadow.json');
      const archivePath = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath, archivePath });
      mgr.processCycleSnapshotSync(mkSnap(0));

      fs.renameSync = ((a: fs.PathLike, b: fs.PathLike) => {
        if (String(b) === storePath) throw new Error('EIO_RENAME_B4C');
        return origRename(a, b);
      }) as typeof fs.renameSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(1)), /EIO_RENAME_B4C/);
      fs.renameSync = origRename;

      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      mgr.processCycleSnapshotSync(mkSnap(2));
      assert.equal(mgr.getPersistenceState().readOnly, true);
      assert.equal(mgr.getPersistenceState().lastCommittedCycleIsDurable, false);
      assert.equal(mgr.getSummary().dataCompleteness, 'DEGRADED_PENDING_COMMIT');
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(2)).skippedReason, 'DUPLICATE_CYCLE_CANDLE');

      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_B4C');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.flushPendingCycles(), /EIO_WAL_B4C/);
      fs.writeFileSync = origWrite;

      const failedPs = mgr.getPersistenceState();
      assert.equal(failedPs.hasUnsavedReadOnlyUpdates, true);
      assert.equal(failedPs.dirtyPersist, true);
      assert.equal(failedPs.health, 'DEGRADED_PENDING_WRITE');
      assert.equal(failedPs.lastCommittedCycleIsDurable, false);
      assert.equal(mgr.getSummary().dataCompleteness, 'DEGRADED_PENDING_COMMIT');

      mgr.flushPendingCycles();
      assert.equal(mgr.getPersistenceState().health, 'HEALTHY');
      assert.equal(mgr.getPersistenceState().lastCommittedCycleIsDurable, true);
      assert.equal(mgr.getPersistenceState().hasUnsavedReadOnlyUpdates, false);
      assert.equal(mgr.getSummary().dataCompleteness, 'COMPLETE');
    } finally {
      fs.renameSync = origRename;
      fs.writeFileSync = origWrite;
      restoreEnv();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('S38 (R6): unsafe watermark recovery, missing gaps below cap, strict overflow reconciliation, and omitted/duplicate counters', () => {
  const t0 = Date.UTC(2026, 10, 22, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const mkGap = (id: string, a: number, b: number): ShadowDataGapRecord => ({
    id,
    reason: 'CYCLE_SKIPPED',
    fromCandleOpenTs: t0 + a * FIFTEEN_MIN_MS,
    fromCandleCloseTs: t0 + (a + 1) * FIFTEEN_MIN_MS - 1,
    toCandleOpenTs: t0 + b * FIFTEEN_MIN_MS,
    firstMissingCandleOpenTs: t0 + (a + 1) * FIFTEEN_MIN_MS,
    missingCycleCount: b - a - 1,
    nonAligned: false,
    deltaMs: (b - a) * FIFTEEN_MIN_MS,
    detectedAt: new Date(t0 + b * FIFTEEN_MIN_MS).toISOString(),
  });
  const mkOvfGap = (id: string, a: number, b: number, ovf: number): ShadowDataGapRecord => ({
    ...mkGap(id, a, b),
    reason: 'PENDING_QUEUE_OVERFLOW',
    overflowDroppedCount: ovf,
    overflowFirstDroppedOpenTs: t0 + (a + 1) * FIFTEEN_MIN_MS,
    overflowLastDroppedOpenTs: t0 + (a + ovf) * FIFTEEN_MIN_MS,
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s38-r6-'));
  try {
    const loadCase = (name: string, payload: Record<string, unknown>) => {
      const sp = path.join(tmpDir, `${name}.json`);
      fs.writeFileSync(
        sp,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 1,
          archivedTerminalCount: 0,
          activeObservations: [],
          recentTerminalObservations: [],
          ...payload,
        }),
        'utf-8'
      );
      const m = new ShadowObserverManager({ storePath: sp, archivePath: path.join(tmpDir, `${name}.jsonl`), disableWrite: false });
      const lr = m.loadFromDisk();
      return { lr, m, c: m.getContinuityMetadata(), ps: m.getPersistenceState(), sum: m.getSummary() };
    };

    // B6a: null and -50 wm with droppedMalformedGaps > 0 stay null and accept bar10
    for (const [label, wm] of [
      ['null-malformed', null],
      ['neg-malformed', -50],
    ] as const) {
      const res = loadCase(label, {
        lastCommittedCycleCandleOpenTs: wm,
        dataGaps: [mkGap('g1', 0, 50), { bad: 1 }],
        totalGapEvents: 1,
        totalMissingCycles: 49,
      });
      assert.equal(res.c.lastCommittedCycleCandleOpenTs, null);
      assert.ok(res.c.continuityDegradedReasons?.includes('UNSAFE_WATERMARK_CLAMP_SKIPPED'));
      assert.equal(res.sum.dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
      const b10 = barAt(t0, 10, 100, 101, 99, 100.5);
      const proc = res.m.processCycleSnapshotSync(
        makeSnapshotFixture({ signalCandle: b10, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b10] })
      );
      assert.equal(proc.skippedReason, undefined);
      assert.equal(res.m.getContinuityMetadata().lastCommittedCycleCandleOpenTs, b10.timestamp);
    }

    // B6b: clean null wm with clean gap + matching counters still recovers to bar50
    const cleanNull = loadCase('clean-null', {
      lastCommittedCycleCandleOpenTs: null,
      dataGaps: [mkGap('g1', 0, 50)],
      totalGapEvents: 1,
      totalMissingCycles: 49,
    });
    assert.equal(cleanNull.c.lastCommittedCycleCandleOpenTs, t0 + 50 * FIFTEEN_MIN_MS);
    assert.ok(cleanNull.c.continuityDegradedReasons?.includes('MISSING_WATERMARK_WITH_DATA_GAPS'));
    assert.equal(cleanNull.c.continuityDegradedReasons?.includes('UNSAFE_WATERMARK_CLAMP_SKIPPED'), false);

    // B6c: incomplete gap array below MAX_DATA_GAPS
    for (const [label, miss] of [
      ['below-cap-1', 1],
      ['below-cap-999', 999],
    ] as const) {
      const inc = loadCase(label, {
        lastCommittedCycleCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
        dataGaps: [mkGap('g1', 0, 2)],
        totalGapEvents: 2,
        totalMissingCycles: miss,
      });
      assert.equal(inc.c.continuityDegraded, true);
      assert.ok(inc.c.continuityDegradedReasons?.includes('MISSING_PERSISTED_DATA_GAPS'));
      assert.equal(inc.ps.dirtyPersist, true);
      assert.equal(inc.sum.dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
    }

    // Explicit overflow gap inflated counter reconciles strictly to retained overflow evidence (1)
    const ovfInfl = loadCase('ovf-inflated', {
      lastCommittedCycleCandleOpenTs: t0 + 3 * FIFTEEN_MIN_MS,
      dataGaps: [mkOvfGap('go1', 0, 3, 1)],
      totalGapEvents: 1,
      totalMissingCycles: 2,
      totalOverflowDroppedCycles: 5,
    });
    assert.ok(ovfInfl.c.continuityDegradedReasons?.includes('INCONSISTENT_OVERFLOW_COUNTER'));
    assert.equal(ovfInfl.c.totalOverflowDroppedCycles, 1);

    // B6k: omitted totalGapEvents / totalMissingCycles blocks watermark clamp
    const omitCounters = loadCase('omit-counters', {
      lastCommittedCycleCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
      dataGaps: [mkGap('g1', 0, 50)],
    });
    assert.equal(omitCounters.c.lastCommittedCycleCandleOpenTs, t0 + 2 * FIFTEEN_MIN_MS);
    assert.ok(omitCounters.c.continuityDegradedReasons?.includes('INCONSISTENT_GAP_EVENT_COUNTER'));
    assert.ok(omitCounters.c.continuityDegradedReasons?.includes('INCONSISTENT_MISSING_CYCLE_COUNTER'));
    assert.ok(omitCounters.c.continuityDegradedReasons?.includes('UNSAFE_WATERMARK_CLAMP_SKIPPED'));

    // B6d: omitted totalOverflowDroppedCycles with overflow gap
    const omitOvf = loadCase('omit-ovf', {
      lastCommittedCycleCandleOpenTs: t0 + 3 * FIFTEEN_MIN_MS,
      dataGaps: [mkOvfGap('go1', 0, 3, 1)],
      totalGapEvents: 1,
      totalMissingCycles: 2,
    });
    assert.ok(omitOvf.c.continuityDegradedReasons?.includes('INCONSISTENT_OVERFLOW_COUNTER'));
    assert.equal(omitOvf.c.totalOverflowDroppedCycles, 1);

    // B6e: duplicate gap blocks watermark clamp
    const dupGap = loadCase('dup-gap', {
      lastCommittedCycleCandleOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
      dataGaps: [mkGap('g1', 0, 50), mkGap('g1', 0, 50)],
      totalGapEvents: 1,
      totalMissingCycles: 49,
    });
    assert.equal(dupGap.c.lastCommittedCycleCandleOpenTs, t0 + 2 * FIFTEEN_MIN_MS);
    assert.ok(dupGap.c.continuityDegradedReasons?.includes('UNSAFE_WATERMARK_CLAMP_SKIPPED'));

    // B6g: malformed wm -50 with record at bar5 and overlapping gaps (0->2, 1->50)
    const c5 = barAt(t0, 5, 100, 101, 99, 100.5);
    const rec5 = createShadowObservationRecord({
      plan: watchFut,
      transitionReason: 'INITIAL',
      signalCandle: c5,
      snapshot: makeSnapshotFixture({ signalCandle: c5, futuresPlan: watchFut, spotPlan: watchSpot }),
    });
    const malWithRec = loadCase('mal-rec-overlap', {
      lastCommittedCycleCandleOpenTs: -50,
      recentTerminalObservations: [rec5],
      dataGaps: [mkGap('g1', 0, 2), mkGap('g2', 1, 50)],
      totalGapEvents: 2,
      totalMissingCycles: 49,
    });
    assert.equal(malWithRec.c.lastCommittedCycleCandleOpenTs, c5.timestamp);
    assert.ok(malWithRec.c.continuityDegradedReasons?.includes('MALFORMED_WATERMARK'));
    assert.ok(malWithRec.c.continuityDegradedReasons?.includes('OVERLAPPING_PERSISTED_DATA_GAPS'));
    assert.ok(malWithRec.c.continuityDegradedReasons?.includes('UNSAFE_WATERMARK_CLAMP_SKIPPED'));

    // B6f: malformed wm -50 with no record and overlapping gaps
    const malNoRec = loadCase('mal-norec-overlap', {
      lastCommittedCycleCandleOpenTs: -50,
      dataGaps: [mkGap('g1', 0, 2), mkGap('g2', 1, 50)],
      totalGapEvents: 2,
      totalMissingCycles: 49,
    });
    assert.equal(malNoRec.c.lastCommittedCycleCandleOpenTs, null);
    assert.ok(malNoRec.c.continuityDegradedReasons?.includes('UNSAFE_WATERMARK_CLAMP_SKIPPED'));

    // Valid retention truncation at MAX_DATA_GAPS stays non-degraded
    const retained200 = Array.from({ length: MAX_DATA_GAPS }, (_, i) => mkGap(`gt-${i}`, i * 2, i * 2 + 2));
    const trunc = loadCase('trunc-200', {
      lastCommittedCycleCandleOpenTs: t0 + MAX_DATA_GAPS * 2 * FIFTEEN_MIN_MS,
      dataGaps: retained200,
      totalGapEvents: MAX_DATA_GAPS + 5,
      totalMissingCycles: MAX_DATA_GAPS + 5,
      totalOverflowDroppedCycles: 10,
    });
    assert.equal(trunc.c.continuityDegraded, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S39 (R7): producer/validator parity for sub-second overflow gaps, fractional timestamps, and contradictory shapes', () => {
  const t0 = Date.UTC(2026, 10, 23, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const mkCandle = (ts: number): ShadowEvalCandle => ({
    timestamp: ts,
    closeTime: ts + FIFTEEN_MIN_MS - 1,
    open: 100,
    high: 101,
    low: 99,
    close: 100.5,
    provider: 'BINANCE',
  });
  const mkSnapTs = (ts: number, nonCloneable = false) => {
    const c = mkCandle(ts);
    const s = makeSnapshotFixture({ signalCandle: c, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [c] });
    if (nonCloneable) (s.hardFilter as unknown as Record<string, unknown>).fn = () => ts;
    return s;
  };

  // Sub-second drops (100 ms apart and 1 ms apart) with existing watermark
  for (const [label, d1, d2] of [
    ['100ms', t0 + 100, t0 + 200],
    ['1ms', t0 + 100, t0 + 101],
  ] as const) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `shadow-s39-${label}-`));
    const origWrite = fs.writeFileSync;
    try {
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnapTs(t0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R7');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnapTs(d1, true)), /EIO_WAL_R7/);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnapTs(d2, true)), /EIO_WAL_R7/);
      fs.writeFileSync = origWrite;

      mgr.processCycleSnapshotSync(mkSnapTs(t0 + FIFTEEN_MIN_MS));
      const gaps = mgr.getDataGaps();
      assert.equal(gaps.length, 1);
      assert.equal(gaps[0].overflowDroppedCount, 2);
      assert.equal(gaps[0].nonAligned, true);
      assert.equal(isValidPersistedDataGap(gaps[0]), true);

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
      assert.equal(reloaded.getContinuityMetadata().continuityDegraded, false);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Fresh-store sub-second overflow (t0+100, t0+200 nc -> t0+1000 commits)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s39-fresh-'));
    const origWrite = fs.writeFileSync;
    try {
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R7F');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnapTs(t0 + 100, true)), /EIO_WAL_R7F/);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnapTs(t0 + 200, true)), /EIO_WAL_R7F/);
      fs.writeFileSync = origWrite;

      mgr.processCycleSnapshotSync(mkSnapTs(t0 + 1000));
      const g = mgr.getDataGaps()[0];
      assert.equal(g.overflowDroppedCount, 2);
      assert.equal(g.intervalLeftInclusive, true);
      assert.equal(isValidPersistedDataGap(g), true);

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
      assert.equal(reloaded.getContinuityMetadata().continuityDegraded, false);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Mixed aligned + sub-second (b1, b1+100, b2 -> b3) and pure aligned (b1, b2 -> b3)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s39-mixed-'));
    const origWrite = fs.writeFileSync;
    try {
      const runSeq = (name: string, drops: number[], commitTs: number) => {
        const sp = path.join(tmpDir, `${name}.json`);
        const ap = path.join(tmpDir, `${name}.jsonl`);
        const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
        mgr.processCycleSnapshotSync(mkSnapTs(t0));
        fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
          if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R7M');
          return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
        }) as typeof fs.writeFileSync;
        for (const d of drops) {
          assert.throws(() => mgr.processCycleSnapshotSync(mkSnapTs(d, true)), /EIO_WAL_R7M/);
        }
        fs.writeFileSync = origWrite;
        mgr.processCycleSnapshotSync(mkSnapTs(commitTs));
        const g = mgr.getDataGaps()[0];
        assert.equal(isValidPersistedDataGap(g), true);
        const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
        assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
        assert.equal(reloaded.getContinuityMetadata().continuityDegraded, false);
        return g;
      };
      const mixed = runSeq(
        'mixed',
        [t0 + FIFTEEN_MIN_MS, t0 + FIFTEEN_MIN_MS + 100, t0 + 2 * FIFTEEN_MIN_MS],
        t0 + 3 * FIFTEEN_MIN_MS
      );
      assert.equal(mixed.nonAligned, true);
      assert.equal(mixed.overflowDroppedCount, 3);
      assert.equal(mixed.missingCycleCount, 3);

      const aligned = runSeq(
        'aligned',
        [t0 + FIFTEEN_MIN_MS, t0 + 2 * FIFTEEN_MIN_MS],
        t0 + 3 * FIFTEEN_MIN_MS
      );
      assert.equal(aligned.nonAligned, false);
      assert.equal(aligned.overflowDroppedCount, 2);
      assert.equal(aligned.missingCycleCount, 2);

      // Fractional timestamp rejected at ingestion
      const mgrFrac = new ShadowObserverManager({
        storePath: path.join(tmpDir, 'frac.json'),
        archivePath: path.join(tmpDir, 'frac.jsonl'),
        disableWrite: false,
      });
      assert.equal(
        mgrFrac.processCycleSnapshotSync(mkSnapTs(t0 + 100.5)).skippedReason,
        'INVALID_CANDLE_TIMESTAMPS_OR_OHLC'
      );
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // Validator rejections for fractional, contradictory nonAligned, pigeonhole overflow, and impossible providerInterruptedSlots
  const base: Record<string, unknown> = {
    id: 'g-r7-8b6',
    reason: 'PENDING_QUEUE_OVERFLOW',
    fromCandleOpenTs: t0,
    fromCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
    toCandleOpenTs: t0 + 5 * FIFTEEN_MIN_MS,
    firstMissingCandleOpenTs: t0 + FIFTEEN_MIN_MS,
    missingCycleCount: 4,
    nonAligned: false,
    deltaMs: 5 * FIFTEEN_MIN_MS,
    detectedAt: new Date(t0 + 5 * FIFTEEN_MIN_MS).toISOString(),
  };
  const rejected: Record<string, Record<string, unknown>> = {
    fracOvfFirst: {
      ...base,
      nonAligned: true,
      firstMissingCandleOpenTs: t0 + 100.5,
      overflowDroppedCount: 1,
      overflowFirstDroppedOpenTs: t0 + 100.5,
      overflowLastDroppedOpenTs: t0 + 200,
    },
    fracTo: { ...base, toCandleOpenTs: t0 + 100.5, deltaMs: 100.5, nonAligned: true },
    naTrue_alignedOvf: {
      ...base,
      nonAligned: true,
      overflowDroppedCount: 2,
      overflowFirstDroppedOpenTs: t0 + FIFTEEN_MIN_MS,
      overflowLastDroppedOpenTs: t0 + 2 * FIFTEEN_MIN_MS,
    },
    naTrue_legacyAligned: { ...base, nonAligned: true },
    ovf3_in_1ms: {
      ...base,
      nonAligned: true,
      firstMissingCandleOpenTs: t0 + 100,
      overflowDroppedCount: 3,
      overflowFirstDroppedOpenTs: t0 + 100,
      overflowLastDroppedOpenTs: t0 + 101,
    },
    delta1_nonLeftInc_ovf1: {
      ...base,
      toCandleOpenTs: t0 + 1,
      deltaMs: 1,
      nonAligned: true,
      firstMissingCandleOpenTs: t0 + 1,
      missingCycleCount: 1,
      overflowDroppedCount: 1,
    },
    delta2_nonLeftInc_ovf2: {
      ...base,
      toCandleOpenTs: t0 + 2,
      deltaMs: 2,
      nonAligned: true,
      firstMissingCandleOpenTs: t0 + 1,
      missingCycleCount: 2,
      overflowDroppedCount: 2,
    },
    ovfCountZero: { ...base, overflowDroppedCount: 0 },
    slotsEqMissOnMixed: { ...base, reason: 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION', providerInterruptedSlots: 4 },
    slotsLtMissOnFull: { ...base, reason: 'NON_BINANCE_PROVIDER_INTERRUPTION', providerInterruptedSlots: 3 },
    slotsOnCycleSkipped: { ...base, reason: 'CYCLE_SKIPPED', providerInterruptedSlots: 1 },
    slotsOnOverflow: { ...base, reason: 'PENDING_QUEUE_OVERFLOW', providerInterruptedSlots: 1 },
  };
  for (const [name, candidate] of Object.entries(rejected)) {
    assert.equal(isValidPersistedDataGap(candidate), false, `Expected ${name} to be rejected`);
  }
  // Exact 1 ms pigeonhole boundary (2 distinct drops in 1 ms span) is accepted
  assert.equal(
    isValidPersistedDataGap({
      ...base,
      nonAligned: true,
      firstMissingCandleOpenTs: t0 + 100,
      overflowDroppedCount: 2,
      overflowFirstDroppedOpenTs: t0 + 100,
      overflowLastDroppedOpenTs: t0 + 101,
    }),
    true
  );
});

test('S40 (R1): merged overflow bucket exact-once accounting, MERGED_OVERFLOW_RANGE classification, and stale pendingCommit clearing', () => {
  const t0 = Date.UTC(2026, 10, 24, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const mkSnap = (idx: number, nonCloneable = false) => {
    const b = barAt(t0, idx, 100, 101, 99, 100.5);
    const s = makeSnapshotFixture({ signalCandle: b, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b] });
    if (nonCloneable) (s.hardFilter as unknown as Record<string, unknown>).fn = () => idx;
    return s;
  };
  const triggerCapMerge = (mgr: ShadowObserverManager) => {
    // 18 disjoint even non-cloneable drops (> MAX_PENDING_CYCLES + 1 = 17) force cap merge of [b2, b4]
    for (let k = 1; k <= MAX_PENDING_CYCLES + 2; k++) {
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(k * 2, true)), /EIO_WAL_R1/);
    }
    assert.equal(mgr.getPersistenceState().pendingOverflowCount, MAX_PENDING_CYCLES + 2);
  };

  // a1) B1d sub-case 1: empty pendingCycles, WAL still failing -> b3 counted once as MERGED_OVERFLOW_RANGE
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s40-b1d1-'));
    const origWrite = fs.writeFileSync;
    try {
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R1');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      triggerCapMerge(mgr);

      assert.equal(mgr.processCycleSnapshotSync(mkSnap(3, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 19);
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(3)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(2)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(4)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 19);

      fs.writeFileSync = origWrite;
      mgr.processCycleSnapshotSync(mkSnap(5));
      const g1 = mgr.getDataGaps()[0];
      assert.equal(g1.fromCandleOpenTs, t0);
      assert.equal(g1.toCandleOpenTs, t0 + 5 * FIFTEEN_MIN_MS);
      assert.equal(g1.missingCycleCount, 4);
      assert.equal(g1.overflowDroppedCount, 3);
      assert.equal(g1.overflowFirstDroppedOpenTs, t0 + 2 * FIFTEEN_MIN_MS);
      assert.equal(g1.overflowLastDroppedOpenTs, t0 + 4 * FIFTEEN_MIN_MS);
      assert.equal(g1.nonAligned, false);
      assert.equal(isValidPersistedDataGap(g1), true);

      mgr.processCycleSnapshotSync(mkSnap(38));
      const g2 = mgr.getDataGaps()[0];
      assert.equal(g2.fromCandleOpenTs, t0 + 5 * FIFTEEN_MIN_MS);
      assert.equal(g2.toCandleOpenTs, t0 + 38 * FIFTEEN_MIN_MS);
      assert.equal(g2.missingCycleCount, 32);
      assert.equal(g2.overflowDroppedCount, 16);
      assert.equal(isValidPersistedDataGap(g2), true);

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
      assert.equal(reloaded.getContinuityMetadata().continuityDegraded, false);
      assert.equal(reloaded.getContinuityMetadata().totalOverflowDroppedCycles, 19);
      assert.equal(reloaded.getContinuityMetadata().totalMissingCycles, 36);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // a2) B1d sub-case 2: non-empty pendingCycles = [b1], WAL failing -> enqueuePendingCycle counts b3 once and preserves b1 projection
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s40-b1d2-'));
    const origWrite = fs.writeFileSync;
    try {
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R1');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(1)), /EIO_WAL_R1/);
      triggerCapMerge(mgr);

      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(3)), /EIO_WAL_R1/);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 19);
      assert.equal(mgr.getStateSnapshotForTest().pendingCommit?.lastCycleCandleOpenTs, t0 + FIFTEEN_MIN_MS);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(3)), /EIO_WAL_R1/);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 19);
      assert.equal(mgr.getStateSnapshotForTest().pendingCommit?.lastCycleCandleOpenTs, t0 + FIFTEEN_MIN_MS);

      fs.writeFileSync = origWrite;
      mgr.flushPendingCycles();
      assert.equal(mgr.getDataGaps().length, 0);
      mgr.processCycleSnapshotSync(mkSnap(5));
      mgr.processCycleSnapshotSync(mkSnap(38));
      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
      assert.equal(reloaded.getContinuityMetadata().totalOverflowDroppedCycles, 19);
      assert.equal(reloaded.getContinuityMetadata().totalMissingCycles, 35);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // a3) B1d sub-case 3: WAL recovers before late b3 arrives -> counted once as MERGED_OVERFLOW_RANGE, no gap fabricated until b5
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s40-b1d3-'));
    const origWrite = fs.writeFileSync;
    try {
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_R1');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      triggerCapMerge(mgr);

      fs.writeFileSync = origWrite;
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(3)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 19);
      assert.equal(mgr.getDataGaps().length, 0);

      mgr.processCycleSnapshotSync(mkSnap(5));
      const g = mgr.getDataGaps()[0];
      assert.equal(g.fromCandleOpenTs, t0);
      assert.equal(g.toCandleOpenTs, t0 + 5 * FIFTEEN_MIN_MS);
      assert.equal(g.missingCycleCount, 4);
      assert.equal(g.overflowDroppedCount, 3);
      assert.equal(isValidPersistedDataGap(g), true);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // b) B1g: b2 (nc) then b2 (cloneable) while WAL fails clears stale pendingCommit projection; recovery commits single-cycle bucket cleanly
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s40-b1g-'));
    const origWrite = fs.writeFileSync;
    try {
      const mgr = new ShadowObserverManager({
        storePath: path.join(tmpDir, 's.json'),
        archivePath: path.join(tmpDir, 'a.jsonl'),
        disableWrite: false,
      });
      mgr.processCycleSnapshotSync(mkSnap(0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_B1G');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(1, true)), /EIO_WAL_B1G/);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(1)), /EIO_WAL_B1G/);
      assert.equal(mgr.getStateSnapshotForTest().pendingCommit, null);
      assert.equal(mgr.getPersistenceState().pendingCommit?.stagedProjectionCycleOpenTs, null);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 1);

      fs.writeFileSync = origWrite;
      const res = mgr.processCycleSnapshotSync(mkSnap(1));
      assert.equal(res.skippedReason, undefined);
      assert.equal(mgr.getDataGaps().length, 0);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 0);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // c) B1i: contiguous merged bucket [b1, b2] -> retries return MERGED_OVERFLOW_RANGE without double counting -> b3 commits gap(0->3, ovf: 2)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s40-b1i-'));
    const origWrite = fs.writeFileSync;
    try {
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_B1I');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(1, true)), /EIO_WAL_B1I/);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(2, true)), /EIO_WAL_B1I/);

      fs.writeFileSync = origWrite;
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(1)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(2)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 2);

      mgr.processCycleSnapshotSync(mkSnap(3));
      const g = mgr.getDataGaps()[0];
      assert.equal(g.fromCandleOpenTs, t0);
      assert.equal(g.toCandleOpenTs, t0 + 3 * FIFTEEN_MIN_MS);
      assert.equal(g.missingCycleCount, 2);
      assert.equal(g.overflowDroppedCount, 2);
      assert.equal(isValidPersistedDataGap(g), true);

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
      assert.equal(reloaded.getContinuityMetadata().totalOverflowDroppedCycles, 2);
      assert.equal(reloaded.getContinuityMetadata().totalMissingCycles, 2);
    } finally {
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('S41 (F1): overflow exact-tracking cap marks OVERFLOW_EXACT_TRACKING_CAPPED and survives persistence/reload', () => {
  assert.equal(MAX_PENDING_OVERFLOW_EXACT_TIMESTAMPS, 1024);
  const t0 = Date.UTC(2026, 10, 25, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const mkSnapAt = (openTs: number, nonCloneable = false): ShadowSnapshotInput => {
    const b: ShadowEvalCandle = {
      timestamp: openTs,
      closeTime: openTs + FIFTEEN_MIN_MS - 1,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      provider: 'BINANCE',
    };
    const s = makeSnapshotFixture({ signalCandle: b, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b] });
    if (nonCloneable) (s.hardFilter as unknown as Record<string, unknown>).fn = () => openTs;
    return s;
  };
  const mkSnap = (idx: number, nonCloneable = false) => mkSnapAt(t0 + idx * FIFTEEN_MIN_MS, nonCloneable);

  // a) 1023 + 1 unseen interior + duplicates = 1024 exact, no degradation
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s41-a-'));
    const origWrite = fs.writeFileSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_S41A');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      // 1039 disjoint even drops -> oldest bucket holds 1039 - 16 = 1023 drops in [b2..b2046]
      const disjointCount = MAX_PENDING_OVERFLOW_EXACT_TIMESTAMPS - 1 + MAX_PENDING_CYCLES;
      for (let k = 1; k <= disjointCount; k++) {
        assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(k * 2, true)), /EIO_WAL_S41A/);
      }
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, disjointCount);
      assert.equal(mgr.getContinuityMetadata().continuityDegraded, false);

      // 1 unseen interior -> oldest bucket reaches exactly 1024, still exact
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(3, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, disjointCount + 1);
      assert.equal(mgr.getContinuityMetadata().continuityDegraded, false);

      // Duplicates only -> count and degradation unchanged
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(3, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(4, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, disjointCount + 1);
      assert.equal(mgr.getContinuityMetadata().continuityDegraded, false);
    } finally {
      console.warn = origWarn;
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // b) 1024 + dups only (exact) -> +1 unseen (1025 capped) -> +1 unseen (1025 lower bound) -> persists & reloads
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s41-b-'));
    const origWrite = fs.writeFileSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_S41B');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      const disjointCount = MAX_PENDING_OVERFLOW_EXACT_TIMESTAMPS + MAX_PENDING_CYCLES;
      for (let k = 1; k <= disjointCount; k++) {
        assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(k * 2, true)), /EIO_WAL_S41B/);
      }
      // Duplicates at 1024 stay exact and undegraded
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(2, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(2048, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, disjointCount);
      assert.equal(mgr.getContinuityMetadata().continuityDegraded, false);

      // 1025th unseen interior triggers exact-tracking cap
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(3, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, disjointCount + 1);
      assert.equal(mgr.getContinuityMetadata().continuityDegraded, true);
      assert.equal(
        mgr.getContinuityMetadata().continuityDegradedReasons?.includes('OVERFLOW_EXACT_TRACKING_CAPPED'),
        true
      );
      assert.equal(mgr.getPersistenceState().health, 'DEGRADED_PENDING_WRITE');
      assert.equal(mgr.getSummary().dataCompleteness, 'DEGRADED_PENDING_COMMIT');

      // 1026th unseen interior holds guaranteed lower bound without unbounded retry inflation
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(5, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(5, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, disjointCount + 1);

      // Recover WAL & drain all buckets
      fs.writeFileSync = origWrite;
      mgr.processCycleSnapshotSync(mkSnap(3000));
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 0);
      assert.equal(mgr.getDataGaps().length, 1);
      const g = mgr.getDataGaps()[0];
      assert.equal(g.overflowDroppedCount, disjointCount + 1);
      assert.equal(isValidPersistedDataGap(g), true);
      assert.equal(mgr.getContinuityMetadata().continuityDegraded, true);
      assert.equal(
        mgr.getContinuityMetadata().continuityDegradedReasons?.includes('OVERFLOW_EXACT_TRACKING_CAPPED'),
        true
      );
      assert.equal(mgr.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      const lr = reloaded.loadFromDisk();
      assert.equal(lr.droppedMalformedGaps, 0);
      assert.equal(reloaded.getContinuityMetadata().continuityDegraded, true);
      assert.equal(
        reloaded.getContinuityMetadata().continuityDegradedReasons?.includes('OVERFLOW_EXACT_TRACKING_CAPPED'),
        true
      );
      assert.equal(reloaded.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
      assert.equal(reloaded.getContinuityMetadata().totalOverflowDroppedCycles, disjointCount + 1);
    } finally {
      console.warn = origWarn;
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // c) 2000 contiguous + dup + unseen sub-second interior + post-WAL store_rename failure & recovery
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s41-c-'));
    const origWrite = fs.writeFileSync;
    const origRename = fs.renameSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const wp = `${sp}.wal.json`;
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_S41C');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      for (let i = 1; i <= 2000; i++) {
        assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(i, true)), /EIO_WAL_S41C/);
      }
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 2000);
      assert.equal(
        mgr.getContinuityMetadata().continuityDegradedReasons?.includes('OVERFLOW_EXACT_TRACKING_CAPPED'),
        true
      );
      // Duplicate and unseen sub-second interior timestamp
      assert.equal(mgr.processCycleSnapshotSync(mkSnap(500, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      const subSecTs = t0 + 500 * FIFTEEN_MIN_MS + 100;
      assert.equal(mgr.processCycleSnapshotSync(mkSnapAt(subSecTs, true)).skippedReason, 'MERGED_OVERFLOW_RANGE');
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 2000);

      // WAL succeeds, store rename fails once
      fs.writeFileSync = origWrite;
      fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === sp) throw new Error('EIO_STORE_S41C');
        return origRename(from, to);
      }) as typeof fs.renameSync;
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(2001)), /EIO_STORE_S41C/);
      fs.renameSync = origRename;

      assert.equal(fs.existsSync(wp), true);
      const walJson = JSON.parse(fs.readFileSync(wp, 'utf-8')) as {
        continuityDegraded?: boolean;
        continuityDegradedReasons?: string[];
      };
      assert.equal(walJson.continuityDegraded, true);
      assert.equal(walJson.continuityDegradedReasons?.includes('OVERFLOW_EXACT_TRACKING_CAPPED'), true);
      assert.equal(mgr.getPersistenceState().health, 'DEGRADED_POST_WAL_FAILURE');
      assert.equal(mgr.getSummary().dataCompleteness, 'DEGRADED_PENDING_COMMIT');

      // Flush completes atomically and preserves both cap reason and sub-second non-alignment evidence
      assert.equal(mgr.flushPendingCycles().dirtyFlushed, true);
      const g = mgr.getDataGaps()[0] as ShadowDataGapRecord & { overflowNonAlignedSampleOpenTs?: number };
      assert.equal(g.nonAligned, true);
      assert.equal(g.overflowNonAlignedSampleOpenTs, subSecTs);
      assert.equal(g.overflowDroppedCount, 2000);
      assert.equal(g.missingCycleCount, 2000);
      assert.equal(isValidPersistedDataGap(g), true);
      assert.equal(mgr.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
      assert.equal(reloaded.getDataGaps()[0].nonAligned, true);
      assert.equal(
        reloaded.getContinuityMetadata().continuityDegradedReasons?.includes('OVERFLOW_EXACT_TRACKING_CAPPED'),
        true
      );
      assert.equal(reloaded.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
    } finally {
      console.warn = origWarn;
      fs.writeFileSync = origWrite;
      fs.renameSync = origRename;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // d) 600 + 600 eviction merge across pendingCycles separator + 1500 interior/late cloneable
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s41-d-'));
    const origWrite = fs.writeFileSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnap(0));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_S41D');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      for (let i = 1; i <= 600; i++) {
        assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(i, true)), /EIO_WAL_S41D/);
      }
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(601, false)), /EIO_WAL_S41D/);
      for (let i = 602; i <= 1201; i++) {
        assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(i, true)), /EIO_WAL_S41D/);
      }
      // Two separate buckets of 600 each -> total 1200, neither capped yet
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 1200);
      assert.equal(mgr.getPersistenceState().pendingCycleCount, 1);
      assert.equal(mgr.getContinuityMetadata().continuityDegraded, false);

      // Push 16 cloneable cycles so b601 is evicted and merges 600 + 1 + 600 = 1201 > 1024
      for (let i = 1202; i <= 1202 + MAX_PENDING_CYCLES - 1; i++) {
        assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(i, false)), /EIO_WAL_S41D/);
      }
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 1201);
      assert.equal(mgr.getContinuityMetadata().continuityDegraded, true);
      assert.equal(
        mgr.getContinuityMetadata().continuityDegradedReasons?.includes('OVERFLOW_EXACT_TRACKING_CAPPED'),
        true
      );

      // Interior cloneable & late cloneable while capped
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnap(300, false)), /EIO_WAL_S41D/);
      assert.equal(mgr.getPersistenceState().pendingOverflowCount, 1201);

      fs.writeFileSync = origWrite;
      const fr = mgr.flushPendingCycles();
      assert.equal(fr.flushedCount, MAX_PENDING_CYCLES);
      assert.equal(mgr.getContinuityMetadata().totalOverflowDroppedCycles, 1201);
      assert.equal(mgr.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
      assert.equal(
        reloaded.getContinuityMetadata().continuityDegradedReasons?.includes('OVERFLOW_EXACT_TRACKING_CAPPED'),
        true
      );
      assert.equal(reloaded.getSummary().dataCompleteness, 'DEGRADED_RECOVERY_LIMITED');
    } finally {
      console.warn = origWarn;
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('S42 (F2): WAL recovery across read-only restart stays pending until durable reconciliation', () => {
  const t0 = Date.UTC(2026, 10, 26, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const longFut = makePlanFixture({ market: 'FUTURES', direction: 'LONG', opportunityState: 'CONFIRMED' });
  const origShadowEnv = process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
  const origJournalEnv = process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
  const restoreEnv = () => {
    if (origShadowEnv === undefined) delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
    else process.env.ZECPULSE_DISABLE_SHADOW_WRITE = origShadowEnv;
    if (origJournalEnv === undefined) delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
    else process.env.ZECPULSE_DISABLE_JOURNAL_WRITE = origJournalEnv;
  };
  const mkSnap = (
    idx: number,
    provider: 'BINANCE' | 'CRYPTOCOMPARE' = 'BINANCE',
    fut: TradePlan = watchFut
  ) => {
    const b = barAt(t0, idx, 100, 101, 99, 100.5, provider);
    return makeSnapshotFixture({ signalCandle: b, futuresPlan: fut, spotPlan: watchSpot, closedRaw15m: [b] });
  };
  const readArchiveIds = (archivePath: string): string[] =>
    fs
      .readFileSync(archivePath, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as ShadowObservationRecord).id);

  // a) store_rename failure (active LONG) -> RO restart -> RO OFF -> flush reconciles (and duplicate cycle reconciles instead of skipping)
  for (const reconcileVia of ['flush', 'duplicate'] as const) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `shadow-s42-a-${reconcileVia}-`));
    const origRename = fs.renameSync;
    const origWrite = fs.writeFileSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      const sp = path.join(tmpDir, 'shadow.json');
      const ap = path.join(tmpDir, 'archive.jsonl');
      const wp = `${sp}.wal.json`;

      const writer = new ShadowObserverManager({ storePath: sp, archivePath: ap });
      writer.processCycleSnapshotSync(mkSnap(0));
      const storeSeqBefore = (JSON.parse(fs.readFileSync(sp, 'utf-8')) as { commitSeq: number }).commitSeq;

      fs.renameSync = ((from: fs.PathLike, to: fs.PathLike) => {
        if (String(to) === sp) throw new Error('EIO_RENAME_S42A');
        return origRename(from, to);
      }) as typeof fs.renameSync;
      assert.throws(() => writer.processCycleSnapshotSync(mkSnap(1, 'BINANCE', longFut)), /EIO_RENAME_S42A/);
      fs.renameSync = origRename;
      assert.equal(fs.existsSync(wp), true);

      // Restart in read-only mode: zero disk writes, WAL untouched, explicitly pending
      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      let roWrites = 0;
      fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        roWrites += 1;
        return origWrite(...args);
      }) as typeof fs.writeFileSync;
      const restarted = new ShadowObserverManager({ storePath: sp, archivePath: ap });
      const lr = restarted.loadFromDisk();
      assert.equal(roWrites, 0);
      fs.writeFileSync = origWrite;

      assert.equal(lr.recoveredFromWal, true);
      assert.equal(fs.existsSync(wp), true);
      assert.equal(restarted.getStateSnapshotForTest().activeCount, 1);
      const roPs = restarted.getPersistenceState();
      assert.equal(roPs.readOnly, true);
      assert.equal(roPs.health, 'READ_ONLY');
      assert.equal(roPs.dirtyPersist, true);
      assert.notEqual(roPs.pendingWalCommit, null);
      assert.equal(roPs.pendingWalCommit?.activeCount, 1);
      assert.equal(roPs.lastCommittedCycleIsDurable, false);
      assert.equal(restarted.getSummary().dataCompleteness, 'DEGRADED_PENDING_COMMIT');

      // Disable read-only mode: remains explicitly pending until reconciled
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      const rwPs = restarted.getPersistenceState();
      assert.equal(rwPs.readOnly, false);
      assert.equal(rwPs.health, 'DEGRADED_PENDING_WRITE');
      assert.equal(rwPs.dirtyPersist, true);
      assert.notEqual(rwPs.pendingWalCommit, null);
      assert.equal(rwPs.lastCommittedCycleIsDurable, false);
      assert.equal(restarted.getSummary().dataCompleteness, 'DEGRADED_PENDING_COMMIT');

      if (reconcileVia === 'flush') {
        const fr = restarted.flushPendingCycles();
        assert.equal(fr.dirtyFlushed, true);
      } else {
        // Duplicate cycle while unreconciled must reconcile instead of skipping
        const dupRes = restarted.processCycleSnapshotSync(mkSnap(1, 'BINANCE', longFut));
        assert.equal(dupRes.skippedReason, undefined);
      }

      assert.equal(fs.existsSync(wp), false);
      const diskAfter = JSON.parse(fs.readFileSync(sp, 'utf-8')) as {
        commitSeq: number;
        activeObservations: ShadowObservationRecord[];
      };
      assert.ok(diskAfter.commitSeq > storeSeqBefore);
      assert.equal(diskAfter.activeObservations.length, 1);
      assert.equal(diskAfter.activeObservations[0].direction, 'LONG');
      const donePs = restarted.getPersistenceState();
      assert.equal(donePs.health, 'HEALTHY');
      assert.equal(donePs.dirtyPersist, false);
      assert.equal(donePs.pendingWalCommit, null);
      assert.equal(donePs.lastCommittedCycleIsDurable, true);
      assert.equal(restarted.getSummary().dataCompleteness, 'COMPLETE');

      // Subsequent duplicate is skipped cleanly
      assert.equal(
        restarted.processCycleSnapshotSync(mkSnap(1, 'BINANCE', longFut)).skippedReason,
        'DUPLICATE_CYCLE_CANDLE'
      );

      // Final reload confirms durability
      const finalMgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      const flr = finalMgr.loadFromDisk();
      assert.equal(flr.recoveredFromWal, false);
      assert.equal(finalMgr.getStateSnapshotForTest().activeCount, 1);
      assert.equal(finalMgr.getPersistenceState().health, 'HEALTHY');
    } finally {
      console.warn = origWarn;
      fs.renameSync = origRename;
      fs.writeFileSync = origWrite;
      restoreEnv();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // b) archive_append failure (302 rows) -> RO restart -> RO OFF -> CRYPTOCOMPARE must not bypass WAL/archive reconciliation -> flush archives cleanly
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s42-b-'));
    const origAppend = fs.appendFileSync;
    const origWrite = fs.writeFileSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      const sp = path.join(tmpDir, 'shadow.json');
      const ap = path.join(tmpDir, 'archive.jsonl');
      const wp = `${sp}.wal.json`;

      const recs: ShadowObservationRecord[] = [];
      for (let i = 0; i <= MAX_TERMINAL_ACTIVE_RECORDS / 2; i++) {
        const c = barAt(t0, i, 100, 101, 99, 100.5);
        recs.push(
          createShadowObservationRecord({
            plan: watchFut,
            transitionReason: 'INITIAL',
            signalCandle: c,
            snapshot: makeSnapshotFixture({ signalCandle: c, futuresPlan: watchFut, spotPlan: watchSpot }),
          }),
          createShadowObservationRecord({
            plan: watchSpot,
            transitionReason: 'INITIAL',
            signalCandle: c,
            snapshot: makeSnapshotFixture({ signalCandle: c, futuresPlan: watchFut, spotPlan: watchSpot }),
          })
        );
      }
      fs.writeFileSync(ap, recs.slice(0, 2).map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
      const bar1Ids = recs.slice(2, 4).map((r) => r.id);
      const c150 = barAt(t0, 150, 100, 101, 99, 100.5);
      fs.writeFileSync(
        sp,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 11,
          archivedTerminalCount: 2,
          lastCommittedCycleCandleOpenTs: c150.timestamp,
          lastCommittedCycleCandleCloseTs: c150.closeTime,
          activeObservations: [],
          recentTerminalObservations: recs.slice(2),
        }),
        'utf-8'
      );

      const writer = new ShadowObserverManager({ storePath: sp, archivePath: ap });
      writer.loadFromDisk();
      fs.appendFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p) === ap) throw new Error('EIO_ARCH_S42B');
        return (origAppend as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.appendFileSync;
      assert.throws(() => writer.processCycleSnapshotSync(mkSnap(152)), /EIO_ARCH_S42B/);
      fs.appendFileSync = origAppend;
      assert.equal(fs.existsSync(wp), true);

      // Restart in read-only mode
      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      const restarted = new ShadowObserverManager({ storePath: sp, archivePath: ap });
      assert.equal(restarted.loadFromDisk().recoveredFromWal, true);
      assert.equal(restarted.getStateSnapshotForTest().terminalCount, MAX_TERMINAL_ACTIVE_RECORDS + 2);
      assert.equal(restarted.getPersistenceState().dirtyPersist, true);
      assert.equal(restarted.getSummary().dataCompleteness, 'DEGRADED_PENDING_COMMIT');

      // Turn RO OFF -> CRYPTOCOMPARE interruption must NOT write store.json directly or bypass 300-row cap
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      let directWrites = 0;
      fs.writeFileSync = ((...args: Parameters<typeof fs.writeFileSync>) => {
        directWrites += 1;
        return origWrite(...args);
      }) as typeof fs.writeFileSync;
      assert.equal(
        restarted.processCycleSnapshotSync(mkSnap(153, 'CRYPTOCOMPARE')).skippedReason,
        'NON_BINANCE_CANDLE_PROVIDER'
      );
      assert.equal(directWrites, 0);
      fs.writeFileSync = origWrite;

      const diskBeforeFlush = JSON.parse(fs.readFileSync(sp, 'utf-8')) as {
        commitSeq: number;
        recentTerminalObservations: ShadowObservationRecord[];
      };
      assert.equal(diskBeforeFlush.commitSeq, 11);
      assert.equal(diskBeforeFlush.recentTerminalObservations.length, MAX_TERMINAL_ACTIVE_RECORDS);
      assert.equal(fs.existsSync(wp), true);

      // Flush reconciles archive + store + unlinks WAL + preserves pendingNonBinanceInterruption
      assert.equal(restarted.flushPendingCycles().dirtyFlushed, true);
      assert.equal(fs.existsSync(wp), false);
      const archIds = readArchiveIds(ap);
      assert.equal(archIds.length, 4);
      for (const id of bar1Ids) assert.equal(archIds.includes(id), true);
      const diskAfter = JSON.parse(fs.readFileSync(sp, 'utf-8')) as {
        recentTerminalObservations: ShadowObservationRecord[];
        archivedTerminalCount: number;
        pendingNonBinanceInterruption?: boolean;
      };
      assert.equal(diskAfter.recentTerminalObservations.length, MAX_TERMINAL_ACTIVE_RECORDS);
      assert.equal(diskAfter.archivedTerminalCount, 4);
      assert.equal(diskAfter.pendingNonBinanceInterruption, true);

      const third = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(third.loadFromDisk().recoveredFromWal, false);
      assert.equal(third.getStateSnapshotForTest().terminalCount, MAX_TERMINAL_ACTIVE_RECORDS);
      assert.equal(third.getStateSnapshotForTest().archivedTerminalCount, 4);
      assert.equal(third.getContinuityMetadata().pendingNonBinanceInterruption, true);
      assert.equal(third.getPersistenceState().health, 'HEALTHY');
    } finally {
      console.warn = origWarn;
      fs.appendFileSync = origAppend;
      fs.writeFileSync = origWrite;
      restoreEnv();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // c) RO contract: volatile RO cycle on clean store reports DEGRADED_PENDING_COMMIT and is lost on restart (next bar records CYCLE_SKIPPED)
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s42-c-'));
    try {
      const sp = path.join(tmpDir, 'shadow.json');
      const ap = path.join(tmpDir, 'archive.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap });
      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      delete process.env.ZECPULSE_DISABLE_JOURNAL_WRITE;
      mgr.processCycleSnapshotSync(mkSnap(1));
      assert.equal(mgr.getPersistenceState().lastCommittedCycleIsDurable, true);

      process.env.ZECPULSE_DISABLE_SHADOW_WRITE = '1';
      mgr.processCycleSnapshotSync(mkSnap(2));
      assert.equal(mgr.getPersistenceState().hasUnsavedReadOnlyUpdates, true);
      assert.equal(mgr.getPersistenceState().lastCommittedCycleIsDurable, false);
      assert.equal(mgr.getSummary().dataCompleteness, 'DEGRADED_PENDING_COMMIT');

      delete process.env.ZECPULSE_DISABLE_SHADOW_WRITE;
      const restarted = new ShadowObserverManager({ storePath: sp, archivePath: ap });
      restarted.loadFromDisk();
      assert.equal(restarted.getContinuityMetadata().lastCommittedCycleCandleOpenTs, t0 + FIFTEEN_MIN_MS);
      const res = restarted.processCycleSnapshotSync(mkSnap(3));
      assert.equal(res.gapDetected, true);
      assert.equal(restarted.getDataGaps()[0].reason, 'CYCLE_SKIPPED');
    } finally {
      restoreEnv();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('S43 (F3): partial archive append failure reconciles archivedTerminalCount accurately (including post-rotation)', () => {
  const t0 = Date.UTC(2026, 10, 27, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const makeRec = (idx: number, plan: TradePlan) => {
    const c = barAt(t0, idx, 100, 101, 99, 100.5);
    return createShadowObservationRecord({
      plan,
      transitionReason: 'INITIAL',
      signalCandle: c,
      snapshot: makeSnapshotFixture({ signalCandle: c, futuresPlan: watchFut, spotPlan: watchSpot }),
    });
  };
  const readArchiveIds = (archivePath: string): string[] =>
    fs
      .readFileSync(archivePath, 'utf-8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((line) => (JSON.parse(line) as ShadowObservationRecord).id);

  // a) 1-line partial append then throw (2 overflow rows) + post-rotation variant (base archivedTerminalCount = 5000)
  for (const baseArchivedCount of [2, 5000]) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `shadow-s43-a-${baseArchivedCount}-`));
    const origAppend = fs.appendFileSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      const sp = path.join(tmpDir, 'shadow.json');
      const ap = path.join(tmpDir, 'archive.jsonl');
      const recs: ShadowObservationRecord[] = [];
      for (let i = 0; i <= MAX_TERMINAL_ACTIVE_RECORDS / 2; i++) {
        recs.push(makeRec(i, watchFut), makeRec(i, watchSpot));
      }
      fs.writeFileSync(ap, recs.slice(0, 2).map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
      const expectedOverflowIds = recs.slice(2, 4).map((r) => r.id);
      const c150 = barAt(t0, 150, 100, 101, 99, 100.5);
      fs.writeFileSync(
        sp,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 10,
          archivedTerminalCount: baseArchivedCount,
          lastCommittedCycleCandleOpenTs: c150.timestamp,
          lastCommittedCycleCandleCloseTs: c150.closeTime,
          activeObservations: [],
          recentTerminalObservations: recs.slice(2),
        }),
        'utf-8'
      );

      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.loadFromDisk();

      fs.appendFileSync = ((p: fs.PathOrFileDescriptor, data: string | Uint8Array, ...rest: unknown[]) => {
        if (String(p) === ap) {
          const firstLine = String(data).split('\n')[0] + '\n';
          origAppend(p, firstLine, 'utf-8');
          throw new Error('EIO_PARTIAL_1LINE');
        }
        return (origAppend as (...a: unknown[]) => unknown)(p, data, ...rest);
      }) as typeof fs.appendFileSync;

      const b152 = barAt(t0, 152, 100, 101, 99, 100.5);
      assert.throws(
        () =>
          mgr.processCycleSnapshotSync(
            makeSnapshotFixture({ signalCandle: b152, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b152] })
          ),
        /EIO_PARTIAL_1LINE/
      );
      fs.appendFileSync = origAppend;

      // During failure, committed archivedTerminalCount remains unchanged
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, baseArchivedCount);
      assert.equal(readArchiveIds(ap).length, 3);

      // Retry flush reconciles both the already-written line and the remaining line
      assert.equal(mgr.flushPendingCycles().dirtyFlushed, true);
      const archIds = readArchiveIds(ap);
      assert.equal(archIds.length, 4);
      assert.equal(new Set(archIds).size, 4);
      for (const id of expectedOverflowIds) assert.equal(archIds.includes(id), true);

      const expectedTotal = baseArchivedCount + 2;
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, expectedTotal);
      assert.equal(mgr.getStateSnapshotForTest().retainedArchivedCount, 4);
      const disk = JSON.parse(fs.readFileSync(sp, 'utf-8')) as { archivedTerminalCount: number };
      assert.equal(disk.archivedTerminalCount, expectedTotal);

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      reloaded.loadFromDisk();
      assert.equal(reloaded.getStateSnapshotForTest().archivedTerminalCount, expectedTotal);
      assert.equal(reloaded.getStateSnapshotForTest().retainedArchivedCount, 4);
    } finally {
      console.warn = origWarn;
      fs.appendFileSync = origAppend;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // b) Multi-line partial append (3 overflow rows): 2-of-3 written, all-3-written-then-throw, and 1-valid + truncated corrupt tail
  for (const mode of ['two_of_three', 'all_then_throw', 'one_plus_corrupt'] as const) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `shadow-s43-b-${mode}-`));
    const origAppend = fs.appendFileSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      const sp = path.join(tmpDir, 'shadow.json');
      const ap = path.join(tmpDir, 'archive.jsonl');
      const recs: ShadowObservationRecord[] = [];
      for (let i = 0; i < MAX_TERMINAL_ACTIVE_RECORDS + 5; i++) {
        recs.push(makeRec(i, watchFut));
      }
      // 2 in archive, 303 in recentTerminalObservations -> 3 unambiguous oldest overflow rows (indices 2, 3, 4)
      fs.writeFileSync(ap, recs.slice(0, 2).map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf-8');
      const expectedOverflowIds = recs.slice(2, 5).map((r) => r.id);
      const cLast = barAt(t0, MAX_TERMINAL_ACTIVE_RECORDS + 4, 100, 101, 99, 100.5);
      fs.writeFileSync(
        sp,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 12,
          archivedTerminalCount: 2,
          lastCommittedCycleCandleOpenTs: cLast.timestamp,
          lastCommittedCycleCandleCloseTs: cLast.closeTime,
          activeObservations: [],
          recentTerminalObservations: recs.slice(2, 305),
        }),
        'utf-8'
      );

      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.loadFromDisk();

      fs.appendFileSync = ((p: fs.PathOrFileDescriptor, data: string | Uint8Array, ...rest: unknown[]) => {
        if (String(p) === ap) {
          const lines = String(data).trim().split('\n');
          assert.equal(lines.length, 3);
          if (mode === 'two_of_three') {
            origAppend(p, lines.slice(0, 2).join('\n') + '\n', 'utf-8');
          } else if (mode === 'all_then_throw') {
            origAppend(p, String(data), 'utf-8');
          } else {
            origAppend(p, lines[0] + '\n' + lines[1].slice(0, Math.floor(lines[1].length / 2)), 'utf-8');
          }
          throw new Error(`EIO_${mode}`);
        }
        return (origAppend as (...a: unknown[]) => unknown)(p, data, ...rest);
      }) as typeof fs.appendFileSync;

      assert.throws(() => mgr.flushPendingCycles(), new RegExp(`EIO_${mode}`));
      fs.appendFileSync = origAppend;
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 2);

      assert.equal(mgr.flushPendingCycles().dirtyFlushed, true);
      const archIds = readArchiveIds(ap);
      assert.equal(archIds.length, 5);
      assert.equal(new Set(archIds).size, 5);
      for (const id of expectedOverflowIds) assert.equal(archIds.includes(id), true);
      assert.equal(mgr.getStateSnapshotForTest().archivedTerminalCount, 5);
      assert.equal(mgr.getStateSnapshotForTest().retainedArchivedCount, 5);
      const disk = JSON.parse(fs.readFileSync(sp, 'utf-8')) as { archivedTerminalCount: number };
      assert.equal(disk.archivedTerminalCount, 5);

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      reloaded.loadFromDisk();
      assert.equal(reloaded.getStateSnapshotForTest().archivedTerminalCount, 5);
      assert.equal(reloaded.getStateSnapshotForTest().retainedArchivedCount, 5);
    } finally {
      console.warn = origWarn;
      fs.appendFileSync = origAppend;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('S44 (F4): persisted watermark and pending non-Binance slots enforce strict isSafePosInt validation', () => {
  const t0 = Date.UTC(2026, 10, 28, 0, 0, 0, 0);
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const mkSnap = (idx: number) => {
    const b = barAt(t0, idx, 100, 101, 99, 100.5);
    return makeSnapshotFixture({ signalCandle: b, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [b] });
  };
  const c0 = barAt(t0, 0, 100, 101, 99, 100.5);
  const validRec = createShadowObservationRecord({
    plan: watchFut,
    transitionReason: 'INITIAL',
    signalCandle: c0,
    snapshot: makeSnapshotFixture({ signalCandle: c0, futuresPlan: watchFut, spotPlan: watchSpot }),
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s44-f4-'));
  try {
    const loadCase = (name: string, extra: Record<string, unknown>) => {
      const sp = path.join(tmpDir, `${name}.json`);
      const ap = path.join(tmpDir, `${name}.jsonl`);
      fs.writeFileSync(
        sp,
        JSON.stringify({
          schemaVersion: 1,
          updatedAt: new Date(t0).toISOString(),
          commitSeq: 1,
          archivedTerminalCount: 0,
          activeObservations: [],
          recentTerminalObservations: [],
          ...extra,
        }),
        'utf-8'
      );
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      const lr = mgr.loadFromDisk();
      return { mgr, lr, sp, ap };
    };

    // Invalid open watermarks rejected with MALFORMED_WATERMARK
    for (const [label, badOpen] of [
      ['frac_open', t0 + 0.5],
      ['unsafe_int', Number.MAX_SAFE_INTEGER + 10],
      ['zero', 0],
      ['negative', -50],
    ] as const) {
      const { mgr, sp, ap } = loadCase(label, {
        lastCommittedCycleCandleOpenTs: badOpen,
        lastCommittedCycleCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
        recentTerminalObservations: [validRec],
      });
      const cm = mgr.getContinuityMetadata();
      assert.equal(cm.continuityDegraded, true, label);
      assert.equal(cm.continuityDegradedReasons?.includes('MALFORMED_WATERMARK'), true, label);
      assert.equal(cm.lastCommittedCycleCandleOpenTs, t0, label);
      assert.equal(mgr.getPersistenceState().dirtyPersist, true, label);

      // Next cycle emits a strictly valid gap that survives reload
      mgr.processCycleSnapshotSync(mkSnap(3));
      for (const g of mgr.getDataGaps()) assert.equal(isValidPersistedDataGap(g), true, label);
      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0, label);
    }

    // Fractional open with no records resets watermark to null (no fractional gap emitted)
    {
      const { mgr, sp, ap } = loadCase('frac_open_empty', {
        lastCommittedCycleCandleOpenTs: t0 + 0.5,
      });
      assert.equal(mgr.getContinuityMetadata().continuityDegradedReasons?.includes('MALFORMED_WATERMARK'), true);
      assert.equal(mgr.getContinuityMetadata().lastCommittedCycleCandleOpenTs, null);
      mgr.processCycleSnapshotSync(mkSnap(2));
      assert.equal(mgr.getDataGaps().length, 0);
      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
    }

    // Fractional close rejected with MALFORMED_WATERMARK_CLOSE
    {
      const { mgr } = loadCase('frac_close', {
        lastCommittedCycleCandleOpenTs: t0,
        lastCommittedCycleCandleCloseTs: t0 + 100.5,
      });
      const cm = mgr.getContinuityMetadata();
      assert.equal(cm.continuityDegradedReasons?.includes('MALFORMED_WATERMARK_CLOSE'), true);
      assert.equal(cm.lastCommittedCycleCandleOpenTs, t0);
      assert.equal(cm.lastCommittedCycleCandleCloseTs, t0 + FIFTEEN_MIN_MS - 1);
    }

    // Fractional pendingNonBinanceCandleOpenTs dropped
    {
      const { mgr } = loadCase('frac_non_binance', {
        lastCommittedCycleCandleOpenTs: t0,
        lastCommittedCycleCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
        pendingNonBinanceInterruption: true,
        pendingNonBinanceCandleOpenTs: [t0 + FIFTEEN_MIN_MS + 0.5, t0 + 2 * FIFTEEN_MIN_MS],
      });
      mgr.processCycleSnapshotSync(mkSnap(3));
      const g = mgr.getDataGaps()[0];
      assert.equal(g.reason, 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION');
      assert.equal(g.providerInterruptedSlots, 1);
      assert.equal(isValidPersistedDataGap(g), true);
    }

    // Fractional record candleOpenTs/candleCloseTs must not poison watermark floor
    {
      const fracRec = structuredClone(validRec);
      fracRec.id = 'frac-rec-1';
      fracRec.candleOpenTs = t0 + 2 * FIFTEEN_MIN_MS + 0.25;
      fracRec.candleCloseTs = t0 + 3 * FIFTEEN_MIN_MS - 0.75;
      const fracCloseRec = structuredClone(validRec);
      fracCloseRec.id = 'frac-close-rec-1';
      fracCloseRec.candleCloseTs = t0 + 123.5;

      const { mgr: m1 } = loadCase('frac_rec_open', {
        lastCommittedCycleCandleOpenTs: t0,
        lastCommittedCycleCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
        recentTerminalObservations: [fracRec],
      });
      assert.equal(m1.getContinuityMetadata().lastCommittedCycleCandleOpenTs, t0);

      const { mgr: m2 } = loadCase('frac_rec_close', {
        lastCommittedCycleCandleOpenTs: t0 - FIFTEEN_MIN_MS,
        lastCommittedCycleCandleCloseTs: t0 - 1,
        recentTerminalObservations: [fracCloseRec],
      });
      assert.equal(m2.getContinuityMetadata().lastCommittedCycleCandleOpenTs, t0);
      assert.equal(m2.getContinuityMetadata().lastCommittedCycleCandleCloseTs, t0 + FIFTEEN_MIN_MS - 1);
    }

    // Null / missing watermark and valid integer watermark behave normally
    {
      const { mgr: mNull } = loadCase('null_wm', { lastCommittedCycleCandleOpenTs: null });
      assert.equal(mNull.getContinuityMetadata().lastCommittedCycleCandleOpenTs, null);
      assert.equal(mNull.getContinuityMetadata().continuityDegraded, false);

      const { mgr: mValid } = loadCase('valid_wm', {
        lastCommittedCycleCandleOpenTs: t0,
        lastCommittedCycleCandleCloseTs: t0 + FIFTEEN_MIN_MS - 1,
      });
      assert.equal(mValid.getContinuityMetadata().lastCommittedCycleCandleOpenTs, t0);
      assert.equal(mValid.getContinuityMetadata().continuityDegraded, false);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('S45 (F5): preserves interior non-aligned overflow evidence and rejects contradictory nonAligned records', () => {
  const t0 = Date.UTC(2026, 10, 29, 0, 0, 0, 0);
  const b = (k: number, offsetMs = 0) => t0 + k * FIFTEEN_MIN_MS + offsetMs;
  const watchFut = makePlanFixture({ market: 'FUTURES', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const watchSpot = makePlanFixture({ market: 'SPOT', direction: 'NO_TRADE', opportunityState: 'WATCH' });
  const mkSnapAt = (openTs: number, nonCloneable = false): ShadowSnapshotInput => {
    const c: ShadowEvalCandle = {
      timestamp: openTs,
      closeTime: openTs + FIFTEEN_MIN_MS - 1,
      open: 100,
      high: 101,
      low: 99,
      close: 100.5,
      provider: 'BINANCE',
    };
    const s = makeSnapshotFixture({ signalCandle: c, futuresPlan: watchFut, spotPlan: watchSpot, closedRaw15m: [c] });
    if (nonCloneable) (s.hardFilter as unknown as Record<string, unknown>).fn = () => openTs;
    return s;
  };

  // a) b1, b1+100ms, b3 -> b4 (both existing watermark b0 and fresh store, plus reversed arrival order)
  for (const mode of ['existing_wm', 'fresh_store', 'reversed_arrival'] as const) {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), `shadow-s45-a-${mode}-`));
    const origWrite = fs.writeFileSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      if (mode !== 'fresh_store') {
        mgr.processCycleSnapshotSync(mkSnapAt(b(0)));
      }
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_S45');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      const drops = mode === 'reversed_arrival' ? [b(3), b(1, 100), b(1)] : [b(1), b(1, 100), b(3)];
      for (const ts of drops) {
        assert.throws(() => mgr.processCycleSnapshotSync(mkSnapAt(ts, true)), /EIO_WAL_S45/);
      }

      fs.writeFileSync = origWrite;
      mgr.processCycleSnapshotSync(mkSnapAt(b(4)));
      const g = mgr.getDataGaps()[0] as ShadowDataGapRecord & { overflowNonAlignedSampleOpenTs?: number };
      assert.equal(g.reason, 'PENDING_QUEUE_OVERFLOW', mode);
      assert.equal(g.nonAligned, true, mode);
      assert.equal(g.overflowDroppedCount, 3, mode);
      assert.equal(g.missingCycleCount, 3, mode);
      assert.equal(g.overflowFirstDroppedOpenTs, b(1), mode);
      assert.equal(g.overflowLastDroppedOpenTs, b(3), mode);
      assert.equal(g.overflowNonAlignedSampleOpenTs, b(1, 100), mode);
      assert.equal(isValidPersistedDataGap(g), true, mode);

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0, mode);
      const rg = reloaded.getDataGaps()[0] as ShadowDataGapRecord & { overflowNonAlignedSampleOpenTs?: number };
      assert.equal(rg.nonAligned, true, mode);
      assert.equal(rg.overflowNonAlignedSampleOpenTs, b(1, 100), mode);
    } finally {
      console.warn = origWarn;
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // b) Bucket cap-merge path: 18+ disjoint drops where interior drop is non-aligned across merged buckets with aligned endpoints
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s45-b-'));
    const origWrite = fs.writeFileSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      mgr.processCycleSnapshotSync(mkSnapAt(b(0)));
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_S45B');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;

      const sampleTs = b(4, 250);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnapAt(b(2), true)), /EIO_WAL_S45B/);
      assert.throws(() => mgr.processCycleSnapshotSync(mkSnapAt(sampleTs, true)), /EIO_WAL_S45B/);
      for (let k = 3; k <= MAX_PENDING_CYCLES + 5; k++) {
        assert.throws(() => mgr.processCycleSnapshotSync(mkSnapAt(b(k * 2), true)), /EIO_WAL_S45B/);
      }

      fs.writeFileSync = origWrite;
      mgr.processCycleSnapshotSync(mkSnapAt(b(100)));
      const g = mgr.getDataGaps()[0] as ShadowDataGapRecord & { overflowNonAlignedSampleOpenTs?: number };
      assert.equal(g.nonAligned, true);
      assert.equal(g.overflowNonAlignedSampleOpenTs, sampleTs);
      assert.equal(isValidPersistedDataGap(g), true);

      const reloaded = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      assert.equal(reloaded.loadFromDisk().droppedMalformedGaps, 0);
      assert.equal(reloaded.getDataGaps()[0].nonAligned, true);
    } finally {
      console.warn = origWarn;
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // c) Fresh store with mutually aligned shifted grid (b1+50ms, b2+50ms, b3+50ms -> b4+50ms) stays nonAligned: false
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'shadow-s45-c-'));
    const origWrite = fs.writeFileSync;
    const origWarn = console.warn;
    try {
      console.warn = () => {};
      const sp = path.join(tmpDir, 's.json');
      const ap = path.join(tmpDir, 'a.jsonl');
      const mgr = new ShadowObserverManager({ storePath: sp, archivePath: ap, disableWrite: false });
      fs.writeFileSync = ((p: fs.PathOrFileDescriptor, ...rest: unknown[]) => {
        if (String(p).includes('.wal.json')) throw new Error('EIO_WAL_S45C');
        return (origWrite as (...a: unknown[]) => unknown)(p, ...rest);
      }) as typeof fs.writeFileSync;
      for (const k of [1, 2, 3]) {
        assert.throws(() => mgr.processCycleSnapshotSync(mkSnapAt(b(k, 50), true)), /EIO_WAL_S45C/);
      }
      fs.writeFileSync = origWrite;
      mgr.processCycleSnapshotSync(mkSnapAt(b(4, 50)));
      const g = mgr.getDataGaps()[0] as ShadowDataGapRecord & { overflowNonAlignedSampleOpenTs?: number };
      assert.equal(g.nonAligned, false);
      assert.equal(g.overflowNonAlignedSampleOpenTs, undefined);
      assert.equal(isValidPersistedDataGap(g), true);
    } finally {
      console.warn = origWarn;
      fs.writeFileSync = origWrite;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  // d) Validator rejects contradictory nonAligned: true and invalid overflowNonAlignedSampleOpenTs
  {
    const baseValid = {
      id: 'gap-s45-base',
      reason: 'PENDING_QUEUE_OVERFLOW',
      fromCandleOpenTs: b(0),
      fromCandleCloseTs: b(1) - 1,
      toCandleOpenTs: b(4),
      firstMissingCandleOpenTs: b(1),
      missingCycleCount: 3,
      nonAligned: true,
      deltaMs: 4 * FIFTEEN_MIN_MS,
      detectedAt: new Date(b(4)).toISOString(),
      overflowDroppedCount: 3,
      overflowFirstDroppedOpenTs: b(1),
      overflowLastDroppedOpenTs: b(3),
      overflowNonAlignedSampleOpenTs: b(1, 100),
    };
    assert.equal(isValidPersistedDataGap(baseValid), true);

    const invalidCases: Array<[string, Record<string, unknown>]> = [
      ['missing_sample_with_aligned_endpoints', { ...baseValid, overflowNonAlignedSampleOpenTs: undefined }],
      ['aligned_sample_b2', { ...baseValid, overflowNonAlignedSampleOpenTs: b(2) }],
      ['sample_equals_first', { ...baseValid, overflowNonAlignedSampleOpenTs: b(1) }],
      ['sample_equals_last', { ...baseValid, overflowNonAlignedSampleOpenTs: b(3) }],
      ['sample_below_first', { ...baseValid, overflowNonAlignedSampleOpenTs: b(1) - 1 }],
      ['sample_above_last', { ...baseValid, overflowNonAlignedSampleOpenTs: b(3) + 1 }],
      ['sample_fractional', { ...baseValid, overflowNonAlignedSampleOpenTs: b(1, 100) + 0.5 }],
      ['ovf_count_2_with_sample', { ...baseValid, overflowDroppedCount: 2 }],
      ['non_aligned_false_with_sample', { ...baseValid, nonAligned: false }],
      [
        'non_overflow_reason_with_sample',
        {
          id: 'gap-s45-skip',
          reason: 'CYCLE_SKIPPED',
          fromCandleOpenTs: b(0),
          fromCandleCloseTs: b(1) - 1,
          toCandleOpenTs: b(4),
          firstMissingCandleOpenTs: b(1),
          missingCycleCount: 3,
          nonAligned: false,
          deltaMs: 4 * FIFTEEN_MIN_MS,
          detectedAt: new Date(b(4)).toISOString(),
          overflowNonAlignedSampleOpenTs: b(1, 100),
        },
      ],
    ];
    for (const [label, candidate] of invalidCases) {
      assert.equal(isValidPersistedDataGap(candidate), false, label);
    }
  }
});
