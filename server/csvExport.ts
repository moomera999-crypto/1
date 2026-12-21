import type { ManagedTrade, PerformanceStats, TelegramAlert } from '../src/types/trading.ts';

const CSV_FORMULA_PREFIX_RE = /^[\s]*[=+\-@\t\r]/;
const UTF8_BOM = '\uFEFF';

export function formatCsvCell(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '';

  let str = String(value);
  if (CSV_FORMULA_PREFIX_RE.test(str)) {
    str = `'${str}`;
  }
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function serializeCsv(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<unknown>>
): string {
  const lines = [
    headers.map(formatCsvCell).join(','),
    ...rows.map((row) => row.map(formatCsvCell).join(',')),
  ];
  return `${UTF8_BOM}${lines.join('\r\n')}\r\n`;
}

export function formatCsvDateStamp(date: Date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function buildTradingMetricsCsv(
  performance: PerformanceStats,
  activeTrade: ManagedTrade | null,
  tradesHistory: ReadonlyArray<ManagedTrade>,
  generatedAt: string = new Date().toISOString()
): string {
  const headers = ['metric', 'value', 'unit', 'notes'] as const;
  const rows: Array<[string, unknown, string, string]> = [
    ['generatedAt', generatedAt, 'iso8601', 'Snapshot export timestamp (UTC)'],
    ['totalTrades', performance.totalTrades, 'count', 'Total closed trades evaluated in journal'],
    ['wins', performance.wins, 'count', 'Closed winning trades'],
    ['losses', performance.losses, 'count', 'Closed losing trades'],
    ['breakevens', performance.breakevens, 'count', 'Closed breakeven trades'],
    ['winRate', performance.winRate, 'percent', 'Overall win rate percentage'],
    ['netR', performance.netR, 'R', 'Cumulative net realized R-multiple'],
    ['longWinRate', performance.longWinRate, 'percent', 'Win rate on LONG trades'],
    ['shortWinRate', performance.shortWinRate, 'percent', 'Win rate on SHORT trades'],
    ['consecutiveLosses', performance.consecutiveLosses, 'count', 'Current losing streak'],
    ['adaptiveMinScore', performance.adaptiveMinScore, 'score', 'Active minimum confirmation score gate'],
    ['effectiveRiskPct', performance.effectiveRiskPct, 'percent', 'Effective risk per trade percentage'],
    ['closedTradesCount', tradesHistory.length, 'count', 'Number of closed trades in retained history'],
    ['hasActiveTrade', Boolean(activeTrade), 'boolean', 'Whether a managed trade is currently active'],
    ['activeTradeId', activeTrade?.id ?? '', 'id', 'Active managed trade ID if present'],
    ['activeTradeStatus', activeTrade?.status ?? '', 'status', 'Active managed trade lifecycle status'],
    [
      'recentLessons',
      performance.recentLessons.join(' | '),
      'text',
      'Adaptive post-trade lessons currently active',
    ],
  ];
  return serializeCsv(headers, rows);
}

export function buildTradesCsv(
  activeTrade: ManagedTrade | null,
  tradesHistory: ReadonlyArray<ManagedTrade>
): string {
  const headers = [
    'rowType',
    'id',
    'alertId',
    'symbol',
    'market',
    'signal',
    'status',
    'entry',
    'initialStopLoss',
    'effectiveStopLoss',
    'tp1',
    'tp2',
    'tp3',
    'exitPrice',
    'realizedR',
    'score',
    'adaptiveMinScore',
    'macroTrend',
    'accountBalanceUsdt',
    'riskPerTradePct',
    'riskUsd',
    'positionSizeZec',
    'positionValueUsdt',
    'openedAt',
    'updatedAt',
    'closedAt',
    'lessonApplied',
    'notes',
  ] as const;

  const entries: Array<{ rowType: 'ACTIVE' | 'CLOSED'; trade: ManagedTrade }> = [
    ...(activeTrade ? [{ rowType: 'ACTIVE' as const, trade: activeTrade }] : []),
    ...tradesHistory.map((trade) => ({ rowType: 'CLOSED' as const, trade })),
  ];

  const rows = entries.map(({ rowType, trade }) => [
    rowType,
    trade.id,
    trade.alertId,
    trade.symbol,
    trade.market ?? 'FUTURES',
    trade.signal,
    trade.status,
    trade.entry,
    trade.initialStopLoss,
    trade.effectiveStopLoss,
    trade.tp1,
    trade.tp2,
    trade.tp3,
    trade.exitPrice,
    trade.realizedR,
    trade.score,
    trade.adaptiveMinScore ?? '',
    trade.macroTrend,
    trade.positionSizing.accountBalanceUsdt,
    trade.positionSizing.riskPerTradePct,
    trade.positionSizing.riskUsd,
    trade.positionSizing.positionSizeZec,
    trade.positionSizing.positionValueUsdt,
    trade.openedAt,
    trade.updatedAt,
    trade.closedAt,
    trade.lessonApplied ?? '',
    trade.notes.join(' | '),
  ]);

  return serializeCsv(headers, rows);
}

export function buildAlertsCsv(alerts: ReadonlyArray<TelegramAlert>): string {
  const headers = [
    'id',
    'symbol',
    'market',
    'timeframe',
    'signal',
    'score',
    'adaptiveMinScore',
    'confidence',
    'macroTrend',
    'h1Trend',
    'entry',
    'stopLoss',
    'tp1',
    'tp2',
    'tp3',
    'riskRewardRatio',
    'accountBalanceUsdt',
    'riskPerTradePct',
    'riskUsd',
    'positionSizeZec',
    'positionValueUsdt',
    'rsiAtSignal',
    'atrAtSignal',
    'adxAtSignal',
    'rvolAtSignal',
    'source',
    'telegramForwarded',
    'candleTimestamp',
    'sentAt',
    'confluenceSummary',
    'reason',
    'lessonApplied',
  ] as const;

  const rows = alerts.map((alert) => {
    const confluenceSummary = alert.confluenceChecklist
      .map((item) => `${item.label} (${item.met ? 'MET' : 'MISS'} ${item.points}/${item.maxPoints})`)
      .join(' | ');

    return [
      alert.id,
      alert.symbol,
      alert.market ?? 'FUTURES',
      alert.timeframe,
      alert.signal,
      alert.score,
      alert.adaptiveMinScore ?? '',
      alert.confidence,
      alert.macroTrend,
      alert.h1Trend,
      alert.entry,
      alert.stopLoss,
      alert.tp1,
      alert.tp2,
      alert.tp3,
      alert.riskRewardRatio,
      alert.positionSizing.accountBalanceUsdt,
      alert.positionSizing.riskPerTradePct,
      alert.positionSizing.riskUsd,
      alert.positionSizing.positionSizeZec,
      alert.positionSizing.positionValueUsdt,
      alert.rsiAtSignal,
      alert.atrAtSignal,
      alert.adxAtSignal,
      alert.rvolAtSignal,
      alert.source,
      alert.telegramForwarded,
      alert.candleTimestamp,
      alert.sentAt,
      confluenceSummary,
      alert.reason,
      alert.lessonApplied ?? '',
    ];
  });

  return serializeCsv(headers, rows);
}
