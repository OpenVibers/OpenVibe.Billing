'use strict';
/**
 * Locked prices (migrations/0019_price_book.sql, ops/price-book.js; the owner, 2026-12-08: "it locks in the current kind
 * of pricing setup … if you make an account like now"). The prices in force when you joined are the most you ever pay;
 * a price that goes down reaches everyone; the history is public and never rewritten.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const DAY = 86_400_000;

(async () => {
    console.log('price book');
    const t = await boot();
    const prices = (subject, q = '') => t.call('GET', `/internal/credits/prices/${subject}${q}`, { cap: ['billing.credit.hold.create'], sub: 'svc:ai' });
    const set = (body) => t.call('POST', '/api/v1/admin/prices', { body, cap: ['billing.ledger.admin'] });
    const valueOf = (r, item) => (r.json.prices.find((p) => p.item === item) || {}).value;
    const early = t.user(701).id;
    const late = t.user(702).id;

    await check('the public list: the rule, today\'s prices (AI +3 %, a GPU +5 %) and their history, no sign-in', async () => {
        const r = await t.call('GET', '/api/v1/prices', { token: null });
        assert.strictEqual(r.status, 200, r.text);
        assert.match(r.json.rule, /most you will ever pay/);
        const now = Object.fromEntries(r.json.current.map((p) => [p.item, p]));
        assert.strictEqual(now['ai.credits'].value, '3');
        assert.strictEqual(now['ai.gpu'].value, '5');
        assert.strictEqual(now['ai.gpu'].kind, 'margin_percent');
        assert.ok(Array.isArray(r.json.history['ai.gpu']));
        // A computer's hour (12-08): 10¢ = 100,000,000 nano-USD, by the hour, public like the rest.
        assert.strictEqual(now['computer.hour'].value, '100000000');
        assert.strictEqual(now['computer.hour'].unit, 'hour');
        assert.strictEqual(now['computer.hour'].kind, 'unit_price_nano');
    });

    await check('a person seen today is locked to today\'s prices', async () => {
        const r = await prices(early);
        assert.strictEqual(r.status, 200, r.text);
        assert.strictEqual(valueOf(r, 'ai.gpu'), '5');
        assert.ok(r.json.locked_at);
    });

    await check('a price that goes up reaches only people who join after it', async () => {
        t.clock.offset += DAY;
        const up = await set({ item: 'ai.gpu', kind: 'margin_percent', value: 8, note: 'the test: a higher margin' });
        assert.strictEqual(up.status, 201, up.text);
        const before = await prices(early);
        assert.strictEqual(valueOf(before, 'ai.gpu'), '5', 'locked at the price they joined with');
        assert.strictEqual(before.json.prices.find((p) => p.item === 'ai.gpu').locked, true);
        assert.strictEqual(before.json.prices.find((p) => p.item === 'ai.gpu').today, '8');
        const after = await prices(late);
        assert.strictEqual(valueOf(after, 'ai.gpu'), '8', 'someone who joins now pays today\'s');
    });

    await check('the account\'s own join date (from Network) moves the lock earlier, never later', async () => {
        const joined = new Date(Date.now() + t.clock.offset - 2 * DAY).toISOString();
        const r = await prices(late, `?joined_at=${encodeURIComponent(joined)}`);
        assert.strictEqual(valueOf(r, 'ai.gpu'), '5', 'they made their account before the change');
        const future = new Date(Date.now() + t.clock.offset + 30 * DAY).toISOString();
        const again = await prices(late, `?joined_at=${encodeURIComponent(future)}`);
        assert.strictEqual(valueOf(again, 'ai.gpu'), '5', 'a later date never moves the lock forward');
    });

    await check('a price that goes down reaches everyone, locked or not', async () => {
        t.clock.offset += DAY;
        const down = await set({ item: 'ai.gpu', kind: 'margin_percent', value: 2, note: 'the test: a lower margin' });
        assert.strictEqual(down.status, 201, down.text);
        assert.strictEqual(valueOf(await prices(early), 'ai.gpu'), '2');
        assert.strictEqual(valueOf(await prices(t.user(703).id), 'ai.gpu'), '2');
    });

    await check('the past is never rewritten, and a margin is 0-100 with no unit', async () => {
        const past = await set({ item: 'ai.gpu', kind: 'margin_percent', value: 1, effective_from: '2026-01-01T00:00:00Z' });
        assert.strictEqual(past.status, 422, past.text);
        assert.strictEqual((await set({ item: 'ai.gpu', kind: 'margin_percent', value: 140 })).status, 422);
        assert.strictEqual((await set({ item: 'Bad Item', kind: 'margin_percent', value: 1 })).status, 422);
        assert.strictEqual((await set({ item: 'computer.desktop', kind: 'unit_price_nano', value: 50000000 })).status, 422, 'a unit price names its unit');
        const desk = await set({ item: 'computer.desktop', kind: 'unit_price_nano', unit: 'hour', value: 50000000, note: 'the test: 5¢ an hour' });
        assert.strictEqual(desk.status, 201, desk.text);
        assert.strictEqual(desk.json.price.unit, 'hour');
    });

    await check('only the owner changes a price, and a person\'s prices need a service', async () => {
        const r = await t.call('POST', '/api/v1/admin/prices', { body: { item: 'ai.gpu', kind: 'margin_percent', value: 0 }, cap: ['billing.balance.read'] });
        assert.strictEqual(r.status, 403, r.text);
        const p = await t.call('GET', `/internal/credits/prices/${early}`, { cap: ['billing.balance.read'], sub: 'svc:ai' });
        assert.strictEqual(p.status, 403, p.text);
        const junk = await prices('not-an-id');
        assert.strictEqual(junk.status, 422, junk.text);
        // The person's membership rides along (plan §2.6: Pro runs open models on OpenVibe's own machines at cost).
        assert.strictEqual((await prices(early)).json.membership, null, 'not a member');
        await require('./helpers/app').fund(t, early, 2000);
        const joined = await t.call('POST', '/api/v1/memberships', { body: { subject: { type: 'user', id: early }, plan: 'pro' }, cap: ['billing.subscription.manage'], sub: 'svc:network' });
        assert.strictEqual(joined.status, 201, joined.text);
        assert.strictEqual((await prices(early)).json.membership, 'pro');
    });

    done();
})().catch((e) => { console.error(e); process.exit(1); });
