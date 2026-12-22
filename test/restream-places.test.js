'use strict';
/**
 * More restream places (migrations/0026, ops/restream-places.js; the owner's decision of 2026-12-07 §9): a monthly
 * plan paid in Vibes into OpenVibe's revenue, each period a 'restream_places' entitlement (scope = the places) that
 * OpenVibe.Live reads. Off by default and unpriced until the owner adds the price-book row.
 *
 *   node test/restream-places.test.js
 */
const assert = require('assert');
const { boot, fund, check, done } = require('./helpers/app');
const priceBook = require('../server/ops/price-book');

const DAY = 86_400_000;

(async () => {
    console.log('restream places');
    const t = await boot({ env: { BILLING_AUTHORITY: 'billing', BILLING_PAYPAL_PROMO_FIRST: '0' } });
    const ana = t.user(9401, 'ana');
    const bo = t.user(9402, 'bo');
    const svc = { cap: ['billing.subscription.manage'], sub: 'svc:live' };
    const join = (who, opts = {}) => t.call('POST', '/api/v1/restream-places', { body: { subject: who }, ...svc, ...opts });
    const quote = async (who) => (await t.call('GET', `/api/v1/restream-places/${who.id}`, { cap: ['billing.entitlement.check'] })).json;
    const ents = async (who) => (await t.call('GET', `/api/v1/entitlements/${who.id}`, { cap: ['billing.entitlement.check'] })).json.entitlements;

    await check('off by default: not offered, no price published, nothing charged', async () => {
        assert.strictEqual(t.config.restreamPlaces.enabled, false);
        const prices = await (await fetch(`${t.base}/api/v1/prices`)).json();
        assert.ok(!prices.current.some((p) => p.item === 'restream.places'), 'no price row ships');
        await fund(t, ana.id, 2000);
        assert.deepStrictEqual(await quote(ana), { available: false, reason: 'not offered yet', places: 10, plan: null });
        const r = await join(ana);
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(r.json.code, 'billing.plan_unavailable');
        assert.strictEqual((await t.balances(ana.id)).credit, 2000);
    });

    await check('on but unpriced: still not sold', async () => {
        t.config.restreamPlaces.enabled = true;
        assert.strictEqual((await quote(ana)).reason, 'no price yet');
        const r = await join(ana);
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual((await t.balances(ana.id)).credit, 2000);
    });

    await check('priced: the quote, one period from Vibes to OpenVibe, a restream_places entitlement, books balance', async () => {
        await priceBook.add(t.db, { item: 'restream.places', kind: 'unit_price_nano', unit: 'month', value: '5000000000', note: 'test price' }, 'owner', t.ctx.now() - 1000);
        const q = await quote(ana);
        assert.strictEqual(q.available, true);
        assert.strictEqual(q.price_cents, 500);
        assert.strictEqual(q.places, 10);
        const r = await join(ana, { key: 'rp-ana-0001' });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json.plan.places, 10);
        assert.strictEqual(r.json.plan.active, true);
        assert.strictEqual(Date.parse(r.json.plan.period_end) - Date.parse(r.json.plan.period_start), 30 * DAY);
        assert.strictEqual((await t.balances(ana.id)).credit, 2000 - 500);
        const e = await ents(ana);
        assert.ok(e.some((x) => x.kind === 'restream_places' && x.scope === '10' && x.active), JSON.stringify(e));
        const again = await join(ana, { key: 'rp-ana-0001' });
        assert.strictEqual(again.json.plan.id, r.json.plan.id, 'the same key is a replay, never a second charge');
        assert.strictEqual(again.json.plan.period_end, r.json.plan.period_end);
        assert.strictEqual((await t.balances(ana.id)).credit, 2000 - 500);
        await t.assertReconciled('after restream places');
    });

    await check('not enough Vibes: refused, nothing charged', async () => {
        await fund(t, bo.id, 100);
        const r = await join(bo);
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.code, 'billing.insufficient_funds');
        assert.strictEqual((await t.balances(bo.id)).credit, 100);
        assert.ok(!(await ents(bo)).some((x) => x.kind === 'restream_places'));
    });

    await check('cancel keeps the places to the period\'s end; the sweep ends it, and renews an active one only while on', async () => {
        await fund(t, bo.id, 1000);
        assert.strictEqual((await join(bo)).status, 201);
        const c = await t.call('POST', '/api/v1/restream-places/cancel', { body: { subject: ana }, ...svc });
        assert.strictEqual(c.status, 200, c.text);
        assert.strictEqual(c.json.plan.status, 'cancelled');
        assert.strictEqual(c.json.plan.active, true);
        const sweep = require('../server/ops/restream-places').sweep;
        t.clock.offset += 31 * DAY;
        const out = await sweep(t.ctx);
        assert.strictEqual(out.expired.length, 1, 'the cancelled one ended');
        assert.strictEqual(out.renewed.length, 1, 'the active one renewed');
        assert.strictEqual((await quote(ana)).plan, null);
        assert.ok(!(await ents(ana)).some((x) => x.kind === 'restream_places'));
        assert.strictEqual((await t.balances(bo.id)).credit, 1100 - 500 - 500);
        // Switched off: nothing renews, the plan ends and no Vibes move.
        t.config.restreamPlaces.enabled = false;
        t.clock.offset += 31 * DAY;
        const off = await sweep(t.ctx);
        assert.deepStrictEqual([off.renewed.length, off.expired.length], [0, 1]);
        assert.strictEqual((await t.balances(bo.id)).credit, 100);
        t.clock.offset -= 62 * DAY;
        await t.assertReconciled('after the sweep');
    });

    await check('only a service with the right may buy places for someone', async () => {
        t.config.restreamPlaces.enabled = true;
        const r = await join(ana, { cap: ['billing.balance.read'] });
        assert.strictEqual(r.status, 403);
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
