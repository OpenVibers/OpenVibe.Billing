'use strict';
/**
 * Payments closed reaches what was already open at a provider (ops/payments-open.js; the review of 2026-12-22):
 *
 *   drain()   while closed: every hosted checkout nobody paid is withdrawn at its provider (Stripe expires the session,
 *             Square deletes the payment link; PayPal orders are held, since only Billing captures them; NOWPayments
 *             cannot withdraw an invoice and says so), and every Stripe subscription has its renewals paused at Stripe
 *             (pause_collection void), since Stripe would otherwise charge the card on its own.
 *   resume()  once open again: the pauses drain() made are lifted, for a subscription that is still running here; one
 *             that ended here meanwhile, or whose member or creator was erased, is canceled at Stripe instead, so it never
 *             charges again.
 *   reconcile() the one the hourly job and the staff route call: drain() or resume(), by the current setting.
 *
 * Money already taken is never touched: a session already paid answers 'complete' and its notice settles it; a payment
 * that reaches a provider before its checkout is withdrawn is settled by its notice as always (intents keep their
 * status for that: only 'settled' is ever read by a settlement). Each target is acted on once (payments_pause_actions);
 * a provider refusal is recorded as 'failed' and tried again next time. Nothing here writes the ledger.
 */
const { iso } = require('../ledger');
const { erased } = require('./common');
const intents = require('./intents');
const subscriptions = require('./subscriptions');
const { paymentsOpen } = require('./payments-open');

const HOSTED = ['stripe', 'square', 'paypal', 'nowpayments'];

async function record(ctx, { type, id, provider, ref, action, detail }) {
    const at = iso(ctx.now());
    await ctx.db.prepare(`INSERT INTO payments_pause_actions (target_type, target_id, provider, provider_ref, action, detail, attempts, acted_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT (target_type, target_id) DO UPDATE SET action = excluded.action, detail = excluded.detail, provider_ref = excluded.provider_ref,
            attempts = payments_pause_actions.attempts + 1, acted_at = excluded.acted_at, resumed_at = NULL, resume_action = NULL`)
        .run(type, id, provider, ref || null, action, detail ? String(detail).slice(0, 500) : null, at);
}

/** Withdraw open checkouts and pause Stripe's renewals. No-op while payments are open. */
async function drain(ctx, adapters, { limit = 200 } = {}) {
    const out = { checkouts: {}, subscriptions: {}, skipped: 0, failed: 0 };
    if (paymentsOpen(ctx)) return { ...out, open: true };
    const count = (bucket, action) => { bucket[action] = (bucket[action] || 0) + 1; };

    // Hosted checkouts opened and never settled, not already withdrawn (a failed attempt is tried again).
    const rows = (await ctx.db.prepare(`SELECT i.* FROM payment_intents i
        LEFT JOIN payments_pause_actions a ON a.target_type = 'checkout' AND a.target_id = i.id
        WHERE i.status = 'created' AND i.settled_txn IS NULL AND i.provider_ref IS NOT NULL AND i.provider IN (${HOSTED.map(() => '?').join(', ')})
          AND (a.target_id IS NULL OR a.action = 'failed')
        ORDER BY i.created_at, i.id LIMIT ?`).all(...HOSTED, limit)).map(intents.parse);
    for (const intent of rows) {
        const adapter = adapters[intent.provider];
        // A provider without its keys cannot be asked; it stays listed and is tried when it can be.
        if (!adapter || !adapter.enabled || typeof adapter.closeCheckout !== 'function') { out.skipped++; continue; }
        let r;
        try { r = await adapter.closeCheckout(ctx, intent); }
        catch (e) { r = { action: 'failed', detail: e.message }; out.failed++; }
        await record(ctx, { type: 'checkout', id: intent.id, provider: intent.provider, ref: intent.provider_ref, action: r.action, detail: r.detail });
        // Withdrawn at the provider: the intent says so. Paid ('complete'), held or not withdrawable: left for its notice.
        if (r.action === 'expired' || r.action === 'deleted') await intents.setStatus(ctx, intent.id, r.action === 'expired' ? 'expired' : 'canceled');
        count(out.checkouts, r.action);
    }

    // Stripe renews by itself: pause the renewals of every running Stripe subscription not paused yet.
    const subs = (await ctx.db.prepare(`SELECT s.* FROM subscriptions s
        LEFT JOIN payments_pause_actions a ON a.target_type = 'subscription' AND a.target_id = s.id
        WHERE s.provider = 'stripe' AND s.status IN ('active', 'past_due') AND s.provider_ref IS NOT NULL AND s.cancel_at_period_end = 0
          AND (a.target_id IS NULL OR a.action = 'failed' OR a.resumed_at IS NOT NULL)
        ORDER BY s.id LIMIT ?`).all(limit));
    const stripe = adapters.stripe;
    for (const sub of subs) {
        if (!stripe || !stripe.enabled || typeof stripe.pauseRenewals !== 'function') { out.skipped++; continue; }
        let r;
        try { await stripe.pauseRenewals(sub.provider_ref); r = { action: 'paused' }; }
        catch (e) { r = { action: 'failed', detail: e.message }; out.failed++; }
        await record(ctx, { type: 'subscription', id: sub.id, provider: 'stripe', ref: sub.provider_ref, action: r.action, detail: r.detail });
        count(out.subscriptions, r.action);
    }
    return { ...out, open: false };
}

/** Lift the pauses drain() made, once payments are open. No-op while closed. */
async function resume(ctx, adapters, { limit = 200 } = {}) {
    const out = { resumed: 0, canceled: 0, skipped: 0, failed: 0 };
    if (!paymentsOpen(ctx)) return { ...out, open: false };
    const rows = await ctx.db.prepare(`SELECT * FROM payments_pause_actions
        WHERE target_type = 'subscription' AND action = 'paused' AND resumed_at IS NULL ORDER BY acted_at LIMIT ?`).all(limit);
    const stripe = adapters.stripe;
    for (const row of rows) {
        if (!stripe || !stripe.enabled) { out.skipped++; continue; }
        const sub = await subscriptions.find(ctx.db, row.target_id);
        // An erased member or creator (a deletion receipt) is never running: its renewals are never lifted, it is cancelled.
        // One merged into an account erased before migration 0029 is asked about first (ops/erased.js), also when this runs
        // shortly after boot, before the renewal beat's one-time check: Network unable to answer leaves the pause in place,
        // tried again next time.
        if (sub) {
            try { await require('./erased').assertChecked(ctx, [sub.subscriber, sub.streamer]); } catch (e) {
                out.failed++;
                await ctx.db.prepare('UPDATE payments_pause_actions SET detail = ?, attempts = attempts + 1 WHERE target_type = ? AND target_id = ?')
                    .run(`resume waits: ${String(e.detail || e.message).slice(0, 480)}`, row.target_type, row.target_id);
                continue;
            }
        }
        const running = sub && (sub.status === 'active' || sub.status === 'past_due') && !sub.cancel_at_period_end
            && !await erased(ctx.db, [sub.subscriber, sub.streamer]);
        try {
            // Still running here: Stripe may charge again. Ended here (or erased) meanwhile: Stripe must never charge it again.
            if (running) await stripe.resumeRenewals(row.provider_ref); else await stripe.cancelAtPeriodEnd(row.provider_ref);
        } catch (e) {
            out.failed++;
            await ctx.db.prepare('UPDATE payments_pause_actions SET detail = ?, attempts = attempts + 1 WHERE target_type = ? AND target_id = ?')
                .run(`resume failed: ${String(e.message).slice(0, 480)}`, row.target_type, row.target_id);
            continue;
        }
        await ctx.db.prepare('UPDATE payments_pause_actions SET resumed_at = ?, resume_action = ? WHERE target_type = ? AND target_id = ?')
            .run(iso(ctx.now()), running ? 'resumed' : 'canceled', row.target_type, row.target_id);
        if (running) out.resumed++; else out.canceled++;
    }
    return { ...out, open: true };
}

/** By the current setting: drain while closed, resume once open. */
async function reconcile(ctx, adapters, opts) {
    return paymentsOpen(ctx) ? await resume(ctx, adapters, opts) : await drain(ctx, adapters, opts);
}

/** What staff see: each thing touched and how it stands. */
async function status(ctx) {
    return (await ctx.db.prepare('SELECT * FROM payments_pause_actions ORDER BY acted_at DESC LIMIT 500').all());
}

module.exports = { drain, resume, reconcile, status, HOSTED };
