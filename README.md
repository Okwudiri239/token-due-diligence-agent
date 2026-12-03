# Token Due-Diligence Agent

A hackathon entry for the **Superteam Earn "Long Tail: AI Agents with Coingecko Data"** track.

Give it a token ticker (or a Solana mint address) and it writes a short
due-diligence memo in Markdown: price, liquidity, holder concentration,
security flags and same-category comparables — where **every figure links
to the data source it came from**. It ends with a clear verdict
(LOW / MEDIUM / HIGH RISK) and the exact flags behind it.

## What it does

1. **Resolves the input.** A ticker/name is matched on CoinGecko; a
   base58 address is treated as a Solana mint and looked up on CoinGecko
   by contract. Unknown tickers fail gracefully with a clear message.
2. **Decides what to check.** The agent builds a plan from what it found:
   onchain checks only apply to Solana tokens; stablecoins are judged
   differently from volatile tokens (a freeze authority is expected for a
   regulated stablecoin, and a pegged price is not a volatility signal).
3. **Gathers live data** from three public sources (CoinGecko uses the Pro API when `CG_API_KEY` is set, otherwise the free API):
   - **CoinGecko API** — market snapshot (price, market cap, volume,
     24h/7d/30d change, supply, rank, categories), 30-day daily price
     history, and the top coins in the token's category for comparables.
   - **GeckoTerminal API** (CoinGecko's DEX data) — the token's Solana
     DEX pools and their liquidity, 24h volume and price change.
   - **Solana public RPC** (`https://api.mainnet-beta.solana.com`) —
     read-only calls: token supply, mint authority, freeze authority and
     the largest holders (top-10 concentration).
4. **Cross-checks the sources** — e.g. onchain supply vs CoinGecko total
   supply — and flags disagreements instead of hiding them.
5. **Writes the memo** with a risk verdict and a source link for every
   number. No invented figures: if a source is unavailable the check is
   marked "unavailable".

## How to run

Requirements: **Node.js 20+**. No dependencies to install — the agent
uses only the Node standard library (`fetch` is built in).

```bash
node main.js SOL
node main.js USDC
node main.js BONK
node main.js DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263   # a mint address
```

The memo prints to stdout and is also saved to
`output/memo-<SYMBOL>-<timestamp>.md`.

Useful flags:

| Flag | What it does |
|---|---|
| `--out <file>` | Write the memo to this path instead of the default |
| `--no-file` | Print only, do not write a memo file |
| `--json` | Print the structured report as JSON |
| `--verbose` | Show the agent's working log (resolution, fetches, decisions) |
| `--no-cache` | Ignore the local response cache and fetch everything fresh |
| `--help` | Show usage |

Run the built-in test (SOL, USDC, BONK):

```bash
npm test
```

## What the CoinGecko API does in this project

CoinGecko is the core data source. The agent uses the **Pro API when
`CG_API_KEY` is set** (a local `.env` file, never committed, or the
environment) and the **free public API** (`https://api.coingecko.com/api/v3`)
otherwise:

| Endpoint | Used for |
|---|---|
| `GET /search?query=` | Resolve a ticker/name to a CoinGecko coin |
| `GET /coins/{id}` | Market snapshot, supply, rank, categories, homepage |
| `GET /coins/solana/contract/{address}` | Resolve a Solana mint address to a coin |
| `GET /coins/{id}/market_chart?days=30` | 30-day daily closes (change, high/low, volatility) |
| `GET /coins/categories/list` | Map a category name to its id |
| `GET /coins/markets?category=` | Top coins in the same category (comparables) |

GeckoTerminal (`https://api.geckoterminal.com/api/v2`) supplies the
Solana pool data: `GET /networks/solana/tokens/{address}/pools`.

The free tier is rate-limited, so the agent keeps a polite gap between
calls (1.5s for CoinGecko, 0.7s for GeckoTerminal), caches responses on
disk (`.cache/`, 10 min for market data, 24h for the category list) and
retries 429/5xx responses with exponential backoff, honouring
`Retry-After` when present.

## How it uses Solana

The agent talks to the public Solana RPC
(`https://api.mainnet-beta.solana.com`) with **read-only JSON-RPC calls
only** — no wallet, no signing, no transactions, no private keys:

| Method | Used for |
|---|---|
| `getTokenSupply` | Total onchain supply and decimals |
| `getTokenLargestAccounts` | Top holders → top-10 concentration |
| `getAccountInfo` (jsonParsed) | Mint authority and freeze authority of the mint |

SOL itself is the chain's native asset, so onchain figures for SOL use
Wrapped SOL (wSOL), its SPL-token representation, and the memo says so.
For wSOL the supply cross-check is skipped, because the wSOL mint supply
is not SOL's supply.

Resilience: the public endpoint rate-limits `getTokenLargestAccounts`
very aggressively (it returns a 429 for that method even on isolated
calls). The client retries with exponential backoff and, for that method
only, falls back to a second public, keyless RPC
(`https://solana-mainnet.g.alchemy.com/v2/demo`) when the primary keeps
rate-limiting. Both are read-only. If a source is still unavailable the
affected check is marked "unavailable" rather than guessed.

## Risk checks and verdict

| Check | Flag |
|---|---|
| Mint authority still active | HIGH — supply can be inflated |
| Freeze authority active (non-stablecoin) | MEDIUM — accounts can be frozen |
| Top-10 holders > 50% of supply | HIGH — concentrated |
| Top-10 holders > 30% of supply | MEDIUM — moderately concentrated |
| Largest pool liquidity < $100k | HIGH — thin market |
| Largest pool liquidity < $1M | MEDIUM — modest depth |
| Price down > 50% in 7 days | HIGH — sharp sell-off |
| Price down > 30% in 7 days | MEDIUM |
| 24h volume < 1% of market cap | MEDIUM — very thin trading |
| Onchain supply disagrees with CoinGecko by > 5% | MEDIUM — sources disagree |
| Not listed on CoinGecko | MEDIUM — unverified |

Verdict: **HIGH RISK** if any high flag, **MEDIUM RISK** if any medium
flag, otherwise **LOW RISK**. Every flag is shown with its value and
source, so the verdict is auditable.

Stablecoins are judged differently: mint/freeze authority and holder
concentration are shown as information, not flags — a regulated
stablecoin is expected to mint/burn as dollars move in and out, to be
able to freeze illicit funds, and to have most of its supply in
exchange/bridge wallets. Price-volatility checks are skipped for them
(the price is pegged). The supply cross-check only runs for
Solana-only tokens, because CoinGecko's total supply is global (all
chains) while the Solana RPC sees only that chain's mint.

## Project layout

```
main.js                 CLI entrypoint
package.json            No dependencies; Node >= 20
src/
  agent.js              resolution, planning, gathering, checks, verdict
  coingecko.js          CoinGecko + GeckoTerminal clients (cached, throttled)
  solana.js             read-only Solana RPC client
  memo.js               Markdown memo renderer
  http.js               fetch with retries/backoff and a rate limiter
  cache.js              file-backed response cache
output/                 generated memos (gitignored)
.cache/                 API response cache (gitignored)
```

## Notes

- Figures are fetched live at run time and can change within minutes;
  each memo is stamped with its generation time.
- This is research tooling, not financial advice.
- The project was built for the Superteam Earn Long Tail hackathon
  ("AI Agents with Coingecko Data", deadline 2026-12-15). It is not
  affiliated with CoinGecko, GeckoTerminal or the Solana Foundation.
