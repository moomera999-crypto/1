import React, { useMemo, useState } from 'react';
import { Download, ShieldCheck, TrendingDown, TrendingUp } from 'lucide-react';
import { downloadCsvEndpoint } from '../utils/csvDownload';
import type {
  ManagedTrade,
  MarketIntelligence,
  PerformanceStats,
  SignalDirection,
  TelegramAlert,
} from '../types/trading';

interface ActiveTradeCardProps {
  activeTrade: ManagedTrade | null;
  tradesHistory: ManagedTrade[];
  performance: PerformanceStats;
  marketIntelligence?: MarketIntelligence;
  livePrice: number;
  selectedAlert: TelegramAlert | null;
  telegramPulse?: { active: boolean; signal: SignalDirection | null };
  onTradeUpdated: () => void;
}

const STATUS_LABELS: Record<ManagedTrade['status'], { text: string; colorClass: string }> = {
  PENDING: { text: 'Pending Entry', colorClass: 'text-amber-300' },
  ACTIVE: { text: 'Active Position', colorClass: 'text-emerald-400' },
  TP1_HIT: { text: 'TP1 Hit · SL at Breakeven', colorClass: 'text-teal-300' },
  CLOSED_TP2: { text: 'Closed at TP2', colorClass: 'text-emerald-400' },
  CLOSED_TP3: { text: 'Closed at TP3', colorClass: 'text-emerald-300' },
  BREAKEVEN_WIN: { text: 'Breakeven Win (+0.5R)', colorClass: 'text-teal-300' },
  STOPPED_OUT: { text: 'Stopped Out', colorClass: 'text-rose-400' },
};

export const ActiveTradeCard: React.FC<ActiveTradeCardProps> = ({
  activeTrade,
  tradesHistory,
  performance,
  marketIntelligence,
  livePrice,
  selectedAlert,
  telegramPulse,
  onTradeUpdated,
}) => {
  const [accountBalance, setAccountBalance] = useState<string>('1000');
  const [riskPct, setRiskPct] = useState<string>(() =>
    String(performance.effectiveRiskPct ?? 1.0)
  );
  const [exportingCsv, setExportingCsv] = useState<'metrics' | 'trades' | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const handleExportCsv = async (kind: 'metrics' | 'trades') => {
    setExportingCsv(kind);
    setExportError(null);
    const stamp = new Date().toISOString().slice(0, 10);
    try {
      if (kind === 'metrics') {
        await downloadCsvEndpoint(
          '/api/export/trading-metrics.csv',
          `zecpulse-trading-metrics-${stamp}.csv`
        );
      } else {
        await downloadCsvEndpoint('/api/export/trades.csv', `zecpulse-trades-${stamp}.csv`);
      }
    } catch (err) {
      setExportError(err instanceof Error ? err.message : 'Unable to export CSV.');
    } finally {
      setExportingCsv(null);
    }
  };
  const [updatingStatus, setUpdatingStatus] = useState(false);

  const reference = activeTrade
    ? {
        signal: activeTrade.signal,
        entry: activeTrade.entry,
        stopLoss: activeTrade.effectiveStopLoss,
        tp1: activeTrade.tp1,
        tp2: activeTrade.tp2,
        tp3: activeTrade.tp3,
        score: activeTrade.score,
        macroTrend: activeTrade.macroTrend,
        status: activeTrade.status,
      }
    : selectedAlert
      ? {
          signal: selectedAlert.signal,
          entry: selectedAlert.entry,
          stopLoss: selectedAlert.stopLoss,
          tp1: selectedAlert.tp1,
          tp2: selectedAlert.tp2,
          tp3: selectedAlert.tp3,
          score: selectedAlert.score,
          macroTrend: selectedAlert.macroTrend,
          status: 'PENDING' as const,
        }
      : null;

  const sizing = useMemo(() => {
    const bal = Math.max(0, Number(accountBalance) || 0);
    const pct = Math.max(0, Number(riskPct) || 0);
    const riskUsd = (bal * pct) / 100;
    if (!reference) {
      return { riskUsd, sizeZec: 0, notionalUsd: 0 };
    }
    const dist = Math.abs(reference.entry - reference.stopLoss);
    const sizeZec = dist > 0 ? riskUsd / dist : 0;
    const notionalUsd = sizeZec * reference.entry;
    return { riskUsd, sizeZec, notionalUsd };
  }, [accountBalance, riskPct, reference]);

  const unrealizedR = useMemo(() => {
    if (!activeTrade) return null;
    const risk = Math.abs(activeTrade.entry - activeTrade.initialStopLoss);
    if (risk <= 0) return null;
    const diff =
      activeTrade.signal === 'LONG'
        ? livePrice - activeTrade.entry
        : activeTrade.entry - livePrice;
    return diff / risk;
  }, [activeTrade, livePrice]);

  const handleManualTransition = async (
    nextStatus: ManagedTrade['status'],
    note: string
  ) => {
    if (!activeTrade) return;
    setUpdatingStatus(true);
    try {
      await fetch('/api/trades/status', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          trade_id: activeTrade.id,
          status: nextStatus,
          exit_price: livePrice,
          note,
        }),
      });
      onTradeUpdated();
    } finally {
      setUpdatingStatus(false);
    }
  };

  const pulseClass = telegramPulse?.active
    ? telegramPulse.signal === 'SHORT'
      ? 'dispatch-glow-card-rose border-rose-400/80'
      : 'dispatch-glow-card-emerald border-emerald-400/80'
    : 'border-slate-800/90';

  return (
    <section
      aria-label="Active trade management, position sizing, and performance"
      className={`bg-[#181A20] border rounded-lg overflow-hidden transition-colors duration-300 ${pulseClass}`}
    >
      <div className="grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-800/80">
        {/* Left: Active Trade & Lifecycle */}
        <div className="lg:col-span-5 p-5 flex flex-col justify-between gap-4">
          <div className="flex items-start justify-between gap-3">
            <div>
              <div className="flex items-center gap-2">
                <h2 className="font-[family-name:var(--font-display)] text-base font-semibold text-slate-100">
                  Active Trade & Risk Manager
                </h2>
                {telegramPulse?.active && (
                  <span className="text-[11px] font-mono font-semibold text-emerald-300 whitespace-nowrap">
                    · Telegram Sent
                  </span>
                )}
              </div>
              <p className="text-xs text-slate-400 mt-0.5">
                {activeTrade
                  ? 'Confirmed live position with Breakeven & +0.5R trailing lock'
                  : selectedAlert
                    ? 'Previewing confirmed alert setup for sizing'
                    : 'Waiting for next confirmed 88+ institutional setup'}
              </p>
            </div>
            {reference && (
              <span
                className={`text-xs font-mono font-semibold whitespace-nowrap ${
                  STATUS_LABELS[reference.status].colorClass
                }`}
              >
                {activeTrade && marketIntelligence?.trailingProtected
                  ? 'Trailing +0.5R Protected'
                  : STATUS_LABELS[reference.status].text}
              </span>
            )}
          </div>

          {reference ? (
            <>
              <div className="grid grid-cols-3 sm:grid-cols-6 gap-3 py-3 border-y border-slate-800/70 font-mono tabular-nums text-xs">
                <div>
                  <div className="text-[11px] text-slate-500">Direction</div>
                  <div
                    className={`font-bold flex items-center gap-1 mt-0.5 ${
                      reference.signal === 'LONG' ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {reference.signal === 'LONG' ? (
                      <TrendingUp className="w-3.5 h-3.5" />
                    ) : (
                      <TrendingDown className="w-3.5 h-3.5" />
                    )}
                    {reference.signal}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Entry</div>
                  <div className="text-slate-100 font-medium mt-0.5">${reference.entry.toFixed(2)}</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Effective SL</div>
                  <div className="text-rose-400 font-medium mt-0.5">${reference.stopLoss.toFixed(2)}</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">TP1 (1:1.5)</div>
                  <div className="text-emerald-400 mt-0.5">${reference.tp1.toFixed(2)}</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">TP2 (1:2.5)</div>
                  <div className="text-emerald-400 mt-0.5">${reference.tp2.toFixed(2)}</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-500">Live PnL</div>
                  <div
                    className={`font-semibold mt-0.5 ${
                      (unrealizedR ?? 0) >= 0 ? 'text-emerald-400' : 'text-rose-400'
                    }`}
                  >
                    {unrealizedR !== null ? `${unrealizedR >= 0 ? '+' : ''}${unrealizedR.toFixed(2)}R` : '—'}
                  </div>
                </div>
              </div>

              {activeTrade && (
                <div className="space-y-2">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="text-[11px] font-mono text-slate-400 truncate max-w-[260px]">
                      {activeTrade.notes[activeTrade.notes.length - 1]}
                    </div>
                    <div className="flex items-center gap-1.5">
                      {activeTrade.status === 'ACTIVE' && (
                        <button
                          type="button"
                          disabled={updatingStatus}
                          onClick={() =>
                            handleManualTransition('TP1_HIT', 'TP1 marked hit — SL moved to Breakeven')
                          }
                          className="px-2.5 py-1 text-xs font-medium rounded bg-slate-800 hover:bg-slate-700 text-teal-300 border border-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Move SL to BE
                        </button>
                      )}
                      {activeTrade.status === 'TP1_HIT' && (
                        <button
                          type="button"
                          disabled={updatingStatus}
                          onClick={() =>
                            handleManualTransition(
                              'BREAKEVEN_WIN',
                              `Closed at Breakeven after TP1 (+0.5R)`
                            )
                          }
                          className="px-2.5 py-1 text-xs font-medium rounded bg-slate-800 hover:bg-slate-700 text-teal-300 border border-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                        >
                          Close BE Win
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={updatingStatus}
                        onClick={() =>
                          handleManualTransition('CLOSED_TP2', `Manually closed @ $${livePrice.toFixed(2)}`)
                        }
                        className="px-2.5 py-1 text-xs font-medium rounded bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Close Win
                      </button>
                      <button
                        type="button"
                        disabled={updatingStatus}
                        onClick={() =>
                          handleManualTransition('STOPPED_OUT', `Closed at stop @ $${livePrice.toFixed(2)}`)
                        }
                        className="px-2.5 py-1 text-xs font-medium rounded bg-slate-800 hover:bg-slate-700 text-rose-300 border border-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
                      >
                        Close Stop
                      </button>
                    </div>
                  </div>
                  {activeTrade.lessonApplied && (
                    <p dir="auto" className="text-[11px] text-slate-400 leading-relaxed">
                      Lesson applied: {activeTrade.lessonApplied}
                    </p>
                  )}
                </div>
              )}
            </>
          ) : (
            <div className="py-6 text-xs text-slate-500 leading-relaxed">
              No confirmed trade active. Setups passing the active {performance.adaptiveMinScore}+/100 gate and risk/data-integrity checks appear here and auto-dispatch to Telegram.
            </div>
          )}
        </div>

        {/* Middle: Automated Position Sizing Calculator */}
        <div className="lg:col-span-4 p-5 space-y-4">
          <div className="flex items-center justify-between gap-2">
            <h3 className="font-[family-name:var(--font-display)] text-sm font-semibold text-slate-100">
              Position Sizing
            </h3>
            <button
              type="button"
              onClick={() => setRiskPct(String(performance.effectiveRiskPct))}
              className="inline-flex items-center gap-1 text-xs font-mono text-amber-300 hover:text-amber-200 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
              title="Sync smart volatility & streak-adjusted risk"
            >
              <ShieldCheck className="w-3.5 h-3.5 text-amber-400" />
              Auto {performance.effectiveRiskPct.toFixed(2)}%
            </button>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <label className="block">
              <span className="text-[11px] text-slate-400 block mb-1">Account Balance (USDT)</span>
              <input
                type="number"
                min="10"
                step="50"
                value={accountBalance}
                onChange={(e) => setAccountBalance(e.target.value)}
                className="w-full px-3 py-1.5 text-xs font-mono tabular-nums bg-[#0B0E11] border border-slate-800 rounded-md text-slate-100 focus:outline-none focus:border-amber-500/60"
              />
            </label>
            <label className="block">
              <span className="text-[11px] text-slate-400 block mb-1">
                Risk Per Trade (%) · {marketIntelligence?.volatilityRegime ?? 'NORMAL'}
              </span>
              <input
                type="number"
                min="0.1"
                max="10"
                step="0.05"
                value={riskPct}
                onChange={(e) => setRiskPct(e.target.value)}
                className="w-full px-3 py-1.5 text-xs font-mono tabular-nums bg-[#0B0E11] border border-slate-800 rounded-md text-slate-100 focus:outline-none focus:border-amber-500/60"
              />
            </label>
          </div>

          <div className="grid grid-cols-3 gap-3 pt-2 border-t border-slate-800/70 font-mono tabular-nums">
            <div>
              <div className="text-[11px] text-slate-500">Risk Amount</div>
              <div className="text-sm font-semibold text-rose-400 mt-0.5">
                ${sizing.riskUsd.toFixed(2)}
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500">Suggested Size</div>
              <div className="text-sm font-semibold text-amber-300 mt-0.5">
                {sizing.sizeZec.toFixed(2)} ZEC
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500">Position Value</div>
              <div className="text-sm font-semibold text-slate-100 mt-0.5">
                ${sizing.notionalUsd.toFixed(2)}
              </div>
            </div>
          </div>
        </div>

        {/* Right: Historical Win Rate, Adaptive Threshold & Performance */}
        <div className="lg:col-span-3 p-5 flex flex-col justify-between gap-3">
          <div className="flex items-start justify-between gap-2">
            <div>
              <h3 className="font-[family-name:var(--font-display)] text-sm font-semibold text-slate-100">
                Performance & Learning
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Self-calibrating journal stats
              </p>
            </div>
            <span
              className={`text-xs font-mono tabular-nums ${
                performance.adaptiveMinScore > 88 ? 'text-amber-300' : 'text-slate-400'
              }`}
            >
              Min {performance.adaptiveMinScore}/100
            </span>
          </div>

          <div className="grid grid-cols-3 gap-2.5 font-mono tabular-nums">
            <div>
              <div className="text-[11px] text-slate-500">Win Rate</div>
              <div className="text-xl font-bold text-emerald-400 mt-0.5">
                {performance.winRate.toFixed(1)}%
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500">Net R</div>
              <div
                className={`text-xl font-bold mt-0.5 ${
                  performance.netR >= 0 ? 'text-amber-300' : 'text-rose-400'
                }`}
              >
                {performance.netR >= 0 ? '+' : ''}
                {performance.netR.toFixed(1)}R
              </div>
            </div>
            <div>
              <div className="text-[11px] text-slate-500">Gate Score</div>
              <div
                className={`text-xl font-bold mt-0.5 ${
                  performance.adaptiveMinScore > 88 ? 'text-amber-300' : 'text-slate-100'
                }`}
              >
                {performance.adaptiveMinScore}
              </div>
            </div>
          </div>

          <div className="pt-2 border-t border-slate-800/70 space-y-1">
            <div className="flex items-center justify-between text-xs font-mono tabular-nums text-slate-400">
              <span>
                W {performance.wins} · L {performance.losses} · BE {performance.breakevens}
              </span>
              <span>{tradesHistory.length} closed</span>
            </div>
            <div className="flex items-center justify-between text-[11px] font-mono tabular-nums text-slate-500">
              <span>
                Long WR {performance.longWinRate.toFixed(0)}% · Short WR {performance.shortWinRate.toFixed(0)}%
              </span>
              <span>Risk {performance.effectiveRiskPct.toFixed(2)}%</span>
            </div>
            {tradesHistory.length > 0 && (
              <div className="text-[11px] font-mono tabular-nums text-slate-500 truncate">
                Latest: {tradesHistory[0].signal} · {STATUS_LABELS[tradesHistory[0].status].text}
              </div>
            )}
            <div className="pt-2 flex items-center gap-2">
              <button
                type="button"
                onClick={() => handleExportCsv('metrics')}
                disabled={exportingCsv !== null}
                aria-label="Export trading metrics to CSV"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded-md bg-[#0B0E11] hover:bg-slate-800 text-slate-300 border border-slate-800 hover:border-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3 h-3 text-amber-400" />
                <span>{exportingCsv === 'metrics' ? 'Exporting...' : 'Metrics CSV'}</span>
              </button>
              <button
                type="button"
                onClick={() => handleExportCsv('trades')}
                disabled={exportingCsv !== null}
                aria-label="Export trade history to CSV"
                className="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-medium rounded-md bg-[#0B0E11] hover:bg-slate-800 text-slate-300 border border-slate-800 hover:border-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
              >
                <Download className="w-3 h-3 text-amber-400" />
                <span>{exportingCsv === 'trades' ? 'Exporting...' : 'Trades CSV'}</span>
              </button>
            </div>
            {exportError && (
              <p className="text-[11px] text-rose-300 leading-snug">{exportError}</p>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
