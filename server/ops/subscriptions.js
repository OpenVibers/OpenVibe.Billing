'use strict';

/**
 * Channel subscriptions and the entitlements they grant (ENTITLEMENT, ADR-012).
 *
 * pay() starts or renews a subscription period, paid either
 *   - from credit:    user_credit:<subscriber> −cost → creator_payable:<streamer> +share,
 *                     platform_revenue +rest;
 *   - from a receipt: money received for the sub (Stripe invoice, site-routed PowerChat tip,
 *                     PayPal …) → creator_payable:<streamer> +share of the base price (the
 *                     site-route fee is platform revenue), the rest platform revenue;
 *   - EXTERNAL:       a tip on the streamer's own PowerChat (route 'direct'): the money never
 *                     touched OpenVibe, so the period is granted with no journal entries.
 * The streamer's share is credited on EVERY paid period — first payment and renewals alike.
 *
 * Entitlement truth is the entitlements table: one row per granted period; a subject is
 * entitled to a streamer while a non-revoked row covers now. It needs nothing from Live.
 *
 * A credit renewal the subscriber cannot pay leaves the subscription past_due for
 * BILLING_RENEWAL_GRACE_DAYS (3 by default; 0 = end it at once): no period covers the grace, so the
 * entitlement is not active, and the sweep retries the same charge under the same key until it is
 * paid or grace_until passes.
 */
const { post, getTxn, requireFunds, iso, prefixedId, money } = require('../ledger');
const { enqueue } = require('../outbox');
const { A, MAX_RECEIPT_CENTS, entry, receiptEntries, fail, positiveInt, erased } = require('./common');
const { summary } = require('./purchases');
const intents = require('./intents');
const tiers = require('./tiers');

const KIND = 'channel_subscription';

function parse(row) { return row ? { ...row, auto_renew: !!row.auto_renew, cancel_at_period_end: !!row.cancel_at_period_end, renewal_attempts: Number(row.renewal_attempts) || 0 } : null; }
async function find(db, id) { return parse(await db.prepare('SELECT * FROM subscriptions WHERE id = ?').get(id)); }
const founders = require('./founders');

async function findPair(db, subscriber, streamer) { return parse(await db.prepare('SELECT * FROM subscriptions WHERE subscriber = ? AND streamer = ?').get(subscriber, streamer)); }
async function findByProviderRef(db, provider, ref) { return ref ? parse(await db.prepare('SELECT * FROM subscriptions WHERE provider = ? AND provider_ref = ?').get(provider, ref)) : null; }

function present(s) {
    if (!s) return null;
    return {
        id: s.id, subscriber: { type: 'user', id: s.subscriber }, streamer: { type: 'user', id: s.streamer }, tier: s.tier,
        provider: s.provider, provider_ref: s.provider_ref || null, route: s.route || null, status: s.status,
        auto_renew: !!s.auto_renew, cancel_at_period_end: !!s.cancel_at_period_end, price_cents: s.price_cents,
        current_period_end: s.current_period_end, grace_until: s.grace_until || null, renewal_failed_at: s.renewal_failed_at || null,
        renewal_attempts: Number(s.renewal_attempts) || 0, created_at: s.created_at, updated_at: s.updated_at,
    };
}

/** Entitlement of `subject` to `streamer` at `ms`. */
async function entitlement(db, subject, streamer, ms) {
    const at = iso(ms);
    const row = await db.prepare(`SELECT MAX(ends_at) AS ends_at, MIN(starts_at) AS starts_at FROM entitlements
        WHERE subject = ? AND kind = ? AND scope = ? AND revoked_at IS NULL AND starts_at <= ? AND ends_at > ?`).get(subject, KIND, streamer, at, at);
    // Chained future periods (a renewal paid early) extend the expiry.
    let expires = row && row.ends_at;
    if (expires) {
        for (;;) {
            const next = (await db.prepare(`SELECT MAX(ends_at) AS e FROM entitlements WHERE subject = ? AND kind = ? AND scope = ? AND revoked_at IS NULL
                AND starts_at <= ? AND ends_at > ?`).get(subject, KIND, streamer, expires, expires)).e;
            if (!next) break;
            expires = next;
        }
    }
    const sub = await findPair(db, subject, streamer);
    return {
        subject: { type: 'user', id: subject }, streamer: { type: 'user', id: streamer }, kind: KIND,
        active: !!expires, expires_at: expires || null, tier: sub ? Number(sub.tier) || 1 : null,
        // past_due: when the sweep stops retrying the renewal. The grace grants no access (active stays false).
        grace_until: sub && sub.status === 'past_due' ? sub.grace_until || null : null,
        subscription: sub ? { id: sub.id, status: sub.status, auto_renew: sub.auto_renew, cancel_at_period_end: sub.cancel_at_period_end, provider: sub.provider } : null,
    };
}

async function activeEntitlements(db, subject, ms) {
    const at = iso(ms);
    return (await Promise.all((await db.prepare(`SELECT DISTINCT scope FROM entitlements WHERE subject = ? AND kind = ? AND revoked_at IS NULL AND starts_at <= ? AND ends_at > ?`)
        .all(subject, KIND, at, at)).map(async (r) => await entitlement(db, subject, r.scope, ms))));
}

/**
 * Pay one period. input: { subscriber, streamer, source: 'credit'|'receipt', tier?, priceCents?, autoRenew?,
 *   receipt?: { provider, receiptRef, paidCents, feeCents, route, providerRef, test, periodEnd },
 *   intentId?, idempotencyKey, actor, sourceEventId, renewal?, renewalOf?: { id, periodEnd } (the sweep's row; 409
 *   billing.renewal_stopped unless it still renews that period) }
 * A payment from Vibes when the member or the creator was erased is refused (410 billing.account_erased). A receipt for
 * one (an erased subject or a deletion receipt) is recorded and the period granted, but the
 * subscription never renews: a receipt that settles late (queued in a freeze, a provider's redelivery) carries the
 * checkout's auto_renew from before the erasure, and must not restart the monthly charges. Nor does it take a Stripe
 * subscription Stripe was not yet told to cancel away from Stripe: the row stays Stripe's, so stopErasedAtStripe still
 * cancels it there. A member or creator never checked against the erasures before migration 0029 is asked about first
 * (ops/erased.js assertChecked: 503 while Network cannot answer, a receipt is then retried).
 */
async function pay(ctx, input) {
    const { db, rates } = ctx;
    const { subscriber, streamer } = input;
    if (subscriber === streamer) fail(422, 'billing.self_dealing', 'you cannot subscribe to yourself');
    await require('./erased').assertChecked(ctx, [subscriber, streamer]);
    return await money(db, async () => {
        const existingTxn = await db.prepare('SELECT id FROM transactions WHERE idempotency_key = ?').get(input.idempotencyKey);
        if (existingTxn) return await result(db, await getTxn(db, existingTxn.id), ctx, true);
        const intent = input.intentId ? await intents.find(db, input.intentId) : null;
        if (intent) intents.refuseIfSettledInLive(intent);
        const r = input.receipt;
        if (r) {
            const dup = await db.prepare('SELECT id FROM transactions WHERE receipt_ref = ?').get(r.receiptRef);
            if (dup) return { ...await result(db, await getTxn(db, dup.id), ctx, true), duplicateReceipt: true };
        }
        const ms = ctx.now();
        const prior = await findPair(db, subscriber, streamer);
        // A sweep's renewal (renewalOf: the row it read) is decided on the row as it is now: a cancel or an erasure
        // (server/account-data.js) that landed since is never charged, and its stop is never undone by this renewal.
        const of = input.renewalOf;
        const gone = await erased(db, [subscriber, streamer]);
        if (of && (gone || !(prior && prior.id === of.id && prior.current_period_end === of.periodEnd && (prior.status === 'active' || prior.status === 'past_due')
            && prior.auto_renew && !prior.cancel_at_period_end))) fail(409, 'billing.renewal_stopped', 'this subscription no longer renews');
        // A join from Vibes by an erased member, or to an erased creator, is refused (nothing charged). A provider receipt
        // is money already taken: it is recorded, and never renews (autoRenew below).
        if (gone && input.source === 'credit') fail(410, 'billing.account_erased', 'the member or the creator was deleted');
        // The tier (ops/tiers.js): the caller's, else the checkout's (a provider settlement), else the running one's.
        const meta0 = (intent && intent.metadata) || {};
        const tier = input.tier != null ? tiers.tierOf(rates, input.tier) : Number(meta0.tier || (prior && prior.tier) || 1);
        const sameTier = !prior || Number(prior.tier || 1) === tier;
        let priceCents;
        if (input.priceCents != null) {
            priceCents = positiveInt(input.priceCents, 'price_cents', 10_000_000);   // a renewal keeps the price it was bought at
        } else if (input.source === 'credit') {
            // One membership per member and creator at one tier: no switching tiers while a paid period runs.
            const running = prior && (prior.status === 'active' || prior.status === 'past_due') && prior.current_period_end && Date.parse(prior.current_period_end) > ms;
            if (running && !sameTier) fail(409, 'billing.tier_change_unsupported', `this member has tier ${prior.tier} until ${prior.current_period_end}; cancel it and join tier ${tier} when it ends`);
            priceCents = await tiers.priceFor(ctx, streamer, tier);
        } else {
            // A provider receipt: what the checkout priced the tier at (the money arrived; it is never refused here).
            priceCents = Number(meta0.tier_price_cents) > 0 ? Number(meta0.tier_price_cents) : (sameTier && prior && prior.price_cents) || rates.subPriceCents;
        }

        let entries = [];
        let provider = 'credit';
        let meta;
        let route = null;
        // A founder (the first 100 streamers, for a year) keeps the whole subscription (ops/founders.js).
        const founder = await founders.activeFounder(db, streamer, ms);
        if (input.source === 'credit') {
            const cost = rates.bitsForValueCents(priceCents);
            const share = founder ? cost : Math.min(cost, rates.subShareBits(priceCents));
            await requireFunds(db, A.credit(subscriber), cost, 'credit');
            entries = [entry(A.credit(subscriber), -cost), entry(A.payable(streamer), share), entry(A.revenue('vibes-bits'), cost - share)];
            meta = { source: 'credit', tier, price_cents: priceCents, cost_bits: cost, share_bits: share, sub_share_pct: founder ? 100 : rates.subSharePct, ...(founder ? { founder: true } : {}) };
        } else if (input.source === 'receipt' && r) {
            provider = r.provider;
            route = r.route || null;
            const paid = positiveInt(r.paidCents, 'amount_cents', MAX_RECEIPT_CENTS);
            const fee = Math.max(0, Math.round(Number(r.feeCents) || 0));
            if (route === 'direct') {
                // EXTERNAL: the streamer holds the money already; nothing touches the journal.
                meta = { source: 'external', tier, route, paid_cents: paid, external: true };
            } else {
                const base = Math.max(0, paid - fee);
                const share = founder ? rates.bitsForValueCents(base) : rates.subShareBits(base);
                entries = receiptEntries(rates, { provider, paidCents: paid, bits: share, target: A.payable(streamer) });
                meta = { source: 'receipt', tier, route, paid_cents: paid, fee_cents: fee, share_base_cents: base, share_bits: share, sub_share_pct: founder ? 100 : rates.subSharePct, ...(founder ? { founder: true } : {}) };
            }
        } else {
            fail(422, 'billing.invalid_input', "source must be 'credit' or 'receipt' (with a receipt)");
        }

        // Period: starts now, or at the end of a still-running period (an early renewal).
        const running = prior && prior.current_period_end && Date.parse(prior.current_period_end) > ms ? Date.parse(prior.current_period_end) : ms;
        const start = running;
        const end = r && r.periodEnd ? Math.max(Date.parse(r.periodEnd), start + 1) : start + rates.subPeriodDays * 86_400_000;
        const renewal = !!(prior && (prior.status === 'active' || prior.status === 'past_due' || input.renewal));

        const { txn } = await post(ctx, {
            type: 'subscription',
            idempotencyKey: input.idempotencyKey,
            entries,
            test: !!(r && r.test),
            actor: input.actor,
            fromSubject: subscriber,
            toSubject: streamer,
            provider: r ? r.provider : null,
            receiptRef: r ? r.receiptRef : null,
            sourceEventId: input.sourceEventId,
            metadata: { ...meta, renewal, period_start: iso(start), period_end: iso(end), intent_id: input.intentId || null, rates: rates.snapshot() },
        });

        const nowIso = iso(ms);
        // A Stripe subscription Stripe was not told to cancel bills the card on its own, whatever pays this period: a
        // payment from another provider (a PowerChat delivery, before the erasure or after it) or from Vibes leaves the
        // row Stripe's, with its Stripe id and its renewal, so a cancel, the payments drain and an erasure
        // (stopErasedAtStripe) still reach Stripe; the payment itself is booked under its own provider above.
        const keepStripe = prior && prior.provider === 'stripe' && prior.provider_ref && !prior.cancel_at_period_end
            && prior.status !== 'canceled' && provider !== 'stripe';
        const autoRenew = gone ? 0 : keepStripe ? (prior.auto_renew ? 1 : 0)
            : input.autoRenew != null ? (input.autoRenew ? 1 : 0) : (prior ? (prior.auto_renew ? 1 : 0) : (input.source === 'credit' ? 1 : 0));
        let sub;
        if (prior) {
            await db.prepare(`UPDATE subscriptions SET provider = ?, provider_ref = COALESCE(?, provider_ref), route = ?, status = 'active', auto_renew = ?,
                    cancel_at_period_end = 0, tier = ?, price_cents = ?, current_period_end = ?, grace_until = NULL, renewal_failed_at = NULL, renewal_attempts = 0,
                    updated_at = ? WHERE id = ?`)
                .run(keepStripe ? 'stripe' : provider, keepStripe ? prior.provider_ref : (r ? r.providerRef || null : null), keepStripe ? prior.route : route,
                    autoRenew, tier, priceCents, iso(end), nowIso, prior.id);
            sub = await find(db, prior.id);
        } else {
            const id = prefixedId('sub', ms);
            await db.prepare(`INSERT INTO subscriptions (id, subscriber, streamer, tier, provider, provider_ref, route, status, auto_renew, cancel_at_period_end,
                    price_cents, current_period_end, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, 0, ?, ?, ?, ?)`)
                .run(id, subscriber, streamer, tier, provider, r ? r.providerRef || null : null, route, autoRenew, priceCents, iso(end), nowIso, nowIso);
            sub = await find(db, id);
        }
        await db.prepare(`INSERT INTO entitlements (id, subject, kind, scope, subscription_id, starts_at, ends_at, source_txn, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(prefixedId('ent', ms), subscriber, KIND, streamer, sub.id, iso(start), iso(end), txn.id, nowIso);
        if (input.intentId) await intents.markSettled(ctx, input.intentId, txn.id);

        if (txn.entries.length) await enqueue(ctx, { event_type: 'billing.transaction.settled', subject: { type: 'transaction', id: txn.id }, payload: summary(txn) });
        await enqueue(ctx, {
            event_type: 'billing.entitlement.changed', subject: { type: 'entitlement', id: `${subscriber}:${KIND}:${streamer}` },
            payload: { ...await entitlement(db, subscriber, streamer, ms), reason: renewal ? 'renewed' : 'granted', transaction_id: txn.id },
        });
        return await result(db, txn, ctx, false);
    });
}

async function result(db, txn, ctx, replay) {
    const ent = await db.prepare('SELECT * FROM entitlements WHERE source_txn = ?').get(txn.id);
    const sub = ent ? await find(db, ent.subscription_id) : null;
    return { txn, subscription: sub, entitlement: sub ? await entitlement(db, sub.subscriber, sub.streamer, ctx.now()) : null, replay };
}

/**
 * Cancel at period end. Stripe subscriptions are cancelled AT STRIPE through the adapter first
 * (Live only flipped a local flag and Stripe kept billing); if Stripe refuses, nothing changes.
 */
async function cancel(ctx, { id, actor }, adapters) {
    const { db } = ctx;
    const sub = await find(db, id);
    if (!sub) fail(404, 'billing.subscription_not_found', `no subscription ${id}`);
    // past_due: cancelling stops the retries; the next sweep ends it.
    if (sub.status !== 'active' && sub.status !== 'past_due') return { subscription: sub, provider_sync: 'not_needed', replay: true };
    let providerSync = 'not_needed';
    if (sub.provider === 'stripe') {
        const stripe = adapters && adapters.stripe;
        if (!stripe || !stripe.enabled) fail(409, 'billing.provider_disabled', 'the Stripe adapter is disabled; cancelling here alone would leave Stripe billing the subscriber');
        if (!sub.provider_ref) fail(409, 'billing.provider_ref_missing', 'this Stripe subscription has no Stripe id to cancel');
        try { await stripe.cancelAtPeriodEnd(sub.provider_ref); }
        catch (e) { fail(502, 'billing.provider_error', `Stripe refused the cancellation: ${e.message}`); }
        providerSync = 'stripe_cancel_at_period_end';
    }
    await money(db, async () => {
        await db.prepare('UPDATE subscriptions SET cancel_at_period_end = 1, auto_renew = 0, updated_at = ? WHERE id = ?').run(iso(ctx.now()), id);
        await enqueue(ctx, {
            event_type: 'billing.subscription.canceled', subject: { type: 'subscription', id },
            payload: { subscription: present(await find(db, id)), provider_sync: providerSync, actor },
        });
    });
    return { subscription: await find(db, id), provider_sync: providerSync, replay: false };
}

/**
 * End (or reactivate) a subscription and say so. `extra` joins the event payload. With `periodEnd`, the change applies
 * only while the row still has that period end (a renewal paid meanwhile wins).
 */
async function setStatus(ctx, id, status, reason, { extra, periodEnd } = {}) {
    const { db } = ctx;
    const sub = await find(db, id);
    if (!sub || sub.status === status) return sub;
    const r = await db.prepare(`UPDATE subscriptions SET status = ?, auto_renew = CASE WHEN ? = 'active' THEN auto_renew ELSE 0 END, grace_until = NULL, updated_at = ?
        WHERE id = ? AND status = ?${periodEnd ? ' AND current_period_end = ?' : ''}`)
        .run(status, status, iso(ctx.now()), id, sub.status, ...(periodEnd ? [periodEnd] : []));
    if (!r.changes) return await find(db, id);
    await enqueue(ctx, {
        event_type: 'billing.entitlement.changed', subject: { type: 'entitlement', id: `${sub.subscriber}:${KIND}:${sub.streamer}` },
        payload: { ...await entitlement(db, sub.subscriber, sub.streamer, ctx.now()), reason: reason || status, ...(extra || {}) },
    });
    return await find(db, id);
}

/**
 * A renewal charge failed: past_due until `graceUntil` (kept from the first failure of the period). The event goes out
 * once, when the subscription turns past_due; a failed retry only counts the attempt. No-op if the row changed since
 * the sweep read it (a renewal paid, the subscription ended, or a concurrent sweep marked it first).
 */
async function markPastDue(ctx, sub, graceUntil) {
    const { db } = ctx;
    return await money(db, async () => {
        const at = iso(ctx.now());
        const r = await db.prepare(`UPDATE subscriptions SET status = 'past_due', grace_until = ?, renewal_failed_at = ?, renewal_attempts = renewal_attempts + 1, updated_at = ?
            WHERE id = ? AND status = ? AND current_period_end = ?`).run(graceUntil, at, at, sub.id, sub.status, sub.current_period_end);
        if (!r.changes || sub.status === 'past_due') return !!r.changes;
        await enqueue(ctx, {
            event_type: 'billing.entitlement.changed', subject: { type: 'entitlement', id: `${sub.subscriber}:${KIND}:${sub.streamer}` },
            payload: { ...await entitlement(db, sub.subscriber, sub.streamer, ctx.now()), reason: 'renewal_failed', grace_until: graceUntil, renewal_period_end: sub.current_period_end },
        });
        return true;
    });
}

/**
 * The renewal key of the period that ends at the subscription's current_period_end: renew:<sub>:<period end>, then
 * renew:<sub>:<period end>:<k> once k charges under the earlier keys were refunded or charged back (a reversal can
 * bring current_period_end back to an end already renewed once; replaying that key would "renew" with no charge and
 * no period). An unreversed charge under a key is that renewal: the key is returned and pay() replays it.
 */
async function renewalKey(db, sub) {
    const base = `renew:${sub.id}:${sub.current_period_end}`;
    for (let k = 0; ; k++) {
        const key = k ? `${base}:${k}` : base;
        const txn = await db.prepare('SELECT id FROM transactions WHERE idempotency_key = ?').get(key);
        if (!txn) return key;
        const reversed = await db.prepare("SELECT 1 AS x FROM transactions WHERE reverses_txn = ? AND type IN ('refund', 'chargeback') LIMIT 1").get(txn.id);
        if (!reversed) return key;
    }
}

/** Revoke the periods a reversed payment granted. Returns the number of periods revoked. */
async function revokeForTxn(ctx, txnId, reason) {
    const { db } = ctx;
    const ents = await db.prepare('SELECT * FROM entitlements WHERE source_txn = ? AND revoked_at IS NULL').all(txnId);
    if (!ents.length) return 0;
    const at = iso(ctx.now());
    for (const e of ents) {
        await db.prepare('UPDATE entitlements SET revoked_at = ?, revoked_reason = ? WHERE id = ?').run(at, reason, e.id);
        const sub = await find(db, e.subscription_id);
        if (sub) {
            const left = (await db.prepare('SELECT MAX(ends_at) AS e FROM entitlements WHERE subscription_id = ? AND revoked_at IS NULL').get(sub.id)).e;
            const stillActive = left && Date.parse(left) > ctx.now();
            await db.prepare('UPDATE subscriptions SET current_period_end = ?, status = ?, auto_renew = CASE WHEN ? THEN auto_renew ELSE 0 END, updated_at = ? WHERE id = ?')
                .run(left || at, stillActive ? sub.status : 'expired', stillActive ? 1 : 0, at, sub.id);
        }
        await enqueue(ctx, {
            event_type: 'billing.entitlement.changed', subject: { type: 'entitlement', id: `${e.subject}:${KIND}:${e.scope}` },
            payload: { ...await entitlement(db, e.subject, e.scope, ctx.now()), reason, revoked_period: { starts_at: e.starts_at, ends_at: e.ends_at } },
        });
    }
    return ents.length;
}

/**
 * Renewal sweep (hourly job). For every active or past_due subscription whose period ended:
 *   - Stripe: Stripe renews itself (invoice.paid); expire only after the grace window;
 *   - cancel-at-period-end / no auto-renew / the member or the creator erased (a deletion receipt, also one recorded
 *     before the erasure stopped subscriptions): end it;
 *   - past_due past grace_until: end it (grace_ended);
 *   - otherwise renew from the subscriber's credit (deterministic key per period, renewalKey), or,
 *     when the credit does not cover the price, past_due until the period end + the renewal grace
 *     (retried on the same key by every later sweep), or end it at once without a grace.
 * Canceled and expired subscriptions are never charged.
 */
async function sweep(ctx, { limit = 200 } = {}) {
    const { db, rates } = ctx;
    const out = { renewed: [], expired: [], canceled: [], past_due: [], skipped: 0 };
    const now = ctx.now();
    const graceMs = Math.max(0, Number(rates.renewalGraceDays) || 0) * 86_400_000;
    const due = (await db.prepare(`SELECT * FROM subscriptions WHERE status IN ('active', 'past_due') AND current_period_end IS NOT NULL AND current_period_end <= ?
        ORDER BY current_period_end LIMIT ?`).all(iso(now), limit)).map(parse);
    for (const sub of due) {
        const end = Date.parse(sub.current_period_end);
        if (sub.provider === 'stripe') {
            if (now - end < rates.stripeGraceDays * 86_400_000) { out.skipped++; continue; }
            await setStatus(ctx, sub.id, 'expired', 'stripe_not_renewed'); out.expired.push(sub.id); continue;
        }
        if (sub.cancel_at_period_end || !sub.auto_renew) {
            const st = sub.cancel_at_period_end ? 'canceled' : 'expired';
            await setStatus(ctx, sub.id, st, st); (st === 'canceled' ? out.canceled : out.expired).push(sub.id); continue;
        }
        if (await erased(db, [sub.subscriber, sub.streamer])) {
            await setStatus(ctx, sub.id, 'canceled', 'account_erased', { periodEnd: sub.current_period_end }); out.canceled.push(sub.id); continue;
        }
        const ended = { periodEnd: sub.current_period_end, extra: { renewal_period_end: sub.current_period_end } };
        if (sub.status === 'past_due' && (!sub.grace_until || now >= Date.parse(sub.grace_until))) {
            await setStatus(ctx, sub.id, 'expired', 'grace_ended', ended); out.expired.push(sub.id); continue;
        }
        try {
            const paid = await pay(ctx, {
                subscriber: sub.subscriber, streamer: sub.streamer, source: 'credit', priceCents: sub.price_cents || rates.subPriceCents,
                autoRenew: true, renewal: true, idempotencyKey: await renewalKey(db, sub), renewalOf: { id: sub.id, periodEnd: sub.current_period_end },
                actor: { principal: 'svc:billing', job: 'renewal-sweep' },
            });
            // A replay means a concurrent sweep already renewed this period: it reports it, this one skips it.
            if (paid.replay) out.skipped++; else out.renewed.push(sub.id);
        } catch (e) {
            // Cancelled, erased or renewed since the list was read: nothing charged; the next sweep settles it as it is.
            // Or a member or creator Network could not be asked about yet (ops/erased.js): nothing charged, tried next sweep.
            if (e.code === 'billing.renewal_stopped' || e.code === 'billing.erased_aliases_unchecked') { out.skipped++; continue; }
            if (e.code !== 'billing.insufficient_funds') throw e;
            const graceUntil = sub.grace_until || iso(end + graceMs);
            if (graceMs > 0 && now < Date.parse(graceUntil)) {
                if (await markPastDue(ctx, sub, graceUntil)) out.past_due.push(sub.id);
                continue;
            }
            await setStatus(ctx, sub.id, 'expired', sub.status === 'past_due' ? 'grace_ended' : 'renewal_insufficient_credit', ended); out.expired.push(sub.id);
        }
    }
    return out;
}

async function list(db, { subscriber, streamer, status } = {}) {
    const where = [];
    const args = [];
    if (subscriber) { where.push('subscriber = ?'); args.push(subscriber); }
    if (streamer) { where.push('streamer = ?'); args.push(streamer); }
    if (status) { where.push('status = ?'); args.push(status); }
    return (await db.prepare(`SELECT * FROM subscriptions ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT 500`).all(...args)).map(parse);
}

/**
 * An erased account (server/account-data.js, inside the erase transaction): a subscription it pays from its Vibes never
 * renews again, nor does a member's subscription to it as a creator (their Vibes would go to an account that is gone);
 * the sweep ends it at the period's end, as a cancel does. A Stripe subscription renews at Stripe: stopErasedAtStripe.
 */
async function stopForErasure(t, subjects, nowIso) {
    return await t.exec(`UPDATE subscriptions SET cancel_at_period_end = 1, auto_renew = 0, updated_at = $2
        WHERE (subscriber = ANY($1::text[]) OR streamer = ANY($1::text[])) AND provider <> 'stripe' AND status IN ('active', 'past_due')
          AND (auto_renew <> 0 OR cancel_at_period_end = 0)`, [subjects.map(String), nowIso]);
}

/**
 * Stripe charges the card on its own, so the erase transaction cannot stop it: on the sweep's beat (frozen or not,
 * server/renewal-beat.js), every Stripe subscription of an erased account (erased_subjects, with the accounts merged into
 * it, or its deletion receipt in account_data_events), as the member or to the
 * creator, that Stripe was not yet told to cancel is cancelled at Stripe at its period's end, then here, as cancel()
 * does. That includes a row the sweep expired here (stripe_not_renewed) while a refusal waited: Stripe still has it and
 * may still charge; only one Stripe itself ended (customer.subscription.deleted: 'canceled') is left alone. A refusal
 * asks Stripe, read only, whether it still bills it: one Stripe shows ended or already cancelling is settled here as if
 * Stripe had taken it; otherwise, or when Stripe cannot be asked, nothing changes and it is tried again on the next
 * beat. With the Stripe adapter off they wait until it is on. A payment
 * Stripe had already started renews the row, and the next beat cancels it again.
 * A row a release before this one handed to another provider while Stripe still billed it (a PowerChat or Vibes payment
 * for the pair replaced provider 'stripe' but kept the Stripe id, pay() keepStripe) is cancelled at Stripe too: its
 * provider_ref is a Stripe subscription id (sub_…) the pair paid a Stripe invoice under, or the Live import brought the
 * row in with it (legacy_live_id: its Stripe payments are Live's history, so before its first Billing invoice the pair has
 * no Stripe transaction here). Once Stripe accepts, the row is Stripe's again, told to cancel, and neither query finds it again.
 */
async function stopErasedAtStripe(ctx, adapters, { limit = 200 } = {}) {
    const { db } = ctx;
    const out = { canceled: 0, failed: 0, skipped: 0 };
    const rows = (await db.prepare(`SELECT s.* FROM subscriptions s WHERE s.provider = 'stripe' AND s.status IN ('active', 'past_due', 'expired')
        AND s.provider_ref IS NOT NULL AND s.cancel_at_period_end = 0
        AND (EXISTS (SELECT 1 FROM erased_subjects x WHERE x.subject = s.subscriber OR x.subject = s.streamer)
          OR EXISTS (SELECT 1 FROM account_data_events e WHERE e.kind = 'deletion' AND (e.subject = s.subscriber OR e.subject = s.streamer)))
        ORDER BY s.id LIMIT ?`).all(limit)).map(parse);
    const handedOver = (await db.prepare(`SELECT s.* FROM subscriptions s WHERE s.provider <> 'stripe' AND left(s.provider_ref, 4) = 'sub_'
        AND (s.legacy_live_id IS NOT NULL
          OR EXISTS (SELECT 1 FROM transactions x WHERE x.type = 'subscription' AND x.provider = 'stripe' AND x.from_subject = s.subscriber AND x.to_subject = s.streamer))
        AND (EXISTS (SELECT 1 FROM erased_subjects x WHERE x.subject = s.subscriber OR x.subject = s.streamer)
          OR EXISTS (SELECT 1 FROM account_data_events e WHERE e.kind = 'deletion' AND (e.subject = s.subscriber OR e.subject = s.streamer)))
        ORDER BY s.id LIMIT ?`).all(limit)).map(parse);
    rows.push(...handedOver);
    const stripe = adapters && adapters.stripe;
    for (const sub of rows) {
        if (!stripe || !stripe.enabled || typeof stripe.cancelAtPeriodEnd !== 'function') { out.skipped++; continue; }
        // A refusal asks Stripe, read only, whether it still bills it (as for the others below): one Stripe shows ended
        // (Live's history holds many, handed over with their Stripe id) is done, so it is not refused on every beat and
        // does not hold a row Stripe still bills out of the batch. A failure to ask is never read as "ended".
        let providerSync = 'stripe_cancel_at_period_end';
        try { await stripe.cancelAtPeriodEnd(sub.provider_ref); }
        catch {
            let bills = true;
            try { if (typeof stripe.stillBills === 'function') bills = await stripe.stillBills(sub.provider_ref); } catch { bills = true; }
            if (bills !== false) { out.failed++; continue; }
            providerSync = 'not_needed';
        }
        await money(db, async () => {
            await db.prepare("UPDATE subscriptions SET provider = 'stripe', cancel_at_period_end = 1, auto_renew = 0, updated_at = ? WHERE id = ?").run(iso(ctx.now()), sub.id);
            await enqueue(ctx, {
                event_type: 'billing.subscription.canceled', subject: { type: 'subscription', id: sub.id },
                payload: { subscription: present(await find(db, sub.id)), provider_sync: providerSync, actor: { principal: 'svc:billing', job: 'account-erased' } },
            });
        });
        out.canceled++;
    }
    // Every other Stripe subscription a checkout of the pair started (its intent keeps the id: checkout.session.completed):
    // a second Stripe checkout for the same pair (the same tier is allowed while one runs) names the newer one on the row,
    // or an operator's receipt replaced the id, and Stripe still bills the card of the one no row names. It is cancelled at
    // Stripe too, once (the intent records it). A refusal asks Stripe, read only, whether it still bills it: one Stripe
    // shows ended is done; otherwise, or when Stripe cannot be asked or does not know it (a key of another mode or
    // account), it is tried again on the next beat.
    // One a row names is the loops' above.
    const ref = "json_extract(i.metadata, '$.stripe_subscription')";
    const others = await db.prepare(`SELECT i.id, ${ref} AS ref FROM payment_intents i
        WHERE i.provider = 'stripe' AND i.kind = 'subscription' AND COALESCE(${ref}, '') <> ''
          AND json_extract(i.metadata, '$.stripe_stopped_at') IS NULL
          AND NOT EXISTS (SELECT 1 FROM subscriptions o WHERE o.provider_ref = ${ref})
          AND (EXISTS (SELECT 1 FROM erased_subjects x WHERE x.subject = i.subject OR x.subject = i.streamer_subject)
            OR EXISTS (SELECT 1 FROM account_data_events e WHERE e.kind = 'deletion' AND (e.subject = i.subject OR e.subject = i.streamer_subject)))
        ORDER BY i.id LIMIT ?`).all(limit);
    for (const other of others) {
        if (!stripe || !stripe.enabled || typeof stripe.cancelAtPeriodEnd !== 'function') { out.skipped++; continue; }
        try { await stripe.cancelAtPeriodEnd(other.ref); }
        catch {
            let bills = true;
            try { if (typeof stripe.stillBills === 'function') bills = await stripe.stillBills(other.ref); } catch { bills = true; }
            if (bills !== false) { out.failed++; continue; }
        }
        await intents.mergeMetadata(ctx, other.id, { stripe_stopped_at: iso(ctx.now()) });
        out.canceled++;
    }
    return out;
}

module.exports = { pay, cancel, sweep, stopForErasure, stopErasedAtStripe, renewalKey, entitlement, activeEntitlements, revokeForTxn, setStatus, find, findPair, findByProviderRef, list, present, KIND };
