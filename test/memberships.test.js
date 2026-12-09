'use strict';
/**
 * Memberships (migrations/0021, ops/memberships.js; the owner's decision of 2026-12-07 §10): Plus $4.99 and Pro $10 a
 * month, paid in Vibes into OpenVibe's revenue, each period a 'membership' entitlement; the prices are price-book rows.
 *
 *   node test/memberships.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, fund, check, done } = require('./helpers/app');

/** A real user access token from the Network stub (authorization code + PKCE), as the wallet holds it. */
async function userAccessToken(t, subjectId) {
    const verifier = crypto.randomBytes(32).toString('base64url');
    const code = t.network.authorize({ subject_id: subjectId, challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), redirect_uri: 'http://x/cb' });
    const res = await fetch(`${t.network.url}/oauth/token`, {
        method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'http://x/cb', client_id: 'billing', client_secret: 'shh' }).toString(),
    });
    return (await res.json()).access_token;
}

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

    await check('the wallet (the person\'s own token): the plans at their price, join, cancel', async () => {
        const who = t.user(9310, 'wallet');
        await fund(t, who.id, 1000);
        const token = await userAccessToken(t, who.id);
        const me = (method, path, body) => fetch(`${t.base}/api/me${path}`, { method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
        let r = await me('GET', '/membership');
        assert.strictEqual(r.status, 200);
        let j = await r.json();
        assert.strictEqual(j.membership, null);
        assert.deepStrictEqual(j.plans.map((p) => [p.plan, p.price_cents]), [['plus', 499], ['pro', 1000]]);
        assert.ok(j.plans[0].perks.includes('Restream to 5 places'));
        r = await me('POST', '/membership', { plan: 'plus' });
        assert.strictEqual(r.status, 422, 'an idempotency key is required');
        r = await me('POST', '/membership', { plan: 'plus', idempotency_key: 'join-plus-0001' });
        assert.strictEqual(r.status, 201, await r.text());
        r = await me('POST', '/membership', { plan: 'plus', idempotency_key: 'join-plus-0001' });
        assert.strictEqual(r.status, 200, 'the same key is a replay, never a second charge');
        assert.strictEqual((await t.balances(who.id)).credit, 1000 - 499);
        r = await me('POST', '/membership/cancel', {});
        assert.strictEqual(r.status, 200);
        j = await (await me('GET', '/membership')).json();
        assert.strictEqual(j.membership.status, 'cancelled');
        assert.strictEqual(j.membership.active, true);
    });

    await check('only a service with the right may join someone', async () => {
        const r = await t.call('POST', '/api/v1/memberships', { body: { subject: kim, plan: 'plus' }, cap: ['billing.balance.read'], sub: 'svc:network' });
        assert.strictEqual(r.status, 403);
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
