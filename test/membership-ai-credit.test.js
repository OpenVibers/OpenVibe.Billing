'use strict';
/**
 * A membership's AI credit (migration 0023; plan §A3: Plus $2.50, Pro $6 a month). A paid period grants it; a personal
 * AI or compute hold is held from it first when it covers the whole hold, otherwise from the person's Vibes (Billing
 * #409); a renewal lapses what the period before left and grants the new one; an ended membership lapses it. It never
 * becomes Vibes or revenue (reconciliation's member.isolated), and the wallet's membership read says what is left.
 *
 *   node test/membership-ai-credit.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, fund, check, done } = require('./helpers/app');
const credits = require('../server/ops/credits');
const { reconcile } = require('../server/reconcile');

const DAY = 86_400_000;
const INF = ['billing.credit.hold.create', 'billing.credit.hold.extend', 'billing.credit.hold.settle', 'billing.credit.hold.release'];
const RATE = { version: 'rc-v1', nano_usd_per_m: { input: '1000000', cached_read: '0', cache_write: '0', output: '0' }, per_request_nano_usd: '0' };
const key = (p) => `${p}:${crypto.randomBytes(8).toString('hex')}`;
const holdBody = (who, max) => ({ idempotency_key: key('hold'), subject: { type: 'user', id: who.id }, max_nano_usd: String(max), rate_version: 'rc-v1', request_fingerprint: key('fp') });
const settleBody = (nano) => ({ idempotency_key: key('settle'), usage: { input_tokens: Number(nano), cached_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0 }, retail: RATE, supply_cost_nano_usd: '0', byok: false, attempts: [] });

(async () => {
    console.log('membership ai credit');
    const t = await boot({ env: { BILLING_AUTHORITY: 'billing', BILLING_CREDITS: '1', BILLING_PAYPAL_PROMO_FIRST: '0' } });
    const join = (who, plan) => t.call('POST', '/api/v1/memberships', { body: { subject: who, plan }, cap: ['billing.subscription.manage'], sub: 'svc:network' });
    const hold = (body) => t.call('POST', '/internal/credits/holds', { body, cap: INF, sub: 'svc:ai' });
    const settle = (id, body) => t.call('POST', `/internal/credits/holds/${id}/settle`, { body, cap: INF, sub: 'svc:ai' });
    const left = async (who) => await credits.memberLeft(t.db, who.id);
    const vibes = async (who) => (await t.balances(who.id)).credit;

    const ana = t.user(9401, 'ana');
    await fund(t, ana.id, 2000);

    await check('joining Plus grants $2.50 of AI credit', async () => {
        const r = await join(ana, 'plus');
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(await left(ana), 2_500_000_000n);
    });

    await check('a hold the credit covers is held from it; the person\'s Vibes are untouched', async () => {
        const before = await vibes(ana);
        const h = await hold(holdBody(ana, 1_000_000_000));
        assert.strictEqual(h.status, 201, h.text);
        assert.strictEqual(await vibes(ana), before, 'no Vibes moved');
        const s = await settle(h.json.hold_id, settleBody(300_000_000));
        assert.strictEqual(s.status, 201, s.text);
        assert.strictEqual(await left(ana), 2_200_000_000n, 'the credit paid the 30 cents');
        assert.strictEqual(await vibes(ana), before);
    });

    await check('a hold bigger than the credit is held from Vibes, never split', async () => {
        const before = await vibes(ana);
        const h = await hold(holdBody(ana, 5_000_000_000));
        assert.strictEqual(h.status, 201, h.text);
        assert.ok(await vibes(ana) <= before - 500, 'from Vibes');
        assert.strictEqual(await left(ana), 2_200_000_000n, 'the credit is untouched');
        await t.call('POST', `/internal/credits/holds/${h.json.hold_id}/release`, { body: {}, cap: INF, sub: 'svc:ai' });
    });

    await check('the wallet\'s membership read says what the credit has left', async () => {
        // The person's own token, as the wallet holds it (the Network stub's authorization code + PKCE).
        const verifier = crypto.randomBytes(32).toString('base64url');
        const code = t.network.authorize({ subject_id: ana.id, challenge: crypto.createHash('sha256').update(verifier).digest('base64url'), redirect_uri: 'http://x/cb' });
        const tok = await (await fetch(`${t.network.url}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: 'http://x/cb', client_id: 'billing', client_secret: 'shh' }).toString() })).json();
        const r = await fetch(`${t.base}/api/me/membership`, { headers: { Authorization: `Bearer ${tok.access_token}` } });
        assert.strictEqual(r.status, 200);
        const body = await r.json();
        assert.strictEqual(body.ai_credit_left_nano, '2200000000', JSON.stringify(body).slice(0, 300));
    });

    await check('a renewal lapses what was left and grants the new period', async () => {
        t.clock.offset += 31 * DAY;
        const out = await require('../server/ops/memberships').sweep(t.ctx);
        assert.ok(out.renewed.length >= 1, JSON.stringify(out));
        assert.strictEqual(await left(ana), 2_500_000_000n, 'a fresh $2.50, not $4.70');
        t.clock.offset -= 31 * DAY;
    });

    await check('an ended membership lapses its credit', async () => {
        const c = await t.call('POST', '/api/v1/memberships/cancel', { body: { subject: ana }, cap: ['billing.subscription.manage'], sub: 'svc:network' });
        assert.strictEqual(c.status, 200, c.text);
        t.clock.offset += 63 * DAY;
        await require('../server/ops/memberships').sweep(t.ctx);
        assert.strictEqual(await left(ana), 0n);
        t.clock.offset -= 63 * DAY;
    });

    await check('Pro grants $6; reconciliation passes and the credit stays isolated', async () => {
        const ben = t.user(9402, 'ben');
        await fund(t, ben.id, 3000);
        const r = await join(ben, 'pro');
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(await left(ben), 6_000_000_000n);
        const rep = await reconcile(t.ctx, { store: false });
        const iso = rep.checks.find((c) => c.id === 'member.isolated');
        assert.ok(iso && iso.ok, JSON.stringify(iso));
        assert.strictEqual(rep.ok, true, JSON.stringify(rep.checks.filter((c) => !c.ok)));
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
