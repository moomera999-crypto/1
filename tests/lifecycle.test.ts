/// <reference types="node" />
import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

process.env.ZECPULSE_DISABLE_AUTOSTART = '1';
process.env.ZECPULSE_DISABLE_JOURNAL_WRITE = '1';

import {
  buildFullSnapshot,
  buildMarketIntelligence,
  fetchBinanceKlines,
  fetchFuturesAndFlowSnapshot,
  fetchTicker24h,
  getLifecycleStateForTest,
  resetLifecycleStateForTest,
  runAutonomousCycle,
  safeFetchJson,
  setRequestTimeoutForTest,
  shutdown,
  startServer,
  trackOperation,
} from '../server.ts';

const originalFetch = globalThis.fetch;

function makeMockCandles(
  count: number,
  basePrice = 720,
  intervalMs = 900_000
): Array<Array<string | number>> {
  const rows: Array<Array<string | number>> = [];
  const currentBucket = Math.floor(Date.now() / intervalMs) * intervalMs;
  const startTs = currentBucket - (count - 1) * intervalMs;
  for (let i = 0; i < count; i++) {
    const drift = Math.sin(i / 6) * 6 + i * 0.05;
    const open = basePrice + drift;
    const close = open + (i % 2 === 0 ? 1.4 : -0.9);
    const high = Math.max(open, close) + 1.8;
    const low = Math.min(open, close) - 1.6;
    const vol = 1200 + (i % 5) * 250;
    const quoteVol = vol * close;
    const buyBase = vol * 0.54;
    const buyQuote = quoteVol * 0.54;
    rows.push([
      startTs + i * intervalMs,
      open.toFixed(2),
      high.toFixed(2),
      low.toFixed(2),
      close.toFixed(2),
      vol.toFixed(2),
      startTs + (i + 1) * intervalMs - 1,
      quoteVol.toFixed(2),
      150,
      buyBase.toFixed(2),
      buyQuote.toFixed(2),
      '0',
    ]);
  }
  return rows;
}

function buildBinanceMockPayload(url: string): unknown {
  if (url.includes('/api/v3/klines')) {
    const match = url.match(/limit=(\d+)/);
    const limit = match ? Number(match[1]) : 250;
    const basePrice = url.includes('BTCUSDT') ? 95000 : url.includes('ETHUSDT') ? 3400 : 725;
    const intervalMs = url.includes('interval=1d')
      ? 86_400_000
      : url.includes('interval=4h')
        ? 14_400_000
        : url.includes('interval=1h')
          ? 3_600_000
          : 900_000;
    return makeMockCandles(limit, basePrice, intervalMs);
  }
  if (url.includes('/api/v3/ticker/24hr')) {
    if (url.includes('BTCUSDT')) return { priceChangePercent: '1.25' };
    if (url.includes('ETHUSDT')) return { lastPrice: '3410.50', priceChangePercent: '1.40' };
    return {
      lastPrice: '728.40',
      priceChange: '12.40',
      priceChangePercent: '1.73',
      highPrice: '739.00',
      lowPrice: '708.00',
      quoteVolume: '54000000',
    };
  }
  if (url.includes('/fapi/v1/openInterest')) {
    return { openInterest: '465000' };
  }
  if (url.includes('/futures/data/openInterestHist')) {
    const latestClosed15mOpen = Math.floor(Date.now() / 900_000) * 900_000 - 900_000;
    const out = [];
    for (let i = 0; i < 96; i++) {
      out.push({
        sumOpenInterest: String(440000 + i * 260),
        sumOpenInterestValue: String((440000 + i * 260) * 728),
        timestamp: latestClosed15mOpen - (95 - i) * 900_000,
      });
    }
    return out;
  }
  if (url.includes('/futures/data/takerlongshortRatio')) {
    return [{ buySellRatio: '1.14', buyVol: '25000', sellVol: '21900' }];
  }
  if (url.includes('/futures/data/topLongShortPositionRatio')) {
    return [{ longShortRatio: '1.85' }];
  }
  if (url.includes('/futures/data/globalLongShortAccountRatio')) {
    return [{ longShortRatio: '1.22' }];
  }
  if (url.includes('/fapi/v1/ticker/24hr')) {
    return { quoteVolume: '710000000' };
  }
  if (url.includes('/fapi/v1/premiumIndex')) {
    return { lastFundingRate: '0.000045', markPrice: '728.25' };
  }
  if (url.includes('/fapi/v1/klines')) {
    return makeMockCandles(20, 725, 900_000);
  }
  if (url.includes('/aggTrades')) {
    return [
      { p: '728.30', q: '12.5', m: false },
      { p: '728.10', q: '6.0', m: true },
    ];
  }
  if (url.includes('/depth')) {
    return {
      bids: [
        ['727.50', '180'],
        ['725.00', '250'],
      ],
      asks: [
        ['729.50', '140'],
        ['732.00', '210'],
      ],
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

beforeEach(() => {
  resetLifecycleStateForTest();
});

afterEach(async () => {
  globalThis.fetch = originalFetch;
  await shutdown('TEST_CLEANUP', { timeoutMs: 200 });
  resetLifecycleStateForTest();
});

test('shutdown is idempotent across duplicate SIGINT and SIGTERM calls and cleans up timers/HTTP server', async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return jsonResponse(buildBinanceMockPayload(url));
  }) as typeof fetch;

  const server = await startServer({
    port: 0,
    skipVite: true,
    skipInitialCycle: true,
    registerSignals: false,
    scanIntervalMs: 50,
  });
  assert.ok(server, 'Server should start');

  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const statusRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/bot/status`);
  assert.equal(statusRes.status, 200);

  let state = getLifecycleStateForTest();
  assert.equal(state.hasAutoScanTimer, true);
  assert.equal(state.hasHttpServer, true);
  assert.equal(state.isShuttingDown, false);

  // Trigger concurrent SIGINT + SIGTERM shutdowns
  const p1 = shutdown('SIGINT', { timeoutMs: 500 });
  const p2 = shutdown('SIGTERM', { timeoutMs: 500 });
  assert.equal(p1, p2, 'Concurrent shutdown calls must share the exact same shutdownPromise');

  await Promise.all([p1, p2]);

  state = getLifecycleStateForTest();
  assert.equal(state.isShuttingDown, true);
  assert.equal(state.hasAutoScanTimer, false);
  assert.equal(state.hasHttpServer, false);
  assert.equal(state.runtimeAborted, true);

  // Calling shutdown again after completion remains safe & idempotent
  await shutdown('SIGTERM', { timeoutMs: 100 });
  assert.equal(server.listening, false);
});

test('SIGINT and SIGTERM process signal handlers trigger idempotent graceful shutdown once', async () => {
  const { spawn } = await import('node:child_process');
  const script = `
    process.env.ZECPULSE_DISABLE_AUTOSTART = '1';
    process.env.ZECPULSE_DISABLE_JOURNAL_WRITE = '1';
    import('./server.ts').then(async ({ startServer }) => {
      await startServer({
        port: 0,
        skipVite: true,
        skipInitialCycle: true,
        registerSignals: true,
        scanIntervalMs: 60000,
      });
      process.stdout.write('READY\\n');
    });
  `;

  const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
    cwd: process.cwd(),
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => {
    stdout += d.toString();
  });
  child.stderr.on('data', (d) => {
    stderr += d.toString();
  });

  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error(`Child did not become READY. stdout=${stdout} stderr=${stderr}`)), 6000);
    child.stdout.on('data', () => {
      if (stdout.includes('READY')) {
        clearTimeout(t);
        resolve();
      }
    });
    child.once('exit', (code) => {
      if (!stdout.includes('READY')) {
        clearTimeout(t);
        reject(new Error(`Child exited early (${code}). stderr=${stderr}`));
      }
    });
  });

  child.kill('SIGINT');
  child.kill('SIGTERM');

  const exitResult = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    const t = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Child process hung after SIGINT/SIGTERM'));
    }, 5000);
    child.once('exit', (code, signal) => {
      clearTimeout(t);
      resolve({ code, signal });
    });
  });

  assert.equal(exitResult.code, 0, `Expected graceful exit code 0, got ${JSON.stringify(exitResult)} stderr=${stderr}`);
});

test('runAutonomousCycle prevents overlapping executions via in-flight lifecycle guard', async () => {
  let kline15mCalls = 0;
  let releaseFirstCycle!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseFirstCycle = resolve;
  });

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/api/v3/klines') && url.includes('symbol=ZECUSDT') && url.includes('interval=15m')) {
      kline15mCalls += 1;
      await gate;
    }
    return jsonResponse(buildBinanceMockPayload(url));
  }) as typeof fetch;

  const first = runAutonomousCycle();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(getLifecycleStateForTest().hasActiveCycle, true);

  // Overlapping call should skip immediately
  const second = runAutonomousCycle();
  await second;
  assert.equal(kline15mCalls, 1, 'Overlapping cycle must not trigger a second snapshot fetch');

  releaseFirstCycle();
  await first;
  assert.equal(getLifecycleStateForTest().hasActiveCycle, false);
});

test('fetchFuturesAndFlowSnapshot deduplicates concurrent in-flight liquidity fetches', async () => {
  let oiFetchCount = 0;
  let releaseOi!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseOi = resolve;
  });

  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes('/fapi/v1/openInterest')) {
      oiFetchCount += 1;
      await gate;
    }
    return jsonResponse(buildBinanceMockPayload(url));
  }) as typeof fetch;

  const pA = fetchFuturesAndFlowSnapshot(728);
  const pB = fetchFuturesAndFlowSnapshot(728);

  await new Promise((r) => setTimeout(r, 20));
  assert.equal(oiFetchCount, 1, 'Concurrent flow fetches must share in-flight operation');
  assert.equal(getLifecycleStateForTest().hasInFlightFlow, true);

  releaseOi();
  const [resA, resB] = await Promise.all([pA, pB]);
  assert.equal(resA, resB);
  assert.equal(resA.oiZec, 465000);
  assert.equal(getLifecycleStateForTest().hasInFlightFlow, false);
});

test('aborted requests during shutdown cancel via AbortController, avoid retries, and do not overwrite valid cached state', async () => {
  // 1. Seed valid snapshot & caches cleanly first
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return jsonResponse(buildBinanceMockPayload(url));
  }) as typeof fetch;

  const validSnap = await buildFullSnapshot();
  assert.equal(validSnap.zecRadar.crossMarket.scenarios.length, 6);
  const initialFlow = getLifecycleStateForTest().cachedFlowContext;
  assert.ok(initialFlow && initialFlow.oiZec === 465000);

  // Expire cache timestamp locally by setting mock for klines / safeFetchJson
  let klineAttempts = 0;
  let observedSignalAborted = false;

  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    klineAttempts += 1;
    return new Promise<Response>((_resolve, reject) => {
      const sig = init?.signal;
      if (sig?.aborted) {
        observedSignalAborted = true;
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      sig?.addEventListener(
        'abort',
        () => {
          observedSignalAborted = true;
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        },
        { once: true }
      );
    });
  }) as typeof fetch;

  const pendingKlines = fetchBinanceKlines('15m', 250, 'ZECUSDT');
  const pendingSafe = safeFetchJson('https://fapi.binance.com/fapi/v1/openInterest?symbol=ZECUSDT', {
    openInterest: '0',
  });

  await new Promise((r) => setTimeout(r, 20));
  await shutdown('SIGTERM', { timeoutMs: 250 });

  await assert.rejects(pendingKlines, (err: Error) => err.name === 'AbortError');
  await assert.rejects(pendingSafe, (err: Error) => err.name === 'AbortError');

  assert.equal(observedSignalAborted, true, 'Active fetch signal must be aborted on shutdown');
  assert.equal(
    klineAttempts,
    2,
    'Aborted fetchBinanceKlines + safeFetchJson must not retry secondary bases or CryptoCompare'
  );
  assert.deepEqual(
    getLifecycleStateForTest().cachedFlowContext,
    initialFlow,
    'Aborted requests must not overwrite valid cachedFlowContext'
  );
});

test('shutdown enforces bounded timeout if an operation hangs after abort', async () => {
  // Operation intentionally ignores abort and never settles
  void trackOperation(new Promise<void>(() => {}));

  const startMs = Date.now();
  await shutdown('SIGTERM', { timeoutMs: 80 });
  const elapsedMs = Date.now() - startMs;

  assert.ok(elapsedMs < 600, `Expected bounded shutdown <600ms, took ${elapsedMs}ms`);
  assert.equal(getLifecycleStateForTest().isShuttingDown, true);
});

test('shutdown returns 503 on HTTP endpoints and refuses new cycles once stopping begins', async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return jsonResponse(buildBinanceMockPayload(url));
  }) as typeof fetch;

  const server = await startServer({
    port: 0,
    skipVite: true,
    skipInitialCycle: true,
    registerSignals: false,
    scanIntervalMs: 25,
  });
  assert.ok(server);
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');

  // Verify normal radar snapshot works unchanged
  const dashOk = await originalFetch(`http://127.0.0.1:${addr.port}/api/dashboard`);
  assert.equal(dashOk.status, 200);
  const body = (await dashOk.json()) as { zecRadar: { spotPlan: { market: string }; futuresPlan: { market: string } } };
  assert.equal(body.zecRadar.spotPlan.market, 'SPOT');
  assert.equal(body.zecRadar.futuresPlan.market, 'FUTURES');

  let fetchCountAfterShutdown = 0;
  let releaseOp!: () => void;
  void trackOperation(
    new Promise<void>((resolve) => {
      releaseOp = resolve;
    })
  );

  // Start shutdown while tracked op holds HTTP server open briefly
  const shutdownInFlight = shutdown('SIGINT', { timeoutMs: 400 });

  const duringShutdownRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/dashboard`);
  assert.equal(duringShutdownRes.status, 503, 'Endpoints must reject new work with 503 once shutdown begins');

  releaseOp();
  await shutdownInFlight;

  globalThis.fetch = (async () => {
    fetchCountAfterShutdown += 1;
    return jsonResponse({});
  }) as typeof fetch;

  await runAutonomousCycle();
  await new Promise((r) => setTimeout(r, 90));
  assert.equal(fetchCountAfterShutdown, 0, 'No autonomous cycles or timer ticks may run after shutdown');
});

test('primary Binance timeout triggers secondary fallback while throwing TimeoutError only on direct fetch', async () => {
  setRequestTimeoutForTest(25);

  const attemptedUrls: string[] = [];
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    attemptedUrls.push(url);

    // Primary endpoint hangs until its request timeout signal fires
    if (url.startsWith('https://data-api.binance.vision')) {
      return new Promise<Response>((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
          return;
        }
        sig?.addEventListener(
          'abort',
          () => {
            const err = new Error('Aborted');
            err.name = 'AbortError';
            reject(err);
          },
          { once: true }
        );
      });
    }

    // Secondary Binance endpoint succeeds immediately
    return Promise.resolve(jsonResponse(buildBinanceMockPayload(url)));
  }) as typeof fetch;

  const klines = await fetchBinanceKlines('15m', 250, 'ZECUSDT');
  assert.equal(klines.length, 250);
  assert.ok(
    attemptedUrls.some((u) => u.startsWith('https://data-api.binance.vision/api/v3/klines')),
    'Primary Binance klines endpoint should be attempted first'
  );
  assert.ok(
    attemptedUrls.some((u) => u.startsWith('https://api.binance.com/api/v3/klines')),
    'Secondary Binance klines endpoint should be used after primary timeout'
  );
  assert.ok(
    !attemptedUrls.some((u) => u.includes('cryptocompare.com')),
    'CryptoCompare fallback should not be needed when secondary Binance succeeds'
  );

  attemptedUrls.length = 0;
  const ticker = await fetchTicker24h(klines);
  assert.equal(ticker.lastPrice, 728.4);
  assert.equal(ticker.source, 'Binance Spot');
  assert.ok(
    attemptedUrls.some((u) => u.startsWith('https://data-api.binance.vision/api/v3/ticker/24hr')),
    'Primary Binance ticker endpoint should be attempted first'
  );
  assert.ok(
    attemptedUrls.some((u) => u.startsWith('https://api.binance.com/api/v3/ticker/24hr')),
    'Secondary Binance ticker endpoint should succeed after primary timeout'
  );
});

test('runtime shutdown cancellation immediately propagates AbortError and blocks secondary fallback', async () => {
  const attemptedUrls: string[] = [];

  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    attemptedUrls.push(url);
    return new Promise<Response>((_resolve, reject) => {
      const sig = init?.signal;
      if (sig?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      sig?.addEventListener(
        'abort',
        () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        },
        { once: true }
      );
    });
  }) as typeof fetch;

  const klinesPromise = fetchBinanceKlines('15m', 250, 'ZECUSDT');
  const tickerPromise = fetchTicker24h([]);

  await new Promise((r) => setTimeout(r, 15));
  await shutdown('SIGTERM', { timeoutMs: 250 });

  await assert.rejects(klinesPromise, (err: Error) => err.name === 'AbortError');
  await assert.rejects(tickerPromise, (err: Error) => err.name === 'AbortError');

  assert.equal(
    attemptedUrls.some((u) => u.startsWith('https://api.binance.com')),
    false,
    'Shutdown cancellation must not fall back to secondary api.binance.com'
  );
  assert.equal(
    attemptedUrls.some((u) => u.includes('cryptocompare.com')),
    false,
    'Shutdown cancellation must not fall back to CryptoCompare'
  );
});

test('request timeout after valid cache preserves cachedFlowContext and cachedBtcContext without zeroing metrics', async () => {
  globalThis.fetch = (async (input: string | URL | Request) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    return jsonResponse(buildBinanceMockPayload(url));
  }) as typeof fetch;

  const validSnap = await buildFullSnapshot();
  const initialState = getLifecycleStateForTest();
  assert.ok(initialState.cachedFlowContext && initialState.cachedFlowContext.oiZec === 465000);
  assert.ok(initialState.cachedBtcContext && initialState.cachedBtcContext.btcPrice > 0);
  const savedFlow = { ...initialState.cachedFlowContext };
  const savedBtc = { ...initialState.cachedBtcContext };

  // Advance clock past the 20s cache TTL and force all upstream calls to time out
  const realDateNow = Date.now;
  const futureBaseMs = realDateNow() + 25_000;
  Date.now = () => futureBaseMs;
  setRequestTimeoutForTest(20);

  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      const sig = init?.signal;
      if (sig?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      sig?.addEventListener(
        'abort',
        () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        },
        { once: true }
      );
    });
  }) as typeof fetch;

  try {
    const flowAfterTimeout = await fetchFuturesAndFlowSnapshot(728);
    assert.equal(flowAfterTimeout.oiZec, savedFlow.oiZec);
    assert.equal(flowAfterTimeout.markPrice, savedFlow.markPrice);
    assert.equal(flowAfterTimeout.futuresVolume24hUsd, savedFlow.futuresVolume24hUsd);

    const intelAfterTimeout = await buildMarketIntelligence(validSnap.m15);
    assert.equal(intelAfterTimeout.btcPrice, savedBtc.btcPrice);
    assert.equal(intelAfterTimeout.btcTrend1h, savedBtc.btcTrend1h);

    const stateAfterTimeout = getLifecycleStateForTest();
    assert.equal(stateAfterTimeout.cachedFlowContext?.oiZec, savedFlow.oiZec);
    assert.equal(stateAfterTimeout.cachedBtcContext?.btcPrice, savedBtc.btcPrice);
  } finally {
    Date.now = realDateNow;
    setRequestTimeoutForTest(null);
  }
});

test('HTTP endpoints distinguish upstream request timeouts (502/500) from actual shutdown (503)', async () => {
  setRequestTimeoutForTest(20);

  globalThis.fetch = ((_input: string | URL | Request, init?: RequestInit) => {
    return new Promise<Response>((_resolve, reject) => {
      const sig = init?.signal;
      if (sig?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        reject(err);
        return;
      }
      sig?.addEventListener(
        'abort',
        () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        },
        { once: true }
      );
    });
  }) as typeof fetch;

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

  // Outside shutdown: upstream timeouts must return 502 (dashboard) and 500 (scan-now), NOT 503
  const dashTimeoutRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/dashboard`);
  assert.equal(dashTimeoutRes.status, 502, 'GET /api/dashboard upstream timeout must return 502, not 503');
  const dashTimeoutBody = (await dashTimeoutRes.json()) as { error: string };
  assert.notEqual(dashTimeoutBody.error, 'Server is shutting down');

  const scanTimeoutRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/bot/scan-now`, {
    method: 'POST',
  });
  assert.equal(scanTimeoutRes.status, 500, 'POST /api/bot/scan-now upstream timeout must return 500, not 503');
  const scanTimeoutBody = (await scanTimeoutRes.json()) as { error: string };
  assert.notEqual(scanTimeoutBody.error, 'Server is shutting down');

  // During actual shutdown: both endpoints must return 503 { error: 'Server is shutting down' }
  let releaseOp!: () => void;
  void trackOperation(
    new Promise<void>((resolve) => {
      releaseOp = resolve;
    })
  );
  const shutdownInFlight = shutdown('SIGTERM', { timeoutMs: 400 });

  const dashShutdownRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/dashboard`);
  assert.equal(dashShutdownRes.status, 503);
  assert.deepEqual(await dashShutdownRes.json(), { error: 'Server is shutting down' });

  const scanShutdownRes = await originalFetch(`http://127.0.0.1:${addr.port}/api/bot/scan-now`, {
    method: 'POST',
  });
  assert.equal(scanShutdownRes.status, 503);
  assert.deepEqual(await scanShutdownRes.json(), { error: 'Server is shutting down' });

  releaseOp();
  await shutdownInFlight;
});
