'use strict';
/**
 * Try Balance first (12-08, plan AD.43: the owner tests the money path before Balance opens to everyone): with Open
 * Balance off, the people in the owner's `testers` list have Balance (their own reads, holds, top-up offers), everyone
 * else is still told it is not open, and the expired-hold sweep runs for their holds.
 */
const assert = require('assert');
const crypto = require('crypto');
const { boot, check, done } = require('./helpers/app');
const { creditsOpenFor } = require('../server/ops/common');

const INF = ['billing.credit.hold.create', 'billing.credit.hold.settle', 'billing.credit.hold.release'];
const holdBody = (id) => ({
    idempotency_key: `hold:${crypto.randomBytes(8).toString('hex')}`, subject: { type: 'user', id },
    max_nano_usd: '1000000', rate_version: 'rc-v1', request_fingerprint: crypto.randomBytes(8).toString('hex'),
});

(async () => {
    console.log('Try Balance first');
    const t = await boot({ env: {} });
    const owner = t.user(901, 'owner');
    const other = t.user(902, 'other');
    const tokenOf = (u, name) => t.network.signUser({ subject_id: u.id, username: name });
    const me = (u, name) => fetch(`${t.base}/api/me/balance`, { headers: { Authorization: `Bearer ${tokenOf(u, name)}`, Origin: 'https://openvibe.network' } });
    const hold = (u) => t.call('POST', '/internal/credits/holds', { body: holdBody(u.id), cap: INF, sub: 'svc:ai' });

    await check('closed to everyone: nobody has Balance', async () => {
        assert.strictEqual(t.ctx.config.credits.enabled, false);
        assert.strictEqual((await me(owner, 'owner')).status, 404);
        assert.strictEqual((await hold(owner)).status, 503);
        assert.strictEqual(creditsOpenFor(t.ctx.config), false, 'no sweep');
    });

    await check('the owner as a tester: their Balance and holds work; everyone else is still closed', async () => {
        t.ctx.config.credits.testers = [owner.id];
        const mine = await me(owner, 'owner');
        assert.strictEqual(mine.status, 200, await mine.clone().text());
        assert.strictEqual((await me(other, 'other')).status, 404, 'someone else: not open yet');
        const h = await hold(owner);
        assert.ok([200, 201, 402, 409].includes(h.status) && h.status !== 503, `a tester's hold reaches the ledger (${h.status}: ${h.text})`);
        assert.strictEqual((await hold(other)).status, 503, 'not for anyone else');
        assert.strictEqual(creditsOpenFor(t.ctx.config), true, 'the sweep runs for their holds');
        assert.strictEqual(creditsOpenFor(t.ctx.config, `user:${owner.id}`), true);
        assert.strictEqual(creditsOpenFor(t.ctx.config, { type: 'user', id: other.id }), false);
    });

    await check('the setting: usr_ ids only, and Open Balance still opens it for everyone', async () => {
        const { SCHEMA, applyValues } = require('../server/config-store');
        const s = SCHEMA.properties.testers;
        assert.strictEqual(s['x-danger'], true, 'it opens money for people: a danger key');
        assert.strictEqual(s.items.pattern, '^usr_[0-9A-Za-z]{8,40}$');
        const cfg = {};
        applyValues(cfg, { credits: false, testers: [owner.id, 'app_x', 'nope'] });
        assert.deepStrictEqual(cfg.credits.testers, [owner.id], 'only usr_ ids are kept');
        t.ctx.config.credits.testers = [];
        t.ctx.config.credits.enabled = true;
        assert.strictEqual((await me(other, 'other')).status, 200, 'open to everyone');
        t.ctx.config.credits.enabled = false;
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
