'use strict';
/**
 * Promotions (migrations/0024, ops/promotions.js; the owner, 2026-12-08: "promotions that we're going to offer for some
 * sites"): one price-book item, per site, with an end; it lowers the person's price after their lock, never raises it
 * and is never free, and the charge carries it as a line of its own.
 *
 *   node test/promotions.test.js
 */
const assert = require('assert');
const { boot, fund, check, done } = require('./helpers/app');
const promotions = require('../server/ops/promotions');
const { labelFor } = require('../server/ops/activity');

const DAY = 86_400_000;

(async () => {
    console.log('promotions');
    const t = await boot({ env: { BILLING_AUTHORITY: 'billing', BILLING_PAYPAL_PROMO_FIRST: '0' } });
    const ana = t.user(9401, 'ana');
    const ben = t.user(9402, 'ben');
    const cy = t.user(9403, 'cy');
    const admin = (path, body) => t.call('POST', `/api/v1/admin/${path}`, { body, cap: ['billing.ledger.admin'] });
    const join = (who, plan, site) => t.call('POST', '/api/v1/memberships', { body: { subject: who, plan, ...(site ? { site } : {}) }, cap: ['billing.subscription.manage'], sub: 'svc:network' });
    const lastCharge = async (who) => {
        const row = await t.db.prepare('SELECT t.metadata FROM transactions t JOIN memberships m ON m.last_txn = t.id WHERE m.subject = ? ORDER BY m.updated_at DESC LIMIT 1').get(who.id);
        return typeof row.metadata === 'string' ? JSON.parse(row.metadata) : row.metadata;
    };
    const ends = (days) => new Date(t.ctx.now() + days * DAY).toISOString();

    await check('only the owner adds one, and every promotion names an item, a real discount and an end', async () => {
        const refused = await t.call('POST', '/api/v1/admin/promotions', { body: { item: 'membership.plus', percent_off: 10, ends_at: ends(7), title: 'x' }, cap: ['billing.balance.read'] });
        assert.strictEqual(refused.status, 403, refused.text);
        for (const [body, why] of [
            [{ item: 'membership.plus', percent_off: 10, title: 'No end' }, /every promotion has an end/],
            [{ item: 'membership.plus', percent_off: 100, ends_at: ends(7), title: 'Free' }, /1 to 99/],
            [{ item: 'membership.gold', percent_off: 10, ends_at: ends(7), title: 'Nothing' }, /no price in the price book/],
            [{ item: 'membership.plus', percent_off: 10, ends_at: ends(400), title: 'Too long' }, /at most a year/],
            [{ item: 'membership.plus', percent_off: 10, ends_at: ends(7), title: '' }, /receipt line/],
            [{ item: 'membership.plus', percent_off: 10, ends_at: ends(7), title: 'Bad site', site: 'Live!' }, /site must be/],
        ]) {
            const r = await admin('promotions', body);
            assert.strictEqual(r.status, 422, `${body.title}: ${r.text}`);
            assert.match(r.text, why);
        }
    });

    let everySite;
    await check('an every-site promotion: Plus 40 % off, its own line on the receipt, the books balance', async () => {
        const r = await admin('promotions', { item: 'membership.plus', percent_off: 40, ends_at: ends(7), title: 'Launch week' });
        assert.strictEqual(r.status, 201, r.text);
        everySite = r.json.promotion;
        assert.strictEqual(everySite.site, '*');
        await fund(t, ana.id, 2000);
        const j = await join(ana, 'plus');
        assert.strictEqual(j.status, 201, j.text);
        // $4.99 less 40 % (199.6¢, rounded in the person's favour to 200¢) is $2.99.
        assert.strictEqual((await t.balances(ana.id)).credit, 2000 - 299);
        const m = await lastCharge(ana);
        assert.strictEqual(m.price_cents, 299);
        assert.deepStrictEqual({ title: m.promotion.title, percent_off: m.promotion.percent_off, off_cents: m.promotion.off_cents, full_price_cents: m.promotion.full_price_cents },
            { title: 'Launch week', percent_off: 40, off_cents: 200, full_price_cents: 499 });
        const line = labelFor({ type: 'subscription', metadata: JSON.stringify(m) }, {});
        assert.strictEqual(line.detail, 'Plus membership · Launch week: 40 % off');
        await t.assertReconciled('after a promoted membership');
    });

    await check('a site\'s promotion reaches only a join from that site; the largest one wins', async () => {
        const r = await admin('promotions', { item: 'membership.pro', percent_off: 50, ends_at: ends(7), title: 'Live streamers', site: 'live' });
        assert.strictEqual(r.status, 201, r.text);
        await fund(t, ben.id, 5000);
        let j = await join(ben, 'pro');
        assert.strictEqual(j.status, 201, j.text);
        assert.strictEqual((await t.balances(ben.id)).credit, 5000 - 1000, 'no site: full price');
        j = await join(ben, 'pro', 'live');
        assert.strictEqual(j.status, 201, j.text);
        assert.strictEqual((await t.balances(ben.id)).credit, 5000 - 1000 - 500, 'from Live: half');
        assert.strictEqual((await lastCharge(ben)).promotion.title, 'Live streamers');
    });

    await check('a list reaches only the people on it; members only, only members', async () => {
        let r = await admin('promotions', { item: 'membership.plus', percent_off: 90, ends_at: ends(3), title: 'For testers', audience: 'list', audience_list: [cy.id] });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual(r.json.promotion.audience_list, undefined, 'the list stays private');
        const forCy = await promotions.bestFor(t.db, { subject: cy.id, item: 'membership.plus', site: null, member: false }, t.ctx.now());
        const forBen = await promotions.bestFor(t.db, { subject: ben.id, item: 'membership.plus', site: null, member: false }, t.ctx.now());
        assert.strictEqual(forCy.title, 'For testers');
        assert.strictEqual(forBen.title, 'Launch week');
        r = await admin('promotions', { item: 'membership.plus', percent_off: 60, ends_at: ends(3), title: 'Members renew', audience: 'members' });
        assert.strictEqual(r.status, 201, r.text);
        assert.strictEqual((await promotions.bestFor(t.db, { subject: ben.id, item: 'membership.plus', member: true }, t.ctx.now())).title, 'Members renew');
        assert.strictEqual((await promotions.bestFor(t.db, { subject: ben.id, item: 'membership.plus', member: false }, t.ctx.now())).title, 'Launch week');
    });

    await check('the public list shows what runs, never who a list names; ended early, it is over', async () => {
        let list = (await (await fetch(`${t.base}/api/v1/prices`)).json()).promotions;
        assert.ok(list.some((p) => p.title === 'Launch week'), JSON.stringify(list));
        assert.ok(list.every((p) => p.audience_list === undefined));
        const page = await (await fetch(`${t.base}/prices`)).text();
        assert.ok(page.includes('Promotions now') && page.includes('Launch week') && page.includes('40 % off') && page.includes('Live streamers'), 'the prices page lists them');
        assert.ok(!page.includes(cy.id), 'and never who a list names');
        const r = await admin(`promotions/${everySite.id}/end`, {});
        assert.strictEqual(r.status, 200, r.text);
        list = (await (await fetch(`${t.base}/api/v1/prices`)).json()).promotions;
        assert.ok(!list.some((p) => p.title === 'Launch week'), 'ended');
        assert.strictEqual((await admin(`promotions/${everySite.id}/end`, {})).status, 404, 'ends once');
    });

    await check('an erased account leaves every list audience', async () => {
        const row = async () => JSON.parse((await t.db.prepare("SELECT audience_list FROM promotions WHERE title = 'For testers'").get()).audience_list);
        assert.deepStrictEqual(await row(), [cy.id]);
        const changed = await t.db.tx(async (tx) => await promotions.forget(tx, [cy.id, 'usr_nobody']));
        assert.strictEqual(changed, 1);
        assert.deepStrictEqual(await row(), []);
        // Launch week has ended and Members renew is for members: nothing is left for Cy.
        assert.strictEqual(await promotions.bestFor(t.db, { subject: cy.id, item: 'membership.plus', member: false }, t.ctx.now()), null);
    });

    await check('a discount rounds in the person\'s favour and never makes it free', async () => {
        assert.deepStrictEqual(promotions.applyCents(499, { percent_off: 40 }), { cents: 299, full_cents: 499, off_cents: 200 });
        assert.deepStrictEqual(promotions.applyCents(2, { percent_off: 99 }), { cents: 1, full_cents: 2, off_cents: 1 });
        assert.deepStrictEqual(promotions.applyCents(499, null), { cents: 499, full_cents: 499, off_cents: 0 });
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
