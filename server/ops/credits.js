'use strict';

/**
 * Balance: the prepaid USD balance for metered services (AI Exchange D12). All amounts are integer nano-USD (1e-9 USD),
 * represented as JS BigInt. A person's Balance is kind='usd_credit', currency='nano-usd', owner_subject='user:<usr_id>';
 * a project's Balance is the same kind and currency owned by 'project:<prj_id>'. Holds are reservations; settlement
 * moves the actual charge to platform_revenue:nano-usd and releases the unused reservation. Sandbox balances follow the
 * same split under usd_credit_sandbox and are only available when BILLING_CREDITS_SANDBOX=1.
 *
 * Nothing here goes through chargeFor or the Vibes bits ledger.
 */
const { ids } = require('openvibe-contracts');
const { enqueue } = require('../outbox');
const { post, balance, requireFunds, money, iso, prefixedId } = require('../ledger');
const { A, entry, fail, userSubject, positiveInt, text, isFrozen, MAX_RECEIPT_CENTS } = require('./common');
const { valuesFromEnv, parseAmounts } = require('../config-store');
const priceBook = require('./price-book');

const CURRENCY = 'nano-usd';
// D9: 1 cent = 10,000,000 nano-USD. The checkout top-up is priced in whole cents at the edge.
const NANO_PER_CENT = 10_000_000n;
const ACTOR = { type: 'service', id: 'billing' };
const ACTIVE_STATUSES = ['active', 'extended'];
const TERMINAL_STATUSES = ['settled', 'released', 'expired'];

/**
 * The owner's Balance top-up terms: the only reader of the amounts, the fee and the top-up switch.
 *
 * D11: they come from Billing's own config namespace `billing.credits`, through the store on ctx, so the
 * owner sets them from Network's AI tab and a change applies live. There is no default amount and no
 * default fee: with either unset or invalid the result is `configured: false` and the person's route
 * refuses (503 billing.topup_unconfigured). A context without a store (a unit test) reads the old env
 * names, which are also the namespace's x-env pins while they are set.
 *
 * Returns { enabled, amountsCents: number[], feeBps: number|null, configured, problem }.
 */
function topupTerms(ctx) {
    const values = ctx && ctx.configStore ? ctx.configStore.get() : valuesFromEnv(ctx && ctx.env);
    const problems = [];
    const enabled = values.topup === true;
    let amountsCents = [];
    const raw = values.topup_amounts_cents;
    if (raw == null || (Array.isArray(raw) && !raw.length)) {
        problems.push('topup_amounts_cents is not set');
    } else {
        const parsed = parseAmounts(raw);
        if (parsed.empty) problems.push('topup_amounts_cents is not set');
        else for (const s of parsed.invalid) problems.push(`topup_amounts_cents has an invalid amount "${s}"`);
        amountsCents = parsed.values;
    }
    let feeBps = null;
    const rawFee = values.topup_fee_bps == null ? '' : String(values.topup_fee_bps).trim();
    if (!rawFee) {
        problems.push('topup_fee_bps is not set');
    } else if (!/^[0-9]+$/.test(rawFee) || !Number.isSafeInteger(Number(rawFee)) || Number(rawFee) > 10_000) {
        problems.push(`topup_fee_bps must be an integer from 0 to 10000 (got "${rawFee}")`);
    } else {
        feeBps = Number(rawFee);
    }
    return { enabled, amountsCents, feeBps, configured: problems.length === 0, problem: problems.length ? problems.join('; ') : null };
}

/** The one owner format (D12): a person's Balance is user:<usr_id>; a project's is project:<prj_id>. */
const ownerOf = (subject, projectId) => (projectId ? `project:${projectId}` : `user:${subject}`);

const A_INF = {
    credit: (subject, projectId) => ({ kind: 'usd_credit', owner: ownerOf(subject, projectId), currency: CURRENCY }),
    // A person's or project's sandbox Balance (D10/D12): its own account, spent only by a hold marked sandbox, so a
    // grant never becomes spending power on real supply.
    sandboxCredit: (subject, projectId) => ({ kind: 'usd_credit_sandbox', owner: ownerOf(subject, projectId), currency: CURRENCY }),
    // The issuer the grants come from and sandbox charges return to (owner null).
    sandbox: () => ({ kind: 'usd_credit_sandbox', owner: null, currency: CURRENCY }),
    // A membership's AI credit (migration 0023): the member's own account, and the issuer it comes from (owner null).
    member: (subject) => ({ kind: 'usd_credit_member', owner: `user:${subject}`, currency: CURRENCY }),
    memberIssuer: () => ({ kind: 'usd_credit_member', owner: null, currency: CURRENCY }),
    revenue: () => ({ kind: 'platform_revenue', owner: null, currency: CURRENCY }),
    // A top-up's money arrives from the checkout provider in nano-USD (D9), not through the Vibes usd-cents clearing.
    clearing: (provider) => ({ kind: 'provider_clearing', owner: provider, currency: CURRENCY }),
    // The spent part of a refunded top-up: a debt of the person, reported by reconciliation, never written off.
    debt: () => ({ kind: 'credit_topup_debt', owner: null, currency: CURRENCY }),
};

const nano = (v, field) => {
    if (typeof v === 'bigint') {
        if (v < 0n) fail(422, 'billing.invalid_amount', `${field} must be non-negative`);
        return v;
    }
    if (typeof v === 'number') {
        if (!Number.isSafeInteger(v) || v < 0) fail(422, 'billing.invalid_amount', `${field} must be a safe integer`);
        return BigInt(v);
    }
    if (typeof v === 'string' && /^[0-9]+$/.test(v)) {
        return BigInt(v);
    }
    fail(422, 'billing.invalid_amount', `${field} must be integer nano-USD`);
};

const nanoNonNeg = nano;


// ── Vibes ARE the Balance (D13; the owner 12-04: "combine vibes with balance … 1-to-1 … $1 = 1.00 vibes", and 12-09:
// "account balance is called vibes basically, they're the same") ──
// A person has one money account: their Vibes (user_credit, bits; 1 bit = 1 cent of value, 100 bits = $1.00). Their
// nano-USD usd_credit is only the float a metered call (AI, Computer, GPU) is held from: a hold that needs more than
// the float has takes whole cents from their Vibes at par, and after a settle, a release or an expiry what the float
// holds free in whole cents goes back to their Vibes. Only the sub-cent remainder stays in the float, for the next
// call. Both moves are one 'credit' transaction through fx_conversion (bits and nano), checked by reconcile.js
// (fx.mirror: nano = -bits x 10,000,000). Projects and sandbox holds are untouched. BILLING_VIBES_FLOAT=0 turns it off.
const NANO_PER_BIT = 10_000_000n;
const memberCreditOn = (config) => !(config && config.credits && config.credits.memberCredit === false);

/** Grant a member's AI credit for a paid period (memberships.js), from the issuer. Idempotent by key. */
async function memberGrant(ctx, subjectId, nanoAmount, key, metadata = {}) {
    const n = BigInt(nanoAmount);
    if (n <= 0n) return null;
    const { txn } = await post(ctx, {
        type: 'credit', idempotencyKey: `credit:member-grant:${key}`, actor: ACTOR, fromSubject: null, toSubject: subjectId,
        entries: [entry(A_INF.memberIssuer(), -n), entry(A_INF.member(subjectId), n)],
        metadata: { credit: 'member_grant', nano_usd: String(n), ...metadata },
    });
    return txn;
}

/** What a member's credit has left, free of running holds, back to the issuer (the period ended). Idempotent by key. */
async function memberLapse(ctx, subjectId, key) {
    const row = await ctx.db.prepare(`SELECT id FROM accounts WHERE kind = 'usd_credit_member' AND owner_subject = ? AND currency = 'nano-usd'`).get(`user:${subjectId}`);
    if (!row) return 0n;
    const free = await available(ctx.db, row.id);
    if (free <= 0n) return 0n;
    await post(ctx, {
        type: 'credit', idempotencyKey: `credit:member-lapse:${key}`, actor: ACTOR, fromSubject: subjectId, toSubject: null,
        entries: [entry(A_INF.member(subjectId), -free), entry(A_INF.memberIssuer(), free)],
        metadata: { credit: 'member_lapse', nano_usd: String(free) },
    });
    return free;
}

/** A member's credit left now (free of running holds), nano-USD; 0 for anyone else. */
async function memberLeft(db, subjectId) {
    const row = await db.prepare(`SELECT id FROM accounts WHERE kind = 'usd_credit_member' AND owner_subject = ? AND currency = 'nano-usd'`).get(`user:${subjectId}`);
    if (!row) return 0n;
    const free = await available(db, row.id);
    return free > 0n ? free : 0n;
}
const fxNano = () => ({ kind: 'fx_conversion', owner: null, currency: CURRENCY });
const vibesFloatOn = (config) => !(config && config.credits && config.credits.vibesFloat === false);

/** Take whole cents from the person's Vibes into their float, enough to cover `shortNano`. → false when they lack it. */
async function fundFromVibes(ctx, subjectId, shortNano, key) {
    if (shortNano <= 0n) return true;
    const bits = (shortNano + NANO_PER_BIT - 1n) / NANO_PER_BIT;
    const have = await balance(ctx.db, A.credit(subjectId));
    if (BigInt(have) < bits) return false;
    const n = Number(bits);
    await post(ctx, {
        type: 'credit', idempotencyKey: `credit:vibes-fund:${key}`, actor: ACTOR, fromSubject: subjectId, toSubject: subjectId,
        entries: [entry(A.credit(subjectId), -n), entry(A.fxBits(), n), entry(fxNano(), -(bits * NANO_PER_BIT)), entry(A_INF.credit(subjectId, null), bits * NANO_PER_BIT)],
        metadata: { credit: 'vibes_fund', rates: { bits_per_usd: 100 }, bits: n, nano_usd: String(bits * NANO_PER_BIT) },
    });
    return true;
}

/** Give the float's free whole cents back to the person's Vibes (after a settle, a release or an expiry). */
async function sweepToVibes(ctx, subjectId, key) {
    const row = await ctx.db.prepare(`SELECT id FROM accounts WHERE kind = 'usd_credit' AND owner_subject = ? AND currency = 'nano-usd'`).get(`user:${subjectId}`);
    if (!row) return 0;
    const free = await available(ctx.db, row.id);
    const bits = free > 0n ? free / NANO_PER_BIT : 0n;
    if (bits <= 0n) return 0;
    const n = Number(bits);
    await post(ctx, {
        type: 'credit', idempotencyKey: `credit:vibes-sweep:${key}`, actor: ACTOR, fromSubject: subjectId, toSubject: subjectId,
        entries: [entry(A_INF.credit(subjectId, null), -(bits * NANO_PER_BIT)), entry(fxNano(), bits * NANO_PER_BIT), entry(A.fxBits(), -n), entry(A.credit(subjectId), n)],
        metadata: { credit: 'vibes_sweep', rates: { bits_per_usd: 100 }, bits: n, nano_usd: String(bits * NANO_PER_BIT) },
    });
    return n;
}

/** A personal, real hold's subject (the float applies to it), else null. */
const floatSubject = (config, hold) => (vibesFloatOn(config) && hold && !hold.project_id && (hold.subject_type || 'user') === 'user'
    && /^usr_/.test(String(hold.subject)) ? String(hold.subject) : null);

const APP_ID_RE = /^app_[0-9A-HJKMNP-TV-Z]{26}$/;
const PROJECT_ID_RE = /^prj_[0-9A-HJKMNP-TV-Z]{26}$/;

/** A hold's SubjectRef: a person, or (with a project) an app acting for that project. */
function parseSubject(v) {
    if (v && typeof v === 'object' && v.type === 'app') {
        if (typeof v.id !== 'string' || !APP_ID_RE.test(v.id)) fail(422, 'billing.invalid_subject', 'an app subject must be { type: "app", id: "app_…" }');
        return { type: 'app', id: v.id };
    }
    if (v && typeof v === 'object' && v.type === 'user') return { type: 'user', id: userSubject(v) };
    if (typeof v === 'string' && v.startsWith('user:')) return { type: 'user', id: v.slice(5) };
    return { type: 'user', id: userSubject(v) };
}

function assertEnabled(config, subject) {
    if (!require('./common').creditsOpenFor(config, subject)) fail(503, 'billing.not_enabled', 'BILLING_CREDITS is off');
}

function assertSandbox(config) {
    if (!config.credits || !config.credits.sandbox) fail(503, 'billing.sandbox_disabled', 'BILLING_CREDITS_SANDBOX is off');
}

async function assertNotFrozen(db) {
    if (await isFrozen(db)) fail(503, 'billing.frozen', 'the economy is frozen: inference writes are refused');
}

const KINDS = new Set(['usd_credit', 'usd_credit_sandbox', 'usd_credit_member']);

/**
 * The account row id for a (subject, project_id), selected FOR UPDATE. Creates the account and balance row if absent.
 * `kind` is usd_credit (real Balance) or usd_credit_sandbox (that person's sandbox credit for the project).
 */
async function lockAccount(db, subject, projectId, nowIso, kind = 'usd_credit') {
    if (!KINDS.has(kind)) throw new Error(`lockAccount: unknown kind ${kind}`);
    const owner = ownerOf(subject, projectId);
    let row = await db.prepare(`SELECT a.id FROM accounts a WHERE a.kind = ? AND a.owner_subject = ? AND a.currency = 'nano-usd'`).get(kind, owner);
    if (!row) {
        // Two first holds at once: one inserts, the other finds it (the account's unique key), never a 500.
        await db.prepare(`INSERT INTO accounts (kind, owner_subject, currency, created_at) VALUES (?, ?, 'nano-usd', ?)
            ON CONFLICT DO NOTHING`).run(kind, owner, nowIso);
        row = await db.prepare(`SELECT a.id FROM accounts a WHERE a.kind = ? AND a.owner_subject = ? AND a.currency = 'nano-usd'`).get(kind, owner);
        await db.prepare('INSERT INTO account_balances (account_id, balance, updated_at) VALUES (?, 0, ?) ON CONFLICT DO NOTHING').run(row.id, nowIso);
    }
    // Re-select FOR UPDATE to serialize concurrent holds on the same account.
    await db.prepare('SELECT 1 FROM accounts WHERE id = ? FOR UPDATE').get(row.id);
    return row.id;
}

/** Sum of active holds for an account. */
async function heldOnAccount(db, accountId) {
    const r = await db.prepare(`SELECT COALESCE(SUM(held_nano_usd), 0)::text AS held FROM credit_holds
        WHERE account_id = ? AND status IN ('active', 'extended')`).get(accountId);
    return BigInt(String(r.held));
}

/** Available balance = credit balance - active holds. */
async function available(db, accountId) {
    const row = await db.prepare(`SELECT b.balance::text AS balance FROM account_balances b WHERE b.account_id = ?`).get(accountId);
    const bal = BigInt(String(row.balance));
    return bal - await heldOnAccount(db, accountId);
}

function presentHold(row, availableAfter = null) {
    return {
        hold_id: row.id,
        subject: { type: row.subject_type || 'user', id: row.subject },
        project_id: row.project_id,
        credential_id: row.credential_id || null,
        service: row.service || 'ai',
        held_nano_usd: String(row.held_nano_usd),
        // What the account has left to hold after this one (null when not read with the hold).
        available_nano_usd: availableAfter == null ? null : String(availableAfter < 0n ? 0n : availableAfter),
        max_nano_usd: row.max_nano_usd == null ? null : String(row.max_nano_usd),
        rate_version: row.rate_version,
        request_fingerprint: row.request_fingerprint,
        lease_expires_at: row.lease_expires_at,
        status: row.status,
        created_at: row.created_at,
    };
}

function presentSettlement(row) {
    return {
        settlement_id: row.id,
        hold_id: row.hold_id,
        subject: { type: row.subject_type || 'user', id: row.subject },
        project_id: row.project_id,
        charge_nano_usd: String(row.charge_nano_usd),
        released_nano_usd: String(row.released_nano_usd),
        shortfall_nano_usd: String(row.shortfall_nano_usd == null ? 0 : row.shortfall_nano_usd),
        journal_id: row.journal_id,
        usage: row.usage,
        retail: row.retail,
        supply_cost_nano_usd: String(row.supply_cost_nano_usd),
        byok: !!row.byok,
        attempts: row.attempts,
        created_at: row.created_at,
    };
}

/**
 * Create or replay a hold. Idempotent by idempotency_key + request_fingerprint.
 * Returns { hold, replay }.
 */
async function createHold(ctx, input) {
    const { db, config } = ctx;
    assertEnabled(config, parseSubject(input && input.subject));
    await assertNotFrozen(db);
    const subject = parseSubject(input.subject);
    const projectId = text(input.project_id, 'project_id');
    if (projectId && !PROJECT_ID_RE.test(projectId)) fail(422, 'billing.invalid_input', 'project_id must be a project ULID');
    // A personal hold (no project) always spends the person's own Balance. A project hold spends the project's.
    if (!projectId && subject.type !== 'user') fail(422, 'billing.invalid_input', 'an app subject needs a project_id');
    const maxNano = nanoNonNeg(input.max_nano_usd, 'max_nano_usd');
    const rateVersion = text(input.rate_version, 'rate_version', 200) || fail(422, 'billing.invalid_input', 'rate_version is required');
    const fingerprint = text(input.request_fingerprint, 'request_fingerprint', 1024) || fail(422, 'billing.invalid_input', 'request_fingerprint is required');
    const idempotencyKey = text(input.idempotency_key, 'idempotency_key', 128) || fail(422, 'billing.invalid_input', 'idempotency_key is required');
    const credentialId = input.credential_id ? text(input.credential_id, 'credential_id') : null;
    // Which metered service spends the credit (D9): AI inference today; compute and others later.
    const service = String(input.service == null ? 'ai' : input.service);
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(service)) fail(422, 'billing.invalid_input', 'service is a lowercase service name (ai, run, ...)');
    // The OpenVibe service a person's yes paid for (contracts 0.462.0, AI's spend consents): their wallet line names it.
    const forService = input.for_service == null ? null : String(input.for_service);
    if (forService !== null && !/^[a-z][a-z0-9-]{0,39}$/.test(forService)) fail(422, 'billing.invalid_input', 'for_service is a lowercase service name (codes, actor, ...)');
    const leaseSeconds = Math.max(1, Math.min(config.credits.leaseSeconds || 300, 86400));
    // D10: a sandbox caller's hold draws on its sandbox credit only; a real hold never sees sandbox credit.
    const sandbox = input.sandbox === true;
    if (sandbox) assertSandbox(config);

    return await money(db, async () => {
        const now = ctx.now();
        const nowIso = iso(now);
        const existing = await db.prepare('SELECT * FROM credit_holds WHERE idempotency_key = ?').get(idempotencyKey);
        if (existing) {
            if (existing.request_fingerprint !== fingerprint) fail(409, 'billing.hold_key_reused', 'the same idempotency_key with a different fingerprint is already used');
            return { hold: presentHold(existing, await available(db, existing.account_id)), replay: true };
        }
        // A member's AI credit pays first (memberships, plan §A3): a personal, real hold is held from it when it covers the
        // whole hold; otherwise from the person's Vibes (the float below). It is never split across the two.
        let accountId = null;
        if (!sandbox && !projectId && subject.type === 'user' && memberCreditOn(config)) {
            const memberRow = await db.prepare(`SELECT id FROM accounts WHERE kind = 'usd_credit_member' AND owner_subject = ? AND currency = 'nano-usd'`).get(`user:${subject.id}`);
            if (memberRow) {
                const mid = await lockAccount(db, subject.id, null, nowIso, 'usd_credit_member');
                if (await available(db, mid) >= maxNano) accountId = mid;
            }
        }
        if (accountId == null) accountId = await lockAccount(db, subject.id, projectId, nowIso, sandbox ? 'usd_credit_sandbox' : 'usd_credit');
        const onMember = (await kindOf(db, accountId)) === 'usd_credit_member';
        // The same key at the same moment: the account lock serializes them, so the second sees the first's hold here.
        const raced = await db.prepare('SELECT * FROM credit_holds WHERE idempotency_key = ?').get(idempotencyKey);
        if (raced) {
            if (raced.request_fingerprint !== fingerprint) fail(409, 'billing.hold_key_reused', 'the same idempotency_key with a different fingerprint is already used');
            return { hold: presentHold(raced, await available(db, raced.account_id)), replay: true };
        }
        let avail = await available(db, accountId);
        const fromVibes = !onMember && !sandbox && !projectId && subject.type === 'user' && vibesFloatOn(config);
        if (avail < maxNano && fromVibes) {
            if (await fundFromVibes(ctx, subject.id, maxNano - avail, `hold:${idempotencyKey}`)) avail = await available(db, accountId);
        }
        if (avail < maxNano) {
            if (fromVibes) fail(402, 'billing.insufficient_funds', `not enough Vibes for this: it needs up to ${maxNano} nano-USD and ${avail} is free`, { available: String(avail), required: String(maxNano) });
            fail(402, 'billing.insufficient_funds', `insufficient ${sandbox ? 'sandbox ' : ''}Balance: ${avail} < ${maxNano} nano-USD`, { available: String(avail), required: String(maxNano) });
        }

        const holdId = prefixedId('hld', now);
        const leaseExpires = iso(now + leaseSeconds * 1000);
        const row = await db.prepare(`INSERT INTO credit_holds
            (id, idempotency_key, subject, subject_type, project_id, credential_id, service, for_service, account_id, held_nano_usd, max_nano_usd, rate_version, request_fingerprint, lease_expires_at, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::timestamptz, 'active', ?::timestamptz, ?::timestamptz) RETURNING *`).get(
            holdId, idempotencyKey, subject.id, subject.type, projectId, credentialId, service, forService, accountId, maxNano, maxNano, rateVersion, fingerprint, leaseExpires, nowIso, nowIso);
        return { hold: presentHold(row, avail - maxNano), replay: false };
    });
}

/**
 * Extend an active hold. Grows held_nano_usd by add_nano_usd; answers 402 if the account has no room.
 */
async function extendHold(ctx, input) {
    const { db, config } = ctx;
    assertEnabled(config);
    await assertNotFrozen(db);
    const holdId = text(input.hold_id, 'hold_id', 100) || fail(422, 'billing.invalid_input', 'hold_id is required');
    const addNano = nanoNonNeg(input.add_nano_usd, 'add_nano_usd');

    return await money(db, async () => {
        const now = ctx.now();
        const nowIso = iso(now);
        const hold = await db.prepare('SELECT * FROM credit_holds WHERE id = ? FOR UPDATE').get(holdId);
        if (!hold) fail(404, 'billing.hold_not_found', `no hold ${holdId}`);
        // Past its lease but not yet swept, a hold still counts against the balance, so it may still grow: the sweeper alone
        // decides expiry (a settle that arrives late must not lose billable usage).
        if (TERMINAL_STATUSES.includes(hold.status)) fail(409, 'billing.hold_terminal', `hold ${holdId} is already ${hold.status}`);

        await db.prepare('SELECT 1 FROM accounts WHERE id = ? FOR UPDATE').get(hold.account_id);
        let avail = await available(db, hold.account_id);
        // A longer call takes the extra from the person's Vibes (D13), like the hold did.
        const vibesOwner = (await kindOf(db, hold.account_id)) === 'usd_credit' ? floatSubject(config, hold) : null;
        if (avail < addNano && vibesOwner && await fundFromVibes(ctx, vibesOwner, addNano - avail, `extend:${holdId}:${String(hold.held_nano_usd)}`)) {
            avail = await available(db, hold.account_id);
        }
        if (avail < addNano) fail(402, 'billing.insufficient_funds', `cannot extend hold: ${avail} < ${addNano} nano-USD available`, { available: String(avail), required: String(addNano) });

        const newHeld = BigInt(String(hold.held_nano_usd)) + addNano;
        const row = await db.prepare(`UPDATE credit_holds SET held_nano_usd = ?, max_nano_usd = ?, status = 'extended', lease_expires_at = GREATEST(lease_expires_at, ?::timestamptz), updated_at = ?::timestamptz WHERE id = ? RETURNING *`).get(
            newHeld, newHeld, iso(now + 60 * 1000), nowIso, holdId);
        return { hold: presentHold(row) };
    });
}

/** Compute retail charge from usage and rate (ceil once per component). */
function computeCharge(usage, retail) {
    const perM = retail.nano_usd_per_m;
    const components = [
        [BigInt(usage.input_tokens || 0), nano(perM.input, 'retail.nano_usd_per_m.input')],
        [BigInt(usage.cached_read_tokens || 0), nano(perM.cached_read, 'retail.nano_usd_per_m.cached_read')],
        [BigInt(usage.cache_write_tokens || 0), nano(perM.cache_write, 'retail.nano_usd_per_m.cache_write')],
        [BigInt(usage.output_tokens || 0), nano(perM.output, 'retail.nano_usd_per_m.output')],
    ];
    let charge = 0n;
    for (const [tokens, rate] of components) {
        if (tokens === 0n || rate === 0n) continue;
        // ceil(tokens * rate / 1_000_000)
        const num = tokens * rate;
        const div = num / 1_000_000n;
        charge += (num % 1_000_000n === 0n ? div : div + 1n);
    }
    charge += nano(retail.per_request_nano_usd, 'retail.per_request_nano_usd');
    return charge;
}

// A rented GPU (OpenVibe.AI's own endpoints hold and settle at rate gpu-second@1) is what it cost plus the person's
// ai.gpu margin in the price book (the owner, 12-08: cost +5 %, locked prices). The caller works the charge out; Billing
// checks it against the cost it is told and the person's own margin, so no setting elsewhere can charge more.
// Only with config.credits.gpuMarginCap (BILLING_GPU_MARGIN_CAP, off by default): until OpenVibe.AI records the charge
// the receipt confirms, a capped charge would leave AI showing more than was collected.
const GPU_RATE = /^gpu-second@/;
const GPU_ITEM = 'ai.gpu';
const gpuCapOn = (config) => !!(config && config.credits && config.credits.gpuMarginCap === true);
// How long a deferred GPU settle keeps its hold past now, at least: longer than OpenVibe.AI's longest wait between two
// retries of a queued settle (5 minutes, server/credit-settlements.js), so the sweep cannot expire the hold, and with
// it the rent, while the caller is still retrying the same key. If the caller stops, the hold expires an hour later.
const GPU_DEFER_MS = 60 * 60_000;

/** Whether the GPU cap applies to this settle: switched on, and the hold or the card is a GPU rent. */
function gpuCapped(config, hold, retail) {
    return gpuCapOn(config) && (GPU_RATE.test(String(hold.rate_version || '')) || GPU_RATE.test(String(retail.version || '')));
}

/**
 * The most a GPU settle may charge ({ item, percent, max }), or { unknown } when it cannot be known yet. A measured cost
 * of zero is a maximum of zero. A cost that is not stated (null) or a margin the book does not give is unknown: the
 * settle answers a retryable 503 (settleHold) and the hold stays open, so the caller's retry with the same key settles
 * it once the cost or margin is known. It is never charged as asked, never capped at zero and never refused for good.
 */
async function gpuCeiling(db, hold, supplyCost, nowMs) {
    if (supplyCost == null) return { unknown: ['billing.gpu_cost_unknown', 'a GPU rent is settled against its measured supply cost; none was given, so the hold stays open: retry with the same key once it is measured'] };
    const percent = await priceBook.marginFor(db, hold.subject, GPU_ITEM, nowMs);
    if (percent == null) return { unknown: ['billing.gpu_margin_unknown', 'the price book gives no ai.gpu margin for this person now, so the hold stays open: retry with the same key'] };
    const p = BigInt(Math.trunc(percent));
    // Rounded up to the nano, as the caller rounds it (OpenVibe.AI server/gpu/money.js withMarkup).
    return { item: GPU_ITEM, percent: Number(p), max: (supplyCost * (100n + p) + 99n) / 100n };
}

/**
 * Settle a hold. Idempotent by idempotency_key. Charges the computed retail amount, releases the rest. With the GPU cap
 * on, a GPU rent's charge is never more than its cost plus the person's ai.gpu margin (gpuCeiling above). The receipt's
 * charge_nano_usd is what was actually collected and shortfall_nano_usd what is still owed, both after the cap; a
 * replay with the same key returns that same receipt. Returns { settlement, replay }.
 */
async function settleHold(ctx, input) {
    const { db, config } = ctx;
    assertEnabled(config);
    await assertNotFrozen(db);
    const holdId = text(input.hold_id, 'hold_id', 100) || fail(422, 'billing.invalid_input', 'hold_id is required');
    const idempotencyKey = text(input.idempotency_key, 'idempotency_key', 128) || fail(422, 'billing.invalid_input', 'idempotency_key is required');
    const usage = input.usage || {};
    const retail = input.retail || {};
    const byok = !!input.byok;
    // A cost that is not stated stays unknown (null) for the GPU ceiling; everywhere else it counts as 0, as before. The
    // mounted route states supply_cost_unstated when the body left it out (server/api/internal.js): there, only a GPU
    // rent under the cap may leave it out, and only to be told to retry.
    const unstated = input.supply_cost_unstated === true;
    // With the cap off nothing changes: the contract's 422, whatever the hold is.
    if (unstated && !gpuCapOn(config)) fail(422, 'billing.invalid_request', 'supply_cost_nano_usd is required');
    const statedCost = input.supply_cost_nano_usd == null || input.supply_cost_nano_usd === '' ? null : nano(input.supply_cost_nano_usd, 'supply_cost_nano_usd');
    const supplyCost = statedCost == null ? 0n : statedCost;
    const attempts = Array.isArray(input.attempts) ? input.attempts : [];

    const tokenOk = (v) => Number.isSafeInteger(v) && v >= 0;
    if (!tokenOk(usage.input_tokens) || !tokenOk(usage.cached_read_tokens) || !tokenOk(usage.cache_write_tokens) || !tokenOk(usage.output_tokens)) {
        fail(422, 'billing.invalid_input', 'usage must have non-negative integer token counts');
    }
    if (!retail.version || typeof retail.nano_usd_per_m !== 'object' || typeof retail.per_request_nano_usd === 'undefined') {
        fail(422, 'billing.invalid_input', 'retail must have version, nano_usd_per_m and per_request_nano_usd');
    }

    const asked = byok ? 0n : computeCharge(usage, retail);

    const out = await money(db, async () => {
        const now = ctx.now();
        const nowIso = iso(now);

        const replayOf = (row) => {
            // A key names one settlement of one hold: the same key for another hold is a conflict, never its answer.
            if (row.hold_id !== holdId) fail(409, 'billing.settle_key_reused', 'this idempotency_key already settled another hold');
            return { settlement: presentSettlement(row), replay: true };
        };
        const existing = await db.prepare('SELECT * FROM credit_settlements WHERE idempotency_key = ?').get(idempotencyKey);
        if (existing) return replayOf(existing);

        const hold = await db.prepare('SELECT * FROM credit_holds WHERE id = ? FOR UPDATE').get(holdId);
        if (!hold) fail(404, 'billing.hold_not_found', `no hold ${holdId}`);
        // Two settles at once with one key: the hold lock serializes them; the second sees the first's settlement.
        const raced = await db.prepare('SELECT * FROM credit_settlements WHERE idempotency_key = ?').get(idempotencyKey);
        if (raced) return replayOf(raced);
        if (TERMINAL_STATUSES.includes(hold.status)) fail(409, 'billing.hold_terminal', `hold ${holdId} is already ${hold.status}`);

        const capped = gpuCapped(config, hold, retail);
        if (unstated && !capped) fail(422, 'billing.invalid_request', 'supply_cost_nano_usd is required');
        // An unknown cost is deferred even when nothing is asked: the receipt never records an unmeasured cost as zero.
        const ceiling = capped && (asked > 0n || statedCost == null) ? await gpuCeiling(db, hold, statedCost, now) : null;
        if (ceiling && ceiling.unknown) {
            // Nothing moves and the key stays free: only the hold's lease is pushed past the caller's next retry, so the
            // sweep cannot turn a retryable unknown into an expired hold (a terminal 409, nothing ever collected).
            await db.prepare(`UPDATE credit_holds SET lease_expires_at = GREATEST(lease_expires_at, ?::timestamptz), updated_at = ?::timestamptz WHERE id = ?`)
                .run(iso(now + Math.max(GPU_DEFER_MS, (config.credits.leaseSeconds || 300) * 1000)), nowIso, holdId);
            return { deferred: ceiling.unknown };
        }
        const charge = ceiling && asked > ceiling.max ? ceiling.max : asked;
        await db.prepare('SELECT 1 FROM accounts WHERE id = ? FOR UPDATE').get(hold.account_id);
        const held = BigInt(String(hold.held_nano_usd));
        // Usage beyond the hold (a stream longer than its estimate that was not extended) is taken from what the account
        // still has, never below zero; what cannot be collected is recorded as a shortfall for reconciliation, so
        // billable usage is never silently lost and the balance never goes negative.
        let collected = charge;
        let shortfall = 0n;
        const vibesOwner = (await kindOf(db, hold.account_id)) === 'usd_credit' ? floatSubject(config, hold) : null;
        if (charge > held && vibesOwner) {
            // Usage past the hold comes from the person's Vibes first (D13), before anything counts as a shortfall.
            const free = await available(db, hold.account_id);
            if (charge - held > free) await fundFromVibes(ctx, vibesOwner, charge - held - free, `settle:${idempotencyKey}`);
        }
        if (charge > held) {
            const room = held + await available(db, hold.account_id);   // the account's other room (this hold excluded)
            if (charge > room) { collected = room; shortfall = charge - room; }
        }
        const released = collected >= held ? 0n : held - collected;

        const heldKind = await kindOf(db, hold.account_id);
        const sandbox = heldKind === 'usd_credit_sandbox';
        const member = heldKind === 'usd_credit_member';
        const { txn } = await post(ctx, {
            type: 'credit', idempotencyKey: `credit:settle:${idempotencyKey}`, actor: input.actor || ACTOR,
            fromSubject: hold.subject, toSubject: null, ...(sandbox ? { test: true } : {}),
            // A member's credit goes back to its issuer when spent (it is OpenVibe's gift, never revenue or Vibes).
            entries: sandbox
                ? [entry(A_INF.sandboxCredit(hold.subject, hold.project_id), -collected), entry(A_INF.sandbox(), collected)]
                : member
                    ? [entry(A_INF.member(hold.subject), -collected), entry(A_INF.memberIssuer(), collected)]
                    : [entry(A_INF.credit(hold.subject, hold.project_id), -collected), entry(A_INF.revenue(), collected)],
            metadata: {
                credit: 'settle', hold_id: holdId, project_id: hold.project_id, credential_id: hold.credential_id,
                usage, retail, byok, supply_cost_nano_usd: String(supplyCost), attempts, released_nano_usd: String(released),
                charge_nano_usd: String(charge), shortfall_nano_usd: String(shortfall),
                ...(ceiling ? { margin: { item: ceiling.item, percent: ceiling.percent, max_nano_usd: String(ceiling.max), asked_nano_usd: String(asked), capped: charge < asked } } : {}),
            },
        });

        await db.prepare(`UPDATE credit_holds SET status = 'settled', held_nano_usd = 0, updated_at = ?::timestamptz WHERE id = ?`).run(nowIso, holdId);
        // What the float holds free in whole cents goes back to the person's Vibes (D13).
        if (vibesOwner) await sweepToVibes(ctx, vibesOwner, `settle:${idempotencyKey}`);
        const row = await db.prepare(`INSERT INTO credit_settlements
            (id, hold_id, idempotency_key, subject, subject_type, project_id, account_id, charge_nano_usd, released_nano_usd, shortfall_nano_usd, journal_id, usage, retail, supply_cost_nano_usd, byok, attempts, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?::jsonb, ?::jsonb, ?, ?, ?::jsonb, ?::timestamptz) RETURNING *`).get(
            prefixedId('stl', now), holdId, idempotencyKey, hold.subject, hold.subject_type || 'user', hold.project_id, hold.account_id,
            collected, released, shortfall, txn.id, JSON.stringify(usage), JSON.stringify(retail), supplyCost, byok, JSON.stringify(attempts), nowIso);
        // billing.credit.settled@1, in the same transaction: for aggregates only (no subject, project or account).
        const answered = attempts.filter((a) => a && !a.error_code).pop() || attempts[attempts.length - 1] || null;
        await enqueue(ctx, {
            event_type: 'billing.credit.settled', subject: { type: 'credit-settlement', id: row.id },
            payload: {
                settlement_id: row.id, hold_id: holdId, service: hold.service || 'ai', settled_at: nowIso,
                deployment_id: answered && answered.deployment_id ? String(answered.deployment_id) : null,
                provider_access: answered && answered.provider_access ? answered.provider_access : null,
                rate_version: String(retail.version),
                usage: { input_tokens: usage.input_tokens, cached_read_tokens: usage.cached_read_tokens, cache_write_tokens: usage.cache_write_tokens, output_tokens: usage.output_tokens },
                charge_nano_usd: String(collected), supply_cost_nano_usd: String(supplyCost), shortfall_nano_usd: String(shortfall),
                released_nano_usd: String(released), byok, sandbox,
            },
        });
        return { settlement: presentSettlement(row), replay: false };
    });
    // Thrown after the commit, so the lease above holds: 503 is the answer OpenVibe.AI queues and retries with the same
    // key, never the 409/422 it files as decided.
    if (out.deferred) fail(503, out.deferred[0], out.deferred[1]);
    return out;
}

/**
 * Release a hold with nothing charged. Idempotent: a replay returns the same result.
 */
async function releaseHold(ctx, input) {
    const { db, config } = ctx;
    assertEnabled(config);
    await assertNotFrozen(db);
    const holdId = text(input.hold_id, 'hold_id', 100) || fail(422, 'billing.invalid_input', 'hold_id is required');

    return await money(db, async () => {
        const now = ctx.now();
        const nowIso = iso(now);
        const hold = await db.prepare('SELECT * FROM credit_holds WHERE id = ? FOR UPDATE').get(holdId);
        if (!hold) fail(404, 'billing.hold_not_found', `no hold ${holdId}`);
        if (hold.status === 'released') return { hold_id: holdId, released_nano_usd: String(hold.max_nano_usd) };
        if (hold.status === 'settled') fail(409, 'billing.hold_terminal', `hold ${holdId} is already settled`);
        if (TERMINAL_STATUSES.includes(hold.status)) fail(409, 'billing.hold_terminal', `hold ${holdId} is already ${hold.status}`);

        const released = BigInt(String(hold.held_nano_usd));
        await db.prepare(`UPDATE credit_holds SET status = 'released', held_nano_usd = 0, updated_at = ?::timestamptz WHERE id = ?`).run(nowIso, holdId);
        const vibesOwner = (await kindOf(db, hold.account_id)) === 'usd_credit' ? floatSubject(config, hold) : null;
        if (vibesOwner) await sweepToVibes(ctx, vibesOwner, `release:${holdId}`);
        return { hold_id: holdId, released_nano_usd: String(released) };
    });
}

/**
 * Release holds whose lease has expired. Called by the scheduled sweeper.
 */
async function sweepExpired(ctx) {
    const { db, config } = ctx;
    if (!require('./common').creditsOpenFor(config)) return { released: 0 };
    if (await isFrozen(db)) return { released: 0, frozen: true };
    const nowIso = iso(ctx.now());
    const due = await db.prepare(`SELECT id, subject, subject_type, project_id, account_id FROM credit_holds WHERE status IN ('active', 'extended') AND lease_expires_at <= ?::timestamptz ORDER BY lease_expires_at, id FOR UPDATE`).all(nowIso);
    let released = 0;
    for (const h of due) {
        await db.prepare(`UPDATE credit_holds SET status = 'expired', held_nano_usd = 0, updated_at = ?::timestamptz WHERE id = ? AND status IN ('active', 'extended')`).run(nowIso, h.id);
        released++;
        const vibesOwner = (await kindOf(db, h.account_id)) === 'usd_credit' ? floatSubject(config, h) : null;
        if (vibesOwner) await money(db, async () => { await sweepToVibes(ctx, vibesOwner, `expired:${h.id}`); });
    }
    return { released };
}

/**
 * Sandbox grant: add synthetic inference credit to an account. Only when BILLING_CREDITS_SANDBOX=1.
 */
async function sandboxGrant(ctx, input) {
    const { db, config } = ctx;
    assertEnabled(config, parseSubject(input && input.subject));
    assertSandbox(config);
    await assertNotFrozen(db);
    const subject = parseSubject(input.subject);
    const projectId = text(input.project_id, 'project_id');
    if (projectId && !PROJECT_ID_RE.test(projectId)) fail(422, 'billing.invalid_input', 'project_id must be a project ULID');
    // A personal hold (no project) always spends the person's own Balance. A project hold spends the project's.
    if (!projectId && subject.type !== 'user') fail(422, 'billing.invalid_input', 'an app subject needs a project_id');
    const amount = nanoNonNeg(input.amount_nano_usd, 'amount_nano_usd');
    if (amount === 0n) fail(422, 'billing.invalid_amount', 'amount_nano_usd must be positive');
    const reason = text(input.reason, 'reason', 500) || 'sandbox grant';

    return await money(db, async () => {
        const now = ctx.now();
        const nowIso = iso(now);
        const accountId = await lockAccount(db, subject.id, projectId, nowIso, 'usd_credit_sandbox');
        const grantId = prefixedId('igr', now);
        const { txn } = await post(ctx, {
            type: 'credit', idempotencyKey: `credit:sandbox:${grantId}`, actor: input.actor || ACTOR, toSubject: subject.id,
            test: true,
            entries: [entry(A_INF.sandbox(), -amount), entry(A_INF.sandboxCredit(subject.id, projectId), amount)],
            metadata: { credit: 'sandbox_grant', grant_id: grantId, project_id: projectId, reason, amount_nano_usd: String(amount) },
        });
        await db.prepare(`INSERT INTO credit_sandbox_grants (id, subject, project_id, account_id, amount_nano_usd, journal_id, reason, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?::timestamptz)`).run(grantId, subject.id, projectId, accountId, amount, txn.id, reason, nowIso);
        return { grant_id: grantId, amount_nano_usd: String(amount), balance_nano_usd: String(await balance(db, A_INF.sandboxCredit(subject.id, projectId))) };
    });
}

/**
 * A person's Balance statement (GET /api/me/credits): the balance, what is held now, what is available, the last 50
 * top-ups beside the last 50 charges (no prompt or answer is ever here: only counts, prices and ids). With a
 * projectId it reads that project's Balance instead of the person's. A top-up's reversal shows what was clawed back
 * and what remains a debt.
 */
async function statement(ctx, subject, projectId = null, { limit = 50 } = {}) {
    const { db, config } = ctx;
    assertEnabled(config, subject);
    const owner = ownerOf(subject, projectId);
    const acct = await db.prepare(`SELECT a.id, b.balance::text AS balance FROM accounts a JOIN account_balances b ON b.account_id = a.id
        WHERE a.kind = 'usd_credit' AND a.owner_subject = ? AND a.currency = 'nano-usd'`).get(owner);
    // Sandbox credit is shown apart (D10): it never pays for a real request, so it is never part of the balance.
    const box = await db.prepare(`SELECT a.id, b.balance::text AS balance FROM accounts a JOIN account_balances b ON b.account_id = a.id
        WHERE a.kind = 'usd_credit_sandbox' AND a.owner_subject = ? AND a.currency = 'nano-usd'`).get(owner);
    let sandbox = null;
    if (box) {
        const boxHeld = await heldOnAccount(db, box.id);
        const boxBal = BigInt(String(box.balance));
        sandbox = { balance_nano_usd: String(boxBal), held_nano_usd: String(boxHeld), available_nano_usd: String(boxBal - boxHeld < 0n ? 0n : boxBal - boxHeld) };
    }
    const ownerRef = projectId ? { type: 'project', id: projectId } : { type: 'user', id: subject };
    if (!acct) return { owner: ownerRef, project_id: projectId || null, balance_nano_usd: '0', held_nano_usd: '0', available_nano_usd: '0', sandbox, topups: [], charges: [] };
    const held = await heldOnAccount(db, acct.id);
    const rows = await db.prepare(`SELECT s.*, h.service FROM credit_settlements s JOIN credit_holds h ON h.id = s.hold_id
        WHERE s.account_id = ? ORDER BY s.created_at DESC, s.id DESC LIMIT ?`).all(acct.id, Math.max(1, Math.min(200, limit)));
    const tops = await db.prepare(`SELECT t.id, t.created_at, t.provider, t.receipt_ref, t.metadata FROM transactions t
        WHERE json_extract(t.metadata, '$.credit') = 'topup'
          AND EXISTS (SELECT 1 FROM ledger_entries e WHERE e.txn_id = t.id AND e.account_id = ?)
        ORDER BY t.created_at DESC, t.id DESC LIMIT ?`).all(acct.id, Math.max(1, Math.min(200, limit)));
    const topIds = tops.map((r) => r.id);
    const revs = topIds.length ? await db.prepare(`SELECT r.reverses_txn, r.type, r.created_at,
            json_extract(r.metadata, '$.cents') AS cents, json_extract(r.metadata, '$.clawed_nano_usd') AS clawed,
            json_extract(r.metadata, '$.debt_nano_usd') AS debt
        FROM transactions r WHERE r.reverses_txn IN (${topIds.map(() => '?').join(',')}) ORDER BY r.created_at, r.id`).all(...topIds) : [];
    const reversed = new Map();
    for (const r of revs) {
        const o = reversed.get(r.reverses_txn) || { cents: 0, clawed: 0n, debt: 0n };
        o.cents += Number(r.cents || 0);
        o.clawed += BigInt(r.clawed || 0);
        o.debt += BigInt(r.debt || 0);
        reversed.set(r.reverses_txn, o);
    }
    const bal = BigInt(String(acct.balance));
    return {
        owner: ownerRef,
        project_id: projectId || null,
        balance_nano_usd: String(bal), held_nano_usd: String(held), available_nano_usd: String(bal - held < 0n ? 0n : bal - held),
        sandbox,
        topups: tops.map((r) => {
            const m = parseJson(r.metadata);
            const rev = reversed.get(r.id) || { cents: 0, clawed: 0n, debt: 0n };
            const paid = Number(m.paid_cents || 0);
            return {
                at: r.created_at, transaction_id: r.id, provider: r.provider, receipt_ref: r.receipt_ref || null,
                amount_nano_usd: String(m.amount_nano_usd || '0'), fee_nano_usd: String(m.fee_nano_usd || '0'),
                paid_cents: paid, fee_bps: Number(m.fee_bps || 0),
                reversed_cents: rev.cents, refunded_nano_usd: String(rev.clawed), debt_nano_usd: String(rev.debt),
                status: rev.cents <= 0 ? 'settled' : (rev.cents >= paid ? (rev.debt > 0n ? 'refunded_with_debt' : 'refunded') : 'partially_refunded'),
            };
        }),
        charges: rows.map((r) => {
            const attempts = Array.isArray(r.attempts) ? r.attempts : [];
            const last = attempts.length ? attempts[attempts.length - 1] : null;
            return {
                at: r.created_at, settlement_id: r.id, service: r.service || 'ai', model: modelOfAttempt(last),
                charge_nano_usd: String(r.charge_nano_usd), shortfall_nano_usd: String(r.shortfall_nano_usd || 0), byok: !!r.byok,
                usage: r.usage, rate_version: r.retail && r.retail.version ? String(r.retail.version) : null,
            };
        }),
    };
}

/** JSON from a text column, never a throw. */
function parseJson(v) {
    if (v == null) return {};
    if (typeof v === 'object') return v;
    try { return JSON.parse(v) || {}; } catch { return {}; }
}

/** The model of a settle attempt: the contract's deployment_id is "<provider>:<model>" (AI's form). */
function modelOfAttempt(a) {
    if (!a || typeof a.deployment_id !== 'string') return null;
    const i = a.deployment_id.indexOf(':');
    const model = i >= 0 ? a.deployment_id.slice(i + 1) : '';
    return model ? model.slice(0, 160) : null;
}

/** An account's kind (usd_credit or usd_credit_sandbox for a hold's account). */
async function kindOf(db, accountId) {
    const row = await db.prepare('SELECT kind FROM accounts WHERE id = ?').get(accountId);
    return row ? row.kind : null;
}

/** Read a hold by id. */
async function findHold(db, id) {
    const row = await db.prepare('SELECT * FROM credit_holds WHERE id = ?').get(id);
    return row ? presentHold(row) : null;
}

/** Read a settlement by hold id or id. */
async function findSettlement(db, { holdId, id } = {}) {
    const row = holdId
        ? await db.prepare('SELECT * FROM credit_settlements WHERE hold_id = ?').get(holdId)
        : await db.prepare('SELECT * FROM credit_settlements WHERE id = ?').get(id);
    return row ? presentSettlement(row) : null;
}

module.exports = {
    fundFromVibes, vibesFloatOn,
    memberGrant, memberLapse, memberLeft,
    createHold, extendHold, settleHold, releaseHold, sweepExpired, sandboxGrant, statement,
    findHold, findSettlement, computeCharge, available, topupTerms, A_INF, CURRENCY, NANO_PER_CENT,
    ownerOf, parseSubject, PROJECT_ID_RE, nano, heldOnAccount,
};
