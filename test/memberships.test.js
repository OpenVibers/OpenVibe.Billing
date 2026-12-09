'use strict';
/**
 * Memberships (migrations/0021, ops/memberships.js; the owner's decision of 2026-12-07 §10): Plus $4.99 and Pro $10 a
 * month, paid in Vibes into OpenVibe's revenue, each period a 'membership' entitlement; the prices are price-book rows.
 *
 *   node test/memberships.test.js
 */
const assert = require('assert');
const { boot, fund, check, done } = require('./helpers/app');

const DAY = 86_400_000;

(async () => {
    console.log('memberships');
    const t = await boot({ env: { BILLING_AUTHORITY: 'billing', BILLING_PAYPAL_PROMO_FIRST: '0' } });
    const kim = t.user(9301, 'kim');
    const poor = t.user(9302, 'poor');
    const join = (who, plan) => t.call('POST', '/api/v1/memberships', { body: { subject: who, plan }, cap: ['billing.subscription.manage'], sub: 'svc:network' });
    const ents = async (who) => (await t.call('GET', `/api/v1/entitlements/${who.id}`, { cap: ['billing.entitlement.check'] })).json.entitlements;

    await check('the plans are public prices: Plus $4.99, Pro $10 a month', async () => {
        const r = await (await fetch(`${t.base}/api/v1/prices`)).json();
        const now = Object.fromEntries(r.current.map((p) => [p.item, p]));
        assert.strictEqual(now['membership.plus'].value, '4990000000');
        assert.strictEqual(now['membership.pro'].value, '10000000000');
        assert.strictEqual(now['membership.plus'].unit, 'month');
    });

    await check('Plus: 4.99 Vibes from the member to OpenVibe, an entitlement for 30 days, and the books balance', async () => {
        await fund(t, kim.id, 2000);
        const r = await join(kim, 'plus');
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json.membership.plan, 'plus');
        assert.strictEqual(r.json.membership.active, true);
        assert.strictEqual(Date.parse(r.json.membership.period_end) - Date.parse(r.json.membership.period_start), 30 * DAY);
        assert.strictEqual((await t.balances(kim.id)).credit, 2000 - 499);
        const e = await ents(kim);
        assert.ok(e.some((x) => x.kind === 'membership' && x.scope === 'plus'), JSON.stringify(e));
        await t.assertReconciled('after a membership');
    });

    await check('the same plan again extends from the period\'s end; another plan starts now and ends the old one', async () => {
        const before = (await t.call('GET', `/api/v1/memberships/${kim.id}`, { cap: ['billing.subscription.manage'] })).json.membership;
        let r = await join(kim, 'plus');
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(Date.parse(r.json.membership.period_end) - Date.parse(before.period_end), 30 * DAY, 'thirty more days');
        r = await join(kim, 'pro');
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json.membership.plan, 'pro');
        assert.strictEqual((await t.balances(kim.id)).credit, 2000 - 499 - 499 - 1000);
        const e = await ents(kim);
        assert.ok(e.some((x) => x.scope === 'pro') && !e.some((x) => x.scope === 'plus'), 'Plus ended when Pro began');
    });

    await check('not enough Vibes: refused, nothing charged', async () => {
        await fund(t, poor.id, 100);
        const r = await join(poor, 'plus');
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.code, 'billing.insufficient_funds');
        assert.strictEqual((await t.balances(poor.id)).credit, 100);
    });

    await check('cancel keeps it to the period\'s end; the sweep then ends it, and renews an active one from Vibes', async () => {
        await fund(t, poor.id, 1000);
        assert.strictEqual((await join(poor, 'plus')).status, 201);
        const c = await t.call('POST', '/api/v1/memberships/cancel', { body: { subject: kim }, cap: ['billing.subscription.manage'], sub: 'svc:network' });
        assert.strictEqual(c.status, 200, c.text);
        assert.strictEqual(c.json.membership.status, 'cancelled');
        assert.strictEqual(c.json.membership.active, true, 'still a member until the period ends');
        t.clock.offset += 31 * DAY;
        const out = await require('../server/ops/memberships').sweep(t.ctx);
        assert.ok(out.expired.length >= 1, 'the cancelled one ended');
        assert.ok(out.renewed.length >= 1, 'the active one renewed');
        assert.strictEqual((await t.call('GET', `/api/v1/memberships/${kim.id}`, { cap: ['billing.subscription.manage'] })).json.membership, null);
        const poorNow = (await t.call('GET', `/api/v1/memberships/${poor.id}`, { cap: ['billing.subscription.manage'] })).json.membership;
        assert.strictEqual(poorNow.plan, 'plus');
        assert.strictEqual((await t.balances(poor.id)).credit, 1100 - 499 - 499);
        t.clock.offset -= 31 * DAY;
        await t.assertReconciled('after the sweep');
    });

    await check('only a service with the right may join someone', async () => {
        const r = await t.call('POST', '/api/v1/memberships', { body: { subject: kim, plan: 'plus' }, cap: ['billing.balance.read'], sub: 'svc:network' });
        assert.strictEqual(r.status, 403);
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
