'use strict';
/**
 * Erased accounts and the accounts merged into them (migrations/0029). Network's deletion names the account and its
 * aliases (the accounts merged into it); openvibe-sdk/account-data erases them all, but its receipt (account_data_events)
 * keeps the account's own subject only. Billing therefore keeps every erased subject itself, so none of them is charged
 * again (ops/common.js erased(): the sweeps, a late receipt, a join, Stripe).
 *
 *   record(t, subjects)       inside the erase transaction (server/account-data.js): the account and each alias. Network
 *                             sends at most ALIAS_CAP aliases with a deletion; one that sends that many may have left
 *                             some out, so it is recorded as a gap (erased_alias_gaps): every answer kept so far is
 *                             dropped and the one-time check runs again, so the left-out aliases are found as those of
 *                             an erasure before migration 0029 are.
 *   backfillAliases(ctx)      once: an erasure from before migration 0029 left no alias. Network says what each subject
 *                             that may still charge is now (identity.subject.resolve); one Network erased (its tombstone:
 *                             network.js survivors) or merged into an erased account is recorded as erased. Until it
 *                             has run to the end the Vibes renewals wait (server/renewal-beat.js), never charging an alias
 *                             nobody has checked; a Network failure throws and it is tried again on the next beat.
 *   assertChecked(ctx, subjects)  before anything starts a charge (a Vibes subscription or a receipt for one, a join, a
 *                             checkout, a top-up, a PayPal capture, a Stripe subscription's renewals lifted): a subject the
 *                             one-time check never saw (an alias with nothing renewing then, a creator nobody paid yet) is
 *                             asked about once, so an alias of an account erased before migration 0029 is never charged.
 *                             Only while such erasures (or a gap) exist; Network unable to answer is 503
 *                             billing.erased_aliases_unchecked (never read as "not erased"). The answer is kept
 *                             (erased_subjects, erased_alias_checked); one Network gave while a gap was being recorded is
 *                             neither kept nor used (asked again next time).
 */
const { fail } = require('./common');

const BATCH = 500;
// The most aliases Network names in one network.account.deleted (OpenVibe.Network server/identity/account-data.js
// slice(0, 50)): a deletion naming this many may have more.
const ALIAS_CAP = 50;

async function generation(db) {
    const r = await db.prepare('SELECT COALESCE(MAX(id), 0) AS g FROM erased_alias_gaps').get();
    return Number(r && r.g) || 0;
}
// A gap recorded since `gen` was read: an answer read before it may miss an alias it left out.
async function assertNoGapSince(db, gen) {
    if (await db.prepare('SELECT 1 AS x FROM erased_alias_gaps WHERE id > ? LIMIT 1').get(gen)) {
        throw new Error('an account with more merged accounts than Network names was deleted while Network was asked; asked again next time');
    }
}

/** The erase transaction's handle (openvibe-sdk db: $n parameters): every subject, the first one the account itself. */
async function record(t, subjects) {
    const list = [...new Set((subjects || []).filter(Boolean).map(String))];
    if (!list.length) return 0;
    if (list.length - 1 >= ALIAS_CAP) {
        // Possibly cut short: the aliases left out are found by asking Network, as for an erasure before migration 0029.
        await t.exec('INSERT INTO erased_alias_gaps (aliases) VALUES ($1)', [list.length - 1]);
        await t.exec('DELETE FROM erased_alias_checked');
        await t.exec('DELETE FROM erased_alias_backfill');
    }
    return await t.exec(`INSERT INTO erased_subjects (subject, erased_as, source) SELECT s, $2, 'erasure' FROM unnest($1::text[]) AS s
        ON CONFLICT (subject) DO NOTHING`, [list, list[0]]);
}

// Who could still be charged: a subscription not told to stop (a Stripe one as long as Stripe may have it, also one an
// earlier release handed to another provider while Stripe still bills it: ops/subscriptions.js stopErasedAtStripe), a
// renewing membership or restream plan, and a subscription checkout that may still settle with its auto_renew.
const CHARGEABLE = `SELECT subscriber AS subject FROM subscriptions WHERE cancel_at_period_end = 0 AND (status IN ('active', 'past_due') OR (provider = 'stripe' AND status = 'expired'))
    UNION SELECT streamer FROM subscriptions WHERE cancel_at_period_end = 0 AND (status IN ('active', 'past_due') OR (provider = 'stripe' AND status = 'expired'))
    UNION SELECT subscriber FROM subscriptions WHERE provider <> 'stripe' AND left(provider_ref, 4) = 'sub_'
    UNION SELECT streamer FROM subscriptions WHERE provider <> 'stripe' AND left(provider_ref, 4) = 'sub_'
    UNION SELECT subject FROM memberships WHERE status IN ('active', 'cancelled') AND auto_renew
    UNION SELECT subject FROM restream_place_plans WHERE status = 'active' AND auto_renew
    UNION SELECT subject FROM payment_intents WHERE kind = 'subscription' AND settled_txn IS NULL AND auto_renew <> 0
    UNION SELECT streamer_subject FROM payment_intents WHERE kind = 'subscription' AND settled_txn IS NULL AND auto_renew <> 0`;

// Asks Network what each subject is now and keeps the answer: one erased with an account (Network's own erasure
// tombstone: the subject resolves to itself, erased), or merged into an erased account, is recorded as erased; any other
// as checked. A Network failure throws, nothing kept for that batch; so does a gap recorded while Network was asked (its
// "not erased" may predate the erasure). Returns how many were found erased.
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
        const gen = await generation(db);
        const now = await ctx.network.survivors(chunk);
        await assertNoGapSince(db, gen);
        for (const s of chunk) {
            const p = now.get(s);
            // A subject resolving to another account: merged into it, erased if that one is.
            const gone = !!(p && p.subject_id) && (p.subject_id === s ? p.erased : (p.deleted || await isErased(p.subject_id)));
            if (gone) {
                const r = await db.prepare(`INSERT INTO erased_subjects (subject, erased_as, source) VALUES (?, ?, 'network')
                    ON CONFLICT (subject) DO NOTHING`).run(s, p.subject_id);
                found += Number(r.changes) || 0;
            } else {
                // Kept only while no gap came since Network was asked (the erase transaction drops the answers kept before).
                await db.prepare(`INSERT INTO erased_alias_checked (subject) SELECT CAST(? AS text)
                    WHERE NOT EXISTS (SELECT 1 FROM erased_alias_gaps WHERE id > ?) ON CONFLICT (subject) DO NOTHING`).run(s, gen);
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
    const gen = await generation(db);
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
    // A gap recorded meanwhile wants the whole check again: not done, the renewals keep waiting (server/renewal-beat.js).
    await assertNoGapSince(db, gen);
    await db.prepare('INSERT INTO erased_alias_backfill (id, checked, found) VALUES (1, ?, ?) ON CONFLICT (id) DO NOTHING').run(checked, found);
    return { ran: true, checked, found };
}

/**
 * Before a charge names these subjects: each one neither recorded as erased nor checked yet is asked about (classify),
 * while an erasure from before migration 0029 exists (its receipt row: source 'receipt') or one whose alias list may have
 * been cut short (erased_alias_gaps); every other erasure records its aliases itself. The caller then decides with
 * erased() as before. 503 when Network cannot answer.
 */
async function assertChecked(ctx, subjects) {
    const { db } = ctx;
    const list = [...new Set((subjects || []).filter(Boolean).map(String))];
    if (!list.length) return;
    if (!await db.prepare("SELECT 1 AS x FROM erased_subjects WHERE source = 'receipt' LIMIT 1").get()
        && !await db.prepare('SELECT 1 AS x FROM erased_alias_gaps LIMIT 1').get()) return;
    const open = [];
    for (const s of list) {
        if (await db.prepare('SELECT 1 AS x FROM erased_subjects WHERE subject = ?').get(s)) continue;
        if (await db.prepare('SELECT 1 AS x FROM erased_alias_checked WHERE subject = ?').get(s)) continue;
        open.push(s);
    }
    if (!open.length) return;
    try { await classify(ctx, open); } catch (e) {
        fail(503, 'billing.erased_aliases_unchecked', `whether this account was merged into a deleted one could not be checked, so this does not go ahead now; try again shortly: ${e && e.message ? e.message : 'error'}`);
    }
}

module.exports = { record, backfillAliases, assertChecked, CHARGEABLE, ALIAS_CAP };
