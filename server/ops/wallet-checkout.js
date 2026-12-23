'use strict';
const crypto = require('crypto');
const { fail, positiveInt } = require('./common');
const { idempotencyKey } = require('./balance');
const { topupTerms } = require('./credits');
const intents = require('./intents');
const { paymentsOpen, paymentsState, assertPaymentsOpen, refuseUnconfirmed, openHostedCheckout, captureOrder } = require('./payments-open');

function offers(ctx, adapters, subject) {
    const terms = topupTerms(ctx), open = paymentsOpen(ctx);
    return {
        // Closed: no provider is offered, and the wallet shows these words in place of its form (payments-open.js).
        payments: paymentsState(ctx),
        // Each provider names the hosts its hosted checkout may use; the wallet follows a checkout_url only to one
        // of them (or to Billing itself) and refuses anything else.
        providers: Object.values(adapters).filter((a) => open && a.enabled && a.createCheckout).map((a) => ({ name: a.name, hosts: Array.isArray(a.checkoutHosts) ? a.checkoutHosts : [] })),
        // The card processor's fee is added to the price at checkout (rates.processingFeeCents): the wallet shows it as
        // its own line. scale: how the amounts read (2 at par: 400 Vibes show as 4.00). next: an announced change.
        vibes: { minimum: ctx.rates.minPurchaseBits, maximum: ctx.rates.maxBits, price_tiers: ctx.rates.priceTiers,
            processing_fee: { pct: ctx.rates.processingFeePct, cents: ctx.rates.processingFeeFixedCents }, scale: ctx.rates.vibesScale,
            ...(ctx.rates.paypalFeePct || ctx.rates.paypalFeeFixedCents ? { paypal_fee: { pct: ctx.rates.paypalFeePct, cents: ctx.rates.paypalFeeFixedCents, total_rounded_up_to_cents: ctx.rates.paypalRoundCents } } : {}),
            creator_receives_pct: 100 - ctx.rates.creatorFeePct,
            ...(ctx.rates.schedule && ctx.rates.schedule.next ? { next: { from: new Date(ctx.rates.schedule.from).toISOString(), price_tiers: ctx.rates.schedule.next.priceTiers,
                processing_fee: { pct: ctx.rates.schedule.next.processingFeePct, cents: ctx.rates.schedule.next.processingFeeFixedCents }, creator_receives_pct: 100 - ctx.rates.schedule.next.creatorFeePct,
                ...(ctx.rates.schedule.next.paypalFeePct || ctx.rates.schedule.next.paypalFeeFixedCents ? { paypal_fee: { pct: ctx.rates.schedule.next.paypalFeePct, cents: ctx.rates.schedule.next.paypalFeeFixedCents, total_rounded_up_to_cents: ctx.rates.schedule.next.paypalRoundCents } } : {}),
                policy_url: `${ctx.config.baseUrl}/policy` } } : {}) },
        topup: { enabled: !!(open && require('./common').creditsOpenFor(ctx.config, subject) && terms.enabled && terms.configured),
            amounts_cents: terms.configured ? terms.amountsCents : [], fee_bps: terms.feeBps },
    };
}

// The refusals that leave nothing behind a claimed key (see checkout's catch).
const RELEASED = new Set(['billing.payments_closed', 'billing.erased_aliases_unchecked', 'billing.account_erased']);

async function checkout(ctx, adapters, subject, kind, input) {
    const key = idempotencyKey(input.idempotency_key);
    const provider = String(input.provider || '');
    const amount = positiveInt(kind === 'vibes' ? input.vibes : input.amount_cents, kind === 'vibes' ? 'vibes' : 'amount_cents');
    const hash = crypto.createHash('sha256').update(JSON.stringify({ kind, provider, amount })).digest('hex');
    // A retry is answered from what this key already did, before the pause is read: a checkout opened before the owner
    // closed payments is never reported as "nothing was charged" (ops/payments-open.js).
    const old = await ctx.db.prepare('SELECT * FROM wallet_checkouts WHERE subject = ? AND idempotency_key = ?').get(subject, key);
    if (old) {
        if (old.request_hash !== hash) fail(409, 'billing.key_reused', 'This key names a different checkout');
        if (!old.response) fail(409, 'billing.checkout_pending', 'The original checkout is being confirmed. Do not start another payment.');
        const first = typeof old.response === 'string' ? JSON.parse(old.response) : old.response;
        if (paymentsOpen(ctx)) return first;
        // Closed: the intent as it stands now. Paid: say so. Not confirmed: say that, and hand out no checkout again.
        const intent = first.intent && first.intent.id ? await intents.find(ctx.db, first.intent.id) : null;
        if (intent && intent.status === 'settled') return { ...first, intent: intents.present(intent), checkout_url: null, payments: paymentsState(ctx) };
        refuseUnconfirmed(ctx, intent);
    }
    assertPaymentsOpen(ctx);
    if (ctx.config.authority !== 'billing') fail(409, 'billing.not_authoritative', 'Billing is not the active ledger');
    await require('./wallet-freeze').assertWalletWritable(ctx);
    const adapter = adapters[provider];
    if (!adapter || !adapter.enabled || !adapter.createCheckout) fail(409, 'billing.provider_disabled', 'Choose an available checkout provider');
    const available = offers(ctx, adapters, subject);
    if (kind === 'vibes' && (amount < available.vibes.minimum || amount > available.vibes.maximum)) fail(422, 'billing.invalid_amount', 'Choose an offered Vibes amount');
    if (kind === 'topup' && (!available.topup.enabled || !available.topup.amounts_cents.includes(amount))) fail(422, 'billing.amount_not_allowed', 'Choose an offered top-up');
    const claimed = await ctx.db.prepare(`INSERT INTO wallet_checkouts (subject, idempotency_key, request_hash, created_at)
        VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING subject`).get(subject, key, hash, new Date(ctx.now()).toISOString());
    if (!claimed) fail(409, 'billing.checkout_pending', 'The original checkout is being confirmed');
    // Persist the claim before contacting a provider. An uncertain result is never retried as a second checkout.
    let result;
    try {
        if (kind === 'topup') {
            result = await require('./topups').startTopup(ctx, adapters, { subject, provider, amount_cents: amount });
        } else {
            const intent = await intents.create(ctx, { subject, provider, kind: 'purchase', bits: amount });
            const opened = await openHostedCheckout(ctx, adapter, intent, { name: `${amount} Vibes`,
                successUrl: `${ctx.config.baseUrl}/checkout/success`, cancelUrl: `${ctx.config.baseUrl}/checkout/cancel`,
                ipnUrl: `${ctx.config.baseUrl}/webhooks/${adapter.name}` });
            result = { intent: intents.present(await intents.find(ctx.db, intent.id)), checkout_url: opened.url || null };
        }
    } catch (e) {
        // Refused before any provider was contacted, so nothing can be paid, the result is certain and the claim is
        // released: payments closed after the claim (the same key opens the checkout the day payments open, instead of
        // "pending" forever), or the account erased or not yet checkable against the erasures (ops/erased.js: intents.js
        // refuses before it writes an intent; the same key answers 410 again, or opens the checkout once Network answers).
        if (RELEASED.has(e.code)) {
            await ctx.db.prepare('DELETE FROM wallet_checkouts WHERE subject = ? AND idempotency_key = ? AND response IS NULL').run(subject, key);
        }
        throw e;
    }
    await ctx.db.prepare('UPDATE wallet_checkouts SET response = ? WHERE subject = ? AND idempotency_key = ?')
        .run(JSON.stringify(result), subject, key);
    return result;
}

async function completeReturn(ctx, adapters, token) {
    if (token == null) return; // Providers with webhook settlement need no browser capture.
    if (typeof token !== 'string' || !/^[A-Za-z0-9_-]{6,128}$/.test(token)) fail(422, 'billing.invalid_order', 'Invalid payment return');
    const intent = await intents.findByProviderRef(ctx.db, 'paypal', token);
    if (!intent) fail(404, 'billing.intent_not_found', 'Payment order not found');
    if (intent.settled_txn) return;
    await require('./wallet-freeze').assertWalletWritable(ctx);
    const adapter = adapters.paypal;
    if (!adapter || !adapter.enabled || !adapter.capture) fail(409, 'billing.provider_disabled', 'PayPal is unavailable');
    // The token only selects a server-owned intent. PayPal verifies the buyer's approval and the paid amount. Closed, the
    // order is not captured; one an earlier return already captured is booked (ops/payments-open.js captureOrder).
    const plan = await captureOrder(ctx, adapter, intent);
    if (!['purchase', 'credits_topup'].includes(plan.effect)) fail(409, 'billing.payment_pending', 'Payment is not confirmed yet');
    await require('../ledger').money(ctx.db, () => require('../providers').applyPlan(ctx, plan, { id: null }));
}

module.exports = { offers, checkout, completeReturn };
