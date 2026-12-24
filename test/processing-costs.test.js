'use strict';
/**
 * Processing costs (plan 261; ops/processing-costs.js, the console's /processing-costs): the provider's real fee,
 * read from its stored notice, against what each pack leaves over its credit, with the payment mix per month. A fee
 * that is not reported is never a fee of zero; test payments are left out; past 0.3 points the page proposes a change
 * for the owner and changes nothing itself.
 *
 *   node test/processing-costs.test.js
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { startNetwork } = require('./helpers/stubs');

const SESSION_SECRET = 'console-test-secret-0123456789abcdef-0123456789';
const DAY = 86_400_000;

(async () => {
    const network = await startNetwork();
    const staff = network.addUser();
    const listedNonAdmin = network.addUser();
    const t = await boot({ network, env: { BASE_URL: 'https://billing.test', BILLING_STAFF_SUBJECTS: `${staff}, ${listedNonAdmin}`, BILLING_SESSION_SECRET: SESSION_SECRET, BILLING_LIMITS: 'off' } });
    const providers = require('../server/providers');
    const { report, feeOf } = require('../server/ops/processing-costs');
    console.log('processing costs: real fees against the packs, payment mix');

    const setCookies = (res) => (res.headers.getSetCookie ? res.headers.getSetCookie() : []);
    async function get(path, cookie) {
        const res = await fetch(t.base + path, { redirect: 'manual', headers: cookie ? { Cookie: cookie } : {} });
        return { status: res.status, text: await res.text(), cookies: setCookies(res) };
    }
    async function signIn(subject, role = 'admin') {
        const login = await fetch(`${t.base}/auth/login?next=%2Fprocessing-costs`, { redirect: 'manual' });
        const loc = new URL(login.headers.get('location'));
        const flow = setCookies(login).find((c) => c.startsWith('ovb_flow='));
        const code = network.authorize({ subject_id: subject, role, is_owner: role === 'admin', username: 'staffer', challenge: loc.searchParams.get('code_challenge'), redirect_uri: loc.searchParams.get('redirect_uri'), nowMs: Date.now() + t.clock.offset });
        const cb = await get(`/auth/callback?code=${code}&state=${encodeURIComponent(loc.searchParams.get('state'))}`, flow.split(';')[0]);
        const sess = cb.cookies.find((c) => c.startsWith('__Host-ovb_staff=') && !c.startsWith('__Host-ovb_staff=;'));
        return sess ? sess.split(';')[0] : null;
    }
    const buyer = t.user(9301, 'buyer');
    async function buy(provider, ref, paidCents, creditCents, test = false) {
        const r = await t.call('POST', '/api/v1/purchases/settle', { body: { provider, provider_ref: ref, subject: buyer, amount_cents: paidCents, bits: t.ctx.rates.bitsForValueCents(creditCents), test } });
        assert.strictEqual(r.status, 201, r.text);
    }
    let ev = 0;
    const paypalNotice = (capture, fee, currency = 'USD') => providers.store(t.ctx, 'paypal', { eventId: `WH-${++ev}`, type: 'PAYMENT.CAPTURE.COMPLETED',
        payload: { id: `WH-${ev}`, event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { id: capture, amount: { currency_code: 'USD', value: '0' }, ...(fee != null ? { seller_receivable_breakdown: { paypal_fee: { currency_code: currency, value: fee } } } : {}) } } });
    const squareNotice = (payment, fees) => providers.store(t.ctx, 'square', { eventId: `SQ-${++ev}`, type: 'payment.updated',
        payload: { type: 'payment.updated', event_id: `SQ-${ev}`, data: { object: { payment: { id: payment, status: 'COMPLETED', ...(fees ? { processing_fee: fees.map((c) => ({ type: 'INITIAL', amount_money: { amount: c, currency: 'USD' } })) } : {}) } } } } });

    // PayPal: $10.55 for $10.00 of credit, PayPal took 85¢. Square: $21.00 for $20.00, Square's fee came in a later
    // notice (61¢ + 29¢). Stripe: $5.15 for $5.00, no fee in its notice. A test PayPal payment with a $9 fee, and a
    // PayPal payment whose fee is in euros, must not move the numbers.
    await buy('paypal', 'CAP-A', 1055, 1000);
    await paypalNotice('CAP-A', '0.85');
    await buy('square', 'SQ-A', 2100, 2000);
    await squareNotice('SQ-A', null);
    await squareNotice('SQ-A', [61, 29]);
    await squareNotice('SQ-A', null);
    await buy('stripe', 'pi_A', 515, 500);
    await buy('paypal', 'CAP-TEST', 1055, 1000, true);
    await paypalNotice('CAP-TEST', '9.00');
    await buy('paypal', 'CAP-EUR', 1055, 1000);
    await paypalNotice('CAP-EUR', '0.80', 'EUR');

    await check('a provider\'s own fee is read from its notice; anything unclear is "not reported", never zero', async () => {
        assert.deepStrictEqual(feeOf('paypal', JSON.stringify({ resource: { id: 'X', seller_receivable_breakdown: { paypal_fee: { currency_code: 'USD', value: '0.00' } } } })), { receipt_ref: 'paypal:X', fee_cents: 0 }, 'a real zero fee is known');
        assert.strictEqual(feeOf('paypal', 'not json'), null);
        assert.strictEqual(feeOf('paypal', JSON.stringify({ resource: { id: 'X' } })), null);
        assert.strictEqual(feeOf('paypal', JSON.stringify({ resource: { id: 'X', seller_receivable_breakdown: { paypal_fee: { currency_code: 'USD', value: 'abc' } } } })), null);
        assert.strictEqual(feeOf('square', JSON.stringify({ data: { object: { payment: { id: 'S', processing_fee: [{ amount_money: { amount: 5, currency: 'CAD' } }] } } } })), null);
        assert.strictEqual(feeOf('stripe', JSON.stringify({ data: { object: { id: 'pi' } } })), null);
    });

    await check('the report: mix per way to pay, the real fees where known, test payments left out', async () => {
        const r = await report(t.ctx, { months: 3 });
        assert.strictEqual(r.months_list.length, 1);
        const m = r.months_list[0];
        const by = Object.fromEntries(m.providers.map((p) => [p.key, p]));
        assert.deepStrictEqual(Object.keys(by).sort(), ['paypal', 'square', 'stripe']);
        assert.deepStrictEqual([by.paypal.payments, by.paypal.paid_cents, by.paypal.fee_known, by.paypal.fee_cents], [2, 2110, 1, 85], 'the test payment is out; the euro fee is not counted');
        assert.deepStrictEqual([by.square.fee_known, by.square.fee_cents], [1, 90], 'the later notice with the fee counts; one without it erases nothing');
        assert.deepStrictEqual([by.stripe.fee_known, by.stripe.fee_cents, by.stripe.fee_bps], [0, 0, null], 'no fee reported: unknown, not 0 %');
        assert.deepStrictEqual([m.total.payments, m.total.paid_cents, m.total.credit_cents, m.total.over_cents], [4, 4725, 4500, 225]);
        assert.strictEqual(by.square.share_bps, Math.round((2100 * 10000) / 4725), 'share of the money');
        // Compared on the two payments whose fee is known: $31.55 paid, $1.55 over the credit (4.91 %), $1.75 of fees (5.55 %).
        assert.deepStrictEqual([r.summary.paid_known_cents, r.summary.over_bps, r.summary.fee_bps], [3155, 491, 555]);
        assert.deepStrictEqual(r.proposal, { direction: 'raise', fee_bps: 555, over_bps: 491, based_on: 2 });
    });

    await check('the staff page shows it and proposes; only Billing admins see it; nothing changes', async () => {
        const before = await t.db.prepare('SELECT COUNT(*) AS tx FROM transactions').get();
        const s = await signIn(staff);
        const page = await get('/processing-costs?months=3', s);
        assert.strictEqual(page.status, 200, page.text);
        assert.match(page.text, /<a href="\/processing-costs" class="on">Processing costs<\/a>/);
        assert.match(page.text, /Proposal for the owner:<\/strong> the real fees were 5\.55% of what people paid, and the packs leave 4\.91% over the credit/);
        assert.match(page.text, /could be raised\. Nothing changes on its own: a new price needs the owner's yes/);
        assert.match(page.text, /<td data-k="Way to pay">Stripe<\/td>[\s\S]*?not reported[\s\S]*?0 of 1<\/td>/);
        assert.match(page.text, /<strong>All<\/strong>[\s\S]*?\$47\.25/);
        assert.doesNotMatch(page.text, /CAP-A|SQ-A|buyer/, 'no payment or person is shown');
        assert.notStrictEqual((await get('/processing-costs')).status, 200, 'signed out: no page');
        const nonAdmin = await signIn(listedNonAdmin, 'user');
        if (nonAdmin) assert.notStrictEqual((await get('/processing-costs', nonAdmin)).status, 200, 'staff without admin: no page');
        const after = await t.db.prepare('SELECT COUNT(*) AS tx FROM transactions').get();
        assert.strictEqual(after.tx, before.tx, 'reading the page books nothing');
    });

    await check('a later month with only fees not reported proposes nothing', async () => {
        t.clock.offset = 62 * DAY;
        await buy('stripe', 'pi_B', 515, 500);
        const r = await report(t.ctx, { months: 1 });
        assert.deepStrictEqual([r.months_list.length, r.summary.payments, r.summary.fee_known, r.proposal], [1, 1, 0, null]);
        const page = await get('/processing-costs?months=1', await signIn(staff));
        assert.strictEqual(page.status, 200, page.text);
        assert.match(page.text, /No real fees reported yet in these months, so there is nothing to compare/);
        assert.doesNotMatch(page.text, /Proposal for the owner/);
        assert.strictEqual((await report(t.ctx, { months: 99 })).months, 12, 'at most a year');
    });

    await check('a purchase booked without its amounts (an older row) is counted apart, not as free', async () => {
        await t.db.prepare(`INSERT INTO transactions (id, type, status, idempotency_key, test, provider, receipt_ref, metadata, created_at)
            VALUES ('tx-old-1', 'purchase', 'settled', 'old-1', 0, 'paypal', 'paypal:CAP-OLD', '{}', ?)`).run(new Date(Date.now() + t.clock.offset).toISOString());
        const r = await report(t.ctx, { months: 1 });
        assert.deepStrictEqual([r.without_amounts, r.summary.payments, r.summary.paid_cents], [1, 1, 515]);
        assert.match((await get('/processing-costs?months=1', await signIn(staff))).text, /One older payment carries no amounts, so not counted/);
    });

    await check('a fee lookup that fails is an error page, never "no fees" or "no change to propose"', async () => {
        const s = await signIn(staff);
        const prepare = t.db.prepare;
        t.db.prepare = function (sql) { if (/FROM provider_events/.test(sql)) throw new Error('database gone'); return prepare.call(this, sql); };
        try {
            const page = await get('/processing-costs?months=3', s);
            assert.strictEqual(page.status, 500);
            assert.doesNotMatch(page.text, /No real fees reported|No change to propose|No payments/);
        } finally { t.db.prepare = prepare; }
    });

    await check('after a price change the proposal compares only the payments at today\'s prices', async () => {
        // Today's prices took effect 10 days ago: at par, nothing over the credit. 15 days ago 1,000 Vibes cost $15.00.
        const from = Date.now() - 10 * DAY;
        const t2 = await boot({ network, env: { BASE_URL: 'https://billing.test', BILLING_STAFF_SUBJECTS: staff, BILLING_SESSION_SECRET: SESSION_SECRET, BILLING_LIMITS: 'off',
            BILLING_NEXT_RATES_FROM: new Date(from).toISOString(), BILLING_NEXT_PRICE_TIERS: '[{"min":0,"usd_per_bit":0.01}]', BILLING_NEXT_MIN_PURCHASE_BITS: '100' } });
        try {
            const buyer2 = t2.user(9302, 'buyer2');
            const settle = async (ref, paid) => {
                const res = await t2.call('POST', '/api/v1/purchases/settle', { body: { provider: 'paypal', provider_ref: ref, subject: buyer2, amount_cents: paid, bits: 1000 } });
                assert.strictEqual(res.status, 201, res.text);
            };
            const notice = (capture, fee) => providers.store(t2.ctx, 'paypal', { eventId: `WH2-${capture}`, type: 'PAYMENT.CAPTURE.COMPLETED',
                payload: { id: `WH2-${capture}`, event_type: 'PAYMENT.CAPTURE.COMPLETED', resource: { id: capture, seller_receivable_breakdown: { paypal_fee: { currency_code: 'USD', value: fee } } } } });
            t2.clock.offset = -15 * DAY;
            await settle('CAP-BEFORE', 1500); await notice('CAP-BEFORE', '0.82');
            t2.clock.offset = 0;
            await settle('CAP-TODAY', 1000); await notice('CAP-TODAY', '0.59');
            const r = await report(t2.ctx, { months: 3 });
            assert.deepStrictEqual([r.summary.payments, r.summary.over_bps], [2, 2000], 'both payments are shown');
            assert.strictEqual(r.prices_from, new Date(from).toISOString());
            assert.deepStrictEqual(r.proposal, { direction: 'raise', fee_bps: 590, over_bps: 0, based_on: 1 }, 'today\'s packs leave nothing for a 5.90 % fee');
            const login = await fetch(`${t2.base}/auth/login?next=%2Fprocessing-costs`, { redirect: 'manual' });
            const loc = new URL(login.headers.get('location'));
            const flow = setCookies(login).find((c) => c.startsWith('ovb_flow='));
            const code = network.authorize({ subject_id: staff, role: 'admin', is_owner: true, username: 'staffer', challenge: loc.searchParams.get('code_challenge'), redirect_uri: loc.searchParams.get('redirect_uri'), nowMs: Date.now() });
            const cb = await fetch(`${t2.base}/auth/callback?code=${code}&state=${encodeURIComponent(loc.searchParams.get('state'))}`, { redirect: 'manual', headers: { Cookie: flow.split(';')[0] } });
            const sess = setCookies(cb).find((c) => c.startsWith('__Host-ovb_staff=') && !c.startsWith('__Host-ovb_staff=;')).split(';')[0];
            const page = await (await fetch(`${t2.base}/processing-costs?months=3`, { headers: { Cookie: sess } })).text();
            assert.match(page, new RegExp(`the packs leave 0\\.00% over the credit \\(on the 1 payments whose fee is known at today's prices \\(since ${new Date(from).toISOString().slice(0, 10)}\\)\\)[\\s\\S]*?could be raised`));
        } finally { await t2.close(); }
    });

    await check('blank-fee-is-unknown: a fee that is blank or not an amount is "not reported", never a fee of zero', async () => {
        const pp = (value) => feeOf('paypal', JSON.stringify({ resource: { id: 'X', seller_receivable_breakdown: { paypal_fee: { currency_code: 'USD', value } } } }));
        for (const v of [' ', '   ', '\t', '\n', '', true, false, [], ['0'], {}, '-0.5', '0x10', '1e2', ' 0.85', '0.855', 'Infinity', null]) {
            assert.strictEqual(pp(v), null, `${JSON.stringify(v)} is not a known fee`);
        }
        assert.deepStrictEqual([pp('0'), pp('0.00'), pp('0.85'), pp('12.5'), pp(0.85)].map((f) => f && f.fee_cents), [0, 0, 85, 1250, 85]);
        // Through the report: a month whose only PayPal fee came blank has no known fee and proposes nothing, and a
        // blank notice after a real one does not turn the real fee into zero.
        t.clock.offset = 124 * DAY;
        await buy('paypal', 'CAP-BLANK', 1055, 1000);
        await paypalNotice('CAP-BLANK', '   ');
        let r = await report(t.ctx, { months: 1 });
        assert.deepStrictEqual([r.summary.payments, r.summary.fee_known, r.summary.fee_cents, r.summary.fee_bps, r.proposal], [1, 0, 0, null, null]);
        const page = await get('/processing-costs?months=1', await signIn(staff));
        assert.match(page.text, /No real fees reported yet in these months, so there is nothing to compare/);
        await buy('paypal', 'CAP-KEPT', 1055, 1000);
        await paypalNotice('CAP-KEPT', '0.62');
        await paypalNotice('CAP-KEPT', ' ');
        r = await report(t.ctx, { months: 1 });
        assert.deepStrictEqual([r.summary.payments, r.summary.fee_known, r.summary.fee_cents], [2, 1, 62]);
    });

    await t.close();
    await network.close();
    done();
})();
