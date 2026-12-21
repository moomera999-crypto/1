/// <reference types="node" />
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.ZECPULSE_DISABLE_AUTOSTART = '1';
process.env.ZECPULSE_DISABLE_JOURNAL_WRITE = '1';

import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { BehaviorIntelligencePanel } from '../src/components/BehaviorIntelligencePanel.tsx';
import { ZecRadarPanel } from '../src/components/ZecRadarPanel.tsx';
import {
  buildFullSnapshot,
  buildGeminiBehavioralPromptContext,
  computeBehaviorIntelligence,
  computeZecRadar,
  detectLiquiditySweep,
  enrichCandles,
  evaluateActiveTradeLivePrice,
  evaluateHardFilter,
  evaluateNewClosedCandleAutonomously,
  fetchBinanceKlines,
  fetchFuturesAndFlowSnapshot,
  fetchTicker24h,
  getLastDataIntegrityReportForTest,
  getLifecycleStateForTest,
  resetLifecycleStateForTest,
  runAutonomousCycle,
  setCacheStaleThresholdForTest,
  setGeminiEvaluatorOverrideForTest,
  setRequestTimeoutForTest,
  shutdown,
  startServer,
} from '../server.ts';

const originalFetch = globalThis.fetch;
const originalDateNow = Date.now;
const originalTgToken = process.env.TELEGRAM_BOT_TOKEN;
const originalTgChat = process.env.TELEGRAM_CHAT_ID;

function makeTrendCandles(
  count: number,
  options?: {
    startPrice?: number;
    stepPerBar?: number;
    intervalMs?: number;
    boostLastClosedVolume?: boolean;
    startTsOffsetMs?: number;
  }
): Array<Array<string | number>> {
  const startPrice = options?.startPrice ?? 400;
  const stepPerBar = options?.stepPerBar ?? 1.4;
  const intervalMs = options?.intervalMs ?? 900_000;
  const boostLastClosedVolume = options?.boostLastClosedVolume ?? true;
  const currentBucket = Math.floor(Date.now() / intervalMs) * intervalMs + (options?.startTsOffsetMs ?? 0);
  const startTs = currentBucket - (count - 1) * intervalMs;
  const rows: Array<Array<string | number>> = [];

  for (let i = 0; i < count; i++) {
    const open = Math.max(1, startPrice + i * stepPerBar);
    const body = Math.max(0.5, stepPerBar * 0.92);
    const close = open + body;
    const wick = Math.max(0.1, stepPerBar * 0.12);
    const high = close + wick;
    const low = Math.max(0.5, open - wick);
    const isLastClosed = boostLastClosedVolume && i === count - 2;
    const vol = isLastClosed ? 3200 : 1200 + (i % 4) * 150;
    const quoteVol = vol * close;
    const buyBase = vol * 0.62;
    const buyQuote = quoteVol * 0.62;
    rows.push([
      startTs + i * intervalMs,
      open.toFixed(4),
      high.toFixed(4),
      low.toFixed(4),
      close.toFixed(4),
      vol.toFixed(2),
      startTs + (i + 1) * intervalMs - 1,
      quoteVol.toFixed(2),
      180,
      buyBase.toFixed(2),
      buyQuote.toFixed(2),
      '0',
    ]);
  }
  return rows;
}

function buildHealthyPayload(
  url: string,
  overrides?: {
    zecCandleCount?: number;
    zeroValues?: boolean;
    zecStartPrice?: number;
    zecStepPerBar?: number;
    startTsOffsetMs?: number;
  }
): unknown {
  const zeroValues = overrides?.zeroValues ?? false;
  const now = Date.now();
  const latestClosed15mOpen = Math.floor(now / 900_000) * 900_000 - 900_000 + (overrides?.startTsOffsetMs ?? 0);

  if (url.includes('/api/v3/klines')) {
    const match = url.match(/limit=(\d+)/);
    const requestedLimit = match ? Number(match[1]) : 250;
    const isBtc = url.includes('BTCUSDT');
    const isEth = url.includes('ETHUSDT');
    const limit = isBtc || isEth ? requestedLimit : overrides?.zecCandleCount ?? requestedLimit;
    const intervalMs = url.includes('interval=1d')
      ? 86_400_000
      : url.includes('interval=4h')
        ? 14_400_000
        : url.includes('interval=1h')
          ? 3_600_000
          : 900_000;
    const startPrice = isBtc ? 85_000 : isEth ? 3_000 : overrides?.zecStartPrice ?? 400;
    const stepPerBar = isBtc ? 55 : isEth ? 2.5 : overrides?.zecStepPerBar ?? 1.4;
    return makeTrendCandles(limit, {
      startPrice,
      stepPerBar,
      intervalMs,
      startTsOffsetMs: overrides?.startTsOffsetMs,
    });
  }

  if (url.includes('/api/v3/ticker/24hr')) {
    if (url.includes('BTCUSDT')) return { priceChangePercent: '1.80', closeTime: now };
    if (url.includes('ETHUSDT')) return { lastPrice: '3420.00', priceChangePercent: '1.90', closeTime: now };
    return {
      lastPrice: '750.00',
      priceChange: '24.50',
      priceChangePercent: '3.44',
      highPrice: '755.00',
      lowPrice: '702.00',
      quoteVolume: '68000000',
      closeTime: now,
    };
  }

  if (url.includes('/fapi/v1/openInterest')) {
    return { openInterest: zeroValues ? '0' : '465000', time: now };
  }

  if (url.includes('/futures/data/openInterestHist')) {
    const out = [];
    for (let i = 0; i < 96; i++) {
      const val = zeroValues ? 0 : 440_000 + i * 260;
      out.push({
        sumOpenInterest: String(val),
        sumOpenInterestValue: String(val * 736),
        timestamp: latestClosed15mOpen - (95 - i) * 900_000,
      });
    }
    return out;
  }

  if (url.includes('/futures/data/takerlongshortRatio')) {
    return [{ buySellRatio: zeroValues ? '0' : '1.18', buyVol: '25000', sellVol: '21100', timestamp: latestClosed15mOpen }];
  }

  if (url.includes('/futures/data/topLongShortPositionRatio')) {
    return [{ longShortRatio: zeroValues ? '0' : '1.75', timestamp: latestClosed15mOpen }];
  }

  if (url.includes('/futures/data/globalLongShortAccountRatio')) {
    return [{ longShortRatio: zeroValues ? '0' : '1.24', timestamp: latestClosed15mOpen }];
  }

  if (url.includes('/fapi/v1/ticker/24hr')) {
    return { quoteVolume: zeroValues ? '0' : '710000000', closeTime: now };
  }

  if (url.includes('/fapi/v1/premiumIndex')) {
    return {
      lastFundingRate: zeroValues ? '0' : '0.000045',
      markPrice: '749.90',
      time: now,
    };
  }

  if (url.includes('/fapi/v1/klines')) {
    const rows = makeTrendCandles(20, {
      startPrice: 722,
      stepPerBar: 1.4,
      startTsOffsetMs: overrides?.startTsOffsetMs,
    });
    if (zeroValues) {
      return rows.map((r) => {
        const copy = [...r];
        copy[7] = '10000';
        copy[10] = '5000'; // Balanced 50/50 -> genuine 0 CVD
        return copy;
      });
    }
    return rows;
  }

  if (url.includes('/aggTrades')) {
    if (zeroValues) return [];
    return [
      { p: '749.80', q: '15.0', m: false, T: now },
      { p: '749.50', q: '6.0', m: true, T: now },
    ];
  }

  if (url.includes('/depth')) {
    if (zeroValues) {
      return {
        bids: [['749.00', '100']],
        asks: [['751.00', '100']],
        T: now,
        E: now,
      };
    }
    return {
      bids: [
        ['749.00', '220'],
        ['746.00', '280'],
      ],
      asks: [
        ['751.00', '120'],
        ['754.00', '140'],
      ],
      T: now,
      E: now,
    };
  }

  return {};
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function urlOf(input: string | URL | Request): string {
  return typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
}

function installMockFetch(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>
): { telegramBodies: Array<Record<string, unknown>> } {
  const telegramBodies: Array<Record<string, unknown>> = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = urlOf(input);
    if (url.includes('api.telegram.org')) {
      const parsed = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      telegramBodies.push(parsed);
      return jsonResponse({ ok: true, result: { message_id: telegramBodies.length } });
    }
    return handler(url, init);
  }) as typeof fetch;
  return { telegramBodies };
}

beforeEach(() => {
  resetLifecycleStateForTest();
  Date.now = originalDateNow;
  process.env.TELEGRAM_BOT_TOKEN = 'test-bot-token';
  process.env.TELEGRAM_CHAT_ID = 'test-chat-id';
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  Date.now = originalDateNow;
  if (originalTgToken === undefined) delete process.env.TELEGRAM_BOT_TOKEN;
  else process.env.TELEGRAM_BOT_TOKEN = originalTgToken;
  if (originalTgChat === undefined) delete process.env.TELEGRAM_CHAT_ID;
  else process.env.TELEGRAM_CHAT_ID = originalTgChat;
  await shutdown('TEST_CLEANUP', { timeoutMs: 250 });
  resetLifecycleStateForTest();
});

test('1. All Futures feeds unavailable blocks futuresMarketReady & futuresActionableAllowed while Spot remains eligible', async () => {
  installMockFetch((url) => {
    if (url.includes('fapi.binance.com')) {
      return jsonResponse({ error: 'Futures down' }, 500);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.spotMarketReady, true);
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresMarketReady, false);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snap.dataIntegrity.actionableSignalAllowed, true);
  assert.equal(snap.dataIntegrity.openInterest.status, 'MISSING');
  assert.equal(snap.dataIntegrity.futuresCvd.status, 'MISSING');
  assert.equal(snap.dataIntegrity.fundingAndMark.status, 'MISSING');
  assert.equal(snap.dataIntegrity.futuresDepth.status, 'MISSING');
  assert.equal(snap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
  assert.notEqual(snap.zecRadar.spotPlan.opportunityState, 'BLOCKED');
  assert.ok(snap.ticker.lastPrice > 0, 'Spot monitoring ticker must still populate');
  assert.equal(snap.zecRadar.crossMarket.scenarios.length, 6);
});

test('2. Missing Open Interest sets openInterest MISSING, blocks Futures plan & futuresActionableAllowed, and grants zero OI credit', async () => {
  installMockFetch((url) => {
    if (url.includes('/fapi/v1/openInterest') || url.includes('/futures/data/openInterestHist')) {
      return jsonResponse({ error: 'OI unavailable' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.openInterest.status, 'MISSING');
  assert.equal(snap.dataIntegrity.openInterest.observed, false);
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresMarketReady, false);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
  assert.equal(snap.behaviorIntelligence.fourPillars.positioning.state, 'BALANCED');
});

test('3. Missing Futures CVD blocks Futures plan and futuresActionableAllowed', async () => {
  installMockFetch((url) => {
    if (url.includes('/fapi/v1/klines')) {
      return jsonResponse({ error: 'Futures klines unavailable' }, 502);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.futuresCvd.status, 'MISSING');
  assert.equal(snap.dataIntegrity.futuresCvd.observed, false);
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresMarketReady, false);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
});

test('4. Missing Funding & Mark Price blocks Futures plan and futuresActionableAllowed', async () => {
  installMockFetch((url) => {
    if (url.includes('/fapi/v1/premiumIndex')) {
      return jsonResponse({ error: 'Premium index unavailable' }, 500);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.fundingAndMark.status, 'MISSING');
  assert.equal(snap.dataIntegrity.fundingAndMark.observed, false);
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresMarketReady, false);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
});

test('5. Missing Futures Depth blocks Futures plan and futuresActionableAllowed', async () => {
  installMockFetch((url) => {
    if (url.includes('fapi.binance.com/fapi/v1/depth')) {
      return jsonResponse({ error: 'Depth unavailable' }, 500);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.futuresDepth.status, 'MISSING');
  assert.equal(snap.dataIntegrity.futuresDepth.observed, false);
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresMarketReady, false);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
});

test('6. Partial Futures success keeps healthy feed values & AVAILABLE status while blocking Futures execution', async () => {
  installMockFetch((url) => {
    if (url.includes('/fapi/v1/openInterest') || url.includes('/fapi/v1/klines')) {
      return jsonResponse({ error: 'Down' }, 500);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.fundingAndMark.status, 'AVAILABLE');
  assert.equal(snap.dataIntegrity.futuresDepth.status, 'AVAILABLE');
  assert.equal(snap.dataIntegrity.openInterest.status, 'MISSING');
  assert.equal(snap.dataIntegrity.futuresCvd.status, 'MISSING');
  assert.equal(snap.zecRadar.futuresIntelligence.markPrice, 749.9);
  assert.equal(snap.zecRadar.futuresIntelligence.fundingRatePct, 0.0045);
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
});

test('7. Stale Futures cache triggers STALE status when age exceeds maxCacheStaleMs and refresh fails', async () => {
  setCacheStaleThresholdForTest(5_000);
  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));

  const healthySnap = await buildFullSnapshot();
  assert.equal(healthySnap.dataIntegrity.actionableSignalAllowed, true);

  const seedNow = originalDateNow();
  Date.now = () => seedNow + 25_000;

  installMockFetch((url) => {
    if (url.includes('fapi.binance.com')) {
      return jsonResponse({ error: 'Timeout simulation' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const staleSnap = await buildFullSnapshot();
  assert.equal(staleSnap.dataIntegrity.openInterest.status, 'STALE');
  assert.equal(staleSnap.dataIntegrity.openInterest.isStale, true);
  assert.equal(staleSnap.dataIntegrity.futuresMarketReady, false);
  assert.equal(staleSnap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(staleSnap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(staleSnap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
  assert.equal(staleSnap.dataIntegrity.overallStatus, 'STALE');
});

test('8. Cold-start Futures failure does not write zeroed placeholder into cachedFlowContext', async () => {
  installMockFetch(() => jsonResponse({ error: 'Cold start failure' }, 500));

  const flow = await fetchFuturesAndFlowSnapshot(750);
  assert.equal(flow.health.openInterest.status, 'MISSING');
  assert.equal(flow.health.openInterest.observed, false);
  assert.equal(flow.health.futuresCvd.observed, false);
  assert.equal(flow.health.fundingAndMark.observed, false);
  assert.equal(flow.health.futuresDepth.observed, false);
  assert.equal(getLifecycleStateForTest().cachedFlowContext, null);
});

test('9. Missing BTC context on cold start leaves cachedBtcContext null, spotMarketReady false, and hardFilter blocked', async () => {
  installMockFetch((url) => {
    if (url.includes('symbol=BTCUSDT')) {
      return jsonResponse({ error: 'BTC down' }, 500);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.marketIntelligence.btcHealth?.status, 'MISSING');
  assert.equal(snap.dataIntegrity.btcContext.status, 'MISSING');
  assert.equal(snap.dataIntegrity.spotMarketReady, false);
  assert.equal(snap.dataIntegrity.actionableSignalAllowed, false);
  assert.equal(snap.hardFilter.passed, false);
  assert.equal(getLifecycleStateForTest().cachedBtcContext, null);
});

test('10. Stale BTC cache marks btcContext STALE, sets spotMarketReady false, and blocks hardFilter & signals', async () => {
  setCacheStaleThresholdForTest(5_000);
  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  await buildFullSnapshot();

  const seedNow = originalDateNow();
  Date.now = () => seedNow + 25_000;

  installMockFetch((url) => {
    if (url.includes('symbol=BTCUSDT')) {
      return jsonResponse({ error: 'BTC unreachable' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.btcContext.status, 'STALE');
  assert.equal(snap.dataIntegrity.btcContext.isStale, true);
  assert.equal(snap.dataIntegrity.spotMarketReady, false);
  assert.equal(snap.dataIntegrity.actionableSignalAllowed, false);
  assert.equal(snap.hardFilter.passed, false);
  assert.equal(snap.zecRadar.spotPlan.opportunityState, 'BLOCKED');
  assert.equal(snap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
});

test('11. Corrupt ZEC OHLCV (NaN / close <= 0 / non-monotonic) and empty ticker payloads are rejected', async () => {
  // 11a. NaN / close <= 0 OHLCV
  installMockFetch(() =>
    jsonResponse([
      [1_765_000_000_000, '700', '710', '695', '0', '100'],
      [1_765_000_900_000, '700', '710', '695', 'NaN', '100'],
      [1_765_001_800_000, '700', '710', '695', '705', '100'],
    ])
  );
  await assert.rejects(fetchBinanceKlines('15m', 250, 'ZECUSDT'));

  // 11b. Non-monotonic timestamps
  installMockFetch(() =>
    jsonResponse([
      [1_765_001_800_000, '700', '710', '695', '705', '100'],
      [1_765_000_900_000, '700', '710', '695', '706', '100'],
      [1_765_002_700_000, '700', '710', '695', '707', '100'],
    ])
  );
  await assert.rejects(fetchBinanceKlines('15m', 250, 'ZECUSDT'));

  // 11c. Malformed HTTP 200 ticker with empty fallbackCandles rejects cleanly
  installMockFetch(() => jsonResponse({}));
  await assert.rejects(fetchTicker24h([]), /empty candle history/i);
});

test('12. Malformed HTTP 200 payloads (Binance error object / empty object) classify as INVALID and grant zero credit', async () => {
  installMockFetch((url) => {
    if (url.includes('/fapi/v1/openInterest')) {
      return jsonResponse({ code: -1121, msg: 'Invalid symbol' }, 200);
    }
    if (url.includes('/fapi/v1/premiumIndex')) {
      return jsonResponse({}, 200);
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({ bids: [['bad', '10']], asks: [] }, 200);
    }
    if (url.includes('/fapi/v1/klines')) {
      return jsonResponse({ error: 'unexpected object' }, 200);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.openInterest.status, 'INVALID');
  assert.equal(snap.dataIntegrity.fundingAndMark.status, 'INVALID');
  assert.equal(snap.dataIntegrity.futuresDepth.status, 'INVALID');
  assert.equal(snap.dataIntegrity.futuresCvd.status, 'INVALID');
  assert.equal(snap.dataIntegrity.overallStatus, 'INVALID');
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
});

test('13. Insufficient ZEC candle history (<201 candles) keeps ema200 null, ema200WarmupOk false, and observation alive', async () => {
  setRequestTimeoutForTest(500);
  installMockFetch((url) => jsonResponse(buildHealthyPayload(url, { zecCandleCount: 120 })));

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

  const res = await originalFetch(`http://127.0.0.1:${addr.port}/api/dashboard`);
  assert.equal(res.status, 200);
  const payload = (await res.json()) as {
    m15: { latestClosed: { ema200: number | null }; trendBias: string };
    hardFilter: { passed: boolean };
    dataIntegrity: { ema200WarmupOk: boolean; spotMarketReady: boolean; actionableSignalAllowed: boolean };
  };

  assert.equal(payload.m15.latestClosed.ema200, null);
  assert.equal(payload.m15.trendBias, 'NEUTRAL');
  assert.equal(payload.dataIntegrity.ema200WarmupOk, false);
  assert.equal(payload.dataIntegrity.spotMarketReady, false);
  assert.equal(payload.dataIntegrity.actionableSignalAllowed, false);
  assert.equal(payload.hardFilter.passed, false);
});

test('14 & 15. Spot Plan remains independent on valid Spot+BTC+EMA200 while Futures Plan is BLOCKED and posScore gets 0 OI/funding credit', async () => {
  // Baseline healthy snapshot
  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const healthy = await buildFullSnapshot();
  assert.equal(healthy.dataIntegrity.spotMarketReady, true);
  assert.equal(healthy.dataIntegrity.futuresMarketReady, true);
  const healthyPosScore = healthy.zecRadar.fourAxes.positioningQuality.score;

  // Reset cache and disable all Futures endpoints
  resetLifecycleStateForTest();
  installMockFetch((url) => {
    if (url.includes('fapi.binance.com')) {
      return jsonResponse({ error: 'Futures unavailable' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const spotOnly = await buildFullSnapshot();
  assert.equal(spotOnly.dataIntegrity.spotMarketReady, true);
  assert.equal(spotOnly.dataIntegrity.futuresMarketReady, false);
  assert.equal(spotOnly.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
  assert.notEqual(spotOnly.zecRadar.spotPlan.opportunityState, 'BLOCKED');
  assert.ok(
    spotOnly.zecRadar.fourAxes.positioningQuality.score < healthyPosScore,
    `Expected spot-only posScore (${spotOnly.zecRadar.fourAxes.positioningQuality.score}) < healthy posScore (${healthyPosScore}) because missing OI & funding grant zero credit`
  );
  // Also verify posScore is exactly 45 (baseline + 0 OI/CVD/funding credit when SPOT_LED is 0 due to unobserved Futures CVD)
  assert.equal(spotOnly.zecRadar.fourAxes.positioningQuality.score, 45);
});

test('16. Genuine observed zero metrics (0 funding, 0 OI, 0 CVD, symmetric 0 imbalance) are treated as AVAILABLE and observed', async () => {
  installMockFetch((url) => jsonResponse(buildHealthyPayload(url, { zeroValues: true })));

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.openInterest.status, 'AVAILABLE');
  assert.equal(snap.dataIntegrity.openInterest.observed, true);
  assert.equal(snap.dataIntegrity.fundingAndMark.status, 'AVAILABLE');
  assert.equal(snap.dataIntegrity.fundingAndMark.observed, true);
  assert.equal(snap.dataIntegrity.futuresCvd.status, 'AVAILABLE');
  assert.equal(snap.dataIntegrity.futuresCvd.observed, true);
  assert.equal(snap.dataIntegrity.futuresDepth.status, 'AVAILABLE');
  assert.equal(snap.dataIntegrity.futuresDepth.observed, true);
  assert.equal(snap.dataIntegrity.futuresMarketReady, true);
  assert.equal(snap.dataIntegrity.actionableSignalAllowed, true);
  assert.equal(snap.zecRadar.futuresIntelligence.oiZec, 0);
  assert.equal(snap.zecRadar.futuresIntelligence.fundingRatePct, 0);
  // Genuine observed 0 funding (< 0.03%) keeps +8 credit, and genuine 0 Futures CVD pairs with positive Spot CVD for SPOT_LED (+10) -> 63
  assert.equal(snap.zecRadar.fourAxes.positioningQuality.score, 63);
});

test('17. Direct computeBehaviorIntelligence suppresses regime-shift Telegram alerts and preserves lastObservedRegime when gated', async () => {
  const { telegramBodies } = installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();

  // First call with healthy gate seeds lastObservedRegime
  const raw15m = makeTrendCandles(250, { startPrice: 500, stepPerBar: 0.95 }).map((r) => ({
    timestamp: Number(r[0]),
    open: Number(r[1]),
    high: Number(r[2]),
    low: Number(r[3]),
    close: Number(r[4]),
    volume: Number(r[5]),
    quoteVolume: Number(r[7]),
    takerBuyBaseVolume: Number(r[9]),
    takerBuyQuoteVolume: Number(r[10]),
    hasTakerFlow: true,
  }));
  const flow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);
  const initialRegime = getLifecycleStateForTest().lastObservedRegime;
  assert.ok(initialRegime !== null);

  // Simulate regime change under degraded/blocked Futures dataIntegrity
  const degradedIntegrity = {
    ...snap.dataIntegrity,
    actionableSignalAllowed: false,
    spotActionableAllowed: false,
    futuresActionableAllowed: false,
    futuresMarketReady: false,
    overallStatus: 'DEGRADED' as const,
    blockedReasons: ['Open Interest missing'],
  };
  const degradedFlow = {
    ...flow,
    oiChange1hPct: -2.5,
    whaleBuyUsd: 0,
    whaleSellUsd: 90_000,
    health: {
      ...flow.health,
      openInterest: { ...flow.health.openInterest, status: 'MISSING' as const, observed: false, validationOk: false },
    },
  };

  await computeBehaviorIntelligence(
    raw15m,
    snap.m15,
    snap.h1,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.marketIntelligence,
    snap.hardFilter,
    degradedFlow,
    degradedIntegrity
  );

  assert.equal(telegramBodies.length, 0, 'Degraded regime computation must not send Telegram messages');
  assert.equal(
    getLifecycleStateForTest().lastObservedRegime,
    initialRegime,
    'Degraded regime computation must not overwrite lastObservedRegime'
  );
});

test('18 & 19. All automated paths & Gemini evaluator are strictly skipped when target gate blocks actionable signals', async () => {
  let geminiInvocations = 0;
  setGeminiEvaluatorOverrideForTest(async () => {
    geminiInvocations += 1;
    return {
      signal: 'LONG',
      score: 94,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 25, maxPoints: 25, met: true },
        { label: 'SMC', points: 22, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'High conviction mock',
      lessonApplied: 'Mock gate',
    };
  });

  // Fail BTC context so BOTH Spot and Futures gates are blocked
  const { telegramBodies } = installMockFetch((url) => {
    if (url.includes('symbol=BTCUSDT')) {
      return jsonResponse({ error: 'BTC offline' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  // 18a. runAutonomousCycle
  await runAutonomousCycle();
  assert.equal(geminiInvocations, 0, 'Gemini must not be called when Spot+Futures gate blocks');
  assert.equal(telegramBodies.length, 0, 'Telegram must not be called during gated autonomous cycle');

  // 18b. Direct evaluateNewClosedCandleAutonomously
  const snap = await buildFullSnapshot();
  const evalRes = await evaluateNewClosedCandleAutonomously(
    snap.m15,
    snap.h1,
    snap.h4,
    snap.d1,
    snap.hardFilter,
    snap.marketIntelligence,
    snap.behaviorIntelligence,
    true,
    undefined,
    snap.dataIntegrity
  );
  assert.equal(evalRes.confirmed, false);
  assert.equal(evalRes.alert, null);
  assert.equal(geminiInvocations, 0, 'Gemini must not be invoked on gated evaluateNewClosedCandleAutonomously');
  assert.equal(telegramBodies.length, 0);

  // 18c. POST /api/bot/scan-now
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

  const scanRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/bot/scan-now`, { method: 'POST' });
  assert.equal(scanRes.status, 200);
  const scanJson = (await scanRes.json()) as {
    confirmed: boolean;
    dataIntegrity: { actionableSignalAllowed: boolean; spotActionableAllowed: boolean; futuresActionableAllowed: boolean };
  };
  assert.equal(scanJson.confirmed, false);
  assert.equal(scanJson.dataIntegrity.spotActionableAllowed, false);
  assert.equal(scanJson.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(scanJson.dataIntegrity.actionableSignalAllowed, false);
  assert.equal(geminiInvocations, 0);
  assert.equal(telegramBodies.length, 0);

  // 18d. NaN / 0 livePrice guard in evaluateActiveTradeLivePrice
  await evaluateActiveTradeLivePrice(NaN);
  await evaluateActiveTradeLivePrice(0);
  assert.equal(telegramBodies.length, 0);
});

test('19b. Final pre-Telegram gate blocks dispatch even if dataIntegrity turns non-actionable before Telegram send', async () => {
  const { telegramBodies } = installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();

  // Force healthy initial report then degrade object reference inside Gemini override before return
  const mutableIntegrity = { ...snap.dataIntegrity };
  setGeminiEvaluatorOverrideForTest(async () => {
    mutableIntegrity.actionableSignalAllowed = false;
    mutableIntegrity.blockedReasons.push('Mid-flight degradation');
    return {
      signal: 'LONG',
      score: 94,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 25, maxPoints: 25, met: true },
        { label: 'SMC', points: 22, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'High conviction mock',
      lessonApplied: 'Mock gate',
    };
  });

  const hardPass = { ...snap.hardFilter, passed: true, blockedReason: null };
  const result = await evaluateNewClosedCandleAutonomously(
    snap.m15,
    snap.h1,
    snap.h4,
    snap.d1,
    hardPass,
    snap.marketIntelligence,
    snap.behaviorIntelligence,
    true,
    undefined,
    mutableIntegrity
  );

  assert.equal(result.confirmed, false);
  assert.equal(result.alert, null);
  assert.equal(telegramBodies.length, 0, 'Final pre-Telegram gate must prevent dispatch');
});

test('20. Alternative ingress routes (/api/alerts, /api/webhook/bot) reject with 422 when gated, preserve TRADE_UPDATE, and pass when healthy', async () => {
  const { telegramBodies } = installMockFetch((url) => {
    if (url.includes('/fapi/v1/openInterest')) {
      return jsonResponse({ error: 'OI down' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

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

  const signalBody = {
    signal: 'LONG',
    entry: 736,
    stopLoss: 720,
    tp1: 760,
    tp2: 784,
    tp3: 820,
    score: 92,
    forwardToTelegram: true,
    candleTimestamp: 1_765_225_000_000,
  };

  // Both routes blocked with HTTP 422 and zero side effects when gated
  const alertsBlocked = await originalFetch(`http://127.0.0.1:${addr.port}/api/alerts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(signalBody),
  });
  assert.equal(alertsBlocked.status, 422);
  const alertsBlockedJson = (await alertsBlocked.json()) as {
    blocked: boolean;
    dataIntegrity: {
      actionableSignalAllowed: boolean;
      spotActionableAllowed: boolean;
      futuresActionableAllowed: boolean;
    };
  };
  assert.equal(alertsBlockedJson.blocked, true);
  assert.equal(alertsBlockedJson.dataIntegrity.spotActionableAllowed, true);
  assert.equal(alertsBlockedJson.dataIntegrity.futuresActionableAllowed, false);

  const webhookBlocked = await originalFetch(`http://127.0.0.1:${addr.port}/api/webhook/bot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(signalBody),
  });
  assert.equal(webhookBlocked.status, 422);
  assert.equal(telegramBodies.length, 0);

  const tradesBefore = await originalFetch(`http://127.0.0.1:${addr.port}/api/trades`).then((r) => r.json()) as {
    activeTrade: unknown;
  };
  assert.equal(tradesBefore.activeTrade, null, 'Blocked webhook must not mutate activeTrade');

  // Cleanly stop gated server, reset state, and restart server with healthy full feed
  await shutdown('SWITCH_TO_HEALTHY', { timeoutMs: 250 });
  resetLifecycleStateForTest();
  const healthyTg = installMockFetch((url) => jsonResponse(buildHealthyPayload(url))).telegramBodies;
  const healthyServer = await startServer({
    port: 0,
    skipVite: true,
    skipInitialCycle: true,
    registerSignals: false,
    scanIntervalMs: 60_000,
  });
  assert.ok(healthyServer);
  const healthyAddr = healthyServer.address();
  assert.ok(healthyAddr && typeof healthyAddr === 'object');

  const accepted = await originalFetch(`http://127.0.0.1:${healthyAddr.port}/api/alerts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(signalBody),
  });
  assert.equal(accepted.status, 201);
  assert.equal(healthyTg.length, 1);

  const tradeUpdateRes = await originalFetch(`http://127.0.0.1:${healthyAddr.port}/api/webhook/bot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'TRADE_UPDATE', status: 'TP1_HIT' }),
  });
  assert.equal(tradeUpdateRes.status, 200);
  const tradeUpdateJson = (await tradeUpdateRes.json()) as { ok: boolean; activeTrade: { status: string } };
  assert.equal(tradeUpdateJson.ok, true);
  assert.equal(tradeUpdateJson.activeTrade.status, 'TP1_HIT');

  assert.ok(getLastDataIntegrityReportForTest()?.actionableSignalAllowed);
});

test('21. Spot eligibility & autonomous dispatch succeed while Futures feeds are down and Futures plan remains BLOCKED', async () => {
  const receivedPayloads: Array<Record<string, unknown>> = [];
  setGeminiEvaluatorOverrideForTest(async (payload) => {
    receivedPayloads.push(payload as Record<string, unknown>);
    return {
      signal: 'LONG',
      score: 92,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Spot Flow', points: 22, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Bullish Spot continuation with BTC aligned',
      lessonApplied: 'Spot LONG decoupled from missing Futures',
    };
  });

  const { telegramBodies } = installMockFetch((url) => {
    if (url.includes('fapi.binance.com')) {
      return jsonResponse({ error: 'Futures unavailable' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.22 }));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
  assert.equal(snap.zecRadar.spotPlan.opportunityState, 'CONFIRMED');
  assert.equal(snap.zecRadar.opportunityState, 'CONFIRMED');
  assert.equal(snap.zecRadar.fourAxes.executionEligibility.eligible, true);
  assert.equal(snap.behaviorIntelligence.fourPillars.executionEligibility.state, 'ELIGIBLE');

  // Target FUTURES explicitly while Futures is down -> Gemini skipped & Futures blocked
  const futuresBlocked = await evaluateNewClosedCandleAutonomously(
    snap.m15,
    snap.h1,
    snap.h4,
    snap.d1,
    snap.hardFilter,
    snap.marketIntelligence,
    snap.behaviorIntelligence,
    false,
    undefined,
    snap.dataIntegrity,
    { zecRadar: snap.zecRadar, targetMarket: 'FUTURES' }
  );
  assert.equal(futuresBlocked.confirmed, false);
  assert.equal(receivedPayloads.length, 0);
  assert.equal(telegramBodies.length, 0);

  // Autonomous cycle selects SPOT and dispatches Telegram
  await runAutonomousCycle();
  assert.equal(receivedPayloads.length, 1);
  assert.equal(receivedPayloads[0].allowedMarket, 'SPOT');
  assert.equal(receivedPayloads[0].spotMarketReady, true);
  assert.equal(receivedPayloads[0].futuresMarketReady, false);
  assert.equal(telegramBodies.length, 1);
  assert.ok(String(telegramBodies[0].text).includes('SPOT'));
});

test('22. SPOT gate rejects SHORT signal from Gemini even when Spot+BTC are healthy and Futures is down', async () => {
  setGeminiEvaluatorOverrideForTest(async () => ({
    signal: 'SHORT',
    score: 94,
    entry: 736,
    stopLoss: 752,
    tp1: 712,
    tp2: 690,
    tp3: 660,
    checklist: [
      { label: 'Trend', points: 25, maxPoints: 25, met: true },
      { label: 'Flow', points: 23, maxPoints: 25, met: true },
      { label: 'SMC', points: 23, maxPoints: 25, met: true },
      { label: 'Momentum', points: 23, maxPoints: 25, met: true },
    ],
    reason: 'Should not execute SHORT on Spot',
    lessonApplied: 'Spot LONG only',
  }));

  const { telegramBodies } = installMockFetch((url) => {
    if (url.includes('fapi.binance.com')) {
      return jsonResponse({ error: 'Futures down' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  await runAutonomousCycle();
  assert.equal(telegramBodies.length, 0, 'SHORT must never dispatch when only SPOT gate is ready');
});

test('23. Post-Gemini clock-driven staleness blocks Telegram dispatch for BOTH Spot-only and Futures', async () => {
  setCacheStaleThresholdForTest(5_000);
  let clockOffsetMs = 0;
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow + clockOffsetMs;

  const { telegramBodies } = installMockFetch((url) => {
    if (url.includes('fapi.binance.com')) {
      return jsonResponse({ error: 'Futures down' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const spotSnap = await buildFullSnapshot();
  assert.equal(spotSnap.dataIntegrity.spotActionableAllowed, true);

  setGeminiEvaluatorOverrideForTest(async () => {
    // Advance clock beyond maxCacheStaleMs while Gemini evaluation is in flight
    clockOffsetMs = 20_000;
    return {
      signal: 'LONG',
      score: 94,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 24, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Delayed Gemini response',
      lessonApplied: 'Post-Gemini staleness check',
    };
  });

  const spotResult = await evaluateNewClosedCandleAutonomously(
    spotSnap.m15,
    spotSnap.h1,
    spotSnap.h4,
    spotSnap.d1,
    { ...spotSnap.hardFilter, passed: true, blockedReason: null },
    spotSnap.marketIntelligence,
    spotSnap.behaviorIntelligence,
    false,
    undefined,
    spotSnap.dataIntegrity,
    { zecRadar: spotSnap.zecRadar, targetMarket: 'SPOT' }
  );
  assert.equal(spotResult.confirmed, false);
  assert.equal(telegramBodies.length, 0, 'Stale cache after Gemini await must block Spot Telegram');

  // Repeat for healthy Futures cache going stale during Gemini await
  resetLifecycleStateForTest();
  setCacheStaleThresholdForTest(5_000);
  clockOffsetMs = 0;
  const futTg = installMockFetch((url) => jsonResponse(buildHealthyPayload(url))).telegramBodies;
  const futSnap = await buildFullSnapshot();
  setGeminiEvaluatorOverrideForTest(async () => {
    clockOffsetMs = 20_000;
    return {
      signal: 'LONG',
      score: 94,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 24, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Delayed Gemini response',
      lessonApplied: 'Post-Gemini staleness check',
    };
  });
  const futResult = await evaluateNewClosedCandleAutonomously(
    futSnap.m15,
    futSnap.h1,
    futSnap.h4,
    futSnap.d1,
    { ...futSnap.hardFilter, passed: true, blockedReason: null },
    futSnap.marketIntelligence,
    futSnap.behaviorIntelligence,
    false,
    undefined,
    futSnap.dataIntegrity,
    { zecRadar: futSnap.zecRadar, targetMarket: 'FUTURES' }
  );
  assert.equal(futResult.confirmed, false);
  assert.equal(futTg.length, 0, 'Stale cache after Gemini await must block Futures Telegram');
});

test('24. Temporary data outage does not poison lastScannedCandleTs; recovery evaluates same candle and duplicate alerts remain blocked', async () => {
  let btcHealthy = false;
  let geminiCalls = 0;
  setGeminiEvaluatorOverrideForTest(async () => {
    geminiCalls += 1;
    return {
      signal: 'LONG',
      score: 93,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 23, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Recovery confirmation',
      lessonApplied: 'Outage did not consume candle',
    };
  });

  const { telegramBodies } = installMockFetch((url) => {
    if (!btcHealthy && url.includes('symbol=BTCUSDT')) {
      return jsonResponse({ error: 'Temporary BTC outage' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.22 }));
  });

  // Cycle 1: Temporary outage -> blocked, lastScannedCandleTs remains null
  await runAutonomousCycle();
  assert.equal(geminiCalls, 0);
  assert.equal(telegramBodies.length, 0);
  assert.equal(getLifecycleStateForTest().lastScannedCandleTs, null);

  // Cycle 2: Data recovers for the exact same closed 15m candle -> evaluates & alerts once
  btcHealthy = true;
  await runAutonomousCycle();
  assert.equal(geminiCalls, 1);
  assert.equal(telegramBodies.length, 1);
  const candleTs = getLifecycleStateForTest().lastScannedCandleTs;
  assert.ok(candleTs !== null);

  // Cycle 3 & force scan-now for the exact same candle -> no duplicate Telegram
  await runAutonomousCycle();
  assert.equal(telegramBodies.length, 1);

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

  const scanAgain = await originalFetch(`http://127.0.0.1:${addr.port}/api/bot/scan-now`, {
    method: 'POST',
  });
  assert.equal(scanAgain.status, 200);
  assert.equal(telegramBodies.length, 1, 'lastTelegramAlertedCandleTs must still prevent duplicate Telegram alerts');
});

test('25. Webhook ingress routes enforce market-specific rules (SPOT LONG allowed without Futures, SPOT SHORT rejected 422, omitted market defaults to FUTURES)', async () => {
  let btcDown = false;
  const { telegramBodies } = installMockFetch((url) => {
    if (btcDown && url.includes('symbol=BTCUSDT')) {
      return jsonResponse({ error: 'BTC down' }, 503);
    }
    if (url.includes('/fapi/v1/openInterest')) {
      return jsonResponse({ error: 'OI down' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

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

  // 25a. Explicit SPOT LONG succeeds with HTTP 201 even while Futures OI is down
  const spotLongRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/alerts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      signal: 'LONG',
      market: 'SPOT',
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 784,
      tp3: 820,
      score: 91,
      forwardToTelegram: true,
      candleTimestamp: 1_765_225_100_000,
    }),
  });
  assert.equal(spotLongRes.status, 201);
  const spotLongJson = (await spotLongRes.json()) as { alert: { market: string }; activeTrade: { market: string } };
  assert.equal(spotLongJson.alert.market, 'SPOT');
  assert.equal(spotLongJson.activeTrade.market, 'SPOT');
  assert.equal(telegramBodies.length, 1);

  // 25b. SPOT + SHORT must always reject with HTTP 422
  const spotShortRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/webhook/bot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      signal: 'SHORT',
      market: 'SPOT',
      entry: 736,
      stopLoss: 752,
      tp1: 712,
      tp2: 690,
      tp3: 660,
      forwardToTelegram: true,
      candleTimestamp: 1_765_225_200_000,
    }),
  });
  assert.equal(spotShortRes.status, 422);
  assert.equal(telegramBodies.length, 1);

  // 25c. Explicit FUTURES or omitted market remains blocked 422 while OI is down
  const futRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/webhook/bot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      signal: 'LONG',
      market: 'FUTURES',
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 784,
      tp3: 820,
      forwardToTelegram: true,
      candleTimestamp: 1_765_225_300_000,
    }),
  });
  assert.equal(futRes.status, 422);
  assert.equal(telegramBodies.length, 1);

  // 25d. SPOT + LONG rejected 422 when BTC context cache expires and BTC fetch fails
  const baseNow = originalDateNow();
  Date.now = () => baseNow + 60_000;
  btcDown = true;
  const spotBtcBlocked = await originalFetch(`http://127.0.0.1:${addr.port}/api/alerts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      signal: 'LONG',
      market: 'SPOT',
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 784,
      tp3: 820,
      forwardToTelegram: true,
      candleTimestamp: 1_765_225_400_000,
    }),
  });
  assert.equal(spotBtcBlocked.status, 422);
  assert.equal(telegramBodies.length, 1);
});

test('26. Immutable candidate market prevents SPOT->FUTURES promotion by Gemini even when Futures data is healthy', async () => {
  setGeminiEvaluatorOverrideForTest(async () => ({
    signal: 'LONG',
    market: 'FUTURES',
    score: 94,
    entry: 736,
    stopLoss: 720,
    tp1: 760,
    tp2: 785,
    tp3: 820,
    checklist: [
      { label: 'Trend', points: 25, maxPoints: 25, met: true },
      { label: 'Spot Flow', points: 24, maxPoints: 25, met: true },
      { label: 'SMC', points: 23, maxPoints: 25, met: true },
      { label: 'Momentum', points: 22, maxPoints: 25, met: true },
    ],
    reason: 'Attempted unauthorized market promotion',
    lessonApplied: 'SPOT candidate must stay immutable',
  }));

  const { telegramBodies } = installMockFetch((url) =>
    jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.22 }))
  );

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, true);

  const result = await evaluateNewClosedCandleAutonomously(
    snap.m15,
    snap.h1,
    snap.h4,
    snap.d1,
    { ...snap.hardFilter, passed: true, blockedReason: null },
    snap.marketIntelligence,
    snap.behaviorIntelligence,
    false,
    undefined,
    snap.dataIntegrity,
    { zecRadar: snap.zecRadar, targetMarket: 'SPOT' }
  );

  assert.equal(result.confirmed, false);
  assert.equal(result.alert, null);
  assert.match(result.note, /unauthorized market change/i);
  assert.equal(telegramBodies.length, 0, 'Unauthorized SPOT->FUTURES promotion must not send Telegram');
  assert.equal(getLifecycleStateForTest().lastTelegramAlertedCandleTs, null);
});

test('27. Strict webhook market validation accepts missing/null (default FUTURES), rejects empty/whitespace/invalid values with 400 and zero side effects', async () => {
  let oiDown = true;
  const { telegramBodies } = installMockFetch((url) => {
    if (oiDown && url.includes('/fapi/v1/openInterest')) {
      return jsonResponse({ error: 'OI down' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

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

  const baseSignal = {
    signal: 'LONG',
    entry: 736,
    stopLoss: 720,
    tp1: 760,
    tp2: 784,
    tp3: 820,
    score: 91,
    forwardToTelegram: true,
  };

  // Invalid empty, whitespace, and non-valid market values on BOTH endpoints -> 400 and zero side effects
  const invalidMarkets: Array<unknown> = ['', '   ', 'MARGIN', 123, ['SPOT'], { name: 'SPOT' }];
  for (let i = 0; i < invalidMarkets.length; i++) {
    const endpoint = i % 2 === 0 ? '/api/alerts' : '/api/webhook/bot';
    const res: Response = await originalFetch(`http://127.0.0.1:${addr.port}${endpoint}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        ...baseSignal,
        market: invalidMarkets[i],
        candleTimestamp: 1_765_226_000_000 + i * 1000,
      }),
    });
    assert.equal(res.status, 400, `Expected HTTP 400 for market=${JSON.stringify(invalidMarkets[i])} on ${endpoint}`);
  }
  assert.equal(telegramBodies.length, 0, 'Invalid market requests must not dispatch Telegram');

  // Missing and null market default safely to FUTURES -> blocked 422 while OI is down
  for (const [idx, marketField] of [
    ['omitted', undefined],
    ['null', null],
  ] as const) {
    const payload: Record<string, unknown> = {
      ...baseSignal,
      candleTimestamp: idx === 'omitted' ? 1_765_226_100_000 : 1_765_226_200_000,
    };
    if (marketField === null) payload.market = null;
    const res: Response = await originalFetch(`http://127.0.0.1:${addr.port}/api/webhook/bot`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    assert.equal(res.status, 422);
    const json = (await res.json()) as { blocked: boolean; market: string };
    assert.equal(json.blocked, true);
    assert.equal(json.market, 'FUTURES');
  }
  assert.equal(telegramBodies.length, 0);

  const tradesDuringInvalid = (await originalFetch(`http://127.0.0.1:${addr.port}/api/trades`).then((r) =>
    r.json()
  )) as { activeTrade: unknown };
  assert.equal(tradesDuringInvalid.activeTrade, null, 'Rejected requests must not mutate activeTrade');

  // When Futures recovers, missing and null market accept with 201 and persist market='FUTURES'
  oiDown = false;
  const missingHealthy = await originalFetch(`http://127.0.0.1:${addr.port}/api/alerts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...baseSignal, candleTimestamp: 1_765_226_300_000 }),
  });
  assert.equal(missingHealthy.status, 201);
  const missingJson = (await missingHealthy.json()) as { alert: { market: string }; activeTrade: { market: string } };
  assert.equal(missingJson.alert.market, 'FUTURES');
  assert.equal(missingJson.activeTrade.market, 'FUTURES');

  const nullHealthy = await originalFetch(`http://127.0.0.1:${addr.port}/api/webhook/bot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...baseSignal, market: null, candleTimestamp: 1_765_226_400_000 }),
  });
  assert.equal(nullHealthy.status, 201);
  const nullJson = (await nullHealthy.json()) as { alert: { market: string }; activeTrade: { market: string } };
  assert.equal(nullJson.alert.market, 'FUTURES');
  assert.equal(nullJson.activeTrade.market, 'FUTURES');
  assert.equal(telegramBodies.length, 2);
});

test('28. Post-Gemini staleness allows bounded same-candle recovery without infinite Gemini loops or duplicate Telegram alerts', async () => {
  setCacheStaleThresholdForTest(5_000);
  let clockOffsetMs = 0;
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow + clockOffsetMs;

  let geminiCalls = 0;
  let expireDuringGemini = true;

  setGeminiEvaluatorOverrideForTest(async () => {
    geminiCalls += 1;
    if (expireDuringGemini) {
      clockOffsetMs += 20_000;
    }
    return {
      signal: 'LONG',
      score: 93,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 23, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Post-Gemini staleness recovery test',
      lessonApplied: 'Bounded single-retry recovery',
    };
  });

  const { telegramBodies } = installMockFetch((url) =>
    jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.22 }))
  );

  // Cycle 1: Entry gate passes, data expires during Gemini await -> post-Gemini blocks, releases candle for 1 bounded retry
  await runAutonomousCycle();
  assert.equal(geminiCalls, 1);
  assert.equal(telegramBodies.length, 0);
  assert.equal(getLifecycleStateForTest().lastScannedCandleTs, null);
  assert.equal(getLifecycleStateForTest().postGeminiStaleRetryState?.retriesUsed, 1);

  // Cycle 2: Data recovers cleanly on the SAME candle -> evaluates once, sends Telegram once
  expireDuringGemini = false;
  await runAutonomousCycle();
  assert.equal(geminiCalls, 2);
  assert.equal(telegramBodies.length, 1);
  const alertedTs = getLifecycleStateForTest().lastTelegramAlertedCandleTs;
  assert.ok(alertedTs !== null);

  // Cycle 3 & forced scan-now: already-alerted candle cannot re-run Gemini or duplicate Telegram
  await runAutonomousCycle();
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
  const forcedRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/bot/scan-now`, { method: 'POST' });
  assert.equal(forcedRes.status, 200);
  assert.equal(geminiCalls, 2, 'Already-alerted candle must not re-invoke Gemini');
  assert.equal(telegramBodies.length, 1, 'Successful notification must not duplicate');

  // Verify bounded retry cap: persistent post-Gemini staleness stops after 1 automatic retry (no infinite loop)
  await shutdown('RESET_FOR_RETRY_CAP', { timeoutMs: 250 });
  resetLifecycleStateForTest();
  setCacheStaleThresholdForTest(5_000);
  clockOffsetMs = 0;
  let capGeminiCalls = 0;
  setGeminiEvaluatorOverrideForTest(async () => {
    capGeminiCalls += 1;
    clockOffsetMs += 20_000;
    return {
      signal: 'LONG',
      score: 93,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 23, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Persistent post-Gemini staleness',
      lessonApplied: 'Retry cap',
    };
  });
  const capTg = installMockFetch((url) =>
    jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.22 }))
  ).telegramBodies;

  await runAutonomousCycle(); // initial attempt (retry 1 granted)
  await runAutonomousCycle(); // bounded retry #1 (cap reached, locks lastScannedCandleTs)
  await runAutonomousCycle(); // must skip without calling Gemini again
  await runAutonomousCycle(); // must skip without calling Gemini again
  assert.equal(capGeminiCalls, 2, 'Bounded retry policy must cap at initial + 1 retry per candle');
  assert.equal(capTg.length, 0);
  assert.ok(getLifecycleStateForTest().lastScannedCandleTs !== null);
});

test('29. POST /api/bot/scan-now respects exhausted retry budget for T1, resets for new candle T2, and prevents duplicate alerts', async () => {
  setCacheStaleThresholdForTest(5_000);
  let clockOffsetMs = 0;
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow + clockOffsetMs;

  let expireDuringGemini = true;
  let geminiCalls = 0;

  setGeminiEvaluatorOverrideForTest(async () => {
    geminiCalls += 1;
    if (expireDuringGemini) {
      clockOffsetMs += 20_000;
    }
    return {
      signal: 'LONG',
      score: 93,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 23, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Forced scan retry bound test',
      lessonApplied: 'Enforce exhausted retry cap across forceReEvaluate',
    };
  });

  const { telegramBodies } = installMockFetch((url) =>
    jsonResponse(
      buildHealthyPayload(url, {
        zecStartPrice: 695,
        zecStepPerBar: 0.22,
      })
    )
  );

  // A. Exhaust T1 retry budget via two post-Gemini staleness failures
  await runAutonomousCycle();
  await runAutonomousCycle();
  assert.equal(geminiCalls, 2);
  assert.equal(telegramBodies.length, 0);
  const t1Ts = getLifecycleStateForTest().lastScannedCandleTs;
  assert.ok(t1Ts !== null);
  assert.deepEqual(getLifecycleStateForTest().postGeminiStaleRetryState, {
    candleTs: t1Ts,
    retriesUsed: 1,
    exhausted: true,
  });

  // B. Even when feeds no longer expire during Gemini, repeated POST /api/bot/scan-now for T1 must stay blocked
  expireDuringGemini = false;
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

  for (let i = 0; i < 3; i++) {
    const forcedRes: Response = await originalFetch(`http://127.0.0.1:${addr.port}/api/bot/scan-now`, {
      method: 'POST',
    });
    assert.equal(forcedRes.status, 200);
    const forcedJson = (await forcedRes.json()) as { confirmed: boolean; note: string };
    assert.equal(forcedJson.confirmed, false);
    assert.match(forcedJson.note, /retry budget exhausted/i);
  }
  assert.equal(geminiCalls, 2, 'Exhausted T1 retry budget must prevent Gemini invocation on POST /api/bot/scan-now');
  assert.equal(telegramBodies.length, 0, 'Exhausted T1 must never dispatch Telegram on POST /api/bot/scan-now');
  const tradesAfterExhausted = (await originalFetch(`http://127.0.0.1:${addr.port}/api/trades`).then((r) =>
    r.json()
  )) as { activeTrade: unknown };
  assert.equal(tradesAfterExhausted.activeTrade, null, 'Exhausted T1 forced scans must not create activeTrade');
  assert.deepEqual(getLifecycleStateForTest().postGeminiStaleRetryState, {
    candleTs: t1Ts,
    retriesUsed: 1,
    exhausted: true,
  });

  // D. A genuinely new closed candle T2 gets an independent retry budget
  clockOffsetMs += 900_000; // advance 15m candle close & expire T1 cache so T2 performs fresh fetch
  expireDuringGemini = true;
  await runAutonomousCycle(); // T2 initial attempt hits post-Gemini staleness -> granted 1 retry
  assert.equal(geminiCalls, 3);
  assert.equal(telegramBodies.length, 0);
  const t2RetryState = getLifecycleStateForTest().postGeminiStaleRetryState;
  assert.ok(t2RetryState && t2RetryState.candleTs !== t1Ts);
  assert.equal(t2RetryState.retriesUsed, 1);
  assert.equal(t2RetryState.exhausted, false);

  // T2 recovers on its permitted retry and alerts once
  expireDuringGemini = false;
  await runAutonomousCycle();
  assert.equal(geminiCalls, 4);
  assert.equal(telegramBodies.length, 1);
  const t2AlertTs = getLifecycleStateForTest().lastTelegramAlertedCandleTs;
  assert.equal(t2AlertTs, t2RetryState.candleTs);
  assert.equal(getLifecycleStateForTest().postGeminiStaleRetryState, null);

  // E. Successful Telegram alert on T2 remains protected against duplicate manual scans
  const dupForcedRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/bot/scan-now`, {
    method: 'POST',
  });
  assert.equal(dupForcedRes.status, 200);
  const dupForcedJson = (await dupForcedRes.json()) as { confirmed: boolean };
  assert.equal(dupForcedJson.confirmed, false);
  assert.equal(geminiCalls, 4, 'Already-alerted T2 must not re-invoke Gemini on forced scan');
  assert.equal(telegramBodies.length, 1, 'Already-alerted T2 must not send duplicate Telegram');
});

test('30. POST /api/bot/scan-now still succeeds on T1 when its retry budget is not exhausted (WAIT re-scan & single-retry recovery)', async () => {
  setCacheStaleThresholdForTest(5_000);
  let clockOffsetMs = 0;
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow + clockOffsetMs;

  let mode: 'WAIT' | 'EXPIRE_ONCE' | 'CONFIRM' = 'WAIT';
  let geminiCalls = 0;

  setGeminiEvaluatorOverrideForTest(async () => {
    geminiCalls += 1;
    if (mode === 'WAIT') {
      return {
        signal: 'WAIT',
        score: 75,
        entry: 736,
        stopLoss: 720,
        tp1: 760,
        tp2: 785,
        tp3: 820,
        checklist: [],
        reason: 'Initial WAIT scan',
        lessonApplied: 'None',
      };
    }
    if (mode === 'EXPIRE_ONCE') {
      clockOffsetMs += 20_000;
    }
    return {
      signal: 'LONG',
      score: 94,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 24, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Confirmed manual re-scan',
      lessonApplied: 'Non-exhausted retry budget allows manual scan',
    };
  });

  const { telegramBodies } = installMockFetch((url) =>
    jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.22 }))
  );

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

  // 1) Initial autonomous cycle marks lastScannedCandleTs via WAIT (0 post-Gemini retries used)
  await runAutonomousCycle();
  assert.equal(geminiCalls, 1);
  assert.ok(getLifecycleStateForTest().lastScannedCandleTs !== null);
  assert.equal(getLifecycleStateForTest().postGeminiStaleRetryState, null);

  // 2) Forced scan triggers 1st post-Gemini staleness failure (budget used=1, exhausted=false -> still 1 retry allowed)
  mode = 'EXPIRE_ONCE';
  const firstForced = await originalFetch(`http://127.0.0.1:${addr.port}/api/bot/scan-now`, {
    method: 'POST',
  });
  assert.equal(firstForced.status, 200);
  assert.equal(geminiCalls, 2);
  assert.equal(telegramBodies.length, 0);
  assert.equal(getLifecycleStateForTest().postGeminiStaleRetryState?.exhausted, false);

  // 3) Forced scan recovers cleanly because retry budget was not yet exhausted
  mode = 'CONFIRM';
  clockOffsetMs += 30_000;
  const recoveryForced = await originalFetch(`http://127.0.0.1:${addr.port}/api/bot/scan-now`, {
    method: 'POST',
  });
  assert.equal(recoveryForced.status, 200);
  const recoveryJson = (await recoveryForced.json()) as { confirmed: boolean; alert: { id: string } | null };
  assert.equal(recoveryJson.confirmed, true);
  assert.ok(recoveryJson.alert !== null);
  assert.equal(geminiCalls, 3);
  assert.equal(telegramBodies.length, 1);
});

test('31. Test A: FUTURES candidate rejects Gemini downgrade to SPOT with zero Telegram, alertsStore, or activeTrade side effects', async () => {
  const seenAllowedMarkets: unknown[] = [];
  setGeminiEvaluatorOverrideForTest(async (payload) => {
    const p = payload as { allowedMarket?: unknown };
    seenAllowedMarkets.push(p.allowedMarket);
    return {
      signal: 'LONG',
      market: 'SPOT',
      score: 94,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 24, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Attempted FUTURES->SPOT downgrade',
      lessonApplied: 'FUTURES candidate market is immutable',
    };
  });

  const { telegramBodies } = installMockFetch((url) =>
    jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.22 }))
  );

  await runAutonomousCycle();

  assert.deepEqual(seenAllowedMarkets, ['FUTURES']);
  assert.equal(telegramBodies.length, 0, 'Downgrade FUTURES->SPOT must be rejected before Telegram dispatch');
  const state = getLifecycleStateForTest();
  assert.equal(state.lastTelegramAlertedCandleTs, null);
  assert.match(state.lastScanNote, /unauthorized market change \(FUTURES -> SPOT\)/i);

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

  const dash = (await originalFetch(`http://127.0.0.1:${addr.port}/api/dashboard`).then((r) => r.json())) as {
    alerts: unknown[];
    activeTrade: unknown;
  };
  assert.equal(dash.alerts.length, 0, 'Rejected FUTURES->SPOT decision must not persist to alertsStore');
  assert.equal(dash.activeTrade, null, 'Rejected FUTURES->SPOT decision must not create activeTrade');

  const trades = (await originalFetch(`http://127.0.0.1:${addr.port}/api/trades`).then((r) => r.json())) as {
    activeTrade: unknown;
    tradesHistory: unknown[];
  };
  assert.equal(trades.activeTrade, null);
  assert.equal(trades.tradesHistory.length, 0);
});

test('32. Test B: Both webhook routes reject boolean true/false market values with HTTP 400 and zero side effects', async () => {
  const { telegramBodies } = installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));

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

  const baseSignal = {
    signal: 'LONG',
    entry: 736,
    stopLoss: 720,
    tp1: 760,
    tp2: 784,
    tp3: 820,
    score: 91,
    forwardToTelegram: true,
  };

  let idx = 0;
  for (const endpoint of ['/api/alerts', '/api/webhook/bot'] as const) {
    for (const boolMarket of [true, false] as const) {
      idx += 1;
      const res: Response = await originalFetch(`http://127.0.0.1:${addr.port}${endpoint}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...baseSignal,
          market: boolMarket,
          candleTimestamp: 1_765_227_000_000 + idx * 1000,
        }),
      });
      assert.equal(res.status, 400, `Expected HTTP 400 for market=${String(boolMarket)} on ${endpoint}`);
      const errBody = (await res.json()) as { error: string };
      assert.match(errBody.error, /SPOT or FUTURES/i);
    }
  }

  assert.equal(telegramBodies.length, 0, 'Boolean market values must never dispatch Telegram');

  const trades = (await originalFetch(`http://127.0.0.1:${addr.port}/api/trades`).then((r) => r.json())) as {
    activeTrade: unknown;
    tradesHistory: unknown[];
  };
  assert.equal(trades.activeTrade, null, 'Boolean market rejections must not mutate activeTrade');
  assert.equal(trades.tradesHistory.length, 0);

  const dash = (await originalFetch(`http://127.0.0.1:${addr.port}/api/dashboard`).then((r) => r.json())) as {
    alerts: unknown[];
    activeTrade: unknown;
  };
  assert.equal(dash.alerts.length, 0, 'Boolean market rejections must not persist to alertsStore');
  assert.equal(dash.activeTrade, null);
});

test('33. Test C: runAutonomousCycle keeps SPOT candidate market immutable and rejects unauthorized promotion with zero side effects', async () => {
  const seenAllowedMarkets: string[] = [];
  let overrideMarket: string = 'FUTURES';

  setGeminiEvaluatorOverrideForTest(async (payload) => {
    const p = payload as { allowedMarket?: unknown };
    seenAllowedMarkets.push(String(p.allowedMarket ?? ''));
    return {
      signal: 'LONG',
      market: overrideMarket as 'SPOT' | 'FUTURES',
      score: 94,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Spot Flow', points: 24, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Cycle-level candidate market immutability check',
      lessonApplied: 'SPOT candidate must stay immutable across runAutonomousCycle',
    };
  });

  // Futures unavailable -> runAutonomousCycle selects SPOT candidate
  const { telegramBodies } = installMockFetch((url) => {
    if (url.includes('fapi.binance.com')) {
      return jsonResponse({ error: 'Futures unavailable' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.22 }));
  });

  await runAutonomousCycle();

  assert.deepEqual(seenAllowedMarkets, ['SPOT']);
  assert.equal(telegramBodies.length, 0, 'Unauthorized SPOT->FUTURES in runAutonomousCycle must not dispatch Telegram');
  const afterRejectState = getLifecycleStateForTest();
  assert.equal(afterRejectState.lastTelegramAlertedCandleTs, null);
  assert.match(afterRejectState.lastScanNote, /unauthorized market change \(SPOT -> FUTURES\)/i);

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

  const dashRejected = (await originalFetch(`http://127.0.0.1:${addr.port}/api/dashboard`).then((r) =>
    r.json()
  )) as { alerts: unknown[]; activeTrade: unknown };
  assert.equal(dashRejected.alerts.length, 0, 'Rejected cycle must not persist alert in alertsStore');
  assert.equal(dashRejected.activeTrade, null, 'Rejected cycle must not mutate activeTrade');

  // Matching candidate market ('SPOT') in runAutonomousCycle dispatches and records market='SPOT'
  await shutdown('RESET_FOR_MATCHING_CYCLE', { timeoutMs: 250 });
  resetLifecycleStateForTest();
  overrideMarket = 'SPOT';
  setGeminiEvaluatorOverrideForTest(async (payload) => {
    const p = payload as { allowedMarket?: unknown };
    seenAllowedMarkets.push(String(p.allowedMarket ?? ''));
    return {
      signal: 'LONG',
      market: overrideMarket as 'SPOT' | 'FUTURES',
      score: 94,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Spot Flow', points: 24, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Matching SPOT market cycle check',
      lessonApplied: 'Consistent SPOT candidate succeeds',
    };
  });
  const matchingTg = installMockFetch((url) => {
    if (url.includes('fapi.binance.com')) {
      return jsonResponse({ error: 'Futures unavailable' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.22 }));
  }).telegramBodies;

  await runAutonomousCycle();
  assert.deepEqual(seenAllowedMarkets, ['SPOT', 'SPOT']);
  assert.equal(matchingTg.length, 1);

  const server2 = await startServer({
    port: 0,
    skipVite: true,
    skipInitialCycle: true,
    registerSignals: false,
    scanIntervalMs: 60_000,
  });
  assert.ok(server2);
  const addr2 = server2.address();
  assert.ok(addr2 && typeof addr2 === 'object');

  const dashAccepted = (await originalFetch(`http://127.0.0.1:${addr2.port}/api/dashboard`).then((r) =>
    r.json()
  )) as { alerts: Array<{ market: string }>; activeTrade: { market: string } | null };
  assert.equal(dashAccepted.alerts.length, 1);
  assert.equal(dashAccepted.alerts[0].market, 'SPOT');
  assert.equal(dashAccepted.activeTrade?.market, 'SPOT');
});

test('34. Stale upstream sourceTimestamp marks source STALE even when fetchedAt is fresh and blocks affected execution gate', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  // 34a. Stale Futures openInterest.time (120s old > 45s default threshold) with fresh fetchedAt
  installMockFetch((url) => {
    if (url.includes('/fapi/v1/openInterest')) {
      return jsonResponse({ openInterest: '465000', time: baseNow - 120_000 });
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const futStaleSnap = await buildFullSnapshot();
  assert.equal(futStaleSnap.dataIntegrity.openInterest.status, 'STALE');
  assert.equal(futStaleSnap.dataIntegrity.openInterest.isStale, true);
  assert.equal(futStaleSnap.dataIntegrity.openInterest.observed, false);
  assert.equal(futStaleSnap.dataIntegrity.openInterest.cacheAgeMs, 0);
  assert.equal(futStaleSnap.dataIntegrity.openInterest.sourceTimestamp, baseNow - 120_000);
  assert.equal(futStaleSnap.dataIntegrity.openInterest.fetchedAt, baseNow);
  assert.equal(futStaleSnap.dataIntegrity.overallStatus, 'STALE');
  assert.equal(futStaleSnap.dataIntegrity.futuresMarketReady, false);
  assert.equal(futStaleSnap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(futStaleSnap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(futStaleSnap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');

  // 34b. Stale ZEC Spot klines (shifted back 30m -> exceeds 15m + lag) blocks BOTH Spot and Futures
  resetLifecycleStateForTest();
  installMockFetch((url) => {
    if (url.includes('/api/v3/klines') && url.includes('symbol=ZECUSDT') && url.includes('interval=15m')) {
      return jsonResponse(
        makeTrendCandles(250, {
          startPrice: 400,
          stepPerBar: 1.4,
          intervalMs: 900_000,
          startTsOffsetMs: -1_800_000,
        }).slice(0, -1)
      );
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const spotStaleSnap = await buildFullSnapshot();
  assert.equal(spotStaleSnap.dataIntegrity.zecSpot.status, 'STALE');
  assert.equal(spotStaleSnap.dataIntegrity.zecSpot.isStale, true);
  assert.equal(spotStaleSnap.dataIntegrity.zecSpot.observed, false);
  assert.equal(spotStaleSnap.dataIntegrity.zecSpot.cacheAgeMs, 0);
  assert.equal(spotStaleSnap.dataIntegrity.spotMarketReady, false);
  assert.equal(spotStaleSnap.dataIntegrity.spotActionableAllowed, false);
  assert.equal(spotStaleSnap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(spotStaleSnap.dataIntegrity.actionableSignalAllowed, false);
  assert.equal(spotStaleSnap.zecRadar.spotPlan.opportunityState, 'BLOCKED');
  assert.equal(spotStaleSnap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
});

test('35. Missing optional upstream timestamps preserve sourceTimestamp=null without fabricating fetchedAt', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => {
    if (url.includes('/fapi/v1/premiumIndex')) {
      return jsonResponse({ lastFundingRate: '0.000045', markPrice: '749.90' });
    }
    if (url.includes('fapi.binance.com/fapi/v1/depth')) {
      return jsonResponse({ bids: [['749.00', '220']], asks: [['751.00', '120']] });
    }
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([{ p: '749.80', q: '15.0', m: false }]);
    }
    if (url.includes('/futures/data/takerlongshortRatio')) {
      return jsonResponse([{ buySellRatio: '1.18' }]);
    }
    if (url.includes('/fapi/v1/ticker/24hr')) {
      return jsonResponse({ quoteVolume: '710000000' });
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const flow = await fetchFuturesAndFlowSnapshot(750);
  assert.equal(flow.health.fundingAndMark.status, 'AVAILABLE');
  assert.equal(flow.health.fundingAndMark.fetchedAt, baseNow);
  assert.equal(flow.health.fundingAndMark.sourceTimestamp, null);

  assert.equal(flow.health.futuresDepth.status, 'AVAILABLE');
  assert.equal(flow.health.futuresDepth.fetchedAt, baseNow);
  assert.equal(flow.health.futuresDepth.sourceTimestamp, null);

  assert.equal(flow.health.spotFlowAndWhales.status, 'AVAILABLE');
  assert.equal(flow.health.spotFlowAndWhales.sourceTimestamp, null);

  assert.equal(flow.health.takerRatio.status, 'AVAILABLE');
  assert.equal(flow.health.takerRatio.sourceTimestamp, null);

  assert.equal(flow.health.futuresTicker24h.status, 'AVAILABLE');
  assert.equal(flow.health.futuresTicker24h.sourceTimestamp, null);
});

test('36. CryptoCompare klines fallback reports DEGRADED provenance, zeroes Spot CVD, blocks execution, and preserves read-only monitoring', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  const makeCcPayload = (url: string) => {
    const intervalSec = url.includes('histoday')
      ? 86_400
      : url.includes('aggregate=4')
        ? 14_400
        : url.includes('histohour')
          ? 3_600
          : 900;
    const count = 230;
    const currentBucketSec = Math.floor(baseNow / (intervalSec * 1000)) * intervalSec;
    const startSec = currentBucketSec - (count - 1) * intervalSec;
    const isBtc = url.includes('fsym=BTC');
    const basePrice = isBtc ? 85_000 : 500;
    const step = isBtc ? 50 : 1.0;
    const data = [];
    for (let i = 0; i < count; i++) {
      const open = basePrice + i * step;
      const close = open + step * 0.85;
      data.push({
        time: startSec + i * intervalSec,
        open,
        high: close + 0.5,
        low: Math.max(1, open - 0.4),
        close,
        volumefrom: 1400 + (i % 3) * 100,
      });
    }
    return { Data: { Data: data } };
  };

  installMockFetch((url) => {
    if (url.includes('/api/v3/klines') && (url.includes('symbol=ZECUSDT') || url.includes('symbol=BTCUSDT'))) {
      return jsonResponse({ error: 'Binance Spot klines down' }, 503);
    }
    if (url.includes('min-api.cryptocompare.com')) {
      return jsonResponse(makeCcPayload(url));
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.zecSpot.status, 'DEGRADED');
  assert.equal(snap.dataIntegrity.zecSpot.provider, 'CRYPTOCOMPARE');
  assert.equal(snap.dataIntegrity.zecSpot.observed, true);

  assert.equal(snap.dataIntegrity.btcContext.status, 'DEGRADED');
  assert.equal(snap.dataIntegrity.btcContext.provider, 'CRYPTOCOMPARE');
  assert.equal(snap.dataIntegrity.btcContext.observed, true);

  assert.equal(snap.dataIntegrity.spotFlowAndWhales.status, 'DEGRADED');
  assert.equal(snap.dataIntegrity.spotFlowAndWhales.provider, 'CRYPTOCOMPARE');
  assert.equal(snap.behaviorIntelligence.engines.cvd.spotCvd15mUsd, 0);
  assert.equal(snap.behaviorIntelligence.engines.cvd.spotCvd4hUsd, 0);

  assert.equal(snap.dataIntegrity.spotActionableAllowed, false);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snap.dataIntegrity.actionableSignalAllowed, false);
  assert.equal(getLifecycleStateForTest().cachedBtcContext, null);

  // Read-only monitoring remains intact
  assert.ok(snap.m15.latestClosed.close > 0);
  assert.ok(snap.ticker.lastPrice > 0);
  assert.equal(snap.zecRadar.crossMarket.scenarios.length, 6);
});

test('37. Spot vs Futures CVD candle misalignment marks futuresCvd DEGRADED, disables cross-market divergence, and isolates Futures from Spot', async () => {
  // Position clock 15s into current 15m bucket so a 1-bar behind Futures candle is still within freshness lag,
  // allowing us to isolate pure Spot/Futures timestamp misalignment without triggering STALE.
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 15_000;
  Date.now = () => baseNow;

  installMockFetch((url) => {
    if (url.includes('/fapi/v1/klines')) {
      return jsonResponse(
        makeTrendCandles(20, {
          startPrice: 722,
          stepPerBar: 1.4,
          startTsOffsetMs: -900_000,
        }).slice(0, -1)
      );
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.dataIntegrity.futuresCvd.status, 'DEGRADED');
  assert.match(snap.dataIntegrity.futuresCvd.detail ?? '', /misaligned/i);
  assert.equal(snap.behaviorIntelligence.engines.cvd.flowDivergence, 'BALANCED');
  assert.match(snap.zecRadar.crossMarket.divergenceLabel, /Misaligned.*Unavailable/i);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snap.zecRadar.futuresPlan.opportunityState, 'BLOCKED');
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.notEqual(snap.zecRadar.spotPlan.opportunityState, 'BLOCKED');
});

test('38. Deterministic candle-boundary cache transition invalidates cached BTC/Flow across 15m close even within 20s TTL', async () => {
  let clockOffsetMs = 0;
  // 5s before 15m candle close
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 895_000;
  Date.now = () => baseNow + clockOffsetMs;

  let btc15Calls = 0;
  let oiCalls = 0;
  installMockFetch((url) => {
    if (url.includes('/api/v3/klines') && url.includes('symbol=BTCUSDT') && url.includes('interval=15m')) {
      btc15Calls += 1;
    }
    if (url.includes('/fapi/v1/openInterest')) {
      oiCalls += 1;
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  // 1) Initial fetch in bucket B0
  const snap0 = await buildFullSnapshot();
  const bucket0ClosedTs = snap0.m15.latestClosed.timestamp;
  assert.equal(btc15Calls, 1);
  assert.equal(oiCalls, 1);
  assert.equal(getLifecycleStateForTest().cachedBtcContext?.latestClosed15mTs, bucket0ClosedTs);
  assert.equal(getLifecycleStateForTest().cachedFlowContext?.futuresCvd15mLatestClosedTs, bucket0ClosedTs);

  // 2) Same 15m bucket + within TTL (+2s): reuses cache (no extra API calls)
  clockOffsetMs = 2_000;
  await buildFullSnapshot();
  assert.equal(btc15Calls, 1, 'Same candle within TTL must reuse BTC cache');
  assert.equal(oiCalls, 1, 'Same candle within TTL must reuse Futures flow cache');

  // 3) Crosses 15m candle close (+7s total < 20s TTL): must refresh caches deterministically
  clockOffsetMs = 7_000;
  const snap1 = await buildFullSnapshot();
  const bucket1ClosedTs = snap1.m15.latestClosed.timestamp;
  assert.equal(bucket1ClosedTs, bucket0ClosedTs + 900_000);
  assert.equal(btc15Calls, 2, 'Crossing 15m candle boundary must refresh cachedBtcContext even within TTL');
  assert.equal(oiCalls, 2, 'Crossing 15m candle boundary must refresh cachedFlowContext even within TTL');
  assert.equal(getLifecycleStateForTest().cachedBtcContext?.latestClosed15mTs, bucket1ClosedTs);
  assert.equal(getLifecycleStateForTest().cachedFlowContext?.futuresCvd15mLatestClosedTs, bucket1ClosedTs);
  assert.equal(snap1.dataIntegrity.futuresCvd.status, 'AVAILABLE');
});

test('39. fetchTicker24h fallback excludes unclosed forming candles and sets accurate Binance vs CryptoCompare provenance', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  // Fail /api/v3/ticker/24hr on Binance Spot bases
  installMockFetch((url) => {
    if (url.includes('/api/v3/ticker/24hr')) {
      return jsonResponse({ error: 'Ticker down' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const currentBucket = Math.floor(baseNow / 900_000) * 900_000;
  const closedCandle = {
    timestamp: currentBucket - 900_000,
    closeTime: currentBucket - 1,
    open: 740,
    high: 744,
    low: 739,
    close: 742.5,
    volume: 1500,
    provider: 'BINANCE' as const,
  };
  const formingCandle = {
    timestamp: currentBucket,
    closeTime: currentBucket + 900_000 - 1,
    open: 742.5,
    high: 9999,
    low: 741,
    close: 9999,
    volume: 200,
    provider: 'BINANCE' as const,
  };

  const binanceFallback = await fetchTicker24h([closedCandle, formingCandle]);
  assert.equal(binanceFallback.lastPrice, 742.5, 'Ticker fallback must never use unclosed forming candle');
  assert.equal(binanceFallback.isFallback, true);
  assert.equal(binanceFallback.source, 'Binance Closed-Candle Fallback');
  assert.equal(binanceFallback.closeTime, closedCandle.closeTime);

  const ccFallback = await fetchTicker24h([
    { ...closedCandle, close: 741.25, provider: 'CRYPTOCOMPARE' },
    { ...formingCandle, provider: 'CRYPTOCOMPARE' },
  ]);
  assert.equal(ccFallback.lastPrice, 741.25);
  assert.equal(ccFallback.isFallback, true);
  assert.equal(ccFallback.source, 'CryptoCompare Fallback');
});

test('40. Closed-candle extraction does not drop latest closed candle when provider omits unclosed bar, while filtering unclosed bar when present', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;
  const currentBucket = Math.floor(baseNow / 900_000) * 900_000;

  // Build 240 confirmed closed candles ending at currentBucket - 1 (no forming candle included)
  const closedOnly = Array.from({ length: 240 }, (_, i) => {
    const openTs = currentBucket - (240 - i) * 900_000;
    const open = 500 + i * 0.5;
    return {
      timestamp: openTs,
      closeTime: openTs + 900_000 - 1,
      open,
      high: open + 1,
      low: open - 0.5,
      close: open + 0.6,
      volume: 1200,
      hasTakerFlow: true,
      provider: 'BINANCE' as const,
    };
  });

  const snapClosedOnly = enrichCandles(closedOnly, '15m', 100, baseNow);
  assert.equal(
    snapClosedOnly.latestClosed.timestamp,
    closedOnly[closedOnly.length - 1].timestamp,
    'Latest closed candle must not be truncated when provider omits unclosed candle'
  );

  // Append an unclosed forming bar with sentinel close=9999
  const withForming = [
    ...closedOnly,
    {
      timestamp: currentBucket,
      closeTime: currentBucket + 900_000 - 1,
      open: 620,
      high: 9999,
      low: 619,
      close: 9999,
      volume: 50,
      hasTakerFlow: true,
      provider: 'BINANCE' as const,
    },
  ];
  const snapWithForming = enrichCandles(withForming, '15m', 100, baseNow);
  assert.equal(
    snapWithForming.latestClosed.timestamp,
    closedOnly[closedOnly.length - 1].timestamp,
    'Unclosed forming candle must be filtered out when present'
  );

  // Also verify Futures klines without forming bar stays aligned with Spot latestClosed
  resetLifecycleStateForTest();
  const closedSpotRows = makeTrendCandles(250, { startPrice: 400, stepPerBar: 1.4 }).slice(0, -1);
  const closedFutRows = makeTrendCandles(20, { startPrice: 722, stepPerBar: 1.4 }).slice(0, -1);
  installMockFetch((url) => {
    if (url.includes('/api/v3/klines') && url.includes('symbol=ZECUSDT') && url.includes('interval=15m')) {
      return jsonResponse(closedSpotRows);
    }
    if (url.includes('/fapi/v1/klines')) {
      return jsonResponse(closedFutRows);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const alignedSnap = await buildFullSnapshot();
  assert.equal(alignedSnap.m15.latestClosed.timestamp, Number(closedSpotRows[closedSpotRows.length - 1][0]));
  assert.equal(alignedSnap.dataIntegrity.futuresCvd.status, 'AVAILABLE');
});

test('41. Execution safety integration blocks webhooks, scan-now, Gemini, and Telegram under stale/fallback conditions while preserving Spot decoupling', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  let geminiCalls = 0;
  setGeminiEvaluatorOverrideForTest(async (payload) => {
    geminiCalls += 1;
    const p = payload as { allowedMarket?: string };
    return {
      signal: 'LONG',
      market: p.allowedMarket === 'SPOT' ? 'SPOT' : 'FUTURES',
      score: 94,
      entry: 736,
      stopLoss: 720,
      tp1: 760,
      tp2: 785,
      tp3: 820,
      checklist: [
        { label: 'Trend', points: 25, maxPoints: 25, met: true },
        { label: 'Flow', points: 24, maxPoints: 25, met: true },
        { label: 'SMC', points: 23, maxPoints: 25, met: true },
        { label: 'Momentum', points: 22, maxPoints: 25, met: true },
      ],
      reason: 'Safety integration check',
      lessonApplied: 'None',
    };
  });

  // 41a. Futures OI has stale upstream timestamp while Spot+BTC are fresh -> Futures webhooks blocked 422, SPOT LONG allowed 201
  let zecSpotDegraded = false;
  const { telegramBodies } = installMockFetch((url) => {
    if (zecSpotDegraded && url.includes('/api/v3/klines') && url.includes('symbol=ZECUSDT')) {
      return jsonResponse(
        makeTrendCandles(250, {
          startPrice: 400,
          stepPerBar: 1.4,
          startTsOffsetMs: -1_800_000,
        })
      );
    }
    if (url.includes('/fapi/v1/openInterest')) {
      return jsonResponse({ openInterest: '465000', time: baseNow - 120_000 });
    }
    return jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.22 }));
  });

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

  const baseSignal = {
    signal: 'LONG',
    entry: 736,
    stopLoss: 720,
    tp1: 760,
    tp2: 784,
    tp3: 820,
    score: 92,
    forwardToTelegram: true,
  };

  const futAlertBlocked = await originalFetch(`http://127.0.0.1:${addr.port}/api/alerts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...baseSignal, market: 'FUTURES', candleTimestamp: baseNow + 1 }),
  });
  assert.equal(futAlertBlocked.status, 422);

  const futWebhookBlocked = await originalFetch(`http://127.0.0.1:${addr.port}/api/webhook/bot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...baseSignal, market: 'FUTURES', candleTimestamp: baseNow + 2 }),
  });
  assert.equal(futWebhookBlocked.status, 422);
  assert.equal(telegramBodies.length, 0);

  // Explicit SPOT LONG webhook succeeds while only Futures OI is stale
  const spotWebhookOk = await originalFetch(`http://127.0.0.1:${addr.port}/api/alerts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...baseSignal, market: 'SPOT', candleTimestamp: baseNow + 3 }),
  });
  assert.equal(spotWebhookOk.status, 201);
  assert.equal(telegramBodies.length, 1);

  // 41b. Now ZEC Spot klines become stale -> BOTH SPOT and FUTURES blocked across cycle, scan-now, and webhooks
  await shutdown('RESET_FOR_STALE_SPOT', { timeoutMs: 250 });
  resetLifecycleStateForTest();
  zecSpotDegraded = true;
  geminiCalls = 0;

  const { telegramBodies: staleTg } = installMockFetch((url) => {
    if (url.includes('/api/v3/klines') && url.includes('symbol=ZECUSDT') && url.includes('interval=15m')) {
      return jsonResponse(
        makeTrendCandles(250, {
          startPrice: 400,
          stepPerBar: 1.4,
          startTsOffsetMs: -1_800_000,
        })
      );
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const server2 = await startServer({
    port: 0,
    skipVite: true,
    skipInitialCycle: true,
    registerSignals: false,
    scanIntervalMs: 60_000,
  });
  assert.ok(server2);
  const addr2 = server2.address();
  assert.ok(addr2 && typeof addr2 === 'object');

  await runAutonomousCycle();
  const scanRes = await originalFetch(`http://127.0.0.1:${addr2.port}/api/bot/scan-now`, { method: 'POST' });
  assert.equal(scanRes.status, 200);
  const scanJson = (await scanRes.json()) as { confirmed: boolean; dataIntegrity: { actionableSignalAllowed: boolean } };
  assert.equal(scanJson.confirmed, false);
  assert.equal(scanJson.dataIntegrity.actionableSignalAllowed, false);

  const spotBlocked = await originalFetch(`http://127.0.0.1:${addr2.port}/api/alerts`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...baseSignal, market: 'SPOT', candleTimestamp: baseNow + 4 }),
  });
  assert.equal(spotBlocked.status, 422);

  const futBlocked = await originalFetch(`http://127.0.0.1:${addr2.port}/api/webhook/bot`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...baseSignal, market: 'FUTURES', candleTimestamp: baseNow + 5 }),
  });
  assert.equal(futBlocked.status, 422);

  assert.equal(geminiCalls, 0);
  assert.equal(staleTg.length, 0);

  const trades = (await originalFetch(`http://127.0.0.1:${addr2.port}/api/trades`).then((r) => r.json())) as {
    activeTrade: unknown;
  };
  assert.equal(trades.activeTrade, null);
});

test('42. Stale Spot aggTrades marks spotFlowAndWhales STALE and prevents stale prints from influencing whale metrics or whaleBias', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([
        { p: '750.00', q: '220.0', m: false, T: baseNow - 120_000 },
        { p: '750.00', q: '120.0', m: false, T: baseNow - 120_000 },
      ]);
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/depth')) {
      return jsonResponse({
        bids: [['749.00', '100']],
        asks: [['751.00', '100']],
        T: baseNow,
        E: baseNow,
      });
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  const flow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  assert.equal(snap.dataIntegrity.spotFlowAndWhales.status, 'STALE');
  assert.equal(snap.dataIntegrity.spotFlowAndWhales.observed, false);
  assert.equal(flow.spotTradesObserved, false);
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 0);
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.whaleSellUsd, 0);
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.whaleBias, 'BALANCED');
});

test('43. Stale Spot and Futures depth sets depth observed flags false, zeroes imbalance/walls, gives zero liqScore/whaleBias credit, and decouples Spot from stale Futures depth', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  // Baseline: fresh balanced depth (zero imbalance) and empty aggTrades
  installMockFetch((url) => {
    if (url.includes('/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/depth')) {
      return jsonResponse({
        bids: [['749.00', '100']],
        asks: [['751.00', '100']],
        T: baseNow,
        E: baseNow,
      });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const balancedBaseline = await buildFullSnapshot();

  // 43a. Both Spot and Futures depth return heavily skewed walls with stale timestamps -> zero leak
  resetLifecycleStateForTest();
  installMockFetch((url) => {
    if (url.includes('/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/depth')) {
      return jsonResponse({
        bids: [['749.00', '900']],
        asks: [['751.00', '10']],
        T: baseNow - 120_000,
        E: baseNow - 120_000,
      });
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const staleBothSnap = await buildFullSnapshot();
  const staleBothFlow = await fetchFuturesAndFlowSnapshot(staleBothSnap.ticker.lastPrice);

  assert.equal(staleBothSnap.dataIntegrity.futuresDepth.status, 'STALE');
  assert.equal(staleBothSnap.dataIntegrity.futuresDepth.observed, false);
  assert.equal(staleBothSnap.dataIntegrity.spotFlowAndWhales.status, 'STALE');
  assert.equal(staleBothSnap.dataIntegrity.spotFlowAndWhales.observed, false);
  assert.equal(staleBothFlow.spotDepthObserved, false);
  assert.equal(staleBothFlow.futuresDepthObserved, false);
  assert.equal(staleBothFlow.spotOrderbookImbalancePct, 0);
  assert.equal(staleBothFlow.orderbookImbalancePct, 0);
  assert.equal(staleBothFlow.nearestBidWall, null);
  assert.equal(staleBothFlow.nearestAskWall, null);
  assert.equal(staleBothSnap.behaviorIntelligence.engines.whaleActivity.whaleBias, 'BALANCED');
  assert.equal(
    staleBothSnap.zecRadar.fourAxes.liquidityConfirmation.score,
    balancedBaseline.zecRadar.fourAxes.liquidityConfirmation.score
  );
  assert.equal(staleBothSnap.dataIntegrity.futuresActionableAllowed, false);

  // 43b. Only Futures depth is stale while Spot depth is fresh balanced -> Spot stays actionable & stale Futures depth excluded
  resetLifecycleStateForTest();
  installMockFetch((url) => {
    if (url.includes('/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({
        bids: [['749.00', '950']],
        asks: [['751.00', '5']],
        T: baseNow - 120_000,
        E: baseNow - 120_000,
      });
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({
        bids: [['749.00', '100']],
        asks: [['751.00', '100']],
        T: baseNow,
        E: baseNow,
      });
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const futStaleOnlySnap = await buildFullSnapshot();
  const futStaleOnlyFlow = await fetchFuturesAndFlowSnapshot(futStaleOnlySnap.ticker.lastPrice);
  assert.equal(futStaleOnlySnap.dataIntegrity.futuresDepth.status, 'STALE');
  assert.equal(futStaleOnlyFlow.futuresDepthObserved, false);
  assert.equal(futStaleOnlyFlow.spotDepthObserved, true);
  assert.equal(futStaleOnlyFlow.orderbookImbalancePct, futStaleOnlyFlow.spotOrderbookImbalancePct);
  assert.equal(futStaleOnlySnap.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(futStaleOnlySnap.dataIntegrity.spotActionableAllowed, true);
});

test('44. Snapshot crossing a 15m candle boundary mid-flight maintains consistent evalNow closed-candle state across Gate, Radar, and Behavior', async () => {
  const bucketT = Math.floor(originalDateNow() / 900_000) * 900_000;
  let currentNow = bucketT - 50; // 50ms before boundary bucketT
  Date.now = () => currentNow;

  // Prepare Spot 15m candles fetched BEFORE boundary bucketT:
  // Last candle opens at bucketT - 900_000 (closes at bucketT - 1), NOT yet closed at bucketT - 50.
  // Give that unclosed bar a sentinel negative takerBuyQuote (5% vs 80% on closed bars) to verify it is NOT read after mid-flight clock advance.
  const spot15mRows = Array.from({ length: 250 }, (_, i) => {
    const openTs = bucketT - 250 * 900_000 + i * 900_000;
    const isUnclosedBar = i === 249;
    const open = 500 + i * 0.8;
    const close = open + 0.7;
    const vol = 1600;
    const quoteVol = vol * close;
    const buyRatio = isUnclosedBar ? 0.05 : 0.8;
    return [
      openTs,
      open.toFixed(4),
      (close + 0.3).toFixed(4),
      (open - 0.3).toFixed(4),
      close.toFixed(4),
      vol.toFixed(2),
      openTs + 900_000 - 1,
      quoteVol.toFixed(2),
      200,
      (vol * buyRatio).toFixed(2),
      (quoteVol * buyRatio).toFixed(2),
      '0',
    ];
  });

  installMockFetch((url) => {
    if (url.includes('/api/v3/ticker/24hr') && url.includes('symbol=ZECUSDT')) {
      // Simulate clock advancing past boundary T (+20s, beyond skew guard) right after evalNow is captured in buildFullSnapshot!
      currentNow = bucketT + 20_000;
    }
    if (url.includes('/api/v3/klines') && url.includes('symbol=ZECUSDT') && url.includes('interval=15m')) {
      return jsonResponse(spot15mRows);
    }
    if (url.includes('/fapi/v1/klines')) {
      // Futures klines fetched at currentNow = bucketT + 20_000 include closed bucketT - 900_000 + forming bucketT
      return jsonResponse(
        makeTrendCandles(20, {
          startPrice: 680,
          stepPerBar: 0.8,
        })
      );
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  const expectedSpotClosedTs = Number(spot15mRows[248][0]); // bucketT - 1_800_000

  assert.equal(snap.m15.latestClosed.timestamp, expectedSpotClosedTs);
  // Spot CVD 15m must come from bar 248 (+80% buy), NOT bar 249 (+5% buy) even though Date.now() advanced mid-flight
  assert.ok(snap.behaviorIntelligence.engines.cvd.spotCvd15mUsd > 0);
  // Async Futures klines inside fetchFuturesAndFlowSnapshot also use evalNow, keeping Spot and Futures aligned on bar 248
  assert.equal(snap.dataIntegrity.futuresCvd.status, 'AVAILABLE');
  assert.equal(snap.dataIntegrity.futuresCvd.sourceTimestamp, expectedSpotClosedTs + 900_000 - 1);
});

test('45. Misaligned Futures CVD is excluded from bullScore netCvd4h and cannot alter bullishProbPct', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 15_000;
  Date.now = () => baseNow;

  // Baseline: aligned Spot + Futures with zero Futures CVD (50/50 taker flow on Futures)
  installMockFetch((url) => {
    if (url.includes('/fapi/v1/klines')) {
      return jsonResponse(
        makeTrendCandles(20, { startPrice: 722, stepPerBar: 1.4 }).map((row) => {
          const copy = [...row];
          const qVol = Number(copy[7]);
          copy[10] = (qVol * 0.5).toFixed(2);
          return copy;
        })
      );
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const alignedZeroFutSnap = await buildFullSnapshot();

  // Variant: Futures klines lag 1 candle behind Spot (misaligned) AND carry huge negative CVD (-100% sell)
  resetLifecycleStateForTest();
  installMockFetch((url) => {
    if (url.includes('/fapi/v1/klines')) {
      return jsonResponse(
        makeTrendCandles(20, {
          startPrice: 722,
          stepPerBar: 1.4,
          startTsOffsetMs: -900_000,
        })
          .slice(0, -1)
          .map((row) => {
            const copy = [...row];
            copy[7] = '5000000';
            copy[10] = '0'; // Massive negative Futures CVD that would overwhelm Spot +62% CVD if included
            return copy;
          })
      );
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const misalignedSnap = await buildFullSnapshot();
  assert.equal(misalignedSnap.dataIntegrity.futuresCvd.status, 'DEGRADED');
  assert.equal(misalignedSnap.behaviorIntelligence.engines.cvd.flowDivergence, 'BALANCED');
  assert.ok(misalignedSnap.behaviorIntelligence.engines.cvd.futuresCvd4hUsd < -1_000_000);
  assert.equal(
    misalignedSnap.behaviorIntelligence.engines.structure.bullishProbPct,
    alignedZeroFutSnap.behaviorIntelligence.engines.structure.bullishProbPct,
    'Misaligned Futures CVD must be excluded from netCvd4h bullScore'
  );
  assert.equal(
    misalignedSnap.behaviorIntelligence.fourPillars.directionalBias.bullishProbPct,
    alignedZeroFutSnap.behaviorIntelligence.fourPillars.directionalBias.bullishProbPct
  );
});

test('46. Trailing-candle host clock skew guard (+10s host clock ahead) prevents premature close acceptance without delaying normal payloads', async () => {
  const bucketT = Math.floor(originalDateNow() / 900_000) * 900_000;
  // Simulate exchange time = bucketT - 5_000 while host clock is 10_000ms ahead (bucketT + 5_000)
  const skewedHostNow = bucketT + 5_000;
  Date.now = () => skewedHostNow;

  // Raw candles ending with trailing candle B whose closeTime = bucketT - 1 (still forming at real exchange time)
  const candlesWithFormingTail = Array.from({ length: 230 }, (_, i) => {
    const openTs = bucketT - 230 * 900_000 + i * 900_000;
    const isTail = i === 229;
    const open = 500 + i * 0.5;
    const close = isTail ? 9999 : open + 0.4;
    return {
      timestamp: openTs,
      closeTime: openTs + 900_000 - 1,
      open,
      high: isTail ? 9999 : close + 0.2,
      low: open - 0.2,
      close,
      volume: 1200,
      hasTakerFlow: true,
      provider: 'BINANCE' as const,
    };
  });

  const prevClosedCandle = candlesWithFormingTail[candlesWithFormingTail.length - 2];

  // 1) enrichCandles holds back trailing bar within 15s skew guard
  const skewedSnap = enrichCandles(candlesWithFormingTail, '15m', 100, skewedHostNow);
  assert.equal(skewedSnap.latestClosed.timestamp, prevClosedCandle.timestamp);
  assert.notEqual(skewedSnap.latestClosed.close, 9999);

  // 2) fetchTicker24h fallback also excludes the skewed trailing bar
  installMockFetch((url) => {
    if (url.includes('/api/v3/ticker/24hr')) {
      return jsonResponse({ error: 'Ticker unavailable' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const fallbackTicker = await fetchTicker24h(candlesWithFormingTail, undefined, skewedHostNow);
  assert.equal(fallbackTicker.lastPrice, prevClosedCandle.close);
  assert.equal(fallbackTicker.closeTime, prevClosedCandle.closeTime);

  // 3) Full buildFullSnapshot with trailing bar closing at bucketT - 1 at skewedHostNow uses prevClosedCandle
  const rawRowsEndingAtB = candlesWithFormingTail.map((c) => [
    c.timestamp,
    c.open.toFixed(4),
    c.high.toFixed(4),
    c.low.toFixed(4),
    c.close.toFixed(4),
    c.volume.toFixed(2),
    c.closeTime,
    (c.volume * c.close).toFixed(2),
    150,
    (c.volume * 0.6).toFixed(2),
    (c.volume * c.close * 0.6).toFixed(2),
    '0',
  ]);
  installMockFetch((url) => {
    if (url.includes('/api/v3/klines') && url.includes('symbol=ZECUSDT') && url.includes('interval=15m')) {
      return jsonResponse(rawRowsEndingAtB);
    }
    if (url.includes('/fapi/v1/klines')) {
      return jsonResponse(rawRowsEndingAtB.slice(-20));
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const fullSkewSnap = await buildFullSnapshot();
  assert.equal(fullSkewSnap.m15.latestClosed.timestamp, prevClosedCandle.timestamp);

  // 4) Normal payload that includes the next forming bar immediately promotes prev-closed tail with zero delay
  const normalWithNextForming = [
    ...candlesWithFormingTail.slice(0, -1),
    {
      ...candlesWithFormingTail[candlesWithFormingTail.length - 1],
      close: 615,
      high: 616,
    },
    {
      timestamp: bucketT,
      closeTime: bucketT + 900_000 - 1,
      open: 615,
      high: 617,
      low: 614,
      close: 616,
      volume: 80,
      hasTakerFlow: true,
      provider: 'BINANCE' as const,
    },
  ];
  const normalSnap = enrichCandles(normalWithNextForming, '15m', 100, bucketT + 2_000);
  assert.equal(normalSnap.latestClosed.timestamp, bucketT - 900_000);

  // 5) Closed-only payload past 15s clock skew guard is still accepted normally
  const closedOnlyPastBuffer = enrichCandles(candlesWithFormingTail, '15m', 100, bucketT + 20_000);
  assert.equal(closedOnlyPastBuffer.latestClosed.timestamp, bucketT - 900_000);
});

test('47. Normal aligned Spot + Futures flow preserves bullishProbPct, flowDivergence, liqScore, whaleBias, and Phase 3.3.2 execution protections', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  const { telegramBodies } = installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();

  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresCvd.status, 'AVAILABLE');
  assert.equal(snap.behaviorIntelligence.engines.cvd.flowDivergence, 'ALIGNED_BUY');
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.whaleBias, 'ACCUMULATING');
  assert.ok(snap.behaviorIntelligence.engines.structure.bullishProbPct >= 70);
  assert.ok(snap.zecRadar.fourAxes.liquidityConfirmation.score >= 70);

  // Phase 3.3.2 protection check: Gemini cannot promote a SPOT candidate to FUTURES or flip to SHORT
  setGeminiEvaluatorOverrideForTest(async () => ({
    signal: 'SHORT',
    market: 'FUTURES',
    score: 96,
    entry: snap.m15.latestClosed.close,
    stopLoss: snap.m15.latestClosed.close + 12,
    tp1: snap.m15.latestClosed.close - 18,
    tp2: snap.m15.latestClosed.close - 30,
    tp3: snap.m15.latestClosed.close - 45,
    checklist: [
      { label: 'Trend', points: 25, maxPoints: 25, met: true },
      { label: 'Flow', points: 24, maxPoints: 25, met: true },
      { label: 'SMC', points: 24, maxPoints: 25, met: true },
      { label: 'Momentum', points: 23, maxPoints: 25, met: true },
    ],
    reason: 'Unauthorized promotion attempt',
    lessonApplied: 'None',
  }));

  const modifiedIntegrity = {
    ...snap.dataIntegrity,
    futuresActionableAllowed: false,
    actionableSignalAllowed: snap.dataIntegrity.spotActionableAllowed,
  };
  const modifiedRadar = {
    ...snap.zecRadar,
    futuresPlan: {
      ...snap.zecRadar.futuresPlan,
      opportunityState: 'BLOCKED' as const,
    },
    spotPlan: {
      ...snap.zecRadar.spotPlan,
      direction: 'LONG' as const,
      opportunityState: 'CONFIRMED' as const,
    },
  };
  const res = await evaluateNewClosedCandleAutonomously(
    snap.m15,
    snap.h1,
    snap.h4,
    snap.d1,
    snap.hardFilter,
    snap.marketIntelligence,
    {
      ...snap.behaviorIntelligence,
      dataIntegrity: modifiedIntegrity,
    },
    true,
    undefined,
    modifiedIntegrity,
    { zecRadar: modifiedRadar, targetMarket: 'SPOT' }
  );

  assert.equal(res.confirmed, false);
  assert.equal(res.alert, null);
  assert.equal(telegramBodies.length, 0);
  assert.equal(getLifecycleStateForTest().lastTelegramAlertedCandleTs, null);
});

test('48. Expired optional caches (Spot trades, Spot/Futures depth, Futures optional metrics) cannot leak into whaleBias, liqScore, imbalance, walls, or directional intelligence while valid TTL caches remain preserved', async () => {
  const bucketStart = Math.floor(originalDateNow() / 900_000) * 900_000;
  const baseNow = bucketStart + 10_000;
  Date.now = () => baseNow;
  setCacheStaleThresholdForTest(60_000);

  // Neutral baseline (zero whale prints, balanced depth, empty optional extras) for exact score comparison
  installMockFetch((url) => {
    if (url.includes('/aggTrades')) return jsonResponse([]);
    if (url.includes('/depth')) {
      return jsonResponse({
        bids: [['749.00', '751']],
        asks: [['751.00', '749']],
        T: baseNow,
        E: baseNow,
      });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const balancedBaseline = await buildFullSnapshot();

  // Seed a rich healthy optional cache (strong whale buys, heavily skewed depth walls, strong outperforming ETH/BTC, high taker/topLS/volume)
  resetLifecycleStateForTest();
  setCacheStaleThresholdForTest(60_000);
  let clock = baseNow;
  Date.now = () => clock;

  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([
        { p: '750.00', q: '200.0', m: false, T: clock }, // +$150,000 Spot whale buy
      ]);
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([
        { p: '750.00', q: '100.0', m: false, T: clock }, // +$75,000 Futures whale buy
      ]);
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({
        bids: [['749.00', '800']],
        asks: [['751.00', '10']],
        T: clock,
        E: clock,
      });
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({
        bids: [['749.00', '900']],
        asks: [['751.00', '10']],
        T: clock,
        E: clock,
      });
    }
    if (url.includes('/api/v3/ticker/24hr') && url.includes('BTCUSDT')) {
      return jsonResponse({ priceChangePercent: '-2.50', closeTime: clock });
    }
    if (url.includes('/api/v3/ticker/24hr') && url.includes('ETHUSDT')) {
      return jsonResponse({ lastPrice: '3420.00', priceChangePercent: '-2.10', closeTime: clock });
    }
    if (url.includes('/futures/data/takerlongshortRatio')) {
      return jsonResponse([{ buySellRatio: '1.65', buyVol: '35000', sellVol: '21200', timestamp: bucketStart - 900_000 }]);
    }
    if (url.includes('/futures/data/topLongShortPositionRatio')) {
      return jsonResponse([{ longShortRatio: '2.85', timestamp: bucketStart - 900_000 }]);
    }
    if (url.includes('/futures/data/globalLongShortAccountRatio')) {
      return jsonResponse([{ longShortRatio: '1.90', timestamp: bucketStart - 900_000 }]);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const seeded = await buildFullSnapshot();
  assert.equal(seeded.behaviorIntelligence.engines.whaleActivity.whaleBias, 'ACCUMULATING');
  assert.ok(seeded.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd >= 200_000);
  assert.ok(seeded.zecRadar.fourAxes.liquidityConfirmation.score > balancedBaseline.zecRadar.fourAxes.liquidityConfirmation.score);
  assert.equal(seeded.behaviorIntelligence.engines.relativeStrength.leaderStatus, 'OUTPERFORMING');
  assert.ok(seeded.zecRadar.fourAxes.directionalBias.score > 80);

  // Step 1 (past CACHE_TTL_MS 45s but within maxCacheStaleMs 60s): Optional feeds fail HTTP 503 while mandatory feeds succeed -> valid cache preserved (DEGRADED)
  clock = baseNow + 50_000;
  installMockFetch((url) => {
    if (
      url.includes('/aggTrades') ||
      url.includes('/api/v3/depth') ||
      url.includes('/fapi/v1/depth') ||
      url.includes('/futures/data/takerlongshortRatio') ||
      url.includes('/futures/data/topLongShortPositionRatio') ||
      url.includes('/futures/data/globalLongShortAccountRatio') ||
      url.includes('/fapi/v1/ticker/24hr') ||
      url.includes('symbol=ETHUSDT')
    ) {
      return jsonResponse({ error: 'Temporary outage' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const withinWindowSnap = await buildFullSnapshot();
  const withinWindowFlow = await fetchFuturesAndFlowSnapshot(withinWindowSnap.ticker.lastPrice);
  assert.equal(withinWindowFlow.health.spotTrades.status, 'DEGRADED');
  assert.equal(withinWindowFlow.health.spotTrades.observed, true);
  assert.equal(withinWindowFlow.spotTradesObserved, true);
  assert.equal(withinWindowFlow.spotDepthObserved, true);
  assert.ok(withinWindowSnap.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd >= 200_000);
  assert.equal(withinWindowSnap.behaviorIntelligence.engines.relativeStrength.leaderStatus, 'OUTPERFORMING');

  // Step 2 (past maxCacheStaleMs = 60s from original fetch): Optional feeds still fail HTTP 503 -> MUST be STALE, observed: false, and zero expired metrics leaked
  clock = baseNow + 100_000;
  const expiredSnap = await buildFullSnapshot();
  const expiredFlow = await fetchFuturesAndFlowSnapshot(expiredSnap.ticker.lastPrice);

  assert.equal(expiredFlow.health.spotTrades.status, 'STALE');
  assert.equal(expiredFlow.health.spotTrades.isStale, true);
  assert.equal(expiredFlow.health.spotTrades.observed, false);
  assert.equal(expiredFlow.health.spotDepth.status, 'STALE');
  assert.equal(expiredFlow.health.spotDepth.observed, false);
  assert.equal(expiredFlow.health.futuresTrades.status, 'STALE');
  assert.equal(expiredFlow.health.futuresTrades.observed, false);
  assert.equal(expiredFlow.health.futuresDepth.status, 'STALE');
  assert.equal(expiredFlow.health.futuresDepth.observed, false);
  assert.equal(expiredFlow.health.relativeStrength.status, 'STALE');
  assert.equal(expiredFlow.health.relativeStrength.observed, false);
  assert.equal(expiredFlow.health.takerRatio.status, 'STALE');
  assert.equal(expiredFlow.health.takerRatio.observed, false);
  assert.equal(expiredFlow.health.topLsRatio.status, 'STALE');
  assert.equal(expiredFlow.health.topLsRatio.observed, false);
  assert.equal(expiredFlow.health.futuresTicker24h.status, 'STALE');
  assert.equal(expiredFlow.health.futuresTicker24h.observed, false);

  assert.equal(expiredFlow.spotTradesObserved, false);
  assert.equal(expiredFlow.futTradesObserved, false);
  assert.equal(expiredFlow.spotDepthObserved, false);
  assert.equal(expiredFlow.futuresDepthObserved, false);

  // Downstream consumers must receive zero leaked values or credit
  const whale = expiredSnap.behaviorIntelligence.engines.whaleActivity;
  assert.equal(whale.whaleBuyUsd, 0);
  assert.equal(whale.whaleSellUsd, 0);
  assert.equal(whale.whaleNetUsd, 0);
  assert.equal(whale.largeBuyCount, 0);
  assert.equal(whale.largeSellCount, 0);
  assert.equal(whale.orderbookImbalancePct, 0);
  assert.equal(whale.nearestBidWall, null);
  assert.equal(whale.nearestAskWall, null);
  assert.equal(whale.whaleBias, 'BALANCED');

  assert.equal(expiredSnap.zecRadar.spotIntelligence.spotOrderbookImbalancePct, 0);
  assert.equal(
    expiredSnap.zecRadar.fourAxes.liquidityConfirmation.score,
    balancedBaseline.zecRadar.fourAxes.liquidityConfirmation.score
  );
  assert.equal(expiredSnap.behaviorIntelligence.engines.relativeStrength.zecVsBtc24hPct, 0);
  assert.equal(expiredSnap.behaviorIntelligence.engines.relativeStrength.zecVsEth24hPct, 0);
  assert.equal(expiredSnap.behaviorIntelligence.engines.relativeStrength.ethPrice, 0);
  assert.equal(expiredSnap.behaviorIntelligence.engines.relativeStrength.leaderStatus, 'IN_LINE');
  assert.equal(expiredSnap.behaviorIntelligence.engines.cvd.takerBuySellRatio, 1.0);
  assert.equal(expiredSnap.behaviorIntelligence.engines.cvd.futuresVolume24hUsd, 0);
  assert.equal(expiredSnap.zecRadar.futuresIntelligence.topTraderLongShortRatio, 1.0);
  assert.equal(expiredSnap.zecRadar.futuresIntelligence.globalAccountLongShortRatio, 1.0);
  // Zero relBonus when relativeStrength expired
  const h4Score = expiredSnap.h4.trendBias !== 'NEUTRAL' ? 35 : 15;
  const d1Score = expiredSnap.d1.trendBias !== 'NEUTRAL' ? 35 : 15;
  const alignBonus =
    expiredSnap.h4.trendBias === expiredSnap.d1.trendBias && expiredSnap.h4.trendBias !== 'NEUTRAL'
      ? 18
      : 5;
  assert.equal(expiredSnap.zecRadar.fourAxes.directionalBias.score, Math.min(100, h4Score + d1Score + alignBonus));
});

test('49. Expired Futures depth & trades cannot leak while fresh Spot depth & trades continue independently', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  let clock = baseNow;
  Date.now = () => clock;
  setCacheStaleThresholdForTest(5_000);

  // Seed both Spot and Futures with distinct whales + skewed Futures walls vs slightly bullish Spot depth
  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '40.0', m: false, T: clock }]); // +$30k Spot buy
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '400.0', m: true, T: clock }]); // -$300k Futures sell (overwhelms if leaked)
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({
        bids: [['749.00', '160']],
        asks: [['751.00', '100']],
        T: clock,
        E: clock,
      });
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({
        bids: [['749.00', '10']],
        asks: [['751.00', '950']], // Huge Futures ask wall (negative imbalance if leaked)
        T: clock,
        E: clock,
      });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  await buildFullSnapshot();

  // Advance past expiry (12s > 5s), fail Futures trades/depth while Spot trades/depth stay fresh
  clock = baseNow + 12_000;
  installMockFetch((url) => {
    if (url.includes('/fapi/v1/aggTrades') || url.includes('/fapi/v1/depth')) {
      return jsonResponse({ error: 'Futures optional feed failed' }, 503);
    }
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '40.0', m: false, T: clock }]); // +$30k Spot buy
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({
        bids: [['749.00', '160']],
        asks: [['751.00', '100']],
        T: clock,
        E: clock,
      });
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  const flow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  assert.equal(flow.health.futuresDepth.status, 'STALE');
  assert.equal(flow.health.futuresDepth.observed, false);
  assert.equal(flow.health.futuresTrades.status, 'STALE');
  assert.equal(flow.health.futuresTrades.observed, false);
  assert.equal(flow.futuresDepthObserved, false);
  assert.equal(flow.futTradesObserved, false);

  // Fresh Spot depth and Spot trades remain intact and unpolluted by expired Futures whale/depth
  assert.equal(flow.spotTradesObserved, true);
  assert.equal(flow.spotDepthObserved, true);
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 30_000);
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.whaleSellUsd, 0);
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.whaleBias, 'ACCUMULATING');
  assert.ok(flow.spotOrderbookImbalancePct > 20);
  assert.equal(flow.orderbookImbalancePct, flow.spotOrderbookImbalancePct);
  assert.equal(snap.dataIntegrity.spotActionableAllowed, true);
  assert.equal(snap.dataIntegrity.futuresActionableAllowed, false);
});

test('50. Independent Spot depth stays usable when Spot trades are stale, and independent Spot trades stay usable when Spot depth is stale', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 10_000;
  let clock = baseNow;
  Date.now = () => clock;
  setCacheStaleThresholdForTest(60_000);

  // 50a. Spot trades are stale, Spot depth is fresh bid-heavy -> spotDepthObserved remains true & spotAccumSignal reflects depth
  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '200.0', m: true, T: clock - 120_000 }]); // Stale sell prints
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({
        bids: [['749.00', '300']],
        asks: [['751.00', '100']], // +50% Spot bid imbalance
        T: clock,
        E: clock,
      });
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({
        bids: [['750.00', '100']],
        asks: [['750.00', '100']],
        T: clock,
        E: clock,
      });
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snapA = await buildFullSnapshot();
  const flowA = await fetchFuturesAndFlowSnapshot(snapA.ticker.lastPrice);
  assert.equal(flowA.health.spotTrades.status, 'STALE');
  assert.equal(flowA.health.spotTrades.observed, false);
  assert.equal(flowA.health.spotDepth.status, 'AVAILABLE');
  assert.equal(flowA.health.spotDepth.observed, true);
  assert.equal(flowA.spotTradesObserved, false);
  assert.equal(flowA.spotDepthObserved, true);
  assert.ok(flowA.spotOrderbookImbalancePct >= 45);
  assert.equal(snapA.behaviorIntelligence.engines.whaleActivity.whaleSellUsd, 0);
  assert.equal(snapA.zecRadar.spotIntelligence.accumulationSignal, 'ACCUMULATING');

  // On next cycle (past 45s TTL, within 60s Spot depth maxCacheStaleMs), Spot depth fails HTTP 503 while Spot trades recover -> Spot depth keeps its own valid cache!
  clock = baseNow + 50_000;
  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '60.0', m: false, T: clock }]); // Fresh Spot buy +$45k
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({ error: 'Spot depth down briefly' }, 503);
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({
        bids: [['750.00', '100']],
        asks: [['750.00', '100']],
        T: clock,
        E: clock,
      });
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snapA2 = await buildFullSnapshot();
  const flowA2 = await fetchFuturesAndFlowSnapshot(snapA2.ticker.lastPrice);
  assert.equal(flowA2.health.spotTrades.status, 'AVAILABLE');
  assert.equal(flowA2.health.spotTrades.observed, true);
  assert.equal(flowA2.health.spotDepth.status, 'DEGRADED');
  assert.equal(flowA2.health.spotDepth.observed, true);
  assert.equal(flowA2.spotTradesObserved, true);
  assert.equal(flowA2.spotDepthObserved, true);
  assert.ok(flowA2.spotOrderbookImbalancePct >= 45);
  assert.equal(snapA2.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 45_000);

  // 50b. Spot depth is stale, Spot trades are fresh -> spotTradesObserved stays true while stale depth is excluded
  resetLifecycleStateForTest();
  clock = baseNow;
  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '50.0', m: false, T: clock }]); // Fresh +$37.5k Spot buy
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({
        bids: [['749.00', '10']],
        asks: [['751.00', '900']], // Stale Spot ask wall
        T: clock - 120_000,
        E: clock - 120_000,
      });
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({
        bids: [['749.00', '100']],
        asks: [['751.00', '100']],
        T: clock,
        E: clock,
      });
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snapB = await buildFullSnapshot();
  const flowB = await fetchFuturesAndFlowSnapshot(snapB.ticker.lastPrice);
  assert.equal(flowB.health.spotDepth.status, 'STALE');
  assert.equal(flowB.health.spotDepth.observed, false);
  assert.equal(flowB.health.spotTrades.status, 'AVAILABLE');
  assert.equal(flowB.health.spotTrades.observed, true);
  assert.equal(flowB.spotDepthObserved, false);
  assert.equal(flowB.spotTradesObserved, true);
  assert.equal(flowB.spotOrderbookImbalancePct, 0);
  assert.equal(snapB.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 37_500);
  assert.equal(snapB.behaviorIntelligence.engines.whaleActivity.whaleBias, 'ACCUMULATING');
});

test('51. Genuine observed zero values across optional and core feeds remain distinguishable from missing or expired feeds', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  // Baseline where Spot depth is 50/50 balanced, aggTrades has 0 whale prints (<$3k), and relative strength / taker are neutral 0 / 1.0
  installMockFetch((url) => {
    if (url.includes('/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '1.0', m: false, T: baseNow }]); // $750 < $3000 -> genuinely 0 whale trades
    }
    if (url.includes('/depth')) {
      return jsonResponse({
        bids: [['749.00', '751']],
        asks: [['751.00', '749']],
        T: baseNow,
        E: baseNow,
      });
    }
    if (url.includes('/futures/data/takerlongshortRatio')) {
      return jsonResponse([{ buySellRatio: '1.0', timestamp: baseNow - 900_000 }]);
    }
    if (url.includes('/api/v3/ticker/24hr') && url.includes('BTCUSDT')) {
      return jsonResponse({ priceChangePercent: '3.44', closeTime: baseNow });
    }
    if (url.includes('/api/v3/ticker/24hr') && url.includes('ETHUSDT')) {
      return jsonResponse({ lastPrice: '3420.00', priceChangePercent: '3.44', closeTime: baseNow });
    }
    return jsonResponse(buildHealthyPayload(url, { zeroValues: true }));
  });

  const zeroSnap = await buildFullSnapshot();
  const zeroFlow = await fetchFuturesAndFlowSnapshot(zeroSnap.ticker.lastPrice);

  assert.equal(zeroFlow.health.spotTrades.status, 'AVAILABLE');
  assert.equal(zeroFlow.health.spotTrades.observed, true);
  assert.equal(zeroFlow.health.spotDepth.status, 'AVAILABLE');
  assert.equal(zeroFlow.health.spotDepth.observed, true);
  assert.equal(zeroFlow.health.relativeStrength.status, 'AVAILABLE');
  assert.equal(zeroFlow.health.relativeStrength.observed, true);
  assert.equal(zeroFlow.spotTradesObserved, true);
  assert.equal(zeroFlow.spotDepthObserved, true);
  assert.equal(zeroFlow.futuresDepthObserved, true);
  assert.equal(zeroFlow.spotOrderbookImbalancePct, 0);
  assert.equal(zeroFlow.orderbookImbalancePct, 0);
  assert.equal(zeroSnap.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 0);
  assert.equal(zeroSnap.zecRadar.futuresIntelligence.fundingRatePct, 0);
  assert.equal(zeroSnap.behaviorIntelligence.engines.relativeStrength.zecVsBtc24hPct, 0);
  assert.equal(zeroSnap.behaviorIntelligence.engines.relativeStrength.zecVsEth24hPct, 0);
  assert.equal(zeroSnap.behaviorIntelligence.engines.relativeStrength.leaderStatus, 'IN_LINE');
  // Genuine 0 relative delta (observed IN_LINE) grants +6 relBonus, unlike MISSING/STALE (0 relBonus)
  const h4Score = zeroSnap.h4.trendBias !== 'NEUTRAL' ? 35 : 15;
  const d1Score = zeroSnap.d1.trendBias !== 'NEUTRAL' ? 35 : 15;
  const alignBonus =
    zeroSnap.h4.trendBias === zeroSnap.d1.trendBias && zeroSnap.h4.trendBias !== 'NEUTRAL'
      ? 18
      : 5;
  assert.equal(zeroSnap.zecRadar.fourAxes.directionalBias.score, Math.min(100, h4Score + d1Score + alignBonus + 6));
});

test('52. Asynchronous BTC and Futures klines fetched during mid-flight candle boundary advance still align with parent snapshot evalNow', async () => {
  const bucketT = Math.floor(originalDateNow() / 900_000) * 900_000;
  let currentNow = bucketT - 50; // evalNow captured before boundary T
  Date.now = () => currentNow;

  const makeRowsUpToT = (count: number, startPrice: number, stepPerBar: number, intervalMs = 900_000) =>
    Array.from({ length: count }, (_, i) => {
      const openTs = bucketT - (count - 1) * intervalMs + i * intervalMs;
      const open = startPrice + i * stepPerBar;
      const close = open + stepPerBar * 0.9;
      const vol = 1600;
      const quoteVol = vol * close;
      return [
        openTs,
        open.toFixed(4),
        (close + 0.3).toFixed(4),
        (open - 0.3).toFixed(4),
        close.toFixed(4),
        vol.toFixed(2),
        openTs + intervalMs - 1,
        quoteVol.toFixed(2),
        180,
        (vol * 0.65).toFixed(2),
        (quoteVol * 0.65).toFixed(2),
        '0',
      ];
    });

  const zec15Rows = makeRowsUpToT(250, 500, 0.8, 900_000);
  const btc15Rows = makeRowsUpToT(220, 85_000, 40, 900_000);
  const fut15Rows = makeRowsUpToT(20, 680, 0.8, 900_000);

  // Give the unclosed bar at bucketT - 900_000 (index len-2, closing at bucketT - 1) + forming bar at bucketT (index len-1)
  // a sentinel BTC close price (123_456.78) and massive negative Futures taker flow so any promotion past evalNow is immediately caught
  btc15Rows[btc15Rows.length - 2][4] = '123456.7800';
  fut15Rows[fut15Rows.length - 2][7] = '9000000';
  fut15Rows[fut15Rows.length - 2][10] = '0';

  installMockFetch((url) => {
    // Advance clock to bucketT + 20_000ms BEFORE Promise.all resolves BTC/Futures klines (simulating async boundary crossing during Promise.all)
    if (url.includes('symbol=BTCUSDT') && url.includes('interval=15m')) {
      currentNow = bucketT + 20_000;
      return jsonResponse(btc15Rows);
    }
    if (url.includes('/fapi/v1/klines')) {
      currentNow = bucketT + 20_000;
      return jsonResponse(fut15Rows);
    }
    if (url.includes('/api/v3/klines') && url.includes('symbol=ZECUSDT') && url.includes('interval=15m')) {
      return jsonResponse(zec15Rows);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  const expectedClosedOpenTs = Number(zec15Rows[zec15Rows.length - 3][0]); // bucketT - 1_800_000

  // Parent ZEC 15m, BTC context, and Futures CVD must all select bucketT - 1_800_000 (consistent with evalNow < bucketT)
  assert.equal(snap.m15.latestClosed.timestamp, expectedClosedOpenTs);
  assert.equal(snap.marketIntelligence.btcHealth?.sourceTimestamp, expectedClosedOpenTs + 900_000 - 1);
  assert.notEqual(snap.marketIntelligence.btcPrice, 123456.78);
  assert.equal(snap.dataIntegrity.futuresCvd.status, 'AVAILABLE');
  assert.equal(snap.dataIntegrity.futuresCvd.sourceTimestamp, expectedClosedOpenTs + 900_000 - 1);
  assert.ok(snap.behaviorIntelligence.engines.cvd.futuresCvd15mUsd > 0);
});

test('53. Stale or unobserved Futures metrics cannot reach prelimFuturesPlan, futuresPlan, scenarios[].confidenceNote, or fourAxes notes, and do not fabricate zero evidence', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const healthySnap = await buildFullSnapshot();
  const healthyFlow = await fetchFuturesAndFlowSnapshot(healthySnap.ticker.lastPrice);

  // Healthy baseline retains real observed values in Futures plan, scenario notes, and fourAxes explanations
  assert.ok(healthySnap.zecRadar.futuresPlan.riskReward.fundingCostPct !== 0);
  assert.ok(healthySnap.zecRadar.fourAxes.positioningQuality.oiTrend.includes('%'));
  assert.ok(healthySnap.zecRadar.fourAxes.positioningQuality.fundingImpact.includes('0.0045%'));
  assert.ok(
    healthySnap.zecRadar.crossMarket.scenarios.some((s) => s.confidenceNote.includes(`OI ${healthyFlow.oiChange1hPct}%`))
  );

  // Neutral observed zero funding baseline for exact R:R comparison against poisoned stale flow
  const zeroObservedFlow = {
    ...healthyFlow,
    fundingRatePct: 0,
  };
  const zeroObservedRadar = computeZecRadar(
    healthySnap.m15,
    healthySnap.h1,
    healthySnap.h4,
    healthySnap.d1,
    healthySnap.ticker,
    healthySnap.hardFilter,
    zeroObservedFlow,
    healthySnap.behaviorIntelligence,
    undefined,
    healthySnap.dataIntegrity,
    true,
    baseNow
  );

  // Inject poisoned stale/unobserved Futures metrics (extreme +0.45% funding, -9.8% OI, stale topLS & rel & depth & trades)
  const poisonedStaleFlow = {
    ...healthyFlow,
    fundingRatePct: 0.45,
    oiChange1hPct: -9.8,
    topTraderLongShortRatio: 4.5,
    spotTradesObserved: false,
    futTradesObserved: false,
    spotDepthObserved: false,
    futuresDepthObserved: false,
    health: {
      ...healthyFlow.health,
      fundingAndMark: {
        ...healthyFlow.health.fundingAndMark,
        status: 'STALE' as const,
        observed: false,
        isStale: true,
      },
      openInterest: {
        ...healthyFlow.health.openInterest,
        status: 'STALE' as const,
        observed: false,
        isStale: true,
      },
      topLsRatio: {
        ...healthyFlow.health.topLsRatio,
        status: 'STALE' as const,
        observed: false,
        isStale: true,
      },
      relativeStrength: {
        ...healthyFlow.health.relativeStrength,
        status: 'STALE' as const,
        observed: false,
        isStale: true,
      },
      spotTrades: {
        ...healthyFlow.health.spotTrades,
        status: 'STALE' as const,
        observed: false,
        isStale: true,
      },
      futuresTrades: {
        ...healthyFlow.health.futuresTrades,
        status: 'STALE' as const,
        observed: false,
        isStale: true,
      },
      spotDepth: {
        ...healthyFlow.health.spotDepth,
        status: 'STALE' as const,
        observed: false,
        isStale: true,
      },
      futuresDepth: {
        ...healthyFlow.health.futuresDepth,
        status: 'STALE' as const,
        observed: false,
        isStale: true,
      },
    },
  };

  const staleRadar = computeZecRadar(
    healthySnap.m15,
    healthySnap.h1,
    healthySnap.h4,
    healthySnap.d1,
    healthySnap.ticker,
    healthySnap.hardFilter,
    poisonedStaleFlow,
    healthySnap.behaviorIntelligence,
    undefined,
    healthySnap.dataIntegrity,
    false,
    baseNow
  );

  // prelimFuturesPlan & futuresPlan must not inherit poisoned fundingCostPct or altered net R:R
  assert.equal(staleRadar.futuresPlan.riskReward.fundingCostPct, 0);
  assert.equal(staleRadar.futuresPlan.riskReward.netRrTp1, zeroObservedRadar.futuresPlan.riskReward.netRrTp1);
  assert.equal(staleRadar.futuresPlan.riskReward.netRrTp2, zeroObservedRadar.futuresPlan.riskReward.netRrTp2);
  assert.equal(
    staleRadar.fourAxes.executionEligibility.netRiskRewardTp1,
    zeroObservedRadar.fourAxes.executionEligibility.netRiskRewardTp1
  );

  // Scenario confidenceNotes & fourAxes notes must never leak -9.8 or 0.45 or fabricate 0% / 0.0000%
  for (const sc of staleRadar.crossMarket.scenarios) {
    assert.equal(sc.confidenceNote.includes('-9.8'), false);
    assert.equal(sc.confidenceNote.includes('0.45'), false);
    assert.equal(sc.confidenceNote.includes('OI 0%'), false);
    assert.equal(sc.confidenceNote.includes('($0k)'), false);
  }
  assert.ok(staleRadar.crossMarket.scenarios[0].confidenceNote.includes('غير متاح'));
  assert.ok(staleRadar.crossMarket.scenarios[1].confidenceNote.includes('غير متاحة'));
  assert.equal(staleRadar.fourAxes.positioningQuality.oiTrend.includes('+0%'), false);
  assert.equal(staleRadar.fourAxes.positioningQuality.oiTrend.includes('-9.8'), false);
  assert.ok(staleRadar.fourAxes.positioningQuality.oiTrend.includes('غير متاح'));
  assert.equal(staleRadar.fourAxes.positioningQuality.fundingImpact.includes('0.0000%'), false);
  assert.equal(staleRadar.fourAxes.positioningQuality.fundingImpact.includes('0.45'), false);
  assert.ok(staleRadar.fourAxes.positioningQuality.fundingImpact.includes('Funding غير متاح'));
  assert.ok(staleRadar.fourAxes.positioningQuality.fundingImpact.includes('Top L/S غير متاح'));
  assert.ok(staleRadar.fourAxes.directionalBias.relativeMomentumNote.includes('غير متاح'));
  assert.ok(staleRadar.fourAxes.liquidityConfirmation.orderbookNote.includes('غير متاح'));
  assert.ok(staleRadar.fourAxes.liquidityConfirmation.volumeNote.includes('Whales غير متاح'));
});

test('54. Repeated cache failure sequence (healthy -> expired -> failed refresh -> failed refresh again -> fresh recovery) retains STALE until valid recovery', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 10_000;
  let clock = baseNow;
  Date.now = () => clock;
  setCacheStaleThresholdForTest(60_000);

  // Baseline neutral liquidity for score verification
  installMockFetch((url) => {
    if (url.includes('/aggTrades')) return jsonResponse([]);
    if (url.includes('/depth')) {
      return jsonResponse({ bids: [['749.00', '100']], asks: [['751.00', '100']], T: clock, E: clock });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const neutralSnap = await buildFullSnapshot();

  // 1) Healthy rich seed
  resetLifecycleStateForTest();
  setCacheStaleThresholdForTest(60_000);
  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '200.0', m: false, T: clock }]); // +$150k Spot buy
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({ bids: [['749.00', '800']], asks: [['751.00', '10']], T: clock, E: clock });
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({ bids: [['749.00', '100']], asks: [['751.00', '100']], T: clock, E: clock });
    }
    if (url.includes('/api/v3/ticker/24hr') && url.includes('BTCUSDT')) {
      return jsonResponse({ priceChangePercent: '-2.00', closeTime: clock });
    }
    if (url.includes('/api/v3/ticker/24hr') && url.includes('ETHUSDT')) {
      return jsonResponse({ lastPrice: '3420.00', priceChangePercent: '-1.80', closeTime: clock });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const healthySnap = await buildFullSnapshot();
  assert.equal(healthySnap.behaviorIntelligence.engines.whaleActivity.whaleBias, 'ACCUMULATING');
  assert.equal(healthySnap.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 150_000);
  assert.equal(healthySnap.behaviorIntelligence.engines.relativeStrength.leaderStatus, 'OUTPERFORMING');

  // 2) Expired (> 60s) + first failed optional refresh -> STALE, observed: false, zeroed
  clock = baseNow + 100_000;
  installMockFetch((url) => {
    if (
      url.includes('/api/v3/aggTrades') ||
      url.includes('/api/v3/depth') ||
      url.includes('symbol=ETHUSDT')
    ) {
      return jsonResponse({ error: 'Upstream failure #1' }, 503);
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({ bids: [['749.00', '751']], asks: [['751.00', '749']], T: clock, E: clock });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const firstFailSnap = await buildFullSnapshot();
  const firstFailFlow = await fetchFuturesAndFlowSnapshot(firstFailSnap.ticker.lastPrice);
  assert.equal(firstFailFlow.health.spotTrades.status, 'STALE');
  assert.equal(firstFailFlow.health.spotTrades.observed, false);
  assert.equal(firstFailFlow.health.spotTrades.isStale, true);
  assert.equal(firstFailFlow.health.spotDepth.status, 'STALE');
  assert.equal(firstFailFlow.health.relativeStrength.status, 'STALE');
  assert.equal(firstFailSnap.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 0);
  assert.equal(firstFailSnap.zecRadar.spotIntelligence.spotOrderbookImbalancePct, 0);
  assert.equal(firstFailSnap.zecRadar.fourAxes.liquidityConfirmation.score, neutralSnap.zecRadar.fourAxes.liquidityConfirmation.score);

  // 3) Second consecutive failed refresh past TTL -> MUST retain STALE (never MISSING) and never leak
  clock = baseNow + 160_000;
  const secondFailSnap = await buildFullSnapshot();
  const secondFailFlow = await fetchFuturesAndFlowSnapshot(secondFailSnap.ticker.lastPrice);
  assert.equal(secondFailFlow.health.spotTrades.status, 'STALE');
  assert.equal(secondFailFlow.health.spotTrades.observed, false);
  assert.equal(secondFailFlow.health.spotTrades.isStale, true);
  assert.equal(secondFailFlow.health.spotDepth.status, 'STALE');
  assert.equal(secondFailFlow.health.spotDepth.observed, false);
  assert.equal(secondFailFlow.health.relativeStrength.status, 'STALE');
  assert.equal(secondFailFlow.health.relativeStrength.observed, false);
  assert.equal(secondFailSnap.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 0);
  assert.equal(secondFailSnap.behaviorIntelligence.engines.whaleActivity.whaleBias, 'BALANCED');
  assert.equal(secondFailSnap.zecRadar.spotIntelligence.spotOrderbookImbalancePct, 0);
  assert.equal(secondFailSnap.behaviorIntelligence.engines.relativeStrength.leaderStatus, 'IN_LINE');

  // 4) Fresh valid data recovery -> AVAILABLE restored and downstream metrics updated
  clock = baseNow + 215_000;
  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '80.0', m: false, T: clock }]); // +$60k fresh Spot buy
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({ bids: [['749.00', '500']], asks: [['751.00', '20']], T: clock, E: clock });
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({ bids: [['749.00', '751']], asks: [['751.00', '749']], T: clock, E: clock });
    }
    if (url.includes('/api/v3/ticker/24hr') && url.includes('BTCUSDT')) {
      return jsonResponse({ priceChangePercent: '-2.00', closeTime: clock });
    }
    if (url.includes('/api/v3/ticker/24hr') && url.includes('ETHUSDT')) {
      return jsonResponse({ lastPrice: '3420.00', priceChangePercent: '-1.80', closeTime: clock });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const recoveredSnap = await buildFullSnapshot();
  const recoveredFlow = await fetchFuturesAndFlowSnapshot(recoveredSnap.ticker.lastPrice);
  assert.equal(recoveredFlow.health.spotTrades.status, 'AVAILABLE');
  assert.equal(recoveredFlow.health.spotTrades.observed, true);
  assert.equal(recoveredFlow.health.spotTrades.isStale, false);
  assert.equal(recoveredFlow.health.spotDepth.status, 'AVAILABLE');
  assert.equal(recoveredFlow.health.spotDepth.observed, true);
  assert.equal(recoveredFlow.health.relativeStrength.status, 'AVAILABLE');
  assert.equal(recoveredFlow.health.relativeStrength.observed, true);
  assert.equal(recoveredSnap.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 60_000);
  assert.equal(recoveredSnap.behaviorIntelligence.engines.whaleActivity.whaleBias, 'ACCUMULATING');
  assert.ok(recoveredSnap.zecRadar.spotIntelligence.spotOrderbookImbalancePct > 50);
  assert.equal(recoveredSnap.behaviorIntelligence.engines.relativeStrength.leaderStatus, 'OUTPERFORMING');
  assert.ok(recoveredSnap.zecRadar.fourAxes.liquidityConfirmation.score > neutralSnap.zecRadar.fourAxes.liquidityConfirmation.score);
});

test('55. Futures stream independence: Futures trades stale while Futures depth fresh, and Futures depth stale while Futures trades fresh', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  // Baseline neutral depth & empty aggTrades
  installMockFetch((url) => {
    if (url.includes('/aggTrades')) return jsonResponse([]);
    if (url.includes('/depth')) {
      return jsonResponse({ bids: [['749.00', '751']], asks: [['751.00', '749']], T: baseNow, E: baseNow });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const neutralBaseline = await buildFullSnapshot();

  // 55a: Futures trades stale (-120s massive sell), Futures depth fresh (heavy bid wall), Spot trades empty / Spot depth balanced
  resetLifecycleStateForTest();
  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) return jsonResponse([]);
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '400.0', m: true, T: baseNow - 120_000 }]); // Stale -$300k sell
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({ bids: [['749.00', '751']], asks: [['751.00', '749']], T: baseNow, E: baseNow });
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({ bids: [['749.00', '800']], asks: [['751.00', '10']], T: baseNow, E: baseNow }); // Fresh bullish Futures bid wall
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snapA = await buildFullSnapshot();
  const flowA = await fetchFuturesAndFlowSnapshot(snapA.ticker.lastPrice);
  assert.equal(flowA.health.futuresTrades.status, 'STALE');
  assert.equal(flowA.health.futuresTrades.observed, false);
  assert.equal(flowA.futTradesObserved, false);
  assert.equal(flowA.health.futuresDepth.status, 'AVAILABLE');
  assert.equal(flowA.health.futuresDepth.observed, true);
  assert.equal(flowA.futuresDepthObserved, true);

  // Stale Futures sell whales are excluded; fresh Futures depth drives imbalance/wall/liqScore
  assert.equal(snapA.behaviorIntelligence.engines.whaleActivity.whaleSellUsd, 0);
  assert.equal(snapA.behaviorIntelligence.engines.whaleActivity.largeSellCount, 0);
  assert.ok(snapA.behaviorIntelligence.engines.whaleActivity.orderbookImbalancePct >= 25);
  assert.ok(snapA.behaviorIntelligence.engines.whaleActivity.nearestBidWall !== null);
  assert.equal(snapA.behaviorIntelligence.engines.whaleActivity.whaleBias, 'ACCUMULATING');
  assert.ok(
    snapA.zecRadar.fourAxes.liquidityConfirmation.score >
      neutralBaseline.zecRadar.fourAxes.liquidityConfirmation.score
  );

  // 55b: Futures depth stale (-120s heavy ask wall), Futures trades fresh (+$90k buy), Spot trades empty / Spot depth balanced
  resetLifecycleStateForTest();
  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) return jsonResponse([]);
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '120.0', m: false, T: baseNow }]); // Fresh +$90k buy
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({ bids: [['749.00', '751']], asks: [['751.00', '749']], T: baseNow, E: baseNow });
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({ bids: [['749.00', '10']], asks: [['751.00', '900']], T: baseNow - 120_000, E: baseNow - 120_000 }); // Stale ask wall
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snapB = await buildFullSnapshot();
  const flowB = await fetchFuturesAndFlowSnapshot(snapB.ticker.lastPrice);
  assert.equal(flowB.health.futuresDepth.status, 'STALE');
  assert.equal(flowB.health.futuresDepth.observed, false);
  assert.equal(flowB.futuresDepthObserved, false);
  assert.equal(flowB.health.futuresTrades.status, 'AVAILABLE');
  assert.equal(flowB.health.futuresTrades.observed, true);
  assert.equal(flowB.futTradesObserved, true);

  // Stale Futures ask wall is excluded (Spot balanced depth = 0%), while fresh Futures trades drive whale metrics
  assert.equal(snapB.behaviorIntelligence.engines.whaleActivity.orderbookImbalancePct, 0);
  assert.equal(snapB.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 90_000);
  assert.equal(snapB.behaviorIntelligence.engines.whaleActivity.largeBuyCount, 1);
  assert.equal(snapB.behaviorIntelligence.engines.whaleActivity.whaleBias, 'ACCUMULATING');
  assert.ok(
    snapB.zecRadar.fourAxes.liquidityConfirmation.score >
      neutralBaseline.zecRadar.fourAxes.liquidityConfirmation.score
  );
  assert.equal(snapB.dataIntegrity.futuresActionableAllowed, false);
  assert.equal(snapB.dataIntegrity.spotActionableAllowed, true);
});

test('56. Optional-feed STALE state does not leak stale values when subsequent calls hit CACHE_TTL_MS while mandatory feeds remain healthy', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 10_000;
  let clock = baseNow;
  Date.now = () => clock;
  setCacheStaleThresholdForTest(60_000);

  // Neutral baseline for score verification
  installMockFetch((url) => {
    if (url.includes('/aggTrades')) return jsonResponse([]);
    if (url.includes('/depth')) {
      return jsonResponse({ bids: [['749.00', '751']], asks: [['751.00', '749']], T: clock, E: clock });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const neutralBaseline = await buildFullSnapshot();

  // 1) Seed rich optional feeds at baseNow
  resetLifecycleStateForTest();
  setCacheStaleThresholdForTest(60_000);
  installMockFetch((url) => {
    if (url.includes('/api/v3/aggTrades')) {
      return jsonResponse([{ p: '750.00', q: '200.0', m: false, T: clock }]); // +$150k Spot buy
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/api/v3/depth')) {
      return jsonResponse({ bids: [['749.00', '800']], asks: [['751.00', '10']], T: clock, E: clock });
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({ bids: [['749.00', '751']], asks: [['751.00', '749']], T: clock, E: clock });
    }
    if (url.includes('/api/v3/ticker/24hr') && url.includes('BTCUSDT')) {
      return jsonResponse({ priceChangePercent: '-2.50', closeTime: clock });
    }
    if (url.includes('/api/v3/ticker/24hr') && url.includes('ETHUSDT')) {
      return jsonResponse({ lastPrice: '3420.00', priceChangePercent: '-2.10', closeTime: clock });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const seeded = await buildFullSnapshot();
  assert.equal(seeded.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 150_000);
  assert.equal(seeded.behaviorIntelligence.engines.relativeStrength.leaderStatus, 'OUTPERFORMING');

  // 2) Advance past expiry (+100s > 60s): optional feeds fail (503) while mandatory feeds succeed -> optional feeds marked STALE
  clock = baseNow + 100_000;
  installMockFetch((url) => {
    if (
      url.includes('/api/v3/aggTrades') ||
      url.includes('/api/v3/depth') ||
      url.includes('symbol=ETHUSDT')
    ) {
      return jsonResponse({ error: 'Optional outage' }, 503);
    }
    if (url.includes('/fapi/v1/aggTrades')) {
      return jsonResponse([]);
    }
    if (url.includes('/fapi/v1/depth')) {
      return jsonResponse({ bids: [['749.00', '751']], asks: [['751.00', '749']], T: clock, E: clock });
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const expiredSnap = await buildFullSnapshot();
  assert.equal(expiredSnap.dataIntegrity.futuresActionableAllowed, true);
  assert.equal(expiredSnap.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 0);
  assert.equal(expiredSnap.zecRadar.spotIntelligence.spotOrderbookImbalancePct, 0);

  // 3) Call again +15s later (within 45s CACHE_TTL_MS!) so TTL fast path is active while mandatory feeds remain ready
  clock = baseNow + 115_000;
  const ttlFastPathSnap = await buildFullSnapshot();
  const ttlFastPathFlow = await fetchFuturesAndFlowSnapshot(ttlFastPathSnap.ticker.lastPrice);

  assert.equal(ttlFastPathFlow.health.spotTrades.status, 'STALE');
  assert.equal(ttlFastPathFlow.health.spotTrades.observed, false);
  assert.equal(ttlFastPathFlow.health.spotDepth.status, 'STALE');
  assert.equal(ttlFastPathFlow.health.spotDepth.observed, false);
  assert.equal(ttlFastPathFlow.health.relativeStrength.status, 'STALE');
  assert.equal(ttlFastPathFlow.health.relativeStrength.observed, false);
  assert.equal(ttlFastPathFlow.spotTradesObserved, false);
  assert.equal(ttlFastPathFlow.spotDepthObserved, false);

  assert.equal(ttlFastPathSnap.behaviorIntelligence.engines.whaleActivity.whaleBuyUsd, 0);
  assert.equal(ttlFastPathSnap.behaviorIntelligence.engines.whaleActivity.whaleBias, 'BALANCED');
  assert.equal(ttlFastPathSnap.zecRadar.spotIntelligence.spotOrderbookImbalancePct, 0);
  assert.equal(ttlFastPathSnap.behaviorIntelligence.engines.relativeStrength.leaderStatus, 'IN_LINE');
  assert.equal(
    ttlFastPathSnap.zecRadar.fourAxes.liquidityConfirmation.score,
    neutralBaseline.zecRadar.fourAxes.liquidityConfirmation.score
  );
  assert.ok(ttlFastPathSnap.zecRadar.fourAxes.directionalBias.relativeMomentumNote.includes('غير متاح'));
});

function buildBase15mRawCandles(
  count: number,
  now: number,
  options?: { startPrice?: number; step?: number; highPad?: number; lowPad?: number }
) {
  const intervalMs = 900_000;
  const currentBucket = Math.floor(now / intervalMs) * intervalMs;
  const startTs = currentBucket - count * intervalMs;
  const startPrice = options?.startPrice ?? 700;
  const step = options?.step ?? 0.6;
  const highPad = options?.highPad ?? 1.2;
  const lowPad = options?.lowPad ?? 1.2;
  const rows: Array<{
    timestamp: number;
    closeTime: number;
    provider: 'BINANCE';
    hasTakerFlow: boolean;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    quoteVolume: number;
    takerBuyBaseVolume: number;
    takerBuyQuoteVolume: number;
  }> = [];
  for (let i = 0; i < count; i++) {
    const open = startPrice + i * step;
    const close = open + (step >= 0 ? Math.max(0.25, step * 0.7) : Math.min(-0.25, step * 0.7));
    const high = Math.max(open, close) + highPad;
    const low = Math.min(open, close) - lowPad;
    const volume = 1400 + (i % 3) * 120;
    const quoteVolume = volume * close;
    const buyRatio = step >= 0 ? 0.62 : 0.38;
    rows.push({
      timestamp: startTs + i * intervalMs,
      closeTime: startTs + (i + 1) * intervalMs - 1,
      provider: 'BINANCE',
      hasTakerFlow: true,
      open,
      high,
      low,
      close,
      volume,
      quoteVolume,
      takerBuyBaseVolume: volume * buyRatio,
      takerBuyQuoteVolume: quoteVolume * buyRatio,
    });
  }
  return rows;
}

test('57. Valid BULLISH_SWEEP reclaim supports LONG without FAKEOUT_TRAP or Spot/Futures plan invalidation, and does not auto-qualify weak ADX', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const baseline = await buildFullSnapshot();
  const healthyFlow = await fetchFuturesAndFlowSnapshot(baseline.ticker.lastPrice);

  // Build 230 bullish 15m candles ending in a flat support base around $740, then sweep below priorLow & reclaim
  const raw15m = buildBase15mRawCandles(230, baseNow, { startPrice: 600, step: 0.65, highPad: 1.0, lowPad: 0.8 });
  const baseLevel = raw15m[raw15m.length - 4].low;
  for (let i = raw15m.length - 33; i < raw15m.length - 3; i++) {
    raw15m[i].low = Math.max(raw15m[i].low, baseLevel + 0.5);
    raw15m[i].open = Math.max(raw15m[i].open, baseLevel + 2.0);
    raw15m[i].close = Math.max(raw15m[i].close, baseLevel + 3.0);
    raw15m[i].high = Math.max(raw15m[i].high, baseLevel + 4.5);
  }
  // Sweep bar at length - 2 (t-1): sweeps below priorLow and reclaims bullishly; bar length - 1 stays reclaimed above priorLow
  const priorLow = Math.min(...raw15m.slice(-33, -3).map((c) => c.low));
  const sweepIdx = raw15m.length - 2;
  raw15m[sweepIdx].open = priorLow + 1.5;
  raw15m[sweepIdx].low = priorLow - 5.5;
  raw15m[sweepIdx].close = priorLow + 5.0;
  raw15m[sweepIdx].high = priorLow + 5.8;
  raw15m[sweepIdx].volume = 3600;
  raw15m[sweepIdx].quoteVolume = 3600 * raw15m[sweepIdx].close;
  raw15m[sweepIdx].takerBuyBaseVolume = 3600 * 0.68;
  raw15m[sweepIdx].takerBuyQuoteVolume = raw15m[sweepIdx].quoteVolume * 0.68;

  const latestIdx = raw15m.length - 1;
  raw15m[latestIdx].open = priorLow + 4.8;
  raw15m[latestIdx].low = priorLow + 2.8;
  raw15m[latestIdx].close = priorLow + 6.5;
  raw15m[latestIdx].high = priorLow + 7.2;
  raw15m[latestIdx].volume = 2900;
  raw15m[latestIdx].quoteVolume = 2900 * raw15m[latestIdx].close;
  raw15m[latestIdx].takerBuyBaseVolume = 2900 * 0.64;
  raw15m[latestIdx].takerBuyQuoteVolume = raw15m[latestIdx].quoteVolume * 0.64;

  const m15Sweep = enrichCandles(raw15m, '15m', 100, baseNow);
  assert.equal(m15Sweep.liquiditySweep.type, 'BULLISH_SWEEP');

  const ticker = { ...baseline.ticker, lastPrice: m15Sweep.latestClosed.close };
  const h1 = baseline.h1;
  const h4 = baseline.h4;
  const d1 = baseline.d1;
  const hardFilter = evaluateHardFilter(m15Sweep, h1, h4, baseline.marketIntelligence, baseline.dataIntegrity);
  assert.equal(hardFilter.passed, true);

  const alignedFlow = {
    ...healthyFlow,
    oiChange1hPct: 0.6,
    futuresCvd15mUsd: 120_000,
    futuresCvd4hUsd: 260_000,
  };
  const behavior = await computeBehaviorIntelligence(
    raw15m,
    m15Sweep,
    h1,
    h4,
    d1,
    ticker,
    baseline.marketIntelligence,
    hardFilter,
    alignedFlow,
    baseline.dataIntegrity,
    undefined,
    baseNow
  );
  assert.notEqual(behavior.engines.breakout.state, 'FAKEOUT_TRAP');
  assert.equal(behavior.fourPillars.liquiditySupport.state, 'SUPPORTED');
  assert.equal(behavior.fourPillars.executionEligibility.state, 'ELIGIBLE');

  const radar = computeZecRadar(
    m15Sweep,
    h1,
    h4,
    d1,
    ticker,
    hardFilter,
    alignedFlow,
    behavior,
    undefined,
    baseline.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.crossMarket.scenarios.find((s) => s.id === 'FAKE_BREAKOUT')?.active, false);
  assert.equal(radar.futuresPlan.direction, 'LONG');
  assert.equal(radar.spotPlan.direction, 'LONG');
  assert.notEqual(radar.futuresPlan.opportunityState, 'INVALIDATED');
  assert.notEqual(radar.spotPlan.opportunityState, 'INVALIDATED');
  assert.equal(radar.futuresPlan.invalidationConditions[1].triggered, false);
  assert.equal(radar.spotPlan.invalidationConditions[1].triggered, false);

  // Verify sweep alone does NOT force ELIGIBLE when HardFilter blocks (e.g. ADX < 20)
  const weakAdxM15 = {
    ...m15Sweep,
    latestClosed: { ...m15Sweep.latestClosed, adx14: 15 },
  };
  const weakHardFilter = evaluateHardFilter(weakAdxM15, h1, h4, baseline.marketIntelligence, baseline.dataIntegrity);
  assert.equal(weakHardFilter.passed, false);
  const weakBehavior = await computeBehaviorIntelligence(
    raw15m,
    weakAdxM15,
    h1,
    h4,
    d1,
    ticker,
    baseline.marketIntelligence,
    weakHardFilter,
    alignedFlow,
    baseline.dataIntegrity,
    undefined,
    baseNow
  );
  assert.notEqual(weakBehavior.fourPillars.executionEligibility.state, 'ELIGIBLE');
});

test('58. Valid BEARISH_SWEEP does not invalidate SHORT Futures plan, while opposing LONG continuation is challenged directionally', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) =>
    jsonResponse(buildHealthyPayload(url, { zecStartPrice: 900, zecStepPerBar: -0.9 }))
  );
  const bearSnap = await buildFullSnapshot();
  const bearFlow = await fetchFuturesAndFlowSnapshot(bearSnap.ticker.lastPrice);

  // Build bearish 15m history with a clean buy-side sweep above priorHigh and rejection close below priorHigh
  const raw15m = buildBase15mRawCandles(230, baseNow, { startPrice: 900, step: -0.8, highPad: 0.7, lowPad: 0.9 });
  const ceiling = raw15m[raw15m.length - 4].high;
  for (let i = raw15m.length - 33; i < raw15m.length - 3; i++) {
    raw15m[i].high = Math.min(raw15m[i].high, ceiling - 0.5);
    raw15m[i].open = Math.min(raw15m[i].open, ceiling - 2.0);
    raw15m[i].close = Math.min(raw15m[i].close, ceiling - 2.8);
  }
  const priorHigh = Math.max(...raw15m.slice(-33, -3).map((c) => c.high));
  const latestIdx = raw15m.length - 1;
  raw15m[latestIdx].open = priorHigh - 0.8;
  raw15m[latestIdx].high = priorHigh + 4.5;
  raw15m[latestIdx].close = priorHigh - 2.0;
  raw15m[latestIdx].low = priorHigh - 2.6;
  raw15m[latestIdx].volume = 3500;
  raw15m[latestIdx].quoteVolume = 3500 * raw15m[latestIdx].close;
  raw15m[latestIdx].takerBuyBaseVolume = 3500 * 0.3;
  raw15m[latestIdx].takerBuyQuoteVolume = raw15m[latestIdx].quoteVolume * 0.3;

  const m15BearSweep = enrichCandles(raw15m, '15m', 100, baseNow);
  assert.equal(m15BearSweep.liquiditySweep.type, 'BEARISH_SWEEP');

  const ticker = { ...bearSnap.ticker, lastPrice: m15BearSweep.latestClosed.close };
  const hardFilter = evaluateHardFilter(
    m15BearSweep,
    bearSnap.h1,
    bearSnap.h4,
    bearSnap.marketIntelligence,
    bearSnap.dataIntegrity
  );
  assert.equal(hardFilter.passed, true);

  const alignedBearFlow = {
    ...bearFlow,
    oiChange1hPct: 0.65,
    futuresCvd15mUsd: -140_000,
    futuresCvd4hUsd: -280_000,
    spotOrderbookImbalancePct: -22,
    orderbookImbalancePct: -22,
    whaleBuyUsd: 0,
    whaleSellUsd: 120_000,
  };
  const behaviorShort = await computeBehaviorIntelligence(
    raw15m,
    m15BearSweep,
    bearSnap.h1,
    bearSnap.h4,
    bearSnap.d1,
    ticker,
    bearSnap.marketIntelligence,
    hardFilter,
    alignedBearFlow,
    bearSnap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.notEqual(behaviorShort.engines.breakout.state, 'FAKEOUT_TRAP');
  assert.equal(behaviorShort.fourPillars.executionEligibility.state, 'ELIGIBLE');

  const radarShort = computeZecRadar(
    m15BearSweep,
    bearSnap.h1,
    bearSnap.h4,
    bearSnap.d1,
    ticker,
    hardFilter,
    alignedBearFlow,
    behaviorShort,
    undefined,
    bearSnap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radarShort.futuresPlan.direction, 'SHORT');
  assert.notEqual(radarShort.futuresPlan.opportunityState, 'INVALIDATED');
  assert.notEqual(radarShort.futuresPlan.opportunityState, 'BLOCKED');
  assert.equal(radarShort.futuresPlan.invalidationConditions[1].triggered, false);

  // Opposite-direction continuation check: BEARISH_SWEEP opposing a BULLISH LONG bias challenges continuation
  resetLifecycleStateForTest();
  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const bullSnap = await buildFullSnapshot();
  const bullFlow = await fetchFuturesAndFlowSnapshot(bullSnap.ticker.lastPrice);
  const m15OpposingBearSweep = {
    ...bullSnap.m15,
    liquiditySweep: {
      type: 'BEARISH_SWEEP' as const,
      sweptLevel: bullSnap.m15.latestClosed.close + 4,
      detail: 'Opposing buy-side sweep rejected above resistance',
    },
    rejectionBias: 'BEARISH_REJECTION' as const,
  };
  const behaviorOpposed = await computeBehaviorIntelligence(
    raw15m,
    m15OpposingBearSweep,
    bullSnap.h1,
    bullSnap.h4,
    bullSnap.d1,
    bullSnap.ticker,
    bullSnap.marketIntelligence,
    bullSnap.hardFilter,
    bullFlow,
    bullSnap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behaviorOpposed.fourPillars.executionEligibility.state, 'WATCH_ONLY');
  const radarOpposed = computeZecRadar(
    m15OpposingBearSweep,
    bullSnap.h1,
    bullSnap.h4,
    bullSnap.d1,
    bullSnap.ticker,
    bullSnap.hardFilter,
    bullFlow,
    behaviorOpposed,
    undefined,
    bullSnap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radarOpposed.futuresPlan.invalidationConditions[1].triggered, true);
  assert.equal(radarOpposed.spotPlan.invalidationConditions[1].triggered, true);
});

test('59. Failed bullish reclaim (newer closed candle below swept priorLow) transitions to SWEEP_REJECTION and blocks/invalidates via FAKEOUT_TRAP', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const baseline = await buildFullSnapshot();
  const healthyFlow = await fetchFuturesAndFlowSnapshot(baseline.ticker.lastPrice);

  const raw15m = buildBase15mRawCandles(230, baseNow, { startPrice: 600, step: 0.65, highPad: 1.0, lowPad: 0.8 });
  const baseLevel = raw15m[raw15m.length - 4].low;
  for (let i = raw15m.length - 33; i < raw15m.length - 3; i++) {
    raw15m[i].low = Math.max(raw15m[i].low, baseLevel + 1.0);
    raw15m[i].open = Math.max(raw15m[i].open, baseLevel + 2.5);
    raw15m[i].close = Math.max(raw15m[i].close, baseLevel + 3.0);
    raw15m[i].high = Math.max(raw15m[i].high, baseLevel + 9.0);
  }
  const priorLow = Math.min(...raw15m.slice(-33, -3).map((c) => c.low));

  // Older bar t-1 reclaimed above priorLow, then latestClosed bar t failed and closed BELOW priorLow (without sweeping priorHigh)
  const tMinus1 = raw15m.length - 2;
  raw15m[tMinus1].open = priorLow + 0.5;
  raw15m[tMinus1].low = priorLow - 4.0;
  raw15m[tMinus1].close = priorLow + 2.5;
  raw15m[tMinus1].high = priorLow + 3.2;

  const tLatest = raw15m.length - 1;
  raw15m[tLatest].open = priorLow + 2.0;
  raw15m[tLatest].high = priorLow + 2.5;
  raw15m[tLatest].low = priorLow - 7.0;
  raw15m[tLatest].close = priorLow - 5.5;

  const m15Failed = enrichCandles(raw15m, '15m', 100, baseNow);
  assert.equal(m15Failed.liquiditySweep.type, 'SWEEP_REJECTION');

  const behavior = await computeBehaviorIntelligence(
    raw15m,
    m15Failed,
    baseline.h1,
    baseline.h4,
    baseline.d1,
    baseline.ticker,
    baseline.marketIntelligence,
    evaluateHardFilter(m15Failed, baseline.h1, baseline.h4, baseline.marketIntelligence, baseline.dataIntegrity),
    healthyFlow,
    baseline.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.engines.breakout.state, 'FAKEOUT_TRAP');
  assert.equal(behavior.fourPillars.liquiditySupport.state, 'THIN_OR_TRAP');
  assert.notEqual(behavior.fourPillars.executionEligibility.state, 'ELIGIBLE');

  const radar = computeZecRadar(
    m15Failed,
    baseline.h1,
    baseline.h4,
    baseline.d1,
    baseline.ticker,
    baseline.hardFilter,
    healthyFlow,
    behavior,
    undefined,
    baseline.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.crossMarket.scenarios.find((s) => s.id === 'FAKE_BREAKOUT')?.active, true);
  assert.equal(radar.futuresPlan.opportunityState, 'INVALIDATED');
  assert.equal(radar.spotPlan.opportunityState, 'INVALIDATED');
  assert.equal(radar.futuresPlan.invalidationConditions[1].triggered, true);
});

test('60. Failed bearish reclaim (newer closed candle above swept priorHigh) transitions to SWEEP_REJECTION instead of remaining BEARISH_SWEEP', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) =>
    jsonResponse(buildHealthyPayload(url, { zecStartPrice: 900, zecStepPerBar: -0.9 }))
  );
  const bearSnap = await buildFullSnapshot();
  const bearFlow = await fetchFuturesAndFlowSnapshot(bearSnap.ticker.lastPrice);

  const raw15m = buildBase15mRawCandles(230, baseNow, { startPrice: 900, step: -0.8, highPad: 0.7, lowPad: 0.9 });
  const ceiling = raw15m[raw15m.length - 4].high;
  for (let i = raw15m.length - 33; i < raw15m.length - 3; i++) {
    raw15m[i].high = Math.min(raw15m[i].high, ceiling - 1.0);
    raw15m[i].open = Math.min(raw15m[i].open, ceiling - 2.5);
    raw15m[i].close = Math.min(raw15m[i].close, ceiling - 3.0);
    raw15m[i].low = Math.min(raw15m[i].low, ceiling - 9.0);
  }
  const priorHigh = Math.max(...raw15m.slice(-33, -3).map((c) => c.high));

  // Older bar t-1 swept above priorHigh and rejected below it, then latestClosed bar t reclaimed ABOVE priorHigh (without sweeping priorLow)
  const tMinus1 = raw15m.length - 2;
  raw15m[tMinus1].open = priorHigh - 1.0;
  raw15m[tMinus1].high = priorHigh + 4.5;
  raw15m[tMinus1].close = priorHigh - 2.0;
  raw15m[tMinus1].low = priorHigh - 3.0;

  const tLatest = raw15m.length - 1;
  raw15m[tLatest].open = priorHigh - 1.5;
  raw15m[tLatest].low = priorHigh - 2.0;
  raw15m[tLatest].high = priorHigh + 7.5;
  raw15m[tLatest].close = priorHigh + 6.0;

  const m15FailedBear = enrichCandles(raw15m, '15m', 100, baseNow);
  assert.equal(m15FailedBear.liquiditySweep.type, 'SWEEP_REJECTION');

  const behavior = await computeBehaviorIntelligence(
    raw15m,
    m15FailedBear,
    bearSnap.h1,
    bearSnap.h4,
    bearSnap.d1,
    bearSnap.ticker,
    bearSnap.marketIntelligence,
    bearSnap.hardFilter,
    bearFlow,
    bearSnap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.engines.breakout.state, 'FAKEOUT_TRAP');
  const radar = computeZecRadar(
    m15FailedBear,
    bearSnap.h1,
    bearSnap.h4,
    bearSnap.d1,
    bearSnap.ticker,
    bearSnap.hardFilter,
    bearFlow,
    behavior,
    undefined,
    bearSnap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.crossMarket.scenarios.find((s) => s.id === 'FAKE_BREAKOUT')?.active, true);
  assert.equal(radar.futuresPlan.opportunityState, 'INVALIDATED');
});

test('61. Outside-bar sweep ambiguity uses candle polarity and rejection evidence rather than unconditional BULLISH_SWEEP priority', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  const makeBoxedSeries = () => {
    const raw = buildBase15mRawCandles(230, baseNow, { startPrice: 700, step: 0.01, highPad: 2.0, lowPad: 2.0 });
    for (let i = raw.length - 33; i < raw.length - 3; i++) {
      raw[i].open = 700;
      raw[i].close = 701;
      raw[i].high = 705;
      raw[i].low = 695;
    }
    raw[raw.length - 3] = { ...raw[raw.length - 3], open: 700, close: 700.5, high: 703, low: 697 };
    raw[raw.length - 2] = { ...raw[raw.length - 2], open: 700, close: 700.5, high: 703, low: 697 };
    return raw;
  };

  // 1) Outside bar with bearish polarity + upper rejection wick -> BEARISH_SWEEP (not BULLISH_SWEEP!)
  const bearOutside = makeBoxedSeries();
  bearOutside[bearOutside.length - 1] = {
    ...bearOutside[bearOutside.length - 1],
    open: 702,
    high: 716, // > priorHigh 705
    low: 693,  // < priorLow 695
    close: 697, // inside [695, 705], bearish close + huge upper wick
  };
  const m15BearOutside = enrichCandles(bearOutside, '15m', 100, baseNow);
  assert.equal(m15BearOutside.liquiditySweep.type, 'BEARISH_SWEEP');

  // 2) Outside bar with bullish polarity + lower absorption wick -> BULLISH_SWEEP
  const bullOutside = makeBoxedSeries();
  bullOutside[bullOutside.length - 1] = {
    ...bullOutside[bullOutside.length - 1],
    open: 698,
    low: 684,  // < priorLow 695
    high: 707, // > priorHigh 705
    close: 703, // inside [695, 705], bullish close + huge lower wick
  };
  const m15BullOutside = enrichCandles(bullOutside, '15m', 100, baseNow);
  assert.equal(m15BullOutside.liquiditySweep.type, 'BULLISH_SWEEP');

  // 3) Symmetric neutral doji outside bar -> NONE (no arbitrary directional bias)
  const neutralOutside = makeBoxedSeries();
  neutralOutside[neutralOutside.length - 1] = {
    ...neutralOutside[neutralOutside.length - 1],
    open: 700,
    high: 710,
    low: 690,
    close: 700,
  };
  const m15NeutralOutside = enrichCandles(neutralOutside, '15m', 100, baseNow);
  assert.equal(m15NeutralOutside.liquiditySweep.type, 'NONE');
});

test('62. No confirmed reclaim (breakdown close or bearish dump stalling at low) does not manufacture a valid sweep', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  const rawBreakdown = buildBase15mRawCandles(230, baseNow, { startPrice: 700, step: 0.01, highPad: 2.0, lowPad: 2.0 });
  for (let i = rawBreakdown.length - 33; i < rawBreakdown.length - 3; i++) {
    rawBreakdown[i].open = 700;
    rawBreakdown[i].close = 701;
    rawBreakdown[i].high = 705;
    rawBreakdown[i].low = 695;
  }
  // Weak non-reclaim bearish dump inside priorHigh closing barely above priorLow (695.1) near bottom of range (closePos < 0.2)
  rawBreakdown[rawBreakdown.length - 1] = {
    ...rawBreakdown[rawBreakdown.length - 1],
    open: 703,
    high: 704,
    low: 693.5,
    close: 695.1,
  };
  const m15NoReclaim = enrichCandles(rawBreakdown, '15m', 100, baseNow);
  assert.equal(m15NoReclaim.liquiditySweep.type, 'NONE');

  // Pure breakdown below priorLow
  rawBreakdown[rawBreakdown.length - 1].close = 692;
  const m15Broken = enrichCandles(rawBreakdown, '15m', 100, baseNow);
  assert.equal(m15Broken.liquiditySweep.type, 'NONE');
});

test('63. Missing or insufficient candle history returns safe NONE liquiditySweep without fabricated evidence', () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  const emptySweep = detectLiquiditySweep([]);
  assert.equal(emptySweep.type, 'NONE');
  assert.equal(emptySweep.sweptLevel, null);

  const shortRaw = buildBase15mRawCandles(20, baseNow);
  const shortSnap = enrichCandles(shortRaw, '15m', 100, baseNow);
  assert.equal(shortSnap.liquiditySweep.type, 'NONE');
  assert.equal(shortSnap.liquiditySweep.sweptLevel, null);
  assert.equal(detectLiquiditySweep(shortSnap.candles.slice(0, 20)).type, 'NONE');
});

function buildAlignedRawTfCandles(
  count: number,
  intervalMs: number,
  now: number,
  options?: { startPrice?: number; step?: number; highPad?: number; lowPad?: number; buyRatio?: number; boostLastVolume?: boolean }
) {
  const currentBucket = Math.floor(now / intervalMs) * intervalMs;
  const startTs = currentBucket - (count - 1) * intervalMs;
  const startPrice = options?.startPrice ?? 700;
  const step = options?.step ?? 0.6;
  const highPad = options?.highPad ?? 0.9;
  const lowPad = options?.lowPad ?? 0.9;
  const buyRatio = options?.buyRatio ?? (step >= 0 ? 0.64 : 0.36);
  const rows = [];
  for (let i = 0; i < count; i++) {
    const open = Math.max(5, startPrice + i * step);
    const body = step >= 0 ? Math.max(0.35, step * 0.85) : Math.min(-0.35, step * 0.85);
    const close = Math.max(5, open + body);
    const high = Math.max(open, close) + highPad;
    const low = Math.max(1, Math.min(open, close) - lowPad);
    const isLastClosed = (options?.boostLastVolume ?? true) && i === count - 2;
    const volume = isLastClosed ? 3200 : 1400 + (i % 3) * 120;
    const quoteVolume = volume * close;
    rows.push({
      timestamp: startTs + i * intervalMs,
      closeTime: startTs + (i + 1) * intervalMs - 1,
      provider: 'BINANCE' as const,
      hasTakerFlow: true,
      open,
      high,
      low,
      close,
      volume,
      quoteVolume,
      takerBuyBaseVolume: volume * buyRatio,
      takerBuyQuoteVolume: quoteVolume * buyRatio,
    });
  }
  return rows;
}

test('64. NEW_SHORTS opposing LONG lowers posScore, blocks CONFIRMED LONG, and downgrades behavior eligibility', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  // Bullish macro/structure candidate (LONG) facing NEW_SHORTS (1H down + OI up)
  const raw1h = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0.75, buyRatio: 0.62 });
  raw1h[raw1h.length - 3].close = raw1h[raw1h.length - 3].open + 2.0;
  raw1h[raw1h.length - 2].close = raw1h[raw1h.length - 3].close * 0.992; // -0.8% 1H price move -> NEW_SHORTS
  const h1Bear1hMove = enrichCandles(raw1h, '1h', 100, baseNow);

  const flowNewShorts = {
    ...baseFlow,
    oiChange15mPct: 0.25,
    oiChange1hPct: 0.85,
    oiChange4hPct: 1.1,
    futuresCvd15mUsd: 40_000,
    futuresCvd4hUsd: 80_000,
  };
  const behavior = await computeBehaviorIntelligence(
    buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.72, buyRatio: 0.63 }),
    snap.m15,
    h1Bear1hMove,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.marketIntelligence,
    snap.hardFilter,
    flowNewShorts,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.fourPillars.directionalBias.bias, 'BULLISH');
  assert.equal(behavior.fourPillars.positioning.state, 'NEW_SHORTS');
  assert.equal(behavior.fourPillars.executionEligibility.state, 'WATCH_ONLY');

  const radar = computeZecRadar(
    snap.m15,
    h1Bear1hMove,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.hardFilter,
    flowNewShorts,
    behavior,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.futuresPlan.direction, 'LONG');
  assert.ok(radar.fourAxes.positioningQuality.score < 60);
  assert.equal(radar.fourAxes.executionEligibility.eligible, false);
  assert.notEqual(radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.notEqual(radar.spotPlan.opportunityState, 'CONFIRMED');
});

test('65. NEW_LONGS opposing SHORT lowers posScore, blocks CONFIRMED SHORT, and downgrades behavior eligibility', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url, { zecStartPrice: 900, zecStepPerBar: -0.9 })));
  const bearSnap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(bearSnap.ticker.lastPrice);

  const raw15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 900, step: -0.8, buyRatio: 0.36 });
  const raw1h = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 900, step: -0.9, buyRatio: 0.36 });
  // Latest closed 1H bar ticks +0.7% while 4H/1D/15m remain bearish -> NEW_LONGS opposing SHORT bias
  raw1h[raw1h.length - 2].close = raw1h[raw1h.length - 3].close * 1.007;
  const raw4h = buildAlignedRawTfCandles(230, 14_400_000, baseNow, { startPrice: 900, step: -0.9, buyRatio: 0.36 });
  const raw1d = buildAlignedRawTfCandles(230, 86_400_000, baseNow, { startPrice: 900, step: -0.9, buyRatio: 0.36 });

  const m15 = enrichCandles(raw15m, '15m', 100, baseNow);
  const h1 = enrichCandles(raw1h, '1h', 100, baseNow);
  const h4 = enrichCandles(raw4h, '4h', 100, baseNow);
  const d1 = enrichCandles(raw1d, '1d', 100, baseNow);
  const ticker = { ...bearSnap.ticker, lastPrice: m15.latestClosed.close };
  const hf = evaluateHardFilter(m15, h1, h4, bearSnap.marketIntelligence, bearSnap.dataIntegrity);

  const flowNewLongs = {
    ...baseFlow,
    oiChange15mPct: 0.2,
    oiChange1hPct: 0.75,
    oiChange4hPct: 0.9,
    futuresCvd15mUsd: -80_000,
    futuresCvd4hUsd: -160_000,
    spotOrderbookImbalancePct: -20,
    orderbookImbalancePct: -20,
    whaleBuyUsd: 0,
    whaleSellUsd: 90_000,
  };
  const behavior = await computeBehaviorIntelligence(
    raw15m,
    m15,
    h1,
    h4,
    d1,
    ticker,
    bearSnap.marketIntelligence,
    hf,
    flowNewLongs,
    bearSnap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.fourPillars.directionalBias.bias, 'BEARISH');
  assert.equal(behavior.fourPillars.positioning.state, 'NEW_LONGS');
  assert.equal(behavior.fourPillars.executionEligibility.state, 'WATCH_ONLY');

  const radar = computeZecRadar(
    m15,
    h1,
    h4,
    d1,
    ticker,
    hf,
    flowNewLongs,
    behavior,
    undefined,
    bearSnap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.futuresPlan.direction, 'SHORT');
  assert.ok(radar.fourAxes.positioningQuality.score < 60);
  assert.equal(radar.fourAxes.executionEligibility.eligible, false);
  assert.notEqual(radar.futuresPlan.opportunityState, 'CONFIRMED');
});

test('66. ALIGNED_SELL + DISTRIBUTING + negative depth oppose LONG in liqScore, posScore, flowDeteriorating, and eligibility', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  // Bullish price structure, but Spot & Futures CVD are aligned sell and orderbook/whales are distributing
  const raw15mSell = buildAlignedRawTfCandles(230, 900_000, baseNow, {
    startPrice: 600,
    step: 0.7,
    buyRatio: 0.34,
  });
  const m15Sell = enrichCandles(raw15mSell, '15m', 100, baseNow);
  const hf = evaluateHardFilter(m15Sell, snap.h1, snap.h4, snap.marketIntelligence, snap.dataIntegrity);

  const flowDistributing = {
    ...baseFlow,
    oiChange15mPct: 0.2,
    oiChange1hPct: 0.55,
    oiChange4hPct: 0.8,
    futuresCvd15mUsd: -90_000,
    futuresCvd4hUsd: -240_000,
    spotOrderbookImbalancePct: -24,
    orderbookImbalancePct: -24,
    whaleBuyUsd: 5_000,
    whaleSellUsd: 160_000,
    largeBuyCount: 0,
    largeSellCount: 5,
  };
  const behavior = await computeBehaviorIntelligence(
    raw15mSell,
    m15Sell,
    snap.h1,
    snap.h4,
    snap.d1,
    { ...snap.ticker, lastPrice: m15Sell.latestClosed.close },
    snap.marketIntelligence,
    hf,
    flowDistributing,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.engines.cvd.flowDivergence, 'ALIGNED_SELL');
  assert.equal(behavior.engines.whaleActivity.whaleBias, 'DISTRIBUTING');
  assert.equal(behavior.fourPillars.executionEligibility.state, 'WATCH_ONLY');

  const radar = computeZecRadar(
    m15Sell,
    snap.h1,
    snap.h4,
    snap.d1,
    { ...snap.ticker, lastPrice: m15Sell.latestClosed.close },
    hf,
    flowDistributing,
    behavior,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.futuresPlan.direction, 'LONG');
  assert.ok(radar.fourAxes.liquidityConfirmation.score < 50);
  assert.ok(radar.fourAxes.positioningQuality.score < 60);
  assert.equal(radar.futuresPlan.invalidationConditions[2].triggered, true);
  assert.equal(radar.spotPlan.invalidationConditions[2].triggered, true);
  assert.equal(radar.fourAxes.executionEligibility.eligible, false);
  assert.notEqual(radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.notEqual(radar.spotPlan.opportunityState, 'CONFIRMED');
});

test('67. ALIGNED_BUY + ACCUMULATING + positive imbalance oppose SHORT in liqScore, posScore, flowDeteriorating, and eligibility', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url, { zecStartPrice: 900, zecStepPerBar: -0.9 })));
  const bearSnap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(bearSnap.ticker.lastPrice);

  const raw15mBuy = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 900, step: -0.8, buyRatio: 0.68 });
  const raw1h = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 900, step: -0.9, buyRatio: 0.66 });
  const raw4h = buildAlignedRawTfCandles(230, 14_400_000, baseNow, { startPrice: 900, step: -0.9, buyRatio: 0.65 });
  const raw1d = buildAlignedRawTfCandles(230, 86_400_000, baseNow, { startPrice: 900, step: -0.9, buyRatio: 0.65 });
  const m15 = enrichCandles(raw15mBuy, '15m', 100, baseNow);
  const h1 = enrichCandles(raw1h, '1h', 100, baseNow);
  const h4 = enrichCandles(raw4h, '4h', 100, baseNow);
  const d1 = enrichCandles(raw1d, '1d', 100, baseNow);
  const ticker = { ...bearSnap.ticker, lastPrice: m15.latestClosed.close };
  const hf = evaluateHardFilter(m15, h1, h4, bearSnap.marketIntelligence, bearSnap.dataIntegrity);

  const flowAccumulating = {
    ...baseFlow,
    oiChange15mPct: 0.15,
    oiChange1hPct: 0.5,
    oiChange4hPct: 0.8,
    futuresCvd15mUsd: 110_000,
    futuresCvd4hUsd: 260_000,
    spotOrderbookImbalancePct: 24,
    orderbookImbalancePct: 24,
    whaleBuyUsd: 150_000,
    whaleSellUsd: 5_000,
    largeBuyCount: 5,
    largeSellCount: 0,
  };
  const behavior = await computeBehaviorIntelligence(
    raw15mBuy,
    m15,
    h1,
    h4,
    d1,
    ticker,
    bearSnap.marketIntelligence,
    hf,
    flowAccumulating,
    bearSnap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.engines.cvd.flowDivergence, 'ALIGNED_BUY');
  assert.equal(behavior.engines.whaleActivity.whaleBias, 'ACCUMULATING');
  assert.equal(behavior.fourPillars.directionalBias.bias, 'BEARISH');
  assert.equal(behavior.fourPillars.executionEligibility.state, 'WATCH_ONLY');

  const radar = computeZecRadar(
    m15,
    h1,
    h4,
    d1,
    ticker,
    hf,
    flowAccumulating,
    behavior,
    undefined,
    bearSnap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.futuresPlan.direction, 'SHORT');
  assert.ok(radar.fourAxes.liquidityConfirmation.score < 50);
  assert.ok(radar.fourAxes.positioningQuality.score < 60);
  assert.equal(radar.futuresPlan.invalidationConditions[2].triggered, true);
  assert.equal(radar.fourAxes.executionEligibility.eligible, false);
  assert.notEqual(radar.futuresPlan.opportunityState, 'CONFIRMED');
});

test('68. Materially negative Spot and Futures CVD with takerBuySellRatio > 1.02 cannot classify FRESH_LONG_BUILDUP', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  const raw15mNeg = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.65, buyRatio: 0.35 });
  const raw1hUp = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0.65, buyRatio: 0.55 });
  raw1hUp[raw1hUp.length - 2].close = raw1hUp[raw1hUp.length - 3].close * 1.008; // +0.8% 1H price move -> NEW_LONGS with OI up
  const h1Up = enrichCandles(raw1hUp, '1h', 100, baseNow);
  const m15Neg = enrichCandles(raw15mNeg, '15m', 100, baseNow);
  const hf = evaluateHardFilter(m15Neg, h1Up, snap.h4, snap.marketIntelligence, snap.dataIntegrity);

  const flowContradictory = {
    ...baseFlow,
    oiChange15mPct: 0.25,
    oiChange1hPct: 0.85,
    oiChange4hPct: 1.2,
    takerBuySellRatio: 1.22,
    futuresCvd15mUsd: -85_000,
    futuresCvd4hUsd: -210_000,
  };
  const behavior = await computeBehaviorIntelligence(
    raw15mNeg,
    m15Neg,
    h1Up,
    snap.h4,
    snap.d1,
    { ...snap.ticker, lastPrice: m15Neg.latestClosed.close },
    snap.marketIntelligence,
    hf,
    flowContradictory,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.fourPillars.positioning.state, 'NEW_LONGS');
  assert.equal(behavior.engines.cvd.flowDivergence, 'ALIGNED_SELL');
  assert.notEqual(behavior.regime, 'FRESH_LONG_BUILDUP');

  const radar = computeZecRadar(
    m15Neg,
    h1Up,
    snap.h4,
    snap.d1,
    { ...snap.ticker, lastPrice: m15Neg.latestClosed.close },
    hf,
    flowContradictory,
    behavior,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  assert.ok(radar.fourAxes.positioningQuality.score < 60);
  assert.notEqual(radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.notEqual(radar.spotPlan.opportunityState, 'CONFIRMED');
});

test('69. Futures buying cannot silently mask significant Spot selling in bullScore, breakout, FRESH_LONG_BUILDUP, or plans', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  // Use NEUTRAL 4H so bullishProbPct stays below the 88 ceiling cap and reflects CVD delta cleanly
  const h4Neutral = { ...snap.h4, trendBias: 'NEUTRAL' as const };
  const raw1hUp = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0.6, buyRatio: 0.55 });
  raw1hUp[raw1hUp.length - 2].close = raw1hUp[raw1hUp.length - 3].close * 1.007;
  const h1Up = enrichCandles(raw1hUp, '1h', 100, baseNow);

  // Spot CVD materially negative on both 15m and 4h, while Futures CVD is strongly positive
  const raw15mSpotSell = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.6, buyRatio: 0.36 });
  raw15mSpotSell[raw15mSpotSell.length - 2].close = raw15mSpotSell[raw15mSpotSell.length - 3].high + 6.0;
  raw15mSpotSell[raw15mSpotSell.length - 2].high = raw15mSpotSell[raw15mSpotSell.length - 2].close + 1.0;
  const m15SpotSell = enrichCandles(raw15mSpotSell, '15m', 100, baseNow);
  const hf = evaluateHardFilter(m15SpotSell, h1Up, h4Neutral, snap.marketIntelligence, snap.dataIntegrity);

  const flowFuturesChasing = {
    ...baseFlow,
    oiChange15mPct: 0.22,
    oiChange1hPct: 0.7,
    oiChange4hPct: 1.0,
    takerBuySellRatio: 1.25,
    futuresCvd15mUsd: 260_000,
    futuresCvd4hUsd: 5_500_000,
    spotTradesObserved: false,
    futTradesObserved: false,
    spotDepthObserved: false,
    futuresDepthObserved: false,
  };
  const behaviorMasked = await computeBehaviorIntelligence(
    raw15mSpotSell,
    m15SpotSell,
    h1Up,
    h4Neutral,
    snap.d1,
    { ...snap.ticker, lastPrice: m15SpotSell.latestClosed.close },
    snap.marketIntelligence,
    hf,
    flowFuturesChasing,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behaviorMasked.engines.cvd.flowDivergence, 'FUTURES_LED');
  assert.ok(behaviorMasked.engines.cvd.spotCvd4hUsd < -25_000);
  assert.ok(behaviorMasked.engines.cvd.spotCvd15mUsd < -5_000);
  assert.notEqual(behaviorMasked.regime, 'FRESH_LONG_BUILDUP');
  assert.notEqual(behaviorMasked.engines.breakout.state, 'CONFIRMED_BREAKOUT');

  // Compare against genuinely aligned Spot + Futures buying to confirm bullScore did not get +6 masked boost
  const raw15mSpotBuy = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.6, buyRatio: 0.64 });
  raw15mSpotBuy[raw15mSpotBuy.length - 2].close = raw15mSpotSell[raw15mSpotSell.length - 2].close;
  raw15mSpotBuy[raw15mSpotBuy.length - 2].high = raw15mSpotSell[raw15mSpotSell.length - 2].high;
  const m15SpotBuy = enrichCandles(raw15mSpotBuy, '15m', 100, baseNow);
  const behaviorAligned = await computeBehaviorIntelligence(
    raw15mSpotBuy,
    m15SpotBuy,
    h1Up,
    h4Neutral,
    snap.d1,
    { ...snap.ticker, lastPrice: m15SpotBuy.latestClosed.close },
    snap.marketIntelligence,
    evaluateHardFilter(m15SpotBuy, h1Up, h4Neutral, snap.marketIntelligence, snap.dataIntegrity),
    flowFuturesChasing,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.ok(
    behaviorMasked.engines.structure.bullishProbPct < behaviorAligned.engines.structure.bullishProbPct,
    'Materially negative Spot CVD must lower bullish probability rather than being masked by Futures buying'
  );

  const radarMasked = computeZecRadar(
    m15SpotSell,
    h1Up,
    h4Neutral,
    snap.d1,
    { ...snap.ticker, lastPrice: m15SpotSell.latestClosed.close },
    hf,
    flowFuturesChasing,
    behaviorMasked,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radarMasked.spotIntelligence.accumulationSignal, 'DISTRIBUTING');
  assert.ok(radarMasked.crossMarket.divergenceLabel.includes('Spot Selling'));
  assert.equal(radarMasked.spotPlan.invalidationConditions[2].triggered, true);
  assert.equal(radarMasked.futuresPlan.invalidationConditions[2].triggered, true);
  assert.notEqual(radarMasked.spotPlan.opportunityState, 'CONFIRMED');
  assert.notEqual(radarMasked.futuresPlan.opportunityState, 'CONFIRMED');
});

test('70. SHORT_COVERING persists when 4h OI is falling and 15m OI is non-positive despite noisy 1h OI rollover', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  const raw15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.7, buyRatio: 0.64 });
  const raw1hUp = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0.7, buyRatio: 0.64 });
  raw1hUp[raw1hUp.length - 2].close = raw1hUp[raw1hUp.length - 3].close * 1.008; // +0.8% 1H price move
  const h1Up = enrichCandles(raw1hUp, '1h', 100, baseNow);

  const noisy1hRolloverFlow = {
    ...baseFlow,
    oiChange15mPct: -0.05,
    oiChange1hPct: 0.35, // noisy positive 1h window rollover
    oiChange4hPct: -1.45, // broader 4h OI clearly falling
    futuresCvd15mUsd: 65_000,
    futuresCvd4hUsd: 160_000,
  };
  const behavior = await computeBehaviorIntelligence(
    raw15m,
    snap.m15,
    h1Up,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.marketIntelligence,
    snap.hardFilter,
    noisy1hRolloverFlow,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.fourPillars.positioning.state, 'SHORT_COVERING');
  assert.equal(behavior.regime, 'SHORT_SQUEEZE');
  assert.equal(behavior.fourPillars.executionEligibility.state, 'WATCH_ONLY');

  const radar = computeZecRadar(
    snap.m15,
    h1Up,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.hardFilter,
    noisy1hRolloverFlow,
    behavior,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.crossMarket.scenarios.find((s) => s.id === 'LONG_BUILDUP')?.active, false);
  assert.equal(radar.crossMarket.scenarios.find((s) => s.id === 'SHORT_COVERING')?.active, true);
  assert.notEqual(radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.notEqual(radar.spotPlan.opportunityState, 'CONFIRMED');
});

test('71. SHORT_COVERING takes precedence over breakout without fresh OI confirmation, and bearish breakouts use bearish flow descriptions', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  // Force BOS_BULLISH + high volume + positive CVD while 1H price rises and OI contracts (SHORT_COVERING)
  const raw15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.7, buyRatio: 0.66 });
  const raw1hUp = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0.7, buyRatio: 0.66 });
  raw1hUp[raw1hUp.length - 2].close = raw1hUp[raw1hUp.length - 3].close * 1.008;
  const h1Up = enrichCandles(raw1hUp, '1h', 100, baseNow);
  const m15BosBull = {
    ...snap.m15,
    structureShift: 'BOS_BULLISH' as const,
    latestClosed: { ...snap.m15.latestClosed, volumeRatio: 1.8 },
  };
  const squeezeFlow = {
    ...baseFlow,
    oiChange15mPct: -0.2,
    oiChange1hPct: -0.85,
    oiChange4hPct: -1.6,
    futuresCvd15mUsd: 130_000,
    futuresCvd4hUsd: 300_000,
  };
  const behaviorSqueeze = await computeBehaviorIntelligence(
    raw15m,
    m15BosBull,
    h1Up,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.marketIntelligence,
    snap.hardFilter,
    squeezeFlow,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behaviorSqueeze.fourPillars.positioning.state, 'SHORT_COVERING');
  assert.notEqual(behaviorSqueeze.engines.breakout.state, 'CONFIRMED_BREAKOUT');
  assert.equal(behaviorSqueeze.engines.breakout.oiConfirmed, false);
  assert.equal(behaviorSqueeze.regime, 'SHORT_SQUEEZE');
  assert.equal(behaviorSqueeze.fourPillars.executionEligibility.state, 'WATCH_ONLY');

  const radarSqueeze = computeZecRadar(
    m15BosBull,
    h1Up,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.hardFilter,
    squeezeFlow,
    behaviorSqueeze,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  assert.notEqual(radarSqueeze.futuresPlan.opportunityState, 'CONFIRMED');
  assert.notEqual(radarSqueeze.spotPlan.opportunityState, 'CONFIRMED');

  // Bearish structural breakout with fresh SHORT positioning must NOT use bullish buying-flow text
  const raw15mBear = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 900, step: -0.8, buyRatio: 0.34 });
  const raw1hBear = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 900, step: -0.9, buyRatio: 0.34 });
  const raw4hBear = buildAlignedRawTfCandles(230, 14_400_000, baseNow, { startPrice: 900, step: -0.9, buyRatio: 0.34 });
  const raw1dBear = buildAlignedRawTfCandles(230, 86_400_000, baseNow, { startPrice: 900, step: -0.9, buyRatio: 0.34 });
  const m15BearBase = enrichCandles(raw15mBear, '15m', 100, baseNow);
  const m15BearBreak = {
    ...m15BearBase,
    structureShift: 'BOS_BEARISH' as const,
    latestClosed: { ...m15BearBase.latestClosed, volumeRatio: 1.7 },
  };
  const h1Bear = enrichCandles(raw1hBear, '1h', 100, baseNow);
  const h4Bear = enrichCandles(raw4hBear, '4h', 100, baseNow);
  const bearBreakFlow = {
    ...baseFlow,
    oiChange15mPct: 0.3,
    oiChange1hPct: 0.9,
    oiChange4hPct: 1.4,
    futuresCvd15mUsd: -140_000,
    futuresCvd4hUsd: -320_000,
  };
  const behBearBreak = await computeBehaviorIntelligence(
    raw15mBear,
    m15BearBreak,
    h1Bear,
    h4Bear,
    enrichCandles(raw1dBear, '1d', 100, baseNow),
    { ...snap.ticker, lastPrice: m15BearBreak.latestClosed.close },
    { ...snap.marketIntelligence, btcTrend15m: 'BEARISH', btcTrend1h: 'BEARISH' },
    evaluateHardFilter(m15BearBreak, h1Bear, h4Bear, { ...snap.marketIntelligence, btcTrend15m: 'BEARISH', btcTrend1h: 'BEARISH' }),
    bearBreakFlow,
    undefined,
    undefined,
    baseNow
  );
  assert.equal(behBearBreak.engines.breakout.state, 'CONFIRMED_BREAKOUT');
  assert.equal(behBearBreak.regime, 'BREAKOUT_CONFIRMED');
  assert.equal(behBearBreak.regimeSummary.includes('تدفق شراء'), false);
  assert.ok(behBearBreak.regimeSummary.includes('تدفق بيع'));
});

test('72. Missing or stale CVD remains unavailable rather than fabricated zero and neutral BALANCED OI avoids arbitrary 74 confidence', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  // CryptoCompare fallback for Spot klines (hasTakerFlow: false) + STALE Futures CVD + neutral BALANCED OI
  installMockFetch((url) => {
    if (url.includes('/fapi/v1/klines')) {
      return jsonResponse({ error: 'Futures klines down' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  const rawCc15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.05, buyRatio: 0.5 }).map((c) => ({
    ...c,
    provider: 'CRYPTOCOMPARE' as const,
    hasTakerFlow: false,
  }));
  const m15Neutral = { ...snap.m15, structureShift: 'CONSOLIDATION' as const };
  const neutralFlow = {
    ...baseFlow,
    oiChange15mPct: 0,
    oiChange1hPct: 0.05,
    oiChange4hPct: 0.08,
    whaleBuyUsd: 0,
    whaleSellUsd: 0,
    spotTradesObserved: false,
    futTradesObserved: false,
    spotDepthObserved: false,
    futuresDepthObserved: false,
  };
  const behUnavailable = await computeBehaviorIntelligence(
    rawCc15m,
    m15Neutral,
    snap.h1,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.marketIntelligence,
    snap.hardFilter,
    neutralFlow,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behUnavailable.engines.cvd.flowDivergence, 'BALANCED');
  assert.equal(behUnavailable.engines.breakout.cvdConfirmed, false);
  assert.equal(behUnavailable.regime, 'ACCUMULATION');
  assert.ok(
    behUnavailable.regimeConfidence < 70,
    `Neutral BALANCED OI without supporting flow must not inflate ACCUMULATION confidence (${behUnavailable.regimeConfidence})`
  );

  const radarUnavailable = computeZecRadar(
    m15Neutral,
    snap.h1,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.hardFilter,
    neutralFlow,
    behUnavailable,
    undefined,
    snap.dataIntegrity,
    false,
    baseNow
  );
  assert.equal(radarUnavailable.crossMarket.divergenceLabel, 'Cross-Market Flow Incomplete');
  assert.equal(radarUnavailable.fourAxes.positioningQuality.cvdAlignment, 'CVD غير متاح');
  assert.ok(radarUnavailable.crossMarket.scenarios.find((s) => s.id === 'LONG_BUILDUP')?.confidenceNote.includes('غير متاح'));
  assert.equal(radarUnavailable.fourAxes.positioningQuality.score, 53); // 45 base + 8 funding (<0.03), zero CVD credit
  assert.equal(radarUnavailable.futuresPlan.opportunityState, 'BLOCKED');
});

test('73. Healthy aligned LONG and SHORT positioning & liquidity preserve CONFIRMED opportunities', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  // 1) Aligned LONG setup -> CONFIRMED Spot & Futures
  installMockFetch((url) => jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.25 })));
  const healthyLong = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(healthyLong.ticker.lastPrice);
  const raw15mLong = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 695, step: 0.25, buyRatio: 0.66 });
  const raw1hLong = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 695, step: 0.25, buyRatio: 0.65 });
  raw1hLong[raw1hLong.length - 2].close = raw1hLong[raw1hLong.length - 3].close * 1.006; // +0.6% 1H price move -> NEW_LONGS
  raw1hLong[raw1hLong.length - 2].high = raw1hLong[raw1hLong.length - 2].close + 22;
  const m15Long = enrichCandles(raw15mLong, '15m', 100, baseNow);
  const h1Long = enrichCandles(raw1hLong, '1h', 100, baseNow);
  const hfLong = evaluateHardFilter(m15Long, h1Long, healthyLong.h4, healthyLong.marketIntelligence, healthyLong.dataIntegrity);
  const alignedLongFlow = {
    ...baseFlow,
    oiChange15mPct: 0.2,
    oiChange1hPct: 0.7,
    oiChange4hPct: 1.2,
    futuresCvd15mUsd: 120_000,
    futuresCvd4hUsd: 260_000,
    spotOrderbookImbalancePct: 24,
    orderbookImbalancePct: 24,
    whaleBuyUsd: 160_000,
    whaleSellUsd: 10_000,
    largeBuyCount: 5,
    largeSellCount: 0,
  };
  const behLong = await computeBehaviorIntelligence(
    raw15mLong,
    m15Long,
    h1Long,
    healthyLong.h4,
    healthyLong.d1,
    { ...healthyLong.ticker, lastPrice: m15Long.latestClosed.close },
    healthyLong.marketIntelligence,
    hfLong,
    alignedLongFlow,
    healthyLong.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behLong.fourPillars.positioning.state, 'NEW_LONGS');
  assert.equal(behLong.fourPillars.executionEligibility.state, 'ELIGIBLE');
  const radarLong = computeZecRadar(
    m15Long,
    h1Long,
    healthyLong.h4,
    healthyLong.d1,
    { ...healthyLong.ticker, lastPrice: m15Long.latestClosed.close },
    hfLong,
    alignedLongFlow,
    behLong,
    undefined,
    healthyLong.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radarLong.futuresPlan.direction, 'LONG');
  assert.equal(radarLong.spotPlan.direction, 'LONG');
  assert.equal(radarLong.futuresPlan.opportunityState, 'CONFIRMED');
  assert.equal(radarLong.spotPlan.opportunityState, 'CONFIRMED');

  // 2) Aligned SHORT setup -> CONFIRMED Futures SHORT (Spot remains LONG-only BLOCKED)
  resetLifecycleStateForTest();
  installMockFetch((url) => jsonResponse(buildHealthyPayload(url, { zecStartPrice: 900, zecStepPerBar: -0.9 })));
  const bearSnap = await buildFullSnapshot();
  const bearFlowBase = await fetchFuturesAndFlowSnapshot(bearSnap.ticker.lastPrice);
  const raw15mShort = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 760, step: -0.45, buyRatio: 0.34 });
  const raw1hShort = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 760, step: -0.45, buyRatio: 0.34 });
  raw1hShort[raw1hShort.length - 2].close = raw1hShort[raw1hShort.length - 3].close * 0.993; // -0.7% 1H move -> NEW_SHORTS
  raw1hShort[raw1hShort.length - 2].low = raw1hShort[raw1hShort.length - 2].close - 22;
  const raw4hShort = buildAlignedRawTfCandles(230, 14_400_000, baseNow, { startPrice: 760, step: -0.45, buyRatio: 0.35 });
  const raw1dShort = buildAlignedRawTfCandles(230, 86_400_000, baseNow, { startPrice: 760, step: -0.45, buyRatio: 0.35 });
  const m15Short = enrichCandles(raw15mShort, '15m', 100, baseNow);
  const h1Short = enrichCandles(raw1hShort, '1h', 100, baseNow);
  const h4Short = enrichCandles(raw4hShort, '4h', 100, baseNow);
  const d1Short = enrichCandles(raw1dShort, '1d', 100, baseNow);
  const tickerShort = { ...bearSnap.ticker, lastPrice: m15Short.latestClosed.close };
  const hfShort = evaluateHardFilter(m15Short, h1Short, h4Short, bearSnap.marketIntelligence, bearSnap.dataIntegrity);
  const alignedShortFlow = {
    ...bearFlowBase,
    oiChange15mPct: 0.25,
    oiChange1hPct: 0.75,
    oiChange4hPct: 1.1,
    futuresCvd15mUsd: -140_000,
    futuresCvd4hUsd: -280_000,
    spotOrderbookImbalancePct: -22,
    orderbookImbalancePct: -22,
    whaleBuyUsd: 0,
    whaleSellUsd: 140_000,
    largeBuyCount: 0,
    largeSellCount: 5,
  };
  const behShort = await computeBehaviorIntelligence(
    raw15mShort,
    m15Short,
    h1Short,
    h4Short,
    d1Short,
    tickerShort,
    bearSnap.marketIntelligence,
    hfShort,
    alignedShortFlow,
    bearSnap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behShort.fourPillars.positioning.state, 'NEW_SHORTS');
  assert.equal(behShort.fourPillars.executionEligibility.state, 'ELIGIBLE');
  const radarShort = computeZecRadar(
    m15Short,
    h1Short,
    h4Short,
    d1Short,
    tickerShort,
    hfShort,
    alignedShortFlow,
    behShort,
    undefined,
    bearSnap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radarShort.futuresPlan.direction, 'SHORT');
  assert.equal(radarShort.futuresPlan.opportunityState, 'CONFIRMED');
  assert.equal(radarShort.spotPlan.opportunityState, 'BLOCKED');
});

test('74. Legitimate countertrend reversal with independent sweep, divergence, and aligned flow confirmation is NOT automatically rejected', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.25 })));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  // Countertrend 4H BEARISH macro, while 15m + 1H turn bullish with BULLISH_SWEEP, BULLISH divergence, ALIGNED_BUY, ACCUMULATING, NEW_LONGS
  const raw15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 695, step: 0.25, buyRatio: 0.66 });
  const raw1h = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 695, step: 0.25, buyRatio: 0.64 });
  const raw4hBear = buildAlignedRawTfCandles(230, 14_400_000, baseNow, { startPrice: 900, step: -0.65, buyRatio: 0.45 });
  const m15Base = enrichCandles(raw15m, '15m', 100, baseNow);
  const m15Reversal = {
    ...m15Base,
    divergence: 'BULLISH' as const,
    liquiditySweep: {
      type: 'BULLISH_SWEEP' as const,
      sweptLevel: m15Base.latestClosed.close - 2.0,
      detail: 'Countertrend sell-side sweep reclaimed at support',
    },
    rejectionBias: 'BULLISH_ABSORPTION' as const,
  };
  const h1Bull = enrichCandles(raw1h, '1h', 100, baseNow);
  const h4BearCounter = enrichCandles(raw4hBear, '4h', 100, baseNow);
  assert.equal(h4BearCounter.trendBias, 'BEARISH');

  const ticker = { ...snap.ticker, lastPrice: m15Reversal.latestClosed.close };
  const hfReversal = evaluateHardFilter(m15Reversal, h1Bull, h4BearCounter, snap.marketIntelligence, snap.dataIntegrity);
  assert.equal(hfReversal.passed, true);

  const flowReversal = {
    ...baseFlow,
    oiChange15mPct: 0.2,
    oiChange1hPct: 0.65,
    oiChange4hPct: 1.0,
    futuresCvd15mUsd: 130_000,
    futuresCvd4hUsd: 260_000,
    spotOrderbookImbalancePct: 24,
    orderbookImbalancePct: 24,
    whaleBuyUsd: 150_000,
    whaleSellUsd: 5_000,
    largeBuyCount: 5,
    largeSellCount: 0,
  };
  const behReversal = await computeBehaviorIntelligence(
    raw15m,
    m15Reversal,
    h1Bull,
    h4BearCounter,
    snap.d1,
    ticker,
    snap.marketIntelligence,
    hfReversal,
    flowReversal,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behReversal.fourPillars.directionalBias.bias, 'BULLISH');
  assert.equal(behReversal.fourPillars.executionEligibility.state, 'ELIGIBLE');

  const radarReversal = computeZecRadar(
    m15Reversal,
    h1Bull,
    h4BearCounter,
    snap.d1,
    ticker,
    hfReversal,
    flowReversal,
    behReversal,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radarReversal.futuresPlan.direction, 'LONG');
  assert.equal(radarReversal.spotPlan.direction, 'LONG');
  assert.equal(radarReversal.futuresPlan.opportunityState, 'CONFIRMED');
  assert.equal(radarReversal.spotPlan.opportunityState, 'CONFIRMED');
});

test('75. Unavailable CVD, OI, Taker, Funding, Top/Global L/S, Volume, and Depth render as "غير متاح" in UI components', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  const makeCcPayload = (url: string) => {
    const intervalSec = url.includes('histoday')
      ? 86_400
      : url.includes('aggregate=4')
        ? 14_400
        : url.includes('histohour')
          ? 3_600
          : 900;
    const count = 230;
    const currentBucketSec = Math.floor(baseNow / (intervalSec * 1000)) * intervalSec;
    const startSec = currentBucketSec - (count - 1) * intervalSec;
    const isBtc = url.includes('fsym=BTC');
    const basePrice = isBtc ? 85_000 : 500;
    const step = isBtc ? 50 : 1.0;
    const data = [];
    for (let i = 0; i < count; i++) {
      const open = basePrice + i * step;
      const close = open + step * 0.85;
      data.push({
        time: startSec + i * intervalSec,
        open,
        high: close + 0.5,
        low: Math.max(1, open - 0.4),
        close,
        volumefrom: 1400 + (i % 3) * 100,
      });
    }
    return { Data: { Data: data } };
  };

  installMockFetch((url) => {
    if (url.includes('fapi.binance.com')) {
      return jsonResponse({ error: 'Futures unavailable' }, 503);
    }
    if (url.includes('/api/v3/depth') || url.includes('/api/v3/aggTrades')) {
      return jsonResponse({ error: 'Spot depth/trades unavailable' }, 503);
    }
    if (url.includes('/api/v3/klines') && (url.includes('symbol=ZECUSDT') || url.includes('symbol=BTCUSDT'))) {
      return jsonResponse({ error: 'Binance spot klines down' }, 503);
    }
    if (url.includes('min-api.cryptocompare.com')) {
      return jsonResponse(makeCcPayload(url));
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snap = await buildFullSnapshot();
  const behaviorHtml = renderToStaticMarkup(
    React.createElement(BehaviorIntelligencePanel, {
      behavior: snap.behaviorIntelligence,
      ticker: snap.ticker,
    })
  );
  const radarHtml = renderToStaticMarkup(
    React.createElement(ZecRadarPanel, {
      radar: snap.zecRadar,
    })
  );

  // BehaviorIntelligencePanel unavailable metrics (CVD, OI, Funding, Taker, Volume + Relative Strength & Whale Activity)
  assert.ok(behaviorHtml.includes('Spot CVD 4H: غير متاح'));
  assert.ok(behaviorHtml.includes('Fut CVD: غير متاح'));
  assert.ok(behaviorHtml.includes('FR غير متاح'));
  assert.ok(behaviorHtml.includes('15m Spot غير متاح · Taker B/S غير متاح'));
  assert.ok(behaviorHtml.includes('Fut غير متاح'));
  assert.ok(behaviorHtml.includes('ETH غير متاح'));
  assert.ok(behaviorHtml.includes('Blocks: غير متاح · Bid Wall غير متاح'));
  assert.ok(!behaviorHtml.includes('Spot CVD 4H: $0'));
  assert.ok(!behaviorHtml.includes('Fut CVD: $0'));
  assert.ok(!behaviorHtml.includes('FR 0.0000%'));
  assert.ok(!behaviorHtml.includes('Taker B/S 1.00'));
  assert.ok(!behaviorHtml.includes('ETH $0'));
  assert.ok(!behaviorHtml.includes('Blocks: 0B / 0S'));
  assert.ok(!/<div class="text-\[11px\] text-slate-500">ZEC vs BTC \(24h\)<\/div><div[^>]*>\+?0\.00%<\/div>/.test(behaviorHtml));
  assert.ok(!/<div class="text-\[11px\] text-slate-500">ZEC vs ETH \(24h\)<\/div><div[^>]*>\+?0\.00%<\/div>/.test(behaviorHtml));
  assert.ok(!/<div class="text-\[11px\] text-slate-500">Net Whale Flow<\/div><div[^>]*>\$0<\/div>/.test(behaviorHtml));
  assert.ok(!/<div class="text-\[11px\] text-slate-500">Book Imbalance<\/div><div[^>]*>\+?0\.00%<\/div>/.test(behaviorHtml));

  // ZecRadarPanel unavailable metrics — assert actual <div> DOM markup, not stale <p> markup
  assert.ok(radarHtml.includes('Spot/Fut غير متاح'));
  assert.ok(radarHtml.includes('<div class="text-[11px] text-slate-500">Spot Order Flow (4H)</div><div class="text-slate-400 font-semibold mt-0.5">غير متاح</div>'));
  assert.ok(radarHtml.includes('<div class="text-[11px] text-slate-500">Spot Book Imbalance</div><div class="text-slate-200 font-semibold mt-0.5">غير متاح</div>'));
  assert.ok(radarHtml.includes('<div class="text-[11px] text-slate-500">Open Interest · 1H Δ</div><div class="text-slate-100 font-semibold mt-0.5"><span class="text-slate-400">غير متاح</span></div>'));
  assert.ok(radarHtml.includes('<div class="text-[11px] text-slate-500">Funding · Basis</div><div class="text-slate-200 font-semibold mt-0.5"><span class="text-slate-400">غير متاح</span></div>'));
  assert.ok(radarHtml.includes('<div class="text-[11px] text-slate-500">Top Traders L/S</div><div class="text-slate-200 font-semibold mt-0.5"><span class="text-slate-400">غير متاح</span></div>'));
  assert.ok(radarHtml.includes('<div class="text-[11px] text-slate-500">Futures 24h Volume</div><div class="text-slate-200 font-semibold mt-0.5">غير متاح</div>'));
  assert.ok(!/<div class="text-\[11px\] text-slate-500">Spot Order Flow \(4H\)<\/div><div[^>]*>\$0<\/div>/.test(radarHtml));
  assert.ok(!/<div class="text-\[11px\] text-slate-500">Spot Book Imbalance<\/div><div[^>]*>0\.0%<\/div>/.test(radarHtml));
  assert.ok(!/<div class="text-\[11px\] text-slate-500">Funding · Basis<\/div><div[^>]*>0\.0000%/.test(radarHtml));
  assert.ok(!/<div class="text-\[11px\] text-slate-500">Top Traders L\/S<\/div><div[^>]*>1\.00/.test(radarHtml));
});

test('76. Genuine observed zero values remain numeric zero ($0 / 0.00%) rather than "غير متاح"', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => {
    const payload = buildHealthyPayload(url, { zeroValues: true });
    if (url.includes('/fapi/v1/premiumIndex')) {
      return jsonResponse({ lastFundingRate: '0', markPrice: '750.00', time: baseNow });
    }
    if (url.includes('/depth')) {
      return jsonResponse({
        bids: [['750.00', '100']],
        asks: [['750.00', '100']],
        T: baseNow,
        E: baseNow,
      });
    }
    if (url.includes('/api/v3/klines') && url.includes('symbol=ZECUSDT') && Array.isArray(payload)) {
      return jsonResponse(
        payload.map((row) => {
          const copy = [...(row as Array<string | number>)];
          copy[7] = '10000';
          copy[10] = '5000'; // Genuine balanced 50/50 -> $0 observed Spot CVD
          return copy;
        })
      );
    }
    return jsonResponse(payload);
  });

  const snap = await buildFullSnapshot();
  assert.equal(snap.behaviorIntelligence.engines.cvd.spotCvdObserved, true);
  assert.equal(snap.behaviorIntelligence.engines.cvd.futuresCvdObserved, true);
  assert.equal(snap.behaviorIntelligence.engines.cvd.takerRatioObserved, true);
  assert.equal(snap.behaviorIntelligence.engines.openInterest.oiObserved, true);
  assert.equal(snap.behaviorIntelligence.engines.openInterest.fundingObserved, true);
  assert.equal(snap.behaviorIntelligence.engines.cvd.spotCvd4hUsd, 0);
  assert.equal(snap.behaviorIntelligence.engines.cvd.futuresCvd4hUsd, 0);
  assert.equal(snap.behaviorIntelligence.engines.cvd.takerBuySellRatio, 0);
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.whalesObserved, true);
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.depthObserved, true);
  assert.equal(snap.behaviorIntelligence.engines.relativeStrength.relObserved, true);
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.whaleNetUsd, 0);
  assert.equal(snap.behaviorIntelligence.engines.whaleActivity.orderbookImbalancePct, 0);

  const behaviorHtml = renderToStaticMarkup(
    React.createElement(BehaviorIntelligencePanel, {
      behavior: snap.behaviorIntelligence,
      ticker: snap.ticker,
    })
  );
  const radarHtml = renderToStaticMarkup(
    React.createElement(ZecRadarPanel, {
      radar: snap.zecRadar,
    })
  );

  assert.ok(behaviorHtml.includes('Spot CVD 4H: $0'));
  assert.ok(behaviorHtml.includes('Fut CVD: $0'));
  assert.ok(behaviorHtml.includes('FR 0.0000%'));
  assert.ok(behaviorHtml.includes('15m Spot $0 · Taker B/S 0.00'));
  assert.ok(behaviorHtml.includes('Blocks: 0B / 0S'));
  assert.ok(behaviorHtml.includes('0.00%'));
  assert.ok(!behaviorHtml.includes('غير متاح'));

  assert.ok(radarHtml.includes('$0'));
  assert.ok(radarHtml.includes('0.0%'));
  assert.ok(radarHtml.includes('0.00%'));
  assert.ok(radarHtml.includes('0.00 (Global 0.00)'));
  assert.ok(!radarHtml.includes('غير متاح'));
});

test('77. Gemini promptPayload distinguishes unavailable null/UNAVAILABLE status from genuine observed zero', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  // Case 1: Futures feeds unavailable -> autonomous evaluation sends null + UNAVAILABLE status (Spot still eligible)
  let capturedPayloadUnavailable: Record<string, unknown> | null = null;
  setGeminiEvaluatorOverrideForTest(async (payload) => {
    capturedPayloadUnavailable = payload as Record<string, unknown>;
    return {
      signal: 'WAIT',
      market: 'SPOT',
      score: 40,
      entry: 749,
      stopLoss: 735,
      tp1: 775,
      tp2: 795,
      tp3: 815,
      checklist: [],
      reason: 'Test wait',
      lessonApplied: 'None',
    };
  });

  installMockFetch((url) => {
    if (url.includes('fapi.binance.com')) {
      return jsonResponse({ error: 'Futures unavailable' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url, { zecStartPrice: 600, zecStepPerBar: 0.45 }));
  });

  const snapUnavail = await buildFullSnapshot();
  const evalUnavail = await evaluateNewClosedCandleAutonomously(
    snapUnavail.m15,
    snapUnavail.h1,
    snapUnavail.h4,
    snapUnavail.d1,
    snapUnavail.hardFilter,
    snapUnavail.marketIntelligence,
    snapUnavail.behaviorIntelligence,
    true,
    undefined,
    snapUnavail.dataIntegrity
  );

  assert.ok(
    capturedPayloadUnavailable,
    `Gemini evaluator should receive prompt payload when Spot is actionable (note: ${evalUnavail.note})`
  );
  const behUnavail = (capturedPayloadUnavailable as { behavioralEngine: ReturnType<typeof buildGeminiBehavioralPromptContext> })
    .behavioralEngine;
  assert.equal(behUnavail.openInterest.status, 'UNAVAILABLE');
  assert.equal(behUnavail.openInterest.oiUsd, null);
  assert.equal(behUnavail.openInterest.oiChange1hPct, null);
  assert.equal(behUnavail.openInterest.fundingRatePct, null);
  assert.equal(behUnavail.openInterest.markPrice, null);
  assert.equal(behUnavail.cvd.futuresCvdStatus, 'UNAVAILABLE');
  assert.equal(behUnavail.cvd.futuresCvd15mUsd, null);
  assert.equal(behUnavail.cvd.futuresCvd4hUsd, null);
  assert.equal(behUnavail.cvd.takerRatioStatus, 'UNAVAILABLE');
  assert.equal(behUnavail.cvd.takerBuySellRatio, null);
  assert.equal(behUnavail.cvd.futuresVolume24hUsd, null);
  assert.equal(behUnavail.cvd.spotCvdStatus, 'OBSERVED');
  assert.equal(typeof behUnavail.cvd.spotCvd4hUsd, 'number');
  assert.ok(behUnavail.availability.unavailableFields.includes('openInterest'));
  assert.ok(behUnavail.availability.unavailableFields.includes('futuresCvd'));
  assert.ok(behUnavail.availability.unavailableFields.includes('takerBuySellRatio'));

  // Spot CVD explicitly unavailable when spotCvdObserved is false
  const spotUnavailCtx = buildGeminiBehavioralPromptContext({
    ...snapUnavail.behaviorIntelligence,
    engines: {
      ...snapUnavail.behaviorIntelligence.engines,
      cvd: {
        ...snapUnavail.behaviorIntelligence.engines.cvd,
        spotCvdObserved: false,
      },
    },
  });
  assert.equal(spotUnavailCtx.cvd.spotCvdStatus, 'UNAVAILABLE');
  assert.equal(spotUnavailCtx.cvd.spotCvd15mUsd, null);
  assert.equal(spotUnavailCtx.cvd.spotCvd4hUsd, null);
  assert.ok(spotUnavailCtx.availability.unavailableFields.includes('spotCvd'));

  // Case 2: Genuine observed zeros keep numeric 0 + OBSERVED status + empty unavailableFields
  resetLifecycleStateForTest();
  let capturedPayloadZero: Record<string, unknown> | null = null;
  setGeminiEvaluatorOverrideForTest(async (payload) => {
    capturedPayloadZero = payload as Record<string, unknown>;
    return {
      signal: 'WAIT',
      market: 'FUTURES',
      score: 40,
      entry: 749,
      stopLoss: 735,
      tp1: 775,
      tp2: 795,
      tp3: 815,
      checklist: [],
      reason: 'Test wait zero',
      lessonApplied: 'None',
    };
  });

  installMockFetch((url) => {
    const payload = buildHealthyPayload(url, { zeroValues: true, zecStartPrice: 600, zecStepPerBar: 0.45 });
    if (url.includes('/fapi/v1/premiumIndex')) {
      return jsonResponse({ lastFundingRate: '0', markPrice: '750.00', time: baseNow });
    }
    if (url.includes('/depth')) {
      return jsonResponse({
        bids: [['750.00', '100']],
        asks: [['750.00', '100']],
        T: baseNow,
        E: baseNow,
      });
    }
    if (url.includes('/api/v3/klines') && url.includes('symbol=ZECUSDT') && Array.isArray(payload)) {
      return jsonResponse(
        payload.map((row) => {
          const copy = [...(row as Array<string | number>)];
          copy[7] = '10000';
          copy[10] = '5000';
          return copy;
        })
      );
    }
    return jsonResponse(payload);
  });

  const snapZero = await buildFullSnapshot();
  const evalZero = await evaluateNewClosedCandleAutonomously(
    snapZero.m15,
    snapZero.h1,
    snapZero.h4,
    snapZero.d1,
    snapZero.hardFilter,
    snapZero.marketIntelligence,
    snapZero.behaviorIntelligence,
    true,
    undefined,
    snapZero.dataIntegrity
  );

  assert.ok(
    capturedPayloadZero,
    `Gemini evaluator should receive prompt payload for genuine observed zero feeds (note: ${evalZero.note})`
  );
  const behZero = (capturedPayloadZero as { behavioralEngine: ReturnType<typeof buildGeminiBehavioralPromptContext> })
    .behavioralEngine;
  assert.equal(behZero.openInterest.status, 'OBSERVED');
  assert.equal(behZero.openInterest.oiUsd, 0);
  assert.equal(behZero.openInterest.oiChange1hPct, 0);
  assert.equal(behZero.openInterest.fundingRatePct, 0);
  assert.equal(behZero.cvd.spotCvdStatus, 'OBSERVED');
  assert.equal(behZero.cvd.spotCvd4hUsd, 0);
  assert.equal(behZero.cvd.futuresCvdStatus, 'OBSERVED');
  assert.equal(behZero.cvd.futuresCvd4hUsd, 0);
  assert.equal(behZero.cvd.takerRatioStatus, 'OBSERVED');
  assert.equal(behZero.cvd.takerBuySellRatio, 0);
  assert.equal(behZero.cvd.futuresVolume24hUsd, 0);
  assert.equal(behZero.whaleActivity.status, 'OBSERVED');
  assert.equal(behZero.whaleActivity.whaleNetUsd, 0);
  assert.equal(behZero.whaleActivity.orderbookImbalancePct, 0);
  assert.equal(behZero.relativeStrength.status, 'OBSERVED');
  assert.equal(behZero.relativeStrength.ethPrice, 3420);
  assert.deepEqual(behZero.availability.unavailableFields, []);
});

test('78. Tiny +0.02% 15m OI tick cannot convert -1.45% 4H OI unwind into NEW_LONGS or CONFIRMED LONG', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  const raw15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.7, buyRatio: 0.64 });
  const raw1hUp = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0.7, buyRatio: 0.64 });
  raw1hUp[raw1hUp.length - 2].close = raw1hUp[raw1hUp.length - 3].close * 1.008;
  raw1hUp[raw1hUp.length - 2].high = raw1hUp[raw1hUp.length - 2].close + 22;
  const h1Up = enrichCandles(raw1hUp, '1h', 100, baseNow);

  const tiny15mStabilizationFlow = {
    ...baseFlow,
    oiChange15mPct: 0.02, // tiny noisy uptick below +0.10% recovery threshold
    oiChange1hPct: 0.35,
    oiChange4hPct: -1.45,
    futuresCvd15mUsd: 65_000,
    futuresCvd4hUsd: 160_000,
  };
  const behavior = await computeBehaviorIntelligence(
    raw15m,
    snap.m15,
    h1Up,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.marketIntelligence,
    snap.hardFilter,
    tiny15mStabilizationFlow,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.fourPillars.positioning.state, 'SHORT_COVERING');
  assert.equal(behavior.regime, 'SHORT_SQUEEZE');
  assert.equal(behavior.fourPillars.executionEligibility.state, 'WATCH_ONLY');

  const radar = computeZecRadar(
    snap.m15,
    h1Up,
    snap.h4,
    snap.d1,
    snap.ticker,
    snap.hardFilter,
    tiny15mStabilizationFlow,
    behavior,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.crossMarket.scenarios.find((s) => s.id === 'LONG_BUILDUP')?.active, false);
  assert.equal(radar.crossMarket.scenarios.find((s) => s.id === 'SHORT_COVERING')?.active, true);
  assert.ok(radar.fourAxes.positioningQuality.score < 60);
  assert.notEqual(radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.notEqual(radar.spotPlan.opportunityState, 'CONFIRMED');
});

test('79. Legitimate multi-timeframe OI recovery (15m >= +0.10% & 1h >= +0.25%) allows NEW_LONGS and CONFIRMED LONG', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  const raw15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.55, buyRatio: 0.65 });
  const raw1h = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0.55, buyRatio: 0.64 });
  raw1h[raw1h.length - 2].close = raw1h[raw1h.length - 3].close * 1.007;
  raw1h[raw1h.length - 2].high = raw1h[raw1h.length - 2].close + 22;
  const m15 = enrichCandles(raw15m, '15m', 100, baseNow);
  const h1 = enrichCandles(raw1h, '1h', 100, baseNow);
  const ticker = { ...snap.ticker, lastPrice: m15.latestClosed.close };
  const hf = evaluateHardFilter(m15, h1, snap.h4, snap.marketIntelligence, snap.dataIntegrity);

  const recoveryFlow = {
    ...baseFlow,
    oiChange15mPct: 0.18, // genuine 15m recovery >= 0.10%
    oiChange1hPct: 0.55,  // genuine 1h build >= 0.25%
    oiChange4hPct: -0.35, // recovering from earlier 4H contraction
    futuresCvd15mUsd: 120_000,
    futuresCvd4hUsd: 220_000,
    spotOrderbookImbalancePct: 22,
    orderbookImbalancePct: 22,
    whaleBuyUsd: 140_000,
    whaleSellUsd: 0,
    largeBuyCount: 4,
    largeSellCount: 0,
  };
  const behavior = await computeBehaviorIntelligence(
    raw15m,
    m15,
    h1,
    snap.h4,
    snap.d1,
    ticker,
    snap.marketIntelligence,
    hf,
    recoveryFlow,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.fourPillars.positioning.state, 'NEW_LONGS');
  assert.equal(behavior.fourPillars.executionEligibility.state, 'ELIGIBLE');

  const radar = computeZecRadar(
    m15,
    h1,
    snap.h4,
    snap.d1,
    ticker,
    hf,
    recoveryFlow,
    behavior,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.crossMarket.scenarios.find((s) => s.id === 'LONG_BUILDUP')?.active, true);
  assert.equal(radar.futuresPlan.direction, 'LONG');
  assert.equal(radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.equal(radar.spotPlan.opportunityState, 'CONFIRMED');
});

test('80. Single opposing optional feed (negative orderbook imbalance alone) does not automatically suppress confirmed reversal', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url, { zecStartPrice: 695, zecStepPerBar: 0.25 })));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  const raw15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 695, step: 0.25, buyRatio: 0.66 });
  const raw1h = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 695, step: 0.25, buyRatio: 0.64 });
  const raw4hBear = buildAlignedRawTfCandles(230, 14_400_000, baseNow, { startPrice: 900, step: -0.65, buyRatio: 0.45 });
  const m15Base = enrichCandles(raw15m, '15m', 100, baseNow);
  const m15Reversal = {
    ...m15Base,
    divergence: 'BULLISH' as const,
    liquiditySweep: {
      type: 'BULLISH_SWEEP' as const,
      sweptLevel: m15Base.latestClosed.close - 2.0,
      detail: 'Countertrend sell-side sweep reclaimed at support',
    },
    rejectionBias: 'BULLISH_ABSORPTION' as const,
  };
  const h1Bull = enrichCandles(raw1h, '1h', 100, baseNow);
  const h4BearCounter = enrichCandles(raw4hBear, '4h', 100, baseNow);

  const ticker = { ...snap.ticker, lastPrice: m15Reversal.latestClosed.close };
  const hfReversal = evaluateHardFilter(m15Reversal, h1Bull, h4BearCounter, snap.marketIntelligence, snap.dataIntegrity);
  assert.equal(hfReversal.passed, true);

  const singleOpposingDepthFlow = {
    ...baseFlow,
    oiChange15mPct: 0.2,
    oiChange1hPct: 0.65,
    oiChange4hPct: 1.0,
    futuresCvd15mUsd: 130_000,
    futuresCvd4hUsd: 260_000,
    spotOrderbookImbalancePct: -18, // Single opposing optional depth reading
    orderbookImbalancePct: -18,
    whaleBuyUsd: 160_000,
    whaleSellUsd: 5_000,
    largeBuyCount: 5,
    largeSellCount: 0,
  };
  const beh = await computeBehaviorIntelligence(
    raw15m,
    m15Reversal,
    h1Bull,
    h4BearCounter,
    snap.d1,
    ticker,
    snap.marketIntelligence,
    hfReversal,
    singleOpposingDepthFlow,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(beh.fourPillars.directionalBias.bias, 'BULLISH');
  assert.equal(beh.fourPillars.executionEligibility.state, 'ELIGIBLE');

  const radar = computeZecRadar(
    m15Reversal,
    h1Bull,
    h4BearCounter,
    snap.d1,
    ticker,
    hfReversal,
    singleOpposingDepthFlow,
    beh,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  // 40 - 14 (opposing depth) + 18 (BULLISH_SWEEP) + 18 (RVOL) + 10 (ACCUMULATING) = 72 >= 60
  assert.ok(radar.fourAxes.liquidityConfirmation.score >= 60);
  assert.equal(radar.futuresPlan.direction, 'LONG');
  assert.equal(radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.equal(radar.spotPlan.opportunityState, 'CONFIRMED');
});

test('81. Exact -$25,000 Spot CVD boundary triggers distributing/deteriorating checks and blocks CONFIRMED LONG', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
  const snap = await buildFullSnapshot();
  const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

  const raw15mExactNeg25k = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.65, buyRatio: 0.6 });
  for (let i = raw15mExactNeg25k.length - 17; i <= raw15mExactNeg25k.length - 3; i++) {
    raw15mExactNeg25k[i].quoteVolume = 100_000;
    raw15mExactNeg25k[i].takerBuyQuoteVolume = 50_000;
  }
  raw15mExactNeg25k[raw15mExactNeg25k.length - 2].quoteVolume = 100_000;
  raw15mExactNeg25k[raw15mExactNeg25k.length - 2].takerBuyQuoteVolume = 37_500; // buy 37.5k - sell 62.5k = exact -$25,000

  const raw1h = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0.65, buyRatio: 0.62 });
  raw1h[raw1h.length - 2].close = raw1h[raw1h.length - 3].close * 1.007;
  raw1h[raw1h.length - 2].high = raw1h[raw1h.length - 2].close + 22;

  const m15 = enrichCandles(raw15mExactNeg25k, '15m', 100, baseNow);
  const h1 = enrichCandles(raw1h, '1h', 100, baseNow);
  const ticker = { ...snap.ticker, lastPrice: m15.latestClosed.close };
  const hf = evaluateHardFilter(m15, h1, snap.h4, snap.marketIntelligence, snap.dataIntegrity);

  const flowFuturesBull = {
    ...baseFlow,
    oiChange15mPct: 0.25,
    oiChange1hPct: 0.7,
    oiChange4hPct: 1.0,
    futuresCvd15mUsd: 120_000,
    futuresCvd4hUsd: 260_000,
    spotOrderbookImbalancePct: 4, // Neutral Spot depth so exact -$25,000 Spot CVD governs accumulationSignal
    orderbookImbalancePct: 20,
    whaleBuyUsd: 120_000,
    whaleSellUsd: 0,
    largeBuyCount: 4,
    largeSellCount: 0,
  };
  const behavior = await computeBehaviorIntelligence(
    raw15mExactNeg25k,
    m15,
    h1,
    snap.h4,
    snap.d1,
    ticker,
    snap.marketIntelligence,
    hf,
    flowFuturesBull,
    snap.dataIntegrity,
    undefined,
    baseNow
  );
  assert.equal(behavior.engines.cvd.spotCvd4hUsd, -25_000);
  assert.equal(behavior.engines.cvd.spotCvd15mUsd, -25_000);
  assert.equal(behavior.fourPillars.executionEligibility.state, 'WATCH_ONLY');

  const radar = computeZecRadar(
    m15,
    h1,
    snap.h4,
    snap.d1,
    ticker,
    hf,
    flowFuturesBull,
    behavior,
    undefined,
    snap.dataIntegrity,
    true,
    baseNow
  );
  assert.equal(radar.spotIntelligence.accumulationSignal, 'DISTRIBUTING');
  assert.equal(radar.futuresPlan.invalidationConditions[2].triggered, true);
  assert.equal(radar.spotPlan.invalidationConditions[2].triggered, true);
  assert.notEqual(radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.notEqual(radar.spotPlan.opportunityState, 'CONFIRMED');
});

test('82. Immaterial (+$2k) vs material (+$60k) positive Spot CVD opposing SHORT respects directional materiality gate', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  const runShortCase = async (lastCandleBuyQuoteUsd: number, lastCandleQuoteUsd: number) => {
    resetLifecycleStateForTest();
    installMockFetch((url) => jsonResponse(buildHealthyPayload(url, { zecStartPrice: 900, zecStepPerBar: -0.9 })));
    const bearSnap = await buildFullSnapshot();
    const bearFlowBase = await fetchFuturesAndFlowSnapshot(bearSnap.ticker.lastPrice);

    const raw15mShort = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 760, step: -0.45, buyRatio: 0.34 });
    for (let i = raw15mShort.length - 17; i <= raw15mShort.length - 3; i++) {
      raw15mShort[i].quoteVolume = 100_000;
      raw15mShort[i].takerBuyQuoteVolume = 50_000;
    }
    raw15mShort[raw15mShort.length - 2].quoteVolume = lastCandleQuoteUsd;
    raw15mShort[raw15mShort.length - 2].takerBuyQuoteVolume = lastCandleBuyQuoteUsd;

    const raw1hShort = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 760, step: -0.45, buyRatio: 0.34 });
    raw1hShort[raw1hShort.length - 2].close = raw1hShort[raw1hShort.length - 3].close * 0.993;
    raw1hShort[raw1hShort.length - 2].low = raw1hShort[raw1hShort.length - 2].close - 22;
    const raw4hShort = buildAlignedRawTfCandles(230, 14_400_000, baseNow, { startPrice: 760, step: -0.45, buyRatio: 0.35 });
    const raw1dShort = buildAlignedRawTfCandles(230, 86_400_000, baseNow, { startPrice: 760, step: -0.45, buyRatio: 0.35 });

    const m15Short = enrichCandles(raw15mShort, '15m', 100, baseNow);
    const h1Short = enrichCandles(raw1hShort, '1h', 100, baseNow);
    const h4Short = enrichCandles(raw4hShort, '4h', 100, baseNow);
    const d1Short = enrichCandles(raw1dShort, '1d', 100, baseNow);
    const tickerShort = { ...bearSnap.ticker, lastPrice: m15Short.latestClosed.close };
    const hfShort = evaluateHardFilter(m15Short, h1Short, h4Short, bearSnap.marketIntelligence, bearSnap.dataIntegrity);

    const futuresLedShortFlow = {
      ...bearFlowBase,
      oiChange15mPct: 0.25,
      oiChange1hPct: 0.75,
      oiChange4hPct: 1.1,
      futuresCvd15mUsd: -140_000,
      futuresCvd4hUsd: -250_000,
      spotOrderbookImbalancePct: -22,
      orderbookImbalancePct: -22,
      whaleBuyUsd: 0,
      whaleSellUsd: 140_000,
      largeBuyCount: 0,
      largeSellCount: 5,
    };
    const behShort = await computeBehaviorIntelligence(
      raw15mShort,
      m15Short,
      h1Short,
      h4Short,
      d1Short,
      tickerShort,
      bearSnap.marketIntelligence,
      hfShort,
      futuresLedShortFlow,
      bearSnap.dataIntegrity,
      undefined,
      baseNow
    );
    const radarShort = computeZecRadar(
      m15Short,
      h1Short,
      h4Short,
      d1Short,
      tickerShort,
      hfShort,
      futuresLedShortFlow,
      behShort,
      undefined,
      bearSnap.dataIntegrity,
      true,
      baseNow
    );
    return { behShort, radarShort };
  };

  // A) Immaterial +$2,000 Spot CVD while Futures sells -$250k -> SHORT remains CONFIRMED
  const immaterial = await runShortCase(51_000, 100_000);
  assert.equal(immaterial.behShort.engines.cvd.spotCvd4hUsd, 2_000);
  assert.equal(immaterial.behShort.engines.cvd.flowDivergence, 'SPOT_LED');
  assert.equal(immaterial.behShort.fourPillars.positioning.state, 'NEW_SHORTS');
  assert.ok(immaterial.radarShort.fourAxes.positioningQuality.score >= 60);
  assert.equal(immaterial.radarShort.futuresPlan.direction, 'SHORT');
  assert.equal(immaterial.radarShort.futuresPlan.opportunityState, 'CONFIRMED');

  // B) Material +$60,000 Spot CVD while Futures sells -$250k -> SPOT_LED penalty suppresses SHORT positioning
  const material = await runShortCase(130_000, 200_000);
  assert.equal(material.behShort.engines.cvd.spotCvd4hUsd, 60_000);
  assert.equal(material.behShort.engines.cvd.spotCvd15mUsd, 60_000);
  assert.equal(material.behShort.engines.cvd.flowDivergence, 'SPOT_LED');
  assert.ok(material.radarShort.fourAxes.positioningQuality.score < 60);
  assert.ok(
    material.radarShort.fourAxes.liquidityConfirmation.score <
      immaterial.radarShort.fourAxes.liquidityConfirmation.score
  );
  assert.notEqual(material.radarShort.futuresPlan.opportunityState, 'CONFIRMED');
});

test('83. Secondary intelligence (Relative Strength, Whale Activity, liqSupportDetail) distinguishes unavailable ("غير متاح" / null) from genuine observed zero', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  // Case A: Relative Strength, aggTrades, and both depth feeds unavailable -> UI renders "غير متاح", liqSupportDetail avoids "+0%", Gemini gets UNAVAILABLE + null
  installMockFetch((url) => {
    if (
      url.includes('/api/v3/depth') ||
      url.includes('/fapi/v1/depth') ||
      url.includes('/api/v3/aggTrades') ||
      url.includes('/fapi/v1/aggTrades') ||
      url.includes('ETHUSDT')
    ) {
      return jsonResponse({ error: 'Secondary feed unavailable' }, 503);
    }
    return jsonResponse(buildHealthyPayload(url));
  });

  const snapUnavail = await buildFullSnapshot();
  assert.equal(snapUnavail.behaviorIntelligence.engines.relativeStrength.relObserved, false);
  assert.equal(snapUnavail.behaviorIntelligence.engines.whaleActivity.whalesObserved, false);
  assert.equal(snapUnavail.behaviorIntelligence.engines.whaleActivity.depthObserved, false);
  assert.ok(snapUnavail.behaviorIntelligence.fourPillars.liquiditySupport.detail.includes('عمق دفتر الأوامر غير متاح'));
  assert.ok(!snapUnavail.behaviorIntelligence.fourPillars.liquiditySupport.detail.includes('+0%'));

  const htmlUnavail = renderToStaticMarkup(
    React.createElement(BehaviorIntelligencePanel, {
      behavior: snapUnavail.behaviorIntelligence,
      ticker: snapUnavail.ticker,
    })
  );
  assert.ok(htmlUnavail.includes('ETH غير متاح'));
  assert.ok(htmlUnavail.includes('Blocks: غير متاح · Bid Wall غير متاح'));
  assert.ok(!htmlUnavail.includes('Blocks: 0B / 0S'));
  assert.ok(!htmlUnavail.includes('ETH $0'));
  assert.ok(!/<div class="text-\[11px\] text-slate-500">Net Whale Flow<\/div><div[^>]*>\$0<\/div>/.test(htmlUnavail));
  assert.ok(!/<div class="text-\[11px\] text-slate-500">Book Imbalance<\/div><div[^>]*>\+?0\.00%<\/div>/.test(htmlUnavail));

  const geminiUnavail = buildGeminiBehavioralPromptContext(snapUnavail.behaviorIntelligence, snapUnavail.dataIntegrity);
  assert.equal(geminiUnavail.whaleActivity.status, 'UNAVAILABLE');
  assert.equal(geminiUnavail.whaleActivity.tradesStatus, 'UNAVAILABLE');
  assert.equal(geminiUnavail.whaleActivity.depthStatus, 'UNAVAILABLE');
  assert.equal(geminiUnavail.whaleActivity.whaleNetUsd, null);
  assert.equal(geminiUnavail.whaleActivity.orderbookImbalancePct, null);
  assert.equal(geminiUnavail.whaleActivity.largeBuyCount, null);
  assert.equal(geminiUnavail.whaleActivity.largeSellCount, null);
  assert.equal(geminiUnavail.whaleActivity.whaleBias, null);
  assert.equal(geminiUnavail.relativeStrength.status, 'UNAVAILABLE');
  assert.equal(geminiUnavail.relativeStrength.ethPrice, null);
  assert.equal(geminiUnavail.relativeStrength.zecVsBtc24hPct, null);
  assert.equal(geminiUnavail.relativeStrength.zecVsEth24hPct, null);
  assert.equal(geminiUnavail.relativeStrength.leaderStatus, null);
  assert.ok(geminiUnavail.availability.unavailableFields.includes('relativeStrength'));
  assert.ok(geminiUnavail.availability.unavailableFields.includes('whaleActivity'));
  assert.ok(geminiUnavail.availability.unavailableFields.includes('orderbookDepth'));

  // Case B: Genuine observed zero for Relative Strength spreads, Whale Activity ($0 / 0B / 0S), and Depth (0%)
  resetLifecycleStateForTest();
  installMockFetch((url) => {
    const payload = buildHealthyPayload(url, { zeroValues: true });
    if (url.includes('/fapi/v1/premiumIndex')) {
      return jsonResponse({ lastFundingRate: '0', markPrice: '750.00', time: baseNow });
    }
    if (url.includes('/depth')) {
      return jsonResponse({
        bids: [['750.00', '100']],
        asks: [['750.00', '100']],
        T: baseNow,
        E: baseNow,
      });
    }
    if (url.includes('/api/v3/ticker/24hr')) {
      if (url.includes('BTCUSDT')) return jsonResponse({ priceChangePercent: '3.44', closeTime: baseNow });
      if (url.includes('ETHUSDT')) return jsonResponse({ lastPrice: '3420.00', priceChangePercent: '3.44', closeTime: baseNow });
    }
    return jsonResponse(payload);
  });

  const snapZero = await buildFullSnapshot();
  assert.equal(snapZero.behaviorIntelligence.engines.relativeStrength.relObserved, true);
  assert.equal(snapZero.behaviorIntelligence.engines.relativeStrength.zecVsBtc24hPct, 0);
  assert.equal(snapZero.behaviorIntelligence.engines.relativeStrength.zecVsEth24hPct, 0);
  assert.equal(snapZero.behaviorIntelligence.engines.whaleActivity.whalesObserved, true);
  assert.equal(snapZero.behaviorIntelligence.engines.whaleActivity.depthObserved, true);
  assert.equal(snapZero.behaviorIntelligence.engines.whaleActivity.whaleNetUsd, 0);
  assert.equal(snapZero.behaviorIntelligence.engines.whaleActivity.orderbookImbalancePct, 0);
  assert.ok(snapZero.behaviorIntelligence.fourPillars.liquiditySupport.detail.includes('توازن دفتر الأوامر +0%'));

  const htmlZero = renderToStaticMarkup(
    React.createElement(BehaviorIntelligencePanel, {
      behavior: snapZero.behaviorIntelligence,
      ticker: snapZero.ticker,
    })
  );
  assert.ok(htmlZero.includes('Blocks: 0B / 0S'));
  assert.ok(htmlZero.includes('0.00%'));
  assert.ok(htmlZero.includes('$0'));
  assert.ok(!htmlZero.includes('غير متاح'));

  const geminiZero = buildGeminiBehavioralPromptContext(snapZero.behaviorIntelligence, snapZero.dataIntegrity);
  assert.equal(geminiZero.whaleActivity.status, 'OBSERVED');
  assert.equal(geminiZero.whaleActivity.whaleNetUsd, 0);
  assert.equal(geminiZero.whaleActivity.orderbookImbalancePct, 0);
  assert.equal(geminiZero.whaleActivity.largeBuyCount, 0);
  assert.equal(geminiZero.relativeStrength.status, 'OBSERVED');
  assert.equal(geminiZero.relativeStrength.zecVsBtc24hPct, 0);
  assert.equal(geminiZero.relativeStrength.zecVsEth24hPct, 0);
  assert.deepEqual(geminiZero.availability.unavailableFields, []);
});

test('84. Spot accumulation label precedence prioritizes material Spot CVD selling over positive Spot depth imbalance', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  const runAccumCase = async (lastBuyQuoteUsd: number, lastQuoteUsd: number) => {
    resetLifecycleStateForTest();
    installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
    const snap = await buildFullSnapshot();
    const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

    const raw15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.25, buyRatio: 0.5 });
    for (let i = raw15m.length - 17; i <= raw15m.length - 3; i++) {
      raw15m[i].quoteVolume = 100_000;
      raw15m[i].takerBuyQuoteVolume = 50_000;
    }
    raw15m[raw15m.length - 2].quoteVolume = lastQuoteUsd;
    raw15m[raw15m.length - 2].takerBuyQuoteVolume = lastBuyQuoteUsd;

    // Flat 1H price so SPOT_ACCUMULATION scenario depends directly on spotAccumSignal
    const raw1hFlat = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0, buyRatio: 0.5 });
    const m15 = enrichCandles(raw15m, '15m', 100, baseNow);
    const h1Flat = enrichCandles(raw1hFlat, '1h', 100, baseNow);
    const ticker = { ...snap.ticker, lastPrice: m15.latestClosed.close };
    const hf = evaluateHardFilter(m15, h1Flat, snap.h4, snap.marketIntelligence, snap.dataIntegrity);

    const bidHeavySpotFlow = {
      ...baseFlow,
      spotDepthObserved: true,
      spotOrderbookImbalancePct: 24, // >= +10% positive Spot depth imbalance
      orderbookImbalancePct: 24,
    };
    const beh = await computeBehaviorIntelligence(
      raw15m,
      m15,
      h1Flat,
      snap.h4,
      snap.d1,
      ticker,
      snap.marketIntelligence,
      hf,
      bidHeavySpotFlow,
      snap.dataIntegrity,
      undefined,
      baseNow
    );
    const radar = computeZecRadar(
      m15,
      h1Flat,
      snap.h4,
      snap.d1,
      ticker,
      hf,
      bidHeavySpotFlow,
      beh,
      undefined,
      snap.dataIntegrity,
      true,
      baseNow
    );
    return { beh, radar };
  };

  // Positive control A: +$40k Spot CVD + +24% Spot depth -> ACCUMULATING
  const posHealthy = await runAccumCase(120_000, 200_000);
  assert.equal(posHealthy.beh.engines.cvd.spotCvd4hUsd, 40_000);
  assert.equal(posHealthy.radar.spotIntelligence.accumulationSignal, 'ACCUMULATING');
  assert.equal(posHealthy.radar.crossMarket.scenarios.find((s) => s.id === 'SPOT_ACCUMULATION')?.active, true);

  // Positive control B: mild -$10k Spot CVD (not materially distributing) + +24% Spot depth -> ACCUMULATING
  const posMild = await runAccumCase(45_000, 100_000);
  assert.equal(posMild.beh.engines.cvd.spotCvd4hUsd, -10_000);
  assert.equal(posMild.radar.spotIntelligence.accumulationSignal, 'ACCUMULATING');

  // Negative control: -$30k material Spot CVD selling + +24% Spot depth -> DISTRIBUTING (never ACCUMULATING)
  const negMaterial = await runAccumCase(85_000, 200_000);
  assert.equal(negMaterial.beh.engines.cvd.spotCvd4hUsd, -30_000);
  assert.equal(negMaterial.radar.spotIntelligence.accumulationSignal, 'DISTRIBUTING');
  assert.equal(negMaterial.radar.crossMarket.scenarios.find((s) => s.id === 'SPOT_ACCUMULATION')?.active, false);
});

test('85. OI 15m recovery boundary: exact +0.10% vs +0.09% controls SHORT_COVERING -> NEW_LONGS transition', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  const runOi15mBoundary = async (oiChange15mPct: number) => {
    resetLifecycleStateForTest();
    installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
    const snap = await buildFullSnapshot();
    const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

    const raw15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.55, buyRatio: 0.65 });
    const raw1h = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0.55, buyRatio: 0.64 });
    raw1h[raw1h.length - 2].close = raw1h[raw1h.length - 3].close * 1.007;
    raw1h[raw1h.length - 2].high = raw1h[raw1h.length - 2].close + 22;
    const m15 = enrichCandles(raw15m, '15m', 100, baseNow);
    const h1 = enrichCandles(raw1h, '1h', 100, baseNow);
    const ticker = { ...snap.ticker, lastPrice: m15.latestClosed.close };
    const hf = evaluateHardFilter(m15, h1, snap.h4, snap.marketIntelligence, snap.dataIntegrity);

    const testFlow = {
      ...baseFlow,
      oiChange15mPct,
      oiChange1hPct: 0.55,
      oiChange4hPct: -0.35,
      futuresCvd15mUsd: 120_000,
      futuresCvd4hUsd: 220_000,
      spotOrderbookImbalancePct: 22,
      orderbookImbalancePct: 22,
      whaleBuyUsd: 140_000,
      whaleSellUsd: 0,
      largeBuyCount: 4,
      largeSellCount: 0,
    };
    const beh = await computeBehaviorIntelligence(
      raw15m,
      m15,
      h1,
      snap.h4,
      snap.d1,
      ticker,
      snap.marketIntelligence,
      hf,
      testFlow,
      snap.dataIntegrity,
      undefined,
      baseNow
    );
    const radar = computeZecRadar(
      m15,
      h1,
      snap.h4,
      snap.d1,
      ticker,
      hf,
      testFlow,
      beh,
      undefined,
      snap.dataIntegrity,
      true,
      baseNow
    );
    return { beh, radar };
  };

  // Immediately below +0.10%: +0.09% keeps 4H unwind dominant (SHORT_COVERING / SHORT_SQUEEZE)
  const below = await runOi15mBoundary(0.09);
  assert.equal(below.beh.fourPillars.positioning.state, 'SHORT_COVERING');
  assert.equal(below.beh.regime, 'SHORT_SQUEEZE');
  assert.equal(below.beh.fourPillars.executionEligibility.state, 'WATCH_ONLY');
  assert.equal(below.radar.crossMarket.scenarios.find((s) => s.id === 'LONG_BUILDUP')?.active, false);
  assert.equal(below.radar.crossMarket.scenarios.find((s) => s.id === 'SHORT_COVERING')?.active, true);
  assert.notEqual(below.radar.futuresPlan.opportunityState, 'CONFIRMED');

  // Exact +0.10% recovery threshold: transitions cleanly to NEW_LONGS & CONFIRMED LONG
  const atExact = await runOi15mBoundary(0.10);
  assert.equal(atExact.beh.fourPillars.positioning.state, 'NEW_LONGS');
  assert.equal(atExact.beh.fourPillars.executionEligibility.state, 'ELIGIBLE');
  assert.equal(atExact.radar.crossMarket.scenarios.find((s) => s.id === 'LONG_BUILDUP')?.active, true);
  assert.equal(atExact.radar.crossMarket.scenarios.find((s) => s.id === 'SHORT_COVERING')?.active, false);
  assert.equal(atExact.radar.futuresPlan.direction, 'LONG');
  assert.equal(atExact.radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.equal(atExact.radar.spotPlan.opportunityState, 'CONFIRMED');
});

test('86. Spot CVD materiality boundary: -$24,999 remains non-distributing vs exact -$25,000', async () => {
  const baseNow = Math.floor(originalDateNow() / 900_000) * 900_000 + 60_000;
  Date.now = () => baseNow;

  const runSpotBoundary = async (earlier4hDeltaUsd: number) => {
    resetLifecycleStateForTest();
    installMockFetch((url) => jsonResponse(buildHealthyPayload(url)));
    const snap = await buildFullSnapshot();
    const baseFlow = await fetchFuturesAndFlowSnapshot(snap.ticker.lastPrice);

    const raw15m = buildAlignedRawTfCandles(230, 900_000, baseNow, { startPrice: 600, step: 0.55, buyRatio: 0.6 });
    for (let i = raw15m.length - 17; i <= raw15m.length - 4; i++) {
      raw15m[i].quoteVolume = 100_000;
      raw15m[i].takerBuyQuoteVolume = 50_000;
    }
    // Put earlier4hDeltaUsd on candle[-3] and immaterial -$2,000 on latestClosed candle[-2]
    raw15m[raw15m.length - 3].quoteVolume = 100_000;
    raw15m[raw15m.length - 3].takerBuyQuoteVolume = (100_000 + earlier4hDeltaUsd) / 2;
    raw15m[raw15m.length - 2].quoteVolume = 100_000;
    raw15m[raw15m.length - 2].takerBuyQuoteVolume = 49_000; // -$2,000 15m Spot CVD

    const raw1h = buildAlignedRawTfCandles(230, 3_600_000, baseNow, { startPrice: 600, step: 0.55, buyRatio: 0.62 });
    raw1h[raw1h.length - 2].close = raw1h[raw1h.length - 3].close * 1.007;
    raw1h[raw1h.length - 2].high = raw1h[raw1h.length - 2].close + 22;

    const m15 = enrichCandles(raw15m, '15m', 100, baseNow);
    const h1 = enrichCandles(raw1h, '1h', 100, baseNow);
    const ticker = { ...snap.ticker, lastPrice: m15.latestClosed.close };
    const hf = evaluateHardFilter(m15, h1, snap.h4, snap.marketIntelligence, snap.dataIntegrity);

    const flowBull = {
      ...baseFlow,
      oiChange15mPct: 0.25,
      oiChange1hPct: 0.7,
      oiChange4hPct: 1.0,
      futuresCvd15mUsd: 120_000,
      futuresCvd4hUsd: 260_000,
      spotOrderbookImbalancePct: 4, // Neutral Spot depth so Spot CVD 4H governs accumulationSignal
      orderbookImbalancePct: 20,
      whaleBuyUsd: 120_000,
      whaleSellUsd: 0,
      largeBuyCount: 4,
      largeSellCount: 0,
    };
    const beh = await computeBehaviorIntelligence(
      raw15m,
      m15,
      h1,
      snap.h4,
      snap.d1,
      ticker,
      snap.marketIntelligence,
      hf,
      flowBull,
      snap.dataIntegrity,
      undefined,
      baseNow
    );
    const radar = computeZecRadar(
      m15,
      h1,
      snap.h4,
      snap.d1,
      ticker,
      hf,
      flowBull,
      beh,
      undefined,
      snap.dataIntegrity,
      true,
      baseNow
    );
    return { beh, radar };
  };

  // Immediately inside threshold (-$24,999): does NOT trigger DISTRIBUTING or spotFlowDeteriorating
  const justAbove = await runSpotBoundary(-22_999);
  assert.equal(justAbove.beh.engines.cvd.spotCvd15mUsd, -2_000);
  assert.equal(justAbove.beh.engines.cvd.spotCvd4hUsd, -24_999);
  assert.equal(justAbove.radar.spotIntelligence.accumulationSignal, 'BALANCED');
  assert.equal(justAbove.beh.fourPillars.executionEligibility.state, 'ELIGIBLE');
  assert.equal(justAbove.radar.futuresPlan.invalidationConditions[2].triggered, false);
  assert.equal(justAbove.radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.equal(justAbove.radar.spotPlan.opportunityState, 'CONFIRMED');

  // Exact -$25,000 boundary: triggers DISTRIBUTING, spotFlowDeteriorating, and blocks CONFIRMED LONG
  const atExact = await runSpotBoundary(-23_000);
  assert.equal(atExact.beh.engines.cvd.spotCvd15mUsd, -2_000);
  assert.equal(atExact.beh.engines.cvd.spotCvd4hUsd, -25_000);
  assert.equal(atExact.radar.spotIntelligence.accumulationSignal, 'DISTRIBUTING');
  assert.equal(atExact.beh.fourPillars.executionEligibility.state, 'WATCH_ONLY');
  assert.equal(atExact.radar.futuresPlan.invalidationConditions[2].triggered, true);
  assert.notEqual(atExact.radar.futuresPlan.opportunityState, 'CONFIRMED');
  assert.notEqual(atExact.radar.spotPlan.opportunityState, 'CONFIRMED');
});


