'use strict';
// Payments closed (ops/payments-open.js): a service's retry of POST /api/v1/intents with the key of a checkout opened
// before the close must not hand that checkout out again, or a person can still pay while payments are closed. It is
// answered as the wallet answers (ops/wallet-checkout.js): paid, the intent as settled and no link; not confirmed,
// 409 billing.payments_closed with the intent, never "nothing was charged".
const assert = require('assert');
const { boot } = require('./helpers/app');

(async () => {
    const t = await boot({ stripe: true, env: { BILLING_AUTHORITY: 'billing' } });
    const { UNCONFIRMED, WORDS } = require('../server/ops/payments-open');
    const intents = require('../server/ops/intents');
    const open = (on) => { t.config.payments.open = on; };
    try {
        const buyer = t.user(601, 'buyer');
        const body = { provider: 'stripe', kind: 'purchase', subject: buyer, bits: 1000 };
        open(true);
        const first = await t.call('POST', '/api/v1/intents', { body, key: 'closed-replay-0001' });
        assert.ok(first.status === 201 && first.json.checkout_url, first.text);

        // Closed, the service retries (it never read the first answer): no checkout link, and not "nothing was charged".
        open(false);
        const retry = await t.call('POST', '/api/v1/intents', { body, key: 'closed-replay-0001' });
        assert.deepStrictEqual([retry.status, retry.json.code, retry.json.detail], [409, 'billing.payments_closed', UNCONFIRMED], retry.text);
        assert.strictEqual(retry.json.checkout_url, undefined, 'the checkout is not handed out again while payments are closed');
        assert.deepStrictEqual(retry.json.details.intent, { id: first.json.intent.id, status: 'created' });
        assert.deepStrictEqual(retry.json.details.payments, { open: false, ...WORDS });

        // The provider confirms the payment: the retry says it is paid, still without a link.
        const intent = await intents.find(t.db, first.json.intent.id);
        await require('../server/ops/purchases').settle(t.ctx, { provider: 'stripe', receiptRef: 'stripe:pi_replay', intentId: intent.id, paidCents: intent.amount_cents, idempotencyKey: 'stripe:evt_replay', actor: { principal: 'provider:stripe' } });
        const paid = await t.call('POST', '/api/v1/intents', { body, key: 'closed-replay-0001' });
        assert.deepStrictEqual([paid.status, paid.headers.get('idempotent-replayed'), paid.json.intent.id, paid.json.intent.status, paid.json.checkout_url],
            [201, 'true', first.json.intent.id, 'settled', null], paid.text);

        // The same key with another request is still refused as reused, and a new key as closed.
        const other = await t.call('POST', '/api/v1/intents', { body: { ...body, bits: 2000 }, key: 'closed-replay-0001' });
        assert.strictEqual(other.json.code, 'billing.payments_closed', other.text);
        const fresh = await t.call('POST', '/api/v1/intents', { body, key: 'closed-replay-0002' });
        assert.deepStrictEqual([fresh.status, fresh.json.code], [409, 'billing.payments_closed'], fresh.text);

        // Open again: the retry answers what it answered, as before.
        open(true);
        const again = await t.call('POST', '/api/v1/intents', { body, key: 'closed-replay-0001' });
        assert.deepStrictEqual([again.status, again.json.checkout_url], [201, first.json.checkout_url], again.text);
    } finally { await t.close(); }
    console.log('payments closed: a retried intent never hands its checkout out again; paid, it says so');
})().catch((e) => { console.error(e); process.exit(1); });
