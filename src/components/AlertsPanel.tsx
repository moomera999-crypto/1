import React, { useMemo, useState } from 'react';
import { ArrowDownRight, ArrowUpRight, CheckCircle2, Circle, Download, Search, Send, Target } from 'lucide-react';
import { downloadCsvEndpoint } from '../utils/csvDownload';
import type { SignalDirection, TelegramAlert, TimeframeSnapshot } from '../types/trading';

interface AlertsPanelProps {
  alerts: TelegramAlert[];
  selectedAlertId: string | null;
  onSelectAlert: (alert: TelegramAlert) => void;
  m15: TimeframeSnapshot;
  h1: TimeframeSnapshot;
  h4: TimeframeSnapshot;
  adaptiveMinScore?: number;
  onAlertCreated: (alert: TelegramAlert) => void;
  onScanCompleted?: () => void;
}

export const AlertsPanel: React.FC<AlertsPanelProps> = ({
  alerts,
  selectedAlertId,
  onSelectAlert,
  adaptiveMinScore = 88,
  onAlertCreated,
  onScanCompleted,
}) => {
  const [filter, setFilter] = useState<'ALL' | SignalDirection>('ALL');
  const [searchQuery, setSearchQuery] = useState('');
  const [isScanning, setIsScanning] = useState(false);
  const [scanFeedback, setScanFeedback] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);

  const handleExportAlerts = async () => {
    setIsExporting(true);
    setScanFeedback(null);
    const stamp = new Date().toISOString().slice(0, 10);
    try {
      await downloadCsvEndpoint('/api/export/alerts.csv', `zecpulse-alerts-${stamp}.csv`);
    } catch (err) {
      setScanFeedback(err instanceof Error ? err.message : 'Unable to export alerts CSV.');
    } finally {
      setIsExporting(false);
    }
  };

  const filteredAlerts = useMemo(() => {
    return alerts.filter((a) => {
      if (filter !== 'ALL' && a.signal !== filter) return false;
      if (searchQuery.trim()) {
        const q = searchQuery.toLowerCase();
        return (
          a.reason.toLowerCase().includes(q) ||
          a.signal.toLowerCase().includes(q) ||
          a.macroTrend.toLowerCase().includes(q) ||
          a.entry.toString().includes(q)
        );
      }
      return true;
    });
  }, [alerts, filter, searchQuery]);

  const handleLiveAiScan = async () => {
    setIsScanning(true);
    setScanFeedback(null);
    try {
      const res = await fetch('/api/bot/scan-now', { method: 'POST' });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'Live AI scan failed');

      if (data.confirmed && data.alert) {
        onAlertCreated(data.alert);
        onSelectAlert(data.alert);
        setScanFeedback(
          data.alert.telegramForwarded
            ? `Confirmed ${data.alert.signal} (${data.alert.score}/100) — dispatched to Telegram automatically.`
            : `Confirmed ${data.alert.signal} (${data.alert.score}/100) — registered (check Telegram secrets/auto-dispatch).`
        );
      } else {
        onScanCompleted?.();
        setScanFeedback(data.note || 'No confirmed trade setup yet — holding WAIT.');
      }
    } catch (err) {
      setScanFeedback(err instanceof Error ? err.message : 'Unable to complete live AI scan.');
    } finally {
      setIsScanning(false);
    }
  };

  return (
    <aside
      aria-label="Recent Telegram institutional alerts"
      className="bg-[#181A20] border border-slate-800/90 rounded-lg flex flex-col h-full"
    >
      <div className="px-5 py-3.5 border-b border-slate-800/80 flex items-center justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-[family-name:var(--font-display)] text-base font-semibold text-slate-100 truncate">
            Confirmed Telegram Alerts
          </h2>
          <p className="text-xs text-slate-400 mt-0.5 tabular-nums">
            Confirmed Gate ≥ {adaptiveMinScore}/100 · Auto-dispatches to Telegram
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={handleExportAlerts}
            disabled={isExporting}
            aria-label="Export alert history to CSV"
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-medium rounded-md bg-[#0B0E11] hover:bg-slate-800 text-slate-300 border border-slate-800 hover:border-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <Download className="w-3.5 h-3.5 text-amber-400" />
            <span>{isExporting ? 'CSV...' : 'CSV'}</span>
          </button>
          <button
            type="button"
            onClick={handleLiveAiScan}
            disabled={isScanning}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer disabled:opacity-50"
          >
            <Send className="w-3.5 h-3.5 text-amber-400" />
            <span>{isScanning ? 'Scanning AI...' : 'Scan Live AI'}</span>
          </button>
        </div>
      </div>

      <div className="px-5 py-3 border-b border-slate-800/70 space-y-2.5">
        <div className="flex items-center justify-between gap-2">
          <div
            role="group"
            aria-label="Filter alerts by direction"
            className="flex items-center gap-1 p-1 bg-[#0B0E11] border border-slate-800 rounded-lg"
          >
            {(['ALL', 'LONG', 'SHORT'] as const).map((tab) => (
              <button
                key={tab}
                type="button"
                onClick={() => setFilter(tab)}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  filter === tab
                    ? 'bg-slate-800 text-slate-100'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {tab === 'ALL' ? 'All' : tab}
              </button>
            ))}
          </div>

          <div className="relative flex-1 max-w-[190px]">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter reason..."
              aria-label="Filter alerts by keyword"
              className="w-full pl-8 pr-2.5 py-1.5 text-xs bg-[#0B0E11] border border-slate-800 rounded-md text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-amber-500/60"
            />
          </div>
        </div>

        {scanFeedback && (
          <p className="text-xs text-amber-300/90 leading-relaxed">{scanFeedback}</p>
        )}
      </div>

      <div className="divide-y divide-slate-800/80 overflow-y-auto flex-1 max-h-[640px]">
        {filteredAlerts.length === 0 ? (
          <div className="px-5 py-12 text-center space-y-2">
            <p className="text-sm font-medium text-slate-300">No confirmed signals yet</p>
            <p className="text-xs text-slate-500 leading-relaxed">
              Only high-conviction setups scoring {adaptiveMinScore}+/100 that pass all MTF, volume, and BTC checks are shown here and sent to Telegram automatically.
            </p>
          </div>
        ) : (
          filteredAlerts.map((alert) => {
            const isSelected = alert.id === selectedAlertId;
            const isLong = alert.signal === 'LONG';
            const sentDate = new Date(alert.sentAt);
            const timeStr = sentDate.toLocaleTimeString([], {
              hour: '2-digit',
              minute: '2-digit',
              hour12: false,
            });
            const dateStr = sentDate.toLocaleDateString([], {
              month: 'short',
              day: 'numeric',
            });

            return (
              <button
                key={alert.id}
                type="button"
                onClick={() => onSelectAlert(alert)}
                className={`w-full text-left px-5 py-4 transition-colors cursor-pointer block ${
                  isSelected ? 'bg-amber-500/[0.06]' : 'hover:bg-slate-800/35'
                }`}
              >
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span
                      className={`inline-flex items-center gap-1 text-xs font-mono font-bold tracking-wide ${
                        isLong ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {isLong ? (
                        <ArrowUpRight className="w-3.5 h-3.5" />
                      ) : (
                        <ArrowDownRight className="w-3.5 h-3.5" />
                      )}
                      {alert.signal}
                    </span>
                    <span className="text-slate-600" aria-hidden="true">·</span>
                    <span className="text-xs font-mono tabular-nums font-semibold text-amber-300">
                      {alert.score}/100
                    </span>
                    <span className="text-slate-600" aria-hidden="true">·</span>
                    <span className="text-xs font-mono text-slate-400">
                      4H {alert.macroTrend}
                    </span>
                  </div>

                  <div className="flex items-center gap-1.5 text-xs font-mono tabular-nums text-slate-500">
                    <span>{dateStr}</span>
                    <span aria-hidden="true">·</span>
                    <span>{timeStr}</span>
                    {isSelected && <Target className="w-3.5 h-3.5 text-amber-400 ml-1" />}
                  </div>
                </div>

                <div className="grid grid-cols-5 gap-2 mt-3 text-xs font-mono tabular-nums">
                  <div>
                    <div className="text-[11px] text-slate-500">Entry</div>
                    <div className="text-slate-100 font-medium">{alert.entry.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Stop</div>
                    <div className="text-rose-400">{alert.stopLoss.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">TP1 (BE)</div>
                    <div className="text-emerald-400">{alert.tp1.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">TP2</div>
                    <div className="text-emerald-400">{alert.tp2.toFixed(2)}</div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">TP3</div>
                    <div className="text-emerald-300">{alert.tp3.toFixed(2)}</div>
                  </div>
                </div>

                {alert.confluenceChecklist.length > 0 && (
                  <div className="mt-3 pt-2.5 border-t border-slate-800/60 space-y-1">
                    {alert.confluenceChecklist.map((item) => (
                      <div
                        key={item.label}
                        className="flex items-center justify-between gap-2 text-[11px] text-slate-400"
                      >
                        <span className="inline-flex items-center gap-1.5 truncate" dir="auto">
                          {item.met ? (
                            <CheckCircle2 className="w-3 h-3 text-emerald-400 shrink-0" />
                          ) : (
                            <Circle className="w-3 h-3 text-slate-600 shrink-0" />
                          )}
                          <span className="truncate">{item.label}</span>
                        </span>
                        <span className="font-mono tabular-nums text-slate-300 shrink-0">
                          {item.points}/{item.maxPoints}
                        </span>
                      </div>
                    ))}
                  </div>
                )}

                <p dir="auto" className="mt-2.5 text-xs text-slate-300 leading-relaxed line-clamp-2">
                  {alert.reason}
                </p>

                {alert.lessonApplied && (
                  <p dir="auto" className="mt-1.5 text-[11px] text-amber-300/80 leading-relaxed line-clamp-2">
                    Lesson: {alert.lessonApplied}
                  </p>
                )}

                <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] font-mono tabular-nums text-slate-500">
                  <span>Size {alert.positionSizing.positionSizeZec.toFixed(2)} ZEC</span>
                  <span aria-hidden="true">·</span>
                  <span>Risk ${alert.positionSizing.riskUsd.toFixed(2)}</span>
                  <span aria-hidden="true">·</span>
                  <span>ADX {alert.adxAtSignal.toFixed(1)}</span>
                </div>
              </button>
            );
          })
        )}
      </div>
    </aside>
  );
};
