'use strict';
/**
 * Square checkout (2026-12-06, the owner: billing "fully working"): a person buys Vibes on a Square payment link and
 * Square's signed notice settles it, like a PayPal capture.
 *
 * Proves: no checkout until "Take real Square payments" is on (a sandbox payment never credits a real wallet); the link
 * carries the intent's amount, its note names the intent and the intent id is the idempotency key; a COMPLETED
 * payment.updated credits the buyer once, a redelivery or a second notice of the same payment credits nothing; an
 * unsigned notice is refused; a COMPLETED refund reverses it. The test never reaches Square.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/app');

const CAP = ['billing.config.manage'];
const KEK = 'k1:' + crypto.randomBytes(32).toString('base64');
const NS = 'billing.payments';
const key = (name) => `madeUp${name}NEVERSHOWN9d52`;
const TOKEN = key('SquareAccessToken');
const SIG = key('SquareSignatureKey');
const HOOK = 'https://billing.openvibe.network/checkout/webhooks/square';

(async () => {
    console.log('square checkout');
    const links = [];
    const fetchImpl = async (url, opts = {}) => {
        const href = String(url);
        if (!/squareup/.test(href)) return globalThis.fetch(url, opts);
        const reply = (status, json) => ({ ok: status >= 200 && status < 300, status, json: async () => json, headers: { get: () => null } });
        if ((opts.headers || {}).Authorization !== `Bearer ${TOKEN}`) return reply(401, { errors: [{ code: 'UNAUTHORIZED' }] });
        if (href.endsWith('/v2/locations')) return reply(200, { locations: [{ id: 'LOC1', status: 'ACTIVE', name: 'OpenVibe' }] });
        if (href.endsWith('/v2/online-checkout/payment-links')) {
            links.push({ href, body: JSON.parse(opts.body) });
            return reply(200, { payment_link: { id: 'PL1', url: 'https://square.link/u/abc123', order_id: `ORDER${links.length}` } });
        }
        return reply(404, { errors: [{ code: 'NOT_FOUND' }] });
    };

    const t = await boot({ env: { OV_CONFIG_KEKS: KEK, OV_CONFIG_KEK_CURRENT: 'k1', BILLING_AUTHORITY: 'billing' }, fetchImpl });
    const owner = t.user(701);
    const alice = t.user(702);
    const token = t.network.signUser({ subject_id: alice.id });
    const cfg = (method, path, body) => t.call(method, path, { cap: CAP, headers: { 'x-ov-subject': owner.id, 'x-ov-fresh': '1' }, body, key: null });
    const offered = () => require('../server/ops/wallet-checkout').offers(t.ctx, t.app.locals.adapters).providers.map((p) => p.name);
    const notice = async (event, signature) => {
        const body = JSON.stringify(event);
        const sig = signature || crypto.createHmac('sha256', SIG).update(HOOK + body).digest('base64');
        const r = await fetch(`${t.base}/checkout/webhooks/square`, { method: 'POST', body, headers: { 'Content-Type': 'application/json', 'x-square-hmacsha256-signature': sig } });
        return { status: r.status, json: await r.json().catch(() => ({})) };
    };
    const payment = (eventId, intentId, cents, status = 'COMPLETED', id = 'PAY1') => ({
        merchant_id: 'M1', type: 'payment.updated', event_id: eventId, created_at: new Date().toISOString(),
        data: { type: 'payment', id, object: { payment: { id, status, order_id: 'ORDER1', note: `intent:${intentId}`, amount_money: { amount: cents, currency: 'USD' } } } },
    });

    await check('the keys alone offer no checkout: a sandbox payment never credits a real wallet', async () => {
        assert.strictEqual((await cfg('PUT', `/internal/config/${NS}/secrets/square.access_token`, { value: TOKEN, reason: 'setup' })).status < 300, true);
        assert.strictEqual((await cfg('PUT', `/internal/config/${NS}/secrets/square.signature_key`, { value: SIG, reason: 'setup' })).status < 300, true);
        assert.ok(!offered().includes('square'), 'square is not offered while the live switch is off');
        const r = await t.call('POST', '/api/v1/me/vibes/buy', { token, body: { provider: 'square', vibes: 100, idempotency_key: 'sq-before-live' } });
        assert.strictEqual(r.status, 409, r.text);
    });

    let intentId, cents;
    await check('with real payments on, buying Vibes opens a Square payment link for the intent', async () => {
        const on = await cfg('POST', `/internal/config/${NS}`, { values: { 'square.live': true }, merge: true, reason: 'take real Square payments' });
        assert.ok(on.status < 300, on.text);
        assert.ok(offered().includes('square'), 'square is offered');
        const r = await t.call('POST', '/api/v1/me/vibes/buy', { token, body: { provider: 'square', vibes: 100, idempotency_key: 'sq-buy-01' } });
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(r.json.checkout_url, 'https://square.link/u/abc123');
        intentId = r.json.intent.id;
        cents = r.json.intent.amount_cents;
        const sent = links[0].body;
        assert.strictEqual(links[0].href, 'https://connect.squareup.com/v2/online-checkout/payment-links', 'production Square');
        assert.deepStrictEqual(sent.quick_pay.price_money, { amount: cents, currency: 'USD' });
        assert.strictEqual(sent.quick_pay.location_id, 'LOC1');
        assert.strictEqual(sent.payment_note, `intent:${intentId}`);
        assert.strictEqual(sent.idempotency_key, intentId);
    });

    await check('an unsigned or forged notice is refused and moves nothing', async () => {
        const before = (await t.balances(alice.id)).credit;
        const r = await notice(payment('ev-forged', intentId, cents), 'Zm9yZ2Vk');
        assert.strictEqual(r.status, 401);
        assert.strictEqual((await t.balances(alice.id)).credit, before);
    });

    await check('a completed payment credits the buyer once; a redelivery and a second notice credit nothing', async () => {
        const before = (await t.balances(alice.id)).credit;
        const pending = await notice(payment('ev-approved', intentId, cents, 'APPROVED'));
        assert.strictEqual(pending.status, 200, JSON.stringify(pending.json));
        assert.strictEqual((await t.balances(alice.id)).credit, before, 'an approved payment is not yet money');
        const r = await notice(payment('ev-done', intentId, cents));
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.strictEqual(r.json.result && r.json.result.effect, 'settled', JSON.stringify(r.json));
        const after = (await t.balances(alice.id)).credit;
        assert.strictEqual(after - before, 100, `credited ${after - before}`);
        const again = await notice(payment('ev-done', intentId, cents));
        assert.strictEqual(again.json.duplicate, true);
        const second = await notice(payment('ev-done-2', intentId, cents));
        assert.strictEqual(second.status, 200);
        assert.strictEqual((await t.balances(alice.id)).credit, after, 'the same payment never credits twice');
    });

    await check('a completed refund reverses the payment', async () => {
        const before = (await t.balances(alice.id)).credit;
        const r = await notice({ merchant_id: 'M1', type: 'refund.updated', event_id: 'ev-refund', created_at: new Date().toISOString(),
            data: { type: 'refund', id: 'REF1', object: { refund: { id: 'REF1', status: 'COMPLETED', payment_id: 'PAY1', amount_money: { amount: cents, currency: 'USD' } } } } });
        assert.strictEqual(r.status, 200, JSON.stringify(r.json));
        assert.ok(r.json.result && /reverse|refund|settled|revers/i.test(JSON.stringify(r.json.result)), JSON.stringify(r.json.result));
        assert.ok((await t.balances(alice.id)).credit < before, 'the Vibes are taken back');
        await t.assertReconciled();
    });

    await done(t);
})().catch((e) => { console.error(e); process.exit(1); });
