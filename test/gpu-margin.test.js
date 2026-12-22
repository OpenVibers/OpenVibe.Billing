'use strict';
/**
 * A rented GPU is charged its cost plus the person's own ai.gpu margin (the owner, 12-08: cost +5 %, locked prices;
 * ops/credits.js gpuCeiling). OpenVibe.AI works the charge out and settles at rate gpu-second@1; Billing never takes
 * more than the stated cost plus the margin the price book gives that person, whatever the caller asks.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/app');
const credits = require('../server/ops/credits');
const { post } = require('../server/ledger');

const CAP = ['billing.credit.hold.create', 'billing.credit.hold.settle', 'billing.credit.hold.release'];
const DAY = 86_400_000;
const COST = 1_000_000n;   // what the GPU cost OpenVibe, nano-USD

(async () => {
    console.log('gpu margin');
    const t = await boot({ env: { BILLING_CREDITS: '1' } });
    const call = (method, path, body) => t.call(method, path, { body, cap: [...CAP, 'billing.ledger.admin'], sub: 'svc:ai' });
    const fund = (user, amount) => post(t.ctx, {
        type: 'credit', idempotencyKey: `test:fund:${crypto.randomBytes(8).toString('hex')}`, test: true,
        actor: { type: 'service', id: 'billing' }, toSubject: user.id,
        entries: [
            { kind: 'provider_clearing', owner: 'stripe', currency: 'nano-usd', amount: -BigInt(amount) },
            { ...credits.A_INF.credit(user.id, null), amount: BigInt(amount) },
        ],
        metadata: { credit: 'test_top_up' },
    });
    // A GPU rent the way OpenVibe.AI settles one (server/gpu/endpoints.js): the whole charge as the per-request part.
    async function rent(user, askedNano, { version = 'gpu-second@1', supply = COST } = {}) {
        await fund(user, 5_000_000);
        const hold = await call('POST', '/internal/credits/holds', {
            idempotency_key: `gpu-hold:${crypto.randomBytes(8).toString('hex')}`, subject: { type: 'user', id: user.id },
            max_nano_usd: '2000000', rate_version: version, request_fingerprint: crypto.randomBytes(8).toString('hex'), service: 'ai',
        });
        assert.strictEqual(hold.status, 201, hold.text);
        const s = await call('POST', `/internal/credits/holds/${hold.json.hold_id}/settle`, {
            idempotency_key: `gpu-settle:${crypto.randomBytes(8).toString('hex')}`,
            usage: { input_tokens: 0, cached_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0 },
            retail: { version, nano_usd_per_m: { input: '0', cached_read: '0', cache_write: '0', output: '0' }, per_request_nano_usd: String(askedNano) },
            supply_cost_nano_usd: String(supply), byok: false, attempts: [],
        });
        assert.strictEqual(s.status, 201, s.text);
        const txn = await t.db.prepare('SELECT metadata FROM transactions WHERE id = ?').get(s.json.journal_id);
        const meta = typeof txn.metadata === 'string' ? JSON.parse(txn.metadata) : txn.metadata;
        return { charge: s.json.charge_nano_usd, released: s.json.released_nano_usd, margin: meta.margin || null };
    }
    const locks = async () => Number((await t.db.prepare('SELECT COUNT(*) AS n FROM price_locks').get()).n);

    const early = t.user(801);

    await check('a GPU rent asked at the old 15 % is charged cost +5 %, the book\'s margin', async () => {
        const before = await locks();
        const r = await rent(t.user(800), 1_150_000);
        assert.strictEqual(r.charge, '1050000');
        assert.strictEqual(r.released, '950000', 'the rest of the hold goes back');
        assert.deepStrictEqual(r.margin, { item: 'ai.gpu', percent: 5, max_nano_usd: '1050000', asked_nano_usd: '1150000', capped: true });
        assert.strictEqual(await locks(), before, 'a settle records no price lock');
    });

    await check('a charge under the margin stands as asked (AI may charge less)', async () => {
        const r = await rent(t.user(802), 1_000_000);
        assert.strictEqual(r.charge, '1000000');
        assert.strictEqual(r.margin.capped, false);
    });

    await check('a person locked before a rise keeps their lower GPU margin; someone new pays today\'s', async () => {
        const seen = await call('GET', `/internal/credits/prices/${early.id}`);
        assert.strictEqual(seen.status, 200, seen.text);
        t.clock.offset += DAY;
        const up = await call('POST', '/api/v1/admin/prices', { item: 'ai.gpu', kind: 'margin_percent', value: 8, note: 'the test: a higher margin' });
        assert.strictEqual(up.status, 201, up.text);
        assert.strictEqual((await rent(early, 1_150_000)).charge, '1050000', 'locked at 5 %');
        assert.strictEqual((await rent(t.user(803), 1_150_000)).charge, '1080000', 'today\'s 8 %');
    });

    await check('a margin that goes down reaches everyone at the settle', async () => {
        t.clock.offset += DAY;
        const down = await call('POST', '/api/v1/admin/prices', { item: 'ai.gpu', kind: 'margin_percent', value: 2, note: 'the test: a lower margin' });
        assert.strictEqual(down.status, 201, down.text);
        assert.strictEqual((await rent(early, 1_050_000)).charge, '1020000');
        assert.strictEqual((await rent(t.user(804), 1_080_000)).charge, '1020000');
    });

    await check('a cost of 3 nano rounds up to the nano, like the caller', async () => {
        assert.strictEqual((await rent(t.user(805), 9, { supply: 3n })).charge, '4');
    });

    await check('a call that is not a GPU rent, or states no cost, is charged as asked', async () => {
        const other = await rent(t.user(806), 1_150_000, { version: 'rc-v1' });
        assert.strictEqual(other.charge, '1150000');
        assert.strictEqual(other.margin, null);
        const noCost = await rent(t.user(807), 1_150_000, { supply: 0n });
        assert.strictEqual(noCost.charge, '1150000');
        assert.strictEqual(noCost.margin, null);
    });

    await t.assertReconciled('after GPU settles');
    done();
})().catch((e) => { console.error(e); process.exit(1); });
