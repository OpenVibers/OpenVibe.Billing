'use strict';
/**
 * Founders (migrations/0020, ops/founders.js; the owner's decision of 2026-12-07: "first 100 keep 100 % for a year"):
 * with the fair-fees cut on (5 % of a tip), a founder keeps every bit of a tip and of a subscription; Billing holds 100
 * seats, ranks them in order and gives each exactly a year; the public rates say how many are taken.
 *
 *   node test/founders.test.js
 */
const assert = require('assert');
const { boot, fund, check, done } = require('./helpers/app');
// The 12-04 fair-fees schedule (par, a 5 % tip cut, the card and PayPal fees at checkout), set explicitly: Vibes v2
// (12-11) made the defaults fee-free; these mechanisms stay and are tested as configured.
const FAIR_FEES = { BILLING_NEXT_PRICE_TIERS: '[{"min":0,"usd_per_bit":0.01}]', BILLING_NEXT_MIN_PURCHASE_BITS: '100', BILLING_NEXT_CREATOR_FEE_PCT: '5',
    BILLING_NEXT_PROCESSING_FEE_PCT: '2.9', BILLING_NEXT_PROCESSING_FEE_CENTS: '30', BILLING_NEXT_PAYPAL_FEE_PCT: '3.49', BILLING_NEXT_PAYPAL_FEE_CENTS: '49',
    BILLING_NEXT_PAYPAL_ROUND_CENTS: '5' };

(async () => {
    console.log('founders');
    const t = await boot({ env: { ...FAIR_FEES, BILLING_NEXT_RATES_FROM: '2020-01-01T00:00:00Z', BILLING_AUTHORITY: 'billing', BILLING_PAYPAL_PROMO_FIRST: '0' } });
    const fan = t.user(9201, 'fan');
    const founder = t.user(9202, 'founder');
    const other = t.user(9203, 'other');
    const grant = (subject, cap = ['billing.subscription.manage']) => t.call('POST', '/api/v1/founders', { body: { subject: subject.id }, cap, sub: 'svc:live' });

    await check('a seat: rank 1 for a year; the same person again changes nothing; only a service with the right may grant', async () => {
        assert.strictEqual((await grant(founder, ['billing.balance.read'])).status, 403);
        const r = await grant(founder);
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json.founder.rank, 1);
        assert.strictEqual(Date.parse(r.json.founder.until) - Date.parse(r.json.founder.since), 365 * 86_400_000);
        const again = await grant(founder);
        assert.strictEqual(again.status, 200);
        assert.strictEqual(again.json.created, false);
        const rates = await (await fetch(`${t.base}/api/v1/rates`)).json();
        assert.deepStrictEqual(rates.founders, { taken: 1, of: 100, keeps_pct: 100, for_days: 365 });
    });

    await check('with the 5 % cut on: a founder keeps the whole tip, anyone else 95 %', async () => {
        await fund(t, fan.id, 1000);
        let r = await t.call('POST', '/api/v1/transfers', { body: { from: fan, to: founder, amount: 100, kind: 'tip' } });
        assert.strictEqual(r.status, 201, r.text);
        r = await t.call('POST', '/api/v1/transfers', { body: { from: fan, to: other, amount: 100, kind: 'tip' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual((await t.balances(founder.id)).payable, 100, 'the founder keeps all of it');
        assert.strictEqual((await t.balances(other.id)).payable, 95, 'everyone else gives the 5 %');
        await t.assertReconciled('after a founder\'s tip');
    });

    await check('a year on, the founder pays the cut like everyone', async () => {
        t.clock.offset += 366 * 86_400_000;
        const r = await t.call('POST', '/api/v1/transfers', { body: { from: fan, to: founder, amount: 100, kind: 'tip' } });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual((await t.balances(founder.id)).payable, 195);
        t.clock.offset -= 366 * 86_400_000;
    });

    await check('100 seats, then no more', async () => {
        await t.db.prepare(`INSERT INTO founders (subject, rank, since, until, granted_by, created_at)
            SELECT 'usr_' || lpad(g::text, 26, '0'), g, now()::text, (now() + interval '1 year')::text, 'test', now()::text FROM generate_series(2, 100) g`).run();
        const r = await grant(other);
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.code, 'billing.founders_full');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
