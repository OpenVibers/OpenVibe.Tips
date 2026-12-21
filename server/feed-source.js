'use strict';

/**
 * OpenVibe.Tips' public feed source for the one network feed (openvibe-shared/feed-source; plan section 10c,
 * feed coverage v2). Network's site-feeds polls GET /api/v1/feed/public on every open site, so Tips publishes
 * its newest public goals here instead of relying on a hand-written reader in Network.
 *
 * Only what the creator's public page already shows: goals (active or closed) of creators whose page is
 * switched on (creator_tip_profiles.page_enabled = true). A page that is off hides all its goals, and no goal
 * of a missing or disabled profile leaves here. Each row becomes a feed.item@1 with its canonical public goals
 * page URL (https://openvibe.tips/u/<subject>/goals), the cleaned title and a short plain-text line: a
 * description excerpt plus status and public progress (amounts only while the creator's page setting
 * goal_amounts is on; otherwise only the percentage, as on the page). No actor, creator subject outside the
 * URL, payments, supporters, contributions, emails, secrets or interaction ids are read or returned; the row
 * query selects only the public goal fields. Malformed rows (bad id/subject, unsupported status, empty title,
 * unusable time) are skipped, never fatal.
 */
const { ids } = require('openvibe-contracts');
const { createFeedSource, FEED_PATH } = require('openvibe-shared/feed-source');
const { pageSettings } = require('./domain/profiles');

const SITE = 'tips';
const SITE_NAME = 'Tips';
const ORIGIN = 'https://openvibe.tips';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const TITLE_MAX = 300;
const DESCRIPTION_MAX = 300;
const TEXT_MAX = 500;
const ID_RE = /^[A-Za-z0-9._:~-]{1,160}$/;
const CONTROL = /[\u0000-\u001f\u007f]+/g;
const GOAL_STATUSES = Object.freeze(['active', 'closed']);

const FEED_SQL = `SELECT g.id, g.creator_subject, g.title, g.description, g.target_amount,
        g.opening_amount, g.currency, g.status, g.reached_at, g.created_at, g.updated_at,
        p.page_settings,
        COALESCE((SELECT SUM(c.amount - c.reversed_amount)
            FROM tip_goal_contributions c WHERE c.goal_id = g.id), 0)::bigint AS contributed_amount
    FROM tip_goals g
    JOIN creator_tip_profiles p ON p.creator_subject = g.creator_subject
    WHERE p.page_enabled = true AND g.status IN ('active', 'closed')
    ORDER BY g.created_at DESC, g.id DESC
    LIMIT $1`;

/** Stored text is escaped on the pages, but the feed is a second door: strip tags/scripts before serving. */
function stripMarkup(value) {
    return String(value == null ? '' : value)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[<>]/g, ' ');
}

/** Plain text: no markup, control characters or runs of spaces, trimmed and bounded to max. */
const clean = (value, max) => stripMarkup(value).replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max).trim();

/** An ISO instant for a stored time, or null when it is missing or unparseable. */
function isoOf(value) {
    if (value instanceof Date) {
        const ms = value.getTime();
        return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
    }
    if (value == null || value === '') return null;
    const ms = typeof value === 'number' ? value : Date.parse(String(value));
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function settingsOf(value) {
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch { return {}; }
    }
    return value && typeof value === 'object' ? value : {};
}

const defaultAmount = (n) => Math.round(Number(n) || 0).toLocaleString('en-US');

function clampLimit(limit) {
    const asked = Number.parseInt(String(limit == null ? '' : limit), 10);
    return Number.isFinite(asked) ? Math.min(MAX_LIMIT, Math.max(1, asked)) : DEFAULT_LIMIT;
}

/** Lead plus the small public metadata tail, keeping the tail inside the shared 500-character limit. */
function joinText(lead, details, max = TEXT_MAX) {
    const meta = details.map((v) => clean(v, 160)).filter(Boolean).join(' · ');
    if (!meta) return clean(lead, max);
    const head = clean(lead, Math.max(0, max - meta.length - 3));
    return clean(head ? `${head} · ${meta}` : meta, max);
}

/** Public progress/status label. Amounts appear only while the creator's goal_amounts setting is on. */
function goalMeta(row, formatAmount) {
    const parts = [];
    const target = Number(row.target_amount);
    const current = Number(row.opening_amount || 0) + Number(row.contributed_amount || 0);
    const pct = Number.isFinite(target) && target > 0 && Number.isFinite(current)
        ? Math.max(0, Math.min(100, Math.floor((current * 100) / target)))
        : null;
    if (pct != null) {
        const amounts = pageSettings(settingsOf(row.page_settings)).goal_amounts !== false;
        if (amounts) {
            const label = row.currency === 'vibes-bits' ? 'Vibes' : (clean(row.currency, 16) || 'Vibes');
            parts.push(`${formatAmount(current)} of ${formatAmount(target)} ${label} (${pct}%)`);
        } else {
            parts.push(`${pct}% funded`);
        }
    }
    if (row.reached_at) parts.push('reached');
    if (row.status === 'closed') parts.push('closed');
    if (!parts.length) parts.push(row.status);
    return parts.join(' · ');
}

/** One tip_goals row joined to its public profile settings → one feed item, or null when malformed. */
function itemOf(row, { formatAmount = defaultAmount, origin = ORIGIN } = {}) {
    if (!row || typeof row !== 'object') return null;
    const id = typeof row.id === 'string' ? row.id : '';
    if (!ID_RE.test(id)) return null;
    const subject = typeof row.creator_subject === 'string' ? row.creator_subject : '';
    if (!ids.isSubjectId('user', subject)) return null;
    if (!GOAL_STATUSES.includes(row.status)) return null;
    const title = clean(row.title, TITLE_MAX);
    if (!title) return null;
    const at = isoOf(row.created_at) || isoOf(row.updated_at);
    if (!at) return null;
    const fmt = typeof formatAmount === 'function' ? formatAmount : defaultAmount;
    const base = String(origin || ORIGIN).replace(/\/+$/, '');
    const description = clean(row.description, DESCRIPTION_MAX);
    const text = joinText(description, [goalMeta(row, fmt)], TEXT_MAX);
    const item = {
        id,
        type: 'goal',
        kind: 'update',
        title,
        url: `${base}/u/${encodeURIComponent(subject)}/goals`,
        at,
    };
    if (text && text.toLowerCase() !== title.toLowerCase()) item.text = text;
    return item;
}

/** Rows from tip_goals (or a test stand-in) → feed-source items, in input order. */
function feedItems(rows, { formatAmount = defaultAmount, origin = ORIGIN } = {}) {
    const out = [];
    for (const row of Array.isArray(rows) ? rows : []) {
        const item = itemOf(row, { formatAmount, origin });
        if (item) out.push(item);
    }
    return out;
}

/**
 * Build Tips' feed handler and its list({ limit }):
 *   list() → newest public goals by created_at (then id), at most 1..100 rows
 *   handler → the openvibe-shared/feed-source Express route (CORS *, cache 60 s, ETag/304, 503 feed.unavailable)
 */
function createTipsFeed({ db, vibes = null, log = console, now = () => Date.now(), origin = ORIGIN } = {}) {
    if (!db || typeof db.many !== 'function') throw new TypeError('createTipsFeed: db.many is required');
    const base = String(origin || ORIGIN).replace(/\/+$/, '');
    const formatAmount = vibes && typeof vibes.text === 'function' ? (n) => vibes.text(n) : defaultAmount;

    async function list({ limit = DEFAULT_LIMIT } = {}) {
        const n = clampLimit(limit);
        if (vibes && typeof vibes.fresh === 'function') {
            try { await vibes.fresh(); } catch { /* keep the last scale; amounts still render */ }
        }
        const rows = await db.many(FEED_SQL, [n]);
        return feedItems(rows, { formatAmount, origin: base });
    }

    const handler = createFeedSource({
        site: SITE, siteName: SITE_NAME, origin: base, list,
        now: () => {
            const t = typeof now === 'function' ? Number(now()) : Number(now);
            return Number.isFinite(t) ? t : Date.now();
        },
        log,
    });
    return { handler, list, path: FEED_PATH };
}

module.exports = {
    createTipsFeed, feedItems, itemOf, goalMeta, clean, clampLimit,
    SITE, SITE_NAME, ORIGIN, FEED_PATH, DEFAULT_LIMIT, MAX_LIMIT,
};
