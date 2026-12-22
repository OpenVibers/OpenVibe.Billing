'use strict';

/**
 * Square adapter: a person pays on Square's hosted checkout (a payment link) and Square's notice settles it, the way a
 * PayPal capture does (2026-12-06: the owner asked for billing "fully working"; Square's keys passed in production but
 * no checkout could use them, the checkout adapter "came later").
 *
 *   enabled           the access token and the signature key are set AND "Take real Square payments" is on. A sandbox
 *                     payment never credits a real wallet, so the sandbox offers no checkout.
 *   createCheckout    POST /v2/online-checkout/payment-links: a quick-pay link at the first active location for the
 *                     intent's amount; the payment's note names the intent (intent:<id>), the intent id is the
 *                     idempotency key, and the link's order id is the intent's provider reference.
 *   payment.updated   COMPLETED: a purchase, a credits top-up or a one-period subscription, receipt square:<payment id>
 *                     (every later notice of the same payment settles nothing: the receipt reference is unique).
 *   refund.updated    COMPLETED: the payment reversed (refund square:refund:<refund id>).
 *
 * The notice reaches Billing at /checkout/webhooks/square, where the signature is checked (payments.js SQUARE.verify)
 * and the event is processed like every other provider's (providers/index.js process).
 */
const intents = require('../ops/intents');

const SQUARE_VERSION = '2024-11-20';

function createSquare(cfg, { fetchImpl = globalThis.fetch } = {}) {
    const c = cfg || {};
    const ready = () => !!(c.access_token && c.signature_key && c.live === true);
    let locationCache = null;

    async function call(path, opts = {}) {
        const res = await fetchImpl(`${c.base}${path}`, {
            ...opts,
            headers: { Authorization: `Bearer ${c.access_token}`, 'Square-Version': SQUARE_VERSION, 'Content-Type': 'application/json', ...(opts.headers || {}) },
            signal: AbortSignal.timeout(15000),
        });
        const body = await res.json().catch(() => ({}));
        if (!res.ok) {
            const why = Array.isArray(body.errors) && body.errors[0] ? (body.errors[0].detail || body.errors[0].code) : 'error';
            throw new Error(`Square ${opts.method || 'GET'} ${path} failed with ${res.status}: ${why}`);
        }
        return body;
    }

    async function locationId() {
        if (locationCache) return locationCache;
        const j = await call('/v2/locations');
        const list = Array.isArray(j.locations) ? j.locations : [];
        const loc = list.find((l) => l.status === 'ACTIVE') || list[0];
        if (!loc || !loc.id) throw new Error('Square has no location to take payments at');
        locationCache = loc.id;
        return locationCache;
    }

    async function createCheckout(ctx, intent, { successUrl, name, admit }) {
        if (!ready()) throw new Error('Square checkout is not enabled');
        const location = await locationId();
        if (admit) admit();   // payments still open, right before the request (ops/payments-open.js)
        const j = await call('/v2/online-checkout/payment-links', {
            method: 'POST',
            body: JSON.stringify({
                idempotency_key: String(intent.id).slice(0, 192),
                quick_pay: { name: String(name || 'OpenVibe').slice(0, 255), price_money: { amount: intent.amount_cents, currency: 'USD' }, location_id: location },
                checkout_options: { redirect_url: successUrl },
                payment_note: `intent:${intent.id}`,
            }),
        });
        const link = j.payment_link || {};
        // linkId: the payment link itself, which ops/payments-drain.js deletes when payments close.
        return { url: link.url || link.long_url || null, providerRef: link.order_id || link.id || null, linkId: link.id || null };
    }

    /**
     * Payments closed (ops/payments-drain.js): delete the payment link, so it can no longer be paid. A payment already
     * made through it is settled by its payment.updated notice as always. A link whose id was not recorded (one opened
     * before link ids were kept) cannot be named: answered 'not_supported'.
     */
    async function closeCheckout(ctx, intent) {
        const linkId = intent.metadata && intent.metadata.checkout_link_id;
        if (!linkId) return { action: 'not_supported', detail: 'the payment link id was not recorded' };
        if (!ready()) throw new Error('Square checkout is not enabled');
        await call(`/v2/online-checkout/payment-links/${encodeURIComponent(linkId)}`, { method: 'DELETE' });
        return { action: 'deleted' };
    }

    async function intentOf(ctx, payment) {
        const m = /intent:([A-Za-z0-9_-]+)/.exec(String(payment.note || ''));
        if (m) {
            const byNote = await intents.find(ctx.db, m[1]);
            if (byNote) return byNote;
        }
        return payment.order_id ? await intents.findByProviderRef(ctx.db, 'square', String(payment.order_id)) : null;
    }

    async function settlePlan(ctx, payment, key, actor) {
        const intent = await intentOf(ctx, payment);
        if (!intent) return { effect: 'none', reason: 'payment without a Billing intent' };
        const money = payment.amount_money || {};
        const paid = money.currency === 'USD' && Number.isInteger(money.amount) ? money.amount : null;
        if (!paid) return { effect: 'none', reason: 'payment without a USD amount' };
        if (paid + 1 < intent.amount_cents) return { effect: 'none', reason: 'underpaid Square payment — review', review: true };
        const receipt = { provider: 'square', receiptRef: `square:${payment.id}`, paidCents: paid };
        if (intent.kind === 'credits_topup') return { effect: 'credits_topup', args: { ...receipt, intentId: intent.id, idempotencyKey: key, actor } };
        if (intent.kind === 'purchase') return { effect: 'purchase', args: { ...receipt, intentId: intent.id, idempotencyKey: key, actor } };
        return { effect: 'subscription', args: { subscriber: intent.subject, streamer: intent.streamer_subject, source: 'receipt', intentId: intent.id, receipt, idempotencyKey: key, actor } };
    }

    async function interpret(ctx, event, row) {
        const obj = (event && event.data && event.data.object) || {};
        const key = `pe:square:${row.provider_event_id}`;
        const actor = { principal: 'provider:square', provider_event: row.provider_event_id };
        if (event.type === 'payment.updated' || event.type === 'payment.created') {
            const p = obj.payment || {};
            if (p.status !== 'COMPLETED') return { effect: 'none', reason: `payment ${p.status || 'without a status'}` };
            return await settlePlan(ctx, p, key, actor);
        }
        if (event.type === 'refund.updated' || event.type === 'refund.created') {
            const r = obj.refund || {};
            if (r.status !== 'COMPLETED') return { effect: 'none', reason: `refund ${r.status || 'without a status'}` };
            if (!r.payment_id) return { effect: 'none', reason: 'refund without its payment' };
            const money = r.amount_money || {};
            return {
                effect: 'reverse',
                args: {
                    kind: 'refund', provider: 'square', originalReceiptRef: `square:${r.payment_id}`, reversalRef: `square:refund:${r.id}`,
                    cents: money.currency === 'USD' && Number.isInteger(money.amount) ? money.amount : undefined, idempotencyKey: key, actor, reason: event.type,
                },
            };
        }
        return { effect: 'none', reason: `${event.type} is not handled` };
    }

    return {
        name: 'square', title: 'Square',
        get enabled() { return ready(); },
        // The notice is verified and parsed by the checkout endpoint (payments.js SQUARE); these exist for the shared adapter shape.
        async verify() { return { ok: false, reason: 'Square notices arrive at /checkout/webhooks/square' }; },
        parse(req) { const e = JSON.parse(req.rawBody.toString('utf8')); return { eventId: e.event_id ? String(e.event_id) : (e.id ? String(e.id) : null), type: String(e.type || 'unknown'), payload: e }; },
        interpret,
        createCheckout,
        closeCheckout,
        // A payment link opens on square.link and moves to Square's checkout site.
        checkoutHosts: ['square.link', 'checkout.square.site'],
    };
}

module.exports = { createSquare };
