import React from 'react';
import {
  Activity,
  ArrowDownUp,
  Compass,
  Flame,
  Layers,
  Radar,
  ShieldAlert,
  TrendingUp,
  Waves,
} from 'lucide-react';
import type {
  BehaviorIntelligence,
  BehaviorRegime,
  Ticker24h,
  TrendBias,
} from '../types/trading';

interface BehaviorIntelligencePanelProps {
  behavior: BehaviorIntelligence;
  ticker: Ticker24h;
}

function formatCompactUsd(val: number): string {
  const abs = Math.abs(val);
  const sign = val < 0 ? '-' : '';
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function formatSignedUsd(val: number): string {
  return `${val > 0 ? '+' : ''}${formatCompactUsd(val)}`;
}

function formatPct(val: number): string {
  return `${val > 0 ? '+' : ''}${val.toFixed(2)}%`;
}

const REGIME_META: Record<
  BehaviorRegime,
  { ar: string; en: string; badgeClass: string; surfaceClass: string }
> = {
  ACCUMULATION: {
    ar: 'تجميع مؤسسي',
    en: 'ACCUMULATION',
    badgeClass: 'text-sky-300 border-sky-500/40 bg-sky-500/10',
    surfaceClass: 'border-sky-500/30 bg-[#101826]',
  },
  FRESH_LONG_BUILDUP: {
    ar: 'بناء مراكز شراء',
    en: 'FRESH LONG BUILDUP',
    badgeClass: 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10',
    surfaceClass: 'border-emerald-500/30 bg-[#0F1B1D]',
  },
  SHORT_SQUEEZE: {
    ar: 'تصفية مراكز بيع',
    en: 'SHORT SQUEEZE',
    badgeClass: 'text-amber-300 border-amber-500/40 bg-amber-500/10',
    surfaceClass: 'border-amber-500/30 bg-[#1B1710]',
  },
  DISTRIBUTION: {
    ar: 'تصريف وضغط بيعي',
    en: 'DISTRIBUTION',
    badgeClass: 'text-rose-300 border-rose-500/40 bg-rose-500/10',
    surfaceClass: 'border-rose-500/30 bg-[#1B1218]',
  },
  BREAKOUT_CONFIRMED: {
    ar: 'اختراق مؤكد',
    en: 'BREAKOUT CONFIRMED',
    badgeClass: 'text-emerald-200 border-emerald-400/50 bg-emerald-500/15',
    surfaceClass: 'border-emerald-400/40 bg-[#0E1E1D]',
  },
};

function biasTextColor(bias: TrendBias): string {
  if (bias === 'BULLISH') return 'text-emerald-400';
  if (bias === 'BEARISH') return 'text-rose-400';
  return 'text-slate-300';
}

export const BehaviorIntelligencePanel: React.FC<BehaviorIntelligencePanelProps> = ({
  behavior,
  ticker,
}) => {
  const { fourPillars, engines, behaviorAlerts, dataIntegrity } = behavior;
  const meta = REGIME_META[behavior.regime];

  const oiObs =
    engines.openInterest.oiObserved ??
    (dataIntegrity
      ? dataIntegrity.openInterest.observed &&
        !dataIntegrity.openInterest.isStale &&
        (dataIntegrity.openInterest.status === 'AVAILABLE' ||
          dataIntegrity.openInterest.status === 'DEGRADED')
      : true);
  const fundingObs =
    engines.openInterest.fundingObserved ??
    (dataIntegrity
      ? dataIntegrity.fundingAndMark.observed &&
        !dataIntegrity.fundingAndMark.isStale &&
        (dataIntegrity.fundingAndMark.status === 'AVAILABLE' ||
          dataIntegrity.fundingAndMark.status === 'DEGRADED')
      : true);
  const spotCvdObs =
    engines.cvd.spotCvdObserved ??
    (dataIntegrity
      ? dataIntegrity.zecSpot.observed &&
        !dataIntegrity.zecSpot.isStale &&
        dataIntegrity.zecSpot.provider !== 'CRYPTOCOMPARE' &&
        (dataIntegrity.zecSpot.status === 'AVAILABLE' ||
          dataIntegrity.zecSpot.status === 'DEGRADED')
      : true);
  const futCvdObs =
    engines.cvd.futuresCvdObserved ??
    (dataIntegrity
      ? dataIntegrity.futuresCvd.observed &&
        !dataIntegrity.futuresCvd.isStale &&
        (dataIntegrity.futuresCvd.status === 'AVAILABLE' ||
          dataIntegrity.futuresCvd.status === 'DEGRADED')
      : true);
  const takerObs = engines.cvd.takerRatioObserved ?? oiObs;
  const futVolObs = engines.cvd.futuresVolumeObserved ?? oiObs;
  const relObs = engines.relativeStrength.relObserved ?? true;
  const btcObs =
    engines.relativeStrength.btcObserved ??
    (dataIntegrity
      ? dataIntegrity.btcContext.observed &&
        !dataIntegrity.btcContext.isStale &&
        (dataIntegrity.btcContext.status === 'AVAILABLE' ||
          dataIntegrity.btcContext.status === 'DEGRADED')
      : engines.relativeStrength.btcPrice > 0);
  const whalesObs =
    engines.whaleActivity.whalesObserved ??
    (dataIntegrity
      ? dataIntegrity.spotFlowAndWhales.observed &&
        !dataIntegrity.spotFlowAndWhales.isStale &&
        (dataIntegrity.spotFlowAndWhales.status === 'AVAILABLE' ||
          dataIntegrity.spotFlowAndWhales.status === 'DEGRADED')
      : true);
  const depthObs =
    engines.whaleActivity.depthObserved ??
    (dataIntegrity
      ? (dataIntegrity.futuresDepth.observed &&
          !dataIntegrity.futuresDepth.isStale &&
          (dataIntegrity.futuresDepth.status === 'AVAILABLE' ||
            dataIntegrity.futuresDepth.status === 'DEGRADED')) ||
        (dataIntegrity.spotFlowAndWhales.observed &&
          !dataIntegrity.spotFlowAndWhales.isStale &&
          (dataIntegrity.spotFlowAndWhales.status === 'AVAILABLE' ||
            dataIntegrity.spotFlowAndWhales.status === 'DEGRADED'))
      : true);
  const anyWhaleContextObs = whalesObs || depthObs;

  const totalVol = futVolObs ? engines.cvd.spotVolume24hUsd + engines.cvd.futuresVolume24hUsd : 0;
  const spotSharePct =
    futVolObs && totalVol > 0 ? Math.round((engines.cvd.spotVolume24hUsd / totalVol) * 100) : 50;

  return (
    <section
      aria-label="ZEC Coin Behavior Intelligence Engine"
      className="space-y-4"
    >
      {/* Top Regime Detection Banner + Spot vs Futures Volume */}
      <div className={`rounded-lg border p-5 ${meta.surfaceClass}`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="space-y-1.5 max-w-3xl">
            <div className="flex flex-wrap items-center gap-2.5">
              <span className="text-xs font-medium text-slate-400 uppercase tracking-wider">
                Coin Behavior Engine
              </span>
              <span
                className={`px-2 py-0.5 text-xs font-mono font-semibold border rounded ${meta.badgeClass}`}
              >
                {meta.en} · {meta.ar}
              </span>
              <span className="text-xs font-mono tabular-nums text-slate-400">
                Confidence {behavior.regimeConfidence}%
              </span>
            </div>
            <p className="text-sm text-slate-100 leading-relaxed" dir="auto">
              {behavior.regimeSummary}
            </p>
          </div>

          <div className="min-w-[230px] bg-[#0B0E11]/80 border border-slate-800/90 rounded-md px-3.5 py-2.5 space-y-1.5">
            <div className="flex items-center justify-between text-[11px] text-slate-400">
              <span>Spot vs Futures Volume (24h)</span>
              <span className="font-mono tabular-nums text-slate-200">
                {futVolObs ? `${engines.cvd.spotToFuturesRatio.toFixed(2)}x` : 'غير متاح'}
              </span>
            </div>
            <div className="h-2 w-full bg-slate-800 rounded-sm overflow-hidden flex">
              <div
                className="bg-sky-400 h-full transition-all"
                style={{ width: `${spotSharePct}%` }}
                title={`Spot ${spotSharePct}%`}
              />
              <div
                className="bg-amber-400 h-full transition-all"
                style={{ width: `${100 - spotSharePct}%` }}
                title={`Futures ${100 - spotSharePct}%`}
              />
            </div>
            <div className="flex items-center justify-between text-[11px] font-mono tabular-nums">
              <span className="text-sky-300">
                Spot {formatCompactUsd(engines.cvd.spotVolume24hUsd)}
                {futVolObs ? ` (${spotSharePct}%)` : ''}
              </span>
              <span className="text-amber-300">
                Fut {futVolObs ? formatCompactUsd(engines.cvd.futuresVolume24hUsd) : 'غير متاح'}
              </span>
            </div>
          </div>
        </div>
      </div>

      {/* 4-Pillar Strict Separation Rule */}
      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 gap-4">
        {/* Pillar 1: Directional Bias */}
        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-4 space-y-2.5">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
              <Compass className="w-3.5 h-3.5 text-sky-400" />
              1. Directional Bias
            </span>
            <span className={`font-mono font-semibold ${biasTextColor(fourPillars.directionalBias.bias)}`}>
              {fourPillars.directionalBias.bias}
            </span>
          </div>
          <div className="space-y-1">
            <div className="flex items-center justify-between text-xs font-mono tabular-nums">
              <span className="text-emerald-400">
                صعود {fourPillars.directionalBias.bullishProbPct}%
              </span>
              <span className="text-rose-400">
                هبوط {fourPillars.directionalBias.bearishProbPct}%
              </span>
            </div>
            <div className="h-1.5 w-full bg-slate-800 rounded-sm overflow-hidden flex">
              <div
                className="bg-emerald-500 h-full"
                style={{ width: `${fourPillars.directionalBias.bullishProbPct}%` }}
              />
              <div
                className="bg-rose-500 h-full"
                style={{ width: `${fourPillars.directionalBias.bearishProbPct}%` }}
              />
            </div>
          </div>
          <p className="text-xs text-slate-400 leading-relaxed" dir="auto">
            {fourPillars.directionalBias.summary}
          </p>
        </div>

        {/* Pillar 2: Positioning */}
        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
              <ArrowDownUp className="w-3.5 h-3.5 text-amber-400" />
              2. Positioning (OI)
            </span>
            <span
              className={`font-mono text-[11px] font-semibold ${
                fourPillars.positioning.state === 'NEW_LONGS'
                  ? 'text-emerald-400'
                  : fourPillars.positioning.state === 'SHORT_COVERING'
                    ? 'text-amber-300'
                    : fourPillars.positioning.state === 'NEW_SHORTS' ||
                        fourPillars.positioning.state === 'LONG_LIQUIDATION'
                      ? 'text-rose-400'
                      : 'text-slate-300'
              }`}
            >
              {fourPillars.positioning.state.replace('_', ' ')}
            </span>
          </div>
          <div className="text-sm font-semibold text-slate-100" dir="auto">
            {fourPillars.positioning.label}
          </div>
          <p className="text-xs text-slate-400 leading-relaxed" dir="auto">
            {fourPillars.positioning.detail}
          </p>
        </div>

        {/* Pillar 3: Liquidity Support */}
        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
              <Waves className="w-3.5 h-3.5 text-emerald-400" />
              3. Liquidity Support
            </span>
            <span
              className={`font-mono text-[11px] font-semibold ${
                fourPillars.liquiditySupport.state === 'SUPPORTED'
                  ? 'text-emerald-400'
                  : fourPillars.liquiditySupport.state === 'THIN_OR_TRAP'
                    ? 'text-amber-300'
                    : 'text-rose-400'
              }`}
            >
              {fourPillars.liquiditySupport.state.replace(/_/g, ' ')}
            </span>
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-200 flex items-center justify-between">
            <span>Spot CVD 4H: {spotCvdObs ? formatSignedUsd(engines.cvd.spotCvd4hUsd) : 'غير متاح'}</span>
            <span>Fut CVD: {futCvdObs ? formatSignedUsd(engines.cvd.futuresCvd4hUsd) : 'غير متاح'}</span>
          </div>
          <p className="text-xs text-slate-400 leading-relaxed" dir="auto">
            {fourPillars.liquiditySupport.detail}
          </p>
        </div>

        {/* Pillar 4: Execution Eligibility */}
        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg p-4 space-y-2">
          <div className="flex items-center justify-between text-xs text-slate-400">
            <span className="inline-flex items-center gap-1.5 font-medium text-slate-300">
              <ShieldAlert className="w-3.5 h-3.5 text-rose-400" />
              4. Execution Eligibility
            </span>
            <span
              className={`px-1.5 py-0.5 font-mono text-[11px] font-semibold border rounded ${
                fourPillars.executionEligibility.state === 'ELIGIBLE'
                  ? 'text-emerald-300 border-emerald-500/40 bg-emerald-500/10'
                  : fourPillars.executionEligibility.state === 'WATCH_ONLY'
                    ? 'text-amber-300 border-amber-500/40 bg-amber-500/10'
                    : 'text-rose-300 border-rose-500/40 bg-rose-500/10'
              }`}
            >
              {fourPillars.executionEligibility.state}
            </span>
          </div>
          <div className="text-xs font-mono tabular-nums text-slate-300">
            24h ZEC: {formatPct(ticker.priceChangePercent)} · Mark{' '}
            {fundingObs ? `$${engines.openInterest.markPrice.toFixed(2)}` : 'غير متاح'}
          </div>
          <p className="text-xs text-slate-400 leading-relaxed" dir="auto">
            {fourPillars.executionEligibility.reason}
          </p>
        </div>
      </div>

      {/* 8 Core Behavioral Engines Grid */}
      <div className="bg-[#181A20] border border-slate-800/90 rounded-lg overflow-hidden">
        <div className="px-5 py-3 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-2">
          <h2 className="font-[family-name:var(--font-display)] text-base font-semibold text-slate-100">
            8-Engine Behavioral Intelligence
          </h2>
          <span className="text-xs font-mono tabular-nums text-slate-400">
            Live Binance Spot + USDT-M Futures Orderflow
          </span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-4 divide-y md:divide-y-0 md:gap-px bg-slate-800/70">
          {/* 1. Relative Strength */}
          <div className="bg-[#181A20] p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                <TrendingUp className="w-3.5 h-3.5 text-amber-400" />
                Relative Strength
              </span>
              <span
                className={`font-mono text-[11px] font-semibold ${
                  !relObs
                    ? 'text-slate-400'
                    : engines.relativeStrength.leaderStatus === 'OUTPERFORMING'
                      ? 'text-emerald-400'
                      : engines.relativeStrength.leaderStatus === 'LAGGING'
                        ? 'text-rose-400'
                        : 'text-slate-300'
                }`}
              >
                {relObs ? engines.relativeStrength.leaderStatus : 'غير متاح'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs font-mono tabular-nums">
              <div>
                <div className="text-[11px] text-slate-500">ZEC vs BTC (24h)</div>
                <div
                  className={
                    !relObs
                      ? 'text-slate-400'
                      : engines.relativeStrength.zecVsBtc24hPct >= 0
                        ? 'text-emerald-400'
                        : 'text-rose-400'
                  }
                >
                  {relObs ? formatPct(engines.relativeStrength.zecVsBtc24hPct) : 'غير متاح'}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">ZEC vs ETH (24h)</div>
                <div
                  className={
                    !relObs
                      ? 'text-slate-400'
                      : engines.relativeStrength.zecVsEth24hPct >= 0
                        ? 'text-emerald-400'
                        : 'text-rose-400'
                  }
                >
                  {relObs ? formatPct(engines.relativeStrength.zecVsEth24hPct) : 'غير متاح'}
                </div>
              </div>
            </div>
            <div className="text-[11px] font-mono tabular-nums text-slate-400">
              BTC {btcObs ? `$${engines.relativeStrength.btcPrice.toLocaleString()}` : 'غير متاح'} · ETH{' '}
              {relObs ? `$${engines.relativeStrength.ethPrice.toLocaleString()}` : 'غير متاح'}
            </div>
          </div>

          {/* 2. Whale Activity */}
          <div className="bg-[#181A20] p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                <Flame className="w-3.5 h-3.5 text-sky-400" />
                Whale Activity ($3k+)
              </span>
              <span
                className={`font-mono text-[11px] font-semibold ${
                  !anyWhaleContextObs
                    ? 'text-slate-400'
                    : engines.whaleActivity.whaleBias === 'ACCUMULATING'
                      ? 'text-emerald-400'
                      : engines.whaleActivity.whaleBias === 'DISTRIBUTING'
                        ? 'text-rose-400'
                        : 'text-slate-300'
                }`}
              >
                {anyWhaleContextObs ? engines.whaleActivity.whaleBias : 'غير متاح'}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs font-mono tabular-nums">
              <div>
                <div className="text-[11px] text-slate-500">Net Whale Flow</div>
                <div
                  className={
                    !whalesObs
                      ? 'text-slate-400'
                      : engines.whaleActivity.whaleNetUsd >= 0
                        ? 'text-emerald-400'
                        : 'text-rose-400'
                  }
                >
                  {whalesObs ? formatSignedUsd(engines.whaleActivity.whaleNetUsd) : 'غير متاح'}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Book Imbalance</div>
                <div className={!depthObs ? 'text-slate-400' : 'text-slate-200'}>
                  {depthObs ? formatPct(engines.whaleActivity.orderbookImbalancePct) : 'غير متاح'}
                </div>
              </div>
            </div>
            <div className="text-[11px] font-mono tabular-nums text-slate-400">
              Blocks:{' '}
              {whalesObs
                ? `${engines.whaleActivity.largeBuyCount}B / ${engines.whaleActivity.largeSellCount}S`
                : 'غير متاح'}{' '}
              · Bid Wall{' '}
              {depthObs
                ? engines.whaleActivity.nearestBidWall
                  ? `$${engines.whaleActivity.nearestBidWall.price}`
                  : '—'
                : 'غير متاح'}
            </div>
          </div>

          {/* 3. Open Interest */}
          <div className="bg-[#181A20] p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                <Layers className="w-3.5 h-3.5 text-amber-400" />
                Open Interest (Futures)
              </span>
              <span className="font-mono text-[11px] text-slate-300 tabular-nums">
                FR {fundingObs ? `${engines.openInterest.fundingRatePct.toFixed(4)}%` : 'غير متاح'}
              </span>
            </div>
            <div className="text-sm font-mono font-semibold tabular-nums text-slate-100">
              {oiObs ? (
                <>
                  {formatCompactUsd(engines.openInterest.oiUsd)}{' '}
                  <span className="text-xs text-slate-400 font-normal">
                    ({engines.openInterest.oiZec.toLocaleString()} ZEC)
                  </span>
                </>
              ) : (
                <span className="text-slate-400">غير متاح</span>
              )}
            </div>
            <div className="grid grid-cols-4 gap-1 text-[11px] font-mono tabular-nums">
              <div>
                <span className="text-slate-500">15m </span>
                <span className={!oiObs ? 'text-slate-400' : engines.openInterest.oiChange15mPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {oiObs ? formatPct(engines.openInterest.oiChange15mPct) : 'غير متاح'}
                </span>
              </div>
              <div>
                <span className="text-slate-500">1h </span>
                <span className={!oiObs ? 'text-slate-400' : engines.openInterest.oiChange1hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {oiObs ? formatPct(engines.openInterest.oiChange1hPct) : 'غير متاح'}
                </span>
              </div>
              <div>
                <span className="text-slate-500">4h </span>
                <span className={!oiObs ? 'text-slate-400' : engines.openInterest.oiChange4hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {oiObs ? formatPct(engines.openInterest.oiChange4hPct) : 'غير متاح'}
                </span>
              </div>
              <div>
                <span className="text-slate-500">24h </span>
                <span className={!oiObs ? 'text-slate-400' : engines.openInterest.oiChange24hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {oiObs ? formatPct(engines.openInterest.oiChange24hPct) : 'غير متاح'}
                </span>
              </div>
            </div>
          </div>

          {/* 4. CVD Intelligence */}
          <div className="bg-[#181A20] p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                <Activity className="w-3.5 h-3.5 text-emerald-400" />
                CVD Intelligence
              </span>
              <span className="font-mono text-[11px] text-amber-300">
                {!spotCvdObs && !futCvdObs
                  ? 'غير متاح'
                  : engines.cvd.flowDivergence.replace('_', ' ')}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs font-mono tabular-nums">
              <div>
                <div className="text-[11px] text-slate-500">Spot CVD (4H)</div>
                <div className={!spotCvdObs ? 'text-slate-400' : engines.cvd.spotCvd4hUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {spotCvdObs ? formatSignedUsd(engines.cvd.spotCvd4hUsd) : 'غير متاح'}
                </div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Futures CVD (4H)</div>
                <div className={!futCvdObs ? 'text-slate-400' : engines.cvd.futuresCvd4hUsd >= 0 ? 'text-emerald-400' : 'text-rose-400'}>
                  {futCvdObs ? formatSignedUsd(engines.cvd.futuresCvd4hUsd) : 'غير متاح'}
                </div>
              </div>
            </div>
            <div className="text-[11px] font-mono tabular-nums text-slate-400">
              15m Spot {spotCvdObs ? formatSignedUsd(engines.cvd.spotCvd15mUsd) : 'غير متاح'} · Taker B/S{' '}
              {takerObs ? engines.cvd.takerBuySellRatio.toFixed(2) : 'غير متاح'}
            </div>
          </div>

          {/* 5. Liquidity Radar */}
          <div className="bg-[#181A20] p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                <Radar className="w-3.5 h-3.5 text-sky-400" />
                Liquidity Radar
              </span>
              <span className="font-mono text-[11px] text-slate-300">
                {engines.liquidityRadar.eqPoolsCount} Pools
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs font-mono tabular-nums">
              <div>
                <div className="text-[11px] text-slate-500">Support</div>
                <div className="text-emerald-400">${engines.liquidityRadar.nearestSupport.toFixed(2)}</div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">Resistance</div>
                <div className="text-rose-400">${engines.liquidityRadar.nearestResistance.toFixed(2)}</div>
              </div>
            </div>
            <div className="text-[11px] text-slate-400 truncate">
              15m Sweep: {engines.liquidityRadar.sweep15m.type === 'NONE' ? 'None active' : engines.liquidityRadar.sweep15m.detail}
            </div>
          </div>

          {/* 6. Structure Analysis (15m / 1H / 4H / 1D) */}
          <div className="bg-[#181A20] p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                <Compass className="w-3.5 h-3.5 text-amber-400" />
                Structure (15m–1D)
              </span>
              <span className="font-mono text-[11px] text-slate-300 tabular-nums">
                {engines.structure.structureShift15m.replace('_', ' ')}
              </span>
            </div>
            <div className="grid grid-cols-4 gap-1 text-center font-mono text-[11px]">
              <div className="bg-[#0B0E11] border border-slate-800 rounded py-1">
                <div className="text-slate-500">15M</div>
                <div className={biasTextColor(engines.structure.m15)}>{engines.structure.m15.slice(0, 4)}</div>
              </div>
              <div className="bg-[#0B0E11] border border-slate-800 rounded py-1">
                <div className="text-slate-500">1H</div>
                <div className={biasTextColor(engines.structure.h1)}>{engines.structure.h1.slice(0, 4)}</div>
              </div>
              <div className="bg-[#0B0E11] border border-slate-800 rounded py-1">
                <div className="text-slate-500">4H</div>
                <div className={biasTextColor(engines.structure.h4)}>{engines.structure.h4.slice(0, 4)}</div>
              </div>
              <div className="bg-[#0B0E11] border border-slate-800 rounded py-1">
                <div className="text-slate-500">1D</div>
                <div className={biasTextColor(engines.structure.d1)}>{engines.structure.d1.slice(0, 4)}</div>
              </div>
            </div>
            <div className="text-[11px] font-mono tabular-nums text-slate-400">
              Bull {engines.structure.bullishProbPct}% · Bear {engines.structure.bearishProbPct}%
            </div>
          </div>

          {/* 7. Volatility Engine */}
          <div className="bg-[#181A20] p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                <Activity className="w-3.5 h-3.5 text-rose-400" />
                Volatility Engine
              </span>
              <span className="font-mono text-[11px] text-amber-300">
                {engines.volatility.regime}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 text-xs font-mono tabular-nums">
              <div>
                <div className="text-[11px] text-slate-500">15m ATR%</div>
                <div className="text-slate-100">{engines.volatility.atrPct15m}%</div>
              </div>
              <div>
                <div className="text-[11px] text-slate-500">BB Width</div>
                <div className={engines.volatility.isSqueeze ? 'text-amber-300' : 'text-slate-100'}>
                  {engines.volatility.bbWidthPct15m}% {engines.volatility.isSqueeze ? '(SQZ)' : ''}
                </div>
              </div>
            </div>
            <div className="text-[11px] text-slate-400 truncate" dir="auto">
              {engines.volatility.expansionNote}
            </div>
          </div>

          {/* 8. Breakout Intelligence */}
          <div className="bg-[#181A20] p-4 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="inline-flex items-center gap-1.5 font-medium text-slate-200">
                <ShieldAlert className="w-3.5 h-3.5 text-emerald-400" />
                Breakout Intelligence
              </span>
              <span
                className={`font-mono text-[11px] font-semibold ${
                  engines.breakout.state === 'CONFIRMED_BREAKOUT'
                    ? 'text-emerald-400'
                    : engines.breakout.state === 'FAKEOUT_TRAP'
                      ? 'text-rose-400'
                      : 'text-slate-300'
                }`}
              >
                {engines.breakout.state.replace(/_/g, ' ')}
              </span>
            </div>
            <div className="flex items-center gap-3 text-[11px] font-mono tabular-nums">
              <span className={engines.breakout.volumeConfirmed ? 'text-emerald-400' : 'text-slate-500'}>
                VOL {engines.breakout.volumeConfirmed ? 'OK' : 'NO'}
              </span>
              <span className={engines.breakout.cvdConfirmed ? 'text-emerald-400' : 'text-slate-500'}>
                CVD {engines.breakout.cvdConfirmed ? 'OK' : 'NO'}
              </span>
              <span className={engines.breakout.oiConfirmed ? 'text-emerald-400' : 'text-slate-500'}>
                OI {engines.breakout.oiConfirmed ? 'OK' : 'NO'}
              </span>
            </div>
            <div className="text-[11px] text-slate-400 leading-relaxed" dir="auto">
              {engines.breakout.verdict}
            </div>
          </div>
        </div>
      </div>

      {/* Behavior Shift Alerts Strip */}
      {behaviorAlerts.length > 0 && (
        <div className="bg-[#181A20] border border-slate-800/90 rounded-lg px-5 py-3 space-y-2">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-200">
              Behavior Shift Alerts (تنبيهات تغيّر سلوك العملة)
            </span>
            <span className="text-[11px] font-mono text-slate-500">
              Auto Telegram on regime shifts
            </span>
          </div>
          <div className="divide-y divide-slate-800/70">
            {behaviorAlerts.slice(0, 3).map((item) => (
              <div
                key={item.id}
                className="py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
              >
                <div className="space-y-0.5" dir="auto">
                  <div className="font-medium text-slate-100">{item.title}</div>
                  <div className="text-[11px] text-slate-400">{item.detail}</div>
                </div>
                <div className="flex items-center gap-2 font-mono text-[11px] tabular-nums text-slate-500 shrink-0">
                  {item.telegramSent && <span className="text-emerald-400">TG Sent</span>}
                  <span>{new Date(item.detectedAt).toISOString().slice(11, 16)} UTC</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}
    </section>
  );
};
