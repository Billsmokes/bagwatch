// BagWatch — deterministic risk scorer (our own calculation).
//
// The score is BagWatch's own work, NOT a CoinGecko field. It turns the
// facts a token-info / token response already contains into a 0–100 risk
// score plus a verdict and a list of reasons, each reason citing the exact
// number and the API call it came from. No randomness, no clock, no LLM:
// the same inputs always give the same score.
//
// Verdicts:  0–24 SAFE · 25–49 CAUTION · 50–74 HIGH RISK · 75–100 AVOID
// An is_honeypot flag forces AVOID (score 100) no matter what else holds.

export const VERDICTS = [
  { max: 24, label: 'SAFE' },
  { max: 49, label: 'CAUTION' },
  { max: 74, label: 'HIGH RISK' },
  { max: 100, label: 'AVOID' },
];

export function verdictFor(score) {
  return VERDICTS.find((v) => score <= v.max).label;
}

const INFO_SRC = 'GET /onchain/networks/solana/tokens/{address}/info';
const TOKEN_SRC = 'GET /onchain/networks/solana/tokens/{address}?include=top_pools';
const PRICE_SRC = 'GET /onchain/simple/networks/solana/token_price/{addresses}';

function fmtUsd(n) {
  if (n === undefined) return 'n/a';
  if (n >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `$${(n / 1e3).toFixed(1)}k`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  return `$${Number(n).toPrecision(4)}`; // tiny prices (memecoins): $0.00001234
}

function fmtPct(n, digits = 1) {
  return n === undefined ? 'n/a' : `${n.toFixed(digits)}%`;
}

/**
 * Score one token. Inputs are the normalized facts from lib/coingecko.mjs.
 * Returns { score, verdict, reasons, facts } where reasons is an array of
 * { points, text, source } and facts is the compact fact sheet for the memo.
 */
export function scoreToken({ info, token, price }) {
  const reasons = [];
  let score = 0;
  const add = (points, text, source) => {
    if (points > 0) {
      score += points;
      reasons.push({ points, text, source });
    }
  };

  // --- hard fail: honeypot -------------------------------------------------
  if (info?.isHoneypot === true) {
    return {
      score: 100,
      verdict: 'AVOID',
      reasons: [{
        points: 100,
        text: 'Flagged as a honeypot by CoinGecko token info — sells may be blocked.',
        source: INFO_SRC,
      }],
      facts: factsOf(info, token, price),
    };
  }

  // --- GeckoTerminal score --------------------------------------------------
  if (info?.gtScore !== undefined) {
    if (info.gtScore < 30) add(25, `GT score ${info.gtScore.toFixed(1)}/100 — very low trust score.`, INFO_SRC);
    else if (info.gtScore < 50) add(15, `GT score ${info.gtScore.toFixed(1)}/100 — below-average trust score.`, INFO_SRC);
    else if (info.gtScore < 70) add(5, `GT score ${info.gtScore.toFixed(1)}/100 — middling trust score.`, INFO_SRC);
  } else {
    add(10, 'No GT score available — CoinGecko has not scored this token.', INFO_SRC);
  }
  if (info?.gtVerified === false) {
    add(5, 'Not GT-verified — token has not passed CoinGecko verification.', INFO_SRC);
  }

  // --- mint / freeze authority ----------------------------------------------
  if (info?.mintAuthorityDisabled === false) {
    add(20, 'Mint authority is still enabled — new supply can be created at will.', INFO_SRC);
  } else if (info?.mintAuthorityDisabled === undefined) {
    add(5, 'Mint authority status unknown.', INFO_SRC);
  }
  if (info?.freezeAuthorityDisabled === false) {
    add(15, 'Freeze authority is still enabled — holders can be frozen.', INFO_SRC);
  } else if (info?.freezeAuthorityDisabled === undefined) {
    add(5, 'Freeze authority status unknown.', INFO_SRC);
  }

  // --- holder concentration ---------------------------------------------------
  if (info?.top10Pct !== undefined) {
    if (info.top10Pct > 50) add(20, `Top 10 holders own ${fmtPct(info.top10Pct)} of supply — extreme concentration.`, INFO_SRC);
    else if (info.top10Pct > 30) add(12, `Top 10 holders own ${fmtPct(info.top10Pct)} of supply — high concentration.`, INFO_SRC);
    else if (info.top10Pct > 15) add(6, `Top 10 holders own ${fmtPct(info.top10Pct)} of supply.`, INFO_SRC);
  } else {
    add(8, 'Holder distribution unknown — cannot check concentration.', INFO_SRC);
  }
  if (info?.devHoldingPct !== undefined && info.devHoldingPct > 5) {
    if (info.devHoldingPct > 20) add(15, `Developer holds ${fmtPct(info.devHoldingPct)} of supply.`, INFO_SRC);
    else if (info.devHoldingPct > 10) add(8, `Developer holds ${fmtPct(info.devHoldingPct)} of supply.`, INFO_SRC);
    else add(3, `Developer holds ${fmtPct(info.devHoldingPct)} of supply.`, INFO_SRC);
  }
  if (info?.holdersCount !== undefined) {
    if (info.holdersCount < 100) add(12, `Only ${info.holdersCount} holders — very thin holder base.`, INFO_SRC);
    else if (info.holdersCount < 1000) add(6, `Only ${info.holdersCount} holders.`, INFO_SRC);
  } else {
    add(5, 'Holder count unknown.', INFO_SRC);
  }

  // --- liquidity / market -----------------------------------------------------
  const liq = token?.liquidityUsd;
  if (liq !== undefined) {
    if (liq < 10_000) add(15, `Total liquidity ${fmtUsd(liq)} — too thin to exit safely.`, TOKEN_SRC);
    else if (liq < 100_000) add(8, `Total liquidity ${fmtUsd(liq)} — thin.`, TOKEN_SRC);
    else if (liq < 1_000_000) add(3, `Total liquidity ${fmtUsd(liq)}.`, TOKEN_SRC);
  } else {
    add(8, 'Liquidity unknown.', TOKEN_SRC);
  }
  const vol = token?.volume24hUsd ?? price?.volume24hUsd;
  if (vol !== undefined && vol < 1_000) {
    add(5, `24h volume ${fmtUsd(vol)} — almost no trading activity.`, TOKEN_SRC);
  }
  const fdv = token?.fdvUsd;
  const mcap = token?.marketCapUsd;
  if (fdv !== undefined && mcap !== undefined && mcap > 0 && fdv / mcap > 5) {
    add(8, `FDV ${fmtUsd(fdv)} is ${(fdv / mcap).toFixed(1)}x market cap ${fmtUsd(mcap)} — heavy future dilution.`, TOKEN_SRC);
  } else if (fdv !== undefined && mcap !== undefined && mcap > 0 && fdv / mcap > 2) {
    add(3, `FDV ${fmtUsd(fdv)} is ${(fdv / mcap).toFixed(1)}x market cap ${fmtUsd(mcap)}.`, TOKEN_SRC);
  }
  if (token?.topPools?.length) {
    const top = token.topPools[0];
    // Only when the figures are consistent: a top pool cannot hold more than
    // the token total. A top-pool figure above the total means the two numbers
    // measure different scopes — do not score that as concentration.
    if (liq && top.liquidityUsd && top.liquidityUsd <= liq && top.liquidityUsd / liq > 0.9) {
      add(3, `One pool holds ${fmtPct(Math.min(100, (top.liquidityUsd / liq) * 100), 0)} of all liquidity — single-pool dependence.`, TOKEN_SRC);
    }
  }

  // --- volatility flag (informational, small weight) ---------------------------
  const chg = token?.priceChange24hPct ?? price?.change24hPct;
  if (chg !== undefined && Math.abs(chg) > 50) {
    add(5, `24h price move ${chg > 0 ? '+' : ''}${chg.toFixed(1)}% — extreme volatility.`, PRICE_SRC);
  }

  score = Math.max(0, Math.min(100, Math.round(score)));
  reasons.sort((a, b) => b.points - a.points);
  return { score, verdict: verdictFor(score), reasons, facts: factsOf(info, token, price) };
}

function factsOf(info, token, price) {
  return {
    name: info?.name || token?.name,
    symbol: info?.symbol || token?.symbol,
    mint: info?.mint || token?.mint,
    coingeckoCoinId: info?.coingeckoCoinId,
    priceUsd: token?.priceUsd ?? price?.priceUsd,
    change24hPct: token?.priceChange24hPct ?? price?.change24hPct,
    fdvUsd: token?.fdvUsd,
    marketCapUsd: token?.marketCapUsd,
    liquidityUsd: token?.liquidityUsd,
    volume24hUsd: token?.volume24hUsd ?? price?.volume24hUsd,
    gtScore: info?.gtScore,
    gtVerified: info?.gtVerified,
    holdersCount: info?.holdersCount,
    top10Pct: info?.top10Pct,
    devHoldingPct: info?.devHoldingPct,
    mintAuthorityDisabled: info?.mintAuthorityDisabled,
    freezeAuthorityDisabled: info?.freezeAuthorityDisabled,
    isHoneypot: info?.isHoneypot,
    topPool: token?.topPools?.[0],
    poolCount: token?.topPools?.length || 0,
  };
}

/**
 * Explain a sharp move from OHLCV candles + optional news items.
 * Returns { movePct, direction, windowDays, explanation, news }.
 * Purely descriptive — it reports what the data shows, never invents a cause.
 */
export function explainMove({ candles, change24hPct, newsItems = [], coingeckoCoinId }) {
  if (!candles?.length) {
    return {
      movePct: change24hPct,
      direction: change24hPct >= 0 ? 'up' : 'down',
      windowDays: 1,
      explanation: 'No candle data available to explain the move.',
      news: [],
    };
  }
  const first = candles[0].c;
  const last = candles[candles.length - 1].c;
  const movePct = first > 0 ? ((last - first) / first) * 100 : 0;
  const peak = Math.max(...candles.map((c) => c.h));
  const trough = Math.min(...candles.map((c) => c.l));
  const swingPct = trough > 0 ? ((peak - trough) / trough) * 100 : 0;
  const vols = candles.map((c) => c.v);
  const avgVol = vols.reduce((s, v) => s + v, 0) / vols.length;
  const lastVol = vols[vols.length - 1];
  const volSpike = avgVol > 0 ? lastVol / avgVol : 0;

  const parts = [];
  parts.push(
    `Price moved ${movePct >= 0 ? '+' : ''}${movePct.toFixed(1)}% over ${candles.length} day(s) ` +
    `(range ${fmtUsd(trough)}–${fmtUsd(peak)}, ${swingPct.toFixed(0)}% swing).`,
  );
  if (volSpike >= 2) parts.push(`Latest-day volume was ${volSpike.toFixed(1)}x the ${candles.length}-day average — unusual activity.`);
  else parts.push(`Volume stayed near its ${candles.length}-day average (latest ${volSpike.toFixed(1)}x).`);

  const matched = (newsItems || []).filter(
    (n) => coingeckoCoinId && (n.relatedCoinIds || []).includes(coingeckoCoinId),
  ).slice(0, 3);
  if (matched.length) {
    parts.push(`${matched.length} news item(s) mention this coin in the same window — see below.`);
  } else if (newsItems.length) {
    parts.push('No news item in the latest feed mentions this coin — the move has no public headline attached.');
  } else {
    parts.push('News feed unavailable in this mode — no headline check possible.');
  }
  return {
    movePct,
    direction: movePct >= 0 ? 'up' : 'down',
    windowDays: candles.length,
    explanation: parts.join(' '),
    news: matched,
  };
}

export { fmtUsd, fmtPct };
