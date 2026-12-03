#!/usr/bin/env node
/**
 * main.js — CLI for the token due-diligence agent.
 *
 *   node main.js <ticker-or-address> [--out <file>] [--json] [--verbose] [--no-cache]
 *
 * Examples:
 *   node main.js SOL
 *   node main.js USDC
 *   node main.js DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263   (BONK mint address)
 *   node main.js BONK --out output/bonk-memo.md
 *
 * The memo is printed to stdout and, unless --no-file is given, also saved
 * to output/memo-<SYMBOL>-<YYYYMMDD-HHMM>.md next to this file.
 * CoinGecko uses the Pro API when CG_API_KEY is set (a local .env file in
 * the project root, or the environment) and the free public API otherwise.
 * All data comes from public endpoints: CoinGecko, GeckoTerminal and the
 * public Solana RPC. Read-only.
 */

const fs = require('fs');
const path = require('path');
const { runDueDiligence } = require('./src/agent');
const { renderMarkdown } = require('./src/memo');
const { apiTier } = require('./src/coingecko');

function printHelp() {
  console.log(`
Token Due-Diligence Agent — Superteam Earn "Long Tail: AI Agents with Coingecko Data"

Usage:
  node main.js <ticker-or-address> [options]

Arguments:
  <ticker-or-address>   A ticker or name (SOL, USDC, BONK) or a Solana mint address.

Options:
  --out <file>    Write the memo to this file (default: output/memo-<SYMBOL>-<timestamp>.md)
  --no-file       Do not write a memo file; print to stdout only
  --json          Print the structured report as JSON instead of Markdown
  --verbose       Print the agent's working log (what it resolves, fetches, decides)
  --no-cache      Ignore the local response cache and fetch everything fresh
  --help          Show this help

Data sources (read-only):
  CoinGecko API          — market data, 30d price history, categories, comparables
                           (Pro API when CG_API_KEY is set, free public API otherwise)
  GeckoTerminal API      — Solana DEX pools and liquidity
  Solana public RPC      — token supply, mint/freeze authority, largest holders
`);
}

function parseArgs(argv) {
  const args = { input: null, out: null, noFile: false, json: false, verbose: false, noCache: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--out') args.out = argv[++i];
    else if (a === '--no-file') args.noFile = true;
    else if (a === '--json') args.json = true;
    else if (a === '--verbose') args.verbose = true;
    else if (a === '--no-cache') args.noCache = true;
    else if (a.startsWith('--')) {
      console.error(`Unknown option: ${a}`);
      return { help: true, error: true };
    } else rest.push(a);
  }
  if (rest.length > 0) args.input = rest[0];
  if (rest.length > 1) {
    console.error(`Too many arguments: ${rest.slice(1).join(' ')}`);
    return { help: true, error: true };
  }
  return args;
}

function defaultOutPath(report) {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13);
  const sym = (report.resolved.symbol || 'token').replace(/[^A-Z0-9]/gi, '');
  return path.join(__dirname, 'output', `memo-${sym}-${stamp}.md`);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || !args.input) {
    printHelp();
    process.exit(args.error ? 2 : args.help ? 0 : 2);
  }

  const log = args.verbose ? (m) => console.error(`[agent] ${m}`) : () => {};
  log(`Starting due diligence on "${args.input}"…`);
  log(`CoinGecko API tier: ${apiTier}`);

  let report;
  try {
    report = await runDueDiligence(args.input, { log, useCache: !args.noCache });
  } catch (err) {
    if (err.code === 'NOT_FOUND') {
      console.error(`\nCould not resolve that token.\n${err.message}\n`);
    } else {
      console.error(`\nFailed: ${err.message}\n`);
      if (args.verbose) console.error(err.stack);
    }
    process.exit(1);
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }

  const memo = renderMarkdown(report);
  console.log(memo);

  if (!args.noFile) {
    const outPath = args.out ? path.resolve(args.out) : defaultOutPath(report);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, memo);
    console.error(`\nMemo saved to ${outPath}`);
  }
}

main().catch((err) => {
  console.error(`\nUnexpected error: ${err.message}`);
  process.exit(1);
});
