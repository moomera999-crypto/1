import React, { useMemo, useState } from 'react';
import { Check, Copy, Download } from 'lucide-react';

type SnippetTab = 'full' | 'helper';

export const BotWebhookView: React.FC = () => {
  const [activeTab, setActiveTab] = useState<SnippetTab>('full');
  const [copied, setCopied] = useState(false);

  const origin =
    typeof window !== 'undefined' ? window.location.origin : 'http://localhost:3000';

  const helperSnippet = useMemo(
    () => `import os
import requests

DASHBOARD_WEBHOOK_URL = os.getenv("DASHBOARD_WEBHOOK_URL", "${origin}/api/webhook/bot")

def push_signal_to_dashboard(rec, m15_summary, h1_trend, sizing, adaptive_min_score):
    if not DASHBOARD_WEBHOOK_URL:
        return
    payload = {
        "event": "NEW_SIGNAL",
        "signal": rec.signal,
        "entry": rec.entry,
        "stop_loss": rec.stop_loss,
        "tp1": rec.tp1,
        "tp2": rec.tp2,
        "tp3": rec.tp3,
        "score": rec.score,
        "adaptive_min_score": adaptive_min_score,
        "macro_trend": rec.macro_trend,
        "risk_reward_ratio": rec.risk_reward_ratio,
        "risk_usd": sizing["risk_usd"],
        "position_size_zec": sizing["position_size_zec"],
        "position_value_usdt": sizing["position_value_usdt"],
        "confluence_checklist": [
            {"label": item.label, "points": item.points, "maxPoints": item.max_points, "met": item.met}
            for item in rec.confluence_checklist
        ],
        "reason": rec.reason,
        "lesson_applied": rec.lesson_applied,
        "candle_timestamp": m15_summary["candle_timestamp"],
        "rsi_14": m15_summary["rsi_14"],
        "atr_14": m15_summary["atr_14"],
        "adx_14": m15_summary["adx_14"],
        "rvol": m15_summary["rvol"],
        "h1_trend": h1_trend,
        "initial_status": "PENDING",
        "source": "webhook",
    }
    requests.post(DASHBOARD_WEBHOOK_URL, json=payload, timeout=10)

def push_trade_update_to_dashboard(trade_id, status, exit_price=None, realized_r=None, effective_sl=None, note=""):
    if not DASHBOARD_WEBHOOK_URL:
        return
    payload = {
        "event": "TRADE_UPDATE",
        "trade_id": trade_id,
        "status": status,
        "effective_stop_loss": effective_sl,
        "exit_price": exit_price,
        "realized_r": realized_r,
        "note": note,
    }
    requests.post(DASHBOARD_WEBHOOK_URL, json=payload, timeout=10)`,
    [origin]
  );

  const fullBotScript = useMemo(
    () => `import json
import logging
import os
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal, Optional

import ccxt
import pandas as pd
import pandas_ta as ta
import requests
from dotenv import load_dotenv
from google import genai
from google.genai import types
from pydantic import BaseModel, Field

load_dotenv()

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "YOUR_GEMINI_API_KEY")
TELEGRAM_BOT_TOKEN = os.getenv("TELEGRAM_BOT_TOKEN", "YOUR_TELEGRAM_BOT_TOKEN")
TELEGRAM_CHAT_ID = os.getenv("TELEGRAM_CHAT_ID", "YOUR_TELEGRAM_CHAT_ID")
DASHBOARD_WEBHOOK_URL = os.getenv("DASHBOARD_WEBHOOK_URL", "${origin}/api/webhook/bot")

ACCOUNT_BALANCE_USDT = float(os.getenv("ACCOUNT_BALANCE_USDT", "1000.0"))
RISK_PER_TRADE_PCT = float(os.getenv("RISK_PER_TRADE_PCT", "1.0"))

SYMBOL = "ZEC/USDT"
BTC_SYMBOL = "BTC/USDT"
CANDLES_LIMIT = 250
BASE_MIN_SCORE = 88
MAX_ADAPTIVE_SCORE = 95
MIN_ADX_HARD_GATE = 22.0
CANDLE_CLOSE_BUFFER_SEC = 4
JOURNAL_FILE = Path("trade_journal.json")

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s | %(levelname)s | %(message)s",
    datefmt="%Y-%m-%d %H:%M:%S",
)
logger = logging.getLogger("ZEC_SELF_LEARNING_BOT")


class ConfluenceChecklistItem(BaseModel):
    label: str
    points: int = Field(ge=0, le=30)
    max_points: int = Field(ge=1, le=30)
    met: bool


class InstitutionalTradeDecision(BaseModel):
    signal: Literal["LONG", "SHORT", "WAIT"]
    score: int = Field(ge=0, le=100)
    macro_trend: Literal["BULLISH", "BEARISH", "NEUTRAL"]
    risk_reward_ratio: str
    entry: float
    stop_loss: float
    tp1: float
    tp2: float
    tp3: float
    risk_usd: float
    position_size_zec: float
    position_value_usdt: float
    confluence_checklist: list[ConfluenceChecklistItem]
    reason: str
    lesson_applied: str


def validate_config() -> None:
    missing = []
    if not GEMINI_API_KEY or "YOUR_" in GEMINI_API_KEY:
        missing.append("GEMINI_API_KEY")
    if not TELEGRAM_BOT_TOKEN or "YOUR_" in TELEGRAM_BOT_TOKEN:
        missing.append("TELEGRAM_BOT_TOKEN")
    if not TELEGRAM_CHAT_ID or "YOUR_" in TELEGRAM_CHAT_ID:
        missing.append("TELEGRAM_CHAT_ID")
    if missing:
        raise EnvironmentError(f"Missing keys in .env: {', '.join(missing)}")


def compute_effective_risk_pct(volatility_regime: str, consecutive_losses: int) -> float:
    risk_pct = RISK_PER_TRADE_PCT
    if consecutive_losses == 1:
        risk_pct = min(risk_pct, 0.75)
    elif consecutive_losses >= 2:
        risk_pct = min(risk_pct, 0.5)
    if volatility_regime == "EXTREME":
        risk_pct = round(risk_pct * 0.7, 2)
    return max(0.4, round(risk_pct, 2))


def calculate_position_sizing(
    entry: float, stop_loss: float, risk_pct: float = RISK_PER_TRADE_PCT
) -> dict:
    risk_usd = round(ACCOUNT_BALANCE_USDT * (risk_pct / 100.0), 2)
    stop_dist = abs(entry - stop_loss)
    size_zec = round(risk_usd / stop_dist, 4) if stop_dist > 0 else 0.0
    value_usdt = round(size_zec * entry, 2)
    return {
        "account_balance_usdt": ACCOUNT_BALANCE_USDT,
        "risk_per_trade_pct": risk_pct,
        "risk_usd": risk_usd,
        "position_size_zec": size_zec,
        "position_value_usdt": value_usdt,
    }


def load_journal() -> dict:
    if JOURNAL_FILE.exists():
        try:
            data = json.loads(JOURNAL_FILE.read_text(encoding="utf-8"))
            if isinstance(data, dict):
                data.setdefault("open_trades", [])
                data.setdefault("closed_trades", [])
                return data
        except Exception as exc:
            logger.warning("Failed to load trade_journal.json, starting fresh: %s", exc)
    return {"open_trades": [], "closed_trades": []}


def save_journal(journal: dict) -> None:
    try:
        JOURNAL_FILE.write_text(
            json.dumps(journal, ensure_ascii=False, indent=2),
            encoding="utf-8",
        )
    except Exception as exc:
        logger.error("Failed to save trade_journal.json: %s", exc)


def compute_performance_and_threshold(
    journal: dict, volatility_regime: str = "NORMAL"
) -> dict:
    closed = journal.get("closed_trades", [])
    recent = closed[-10:]
    wins = sum(1 for t in recent if t.get("status") in ("CLOSED_TP2", "CLOSED_TP3"))
    breakevens = sum(
        1
        for t in recent
        if t.get("status") == "BREAKEVEN_WIN"
        or (t.get("status") == "STOPPED_OUT" and float(t.get("realized_r", 0)) > 0)
    )
    losses = sum(
        1
        for t in recent
        if t.get("status") == "STOPPED_OUT" and float(t.get("realized_r", -1)) < 0
    )

    consecutive_losses = 0
    for t in reversed(closed):
        if t.get("status") == "STOPPED_OUT" and float(t.get("realized_r", -1)) < 0:
            consecutive_losses += 1
        else:
            break

    recent_5_losses = sum(
        1
        for t in closed[-5:]
        if t.get("status") == "STOPPED_OUT" and float(t.get("realized_r", -1)) < 0
    )
    adaptive_min_score = BASE_MIN_SCORE
    if consecutive_losses == 1:
        adaptive_min_score = 90
    elif consecutive_losses == 2:
        adaptive_min_score = 92
    elif consecutive_losses >= 3:
        adaptive_min_score = MAX_ADAPTIVE_SCORE
    elif recent_5_losses >= 3:
        adaptive_min_score = 91

    adaptive_min_score = min(MAX_ADAPTIVE_SCORE, max(BASE_MIN_SCORE, adaptive_min_score))
    decided = wins + losses
    win_rate_pct = round((wins / decided) * 100.0, 1) if decided > 0 else (100.0 if breakevens > 0 else 0.0)

    long_closed = [t for t in closed if t.get("signal") == "LONG" and t.get("status") != "BREAKEVEN_WIN"]
    long_wins = sum(1 for t in long_closed if t.get("status") in ("CLOSED_TP2", "CLOSED_TP3"))
    long_win_rate = round((long_wins / len(long_closed)) * 100.0, 1) if long_closed else 0.0

    short_closed = [t for t in closed if t.get("signal") == "SHORT" and t.get("status") != "BREAKEVEN_WIN"]
    short_wins = sum(1 for t in short_closed if t.get("status") in ("CLOSED_TP2", "CLOSED_TP3"))
    short_win_rate = round((short_wins / len(short_closed)) * 100.0, 1) if short_closed else 0.0

    effective_risk_pct = compute_effective_risk_pct(volatility_regime, consecutive_losses)
    recent_notes = [
        f"{t.get('signal')} ({t.get('status')}, R={t.get('realized_r', 0)}): {t.get('lesson_applied') or t.get('close_note', '')}"
        for t in closed[-4:]
    ]
    return {
        "total_closed": len(closed),
        "wins": wins,
        "losses": losses,
        "breakevens": breakevens,
        "win_rate_pct": win_rate_pct,
        "long_win_rate": long_win_rate,
        "short_win_rate": short_win_rate,
        "consecutive_losses": consecutive_losses,
        "adaptive_min_score": adaptive_min_score,
        "effective_risk_pct": effective_risk_pct,
        "recent_notes": recent_notes,
    }


def send_telegram_text(text: str) -> None:
    try:
        url = f"https://api.telegram.org/bot{TELEGRAM_BOT_TOKEN}/sendMessage"
        resp = requests.post(
            url,
            json={
                "chat_id": TELEGRAM_CHAT_ID,
                "text": text,
                "parse_mode": "HTML",
                "disable_web_page_preview": True,
            },
            timeout=15,
        )
        resp.raise_for_status()
    except Exception as exc:
        logger.error("Telegram send error: %s", exc)


def post_to_dashboard_webhook(payload: dict) -> None:
    if not DASHBOARD_WEBHOOK_URL:
        return
    try:
        requests.post(DASHBOARD_WEBHOOK_URL, json=payload, timeout=10)
    except Exception as exc:
        logger.warning("Dashboard webhook error: %s", exc)


def create_exchange() -> ccxt.binance:
    return ccxt.binance(
        {"enableRateLimit": True, "timeout": 20000, "options": {"defaultType": "spot"}}
    )


def create_gemini_client() -> genai.Client:
    return genai.Client(api_key=GEMINI_API_KEY)


def fetch_ohlcv_df(
    exchange: ccxt.binance, symbol: str, timeframe: str, limit: int = CANDLES_LIMIT
) -> pd.DataFrame:
    ohlcv = exchange.fetch_ohlcv(symbol, timeframe=timeframe, limit=limit)
    if not ohlcv or len(ohlcv) < 60:
        raise ValueError(f"Insufficient candles for {symbol} {timeframe}")
    df = pd.DataFrame(
        ohlcv, columns=["timestamp", "open", "high", "low", "close", "volume"]
    )
    df["datetime"] = pd.to_datetime(df["timestamp"], unit="ms", utc=True)
    return df


def safe_ema(series: pd.Series, length: int) -> pd.Series:
    ema_s = ta.ema(series, length=length)
    if ema_s is None or ema_s.dropna().empty:
        return series.ewm(span=length, adjust=False).mean()
    return ema_s


def calculate_indicators(df: pd.DataFrame) -> pd.DataFrame:
    df = df.copy()
    df["rsi_14"] = ta.rsi(df["close"], length=14)
    df["ema_20"] = safe_ema(df["close"], 20)
    df["ema_50"] = safe_ema(df["close"], 50)
    df["ema_200"] = safe_ema(df["close"], 200)
    macd_df = ta.macd(df["close"], fast=12, slow=26, signal=9)
    df["macd"] = macd_df["MACD_12_26_9"]
    df["macd_hist"] = macd_df["MACDh_12_26_9"]
    df["macd_signal"] = macd_df["MACDs_12_26_9"]
    df["atr_14"] = ta.atr(df["high"], df["low"], df["close"], length=14)
    adx_df = ta.adx(df["high"], df["low"], df["close"], length=14)
    df["adx_14"] = adx_df["ADX_14"]
    df["vol_sma_20"] = ta.sma(df["volume"], length=20)
    df["rvol"] = df["volume"] / df["vol_sma_20"].replace(0, pd.NA)
    return df


def detect_equal_liquidity_pools(closed_df: pd.DataFrame) -> dict:
    recent = closed_df.tail(50).reset_index(drop=True)
    tolerance = 0.0028
    pivot_highs, pivot_lows = [], []
    for i in range(2, len(recent) - 2):
        h = float(recent.iloc[i]["high"])
        if all(h >= float(recent.iloc[k]["high"]) for k in (i - 2, i - 1, i + 1, i + 2)):
            pivot_highs.append((i, h))
        l = float(recent.iloc[i]["low"])
        if all(l <= float(recent.iloc[k]["low"]) for k in (i - 2, i - 1, i + 1, i + 2)):
            pivot_lows.append((i, l))

    eqh, eql = [], []
    for i in range(len(pivot_highs)):
        for j in range(i + 1, len(pivot_highs)):
            if pivot_highs[j][0] - pivot_highs[i][0] >= 3:
                if abs(pivot_highs[j][1] - pivot_highs[i][1]) / pivot_highs[i][1] <= tolerance:
                    eqh.append(round((pivot_highs[i][1] + pivot_highs[j][1]) / 2.0, 4))
    for i in range(len(pivot_lows)):
        for j in range(i + 1, len(pivot_lows)):
            if pivot_lows[j][0] - pivot_lows[i][0] >= 3:
                if abs(pivot_lows[j][1] - pivot_lows[i][1]) / pivot_lows[i][1] <= tolerance:
                    eql.append(round((pivot_lows[i][1] + pivot_lows[j][1]) / 2.0, 4))

    return {"equal_highs": sorted(set(eqh))[-3:], "equal_lows": sorted(set(eql))[-3:]}


def detect_order_blocks(closed_df: pd.DataFrame) -> list[dict]:
    recent = closed_df.tail(50).reset_index(drop=True)
    bull_ob, bear_ob = None, None
    for i in range(2, len(recent) - 1):
        ob = recent.iloc[i]
        imp = recent.iloc[i + 1]
        atr = float(imp["atr_14"]) if pd.notna(imp["atr_14"]) else float(imp["high"] - imp["low"])
        imp_body = abs(float(imp["close"]) - float(imp["open"]))
        prev_high = max(float(recent.iloc[i - 1]["high"]), float(ob["high"]))
        prev_low = min(float(recent.iloc[i - 1]["low"]), float(ob["low"]))
        subsequent = recent.iloc[i + 2 :]

        if (
            float(ob["close"]) < float(ob["open"])
            and float(imp["close"]) > float(imp["open"])
            and float(imp["close"]) > prev_high
            and (imp_body >= 1.1 * atr or (pd.notna(imp["rvol"]) and float(imp["rvol"]) >= 1.2))
        ):
            mitigated = bool((subsequent["close"] < float(ob["low"])).any()) if not subsequent.empty else False
            if not mitigated:
                bull_ob = {"type": "BULLISH_OB", "low": round(float(ob["low"]), 4), "high": round(float(ob["high"]), 4)}

        if (
            float(ob["close"]) > float(ob["open"])
            and float(imp["close"]) < float(imp["open"])
            and float(imp["close"]) < prev_low
            and (imp_body >= 1.1 * atr or (pd.notna(imp["rvol"]) and float(imp["rvol"]) >= 1.2))
        ):
            mitigated = bool((subsequent["close"] > float(ob["high"])).any()) if not subsequent.empty else False
            if not mitigated:
                bear_ob = {"type": "BEARISH_OB", "low": round(float(ob["low"]), 4), "high": round(float(ob["high"]), 4)}

    return [b for b in (bull_ob, bear_ob) if b is not None]


def detect_liquidity_sweep(closed_df: pd.DataFrame) -> dict:
    if len(closed_df) < 25:
        return {"type": "NONE", "swept_level": None}
    lookback = closed_df.iloc[-33:-3]
    recent_3 = closed_df.tail(3)
    prior_high = float(lookback["high"].max())
    prior_low = float(lookback["low"].min())
    for _, c in recent_3.iloc[::-1].iterrows():
        if float(c["low"]) < prior_low and float(c["close"]) > prior_low:
            return {"type": "BULLISH_SWEEP", "swept_level": round(prior_low, 4)}
        if float(c["high"]) > prior_high and float(c["close"]) < prior_high:
            return {"type": "BEARISH_SWEEP", "swept_level": round(prior_high, 4)}
    return {"type": "NONE", "swept_level": None}


def detect_structure_shift(closed_df: pd.DataFrame, trend_bias: str) -> str:
    if len(closed_df) < 22:
        return "CONSOLIDATION"
    prev_win = closed_df.iloc[-22:-2]
    last_close = float(closed_df.iloc[-1]["close"])
    prev_high = float(prev_win["high"].max())
    prev_low = float(prev_win["low"].min())
    if last_close > prev_high:
        return "CHOCH_BULLISH" if trend_bias == "BEARISH" else "BOS_BULLISH"
    if last_close < prev_low:
        return "CHOCH_BEARISH" if trend_bias == "BULLISH" else "BOS_BEARISH"
    return "CONSOLIDATION"


def detect_candle_rejection(curr: pd.Series) -> str:
    o, h, l, c = float(curr["open"]), float(curr["high"]), float(curr["low"]), float(curr["close"])
    rng = max(1e-6, h - l)
    body = max(1e-6, abs(c - o))
    upper_wick = h - max(o, c)
    lower_wick = min(o, c) - l
    close_pos = (c - l) / rng
    if lower_wick >= body * 1.8 and close_pos >= 0.62:
        return "BULLISH_ABSORPTION"
    if upper_wick >= body * 1.8 and close_pos <= 0.38:
        return "BEARISH_REJECTION"
    return "NEUTRAL"


def compute_session_vwap(closed_df: pd.DataFrame) -> float:
    recent = closed_df.tail(48)
    typical = (recent["high"] + recent["low"] + recent["close"]) / 3.0
    vol_sum = float(recent["volume"].sum())
    if vol_sum <= 0:
        return round(float(recent.iloc[-1]["close"]), 4)
    return round(float((typical * recent["volume"]).sum() / vol_sum), 4)


def compute_bb_squeeze(closed_df: pd.DataFrame) -> tuple[float, bool]:
    if len(closed_df) < 25:
        return 3.0, False
    rolling_mean = closed_df["close"].rolling(20).mean()
    rolling_std = closed_df["close"].rolling(20).std(ddof=0)
    widths = ((4.0 * rolling_std) / rolling_mean.replace(0, pd.NA)) * 100.0
    valid = widths.dropna()
    if valid.empty:
        return 3.0, False
    curr_width = float(valid.iloc[-1])
    p25 = float(valid.tail(30).quantile(0.25))
    return round(curr_width, 2), bool(curr_width <= max(2.1, p25))


def detect_rsi_divergence(closed_df: pd.DataFrame) -> dict:
    recent = closed_df.tail(30).reset_index(drop=True)
    if len(recent) < 18:
        return {"type": "NONE"}
    split = int(len(recent) * 0.55)
    f_half, s_half = recent.iloc[:split], recent.iloc[split:]
    l1, l2 = f_half.loc[f_half["low"].idxmin()], s_half.loc[s_half["low"].idxmin()]
    if pd.notna(l1["rsi_14"]) and pd.notna(l2["rsi_14"]) and l2["low"] < l1["low"] and l2["rsi_14"] > l1["rsi_14"] + 2 and l2["rsi_14"] <= 46:
        return {"type": "BULLISH"}
    h1, h2 = f_half.loc[f_half["high"].idxmax()], s_half.loc[s_half["high"].idxmax()]
    if pd.notna(h1["rsi_14"]) and pd.notna(h2["rsi_14"]) and h2["high"] > h1["high"] and h2["rsi_14"] < h1["rsi_14"] - 2 and h2["rsi_14"] >= 54:
        return {"type": "BEARISH"}
    return {"type": "NONE"}


def detect_fair_value_gaps(closed_df: pd.DataFrame) -> list[dict]:
    recent = closed_df.tail(30).reset_index(drop=True)
    fvgs = []
    for i in range(2, len(recent)):
        c0, c1, c2 = recent.iloc[i - 2], recent.iloc[i - 1], recent.iloc[i]
        subsequent = recent.iloc[i + 1 :]
        if c2["low"] > c0["high"] and (c2["low"] - c0["high"]) / c1["close"] >= 0.0012:
            if not (not subsequent.empty and (subsequent["low"] <= c0["high"]).any()):
                fvgs.append({"type": "BULLISH_FVG", "low": round(float(c0["high"]), 4), "high": round(float(c2["low"]), 4)})
        if c2["high"] < c0["low"] and (c0["low"] - c2["high"]) / c1["close"] >= 0.0012:
            if not (not subsequent.empty and (subsequent["high"] >= c0["low"]).any()):
                fvgs.append({"type": "BEARISH_FVG", "low": round(float(c2["high"]), 4), "high": round(float(c0["low"]), 4)})
    return fvgs[-4:]


def extract_timeframe_summary(df: pd.DataFrame) -> dict:
    closed_df = df.iloc[:-1].copy()
    curr = closed_df.iloc[-1]
    prev = closed_df.iloc[-2]
    recent_50 = closed_df.tail(50)
    recent_30 = closed_df.tail(30)
    ema20, ema50, ema200 = float(curr["ema_20"]), float(curr["ema_50"]), float(curr["ema_200"])
    close = float(curr["close"])
    prev_close = float(prev["close"])
    atr = float(curr["atr_14"]) if pd.notna(curr["atr_14"]) else max(0.2, close * 0.01)
    trend = "BULLISH" if (ema20 > ema50 and close > ema200) else ("BEARISH" if (ema20 < ema50 and close < ema200) else "NEUTRAL")

    vwap = compute_session_vwap(closed_df)
    vwap_dist_pct = round(((close - vwap) / vwap) * 100.0, 2) if vwap > 0 else 0.0
    bb_width_pct, is_squeeze = compute_bb_squeeze(closed_df)
    atr_pct = round((atr / close) * 100.0, 2) if close > 0 else 1.0
    if atr_pct >= 2.1:
        vol_regime = "EXTREME"
    elif is_squeeze or atr_pct <= 0.55:
        vol_regime = "COMPRESSION"
    elif atr_pct >= 1.25:
        vol_regime = "EXPANSION"
    else:
        vol_regime = "NORMAL"

    return {
        "candle_timestamp": int(curr["timestamp"]),
        "candle_time_utc": curr["datetime"].strftime("%Y-%m-%d %H:%M UTC"),
        "close": round(close, 4),
        "change_pct": round(((close - prev_close) / prev_close) * 100.0, 2) if prev_close > 0 else 0.0,
        "rvol": round(float(curr["rvol"]) if pd.notna(curr["rvol"]) else 1.0, 2),
        "adx_14": round(float(curr["adx_14"]) if pd.notna(curr["adx_14"]) else 0.0, 2),
        "rsi_14": round(float(curr["rsi_14"]), 2),
        "ema_20": round(ema20, 4),
        "ema_50": round(ema50, 4),
        "ema_200": round(ema200, 4),
        "macd": round(float(curr["macd"]), 4),
        "macd_signal": round(float(curr["macd_signal"]), 4),
        "macd_hist": round(float(curr["macd_hist"]), 4),
        "atr_14": round(atr, 4),
        "atr_pct": atr_pct,
        "vwap": vwap,
        "vwap_distance_pct": vwap_dist_pct,
        "bb_width_pct": bb_width_pct,
        "is_squeeze": is_squeeze,
        "volatility_regime": vol_regime,
        "structure_shift": detect_structure_shift(closed_df, trend),
        "rejection_bias": detect_candle_rejection(curr),
        "swing_high_30": round(float(recent_30["high"].max()), 4),
        "swing_low_30": round(float(recent_30["low"].min()), 4),
        "demand_zone_50": round(float(recent_50["low"].min()), 4),
        "supply_zone_50": round(float(recent_50["high"].max()), 4),
        "rsi_divergence": detect_rsi_divergence(closed_df),
        "active_fvgs": detect_fair_value_gaps(closed_df),
        "order_blocks": detect_order_blocks(closed_df),
        "liquidity_pools": detect_equal_liquidity_pools(closed_df),
        "liquidity_sweep": detect_liquidity_sweep(closed_df),
        "trend_bias": trend,
    }


def fetch_btc_context(exchange: ccxt.binance, zec_m15: dict) -> dict:
    try:
        btc_15m = extract_timeframe_summary(
            calculate_indicators(fetch_ohlcv_df(exchange, BTC_SYMBOL, "15m", CANDLES_LIMIT))
        )
        btc_1h = extract_timeframe_summary(
            calculate_indicators(fetch_ohlcv_df(exchange, BTC_SYMBOL, "1h", CANDLES_LIMIT))
        )
        spread = round(zec_m15["change_pct"] - btc_15m["change_pct"], 2)
        if zec_m15["trend_bias"] != "NEUTRAL" and zec_m15["trend_bias"] == btc_1h["trend_bias"]:
            note = f"Aligned with BTC 1H ({btc_1h['trend_bias']})"
        elif btc_1h["trend_bias"] == "NEUTRAL":
            note = "BTC 1H neutral — ZEC isolated structure"
        else:
            note = f"Diverging from BTC 1H ({btc_1h['trend_bias']})"
        return {
            "btc_price": btc_15m["close"],
            "btc_change_15m_pct": btc_15m["change_pct"],
            "btc_trend_15m": btc_15m["trend_bias"],
            "btc_trend_1h": btc_1h["trend_bias"],
            "btc_rsi_15m": btc_15m["rsi_14"],
            "zec_vs_btc_spread_pct": spread,
            "alignment_note": note,
        }
    except Exception as exc:
        logger.warning("BTC context fallback (%s)", exc)
        return {
            "btc_price": 0.0,
            "btc_change_15m_pct": 0.0,
            "btc_trend_15m": "NEUTRAL",
            "btc_trend_1h": "NEUTRAL",
            "btc_rsi_15m": 50.0,
            "zec_vs_btc_spread_pct": 0.0,
            "alignment_note": "BTC telemetry temporarily unavailable",
        }


def check_hard_filters(
    m15: dict, h1: dict, h4: dict, btc_ctx: dict
) -> tuple[bool, list[str], str]:
    adx_15 = m15["adx_14"]
    if adx_15 < 20.0:
        return False, [], f"Ranging market (ADX={adx_15} < 20)."
    if adx_15 <= MIN_ADX_HARD_GATE:
        return False, [], f"ADX below gate ({adx_15} <= 22)."

    reasons = [f"ADX={adx_15} (>22)"]
    aligned_15_1h = m15["trend_bias"] != "NEUTRAL" and m15["trend_bias"] == h1["trend_bias"]
    full_3tf_aligned = aligned_15_1h and h4["trend_bias"] == m15["trend_bias"]
    confirmed_sub_align = aligned_15_1h and (
        h4["trend_bias"] == "NEUTRAL"
        or m15["liquidity_sweep"]["type"] != "NONE"
        or m15["structure_shift"].startswith("CHOCH")
        or m15["structure_shift"].startswith("BOS")
    )
    div = m15["rsi_divergence"]["type"]
    near_d = abs(m15["close"] - h4["demand_zone_50"]) / h4["demand_zone_50"] <= 0.015
    near_s = abs(m15["close"] - h4["supply_zone_50"]) / h4["supply_zone_50"] <= 0.015
    strong_div = ((div == "BULLISH" and near_d) or (div == "BEARISH" and near_s)) and (
        m15["liquidity_sweep"]["type"] != "NONE" or m15["rejection_bias"] != "NEUTRAL"
    )

    if full_3tf_aligned:
        reasons.append(f"Full 3-TF aligned ({m15['trend_bias']})")
    elif confirmed_sub_align:
        reasons.append(f"15m/1h aligned ({m15['trend_bias']}) + structure trigger")
    if strong_div:
        reasons.append(f"{div} divergence + sweep/rejection at 4H zone")
    if m15["structure_shift"] != "CONSOLIDATION":
        reasons.append(m15["structure_shift"])
    if m15["is_squeeze"]:
        reasons.append(f"BB Squeeze ({m15['bb_width_pct']}%)")
    if m15["liquidity_sweep"]["type"] != "NONE":
        reasons.append(f"Sweep: {m15['liquidity_sweep']['type']}")
    reasons.append(f"BTC 1H {btc_ctx['btc_trend_1h']} ({btc_ctx['btc_change_15m_pct']:+.2f}%)")

    if not (full_3tf_aligned or confirmed_sub_align or strong_div):
        return False, [], "No confirmed 3-TF alignment, structure trigger, or 4H divergence."

    vol_or_sweep = (
        m15["rvol"] >= 1.05
        or m15["liquidity_sweep"]["type"] != "NONE"
        or m15["rejection_bias"] != "NEUTRAL"
    )
    if not vol_or_sweep:
        return False, [], f"Low volume ({m15['rvol']}x < 1.05x) without sweep/rejection."

    btc_shock_bull = (
        m15["trend_bias"] == "BULLISH"
        and btc_ctx["btc_change_15m_pct"] <= -1.2
        and m15["liquidity_sweep"]["type"] != "BULLISH_SWEEP"
    )
    btc_shock_bear = (
        m15["trend_bias"] == "BEARISH"
        and btc_ctx["btc_change_15m_pct"] >= 1.2
        and m15["liquidity_sweep"]["type"] != "BEARISH_SWEEP"
    )
    if btc_shock_bull or btc_shock_bear:
        return False, [], f"BTC shock guard ({btc_ctx['btc_change_15m_pct']:+.2f}% opposing ZEC)."

    overextended = abs(m15["vwap_distance_pct"]) > 2.6 and (
        (m15["trend_bias"] == "BULLISH" and m15["vwap_distance_pct"] > 0)
        or (m15["trend_bias"] == "BEARISH" and m15["vwap_distance_pct"] < 0)
    )
    if overextended:
        return False, [], f"VWAP overextension guard ({m15['vwap_distance_pct']}% from VWAP)."

    return True, reasons, ""


def analyze_with_gemini(
    client: genai.Client,
    m15: dict,
    h1: dict,
    h4: dict,
    btc_ctx: dict,
    filter_reasons: list[str],
    perf: dict,
) -> InstitutionalTradeDecision:
    atr = m15["atr_14"]
    suggested_long_sl = round(m15["swing_low_30"] - (0.5 * atr), 4)
    suggested_short_sl = round(m15["swing_high_30"] + (0.5 * atr), 4)
    dyn_risk_pct = perf["effective_risk_pct"]
    long_sizing = calculate_position_sizing(m15["close"], suggested_long_sl, dyn_risk_pct)
    short_sizing = calculate_position_sizing(m15["close"], suggested_short_sl, dyn_risk_pct)
    adaptive_min = perf["adaptive_min_score"]

    payload = {
        "pair": SYMBOL,
        "hard_filter_triggers": filter_reasons,
        "btc_market_leader": btc_ctx,
        "performance_feedback": perf,
        "risk_management": {
            "account_balance_usdt": ACCOUNT_BALANCE_USDT,
            "dynamic_risk_pct": dyn_risk_pct,
            "volatility_regime": m15["volatility_regime"],
            "long_sl_anchor": suggested_long_sl,
            "short_sl_anchor": suggested_short_sl,
            "long_sizing_estimate": long_sizing,
            "short_sizing_estimate": short_sizing,
        },
        "macro_4h": h4,
        "structure_1h": h1,
        "execution_15m": m15,
    }

    system_instruction = (
        "أنت مدير مخاطر مؤسسي ومحلل SMC محترف لزوج ZEC/USDT مزود بذكاء سياقي للسوق وتعلّم ذاتي.\\n"
        "قيّم الصفقة وفق جدول 100 نقطة: توافق 4H/1H + قيادة BTC (30 نقطة)، RVOL > 1.3 وتموضع VWAP (20 نقطة)، "
        "Order Block / FVG / Sweep / BOS-CHoCH (25 نقطة)، زخم RSI/MACD/ADX/Rejection (25 نقطة).\\n"
        "اخصم 15 نقطة إذا كانت الصفقة تعاكس اتجاه BTC على 1H أو بعيدة عن VWAP بأكثر من 2.0% بدون سحب سيولة.\\n"
        f"راجع performance_feedback (long_win_rate, short_win_rate, consecutive_losses): الحد الأدنى التكيفي الحالي هو {adaptive_min}/100. "
        f"إذا كان score أقل من {adaptive_min} فاجعل signal = WAIT.\\n"
        "ضع stop_loss خلف Swing Low/High مضافاً إليه 0.5 * ATR، واحسب TP1 (1:1.5) وTP2 (1:2.5) وTP3 (1:4).\\n"
        "اكتب reason وlesson_applied بالعربية مع توضيح تأثير BTC وVWAP وسجل الأداء.\\n"
        "أرجع JSON فقط مطابقاً للمخطط."
    )

    resp = client.models.generate_content(
        model="gemini-2.5-flash",
        contents=json.dumps(payload, ensure_ascii=False),
        config=types.GenerateContentConfig(
            system_instruction=system_instruction,
            response_mime_type="application/json",
            response_schema=InstitutionalTradeDecision,
            temperature=0.05,
        ),
    )
    decision = InstitutionalTradeDecision.model_validate_json(resp.text)
    if decision.score < adaptive_min:
        decision.signal = "WAIT"

    if decision.signal in ("LONG", "SHORT"):
        is_long = decision.signal == "LONG"
        levels_valid = (
            decision.stop_loss < decision.entry < decision.tp1 < decision.tp2 < decision.tp3
            if is_long
            else decision.tp3 < decision.tp2 < decision.tp1 < decision.entry < decision.stop_loss
        )
        risk_dist = abs(decision.entry - decision.stop_loss)
        risk_pct_price = (risk_dist / decision.entry) * 100.0 if decision.entry > 0 else 0.0
        rr_tp1 = abs(decision.tp1 - decision.entry) / risk_dist if risk_dist > 0 else 0.0
        met_count = sum(1 for item in decision.confluence_checklist if item.met)
        counter_4h = (
            is_long
            and h4["trend_bias"] == "BEARISH"
            and m15["rsi_divergence"]["type"] != "BULLISH"
            and m15["liquidity_sweep"]["type"] != "BULLISH_SWEEP"
        ) or (
            not is_long
            and h4["trend_bias"] == "BULLISH"
            and m15["rsi_divergence"]["type"] != "BEARISH"
            and m15["liquidity_sweep"]["type"] != "BEARISH_SWEEP"
        )
        if (
            not levels_valid
            or risk_pct_price < 0.35
            or risk_pct_price > 6.5
            or rr_tp1 < 1.35
            or (len(decision.confluence_checklist) >= 3 and met_count < 3)
            or counter_4h
        ):
            logger.info("Conviction validator downgraded %s -> WAIT (R:R=%.2f, met=%d).", decision.signal, rr_tp1, met_count)
            decision.signal = "WAIT"

    sizing = calculate_position_sizing(decision.entry, decision.stop_loss, dyn_risk_pct)
    decision.risk_usd = sizing["risk_usd"]
    decision.position_size_zec = sizing["position_size_zec"]
    decision.position_value_usdt = sizing["position_value_usdt"]
    return decision


def monitor_open_trades(exchange: ccxt.binance) -> None:
    journal = load_journal()
    open_trades = journal.get("open_trades", [])
    if not open_trades:
        return

    live_price = float(exchange.fetch_ticker(SYMBOL)["last"])
    remaining_open = []
    changed = False

    for trade in open_trades:
        is_long = trade["signal"] == "LONG"
        activated = bool(trade.get("activated", False))
        tp1_hit = bool(trade.get("tp1_hit", False))

        if not activated:
            if (is_long and live_price <= trade["entry"]) or (not is_long and live_price >= trade["entry"]):
                trade["activated"] = True
                trade["status"] = "ACTIVE"
                changed = True
                send_telegram_text(
                    f"⚡ <b>تفعيل الصفقة (ACTIVE)</b> | {SYMBOL} ({trade['signal']})\\n"
                    f"💵 السعر الحالي: <code>{live_price:.4f}</code>"
                )
                post_to_dashboard_webhook({
                    "event": "TRADE_UPDATE",
                    "trade_id": trade["id"],
                    "status": "ACTIVE",
                    "note": f"Entry activated @ {live_price:.4f}",
                })
            remaining_open.append(trade)
            continue

        hit_sl = (is_long and live_price <= trade["effective_stop_loss"]) or (
            not is_long and live_price >= trade["effective_stop_loss"]
        )
        if hit_sl:
            trade["status"] = "BREAKEVEN_WIN" if tp1_hit else "STOPPED_OUT"
            trade["exit_price"] = trade["effective_stop_loss"]
            trade["realized_r"] = 0.5 if tp1_hit else -1.0
            trade["closed_at"] = datetime.now(timezone.utc).isoformat()
            trade["close_note"] = f"Closed {trade['status']} @ {live_price:.4f}"
            journal["closed_trades"].append(trade)
            changed = True
            send_telegram_text(
                f"{'🛡️ <b>إغلاق محمي بربح جزئي (BREAKEVEN_WIN)</b> (+0.5R)' if tp1_hit else '🛑 <b>تم ضرب وقف الخسارة (STOPPED_OUT)</b> (-1.0R)'} | {SYMBOL} @ <code>{live_price:.4f}</code>"
            )
            post_to_dashboard_webhook({
                "event": "TRADE_UPDATE",
                "trade_id": trade["id"],
                "status": trade["status"],
                "exit_price": trade["exit_price"],
                "realized_r": trade["realized_r"],
                "note": trade["close_note"],
            })
            continue

        if (is_long and live_price >= trade["tp3"]) or (not is_long and live_price <= trade["tp3"]):
            trade["status"] = "CLOSED_TP3"
            trade["exit_price"] = trade["tp3"]
            trade["realized_r"] = 4.0
            trade["closed_at"] = datetime.now(timezone.utc).isoformat()
            trade["close_note"] = f"TP3 target closed @ {live_price:.4f}"
            journal["closed_trades"].append(trade)
            changed = True
            send_telegram_text(f"🏆 <b>تحقق الهدف الثالث TP3 (+4.0R)</b> | {SYMBOL} @ <code>{live_price:.4f}</code>")
            post_to_dashboard_webhook({
                "event": "TRADE_UPDATE",
                "trade_id": trade["id"],
                "status": "CLOSED_TP3",
                "exit_price": trade["exit_price"],
                "realized_r": 4.0,
                "note": trade["close_note"],
            })
            continue

        if (is_long and live_price >= trade["tp2"]) or (not is_long and live_price <= trade["tp2"]):
            trade["status"] = "CLOSED_TP2"
            trade["exit_price"] = trade["tp2"]
            trade["realized_r"] = 2.5
            trade["closed_at"] = datetime.now(timezone.utc).isoformat()
            trade["close_note"] = f"TP2 target closed @ {live_price:.4f}"
            journal["closed_trades"].append(trade)
            changed = True
            send_telegram_text(f"🎯 <b>تحقق الهدف الثاني TP2 (+2.5R)</b> | {SYMBOL} @ <code>{live_price:.4f}</code>")
            post_to_dashboard_webhook({
                "event": "TRADE_UPDATE",
                "trade_id": trade["id"],
                "status": "CLOSED_TP2",
                "exit_price": trade["exit_price"],
                "realized_r": 2.5,
                "note": trade["close_note"],
            })
            continue

        if not tp1_hit and ((is_long and live_price >= trade["tp1"]) or (not is_long and live_price <= trade["tp1"])):
            trade["tp1_hit"] = True
            trade["status"] = "TP1_HIT"
            trade["effective_stop_loss"] = trade["entry"]
            changed = True
            send_telegram_text(
                f"✅ <b>تحقق TP1 ({trade['tp1']:.4f})</b> | {SYMBOL}\\n"
                f"🔒 تم نقل وقف الخسارة إلى نقطة الدخول <b>BREAKEVEN</b> (<code>{trade['entry']:.4f}</code>)"
            )
            post_to_dashboard_webhook({
                "event": "TRADE_UPDATE",
                "trade_id": trade["id"],
                "status": "TP1_HIT",
                "effective_stop_loss": trade["entry"],
                "note": f"TP1 hit — SL moved to Breakeven @ {trade['entry']:.4f}",
            })
        elif tp1_hit:
            risk_dist = abs(trade["entry"] - trade["initial_stop_loss"])
            if risk_dist > 0:
                profit_floor = round(
                    trade["entry"] + (0.5 * risk_dist) if is_long else trade["entry"] - (0.5 * risk_dist),
                    4,
                )
                reached_two_r = (
                    live_price >= trade["entry"] + (2.0 * risk_dist)
                    if is_long
                    else live_price <= trade["entry"] - (2.0 * risk_dist)
                )
                should_raise = (
                    trade["effective_stop_loss"] < profit_floor
                    if is_long
                    else trade["effective_stop_loss"] > profit_floor
                )
                if reached_two_r and should_raise:
                    trade["effective_stop_loss"] = profit_floor
                    changed = True
                    send_telegram_text(
                        f"🔐 <b>تأمين ربح متحرك (+0.5R)</b> | {SYMBOL}\\n"
                        f"📈 السعر تجاوز +2.0R — تم رفع وقف الخسارة إلى <code>{profit_floor:.4f}</code>"
                    )
                    post_to_dashboard_webhook({
                        "event": "TRADE_UPDATE",
                        "trade_id": trade["id"],
                        "status": "TP1_HIT",
                        "effective_stop_loss": profit_floor,
                        "note": f"Trailing profit lock raised SL to +0.5R @ {profit_floor:.4f}",
                    })

        remaining_open.append(trade)

    if changed:
        journal["open_trades"] = remaining_open
        journal["closed_trades"] = journal["closed_trades"][-200:]
        save_journal(journal)


def wait_for_next_15m_close_while_monitoring(exchange: ccxt.binance) -> None:
    now = time.time()
    interval = 15 * 60
    next_close = ((int(now) // interval) + 1) * interval + CANDLE_CLOSE_BUFFER_SEC
    while time.time() < next_close:
        try:
            monitor_open_trades(exchange)
        except Exception as exc:
            logger.warning("Open trade check error: %s", exc)
        remaining = next_close - time.time()
        if remaining <= 0:
            break
        time.sleep(min(30.0, remaining))


def run_bot() -> None:
    validate_config()
    exchange = create_exchange()
    gemini_client = create_gemini_client()
    last_alerted_ts: Optional[int] = None
    last_processed_ts: Optional[int] = None

    perf_boot = compute_performance_and_threshold(load_journal())
    send_telegram_text(
        f"🚀 <b>تم تشغيل بوت {SYMBOL} المؤسسي الذكي (AI + BTC Guard)</b>\\n"
        f"📊 نسبة النجاح: <b>{perf_boot['win_rate_pct']}%</b> | الحد المتكيف: <b>{perf_boot['adaptive_min_score']}/100</b>"
    )
    logger.info("Smart ZEC/USDT bot started (threshold=%s).", perf_boot["adaptive_min_score"])

    while True:
        try:
            monitor_open_trades(exchange)

            df_4h = calculate_indicators(fetch_ohlcv_df(exchange, SYMBOL, "4h", CANDLES_LIMIT))
            df_1h = calculate_indicators(fetch_ohlcv_df(exchange, SYMBOL, "1h", CANDLES_LIMIT))
            df_15m = calculate_indicators(fetch_ohlcv_df(exchange, SYMBOL, "15m", CANDLES_LIMIT))

            h4_sum = extract_timeframe_summary(df_4h)
            h1_sum = extract_timeframe_summary(df_1h)
            m15_sum = extract_timeframe_summary(df_15m)
            btc_ctx = fetch_btc_context(exchange, m15_sum)

            candle_ts = m15_sum["candle_timestamp"]
            if candle_ts != last_processed_ts:
                last_processed_ts = candle_ts
                journal = load_journal()
                perf = compute_performance_and_threshold(journal, m15_sum["volatility_regime"])
                adaptive_min = perf["adaptive_min_score"]

                passed, reasons, blocked = check_hard_filters(m15_sum, h1_sum, h4_sum, btc_ctx)
                if passed and not journal["open_trades"]:
                    rec = analyze_with_gemini(
                        gemini_client, m15_sum, h1_sum, h4_sum, btc_ctx, reasons, perf
                    )
                    if rec.signal in ("LONG", "SHORT") and rec.score >= adaptive_min and last_alerted_ts != candle_ts:
                        checklist_txt = "\\n".join(
                            f"{'✅' if c.met else '▫️'} {c.label}: {c.points}/{c.max_points}"
                            for c in rec.confluence_checklist
                        )
                        msg = (
                            f"{'🟢' if rec.signal == 'LONG' else '🔴'} <b>{rec.signal} | {SYMBOL} | Score {rec.score}/100</b> (الحد المتكيف: {adaptive_min})\\n"
                            f"Macro (4H): <code>{rec.macro_trend}</code> | BTC 1H: <code>{btc_ctx['btc_trend_1h']}</code> | {m15_sum['structure_shift']}\\n"
                            f"VWAP: <code>{m15_sum['vwap']:.2f}</code> ({m15_sum['vwap_distance_pct']:+.2f}%) | Regime: <code>{m15_sum['volatility_regime']}</code>\\n"
                            f"Entry: <code>{rec.entry:.4f}</code> | SL: <code>{rec.stop_loss:.4f}</code> | R:R <code>{rec.risk_reward_ratio}</code>\\n"
                            f"Size: <code>{rec.position_size_zec:.4f} ZEC</code> ($<code>{rec.position_value_usdt:.2f}</code> | Risk {perf['effective_risk_pct']}% = $<code>{rec.risk_usd:.2f}</code>)\\n"
                            f"TP1: <code>{rec.tp1:.4f}</code> | TP2: <code>{rec.tp2:.4f}</code> | TP3: <code>{rec.tp3:.4f}</code>\\n"
                            f"{checklist_txt}\\n"
                            f"🧠 {rec.reason}\\n"
                            f"📚 <b>الدرس المستفاد:</b> {rec.lesson_applied}"
                        )
                        send_telegram_text(msg)
                        new_trade = {
                            "id": f"trade-{candle_ts}",
                            "signal": rec.signal,
                            "status": "PENDING",
                            "activated": False,
                            "tp1_hit": False,
                            "entry": rec.entry,
                            "initial_stop_loss": rec.stop_loss,
                            "effective_stop_loss": rec.stop_loss,
                            "tp1": rec.tp1,
                            "tp2": rec.tp2,
                            "tp3": rec.tp3,
                            "score": rec.score,
                            "adaptive_min_score": adaptive_min,
                            "risk_usd": rec.risk_usd,
                            "position_size_zec": rec.position_size_zec,
                            "lesson_applied": rec.lesson_applied,
                            "opened_at": datetime.now(timezone.utc).isoformat(),
                        }
                        journal["open_trades"].append(new_trade)
                        save_journal(journal)

                        post_to_dashboard_webhook({
                            "event": "NEW_SIGNAL",
                            "signal": rec.signal,
                            "entry": rec.entry,
                            "stop_loss": rec.stop_loss,
                            "tp1": rec.tp1,
                            "tp2": rec.tp2,
                            "tp3": rec.tp3,
                            "score": rec.score,
                            "adaptive_min_score": adaptive_min,
                            "macro_trend": rec.macro_trend,
                            "risk_reward_ratio": rec.risk_reward_ratio,
                            "risk_usd": rec.risk_usd,
                            "position_size_zec": rec.position_size_zec,
                            "position_value_usdt": rec.position_value_usdt,
                            "confluence_checklist": [c.model_dump() for c in rec.confluence_checklist],
                            "reason": rec.reason,
                            "lesson_applied": rec.lesson_applied,
                            "candle_timestamp": candle_ts,
                            "rsi_14": m15_sum["rsi_14"],
                            "atr_14": m15_sum["atr_14"],
                            "adx_14": m15_sum["adx_14"],
                            "rvol": m15_sum["rvol"],
                            "h1_trend": h1_sum["trend_bias"],
                            "initial_status": "PENDING",
                            "source": "webhook",
                        })
                        last_alerted_ts = candle_ts
                elif not passed:
                    logger.info("Hard filter blocked: %s", blocked)

            wait_for_next_15m_close_while_monitoring(exchange)
        except Exception as exc:
            logger.exception("Bot loop error: %s", exc)
            time.sleep(30)


if __name__ == "__main__":
    run_bot()
`,
    [origin]
  );

  const displayedCode = activeTab === 'full' ? fullBotScript : helperSnippet;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(displayedCode);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
    }
  };

  const handleDownload = () => {
    const blob = new Blob([fullBotScript], { type: 'text/x-python;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'zec_bot.py';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  return (
    <section className="bg-[#181A20] border border-slate-800/90 rounded-lg overflow-hidden">
      <div className="px-5 py-4 border-b border-slate-800/80 flex flex-wrap items-center justify-between gap-4">
        <div>
          <h2 className="font-[family-name:var(--font-display)] text-base font-semibold text-slate-100">
            Self-Learning SMC Bot & Journal Sync
          </h2>
          <p className="text-xs text-slate-400 mt-0.5">
            Includes BTC Shock Guard, Session VWAP, BOS/CHoCH, Bollinger Squeeze, Dynamic Risk, Trailing +0.5R Lock, and Telegram Auto-Dispatch
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div
            role="group"
            aria-label="Python code view"
            className="flex items-center gap-1 p-1 bg-[#0B0E11] border border-slate-800 rounded-lg"
          >
            <button
              type="button"
              onClick={() => setActiveTab('full')}
              className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'full'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Full zec_bot.py
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('helper')}
              className={`px-3 py-1 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                activeTab === 'helper'
                  ? 'bg-slate-800 text-slate-100'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              Webhook Helpers
            </button>
          </div>

          <button
            type="button"
            onClick={handleDownload}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="w-3.5 h-3.5" />
            <span>Download .py</span>
          </button>

          <button
            type="button"
            onClick={handleCopy}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-md bg-amber-500 text-slate-950 hover:bg-amber-400 transition-colors whitespace-nowrap shrink-0 cursor-pointer"
          >
            {copied ? <Check className="w-3.5 h-3.5" /> : <Copy className="w-3.5 h-3.5" />}
            <span>{copied ? 'Copied' : 'Copy Code'}</span>
          </button>
        </div>
      </div>

      <div className="p-5 space-y-4">
        <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs border-b border-slate-800/80 pb-4">
          <div>
            <div className="text-slate-400">Unified Bot Webhook</div>
            <div className="font-mono text-slate-100 mt-1 break-all">
              POST {origin}/api/webhook/bot
            </div>
          </div>
          <div>
            <div className="text-slate-400">Direct Alert / Status APIs</div>
            <div className="font-mono text-slate-100 mt-1 break-all">
              POST {origin}/api/alerts · /api/trades/status
            </div>
          </div>
          <div>
            <div className="text-slate-400">Journal & Adaptive Stats</div>
            <div className="font-mono text-slate-100 mt-1 break-all">
              GET {origin}/api/trades
            </div>
          </div>
        </div>

        <pre className="p-4 rounded-md bg-[#0B0E11] border border-slate-800 text-xs font-mono text-slate-200 overflow-x-auto max-h-[540px] leading-relaxed">
          <code>{displayedCode}</code>
        </pre>
      </div>
    </section>
  );
};
