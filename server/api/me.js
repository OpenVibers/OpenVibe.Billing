'use strict';

/**
 * The signed-in person's own wallet for every OpenVibe site: Vibes (T5) and Balance (D12). The shared navbar shows
 * Vibes next to OpenCoins; the wallet shows Balance, the projects the person administers, and the moves between them.
 *
 *   GET /api/me/vibes      Authorization: Bearer <the person's Network user JWT>
 *     → 200 { subject, currency: 'vibes-bits', credit, payable, bits_per_usd, scale } (scale 2 at par: 400 reads 4.00)
 *           credit: Vibes to spend; payable: Vibes received as a creator, to cash out
 *     → 409 billing.not_authoritative while OpenVibe.Live is still the ledger (BILLING_AUTHORITY unset): Billing's
 *           numbers are a shadow then, so the chip stays hidden rather than show them
 *     → 401 without a person's token (service, app, module and typed tokens are refused)
 *
 *   GET /api/me/balance    the person's Balance plus the Balance of every project they administer
 *   GET /api/me/credits    the same answer (the old wire path stays an alias)
 *   GET /api/me/activity   the person's own Balance and Vibes movements, newest first (before=<txn id>)
 *   GET /api/me/balances/changes?currency=vibes&since=<txn id>&limit=
 *     → 200 { currency, balance, moves, parts: { earned, spent, received, sent }, net, cursor, ... }:
 *           what changed in the person's Vibes since the cursor (or since they last looked:
 *           an omitted since falls back to their stored read state), oldest first
 *   PUT /api/me/balances/read { currency, cursor }
 *     → 200 { currency, read_cursor }: store "I looked" (monotonic: looking backwards is refused)
 *   POST /api/me/balance/transfers  { to_project_id, amount_nano_usd, idempotency_key }
 *   POST /api/me/vibes/from-balance { vibes, idempotency_key }
 *
 * CORS: OpenVibe's own sites only (exact https origins from the Contracts service manifests' domains, as Network does;
 * never a wildcard, so a tenant subdomain of a hosting product is never allowed), Authorization allowed, no cookies.
 * The answer is private and never cached.
 */
const express = require('express');
const contracts = require('openvibe-contracts');
const { validate } = contracts;
const { verifyUserToken } = require('openvibe-sdk/auth');
const { balance } = require('../ledger');
const { A } = require('../ops/common');
const topups = require('../ops/topups');
const balances = require('../ops/balance');
const vibesPay = require('../ops/vibes');
const memberships = require('../ops/memberships');
const activity = require('../ops/activity');
const { paymentsOpen, paymentsState, assertPaymentsOpen } = require('../ops/payments-open');
const gainLoss = require('../ops/balance-changes');

const HOST_RE = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
let origins = null;
function firstPartyOrigins() {
    if (origins) return origins;
    const out = new Set();
    for (const m of (contracts.services && contracts.services.manifests) || []) {
        for (const d of m.domains || []) {
            const host = String(d || '').trim().toLowerCase();
            if (HOST_RE.test(host)) { out.add(`https://${host}`); out.add(`https://www.${host}`); }
        }
    }
    origins = out;
    return out;
}

function meRouter({ ctx, config, keys, limits, adapters }) {
    const r = express.Router();
    const problem = (res, status, code, detail) => contracts.http.sendProblem(res, status, code, { detail });

    r.use((req, res, next) => {
        const origin = req.get('origin');
        res.set({ 'Cache-Control': 'private, no-store', Vary: 'Origin' });
        if (origin && firstPartyOrigins().has(origin)) {
            res.set({ 'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type', 'Access-Control-Allow-Methods': 'GET, POST, PUT', 'Access-Control-Max-Age': '600' });
        }
        if (req.method === 'OPTIONS') return res.status(204).end();
        return next();
    });

    async function person(req, res, next) {
        const header = String(req.get('authorization') || '');
        if (!header.startsWith('Bearer ')) return problem(res, 401, 'token.missing', 'sign in to see your wallet');
        try {
            const claims = await verifyUserToken(header.slice(7).trim(), { ...keys.verifyOptions, issuer: config.network.issuer, now: ctx.now() });
            const subject = claims.subject_id;
            if (typeof subject !== 'string' || !contracts.ids.isSubjectId('user', subject)) return problem(res, 401, 'token.invalid', 'this token names no person');
            req.person = { subject };
            return next();
        } catch (e) {
            if (e && e.code === 'token.unavailable') return problem(res, 503, 'auth.unavailable', 'the Network key is not loaded yet');
            return problem(res, 401, (e && e.code) || 'token.invalid', 'sign in again to see your wallet');
        }
    }

    r.get('/vibes', person, limits.selfRead, async (req, res) => {
        if (config.authority !== 'billing') return problem(res, 409, 'billing.not_authoritative', 'OpenVibe.Live keeps Vibes balances until the switch to OpenVibe.Billing');
        const s = req.person.subject;
        res.json({
            subject: { type: 'user', id: s }, currency: 'vibes-bits',
            credit: await balance(ctx.db, A.credit(s)), payable: await balance(ctx.db, A.payable(s)), bits_per_usd: ctx.rates.bitsPerUsd, scale: ctx.rates.vibesScale,
            // Whether Vibes can be bought now, with the words to show while not (ops/payments-open.js): the account menus
            // and Network's wallet say "not for sale yet" from this, not "unavailable".
            payments: paymentsState(ctx),
        });
    });

    // A signed-in person's Balance (D12): their own and every project they administer. Off with the ledger.
    const readBalance = async (req, res) => {
        if (!require('../ops/common').creditsOpenFor(config, req.person && req.person.subject)) return problem(res, 404, 'billing.not_enabled', 'Balance is not open yet');
        try {
            return res.json(await balances.readBalance(ctx, req.person.subject));
        } catch (e) {
            return failure(req, res, e, 'the project list is unavailable');
        }
    };
    r.get('/balance', person, limits.selfRead, readBalance);

    // The old wire path stays an alias of /api/me/balance. With ?project_id it answers that one project's statement,
    // as before, after Network confirms the person administers it.
    r.get('/credits', person, limits.selfRead, async (req, res) => {
        if (!require('../ops/common').creditsOpenFor(config, req.person && req.person.subject)) return problem(res, 404, 'billing.not_enabled', 'Balance is not open yet');
        if (req.query.project_id == null) return await readBalance(req, res);
        const projectId = String(req.query.project_id || '');
        if (!/^prj_[0-9A-HJKMNP-TV-Z]{26}$/.test(projectId)) return problem(res, 422, 'billing.invalid_input', 'project_id is a project id');
        try {
            await balances.assertProjectAdmin(ctx, req.person.subject, projectId);
            return res.json(await require('../ops/credits').statement(ctx, req.person.subject, projectId));
        } catch (e) {
            return failure(req, res, e, 'the project is unavailable');
        }
    });

    // The person's own movements over Balance and Vibes (D12, Network's /wallet). Their token, their accounts only.
    r.get('/activity', person, limits.selfRead, async (req, res) => {
        try {
            return res.json(await activity.activity(ctx, req.person.subject, { limit: req.query.limit, before: req.query.before }));
        } catch (e) {
            return failure(req, res, e, 'the activity is unavailable');
        }
    });

    // Ask 273: what changed in the person's balances since they last looked — the bar's gain or loss
    // with its reason, per currency, with the cursor and the person's own read state. Their token,
    // their accounts only: there is no subject parameter, so another person's balance is unreachable.
    r.get('/balances/changes', person, limits.selfRead, async (req, res) => {
        if (config.authority !== 'billing') return problem(res, 409, 'billing.not_authoritative', 'OpenVibe.Live keeps Vibes balances until the switch to OpenVibe.Billing');
        try {
            return res.json(await gainLoss.changes(ctx, req.person.subject, {
                currency: req.query.currency || 'vibes', since: req.query.since, limit: req.query.limit,
            }));
        } catch (e) {
            return failure(req, res, e, 'the balance changes are unavailable');
        }
    });

    r.put('/balances/read', express.json({ limit: '16kb' }), person,
        limits.budget('billing.balance.read-mark', (req) => req.person && req.person.subject), async (req, res) => {
            const body = req.body || {};
            try {
                return res.json(await gainLoss.markRead(ctx, req.person.subject, { currency: body.currency || 'vibes', cursor: body.cursor }));
            } catch (e) {
                return failure(req, res, e, 'the read state is unavailable');
            }
        });

    // Move money from the person's Balance to a project they administer (D12): atomic, idempotent, never below zero.
    r.post('/balance/transfers', express.json({ limit: '16kb' }), person, body('billing.balance-transfer-request@1'),
        limits.budget('billing.balance.transfer', (req) => req.person && req.person.subject), async (req, res) => {
            try {
                const body = req.body || {};
                const out = await balances.transfer(ctx, {
                    subject: req.person.subject, toProjectId: body.to_project_id,
                    amountNanoUsd: body.amount_nano_usd, idempotencyKey: body.idempotency_key,
                });
                return res.status(out.replay ? 200 : 201).json(out);
            } catch (e) {
                return failure(req, res, e, 'the transfer is unavailable');
            }
        });

    // Payments closed (ops/payments-open.js): a selling route is refused before the per-person limit, so a retry reads
    // the paused words, not "too many requests". `replay(req)` names a request already carried out: it goes on, and is
    // answered as it was.
    const paymentsGate = (replay) => async (req, res, next) => {
        try {
            if (!paymentsOpen(ctx) && !(replay && await replay(req))) assertPaymentsOpen(ctx);
            return next();
        } catch (e) {
            return failure(req, res, e, 'the payment is unavailable');
        }
    };

    // Get Vibes with Balance (D12): the pack value rate, exact to the nano-USD, minted as a pack is. Behind
    // billing.vibes.from_balance (danger, off by default).
    r.post('/vibes/from-balance', express.json({ limit: '16kb' }), person, body('billing.vibes-purchase-from-balance-request@1'),
        paymentsGate(async (req) => !!(await balances.madeBefore(ctx.db, req.person.subject, (req.body || {}).vibes, (req.body || {}).idempotency_key))),
        limits.budget('billing.vibes.from_balance', (req) => req.person && req.person.subject), async (req, res) => {
            try {
                const body = req.body || {};
                const out = await balances.buyVibes(ctx, { subject: req.person.subject, vibes: body.vibes, idempotencyKey: body.idempotency_key });
                return res.status(out.replay ? 200 : 201).json(out);
            } catch (e) {
                return failure(req, res, e, 'the purchase is unavailable');
            }
        });

    // ── Membership (12-08; the owner's 12-07 §10): what the wallet's Membership sheet reads and does ─────
    // The person's membership now, and both plans at their own price (locked like every price, ops/price-book.js).
    // Where a membership is joined from (a site name like live), for a promotion offered there; anything else is none.
    const siteOf = (v) => (typeof v === 'string' && /^[a-z][a-z0-9-]{0,39}$/.test(v) ? v : null);
    const PERKS = {
        // The monthly credit (ops/memberships.js grantCredit) is spent before your Vibes on every AI and compute hold, a
        // desktop on OpenVibe's machines too (10¢ an hour): Pro's $6 covers the 10 included desktop hours (plan §2.5).
        plus: ['100 GB of storage', 'Restream to 5 places', 'Your look: name colors, marks, 5 emote slots', 'AI credit every month ($2.50), for AI and desktops', 'A short name and your own address'],
        pro: ['Everything in Plus', '250 GB of storage', 'Restream to every place', 'Global emotes everyone can use', 'More AI credit ($6 a month): AI, and 10+ desktop hours', 'Open models at cost', 'Up to 10 own addresses'],
    };
    r.get('/membership', person, limits.selfRead, async (req, res) => {
        try {
            const s = req.person.subject;
            const now = ctx.now();
            const plans = [];
            for (const plan of memberships.PLANS) {
                const price = await memberships.priceFor(ctx.db, s, plan, now, { site: siteOf(req.query.site) }).catch(() => null);
                if (price) {
                    plans.push({
                        plan, price_cents: price.cents, vibes: ctx.rates.bitsForValueCents(price.cents) / 100, per: 'month', perks: PERKS[plan],
                        // A running promotion (ops/promotions.js): the price before it, and what it is and when it ends.
                        ...(price.promotion ? { full_price_cents: price.full_cents, promotion: { title: price.promotion.title, percent_off: price.promotion.percent_off, ends_at: price.promotion.ends_at } } : {}),
                    });
                }
            }
            return res.json({ membership: await memberships.of(ctx.db, s, now), plans, credit_bits: await balance(ctx.db, A.credit(s)),
                // The membership's AI credit left this period (nano-USD; 1.00 Vibes is $1), spent before your Vibes.
                ai_credit_left_nano: String(await require('../ops/credits').memberLeft(ctx.db, s)) });
        } catch (e) {
            return failure(req, res, e, 'the membership is unavailable');
        }
    });
    r.post('/membership', express.json({ limit: '16kb' }), person, limits.budget('billing.membership.change', (req) => req.person && req.person.subject), async (req, res) => {
        try {
            const b = req.body || {};
            const key = String(b.idempotency_key || '');
            if (!/^[A-Za-z0-9._:-]{8,128}$/.test(key)) return problem(res, 422, 'billing.invalid_input', 'idempotency_key is required (8-128 of A-Z a-z 0-9 . _ : -)');
            const out = await memberships.join(ctx, { subject: req.person.subject, plan: String(b.plan || ''), idempotencyKey: `me-membership:${req.person.subject}:${key}`, actor: { principal: req.person.subject }, site: siteOf(b.site) });
            return res.status(out.replay ? 200 : 201).json({ membership: out.membership });
        } catch (e) {
            return failure(req, res, e, 'the membership could not be started');
        }
    });
    r.post('/membership/cancel', express.json({ limit: '16kb' }), person, limits.budget('billing.membership.change', (req) => req.person && req.person.subject), async (req, res) => {
        try {
            return res.json(await memberships.cancel(ctx, { subject: req.person.subject }));
        } catch (e) {
            return failure(req, res, e, 'the membership could not be cancelled');
        }
    });

    // ── Vibes Pay (D12): the pay sheet's charge ───────────────
    // What the sheet shows: the app (name and icon from Network's registry, the id when it cannot be read), the item,
    // the price, the person's Vibes and whether they can pay now. Paying is atomic and once; a double pay is a replay
    // for the same person and 409 for anyone else. Cancelling a pending charge moves no money.
    r.get('/vibes/charges/:id', person, limits.selfRead, async (req, res) => {
        try {
            return res.json(await vibesPay.personCharge(ctx, req.person.subject, req.params.id));
        } catch (e) {
            return failure(req, res, e, 'the payment link is unavailable');
        }
    });

    r.post('/vibes/charges/:id/pay', express.json({ limit: '16kb' }), person,
        limits.budget('billing.vibes.pay', (req) => req.person && req.person.subject), async (req, res) => {
            try {
                const out = await vibesPay.payCharge(ctx, req.person.subject, req.params.id, req.body || {});
                return res.status(200).json({ charge: out.charge, vibes_credit: out.vibes_credit, replay: out.replay });
            } catch (e) {
                return failure(req, res, e, 'the payment could not be completed');
            }
        });

    r.post('/vibes/charges/:id/cancel', express.json({ limit: '16kb' }), person,
        limits.budget('billing.vibes.cancel', (req) => req.person && req.person.subject), async (req, res) => {
            try {
                const out = await vibesPay.cancelCharge(ctx, req.person.subject, req.params.id);
                return res.status(200).json({ charge: out.charge, replay: out.replay, ...(out.expired ? { expired: true } : {}) });
            } catch (e) {
                return failure(req, res, e, 'the payment could not be cancelled');
            }
        });

    // Start a Balance top-up (D9) with the person's own token: one of the owner's configured amounts, the owner's fee,
    // and the existing provider checkout. With the feature or its configuration off it refuses before any intent.
    r.post('/credits/topups', express.json({ limit: '16kb' }), person, paymentsGate(null),
        limits.budget('billing.credits.topup.create', (req) => req.person && req.person.subject), async (req, res) => {
            // Closed, paymentsGate answered first (billing.payments_closed with its words), not "Balance is not open".
            if (paymentsOpen(ctx) && !require('../ops/common').creditsOpenFor(config, req.person && req.person.subject)) return problem(res, 404, 'billing.not_enabled', 'Balance is not open yet');
            try {
                const out = await topups.startTopup(ctx, adapters, { ...(req.body || {}), subject: req.person.subject });
                return res.status(201).json(out);
            } catch (e) {
                if (e && e.status && e.code) {
                    return contracts.http.sendProblem(res, e.status, e.code, {
                        detail: e.detail || e.message, ctx: req.ov, extra: e.extra && e.status < 500 ? { details: e.extra } : undefined,
                    });
                }
                (ctx.log || console).error('[Billing] /api/me/credits/topups error:', e);
                return problem(res, 500, 'billing.internal', 'internal error');
            }
        });

    return r;
}

/** A D12 request body must be the contract's, before any money moves. */
function body(schemaId) {
    return (req, res, next) => {
        const v = validate(schemaId, req.body == null ? {} : req.body);
        if (v.valid) return next();
        const detail = v.errors.slice(0, 5).map((e) => `${e.path || '/'} ${e.message}`).join('; ');
        return contracts.http.sendProblem(res, 422, 'billing.invalid_request', { detail: `not a ${schemaId}: ${detail}`, ctx: req.ov });
    };
}

/** A route's failures as problems: an expected BillingError keeps its code; anything else is a 502 upstream. */
function failure(req, res, e, detail) {
    if (e && e.status && e.code) {
        return contracts.http.sendProblem(res, e.status, e.code, {
            detail: e.detail || e.message, ctx: req.ov, extra: e.extra && e.status < 500 ? { details: e.extra } : undefined,
        });
    }
    (req.app.locals && req.app.locals.ctx ? req.app.locals.ctx.log : console).error('[Billing] /api/me error:', e);
    return contracts.http.sendProblem(res, 502, 'billing.upstream_unavailable', { detail, ctx: req.ov });
}

module.exports = { meRouter, firstPartyOrigins };
