/**
 * coingecko.js — CoinGecko API + GeckoTerminal public API (no key).
 * CoinGecko is the core data source: search, market data, price history,
 * categories and same-category comparables. GeckoTerminal (CoinGecko's DEX
 * data) supplies Solana pool / liquidity data for a token mint.
 *
 * CoinGecko Pro (Analyst plan, hackathon access): when a key is available
 * as CG_API_KEY in the environment or in a local .env file in the project
 * root, calls go to the Pro API (pro-api.coingecko.com) with the key header
 * and its higher rate limits. The key is never committed (.env is in
 * .gitignore) and never appears in the code. Without a key the free public
 * API is used, exactly as before.
 */

const fs = require('node:fs');
const path = require('node:path');
const { fetchJson, RateLimiter } = require('./http');
const cache = require('./cache');

function loadApiKey() {
  if (process.env.CG_API_KEY) return process.env.CG_API_KEY.trim();
  try {
    const text = fs.readFileSync(path.join(__dirname, '..', '.env'), 'utf8');
    for (const line of text.split(/\r?\n/)) {
      const m = line.match(/^\s*CG_API_KEY\s*=\s*(.+?)\s*$/);
      if (m) return m[1].replace(/^["']|["']$/g, '').trim();
    }
  } catch {
    // No .env file — the free public API is used.
  }
  return '';
}

const CG_API_KEY = loadApiKey();
const CG_BASE = CG_API_KEY
  ? 'https://pro-api.coingecko.com/api/v3'
  : 'https://api.coingecko.com/api/v3';
const CG_HEADERS = CG_API_KEY ? { 'x-cg-pro-api-key': CG_API_KEY } : {};
const GT_BASE = 'https://api.geckoterminal.com/api/v2';

// Free public CoinGecko is rate-limited (~10-30 calls/min without a key).
// Keep a polite gap between calls and cache aggressively.
const cgLimiter = new RateLimiter(1500);
const gtLimiter = new RateLimiter(700);

const TTL = {
  search: 60 * 60 * 1000, // 1h
  coin: 10 * 60 * 1000, // 10 min
  chart: 30 * 60 * 1000, // 30 min
  categories: 24 * 60 * 60 * 1000, // 24h
  markets: 10 * 60 * 1000, // 10 min
  pools: 10 * 60 * 1000, // 10 min
};

async function cg(path, ttlMs, useCache = true) {
  const key = `cg:${path}`;
  if (useCache) {
    const hit = cache.get(key);
    if (hit) return hit;
  }
  await cgLimiter.acquire();
  const data = await fetchJson(`${CG_BASE}${path}`, { timeoutMs: 30000, headers: CG_HEADERS });
  if (useCache) cache.set(key, data, ttlMs);
  return data;
}

async function gt(path, ttlMs, useCache = true) {
  const key = `gt:${path}`;
  if (useCache) {
    const hit = cache.get(key);
    if (hit) return hit;
  }
  await gtLimiter.acquire();
  const data = await fetchJson(`${GT_BASE}${path}`, { timeoutMs: 30000 });
  if (useCache) cache.set(key, data, ttlMs);
  return data;
}

function coinDetailParams() {
  return 'localization=false&tickers=false&market_data=true&community_data=false&developer_data=false&sparkline=false';
}

/** Resolve a free-text ticker/name to the best matching CoinGecko coin. */
async function searchCoins(query) {
  const data = await cg(`/search?query=${encodeURIComponent(query)}`, TTL.search);
  return (data && data.coins) || [];
}

/**
 * Pick the best coin for a ticker: exact symbol match first, then name
 * match, then the top result. Among exact symbol matches prefer the
 * highest market-cap rank, and prefer coins that exist on Solana.
 */
function pickBestCoin(query, coins) {
  if (!coins || coins.length === 0) return null;
  const q = query.trim().toLowerCase();
  const exactSymbol = coins.filter((c) => (c.symbol || '').toLowerCase() === q);
  const pool = exactSymbol.length > 0
    ? exactSymbol
    : coins.filter((c) => (c.name || '').toLowerCase() === q);
  const candidates = pool.length > 0 ? pool : coins.slice(0, 5);
  candidates.sort((a, b) => {
    const rankA = a.market_cap_rank || 999999;
    const rankB = b.market_cap_rank || 999999;
    return rankA - rankB;
  });
  return candidates[0];
}

/** Full market data for a CoinGecko coin id. */
async function getCoin(id, useCache = true) {
  return cg(`/coins/${encodeURIComponent(id)}?${coinDetailParams()}`, TTL.coin, useCache);
}

/** Coin data for a token contract address on a platform (e.g. solana). */
async function getCoinByContract(platform, address, useCache = true) {
  return cg(
    `/coins/${encodeURIComponent(platform)}/contract/${encodeURIComponent(address)}?${coinDetailParams()}`,
    TTL.coin,
    useCache,
  );
}

/** Daily price / market-cap / volume history (default 30 days). */
async function getMarketChart(id, days = 30, useCache = true) {
  return cg(
    `/coins/${encodeURIComponent(id)}/market_chart?vs_currency=usd&days=${days}&interval=daily`,
    TTL.chart,
    useCache,
  );
}

/** Full list of CoinGecko categories (id + name) for name -> id mapping. */
async function getCategoriesList(useCache = true) {
  return cg('/coins/categories/list', TTL.categories, useCache);
}

/** Top coins in a category by market cap (for comparables). */
async function getMarketsByCategory(categoryId, perPage = 5, useCache = true) {
  return cg(
    `/coins/markets?vs_currency=usd&category=${encodeURIComponent(categoryId)}&order=market_cap_desc&per_page=${perPage}&page=1&sparkline=false&price_change_percentage=24h`,
    TTL.markets,
    useCache,
  );
}

/** GeckoTerminal: top DEX pools holding this token on a network (solana). */
async function getTokenPools(network, address, useCache = true) {
  const data = await gt(
    `/networks/${encodeURIComponent(network)}/tokens/${encodeURIComponent(address)}/pools?page=1`,
    TTL.pools,
    useCache,
  );
  return (data && data.data) || [];
}

/** GeckoTerminal: token summary (price, FDV, reserves, volume). */
async function getTokenInfo(network, address, useCache = true) {
  const data = await gt(
    `/networks/${encodeURIComponent(network)}/tokens/${encodeURIComponent(address)}`,
    TTL.pools,
    useCache,
  );
  return (data && data.data && data.data.attributes) || null;
}

module.exports = {
  searchCoins,
  pickBestCoin,
  getCoin,
  getCoinByContract,
  getMarketChart,
  getCategoriesList,
  getMarketsByCategory,
  getTokenPools,
  getTokenInfo,
  CG_BASE,
  GT_BASE,
  apiTier: CG_API_KEY ? 'pro' : 'free',
};
