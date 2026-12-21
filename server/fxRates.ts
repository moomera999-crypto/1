import type { Request, Response } from 'express';

export interface FxRateResponse {
  base: 'USD';
  quote: 'EGP';
  rate: number;
  source: string;
  updatedAt: string;
  stale: boolean;
}

const CACHE_TTL_MS = 15 * 60 * 1000;
const FETCH_TIMEOUT_MS = 5000;

let cachedRate: FxRateResponse | null = null;
let cachedAtMs = 0;
let inFlightPromise: Promise<FxRateResponse> | null = null;

async function fetchJsonBounded(url: string): Promise<unknown> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { Accept: 'application/json' },
    });
    if (!res.ok) {
      throw new Error(`FX HTTP ${res.status}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLiveUsdToEgp(): Promise<FxRateResponse> {
  const providers: { name: string; url: string; extract: (d: unknown) => number | null }[] = [
    {
      name: 'Open Exchange Rates',
      url: 'https://open.er-api.com/v6/latest/USD',
      extract: (d) => {
        const obj = d as { rates?: { EGP?: unknown } } | null;
        const val = Number(obj?.rates?.EGP);
        return Number.isFinite(val) && val > 10 && val < 500 ? val : null;
      },
    },
    {
      name: 'ExchangeRate-API',
      url: 'https://api.exchangerate-api.com/v4/latest/USD',
      extract: (d) => {
        const obj = d as { rates?: { EGP?: unknown } } | null;
        const val = Number(obj?.rates?.EGP);
        return Number.isFinite(val) && val > 10 && val < 500 ? val : null;
      },
    },
  ];

  let lastErr: unknown = null;
  for (const provider of providers) {
    try {
      const json = await fetchJsonBounded(provider.url);
      const rate = provider.extract(json);
      if (rate !== null) {
        return {
          base: 'USD',
          quote: 'EGP',
          rate: Number(rate.toFixed(4)),
          source: provider.name,
          updatedAt: new Date().toISOString(),
          stale: false,
        };
      }
    } catch (err) {
      lastErr = err;
    }
  }

  throw lastErr instanceof Error ? lastErr : new Error('Unable to fetch live USD/EGP exchange rate');
}

export async function getUsdToEgpRate(forceRefresh = false): Promise<FxRateResponse> {
  const now = Date.now();
  if (!forceRefresh && cachedRate && now - cachedAtMs < CACHE_TTL_MS) {
    return cachedRate;
  }

  if (inFlightPromise) {
    return inFlightPromise;
  }

  inFlightPromise = fetchLiveUsdToEgp()
    .then((fresh) => {
      cachedRate = fresh;
      cachedAtMs = Date.now();
      return fresh;
    })
    .catch((err) => {
      if (cachedRate) {
        return { ...cachedRate, stale: true };
      }
      throw err;
    })
    .finally(() => {
      inFlightPromise = null;
    });

  return inFlightPromise;
}

export async function handleUsdEgpRate(req: Request, res: Response): Promise<void> {
  const force = req.query.refresh === '1' || req.query.refresh === 'true';
  try {
    const data = await getUsdToEgpRate(force);
    res.setHeader('Cache-Control', 'no-store');
    res.json(data);
  } catch (err) {
    res.status(503).json({
      error: err instanceof Error ? err.message : 'Live USD/EGP rate is temporarily unavailable',
    });
  }
}
