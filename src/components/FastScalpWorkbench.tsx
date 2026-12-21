import React, { useEffect, useMemo, useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Play,
  RotateCcw,
  ShieldCheck,
  SlidersHorizontal,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  BotAutomationStatus,
  DataIntegrityReport,
  HardFilterStatus,
  ManagedTrade,
  PerformanceStats,
  TradeMode,
  TradePlan,
  ZecIntelligenceRadar,
} from '../types/trading';

interface ForceScanResult {
  confirmed: boolean;
  note: string;
  at: string;
  error?: string;
}

interface FastScalpWorkbenchProps {
  radar: ZecIntelligenceRadar;
  hardFilter: HardFilterStatus;
  dataIntegrity: DataIntegrityReport;
  activeTrade: ManagedTrade | null;
  performance: PerformanceStats;
  botStatus: BotAutomationStatus;
  livePrice: number;
  tradeModeUpdating: boolean;
  onTradeModeChange: (mode: TradeMode) => void;
  onSaveFastConfig: (config: { fastMinScore: number; fastRiskPct: number }) => Promise<void>;
  onForceScan: () => Promise<{ confirmed: boolean; note: string } | null>;
}

function getZoneMetrics(plan: TradePlan, livePrice: number) {
  const { low, high, optimal } = plan.entryZone;
  const inZone = livePrice >= low && livePrice <= high;
  const absDiffUsd = inZone
    ? 0
    : livePrice < low
      ? low - livePrice
      : livePrice - high;
  const distPct = livePrice > 0 ? (absDiffUsd / livePrice) * 100 : 0;
  // Convert distance into a 0..100 proximity bar (0% at >= 4% away, 100% inside zone)
  const proximity = inZone ? 100 : Math.max(0, Math.min(98, 100 - distPct * 25));
  const widthClasses = [
    'w-[5%]',
    'w-[10%]',
    'w-[20%]',
    'w-[30%]',
    'w-[40%]',
    'w-1/2',
    'w-[60%]',
    'w-[70%]',
    'w-[80%]',
    'w-[90%]',
    'w-full',
  ];
  const widthClass = widthClasses[Math.min(10, Math.max(0, Math.round(proximity / 10)))];
  return {
    inZone,
    absDiffUsd,
    distPct,
    proximity,
    widthClass,
    optimal,
    low,
    high,
  };
}

export const FastScalpWorkbench: React.FC<FastScalpWorkbenchProps> = ({
  radar,
  hardFilter,
  dataIntegrity,
  activeTrade,
  performance,
  botStatus,
  livePrice,
  tradeModeUpdating,
  onTradeModeChange,
  onSaveFastConfig,
  onForceScan,
}) => {
  const tradeMode: TradeMode = botStatus.tradeMode ?? 'FAST';
  const savedScore = botStatus.fastMinScore ?? 70;
  const savedRisk = botStatus.fastRiskPct ?? 1.0;

  const [expanded, setExpanded] = useState(true);
  const [draftScore, setDraftScore] = useState(savedScore);
  const [draftRisk, setDraftRisk] = useState(savedRisk);
  const [savingConfig, setSavingConfig] = useState(false);
  const [configFeedback, setConfigFeedback] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [scanResult, setScanResult] = useState<ForceScanResult | null>(null);

  useEffect(() => {
    setDraftScore(savedScore);
  }, [savedScore]);

  useEffect(() => {
    setDraftRisk(savedRisk);
  }, [savedRisk]);

  const isDirty =
    Math.round(draftScore) !== Math.round(savedScore) ||
    Math.abs(draftRisk - savedRisk) >= 0.01;

  const activeDirMin = tradeMode === 'FAST' ? 55 : 65;
  const activeSecMin = tradeMode === 'FAST' ? 50 : 60;
  const { fourAxes } = radar;

  const checklist = useMemo(() => {
    const dirScore = fourAxes.directionalBias.score;
    const posScore = fourAxes.positioningQuality.score;
    const liqScore = fourAxes.liquidityConfirmation.score;
    const secondaryOk =
      tradeMode === 'FAST'
        ? posScore >= activeSecMin || liqScore >= activeSecMin
        : posScore >= activeSecMin && liqScore >= activeSecMin;
    const secondaryGap =
      tradeMode === 'FAST'
        ? Math.max(0, activeSecMin - Math.max(posScore, liqScore))
        : Math.max(0, activeSecMin - posScore, activeSecMin - liqScore);

    const integrityOk =
      dataIntegrity.overallStatus === 'AVAILABLE' ||
      dataIntegrity.overallStatus === 'DEGRADED';

    return [
      {
        id: 'hard-filter',
        label: 'Hard Gate',
        labelAr: 'الفلتر الصارم',
        passed: hardFilter.passed,
        detail: hardFilter.passed
          ? 'Open for candidate scan'
          : hardFilter.blockedReason || 'Conditions not met',
      },
      {
        id: 'integrity',
        label: 'Data Integrity',
        labelAr: 'سلامة البيانات',
        passed: integrityOk,
        detail: `${dataIntegrity.overallStatus} (Spot ${dataIntegrity.zecSpot.status} · Fut ${dataIntegrity.openInterest.status})`,
      },
      {
        id: 'active-trade',
        label: 'Trade Slot',
        labelAr: 'مكان الصفقة',
        passed: !activeTrade,
        detail: activeTrade
          ? `Locked by open ${activeTrade.signal} @ $${activeTrade.entry.toFixed(2)}`
          : 'Slot free for new signal',
      },
      {
        id: 'directional',
        label: `Directional Axis (${activeDirMin}+)`,
        labelAr: 'قوة الاتجاه',
        passed: dirScore >= activeDirMin,
        detail:
          dirScore >= activeDirMin
            ? `${dirScore}/100 (${fourAxes.directionalBias.bias})`
            : `${dirScore}/100 · need +${activeDirMin - dirScore} pts`,
      },
      {
        id: 'secondary',
        label:
          tradeMode === 'FAST'
            ? `Pos / Liq Axis (${activeSecMin}+ either)`
            : `Pos & Liq (${activeSecMin}+ both)`,
        labelAr: 'التموضع والسيولة',
        passed: secondaryOk,
        detail: secondaryOk
          ? `Pos ${posScore} · Liq ${liqScore}`
          : `Pos ${posScore} · Liq ${liqScore} · need +${secondaryGap} pts`,
      },
      {
        id: 'execution',
        label: 'Execution Eligibility',
        labelAr: 'صلاحية التنفيذ',
        passed: fourAxes.executionEligibility.eligible,
        detail: fourAxes.executionEligibility.eligible
          ? `Net RR2 ${fourAxes.executionEligibility.netRiskRewardTp2.toFixed(2)}`
          : fourAxes.executionEligibility.blockingReasons[0] || 'Entry/RR blocked',
      },
    ];
  }, [
    fourAxes,
    tradeMode,
    activeDirMin,
    activeSecMin,
    dataIntegrity,
    hardFilter,
    activeTrade,
  ]);

  const passedCount = checklist.filter((item) => item.passed).length;
  const futuresZone = useMemo(
    () => getZoneMetrics(radar.futuresPlan, livePrice),
    [radar.futuresPlan, livePrice]
  );
  const spotZone = useMemo(
    () => getZoneMetrics(radar.spotPlan, livePrice),
    [radar.spotPlan, livePrice]
  );

  const handleForceScanClick = async () => {
    if (scanning) return;
    setScanning(true);
    try {
      const res = await onForceScan();
      if (res) {
        setScanResult({
          confirmed: res.confirmed,
          note: res.note,
          at: new Date().toLocaleTimeString(),
        });
      }
    } catch (err) {
      setScanResult({
        confirmed: false,
        note: '',
        error: err instanceof Error ? err.message : 'Scan failed',
        at: new Date().toLocaleTimeString(),
      });
    } finally {
      setScanning(false);
    }
  };

  const handleApplyConfig = async () => {
    if (savingConfig) return;
    setSavingConfig(true);
    setConfigFeedback(null);
    try {
      await onSaveFastConfig({
        fastMinScore: Math.round(draftScore),
        fastRiskPct: Number(draftRisk.toFixed(2)),
      });
      setConfigFeedback(`Saved: ${Math.round(draftScore)}+ score · ${draftRisk.toFixed(2)}% risk`);
    } catch {
      setConfigFeedback('Could not save settings');
    } finally {
      setSavingConfig(false);
    }
  };

  const handleResetDefaults = () => {
    setDraftScore(70);
    setDraftRisk(1.0);
    setConfigFeedback(null);
  };

  return (
    <section
      aria-label="Fast Scalp controls and live blocker checklist"
      className="bg-[#181A20] border border-slate-800/90 rounded-lg overflow-hidden"
    >
      {/* Top Action Bar */}
      <div className="px-4 py-3 flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-w-0">
          <div className="flex items-center gap-2">
            <SlidersHorizontal className="w-4 h-4 text-amber-400 shrink-0" />
            <h2 className="text-xs font-semibold text-slate-100 whitespace-nowrap">
              Fast Scalp Workbench
            </h2>
            <span className="text-[11px] text-slate-400 whitespace-nowrap" dir="rtl">
              لوحة السكالب وفحص العوائق
            </span>
          </div>
          <span className="text-[11px] font-mono tabular-nums text-slate-300 border border-slate-800 bg-[#0B0E11] px-2 py-0.5 rounded">
            {passedCount}/{checklist.length} gates ready
          </span>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <div
            role="group"
            aria-label="Quick mode switch"
            className="inline-flex items-center p-0.5 bg-[#0B0E11] border border-slate-800 rounded"
          >
            <button
              type="button"
              onClick={() => onTradeModeChange('FAST')}
              disabled={tradeModeUpdating}
              aria-pressed={tradeMode === 'FAST'}
              className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-mono font-semibold rounded-sm cursor-pointer transition-colors disabled:opacity-50 ${
                tradeMode === 'FAST'
                  ? 'bg-amber-500/15 text-amber-300 border border-amber-500/40'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <Zap className="w-3 h-3" />
              FAST
            </button>
            <button
              type="button"
              onClick={() => onTradeModeChange('STRICT')}
              disabled={tradeModeUpdating}
              aria-pressed={tradeMode === 'STRICT'}
              className={`inline-flex items-center gap-1 px-2 py-1 text-[11px] font-mono font-semibold rounded-sm cursor-pointer transition-colors disabled:opacity-50 ${
                tradeMode === 'STRICT'
                  ? 'bg-sky-500/15 text-sky-300 border border-sky-500/40'
                  : 'text-slate-400 hover:text-slate-200 border border-transparent'
              }`}
            >
              <ShieldCheck className="w-3 h-3" />
              STRICT
            </button>
          </div>

          <button
            type="button"
            onClick={handleForceScanClick}
            disabled={scanning}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded bg-amber-500 hover:bg-amber-400 text-slate-950 text-[11px] font-semibold transition-colors cursor-pointer disabled:opacity-60 whitespace-nowrap"
          >
            <Play className={`w-3 h-3 fill-current ${scanning ? 'animate-pulse' : ''}`} />
            <span>{scanning ? 'Scanning...' : 'Force Scan'}</span>
          </button>

          <button
            type="button"
            onClick={() => setExpanded((v) => !v)}
            aria-expanded={expanded}
            aria-label="Toggle blocker checklist and sliders"
            className="p-1.5 rounded border border-slate-800 bg-[#0B0E11] text-slate-400 hover:text-slate-100 cursor-pointer"
          >
            {expanded ? (
              <ChevronUp className="w-3.5 h-3.5" />
            ) : (
              <ChevronDown className="w-3.5 h-3.5" />
            )}
          </button>
        </div>
      </div>

      {/* Inline Force Scan Feedback */}
      {scanResult && (
        <div
          className={`mx-4 mb-3 px-3 py-2 rounded border text-xs flex flex-wrap items-center justify-between gap-2 ${
            scanResult.error
              ? 'bg-rose-500/10 border-rose-500/30 text-rose-200'
              : scanResult.confirmed
                ? 'bg-emerald-500/10 border-emerald-500/40 text-emerald-200'
                : 'bg-[#0B0E11] border-slate-800 text-slate-300'
          }`}
        >
          <span className="font-medium" dir="auto">
            {scanResult.error
              ? `Scan error: ${scanResult.error}`
              : scanResult.confirmed
                ? `Signal confirmed! ${scanResult.note}`
                : scanResult.note || 'No confirmed setup on current closed candle.'}
          </span>
          <span className="text-[10px] font-mono text-slate-500">{scanResult.at}</span>
        </div>
      )}

      {/* Expanded Body: Live Blocker Checklist + Entry Distance + Fast Scalp Sliders */}
      {expanded && (
        <div className="border-t border-slate-800/80 grid grid-cols-1 lg:grid-cols-12 divide-y lg:divide-y-0 lg:divide-x divide-slate-800/80">
          {/* Left: Live Blocker Checklist + Entry Distance */}
          <div className="lg:col-span-7 p-4 space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
              {checklist.map((item) => (
                <div
                  key={item.id}
                  className={`px-3 py-2 rounded border text-xs flex items-start gap-2 ${
                    item.passed
                      ? 'bg-emerald-500/5 border-emerald-500/20'
                      : 'bg-rose-500/5 border-rose-500/25'
                  }`}
                >
                  {item.passed ? (
                    <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 mt-0.5 shrink-0" />
                  ) : (
                    <XCircle className="w-3.5 h-3.5 text-rose-400 mt-0.5 shrink-0" />
                  )}
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 font-medium text-slate-100">
                      <span className="truncate">{item.label}</span>
                      <span className="text-[10px] text-slate-500 font-normal shrink-0">
                        {item.labelAr}
                      </span>
                    </div>
                    <div
                      className={`text-[11px] font-mono mt-0.5 break-words ${
                        item.passed ? 'text-emerald-300/90' : 'text-rose-300/90'
                      }`}
                    >
                      {item.detail}
                    </div>
                  </div>
                </div>
              ))}
            </div>

            {/* Distance to Entry Zone Bars */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 pt-1">
              {[
                { label: 'FUTURES Entry Zone', plan: radar.futuresPlan, z: futuresZone },
                { label: 'SPOT Entry Zone', plan: radar.spotPlan, z: spotZone },
              ].map(({ label, plan, z }) => (
                <div
                  key={label}
                  className="bg-[#0B0E11] border border-slate-800/90 rounded p-3 space-y-2"
                >
                  <div className="flex items-center justify-between text-[11px]">
                    <span className="font-medium text-slate-300">
                      {label}{' '}
                      <span className="font-mono text-slate-500">({plan.direction})</span>
                    </span>
                    <span
                      className={`font-mono font-semibold ${
                        z.inZone ? 'text-emerald-400' : 'text-amber-300'
                      }`}
                    >
                      {z.inZone
                        ? 'IN ZONE'
                        : `${z.distPct.toFixed(2)}% ($${z.absDiffUsd.toFixed(2)})`}
                    </span>
                  </div>
                  <div className="h-1.5 rounded-full bg-slate-800 overflow-hidden">
                    <div
                      className={`h-full rounded-full transition-all duration-300 ${z.widthClass} ${
                        z.inZone ? 'bg-emerald-400' : 'bg-amber-400'
                      }`}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[10px] font-mono text-slate-500 tabular-nums">
                    <span>
                      Zone ${z.low.toFixed(2)} – ${z.high.toFixed(2)}
                    </span>
                    <span>Live ${livePrice.toFixed(2)}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Right: Fast Scalp Score & Risk Sliders */}
          <div className="lg:col-span-5 p-4 space-y-4 bg-[#121417]/40">
            <div className="flex items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-semibold text-slate-100">
                  Fast Scalp Tuning{' '}
                  <span className="text-[11px] font-normal text-slate-400">
                    · ضبط السكالب
                  </span>
                </h3>
                <p className="text-[11px] text-slate-500 mt-0.5">
                  Persisted for FAST mode · safety gates stay locked
                </p>
              </div>
              <button
                type="button"
                onClick={handleResetDefaults}
                title="Reset sliders to 70+ score and 1.00% risk"
                className="inline-flex items-center gap-1 text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
              >
                <RotateCcw className="w-3 h-3" />
                Reset
              </button>
            </div>

            <div className="space-y-3.5">
              {/* Score Slider */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="fast-score-slider" className="text-slate-300 font-medium">
                    Min Signal Score
                  </label>
                  <span className="font-mono tabular-nums font-semibold text-amber-300">
                    {Math.round(draftScore)} / 100
                  </span>
                </div>
                <input
                  id="fast-score-slider"
                  type="range"
                  min={60}
                  max={85}
                  step={1}
                  value={draftScore}
                  onChange={(e) => setDraftScore(Number(e.target.value))}
                  className="w-full accent-amber-400 cursor-pointer"
                />
                <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
                  <span>60 (Faster)</span>
                  <span>
                    Active gate: {performance.adaptiveMinScore}/100
                  </span>
                  <span>85 (Tighter)</span>
                </div>
              </div>

              {/* Risk Slider */}
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-xs">
                  <label htmlFor="fast-risk-slider" className="text-slate-300 font-medium">
                    Base Risk per Trade
                  </label>
                  <span className="font-mono tabular-nums font-semibold text-sky-300">
                    {draftRisk.toFixed(2)}% (${(draftRisk * 10).toFixed(2)} / $1k)
                  </span>
                </div>
                <input
                  id="fast-risk-slider"
                  type="range"
                  min={0.25}
                  max={2.5}
                  step={0.05}
                  value={draftRisk}
                  onChange={(e) => setDraftRisk(Number(e.target.value))}
                  className="w-full accent-sky-400 cursor-pointer"
                />
                <div className="flex items-center justify-between text-[10px] font-mono text-slate-500">
                  <span>0.25%</span>
                  <span>Effective: {performance.effectiveRiskPct.toFixed(2)}%</span>
                  <span>2.50%</span>
                </div>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 pt-1">
              <div className="text-[11px] font-mono text-emerald-300 min-h-[16px]">
                {configFeedback}
              </div>
              <button
                type="button"
                onClick={handleApplyConfig}
                disabled={savingConfig || !isDirty}
                className="px-3.5 py-1.5 rounded bg-slate-100 hover:bg-white text-slate-950 text-xs font-semibold transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
              >
                {savingConfig ? 'Saving...' : 'Apply Settings'}
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};
