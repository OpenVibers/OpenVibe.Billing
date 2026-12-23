'use strict';
/**
 * Erased accounts and the accounts merged into them (migrations/0029). Network's deletion names the account and its
 * aliases (the accounts merged into it); openvibe-sdk/account-data erases them all, but its receipt (account_data_events)
 * keeps the account's own subject only. Billing therefore keeps every erased subject itself, so none of them is charged
 * again (ops/common.js erased(): the sweeps, a late receipt, a join, Stripe).
 *
 *   record(t, subjects)       inside the erase transaction (server/account-data.js): the account and each alias
 *   backfillAliases(ctx)      once: an erasure from before migration 0029 left no alias. Network says what each subject
 *                             that may still charge is now (identity.subject.resolve); one Network erased (its tombstone:
 *                             network.js survivors) or merged into an erased account is recorded as erased. Until it
 *                             has run to the end the Vibes renewals wait (server/renewal-beat.js), never charging an alias
 *                             nobody has checked; a Network failure throws and it is tried again on the next beat.
 *   assertChecked(ctx, subjects)  before anything starts a charge (a Vibes subscription or a receipt for one, a join, a
 *                             checkout, a top-up, a PayPal capture, a Stripe subscription's renewals lifted): a subject the
 *                             one-time check never saw (an alias with nothing renewing then, a creator nobody paid yet) is
 *                             asked about once, so an alias of an account erased before migration 0029 is never charged.
 *                             Only while such erasures exist; Network unable to answer is 503 billing.erased_aliases_unchecked
 *                             (never read as "not erased"). The answer is kept (erased_subjects, erased_alias_checked).
 */
const { fail } = require('./common');

const BATCH = 500;

/** The erase transaction's handle (openvibe-sdk db: $n parameters): every subject, the first one the account itself. */
async function record(t, subjects) {
    const list = [...new Set((subjects || []).filter(Boolean).map(String))];
    if (!list.length) return 0;
    return await t.exec(`INSERT INTO erased_subjects (subject, erased_as, source) SELECT s, $2, 'erasure' FROM unnest($1::text[]) AS s
        ON CONFLICT (subject) DO NOTHING`, [list, list[0]]);
}

// Who could still be charged: a subscription not told to stop (a Stripe one as long as Stripe may have it), a renewing
// membership or restream plan, and a subscription checkout that may still settle with its auto_renew.
const CHARGEABLE = `SELECT subscriber AS subject FROM subscriptions WHERE cancel_at_period_end = 0 AND (status IN ('active', 'past_due') OR (provider = 'stripe' AND status = 'expired'))
    UNION SELECT streamer FROM subscriptions WHERE cancel_at_period_end = 0 AND (status IN ('active', 'past_due') OR (provider = 'stripe' AND status = 'expired'))
    UNION SELECT subject FROM memberships WHERE status IN ('active', 'cancelled') AND auto_renew
    UNION SELECT subject FROM restream_place_plans WHERE status = 'active' AND auto_renew
    UNION SELECT subject FROM payment_intents WHERE kind = 'subscription' AND settled_txn IS NULL AND auto_renew <> 0
    UNION SELECT streamer_subject FROM payment_intents WHERE kind = 'subscription' AND settled_txn IS NULL AND auto_renew <> 0`;

// Asks Network what each subject is now and keeps the answer: one erased with an account (Network's own erasure
// tombstone: the subject resolves to itself, erased), or merged into an erased account, is recorded as erased; any other
// as checked. A Network failure throws, nothing kept for that batch. Returns how many were found erased.
async function classify(ctx, subjects) {
    const { db } = ctx;
    const list = [...new Set(subjects.map(String))];
    if (!list.length) return 0;
    if (!(ctx.network && typeof ctx.network.survivors === 'function')) throw new Error('erased aliases: no Network identity client to ask');
    const isErased = async (s) => !!(await db.prepare('SELECT 1 AS x FROM erased_subjects WHERE subject = ?').get(s)
        || await db.prepare("SELECT 1 AS x FROM account_data_events WHERE kind = 'deletion' AND subject = ? LIMIT 1").get(s));
    let found = 0;
    for (let i = 0; i < list.length; i += BATCH) {
        const chunk = list.slice(i, i + BATCH);
        const now = await ctx.network.survivors(chunk);
        for (const s of chunk) {
            const p = now.get(s);
            // A subject resolving to another account: merged into it, erased if that one is.
            const gone = !!(p && p.subject_id) && (p.subject_id === s ? p.erased : (p.deleted || await isErased(p.subject_id)));
            if (gone) {
                const r = await db.prepare(`INSERT INTO erased_subjects (subject, erased_as, source) VALUES (?, ?, 'network')
                    ON CONFLICT (subject) DO NOTHING`).run(s, p.subject_id);
                found += Number(r.changes) || 0;
            } else {
                await db.prepare('INSERT INTO erased_alias_checked (subject) VALUES (?) ON CONFLICT (subject) DO NOTHING').run(s);
            }
        }
    }
    return found;
}

async function backfillAliases(ctx) {
    const { db } = ctx;
    if (await db.prepare('SELECT 1 AS x FROM erased_alias_backfill WHERE id = 1').get()) return { ran: false, checked: 0, found: 0 };
    let checked = 0;
    let found = 0;
    // Without any erasure there is no alias to find (and no Network call).
    if (await db.prepare("SELECT 1 AS x FROM account_data_events WHERE kind = 'deletion' LIMIT 1").get()) {
        const rows = await db.prepare(`SELECT c.subject FROM (${CHARGEABLE}) c
            WHERE c.subject IS NOT NULL AND NOT EXISTS (SELECT 1 FROM erased_subjects e WHERE e.subject = c.subject) ORDER BY c.subject`).all();
        const list = [...new Set(rows.map((r) => String(r.subject)))];
        for (let i = 0; i < list.length; i += BATCH) {
            const chunk = list.slice(i, i + BATCH);
            found += await classify(ctx, chunk);
            checked += chunk.length;
        }
    }
    await db.prepare('INSERT INTO erased_alias_backfill (id, checked, found) VALUES (1, ?, ?) ON CONFLICT (id) DO NOTHING').run(checked, found);
    return { ran: true, checked, found };
}

/**
 * Before a charge names these subjects: each one neither recorded as erased nor checked yet is asked about (classify),
 * while an erasure from before migration 0029 exists (its receipt row: source 'receipt'; every later erasure records its
 * aliases itself). The caller then decides with erased() as before. 503 when Network cannot answer.
 */
async function assertChecked(ctx, subjects) {
    const { db } = ctx;
    const list = [...new Set((subjects || []).filter(Boolean).map(String))];
    if (!list.length) return;
    if (!await db.prepare("SELECT 1 AS x FROM erased_subjects WHERE source = 'receipt' LIMIT 1").get()) return;
    const open = [];
    for (const s of list) {
        if (await db.prepare('SELECT 1 AS x FROM erased_subjects WHERE subject = ?').get(s)) continue;
        if (await db.prepare('SELECT 1 AS x FROM erased_alias_checked WHERE subject = ?').get(s)) continue;
        open.push(s);
    }
    if (!open.length) return;
    try { await classify(ctx, open); } catch (e) {
        fail(503, 'billing.erased_aliases_unchecked', `whether this account was merged into a deleted one could not be checked, so nothing is charged: ${e && e.message ? e.message : 'error'}`);
    }
}

module.exports = { record, backfillAliases, assertChecked, CHARGEABLE };
