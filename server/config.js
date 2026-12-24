'use strict';

/**
 * OpenVibe.Tips configuration. Everything comes from the environment (.env in development,
 * /etc/openvibe/tips.env in production). loadConfig(env) is pure so tests build their own.
 *
 * Tips never moves money (ADR-012): amounts here are product limits (minimums, message lengths),
 * never prices or rates. Prices and the value of a bit are Billing's.
 */
require('dotenv').config();
const crypto = require('crypto');

const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const bool = (v, d = false) => (v == null || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const explicitlyOff = (v) => ['', '0', 'false', 'no', 'off'].includes(String(v ?? '').toLowerCase());
const trim = (u) => String(u || '').replace(/\/+$/, '');
const list = (v) => String(v || '').split(',').map((s) => s.trim()).filter(Boolean);

function loadConfig(env = process.env) {
    const nodeEnv = env.NODE_ENV || 'development';
    const isProduction = nodeEnv === 'production';
    const port = int(env.PORT, 4610);
    const networkUrl = trim(env.OV_NETWORK_URL || 'https://openvibe.network');
    const baseUrl = trim(env.BASE_URL || (isProduction ? 'https://openvibe.tips' : `http://localhost:${port}`));
    const chatAdapter = String(env.TIPS_CHAT_ADAPTER || (nodeEnv === 'production' ? 'none' : 'test')).toLowerCase();
    return {
        nodeEnv,
        isProduction,
        port,
        host: env.HOST || '127.0.0.1',
        baseUrl,
        trustProxy: env.TRUST_PROXY != null ? Number(env.TRUST_PROXY) : 1,

        // PostgreSQL (ADR-035; OpenVibe.Host's data role writes all four into /etc/openvibe/tips.env):
        // DATABASE_URL is the pooled runtime role through PgBouncer (transaction mode), DATABASE_DIRECT_URL
        // the owner role on a direct connection, for migrations at boot.
        db: {
            url: env.DATABASE_URL || '',
            directUrl: env.DATABASE_DIRECT_URL || '',
        },
        // Valkey: shared, never authoritative (per-actor limit counters, overlay fan-out between
        // processes, overlay stream slots). Unset: all of it stays in this process (one process only).
        valkey: {
            url: env.VALKEY_URL || '',
            prefix: env.VALKEY_PREFIX || 'ov:tips:',
        },
        // Identity: service tokens and user tokens are RS256 JWTs signed by OpenVibe.Network.
        // Enable only after Network serves versioned subject and current-name projections.
        networkUsernames: bool(env.TIPS_NETWORK_USERNAMES),
        // Set on all instances before first reuse and keep on through rollback.
        legacyProfileStrict: ![env.TIPS_LEGACY_PROFILE_STRICT, env.NETWORK_USERNAME_ENABLED, env.TIPS_NETWORK_USERNAMES].every(explicitlyOff),
        network: {
            url: networkUrl,
            internalUrl: trim(env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000'),
            issuer: trim(env.OV_NETWORK_ISSUER || networkUrl),
            publicKey: env.OV_NETWORK_PUBLIC_KEY ? env.OV_NETWORK_PUBLIC_KEY.replace(/\\n/g, '\n') : null,
            // Tips' service tokens for the Network's own API (identity.subject.resolve: a creator's Chat room).
            audience: env.OV_NETWORK_AUDIENCE || 'openvibe.network',
        },
        audience: env.TIPS_AUDIENCE || 'openvibe.tips',
        // Subject assertions (ADR-003, the 2026-11-06 amendment; plan H1): a route that names a
        // person carries the person's own Network-signed assertion (X-OV-Subject-Assertion).
        // TIPS_REQUIRE_SUBJECT_ASSERTION=on refuses the old way (the service vouching for its
        // person) and turns the check on for every route that names a person.
        subjectAssertion: {
            required: String(env.TIPS_REQUIRE_SUBJECT_ASSERTION || 'off').toLowerCase() === 'on',
        },
        // Tips' own client credentials (client `tips` in the Network): service tokens for Billing,
        // Events, Chat (delivery) and the Network; and the OAuth code flow for browser sign-in.
        oauth: {
            clientId: env.OV_OAUTH_CLIENT_ID || 'tips',
            clientSecret: env.OV_OAUTH_CLIENT_SECRET || '',
            redirectUri: env.OV_OAUTH_REDIRECT_URI || `${baseUrl}/auth/callback`,
            scope: env.OV_OAUTH_SCOPE || 'profile',
        },
        cookies: { secure: env.COOKIE_SECURE != null ? bool(env.COOKIE_SECURE) : isProduction },
        // Signs the anti-forgery tokens of the server-rendered forms. Every process must use the same
        // one (a form rendered by one process is posted to another), so without TIPS_FORM_SECRET it is
        // derived from the client secret; only with neither is it per process (development).
        formSecret: env.TIPS_FORM_SECRET
            || (env.OV_OAUTH_CLIENT_SECRET ? crypto.createHmac('sha256', env.OV_OAUTH_CLIENT_SECRET).update('openvibe.tips form secret').digest('hex') : ''),

        billing: {
            url: trim(env.BILLING_URL || 'http://127.0.0.1:4600'),
            audience: env.BILLING_AUDIENCE || 'openvibe.billing',
            // Checkout providers Tips offers (must be enabled on Billing too).
            providers: list(env.TIPS_CHECKOUT_PROVIDERS || 'powerchat'),
            // Billing's minimum purchase; a checkout tip below it is refused here with a clear message.
            minPurchaseBits: int(env.TIPS_MIN_CHECKOUT_BITS, 100),
            retryMs: int(env.TIPS_BILLING_RETRY_MS, 30_000),
            // Billing answers a PowerChat intent with a checkout_ref (pcorder:…) instead of a URL. When
            // set, this template turns it into the link: {ref}, {cents} and {bits} are filled in.
            powerchatLinkTemplate: env.TIPS_POWERCHAT_LINK_TEMPLATE || '',
        },

        // OpenVibe.VIP: the gate of the members-only posts (server/vip/client.js). A service token for
        // audience openvibe.vip with the capability vip.entitlement.check — the Network needs the grant
        // "tips vip.entitlement.check openvibe.vip"; without it every answer is a denial (fail-closed).
        vip: {
            url: trim(env.TIPS_VIP_URL || 'http://127.0.0.1:4620'),
            publicUrl: trim(env.TIPS_VIP_PUBLIC_URL || 'https://openvibe.vip'),
            audience: env.TIPS_VIP_AUDIENCE || 'openvibe.vip',
            timeoutMs: int(env.TIPS_VIP_TIMEOUT_MS, 2000),
            ttlMs: int(env.TIPS_VIP_CACHE_TTL_MS, 30_000),
            denyTtlMs: int(env.TIPS_VIP_DENY_TTL_MS, 10_000),
            unavailableTtlMs: int(env.TIPS_VIP_UNAVAILABLE_TTL_MS, 2_000),
            plansTtlMs: int(env.TIPS_VIP_PLANS_TTL_MS, 60_000),
        },

        events: {
            url: trim(env.EVENTS_URL || ''),
            intervalMs: int(env.EVENTS_RELAY_INTERVAL_MS, 2000),
            // Signing secret(s) of Tips' OpenVibe.Events subscription (billing.transaction.*).
            // Comma-separated so a rotation can accept the old and the new value.
            webhookSecrets: list(env.TIPS_EVENTS_SECRET),
        },

        // Chat delivery (paid messages, TTS, media requests, the tip line):
        //   chat       OpenVibe.Chat's /internal/chat/messages and /internal/chat/events (server/delivery/chat.js)
        //   test       recorded here, nothing leaves the process (development, tests)
        //   none       no chat effects are created
        chat: {
            adapter: ['chat', 'test', 'none'].includes(chatAdapter) ? chatAdapter : 'none',
            url: trim(env.TIPS_CHAT_URL || 'http://127.0.0.1:4400'),
            audience: env.CHAT_AUDIENCE || 'openvibe.chat',
            maxAttempts: int(env.TIPS_DELIVERY_MAX_ATTEMPTS, 6),
            backoffMs: list(env.TIPS_DELIVERY_BACKOFF_MS || '2000,10000,60000,300000,900000').map(Number),
        },

        overlays: {
            // A delivery no overlay received within this window is recorded failed (tips.overlay.failed).
            ttlMs: int(env.TIPS_OVERLAY_TTL_MS, 10 * 60 * 1000),
            heartbeatMs: int(env.TIPS_OVERLAY_HEARTBEAT_MS, 25_000),
            replayLimit: int(env.TIPS_OVERLAY_REPLAY_LIMIT, 50),
            // Open event streams per overlay token: an OBS scene or two, not a leaked link's flood.
            maxStreamsPerToken: int(env.TIPS_OVERLAY_MAX_STREAMS, 10),
        },

        // IndexNow (openvibe-shared/indexnow): when INDEXNOW_KEY is set the key file is served at
        // /<key>.txt and a creator's public page appearing, changing or going away pings the engines.
        // Unset: off — nothing is mounted and nothing is sent.
        indexnow: { key: env.INDEXNOW_KEY || '' },

        limits: {
            maxBits: int(env.TIPS_MAX_BITS, 10_000_000),         // Billing's maximum
            messageChars: int(env.TIPS_MESSAGE_CHARS, 300),        // Live's donation message limit
            ttsHardCap: int(env.TIPS_TTS_HARD_CAP, 1200),          // Live's hard TTS length cap
            goalTitleChars: 120,                                   // Live's goal title limit
            pendingCheckouts: int(env.TIPS_MAX_PENDING_CHECKOUTS, 20), // unpaid checkouts per supporter per day
        },

        // Per-actor limits on /api/v1 (server/api/actor-limits.js, roadmap WS-R task 4): the reads one
        // caller may make per minute and per hour. Payments and other writes set tighter numbers in api/v1.js.
        actorLimits: {
            minute: Math.max(1, int(env.TIPS_LIMITS_MINUTE, 120)),
            hour: Math.max(1, int(env.TIPS_LIMITS_HOUR, 3000)),
        },

        // Request analytics (openvibe-sdk analytics.forService, server/app.js): off without ANALYTICS_INGEST_URL and in a
        // restore drill (TIPS_DRILL=1); with it, ANALYTICS_VISITOR_KEY (32 bytes, unpadded base64url) and the client
        // secret with Network's network.analytics.ingest grant, or it stays off with one log line.
        analytics: {
            ingestUrl: String(env.ANALYTICS_INGEST_URL || '').trim(),
            visitorKey: String(env.ANALYTICS_VISITOR_KEY || '').trim(),
            drill: bool(env.TIPS_DRILL),
        },
        jobs: {
            enabled: env.TIPS_JOBS !== 'off',
            intervalMs: int(env.TIPS_JOBS_INTERVAL_MS, 2000),
        },
        liveUrl: trim(env.LIVE_URL || 'https://openvibe.live'),
        // The front page's "Live now" (clients/live-now.js): Live's public stream list. Off in tests unless asked for.
        liveNow: env.TIPS_LIVE_NOW ? env.TIPS_LIVE_NOW === 'on' : nodeEnv !== 'test',
        // Media requests Tips accepts (the media queue owner re-checks them).
        mediaHosts: list(env.TIPS_MEDIA_HOSTS || 'youtube.com,www.youtube.com,m.youtube.com,music.youtube.com,youtu.be'),
    };
}

module.exports = { loadConfig };
