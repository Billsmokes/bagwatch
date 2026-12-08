# BagWatch 🐶 — Solana wallet watchdog

An AI agent for the **Superteam "Long Tail" hackathon — AI Agents track**.
Give it a Solana wallet and it watches your bags: it scores every holding
for rug + concentration risk, explains sharp moves, and posts a daily brief
— every number traceable to the CoinGecko API call it came from.

```
node agent.mjs check <mint>        # one-shot due-diligence memo for a token
node agent.mjs watch <wallet>      # score a wallet, explain moves, save a brief
node agent.mjs watch <wallet> --every 60   # repeat every 60 minutes
```

No LLM key required. The scorer is deterministic and the memo is
templated; an LLM narration is attempted only if you set
`OPENROUTER_API_KEY` + `OPENROUTER_MODEL`, and the template output stands
whenever that call fails or is unset.

## Demo

🎥 Demo video (2:03): TODO — upload `demo-video.mp4` to YouTube / Loom / X
and paste the link here.

![Daily brief — wallet watch summary, $52.00 total](screenshots/1-brief.png)

![BONK due-diligence memo — 53/100 HIGH RISK](screenshots/2-check-bonk.png)

![Wallet watch — holdings scored, one alert](screenshots/3-watch.png)

![USDC due-diligence memo — 48/100 CAUTION](screenshots/4-check-usdc.png)

## Quick start

```bash
node agent.mjs check DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263
node agent.mjs watch <your-wallet-address> --holdings DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263:1200
```

Requirements: **Node 22+**, nothing to install (zero dependencies, no
build step). Demo mode works with no key at all — the free CoinGecko Demo
API covers every "All"-plan endpoint. For live wallet balances, PnL and
news, copy `.env.example` to `.env` and set `COINGECKO_API_KEY` (the
hackathon Analyst key) plus `COINGECKO_BASE_URL=https://pro-api.coingecko.com/api/v3`.

In Demo mode the wallet-balances endpoint is unavailable, so `watch`
needs your positions: `--holdings mint:qty,mint:qty` or
`--holdings-file holdings.json` (`[{"mint": "...", "balance": 1200}]`).
Native SOL is `11111111111111111111111111111111`.

## What it does

- **`check <mint>`** — due-diligence memo: GT score + verification,
  mint/freeze authority, honeypot flag, holder count + top-10/dev
  concentration, liquidity, FDV vs market cap, top pools, 24h move.
  Outputs a BagWatch risk score (0–100) and verdict
  (SAFE / CAUTION / HIGH RISK / AVOID) with a reason for every point,
  each citing its source API call.
- **`watch <wallet>`** — scores every holding, totals the portfolio and
  its 24h change, adds PnL when available, explains any holding that
  moved ≥25% in 24h (OHLCV candles + news matched by coin id), raises
  alerts for HIGH RISK / AVOID holdings and sharp moves, and saves a
  JSON run plus a static HTML daily brief (`runs/brief.html`).
  `--every N` repeats the loop every N minutes. Telegram
  (`TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID`) or `WEBHOOK_URL` delivery
  is best-effort and never breaks a run.

## How CoinGecko API is used

BagWatch is built on the CoinGecko API — every number in a memo or brief
comes from it, and the memo lists the API calls behind the numbers.

| Need | Endpoint | Plan |
| --- | --- | --- |
| Token info (GT score, authorities, honeypot, holders) | `GET /onchain/networks/solana/tokens/{address}/info` | All |
| Token market data + top pools | `GET /onchain/networks/solana/tokens/{address}?include=top_pools` | All |
| Batch prices (24h change, volume, market cap) | `GET /onchain/simple/networks/solana/token_price/{addresses}` | All |
| Pool candles (move explanations) | `GET /onchain/networks/solana/pools/{pool}/ohlcv/{timeframe}` | All |
| Wallet holdings (top 50 by value) | `GET /onchain/wallets/{address}/balances?networks=solana` | Analyst+ |
| Wallet PnL | `GET /onchain/wallets/{address}/pnl?networks=solana` | Analyst+ |
| Top holders | `GET /onchain/networks/solana/tokens/{address}/top_holders` | Analyst+ |
| News (headline matching) | `GET /news` | Analyst+ |

Analyst+ endpoints degrade gracefully: when they return 401/403/404/429
(Demo mode), BagWatch notes the gap in the output and continues with
what it has — it never crashes and never promises insights it cannot fetch.
Note: the megafilter `no_honeypot` check is not supported on Solana, so
BagWatch checks the token-info honeypot flag plus mint/freeze authority
and holder distribution instead.

## How Solana is used

BagWatch works entirely on Solana data: token mints and wallet addresses
are Solana addresses, prices are quoted per Solana token, pools are Solana
DEX pools (network id `solana`), and native SOL
(`11111111111111111111111111111111`) is treated as the chain's own asset —
safe by construction, no contract risk. No direct Solana RPC is needed:
mint/freeze authority, holders and prices all come from CoinGecko's
onchain data.

## Attribution

Market data: CoinGecko API (coingecko.com). Risk scores and verdicts are
BagWatch's own deterministic calculation from the cited data — not a
CoinGecko field. BagWatch is an independent hackathon project, not
affiliated with CoinGecko or Solana.

## License

MIT — see `LICENSE`.
