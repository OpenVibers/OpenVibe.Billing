'use strict';
/**
 * ADR-033: Billing's part of an account export and deletion (server/account-data.js), with a stand-in Network. The
 * export carries the person's balances and every money record about them, a creator's subscriptions without the
 * members' identities; a deletion keeps the money records (the ledger still reconciles) and removes settings (tier
 * prices, connected payment accounts), confirmed once with its counts. The route is loopback only and signed.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { createDb } = require('openvibe-sdk/db');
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
                    "erased_subjects": "the stop list of erased accounts: the ids of an erased account and the accounts merged into it, kept so none of them is charged again (ops/erased.js)",
                    "config_snapshots": "the owner-settings journal: the acting operator and key names, a configuration history rather than the account's own data",
                    "price_book": "the public price list: created_by is the operator who set a price, not a customer's record",
                    "promotions": "the owner's promotions: created_by is the operator who set one; a list audience's ids are taken out on erase (ops/promotions.js forget)",
                    "ledger_entries.account_id": "a ledger account (accounts.id), not a person: who owns it is accounts.owner_subject; the person's balances are exported as balances.json and the journal is kept on erase",
                    "account_balances.account_id": "a ledger account (accounts.id), not a person: who owns it is accounts.owner_subject; the person's balances are exported as balances.json and the journal is kept on erase",
                    "credit_holds.account_id": "a ledger account (accounts.id), not a person: who owns it is accounts.owner_subject; the person's balances are exported as balances.json and the journal is kept on erase",
                    "credit_settlements.account_id": "a ledger account (accounts.id), not a person: who owns it is accounts.owner_subject; the person's balances are exported as balances.json and the journal is kept on erase",
                    "credit_sandbox_grants.account_id": "a ledger account (accounts.id), not a person: who owns it is accounts.owner_subject; the person's balances are exported as balances.json and the journal is kept on erase",
                    "provider_accounts.account_id": "the row's own subject's account id at the payment provider (PowerChat), not a second person: the row goes with its subject on erase",
                    "subscription_tiers.updated_by": "who set a creator's price (the product's service, or the person it acted for): not that person's record to export; an erased account's id is cleared from it (ops/tiers.js forget)",
                },
            });
            assert.deepStrictEqual(missing, [], `a table with a person column is neither covered nor exempted: ${missing.join(', ')}`);
        } finally { await d.close(); }
    });

    // migrations/0029 is the newest: main's database (every migration before it, with the deletion receipts of accounts
    // erased before this release) upgrades to it, and each of those accounts is on the stop list from then on.
    await check('::upgrade: main\'s database upgrades to the erased subjects migration, its deletion receipts on the stop list', async () => {
        const MIGRATIONS = path.join(__dirname, '..', 'migrations');
        const all = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
        const numbers = all.map((f) => f.slice(0, 4));
        assert.deepStrictEqual(numbers.filter((x, i) => numbers.indexOf(x) !== i), [], 'every migration has its own number');
        const mine = all.find((f) => /_erased_subjects\.sql$/.test(f));
        assert.ok(mine && mine === all[all.length - 1], 'the erased subjects migration comes after everything on main');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-erased-upgrade-'));
        const db = createDb({ pglite: true, service: 'billing-erased-upgrade' });
        const quietLog = { log() {}, warn() {} };
        try {
            for (const f of all.slice(0, -1)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
            await db.migrate({ dir, log: quietLog });
            assert.strictEqual(await db.value("SELECT to_regclass('erased_subjects') IS NULL"), true);
            await db.exec(`INSERT INTO account_data_events (id, kind, subject) VALUES
                ('del_before_1', 'deletion', 'erased-before'), ('del_before_2', 'deletion', 'erased-before'), ('exp_before', 'export', 'only-exported')`);
            fs.copyFileSync(path.join(MIGRATIONS, mine), path.join(dir, mine));
            await db.migrate({ dir, log: quietLog });
            const rows = await db.prepare('SELECT subject, erased_as, source FROM erased_subjects ORDER BY subject').all();
            assert.deepStrictEqual(rows.map((r) => ({ ...r })), [{ subject: 'erased-before', erased_as: 'erased-before', source: 'receipt' }], 'a deletion receipt, once; an export is not an erasure');
            assert.strictEqual(await require('../server/ops/common').erased(db, ['erased-before']), true);
            assert.strictEqual(await require('../server/ops/common').erased(db, ['only-exported']), false);
        } finally { await db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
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

    await check("the person who set another creator's tier price: their id is cleared on erase, the price stays", async () => {
        const seller = t.user(160);
        const setter = t.user(161);
        const put = await t.call('PUT', `/api/v1/tiers/${seller.id}/1`, { cap: ['billing.tier.manage'], body: { price_cents: 400, on_behalf_of: setter }, headers: { 'Idempotency-Key': `tier-${crypto.randomUUID()}` } });
        assert.strictEqual(put.status, 200, put.text);
        const row = () => t.db.prepare('SELECT price_cents, updated_by FROM subscription_tiers WHERE streamer = ? AND tier = 1').get(seller.id);
        assert.strictEqual((await row()).updated_by, setter.id, 'the price names who set it');
        const del = envelope(`evt_${ulid()}`, 'network.account.deleted', { deletion_id: 'del_01JZ0000000000000000000DE6', subject: setter.id, requested_at: new Date(Date.now() - 30 * 86400000).toISOString(), deleted_at: new Date().toISOString() });
        assert.strictEqual(await accountData.apply(del, { send }), 'erased');
        const after = await row();
        assert.strictEqual(after.updated_by, null, "the erased person's id is gone from the creator's tier");
        assert.strictEqual(Number(after.price_cents), 400, "the creator's price stays");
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

    const erase = async (who, n) => {
        const del = envelope(`evt_${ulid()}`, 'network.account.deleted', { deletion_id: `del_01JZ${'0'.repeat(18)}ZZZ${n}`, subject: who.id, requested_at: new Date(Date.now() - 30 * 86400000).toISOString(), deleted_at: new Date().toISOString() });
        assert.strictEqual(await accountData.apply(del, { send }), 'erased');
        return del;
    };
    const quiet = { log: { log() {} } };
    const freeze = async (on) => {
        const r = await t.call('POST', '/api/v1/admin/freeze', { cap: ['billing.ledger.admin'], key: null, body: { on, reason: 'test' } });
        assert.strictEqual(r.status, 200, r.text);
        return r.json;
    };

    // An account erased by the release before this one: its deletion receipt is there, but its membership, its Vibes
    // subscription and its restream places still renew (that release never stopped them), and the receipt stops any replay.
    await check('an account erased before the release that stops renewals is never charged either', async () => {
        const { renewalBeat } = require('../server/renewal-beat');
        const subs = require('../server/ops/subscriptions');
        const member = t.user(74);
        const other = t.user(75);
        await fund(t, member, 3000);
        assert.strictEqual((await t.call('POST', '/api/v1/memberships', { cap: ['billing.subscription.manage'], body: { subject: member, plan: 'plus' } })).status, 201);
        assert.strictEqual((await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: member, streamer: other, source: 'credit' } })).status, 201);
        await require('../server/ops/price-book').add(t.db, { item: 'restream.places', kind: 'unit_price_nano', unit: 'month', value: '5000000000', note: 'test price' }, 'owner', t.ctx.now() - 1000);
        const at = new Date(t.ctx.now()).toISOString();
        await t.db.prepare(`INSERT INTO restream_place_plans (id, subject, places, status, auto_renew, period_start, period_end, price_cents, created_at, updated_at)
            VALUES ('rsp_erased_before', ?, 10, 'active', true, ?, ?, 500, ?, ?)`).run(member.id, at, new Date(t.ctx.now() + 31 * 86400000 - 3600000).toISOString(), at, at);
        const del = await erase(member, 1);
        // What the release before left: the rows as they were, renewing.
        await t.db.exec("UPDATE memberships SET status = 'active', auto_renew = true, cancelled_at = NULL WHERE subject = $1", [member.id]);
        await t.db.exec('UPDATE subscriptions SET auto_renew = 1, cancel_at_period_end = 0 WHERE subscriber = $1', [member.id]);
        await t.db.exec("UPDATE restream_place_plans SET status = 'active', auto_renew = true, cancelled_at = NULL WHERE subject = $1", [member.id]);
        assert.notStrictEqual(await accountData.apply(del, { send }), 'erased', 'the receipt stops a replay of the erasure');
        const credit = (await t.balances(member.id)).credit;
        // Charges only (an ended membership's AI credit lapses in a transaction that moves no Vibes).
        const sent = async () => Number(await t.db.value("SELECT COUNT(*)::int FROM transactions WHERE from_subject = $1 AND type = 'subscription'", [member.id]));
        const txns = await sent();
        t.config.restreamPlaces.enabled = true;
        t.clock.offset += 31 * 86400000;
        try {
            const row = await subs.findPair(t.db, member.id, other.id);
            await assert.rejects(subs.pay(t.ctx, { subscriber: member.id, streamer: other.id, source: 'credit', priceCents: row.price_cents, autoRenew: true, renewal: true,
                idempotencyKey: await subs.renewalKey(t.db, row), renewalOf: { id: row.id, periodEnd: row.current_period_end }, actor: { principal: 'svc:billing', job: 'renewal-sweep' } }),
            (e) => e.code === 'billing.renewal_stopped', 'a renewal decided in its transaction refuses an erased account');
            const out = await renewalBeat(t.ctx, {}, quiet);
            assert.deepStrictEqual([out.memberships.renewed, out.restreamPlaces.renewed], [[], []], JSON.stringify(out));
            assert.ok(!out.subscriptions.renewed.includes(row.id), JSON.stringify(out.subscriptions));
            assert.strictEqual((await t.balances(member.id)).credit, credit, 'nothing charged');
            assert.strictEqual(await sent(), txns, 'no renewal receipt');
            assert.strictEqual((await t.db.prepare('SELECT status FROM memberships WHERE subject = ?').get(member.id)).status, 'expired');
            assert.strictEqual((await subs.find(t.db, row.id)).status, 'canceled');
            assert.strictEqual((await t.db.prepare('SELECT status FROM restream_place_plans WHERE subject = ?').get(member.id)).status, 'expired');
        } finally { t.clock.offset -= 31 * 86400000; t.config.restreamPlaces.enabled = false; }
        await t.assertReconciled('after an account erased before this release');
    });

    // A PowerChat receipt queued in a freeze settles after the deletion with the checkout's auto_renew: recorded, never renewing.
    for (const [n, who] of [[2, 'member'], [3, 'creator']]) {
        await check(`a late PowerChat receipt for an erased ${who} is recorded but never renews`, async () => {
            const fan = t.user(74 + 2 * n);
            const creator2 = t.user(75 + 2 * n);
            await fund(t, fan, 3000);
            const i = await t.call('POST', '/api/v1/intents', { cap: ['billing.intent.create'], body: { provider: 'powerchat', kind: 'subscription', subject: fan, streamer: creator2, route: 'site', auto_renew: true } });
            assert.strictEqual(i.status, 201, i.text);
            const eventId = `don-late-${n}-${ulid()}`;
            await freeze(true);
            let unfrozen = false;
            try {
                const queued = await t.powerchat({ type: 'donation.completed', streamer: { id: 'pc1', username: 'openvibe' }, data: { eventId, amountUsdCents: i.json.intent.amount_cents, appExternalRef: i.json.intent.checkout_ref } });
                assert.strictEqual(queued.status, 202, JSON.stringify(queued.json));
                await erase(who === 'member' ? fan : creator2, n);
                unfrozen = true;
                assert.ok((await freeze(false)).processed_after_unfreeze.processed >= 1);
            } finally { if (!unfrozen) await freeze(false); }
            assert.strictEqual(Number(await t.db.value('SELECT COUNT(*)::int FROM transactions WHERE receipt_ref = $1', [`powerchat:${eventId}`])), 1, 'the payment is recorded');
            const row = await t.db.prepare('SELECT status, auto_renew FROM subscriptions WHERE subscriber = ? AND streamer = ?').get(fan.id, creator2.id);
            assert.ok(row.status === 'active' && !Number(row.auto_renew), `the period is granted, never renewed: ${JSON.stringify(row)}`);
            const credit = (await t.balances(fan.id)).credit;
            t.clock.offset += 31 * 86400000;
            try {
                await require('../server/ops/subscriptions').sweep(t.ctx);
                assert.strictEqual((await t.balances(fan.id)).credit, credit, 'no monthly Vibes charge');
                assert.notStrictEqual((await t.db.prepare('SELECT status FROM subscriptions WHERE subscriber = ? AND streamer = ?').get(fan.id, creator2.id)).status, 'active');
            } finally { t.clock.offset -= 31 * 86400000; }
            await t.assertReconciled(`after a late receipt for an erased ${who}`);
        });
    }

    await check('Stripe: cancelled while frozen too, and a row the sweep expired after a refusal is still cancelled at Stripe', async () => {
        const { renewalBeat } = require('../server/renewal-beat');
        const subs = require('../server/ops/subscriptions');
        const member = t.user(84);
        const creator2 = t.user(85);
        const at = new Date(t.ctx.now()).toISOString();
        await t.db.prepare(`INSERT INTO subscriptions (id, subscriber, streamer, tier, provider, provider_ref, status, auto_renew, cancel_at_period_end, price_cents, current_period_end, created_at, updated_at)
            VALUES ('sub_erase_stripe_late', ?, ?, 1, 'stripe', 'sub_STRIPE_LATE', 'active', 1, 0, 499, ?, ?, ?)`).run(member.id, creator2.id, new Date(t.ctx.now() + 86400000).toISOString(), at, at);
        await erase(member, 4);
        const calls = [];
        const refusing = { stripe: { enabled: true, async cancelAtPeriodEnd(ref) { calls.push(ref); throw new Error('Stripe 503'); } } };
        await freeze(true);
        try {
            const frozen = await renewalBeat(t.ctx, refusing, quiet);
            assert.strictEqual(frozen.frozen, true);
            assert.ok(calls.includes('sub_STRIPE_LATE'), `Stripe is asked while frozen: ${JSON.stringify(calls)}`);
        } finally { await freeze(false); }
        const graceDays = t.ctx.rates.stripeGraceDays;
        t.clock.offset += (2 + graceDays) * 86400000;
        try {
            await renewalBeat(t.ctx, refusing, quiet);
            assert.strictEqual((await subs.find(t.db, 'sub_erase_stripe_late')).status, 'expired', 'the sweep ended it here, Stripe still has it');
            calls.length = 0;
            const ok = { stripe: { enabled: true, async cancelAtPeriodEnd(ref) { calls.push(ref); } } };
            const out = await renewalBeat(t.ctx, ok, quiet);
            assert.ok(calls.includes('sub_STRIPE_LATE') && out.stripe.canceled >= 1, `the retry still cancels it at Stripe: ${JSON.stringify({ calls, out: out.stripe })}`);
            const s = await subs.find(t.db, 'sub_erase_stripe_late');
            assert.ok(s.cancel_at_period_end && !s.auto_renew, JSON.stringify(s));
            calls.length = 0;
            await renewalBeat(t.ctx, ok, quiet);
            assert.ok(!calls.includes('sub_STRIPE_LATE'), 'cancelled once');
        } finally { t.clock.offset -= (2 + graceDays) * 86400000; }
    });

    await check("payments open again: an erased account's paused Stripe subscription is cancelled at Stripe, never resumed", async () => {
        const drain = require('../server/ops/payments-drain');
        const member = t.user(86);
        const creator2 = t.user(87);
        const kept = t.user(88);
        const at = new Date(t.ctx.now()).toISOString();
        const end = new Date(t.ctx.now() + 20 * 86400000).toISOString();
        for (const [id, subscriber, ref] of [['sub_erase_stripe_paused', member, 'sub_STRIPE_PAUSED'], ['sub_kept_stripe_paused', kept, 'sub_STRIPE_KEPT_PAUSED']]) {
            await t.db.prepare(`INSERT INTO subscriptions (id, subscriber, streamer, tier, provider, provider_ref, status, auto_renew, cancel_at_period_end, price_cents, current_period_end, created_at, updated_at)
                VALUES (?, ?, ?, 1, 'stripe', ?, 'active', 1, 0, 499, ?, ?, ?)`).run(id, subscriber.id, creator2.id, ref, end, at, at);
        }
        const did = { paused: [], resumed: [], canceled: [] };
        const stripe = { enabled: true, async pauseRenewals(ref) { did.paused.push(ref); }, async resumeRenewals(ref) { did.resumed.push(ref); }, async cancelAtPeriodEnd(ref) { did.canceled.push(ref); } };
        t.ctx.config.payments.open = false;
        try {
            await drain.reconcile(t.ctx, { stripe });
            assert.ok(did.paused.includes('sub_STRIPE_PAUSED'), JSON.stringify(did));
            await erase(member, 5);
        } finally { t.ctx.config.payments.open = true; }
        await drain.reconcile(t.ctx, { stripe });
        assert.ok(did.canceled.includes('sub_STRIPE_PAUSED') && !did.resumed.includes('sub_STRIPE_PAUSED'), JSON.stringify(did));
        assert.ok(did.resumed.includes('sub_STRIPE_KEPT_PAUSED') && !did.canceled.includes('sub_STRIPE_KEPT_PAUSED'), `nobody erased: resumed (${JSON.stringify(did)})`);
    });

    // Network's deletion names the account and the accounts merged into it (aliases); the SDK erases them all but its
    // receipt names the account only. An alias is never charged again either.
    const eraseWith = async (who, aliases, n) => {
        const del = envelope(`evt_${ulid()}`, 'network.account.deleted', { deletion_id: `del_01JZ${'0'.repeat(18)}AXS${n}`, subject: who.id, aliases, requested_at: new Date(Date.now() - 30 * 86400000).toISOString(), deleted_at: new Date().toISOString() });
        assert.strictEqual(await accountData.apply(del, { send }), 'erased');
        return del;
    };
    // Network's projection of an account it erased, the main one or one merged into it (OpenVibe.Network
    // server/identity/account-data.js: username deleted-<last 12 of the subject>, deleted_at; subjects.js userProjection).
    const tombstone = (who) => ({ subject: { type: 'user', id: who.id }, username: `deleted-${who.id.slice(-12).toLowerCase()}`, display_name: 'Deleted account', avatar_url: null, banned: false, deleted: true, legacy_ids: [] });
    const stripeRow = (id, subscriber, streamer, ref, end) => {
        const at = new Date(t.ctx.now()).toISOString();
        return t.db.prepare(`INSERT INTO subscriptions (id, subscriber, streamer, tier, provider, provider_ref, status, auto_renew, cancel_at_period_end, price_cents, current_period_end, created_at, updated_at)
            VALUES (?, ?, ?, 1, 'stripe', ?, 'active', 1, 0, 499, ?, ?, ?)`).run(id, subscriber.id, streamer.id, ref, end, at, at);
    };
    const subCharges = async (who) => Number(await t.db.value("SELECT COUNT(*)::int FROM transactions WHERE from_subject = $1 AND type = 'subscription'", [who.id]));

    await check('an account merged into an erased one: its Stripe subscription is cancelled at Stripe, a late receipt never renews, nothing is charged', async () => {
        const { renewalBeat } = require('../server/renewal-beat');
        const subs = require('../server/ops/subscriptions');
        const main = t.user(89);
        const alias = t.user(90);
        const creator2 = t.user(91);
        const creator3 = t.user(92);
        await fund(t, alias, 3000);
        assert.strictEqual((await t.call('POST', '/api/v1/memberships', { cap: ['billing.subscription.manage'], body: { subject: alias, plan: 'plus' } })).status, 201);
        assert.strictEqual((await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: alias, streamer: creator2, source: 'credit' } })).status, 201);
        await stripeRow('sub_alias_stripe', alias, t.user(110), 'sub_STRIPE_ALIAS', new Date(t.ctx.now() + 20 * 86400000).toISOString());
        const i = await t.call('POST', '/api/v1/intents', { cap: ['billing.intent.create'], body: { provider: 'powerchat', kind: 'subscription', subject: alias, streamer: creator3, route: 'site', auto_renew: true } });
        assert.strictEqual(i.status, 201, i.text);
        const eventId = `don-alias-${ulid()}`;
        await freeze(true);
        let unfrozen = false;
        try {
            const queued = await t.powerchat({ type: 'donation.completed', streamer: { id: 'pc1', username: 'openvibe' }, data: { eventId, amountUsdCents: i.json.intent.amount_cents, appExternalRef: i.json.intent.checkout_ref } });
            assert.strictEqual(queued.status, 202, JSON.stringify(queued.json));
            await eraseWith(main, [alias.id], 1);
            unfrozen = true;
            assert.ok((await freeze(false)).processed_after_unfreeze.processed >= 1);
        } finally { if (!unfrozen) await freeze(false); }
        assert.strictEqual(Number(await t.db.value('SELECT COUNT(*)::int FROM transactions WHERE receipt_ref = $1', [`powerchat:${eventId}`])), 1, 'the payment is recorded');
        const late = await t.db.prepare('SELECT status, auto_renew FROM subscriptions WHERE subscriber = ? AND streamer = ?').get(alias.id, creator3.id);
        assert.ok(late.status === 'active' && !Number(late.auto_renew), `the alias's late receipt grants the period, never renews: ${JSON.stringify(late)}`);
        const calls = [];
        const ok = { stripe: { enabled: true, async cancelAtPeriodEnd(ref) { calls.push(ref); } } };
        const credit = (await t.balances(alias.id)).credit;
        const txns = await subCharges(alias);
        t.clock.offset += 31 * 86400000;
        try {
            const out = await renewalBeat(t.ctx, ok, quiet);
            assert.ok(calls.includes('sub_STRIPE_ALIAS'), `the alias's Stripe subscription is cancelled at Stripe: ${JSON.stringify(calls)}`);
            assert.ok((await subs.find(t.db, 'sub_alias_stripe')).cancel_at_period_end);
            assert.deepStrictEqual(out.memberships.renewed, [], JSON.stringify(out.memberships));
            assert.strictEqual((await t.balances(alias.id)).credit, credit, "nothing charged from the alias's Vibes");
            assert.strictEqual(await subCharges(alias), txns, 'no renewal receipt');
        } finally { t.clock.offset -= 31 * 86400000; }
        await t.assertReconciled('after an alias of an erased account');
    });

    await check('an account merged into one erased before Billing recorded aliases: found once with Network, then never charged', async () => {
        const { renewalBeat } = require('../server/renewal-beat');
        const subs = require('../server/ops/subscriptions');
        const main = t.user(93);
        const alias = t.user(94);
        const other = t.user(95);
        await fund(t, alias, 3000);
        assert.strictEqual((await t.call('POST', '/api/v1/memberships', { cap: ['billing.subscription.manage'], body: { subject: alias, plan: 'plus' } })).status, 201);
        assert.strictEqual((await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: alias, streamer: other, source: 'credit' } })).status, 201);
        const at = new Date(t.ctx.now()).toISOString();
        await t.db.prepare(`INSERT INTO restream_place_plans (id, subject, places, status, auto_renew, period_start, period_end, price_cents, created_at, updated_at)
            VALUES ('rsp_old_alias', ?, 10, 'active', true, ?, ?, 500, ?, ?)`).run(alias.id, at, new Date(t.ctx.now() + 31 * 86400000 - 3600000).toISOString(), at, at);
        await stripeRow('sub_old_alias_stripe', alias, t.user(111), 'sub_STRIPE_OLD_ALIAS', new Date(t.ctx.now() + 20 * 86400000).toISOString());
        await eraseWith(main, [alias.id], 2);
        // What the release before left: the receipt names the account only, the alias's rows still renew, and the
        // one-time check has not run.
        await t.db.exec('DELETE FROM erased_subjects WHERE subject = $1', [alias.id]);
        await t.db.exec('DELETE FROM erased_alias_backfill');
        await t.db.exec("UPDATE memberships SET status = 'active', auto_renew = true, cancelled_at = NULL WHERE subject = $1", [alias.id]);
        await t.db.exec('UPDATE subscriptions SET auto_renew = 1, cancel_at_period_end = 0 WHERE subscriber = $1', [alias.id]);
        await t.db.exec("UPDATE restream_place_plans SET status = 'active', auto_renew = true, cancelled_at = NULL WHERE subject = $1", [alias.id]);
        // Network, as it answers (OpenVibe.Network server/identity/subjects.js resolveBatch): a subject id resolves to
        // itself, never to the account it was merged into. An account erased with its main one is a tombstone: deleted,
        // and its username the erasure's deleted-<last 12 of its subject>. One merged into a live account is deleted too,
        // but keeps its name: it was not erased, and is left alone.
        t.network.publicProfiles.set(alias.id, tombstone(alias));
        const folded = t.user(112);
        await fund(t, folded, 3000);
        assert.strictEqual((await t.call('POST', '/api/v1/memberships', { cap: ['billing.subscription.manage'], body: { subject: folded, plan: 'plus' } })).status, 201);
        t.network.publicProfiles.set(folded.id, { subject: { type: 'user', id: folded.id }, username: 'folded', display_name: 'Deleted account', avatar_url: null, banned: false, deleted: true, legacy_ids: [] });
        const calls = [];
        const ok = { stripe: { enabled: true, async cancelAtPeriodEnd(ref) { calls.push(ref); } } };
        const credit = (await t.balances(alias.id)).credit;
        const txns = await subCharges(alias);
        t.config.restreamPlaces.enabled = true;
        t.clock.offset += 31 * 86400000;
        try {
            t.network.state.down = true;
            let out;
            try { out = await renewalBeat(t.ctx, ok, quiet); } finally { t.network.state.down = false; }
            assert.strictEqual(out.waiting, 'erased_aliases', `Network down: the renewals wait (${JSON.stringify(out)})`);
            assert.strictEqual((await t.balances(alias.id)).credit, credit, 'nothing charged while the aliases are unknown');
            out = await renewalBeat(t.ctx, ok, quiet);
            assert.ok(out.aliases.ran && out.aliases.found === 1, JSON.stringify(out.aliases));
            assert.strictEqual(await t.db.value('SELECT source FROM erased_subjects WHERE subject = $1', [alias.id]), 'network', 'the alias is recorded as erased');
            assert.strictEqual(await t.db.value('SELECT COUNT(*)::int FROM erased_subjects WHERE subject = $1', [folded.id]), 0, 'an account merged into a live one is not erased');
            const aliasMembership = await t.db.value('SELECT id FROM memberships WHERE subject = $1', [alias.id]);
            assert.ok(!out.memberships.renewed.includes(aliasMembership), JSON.stringify(out.memberships));
            assert.deepStrictEqual(out.restreamPlaces.renewed, [], JSON.stringify(out.restreamPlaces));
            assert.strictEqual((await t.balances(alias.id)).credit, credit, 'nothing charged');
            assert.strictEqual(await subCharges(alias), txns, 'no renewal receipt');
            assert.strictEqual((await t.db.prepare('SELECT status FROM memberships WHERE subject = ?').get(alias.id)).status, 'expired');
            assert.notStrictEqual((await t.db.prepare("SELECT status FROM subscriptions WHERE subscriber = ? AND provider <> 'stripe'").get(alias.id)).status, 'active');
            assert.strictEqual((await t.db.prepare('SELECT status FROM restream_place_plans WHERE subject = ?').get(alias.id)).status, 'expired');
            assert.ok(calls.includes('sub_STRIPE_OLD_ALIAS'), `cancelled at Stripe: ${JSON.stringify(calls)}`);
            const asked = t.network.resolveCalls.length;
            assert.strictEqual((await renewalBeat(t.ctx, ok, quiet)).aliases.ran, false, 'checked once');
            assert.strictEqual(t.network.resolveCalls.length, asked);
        } finally { t.clock.offset -= 31 * 86400000; t.config.restreamPlaces.enabled = false; t.network.publicProfiles.delete(alias.id); t.network.publicProfiles.delete(folded.id); }
        await t.assertReconciled('after an alias of an account erased before this release');
    });

    // The renewals the beat holds back until the aliases are checked can also be run by hand: POST /api/v1/admin/sweep.
    await check('the manual sweep waits for the alias check too: refused while Network is down, then the alias is never charged', async () => {
        const main = t.user(113);
        const alias = t.user(114);
        const other = t.user(115);
        await fund(t, alias, 3000);
        assert.strictEqual((await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: alias, streamer: other, source: 'credit' } })).status, 201);
        await eraseWith(main, [alias.id], 4);
        // As the release before left it: no alias recorded, the alias's subscription still renews, the check not run.
        await t.db.exec('DELETE FROM erased_subjects WHERE subject = $1', [alias.id]);
        await t.db.exec('DELETE FROM erased_alias_backfill');
        await t.db.exec('UPDATE subscriptions SET auto_renew = 1, cancel_at_period_end = 0 WHERE subscriber = $1', [alias.id]);
        t.network.publicProfiles.set(alias.id, tombstone(alias));
        const credit = (await t.balances(alias.id)).credit;
        const txns = await subCharges(alias);
        const sweep = () => t.call('POST', '/api/v1/admin/sweep', { cap: ['billing.ledger.admin'], body: {} });
        t.clock.offset += 31 * 86400000;
        try {
            t.network.state.down = true;
            let r;
            try { r = await sweep(); } finally { t.network.state.down = false; }
            assert.strictEqual(r.status, 503, `Network down: the manual sweep waits (${r.text})`);
            assert.strictEqual(r.json.code, 'billing.erased_aliases_unchecked');
            assert.strictEqual((await t.balances(alias.id)).credit, credit, 'nothing charged while the aliases are unknown');
            r = await sweep();
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual((await t.balances(alias.id)).credit, credit, 'nothing charged');
            assert.strictEqual(await subCharges(alias), txns, 'no renewal receipt');
            assert.strictEqual(await t.db.value("SELECT status FROM subscriptions WHERE subscriber = $1", [alias.id]), 'canceled');
        } finally { t.clock.offset -= 31 * 86400000; t.network.publicProfiles.delete(alias.id); }
        await t.assertReconciled('after a manual sweep with an alias of an account erased before this release');
    });

    await check('an erased account, or one merged into it, joins nothing and nobody joins it: refused, nothing charged', async () => {
        const main = t.user(96);
        const alias = t.user(97);
        const creator2 = t.user(98);
        const fan3 = t.user(99);
        for (const who of [main, alias, fan3]) await fund(t, who, 3000);
        await eraseWith(main, [alias.id], 3);
        const refused = (r, what) => {
            assert.strictEqual(r.status, 410, `${what}: ${r.text}`);
            assert.strictEqual(r.json.code, 'billing.account_erased', what);
        };
        t.config.restreamPlaces.enabled = true;
        try {
            for (const who of [main, alias]) {
                const credit = (await t.balances(who.id)).credit;
                refused(await t.call('POST', '/api/v1/memberships', { cap: ['billing.subscription.manage'], body: { subject: who, plan: 'plus' } }), 'membership');
                const offer = (await t.call('GET', `/api/v1/restream-places/${who.id}`, { cap: ['billing.entitlement.check'] })).json.offer;
                assert.ok(offer, 'restream places are offered');
                refused(await t.call('POST', '/api/v1/restream-places', { cap: ['billing.subscription.manage'], body: { subject: who, offer } }), 'restream places');
                refused(await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: who, streamer: creator2, source: 'credit' } }), 'a Vibes subscription');
                refused(await t.call('POST', '/api/v1/intents', { cap: ['billing.intent.create'], body: { provider: 'powerchat', kind: 'subscription', subject: who, streamer: creator2, route: 'site', auto_renew: true } }), 'a checkout');
                assert.strictEqual((await t.balances(who.id)).credit, credit, 'nothing charged');
            }
            const credit = (await t.balances(fan3.id)).credit;
            refused(await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: fan3, streamer: alias, source: 'credit' } }), 'a Vibes subscription to an erased creator');
            refused(await t.call('POST', '/api/v1/intents', { cap: ['billing.intent.create'], body: { provider: 'powerchat', kind: 'subscription', subject: fan3, streamer: main, route: 'site' } }), 'a checkout to an erased creator');
            assert.strictEqual((await t.balances(fan3.id)).credit, credit, "the member's Vibes stay theirs");
        } finally { t.config.restreamPlaces.enabled = false; }
        await t.assertReconciled('after joins of erased accounts are refused');
    });

    // Review of 25dd0eb0, point 4: Stripe refused the cancellation, then a late PowerChat receipt for the same member and
    // creator settled. The row must stay Stripe's, so the retry still cancels the card at Stripe.
    await check("a late PowerChat receipt for an erased pair leaves the Stripe subscription Stripe's: the retry cancels it at Stripe", async () => {
        const subs = require('../server/ops/subscriptions');
        const member = t.user(120);
        const creator2 = t.user(121);
        await stripeRow('sub_erase_pc_late', member, creator2, 'sub_STRIPE_PC_LATE', new Date(t.ctx.now() + 20 * 86400000).toISOString());
        const i = await t.call('POST', '/api/v1/intents', { cap: ['billing.intent.create'], body: { provider: 'powerchat', kind: 'subscription', subject: member, streamer: creator2, route: 'site', auto_renew: true } });
        assert.strictEqual(i.status, 201, i.text);
        await erase(member, 6);
        const calls = [];
        let refuse = true;
        const stripe = { enabled: true, async cancelAtPeriodEnd(ref) { calls.push(ref); if (refuse) throw new Error('Stripe 503'); } };
        assert.strictEqual((await subs.stopErasedAtStripe(t.ctx, { stripe })).failed, 1, 'Stripe refuses the first time');
        const eventId = `don-pc-late-${ulid()}`;
        const delivered = await t.powerchat({ type: 'donation.completed', streamer: { id: 'pc1', username: 'openvibe' }, data: { eventId, amountUsdCents: i.json.intent.amount_cents, appExternalRef: i.json.intent.checkout_ref } });
        assert.ok(delivered.status < 300, JSON.stringify(delivered.json));
        await require('../server/providers').processPending(t.ctx, t.app.locals.adapters);
        assert.strictEqual(Number(await t.db.value('SELECT COUNT(*)::int FROM transactions WHERE receipt_ref = $1 AND provider = $2', [`powerchat:${eventId}`, 'powerchat'])), 1, 'the PowerChat payment is booked as PowerChat');
        const row = await subs.find(t.db, 'sub_erase_pc_late');
        assert.ok(row.provider === 'stripe' && row.provider_ref === 'sub_STRIPE_PC_LATE' && !row.auto_renew && !row.cancel_at_period_end, `still Stripe's to cancel: ${JSON.stringify(row)}`);
        refuse = false;
        calls.length = 0;
        const retry = await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.ok(calls.includes('sub_STRIPE_PC_LATE') && retry.canceled >= 1, `the retry cancels the card at Stripe: ${JSON.stringify({ calls, retry })}`);
        assert.ok((await subs.find(t.db, 'sub_erase_pc_late')).cancel_at_period_end);
        await t.assertReconciled('after a late PowerChat receipt for an erased Stripe pair');
    });

    // Review of 25dd0eb0, point 5: an account erased before migration 0029, whose alias had nothing renewing when the
    // one-time check ran (a dormant alias), or whose paused Stripe subscription is resumed at boot before that check.
    const eraseBefore0029 = async (main, alias, n) => {
        await eraseWith(main, [alias.id], n);
        // As the release before left it: the receipt names the account only (migration 0029: source 'receipt'), no alias.
        await t.db.exec('DELETE FROM erased_subjects WHERE subject = $1', [alias.id]);
        await t.db.exec('DELETE FROM erased_alias_checked WHERE subject = $1', [alias.id]);
        await t.db.exec("UPDATE erased_subjects SET source = 'receipt' WHERE subject = $1", [main.id]);
        t.network.publicProfiles.set(alias.id, tombstone(alias));
    };
    const undoBefore0029 = async (main, alias) => {
        await t.db.exec("UPDATE erased_subjects SET source = 'erasure' WHERE subject = $1", [main.id]);
        t.network.publicProfiles.delete(alias.id);
    };

    await check('a dormant alias of an account erased before migration 0029 is asked about before any charge: nobody pays it, it pays nothing', async () => {
        const main = t.user(122);
        const alias = t.user(123);
        const fan4 = t.user(124);
        const live = t.user(125);
        for (const who of [alias, fan4]) await fund(t, who, 3000);
        await eraseBefore0029(main, alias, 6);
        try {
            // The one-time check ran with nothing of the alias renewing: it never saw it.
            await require('../server/ops/erased').backfillAliases(t.ctx);
            assert.strictEqual(await t.db.value('SELECT COUNT(*)::int FROM erased_subjects WHERE subject = $1', [alias.id]), 0, 'the one-time check missed the dormant alias');
            const credit = (await t.balances(fan4.id)).credit;
            const aliasCredit = (await t.balances(alias.id)).credit;
            t.network.state.down = true;
            let r;
            try { r = await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: fan4, streamer: alias, source: 'credit' } }); }
            finally { t.network.state.down = false; }
            assert.strictEqual(r.status, 503, `Network down: nothing charged, never read as "not erased" (${r.text})`);
            assert.strictEqual(r.json.code, 'billing.erased_aliases_unchecked');
            r = await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: fan4, streamer: alias, source: 'credit' } });
            assert.strictEqual(r.status, 410, `a Vibes subscription to the erased alias: ${r.text}`);
            assert.strictEqual(r.json.code, 'billing.account_erased');
            assert.strictEqual(await t.db.value('SELECT source FROM erased_subjects WHERE subject = $1', [alias.id]), 'network', 'recorded as erased');
            r = await t.call('POST', '/api/v1/memberships', { cap: ['billing.subscription.manage'], body: { subject: alias, plan: 'plus' } });
            assert.strictEqual(r.status, 410, `the alias joins nothing: ${r.text}`);
            assert.strictEqual((await t.balances(fan4.id)).credit, credit, "the fan's Vibes stay theirs");
            assert.strictEqual((await t.balances(alias.id)).credit, aliasCredit, "the alias's Vibes are not charged");
            // A live creator nobody checked yet: asked once, then the subscription goes through; the answer is kept.
            const asked = t.network.resolveCalls.length;
            r = await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: fan4, streamer: live, source: 'credit' } });
            assert.strictEqual(r.status, 201, r.text);
            assert.ok(t.network.resolveCalls.length > asked, 'Network was asked');
            const after = t.network.resolveCalls.length;
            r = await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: fan4, streamer: live, source: 'credit' } });
            assert.strictEqual(r.status, 201, r.text);
            assert.strictEqual(t.network.resolveCalls.length, after, 'asked once');
        } finally { await undoBefore0029(main, alias); }
        await t.assertReconciled('after charges naming a dormant alias');
    });

    await check("payments open again before the one-time check: an alias's paused Stripe subscription is cancelled at Stripe, never resumed", async () => {
        const drain = require('../server/ops/payments-drain');
        const main = t.user(126);
        const alias = t.user(127);
        const creator2 = t.user(128);
        await stripeRow('sub_alias_paused', alias, creator2, 'sub_STRIPE_ALIAS_PAUSED', new Date(t.ctx.now() + 20 * 86400000).toISOString());
        const did = { paused: [], resumed: [], canceled: [] };
        const stripe = { enabled: true, async pauseRenewals(ref) { did.paused.push(ref); }, async resumeRenewals(ref) { did.resumed.push(ref); }, async cancelAtPeriodEnd(ref) { did.canceled.push(ref); } };
        t.ctx.config.payments.open = false;
        try {
            await drain.reconcile(t.ctx, { stripe });
            assert.ok(did.paused.includes('sub_STRIPE_ALIAS_PAUSED'), JSON.stringify(did));
            await eraseBefore0029(main, alias, 7);
            // Boot: the beat's one-time check has not run yet.
            await t.db.exec('DELETE FROM erased_alias_backfill');
        } finally { t.ctx.config.payments.open = true; }
        try {
            t.network.state.down = true;
            try { await drain.reconcile(t.ctx, { stripe }); } finally { t.network.state.down = false; }
            assert.ok(!did.resumed.includes('sub_STRIPE_ALIAS_PAUSED') && !did.canceled.includes('sub_STRIPE_ALIAS_PAUSED'), `Network down: the pause stays (${JSON.stringify(did)})`);
            assert.strictEqual(await t.db.value("SELECT resumed_at FROM payments_pause_actions WHERE target_type = 'subscription' AND target_id = 'sub_alias_paused'"), null);
            await drain.reconcile(t.ctx, { stripe });
            assert.ok(did.canceled.includes('sub_STRIPE_ALIAS_PAUSED') && !did.resumed.includes('sub_STRIPE_ALIAS_PAUSED'), JSON.stringify(did));
        } finally { await undoBefore0029(main, alias); }
    });

    // Review of 25dd0eb0, point 6: an order the person approved before their account was erased is never captured.
    await check('an approved PayPal order is not captured after the erasure, nor when the erasure lands while PayPal signs in', async () => {
        const intents = require('../server/ops/intents');
        const { createPaypal } = require('../server/providers/paypal');
        const { captureOrder } = require('../server/ops/payments-open');
        const sent = [];
        let during = null;
        const reply = (body) => ({ ok: true, status: 200, json: async () => body });
        const paypal = createPaypal({ clientId: 'id', clientSecret: 's', webhookId: 'w', apiBase: 'http://paypal.fake' }, { fetchImpl: async (url, opts) => {
            const at = `${(opts && opts.method) || 'GET'} ${String(url).replace('http://paypal.fake', '')}`;
            sent.push(at);
            if (/oauth2/.test(at)) { if (during) { const f = during; during = null; await f(); } return reply({ access_token: 'tok' }); }
            if (/^POST .*\/capture$/.test(at)) return reply({ status: 'COMPLETED', purchase_units: [{ payments: { captures: [{ id: 'CAP1', status: 'COMPLETED', amount: { currency_code: 'USD', value: '10.00' } }] } }] });
            return reply({ status: 'APPROVED', purchase_units: [{}] });
        } });
        const approved = async (who, n) => {
            const i = await intents.create(t.ctx, { provider: 'paypal', kind: 'purchase', subject: who, bits: 1000 + n });
            await intents.setProviderRef(t.ctx, i.id, `ORDER-ERASED-${n}`);
            return await intents.find(t.db, i.id);
        };
        const erasedError = (e) => e.code === 'billing.account_erased' && /Nothing was charged/.test(e.detail);
        const captured = () => sent.filter((l) => /\/capture$/.test(l));
        // Control: a live buyer's approved order is captured.
        const buyer = t.user(129);
        assert.ok(await captureOrder(t.ctx, paypal, await approved(buyer, 1)));
        assert.strictEqual(captured().length, 1, JSON.stringify(sent));
        // Erased after approving: never captured.
        const gone = t.user(130);
        const order = await approved(gone, 2);
        await erase(gone, 8);
        sent.length = 0;
        await assert.rejects(captureOrder(t.ctx, paypal, order), erasedError);
        assert.deepStrictEqual(captured(), [], JSON.stringify(sent));
        // Erased while PayPal signs Billing in, the last thing awaited before the capture: never captured.
        const racing = t.user(131);
        const order2 = await approved(racing, 3);
        during = async () => { await erase(racing, 9); };
        sent.length = 0;
        await assert.rejects(captureOrder(t.ctx, paypal, order2), erasedError);
        assert.deepStrictEqual(captured(), [], JSON.stringify(sent));
        assert.strictEqual(during, null, 'the erasure landed during the sign-in');
    });

    // Review of f348ffc9, point 3: a PowerChat payment that settles BEFORE the erasure, while Stripe still bills the pair.
    await check("a PowerChat payment before the erasure leaves the Stripe subscription Stripe's: the erasure cancels it at Stripe", async () => {
        const subs = require('../server/ops/subscriptions');
        const member = t.user(140);
        const creator2 = t.user(141);
        await stripeRow('sub_pc_before', member, creator2, 'sub_STRIPE_PC_BEFORE', new Date(t.ctx.now() + 20 * 86400000).toISOString());
        const i = await t.call('POST', '/api/v1/intents', { cap: ['billing.intent.create'], body: { provider: 'powerchat', kind: 'subscription', subject: member, streamer: creator2, route: 'site', auto_renew: true } });
        assert.strictEqual(i.status, 201, i.text);
        const eventId = `don-pc-before-${ulid()}`;
        const delivered = await t.powerchat({ type: 'donation.completed', streamer: { id: 'pc1', username: 'openvibe' }, data: { eventId, amountUsdCents: i.json.intent.amount_cents, appExternalRef: i.json.intent.checkout_ref } });
        assert.ok(delivered.status < 300, JSON.stringify(delivered.json));
        await require('../server/providers').processPending(t.ctx, t.app.locals.adapters);
        assert.strictEqual(Number(await t.db.value('SELECT COUNT(*)::int FROM transactions WHERE receipt_ref = $1 AND provider = $2', [`powerchat:${eventId}`, 'powerchat'])), 1, 'the PowerChat payment is booked as PowerChat');
        const row = await subs.find(t.db, 'sub_pc_before');
        assert.ok(row.provider === 'stripe' && row.provider_ref === 'sub_STRIPE_PC_BEFORE' && row.auto_renew && !row.cancel_at_period_end, `Stripe still bills it, so it stays Stripe's: ${JSON.stringify(row)}`);
        await erase(member, 'A');
        const calls = [];
        const out = await subs.stopErasedAtStripe(t.ctx, { stripe: { enabled: true, async cancelAtPeriodEnd(ref) { calls.push(ref); } } });
        assert.ok(calls.includes('sub_STRIPE_PC_BEFORE') && out.canceled >= 1, `the card is cancelled at Stripe: ${JSON.stringify({ calls, out })}`);
        assert.ok((await subs.find(t.db, 'sub_pc_before')).cancel_at_period_end);
        await t.assertReconciled('after a PowerChat payment before the erasure of a Stripe pair');
    });

    // The same, left by the release before this one: the row already says PowerChat, with the Stripe id kept.
    await check('a Stripe subscription an earlier release handed to PowerChat is still cancelled at Stripe once, after the erasure', async () => {
        const subs = require('../server/ops/subscriptions');
        const member = t.user(142);
        const creator2 = t.user(143);
        const paid = await subs.pay(t.ctx, { subscriber: member.id, streamer: creator2.id, source: 'receipt', autoRenew: true,
            receipt: { provider: 'stripe', receiptRef: `stripe:in_${ulid()}`, paidCents: 499, feeCents: 0, providerRef: 'sub_STRIPE_HANDED_OVER' },
            idempotencyKey: `stripe-handed-${ulid()}`, actor: { principal: 'svc:test' } });
        await t.db.exec("UPDATE subscriptions SET provider = 'powerchat', route = 'site' WHERE id = $1", [paid.subscription.id]);
        await erase(member, 'B');
        const calls = [];
        const stripe = { enabled: true, async cancelAtPeriodEnd(ref) { calls.push(ref); } };
        await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.deepStrictEqual(calls.filter((r) => r === 'sub_STRIPE_HANDED_OVER'), ['sub_STRIPE_HANDED_OVER'], `cancelled at Stripe: ${JSON.stringify(calls)}`);
        const row = await subs.find(t.db, paid.subscription.id);
        assert.ok(row.provider === 'stripe' && row.cancel_at_period_end, JSON.stringify(row));
        calls.length = 0;
        await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.ok(!calls.includes('sub_STRIPE_HANDED_OVER'), 'once');
        await t.assertReconciled('after a Stripe subscription handed to PowerChat');
    });

    // The same for a row the Live import brought in (server/importer/live.js): its Stripe payments are Live's history
    // ('import' transactions), so before its first Billing invoice the pair has no Stripe transaction here at all.
    await check('an imported Stripe subscription an earlier release handed to PowerChat is still cancelled at Stripe once, after the erasure', async () => {
        const subs = require('../server/ops/subscriptions');
        const member = t.user(178);
        const creator2 = t.user(179);
        await stripeRow('sub_imported_handed', member, creator2, 'sub_STRIPE_IMPORTED_HANDED', new Date(t.ctx.now() + 20 * 86400000).toISOString());
        await t.db.exec("UPDATE subscriptions SET legacy_live_id = 990178, provider = 'powerchat', route = 'site' WHERE id = 'sub_imported_handed'");
        // Control: a row Billing made itself, with a sub_ id but no Stripe invoice for the pair, is not sent to Stripe.
        const other = t.user(180);
        await stripeRow('sub_not_stripe', other, creator2, 'sub_NOT_A_STRIPE_PAIR', new Date(t.ctx.now() + 20 * 86400000).toISOString());
        await t.db.exec("UPDATE subscriptions SET provider = 'powerchat', route = 'site' WHERE id = 'sub_not_stripe'");
        assert.strictEqual(Number(await t.db.value("SELECT COUNT(*)::int FROM transactions WHERE provider = 'stripe' AND from_subject = $1", [member.id])), 0, 'no Stripe transaction here');
        await erase(member, 'G');
        await erase(other, 'H');
        const calls = [];
        const stripe = { enabled: true, async cancelAtPeriodEnd(ref) { calls.push(ref); } };
        await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.deepStrictEqual(calls.filter((r) => r === 'sub_STRIPE_IMPORTED_HANDED'), ['sub_STRIPE_IMPORTED_HANDED'], `cancelled at Stripe: ${JSON.stringify(calls)}`);
        assert.ok(!calls.includes('sub_NOT_A_STRIPE_PAIR'), JSON.stringify(calls));
        const row = await subs.find(t.db, 'sub_imported_handed');
        assert.ok(row.provider === 'stripe' && row.cancel_at_period_end && !row.auto_renew, JSON.stringify(row));
        calls.length = 0;
        await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.ok(!calls.includes('sub_STRIPE_IMPORTED_HANDED'), 'once');
        await t.assertReconciled('after an imported Stripe subscription handed to PowerChat');
    });

    // Live's history holds Stripe subscriptions Stripe ended long ago; one handed to PowerChat keeps its Stripe id, and
    // Stripe refuses to cancel it. A refusal asks Stripe, read only, whether it still bills it: one Stripe shows ended is
    // done, so it is neither refused every beat forever nor keeps a row Stripe still bills out of the beat's batch.
    await check('an imported handed-over Stripe subscription Stripe already ended is asked about, settled once, and does not hold back one Stripe still bills', async () => {
        const subs = require('../server/ops/subscriptions');
        const ended = t.user(181);
        const creator2 = t.user(182);
        const billed = t.user(183);
        const end = new Date(t.ctx.now() + 20 * 86400000).toISOString();
        await stripeRow('sub_00_import_ended', ended, creator2, 'sub_STRIPE_IMPORT_ENDED', end);
        await t.db.exec("UPDATE subscriptions SET legacy_live_id = 990181, provider = 'powerchat', route = 'site' WHERE id = 'sub_00_import_ended'");
        await stripeRow('sub_zz_import_billed', billed, creator2, 'sub_STRIPE_IMPORT_BILLED', end);
        await t.db.exec("UPDATE subscriptions SET legacy_live_id = 990183, provider = 'powerchat', route = 'site' WHERE id = 'sub_zz_import_billed'");
        await erase(ended, 'K');
        await erase(billed, 'M');
        const mine = (r) => r.includes('sub_STRIPE_IMPORT_');
        const calls = [];
        let bills = 'error';
        const stripe = {
            enabled: true,
            async cancelAtPeriodEnd(ref) { calls.push(ref); if (ref === 'sub_STRIPE_IMPORT_ENDED') throw new Error('Stripe 400: this subscription is canceled'); },
            async stillBills(ref) { calls.push(`asked:${ref}`); if (bills === 'error') throw new Error('Stripe 503'); return bills; },
        };
        // One row a beat, as when more than a batch of such rows wait.
        const beat = async () => { calls.length = 0; return await subs.stopErasedAtStripe(t.ctx, { stripe }, { limit: 1 }); };
        let out = await beat();
        assert.deepStrictEqual(calls.filter(mine), ['sub_STRIPE_IMPORT_ENDED', 'asked:sub_STRIPE_IMPORT_ENDED'], JSON.stringify(calls));
        assert.ok(out.failed >= 1, `Stripe cannot be asked: never read as ended (${JSON.stringify(out)})`);
        assert.strictEqual((await subs.find(t.db, 'sub_00_import_ended')).provider, 'powerchat', 'nothing changed');
        bills = false;
        await beat();
        assert.deepStrictEqual(calls.filter(mine), ['sub_STRIPE_IMPORT_ENDED', 'asked:sub_STRIPE_IMPORT_ENDED'], JSON.stringify(calls));
        const settled = await subs.find(t.db, 'sub_00_import_ended');
        assert.ok(settled.provider === 'stripe' && settled.cancel_at_period_end && !settled.auto_renew, JSON.stringify(settled));
        await beat();
        assert.deepStrictEqual(calls.filter(mine), ['sub_STRIPE_IMPORT_BILLED'], `the one Stripe still bills is reached: ${JSON.stringify(calls)}`);
        await beat();
        assert.deepStrictEqual(calls.filter(mine), [], 'each once');
        await t.assertReconciled('after an imported Stripe subscription Stripe already ended');
    });

    // A second Stripe checkout for the same pair (the same tier is allowed while one runs): its invoice names the newer
    // Stripe subscription on the row, so the row no longer names the first one, which Stripe still bills.
    const stripeSubscription = async (member, creator2, ref) => {
        const intents = require('../server/ops/intents');
        const subs = require('../server/ops/subscriptions');
        const intent = await intents.create(t.ctx, { provider: 'stripe', kind: 'subscription', subject: member.id, streamer: creator2.id, auto_renew: true });
        await intents.mergeMetadata(t.ctx, intent.id, { stripe_subscription: ref });   // checkout.session.completed
        return await subs.pay(t.ctx, { subscriber: member.id, streamer: creator2.id, source: 'receipt', intentId: intent.id, autoRenew: true,
            receipt: { provider: 'stripe', receiptRef: `stripe:in_${ulid()}`, paidCents: 499, feeCents: 0, providerRef: ref },
            idempotencyKey: `stripe-second-${ulid()}`, actor: { principal: 'svc:test' } });
    };
    await check('two Stripe subscriptions for one pair: the erasure cancels the one the row no longer names at Stripe too, once', async () => {
        const subs = require('../server/ops/subscriptions');
        const member = t.user(170);
        const creator2 = t.user(171);
        const fan2 = t.user(172);
        const creator3 = t.user(173);
        await stripeSubscription(member, creator2, 'sub_STRIPE_FIRST');
        const second = await stripeSubscription(member, creator2, 'sub_STRIPE_SECOND');
        assert.strictEqual(second.subscription.provider_ref, 'sub_STRIPE_SECOND', 'the row names the newer one only');
        // Nobody erased: both left alone.
        await stripeSubscription(fan2, creator3, 'sub_STRIPE_KEPT_1');
        await stripeSubscription(fan2, creator3, 'sub_STRIPE_KEPT_2');
        await erase(member, 'D');
        const calls = [];
        const asked = [];
        let refuse = true;
        let bills = true;
        const stripe = {
            enabled: true,
            async cancelAtPeriodEnd(ref) { calls.push(ref); if (refuse && ref === 'sub_STRIPE_FIRST') throw new Error('Stripe 503'); },
            async stillBills(ref) { asked.push(ref); if (bills === 'error') throw new Error('Stripe 503'); return bills; },
        };
        const first = await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.deepStrictEqual(calls.sort(), ['sub_STRIPE_FIRST', 'sub_STRIPE_SECOND'], JSON.stringify(first));
        assert.deepStrictEqual(asked, ['sub_STRIPE_FIRST'], 'a refusal asks whether Stripe still bills it');
        assert.ok(first.failed >= 1, `Stripe still bills it: tried again (${JSON.stringify(first)})`);
        // Stripe cannot be asked either: never read as "no longer billed".
        calls.length = 0; asked.length = 0; bills = 'error';
        await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.deepStrictEqual(calls, ['sub_STRIPE_FIRST'], 'the row the erasure already cancelled is not cancelled again');
        refuse = false; calls.length = 0; bills = true;
        await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.deepStrictEqual(calls, ['sub_STRIPE_FIRST'], 'cancelled at Stripe once Stripe takes it');
        calls.length = 0;
        await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.deepStrictEqual(calls, [], 'once');
        assert.ok(!calls.concat(asked).some((r) => r.startsWith('sub_STRIPE_KEPT')), 'nobody erased: untouched');
        await t.assertReconciled('after two Stripe subscriptions of one erased pair');
    });

    await check('a Stripe subscription the row no longer names that Stripe already ended is asked about once, not cancelled forever', async () => {
        const subs = require('../server/ops/subscriptions');
        const creator2 = t.user(174);
        const member = t.user(175);
        await stripeSubscription(member, creator2, 'sub_STRIPE_ENDED');
        await stripeSubscription(member, creator2, 'sub_STRIPE_NEWER');
        await erase(creator2, 'E');
        const calls = [];
        const stripe = {
            enabled: true,
            async cancelAtPeriodEnd(ref) { calls.push(ref); if (ref === 'sub_STRIPE_ENDED') throw new Error('Stripe 400: subscription is canceled'); },
            async stillBills(ref) { calls.push(`asked:${ref}`); return false; },
        };
        await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.deepStrictEqual(calls.sort(), ['asked:sub_STRIPE_ENDED', 'sub_STRIPE_ENDED', 'sub_STRIPE_NEWER'], 'the erased creator\'s too');
        calls.length = 0;
        await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.deepStrictEqual(calls, [], 'Stripe no longer bills it: done');
    });

    await check('a Stripe subscription the row no longer names that Stripe does not know (a key of another mode) is tried again, never done', async () => {
        const subs = require('../server/ops/subscriptions');
        const { createStripe } = require('../server/providers/stripe');
        const member = t.user(176);
        const creator2 = t.user(177);
        await stripeSubscription(member, creator2, 'sub_STRIPE_OTHER_MODE');
        await stripeSubscription(member, creator2, 'sub_STRIPE_THIS_MODE');
        await erase(member, 'F');
        const seen = [];
        let otherMode = true;
        const fetchImpl = async (url, init) => {
            seen.push(`${init.method} ${url.replace('http://stripe.fake', '')}`);
            if (otherMode && url.endsWith('/sub_STRIPE_OTHER_MODE')) {
                return { ok: false, status: 404, json: async () => ({ error: { message: "No such subscription: 'sub_STRIPE_OTHER_MODE'; a similar object exists in live mode, but a test mode key was used to make this request." } }) };
            }
            return { ok: true, status: 200, json: async () => ({ id: url.split('/').pop(), status: 'active', cancel_at_period_end: init.method === 'POST' }) };
        };
        const stripe = createStripe({ secretKey: 'sk_test_fake', webhookSecret: 'whsec_fake', apiBase: 'http://stripe.fake', toleranceSec: 300 }, { fetchImpl });
        const stoppedAt = async () => (await t.db.prepare("SELECT json_extract(metadata, '$.stripe_stopped_at') AS s FROM payment_intents WHERE json_extract(metadata, '$.stripe_subscription') = ?")
            .get('sub_STRIPE_OTHER_MODE')).s;
        const first = await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.ok(seen.includes('GET /subscriptions/sub_STRIPE_OTHER_MODE'), JSON.stringify(seen));
        assert.strictEqual(first.failed, 1, `a 404 is no proof Stripe no longer bills it (${JSON.stringify(first)})`);
        assert.strictEqual(await stoppedAt(), null, 'not recorded as stopped');
        // The key of the mode that holds it: cancelled at Stripe on the next beat, then once.
        otherMode = false; seen.length = 0;
        assert.strictEqual((await subs.stopErasedAtStripe(t.ctx, { stripe })).canceled, 1);
        assert.deepStrictEqual(seen, ['POST /subscriptions/sub_STRIPE_OTHER_MODE']);
        assert.ok(await stoppedAt());
        seen.length = 0;
        await subs.stopErasedAtStripe(t.ctx, { stripe });
        assert.deepStrictEqual(seen, [], 'once');
    });

    // Review of f348ffc9, points 4 and 6: Network names at most 50 aliases with a deletion
    // (OpenVibe.Network server/identity/account-data.js); the 51st is found by asking it.
    const fifty = () => Array.from({ length: 50 }, () => `usr_${ulid()}`);
    await check('an account erased with more than 50 merged into it: the alias Network left out is asked about, never charged', async () => {
        const { renewalBeat } = require('../server/renewal-beat');
        const main = t.user(144);
        const alias51 = t.user(145);
        const fanA = t.user(146);
        const fanB = t.user(147);
        for (const who of [fanA, fanB]) await fund(t, who, 3000);
        assert.strictEqual((await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: fanA, streamer: alias51, source: 'credit' } })).status, 201);
        // An answer kept from before the erasure ("not erased" then) is dropped by it.
        await t.db.exec('INSERT INTO erased_alias_checked (subject) VALUES ($1) ON CONFLICT DO NOTHING', [alias51.id]);
        t.network.publicProfiles.set(alias51.id, tombstone(alias51));
        await t.db.exec('INSERT INTO erased_alias_backfill (id, checked, found) VALUES (1, 0, 0) ON CONFLICT (id) DO NOTHING');
        const before = Number(await t.db.value('SELECT COUNT(*)::int FROM erased_alias_backfill'));
        try {
            await eraseWith(main, fifty(), 'A');
            assert.strictEqual(await t.db.value('SELECT COUNT(*)::int FROM erased_subjects WHERE subject = $1', [alias51.id]), 0, 'the 51st is not named');
            assert.deepStrictEqual([before, Number(await t.db.value('SELECT COUNT(*)::int FROM erased_alias_backfill'))], [1, 0], 'the one-time check runs again');
            assert.strictEqual(await t.db.value('SELECT COUNT(*)::int FROM erased_alias_checked WHERE subject = $1', [alias51.id]), 0, 'the earlier answer is dropped');
            const credit = (await t.balances(fanB.id)).credit;
            t.network.state.down = true;
            let r;
            try { r = await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: fanB, streamer: alias51, source: 'credit' } }); }
            finally { t.network.state.down = false; }
            assert.deepStrictEqual([r.status, r.json.code], [503, 'billing.erased_aliases_unchecked'], r.text);
            r = await t.call('POST', '/api/v1/subscriptions', { cap: ['billing.subscription.manage'], body: { subscriber: fanB, streamer: alias51, source: 'credit' } });
            assert.deepStrictEqual([r.status, r.json.code], [410, 'billing.account_erased'], r.text);
            assert.strictEqual((await t.balances(fanB.id)).credit, credit, "the fan's Vibes stay theirs");
            const creditA = (await t.balances(fanA.id)).credit;
            const txnsA = await subCharges(fanA);
            t.clock.offset += 31 * 86400000;
            try {
                const out = await renewalBeat(t.ctx, {}, quiet);
                assert.ok(out.aliases.ran, JSON.stringify(out.aliases));
                assert.strictEqual((await t.balances(fanA.id)).credit, creditA, 'the fan of the 51st is not renewed into the erased account');
                assert.strictEqual(await subCharges(fanA), txnsA, 'no renewal receipt');
            } finally { t.clock.offset -= 31 * 86400000; }
        } finally { t.network.publicProfiles.delete(alias51.id); }
        await t.assertReconciled('after an erasure with more than 50 aliases');
    });

    await check('a "not erased" Network gave while such an erasure landed is neither used nor kept', async () => {
        const erasedOps = require('../server/ops/erased');
        const main = t.user(148);
        const someone = t.user(149);
        const network = t.ctx.network;
        const real = network.survivors;
        network.survivors = async (list) => { const out = await real(list); await eraseWith(main, fifty(), 'B'); return out; };
        try {
            await assert.rejects(erasedOps.assertChecked(t.ctx, [someone.id]), (e) => e.code === 'billing.erased_aliases_unchecked');
        } finally { network.survivors = real; }
        assert.strictEqual(await t.db.value('SELECT COUNT(*)::int FROM erased_alias_checked WHERE subject = $1', [someone.id]), 0, 'not kept');
        await erasedOps.assertChecked(t.ctx, [someone.id]);
        assert.strictEqual(await t.db.value('SELECT COUNT(*)::int FROM erased_alias_checked WHERE subject = $1', [someone.id]), 1, 'asked again, then kept');
        // The one-time check that a gap overtakes is not done either: the renewals keep waiting.
        await t.db.exec('DELETE FROM erased_alias_backfill');
        network.survivors = async (list) => { const out = await real(list); await eraseWith(t.user(150), fifty(), 'C'); return out; };
        try { await assert.rejects(erasedOps.backfillAliases(t.ctx), /deleted while Network was asked/); } finally { network.survivors = real; }
        assert.strictEqual(Number(await t.db.value('SELECT COUNT(*)::int FROM erased_alias_backfill')), 0);
        assert.ok((await erasedOps.backfillAliases(t.ctx)).ran);
    });

    await check('a wallet checkout refused while Network cannot say whether the account was erased keeps no claim: the same key works', async () => {
        const wallet = require('../server/ops/wallet-checkout');
        const buyer = t.user(151);
        let created = 0;
        const adapters = { stripe: { name: 'stripe', enabled: true, checkoutHosts: ['checkout.stripe.com'],
            async createCheckout() { created++; return { url: 'https://checkout.stripe.com/c/pay/cs_after_503', providerRef: `cs_after_503_${created}` }; } } };
        const input = { provider: 'stripe', vibes: 1000, idempotency_key: 'erased-503-key-0001' };
        const authority = t.ctx.config.authority;
        t.ctx.config.authority = 'billing';
        // An erasure from before migration 0029 exists, so the buyer is asked about first (ops/erased.js assertChecked).
        await t.db.exec('DELETE FROM erased_alias_gaps');
        const oldMain = t.user(153);
        const oldAlias = t.user(154);
        await eraseBefore0029(oldMain, oldAlias, 8);
        try {
            t.network.state.down = true;
            try { await assert.rejects(wallet.checkout(t.ctx, adapters, buyer.id, 'vibes', input), (e) => e.code === 'billing.erased_aliases_unchecked'); }
            finally { t.network.state.down = false; }
            assert.strictEqual(created, 0, 'no provider was contacted');
            const later = await wallet.checkout(t.ctx, adapters, buyer.id, 'vibes', input);
            assert.deepStrictEqual([later.checkout_url, created], ['https://checkout.stripe.com/c/pay/cs_after_503', 1], 'the same key opens it once Network answers');
            const again = await wallet.checkout(t.ctx, adapters, buyer.id, 'vibes', input);
            assert.deepStrictEqual([again.checkout_url, again.intent.id, created], [later.checkout_url, later.intent.id, 1], 'and replays it after');
            // Erased: 410, and the same key says so again (never "pending").
            const gone = t.user(152);
            await erase(gone, 'C');
            const key = { ...input, idempotency_key: 'erased-410-key-0001' };
            for (let k = 0; k < 2; k++) await assert.rejects(wallet.checkout(t.ctx, adapters, gone.id, 'vibes', key), (e) => e.code === 'billing.account_erased');
            assert.strictEqual(created, 1);
        } finally { t.ctx.config.authority = authority; await undoBefore0029(oldMain, oldAlias); }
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
