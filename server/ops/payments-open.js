'use strict';
/**
 * Whether OpenVibe takes money at all (the owner, 2026-12-22: no purchases by any method until OpenVibe is what it is
 * meant to be). One owner setting, `payments_open` in billing.credits, off by default. While it is off:
 *   - nothing opens a payment: no Vibes purchase, top-up or paid membership of a channel, by any provider;
 *   - an order a person approved before (PayPal) is not captured, so they are not charged;
 *   - every screen that sells reads WORDS from /api/v1/rates or the wallet and shows them in place of its form.
 * What still works: spending and sending Vibes people already have, refunds, cashouts, and booking a payment that a
 * provider did take (its webhook), so nobody ever pays for nothing.
 */
const { fail } = require('./common');

const WORDS = Object.freeze({
    title: 'Not for sale yet, on purpose',
    message: 'We\u2019re building OpenVibe into everything we dreamed it could be, and we want to earn your money before we ever take it. '
        + 'So for now we accept no payments at all: no cards, no PayPal, no crypto. Come in, make things, and tell us what you\u2019d love to see next. '
        + 'The shop opens the day we\u2019re proud of every corner of it.',
    note: 'Vibes you already have work as always.',
});
const REFUSAL = 'We\u2019re not taking payments yet, on purpose: we want OpenVibe to be everything we dreamed it could be before we take your money. '
    + 'Nothing was charged, and Vibes you already have work as always.';

const paymentsOpen = (ctx) => !!(ctx && ctx.config && ctx.config.payments && ctx.config.payments.open === true);
/** What a selling screen is told: { open: true }, or closed with the words to show. */
const paymentsState = (ctx) => (paymentsOpen(ctx) ? { open: true } : { open: false, ...WORDS });
/** Called before anything that would take money. 409: a decision, not an outage, so no caller retries it. */
function assertPaymentsOpen(ctx) { if (!paymentsOpen(ctx)) fail(409, 'billing.payments_closed', REFUSAL); }

/** The same words on Billing's own pages (/policy, /prices), above the prices, which stay as information. */
function closedNotice(config) {
    if (config && config.payments && config.payments.open === true) return '';
    return `<section class="closed" aria-labelledby="closed-h" style="border:1px solid var(--accent);border-radius:16px;padding:18px 20px;margin:0 0 24px;background:var(--card)">
<h2 id="closed-h" style="margin:0 0 6px;font-size:1.35rem">${WORDS.title}</h2>
<p style="margin:0;color:var(--fg)">${WORDS.message}</p>
<p style="margin:8px 0 0">${WORDS.note} The prices below are what things will cost once we open.</p></section>`;
}

module.exports = { closedNotice, paymentsOpen, paymentsState, assertPaymentsOpen, WORDS, REFUSAL };
