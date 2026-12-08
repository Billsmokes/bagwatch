// BagWatch — memo + HTML brief renderers (templated, cited, no LLM).
//
// Every number in the output cites the API call it came from, e.g.
// "[GET /onchain/networks/solana/tokens/{address}/info]". The risk score
// and verdict are BagWatch's own calculation and are labelled as such —
// they are never presented as CoinGecko fields.

import { fmtPct, fmtUsd } from './score.mjs';

export const ATTRIBUTION = 'Market data: CoinGecko API (coingecko.com).';
export const SCORE_NOTE =
  'Risk score and verdict are BagWatch\u2019s own deterministic calculation from the cited data — not a CoinGecko field.';

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function verdictEmoji(v) {
  return { SAFE: '🟢', CAUTION: '🟡', 'HIGH RISK': '🟠', AVOID: '🔴' }[v] || '⚪';
}

/** Plain-text one-token memo (the `check` command output). */
export function renderMemo({ mint, result, mode, calls }) {
  const { score, verdict, reasons, facts } = result;
  const lines = [];
  lines.push(`BagWatch — token due-diligence memo  [mode: ${mode}]`);
  lines.push(`Token: ${facts.name || 'unknown'} (${facts.symbol || '?'})`);
  lines.push(`Mint:  ${mint}`);
  lines.push('');
  lines.push(`${verdictEmoji(verdict)}  VERDICT: ${verdict}  —  BagWatch risk score ${score}/100`);
  lines.push('');
  lines.push('Facts (CoinGecko API):');
  const f = [
    ['Price (USD)', facts.priceUsd !== undefined ? `$${facts.priceUsd}` : 'n/a'],
    ['24h change', facts.change24hPct !== undefined ? `${facts.change24hPct.toFixed(2)}%` : 'n/a'],
    ['FDV', fmtUsd(facts.fdvUsd)],
    ['Market cap', fmtUsd(facts.marketCapUsd)],
    ['Liquidity', fmtUsd(facts.liquidityUsd)],
    ['24h volume', fmtUsd(facts.volume24hUsd)],
    ['GT score', facts.gtScore !== undefined ? `${facts.gtScore.toFixed(1)}/100${facts.gtVerified ? ' (verified)' : ''}` : 'n/a'],
    ['Holders', facts.holdersCount !== undefined ? String(facts.holdersCount) : 'n/a'],
    ['Top 10 holders', fmtPct(facts.top10Pct)],
    ['Dev holding', fmtPct(facts.devHoldingPct)],
    ['Mint authority', facts.mintAuthorityDisabled === undefined ? 'unknown' : facts.mintAuthorityDisabled ? 'disabled (safe)' : 'ENABLED (risk)'],
    ['Freeze authority', facts.freezeAuthorityDisabled === undefined ? 'unknown' : facts.freezeAuthorityDisabled ? 'disabled (safe)' : 'ENABLED (risk)'],
    ['Honeypot flag', facts.isHoneypot === true ? 'YES' : facts.isHoneypot === false ? 'no' : 'unknown'],
    ['Top pool', facts.topPool ? `${facts.topPool.name || facts.topPool.address} (${fmtUsd(facts.topPool.liquidityUsd)})` : 'n/a'],
  ];
  for (const [k, v] of f) lines.push(`  ${k.padEnd(17)} ${v}`);
  lines.push('');
  if (reasons.length) {
    lines.push('Why this score (BagWatch reasons, each with its source):');
    for (const r of reasons) {
      lines.push(`  +${r.points}  ${r.text}  [${r.source}]`);
    }
  } else {
    lines.push('Why this score: no risk factors found in the data above.');
  }
  lines.push('');
  lines.push(ATTRIBUTION);
  lines.push(SCORE_NOTE);
  lines.push(`API calls this run: ${calls.length} (${calls.map((c) => `${c.path} → ${c.status}`).join('; ')})`);
  return lines.join('\n');
}

/** Plain-text wallet watch summary (stdout of the `watch` command). */
export function renderWatchSummary({ wallet, holdings, totalValueUsd, totalChange24hPct, pnl, alerts, mode, calls, degraded }) {
  const lines = [];
  lines.push(`BagWatch — wallet watch  [mode: ${mode}]`);
  lines.push(`Wallet: ${wallet}`);
  lines.push(`Total value: ${fmtUsd(totalValueUsd)}${totalChange24hPct !== undefined ? `  (24h ${totalChange24hPct >= 0 ? '+' : ''}${totalChange24hPct.toFixed(2)}%)` : ''}`);
  if (pnl && !pnl.unavailable) {
    const t = Object.values(pnl.pnl).reduce((s, p) => s + (p.totalUsd || 0), 0);
    lines.push(`Total PnL (tracked tokens): ${t >= 0 ? '+' : ''}${fmtUsd(Math.abs(t)).replace('$', '$')}`);
  }
  lines.push(`Holdings scored: ${holdings.length}`);
  lines.push('');
  for (const h of holdings) {
    lines.push(
      `  ${verdictEmoji(h.verdict)} ${h.symbol || h.mint.slice(0, 8)}  ` +
      `${fmtUsd(h.valueUsd)} (${fmtPct(h.sharePct, 1)} of bag)  ` +
      `score ${h.score}/100 ${h.verdict}` +
      (h.change24hPct !== undefined ? `  24h ${h.change24hPct >= 0 ? '+' : ''}${h.change24hPct.toFixed(1)}%` : ''),
    );
  }
  lines.push('');
  if (alerts.length) {
    lines.push(`ALERTS (${alerts.length}):`);
    for (const a of alerts) lines.push(`  ! ${a}`);
  } else {
    lines.push('ALERTS: none — no holding crossed a risk or move threshold.');
  }
  if (degraded.length) {
    lines.push('');
    lines.push('Degraded (Analyst+ data unavailable in this mode):');
    for (const d of degraded) lines.push(`  - ${d}`);
  }
  lines.push('');
  lines.push(ATTRIBUTION);
  lines.push(SCORE_NOTE);
  lines.push(`API calls this run: ${calls.length}`);
  return lines.join('\n');
}

/** Static HTML daily-brief page, generated from a watch run. */
export function renderBriefHtml({ wallet, generatedAt, holdings, totalValueUsd, totalChange24hPct, pnl, alerts, moves, degraded, mode }) {
  const rows = holdings.map((h) => `
      <tr>
        <td><strong>${esc(h.symbol || h.mint.slice(0, 8))}</strong><br><span class="muted">${esc(h.mint.slice(0, 12))}…</span></td>
        <td class="num">${esc(fmtUsd(h.valueUsd))}</td>
        <td class="num">${esc(fmtPct(h.sharePct, 1))}</td>
        <td class="num">${h.change24hPct !== undefined ? esc(`${h.change24hPct >= 0 ? '+' : ''}${h.change24hPct.toFixed(1)}%`) : 'n/a'}</td>
        <td><span class="badge ${h.verdict.toLowerCase().replace(' ', '-')}">${esc(h.verdict)}</span> ${h.score}/100</td>
        <td>${esc((h.topReasons || []).join('; ') || 'No risk factors found.')}</td>
      </tr>`).join('');

  const moveBlocks = (moves || []).map((m) => `
      <div class="move">
        <h3>${esc(m.symbol || m.mint.slice(0, 8))} — moved ${esc(`${m.movePct >= 0 ? '+' : ''}${m.movePct.toFixed(1)}%`)} in ${m.windowDays} day(s)</h3>
        <p>${esc(m.explanation)}</p>
        ${m.news.length ? `<ul>${m.news.map((n) => `<li><a href="${esc(n.url || '#')}">${esc(n.title)}</a></li>`).join('')}</ul>` : ''}
      </div>`).join('');

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>BagWatch — Daily Brief</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; max-width: 960px; margin: 0 auto; padding: 24px; color: #1a1a1a; background: #fff; }
  h1 { font-size: 28px; margin: 0 0 4px; }
  .muted { color: #666; font-size: 13px; }
  .summary { display: flex; gap: 24px; margin: 20px 0; flex-wrap: wrap; }
  .card { border: 1px solid #ddd; border-radius: 10px; padding: 14px 18px; min-width: 160px; }
  .card .big { font-size: 24px; font-weight: 700; }
  table { width: 100%; border-collapse: collapse; margin: 16px 0; }
  th, td { text-align: left; padding: 9px 8px; border-bottom: 1px solid #eee; vertical-align: top; }
  th { font-size: 12px; text-transform: uppercase; letter-spacing: .04em; color: #666; }
  .num { text-align: right; font-variant-numeric: tabular-nums; }
  .badge { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 12px; font-weight: 700; color: #fff; }
  .badge.safe { background: #16a34a; } .badge.caution { background: #ca8a04; }
  .badge.high-risk { background: #ea580c; } .badge.avoid { background: #dc2626; }
  .alert { background: #fef3c7; border: 1px solid #f59e0b; border-radius: 8px; padding: 10px 14px; margin: 8px 0; }
  .move { border: 1px solid #ddd; border-radius: 8px; padding: 12px 16px; margin: 10px 0; }
  footer { margin-top: 28px; font-size: 12px; color: #666; border-top: 1px solid #eee; padding-top: 12px; }
</style>
</head>
<body>
  <h1>🐶 BagWatch — Daily Brief</h1>
  <p class="muted">Wallet <code>${esc(wallet)}</code> · generated ${esc(generatedAt)} · mode: ${esc(mode)} (Solana)</p>
  <div class="summary">
    <div class="card"><div class="muted">Total value</div><div class="big">${esc(fmtUsd(totalValueUsd))}</div></div>
    <div class="card"><div class="muted">24h change</div><div class="big">${totalChange24hPct !== undefined ? esc(`${totalChange24hPct >= 0 ? '+' : ''}${totalChange24hPct.toFixed(2)}%`) : 'n/a'}</div></div>
    <div class="card"><div class="muted">Holdings scored</div><div class="big">${holdings.length}</div></div>
    <div class="card"><div class="muted">Alerts</div><div class="big">${alerts.length}</div></div>
  </div>
  <h2>Holdings</h2>
  <table>
    <thead><tr><th>Token</th><th class="num">Value</th><th class="num">Share</th><th class="num">24h</th><th>BagWatch verdict</th><th>Top reasons</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="6">No holdings found.</td></tr>'}</tbody>
  </table>
  <h2>Why it moved</h2>
  ${moveBlocks || '<p class="muted">No sharp moves (&gt;25% in 24h) among scored holdings.</p>'}
  <h2>Alerts</h2>
  ${alerts.length ? alerts.map((a) => `<div class="alert">⚠️ ${esc(a)}</div>`).join('') : '<p class="muted">No alerts — no holding crossed a risk or move threshold.</p>'}
  ${degraded.length ? `<h2>Data notes</h2><ul>${degraded.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}
  <footer>
    <p>${esc(ATTRIBUTION)}</p>
    <p>${esc(SCORE_NOTE)}</p>
    <p>BagWatch is an independent hackathon project. It is not affiliated with CoinGecko or Solana.</p>
  </footer>
</body>
</html>`;
}
