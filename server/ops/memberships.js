'use strict';
/**
 * Memberships (migrations/0021; the owner's decision of 2026-12-07 §10; design ~/Claude/Notes/plan-memberships-1208.md).
 *
 *   join(ctx, { subject, plan, idempotencyKey, actor })   one period paid in Vibes (user_credit → platform revenue,
 *        never a creator), at the person's price from the price book (the prices when they joined are the most they
 *        pay); an entitlement of kind 'membership', scope = the plan, for the period. A member who joins again extends
 *        from their period's end; a change of plan starts the new plan now and ends the old one.
 *   cancel(ctx, { subject })          no renewal; the membership stays until its period ends
 *   sweep(ctx)                        renews what is due (auto_renew) from Vibes, or lets it expire
 *   of(db, subject, nowMs)            the person's membership now, or null
 */
const { post, requireFunds, money, prefixedId } = require('../ledger');
const { A, BITS, entry, fail, erased } = require('./common');
const priceBook = require('./price-book');
const promotions = require('./promotions');

const PLANS = ['plus', 'pro'];
const PERIOD_DAYS = 30;
const DAY = 86_400_000;
const KIND = 'membership';
const iso = (ms) => new Date(ms).toISOString();

function present(row, nowMs) {
    if (!row) return null;
    return {
        id: row.id, plan: row.plan, status: row.status, auto_renew: Boolean(row.auto_renew),
        period_start: row.period_start, period_end: row.period_end, price_cents: Number(row.price_cents),
        active: (row.status === 'active' || row.status === 'cancelled') && Date.parse(row.period_end) > nowMs,
    };
}

async function openOf(db, subject) {
    return db.prepare("SELECT * FROM memberships WHERE subject = ? AND status IN ('active', 'cancelled') ORDER BY created_at DESC LIMIT 1").get(subject);
}

async function of(db, subject, nowMs) {
    const row = await openOf(db, subject);
    const p = present(row, nowMs);
    return p && p.active ? p : null;
}

/**
 * The person's monthly price for a plan, in cents: the price book's (their locked price if it is lower), then the
 * largest running promotion they get on it (ops/promotions.js; `site` is where they join from, else only every-site
 * ones). { cents, full_cents, promotion: { id, title, percent_off, ends_at, off_cents } | null }.
 */
async function priceFor(db, subject, plan, nowMs, { site = null } = {}) {
    return await itemPriceFor(db, subject, `membership.${plan}`, nowMs, { site, what: `the ${plan} membership` });
}

/**
 * The same for any price-book item (restream places too, ops/restream-places.js). With `unit`, only a row priced in that
 * unit is a price: a row in another unit (an hourly row for a monthly plan) is no price at all, never charged per month.
 */
async function itemPriceFor(db, subject, item, nowMs, { site = null, what = item, unit = null } = {}) {
    const mine = await priceBook.forSubject(db, subject, { nowMs });
    const row = mine.prices.find((p) => p.item === item && p.kind === 'unit_price_nano');
    if (!row) fail(503, 'billing.plan_unavailable', `${what} has no price yet`);
    if (unit && (row.unit || null) !== unit) fail(503, 'billing.plan_unavailable', `${what} has no price per ${unit}`);
    const full = Math.ceil(Number(BigInt(row.value)) / 1e7);
    const member = Boolean(await of(db, subject, nowMs));
    const promo = await promotions.bestFor(db, { subject, item, site, member }, nowMs);
    const out = promotions.applyCents(full, promo);
    if (!promo || !out.off_cents) return { cents: full, full_cents: full, promotion: null };
    return { cents: out.cents, full_cents: full, promotion: { id: promo.id, title: promo.title, percent_off: promo.percent_off, ends_at: promo.ends_at, off_cents: out.off_cents } };
}

/** The person's monthly price for a plan, in cents, after any promotion (priceFor). */
async function priceCentsFor(db, subject, plan, nowMs, opts) {
    return (await priceFor(db, subject, plan, nowMs, opts)).cents;
}

/** One period of a plan, paid from the person's Vibes. */
async function charge(ctx, { subject, plan, idempotencyKey, actor, start, renewal, site = null }) {
    const { db, rates } = ctx;
    const price = await priceFor(db, subject, plan, ctx.now(), { site });
    const priceCents = price.cents;
    const bits = rates.bitsForValueCents(priceCents);
    await requireFunds(db, A.credit(subject), bits, 'credit');
    const end = start + PERIOD_DAYS * DAY;
    const { txn } = await post(ctx, {
        type: 'subscription',
        idempotencyKey,
        // A membership is a subscription to OpenVibe itself: the Vibes go to OpenVibe's revenue, never to a creator.
        entries: [entry(A.credit(subject), -bits), entry(A.revenue(BITS), bits)],
        actor,
        fromSubject: subject,
        toSubject: null,
        metadata: {
            kind: KIND, plan, price_cents: priceCents, cost_bits: bits, renewal: Boolean(renewal), period_start: iso(start), period_end: iso(end), rates: rates.snapshot(),
            // A promotion is its own line on the receipt: what it is, how much it took off, the price before it.
            ...(price.promotion ? { promotion: { ...price.promotion, full_price_cents: price.full_cents } } : {}),
        },
    });
    return { txn, priceCents, end };
}

/**
 * A paid period's AI credit (plan §A3: Plus $2.50, Pro $6), held before the member's Vibes by every AI and compute hold
 * (ops/credits.js). A renewal first lapses what the period before left; an ended membership lapses its remainder.
 */
async function grantCredit(ctx, subject, plan, key, { lapseKey = null } = {}) {
    const credits = require('./credits');
    const cfg = (ctx.config && ctx.config.credits) || {};
    if (cfg.memberCredit === false) return;
    if (lapseKey) await credits.memberLapse(ctx, subject, lapseKey);
    const nano = (cfg.memberCreditNano && cfg.memberCreditNano[plan]) || (plan === 'pro' ? '6000000000' : '2500000000');
    await credits.memberGrant(ctx, subject, nano, key, { plan });
}

async function grantEntitlement(db, subject, plan, start, end, txnId, nowMs) {
    await db.prepare(`INSERT INTO entitlements (id, subject, kind, scope, subscription_id, starts_at, ends_at, source_txn, created_at)
        VALUES (?, ?, ?, ?, NULL, ?, ?, ?, ?)`).run(prefixedId('ent', nowMs), subject, KIND, plan, iso(start), iso(end), txnId, iso(nowMs));
}

async function join(ctx, { subject, plan, idempotencyKey, actor, site = null }) {
    if (!PLANS.includes(plan)) fail(422, 'billing.invalid_input', `plan must be one of ${PLANS.join(', ')}`);
    const { db } = ctx;
    // An alias of an account erased before migration 0029 that nothing has asked Network about yet (ops/erased.js).
    await require('./erased').assertChecked(ctx, [subject]);
    return await money(db, async () => {
        const replay = await db.prepare('SELECT id FROM transactions WHERE idempotency_key = ?').get(idempotencyKey);
        if (replay) return { membership: present(await openOf(db, subject), ctx.now()), replay: true };
        // An erased account (or one merged into it) never joins again: a token still valid after the erasure, or a trusted
        // service, would otherwise charge the Vibes it left behind.
        if (await erased(db, [subject])) fail(410, 'billing.account_erased', 'this account was deleted');
        const now = ctx.now();
        const open = await openOf(db, subject);
        const same = open && open.plan === plan && Date.parse(open.period_end) > now;
        // The same plan again extends from the end of the period already paid; another plan starts now.
        const start = same ? Date.parse(open.period_end) : now;
        const { txn, priceCents, end } = await charge(ctx, { subject, plan, idempotencyKey, actor, start, renewal: Boolean(same), site });
        if (open && !same) {
            await db.prepare("UPDATE memberships SET status = 'expired', auto_renew = false, updated_at = ? WHERE id = ?").run(iso(now), open.id);
            await db.prepare("UPDATE entitlements SET ends_at = ? WHERE subject = ? AND kind = ? AND scope = ? AND ends_at > ? AND revoked_at IS NULL").run(iso(now), subject, KIND, open.plan, iso(now));
        }
        let row;
        if (same) {
            await db.prepare("UPDATE memberships SET status = 'active', auto_renew = true, cancelled_at = NULL, period_end = ?, price_cents = ?, last_txn = ?, updated_at = ? WHERE id = ?")
                .run(iso(end), priceCents, txn.id, iso(now), open.id);
            row = await db.prepare('SELECT * FROM memberships WHERE id = ?').get(open.id);
        } else {
            row = await db.prepare(`INSERT INTO memberships (id, subject, plan, status, auto_renew, period_start, period_end, price_cents, last_txn, created_at, updated_at)
                VALUES (?, ?, ?, 'active', true, ?, ?, ?, ?, ?, ?) RETURNING *`).get(prefixedId('mbr', now), subject, plan, iso(start), iso(end), priceCents, txn.id, iso(now), iso(now));
        }
        await grantEntitlement(db, subject, plan, start, end, txn.id, now);
        // Another plan ends the one before: its credit lapses, then this period's is granted.
        await grantCredit(ctx, subject, plan, `join:${idempotencyKey}`, { lapseKey: open && !same ? `switch:${open.id}:${iso(now)}` : null });
        return { membership: present(row, now), txn, replay: false };
    });
}

async function cancel(ctx, { subject }) {
    const { db } = ctx;
    const now = ctx.now();
    const open = await openOf(db, subject);
    if (!open) fail(404, 'billing.not_found', 'no membership to cancel');
    await db.prepare("UPDATE memberships SET status = 'cancelled', auto_renew = false, cancelled_at = ?, updated_at = ? WHERE id = ?").run(iso(now), iso(now), open.id);
    return { membership: present(await db.prepare('SELECT * FROM memberships WHERE id = ?').get(open.id), now) };
}

/** Renew what is due from Vibes; a member without enough Vibes, or who cancelled, ends at the period's end. */
async function sweep(ctx, { limit = 200 } = {}) {
    const { db } = ctx;
    const now = ctx.now();
    const out = { renewed: [], expired: [] };
    const due = await db.prepare("SELECT * FROM memberships WHERE status IN ('active', 'cancelled') AND period_end <= ? ORDER BY period_end LIMIT ?").all(iso(now), limit);
    for (const m of due) {
        if (m.status === 'active' && m.auto_renew) {
            let stale = false;
            try {
                await money(db, async () => {
                    stale = false;
                    // Decided on the row as it is now, not on the list read above: a cancel or an erasure (server/account-data.js)
                    // that landed since is never charged, and a period renewed meanwhile is not renewed twice. An account erased
                    // before the erasure stopped memberships (its row still renews) is known by its deletion receipt.
                    const cur = await db.prepare('SELECT status, auto_renew, period_end FROM memberships WHERE id = ?').get(m.id);
                    if (!cur || cur.period_end !== m.period_end || !(cur.status === 'active' || cur.status === 'cancelled')) { stale = true; return; }
                    if (cur.status !== 'active' || !cur.auto_renew || await erased(db, [m.subject])) fail(409, 'billing.renewal_stopped', 'the membership no longer renews');
                    const start = Date.parse(m.period_end);
                    const { txn, priceCents, end } = await charge(ctx, { subject: m.subject, plan: m.plan, idempotencyKey: `membership-renew:${m.id}:${m.period_end}`, actor: { principal: 'billing:sweep' }, start, renewal: true });
                    await db.prepare('UPDATE memberships SET period_end = ?, price_cents = ?, last_txn = ?, updated_at = ? WHERE id = ?').run(iso(end), priceCents, txn.id, iso(now), m.id);
                    await grantEntitlement(db, m.subject, m.plan, start, end, txn.id, now);
                    await grantCredit(ctx, m.subject, m.plan, `renew:${m.id}:${m.period_end}`, { lapseKey: `renew:${m.id}:${m.period_end}` });
                });
                if (stale) continue;
                out.renewed.push(m.id);
                continue;
            } catch (err) {
                // Not enough Vibes (or a price gone): the membership ends; nothing is owed.
            }
        }
        await db.prepare("UPDATE memberships SET status = 'expired', auto_renew = false, updated_at = ? WHERE id = ?").run(iso(now), m.id);
        try { await money(db, async () => { await require('./credits').memberLapse(ctx, m.subject, `expired:${m.id}:${m.period_end}`); }); } catch { /* the next sweep tries again */ }
        out.expired.push(m.id);
    }
    return out;
}

/**
 * An erased account (server/account-data.js, inside the erase transaction): its membership never renews again, so its
 * Vibes are never charged; the row and the receipts stay as money records. The paid period runs to its end.
 */
async function stopForErasure(t, subjects, nowIso) {
    return await t.exec(`UPDATE memberships SET status = 'cancelled', auto_renew = false, cancelled_at = COALESCE(cancelled_at, $2), updated_at = $2
        WHERE subject = ANY($1::text[]) AND (status = 'active' OR (status = 'cancelled' AND auto_renew))`, [subjects.map(String), nowIso]);
}

module.exports = { join, cancel, sweep, stopForErasure, of, present, priceFor, priceCentsFor, itemPriceFor, PLANS, PERIOD_DAYS, KIND };
