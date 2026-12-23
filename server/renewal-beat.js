'use strict';
/**
 * The renewal beat (server/index.js runs it every BILLING sweep interval):
 *
 *   1. once, the aliases of accounts erased before Billing recorded them are found (ops/erased.js backfillAliases; it
 *      asks Network and moves no money). Until that has run to the end, step 4 waits: an alias nobody checked is never
 *      charged. A failure is logged and tried again on the next beat;
 *   2. an erased account's Stripe subscriptions are cancelled at Stripe (ops/subscriptions.js stopErasedAtStripe), first
 *      and while frozen too: Stripe charges the card on its own whatever the freeze, and this moves no money (like the
 *      payments drain, ops/payments-drain.js). Run before the sweep, a row is told to Stripe before the sweep can end it;
 *   3. frozen: nothing else (renewals never run while frozen);
 *   4. the Vibes renewals: subscriptions, memberships, restream places.
 */
const { isFrozen } = require('./ops/common');

async function renewalBeat(ctx, adapters, { log = console } = {}) {
    const subscriptions = require('./ops/subscriptions');
    let aliases;
    try {
        aliases = await require('./ops/erased').backfillAliases(ctx);
        if (aliases.ran) log.log(`[Billing] erased accounts: ${aliases.checked} subjects checked with Network, ${aliases.found} merged into an erased account`);
    } catch (e) {
        aliases = { failed: true };
        (log.warn || log.log).call(log, `[Billing] erased accounts: the merged accounts could not be checked (${e && e.message ? e.message : 'error'}); renewals wait for the next sweep`);
    }
    const st = await subscriptions.stopErasedAtStripe(ctx, adapters);
    if (st.canceled || st.failed) log.log(`[Billing] erased accounts: ${st.canceled} Stripe subscriptions cancelled, ${st.failed} refused (tried again next sweep)`);
    if (await isFrozen(ctx.db)) return { frozen: true, aliases, stripe: st };
    if (aliases.failed) return { frozen: false, waiting: 'erased_aliases', aliases, stripe: st };
    const out = await subscriptions.sweep(ctx);
    if (out.renewed.length || out.expired.length || out.canceled.length || out.past_due.length) log.log(`[Billing] subscription sweep: ${out.renewed.length} renewed, ${out.past_due.length} past due, ${out.expired.length} expired, ${out.canceled.length} canceled`);
    // Memberships renew from Vibes on the same beat (ops/memberships.js).
    const m = await require('./ops/memberships').sweep(ctx);
    if (m.renewed.length || m.expired.length) log.log(`[Billing] membership sweep: ${m.renewed.length} renewed, ${m.expired.length} ended`);
    // More restream places renew on the same beat, only while the product is on (ops/restream-places.js).
    const rp = await require('./ops/restream-places').sweep(ctx);
    if (rp.renewed.length || rp.expired.length || rp.retry.length || rp.failed.length) log.log(`[Billing] restream places sweep: ${rp.renewed.length} renewed, ${rp.expired.length} ended, ${rp.retry.length} waiting for Vibes, ${rp.failed.length} left for the next sweep`);
    return { frozen: false, aliases, stripe: st, subscriptions: out, memberships: m, restreamPlaces: rp };
}

module.exports = { renewalBeat };
