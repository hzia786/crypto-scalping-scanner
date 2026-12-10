/**
 * Crypto Scalping Scanner — Cloudflare Worker
 * Edge scan engine: Binance USDT-M futures (primary), no PHP timeouts.
 */

const BINANCE_FAPI = 'https://fapi.binance.com';

const DEFAULTS = {
  maxCoins: 25,
  minQuoteVolume: 10_000_000,
  minRvol: 1.5,
  minVolatilityRatio: 1.2,
  minOiChangePct: 2,
  requireClearDirection: false,
  minBtcRelative: 0,
  shortlistSize: 5,
  primaryTf: '1h',
  klineLimit: 50,
};

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const cors = corsHeaders(request);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      if (url.pathname === '/api/health') {
        return json({ ok: true, service: 'crypto-scalping-scanner', ts: Date.now() }, cors);
      }

      if (url.pathname === '/api/scan' && (request.method === 'GET' || request.method === 'POST')) {
        const settings = parseSettings(url, request, env);
        const result = await runScan(settings, env);
        return json(result, cors);
      }

      if (url.pathname === '/api/coin' && request.method === 'GET') {
        const symbol = (url.searchParams.get('symbol') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!symbol) return json({ error: 'symbol required' }, cors, 400);
        const settings = parseSettings(url, request, env);
        const result = await analyzeOne(symbol, settings, env);
        return json(result, cors);
      }

      // Static SPA fallback if assets bound
      if (env.ASSETS) {
        return env.ASSETS.fetch(request);
      }

      return json({ error: 'Not found. Use /api/scan or host frontend on Cloudflare Pages.' }, cors, 404);
    } catch (err) {
      return json(
        {
          status: 'error',
          message: err.message || String(err),
        },
        cors,
        200
      );
    }
  },
};

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '*';
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
    'Access-Control-Max-Age': '86400',
    'Content-Type': 'application/json; charset=utf-8',
  };
}

function json(data, cors, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: cors });
}

function parseSettings(url, request, env) {
  const q = url.searchParams;
  const num = (k, d) => {
    const v = q.get(k);
    if (v === null || v === '') return d;
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  return {
    maxCoins: Math.min(40, Math.max(5, num('maxCoins', Number(env.MAX_COINS) || DEFAULTS.maxCoins))),
    minQuoteVolume: num('minQuoteVolume', Number(env.MIN_QUOTE_VOLUME) || DEFAULTS.minQuoteVolume),
    minRvol: num('minRvol', Number(env.MIN_RVOL) || DEFAULTS.minRvol),
    minVolatilityRatio: num('minVolatilityRatio', Number(env.MIN_VOLATILITY_RATIO) || DEFAULTS.minVolatilityRatio),
    minOiChangePct: num('minOiChangePct', Number(env.MIN_OI_CHANGE_PCT) || DEFAULTS.minOiChangePct),
    requireClearDirection: (q.get('requireClearDirection') ?? env.REQUIRE_CLEAR_DIRECTION ?? 'false') === 'true',
    minBtcRelative: num('minBtcRelative', DEFAULTS.minBtcRelative),
    shortlistSize: Math.min(10, Math.max(3, num('shortlistSize', DEFAULTS.shortlistSize))),
    primaryTf: q.get('tf') || DEFAULTS.primaryTf,
  };
}

async function runScan(settings, env) {
  const started = Date.now();
  const errors = [];

  // 1) USDT perpetual tickers — Binance first, Bybit fallback (Binance often 403s cloud IPs)
  let usdt = [];
  let dataSource = 'binance';
  try {
    const tickers = await fetchJson(`${BINANCE_FAPI}/fapi/v1/ticker/24hr`);
    if (!Array.isArray(tickers)) throw new Error('Binance tickers not an array');
    usdt = tickers
      .filter((t) => typeof t.symbol === 'string' && t.symbol.endsWith('USDT'))
      .map((t) => ({
        symbol: t.symbol,
        price: num(t.lastPrice),
        change24h: num(t.priceChangePercent),
        quoteVolume: num(t.quoteVolume),
        high: num(t.highPrice),
        low: num(t.lowPrice),
        open: num(t.openPrice),
      }));
  } catch (e) {
    errors.push('Binance tickers: ' + e.message);
    dataSource = 'bybit';
    try {
      usdt = await fetchBybitLinearTickers();
    } catch (e2) {
      errors.push('Bybit tickers: ' + e2.message);
      return {
        status: 'error',
        message:
          'Market data blocked (Binance HTTP 403 is common from Cloudflare IPs). Bybit fallback also failed: ' +
          e2.message,
        errors,
        durationMs: Date.now() - started,
      };
    }
  }

  usdt = usdt
    .filter((t) => t.quoteVolume >= settings.minQuoteVolume)
    .sort((a, b) => b.quoteVolume - a.quoteVolume);

  const discovered = usdt.length;
  usdt = usdt.slice(0, settings.maxCoins);

  // 2) BTC candles for relative strength
  let btcCandles = [];
  try {
    btcCandles = await fetchKlines('BTCUSDT', settings.primaryTf, settings.klineLimit || 50);
  } catch (e) {
    errors.push('BTC candles: ' + e.message);
  }
  const btcChange = changeOverPeriods(btcCandles, 1);

  // 3) Analyze coins in parallel batches (edge-friendly)
  const batchSize = 5;
  const analyzed = [];
  for (let i = 0; i < usdt.length; i += batchSize) {
    const batch = usdt.slice(i, i + batchSize);
    const part = await Promise.all(
      batch.map(async (t) => {
        try {
          return await analyzeTicker(t, settings, env, btcCandles, btcChange);
        } catch (e) {
          errors.push(`${t.symbol}: ${e.message}`);
          return null;
        }
      })
    );
    analyzed.push(...part.filter(Boolean));
  }

  // 4) Score + rank
  const scored = analyzed.map((m) => {
    const s = scoreMetrics(m, settings);
    return { ...m, ...s };
  });

  const qualified = scored.filter((c) => c.qualified).sort((a, b) => b.score - a.score);
  const watchlistMode = qualified.length === 0;
  const pool = watchlistMode ? scored.sort((a, b) => b.score - a.score) : qualified;
  const shortlist = pool.slice(0, settings.shortlistSize);

  return {
    status: 'success',
    exchange: dataSource,
    marketType: 'futures',
    watchlistMode,
    totalDiscovered: discovered,
    liquidityPassed: usdt.length,
    momentumAnalyzed: analyzed.length,
    qualified: qualified.length,
    shortlisted: shortlist.length,
    shortlist,
    durationMs: Date.now() - started,
    durationSeconds: Math.round((Date.now() - started) / 100) / 10,
    message: watchlistMode
      ? `No coins fully met all filters. Showing top ${shortlist.length} by score as watchlist.`
      : `Done: ${shortlist.length} shortlisted of ${analyzed.length} analyzed.`,
    errors: errors.slice(0, 8),
    settings,
    timestamp: new Date().toISOString(),
  };
}

async function analyzeOne(symbol, settings, env) {
  const tickers = await fetchJson(`${BINANCE_FAPI}/fapi/v1/ticker/24hr?symbol=${symbol}`);
  const t = {
    symbol,
    price: num(tickers.lastPrice),
    change24h: num(tickers.priceChangePercent),
    quoteVolume: num(tickers.quoteVolume),
    high: num(tickers.highPrice),
    low: num(tickers.lowPrice),
    open: num(tickers.openPrice),
  };
  const btcCandles = await fetchKlines('BTCUSDT', settings.primaryTf, 50);
  const btcChange = changeOverPeriods(btcCandles, 1);
  const m = await analyzeTicker(t, settings, env, btcCandles, btcChange);
  const s = scoreMetrics(m, settings);
  return { symbol, metrics: { ...m, ...s }, settings };
}

async function analyzeTicker(t, settings, env, btcCandles, btcChange) {
  const candles = await fetchKlines(t.symbol, settings.primaryTf, 50);
  const rvol = calcRvol(candles, 20);
  const vol = calcVolatility(candles, 14);
  const direction = detectDirection(candles);
  const priceChange = changeOverPeriods(candles, 1);
  const btcRs = relativePerformance(priceChange, btcChange);

  let oiCurrent = 0;
  let oiChange = 0;
  let oiHistoryAvailable = false;
  let fundingRate = null;

  try {
    const oi = await fetchJson(`${BINANCE_FAPI}/fapi/v1/openInterest?symbol=${t.symbol}`);
    oiCurrent = num(oi.openInterest);
    const prev = await loadPrevOi(env, t.symbol);
    await saveOi(env, t.symbol, oiCurrent);
    if (prev && prev > 0) {
      oiChange = ((oiCurrent - prev) / prev) * 100;
      oiHistoryAvailable = true;
    }
  } catch (_) {
    /* OI optional */
  }

  try {
    const fr = await fetchJson(`${BINANCE_FAPI}/fapi/v1/premiumIndex?symbol=${t.symbol}`);
    fundingRate = num(fr.lastFundingRate);
  } catch (_) {
    /* optional */
  }

  return {
    symbol: t.symbol,
    exchange: 'binance',
    market_type: 'futures',
    price: t.price,
    change_24h: t.change24h,
    quote_volume: t.quoteVolume,
    rvol: rvol.rvol,
    volatility_ratio: vol.volatility_ratio,
    range_pct: vol.range_pct,
    oi_change: round(oiChange, 4),
    oi_current: oiCurrent,
    oi_history_available: oiHistoryAvailable,
    price_change: round(priceChange, 4),
    btc_relative_strength: round(btcRs, 4),
    direction: direction.direction,
    direction_strength: direction.strength,
    funding_rate: fundingRate,
    liquidity_ok: t.quoteVolume >= settings.minQuoteVolume,
    timeframe: settings.primaryTf,
    timestamp: new Date().toISOString(),
  };
}

/* ---------- Indicators (full V1 rules) ---------- */

function calcRvol(candles, period = 20) {
  if (!candles || candles.length < 2) {
    return { rvol: 0, current_volume: 0, average_volume: 0, pct_increase: 0 };
  }
  const vols = candles.map((c) => c.volume);
  const current = vols[vols.length - 1] || 0;
  const hist = vols.slice(Math.max(0, vols.length - 1 - period), vols.length - 1);
  const avg = hist.length ? hist.reduce((a, b) => a + b, 0) / hist.length : 0;
  const rvol = avg > 0 ? current / avg : 0;
  return {
    rvol: round(rvol, 4),
    current_volume: current,
    average_volume: avg,
    pct_increase: avg > 0 ? round(((current - avg) / avg) * 100, 2) : 0,
  };
}

function calcVolatility(candles, period = 14) {
  if (!candles || candles.length < 2) {
    return { range_pct: 0, avg_range_pct: 0, volatility_ratio: 0 };
  }
  const ranges = candles.map((c) => {
    const mid = (c.high + c.low) / 2 || c.close || 1;
    return ((c.high - c.low) / mid) * 100;
  });
  const current = ranges[ranges.length - 1] || 0;
  const hist = ranges.slice(Math.max(0, ranges.length - 1 - period), ranges.length - 1);
  const avg = hist.length ? hist.reduce((a, b) => a + b, 0) / hist.length : 0;
  const ratio = avg > 0 ? current / avg : 0;
  return {
    range_pct: round(current, 4),
    avg_range_pct: round(avg, 4),
    volatility_ratio: round(ratio, 4),
  };
}

function detectDirection(candles) {
  if (!candles || candles.length < 5) {
    return { direction: 'neutral', strength: 0 };
  }
  const closes = candles.map((c) => c.close);
  const last = closes[closes.length - 1];
  const prev = closes[closes.length - 2];
  const emaFast = ema(closes, 9);
  const emaSlow = ema(closes, 21);
  const ef = emaFast[emaFast.length - 1];
  const es = emaSlow[emaSlow.length - 1];
  let direction = 'neutral';
  let strength = 0.3;
  if (ef > es && last > prev) {
    direction = 'bullish';
    strength = Math.min(1, 0.5 + (ef - es) / es);
  } else if (ef < es && last < prev) {
    direction = 'bearish';
    strength = Math.min(1, 0.5 + (es - ef) / es);
  }
  return { direction, strength: round(strength, 3) };
}

function ema(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) {
    out.push(values[i] * k + out[i - 1] * (1 - k));
  }
  return out;
}

function changeOverPeriods(candles, periods = 1) {
  if (!candles || candles.length <= periods) return 0;
  const a = candles[candles.length - 1 - periods].close;
  const b = candles[candles.length - 1].close;
  if (!a) return 0;
  return ((b - a) / a) * 100;
}

function relativePerformance(coinChange, btcChange) {
  return coinChange - btcChange;
}

function scoreMetrics(m, settings) {
  const reasons = [];
  let qualified = true;

  const rvol = m.rvol || 0;
  const volRatio = m.volatility_ratio || 0;
  const oiChange = Math.abs(m.oi_change || 0);
  const btcRs = m.btc_relative_strength || 0;
  const direction = m.direction || 'neutral';
  const liquidityOk = !!m.liquidity_ok;
  const oiHistory = !!m.oi_history_available;

  if (!liquidityOk) {
    qualified = false;
    reasons.push('Failed liquidity filter');
  }
  if (rvol < settings.minRvol) {
    qualified = false;
    reasons.push(`RVOL ${rvol.toFixed(2)}x < required ${settings.minRvol}x`);
  }
  if (volRatio < settings.minVolatilityRatio) {
    qualified = false;
    reasons.push(`Volatility ${volRatio.toFixed(2)}x < required ${settings.minVolatilityRatio}x`);
  }
  if (oiHistory && oiChange < settings.minOiChangePct) {
    qualified = false;
    reasons.push(`OI change ${oiChange.toFixed(2)}% < required ${settings.minOiChangePct}%`);
  } else if (!oiHistory) {
    reasons.push('OI history not yet available (builds after first scans)');
  }
  if (settings.requireClearDirection && direction === 'neutral') {
    qualified = false;
    reasons.push('No clear price direction');
  }
  if (direction === 'bullish' && btcRs < settings.minBtcRelative) {
    qualified = false;
    reasons.push(`BTC RS ${btcRs.toFixed(2)} does not outperform`);
  }
  if (direction === 'bearish' && btcRs > -settings.minBtcRelative) {
    qualified = false;
    reasons.push(`BTC RS ${btcRs.toFixed(2)} does not underperform for bearish`);
  }

  const scale = (v, min, max) => {
    if (max <= min) return v >= min ? 1 : 0;
    return Math.max(0, Math.min(1, (v - min) / (max - min)));
  };

  const sLiq = liquidityOk ? 20 : 0;
  const sRvol = scale(rvol, Math.max(0.5, settings.minRvol * 0.5), Math.max(settings.minRvol * 3, 3)) * 20;
  const sVol = scale(volRatio, Math.max(0.5, settings.minVolatilityRatio * 0.5), Math.max(settings.minVolatilityRatio * 3, 3)) * 15;
  const sOi = oiHistory
    ? scale(oiChange, Math.max(0.5, settings.minOiChangePct * 0.5), Math.max(settings.minOiChangePct * 4, 8)) * 20
    : 20 * 0.35;
  const sDir = direction !== 'neutral' ? (m.direction_strength || 0.5) * 10 : 0;
  const sBtc = scale(Math.abs(btcRs), 0.2, 5) * 15;
  const score = Math.min(100, Math.max(0, round(sLiq + sRvol + sVol + sOi + sDir + sBtc, 2)));

  let classification = 'not_qualified';
  if (qualified) {
    if (score >= 85) classification = 'strong_momentum';
    else if (score >= 70) classification = 'good_momentum';
    else if (score >= 55) classification = 'developing_momentum';
  }

  return {
    score,
    classification,
    qualified,
    qualification_reasons: reasons,
    score_breakdown: {
      liquidity: round(sLiq, 2),
      rvol: round(sRvol, 2),
      volatility: round(sVol, 2),
      oi: round(sOi, 2),
      direction: round(sDir, 2),
      btc_rs: round(sBtc, 2),
    },
  };
}

/* ---------- Binance helpers ---------- */

async function fetchJson(url, retries = 2) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      const res = await fetch(url, {
        headers: {
          Accept: 'application/json',
          'User-Agent': 'Mozilla/5.0 (compatible; CryptoScalpingScanner/13.1; +https://orbitzo.com)',
          'Accept-Language': 'en-US,en;q=0.9',
        },
        cf: { cacheTtl: 0, cacheEverything: false },
      });
      if (!res.ok) {
        lastErr = new Error(`HTTP ${res.status} for ${url}`);
        if (res.status === 403 || res.status === 418 || res.status === 429) {
          // IP / rate blocks — do not retry same host forever
          throw lastErr;
        }
        continue;
      }
      return await res.json();
    } catch (e) {
      lastErr = e;
    }
  }
  throw lastErr || new Error('fetch failed');
}

async function fetchKlines(symbol, interval, limit) {
  try {
    const url = `${BINANCE_FAPI}/fapi/v1/klines?symbol=${symbol}&interval=${interval}&limit=${limit}`;
    const raw = await fetchJson(url);
    return raw.map((k) => ({
      openTime: k[0],
      open: num(k[1]),
      high: num(k[2]),
      low: num(k[3]),
      close: num(k[4]),
      volume: num(k[5]),
      closeTime: k[6],
    }));
  } catch (e) {
    return fetchBybitKlines(symbol, interval, limit);
  }
}

async function loadPrevOi(env, symbol) {
  if (!env.OI_HISTORY) return null;
  try {
    const v = await env.OI_HISTORY.get(`oi:${symbol}`);
    if (!v) return null;
    const parsed = JSON.parse(v);
    // Prefer snapshot older than ~2 minutes
    if (parsed.ts && Date.now() - parsed.ts < 120_000) {
      return parsed.prev ?? null;
    }
    return parsed.value ?? null;
  } catch {
    return null;
  }
}

async function saveOi(env, symbol, value) {
  if (!env.OI_HISTORY) return;
  try {
    let prev = null;
    const existing = await env.OI_HISTORY.get(`oi:${symbol}`);
    if (existing) {
      const p = JSON.parse(existing);
      prev = p.value;
    }
    await env.OI_HISTORY.put(
      `oi:${symbol}`,
      JSON.stringify({ value, prev, ts: Date.now() }),
      { expirationTtl: 60 * 60 * 48 }
    );
  } catch {
    /* ignore KV errors */
  }
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round(v, d = 2) {
  const p = 10 ** d;
  return Math.round(v * p) / p;
}
