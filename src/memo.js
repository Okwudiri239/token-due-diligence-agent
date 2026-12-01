/**
 * memo.js — renders the agent's structured report as a Markdown memo.
 * Every figure is paired with the source it came from, so a reader can
 * verify each number. Nothing is presented without a source link.
 */

const { fmt } = require('./agent');

function statusIcon(check) {
  if (check.status === 'pass') return 'PASS';
  if (check.status === 'flag') return check.severity === 'high' ? 'FLAG (high)' : 'FLAG (medium)';
  if (check.status === 'info') return 'INFO';
  return 'UNAVAILABLE';
}

function renderMarkdown(r) {
  const L = [];
  const name = r.resolved.name;
  const sym = r.resolved.symbol;
  const title = r.resolved.coinId ? `${name} (${sym})` : `${name} — Solana token`;
  const verdictEmoji = r.verdict.level === 'HIGH' ? 'HIGH RISK' : r.verdict.level === 'MEDIUM' ? 'MEDIUM RISK' : 'LOW RISK';

  L.push(`# Due-Diligence Memo: ${title}`);
  L.push('');
  L.push(`Generated: ${r.generatedAt} (UTC) · Input: \`${r.input}\` (${r.inputType})`);
  L.push('');
  L.push(`## Verdict: ${verdictEmoji}`);
  L.push('');
  L.push(r.verdict.reason);
  L.push('');
  L.push(`Risk flags: ${r.verdict.highFlags} high, ${r.verdict.mediumFlags} medium, ${r.verdict.unavailable} check(s) unverified.`);
  L.push('');

  if (r.notes.length > 0) {
    L.push('## Notes');
    L.push('');
    for (const n of r.notes) L.push(`- ${n}`);
    L.push('');
  }

  // --- Risk checks ---
  L.push('## Risk checks');
  L.push('');
  for (const c of r.checks) {
    L.push(`- **${statusIcon(c)} — ${c.label}:** ${c.detail}`);
  }
  L.push('');

  // --- Snapshot ---
  if (r.snapshot) {
    const s = r.snapshot;
    L.push('## Snapshot (CoinGecko)');
    L.push('');
    L.push('| Metric | Value |');
    L.push('|---|---|');
    L.push(`| Price (USD) | ${s.price !== null ? fmt.price(s.price) : 'n/a'} |`);
    L.push(`| Market cap | ${fmt.usdCompact(s.marketCap)} |`);
    L.push(`| 24h trading volume | ${fmt.usdCompact(s.volume24h)} |`);
    L.push(`| Price change 24h | ${fmt.pct(s.change24h)} |`);
    L.push(`| Price change 7d | ${fmt.pct(s.change7d)} |`);
    L.push(`| Price change 30d | ${fmt.pct(s.change30d)} |`);
    L.push(`| Circulating supply | ${s.circulatingSupply !== null ? fmt.num(s.circulatingSupply, 0) : 'n/a'} |`);
    L.push(`| Total supply | ${s.totalSupply !== null ? fmt.num(s.totalSupply, 0) : 'n/a'} |`);
    L.push(`| Max supply | ${s.maxSupply !== null ? fmt.num(s.maxSupply, 0) : 'uncapped / n/a'} |`);
    L.push(`| All-time high | ${s.ath !== null ? fmt.price(s.ath) : 'n/a'} |`);
    L.push(`| All-time low | ${s.atl !== null ? fmt.price(s.atl) : 'n/a'} |`);
    L.push(`| Market-cap rank | ${s.rank !== null ? `#${s.rank}` : 'n/a'} |`);
    L.push(`| Categories | ${s.categories.length > 0 ? s.categories.join(', ') : 'n/a'} |`);
    if (s.homepage) L.push(`| Project homepage | ${s.homepage} |`);
    L.push('');
    L.push(`Source: [CoinGecko — ${name}](https://www.coingecko.com/en/coins/${r.resolved.coinId})`);
    L.push('');
  } else {
    L.push('## Snapshot (CoinGecko)');
    L.push('');
    L.push('No CoinGecko listing for this token, so no market snapshot is available. Figures below come from GeckoTerminal and the Solana RPC.');
    L.push('');
  }

  // --- Price history ---
  if (r.priceHistory) {
    const h = r.priceHistory;
    L.push('## Price history — last 30 days (CoinGecko)');
    L.push('');
    L.push(`- 30-day change: **${fmt.pct(h.changePct)}** (${fmt.price(h.startPrice)} → ${fmt.price(h.endPrice)})`);
    L.push(`- 30-day high: ${fmt.price(h.high)} · low: ${fmt.price(h.low)}`);
    L.push(`- Daily volatility (std. dev. of daily returns): ${fmt.pct(h.volatilityDailyPct, 2)} — computed from the ${h.days} daily closes CoinGecko returned.`);
    L.push('');
    L.push(`Source: [CoinGecko market chart API](https://api.coingecko.com/api/v3/coins/${r.resolved.coinId}/market_chart?vs_currency=usd&days=30)`);
    L.push('');
  }

  // --- Pools / liquidity ---
  if (r.pools) {
    L.push('## Liquidity & pools (GeckoTerminal, Solana)');
    L.push('');
    L.push(`Total liquidity across ${r.pools.count} pool(s): **${fmt.usdCompact(r.pools.totalLiquidity)}**.`);
    L.push('');
    if (r.pools.top.length > 0) {
      L.push('| Pool | Liquidity | 24h volume | 24h price change |');
      L.push('|---|---|---|---|');
      for (const p of r.pools.top) {
        L.push(`| ${p.name} | ${fmt.usdCompact(p.reserveUsd)} | ${fmt.usdCompact(p.volume24h)} | ${fmt.pct(p.priceChange24h)} |`);
      }
      L.push('');
    }
    L.push(`Source: [GeckoTerminal — Solana pools for this token](https://www.geckoterminal.com/solana/pools/${r.resolved.mint})`);
    L.push('');
  }

  // --- Onchain ---
  if (r.onchain) {
    const o = r.onchain;
    L.push('## Onchain (Solana RPC)');
    L.push('');
    L.push(`- Mint address: \`${o.mint}\``);
    L.push(`- Token supply (onchain): ${o.supply !== null ? fmt.num(o.supply, 0) : 'n/a'}${o.decimals !== null ? ` (decimals: ${o.decimals})` : ''}${o.isWsol && o.supply === 0 ? ' — the RPC reports 0 for the wSOL mint at this time, so use the CoinGecko circulating supply above for SOL' : ''}`);
    L.push(`- Mint authority: ${o.mintAuthority === null ? 'revoked (null)' : o.mintAuthority === undefined ? 'could not be read' : `active — ${o.mintAuthority}`}`);
    L.push(`- Freeze authority: ${o.freezeAuthority === null ? 'none (null)' : o.freezeAuthority === undefined ? 'could not be read' : `active — ${o.freezeAuthority}`}`);
    if (o.top10Share !== null) {
      L.push(`- Top-10 holders control **${fmt.pct(o.top10Share)}** of supply.`);
      L.push('');
      L.push('| # | Holder | Amount | Share of supply |');
      L.push('|---|---|---|---|');
      o.topHolders.forEach((h, i) => {
        L.push(`| ${i + 1} | \`${h.address.slice(0, 6)}…${h.address.slice(-4)}\` | ${fmt.num(h.uiAmount, 0)} | ${fmt.pct(h.sharePct, 2)} |`);
      });
    } else {
      L.push('- Top-10 holder share: could not be computed (see the risk checks above).');
    }
    L.push('');
    L.push(`Source: [Solscan — token ${o.mint}](https://solscan.io/token/${o.mint}) · Solana public RPC ${require('./solana').RPC_URL}`);
    L.push('');
  }

  // --- Comparables ---
  if (r.comparables && r.comparables.rows && r.comparables.rows.length > 0) {
    L.push(`## Same-category comparables — ${r.comparables.category} (CoinGecko)`);
    L.push('');
    L.push('| # | Token | Market cap | Price | 24h change |');
    L.push('|---|---|---|---|---|');
    r.comparables.rows.forEach((row, i) => {
      const marker = row.symbol === sym ? ' ◀ this token' : '';
      L.push(`| ${i + 1} | ${row.name} (${row.symbol})${marker} | ${fmt.usdCompact(row.marketCap)} | ${fmt.price(row.price)} | ${fmt.pct(row.change24h)} |`);
    });
    L.push('');
    L.push(`Source: [CoinGecko — ${r.comparables.category} category](https://www.coingecko.com/en/categories/${r.comparables.categoryId})`);
    L.push('');
  }

  // --- How it was built ---
  L.push('## How this memo was built');
  L.push('');
  for (const step of r.plan) L.push(`- ${step}`);
  L.push('');

  // --- Sources ---
  L.push('## Sources');
  L.push('');
  for (const s of r.sources) L.push(`- [${s.label}](${s.url})`);
  L.push('');
  L.push('---');
  L.push('');
  L.push('_This memo is generated from live public data at the time shown above. Figures can change within minutes. It is research, not financial advice._');

  return L.join('\n');
}

module.exports = { renderMarkdown };
