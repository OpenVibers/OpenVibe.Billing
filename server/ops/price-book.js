'use strict';
/**
 * The price book and locked prices (migrations/0019_price_book.sql; the owner, 2026-12-08).
 *
 * The rule people read: the prices in force when you joined are the most you will ever pay; a price that goes down
 * reaches everyone. Every margin and unit price is a row with the day it takes effect; nothing is rewritten.
 *
 *   history(db)                         every row, oldest first, per item (the public prices page)
 *   current(db, nowMs)                  each item's row in force now
 *   lockOf(db, subject, { joinedAt })   the person's lock day: the earliest of their stored lock, the joined date the
 *                                       caller passes (never in the future) and now; stored the first time
 *   forSubject(db, subject, opts)       each item's value for that person: min(today's, the one on their lock day)
 *   marginFor(db, subject, item, nowMs) one margin item's percent for that person now, the same rule, recording no
 *                                       lock (a settle reads it); null when the book has no margin for the item
 *   add(db, row, actor)                 a new row (owner only, through the admin route)
 */
const { BillingError } = require('../ledger');

const ITEM = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/;
const KINDS = ['margin_percent', 'unit_price_nano'];
const UNITS = ['hour', 'minute', 'month', 'gb_month', 'each'];
const iso = (ms) => new Date(ms).toISOString();

function bad(detail) { return new BillingError(422, 'billing.invalid_input', detail); }

function present(row) {
    return {
        item: row.item, kind: row.kind, unit: row.unit || null, value: String(row.value),
        effective_from: row.effective_from, note: row.note || '',
    };
}

async function rows(db) {
    return db.prepare('SELECT * FROM price_book ORDER BY item, effective_from, id').all();
}

/** The row of each item in force at a moment (the last one that started at or before it), or none yet. */
function inForce(list, atIso) {
    const out = new Map();
    for (const r of list) if (r.effective_from <= atIso) out.set(r.item, r);
    return out;
}

async function history(db) {
    const list = await rows(db);
    const items = {};
    for (const r of list) (items[r.item] = items[r.item] || []).push(present(r));
    return items;
}

async function current(db, nowMs) {
    return [...inForce(await rows(db), iso(nowMs)).values()].map(present);
}

/** A joined date the caller passes: an ISO date in the past, or nothing. */
function joinedFrom(value, nowMs) {
    if (value == null || value === '') return null;
    const ms = Date.parse(String(value));
    if (!Number.isFinite(ms)) throw bad('joined_at must be an ISO 8601 date');
    return Math.min(ms, nowMs);
}

async function lockOf(db, subject, { joinedAt = null, nowMs }) {
    const joined = joinedFrom(joinedAt, nowMs);
    const stored = await db.prepare('SELECT locked_at FROM price_locks WHERE subject = ?').get(subject);
    const candidates = [nowMs, ...(joined != null ? [joined] : []), ...(stored ? [Date.parse(stored.locked_at)] : [])];
    const lockedMs = Math.min(...candidates.filter(Number.isFinite));
    const lockedAt = iso(lockedMs);
    if (!stored) {
        await db.prepare('INSERT INTO price_locks (subject, locked_at, created_at) VALUES (?, ?, ?) ON CONFLICT (subject) DO NOTHING').run(subject, lockedAt, iso(nowMs));
    } else if (lockedAt < stored.locked_at) {
        // An earlier joined date than Billing knew (Billing saw them later than they joined): the lock only moves back.
        await db.prepare('UPDATE price_locks SET locked_at = ? WHERE subject = ? AND locked_at > ?').run(lockedAt, subject, lockedAt);
    }
    return lockedAt;
}

/** The person's row of an item: today's, or the one on their lock day when it is lower (same kind and unit). */
function pickRow(today, locked) {
    // A row of another kind or unit is not comparable, so today's.
    const comparable = locked && locked.kind === today.kind && (locked.unit || null) === (today.unit || null);
    return comparable && BigInt(locked.value) < BigInt(today.value) ? locked : today;
}

async function forSubject(db, subject, { joinedAt = null, nowMs }) {
    const lockedAt = await lockOf(db, subject, { joinedAt, nowMs });
    const list = await rows(db);
    const now = inForce(list, iso(nowMs));
    const then = inForce(list, lockedAt);
    const prices = [];
    for (const [item, today] of now) {
        const pick = pickRow(today, then.get(item));
        prices.push({ ...present(pick), today: String(today.value), locked: pick !== today });
    }
    return { subject, locked_at: lockedAt, prices };
}

async function marginFor(db, subject, item, nowMs) {
    const nowIso = iso(nowMs);
    const stored = await db.prepare('SELECT locked_at FROM price_locks WHERE subject = ?').get(String(subject));
    const storedMs = stored ? Date.parse(stored.locked_at) : NaN;
    const lockedAt = Number.isFinite(storedMs) && storedMs < nowMs ? iso(storedMs) : nowIso;
    const list = (await rows(db)).filter((r) => r.item === item);
    const today = inForce(list, nowIso).get(item);
    if (!today || today.kind !== 'margin_percent') return null;
    const n = Number(pickRow(today, inForce(list, lockedAt).get(item)).value);
    return Number.isFinite(n) && n >= 0 ? n : null;
}

async function add(db, body, actor, nowMs) {
    const b = body || {};
    const item = String(b.item || '');
    if (!ITEM.test(item)) throw bad('item must be lowercase words joined by dots, like ai.gpu');
    if (!KINDS.includes(b.kind)) throw bad(`kind must be one of ${KINDS.join(', ')}`);
    const unit = b.unit == null || b.unit === '' ? null : String(b.unit);
    if (b.kind === 'margin_percent' && unit) throw bad('a margin has no unit');
    if (b.kind === 'unit_price_nano' && !UNITS.includes(unit)) throw bad(`unit must be one of ${UNITS.join(', ')}`);
    const raw = String(b.value == null ? '' : b.value).trim();
    if (!/^[0-9]{1,18}$/.test(raw)) throw bad('value must be a whole number');
    if (b.kind === 'margin_percent' && Number(raw) > 100) throw bad('a margin is 0-100 percent');
    const from = b.effective_from == null ? nowMs : Date.parse(String(b.effective_from));
    if (!Number.isFinite(from)) throw bad('effective_from must be an ISO 8601 date');
    // History is never rewritten: a new row starts now or later.
    if (from < nowMs - 60_000) throw bad('a price change starts now or later; the past stays as it was');
    const note = String(b.note || '').slice(0, 500);
    const row = await db.prepare(`INSERT INTO price_book (item, kind, unit, value, effective_from, note, created_at, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (item, effective_from) DO NOTHING RETURNING *`)
        .get(item, b.kind, unit, raw, iso(from), note, iso(nowMs), String(actor || 'owner'));
    if (!row) throw new BillingError(409, 'billing.conflict', 'that item already has a price starting at that moment');
    return present(row);
}

const RULE = 'The prices in force when you joined are the most you will ever pay. If a price goes down, you get the lower one. Every price is what it costs us plus the margin shown here.';

module.exports = { history, current, lockOf, forSubject, marginFor, add, present, RULE };
