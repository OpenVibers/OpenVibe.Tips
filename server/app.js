'use strict';

/**
 * OpenVibe.Tips — creator support: tips, goals, paid messages, TTS and media requests, overlays.
 * Express app factory; server/index.js listens, tests build their own instance.
 *
 *   GET  /api/health, /api/ready, /release.json, /metrics (direct loopback callers only)
 *   /api/v1/*                     API (service tokens + user tokens, see api/v1.js)
 *   POST /internal/events         Billing settlement events from OpenVibe.Events (signed webhook + inbox)
 *   /auth/*                       Network SSO session for the pages
 *   /overlay/:token[/events|/state]  overlays (scoped revocable tokens)
 *   /, /dashboard, /receipts, /:handle …  server-rendered pages
 *
 * createApp({ config, db, valkey, registry, keys, billing, adapters, now, fetchImpl, log }) — everything injectable.
 * `db` is an openvibe-sdk/db handle with the schema migrated (server/index.js migrates at boot; tests
 * pass a PGlite one); `valkey` an openvibe-sdk/valkey handle or null (everything shared stays in this
 * process).
 */
const path = require('path');
const express = require('express');
const cookieParser = require('cookie-parser');
const { http } = require('openvibe-contracts');
const { isLoopbackDirect } = require('openvibe-shared/metrics');
const cache = require('openvibe-shared/cache-policy');
const { createIndexNow } = require('openvibe-shared/indexnow');
const analytics = require('openvibe-sdk/analytics');
const { loadConfig } = require('./config');
const { openDb } = require('./db');
const { createKeyProvider, createUserAuth } = require('./network');
const { createBillingClient } = require('./billing-client');
const { createVip } = require('./vip/client');
const { LEGACY_READ_UNAVAILABLE } = require('./clients/accounts');
const { createAdapters } = require('./delivery');
const { createTipsOutbox } = require('./events/outbox');
const { consumerRouter } = require('./events/consumer');
const accountDataLib = require('./domain/account-data');
const { createNetworkSender } = require('openvibe-sdk/account-data');
const { createDomain } = require('./domain');
const { createApiAuth } = require('./api/auth');
const { v1Router } = require('./api/v1');
const { createActorLimits } = require('./api/actor-limits');
const { createSessionRoutes } = require('./web/session');
const { createWebRoutes } = require('./web/routes');
const { createLayout, assetVersion } = require('./web/layout');
const pages = require('./web/pages');
const { inputError, TipsError } = require('./util');
const { createTipsReadiness, registerTipsGauges } = require('./observability');

const VERSION = require('../package.json').version;
const PUBLIC_DIR = path.join(__dirname, '..', 'public');

function createApp(opts = {}) {
    const config = opts.config || loadConfig();
    const db = opts.db || openDb(config);
    const valkey = opts.valkey || null;
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const log = opts.log || console;
    const now = opts.now || (() => Date.now());
    const keys = opts.keys || createKeyProvider(config, { fetchImpl, log });
    const userAuth = createUserAuth(config, keys);
    const billing = opts.billing || createBillingClient(config, { fetchImpl });
    const adapters = opts.adapters || createAdapters(config, { fetchImpl });
    // OpenVibe.VIP: the gate of the members-only posts (server/vip/client.js). Fails closed without a
    // client secret or without the Network grant "tips vip.entitlement.check openvibe.vip".
    const vip = opts.vip || createVip(config, { fetchImpl, now, log });
    const outbox = opts.outbox || createTipsOutbox({ db, config, fetchImpl: opts.eventsFetch, now, log });
    // IndexNow (openvibe-shared/indexnow): created once at boot from INDEXNOW_KEY; unset → off (nothing
    // mounted, nothing sent). The key file is served at /<key>.txt and the profile change pings the
    // engines when a creator's public page appears, changes or goes away.
    const indexnow = opts.indexnow || createIndexNow({ host: config.baseUrl, key: config.indexnow.key, ...(fetchImpl ? { fetch: fetchImpl } : {}), log });
    const domain = createDomain({ db, config, outbox, billing, adapters, valkey, now, log, indexnow, vip, fetchImpl });
    const apiAuth = createApiAuth({ config, keys, userAuth });
    const release = require('openvibe-shared/release').createRelease({ service: 'tips', root: path.join(__dirname, '..') });
    require('./web/layout').setRelease(release.release);
    const layout = createLayout({ config, release });

    const app = express();
    // Request analytics (openvibe-sdk analytics.forService), before every route: null and nothing mounted without
    // ANALYTICS_INGEST_URL or in a drill (TIPS_DRILL); null with one log line without the client secret or the visitor key.
    const traffic = analytics.forService({
        service: 'OpenVibe.Tips', baseUrl: config.baseUrl, networkUrl: config.network.internalUrl,
        clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, mounts: ['/api/v1', '/auth', '/internal'],
        ingestUrl: config.analytics.ingestUrl, visitorKey: config.analytics.visitorKey, drill: config.analytics.drill,
        log, ...(opts.fetchImpl ? { fetch: opts.fetchImpl } : {}),
    });
    if (traffic) app.use(traffic);
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('tips');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths });
    });
    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxy);
    // HTTP golden signals by route template, process metrics, release_info; GET /metrics answers
    // direct loopback callers only (Track O). An overlay's SSE stream is a session, not a request.
    // The Tips gauges are read from the database just before a direct scrape renders (one query).
    const registry = opts.registry || require('openvibe-shared/metrics').createRegistry();
    const gauges = registerTipsGauges(registry, { db, now, log });
    app.get('/metrics', (req, res, next) => (isLoopbackDirect(req) ? gauges.refresh().then(() => next(), () => next()) : next()));
    const metrics = require('openvibe-shared/metrics').instrument(app, {
        service: 'tips', release: release.release, registry, skip: (req) => /^\/overlay\/[^/]+\/events$/.test(req.path),
    });
    // Request telemetry (openvibe-sdk/service): a no-op until server/index.js calls telemetry.init(); an overlay's event
    // stream lasts as long as the overlay is open, so it is not a request latency (as for the metrics above).
    { const { telemetry } = require('openvibe-sdk/service'); app.use((req, res, next) => (/^\/overlay\/[^/]+\/events$/.test(req.path) ? next() : telemetry.middleware(req, res, next))); }
    app.use(http.middleware());
    app.use((req, res, next) => {
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
        // Pages frame nothing but the Network's /sso/check; overlays are loaded by OBS, not framed by sites.
        // connect-src openvibe.events: release notifications (release-watch's EventSource, openvibe-shared 1.17).
        res.setHeader('Content-Security-Policy', [
            "default-src 'self'", "script-src 'self' 'unsafe-inline' https://openvibe.network https://static.cloudflareinsights.com", "style-src 'self' 'unsafe-inline' https://openvibe.network",
            // The navbar's Messages count asks Chat (openvibe-shared 4.130.0).
            "img-src 'self' data: https:", "media-src 'self' https:", "connect-src 'self' https://openvibe.chat https://openvibe.network https://openvibe.media https://openvibe.events https://cloudflareinsights.com", "frame-src 'self' https://openvibe.network https://openvibe.chat",
            "frame-ancestors 'self'", "object-src 'none'", "base-uri 'self'", "form-action 'self' https://openvibe.network https:",
        ].join('; '));
        next();
    });
    app.use(cookieParser());

    app.get('/api/health', (req, res, next) => outbox.status().then((events) => res.json({
        ok: true, service: 'tips', version: VERSION, chat_adapter: config.chat.adapter, events,
    }), next));
    // Readiness (openvibe-shared/ready): 503 only when the database fails; Valkey, the Network key,
    // Billing and Events are optional and degrade it (see observability.js).
    const readiness = createTipsReadiness({ db, valkey, keys, config, outbox, release: release.release, fetchImpl });
    app.get('/api/ready', readiness.handler);
    // GET /release.json (ADR-016) and POST /release-metrics: open tabs' update reports into /metrics.
    release.mount(app, { registry: metrics.registry });

    // Account export and deletion (ADR-033, domain/account-data.js), pushed to Network's internal routes with Tips' own
    // client-credentials token; a test injects a stand-in through opts.accountSend.
    const accountData = accountDataLib.create({ domain, log });
    const accountSend = opts.accountSend || (config.oauth.clientSecret
        ? createNetworkSender({ networkInternalUrl: config.network.internalUrl, clientId: config.oauth.clientId, clientSecret: config.oauth.clientSecret, fetch: fetchImpl })
        : null);
    const consumer = consumerRouter({ domain, config, log, accountData, accountSend });
    // Service-to-service only: OpenVibe.Events calls 127.0.0.1:4610 directly; anything that came
    // through nginx carries X-Forwarded-For and is refused (the signature is checked as well).
    app.use('/internal', (req, res, next) => (req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || req.headers['cf-connecting-ip']
        ? http.sendProblem(res, 404, 'not_found', { ctx: req.ov }) : next()), consumer.router);
    // Per-actor limits on /api/v1 (api/actor-limits.js), counted once apiAuth resolved the caller.
    // opts.limitsNow: the limiter's clock (tests).
    const limits = createActorLimits({ config, valkey, now: opts.limitsNow || now, registry: metrics.registry, log });
    // Subject assertions on the money routes (ADR-003, the 2026-11-06 amendment; plan H1).
    // The registry carries the counters: the number of per-person calls that still come without an
    // assertion is what the flag plan waits for.
    const subjectAssertion = require('./api/subject-assertion').createSubjectAssertion({ config, log, registry: metrics.registry });
    app.use('/api/v1', express.json({ limit: '64kb' }), (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); }, apiAuth.middleware, v1Router({ domain, apiAuth, limits, subjectAssertion }));
    app.use('/auth', createSessionRoutes(config, userAuth, { fetchImpl, log }));
    { const legal = require('openvibe-shared/legal'); app.get(legal.PATHS, legal.handler({ id: 'tips', service: 'tips', host: 'openvibe.tips', name: 'OpenVibe.Tips', profile: 'ugc' })); }

    // This site's own pinned copy of the OpenVibe Frame's browser files (openvibe-shared/serve).
    app.use('/shared', require('openvibe-shared/serve').handler());
    // GET /<key>.txt — the IndexNow key file (only when a key is configured; it serves itself).
    if (indexnow.enabled) app.use(indexnow.keyFile);
    app.use(express.static(PUBLIC_DIR, {
        index: false, redirect: false,
        setHeaders(res, filePath) {
            const rel = path.relative(PUBLIC_DIR, filePath).split(path.sep).join('/');
            const v = res.req && res.req.query && res.req.query.v;
            res.setHeader('Cache-Control', cache.assetHeaders(rel, { hashed: v && v === assetVersion(rel) }));
        },
    }));
    const liveNow = opts.liveNow || require('./clients/live-now').createLiveNow({ config, fetchImpl: opts.fetchImpl, log });
    const agentPages = require('./agent-pages').createAgentPages({ domain, config, layout, liveNow });
    const agent = require('openvibe-shared/agent-layer');
    const unverified = (res) => res.status(503).type('text').send('The account could not be verified. Try again shortly.');
    const notPublic = (res) => res.status(404).type('text').send('This creator page is unavailable.');
    // Every legacy creator GET (including Markdown) could be a saved payment link.
    // Network denials are final. Before first reuse only, an outage may show the
    // existing local *public* page, in place, without a payment form or redirect.
    app.use(async (req, res, next) => {
        if (!['GET', 'HEAD'].includes(req.method) || req.path === '/index.md') return next();
        const match = /^\/(@?)([A-Za-z0-9_.-]{1,40}?)(\/goals|\/supporters)?(\.md)?\/?$/.exec(req.path);
        if (!match || (!match[1] && !domain.profiles.normalizeHandle(match[2]))) return next();
        res.set('Cache-Control', 'private, no-store');
        try {
            const link = await domain.legacyLink(match[2]);
            if (link === LEGACY_READ_UNAVAILABLE) {
                if (req.method !== 'GET' || match[3] || config.legacyProfileStrict || config.networkUsernames) return unverified(res);
                const p = await domain.profiles.legacyPublicRead(db, match[2]);
                const page = await agentPages.renderReadOnlyCreator(p);
                if (!page) return unverified(res);
                const markdown = match[4] || req.query.format === 'markdown'
                    || (req.get('accept') && req.accepts(['html', 'text/markdown']) === 'text/markdown');
                const canonical = layout.abs(`/u/${p.creator_subject}`);
                const body = markdown ? agent.markdownTwin({ ...page, canonical }) : page.html;
                res.vary('Accept').set('X-Robots-Tag', 'noindex, nofollow').status(200)
                    .type(markdown ? 'text/markdown; charset=utf-8' : 'text/html; charset=utf-8');
                return res.end(body);
            }
            const p = link && await domain.profiles.bySubject(db, link.creator_subject);
            if (!p || !p.page_enabled || (match[3] === '/supporters' && !p.page.supporters_page)) {
                return notPublic(res);
            }
            if (p.handle !== link.handle) {
                return unverified(res);
            }
            const query = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';
            return res.redirect(302, `/u/${p.creator_subject}${match[3] || ''}${match[4] || ''}${query}`);
        } catch (e) { return next(e); }
    });
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json and the Markdown twins of the
    // public pages (server/agent-pages.js). The pages keep their own routes — a signed-in viewer's tip form,
    // account bar and anti-forgery token are theirs — so only the manifest and twin requests reach this
    // mount; the pages advertise the twin themselves (web/layout.js and web/routes.js).
    const webRoutes = createWebRoutes({ domain, config, layout, userAuth, liveNow });
    const agentLayer = express();
    agent.mount(agentLayer, {
        descriptor: require('./agent-descriptor'),
        render: agentPages.renderPublicPage,
    });
    app.use((req, res, next) => {
        const twin = req.path.endsWith('.md') || (req.query && req.query.format === 'markdown') || String(req.headers.accept || '').includes('text/markdown');
        if (req.path !== '/.well-known/agent.json' && !twin) return next();
        return agentLayer(req, res, next);
    });
    app.use(webRoutes);

    app.use((req, res) => {
        if (req.path.startsWith('/api/') || req.path.startsWith('/internal/')) return http.sendProblem(res, 404, 'not_found', { ctx: req.ov });
        return res.status(404).type('html').set({ 'Cache-Control': 'private, no-cache', Vary: 'Cookie' })
            .send(layout.page({ title: 'Not found', robots: 'noindex', body: pages.errorPage({ status: 404, title: 'Nothing here', message: 'That page does not exist.' }) }));
    });
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        if (err && err.type === 'entity.parse.failed') return http.sendProblem(res, 400, 'request.malformed_json', { ctx: req.ov });
        if (err && err.type === 'entity.too.large') return http.sendProblem(res, 413, 'request.too_large', { ctx: req.ov });
        if (err instanceof TipsError && err.code === 'tips.identity_unavailable' && !res.headersSent) {
            res.set('Cache-Control', 'private, no-store');
            if (req.path.startsWith('/api/')) return http.sendProblem(res, 503, err.code, { ctx: req.ov });
            return res.status(503).type('text').send('The account could not be verified. Try again shortly.');
        }
        const refused = inputError(err);
        if (refused && !res.headersSent) {
            if (req.path.startsWith('/api/')) return http.sendProblem(res, 422, refused.code, { detail: refused.detail, ctx: req.ov });
            return res.status(400).type('html').send(layout.page({ title: 'Not accepted', robots: 'noindex', body: pages.errorPage({ status: 400, title: 'That could not be saved', message: refused.detail }) }));
        }
        log.error('[Tips] unhandled error:', err);
        if (res.headersSent) return undefined;
        if (req.path.startsWith('/api/')) return http.sendProblem(res, 500, 'tips.internal', { ctx: req.ov });
        return res.status(500).type('html').set({ 'Cache-Control': 'private, no-cache', Vary: 'Cookie' })
            .send(layout.page({ title: 'Error', robots: 'noindex', body: pages.errorPage({ status: 500, title: 'Something went wrong', message: 'This one is on us. Please try again.' }) }));
    });

    Object.assign(app.locals, { config, db, valkey, domain, keys, outbox, adapters, billing, vip, consumer, metrics, indexnow, accountData, traffic });
    return app;
}

module.exports = { createApp, VERSION };
