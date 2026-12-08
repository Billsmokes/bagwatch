// BagWatch — CoinGecko API client (plain REST, built-in fetch only).
//
// Two modes, same code path:
//   * Demo  — base https://api.coingecko.com/api/v3, no key needed for
//             "All"-plan endpoints (rate-limited). Used until the
//             hackathon Analyst key arrives.
//   * Pro   — base https://pro-api.coingecko.com/api/v3 with
//             COINGECKO_API_KEY (header x-cg-pro-api-key). Unlocks the
//             Analyst+ endpoints (wallet balances/PnL, top holders, news,
//             insights, megafilter).
// Analyst+ endpoints degrade gracefully: a 401/403/404/429 on one of them
// returns { unavailable: true, status } instead of throwing, so the agent
// never crashes on missing plan access. "All"-plan endpoints throw on
// failure (they are the core of every memo).

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, '..');

/** Minimal .env loader (no dependencies). Never overwrites real env vars. */
export function loadEnv() {
  const envFile = join(ROOT, '.env');
  if (!existsSync(envFile)) return;
  for (const line of readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/);
    if (!m || process.env[m[1]] !== undefined) continue;
    let v = m[2].trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
      v = v.slice(1, -1);
    }
    process.env[m[1]] = v;
  }
}

export function config() {
  loadEnv();
  const base = (process.env.COINGECKO_BASE_URL || 'https://api.coingecko.com/api/v3').replace(/\/$/, '');
  const key = process.env.COINGECKO_API_KEY || '';
  const isPro = base.includes('pro-api.coingecko.com');
  return {
    base,
    key,
    isPro,
    mode: isPro ? 'pro' : 'demo',
    // Demo plan is heavily rate-limited; keep a polite gap between calls.
    minGapMs: Number(process.env.COINGECKO_MIN_GAP_MS || (isPro ? 200 : 1200)),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class CoinGecko {
  constructor(cfg = config()) {
    this.cfg = cfg;
    this.lastCallAt = 0;
    this.calls = []; // every request, for the memo's citation trail
  }

  keyHeader() {
    if (!this.cfg.key) return {};
    return this.cfg.isPro
      ? { 'x-cg-pro-api-key': this.cfg.key }
      : { 'x-cg-demo-api-key': this.cfg.key };
  }

  async get(path, { analyst = false } = {}) {
    await this.throttle();
    const url = `${this.cfg.base}${path}`;
    const res = await fetch(url, { headers: { Accept: 'application/json', ...this.keyHeader() } });
    this.calls.push({ path, status: res.status, at: new Date().toISOString() });
    if (!res.ok) {
      // Plan-gated endpoints: degrade, don't crash.
      if (analyst && [401, 403, 404, 429].includes(res.status)) {
        return { unavailable: true, status: res.status, endpoint: path };
      }
      // Core endpoints: one retry after a short pause (demo rate limits).
      if (res.status === 429) {
        await sleep(5000);
        return this.get(path, { analyst });
      }
      const body = await res.text().catch(() => '');
      const err = new Error(`CoinGecko ${res.status} on ${path}: ${body.slice(0, 200)}`);
      err.status = res.status;
      err.endpoint = path;
      throw err;
    }
    return res.json();
  }

  async throttle() {
    const now = Date.now();
    const wait = this.cfg.minGapMs - (now - this.lastCallAt);
    if (wait > 0) await sleep(wait);
    this.lastCallAt = Date.now();
  }

  // ---- "All"-plan endpoints (work on the free Demo API) ----

  /** Token info: GT score, authorities, honeypot flag, holder distribution. */
  tokenInfo(mint) {
    return this.get(`/onchain/networks/solana/tokens/${mint}/info`);
  }

  /** Token market data + top pools. */
  token(mint) {
    return this.get(`/onchain/networks/solana/tokens/${mint}?include=top_pools`);
  }

  /** Batch prices for many mints in one call. */
  tokenPrice(mints) {
    const list = mints.join(',');
    return this.get(
      `/onchain/simple/networks/solana/token_price/${encodeURIComponent(list)}` +
        '?include_24hr_change=true&include_24hr_vol=true&include_market_cap=true',
    );
  }

  /** Pool candles: [timestamp, open, high, low, close, volume] rows. */
  poolOhlcv(pool, timeframe = 'day', limit = 30) {
    return this.get(
      `/onchain/networks/solana/pools/${pool}/ohlcv/${timeframe}?aggregate=1&limit=${limit}`,
    );
  }

  /** Price history for a CoinGecko coin id (used for "why did it move"). */
  marketChart(coinId, days = 7) {
    return this.get(`/coins/${coinId}/market_chart?vs_currency=usd&days=${days}`);
  }

  // ---- Analyst+ endpoints (degrade gracefully in Demo mode) ----

  /** Wallet holdings, top 50 by value. Native SOL mint is the system program id. */
  walletBalances(wallet) {
    return this.get(`/onchain/wallets/${wallet}/balances?networks=solana`, { analyst: true });
  }

  /** Wallet realized + unrealized PnL per token. */
  walletPnl(wallet) {
    return this.get(`/onchain/wallets/${wallet}/pnl?networks=solana`, { analyst: true });
  }

  /** Top holders of a token. */
  topHolders(mint) {
    return this.get(`/onchain/networks/solana/tokens/${mint}/top_holders`, { analyst: true });
  }

  /** News items (match related_coin_ids to holdings). */
  news() {
    return this.get('/news', { analyst: true });
  }

  /** AI Coin Insights (plan access unsettled — always degrade, never promise). */
  insights() {
    return this.get('/insights', { analyst: true });
  }

  /** Screen pools. NOTE: megafilter `no_honeypot` is NOT supported on Solana. */
  megafilter(params = '') {
    return this.get(`/onchain/pools/megafilter${params}`, { analyst: true });
  }
}

// ---- Response normalizers (defensive: field names vary across plans) ----

/** Try candidate paths on an object, return the first defined value. */
export function pick(obj, paths) {
  for (const p of paths) {
    const v = p.split('.').reduce((o, k) => (o && o[k] !== undefined ? o[k] : undefined), obj);
    if (v !== undefined && v !== null) return v;
  }
  return undefined;
}

export function num(v) {
  if (v === undefined || v === null || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

const SOL_MINT = '11111111111111111111111111111111';

/** Normalize a token-info response into a flat fact object. */
export function normalizeTokenInfo(raw, mint) {
  const a = raw?.data?.attributes || raw?.attributes || {};
  const dist = a.holders_distribution || a.holder_distribution || a.distribution || {};
  const mintAuth = pick(a, ['mint_authority', 'mintAuthority']);
  const freezeAuth = pick(a, ['freeze_authority', 'freezeAuthority']);
  const authOff = (v) => v === null || v === undefined || v === '' || v === 'disabled' || v === false;
  // is_honeypot may come back as the string "unknown" — only a real boolean counts.
  const asBool = (v) => (v === true || v === 'true' ? true : v === false || v === 'false' ? false : undefined);
  return {
    mint,
    name: a.name,
    symbol: a.symbol,
    imageUrl: a.image_url,
    coingeckoCoinId: a.coingecko_coin_id,
    decimals: num(a.decimals),
    gtScore: num(pick(a, ['gt_score', 'gtScore'])),
    gtVerified: pick(a, ['gt_verified', 'gtVerified']),
    isHoneypot: asBool(pick(a, ['is_honeypot', 'isHoneypot'])),
    mintAuthorityDisabled: mintAuth === undefined ? undefined : authOff(mintAuth),
    freezeAuthorityDisabled: freezeAuth === undefined ? undefined : authOff(freezeAuth),
    holdersCount: num(pick(a, ['holders_count', 'holders', 'holder_count'])),
    top10Pct: num(pick(a, ['top_10', 'top10_pct', 'top_10_holders_pct'])) ?? num(dist.top_10),
    top1120Pct: num(pick(a, ['11_20', 'top_11_20_pct'])) ?? num(dist['11_20']),
    top2140Pct: num(pick(a, ['21_40', 'top_21_40_pct'])) ?? num(dist['21_40']),
    restPct: num(pick(a, ['rest', 'rest_pct'])) ?? num(dist.rest),
    devHoldingPct: num(pick(a, ['developer_holding_pct', 'dev_holding_pct', 'creator_holding_pct', 'developer_holding'])),
    developerAddress: pick(a, ['developer_address', 'developer', 'creator_address']),
    launchpad: pick(a, ['launchpad', 'launchpad_name']),
    totalSupply: num(a.total_supply),
    raw: a,
  };
}

/** Normalize a token (market data + top pools) response. */
export function normalizeToken(raw, mint) {
  const a = raw?.data?.attributes || raw?.attributes || {};
  const pools = [];
  const rel = raw?.data?.relationships?.top_pools?.data || [];
  const included = raw?.included || [];
  for (const ref of rel) {
    const inc = included.find((x) => x.id === ref.id);
    const pa = inc?.attributes || {};
    pools.push({
      address: pa.address || ref.id,
      name: pa.name,
      liquidityUsd: num(pa.reserve_in_usd),
      volume24hUsd: num(pa.volume_usd?.h24 ?? pa.volume_usd),
      createdAt: pa.pool_created_at,
    });
  }
  const vol = a.volume_usd || {};
  return {
    mint,
    name: a.name,
    symbol: a.symbol,
    priceUsd: num(a.price_usd),
    priceChange24hPct: num(pick(a, ['price_change_percentage', 'price_change_24h', 'price_change_percentage_24h'])) ??
      num(a.price_change_percentage?.h24),
    fdvUsd: num(a.fdv_usd),
    marketCapUsd: num(a.market_cap_usd),
    liquidityUsd: num(a.total_reserve_in_usd),
    volume24hUsd: num(vol.h24 ?? a.volume_usd),
    topPools: pools.sort((x, y) => (y.liquidityUsd || 0) - (x.liquidityUsd || 0)),
  };
}

/** Normalize the simple token_price response into { mint: { priceUsd, ... } }. */
export function normalizeTokenPrice(raw) {
  const attrs = raw?.data?.attributes || {};
  const map = attrs.token_prices || raw?.token_prices || {};
  const mcaps = attrs.market_cap_usd || {};
  const vols = attrs.h24_volume_usd || {};
  const out = {};
  for (const [mint, v] of Object.entries(map)) {
    // Live shape: token_prices is { mint: "price-string" } with market cap
    // and 24h volume in sibling maps. Older shape: { mint: { price_usd, ... } }.
    if (typeof v === 'string' || typeof v === 'number') {
      out[mint] = {
        priceUsd: num(v),
        change24hPct: undefined,
        volume24hUsd: num(vols[mint]),
        marketCapUsd: num(mcaps[mint]),
      };
    } else {
      out[mint] = {
        priceUsd: num(v.price_usd),
        change24hPct: num(pick(v, ['price_change_24h', 'usd_24h_change'])),
        volume24hUsd: num(pick(v, ['volume_24h_usd', 'usd_24h_vol'])) ?? num(vols[mint]),
        marketCapUsd: num(pick(v, ['market_cap_usd', 'usd_market_cap'])) ?? num(mcaps[mint]),
      };
    }
  }
  return out;
}

/** Normalize a wallet-balances response into holdings [{ mint, symbol, name, balance, valueUsd, priceUsd, change24hPct }]. */
export function normalizeWalletBalances(raw) {
  if (!raw || raw.unavailable) return { unavailable: true, status: raw?.status, holdings: [] };
  const rows = raw?.data || [];
  const holdings = rows.map((row) => {
    const a = row.attributes || {};
    const tok = a.token || {};
    return {
      mint: tok.address || row.id,
      symbol: tok.symbol,
      name: tok.name,
      decimals: num(tok.decimals),
      balance: num(pick(a, ['balance', 'quantity'])),
      valueUsd: num(pick(a, ['value_usd', 'estimated_value_usd'])),
      priceUsd: num(pick(tok, ['price_usd'])),
      change24hPct: num(pick(a, ['price_change_24h_pct', 'price_change_percentage_24h'])),
      isNativeSol: (tok.address || row.id) === SOL_MINT,
    };
  }).filter((h) => h.mint && (h.valueUsd === undefined || h.valueUsd > 0));
  holdings.sort((x, y) => (y.valueUsd || 0) - (x.valueUsd || 0));
  return { unavailable: false, holdings };
}

/** Normalize a wallet-PnL response into { mint: { realizedUsd, unrealizedUsd, totalUsd } }. */
export function normalizeWalletPnl(raw) {
  if (!raw || raw.unavailable) return { unavailable: true, status: raw?.status, pnl: {} };
  const out = {};
  for (const row of raw?.data || []) {
    const a = row.attributes || {};
    const mint = a.token_address || a.token?.address || row.id;
    if (!mint) continue;
    out[mint] = {
      realizedUsd: num(pick(a, ['realized_pnl_usd', 'realized_pnl'])),
      unrealizedUsd: num(pick(a, ['unrealized_pnl_usd', 'unrealized_pnl'])),
      totalUsd: num(pick(a, ['total_pnl_usd', 'pnl_usd'])),
    };
  }
  return { unavailable: false, pnl: out };
}

/** Normalize OHLCV rows into [{ t, o, h, l, c, v }]. */
export function normalizeOhlcv(raw) {
  const list = raw?.data?.attributes?.ohlcv_list || [];
  return list.map((r) => ({
    t: r[0] * 1000,
    o: Number(r[1]),
    h: Number(r[2]),
    l: Number(r[3]),
    c: Number(r[4]),
    v: Number(r[5]),
  })).filter((r) => Number.isFinite(r.c));
}

/** Normalize news/insights into [{ title, description, publishedAt, relatedCoinIds }]. */
export function normalizeNews(raw) {
  if (!raw || raw.unavailable) return { unavailable: true, status: raw?.status, items: [] };
  const items = (raw?.data || []).map((row) => {
    const a = row.attributes || {};
    return {
      title: a.title,
      description: a.description,
      publishedAt: a.published_at,
      relatedCoinIds: a.related_coin_ids || a.coin_ids || [],
      url: a.url,
    };
  });
  return { unavailable: false, items };
}

export { SOL_MINT };
