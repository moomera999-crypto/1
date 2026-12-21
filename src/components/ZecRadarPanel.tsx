import React, { useState } from 'react';
import {
  AlertTriangle,
  ArrowRightLeft,
  CheckCircle2,
  Clock,
  GitBranch,
  Layers,
  ShieldCheck,
  XCircle,
  Zap,
} from 'lucide-react';
import type {
  AxisGrade,
  OpportunityState,
  TradeMode,
  TradePlan,
  TradePlanMarket,
  ZecIntelligenceRadar,
} from '../types/trading';

interface ZecRadarPanelProps {
  radar: ZecIntelligenceRadar;
  tradeMode?: TradeMode;
  adaptiveMinScore?: number;
  tradeModeUpdating?: boolean;
  onTradeModeChange?: (mode: TradeMode) => void;
}

function fmtUsd(val: number): string {
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtSignedUsd(val: number): string {
  return `${val > 0 ? '+' : ''}${fmtUsd(val)}`;
}

function fmtPct(val: number, decimals = 2): string {
  return `${val > 0 ? '+' : ''}${val.toFixed(decimals)}%`;
}

const STATE_STYLES: Record<
  OpportunityState,
  { ar: string; className: string }
> = {
  WATCH: {
    ar: 'تحت المراقبة',
    className: 'text-sky-300 border-sky-500/40 bg-sky-500/10',
  },
  DEVELOPING: {
    ar: 'قيد التطور',
    className: 'text-amber-300 border-amber-500/40 bg-amber-500/10',
  },
  CONFIRMED: {
    ar: 'شروط التأكيد متحققة',
    className: 'text-emerald-300 border-emerald-500/50 bg-emerald-500/15',
  },
  BLOCKED: {
    ar: 'غير صالحة للتنفيذ',
    className: 'text-rose-300 border-rose-500/40 bg-rose-500/10',
  },
  INVALIDATED: {
    ar: 'فقدت الشروط',
    className: 'text-rose-200 border-rose-500/50 bg-rose-950/50',
  },
  EXPIRED: {
    ar: 'منتهية الصلاحية',
    className: 'text-slate-300 border-slate-600 bg-slate-800/70',
  },
};

function gradeColor(grade: AxisGrade): string {
  if (grade === 'STRONG') return 'text-emerald-400';
  if (grade === 'MODERATE') return 'text-amber-300';
  return 'text-rose-400';
}

export const ZecRadarPanel: React.FC<ZecRadarPanelProps> = ({
  radar,
  tradeMode = 'FAST',
  adaptiveMinScore,
  tradeModeUpdating = false,
  onTradeModeChange,
}) => {
  const [planMarket, setPlanMarket] = useState<TradePlanMarket>('FUTURES');
  const [showHistory, setShowHistory] = useState(false);

  const activePlan: TradePlan =
    planMarket === 'FUTURES' ? radar.futuresPlan : radar.spotPlan;
  const stateMeta = STATE_STYLES[radar.opportunityState];
  const planStateMeta = STATE_STYLES[activePlan.opportunityState];
  const { spotIntelligence, futuresIntelligence, crossMarket, fourAxes, dataIntegrity } = radar;

  const spotCvdObs =
    spotIntelligence.spotCvdObserved ??
    (dataIntegrity
      ? dataIntegrity.zecSpot.observed &&
        !dataIntegrity.zecSpot.isStale &&
        dataIntegrity.zecSpot.provider !== 'CRYPTOCOMPARE' &&
        (dataIntegrity.zecSpot.status === 'AVAILABLE' ||
          dataIntegrity.zecSpot.status === 'DEGRADED')
      : true);
  const spotDepthObs = spotIntelligence.spotDepthObserved ?? true;
  const oiObs =
    futuresIntelligence.oiObserved ??
    (dataIntegrity
      ? dataIntegrity.openInterest.observed &&
        !dataIntegrity.openInterest.isStale &&
        (dataIntegrity.openInterest.status === 'AVAILABLE' ||
          dataIntegrity.openInterest.status === 'DEGRADED')
      : true);
  const fundingObs =
    futuresIntelligence.fundingObserved ??
    (dataIntegrity
      ? dataIntegrity.fundingAndMark.observed &&
        !dataIntegrity.fundingAndMark.isStale &&
        (dataIntegrity.fundingAndMark.status === 'AVAILABLE' ||
          dataIntegrity.fundingAndMark.status === 'DEGRADED')
      : true);
  const topLsObs = futuresIntelligence.topLsObserved ?? oiObs;
  const globalLsObs = futuresIntelligence.globalLsObserved ?? oiObs;
  const futVolObs = futuresIntelligence.volumeObserved ?? oiObs;

  return (
    <section
      aria-label="ZEC Intelligence Radar & Analytical Trade Plan"
      className="space-y-5"
    >
      {/* 1. Independent Orchestration Layer Header + Spot vs Futures vs Cross-Market */}
      <div className="bg-[#181A20] border border-slate-800/90 rounded-lg overflow-hidden">
        <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="font-[family-name:var(--font-display)] text-base font-semibold text-slate-100">
                ZEC Intelligence Radar
              </h2>
              <span className="text-xs text-slate-500">·</span>
              <span className="text-xs text-slate-400">
                Independent Cross-Market Orchestration
              </span>
            </div>
            <p className="text-xs text-slate-300" dir="auto">
              {radar.opportunityHeadline}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {onTradeModeChange && (
              <div
                role="group"
                aria-label="Trade execution mode"
                className="inline-flex items-center p-0.5 bg-[#0B0E11] border border-slate-800 rounded"
              >
                <button
                  type="button"
                  onClick={() => onTradeModeChange('FAST')}
                  disabled={tradeModeUpdating}
                  aria-pressed={tradeMode === 'FAST'}
                  title="Fast Scalp mode (rapid short-term opportunities, 70+ base gate)"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono font-semibold rounded-sm transition-colors whitespace-nowrap cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                    tradeMode === 'FAST'
                      ? 'bg-amber-500/15 text-amber-300 border border-amber-500/40'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  <Zap className="w-3 h-3" />
                  <span>
                    FAST SCALP
                    {tradeMode === 'FAST' && adaptiveMinScore !== undefined
                      ? ` · ${adaptiveMinScore}+`
                      : ''}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => onTradeModeChange('STRICT')}
                  disabled={tradeModeUpdating}
                  aria-pressed={tradeMode === 'STRICT'}
                  title="Strict Institutional mode (high-confluence filter, 88+ base gate)"
                  className={`inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] font-mono font-semibold rounded-sm transition-colors whitespace-nowrap cursor-pointer disabled:opacity-60 disabled:cursor-not-allowed ${
                    tradeMode === 'STRICT'
                      ? 'bg-sky-500/15 text-sky-300 border border-sky-500/40'
                      : 'text-slate-400 hover:text-slate-200 border border-transparent'
                  }`}
                >
                  <ShieldCheck className="w-3 h-3" />
                  <span>
                    STRICT
                    {tradeMode === 'STRICT' && adaptiveMinScore !== undefined
                      ? ` · ${adaptiveMinScore}+`
                      : ''}
                  </span>
                </button>
              </div>
            )}
            <span
              className={`px-2.5 py-1 text-xs font-mono font-semibold border rounded ${stateMeta.className}`}
            >
              {radar.opportunityState} · {stateMeta.ar}
            </span>
          </div>
        </div>

        {/* 3-Column Cross-Market Architecture: Spot Intelligence | Futures Intelligence | Cross-Market Engine */}
        <div className="grid grid-cols-1 lg:grid-cols-3 divide-y lg:divide-y-0 lg:divide-x divide-slate-800/80">
          {/* Spot Intelligence */}
          <div className="p-5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-sky-300">
                Spot Intelligence (Binance Spot)
              </span>
              <span className="text-[11px] font-mono text-slate-400">
                {spotIntelligence.accumulationSignal}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-3 font-mono tabular-nums text-xs">
              <div>
                <div className="text-[11px] text-slate-500">Spot Price · 24h</div>
                <div className="text-slate-100 font-semibold mt-0.5">
                  ${spotIntelligence.price.toFixed(2)}{' '}
                  <span
                    className={
                      spotIntelligence.change24hPct >= 0
                        ? 'text-emerald-400'
                        : 'text-rose-400'
                    }
                  >
                    {fmtPct(spotIntelligence.change24hPct)}
                  </span>
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Spot 24h Volume</div>
                <div className="text-slate-200 font-semibold mt-0.5">
                  {fmtUsd(spotIntelligence.volume24hUsd)}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Spot Order Flow (4H)</div>
                <div
                  className={
                    !spotCvdObs
                      ? 'text-slate-400 font-semibold mt-0.5'
                      : spotIntelligence.spotCvd4hUsd >= 0
                        ? 'text-emerald-400 font-semibold mt-0.5'
                        : 'text-rose-400 font-semibold mt-0.5'
                  }
                >
                  {spotCvdObs ? fmtSignedUsd(spotIntelligence.spotCvd4hUsd) : 'غير متاح'}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Spot Book Imbalance</div>
                <div className="text-slate-200 font-semibold mt-0.5">
                  {spotDepthObs ? fmtPct(spotIntelligence.spotOrderbookImbalancePct, 1) : 'غير متاح'}
                </div>
              </div>
            </div>
          </div>

          {/* Futures Intelligence */}
          <div className="p-5 space-y-3">
            <div className="flex items-center justify-between">
              <span className="text-xs font-semibold text-amber-300">
                Futures Intelligence (Binance USDT-M)
              </span>
              <span className="text-[11px] font-mono text-slate-400">
                {futuresIntelligence.liquidationPressure.replace(/_/g, ' ')}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-3 font-mono tabular-nums text-xs">
              <div>
                <div className="text-[11px] text-slate-500">Open Interest · 1H Δ</div>
                <div className="text-slate-100 font-semibold mt-0.5">
                  {oiObs ? (
                    <>
                      {fmtUsd(futuresIntelligence.oiUsd)}{' '}
                      <span
                        className={
                          futuresIntelligence.oiChange1hPct >= 0
                            ? 'text-emerald-400'
                            : 'text-rose-400'
                        }
                      >
                        ({fmtPct(futuresIntelligence.oiChange1hPct)})
                      </span>
                    </>
                  ) : (
                    <span className="text-slate-400">غير متاح</span>
                  )}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Funding · Basis</div>
                <div className="text-slate-200 font-semibold mt-0.5">
                  {fundingObs ? (
                    <>
                      {futuresIntelligence.fundingRatePct.toFixed(4)}% ·{' '}
                      {fmtPct(futuresIntelligence.basisPct, 3)}
                    </>
                  ) : (
                    <span className="text-slate-400">غير متاح</span>
                  )}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Top Traders L/S</div>
                <div className="text-slate-200 font-semibold mt-0.5">
                  {topLsObs || globalLsObs ? (
                    <>
                      {topLsObs ? futuresIntelligence.topTraderLongShortRatio.toFixed(2) : 'غير متاح'} (Global{' '}
                      {globalLsObs ? futuresIntelligence.globalAccountLongShortRatio.toFixed(2) : 'غير متاح'})
                    </>
                  ) : (
                    <span className="text-slate-400">غير متاح</span>
                  )}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Futures 24h Volume</div>
                <div className="text-slate-200 font-semibold mt-0.5">
                  {futVolObs ? fmtUsd(futuresIntelligence.volume24hUsd) : 'غير متاح'}
                </div>
              </div>
            </div>
          </div>

          {/* Cross-Market Intelligence Engine */}
          <div className="p-5 space-y-2.5 bg-[#0E1420]">
            <div className="flex items-center justify-between">
              <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
                <ArrowRightLeft className="w-3.5 h-3.5" />
                Cross-Market Engine
              </span>
              <span className="text-[11px] font-mono tabular-nums text-slate-400">
                Spot/Fut {futVolObs ? `${crossMarket.spotToFuturesRatio.toFixed(2)}x` : 'غير متاح'}
              </span>
            </div>
            <div className="text-xs font-medium text-slate-100" dir="auto">
              {crossMarket.divergenceLabel}
            </div>
            <p className="text-[11px] text-slate-400 leading-relaxed" dir="auto">
              {crossMarket.evidenceRuleNote}
            </p>
          </div>
        </div>
      </div>

      {/* 2. Four Separate Evaluation Axes (No Single Misleading Score) */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-200">1. Directional Bias</span>
            <span className={`font-mono font-semibold tabular-nums ${gradeColor(fourAxes.directionalBias.grade)}`}>
              {fourAxes.directionalBias.bias} · {fourAxes.directionalBias.score}/100
            </span>
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-300">
            4H {fourAxes.directionalBias.h4Bias} · 1D {fourAxes.directionalBias.d1Bias}
          </div>
          <div className="text-[11px] text-slate-400" dir="auto">
            {fourAxes.directionalBias.relativeMomentumNote}
          </div>
        </div>

        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-200">2. Positioning Quality</span>
            <span className={`font-mono font-semibold tabular-nums ${gradeColor(fourAxes.positioningQuality.grade)}`}>
              {fourAxes.positioningQuality.grade} · {fourAxes.positioningQuality.score}/100
            </span>
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-300 truncate">
            {fourAxes.positioningQuality.oiTrend}
          </div>
          <div className="text-[11px] text-slate-400 truncate" dir="auto">
            {fourAxes.positioningQuality.fundingImpact}
          </div>
        </div>

        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-200">3. Liquidity Confirmation</span>
            <span className={`font-mono font-semibold tabular-nums ${gradeColor(fourAxes.liquidityConfirmation.grade)}`}>
              {fourAxes.liquidityConfirmation.grade} · {fourAxes.liquidityConfirmation.score}/100
            </span>
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-300 truncate">
            {fourAxes.liquidityConfirmation.volumeNote}
          </div>
          <div className="text-[11px] text-slate-400 truncate" dir="auto">
            {fourAxes.liquidityConfirmation.orderbookNote}
          </div>
        </div>

        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-medium text-slate-200">4. Execution Eligibility</span>
            <span
              className={`font-mono font-semibold tabular-nums ${
                fourAxes.executionEligibility.eligible ? 'text-emerald-400' : 'text-rose-400'
              }`}
            >
              {fourAxes.executionEligibility.eligible ? 'ELIGIBLE' : 'NOT ELIGIBLE'} ·{' '}
              {fourAxes.executionEligibility.score}/100
            </span>
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-300">
            Dist {fourAxes.executionEligibility.entryDistancePct}% · Net R:R{' '}
            {fourAxes.executionEligibility.netRiskRewardTp1}:1
          </div>
          <div className="text-[11px] text-slate-400 truncate" dir="auto">
            {fourAxes.executionEligibility.blockingReasons[0] ||
              'شروط الدخول والوقف والعائد للمخاطرة مستوفاة'}
          </div>
        </div>
      </div>

      {/* 3. Analytical ZEC Trade Plan + 6 Market Scenarios Matrix */}
      <div className="grid grid-cols-1 xl:grid-cols-12 gap-6 items-start">
        {/* Left: Analytical ZEC Trade Plan (7 cols) */}
        <div className="xl:col-span-7 bg-[#181A20] border border-slate-800/90 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-3">
            <div className="space-y-0.5">
              <div className="flex items-center gap-2">
                <h3 className="font-[family-name:var(--font-display)] text-base font-semibold text-slate-100">
                  ZEC Trade Plan
                </h3>
                <span className="text-xs font-mono text-amber-300">
                  v{activePlan.version}
                </span>
                <span
                  className={`px-2 py-0.5 text-[11px] font-mono border rounded ${planStateMeta.className}`}
                >
                  {activePlan.opportunityState}
                </span>
              </div>
              <p className="text-[11px] text-slate-400" dir="auto">
                {activePlan.manualDecisionNotice}
              </p>
            </div>

            <div className="flex items-center gap-2">
              <div
                role="group"
                aria-label="Trade Plan Market Type"
                className="flex items-center gap-1 p-1 bg-[#0B0E11] border border-slate-800 rounded-md"
              >
                <button
                  type="button"
                  onClick={() => setPlanMarket('FUTURES')}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
                    planMarket === 'FUTURES'
                      ? 'bg-amber-500 text-slate-950 font-semibold'
                      : 'text-slate-400 hover:text-slate-100'
                  }`}
                >
                  Futures (L/S)
                </button>
                <button
                  type="button"
                  onClick={() => setPlanMarket('SPOT')}
                  className={`px-2.5 py-1 text-xs font-medium rounded transition-colors cursor-pointer whitespace-nowrap ${
                    planMarket === 'SPOT'
                      ? 'bg-sky-400 text-slate-950 font-semibold'
                      : 'text-slate-400 hover:text-slate-100'
                  }`}
                >
                  Spot (Long Only)
                </button>
              </div>
              <button
                type="button"
                onClick={() => setShowHistory((v) => !v)}
                className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-mono rounded border border-slate-700 bg-slate-800/70 text-slate-200 hover:bg-slate-800 cursor-pointer whitespace-nowrap"
              >
                <GitBranch className="w-3.5 h-3.5 text-amber-400" />
                History ({radar.planVersions.length})
              </button>
            </div>
          </div>

          <div className="p-5 space-y-5">
            {activePlan.direction === 'NO_TRADE' ? (
              <div className="bg-[#0B0E11] border border-slate-800 rounded-md p-4 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-sm font-mono font-bold text-slate-300">
                    NO_TRADE · SPOT (LONG ONLY)
                  </span>
                  <span className="text-xs font-mono text-rose-400">
                    {activePlan.opportunityState}
                  </span>
                </div>
                <p className="text-xs text-slate-300 leading-relaxed" dir="auto">
                  سوق Spot مخصص لفرص الشراء (LONG) فقط، والانحياز الهيكلي الحالي يميل للهبوط. لا تصدر خطة شراء فورية على Spot لتجنب الدخول عكس الاتجاه — راقب نموذج Futures (L/S) أو انتظر ارتكاز السعر وتأكيد التجميع الفوري.
                </p>
              </div>
            ) : (
              <>
                {/* Core Levels Grid */}
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-4 pb-4 border-b border-slate-800/70 font-mono tabular-nums">
                  <div>
                    <div className="text-[11px] text-slate-500">Direction · Market</div>
                    <div
                      className={`text-sm font-bold mt-0.5 ${
                        activePlan.direction === 'LONG' ? 'text-emerald-400' : 'text-rose-400'
                      }`}
                    >
                      {activePlan.direction} · {activePlan.market}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Entry Zone (Structural)</div>
                    <div className="text-sm font-semibold text-slate-100 mt-0.5">
                      ${activePlan.entryZone.low.toFixed(2)} – ${activePlan.entryZone.high.toFixed(2)}
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5" dir="auto">
                      {activePlan.entryZone.structureBasis}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Stop Loss (Structural)</div>
                    <div className="text-sm font-semibold text-rose-400 mt-0.5">
                      ${activePlan.stopLoss.price.toFixed(2)} (-{activePlan.stopLoss.distancePct}%)
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5" dir="auto">
                      {activePlan.stopLoss.basis}
                    </div>
                  </div>
                  <div>
                    <div className="text-[11px] text-slate-500">Net Risk / Reward</div>
                    <div
                      className={`text-sm font-semibold mt-0.5 ${
                        activePlan.riskReward.acceptable ? 'text-emerald-400' : 'text-amber-300'
                      }`}
                    >
                      {activePlan.riskReward.netRrTp1}:1 / {activePlan.riskReward.netRrTp2}:1
                    </div>
                    <div className="text-[11px] text-slate-400 mt-0.5">
                      Fees {activePlan.riskReward.estimatedFeePct}% · Slip{' '}
                      {activePlan.riskReward.slippageBufferPct}%
                      {activePlan.market === 'FUTURES'
                        ? ` · Fund ${activePlan.riskReward.fundingCostPct}%`
                        : ''}
                    </div>
                  </div>
                </div>

                {/* Targets TP1 / TP2 / TP3 */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 font-mono tabular-nums text-xs">
                  <div className="bg-[#0B0E11] border border-slate-800 rounded-md p-3">
                    <div className="flex items-center justify-between text-slate-400">
                      <span>Target 1 (TP1)</span>
                      <span className="text-emerald-400">{activePlan.riskReward.rawRrTp1}R</span>
                    </div>
                    <div className="text-base font-bold text-emerald-400 mt-1">
                      ${activePlan.targets.tp1.toFixed(2)}
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5 font-sans" dir="auto">
                      {activePlan.targets.tp1Basis}
                    </div>
                  </div>
                  <div className="bg-[#0B0E11] border border-slate-800 rounded-md p-3">
                    <div className="flex items-center justify-between text-slate-400">
                      <span>Target 2 (TP2)</span>
                      <span className="text-emerald-400">{activePlan.riskReward.rawRrTp2}R</span>
                    </div>
                    <div className="text-base font-bold text-emerald-400 mt-1">
                      ${activePlan.targets.tp2.toFixed(2)}
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5 font-sans" dir="auto">
                      {activePlan.targets.tp2Basis}
                    </div>
                  </div>
                  <div className="bg-[#0B0E11] border border-slate-800 rounded-md p-3">
                    <div className="flex items-center justify-between text-slate-400">
                      <span>Target 3 (TP3)</span>
                      <span className="text-emerald-400">{activePlan.riskReward.rawRrTp3}R</span>
                    </div>
                    <div className="text-base font-bold text-emerald-300 mt-1">
                      ${activePlan.targets.tp3.toFixed(2)}
                    </div>
                    <div className="text-[11px] text-slate-500 mt-0.5 font-sans" dir="auto">
                      {activePlan.targets.tp3Basis}
                    </div>
                  </div>
                </div>
              </>
            )}

            {/* Invalidation Conditions & Trade Management Rules */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4 pt-2">
              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-rose-300">
                  <AlertTriangle className="w-3.5 h-3.5" />
                  <span>Invalidation Conditions (شروط الإبطال)</span>
                </div>
                <ul className="space-y-1.5 text-xs" dir="auto">
                  {activePlan.invalidationConditions.map((cond) => (
                    <li
                      key={cond.label}
                      className="flex items-start gap-2 text-slate-300"
                    >
                      {cond.triggered ? (
                        <XCircle className="w-3.5 h-3.5 text-rose-400 shrink-0 mt-0.5" />
                      ) : (
                        <ShieldCheck className="w-3.5 h-3.5 text-slate-500 shrink-0 mt-0.5" />
                      )}
                      <div>
                        <div className={cond.triggered ? 'text-rose-300 font-medium' : 'text-slate-200'}>
                          {cond.label}
                        </div>
                        <div className="text-[11px] text-slate-500">{cond.detail}</div>
                      </div>
                    </li>
                  ))}
                </ul>
              </div>

              <div className="space-y-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-300">
                  <Layers className="w-3.5 h-3.5" />
                  <span>Trade Management Rules (إدارة الصفقة)</span>
                </div>
                <ul className="space-y-1.5 text-xs text-slate-300" dir="auto">
                  {activePlan.tradeManagementRules.map((rule) => (
                    <li key={rule} className="flex items-start gap-2">
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400 shrink-0 mt-0.5" />
                      <span>{rule}</span>
                    </li>
                  ))}
                </ul>
              </div>
            </div>

            {/* Non-Silent Version History */}
            {showHistory && radar.planVersions.length > 0 && (
              <div className="pt-4 border-t border-slate-800/80 space-y-2">
                <div className="flex items-center justify-between text-xs text-slate-300">
                  <span className="font-semibold">
                    Plan Version History (سجل الإصدارات غير الصامت)
                  </span>
                  <span className="inline-flex items-center gap-1 font-mono text-[11px] text-slate-500">
                    <Clock className="w-3 h-3" />
                    Immutable Audit Trail
                  </span>
                </div>
                <div className="divide-y divide-slate-800/70 max-h-48 overflow-y-auto">
                  {radar.planVersions.map((ver) => (
                    <div
                      key={ver.id}
                      className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                    >
                      <div className="space-y-0.5" dir="auto">
                        <div className="font-mono text-slate-200">
                          v{ver.version} · {ver.direction} ({ver.opportunityState}) · Entry $
                          {ver.entryZone.optimal.toFixed(2)} · SL ${ver.stopLoss.price.toFixed(2)}
                        </div>
                        <div className="text-[11px] text-slate-400">{ver.versionReason}</div>
                      </div>
                      <span className="text-[11px] font-mono tabular-nums text-slate-500">
                        {new Date(ver.createdAt).toISOString().slice(11, 19)} UTC
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Right: 6 Cross-Market Opportunity Detection Scenarios (5 cols) */}
        <div className="xl:col-span-5 bg-[#181A20] border border-slate-800/90 rounded-lg overflow-hidden">
          <div className="px-5 py-3.5 border-b border-slate-800/80">
            <h3 className="font-[family-name:var(--font-display)] text-base font-semibold text-slate-100">
              Cross-Market Opportunity Scenarios
            </h3>
            <p className="text-xs text-slate-400 mt-0.5">
              تصنيف العلاقة بين السعر، Open Interest، وتدفق Spot الفوري (قرائن وليست إثباتاً منفرداً)
            </p>
          </div>

          <div className="divide-y divide-slate-800/70">
            {crossMarket.scenarios.map((sc) => (
              <div
                key={sc.id}
                className={`px-5 py-3 transition-colors ${
                  sc.active ? 'bg-amber-500/[0.08]' : 'hover:bg-slate-800/25'
                }`}
              >
                <div className="flex items-center justify-between gap-2" dir="auto">
                  <span
                    className={`text-xs font-semibold ${
                      sc.active ? 'text-amber-300' : 'text-slate-200'
                    }`}
                  >
                    {sc.conditionAr}
                  </span>
                  <span
                    className={`text-[11px] font-mono shrink-0 ${
                      sc.active ? 'text-emerald-400 font-semibold' : 'text-slate-500'
                    }`}
                  >
                    {sc.active ? 'ACTIVE' : sc.actionAr}
                  </span>
                </div>
                <div className="mt-1 flex items-center justify-between gap-2 text-xs" dir="auto">
                  <span className="text-slate-300">{sc.interpretationAr}</span>
                  <span className="text-[11px] font-mono text-slate-400 shrink-0">
                    {sc.actionAr}
                  </span>
                </div>
                {sc.active && (
                  <div className="mt-1 text-[11px] font-mono text-amber-200/90">
                    {sc.confidenceNote}
                  </div>
                )}
              </div>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
};
