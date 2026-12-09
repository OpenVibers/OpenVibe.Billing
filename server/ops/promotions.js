'use strict';
/**
 * Promotions (migrations/0024_promotions.sql; the owner, 2026-12-08; plan-price-lock-1208.md §5).
 *
 * A promotion lowers one price-book item for a while, per site, after the person's locked price. It never raises a
 * price and is never free (something free is a promo allowance, ops/promo.js). The charge it lowers carries it as a
 * line of its own (metadata.promotion; the activity row's detail).
 *
 *   add(db, body, actor, nowMs)                         a new promotion (owner only, the admin route); every one ends
 *   end(db, id, nowMs)                                  ends one now
 *   running(db, nowMs)                                  what runs now (the public prices page, /api/v1/prices)
 *   bestFor(db, { subject, item, site, member }, nowMs) the largest running one this person gets on that item
 *   applyCents(cents, promo)                            { cents, full_cents, off_cents }: the discount rounds in the
 *                                                       person's favour, and a promotion never makes it free
 */
const { BillingError, prefixedId } = require('../ledger');
const { userSubject } = require('./common');

const ITEM = /^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$/;
const SITE = /^[a-z][a-z0-9-]{0,39}$/;
const AUDIENCES = ['everyone', 'members', 'list'];
const MAX_DAYS = 366;
const MAX_LIST = 1000;
const DAY = 86_400_000;
const iso = (ms) => new Date(ms).toISOString();
const bad = (detail) => new BillingError(422, 'billing.invalid_input', detail);

/** The public shape: never the audience list. An ended promotion ends when it was ended. */
function present(row) {
    if (!row) return null;
    const ends = row.ended_at && row.ended_at < row.ends_at ? row.ended_at : row.ends_at;
    return {
        id: row.id, site: row.site, item: row.item, percent_off: Number(row.percent_off), audience: row.audience,
        starts_at: row.starts_at, ends_at: ends, title: row.title,
    };
}

const RUNNING = 'starts_at <= ? AND ends_at > ? AND (ended_at IS NULL OR ended_at > ?)';

async function running(db, nowMs) {
    const now = iso(nowMs);
    const list = await db.prepare(`SELECT * FROM promotions WHERE ${RUNNING} ORDER BY ends_at, id`).all(now, now, now);
    return list.map(present);
}

/**
 * The promotion this person gets on an item now: the largest percent off of the running ones offered on every site
 * or on `site`, whose audience includes them. A caller that names no site gets only the every-site ones.
 */
async function bestFor(db, { subject, item, site = null, member = false }, nowMs) {
    const now = iso(nowMs);
    const list = await db.prepare(`SELECT * FROM promotions WHERE item = ? AND ${RUNNING}`).all(item, now, now, now);
    let best = null;
    for (const r of list) {
        if (r.site !== '*' && r.site !== site) continue;
        if (r.audience === 'members' && !member) continue;
        if (r.audience === 'list') {
            let names = [];
            try { names = JSON.parse(r.audience_list || '[]'); } catch { names = []; }
            if (!Array.isArray(names) || !names.includes(subject)) continue;
        }
        if (!best || Number(r.percent_off) > Number(best.percent_off) || (Number(r.percent_off) === Number(best.percent_off) && r.ends_at > best.ends_at)) best = r;
    }
    return present(best);
}

function applyCents(cents, promo) {
    const full = Math.max(0, Math.round(Number(cents) || 0));
    if (!promo || full <= 1) return { cents: full, full_cents: full, off_cents: 0 };
    const off = Math.min(Math.ceil((full * Number(promo.percent_off)) / 100), full - 1);
    return { cents: full - off, full_cents: full, off_cents: off };
}

async function add(db, body, actor, nowMs) {
    const b = body || {};
    const site = b.site == null || b.site === '' ? '*' : String(b.site);
    if (site !== '*' && !SITE.test(site)) throw bad('site must be a site name like live, or * for every site');
    const item = String(b.item || '');
    if (!ITEM.test(item)) throw bad('item must be a price-book item, like membership.plus');
    const priced = await db.prepare('SELECT 1 AS ok FROM price_book WHERE item = ? LIMIT 1').get(item);
    if (!priced) throw bad(`${item} has no price in the price book`);
    const pct = Number(b.percent_off);
    if (!Number.isInteger(pct) || pct < 1 || pct > 99) throw bad('percent_off must be a whole number from 1 to 99 (something free is a promo allowance)');
    const audience = b.audience == null || b.audience === '' ? 'everyone' : String(b.audience);
    if (!AUDIENCES.includes(audience)) throw bad(`audience must be one of ${AUDIENCES.join(', ')}`);
    let names = [];
    if (audience === 'list') {
        if (!Array.isArray(b.audience_list) || !b.audience_list.length || b.audience_list.length > MAX_LIST) throw bad(`a list audience names 1-${MAX_LIST} people`);
        names = [...new Set(b.audience_list.map((s) => userSubject(s, 'audience_list')))];
    }
    const starts = b.starts_at == null || b.starts_at === '' ? nowMs : Date.parse(String(b.starts_at));
    if (!Number.isFinite(starts)) throw bad('starts_at must be an ISO 8601 date');
    if (starts < nowMs - 60_000) throw bad('a promotion starts now or later');
    const ends = Date.parse(String(b.ends_at || ''));
    if (!Number.isFinite(ends)) throw bad('every promotion has an end: ends_at, an ISO 8601 date');
    if (ends <= starts) throw bad('ends_at must be after starts_at');
    if (ends - starts > MAX_DAYS * DAY) throw bad('a promotion runs at most a year');
    const title = String(b.title || '').trim();
    if (!title || title.length > 120) throw bad('title is the receipt line: 1-120 characters');
    const row = await db.prepare(`INSERT INTO promotions (id, site, item, percent_off, audience, audience_list, starts_at, ends_at, title, created_at, created_by)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING *`)
        .get(prefixedId('promo', nowMs), site, item, pct, audience, JSON.stringify(names), iso(starts), iso(ends), title, iso(nowMs), String(actor || 'owner'));
    return present(row);
}

async function end(db, id, nowMs) {
    const row = await db.prepare('UPDATE promotions SET ended_at = ? WHERE id = ? AND ended_at IS NULL RETURNING *').get(iso(nowMs), String(id || ''));
    if (!row) throw new BillingError(404, 'billing.not_found', 'no running promotion with that id');
    return present(row);
}

/**
 * An erased account leaves no promotion's list (server/account-data.js extraErase): its ids come out of every list
 * audience, inside the erase transaction (`t.exec` with $n parameters). → how many promotions changed.
 */
async function forget(t, subjects) {
    const ids = [...new Set((subjects || []).map(String).filter(Boolean))];
    if (!ids.length) return 0;
    return Number(await t.exec(`UPDATE promotions SET audience_list = (
            SELECT COALESCE(json_agg(x ORDER BY n), '[]'::json)::text FROM json_array_elements_text(audience_list::json) WITH ORDINALITY AS a(x, n) WHERE x <> ALL($1::text[]))
        WHERE audience = 'list' AND audience_list::jsonb ?| $1::text[]`, [ids])) || 0;
}

module.exports = { add, end, running, bestFor, applyCents, present, forget };
