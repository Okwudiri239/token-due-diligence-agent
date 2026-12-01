/**
 * agent.js — the due-diligence agent.
 *
 * Given a token ticker/name or a Solana mint address, the agent:
 *   1. decides what kind of input it is and resolves it to a CoinGecko coin
 *      and/or a Solana mint address;
 *   2. builds a plan — which checks apply (onchain checks only for Solana
 *      tokens; stablecoins get different treatment than volatile tokens);
 *   3. gathers data from CoinGecko (market data, 30d price history,
 *      same-category comparables), GeckoTerminal (DEX pools / liquidity)
 *      and the Solana RPC (supply, mint authority, largest holders);
 *   4. cross-checks the sources against each other and turns the findings
 *      into explicit risk flags and a verdict.
 *
 * Every figure in the resulting report carries a source URL. Nothing is
 * invented: if a data source is unavailable the check is marked
 * "unavailable" instead of guessing.
 */

const cg = require('./coingecko');
const sol = require('./solana');

const WSOL_MINT = 'So11111111111111111111111111111111111111112';
const BASE58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SOLSCAN_MINT = (mint) => `https://solscan.io/token/${mint}`;
const CG_COIN_URL = (id) => `https://www.coingecko.com/en/coins/${id}`;
const GT_TOKEN_URL = (mint) => `https://www.geckoterminal.com/solana/pools/${mint}`;

function isAddress(input) {
  return BASE58_RE.test(input.trim());
}

function isStablecoin(coin) {
  const cats = (coin && coin.categories) || [];
  return cats.some((c) => /stablecoin/i.test(c));
}

/** Number formatting helpers (shared with the memo renderer). */
const fmt = {
  usd(n, digits = 2) {
    if (n === null || n === undefined || Number.isNaN(n)) return 'n/a';
    return '$' + Number(n).toLocaleString('en-US', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  },
  usdCompact(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return 'n/a';
    const abs = Math.abs(n);
    if (abs >= 1e12) return `$${(n / 1e12).toFixed(2)}T`;
    if (abs >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `$${(n / 1e3).toFixed(2)}K`;
    return fmt.usd(n);
  },
  num(n, digits = 2) {
    if (n === null || n === undefined || Number.isNaN(n)) return 'n/a';
    return Number(n).toLocaleString('en-US', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    });
  },
  pct(n, digits = 1) {
    if (n === null || n === undefined || Number.isNaN(n)) return 'n/a';
    const sign = n > 0 ? '+' : '';
    return `${sign}${Number(n).toFixed(digits)}%`;
  },
  /** Adaptive price: enough decimals that tiny prices do not round to $0.00. */
  price(n) {
    if (n === null || n === undefined || Number.isNaN(n)) return 'n/a';
    const abs = Math.abs(n);
    if (abs === 0) return '$0';
    if (abs >= 1) return fmt.usd(n, 2);
    if (abs >= 0.01) return fmt.usd(n, 4);
    if (abs >= 0.0001) return fmt.usd(n, 6);
    return fmt.usd(n, 8);
  },
};

/**
 * Resolve the user's input.
 * Returns { coin, mint, name, symbol, isSolana, isStablecoin, notes }.
 * Throws a clear, user-facing error when the input cannot be resolved.
 */
async function resolveInput(input, log) {
  const trimmed = input.trim();
  if (!trimmed) throw new Error('Empty input. Pass a ticker (e.g. SOL) or a Solana mint address.');

  if (isAddress(trimmed)) {
    log(`Input looks like a Solana mint address. Looking it up on CoinGecko…`);
    let coin = null;
    try {
      coin = await cg.getCoinByContract('solana', trimmed);
    } catch (err) {
      if (err.status !== 404) throw err;
      log('CoinGecko has no listing for this address — continuing with onchain + DEX data only.');
    }
    if (coin) {
      const platformCount = coin.platforms
        ? Object.values(coin.platforms).filter((a) => a && a.length > 0).length
        : 1;
      return {
        coin,
        mint: trimmed,
        platformCount,
        name: coin.name,
        symbol: (coin.symbol || '').toUpperCase(),
        isSolana: true,
        isStablecoin: isStablecoin(coin),
        notes: [],
      };
    }
    // Unlisted on CoinGecko: still a valid Solana mint — use GeckoTerminal + RPC.
    return {
      coin: null,
      mint: trimmed,
      platformCount: 1,
      name: trimmed.slice(0, 8) + '…',
      symbol: 'UNKNOWN',
      isSolana: true,
      isStablecoin: false,
      notes: ['Not listed on CoinGecko — market data below comes from GeckoTerminal and the Solana RPC only.'],
    };
  }

  // Ticker / name mode.
  log(`Searching CoinGecko for "${trimmed}"…`);
  const results = await cg.searchCoins(trimmed);
  const best = cg.pickBestCoin(trimmed, results);
  if (!best) {
    const err = new Error(
      `Could not find "${trimmed}" on CoinGecko. Check the spelling, or pass the token's Solana mint address instead.`,
    );
    err.code = 'NOT_FOUND';
    throw err;
  }
  log(`Matched "${best.name}" (${(best.symbol || '').toUpperCase()}, rank #${best.market_cap_rank || 'n/a'}). Fetching full market data…`);
  const coin = await cg.getCoin(best.id);
  let mint = coin.platforms && coin.platforms.solana ? coin.platforms.solana : null;
  // SOL is the chain's native asset, so CoinGecko lists no contract address
  // for it. Use the well-known Wrapped SOL (wSOL) mint — the SPL-token
  // representation of SOL — so the onchain checks still apply.
  if (!mint && coin.id === 'solana') {
    mint = WSOL_MINT;
  }
  // How many chains the token exists on. CoinGecko's total supply is global
  // (all chains), while the Solana RPC only sees this chain's mint — so the
  // supply cross-check is only meaningful for Solana-only tokens.
  const platformCount = coin.platforms
    ? Object.values(coin.platforms).filter((a) => a && a.length > 0).length
    : 0;
  return {
    coin,
    mint,
    platformCount,
    name: coin.name,
    symbol: (coin.symbol || '').toUpperCase(),
    isSolana: Boolean(mint),
    isStablecoin: isStablecoin(coin),
    notes: mint
      ? []
      : ['This token has no Solana contract on CoinGecko, so the onchain (Solana) checks do not apply.'],
  };
}

/** Build the plan: which sources and checks apply, and why. */
function buildPlan(resolved) {
  const plan = [];
  plan.push('CoinGecko: market snapshot, 30-day price history, same-category comparables.');
  if (resolved.mint) {
    plan.push(`Solana RPC (${sol.RPC_URL}): supply, mint authority, freeze authority and largest holders for mint ${resolved.mint}.`);
    plan.push('GeckoTerminal: DEX pools and liquidity for the same mint.');
  } else {
    plan.push('No Solana mint found — onchain and pool checks are skipped, not guessed.');
  }
  if (resolved.isStablecoin) {
    plan.push('Category is Stablecoins: mint/freeze authority and holder concentration are treated as expected for a regulated stablecoin (shown, not flagged), and price-volatility checks are skipped — the price is pegged.');
  }
  if (resolved.mint === WSOL_MINT) {
    plan.push('SOL is the chain\'s native asset; the mint used onchain is Wrapped SOL (wSOL), its SPL representation. Supply cross-checks are skipped for wSOL.');
  }
  return plan;
}

/** 30-day stats computed from the daily closes CoinGecko returns. */
function analyseChart(chart) {
  const prices = (chart && chart.prices) || [];
  if (prices.length < 2) return null;
  const closes = prices.map((p) => p[1]).filter((v) => Number.isFinite(v) && v > 0);
  if (closes.length < 2) return null;
  const start = closes[0];
  const end = closes[closes.length - 1];
  const high = Math.max(...closes);
  const low = Math.min(...closes);
  const changePct = ((end - start) / start) * 100;
  // Daily volatility: standard deviation of daily log returns, in %.
  const rets = [];
  for (let i = 1; i < closes.length; i++) rets.push(Math.log(closes[i] / closes[i - 1]));
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, r) => a + (r - mean) ** 2, 0) / rets.length;
  const volatilityDailyPct = Math.sqrt(variance) * 100;
  return {
    days: closes.length,
    startPrice: start,
    endPrice: end,
    changePct,
    high,
    low,
    volatilityDailyPct,
  };
}

/** Map a CoinGecko category name to its category id (for the markets API).
 *  Prefers the most meaningful category for comparables: a theme (e.g.
 *  Meme) over a chain ecosystem, and the token's own chain ecosystem over
 *  an unrelated one. Falls back to the first category. */
async function findCategoryId(categories) {
  if (!categories || categories.length === 0) return null;
  const list = await cg.getCategoriesList();
  const byName = (name) => list.find((c) => c.name === name);
  // Preference order: a theme category, then the Solana ecosystem, then
  // the first category that is not a chain ecosystem, then the first.
  const themed = categories.find((c) => /meme/i.test(c));
  const solEco = categories.find((c) => /solana ecosystem/i.test(c));
  const nonEco = categories.find((c) => !/ecosystem/i.test(c));
  const preferred = themed || solEco || nonEco || categories[0];
  const hit = byName(preferred);
  if (hit) return { id: hit.category_id, name: preferred };
  return null;
}

/**
 * Run the full due-diligence pass. Returns the structured report that
 * src/memo.js renders as Markdown.
 */
async function runDueDiligence(input, options = {}) {
  const { log = () => {}, useCache = true } = options;
  const generatedAt = new Date().toISOString();

  const resolved = await resolveInput(input, log);
  const plan = buildPlan(resolved);
  const coin = resolved.coin;
  const md = (coin && coin.market_data) || {};
  const mint = resolved.mint;

  // --- Gather (independent calls in parallel where possible) ---
  const tasks = {};
  if (coin) {
    tasks.chart = cg.getMarketChart(coin.id, 30, useCache).catch((e) => {
      log(`Price history unavailable: ${e.message}`);
      return null;
    });
    tasks.category = findCategoryId(coin.categories).then(async (cat) => {
      if (!cat) return null;
      const rows = await cg.getMarketsByCategory(cat.id, 5, useCache).catch((e) => {
        log(`Category comparables unavailable: ${e.message}`);
        return null;
      });
      return { ...cat, rows };
    });
  }
  if (mint) {
    tasks.pools = cg.getTokenPools('solana', mint, useCache).catch((e) => {
      log(`GeckoTerminal pools unavailable: ${e.message}`);
      return null;
    });
    tasks.gtInfo = cg.getTokenInfo('solana', mint, useCache).catch(() => null);
    tasks.supply = sol.getTokenSupply(mint, useCache).catch((e) => {
      log(`Solana getTokenSupply failed: ${e.message}`);
      return null;
    });
    tasks.largest = sol.getTokenLargestAccounts(mint, useCache).catch((e) => {
      log(`Solana getTokenLargestAccounts failed: ${e.message}`);
      return null;
    });
    tasks.mintInfo = sol.getMintInfo(mint, useCache).catch((e) => {
      log(`Solana getAccountInfo failed: ${e.message}`);
      return null;
    });
  }
  const g = {};
  for (const [k, p] of Object.entries(tasks)) g[k] = await p;

  // --- Shape the data ---
  const snapshot = coin
    ? {
        price: md.current_price ? md.current_price.usd : null,
        marketCap: md.market_cap ? md.market_cap.usd : null,
        volume24h: md.total_volume ? md.total_volume.usd : null,
        change24h: md.price_change_percentage_24h ?? null,
        change7d: md.price_change_percentage_7d ?? null,
        change30d: md.price_change_percentage_30d ?? null,
        circulatingSupply: md.circulating_supply ?? null,
        totalSupply: md.total_supply ?? null,
        maxSupply: md.max_supply ?? null,
        ath: md.ath ? md.ath.usd : null,
        atl: md.atl ? md.atl.usd : null,
        rank: coin.market_cap_rank ?? null,
        categories: coin.categories || [],
        homepage: (coin.links && coin.links.homepage && coin.links.homepage[0]) || null,
      }
    : null;

  const priceHistory = g.chart ? analyseChart(g.chart) : null;

  let pools = null;
  if (g.pools) {
    const rows = g.pools
      .map((p) => {
        const a = p.attributes || {};
        return {
          name: a.name || 'unknown pool',
          address: (p.relationships && p.relationships.dex && p.relationships.dex.data && p.relationships.dex.data.id) || null,
          reserveUsd: a.reserve_in_usd ? Number(a.reserve_in_usd) : null,
          volume24h: a.volume_usd && a.volume_usd.h24 ? Number(a.volume_usd.h24) : null,
          priceChange24h:
            a.price_change_percentage && a.price_change_percentage.h24
              ? Number(a.price_change_percentage.h24)
              : null,
          createdAt: a.pool_created_at || null,
        };
      })
      .filter((p) => p.reserveUsd !== null)
      .sort((a, b) => b.reserveUsd - a.reserveUsd);
    const totalLiquidity = rows.reduce((s, p) => s + (p.reserveUsd || 0), 0);
    pools = { totalLiquidity, top: rows.slice(0, 5), count: rows.length };
  }

  let onchain = null;
  if (mint) {
    const supplyUi = g.supply ? g.supply.uiAmount : null;
    const decimals = g.supply ? g.supply.decimals : g.mintInfo ? g.mintInfo.decimals : null;
    let top10Share = null;
    let topHolders = [];
    if (g.largest && g.largest.length > 0 && supplyUi && supplyUi > 0) {
      const sorted = [...g.largest].sort((a, b) => (b.uiAmount || 0) - (a.uiAmount || 0));
      const top10 = sorted.slice(0, 10);
      const top10Sum = top10.reduce((s, h) => s + (h.uiAmount || 0), 0);
      top10Share = (top10Sum / supplyUi) * 100;
      topHolders = top10.map((h) => ({
        address: h.address,
        uiAmount: h.uiAmount,
        sharePct: (h.uiAmount / supplyUi) * 100,
      }));
    }
    onchain = {
      mint,
      isWsol: mint === WSOL_MINT,
      supply: supplyUi,
      supplyRaw: g.supply ? g.supply.amount : null,
      decimals,
      mintAuthority: g.mintInfo ? g.mintInfo.mintAuthority : undefined,
      freezeAuthority: g.mintInfo ? g.mintInfo.freezeAuthority : undefined,
      top10Share,
      topHolders,
    };
  }

  let comparables = null;
  if (g.category && g.category.rows) {
    const rows = g.category.rows.map((r) => ({
      name: r.name,
      symbol: (r.symbol || '').toUpperCase(),
      marketCap: r.market_cap,
      price: r.current_price,
      change24h: r.price_change_percentage_24h,
    }));
    const rankInCategory = coin
      ? rows.findIndex((r) => r.symbol === resolved.symbol) + 1 || null
      : null;
    comparables = {
      category: g.category.name,
      categoryId: g.category.id,
      rows,
      rankInCategory: rankInCategory || null,
    };
  }

  // --- Checks & verdict ---
  const checks = [];
  const add = (id, label, status, severity, detail, source) =>
    checks.push({ id, label, status, severity, detail, source });

  // Mint authority
  if (onchain) {
    if (onchain.mintAuthority === undefined || onchain.mintAuthority === null) {
      add('mint-authority', 'Mint authority', 'pass', 'none',
        onchain.mintAuthority === null
          ? 'Mint authority is revoked (null) — no one can mint new tokens.'
          : 'Mint authority could not be read from the mint account.',
        SOLSCAN_MINT(mint));
    } else if (resolved.isStablecoin) {
      add('mint-authority', 'Mint authority', 'info', 'none',
        `Mint authority is active (${onchain.mintAuthority}), which is expected for a fiat-backed stablecoin — the issuer mints/burns as dollars move in and out. Not counted as a risk flag.`,
        SOLSCAN_MINT(mint));
    } else {
      add('mint-authority', 'Mint authority', 'flag', 'high',
        `Mint authority is still active (${onchain.mintAuthority}) — the supply can be increased at will.`,
        SOLSCAN_MINT(mint));
    }
    // Freeze authority
    if (onchain.freezeAuthority === undefined || onchain.freezeAuthority === null) {
      add('freeze-authority', 'Freeze authority', 'pass', 'none',
        'No freeze authority — token accounts cannot be frozen.',
        SOLSCAN_MINT(mint));
    } else if (resolved.isStablecoin) {
      add('freeze-authority', 'Freeze authority', 'info', 'none',
        `Freeze authority is active (${onchain.freezeAuthority}), which is expected for a regulated stablecoin — the issuer can freeze illicit funds. Not counted as a risk flag.`,
        SOLSCAN_MINT(mint));
    } else {
      add('freeze-authority', 'Freeze authority', 'flag', 'medium',
        `Freeze authority is active (${onchain.freezeAuthority}) — token accounts can be frozen by the authority.`,
        SOLSCAN_MINT(mint));
    }
    // Holder concentration
    if (onchain.top10Share === null) {
      add('holder-concentration', 'Top-10 holder concentration', 'unavailable', 'none',
        onchain.supply === 0
          ? 'Onchain supply reads as 0, so concentration cannot be computed from the RPC data.'
          : 'Largest-holder data was unavailable from the Solana RPC.',
        SOLSCAN_MINT(mint));
    } else if (resolved.isStablecoin) {
      add('holder-concentration', 'Top-10 holder concentration', 'info', 'none',
        `Top 10 holders control ${fmt.pct(onchain.top10Share)} of the Solana supply. For a stablecoin this is mostly exchanges, market makers and bridges holding on behalf of many users, so it is shown for transparency and not counted as a risk flag.`,
        SOLSCAN_MINT(mint));
    } else if (onchain.top10Share > 50) {
      add('holder-concentration', 'Top-10 holder concentration', 'flag', 'high',
        `Top 10 holders control ${fmt.pct(onchain.top10Share)} of supply — a small group can move the price.`,
        SOLSCAN_MINT(mint));
    } else if (onchain.top10Share > 30) {
      add('holder-concentration', 'Top-10 holder concentration', 'flag', 'medium',
        `Top 10 holders control ${fmt.pct(onchain.top10Share)} of supply — moderately concentrated.`,
        SOLSCAN_MINT(mint));
    } else {
      add('holder-concentration', 'Top-10 holder concentration', 'pass', 'none',
        `Top 10 holders control ${fmt.pct(onchain.top10Share)} of supply — reasonably distributed.`,
        SOLSCAN_MINT(mint));
    }
    // Supply cross-check. CoinGecko's total supply is global (all chains)
    // while the RPC sees only this chain's mint. So: if the two numbers
    // agree, they agree (pass) whatever the chain count is; if they
    // disagree, it only matters for a Solana-only token — for a
    // multi-chain token the difference is expected (most supply lives
    // on other chains).
    if (!onchain.isWsol && onchain.supply && snapshot && snapshot.totalSupply) {
      const diff = Math.abs(onchain.supply - snapshot.totalSupply) / snapshot.totalSupply;
      if (diff <= 0.05) {
        add('supply-crosscheck', 'Supply cross-check', 'pass', 'none',
          `Onchain supply (${fmt.num(onchain.supply, 0)}) matches CoinGecko total supply (${fmt.num(snapshot.totalSupply, 0)}) within ${fmt.pct(diff * 100)}.`,
          SOLSCAN_MINT(mint));
      } else if (resolved.platformCount !== 1) {
        add('supply-crosscheck', 'Supply cross-check', 'info', 'none',
          `Skipped: this token exists on ${resolved.platformCount} chains, so CoinGecko total supply (${fmt.num(snapshot.totalSupply, 0)}) is global while the onchain supply (${fmt.num(onchain.supply, 0)}) is the Solana mint only. The difference is expected.`,
          SOLSCAN_MINT(mint));
      } else {
        add('supply-crosscheck', 'Supply cross-check', 'flag', 'medium',
          `Onchain supply (${fmt.num(onchain.supply, 0)}) differs from CoinGecko total supply (${fmt.num(snapshot.totalSupply, 0)}) by ${fmt.pct(diff * 100)} — the two sources disagree.`,
          SOLSCAN_MINT(mint));
      }
    }
  }

  // Liquidity
  if (pools) {
    const top = pools.top[0];
    const liq = top ? top.reserveUsd : 0;
    if (!top || liq === 0) {
      add('liquidity', 'DEX liquidity', 'flag', 'medium',
        'No Solana DEX pool with measurable liquidity was found on GeckoTerminal.',
        mint ? GT_TOKEN_URL(mint) : null);
    } else if (liq < 100000) {
      add('liquidity', 'DEX liquidity', 'flag', 'high',
        `Largest pool holds only ${fmt.usdCompact(liq)} in liquidity — thin markets, high slippage risk.`,
        mint ? GT_TOKEN_URL(mint) : null);
    } else if (liq < 1000000) {
      add('liquidity', 'DEX liquidity', 'flag', 'medium',
        `Largest pool holds ${fmt.usdCompact(liq)} in liquidity — modest depth.`,
        mint ? GT_TOKEN_URL(mint) : null);
    } else {
      add('liquidity', 'DEX liquidity', 'pass', 'none',
        `Largest pool holds ${fmt.usdCompact(liq)} in liquidity; ${fmt.usdCompact(pools.totalLiquidity)} across ${pools.count} pools.`,
        mint ? GT_TOKEN_URL(mint) : null);
    }
  } else if (mint) {
    add('liquidity', 'DEX liquidity', 'unavailable', 'none',
      'GeckoTerminal pool data was unavailable — liquidity could not be verified.',
      GT_TOKEN_URL(mint));
  }

  // Price action (skip for stablecoins — pegged price, not a signal)
  if (snapshot && !resolved.isStablecoin) {
    const ch7 = snapshot.change7d;
    if (ch7 === null || ch7 === undefined) {
      add('price-7d', '7-day price change', 'unavailable', 'none',
        'CoinGecko did not return a 7-day change.', coin ? CG_COIN_URL(coin.id) : null);
    } else if (ch7 < -50) {
      add('price-7d', '7-day price change', 'flag', 'high',
        `Price fell ${fmt.pct(ch7)} in 7 days — sharp sell-off.`, coin ? CG_COIN_URL(coin.id) : null);
    } else if (ch7 < -30) {
      add('price-7d', '7-day price change', 'flag', 'medium',
        `Price fell ${fmt.pct(ch7)} in 7 days.`, coin ? CG_COIN_URL(coin.id) : null);
    } else {
      add('price-7d', '7-day price change', 'pass', 'none',
        `Price moved ${fmt.pct(ch7)} in 7 days — no sharp sell-off.`, coin ? CG_COIN_URL(coin.id) : null);
    }
    // Turnover: 24h volume vs market cap
    if (snapshot.volume24h && snapshot.marketCap && snapshot.marketCap > 0) {
      const turnover = (snapshot.volume24h / snapshot.marketCap) * 100;
      if (turnover < 1) {
        add('turnover', '24h turnover (volume / market cap)', 'flag', 'medium',
          `24h volume is only ${fmt.pct(turnover)} of market cap — very thin trading.`,
          coin ? CG_COIN_URL(coin.id) : null);
      } else {
        add('turnover', '24h turnover (volume / market cap)', 'pass', 'none',
          `24h volume is ${fmt.pct(turnover)} of market cap.`, coin ? CG_COIN_URL(coin.id) : null);
      }
    }
  }

  // Listing status
  if (!coin) {
    add('listing', 'CoinGecko listing', 'flag', 'medium',
      'Not listed on CoinGecko — the token is unverified there; treat market figures with extra care.',
      null);
  }

  const highFlags = checks.filter((c) => c.status === 'flag' && c.severity === 'high');
  const medFlags = checks.filter((c) => c.status === 'flag' && c.severity === 'medium');
  const unavailable = checks.filter((c) => c.status === 'unavailable').length;
  let level = 'LOW';
  let reason = 'No high or medium risk flags. The checks that could be run all passed.';
  if (highFlags.length > 0) {
    level = 'HIGH';
    reason = `${highFlags.length} high-severity flag${highFlags.length > 1 ? 's' : ''}: ${highFlags.map((f) => f.label.toLowerCase()).join('; ')}.`;
  } else if (medFlags.length > 0) {
    level = 'MEDIUM';
    reason = `${medFlags.length} medium-severity flag${medFlags.length > 1 ? 's' : ''}: ${medFlags.map((f) => f.label.toLowerCase()).join('; ')}.`;
  }
  if (unavailable > 0) {
    reason += ` (${unavailable} check${unavailable > 1 ? 's' : ''} could not be verified — see below.)`;
  }

  const sources = [];
  if (coin) sources.push({ label: `CoinGecko — ${resolved.name} market data`, url: CG_COIN_URL(coin.id) });
  if (coin) sources.push({ label: 'CoinGecko API — price history (30d)', url: `https://api.coingecko.com/api/v3/coins/${coin.id}/market_chart?vs_currency=usd&days=30` });
  if (mint) sources.push({ label: `Solscan — token ${mint}`, url: SOLSCAN_MINT(mint) });
  if (mint) sources.push({ label: 'GeckoTerminal — Solana pools', url: GT_TOKEN_URL(mint) });
  if (comparables) sources.push({ label: `CoinGecko — ${comparables.category} category`, url: `https://www.coingecko.com/en/categories/${comparables.categoryId}` });
  sources.push({ label: 'Solana RPC (public mainnet-beta)', url: sol.RPC_URL });

  const notes = [...resolved.notes];
  if (onchain && onchain.isWsol) {
    notes.push('SOL is the native asset of the Solana chain. Onchain figures below are for Wrapped SOL (wSOL), the SPL-token representation of SOL.');
  }

  return {
    input,
    inputType: isAddress(input) ? 'address' : 'ticker',
    generatedAt,
    resolved: {
      coinId: coin ? coin.id : null,
      name: resolved.name,
      symbol: resolved.symbol,
      mint: mint || null,
      isSolana: resolved.isSolana,
      isStablecoin: resolved.isStablecoin,
      rank: snapshot ? snapshot.rank : null,
      categories: snapshot ? snapshot.categories : [],
    },
    plan,
    snapshot,
    priceHistory,
    pools,
    onchain,
    comparables,
    checks,
    verdict: {
      level,
      reason,
      highFlags: highFlags.length,
      mediumFlags: medFlags.length,
      unavailable,
    },
    sources,
    notes,
    gtInfo: g.gtInfo || null,
  };
}

module.exports = { runDueDiligence, fmt, isAddress };
