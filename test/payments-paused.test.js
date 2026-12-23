'use strict';
// Payments closed, the review of 2026-12-22 (OpenVibe.Billing#525), point by point:
//   1. it reaches the providers: open hosted checkouts are withdrawn and Stripe's own renewals paused (and lifted when
//      payments open again), while money a provider already took is still booked;
//   2. one gate, the same everywhere: the paused words win on every selling route, and Vibes people have still tip,
//      refund and cash out;
//   3. admission is bound to the pause at the moment a provider is contacted, a retry is safe, and only a confirmed
//      status is reported (never "nothing was charged" for a checkout that may have been paid);
//   4. the paused status reaches Network's and the Shared wallet's reads and every refusal they relay, as data.
// No provider is contacted for real: every provider call goes to an in-process fake that records it.
const assert = require('assert');
const { boot, fund, check, done } = require('./helpers/app');

function fakeProviders() {
    const calls = [];
    const orders = new Map();   // PayPal order id → what GET answers
    let orderN = 0;
    const answer = (status, body) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
    async function fetchImpl(url, opts = {}) {
        const u = String(url);
        const method = opts.method || 'GET';
        if (!/^http:\/\/(stripe|square|now|paypal)\.fake\//.test(u)) return await globalThis.fetch(url, opts);
        const path = u.replace(/^http:\/\/[a-z]+\.fake/, '');
        calls.push({ method, url: u, body: typeof opts.body === 'string' ? opts.body : '' });
        if (u.startsWith('http://stripe.fake/')) {
            if (method === 'POST' && /\/checkout\/sessions\/cs_paid[^/]*\/expire$/.test(path)) return answer(400, { error: { message: 'Only Checkout Sessions with a status of open can be expired' } });
            if (method === 'GET' && /\/checkout\/sessions\/cs_paid/.test(path)) return answer(200, { id: 'cs_paid', status: 'complete' });
            if (method === 'POST' && /\/checkout\/sessions\/[^/]+\/expire$/.test(path)) return answer(200, { status: 'expired' });
            if (method === 'POST' && /^\/subscriptions\/[^/]+$/.test(path)) return answer(200, { id: path.split('/').pop() });
        }
        if (u.startsWith('http://square.fake/') && method === 'DELETE') return answer(200, { id: path.split('/').pop() });
        if (u.startsWith('http://paypal.fake/')) {
            if (path === '/v1/oauth2/token') return answer(200, { access_token: 'pp-token' });
            if (path === '/v2/checkout/orders' && method === 'POST') {
                const id = `PPORDER-${++orderN}`;
                orders.set(id, { id, status: 'APPROVED' });
                return answer(201, { id, links: [{ rel: 'approve', href: `https://www.paypal.com/approve/${id}` }] });
            }
            const one = path.match(/^\/v2\/checkout\/orders\/([^/]+)$/);
            if (one && method === 'GET') return answer(200, orders.get(decodeURIComponent(one[1])) || { status: 'CREATED' });
            if (/\/capture$/.test(path)) return answer(201, { status: 'COMPLETED', purchase_units: [{ payments: { captures: [{ id: 'CAP-NEW', amount: { currency_code: 'USD', value: '1.00' } }] } }] });
        }
        return answer(404, { error: { message: 'no route' } });
    }
    return { calls, orders, fetchImpl };
}

(async () => {
    const fake = fakeProviders();
    const t = await boot({ stripe: true, fetchImpl: fake.fetchImpl, env: {
        BILLING_AUTHORITY: 'billing', BILLING_CREDITS: '1', BILLING_CREDITS_TOPUP: '1', BILLING_CREDITS_TOPUP_AMOUNTS_CENTS: '1000', BILLING_CREDITS_TOPUP_FEE_BPS: '0', BILLING_VIBES_FROM_BALANCE: '1',
        PAYPAL_CLIENT_ID: 'id', PAYPAL_CLIENT_SECRET: 's', PAYPAL_WEBHOOK_ID: 'w', PAYPAL_API_BASE: 'http://paypal.fake',
    } });
    const { WORDS, REFUSAL, UNCONFIRMED } = require('../server/ops/payments-open');
    const intents = require('../server/ops/intents');
    const wallet = require('../server/ops/wallet-checkout');
    const open = (on) => { t.config.payments.open = on; };
    const buyer = t.user(501, 'buyer'), creator = t.user(502, 'creator');
    const token = t.network.signUser({ subject_id: buyer.id });
    const paypalCalls = (re) => fake.calls.filter((c) => c.url.startsWith('http://paypal.fake/') && re.test(c.url));
    try {
        await check('1. closing withdraws open checkouts and pauses Stripe renewals at the provider; opening lifts the pauses; money taken is still booked', async () => {
            const { createStripe } = require('../server/providers/stripe');
            const { createSquare } = require('../server/providers/square');
            const { createNowpayments } = require('../server/providers/nowpayments');
            const { createPaypal } = require('../server/providers/paypal');
            const adapters = {
                stripe: createStripe({ secretKey: 'sk_test_fake', webhookSecret: 'whsec_fake', apiBase: 'http://stripe.fake', toleranceSec: 300 }, { fetchImpl: fake.fetchImpl }),
                square: createSquare({ access_token: 'sq', signature_key: 'sig', live: true, base: 'http://square.fake' }, { fetchImpl: fake.fetchImpl }),
                nowpayments: createNowpayments({ ipnSecret: 'ipn', apiKey: 'k', apiBase: 'http://now.fake' }, { fetchImpl: fake.fetchImpl }),
                paypal: createPaypal({ clientId: 'id', clientSecret: 's', webhookId: 'w', apiBase: 'http://paypal.fake' }, { fetchImpl: fake.fetchImpl }),
            };
            open(true);
            const opened = async (provider, ref, meta) => {
                const i = await intents.create(t.ctx, { provider, kind: 'purchase', subject: buyer, bits: 1000 });
                if (ref) await intents.setProviderRef(t.ctx, i.id, ref);
                if (meta) await intents.mergeMetadata(t.ctx, i.id, meta);
                return i;
            };
            const unpaid = await opened('stripe', 'cs_open_1');
            const paid = await opened('stripe', 'cs_paid_1');
            const link = await opened('square', 'SQORDER1', { checkout_link_id: 'SQLINK1' });
            const oldLink = await opened('square', 'SQORDER2');
            const invoice = await opened('nowpayments', '555');
            const order = await opened('paypal', 'PPO-OLD');
            const notOpened = await opened('stripe', null);
            // A Stripe membership of a channel, renewed by Stripe itself, and one that is ending anyway.
            const subscriptions = require('../server/ops/subscriptions');
            const seed = async (ref, n) => (await subscriptions.pay(t.ctx, { subscriber: buyer.id, streamer: n === 1 ? creator.id : t.user(510 + n).id, source: 'receipt',
                receipt: { provider: 'stripe', receiptRef: `stripe:in_seed_${n}`, paidCents: 500, feeCents: 0, providerRef: ref }, autoRenew: true, idempotencyKey: `seed-sub-${n}`, actor: { principal: 'test' } })).subscription;
            const running = await seed('sub_RUN', 1);
            const ending = await seed('sub_END', 2);
            const canceling = await seed('sub_CANCELING', 3);
            await t.db.prepare('UPDATE subscriptions SET cancel_at_period_end = 1 WHERE id = ?').run(canceling.id);

            const drain = require('../server/ops/payments-drain');
            assert.strictEqual((await drain.drain(t.ctx, adapters)).open, true, 'open: nothing is withdrawn');
            assert.strictEqual(fake.calls.length, 0);

            open(false);
            const out = await drain.drain(t.ctx, adapters);
            assert.deepStrictEqual(out.checkouts, { expired: 1, complete: 1, deleted: 1, not_supported: 2, held: 1 }, JSON.stringify(out));
            assert.deepStrictEqual(out.subscriptions, { paused: 2 }, JSON.stringify(out));
            const sent = fake.calls.map((c) => `${c.method} ${c.url.replace(/^http:\/\//, '')}${c.body ? ` ${decodeURIComponent(c.body)}` : ''}`);
            for (const line of ['POST stripe.fake/checkout/sessions/cs_open_1/expire', 'POST stripe.fake/checkout/sessions/cs_paid_1/expire', 'GET stripe.fake/checkout/sessions/cs_paid_1',
                'DELETE square.fake/v2/online-checkout/payment-links/SQLINK1', 'POST stripe.fake/subscriptions/sub_RUN pause_collection[behavior]=void',
                'POST stripe.fake/subscriptions/sub_END pause_collection[behavior]=void']) assert.ok(sent.includes(line), `${line} in ${JSON.stringify(sent)}`);
            assert.ok(!sent.some((l) => /sub_CANCELING|SQORDER2|now\.fake|paypal\.fake/.test(l)), 'nothing else is asked of a provider');
            const status = async (i) => (await intents.find(t.db, i.id)).status;
            assert.deepStrictEqual([await status(unpaid), await status(link), await status(paid), await status(oldLink), await status(invoice), await status(order), await status(notOpened)],
                ['expired', 'canceled', 'created', 'created', 'created', 'created', 'created']);

            // Once: a second drain asks nothing again.
            const before = fake.calls.length;
            await drain.drain(t.ctx, adapters);
            assert.strictEqual(fake.calls.length, before, 'a withdrawn checkout or paused renewal is not asked for again');

            // The session that was already paid is booked when its notice comes, payments closed or not.
            const done1 = await t.stripeEvent({ id: 'evt_paid_1', type: 'checkout.session.completed', data: { object: { id: 'cs_paid_1', mode: 'payment', payment_status: 'paid', payment_intent: 'pi_paid_1', amount_total: paid.amount_cents, metadata: { intent_id: paid.id } } } });
            assert.ok(done1.status < 300, JSON.stringify(done1));
            assert.strictEqual((await intents.find(t.db, paid.id)).status, 'settled');
            // So is a renewal Stripe took before its pause reached it.
            const renewal = await t.stripeEvent({ id: 'evt_inv_late', type: 'invoice.paid', data: { object: { id: 'in_late', subscription: 'sub_RUN', amount_paid: 500 } } });
            assert.ok(renewal.status < 300, JSON.stringify(renewal));
            assert.ok(await t.db.prepare("SELECT id FROM transactions WHERE receipt_ref = 'stripe:in_late'").get(), 'the renewal Stripe took is booked');

            // Opened again: the running one resumes, the one that ended here meanwhile is canceled at Stripe.
            await subscriptions.setStatus(t.ctx, ending.id, 'expired', 'stripe_not_renewed');
            open(true);
            const back = await drain.reconcile(t.ctx, adapters);
            assert.deepStrictEqual([back.resumed, back.canceled, back.failed], [1, 1, 0], JSON.stringify(back));
            const after = fake.calls.slice(before).map((c) => `${c.method} ${c.url.replace(/^http:\/\//, '')} ${decodeURIComponent(c.body)}`);
            assert.ok(after.includes('POST stripe.fake/subscriptions/sub_RUN pause_collection='), JSON.stringify(after));
            assert.ok(after.includes('POST stripe.fake/subscriptions/sub_END cancel_at_period_end=true'), JSON.stringify(after));

            // Staff see each thing done, and can run it now.
            const listed = await t.call('GET', '/api/v1/admin/payments/drain');
            assert.strictEqual(listed.status, 200, listed.text);
            assert.ok(listed.json.actions.some((a) => a.target_id === running.id && a.resume_action === 'resumed'));
            assert.strictEqual((await t.call('POST', '/api/v1/admin/payments/drain', { key: null })).status, 200);
            await t.assertReconciled('drain');
        });

        await check('2. one gate everywhere: the paused words win on every selling route; Vibes people have still tip, refund and cash out', async () => {
            open(false);
            // Balance closed as well: the answer is still why nobody can pay, not that a switch is off.
            t.config.credits.enabled = false;
            const topup = await t.call('POST', '/api/me/credits/topups', { token, body: { provider: 'stripe', amount_cents: 1000 } });
            assert.deepStrictEqual([topup.status, topup.json.code], [409, 'billing.payments_closed'], topup.text);
            t.config.credits.enabled = true;
            t.config.vibes.fromBalance = false;
            const fromBalance = await t.call('POST', '/api/me/vibes/from-balance', { token, body: { vibes: 1000, idempotency_key: 'vb:closed:0001' } });
            assert.deepStrictEqual([fromBalance.status, fromBalance.json.code], [409, 'billing.payments_closed'], fromBalance.text);
            t.config.vibes.fromBalance = true;

            await fund(t, buyer.id, 2000);
            const tip = await t.call('POST', '/api/v1/transfers', { body: { from: buyer, to: creator, amount: 1500, kind: 'donation' } });
            assert.strictEqual(tip.status, 201, tip.text);
            const refund = await t.call('POST', `/api/v1/transfers/${tip.json.transaction.id}/refund`, { body: { amount: 100, reason: 'test' } });
            assert.strictEqual(refund.status, 201, refund.text);
            const cashout = await t.call('POST', '/api/v1/cashouts', { body: { subject: creator, amount: 500, payout_method: { type: 'paypal', address: 'creator@example.com' } } });
            assert.strictEqual(cashout.status, 201, cashout.text);
        });

        await check('3. admission is bound to the pause when the provider is contacted; a retry is safe; only a confirmed status is said', async () => {
            // Closed between the first check and the provider: no provider is asked, and the key stays free.
            open(true);
            let created = 0, flips = 1;
            const adapters = { stripe: { name: 'stripe', checkoutHosts: ['checkout.stripe.com'],
                get enabled() { if (flips) { flips--; open(false); } return true; },
                async createCheckout() { created++; return { url: 'https://checkout.stripe.com/c/pay/cs_bound', providerRef: 'cs_bound' }; } } };
            const input = { provider: 'stripe', vibes: 1000, idempotency_key: 'bound-key-000001' };
            await assert.rejects(wallet.checkout(t.ctx, adapters, buyer.id, 'vibes', input), (e) => e.code === 'billing.payments_closed' && e.detail === REFUSAL);
            assert.strictEqual(created, 0, 'no provider was contacted');
            open(true);
            const later = await wallet.checkout(t.ctx, adapters, buyer.id, 'vibes', input);
            assert.deepStrictEqual([later.checkout_url, created], ['https://checkout.stripe.com/c/pay/cs_bound', 1], 'the same key opens it once payments open');
        });

        await check('3b. the last look is the adapter\'s own, with nothing awaited between it and the request that takes the money', async () => {
            // Closed while PayPal signs us in, the last thing awaited: no order is made and none is captured.
            const { createPaypal } = require('../server/providers/paypal');
            const { openHostedCheckout, captureOrder } = require('../server/ops/payments-open');
            let closeAt = null;
            const sent = [];
            const paypal = createPaypal({ clientId: 'id', clientSecret: 's', webhookId: 'w', apiBase: 'http://paypal.fake' }, { fetchImpl: async (url, opts) => {
                const at = String(url).replace('http://paypal.fake', '');
                sent.push(`${(opts && opts.method) || 'GET'} ${at}`);
                const res = await fake.fetchImpl(url, opts);
                if (closeAt && closeAt.test(at)) open(false);
                return res;
            } });
            const late = (n) => intents.create(t.ctx, { provider: 'paypal', kind: 'purchase', subject: buyer, bits: 1000 + n });
            const closedError = (e) => e.code === 'billing.payments_closed' && e.detail === REFUSAL;
            open(true);
            const never = await late(1);
            closeAt = /oauth2/;
            await assert.rejects(openHostedCheckout(t.ctx, paypal, never, { name: 'x', successUrl: 's', cancelUrl: 'c' }), closedError);
            assert.deepStrictEqual([sent, (await intents.find(t.db, never.id)).status], [['POST /v1/oauth2/token'], 'canceled'], 'signed in, and stopped there');
            // Closed while PayPal answers: the order exists, but nobody is given its link; the drain knows it by its reference.
            open(true);
            const made = await late(2);
            closeAt = /checkout\/orders$/;
            await assert.rejects(openHostedCheckout(t.ctx, paypal, made, { name: 'x', successUrl: 's', cancelUrl: 'c' }), closedError);
            assert.ok((await intents.find(t.db, made.id)).provider_ref, 'kept for the drain');
            // An approved order, closed on the way to its capture: asked about, never captured.
            open(true);
            closeAt = null;
            const mid = await late(3);
            await openHostedCheckout(t.ctx, paypal, mid, { name: 'x', successUrl: 's', cancelUrl: 'c' });
            closeAt = /oauth2/;
            sent.length = 0;
            await assert.rejects(captureOrder(t.ctx, paypal, await intents.find(t.db, mid.id)), closedError);
            assert.ok(!sent.some((l) => /capture/.test(l)) && sent.some((l) => /^GET .*checkout\/orders\//.test(l)), JSON.stringify(sent));
            // The other providers look at the same moment: with payments closed as they are asked, no request leaves.
            const asked = [];
            const record = async (url) => { asked.push(String(url)); return { ok: true, status: 200, json: async () => ({ locations: [{ id: 'L1', status: 'ACTIVE' }] }) }; };
            const refuse = () => { throw Object.assign(new Error('closed'), { code: 'billing.payments_closed' }); };
            const { createStripe } = require('../server/providers/stripe');
            const { createSquare } = require('../server/providers/square');
            const { createNowpayments } = require('../server/providers/nowpayments');
            for (const adapter of [createStripe({ secretKey: 'sk_test_fake', webhookSecret: 'whsec_fake', apiBase: 'http://stripe.fake', toleranceSec: 300 }, { fetchImpl: record }),
                createSquare({ access_token: 'sq', signature_key: 'sig', live: true, base: 'http://square.fake' }, { fetchImpl: record }),
                createNowpayments({ ipnSecret: 'ipn', apiKey: 'k', apiBase: 'http://now.fake' }, { fetchImpl: record })]) {
                await assert.rejects(adapter.createCheckout(t.ctx, mid, { name: 'x', successUrl: 's', cancelUrl: 'c', ipnUrl: 'i', admit: refuse }), (e) => e.code === 'billing.payments_closed', adapter.name);
            }
            assert.ok(!asked.some((u) => /checkout\/sessions|payment-links|\/invoice/.test(u)), JSON.stringify(asked));
        });

        await check('3c. retries of a checkout that was opened are safe, open or closed', async () => {
            // A service's retry of an intent it already opened: closed, never its link again and never "nothing was
            // charged" (test/payments-closed-replay.test.js has the paid case); open, what it answered.
            open(true);
            const body = { provider: 'stripe', kind: 'purchase', subject: buyer, bits: 1000 };
            const first = await t.call('POST', '/api/v1/intents', { body, key: 'service-retry-0001' });
            assert.strictEqual(first.status, 201, first.text);
            open(false);
            const again = await t.call('POST', '/api/v1/intents', { body, key: 'service-retry-0001' });
            assert.deepStrictEqual([again.status, again.json.detail, again.json.details.intent.id], [409, UNCONFIRMED, first.json.intent.id], again.text);

            // A wallet retry of a checkout opened before the close: not "nothing was charged" while unconfirmed; paid once settled.
            open(true);
            const buy = { provider: 'stripe', vibes: 1000, idempotency_key: 'wallet-retry-0001' };
            const opened = await t.call('POST', '/api/v1/me/vibes/buy', { token, body: buy });
            assert.strictEqual(opened.status, 200, opened.text);
            open(false);
            const retry = await t.call('POST', '/api/v1/me/vibes/buy', { token, body: buy });
            assert.deepStrictEqual([retry.status, retry.json.code, retry.json.detail], [409, 'billing.payments_closed', UNCONFIRMED], retry.text);
            assert.strictEqual(retry.json.details.intent.id, opened.json.intent.id);
            const intent = await intents.find(t.db, opened.json.intent.id);
            await require('../server/ops/purchases').settle(t.ctx, { provider: 'stripe', receiptRef: 'stripe:pi_retry', intentId: intent.id, paidCents: intent.amount_cents, idempotencyKey: 'stripe:evt_retry', actor: { principal: 'provider:stripe' } });
            const paidRetry = await t.call('POST', '/api/v1/me/vibes/buy', { token, body: buy });
            assert.deepStrictEqual([paidRetry.status, paidRetry.json.intent.status, paidRetry.json.checkout_url], [200, 'settled', null], paidRetry.text);

            // PayPal: closed, an approved order is never captured; one an earlier return captured is booked; unconfirmed says so.
            open(true);
            const payer = t.user(503, 'payer'), payerToken = t.network.signUser({ subject_id: payer.id });
            const pp = async (key) => { const r = await t.call('POST', '/api/v1/me/vibes/buy', { token: payerToken, body: { provider: 'paypal', vibes: 1000, idempotency_key: key } }); assert.strictEqual(r.status, 200, r.text); return r.json.intent; };
            const approved = await pp('paypal-closed-0001'), captured = await pp('paypal-closed-0002'), pending = await pp('paypal-closed-0003');
            const ref = async (i) => (await intents.find(t.db, i.id)).provider_ref;
            fake.orders.set(await ref(captured), { status: 'COMPLETED', purchase_units: [{ payments: { captures: [{ id: 'CAP-EARLIER', status: 'COMPLETED', custom_id: captured.id, amount: { currency_code: 'USD', value: (captured.amount_cents / 100).toFixed(2) } }] } }] });
            fake.orders.set(await ref(pending), { status: 'COMPLETED', purchase_units: [{ payments: { captures: [{ id: 'CAP-PENDING', status: 'PENDING', amount: { currency_code: 'USD', value: '1.00' } }] } }] });
            open(false);
            const go = (order) => fetch(`${t.base}/checkout/success?token=${order}`, { redirect: 'manual' });
            const no = await go(await ref(approved));
            assert.deepStrictEqual([no.status, await no.text()], [409, REFUSAL], 'approved, not captured: PayPal took nothing');
            const yes = await go(await ref(captured));
            assert.strictEqual(yes.status, 303, 'captured before: booked');
            assert.strictEqual((await intents.find(t.db, captured.id)).status, 'settled');
            const unsure = await t.call('POST', `/api/v1/intents/${pending.id}/capture`, { body: {} });
            assert.deepStrictEqual([unsure.status, unsure.json.code], [409, 'billing.payment_pending'], unsure.text);
            assert.strictEqual(paypalCalls(/\/capture$/).length, 0, 'nothing is captured while payments are closed');
            await t.assertReconciled('bound admission');

            // Vibes from Balance: a retry of a purchase already made is answered as made (its Balance was spent).
            open(true);
            const saver = t.user(505, 'saver'), saverToken = t.network.signUser({ subject_id: saver.id });
            const { post } = require('../server/ledger');
            const { entry } = require('../server/ops/common');
            const { A_INF } = require('../server/ops/credits');
            await post(t.ctx, { type: 'credit', idempotencyKey: 'fund-saver-balance', test: true, actor: { type: 'service', id: 'billing' }, toSubject: saver.id, provider: 'stripe',
                entries: [entry(A_INF.clearing('stripe'), -3000000000n), entry(A_INF.credit(saver.id, null), 3000000000n)], metadata: { credit: 'topup', amount_nano_usd: '3000000000' } });
            const conv = { vibes: 200, idempotency_key: 'from-balance-retry-1' };
            const made = await t.call('POST', '/api/me/vibes/from-balance', { token: saverToken, body: conv });
            assert.strictEqual(made.status, 201, made.text);
            open(false);
            const remade = await t.call('POST', '/api/me/vibes/from-balance', { token: saverToken, body: conv });
            assert.deepStrictEqual([remade.status, remade.json.replay, remade.json.purchase_id], [200, true, made.json.purchase_id], remade.text);
            const fresh = await t.call('POST', '/api/me/vibes/from-balance', { token: saverToken, body: { ...conv, idempotency_key: 'from-balance-retry-2' } });
            assert.deepStrictEqual([fresh.status, fresh.json.code, fresh.json.detail], [409, 'billing.payments_closed', REFUSAL], fresh.text);
        });

        await check('4. the paused status is data on every read and refusal Network and the Shared wallet relay', async () => {
            open(false);
            const closed = { open: false, ...WORDS };
            const reader = t.user(504, 'reader'), token = t.network.signUser({ subject_id: reader.id });
            const vibes = await t.call('GET', '/api/me/vibes', { token });
            assert.strictEqual(vibes.status, 200, vibes.text);
            assert.deepStrictEqual(vibes.json.payments, closed, 'the account menus and Network\u2019s wallet read it with the Vibes');
            const buy = await t.call('POST', '/api/v1/me/vibes/buy', { token, body: { provider: 'stripe', vibes: 1000, idempotency_key: 'shared-closed-0001' } });
            assert.deepStrictEqual([buy.status, buy.json.code, buy.json.details && buy.json.details.payments], [409, 'billing.payments_closed', closed], buy.text);
            const service = await t.call('POST', '/api/v1/intents', { body: { provider: 'stripe', kind: 'purchase', subject: reader, bits: 1000 } });
            assert.deepStrictEqual([service.status, service.json.details && service.json.details.payments], [409, closed], service.text);
            // Asked again and again, it stays the paused words, never "too many requests": a refusal costs no budget.
            for (let n = 0; n < 7; n++) {
                const w = await t.call('POST', '/api/v1/me/wallet/topups', { token, body: { provider: 'stripe', amount_cents: 1000, idempotency_key: `shared-again-${n}-0001` } });
                const s = await t.call('POST', '/api/v1/intents', { body: { provider: 'stripe', kind: 'purchase', subject: reader, bits: 1000 } });
                const m = await t.call('POST', '/api/me/credits/topups', { token, body: { provider: 'stripe', amount_cents: 1000 } });
                assert.deepStrictEqual([w.json.code, s.json.code, m.json.code], ['billing.payments_closed', 'billing.payments_closed', 'billing.payments_closed'], `try ${n + 1}: ${w.text} ${s.text} ${m.text}`);
            }
            open(true);
            assert.deepStrictEqual((await t.call('GET', '/api/me/vibes', { token })).json.payments, { open: true });
        });
    } finally { await t.close(); }
    done();
})();
