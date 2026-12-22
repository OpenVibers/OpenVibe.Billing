'use strict';

/**
 * Internal credits ledger API (AI Exchange D2). Service-token authenticated (audience openvibe.billing),
 * mounted under /internal/credits always, each handler refusing while the `credits` owner setting is off.
 * This is the authority surface
 * OpenVibe.AI calls to reserve, extend, settle and release inference credit.
 */
const express = require('express');
const { http, validate } = require('openvibe-contracts');
const { BillingError } = require('../ledger');
const { isFrozen } = require('../ops/common');
const { actorOf } = require('./auth');
const inference = require('../ops/credits');
const priceBook = require('../ops/price-book');

const SUBJECT = /^[a-z]{2,8}_[0-9A-Za-z]{8,40}$/;

// One capability per operation, as openvibe-contracts v0.284.0 defines them (D9).
const CAP = {
    create: 'billing.credit.hold.create',
    extend: 'billing.credit.hold.extend',
    settle: 'billing.credit.hold.settle',
    release: 'billing.credit.hold.release',
    sandbox: 'billing.credit.sandbox.grant',
};

/**
 * The request body must be the contract's (openvibe-contracts v0.289.1, D9/D10/D12): a caller that sends another shape
 * gets 422 before anything is held or charged, and the ledger code only ever sees validated input. D12's request
 * schema makes project_id optional (a personal hold); an app subject still always names its project.
 */
function body(schemaId) {
    return (req, res, next) => {
        const v = validate(schemaId, req.body == null ? {} : req.body);
        if (v.valid) return next();
        return refuse(req, res, schemaId, v);
    };
}

function refuse(req, res, schemaId, v) {
    const detail = v.errors.slice(0, 5).map((e) => `${e.path || '/'} ${e.message}`).join('; ');
    return http.sendProblem(res, 422, 'billing.invalid_request', { detail: `not a ${schemaId}: ${detail}`, ctx: req.ov });
}

/**
 * The settle body. A GPU rent whose supply cost was not measured leaves supply_cost_nano_usd out (or null): that is an
 * unknown, not a zero, and not a malformed body. Everything else in it must still be the contract's; it reaches
 * settleHold marked unstated, which answers a GPU rent under the cap 503 (retry the same key, the hold kept open) and
 * any other settle the contract's 422, as before.
 */
function settleBody() {
    const schemaId = 'billing.credit-hold-settle-request@1';
    const strict = body(schemaId);
    return (req, res, next) => {
        const b = req.body;
        if (!b || typeof b !== 'object' || Array.isArray(b) || b.supply_cost_nano_usd != null) return strict(req, res, next);
        const v = validate(schemaId, { ...b, supply_cost_nano_usd: '0' });
        if (!v.valid) return refuse(req, res, schemaId, v);
        const { supply_cost_nano_usd: _unstated, ...rest } = b;
        req.body = rest;
        req.supplyCostUnstated = true;
        return next();
    };
}

function internalRouter({ ctx, auth }) {
    const r = express.Router();
    const notFrozen = async (req, res, next) => (await isFrozen(ctx.db)
        ? http.sendProblem(res, 503, 'billing.frozen', { detail: 'the economy is frozen', ctx: req.ov })
        : next());

    // A person's prices before a hold (the owner, 12-08: locked prices): each item's value is the lower of today's and
    // the one in force on their lock day. joined_at (the account's creation date, from Network) can only move the lock
    // earlier. Served while the economy is frozen: it moves no money.
    r.get('/prices/:subject', auth.needs(CAP.create), wrap(async (req, res) => {
        const subject = String(req.params.subject || '');
        if (!SUBJECT.test(subject)) throw new BillingError(422, 'billing.invalid_input', 'subject must be an OpenVibe id like usr_…');
        const prices = await priceBook.forSubject(ctx.db, subject, { joinedAt: req.query.joined_at || null, nowMs: ctx.now() });
        // The person's membership now (plan §2.6: Pro runs open models on OpenVibe's own machines at cost), or null.
        const member = await require('../ops/memberships').of(ctx.db, subject, ctx.now()).catch(() => null);
        res.json({ ...prices, membership: member ? member.plan : null });
    }));

    r.post('/holds', auth.needs(CAP.create), body('billing.credit-hold-create-request@1'), notFrozen, wrap(async (req, res) => {
        const out = await inference.createHold(ctx, { ...req.body, actor: actorOf(req) });
        res.status(out.replay ? 200 : 201).json(out.hold);
    }));

    r.post('/holds/:id/extend', auth.needs(CAP.extend), body('billing.credit-hold-extend-request@1'), notFrozen, wrap(async (req, res) => {
        const out = await inference.extendHold(ctx, { hold_id: req.params.id, add_nano_usd: req.body.add_nano_usd, actor: actorOf(req) });
        res.json(out.hold);
    }));

    r.post('/holds/:id/settle', auth.needs(CAP.settle), settleBody(), notFrozen, wrap(async (req, res) => {
        const out = await inference.settleHold(ctx, { hold_id: req.params.id, ...req.body, supply_cost_unstated: req.supplyCostUnstated === true, actor: actorOf(req) });
        res.status(out.replay ? 200 : 201).json(out.settlement);
    }));

    r.post('/holds/:id/release', auth.needs(CAP.release), notFrozen, wrap(async (req, res) => {
        const out = await inference.releaseHold(ctx, { hold_id: req.params.id, actor: actorOf(req) });
        res.json(out);
    }));

    r.post('/sandbox/grants', auth.needs(CAP.sandbox), body('billing.credit-sandbox-grant-request@1'), notFrozen, wrap(async (req, res) => {
        const out = await inference.sandboxGrant(ctx, { ...req.body, actor: actorOf(req) });
        res.status(201).json(out);
    }));

    return r;
}

function wrap(fn) {
    return async (req, res, next) => {
        try {
            const p = await fn(req, res, next);
            if (p && typeof p.catch === 'function') p.catch((e) => sendError(req, res, e));
        } catch (e) { sendError(req, res, e); }
    };
}

function sendError(req, res, e) {
    if (res.headersSent) return;
    if (e instanceof BillingError) {
        return http.sendProblem(res, e.status, e.code, { detail: e.detail || e.message, ctx: req.ov, extra: e.extra && e.status < 500 ? { details: e.extra } : undefined });
    }
    console.error('[Billing] unexpected internal error:', e);
    return http.sendProblem(res, 500, 'billing.internal', { detail: 'internal error', ctx: req.ov });
}

module.exports = { internalRouter, CAP };
