'use strict';
/**
 * The network term registry read for Tips' /glossary page (plan-link-graph-1218 piece 7):
 * Network owns the registry (GET /api/v1/terms, versioned and cached there); Tips renders
 * the index. One in-process cache: a fresh entry serves without a fetch, a failed refresh
 * serves the last good entry rather than blanking a public page, and with no entry at all
 * the failure propagates so the route answers honestly instead of inventing terms.
 * Entries without a label or an https target URL are dropped here, never rendered.
 */
const HTTPS = /^https:\/\//;

function cleanTerm(t) {
    if (!t || typeof t !== 'object') return null;
    const label = typeof t.label === 'string' ? t.label.trim() : '';
    const url = typeof t.url === 'string' ? t.url.trim() : '';
    if (!label || !HTTPS.test(url)) return null;
    return {
        id: typeof t.id === 'string' ? t.id : '',
        label,
        url,
        summary: typeof t.summary === 'string' ? t.summary.trim() : '',
        site: typeof t.site === 'string' ? t.site.trim() : '',
        kind: typeof t.kind === 'string' && t.kind.trim() ? t.kind.trim() : 'concept',
        aliases: Array.isArray(t.aliases) ? t.aliases.filter((a) => typeof a === 'string' && a.trim()).map((a) => a.trim()) : [],
    };
}

function createTermsClient({ networkUrl, fetchImpl = null, ttlMs = 10 * 60 * 1000, timeoutMs = 5000, now = Date.now } = {}) {
    let cache = null; // { at, version, terms }
    async function list() {
        if (cache && now() - cache.at < ttlMs) return cache;
        const fetchFn = fetchImpl || globalThis.fetch;
        try {
            const res = await fetchFn(`${networkUrl}/api/v1/terms`, {
                headers: { accept: 'application/json' }, signal: AbortSignal.timeout(timeoutMs),
            });
            if (!res || !res.ok) throw new Error(`terms registry answered ${res && res.status}`);
            const data = await res.json();
            if (!data || !Array.isArray(data.terms)) throw new Error('terms registry answered without a terms list');
            cache = { at: now(), version: typeof data.version === 'string' ? data.version : '',
                terms: data.terms.map(cleanTerm).filter(Boolean) };
            return cache;
        } catch (err) {
            if (cache) return cache;
            throw err;
        }
    }
    return { list };
}

module.exports = { createTermsClient, cleanTerm };
