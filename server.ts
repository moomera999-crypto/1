import express from 'express';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import type { Server as HttpServer } from 'http';
import dotenv from 'dotenv';
import { GoogleGenAI, Type } from '@google/genai';
import { createServer as createViteServer } from 'vite';
import type {
  AxisGrade,
  BehaviorIntelligence,
  BehaviorRegime,
  BehaviorShiftAlert,
  BotAutomationStatus,
  BreakoutState,
  CandleProvider,
  CandleWithIndicators,
  ConfluenceItem,
  CrossMarketScenario,
  DataHealthStatus,
  DataIntegrityReport,
  DashboardPayload,
  DivergenceType,
  ExecutionEligibilityState,
  FairValueGap,
  FourAxisEvaluation,
  HardFilterStatus,
  LiquidityPool,
  LiquiditySupportState,
  LiquiditySweep,
  ManagedTrade,
  MarketIntelligence,
  MarketScenarioId,
  OpportunityState,
  OrderBlock,
  PerformanceStats,
  PositioningState,
  PositionSizing,
  SignalDirection,
  SourceHealth,
  StructureShift,
  TelegramAlert,
  Ticker24h,
  Timeframe,
  TimeframeSnapshot,
  TradePlan,
  TradePlanInvalidationCondition,
  TradePlanMarket,
  TradeMode,
  TradeStatus,
  TrendBias,
  VolatilityRegime,
  ZecIntelligenceRadar,
  ShadowPopulation,
} from './src/types/trading.ts';
import { defaultShadowObserver } from './server/shadowObserver.ts';
import { evaluateShadowQuality } from './server/shadowQualityEvaluator.ts';
import {
  buildAlertsCsv,
  buildTradesCsv,
  buildTradingMetricsCsv,
  formatCsvDateStamp,
} from './server/csvExport.ts';
import {
  handleAdminLogin,
  handleAdminLogout,
  handleAdminSetup,
  handleAdminStatus,
} from './server/adminAuth.ts';
import { handleUsdEgpRate } from './server/fxRates.ts';

dotenv.config();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3000;
const SYMBOL = 'ZECUSDT';
const DEFAULT_ACCOUNT_BALANCE = Number(process.env.ACCOUNT_BALANCE_USDT) || 1000;
const DEFAULT_RISK_PCT = Number(process.env.RISK_PER_TRADE_PCT) || 1.0;
const AUTO_SCAN_INTERVAL_MS = 60_000; // Check live price & closed 15m candles every 60s
const BASE_MIN_SCORE = 88;
const MAX_ADAPTIVE_SCORE = 95;
const FAST_BASE_MIN_SCORE = 70;
const FAST_MAX_ADAPTIVE_SCORE = 82;
const FAST_SCORE_RANGE = { min: 60, max: 85 };
const FAST_RISK_RANGE = { min: 0.25, max: 2.5 };
const JOURNAL_PATH = path.join(__dirname, 'trade_journal.json');

interface TradeModeProfile {
  mode: TradeMode;
  baseMinScore: number;
  maxAdaptiveScore: number;
  adxMin: number;
  adxStrictGt: boolean;
  allowNeutral1hAlign: boolean;
  minRvol: number;
  vwapMaxPct: number;
  btcShockPct: number;
  minRrTp1: number;
  minNetRrTp2: number;
  minChecklistMet: number;
  allowCounter4hWith15mTrigger: boolean;
  radarMinDir: number;
  radarMinSecondary: number;
  radarRequireBothSecondary: boolean;
  maxEntryDistPct: number;
  minSlPct: number;
  maxSlPct: number;
}

function getTradeModeProfile(): TradeModeProfile {
  if (tradeMode === 'FAST') {
    const clampedBase = Math.min(FAST_SCORE_RANGE.max, Math.max(FAST_SCORE_RANGE.min, Math.round(fastMinScore)));
    return {
      mode: 'FAST',
      baseMinScore: clampedBase,
      maxAdaptiveScore: Math.min(95, Math.max(FAST_MAX_ADAPTIVE_SCORE, clampedBase + 10)),
      adxMin: 15,
      adxStrictGt: false,
      allowNeutral1hAlign: true,
      minRvol: 0.75,
      vwapMaxPct: 3.5,
      btcShockPct: 2.0,
      minRrTp1: 1.1,
      minNetRrTp2: 1.6,
      minChecklistMet: 2,
      allowCounter4hWith15mTrigger: true,
      radarMinDir: 55,
      radarMinSecondary: 50,
      radarRequireBothSecondary: false,
      maxEntryDistPct: 3.0,
      minSlPct: 0.4,
      maxSlPct: 5.0,
    };
  }
  return {
    mode: 'STRICT',
    baseMinScore: BASE_MIN_SCORE,
    maxAdaptiveScore: MAX_ADAPTIVE_SCORE,
    adxMin: 22,
    adxStrictGt: true,
    allowNeutral1hAlign: false,
    minRvol: 1.05,
    vwapMaxPct: 2.6,
    btcShockPct: 1.2,
    minRrTp1: 1.35,
    minNetRrTp2: 2.0,
    minChecklistMet: 3,
    allowCounter4hWith15mTrigger: false,
    radarMinDir: 65,
    radarMinSecondary: 60,
    radarRequireBothSecondary: true,
    maxEntryDistPct: 2.2,
    minSlPct: 0.6,
    maxSlPct: 4.5,
  };
}

const CACHE_TTL_MS = 20_000;
const DEFAULT_MAX_CACHE_STALE_MS = 60_000;

interface RawCandle {
  timestamp: number;
  closeTime?: number;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  quoteVolume?: number;
  takerBuyBaseVolume?: number;
  takerBuyQuoteVolume?: number;
  hasTakerFlow?: boolean;
  provider?: CandleProvider;
}

interface BtcContextData {
  ts: number;
  sourceTimestamp: number | null;
  latestClosed15mTs: number | null;
  provider: CandleProvider;
  btcPrice: number;
  btcChange15mPct: number;
  btcTrend15m: TrendBias;
  btcTrend1h: TrendBias;
  btcRsi15m: number;
  ema200WarmupOk: boolean;
}

interface BtcContextResolution {
  context: BtcContextData | null;
  health: SourceHealth;
}

interface GeminiSignalDecision {
  signal: 'LONG' | 'SHORT' | 'WAIT';
  market?: TradePlanMarket;
  score: number;
  entry: number;
  stopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number;
  checklist: ConfluenceItem[];
  reason: string;
  lessonApplied: string;
}

interface FuturesAndFlowHealthMap {
  openInterest: SourceHealth;
  futuresCvd: SourceHealth;
  fundingAndMark: SourceHealth;
  futuresDepth: SourceHealth;
  takerRatio: SourceHealth;
  topLsRatio: SourceHealth;
  globalLsRatio: SourceHealth;
  futuresTicker24h: SourceHealth;
  spotFlowAndWhales: SourceHealth;
  spotTrades: SourceHealth;
  spotDepth: SourceHealth;
  futuresTrades: SourceHealth;
  relativeStrength: SourceHealth;
}

const alertsStore: TelegramAlert[] = [];
const behaviorAlertsStore: BehaviorShiftAlert[] = [];
const planVersionsStore: TradePlan[] = [];
let activeTrade: ManagedTrade | null = null;
const tradesHistory: ManagedTrade[] = [];

// Autonomous background scanner state
let autoDispatchEnabled = true;
let tradeMode: TradeMode = 'FAST';
let fastMinScore = FAST_BASE_MIN_SCORE;
let fastRiskPct = Math.min(FAST_RISK_RANGE.max, Math.max(FAST_RISK_RANGE.min, DEFAULT_RISK_PCT));
let lastScannedCandleTs: number | null = null;
let lastTelegramAlertedCandleTs: number | null = null;
const MAX_POST_GEMINI_STALE_RETRIES_PER_CANDLE = 1;
let postGeminiStaleRetryState: { candleTs: number; retriesUsed: number; exhausted: boolean } | null = null;
let lastScanAt: string | null = null;
let lastTelegramSentAt: string | null = null;
let lastScanNote = 'Monitoring live 15m candle close for 88+ confirmed setup...';
let lastObservedRegime: BehaviorRegime | null = null;
let lastBehaviorAlertSentAtMs = 0;

// Runtime lifecycle & graceful shutdown state
let isShuttingDown = false;
let shutdownPromise: Promise<void> | null = null;
let runtimeAbortController = new AbortController();
let autoScanTimer: ReturnType<typeof setInterval> | null = null;
let activeCyclePromise: Promise<void> | null = null;
let inFlightFlowPromise: Promise<FuturesAndFlowSnapshot> | null = null;
let inFlightBtcPromise: Promise<BtcContextResolution> | null = null;
const activeOperations = new Set<Promise<unknown>>();
let httpServerRef: HttpServer | null = null;
let viteServerRef: { close: () => Promise<void> } | null = null;
let signalHandlersRegistered = false;
let sigintHandlerRef: (() => void) | null = null;
let sigtermHandlerRef: (() => void) | null = null;
let exitTriggered = false;
let shadowFlushAttempted = false;
let lastShadowFlushStatus:
  | 'IDLE'
  | 'FLUSHED'
  | 'NO_PENDING'
  | 'SKIPPED_READ_ONLY'
  | 'FAILED'
  | 'TIMED_OUT' = 'IDLE';
let requestTimeoutOverrideMs: number | null = null;
let cacheStaleThresholdOverrideMs: number | null = null;
let lastDataIntegrityReport: DataIntegrityReport | null = null;
let lastDataIntegrityAtMs: number | null = null;
let geminiEvaluatorOverrideForTest: ((payload: unknown) => Promise<GeminiSignalDecision | null>) | null = null;
const GEMINI_EVALUATION_MODELS = [
  'gemini-helium',
  'gemini-3.5-flash-lite',
  'gemini-4-hydrogen',
] as const;
const DEFAULT_QUOTA_COOLDOWN_MS = 15 * 60 * 1000;
const MAX_QUOTA_COOLDOWN_MS = 24 * 60 * 60 * 1000;
const geminiModelCooldownUntil = new Map<string, number>();

function isQuotaExhaustedError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const status = (err as { status?: number | string } | null)?.status;
  return (
    status === 429 ||
    status === 'RESOURCE_EXHAUSTED' ||
    msg.includes('RESOURCE_EXHAUSTED') ||
    msg.includes('"code":429') ||
    msg.toLowerCase().includes('quota exceeded')
  );
}

function parseRetryDelayMs(err: unknown): number {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  const match = msg.match(/"retryDelay"\s*:\s*"(\d+(?:\.\d+)?)s"/i);
  if (match) {
    const seconds = Number(match[1]);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(MAX_QUOTA_COOLDOWN_MS, Math.max(60_000, Math.round(seconds * 1000)));
    }
  }
  return DEFAULT_QUOTA_COOLDOWN_MS;
}

function resolveRequestTimeoutMs(defaultMs: number): number {
  return requestTimeoutOverrideMs ?? defaultMs;
}

function resolveMaxCacheStaleMs(): number {
  return cacheStaleThresholdOverrideMs ?? DEFAULT_MAX_CACHE_STALE_MS;
}

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isFiniteNum(val: unknown): boolean {
  if (val === null || val === undefined || val === '' || typeof val === 'boolean') return false;
  return Number.isFinite(Number(val));
}

function isFinitePos(val: unknown): boolean {
  return isFiniteNum(val) && Number(val) > 0;
}

function isFiniteNonNeg(val: unknown): boolean {
  return isFiniteNum(val) && Number(val) >= 0;
}

function timeframeToMs(tf: Timeframe): number {
  switch (tf) {
    case '15m':
      return 900_000;
    case '1h':
      return 3_600_000;
    case '4h':
      return 14_400_000;
    case '1d':
      return 86_400_000;
  }
}

const CANDLE_CLOSE_CLOCK_SKEW_BUFFER_MS = 15_000;

function resolveCandleCloseTime(
  c: { timestamp: number; closeTime?: number },
  tf: Timeframe
): number {
  return isFinitePos(c.closeTime) ? Number(c.closeTime) : c.timestamp + timeframeToMs(tf) - 1;
}

function isCandleConfirmedClosed(
  closeTime: number,
  isTrailingBar: boolean,
  now = Date.now()
): boolean {
  const skewGuard = isTrailingBar ? CANDLE_CLOSE_CLOCK_SKEW_BUFFER_MS : 0;
  return closeTime + skewGuard <= now;
}

function extractConfirmedClosedCandles(
  candles: RawCandle[],
  tf: Timeframe,
  now = Date.now()
): RawCandle[] {
  return candles.filter((c, idx) =>
    isCandleConfirmedClosed(resolveCandleCloseTime(c, tf), idx === candles.length - 1, now)
  );
}

function extractConfirmedClosedKlineRows(
  rows: Array<Array<string | number>>,
  tf: Timeframe,
  now = Date.now()
): Array<Array<string | number>> {
  const intervalMs = timeframeToMs(tf);
  return rows.filter((r, idx) => {
    const openTs = Number(r[0]);
    const closeTs = isFinitePos(r[6]) ? Number(r[6]) : openTs + intervalMs - 1;
    return isFinitePos(openTs) && isCandleConfirmedClosed(closeTs, idx === rows.length - 1, now);
  });
}

function makeSourceHealth(params: {
  status: DataHealthStatus;
  observed: boolean;
  sourceTimestamp?: number | null;
  fetchedAt?: number | null;
  cacheAgeMs?: number | null;
  isStale?: boolean;
  validationOk: boolean;
  provider?: string;
  detail?: string;
}): SourceHealth {
  return {
    status: params.status,
    observed: params.observed,
    sourceTimestamp: params.sourceTimestamp ?? null,
    fetchedAt: params.fetchedAt ?? null,
    cacheAgeMs: params.cacheAgeMs ?? null,
    isStale: params.isStale ?? false,
    validationOk: params.validationOk,
    ...(params.provider ? { provider: params.provider } : {}),
    ...(params.detail ? { detail: params.detail } : {}),
  };
}

function createAbortError(message = 'Operation aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function createTimeoutError(timeoutMs: number): Error {
  const err = new Error(`Request timed out after ${timeoutMs}ms`);
  err.name = 'TimeoutError';
  return err;
}

function isTimeoutError(err: unknown): boolean {
  return err instanceof Error && err.name === 'TimeoutError';
}

function isAbortError(err: unknown): boolean {
  if (!(err instanceof Error)) return false;
  if (err.name === 'TimeoutError') return false;
  return err.name === 'AbortError' || err.message.toLowerCase().includes('aborted');
}

function isRuntimeStopping(signal?: AbortSignal): boolean {
  return isShuttingDown || runtimeAbortController.signal.aborted || Boolean(signal?.aborted);
}

function isCancellationAbort(err: unknown, parentSignal?: AbortSignal): boolean {
  if (isTimeoutError(err)) return false;
  return isRuntimeStopping(parentSignal) || isAbortError(err);
}

function createLinkedAbortController(
  parentSignal?: AbortSignal,
  timeoutMs?: number
): {
  controller: AbortController;
  cleanup: () => void;
  getAbortSource: () => 'NONE' | 'RUNTIME' | 'PARENT' | 'TIMEOUT';
} {
  const controller = new AbortController();
  const runtimeSignal = runtimeAbortController.signal;
  let abortSource: 'NONE' | 'RUNTIME' | 'PARENT' | 'TIMEOUT' = 'NONE';

  let timer: ReturnType<typeof setTimeout> | null = null;
  const clearTimer = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const abortFromRuntime = () => {
    clearTimer();
    if (!controller.signal.aborted) {
      abortSource = 'RUNTIME';
      controller.abort(runtimeSignal.reason ?? createAbortError('Runtime shutting down'));
    }
  };
  const abortFromParent = () => {
    clearTimer();
    if (!controller.signal.aborted) {
      abortSource = 'PARENT';
      controller.abort(parentSignal?.reason ?? createAbortError('Parent operation aborted'));
    }
  };

  if (isShuttingDown || runtimeSignal.aborted) {
    abortFromRuntime();
  } else if (parentSignal?.aborted) {
    abortFromParent();
  } else {
    runtimeSignal.addEventListener('abort', abortFromRuntime, { once: true });
    if (parentSignal && parentSignal !== runtimeSignal) {
      parentSignal.addEventListener('abort', abortFromParent, { once: true });
    }
  }

  if (typeof timeoutMs === 'number' && timeoutMs > 0 && !controller.signal.aborted) {
    timer = setTimeout(() => {
      timer = null;
      if (!controller.signal.aborted) {
        abortSource = 'TIMEOUT';
        controller.abort(createTimeoutError(timeoutMs));
      }
    }, timeoutMs);
  }

  const cleanup = () => {
    clearTimer();
    runtimeSignal.removeEventListener('abort', abortFromRuntime);
    if (parentSignal && parentSignal !== runtimeSignal) {
      parentSignal.removeEventListener('abort', abortFromParent);
    }
  };

  return { controller, cleanup, getAbortSource: () => abortSource };
}

function trackOperation<T>(promise: Promise<T>): Promise<T> {
  activeOperations.add(promise);
  const cleanup = () => {
    activeOperations.delete(promise);
  };
  promise.then(cleanup, cleanup);
  return promise;
}

function isLegacySeededTrade(t: ManagedTrade): boolean {
  const firstNote = t.notes?.[0] ?? '';
  return firstNote.startsWith('Opened @ ') && !t.lessonApplied && t.adaptiveMinScore === undefined;
}

function isLegacySeededAlert(a: TelegramAlert): boolean {
  return a.source === 'bot_scan' && !a.lessonApplied && a.adaptiveMinScore === undefined;
}

function saveJournal(): void {
  if (process.env.ZECPULSE_DISABLE_JOURNAL_WRITE === '1') return;
  try {
    const payload = {
      open_trades: activeTrade ? [activeTrade] : [],
      closed_trades: tradesHistory.slice(0, 100),
      alerts: alertsStore.slice(0, 50),
      plan_versions: planVersionsStore.slice(0, 25),
      trade_mode: tradeMode,
      fast_min_score: fastMinScore,
      fast_risk_pct: fastRiskPct,
      updated_at: new Date().toISOString(),
    };
    fs.writeFileSync(JOURNAL_PATH, JSON.stringify(payload, null, 2), 'utf-8');
  } catch (err) {
    console.warn('Unable to persist trade_journal.json:', err);
  }
}

function loadJournal(): void {
  try {
    if (!fs.existsSync(JOURNAL_PATH)) return;
    const raw = fs.readFileSync(JOURNAL_PATH, 'utf-8');
    const parsed = JSON.parse(raw) as {
      open_trades?: ManagedTrade[];
      closed_trades?: ManagedTrade[];
      alerts?: TelegramAlert[];
      plan_versions?: TradePlan[];
      trade_mode?: TradeMode;
      fast_min_score?: number;
      fast_risk_pct?: number;
    };
    if (parsed.trade_mode === 'FAST' || parsed.trade_mode === 'STRICT') {
      tradeMode = parsed.trade_mode;
    }
    if (typeof parsed.fast_min_score === 'number' && Number.isFinite(parsed.fast_min_score)) {
      fastMinScore = Math.min(FAST_SCORE_RANGE.max, Math.max(FAST_SCORE_RANGE.min, Math.round(parsed.fast_min_score)));
    }
    if (typeof parsed.fast_risk_pct === 'number' && Number.isFinite(parsed.fast_risk_pct)) {
      fastRiskPct = Number(Math.min(FAST_RISK_RANGE.max, Math.max(FAST_RISK_RANGE.min, parsed.fast_risk_pct)).toFixed(2));
    }
    let purgedLegacy = false;

    if (Array.isArray(parsed.open_trades) && parsed.open_trades.length > 0) {
      const candidate = parsed.open_trades[0];
      if (isLegacySeededTrade(candidate)) {
        purgedLegacy = true;
      } else {
        activeTrade = candidate;
      }
    }
    if (Array.isArray(parsed.closed_trades) && parsed.closed_trades.length > 0) {
      const cleanClosed = parsed.closed_trades.filter((t) => !isLegacySeededTrade(t));
      if (cleanClosed.length !== parsed.closed_trades.length) purgedLegacy = true;
      tradesHistory.splice(0, tradesHistory.length, ...cleanClosed.slice(0, 100));
    }
    if (Array.isArray(parsed.alerts) && parsed.alerts.length > 0) {
      const cleanAlerts = parsed.alerts.filter((a) => !isLegacySeededAlert(a));
      if (cleanAlerts.length !== parsed.alerts.length) purgedLegacy = true;
      alertsStore.splice(0, alertsStore.length, ...cleanAlerts.slice(0, 50));
      const latestForwarded = cleanAlerts.find((a) => a.telegramForwarded);
      if (latestForwarded) {
        lastTelegramAlertedCandleTs = latestForwarded.candleTimestamp;
      }
    }
    if (Array.isArray(parsed.plan_versions) && parsed.plan_versions.length > 0) {
      planVersionsStore.splice(0, planVersionsStore.length, ...parsed.plan_versions.slice(0, 25));
    }

    if (purgedLegacy) {
      saveJournal();
    }
  } catch (err) {
    console.warn('Unable to read trade_journal.json:', err);
  }
}

loadJournal();
defaultShadowObserver.loadFromDisk();

function getGeminiClient(): GoogleGenAI | null {
  const key = process.env.GEMINI_API_KEY;
  if (!key || key === 'MY_GEMINI_API_KEY') return null;
  return new GoogleGenAI({
    apiKey: key,
    httpOptions: {
      headers: { 'User-Agent': 'aistudio-build' },
    },
  });
}

async function sendTelegramMessage(htmlText: string, parentSignal?: AbortSignal): Promise<boolean> {
  const botToken = process.env.TELEGRAM_BOT_TOKEN;
  const chatId = process.env.TELEGRAM_CHAT_ID;
  if (!botToken || !chatId || !autoDispatchEnabled || isRuntimeStopping(parentSignal)) {
    return false;
  }

  const { controller, cleanup } = createLinkedAbortController(parentSignal, 8000);
  try {
    const res = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text: htmlText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      }),
    });
    if (isRuntimeStopping(parentSignal)) {
      return false;
    }
    if (res.ok) {
      lastTelegramSentAt = new Date().toISOString();
      return true;
    }
    const errText = await res.text();
    console.error('Telegram API returned error:', res.status, errText);
    return false;
  } catch (err) {
    if (!isRuntimeStopping(parentSignal) && !isAbortError(err)) {
      console.error('Telegram send failed:', err);
    }
    return false;
  } finally {
    cleanup();
  }
}

function getBotStatus(): BotAutomationStatus {
  const perf = computePerformanceStats();
  return {
    autoDispatchEnabled,
    tradeMode,
    fastMinScore,
    fastRiskPct,
    telegramConfigured: Boolean(process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID),
    geminiConfigured: Boolean(process.env.GEMINI_API_KEY && process.env.GEMINI_API_KEY !== 'MY_GEMINI_API_KEY'),
    adaptiveMinScore: perf.adaptiveMinScore,
    lastScanAt,
    lastTelegramSentAt,
    lastScanNote,
  };
}

// ---------------------------------------------------------------------------
// Position Sizing Helper
// ---------------------------------------------------------------------------
function calculatePositionSizing(
  entry: number,
  stopLoss: number,
  accountBalanceUsdt = DEFAULT_ACCOUNT_BALANCE,
  riskPerTradePct = DEFAULT_RISK_PCT
): PositionSizing {
  const riskUsd = Number(((accountBalanceUsdt * riskPerTradePct) / 100).toFixed(2));
  const stopDist = Math.abs(entry - stopLoss);
  const positionSizeZec = stopDist > 0 ? Number((riskUsd / stopDist).toFixed(4)) : 0;
  const positionValueUsdt = Number((positionSizeZec * entry).toFixed(2));
  return {
    accountBalanceUsdt,
    riskPerTradePct,
    riskUsd,
    positionSizeZec,
    positionValueUsdt,
  };
}

// ---------------------------------------------------------------------------
// Technical Indicator Calculations (EMA, SMA, RSI, MACD, ATR, ADX)
// ---------------------------------------------------------------------------
function computeEMA(values: number[], period: number): (number | null)[] {
  if (values.length === 0) return [];
  const k = 2 / (period + 1);
  const result: (number | null)[] = new Array(values.length).fill(null);

  if (values.length >= period) {
    let sum = 0;
    for (let i = 0; i < period; i++) sum += values[i];
    let ema = sum / period;
    result[period - 1] = ema;
    for (let i = period; i < values.length; i++) {
      ema = values[i] * k + ema * (1 - k);
      result[i] = ema;
    }
  }
  return result;
}

function computeSMA(values: number[], period: number): (number | null)[] {
  const result: (number | null)[] = new Array(values.length).fill(null);
  let runningSum = 0;
  for (let i = 0; i < values.length; i++) {
    runningSum += values[i];
    if (i >= period) runningSum -= values[i - period];
    if (i >= period - 1) result[i] = runningSum / period;
  }
  return result;
}

function computeRSI(closes: number[], period = 14): (number | null)[] {
  const result: (number | null)[] = new Array(closes.length).fill(null);
  if (closes.length <= period) return result;

  let gainSum = 0;
  let lossSum = 0;
  for (let i = 1; i <= period; i++) {
    const diff = closes[i] - closes[i - 1];
    if (diff >= 0) gainSum += diff;
    else lossSum += Math.abs(diff);
  }

  let avgGain = gainSum / period;
  let avgLoss = lossSum / period;
  result[period] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);

  for (let i = period + 1; i < closes.length; i++) {
    const diff = closes[i] - closes[i - 1];
    const gain = diff > 0 ? diff : 0;
    const loss = diff < 0 ? Math.abs(diff) : 0;
    avgGain = (avgGain * (period - 1) + gain) / period;
    avgLoss = (avgLoss * (period - 1) + loss) / period;
    result[i] = avgLoss === 0 ? 100 : 100 - 100 / (1 + avgGain / avgLoss);
  }
  return result;
}

function computeMACD(
  closes: number[],
  fast = 12,
  slow = 26,
  signalPeriod = 9
): {
  macd: (number | null)[];
  signal: (number | null)[];
  hist: (number | null)[];
} {
  const emaFast = computeEMA(closes, fast);
  const emaSlow = computeEMA(closes, slow);

  const macdLine: (number | null)[] = closes.map((_, i) => {
    const f = emaFast[i];
    const s = emaSlow[i];
    return f !== null && s !== null ? f - s : null;
  });

  const validMacdValues = macdLine.map((v) => v ?? 0);
  const signalEma = computeEMA(validMacdValues, signalPeriod);

  const hist: (number | null)[] = closes.map((_, i) => {
    const m = macdLine[i];
    const sig = signalEma[i];
    return m !== null && sig !== null ? m - sig : null;
  });

  return { macd: macdLine, signal: signalEma, hist };
}

function computeATR(candles: RawCandle[], period = 14): (number | null)[] {
  const result: (number | null)[] = new Array(candles.length).fill(null);
  if (candles.length <= period) return result;

  const tr: number[] = candles.map((c, i) => {
    if (i === 0) return c.high - c.low;
    const prevClose = candles[i - 1].close;
    return Math.max(
      c.high - c.low,
      Math.abs(c.high - prevClose),
      Math.abs(c.low - prevClose)
    );
  });

  let sum = 0;
  for (let i = 1; i <= period; i++) sum += tr[i];
  let atr = sum / period;
  result[period] = atr;

  for (let i = period + 1; i < candles.length; i++) {
    atr = (atr * (period - 1) + tr[i]) / period;
    result[i] = atr;
  }
  return result;
}

function computeADX(
  candles: RawCandle[],
  period = 14
): {
  adx: (number | null)[];
  plusDi: (number | null)[];
  minusDi: (number | null)[];
} {
  const n = candles.length;
  const adx: (number | null)[] = new Array(n).fill(null);
  const plusDi: (number | null)[] = new Array(n).fill(null);
  const minusDi: (number | null)[] = new Array(n).fill(null);
  if (n <= period * 2) return { adx, plusDi, minusDi };

  const tr: number[] = new Array(n).fill(0);
  const plusDm: number[] = new Array(n).fill(0);
  const minusDm: number[] = new Array(n).fill(0);

  for (let i = 1; i < n; i++) {
    const upMove = candles[i].high - candles[i - 1].high;
    const downMove = candles[i - 1].low - candles[i].low;
    plusDm[i] = upMove > downMove && upMove > 0 ? upMove : 0;
    minusDm[i] = downMove > upMove && downMove > 0 ? downMove : 0;
    const prevClose = candles[i - 1].close;
    tr[i] = Math.max(
      candles[i].high - candles[i].low,
      Math.abs(candles[i].high - prevClose),
      Math.abs(candles[i].low - prevClose)
    );
  }

  let trSmooth = 0;
  let plusSmooth = 0;
  let minusSmooth = 0;
  for (let i = 1; i <= period; i++) {
    trSmooth += tr[i];
    plusSmooth += plusDm[i];
    minusSmooth += minusDm[i];
  }

  const dxValues: number[] = new Array(n).fill(0);
  for (let i = period; i < n; i++) {
    if (i > period) {
      trSmooth = trSmooth - trSmooth / period + tr[i];
      plusSmooth = plusSmooth - plusSmooth / period + plusDm[i];
      minusSmooth = minusSmooth - minusSmooth / period + minusDm[i];
    }
    const pDi = trSmooth > 0 ? (100 * plusSmooth) / trSmooth : 0;
    const mDi = trSmooth > 0 ? (100 * minusSmooth) / trSmooth : 0;
    plusDi[i] = pDi;
    minusDi[i] = mDi;
    dxValues[i] = pDi + mDi > 0 ? (100 * Math.abs(pDi - mDi)) / (pDi + mDi) : 0;
  }

  let dxSum = 0;
  for (let i = period; i < period * 2; i++) dxSum += dxValues[i];
  let adxVal = dxSum / period;
  adx[period * 2 - 1] = adxVal;

  for (let i = period * 2; i < n; i++) {
    adxVal = (adxVal * (period - 1) + dxValues[i]) / period;
    adx[i] = adxVal;
  }

  return { adx, plusDi, minusDi };
}

function formatUtcShort(ts: number, tf: Timeframe): string {
  const d = new Date(ts);
  if (tf === '1d') {
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    return `${mm}/${dd}`;
  }
  if (tf === '4h') {
    const mm = String(d.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(d.getUTCDate()).padStart(2, '0');
    const hh = String(d.getUTCHours()).padStart(2, '0');
    return `${mm}/${dd} ${hh}:00`;
  }
  const hh = String(d.getUTCHours()).padStart(2, '0');
  const min = String(d.getUTCMinutes()).padStart(2, '0');
  return `${hh}:${min}`;
}

// ---------------------------------------------------------------------------
// Advanced SMC Detectors
// ---------------------------------------------------------------------------
function detectRSIDivergence(closedCandles: CandleWithIndicators[]): {
  divergence: DivergenceType;
  detail: string;
} {
  const recent = closedCandles.slice(-30);
  if (recent.length < 18) {
    return { divergence: 'NONE', detail: 'No active RSI divergence in last 30 bars' };
  }

  const splitIdx = Math.floor(recent.length * 0.55);
  const firstHalf = recent.slice(0, splitIdx);
  const secondHalf = recent.slice(splitIdx);

  const low1 = firstHalf.reduce((best, c) => (c.low < best.low ? c : best), firstHalf[0]);
  const low2 = secondHalf.reduce((best, c) => (c.low < best.low ? c : best), secondHalf[0]);

  if (
    low1.rsi14 !== null &&
    low2.rsi14 !== null &&
    low2.low < low1.low &&
    low2.rsi14 > low1.rsi14 + 2 &&
    low2.rsi14 <= 46
  ) {
    return {
      divergence: 'BULLISH',
      detail: `Bullish RSI divergence: Lower price low ($${low2.low.toFixed(2)} vs $${low1.low.toFixed(2)}) with higher RSI (${low2.rsi14.toFixed(1)} vs ${low1.rsi14.toFixed(1)})`,
    };
  }

  const high1 = firstHalf.reduce((best, c) => (c.high > best.high ? c : best), firstHalf[0]);
  const high2 = secondHalf.reduce((best, c) => (c.high > best.high ? c : best), secondHalf[0]);

  if (
    high1.rsi14 !== null &&
    high2.rsi14 !== null &&
    high2.high > high1.high &&
    high2.rsi14 < high1.rsi14 - 2 &&
    high2.rsi14 >= 54
  ) {
    return {
      divergence: 'BEARISH',
      detail: `Bearish RSI divergence: Higher price high ($${high2.high.toFixed(2)} vs $${high1.high.toFixed(2)}) with lower RSI (${high2.rsi14.toFixed(1)} vs ${high1.rsi14.toFixed(1)})`,
    };
  }

  return { divergence: 'NONE', detail: 'No active RSI divergence in last 30 bars' };
}

function detectFVGs(closedCandles: CandleWithIndicators[]): FairValueGap[] {
  const recent = closedCandles.slice(-30);
  const fvgs: FairValueGap[] = [];
  if (recent.length < 4) return fvgs;

  for (let i = 2; i < recent.length; i++) {
    const c0 = recent[i - 2];
    const c1 = recent[i - 1];
    const c2 = recent[i];

    if (c2.low > c0.high) {
      const gapLow = Number(c0.high.toFixed(4));
      const gapHigh = Number(c2.low.toFixed(4));
      if ((gapHigh - gapLow) / c1.close >= 0.0012) {
        const subsequent = recent.slice(i + 1);
        const mitigated = subsequent.some((s) => s.low <= gapLow);
        fvgs.push({
          type: 'BULLISH',
          low: gapLow,
          high: gapHigh,
          timestamp: c1.timestamp,
          timeLabel: c1.timeLabel,
          mitigated,
        });
      }
    }

    if (c2.high < c0.low) {
      const gapLow = Number(c2.high.toFixed(4));
      const gapHigh = Number(c0.low.toFixed(4));
      if ((gapHigh - gapLow) / c1.close >= 0.0012) {
        const subsequent = recent.slice(i + 1);
        const mitigated = subsequent.some((s) => s.high >= gapHigh);
        fvgs.push({
          type: 'BEARISH',
          low: gapLow,
          high: gapHigh,
          timestamp: c1.timestamp,
          timeLabel: c1.timeLabel,
          mitigated,
        });
      }
    }
  }

  return fvgs.filter((g) => !g.mitigated).slice(-4).reverse();
}

function detectOrderBlocks(closedCandles: CandleWithIndicators[]): OrderBlock[] {
  const recent = closedCandles.slice(-50);
  const blocks: OrderBlock[] = [];
  if (recent.length < 6) return blocks;

  let latestBull: OrderBlock | null = null;
  let latestBear: OrderBlock | null = null;

  for (let i = 2; i < recent.length - 1; i++) {
    const obCandle = recent[i];
    const impulse = recent[i + 1];
    const atr = impulse.atr14 ?? Math.abs(impulse.high - impulse.low);
    const impulseBody = Math.abs(impulse.close - impulse.open);
    const prevHigh = Math.max(recent[i - 1].high, obCandle.high);
    const prevLow = Math.min(recent[i - 1].low, obCandle.low);

    if (
      obCandle.close < obCandle.open &&
      impulse.close > impulse.open &&
      impulse.close > prevHigh &&
      (impulseBody >= 1.1 * atr || impulse.volumeRatio >= 1.2)
    ) {
      const subsequent = recent.slice(i + 2);
      const mitigated = subsequent.some((s) => s.close < obCandle.low);
      if (!mitigated) {
        latestBull = {
          type: 'BULLISH',
          low: Number(obCandle.low.toFixed(4)),
          high: Number(obCandle.high.toFixed(4)),
          timestamp: obCandle.timestamp,
          timeLabel: obCandle.timeLabel,
          mitigated: false,
        };
      }
    }

    if (
      obCandle.close > obCandle.open &&
      impulse.close < impulse.open &&
      impulse.close < prevLow &&
      (impulseBody >= 1.1 * atr || impulse.volumeRatio >= 1.2)
    ) {
      const subsequent = recent.slice(i + 2);
      const mitigated = subsequent.some((s) => s.close > obCandle.high);
      if (!mitigated) {
        latestBear = {
          type: 'BEARISH',
          low: Number(obCandle.low.toFixed(4)),
          high: Number(obCandle.high.toFixed(4)),
          timestamp: obCandle.timestamp,
          timeLabel: obCandle.timeLabel,
          mitigated: false,
        };
      }
    }
  }

  if (latestBull) blocks.push(latestBull);
  if (latestBear) blocks.push(latestBear);
  return blocks;
}

function detectLiquidityPools(closedCandles: CandleWithIndicators[]): LiquidityPool[] {
  const recent = closedCandles.slice(-50);
  if (recent.length < 12) return [];

  const tolerance = 0.0028;
  const pivotHighs: { idx: number; price: number }[] = [];
  const pivotLows: { idx: number; price: number }[] = [];

  for (let i = 2; i < recent.length - 2; i++) {
    const h = recent[i].high;
    if (
      h >= recent[i - 1].high &&
      h >= recent[i - 2].high &&
      h >= recent[i + 1].high &&
      h >= recent[i + 2].high
    ) {
      pivotHighs.push({ idx: i, price: h });
    }
    const l = recent[i].low;
    if (
      l <= recent[i - 1].low &&
      l <= recent[i - 2].low &&
      l <= recent[i + 1].low &&
      l <= recent[i + 2].low
    ) {
      pivotLows.push({ idx: i, price: l });
    }
  }

  const pools: LiquidityPool[] = [];
  const usedHighs = new Set<number>();
  for (let i = 0; i < pivotHighs.length; i++) {
    if (usedHighs.has(i)) continue;
    const matches = [pivotHighs[i]];
    for (let j = i + 1; j < pivotHighs.length; j++) {
      if (
        pivotHighs[j].idx - pivotHighs[i].idx >= 3 &&
        Math.abs(pivotHighs[j].price - pivotHighs[i].price) / pivotHighs[i].price <= tolerance
      ) {
        matches.push(pivotHighs[j]);
        usedHighs.add(j);
      }
    }
    if (matches.length >= 2) {
      const avg = matches.reduce((s, m) => s + m.price, 0) / matches.length;
      pools.push({ type: 'EQH', price: Number(avg.toFixed(4)), touches: matches.length });
    }
  }

  const usedLows = new Set<number>();
  for (let i = 0; i < pivotLows.length; i++) {
    if (usedLows.has(i)) continue;
    const matches = [pivotLows[i]];
    for (let j = i + 1; j < pivotLows.length; j++) {
      if (
        pivotLows[j].idx - pivotLows[i].idx >= 3 &&
        Math.abs(pivotLows[j].price - pivotLows[i].price) / pivotLows[i].price <= tolerance
      ) {
        matches.push(pivotLows[j]);
        usedLows.add(j);
      }
    }
    if (matches.length >= 2) {
      const avg = matches.reduce((s, m) => s + m.price, 0) / matches.length;
      pools.push({ type: 'EQL', price: Number(avg.toFixed(4)), touches: matches.length });
    }
  }

  return pools.slice(-4);
}

function classifySweepDirectionOnCandle(
  c: CandleWithIndicators,
  priorLow: number,
  priorHigh: number
): 'BULLISH_SWEEP' | 'BEARISH_SWEEP' | 'NONE' {
  const sweptLow = c.low < priorLow && c.close > priorLow;
  const sweptHigh = c.high > priorHigh && c.close < priorHigh;
  if (!sweptLow && !sweptHigh) return 'NONE';

  const range = Math.max(1e-9, c.high - c.low);
  const closePos = (c.close - c.low) / range;
  const upperWick = c.high - Math.max(c.open, c.close);
  const lowerWick = Math.min(c.open, c.close) - c.low;
  const rejection = detectCandleRejection(c);

  const bullishReclaimConfirmed =
    c.close > c.open || closePos >= 0.5 || rejection === 'BULLISH_ABSORPTION';
  const bearishRejectConfirmed =
    c.close < c.open || closePos <= 0.5 || rejection === 'BEARISH_REJECTION';

  if (sweptLow && sweptHigh) {
    let bullScore = 0;
    let bearScore = 0;
    if (rejection === 'BULLISH_ABSORPTION') bullScore += 2;
    else if (rejection === 'BEARISH_REJECTION') bearScore += 2;
    if (c.close > c.open) bullScore += 1;
    else if (c.close < c.open) bearScore += 1;
    if (lowerWick > upperWick) bullScore += 1;
    else if (upperWick > lowerWick) bearScore += 1;
    if (closePos >= 0.55) bullScore += 1;
    else if (closePos <= 0.45) bearScore += 1;

    if (bullScore > bearScore && bullishReclaimConfirmed) return 'BULLISH_SWEEP';
    if (bearScore > bullScore && bearishRejectConfirmed) return 'BEARISH_SWEEP';
    return 'NONE';
  }

  if (sweptLow) {
    return bullishReclaimConfirmed && rejection !== 'BEARISH_REJECTION' ? 'BULLISH_SWEEP' : 'NONE';
  }
  return bearishRejectConfirmed && rejection !== 'BULLISH_ABSORPTION' ? 'BEARISH_SWEEP' : 'NONE';
}

function detectLiquiditySweep(closedCandles: CandleWithIndicators[]): LiquiditySweep {
  if (!Array.isArray(closedCandles) || closedCandles.length < 25) {
    return { type: 'NONE', sweptLevel: null, detail: 'No liquidity sweep detected' };
  }

  const lookback = closedCandles.slice(-33, -3);
  const recent3 = closedCandles.slice(-3);
  const priorHigh = Math.max(...lookback.map((c) => c.high));
  const priorLow = Math.min(...lookback.map((c) => c.low));
  if (!Number.isFinite(priorHigh) || !Number.isFinite(priorLow) || priorHigh <= 0 || priorLow <= 0) {
    return { type: 'NONE', sweptLevel: null, detail: 'No liquidity sweep detected' };
  }

  const latestClosed = recent3[recent3.length - 1];
  const latestRejection = detectCandleRejection(latestClosed);

  for (let i = recent3.length - 1; i >= 0; i--) {
    const c = recent3[i];
    const dir = classifySweepDirectionOnCandle(c, priorLow, priorHigh);
    if (dir === 'NONE') continue;

    const subsequent = recent3.slice(i + 1);
    if (dir === 'BULLISH_SWEEP') {
      const lostReclaim =
        subsequent.some((s) => s.close <= priorLow) ||
        latestClosed.close <= priorLow ||
        (subsequent.length > 0 && latestRejection === 'BEARISH_REJECTION');
      if (lostReclaim) {
        return {
          type: 'SWEEP_REJECTION',
          sweptLevel: Number(priorLow.toFixed(4)),
          detail: `Bullish sweep reclaim failed at $${priorLow.toFixed(2)} (subsequent closed candle lost level at $${latestClosed.close.toFixed(2)})`,
        };
      }
      return {
        type: 'BULLISH_SWEEP',
        sweptLevel: Number(priorLow.toFixed(4)),
        detail: `Sell-side liquidity swept below $${priorLow.toFixed(2)} and reclaimed (wick $${c.low.toFixed(2)}, close $${c.close.toFixed(2)})`,
      };
    }

    const lostRejection =
      subsequent.some((s) => s.close >= priorHigh) ||
      latestClosed.close >= priorHigh ||
      (subsequent.length > 0 && latestRejection === 'BULLISH_ABSORPTION');
    if (lostRejection) {
      return {
        type: 'SWEEP_REJECTION',
        sweptLevel: Number(priorHigh.toFixed(4)),
        detail: `Bearish sweep rejection failed at $${priorHigh.toFixed(2)} (subsequent closed candle reclaimed above $${latestClosed.close.toFixed(2)})`,
      };
    }
    return {
      type: 'BEARISH_SWEEP',
      sweptLevel: Number(priorHigh.toFixed(4)),
      detail: `Buy-side liquidity swept above $${priorHigh.toFixed(2)} and rejected (wick $${c.high.toFixed(2)}, close $${c.close.toFixed(2)})`,
    };
  }

  return { type: 'NONE', sweptLevel: null, detail: 'No recent liquidity sweep in last 3 bars' };
}

function detectStructureShift(
  closedCandles: CandleWithIndicators[],
  trendBias: TrendBias
): StructureShift {
  if (closedCandles.length < 22) return 'CONSOLIDATION';
  const prevWindow = closedCandles.slice(-22, -2);
  const last = closedCandles[closedCandles.length - 1];
  const prevHigh = Math.max(...prevWindow.map((c) => c.high));
  const prevLow = Math.min(...prevWindow.map((c) => c.low));

  if (last.close > prevHigh) {
    return trendBias === 'BEARISH' ? 'CHOCH_BULLISH' : 'BOS_BULLISH';
  }
  if (last.close < prevLow) {
    return trendBias === 'BULLISH' ? 'CHOCH_BEARISH' : 'BOS_BEARISH';
  }
  return 'CONSOLIDATION';
}

function detectCandleRejection(
  c: CandleWithIndicators
): 'BULLISH_ABSORPTION' | 'BEARISH_REJECTION' | 'NEUTRAL' {
  const range = Math.max(1e-6, c.high - c.low);
  const body = Math.max(1e-6, Math.abs(c.close - c.open));
  const upperWick = c.high - Math.max(c.open, c.close);
  const lowerWick = Math.min(c.open, c.close) - c.low;
  const closePos = (c.close - c.low) / range;

  if (lowerWick >= body * 1.8 && closePos >= 0.62) return 'BULLISH_ABSORPTION';
  if (upperWick >= body * 1.8 && closePos <= 0.38) return 'BEARISH_REJECTION';
  return 'NEUTRAL';
}

function computeSessionVWAP(closedCandles: CandleWithIndicators[]): number {
  const slice = closedCandles.slice(-48);
  let pvSum = 0;
  let volSum = 0;
  for (const c of slice) {
    const typical = (c.high + c.low + c.close) / 3;
    const vol = Math.max(0, c.volume);
    pvSum += typical * vol;
    volSum += vol;
  }
  if (volSum <= 0) return slice[slice.length - 1]?.close ?? 0;
  return Number((pvSum / volSum).toFixed(4));
}

function computeBollingerWidth(closedCandles: CandleWithIndicators[]): {
  bbWidthPct: number;
  isSqueeze: boolean;
} {
  if (closedCandles.length < 25) return { bbWidthPct: 3.0, isSqueeze: false };
  const widths: number[] = [];
  for (let idx = 19; idx < closedCandles.length; idx++) {
    const win = closedCandles.slice(idx - 19, idx + 1).map((c) => c.close);
    const mean = win.reduce((s, v) => s + v, 0) / 20;
    const variance = win.reduce((s, v) => s + (v - mean) ** 2, 0) / 20;
    const std = Math.sqrt(variance);
    const widthPct = mean > 0 ? ((4 * std) / mean) * 100 : 3.0;
    widths.push(widthPct);
  }
  const currentWidth = widths[widths.length - 1] ?? 3.0;
  const sorted = [...widths.slice(-30)].sort((a, b) => a - b);
  const percentile25 = sorted[Math.floor(sorted.length * 0.25)] ?? currentWidth;
  return {
    bbWidthPct: Number(currentWidth.toFixed(2)),
    isSqueeze: currentWidth <= Math.max(2.1, percentile25),
  };
}

function enrichCandles(
  raw: RawCandle[],
  timeframe: Timeframe,
  returnCount = 100,
  now = Date.now()
): TimeframeSnapshot {
  if (raw.length < 3) {
    throw new Error(`Insufficient candle history (${raw.length}) for ${timeframe}`);
  }
  const intervalMs = timeframeToMs(timeframe);
  const closes = raw.map((c) => c.close);
  const volumes = raw.map((c) => c.volume);

  const rsi14 = computeRSI(closes, 14);
  const ema20 = computeEMA(closes, 20);
  const ema50 = computeEMA(closes, 50);
  const ema200 = computeEMA(closes, 200);
  const macdObj = computeMACD(closes, 12, 26, 9);
  const atr14 = computeATR(raw, 14);
  const adxObj = computeADX(raw, 14);
  const volSma20 = computeSMA(volumes, 20);

  const enrichedAll: CandleWithIndicators[] = raw.map((c, i) => {
    const avgVol = volSma20[i];
    const volumeRatio = avgVol && avgVol > 0 ? c.volume / avgVol : 1;
    return {
      timestamp: c.timestamp,
      closeTime: resolveCandleCloseTime(c, timeframe),
      ...(c.provider ? { provider: c.provider } : {}),
      timeLabel: formatUtcShort(c.timestamp, timeframe),
      isoTime: new Date(c.timestamp).toISOString(),
      open: c.open,
      high: c.high,
      low: c.low,
      close: c.close,
      volume: c.volume,
      rsi14: rsi14[i] !== null ? Number(rsi14[i]!.toFixed(2)) : null,
      ema20: ema20[i] !== null ? Number(ema20[i]!.toFixed(4)) : null,
      ema50: ema50[i] !== null ? Number(ema50[i]!.toFixed(4)) : null,
      ema200: ema200[i] !== null ? Number(ema200[i]!.toFixed(4)) : null,
      macd: macdObj.macd[i] !== null ? Number(macdObj.macd[i]!.toFixed(4)) : null,
      macdSignal: macdObj.signal[i] !== null ? Number(macdObj.signal[i]!.toFixed(4)) : null,
      macdHist: macdObj.hist[i] !== null ? Number(macdObj.hist[i]!.toFixed(4)) : null,
      atr14: atr14[i] !== null ? Number(atr14[i]!.toFixed(4)) : null,
      adx14: adxObj.adx[i] !== null ? Number(adxObj.adx[i]!.toFixed(2)) : null,
      plusDi14: adxObj.plusDi[i] !== null ? Number(adxObj.plusDi[i]!.toFixed(2)) : null,
      minusDi14: adxObj.minusDi[i] !== null ? Number(adxObj.minusDi[i]!.toFixed(2)) : null,
      volSma20: avgVol !== null ? Number(avgVol.toFixed(2)) : null,
      volumeRatio: Number(volumeRatio.toFixed(2)),
    };
  });

  const sliced = enrichedAll.slice(-returnCount);
  const slicedStart = Math.max(0, enrichedAll.length - sliced.length);
  const closed = sliced.filter((_, idx) => {
    const rawCand = raw[slicedStart + idx];
    const closeTs = isFinitePos(rawCand.closeTime)
      ? Number(rawCand.closeTime)
      : rawCand.timestamp + intervalMs - 1;
    return isCandleConfirmedClosed(closeTs, idx === sliced.length - 1, now);
  });
  if (closed.length < 2) {
    throw new Error(`Insufficient confirmed closed candle history (${closed.length}) for ${timeframe}`);
  }
  const latestClosed = closed[closed.length - 1];
  const previousClosed = closed[closed.length - 2];
  const last50 = closed.slice(-50);
  const last30 = closed.slice(-30);

  const support50 = Number(Math.min(...last50.map((c) => c.low)).toFixed(4));
  const resistance50 = Number(Math.max(...last50.map((c) => c.high)).toFixed(4));
  const swingHigh30 = Number(Math.max(...last30.map((c) => c.high)).toFixed(4));
  const swingLow30 = Number(Math.min(...last30.map((c) => c.low)).toFixed(4));

  const { divergence, detail: divergenceDetail } = detectRSIDivergence(closed);
  const fvgs = detectFVGs(closed);
  const orderBlocks = detectOrderBlocks(closed);
  const liquidityPools = detectLiquidityPools(closed);
  const liquiditySweep = detectLiquiditySweep(closed);

  let trendBias: TrendBias = 'NEUTRAL';
  if (
    latestClosed.ema20 !== null &&
    latestClosed.ema50 !== null &&
    latestClosed.ema200 !== null
  ) {
    if (
      latestClosed.ema20 > latestClosed.ema50 &&
      latestClosed.close > latestClosed.ema200
    ) {
      trendBias = 'BULLISH';
    } else if (
      latestClosed.ema20 < latestClosed.ema50 &&
      latestClosed.close < latestClosed.ema200
    ) {
      trendBias = 'BEARISH';
    }
  }

  const vwap = computeSessionVWAP(closed);
  const vwapDistancePct = vwap > 0 ? Number((((latestClosed.close - vwap) / vwap) * 100).toFixed(2)) : 0;
  const { bbWidthPct, isSqueeze } = computeBollingerWidth(closed);
  const atrPct =
    latestClosed.atr14 && latestClosed.close > 0
      ? Number(((latestClosed.atr14 / latestClosed.close) * 100).toFixed(2))
      : 1.0;

  let volatilityRegime: VolatilityRegime = 'NORMAL';
  if (atrPct >= 2.1) volatilityRegime = 'EXTREME';
  else if (isSqueeze || atrPct <= 0.55) volatilityRegime = 'COMPRESSION';
  else if (atrPct >= 1.25) volatilityRegime = 'EXPANSION';

  const structureShift = detectStructureShift(closed, trendBias);
  const rejectionBias = detectCandleRejection(latestClosed);

  return {
    timeframe,
    candles: sliced,
    latestClosed,
    previousClosed,
    support50,
    resistance50,
    swingHigh30,
    swingLow30,
    divergence,
    divergenceDetail,
    fvgs,
    orderBlocks,
    liquidityPools,
    liquiditySweep,
    structureShift,
    vwap,
    vwapDistancePct,
    bbWidthPct,
    isSqueeze,
    atrPct,
    volatilityRegime,
    rejectionBias,
    trendBias,
  };
}

// ---------------------------------------------------------------------------
// Institutional Hard Filters
// ---------------------------------------------------------------------------
function evaluateHardFilter(
  m15: TimeframeSnapshot,
  h1: TimeframeSnapshot,
  h4: TimeframeSnapshot,
  intel?: MarketIntelligence,
  dataIntegrity?: DataIntegrityReport
): HardFilterStatus {
  const profile = getTradeModeProfile();
  const curr = m15.latestClosed;
  const adxValue = curr.adx14 ?? 0;
  const adxPass = profile.adxStrictGt ? adxValue > profile.adxMin : adxValue >= profile.adxMin;

  const reasons: string[] = [];
  const aligned15m1h = m15.trendBias !== 'NEUTRAL' && m15.trendBias === h1.trendBias;
  const full3TfAligned = aligned15m1h && h4.trendBias === m15.trendBias;
  const directionalSweepConfirmed =
    (m15.trendBias === 'BULLISH' && m15.liquiditySweep.type === 'BULLISH_SWEEP') ||
    (m15.trendBias === 'BEARISH' && m15.liquiditySweep.type === 'BEARISH_SWEEP');
  const has15mTrigger =
    directionalSweepConfirmed ||
    m15.structureShift.startsWith('CHOCH') ||
    m15.structureShift.startsWith('BOS') ||
    m15.rejectionBias !== 'NEUTRAL' ||
    m15.divergence !== 'NONE';
  const confirmedSubAlign =
    aligned15m1h &&
    (h4.trendBias === 'NEUTRAL' ||
      directionalSweepConfirmed ||
      m15.structureShift.startsWith('CHOCH') ||
      m15.structureShift.startsWith('BOS'));
  const fastNeutral1hPass =
    profile.allowNeutral1hAlign &&
    m15.trendBias !== 'NEUTRAL' &&
    (h1.trendBias === 'NEUTRAL' || h1.trendBias === m15.trendBias || has15mTrigger);

  const nearH4Support = Math.abs(curr.close - h4.support50) / h4.support50 <= 0.015;
  const nearH4Resistance = Math.abs(curr.close - h4.resistance50) / h4.resistance50 <= 0.015;
  const strongDivAtH4 =
    (m15.divergence === 'BULLISH' &&
      nearH4Support &&
      (m15.liquiditySweep.type === 'BULLISH_SWEEP' || m15.rejectionBias !== 'NEUTRAL')) ||
    (m15.divergence === 'BEARISH' &&
      nearH4Resistance &&
      (m15.liquiditySweep.type === 'BEARISH_SWEEP' || m15.rejectionBias !== 'NEUTRAL'));

  const mtfOrDivPass = full3TfAligned || confirmedSubAlign || strongDivAtH4 || fastNeutral1hPass;

  // Require genuine liquidity/volume participation (no dead chop; failed SWEEP_REJECTION does not confirm)
  const volumeOrSweepConfirmed =
    curr.volumeRatio >= profile.minRvol ||
    m15.liquiditySweep.type === 'BULLISH_SWEEP' ||
    m15.liquiditySweep.type === 'BEARISH_SWEEP' ||
    m15.rejectionBias !== 'NEUTRAL';

  const btcContextValid =
    dataIntegrity !== undefined
      ? isSourceReady(dataIntegrity.btcContext)
      : intel !== undefined &&
        (intel.btcHealth ? isSourceReady(intel.btcHealth) : intel.btcPrice > 0);
  const spotReady = dataIntegrity ? dataIntegrity.spotMarketReady : btcContextValid;

  // Smart BTC Shock Guard: block bullish chase during sudden BTC dump, or bearish chase during BTC surge
  const btcShockAgainstBull =
    btcContextValid &&
    m15.trendBias === 'BULLISH' &&
    intel !== undefined &&
    intel.btcChange15mPct <= -profile.btcShockPct &&
    m15.liquiditySweep.type !== 'BULLISH_SWEEP';
  const btcShockAgainstBear =
    btcContextValid &&
    m15.trendBias === 'BEARISH' &&
    intel !== undefined &&
    intel.btcChange15mPct >= profile.btcShockPct &&
    m15.liquiditySweep.type !== 'BEARISH_SWEEP';

  // Smart VWAP Overextension Guard
  const overextended =
    Math.abs(m15.vwapDistancePct) > profile.vwapMaxPct &&
    ((m15.trendBias === 'BULLISH' && m15.vwapDistancePct > 0) ||
      (m15.trendBias === 'BEARISH' && m15.vwapDistancePct < 0));

  if (adxPass) reasons.push(`ADX(14) = ${adxValue.toFixed(1)} (${profile.adxStrictGt ? '>' : '>='} ${profile.adxMin})`);
  if (full3TfAligned) reasons.push(`Full 3-TF alignment (${m15.trendBias})`);
  else if (confirmedSubAlign) reasons.push(`15m & 1h aligned (${m15.trendBias}) + structure trigger`);
  else if (fastNeutral1hPass) reasons.push(`FAST mode: 15m ${m15.trendBias} with 1h ${h1.trendBias}`);
  if (strongDivAtH4) reasons.push(`${m15.divergence} RSI divergence + sweep/rejection at 4h zone`);
  if (volumeOrSweepConfirmed) reasons.push(`Volume/Liquidity confirmed (RVOL ${curr.volumeRatio.toFixed(2)}x)`);
  if (m15.structureShift !== 'CONSOLIDATION') reasons.push(m15.structureShift.replace('_', ' '));
  if (m15.isSqueeze) reasons.push(`Bollinger Squeeze (${m15.bbWidthPct}%)`);
  if (m15.liquiditySweep.type !== 'NONE') reasons.push(m15.liquiditySweep.detail);
  if (intel && btcContextValid) {
    reasons.push(`BTC 1h ${intel.btcTrend1h} (${intel.btcChange15mPct >= 0 ? '+' : ''}${intel.btcChange15mPct}%)`);
  }

  let blockedReason: string | null = null;
  if (!spotReady) {
    const spotBlock =
      dataIntegrity?.blockedReasons.find(
        (r) => r.includes('BTC') || r.includes('ZEC') || r.includes('EMA200')
      ) ?? 'Critical Spot/BTC/EMA200 market context unavailable or degraded';
    blockedReason = spotBlock;
  } else if (!adxPass) {
    blockedReason =
      adxValue < profile.adxMin
        ? `Ranging market detected (ADX ${adxValue.toFixed(1)} < ${profile.adxMin}): directional entries blocked`
        : `Momentum below hard gate (ADX ${adxValue.toFixed(1)} <= ${profile.adxMin})`;
  } else if (!mtfOrDivPass) {
    blockedReason = aligned15m1h
      ? `15m/1h (${m15.trendBias}) opposes 4h (${h4.trendBias}) without BOS/Sweep confirmation`
      : `15m (${m15.trendBias}) and 1h (${h1.trendBias}) structure not aligned without confirmed 4h divergence`;
  } else if (!volumeOrSweepConfirmed) {
    blockedReason = `Low volume participation (RVOL ${curr.volumeRatio.toFixed(2)}x < ${profile.minRvol}x) without sweep/rejection`;
  } else if (btcShockAgainstBull || btcShockAgainstBear) {
    blockedReason = `BTC shock guard triggered (BTC 15m ${intel?.btcChange15mPct}% opposing ZEC ${m15.trendBias})`;
  } else if (overextended) {
    blockedReason = `VWAP overextension guard (${m15.vwapDistancePct}% from session VWAP): awaiting pullback`;
  }

  return {
    passed:
      spotReady &&
      adxPass &&
      mtfOrDivPass &&
      volumeOrSweepConfirmed &&
      !btcShockAgainstBull &&
      !btcShockAgainstBear &&
      !overextended,
    adxPass,
    adxValue,
    mtfOrDivPass,
    reasons,
    blockedReason,
  };
}

// ---------------------------------------------------------------------------
// Live Trade Management + Automatic Telegram Notifications
// ---------------------------------------------------------------------------
async function evaluateActiveTradeLivePrice(livePrice: number, signal?: AbortSignal): Promise<void> {
  if (!activeTrade || isRuntimeStopping(signal)) return;
  if (!Number.isFinite(livePrice) || livePrice <= 0) return;
  const nowIso = new Date().toISOString();
  const isLong = activeTrade.signal === 'LONG';

  if (activeTrade.status === 'PENDING') {
    const activated = isLong ? livePrice <= activeTrade.entry : livePrice >= activeTrade.entry;
    if (activated) {
      activeTrade.status = 'ACTIVE';
      activeTrade.updatedAt = nowIso;
      activeTrade.notes.push(`Live price triggered entry @ ${livePrice.toFixed(2)}`);
      saveJournal();
      await sendTelegramMessage(
        `⚡ <b>تفعيل الصفقة تلقائياً (ACTIVE)</b> | ZEC/USDT (${activeTrade.signal})\n` +
        `💵 السعر الحالي: <code>${livePrice.toFixed(4)}</code>`,
        signal
      );
    }
    return;
  }

  if (activeTrade.status === 'ACTIVE' || activeTrade.status === 'TP1_HIT') {
    const hitSL = isLong
      ? livePrice <= activeTrade.effectiveStopLoss
      : livePrice >= activeTrade.effectiveStopLoss;

    if (hitSL) {
      const wasTP1 = activeTrade.status === 'TP1_HIT';
      activeTrade.status = wasTP1 ? 'BREAKEVEN_WIN' : 'STOPPED_OUT';
      activeTrade.exitPrice = activeTrade.effectiveStopLoss;
      activeTrade.closedAt = nowIso;
      activeTrade.updatedAt = nowIso;
      activeTrade.realizedR = wasTP1 ? 0.5 : -1.0;
      activeTrade.notes.push(
        wasTP1
          ? `Closed at Breakeven SL after TP1 (+0.5R BREAKEVEN_WIN)`
          : `Stop Loss hit @ ${livePrice.toFixed(2)} (-1.0R)`
      );
      await sendTelegramMessage(
        wasTP1
          ? `🛡️ <b>إغلاق عند نقطة الدخول بربح جزئي (BREAKEVEN_WIN)</b> | ZEC/USDT @ <code>${livePrice.toFixed(4)}</code> (+0.5R)`
          : `🛑 <b>ضرب وقف الخسارة (STOPPED_OUT)</b> | ZEC/USDT @ <code>${livePrice.toFixed(4)}</code> (-1.0R)`,
        signal
      );
      tradesHistory.unshift(activeTrade);
      activeTrade = null;
      saveJournal();
      return;
    }

    const hitTP3 = isLong ? livePrice >= activeTrade.tp3 : livePrice <= activeTrade.tp3;
    if (hitTP3) {
      activeTrade.status = 'CLOSED_TP3';
      activeTrade.exitPrice = activeTrade.tp3;
      activeTrade.closedAt = nowIso;
      activeTrade.updatedAt = nowIso;
      activeTrade.realizedR = 4.0;
      activeTrade.notes.push(`TP3 target closed @ ${livePrice.toFixed(2)} (+4.0R)`);
      await sendTelegramMessage(
        `🏆 <b>تحقق الهدف الثالث TP3 (+4.0R)</b> | ZEC/USDT @ <code>${livePrice.toFixed(4)}</code>`,
        signal
      );
      tradesHistory.unshift(activeTrade);
      activeTrade = null;
      saveJournal();
      return;
    }

    const hitTP2 = isLong ? livePrice >= activeTrade.tp2 : livePrice <= activeTrade.tp2;
    if (hitTP2) {
      activeTrade.status = 'CLOSED_TP2';
      activeTrade.exitPrice = activeTrade.tp2;
      activeTrade.closedAt = nowIso;
      activeTrade.updatedAt = nowIso;
      activeTrade.realizedR = 2.5;
      activeTrade.notes.push(`TP2 target closed @ ${livePrice.toFixed(2)} (+2.5R)`);
      await sendTelegramMessage(
        `🎯 <b>تحقق الهدف الثاني TP2 (+2.5R)</b> | ZEC/USDT @ <code>${livePrice.toFixed(4)}</code>`,
        signal
      );
      tradesHistory.unshift(activeTrade);
      activeTrade = null;
      saveJournal();
      return;
    }

    const hitTP1 = isLong ? livePrice >= activeTrade.tp1 : livePrice <= activeTrade.tp1;
    if (hitTP1 && activeTrade.status === 'ACTIVE') {
      activeTrade.status = 'TP1_HIT';
      activeTrade.effectiveStopLoss = activeTrade.entry;
      activeTrade.updatedAt = nowIso;
      activeTrade.notes.push(`TP1 hit @ ${livePrice.toFixed(2)} — SL moved to Breakeven`);
      saveJournal();
      await sendTelegramMessage(
        `✅ <b>تحقق TP1 (${activeTrade.tp1.toFixed(4)})</b> | ZEC/USDT\n` +
        `🔒 تم تأمين الصفقة ونقل وقف الخسارة إلى نقطة الدخول <b>BREAKEVEN</b> (<code>${activeTrade.entry.toFixed(4)}</code>)`,
        signal
      );
      return;
    }

    // Smart Trailing Profit Lock: once TP1 hit & unrealized >= +2.0R, lock +0.5R profit floor
    if (activeTrade.status === 'TP1_HIT') {
      const risk = Math.abs(activeTrade.entry - activeTrade.initialStopLoss);
      if (risk > 0) {
        const profitFloor = isLong
          ? Number((activeTrade.entry + risk * 0.5).toFixed(4))
          : Number((activeTrade.entry - risk * 0.5).toFixed(4));
        const reachedTwoR = isLong
          ? livePrice >= activeTrade.entry + risk * 2.0
          : livePrice <= activeTrade.entry - risk * 2.0;
        const shouldAdvanceFloor = isLong
          ? activeTrade.effectiveStopLoss < profitFloor
          : activeTrade.effectiveStopLoss > profitFloor;

        if (reachedTwoR && shouldAdvanceFloor) {
          activeTrade.effectiveStopLoss = profitFloor;
          activeTrade.updatedAt = nowIso;
          activeTrade.notes.push(`Trailing profit lock raised SL to +0.5R ($${profitFloor.toFixed(2)})`);
          saveJournal();
          await sendTelegramMessage(
            `🔐 <b>تأمين ربح متحرك (+0.5R)</b> | ZEC/USDT\n` +
            `📈 السعر تجاوز +2.0R — تم رفع وقف الخسارة إلى <code>${profitFloor.toFixed(4)}</code> لحماية الأرباح.`,
            signal
          );
        }
      }
    }
  }
}

function computeEffectiveRiskPct(
  volatilityRegime: VolatilityRegime = 'NORMAL',
  consecutiveLosses = 0
): number {
  let riskPct = tradeMode === 'FAST' ? fastRiskPct : DEFAULT_RISK_PCT;
  if (consecutiveLosses === 1) riskPct = Math.min(riskPct, 0.75);
  else if (consecutiveLosses >= 2) riskPct = Math.min(riskPct, 0.5);
  if (volatilityRegime === 'EXTREME') riskPct = Number((riskPct * 0.7).toFixed(2));
  return Math.max(0.25, Number(riskPct.toFixed(2)));
}

function computePerformanceStats(volatilityRegime: VolatilityRegime = 'NORMAL'): PerformanceStats {
  const closed = tradesHistory.filter(
    (t) =>
      t.status === 'CLOSED_TP2' ||
      t.status === 'CLOSED_TP3' ||
      t.status === 'BREAKEVEN_WIN' ||
      t.status === 'STOPPED_OUT'
  );
  const wins = closed.filter(
    (t) => t.status === 'CLOSED_TP2' || t.status === 'CLOSED_TP3'
  ).length;
  const breakevens = closed.filter(
    (t) => t.status === 'BREAKEVEN_WIN' || (t.status === 'STOPPED_OUT' && (t.realizedR ?? 0) > 0)
  ).length;
  const losses = closed.filter(
    (t) => t.status === 'STOPPED_OUT' && (t.realizedR ?? -1) < 0
  ).length;

  let consecutiveLosses = 0;
  for (const t of closed) {
    if (t.status === 'STOPPED_OUT' && (t.realizedR ?? -1) < 0) {
      consecutiveLosses += 1;
    } else {
      break;
    }
  }

  const recent5Losses = closed
    .slice(0, 5)
    .filter((t) => t.status === 'STOPPED_OUT' && (t.realizedR ?? -1) < 0).length;

  const profile = getTradeModeProfile();
  let adaptiveMinScore = profile.baseMinScore;
  if (consecutiveLosses === 1) adaptiveMinScore = profile.baseMinScore + 2;
  else if (consecutiveLosses === 2) adaptiveMinScore = profile.baseMinScore + 4;
  else if (consecutiveLosses >= 3) adaptiveMinScore = profile.maxAdaptiveScore;
  else if (recent5Losses >= 3) adaptiveMinScore = profile.baseMinScore + 3;

  adaptiveMinScore = Math.min(profile.maxAdaptiveScore, Math.max(profile.baseMinScore, adaptiveMinScore));

  const longClosed = closed.filter((t) => t.signal === 'LONG' && t.status !== 'BREAKEVEN_WIN');
  const longWins = longClosed.filter((t) => t.status === 'CLOSED_TP2' || t.status === 'CLOSED_TP3').length;
  const longWinRate = longClosed.length > 0 ? Number(((longWins / longClosed.length) * 100).toFixed(1)) : 0;

  const shortClosed = closed.filter((t) => t.signal === 'SHORT' && t.status !== 'BREAKEVEN_WIN');
  const shortWins = shortClosed.filter((t) => t.status === 'CLOSED_TP2' || t.status === 'CLOSED_TP3').length;
  const shortWinRate = shortClosed.length > 0 ? Number(((shortWins / shortClosed.length) * 100).toFixed(1)) : 0;

  const totalTrades = closed.length;
  const decided = wins + losses;
  const winRate =
    decided > 0
      ? Number(((wins / decided) * 100).toFixed(1))
      : breakevens > 0
        ? 100
        : 0;
  const netR = Number(
    closed.reduce((acc, t) => acc + (t.realizedR ?? 0), 0).toFixed(2)
  );

  const recentLessons = closed
    .slice(0, 4)
    .map((t) => {
      const note = t.lessonApplied || t.notes[t.notes.length - 1] || '';
      return `${t.signal} (${t.status}, ${t.realizedR ?? 0}R): ${note}`;
    })
    .filter(Boolean);

  return {
    totalTrades,
    wins,
    losses,
    breakevens,
    winRate,
    netR,
    consecutiveLosses,
    adaptiveMinScore,
    effectiveRiskPct: computeEffectiveRiskPct(volatilityRegime, consecutiveLosses),
    longWinRate,
    shortWinRate,
    recentLessons,
  };
}

// ---------------------------------------------------------------------------
// Autonomous Institutional Signal Evaluator (Gemini + Strict Confirmation Guard)
// ---------------------------------------------------------------------------
async function evaluateNewClosedCandleAutonomously(
  m15: TimeframeSnapshot,
  h1: TimeframeSnapshot,
  h4: TimeframeSnapshot,
  d1: TimeframeSnapshot,
  hardFilter: HardFilterStatus,
  intel: MarketIntelligence,
  behavior: BehaviorIntelligence,
  forceReEvaluate = false,
  signal?: AbortSignal,
  dataIntegrity?: DataIntegrityReport,
  options?: {
    zecRadar?: ZecIntelligenceRadar;
    targetMarket?: TradePlanMarket;
  }
): Promise<{ confirmed: boolean; alert: TelegramAlert | null; note: string }> {
  if (isRuntimeStopping(signal)) {
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  const closedCandle = m15.latestClosed;
  const candleTs = closedCandle.timestamp;

  const retryStateForCandle =
    postGeminiStaleRetryState?.candleTs === candleTs ? postGeminiStaleRetryState : null;
  const retryBudgetExhausted = Boolean(
    retryStateForCandle &&
      retryStateForCandle.retriesUsed >= MAX_POST_GEMINI_STALE_RETRIES_PER_CANDLE &&
      retryStateForCandle.exhausted
  );

  if (
    (!forceReEvaluate && lastScannedCandleTs === candleTs) ||
    lastTelegramAlertedCandleTs === candleTs ||
    retryBudgetExhausted
  ) {
    if (retryStateForCandle && retryBudgetExhausted && lastTelegramAlertedCandleTs !== candleTs) {
      lastScanNote = `Candle ${closedCandle.timeLabel} UTC retry budget exhausted (${retryStateForCandle.retriesUsed}/${MAX_POST_GEMINI_STALE_RETRIES_PER_CANDLE} post-Gemini staleness retries used)`;
    }
    return { confirmed: false, alert: null, note: lastScanNote };
  }
  lastScanAt = new Date().toISOString();

  const rawIntegrity = dataIntegrity ?? behavior.dataIntegrity ?? lastDataIntegrityReport;
  if (!rawIntegrity) {
    lastScanNote = `Candle ${closedCandle.timeLabel} UTC blocked by data integrity gate: Data integrity gate unavailable`;
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  const entryIntegrity = revalidateDataIntegrityReport(rawIntegrity, Date.now());
  const candidateMarket: TradePlanMarket = resolveCandidatePlanMarket(
    behavior,
    entryIntegrity,
    options
  );
  if (!isPlanDataReady(entryIntegrity, candidateMarket)) {
    const targetReasons =
      candidateMarket === 'SPOT'
        ? entryIntegrity.spotBlockedReasons
        : entryIntegrity.futuresBlockedReasons;
    const reasonsText =
      targetReasons.join('; ') ||
      entryIntegrity.blockedReasons.join('; ') ||
      `Data integrity gate blocked (${candidateMarket})`;
    lastScanNote = `Candle ${closedCandle.timeLabel} UTC blocked by ${candidateMarket} data integrity gate: ${reasonsText}`;
    // Do NOT mark lastScannedCandleTs = candleTs when blocked solely by temporary data unavailability
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  // Mark candle as scanned after entry gate passes (cleared on bounded post-Gemini staleness recovery)
  lastScannedCandleTs = candleTs;

  if (!hardFilter.passed) {
    lastScanNote = `Candle ${closedCandle.timeLabel} UTC blocked: ${hardFilter.blockedReason}`;
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  if (activeTrade) {
    lastScanNote = `Candle ${closedCandle.timeLabel} UTC passed gate, holding active ${activeTrade.signal} position`;
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  const perf = computePerformanceStats(m15.volatilityRegime);
  const minRequiredScore = perf.adaptiveMinScore;

  const ai = geminiEvaluatorOverrideForTest ? null : getGeminiClient();
  let decision: GeminiSignalDecision | null = null;

  if (geminiEvaluatorOverrideForTest || ai) {
    try {
      const atr = closedCandle.atr14 ?? Math.max(0.25, closedCandle.close * 0.012);
      const longSlAnchor = Number((m15.swingLow30 - 0.5 * atr).toFixed(4));
      const shortSlAnchor = Number((m15.swingHigh30 + 0.5 * atr).toFixed(4));

      const promptPayload = {
        pair: SYMBOL,
        allowedMarket: candidateMarket,
        spotMarketReady: entryIntegrity.spotActionableAllowed,
        futuresMarketReady: entryIntegrity.futuresActionableAllowed,
        hardFilterReasons: hardFilter.reasons,
        dataIntegrity: entryIntegrity,
        marketIntelligence: intel,
        behavioralEngine: buildGeminiBehavioralPromptContext(behavior, entryIntegrity),
        performanceFeedback: {
          winRatePct: perf.winRate,
          longWinRatePct: perf.longWinRate,
          shortWinRatePct: perf.shortWinRate,
          wins: perf.wins,
          losses: perf.losses,
          breakevens: perf.breakevens,
          consecutiveLosses: perf.consecutiveLosses,
          adaptiveMinScore: minRequiredScore,
          dynamicRiskPct: perf.effectiveRiskPct,
          recentLessons: perf.recentLessons,
        },
        slAnchors: { longSlAnchor, shortSlAnchor },
        d1Macro: {
          trend: d1.trendBias,
          rsi14: d1.latestClosed.rsi14,
          support50: d1.support50,
          resistance50: d1.resistance50,
        },
        h4Macro: {
          trend: h4.trendBias,
          rsi14: h4.latestClosed.rsi14,
          support50: h4.support50,
          resistance50: h4.resistance50,
          orderBlocks: h4.orderBlocks,
        },
        h1Structure: {
          trend: h1.trendBias,
          rsi14: h1.latestClosed.rsi14,
          adx14: h1.latestClosed.adx14,
          structureShift: h1.structureShift,
          fvgs: h1.fvgs,
        },
        m15Execution: {
          close: closedCandle.close,
          rsi14: closedCandle.rsi14,
          adx14: closedCandle.adx14,
          rvol: closedCandle.volumeRatio,
          macdHist: closedCandle.macdHist,
          atr14: closedCandle.atr14,
          vwap: m15.vwap,
          vwapDistancePct: m15.vwapDistancePct,
          structureShift: m15.structureShift,
          bbWidthPct: m15.bbWidthPct,
          isSqueeze: m15.isSqueeze,
          volatilityRegime: m15.volatilityRegime,
          rejectionBias: m15.rejectionBias,
          swingLow30: m15.swingLow30,
          swingHigh30: m15.swingHigh30,
          divergence: m15.divergence,
          orderBlocks: m15.orderBlocks,
          fvgs: m15.fvgs,
          liquidityPools: m15.liquidityPools,
          liquiditySweep: m15.liquiditySweep,
        },
      };

      if (geminiEvaluatorOverrideForTest) {
        const parsed = await geminiEvaluatorOverrideForTest(promptPayload);
        if (parsed) {
          const normalizedDecisionMarket =
            parsed.market === undefined
              ? candidateMarket
              : typeof parsed.market === 'string'
                ? (parsed.market.trim().toUpperCase() as TradePlanMarket)
                : ('INVALID' as unknown as TradePlanMarket);
          decision = {
            ...parsed,
            market: normalizedDecisionMarket,
            signal: parsed.score < minRequiredScore ? 'WAIT' : parsed.signal,
            checklist: parsed.checklist ?? [],
            lessonApplied:
              parsed.lessonApplied?.trim() ||
              `تم تطبيق العتبة الذكية (${minRequiredScore}/100) وتوافق BTC (${intel.btcTrend1h}) بمخاطرة ديناميكية ${perf.effectiveRiskPct}%.`,
          };
        }
      } else if (ai) {
        const spotOnlyRule =
          candidateMarket === 'SPOT'
            ? ' CRITICAL: Futures feeds are degraded/unavailable; evaluate SPOT execution ONLY (return signal="LONG" or signal="WAIT", NEVER "SHORT").'
            : '';
        const activeProfile = getTradeModeProfile();
        const modePromptNote =
          activeProfile.mode === 'FAST'
            ? ` FAST SCALP MODE IS ACTIVE: Favor actionable 15m intraday setups when 15m bias + momentum/structure align (even if 1h is NEUTRAL or 4h is unconfirmed). Do NOT unnecessarily withhold signals waiting for rare 3-TF perfection; return signal="LONG" or "SHORT" when score >= ${minRequiredScore} and risk structure is clean, with realistic TP1 (1:1.2–1:1.5), TP2 (1:2.0–1:2.5), TP3 (1:3.0–1:3.5).`
            : ` Review performanceFeedback (adaptiveMinScore=${minRequiredScore}/100). If total score < ${minRequiredScore} or executionEligibility !== "ELIGIBLE", return signal="WAIT". Place stopLoss behind Swing Low/High +/- 0.5*ATR and compute TP1 (1:1.5), TP2 (1:2.5), TP3 (1:4.0).`;
        const nowMs = Date.now();
        const availableModels = GEMINI_EVALUATION_MODELS.filter(
          (m) => (geminiModelCooldownUntil.get(m) ?? 0) <= nowMs
        );

        if (availableModels.length === 0) {
          const soonestMs = Math.min(
            ...GEMINI_EVALUATION_MODELS.map((m) => geminiModelCooldownUntil.get(m) ?? nowMs)
          );
          const waitMin = Math.max(1, Math.ceil((soonestMs - nowMs) / 60_000));
          lastScanNote = `Candle ${closedCandle.timeLabel} UTC: AI quota cooldown active (next check in ~${waitMin}m)`;
          return { confirmed: false, alert: null, note: lastScanNote };
        }

        let responseText: string | undefined;
        let lastAiError: unknown = null;
        for (const modelId of availableModels) {
          try {
            const response = await ai.models.generateContent({
              model: modelId,
              contents: `Evaluate ZEC/USDT institutional behavior (OI, Spot vs Futures CVD, Whales, 4 Pillars, BTC/ETH relative strength, 1D/4H/1H/15m SMC) and past trade feedback:\n${JSON.stringify(promptPayload)}`,
              config: {
                systemInstruction:
                  'You are an institutional quantitative crypto portfolio manager and coin-behavior strategist for ZEC/USDT. ' +
                  'Strictly separate Directional Bias, Positioning (New OI vs Short Squeeze), Liquidity Support (Spot+Futures CVD & Whales), and Execution Eligibility. ' +
                  'Score out of 100: 1D/4H/1H trend + BTC/ETH strength (30), OI buildup + Spot/Futures CVD & RVOL (20), OB/FVG/Sweep/Breakout confirmation (25), RSI/MACD/ADX/Rejection momentum (25). ' +
                  'CRITICAL: Do NOT give LONG signals during a SHORT_SQUEEZE (falling OI + rising price), SWEEP_REJECTION, or FAKEOUT_TRAP; treat BULLISH_SWEEP only as supporting LONG context when confirmed (never an automatic signal) and BEARISH_SWEEP as supporting SHORT context or opposing LONG challenge; penalize score by 20 points if Spot CVD contradicts Futures or if positioning is unwinding. ' +
                  modePromptNote +
                  ' Write reason and lessonApplied concisely in Arabic.' +
                  spotOnlyRule,
                responseMimeType: 'application/json',
                responseSchema: {
                  type: Type.OBJECT,
                  properties: {
                    signal: { type: Type.STRING, enum: ['LONG', 'SHORT', 'WAIT'] },
                    score: { type: Type.INTEGER },
                    entry: { type: Type.NUMBER },
                    stopLoss: { type: Type.NUMBER },
                    tp1: { type: Type.NUMBER },
                    tp2: { type: Type.NUMBER },
                    tp3: { type: Type.NUMBER },
                    reason: { type: Type.STRING },
                    lessonApplied: { type: Type.STRING },
                    checklist: {
                      type: Type.ARRAY,
                      items: {
                        type: Type.OBJECT,
                        properties: {
                          label: { type: Type.STRING },
                          points: { type: Type.INTEGER },
                          maxPoints: { type: Type.INTEGER },
                          met: { type: Type.BOOLEAN },
                        },
                      },
                    },
                  },
                },
              },
            });
            responseText = response.text;
            break;
          } catch (modelErr) {
            lastAiError = modelErr;
            if (isRuntimeStopping(signal) || isAbortError(modelErr)) {
              throw modelErr;
            }
            if (isQuotaExhaustedError(modelErr)) {
              const cooldownMs = parseRetryDelayMs(modelErr);
              geminiModelCooldownUntil.set(modelId, Date.now() + cooldownMs);
              console.warn(
                `Gemini model ${modelId} quota reached (429); pausing it for ${Math.ceil(cooldownMs / 60_000)}m and trying fallback.`
              );
              continue;
            }
            throw modelErr;
          }
        }

        if (responseText) {
          const parsed = JSON.parse(responseText.trim()) as {
            signal: 'LONG' | 'SHORT' | 'WAIT';
            score: number;
            entry: number;
            stopLoss: number;
            tp1: number;
            tp2: number;
            tp3: number;
            reason: string;
            lessonApplied?: string;
            checklist?: ConfluenceItem[];
          };
          decision = {
            signal: parsed.score < minRequiredScore ? 'WAIT' : parsed.signal,
            market: candidateMarket,
            score: parsed.score,
            entry: parsed.entry,
            stopLoss: parsed.stopLoss,
            tp1: parsed.tp1,
            tp2: parsed.tp2,
            tp3: parsed.tp3,
            checklist: parsed.checklist ?? [],
            reason: parsed.reason,
            lessonApplied:
              parsed.lessonApplied?.trim() ||
              `تم تطبيق العتبة الذكية (${minRequiredScore}/100) وتوافق BTC (${intel.btcTrend1h}) بمخاطرة ديناميكية ${perf.effectiveRiskPct}%.`,
          };
        } else if (lastAiError && isQuotaExhaustedError(lastAiError)) {
          lastScanNote = `Candle ${closedCandle.timeLabel} UTC: Gemini API quota reached; evaluation paused temporarily`;
          return { confirmed: false, alert: null, note: lastScanNote };
        }
      }
    } catch (aiErr) {
      if (!isRuntimeStopping(signal) && !isAbortError(aiErr)) {
        if (isQuotaExhaustedError(aiErr)) {
          console.warn('Autonomous Gemini evaluation paused due to API quota limit (429).');
        } else {
          console.error('Autonomous Gemini evaluation error:', aiErr);
        }
      }
    }
  }

  if (isRuntimeStopping(signal)) {
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  if (!decision || decision.signal === 'WAIT' || decision.score < minRequiredScore) {
    lastScanNote = decision
      ? `Candle ${closedCandle.timeLabel} UTC scored ${decision.score}/100 (< ${minRequiredScore} confirmation gate) -> WAIT`
      : `Candle ${closedCandle.timeLabel} UTC scanned (awaiting ${minRequiredScore}+ confirmed setup)`;
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  // Strict Mathematical & Institutional Conviction Verification before publishing or dispatching
  const isLong = decision.signal === 'LONG';
  const levelsValid = isLong
    ? decision.stopLoss < decision.entry &&
      decision.entry < decision.tp1 &&
      decision.tp1 < decision.tp2 &&
      decision.tp2 < decision.tp3
    : decision.tp3 < decision.tp2 &&
      decision.tp2 < decision.tp1 &&
      decision.tp1 < decision.entry &&
      decision.entry < decision.stopLoss;
  const riskDist = Math.abs(decision.entry - decision.stopLoss);
  const riskPctOfPrice = decision.entry > 0 ? (riskDist / decision.entry) * 100 : 0;
  const rrToTp1 = riskDist > 0 ? Math.abs(decision.tp1 - decision.entry) / riskDist : 0;
  const metCount = decision.checklist.filter((c) => c.met).length;

  const validatorProfile = getTradeModeProfile();
  const has15mTriggerForCounter4h =
    m15.structureShift.startsWith('BOS') ||
    m15.structureShift.startsWith('CHOCH') ||
    m15.liquiditySweep.type !== 'NONE' ||
    m15.rejectionBias !== 'NEUTRAL' ||
    m15.divergence !== 'NONE';
  const counter4hBlocked =
    !validatorProfile.allowCounter4hWith15mTrigger &&
    ((isLong &&
      h4.trendBias === 'BEARISH' &&
      m15.divergence !== 'BULLISH' &&
      m15.liquiditySweep.type !== 'BULLISH_SWEEP') ||
      (!isLong &&
        h4.trendBias === 'BULLISH' &&
        m15.divergence !== 'BEARISH' &&
        m15.liquiditySweep.type !== 'BEARISH_SWEEP'));
  const fastCounter4hMissingTrigger =
    validatorProfile.allowCounter4hWith15mTrigger &&
    ((isLong && h4.trendBias === 'BEARISH') || (!isLong && h4.trendBias === 'BULLISH')) &&
    !has15mTriggerForCounter4h &&
    closedCandle.volumeRatio < validatorProfile.minRvol;

  if (
    !levelsValid ||
    riskPctOfPrice < 0.35 ||
    riskPctOfPrice > 6.5 ||
    rrToTp1 < validatorProfile.minRrTp1 ||
    (decision.checklist.length >= 3 && metCount < validatorProfile.minChecklistMet) ||
    counter4hBlocked ||
    fastCounter4hMissingTrigger
  ) {
    lastScanNote = `Candle ${closedCandle.timeLabel} UTC rejected by conviction validator (R:R=${rrToTp1.toFixed(2)}, met=${metCount}/4, counter4h=${counter4hBlocked || fastCounter4hMissingTrigger}, mode=${validatorProfile.mode}) -> WAIT`;
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  // Candidate market is immutable throughout evaluation: reject any unauthorized promotion/change or SPOT SHORT
  if (decision.market !== undefined && decision.market !== candidateMarket) {
    lastScanNote = `Candle ${closedCandle.timeLabel} UTC rejected: unauthorized market change (${candidateMarket} -> ${String(decision.market)})`;
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  if (candidateMarket === 'SPOT' && decision.signal === 'SHORT') {
    lastScanNote = `Candle ${closedCandle.timeLabel} UTC rejected: SHORT signal cannot dispatch under SPOT-only gate`;
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  const effectiveMarket: TradePlanMarket = candidateMarket;

  // Mandatory post-Gemini freshness & plan-specific integrity revalidation at Date.now()
  const postGeminiIntegrity = revalidateDataIntegrityReport(rawIntegrity, Date.now());
  if (!isPlanDataReady(postGeminiIntegrity, effectiveMarket)) {
    const prevRetries =
      postGeminiStaleRetryState?.candleTs === candleTs
        ? postGeminiStaleRetryState.retriesUsed
        : 0;
    if (prevRetries < MAX_POST_GEMINI_STALE_RETRIES_PER_CANDLE) {
      postGeminiStaleRetryState = { candleTs, retriesUsed: prevRetries + 1, exhausted: false };
      lastScannedCandleTs = null; // Allow bounded recovery retry on the next cycle without infinite Gemini loops
    } else {
      postGeminiStaleRetryState = { candleTs, retriesUsed: prevRetries, exhausted: true };
    }
    const blockedList =
      effectiveMarket === 'SPOT'
        ? postGeminiIntegrity.spotBlockedReasons
        : postGeminiIntegrity.futuresBlockedReasons;
    lastScanNote = `Candle ${closedCandle.timeLabel} UTC dispatch blocked by post-Gemini ${effectiveMarket} integrity/freshness gate: ${blockedList.join('; ') || 'stale or invalid feed'}`;
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  if (lastTelegramAlertedCandleTs === candleTs || isRuntimeStopping(signal)) {
    return { confirmed: false, alert: null, note: lastScanNote };
  }
  lastTelegramAlertedCandleTs = candleTs;
  postGeminiStaleRetryState = null;

  const sizing = calculatePositionSizing(
    decision.entry,
    decision.stopLoss,
    DEFAULT_ACCOUNT_BALANCE,
    perf.effectiveRiskPct
  );
  const checklistText = decision.checklist
    .map((c) => `${c.met ? '✅' : '▫️'} ${c.label}: <b>${c.points}/${c.maxPoints}</b>`)
    .join('\n');

  const arrow = decision.signal === 'LONG' ? '🟢' : '🔴';
  const tgMsg =
    `${arrow} <b>صفقة مؤكدة (CONFIRMED) | ZEC/USDT (${decision.signal} · ${effectiveMarket})</b>\n` +
    `━━━━━━━━━━━━━━━━━━━━\n` +
    `🏆 <b>التقييم:</b> <b>${decision.score}/100</b> (الحد المتكيف: <code>${minRequiredScore}</code>)\n` +
    `🌐 <b>الاتجاه العام:</b> <code>4H ${h4.trendBias}</code> | <b>BTC 1H:</b> <code>${intel.btcTrend1h}</code>\n` +
    `📐 <b>الهيكل وVWAP:</b> <code>${m15.structureShift}</code> (<code>${m15.vwapDistancePct >= 0 ? '+' : ''}${m15.vwapDistancePct}%</code>)\n` +
    `💵 <b>الدخول:</b> <code>${decision.entry.toFixed(4)}</code> | 🛑 <b>الستوب:</b> <code>${decision.stopLoss.toFixed(4)}</code>\n` +
    `📦 <b>الحجم الديناميكي (${perf.effectiveRiskPct}% مخاطرة):</b> <code>${sizing.positionSizeZec.toFixed(4)} ZEC</code> ($<code>${sizing.positionValueUsdt.toFixed(2)}</code> | $<code>${sizing.riskUsd.toFixed(2)}</code>)\n\n` +
    `✅ <b>TP1 (1:1.5 - نقل SL للدخول):</b> <code>${decision.tp1.toFixed(4)}</code>\n` +
    `✅ <b>TP2 (1:2.5):</b> <code>${decision.tp2.toFixed(4)}</code>\n` +
    `✅ <b>TP3 (1:4.0):</b> <code>${decision.tp3.toFixed(4)}</code>\n\n` +
    (checklistText ? `${checklistText}\n\n` : '') +
    `🧠 ${decision.reason}\n` +
    `📚 <b>الدرس المستفاد:</b> ${decision.lessonApplied}`;

  const forwarded = await sendTelegramMessage(tgMsg, signal);
  if (isRuntimeStopping(signal)) {
    return { confirmed: false, alert: null, note: lastScanNote };
  }

  const alertId = `alert-${candleTs}`;
  const newAlert: TelegramAlert = {
    id: alertId,
    symbol: 'ZEC/USDT',
    timeframe: '15m',
    signal: decision.signal,
    market: effectiveMarket,
    entry: Number(decision.entry.toFixed(4)),
    tp1: Number(decision.tp1.toFixed(4)),
    tp2: Number(decision.tp2.toFixed(4)),
    tp3: Number(decision.tp3.toFixed(4)),
    stopLoss: Number(decision.stopLoss.toFixed(4)),
    score: decision.score,
    confidence: decision.score,
    adaptiveMinScore: minRequiredScore,
    macroTrend: h4.trendBias,
    riskRewardRatio: '1:1.5 / 1:2.5 / 1:4.0',
    confluenceChecklist: decision.checklist,
    positionSizing: sizing,
    reason: decision.reason,
    lessonApplied: decision.lessonApplied,
    candleTimestamp: candleTs,
    sentAt: new Date().toISOString(),
    rsiAtSignal: closedCandle.rsi14 ?? 50,
    atrAtSignal: closedCandle.atr14 ?? 1,
    adxAtSignal: closedCandle.adx14 ?? 25,
    rvolAtSignal: closedCandle.volumeRatio,
    h1Trend: h1.trendBias,
    source: 'bot_scan',
    telegramForwarded: forwarded,
  };

  alertsStore.unshift(newAlert);
  const nowIso = new Date().toISOString();
  activeTrade = {
    id: `trade-${candleTs}`,
    alertId,
    symbol: 'ZEC/USDT',
    signal: decision.signal,
    market: effectiveMarket,
    status: 'PENDING',
    entry: newAlert.entry,
    initialStopLoss: newAlert.stopLoss,
    effectiveStopLoss: newAlert.stopLoss,
    tp1: newAlert.tp1,
    tp2: newAlert.tp2,
    tp3: newAlert.tp3,
    score: newAlert.score,
    adaptiveMinScore: minRequiredScore,
    macroTrend: newAlert.macroTrend,
    positionSizing: sizing,
    lessonApplied: decision.lessonApplied,
    openedAt: nowIso,
    updatedAt: nowIso,
    closedAt: null,
    exitPrice: null,
    realizedR: null,
    notes: [`Confirmed AI signal ${decision.signal} [${effectiveMarket}] (${decision.score}/${minRequiredScore}, risk ${perf.effectiveRiskPct}%)`],
  };
  saveJournal();

  lastScanNote = `Confirmed ${decision.signal} (${effectiveMarket} · ${decision.score}/100)${forwarded ? ' — sent to Telegram' : ''}`;
  return { confirmed: true, alert: newAlert, note: lastScanNote };
}

// ---------------------------------------------------------------------------
// Exchange Fetchers with Resilient Fallback
// ---------------------------------------------------------------------------
const BINANCE_BASES = [
  'https://data-api.binance.vision',
  'https://api.binance.com',
];

async function fetchJsonWithTimeout(
  url: string,
  timeoutMs = resolveRequestTimeoutMs(8000),
  parentSignal?: AbortSignal
): Promise<unknown> {
  if (isRuntimeStopping(parentSignal)) {
    throw createAbortError('Request aborted before start');
  }
  const { controller, cleanup, getAbortSource } = createLinkedAbortController(parentSignal, timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
    return await res.json();
  } catch (err) {
    if (getAbortSource() === 'TIMEOUT' && !isRuntimeStopping(parentSignal)) {
      throw createTimeoutError(timeoutMs);
    }
    if (isRuntimeStopping(parentSignal)) {
      throw createAbortError('Request aborted during runtime shutdown');
    }
    throw err;
  } finally {
    cleanup();
  }
}

function isValidKlineRow(r: unknown): r is Array<string | number> {
  if (!Array.isArray(r) || r.length < 6) return false;
  const ts = Number(r[0]);
  const open = Number(r[1]);
  const high = Number(r[2]);
  const low = Number(r[3]);
  const close = Number(r[4]);
  const vol = Number(r[5]);
  return (
    isFinitePos(ts) &&
    isFinitePos(open) &&
    isFinitePos(high) &&
    isFinitePos(low) &&
    isFinitePos(close) &&
    high >= low &&
    isFiniteNonNeg(vol)
  );
}

function hasMonotonicKlineTimestamps(rows: Array<Array<string | number>>): boolean {
  for (let i = 1; i < rows.length; i++) {
    if (Number(rows[i][0]) <= Number(rows[i - 1][0])) return false;
  }
  return true;
}

async function fetchBinanceKlines(
  interval: Timeframe,
  limit = 250,
  symbol = SYMBOL,
  parentSignal?: AbortSignal
): Promise<RawCandle[]> {
  let lastError: unknown;
  const timeoutMs = resolveRequestTimeoutMs(8000);
  for (const base of BINANCE_BASES) {
    if (isRuntimeStopping(parentSignal)) {
      throw createAbortError('Klines fetch aborted');
    }
    try {
      const url = `${base}/api/v3/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
      const rows = await fetchJsonWithTimeout(url, timeoutMs, parentSignal);
      if (
        !Array.isArray(rows) ||
        rows.length < 3 ||
        !rows.every(isValidKlineRow) ||
        !hasMonotonicKlineTimestamps(rows)
      ) {
        throw new Error(`Invalid Binance klines payload for ${symbol} ${interval}`);
      }
      const intervalMs = timeframeToMs(interval);
      return rows.map((r) => {
        const openTime = Number(r[0]);
        const closeTime = isFinitePos(r[6]) ? Number(r[6]) : openTime + intervalMs - 1;
        const hasTakerFlow = isFiniteNonNeg(r[9]) && isFiniteNonNeg(r[10]);
        return {
          timestamp: openTime,
          closeTime,
          open: Number(r[1]),
          high: Number(r[2]),
          low: Number(r[3]),
          close: Number(r[4]),
          volume: Number(r[5]),
          quoteVolume: isFiniteNonNeg(r[7]) ? Number(r[7]) : Number(r[5]) * Number(r[4]),
          takerBuyBaseVolume: isFiniteNonNeg(r[9]) ? Number(r[9]) : undefined,
          takerBuyQuoteVolume: isFiniteNonNeg(r[10]) ? Number(r[10]) : undefined,
          hasTakerFlow,
          provider: 'BINANCE' as const,
        };
      });
    } catch (err) {
      if (isCancellationAbort(err, parentSignal)) {
        throw err;
      }
      lastError = err;
    }
  }

  if (isRuntimeStopping(parentSignal)) {
    throw createAbortError('Klines fallback fetch aborted');
  }

  try {
    const endpoint =
      interval === '15m'
        ? 'histominute'
        : interval === '1d'
          ? 'histoday'
          : 'histohour';
    const aggregate = interval === '15m' ? 15 : interval === '4h' ? 4 : 1;
    const fsym = symbol.replace('USDT', '');
    const ccUrl = `https://min-api.cryptocompare.com/data/v2/${endpoint}?fsym=${fsym}&tsym=USDT&limit=${limit}&aggregate=${aggregate}`;
    const ccJson = (await fetchJsonWithTimeout(ccUrl, timeoutMs, parentSignal)) as {
      Data?: { Data?: Array<{ time: number; open: number; high: number; low: number; close: number; volumefrom: number }> };
    };
    const items = ccJson?.Data?.Data;
    if (
      Array.isArray(items) &&
      items.length > 50 &&
      items.every(
        (d, idx) =>
          isPlainObject(d) &&
          isFinitePos(d.time) &&
          (idx === 0 || Number(d.time) > Number(items[idx - 1].time)) &&
          isFinitePos(d.open) &&
          isFinitePos(d.high) &&
          isFinitePos(d.low) &&
          isFinitePos(d.close) &&
          Number(d.high) >= Number(d.low) &&
          isFiniteNonNeg(d.volumefrom)
      )
    ) {
      const intervalMs = timeframeToMs(interval);
      return items.map((d) => {
        const openTime = Number(d.time) * 1000;
        return {
          timestamp: openTime,
          closeTime: openTime + intervalMs - 1,
          open: Number(d.open),
          high: Number(d.high),
          low: Number(d.low),
          close: Number(d.close),
          volume: Number(d.volumefrom),
          hasTakerFlow: false,
          provider: 'CRYPTOCOMPARE' as const,
        };
      });
    }
    throw new Error(`Invalid CryptoCompare klines payload for ${symbol} ${interval}`);
  } catch (fallbackErr) {
    if (isCancellationAbort(fallbackErr, parentSignal)) {
      throw fallbackErr;
    }
    lastError = fallbackErr;
  }

  throw lastError instanceof Error ? lastError : new Error(`Failed to fetch ${symbol} klines`);
}

async function safeFetchJson<T>(
  url: string,
  fallback: T,
  timeoutMs = 7000,
  parentSignal?: AbortSignal
): Promise<T> {
  if (isRuntimeStopping(parentSignal)) {
    throw createAbortError('Request aborted before start');
  }
  const effectiveTimeoutMs = resolveRequestTimeoutMs(timeoutMs);
  try {
    return (await fetchJsonWithTimeout(url, effectiveTimeoutMs, parentSignal)) as T;
  } catch (err) {
    if (isCancellationAbort(err, parentSignal)) {
      throw err;
    }
    return fallback;
  }
}

interface EndpointFetchResult<T> {
  ok: boolean;
  status: 'AVAILABLE' | 'MISSING' | 'INVALID';
  data: T;
  fetchedAt: number | null;
  detail?: string;
}

async function safeFetchValidated<T>(
  url: string,
  validate: (raw: unknown) => raw is T,
  fallback: T,
  timeoutMs = 7000,
  parentSignal?: AbortSignal
): Promise<EndpointFetchResult<T>> {
  if (isRuntimeStopping(parentSignal)) {
    throw createAbortError('Request aborted before start');
  }
  const effectiveTimeoutMs = resolveRequestTimeoutMs(timeoutMs);
  try {
    const raw = await fetchJsonWithTimeout(url, effectiveTimeoutMs, parentSignal);
    if (!validate(raw)) {
      return {
        ok: false,
        status: 'INVALID',
        data: fallback,
        fetchedAt: null,
        detail: `Invalid payload schema from ${url}`,
      };
    }
    return {
      ok: true,
      status: 'AVAILABLE',
      data: raw,
      fetchedAt: Date.now(),
    };
  } catch (err) {
    if (isCancellationAbort(err, parentSignal)) {
      throw err;
    }
    return {
      ok: false,
      status: 'MISSING',
      data: fallback,
      fetchedAt: null,
      detail: err instanceof Error ? err.message : `Fetch failed for ${url}`,
    };
  }
}

async function fetchSpotValidated<T>(
  pathAndQuery: string,
  validate: (raw: unknown) => raw is T,
  fallback: T,
  timeoutMs = 7000,
  parentSignal?: AbortSignal
): Promise<EndpointFetchResult<T>> {
  let lastResult: EndpointFetchResult<T> = {
    ok: false,
    status: 'MISSING',
    data: fallback,
    fetchedAt: null,
    detail: `No response for ${pathAndQuery}`,
  };
  for (const base of BINANCE_BASES) {
    if (isRuntimeStopping(parentSignal)) {
      throw createAbortError('Spot fetch aborted');
    }
    const res = await safeFetchValidated(`${base}${pathAndQuery}`, validate, fallback, timeoutMs, parentSignal);
    if (res.ok) return res;
    lastResult = res;
  }
  return lastResult;
}

function isBookLevelValid(level: unknown): level is [string, string] {
  return Array.isArray(level) && level.length >= 2 && isFinitePos(level[0]) && isFiniteNonNeg(level[1]);
}

function isDepthPayload(
  raw: unknown
): raw is { bids: [string, string][]; asks: [string, string][]; E?: number; T?: number } {
  return (
    isPlainObject(raw) &&
    Array.isArray(raw.bids) &&
    Array.isArray(raw.asks) &&
    (raw.bids.length > 0 || raw.asks.length > 0) &&
    raw.bids.every(isBookLevelValid) &&
    raw.asks.every(isBookLevelValid)
  );
}

function isAggTradeList(raw: unknown): raw is Array<{ p: string; q: string; m: boolean; T?: number }> {
  return (
    Array.isArray(raw) &&
    raw.every(
      (t) =>
        isPlainObject(t) &&
        isFinitePos(t.p) &&
        isFiniteNonNeg(t.q) &&
        typeof t.m === 'boolean'
    )
  );
}

function isSourceReady(health: SourceHealth): boolean {
  return health.status === 'AVAILABLE' && health.observed && health.validationOk && !health.isStale;
}

function isObservedActive(health: SourceHealth | undefined): boolean {
  return Boolean(health && health.observed && !health.isStale && health.status !== 'STALE');
}

function withDynamicCacheAge(health: SourceHealth, now: number): SourceHealth {
  if (health.fetchedAt === null) {
    return health;
  }
  const age = Math.max(0, now - health.fetchedAt);
  if (!health.observed) {
    return {
      ...health,
      cacheAgeMs: age,
    };
  }
  const maxStaleMs = resolveMaxCacheStaleMs();
  const isStale = health.isStale || age > maxStaleMs;
  if (health.status === 'AVAILABLE' || health.status === 'DEGRADED' || health.status === 'STALE') {
    return {
      ...health,
      cacheAgeMs: age,
      isStale,
      status: isStale ? 'STALE' : health.status,
      observed: isStale ? false : health.observed,
    };
  }
  return {
    ...health,
    cacheAgeMs: age,
    isStale,
    observed: isStale ? false : health.observed,
  };
}

interface FuturesAndFlowSnapshot {
  ts: number;
  ethPrice: number;
  ethChange15mPct: number;
  ethChange1hPct: number;
  ethChange24hPct: number;
  btcChange1hPct: number;
  btcChange24hPct: number;
  oiZec: number;
  oiUsd: number;
  oiChange15mPct: number;
  oiChange1hPct: number;
  oiChange4hPct: number;
  oiChange24hPct: number;
  fundingRatePct: number;
  markPrice: number;
  futuresVolume24hUsd: number;
  futuresCvd15mUsd: number;
  futuresCvd4hUsd: number;
  futuresCvd15mLatestClosedTs: number | null;
  futuresCvdClosedWindowTimestamps: number[];
  takerBuySellRatio: number;
  topTraderLongShortRatio: number;
  globalAccountLongShortRatio: number;
  largeBuyCount: number;
  largeSellCount: number;
  whaleBuyUsd: number;
  whaleSellUsd: number;
  nearestBidWall: { price: number; notionalUsd: number } | null;
  nearestAskWall: { price: number; notionalUsd: number } | null;
  orderbookImbalancePct: number;
  spotOrderbookImbalancePct: number;
  spotTradesObserved: boolean;
  futTradesObserved: boolean;
  spotDepthObserved: boolean;
  futuresDepthObserved: boolean;
  health: FuturesAndFlowHealthMap;
}

interface CachedFlowSubParts {
  spotTrades: { largeBuyCount: number; largeSellCount: number; whaleBuyUsd: number; whaleSellUsd: number } | null;
  futTrades: { largeBuyCount: number; largeSellCount: number; whaleBuyUsd: number; whaleSellUsd: number } | null;
  spotDepth: { bids: [string, string][]; asks: [string, string][] } | null;
  futDepth: { bids: [string, string][]; asks: [string, string][] } | null;
}

let cachedBtcContext: BtcContextData | null = null;
let cachedFlowContext: FuturesAndFlowSnapshot | null = null;
let cachedFlowParts: CachedFlowSubParts = {
  spotTrades: null,
  futTrades: null,
  spotDepth: null,
  futDepth: null,
};

function resolveCachedOrFailedGroupHealth(params: {
  liveOk: boolean;
  liveStatus: 'AVAILABLE' | 'MISSING' | 'INVALID';
  liveDetail?: string;
  liveSourceTimestamp?: number | null;
  liveSourceStale?: boolean;
  liveSourceStaleDetail?: string;
  provider?: string;
  prevHealth?: SourceHealth;
  now: number;
}): { health: SourceHealth; usePrevValues: boolean } {
  const {
    liveOk,
    liveStatus,
    liveDetail,
    liveSourceTimestamp,
    liveSourceStale,
    liveSourceStaleDetail,
    provider,
    prevHealth,
    now,
  } = params;
  if (liveOk && liveSourceStale) {
    return {
      usePrevValues: false,
      health: makeSourceHealth({
        status: 'STALE',
        observed: false,
        sourceTimestamp: liveSourceTimestamp ?? null,
        fetchedAt: now,
        cacheAgeMs: 0,
        isStale: true,
        validationOk: true,
        provider,
        detail: liveSourceStaleDetail || 'Upstream sourceTimestamp exceeded staleness threshold',
      }),
    };
  }
  if (liveOk) {
    return {
      usePrevValues: false,
      health: makeSourceHealth({
        status: 'AVAILABLE',
        observed: true,
        sourceTimestamp: liveSourceTimestamp ?? null,
        fetchedAt: now,
        cacheAgeMs: 0,
        isStale: false,
        validationOk: true,
        provider,
      }),
    };
  }

  if (prevHealth && (prevHealth.observed || prevHealth.status === 'STALE') && prevHealth.fetchedAt !== null) {
    const cacheAgeMs = Math.max(0, now - prevHealth.fetchedAt);
    const isStale = prevHealth.status === 'STALE' || prevHealth.isStale || cacheAgeMs > resolveMaxCacheStaleMs();
    if (isStale) {
      return {
        usePrevValues: false,
        health: makeSourceHealth({
          status: 'STALE',
          observed: false,
          sourceTimestamp: prevHealth.sourceTimestamp,
          fetchedAt: prevHealth.fetchedAt,
          cacheAgeMs,
          isStale: true,
          validationOk: prevHealth.validationOk,
          provider: prevHealth.provider ?? provider,
          detail: liveDetail || 'Cached snapshot exceeded max staleness threshold',
        }),
      };
    }
    return {
      usePrevValues: true,
      health: makeSourceHealth({
        status: 'DEGRADED',
        observed: true,
        sourceTimestamp: prevHealth.sourceTimestamp,
        fetchedAt: prevHealth.fetchedAt,
        cacheAgeMs,
        isStale: false,
        validationOk: true,
        provider: prevHealth.provider ?? provider,
        detail: liveDetail || 'Using previous cached snapshot after upstream failure',
      }),
    };
  }

  return {
    usePrevValues: false,
    health: makeSourceHealth({
      status: liveStatus === 'INVALID' ? 'INVALID' : 'MISSING',
      observed: false,
      sourceTimestamp: null,
      fetchedAt: null,
      cacheAgeMs: null,
      isStale: false,
      validationOk: false,
      provider,
      detail: liveDetail || 'Upstream source unavailable',
    }),
  };
}

async function fetchFuturesAndFlowSnapshot(
  lastPrice: number,
  parentSignal?: AbortSignal,
  expectedClosed15mTs?: number | null,
  evalNow?: number
): Promise<FuturesAndFlowSnapshot> {
  if (isRuntimeStopping(parentSignal)) {
    throw createAbortError('Flow snapshot fetch aborted');
  }

  const now = evalNow ?? Date.now();
  const effectiveTtl = Math.min(CACHE_TTL_MS, resolveMaxCacheStaleMs());
  const same15mBucket =
    cachedFlowContext !== null &&
    Math.floor(now / 900_000) === Math.floor(cachedFlowContext.ts / 900_000);
  const matchesExpectedSpot15m =
    !expectedClosed15mTs ||
    cachedFlowContext?.futuresCvd15mLatestClosedTs === expectedClosed15mTs;
  const cachedAgedHealth = cachedFlowContext
    ? {
        openInterest: withDynamicCacheAge(cachedFlowContext.health.openInterest, now),
        futuresCvd: withDynamicCacheAge(cachedFlowContext.health.futuresCvd, now),
        fundingAndMark: withDynamicCacheAge(cachedFlowContext.health.fundingAndMark, now),
        futuresDepth: withDynamicCacheAge(cachedFlowContext.health.futuresDepth, now),
        takerRatio: withDynamicCacheAge(cachedFlowContext.health.takerRatio, now),
        topLsRatio: withDynamicCacheAge(cachedFlowContext.health.topLsRatio, now),
        globalLsRatio: withDynamicCacheAge(cachedFlowContext.health.globalLsRatio, now),
        futuresTicker24h: withDynamicCacheAge(cachedFlowContext.health.futuresTicker24h, now),
        spotFlowAndWhales: withDynamicCacheAge(cachedFlowContext.health.spotFlowAndWhales, now),
        spotTrades: withDynamicCacheAge(cachedFlowContext.health.spotTrades, now),
        spotDepth: withDynamicCacheAge(cachedFlowContext.health.spotDepth, now),
        futuresTrades: withDynamicCacheAge(cachedFlowContext.health.futuresTrades, now),
        relativeStrength: withDynamicCacheAge(cachedFlowContext.health.relativeStrength, now),
      }
    : null;
  const anyPreviouslyObservedExpired = cachedFlowContext && cachedAgedHealth
    ? (Object.keys(cachedFlowContext.health) as Array<keyof FuturesAndFlowHealthMap>).some(
        (key) => cachedFlowContext!.health[key].observed && cachedAgedHealth[key].isStale
      )
    : false;
  if (
    cachedFlowContext &&
    cachedAgedHealth &&
    !anyPreviouslyObservedExpired &&
    now - cachedFlowContext.ts < effectiveTtl &&
    same15mBucket &&
    matchesExpectedSpot15m &&
    isSourceReady(cachedAgedHealth.openInterest) &&
    isSourceReady(cachedAgedHealth.futuresCvd) &&
    isSourceReady(cachedAgedHealth.fundingAndMark) &&
    isSourceReady(cachedAgedHealth.futuresDepth)
  ) {
    return {
      ...cachedFlowContext,
      health: cachedAgedHealth,
    };
  }

  if (inFlightFlowPromise) {
    return inFlightFlowPromise;
  }

  const runFetch = (async (): Promise<FuturesAndFlowSnapshot> => {
    const fetchTime = now;
    const [
      oiSpotRes,
      oiHistRes,
      takerRatioRes,
      topLsRes,
      globalLsRes,
      futTickerRes,
      premIdxRes,
      futKlinesRes,
      spotTradesRes,
      futTradesRes,
      spotDepthRes,
      futDepthRes,
      btcTickerRes,
      ethTickerRes,
      btc1hKlinesRes,
      eth15mKlinesRes,
      eth1hKlinesRes,
    ] = await Promise.all([
      safeFetchValidated<{ openInterest: string; time?: number }>(
        `https://fapi.binance.com/fapi/v1/openInterest?symbol=${SYMBOL}`,
        (raw): raw is { openInterest: string; time?: number } =>
          isPlainObject(raw) && isFiniteNonNeg(raw.openInterest),
        { openInterest: '0' },
        7000,
        parentSignal
      ),
      safeFetchValidated<Array<{ sumOpenInterest: string; sumOpenInterestValue: string; timestamp: number }>>(
        `https://fapi.binance.com/futures/data/openInterestHist?symbol=${SYMBOL}&period=15m&limit=96`,
        (raw): raw is Array<{ sumOpenInterest: string; sumOpenInterestValue: string; timestamp: number }> =>
          Array.isArray(raw) &&
          raw.length >= 2 &&
          raw.every(
            (x) =>
              isPlainObject(x) &&
              isFiniteNonNeg(x.sumOpenInterest) &&
              isFiniteNonNeg(x.sumOpenInterestValue) &&
              isFinitePos(x.timestamp)
          ),
        [],
        7000,
        parentSignal
      ),
      safeFetchValidated<Array<{ buySellRatio: string; buyVol?: string; sellVol?: string; timestamp?: number }>>(
        `https://fapi.binance.com/futures/data/takerlongshortRatio?symbol=${SYMBOL}&period=15m&limit=12`,
        (raw): raw is Array<{ buySellRatio: string; buyVol?: string; sellVol?: string; timestamp?: number }> =>
          Array.isArray(raw) &&
          raw.length >= 1 &&
          raw.every((x) => isPlainObject(x) && isFiniteNonNeg(x.buySellRatio)),
        [],
        7000,
        parentSignal
      ),
      safeFetchValidated<Array<{ longShortRatio: string; timestamp?: number }>>(
        `https://fapi.binance.com/futures/data/topLongShortPositionRatio?symbol=${SYMBOL}&period=15m&limit=4`,
        (raw): raw is Array<{ longShortRatio: string; timestamp?: number }> =>
          Array.isArray(raw) &&
          raw.length >= 1 &&
          raw.every((x) => isPlainObject(x) && isFiniteNonNeg(x.longShortRatio)),
        [],
        7000,
        parentSignal
      ),
      safeFetchValidated<Array<{ longShortRatio: string; timestamp?: number }>>(
        `https://fapi.binance.com/futures/data/globalLongShortAccountRatio?symbol=${SYMBOL}&period=15m&limit=4`,
        (raw): raw is Array<{ longShortRatio: string; timestamp?: number }> =>
          Array.isArray(raw) &&
          raw.length >= 1 &&
          raw.every((x) => isPlainObject(x) && isFiniteNonNeg(x.longShortRatio)),
        [],
        7000,
        parentSignal
      ),
      safeFetchValidated<{ quoteVolume: string; closeTime?: number }>(
        `https://fapi.binance.com/fapi/v1/ticker/24hr?symbol=${SYMBOL}`,
        (raw): raw is { quoteVolume: string; closeTime?: number } =>
          isPlainObject(raw) && isFiniteNonNeg(raw.quoteVolume),
        { quoteVolume: '0' },
        7000,
        parentSignal
      ),
      safeFetchValidated<{ lastFundingRate: string; markPrice: string; time?: number }>(
        `https://fapi.binance.com/fapi/v1/premiumIndex?symbol=${SYMBOL}`,
        (raw): raw is { lastFundingRate: string; markPrice: string; time?: number } =>
          isPlainObject(raw) && isFiniteNum(raw.lastFundingRate) && isFinitePos(raw.markPrice),
        { lastFundingRate: '0', markPrice: '0' },
        7000,
        parentSignal
      ),
      safeFetchValidated<Array<Array<string | number>>>(
        `https://fapi.binance.com/fapi/v1/klines?symbol=${SYMBOL}&interval=15m&limit=20`,
        (raw): raw is Array<Array<string | number>> =>
          Array.isArray(raw) &&
          raw.length >= 2 &&
          raw.every((r) => isValidKlineRow(r) && isFiniteNonNeg(r[7]) && isFiniteNonNeg(r[10])) &&
          hasMonotonicKlineTimestamps(raw),
        [],
        7000,
        parentSignal
      ),
      fetchSpotValidated<Array<{ p: string; q: string; m: boolean; T?: number }>>(
        `/api/v3/aggTrades?symbol=${SYMBOL}&limit=150`,
        isAggTradeList,
        [],
        7000,
        parentSignal
      ),
      safeFetchValidated<Array<{ p: string; q: string; m: boolean; T?: number }>>(
        `https://fapi.binance.com/fapi/v1/aggTrades?symbol=${SYMBOL}&limit=150`,
        isAggTradeList,
        [],
        7000,
        parentSignal
      ),
      fetchSpotValidated<{ bids: [string, string][]; asks: [string, string][]; E?: number; T?: number }>(
        `/api/v3/depth?symbol=${SYMBOL}&limit=50`,
        isDepthPayload,
        { bids: [], asks: [] },
        7000,
        parentSignal
      ),
      safeFetchValidated<{ bids: [string, string][]; asks: [string, string][]; E?: number; T?: number }>(
        `https://fapi.binance.com/fapi/v1/depth?symbol=${SYMBOL}&limit=50`,
        isDepthPayload,
        { bids: [], asks: [] },
        7000,
        parentSignal
      ),
      fetchSpotValidated<{ priceChangePercent: string; closeTime?: number }>(
        `/api/v3/ticker/24hr?symbol=BTCUSDT`,
        (raw): raw is { priceChangePercent: string; closeTime?: number } =>
          isPlainObject(raw) && isFiniteNum(raw.priceChangePercent),
        { priceChangePercent: '0' },
        7000,
        parentSignal
      ),
      fetchSpotValidated<{ lastPrice: string; priceChangePercent: string; closeTime?: number }>(
        `/api/v3/ticker/24hr?symbol=ETHUSDT`,
        (raw): raw is { lastPrice: string; priceChangePercent: string; closeTime?: number } =>
          isPlainObject(raw) && isFinitePos(raw.lastPrice) && isFiniteNum(raw.priceChangePercent),
        { lastPrice: '0', priceChangePercent: '0' },
        7000,
        parentSignal
      ),
      fetchSpotValidated<Array<Array<string | number>>>(
        `/api/v3/klines?symbol=BTCUSDT&interval=1h&limit=4`,
        (raw): raw is Array<Array<string | number>> =>
          Array.isArray(raw) && raw.length >= 3 && raw.every(isValidKlineRow),
        [],
        7000,
        parentSignal
      ),
      fetchSpotValidated<Array<Array<string | number>>>(
        `/api/v3/klines?symbol=ETHUSDT&interval=15m&limit=4`,
        (raw): raw is Array<Array<string | number>> =>
          Array.isArray(raw) && raw.length >= 3 && raw.every(isValidKlineRow),
        [],
        7000,
        parentSignal
      ),
      fetchSpotValidated<Array<Array<string | number>>>(
        `/api/v3/klines?symbol=ETHUSDT&interval=1h&limit=4`,
        (raw): raw is Array<Array<string | number>> =>
          Array.isArray(raw) && raw.length >= 3 && raw.every(isValidKlineRow),
        [],
        7000,
        parentSignal
      ),
    ]);

    if (isRuntimeStopping(parentSignal)) {
      throw createAbortError('Flow snapshot aborted before cache write');
    }

    const prev = cachedFlowContext;
    const maxSourceLag = resolveMaxCacheStaleMs();

    // 1. Open Interest group (requires both openInterest and openInterestHist)
    const oiOk = oiSpotRes.ok && oiHistRes.ok;
    const oiFailStatus = oiSpotRes.status === 'INVALID' || oiHistRes.status === 'INVALID' ? 'INVALID' : 'MISSING';
    const oiFailDetail = [oiSpotRes.detail, oiHistRes.detail].filter(Boolean).join('; ');
    const oiLatestHist = oiHistRes.data[oiHistRes.data.length - 1];
    const oiSpotTime = oiSpotRes.ok && isFinitePos(oiSpotRes.data.time) ? Number(oiSpotRes.data.time) : null;
    const oiHistTs = oiOk && isFinitePos(oiLatestHist?.timestamp) ? Number(oiLatestHist.timestamp) : null;
    const oiSourceTs = oiSpotTime ?? oiHistTs;
    const oiSpotTimeStale = oiSpotTime !== null && fetchTime - oiSpotTime > maxSourceLag;
    const oiHistTsStale =
      oiHistTs !== null && fetchTime - (oiHistTs + 900_000 - 1) > 900_000 + maxSourceLag;
    const oiSourceStale = oiOk && (oiSpotTimeStale || oiHistTsStale);
    const oiGroup = resolveCachedOrFailedGroupHealth({
      liveOk: oiOk,
      liveStatus: oiOk ? 'AVAILABLE' : oiFailStatus,
      liveDetail: oiFailDetail,
      liveSourceTimestamp: oiSourceTs,
      liveSourceStale: oiSourceStale,
      liveSourceStaleDetail: oiSpotTimeStale
        ? `Open Interest live timestamp is stale (${Math.round((fetchTime - (oiSpotTime ?? fetchTime)) / 1000)}s old)`
        : 'Open Interest history timestamp exceeded 15m freshness bound',
      provider: 'BINANCE_FUTURES',
      prevHealth: prev?.health.openInterest,
      now: fetchTime,
    });

    // 2. Funding & Mark Price group
    const premOk = premIdxRes.ok;
    const premTs = premOk && isFinitePos(premIdxRes.data.time) ? Number(premIdxRes.data.time) : null;
    const premStale = premOk && premTs !== null && fetchTime - premTs > maxSourceLag;
    const fundingGroup = resolveCachedOrFailedGroupHealth({
      liveOk: premOk,
      liveStatus: premIdxRes.status,
      liveDetail: premIdxRes.detail,
      liveSourceTimestamp: premTs,
      liveSourceStale: premStale,
      liveSourceStaleDetail: `Funding & Mark Price timestamp is stale (${Math.round((fetchTime - (premTs ?? fetchTime)) / 1000)}s old)`,
      provider: 'BINANCE_FUTURES',
      prevHealth: prev?.health.fundingAndMark,
      now: fetchTime,
    });

    // 3. Futures CVD group (confirmed closed candles only; check latest closed candle closeTime freshness)
    const closedFutRows = futKlinesRes.ok
      ? extractConfirmedClosedKlineRows(futKlinesRes.data, '15m', fetchTime)
      : [];
    const futHasClosed = futKlinesRes.ok && closedFutRows.length >= 1;
    const latestClosedFutRow = futHasClosed ? closedFutRows[closedFutRows.length - 1] : null;
    const latestFutClosedOpenTs = latestClosedFutRow ? Number(latestClosedFutRow[0]) : null;
    const latestFutClosedCloseTs = latestClosedFutRow
      ? isFinitePos(latestClosedFutRow[6])
        ? Number(latestClosedFutRow[6])
        : Number(latestClosedFutRow[0]) + 900_000 - 1
      : null;
    const futCvdSourceStale =
      futHasClosed &&
      latestFutClosedCloseTs !== null &&
      fetchTime - latestFutClosedCloseTs > 900_000 + maxSourceLag;
    const futCvdLiveOk = futHasClosed;
    const futCvdGroup = resolveCachedOrFailedGroupHealth({
      liveOk: futCvdLiveOk,
      liveStatus: futKlinesRes.ok && !futHasClosed ? 'INVALID' : futKlinesRes.status,
      liveDetail:
        futKlinesRes.ok && !futHasClosed
          ? 'Futures klines contained no confirmed closed candles'
          : futKlinesRes.detail,
      liveSourceTimestamp: latestFutClosedCloseTs,
      liveSourceStale: futCvdSourceStale,
      liveSourceStaleDetail: 'Futures 15m klines latest closed candle exceeded freshness bound',
      provider: 'BINANCE_FUTURES',
      prevHealth: prev?.health.futuresCvd,
      now: fetchTime,
    });
    const futCvdFreshActive = futCvdLiveOk && !futCvdSourceStale;

    // 4. Futures Depth group
    const futDepthOk = futDepthRes.ok;
    const futDepthTs = futDepthOk
      ? isFinitePos(futDepthRes.data.T)
        ? Number(futDepthRes.data.T)
        : isFinitePos(futDepthRes.data.E)
          ? Number(futDepthRes.data.E)
          : null
      : null;
    const futDepthStale = futDepthOk && futDepthTs !== null && fetchTime - futDepthTs > maxSourceLag;
    const futDepthGroup = resolveCachedOrFailedGroupHealth({
      liveOk: futDepthOk,
      liveStatus: futDepthRes.status,
      liveDetail: futDepthRes.detail,
      liveSourceTimestamp: futDepthTs,
      liveSourceStale: futDepthStale,
      liveSourceStaleDetail: 'Futures depth timestamp exceeded staleness threshold',
      provider: 'BINANCE_FUTURES',
      prevHealth: prev?.health.futuresDepth,
      now: fetchTime,
    });

    // 5. Optional Futures Sentiment / Ticker groups
    const takerLatest = takerRatioRes.ok ? takerRatioRes.data[takerRatioRes.data.length - 1] : undefined;
    const takerTs = takerLatest && isFinitePos(takerLatest.timestamp) ? Number(takerLatest.timestamp) : null;
    const takerStale =
      takerRatioRes.ok && takerTs !== null && fetchTime - (takerTs + 900_000 - 1) > 900_000 + maxSourceLag;
    const takerGroup = resolveCachedOrFailedGroupHealth({
      liveOk: takerRatioRes.ok,
      liveStatus: takerRatioRes.status,
      liveDetail: takerRatioRes.detail,
      liveSourceTimestamp: takerTs,
      liveSourceStale: takerStale,
      liveSourceStaleDetail: 'Taker ratio timestamp exceeded 15m freshness bound',
      provider: 'BINANCE_FUTURES',
      prevHealth: prev?.health.takerRatio,
      now: fetchTime,
    });
    const topLsLatest = topLsRes.ok ? topLsRes.data[topLsRes.data.length - 1] : undefined;
    const topLsTs = topLsLatest && isFinitePos(topLsLatest.timestamp) ? Number(topLsLatest.timestamp) : null;
    const topLsStale =
      topLsRes.ok && topLsTs !== null && fetchTime - (topLsTs + 900_000 - 1) > 900_000 + maxSourceLag;
    const topLsGroup = resolveCachedOrFailedGroupHealth({
      liveOk: topLsRes.ok,
      liveStatus: topLsRes.status,
      liveDetail: topLsRes.detail,
      liveSourceTimestamp: topLsTs,
      liveSourceStale: topLsStale,
      liveSourceStaleDetail: 'Top trader L/S timestamp exceeded 15m freshness bound',
      provider: 'BINANCE_FUTURES',
      prevHealth: prev?.health.topLsRatio,
      now: fetchTime,
    });
    const globalLsLatest = globalLsRes.ok ? globalLsRes.data[globalLsRes.data.length - 1] : undefined;
    const globalLsTs =
      globalLsLatest && isFinitePos(globalLsLatest.timestamp) ? Number(globalLsLatest.timestamp) : null;
    const globalLsStale =
      globalLsRes.ok && globalLsTs !== null && fetchTime - (globalLsTs + 900_000 - 1) > 900_000 + maxSourceLag;
    const globalLsGroup = resolveCachedOrFailedGroupHealth({
      liveOk: globalLsRes.ok,
      liveStatus: globalLsRes.status,
      liveDetail: globalLsRes.detail,
      liveSourceTimestamp: globalLsTs,
      liveSourceStale: globalLsStale,
      liveSourceStaleDetail: 'Global L/S ratio timestamp exceeded 15m freshness bound',
      provider: 'BINANCE_FUTURES',
      prevHealth: prev?.health.globalLsRatio,
      now: fetchTime,
    });
    const futTickerTs =
      futTickerRes.ok && isFinitePos(futTickerRes.data.closeTime)
        ? Number(futTickerRes.data.closeTime)
        : null;
    const futTickerStale =
      futTickerRes.ok && futTickerTs !== null && fetchTime - futTickerTs > maxSourceLag;
    const futTickerGroup = resolveCachedOrFailedGroupHealth({
      liveOk: futTickerRes.ok,
      liveStatus: futTickerRes.status,
      liveDetail: futTickerRes.detail,
      liveSourceTimestamp: futTickerTs,
      liveSourceStale: futTickerStale,
      liveSourceStaleDetail: 'Futures 24h ticker closeTime exceeded staleness threshold',
      provider: 'BINANCE_FUTURES',
      prevHealth: prev?.health.futuresTicker24h,
      now: fetchTime,
    });

    // 6. Independent Optional Spot Trades, Spot Depth, and Futures Trades groups + Aggregate spotFlowAndWhales
    const latestSpotTrade =
      spotTradesRes.ok && spotTradesRes.data.length > 0
        ? spotTradesRes.data[spotTradesRes.data.length - 1]
        : undefined;
    const spotTradesTs =
      latestSpotTrade && isFinitePos(latestSpotTrade.T) ? Number(latestSpotTrade.T) : null;
    const spotTradesStale =
      spotTradesRes.ok && spotTradesTs !== null && fetchTime - spotTradesTs > maxSourceLag;
    const spotTradesGroup = resolveCachedOrFailedGroupHealth({
      liveOk: spotTradesRes.ok,
      liveStatus: spotTradesRes.status,
      liveDetail: spotTradesRes.detail,
      liveSourceTimestamp: spotTradesTs,
      liveSourceStale: spotTradesStale,
      liveSourceStaleDetail: 'Spot aggTrades timestamp exceeded staleness threshold',
      provider: 'BINANCE',
      prevHealth: prev?.health.spotTrades,
      now: fetchTime,
    });

    const spotDepthTs = spotDepthRes.ok
      ? isFinitePos(spotDepthRes.data.T)
        ? Number(spotDepthRes.data.T)
        : isFinitePos(spotDepthRes.data.E)
          ? Number(spotDepthRes.data.E)
          : null
      : null;
    const spotDepthStale =
      spotDepthRes.ok && spotDepthTs !== null && fetchTime - spotDepthTs > maxSourceLag;
    const spotDepthGroup = resolveCachedOrFailedGroupHealth({
      liveOk: spotDepthRes.ok,
      liveStatus: spotDepthRes.status,
      liveDetail: spotDepthRes.detail,
      liveSourceTimestamp: spotDepthTs,
      liveSourceStale: spotDepthStale,
      liveSourceStaleDetail: 'Spot depth timestamp exceeded staleness threshold',
      provider: 'BINANCE',
      prevHealth: prev?.health.spotDepth,
      now: fetchTime,
    });

    const latestFutTrade =
      futTradesRes.ok && futTradesRes.data.length > 0
        ? futTradesRes.data[futTradesRes.data.length - 1]
        : undefined;
    const futTradesTs =
      latestFutTrade && isFinitePos(latestFutTrade.T) ? Number(latestFutTrade.T) : null;
    const futTradesStale =
      futTradesRes.ok && futTradesTs !== null && fetchTime - futTradesTs > maxSourceLag;
    const futTradesGroup = resolveCachedOrFailedGroupHealth({
      liveOk: futTradesRes.ok,
      liveStatus: futTradesRes.status,
      liveDetail: futTradesRes.detail,
      liveSourceTimestamp: futTradesTs,
      liveSourceStale: futTradesStale,
      liveSourceStaleDetail: 'Futures aggTrades timestamp exceeded staleness threshold',
      provider: 'BINANCE_FUTURES',
      prevHealth: prev?.health.futuresTrades,
      now: fetchTime,
    });

    const tH = spotTradesGroup.health;
    const dH = spotDepthGroup.health;
    const spotFlowDetailParts = [tH.detail, dH.detail].filter(Boolean);
    const spotFlowAggregatedHealth: SourceHealth = (() => {
      if (tH.status === 'STALE' || dH.status === 'STALE') {
        const staleTs = dH.status === 'STALE' ? dH.sourceTimestamp : tH.sourceTimestamp;
        const staleFetchedAt =
          dH.status === 'STALE'
            ? dH.fetchedAt
            : tH.status === 'STALE'
              ? tH.fetchedAt
              : fetchTime;
        const staleAge = Math.max(tH.cacheAgeMs ?? 0, dH.cacheAgeMs ?? 0);
        return makeSourceHealth({
          status: 'STALE',
          observed: false,
          sourceTimestamp: staleTs,
          fetchedAt: staleFetchedAt,
          cacheAgeMs: staleAge,
          isStale: true,
          validationOk: tH.validationOk || dH.validationOk,
          provider: 'BINANCE',
          detail: spotFlowDetailParts.join('; ') || 'Spot flow or depth source exceeded staleness threshold',
        });
      }
      if (tH.status === 'AVAILABLE' && dH.status === 'AVAILABLE') {
        const minFetchedAt =
          tH.fetchedAt !== null && dH.fetchedAt !== null
            ? Math.min(tH.fetchedAt, dH.fetchedAt)
            : (tH.fetchedAt ?? dH.fetchedAt ?? fetchTime);
        return makeSourceHealth({
          status: 'AVAILABLE',
          observed: true,
          sourceTimestamp: tH.sourceTimestamp,
          fetchedAt: minFetchedAt,
          cacheAgeMs: 0,
          isStale: false,
          validationOk: true,
          provider: 'BINANCE',
        });
      }
      if (tH.observed || dH.observed) {
        const activeFetchedAts = [tH.fetchedAt, dH.fetchedAt].filter(
          (v): v is number => v !== null
        );
        const minFetchedAt = activeFetchedAts.length > 0 ? Math.min(...activeFetchedAts) : fetchTime;
        const maxCacheAge = Math.max(tH.cacheAgeMs ?? 0, dH.cacheAgeMs ?? 0);
        return makeSourceHealth({
          status: 'DEGRADED',
          observed: true,
          sourceTimestamp: dH.observed ? (dH.sourceTimestamp ?? tH.sourceTimestamp) : tH.sourceTimestamp,
          fetchedAt: minFetchedAt,
          cacheAgeMs: maxCacheAge,
          isStale: false,
          validationOk: tH.observed || dH.observed,
          provider: 'BINANCE',
          detail:
            spotFlowDetailParts.join('; ') ||
            (!tH.observed
              ? 'Spot aggTrades unavailable; Spot depth active'
              : !dH.observed
                ? 'Spot depth unavailable; Spot aggTrades active'
                : 'Using cached Spot flow/depth snapshot after upstream failure'),
        });
      }
      return makeSourceHealth({
        status: tH.status === 'INVALID' || dH.status === 'INVALID' ? 'INVALID' : 'MISSING',
        observed: false,
        sourceTimestamp: null,
        fetchedAt: null,
        cacheAgeMs: null,
        isStale: false,
        validationOk: false,
        provider: 'BINANCE',
        detail: spotFlowDetailParts.join('; ') || 'Spot aggTrades and depth unavailable',
      });
    })();

    // 7. Optional Relative Strength group
    const closedBtc1h = btc1hKlinesRes.ok
      ? extractConfirmedClosedKlineRows(btc1hKlinesRes.data, '1h', fetchTime)
      : [];
    const closedEth15m = eth15mKlinesRes.ok
      ? extractConfirmedClosedKlineRows(eth15mKlinesRes.data, '15m', fetchTime)
      : [];
    const closedEth1h = eth1hKlinesRes.ok
      ? extractConfirmedClosedKlineRows(eth1hKlinesRes.data, '1h', fetchTime)
      : [];
    const relOk =
      btcTickerRes.ok &&
      ethTickerRes.ok &&
      btc1hKlinesRes.ok &&
      eth15mKlinesRes.ok &&
      eth1hKlinesRes.ok &&
      closedBtc1h.length >= 2 &&
      closedEth15m.length >= 2 &&
      closedEth1h.length >= 2;
    const relAnyInvalid = [btcTickerRes, ethTickerRes, btc1hKlinesRes, eth15mKlinesRes, eth1hKlinesRes]
      .some((r) => r.status === 'INVALID');
    const relDetail = [
      btcTickerRes.detail,
      ethTickerRes.detail,
      btc1hKlinesRes.detail,
      eth15mKlinesRes.detail,
      eth1hKlinesRes.detail,
    ]
      .filter(Boolean)
      .join('; ');
    const latestEth15CloseTs =
      closedEth15m.length > 0
        ? isFinitePos(closedEth15m[closedEth15m.length - 1][6])
          ? Number(closedEth15m[closedEth15m.length - 1][6])
          : Number(closedEth15m[closedEth15m.length - 1][0]) + 900_000 - 1
        : null;
    const latestEth1hCloseTs =
      closedEth1h.length > 0
        ? isFinitePos(closedEth1h[closedEth1h.length - 1][6])
          ? Number(closedEth1h[closedEth1h.length - 1][6])
          : Number(closedEth1h[closedEth1h.length - 1][0]) + 3_600_000 - 1
        : null;
    const latestBtc1hCloseTs =
      closedBtc1h.length > 0
        ? isFinitePos(closedBtc1h[closedBtc1h.length - 1][6])
          ? Number(closedBtc1h[closedBtc1h.length - 1][6])
          : Number(closedBtc1h[closedBtc1h.length - 1][0]) + 3_600_000 - 1
        : null;
    const btcTickerTs =
      btcTickerRes.ok && isFinitePos(btcTickerRes.data.closeTime)
        ? Number(btcTickerRes.data.closeTime)
        : null;
    const ethTickerTs =
      ethTickerRes.ok && isFinitePos(ethTickerRes.data.closeTime)
        ? Number(ethTickerRes.data.closeTime)
        : null;
    const relStale =
      relOk &&
      ((latestEth15CloseTs !== null && fetchTime - latestEth15CloseTs > 900_000 + maxSourceLag) ||
        (latestEth1hCloseTs !== null && fetchTime - latestEth1hCloseTs > 3_600_000 + maxSourceLag) ||
        (latestBtc1hCloseTs !== null && fetchTime - latestBtc1hCloseTs > 3_600_000 + maxSourceLag) ||
        (btcTickerTs !== null && fetchTime - btcTickerTs > maxSourceLag) ||
        (ethTickerTs !== null && fetchTime - ethTickerTs > maxSourceLag));
    const relSourceTs = ethTickerTs ?? btcTickerTs ?? latestEth15CloseTs ?? null;
    const relGroup = resolveCachedOrFailedGroupHealth({
      liveOk: relOk,
      liveStatus: relOk ? 'AVAILABLE' : relAnyInvalid ? 'INVALID' : 'MISSING',
      liveDetail: relDetail,
      liveSourceTimestamp: relSourceTs,
      liveSourceStale: relStale,
      liveSourceStaleDetail: 'Relative strength upstream feed exceeded staleness threshold',
      provider: 'BINANCE',
      prevHealth: prev?.health.relativeStrength,
      now: fetchTime,
    });

    // Compute metrics strictly from live validated fresh data or preserved prior cache
    const premLiveFresh = premOk && !premStale;
    const markPrice = premLiveFresh
      ? Number(Number(premIdxRes.data.markPrice).toFixed(4))
      : fundingGroup.usePrevValues && prev
        ? prev.markPrice
        : 0;
    const fundingRatePct = premLiveFresh
      ? Number((Number(premIdxRes.data.lastFundingRate) * 100).toFixed(4))
      : fundingGroup.usePrevValues && prev
        ? prev.fundingRatePct
        : 0;

    let oiZec = 0;
    let oiUsd = 0;
    let oiChange15mPct = 0;
    let oiChange1hPct = 0;
    let oiChange4hPct = 0;
    let oiChange24hPct = 0;
    if (oiOk && !oiSourceStale) {
      oiZec = Number(Number(oiSpotRes.data.openInterest).toFixed(2));
      const latestHist = oiHistRes.data[oiHistRes.data.length - 1];
      oiUsd = Math.round(Number(latestHist.sumOpenInterestValue));
      const pctChangeFromIdx = (lookbackBars: number) => {
        if (oiHistRes.data.length < 2) return 0;
        const targetIdx = Math.max(0, oiHistRes.data.length - 1 - lookbackBars);
        const baseVal = Number(oiHistRes.data[targetIdx]?.sumOpenInterest || 0);
        const currVal = Number(latestHist?.sumOpenInterest || oiZec || 0);
        return baseVal > 0 ? Number((((currVal - baseVal) / baseVal) * 100).toFixed(2)) : 0;
      };
      oiChange15mPct = pctChangeFromIdx(1);
      oiChange1hPct = pctChangeFromIdx(4);
      oiChange4hPct = pctChangeFromIdx(16);
      oiChange24hPct = pctChangeFromIdx(95);
    } else if (oiGroup.usePrevValues && prev) {
      oiZec = prev.oiZec;
      oiUsd = prev.oiUsd;
      oiChange15mPct = prev.oiChange15mPct;
      oiChange1hPct = prev.oiChange1hPct;
      oiChange4hPct = prev.oiChange4hPct;
      oiChange24hPct = prev.oiChange24hPct;
    }

    let futuresCvd15mUsd = 0;
    let futuresCvd4hUsd = 0;
    let futuresCvd15mLatestClosedTs: number | null = null;
    let futuresCvdClosedWindowTimestamps: number[] = [];
    if (futCvdFreshActive) {
      const calcCvdFromRows = (rows: Array<Array<string | number>>) =>
        rows.reduce((sum, r) => {
          const qVol = Number(r[7] ?? 0);
          const takerBuyQ = Number(r[10] ?? 0);
          const takerSellQ = Math.max(0, qVol - takerBuyQ);
          return sum + (takerBuyQ - takerSellQ);
        }, 0);
      futuresCvd15mUsd = Math.round(closedFutRows.length > 0 ? calcCvdFromRows(closedFutRows.slice(-1)) : 0);
      futuresCvd4hUsd = Math.round(closedFutRows.length > 0 ? calcCvdFromRows(closedFutRows.slice(-16)) : 0);
      futuresCvd15mLatestClosedTs = latestFutClosedOpenTs;
      futuresCvdClosedWindowTimestamps = closedFutRows.slice(-16).map((r) => Number(r[0]));
    } else if (futCvdGroup.usePrevValues && prev) {
      futuresCvd15mUsd = prev.futuresCvd15mUsd;
      futuresCvd4hUsd = prev.futuresCvd4hUsd;
      futuresCvd15mLatestClosedTs = prev.futuresCvd15mLatestClosedTs;
      futuresCvdClosedWindowTimestamps = prev.futuresCvdClosedWindowTimestamps;
    }

    const takerBuySellRatio =
      takerRatioRes.ok && !takerStale
        ? Number(Number(takerRatioRes.data[takerRatioRes.data.length - 1].buySellRatio).toFixed(2))
        : takerGroup.usePrevValues && prev
          ? prev.takerBuySellRatio
          : 1.0;
    const topTraderLongShortRatio =
      topLsRes.ok && !topLsStale
        ? Number(Number(topLsRes.data[topLsRes.data.length - 1].longShortRatio).toFixed(2))
        : topLsGroup.usePrevValues && prev
          ? prev.topTraderLongShortRatio
          : 1.0;
    const globalAccountLongShortRatio =
      globalLsRes.ok && !globalLsStale
        ? Number(Number(globalLsRes.data[globalLsRes.data.length - 1].longShortRatio).toFixed(2))
        : globalLsGroup.usePrevValues && prev
          ? prev.globalAccountLongShortRatio
          : 1.0;
    const futuresVolume24hUsd =
      futTickerRes.ok && !futTickerStale
        ? Math.round(Number(futTickerRes.data.quoteVolume))
        : futTickerGroup.usePrevValues && prev
          ? prev.futuresVolume24hUsd
          : 0;

    // Whale AggTrades ($3,000+ prints across independent fresh/valid-cached Spot & Futures streams)
    const spotTradesFresh = spotTradesRes.ok && !spotTradesStale;
    const futTradesFresh = futTradesRes.ok && !futTradesStale;
    const spotDepthFresh = spotDepthRes.ok && !spotDepthStale;
    const futDepthFresh = futDepthOk && !futDepthStale;

    const calcTradeSummary = (trades: Array<{ p: string; q: string; m: boolean }>) => {
      let buyCount = 0;
      let sellCount = 0;
      let buyUsd = 0;
      let sellUsd = 0;
      for (const t of trades) {
        const notional = Number(t.p) * Number(t.q);
        if (notional >= 3000) {
          if (t.m) {
            sellCount += 1;
            sellUsd += notional;
          } else {
            buyCount += 1;
            buyUsd += notional;
          }
        }
      }
      return {
        largeBuyCount: buyCount,
        largeSellCount: sellCount,
        whaleBuyUsd: buyUsd,
        whaleSellUsd: sellUsd,
      };
    };

    let spotTradeSummary: { largeBuyCount: number; largeSellCount: number; whaleBuyUsd: number; whaleSellUsd: number } | null = null;
    if (spotTradesFresh) {
      spotTradeSummary = calcTradeSummary(spotTradesRes.data);
      cachedFlowParts.spotTrades = spotTradeSummary;
    } else if (!spotTradesStale && spotTradesGroup.usePrevValues && cachedFlowParts.spotTrades) {
      spotTradeSummary = cachedFlowParts.spotTrades;
    } else {
      cachedFlowParts.spotTrades = null;
    }
    const spotTradesObserved = spotTradeSummary !== null;

    let futTradeSummary: { largeBuyCount: number; largeSellCount: number; whaleBuyUsd: number; whaleSellUsd: number } | null = null;
    if (futTradesFresh) {
      futTradeSummary = calcTradeSummary(futTradesRes.data);
      cachedFlowParts.futTrades = futTradeSummary;
    } else if (!futTradesStale && futTradesGroup.usePrevValues && cachedFlowParts.futTrades) {
      futTradeSummary = cachedFlowParts.futTrades;
    } else {
      cachedFlowParts.futTrades = null;
    }
    const futTradesObserved = futTradeSummary !== null;

    const largeBuyCount = (spotTradeSummary?.largeBuyCount ?? 0) + (futTradeSummary?.largeBuyCount ?? 0);
    const largeSellCount = (spotTradeSummary?.largeSellCount ?? 0) + (futTradeSummary?.largeSellCount ?? 0);
    const whaleBuyUsd = Math.round((spotTradeSummary?.whaleBuyUsd ?? 0) + (futTradeSummary?.whaleBuyUsd ?? 0));
    const whaleSellUsd = Math.round((spotTradeSummary?.whaleSellUsd ?? 0) + (futTradeSummary?.whaleSellUsd ?? 0));

    // Orderbook depth walls (within +/- 4% of refPrice; independent Spot and Futures depth streams)
    const refPrice = markPrice > 0 ? markPrice : lastPrice > 0 ? lastPrice : 1;
    let activeSpotDepth: { bids: [string, string][]; asks: [string, string][] } | null = null;
    if (spotDepthFresh) {
      activeSpotDepth = { bids: spotDepthRes.data.bids, asks: spotDepthRes.data.asks };
      cachedFlowParts.spotDepth = activeSpotDepth;
    } else if (!spotDepthStale && spotDepthGroup.usePrevValues && cachedFlowParts.spotDepth) {
      activeSpotDepth = cachedFlowParts.spotDepth;
    } else {
      cachedFlowParts.spotDepth = null;
    }
    const spotDepthObserved = activeSpotDepth !== null;

    let spotOrderbookImbalancePct = 0;
    if (activeSpotDepth) {
      let spotBidUsd = 0;
      let spotAskUsd = 0;
      for (const [pStr, qStr] of activeSpotDepth.bids) {
        const p = Number(pStr);
        const q = Number(qStr);
        if (p >= refPrice * 0.96 && p <= refPrice) spotBidUsd += p * q;
      }
      for (const [pStr, qStr] of activeSpotDepth.asks) {
        const p = Number(pStr);
        const q = Number(qStr);
        if (p <= refPrice * 1.04 && p >= refPrice) spotAskUsd += p * q;
      }
      spotOrderbookImbalancePct =
        spotBidUsd + spotAskUsd > 0
          ? Number((((spotBidUsd - spotAskUsd) / (spotBidUsd + spotAskUsd)) * 100).toFixed(1))
          : 0;
    }

    let activeFutDepth: { bids: [string, string][]; asks: [string, string][] } | null = null;
    if (futDepthFresh) {
      activeFutDepth = { bids: futDepthRes.data.bids, asks: futDepthRes.data.asks };
      cachedFlowParts.futDepth = activeFutDepth;
    } else if (!futDepthStale && futDepthGroup.usePrevValues && cachedFlowParts.futDepth) {
      activeFutDepth = cachedFlowParts.futDepth;
    } else {
      cachedFlowParts.futDepth = null;
    }
    const futuresDepthObserved = activeFutDepth !== null;

    let nearestBidWall: { price: number; notionalUsd: number } | null = null;
    let nearestAskWall: { price: number; notionalUsd: number } | null = null;
    let orderbookImbalancePct = 0;
    if (activeSpotDepth || activeFutDepth) {
      const combinedBids = [
        ...(activeSpotDepth ? activeSpotDepth.bids : []),
        ...(activeFutDepth ? activeFutDepth.bids : []),
      ];
      const combinedAsks = [
        ...(activeSpotDepth ? activeSpotDepth.asks : []),
        ...(activeFutDepth ? activeFutDepth.asks : []),
      ];
      let totalBidUsd = 0;
      let totalAskUsd = 0;
      const bidClusters = new Map<number, number>();
      const askClusters = new Map<number, number>();
      for (const [pStr, qStr] of combinedBids) {
        const p = Number(pStr);
        const q = Number(qStr);
        const usd = p * q;
        if (p >= refPrice * 0.96 && p <= refPrice) {
          totalBidUsd += usd;
          const bucket = Number((Math.round(p * 2) / 2).toFixed(2));
          bidClusters.set(bucket, (bidClusters.get(bucket) ?? 0) + usd);
        }
      }
      for (const [pStr, qStr] of combinedAsks) {
        const p = Number(pStr);
        const q = Number(qStr);
        const usd = p * q;
        if (p <= refPrice * 1.04 && p >= refPrice) {
          totalAskUsd += usd;
          const bucket = Number((Math.round(p * 2) / 2).toFixed(2));
          askClusters.set(bucket, (askClusters.get(bucket) ?? 0) + usd);
        }
      }
      for (const [price, notionalUsd] of bidClusters.entries()) {
        if (!nearestBidWall || notionalUsd > nearestBidWall.notionalUsd) {
          nearestBidWall = { price, notionalUsd: Math.round(notionalUsd) };
        }
      }
      for (const [price, notionalUsd] of askClusters.entries()) {
        if (!nearestAskWall || notionalUsd > nearestAskWall.notionalUsd) {
          nearestAskWall = { price, notionalUsd: Math.round(notionalUsd) };
        }
      }
      orderbookImbalancePct =
        totalBidUsd + totalAskUsd > 0
          ? Number((((totalBidUsd - totalAskUsd) / (totalBidUsd + totalAskUsd)) * 100).toFixed(1))
          : 0;
    }

    const pctChangeKlines = (rows: Array<Array<string | number>>, tf: Timeframe) => {
      const closed = extractConfirmedClosedKlineRows(rows, tf, fetchTime);
      if (closed.length < 2) return 0;
      const prevBar = Number(closed[closed.length - 2][4]);
      const currBar = Number(closed[closed.length - 1][4]);
      return prevBar > 0 ? Number((((currBar - prevBar) / prevBar) * 100).toFixed(2)) : 0;
    };

    const relLiveFresh = relOk && !relStale;
    const ethPrice =
      ethTickerRes.ok && !relStale
        ? Number(Number(ethTickerRes.data.lastPrice).toFixed(2))
        : relGroup.usePrevValues && prev
          ? prev.ethPrice
          : 0;
    const ethChange15mPct = relLiveFresh
      ? pctChangeKlines(eth15mKlinesRes.data, '15m')
      : relGroup.usePrevValues && prev
        ? prev.ethChange15mPct
        : 0;
    const ethChange1hPct = relLiveFresh
      ? pctChangeKlines(eth1hKlinesRes.data, '1h')
      : relGroup.usePrevValues && prev
        ? prev.ethChange1hPct
        : 0;
    const ethChange24hPct =
      ethTickerRes.ok && !relStale
        ? Number(Number(ethTickerRes.data.priceChangePercent).toFixed(2))
        : relGroup.usePrevValues && prev
          ? prev.ethChange24hPct
          : 0;
    const btcChange1hPct = relLiveFresh
      ? pctChangeKlines(btc1hKlinesRes.data, '1h')
      : relGroup.usePrevValues && prev
        ? prev.btcChange1hPct
        : 0;
    const btcChange24hPct =
      btcTickerRes.ok && !relStale
        ? Number(Number(btcTickerRes.data.priceChangePercent).toFixed(2))
        : relGroup.usePrevValues && prev
          ? prev.btcChange24hPct
          : 0;

    if (isRuntimeStopping(parentSignal)) {
      throw createAbortError('Flow snapshot aborted before cache commit');
    }

    const anyLiveSucceeded = [
      oiOk && !oiSourceStale,
      premLiveFresh,
      futCvdFreshActive,
      futDepthFresh,
      takerRatioRes.ok && !takerStale,
      topLsRes.ok && !topLsStale,
      globalLsRes.ok && !globalLsStale,
      futTickerRes.ok && !futTickerStale,
      spotTradesFresh,
      futTradesFresh,
      spotDepthFresh,
      relLiveFresh,
    ].some(Boolean);

    const nextSnapshot: FuturesAndFlowSnapshot = {
      ts: anyLiveSucceeded ? fetchTime : prev ? prev.ts : fetchTime,
      ethPrice,
      ethChange15mPct,
      ethChange1hPct,
      ethChange24hPct,
      btcChange1hPct,
      btcChange24hPct,
      oiZec,
      oiUsd,
      oiChange15mPct,
      oiChange1hPct,
      oiChange4hPct,
      oiChange24hPct,
      fundingRatePct,
      markPrice,
      futuresVolume24hUsd,
      futuresCvd15mUsd,
      futuresCvd4hUsd,
      futuresCvd15mLatestClosedTs,
      futuresCvdClosedWindowTimestamps,
      takerBuySellRatio,
      topTraderLongShortRatio,
      globalAccountLongShortRatio,
      largeBuyCount,
      largeSellCount,
      whaleBuyUsd,
      whaleSellUsd,
      nearestBidWall,
      nearestAskWall,
      orderbookImbalancePct,
      spotOrderbookImbalancePct,
      spotTradesObserved,
      futTradesObserved,
      spotDepthObserved,
      futuresDepthObserved,
      health: {
        openInterest: oiGroup.health,
        futuresCvd: futCvdGroup.health,
        fundingAndMark: fundingGroup.health,
        futuresDepth: futDepthGroup.health,
        takerRatio: takerGroup.health,
        topLsRatio: topLsGroup.health,
        globalLsRatio: globalLsGroup.health,
        futuresTicker24h: futTickerGroup.health,
        spotFlowAndWhales: spotFlowAggregatedHealth,
        spotTrades: spotTradesGroup.health,
        spotDepth: spotDepthGroup.health,
        futuresTrades: futTradesGroup.health,
        relativeStrength: relGroup.health,
      },
    };

    if (anyLiveSucceeded || prev) {
      cachedFlowContext = nextSnapshot;
    }

    return nextSnapshot;
  })();

  inFlightFlowPromise = trackOperation(runFetch);
  try {
    return await inFlightFlowPromise;
  } finally {
    inFlightFlowPromise = null;
  }
}

function areSpotFuturesCvdAligned(
  spotClosed15m: RawCandle[],
  flow: FuturesAndFlowSnapshot
): boolean {
  if (spotClosed15m.length === 0 || flow.futuresCvdClosedWindowTimestamps.length === 0) {
    return false;
  }
  const latestSpotClosedTs = spotClosed15m[spotClosed15m.length - 1]?.timestamp ?? null;
  if (
    latestSpotClosedTs === null ||
    flow.futuresCvd15mLatestClosedTs === null ||
    latestSpotClosedTs !== flow.futuresCvd15mLatestClosedTs
  ) {
    return false;
  }
  const spotWindow = spotClosed15m.slice(-flow.futuresCvdClosedWindowTimestamps.length);
  if (spotWindow.length !== flow.futuresCvdClosedWindowTimestamps.length) {
    return false;
  }
  return spotWindow.every((c, idx) => c.timestamp === flow.futuresCvdClosedWindowTimestamps[idx]);
}

function evaluateExecutionDataGate(params: {
  raw15m: RawCandle[];
  raw1h?: RawCandle[];
  raw4h?: RawCandle[];
  raw1d?: RawCandle[];
  m15: TimeframeSnapshot;
  h1: TimeframeSnapshot;
  h4: TimeframeSnapshot;
  d1: TimeframeSnapshot;
  ticker: Ticker24h;
  btcHealth: SourceHealth;
  flow: FuturesAndFlowSnapshot;
  now?: number;
}): DataIntegrityReport {
  const { raw15m, raw1h, raw4h, raw1d, m15, h1, h4, d1, ticker, btcHealth, flow } = params;
  const now = params.now ?? Date.now();
  const zecSnaps = [m15, h1, h4, d1];
  const allSnapsValid = zecSnaps.every(
    (s) =>
      s.candles.length >= 3 &&
      isFinitePos(s.latestClosed.close) &&
      isFinitePos(s.latestClosed.timestamp)
  );
  const tickerValid =
    isFinitePos(ticker.lastPrice) &&
    isFinitePos(ticker.highPrice) &&
    isFinitePos(ticker.lowPrice) &&
    isFiniteNonNeg(ticker.quoteVolume);

  const zecSpotValid = allSnapsValid && tickerValid;
  const maxLag = resolveMaxCacheStaleMs();
  const m15Close = resolveCandleCloseTime(m15.latestClosed, '15m');
  const h1Close = resolveCandleCloseTime(h1.latestClosed, '1h');
  const h4Close = resolveCandleCloseTime(h4.latestClosed, '4h');
  const d1Close = resolveCandleCloseTime(d1.latestClosed, '1d');
  const m15Stale = now - m15Close > 900_000 + maxLag;
  const h1Stale = now - h1Close > 3_600_000 + maxLag;
  const h4Stale = now - h4Close > 14_400_000 + maxLag;
  const d1Stale = now - d1Close > 86_400_000 + maxLag;
  const tickerCloseTime = isFinitePos(ticker.closeTime) ? Number(ticker.closeTime) : null;
  const tickerStale = !ticker.isFallback && tickerCloseTime !== null && now - tickerCloseTime > maxLag;
  const zecSourceStale = zecSpotValid && (m15Stale || h1Stale || h4Stale || d1Stale || tickerStale);

  const allSeries = [raw15m, ...(raw1h ? [raw1h] : []), ...(raw4h ? [raw4h] : []), ...(raw1d ? [raw1d] : [])];
  const zecUsedCryptoCompare =
    allSeries.some((series) => series.some((c) => c.provider === 'CRYPTOCOMPARE')) ||
    ticker.source === 'CryptoCompare Fallback';
  const zecTickerFallbackOnly = Boolean(ticker.isFallback) && !zecUsedCryptoCompare;
  const zecProvider = zecUsedCryptoCompare ? 'CRYPTOCOMPARE' : 'BINANCE';

  const zecSpot = !zecSpotValid
    ? makeSourceHealth({
        status: 'INVALID',
        observed: false,
        sourceTimestamp: null,
        fetchedAt: now,
        cacheAgeMs: 0,
        isStale: false,
        validationOk: false,
        provider: zecProvider,
        detail: 'ZEC Spot OHLCV or 24h ticker failed integrity check',
      })
    : zecSourceStale
      ? makeSourceHealth({
          status: 'STALE',
          observed: false,
          sourceTimestamp: m15Close,
          fetchedAt: now,
          cacheAgeMs: 0,
          isStale: true,
          validationOk: true,
          provider: zecProvider,
          detail: tickerStale
            ? 'ZEC 24h Spot ticker closeTime exceeded staleness threshold'
            : 'ZEC Spot closed candle timestamp exceeded timeframe freshness bound',
        })
      : zecUsedCryptoCompare || zecTickerFallbackOnly
        ? makeSourceHealth({
            status: 'DEGRADED',
            observed: true,
            sourceTimestamp: m15Close,
            fetchedAt: now,
            cacheAgeMs: 0,
            isStale: false,
            validationOk: true,
            provider: zecProvider,
            detail: zecUsedCryptoCompare
              ? 'ZEC Spot klines served via CryptoCompare fallback (Binance Spot unavailable)'
              : 'ZEC 24h Spot ticker unavailable; using confirmed closed candle fallback',
          })
        : makeSourceHealth({
            status: 'AVAILABLE',
            observed: true,
            sourceTimestamp: m15Close,
            fetchedAt: now,
            cacheAgeMs: 0,
            isStale: false,
            validationOk: true,
            provider: 'BINANCE',
          });

  const ema200WarmupOk = zecSnaps.every(
    (s) => s.latestClosed.ema200 !== null && isFinitePos(s.latestClosed.ema200)
  );

  const closedSpot15m = extractConfirmedClosedCandles(raw15m, '15m', now);
  const hasSpotTakerFlow =
    closedSpot15m.length > 0 &&
    closedSpot15m.every((c) => c.provider !== 'CRYPTOCOMPARE' && c.hasTakerFlow === true);

  const spotFlowBase = withDynamicCacheAge(flow.health.spotFlowAndWhales, now);
  const spotFlowAndWhales: SourceHealth = hasSpotTakerFlow
    ? spotFlowBase
    : makeSourceHealth({
        ...spotFlowBase,
        status: spotFlowBase.status === 'AVAILABLE' ? 'DEGRADED' : spotFlowBase.status,
        provider: zecUsedCryptoCompare ? 'CRYPTOCOMPARE' : spotFlowBase.provider,
        detail: spotFlowBase.detail
          ? `${spotFlowBase.detail}; Spot taker CVD unavailable`
          : zecUsedCryptoCompare
            ? 'Spot taker CVD unavailable on CryptoCompare fallback'
            : 'Spot taker CVD unavailable on klines source',
      });

  const openInterest = withDynamicCacheAge(flow.health.openInterest, now);
  let futuresCvd = withDynamicCacheAge(flow.health.futuresCvd, now);
  const cvdAligned = areSpotFuturesCvdAligned(closedSpot15m, flow);
  if (hasSpotTakerFlow && futuresCvd.observed && futuresCvd.status === 'AVAILABLE' && !cvdAligned) {
    const spotLatestTs = closedSpot15m[closedSpot15m.length - 1]?.timestamp ?? null;
    futuresCvd = makeSourceHealth({
      ...futuresCvd,
      status: 'DEGRADED',
      detail: `Spot/Futures 15m candle timestamps misaligned (Spot ${spotLatestTs ?? 'null'} vs Futures ${flow.futuresCvd15mLatestClosedTs ?? 'null'})`,
    });
  }
  const fundingAndMark = withDynamicCacheAge(flow.health.fundingAndMark, now);
  const futuresDepth = withDynamicCacheAge(flow.health.futuresDepth, now);
  const resolvedBtc = withDynamicCacheAge(btcHealth, now);

  const spotMarketReady =
    isSourceReady(zecSpot) && isSourceReady(resolvedBtc) && ema200WarmupOk;
  const futuresMarketReady =
    spotMarketReady &&
    isSourceReady(openInterest) &&
    isSourceReady(futuresCvd) &&
    isSourceReady(fundingAndMark) &&
    isSourceReady(futuresDepth);
  const spotActionableAllowed = spotMarketReady;
  const futuresActionableAllowed = futuresMarketReady;
  const actionableSignalAllowed = spotActionableAllowed || futuresActionableAllowed;

  const spotBlockedReasons: string[] = [];
  if (!isSourceReady(zecSpot)) {
    spotBlockedReasons.push(`ZEC Spot data ${zecSpot.status.toLowerCase()}${zecSpot.detail ? ` (${zecSpot.detail})` : ''}`);
  }
  if (!ema200WarmupOk) {
    spotBlockedReasons.push('Insufficient ZEC candle history for EMA200 warmup');
  }
  if (!isSourceReady(resolvedBtc)) {
    spotBlockedReasons.push(`BTC market context ${resolvedBtc.status.toLowerCase()}${resolvedBtc.detail ? ` (${resolvedBtc.detail})` : ''}`);
  }

  const futuresOnlyBlockedReasons: string[] = [];
  if (!isSourceReady(openInterest)) {
    futuresOnlyBlockedReasons.push(`Futures Open Interest ${openInterest.status.toLowerCase()}${openInterest.detail ? ` (${openInterest.detail})` : ''}`);
  }
  if (!isSourceReady(futuresCvd)) {
    futuresOnlyBlockedReasons.push(`Futures CVD ${futuresCvd.status.toLowerCase()}${futuresCvd.detail ? ` (${futuresCvd.detail})` : ''}`);
  }
  if (!isSourceReady(fundingAndMark)) {
    futuresOnlyBlockedReasons.push(`Funding & Mark Price ${fundingAndMark.status.toLowerCase()}${fundingAndMark.detail ? ` (${fundingAndMark.detail})` : ''}`);
  }
  if (!isSourceReady(futuresDepth)) {
    futuresOnlyBlockedReasons.push(`Futures Orderbook Depth ${futuresDepth.status.toLowerCase()}${futuresDepth.detail ? ` (${futuresDepth.detail})` : ''}`);
  }

  const futuresBlockedReasons: string[] = [...spotBlockedReasons, ...futuresOnlyBlockedReasons];
  const blockedReasons: string[] = [...futuresBlockedReasons];

  const degradedReasons: string[] = [...blockedReasons];
  const optionalChecks: Array<[string, SourceHealth]> = [
    ['Spot flow & whales', spotFlowAndWhales],
    ['Taker buy/sell ratio', withDynamicCacheAge(flow.health.takerRatio, now)],
    ['Top trader L/S ratio', withDynamicCacheAge(flow.health.topLsRatio, now)],
    ['Global account L/S ratio', withDynamicCacheAge(flow.health.globalLsRatio, now)],
    ['Futures 24h ticker', withDynamicCacheAge(flow.health.futuresTicker24h, now)],
    ['BTC/ETH relative strength', withDynamicCacheAge(flow.health.relativeStrength, now)],
  ];
  for (const [label, h] of optionalChecks) {
    if (!isSourceReady(h)) {
      degradedReasons.push(`${label} ${h.status.toLowerCase()}`);
    }
  }

  const mandatoryList: SourceHealth[] = [
    zecSpot,
    resolvedBtc,
    openInterest,
    futuresCvd,
    fundingAndMark,
    futuresDepth,
  ];
  let overallStatus: DataHealthStatus = 'AVAILABLE';
  if (mandatoryList.some((h) => h.status === 'INVALID')) {
    overallStatus = 'INVALID';
  } else if (mandatoryList.some((h) => h.status === 'STALE')) {
    overallStatus = 'STALE';
  } else if (
    [resolvedBtc, openInterest, futuresCvd, fundingAndMark, futuresDepth].every(
      (h) => h.status === 'MISSING'
    )
  ) {
    overallStatus = 'MISSING';
  } else if (!futuresActionableAllowed || degradedReasons.length > 0) {
    overallStatus = 'DEGRADED';
  }

  const report: DataIntegrityReport = {
    overallStatus,
    evaluatedAt: new Date(now).toISOString(),
    spotMarketReady,
    futuresMarketReady,
    spotActionableAllowed,
    futuresActionableAllowed,
    actionableSignalAllowed,
    spotBlockedReasons,
    futuresBlockedReasons,
    blockedReasons,
    degradedReasons,
    zecSpot,
    btcContext: resolvedBtc,
    openInterest,
    futuresCvd,
    fundingAndMark,
    futuresDepth,
    spotFlowAndWhales,
    ema200WarmupOk,
  };

  lastDataIntegrityReport = report;
  lastDataIntegrityAtMs = now;
  return report;
}

function isPlanDataReady(
  integrity: DataIntegrityReport | null | undefined,
  market: TradePlanMarket
): boolean {
  if (!integrity || !integrity.actionableSignalAllowed) {
    return false;
  }
  if (market === 'SPOT') {
    return (
      integrity.spotActionableAllowed &&
      integrity.spotMarketReady &&
      integrity.ema200WarmupOk &&
      isSourceReady(integrity.zecSpot) &&
      isSourceReady(integrity.btcContext)
    );
  }
  return (
    integrity.futuresActionableAllowed &&
    integrity.futuresMarketReady &&
    integrity.spotActionableAllowed &&
    integrity.spotMarketReady &&
    integrity.ema200WarmupOk &&
    isSourceReady(integrity.zecSpot) &&
    isSourceReady(integrity.btcContext) &&
    isSourceReady(integrity.openInterest) &&
    isSourceReady(integrity.futuresCvd) &&
    isSourceReady(integrity.fundingAndMark) &&
    isSourceReady(integrity.futuresDepth)
  );
}

function revalidateDataIntegrityReport(
  report: DataIntegrityReport,
  now = Date.now()
): DataIntegrityReport {
  const zecSpot = withDynamicCacheAge(report.zecSpot, now);
  const btcContext = withDynamicCacheAge(report.btcContext, now);
  const openInterest = withDynamicCacheAge(report.openInterest, now);
  const futuresCvd = withDynamicCacheAge(report.futuresCvd, now);
  const fundingAndMark = withDynamicCacheAge(report.fundingAndMark, now);
  const futuresDepth = withDynamicCacheAge(report.futuresDepth, now);
  const spotFlowAndWhales = withDynamicCacheAge(report.spotFlowAndWhales, now);

  const spotFreshReady =
    isSourceReady(zecSpot) && isSourceReady(btcContext) && report.ema200WarmupOk;
  const futuresFreshReady =
    spotFreshReady &&
    isSourceReady(openInterest) &&
    isSourceReady(futuresCvd) &&
    isSourceReady(fundingAndMark) &&
    isSourceReady(futuresDepth);

  const spotMarketReady = report.spotMarketReady && spotFreshReady;
  const futuresMarketReady = report.futuresMarketReady && futuresFreshReady;
  const spotActionableAllowed =
    report.actionableSignalAllowed && report.spotActionableAllowed && spotMarketReady;
  const futuresActionableAllowed =
    report.actionableSignalAllowed && report.futuresActionableAllowed && futuresMarketReady;
  const actionableSignalAllowed = spotActionableAllowed || futuresActionableAllowed;

  const spotBlockedReasons: string[] = [];
  if (!isSourceReady(zecSpot)) {
    spotBlockedReasons.push(`ZEC Spot data ${zecSpot.status.toLowerCase()}${zecSpot.detail ? ` (${zecSpot.detail})` : ''}`);
  }
  if (!report.ema200WarmupOk) {
    spotBlockedReasons.push('Insufficient ZEC candle history for EMA200 warmup');
  }
  if (!isSourceReady(btcContext)) {
    spotBlockedReasons.push(`BTC market context ${btcContext.status.toLowerCase()}${btcContext.detail ? ` (${btcContext.detail})` : ''}`);
  }
  if (!spotActionableAllowed && spotBlockedReasons.length === 0) {
    spotBlockedReasons.push(report.blockedReasons[0] || 'Spot data integrity gate blocked');
  }

  const futuresBlockedReasons: string[] = [...spotBlockedReasons];
  if (!isSourceReady(openInterest)) {
    futuresBlockedReasons.push(`Futures Open Interest ${openInterest.status.toLowerCase()}${openInterest.detail ? ` (${openInterest.detail})` : ''}`);
  }
  if (!isSourceReady(futuresCvd)) {
    futuresBlockedReasons.push(`Futures CVD ${futuresCvd.status.toLowerCase()}${futuresCvd.detail ? ` (${futuresCvd.detail})` : ''}`);
  }
  if (!isSourceReady(fundingAndMark)) {
    futuresBlockedReasons.push(`Funding & Mark Price ${fundingAndMark.status.toLowerCase()}${fundingAndMark.detail ? ` (${fundingAndMark.detail})` : ''}`);
  }
  if (!isSourceReady(futuresDepth)) {
    futuresBlockedReasons.push(`Futures Orderbook Depth ${futuresDepth.status.toLowerCase()}${futuresDepth.detail ? ` (${futuresDepth.detail})` : ''}`);
  }
  if (!futuresActionableAllowed && futuresBlockedReasons.length === 0) {
    futuresBlockedReasons.push(report.blockedReasons[0] || 'Futures data integrity gate blocked');
  }

  const blockedReasons = Array.from(
    new Set([...futuresBlockedReasons, ...report.blockedReasons.filter((r) => !futuresActionableAllowed || !spotActionableAllowed)])
  );

  const mandatoryList: SourceHealth[] = [
    zecSpot,
    btcContext,
    openInterest,
    futuresCvd,
    fundingAndMark,
    futuresDepth,
  ];
  let overallStatus: DataHealthStatus = report.overallStatus;
  if (mandatoryList.some((h) => h.status === 'INVALID')) {
    overallStatus = 'INVALID';
  } else if (mandatoryList.some((h) => h.status === 'STALE')) {
    overallStatus = 'STALE';
  } else if (
    [btcContext, openInterest, futuresCvd, fundingAndMark, futuresDepth].every(
      (h) => h.status === 'MISSING'
    )
  ) {
    overallStatus = 'MISSING';
  } else if (!futuresActionableAllowed || report.degradedReasons.length > 0) {
    overallStatus = 'DEGRADED';
  }

  return {
    ...report,
    overallStatus,
    evaluatedAt: new Date(now).toISOString(),
    spotMarketReady,
    futuresMarketReady,
    spotActionableAllowed,
    futuresActionableAllowed,
    actionableSignalAllowed,
    spotBlockedReasons,
    futuresBlockedReasons,
    blockedReasons,
    zecSpot,
    btcContext,
    openInterest,
    futuresCvd,
    fundingAndMark,
    futuresDepth,
    spotFlowAndWhales,
  };
}

function resolveCandidatePlanMarket(
  behavior: BehaviorIntelligence,
  integrity: DataIntegrityReport,
  options?: { zecRadar?: ZecIntelligenceRadar; targetMarket?: TradePlanMarket }
): TradePlanMarket {
  if (options?.targetMarket) {
    return options.targetMarket;
  }
  if (options?.zecRadar) {
    const futuresReady = isPlanDataReady(integrity, 'FUTURES');
    const spotReady = isPlanDataReady(integrity, 'SPOT');
    if (futuresReady) {
      if (
        options.zecRadar.futuresPlan.opportunityState === 'BLOCKED' &&
        spotReady &&
        options.zecRadar.spotPlan.direction === 'LONG' &&
        options.zecRadar.spotPlan.opportunityState !== 'BLOCKED'
      ) {
        return 'SPOT';
      }
      return 'FUTURES';
    }
    if (spotReady && options.zecRadar.spotPlan.direction === 'LONG') {
      return 'SPOT';
    }
    return 'FUTURES';
  }
  if (isPlanDataReady(integrity, 'FUTURES')) {
    return 'FUTURES';
  }
  if (
    isPlanDataReady(integrity, 'SPOT') &&
    behavior.fourPillars.directionalBias.bias !== 'BEARISH'
  ) {
    return 'SPOT';
  }
  return 'FUTURES';
}

const POSITIONING_PRICE_MOVE_PCT = 0.2;
const POSITIONING_OI_BUILD_PCT = 0.25;
const POSITIONING_OI_UNWIND_PCT = -0.2;
const OI_15M_RECOVERY_MIN_PCT = 0.1;
const MATERIAL_CVD_4H_USD = 25_000;
const MATERIAL_CVD_15M_USD = 5_000;

function buildGeminiBehavioralPromptContext(
  behavior: BehaviorIntelligence,
  integrity?: DataIntegrityReport | null
) {
  const oiObs =
    behavior.engines.openInterest.oiObserved ??
    (integrity ? isObservedActive(integrity.openInterest) : true);
  const fundingObs =
    behavior.engines.openInterest.fundingObserved ??
    (integrity ? isObservedActive(integrity.fundingAndMark) : true);
  const spotCvdObs =
    behavior.engines.cvd.spotCvdObserved ??
    (integrity
      ? isObservedActive(integrity.zecSpot) && integrity.zecSpot.provider !== 'CRYPTOCOMPARE'
      : true);
  const futCvdObs =
    behavior.engines.cvd.futuresCvdObserved ??
    (integrity ? isObservedActive(integrity.futuresCvd) : true);
  const takerObs = behavior.engines.cvd.takerRatioObserved ?? oiObs;
  const futVolObs = behavior.engines.cvd.futuresVolumeObserved ?? oiObs;
  const relObs = behavior.engines.relativeStrength.relObserved ?? true;
  const btcObs =
    behavior.engines.relativeStrength.btcObserved ??
    (integrity ? isObservedActive(integrity.btcContext) : behavior.engines.relativeStrength.btcPrice > 0);
  const whalesObs = behavior.engines.whaleActivity.whalesObserved ?? true;
  const depthObs = behavior.engines.whaleActivity.depthObserved ?? true;

  const unavailableFields: string[] = [];
  if (!oiObs) unavailableFields.push('openInterest');
  if (!fundingObs) unavailableFields.push('fundingAndMark');
  if (!spotCvdObs) unavailableFields.push('spotCvd');
  if (!futCvdObs) unavailableFields.push('futuresCvd');
  if (!takerObs) unavailableFields.push('takerBuySellRatio');
  if (!futVolObs) unavailableFields.push('futuresVolume24hUsd');
  if (!relObs) unavailableFields.push('relativeStrength');
  if (!btcObs) unavailableFields.push('btcContext');
  if (!whalesObs) unavailableFields.push('whaleActivity');
  if (!depthObs) unavailableFields.push('orderbookDepth');

  return {
    regime: behavior.regime,
    regimeConfidence: behavior.regimeConfidence,
    fourPillars: behavior.fourPillars,
    availability: {
      oiObserved: oiObs,
      fundingObserved: fundingObs,
      spotCvdObserved: spotCvdObs,
      futuresCvdObserved: futCvdObs,
      takerRatioObserved: takerObs,
      futuresVolumeObserved: futVolObs,
      relObserved: relObs,
      btcObserved: btcObs,
      whalesObserved: whalesObs,
      depthObserved: depthObs,
      unavailableFields,
    },
    openInterest: {
      status: oiObs ? 'OBSERVED' : 'UNAVAILABLE',
      oiObserved: oiObs,
      fundingObserved: fundingObs,
      oiZec: oiObs ? behavior.engines.openInterest.oiZec : null,
      oiUsd: oiObs ? behavior.engines.openInterest.oiUsd : null,
      oiChange15mPct: oiObs ? behavior.engines.openInterest.oiChange15mPct : null,
      oiChange1hPct: oiObs ? behavior.engines.openInterest.oiChange1hPct : null,
      oiChange4hPct: oiObs ? behavior.engines.openInterest.oiChange4hPct : null,
      oiChange24hPct: oiObs ? behavior.engines.openInterest.oiChange24hPct : null,
      fundingRatePct: fundingObs ? behavior.engines.openInterest.fundingRatePct : null,
      markPrice: fundingObs ? behavior.engines.openInterest.markPrice : null,
    },
    cvd: {
      spotCvdStatus: spotCvdObs ? 'OBSERVED' : 'UNAVAILABLE',
      futuresCvdStatus: futCvdObs ? 'OBSERVED' : 'UNAVAILABLE',
      takerRatioStatus: takerObs ? 'OBSERVED' : 'UNAVAILABLE',
      spotCvdObserved: spotCvdObs,
      futuresCvdObserved: futCvdObs,
      takerRatioObserved: takerObs,
      futuresVolumeObserved: futVolObs,
      spotVolume24hUsd: behavior.engines.cvd.spotVolume24hUsd,
      futuresVolume24hUsd: futVolObs ? behavior.engines.cvd.futuresVolume24hUsd : null,
      spotToFuturesRatio: futVolObs ? behavior.engines.cvd.spotToFuturesRatio : null,
      spotCvd15mUsd: spotCvdObs ? behavior.engines.cvd.spotCvd15mUsd : null,
      futuresCvd15mUsd: futCvdObs ? behavior.engines.cvd.futuresCvd15mUsd : null,
      spotCvd4hUsd: spotCvdObs ? behavior.engines.cvd.spotCvd4hUsd : null,
      futuresCvd4hUsd: futCvdObs ? behavior.engines.cvd.futuresCvd4hUsd : null,
      takerBuySellRatio: takerObs ? behavior.engines.cvd.takerBuySellRatio : null,
      flowDivergence: behavior.engines.cvd.flowDivergence,
    },
    whaleActivity: {
      status: whalesObs && depthObs ? 'OBSERVED' : whalesObs || depthObs ? 'PARTIAL' : 'UNAVAILABLE',
      tradesStatus: whalesObs ? 'OBSERVED' : 'UNAVAILABLE',
      depthStatus: depthObs ? 'OBSERVED' : 'UNAVAILABLE',
      whalesObserved: whalesObs,
      depthObserved: depthObs,
      largeBuyCount: whalesObs ? behavior.engines.whaleActivity.largeBuyCount : null,
      largeSellCount: whalesObs ? behavior.engines.whaleActivity.largeSellCount : null,
      whaleBuyUsd: whalesObs ? behavior.engines.whaleActivity.whaleBuyUsd : null,
      whaleSellUsd: whalesObs ? behavior.engines.whaleActivity.whaleSellUsd : null,
      whaleNetUsd: whalesObs ? behavior.engines.whaleActivity.whaleNetUsd : null,
      whaleBias: whalesObs || depthObs ? behavior.engines.whaleActivity.whaleBias : null,
      nearestBidWall: depthObs ? behavior.engines.whaleActivity.nearestBidWall : null,
      nearestAskWall: depthObs ? behavior.engines.whaleActivity.nearestAskWall : null,
      orderbookImbalancePct: depthObs ? behavior.engines.whaleActivity.orderbookImbalancePct : null,
    },
    relativeStrength: {
      status: relObs ? 'OBSERVED' : 'UNAVAILABLE',
      btcStatus: btcObs ? 'OBSERVED' : 'UNAVAILABLE',
      relObserved: relObs,
      btcObserved: btcObs,
      btcPrice: btcObs ? behavior.engines.relativeStrength.btcPrice : null,
      ethPrice: relObs ? behavior.engines.relativeStrength.ethPrice : null,
      zecChange15mPct: behavior.engines.relativeStrength.zecChange15mPct,
      btcChange15mPct: btcObs ? behavior.engines.relativeStrength.btcChange15mPct : null,
      ethChange15mPct: relObs ? behavior.engines.relativeStrength.ethChange15mPct : null,
      zecVsBtc1hPct: relObs ? behavior.engines.relativeStrength.zecVsBtc1hPct : null,
      zecVsEth1hPct: relObs ? behavior.engines.relativeStrength.zecVsEth1hPct : null,
      zecVsBtc24hPct: relObs ? behavior.engines.relativeStrength.zecVsBtc24hPct : null,
      zecVsEth24hPct: relObs ? behavior.engines.relativeStrength.zecVsEth24hPct : null,
      leaderStatus: relObs ? behavior.engines.relativeStrength.leaderStatus : null,
    },
    breakout: behavior.engines.breakout,
  };
}

async function computeBehaviorIntelligence(
  raw15m: RawCandle[],
  m15: TimeframeSnapshot,
  h1: TimeframeSnapshot,
  h4: TimeframeSnapshot,
  d1: TimeframeSnapshot,
  ticker: Ticker24h,
  intel: MarketIntelligence,
  hardFilter: HardFilterStatus,
  flow: FuturesAndFlowSnapshot,
  dataIntegrity?: DataIntegrityReport,
  parentSignal?: AbortSignal,
  now = Date.now()
): Promise<BehaviorIntelligence> {
  // Spot CVD from raw15m confirmed closed klines (only credited when Binance taker flow is genuinely observed & healthy)
  const closedSpot15m = extractConfirmedClosedCandles(raw15m, '15m', now);
  const spotCvdObserved =
    closedSpot15m.length > 0 &&
    closedSpot15m.every((c) => c.provider !== 'CRYPTOCOMPARE' && c.hasTakerFlow === true) &&
    (!dataIntegrity || isObservedActive(dataIntegrity.zecSpot));
  const calcSpotCvd = (candles: RawCandle[]) => {
    if (!spotCvdObserved) return 0;
    return candles.reduce((sum, c) => {
      const qVol = c.quoteVolume ?? c.volume * c.close;
      const buyQ = c.takerBuyQuoteVolume ?? (c.takerBuyBaseVolume ? c.takerBuyBaseVolume * c.close : qVol * 0.5);
      const sellQ = Math.max(0, qVol - buyQ);
      return sum + (buyQ - sellQ);
    }, 0);
  };

  const spotCvd15mUsd = Math.round(calcSpotCvd(closedSpot15m.slice(-1)));
  const spotCvd4hUsd = Math.round(calcSpotCvd(closedSpot15m.slice(-16)));
  const spotVolume24hUsd = Math.round(ticker.quoteVolume);
  const futTickerObserved = isObservedActive(flow.health.futuresTicker24h);
  const futuresVolume24hUsd = futTickerObserved ? flow.futuresVolume24hUsd : 0;
  const spotToFuturesRatio =
    futTickerObserved && futuresVolume24hUsd > 0
      ? Number((spotVolume24hUsd / futuresVolume24hUsd).toFixed(2))
      : 1;

  const zecPrev15 = m15.previousClosed?.close ?? m15.latestClosed.open;
  const zecChange15mPct = zecPrev15 > 0 ? Number((((m15.latestClosed.close - zecPrev15) / zecPrev15) * 100).toFixed(2)) : 0;
  const zecPrev1h = h1.previousClosed?.close ?? h1.latestClosed.open;
  const zecChange1hPct = zecPrev1h > 0 ? Number((((h1.latestClosed.close - zecPrev1h) / zecPrev1h) * 100).toFixed(2)) : 0;

  const relObserved = isObservedActive(flow.health.relativeStrength);
  const btcObserved = intel.btcHealth ? isObservedActive(intel.btcHealth) : intel.btcPrice > 0;
  const effectiveEthPrice = relObserved ? flow.ethPrice : 0;
  const effectiveEthChange15mPct = relObserved ? flow.ethChange15mPct : 0;
  const zecVsBtc1hPct = relObserved ? Number((zecChange1hPct - flow.btcChange1hPct).toFixed(2)) : 0;
  const zecVsEth1hPct = relObserved ? Number((zecChange1hPct - flow.ethChange1hPct).toFixed(2)) : 0;
  const zecVsBtc24hPct = relObserved ? Number((ticker.priceChangePercent - flow.btcChange24hPct).toFixed(2)) : 0;
  const zecVsEth24hPct = relObserved ? Number((ticker.priceChangePercent - flow.ethChange24hPct).toFixed(2)) : 0;
  const avgRel24h = (zecVsBtc24hPct + zecVsEth24hPct) / 2;
  const leaderStatus = !relObserved
    ? 'IN_LINE'
    : avgRel24h >= 0.6
      ? 'OUTPERFORMING'
      : avgRel24h <= -0.6
        ? 'LAGGING'
        : 'IN_LINE';

  const spotTradesActive =
    flow.spotTradesObserved && (!flow.health.spotTrades || isObservedActive(flow.health.spotTrades));
  const futTradesActive =
    flow.futTradesObserved && (!flow.health.futuresTrades || isObservedActive(flow.health.futuresTrades));
  const spotDepthActive =
    flow.spotDepthObserved && (!flow.health.spotDepth || isObservedActive(flow.health.spotDepth));
  const futuresDepthActive =
    flow.futuresDepthObserved && isObservedActive(flow.health.futuresDepth);

  const whalesObserved = spotTradesActive || futTradesActive;
  const anyDepthObserved = spotDepthActive || futuresDepthActive;
  const activeWhaleBuyUsd = whalesObserved ? flow.whaleBuyUsd : 0;
  const activeWhaleSellUsd = whalesObserved ? flow.whaleSellUsd : 0;
  const activeLargeBuyCount = whalesObserved ? flow.largeBuyCount : 0;
  const activeLargeSellCount = whalesObserved ? flow.largeSellCount : 0;
  const activeOrderbookImbalancePct = anyDepthObserved ? flow.orderbookImbalancePct : 0;
  const activeNearestBidWall = anyDepthObserved ? flow.nearestBidWall : null;
  const activeNearestAskWall = anyDepthObserved ? flow.nearestAskWall : null;
  const whaleNetUsd = whalesObserved ? activeWhaleBuyUsd - activeWhaleSellUsd : 0;
  const whaleBias: 'ACCUMULATING' | 'DISTRIBUTING' | 'BALANCED' =
    (whalesObserved && whaleNetUsd >= 12000) || (anyDepthObserved && activeOrderbookImbalancePct >= 14)
      ? 'ACCUMULATING'
      : (whalesObserved && whaleNetUsd <= -12000) || (anyDepthObserved && activeOrderbookImbalancePct <= -14)
        ? 'DISTRIBUTING'
        : 'BALANCED';

  const futCvdObserved = isObservedActive(flow.health.futuresCvd);
  const cvdAligned = areSpotFuturesCvdAligned(closedSpot15m, flow);
  let flowDivergence: 'SPOT_LED' | 'FUTURES_LED' | 'ALIGNED_BUY' | 'ALIGNED_SELL' | 'BALANCED' = 'BALANCED';
  if (spotCvdObserved && futCvdObserved && cvdAligned) {
    if (spotCvd4hUsd > 0 && flow.futuresCvd4hUsd > 0) flowDivergence = 'ALIGNED_BUY';
    else if (spotCvd4hUsd < 0 && flow.futuresCvd4hUsd < 0) flowDivergence = 'ALIGNED_SELL';
    else if (spotCvd4hUsd > 0 && flow.futuresCvd4hUsd <= 0) flowDivergence = 'SPOT_LED';
    else if (spotCvd4hUsd <= 0 && flow.futuresCvd4hUsd > 0) flowDivergence = 'FUTURES_LED';
  }

  // Breakout & Multi-Timeframe Positioning Context
  const isBreakoutUp = m15.structureShift === 'BOS_BULLISH' || m15.structureShift === 'CHOCH_BULLISH';
  const isBreakoutDown = m15.structureShift === 'BOS_BEARISH' || m15.structureShift === 'CHOCH_BEARISH';
  const volumeConfirmed = m15.latestClosed.volumeRatio >= 1.25;
  const anyCvdObserved = spotCvdObserved || futCvdObserved;
  const netCvd15m =
    spotCvdObserved && futCvdObserved && !cvdAligned
      ? spotCvd15mUsd
      : (spotCvdObserved ? spotCvd15mUsd : 0) + (futCvdObserved ? flow.futuresCvd15mUsd : 0);

  // Material CVD contradiction checks (prevent Futures buying or takerRatio alone from masking Spot selling)
  const spotCvdMateriallyNegative =
    spotCvdObserved &&
    (spotCvd15mUsd <= -MATERIAL_CVD_15M_USD ||
      (spotCvd4hUsd <= -MATERIAL_CVD_4H_USD && spotCvd15mUsd <= 0));
  const spot4hSellingMaskedByFutures =
    spotCvdObserved &&
    spotCvd4hUsd <= -MATERIAL_CVD_4H_USD &&
    (!futCvdObserved || flow.futuresCvd4hUsd > 0) &&
    spotCvd15mUsd <= 0;
  const futCvdMateriallyNegative =
    futCvdObserved &&
    (flow.futuresCvd15mUsd <= -MATERIAL_CVD_15M_USD ||
      (flow.futuresCvd4hUsd <= -MATERIAL_CVD_4H_USD && flow.futuresCvd15mUsd <= 0));
  const netCvd15mMateriallyNegative = anyCvdObserved && netCvd15m <= -MATERIAL_CVD_15M_USD;
  const cvdMateriallyContradictsLong =
    flowDivergence === 'ALIGNED_SELL' ||
    netCvd15mMateriallyNegative ||
    spotCvdMateriallyNegative ||
    (futCvdMateriallyNegative && (!spotCvdObserved || spotCvd15mUsd <= 0));

  const cvdConfirmed = !anyCvdObserved
    ? false
    : isBreakoutUp
      ? netCvd15m > 0 && !spotCvdMateriallyNegative && !spot4hSellingMaskedByFutures
      : isBreakoutDown
        ? netCvd15m < 0
        : false;

  const oiObserved = isObservedActive(flow.health.openInterest);
  // Require meaningful >= +0.10% 15m OI build before overturning an unresolved 4H OI contraction
  const oi4hFallingWithout15mRecovery =
    flow.oiChange4hPct <= POSITIONING_OI_UNWIND_PCT && flow.oiChange15mPct < OI_15M_RECOVERY_MIN_PCT;
  const oi4hRisingAnd15mPositive =
    flow.oiChange4hPct >= POSITIONING_OI_BUILD_PCT && flow.oiChange15mPct > 0;
  const oiMultiTfExpanding =
    oiObserved &&
    ((flow.oiChange1hPct >= POSITIONING_OI_BUILD_PCT && !oi4hFallingWithout15mRecovery) ||
      (flow.oiChange15mPct >= 0.15 && flow.oiChange4hPct >= 0.35 && flow.oiChange1hPct > 0));
  const oiMultiTfContracting =
    oiObserved &&
    ((flow.oiChange1hPct <= POSITIONING_OI_UNWIND_PCT && !oi4hRisingAnd15mPositive) ||
      oi4hFallingWithout15mRecovery);
  const oiConfirmed = oiMultiTfExpanding;

  // Pillar 2: Positioning (15m/1h/4h OI context + 1H price move; strictly gated on OI observation)
  let positioningState: PositioningState = 'BALANCED';
  let positioningLabel = oiObserved ? 'مراكز متوازنة (Neutral OI)' : 'بيانات العقود المفتوحة غير متوفرة';
  let positioningDetail = oiObserved
    ? `تغير OI (15m: ${flow.oiChange15mPct >= 0 ? '+' : ''}${flow.oiChange15mPct}% · 1H: ${flow.oiChange1hPct >= 0 ? '+' : ''}${flow.oiChange1hPct}% · 4H: ${flow.oiChange4hPct >= 0 ? '+' : ''}${flow.oiChange4hPct}%). لا يوجد تراكم حاد.`
    : 'تعذر رصد العقود المفتوحة OI — لا يمكن اعتماد تموضع المشتقات.';

  if (oiObserved) {
    if (zecChange1hPct > POSITIONING_PRICE_MOVE_PCT && oiMultiTfExpanding) {
      positioningState = 'NEW_LONGS';
      positioningLabel = 'بناء مراكز شراء جديدة (Fresh Longs)';
      positioningDetail = `السعر يرتفع (+${zecChange1hPct}%) مع دخول عقود مفتوحة جديدة (OI 1H ${flow.oiChange1hPct >= 0 ? '+' : ''}${flow.oiChange1hPct}% · 4H ${flow.oiChange4hPct >= 0 ? '+' : ''}${flow.oiChange4hPct}%).`;
    } else if (zecChange1hPct > POSITIONING_PRICE_MOVE_PCT && oiMultiTfContracting) {
      positioningState = 'SHORT_COVERING';
      positioningLabel = 'تصفية / إغلاق مراكز بيع (Short Squeeze)';
      positioningDetail = oi4hFallingWithout15mRecovery && flow.oiChange1hPct > 0
        ? `الارتفاع (+${zecChange1hPct}%) يتزامن مع تراجع OI على 4H (${flow.oiChange4hPct}%) وعدم تأكيد نمو 15m (${flow.oiChange15mPct}%) رغم تذبذب 1H (${flow.oiChange1hPct}%) — تغطية مراكز بيع وليست موجة شراء جديدة.`
        : `الارتفاع ناتج عن إغلاق مراكز بيع (OI 1H ${flow.oiChange1hPct}% · 4H ${flow.oiChange4hPct}%) وليس دخول سيولة شراء مؤسسية جديدة.`;
    } else if (zecChange1hPct < -POSITIONING_PRICE_MOVE_PCT && oiMultiTfExpanding) {
      positioningState = 'NEW_SHORTS';
      positioningLabel = 'بناء مراكز بيع جديدة (Fresh Shorts)';
      positioningDetail = `الهبوط (${zecChange1hPct}%) مدعوم بزيادة العقود المفتوحة (OI 1H ${flow.oiChange1hPct >= 0 ? '+' : ''}${flow.oiChange1hPct}% · 4H ${flow.oiChange4hPct >= 0 ? '+' : ''}${flow.oiChange4hPct}%).`;
    } else if (zecChange1hPct < -POSITIONING_PRICE_MOVE_PCT && oiMultiTfContracting) {
      positioningState = 'LONG_LIQUIDATION';
      positioningLabel = 'تصفية مراكز شراء (Long Unwind)';
      positioningDetail = `تراجع السعر يصاحبه هبوط العقود المفتوحة (OI 1H ${flow.oiChange1hPct}% · 4H ${flow.oiChange4hPct}%) بسبب خروج المشترين.`;
    }
  }

  const isUpBreakoutDuringSqueeze = isBreakoutUp && positioningState === 'SHORT_COVERING';
  const isDownBreakoutDuringUnwind = isBreakoutDown && positioningState === 'LONG_LIQUIDATION';
  const breakoutHasFreshPositioning =
    oiConfirmed && !isUpBreakoutDuringSqueeze && !isDownBreakoutDuringUnwind;

  let breakoutState: BreakoutState = 'RANGE_CONSOLIDATION';
  let breakoutLevel: number | null = null;
  let breakoutVerdict = 'السعر داخل نطاق توازن؛ بانتظار اختراق مؤكد بحجم وتدفق.';

  if (m15.liquiditySweep.type === 'SWEEP_REJECTION') {
    breakoutState = 'FAKEOUT_TRAP';
    breakoutLevel = m15.liquiditySweep.sweptLevel;
    breakoutVerdict = `فشل استعادة السيولة (Sweep Rejection) عند $${breakoutLevel?.toFixed(2) ?? '—'} — إغلاق أحدث شمعة عاد ضد مستوى السحب.`;
  } else if (m15.liquiditySweep.type === 'BULLISH_SWEEP') {
    if (isBreakoutUp && volumeConfirmed && cvdConfirmed && breakoutHasFreshPositioning) {
      breakoutState = 'CONFIRMED_BREAKOUT';
      breakoutLevel = m15.swingHigh30;
      breakoutVerdict = `اختراق صاعد مؤكد بعد سحب السيولة البيعية (Bullish Sweep) بحجم RVOL ${m15.latestClosed.volumeRatio.toFixed(2)}x وتدفق CVD + نمو OI.`;
    } else if (isBreakoutDown) {
      breakoutState = 'FAKEOUT_TRAP';
      breakoutLevel = m15.liquiditySweep.sweptLevel;
      breakoutVerdict = `تضارب بين سحب السيولة الصاعد وكسر هيكلي هابط عند $${breakoutLevel?.toFixed(2) ?? '—'}.`;
    } else if (isBreakoutUp && volumeConfirmed && cvdConfirmed && !breakoutHasFreshPositioning) {
      breakoutState = 'RANGE_CONSOLIDATION';
      breakoutLevel = m15.swingHigh30;
      breakoutVerdict = isUpBreakoutDuringSqueeze
        ? `اختراق صاعد متزامن مع تغطية بيع (Short Covering) دون تأكيد تموضع شرائي جديد في OI — بانتظار التزام عقود جديدة.`
        : `تحرك صاعد بحجم وتدفق فوري مع غياب تأكيد نمو العقود المفتوحة OI عند $${breakoutLevel?.toFixed(2) ?? '—'}.`;
    } else {
      breakoutState = 'RANGE_CONSOLIDATION';
      breakoutLevel = m15.liquiditySweep.sweptLevel;
      breakoutVerdict = `سحب سيولة بيعية (Bullish Sweep) واستعادة المستوى $${breakoutLevel?.toFixed(2) ?? '—'} — قرينة دعم صاعدة بانتظار تأكيد الاتجاه.`;
    }
  } else if (m15.liquiditySweep.type === 'BEARISH_SWEEP') {
    if (isBreakoutDown && volumeConfirmed && cvdConfirmed && breakoutHasFreshPositioning) {
      breakoutState = 'CONFIRMED_BREAKOUT';
      breakoutLevel = m15.swingLow30;
      breakoutVerdict = `كسر هابط مؤكد بعد سحب السيولة الشرائية (Bearish Sweep) بحجم RVOL ${m15.latestClosed.volumeRatio.toFixed(2)}x وتدفق CVD + نمو OI.`;
    } else if (isBreakoutUp) {
      breakoutState = 'FAKEOUT_TRAP';
      breakoutLevel = m15.liquiditySweep.sweptLevel;
      breakoutVerdict = `تضارب بين سحب السيولة الهابط واختراق صاعد غير مؤكد عند $${breakoutLevel?.toFixed(2) ?? '—'}.`;
    } else if (isBreakoutDown && volumeConfirmed && cvdConfirmed && !breakoutHasFreshPositioning) {
      breakoutState = 'RANGE_CONSOLIDATION';
      breakoutLevel = m15.swingLow30;
      breakoutVerdict = `كسر هابط بحجم وتدفق مع غياب تأكيد فتح عقود بيع جديدة في OI عند $${breakoutLevel?.toFixed(2) ?? '—'}.`;
    } else {
      breakoutState = 'RANGE_CONSOLIDATION';
      breakoutLevel = m15.liquiditySweep.sweptLevel;
      breakoutVerdict = `سحب سيولة شرائية (Bearish Sweep) وفقدان المستوى $${breakoutLevel?.toFixed(2) ?? '—'} — قرينة ضغط بيعي لصالح الاتجاه الهابط.`;
    }
  } else if (isBreakoutUp || isBreakoutDown) {
    breakoutLevel = isBreakoutUp ? m15.swingHigh30 : m15.swingLow30;
    if (volumeConfirmed && cvdConfirmed) {
      if (breakoutHasFreshPositioning) {
        breakoutState = 'CONFIRMED_BREAKOUT';
        breakoutVerdict = `اختراق ${isBreakoutUp ? 'صاعد' : 'هابط'} مؤكد بحجم RVOL ${m15.latestClosed.volumeRatio.toFixed(2)}x وتدفق CVD + نمو OI.`;
      } else {
        breakoutState = 'RANGE_CONSOLIDATION';
        breakoutVerdict = isUpBreakoutDuringSqueeze
          ? `اختراق صاعد غير مؤكد خلال تغطية بيع (Short Covering) دون دخول OI جديد — لا يُصنّف كاختراق مؤسسي مؤكد.`
          : `اختراق ${isBreakoutUp ? 'صاعد' : 'هابط'} بحجم وتدفق مع غياب تأكيد OI جديد (${oiObserved ? `OI 1H ${flow.oiChange1hPct}%` : 'بيانات OI غير متوفرة'}).`;
      }
    } else {
      breakoutState = 'FAKEOUT_TRAP';
      breakoutVerdict = `اختراق ضعيف غير مؤكد: ${!volumeConfirmed ? 'الحجم ضعيف' : spot4hSellingMaskedByFutures || spotCvdMateriallyNegative ? 'ضغط بيع فوري (Spot CVD سلبي) يعاكس الصعود' : anyCvdObserved ? 'تضارب في تدفق CVD' : 'بيانات CVD غير متوفرة'} — احتمال كسر كاذب مرتفع.`;
    }
  }

  // Bullish vs Bearish Continuation Probabilities (no analytical credit for unobserved feeds; no Futures masking Spot selling)
  let bullScore = 50;
  if (d1.trendBias === 'BULLISH') bullScore += 10;
  else if (d1.trendBias === 'BEARISH') bullScore -= 10;
  if (h4.trendBias === 'BULLISH') bullScore += 10;
  else if (h4.trendBias === 'BEARISH') bullScore -= 10;
  if (h1.trendBias === 'BULLISH') bullScore += 8;
  else if (h1.trendBias === 'BEARISH') bullScore -= 8;
  if (m15.trendBias === 'BULLISH') bullScore += 5;
  else if (m15.trendBias === 'BEARISH') bullScore -= 5;
  if (anyCvdObserved) {
    if (spot4hSellingMaskedByFutures) {
      // Materially negative Spot CVD remains visible rather than masked by Futures buying
      bullScore -= 4;
    } else {
      const netCvd4h =
        spotCvdObserved && futCvdObserved && !cvdAligned
          ? spotCvd4hUsd
          : (spotCvdObserved ? spotCvd4hUsd : 0) + (futCvdObserved ? flow.futuresCvd4hUsd : 0);
      if (netCvd4h > 0) bullScore += 6;
      else if (netCvd4h < 0) bullScore -= 6;
    }
  }
  if (whalesObserved || anyDepthObserved) {
    if (whaleBias === 'ACCUMULATING') bullScore += 5;
    else if (whaleBias === 'DISTRIBUTING') bullScore -= 5;
  }
  if (oiObserved) {
    if (oiMultiTfExpanding && zecChange1hPct > 0) bullScore += 4;
    else if (oiMultiTfExpanding && zecChange1hPct < 0) bullScore -= 4;
  }
  if (relObserved) {
    if (leaderStatus === 'OUTPERFORMING') bullScore += 3;
    else if (leaderStatus === 'LAGGING') bullScore -= 3;
  }

  const bullishProbPct = Math.max(12, Math.min(88, Math.round(bullScore)));
  const bearishProbPct = 100 - bullishProbPct;

  // Classify 5 Behavioral Regimes (Short Covering / Squeeze takes precedence over unconfirmed breakouts)
  let regime: BehaviorRegime = 'ACCUMULATION';
  let regimeConfidence = 56;
  let regimeSummary = '';

  const takerObserved = isObservedActive(flow.health.takerRatio);
  const takerConfirmed = takerObserved && flow.takerBuySellRatio > 1.02;
  const longFlowSupportsFreshBuildup =
    !cvdMateriallyContradictsLong &&
    ((anyCvdObserved && netCvd15m > 0) || takerConfirmed);

  if (positioningState === 'SHORT_COVERING') {
    regime = 'SHORT_SQUEEZE';
    regimeConfidence = 82;
    regimeSummary = `تصفية مراكز بيع (Short Squeeze): السعر يصعد مع انخفاض OI (${flow.oiChange1hPct}% / 4H ${flow.oiChange4hPct}%)؛ الحذر من مطاردة الصعود.`;
  } else if (breakoutState === 'CONFIRMED_BREAKOUT') {
    regime = 'BREAKOUT_CONFIRMED';
    regimeConfidence = 86;
    regimeSummary = isBreakoutDown
      ? `كسر هيكلي هابط مؤكد مدعوم بتدفق بيع (${flowDivergence}) وحجم تداول مرتفع ${m15.latestClosed.volumeRatio.toFixed(2)}x.`
      : `اختراق صاعد مؤكد للهيكل مدعوم بتدفق شراء (${flowDivergence}) وحجم تداول مرتفع ${m15.latestClosed.volumeRatio.toFixed(2)}x.`;
  } else if (positioningState === 'NEW_LONGS' && longFlowSupportsFreshBuildup) {
    regime = 'FRESH_LONG_BUILDUP';
    regimeConfidence = 84;
    regimeSummary = `بناء مراكز شراء جديدة: نمو في العقود المفتوحة (+${flow.oiChange1hPct}%) وتوافق إيجابي في ضغط الشراء.`;
  } else if (
    positioningState === 'NEW_SHORTS' ||
    whaleBias === 'DISTRIBUTING' ||
    (flowDivergence === 'ALIGNED_SELL' && (m15.trendBias !== 'BULLISH' || cvdMateriallyContradictsLong)) ||
    m15.liquiditySweep.type === 'BEARISH_SWEEP'
  ) {
    regime = 'DISTRIBUTION';
    regimeConfidence = 78;
    regimeSummary = `تصريف وضغط بيعي: ${
      whaleBias === 'DISTRIBUTING'
        ? 'نشاط بيع من المحافظ الكبيرة'
        : spotCvdMateriallyNegative
          ? 'تدفق Spot CVD سلبي يضغط على المشترين'
          : 'تفوق سيولة البيع مع مقاومة هيكلية'
    }.`;
  } else {
    regime = 'ACCUMULATION';
    let accConf = oiObserved ? 56 : 50;
    if (flowDivergence === 'ALIGNED_BUY' || flowDivergence === 'SPOT_LED') accConf += 8;
    if (whaleBias === 'ACCUMULATING') accConf += 6;
    if (oiMultiTfExpanding && zecChange1hPct > 0) accConf += 4;
    if (cvdMateriallyContradictsLong || spotCvdMateriallyNegative) accConf = Math.max(40, accConf - 10);
    regimeConfidence = Math.min(74, accConf);
    regimeSummary = !oiObserved
      ? `مراقبة هيكلية فقط: بيانات العقود المفتوحة والتدفق غير مكتملة — وضع الرصد متاح دون أهلية تنفيذ.`
      : cvdMateriallyContradictsLong
        ? `تضارب تدفقات: نمو/توازن OI يقابله ضغط بيع فعلي في CVD رغم نسبة Taker (${flow.takerBuySellRatio}) — لا يُعتمد كشراء جديد مؤكد.`
        : `مرحلة تجميع هادئة: ثبات نسبي قرب مناطق الدعم مع مراقبة نمو OI وظهور دعم سبوت/حيتان.`;
  }

  // Pillar 3: Liquidity Support
  const liquiditySupportState: LiquiditySupportState =
    breakoutState === 'FAKEOUT_TRAP' ||
    (zecChange1hPct > 0.3 && spotCvdObserved && spotCvd4hUsd < -50_000 && anyDepthObserved && activeOrderbookImbalancePct < -15)
      ? 'THIN_OR_TRAP'
      : flowDivergence === 'ALIGNED_BUY' || flowDivergence === 'SPOT_LED' || whaleBias === 'ACCUMULATING' || m15.liquiditySweep.type === 'BULLISH_SWEEP'
        ? 'SUPPORTED'
        : whaleBias === 'DISTRIBUTING' || flowDivergence === 'ALIGNED_SELL' || m15.liquiditySweep.type === 'BEARISH_SWEEP'
          ? 'RESISTED'
          : anyDepthObserved || anyCvdObserved
            ? 'SUPPORTED'
            : 'THIN_OR_TRAP';

  const nearestSupport = Number(Math.max(m15.support50, h1.support50).toFixed(2));
  const nearestResistance = Number(Math.min(m15.resistance50, h1.resistance50).toFixed(2));
  const liqSupportDetail =
    liquiditySupportState === 'THIN_OR_TRAP'
      ? `سيولة خادعة أو غير مؤكدة: ${!anyDepthObserved && !anyCvdObserved ? 'بيانات العمق والتدفق غير مكتملة' : breakoutVerdict}`
      : !anyDepthObserved
        ? `عمق دفتر الأوامر غير متاح · دعم $${nearestSupport} / مقاومة $${nearestResistance}`
        : `توازن دفتر الأوامر ${activeOrderbookImbalancePct >= 0 ? '+' : ''}${activeOrderbookImbalancePct}% · دعم $${nearestSupport} / مقاومة $${nearestResistance}`;

  // Pillar 1: Directional Bias
  const directionalBiasValue: TrendBias =
    bullishProbPct >= 57 ? 'BULLISH' : bearishProbPct >= 57 ? 'BEARISH' : 'NEUTRAL';
  const directionalSummary = `رجحان ${directionalBiasValue === 'BULLISH' ? 'صاعد' : directionalBiasValue === 'BEARISH' ? 'هابط' : 'محايد'} (${bullishProbPct}% صعود / ${bearishProbPct}% هبوط) عبر 1D:${d1.trendBias} و4H:${h4.trendBias}.`;

  // Pillar 4: Execution Eligibility (plan-specific: Spot LONG allowed on spotActionableAllowed)
  const spotReady = dataIntegrity ? isPlanDataReady(dataIntegrity, 'SPOT') : true;
  const futuresReady = dataIntegrity ? isPlanDataReady(dataIntegrity, 'FUTURES') : true;
  const spotOnlyMode = spotReady && !futuresReady;
  let executionState: ExecutionEligibilityState = 'BLOCKED';
  let executionReason = hardFilter.blockedReason || 'شروط التنفيذ الصارمة غير مكتملة';
  if (dataIntegrity && !spotReady) {
    executionState = 'BLOCKED';
    executionReason =
      dataIntegrity.spotBlockedReasons[0] ||
      dataIntegrity.blockedReasons[0] ||
      'بوابة سلامة بيانات Spot تمنع التنفيذ حالياً';
  } else if (spotOnlyMode && directionalBiasValue === 'BEARISH') {
    executionState = 'WATCH_ONLY';
    executionReason =
      dataIntegrity?.futuresBlockedReasons[0] ||
      'السوق الفوري (Spot) يدعم الشراء فقط بينما العقود محجوبة';
  } else if (hardFilter.passed) {
    const bearishSweepConfirmed =
      m15.liquiditySweep.type === 'BEARISH_SWEEP' &&
      (m15.rejectionBias === 'BEARISH_REJECTION' ||
        (m15.liquiditySweep.sweptLevel !== null && m15.latestClosed.close < m15.liquiditySweep.sweptLevel));
    const bullishSweepConfirmed =
      m15.liquiditySweep.type === 'BULLISH_SWEEP' &&
      (m15.rejectionBias === 'BULLISH_ABSORPTION' ||
        (m15.liquiditySweep.sweptLevel !== null && m15.latestClosed.close > m15.liquiditySweep.sweptLevel));
    const opposingSweepChallengesBias =
      (directionalBiasValue === 'BULLISH' && bearishSweepConfirmed) ||
      (directionalBiasValue === 'BEARISH' && bullishSweepConfirmed);
    const opposingPositioningChallengesBias =
      (directionalBiasValue === 'BULLISH' && positioningState === 'NEW_SHORTS') ||
      (directionalBiasValue === 'BEARISH' && positioningState === 'NEW_LONGS');
    const alignedCvdContradictsBias =
      spotCvdObserved &&
      futCvdObserved &&
      cvdAligned &&
      ((directionalBiasValue === 'BULLISH' && spotCvd4hUsd <= -MATERIAL_CVD_4H_USD && flow.futuresCvd4hUsd <= -MATERIAL_CVD_4H_USD) ||
        (directionalBiasValue === 'BEARISH' && spotCvd4hUsd >= MATERIAL_CVD_4H_USD && flow.futuresCvd4hUsd >= MATERIAL_CVD_4H_USD));
    const spotSellingContradictsBullBias =
      directionalBiasValue === 'BULLISH' &&
      spotCvdObserved &&
      spotCvd4hUsd <= -MATERIAL_CVD_4H_USD &&
      spotCvd15mUsd <= 0;

    if (
      regime === 'SHORT_SQUEEZE' ||
      breakoutState === 'FAKEOUT_TRAP' ||
      opposingSweepChallengesBias ||
      opposingPositioningChallengesBias ||
      alignedCvdContradictsBias ||
      spotSellingContradictsBullBias
    ) {
      executionState = 'WATCH_ONLY';
      executionReason = opposingSweepChallengesBias
        ? 'رُصد سحب سيولة مضاد للانحياز الاتجاهي مع رفض سعري — بانتظار إعادة تأكيد الاتجاه.'
        : opposingPositioningChallengesBias
          ? 'تموضع العقود المفتوحة يعاكس الانحياز الاتجاهي — بانتظار توافق التموضع.'
          : alignedCvdContradictsBias || spotSellingContradictsBullBias
            ? 'تدهور أو تعارض تدفق CVD يعاكس الاتجاه المطلوب — بانتظار تحسن التدفق.'
            : 'الحركة ناتجة عن تصفية مراكز أو كسر كاذب — بانتظار إعادة اختبار وتدفق سبوت مؤكد.';
    } else if (spotOnlyMode) {
      executionState = 'ELIGIBLE';
      executionReason =
        'البوابة الفورية (Spot) مؤهلة لتقييم صفقات الشراء بينما تبقى خطة العقود محجوبة لحين اكتمال بيانات المشتقات.';
    } else {
      executionState = 'ELIGIBLE';
      executionReason = 'البوابة المؤسسية مفتوحة مع توافق التموضع والسيولة — مؤهل لتقييم الدخول الذكي.';
    }
  } else if (hardFilter.mtfOrDivPass || m15.isSqueeze) {
    executionState = 'WATCH_ONLY';
    executionReason = hardFilter.blockedReason || 'مراقبة الزخم والسيولة قبل فتح بوابة التنفيذ.';
  }

  // Behavior Shift Alerts (strictly gated: never dispatch or overwrite OI-driven regime state on incomplete Futures feeds)
  const canEvaluateBehaviorAlerts =
    !isRuntimeStopping(parentSignal) &&
    (dataIntegrity ? isPlanDataReady(dataIntegrity, 'FUTURES') : oiObserved);

  const nowIso = new Date().toISOString();
  if (canEvaluateBehaviorAlerts) {
    if (lastObservedRegime !== null && lastObservedRegime !== regime) {
      const canSendTg = Date.now() - lastBehaviorAlertSentAtMs >= 15 * 60_000;
      const regimeArabicMap: Record<BehaviorRegime, string> = {
        ACCUMULATION: 'تجميع مؤسسي (ACCUMULATION)',
        FRESH_LONG_BUILDUP: 'بناء مراكز شراء جديدة (FRESH LONG BUILDUP)',
        SHORT_SQUEEZE: 'تصفية مراكز بيع (SHORT SQUEEZE)',
        DISTRIBUTION: 'تصريف وضغط بيع (DISTRIBUTION)',
        BREAKOUT_CONFIRMED: 'اختراق مؤكد بالسيولة (BREAKOUT CONFIRMED)',
      };
      const tgHtml =
        `🧠 <b>تغيّر جوهري في سلوك ZEC/USDT</b> (مراقبة غير تنفيذية)\n` +
        `━━━━━━━━━━━━━━━━━━━━\n` +
        `📌 <b>الحالة الجديدة:</b> ${regimeArabicMap[regime]}\n` +
        `📊 <b>التموضع (OI):</b> ${positioningLabel}\n` +
        `💧 <b>تدفق CVD:</b> Spot ${spotCvdObserved ? `$${Math.round(spotCvd4hUsd / 1000)}k` : 'غير متاح'} | Fut ${futCvdObserved ? `$${Math.round(flow.futuresCvd4hUsd / 1000)}k` : 'غير متاح'}\n` +
        `🧭 <b>الأهلية:</b> ${executionState} (${bullishProbPct}% صعود / ${bearishProbPct}% هبوط)\n` +
        `📝 ${regimeSummary}`;

      const tgSent = canSendTg ? await sendTelegramMessage(tgHtml, parentSignal) : false;
      if (tgSent) lastBehaviorAlertSentAtMs = Date.now();

      if (!isRuntimeStopping(parentSignal)) {
        behaviorAlertsStore.unshift({
          id: `bshift-${Date.now()}`,
          regime,
          previousRegime: lastObservedRegime,
          title: `تحوّل السلوك إلى ${regimeArabicMap[regime]}`,
          detail: regimeSummary,
          positioning: positioningState,
          detectedAt: nowIso,
          telegramSent: tgSent,
        });
        if (behaviorAlertsStore.length > 25) behaviorAlertsStore.pop();
        lastObservedRegime = regime;
      }
    } else if (behaviorAlertsStore.length === 0) {
      behaviorAlertsStore.unshift({
        id: `binit-${Date.now()}`,
        regime,
        previousRegime: null,
        title: `تشخيص السلوك الحالي: ${regime.replace(/_/g, ' ')}`,
        detail: regimeSummary,
        positioning: positioningState,
        detectedAt: nowIso,
        telegramSent: false,
      });
      lastObservedRegime = regime;
    } else {
      lastObservedRegime = regime;
    }
  }

  return {
    regime,
    regimeConfidence,
    regimeSummary,
    fourPillars: {
      directionalBias: {
        bias: directionalBiasValue,
        bullishProbPct,
        bearishProbPct,
        summary: directionalSummary,
      },
      positioning: {
        state: positioningState,
        label: positioningLabel,
        detail: positioningDetail,
      },
      liquiditySupport: {
        state: liquiditySupportState,
        detail: liqSupportDetail,
      },
      executionEligibility: {
        state: executionState,
        reason: executionReason,
      },
    },
    engines: {
      relativeStrength: {
        btcPrice: btcObserved ? intel.btcPrice : 0,
        ethPrice: effectiveEthPrice,
        zecChange15mPct,
        btcChange15mPct: btcObserved ? intel.btcChange15mPct : 0,
        ethChange15mPct: effectiveEthChange15mPct,
        zecVsBtc1hPct,
        zecVsEth1hPct,
        zecVsBtc24hPct,
        zecVsEth24hPct,
        leaderStatus,
        relObserved,
        btcObserved,
      },
      whaleActivity: {
        largeBuyCount: activeLargeBuyCount,
        largeSellCount: activeLargeSellCount,
        whaleBuyUsd: activeWhaleBuyUsd,
        whaleSellUsd: activeWhaleSellUsd,
        whaleNetUsd,
        whaleBias,
        nearestBidWall: activeNearestBidWall,
        nearestAskWall: activeNearestAskWall,
        orderbookImbalancePct: activeOrderbookImbalancePct,
        whalesObserved,
        depthObserved: anyDepthObserved,
      },
      openInterest: {
        oiZec: oiObserved ? flow.oiZec : 0,
        oiUsd: oiObserved ? flow.oiUsd : 0,
        oiChange15mPct: oiObserved ? flow.oiChange15mPct : 0,
        oiChange1hPct: oiObserved ? flow.oiChange1hPct : 0,
        oiChange4hPct: oiObserved ? flow.oiChange4hPct : 0,
        oiChange24hPct: oiObserved ? flow.oiChange24hPct : 0,
        fundingRatePct: isObservedActive(flow.health.fundingAndMark) ? flow.fundingRatePct : 0,
        markPrice: isObservedActive(flow.health.fundingAndMark) ? flow.markPrice : 0,
        oiObserved,
        fundingObserved: isObservedActive(flow.health.fundingAndMark),
      },
      cvd: {
        spotVolume24hUsd,
        futuresVolume24hUsd,
        spotToFuturesRatio,
        spotCvd15mUsd,
        futuresCvd15mUsd: futCvdObserved ? flow.futuresCvd15mUsd : 0,
        spotCvd4hUsd,
        futuresCvd4hUsd: futCvdObserved ? flow.futuresCvd4hUsd : 0,
        takerBuySellRatio: takerObserved ? flow.takerBuySellRatio : 1.0,
        flowDivergence,
        spotCvdObserved,
        futuresCvdObserved: futCvdObserved,
        takerRatioObserved: takerObserved,
        futuresVolumeObserved: futTickerObserved,
      },
      liquidityRadar: {
        sweep15m: m15.liquiditySweep,
        eqPoolsCount: m15.liquidityPools.length + h1.liquidityPools.length,
        nearestSupport,
        nearestResistance,
        liqSupportNote: liqSupportDetail,
      },
      structure: {
        m15: m15.trendBias,
        h1: h1.trendBias,
        h4: h4.trendBias,
        d1: d1.trendBias,
        structureShift15m: m15.structureShift,
        structureShift4h: h4.structureShift,
        bullishProbPct,
        bearishProbPct,
      },
      volatility: {
        atrPct15m: m15.atrPct,
        bbWidthPct15m: m15.bbWidthPct,
        isSqueeze: m15.isSqueeze,
        regime: m15.volatilityRegime,
        expansionNote: m15.isSqueeze
          ? `ضغط بولينجر نشط (${m15.bbWidthPct}%) — استعداد لانفجار سعري وشيك`
          : `ATR 15m عند ${m15.atrPct}% (${m15.volatilityRegime})`,
      },
      breakout: {
        state: breakoutState,
        level: breakoutLevel,
        volumeConfirmed,
        cvdConfirmed,
        oiConfirmed,
        verdict: breakoutVerdict,
      },
    },
    behaviorAlerts: behaviorAlertsStore.slice(0, 12),
    ...(dataIntegrity ? { dataIntegrity } : {}),
  };
}

async function resolveBtcContext(
  parentSignal?: AbortSignal,
  expectedClosed15mTs?: number | null,
  evalNow?: number
): Promise<BtcContextResolution> {
  if (isRuntimeStopping(parentSignal)) {
    throw createAbortError('Market intelligence aborted');
  }

  const now = evalNow ?? Date.now();
  const effectiveTtl = Math.min(CACHE_TTL_MS, resolveMaxCacheStaleMs());
  const same15mBucket =
    cachedBtcContext !== null &&
    Math.floor(now / 900_000) === Math.floor(cachedBtcContext.ts / 900_000);
  const same1hBucket =
    cachedBtcContext !== null &&
    Math.floor(now / 3_600_000) === Math.floor(cachedBtcContext.ts / 3_600_000);
  const matchesExpected15m =
    !expectedClosed15mTs || cachedBtcContext?.latestClosed15mTs === expectedClosed15mTs;

  if (
    cachedBtcContext &&
    now - cachedBtcContext.ts <= effectiveTtl &&
    cachedBtcContext.ema200WarmupOk &&
    cachedBtcContext.provider === 'BINANCE' &&
    same15mBucket &&
    same1hBucket &&
    matchesExpected15m
  ) {
    const cacheAgeMs = Math.max(0, now - cachedBtcContext.ts);
    const isStale = cacheAgeMs > resolveMaxCacheStaleMs();
    return {
      context: cachedBtcContext,
      health: makeSourceHealth({
        status: isStale ? 'STALE' : 'AVAILABLE',
        observed: !isStale,
        sourceTimestamp: cachedBtcContext.sourceTimestamp,
        fetchedAt: cachedBtcContext.ts,
        cacheAgeMs,
        isStale,
        validationOk: true,
        provider: cachedBtcContext.provider,
      }),
    };
  }

  if (inFlightBtcPromise) {
    return inFlightBtcPromise;
  }

  const runBtcFetch = (async (): Promise<BtcContextResolution> => {
    const fetchNow = now;
    try {
      const [btcRaw15, btcRaw1h] = await Promise.all([
        fetchBinanceKlines('15m', 220, 'BTCUSDT', parentSignal),
        fetchBinanceKlines('1h', 220, 'BTCUSDT', parentSignal),
      ]);
      if (isRuntimeStopping(parentSignal)) {
        throw createAbortError('Market intelligence aborted before cache commit');
      }
      const btc15 = enrichCandles(btcRaw15, '15m', 60, fetchNow);
      const btc1h = enrichCandles(btcRaw1h, '1h', 60, fetchNow);
      const btcUsedFallback =
        btcRaw15.some((c) => c.provider === 'CRYPTOCOMPARE') ||
        btcRaw1h.some((c) => c.provider === 'CRYPTOCOMPARE');
      const btcProvider: CandleProvider = btcUsedFallback ? 'CRYPTOCOMPARE' : 'BINANCE';
      const btc15Close = resolveCandleCloseTime(btc15.latestClosed, '15m');
      const btc1hClose = resolveCandleCloseTime(btc1h.latestClosed, '1h');
      const maxLag = resolveMaxCacheStaleMs();
      const btcSourceStale =
        fetchNow - btc15Close > 900_000 + maxLag || fetchNow - btc1hClose > 3_600_000 + maxLag;

      const btcWarmupOk =
        btc15.latestClosed.ema200 !== null &&
        btc1h.latestClosed.ema200 !== null &&
        isFinitePos(btc15.latestClosed.close) &&
        isFinitePos(btc1h.latestClosed.close);

      if (btcSourceStale) {
        return {
          context: cachedBtcContext,
          health: makeSourceHealth({
            status: 'STALE',
            observed: false,
            sourceTimestamp: btc15Close,
            fetchedAt: fetchNow,
            cacheAgeMs: 0,
            isStale: true,
            validationOk: btcWarmupOk,
            provider: btcProvider,
            detail: 'BTC candle close timestamp exceeded timeframe freshness bound',
          }),
        };
      }

      if (!btcWarmupOk) {
        if (cachedBtcContext) {
          const cacheAgeMs = Math.max(0, fetchNow - cachedBtcContext.ts);
          const isStale = cacheAgeMs > resolveMaxCacheStaleMs();
          return {
            context: cachedBtcContext,
            health: makeSourceHealth({
              status: isStale ? 'STALE' : 'INVALID',
              observed: false,
              sourceTimestamp: btc15Close,
              fetchedAt: cachedBtcContext.ts,
              cacheAgeMs,
              isStale,
              validationOk: false,
              provider: btcProvider,
              detail: 'BTC candle history insufficient for EMA200 warmup',
            }),
          };
        }
        return {
          context: null,
          health: makeSourceHealth({
            status: 'INVALID',
            observed: false,
            sourceTimestamp: btc15Close,
            fetchedAt: fetchNow,
            cacheAgeMs: 0,
            isStale: false,
            validationOk: false,
            provider: btcProvider,
            detail: 'BTC candle history insufficient for EMA200 warmup',
          }),
        };
      }

      const prevClose = btc15.previousClosed?.close ?? btc15.latestClosed.open;
      const btcChange15mPct =
        prevClose > 0
          ? Number((((btc15.latestClosed.close - prevClose) / prevClose) * 100).toFixed(2))
          : 0;
      const freshBtcContext: BtcContextData = {
        ts: fetchNow,
        sourceTimestamp: btc15Close,
        latestClosed15mTs: btc15.latestClosed.timestamp,
        provider: btcProvider,
        btcPrice: Number(btc15.latestClosed.close.toFixed(2)),
        btcChange15mPct,
        btcTrend15m: btc15.trendBias,
        btcTrend1h: btc1h.trendBias,
        btcRsi15m: btc15.latestClosed.rsi14 ?? 50,
        ema200WarmupOk: true,
      };
      if (btcProvider === 'BINANCE') {
        cachedBtcContext = freshBtcContext;
      }
      return {
        context: freshBtcContext,
        health: makeSourceHealth({
          status: btcUsedFallback ? 'DEGRADED' : 'AVAILABLE',
          observed: true,
          sourceTimestamp: btc15Close,
          fetchedAt: fetchNow,
          cacheAgeMs: 0,
          isStale: false,
          validationOk: true,
          provider: btcProvider,
          ...(btcUsedFallback
            ? { detail: 'BTC market context served via CryptoCompare fallback (Binance Spot unavailable)' }
            : {}),
        }),
      };
    } catch (err) {
      if (isCancellationAbort(err, parentSignal)) {
        throw err;
      }
      if (cachedBtcContext) {
        const cacheAgeMs = Math.max(0, fetchNow - cachedBtcContext.ts);
        const isStale = cacheAgeMs > resolveMaxCacheStaleMs();
        return {
          context: cachedBtcContext,
          health: makeSourceHealth({
            status: isStale ? 'STALE' : 'DEGRADED',
            observed: !isStale,
            sourceTimestamp: cachedBtcContext.sourceTimestamp,
            fetchedAt: cachedBtcContext.ts,
            cacheAgeMs,
            isStale,
            validationOk: cachedBtcContext.ema200WarmupOk,
            provider: cachedBtcContext.provider,
            detail: err instanceof Error ? err.message : 'BTC refresh failed; serving cached context',
          }),
        };
      }
      return {
        context: null,
        health: makeSourceHealth({
          status: 'MISSING',
          observed: false,
          sourceTimestamp: null,
          fetchedAt: null,
          cacheAgeMs: null,
          isStale: false,
          validationOk: false,
          detail: err instanceof Error ? err.message : 'BTC market data unavailable',
        }),
      };
    }
  })();

  inFlightBtcPromise = trackOperation(runBtcFetch);
  try {
    return await inFlightBtcPromise;
  } finally {
    inFlightBtcPromise = null;
  }
}

async function buildMarketIntelligence(
  m15: TimeframeSnapshot,
  parentSignal?: AbortSignal,
  evalNow = Date.now()
): Promise<MarketIntelligence> {
  const resolved = await resolveBtcContext(parentSignal, m15.latestClosed.timestamp, evalNow);
  const btcCtx = resolved.context;
  const btcHealth = resolved.health;

  const zecPrev = m15.previousClosed?.close ?? m15.latestClosed.open;
  const zecChange15mPct =
    zecPrev > 0 ? ((m15.latestClosed.close - zecPrev) / zecPrev) * 100 : 0;
  const btcPrice = btcCtx?.btcPrice ?? 0;
  const btcChange15mPct = btcCtx?.btcChange15mPct ?? 0;
  const btcTrend15m: TrendBias = btcCtx?.btcTrend15m ?? 'NEUTRAL';
  const btcTrend1h: TrendBias = btcCtx?.btcTrend1h ?? 'NEUTRAL';
  const btcRsi15m = btcCtx?.btcRsi15m ?? 50;
  const zecVsBtcSpreadPct = btcCtx ? Number((zecChange15mPct - btcChange15mPct).toFixed(2)) : 0;

  let btcAlignmentNote = isSourceReady(btcHealth) ? 'BTC & ZEC balanced' : `BTC context ${btcHealth.status.toLowerCase()}`;
  if (isSourceReady(btcHealth)) {
    if (m15.trendBias === btcTrend1h && m15.trendBias !== 'NEUTRAL') {
      btcAlignmentNote = `Aligned with BTC 1H ${btcTrend1h}`;
    } else if (btcTrend1h !== 'NEUTRAL' && m15.trendBias !== 'NEUTRAL') {
      btcAlignmentNote = `Diverging from BTC 1H ${btcTrend1h}`;
    }
  }

  const perf = computePerformanceStats(m15.volatilityRegime);
  const trailingProtected = Boolean(
    activeTrade &&
      activeTrade.status === 'TP1_HIT' &&
      activeTrade.effectiveStopLoss !== activeTrade.initialStopLoss
  );

  return {
    btcPrice,
    btcChange15mPct,
    btcTrend15m,
    btcTrend1h,
    btcRsi15m,
    zecVsBtcSpreadPct,
    btcAlignmentNote,
    vwap15m: m15.vwap,
    vwapDistancePct: m15.vwapDistancePct,
    structure15m: m15.structureShift,
    volatilityRegime: m15.volatilityRegime,
    bbWidthPct: m15.bbWidthPct,
    isSqueeze: m15.isSqueeze,
    effectiveRiskPct: perf.effectiveRiskPct,
    trailingProtected,
    btcHealth,
  };
}

async function fetchTicker24h(
  fallbackCandles: RawCandle[],
  parentSignal?: AbortSignal,
  now = Date.now()
): Promise<Ticker24h> {
  const timeoutMs = resolveRequestTimeoutMs(8000);
  for (const base of BINANCE_BASES) {
    if (isRuntimeStopping(parentSignal)) {
      throw createAbortError('Ticker fetch aborted');
    }
    try {
      const url = `${base}/api/v3/ticker/24hr?symbol=${SYMBOL}`;
      const data = await fetchJsonWithTimeout(url, timeoutMs, parentSignal);
      if (
        !isPlainObject(data) ||
        !isFinitePos(data.lastPrice) ||
        !isFinitePos(data.highPrice) ||
        !isFinitePos(data.lowPrice) ||
        !isFiniteNonNeg(data.quoteVolume) ||
        !isFiniteNum(data.priceChange) ||
        !isFiniteNum(data.priceChangePercent)
      ) {
        throw new Error(`Invalid ticker 24hr payload from ${base}`);
      }
      return {
        symbol: 'ZEC/USDT',
        lastPrice: Number(data.lastPrice),
        priceChange: Number(data.priceChange),
        priceChangePercent: Number(data.priceChangePercent),
        highPrice: Number(data.highPrice),
        lowPrice: Number(data.lowPrice),
        quoteVolume: Number(data.quoteVolume),
        source: base.includes('vision') ? 'Binance Market Data' : 'Binance Spot',
        closeTime: isFinitePos(data.closeTime) ? Number(data.closeTime) : null,
        isFallback: false,
      };
    } catch (err) {
      if (isCancellationAbort(err, parentSignal)) {
        throw err;
      }
      // try next
    }
  }

  if (isRuntimeStopping(parentSignal)) {
    throw createAbortError('Ticker fallback aborted');
  }

  const closedFallback = extractConfirmedClosedCandles(fallbackCandles, '15m', now);
  const last96 = closedFallback.slice(-96);
  if (last96.length === 0) {
    throw new Error('Ticker fallback unavailable: empty candle history');
  }
  const first = last96[0];
  const last = last96[last96.length - 1];
  const change = last.close - first.open;
  const pct = first.open > 0 ? (change / first.open) * 100 : 0;
  const allCryptoCompare = last96.every((c) => c.provider === 'CRYPTOCOMPARE');
  const allBinance = last96.every((c) => c.provider === 'BINANCE');
  const fallbackSource =
    allCryptoCompare || last.provider === 'CRYPTOCOMPARE'
      ? 'CryptoCompare Fallback'
      : allBinance || last.provider === 'BINANCE'
        ? 'Binance Closed-Candle Fallback'
        : 'Closed-Candle Fallback';
  return {
    symbol: 'ZEC/USDT',
    lastPrice: last.close,
    priceChange: Number(change.toFixed(4)),
    priceChangePercent: Number(pct.toFixed(2)),
    highPrice: Math.max(...last96.map((c) => c.high)),
    lowPrice: Math.min(...last96.map((c) => c.low)),
    quoteVolume: last96.reduce((acc, c) => acc + c.volume * c.close, 0),
    source: fallbackSource,
    closeTime: resolveCandleCloseTime(last, '15m'),
    isFallback: true,
  };
}

function scoreToGrade(score: number): AxisGrade {
  if (score >= 70) return 'STRONG';
  if (score >= 48) return 'MODERATE';
  return 'WEAK';
}

function buildAnalyticalPlanForMarket(params: {
  market: TradePlanMarket;
  requestedDirection: 'LONG' | 'SHORT';
  opportunityState: OpportunityState;
  m15: TimeframeSnapshot;
  h1: TimeframeSnapshot;
  h4: TimeframeSnapshot;
  d1: TimeframeSnapshot;
  livePrice: number;
  fundingRatePct: number;
  slippageBufferPct: number;
  flowDeteriorating: boolean;
  fakeBreakout: boolean;
  eligibilityBlockedReasons: string[];
}): TradePlan {
  const {
    market,
    requestedDirection,
    opportunityState,
    m15,
    h1,
    h4,
    d1,
    livePrice,
    fundingRatePct,
    slippageBufferPct,
    flowDeteriorating,
    fakeBreakout,
    eligibilityBlockedReasons,
  } = params;

  const isSpotBlockedByBear = market === 'SPOT' && requestedDirection === 'SHORT';
  const direction: TradePlan['direction'] = isSpotBlockedByBear ? 'NO_TRADE' : requestedDirection;
  const isLong = requestedDirection === 'LONG';
  const atr = m15.latestClosed.atr14 ?? Math.max(0.5, livePrice * 0.01);

  // 1. Structural Entry Zone (not blindly current price)
  const bullOb = m15.orderBlocks.find((ob) => ob.type === 'BULLISH') ?? h1.orderBlocks.find((ob) => ob.type === 'BULLISH');
  const bearOb = m15.orderBlocks.find((ob) => ob.type === 'BEARISH') ?? h1.orderBlocks.find((ob) => ob.type === 'BEARISH');
  const bullFvg = m15.fvgs.find((f) => f.type === 'BULLISH');
  const bearFvg = m15.fvgs.find((f) => f.type === 'BEARISH');

  let entryLow: number;
  let entryHigh: number;
  let entryBasis: string;

  if (isLong) {
    if (bullOb && bullOb.high <= livePrice * 1.015) {
      entryLow = bullOb.low;
      entryHigh = bullOb.high;
      entryBasis = `منطقة Order Block شرائية (${bullOb.timeLabel})`;
    } else if (bullFvg && bullFvg.high <= livePrice * 1.015) {
      entryLow = bullFvg.low;
      entryHigh = bullFvg.high;
      entryBasis = `منطقة فجوة قيمة عادلة FVG شرائية (${bullFvg.timeLabel})`;
    } else {
      const anchor = Math.min(livePrice, Math.max(m15.support50, m15.vwap * 0.996));
      entryLow = Number((anchor - 0.3 * atr).toFixed(2));
      entryHigh = Number((anchor + 0.15 * atr).toFixed(2));
      entryBasis = 'منطقة ارتداد هيكلي قرب VWAP / دعم 15m';
    }
  } else {
    if (bearOb && bearOb.low >= livePrice * 0.985) {
      entryLow = bearOb.low;
      entryHigh = bearOb.high;
      entryBasis = `منطقة Order Block بيعية (${bearOb.timeLabel})`;
    } else if (bearFvg && bearFvg.low >= livePrice * 0.985) {
      entryLow = bearFvg.low;
      entryHigh = bearFvg.high;
      entryBasis = `منطقة فجوة قيمة عادلة FVG بيعية (${bearFvg.timeLabel})`;
    } else {
      const anchor = Math.max(livePrice, Math.min(m15.resistance50, m15.vwap * 1.004));
      entryLow = Number((anchor - 0.15 * atr).toFixed(2));
      entryHigh = Number((anchor + 0.3 * atr).toFixed(2));
      entryBasis = 'منطقة رفض هيكلي قرب VWAP / مقاومة 15m';
    }
  }

  const optimalEntry = Number(((entryLow + entryHigh) / 2).toFixed(2));
  const entryDistancePct =
    livePrice > 0 ? Number((Math.abs(livePrice - optimalEntry) / livePrice * 100).toFixed(2)) : 0;

  // 2. Structural Stop Loss + ATR buffer
  const invalidationLevel = isLong
    ? Number(Math.min(m15.swingLow30, entryLow).toFixed(2))
    : Number(Math.max(m15.swingHigh30, entryHigh).toFixed(2));
  const atrBuffer = Number((0.45 * atr).toFixed(2));
  const rawSl = isLong ? invalidationLevel - atrBuffer : invalidationLevel + atrBuffer;
  // Clamp min/max stop distance so R:R remains realistic
  const minStopDist = optimalEntry * 0.0065;
  const maxStopDist = optimalEntry * 0.042;
  const dist = Math.max(minStopDist, Math.min(maxStopDist, Math.abs(optimalEntry - rawSl)));
  const slPrice = Number((isLong ? optimalEntry - dist : optimalEntry + dist).toFixed(2));
  const slDistPct = optimalEntry > 0 ? Number(((dist / optimalEntry) * 100).toFixed(2)) : 0;
  const slBasis = isLong
    ? `أسفل قاع الهيكل ($${invalidationLevel.toFixed(2)}) + 0.45 ATR`
    : `أعلى قمة الهيكل ($${invalidationLevel.toFixed(2)}) + 0.45 ATR`;

  // 3. Targets anchored to next Liquidity / Support & Resistance
  const candidatesLong = [
    m15.resistance50,
    h1.resistance50,
    h4.resistance50,
    d1.resistance50,
    ...m15.liquidityPools.filter((p) => p.type === 'EQH').map((p) => p.price),
    ...h1.liquidityPools.filter((p) => p.type === 'EQH').map((p) => p.price),
  ]
    .filter((p) => p > optimalEntry + dist * 1.15)
    .sort((a, b) => a - b);

  const candidatesShort = [
    m15.support50,
    h1.support50,
    h4.support50,
    d1.support50,
    ...m15.liquidityPools.filter((p) => p.type === 'EQL').map((p) => p.price),
    ...h1.liquidityPools.filter((p) => p.type === 'EQL').map((p) => p.price),
  ]
    .filter((p) => p < optimalEntry - dist * 1.15)
    .sort((a, b) => b - a);

  const projTp1 = Number((isLong ? optimalEntry + dist * 1.6 : optimalEntry - dist * 1.6).toFixed(2));
  const projTp2 = Number((isLong ? optimalEntry + dist * 2.6 : optimalEntry - dist * 2.6).toFixed(2));
  const projTp3 = Number((isLong ? optimalEntry + dist * 3.8 : optimalEntry - dist * 3.8).toFixed(2));

  const structList = isLong ? candidatesLong : candidatesShort;
  const tp1 = Number((structList[0] ?? projTp1).toFixed(2));
  const tp2Raw = structList.find((p) => (isLong ? p > tp1 + dist * 0.5 : p < tp1 - dist * 0.5)) ?? projTp2;
  const tp2 = Number(tp2Raw.toFixed(2));
  const tp3Raw = structList.find((p) => (isLong ? p > tp2 + dist * 0.7 : p < tp2 - dist * 0.7)) ?? projTp3;
  const tp3 = Number(tp3Raw.toFixed(2));

  // 4. Raw & Net R:R (accounting for Spot vs Futures fees, funding, slippage)
  const rawRrTp1 = dist > 0 ? Number((Math.abs(tp1 - optimalEntry) / dist).toFixed(2)) : 0;
  const rawRrTp2 = dist > 0 ? Number((Math.abs(tp2 - optimalEntry) / dist).toFixed(2)) : 0;
  const rawRrTp3 = dist > 0 ? Number((Math.abs(tp3 - optimalEntry) / dist).toFixed(2)) : 0;

  const estimatedFeePct = market === 'FUTURES' ? 0.1 : 0.2; // round-trip taker/maker blended
  const fundingCostPct =
    market === 'FUTURES'
      ? Number(((isLong ? fundingRatePct : -fundingRatePct) * 2).toFixed(4)) // ~2 funding periods estimate
      : 0;
  const totalFrictionPct = estimatedFeePct + Math.max(0, fundingCostPct) + slippageBufferPct;
  const frictionInR = slDistPct > 0 ? totalFrictionPct / slDistPct : 0;

  const planProfile = getTradeModeProfile();
  const netRrTp1 = Number(Math.max(0, rawRrTp1 - frictionInR).toFixed(2));
  const netRrTp2 = Number(Math.max(0, rawRrTp2 - frictionInR).toFixed(2));
  const acceptable =
    !isSpotBlockedByBear &&
    netRrTp1 >= planProfile.minRrTp1 &&
    netRrTp2 >= planProfile.minNetRrTp2;

  const finalState: OpportunityState = isSpotBlockedByBear
    ? 'BLOCKED'
    : !acceptable && opportunityState === 'CONFIRMED'
      ? 'BLOCKED'
      : opportunityState;

  const invalidationConditions: TradePlanInvalidationCondition[] = [
    {
      label: `كسر مستوى إبطال الهيكل ($${invalidationLevel.toFixed(2)})`,
      triggered: isLong ? livePrice < invalidationLevel : livePrice > invalidationLevel,
      detail: isLong
        ? `إغلاق أسفل $${invalidationLevel.toFixed(2)} يلغي فرضية الدعم الهيكلي.`
        : `إغلاق أعلى $${invalidationLevel.toFixed(2)} يلغي فرضية المقاومة الهيكلية.`,
    },
    {
      label: 'فشل تأكيد الاختراق (Fake Breakout)',
      triggered: fakeBreakout,
      detail: fakeBreakout
        ? 'تم رصد عودة داخل النطاق / Sweep مضاد.'
        : 'مراقبة ثبات الإغلاق خارج مستوى السيولة.',
    },
    {
      label: 'تدهور تدفق السيولة (CVD & Whales)',
      triggered: flowDeteriorating,
      detail: flowDeteriorating
        ? 'تضارب أو تحول سلبي في تدفق Spot/Futures CVD.'
        : 'التدفق لا يعاكس السيناريو حالياً.',
    },
    {
      label: 'تقادم الخطة أو توسع التقلب المفرط',
      triggered: finalState === 'EXPIRED' || (isSpotBlockedByBear && eligibilityBlockedReasons.length > 0),
      detail: isSpotBlockedByBear
        ? 'سوق Spot مخصص لفرص الشراء (LONG) فقط.'
        : 'صلاحية الخطة 90 دقيقة ما لم تتفعل عند منطقة الدخول.',
    },
  ];

  const tradeManagementRules = [
    `تحقيق TP1 ($${tp1.toFixed(2)}): إغلاق 40% من المركز ونقل وقف الخسارة إلى نقطة الدخول (Breakeven).`,
    `تجاوز +2.0R: تفعيل قفل الربح المتحرك (+0.5R) وحماية المركز نحو TP2 ($${tp2.toFixed(2)}).`,
    'ضعف الزخم (هبوط ADX < 20 أو انعكاس Spot CVD): تقليص المخاطرة قبل الوصول للوقف.',
    'خروج تحليلي مبكر فوراً عند تحقق أي من شروط الإبطال الهيكلية أعلاه.',
  ];

  const nowIso = new Date().toISOString();
  const expiresAt = new Date(Date.now() + 90 * 60_000).toISOString();

  return {
    id: `plan-${market.toLowerCase()}-${Date.now()}`,
    version: 1,
    market,
    direction,
    opportunityState: finalState,
    entryZone: {
      low: Number(Math.min(entryLow, entryHigh).toFixed(2)),
      high: Number(Math.max(entryLow, entryHigh).toFixed(2)),
      optimal: optimalEntry,
      structureBasis: entryBasis,
      distancePct: entryDistancePct,
    },
    stopLoss: {
      price: slPrice,
      invalidationLevel,
      atrBuffer,
      distancePct: slDistPct,
      basis: slBasis,
    },
    targets: {
      tp1,
      tp2,
      tp3,
      tp1Basis: structList[0]
        ? isLong
          ? 'منطقة سيولة / مقاومة تالية'
          : 'منطقة سيولة / دعم تالي'
        : 'هدف ممتد 1.6R',
      tp2Basis: structList[1]
        ? isLong
          ? 'مستوى هيكلي أعلى / EQH'
          : 'مستوى هيكلي أدنى / EQL'
        : 'هدف ممتد 2.6R',
      tp3Basis: structList[2]
        ? isLong
          ? 'منطقة عرض كبرى (4H/1D)'
          : 'منطقة طلب كبرى (4H/1D)'
        : 'هدف ممتد 3.8R',
    },
    riskReward: {
      rawRrTp1,
      rawRrTp2,
      rawRrTp3,
      netRrTp1,
      netRrTp2,
      estimatedFeePct,
      fundingCostPct,
      slippageBufferPct,
      acceptable,
    },
    invalidationConditions,
    tradeManagementRules,
    manualDecisionNotice:
      'خطة تحليلية فقط — لا يتم إرسال أي أوامر تنفيذ تلقائية للمنصة وتحتاج قراراً يدوياً.',
    versionReason: isSpotBlockedByBear
      ? 'البيع المكشوف غير متاح في Spot (LONG فقط)'
      : `توليد خطة ${market} (${direction}) — ${finalState}`,
    createdAt: nowIso,
    expiresAt,
  };
}

function computeZecRadar(
  m15: TimeframeSnapshot,
  h1: TimeframeSnapshot,
  h4: TimeframeSnapshot,
  d1: TimeframeSnapshot,
  ticker: Ticker24h,
  hardFilter: HardFilterStatus,
  flow: FuturesAndFlowSnapshot,
  behavior: BehaviorIntelligence,
  parentSignal?: AbortSignal,
  dataIntegrity?: DataIntegrityReport,
  spotCvdObserved = true,
  now = Date.now()
): ZecIntelligenceRadar {
  const livePrice = ticker.lastPrice;
  const spotCvd15m = behavior.engines.cvd.spotCvd15mUsd;
  const spotCvd4h = behavior.engines.cvd.spotCvd4hUsd;
  const futCvd4h = behavior.engines.cvd.futuresCvd4hUsd;
  const oiObserved = isObservedActive(flow.health.openInterest);
  const futCvdObserved = isObservedActive(flow.health.futuresCvd);
  const fundingObserved = isObservedActive(flow.health.fundingAndMark);
  const topLsObserved = isObservedActive(flow.health.topLsRatio);
  const globalLsObserved = isObservedActive(flow.health.globalLsRatio);
  const relObserved = isObservedActive(flow.health.relativeStrength);
  const spotDepthActive =
    flow.spotDepthObserved && (!flow.health.spotDepth || isObservedActive(flow.health.spotDepth));
  const futuresDepthActive =
    flow.futuresDepthObserved && isObservedActive(flow.health.futuresDepth);
  const spotTradesActive =
    flow.spotTradesObserved && (!flow.health.spotTrades || isObservedActive(flow.health.spotTrades));
  const futTradesActive =
    flow.futTradesObserved && (!flow.health.futuresTrades || isObservedActive(flow.health.futuresTrades));
  const anyDepthObserved = spotDepthActive || futuresDepthActive;
  const whalesObserved = spotTradesActive || futTradesActive;

  const effectiveSpotImbalancePct = spotDepthActive ? flow.spotOrderbookImbalancePct : 0;
  const effectiveOrderbookImbalancePct = anyDepthObserved ? flow.orderbookImbalancePct : 0;
  const effectiveMarkPrice = fundingObserved ? flow.markPrice : 0;
  const effectiveFundingRatePct = fundingObserved ? flow.fundingRatePct : 0;
  const effectiveTopLsRatio = topLsObserved ? flow.topTraderLongShortRatio : 1.0;
  const effectiveGlobalLsRatio = globalLsObserved ? flow.globalAccountLongShortRatio : 1.0;
  const effectiveSpotCvdObserved =
    spotCvdObserved && (!dataIntegrity || isObservedActive(dataIntegrity.zecSpot));
  const effectiveOiZec = oiObserved ? flow.oiZec : 0;
  const effectiveOiUsd = oiObserved ? flow.oiUsd : 0;
  const effectiveOiChange15m = oiObserved ? flow.oiChange15mPct : 0;
  const effectiveOiChange1h = oiObserved ? flow.oiChange1hPct : 0;
  const effectiveOiChange4h = oiObserved ? flow.oiChange4hPct : 0;

  const spotAccumSignal: 'ACCUMULATING' | 'DISTRIBUTING' | 'BALANCED' =
    effectiveSpotCvdObserved && spotCvd4h <= -MATERIAL_CVD_4H_USD
      ? 'DISTRIBUTING'
      : effectiveSpotCvdObserved && spotCvd4h >= MATERIAL_CVD_4H_USD
        ? 'ACCUMULATING'
        : spotDepthActive && effectiveSpotImbalancePct >= 10
          ? 'ACCUMULATING'
          : spotDepthActive && effectiveSpotImbalancePct <= -10
            ? 'DISTRIBUTING'
            : 'BALANCED';

  const basisPct =
    fundingObserved && livePrice > 0 && effectiveMarkPrice > 0
      ? Number((((effectiveMarkPrice - livePrice) / livePrice) * 100).toFixed(3))
      : 0;

  const positioningState = behavior.fourPillars.positioning.state;
  const liquidationPressure: 'SHORT_SQUEEZE_RISK' | 'LONG_FLUSH_RISK' | 'LOW' =
    positioningState === 'SHORT_COVERING' || (fundingObserved && effectiveFundingRatePct <= -0.008)
      ? 'SHORT_SQUEEZE_RISK'
      : positioningState === 'LONG_LIQUIDATION' ||
          (oiObserved && topLsObserved && effectiveTopLsRatio > 2.3 && effectiveOiChange1h < -0.25)
        ? 'LONG_FLUSH_RISK'
        : 'LOW';

  // 6 Cross-Market Scenarios (Threshold-aligned with BehaviorIntelligence 1H price & multi-TF OI context)
  const zecPrev1h = h1.previousClosed?.close ?? h1.latestClosed.open;
  const zecChange1hPct =
    zecPrev1h > 0 ? Number((((h1.latestClosed.close - zecPrev1h) / zecPrev1h) * 100).toFixed(2)) : 0;
  const priceUp = zecChange1hPct > POSITIONING_PRICE_MOVE_PCT;
  const priceDown = zecChange1hPct < -POSITIONING_PRICE_MOVE_PCT;
  const priceFlat = !priceUp && !priceDown;
  const oi4hFallingWithout15mRecovery =
    effectiveOiChange4h <= POSITIONING_OI_UNWIND_PCT && effectiveOiChange15m < OI_15M_RECOVERY_MIN_PCT;
  const oi4hRisingAnd15mPositive =
    effectiveOiChange4h >= POSITIONING_OI_BUILD_PCT && effectiveOiChange15m > 0;
  const oiUp =
    oiObserved &&
    ((effectiveOiChange1h >= POSITIONING_OI_BUILD_PCT && !oi4hFallingWithout15mRecovery) ||
      (effectiveOiChange15m >= 0.15 && effectiveOiChange4h >= 0.35 && effectiveOiChange1h > 0));
  const oiDown =
    oiObserved &&
    ((effectiveOiChange1h <= POSITIONING_OI_UNWIND_PCT && !oi4hRisingAnd15mPositive) ||
      oi4hFallingWithout15mRecovery);
  const fakeBreakoutActive = behavior.engines.breakout.state === 'FAKEOUT_TRAP';
  const spotCvd4hLabel = effectiveSpotCvdObserved ? `$${Math.round(spotCvd4h / 1000)}k` : 'غير متاح';

  const scenarios: CrossMarketScenario[] = [
    {
      id: 'LONG_BUILDUP',
      conditionAr: 'السعر ↑ + OI ↑ + Spot Flow إيجابي',
      interpretationAr: 'بناء مراكز شراء محتمل',
      actionAr: 'مراقبة LONG',
      active: priceUp && oiUp && effectiveSpotCvdObserved && spotCvd4h > 0 && spotCvd15m > -MATERIAL_CVD_15M_USD,
      confidenceNote: oiObserved
        ? `1H ${zecChange1hPct.toFixed(2)}% · OI ${effectiveOiChange1h}% · Spot CVD ${spotCvd4hLabel}`
        : `1H ${zecChange1hPct.toFixed(2)}% · OI غير متاح · Spot CVD ${spotCvd4hLabel}`,
    },
    {
      id: 'SHORT_COVERING',
      conditionAr: 'السعر ↑ + OI ↓',
      interpretationAr: 'احتمال Short Covering',
      actionAr: 'عدم اعتبارها شراء جديد',
      active: priceUp && oiDown,
      confidenceNote: oiObserved
        ? `السعر صعد مع تراجع OI (${effectiveOiChange1h}%) — إغلاق بيع`
        : 'بيانات العقود المفتوحة OI غير متاحة',
    },
    {
      id: 'SHORT_BUILDUP',
      conditionAr: 'السعر ↓ + OI ↑',
      interpretationAr: 'بناء مراكز بيع محتمل',
      actionAr: 'مراقبة SHORT',
      active: priceDown && oiUp,
      confidenceNote: oiObserved
        ? `هبوط ${zecChange1hPct.toFixed(2)}% مع زيادة العقود (${effectiveOiChange1h}%)`
        : `هبوط ${zecChange1hPct.toFixed(2)}% · بيانات العقود المفتوحة OI غير متاحة`,
    },
    {
      id: 'LIQUIDATION_UNWIND',
      conditionAr: 'السعر ↓ + OI ↓',
      interpretationAr: 'إغلاق مراكز أو تصفية',
      actionAr: 'انتظار الاستقرار',
      active: priceDown && oiDown,
      confidenceNote: oiObserved
        ? `انخفاض السعر وتراجع العقود المفتوحة (${effectiveOiChange1h}%)`
        : 'بيانات العقود المفتوحة OI غير متاحة',
    },
    {
      id: 'SPOT_ACCUMULATION',
      conditionAr: 'السعر ثابت + Spot Accumulation',
      interpretationAr: 'احتمال تجميع',
      actionAr: 'مراقبة مبكرة',
      active: priceFlat && spotAccumSignal === 'ACCUMULATING',
      confidenceNote: `تذبذب محدود مع تدفق Spot إيجابي (${spotCvd4hLabel})`,
    },
    {
      id: 'FAKE_BREAKOUT',
      conditionAr: 'السعر يخترق مقاومة ثم يعود أسفلها',
      interpretationAr: 'Fake Breakout',
      actionAr: 'إلغاء صلاحية الاختراق',
      active: fakeBreakoutActive,
      confidenceNote: behavior.engines.breakout.verdict,
    },
  ];

  const activeScenario = scenarios.find((s) => s.active);
  const activeScenarioId = activeScenario ? activeScenario.id : 'NEUTRAL_WAIT';

  const cvdPairAligned =
    effectiveSpotCvdObserved &&
    futCvdObserved &&
    (dataIntegrity ? dataIntegrity.futuresCvd.status === 'AVAILABLE' : flow.health.futuresCvd.status === 'AVAILABLE');
  const divergenceLabel = !effectiveSpotCvdObserved || !futCvdObserved
    ? 'Cross-Market Flow Incomplete'
    : !cvdPairAligned
      ? 'Spot/Futures Windows Misaligned (Comparison Unavailable)'
      : spotCvd4h > 0 && futCvd4h < 0
        ? 'Spot Accumulating vs Futures Selling (اختلاف إيجابي)'
        : spotCvd4h < 0 && futCvd4h > 0
          ? 'Futures Chasing vs Spot Selling (حذر سيولة)'
          : spotCvd4h > 0 && futCvd4h > 0
            ? 'Spot & Futures Aligned Buying (توافق شرائي)'
            : spotCvd4h < 0 && futCvd4h < 0
              ? 'Spot & Futures Aligned Selling (ضغط بيعي مشترك)'
              : 'Balanced Cross-Market Flow';

  // 4 Separate Evaluation Axes (No single blended score; missing feeds receive 0 credit)
  // Axis 1: Directional Bias
  const h4Score = h4.trendBias !== 'NEUTRAL' ? 35 : 15;
  const d1Score = d1.trendBias !== 'NEUTRAL' ? 35 : 15;
  const alignBonus = h4.trendBias === d1.trendBias && h4.trendBias !== 'NEUTRAL' ? 18 : 5;
  const relBonus = relObserved
    ? behavior.engines.relativeStrength.leaderStatus === 'OUTPERFORMING'
      ? 12
      : 6
    : 0;
  const dirScore = Math.min(100, h4Score + d1Score + alignBonus + relBonus);
  const directionalBias = behavior.fourPillars.directionalBias.bias;

  // Preferred directional candidate for structural trade plan
  const candidateDirection: 'LONG' | 'SHORT' =
    directionalBias === 'BULLISH'
      ? 'LONG'
      : directionalBias === 'BEARISH'
        ? 'SHORT'
        : h4.trendBias === 'BULLISH'
          ? 'LONG'
          : 'SHORT';
  const isLongCandidate = candidateDirection === 'LONG';
  const flowDiv = behavior.engines.cvd.flowDivergence;
  const whaleBias = behavior.engines.whaleActivity.whaleBias;
  const spotSellingMasksFuturesLong =
    effectiveSpotCvdObserved &&
    spotCvd4h <= -MATERIAL_CVD_4H_USD &&
    spotCvd15m <= 0;
  const spotBuyingOpposesFuturesShort =
    effectiveSpotCvdObserved &&
    spotCvd4h >= MATERIAL_CVD_4H_USD &&
    spotCvd15m >= 0;

  // Axis 2: Positioning Quality (Direction-aware)
  let posScore = 45;
  if (isLongCandidate) {
    const longCvdOpposed = flowDiv === 'ALIGNED_SELL' || spotSellingMasksFuturesLong;
    if (positioningState === 'NEW_LONGS') posScore += longCvdOpposed ? 8 : 28;
    else if (
      positioningState === 'NEW_SHORTS' ||
      positioningState === 'SHORT_COVERING' ||
      positioningState === 'LONG_LIQUIDATION'
    ) {
      posScore -= 18;
    }
    if (flowDiv === 'ALIGNED_BUY') posScore += 18;
    else if (flowDiv === 'SPOT_LED') posScore += 10;
    else if (flowDiv === 'ALIGNED_SELL') posScore -= 16;
    else if (flowDiv === 'FUTURES_LED' && spotSellingMasksFuturesLong) posScore -= 12;
  } else {
    const shortCvdOpposed =
      flowDiv === 'ALIGNED_BUY' || (flowDiv === 'SPOT_LED' && spotBuyingOpposesFuturesShort);
    if (positioningState === 'NEW_SHORTS') posScore += shortCvdOpposed ? 8 : 28;
    else if (
      positioningState === 'NEW_LONGS' ||
      positioningState === 'SHORT_COVERING' ||
      positioningState === 'LONG_LIQUIDATION'
    ) {
      posScore -= 18;
    }
    if (flowDiv === 'ALIGNED_SELL') posScore += 18;
    else if (flowDiv === 'ALIGNED_BUY') posScore -= 16;
    else if (flowDiv === 'SPOT_LED' && spotBuyingOpposesFuturesShort) posScore -= 10;
  }
  if (fundingObserved && Math.abs(effectiveFundingRatePct) < 0.03) posScore += 8;
  posScore = Math.max(10, Math.min(100, posScore));

  // Axis 3: Liquidity Confirmation (Direction-aware; opposing imbalance/flow/whales act as opposing evidence)
  let liqScore = 40;
  if (anyDepthObserved) {
    if (isLongCandidate) {
      if (effectiveOrderbookImbalancePct >= 12) liqScore += 16;
      else if (effectiveOrderbookImbalancePct <= -12) liqScore -= 14;
    } else {
      if (effectiveOrderbookImbalancePct <= -12) liqScore += 16;
      else if (effectiveOrderbookImbalancePct >= 12) liqScore -= 14;
    }
  }
  if (isLongCandidate) {
    if (m15.liquiditySweep.type === 'BULLISH_SWEEP') liqScore += 18;
    else if (m15.liquiditySweep.type === 'BEARISH_SWEEP') liqScore -= 14;
    else if (m15.liquiditySweep.type === 'SWEEP_REJECTION') liqScore -= 16;
  } else {
    if (m15.liquiditySweep.type === 'BEARISH_SWEEP') liqScore += 18;
    else if (m15.liquiditySweep.type === 'BULLISH_SWEEP') liqScore -= 14;
    else if (m15.liquiditySweep.type === 'SWEEP_REJECTION') liqScore -= 16;
  }
  if (m15.latestClosed.volumeRatio >= 1.2) liqScore += 18;
  else if (m15.latestClosed.volumeRatio < 0.9) liqScore -= 12;
  if ((whalesObserved || anyDepthObserved) && whaleBias !== 'BALANCED') {
    if (isLongCandidate) {
      if (whaleBias === 'ACCUMULATING') liqScore += 10;
      else if (whaleBias === 'DISTRIBUTING') liqScore -= 14;
    } else {
      if (whaleBias === 'DISTRIBUTING') liqScore += 10;
      else if (whaleBias === 'ACCUMULATING') liqScore -= 14;
    }
  }
  if (isLongCandidate && (flowDiv === 'ALIGNED_SELL' || spotSellingMasksFuturesLong)) {
    liqScore -= 10;
  } else if (
    !isLongCandidate &&
    (flowDiv === 'ALIGNED_BUY' || (flowDiv === 'SPOT_LED' && spotBuyingOpposesFuturesShort))
  ) {
    liqScore -= 10;
  }
  liqScore = Math.max(10, Math.min(100, liqScore));

  const bearishSweepRejection =
    m15.liquiditySweep.type === 'BEARISH_SWEEP' &&
    (m15.rejectionBias === 'BEARISH_REJECTION' ||
      (m15.liquiditySweep.sweptLevel !== null && m15.latestClosed.close < m15.liquiditySweep.sweptLevel));
  const bullishSweepReclaim =
    m15.liquiditySweep.type === 'BULLISH_SWEEP' &&
    (m15.rejectionBias === 'BULLISH_ABSORPTION' ||
      (m15.liquiditySweep.sweptLevel !== null && m15.latestClosed.close > m15.liquiditySweep.sweptLevel));
  const futuresOpposingSweep =
    (candidateDirection === 'LONG' && bearishSweepRejection) ||
    (candidateDirection === 'SHORT' && bullishSweepReclaim);
  const spotOpposingSweep = candidateDirection === 'LONG' && bearishSweepRejection;
  const futuresTrapTriggered = fakeBreakoutActive || futuresOpposingSweep;
  const spotTrapTriggered = fakeBreakoutActive || spotOpposingSweep;

  const spotFlowDeteriorating =
    isLongCandidate &&
    effectiveSpotCvdObserved &&
    spotCvd4h <= -MATERIAL_CVD_4H_USD &&
    spotCvd15m <= 0;
  const flowDeteriorating =
    (cvdPairAligned &&
      ((isLongCandidate &&
        ((spotCvd4h <= -MATERIAL_CVD_4H_USD && futCvd4h <= -MATERIAL_CVD_4H_USD) ||
          spotSellingMasksFuturesLong)) ||
        (!isLongCandidate && spotCvd4h >= MATERIAL_CVD_4H_USD && futCvd4h >= MATERIAL_CVD_4H_USD))) ||
    spotFlowDeteriorating;
  const opposingPositioningActive =
    (isLongCandidate && positioningState === 'NEW_SHORTS') ||
    (!isLongCandidate && positioningState === 'NEW_LONGS');

  // Build preliminary structural Futures Plan to verify SL Validity, Entry Distance, and Net R:R
  const prelimFuturesPlan = buildAnalyticalPlanForMarket({
    market: 'FUTURES',
    requestedDirection: candidateDirection,
    opportunityState: 'WATCH',
    m15,
    h1,
    h4,
    d1,
    livePrice,
    fundingRatePct: effectiveFundingRatePct,
    slippageBufferPct: 0.08,
    flowDeteriorating,
    fakeBreakout: futuresTrapTriggered,
    eligibilityBlockedReasons: [],
  });

  // Axis 4: Independent Execution Eligibility (decoupled between Spot & Futures plans)
  const prelimSpotPlan = buildAnalyticalPlanForMarket({
    market: 'SPOT',
    requestedDirection: candidateDirection,
    opportunityState: 'WATCH',
    m15,
    h1,
    h4,
    d1,
    livePrice,
    fundingRatePct: 0,
    slippageBufferPct: 0.05,
    flowDeteriorating,
    fakeBreakout: spotTrapTriggered,
    eligibilityBlockedReasons: [],
  });

  const radarProfile = getTradeModeProfile();
  const volatilityOk =
    m15.volatilityRegime !== 'EXTREME' && (m15.latestClosed.adx14 ?? 0) >= radarProfile.adxMin;
  const spotIntegrityOk = dataIntegrity ? isPlanDataReady(dataIntegrity, 'SPOT') : true;
  const futuresIntegrityOk = dataIntegrity ? isPlanDataReady(dataIntegrity, 'FUTURES') : true;

  // Futures Plan execution eligibility checks
  const entryDistanceOk = prelimFuturesPlan.entryZone.distancePct <= radarProfile.maxEntryDistPct;
  const slValidityOk =
    prelimFuturesPlan.stopLoss.distancePct >= radarProfile.minSlPct &&
    prelimFuturesPlan.stopLoss.distancePct <= radarProfile.maxSlPct;
  const rrOk = prelimFuturesPlan.riskReward.acceptable;

  const futuresBlockingReasons: string[] = [];
  if (dataIntegrity && !futuresIntegrityOk) {
    for (const reason of dataIntegrity.futuresBlockedReasons) {
      if (!futuresBlockingReasons.includes(reason)) futuresBlockingReasons.push(reason);
    }
  }
  if (!hardFilter.passed && hardFilter.blockedReason && !futuresBlockingReasons.includes(hardFilter.blockedReason)) {
    futuresBlockingReasons.push(hardFilter.blockedReason);
  }
  if (!entryDistanceOk) futuresBlockingReasons.push(`السعر بعيد عن منطقة الدخول الهيكلية (${prelimFuturesPlan.entryZone.distancePct}%)`);
  if (!slValidityOk) futuresBlockingReasons.push(`نطاق الوقف الهيكلي (${prelimFuturesPlan.stopLoss.distancePct}%) خارج الحدود الآمنة`);
  if (!rrOk) futuresBlockingReasons.push(`العائد للمخاطرة الصافي (${prelimFuturesPlan.riskReward.netRrTp1}:1) دون الحد المطلوب`);
  if (!volatilityOk) futuresBlockingReasons.push(`بيئة التذبذب/السيولة غير مؤهلة (${m15.volatilityRegime} · ADX ${(m15.latestClosed.adx14 ?? 0).toFixed(1)})`);
  if (positioningState === 'SHORT_COVERING' && candidateDirection === 'LONG') {
    futuresBlockingReasons.push('الصعود ناتج عن Short Covering ولا يُحسب كشراء جديد');
  }
  if (opposingPositioningActive) {
    futuresBlockingReasons.push(
      isLongCandidate
        ? 'تموضع العقود المفتوحة يظهر بناء مراكز بيع جديدة (NEW_SHORTS) معاكسة للشراء'
        : 'تموضع العقود المفتوحة يظهر بناء مراكز شراء جديدة (NEW_LONGS) معاكسة للبيع'
    );
  }
  if (flowDeteriorating) {
    futuresBlockingReasons.push('تدهور أو تعارض تدفق السيولة CVD يعاكس الاتجاه المطلوب');
  }
  if (fakeBreakoutActive) futuresBlockingReasons.push('رُصد اختراق كاذب (Fake Breakout) — إلغاء صلاحية الدخول');
  else if (futuresOpposingSweep) futuresBlockingReasons.push('رُصد سحب سيولة مضاد مع رفض سعري — تحدٍّ لاستمرار الاتجاه الحالي');

  const futuresExecEligible =
    futuresIntegrityOk &&
    hardFilter.passed &&
    entryDistanceOk &&
    slValidityOk &&
    rrOk &&
    volatilityOk &&
    futuresBlockingReasons.length === 0;

  // Spot Plan execution eligibility checks (Spot LONG-only; optional Futures data does NOT block Spot)
  const spotEntryDistOk = prelimSpotPlan.entryZone.distancePct <= radarProfile.maxEntryDistPct;
  const spotSlValidOk =
    prelimSpotPlan.stopLoss.distancePct >= radarProfile.minSlPct &&
    prelimSpotPlan.stopLoss.distancePct <= radarProfile.maxSlPct;
  const spotRrOk = prelimSpotPlan.riskReward.acceptable;

  const spotBlockingReasons: string[] = [];
  if (dataIntegrity && !spotIntegrityOk) {
    for (const reason of dataIntegrity.spotBlockedReasons) {
      if (!spotBlockingReasons.includes(reason)) spotBlockingReasons.push(reason);
    }
  }
  if (candidateDirection === 'SHORT') {
    spotBlockingReasons.push('السوق الفوري (Spot) يدعم صفقات الشراء LONG فقط');
  }
  if (!hardFilter.passed && hardFilter.blockedReason && !spotBlockingReasons.includes(hardFilter.blockedReason)) {
    spotBlockingReasons.push(hardFilter.blockedReason);
  }
  if (!spotEntryDistOk) spotBlockingReasons.push(`السعر بعيد عن منطقة الدخول الهيكلية (${prelimSpotPlan.entryZone.distancePct}%)`);
  if (!spotSlValidOk) spotBlockingReasons.push(`نطاق الوقف الهيكلي (${prelimSpotPlan.stopLoss.distancePct}%) خارج الحدود الآمنة`);
  if (!spotRrOk) spotBlockingReasons.push(`العائد للمخاطرة الصافي (${prelimSpotPlan.riskReward.netRrTp1}:1) دون الحد المطلوب`);
  if (!volatilityOk) spotBlockingReasons.push(`بيئة التذبذب/السيولة غير مؤهلة (${m15.volatilityRegime} · ADX ${(m15.latestClosed.adx14 ?? 0).toFixed(1)})`);
  if (spotFlowDeteriorating || (futuresIntegrityOk && flowDeteriorating)) {
    spotBlockingReasons.push('تدهور تدفق السيولة الفوري (Spot CVD سلبي) يعاكس خطة الشراء');
  }
  if (fakeBreakoutActive) spotBlockingReasons.push('رُصد اختراق كاذب (Fake Breakout) — إلغاء صلاحية الدخول');
  else if (spotOpposingSweep) spotBlockingReasons.push('رُصد سحب سيولة مضاد أعلى القمة (Bearish Sweep) — تحدٍّ لاستمرار الشراء');

  const spotExecEligible =
    spotIntegrityOk &&
    candidateDirection === 'LONG' &&
    hardFilter.passed &&
    spotEntryDistOk &&
    spotSlValidOk &&
    spotRrOk &&
    volatilityOk &&
    spotBlockingReasons.length === 0;

  // Final 6-State Opportunity Lifecycle
  const prevVersion = planVersionsStore[0];
  const prevInvalidated =
    prevVersion &&
    prevVersion.direction !== 'NO_TRADE' &&
    ((prevVersion.direction === 'LONG' && livePrice < prevVersion.stopLoss.invalidationLevel) ||
      (prevVersion.direction === 'SHORT' && livePrice > prevVersion.stopLoss.invalidationLevel));

  const prevExpired =
    prevVersion &&
    prevVersion.opportunityState !== 'CONFIRMED' &&
    now > Date.parse(prevVersion.expiresAt) &&
    prevVersion.direction === candidateDirection;

  // Futures Plan state (strictly requires futuresMarketReady)
  let futuresPlanState: OpportunityState = 'WATCH';
  let futuresHeadline = 'مراقبة مبكرة: بانتظار اكتمال شروط السيولة والتموضع.';
  const futuresConfirmScoreOk = radarProfile.radarRequireBothSecondary
    ? dirScore >= radarProfile.radarMinDir &&
      posScore >= radarProfile.radarMinSecondary &&
      liqScore >= radarProfile.radarMinSecondary
    : dirScore >= radarProfile.radarMinDir &&
      (posScore >= radarProfile.radarMinSecondary || liqScore >= radarProfile.radarMinSecondary);
  const spotConfirmScoreOk = radarProfile.radarRequireBothSecondary
    ? dirScore >= radarProfile.radarMinDir &&
      liqScore >= radarProfile.radarMinSecondary &&
      (!futuresIntegrityOk || posScore >= radarProfile.radarMinSecondary)
    : dirScore >= radarProfile.radarMinDir &&
      (liqScore >= radarProfile.radarMinSecondary ||
        (futuresIntegrityOk && posScore >= radarProfile.radarMinSecondary));

  if (prevInvalidated || fakeBreakoutActive) {
    futuresPlanState = 'INVALIDATED';
    futuresHeadline = 'INVALIDATED: السيناريو فقد شروطه الهيكلية أو سقط في اختراق كاذب.';
  } else if (prevExpired) {
    futuresPlanState = 'EXPIRED';
    futuresHeadline = 'EXPIRED: انتهت الصلاحية الزمنية للفرصة السابقة دون تفعيل مؤكد.';
  } else if (dataIntegrity && !futuresIntegrityOk) {
    futuresPlanState = 'BLOCKED';
    futuresHeadline = `BLOCKED: ${dataIntegrity.futuresBlockedReasons[0] || 'بوابة سلامة بيانات العقود غير مكتملة'}`;
  } else if (!rrOk || !volatilityOk || !hardFilter.adxPass || futuresBlockingReasons.length >= 2) {
    futuresPlanState = 'BLOCKED';
    futuresHeadline = `BLOCKED: ${futuresBlockingReasons[0] || 'غير صالحة للتنفيذ حالياً'}`;
  } else if (futuresExecEligible && futuresConfirmScoreOk) {
    futuresPlanState = 'CONFIRMED';
    futuresHeadline = `CONFIRMED (${radarProfile.mode}): توافق صالح لخطة ${candidateDirection} (قرار يدوي مطلوب).`;
  } else if (dirScore >= 50 && (posScore >= 50 || liqScore >= 50)) {
    futuresPlanState = 'DEVELOPING';
    futuresHeadline = 'DEVELOPING: إشارات أولية تتطور عبر الهيكل والتدفق بانتظار تأكيد التنفيذ.';
  }

  // Spot Plan state (requires spotMarketReady only; LONG-only)
  let spotPlanState: OpportunityState = 'WATCH';
  let spotHeadline = 'مراقبة مبكرة: بانتظار اكتمال شروط السيولة الفورية.';
  if (prevInvalidated || fakeBreakoutActive) {
    spotPlanState = 'INVALIDATED';
    spotHeadline = 'INVALIDATED: السيناريو فقد شروطه الهيكلية أو سقط في اختراق كاذب.';
  } else if (prevExpired) {
    spotPlanState = 'EXPIRED';
    spotHeadline = 'EXPIRED: انتهت الصلاحية الزمنية للفرصة السابقة دون تفعيل مؤكد.';
  } else if (dataIntegrity && !spotIntegrityOk) {
    spotPlanState = 'BLOCKED';
    spotHeadline = `BLOCKED: ${dataIntegrity.spotBlockedReasons[0] || 'بوابة سلامة بيانات Spot غير مكتملة'}`;
  } else if (
    candidateDirection === 'SHORT' ||
    !spotRrOk ||
    !volatilityOk ||
    !hardFilter.adxPass ||
    spotBlockingReasons.length >= 2
  ) {
    spotPlanState = 'BLOCKED';
    spotHeadline = `BLOCKED: ${spotBlockingReasons[0] || 'غير صالحة للتنفيذ الفوري حالياً'}`;
  } else if (spotExecEligible && spotConfirmScoreOk) {
    spotPlanState = 'CONFIRMED';
    spotHeadline = futuresIntegrityOk
      ? 'CONFIRMED: توافق المحاور الأربعة لصالح خطة LONG الفورية.'
      : 'CONFIRMED (SPOT): فرصة شراء فورية مؤكدة ببيانات Spot وBTC مكتملة (خطة العقود محجوبة لنقص بيانات المشتقات).';
  } else if (dirScore >= 55 && liqScore >= 55) {
    spotPlanState = 'DEVELOPING';
    spotHeadline = 'DEVELOPING (SPOT): إشارات صاعدة تتطور على السوق الفوري.';
  }

  // Overall Radar Execution Eligibility reflects active eligible market (Futures if ready, else Spot LONG if ready)
  const useSpotAsActiveRadarAxis =
    !futuresIntegrityOk && spotIntegrityOk && candidateDirection === 'LONG';
  const blockingReasons = useSpotAsActiveRadarAxis ? spotBlockingReasons : futuresBlockingReasons;
  const execEligible = useSpotAsActiveRadarAxis ? spotExecEligible : futuresExecEligible;
  const opportunityState: OpportunityState = useSpotAsActiveRadarAxis
    ? spotPlanState
    : futuresPlanState;
  const opportunityHeadline = useSpotAsActiveRadarAxis ? spotHeadline : futuresHeadline;
  const activeAxisSlValidityOk = useSpotAsActiveRadarAxis ? spotSlValidOk : slValidityOk;
  let execScore = 100 - blockingReasons.length * 22;
  execScore = Math.max(10, Math.min(100, execScore));

  // Finalize Spot & Futures Plans with resolved plan-specific states
  const futuresPlan = buildAnalyticalPlanForMarket({
    market: 'FUTURES',
    requestedDirection: candidateDirection,
    opportunityState: futuresPlanState,
    m15,
    h1,
    h4,
    d1,
    livePrice,
    fundingRatePct: effectiveFundingRatePct,
    slippageBufferPct: 0.08,
    flowDeteriorating,
    fakeBreakout: futuresTrapTriggered,
    eligibilityBlockedReasons: futuresBlockingReasons,
  });

  const spotPlan = buildAnalyticalPlanForMarket({
    market: 'SPOT',
    requestedDirection: candidateDirection,
    opportunityState: spotPlanState,
    m15,
    h1,
    h4,
    d1,
    livePrice,
    fundingRatePct: 0,
    slippageBufferPct: 0.05,
    flowDeteriorating: spotFlowDeteriorating || (futuresIntegrityOk && flowDeteriorating),
    fakeBreakout: spotTrapTriggered,
    eligibilityBlockedReasons: spotBlockingReasons,
  });

  // Non-silent immutable Plan Versioning
  const shouldRecordNewVersion = (() => {
    if (!prevVersion) return true;
    if (prevVersion.direction !== futuresPlan.direction) return true;
    if (prevVersion.opportunityState !== futuresPlan.opportunityState) return true;
    const entryDeltaPct =
      prevVersion.entryZone.optimal > 0
        ? Math.abs(futuresPlan.entryZone.optimal - prevVersion.entryZone.optimal) / prevVersion.entryZone.optimal
        : 0;
    const slDeltaPct =
      prevVersion.stopLoss.price > 0
        ? Math.abs(futuresPlan.stopLoss.price - prevVersion.stopLoss.price) / prevVersion.stopLoss.price
        : 0;
    return entryDeltaPct >= 0.0045 || slDeltaPct >= 0.0045;
  })();

  if (shouldRecordNewVersion && !isRuntimeStopping(parentSignal)) {
    const nextVer = (prevVersion?.version ?? 0) + 1;
    const reasonParts: string[] = [];
    if (!prevVersion) reasonParts.push('إصدار الخطة التحليلية الأولى');
    else {
      if (prevVersion.opportunityState !== futuresPlan.opportunityState) {
        reasonParts.push(`تحوّل الحالة: ${prevVersion.opportunityState} → ${futuresPlan.opportunityState}`);
      }
      if (prevVersion.direction !== futuresPlan.direction) {
        reasonParts.push(`تغير الاتجاه: ${prevVersion.direction} → ${futuresPlan.direction}`);
      }
      if (reasonParts.length === 0) {
        reasonParts.push('تحديث مستويات الدخول أو الإبطال الهيكلي (≥0.45%)');
      }
    }
    const versionedPlan: TradePlan = {
      ...futuresPlan,
      id: `plan-v${nextVer}-${now}`,
      version: nextVer,
      versionReason: reasonParts.join(' · '),
    };
    planVersionsStore.unshift(versionedPlan);
    if (planVersionsStore.length > 25) planVersionsStore.pop();
    saveJournal();
  }

  const latestFuturesWithVersion: TradePlan = {
    ...futuresPlan,
    version: planVersionsStore[0]?.version ?? 1,
    versionReason: planVersionsStore[0]?.versionReason ?? futuresPlan.versionReason,
  };

  return {
    spotIntelligence: {
      price: livePrice,
      change24hPct: ticker.priceChangePercent,
      volume24hUsd: behavior.engines.cvd.spotVolume24hUsd,
      spotCvd15mUsd: effectiveSpotCvdObserved ? spotCvd15m : 0,
      spotCvd4hUsd: effectiveSpotCvdObserved ? spotCvd4h : 0,
      spotOrderbookImbalancePct: effectiveSpotImbalancePct,
      accumulationSignal: spotAccumSignal,
      spotCvdObserved: effectiveSpotCvdObserved,
      spotDepthObserved: spotDepthActive,
    },
    futuresIntelligence: {
      markPrice: effectiveMarkPrice,
      basisPct,
      volume24hUsd: behavior.engines.cvd.futuresVolume24hUsd,
      oiZec: effectiveOiZec,
      oiUsd: effectiveOiUsd,
      oiChange15mPct: effectiveOiChange15m,
      oiChange1hPct: effectiveOiChange1h,
      fundingRatePct: effectiveFundingRatePct,
      topTraderLongShortRatio: effectiveTopLsRatio,
      globalAccountLongShortRatio: effectiveGlobalLsRatio,
      liquidationPressure,
      oiObserved,
      fundingObserved,
      topLsObserved,
      globalLsObserved,
      volumeObserved: isObservedActive(flow.health.futuresTicker24h),
    },
    crossMarket: {
      spotToFuturesRatio: behavior.engines.cvd.spotToFuturesRatio,
      divergenceLabel,
      activeScenarioId,
      scenarios,
      evidenceRuleNote:
        'ملاحظة مهمة: هذه العلاقات قرائن وليست إثباتًا منفردًا — يتطلب المحرك تأكيداً من تدفق السوق وبنية السعر ولا يرفع الثقة لمجرد زيادة النشاط.',
    },
    opportunityState,
    opportunityHeadline,
    fourAxes: {
      directionalBias: {
        score: dirScore,
        grade: scoreToGrade(dirScore),
        bias: directionalBias,
        h4Bias: h4.trendBias,
        d1Bias: d1.trendBias,
        relativeMomentumNote: relObserved
          ? `مقابل BTC: ${behavior.engines.relativeStrength.zecVsBtc24hPct >= 0 ? '+' : ''}${behavior.engines.relativeStrength.zecVsBtc24hPct}% · مقابل ETH: ${behavior.engines.relativeStrength.zecVsEth24hPct >= 0 ? '+' : ''}${behavior.engines.relativeStrength.zecVsEth24hPct}%`
          : 'الأداء النسبي مقابل BTC/ETH غير متاح',
      },
      positioningQuality: {
        score: posScore,
        grade: scoreToGrade(posScore),
        oiTrend: oiObserved
          ? `OI 1H ${effectiveOiChange1h >= 0 ? '+' : ''}${effectiveOiChange1h}% (${positioningState.replace('_', ' ')})`
          : `OI غير متاح (${positioningState.replace('_', ' ')})`,
        cvdAlignment:
          !effectiveSpotCvdObserved && !futCvdObserved
            ? 'CVD غير متاح'
            : behavior.engines.cvd.flowDivergence.replace('_', ' '),
        fundingImpact: `${fundingObserved ? `Funding ${effectiveFundingRatePct.toFixed(4)}%` : 'Funding غير متاح'} · ${topLsObserved ? `Top L/S ${effectiveTopLsRatio.toFixed(2)}` : 'Top L/S غير متاح'}`,
        spotVsFuturesNote: divergenceLabel,
      },
      liquidityConfirmation: {
        score: liqScore,
        grade: scoreToGrade(liqScore),
        orderbookNote: anyDepthObserved
          ? `Book Imbalance ${effectiveOrderbookImbalancePct >= 0 ? '+' : ''}${effectiveOrderbookImbalancePct}%`
          : 'عمق دفتر الأوامر غير متاح',
        sweepReclaimNote: m15.liquiditySweep.type === 'NONE' ? 'لا يوجد Sweep حديث' : m15.liquiditySweep.detail,
        volumeNote: `RVOL ${m15.latestClosed.volumeRatio.toFixed(2)}x · ${whalesObserved ? `Whales ${behavior.engines.whaleActivity.whaleNetUsd >= 0 ? '+' : ''}$${Math.round(behavior.engines.whaleActivity.whaleNetUsd / 1000)}k` : 'Whales غير متاح'}`,
      },
      executionEligibility: {
        score: execScore,
        eligible: execEligible,
        entryDistancePct: useSpotAsActiveRadarAxis
          ? spotPlan.entryZone.distancePct
          : futuresPlan.entryZone.distancePct,
        slValidityOk: activeAxisSlValidityOk,
        netRiskRewardTp1: useSpotAsActiveRadarAxis
          ? spotPlan.riskReward.netRrTp1
          : futuresPlan.riskReward.netRrTp1,
        netRiskRewardTp2: useSpotAsActiveRadarAxis
          ? spotPlan.riskReward.netRrTp2
          : futuresPlan.riskReward.netRrTp2,
        volatilityOk,
        blockingReasons,
      },
    },
    futuresPlan: latestFuturesWithVersion,
    spotPlan: {
      ...spotPlan,
      version: latestFuturesWithVersion.version,
    },
    planVersions: planVersionsStore.slice(0, 12),
    ...(dataIntegrity ? { dataIntegrity } : {}),
  };
}

async function buildFullSnapshotInternal(parentSignal?: AbortSignal) {
  if (isRuntimeStopping(parentSignal)) {
    throw createAbortError('Snapshot aborted');
  }
  const [raw15m, raw1h, raw4h, raw1d] = await Promise.all([
    fetchBinanceKlines('15m', 250, SYMBOL, parentSignal),
    fetchBinanceKlines('1h', 250, SYMBOL, parentSignal),
    fetchBinanceKlines('4h', 250, SYMBOL, parentSignal),
    fetchBinanceKlines('1d', 250, SYMBOL, parentSignal),
  ]);
  const evalNow = Date.now();
  const ticker = await fetchTicker24h(raw15m, parentSignal, evalNow);
  const m15 = enrichCandles(raw15m, '15m', 100, evalNow);
  const h1 = enrichCandles(raw1h, '1h', 100, evalNow);
  const h4 = enrichCandles(raw4h, '4h', 100, evalNow);
  const d1 = enrichCandles(raw1d, '1d', 100, evalNow);
  const [marketIntelligence, flow] = await Promise.all([
    buildMarketIntelligence(m15, parentSignal, evalNow),
    fetchFuturesAndFlowSnapshot(ticker.lastPrice, parentSignal, m15.latestClosed.timestamp, evalNow),
  ]);
  if (isRuntimeStopping(parentSignal)) {
    throw createAbortError('Snapshot aborted before radar evaluation');
  }
  const btcHealth =
    marketIntelligence.btcHealth ??
    makeSourceHealth({
      status: marketIntelligence.btcPrice > 0 ? 'AVAILABLE' : 'MISSING',
      observed: marketIntelligence.btcPrice > 0,
      validationOk: marketIntelligence.btcPrice > 0,
    });
  const dataIntegrity = evaluateExecutionDataGate({
    raw15m,
    raw1h,
    raw4h,
    raw1d,
    m15,
    h1,
    h4,
    d1,
    ticker,
    btcHealth,
    flow,
    now: evalNow,
  });
  const closedSpot15m = extractConfirmedClosedCandles(raw15m, '15m', evalNow);
  const spotCvdObserved =
    closedSpot15m.length > 0 &&
    closedSpot15m.every((c) => c.provider !== 'CRYPTOCOMPARE' && c.hasTakerFlow === true);

  const hardFilter = evaluateHardFilter(m15, h1, h4, marketIntelligence, dataIntegrity);
  const behaviorIntelligence = await computeBehaviorIntelligence(
    raw15m,
    m15,
    h1,
    h4,
    d1,
    ticker,
    marketIntelligence,
    hardFilter,
    flow,
    dataIntegrity,
    parentSignal,
    evalNow
  );
  const zecRadar = computeZecRadar(
    m15,
    h1,
    h4,
    d1,
    ticker,
    hardFilter,
    flow,
    behaviorIntelligence,
    parentSignal,
    dataIntegrity,
    spotCvdObserved,
    evalNow
  );
  return {
    snapshot: {
      ticker,
      m15,
      h1,
      h4,
      d1,
      marketIntelligence,
      hardFilter,
      behaviorIntelligence,
      zecRadar,
      dataIntegrity,
    },
    closedSpot15m,
    spotCvdObserved,
    evalNow,
  };
}

async function buildFullSnapshot(parentSignal?: AbortSignal) {
  const { snapshot } = await buildFullSnapshotInternal(parentSignal);
  return snapshot;
}

async function runAutonomousCycle(options?: { signal?: AbortSignal }): Promise<void> {
  const cycleSignal = options?.signal ?? runtimeAbortController.signal;
  if (isRuntimeStopping(cycleSignal)) {
    return;
  }
  if (activeCyclePromise) {
    return;
  }

  const cycleWork = (async () => {
    try {
      const { snapshot: snap, closedSpot15m, spotCvdObserved, evalNow } =
        await buildFullSnapshotInternal(cycleSignal);
      if (isRuntimeStopping(cycleSignal)) return;
      await evaluateActiveTradeLivePrice(snap.ticker.lastPrice, cycleSignal);
      if (isRuntimeStopping(cycleSignal)) return;
      await evaluateNewClosedCandleAutonomously(
        snap.m15,
        snap.h1,
        snap.h4,
        snap.d1,
        snap.hardFilter,
        snap.marketIntelligence,
        snap.behaviorIntelligence,
        false,
        cycleSignal,
        snap.dataIntegrity,
        { zecRadar: snap.zecRadar }
      );
      if (!isRuntimeStopping(cycleSignal)) {
        try {
          await defaultShadowObserver.enqueueProcessCycleSnapshot(
            {
              closedRaw15m: closedSpot15m,
              latestClosed15m: snap.m15.latestClosed,
              behaviorIntelligence: snap.behaviorIntelligence,
              hardFilter: snap.hardFilter,
              zecRadar: snap.zecRadar,
              dataIntegrity: snap.dataIntegrity,
              spotCvdObserved,
              hasActiveLiveTrade: activeTrade !== null,
              evalNow,
              candlesAlreadySkewConfirmed: true,
            },
            { isStopping: () => isRuntimeStopping(cycleSignal) }
          );
        } catch (shadowErr) {
          console.warn('Shadow observation cycle error (non-fatal):', shadowErr);
        }
      }
    } catch (err) {
      if (!isCancellationAbort(err, cycleSignal)) {
        lastScanNote = err instanceof Error ? `Cycle error: ${err.message}` : 'Transient market error';
      }
    } finally {
      activeCyclePromise = null;
    }
  })();

  activeCyclePromise = trackOperation(cycleWork);
  await activeCyclePromise;
}

// ---------------------------------------------------------------------------
// Express Server & API Routes
// ---------------------------------------------------------------------------
async function startServer(options?: {
  port?: number;
  skipVite?: boolean;
  skipInitialCycle?: boolean;
  registerSignals?: boolean;
  scanIntervalMs?: number;
}) {
  if (isShuttingDown) {
    throw new Error('Cannot start server while shutdown is in progress');
  }
  if (httpServerRef) {
    return httpServerRef;
  }

  const app = express();
  app.use(express.json());

  app.get('/api/dashboard', async (_req, res) => {
    if (isRuntimeStopping()) {
      res.status(503).json({ error: 'Server is shutting down' });
      return;
    }
    try {
      const snap = await trackOperation(buildFullSnapshot(runtimeAbortController.signal));
      if (isRuntimeStopping()) {
        res.status(503).json({ error: 'Server is shutting down' });
        return;
      }
      await evaluateActiveTradeLivePrice(snap.ticker.lastPrice, runtimeAbortController.signal);

      const payload: DashboardPayload = {
        ticker: snap.ticker,
        m15: snap.m15,
        h1: snap.h1,
        h4: snap.h4,
        d1: snap.d1,
        hardFilter: snap.hardFilter,
        marketIntelligence: snap.marketIntelligence,
        behaviorIntelligence: snap.behaviorIntelligence,
        zecRadar: snap.zecRadar,
        alerts: alertsStore.slice(0, 30),
        activeTrade,
        tradesHistory: tradesHistory.slice(0, 30),
        performance: computePerformanceStats(snap.m15.volatilityRegime),
        botStatus: getBotStatus(),
        dataIntegrity: snap.dataIntegrity,
        updatedAt: new Date().toISOString(),
      };

      res.json(payload);
    } catch (error) {
      if (isRuntimeStopping()) {
        res.status(503).json({ error: 'Server is shutting down' });
        return;
      }
      const message = error instanceof Error ? error.message : 'Market feed unavailable';
      res.status(502).json({ error: message });
    }
  });

  app.post('/api/bot/scan-now', async (_req, res) => {
    if (isRuntimeStopping()) {
      res.status(503).json({ error: 'Server is shutting down' });
      return;
    }
    try {
      const snap = await trackOperation(buildFullSnapshot(runtimeAbortController.signal));
      if (isRuntimeStopping()) {
        res.status(503).json({ error: 'Server is shutting down' });
        return;
      }
      await evaluateActiveTradeLivePrice(snap.ticker.lastPrice, runtimeAbortController.signal);
      const scanResult = await evaluateNewClosedCandleAutonomously(
        snap.m15,
        snap.h1,
        snap.h4,
        snap.d1,
        snap.hardFilter,
        snap.marketIntelligence,
        snap.behaviorIntelligence,
        true,
        runtimeAbortController.signal,
        snap.dataIntegrity,
        { zecRadar: snap.zecRadar }
      );

      res.json({
        confirmed: scanResult.confirmed,
        alert: scanResult.alert,
        note: scanResult.note,
        hardFilter: snap.hardFilter,
        behaviorIntelligence: snap.behaviorIntelligence,
        zecRadar: snap.zecRadar,
        dataIntegrity: snap.dataIntegrity,
        botStatus: getBotStatus(),
      });
    } catch (error) {
      if (isRuntimeStopping()) {
        res.status(503).json({ error: 'Server is shutting down' });
        return;
      }
      const message = error instanceof Error ? error.message : 'Live scan failed';
      res.status(500).json({ error: message });
    }
  });

  app.get('/api/bot/status', (_req, res) => {
    res.json(getBotStatus());
  });

  app.get('/api/shadow/observations', (req, res) => {
    if (isRuntimeStopping()) {
      res.status(503).json({ error: 'Server is shutting down' });
      return;
    }
    const rawMarket = String(req.query.market ?? 'ALL').toUpperCase();
    const rawPop = String(req.query.population ?? 'ALL').toUpperCase();
    const rawState = String(req.query.state ?? 'ALL').toUpperCase();
    const rawLimit = Number(req.query.limit ?? 100);
    const market: TradePlanMarket | 'ALL' =
      rawMarket === 'SPOT' || rawMarket === 'FUTURES' ? rawMarket : 'ALL';
    const population: ShadowPopulation | 'ALL' =
      rawPop === 'CONFIRMED_ELIGIBLE' ||
      rawPop === 'COUNTERFACTUAL' ||
      rawPop === 'DIAGNOSTIC_LIFECYCLE'
        ? rawPop
        : 'ALL';
    const state: OpportunityState | 'ALL' =
      rawState === 'WATCH' ||
      rawState === 'DEVELOPING' ||
      rawState === 'CONFIRMED' ||
      rawState === 'BLOCKED' ||
      rawState === 'INVALIDATED' ||
      rawState === 'EXPIRED'
        ? rawState
        : 'ALL';
    const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.floor(rawLimit))) : 100;
    const observations = defaultShadowObserver.getFilteredObservations({
      market,
      population,
      state,
      limit,
    });
    res.json({
      observations,
      count: observations.length,
      summary: defaultShadowObserver.getSummary(),
    });
  });

  app.get('/api/shadow/summary', (_req, res) => {
    if (isRuntimeStopping()) {
      res.status(503).json({ error: 'Server is shutting down' });
      return;
    }
    res.json(defaultShadowObserver.getSummary());
  });

  app.get('/api/shadow/quality', (_req, res) => {
    if (isRuntimeStopping()) {
      res.status(503).json({ error: 'Server is shutting down' });
      return;
    }
    const observationsSnapshot = structuredClone(defaultShadowObserver.getAllObservations());
    const summarySnapshot = defaultShadowObserver.getSummary();
    res.json(evaluateShadowQuality(observationsSnapshot, summarySnapshot));
  });

  app.post('/api/bot/toggle', (req, res) => {
    const body = req.body as { enabled?: boolean };
    autoDispatchEnabled = typeof body.enabled === 'boolean' ? body.enabled : !autoDispatchEnabled;
    res.json(getBotStatus());
  });

  app.post('/api/bot/mode', (req, res) => {
    const body = (req.body ?? {}) as {
      mode?: unknown;
      fastMinScore?: unknown;
      fastRiskPct?: unknown;
    };
    const hasConfigPatch =
      body.fastMinScore !== undefined || body.fastRiskPct !== undefined;

    if (body.mode === 'STRICT' || body.mode === 'FAST') {
      tradeMode = body.mode;
    } else if (!hasConfigPatch) {
      tradeMode = tradeMode === 'FAST' ? 'STRICT' : 'FAST';
    }

    if (typeof body.fastMinScore === 'number' && Number.isFinite(body.fastMinScore)) {
      fastMinScore = Math.min(
        FAST_SCORE_RANGE.max,
        Math.max(FAST_SCORE_RANGE.min, Math.round(body.fastMinScore))
      );
    }
    if (typeof body.fastRiskPct === 'number' && Number.isFinite(body.fastRiskPct)) {
      fastRiskPct = Number(
        Math.min(FAST_RISK_RANGE.max, Math.max(FAST_RISK_RANGE.min, body.fastRiskPct)).toFixed(2)
      );
    }

    lastScannedCandleTs = null;
    saveJournal();
    res.json(getBotStatus());
  });

  app.get('/api/admin/status', handleAdminStatus);
  app.post('/api/admin/setup', handleAdminSetup);
  app.post('/api/admin/login', handleAdminLogin);
  app.post('/api/admin/logout', handleAdminLogout);

  app.get('/api/fx/usd-egp', handleUsdEgpRate);

  app.get('/api/trades', (_req, res) => {
    res.json({
      activeTrade,
      tradesHistory: tradesHistory.slice(0, 50),
      performance: computePerformanceStats(),
    });
  });

  app.get('/api/export/trading-metrics.csv', (_req, res) => {
    if (isRuntimeStopping()) {
      res.status(503).json({ error: 'Server is shutting down' });
      return;
    }
    const now = new Date();
    const csv = buildTradingMetricsCsv(
      computePerformanceStats(),
      activeTrade,
      tradesHistory,
      now.toISOString()
    );
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="zecpulse-trading-metrics-${formatCsvDateStamp(now)}.csv"`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  });

  app.get('/api/export/trades.csv', (_req, res) => {
    if (isRuntimeStopping()) {
      res.status(503).json({ error: 'Server is shutting down' });
      return;
    }
    const csv = buildTradesCsv(activeTrade, tradesHistory);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="zecpulse-trades-${formatCsvDateStamp()}.csv"`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  });

  app.get('/api/export/alerts.csv', (_req, res) => {
    if (isRuntimeStopping()) {
      res.status(503).json({ error: 'Server is shutting down' });
      return;
    }
    const csv = buildAlertsCsv(alertsStore);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="zecpulse-alerts-${formatCsvDateStamp()}.csv"`
    );
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'no-store');
    res.send(csv);
  });

  app.post('/api/trades/status', async (req, res) => {
    try {
      const body = req.body as Partial<{
        trade_id: string;
        status: TradeStatus;
        effective_stop_loss: number;
        exit_price: number;
        realized_r: number;
        note: string;
      }>;

      if (!activeTrade) {
        res.status(404).json({ error: 'No active trade to update' });
        return;
      }

      if (!body.status) {
        res.status(400).json({ error: 'status is required' });
        return;
      }

      const nowIso = new Date().toISOString();
      activeTrade.status = body.status;
      activeTrade.updatedAt = nowIso;

      if (body.effective_stop_loss && Number.isFinite(Number(body.effective_stop_loss))) {
        activeTrade.effectiveStopLoss = Number(Number(body.effective_stop_loss).toFixed(4));
      }
      if (body.status === 'TP1_HIT') {
        activeTrade.effectiveStopLoss = activeTrade.entry;
      }
      if (body.note) {
        activeTrade.notes.push(body.note);
      }

      if (
        body.status === 'CLOSED_TP2' ||
        body.status === 'CLOSED_TP3' ||
        body.status === 'BREAKEVEN_WIN' ||
        body.status === 'STOPPED_OUT'
      ) {
        activeTrade.closedAt = nowIso;
        activeTrade.exitPrice = body.exit_price
          ? Number(Number(body.exit_price).toFixed(4))
          : activeTrade.effectiveStopLoss;
        activeTrade.realizedR =
          body.realized_r !== undefined
            ? Number(body.realized_r)
            : body.status === 'CLOSED_TP3'
              ? 4.0
              : body.status === 'CLOSED_TP2'
                ? 2.5
                : body.status === 'BREAKEVEN_WIN'
                  ? 0.5
                  : -1.0;
        const closed = activeTrade;
        tradesHistory.unshift(closed);
        activeTrade = null;
        saveJournal();
        res.json({ activeTrade: null, closedTrade: closed, performance: computePerformanceStats() });
        return;
      }

      saveJournal();
      res.json({ activeTrade, performance: computePerformanceStats() });
    } catch (error) {
      res.status(500).json({ error: error instanceof Error ? error.message : 'Failed to update trade' });
    }
  });

  async function verifyActionableDataIntegrityForIngress(
    targetMarket: TradePlanMarket
  ): Promise<{
    allowed: boolean;
    dataIntegrity: DataIntegrityReport | null;
    reason: string;
  }> {
    try {
      const snap = await trackOperation(buildFullSnapshot(runtimeAbortController.signal));
      const freshIntegrity = revalidateDataIntegrityReport(snap.dataIntegrity, Date.now());
      if (!isPlanDataReady(freshIntegrity, targetMarket)) {
        const targetReasons =
          targetMarket === 'SPOT'
            ? freshIntegrity.spotBlockedReasons
            : freshIntegrity.futuresBlockedReasons;
        return {
          allowed: false,
          dataIntegrity: freshIntegrity,
          reason:
            targetReasons.join('; ') ||
            freshIntegrity.blockedReasons.join('; ') ||
            `Data integrity gate blocked ${targetMarket} (${freshIntegrity.overallStatus})`,
        };
      }
      return {
        allowed: true,
        dataIntegrity: freshIntegrity,
        reason: 'OK',
      };
    } catch (err) {
      if (isCancellationAbort(err, runtimeAbortController.signal)) {
        throw err;
      }
      return {
        allowed: false,
        dataIntegrity: lastDataIntegrityReport,
        reason: err instanceof Error ? err.message : 'Market data unavailable for execution gate verification',
      };
    }
  }

  async function handleIncomingAlert(
    rawBody: unknown,
    defaultSource: 'bot_scan' | 'webhook' | 'manual_test'
  ): Promise<{ status: number; body: Record<string, unknown> }> {
    const body = (isPlainObject(rawBody) ? rawBody : {}) as Partial<{
      signal: SignalDirection;
      market: string;
      entry: number;
      tp1: number;
      tp2: number;
      tp3: number;
      stop_loss: number;
      stopLoss: number;
      score: number;
      confidence: number;
      adaptive_min_score: number;
      adaptiveMinScore: number;
      macro_trend: TrendBias;
      macroTrend: TrendBias;
      risk_reward_ratio: string;
      riskRewardRatio: string;
      confluence_checklist: ConfluenceItem[] | string[];
      confluenceChecklist: ConfluenceItem[];
      account_balance_usdt: number;
      risk_per_trade_pct: number;
      risk_usd: number;
      position_size_zec: number;
      position_value_usdt: number;
      reason: string;
      lesson_applied: string;
      lessonApplied: string;
      candle_timestamp: number;
      candleTimestamp: number;
      rsi_14: number;
      atr_14: number;
      adx_14: number;
      rvol: number;
      h1_trend: TrendBias;
      source: 'bot_scan' | 'webhook' | 'manual_test';
      forwardToTelegram: boolean;
      initial_status: TradeStatus;
    }>;

    if (body.signal !== 'LONG' && body.signal !== 'SHORT') {
      return { status: 400, body: { error: 'signal must be LONG or SHORT' } };
    }

    let requestedMarket: TradePlanMarket = 'FUTURES';
    if (body.market !== undefined && body.market !== null) {
      if (typeof body.market !== 'string') {
        return { status: 400, body: { error: 'market must be SPOT or FUTURES' } };
      }
      const normalizedMarket = body.market.trim().toUpperCase();
      if (normalizedMarket !== 'SPOT' && normalizedMarket !== 'FUTURES') {
        return { status: 400, body: { error: 'market must be SPOT or FUTURES' } };
      }
      requestedMarket = normalizedMarket;
    }

    if (requestedMarket === 'SPOT' && body.signal === 'SHORT') {
      return {
        status: 422,
        body: {
          error: 'Blocked: Spot market supports LONG signals only (SHORT requires FUTURES)',
          blocked: true,
        },
      };
    }

    const entry = Number(body.entry);
    const stopLoss = Number(body.stopLoss ?? body.stop_loss);
    const tp1 = Number(body.tp1);
    const tp2 = Number(body.tp2);
    const tp3 = Number(body.tp3);
    const score = Math.min(100, Math.max(0, Math.round(Number(body.score ?? body.confidence ?? 88))));
    const adaptiveMinScore = Number(
      body.adaptiveMinScore ?? body.adaptive_min_score ?? computePerformanceStats().adaptiveMinScore
    );

    if ([entry, stopLoss, tp1, tp2, tp3].some((v) => !Number.isFinite(v) || v <= 0)) {
      return { status: 400, body: { error: 'Invalid numeric price levels' } };
    }

    // Deterministic Plan-Specific Data Integrity Gate (defaults to FUTURES when market omitted)
    const gate = await verifyActionableDataIntegrityForIngress(requestedMarket);
    if (!gate.allowed || !gate.dataIntegrity) {
      return {
        status: 422,
        body: {
          error: `Blocked by deterministic ${requestedMarket} data integrity gate: ${gate.reason}`,
          blocked: true,
          market: requestedMarket,
          dataIntegrity: gate.dataIntegrity,
        },
      };
    }

    const resolvedSource = body.source ?? defaultSource;
    const candleTimestamp = Number(body.candleTimestamp ?? body.candle_timestamp ?? Date.now());
    const duplicate = alertsStore.find(
      (a) => a.candleTimestamp === candleTimestamp && a.source === resolvedSource
    );
    if (duplicate) {
      return { status: 200, body: { alert: duplicate, activeTrade, deduplicated: true } };
    }

    const rawChecklist = body.confluenceChecklist ?? body.confluence_checklist ?? [];
    const confluenceChecklist: ConfluenceItem[] = Array.isArray(rawChecklist)
      ? rawChecklist.map((item) =>
          typeof item === 'string'
            ? { label: item, points: 25, maxPoints: 25, met: true }
            : item
        )
      : [];

    const macroTrend: TrendBias = body.macroTrend ?? body.macro_trend ?? 'NEUTRAL';
    const riskRewardRatio = body.riskRewardRatio ?? body.risk_reward_ratio ?? '1:1.5 / 1:2.5 / 1:4.0';
    const lessonApplied = (body.lessonApplied ?? body.lesson_applied)?.trim();

    const computedSizing = calculatePositionSizing(
      entry,
      stopLoss,
      Number(body.account_balance_usdt) || DEFAULT_ACCOUNT_BALANCE,
      Number(body.risk_per_trade_pct) || DEFAULT_RISK_PCT
    );
    const positionSizing: PositionSizing = {
      accountBalanceUsdt: computedSizing.accountBalanceUsdt,
      riskPerTradePct: computedSizing.riskPerTradePct,
      riskUsd: Number(body.risk_usd) || computedSizing.riskUsd,
      positionSizeZec: Number(body.position_size_zec) || computedSizing.positionSizeZec,
      positionValueUsdt: Number(body.position_value_usdt) || computedSizing.positionValueUsdt,
    };

    let telegramForwarded = false;
    if (body.forwardToTelegram) {
      const dispatchIntegrity = revalidateDataIntegrityReport(gate.dataIntegrity, Date.now());
      if (!isPlanDataReady(dispatchIntegrity, requestedMarket)) {
        const dispatchReasons =
          requestedMarket === 'SPOT'
            ? dispatchIntegrity.spotBlockedReasons
            : dispatchIntegrity.futuresBlockedReasons;
        return {
          status: 422,
          body: {
            error: `Blocked before Telegram dispatch by ${requestedMarket} freshness gate: ${dispatchReasons.join('; ') || 'stale or invalid feed'}`,
            blocked: true,
            market: requestedMarket,
            dataIntegrity: dispatchIntegrity,
          },
        };
      }
      const arrow = body.signal === 'LONG' ? '🟢' : '🔴';
      const text =
        `${arrow} <b>ZEC/USDT ${body.signal} (${requestedMarket})</b> | Score: <b>${score}/100</b> (Gate: <code>${adaptiveMinScore}</code>)\n` +
        `Entry: <code>${entry.toFixed(4)}</code> | SL: <code>${stopLoss.toFixed(4)}</code>\n` +
        `Size: <code>${positionSizing.positionSizeZec.toFixed(2)} ZEC</code> (Risk $${positionSizing.riskUsd.toFixed(2)})\n` +
        `TP1: <code>${tp1.toFixed(4)}</code> | TP2: <code>${tp2.toFixed(4)}</code> | TP3: <code>${tp3.toFixed(4)}</code>\n` +
        `${body.reason || ''}` +
        (lessonApplied ? `\n📚 ${lessonApplied}` : '');
      telegramForwarded = await sendTelegramMessage(text, runtimeAbortController.signal);
    }

    const alertId = `alert-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const newAlert: TelegramAlert = {
      id: alertId,
      symbol: 'ZEC/USDT',
      timeframe: '15m',
      signal: body.signal,
      market: requestedMarket,
      entry: Number(entry.toFixed(4)),
      tp1: Number(tp1.toFixed(4)),
      tp2: Number(tp2.toFixed(4)),
      tp3: Number(tp3.toFixed(4)),
      stopLoss: Number(stopLoss.toFixed(4)),
      score,
      confidence: score,
      adaptiveMinScore,
      macroTrend,
      riskRewardRatio,
      confluenceChecklist,
      positionSizing,
      reason: body.reason?.trim() || 'صفقة مؤسسية مستوفية لشروط التوافق والسيولة.',
      lessonApplied,
      candleTimestamp,
      sentAt: new Date().toISOString(),
      rsiAtSignal: Number(body.rsi_14 ?? 50),
      atrAtSignal: Number(body.atr_14 ?? Math.abs(entry - stopLoss) / 1.5),
      adxAtSignal: Number(body.adx_14 ?? 25),
      rvolAtSignal: Number(body.rvol ?? 1.4),
      h1Trend: body.h1_trend ?? 'NEUTRAL',
      source: resolvedSource,
      telegramForwarded,
    };

    alertsStore.unshift(newAlert);
    if (alertsStore.length > 50) alertsStore.pop();

    const nowIso = new Date().toISOString();
    const newTrade: ManagedTrade = {
      id: `trade-${Date.now()}`,
      alertId,
      symbol: 'ZEC/USDT',
      signal: newAlert.signal,
      market: requestedMarket,
      status: body.initial_status ?? 'ACTIVE',
      entry: newAlert.entry,
      initialStopLoss: newAlert.stopLoss,
      effectiveStopLoss: newAlert.stopLoss,
      tp1: newAlert.tp1,
      tp2: newAlert.tp2,
      tp3: newAlert.tp3,
      score: newAlert.score,
      adaptiveMinScore,
      macroTrend: newAlert.macroTrend,
      positionSizing,
      lessonApplied,
      openedAt: nowIso,
      updatedAt: nowIso,
      closedAt: null,
      exitPrice: null,
      realizedR: null,
      notes: [
        `Opened ${newAlert.signal} [${requestedMarket}] @ ${newAlert.entry.toFixed(2)} (${positionSizing.positionSizeZec.toFixed(2)} ZEC)`,
      ],
    };

    if (activeTrade) {
      tradesHistory.unshift({
        ...activeTrade,
        closedAt: nowIso,
        notes: [...activeTrade.notes, 'Replaced by newer signal'],
      });
    }
    activeTrade = newTrade;
    saveJournal();

    return {
      status: 201,
      body: {
        alert: newAlert,
        activeTrade,
        performance: computePerformanceStats(),
        dataIntegrity: gate.dataIntegrity,
      },
    };
  }

  app.post('/api/alerts', async (req, res) => {
    if (isRuntimeStopping()) {
      res.status(503).json({ error: 'Server is shutting down' });
      return;
    }
    try {
      const result = await handleIncomingAlert(req.body, 'webhook');
      res.status(result.status).json(result.body);
    } catch (error) {
      if (isRuntimeStopping()) {
        res.status(503).json({ error: 'Server is shutting down' });
        return;
      }
      const msg = error instanceof Error ? error.message : 'Failed to process alert';
      res.status(500).json({ error: msg });
    }
  });

  // Unified Bot Webhook endpoint (accepts both signal alerts and lifecycle updates)
  app.post('/api/webhook/bot', async (req, res) => {
    if (isRuntimeStopping()) {
      res.status(503).json({ error: 'Server is shutting down' });
      return;
    }
    try {
      const body = (isPlainObject(req.body) ? req.body : {}) as Record<string, unknown>;
      const event = String(body.event || '').toUpperCase();
      if (event === 'TRADE_UPDATE' || (!body.entry && body.status)) {
        const status = String(body.status).toUpperCase() as TradeStatus;
        if (!activeTrade) {
          res.status(200).json({ ok: true, note: 'No active trade in memory' });
          return;
        }
        const nowIso = new Date().toISOString();
        activeTrade.status = status;
        activeTrade.updatedAt = nowIso;
        if (body.effective_stop_loss && Number.isFinite(Number(body.effective_stop_loss))) {
          activeTrade.effectiveStopLoss = Number(Number(body.effective_stop_loss).toFixed(4));
        }
        if (status === 'TP1_HIT') {
          activeTrade.effectiveStopLoss = activeTrade.entry;
        }
        if (body.note) {
          activeTrade.notes.push(String(body.note));
        }
        if (
          status === 'CLOSED_TP2' ||
          status === 'CLOSED_TP3' ||
          status === 'BREAKEVEN_WIN' ||
          status === 'STOPPED_OUT'
        ) {
          activeTrade.closedAt = nowIso;
          activeTrade.exitPrice = body.exit_price
            ? Number(Number(body.exit_price).toFixed(4))
            : activeTrade.effectiveStopLoss;
          activeTrade.realizedR =
            body.realized_r !== undefined
              ? Number(body.realized_r)
              : status === 'CLOSED_TP3'
                ? 4.0
                : status === 'CLOSED_TP2'
                  ? 2.5
                  : status === 'BREAKEVEN_WIN'
                    ? 0.5
                    : -1.0;
          tradesHistory.unshift(activeTrade);
          activeTrade = null;
        }
        saveJournal();
        res.status(200).json({ ok: true, activeTrade, performance: computePerformanceStats() });
        return;
      }

      const result = await handleIncomingAlert({ ...body, source: 'webhook' }, 'webhook');
      res.status(result.status).json(result.body);
    } catch (error) {
      if (isRuntimeStopping()) {
        res.status(503).json({ error: 'Server is shutting down' });
        return;
      }
      res.status(500).json({ error: error instanceof Error ? error.message : 'Webhook error' });
    }
  });

  if (options?.registerSignals !== false) {
    registerShutdownSignalHandlers();
  }

  if (!options?.skipVite) {
    if (process.env.NODE_ENV !== 'production') {
      const vite = await createViteServer({
        server: { middlewareMode: true },
        appType: 'spa',
      });
      if (isShuttingDown) {
        await vite.close().catch(() => undefined);
        return null;
      }
      viteServerRef = vite;
      app.use(vite.middlewares);
    } else {
      const distPath = path.resolve(__dirname, 'dist');
      app.use(express.static(distPath));
      app.get('*', (_req, res) => {
        res.sendFile(path.join(distPath, 'index.html'));
      });
    }
  }

  if (isShuttingDown) {
    return null;
  }

  const targetPort = options?.port ?? PORT;
  const intervalMs = options?.scanIntervalMs ?? AUTO_SCAN_INTERVAL_MS;

  const server = await new Promise<HttpServer>((resolve, reject) => {
    const s = app.listen(targetPort, '0.0.0.0', () => {
      console.log(`ZecPulse Autonomous Bot Server running on http://0.0.0.0:${targetPort}`);
      resolve(s);
    });
    s.once('error', reject);
  });

  httpServerRef = server;

  if (!isShuttingDown) {
    if (!options?.skipInitialCycle) {
      void runAutonomousCycle();
    }
    autoScanTimer = setInterval(() => {
      if (!isShuttingDown) {
        void runAutonomousCycle();
      }
    }, intervalMs);
  }

  return server;
}

async function closeHttpServerBounded(server: HttpServer, timeoutMs = 2000): Promise<void> {
  await new Promise<void>((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceTimer);
      resolve();
    };
    const forceTimer = setTimeout(() => {
      server.closeAllConnections?.();
      finish();
    }, timeoutMs);
    forceTimer.unref?.();

    try {
      server.close(() => finish());
      server.closeIdleConnections?.();
    } catch {
      finish();
    }
  });
}

function unregisterShutdownSignalHandlers(): void {
  if (!signalHandlersRegistered) return;
  if (sigintHandlerRef) {
    process.removeListener('SIGINT', sigintHandlerRef);
    sigintHandlerRef = null;
  }
  if (sigtermHandlerRef) {
    process.removeListener('SIGTERM', sigtermHandlerRef);
    sigtermHandlerRef = null;
  }
  signalHandlersRegistered = false;
}

function registerShutdownSignalHandlers(): void {
  if (signalHandlersRegistered) return;
  signalHandlersRegistered = true;
  sigintHandlerRef = () => {
    void shutdown('SIGINT', { exitProcess: true });
  };
  sigtermHandlerRef = () => {
    void shutdown('SIGTERM', { exitProcess: true });
  };
  process.on('SIGINT', sigintHandlerRef);
  process.on('SIGTERM', sigtermHandlerRef);
}

function shutdown(
  signalName = 'SIGTERM',
  options?: { timeoutMs?: number; exitProcess?: boolean }
): Promise<void> {
  const shouldExit = Boolean(options?.exitProcess);

  if (shutdownPromise) {
    return shutdownPromise;
  }

  const boundedTimeoutMs = options?.timeoutMs ?? 5000;

  shutdownPromise = (async () => {
    try {
      isShuttingDown = true;

      if (autoScanTimer !== null) {
        clearInterval(autoScanTimer);
        autoScanTimer = null;
      }

      if (!runtimeAbortController.signal.aborted) {
        runtimeAbortController.abort(createAbortError(`Shutdown initiated (${signalName})`));
      }

      const pendingOps: Promise<unknown>[] = [...activeOperations];
      if (activeCyclePromise && !activeOperations.has(activeCyclePromise)) {
        pendingOps.push(activeCyclePromise);
      }

      if (pendingOps.length > 0) {
        let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
        const waitTimeout = new Promise<void>((resolve) => {
          timeoutHandle = setTimeout(() => resolve(), boundedTimeoutMs);
        });
        await Promise.race([Promise.allSettled(pendingOps).then(() => undefined), waitTimeout]);
        if (timeoutHandle !== null) {
          clearTimeout(timeoutHandle);
          timeoutHandle = null;
        }
      }

      if (httpServerRef) {
        const srv = httpServerRef;
        httpServerRef = null;
        await closeHttpServerBounded(srv, Math.min(2000, boundedTimeoutMs));
      }

      if (viteServerRef) {
        const vite = viteServerRef;
        viteServerRef = null;
        try {
          await vite.close();
        } catch {
          // ignore vite close errors during shutdown
        }
      }

      if (!shadowFlushAttempted) {
        shadowFlushAttempted = true;
        const preState = defaultShadowObserver.getPersistenceState();
        const hadPendingBefore =
          preState.hasPendingCommit ||
          preState.pendingWalCommit !== null ||
          preState.dirtyPersist ||
          preState.hasUnsavedReadOnlyUpdates ||
          preState.health !== 'HEALTHY';

        if (preState.readOnly) {
          lastShadowFlushStatus = 'SKIPPED_READ_ONLY';
        } else {
          const flushTimeoutMs = Math.min(2000, Math.max(0, boundedTimeoutMs));
          let timedOut = false;
          let flushTimer: ReturnType<typeof setTimeout> | null = null;

          const flushPromise = Promise.resolve().then(() =>
            defaultShadowObserver.enqueueFlushPendingCycles({ shouldSkip: () => timedOut })
          );
          // Prevent unhandledRejection if the underlying flush rejects after timeout
          flushPromise.catch(() => undefined);

          const timeoutPromise = new Promise<'TIMEOUT'>((resolve) => {
            flushTimer = setTimeout(() => {
              timedOut = true;
              resolve('TIMEOUT');
            }, flushTimeoutMs);
          });

          try {
            const raceResult = await Promise.race([flushPromise, timeoutPromise]);
            if (raceResult === 'TIMEOUT') {
              lastShadowFlushStatus = 'TIMED_OUT';
              console.warn(
                `Shadow observer shutdown flush timed out after ${flushTimeoutMs}ms; WAL and pending state preserved.`
              );
            } else {
              const postState = defaultShadowObserver.getPersistenceState();
              if (
                raceResult.skipped ||
                raceResult.remainingPendingCount > 0 ||
                postState.hasPendingCommit ||
                postState.pendingWalCommit !== null ||
                postState.health !== 'HEALTHY'
              ) {
                lastShadowFlushStatus = 'FAILED';
                console.warn(
                  `Shadow observer shutdown flush incomplete (remainingPending=${raceResult.remainingPendingCount}, health=${postState.health}); WAL and pending state preserved.`
                );
              } else if (
                raceResult.flushedCount > 0 ||
                raceResult.dirtyFlushed ||
                hadPendingBefore
              ) {
                lastShadowFlushStatus = 'FLUSHED';
              } else {
                lastShadowFlushStatus = 'NO_PENDING';
              }
            }
          } catch (flushErr) {
            lastShadowFlushStatus = 'FAILED';
            console.warn(
              'Shadow observer shutdown flush failed; WAL and pending state preserved:',
              flushErr
            );
          } finally {
            if (flushTimer !== null) {
              clearTimeout(flushTimer);
              flushTimer = null;
            }
          }
        }
      }

      unregisterShutdownSignalHandlers();
    } finally {
      if (shouldExit && !exitTriggered) {
        exitTriggered = true;
        process.exit(0);
      }
    }
  })();

  return shutdownPromise;
}

function getLifecycleStateForTest() {
  return {
    isShuttingDown,
    hasShutdownPromise: shutdownPromise !== null,
    hasAutoScanTimer: autoScanTimer !== null,
    hasActiveCycle: activeCyclePromise !== null,
    hasInFlightFlow: inFlightFlowPromise !== null,
    activeOperationsCount: activeOperations.size,
    hasHttpServer: httpServerRef !== null,
    runtimeAborted: runtimeAbortController.signal.aborted,
    cachedFlowContext,
    cachedBtcContext,
    lastScanNote,
    lastScannedCandleTs,
    lastTelegramAlertedCandleTs,
    postGeminiStaleRetryState,
    lastObservedRegime,
    signalHandlersRegistered,
    shadowFlushAttempted,
    lastShadowFlushStatus,
  };
}

function resetLifecycleStateForTest(): void {
  if (autoScanTimer !== null) {
    clearInterval(autoScanTimer);
    autoScanTimer = null;
  }
  unregisterShutdownSignalHandlers();
  requestTimeoutOverrideMs = null;
  cacheStaleThresholdOverrideMs = null;
  lastDataIntegrityReport = null;
  lastDataIntegrityAtMs = null;
  geminiEvaluatorOverrideForTest = null;
  geminiModelCooldownUntil.clear();
  shadowFlushAttempted = false;
  lastShadowFlushStatus = 'IDLE';
  exitTriggered = false;
  isShuttingDown = false;
  shutdownPromise = null;
  runtimeAbortController = new AbortController();
  activeCyclePromise = null;
  inFlightFlowPromise = null;
  inFlightBtcPromise = null;
  activeOperations.clear();
  httpServerRef = null;
  viteServerRef = null;
  cachedFlowContext = null;
  cachedFlowParts = {
    spotTrades: null,
    futTrades: null,
    spotDepth: null,
    futDepth: null,
  };
  cachedBtcContext = null;
  lastScannedCandleTs = null;
  lastTelegramAlertedCandleTs = null;
  postGeminiStaleRetryState = null;
  lastScanAt = null;
  lastTelegramSentAt = null;
  lastScanNote = 'Monitoring live 15m candle close for 88+ confirmed setup...';
  lastObservedRegime = null;
  lastBehaviorAlertSentAtMs = 0;
  alertsStore.length = 0;
  behaviorAlertsStore.length = 0;
  planVersionsStore.length = 0;
  activeTrade = null;
  tradesHistory.length = 0;
  defaultShadowObserver.reset();
}

function setRequestTimeoutForTest(timeoutMs: number | null): void {
  requestTimeoutOverrideMs = timeoutMs;
}

function setCacheStaleThresholdForTest(maxStaleMs: number | null): void {
  cacheStaleThresholdOverrideMs = maxStaleMs;
}

function setGeminiEvaluatorOverrideForTest(
  fn: ((payload: unknown) => Promise<GeminiSignalDecision | null>) | null
): void {
  geminiEvaluatorOverrideForTest = fn;
}

function getLastDataIntegrityReportForTest(): DataIntegrityReport | null {
  return lastDataIntegrityReport;
}

function getShadowStateForTest() {
  return defaultShadowObserver.getStateSnapshotForTest();
}

function getShadowSummaryForTest() {
  return defaultShadowObserver.getSummary();
}

function resetShadowStateForTest(): void {
  defaultShadowObserver.reset();
}

function loadShadowStoreForTest() {
  return defaultShadowObserver.loadFromDisk();
}

const isDirectExecution =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === path.resolve(__filename);

if (isDirectExecution && process.env.ZECPULSE_DISABLE_AUTOSTART !== '1') {
  void startServer();
}

export {
  startServer,
  shutdown,
  runAutonomousCycle,
  buildFullSnapshot,
  fetchJsonWithTimeout,
  fetchBinanceKlines,
  safeFetchJson,
  fetchFuturesAndFlowSnapshot,
  fetchTicker24h,
  buildMarketIntelligence,
  enrichCandles,
  detectLiquiditySweep,
  evaluateExecutionDataGate,
  isPlanDataReady,
  revalidateDataIntegrityReport,
  evaluateHardFilter,
  evaluateActiveTradeLivePrice,
  evaluateNewClosedCandleAutonomously,
  computeBehaviorIntelligence,
  computeZecRadar,
  buildGeminiBehavioralPromptContext,
  trackOperation,
  getLifecycleStateForTest,
  resetLifecycleStateForTest,
  setRequestTimeoutForTest,
  setCacheStaleThresholdForTest,
  setGeminiEvaluatorOverrideForTest,
  getLastDataIntegrityReportForTest,
  getShadowStateForTest,
  getShadowSummaryForTest,
  resetShadowStateForTest,
  loadShadowStoreForTest,
};
