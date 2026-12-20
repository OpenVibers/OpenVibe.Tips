'use strict';

/**
 * Server request analytics (plan-analytics-1219 P1): Tips' HTTP requests counted by
 * openvibe-sdk/analytics and delivered to Network's P1 ingest (POST /api/v1/analytics/ingest, the
 * network.analytics.ingest cap), like the Events outbox: env-gated and created once at boot. Unset
 * ANALYTICS_INGEST_URL (tests, drills, not yet turned on) → null and nothing is mounted. Configured
 * but half-set (no 32-byte ANALYTICS_VISITOR_KEY, or no service token) → null with one warning: a
 * service must never fail to boot over counting. The collector itself never throws into a request,
 * hashes visitors with the daily-rotating key (never a raw address) and names no account on its own.
 * Turning it on for real is Claude's step: the ingest grant for Tips' principal in Network's
 * deployment config, then the env here.
 */
const { collect } = require('openvibe-sdk/analytics');
const { serviceAuth } = require('openvibe-contracts');

function createAnalyticsCollector({ config, fetchImpl, log = console, env = process.env } = {}) {
    const ingestUrl = env.ANALYTICS_INGEST_URL || '';
    if (!ingestUrl) return null;
    try {
        const internalUrl = config.network && config.network.internalUrl;
        const tokens = config.oauth.clientSecret && internalUrl
            ? serviceAuth.createTokenClient({
                tokenUrl: `${internalUrl}/oauth/token`, clientId: config.oauth.clientId,
                clientSecret: config.oauth.clientSecret, audience: 'openvibe.network',
                scope: 'network.analytics.ingest', fetchImpl,
            })
            : null;
        let site = 'openvibe.tips';
        try { site = new URL(config.baseUrl).hostname || site; } catch { /* keep the canonical Tips host */ }
        return collect({
            ingestUrl, site, fetch: fetchImpl,
            visitorKey: env.ANALYTICS_VISITOR_KEY,
            getServiceToken: async () => {
                if (!tokens) throw new Error('Tips has no service token (OV_OAUTH_CLIENT_SECRET / Network internal URL), so analytics cannot be sent');
                const headers = await tokens.authHeaders();
                const m = /^Bearer (.+)$/.exec(headers.Authorization || '');
                if (!m) throw new Error('analytics service token unavailable');
                return m[1];
            },
        });
    } catch (e) {
        log.warn(`[Tips] analytics collector off: ${e.message} (set ANALYTICS_INGEST_URL and a 32-byte ANALYTICS_VISITOR_KEY to turn it on)`);
        return null;
    }
}

module.exports = { createAnalyticsCollector };
