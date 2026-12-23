'use strict';

/**
 * Payment intents: a checkout that was started. The amount is computed here from the configured
 * rates (never taken from the client), and the provider reference is unique once set.
 *
 *   kind purchase      bits → price under the tiers
 *   kind subscription  the creator's tier price (ops/tiers.js; tier 1 by default), plus the site-route fee when
 *                      PowerChat routes through the site. The tier rides in metadata.tier, so every provider's
 *                      settlement (subscriptions.pay with intentId) grants that tier.
 */
const { prefixedId, iso } = require('../ledger');
const { fail, positiveInt, userSubject, erased } = require('./common');
const { NANO_PER_CENT } = require('./credits');
const tiers = require('./tiers');
const { assertPaymentsOpen } = require('./payments-open');

function parse(row) {
    return row ? { ...row, auto_renew: !!row.auto_renew, metadata: JSON.parse(row.metadata || '{}') } : null;
}

/** By id, or by a Live order id for intents imported from payment_orders. */
async function find(db, ref) {
    const s = String(ref || '');
    if (/^\d+$/.test(s)) return parse(await db.prepare('SELECT * FROM payment_intents WHERE legacy_order_id = ?').get(Number(s)));
    return parse(await db.prepare('SELECT * FROM payment_intents WHERE id = ?').get(s));
}

async function findByProviderRef(db, provider, ref) {
    return parse(await db.prepare('SELECT * FROM payment_intents WHERE provider = ? AND provider_ref = ?').get(provider, ref));
}

/**
 * One membership per member and creator, at one tier: while a period runs, a checkout for another tier is refused
 * (the member cancels and joins the other tier when it ends). The same tier may be renewed early, as before.
 */
async function refuseTierChange(db, subject, streamer, tier, ms) {
    const sub = await db.prepare('SELECT tier, status, current_period_end FROM subscriptions WHERE subscriber = ? AND streamer = ?').get(subject, streamer);
    if (!sub || Number(sub.tier || 1) === tier) return;
    const running = (sub.status === 'active' || sub.status === 'past_due') && sub.current_period_end && Date.parse(sub.current_period_end) > ms;
    if (running) fail(409, 'billing.tier_change_unsupported', `this member has tier ${sub.tier} until ${sub.current_period_end}; cancel it and join tier ${tier} when it ends`);
}

const PAYPAL_PROMO = 'paypal-first-10';

/**
 * The PayPal promotion for `subject`: the first `rates.paypalPromoFirst` people who pay with PayPal pay no fee on their
 * first purchase (12-07). Only while a PayPal fee is in force; a place is used once such a purchase settles.
 */
async function paypalPromo(ctx, subject) {
    const r = ctx.rates;
    const first = r.paypalPromoFirst || 0;
    if (!first || !(r.paypalFeePct > 0 || r.paypalFeeFixedCents > 0)) return null;
    const used = await ctx.db.prepare("SELECT COUNT(DISTINCT subject) AS n FROM payment_intents WHERE provider = 'paypal' AND kind = 'purchase' AND status = 'settled' AND CAST(metadata AS TEXT) LIKE ?")
        .get(`%"promo":"${PAYPAL_PROMO}"%`);
    const left = Math.max(0, first - Number((used && used.n) || 0));
    let applies = false;
    if (left > 0 && subject) {
        const mine = await ctx.db.prepare("SELECT 1 AS x FROM payment_intents WHERE provider = 'paypal' AND kind = 'purchase' AND status = 'settled' AND subject = ? LIMIT 1").get(subject);
        applies = !mine;
    }
    return { first, left, applies };
}

async function create(ctx, input) {
    assertPaymentsOpen(ctx);
    const { db, rates } = ctx;
    const provider = String(input.provider || '').toLowerCase();
    if (!/^[a-z][a-z0-9_-]{1,39}$/.test(provider)) fail(422, 'billing.invalid_input', 'provider is required');
    const kind = input.kind;
    const subject = userSubject(input.subject, 'subject');
    const ms = ctx.now();
    const row = {
        id: prefixedId('pi', ms), provider, provider_ref: null, kind, subject, streamer_subject: null,
        amount_cents: 0, fee_cents: 0, bits: 0, route: null, auto_renew: input.auto_renew ? 1 : 0,
        metadata: {},
    };
    if (kind === 'purchase') {
        row.bits = positiveInt(input.bits, 'bits', rates.maxBits);
        if (row.bits < rates.minPurchaseBits) fail(422, 'billing.amount_too_small', `the minimum purchase is ${rates.minPurchaseBits} bits`);
        // The price of the Vibes, and the card processor's own fee on top of it, named (fair-fees schedule).
        const price = rates.priceCents(row.bits);
        row.fee_cents = rates.processingFeeCents(price, provider);   // PayPal's own fee when it is the provider (12-07)
        if (provider === 'paypal' && row.fee_cents) {
            const promo = await paypalPromo(ctx, subject);
            if (promo && promo.applies) { row.fee_cents = 0; row.promo = PAYPAL_PROMO; }   // one of the first N: no fee
        }
        row.amount_cents = price + row.fee_cents;
    } else if (kind === 'subscription') {
        row.streamer_subject = userSubject(input.streamer, 'streamer');
        if (row.streamer_subject === subject) fail(422, 'billing.self_dealing', 'you cannot subscribe to yourself');
        row.tier = tiers.tierOf(rates, input.tier);
        await refuseTierChange(db, subject, row.streamer_subject, row.tier, ms);
        const base = await tiers.priceFor(ctx, row.streamer_subject, row.tier);
        row.route = input.route === 'direct' ? 'direct' : (provider === 'powerchat' ? 'site' : null);
        row.fee_cents = row.route === 'site' ? rates.siteFeeCents(base) : 0;
        row.amount_cents = base + row.fee_cents;
        // A direct subscription is paid to the streamer's own provider account. Without naming that
        // account, anyone's tip carrying the ref (to their OWN account) would grant the subscription.
        if (row.route === 'direct' && provider === 'powerchat') {
            const acct = String(input.receiving_account || '').trim().toLowerCase();
            if (!/^[a-z0-9_.-]{1,64}$/.test(acct)) fail(422, 'billing.invalid_input', "a direct PowerChat subscription needs receiving_account (the streamer's PowerChat username)");
            row.receiving_account = acct;
        }
    } else {
        fail(422, 'billing.invalid_input', "kind must be 'purchase' or 'subscription'");
    }
    // An erased account (or one merged into it) starts no checkout, nor a subscription to an erased creator: a token
    // still valid after the erasure, or a trusted service, would otherwise have its card charged. One merged into an account
    // erased before migration 0029 is asked about first (ops/erased.js).
    await require('./erased').assertChecked(ctx, [subject, row.streamer_subject]);
    if (await erased(db, [subject, row.streamer_subject])) fail(410, 'billing.account_erased', 'the account or the creator was deleted');
    row.metadata = { rates: rates.snapshot({ price_tiers: kind === 'purchase' ? rates.priceTiers : undefined, sub_share_pct: rates.subSharePct, site_route_fee_pct: rates.siteRouteFeePct }) };
    if (kind === 'purchase' && row.fee_cents) row.metadata.processing_fee_cents = row.fee_cents;
    if (row.receiving_account) row.metadata.receiving_account = row.receiving_account;
    if (row.promo) row.metadata.promo = row.promo;
    if (row.tier) Object.assign(row.metadata, { tier: row.tier, tier_price_cents: row.amount_cents - row.fee_cents });
    await db.prepare(`INSERT INTO payment_intents (id, provider, provider_ref, kind, subject, streamer_subject, amount_cents, fee_cents, bits, route,
            auto_renew, status, metadata, created_at, updated_at)
        VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, 'created', ?, ?, ?)`).run(row.id, provider, kind, subject, row.streamer_subject,
        row.amount_cents, row.fee_cents, row.bits, row.route, row.auto_renew, JSON.stringify(row.metadata), iso(ms), iso(ms));
    return await find(db, row.id);
}

/**
 * A Balance top-up intent (D9). Created only by the signed-in person's own route (ops/topups.js), never by
 * /api/v1: the amount and the fee were validated against the owner's configured list first. amount_cents is
 * what the provider charges (the top-up plus the fee); the top-up itself is metadata.topup_amount_cents.
 */
async function createCreditsTopup(ctx, { provider, subject, projectId, amountCents, feeCents, feeBps }) {
    assertPaymentsOpen(ctx);
    // An erased account (or one merged into it) starts no top-up either, as create() refuses its checkouts: a token still
    // valid after the erasure would otherwise have a card charged (/api/me/credits/topups and the wallet's /wallet/topups).
    await require('./erased').assertChecked(ctx, [subject]);
    if (await erased(ctx.db, [subject])) fail(410, 'billing.account_erased', 'this account was deleted');
    const ms = ctx.now();
    const nowIso = iso(ms);
    const id = prefixedId('pi', ms);
    const metadata = { project_id: projectId || null, topup_amount_cents: amountCents, topup_fee_cents: feeCents, topup_fee_bps: feeBps };
    await ctx.db.prepare(`INSERT INTO payment_intents (id, provider, provider_ref, kind, subject, streamer_subject, amount_cents, fee_cents, bits, route,
            auto_renew, status, metadata, created_at, updated_at)
        VALUES (?, ?, NULL, 'credits_topup', ?, NULL, ?, ?, 0, NULL, 0, 'created', ?, ?, ?)`)
        .run(id, provider, subject, amountCents + feeCents, feeCents, JSON.stringify(metadata), nowIso, nowIso);
    return await find(ctx.db, id);
}

/**
 * An intent imported from a Live payment order that Live had already credited before the cutover.
 * Its money effect lives in the imported history/opening balances, not in a Billing settlement, so
 * a provider delivery for it that reaches Billing afterwards (a retry of a delivery Live had
 * acknowledged, a manual resend) must not settle it again.
 */
function settledInLive(i) {
    return !!(i && i.legacy_order_id != null && i.status === 'settled' && !i.settled_txn);
}
function refuseIfSettledInLive(i) {
    if (settledInLive(i)) {
        fail(409, 'billing.intent_settled_in_live', `intent ${i.id} (Live order ${i.legacy_order_id}) was already credited by Live before the cutover; this delivery is held for review, not settled again`);
    }
}

async function setProviderRef(ctx, id, ref) {
    await ctx.db.prepare('UPDATE payment_intents SET provider_ref = ?, updated_at = ? WHERE id = ?').run(ref, iso(ctx.now()), id);
}
async function mergeMetadata(ctx, id, extra) {
    const row = await find(ctx.db, id);
    await ctx.db.prepare('UPDATE payment_intents SET metadata = ?, updated_at = ? WHERE id = ?').run(JSON.stringify({ ...row.metadata, ...extra }), iso(ctx.now()), id);
}
async function setStatus(ctx, id, status) {
    await ctx.db.prepare('UPDATE payment_intents SET status = ?, updated_at = ? WHERE id = ?').run(status, iso(ctx.now()), id);
}
async function markSettled(ctx, id, txnId) {
    await ctx.db.prepare("UPDATE payment_intents SET status = 'settled', settled_txn = ?, updated_at = ? WHERE id = ?").run(txnId, iso(ctx.now()), id);
}

function present(i) {
    if (!i) return null;
    const m = i.metadata || {};
    return {
        id: i.id, provider: i.provider, provider_ref: i.provider_ref, kind: i.kind,
        subject: { type: 'user', id: i.subject }, streamer: i.streamer_subject ? { type: 'user', id: i.streamer_subject } : null,
        amount_cents: i.amount_cents, fee_cents: i.fee_cents, bits: i.bits, route: i.route, auto_renew: i.auto_renew,
        status: i.status, settled_txn: i.settled_txn || null, created_at: i.created_at,
        ...(i.kind === 'subscription' ? { tier: Number((i.metadata && i.metadata.tier) || 1) } : {}),
        // A Balance top-up: the project it funds (null for the person's own Balance), the amount added and the fee.
        ...(i.kind === 'credits_topup' ? {
            project_id: m.project_id || null,
            topup: {
                amount_cents: Number(m.topup_amount_cents || 0), fee_cents: Number(m.topup_fee_cents || 0),
                fee_bps: Number(m.topup_fee_bps || 0), amount_nano_usd: String(BigInt(m.topup_amount_cents || 0) * NANO_PER_CENT),
            },
        } : {}),
        // PowerChat checkouts carry this in app_ref; the webhook echoes it back. A Balance top-up uses pccredit.
        checkout_ref: i.provider === 'powerchat'
            ? `${i.kind === 'purchase' ? 'pcorder' : i.kind === 'subscription' ? 'pcsub' : 'pccredit'}:${i.id}`
            : undefined,
    };
}

module.exports = { paypalPromo, PAYPAL_PROMO, find, findByProviderRef, create, createCreditsTopup, setProviderRef, mergeMetadata, setStatus, markSettled, present, parse, settledInLive, refuseIfSettledInLive };
