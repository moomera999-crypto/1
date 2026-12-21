import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Layers,
  RefreshCw,
} from 'lucide-react';
import type {
  ShadowPopulation,
  ShadowQualityMarketSlice,
  ShadowQualityModel,
  ShadowQualityReport,
  ShadowSampleSufficiencyStatus,
  TradePlanMarket,
} from '../types/trading';

interface ShadowQualityStripProps {
  refreshSignal?: string;
}

const POPULATION_LABELS: Record<ShadowPopulation, { en: string; ar: string }> = {
  CONFIRMED_ELIGIBLE: { en: 'Confirmed', ar: 'مؤكدة' },
  COUNTERFACTUAL: { en: 'Counterfactual', ar: 'افتراضية' },
  DIAGNOSTIC_LIFECYCLE: { en: 'Diagnostic', ar: 'تشخيصية' },
};

const SUFFICIENCY_STYLES: Record<ShadowSampleSufficiencyStatus, { label: string; className: string }> = {
  INSUFFICIENT: {
    label: 'INSUFFICIENT',
    className: 'text-slate-400 border-slate-700 bg-slate-800/60',
  },
  LIMITED_DESCRIPTIVE: {
    label: 'LIMITED',
    className: 'text-amber-300 border-amber-500/40 bg-amber-500/10',
  },
  DESCRIPTIVE_ONLY: {
    label: 'DESCRIPTIVE',
    className: 'text-sky-300 border-sky-500/40 bg-sky-500/10',
  },
};

function fmtSignedR(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return `${value > 0 ? '+' : ''}${value.toFixed(2)}R`;
}

function fmtPct(value: number | null, alreadyPercent = false): string {
  if (value === null || !Number.isFinite(value)) return '—';
  const pct = alreadyPercent ? value : value * 100;
  return `${pct.toFixed(1)}%`;
}

function fmtPf(value: number | null): string {
  if (value === null || !Number.isFinite(value)) return '—';
  return value.toFixed(2);
}

export const ShadowQualityStrip: React.FC<ShadowQualityStripProps> = ({
  refreshSignal,
}) => {
  const [report, setReport] = useState<ShadowQualityReport | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState(false);

  const [marketFilter, setMarketFilter] = useState<'ALL' | TradePlanMarket>('ALL');
  const [populationFilter, setPopulationFilter] = useState<'ALL' | ShadowPopulation>('ALL');
  const [model, setModel] = useState<ShadowQualityModel>('MANAGED');
  const [hideEmpty, setHideEmpty] = useState(false);

  const fetchReport = useCallback(async (isManual = false) => {
    if (isManual) setRefreshing(true);
    try {
      const res = await fetch('/api/shadow/quality');
      const json = await res.json();
      if (!res.ok) throw new Error(json.error || 'Failed to load shadow quality report');
      setReport(json as ShadowQualityReport);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Unable to fetch shadow quality');
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    fetchReport(false);
  }, [fetchReport]);

  useEffect(() => {
    const timer = setInterval(() => {
      fetchReport(false);
    }, 60_000);
    return () => clearInterval(timer);
  }, [fetchReport]);

  useEffect(() => {
    if (refreshSignal && expanded) {
      fetchReport(false);
    }
  }, [refreshSignal, expanded, fetchReport]);

  const allSlices: ShadowQualityMarketSlice[] = useMemo(() => {
    if (!report) return [];
    return [
      report.slices.confirmedEligible.futures,
      report.slices.confirmedEligible.spot,
      report.slices.counterfactual.futures,
      report.slices.counterfactual.spot,
      report.slices.diagnosticLifecycle.futures,
      report.slices.diagnosticLifecycle.spot,
    ];
  }, [report]);

  const filteredSlices = useMemo(() => {
    return allSlices.filter((slice) => {
      if (marketFilter !== 'ALL' && slice.market !== marketFilter) return false;
      if (populationFilter !== 'ALL' && slice.population !== populationFilter) return false;
      if (hideEmpty && slice.totalObservations === 0) return false;
      return true;
    });
  }, [allSlices, marketFilter, populationFilter, hideEmpty]);

  const rollup = useMemo(() => {
    let totalObs = 0;
    let filled = 0;
    let decided = 0;
    let wins = 0;
    let trailingWins = 0;
    let losses = 0;
    let breakevens = 0;
    let netR = 0;
    let hasNetR = false;

    for (const slice of allSlices) {
      const m = model === 'MANAGED' ? slice.managed : slice.structural;
      totalObs += m.totalObservations;
      filled += m.filledCount;
      decided += m.decidedCount;
      wins += m.wins;
      trailingWins += m.trailingWins;
      losses += m.losses;
      breakevens += m.breakevens;
      if (m.netRealizedRTotal !== null && Number.isFinite(m.netRealizedRTotal)) {
        netR += m.netRealizedRTotal;
        hasNetR = true;
      }
    }

    const winRatePct =
      decided > 0 ? ((wins + trailingWins) / decided) * 100 : null;

    return {
      totalObs,
      filled,
      decided,
      wins: wins + trailingWins,
      losses,
      breakevens,
      winRatePct,
      netR: hasNetR ? netR : null,
    };
  }, [allSlices, model]);

  const activeWarningCount = useMemo(() => {
    if (!report) return 0;
    const w = report.globalWarnings;
    let count = 0;
    if (w.hasArchiveExcluded) count += 1;
    if (w.hasGapsInWindow) count += 1;
    if (w.retentionTruncated) count += 1;
    if (w.continuityDegraded) count += 1;
    if (w.hasPerRecordIncompleteData) count += 1;
    if (w.hasPendingCommit) count += 1;
    return count;
  }, [report]);

  return (
    <section
      aria-label="Shadow observation quality summary"
      className="bg-[#181A20] border border-slate-800/90 rounded-lg overflow-hidden"
    >
      {/* Compact Summary Strip */}
      <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2 min-w-0">
          <div className="flex items-center gap-2 min-w-0">
            <Layers className="w-4 h-4 text-sky-400 shrink-0" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                <h2 className="text-xs font-semibold text-slate-100 whitespace-nowrap">
                  Shadow Quality
                </h2>
                <span className="text-[11px] text-slate-400 whitespace-nowrap" dir="rtl">
                  جودة الملاحظات الخفية
                </span>
                <span className="text-[10px] font-mono text-sky-300 border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 rounded">
                  {model}
                </span>
              </div>
            </div>
          </div>

          {loading && !report ? (
            <span className="text-xs text-slate-500 font-mono">Loading metrics...</span>
          ) : error && !report ? (
            <span className="text-xs text-rose-400 font-mono">{error}</span>
          ) : report ? (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 font-mono tabular-nums text-xs">
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-sans text-slate-500">Obs</span>
                <span className="font-semibold text-slate-100">{rollup.totalObs}</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-sans text-slate-500">Filled</span>
                <span className="font-semibold text-slate-200">{rollup.filled}</span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-sans text-slate-500">Decided</span>
                <span className="font-semibold text-slate-200">
                  {rollup.decided}
                  <span className="text-slate-500 font-normal ml-1 text-[11px]">
                    ({rollup.wins}W/{rollup.losses}L/{rollup.breakevens}BE)
                  </span>
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-sans text-slate-500">Win%</span>
                <span
                  className={`font-semibold ${
                    rollup.winRatePct === null
                      ? 'text-slate-400'
                      : rollup.winRatePct >= 50
                        ? 'text-emerald-400'
                        : 'text-rose-400'
                  }`}
                >
                  {fmtPct(rollup.winRatePct, true)}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <span className="text-[11px] font-sans text-slate-500">Net R</span>
                <span
                  className={`font-semibold ${
                    rollup.netR === null
                      ? 'text-slate-400'
                      : rollup.netR > 0
                        ? 'text-emerald-400'
                        : rollup.netR < 0
                          ? 'text-rose-400'
                          : 'text-slate-200'
                  }`}
                >
                  {fmtSignedR(rollup.netR)}
                </span>
              </div>
              {activeWarningCount > 0 && (
                <span
                  title="Data scope or continuity warnings present"
                  className="inline-flex items-center gap-1 text-[10px] font-mono text-amber-300 border border-amber-500/35 bg-amber-500/10 px-1.5 py-0.5 rounded"
                >
                  <AlertTriangle className="w-3 h-3" />
                  {activeWarningCount} {activeWarningCount === 1 ? 'note' : 'notes'}
                </span>
              )}
            </div>
          ) : null}
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => fetchReport(true)}
            disabled={refreshing}
            aria-label="Refresh shadow quality metrics"
            className="p-1.5 rounded border border-slate-800 bg-[#0B0E11] text-slate-400 hover:text-slate-100 hover:border-slate-700 transition-colors cursor-pointer disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${refreshing ? 'animate-spin' : ''}`} />
          </button>
          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded border border-slate-700 bg-[#0B0E11] hover:bg-slate-800/80 text-[11px] font-medium text-slate-200 transition-colors cursor-pointer whitespace-nowrap"
          >
            <span>{expanded ? 'Hide Table' : 'All Populations'}</span>
            {expanded ? (
              <ChevronUp className="w-3.5 h-3.5 text-slate-400" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5 text-slate-400" />
            )}
          </button>
        </div>
      </div>

      {/* Expandable Single Filterable Multi-Population Table */}
      {expanded && report && (
        <div className="border-t border-slate-800/80 px-4 py-3.5 space-y-3 bg-[#121417]/60">
          {/* Filter Bar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <div
                role="group"
                aria-label="Filter by market"
                className="inline-flex items-center p-0.5 bg-[#0B0E11] border border-slate-800 rounded text-[11px] font-mono"
              >
                {(['ALL', 'FUTURES', 'SPOT'] as const).map((mkt) => (
                  <button
                    key={mkt}
                    type="button"
                    onClick={() => setMarketFilter(mkt)}
                    className={`px-2 py-1 rounded-sm cursor-pointer transition-colors ${
                      marketFilter === mkt
                        ? 'bg-slate-800 text-slate-100 font-semibold'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {mkt}
                  </button>
                ))}
              </div>

              <div
                role="group"
                aria-label="Filter by outcome model"
                className="inline-flex items-center p-0.5 bg-[#0B0E11] border border-slate-800 rounded text-[11px] font-mono"
              >
                {(['MANAGED', 'STRUCTURAL'] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setModel(m)}
                    className={`px-2 py-1 rounded-sm cursor-pointer transition-colors ${
                      model === m
                        ? 'bg-sky-500/20 text-sky-300 font-semibold'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>

              <select
                value={populationFilter}
                onChange={(e) =>
                  setPopulationFilter(e.target.value as 'ALL' | ShadowPopulation)
                }
                aria-label="Filter by observation population"
                className="px-2.5 py-1.5 bg-[#0B0E11] border border-slate-800 rounded text-[11px] font-mono text-slate-200 focus:outline-none focus:border-slate-600"
              >
                <option value="ALL">All Populations</option>
                <option value="CONFIRMED_ELIGIBLE">CONFIRMED_ELIGIBLE</option>
                <option value="COUNTERFACTUAL">COUNTERFACTUAL</option>
                <option value="DIAGNOSTIC_LIFECYCLE">DIAGNOSTIC_LIFECYCLE</option>
              </select>
            </div>

            <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={hideEmpty}
                onChange={(e) => setHideEmpty(e.target.checked)}
                className="rounded border-slate-700 bg-[#0B0E11] accent-amber-400"
              />
              Hide empty slices
            </label>
          </div>

          {/* Single Unified Table */}
          <div className="overflow-x-auto -mx-4 px-4">
            <table className="w-full min-w-[760px] text-left border-collapse font-mono tabular-nums text-[11px]">
              <thead>
                <tr className="border-b border-slate-800 text-[10px] font-sans uppercase tracking-wide text-slate-500">
                  <th className="py-2 pr-3 font-medium">Population / Market</th>
                  <th className="py-2 px-2 font-medium text-right">Obs / Act / Fill</th>
                  <th className="py-2 px-2 font-medium text-right">Decided (W/T/L/BE)</th>
                  <th className="py-2 px-2 font-medium text-right">Win%</th>
                  <th className="py-2 px-2 font-medium text-right">Net R</th>
                  <th className="py-2 px-2 font-medium text-right">Raw R</th>
                  <th className="py-2 px-2 font-medium text-right">PF (Net)</th>
                  <th className="py-2 px-2 font-medium text-right">Drag (R)</th>
                  <th className="py-2 px-2 font-medium text-right">Fill%</th>
                  <th className="py-2 pl-2 font-medium text-right">Sample</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60">
                {filteredSlices.length === 0 ? (
                  <tr>
                    <td
                      colSpan={10}
                      className="py-6 text-center text-xs font-sans text-slate-500"
                    >
                      No observation slices match the selected filters.
                    </td>
                  </tr>
                ) : (
                  filteredSlices.map((slice) => {
                    const m = model === 'MANAGED' ? slice.managed : slice.structural;
                    const popMeta = POPULATION_LABELS[slice.population];
                    const suff = SUFFICIENCY_STYLES[m.sampleSufficiency];
                    return (
                      <tr
                        key={`${slice.population}-${slice.market}`}
                        className="hover:bg-slate-800/30 transition-colors"
                      >
                        <td className="py-2.5 pr-3 font-sans">
                          <div className="flex items-center gap-2">
                            <span
                              className={`text-[10px] font-mono px-1.5 py-0.5 rounded border ${
                                slice.market === 'FUTURES'
                                  ? 'text-amber-300 border-amber-500/30 bg-amber-500/10'
                                  : 'text-sky-300 border-sky-500/30 bg-sky-500/10'
                              }`}
                            >
                              {slice.market}
                            </span>
                            <div>
                              <div className="text-xs font-medium text-slate-100">
                                {popMeta.en}{' '}
                                <span className="text-[11px] font-normal text-slate-400">
                                  · {popMeta.ar}
                                </span>
                              </div>
                            </div>
                          </div>
                        </td>
                        <td className="py-2.5 px-2 text-right text-slate-200">
                          {m.totalObservations} / {m.actionableCount} / {m.filledCount}
                        </td>
                        <td className="py-2.5 px-2 text-right text-slate-200">
                          {m.decidedCount}{' '}
                          <span className="text-slate-500">
                            ({m.wins}/{m.trailingWins}/{m.losses}/{m.breakevens})
                          </span>
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right font-semibold ${
                            m.decidedWinRatePct === null
                              ? 'text-slate-500'
                              : m.decidedWinRatePct >= 50
                                ? 'text-emerald-400'
                                : 'text-rose-400'
                          }`}
                        >
                          {fmtPct(m.decidedWinRatePct, true)}
                        </td>
                        <td
                          className={`py-2.5 px-2 text-right font-semibold ${
                            m.netRealizedRTotal === null
                              ? 'text-slate-500'
                              : m.netRealizedRTotal > 0
                                ? 'text-emerald-400'
                                : m.netRealizedRTotal < 0
                                  ? 'text-rose-400'
                                  : 'text-slate-300'
                          }`}
                        >
                          {fmtSignedR(m.netRealizedRTotal)}
                        </td>
                        <td className="py-2.5 px-2 text-right text-slate-300">
                          {fmtSignedR(m.rawRealizedRTotal)}
                        </td>
                        <td className="py-2.5 px-2 text-right text-slate-300">
                          {fmtPf(m.profitFactorNet)}
                        </td>
                        <td className="py-2.5 px-2 text-right text-slate-400">
                          {fmtSignedR(m.meanFrictionDragR)}
                        </td>
                        <td className="py-2.5 px-2 text-right text-slate-300">
                          {fmtPct(m.fillRateActionable, false)}
                        </td>
                        <td className="py-2.5 pl-2 text-right">
                          <span
                            className={`inline-block text-[10px] px-1.5 py-0.5 rounded border ${suff.className}`}
                          >
                            {suff.label}
                          </span>
                        </td>
                      </tr>
                    );
                  })
                )}
              </tbody>
            </table>
          </div>

          {/* Scope & Warning Footnote */}
          <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-800/70 text-[11px] text-slate-400">
            <p className="leading-relaxed">
              Descriptive retained in-memory window only ({report.evaluationMode}).{' '}
              {report.globalWarnings.hasArchiveExcluded && (
                <span className="text-amber-300">
                  {report.globalWarnings.archiveRecordsExcludedFromKpis} archived record(s) excluded from KPIs.{' '}
                </span>
              )}
              {report.globalWarnings.hasGapsInWindow && (
                <span className="text-amber-300">Data gaps detected in window. </span>
              )}
              {report.globalWarnings.hasPerRecordIncompleteData && (
                <span className="text-amber-300">
                  {report.globalWarnings.incompleteRecordCount} incomplete record(s).{' '}
                </span>
              )}
              {report.globalWarnings.hasPendingCommit && (
                <span className="text-amber-300">Pending uncommitted cycles excluded.</span>
              )}
            </p>
            <span className="text-[10px] font-mono text-slate-500 whitespace-nowrap">
              Updated {new Date(report.generatedAt).toLocaleTimeString()}
            </span>
          </div>
        </div>
      )}
    </section>
  );
};
