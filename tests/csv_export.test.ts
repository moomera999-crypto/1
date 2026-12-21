/// <reference types="node" />
import test, { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zecpulse-csv-export-'));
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
  buildAlertsCsv,
  buildTradesCsv,
  buildTradingMetricsCsv,
  formatCsvCell,
  serializeCsv,
} from '../server/csvExport.ts';
import type { ManagedTrade, PerformanceStats, TelegramAlert } from '../src/types/trading.ts';

after(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

beforeEach(() => {
  resetLifecycleStateForTest();
});

afterEach(() => {
  resetLifecycleStateForTest();
});

function parseCsvRows(csv: string): string[][] {
  const text = csv.startsWith('\uFEFF') ? csv.slice(1) : csv;
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r' && text[i + 1] === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

const samplePerf: PerformanceStats = {
  totalTrades: 4,
  wins: 2,
  losses: 1,
  breakevens: 1,
  winRate: 66.7,
  netR: 2.35,
  consecutiveLosses: 0,
  adaptiveMinScore: 88,
  effectiveRiskPct: 1.0,
  longWinRate: 50,
  shortWinRate: 100,
  recentLessons: ['Respect 4H resistance, avoid late chasing', '=cmd|calc'],
};

const sampleSizing = {
  accountBalanceUsdt: 1000,
  riskPerTradePct: 1.0,
  riskUsd: 10,
  positionSizeZec: 2.5,
  positionValueUsdt: 125,
};

const sampleTrade: ManagedTrade = {
  id: 'trd-1',
  alertId: 'alrt-1',
  symbol: 'ZECUSDT',
  market: 'FUTURES',
  signal: 'LONG',
  status: 'CLOSED_TP2',
  entry: 50,
  initialStopLoss: 46,
  effectiveStopLoss: 50,
  tp1: 54,
  tp2: 58,
  tp3: 62,
  score: 91,
  adaptiveMinScore: 88,
  macroTrend: 'BULLISH',
  positionSizing: sampleSizing,
  lessonApplied: 'Held runner with "clean" structure',
  openedAt: '2026-12-19T10:00:00.000Z',
  updatedAt: '2026-12-19T12:00:00.000Z',
  closedAt: '2026-12-19T12:00:00.000Z',
  exitPrice: 58,
  realizedR: 2.0,
  notes: ['Filled at 50', 'Closed at TP2\nNice execution'],
};

const sampleAlert: TelegramAlert = {
  id: 'alrt-1',
  symbol: 'ZECUSDT',
  market: 'FUTURES',
  timeframe: '15m',
  signal: 'SHORT',
  entry: 55,
  tp1: 51,
  tp2: 47,
  tp3: 43,
  stopLoss: 58,
  score: 90,
  confidence: 88,
  macroTrend: 'BEARISH',
  riskRewardRatio: '1:2.67',
  confluenceChecklist: [
    { label: 'MTF Aligned', met: true, points: 25, maxPoints: 25 },
    { label: 'BTC Trend', met: false, points: 5, maxPoints: 15 },
  ],
  positionSizing: sampleSizing,
  reason: 'رفض عند مقاومة 4H, مع زخم هابط',
  lessonApplied: '+SUM(A1:A2)',
  adaptiveMinScore: 88,
  candleTimestamp: 1_797_600_000_000,
  sentAt: '2026-12-19T14:00:00.000Z',
  rsiAtSignal: 64.2,
  atrAtSignal: 1.45,
  adxAtSignal: 26.8,
  rvolAtSignal: 1.72,
  h1Trend: 'BEARISH',
  source: 'bot_scan',
  telegramForwarded: true,
};

test('formatCsvCell handles RFC 4180 quoting, null/non-finite values, negative numbers, and formula injection', () => {
  assert.equal(formatCsvCell(null), '');
  assert.equal(formatCsvCell(undefined), '');
  assert.equal(formatCsvCell(true), 'true');
  assert.equal(formatCsvCell(false), 'false');
  assert.equal(formatCsvCell(-1.5), '-1.5');
  assert.equal(formatCsvCell(NaN), '');
  assert.equal(formatCsvCell(Infinity), '');
  assert.equal(formatCsvCell('hello, "world"'), '"hello, ""world"""');
  assert.equal(formatCsvCell('line1\nline2'), '"line1\nline2"');
  assert.equal(formatCsvCell('=1+1'), "'=1+1");
  assert.equal(formatCsvCell('+SUM(A1)'), "'+SUM(A1)");
  assert.equal(formatCsvCell('-cmd'), "'-cmd");
  assert.equal(formatCsvCell('@alert'), "'@alert");
  assert.equal(formatCsvCell('  =danger'), "'  =danger");
  assert.equal(serializeCsv(['a', 'b'], [['x', 1]]).startsWith('\uFEFF'), true);
});

test('buildTradingMetricsCsv emits rectangular UTF-8 BOM CSV with all stats and active trade metadata', () => {
  const csv = buildTradingMetricsCsv(
    samplePerf,
    sampleTrade,
    [sampleTrade],
    '2026-12-20T12:00:00.000Z'
  );
  assert.equal(csv.startsWith('\uFEFF'), true);
  const rows = parseCsvRows(csv);
  assert.deepEqual(rows[0], ['metric', 'value', 'unit', 'notes']);
  for (const row of rows) {
    assert.equal(row.length, 4);
  }
  const byMetric = new Map(rows.slice(1).map((r) => [r[0], r[1]]));
  assert.equal(byMetric.get('totalTrades'), '4');
  assert.equal(byMetric.get('winRate'), '66.7');
  assert.equal(byMetric.get('netR'), '2.35');
  assert.equal(byMetric.get('hasActiveTrade'), 'true');
  assert.equal(byMetric.get('activeTradeId'), 'trd-1');
  assert.equal(byMetric.get('closedTradesCount'), '1');
});

test('buildTradesCsv exports active and closed trades with proper escaping and rectangular columns', () => {
  const lossTrade: ManagedTrade = {
    ...sampleTrade,
    id: 'trd-2',
    status: 'STOPPED_OUT',
    realizedR: -1.0,
    exitPrice: 46,
  };
  const csv = buildTradesCsv(sampleTrade, [lossTrade]);
  const rows = parseCsvRows(csv);
  assert.equal(rows.length, 3);
  const width = rows[0].length;
  for (const row of rows) {
    assert.equal(row.length, width);
  }
  assert.equal(rows[1][0], 'ACTIVE');
  assert.equal(rows[1][1], 'trd-1');
  assert.equal(rows[1][26], 'Held runner with "clean" structure');
  assert.equal(rows[1][27], 'Filled at 50 | Closed at TP2\nNice execution');
  assert.equal(rows[2][0], 'CLOSED');
  assert.equal(rows[2][14], '-1');

  const emptyRows = parseCsvRows(buildTradesCsv(null, []));
  assert.equal(emptyRows.length, 1);
});

test('buildAlertsCsv preserves Arabic UTF-8 text, sanitizes formula prefixes, and handles empty list', () => {
  const csv = buildAlertsCsv([sampleAlert]);
  assert.equal(csv.startsWith('\uFEFF'), true);
  const rows = parseCsvRows(csv);
  assert.equal(rows.length, 2);
  const width = rows[0].length;
  assert.equal(rows[1].length, width);
  assert.equal(rows[1][29], 'MTF Aligned (MET 25/25) | BTC Trend (MISS 5/15)');
  assert.equal(rows[1][30], 'رفض عند مقاومة 4H, مع زخم هابط');
  assert.equal(rows[1][31], "'+SUM(A1:A2)");

  const emptyRows = parseCsvRows(buildAlertsCsv([]));
  assert.equal(emptyRows.length, 1);
});

test('HTTP CSV export endpoints return 200 text/csv attachments and 503 during shutdown', async () => {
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

  const endpoints = [
    { path: '/api/export/trading-metrics.csv', prefix: 'zecpulse-trading-metrics-' },
    { path: '/api/export/trades.csv', prefix: 'zecpulse-trades-' },
    { path: '/api/export/alerts.csv', prefix: 'zecpulse-alerts-' },
  ];

  let releaseOp: (() => void) | null = null;
  let shutdownInFlight: Promise<unknown> | null = null;
  try {
    for (const ep of endpoints) {
      const res: Response = await fetch(`http://127.0.0.1:${addr.port}${ep.path}`);
      assert.equal(res.status, 200);
      assert.match(res.headers.get('content-type') ?? '', /^text\/csv;\s*charset=utf-8/i);
      assert.match(
        res.headers.get('content-disposition') ?? '',
        new RegExp(`attachment;\\s*filename="${ep.prefix}`)
      );
      assert.equal(res.headers.get('x-content-type-options'), 'nosniff');
      assert.equal(res.headers.get('cache-control'), 'no-store');
      const bytes = new Uint8Array(await res.arrayBuffer());
      assert.equal(bytes[0], 0xef);
      assert.equal(bytes[1], 0xbb);
      assert.equal(bytes[2], 0xbf);
      const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(bytes);
      assert.equal(text.startsWith('\uFEFF'), true);
      assert.ok(parseCsvRows(text).length >= 1);
    }

    void trackOperation(
      new Promise<void>((resolve) => {
        releaseOp = resolve;
      })
    );
    shutdownInFlight = shutdown('SIGTERM', { timeoutMs: 400 });

    for (const ep of endpoints) {
      const stopRes: Response = await fetch(`http://127.0.0.1:${addr.port}${ep.path}`);
      assert.equal(stopRes.status, 503);
      assert.deepEqual(await stopRes.json(), { error: 'Server is shutting down' });
    }
  } finally {
    if (releaseOp) {
      (releaseOp as () => void)();
    }
    if (shutdownInFlight) {
      await shutdownInFlight;
    } else {
      await shutdown('SIGTERM', { timeoutMs: 400 });
    }
  }
});
