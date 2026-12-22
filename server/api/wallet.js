'use strict';

const express = require('express');
const { http, ids } = require('openvibe-contracts');
const { verifyUserToken } = require('openvibe-sdk/auth');
const { firstPartyOrigins } = require('./me');
const { wallet } = require('../ops/wallet');

function walletRouter({ ctx, config, keys, limits, adapters }) {
    const r = express.Router();
    const store = require('../ops/store').createStoreSpender(ctx);
    const checkout = require('../ops/wallet-checkout');
    r.use((req, res, next) => {
        const origin = req.get('origin');
        res.set({ 'Cache-Control': 'private, no-store', Vary: 'Origin' });
        if (origin && firstPartyOrigins().has(origin)) res.set({
            'Access-Control-Allow-Origin': origin, 'Access-Control-Allow-Headers': 'Authorization, Content-Type, Traceparent, X-OpenVibe-Request-Id, Idempotency-Key',
            'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Max-Age': '600',
        });
        if (req.method === 'OPTIONS') return res.sendStatus(204);
        return next();
    });
    r.use(async (req, res, next) => {
        const auth = String(req.get('authorization') || '');
        if (!auth.startsWith('Bearer ')) return http.sendProblem(res, 401, 'token.missing');
        try {
            const claims = await verifyUserToken(auth.slice(7).trim(), { ...keys.verifyOptions, issuer: config.network.issuer, now: ctx.now() });
            if (!ids.isSubjectId('user', claims.subject_id)) return http.sendProblem(res, 401, 'token.invalid');
            req.person = { subject: claims.subject_id, networkUserId: claims.id || claims.sub };
            return next();
        } catch (e) {
            return http.sendProblem(res, e.code === 'token.unavailable' ? 503 : 401, e.code || 'token.invalid');
        }
    });
    r.get('/wallet', limits.selfRead, async (req, res, next) => {
        try {
            const offer = checkout.offers(ctx, adapters, req.person.subject);
            // The PayPal promotion for this person (12-07): the wallet says "No fee: you're one of the first 10"
            const promo = await require('../ops/intents').paypalPromo(ctx, req.person.subject);
            if (promo && offer.vibes) offer.vibes.paypal_promo = promo;
            return res.json({ ...(await wallet(ctx, req.person.subject, req.get('authorization'))), checkout: offer });
        }
        catch (e) {
            if (e.status && e.code) return http.sendProblem(res, e.status, e.code, { detail: e.detail || e.message });
            return next(e);
        }
    });
    r.post('/store/spend', express.json({ limit: '4kb' }), limits.budget('billing.intent.create', (req) => req.person.subject), async (req, res, next) => {
        try { return res.json(await store.spend(req.person.subject, req.person.networkUserId, req.get('authorization'), (req.body || {}).purchase_id)); }
        catch (e) {
            if (e.status && e.code) return http.sendProblem(res, e.status, e.code, { detail: e.detail || e.message });
            return next(e);
        }
    });
    // Payments closed (ops/payments-open.js): refused before the per-person limit, so a retry reads the paused words and
    // not "too many requests"; a key that already opened a checkout goes on, and is answered from what it did.
    const { paymentsOpen, assertPaymentsOpen } = require('../ops/payments-open');
    const closed = async (req, res, next) => {
        if (paymentsOpen(ctx)) return next();
        try {
            const key = String((req.body || {}).idempotency_key || '');
            const prior = key && await ctx.db.prepare('SELECT 1 AS x FROM wallet_checkouts WHERE subject = ? AND idempotency_key = ?').get(req.person.subject, key);
            if (!prior) assertPaymentsOpen(ctx);
            return next();
        } catch (e) {
            if (e.status && e.code) return http.sendProblem(res, e.status, e.code, { detail: e.detail || e.message, extra: e.extra && e.status < 500 ? { details: e.extra } : undefined });
            return next(e);
        }
    };
    for (const [path, kind] of [['/vibes/buy', 'vibes'], ['/wallet/topups', 'topup']]) {
        r.post(path, express.json({ limit: '4kb' }), closed, limits.budget('billing.intent.create', (req) => req.person.subject), async (req, res, next) => {
            try { return res.json(await checkout.checkout(ctx, adapters, req.person.subject, kind, req.body || {})); }
            catch (e) {
                // details: a refusal's own data, such as the paused words of billing.payments_closed (ops/payments-open.js).
                if (e.status && e.code) return http.sendProblem(res, e.status, e.code, { detail: e.detail || e.message, extra: e.extra && e.status < 500 ? { details: e.extra } : undefined });
                return next(e);
            }
        });
    }
    return r;
}

module.exports = { walletRouter };
