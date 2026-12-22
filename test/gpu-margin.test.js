'use strict';
/**
 * A rented GPU is charged its cost plus the person's own ai.gpu margin (the owner, 12-08: cost +5 %, locked prices;
 * ops/credits.js gpuCeiling). OpenVibe.AI works the charge out and settles at rate gpu-second@1; Billing never takes
 * more than the stated cost plus the margin the price book gives that person, whatever the caller asks. The receipt
 * says what was actually collected and what is still owed after the cap; a measured cost of zero is a maximum of zero,
 * and an unknown cost or margin leaves the hold unsettled until a retry with the same key. The cap is behind
 * BILLING_GPU_MARGIN_CAP, off by default (until OpenVibe.AI records the receipt's charge); off, nothing changes.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/app');
const credits = require('../server/ops/credits');
const { post } = require('../server/ledger');

const CAP = ['billing.credit.hold.create', 'billing.credit.hold.settle', 'billing.credit.hold.release'];
const DAY = 86_400_000;
const COST = 1_000_000n;   // what the GPU cost OpenVibe, nano-USD
const key = (what) => `${what}:${crypto.randomBytes(8).toString('hex')}`;

(async () => {
    console.log('gpu margin');
    let t = await boot({ env: { BILLING_CREDITS: '1', BILLING_GPU_MARGIN_CAP: '1' } });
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
    async function holdFor(user, { version = 'gpu-second@1', funds = 5_000_000, max = 2_000_000 } = {}) {
        await fund(user, funds);
        const hold = await call('POST', '/internal/credits/holds', {
            idempotency_key: key('gpu-hold'), subject: { type: 'user', id: user.id },
            max_nano_usd: String(max), rate_version: version, request_fingerprint: crypto.randomBytes(8).toString('hex'), service: 'ai',
        });
        assert.strictEqual(hold.status, 201, hold.text);
        return hold.json.hold_id;
    }
    const settleBody = (askedNano, { version = 'gpu-second@1', supply = COST, idem = key('gpu-settle') } = {}) => ({
        idempotency_key: idem,
        usage: { input_tokens: 0, cached_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0 },
        retail: { version, nano_usd_per_m: { input: '0', cached_read: '0', cache_write: '0', output: '0' }, per_request_nano_usd: String(askedNano) },
        supply_cost_nano_usd: String(supply), byok: false, attempts: [],
    });
    const settle = (holdId, body) => call('POST', `/internal/credits/holds/${holdId}/settle`, body);
    const marginOf = async (journalId) => {
        const txn = await t.db.prepare('SELECT metadata FROM transactions WHERE id = ?').get(journalId);
        const meta = typeof txn.metadata === 'string' ? JSON.parse(txn.metadata) : txn.metadata;
        return meta.margin || null;
    };
    async function rent(user, askedNano, opts = {}) {
        const s = await settle(await holdFor(user, opts), settleBody(askedNano, opts));
        assert.strictEqual(s.status, 201, s.text);
        return { charge: s.json.charge_nano_usd, released: s.json.released_nano_usd, margin: await marginOf(s.json.journal_id) };
    }
    const locks = async () => Number((await t.db.prepare('SELECT COUNT(*) AS n FROM price_locks').get()).n);
    const holdRow = async (id) => t.db.prepare('SELECT status, held_nano_usd FROM credit_holds WHERE id = ?').get(id);
    const settlements = async (id) => Number((await t.db.prepare('SELECT COUNT(*) AS n FROM credit_settlements WHERE hold_id = ?').get(id)).n);
    const floatOf = async (user) => String(await credits.available(t.db, (await t.db.prepare(`SELECT id FROM accounts WHERE kind = 'usd_credit' AND owner_subject = ?`).get(`user:${user.id}`)).id));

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

    await check('a call that is not a GPU rent is charged as asked, with or without a stated cost', async () => {
        const other = await rent(t.user(806), 1_150_000, { version: 'rc-v1' });
        assert.strictEqual(other.charge, '1150000');
        assert.strictEqual(other.margin, null);
        const noCost = await rent(t.user(807), 1_150_000, { version: 'rc-v1', supply: 0n });
        assert.strictEqual(noCost.charge, '1150000');
        assert.strictEqual(noCost.margin, null);
    });

    // The receipts OpenVibe.AI records (server/gpu/endpoints.js settle, server/credit-settlements.js): what was collected
    // and what is owed, after the cap, the same on every replay of the key.
    await check('receipt: capped — charge_nano_usd is the collected cap, not what was asked', async () => {
        const holdId = await holdFor(t.user(810));
        const s = await settle(holdId, settleBody(1_150_000));
        assert.strictEqual(s.status, 201, s.text);
        assert.strictEqual(s.json.charge_nano_usd, '1020000', 'cost +2 %, today\'s margin');
        assert.strictEqual(s.json.shortfall_nano_usd, '0');
        assert.strictEqual(s.json.released_nano_usd, '980000');
    });

    await check('receipt: partial — what is owed is the capped charge less what was collected', async () => {
        const user = t.user(811);
        const holdId = await holdFor(user, { funds: 500_000, max: 500_000 });
        const s = await settle(holdId, settleBody(1_150_000));
        assert.strictEqual(s.status, 201, s.text);
        assert.strictEqual(s.json.charge_nano_usd, '500000', 'all the person had');
        assert.strictEqual(s.json.shortfall_nano_usd, '520000', '1,020,000 capped less 500,000, never 650,000 against what was asked');
        assert.strictEqual(s.json.released_nano_usd, '0');
        assert.strictEqual(await floatOf(user), '0');
    });

    await check('receipt: lost — the same key returns the same receipt and charges nothing more', async () => {
        const user = t.user(812);
        const holdId = await holdFor(user);
        const body = settleBody(1_150_000);
        const first = await settle(holdId, body);
        assert.strictEqual(first.status, 201, first.text);
        const left = await floatOf(user);
        const again = await settle(holdId, body);
        assert.strictEqual(again.status, 200, again.text);
        for (const f of ['settlement_id', 'journal_id', 'charge_nano_usd', 'shortfall_nano_usd', 'released_nano_usd']) {
            assert.strictEqual(again.json[f], first.json[f], f);
        }
        assert.strictEqual(await floatOf(user), left);
        assert.strictEqual(await settlements(holdId), 1);
    });

    await check('receipt: late — a hold already expired is refused and nothing is collected', async () => {
        const user = t.user(813);
        const holdId = await holdFor(user);
        t.clock.offset += 10 * 60_000;
        await credits.sweepExpired(t.ctx);
        const s = await settle(holdId, settleBody(1_150_000));
        assert.strictEqual(s.status, 409, s.text);
        assert.strictEqual(s.json.code, 'billing.hold_terminal');
        assert.strictEqual(await settlements(holdId), 0);
        assert.strictEqual(await floatOf(user), '5000000');
    });

    await check('zero-vs-unknown: a measured cost of zero is a maximum of zero; a zero margin is the cost', async () => {
        const zero = await rent(t.user(814), 1_150_000, { supply: 0n });
        assert.strictEqual(zero.charge, '0');
        assert.strictEqual(zero.released, '2000000', 'the whole hold goes back');
        assert.deepStrictEqual(zero.margin, { item: 'ai.gpu', percent: 2, max_nano_usd: '0', asked_nano_usd: '1150000', capped: true });
        t.clock.offset += DAY;
        const free = await call('POST', '/api/v1/admin/prices', { item: 'ai.gpu', kind: 'margin_percent', value: 0, note: 'the test: no margin' });
        assert.strictEqual(free.status, 201, free.text);
        const atCost = await rent(t.user(815), 1_150_000);
        assert.strictEqual(atCost.charge, '1000000');
        assert.strictEqual(atCost.margin.percent, 0);
    });

    await check('zero-vs-unknown: an unknown margin leaves the hold unsettled; the same key settles it once it is known', async () => {
        const user = t.user(816);
        const holdId = await holdFor(user);
        t.clock.offset += 60_000;
        // The owner's book gives ai.gpu as a unit price, not a margin: the person's margin is unknown.
        const other = await call('POST', '/api/v1/admin/prices', { item: 'ai.gpu', kind: 'unit_price_nano', unit: 'hour', value: 900000, note: 'the test: no margin' });
        assert.strictEqual(other.status, 201, other.text);
        const body = settleBody(1_150_000);
        const refused = await settle(holdId, body);
        assert.strictEqual(refused.status, 503, refused.text);
        assert.strictEqual(refused.json.code, 'billing.gpu_margin_unknown');
        const open = await holdRow(holdId);
        assert.deepStrictEqual([open.status, String(open.held_nano_usd)], ['active', '2000000']);
        assert.strictEqual(await settlements(holdId), 0);
        assert.strictEqual(await floatOf(user), '3000000', 'only the hold is reserved; nothing was charged');
        // A non-GPU call is unchanged by the unknown GPU margin.
        assert.strictEqual((await rent(t.user(817), 1_150_000, { version: 'rc-v1' })).charge, '1150000');
        t.clock.offset += 60_000;
        const back = await call('POST', '/api/v1/admin/prices', { item: 'ai.gpu', kind: 'margin_percent', value: 5, note: 'the test: the margin again' });
        assert.strictEqual(back.status, 201, back.text);
        const settled = await settle(holdId, body);
        assert.strictEqual(settled.status, 201, settled.text);
        assert.strictEqual(settled.json.charge_nano_usd, '1050000', 'cost +5 %, the margin now known');
        const replay = await settle(holdId, body);
        assert.strictEqual(replay.status, 200, replay.text);
        assert.strictEqual(replay.json.settlement_id, settled.json.settlement_id);
        assert.strictEqual(await settlements(holdId), 1);
    });

    await check('zero-vs-unknown: a GPU settle that states no cost is unknown, refused before anything moves', async () => {
        const user = t.user(818);
        const holdId = await holdFor(user);
        const body = settleBody(1_150_000);
        delete body.supply_cost_nano_usd;
        await assert.rejects(credits.settleHold(t.ctx, { hold_id: holdId, ...body }), (e) => e.status === 503 && e.code === 'billing.gpu_cost_unknown');
        assert.strictEqual((await holdRow(holdId)).status, 'active');
        assert.strictEqual(await settlements(holdId), 0);
    });

    // Through the mounted route, the way OpenVibe.AI calls it: an unmeasured cost or an unknown margin is a 503 its queue
    // retries with the same key (never the 409/422 it files as decided, never a charge of zero), the hold outlives the
    // sweep while it waits, and a measured zero is still a maximum of zero.
    await check('mounted-unknown-zero-and-same-key-recovery', async () => {
        const user = t.user(830);
        const holdId = await holdFor(user);
        const body = settleBody(1_150_000);
        const { supply_cost_nano_usd: _cost, ...unmeasured } = body;
        const noCost = await settle(holdId, unmeasured);
        assert.strictEqual(noCost.status, 503, noCost.text);
        assert.strictEqual(noCost.json.code, 'billing.gpu_cost_unknown');
        const nullCost = await settle(holdId, { ...body, supply_cost_nano_usd: null });
        assert.strictEqual(nullCost.status, 503, nullCost.text);
        assert.strictEqual(nullCost.json.code, 'billing.gpu_cost_unknown');
        const nothingAsked = await settle(holdId, { ...settleBody(0, { idem: body.idempotency_key }), supply_cost_nano_usd: undefined });
        assert.strictEqual(nothingAsked.status, 503, 'an unmeasured cost is never recorded as zero, even with nothing asked');
        // The rest of the body is still the contract's: a malformed one is a 422 whether or not the cost is stated.
        const malformed = await settle(holdId, { ...unmeasured, usage: { input_tokens: -1, cached_read_tokens: 0, cache_write_tokens: 0, output_tokens: 0 } });
        assert.strictEqual(malformed.status, 422, malformed.text);
        // Past the ordinary lease the sweep runs; the deferred hold is still open, its money still reserved.
        t.clock.offset += 10 * 60_000;
        await credits.sweepExpired(t.ctx);
        let open = await holdRow(holdId);
        assert.deepStrictEqual([open.status, String(open.held_nano_usd)], ['active', '2000000']);
        assert.strictEqual(await settlements(holdId), 0);
        assert.strictEqual(await floatOf(user), '3000000', 'nothing was charged while the cost was unknown');

        // The cost is measured now, but the book has no ai.gpu margin: unknown again, retryable, the hold kept.
        const other = await call('POST', '/api/v1/admin/prices', { item: 'ai.gpu', kind: 'unit_price_nano', unit: 'hour', value: 900000, note: 'the test: no margin' });
        assert.strictEqual(other.status, 201, other.text);
        const noMargin = await settle(holdId, body);
        assert.strictEqual(noMargin.status, 503, noMargin.text);
        assert.strictEqual(noMargin.json.code, 'billing.gpu_margin_unknown');
        t.clock.offset += 10 * 60_000;
        await credits.sweepExpired(t.ctx);
        open = await holdRow(holdId);
        assert.deepStrictEqual([open.status, String(open.held_nano_usd)], ['active', '2000000']);
        // A rent that is not a GPU still needs its cost stated, as the contract says.
        const nonGpu = await holdFor(t.user(831), { version: 'rc-v1' });
        const { supply_cost_nano_usd: _c2, ...nonGpuBody } = settleBody(1_150_000, { version: 'rc-v1' });
        const refusedNonGpu = await settle(nonGpu, nonGpuBody);
        assert.strictEqual(refusedNonGpu.status, 422, refusedNonGpu.text);

        // The margin is known again: the same key settles once, at cost +5 %, and replays that receipt.
        t.clock.offset += 60_000;
        const back = await call('POST', '/api/v1/admin/prices', { item: 'ai.gpu', kind: 'margin_percent', value: 5, note: 'the test: the margin again' });
        assert.strictEqual(back.status, 201, back.text);
        const settled = await settle(holdId, body);
        assert.strictEqual(settled.status, 201, settled.text);
        assert.strictEqual(settled.json.charge_nano_usd, '1050000');
        assert.strictEqual(settled.json.supply_cost_nano_usd, '1000000');
        assert.strictEqual(settled.json.shortfall_nano_usd, '0');
        const replay = await settle(holdId, body);
        assert.strictEqual(replay.status, 200, replay.text);
        assert.strictEqual(replay.json.settlement_id, settled.json.settlement_id);
        assert.strictEqual(replay.json.charge_nano_usd, '1050000');
        assert.strictEqual(await settlements(holdId), 1);
        assert.strictEqual(await floatOf(user), '3950000');

        // A measured cost of zero, stated, is a maximum of zero: settled, not deferred.
        const zeroHold = await holdFor(t.user(832));
        const zero = await settle(zeroHold, settleBody(1_150_000, { supply: 0n }));
        assert.strictEqual(zero.status, 201, zero.text);
        assert.strictEqual(zero.json.charge_nano_usd, '0');
        assert.strictEqual(zero.json.released_nano_usd, '2000000');
    });

    await t.assertReconciled('after GPU settles');
    await t.close();

    // Off by default: until OpenVibe.AI records the charge the receipt confirms, a GPU rent is charged as asked.
    t = await boot({ env: { BILLING_CREDITS: '1' } });
    await check('BILLING_GPU_MARGIN_CAP unset: a GPU rent is charged as asked, no margin read, nothing deferred', async () => {
        const before = await locks();
        const r = await rent(t.user(820), 1_150_000);
        assert.strictEqual(r.charge, '1150000');
        assert.strictEqual(r.margin, null);
        const zero = await rent(t.user(821), 1_150_000, { supply: 0n });
        assert.strictEqual(zero.charge, '1150000');
        // Off, a settle body without its cost is the contract's 422, as before, GPU or not.
        const { supply_cost_nano_usd: _cost, ...unmeasured } = settleBody(1_150_000);
        const refused = await settle(await holdFor(t.user(822)), unmeasured);
        assert.strictEqual(refused.status, 422, refused.text);
        assert.strictEqual(await locks(), before);
    });
    await t.assertReconciled('with the cap off');
    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
