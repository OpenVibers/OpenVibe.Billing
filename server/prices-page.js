'use strict';
/**
 * billing.openvibe.network/prices (plan AD.43 §4.2; the owner, 12-08: "every price shows cost, margin and your price",
 * prices locked from the day you join, "small and open, the good guys"): every price OpenVibe charges, in words, read
 * from the price book the ledger charges (ops/price-book.js), with the rule, each price's history, and where the fees
 * on tips and purchases are (/policy). The same list is JSON at /api/v1/prices.
 */
const express = require('express');
const seo = require('openvibe-shared/seo');
const priceBook = require('./ops/price-book');
const promotions = require('./ops/promotions');
const { forAgents, publicSiteUrl } = require('./agent-discovery');
const { createSchedule } = require('./rates');
const { closedNotice } = require('./ops/payments-open');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ICON_URI = 'data:image/svg+xml,' + encodeURIComponent(require('openvibe-shared/app-icon').favicon({ site: 'network' })).replace(/'/g, '%27');

/** What each item is, in plain words (an item without a name here shows its own id). */
const NAMES = {
    'ai.credits': 'AI, model by model',
    'ai.gpu': 'Your own GPU',
    'computer.hour': 'A browser or desktop',
    'membership.plus': 'Plus membership',
    'membership.pro': 'Pro membership',
};
const UNIT = { hour: 'an hour', month: 'a month', day: 'a day', minute: 'a minute' };

/** The price as words: a margin on what it costs us, or a fixed amount per unit (nano-USD). */
function priceWords(p) {
    if (p.kind === 'margin_percent') return `What it costs us, plus ${esc(p.value)} %`;
    if (p.kind === 'unit_price_nano') {
        const usd = Number(p.value) / 1e9;
        const text = usd < 1 ? `${Math.round(usd * 100 * 100) / 100}¢` : `$${usd.toFixed(2).replace(/\.00$/, '')}`;
        return `${text}${p.unit ? ` ${esc(UNIT[p.unit] || `a ${p.unit}`)}` : ''}`;
    }
    return esc(p.value);
}
const day = (iso) => { const t = Date.parse(iso); return Number.isFinite(t) ? new Date(t).toISOString().slice(0, 10) : ''; };

/** A running promotion, in words: what it lowers, by how much, where, and until when (ops/promotions.js). */
function promoRow(p) {
    const where = p.site === '*' ? 'Every site' : `On ${esc(p.site)}`;
    const who = p.audience === 'members' ? ' · members' : p.audience === 'list' ? ' · invited people' : '';
    return `<tr><th scope="row">${esc(p.title)}</th><td>${esc(p.percent_off)} % off</td><td>${esc(NAMES[p.item] || p.item)} · ${where}${who}</td><td>until ${esc(day(p.ends_at))}</td></tr>`;
}

function renderPrices({ rule, current, history, promotions = [] }, { baseUrl = 'https://billing.openvibe.network', bitsPerUsd = 100, vibesScale = 0, notice = '' } = {}) {
    // The $1 figure is creator-side value at the effective rate and scale (the /api/v1/rates rule):
    // bitsPerUsd bits are $1 of creator value, read at vibesScale (100 at scale 0, 1.00 at par scale 2).
    const perUsd = Number(bitsPerUsd) > 0 ? Number(bitsPerUsd) : 100;
    const scale = Math.max(0, Math.trunc(Number(vibesScale) || 0));
    const vibesPerDollar = (perUsd / 10 ** scale).toFixed(scale);
    const rows = current.map((p) => `<tr><th scope="row">${esc(NAMES[p.item] || p.item)}</th><td>${priceWords(p)}</td><td>${esc(p.note || '')}</td><td>${esc(day(p.effective_from))}</td></tr>`).join('');
    // history is { item: [versions] } (ops/price-book.js): every version that is not the one in force now.
    const all = Array.isArray(history) ? history : Object.values(history || {}).flat();
    const older = all.filter((h) => h && !current.some((c) => c.item === h.item && c.effective_from === h.effective_from));
    const base = String(baseUrl).replace(/\/$/, '');
    const site = publicSiteUrl(base);
    const pricesDescription = "OpenVibe's own prices: what they cost us, our margin and your price. Tips, purchases, cashouts and refunds follow the billing policy.";
    const jsonLd = [
        seo.jsonLd.website({ name: 'OpenVibe Billing', url: site, description: pricesDescription }),
        seo.jsonLd.webPage({ name: 'OpenVibe Prices: Plans, Fees and Rates', url: `${base}/prices`, description: pricesDescription, siteUrl: site }),
        seo.jsonLd.organization(),
    ];
    const past = older.length ? `<h2>Before</h2><div class="card scroll" tabindex="0"><table><thead><tr><th>Item</th><th>Price</th><th>From</th></tr></thead><tbody>${older.map((h) => `<tr><td>${esc(NAMES[h.item] || h.item)}</td><td>${priceWords(h)}</td><td>${esc(day(h.effective_from))}</td></tr>`).join('')}</tbody></table></div>` : '';
    return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>OpenVibe Prices: Plans, Fees and Rates</title>
<meta name="description" content="${esc(pricesDescription)}">
<meta property="og:title" content="OpenVibe Prices: Plans, Fees and Rates">
<meta property="og:description" content="${esc(pricesDescription)}">
<meta property="og:type" content="website">
<meta name="twitter:card" content="summary">
<meta name="twitter:title" content="OpenVibe Prices: Plans, Fees and Rates">
<meta name="twitter:description" content="${esc(pricesDescription)}">
<link rel="canonical" href="${esc(base)}/prices">
${jsonLd.map(seo.jsonLdTag).join('\n')}
<link rel="icon" type="image/svg+xml" href="${ICON_URI}">
<link rel="alternate" type="application/json" href="/api/v1/prices">
<style>
:root{color-scheme:light dark;--bg:#f6f7fb;--fg:#141824;--muted:#555d70;--card:#fff;--line:#dde1ea;--accent:#3d63dd}
@media (prefers-color-scheme:dark){:root{--bg:#0b0e16;--fg:#e8ebf3;--muted:#a3abbd;--card:#141925;--line:#262d3d;--accent:#7b9bff}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
main{max-width:860px;margin:0 auto;padding:32px 16px 64px}h1{font-size:1.9rem;line-height:1.2;margin:0 0 6px}h2{font-size:1.2rem;margin:34px 0 8px}
p,li{color:var(--muted)}strong{color:var(--fg)}a{color:var(--accent)}.lead{font-size:1.05rem}.meta{font-size:.85rem}
.rule{background:var(--card);border:1px solid var(--line);border-left:4px solid var(--accent);border-radius:12px;padding:12px 16px;color:var(--fg)}
.card{background:var(--card);border:1px solid var(--line);border-radius:12px;padding:4px 16px;margin:12px 0}
.scroll{overflow-x:auto}.scroll:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
table{width:100%;border-collapse:collapse;font-size:.95rem}th,td{text-align:left;padding:10px 8px;border-bottom:1px solid var(--line);vertical-align:top}
thead th{color:var(--fg);font-weight:600}tbody th{color:var(--fg);font-weight:600;white-space:nowrap}tr:last-child td,tr:last-child th{border-bottom:0}
td:nth-child(2){white-space:nowrap;color:var(--fg)}td{color:var(--muted)}
@media (max-width:620px){thead{display:none}table,tbody,tr,th,td{display:block;width:100%}tr{padding:10px 0;border-bottom:1px solid var(--line)}tbody th,td{border:0;padding:2px 0}td:nth-child(2){font-weight:600}}
</style></head><body><main>
${notice}
<h1>Prices</h1>
<p class="lead">OpenVibe's own charges: what they cost us, our margin and your price, read from the price book the ledger charges.</p>
<p class="rule">${esc(rule)}</p>
<h2>Now</h2>
<div class="card scroll" tabindex="0"><table><thead><tr><th>Item</th><th>Price</th><th>What it covers</th><th>Since</th></tr></thead><tbody>${rows || '<tr><td colspan="4">No prices are set.</td></tr>'}</tbody></table></div>
${promotions.length ? `<h2>Promotions now</h2>
<p>Extra, for a while: each one has an end, shows as its own line on your receipt, and never raises a price.</p>
<div class="card scroll" tabindex="0"><table><thead><tr><th>Promotion</th><th>Off</th><th>On</th><th>Ends</th></tr></thead><tbody>${promotions.map(promoRow).join('')}</tbody></table></div>` : ''}
${past}
<h2>Tips, purchases, cashouts and refunds</h2>
<p>What you pay for Vibes, what creators receive from tips and subscriptions, and how cashouts and refunds work are on <a href="/policy">the billing policy</a>. ${vibesPerDollar} Vibes is $1 of creator-side value.</p>
<p class="meta">Machine-readable: <a href="/api/v1/prices">/api/v1/prices</a>. A change is announced before it applies, and never raises a price you already have.</p>
${forAgents()}
</main></body></html>`;
}

// /prices freshness never crosses a scheduled rate switch: a response cached
// before the boundary must not still be fresh after it (the figure changes at
// the switch). Before the switch, max-age ends at the boundary; at/after it,
// the normal 300 s applies to the new figure.
function pricesMaxAge(config = {}, nowMs = Date.now()) {
    const from = config.ratesNext?.from;
    if (!Number.isFinite(from)) return 300;
    const secs = Math.floor((from - nowMs) / 1000);
    if (secs < 0) return 300; // switch already in force: fresh page, normal freshness
    return Math.min(300, secs);
}

function pricesRouter({ db, now = () => Date.now(), config = {} }) {
    const r = express.Router();
    r.get('/prices', async (req, res, next) => {
        try {
            const data = { rule: priceBook.RULE, current: await priceBook.current(db, now()), history: await priceBook.history(db), promotions: await promotions.running(db, now()) };
            res.setHeader('Cache-Control', `public, max-age=${pricesMaxAge(config, now())}`);
            // The effective rate and scale in force (scheduled rates once their day has come), as /api/v1/rates computes them.
            const rt = config.rates ? createSchedule(config.rates, config.ratesNext, now) : {};
            res.type('html').send(renderPrices(data, { baseUrl: config.baseUrl, bitsPerUsd: rt.bitsPerUsd, vibesScale: rt.vibesScale, notice: closedNotice(config) }));
        } catch (err) { next(err); }
    });
    return r;
}

module.exports = { pricesRouter, renderPrices, priceWords, pricesMaxAge };
