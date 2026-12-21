export type Timeframe = '15m' | '1h' | '4h' | '1d';
export type SignalDirection = 'LONG' | 'SHORT';
export type TrendBias = 'BULLISH' | 'BEARISH' | 'NEUTRAL';
export type DivergenceType = 'BULLISH' | 'BEARISH' | 'NONE';

export type TradeStatus =
  | 'PENDING'
  | 'ACTIVE'
  | 'TP1_HIT'
  | 'CLOSED_TP2'
  | 'CLOSED_TP3'
  | 'BREAKEVEN_WIN'
  | 'STOPPED_OUT';

export type StructureShift =
  | 'BOS_BULLISH'
  | 'BOS_BEARISH'
  | 'CHOCH_BULLISH'
  | 'CHOCH_BEARISH'
  | 'CONSOLIDATION';

export type VolatilityRegime = 'COMPRESSION' | 'NORMAL' | 'EXPANSION' | 'EXTREME';

export type BehaviorRegime =
  | 'ACCUMULATION'
  | 'FRESH_LONG_BUILDUP'
  | 'SHORT_SQUEEZE'
  | 'DISTRIBUTION'
  | 'BREAKOUT_CONFIRMED';

export type PositioningState =
  | 'NEW_LONGS'
  | 'NEW_SHORTS'
  | 'SHORT_COVERING'
  | 'LONG_LIQUIDATION'
  | 'BALANCED';

export type LiquiditySupportState = 'SUPPORTED' | 'THIN_OR_TRAP' | 'RESISTED';

export type ExecutionEligibilityState = 'ELIGIBLE' | 'WATCH_ONLY' | 'BLOCKED';

export type BreakoutState = 'CONFIRMED_BREAKOUT' | 'FAKEOUT_TRAP' | 'RANGE_CONSOLIDATION';

export interface FairValueGap {
  type: 'BULLISH' | 'BEARISH';
  low: number;
  high: number;
  timestamp: number;
  timeLabel: string;
  mitigated: boolean;
}

export interface OrderBlock {
  type: 'BULLISH' | 'BEARISH';
  low: number;
  high: number;
  timestamp: number;
  timeLabel: string;
  mitigated: boolean;
}

export interface LiquidityPool {
  type: 'EQH' | 'EQL';
  price: number;
  touches: number;
}

export interface LiquiditySweep {
  type: 'BULLISH_SWEEP' | 'BEARISH_SWEEP' | 'SWEEP_REJECTION' | 'NONE';
  sweptLevel: number | null;
  detail: string;
}

export type CandleProvider = 'BINANCE' | 'CRYPTOCOMPARE';

export interface CandleWithIndicators {
  timestamp: number;
  closeTime?: number;
  provider?: CandleProvider;
  timeLabel: string;
  isoTime: string;
  open: number;
  high: number;
  low: number;
  close: number;
  volume: number;
  rsi14: number | null;
  ema20: number | null;
  ema50: number | null;
  ema200: number | null;
  macd: number | null;
  macdSignal: number | null;
  macdHist: number | null;
  atr14: number | null;
  adx14: number | null;
  plusDi14: number | null;
  minusDi14: number | null;
  volSma20: number | null;
  volumeRatio: number;
}

export interface TimeframeSnapshot {
  timeframe: Timeframe;
  candles: CandleWithIndicators[];
  latestClosed: CandleWithIndicators;
  previousClosed: CandleWithIndicators;
  support50: number;
  resistance50: number;
  swingHigh30: number;
  swingLow30: number;
  divergence: DivergenceType;
  divergenceDetail: string;
  fvgs: FairValueGap[];
  orderBlocks: OrderBlock[];
  liquidityPools: LiquidityPool[];
  liquiditySweep: LiquiditySweep;
  structureShift: StructureShift;
  vwap: number;
  vwapDistancePct: number;
  bbWidthPct: number;
  isSqueeze: boolean;
  atrPct: number;
  volatilityRegime: VolatilityRegime;
  rejectionBias: 'BULLISH_ABSORPTION' | 'BEARISH_REJECTION' | 'NEUTRAL';
  trendBias: TrendBias;
}

export type DataHealthStatus = 'AVAILABLE' | 'MISSING' | 'STALE' | 'INVALID' | 'DEGRADED';

export interface SourceHealth {
  status: DataHealthStatus;
  observed: boolean;
  sourceTimestamp: number | null;
  fetchedAt: number | null;
  cacheAgeMs: number | null;
  isStale: boolean;
  validationOk: boolean;
  provider?: string;
  detail?: string;
}

export interface DataIntegrityReport {
  overallStatus: DataHealthStatus;
  evaluatedAt: string;
  spotMarketReady: boolean;
  futuresMarketReady: boolean;
  spotActionableAllowed: boolean;
  futuresActionableAllowed: boolean;
  actionableSignalAllowed: boolean;
  spotBlockedReasons: string[];
  futuresBlockedReasons: string[];
  blockedReasons: string[];
  degradedReasons: string[];
  zecSpot: SourceHealth;
  btcContext: SourceHealth;
  openInterest: SourceHealth;
  futuresCvd: SourceHealth;
  fundingAndMark: SourceHealth;
  futuresDepth: SourceHealth;
  spotFlowAndWhales: SourceHealth;
  ema200WarmupOk: boolean;
}

export interface MarketIntelligence {
  btcPrice: number;
  btcChange15mPct: number;
  btcTrend15m: TrendBias;
  btcTrend1h: TrendBias;
  btcRsi15m: number;
  zecVsBtcSpreadPct: number;
  btcAlignmentNote: string;
  vwap15m: number;
  vwapDistancePct: number;
  structure15m: StructureShift;
  volatilityRegime: VolatilityRegime;
  bbWidthPct: number;
  isSqueeze: boolean;
  effectiveRiskPct: number;
  trailingProtected: boolean;
  btcHealth?: SourceHealth;
}

export interface BehaviorShiftAlert {
  id: string;
  regime: BehaviorRegime;
  previousRegime: BehaviorRegime | null;
  title: string;
  detail: string;
  positioning: PositioningState;
  detectedAt: string;
  telegramSent: boolean;
}

export interface BehaviorIntelligence {
  regime: BehaviorRegime;
  regimeConfidence: number;
  regimeSummary: string;
  fourPillars: {
    directionalBias: {
      bias: TrendBias;
      bullishProbPct: number;
      bearishProbPct: number;
      summary: string;
    };
    positioning: {
      state: PositioningState;
      label: string;
      detail: string;
    };
    liquiditySupport: {
      state: LiquiditySupportState;
      detail: string;
    };
    executionEligibility: {
      state: ExecutionEligibilityState;
      reason: string;
    };
  };
  engines: {
    relativeStrength: {
      btcPrice: number;
      ethPrice: number;
      zecChange15mPct: number;
      btcChange15mPct: number;
      ethChange15mPct: number;
      zecVsBtc1hPct: number;
      zecVsEth1hPct: number;
      zecVsBtc24hPct: number;
      zecVsEth24hPct: number;
      leaderStatus: 'OUTPERFORMING' | 'LAGGING' | 'IN_LINE';
      relObserved?: boolean;
      btcObserved?: boolean;
    };
    whaleActivity: {
      largeBuyCount: number;
      largeSellCount: number;
      whaleBuyUsd: number;
      whaleSellUsd: number;
      whaleNetUsd: number;
      whaleBias: 'ACCUMULATING' | 'DISTRIBUTING' | 'BALANCED';
      nearestBidWall: { price: number; notionalUsd: number } | null;
      nearestAskWall: { price: number; notionalUsd: number } | null;
      orderbookImbalancePct: number;
      whalesObserved?: boolean;
      depthObserved?: boolean;
    };
    openInterest: {
      oiZec: number;
      oiUsd: number;
      oiChange15mPct: number;
      oiChange1hPct: number;
      oiChange4hPct: number;
      oiChange24hPct: number;
      fundingRatePct: number;
      markPrice: number;
      oiObserved?: boolean;
      fundingObserved?: boolean;
    };
    cvd: {
      spotVolume24hUsd: number;
      futuresVolume24hUsd: number;
      spotToFuturesRatio: number;
      spotCvd15mUsd: number;
      futuresCvd15mUsd: number;
      spotCvd4hUsd: number;
      futuresCvd4hUsd: number;
      takerBuySellRatio: number;
      flowDivergence: 'SPOT_LED' | 'FUTURES_LED' | 'ALIGNED_BUY' | 'ALIGNED_SELL' | 'BALANCED';
      spotCvdObserved?: boolean;
      futuresCvdObserved?: boolean;
      takerRatioObserved?: boolean;
      futuresVolumeObserved?: boolean;
    };
    liquidityRadar: {
      sweep15m: LiquiditySweep;
      eqPoolsCount: number;
      nearestSupport: number;
      nearestResistance: number;
      liqSupportNote: string;
    };
    structure: {
      m15: TrendBias;
      h1: TrendBias;
      h4: TrendBias;
      d1: TrendBias;
      structureShift15m: StructureShift;
      structureShift4h: StructureShift;
      bullishProbPct: number;
      bearishProbPct: number;
    };
    volatility: {
      atrPct15m: number;
      bbWidthPct15m: number;
      isSqueeze: boolean;
      regime: VolatilityRegime;
      expansionNote: string;
    };
    breakout: {
      state: BreakoutState;
      level: number | null;
      volumeConfirmed: boolean;
      cvdConfirmed: boolean;
      oiConfirmed: boolean;
      verdict: string;
    };
  };
  behaviorAlerts: BehaviorShiftAlert[];
  dataIntegrity?: DataIntegrityReport;
}

export interface Ticker24h {
  symbol: string;
  lastPrice: number;
  priceChange: number;
  priceChangePercent: number;
  highPrice: number;
  lowPrice: number;
  quoteVolume: number;
  source: string;
  closeTime?: number | null;
  isFallback?: boolean;
}

export interface HardFilterStatus {
  passed: boolean;
  adxPass: boolean;
  adxValue: number;
  mtfOrDivPass: boolean;
  reasons: string[];
  blockedReason: string | null;
}

export interface ConfluenceItem {
  label: string;
  points: number;
  maxPoints: number;
  met: boolean;
}

export interface PositionSizing {
  accountBalanceUsdt: number;
  riskPerTradePct: number;
  riskUsd: number;
  positionSizeZec: number;
  positionValueUsdt: number;
}

export interface TelegramAlert {
  id: string;
  symbol: string;
  market?: TradePlanMarket;
  timeframe: Timeframe;
  signal: SignalDirection;
  entry: number;
  tp1: number;
  tp2: number;
  tp3: number;
  stopLoss: number;
  score: number;
  confidence: number;
  macroTrend: TrendBias;
  riskRewardRatio: string;
  confluenceChecklist: ConfluenceItem[];
  positionSizing: PositionSizing;
  reason: string;
  lessonApplied?: string;
  adaptiveMinScore?: number;
  candleTimestamp: number;
  sentAt: string;
  rsiAtSignal: number;
  atrAtSignal: number;
  adxAtSignal: number;
  rvolAtSignal: number;
  h1Trend: TrendBias;
  source: 'bot_scan' | 'webhook' | 'manual_test';
  telegramForwarded: boolean;
}

export interface ManagedTrade {
  id: string;
  alertId: string;
  symbol: string;
  market?: TradePlanMarket;
  signal: SignalDirection;
  status: TradeStatus;
  entry: number;
  initialStopLoss: number;
  effectiveStopLoss: number;
  tp1: number;
  tp2: number;
  tp3: number;
  score: number;
  adaptiveMinScore?: number;
  macroTrend: TrendBias;
  positionSizing: PositionSizing;
  lessonApplied?: string;
  openedAt: string;
  updatedAt: string;
  closedAt: string | null;
  exitPrice: number | null;
  realizedR: number | null;
  notes: string[];
}

export interface PerformanceStats {
  totalTrades: number;
  wins: number;
  losses: number;
  breakevens: number;
  winRate: number;
  netR: number;
  consecutiveLosses: number;
  adaptiveMinScore: number;
  effectiveRiskPct: number;
  longWinRate: number;
  shortWinRate: number;
  recentLessons: string[];
}

export type TradeMode = 'FAST' | 'STRICT';

export interface BotAutomationStatus {
  autoDispatchEnabled: boolean;
  tradeMode?: TradeMode;
  fastMinScore?: number;
  fastRiskPct?: number;
  telegramConfigured: boolean;
  geminiConfigured: boolean;
  adaptiveMinScore: number;
  lastScanAt: string | null;
  lastTelegramSentAt: string | null;
  lastScanNote: string;
}

export type OpportunityState =
  | 'WATCH'
  | 'DEVELOPING'
  | 'CONFIRMED'
  | 'BLOCKED'
  | 'INVALIDATED'
  | 'EXPIRED';

export type MarketScenarioId =
  | 'LONG_BUILDUP'
  | 'SHORT_COVERING'
  | 'SHORT_BUILDUP'
  | 'LIQUIDATION_UNWIND'
  | 'SPOT_ACCUMULATION'
  | 'FAKE_BREAKOUT';

export type TradePlanMarket = 'FUTURES' | 'SPOT';
export type AxisGrade = 'STRONG' | 'MODERATE' | 'WEAK';

export interface CrossMarketScenario {
  id: MarketScenarioId;
  conditionAr: string;
  interpretationAr: string;
  actionAr: string;
  active: boolean;
  confidenceNote: string;
}

export interface FourAxisEvaluation {
  directionalBias: {
    score: number;
    grade: AxisGrade;
    bias: TrendBias;
    h4Bias: TrendBias;
    d1Bias: TrendBias;
    relativeMomentumNote: string;
  };
  positioningQuality: {
    score: number;
    grade: AxisGrade;
    oiTrend: string;
    cvdAlignment: string;
    fundingImpact: string;
    spotVsFuturesNote: string;
  };
  liquidityConfirmation: {
    score: number;
    grade: AxisGrade;
    orderbookNote: string;
    sweepReclaimNote: string;
    volumeNote: string;
  };
  executionEligibility: {
    score: number;
    eligible: boolean;
    entryDistancePct: number;
    slValidityOk: boolean;
    netRiskRewardTp1: number;
    netRiskRewardTp2: number;
    volatilityOk: boolean;
    blockingReasons: string[];
  };
}

export interface TradePlanInvalidationCondition {
  label: string;
  triggered: boolean;
  detail: string;
}

export interface TradePlan {
  id: string;
  version: number;
  market: TradePlanMarket;
  direction: 'LONG' | 'SHORT' | 'NO_TRADE';
  opportunityState: OpportunityState;
  entryZone: {
    low: number;
    high: number;
    optimal: number;
    structureBasis: string;
    distancePct: number;
  };
  stopLoss: {
    price: number;
    invalidationLevel: number;
    atrBuffer: number;
    distancePct: number;
    basis: string;
  };
  targets: {
    tp1: number;
    tp2: number;
    tp3: number;
    tp1Basis: string;
    tp2Basis: string;
    tp3Basis: string;
  };
  riskReward: {
    rawRrTp1: number;
    rawRrTp2: number;
    rawRrTp3: number;
    netRrTp1: number;
    netRrTp2: number;
    estimatedFeePct: number;
    fundingCostPct: number;
    slippageBufferPct: number;
    acceptable: boolean;
  };
  invalidationConditions: TradePlanInvalidationCondition[];
  tradeManagementRules: string[];
  manualDecisionNotice: string;
  versionReason: string;
  createdAt: string;
  expiresAt: string;
}

export interface ZecIntelligenceRadar {
  spotIntelligence: {
    price: number;
    change24hPct: number;
    volume24hUsd: number;
    spotCvd15mUsd: number;
    spotCvd4hUsd: number;
    spotOrderbookImbalancePct: number;
    accumulationSignal: 'ACCUMULATING' | 'DISTRIBUTING' | 'BALANCED';
    spotCvdObserved?: boolean;
    spotDepthObserved?: boolean;
  };
  futuresIntelligence: {
    markPrice: number;
    basisPct: number;
    volume24hUsd: number;
    oiZec: number;
    oiUsd: number;
    oiChange15mPct: number;
    oiChange1hPct: number;
    fundingRatePct: number;
    topTraderLongShortRatio: number;
    globalAccountLongShortRatio: number;
    liquidationPressure: 'SHORT_SQUEEZE_RISK' | 'LONG_FLUSH_RISK' | 'LOW';
    oiObserved?: boolean;
    fundingObserved?: boolean;
    topLsObserved?: boolean;
    globalLsObserved?: boolean;
    volumeObserved?: boolean;
  };
  crossMarket: {
    spotToFuturesRatio: number;
    divergenceLabel: string;
    activeScenarioId: MarketScenarioId | 'NEUTRAL_WAIT';
    scenarios: CrossMarketScenario[];
    evidenceRuleNote: string;
  };
  opportunityState: OpportunityState;
  opportunityHeadline: string;
  fourAxes: FourAxisEvaluation;
  futuresPlan: TradePlan;
  spotPlan: TradePlan;
  planVersions: TradePlan[];
  dataIntegrity?: DataIntegrityReport;
}

export interface DashboardPayload {
  ticker: Ticker24h;
  m15: TimeframeSnapshot;
  h1: TimeframeSnapshot;
  h4: TimeframeSnapshot;
  d1: TimeframeSnapshot;
  hardFilter: HardFilterStatus;
  marketIntelligence: MarketIntelligence;
  behaviorIntelligence: BehaviorIntelligence;
  zecRadar: ZecIntelligenceRadar;
  alerts: TelegramAlert[];
  activeTrade: ManagedTrade | null;
  tradesHistory: ManagedTrade[];
  performance: PerformanceStats;
  botStatus: BotAutomationStatus;
  dataIntegrity: DataIntegrityReport;
  updatedAt: string;
}

// ---------------------------------------------------------------------------
// Phase 3.4.1 — Shadow Observation Types (Strictly Additive & Read-Only)
// ---------------------------------------------------------------------------
export type ShadowSchemaVersion = 1;

export type ShadowPopulation =
  | 'CONFIRMED_ELIGIBLE'
  | 'COUNTERFACTUAL'
  | 'DIAGNOSTIC_LIFECYCLE';

export type ShadowTransitionReason =
  | 'INITIAL'
  | 'STATE_CHANGE'
  | 'DIRECTION_CHANGE'
  | 'BLOCK_REASON_CHANGE'
  | 'MATERIAL_LEVEL_SHIFT'
  | 'PRIOR_OBSERVATION_CLOSED'
  | 'INCOMPLETE_PLAN_GEOMETRY'
  | 'PLAN_GEOMETRY_RECOVERED'
  | 'POST_GAP_REBASELINE';

export type ShadowEntryEventStatus =
  | 'UNTOUCHED'
  | 'ZONE_TOUCHED_ONLY'
  | 'FILLED'
  | 'ENTRY_FILLED_THEN_STOPPED_OUT'
  | 'EXPIRED_UNFILLED'
  | 'INVALIDATED_BEFORE_FILL'
  | 'NO_TRADE_SKIPPED'
  | 'INCOMPLETE_DATA';

export type ShadowStructuralStatus =
  | 'PENDING_ENTRY'
  | 'ACTIVE'
  | 'CLOSED_TP3'
  | 'STOPPED_OUT'
  | 'EXPIRED_UNFILLED'
  | 'EXPIRED_IN_PROGRESS'
  | 'INVALIDATED_BEFORE_FILL'
  | 'NO_TRADE_SKIPPED'
  | 'INCOMPLETE_DATA';

export type ShadowManagedStatus =
  | 'PENDING_ENTRY'
  | 'ACTIVE'
  | 'TP1_HIT'
  | 'CLOSED_TP2'
  | 'CLOSED_TP3'
  | 'BREAKEVEN_EXIT'
  | 'TRAILING_STOP_WIN'
  | 'STOPPED_OUT'
  | 'EXPIRED_UNFILLED'
  | 'EXPIRED_IN_PROGRESS'
  | 'INVALIDATED_BEFORE_FILL'
  | 'NO_TRADE_SKIPPED'
  | 'INCOMPLETE_DATA';

export type ShadowAmbiguityCode =
  | 'GAP_OPEN_BEYOND_STOP'
  | 'OPEN_PAST_ENTRY_AND_STOP_SAME_CANDLE'
  | 'ENTRY_AND_SL_SAME_CANDLE'
  | 'ENTRY_AND_TP_SAME_CANDLE'
  | 'SL_AND_TP_SAME_CANDLE'
  | 'TP1_AND_BE_SAME_CANDLE'
  | 'TP1_AND_TRAILING_UPGRADE_SAME_CANDLE'
  | 'BE_AND_TP2_SAME_CANDLE'
  | 'GAP_THROUGH_STOP';

export interface ShadowAmbiguityEvent {
  candleOpenTs: number;
  candleCloseTs: number;
  code: ShadowAmbiguityCode;
  model: 'ENTRY' | 'STRUCTURAL' | 'MANAGED';
  resolution: string;
}

export interface ShadowObservationRecord {
  schemaVersion: ShadowSchemaVersion;
  id: string;
  dedupKey: string;
  sourceKind: 'ZEC_RADAR';
  transitionReason: ShadowTransitionReason;

  symbol: 'ZECUSDT';
  timeframe: '15m';
  candleOpenTs: number;
  candleCloseTs: number;
  candleIsoTime: string;
  recordedAt: string;
  candleProvider: CandleProvider;
  hadActiveLiveTradeAtCapture: boolean;

  market: TradePlanMarket;
  direction: 'LONG' | 'SHORT' | 'NO_TRADE';
  opportunityStateAtCapture: OpportunityState;
  population: ShadowPopulation;
  blockingReasonsAtCapture: string[];
  blockingSignature: string;

  frozenContext: {
    spotPriceAtCapture: number;
    regime: BehaviorRegime;
    regimeConfidence: number;
    positioningState: PositioningState;
    liquiditySupportState: LiquiditySupportState;
    executionEligibilityState: ExecutionEligibilityState;
    activeScenarioId: MarketScenarioId | 'NEUTRAL_WAIT';
    fourAxesScores: {
      directional: number;
      positioning: number;
      liquidity: number;
      execution: number;
    };
    hardFilterPassed: boolean;
    hardFilterBlockedReason: string | null;
    dataIntegritySummary: {
      overallStatus: DataHealthStatus;
      spotReady: boolean;
      futuresReady: boolean;
    };
    availability: {
      oiObserved: boolean;
      spotCvdObserved: boolean;
      futuresCvdObserved: boolean;
      fundingObserved: boolean;
      whalesObserved: boolean;
      depthObserved: boolean;
      relObserved: boolean;
    };
  };

  frozenPlan: {
    entryLow: number;
    entryHigh: number;
    entryOptimal: number;
    stopLoss: number;
    invalidationLevel: number;
    tp1: number;
    tp2: number;
    tp3: number;
    riskDist: number;
    stopDistPct: number;
    rawRrTp1: number;
    rawRrTp2: number;
    rawRrTp3: number;
    netRrTp1: number;
    netRrTp2: number;
    estimatedFeePct: number;
    fundingCostPct: number;
    slippageBufferPct: number;
    estimatedFrictionPct: number;
    frictionInR: number;
    entryExpiresAtTs: number;
    maxHorizonCloseTs: number;
  };

  evaluationProgress: {
    evaluationMode: '15M_BINANCE_OHLC_CONSERVATIVE';
    lastEvaluatedCandleOpenTs: number | null;
    lastEvaluatedCandleCloseTs: number | null;
    candlesEvaluated: number;
    entryStatus: ShadowEntryEventStatus;
    entryZoneTouchedAtTs: number | null;
    entryZoneTouchCandleOpenTs: number | null;
    entryFilledAtTs: number | null;
    entryFillCandleOpenTs: number | null;
    entryFillPrice: number | null;
    /** Legacy combined-envelope MFE price across active models (compatibility only; prefer per-model fields). */
    mfePrice: number | null;
    /** Legacy combined-envelope MAE price across active models (compatibility only; prefer per-model fields). */
    maePrice: number | null;
    /** Legacy combined-envelope MFE in R across active models (compatibility only; prefer per-model fields). */
    mfeR: number | null;
    /** Legacy combined-envelope MAE in R across active models (compatibility only; prefer per-model fields). */
    maeR: number | null;
    ambiguities: ShadowAmbiguityEvent[];
    incompleteReason: string | null;
  };

  structuralOutcome: {
    status: ShadowStructuralStatus;
    partialExitsModeled: false;
    tp1Reached: boolean;
    tp1ReachedAtTs: number | null;
    tp1PlanR: number;
    tp2Reached: boolean;
    tp2ReachedAtTs: number | null;
    tp2PlanR: number;
    tp3Reached: boolean;
    tp3ReachedAtTs: number | null;
    tp3PlanR: number;
    highestMilestone: 'NONE' | 'TP1' | 'TP2' | 'TP3';
    closedAtTs: number | null;
    exitPrice: number | null;
    realizedR: number | null;
    netRealizedR: number | null;
    markToMarketRAtHorizon: number | null;
    durationMinutesToClose: number | null;
    /** Independent MFE price observed strictly while the STRUCTURAL model was active. */
    mfePrice?: number | null;
    /** Independent MAE price observed strictly while the STRUCTURAL model was active. */
    maePrice?: number | null;
    /** Independent MFE in R observed strictly while the STRUCTURAL model was active. */
    mfeR?: number | null;
    /** Independent MAE in R observed strictly while the STRUCTURAL model was active. */
    maeR?: number | null;
  };

  managedOutcome: {
    status: ShadowManagedStatus;
    outcomeModelParity: 'CONSERVATIVE_15M_OHLC_APPROXIMATION';
    partialExitsModeled: false;
    effectiveStopLoss: number;
    trailingStage: 'INITIAL_SL' | 'BREAKEVEN' | 'PROFIT_LOCK_0_5R';
    tp1HitAtTs: number | null;
    trailingLockedAtTs: number | null;
    closedAtTs: number | null;
    exitPrice: number | null;
    realizedR: number | null;
    netRealizedR: number | null;
    markToMarketRAtHorizon: number | null;
    durationMinutesToClose: number | null;
    /** Independent MFE price observed strictly while the MANAGED model was active. */
    mfePrice?: number | null;
    /** Independent MAE price observed strictly while the MANAGED model was active. */
    maePrice?: number | null;
    /** Independent MFE in R observed strictly while the MANAGED model was active. */
    mfeR?: number | null;
    /** Independent MAE in R observed strictly while the MANAGED model was active. */
    maeR?: number | null;
  };
}

export interface ShadowOutcomeBucketStats {
  total: number;
  resolved: number;
  unresolved: number;
  wins: number;
  losses: number;
  breakevens: number;
  trailingWins: number;
  expiredUnfilled: number;
  expiredInProgress: number;
  invalidatedBeforeFill: number;
  incompleteData: number;
  noTradeSkipped: number;
  /** Number of decided observations contributing to decidedWinRatePct (0 when none are decided). */
  decidedCount?: number;
  /** Win rate percentage across decided observations, or null when decidedCount === 0 (distinct from a genuine 0% win rate). */
  decidedWinRatePct: number | null;
  netRealizedRTotal: number;
  rawRealizedRTotal: number;
}

export interface ShadowPopulationSummary {
  totalObservations: number;
  filledCount: number;
  zoneTouchedOnlyCount: number;
  structural: ShadowOutcomeBucketStats;
  managed: ShadowOutcomeBucketStats;
}

export interface ShadowSummaryReport {
  schemaVersion: ShadowSchemaVersion;
  generatedAt: string;
  evaluationMode: '15M_BINANCE_OHLC_CONSERVATIVE';
  managedParityLabel: 'CONSERVATIVE_15M_OHLC_APPROXIMATION';
  /** Explicitly scopes `populations` KPIs to retained in-memory observations (NOT lifetime history). */
  summaryScope?: 'RETAINED_IN_MEMORY_WINDOW_ONLY';
  /** Whether archived terminal records residing only in `shadow_archive.jsonl` (not loaded into memory) are included in `populations` KPIs. */
  includesArchivedInKpis?: false;
  /** True when recovered archived terminal records (`recoveredArchivedInMemoryCount > 0`) are currently loaded in memory and reflected in `populations` KPIs. */
  includesRecoveredArchivedInKpis?: boolean;
  /** Maximum recent terminal observations retained in memory across all populations combined. */
  retainedTerminalWindowLimit?: number;
  /** Clarifies that `archivedTerminalCount` is cumulative across history and not decremented by archive rotation. */
  archivedCountSemantics?: 'CUMULATIVE_EVER_ARCHIVED';
  totalActiveInMemory: number;
  totalTerminalInMemory: number;
  /** Cumulative historical count of terminal records ever archived (retained for compatibility). */
  archivedTerminalCount: number;
  /** Current number of unique valid terminal records retained inside `shadow_archive.jsonl`. */
  retainedArchivedCount?: number;
  /** Number of archived records currently loaded into `recentTerminalObservations` after store recovery (avoids double-counting). */
  recoveredArchivedInMemoryCount?: number;
  /** Archive retention limits and count of cumulative archived records excluded from `populations` KPIs. */
  archiveRetentionScope?: {
    maxLines: number;
    maxBytes: number;
    rotationStrategy: 'ATOMIC_TAIL_TRIM';
    archiveRecordsExcludedFromKpis: number;
  };
  /** Overall durability/continuity completeness indicator for committed KPIs (pending observations are never included). */
  dataCompleteness?: ShadowDataCompletenessStatus;
  /** Durable cycle watermark and cumulative gap continuity metadata (stored separately from observations). */
  continuity?: ShadowContinuityMetadata;
  /** Separate persistence health and uncommitted pending-commit metadata (pending rows are excluded from KPIs). */
  persistenceState?: ShadowPersistenceState;
  /** Per-population gap-window overlap metadata (does not alter observation counts or decidedWinRatePct). */
  populationGapWindows?: {
    confirmedEligible: ShadowPopulationGapWindow;
    counterfactual: ShadowPopulationGapWindow;
    diagnosticLifecycle: ShadowPopulationGapWindow;
  };
  populations: {
    confirmedEligible: {
      all: ShadowPopulationSummary;
      futures: ShadowPopulationSummary;
      spot: ShadowPopulationSummary;
    };
    counterfactual: {
      all: ShadowPopulationSummary;
      futures: ShadowPopulationSummary;
      spot: ShadowPopulationSummary;
      byState: Record<'DEVELOPING' | 'WATCH' | 'BLOCKED', ShadowPopulationSummary>;
    };
    diagnosticLifecycle: {
      all: ShadowPopulationSummary;
      futures: ShadowPopulationSummary;
      spot: ShadowPopulationSummary;
    };
  };
}

export type ShadowDataGapReason =
  | 'CYCLE_SKIPPED'
  | 'NON_ALIGNED_CYCLE_TIMESTAMP'
  | 'NON_BINANCE_PROVIDER_INTERRUPTION'
  | 'CYCLE_SKIPPED_WITH_PROVIDER_INTERRUPTION'
  | 'PENDING_QUEUE_OVERFLOW';

export interface ShadowDataGapRecord {
  id: string;
  reason: ShadowDataGapReason;
  fromCandleOpenTs: number;
  fromCandleCloseTs: number;
  toCandleOpenTs: number;
  firstMissingCandleOpenTs: number | null;
  missingCycleCount: number;
  nonAligned: boolean;
  deltaMs: number;
  detectedAt: string;
  /** True only when fromCandleOpenTs is itself the first missing/dropped cycle (fresh-store overflow: [from, to)). Default/omitted is left-exclusive (from, to). */
  intervalLeftInclusive?: boolean;
  /** Exact count of snapshots evicted from the pending queue (independent of missingCycleCount from skipped intervals). */
  overflowDroppedCount?: number;
  /** Exact candleOpenTs of the first snapshot evicted from the pending queue. */
  overflowFirstDroppedOpenTs?: number | null;
  /** Exact candleOpenTs of the last snapshot evicted from the pending queue. */
  overflowLastDroppedOpenTs?: number | null;
  /** Count of missing cycle slots within this gap where a non-Binance provider candle was observed. */
  providerInterruptedSlots?: number;
}

export type ShadowPersistenceHealth =
  | 'HEALTHY'
  | 'DEGRADED_PENDING_WRITE'
  | 'DEGRADED_POST_WAL_FAILURE'
  | 'READ_ONLY';

export interface ShadowPendingCommitSummary {
  pendingCycleCount: number;
  oldestPendingCandleOpenTs: number | null;
  newestPendingCandleOpenTs: number | null;
  stagedActiveCount: number;
  stagedTerminalCount: number;
  /** Candle open timestamp of the staged projection currently held in pendingCommit (null if cleared/evicted). */
  stagedProjectionCycleOpenTs?: number | null;
  overflowDroppedCycles: number;
  lastFailureAt: string | null;
  lastFailureMessage: string | null;
  consecutiveFailures: number;
}

export interface ShadowPendingWalCommitSummary {
  commitSeq: number;
  cycleCandleOpenTs: number | null;
  cycleCandleCloseTs: number | null;
  activeCount: number;
  terminalCount: number;
  archivedTerminalCount: number;
  gapCount: number;
}

export interface ShadowPersistenceState {
  health: ShadowPersistenceHealth;
  readOnly: boolean;
  dirtyPersist: boolean;
  hasPendingCommit: boolean;
  pendingCycleCount: number;
  maxPendingCycles: number;
  pendingOverflowCount: number;
  commitSeq: number;
  lastCommittedCycleCandleOpenTs: number | null;
  lastCommittedCycleCandleCloseTs: number | null;
  lastCommitAt: string | null;
  lastFailureAt: string | null;
  lastFailureMessage: string | null;
  consecutiveFailures: number;
  pendingCommit: ShadowPendingCommitSummary | null;
  /** Separate summary of a WAL-durable commit whose post-WAL archive or main-store rename has not yet completed. */
  pendingWalCommit?: ShadowPendingWalCommitSummary | null;
  /** True in read-only mode after in-memory cycle updates occurred without durable disk writes. */
  hasUnsavedReadOnlyUpdates?: boolean;
  /** True when the reported lastCommittedCycleCandleOpenTs was durably persisted/loaded (false for read-only in-memory advances). */
  lastCommittedCycleIsDurable?: boolean;
}

export type ShadowDataCompletenessStatus =
  | 'COMPLETE'
  | 'COMPLETE_WITH_LEGACY_START'
  | 'INCOMPLETE_GAPS_RECORDED'
  | 'DEGRADED_RECOVERY_LIMITED'
  | 'DEGRADED_PENDING_COMMIT';

export interface ShadowContinuityMetadata {
  watermarkInitialized: boolean;
  legacyWatermarkBootstrap: boolean;
  lastCommittedCycleCandleOpenTs: number | null;
  lastCommittedCycleCandleCloseTs: number | null;
  totalGapEvents: number;
  totalMissingCycles: number;
  totalOverflowDroppedCycles: number;
  retainedGapCount: number;
  maxRetainedGaps: number;
  hasGaps: boolean;
  lastGapAt: string | null;
  recentGaps: ShadowDataGapRecord[];
  /** True when continuity cannot be established due to corruption, archive-only recovery, malformed watermark, or inconsistent persisted metadata. */
  continuityDegraded?: boolean;
  /** Machine-readable reasons describing why continuityDegraded is true. */
  continuityDegradedReasons?: string[];
  /** True when a non-Binance provider candle was observed since the last committed Binance cycle. */
  pendingNonBinanceInterruption?: boolean;
}

export interface ShadowPopulationGapWindow {
  totalGapEventsInWindow: number;
  totalMissingCyclesInWindow: number;
  earliestObservationCandleOpenTs: number | null;
  latestObservationCandleOpenTs: number | null;
  /** Latest evaluation/closure/active-watermark candle timestamp used for lifetime gap overlap. */
  latestEvaluationCandleOpenTs?: number | null;
  hasGapsInWindow: boolean;
  hasUnresolvedPendingCycles: boolean;
  /** True when older gap records were evicted past MAX_DATA_GAPS retention and may affect this population's window. */
  retentionTruncated?: boolean;
  /** Number of total gap events older than the retained recentGaps window. */
  globalGapCountOutsideRetention?: number;
}

export type ShadowQualityModel = 'STRUCTURAL' | 'MANAGED';

export type ShadowSampleSufficiencyStatus =
  | 'INSUFFICIENT'
  | 'LIMITED_DESCRIPTIVE'
  | 'DESCRIPTIVE_ONLY';

export interface ShadowQualityNumericSummary {
  count: number;
  mean: number | null;
  median: number | null;
  p90: number | null;
  min: number | null;
  max: number | null;
}

export interface ShadowQualityExcursionStats {
  mfeR: ShadowQualityNumericSummary;
  maeR: ShadowQualityNumericSummary;
  recordsWithPerModelMfe: number;
  recordsWithPerModelMae: number;
  recordsMissingPerModelMfe: number;
  recordsMissingPerModelMae: number;
  recordsWithLegacyEnvelopeOnly: number;
}

export interface ShadowQualityExpiredMarkToMarket {
  expiredInProgressCount: number;
  recordsWithMarkToMarketR: number;
  meanMarkToMarketR: number | null;
  medianMarkToMarketR: number | null;
}

export interface ShadowQualityAmbiguityStats {
  filledRecordCount: number;
  recordsWithAmbiguity: number;
  ambiguityIncidenceRate: number | null;
  totalAmbiguityEvents: number;
  byCode: Record<string, number>;
}

export interface ShadowQualityStratificationBucket {
  key: string;
  totalObservations: number;
  actionableCount: number;
  filledCount: number;
  closedFilledCount: number;
  wins: number;
  trailingWins: number;
  losses: number;
  breakevens: number;
  decidedCount: number;
  decidedWinRatePct: number | null;
  realizedEligibleCount: number;
  meanNetRealizedR: number | null;
  meanRawRealizedR: number | null;
  sampleSufficiency: ShadowSampleSufficiencyStatus;
}

export interface ShadowQualityStratificationSet {
  buckets: ShadowQualityStratificationBucket[];
  totalDistinctKeys: number;
  truncatedBucketCount: number;
}

export interface ShadowQualityWarnings {
  hasArchiveExcluded: boolean;
  archiveRecordsExcludedFromKpis: number;
  hasGapsInWindow: boolean;
  retentionTruncated: boolean;
  continuityDegraded: boolean;
  continuityDegradedReasons: string[];
  hasPerRecordIncompleteData: boolean;
  incompleteRecordCount: number;
  hasPendingCommit: boolean;
}

export interface ShadowQualityModelMetrics {
  model: ShadowQualityModel;
  totalObservations: number;
  actionableCount: number;
  noTradeSkippedCount: number;
  incompleteDataCount: number;
  expiredUnfilledCount: number;
  expiredInProgressCount: number;
  invalidatedBeforeFillCount: number;
  filledCount: number;
  zoneTouchedOnlyCount: number;
  unresolvedCount: number;
  closedFilledCount: number;
  wins: number;
  trailingWins: number;
  losses: number;
  breakevens: number;
  decidedCount: number;
  decidedWinRatePct: number | null;
  breakevenRatePct: number | null;
  sampleSufficiency: ShadowSampleSufficiencyStatus;
  interpretationNote: string;

  actionableShare: number | null;
  noTradeRate: number | null;
  incompleteDataRate: number | null;
  unfilledExpiryInvalidationRate: number | null;
  fillRateActionable: number | null;
  zoneTouchConversionRate: number | null;

  realizedEligibleCount: number;
  missingRealizedDataCount: number;
  rawRealizedRTotal: number | null;
  netRealizedRTotal: number | null;
  meanRawRealizedR: number | null;
  meanNetRealizedR: number | null;
  grossPositiveRawR: number | null;
  grossNegativeAbsRawR: number | null;
  grossPositiveNetR: number | null;
  grossNegativeAbsNetR: number | null;
  profitFactorRaw: number | null;
  profitFactorNet: number | null;
  meanFrictionDragR: number | null;
  meanPlannedFrictionInR: number | null;

  durationMinutesToClose: ShadowQualityNumericSummary;
  excursions: ShadowQualityExcursionStats;
  expiredMarkToMarket: ShadowQualityExpiredMarkToMarket;
  ambiguities: ShadowQualityAmbiguityStats;
  incompleteReasonCounts: Record<string, number>;

  stratifications: {
    regime: ShadowQualityStratificationSet;
    direction: ShadowQualityStratificationSet;
    opportunityStateAtCapture: ShadowQualityStratificationSet;
    activeScenarioId: ShadowQualityStratificationSet;
    transitionReason: ShadowQualityStratificationSet;
    hadActiveLiveTradeAtCapture: ShadowQualityStratificationSet;
    blockingSignature: ShadowQualityStratificationSet;
  };
}

export interface ShadowQualityMarketSlice {
  population: ShadowPopulation;
  market: TradePlanMarket;
  totalObservations: number;
  warnings: ShadowQualityWarnings;
  structural: ShadowQualityModelMetrics;
  managed: ShadowQualityModelMetrics;
}

export interface ShadowQualityReport {
  schemaVersion: ShadowSchemaVersion;
  generatedAt: string;
  evaluationMode: '15M_BINANCE_OHLC_CONSERVATIVE';
  managedParityLabel: 'CONSERVATIVE_15M_OHLC_APPROXIMATION';
  summaryScope: 'RETAINED_IN_MEMORY_WINDOW_ONLY';
  includesArchivedInKpis: false;
  includesRecoveredArchivedInKpis: boolean;
  analyticsKind: 'DESCRIPTIVE_ONLY';
  disclaimer: string;
  sufficiencyThresholds: {
    insufficientBelow: number;
    limitedDescriptiveBelow: number;
    note: string;
  };
  blockingSignatureBucketCap: number;
  globalWarnings: ShadowQualityWarnings;
  slices: {
    confirmedEligible: {
      futures: ShadowQualityMarketSlice;
      spot: ShadowQualityMarketSlice;
    };
    counterfactual: {
      futures: ShadowQualityMarketSlice;
      spot: ShadowQualityMarketSlice;
    };
    diagnosticLifecycle: {
      futures: ShadowQualityMarketSlice;
      spot: ShadowQualityMarketSlice;
    };
  };
}
