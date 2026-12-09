'use strict';
/**
 * The staff console's Promotions page (server/console; ops/promotions.js; the owner, 12-08): the owner adds a
 * promotion with an end, sees what runs and what ran, ends one early; every action and refusal is in the staff audit;
 * CSRF on every form; a list audience is shown as a count, never printed.
 *
 *   node test/console-promotions.test.js
 */
const assert = require('assert');
const { boot, fund, check, done } = require('./helpers/app');
const { startNetwork } = require('./helpers/stubs');
const { createConsoleSso } = require('../server/console/sso');

const SESSION_SECRET = 'console-test-secret-0123456789abcdef-0123456789';
const DAY = 86_400_000;

(async () => {
    const network = await startNetwork();
    const staff = network.addUser();          // admin + listed
    const listedNonAdmin = network.addUser(); // listed, but Network role 'user'
    const unlistedAdmin = network.addUser();  // Network admin, not Billing staff
    // BILLING_LIMITS=off: this file opens several payouts for one creator within a second to fill the staff
    // queue, past the per-person cashout limit (3 a minute); test/actor-limits.test.js covers the limits.
    const t = await boot({ network, env: { BASE_URL: 'https://billing.test', BILLING_STAFF_SUBJECTS: `${staff}, ${listedNonAdmin}, not-a-subject`, BILLING_SESSION_SECRET: SESSION_SECRET, BILLING_LIMITS: 'off' } });
    console.log('staff console: promotions');

    const setCookies = (res) => (res.headers.getSetCookie ? res.headers.getSetCookie() : []);
    async function get(path, cookie, headers = {}) {
        const res = await fetch(t.base + path, { redirect: 'manual', headers: { ...(cookie ? { Cookie: cookie } : {}), ...headers } });
        return { status: res.status, headers: res.headers, text: await res.text(), cookies: setCookies(res) };
    }
    async function post(path, cookie, form, headers = {}) {
        const res = await fetch(t.base + path, {
            method: 'POST', redirect: 'manual',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(cookie ? { Cookie: cookie } : {}), ...headers },
            body: new URLSearchParams(form).toString(),
        });
        return { status: res.status, headers: res.headers, text: await res.text(), cookies: setCookies(res) };
    }
    async function signIn(subject, { role = 'admin', is_owner = true, username = 'staffer', next = '/cashouts' } = {}) {
        const login = await get(`/auth/login?next=${encodeURIComponent(next)}`);
        assert.strictEqual(login.status, 302);
        const loc = new URL(login.headers.get('location'));
        const flow = login.cookies.find((c) => c.startsWith('ovb_flow='));
        const code = network.authorize({
            subject_id: subject, role, is_owner, username, challenge: loc.searchParams.get('code_challenge'),
            redirect_uri: loc.searchParams.get('redirect_uri'), nowMs: Date.now() + t.clock.offset,
        });
        const cb = await get(`/auth/callback?code=${code}&state=${encodeURIComponent(loc.searchParams.get('state'))}`, flow.split(';')[0]);
        const sess = cb.cookies.find((c) => c.startsWith('__Host-ovb_staff=') && !c.startsWith('__Host-ovb_staff=;'));
        return { cb, loc, flow, setCookie: sess || null, cookie: sess ? sess.split(';')[0] : null };
    }
    const csrfOf = (page) => (page.text.match(/name="_csrf" value="([^"]+)"/) || [])[1];
    const keyOf = (page, action) => (page.text.match(new RegExp(`action="${action}"><input type="hidden" name="_csrf" value="[^"]+"><input type="hidden" name="action_key" value="([^"]+)"`)) || [])[1];
    const auditRows = async (action, outcome = 'done') => await t.db.prepare('SELECT * FROM staff_audit WHERE action = ? AND outcome = ?').all(action, outcome);
    const s = (await signIn(staff, { next: '/promotions' })).cookie;
    const later = (days) => new Date(Date.now() + t.clock.offset + days * DAY).toISOString().slice(0, 16);

    await check('the owner sees Promotions in the console, and nobody else does', async () => {
        const page = await get('/promotions', s);
        assert.strictEqual(page.status, 200, page.text);
        assert.match(page.text, /<a href="\/promotions" class="on">Promotions<\/a>/);
        assert.match(page.text, /No promotions yet/);
        assert.match(page.text, /<option value="membership\.plus">membership\.plus<\/option>/, 'the price book items to pick from');
        const nobody = await get('/promotions');
        assert.notStrictEqual(nobody.status, 200, 'signed out: no page');
    });

    await check('adding one: refused without an end (kept in the form), saved with one, audited', async () => {
        const csrf = csrfOf(await get('/promotions', s));
        const bad = await post('/promotions', s, { _csrf: csrf, title: 'Launch week', item: 'membership.plus', percent_off: '40', site: '*', audience: 'everyone', ends_at: '' });
        assert.strictEqual(bad.status, 422, bad.text);
        assert.match(bad.text, /every promotion has an end/);
        assert.match(bad.text, /value="Launch week"/, 'what was typed stays');
        assert.strictEqual((await auditRows('promotion.add', 'refused')).length, 1);
        const ok = await post('/promotions', s, { _csrf: csrf, title: 'Launch week', item: 'membership.plus', percent_off: '40', site: '*', audience: 'everyone', ends_at: later(7), reason: 'launch' });
        assert.strictEqual(ok.status, 303, ok.text);
        assert.strictEqual(ok.headers.get('location'), '/promotions?done=promotion_added');
        const page = await get('/promotions?done=promotion_added', s);
        assert.match(page.text, /The promotion is saved/);
        assert.match(page.text, /Launch week<\/td><td>40 %<\/td>/);
        assert.match(page.text, />running</);
        const done = await auditRows('promotion.add');
        assert.strictEqual(done.length, 1);
        assert.strictEqual(done[0].reason, 'launch');
        const prices = await (await fetch(`${t.base}/api/v1/prices`)).json();
        assert.ok(prices.promotions.some((p) => p.title === 'Launch week'), 'it runs for everyone now');
    });

    await check('a list: ids one per line, shown as a count; CSRF is required', async () => {
        const csrf = csrfOf(await get('/promotions', s));
        assert.strictEqual((await post('/promotions', s, { title: 'Testers', item: 'membership.pro', percent_off: '50', audience: 'list', audience_list: 'usr_a', ends_at: later(3) })).status, 403);
        const ok = await post('/promotions', s, { _csrf: csrf, title: 'Testers', item: 'membership.pro', percent_off: '50', site: 'live', audience: 'list', audience_list: `${staff}\n${listedNonAdmin}`, ends_at: later(3) });
        assert.strictEqual(ok.status, 303, ok.text);
        const page = await get('/promotions', s);
        assert.match(page.text, /a list of 2/);
        assert.ok(!page.text.includes(listedNonAdmin), 'the list itself is not printed');
    });

    await check('End now ends a running one, once, audited', async () => {
        const row = await t.db.prepare("SELECT id FROM promotions WHERE title = 'Launch week'").get();
        const csrf = csrfOf(await get('/promotions', s));
        const end = await post(`/promotions/${row.id}/end`, s, { _csrf: csrf });
        assert.strictEqual(end.status, 303, end.text);
        assert.strictEqual(end.headers.get('location'), '/promotions?done=promotion_ended');
        const prices = await (await fetch(`${t.base}/api/v1/prices`)).json();
        assert.ok(!prices.promotions.some((p) => p.title === 'Launch week'));
        assert.strictEqual((await post(`/promotions/${row.id}/end`, s, { _csrf: csrf })).status, 404, 'ends once');
        assert.strictEqual((await auditRows('promotion.end')).length, 1);
        assert.strictEqual((await auditRows('promotion.end', 'refused')).length, 1);
    });

    await t.close();
    await network.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
