'use strict';
/**
 * Founders (migrations/0020; the owner, 2026-12-07): the first 100 streamers keep 100 % of their tips and subscriptions
 * for a year. Billing holds the seats and enforces the rule; OpenVibe.Live names who started streaming first.
 *
 *   grant(ctx, subject, actor)   a seat, the next rank, for 365 days from now; the same subject again is a no-op;
 *                                409 billing.founders_full past 100
 *   activeFounder(db, subject, nowMs)   the founder row while it lasts, else null (the fee paths ask this)
 *   counts(db)                   { taken, of: 100 } for the public rates
 */
const { BillingError } = require('../ledger');

const SEATS = 100;
const DAYS = 365;
const iso = (ms) => new Date(ms).toISOString();
const SUBJECT = /^usr_[0-9A-Za-z]{8,40}$/;

function present(row) {
    return row ? { subject: row.subject, rank: Number(row.rank), since: row.since, until: row.until, keeps_pct: 100 } : null;
}

async function activeFounder(db, subject, nowMs) {
    if (!subject) return null;
    const row = await db.prepare('SELECT * FROM founders WHERE subject = ?').get(String(subject));
    return row && Date.parse(row.until) > nowMs ? row : null;
}

async function grant(ctx, subject, actor) {
    const { db } = ctx;
    const s = String(subject || '');
    if (!SUBJECT.test(s)) throw new BillingError(422, 'billing.invalid_input', 'subject must be a person (usr_…)');
    const known = await db.prepare('SELECT * FROM founders WHERE subject = ?').get(s);
    if (known) return { founder: present(known), created: false };
    const now = ctx.now();
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const taken = Number((await db.prepare('SELECT COUNT(*) AS n FROM founders').get()).n);
        if (taken >= SEATS) throw new BillingError(409, 'billing.founders_full', `all ${SEATS} founder seats are taken`);
        try {
            const row = await db.prepare(`INSERT INTO founders (subject, rank, since, until, granted_by, created_at)
                VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (subject) DO NOTHING RETURNING *`)
                .get(s, taken + 1, iso(now), iso(now + DAYS * 86_400_000), String(actor || 'service'), iso(now));
            if (row) return { founder: present(row), created: true };
            return { founder: present(await db.prepare('SELECT * FROM founders WHERE subject = ?').get(s)), created: false };
        } catch (err) {
            // Two grants took the same rank at once: the unique rank refused one; count again.
            if (!/unique|duplicate/i.test(String(err && err.message))) throw err;
        }
    }
    throw new BillingError(503, 'billing.busy', 'the founder seat could not be taken; try again');
}

async function counts(db) {
    const taken = Number((await db.prepare('SELECT COUNT(*) AS n FROM founders').get()).n);
    return { taken, of: SEATS, keeps_pct: 100, for_days: DAYS };
}

module.exports = { grant, activeFounder, counts, present, SEATS, DAYS };
