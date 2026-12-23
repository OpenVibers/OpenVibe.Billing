'use strict';
/**
 * Whether OpenVibe takes money at all (the owner, 2026-12-22: no purchases by any method until OpenVibe is what it is
 * meant to be). One owner setting, `payments_open` in billing.credits, off by default. While it is off:
 *   - nothing opens a payment: no Vibes purchase, top-up or paid membership of a channel, by any provider;
 *   - an order a person approved before (PayPal) is not captured, so they are not charged;
 *   - checkouts opened before, and Stripe's own renewals, are closed at the provider (ops/payments-drain.js);
 *   - every screen that sells reads WORDS from /api/v1/rates, /api/me/vibes or the wallet and shows them in place of
 *     its form, and every refusal carries them too (details.payments), so a relay can show them as they are.
 * What still works: spending and sending Vibes, refunds, cashouts, and booking a payment that a
 * provider did take (its webhook, or an order captured before), so nobody ever pays for nothing.
 *
 * This module is the one gate. Every route checks it first, and the two places where a provider is asked to take money
 * (openHostedCheckout: a hosted checkout; captureOrder: an approved order) check it again at that moment. The last look
 * is the adapter's own: `admit` runs with nothing awaited between it and the request that takes the money (a sign-in or
 * a location lookup comes before it), so a payment started before the owner closed payments is never made after.
 */
const { fail } = require('./common');

const WORDS = Object.freeze({
    title: 'We\u2019re not taking your money yet',
    message: 'OpenVibe is open source and still being built. We\u2019ll turn payments on when it\u2019s worth paying for.',
});
// Said only when Billing knows no provider was asked to take money for this request.
const REFUSAL = 'We\u2019re not taking payments yet: OpenVibe is still being built. Nothing was charged.';
// Said for a checkout opened before payments closed, whose outcome the provider has not confirmed: never "nothing was charged".
const UNCONFIRMED = 'We\u2019re not taking payments right now. This checkout was opened before we turned them off: if you finished paying, '
    + 'it is credited as soon as the provider confirms it. Do not start another payment.';

const paymentsOpen = (ctx) => !!(ctx && ctx.config && ctx.config.payments && ctx.config.payments.open === true);
/** What a selling screen is told: { open: true }, or closed with the words to show. */
const paymentsState = (ctx) => (paymentsOpen(ctx) ? { open: true } : { open: false, ...WORDS });
/** Called before anything that would take money. 409: a decision, not an outage, so no caller retries it. */
function assertPaymentsOpen(ctx) { if (!paymentsOpen(ctx)) fail(409, 'billing.payments_closed', REFUSAL, { payments: paymentsState(ctx) }); }
/** The refusal for a checkout opened before the close whose payment is not confirmed either way. */
function refuseUnconfirmed(ctx, intent) {
    fail(409, 'billing.payments_closed', UNCONFIRMED, { payments: paymentsState(ctx), intent: intent ? { id: intent.id, status: intent.status } : null });
}

/**
 * Open a provider's hosted checkout for an intent: the one door every seller uses (api/v1.js intents, ops/topups.js,
 * ops/wallet-checkout.js). The pause is read again here, at the moment the provider is contacted; closed, the intent
 * is canceled without a provider ever seeing it. Records the provider's reference (and a payment link's own id, which
 * ops/payments-drain.js needs to withdraw it).
 */
async function openHostedCheckout(ctx, adapter, intent, opts) {
    const intents = require('./intents');
    if (!paymentsOpen(ctx)) {
        await intents.setStatus(ctx, intent.id, 'canceled');
        assertPaymentsOpen(ctx);
    }
    let out;
    try { out = await adapter.createCheckout(ctx, intent, { ...opts, admit: () => assertPaymentsOpen(ctx) }); }
    catch (e) {
        if (e.code === 'billing.payments_closed') await intents.setStatus(ctx, intent.id, 'canceled');
        throw e;
    }
    if (out.providerRef) await intents.setProviderRef(ctx, intent.id, out.providerRef);
    if (out.linkId) await intents.mergeMetadata(ctx, intent.id, { checkout_link_id: out.linkId });
    // Closed while the provider answered: nobody gets the link (so nothing can be paid), and the drain withdraws it.
    assertPaymentsOpen(ctx);
    return out;
}

/**
 * The settlement plan of an approved order (PayPal), read at the moment of capture. Open: capture it. Closed: never
 * capture; ask the provider (read only) whether an earlier request already did. Captured and confirmed: the plan books
 * it (money taken is always booked). Captured but not confirmed: 409 billing.payment_pending. Not captured: the
 * closed refusal, which may then truly say nothing was charged. A provider that cannot be asked: 502, not confirmed.
 * The payer or the creator erased (or merged into an erased account, ops/erased.js): never captured either, decided
 * before the capture and again right before its request; answered as closed is, with 410 billing.account_erased.
 */
async function captureOrder(ctx, adapter, intent) {
    const parties = [intent.subject, intent.streamer_subject];
    const isErased = async () => {
        await require('./erased').assertChecked(ctx, parties);
        return await require('./common').erased(ctx.db, parties);
    };
    let gone = false;
    if (paymentsOpen(ctx)) {
        gone = await isErased();
        if (!gone) {
            const stillAllowed = async () => { if (await isErased()) { gone = true; fail(410, 'billing.account_erased', 'the account was deleted'); } };
            try { return await adapter.capture(ctx, intent, { stillAllowed, admit: () => assertPaymentsOpen(ctx) }); }
            catch (e) { if (e.code !== 'billing.payments_closed' && e.code !== 'billing.account_erased') throw e; }   // closed or erased on the way: below
        }
    }
    const refuseErased = (words) => fail(410, 'billing.account_erased', words, { intent: { id: intent.id, status: intent.status } });
    if (typeof adapter.lookup !== 'function') {
        if (gone) refuseErased('The account was deleted, so this order is not captured.');
        refuseUnconfirmed(ctx, intent);
    }
    let state;
    try { state = await adapter.lookup(ctx, intent); }
    catch (e) { fail(502, 'billing.provider_error', `${adapter.name}: the payment could not be confirmed: ${e.message}`); }
    if (state.captured && state.plan) return state.plan;
    if (state.captured) fail(409, 'billing.payment_pending', 'Your payment is not confirmed yet. Do not start another payment.');
    if (gone) refuseErased('The account was deleted, so this order is not captured. Nothing was charged.');
    assertPaymentsOpen(ctx);
    return null;
}

/** The same words on Billing's own pages (/policy, /prices), above the prices, which stay as information. */
function closedNotice(config) {
    if (config && config.payments && config.payments.open === true) return '';
    return `<section class="closed" aria-labelledby="closed-h" style="border:1px solid var(--accent);border-radius:16px;padding:18px 20px;margin:0 0 24px;background:var(--card)">
<h2 id="closed-h" style="margin:0 0 6px;font-size:1.35rem">${WORDS.title}</h2>
<p style="margin:0;color:var(--fg)">${WORDS.message}</p>
<p style="margin:8px 0 0">The prices below are what things will cost then.</p></section>`;
}

module.exports = { closedNotice, paymentsOpen, paymentsState, assertPaymentsOpen, refuseUnconfirmed, openHostedCheckout, captureOrder, WORDS, REFUSAL, UNCONFIRMED };
