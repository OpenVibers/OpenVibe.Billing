'use strict';
// No money in, by any method, until the owner opens payments (2026-12-22): every way to start or finish a payment is
// refused before a provider hears of it, nobody is charged, and every screen gets the same words. What people already
// have keeps working, and a payment a provider did take is still booked.
const assert = require('assert');
const { boot } = require('./helpers/app');

(async () => {
    const app = await boot({ stripe: true, env: {
        BILLING_PAYMENTS_OPEN: '', BILLING_AUTHORITY: 'billing', BILLING_CREDITS: '1', BILLING_CREDITS_TOPUP: '1', BILLING_CREDITS_TOPUP_AMOUNTS_CENTS: '1000', BILLING_CREDITS_TOPUP_FEE_BPS: '0', BILLING_VIBES_FROM_BALANCE: '1',
        PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: 's', PAYPAL_WEBHOOK_ID: 'w', PAYPAL_API_BASE: 'http://127.0.0.1:9', NOWPAYMENTS_API_KEY: 'k', NOWPAYMENTS_IPN_SECRET: 's', NOWPAYMENTS_API_BASE: 'http://127.0.0.1:9',
    } });
    const { WORDS, REFUSAL } = require('../server/ops/payments-open');
    const intents = require('../server/ops/intents'), wallet = require('../server/ops/wallet-checkout');
    const count = async (table) => Number((await app.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).n);
    const closed = (e) => e.code === 'billing.payments_closed' && e.status === 409;
    try {
        const me = app.user(1, 'me'), other = app.user(2, 'other');
        for (const provider of ['stripe', 'paypal', 'nowpayments', 'powerchat']) {
            for (const body of [{ provider, kind: 'purchase', subject: me, bits: 1000 }, { provider, kind: 'subscription', subject: me, streamer: other }]) {
                const r = await app.call('POST', '/api/v1/intents', { body });
                assert.deepStrictEqual([r.status, r.json.code, r.json.detail], [409, 'billing.payments_closed', REFUSAL], `${provider} ${body.kind}`);
            }
        }
        for (const kind of ['vibes', 'topup']) await assert.rejects(wallet.checkout(app.ctx, {}, me.id, kind, { provider: 'stripe', vibes: 1000, amount_cents: 1000, idempotency_key: 'closed-key-000001' }), closed, kind);
        await assert.rejects(require('../server/ops/topups').startTopup(app.ctx, {}, { subject: me, provider: 'stripe', amount_cents: 1000 }), closed);
        await assert.rejects(require('../server/ops/balance').buyVibes(app.ctx, { subject: me.id, vibes: 1000, idempotencyKey: 'closed-key-000002' }), closed);
        assert.deepStrictEqual([await count('payment_intents'), await count('wallet_checkouts')], [0, 0], 'no payment was started, and the key stays free for the day payments open');

        // An order approved at PayPal before: never captured while closed. PayPal cannot be asked here (its address answers
        // nobody), so Billing cannot know whether an earlier return captured it: it says not confirmed, never "nothing was
        // charged" (test/payments-paused.test.js has the answers PayPal can give).
        app.config.payments.open = true;
        const before = await intents.create(app.ctx, { provider: 'paypal', kind: 'purchase', subject: me, bits: 1000 });
        await intents.setProviderRef(app.ctx, before.id, 'ORDER123456');
        const card = await intents.create(app.ctx, { provider: 'stripe', kind: 'purchase', subject: me, bits: 1000 });
        app.config.payments.open = false;
        const capture = await app.call('POST', `/api/v1/intents/${before.id}/capture`, { body: {} });
        assert.deepStrictEqual([capture.status, capture.json.code], [502, 'billing.provider_error'], capture.text);
        const back = await fetch(`${app.base}/checkout/success?token=ORDER123456`, { redirect: 'manual' });
        const said = await back.text();
        assert.ok(back.status === 502 && !said.includes('Nothing was charged') && /not confirmed/.test(said), said);
        assert.strictEqual((await intents.find(app.db, before.id)).status, 'created', 'nothing captured, nothing booked');

        // A payment a provider did take is booked: nobody pays for nothing. And what people have, they can send.
        await require('../server/ops/purchases').settle(app.ctx, { provider: 'stripe', receiptRef: 'stripe:pi_1', intentId: card.id, paidCents: card.amount_cents, idempotencyKey: 'stripe:evt_1', actor: { principal: 'provider:stripe' } });
        assert.match(JSON.stringify(await app.balances(me.id)), /1000/, 'the Vibes arrive');
        const tip = await app.call('POST', '/api/v1/transfers', { body: { from: me, to: other, amount: 500, kind: 'donation' } });
        assert.strictEqual(tip.status, 201, tip.text);

        // The words, the same everywhere; no provider is offered.
        const rates = (await app.call('GET', '/api/v1/rates')).json;
        assert.deepStrictEqual(rates.payments, { open: false, ...WORDS });
        assert.ok(Object.keys(rates.providers).length >= 4 && Object.values(rates.providers).every((v) => v === false), JSON.stringify(rates.providers));
        const adapters = { stripe: { name: 'stripe', enabled: true, createCheckout() {}, checkoutHosts: ['checkout.stripe.com'] } };
        const offer = wallet.offers(app.ctx, adapters, me.id);
        assert.deepStrictEqual([offer.payments.open, offer.providers, offer.topup.enabled], [false, [], false]);
        for (const p of ['/policy', '/prices']) assert.ok((await (await fetch(app.base + p)).text()).includes(WORDS.message), p);
        assert.strictEqual((await (await fetch(`${app.base}/policy.json`)).json()).payments.open, false);

        // Opened: a checkout starts again, and nothing says closed.
        app.config.payments.open = true;
        const ok = await app.call('POST', '/api/v1/intents', { body: { provider: 'stripe', kind: 'purchase', subject: me, bits: 1000 } });
        assert.ok(ok.status === 201 && ok.json.checkout_url, ok.text);
        assert.deepStrictEqual((await app.call('GET', '/api/v1/rates')).json.payments, { open: true });
        assert.strictEqual(wallet.offers(app.ctx, adapters, me.id).providers.length, 1);
        assert.ok(!(await (await fetch(`${app.base}/prices`)).text()).includes(WORDS.title));
    } finally { await app.close(); }
    // Closed is the default: a Billing with nothing set takes no money.
    const { valuesFromEnv, applyValues } = require('../server/config-store');
    const config = {};
    applyValues(config, valuesFromEnv({}));
    assert.strictEqual(config.payments.open, false);
    console.log('payments closed: no purchase, top-up, membership or capture by any method; the same words everywhere; tips and taken payments still work');
})().catch((e) => { console.error(e); process.exit(1); });
