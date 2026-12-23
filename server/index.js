'use strict';

/**
 * OpenVibe.Billing — process entry. `node server/index.js`
 * Listens on PORT (4600) behind nginx (billing.openvibe.network); see deploy/.
 *
 * Background jobs (BILLING_JOBS=off disables them): stored-but-unprocessed provider events are
 * retried every minute; the subscription renewal sweep runs hourly; reconciliation runs hourly
 * (BILLING_RECONCILE_INTERVAL_MS, 0 = off) and is stored in reconciliation_runs (API
 * /api/v1/admin/reconciliations, the console, /metrics); the outbox relay publishes to
 * OpenVibe.Events when EVENTS_URL is set. Usage rating (ops/rating.js) runs only when
 * BILLING_RATING_INTERVAL_MS is set (default 0 = off). While the economy is frozen only the relay and the
 * reconciliation (it only reads the books) run, and, with payments closed, the drain that withdraws open checkouts and
 * pauses Stripe's renewals (ops/payments-drain.js; it moves no money).
 */
const { startSubscriptions } = require('openvibe-sdk/account-data');
const { loadConfig } = require('./config');
const { createApp } = require('./app');
const providers = require('./providers');
const subscriptions = require('./ops/subscriptions');
const rating = require('./ops/rating');
const inference = require('./ops/credits');
const vibesWebhooks = require('./ops/vibes-webhooks');
const { isFrozen } = require('./ops/common');
const { runScheduled } = require('./reconcile');
const { gracefulStop, telemetry } = require('openvibe-sdk/service');
const { createPgTelemetrySink, startTelemetryRetention } = require('openvibe-sdk/telemetry');

(async () => {
    const config = loadConfig();
    const app = await createApp({ config });
    const { ctx, adapters, keys } = app.locals;
    keys.start().catch(() => { /* logged by the JWKS client */ });

    const timers = [];
    const relay = ctx.outbox;
    if (config.jobs.enabled) {
        const every = (ms, fn) => { const t = setInterval(() => { Promise.resolve().then(fn).catch((e) => console.warn('[Billing] job:', e.message)); }, ms); t.unref(); timers.push(t); };
        every(config.jobs.webhookRetryMs, async () => await providers.processPending(ctx, adapters));
        every(config.jobs.sweepIntervalMs, async () => {
            if (await isFrozen(ctx.db)) return;
            const out = await subscriptions.sweep(ctx);
            if (out.renewed.length || out.expired.length || out.canceled.length || out.past_due.length) console.log(`[Billing] subscription sweep: ${out.renewed.length} renewed, ${out.past_due.length} past due, ${out.expired.length} expired, ${out.canceled.length} canceled`);
            // Stripe renews by itself: an erased account's Stripe subscriptions are cancelled there (ops/subscriptions.js).
            const st = await subscriptions.stopErasedAtStripe(ctx, adapters);
            if (st.canceled || st.failed) console.log(`[Billing] erased accounts: ${st.canceled} Stripe subscriptions cancelled, ${st.failed} refused (tried again next sweep)`);
            // Memberships renew from Vibes on the same beat (ops/memberships.js).
            const m = await require('./ops/memberships').sweep(ctx);
            if (m.renewed.length || m.expired.length) console.log(`[Billing] membership sweep: ${m.renewed.length} renewed, ${m.expired.length} ended`);
            // More restream places renew on the same beat, only while the product is on (ops/restream-places.js).
            const rp = await require('./ops/restream-places').sweep(ctx);
            if (rp.renewed.length || rp.expired.length || rp.retry.length || rp.failed.length) console.log(`[Billing] restream places sweep: ${rp.renewed.length} renewed, ${rp.expired.length} ended, ${rp.retry.length} waiting for Vibes, ${rp.failed.length} left for the next sweep`);
        });
        // Payments closed reaches the providers (ops/payments-drain.js): open checkouts withdrawn and Stripe's renewals
        // paused, on the sweep's beat and once shortly after boot. It writes no money, so the freeze does not stop the
        // drain; lifting the pauses (payments open again) waits for the freeze to end.
        const pauseNow = async () => {
            const drain = require('./ops/payments-drain');
            if (require('./ops/payments-open').paymentsOpen(ctx) && await isFrozen(ctx.db)) return;
            const out = await drain.reconcile(ctx, adapters);
            const n = out.open ? out.resumed + out.canceled + out.failed : Object.values(out.checkouts).concat(Object.values(out.subscriptions)).reduce((a, b) => a + b, 0) + out.skipped;
            if (n) console.log(`[Billing] payments ${out.open ? 'opened' : 'closed'}: ${JSON.stringify(out)}`);
        };
        every(config.jobs.sweepIntervalMs, pauseNow);
        const firstPause = setTimeout(() => { pauseNow().catch((e) => console.warn('[Billing] job:', e.message)); }, 60_000);
        firstPause.unref(); timers.push(firstPause);
        if (config.jobs.reconcileIntervalMs > 0) {
            const reconcileNow = async () => await runScheduled(ctx, { keepDays: config.jobs.reconcileKeepDays });
            every(config.jobs.reconcileIntervalMs, reconcileNow);
            // A first run shortly after boot, so /metrics and the console have a fresh result.
            const first = setTimeout(async () => { try { await reconcileNow(); } catch (e) { console.warn('[Billing] job:', e.message); } }, 60_000);
            first.unref();
            timers.push(first);
        }
        if (config.jobs.ratingIntervalMs > 0) {
            every(config.jobs.ratingIntervalMs, async () => {
                const out = await rating.sweep(ctx);
                if (out.rated || out.skipped || out.failed) console.log(`[Billing] rating: ${out.rated} rated, ${out.skipped} left unrated, ${out.failed} failed`);
            });
        }
        if (config.jobs.vibesWebhookIntervalMs > 0) {
            every(config.jobs.vibesWebhookIntervalMs, async () => {
                // Vibes Pay app webhooks (D12): due rows in vibes_webhook_outbox, signed and retried with backoff.
                const out = await vibesWebhooks.deliverDue(ctx);
                if (out.delivered || out.failed || out.abandoned) console.log(`[Billing] Vibes Pay webhooks: ${out.delivered} delivered, ${out.failed} retried, ${out.abandoned} abandoned`);
            });
        }
        if (config.credits.sweepIntervalMs > 0) {
            every(config.credits.sweepIntervalMs, async () => {
                // The owner may open the ledger live; the sweep follows the current setting.
                if (!require('./ops/common').creditsOpenFor(ctx.config)) return;   // on, or testers trying it first
                const out = await inference.sweepExpired(ctx);
                if (out.released) console.log(`[Billing] inference lease sweep: ${out.released} expired holds released`);
            });
        }
        relay.start();
    }

    // The two account subscriptions at OpenVibe.Events (ADR-033), created when missing; off without EVENTS_URL,
    // BILLING_EVENTS_SECRET or the client secret.
    const accountSubscriptions = startSubscriptions({
        eventsUrl: config.events.url, endpoint: `http://127.0.0.1:${config.port}/internal/events`, secret: config.events.webhookSecrets[0],
        networkInternalUrl: config.network.internalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
    });

    // Socket activation (2026-10-31): systemd's .socket unit holds the listener across restarts, so a deploy
    // queues requests in the kernel instead of answering 502. Without the socket unit, the usual listen.
    const socketActivated = process.env.LISTEN_FDS === '1' && Number(process.env.LISTEN_PID) === process.pid;
    const server = app.listen(...(socketActivated ? [{ fd: 3 }] : [config.port, config.host]), async () => {
        const enabled = Object.values(adapters).filter((a) => a.enabled).map((a) => a.name);
        console.log(`[Billing] ${config.nodeEnv} on http://${config.host}:${config.port}, public ${config.baseUrl} (PostgreSQL)`);
        console.log(`[Billing] providers enabled: ${enabled.length ? enabled.join(', ') : 'none'}; economy ${await isFrozen(ctx.db) ? 'FROZEN' : 'open'}; events relay ${(await relay.status()).enabled ? `to ${config.events.url}` : 'off (outbox accumulates)'}`);
        console.log(`[Billing] money authority: ${config.authority}${config.authority === 'live' ? ' (shadow: EXTERNAL tips are recorded, not announced)' : ' (EXTERNAL tips are announced as billing.receipt.external)'}`);
    });
    server.keepAliveTimeout = 65_000;
    // Request telemetry (openvibe-sdk/service, plan T1): one aggregated sample per route template, method and status
    // class each minute, stored in this service's telemetry_samples table; rows older than 14 days go daily.
    telemetry.init({ service: 'billing', sink: createPgTelemetrySink({ db: ctx.db, log: console }), skipPrefixes: ['/shared'], intervalMs: 60_000 });
    const telemetryRetention = startTelemetryRetention({ db: ctx.db, log: console, olderThanDays: 14 });

    // SIGTERM/SIGINT (openvibe-sdk/service): the kit installs the handlers, stops the job timers, the outbox
    // relay and the Network key refresh, drains the HTTP server (requests in flight get Connection: close),
    // then closes Valkey and the database. Past 5 s the process exits 0 (deadlineExitCode), matching the
    // manifest's lifecycle.shutdown (deadlineSeconds 5); a second signal is a no-op.
    gracefulStop({
        name: 'Billing',
        server,
        deadlineMs: 5000,
        deadlineExitCode: 0,
        stop: [
            () => { for (const t of timers) { clearInterval(t); clearTimeout(t); } },
            () => relay.stop(),
            () => keys.stop(),
            () => { if (accountSubscriptions) accountSubscriptions.stop(); },
        ],
        close: [
            () => app.locals.valkey && app.locals.valkey.close().catch(() => {}),
            async () => { if (telemetryRetention) await telemetryRetention.stop(); await telemetry.stop(); },
            () => ctx.db.close(),
        ],
    });
})().catch((err) => {
    console.error('[Billing] failed to start:', err);
    process.exit(1);
});
