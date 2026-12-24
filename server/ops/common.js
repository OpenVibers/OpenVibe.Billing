'use strict';

/**
 * Shared pieces of every money operation: account names, input checks, the freeze guard and
 * the "money arrived from a provider" entry shape.
 */
const { validate } = require('openvibe-contracts');
const { BillingError } = require('../ledger');

const BITS = 'vibes-bits';
const CENTS = 'usd-cents';
// The largest single provider receipt Billing accepts ($1,000,000). Anything above is refused
// (a provider event is then rejected and listed for review), never booked.
const MAX_RECEIPT_CENTS = 100_000_000;

/** Account addresses. owner is a subject id, a provider slug, 'hold:live:<id>' or null (platform). */
const A = {
    credit: (s) => ({ kind: 'user_credit', owner: s, currency: BITS }),
    // Free allowance (ops/promo.js): never spendable as credit, never MONEY; it moves only to and from promoReserve.
    promo: (s) => ({ kind: 'promo_credit', owner: s, currency: BITS }),
    promoReserve: () => ({ kind: 'promo_reserve', owner: null, currency: BITS }),
    payable: (s) => ({ kind: 'creator_payable', owner: s, currency: BITS }),
    // D12 Vibes Pay: a project's received Vibes wait here until its owner cashes them out through the existing
    // cashout path. A separate kind from creator_payable because the owner is a project, not a person: a personal
    // cashout, account export or tip-refund must never see a project's money.
    projectPayable: (projectId) => ({ kind: 'project_payable', owner: `project:${projectId}`, currency: BITS }),
    // Sandbox Vibes (D12): the app's test pocket for a person, the app's test project wallet, and the issuer the
    // grants come from. All three are test-only and never mixed with the real kinds above.
    vibesSandbox: (appId, subject) => ({ kind: 'vibes_credit_sandbox', owner: `sandbox:${appId}:user:${subject}`, currency: BITS }),
    projectPayableSandbox: (appId, projectId) => ({ kind: 'project_payable_sandbox', owner: `sandbox:${appId}:project:${projectId}`, currency: BITS }),
    vibesSandboxIssuer: () => ({ kind: 'vibes_sandbox', owner: null, currency: BITS }),
    pending: (s) => ({ kind: 'payouts_pending', owner: s, currency: BITS }),
    clearing: (provider) => ({ kind: 'provider_clearing', owner: provider, currency: CENTS }),
    revenue: (currency) => ({ kind: 'platform_revenue', owner: null, currency }),
    refunds: () => ({ kind: 'refunds', owner: null, currency: CENTS }),
    loss: () => ({ kind: 'chargeback_loss', owner: null, currency: CENTS }),
    fxBits: () => ({ kind: 'fx_conversion', owner: null, currency: BITS }),
    fxCents: () => ({ kind: 'fx_conversion', owner: null, currency: CENTS }),
    importAdj: (currency) => ({ kind: 'import_adjustment', owner: null, currency }),
};
const entry = (account, amount) => ({ ...account, amount });

/**
 * Money received through `provider` (paidCents) that becomes `bits` in `target`; whatever the
 * payment exceeds the bits' value by is platform revenue. Balanced per currency:
 *   usd-cents:  clearing −paid, revenue +(paid − value), fx +value
 *   vibes-bits: fx −bits, target +bits
 */
function receiptEntries(rates, { provider, paidCents, bits, target }) {
    const value = rates.valueCents(bits);
    const revenue = paidCents - value;
    if (revenue < 0) throw new BillingError(422, 'billing.overcredit', `payment of ${paidCents} cents cannot back ${bits} bits (${value} cents of value)`);
    return [
        entry(A.clearing(provider), -paidCents),
        entry(A.revenue(CENTS), revenue),
        entry(A.fxCents(), value),
        entry(A.fxBits(), -bits),
        entry(target, bits),
    ];
}

function fail(status, code, detail, extra) { throw new BillingError(status, code, detail, extra); }

/** A SubjectRef (or its id string) of a user → the subject id. */
function userSubject(v, field = 'subject') {
    const ref = typeof v === 'string' ? { type: v.startsWith('gst_') ? 'guest' : 'user', id: v } : v;
    const r = validate('identity.subject-ref@1', ref);
    if (!r.valid) fail(422, 'billing.invalid_subject', `${field} must be a SubjectRef ({ type: 'user', id: 'usr_…' })`);
    if (ref.type !== 'user') fail(422, 'billing.invalid_subject', `${field} must be a user subject; ${ref.type} subjects hold no money`);
    return ref.id;
}

/** A positive safe integer (never a float, never past 2^53 where JS arithmetic stops being exact). */
function positiveInt(v, field, max) {
    const n = Number(v);
    if (!Number.isSafeInteger(n) || n <= 0) fail(422, 'billing.invalid_amount', `${field} must be a positive integer`);
    if (max && n > max) fail(422, 'billing.invalid_amount', `${field} exceeds the maximum of ${max}`);
    return n;
}

function text(v, field, max = 300) {
    if (v == null || v === '') return null;
    const s = String(v).trim();
    if (s.length > max) fail(422, 'billing.invalid_input', `${field} must be ${max} characters or fewer`);
    return s || null;
}

async function isFrozen(db) {
    return !!(await db.prepare('SELECT "freeze" FROM settings WHERE id = 1').get()).freeze;
}
async function assertNotFrozen(ctx) {
    if (await isFrozen(ctx.db)) fail(503, 'billing.frozen', 'the economy is frozen: writes are refused, reads are served');
}

/**
 * Was any of these accounts erased? Either an erased subject (erased_subjects, ops/erased.js: the account and every
 * account merged into it, which the deletion receipt does not name) or a deletion receipt (account_data_events,
 * openvibe-sdk/account-data). Both outlive every row: an account erased before a release that added a stop is still
 * erased. A failed read throws; it is never read as "not erased".
 */
async function erased(db, subjects) {
    const list = [...new Set((subjects || []).filter(Boolean).map(String))];
    if (!list.length) return false;
    const marks = list.map(() => '?').join(', ');
    if (await db.prepare(`SELECT 1 AS x FROM erased_subjects WHERE subject IN (${marks}) LIMIT 1`).get(...list)) return true;
    return !!(await db.prepare(`SELECT 1 AS x FROM account_data_events WHERE kind = 'deletion' AND subject IN (${marks}) LIMIT 1`).get(...list));
}

/** Movement summary for a subject from a transaction's entries (used in API responses). */
function subjectRef(id) { return id ? { type: 'user', id } : null; }

/**
 * Is Balance open for `subject` (a usr_ id, 'user:usr_…' or { type: 'user', id })? Open Balance is on for everyone, or
 * the person is in the owner's testers list. Without a subject (a hold's extend, settle or release, which act on a
 * hold only a permitted person could have made): on, or any tester listed.
 */
function creditsOpenFor(config, subject) {
    const c = (config && config.credits) || {};
    if (c.enabled) return true;
    const testers = Array.isArray(c.testers) ? c.testers : [];
    if (!testers.length) return false;
    if (subject === undefined) return true;
    const id = subject && typeof subject === 'object' ? (subject.type === 'user' ? subject.id : null)
        : typeof subject === 'string' ? (subject.startsWith('user:') ? subject.slice(5) : subject) : null;
    return Boolean(id) && testers.includes(id);
}

module.exports = { creditsOpenFor, A, BITS, CENTS, MAX_RECEIPT_CENTS, entry, receiptEntries, fail, userSubject, positiveInt, text, isFrozen, assertNotFrozen, erased, subjectRef };
