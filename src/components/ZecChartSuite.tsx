import React, { useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type {
  CandleWithIndicators,
  TelegramAlert,
  Timeframe,
  TimeframeSnapshot,
} from '../types/trading';

interface ZecChartSuiteProps {
  snapshot: TimeframeSnapshot;
  activeTimeframe: Timeframe;
  onTimeframeChange: (tf: Timeframe) => void;
  selectedAlert: TelegramAlert | null;
  onClearAlert: () => void;
}

interface OverlayState {
  ema20: boolean;
  ema50: boolean;
  ema200: boolean;
  sr50: boolean;
  fvg: boolean;
  ob: boolean;
  liq: boolean;
}

export const ZecChartSuite: React.FC<ZecChartSuiteProps> = ({
  snapshot,
  activeTimeframe,
  onTimeframeChange,
  selectedAlert,
  onClearAlert,
}) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [chartWidth, setChartWidth] = useState(900);
  const [hoverIndex, setHoverIndex] = useState<number | null>(null);
  const [overlays, setOverlays] = useState<OverlayState>({
    ema20: true,
    ema50: true,
    ema200: true,
    sr50: true,
    fvg: true,
    ob: true,
    liq: true,
  });

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const observer = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect.width > 300) {
          setChartWidth(Math.floor(entry.contentRect.width));
        }
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const candles = snapshot.candles;
  const padLeft = 12;
  const padRight = 76;
  const plotWidth = Math.max(200, chartWidth - padLeft - padRight);

  const priceTop = 16;
  const priceHeight = 295;
  const macdTop = priceTop + priceHeight + 28;
  const macdHeight = 92;
  const rsiTop = macdTop + macdHeight + 28;
  const rsiHeight = 84;
  const totalHeight = rsiTop + rsiHeight + 26;

  const activeCandle: CandleWithIndicators | undefined =
    hoverIndex !== null ? candles[hoverIndex] : candles[candles.length - 1];

  const { minPrice, maxPrice } = useMemo(() => {
    let min = Infinity;
    let max = -Infinity;

    for (const c of candles) {
      if (c.low < min) min = c.low;
      if (c.high > max) max = c.high;
      if (overlays.ema20 && c.ema20 !== null) {
        min = Math.min(min, c.ema20);
        max = Math.max(max, c.ema20);
      }
      if (overlays.ema50 && c.ema50 !== null) {
        min = Math.min(min, c.ema50);
        max = Math.max(max, c.ema50);
      }
      if (overlays.ema200 && c.ema200 !== null) {
        min = Math.min(min, c.ema200);
        max = Math.max(max, c.ema200);
      }
    }

    if (overlays.sr50) {
      min = Math.min(min, snapshot.support50);
      max = Math.max(max, snapshot.resistance50);
    }

    if (overlays.ob) {
      for (const ob of snapshot.orderBlocks) {
        min = Math.min(min, ob.low);
        max = Math.max(max, ob.high);
      }
    }

    if (selectedAlert) {
      min = Math.min(min, selectedAlert.stopLoss, selectedAlert.tp1, selectedAlert.tp3, selectedAlert.entry);
      max = Math.max(max, selectedAlert.stopLoss, selectedAlert.tp1, selectedAlert.tp3, selectedAlert.entry);
    }

    const span = max - min || 1;
    return {
      minPrice: min - span * 0.06,
      maxPrice: max + span * 0.06,
    };
  }, [candles, overlays, snapshot.support50, snapshot.resistance50, snapshot.orderBlocks, selectedAlert]);

  const maxVolume = useMemo(
    () => Math.max(...candles.map((c) => c.volume), 1),
    [candles]
  );

  const { macdMin, macdMax } = useMemo(() => {
    let min = -0.01;
    let max = 0.01;
    for (const c of candles) {
      for (const v of [c.macd, c.macdSignal, c.macdHist]) {
        if (v !== null) {
          if (v < min) min = v;
          if (v > max) max = v;
        }
      }
    }
    const absMax = Math.max(Math.abs(min), Math.abs(max)) * 1.15;
    return { macdMin: -absMax, macdMax: absMax };
  }, [candles]);

  const xStep = plotWidth / Math.max(candles.length, 1);
  const candleBodyWidth = Math.max(2, Math.min(8, xStep * 0.62));

  const xForIndex = (i: number) => padLeft + i * xStep + xStep / 2;
  const yForPrice = (p: number) => {
    const ratio = (p - minPrice) / (maxPrice - minPrice || 1);
    return priceTop + priceHeight - ratio * priceHeight;
  };
  const yForMacd = (v: number) => {
    const ratio = (v - macdMin) / (macdMax - macdMin || 1);
    return macdTop + macdHeight - ratio * macdHeight;
  };
  const yForRsi = (v: number) => {
    const clamped = Math.max(0, Math.min(100, v));
    return rsiTop + rsiHeight - (clamped / 100) * rsiHeight;
  };

  const buildPath = (
    getter: (c: CandleWithIndicators) => number | null,
    yMapper: (v: number) => number
  ) => {
    let d = '';
    candles.forEach((c, idx) => {
      const val = getter(c);
      if (val === null) return;
      const x = xForIndex(idx).toFixed(1);
      const y = yMapper(val).toFixed(1);
      d += d === '' ? `M ${x} ${y}` : ` L ${x} ${y}`;
    });
    return d;
  };

  const ema20Path = useMemo(() => buildPath((c) => c.ema20, yForPrice), [candles, minPrice, maxPrice, plotWidth]);
  const ema50Path = useMemo(() => buildPath((c) => c.ema50, yForPrice), [candles, minPrice, maxPrice, plotWidth]);
  const ema200Path = useMemo(() => buildPath((c) => c.ema200, yForPrice), [candles, minPrice, maxPrice, plotWidth]);
  const macdPath = useMemo(() => buildPath((c) => c.macd, yForMacd), [candles, macdMin, macdMax, plotWidth]);
  const macdSigPath = useMemo(() => buildPath((c) => c.macdSignal, yForMacd), [candles, macdMin, macdMax, plotWidth]);
  const rsiPath = useMemo(() => buildPath((c) => c.rsi14, yForRsi), [candles, plotWidth]);

  const priceTicks = useMemo(() => {
    const steps = 5;
    const arr: number[] = [];
    for (let i = 0; i <= steps; i++) {
      arr.push(minPrice + ((maxPrice - minPrice) * i) / steps);
    }
    return arr;
  }, [minPrice, maxPrice]);

  const xTicks = useMemo(() => {
    const step = Math.max(10, Math.floor(candles.length / 7));
    const indices: number[] = [];
    for (let i = 0; i < candles.length; i += step) indices.push(i);
    return indices;
  }, [candles.length]);

  const handleMouseMove = (e: React.MouseEvent<SVGSVGElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = e.clientX - rect.left - padLeft;
    if (relX < 0 || relX > plotWidth) {
      setHoverIndex(null);
      return;
    }
    const idx = Math.min(candles.length - 1, Math.max(0, Math.floor(relX / xStep)));
    setHoverIndex(idx);
  };

  const toggleOverlay = (key: keyof OverlayState) => {
    setOverlays((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const lastCandle = candles[candles.length - 1];
  const macdZeroY = yForMacd(0);

  return (
    <section
      aria-label="ZEC/USDT multi-timeframe SMC chart"
      className="bg-[#181A20] border border-slate-800/90 rounded-lg overflow-hidden"
    >
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-3.5 border-b border-slate-800/80">
        <div className="flex items-center gap-3 min-w-0">
          <h2 className="font-[family-name:var(--font-display)] text-base font-semibold text-slate-100 whitespace-nowrap">
            ZEC/USDT SMC Chart
          </h2>
          <div
            role="group"
            aria-label="Chart timeframe"
            className="flex items-center gap-1 p-1 bg-[#0B0E11] border border-slate-800 rounded-lg"
          >
            {(['15m', '1h', '4h', '1d'] as Timeframe[]).map((tf) => (
              <button
                key={tf}
                type="button"
                onClick={() => onTimeframeChange(tf)}
                className={`px-2.5 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  activeTimeframe === tf
                    ? 'bg-amber-500 text-slate-950 font-semibold'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                {tf.toUpperCase()}
              </button>
            ))}
          </div>
        </div>

        {/* Overlay Toggles */}
        <div className="flex flex-wrap items-center gap-1.5">
          {[
            { key: 'ema20' as const, label: 'EMA 20', activeCls: 'bg-amber-500/10 border-amber-500/40 text-amber-300' },
            { key: 'ema50' as const, label: 'EMA 50', activeCls: 'bg-sky-500/10 border-sky-500/40 text-sky-300' },
            { key: 'ema200' as const, label: 'EMA 200', activeCls: 'bg-violet-500/10 border-violet-500/40 text-violet-300' },
            { key: 'ob' as const, label: `OB (${snapshot.orderBlocks.length})`, activeCls: 'bg-indigo-500/15 border-indigo-400/50 text-indigo-300' },
            { key: 'fvg' as const, label: `FVG (${snapshot.fvgs.length})`, activeCls: 'bg-teal-500/10 border-teal-500/40 text-teal-300' },
            { key: 'liq' as const, label: `EQH/L (${snapshot.liquidityPools.length})`, activeCls: 'bg-orange-500/10 border-orange-400/40 text-orange-300' },
            { key: 'sr50' as const, label: 'S/R', activeCls: 'bg-slate-700/40 border-slate-600 text-slate-200' },
          ].map((btn) => (
            <button
              key={btn.key}
              type="button"
              onClick={() => toggleOverlay(btn.key)}
              className={`px-2 py-1 text-xs font-mono rounded-md border transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                overlays[btn.key]
                  ? btn.activeCls
                  : 'bg-transparent border-slate-800 text-slate-500 hover:text-slate-300'
              }`}
            >
              {btn.label}
            </button>
          ))}
          {selectedAlert && (
            <button
              type="button"
              onClick={onClearAlert}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium rounded-md border border-emerald-500/40 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
            >
              <span>{selectedAlert.signal} ({selectedAlert.score})</span>
              <X className="w-3.5 h-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Telemetry Readout */}
      {activeCandle && (
        <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-1 px-5 py-2.5 bg-[#0D131E] border-b border-slate-800/60 text-xs font-mono tabular-nums">
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-400">
            <span className="text-slate-300">{activeCandle.timeLabel} UTC</span>
            <span>O <span className="text-slate-100">{activeCandle.open.toFixed(2)}</span></span>
            <span>H <span className="text-slate-100">{activeCandle.high.toFixed(2)}</span></span>
            <span>L <span className="text-slate-100">{activeCandle.low.toFixed(2)}</span></span>
            <span>
              C{' '}
              <span className={activeCandle.close >= activeCandle.open ? 'text-emerald-400' : 'text-rose-400'}>
                {activeCandle.close.toFixed(2)}
              </span>
            </span>
            <span>
              RVOL{' '}
              <span className={activeCandle.volumeRatio >= 1.3 ? 'text-amber-300' : 'text-slate-200'}>
                {activeCandle.volumeRatio.toFixed(2)}x
              </span>
            </span>
            <span>
              ADX{' '}
              <span className={(activeCandle.adx14 ?? 0) > 22 ? 'text-emerald-400' : 'text-rose-400'}>
                {activeCandle.adx14 !== null ? activeCandle.adx14.toFixed(1) : '—'}
              </span>
            </span>
          </div>
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            {snapshot.liquiditySweep.type !== 'NONE' && (
              <span className="text-amber-300">
                {snapshot.liquiditySweep.type === 'BULLISH_SWEEP'
                  ? 'SSL Sweep'
                  : snapshot.liquiditySweep.type === 'BEARISH_SWEEP'
                    ? 'BSL Sweep'
                    : 'Sweep Rejection'}
              </span>
            )}
            {overlays.ema20 && activeCandle.ema20 !== null && (
              <span className="text-amber-400">EMA20 {activeCandle.ema20.toFixed(2)}</span>
            )}
            {overlays.ema50 && activeCandle.ema50 !== null && (
              <span className="text-sky-400">EMA50 {activeCandle.ema50.toFixed(2)}</span>
            )}
            {overlays.ema200 && activeCandle.ema200 !== null && (
              <span className="text-violet-400">EMA200 {activeCandle.ema200.toFixed(2)}</span>
            )}
          </div>
        </div>
      )}

      {/* Synchronized Multi-Pane SVG */}
      <div ref={containerRef} className="w-full select-none">
        <svg
          width={chartWidth}
          height={totalHeight}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverIndex(null)}
          className="block w-full cursor-crosshair"
        >
          {/* Price Grid & Axis */}
          {priceTicks.map((tick, idx) => {
            const y = yForPrice(tick);
            return (
              <g key={`p-${idx}`}>
                <line
                  x1={padLeft}
                  x2={padLeft + plotWidth}
                  y1={y}
                  y2={y}
                  stroke="#2B3139"
                  strokeDasharray="2 4"
                  strokeWidth={1}
                />
                <text
                  x={padLeft + plotWidth + 8}
                  y={y + 3.5}
                  fill="#707A8A"
                  fontSize="11"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {tick.toFixed(2)}
                </text>
              </g>
            );
          })}

          {/* Order Blocks (Bullish & Bearish) */}
          {overlays.ob &&
            snapshot.orderBlocks.map((ob) => {
              const startIdx = candles.findIndex((c) => c.timestamp >= ob.timestamp);
              const xStart = startIdx >= 0 ? xForIndex(startIdx) : padLeft;
              const yTop = yForPrice(ob.high);
              const yBot = yForPrice(ob.low);
              const boxH = Math.max(4, yBot - yTop);
              const isBull = ob.type === 'BULLISH';
              return (
                <g key={`ob-${ob.timestamp}-${ob.type}`}>
                  <rect
                    x={xStart}
                    y={yTop}
                    width={Math.max(18, padLeft + plotWidth - xStart)}
                    height={boxH}
                    fill={isBull ? '#3B82F6' : '#F97316'}
                    fillOpacity={0.14}
                    stroke={isBull ? '#60A5FA' : '#FB923C'}
                    strokeOpacity={0.55}
                    strokeWidth={0.9}
                    strokeDasharray="4 2"
                  />
                  <text
                    x={padLeft + plotWidth - 6}
                    y={yTop + 11}
                    textAnchor="end"
                    fill={isBull ? '#93C5FD' : '#FDBA74'}
                    fontSize="9.5"
                    fontWeight="600"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {isBull ? 'Bullish OB' : 'Bearish OB'} ({ob.low.toFixed(1)}–{ob.high.toFixed(1)})
                  </text>
                </g>
              );
            })}

          {/* Unmitigated Fair Value Gaps (FVG) */}
          {overlays.fvg &&
            snapshot.fvgs.map((gap) => {
              const startIdx = candles.findIndex((c) => c.timestamp >= gap.timestamp);
              const xStart = startIdx >= 0 ? xForIndex(startIdx) : padLeft;
              const yTop = yForPrice(gap.high);
              const yBot = yForPrice(gap.low);
              const boxH = Math.max(2, yBot - yTop);
              const isBull = gap.type === 'BULLISH';
              return (
                <g key={`fvg-${gap.timestamp}-${gap.type}`}>
                  <rect
                    x={xStart}
                    y={yTop}
                    width={Math.max(12, padLeft + plotWidth - xStart)}
                    height={boxH}
                    fill={isBull ? '#14B8A6' : '#FB7185'}
                    fillOpacity={0.12}
                    stroke={isBull ? '#14B8A6' : '#FB7185'}
                    strokeOpacity={0.35}
                    strokeWidth={0.75}
                  />
                  <text
                    x={xStart + 4}
                    y={yTop + 10}
                    fill={isBull ? '#5EEAD4' : '#FDA4AF'}
                    fontSize="9"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {isBull ? 'Bull FVG' : 'Bear FVG'}
                  </text>
                </g>
              );
            })}

          {/* Equal Highs / Equal Lows Liquidity Pools */}
          {overlays.liq &&
            snapshot.liquidityPools.map((pool, idx) => {
              const y = yForPrice(pool.price);
              const isEqh = pool.type === 'EQH';
              return (
                <g key={`liq-${pool.type}-${idx}`}>
                  <line
                    x1={padLeft}
                    x2={padLeft + plotWidth}
                    y1={y}
                    y2={y}
                    stroke="#FB923C"
                    strokeOpacity={0.65}
                    strokeDasharray="2 3"
                    strokeWidth={1.1}
                  />
                  <text
                    x={padLeft + 6}
                    y={isEqh ? y - 4 : y + 11}
                    fill="#FDBA74"
                    fontSize="9.5"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {pool.type} ${pool.price.toFixed(2)} ({pool.touches}x)
                  </text>
                </g>
              );
            })}

          {/* 50-Candle S/R & 30-Bar Swing */}
          {overlays.sr50 && (
            <>
              <line
                x1={padLeft}
                x2={padLeft + plotWidth}
                y1={yForPrice(snapshot.resistance50)}
                y2={yForPrice(snapshot.resistance50)}
                stroke="#F6465D"
                strokeOpacity={0.5}
                strokeDasharray="5 4"
                strokeWidth={1}
              />
              <text
                x={padLeft + 6}
                y={yForPrice(snapshot.resistance50) - 5}
                fill="#FDA4AF"
                fontSize="10"
                fontFamily="JetBrains Mono, monospace"
              >
                R50 {snapshot.resistance50.toFixed(2)} · SwingH {snapshot.swingHigh30.toFixed(2)}
              </text>

              <line
                x1={padLeft}
                x2={padLeft + plotWidth}
                y1={yForPrice(snapshot.support50)}
                y2={yForPrice(snapshot.support50)}
                stroke="#0ECB81"
                strokeOpacity={0.5}
                strokeDasharray="5 4"
                strokeWidth={1}
              />
              <text
                x={padLeft + 6}
                y={yForPrice(snapshot.support50) + 12}
                fill="#6EE7B7"
                fontSize="10"
                fontFamily="JetBrains Mono, monospace"
              >
                S50 {snapshot.support50.toFixed(2)} · SwingL {snapshot.swingLow30.toFixed(2)}
              </text>
            </>
          )}

          {/* Selected Alert Price Overlay */}
          {selectedAlert && (
            <g>
              {[
                { label: 'TP3', value: selectedAlert.tp3, color: '#0ECB81' },
                { label: 'TP2', value: selectedAlert.tp2, color: '#34D399' },
                { label: 'TP1', value: selectedAlert.tp1, color: '#6EE7B7' },
                { label: 'ENTRY', value: selectedAlert.entry, color: '#F0B90B' },
                { label: 'SL', value: selectedAlert.stopLoss, color: '#F6465D' },
              ].map((lvl) => {
                const y = yForPrice(lvl.value);
                return (
                  <g key={lvl.label}>
                    <line
                      x1={padLeft}
                      x2={padLeft + plotWidth}
                      y1={y}
                      y2={y}
                      stroke={lvl.color}
                      strokeWidth={1.25}
                      strokeDasharray={lvl.label === 'ENTRY' ? 'none' : '3 3'}
                    />
                    <rect x={padLeft + plotWidth + 2} y={y - 8} width={70} height={16} rx={3} fill={lvl.color} />
                    <text
                      x={padLeft + plotWidth + 6}
                      y={y + 3.5}
                      fill="#090D16"
                      fontSize="10"
                      fontWeight="600"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {lvl.label} {lvl.value.toFixed(1)}
                    </text>
                  </g>
                );
              })}
            </g>
          )}

          {/* Volume */}
          {candles.map((c, idx) => {
            const x = xForIndex(idx);
            const barH = Math.max(1, (c.volume / maxVolume) * 44);
            const isUp = c.close >= c.open;
            return (
              <rect
                key={`v-${c.timestamp}`}
                x={x - candleBodyWidth / 2}
                y={priceTop + priceHeight - barH}
                width={candleBodyWidth}
                height={barH}
                fill={isUp ? '#0ECB81' : '#F6465D'}
                fillOpacity={0.18}
              />
            );
          })}

          {/* Candlesticks */}
          {candles.map((c, idx) => {
            const x = xForIndex(idx);
            const isUp = c.close >= c.open;
            const color = isUp ? '#0ECB81' : '#F6465D';
            const yHigh = yForPrice(c.high);
            const yLow = yForPrice(c.low);
            const yOpen = yForPrice(c.open);
            const yClose = yForPrice(c.close);
            return (
              <g key={`c-${c.timestamp}`}>
                <line x1={x} x2={x} y1={yHigh} y2={yLow} stroke={color} strokeWidth={1.1} />
                <rect
                  x={x - candleBodyWidth / 2}
                  y={Math.min(yOpen, yClose)}
                  width={candleBodyWidth}
                  height={Math.max(1.5, Math.abs(yClose - yOpen))}
                  fill={color}
                  rx={0.5}
                />
              </g>
            );
          })}

          {/* EMAs */}
          {overlays.ema200 && ema200Path && <path d={ema200Path} fill="none" stroke="#A78BFA" strokeWidth={1.5} />}
          {overlays.ema50 && ema50Path && <path d={ema50Path} fill="none" stroke="#38BDF8" strokeWidth={1.5} />}
          {overlays.ema20 && ema20Path && <path d={ema20Path} fill="none" stroke="#F0B90B" strokeWidth={1.6} />}

          {/* Current Spot Price */}
          {lastCandle && !selectedAlert && (
            <g>
              <line
                x1={padLeft}
                x2={padLeft + plotWidth}
                y1={yForPrice(lastCandle.close)}
                y2={yForPrice(lastCandle.close)}
                stroke="#F0B90B"
                strokeOpacity={0.45}
                strokeDasharray="2 3"
              />
              <rect
                x={padLeft + plotWidth + 2}
                y={yForPrice(lastCandle.close) - 9}
                width={66}
                height={18}
                rx={3}
                fill="#F0B90B"
              />
              <text
                x={padLeft + plotWidth + 8}
                y={yForPrice(lastCandle.close) + 3.5}
                fill="#090D16"
                fontSize="11"
                fontWeight="700"
                fontFamily="JetBrains Mono, monospace"
              >
                {lastCandle.close.toFixed(2)}
              </text>
            </g>
          )}

          {/* MACD Sub-Pane */}
          <line x1={0} x2={chartWidth} y1={macdTop - 16} y2={macdTop - 16} stroke="#2B3139" strokeWidth={1} />
          <text x={padLeft} y={macdTop - 3} fill="#929AA5" fontSize="11" fontFamily="JetBrains Mono, monospace">
            MACD (12, 26, 9)
            {activeCandle?.macd !== null && activeCandle?.macd !== undefined
              ? `   Line ${activeCandle.macd.toFixed(3)} · Signal ${activeCandle.macdSignal?.toFixed(3)} · Hist ${activeCandle.macdHist?.toFixed(3)}`
              : ''}
          </text>
          <line x1={padLeft} x2={padLeft + plotWidth} y1={macdZeroY} y2={macdZeroY} stroke="#334155" strokeDasharray="2 3" />
          {candles.map((c, idx) => {
            if (c.macdHist === null) return null;
            const x = xForIndex(idx);
            const yVal = yForMacd(c.macdHist);
            return (
              <rect
                key={`mh-${c.timestamp}`}
                x={x - candleBodyWidth / 2}
                y={Math.min(macdZeroY, yVal)}
                width={candleBodyWidth}
                height={Math.max(1, Math.abs(yVal - macdZeroY))}
                fill={c.macdHist >= 0 ? '#0ECB81' : '#F6465D'}
                fillOpacity={0.65}
              />
            );
          })}
          {macdSigPath && <path d={macdSigPath} fill="none" stroke="#F0B90B" strokeWidth={1.25} />}
          {macdPath && <path d={macdPath} fill="none" stroke="#38BDF8" strokeWidth={1.35} />}

          {/* RSI Sub-Pane */}
          <line x1={0} x2={chartWidth} y1={rsiTop - 16} y2={rsiTop - 16} stroke="#2B3139" strokeWidth={1} />
          <text x={padLeft} y={rsiTop - 3} fill="#929AA5" fontSize="11" fontFamily="JetBrains Mono, monospace">
            RSI (14)
            {activeCandle?.rsi14 !== null && activeCandle?.rsi14 !== undefined
              ? `   ${activeCandle.rsi14.toFixed(2)}`
              : ''}
            {snapshot.divergence !== 'NONE' ? ` · ${snapshot.divergence} DIVERGENCE` : ''}
          </text>
          <rect x={padLeft} y={yForRsi(70)} width={plotWidth} height={yForRsi(30) - yForRsi(70)} fill="#2B3139" fillOpacity={0.28} />
          {[70, 50, 30].map((level) => (
            <g key={`rsi-${level}`}>
              <line
                x1={padLeft}
                x2={padLeft + plotWidth}
                y1={yForRsi(level)}
                y2={yForRsi(level)}
                stroke={level === 50 ? '#2B3139' : '#334155'}
                strokeDasharray="3 3"
              />
              <text x={padLeft + plotWidth + 8} y={yForRsi(level) + 3.5} fill="#707A8A" fontSize="10" fontFamily="JetBrains Mono, monospace">
                {level}
              </text>
            </g>
          ))}
          {rsiPath && <path d={rsiPath} fill="none" stroke="#E2E8F0" strokeWidth={1.5} />}

          {/* X-Axis */}
          {xTicks.map((idx) => (
            <text
              key={`xt-${idx}`}
              x={xForIndex(idx)}
              y={totalHeight - 6}
              textAnchor="middle"
              fill="#707A8A"
              fontSize="10"
              fontFamily="JetBrains Mono, monospace"
            >
              {candles[idx].timeLabel}
            </text>
          ))}

          {/* Crosshair */}
          {hoverIndex !== null && (
            <line
              x1={xForIndex(hoverIndex)}
              x2={xForIndex(hoverIndex)}
              y1={priceTop}
              y2={rsiTop + rsiHeight}
              stroke="#707A8A"
              strokeDasharray="3 3"
              strokeWidth={1}
            />
          )}
        </svg>
      </div>
    </section>
  );
};
