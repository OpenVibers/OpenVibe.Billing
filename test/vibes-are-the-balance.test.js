'use strict';
/**
 * Vibes ARE the Balance (D13; the owner 12-04: "combine vibes with balance … 1-to-1 … $1 = 1.00 vibes", and 12-09:
 * "account balance is called vibes basically, they're the same"). A person's metered call (AI, Computer, GPU) is held
 * from their Vibes: the hold takes whole cents into the person's nano-USD float at par (1 bit = 1 cent = 10,000,000
 * nano-USD), the settle charges the exact cost, and the free whole cents go back to their Vibes. The journal balances,
 * reconciliation (fx.mirror) passes, projects and sandbox holds are untouched, and BILLING_VIBES_FLOAT=0 turns it off.
 *
 *   node test/vibes-are-the-balance.test.js
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/app');
const credits = require('../server/ops/credits');
const { post, balance } = require('../server/ledger');
const { reconcile } = require('../server/reconcile');

const INF = ['billing.credit.hold.create', 'billing.credit.hold.extend', 'billing.credit.hold.settle', 'billing.credit.hold.release'];
const PRJ = 'prj_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const CENT = 10_000_000n;
const RATE = { version: 'rc-v1', nano_usd_per_m: { input: '1000000', cached_read: '0', cache_write: '0', output: '0' }, per_request_nano_usd: '0' };
const key = (p) => `${p}:${crypto.randomBytes(8).toString('hex')}`;
const holdBody = (user, max, over = {}) => ({ idempotency_key: key('hold'), subject: { type: 'user', id: user.id }, max_nano_usd: String(max), rate_version: 'rc-v1', request_fingerprint: key('fp'), ...over });
// input tokens at 1,000,000 nano-USD per million = 1 nano-USD a token
const settleBody = (nanoCost) => ({ idempotency_key: key('settle'), usage: { input_tokens: Number(nanoCost), cached_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0 }, retail: RATE, supply_cost_nano_usd: '0', byok: false, attempts: [] });

(async () => {
    console.log('vibes are the balance');
    const t = await boot({ env: { BILLING_CREDITS: '1' } });
    const create = (body) => t.call('POST', '/internal/credits/holds', { body, cap: INF, sub: 'svc:ai' });
    const extend = (id, add) => t.call('POST', `/internal/credits/holds/${id}/extend`, { body: { add_nano_usd: String(add) }, cap: INF, sub: 'svc:ai' });
    const settle = (id, body) => t.call('POST', `/internal/credits/holds/${id}/settle`, { body, cap: INF, sub: 'svc:ai' });
    const release = (id) => t.call('POST', `/internal/credits/holds/${id}/release`, { body: {}, cap: INF, sub: 'svc:ai' });
    // Vibes the way a purchase leaves them (bits in the person's user_credit), booked straight through the ledger.
    const giveVibes = (user, bits) => post(t.ctx, {
        type: 'credit', idempotencyKey: key('test:vibes'), test: true, actor: { type: 'service', id: 'billing' }, toSubject: user.id,
        entries: [{ kind: 'import_adjustment', owner: null, currency: 'vibes-bits', amount: -bits }, { kind: 'user_credit', owner: user.id, currency: 'vibes-bits', amount: bits }],
        metadata: { credit: 'test_vibes' },
    });
    const vibes = async (user) => await balance(t.db, { kind: 'user_credit', owner: user.id, currency: 'vibes-bits' });
    const float = async (user) => BigInt(await balance(t.db, credits.A_INF.credit(user.id, null)));
    const balanced = async (label) => {
        const rows = await t.db.prepare('SELECT a.currency, SUM(e.amount)::text AS total FROM ledger_entries e JOIN accounts a ON a.id = e.account_id GROUP BY a.currency').all();
        for (const r of rows) assert.strictEqual(String(r.total), '0', `journal not balanced for ${r.currency} ${label}`);
    };

    const ana = t.user(1);
    let h1;
    await check('a hold takes whole cents from the person\'s Vibes at par', async () => {
        await giveVibes(ana, 500);                                    // 5.00 Vibes = $5
        const r = await create(holdBody(ana, 15n * CENT + 1n));       // a little over 15 cents
        assert.strictEqual(r.status, 201, r.text);
        h1 = r.json.hold_id;
        assert.strictEqual(await vibes(ana), 484, '16 cents moved (whole cents, rounded up)');
        assert.strictEqual(await float(ana), 16n * CENT);
        await balanced('after the hold');
    });

    await check('the settle charges the exact cost and gives the free whole cents back', async () => {
        const cost = 3n * CENT + 4_321n;                              // 3 cents and a bit
        const r = await settle(h1, settleBody(cost));
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json.charge_nano_usd, String(cost));
        // 16 cents in the float - 3.0004321 cents charged = 12.9995679 cents free: 12 whole cents back to Vibes.
        assert.strictEqual(await vibes(ana), 496);
        assert.strictEqual(await float(ana), 16n * CENT - cost - 12n * CENT, 'only the sub-cent remainder stays');
        assert.ok(await float(ana) < CENT);
        await balanced('after the settle');
    });

    await check('a release gives the whole hold back to Vibes', async () => {
        const before = await vibes(ana);
        const r = await create(holdBody(ana, 40n * CENT));
        assert.strictEqual(r.status, 201, r.text);
        assert.ok(await vibes(ana) < before);
        const rel = await release(r.json.hold_id);
        assert.strictEqual(rel.status, 200, rel.text);
        assert.strictEqual(await vibes(ana), before, 'every cent is back');
        await balanced('after the release');
    });

    await check('a longer call takes the extra from Vibes', async () => {
        const r = await create(holdBody(ana, 2n * CENT));
        const before = await vibes(ana);
        const ext = await extend(r.json.hold_id, 5n * CENT);
        assert.strictEqual(ext.status, 200, ext.text);
        assert.ok(await vibes(ana) <= before - 4, 'the extension came from Vibes');
        await release(r.json.hold_id);
        await balanced('after the extension');
    });

    await check('not enough Vibes is a plain 402', async () => {
        const ben = t.user(2);
        await giveVibes(ben, 1);
        const r = await create(holdBody(ben, 2n * CENT));
        assert.strictEqual(r.status, 402, r.text);
        assert.strictEqual(r.json.code, 'billing.insufficient_funds');
        assert.match(r.text, /Vibes/);
        assert.strictEqual(await vibes(ben), 1, 'nothing moved');
    });

    await check('a project\'s hold never spends the person\'s Vibes', async () => {
        const cy = t.user(3);
        await giveVibes(cy, 1000);
        const r = await create(holdBody(cy, CENT, { project_id: PRJ }));
        assert.strictEqual(r.status, 402, r.text);
        assert.strictEqual(await vibes(cy), 1000);
    });

    await check('reconciliation passes: fx.mirror counts the moves at par', async () => {
        const rep = await reconcile(t.ctx, { store: false });
        const fx = rep.checks.find((c) => c.id === 'fx.mirror');
        assert.ok(fx && fx.ok, JSON.stringify(fx));
        assert.strictEqual(rep.ok, true, JSON.stringify(rep.checks.filter((c) => !c.ok)));
    });
    await t.close();

    const off = await boot({ env: { BILLING_CREDITS: '1', BILLING_VIBES_FLOAT: '0' } });
    await check('BILLING_VIBES_FLOAT=0: holds spend the float only, as before', async () => {
        const dee = off.user(4);
        await post(off.ctx, {
            type: 'credit', idempotencyKey: key('test:vibes'), test: true, actor: { type: 'service', id: 'billing' }, toSubject: dee.id,
            entries: [{ kind: 'import_adjustment', owner: null, currency: 'vibes-bits', amount: -500 }, { kind: 'user_credit', owner: dee.id, currency: 'vibes-bits', amount: 500 }],
            metadata: { credit: 'test_vibes' },
        });
        const r = await off.call('POST', '/internal/credits/holds', { body: holdBody(dee, CENT), cap: INF, sub: 'svc:ai' });
        assert.strictEqual(r.status, 402, r.text);
    });
    await off.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
