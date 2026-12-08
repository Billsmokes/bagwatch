// BagWatch — Solana wallet watchdog agent (Superteam "Long Tail" hackathon).
//
//   node agent.mjs check <mint> [--json] [--out file]
//   node agent.mjs watch <wallet> [--once] [--every 60] [--holdings mint:qty,...]
//                    [--holdings-file holdings.json] [--out-dir runs] [--max-holdings 10]
//
// No runtime dependencies, no build step, plain REST (built-in fetch).
// No LLM key required: the scorer is deterministic and the memo is
// templated, with every number citing its API call. If OPENROUTER_API_KEY
// and OPENROUTER_MODEL are both set, a short LLM narration is attempted
// and silently dropped on any failure (template output stands).
//
// Data modes: Demo (https://api.coingecko.com/api/v3, no key) works for
// "All"-plan endpoints. With COINGECKO_API_KEY + COINGECKO_BASE_URL set to
// the Pro base, Analyst+ endpoints (wallet balances/PnL, top holders,
// news, insights) unlock. In Demo mode the wallet-balances endpoint is
// unavailable, so `watch` needs manual holdings (--holdings or
// --holdings-file) until the Analyst key lands.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CoinGecko, config, normalizeToken, normalizeTokenInfo, normalizeTokenPrice,
  normalizeWalletBalances, normalizeWalletPnl, normalizeOhlcv, normalizeNews,
  SOL_MINT,
} from './lib/coingecko.mjs';
import { scoreToken, explainMove } from './lib/score.mjs';
import { renderMemo, renderWatchSummary, renderBriefHtml } from './lib/brief.mjs';

const MOVE_ALERT_PCT = 25; // |24h change| that triggers a "why did it move" + alert
const RISK_ALERT_SCORE = 50; // HIGH RISK / AVOID triggers an alert
const DEFAULT_MAX_HOLDINGS = 10; // detailed scoring cap per run (demo rate limits)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowIso = () => new Date().toISOString();

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { args[key] = next; i++; }
      else args[key] = true;
    } else {
      args._.push(a);
    }
  }
  return args;
}

function usage() {
  return `BagWatch — Solana wallet watchdog (CoinGecko API + Solana)

Usage:
  node agent.mjs check <mint> [--json] [--out file]
      One-shot due-diligence memo for a Solana token.
  node agent.mjs watch <wallet> [--once] [--every 60]
      [--holdings mint:qty,mint:qty | --holdings-file file.json]
      [--out-dir runs] [--max-holdings 10]
      Score every holding, explain sharp moves, save a JSON run and
      generate a static HTML daily brief (brief.html). Repeats every
      N minutes with --every; --once (default) runs a single pass.
      In Demo mode (no Analyst key) wallet balances are unavailable,
      so pass --holdings / --holdings-file with your own positions.

Env (.env file or environment):
  COINGECKO_API_KEY     optional; Analyst key unlocks wallet/PnL/news
  COINGECKO_BASE_URL    default https://api.coingecko.com/api/v3
  TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID   optional: post alerts + brief
  WEBHOOK_URL           optional: POST the brief JSON after each run
  OPENROUTER_API_KEY + OPENROUTER_MODEL  optional: LLM narration

Data: CoinGecko API. Risk scores are BagWatch's own calculation.`;
}

/** Optional LLM narration: best-effort, template output stands on failure. */
async function narrate(text) {
  const key = process.env.OPENROUTER_API_KEY;
  const model = process.env.OPENROUTER_MODEL;
  if (!key || !model) return null;
  try {
    const res = await fetch('https://openrouter.ai/api/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${key}`,
        'HTTP-Referer': 'https://github.com/Billsmokes/bagwatch',
        'X-Title': 'BagWatch',
      },
      body: JSON.stringify({
        model,
        messages: [
          { role: 'system', content: 'Summarize this crypto risk memo in 2-3 plain sentences. Do not invent numbers; use only the numbers given.' },
          { role: 'user', content: text },
        ],
        max_tokens: 200,
      }),
    });
    if (!res.ok) return null;
    const j = await res.json();
    return j?.choices?.[0]?.message?.content?.trim() || null;
  } catch {
    return null;
  }
}

/** Best-effort alert delivery. Never throws. */
async function deliver({ text, briefJson }) {
  const jobs = [];
  const bot = process.env.TELEGRAM_BOT_TOKEN;
  const chat = process.env.TELEGRAM_CHAT_ID;
  if (bot && chat) {
    jobs.push(fetch(`https://api.telegram.org/bot${bot}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text: text.slice(0, 4000) }),
    }).catch(() => null));
  }
  if (process.env.WEBHOOK_URL) {
    jobs.push(fetch(process.env.WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(briefJson),
    }).catch(() => null));
  }
  await Promise.all(jobs);
}

// ---- check ----------------------------------------------------------------

async function cmdCheck(api, mint, opts) {
  const [infoRaw, tokenRaw, priceRaw] = await Promise.all([
    api.tokenInfo(mint),
    api.token(mint),
    api.tokenPrice([mint]),
  ]);
  const info = normalizeTokenInfo(infoRaw, mint);
  const token = normalizeToken(tokenRaw, mint);
  const price = normalizeTokenPrice(priceRaw)[mint] || {};
  const result = scoreToken({ info, token, price });
  const memo = renderMemo({ mint, result, mode: api.cfg.mode, calls: api.calls });
  const narration = await narrate(memo);
  const out = narration ? `${memo}\n\nBagWatch summary (LLM narration, optional):\n${narration}\n` : memo;
  if (opts.out) writeFileSync(opts.out, `${out}\n`);
  if (opts.json) {
    console.log(JSON.stringify({ mint, mode: api.cfg.mode, ...result, generatedAt: nowIso() }, null, 2));
  } else {
    console.log(out);
  }
  return result;
}

// ---- watch ----------------------------------------------------------------

function parseHoldingsArg(s) {
  return s.split(',').filter(Boolean).map((pair) => {
    const [mint, qty] = pair.split(':');
    if (!mint || qty === undefined || !Number.isFinite(Number(qty))) {
      throw new Error(`Bad --holdings entry "${pair}" (want mint:qty).`);
    }
    return { mint: mint.trim(), balance: Number(qty) };
  });
}

function readHoldingsFile(path) {
  const j = JSON.parse(readFileSync(path, 'utf8'));
  const list = Array.isArray(j) ? j : j.holdings || [];
  return list.map((h) => ({ mint: h.mint, balance: Number(h.balance ?? h.qty ?? 0) }));
}

/** Score one holding. Native SOL is safe by construction. */
async function scoreHolding(api, h, priceMap) {
  if (h.mint === SOL_MINT || h.isNativeSol) {
    return {
      ...h,
      score: 0,
      verdict: 'SAFE',
      topReasons: ['Native SOL — the chain\u2019s own asset, no mint/freeze authority or honeypot risk.'],
      priceUsd: priceMap[h.mint]?.priceUsd,
      change24hPct: priceMap[h.mint]?.change24hPct,
    };
  }
  const [infoRaw, tokenRaw] = await Promise.all([api.tokenInfo(h.mint), api.token(h.mint)]);
  const info = normalizeTokenInfo(infoRaw, h.mint);
  const token = normalizeToken(tokenRaw, h.mint);
  const price = priceMap[h.mint] || {};
  const { score, verdict, reasons } = scoreToken({ info, token, price });
  return {
    ...h,
    score,
    verdict,
    topReasons: reasons.slice(0, 3).map((r) => r.text),
    reasons,
    priceUsd: token.priceUsd ?? price.priceUsd,
    change24hPct: token.priceChange24hPct ?? price.change24hPct,
    coingeckoCoinId: info.coingeckoCoinId,
    topPool: token.topPools?.[0],
  };
}

async function runWatchOnce(api, wallet, opts) {
  const degraded = [];
  let holdings = [];
  let pnl = null;
  let fromApi = false;

  // 1. Holdings: Analyst+ wallet balances, or manual fallback in Demo mode.
  const balRaw = await api.walletBalances(wallet);
  const bal = normalizeWalletBalances(balRaw);
  if (!bal.unavailable && bal.holdings.length) {
    holdings = bal.holdings;
    fromApi = true;
  } else {
    degraded.push(
      'Wallet balances need the Analyst plan (GET /onchain/wallets/{address}/balances) — ' +
      'using manual holdings instead. Set COINGECKO_API_KEY to the hackathon Analyst key to enable live balances.',
    );
    if (opts.holdings) holdings = parseHoldingsArg(opts.holdings);
    else if (opts['holdings-file']) holdings = readHoldingsFile(opts['holdings-file']);
    else {
      throw new Error(
        'Wallet balances are unavailable in Demo mode and no manual holdings were given.\n' +
        'Pass --holdings mint:qty,mint:qty or --holdings-file holdings.json, ' +
        'or set COINGECKO_API_KEY to the Analyst key.',
      );
    }
  }

  // 2. PnL (Analyst+; optional).
  const pnlRaw = await api.walletPnl(wallet);
  pnl = normalizeWalletPnl(pnlRaw);
  if (pnl.unavailable) {
    degraded.push('Wallet PnL needs the Analyst plan (GET /onchain/wallets/{address}/pnl) — PnL omitted.');
  }

  // 3. Batch prices for every holding in one call.
  const mints = [...new Set(holdings.map((h) => h.mint))];
  const priceMap = normalizeTokenPrice(await api.tokenPrice(mints));
  for (const h of holdings) {
    const p = priceMap[h.mint];
    if (p) {
      h.priceUsd = p.priceUsd;
      h.change24hPct = p.change24hPct;
    }
    if (h.valueUsd === undefined && h.balance !== undefined && h.priceUsd !== undefined) {
      h.valueUsd = h.balance * h.priceUsd;
    }
  }
  holdings.sort((a, b) => (b.valueUsd || 0) - (a.valueUsd || 0));
  const totalValueUsd = holdings.reduce((s, h) => s + (h.valueUsd || 0), 0);
  for (const h of holdings) h.sharePct = totalValueUsd > 0 ? ((h.valueUsd || 0) / totalValueUsd) * 100 : 0;
  const totalChange24hPct = totalValueUsd > 0
    ? holdings.reduce((s, h) => s + (h.valueUsd || 0) * (h.change24hPct || 0), 0) / totalValueUsd
    : undefined;

  // 4. Detailed scoring for the top holdings (rate-limit friendly).
  const maxHoldings = Number(opts['max-holdings'] || DEFAULT_MAX_HOLDINGS);
  const detailed = holdings.slice(0, maxHoldings);
  const rest = holdings.slice(maxHoldings);
  const scored = [];
  for (const h of detailed) scored.push(await scoreHolding(api, h, priceMap));
  for (const h of rest) {
    scored.push({ ...h, score: null, verdict: 'UNRANKED', topReasons: ['Not scored in detail this run (over the per-run cap).'] });
  }

  // 5. "Why did it move?" for sharp movers (OHLCV + news, both degrade safely).
  const moves = [];
  const newsRaw = await api.news();
  const news = normalizeNews(newsRaw);
  if (news.unavailable) degraded.push('News feed needs the Analyst plan (GET /news) — headline matching skipped.');
  for (const h of scored.filter((x) => x.change24hPct !== undefined && Math.abs(x.change24hPct) >= MOVE_ALERT_PCT)) {
    let candles = [];
    if (h.topPool?.address) {
      try {
        candles = normalizeOhlcv(await api.poolOhlcv(h.topPool.address, 'day', 7));
      } catch { candles = []; }
    }
    moves.push({
      mint: h.mint,
      symbol: h.symbol,
      ...explainMove({ candles, change24hPct: h.change24hPct, newsItems: news.items || [], coingeckoCoinId: h.coingeckoCoinId }),
    });
  }

  // 6. Alerts.
  const alerts = [];
  for (const h of scored) {
    if (h.score !== null && h.score >= RISK_ALERT_SCORE) {
      alerts.push(`${h.symbol || h.mint.slice(0, 8)} is ${h.verdict} (BagWatch score ${h.score}/100) — ${(h.topReasons || [])[0] || ''}`);
    }
    if (h.change24hPct !== undefined && Math.abs(h.change24hPct) >= MOVE_ALERT_PCT) {
      alerts.push(`${h.symbol || h.mint.slice(0, 8)} moved ${h.change24hPct >= 0 ? '+' : ''}${h.change24hPct.toFixed(1)}% in 24h.`);
    }
  }

  const run = {
    kind: 'bagwatch-watch',
    generatedAt: nowIso(),
    mode: api.cfg.mode,
    wallet,
    holdingsFromApi: fromApi,
    totalValueUsd,
    totalChange24hPct,
    pnl: pnl.unavailable ? null : pnl.pnl,
    holdings: scored,
    moves,
    alerts,
    degraded,
    apiCalls: api.calls,
  };

  // 7. Persist: JSON run + HTML brief.
  const outDir = opts['out-dir'] || 'runs';
  mkdirSync(outDir, { recursive: true });
  const stamp = nowIso().replace(/[:.]/g, '-');
  writeFileSync(join(outDir, `run-${stamp}.json`), JSON.stringify(run, null, 2));
  writeFileSync(join(outDir, 'brief.html'), renderBriefHtml(run));
  writeFileSync(join(outDir, 'latest.json'), JSON.stringify(run, null, 2));

  const summary = renderWatchSummary({ wallet, holdings: scored, totalValueUsd, totalChange24hPct, pnl, alerts, mode: api.cfg.mode, calls: api.calls, degraded });
  console.log(summary);
  console.log(`\nSaved: ${join(outDir, `run-${stamp}.json`)} and ${join(outDir, 'brief.html')}`);

  await deliver({
    text: `BagWatch brief — ${wallet.slice(0, 8)}… total ${totalValueUsd ? `$${totalValueUsd.toFixed(2)}` : 'n/a'}. Alerts: ${alerts.length ? alerts.join(' | ') : 'none'}.`,
    briefJson: run,
  });
  return run;
}

// ---- main -----------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const [cmd, target] = args._;
  if (!cmd || cmd === '--help' || cmd === '-h') {
    console.log(usage());
    return;
  }
  const api = new CoinGecko(config());

  if (cmd === 'check') {
    if (!target) { console.error('Usage: node agent.mjs check <mint>'); process.exit(1); }
    await cmdCheck(api, target, { json: args.json, out: args.out });
    return;
  }

  if (cmd === 'watch') {
    if (!target) { console.error('Usage: node agent.mjs watch <wallet> [--once] [--every 60]'); process.exit(1); }
    const everyMin = args.every ? Number(args.every) : null;
    if (args.every && !Number.isFinite(everyMin)) {
      console.error('--every needs a number of minutes.');
      process.exit(1);
    }
    if (everyMin) {
      console.log(`BagWatch watching ${target} every ${everyMin} min. Ctrl+C to stop.`);
      for (;;) {
        try {
          await runWatchOnce(new CoinGecko(config()), target, args);
        } catch (err) {
          console.error(`[watch] run failed: ${err.message}`);
        }
        await sleep(everyMin * 60 * 1000);
      }
    } else {
      await runWatchOnce(api, target, args);
    }
    return;
  }

  console.error(`Unknown command "${cmd}".`);
  console.log(usage());
  process.exit(1);
}

main().catch((err) => {
  console.error(`BagWatch failed: ${err.message}`);
  process.exit(2);
});
