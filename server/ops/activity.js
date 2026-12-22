'use strict';

/**
 * A person's own activity (D12, Network's /wallet): one row per currency part of every journal transaction that
 * touched their Balance (`usd_credit`, user:<usr_id>) or their spendable Vibes (`user_credit`). A transaction that
 * moved both (Get Vibes with Balance) has two rows with the same id, so the wallet can group them.
 *
 * Each row is the public words (openvibe-contracts billing.money-reason@1): `label` is the phrase without the
 * amount ("for a tip to Alice"), `subject` is the thing it was for with its own name and address, and
 * `reason_key` is the ledger's own key for support. Only the verified public creator link carries a recipient id;
 * no email or project secret is in a row. Balance amounts are signed nano-USD decimal strings; Vibes are whole integers.
 */
const { ids: subjectIds } = require('openvibe-contracts');
const { fail, userSubject } = require('./common');
const money = require('../money/reasons');

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const PROVIDERS = { stripe: 'Stripe', paypal: 'PayPal', nowpayments: 'NOWPayments', powerchat: 'PowerChat' };
const APP_NAME_MAX = 80;

function parseJson(v) {
    if (v == null) return {};
    if (typeof v === 'object') return v;
    try { return JSON.parse(v) || {}; } catch { return {}; }
}

function titleCase(s) {
    return String(s || '').replace(/[_-]+/g, ' ').replace(/\b[a-z]/g, (c) => c.toUpperCase()).trim();
}

/** The model in a settlement attempt's deployment_id: "<provider>:<model>". */
function modelOf(attempt) {
    if (!attempt || typeof attempt.deployment_id !== 'string') return null;
    const i = attempt.deployment_id.indexOf(':');
    const model = i >= 0 ? attempt.deployment_id.slice(i + 1) : '';
    return model ? model.slice(0, 120) : null;
}

/** The reason key this journal row means: Billing's type, refined by the metadata that separates its shapes. */
function keyOf(t, m) {
    if (t.type === 'credit' && m.credit === 'settle') return 'credit:settle';
    if (t.type === 'credit' && m.credit === 'topup') return 'credit:topup';
    if (t.type === 'credit' && m.credit === 'vibes_fund') return 'credit:vibes_fund';
    if (t.type === 'credit' && m.credit === 'vibes_sweep') return 'credit:vibes_sweep';
    if (t.type === 'purchase' && m.balance === 'vibes_from_balance') return 'purchase:vibes_from_balance';
    if (t.type === 'purchase' && m.store_purchase) return 'purchase:store';
    if (t.type === 'purchase' && (m.vibes_charge || m.vibes_charge_id || m.charge === 'vibes_pay' || m.app_name)) return 'purchase:app';
    if (t.type === 'purchase') return 'purchase:vibes';
    return String(t.type || '');
}

function appNameOf(m) {
    const app = m.app_name || (m.app && typeof m.app === 'object' ? m.app.name : null) || (m.app && typeof m.app !== 'object' ? m.app : null);
    return app ? String(app).slice(0, APP_NAME_MAX) : null;
}

const CREATOR_TYPES = new Set(['donation', 'subscription', 'subscription_share']);

// Both wallet readers resolve the ledger recipient, never a name from metadata.
// A missing directory or an unbound legacy row must not hide the movement.
async function creatorProfiles(ctx, rows) {
    const targets = new Set();
    for (const row of rows) {
        if (CREATOR_TYPES.has(row.type) && subjectIds.isSubjectId('user', row.to_subject)) targets.add(row.to_subject);
    }
    if (targets.size && typeof ctx.network?.profiles === 'function') {
        try {
            const names = await ctx.network.profiles([...targets]);
            if (names instanceof Map) return names;
        } catch { /* neutral, unlinked wording */ }
    }
    return new Map();
}

function labelFor(t, { settlement, projectName, creator }) {
    const m = parseJson(t.metadata);
    const key = keyOf(t, m);
    let subject = null;
    let detail = '';
    if (key === 'credit:settle') {
        const attempts = settlement && Array.isArray(settlement.attempts) ? settlement.attempts : [];
        const model = modelOf(attempts[attempts.length - 1]);
        const requests = attempts.length || 1;
        // The service a person's yes paid for, first (12-11: "Codes · claude-sonnet-5-5 · 3 requests", not the model alone).
        const paidFor = settlement && settlement.forService ? titleCase(settlement.forService) : null;
        detail = [paidFor, model, `${requests} request${requests === 1 ? '' : 's'}`].filter(Boolean).join(' · ');
    } else if (key === 'credit:topup') {
        detail = PROVIDERS[String(t.provider || m.provider || '').toLowerCase()] || titleCase(t.provider || m.provider || '');
    } else if (key === 'purchase:app' || key === 'vibes_charge') {
        const name = appNameOf(m);
        if (name) subject = { name };
        detail = m.description ? String(m.description).slice(0, 120) : '';
    } else if (key === 'purchase:store') {
        subject = { name: String(m.item_name || 'an item').slice(0, 120) };
        detail = 'Inventory';
    } else if (key === 'balance_transfer') {
        if (projectName) subject = { name: String(projectName).slice(0, 120), url: m.to_project_id ? `https://openvibe.services/projects/${encodeURIComponent(String(m.to_project_id))}` : null };
    } else if (CREATOR_TYPES.has(key)) {
        // A copied receipt may outlive this username. Even a cached projection
        // must match the original ledger subject before it can supply a link.
        if (creator?.username && creator.subject_id === t.to_subject && subjectIds.isSubjectId('user', t.to_subject)) {
            subject = {
                name: creator.display_name ? String(creator.display_name) : `@${creator.username}`, // audit C: no bare @ before a display name; @ is for the handle fallback
                url: `https://openvibe.live/u/${encodeURIComponent(t.to_subject)}`,
            };
        }
        // A membership (ops/memberships.js) names its plan, and a promotion is its own line (ops/promotions.js).
        if (m.kind === 'membership') {
            const promo = m.promotion && typeof m.promotion === 'object' ? m.promotion : null;
            detail = [`${titleCase(m.plan || '')} membership`.trim(), promo ? `${String(promo.title || 'Promotion').slice(0, 120)}: ${Number(promo.percent_off) || 0} % off` : ''].filter(Boolean).join(' · ');
        } else if (m.kind === 'restream_places') {
            detail = `Restream to ${Number(m.places) || 0} places`;
        }
    } else if (key === 'refund' || key === 'vibes_refund') {
        detail = 'Returned';
    } else if (key === 'cashout_request' || key === 'cashout_paid') {
        detail = 'Payable';
    }
    const d = money.describe(key, { site: 'billing', subject });
    return { label: d.text, detail, subject: d.subject, reason_key: d.key };
}

/**
 * GET /api/me/activity. `before` is the id of the last transaction on the previous page; the answer carries rows
 * (newest first) and `next_before` when more exist.
 */
async function activity(ctx, rawSubject, { limit = DEFAULT_LIMIT, before = null } = {}) {
    const db = ctx.db;
    const subject = userSubject(rawSubject, 'subject');
    const n = Number(limit);
    const take = Number.isSafeInteger(n) && n > 0 ? Math.min(n, MAX_LIMIT) : DEFAULT_LIMIT;

    let cursor = null;
    if (before != null && before !== '') {
        const id = String(before);
        if (!/^txn_[0-9A-HJKMNP-TV-Z]{26}$/.test(id)) fail(422, 'billing.invalid_cursor', 'before must be a transaction id from this list');
        cursor = await db.prepare('SELECT id, created_at FROM transactions WHERE id = ?').get(id);
        if (!cursor) fail(422, 'billing.invalid_cursor', 'before names no transaction');
    }

    const touch = `((a.kind = 'usd_credit' AND a.currency = 'nano-usd' AND a.owner_subject = ?)
        OR (a.kind = 'user_credit' AND a.currency = 'vibes-bits' AND a.owner_subject = ?))`;
    const args = [`user:${subject}`, subject];
    let where = `WHERE ${touch}`;
    if (cursor) {
        where += ' AND (t.created_at::timestamptz, t.id) < (?::timestamptz, ?)';
        args.push(cursor.created_at, cursor.id);
    }
    const txns = await db.prepare(`SELECT DISTINCT t.id, t.created_at FROM transactions t
        JOIN ledger_entries e ON e.txn_id = t.id JOIN accounts a ON a.id = e.account_id
        ${where} ORDER BY t.created_at DESC, t.id DESC LIMIT ?`).all(...args, take + 1);
    const page = txns.slice(0, take);
    const more = txns.length > take;
    if (!page.length) return { activity: [], next_before: null };

    const ids = page.map((t) => t.id);
    const holes = ids.map(() => '?').join(',');
    const rows = await db.prepare(`SELECT t.id, t.type, t.created_at, t.metadata, t.provider, t.to_subject,
            a.kind AS account_kind, e.amount::text AS amount
        FROM transactions t JOIN ledger_entries e ON e.txn_id = t.id JOIN accounts a ON a.id = e.account_id
        WHERE t.id IN (${holes}) AND ${touch}
        ORDER BY t.created_at DESC, t.id DESC, a.kind`).all(...ids, `user:${subject}`, subject);
    const settlements = await db.prepare(`SELECT s.journal_id, s.attempts, h.for_service FROM credit_settlements s LEFT JOIN credit_holds h ON h.id = s.hold_id WHERE s.journal_id IN (${holes})`).all(...ids);
    const settlementOf = new Map(settlements.map((s) => [s.journal_id, { attempts: parseJson(s.attempts), forService: s.for_service || null }]));

    const names = await creatorProfiles(ctx, rows);
    const projects = new Map();
    if (rows.some((r) => r.type === 'balance_transfer') && ctx.projects && typeof ctx.projects.administered === 'function') {
        try { for (const p of await ctx.projects.administered(subject)) projects.set(p.project_id, p.name); } catch { /* fall back to "a project" */ }
    }

    const byTxn = new Map();
    for (const r of rows) {
        const cur = byTxn.get(r.id) || { txn: r, nano: 0n, vibes: 0 };
        if (r.account_kind === 'usd_credit') cur.nano += BigInt(String(r.amount));
        else cur.vibes += Number(r.amount);
        byTxn.set(r.id, cur);
    }

    const out = [];
    for (const t of page) {
        const cur = byTxn.get(t.id);
        if (!cur) continue;
        const meta = parseJson(cur.txn.metadata);
        let projectName = null;
        if (cur.txn.type === 'balance_transfer') projectName = projects.get(meta.to_project_id) || null;
        const creator = names.get(cur.txn.to_subject);
        const d = labelFor(cur.txn, { settlement: settlementOf.get(t.id), projectName, creator });
        const common = { label: d.label, detail: d.detail, subject: d.subject, reason_key: d.reason_key };
        if (cur.nano !== 0n) out.push({ id: t.id, at: t.created_at, kind: 'balance', amount: cur.nano.toString(), ...common });
        if (cur.vibes !== 0) out.push({ id: t.id, at: t.created_at, kind: 'vibes', amount: cur.vibes, ...common });
    }
    return { activity: out, next_before: more ? page[page.length - 1].id : null };
}

module.exports = { activity, labelFor, creatorProfiles };
