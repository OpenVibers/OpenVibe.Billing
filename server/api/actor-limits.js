'use strict';

/**
 * Per-person rate limits on the money-creating routes of /api/v1 (roadmap WS-R task 4;
 * openvibe-sdk/limits).
 *
 * Every /api/v1 caller is a first-party service (Live, Tips, VIP) acting for many people, so a limit is
 * never counted per service: it is counted per PERSON, the one the request names in its body (the buyer,
 * the payer, the creator), whichever service sends it. A refund counts against the payer of the transfer
 * it gives back. A request that names no valid person counts against its principal (it is then refused
 * 422 by the route anyway). Each limit sits after the capability and freeze checks (a request refused
 * while frozen is not counted) and before the idempotency store and any ledger work: a refusal stores
 * nothing, so a retry with the same Idempotency-Key after Retry-After is a fresh attempt. Past a limit:
 * 429 problem+json `rate_limited` with Retry-After, one log line and billing_rate_limited_total{limit,window}.
 * Counters live in this process: a restart forgets them. BILLING_LIMITS=off counts nobody (a rollback
 * lever, no deploy needed).
 *
 * Never limited: the provider webhooks (/webhooks/*: a refused receipt would be money received and not
 * credited), capturing an approved order (the person already paid; bounded by the intents they started),
 * cashout approve and deny, subscription cancel, the freeze, every admin route, the staff console,
 * balance and entitlement reads (hot paths the services call for every page and chat message),
 * /api/health, /api/ready, /release.json and /metrics.
 */
const { createActorLimiter, createValkeyLimitStore } = require('openvibe-sdk/limits');
const { ids } = require('openvibe-contracts');

/** Each budget per person: a minute, an hour. */
const BUDGETS = {
    // Starting a checkout (POST /intents) prices it and opens a provider checkout (Stripe, PayPal…).
    // Someone buying Vibes or subscribing starts one, and perhaps retries it once or twice; dozens are card
    // testing. Tips' supporters are also capped at 20 unpaid checkouts a day there.
    'billing.intent.create': { minute: 5, hour: 30 },
    // Starting a Balance top-up (POST /api/me/credits/topups) opens a provider checkout for real money; the same
    // budget as a purchase checkout, counted per signed-in person.
    'billing.credits.topup.create': { minute: 5, hour: 30 },
    // Moving Balance to a project (POST /api/me/balance/transfers) is a wallet write, not a checkout.
    'billing.balance.transfer': { minute: 10, hour: 100 },
    // Marking balances read (PUT /api/me/balances/read, ask 273) only stores a cursor: generous.
    'billing.balance.read-mark': { minute: 60, hour: 1200 },
    // Getting Vibes with Balance (POST /api/me/vibes/from-balance): a few buys at a time.
    'billing.vibes.from_balance': { minute: 5, hour: 30 },
    // Joining, changing or cancelling a membership (POST /api/me/membership…): a few at a time (12-08).
    'billing.membership.change': { minute: 5, hour: 30 },
    // A tip, donation or paid interaction from a person's credit: one a second at most, above Tips' own
    // 20 a minute per supporter, so no real supporter meets it.
    'billing.transfer.create': { minute: 60, hour: 1200 },
    // Giving a transfer back to its payer. There cannot be more refunds than the payer's transfers (60 a
    // minute, above), Live's media queue holds 3 requests per person by default, and a refund Live sees
    // refused stays unrefunded, so the streamer's refund button asks again.
    'billing.transfer.refund': { minute: 20, hour: 200 },
    // A payout request moves a creator's payable into escrow for staff to pay out: a creator asks now and
    // then (a replayed Idempotency-Key counts too).
    'billing.cashout.request': { minute: 3, hour: 10 },
    // Recycling payable into spendable credit: a creator's button, a few at a time.
    'billing.recycle': { minute: 10, hour: 60 },
    // A subscription period paid from credit: a person subscribes to a few channels at a time.
    'billing.subscription.create': { minute: 10, hour: 60 },
    // Vibes Pay (D12): an app creates charges and refunds them from its server; a person pays and cancels on the pay
    // sheet. The owner's billing.vibes limits (amount, daily spend, on/off) are separate and checked by ops/vibes.js.
    'billing.vibes.charge.create': { minute: 60, hour: 1200 },
    'billing.vibes.charge.refund': { minute: 20, hour: 200 },
    'billing.vibes.pay': { minute: 30, hour: 300 },
    'billing.vibes.cancel': { minute: 30, hour: 300 },
    'billing.vibes.sandbox.grant': { minute: 30, hour: 300 },
    'billing.vibes.webhook': { minute: 10, hour: 60 },
};

/** The bare usr_… id from a SubjectRef or a bare id, else null. */
function personOf(v) {
    const id = v && typeof v === 'object' ? v.id : v;
    return typeof id === 'string' && ids.isSubjectId('user', id) && (!v || typeof v !== 'object' || v.type === 'user') ? id : null;
}

/**
 * createActorLimits({ config, db, now, registry, log }) → { budget(name, personFrom), history, selfRead, payerOf }.
 * personFrom(req) names the person a request is counted against (or null: its principal).
 */
function createActorLimits({ config, db, now = () => Date.now(), registry = null, log = console, valkey = null }) {
    const refused = registry
        ? registry.counter({ name: 'billing_rate_limited_total', help: 'Requests refused 429 by a per-person limit, by limit name and window', labelNames: ['limit', 'window'] })
        : null;
    const enabled = config.actorLimits.enabled;

    const limiter = createActorLimiter({
        limits: { minute: config.actorLimits.minute, hour: config.actorLimits.hour },
        now,
        ...(valkey ? { store: createValkeyLimitStore(valkey) } : {}),
        actor(req) {
            if (!enabled) return null;
            const person = req.limitPerson;
            if (person) return `user:${person}`;
            return req.principal && req.principal.sub ? req.principal.sub : null;
        },
        onLimited(e) {
            // The actor is a subject id or a principal, never a token or an amount.
            log.warn(`[Billing] limit ${e.name}: ${e.actor} refused, over ${e.limit} per ${e.window}`);
            if (refused) refused.inc({ limit: e.name, window: e.window });
        },
    });

    /** The budget `name`, counted against personFrom(req). */
    function budget(name, personFrom) {
        const own = BUDGETS[name];
        if (!own) throw new Error(`limits: no budget named ${name}`);
        const limit = limiter(name, own);
        return async function billingActorLimit(req, res, next) {
            try { req.limitPerson = await personFrom(req); } catch { req.limitPerson = null; }
            return limit(req, res, next);
        };
    }

    /** A person's history (GET /transactions?subject=): BILLING_LIMITS_MINUTE / BILLING_LIMITS_HOUR, 120 and 3000. */
    const historyLimit = limiter('billing.history.read');
    function history(req, res, next) {
        req.limitPerson = personOf(req.query && req.query.subject);
        return historyLimit(req, res, next);
    }

    /**
     * A person reading their own money (GET /api/me/vibes, /balance, /credits, /activity, /balances/changes, /membership,
     * /vibes/charges: the navbar on every site, the purse and the wallet share it): 120 a minute, 3000 an hour, as a
     * history read. 30 a minute (12-09, UI note #280) was spent by one wallet load beside a few open tabs, and the wallet
     * read the 429 as "Opening soon".
     */
    const selfLimit = limiter('billing.vibes.self', { minute: 120, hour: 3000 });
    function selfRead(req, res, next) {
        req.limitPerson = personOf(req.person && req.person.subject);
        return selfLimit(req, res, next);
    }

    /** The payer of the transfer a refund gives back (one primary-key read), else null. */
    async function payerOf(req) {
        const row = await db.prepare('SELECT from_subject FROM transactions WHERE id = ?').get(String(req.params.id));
        return row ? personOf(row.from_subject) : null;
    }

    return { budget, history, selfRead, payerOf };
}

module.exports = { createActorLimits, personOf, BUDGETS };
