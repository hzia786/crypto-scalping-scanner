/**
 * Crypto Scalping Scanner — Cloudflare Worker v13.2
 * Multi-exchange with automatic fallbacks (Bybit → OKX → Binance).
 * Binance public fapi often returns 403 from Cloudflare egress IPs.
 */

const BINANCE_FAPI = 'https://fapi.binance.com';
const BINANCE_DATA = 'https://data-api.binance.vision';
const BYBIT_API = 'https://api.bybit.com';
const OKX_API = 'https://www.okx.com';

let binanceProxyBase = '';

function binanceBase(env) {
  const raw = (env && env.BINANCE_DATA_API_BASE) || binanceProxyBase || '';
  const base = String(raw).trim().replace(/\/$/, '');
  if (!base || base.includes('your-proxy') || base.includes('example.com')) return '';
  return base;
}

const DEFAULTS = {
  maxCoins: 25,
  minQuoteVolume: 10000000,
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
    binanceProxyBase = binanceBase(env);

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    try {
      if (url.pathname === '/api/health') {
        return json({
          ok: true,
          service: 'crypto-scalping-scanner',
          version: '13.5.1',
          ts: Date.now(),
          notes: 'Bybit/OKX first. Bulk capped at 10 coins to stay under Worker subrequest limit. OI history via KV or Cache.',
        }, cors);
      }

      if (url.pathname === '/api/scan' && (request.method === 'GET' || request.method === 'POST')) {
        const settings = parseSettings(url, env);
        const result = await runScan(settings, env);
        return json(result, cors);
      }

      if (url.pathname === '/api/coin' && request.method === 'GET') {
        const symbol = (url.searchParams.get('symbol') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        if (!symbol) return json({ error: 'symbol required' }, cors, 400);
        const settings = parseSettings(url, env);
        return json(await analyzeOne(symbol, settings, env), cors);
      }

      if (url.pathname === '/api/sources' && request.method === 'GET') {
        return json(await probeSources(env), cors);
      }

      if (env.ASSETS) return env.ASSETS.fetch(request);

      return json({
        error: 'Not found. Use /api/health, /api/scan, /api/coin?symbol=BTCUSDT, /api/sources',
        links: {
          health: '/api/health',
          scan: '/api/scan',
          coin: '/api/coin?symbol=BTCUSDT',
          sources: '/api/sources',
        },
      }, cors, 404);
    } catch (err) {
      return json({ status: 'error', message: err.message || String(err) }, cors, 200);
    }
  },

  /**
   * Cron trigger handler. Required when a schedule is set in the dashboard or wrangler.toml.
   * Without this export, Cloudflare logs: "Handler does not export a scheduled() function".
   */
  async scheduled(event, env, ctx) {
    binanceProxyBase = binanceBase(env);
    const settings = {
      maxCoins: Math.min(40, Math.max(5, Number(env.MAX_COINS) || DEFAULTS.maxCoins)),
      minQuoteVolume: Number(env.MIN_QUOTE_VOLUME) || DEFAULTS.minQuoteVolume,
      minRvol: Number(env.MIN_RVOL) || DEFAULTS.minRvol,
      minVolatilityRatio: Number(env.MIN_VOLATILITY_RATIO) || DEFAULTS.minVolatilityRatio,
      minOiChangePct: Number(env.MIN_OI_CHANGE_PCT) || DEFAULTS.minOiChangePct,
      requireClearDirection: String(env.REQUIRE_CLEAR_DIRECTION || 'false') === 'true',
      minBtcRelative: DEFAULTS.minBtcRelative,
      shortlistSize: DEFAULTS.shortlistSize,
      primaryTf: DEFAULTS.primaryTf,
      preferredExchange: String(env.PREFERRED_EXCHANGE || 'auto').toLowerCase(),
    };
    ctx.waitUntil((async () => {
      try {
        const result = await runScan(settings, env);
        if (env.OI_HISTORY && result && result.shortlist) {
          await env.OI_HISTORY.put('last_scheduled_scan', JSON.stringify({
            ts: Date.now(),
            cron: event.cron || '',
            status: result.status,
            shortlisted: result.shortlisted || 0,
            source: result.dataSource || '',
          }), { expirationTtl: 86400 });
        }
      } catch (e) {
        // Scheduled runs must not throw unhandled — log via KV if present.
        if (env.OI_HISTORY) {
          await env.OI_HISTORY.put('last_scheduled_error', JSON.stringify({
            ts: Date.now(),
            message: e.message || String(e),
          }), { expirationTtl: 86400 });
        }
      }
    })());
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

function parseSettings(url, env) {
  const q = url.searchParams;
  const numv = (k, d) => {
    const v = q.get(k);
    if (v === null || v === '') return d;
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  return {
    maxCoins: Math.min(40, Math.max(5, numv('maxCoins', Number(env.MAX_COINS) || DEFAULTS.maxCoins))),
    minQuoteVolume: numv('minQuoteVolume', Number(env.MIN_QUOTE_VOLUME) || DEFAULTS.minQuoteVolume),
    minRvol: numv('minRvol', Number(env.MIN_RVOL) || DEFAULTS.minRvol),
    minVolatilityRatio: numv('minVolatilityRatio', Number(env.MIN_VOLATILITY_RATIO) || DEFAULTS.minVolatilityRatio),
    minOiChangePct: numv('minOiChangePct', Number(env.MIN_OI_CHANGE_PCT) || DEFAULTS.minOiChangePct),
    requireClearDirection: (q.get('requireClearDirection') ?? env.REQUIRE_CLEAR_DIRECTION ?? 'false') === 'true',
    minBtcRelative: numv('minBtcRelative', DEFAULTS.minBtcRelative),
    shortlistSize: Math.min(10, Math.max(3, numv('shortlistSize', DEFAULTS.shortlistSize))),
    primaryTf: q.get('tf') || DEFAULTS.primaryTf,
    preferredExchange: (q.get('exchange') || env.PREFERRED_EXCHANGE || 'auto').toLowerCase(),
  };
}

async function fetchJson(url, options = {}) {
  const res = await fetch(url, {
    ...options,
    headers: {
      Accept: 'application/json',
      'User-Agent': 'Mozilla/5.0 (compatible; CryptoScalpingScanner/13.2; +https://orbitzo.com)',
      'Accept-Language': 'en-US,en;q=0.9',
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error('HTTP ' + res.status + ' for ' + url + (body ? ' — ' + body.slice(0, 100) : ''));
  }
  return res.json();
}

async function probeSources(env) {
  const results = {};
  const tests = [
    ['bybit', BYBIT_API + '/v5/market/time'],
    ['okx', OKX_API + '/api/v5/public/time'],
    ['binance_fapi', BINANCE_FAPI + '/fapi/v1/ping'],
    ['binance_spot', 'https://api.binance.com/api/v3/ping'],
    ['binance_data_api', BINANCE_DATA + '/api/v3/ping'],
  ];
  const proxy = binanceBase(env);
  if (proxy) tests.push(['binance_via_orbitzo', proxy + '/fapi/v1/ping']);
  for (const [name, u] of tests) {
    const t0 = Date.now();
    try {
      await fetchJson(u);
      results[name] = { ok: true, ms: Date.now() - t0 };
    } catch (e) {
      results[name] = { ok: false, ms: Date.now() - t0, error: e.message };
    }
  }
  results.hasBinanceProxy = !!binanceBase(env);
  results.binanceProxy = binanceBase(env) || null;
  results.binanceNote = 'Direct Binance from Cloudflare is 403. Proxy is https://orbitzo.com/wp-json/css/v1/binance (WordPress fetches from the host IP). Default scans stay on Bybit/OKX.';
  return { status: 'ok', results, ts: Date.now() };
}

async function fetchBybitLinearTickers() {
  const data = await fetchJson(BYBIT_API + '/v5/market/tickers?category=linear');
  const list = data && data.result && data.result.list;
  if (!Array.isArray(list)) throw new Error('Bybit tickers: unexpected response');
  return list
    .filter((t) => typeof t.symbol === 'string' && t.symbol.endsWith('USDT'))
    .map((t) => ({
      symbol: t.symbol,
      price: num(t.lastPrice),
      change24h: num(t.price24hPcnt) * (Math.abs(num(t.price24hPcnt)) <= 1 ? 100 : 1),
      quoteVolume: num(t.turnover24h),
      high: num(t.highPrice24h),
      low: num(t.lowPrice24h),
      open: 0,
      fundingRate: num(t.fundingRate),
    }));
}

async function fetchOkxSwapTickers() {
  const data = await fetchJson(OKX_API + '/api/v5/market/tickers?instType=SWAP');
  const list = data && data.data;
  if (!Array.isArray(list)) throw new Error('OKX tickers: unexpected response');
  return list
    .filter((t) => typeof t.instId === 'string' && t.instId.endsWith('-USDT-SWAP'))
    .map((t) => {
      const symbol = t.instId.replace('-USDT-SWAP', 'USDT').replace(/-/g, '');
      return {
        symbol: symbol,
        price: num(t.last),
        change24h: 0,
        quoteVolume: num(t.volCcy24h) || num(t.vol24h),
        high: num(t.high24h),
        low: num(t.low24h),
        open: num(t.open24h),
      };
    });
}

async function fetchBinanceFuturesTickers(env) {
  const proxy = env && env.BINANCE_DATA_API_BASE ? String(env.BINANCE_DATA_API_BASE).trim().replace(/\/$/, '') : '';
  if (!proxy || proxy.includes('your-proxy') || proxy.includes('example.com')) {
    throw new Error('Binance direct is blocked from Cloudflare. Set a real BINANCE_DATA_API_BASE proxy, or use Bybit/OKX (default).');
  }
  const tickers = await fetchJson(proxy + '/fapi/v1/ticker/24hr');
  if (!Array.isArray(tickers)) throw new Error('Binance proxy tickers not an array');
  return tickers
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
}

async function loadUsdtTickers(env, preferred) {
  const errors = [];
  const pref = preferred || 'auto';
  // Binance is skipped unless the caller asks for it AND a proxy base is set.
  // Direct fapi.binance.com from Cloudflare returns 403.
  const order =
    pref === 'binance' ? ['binance'] :
    pref === 'okx' ? ['okx', 'bybit'] :
    pref === 'bybit' ? ['bybit', 'okx'] :
    (binanceBase(env) ? ['bybit', 'okx', 'binance'] : ['bybit', 'okx']);

  for (const src of order) {
    try {
      if (src === 'bybit') return { source: 'bybit', tickers: await fetchBybitLinearTickers() };
      if (src === 'okx') return { source: 'okx', tickers: await fetchOkxSwapTickers() };
      if (src === 'binance') return { source: 'binance', tickers: await fetchBinanceFuturesTickers(env) };
    } catch (e) {
      errors.push(src + ': ' + e.message);
    }
  }
  const err = new Error('All market data sources failed: ' + errors.join(' | '));
  err.details = errors;
  throw err;
}

async function fetchBybitKlines(symbol, interval, limit) {
  const map = { '1m': '1', '5m': '5', '15m': '15', '1h': '60', '4h': '240', '1d': 'D' };
  const iv = map[interval] || '60';
  const u = BYBIT_API + '/v5/market/kline?category=linear&symbol=' + encodeURIComponent(symbol) + '&interval=' + iv + '&limit=' + limit;
  const data = await fetchJson(u);
  const list = data && data.result && data.result.list;
  if (!Array.isArray(list) || !list.length) throw new Error('Bybit klines empty for ' + symbol);
  return list.slice().reverse().map((k) => ({
    openTime: num(k[0]), open: num(k[1]), high: num(k[2]), low: num(k[3]), close: num(k[4]), volume: num(k[5]), closeTime: num(k[0]),
  }));
}

async function fetchOkxKlines(symbol, interval, limit) {
  const base = symbol.replace(/USDT$/, '');
  const instId = base + '-USDT-SWAP';
  const map = { '1m': '1m', '5m': '5m', '15m': '15m', '1h': '1H', '4h': '4H', '1d': '1D' };
  const bar = map[interval] || '1H';
  const u = OKX_API + '/api/v5/market/candles?instId=' + encodeURIComponent(instId) + '&bar=' + bar + '&limit=' + limit;
  const data = await fetchJson(u);
  const list = data && data.data;
  if (!Array.isArray(list) || !list.length) throw new Error('OKX klines empty for ' + symbol);
  return list.slice().reverse().map((k) => ({
    openTime: num(k[0]), open: num(k[1]), high: num(k[2]), low: num(k[3]), close: num(k[4]), volume: num(k[5]), closeTime: num(k[0]),
  }));
}

async function fetchBinanceKlines(symbol, interval, limit, env) {
  const base = binanceBase(env) || BINANCE_FAPI;
  const u = base + '/fapi/v1/klines?symbol=' + encodeURIComponent(symbol) + '&interval=' + interval + '&limit=' + limit;
  const raw = await fetchJson(u);
  return raw.map((k) => ({
    openTime: k[0], open: num(k[1]), high: num(k[2]), low: num(k[3]), close: num(k[4]), volume: num(k[5]), closeTime: k[6],
  }));
}

async function fetchKlines(symbol, interval, limit, sourceHint, allowFallback = false) {
  const order = allowFallback
    ? (sourceHint === 'binance' ? ['binance', 'bybit', 'okx'] :
       sourceHint === 'okx' ? ['okx', 'bybit', 'binance'] :
       ['bybit', 'okx', 'binance'])
    : [sourceHint || 'bybit'];
  const errors = [];
  for (const src of order) {
    try {
      if (src === 'bybit') return await fetchBybitKlines(symbol, interval, limit);
      if (src === 'okx') return await fetchOkxKlines(symbol, interval, limit);
      if (src === 'binance') return await fetchBinanceKlines(symbol, interval, limit);
    } catch (e) {
      errors.push(src + ': ' + e.message);
      if (!allowFallback) break;
    }
  }
  throw new Error('Klines failed: ' + errors.join(' | '));
}

async function fetchOpenInterest(symbol, sourceHint) {
  if (sourceHint === 'bybit' || !sourceHint) {
    const data = await fetchJson(BYBIT_API + '/v5/market/open-interest?category=linear&symbol=' + encodeURIComponent(symbol) + '&intervalTime=5min&limit=1');
    const row = data && data.result && data.result.list && data.result.list[0];
    if (row) return num(row.openInterest);
    return 0;
  }
  if (sourceHint === 'binance') {
    const base = binanceBase(null) || BINANCE_FAPI;
    const oi = await fetchJson(base + '/fapi/v1/openInterest?symbol=' + encodeURIComponent(symbol));
    return num(oi.openInterest);
  }
  return 0;
}

async function fetchFundingRate(symbol) {
  try {
    const data = await fetchJson(BYBIT_API + '/v5/market/tickers?category=linear&symbol=' + encodeURIComponent(symbol));
    const row = data && data.result && data.result.list && data.result.list[0];
    if (row && row.fundingRate != null) return num(row.fundingRate);
  } catch (_) {}
  try {
    const fr = await fetchJson(BINANCE_FAPI + '/fapi/v1/premiumIndex?symbol=' + encodeURIComponent(symbol));
    return num(fr.lastFundingRate);
  } catch (_) {
    return null;
  }
}

async function runScan(settings, env) {
  const started = Date.now();
  const errors = [];

  let loaded;
  try {
    loaded = await loadUsdtTickers(env, settings.preferredExchange);
  } catch (e) {
    return {
      status: 'error',
      message: e.message,
      errors: e.details || [e.message],
      durationMs: Date.now() - started,
      hint: 'Default is Bybit then OKX. Binance is not called (Cloudflare IPs are blocked). Proxy only if you set exchange=binance and a real BINANCE_DATA_API_BASE.',
    };
  }

  const dataSource = loaded.source;
  let usdt = loaded.tickers
    .filter((t) => t.quoteVolume >= settings.minQuoteVolume)
    .sort((a, b) => b.quoteVolume - a.quoteVolume);

  const discovered = usdt.length;
  // Free plan: 50 subrequests. Keep bulk under ~40 (1 ticker + 1 BTC + N klines + N OI).
  const analyzeCap = Math.min(usdt.length, Math.min(settings.maxCoins, 10));
  usdt = usdt.slice(0, analyzeCap);

  let btcCandles = [];
  try {
    btcCandles = await fetchKlines('BTCUSDT', settings.primaryTf, 50, dataSource, false);
  } catch (e) {
    errors.push('BTC candles: ' + e.message);
  }
  const btcChange = changeOverPeriods(btcCandles, 1);

  const analyzed = [];
  for (let i = 0; i < usdt.length; i += 3) {
    const batch = usdt.slice(i, i + 3);
    const part = await Promise.all(batch.map(async (t) => {
      try {
        return await analyzeTicker(t, settings, env, btcCandles, btcChange, dataSource);
      } catch (e) {
        errors.push(t.symbol + ': ' + e.message);
        return null;
      }
    }));
    analyzed.push(...part.filter(Boolean));
  }

  const scored = analyzed.map((m) => Object.assign({}, m, scoreMetrics(m, settings)));
  const qualified = scored.filter((c) => c.qualified).sort((a, b) => b.score - a.score);
  const watchlistMode = qualified.length === 0;
  const pool = watchlistMode ? scored.sort((a, b) => b.score - a.score) : qualified;
  const shortlist = pool.slice(0, settings.shortlistSize);

  return {
    status: 'success',
    exchange: dataSource,
    marketType: 'futures',
    watchlistMode: watchlistMode,
    totalDiscovered: discovered,
    liquidityPassed: usdt.length,
    momentumAnalyzed: analyzed.length,
    qualified: qualified.length,
    shortlisted: shortlist.length,
    shortlist: shortlist,
    durationMs: Date.now() - started,
    durationSeconds: Math.round((Date.now() - started) / 100) / 10,
    message: watchlistMode
      ? ('No coins fully met all filters (source: ' + dataSource + '). Showing top ' + shortlist.length + ' by score.')
      : ('Done via ' + dataSource + ': ' + shortlist.length + ' shortlisted of ' + analyzed.length + ' analyzed.'),
    errors: errors.slice(0, 12),
    settings: settings,
    timestamp: new Date().toISOString(),
  };
}

async function analyzeOne(symbol, settings, env) {
  let source = 'bybit';
  let t;
  try {
    const loaded = await loadUsdtTickers(env, settings.preferredExchange);
    source = loaded.source;
    t = loaded.tickers.find((x) => x.symbol === symbol);
  } catch (e) {
    return { error: e.message, symbol: symbol };
  }
  if (!t) t = { symbol: symbol, price: 0, change24h: 0, quoteVolume: 0, high: 0, low: 0, open: 0 };
  const btcCandles = await fetchKlines('BTCUSDT', settings.primaryTf, 50, source);
  const btcChange = changeOverPeriods(btcCandles, 1);
  const m = await analyzeTicker(t, settings, env, btcCandles, btcChange, source);
  return { symbol: symbol, metrics: Object.assign({}, m, scoreMetrics(m, settings)), exchange: source, settings: settings };
}

async function analyzeTicker(t, settings, env, btcCandles, btcChange, dataSource) {
  const candles = await fetchKlines(t.symbol, settings.primaryTf, 50, dataSource, false);
  const rvol = calcRvol(candles, 20);
  const vol = calcVolatility(candles, 14);
  const direction = detectDirection(candles);
  const priceChange = changeOverPeriods(candles, 1);
  const btcRs = relativePerformance(priceChange, btcChange);

  let oiCurrent = 0, oiChange = 0, oiHistoryAvailable = false;
  const fundingRate = t.fundingRate != null ? t.fundingRate : null;
  try {
    oiCurrent = await fetchOpenInterest(t.symbol, dataSource);
    if (oiCurrent > 0) {
      const prev = await loadPrevOi(env, t.symbol);
      await saveOi(env, t.symbol, oiCurrent);
      if (prev && prev > 0) {
        oiChange = ((oiCurrent - prev) / prev) * 100;
        oiHistoryAvailable = true;
      }
    }
  } catch (_) {}

  return {
    symbol: t.symbol,
    exchange: dataSource,
    market_type: 'futures',
    price: t.price || (candles.length ? candles[candles.length - 1].close : 0),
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

function calcRvol(candles, period) {
  if (!candles || candles.length < 2) return { rvol: 0 };
  const vols = candles.map((c) => c.volume);
  const current = vols[vols.length - 1] || 0;
  const hist = vols.slice(Math.max(0, vols.length - 1 - period), vols.length - 1);
  const avg = hist.length ? hist.reduce((a, b) => a + b, 0) / hist.length : 0;
  return { rvol: round(avg > 0 ? current / avg : 0, 4) };
}

function calcVolatility(candles, period) {
  if (!candles || candles.length < 2) return { range_pct: 0, volatility_ratio: 0 };
  const ranges = candles.map((c) => {
    const mid = (c.high + c.low) / 2 || c.close || 1;
    return ((c.high - c.low) / mid) * 100;
  });
  const current = ranges[ranges.length - 1] || 0;
  const hist = ranges.slice(Math.max(0, ranges.length - 1 - period), ranges.length - 1);
  const avg = hist.length ? hist.reduce((a, b) => a + b, 0) / hist.length : 0;
  return { range_pct: round(current, 4), volatility_ratio: round(avg > 0 ? current / avg : 0, 4) };
}

function detectDirection(candles) {
  if (!candles || candles.length < 5) return { direction: 'neutral', strength: 0 };
  const closes = candles.map((c) => c.close);
  const last = closes[closes.length - 1];
  const prev = closes[closes.length - 2];
  const ef = ema(closes, 9).pop();
  const es = ema(closes, 21).pop();
  if (ef > es && last > prev) return { direction: 'bullish', strength: round(Math.min(1, 0.5 + (ef - es) / es), 3) };
  if (ef < es && last < prev) return { direction: 'bearish', strength: round(Math.min(1, 0.5 + (es - ef) / es), 3) };
  return { direction: 'neutral', strength: 0.3 };
}

function ema(values, period) {
  if (!values.length) return [];
  const k = 2 / (period + 1);
  const out = [values[0]];
  for (let i = 1; i < values.length; i++) out.push(values[i] * k + out[i - 1] * (1 - k));
  return out;
}

function changeOverPeriods(candles, periods) {
  if (!candles || candles.length <= periods) return 0;
  const a = candles[candles.length - 1 - periods].close;
  const b = candles[candles.length - 1].close;
  return a ? ((b - a) / a) * 100 : 0;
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

  if (!liquidityOk) { qualified = false; reasons.push('Failed liquidity filter'); }
  if (rvol < settings.minRvol) { qualified = false; reasons.push('RVOL ' + rvol.toFixed(2) + 'x < required ' + settings.minRvol + 'x'); }
  if (volRatio < settings.minVolatilityRatio) { qualified = false; reasons.push('Volatility ' + volRatio.toFixed(2) + 'x < required ' + settings.minVolatilityRatio + 'x'); }
  if (oiHistory && oiChange < settings.minOiChangePct) { qualified = false; reasons.push('OI change ' + oiChange.toFixed(2) + '% < required ' + settings.minOiChangePct + '%'); }
  else if (!oiHistory) reasons.push('OI history not yet available (builds after first scans)');
  if (settings.requireClearDirection && direction === 'neutral') { qualified = false; reasons.push('No clear price direction'); }
  if (direction === 'bullish' && btcRs < settings.minBtcRelative) { qualified = false; reasons.push('BTC RS does not outperform'); }
  if (direction === 'bearish' && btcRs > -settings.minBtcRelative) { qualified = false; reasons.push('BTC RS does not underperform for bearish'); }

  const scale = (v, min, max) => (max <= min ? (v >= min ? 1 : 0) : Math.max(0, Math.min(1, (v - min) / (max - min))));
  const sLiq = liquidityOk ? 20 : 0;
  const sRvol = scale(rvol, Math.max(0.5, settings.minRvol * 0.5), Math.max(settings.minRvol * 3, 3)) * 20;
  const sVol = scale(volRatio, Math.max(0.5, settings.minVolatilityRatio * 0.5), Math.max(settings.minVolatilityRatio * 3, 3)) * 15;
  const sOi = oiHistory ? scale(oiChange, Math.max(0.5, settings.minOiChangePct * 0.5), Math.max(settings.minOiChangePct * 4, 8)) * 20 : 7;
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
    score: score,
    classification: classification,
    qualified: qualified,
    qualification_reasons: reasons,
    score_breakdown: { liquidity: round(sLiq, 2), rvol: round(sRvol, 2), volatility: round(sVol, 2), oi: round(sOi, 2), direction: round(sDir, 2), btc_rs: round(sBtc, 2) },
  };
}

async function loadPrevOi(env, symbol) {
  if (env.OI_HISTORY) {
    try {
      const v = await env.OI_HISTORY.get('oi:' + symbol);
      if (v) {
        const parsed = JSON.parse(v);
        if (parsed.ts && Date.now() - parsed.ts < 120000) return parsed.prev ?? null;
        return parsed.value ?? null;
      }
    } catch (_) {}
  }
  try {
    const cache = caches.default;
    const req = new Request('https://oi.cache.local/' + encodeURIComponent(symbol));
    const hit = await cache.match(req);
    if (!hit) return null;
    const parsed = await hit.json();
    if (parsed.ts && Date.now() - parsed.ts < 120000) return parsed.prev ?? null;
    return parsed.value ?? null;
  } catch (_) {
    return null;
  }
}

async function saveOi(env, symbol, value) {
  let prev = null;
  const existing = await loadPrevOi(env, symbol);
  if (existing) prev = existing;
  const payload = JSON.stringify({ value: value, prev: prev, ts: Date.now() });
  if (env.OI_HISTORY) {
    try {
      await env.OI_HISTORY.put('oi:' + symbol, payload, { expirationTtl: 172800 });
    } catch (_) {}
  }
  try {
    const cache = caches.default;
    const req = new Request('https://oi.cache.local/' + encodeURIComponent(symbol));
    await cache.put(req, new Response(payload, {
      headers: { 'Cache-Control': 'max-age=172800' },
    }));
  } catch (_) {}
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function round(v, d) {
  const p = Math.pow(10, d == null ? 2 : d);
  return Math.round(v * p) / p;
}
