'use strict';

/**
 * /api/v1 — the operations API. Service tokens only (audience openvibe.billing); Live is the
 * first client. Every mutating call needs an Idempotency-Key — except POST /api/v1/usage,
 * which is keyed by the reading's own idempotency_key — and is refused with 503
 * billing.frozen while the economy is frozen (reads keep working).
 *
 * Amounts are integers: bits for Vibes (vibes-bits), cents for money (usd-cents). People are
 * Network SubjectRefs ({ type: 'user', id: 'usr_…' }); path parameters take the bare subject id.
 */
const express = require('express');
const { http, capabilities } = require('openvibe-contracts');
const { getTxn, present: presentTxn, balance, BillingError, money } = require('../ledger');
const { A, userSubject, positiveInt, isFrozen, fail } = require('../ops/common');
const { paymentsOpen, paymentsState, assertPaymentsOpen, refuseUnconfirmed, openHostedCheckout, captureOrder } = require('../ops/payments-open');
const { idempotent, replayOf } = require('./idempotency');
const { actorOf } = require('./auth');
const { personOf } = require('./actor-limits');
const purchases = require('../ops/purchases');
const transfers = require('../ops/transfers');
const cashouts = require('../ops/cashouts');
const subscriptions = require('../ops/subscriptions');
const { refundCreditPeriod } = require('../ops/reversals');
const intents = require('../ops/intents');
const admin = require('../ops/admin');
const providers = require('../providers');
const { reconcile } = require('../reconcile');
const external = require('../ops/external');
const usage = require('../ops/usage');
const promo = require('../ops/promo');
const rating = require('../ops/rating');
const priceBook = require('../ops/price-book');
const promotions = require('../ops/promotions');
const founders = require('../ops/founders');
const memberships = require('../ops/memberships');
const restreamPlaces = require('../ops/restream-places');
const tiers = require('../ops/tiers');
const { stats } = require('../ops/stats');
const vibes = require('../ops/vibes');

const CAP = {
    intent: 'billing.intent.create',
    transfer: 'billing.transfer.create',
    balance: 'billing.balance.read',
    cashoutRequest: 'billing.cashout.request',
    cashoutManage: 'billing.cashout.manage',
    subscription: 'billing.subscription.manage',
    entitlement: 'billing.entitlement.check',
    tier: 'billing.tier.manage',
    stats: 'billing.stats.read',
    admin: 'billing.ledger.admin',
    usage: 'billing.usage.record',
    vibesCharge: 'billing.vibes.charge',
    vibesRead: 'billing.vibes.read',
};

function v1Router({ ctx, auth, adapters, limits, subjectAssertion }) {
    const r = express.Router();
    const { db } = ctx;
    const idem = idempotent(db, ctx.now);
    const notFrozen = async (req, res, next) => (await isFrozen(db)
        ? http.sendProblem(res, 503, 'billing.frozen', { detail: 'the economy is frozen: writes are refused, reads are served', ctx: req.ov })
        : next());
    /**
     * A mutating route: capability → freeze → per-person limit (when given) → idempotency → handler.
     * A limit refusal reaches neither the idempotency store nor the ledger; a frozen refusal is not counted.
     */
    const write = (cap, handler, limit) => [auth.needs(cap), notFrozen, ...(limit ? [limit] : []), idem, wrap(handler)];
    const read = (cap, handler, limit) => [auth.needs(cap), ...(limit ? [limit] : []), wrap(handler)];
    /**
     * A route that takes real money: a write whose handler runs only while payments are open (ops/payments-open.js).
     * Closed, it is refused before the per-person limit (a refusal costs no budget, so a retry reads the paused words,
     * not "too many requests") and is not stored, so the key works once open. A replay of a call that already succeeded
     * is answered from its intent as it stands now, as the wallet does (ops/wallet-checkout.js): paid, the stored answer
     * with the intent settled and no checkout link; not confirmed, 409 billing.payments_closed with the intent. Never
     * "nothing was charged" for a checkout that may have been paid, and never its link again, so nobody pays while closed.
     */
    const taking = (cap, handler, limit) => {
        const [may, frozen, ...rest] = write(cap, handler, limit);
        const open = wrap(async (req, res, next) => {
            if (paymentsOpen(ctx)) return next();
            const prior = await replayOf(db, req);
            if (!prior) assertPaymentsOpen(ctx);
            const id = prior.body && prior.body.intent && prior.body.intent.id;
            const intent = id ? await intents.find(db, id) : null;
            if (!intent || intent.status !== 'settled') refuseUnconfirmed(ctx, intent);
            res.setHeader('Idempotent-Replayed', 'true');
            res.status(prior.status).json({ ...prior.body, intent: intents.present(intent), checkout_url: null, payments: paymentsState(ctx) });
        });
        return [may, frozen, open, ...rest];
    };
    // Who a money route is counted against (api/actor-limits.js): the person the body names.
    const person = (field) => (req) => personOf(req.body && req.body[field]);
    // The person a money route names must be the person the assertion names (plan H1: ADR-003, the
    // 2026-11-06 amendment). Without the module (an old caller) nothing is checked.
    const assertion = subjectAssertion || { person: async () => null };
    const txnOut = (t, extra = {}) => ({ transaction: presentTxn(t), ...extra });
    const pathSubject = (v) => userSubject(String(v), 'subject');

    // Public offers only: no customer, creator or ledger records.
    r.get('/plans', (req, res) => {
        res.set('Cache-Control', 'public, max-age=600');
        res.json({ ...require('../public-plans').publicPlans(ctx.rates, ctx.now()), payments: paymentsState(ctx) });
    });

    // Every price OpenVibe charges, with its history and the rule (the owner, 12-08: locked prices, shown openly).
    r.get('/prices', wrap(async (req, res) => {
        res.set('Cache-Control', 'public, max-age=300');
        res.json({ rule: priceBook.RULE, current: await priceBook.current(db, ctx.now()), history: await priceBook.history(db), promotions: await promotions.running(db, ctx.now()) });
    }));

    // ── Founders (the owner, 12-07): the first 100 streamers keep 100 % for a year ─────
    // OpenVibe.Live names who started streaming first; Billing holds the 100 seats and the year (ops/founders.js).
    r.post('/founders', ...write(CAP.subscription, async (req, res) => {
        const b = req.body || {};
        const out = await founders.grant(ctx, userSubject(b.subject, 'subject'), actorOf(req).principal);
        res.status(out.created ? 201 : 200).json(out);
    }));
    r.get('/founders/:subject', ...read([CAP.subscription, CAP.entitlement], async (req, res) => {
        const row = await founders.activeFounder(db, pathSubject(req.params.subject), ctx.now());
        res.json({ founder: founders.present(row), seats: await founders.counts(db) });
    }));

    // ── Memberships (the owner, 12-07 §10): Plus and Pro, paid in Vibes into OpenVibe's revenue ─────
    // A service acting for the person (the wallet on Network or Live) joins and cancels; every service reads the
    // 'membership' entitlement it already checks (GET /entitlements/:subject).
    r.post('/memberships', ...write(CAP.subscription, async (req, res) => {
        const b = req.body || {};
        const subject = userSubject(b.subject, 'subject');
        await assertion.person(req, subject);
        const out = await memberships.join(ctx, { subject, plan: String(b.plan || ''), idempotencyKey: req.idempotencyKey, actor: actorOf(req), site: typeof b.site === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(b.site) ? b.site : null });
        res.status(out.replay ? 200 : 201).json({ membership: out.membership, ...(out.txn ? txnOut(out.txn) : {}) });
    }, limits.budget('billing.subscription.create', person('subject'))));
    r.post('/memberships/cancel', ...write(CAP.subscription, async (req, res) => {
        const subject = userSubject((req.body || {}).subject, 'subject');
        await assertion.person(req, subject);
        res.json(await memberships.cancel(ctx, { subject }));
    }));
    r.get('/memberships/:subject', ...read([CAP.subscription, CAP.entitlement], async (req, res) => {
        const subject = pathSubject(req.params.subject);
        const prices = { plus: await memberships.priceCentsFor(db, subject, 'plus', ctx.now()).catch(() => null), pro: await memberships.priceCentsFor(db, subject, 'pro', ctx.now()).catch(() => null) };
        res.json({ membership: await memberships.of(db, subject, ctx.now()), prices_cents: prices });
    }));

    // ── More restream places (the owner, 12-07 §9): a monthly plan paid in Vibes into OpenVibe's revenue ─────
    // OpenVibe.Live quotes it on Go live and in its 402, and buys for the person the offer they approved; it reads the 'restream_places'
    // entitlement (scope = the places) with the rest (GET /entitlements/:subject). Off until switched on and priced.
    r.get('/restream-places/:subject', ...read([CAP.subscription, CAP.entitlement], async (req, res) => {
        const site = typeof req.query.site === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(req.query.site) ? req.query.site : null;
        res.json(await restreamPlaces.quote(ctx, pathSubject(req.params.subject), { site }));
    }));
    r.post('/restream-places', ...write(CAP.subscription, async (req, res) => {
        const b = req.body || {};
        const subject = userSubject(b.subject, 'subject');
        await assertion.person(req, subject);
        // offer: the quote's offer the person approved, sent back unchanged; Billing charges only that (ops/restream-places.js).
        const out = await restreamPlaces.join(ctx, { subject, offer: b.offer, idempotencyKey: req.idempotencyKey, actor: actorOf(req), site: typeof b.site === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(b.site) ? b.site : null });
        res.status(out.replay ? 200 : 201).json({ plan: out.plan, ...(out.txn ? txnOut(out.txn) : {}) });
    }, limits.budget('billing.subscription.create', person('subject'))));
    r.post('/restream-places/cancel', ...write(CAP.subscription, async (req, res) => {
        const subject = userSubject((req.body || {}).subject, 'subject');
        await assertion.person(req, subject);
        res.json(await restreamPlaces.cancel(ctx, { subject }));
    }));

    // ── Rates (public: prices the UI shows) ──────────────────
    r.get('/rates', wrap(async (req, res) => {
        const rt = ctx.rates;
        const seats = await founders.counts(db).catch(() => null);
        res.json({
            ...(seats ? { founders: seats } : {}),
            currency: 'vibes-bits', bits_per_usd: rt.bitsPerUsd, price_tiers: rt.priceTiers, min_purchase_bits: rt.minPurchaseBits, vibes_scale: rt.vibesScale,
            // Each pack the wallet offers (none below the smallest purchase): its Vibes as people read them (whole Vibes at
            // scale 0, Vibes v2), its price, the credit it holds and what else is in the price (shown as information,
            // never added: Vibes v2), any processor's fee still added at checkout (none in v2), and what the buyer pays.
            packages: [100, 500, 1000, 2500, 5000, 10000, 25000].filter((bits) => bits >= (rt.minPurchaseBits || 0)).map((bits) => {
                const price = rt.priceCents(bits); const fee = rt.processingFeeCents(price); const pp = rt.processingFeeCents(price, 'paypal'); const credit = rt.valueCents(bits);
                return { bits, vibes: bits / 10 ** (rt.vibesScale || 0), price_cents: price, credit_cents: credit, in_price_cents: Math.max(0, price - credit), processing_fee_cents: fee, total_cents: price + fee,
                    ...(pp !== fee ? { paypal_fee_cents: pp, paypal_total_cents: price + pp } : {}) }; }),
            // Vibes v2: Vibes never expire (the wallet's facts and the terms say so).
            expires: false,
            // What a creator keeps of a tip (the rest is OpenVibe's), and the processor's fee rule; the change to come, if any.
            tips: { creator_receives_pct: 100 - rt.creatorFeePct, openvibe_keeps_pct: rt.creatorFeePct },
            processing_fee: { pct: rt.processingFeePct, cents: rt.processingFeeFixedCents },
            ...(rt.paypalFeePct || rt.paypalFeeFixedCents ? { paypal_fee: { pct: rt.paypalFeePct, cents: rt.paypalFeeFixedCents, total_rounded_up_to_cents: rt.paypalRoundCents } } : {}),
            ...(rt.schedule && rt.schedule.next ? { next: { from: new Date(rt.schedule.from).toISOString(), price_tiers: rt.schedule.next.priceTiers, tips: { creator_receives_pct: 100 - rt.schedule.next.creatorFeePct }, subscription: { streamer_share_pct: rt.schedule.next.subSharePct }, processing_fee: { pct: rt.schedule.next.processingFeePct, cents: rt.schedule.next.processingFeeFixedCents } } } : {}),
            subscription: {
                price_cents: rt.subPriceCents, streamer_share_pct: rt.subSharePct, site_route_fee_pct: rt.siteRouteFeePct, period_days: rt.subPeriodDays,
                // Creators may price their own tiers (GET/PUT /api/v1/tiers); tier 1 without a price is price_cents.
                tiers: { min_price_cents: rt.tierMinCents, max_price_cents: rt.tierMaxCents, max_tiers: rt.maxTiers },
            },
            cashout: { min_bits: rt.minCashoutBits, escrow_days: rt.escrowDays },
            // Whether money is taken at all, with the words a selling screen shows while it is not (ops/payments-open.js).
            payments: paymentsState(ctx),
            providers: Object.fromEntries(Object.values(adapters).map((a) => [a.name, a.enabled && paymentsOpen(ctx)])),
        });
    }));

    // ── Checkout intents ─────────────────────────────────────
    r.post('/intents', ...taking(CAP.intent, async (req, res) => {
        const b = req.body || {};
        await assertion.person(req, b.subject ? userSubject(b.subject, 'subject') : null);
        const adapter = adapters[String(b.provider || '').toLowerCase()];
        if (!adapter) fail(422, 'billing.invalid_input', `unknown provider ${b.provider}`);
        if (!adapter.enabled) fail(409, 'billing.provider_disabled', `${adapter.name} is not enabled on Billing`);
        const intent = await intents.create(ctx, b);
        let checkoutUrl = null;
        if (adapter.createCheckout) {
            const name = intent.kind === 'purchase' ? `${intent.bits.toLocaleString('en-US')} Vibes` : 'Channel subscription (1 month)';
            try {
                // The one door to a provider's checkout: it reads the pause again as the provider is contacted.
                const out = await openHostedCheckout(ctx, adapter, intent, {
                    name, successUrl: b.success_url || `${ctx.config.baseUrl}/checkout/success`, cancelUrl: b.cancel_url || `${ctx.config.baseUrl}/checkout/cancel`,
                    ipnUrl: `${ctx.config.baseUrl}/webhooks/${adapter.name}`,
                });
                checkoutUrl = out.url || null;
            } catch (e) {
                if (e.code === 'billing.payments_closed') throw e;
                await intents.setStatus(ctx, intent.id, 'failed');
                fail(502, 'billing.provider_error', `${adapter.name}: ${e.message}`);
            }
        }
        res.status(201).json({ intent: intents.present(await intents.find(db, intent.id)), checkout_url: checkoutUrl });
    }, limits.budget('billing.intent.create', person('subject'))));
    r.get('/intents/:id', ...read(CAP.intent, async (req, res) => {
        const i = await intents.find(db, req.params.id);
        if (!i) fail(404, 'billing.intent_not_found', `no intent ${req.params.id}`);
        res.json({ intent: intents.present(i) });
    }));
    // Closed, an approved order is never captured; one an earlier call captured is still booked (captureOrder).
    r.post('/intents/:id/capture', ...write(CAP.intent, async (req, res) => {
        const i = await intents.find(db, req.params.id);
        if (!i) fail(404, 'billing.intent_not_found', `no intent ${req.params.id}`);
        const adapter = adapters[i.provider];
        if (!adapter || !adapter.capture || !adapter.enabled) fail(409, 'billing.provider_disabled', `${i.provider} has no enabled capture`);
        const plan = await captureOrder(ctx, adapter, i);
        const result = await money(db, async () => await providers.applyPlan(ctx, plan, { id: null }));
        res.json({ result, intent: intents.present(await intents.find(db, i.id)) });
    }));

    // ── Purchases: settle a provider receipt (operator/reconciler grade) ──
    // The operator settles a provider receipt: a staff action about a payment, not a service acting
    // for a person, so it carries no subject assertion.
    r.post('/purchases/settle', ...write(CAP.admin, async (req, res) => {
        const b = req.body || {};
        if (!b.provider || !b.provider_ref) fail(422, 'billing.invalid_input', 'provider and provider_ref (the provider payment id) are required');
        const out = await purchases.settle(ctx, {
            provider: String(b.provider).toLowerCase(), receiptRef: `${String(b.provider).toLowerCase()}:${b.provider_ref}`,
            subject: b.subject ? userSubject(b.subject) : null, paidCents: b.amount_cents, bits: b.bits, intentId: b.intent_id,
            test: !!b.test, idempotencyKey: req.idempotencyKey, actor: actorOf(req), traceId: req.ov.traceId,
        });
        res.status(out.replay ? 200 : 201).json(txnOut(out.txn, { duplicate_receipt: !!out.duplicateReceipt }));
    }));

    // ── Transfers (tips / donations / paid interactions) ─────
    r.post('/transfers', ...write(CAP.transfer, async (req, res) => {
        const b = req.body || {};
        await assertion.person(req, b.from ? userSubject(b.from, 'from') : null);
        const out = await transfers.create(ctx, {
            from: userSubject(b.from, 'from'), to: userSubject(b.to, 'to'), amount: b.amount, kind: b.kind, target: b.target,
            message: b.message, idempotencyKey: req.idempotencyKey, actor: actorOf(req), traceId: req.ov.traceId,
        });
        res.status(201).json(txnOut(out.txn, { balance: { credit: await balance(db, A.credit(out.txn.from_subject)) } }));
    }, limits.budget('billing.transfer.create', person('from'))));
    r.post('/transfers/:id/refund', ...write(CAP.transfer, async (req, res) => {
        const b = req.body || {};
        const out = await transfers.refund(ctx, { txnId: req.params.id, amount: b.amount, reason: b.reason, idempotencyKey: req.idempotencyKey, actor: actorOf(req) });
        res.status(201).json(txnOut(out.txn));
    }, limits.budget('billing.transfer.refund', limits.payerOf)));

    // ── Recycle: creator payable → own spendable credit ──────
    r.post('/recycle', ...write(CAP.cashoutRequest, async (req, res) => {
        const b = req.body || {};
        const subject = userSubject(b.subject);
        await assertion.person(req, subject);
        const out = await cashouts.recycle(ctx, { subject, amount: b.amount, idempotencyKey: req.idempotencyKey, actor: actorOf(req) });
        res.status(201).json(txnOut(out.txn, { balance: await balanceOf(subject) }));
    }, limits.budget('billing.recycle', person('subject'))));

    // ── Cashouts ─────────────────────────────────────────────
    r.post('/cashouts', ...write(CAP.cashoutRequest, async (req, res) => {
        const b = req.body || {};
        await assertion.person(req, b.subject ? userSubject(b.subject, 'subject') : null);
        const out = await cashouts.request(ctx, {
            subject: userSubject(b.subject), amount: b.amount, payout_method: b.payout_method,
            projectId: b.project_id, idempotencyKey: req.idempotencyKey, actor: actorOf(req),
        });
        res.status(201).json({ cashout: cashouts.present(out.cashout) });
    }, limits.budget('billing.cashout.request', person('subject'))));
    r.get('/cashouts', ...read(CAP.cashoutManage, async (req, res) => {
        await assertion.person(req, req.query.subject ? pathSubject(req.query.subject) : null);
        const list = await cashouts.list(db, { status: req.query.status, subject: req.query.subject, limit: Number(req.query.limit) || 100 });
        res.json({ cashouts: list.map(cashouts.present) });
    }));
    r.get('/cashouts/:id', ...read([CAP.cashoutManage, CAP.cashoutRequest], async (req, res) => {
        const c = await cashouts.find(db, req.params.id);
        if (!c) fail(404, 'billing.cashout_not_found', `no cashout ${req.params.id}`);
        await assertion.person(req, c.subject);
        res.json({ cashout: cashouts.present(c) });
    }));
    r.post('/cashouts/:id/approve', ...write(CAP.cashoutManage, async (req, res) => {
        const b = req.body || {};
        const out = await cashouts.approve(ctx, { id: req.params.id, payout_reference: b.payout_reference, payout_provider: b.payout_provider, idempotencyKey: req.idempotencyKey, actor: actorOf(req) });
        res.json({ cashout: cashouts.present(out.cashout) });
    }));
    r.post('/cashouts/:id/deny', ...write(CAP.cashoutManage, async (req, res) => {
        const out = await cashouts.deny(ctx, { id: req.params.id, reason: (req.body || {}).reason, idempotencyKey: req.idempotencyKey, actor: actorOf(req) });
        res.json({ cashout: cashouts.present(out.cashout) });
    }));

    // ── Subscriptions and entitlements ───────────────────────
    r.post('/subscriptions', ...write(CAP.subscription, async (req, res) => {
        const b = req.body || {};
        const source = b.source || 'credit';
        let receipt = null;
        if (source === 'receipt') {
            // Claiming money was received is operator grade; providers normally settle through webhooks.
            if (!capabilities.grants(req.principal.cap, CAP.admin)) {
                fail(403, 'capability.denied', `a receipt-paid subscription through the API needs ${CAP.admin}`);
            }
            const rc = b.receipt || {};
            if (!rc.provider || !rc.provider_ref) fail(422, 'billing.invalid_input', 'receipt.provider and receipt.provider_ref are required');
            const provider = String(rc.provider).toLowerCase();
            receipt = { provider, receiptRef: `${provider}:${rc.provider_ref}`, paidCents: rc.amount_cents, feeCents: rc.fee_cents, route: rc.route, providerRef: rc.subscription_ref || null, test: !!rc.test };
        }
        const subscriber = userSubject(b.subscriber, 'subscriber');
        await assertion.person(req, subscriber);
        const out = await subscriptions.pay(ctx, {
            subscriber, streamer: userSubject(b.streamer, 'streamer'), source,
            // A tier is priced by Billing (ops/tiers.js); an explicit price_cents only applies without one.
            tier: b.tier, priceCents: b.tier != null ? undefined : b.price_cents,
            autoRenew: b.auto_renew, receipt, idempotencyKey: req.idempotencyKey, actor: actorOf(req),
        });
        res.status(201).json({ subscription: subscriptions.present(out.subscription), entitlement: out.entitlement, transaction: presentTxn(out.txn) });
    }, limits.budget('billing.subscription.create', person('subscriber'))));
    // ── Network-wide counts with no person in them (ops/stats.js): a product's public stats ──
    r.get('/stats', ...read(CAP.stats, async (req, res) => {
        res.json(await stats(ctx, { days: req.query.days }));
    }));

    // ── Subscription tiers (ops/tiers.js): the creator's prices, set by the product that sells them ──
    // Anyone who may start a checkout may read what it costs; setting a price is billing.tier.manage.
    r.get('/tiers/:streamer', ...read([CAP.tier, CAP.intent, CAP.subscription], async (req, res) => {
        res.json(await tiers.list(ctx, pathSubject(req.params.streamer)));
    }));
    r.put('/tiers/:streamer/:tier', ...write(CAP.tier, async (req, res) => {
        const b = req.body || {};
        const tier = await tiers.set(ctx, { streamer: pathSubject(req.params.streamer), tier: req.params.tier, priceCents: b.price_cents, status: b.status, actor: actorOf(req) });
        res.json({ tier });
    }));
    r.get('/subscriptions', ...read([CAP.entitlement, CAP.subscription], async (req, res) => {
        await assertion.person(req, req.query.subscriber ? pathSubject(req.query.subscriber) : null);
        const list = await subscriptions.list(db, {
            subscriber: req.query.subscriber ? pathSubject(req.query.subscriber) : null,
            streamer: req.query.streamer ? pathSubject(req.query.streamer) : null,
            status: req.query.status || null,
        });
        res.json({ subscriptions: list.map(subscriptions.present) });
    }));
    r.get('/subscriptions/:id', ...read([CAP.entitlement, CAP.subscription], async (req, res) => {
        const s = await subscriptions.find(db, req.params.id);
        if (!s) fail(404, 'billing.subscription_not_found', `no subscription ${req.params.id}`);
        await assertion.person(req, s.subscriber);
        res.json({ subscription: subscriptions.present(s), entitlement: await subscriptions.entitlement(db, s.subscriber, s.streamer, ctx.now()) });
    }));
    r.post('/subscriptions/:id/cancel', ...write(CAP.subscription, async (req, res) => {
        const s = await subscriptions.find(db, req.params.id);
        if (s) await assertion.person(req, s.subscriber);
        const out = await subscriptions.cancel(ctx, { id: req.params.id, actor: actorOf(req) }, adapters);
        res.json({ subscription: subscriptions.present(out.subscription), provider_sync: out.provider_sync });
    }));
    // Staff refund of one period paid from credit (ops/reversals.js); a provider receipt is reversed by its provider event.
    r.post('/subscriptions/:id/refund', ...write(CAP.admin, async (req, res) => {
        const b = req.body || {};
        const out = await refundCreditPeriod(ctx, {
            subscriptionId: req.params.id, transactionId: b.transaction_id, periodEnd: b.period_end, reason: b.reason, idempotencyKey: req.idempotencyKey, actor: actorOf(req),
        });
        const s = await subscriptions.find(db, req.params.id);
        const state = { subscription: subscriptions.present(s), entitlement: await subscriptions.entitlement(db, s.subscriber, s.streamer, ctx.now()) };
        if (out.noop) return res.json({ transaction: null, noop: out.noop, reversed_by: out.reversedBy, ...state });
        res.status(201).json(txnOut(out.txn, state));
    }));
    r.get('/entitlements/:subject', ...read(CAP.entitlement, async (req, res) => {
        const subject = pathSubject(req.params.subject);
        await assertion.person(req, subject);
        if (req.query.streamer) return res.json(await subscriptions.entitlement(db, subject, pathSubject(req.query.streamer), ctx.now()));
        // A membership (12-08) is one more entitlement every service reads here: kind 'membership', scope = the plan.
        const member = await memberships.of(db, subject, ctx.now());
        const list = await subscriptions.activeEntitlements(db, subject, ctx.now());
        if (member) list.push({ subject: { type: 'user', id: subject }, kind: 'membership', scope: member.plan, active: true, expires_at: member.period_end, auto_renew: member.auto_renew });
        // More restream places: kind 'restream_places', scope = the places the plan brings.
        const places = await restreamPlaces.of(db, subject, ctx.now());
        if (places) list.push({ subject: { type: 'user', id: subject }, kind: restreamPlaces.KIND, scope: String(places.places), active: true, expires_at: places.period_end, auto_renew: places.auto_renew });
        return res.json({ subject: { type: 'user', id: subject }, entitlements: list });
    }));

    // ── Balances and history ─────────────────────────────────
    async function balanceOf(subject) {
        const credit = await balance(db, A.credit(subject));
        const payable = await balance(db, A.payable(subject));
        const pending = await balance(db, A.pending(subject));
        const promoBits = await promo.remaining(ctx, subject);
        return {
            subject: { type: 'user', id: subject }, currency: 'vibes-bits', credit, payable, pending_payouts: pending, promo_bits: promoBits,
            payable_value_cents: ctx.rates.valueCents(payable), bits_per_usd: ctx.rates.bitsPerUsd,
            // scale (D13, one currency): 2 at par, when 100 bits read 1.00 Vibes; services show bits / 10^scale.
            scale: ctx.rates.vibesScale,
        };
    }
    r.get('/balances/:subject', ...read(CAP.balance, async (req, res) => {
        const subject = pathSubject(req.params.subject);
        await assertion.person(req, subject);
        return res.json(await balanceOf(subject));
    }));

    r.get('/transactions', ...read(CAP.balance, async (req, res) => {
        const subject = req.query.subject ? pathSubject(req.query.subject) : null;
        if (!subject) fail(422, 'billing.invalid_input', 'subject is required');
        await assertion.person(req, subject);
        const limit = Math.min(200, positiveInt(req.query.limit || 50, 'limit'));
        let cur = null;
        if (req.query.cursor) {
            try { cur = JSON.parse(Buffer.from(String(req.query.cursor), 'base64url').toString('utf8')); } catch { fail(422, 'billing.invalid_input', 'bad cursor'); }
        }
        const rows = await db.prepare(`SELECT t.id, t.created_at FROM transactions t
            WHERE (t.from_subject = @s OR t.to_subject = @s OR t.id IN (SELECT e.txn_id FROM ledger_entries e JOIN accounts a ON a.id = e.account_id WHERE a.owner_subject = @s))
              AND (@c::text IS NULL OR t.created_at < @c::text OR (t.created_at = @c::text AND t.id < @i::text))
            ORDER BY t.created_at DESC, t.id DESC LIMIT @n`).all({ s: subject, c: cur ? cur[0] : null, i: cur ? cur[1] : null, n: limit + 1 });
        const page = rows.slice(0, limit);
        const next = rows.length > limit ? Buffer.from(JSON.stringify([page[page.length - 1].created_at, page[page.length - 1].id])).toString('base64url') : null;
        res.json({ transactions: (await Promise.all(page.map(async (x) => presentTxn(await getTxn(db, x.id))))), next_cursor: next });
    }, limits.history));
    r.get('/transactions/:id', ...read(CAP.balance, async (req, res) => {
        const t = await getTxn(db, req.params.id);
        if (!t) fail(404, 'billing.transaction_not_found', `no transaction ${req.params.id}`);
        await assertion.person(req, t.from_subject);
        const reversals = (await db.prepare('SELECT id FROM transactions WHERE reverses_txn = ? ORDER BY created_at').all(t.id)).map((x) => x.id);
        res.json({ transaction: presentTxn(t), reversed_by: reversals });
    }));

    // ── Usage readings (platform.usage-sample@1; ops/usage.js) ──
    // Stored and reported; never charged here (the rating sweep, ops/rating.js, charges later). Not a money movement, so accepted while frozen; idempotent by the
    // reading's own idempotency_key (no Idempotency-Key header): a replay is 200 with the stored row, a new one 201.
    r.post('/usage', auth.needs(CAP.usage), wrap(async (req, res) => {
        const b = req.body || {};
        // A reading names its subject in its own way (platform.usage-sample@1 allows any subject string, and a
        // project's own readings may use a project-local id). Only a canonical person subject (usr_…) can be
        // checked against an assertion, so only that one is.
        const readSubject = String(b.subject || '');
        await assertion.person(req, /^usr_[0-9A-HJKMNP-TV-Z]{26}$/.test(readSubject) ? readSubject : null);
        const out = await usage.record(ctx, req.body, { principal: req.principal.sub });
        if (out.replayed) res.setHeader('Idempotent-Replayed', 'true');
        res.status(out.replayed ? 200 : 201).json({ record: out.record });
    }));
    r.get('/usage', ...read(CAP.admin, async (req, res) => res.json(await usage.list(db, req.query))));

    // ── Vibes Pay (D12): a developer app sells an item for whole Vibes ──
    // The app authenticates with its own Network app token (billing.vibes.charge); the person pays on the pay sheet
    // through /api/me/vibes/charges/:id. A charge is idempotent on the app's reference, and only its own app may read
    // or refund it.
    const appWrite = (handler) => [auth.appOnly(CAP.vibesCharge), notFrozen,
        limits.budget('billing.vibes.charge.create', () => null), wrap(handler)];
    r.post('/vibes/charges', ...appWrite(async (req, res) => {
        const out = await vibes.createCharge(ctx, req.principal, req.body || {});
        res.status(out.replay ? 200 : 201).json(out.charge);
    }));
    r.get('/vibes/charges/:id', auth.appOnly(CAP.vibesCharge), wrap(async (req, res) => {
        res.json((await vibes.getChargeForApp(ctx, req.principal, req.params.id)).charge);
    }));
    r.post('/vibes/charges/:id/refund', auth.appOnly(CAP.vibesCharge), notFrozen,
        limits.budget('billing.vibes.charge.refund', () => null), wrap(async (req, res) => {
            const out = await vibes.refundCharge(ctx, req.principal, req.params.id, req.body || {});
            res.status(out.replay ? 200 : 201).json(out.charge);
        }));
    // The app's own test grant: sandbox Vibes for a person, never real ones.
    r.post('/vibes/sandbox/grants', auth.appOnly(CAP.vibesCharge), notFrozen,
        limits.budget('billing.vibes.sandbox.grant', () => null), wrap(async (req, res) => {
            res.status(201).json(await vibes.sandboxGrant(ctx, req.principal, req.body || {}));
        }));
    // The person who delegated this app reads their own Vibes (billing.vibes.read; no first-party route is widened).
    r.get('/vibes/me', auth.appOnly(CAP.vibesRead), wrap(async (req, res) => {
        res.json(await vibes.walletForApp(ctx, req.principal));
    }));
    // Webhook settings for the app's own charges. The secret is write-only: PUT answers it once when generated.
    r.get('/vibes/webhook', auth.appOnly(CAP.vibesCharge), wrap(async (req, res) => {
        const out = await ctx.vibesWebhooks.get(req.principal.appId);
        res.json({
            app_id: req.principal.appId, url: out.url, configured: Boolean(out.url && out.marker),
            secret_set: Boolean(out.marker), secret_hint: out.marker ? out.marker.hint : null,
            sealed: out.sealed, updated_at: out.marker ? out.marker.set_at : null,
        });
    }));
    r.put('/vibes/webhook', auth.appOnly(CAP.vibesCharge), notFrozen,
        limits.budget('billing.vibes.webhook', () => null), wrap(async (req, res) => {
            const b = req.body || {};
            const url = ctx.vibesWebhooks.safeUrl(b.url, ctx.config);
            res.json(await ctx.vibesWebhooks.configure(req.principal.appId, { url, secret: b.secret, rotate: b.rotate_secret === true }));
        }));
    r.delete('/vibes/webhook', auth.appOnly(CAP.vibesCharge), notFrozen,
        limits.budget('billing.vibes.webhook', () => null), wrap(async (req, res) => {
            res.json(await ctx.vibesWebhooks.remove(req.principal.appId));
        }));

    // ── Admin (billing.ledger.admin) ─────────────────────────
    r.get('/admin/freeze', ...read(CAP.admin, async (req, res) => res.json(await admin.freezeState(db))));
    r.post('/admin/freeze', auth.needs(CAP.admin), wrap(async (req, res) => {
        const b = req.body || {};
        if (typeof b.on !== 'boolean') fail(422, 'billing.invalid_input', 'on must be true or false');
        const state = await admin.setFreeze(ctx, { on: b.on, reason: b.reason, actor: actorOf(req) });
        // Deliveries stored while frozen are processed now, in arrival order.
        const drained = b.on ? null : await providers.processPending(ctx, adapters);
        res.json({ ...state, processed_after_unfreeze: drained });
    }));
    r.get('/admin/reconcile', ...read(CAP.admin, async (req, res) => {
        const report = await reconcile(ctx, { trigger: 'api' });
        res.status(200).json(report);
    }));
    // Stored runs (scheduled and on demand), newest first; ?failed=1 for failed runs only.
    r.get('/admin/reconciliations', ...read(CAP.admin, async (req, res) => {
        const limit = Math.min(200, positiveInt(req.query.limit || 20, 'limit'));
        const failed = req.query.failed === '1' || req.query.failed === 'true';
        const rows = await db.prepare(`SELECT id, started_at, finished_at, ok, report FROM reconciliation_runs ${failed ? 'WHERE ok = 0' : ''} ORDER BY finished_at DESC, id DESC LIMIT ?`).all(limit);
        res.json({
            runs: rows.map((r) => {
                const rep = JSON.parse(r.report);
                return { id: r.id, ok: !!r.ok, trigger: rep.trigger || null, started_at: r.started_at, finished_at: r.finished_at, failed_checks: rep.checks.filter((c) => !c.ok).map((c) => c.id) };
            }),
        });
    }));
    r.get('/admin/reconciliations/:id', ...read(CAP.admin, async (req, res) => {
        const row = req.params.id === 'latest'
            ? await db.prepare('SELECT report FROM reconciliation_runs ORDER BY finished_at DESC, id DESC LIMIT 1').get()
            : await db.prepare('SELECT report FROM reconciliation_runs WHERE id = ?').get(req.params.id);
        if (!row) fail(404, 'billing.reconciliation_not_found', `no reconciliation run ${req.params.id}`);
        res.json(JSON.parse(row.report));
    }));
    // Provider account → creator (who an EXTERNAL tip on that account belongs to).
    r.get('/admin/provider-accounts', ...read(CAP.admin, async (req, res) => {
        res.json({ accounts: await db.prepare('SELECT * FROM provider_accounts ORDER BY provider, username').all() });
    }));
    // Not a money movement: allowed while frozen (the cutover maps accounts with Billing frozen).
    r.post('/admin/provider-accounts', auth.needs(CAP.admin), idem, wrap(async (req, res) => {
        const b = req.body || {};
        const provider = String(b.provider || '').toLowerCase();
        if (!adapters[provider]) fail(422, 'billing.invalid_input', `provider must be one of ${Object.keys(adapters).join(', ')}`);
        const row = await external.mapAccount(ctx, { provider, username: b.username, accountId: b.account_id, subject: b.subject, source: 'admin' });
        res.status(201).json({ account: row });
    }));
    r.post('/admin/adjustments', ...write(CAP.admin, async (req, res) => {
        const b = req.body || {};
        const out = await admin.adjust(ctx, { from: b.from, to: b.to, amount: b.amount, reason: b.reason, relatesTo: b.relates_to, idempotencyKey: req.idempotencyKey, actor: actorOf(req) });
        res.status(201).json(txnOut(out.txn));
    }));
    // A staff grant of promo credit: an operator action, not a service acting for a person.
    r.post('/admin/promo/grant', ...write(CAP.admin, async (req, res) => {
        const b = req.body || {};
        const out = await promo.grant(ctx, { subject: b.subject, service: b.service, bits: b.bits, period: b.period, idempotencyKey: req.idempotencyKey, actor: actorOf(req) });
        res.status(201).json({ allowance: out.allowance, ...txnOut(out.txn) });
    }));
    // A price change: a new row of the price book, starting now or later (the past is never rewritten). Who joined
    // before it keeps the lower of the two (ops/price-book.js).
    r.post('/admin/prices', ...write(CAP.admin, async (req, res) => {
        res.status(201).json({ price: await priceBook.add(db, req.body, actorOf(req).principal || 'owner', ctx.now()) });
    }));
    // A promotion (ops/promotions.js): one item, per site, with an end; it lowers the person's price and is its own
    // receipt line. Ending one early keeps its row.
    r.post('/admin/promotions', ...write(CAP.admin, async (req, res) => {
        res.status(201).json({ promotion: await promotions.add(db, req.body, actorOf(req).principal || 'owner', ctx.now()) });
    }));
    r.post('/admin/promotions/:id/end', ...write(CAP.admin, async (req, res) => {
        res.json({ promotion: await promotions.end(db, req.params.id, ctx.now()) });
    }));
    // Usage rating (ops/rating.js): one pass now, the same as the background sweep; rating is idempotent per reading.
    r.post('/admin/rate', auth.needs(CAP.admin), notFrozen, wrap(async (req, res) => {
        const b = req.body || {};
        res.json(await rating.sweep(ctx, { batch: b.batch }));
    }));
    // Hard budgets on what a subject's metered usage may draw from their Vibes per window.
    r.get('/admin/budgets', ...read(CAP.admin, async (req, res) => {
        const subject = pathSubject(req.query.subject);
        const rows = await db.prepare('SELECT * FROM usage_budgets WHERE subject = ? ORDER BY service, window_start DESC').all(subject);
        res.json({ budgets: rows.map(rating.presentBudget) });
    }));
    r.post('/admin/budgets', ...write(CAP.admin, async (req, res) => {
        const b = req.body || {};
        res.status(201).json({ budget: await rating.setBudget(ctx, { subject: b.subject, service: b.service, period: b.period, budget_bits: b.budget_bits }) });
    }));
    r.get('/admin/provider-events', ...read(CAP.admin, async (req, res) => {
        const pending = req.query.pending === '1' || req.query.pending === 'true';
        const rows = (await db.prepare(`SELECT * FROM provider_events ${pending ? 'WHERE processed_at IS NULL' : ''} ORDER BY id DESC LIMIT 200`).all()).map(providers.parseRow);
        res.json({ events: rows.map(providers.present) });
    }));
    r.post('/admin/provider-events/:id/reprocess', auth.needs(CAP.admin), notFrozen, wrap(async (req, res) => {
        const row = await providers.reprocess(ctx, adapters, Number(req.params.id));
        res.json({ event: providers.present(row) });
    }));
    r.post('/admin/sweep', auth.needs(CAP.admin), notFrozen, wrap(async (req, res) => {
        // As on the renewal beat (server/renewal-beat.js): no renewal before the aliases of accounts erased before Billing
        // recorded them are known (ops/erased.js), so an alias nobody checked is never charged.
        try { await require('../ops/erased').backfillAliases(ctx); } catch (e) {
            fail(503, 'billing.erased_aliases_unchecked', `the accounts merged into erased ones could not be checked, so nothing renews yet: ${e && e.message ? e.message : 'error'}`);
        }
        res.json(await subscriptions.sweep(ctx));
    }));
    // Payments closed reaches the providers now, not at the next hourly beat (ops/payments-drain.js): open checkouts
    // withdrawn and Stripe's renewals paused, or, once open, those pauses lifted. No money moves; what it did is listed.
    r.post('/admin/payments/drain', auth.needs(CAP.admin), wrap(async (req, res) => {
        const drain = require('../ops/payments-drain');
        if (paymentsOpen(ctx) && await isFrozen(db)) fail(503, 'billing.frozen', 'the economy is frozen: the pauses are lifted after it');
        res.json({ result: await drain.reconcile(ctx, adapters), actions: await drain.status(ctx) });
    }));
    r.get('/admin/payments/drain', ...read(CAP.admin, async (req, res) => res.json({ payments: paymentsState(ctx), actions: await require('../ops/payments-drain').status(ctx) })));
    r.get('/admin/import-holds', ...read(CAP.admin, async (req, res) => res.json({ holds: await db.prepare('SELECT * FROM import_holds ORDER BY live_user_id').all() })));

    return r;
}

/** Async-safe handler: BillingError → problem+json; anything else → 500. */
function wrap(fn) {
    return async (req, res, next) => {
        try {
            const p = await fn(req, res, next);
            if (p && typeof p.catch === 'function') p.catch((e) => sendError(req, res, e));
        } catch (e) { sendError(req, res, e); }
    };
}

function sendError(req, res, e) {
    if (res.headersSent) return;
    if (e instanceof BillingError) {
        return http.sendProblem(res, e.status, e.code, { detail: e.detail || e.message, ctx: req.ov, extra: e.extra && e.status < 500 ? { details: e.extra } : undefined });
    }
    console.error('[Billing] unexpected error:', e);
    return http.sendProblem(res, 500, 'billing.internal', { detail: 'internal error', ctx: req.ov });
}

module.exports = { v1Router, wrap, sendError, CAP };
