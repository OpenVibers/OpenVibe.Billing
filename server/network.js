'use strict';

/**
 * OpenVibe.Network client.
 *
 *   keys      the Network's RS256 signing keys: openvibe-sdk/auth createNetworkKeys (OV_NETWORK_PUBLIC_KEY pinned,
 *             else the JWKS, retried every 30 s until it loads, refreshed every 15 minutes, a rotation followed on
 *             an unknown kid) — verifies service tokens and the console's sign-in
 *   identity  Live user ids → canonical subjects, subject ids → their public names or the account they were merged
 *             into (survivors), via
 *             POST /internal/identity/resolve-batch with a client-credentials token
 *             (audience openvibe.network, capability identity.subject.resolve)
 *   projects  the projects a person administers (GET /internal/projects?subject=usr_…, capability
 *             network.project.member.read) and one membership (GET /internal/projects/:id/members/:subject),
 *             with Billing's own service token
 */
const { serviceAuth, usernames } = require('openvibe-contracts');
const { createNetworkKeys } = require('openvibe-sdk/auth');

const BATCH = 500;

/** keys.verifyOptions (spread into the openvibe-sdk/auth verifiers), keys.loaded(), keys.start(), keys.stop(), keys.refresh(). */
function createKeyProvider(config, { fetchImpl = globalThis.fetch, log = console } = {}) {
    return createNetworkKeys({ network: config.network.internalUrl, publicKey: config.network.publicKey || null, fetch: fetchImpl, log });
}

function createIdentity(config, { fetchImpl = globalThis.fetch } = {}) {
    const base = config.network.internalUrl;
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network',
        scope: 'identity.subject.resolve',
        fetchImpl,
    });

    async function post(body, retried = false) {
        const res = await fetchImpl(`${base}/internal/identity/resolve-batch`, {
            method: 'POST', redirect: 'error',
            headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(await tokens.authHeaders()) },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(10000),
        });
        if (res.status === 401 && !retried) { tokens.invalidate(); return await post(body, true); }
        const data = await res.json().catch(() => null);
        if (!res.ok || !data || !data.results || typeof data.results !== 'object') throw new Error(`resolve-batch ${res.status}: ${(data && (data.detail || data.error)) || 'bad response'}`);
        return data.results;
    }

    /** The ledger recipient never changes. Only show current names for that exact subject. */
    function publicName(p, id) {
        if (!p || p.deleted || p.banned || p.merged || !p.subject || p.subject.type !== 'user'
            || p.subject.id !== id || typeof p.username !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(p.username)) return null;
        const key = p.username.toLowerCase();
        // During the Contracts rollout an older Network build can still supply arbitrary labels.
        let display = null;
        if (usernames?.displayUsername) {
            const shown = usernames.displayUsername(p.username, p.display_name);
            if (typeof p.display_name === 'string' && p.display_name !== '' && shown === p.display_name) display = shown;
        } else if (typeof p.display_name === 'string' && /^[A-Za-z0-9_.-]+$/.test(p.display_name)
            && p.display_name.toLowerCase() === key) {
            display = p.display_name;
        }
        // Network fills a missing/rejected display name with the username itself, so a
        // display identical to the username is ambiguous (supplied-equal or filled):
        // treat it as no display name and let activity render the @handle form (13:57).
        if (display != null && display === p.username) display = null;
        return { subject_id: id, username: key, display_name: display };
    }

    /** Subject ids → Map(subject id → { subject_id, username, display_name } | null), never a full profile. */
    async function profiles(subjectIds) {
        const out = new Map();
        const list = [...new Set(subjectIds.map(String))];
        for (let i = 0; i < list.length; i += BATCH) {
            const chunk = list.slice(i, i + BATCH);
            const results = await post({ subject_ids: chunk });
            for (const k of chunk) {
                out.set(k, publicName(results[k], k));
            }
        }
        return out;
    }

    /**
     * Subject ids → Map(subject id → { subject_id, deleted, erased } | null): the account each one is now. Network
     * resolves a subject id to itself (subject_id = the id asked), never to the account it was merged into; deleted is
     * true for a tombstone and for an account merged into another alike. erased tells them apart: Network's erasure
     * renames every account it erases, the account and each one merged into it, to deleted-<last 12 of its subject>
     * (OpenVibe.Network server/identity/account-data.js); an account merged into a live one keeps its name. A subject_id
     * that differs is still read as merged into that one. Used once to find the aliases of accounts erased before Billing
     * recorded them (ops/erased.js).
     */
    async function survivors(subjectIds) {
        const out = new Map();
        const list = [...new Set(subjectIds.map(String))];
        for (let i = 0; i < list.length; i += BATCH) {
            const chunk = list.slice(i, i + BATCH);
            const results = await post({ subject_ids: chunk });
            for (const k of chunk) {
                const p = results[k];
                const ok = p && p.subject && p.subject.type === 'user' && typeof p.subject.id === 'string';
                out.set(k, ok ? { subject_id: p.subject.id, deleted: p.deleted === true,
                    erased: p.deleted === true && p.subject.id === k && p.username === `deleted-${k.slice(-12).toLowerCase()}` } : null);
            }
        }
        return out;
    }

    /** Live user ids → Map(String(id) → subject id | null). */
    async function resolveLiveUsers(liveIds) {
        const out = new Map();
        const list = [...new Set(liveIds.map(String))];
        for (let i = 0; i < list.length; i += BATCH) {
            const chunk = list.slice(i, i + BATCH);
            const results = await post({ system: 'live', type: 'user', ids: chunk });
            for (const k of chunk) {
                const p = results[k];
                out.set(k, p && p.subject && p.subject.type === 'user' ? p.subject.id : null);
            }
        }
        return out;
    }
    return { resolveLiveUsers, profiles, survivors };
}

/**
 * Network's project-membership reads, with Billing's service token. A person's own token never authorises them:
 * Network states the role, and Billing only lists or moves money for admin/owner memberships of unarchived projects.
 */
const PROJECT_ADMINS = new Set(['admin', 'owner']);
function createProjects(config, { fetchImpl = globalThis.fetch } = {}) {
    const base = config.network.internalUrl;
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network',
        scope: 'network.project.member.read',
        fetchImpl,
    });

    async function get(path, { retried = false } = {}) {
        const res = await fetchImpl(`${base}${path}`, {
            method: 'GET',
            headers: { Accept: 'application/json', ...(await tokens.authHeaders()) },
            signal: AbortSignal.timeout(10000),
        });
        if (res.status === 401 && !retried) { tokens.invalidate(); return await get(path, { retried: true }); }
        const data = await res.json().catch(() => null);
        if (res.status === 404) return { status: 404, data: null };
        if (!res.ok || data == null) throw new Error(`network project read ${res.status}: ${(data && (data.detail || data.error)) || 'bad response'}`);
        return { status: res.status, data };
    }

    /** The person's memberships, filtered to the projects they administer (admin or owner, not archived). */
    async function administered(subject) {
        const out = await get(`/internal/projects?subject=${encodeURIComponent(subject)}`);
        if (!Array.isArray(out.data.projects)) throw new Error('network project list: bad response');
        return out.data.projects.filter((membership) => !membership.archived && PROJECT_ADMINS.has(membership.role));
    }

    /** One membership; null when the person is not a member (Network answers 404 for a non-member and an unknown project alike). */
    async function member(projectId, subject) {
        const out = await get(`/internal/projects/${encodeURIComponent(projectId)}/members/${encodeURIComponent(subject)}`);
        return out.status === 404 ? null : out.data;
    }

    return { administered, member };
}

/**
 * Network's app registry: the name (and icon, when Network carries one) of a developer app, for the pay sheet.
 * One read of the app's project (GET /internal/projects/:project_id, network.project.read). Best effort: a
 * Network hiccup must not hide a charge, and Network's own pay sheet fills the name from dev_apps anyway.
 */
function createApps(config, { fetchImpl = globalThis.fetch, log = console } = {}) {
    const base = config.network.internalUrl;
    const tokens = serviceAuth.createTokenClient({
        tokenUrl: `${base}/oauth/token`,
        clientId: config.oauth.clientId,
        clientSecret: config.oauth.clientSecret,
        audience: 'openvibe.network',
        scope: 'network.project.read',
        fetchImpl,
    });
    const cache = new Map();
    const TTL_MS = 60 * 1000;
    let warned = false;

    async function get(path, { retried = false } = {}) {
        const res = await fetchImpl(`${base}${path}`, {
            method: 'GET',
            headers: { Accept: 'application/json', ...(await tokens.authHeaders()) },
            signal: AbortSignal.timeout(10000),
        });
        if (res.status === 401 && !retried) { tokens.invalidate(); return await get(path, { retried: true }); }
        const data = await res.json().catch(() => null);
        if (!res.ok || data == null) throw new Error(`network app read ${res.status}`);
        return data;
    }

    /** { id, name, icon } for one app; name/icon are null when Network does not know it (or the read failed). */
    async function app(projectId, appId) {
        const key = `${projectId}:${appId}`;
        const hit = cache.get(key);
        if (hit && Date.now() - hit.at < TTL_MS) return hit.value;
        let value = { id: appId, name: null, icon: null };
        try {
            const out = await get(`/internal/projects/${encodeURIComponent(projectId)}`);
            const found = (out.apps || []).find((a) => a && a.id === appId);
            if (found) value = { id: appId, name: found.name || null, icon: found.icon || found.icon_url || null };
        } catch (err) {
            if (!warned) {
                warned = true;
                // The error names neither a person nor a secret; it is a service permission or a Network outage.
                if (log && log.warn) log.warn(`[Billing] app registry read failed (${err && err.message ? err.message : 'network'}); the pay sheet falls back to the app id`);
            }
        }
        cache.set(key, { at: Date.now(), value });
        return value;
    }

    return { app };
}

module.exports = { createKeyProvider, createIdentity, createProjects, createApps };
