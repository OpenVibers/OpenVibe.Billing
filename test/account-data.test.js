'use strict';
/**
 * ADR-033: Billing's part of an account export and deletion (server/account-data.js), with a stand-in Network. The
 * export carries the person's balances and every money record about them, a creator's subscriptions without the
 * members' identities; a deletion keeps the money records (the ledger still reconciles) and removes settings (tier
 * prices, connected payment accounts), confirmed once with its counts. The route is loopback only and signed.
 */
const assert = require('assert');
const http = require('http');
const crypto = require('crypto');
const { createNetworkSender, uncovered } = require('openvibe-sdk/account-data');
const { boot, fund, check, done } = require('./helpers/app');
const { TABLES } = require('../server/account-data');
const { testDb } = require('./helpers/db');

async function startNetworkStub() {
    const calls = [];
    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
            const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
            if (req.url === '/oauth/token') return json(200, { access_token: 'tok_billing', token_type: 'Bearer', expires_in: 300 });
            calls.push({ url: req.url, auth: req.headers.authorization, body: JSON.parse(Buffer.concat(chunks).toString() || 'null') });
            return json(201, {});
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { url: `http://127.0.0.1:${server.address().port}`, calls, close: () => new Promise((r) => server.close(r)) };
}

const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const ulid = () => Array.from(crypto.randomBytes(26), (b) => CROCKFORD[b % 32]).join('');
const envelope = (id, type, payload) => ({ event_id: id, event_type: type, source: 'network', version: 1, timestamp: new Date().toISOString(), actor: { type: 'service', id: 'network' }, subject: { type: 'account', id: payload.subject }, visibility: 'internal', payload });

(async () => {
    await check('every table that names a person is covered or exempted with a reason', async () => {
        const d = await testDb();
        try {
            const missing = await uncovered(d, {
                tables: TABLES,
                exempt: {
                    "account_data_events": "the ledger of requests itself: which export and deletion Billing applied",
                    "config_snapshots": "the owner-settings journal: the acting operator and key names, a configuration history rather than the account's own data",
                    "price_book": "the public price list: created_by is the operator who set a price, not a customer's record",
                    "promotions": "the owner's promotions: created_by is the operator who set one; a list audience's ids are taken out on erase (ops/promotions.js forget)",
                },
            });
            assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);
        } finally { await d.close(); }
    });

    const stub = await startNetworkStub();
    const secret = crypto.randomBytes(32).toString('hex');
    const t = await boot({ env: { BILLING_EVENTS_SECRET: secret, BILLING_RENEWAL_GRACE_DAYS: '0' }, accountSend: createNetworkSender({ networkInternalUrl: stub.url, clientId: 'billing', clientSecret: 'shh' }) });
    const fan = t.user(61);
    const creator = t.user(62);
    const accountData = t.app.locals.accountData;
    const send = t.app.locals.accountSend;
    const files = (part) => Object.fromEntries(part.body.files.map((f) => [f.name, f.content]));

    await check('a fan and a creator make money records through the API', async () => {
        await fund(t, fan, 2000);
        const tip = await t.call('POST', '/api/v1/transfers', { cap: ['billing.transfer.create'], body: { from: fan, to: creator, amount: 300, kind: 'donation', message: 'gg' } });
        assert.strictEqual(tip.status, 201, tip.text);
        const put = await t.call('PUT', `/api/v1/tiers/${creator.id}/1`, { cap: ['billing.tier.manage'], body: { price_cents: 300 }, headers: { 'Idempotency-Key': `tier-${crypto.randomUUID()}` } });
        assert.strictEqual(put.status, 200, put.text);
        const sub = await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: fan, streamer: creator, source: 'credit' } });
        assert.strictEqual(sub.status, 201, sub.text);
    });

    await check("the fan's export: balances, what they sent, their subscription and entitlement", async () => {
        const out = await accountData.apply(envelope(`evt_${ulid()}`, 'network.account.export_requested', { export_id: 'exp_01JZ0000000000000000000EX1', subject: fan.id }), { send });
        assert.strictEqual(out, 'exported');
        const part = stub.calls.find((c) => c.url === '/internal/account-exports/exp_01JZ0000000000000000000EX1/parts');
        assert.strictEqual(part.auth, 'Bearer tok_billing');
        const f = files(part);
        assert.ok(f['balances.json'].some((b) => b.kind === 'user_credit' && Number(b.balance) === 2000 - 300 - 300), JSON.stringify(f['balances.json']));
        assert.deepStrictEqual(f['transactions-sent.json'].map((x) => x.type).sort(), ['donation', 'subscription']);
        assert.strictEqual(f['subscriptions.json'].length, 1);
        assert.strictEqual(f['entitlements.json'].length, 1);
    });

    await check("the creator's export: what they received and their subscriptions, without who the members are", async () => {
        await accountData.apply(envelope(`evt_${ulid()}`, 'network.account.export_requested', { export_id: 'exp_01JZ0000000000000000000EX2', subject: creator.id }), { send });
        const f = files(stub.calls.find((c) => c.url === '/internal/account-exports/exp_01JZ0000000000000000000EX2/parts'));
        assert.ok(f['transactions-received.json'].length >= 2);
        assert.strictEqual(f['subscriptions-to-you.json'].length, 1);
        assert.ok(!('subscriber' in f['subscriptions-to-you.json'][0]), "the member's identity is not the creator's data");
        assert.deepStrictEqual(f['tier-prices.json'].map((x) => [x.tier, Number(x.price_cents)]), [[1, 300]]);
    });

    await check('a deletion keeps the money records, removes tier prices, and is confirmed once', async () => {
        const before = Number(await t.db.value('SELECT COUNT(*)::int FROM transactions'));
        const del = envelope(`evt_${ulid()}`, 'network.account.deleted', { deletion_id: 'del_01JZ0000000000000000000DE1', subject: creator.id, requested_at: new Date(Date.now() - 30 * 86400000).toISOString(), deleted_at: new Date().toISOString() });
        assert.strictEqual(await accountData.apply(del, { send }), 'erased');
        assert.strictEqual(Number(await t.db.value('SELECT COUNT(*)::int FROM transactions')), before, 'the ledger stays whole');
        assert.strictEqual(Number(await t.db.value('SELECT COUNT(*)::int FROM subscription_tiers WHERE streamer = $1', [creator.id])), 0);
        const conf = stub.calls.filter((c) => c.url === '/internal/account-deletions/del_01JZ0000000000000000000DE1/confirmations');
        assert.strictEqual(conf.length, 1);
        assert.ok(conf[0].body.retained.transactions_received >= 2, JSON.stringify(conf[0].body));
        assert.ok(conf[0].body.retained.accounts >= 1);
        assert.notStrictEqual(await accountData.apply(del, { send }), 'erased', 'a redelivery never erases twice');
        await t.assertReconciled('after a deletion');
    });

    await check('an erased member is never charged again: the membership and the Vibes subscription stop renewing', async () => {
        const member = t.user(63);
        const other = t.user(64);
        await fund(t, member, 3000);
        const join = await t.call('POST', '/api/v1/memberships', { cap: ['billing.subscription.manage'], body: { subject: member, plan: 'plus' } });
        assert.strictEqual(join.status, 201, join.text);
        const sub = await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: member, streamer: other, source: 'credit' } });
        assert.strictEqual(sub.status, 201, sub.text);
        const credit = (await t.balances(member.id)).credit;
        const sent = async () => Number(await t.db.value("SELECT COUNT(*)::int FROM transactions WHERE from_subject = $1 AND type = 'subscription'", [member.id]));
        const txns = await sent();
        const del = envelope(`evt_${ulid()}`, 'network.account.deleted', { deletion_id: 'del_01JZ0000000000000000000DE2', subject: member.id, requested_at: new Date(Date.now() - 30 * 86400000).toISOString(), deleted_at: new Date().toISOString() });
        assert.strictEqual(await accountData.apply(del, { send }), 'erased');
        t.clock.offset += 31 * 86400000;
        try {
            await require('../server/ops/memberships').sweep(t.ctx);
            await require('../server/ops/subscriptions').sweep(t.ctx);
            assert.strictEqual((await t.balances(member.id)).credit, credit, 'nothing charged after the erasure');
            assert.strictEqual(await sent(), txns, 'no renewal receipt');
            assert.strictEqual((await t.db.prepare('SELECT status FROM memberships WHERE subject = ?').get(member.id)).status, 'expired');
            assert.notStrictEqual((await t.db.prepare('SELECT status FROM subscriptions WHERE subscriber = ?').get(member.id)).status, 'active');
        } finally { t.clock.offset -= 31 * 86400000; }
        await t.assertReconciled('after an erased member\'s period ends');
    });

    // The sweeps read what is due, then charge each row in its own transaction: an erasure that lands in between (the
    // network event and the hourly sweep at once) must still stop the charge, decided on the row as it is now.
    const eraseWhileSweeping = (member, n) => {
        let fired = false;
        const racy = Object.create(t.db);
        racy.tx = async (fn, opts) => {
            if (!fired) {
                fired = true;
                const del = envelope(`evt_${ulid()}`, 'network.account.deleted', { deletion_id: `del_01JZ00000000000000000RACE${n}`, subject: member.id, requested_at: new Date(Date.now() - 30 * 86400000).toISOString(), deleted_at: new Date().toISOString() });
                assert.strictEqual(await accountData.apply(del, { send }), 'erased');
            }
            return await t.db.tx(fn, opts);
        };
        return { ...t.ctx, db: racy };
    };

    await check('an erasure between the membership sweep reading its list and charging is never charged', async () => {
        const member = t.user(65);
        await fund(t, member, 3000);
        const join = await t.call('POST', '/api/v1/memberships', { cap: ['billing.subscription.manage'], body: { subject: member, plan: 'plus' } });
        assert.strictEqual(join.status, 201, join.text);
        const credit = (await t.balances(member.id)).credit;
        t.clock.offset += 31 * 86400000;
        try {
            const out = await require('../server/ops/memberships').sweep(eraseWhileSweeping(member, 1));
            assert.deepStrictEqual(out.renewed, [], 'not renewed');
            assert.strictEqual((await t.balances(member.id)).credit, credit, 'nothing charged after the erasure');
            const row = await t.db.prepare('SELECT status, auto_renew FROM memberships WHERE subject = ?').get(member.id);
            assert.strictEqual(row.status, 'expired');
            assert.ok(!row.auto_renew);
        } finally { t.clock.offset -= 31 * 86400000; }
        await t.assertReconciled('after a membership erased mid-sweep');
    });

    await check('an erasure between the subscription sweep reading its list and charging is never charged, nor renewed later', async () => {
        const member = t.user(66);
        const other = t.user(67);
        await fund(t, member, 3000);
        const sub = await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: member, streamer: other, source: 'credit' } });
        assert.strictEqual(sub.status, 201, sub.text);
        const credit = (await t.balances(member.id)).credit;
        const subs = require('../server/ops/subscriptions');
        t.clock.offset += 31 * 86400000;
        try {
            await subs.sweep(eraseWhileSweeping(member, 2));
            assert.strictEqual((await t.balances(member.id)).credit, credit, 'nothing charged after the erasure');
            const row = await t.db.prepare('SELECT auto_renew, cancel_at_period_end FROM subscriptions WHERE subscriber = ?').get(member.id);
            assert.ok(!Number(row.auto_renew) && Number(row.cancel_at_period_end), `the erasure still stands: ${JSON.stringify(row)}`);
            await subs.sweep(t.ctx);
            t.clock.offset += 31 * 86400000;
            await subs.sweep(t.ctx);
            assert.strictEqual((await t.balances(member.id)).credit, credit, 'nothing charged a month later either');
            assert.notStrictEqual((await t.db.prepare('SELECT status FROM subscriptions WHERE subscriber = ?').get(member.id)).status, 'active');
        } finally { t.clock.offset -= 62 * 86400000; }
        await t.assertReconciled('after a subscription erased mid-sweep');
    });

    await check("an erased creator's members are not renewed into the erased account", async () => {
        const member = t.user(68);
        const gone = t.user(69);
        await fund(t, member, 3000);
        const sub = await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: member, streamer: gone, source: 'credit' } });
        assert.strictEqual(sub.status, 201, sub.text);
        const credit = (await t.balances(member.id)).credit;
        const del = envelope(`evt_${ulid()}`, 'network.account.deleted', { deletion_id: 'del_01JZ0000000000000000000DE3', subject: gone.id, requested_at: new Date(Date.now() - 30 * 86400000).toISOString(), deleted_at: new Date().toISOString() });
        assert.strictEqual(await accountData.apply(del, { send }), 'erased');
        t.clock.offset += 31 * 86400000;
        try {
            await require('../server/ops/subscriptions').sweep(t.ctx);
            assert.strictEqual((await t.balances(member.id)).credit, credit, "the member's Vibes stay theirs");
            assert.notStrictEqual((await t.db.prepare('SELECT status FROM subscriptions WHERE subscriber = ? AND streamer = ?').get(member.id, gone.id)).status, 'active');
        } finally { t.clock.offset -= 31 * 86400000; }
        await t.assertReconciled("after an erased creator's period ends");
    });

    await check('a Stripe subscription of an erased member, or to an erased creator, is cancelled at Stripe; a refusal is tried again', async () => {
        const subs = require('../server/ops/subscriptions');
        const member = t.user(70);
        const kept = t.user(71);
        const creator2 = t.user(72);
        const fan2 = t.user(73);
        const at = new Date(t.ctx.now()).toISOString();
        const end = new Date(t.ctx.now() + 20 * 86400000).toISOString();
        const row = (id, subscriber, streamer, ref) => t.db.prepare(`INSERT INTO subscriptions (id, subscriber, streamer, tier, provider, provider_ref, status, auto_renew, cancel_at_period_end, price_cents, current_period_end, created_at, updated_at)
            VALUES (?, ?, ?, 1, 'stripe', ?, 'active', 1, 0, 499, ?, ?, ?)`).run(id, subscriber, streamer, ref, end, at, at);
        await row('sub_erase_stripe_1', member.id, kept.id, 'sub_STRIPE_MEMBER');
        await row('sub_erase_stripe_2', fan2.id, creator2.id, 'sub_STRIPE_TO_CREATOR');
        await row('sub_erase_stripe_3', kept.id, fan2.id, 'sub_STRIPE_KEPT');
        for (const [who, n] of [[member, 4], [creator2, 5]]) {
            const del = envelope(`evt_${ulid()}`, 'network.account.deleted', { deletion_id: `del_01JZ0000000000000000000DE${n}`, subject: who.id, requested_at: new Date(Date.now() - 30 * 86400000).toISOString(), deleted_at: new Date().toISOString() });
            assert.strictEqual(await accountData.apply(del, { send }), 'erased');
        }
        const calls = [];
        let refuse = true;
        const stripe = { enabled: true, async cancelAtPeriodEnd(ref) { calls.push(ref); if (refuse) throw new Error('Stripe 503'); } };
        const first = await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.strictEqual(first.failed, 2, JSON.stringify(first));
        assert.strictEqual(Number((await t.db.prepare('SELECT cancel_at_period_end FROM subscriptions WHERE id = ?').get('sub_erase_stripe_1')).cancel_at_period_end), 0, 'a refusal changes nothing here');
        refuse = false;
        calls.length = 0;
        const second = await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.strictEqual(second.canceled, 2, JSON.stringify(second));
        assert.deepStrictEqual(calls.sort(), ['sub_STRIPE_MEMBER', 'sub_STRIPE_TO_CREATOR']);
        for (const id of ['sub_erase_stripe_1', 'sub_erase_stripe_2']) {
            const s = await t.db.prepare('SELECT cancel_at_period_end, auto_renew, status FROM subscriptions WHERE id = ?').get(id);
            assert.ok(Number(s.cancel_at_period_end) && !Number(s.auto_renew) && s.status === 'active', `${id}: ${JSON.stringify(s)}`);
        }
        const keptRow = await t.db.prepare('SELECT cancel_at_period_end, auto_renew FROM subscriptions WHERE id = ?').get('sub_erase_stripe_3');
        assert.ok(!Number(keptRow.cancel_at_period_end) && Number(keptRow.auto_renew), 'nobody erased: untouched');
        calls.length = 0;
        assert.strictEqual((await subs.stopErasedAtStripe(t.ctx, { stripe })).canceled, 0, 'each is cancelled once');
        assert.deepStrictEqual(calls, []);
        assert.deepStrictEqual(await subs.stopErasedAtStripe(t.ctx, { stripe: { enabled: false } }), { canceled: 0, failed: 0, skipped: 0 });
    });

    await check('the route is loopback only and signed', async () => {
        const unsigned = await fetch(`${t.base}/internal/events`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
        assert.strictEqual(unsigned.status, 401);
        const proxied = await fetch(`${t.base}/internal/events`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '203.0.113.9' }, body: '{}' });
        assert.strictEqual(proxied.status, 403);
    });

    await t.close();
    await stub.close();
    done();
})();
