'use strict';
/**
 * More restream places (migrations/0028, ops/restream-places.js; the owner's decision of 2026-12-07 §9): a monthly
 * plan paid in Vibes into OpenVibe's revenue, each period a 'restream_places' entitlement (scope = the places) that
 * OpenVibe.Live reads. Off by default and unpriced until the owner adds the price-book row. A purchase charges only the
 * offer the person approved; each renewal is settled in one transaction on the plan as it is then.
 *
 *   node test/restream-places.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createDb } = require('openvibe-sdk/db');
const { boot, fund, check, done } = require('./helpers/app');
const priceBook = require('../server/ops/price-book');
const promotions = require('../server/ops/promotions');
const restreamPlaces = require('../server/ops/restream-places');

const DAY = 86_400_000;
const MIGRATIONS = path.join(__dirname, '..', 'migrations');

/**
 * A ctx whose database runs `hook` once, right after the sweep has read its list of due plans: what a cancel, a
 * purchase or another sweep does between that read and the settling of each plan. `fail(sql, args)` true makes that
 * statement throw, once.
 */
function interleaved(t, { hook = null, fail = null } = {}) {
    let hooked = false;
    let failed = false;
    const db = new Proxy(t.db, {
        get(target, prop) {
            if (prop === 'prepare') {
                return (sql) => {
                    const st = target.prepare(sql);
                    const due = /FROM restream_place_plans WHERE/.test(sql) && /period_end <= \?/.test(sql);
                    const boom = (a) => { if (fail && !failed && fail(sql, a)) { failed = true; throw new Error('connection reset (test)'); } };
                    return {
                        get: async (...a) => { boom(a); return await st.get(...a); },
                        run: async (...a) => { boom(a); return await st.run(...a); },
                        all: async (...a) => {
                            const rows = await st.all(...a);
                            if (due && hook && !hooked) { hooked = true; await hook(); }
                            return rows;
                        },
                    };
                };
            }
            const v = target[prop];
            return typeof v === 'function' ? v.bind(target) : v;
        },
    });
    return { ...t.ctx, db, now: t.ctx.now, config: t.ctx.config, rates: t.ctx.rates };
}

(async () => {
    console.log('restream places');
    const t = await boot({ env: { BILLING_AUTHORITY: 'billing', BILLING_PAYPAL_PROMO_FIRST: '0' } });
    const ana = t.user(9401, 'ana');
    const bo = t.user(9402, 'bo');
    const svc = { cap: ['billing.subscription.manage'], sub: 'svc:live' };
    const quote = async (who) => (await t.call('GET', `/api/v1/restream-places/${who.id}`, { cap: ['billing.entitlement.check'] })).json;
    // Live buys the offer the person approved: by default the one the quote shows now.
    const join = async (who, opts = {}) => {
        const offer = 'offer' in opts ? opts.offer : ((await quote(who)).offer || { places: 10, price_cents: 0, cost_bits: 0, per: 'month' });
        const { offer: _o, ...rest } = opts;
        return await t.call('POST', '/api/v1/restream-places', { body: { subject: who, offer }, ...svc, ...rest });
    };
    const ents = async (who) => (await t.call('GET', `/api/v1/entitlements/${who.id}`, { cap: ['billing.entitlement.check'] })).json.entitlements;
    const rawEnts = async (who) => await t.db.prepare("SELECT * FROM entitlements WHERE subject = ? AND kind = 'restream_places' ORDER BY starts_at").all(who.id);
    const planRow = async (who) => await t.db.prepare('SELECT * FROM restream_place_plans WHERE subject = ? ORDER BY created_at DESC LIMIT 1').get(who.id);
    const credit = async (who) => (await t.balances(who.id)).credit;
    let n = 9500;
    const fresh = async (vibes) => { const u = t.user(++n, `p${n}`); await fund(t, u.id, vibes); return u; };

    await check('::upgrade: every migration has its own number, and main\'s database upgrades to this one', async () => {
        const files = fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort();
        const numbers = files.map((f) => f.slice(0, 4));
        const twice = numbers.filter((x, i) => numbers.indexOf(x) !== i);
        assert.deepStrictEqual(twice, [], `a migration number is used twice: ${twice.join(', ')}`);
        const mine = files.find((f) => /_restream_places\.sql$/.test(f));
        // Main's database when restream places shipped: every migration numbered before it. A later migration (one added
        // after it, e.g. 0029) applies on top, so it has to upgrade from this one too.
        const at = files.indexOf(mine);
        assert.ok(mine && files.slice(0, at).every((f) => f.slice(0, 4) < mine.slice(0, 4)), 'the restream places migration comes after everything on main');
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'billing-rsp-upgrade-'));
        const db = createDb({ pglite: true, service: 'billing-rsp-upgrade' });
        try {
            for (const f of files.slice(0, at)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
            await db.migrate({ dir, log: { log() {}, warn() {} } });
            assert.strictEqual(await db.value("SELECT to_regclass('restream_place_plans') IS NULL"), true);
            fs.copyFileSync(path.join(MIGRATIONS, mine), path.join(dir, mine));
            await db.migrate({ dir, log: { log() {}, warn() {} } });
            assert.strictEqual(await db.value("SELECT to_regclass('restream_place_plans') IS NOT NULL"), true);
            for (const f of files.slice(at + 1)) fs.copyFileSync(path.join(MIGRATIONS, f), path.join(dir, f));
            await db.migrate({ dir, log: { log() {}, warn() {} } });
            assert.strictEqual(await db.value("SELECT to_regclass('restream_place_plans') IS NOT NULL"), true, 'every later migration applies on top');
        } finally { await db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
    });

    await check('off by default: not offered, no price published, nothing charged', async () => {
        assert.strictEqual(t.config.restreamPlaces.enabled, false);
        const prices = await (await fetch(`${t.base}/api/v1/prices`)).json();
        assert.ok(!prices.current.some((p) => p.item === 'restream.places'), 'no price row ships');
        await fund(t, ana.id, 2000);
        assert.deepStrictEqual(await quote(ana), { available: false, reason: 'not offered yet', places: 10, plan: null });
        const r = await join(ana, { offer: { places: 10, price_cents: 500, cost_bits: 500, per: 'month' } });
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(r.json.code, 'billing.plan_unavailable');
        assert.strictEqual(await credit(ana), 2000);
    });

    await check('on but unpriced, or priced in another unit than a month: still not sold', async () => {
        t.config.restreamPlaces.enabled = true;
        assert.strictEqual((await quote(ana)).reason, 'no price yet');
        const offer = { places: 10, price_cents: 500, cost_bits: 500, per: 'month' };
        assert.strictEqual((await join(ana, { offer })).status, 503);
        // ::offer-consent: an hourly row is no monthly price; nothing is charged for a month at an hour's price.
        await priceBook.add(t.db, { item: 'restream.places', kind: 'unit_price_nano', unit: 'hour', value: '5000000000', note: 'not a month' }, 'owner', t.ctx.now() - 2000);
        assert.strictEqual((await quote(ana)).reason, 'no price yet');
        const r = await join(ana, { offer });
        assert.strictEqual(r.status, 503, r.text);
        assert.strictEqual(r.json.code, 'billing.plan_unavailable');
        assert.strictEqual(await credit(ana), 2000);
    });

    await check('priced: the quote, one period from Vibes to OpenVibe, a restream_places entitlement, books balance', async () => {
        await priceBook.add(t.db, { item: 'restream.places', kind: 'unit_price_nano', unit: 'month', value: '5000000000', note: 'test price' }, 'owner', t.ctx.now() - 1000);
        const q = await quote(ana);
        assert.strictEqual(q.available, true);
        assert.strictEqual(q.price_cents, 500);
        assert.strictEqual(q.places, 10);
        assert.deepStrictEqual(q.offer, { places: 10, price_cents: 500, cost_bits: 500, per: 'month' });
        const r = await join(ana, { key: 'rp-ana-0001' });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json.plan.places, 10);
        assert.strictEqual(r.json.plan.active, true);
        assert.strictEqual(Date.parse(r.json.plan.period_end) - Date.parse(r.json.plan.period_start), 30 * DAY);
        assert.strictEqual(await credit(ana), 2000 - 500);
        const e = await ents(ana);
        assert.ok(e.some((x) => x.kind === 'restream_places' && x.scope === '10' && x.active), JSON.stringify(e));
        const again = await join(ana, { key: 'rp-ana-0001' });
        assert.strictEqual(again.json.plan.id, r.json.plan.id, 'the same key is a replay, never a second charge');
        assert.strictEqual(again.json.plan.period_end, r.json.plan.period_end);
        assert.strictEqual(await credit(ana), 2000 - 500);
        await t.assertReconciled('after restream places');
    });

    await check('::offer-consent: only the offer the person approved is charged; a changed price or places is refused', async () => {
        const cy = await fresh(3000);
        const shown = (await quote(cy)).offer;
        // No offer at all: nothing to consent to.
        let r = await join(cy, { offer: undefined });
        assert.strictEqual(r.status, 422, r.text);
        r = await join(cy, { offer: { ...shown, per: 'hour' } });
        assert.strictEqual(r.status, 422, r.text);
        // Other places, or another price, than the plan sells now.
        r = await join(cy, { offer: { ...shown, places: 5 } });
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.code, 'billing.offer_changed');
        r = await join(cy, { offer: { ...shown, price_cents: 1, cost_bits: 1 } });
        assert.strictEqual(r.status, 409, r.text);
        // The price changes between the quote and the yes (a promotion starts): the old offer is refused, the new one shown.
        await promotions.add(t.db, { item: 'restream.places', percent_off: 20, audience: 'list', audience_list: [cy.id], ends_at: new Date(t.ctx.now() + 5 * DAY).toISOString(), title: 'Cy test' }, 'owner', t.ctx.now());
        r = await join(cy, { offer: shown });
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.code, 'billing.offer_changed');
        assert.strictEqual(await credit(cy), 3000, 'nothing charged for an offer that changed');
        assert.strictEqual((await rawEnts(cy)).length, 0);
        const now = (await quote(cy)).offer;
        assert.deepStrictEqual(now, { places: 10, price_cents: 400, cost_bits: 400, per: 'month' });
        r = await join(cy, { offer: now });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(await credit(cy), 3000 - 400);
        // A running plan keeps its places: the quote shows what buying again brings, and that is what is sold.
        t.config.restreamPlaces.places = 4;
        const again = await quote(cy);
        assert.strictEqual(again.offer.places, 10, 'the running plan\'s places, not the new default');
        r = await join(cy, { offer: again.offer });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json.plan.places, again.offer.places);
        assert.strictEqual(await credit(cy), 3000 - 400 - again.offer.price_cents);
        t.config.restreamPlaces.places = 10;
        await t.assertReconciled('after the offers');
    });

    await check('not enough Vibes: refused, nothing charged', async () => {
        await fund(t, bo.id, 100);
        const r = await join(bo);
        assert.strictEqual(r.status, 409, r.text);
        assert.strictEqual(r.json.code, 'billing.insufficient_funds');
        assert.strictEqual(await credit(bo), 100);
        assert.ok(!(await ents(bo)).some((x) => x.kind === 'restream_places'));
    });

    await check('::receipt-replay: a retry of a committed purchase answers the first receipt, even after the answer was lost', async () => {
        const di = await fresh(2000);
        const key = 'rp-di-receipt-0001';
        const first = await join(di, { key });
        assert.strictEqual(first.status, 201, first.text);
        // The answer never reached Live (the idempotency store lost it), and the plan changed since.
        await t.db.prepare('DELETE FROM idempotency_keys WHERE key LIKE ?').run(`%:${key}`);
        assert.strictEqual((await t.call('POST', '/api/v1/restream-places/cancel', { body: { subject: di }, ...svc })).status, 200);
        const again = await join(di, { key, offer: { places: 10, price_cents: 500, cost_bits: 500, per: 'month' } });
        assert.strictEqual(again.status, 200, again.text);
        assert.deepStrictEqual(again.json.plan, first.json.plan, 'the plan as it was sold');
        assert.deepStrictEqual(again.json.transaction, first.json.transaction, 'the same transaction');
        assert.strictEqual(await credit(di), 2000 - 500, 'charged once');
        // The same key for another offer is not a replay of this one.
        await t.db.prepare('DELETE FROM idempotency_keys WHERE key LIKE ?').run(`%:${key}`);
        const other = await join(di, { key, offer: { places: 4, price_cents: 500, cost_bits: 500, per: 'month' } });
        assert.strictEqual(other.status, 409, other.text);
        assert.strictEqual(other.json.code, 'billing.idempotency_key_reused');
        assert.strictEqual(await credit(di), 2000 - 500);
    });

    await check('cancel keeps the places to the period\'s end; the sweep ends it, and renews an active one only while on', async () => {
        const ed = await fresh(1000);
        const fay = await fresh(1100);
        assert.strictEqual((await join(ed)).status, 201);
        assert.strictEqual((await join(fay)).status, 201);
        const c = await t.call('POST', '/api/v1/restream-places/cancel', { body: { subject: ed }, ...svc });
        assert.strictEqual(c.status, 200, c.text);
        assert.strictEqual(c.json.plan.status, 'cancelled');
        assert.strictEqual(c.json.plan.active, true);
        t.clock.offset += 30 * DAY + 3600_000;
        await restreamPlaces.sweep(t.ctx);
        assert.strictEqual((await planRow(ed)).status, 'expired', 'the cancelled one ended');
        assert.strictEqual(await credit(ed), 500);
        assert.strictEqual((await quote(ed)).plan, null);
        assert.ok(!(await ents(ed)).some((x) => x.kind === 'restream_places'));
        assert.strictEqual((await planRow(fay)).status, 'active', 'the active one renewed');
        assert.strictEqual(await credit(fay), 1100 - 500 - 500);
        // Switched off: nothing renews, the plan ends and no Vibes move.
        t.config.restreamPlaces.enabled = false;
        t.clock.offset += 30 * DAY + 3600_000;
        await restreamPlaces.sweep(t.ctx);
        assert.strictEqual((await planRow(fay)).status, 'expired');
        assert.strictEqual(await credit(fay), 100);
        t.config.restreamPlaces.enabled = true;
        await t.assertReconciled('after the sweep');
    });

    await check('::renewal-lifecycle: each renewal is settled once, on the plan as it is now, never billing time that passed', async () => {
        const period = 30 * DAY;
        // A cancel that lands after the sweep read its list: no charge, the plan ends.
        const gus = await fresh(1000);
        assert.strictEqual((await join(gus)).status, 201);
        t.clock.offset += period + 3600_000;
        await restreamPlaces.sweep(interleaved(t, { hook: async () => { await restreamPlaces.cancel(t.ctx, { subject: gus.id }); } }));
        assert.strictEqual(await credit(gus), 500, 'a cancelled plan is never renewed');
        assert.strictEqual((await planRow(gus)).status, 'expired');
        assert.strictEqual((await rawEnts(gus)).length, 1);

        // A purchase that replaces a due plan after the sweep read it: one charge, one period granted, never two.
        const hal = await fresh(2000);
        assert.strictEqual((await join(hal)).status, 201);
        t.clock.offset += period + 3600_000;
        await restreamPlaces.sweep(interleaved(t, { hook: async () => { assert.strictEqual((await join(hal)).status, 201); } }));
        assert.strictEqual(await credit(hal), 2000 - 500 - 500, 'the purchase only, no renewal of the replaced plan');
        const now = t.ctx.now();
        const covering = (await rawEnts(hal)).filter((e) => Date.parse(e.starts_at) <= now + period && Date.parse(e.ends_at) > now);
        assert.strictEqual(covering.length, 1, JSON.stringify(covering));
        assert.strictEqual(Number(await t.db.value("SELECT COUNT(*)::int FROM restream_place_plans WHERE subject = $1 AND status IN ('active', 'cancelled')", [hal.id])), 1);

        // A transient failure (the database) ends nothing: the plan waits and the next sweep renews it.
        const ivy = await fresh(1000);
        assert.strictEqual((await join(ivy)).status, 201);
        t.clock.offset += period + 3600_000;
        const failing = await restreamPlaces.sweep(interleaved(t, { fail: (sql, a) => /INSERT INTO transactions/.test(sql) && a.includes(ivy.id) }));
        assert.strictEqual((await planRow(ivy)).status, 'active', 'still the person\'s plan');
        assert.strictEqual(await credit(ivy), 500);
        assert.ok(!failing.expired.includes((await planRow(ivy)).id));
        await restreamPlaces.sweep(t.ctx);
        assert.strictEqual(await credit(ivy), 0, 'renewed by the next sweep, once');
        assert.ok(Date.parse((await planRow(ivy)).period_end) > t.ctx.now());

        // A sweep an hour late starts the new period now: the hour that passed is not billed.
        const jo = await fresh(1000);
        assert.strictEqual((await join(jo)).status, 201);
        t.clock.offset += period + 3600_000;
        await restreamPlaces.sweep(t.ctx);
        const lateNow = t.ctx.now();
        const renewal = (await rawEnts(jo)).pop();
        assert.ok(Date.parse(renewal.starts_at) >= lateNow - 1000, `the renewal starts now, not at the period's end (${renewal.starts_at})`);
        assert.ok(Date.parse((await planRow(jo)).period_end) >= lateNow + period - 1000);
        // A sweep that did not run for ten days bills nothing for them: the plan ends.
        const kim = await fresh(1000);
        assert.strictEqual((await join(kim)).status, 201);
        t.clock.offset += period + 10 * DAY;
        await restreamPlaces.sweep(t.ctx);
        assert.strictEqual(await credit(kim), 500, 'no charge for a month that mostly passed');
        assert.strictEqual((await planRow(kim)).status, 'expired');

        // A renewal never charges more than the person approved (a promotion they bought at has ended).
        const lu = await fresh(1000);
        const promo = await promotions.add(t.db, { item: 'restream.places', percent_off: 50, audience: 'list', audience_list: [lu.id], ends_at: new Date(t.ctx.now() + 2 * DAY).toISOString(), title: 'Lu test' }, 'owner', t.ctx.now());
        assert.strictEqual((await join(lu)).status, 201);
        assert.strictEqual(await credit(lu), 1000 - 250);
        await promotions.end(t.db, promo.id, t.ctx.now());
        t.clock.offset += period + 3600_000;
        await restreamPlaces.sweep(t.ctx);
        assert.strictEqual(await credit(lu), 750, 'not renewed at twice the approved price');
        assert.strictEqual((await planRow(lu)).status, 'expired');
        await t.assertReconciled('after the renewals');
    });

    await check('::erasure-renewal: an erased account is never charged again; its plan and receipts stay', async () => {
        const mo = await fresh(2000);
        const bought = await join(mo);
        assert.strictEqual(bought.status, 201);
        const txns = Number(await t.db.value('SELECT COUNT(*)::int FROM transactions WHERE from_subject = $1', [mo.id]));
        const send = async () => ({ ok: true, status: 201 });
        const ev = { event_id: `evt_rsp_erase_${n}`, event_type: 'network.account.deleted', source: 'network', version: 1, timestamp: new Date().toISOString(),
            actor: { type: 'service', id: 'network' }, subject: { type: 'account', id: mo.id }, visibility: 'internal',
            payload: { deletion_id: 'del_01JZ0000000000000000RSP001', subject: mo.id, requested_at: new Date().toISOString(), deleted_at: new Date().toISOString() } };
        assert.strictEqual(await t.app.locals.accountData.apply(ev, { send }), 'erased');
        const row = await planRow(mo);
        assert.ok(row, 'the plan stays (a money record)');
        assert.strictEqual(Boolean(row.auto_renew), false, 'it never renews');
        t.clock.offset += 30 * DAY + 3600_000;
        await restreamPlaces.sweep(t.ctx);
        assert.strictEqual(await credit(mo), 1500, 'nothing charged after the erasure');
        assert.strictEqual((await planRow(mo)).status, 'expired');
        assert.strictEqual(Number(await t.db.value('SELECT COUNT(*)::int FROM transactions WHERE from_subject = $1', [mo.id])), txns, 'the receipts stay');
        await t.assertReconciled('after the erasure');
    });

    await check('only a service with the right may buy places for someone', async () => {
        const r = await join(ana, { cap: ['billing.balance.read'] });
        assert.strictEqual(r.status, 403);
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
