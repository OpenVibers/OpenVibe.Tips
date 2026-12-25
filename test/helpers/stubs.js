'use strict';
/**
 * Stand-ins for the services Tips talks to, each on a random port.
 *
 *   startNetwork()  JWKS, client-credentials token endpoint (scope → cap), user JWTs (signUser), the
 *                   identity map (newUser(name, liveId) → GET /internal/identity/resolve legacy_ids)
 *   startBilling()  /api/v1/intents, /transfers, /transfers/:id/refund with Billing's rules that
 *                   matter here (idempotency keys, funds, self-dealing, capability + audience checks),
 *                   and the billing.transaction.* envelopes it would publish (billing.events)
 *   startEvents()   POST /api/v1/events recording what Tips' outbox relays
 *   (Billing and Events also answer GET /api/health, which /api/ready probes)
 *   startChat()     POST /internal/chat/messages (R1) and /internal/chat/events (R2) recording what the
 *                   chat adapter sends, with Chat's rules: capability per route, one result per key,
 *                   409 for a key reused with another body
 */
const http = require('http');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const { serviceAuth, ids } = require('openvibe-contracts');

function listen(server) {
    return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${server.address().port}`)));
}
function readBody(req) {
    return new Promise((resolve) => { const c = []; req.on('data', (d) => c.push(d)); req.on('end', () => resolve(Buffer.concat(c).toString('utf8'))); });
}
const send = (res, status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

async function startNetwork() {
    // What a service holds for an audience when it asks for no scope (Network issues the token's
    // capabilities from the principal's grants, so the request's scope is only a narrowing).
    const DEFAULT_CAPS = {
        'openvibe.network': ['identity.subject.resolve'],
        'openvibe.chat': ['chat.message.send chat.event.publish'],
    };
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' });
    // The subject-assertion key (ES256): Network publishes it beside the RS256 key, and the stub
    // signs assertions with it so a test can play the caller that carries one.
    const assertionKeys = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const grants = [];
    // The sign-in codes Network issued (openvibe-sdk/sso exchanges one with the PKCE verifier): code → tokens.
    const codes = new Map();
    const legacy = {};
    const resolves = [];
    let issuer = 'http://network.test';
    let n = 100;

    const b64url = (b) => Buffer.from(b).toString('base64url');
    /** A subject assertion, as Network signs it: the person, the audience(s), the services that may carry it. */
    function signAssertion({ subject, audience = 'openvibe.tips', act = 'svc:live', for: forServices, expSec = 60, kid = 'ov-network-assertion-1', jti } = {}) {
        const now = Math.floor(Date.now() / 1000);
        const aud = Array.isArray(audience) ? audience : [audience];
        const header = b64url(JSON.stringify({ alg: 'ES256', typ: 'JWT', kid }));
        const body = b64url(JSON.stringify({
            iss: issuer, sub: subject, aud, act,
            ...(forServices ? { for: forServices } : {}),
            jti: jti || `as_${crypto.randomBytes(8).toString('hex')}`, iat: now, exp: now + expSec,
        }));
        const sig = crypto.sign('sha256', Buffer.from(`${header}.${body}`), { key: assertionKeys.privateKey, dsaEncoding: 'ieee-p1363' });
        return `${header}.${body}.${b64url(sig)}`;
    }
    function signService({ sub = 'svc:live', aud = ['openvibe.tips'], cap = [], expSec = 300 } = {}) {
        const now = Math.floor(Date.now() / 1000);
        return serviceAuth.signServiceToken({ iss: issuer, sub, actor_type: 'service', aud, cap, iat: now, exp: now + expSec, jti: crypto.randomBytes(8).toString('hex') }, privatePem);
    }
    /** A Network user access token (what the browser holds in ov_token). */
    function signUser(u) {
        return jwt.sign({ sub: String(u.networkId || ++n), subject_id: u.subject, username: u.username, display_name: u.display_name || u.username, role: u.role || 'user' },
            privatePem, { algorithm: 'RS256', issuer, expiresIn: '1h' });
    }
    const linkOwners = new Map();
    const people = new Map();
    function newUser(username, liveId) {
        const subject = ids.newId('user');
        if (liveId != null) legacy[String(liveId)] = { subject, username };
        const key = username.toLowerCase();
        // A second issuer makes a historical link ambiguous, even if the name is current.
        linkOwners.set(key, linkOwners.has(key) ? null : subject);
        const u = { subject, username, display_name: username[0].toUpperCase() + username.slice(1) };
        people.set(subject, u);
        return u;
    }

    const server = http.createServer(async (req, res) => {
        const raw = await readBody(req);
        if (req.url === '/api/.well-known/jwks') {
            // Both keys, as Network publishes them: the RS256 session key and the ES256 assertion key.
            const rsa = publicKey.export({ format: 'jwk' });
            const ec = assertionKeys.publicKey.export({ format: 'jwk' });
            return send(res, 200, {
                public_key: publicPem, algorithm: 'RS256',
                keys: [
                    { ...rsa, use: 'sig', alg: 'RS256', kid: 'ov-network-1' },
                    { ...ec, use: 'sig', alg: 'ES256', kid: 'ov-network-assertion-1' },
                ],
            });
        }
        if (req.url === '/oauth/token' && req.method === 'POST') {
            // The Network takes the token grant as JSON (openvibe-sdk/sso) or as a form (the service clients).
            const body = raw.trim().startsWith('{') ? JSON.parse(raw) : Object.fromEntries(new URLSearchParams(raw));
            // A token's capabilities come from the principal's grants for the audience, not from the
            // request: a client that asks for no scope gets the audience's default grants (Network's
            // own token endpoint does the same, so a scope-less client is not left with an empty token).
            const asked = String(body.scope || '').split(/\s+/).filter(Boolean);
            const cap = asked.length ? asked : (DEFAULT_CAPS[String(body.audience || '')] || []);
            grants.push({ ...body, scope: cap.join(' ') || body.scope });
            if (body.client_secret !== 'shh') return send(res, 401, { error: 'invalid_client' });
            // A sign-in's code: the Network answers invalid_grant for a code it never issued.
            if (body.grant_type === 'authorization_code') {
                const c = codes.get(String(body.code || ''));
                if (!c) return send(res, 400, { error: 'invalid_grant', error_description: 'unknown or expired code' });
                codes.delete(String(body.code));
                return send(res, 200, { access_token: c.access_token, refresh_token: c.refresh_token || null, token_type: 'Bearer', expires_in: 300 });
            }
            return send(res, 200, { access_token: signService({ sub: `svc:${body.client_id}`, aud: [body.audience], cap }), token_type: 'Bearer', expires_in: 300 });
        }
        if (req.url === '/internal/subject-assertions' && req.method === 'POST') {
            // The mint route (ADR-003, the 2026-11-06 amendment): a first-party service hands over the
            // person's own token and gets back a 60-second assertion naming the person.
            const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
            if (!v.ok) return send(res, 401, { code: v.code });
            if (!/^svc:[a-z][a-z0-9-]{1,39}$/.test(String(v.claims.sub || ''))) return send(res, 403, { code: 'assertion.not_a_service' });
            const body = JSON.parse(raw || '{}');
            if (!body.user_token) return send(res, 401, { code: 'assertion.no_user_token' });
            let claims;
            try { claims = jwt.verify(String(body.user_token), publicPem, { issuer }); } catch { return send(res, 401, { code: 'assertion.invalid_user_token' }); }
            const subject = claims.subject_id;
            if (body.subject && body.subject !== subject) return send(res, 403, { code: 'assertion.subject_mismatch' });
            const audience = Array.isArray(body.audience) ? body.audience : [body.audience];
            const forServices = [...new Set([v.claims.sub, ...(Array.isArray(body.for) ? body.for : [])])];
            const jti = `as_${crypto.randomBytes(8).toString('hex')}`;
            const assertion = signAssertion({ subject, audience, act: v.claims.sub, for: forServices, jti });
            return send(res, 200, { assertion, subject, audience: body.audience, act: v.claims.sub, for: forServices, jti, expires_in: 60 });
        }
        if (req.url.startsWith('/internal/identity/resolve?') && req.method === 'GET') {
            const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
            if (!v.ok) return send(res, 401, { code: v.code });
            if (!(v.claims.cap || []).includes('identity.subject.resolve')) return send(res, 403, { code: 'capability.denied' });
            resolves.push(req.url);
            const params = new URL(req.url, 'http://x').searchParams;
            if (params.has('legacy_username')) {
                const current = params.get('legacy_username');
                const id = linkOwners.get(current);
                if (!id) return send(res, 404, { code: 'identity.subject_not_found' });
                return send(res, 200, { network_id: 1, subject_id: id, current, renamed: false, legacy_link: true });
            }
            const subject = params.get('subject_id');
            const liveIds = Object.keys(legacy).filter((id) => legacy[id].subject === subject);
            if (!liveIds.length) return send(res, 404, { code: 'identity.subject_not_found' });
            return send(res, 200, { subject: { type: 'user', id: subject }, legacy_ids: liveIds.map((id) => ({ source_system: 'live', source_type: 'user', source_id: id })) });
        }
        if (req.url === '/internal/identity/resolve-batch' && req.method === 'POST') {
            const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: publicPem, issuer, audience: 'openvibe.network' });
            if (!v.ok) return send(res, 401, { code: v.code });
            if (!(v.claims.cap || []).includes('identity.subject.resolve')) return send(res, 403, { code: 'capability.denied' });
            const body = JSON.parse(raw || '{}');
            const results = {};
            if (Array.isArray(body.subject_ids)) {
                for (const id of body.subject_ids) {
                    const u = people.get(id);
                    results[id] = u ? { subject: { type: 'user', id }, username: u.username.toLowerCase(),
                        display_name: u.display_name, identity_version: 1, is_test: Boolean(u.is_test) } : null;
                }
                return send(res, 200, { results });
            }
            for (const id of body.ids || []) {
                const u = body.system === 'live' ? legacy[String(id)] : null;
                results[String(id)] = u ? { subject: { type: 'user', id: u.subject }, username: u.username } : null;
            }
            return send(res, 200, { results });
        }
        send(res, 404, { error: 'not found' });
    });
    const url = await listen(server);
    issuer = url;
    /** A sign-in code the stand-in Network accepts: the code the browser comes back with. */
    function issueCode({ access_token = null, refresh_token = 'refresh_test' } = {}) {
        const code = `code_${crypto.randomBytes(8).toString('hex')}`;
        codes.set(code, { access_token: access_token || signUser({ subject: 'usr_test', username: 'someone' }), refresh_token });
        return code;
    }
    return { url, publicPem, signService, signUser, signAssertion, newUser, legacy, grants, resolves, issueCode, close: () => new Promise((r) => server.close(r)) };
}

/** Billing as Tips sees it. */
async function startBilling(network) {
    const credit = new Map();
    const payable = new Map();
    const txns = new Map();
    const intents = new Map();
    const idem = new Map();
    const calls = [];
    const events = [];
    const state = { down: false };
    const bal = (m, s) => m.get(s) || 0;
    const move = (m, s, d) => m.set(s, bal(m, s) + d);

    function envelope(type, payload, subjectId) {
        return {
            event_id: ids.newId('event'), event_type: type, version: 1, source: 'billing', actor: { type: 'service', id: 'billing' },
            timestamp: new Date().toISOString(), priority: 'important', visibility: 'internal', subject: { type: 'transaction', id: subjectId }, payload,
        };
    }
    const summary = (t) => ({ transaction_id: t.id, type: t.type, test: !!t.test, from_subject: t.from_subject, to_subject: t.to_subject, provider: t.provider || null, metadata: t.metadata, ...(t.reverses_txn ? { reverses_txn: t.reverses_txn } : {}) });
    function record(t, type) { txns.set(t.id, t); const e = envelope(type, summary(t), t.id); events.push(e); return e; }
    const newTxn = (fields) => ({ id: `txn_${ids.ulid()}`, status: 'settled', test: false, created_at: new Date().toISOString(), ...fields });

    function fund(subject, bits) {
        move(credit, subject, bits);
        return record(newTxn({ type: 'purchase', to_subject: subject, provider: 'powerchat', metadata: { bits } }), 'billing.transaction.settled');
    }
    /** The provider paid a checkout: the purchase settles (credit to the buyer) → the settled event. */
    function settlePurchase(intentId, { test = false } = {}) {
        const i = intents.get(intentId);
        move(credit, i.subject.id, i.bits);
        i.status = 'settled';
        return record(newTxn({ type: 'purchase', to_subject: i.subject.id, provider: i.provider, test, metadata: { bits: i.bits, intent_id: i.id } }), 'billing.transaction.settled');
    }
    /** A donation Tips did not start (e.g. Live's own donate flow, or a site-routed PowerChat tip). */
    function foreignDonation({ from, to, amount, provider = null, target = null, message = null, test = false, kind = 'donation' }) {
        if (from) move(credit, from, -amount);
        move(payable, to, amount);
        return record(newTxn({ type: 'donation', from_subject: from || null, to_subject: to, provider, test, metadata: { kind, amount_bits: amount, target, message } }), 'billing.transaction.settled');
    }
    /** Refund a credit-funded transfer (payable → giver credit) outside Tips (operator / Live). */
    function refund(txnId, amount) {
        const o = txns.get(txnId);
        const n = amount || o.metadata.amount_bits;
        move(payable, o.to_subject, -n); move(credit, o.from_subject, n);
        return record(newTxn({ type: 'refund', from_subject: o.to_subject, to_subject: o.from_subject, reverses_txn: o.id, metadata: { amount_bits: n } }), 'billing.transaction.reversed');
    }

    const server = http.createServer(async (req, res) => {
        const raw = await readBody(req);
        if (req.url === '/api/health') return send(res, state.down ? 503 : 200, state.down ? { code: 'billing.unavailable' } : { ok: true, service: 'billing' });
        // Public rates: the Vibes scale (one currency, D13: 2 at par); a test sets state.vibesScale.
        // `payments` as Billing says it (ops/payments-open.js): open unless a test sets state.payments; null leaves it out.
        if (req.method === 'GET' && req.url === '/api/v1/rates') {
            const payments = state.payments === undefined ? { open: true } : state.payments;
            return send(res, state.down || state.ratesDown ? 503 : 200, { currency: 'vibes-bits', bits_per_usd: 100, vibes_scale: state.vibesScale || 0, ...(payments ? { payments } : {}) });
        }
        // The person's wallet, as them (Billing's /api/v1/me/wallet; Network has none, 12-11 UI note #535): the tip form shows
        // their Vibes (UI note #516).
        if (req.method === 'GET' && req.url === '/api/v1/me/wallet') {
            if (!/^Bearer \S+/.test(String(req.headers.authorization || ''))) return send(res, 401, { error: 'sign in' });
            return send(res, 200, { balances: { vibes: { label: 'Vibes', amount: '400', currency: 'vibes-bits', scale: 0 } } });
        }
        const body = raw ? JSON.parse(raw) : {};
        calls.push({ method: req.method, url: req.url, body, key: req.headers['idempotency-key'] || null, assertion: req.headers['x-ov-subject-assertion'] || null });
        if (state.down) return send(res, 503, { code: 'billing.unavailable' });
        const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: network.publicPem, issuer: network.url, audience: 'openvibe.billing' });
        if (!v.ok) return send(res, 401, { code: v.code });
        const need = req.url.startsWith('/api/v1/intents') ? 'billing.intent.create' : 'billing.transfer.create';
        if (!(v.claims.cap || []).includes(need)) return send(res, 403, { code: 'capability.denied', detail: `${need} not granted` });
        const key = req.headers['idempotency-key'];
        if (req.method === 'POST') {
            if (!key) return send(res, 400, { code: 'idempotency.key_required' });
            if (idem.has(key)) return send(res, idem.get(key).status, idem.get(key).body);
        }
        const ok = (status, out) => { idem.set(key, { status, body: out }); return send(res, status, out); };
        if (req.method === 'POST' && req.url === '/api/v1/intents') {
            if (body.kind !== 'purchase') return send(res, 422, { code: 'billing.invalid_input' });
            if (body.bits < 100) return send(res, 422, { code: 'billing.amount_too_small', detail: 'the minimum purchase is 100 bits' });
            // Closed, Billing refuses before any provider is asked, with its words (details.payments); nothing is stored.
            if (state.payments && state.payments.open !== true) return send(res, 409, { code: 'billing.payments_closed', detail: 'Nothing was charged.', details: { payments: state.payments } });
            const id = `pi_${ids.ulid()}`;
            const intent = { id, provider: body.provider, kind: 'purchase', subject: body.subject, bits: body.bits, amount_cents: Math.round(body.bits * 1.5), status: 'created', success_url: body.success_url };
            if (body.provider === 'powerchat') intent.checkout_ref = `pcorder:${id}`;
            intents.set(id, intent);
            return ok(201, { intent, checkout_url: body.provider === 'stripe' ? `https://checkout.stripe.test/${id}` : null });
        }
        if (req.method === 'POST' && req.url === '/api/v1/transfers') {
            const from = body.from.id; const to = body.to.id;
            if (from === to) return send(res, 422, { code: 'billing.self_dealing' });
            if (bal(credit, from) < body.amount) return send(res, 409, { code: 'billing.insufficient_funds', detail: `insufficient credit: ${bal(credit, from)} < ${body.amount} vibes-bits` });
            move(credit, from, -body.amount); move(payable, to, body.amount);
            const t = newTxn({ type: 'donation', from_subject: from, to_subject: to, metadata: { kind: body.kind, amount_bits: body.amount, target: body.target || null, message: body.message || null } });
            record(t, 'billing.transaction.settled');
            return ok(201, { transaction: { ...t, reverses_txn: null } });
        }
        const m = req.url.match(/^\/api\/v1\/transfers\/([^/]+)\/refund$/);
        if (req.method === 'POST' && m) {
            const o = txns.get(m[1]);
            if (!o) return send(res, 404, { code: 'billing.transaction_not_found' });
            refund(o.id, body.amount);
            return ok(201, { transaction: [...txns.values()].pop() });
        }
        send(res, 404, { code: 'not_found' });
    });
    const url = await listen(server);
    return {
        url, credit, payable, txns, intents, calls, events, state, fund, settlePurchase, foreignDonation, refund, envelope,
        transfers: () => calls.filter((c) => c.url === '/api/v1/transfers'),
        close: () => new Promise((r) => server.close(r)),
    };
}

async function startEvents() {
    const published = [];
    const tokens = [];
    const server = http.createServer(async (req, res) => {
        const raw = await readBody(req);
        if (req.url === '/api/health') return send(res, 200, { status: 'ok', service: 'openvibe-events' });
        tokens.push(req.headers.authorization);
        if (req.url === '/api/v1/events' && req.method === 'POST') {
            const b = JSON.parse(raw);
            const list = b.events || [b];
            const results = list.map((e) => { published.push(e); return { event_id: e.event_id, seq: published.length, duplicate: false }; });
            return send(res, 201, b.events ? { results } : results[0]);
        }
        send(res, 404, {});
    });
    const url = await listen(server);
    return { url, published, tokens, close: () => new Promise((r) => server.close(r)) };
}

/** OpenVibe.Chat's typed ingress as Tips' chat adapter uses it (OpenVibe.Chat docs/chat-ingress.md). */
async function startChat(network) {
    const messages = [];   // { key, body } per R1 call Chat applied
    const events = [];     // { key, body } per R2 call Chat applied
    const calls = [];      // every authorized POST: { route, key }
    const state = { fail: null, failEvents: null };
    const seen = new Map();
    const CAP = { '/internal/chat/messages': 'chat.message.send', '/internal/chat/events': 'chat.event.publish' };
    const server = http.createServer(async (req, res) => {
        const raw = await readBody(req);
        const cap = CAP[req.url];
        if (!cap || req.method !== 'POST') return send(res, 404, {});
        const v = serviceAuth.verifyServiceToken(String(req.headers.authorization || '').slice(7), { publicKey: network.publicPem, issuer: network.url, audience: 'openvibe.chat' });
        if (!v.ok) return send(res, 401, { ok: false, error: v.code });
        if (!(v.claims.cap || []).includes(cap)) return send(res, 403, { ok: false, error: 'capability.denied' });
        const body = JSON.parse(raw || '{}');
        calls.push({ route: req.url, key: body.key });
        const fail = req.url === '/internal/chat/events' ? state.failEvents || state.fail : state.fail;
        if (fail) return send(res, fail, { ok: false, error: 'stub refusal' });
        if (!body.key || !/^[A-Za-z0-9:._-]{1,160}$/.test(body.key)) return send(res, 400, { ok: false, error: 'A valid idempotency key is required' });
        const id = `${v.claims.sub}|${req.url}|${body.key}`;
        if (seen.has(id)) {
            const old = seen.get(id);
            if (old.raw !== JSON.stringify(body)) return send(res, 409, { ok: false, error: 'Idempotency key reused with a different body' });
            return send(res, 200, old.out);
        }
        let out;
        if (req.url === '/internal/chat/messages') { messages.push({ key: body.key, body }); out = { ok: true, id: messages.length }; } else { events.push({ key: body.key, body }); out = { ok: true }; }
        seen.set(id, { raw: JSON.stringify(body), out });
        return send(res, 200, out);
    });
    const url = await listen(server);
    return { url, messages, events, calls, state, close: () => new Promise((r) => server.close(r)) };
}

module.exports = { startNetwork, startBilling, startEvents, startChat, startVip };

/**
 * OpenVibe.VIP as Tips sees it: POST /api/v1/entitlements/check (the membership answer for a pair)
 * and GET /api/v1/creators/:ref (the creator's page and their plans). The caller presents the service
 * token the Network issues for the client `tips` (audience openvibe.vip, capability
 * vip.entitlement.check); without that capability the answers are refused, as VIP refuses them.
 */
async function startVip() {
    const state = { answers: new Map(), creators: new Map(), calls: [], creatorCalls: [], down: false };
    const server = http.createServer((req, res) => {
        let raw = '';
        req.on('data', (c) => { raw += c; });
        req.on('end', () => {
            if (state.down) { req.socket.destroy(); return; }
            const send = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)); };
            const claims = claimsOf(req.headers.authorization);
            if (!claims) return send(401, { code: 'token.missing' });
            if (!(claims.aud || []).includes('openvibe.vip')) return send(401, { code: 'token.invalid' });
            if (!(claims.cap || []).includes('vip.entitlement.check')) return send(403, { code: 'capability.denied' });
            if (req.url.startsWith('/api/v1/entitlements/check') && req.method === 'POST') {
                const b = JSON.parse(raw || '{}');
                state.calls.push(b);
                const answer = state.answers.get(b.subject + '|' + b.creator);
                return send(200, {
                    member: { type: 'user', id: b.subject }, creator: { type: 'user', id: b.creator },
                    ...(answer || { status: 'inactive', active: false, expires_at: null, membership: null }),
                });
            }
            if (req.url.startsWith('/api/v1/creators/') && req.method === 'GET') {
                const ref = decodeURIComponent(req.url.slice('/api/v1/creators/'.length).split('?')[0]);
                state.creatorCalls.push(ref);
                const c = state.creators.get(ref);
                if (!c) return send(404, { code: 'vip.creator_not_found' });
                return send(200, { creator: { username: c.username, subject: c.subject || { type: 'user', id: ref } }, plans: c.plans || [] });
            }
            return send(404, { code: 'not_found' });
        });
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    return { state, server, url: 'http://127.0.0.1:' + server.address().port, close: () => new Promise((r) => server.close(r)) };
}

/** The claims of a service token (its signature is the Network's business; the capability is ours). */
function claimsOf(header) {
    const raw = String(header || '').replace(/^Bearer /i, '');
    const part = raw.split('.')[1];
    if (!part) return null;
    try { return JSON.parse(Buffer.from(part, 'base64url').toString('utf8')); } catch { return null; }
}
