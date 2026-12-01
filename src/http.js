/**
 * http.js — small fetch wrapper with retries, backoff and rate-limiting.
 * No dependencies: uses the global fetch available in Node 18+.
 */

const USER_AGENT = 'longtail-diligence-agent/1.0 (Superteam Earn Long Tail hackathon entry)';

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Simple in-process rate limiter: guarantees a minimum gap between calls. */
class RateLimiter {
  constructor(minIntervalMs) {
    this.minIntervalMs = minIntervalMs;
    this.lastAt = 0;
    this.queue = Promise.resolve();
  }

  async acquire() {
    const run = this.queue.then(async () => {
      const now = Date.now();
      const wait = this.minIntervalMs - (now - this.lastAt);
      if (wait > 0) await sleep(wait);
      this.lastAt = Date.now();
    });
    // Keep the chain alive even if a caller fails.
    this.queue = run.catch(() => {});
    return run;
  }
}

/**
 * Fetch JSON with retries.
 * - 429: honour Retry-After when present, otherwise back off.
 * - 5xx / network errors / timeouts: exponential backoff, then throw.
 * - Other 4xx: throw immediately (the request itself is wrong).
 */
async function fetchJson(url, options = {}) {
  const {
    retries = 3,
    backoffMs = 1000,
    timeoutMs = 30000,
    headers = {},
    method = 'GET',
    body = undefined,
  } = options;

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method,
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT, ...headers },
        body,
        signal: controller.signal,
      });
      clearTimeout(timer);

      if (res.status === 429) {
        const retryAfter = Number(res.headers.get('retry-after'));
        const waitMs = Number.isFinite(retryAfter) && retryAfter > 0
          ? retryAfter * 1000
          : backoffMs * Math.pow(2, attempt);
        lastError = new Error(`HTTP 429 rate limited by ${url}`);
        if (attempt < retries) {
          await sleep(waitMs + Math.random() * 500);
          continue;
        }
        throw lastError;
      }

      if (res.status >= 500) {
        lastError = new Error(`HTTP ${res.status} from ${url}`);
        if (attempt < retries) {
          await sleep(backoffMs * Math.pow(2, attempt) + Math.random() * 500);
          continue;
        }
        throw lastError;
      }

      if (!res.ok) {
        // 4xx other than 429: do not retry; surface the status for callers.
        const text = await res.text().catch(() => '');
        const err = new Error(`HTTP ${res.status} from ${url}: ${text.slice(0, 200)}`);
        err.status = res.status;
        throw err;
      }

      return await res.json();
    } catch (err) {
      clearTimeout(timer);
      if (err.status && err.status !== 429) throw err; // deliberate 4xx, no retry
      lastError = err;
      if (attempt < retries) {
        await sleep(backoffMs * Math.pow(2, attempt) + Math.random() * 500);
        continue;
      }
      throw lastError;
    }
  }
  throw lastError;
}

module.exports = { fetchJson, sleep, RateLimiter, USER_AGENT };
