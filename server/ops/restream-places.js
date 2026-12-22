'use strict';
/**
 * More restream places (migrations/0026; the owner's decision of 2026-12-07 §9; plan-restream-tiers-1208.md step 3).
 * Two places are free; more is a monthly platform subscription paid in Vibes into OpenVibe's revenue, never a creator's.
 * Each paid period is an entitlement of kind 'restream_places' whose scope is the places it brings; OpenVibe.Live reads
 * it with billing.entitlement.check beside a membership's places.
 *
 * Off by default: nothing is sold until config.restreamPlaces.enabled (BILLING_RESTREAM_PLACES=1) and the owner's
 * price-book row 'restream.places' (unit month) both exist. Off, a quote says so and the sweep renews nothing.
 *
 *   quote(ctx, subject, { site })     { available, places, price_cents, full_cents, vibes, per, promotion, plan }
 *   join(ctx, { subject, idempotencyKey, actor, site })   one period; again extends from the period's end
 *   cancel(ctx, { subject })          no renewal; the places stay until the period ends
 *   sweep(ctx)                        renews what is due from Vibes (only while on), or lets it end
 *   of(db, subject, nowMs)            the person's plan now, or null
 */
const { post, requireFunds, money, prefixedId } = require('../ledger');
const { A, BITS, entry, fail } = require('./common');
const memberships = require('./memberships');

const ITEM = 'restream.places';
const KIND = 'restream_places';
const PERIOD_DAYS = 30;
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const settings = (ctx) => (ctx.config && ctx.config.restreamPlaces) || { enabled: false, places: 10 };

function present(row, nowMs) {
    if (!row) return null;
    return {
        id: row.id, places: Number(row.places), status: row.status, auto_renew: Boolean(row.auto_renew),
        period_start: row.period_start, period_end: row.period_end, price_cents: Number(row.price_cents),
        active: (row.status === 'active' || row.status === 'cancelled') && Date.parse(row.period_end) > nowMs,
    };
}

const openOf = (db, subject) => db.prepare("SELECT * FROM restream_place_plans WHERE subject = ? AND status IN ('active', 'cancelled') ORDER BY created_at DESC LIMIT 1").get(subject);

async function of(db, subject, nowMs) {
    const p = present(await openOf(db, subject), nowMs);
    return p && p.active ? p : null;
}

const priceFor = (ctx, subject, site) => memberships.itemPriceFor(ctx.db, subject, ITEM, ctx.now(), { site, what: 'more restream places' });

/** What the Go live page and the 402 offer show: the person's price, or why it cannot be bought now. */
async function quote(ctx, subject, { site = null } = {}) {
    const cfg = settings(ctx);
    const plan = await of(ctx.db, subject, ctx.now());
    if (!cfg.enabled) return { available: false, reason: 'not offered yet', places: cfg.places, plan };
    let price;
    try { price = await priceFor(ctx, subject, site); } catch (e) {
        if (e && e.code === 'billing.plan_unavailable') return { available: false, reason: 'no price yet', places: cfg.places, plan };
        throw e;
    }
    return {
        available: true, places: cfg.places, price_cents: price.cents, full_cents: price.full_cents, vibes: ctx.rates.bitsForValueCents(price.cents) / 100,
        per: 'month', promotion: price.promotion, plan,
    };
}

async function charge(ctx, { subject, places, idempotencyKey, actor, start, renewal, site = null }) {
    const price = await priceFor(ctx, subject, site);
    const bits = ctx.rates.bitsForValueCents(price.cents);
    await requireFunds(ctx.db, A.credit(subject), bits, 'credit');
    const end = start + PERIOD_DAYS * DAY;
    const { txn } = await post(ctx, {
        type: 'subscription',
        idempotencyKey,
        // A subscription to OpenVibe itself: the Vibes go to OpenVibe's revenue, never to a creator.
        entries: [entry(A.credit(subject), -bits), entry(A.revenue(BITS), bits)],
        actor,
        fromSubject: subject,
        toSubject: null,
        metadata: {
            kind: KIND, places, price_cents: price.cents, cost_bits: bits, renewal: Boolean(renewal), period_start: iso(start), period_end: iso(end), rates: ctx.rates.snapshot(),
            ...(price.promotion ? { promotion: { ...price.promotion, full_price_cents: price.full_cents } } : {}),
        },
    });
    return { txn, priceCents: price.cents, end };
}

async function grantEntitlement(db, subject, places, start, end, txnId, nowMs) {
    await db.prepare(`INSERT INTO entitlements (id, subject, kind, scope, subscription_id, starts_at, ends_at, source_txn, created_at)
        VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`).run(prefixedId('ent', nowMs), subject, KIND, String(places), iso(start), iso(end), txnId, iso(nowMs));
}

async function join(ctx, { subject, idempotencyKey, actor, site = null }) {
    const cfg = settings(ctx);
    if (!cfg.enabled) fail(503, 'billing.plan_unavailable', 'more restream places are not offered yet');
    const { db } = ctx;
    return await money(db, async () => {
        const replay = await db.prepare('SELECT id FROM transactions WHERE idempotency_key = ?').get(idempotencyKey);
        if (replay) return { plan: present(await openOf(db, subject), ctx.now()), replay: true };
        const now = ctx.now();
        const open = await openOf(db, subject);
        const running = open && Date.parse(open.period_end) > now;
        // Again while it runs extends from the end already paid, with the places it was bought with.
        const places = running ? Number(open.places) : cfg.places;
        const start = running ? Date.parse(open.period_end) : now;
        const { txn, priceCents, end } = await charge(ctx, { subject, places, idempotencyKey, actor, start, renewal: Boolean(running), site });
        let row;
        if (running) {
            row = await db.prepare("UPDATE restream_place_plans SET status = 'active', auto_renew = true, cancelled_at = NULL, period_end = ?, price_cents = ?, last_txn = ?, updated_at = ? WHERE id = ? RETURNING *")
                .get(iso(end), priceCents, txn.id, iso(now), open.id);
        } else {
            if (open) await db.prepare("UPDATE restream_place_plans SET status = 'expired', auto_renew = false, updated_at = ? WHERE id = ?").run(iso(now), open.id);
            row = await db.prepare(`INSERT INTO restream_place_plans (id, subject, places, status, auto_renew, period_start, period_end, price_cents, last_txn, created_at, updated_at)
                VALUES (?, ?, ?, 'active', true, ?, ?, ?, ?, ?, ?) RETURNING *`).get(prefixedId('rsp', now), subject, places, iso(start), iso(end), priceCents, txn.id, iso(now), iso(now));
        }
        await grantEntitlement(db, subject, places, start, end, txn.id, now);
        return { plan: present(row, now), txn, replay: false };
    });
}

async function cancel(ctx, { subject }) {
    const { db } = ctx;
    const now = ctx.now();
    const open = await openOf(db, subject);
    if (!open) fail(404, 'billing.not_found', 'no restream places to cancel');
    await db.prepare("UPDATE restream_place_plans SET status = 'cancelled', auto_renew = false, cancelled_at = ?, updated_at = ? WHERE id = ?").run(iso(now), iso(now), open.id);
    return { plan: present(await db.prepare('SELECT * FROM restream_place_plans WHERE id = ?').get(open.id), now) };
}

/** Renew what is due from Vibes while the product is on; otherwise, without Vibes or cancelled, it ends. */
async function sweep(ctx, { limit = 200 } = {}) {
    const { db } = ctx;
    const now = ctx.now();
    const on = settings(ctx).enabled;
    const out = { renewed: [], expired: [] };
    const due = await db.prepare("SELECT * FROM restream_place_plans WHERE status IN ('active', 'cancelled') AND period_end <= ? ORDER BY period_end LIMIT ?").all(iso(now), limit);
    for (const p of due) {
        if (on && p.status === 'active' && p.auto_renew) {
            try {
                await money(db, async () => {
                    const start = Date.parse(p.period_end);
                    const { txn, priceCents, end } = await charge(ctx, { subject: p.subject, places: Number(p.places), idempotencyKey: `restream-places-renew:${p.id}:${p.period_end}`, actor: { principal: 'billing:sweep' }, start, renewal: true });
                    await db.prepare('UPDATE restream_place_plans SET period_end = ?, price_cents = ?, last_txn = ?, updated_at = ? WHERE id = ?').run(iso(end), priceCents, txn.id, iso(now), p.id);
                    await grantEntitlement(db, p.subject, Number(p.places), start, end, txn.id, now);
                });
                out.renewed.push(p.id);
                continue;
            } catch {
                // Not enough Vibes (or no price): the plan ends; nothing is owed.
            }
        }
        await db.prepare("UPDATE restream_place_plans SET status = 'expired', auto_renew = false, updated_at = ? WHERE id = ?").run(iso(now), p.id);
        out.expired.push(p.id);
    }
    return out;
}

module.exports = { quote, join, cancel, sweep, of, present, ITEM, KIND, PERIOD_DAYS };
