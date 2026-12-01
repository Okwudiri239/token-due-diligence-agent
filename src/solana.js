/**
 * solana.js — read-only Solana JSON-RPC client.
 * Uses the public mainnet-beta endpoint. No wallet, no signing, no
 * transactions, no private keys — only read calls:
 *   getTokenSupply          total supply + decimals of a token mint
 *   getTokenLargestAccounts largest holders of a token mint
 *   getAccountInfo          mint account (mint authority / freeze authority)
 *
 * The public endpoint rate-limits aggressively, and per-method: a
 * 429 comes back as a JSON-RPC error object on an HTTP 200, so it is
 * retried here (not in the HTTP layer) with exponential backoff.
 * Calls are also spaced out by a rate limiter so bursts do not trip it.
 */

const { fetchJson, RateLimiter, sleep } = require('./http');
const cache = require('./cache');

const RPC_URL = 'https://api.mainnet-beta.solana.com';
// Fallback public RPC (no key) used ONLY for getTokenLargestAccounts when
// the primary endpoint rate-limits that method (it does so aggressively).
// Read-only, same as the primary. Documented in the README.
const FALLBACK_RPC_URL = 'https://solana-mainnet.g.alchemy.com/v2/demo';
const TTL_MS = 10 * 60 * 1000; // 10 min

// Space RPC calls out; the public endpoint 429s bursts, per method.
const rpcLimiter = new RateLimiter(2000);

let nextId = 1;

/** True when an error is a rate limit (HTTP 429 or JSON-RPC 429). */
function isRateLimit(err, data) {
  if (data && data.error && data.error.code === 429) return true;
  if (err && (err.status === 429 || /429/.test(err.message || ''))) return true;
  return false;
}

async function rpc(method, params, useCache = true, url = RPC_URL) {
  const key = `sol:${method}:${JSON.stringify(params)}`;
  if (useCache) {
    const hit = cache.get(key);
    if (hit) return hit;
  }

  let lastError = null;
  for (let attempt = 0; attempt <= 4; attempt++) {
    await rpcLimiter.acquire();
    const body = JSON.stringify({ jsonrpc: '2.0', id: nextId++, method, params });
    let data;
    try {
      data = await fetchJson(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body,
        timeoutMs: 60000,
        retries: 1,
      });
    } catch (err) {
      if (isRateLimit(err) && attempt < 4) {
        lastError = err;
        await sleep(2000 * Math.pow(2, attempt) + Math.random() * 500);
        continue;
      }
      throw err;
    }
    if (data.error) {
      // JSON-RPC 429: "Too many requests for a specific RPC call".
      if (data.error.code === 429 && attempt < 4) {
        lastError = new Error(`Solana RPC ${method} rate-limited (429); retrying…`);
        await sleep(2000 * Math.pow(2, attempt) + Math.random() * 500);
        continue;
      }
      throw new Error(`Solana RPC ${method} error: ${data.error.message || JSON.stringify(data.error)}`);
    }
    const result = data.result;
    if (useCache) cache.set(key, result, TTL_MS);
    return result;
  }
  throw lastError;
}

/** { amount, decimals, uiAmount, uiAmountString } */
async function getTokenSupply(mint, useCache = true) {
  const result = await rpc('getTokenSupply', [mint], useCache);
  return result && result.value ? result.value : null;
}

/** Array of { address, amount, decimals, uiAmount } (up to 20).
 *  Falls back to a second public RPC when the primary rate-limits this
 *  method (the primary does so aggressively for getTokenLargestAccounts). */
async function getTokenLargestAccounts(mint, useCache = true) {
  try {
    const result = await rpc('getTokenLargestAccounts', [mint], useCache, RPC_URL);
    return (result && result.value) || [];
  } catch (err) {
    if (!isRateLimit(err)) throw err;
    // Primary is rate-limiting this method: try the fallback public RPC.
    const result = await rpc('getTokenLargestAccounts', [mint], useCache, FALLBACK_RPC_URL);
    return (result && result.value) || [];
  }
}

/**
 * Parsed mint account info:
 * { decimals, freezeAuthority, isInitialized, mintAuthority, supply }
 * mintAuthority === null means the mint authority was revoked.
 * freezeAuthority === null means no freeze authority exists.
 */
async function getMintInfo(mint, useCache = true) {
  const result = await rpc('getAccountInfo', [mint, { encoding: 'jsonParsed' }], useCache);
  if (!result || !result.value) return null;
  const parsed = result.value.data && result.value.data.parsed;
  if (!parsed || parsed.type !== 'mint') return null;
  return parsed.info || null;
}

module.exports = { getTokenSupply, getTokenLargestAccounts, getMintInfo, RPC_URL };
