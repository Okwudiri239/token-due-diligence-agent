/**
 * cache.js — tiny file-backed cache so repeated runs (and retries) do not
 * hammer the free public APIs. Entries expire by TTL. Corrupt or missing
 * entries are treated as a miss, never as an error.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const CACHE_DIR = path.join(__dirname, '..', '.cache');
const memory = new Map();

function keyToFile(key) {
  const hash = crypto.createHash('sha256').update(key).digest('hex').slice(0, 24);
  return path.join(CACHE_DIR, `${hash}.json`);
}

function get(key) {
  const now = Date.now();
  const mem = memory.get(key);
  if (mem && now - mem.fetchedAt < mem.ttlMs) return mem.data;
  if (mem) memory.delete(key);

  try {
    const file = keyToFile(key);
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!raw || typeof raw.fetchedAt !== 'number' || now - raw.fetchedAt >= raw.ttlMs) {
      return null;
    }
    memory.set(key, raw);
    return raw.data;
  } catch {
    return null;
  }
}

function set(key, data, ttlMs) {
  const entry = { fetchedAt: Date.now(), ttlMs, data };
  memory.set(key, entry);
  try {
    fs.mkdirSync(CACHE_DIR, { recursive: true });
    fs.writeFileSync(keyToFile(key), JSON.stringify(entry));
  } catch {
    // Cache is best-effort; a failed write must not break the run.
  }
}

module.exports = { get, set };
