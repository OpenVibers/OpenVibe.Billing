'use strict';

/**
 * What processing really cost against what the packs leave over their credit, and how people paid (plan 261; the
 * owner's fee plan of 12-11, step 2: "the real processing fees against the allowance; off by more than 0.3 %, propose a
 * new number; the owner approves every price change, with notice"). Read only: nothing here changes a price or a setting.
 *
 *   report(ctx, { months })   the last `months` calendar months (UTC, this one included; 1 to 12, default 3)
 *
 * The proposal compares only the payments made at today's prices (`basis`; from `prices_from`, the moment the last
 * scheduled rate change took effect, when that falls inside the months shown).
 *
 * Counted: settled, non-test 'purchase' transactions (Vibes packs bought with money). Per month and way to pay: the
 * payments, what people paid, the credit it bought (metadata.value_cents), what is left over the credit
 * (paid − credit: the processing allowance plus any margin), and the provider's real fee where the provider reported it.
 *
 * The real fee comes from the stored provider event of the same payment (never from Billing's own fee setting):
 *   PayPal  PAYMENT.CAPTURE.COMPLETED, resource.seller_receivable_breakdown.paypal_fee (USD), receipt paypal:<capture id>
 *   Square  payment.created / payment.updated, data.object.payment.processing_fee[] (USD, summed; the latest notice
 *           that carries it wins, as Square adds the fee after completion), receipt square:<payment id>
 * Any other provider, a payload that does not parse, a missing fee or a non-USD fee is "not reported": it is counted
 * apart and never read as a fee of zero. The comparison uses only the payments whose fee is known.
 *
 * Only the fee figure leaves this file: no payload, payer or person is returned.
 */
const { iso } = require('../ledger');

const MONTH_MAX = 12;
const MONTH_DEFAULT = 3;
const PROPOSE_BPS = 30;   // 0.3 percentage points of what people paid
const FEE_EVENTS = { paypal: ['PAYMENT.CAPTURE.COMPLETED'], square: ['payment.created', 'payment.updated'] };

// A USD amount as PayPal writes it: digits with at most two decimals ("0.85"). Anything else (blank or whitespace,
// which Number() would read as 0, a sign, an exponent, hex, a boolean, an array) is not a fee anyone reported.
const USD_AMOUNT = /^\d+(\.\d{1,2})?$/;
const usdCents = (v) => {
    const s = typeof v === 'string' ? v : typeof v === 'number' && Number.isFinite(v) ? String(v) : null;
    if (s == null || !USD_AMOUNT.test(s)) return null;
    const c = Math.round(Number(s) * 100);
    return Number.isSafeInteger(c) ? c : null;
};

/** { receipt_ref, fee_cents } from one stored provider event, or null when it reports no usable fee. */
function feeOf(provider, payloadText) {
    let p;
    try { p = JSON.parse(payloadText); } catch { return null; }
    if (!p || typeof p !== 'object') return null;
    if (provider === 'paypal') {
        const r = p.resource || {};
        const fee = r.seller_receivable_breakdown && r.seller_receivable_breakdown.paypal_fee;
        if (!r.id || !fee || fee.currency_code !== 'USD') return null;
        const c = usdCents(fee.value);
        return c == null ? null : { receipt_ref: `paypal:${r.id}`, fee_cents: c };
    }
    if (provider === 'square') {
        const pay = (p.data && p.data.object && p.data.object.payment) || {};
        const list = pay.processing_fee;
        if (!pay.id || !Array.isArray(list) || !list.length) return null;
        let sum = 0;
        for (const f of list) {
            const m = f && f.amount_money;
            if (!m || m.currency !== 'USD' || !Number.isInteger(m.amount)) return null;
            sum += m.amount;
        }
        return sum >= 0 ? { receipt_ref: `square:${pay.id}`, fee_cents: sum } : null;
    }
    return null;
}

function monthsBack(nowMs, months) {
    const d = new Date(nowMs);
    const start = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - (months - 1), 1);
    return iso(start);
}

const bps = (part, whole) => (whole > 0 ? Math.round((part * 10000) / whole) : null);

function blank(key) {
    return { key, payments: 0, paid_cents: 0, credit_cents: 0, over_cents: 0, fee_known: 0, fee_cents: 0, paid_known_cents: 0, over_known_cents: 0 };
}
function add(a, r) {
    a.payments += 1; a.paid_cents += r.paid; a.credit_cents += r.credit; a.over_cents += r.paid - r.credit;
    if (r.fee != null) { a.fee_known += 1; a.fee_cents += r.fee; a.paid_known_cents += r.paid; a.over_known_cents += r.paid - r.credit; }
}
function finish(a, totalPaid) {
    return {
        ...a,
        share_bps: bps(a.paid_cents, totalPaid),
        over_all_bps: bps(a.over_cents, a.paid_cents),
        over_bps: bps(a.over_known_cents, a.paid_known_cents),
        fee_bps: bps(a.fee_cents, a.paid_known_cents),
    };
}

async function report(ctx, { months } = {}) {
    const m = Number.isInteger(Number(months)) && Number(months) >= 1 ? Math.min(MONTH_MAX, Number(months)) : MONTH_DEFAULT;
    const since = monthsBack(ctx.now(), m);
    const txns = await ctx.db.prepare(`SELECT id, provider, receipt_ref, metadata, created_at FROM transactions
        WHERE type = 'purchase' AND status = 'settled' AND test = 0 AND created_at >= ? ORDER BY created_at, id`).all(since);

    // The real fees, by receipt, from the stored notices of the providers that report one. A notice can land well
    // before its purchase is booked (held while frozen or paused), so the events are read from 31 days earlier.
    const fees = new Map();
    const eventsSince = iso(Date.parse(since) - 31 * 86_400_000);
    for (const [provider, types] of Object.entries(FEE_EVENTS)) {
        const rows = await ctx.db.prepare(`SELECT payload FROM provider_events WHERE provider = ? AND type IN (${types.map(() => '?').join(', ')})
            AND received_at >= ? ORDER BY received_at, id`).all(provider, ...types, eventsSince);
        for (const row of rows) {
            const f = feeOf(provider, row.payload);
            if (f) fees.set(f.receipt_ref, f.fee_cents);   // later notices win
        }
    }

    // The proposal is about today's pack prices, so it counts only the payments made at them: from the moment the last
    // scheduled change (the one announced on the policy page) took effect. Payments at the prices before it stay in the
    // months and the totals, but would otherwise pull the proposal toward prices nobody pays any more.
    const sched = ctx.rates && ctx.rates.schedule;
    const pricesFrom = sched && Number.isFinite(sched.from) && sched.from <= ctx.now() && iso(sched.from) > since ? iso(sched.from) : null;
    const byMonth = new Map();
    const all = blank('all');
    const today = blank('today');
    let skipped = 0;
    for (const t of txns) {
        let meta;
        try { meta = JSON.parse(t.metadata || '{}'); } catch { meta = null; }
        const paid = meta && Number.isInteger(meta.paid_cents) ? meta.paid_cents : null;
        const credit = meta && Number.isInteger(meta.value_cents) ? meta.value_cents : null;
        if (paid == null || credit == null) { skipped += 1; continue; }
        const provider = t.provider || 'unknown';
        const r = { paid, credit, fee: t.receipt_ref && fees.has(t.receipt_ref) ? fees.get(t.receipt_ref) : null };
        const month = String(t.created_at).slice(0, 7);
        if (!byMonth.has(month)) byMonth.set(month, { total: blank('total'), providers: new Map() });
        const mm = byMonth.get(month);
        if (!mm.providers.has(provider)) mm.providers.set(provider, blank(provider));
        add(mm.providers.get(provider), r); add(mm.total, r); add(all, r);
        if (!pricesFrom || String(t.created_at) >= pricesFrom) add(today, r);
    }

    const out = [...byMonth.entries()].sort((a, b) => (a[0] < b[0] ? 1 : -1)).map(([month, mm]) => ({
        month,
        total: finish(mm.total, mm.total.paid_cents),
        providers: [...mm.providers.values()].sort((a, b) => b.paid_cents - a.paid_cents || (a.key < b.key ? -1 : 1)).map((p) => finish(p, mm.total.paid_cents)),
    }));
    const summary = finish(all, all.paid_cents);
    const basis = finish(today, today.paid_cents);
    // A proposal for the owner to review, never a change: only with real fees to compare at today's prices, and only
    // past 0.3 points.
    let proposal = null;
    if (basis.fee_known > 0 && basis.fee_bps != null && basis.over_bps != null && Math.abs(basis.fee_bps - basis.over_bps) > PROPOSE_BPS) {
        proposal = { direction: basis.fee_bps > basis.over_bps ? 'raise' : 'lower', fee_bps: basis.fee_bps, over_bps: basis.over_bps, based_on: basis.fee_known };
    }
    return { since, months: m, threshold_bps: PROPOSE_BPS, months_list: out, summary, prices_from: pricesFrom, basis, proposal, without_amounts: skipped };
}

module.exports = { report, feeOf, PROPOSE_BPS };
