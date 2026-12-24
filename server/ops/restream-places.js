'use strict';
/**
 * More restream places (migrations/0028; the owner's decision of 2026-12-07 §9; plan-restream-tiers-1208.md step 3).
 * Two places are free; more is a monthly platform subscription paid in Vibes into OpenVibe's revenue, never a creator's.
 * Each paid period is an entitlement of kind 'restream_places' whose scope is the places it brings; OpenVibe.Live reads
 * it with billing.entitlement.check beside a membership's places.
 *
 * Off by default: nothing is sold until config.restreamPlaces.enabled (BILLING_RESTREAM_PLACES=1) and the owner's
 * price-book row 'restream.places' priced per month both exist. Off, a quote says so and the sweep renews nothing.
 *
 *   quote(ctx, subject, { site })     { available, places, price_cents, full_cents, cost_bits, vibes, per, promotion,
 *                                       plan, offer: { places, price_cents, cost_bits, per } }
 *   join(ctx, { subject, offer, idempotencyKey, actor, site })
 *        one period, only at the offer the person approved (the quote's `offer`, sent back unchanged): a changed price
 *        or places is 409 billing.offer_changed and charges nothing. Again while it runs extends from the period's end.
 *        A replay of the key answers the first receipt (its transaction and the plan as it was sold), whatever changed.
 *   cancel(ctx, { subject })          no renewal; the places stay until the period ends
 *   sweep(ctx)                        settles each due plan in one transaction on its current row (see settle)
 *   stopForErasure(t, subjects, iso)  an erased account's plans never renew again (server/account-data.js)
 *   of(db, subject, nowMs)            the person's plan now, or null
 */
const { post, requireFunds, money, prefixedId, getTxnByKey } = require('../ledger');
const { A, BITS, entry, fail, erased } = require('./common');
const memberships = require('./memberships');

const ITEM = 'restream.places';
const KIND = 'restream_places';
const UNIT = 'month';
const PERIOD_DAYS = 30;
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const settings = (ctx) => (ctx.config && ctx.config.restreamPlaces) || { enabled: false, places: 10 };
const OPEN = "status IN ('active', 'cancelled')";

function present(row, nowMs) {
    if (!row) return null;
    return {
        id: row.id, places: Number(row.places), status: row.status, auto_renew: Boolean(row.auto_renew),
        period_start: row.period_start, period_end: row.period_end, price_cents: Number(row.price_cents),
        active: (row.status === 'active' || row.status === 'cancelled') && Date.parse(row.period_end) > nowMs,
    };
}

const openOf = (db, subject) => db.prepare(`SELECT * FROM restream_place_plans WHERE subject = ? AND ${OPEN} ORDER BY created_at DESC LIMIT 1`).get(subject);

async function of(db, subject, nowMs) {
    const p = present(await openOf(db, subject), nowMs);
    return p && p.active ? p : null;
}

const priceFor = (ctx, subject, site) => memberships.itemPriceFor(ctx.db, subject, ITEM, ctx.now(), { site, unit: UNIT, what: 'more restream places' });

/**
 * What buying now would sell: the places (a running plan's own, else the configured count), the person's monthly price
 * and the Vibes it costs. quote() shows it and join() charges it, from the same function, so they cannot differ.
 */
async function offerFor(ctx, subject, site) {
    const now = ctx.now();
    const open = await openOf(ctx.db, subject);
    const running = open && Date.parse(open.period_end) > now ? open : null;
    const price = await priceFor(ctx, subject, site);
    const offer = { places: running ? Number(running.places) : settings(ctx).places, price_cents: price.cents, cost_bits: ctx.rates.bitsForValueCents(price.cents), per: UNIT };
    return { open, running, price, offer };
}

/** What the Go live page and the 402 offer show: the person's price, or why it cannot be bought now. */
async function quote(ctx, subject, { site = null } = {}) {
    const cfg = settings(ctx);
    const plan = await of(ctx.db, subject, ctx.now());
    if (!cfg.enabled) return { available: false, reason: 'not offered yet', places: cfg.places, plan };
    let o;
    try { o = await offerFor(ctx, subject, site); } catch (e) {
        if (e && e.code === 'billing.plan_unavailable') return { available: false, reason: 'no price yet', places: cfg.places, plan };
        throw e;
    }
    return {
        available: true, places: o.offer.places, price_cents: o.price.cents, full_cents: o.price.full_cents, cost_bits: o.offer.cost_bits,
        vibes: o.offer.cost_bits / 100, per: UNIT, promotion: o.price.promotion, plan, offer: o.offer,
    };
}

/** The offer the person approved, as the caller sends it back: every field present and exact. */
function approvedOffer(v) {
    const o = v && typeof v === 'object' && !Array.isArray(v) ? v : null;
    const int = (x) => Number.isSafeInteger(x) && x >= 0;
    if (!o || !int(o.places) || o.places < 1 || !int(o.price_cents) || !int(o.cost_bits) || o.per !== UNIT) {
        fail(422, 'billing.invalid_input', 'offer must be the quote\'s offer the person approved: { places, price_cents, cost_bits, per: \'month\' }');
    }
    return { places: o.places, price_cents: o.price_cents, cost_bits: o.cost_bits, per: UNIT };
}

const sameOffer = (a, b) => a.places === b.places && a.price_cents === b.price_cents && a.cost_bits === b.cost_bits && a.per === b.per;

/** The plan as a receipt sold it (join's answer then), rebuilt from the transaction, which never changes. */
function soldPlan(m) {
    return { id: m.plan_id, places: Number(m.places), status: 'active', auto_renew: true, period_start: m.plan_period_start, period_end: m.period_end, price_cents: Number(m.price_cents), active: true };
}

async function grantEntitlement(db, subject, places, start, end, txnId, nowMs) {
    await db.prepare(`INSERT INTO entitlements (id, subject, kind, scope, subscription_id, starts_at, ends_at, source_txn, created_at)
        VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`).run(prefixedId('ent', nowMs), subject, KIND, String(places), iso(start), iso(end), txnId, iso(nowMs));
}

/** One period's charge: the person's Vibes to OpenVibe's revenue, with what it bought in the receipt. */
async function charge(ctx, { subject, idempotencyKey, actor, price, offer, planId, planStart, start, end, renewal }) {
    await requireFunds(ctx.db, A.credit(subject), offer.cost_bits, 'credit');
    return await post(ctx, {
        type: 'subscription',
        idempotencyKey,
        // A subscription to OpenVibe itself: the Vibes go to OpenVibe's revenue, never to a creator.
        entries: [entry(A.credit(subject), -offer.cost_bits), entry(A.revenue(BITS), offer.cost_bits)],
        actor,
        fromSubject: subject,
        toSubject: null,
        metadata: {
            kind: KIND, plan_id: planId, plan_period_start: planStart, places: offer.places, price_cents: offer.price_cents, cost_bits: offer.cost_bits,
            per: UNIT, renewal: Boolean(renewal), period_start: iso(start), period_end: iso(end), rates: ctx.rates.snapshot(),
            ...(price.promotion ? { promotion: { ...price.promotion, full_price_cents: price.full_cents } } : {}),
        },
    });
}

async function join(ctx, { subject, offer, idempotencyKey, actor, site = null }) {
    const approved = approvedOffer(offer);
    const { db } = ctx;
    // An alias of an account erased before migration 0029 that nothing has asked Network about yet (ops/erased.js).
    await require('./erased').assertChecked(ctx, [subject]);
    return await money(db, async () => {
        // A retry of a committed purchase answers its receipt, even when the answer was lost or the plan changed since;
        // the same key for another purchase or another offer is refused, never a second charge.
        const prior = await getTxnByKey(db, idempotencyKey);
        if (prior) {
            const m = prior.metadata || {};
            if (m.kind !== KIND || prior.from_subject !== subject || !m.plan_id
                || !sameOffer({ places: Number(m.places), price_cents: Number(m.price_cents), cost_bits: Number(m.cost_bits), per: m.per || UNIT }, approved)) {
                fail(409, 'billing.idempotency_key_reused', 'the same idempotency_key was used for another purchase');
            }
            return { plan: soldPlan(m), txn: prior, replay: true };
        }
        if (!settings(ctx).enabled) fail(503, 'billing.plan_unavailable', 'more restream places are not offered yet');
        // An erased account (or one merged into it) never buys again (ops/memberships.js join says why).
        if (await erased(db, [subject])) fail(410, 'billing.account_erased', 'this account was deleted');
        const now = ctx.now();
        const { open, running, price, offer: current } = await offerFor(ctx, subject, site);
        if (!sameOffer(current, approved)) fail(409, 'billing.offer_changed', 'the price or the places changed since the person saw them: quote again and ask them', { offer: current });
        // Again while it runs extends from the end already paid, with the places it was bought with.
        const start = running ? Date.parse(running.period_end) : now;
        const end = start + PERIOD_DAYS * DAY;
        const planId = running ? running.id : prefixedId('rsp', now);
        const planStart = running ? running.period_start : iso(start);
        const { txn } = await charge(ctx, { subject, idempotencyKey, actor, price, offer: current, planId, planStart, start, end, renewal: Boolean(running) });
        let row;
        if (running) {
            row = await db.prepare("UPDATE restream_place_plans SET status = 'active', auto_renew = true, cancelled_at = NULL, period_end = ?, price_cents = ?, last_txn = ?, updated_at = ? WHERE id = ? RETURNING *")
                .get(iso(end), current.price_cents, txn.id, iso(now), running.id);
        } else {
            // A plan whose period ended but that the sweep has not settled yet ends now, unrenewed: this purchase replaces it.
            if (open) await db.prepare("UPDATE restream_place_plans SET status = 'expired', auto_renew = false, updated_at = ? WHERE id = ?").run(iso(now), open.id);
            row = await db.prepare(`INSERT INTO restream_place_plans (id, subject, places, status, auto_renew, period_start, period_end, price_cents, last_txn, created_at, updated_at)
                VALUES (?, ?, ?, 'active', true, ?, ?, ?, ?, ?, ?) RETURNING *`).get(planId, subject, current.places, planStart, iso(end), current.price_cents, txn.id, iso(now), iso(now));
        }
        await grantEntitlement(db, subject, current.places, start, end, txn.id, now);
        return { plan: present(row, now), txn, replay: false };
    });
}

async function cancel(ctx, { subject }) {
    const { db } = ctx;
    return await money(db, async () => {
        const now = ctx.now();
        const open = await openOf(db, subject);
        if (!open) fail(404, 'billing.not_found', 'no restream places to cancel');
        const row = await db.prepare("UPDATE restream_place_plans SET status = 'cancelled', auto_renew = false, cancelled_at = COALESCE(cancelled_at, ?), updated_at = ? WHERE id = ? RETURNING *")
            .get(iso(now), iso(now), open.id);
        return { plan: present(row, now) };
    });
}

/**
 * One due plan, decided and settled in one serializable transaction on the row as it is now (never on the list the
 * sweep read, which a cancel, a purchase or another sweep may have changed since):
 *   - already settled (renewed, replaced, ended) or not due any more: nothing;
 *   - product off, cancelled, no renewal, an erased account, or found later than the renewal window (the sweep did not run): it ends,
 *     nothing charged; a renewal never bills time that has passed;
 *   - no monthly price, or a price above the one the person approved (the plan's price_cents): it ends, nothing charged;
 *   - not enough Vibes: retried by each sweep within BILLING_RENEWAL_GRACE_DAYS (no places meanwhile), then it ends;
 *   - otherwise one period from now (or from the period's end when that is later), at the person's current price.
 * Anything else (the database, a crash) throws: the transaction rolls back and the next sweep settles the plan again.
 */
async function settle(ctx, id) {
    const { db } = ctx;
    const now = ctx.now();
    const p = await db.prepare('SELECT * FROM restream_place_plans WHERE id = ?').get(id);
    if (!p || !(p.status === 'active' || p.status === 'cancelled') || Date.parse(p.period_end) > now) return null;
    const ends = async () => {
        await db.prepare(`UPDATE restream_place_plans SET status = 'expired', auto_renew = false, updated_at = ? WHERE id = ? AND period_end = ? AND ${OPEN}`).run(iso(now), p.id, p.period_end);
        return 'expired';
    };
    const graceMs = Math.max(0, Number(ctx.rates && ctx.rates.renewalGraceDays) || 0) * DAY;
    const late = now - Date.parse(p.period_end);
    // An erased account never renews, also one erased before its plan's stop existed (its deletion receipt says so).
    if (!settings(ctx).enabled || p.status !== 'active' || !p.auto_renew || late > Math.max(DAY, graceMs) || await erased(db, [p.subject])) return await ends();
    let price;
    try { price = await priceFor(ctx, p.subject, null); } catch (e) {
        if (e && e.code === 'billing.plan_unavailable') return await ends();
        throw e;
    }
    if (price.cents > Number(p.price_cents)) return await ends();
    const offer = { places: Number(p.places), price_cents: price.cents, cost_bits: ctx.rates.bitsForValueCents(price.cents), per: UNIT };
    const start = Math.max(Date.parse(p.period_end), now);
    const end = start + PERIOD_DAYS * DAY;
    let res;
    try {
        res = await charge(ctx, { subject: p.subject, idempotencyKey: `restream-places-renew:${p.id}:${p.period_end}`, actor: { principal: 'billing:sweep' }, price, offer, planId: p.id, planStart: p.period_start, start, end, renewal: true });
    } catch (e) {
        if (!e || e.code !== 'billing.insufficient_funds') throw e;
        return graceMs > 0 && late < graceMs ? 'retry' : await ends();
    }
    if (res.replay) return null;
    // price_cents stays what the person approved: the most a renewal may charge.
    await db.prepare(`UPDATE restream_place_plans SET period_end = ?, last_txn = ?, updated_at = ? WHERE id = ? AND period_end = ? AND ${OPEN}`).run(iso(end), res.txn.id, iso(now), p.id, p.period_end);
    await grantEntitlement(db, p.subject, offer.places, start, end, res.txn.id, now);
    return 'renewed';
}

/** Settle every plan whose period has ended (hourly, with the other renewals). */
async function sweep(ctx, { limit = 200, log = console } = {}) {
    const { db } = ctx;
    const out = { renewed: [], expired: [], retry: [], failed: [] };
    const due = await db.prepare(`SELECT id FROM restream_place_plans WHERE ${OPEN} AND period_end <= ? ORDER BY period_end LIMIT ?`).all(iso(ctx.now()), limit);
    for (const { id } of due) {
        try {
            const r = await money(db, async () => await settle(ctx, id));
            if (r) out[r].push(id);
        } catch (e) {
            // Nothing committed for this plan: it stays as it was, and the next sweep settles it.
            out.failed.push(id);
            log.warn(`[Billing] restream places ${id}: not settled this sweep (${(e && e.code) || (e && e.message) || e})`);
        }
    }
    return out;
}

/**
 * An erased account (server/account-data.js, inside the erase transaction): its plans never renew again, so nothing more
 * is charged; the rows and the receipts stay as the money records the books need. Paid places run to the period's end.
 */
async function stopForErasure(t, subjects, nowIso) {
    return await t.exec(`UPDATE restream_place_plans SET status = 'cancelled', auto_renew = false, cancelled_at = COALESCE(cancelled_at, $2), updated_at = $2
        WHERE subject = ANY($1::text[]) AND (status = 'active' OR (status = 'cancelled' AND auto_renew))`, [subjects.map(String), nowIso]);
}

module.exports = { quote, join, cancel, sweep, settle, stopForErasure, of, present, ITEM, KIND, PERIOD_DAYS };
