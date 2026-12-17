'use strict';

/**
 * Network is the only name authority. Do not keep a second directory or infer the
 * owner of a past name. No profile cache: a sensitive redirect can be suppressed,
 * or an account closed, without waiting for a TTL or event delivery.
 */
const { ids, serviceAuth, usernames } = require('openvibe-contracts');
const { fail } = require('../util');

function label(username, preferred) {
    if (typeof username !== 'string' || !username) return null;
    if (usernames && usernames.displayUsername) return usernames.displayUsername(username, preferred);
    return typeof preferred === 'string' && /^[A-Za-z0-9_.-]+$/.test(preferred)
        && preferred.toLowerCase() === username.toLowerCase() ? preferred : username;
}

// This checks transport syntax, not registration policy. Network also resolves legacy spellings.
function lookupKey(name) {
    if (typeof name !== 'string' || !/^@?[A-Za-z0-9_.-]{1,40}$/.test(name)) return null;
    const key = name.replace(/^@/, '').toLowerCase();
    return key !== '.' && key !== '..' ? key : null;
}

const unavailable = () => fail(503, 'tips.identity_unavailable', 'The account could not be verified. Try again shortly.');
const missing = () => fail(404, 'tips.creator_not_found', 'No current OpenVibe account.');

function account(id, key, preferred, version, avatar) {
    if (!ids.isSubjectId('user', id) || !key || key !== lookupKey(key)
        || !Number.isSafeInteger(version) || version < 0) return unavailable();
    return { creator_subject: id, handle: key, display_name: label(key, preferred), identity_version: version,
        ...(avatar !== undefined ? { avatar_url: avatar } : {}) };
}

function createAccounts({ config, fetchImpl = globalThis.fetch }) {
    const base = config.network.internalUrl;
    let tokens;

    async function active(name) {
        const key = lookupKey(name);
        if (!key) return null;
        let res, body;
        try {
            res = await fetchImpl(`${base}/api/v1/users/names/${encodeURIComponent(key)}`, {
                redirect: 'error', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(3000),
            });
            if (res.status === 404) return null;
            if (res.status === 200) body = await res.json();
        } catch { return unavailable(); }
        if (!body || typeof body.renamed !== 'boolean' || body.renamed !== (key !== body.current)) return unavailable();
        if (body.renamed) return null;
        return account(body.subject_id, body.current, body.display_name, body.identity_version);
    }

    // Both reads require the same service grant. Never follow redirects with a service token.
    async function resolve(path, init, retry = true) {
        let res, body;
        try {
            tokens ||= serviceAuth.createTokenClient({
                tokenUrl: `${base}/oauth/token`, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret,
                audience: config.network.audience, scope: 'identity.subject.resolve', fetchImpl,
            });
            res = await fetchImpl(`${base}/internal/identity/${path}`, {
                ...init, redirect: 'error', signal: AbortSignal.timeout(3000),
                headers: { 'Content-Type': 'application/json', Accept: 'application/json', ...(await tokens.authHeaders()) },
            });
            if (res.status === 200) body = await res.json();
        } catch { return unavailable(); }
        if (res.status === 401 && retry) { tokens.invalidate(); return resolve(path, init, false); }
        if (res.status === 404 && init.method === 'GET') return null;
        if (!body || typeof body !== 'object') return unavailable();
        return body;
    }

    // A historical link is not a search. Only Network can attest that the name
    // has never belonged to another subject; a current-name answer is insufficient.
    async function legacy(name) {
        const key = lookupKey(name);
        if (!key) return null;
        const body = await resolve(`resolve?legacy_username=${encodeURIComponent(key)}`, { method: 'GET' });
        if (!body) return null;
        if (body.legacy_link !== true || !Number.isSafeInteger(body.network_id) || body.network_id < 1
            || !ids.isSubjectId('user', body.subject_id)
            || !body.current || body.current !== lookupKey(body.current)
            || body.renamed !== (key !== body.current)) return unavailable();
        return { creator_subject: body.subject_id, handle: body.current };
    }

    async function batch(subject_ids) {
        const body = await resolve('resolve-batch', { method: 'POST', body: JSON.stringify({ subject_ids }) });
        if (!body || !body.results || typeof body.results !== 'object') return unavailable();
        return body.results;
    }

    async function many(subjects) {
        const keys = [...new Set(subjects.filter((s) => ids.isSubjectId('user', s)))];
        const out = new Map();
        for (let i = 0; i < keys.length; i += 500) {
            const slice = keys.slice(i, i + 500);
            const results = await batch(slice);
            for (const id of slice) {
                const p = results[id];
                if (p === null) continue;
                if (!p || !p.subject || p.subject.type !== 'user' || p.subject.id !== id) return unavailable();
                if (p.deleted || p.banned || p.merged) continue;
                out.set(id, account(id, p.username, p.display_name, p.identity_version, p.avatar_url || null));
            }
        }
        return out;
    }

    async function requireAccount(id) {
        return (await many([id])).get(id) || missing();
    }

    return { active, legacy, many, requireAccount };
}

module.exports = { createAccounts, lookupKey, label };
