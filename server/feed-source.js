'use strict';

/**
 * OpenVibe.Tips' public feed source for the one network feed (plan section 10c, feed coverage v2).
 * Network's site-feeds polls GET /api/v1/feed/public on every open site, so Tips publishes its newest
 * public goals here instead of relying on a hand-written reader in Network.
 *
 * Only what the creator's public page already shows: goals (active or closed) of creators whose page is
 * switched on (creator_tip_profiles.page_enabled = true). When Network identity is enabled
 * (accounts non-null), every involved creator is also resolved through Network's authority in one batch
 * (accounts.many) and missing, deleted, banned, merged or test (is_test) accounts are rejected; an
 * identity outage fails closed with 503 feed.unavailable instead of serving rows or partial withdrawals.
 * A page that is off hides all its goals, and no goal of a missing or disabled profile leaves here.
 * Current public rows and page settings are read again after the identity lookup so a page switched off
 * or goal amounts hidden while Network was answering never leaves from a stale snapshot. Feed answers
 * are never shared-cacheable (Cache-Control: no-store), with ETag/304 kept for deterministic repeated
 * polls. Each row becomes a
 * feed.item@1 with its canonical public goals page URL (https://openvibe.tips/u/<subject>/goals), the
 * cleaned title and a short plain-text line: public progress/status first (amounts only while the
 * creator's page setting goal_amounts is on; otherwise only the percentage, as on the page), then an
 * optional plain-text description excerpt (markdown images/links become words, markup is stripped) inside
 * the 280-character card budget. No actor, creator subject outside the URL, payments, supporters,
 * contributions, emails, secrets or interaction ids are read or returned; the row query selects only the
 * public goal fields. Malformed rows (bad id/subject, unsupported status, empty title, unusable time) are
 * skipped, never fatal.
 *
 * Withdrawals and reconciliation: every item actually served in `items` is recorded in the internal
 * `tip_feed_publications` table (goal id and withdrawn flag only, never content or a creator subject, so
 * account erasure leaves no subject behind). A later response includes `withdrawn: [{ type: 'goal', id }]`
 * for every previously served goal that is no longer eligible (page off, goal deleted/unsupported, creator
 * missing/deleted/banned/merged/test), at every position
 * including the last/oldest item, an empty feed, rows beyond the page limit and conditional 304 refreshes.
 * Withdrawal always wins over `items` and `restored` before serialization and the ETag hash. Tracked rows
 * that are still eligible but outside the current page slice are returned in `restored: [item]` with their
 * current public text and original `at`, so changed amounts/status/amount-hidden settings never leave a
 * stale out-of-window card on Network; previously withdrawn rows restored inside the page return in `items`
 * at their original position/time (clearing the flag), and restored outside the page keep the original
 * timestamp. Unrelated never-served history is not included; repeated identical snapshots stay
 * deterministic behind ETag/304.
 */
const crypto = require('crypto');
const { ids } = require('openvibe-contracts');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');
const { pageSettings } = require('./domain/profiles');

const SITE = 'tips';
const SITE_NAME = 'Tips';
const ORIGIN = 'https://openvibe.tips';
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;
const TITLE_MAX = 300;
const DESCRIPTION_MAX = 300;
const TEXT_MAX = 280;
const ID_RE = /^[A-Za-z0-9._:~-]{1,160}$/;
const CONTROL = /[\u0000-\u001f\u007f]+/g;
const MD_IMAGE = /!\[([^\]]*)\]\(\s*[^)\s]+(?:\s+"[^"]*")?\s*\)/gi;
const MD_LINK = /\[([^\]]*)\]\(\s*[^)\s]+(?:\s+"[^"]*")?\s*\)/g;
const GOAL_STATUSES = Object.freeze(['active', 'closed']);

const FEED_SQL = `SELECT g.id, g.creator_subject, g.title, g.description, g.target_amount,
        g.opening_amount, g.currency, g.status, g.reached_at, g.created_at, g.updated_at,
        p.page_settings,
        COALESCE((SELECT SUM(c.amount - c.reversed_amount)
            FROM tip_goal_contributions c WHERE c.goal_id = g.id), 0)::bigint AS contributed_amount
    FROM tip_goals g
    JOIN creator_tip_profiles p ON p.creator_subject = g.creator_subject
    WHERE p.page_enabled = true AND g.status IN ('active', 'closed')
    ORDER BY g.created_at DESC, g.id DESC`;
// The ledger stores only goal ids and withdrawal flags; the creator subject (when the goal row still
// exists) is derived from tip_goals for the identity batch, never retained in the ledger.
const TRACKED_SQL = `SELECT t.goal_id, t.withdrawn, g.creator_subject
    FROM tip_feed_publications t
    LEFT JOIN tip_goals g ON g.id = t.goal_id
    ORDER BY t.goal_id ASC`;
const MARK_WITHDRAWN_SQL = `UPDATE tip_feed_publications SET withdrawn = true
    WHERE goal_id = ANY($1::text[]) AND withdrawn = false`;
const INSERT_PUBLICATIONS_SQL = `INSERT INTO tip_feed_publications (goal_id)
    SELECT * FROM unnest($1::text[]) ON CONFLICT (goal_id) DO NOTHING`;
const CLEAR_WITHDRAWN_SQL = `UPDATE tip_feed_publications SET withdrawn = false
    WHERE goal_id = ANY($1::text[]) AND withdrawn = true`;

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

/** Description as plain words: markdown images become their alt text, links their label, markup is stripped. */
function cleanDescription(value, max = DESCRIPTION_MAX) {
    return String(value == null ? '' : value)
        .replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, ' ')
        .replace(/<style\b[^>]*>[\s\S]*?<\/style\s*>/gi, ' ')
        .replace(MD_IMAGE, ' $1 ')
        .replace(MD_LINK, ' $1 ')
        .replace(/<[^>]*>/g, ' ')
        .replace(/[<>]/g, ' ')
        .replace(CONTROL, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, max)
        .trim();
}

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

/** Progress/status metadata first, then a description excerpt that fits the remaining card budget. */
function composeText(meta, description, max = TEXT_MAX) {
    const head = clean(meta, max);
    const body = cleanDescription(description, DESCRIPTION_MAX);
    if (!head) return clean(body, max);
    if (!body) return head;
    const room = max - head.length - 3;
    if (room <= 0) return head;
    const excerpt = clean(body, room);
    return clean(excerpt ? `${head} · ${excerpt}` : head, max);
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
    const text = composeText(goalMeta(row, fmt), row.description, TEXT_MAX);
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

/** Deterministic feed order: newest first, then id descending and type. */
function compareItems(a, b) {
    const diff = Date.parse(b.at) - Date.parse(a.at);
    if (diff) return diff;
    if (a.id !== b.id) return a.id < b.id ? 1 : -1;
    return String(a.type || '').localeCompare(String(b.type || ''));
}
function sortItems(items) {
    items.sort(compareItems);
    return items;
}

/** A resolved Network account, or null when missing/deleted/banned/merged. */
function personOf(people, subject) {
    if (!people || typeof people !== 'object') return null;
    let person;
    if (people instanceof Map || typeof people.get === 'function') {
        if (people instanceof Map || !people.has || people.has(subject)) person = people.get(subject);
    } else if (Object.prototype.hasOwnProperty.call(people, subject)) {
        person = people[subject];
    }
    if (person == null) return null;
    if (typeof person === 'object' && (person.deleted || person.banned || person.merged)) return null;
    return person;
}

/**
 * Build Tips' feed handler and its list/serve:
 *   list({ limit })  → newest public goals by created_at (then id), at most 1..100 rows (read-only)
 *   serve({ limit }) → { items, withdrawn, restored }: the authority lookup first, then the re-read,
 *                      authority filter, tracking and reconciliation in one short transaction
 *   handler          → GET /api/v1/feed/public (CORS *, Cache-Control no-store, ETag/304,
 *                      503 feed.unavailable, explicit withdrawals/restored)
 */
function createTipsFeed({ db, vibes = null, accounts = null, log = console, now = () => Date.now(), origin = ORIGIN, serve: serveForHandler = null } = {}) {
    if (!db || typeof db.many !== 'function') throw new TypeError('createTipsFeed: db.many is required');
    const base = String(origin || ORIGIN).replace(/\/+$/, '');
    const formatAmount = vibes && typeof vibes.text === 'function' ? (n) => vibes.text(n) : defaultAmount;

    async function refreshScale() {
        if (vibes && typeof vibes.fresh === 'function') {
            try { await vibes.fresh(); } catch { /* keep the last scale; amounts still render */ }
        }
    }

    /** One batched authority lookup; a missing or malformed authority fails closed. */
    async function identitiesOf(subjects) {
        if (!accounts || typeof accounts.many !== 'function') throw new Error('tips feed: identity authority unavailable');
        const people = await accounts.many([...subjects]);
        if (!people || typeof people !== 'object' || Array.isArray(people)) throw new Error('tips feed: identity authority unavailable');
        return people;
    }

    function creatorValid(subject, people) {
        if (!ids.isSubjectId('user', subject)) return false;
        const person = personOf(people, subject);
        if (!person || typeof person !== 'object') return false;
        if (person.deleted || person.banned || person.merged) return false;
        // Require an authoritative Boolean: a missing or non-boolean is_test never defaults to ordinary.
        return person.is_test === false;
    }

    function eligibleEntries(rows, people) {
        const out = [];
        for (const row of Array.isArray(rows) ? rows : []) {
            if (!row || typeof row !== 'object') continue;
            if (!creatorValid(row.creator_subject, people)) continue;
            const item = itemOf(row, { formatAmount, origin: base });
            if (!item) continue;
            out.push({ item, row });
        }
        out.sort((a, b) => compareItems(a.item, b.item));
        return out;
    }

    function subjectsOf(rows, trackedRows) {
        const subjects = new Set();
        for (const row of Array.isArray(rows) ? rows : []) {
            if (row && ids.isSubjectId('user', row.creator_subject)) subjects.add(row.creator_subject);
        }
        for (const row of Array.isArray(trackedRows) ? trackedRows : []) {
            if (row && ids.isSubjectId('user', row.creator_subject)) subjects.add(row.creator_subject);
        }
        return subjects;
    }

    /**
     * Resolve Network identities once, then re-read the current public rows and page settings after the
     * awaited authority call: page_enabled, goal_amounts, goal status/rows and contributions may have
     * changed meanwhile. A fresh row of a creator not in `people` is rejected by creatorValid when identity
     * is enabled, so nothing unchecked can slip in through the second read.
     */
    async function currentRowsAfterIdentities(initialRows, trackedRows = []) {
        const people = await identitiesOf(subjectsOf(initialRows, trackedRows));
        const rows = await db.many(FEED_SQL);
        return { people, rows };
    }

    async function list({ limit = DEFAULT_LIMIT } = {}) {
        const n = clampLimit(limit);
        await refreshScale();
        const initialRows = await db.many(FEED_SQL);
        const { people, rows } = await currentRowsAfterIdentities(initialRows);
        return eligibleEntries(rows, people).slice(0, n).map((entry) => entry.item);
    }

    async function serve({ limit = DEFAULT_LIMIT } = {}) {
        if (typeof db.tx !== 'function' || typeof db.query !== 'function') {
            throw new TypeError('createTipsFeed.serve: db.tx and db.query are required');
        }
        const n = clampLimit(limit);
        await refreshScale();
        // One batched authority call covers current rows and previously served goals still present in
        // tip_goals. It runs before the transaction: an anonymous poll waiting on Network must never hold
        // a database connection (on the embedded store, every other query) for the length of that call.
        const looked = subjectsOf(await db.many(FEED_SQL), await db.many(TRACKED_SQL));
        const people = await identitiesOf(looked);
        return await db.tx(async () => {
            // Re-read the public rows/settings and the ledger after the lookup, before serving or
            // reconciling anything: a page switched off or amounts hidden meanwhile is never served stale.
            const rows = await db.many(FEED_SQL);
            const trackedRows = await db.many(TRACKED_SQL);
            const tracked = [];
            for (const row of Array.isArray(trackedRows) ? trackedRows : []) {
                if (!row || typeof row !== 'object') continue;
                const id = String(row.goal_id == null ? '' : row.goal_id);
                if (!ID_RE.test(id)) continue;
                const subject = typeof row.creator_subject === 'string' ? row.creator_subject : '';
                // Served by a concurrent poll for a creator this lookup did not cover: decided on the next
                // poll, never withdrawn for want of an answer.
                if (ids.isSubjectId('user', subject) && !looked.has(subject)) continue;
                tracked.push({ id, creator_subject: subject, withdrawn: row.withdrawn === true });
            }
            const eligible = eligibleEntries(rows, people);
            const eligibleById = new Map();
            for (const entry of eligible) eligibleById.set(entry.item.id, entry);
            const page = eligible.slice(0, n);
            const pageIds = new Set(page.map((entry) => entry.item.id));
            const withdrawn = [];
            const withdrawnKeys = new Set();
            const restored = [];
            for (const tr of tracked) {
                if (!eligibleById.has(tr.id)) {
                    withdrawn.push({ id: tr.id, type: 'goal' });
                    withdrawnKeys.add(`goal:${tr.id}`);
                } else if (!pageIds.has(tr.id)) {
                    // Still public, outside this page slice: reconcile current text/amount/status at its original `at`.
                    restored.push(eligibleById.get(tr.id).item);
                }
            }
            // Withdrawal wins over items and restored before serialization / ETag.
            const items = [];
            const seen = new Set();
            for (const entry of page) {
                const key = `${entry.item.type}:${entry.item.id}`;
                if (withdrawnKeys.has(key) || seen.has(key)) continue;
                seen.add(key);
                items.push(entry.item);
            }
            sortItems(items);
            const itemKeys = new Set(items.map((it) => `${it.type}:${it.id}`));
            const restoredItems = [];
            const restoredSeen = new Set();
            for (const item of restored) {
                const key = `${item.type}:${item.id}`;
                if (withdrawnKeys.has(key) || itemKeys.has(key) || restoredSeen.has(key)) continue;
                restoredSeen.add(key);
                restoredItems.push(item);
            }
            sortItems(restoredItems);
            withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));

            // Record only goals actually served in `items`; clear the flag when one returns to the page.
            if (withdrawn.length) {
                await db.query(MARK_WITHDRAWN_SQL, [withdrawn.map((w) => w.id)]);
            }
            if (items.length) {
                const idsList = items.map((it) => it.id);
                await db.query(INSERT_PUBLICATIONS_SQL, [idsList]);
                await db.query(CLEAR_WITHDRAWN_SQL, [idsList]);
            }
            return { items, withdrawn, restored: restoredItems };
        });
    }

    const handler = async function tipsFeedHandler(req, res) {
        res.set({ 'Access-Control-Allow-Origin': '*', 'Content-Type': 'application/json; charset=utf-8', 'X-Content-Type-Options': 'nosniff' });
        const limit = clampLimit(req.query && req.query.limit);
        let out;
        try {
            out = await (typeof serveForHandler === 'function' ? serveForHandler : serve)({ limit });
        } catch (err) {
            if (log && log.warn) log.warn(`[feed-source] ${SITE}: ${err && err.message}`);
            res.set('Cache-Control', 'no-store');
            return res.status(503).send(JSON.stringify({ error: 'The list is not available right now', code: 'feed.unavailable' }));
        }
        const wseen = new Set();
        const withdrawn = [];
        for (const w of Array.isArray(out && out.withdrawn) ? out.withdrawn : []) {
            if (!w || w.type !== 'goal' || !ID_RE.test(String(w.id == null ? '' : w.id))) continue;
            const id = String(w.id);
            if (wseen.has(id)) continue;
            wseen.add(id);
            withdrawn.push({ id, type: 'goal' });
        }
        withdrawn.sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));
        const withdrawnKeys = new Set(withdrawn.map((w) => `${w.type}:${w.id}`));
        const seen = new Set();
        const items = [];
        for (const x of Array.isArray(out && out.items) ? out.items : []) {
            const it = normaliseItem(x, { origin: base });
            if (!it) continue;
            const key = `${it.type}:${it.id}`;
            if (withdrawnKeys.has(key) || seen.has(key)) continue;
            seen.add(key);
            items.push(it);
            if (items.length >= limit) break;
        }
        sortItems(items);
        const restored = [];
        const restoredSeen = new Set();
        for (const x of Array.isArray(out && out.restored) ? out.restored : []) {
            const it = normaliseItem(x, { origin: base });
            if (!it) continue;
            const key = `${it.type}:${it.id}`;
            if (withdrawnKeys.has(key) || seen.has(key) || restoredSeen.has(key)) continue;
            restoredSeen.add(key);
            restored.push(it);
        }
        sortItems(restored);
        const body = JSON.stringify({ site: SITE, site_name: clean(SITE_NAME, 40) || SITE, items, withdrawn, restored });
        const tag = `"${crypto.createHash('sha1').update(body).digest('base64url').slice(0, 27)}"`;
        // Feeds are never shared-cacheable: a creator can turn the page or goal amounts off at any time.
        res.set({ 'Cache-Control': 'no-store', ETag: tag });
        const inm = String((req.get && req.get('if-none-match')) || '').replace(/^W\//, '');
        if (inm && inm === tag) return res.status(304).end();
        const t = typeof now === 'function' ? Number(now()) : Number(now);
        const ts = Number.isFinite(t) ? t : Date.now();
        return res.status(200).send(`${body.slice(0, -1)},"generated_at":"${new Date(ts).toISOString()}"}`);
    };
    return { handler, list, serve, path: FEED_PATH };
}

module.exports = {
    createTipsFeed, feedItems, itemOf, goalMeta, clean, cleanDescription, composeText, clampLimit, sortItems,
    SITE, SITE_NAME, ORIGIN, FEED_PATH, DEFAULT_LIMIT, MAX_LIMIT, TEXT_MAX,
};
