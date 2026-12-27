'use strict';

/**
 * Pages and overlay endpoints.
 *
 *   GET  /                          home
 *   GET  /dashboard                 creator dashboard (sign-in; opens the profile on first visit)
 *   POST /dashboard/…               profile, goals, overlay tokens/configs, simulation (anti-forgery token)
 *   GET  /receipts, /receipts/:id   the signed-in supporter's receipts (a creator may open theirs too)
 *   GET  /receipts/export           the supporter's tips as a JSON download
 *   GET|POST /receipts/erase        erase the supporter's data from their tips (confirmation, anti-forgery token)
 *   GET  /u/:subject               creator page: goals + tip form (indexable only when the page is on)
 *   GET  /u/:subject/goals         goals (as the creator chose to show them)
 *   GET  /u/:subject/supporters    top supporters and recent public messages, when the creator shows them
 *   GET  /moderate/:handle          paid messages to review (the creator and their moderators)
 *   POST /moderate/:handle/:id/hide|restore
 *   GET|POST /moderate/invite/:token   accept a moderator invitation (show-once link, never logged by nginx)
 *   POST /u/:subject/tip           the no-JS tip form → Billing (credit or checkout)
 *   GET  /overlay/:token            the overlay page for OBS (token = scoped, revocable, never a cookie)
 *   GET  /overlay/:token/events     SSE: alerts and goal updates (Last-Event-ID resumes/replays)
 *   GET  /overlay/:token/state      JSON: active goals and recent alerts (read-only, for other overlay clients)
 *   GET  /robots.txt, /sitemap.xml, /llms.txt, /llms-full.txt, /feed.xml, /atom.xml, /feed.json
 */
const crypto = require('crypto');
const ovServe = require('openvibe-shared/serve');
const cache = require('openvibe-shared/cache-policy');
const frame = require('openvibe-shared/frame');
const legal = require('openvibe-shared/legal');
const seo = require('openvibe-shared/seo');
const HOME_DESCRIPTION = 'Tip the creators you watch: paid messages, text-to-speech, media requests and sounds, with goals and alert overlays for OBS on any streaming app.';
const express = require('express');
const { sql } = require('openvibe-sdk/db');
const { ids } = require('openvibe-contracts');
const { TipsError } = require('../util');
const { viewerMiddleware, ACCESS_COOKIE } = require('./session');
const { asyncRouter } = require('./async-router');
const pages = require('./pages');
const { asset } = require('./layout');
const { PAGE_DEFAULTS } = require('../domain/profiles');
const multipart = require('./multipart');
const supportLinks = require('../domain/support-links');

// The sitemap's lastmod: when this server booted — a real date, computed once, never per request.
const BOOT_AT = new Date().toISOString();

// /llms.txt and /llms-full.txt share one name and summary: the same site, one map.
const SITE_NAME = 'OpenVibe.Tips';
const SITE_SUMMARY = 'OpenVibe.Tips: creator support — tips, goals, paid messages, TTS and media requests, and overlays.';

const FLASH = new Set(['Saved', 'Page settings saved', 'Goal added', 'Goal updated', 'Goal closed', 'Overlay link revoked', 'Alert settings saved', 'Test sent — check your overlay',
    'Filter saved', 'Moderator removed', 'Invitation revoked', 'Your tip page is on']);
const MOD_FLASH = new Set(['Hidden', 'Shown', 'You are now a moderator']);
const RECEIPT_FLASH = new Set(['Your data was erased from your tips']);

function createWebRoutes({ domain, config, layout, userAuth, liveNow = { list: async () => [] } }) {
    // Every handler below may be async: its errors reach the app's error handler (the 500 page).
    const r = asyncRouter(express.Router());
    const { profiles, goals, interactions, overlays, moderation, sounds, db } = domain;
    const withViewer = viewerMiddleware(userAuth);
    // One currency (D13): an HTML form's Vibes are typed at Billing's scale (5.00 at par) and become units here.
    const form = [express.urlencoded({ extended: false, limit: '32kb' }), (req, _res, next) => { domain.vibes.fromForm(req.body); next(); }];
    pages.useVibes(domain.vibes);
    r.use(async (_req, _res, next) => { await domain.vibes.fresh(); next(); });
    const secret = config.formSecret || crypto.randomBytes(32).toString('hex');

    // Every page here is rendered for one viewer: the footer shows who is signed in, and a member's
    // creator page carries the text of the posts they may read. A shared cache stores by URL and
    // ignores Vary, Cookie and Authorization (the 10-15 Media leak), so every HTML answer is
    // private and says it varies by cookie. The machine-readable pages (robots.txt, sitemap.xml,
    // llms.txt, llms-full.txt) and the agent twins carry no viewer's state and stay public.
    const html = (res, body, status = 200, extraHeaders = {}) => res.status(status).set({
        'Content-Type': 'text/html; charset=utf-8',
        'Cache-Control': res.req.params.subject ? 'private, no-store' : 'private, no-cache',
        Vary: 'Cookie',
        ...extraHeaders,
    }).send(body);
    const pageFor = (req, o) => {
        // A public page names its Markdown twin in the Link header, exactly as the agent layer's own
        // responses do; a page rendered for a signed-in person (noindex) has no twin and no header.
        if (o && o.canonicalPath && !String(o.robots || 'index,follow').includes('noindex')) {
            req.res.set('Link', require('openvibe-shared/agent-layer').linkHeaderTags(layout.abs(o.canonicalPath), `${String(config.baseUrl).replace(/\/+$/, '')}/llms.txt`).header);
        }
        return layout.page({ viewer: req.viewer, ...o });
    };
    const notFound = (req, res) => html(res, pageFor(req, { title: 'Not found', robots: 'noindex', body: pages.errorPage({ status: 404, title: 'Nothing here', message: 'That page does not exist, or its creator has not switched it on.' }) }), 404);

    // Anti-forgery for signed-in forms: HMAC(subject, day), valid today and yesterday.
    const day = () => Math.floor(domain.now() / 86_400_000);
    const csrfFor = (subject, d = day()) => crypto.createHmac('sha256', secret).update(`${subject}|${d}`).digest('base64url');
    function csrfOk(req) {
        if (!req.viewer) return false;
        const origin = req.get('origin');
        if (origin && origin !== new URL(config.baseUrl).origin) return false;
        const given = String((req.body && req.body.csrf) || '');
        return [day(), day() - 1].some((d) => {
            const want = csrfFor(req.viewer.subject, d);
            return given.length === want.length && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want));
        });
    }
    const idem = () => `form-${crypto.randomBytes(12).toString('base64url')}`;
    const bool = (v) => v === '1' || v === 'on' || v === true;

    // ── Home, robots, sitemap ────────────────────────────────
    r.get('/', withViewer, async (req, res) => {
        const [rows, live] = await Promise.all([
            db.many(sql`SELECT creator_subject, handle, display_name, avatar_url, headline FROM creator_tip_profiles WHERE page_enabled ORDER BY updated_at DESC LIMIT 24`),
            liveNow.list(),
        ]);
        // Each creator's first active goal: its title and percent only (a public goal bar shows both, amounts or not).
        const creators = await Promise.all((await profiles.project(rows)).map(async (p) => {
            const [goal] = await goals.presentMany(db, (await goals.list(db, p.creator_subject, { status: 'active' })).slice(0, 1));
            return { creator_subject: p.creator_subject, handle: p.handle, display_name: p.display_name, avatar_url: p.avatar_url, headline: p.headline, goal: goal ? { title: goal.title, percent: goal.percent } : null };
        }));
        // What the site is, for search engines (WebSite + WebPage, as the other OpenVibe homes say it), and the questions.
        const closed = pages.paymentsClosed();
        const description = closed ? 'Creator pages on OpenVibe.Tips. Payments are off while this part of OpenVibe is being built.' : HOME_DESCRIPTION;
        const jsonLd = [
            seo.jsonLd.website({ name: 'OpenVibe.Tips', url: config.baseUrl, description }),
            seo.jsonLd.webPage({ name: 'OpenVibe.Tips', url: `${config.baseUrl}/`, description, siteUrl: config.baseUrl }),
            ...(!closed ? [{ '@context': 'https://schema.org', '@type': 'FAQPage', mainEntity: pages.homeFaq().map((x) => ({ '@type': 'Question', name: x.q, acceptedAnswer: { '@type': 'Answer', text: x.a } })) }] : []),
        ];
        // Who is live comes from Live once a minute, so the page may be cached as long.
        html(res, pageFor(req, { active: 'home', canonicalPath: '/', title: closed ? 'Creator pages on OpenVibe.Tips' : 'Tips, paid messages and stream alerts', description, styles: [require('openvibe-shared/showcase').STYLESHEET], wide: true, body: pages.home({ creators, live, signedIn: Boolean(req.viewer) }), feeds: { rss: `${config.baseUrl}/feed.xml`, atom: `${config.baseUrl}/atom.xml`, json: `${config.baseUrl}/feed.json`, title: 'OpenVibe.Tips creators' },
            // The rule that shows the picked part of the home's pick block: one per part, written for this page.
            jsonLd }));
    });
    // What shipped on OpenVibe.Tips: the shared update log every OpenVibe site has.
    r.get('/updates', withViewer, (req, res) => html(res, pageFor(req, { canonicalPath: '/updates', title: 'What shipped on OpenVibe.Tips', body: frame.updatesBody({ service: 'tips', siteName: 'OpenVibe.Tips' }) + `<script src="${ovServe.url('shipped.js')}" defer></script>` })));
    // Crawl and machine-readability artifacts, built from openvibe-shared/seo — the same
    // toolkit the other OpenVibe sites use. Public data only, never the viewer.
    // Creator listings have RSS and Atom twins: public data only, refreshed from the same ordered public profile query.
    const creatorFeed = async (format, path) => {
        let rows = await profiles.project(await db.many(sql`SELECT creator_subject, handle, display_name, avatar_url, headline, updated_at FROM creator_tip_profiles WHERE page_enabled ORDER BY updated_at DESC, creator_subject ASC LIMIT 50`));
        if (rows.length) {
            // Accounts are read after the profile rows; a creator who turned their page off meanwhile is not published.
            const stillOn = new Set((await db.many(sql`SELECT creator_subject FROM creator_tip_profiles WHERE page_enabled AND creator_subject = ANY(${rows.map((p) => p.creator_subject)})`)).map((r) => r.creator_subject));
            rows = rows.filter((p) => stillOn.has(p.creator_subject));
        }
        const stamp = (v) => { const d = new Date(v); return Number.isFinite(d.getTime()) ? d.toISOString() : undefined; };
        const items = rows.map((p) => ({
            title: `${p.display_name || p.handle} (@${p.handle})`,
            link: `${config.baseUrl}/u/${encodeURIComponent(p.creator_subject)}`,
            description: p.headline || `Tips and goals from ${p.display_name || p.handle} on OpenVibe.Tips.`,
            published: stamp(p.updated_at),
            updated: stamp(p.updated_at),
            image: p.avatar_url || undefined,
        }));
        return seo.feedXml({ title: 'OpenVibe.Tips creators', link: `${config.baseUrl}/`, description: HOME_DESCRIPTION, language: 'en', selfUrl: `${config.baseUrl}${path}`, publisher: { name: 'OpenVibe.Tips', url: config.baseUrl }, items }, { format });
    };
    const sendFeed = async (res, format, path, type) => {
        const xml = await creatorFeed(format, path);
        // A creator can turn their page off at any time: feeds are never shared-cacheable.
        res.type(type).set('Cache-Control', 'no-store').send(xml);
    };
    r.get('/feed.xml', (_req, res) => sendFeed(res, 'rss', '/feed.xml', 'application/rss+xml'));
    r.get('/atom.xml', (_req, res) => sendFeed(res, 'atom', '/atom.xml', 'application/atom+xml'));
    r.get('/feed.json', (_req, res) => sendFeed(res, 'json', '/feed.json', 'application/feed+json'));
    r.get('/robots.txt', (req, res) => res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(seo.robotsTxt({
        sitemaps: [`${config.baseUrl}/sitemap.xml`],
        disallow: ['/dashboard', '/receipts', '/overlay/', '/moderate/', '/auth/', '/api/', '/internal/'],
        allowAI: false,
    })));
    r.get('/sitemap.xml', async (req, res) => {
        let rows;
        if (domain.accounts) {
            // Public pages only. Never hydrate every account just to serve the sitemap index.
            // Each child map is one PK range + one bounded Network batch (including under churn).
            const start = req.query.start;
            if (start !== undefined && !ids.isSubjectId('user', start)) return notFound(req, res);
            const range = await db.many(sql`SELECT creator_subject, updated_at FROM creator_tip_profiles
                WHERE page_enabled AND creator_subject >= ${start || ''} ORDER BY creator_subject LIMIT 501`);
            if (!start && range.length > 500) {
                const anchors = await db.many(sql`SELECT creator_subject FROM
                    (SELECT creator_subject, row_number() OVER (ORDER BY creator_subject) AS n
                     FROM creator_tip_profiles WHERE page_enabled) AS pages
                    WHERE (n - 1) % 500 = 0 ORDER BY creator_subject LIMIT 50000`);
                const maps = anchors.map((row) => ({ loc: `${config.baseUrl}/sitemap.xml?start=${encodeURIComponent(row.creator_subject)}` }));
                return res.type('application/xml').set('Cache-Control', 'no-store').send(seo.sitemapIndexXml(maps));
            }
            rows = await profiles.project(range.slice(0, 500));
        } else rows = await db.many(sql`SELECT creator_subject, updated_at FROM creator_tip_profiles WHERE page_enabled ORDER BY handle`);
        // 12-15 (the owner: "anything not offered to search engines is offered"): the update log is indexed and was in no sitemap.
        const urls = [{ loc: `${config.baseUrl}/`, lastmod: BOOT_AT }, { loc: `${config.baseUrl}/updates`, lastmod: BOOT_AT }, ...rows.map((p) => ({ loc: `${config.baseUrl}/u/${p.creator_subject}`, lastmod: p.updated_at }))];
        res.type('application/xml').set('Cache-Control', domain.accounts ? 'no-store' : cache.htmlHeaders({ maxAge: 900 })).send(seo.sitemapXml(urls));
    });
    // /llms.txt (llmstxt.org): a plain-markdown map of the site for language-model crawlers.
    // AGT-5: each of this site's own pages is linked at its Markdown twin (markdown: true, base: the site origin).
    r.get('/llms.txt', (req, res) => res.type('text/plain').set('Cache-Control', cache.htmlHeaders({ maxAge: 3600 })).send(seo.llmsTxt({
        name: SITE_NAME,
        markdown: true,
        base: config.baseUrl,
        summary: SITE_SUMMARY,
        details: 'A creator page lists the goals and a tip form that works without JavaScript; tips settle through Billing, and Tips owns the interaction, the goals and the overlay alerts. The home page lists creators whose pages are switched on. Reading any public page needs no account; tipping needs a signed-in supporter, and the dashboard, receipts, moderation, overlays, sign-in and the API are per-person and never listed here.',
        sections: [
            { title: 'Start here', links: [
                { title: 'Creators on OpenVibe.Tips', url: `${config.baseUrl}/`, note: 'every creator with their page switched on' },
            ] },
        ],
        // llmstxt.org's "## Optional": what an agent may skip when it needs a shorter context.
        optional: [
            { title: 'What shipped on OpenVibe.Tips', url: `${config.baseUrl}/updates` },
            { title: 'Sitemap', url: `${config.baseUrl}/sitemap.xml`, note: 'the public pages, with lastmod' },
            { title: 'robots.txt', url: `${config.baseUrl}/robots.txt` },
            { title: 'llms-full.txt', url: `${config.baseUrl}/llms-full.txt`, note: 'this same map with the full text of each public page' },
        ],
    })));
    // /llms-full.txt: the /llms.txt header plus the full plain text of every public page. The creator
    // pages are the same rows the sitemap lists, and the legal documents are the shared ones; nothing
    // here is per-person — signed-in, private and overlay pages are never included. maxBytes caps the
    // response (512 KiB) and the shared kit ends it with a pointer back to /llms.txt when it truncates.
    r.get('/llms-full.txt', async (req, res) => {
        const rows = domain.accounts
            ? await profiles.project(await db.many(sql`SELECT creator_subject FROM creator_tip_profiles WHERE page_enabled ORDER BY updated_at DESC LIMIT 500`))
            : await db.many(sql`SELECT creator_subject, handle, display_name FROM creator_tip_profiles WHERE page_enabled ORDER BY handle`);
        const legalSite = { id: 'tips', service: 'tips', host: 'openvibe.tips', name: SITE_NAME, profile: 'ugc' };
        res.type('text/plain').set('Cache-Control', domain.accounts ? 'no-store' : cache.htmlHeaders({ maxAge: 3600 })).send(seo.llmsFull({
            site: { name: SITE_NAME, url: config.baseUrl },
            summary: SITE_SUMMARY,
            base: config.baseUrl,
            maxBytes: 512 * 1024,
            sections: [
                { title: 'Public pages', pages: [
                    { title: 'Creators on OpenVibe.Tips', url: '/', text: 'The OpenVibe.Tips home page, and the site\'s browse page: it lists every creator whose page is switched on, with their handle, display name and avatar. Opening a creator page, reading their goals and tipping all work without an account; only tipping needs a signed-in supporter. The dashboard, receipts, moderation, overlays and the API are per-person and are never listed here.' },
                    { title: 'What shipped on OpenVibe.Tips', url: '/updates', text: 'The public update log for OpenVibe.Tips: what shipped, newest first.' },
                ] },
                { title: 'Creator pages', pages: rows.map((c) => ({
                    title: `${c.display_name} on OpenVibe.Tips`,
                    url: `/u/${c.creator_subject}`,
                    text: `The public support page of ${c.display_name} (@${c.handle}): their goals and a tip form that works without JavaScript. Tips settle through OpenVibe Billing and the overlay alerts belong to the creator. The goals page and, only when the creator switches it on, the supporters page are public too.`,
                })) },
                { title: 'Legal', pages: legal.PATHS.map((p) => ({
                    title: legal.TITLES[p.slice(1)],
                    url: p,
                    html: legal.article(p.slice(1), legalSite),
                })) },
            ],
        }));
    });

    // ── Receipts ─────────────────────────────────────────────
    /** The supporter's view of each receipt, with its creator's handle and name (one query for all creators). */
    async function decorate(rows) {
        const [views, byCreator] = await Promise.all([
            interactions.presentMany(db, rows, { viewer: 'supporter' }),
            profiles.bySubjects(db, rows.map((i) => i.creator_subject)),
        ]);
        return views.map((v, k) => { const p = byCreator.get(rows[k].creator_subject); return { ...v, creator_handle: p && p.handle, creator_name: p && p.display_name, creator_subject: p && p.creator_subject }; });
    }
    r.get('/receipts', withViewer, async (req, res) => {
        if (!req.viewer) return res.redirect(`/auth/login?next=${encodeURIComponent('/receipts')}`);
        const out = await interactions.list(db, { supporter: req.viewer.subject, cursor: req.query.cursor, limit: 50 });
        const flash = RECEIPT_FLASH.has(String(req.query.done || '')) ? String(req.query.done) : null;
        return html(res, pageFor(req, { title: 'Receipts', active: 'receipts', robots: 'noindex,nofollow', canonicalPath: '/receipts', body: pages.receiptsPage({ rows: await decorate(out.rows), next: out.next_cursor, flash }) }));
    });
    // The supporter's own data: a download, and erasure (privacy.js, interactions.erase()).
    r.get('/receipts/export', withViewer, async (req, res) => {
        if (!req.viewer) return res.redirect(`/auth/login?next=${encodeURIComponent('/receipts')}`);
        const today = new Date(domain.now()).toISOString().slice(0, 10);
        return res.status(200).set({ 'Cache-Control': 'no-store', 'Content-Disposition': `attachment; filename="openvibe-tips-${today}.json"`, 'X-Robots-Tag': 'noindex, nofollow' })
            .type('application/json').send(`${JSON.stringify(await interactions.exportFor(req.viewer.subject), null, 2)}\n`);
    });
    async function renderErase(req, res, status = 200) {
        const c = await db.one(sql`SELECT count(*) AS n, count(*) FILTER (WHERE payment_state = 'pending') AS pending FROM tip_interactions WHERE supporter_subject = ${req.viewer.subject}`);
        html(res, pageFor(req, {
            title: 'Erase your data', active: 'receipts', robots: 'noindex,nofollow', canonicalPath: '/receipts/erase',
            body: pages.erasePage({ csrf: csrfFor(req.viewer.subject), idem: idem(), count: c.n, pending: c.pending }),
        }), status);
    }
    r.get('/receipts/erase', withViewer, async (req, res) => {
        if (!req.viewer) return res.redirect(`/auth/login?next=${encodeURIComponent('/receipts/erase')}`);
        return await renderErase(req, res);
    });
    r.post('/receipts/erase', withViewer, form, async (req, res) => {
        if (!req.viewer) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/receipts/erase')}`);
        if (!csrfOk(req) || !bool(req.body.confirm)) return await renderErase(req, res, 403);
        await interactions.erase(req.viewer.subject);
        return res.redirect(303, `/receipts?done=${encodeURIComponent('Your data was erased from your tips')}`);
    });
    r.get('/receipts/:id', withViewer, async (req, res) => {
        if (!req.viewer) return res.redirect(`/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        const i = await interactions.get(db, req.params.id);
        const as = i && (i.supporter_subject === req.viewer.subject ? 'supporter' : i.creator_subject === req.viewer.subject ? 'creator' : null);
        if (!i || !as) return notFound(req, res);
        const [view, profile] = await Promise.all([interactions.present(db, i, { viewer: as === 'creator' ? 'owner' : 'supporter' }), profiles.bySubject(db, i.creator_subject)]);
        return html(res, pageFor(req, { title: 'Receipt', active: 'receipts', robots: 'noindex,nofollow', canonicalPath: `/receipts/${i.id}`, body: pages.receiptPage({ i: view, profile, as, cancelled: req.query.cancelled === '1' }) }));
    });

    // ── Dashboard ────────────────────────────────────────────
    function ensureProfile(req) {
        const v = req.viewer;
        const claims = req.viewerClaims || {};
        return profiles.ensure(v.subject, { username: v.username, displayName: v.name, avatarUrl: claims.avatar_url });
    }
    async function renderDashboard(req, res, { flash, error, status = 200 } = {}) {
        const p = await ensureProfile(req);
        let configs = await overlays.listConfigs(db, p.creator_subject);
        if (!configs.some((c) => c.kind === 'alerts')) {
            await overlays.createConfig(p.creator_subject, { kind: 'alerts', name: 'Alerts' });
            configs = await overlays.listConfigs(db, p.creator_subject);
        }
        const s = p.creator_subject;
        const [recentRows, goalRows, tokens, totals, deliveries, connected, held, moderators, invites, log, moderating, soundList, postRows, postTiers] = await Promise.all([
            interactions.list(db, { creator: s, limit: 20 }).then((out) => interactions.presentMany(db, out.rows, { viewer: 'owner' })),
            goals.list(db, s).then((list) => goals.presentMany(db, list)),
            overlays.listTokens(db, s), interactions.totals(db, s), overlays.recentDeliveries(db, s, 20), overlays.connected(s),
            moderation.heldCount(db, s), moderation.listModerators(db, s), moderation.openInvites(db, s), moderation.log(db, s, 20), moderation.moderatedBy(db, req.viewer.subject),
            sounds.list(db, s),
            domain.posts.rows({ creatorSubject: s, includeHidden: true }),
            domain.vip.tiers(s),
        ]);
        html(res, pageFor(req, {
            title: 'Dashboard', active: 'dashboard', robots: 'noindex,nofollow', canonicalPath: '/dashboard', uploadKit: true,
            body: pages.dashboard({
                profile: p, goals: goalRows, tokens: tokens.map(overlays.presentToken),
                configs: configs.map(overlays.presentConfig), totals, recent: recentRows,
                deliveries, csrf: csrfFor(req.viewer.subject), idem: idem(), flash, error,
                connected, chatAdapter: config.chat.adapter,
                mod: { held, moderators: moderators.map(moderation.presentModerator), invites, log, moderating },
                sounds: soundList,
                posts: postRows.map((r) => ({ id: r.id, title: r.title, tiers: domain.posts.tiersOf(r), status: r.status, published_at: r.published_at, body_html: r.body_html })),
                postTiers,
            }),
        }), status);
    }
    // ── Start: a creator's tip page in one step (OpenVibe.Live's dashboard links here) ──
    // Signed in, the profile is made from the Network account (the username is the handle, as on the dashboard); one
    // button switches the public page on, accepting tips. A page that is on already goes straight to the dashboard.
    r.get('/start', withViewer, async (req, res) => {
        if (!req.viewer) return res.redirect(`/auth/login?next=${encodeURIComponent('/start')}`);
        const p = await ensureProfile(req);
        if (p.page_enabled) return res.redirect(303, '/dashboard');
        return html(res, pageFor(req, { title: 'Your tip page', active: 'dashboard', robots: 'noindex,nofollow', canonicalPath: '/start', body: pages.startPage({ profile: p, csrf: csrfFor(req.viewer.subject), idem: idem() }) }));
    });
    r.post('/start', withViewer, form, async (req, res) => {
        if (!req.viewer) return res.redirect(303, `/auth/login?next=${encodeURIComponent('/start')}`);
        if (!csrfOk(req)) return html(res, pageFor(req, { title: 'Your tip page', robots: 'noindex,nofollow', body: pages.errorPage({ status: 403, title: 'That form expired', message: 'Open the start page again.' }) }), 403);
        const p = await ensureProfile(req);
        if (!p.page_enabled || !p.accepting) await profiles.update(p.creator_subject, { page_enabled: true, accepting: true });
        return res.redirect(303, `/dashboard?done=${encodeURIComponent('Your tip page is on')}`);
    });

    r.get('/dashboard', withViewer, async (req, res) => {
        if (!req.viewer) return res.redirect(`/auth/login?next=${encodeURIComponent('/dashboard')}`);
        // Only our own confirmations are shown: a crafted ?done= link cannot put words on the page.
        return await renderDashboard(req, res, { flash: FLASH.has(String(req.query.done || '')) ? String(req.query.done) : null });
    });

    /** A dashboard form action: sign-in + anti-forgery, errors re-render the dashboard. */
    function action(path, fn) {
        r.post(path, withViewer, form, async (req, res) => {
            if (!req.viewer) return res.redirect(`/auth/login?next=${encodeURIComponent('/dashboard')}`);
            if (!csrfOk(req)) return await renderDashboard(req, res, { error: 'That form expired. Please try again.', status: 403 });
            try {
                const p = await ensureProfile(req);
                const out = await fn(req, p);
                if (out && out.render) return out.render(res);
                return res.redirect(303, `/dashboard?done=${encodeURIComponent((out && out.done) || 'Saved')}`);
            } catch (e) {
                if (e instanceof TipsError) return await renderDashboard(req, res, { error: e.detail || e.message, status: e.status >= 500 ? 500 : 400 });
                throw e;
            }
        });
    }
    action('/dashboard/profile', async (req, p) => {
        const b = req.body;
        await profiles.update(p.creator_subject, {
            page_enabled: bool(b.page_enabled), accepting: bool(b.accepting), tts_enabled: bool(b.tts_enabled), media_requests_enabled: bool(b.media_requests_enabled),
            sounds_enabled: bool(b.sounds_enabled), sound_min: b.sound_min,
            headline: b.headline, min_amount: b.min_amount, paid_message_min: b.paid_message_min, tts_min_amount: b.tts_min_amount, tts_max_chars: b.tts_max_chars,
            tts_voice: b.tts_voice, media_request_min: b.media_request_min, media_max_seconds: b.media_max_seconds,
            page: Object.fromEntries(Object.keys(PAGE_DEFAULTS).map((k) => [k, bool(b[`page_${k}`])])),
        }, { expectedRevision: b.revision });
        return { done: 'Page settings saved' };
    });
    action('/dashboard/goals', async (req, p) => { await goals.create(p.creator_subject, req.body); return { done: 'Goal added' }; });
    action('/dashboard/support-links', async (req, p) => {
        const links = Object.keys(supportLinks.PROVIDERS).map((provider) => ({ provider, handle: req.body[`link_${provider}`] }));
        await profiles.update(p.creator_subject, { support_links: links });
        return { done: 'Links saved' };
    });
    const ownGoal = async (req, p) => {
        const g = await goals.get(db, req.params.id);
        if (!g || g.creator_subject !== p.creator_subject) throw new TipsError(404, 'tips.goal_not_found', 'no such goal');
        return g;
    };
    action('/dashboard/goals/:id', async (req, p) => { await goals.update(await ownGoal(req, p), { title: req.body.title, target_amount: req.body.target_amount, revision: req.body.revision }); return { done: 'Goal updated' }; });
    action('/dashboard/goals/:id/close', async (req, p) => { await goals.close(await ownGoal(req, p)); return { done: 'Goal closed' }; });
    // The members-only posts: the creator writes them, hides them and shows them again.
    action('/dashboard/posts', async (req, p) => {
        const b = req.body || {};
        const tiers = [].concat(b.tiers || []).map((t) => Number(t)).filter((n) => Number.isInteger(n) && n >= 1 && n <= 10);
        await domain.posts.create({ creatorSubject: p.creator_subject, title: b.title, body: b.body, tiers, actor: req.viewer.subject });
        return { done: 'Post published' };
    });
    /** A post of this creator's own (the dashboard is the creator's own posts). */
    const ownPost = async (req, p) => {
        const post = await domain.posts.byId(req.params.id);
        if (!post || post.creator_subject !== p.creator_subject) throw new TipsError(404, 'tips.post_not_found', 'no post ' + req.params.id);
        return post;
    };
    action('/dashboard/posts/:id/hide', async (req, p) => { await domain.posts.hide((await ownPost(req, p)).id, { actor: req.viewer.subject }); return { done: 'Post hidden' }; });
    action('/dashboard/posts/:id/unhide', async (req, p) => { await domain.posts.unhide((await ownPost(req, p)).id, { actor: req.viewer.subject }); return { done: 'Post shown again' }; });
    action('/dashboard/overlay-tokens', async (req, p) => {
        const scopes = [bool(req.body.scope_alerts) && 'alerts', bool(req.body.scope_goals) && 'goals'].filter(Boolean);
        const alertCfg = (await overlays.listConfigs(db, p.creator_subject)).find((c) => c.kind === 'alerts');
        const out = await overlays.createToken(p.creator_subject, { scopes, label: req.body.label, configId: alertCfg ? alertCfg.id : null, createdBy: req.viewer.subject });
        return { render: (res) => html(res, pageFor(req, { title: 'Overlay link', active: 'dashboard', robots: 'noindex,nofollow', canonicalPath: '/dashboard', body: pages.tokenCreated({ out }) }), 201, { 'Cache-Control': 'no-store' }) };
    });
    action('/dashboard/overlay-tokens/:id/revoke', async (req, p) => {
        const t = await overlays.getToken(db, req.params.id);
        if (!t || t.creator_subject !== p.creator_subject) throw new TipsError(404, 'tips.overlay_token_not_found', 'no such overlay token');
        await overlays.revokeToken(t);
        return { done: 'Overlay link revoked' };
    });
    action('/dashboard/overlay-configs/:id', async (req, p) => {
        const c = await overlays.getConfig(db, req.params.id);
        if (!c || c.creator_subject !== p.creator_subject) throw new TipsError(404, 'tips.overlay_config_not_found', 'no such overlay config');
        const b = req.body;
        await overlays.updateConfig(c, { ...b, show_message: bool(b.show_message), speak_message: bool(b.speak_message), show_amount: bool(b.show_amount) });
        return { done: 'Alert settings saved' };
    });
    action('/dashboard/filter', async (req, p) => {
        await profiles.update(p.creator_subject, { filter: { words: req.body.words || '', action: req.body.action, links: bool(req.body.links) } });
        return { done: 'Filter saved' };
    });
    action('/dashboard/moderators/:subject/remove', async (req, p) => { await moderation.removeModerator(p.creator_subject, req.params.subject); return { done: 'Moderator removed' }; });
    action('/dashboard/moderator-invites', async (req, p) => {
        const out = await moderation.createInvite(p.creator_subject, { createdBy: req.viewer.subject });
        return { render: (res) => html(res, pageFor(req, { title: 'Moderator invitation', active: 'dashboard', robots: 'noindex,nofollow', canonicalPath: '/dashboard', body: pages.inviteCreated({ out }) }), 201, { 'Cache-Control': 'no-store' }) };
    });
    action('/dashboard/moderator-invites/:id/revoke', async (req, p) => { await moderation.revokeInvite(p.creator_subject, req.params.id); return { done: 'Invitation revoked' }; });
    action('/dashboard/simulate', async (req, p) => {
        const b = req.body;
        await interactions.simulate(p, {
            kind: b.kind, amount: b.amount, message: b.message, supporter_name: b.supporter_name,
            tts: b.kind === 'tts' ? { text: b.message } : undefined, media: b.kind === 'media_request' ? { url: b.media_url } : undefined,
            sound: b.kind === 'sound' ? { id: b.sound_id } : undefined,
        }, { by: req.viewer.subject });
        return { done: 'Test sent — check your overlay' };
    });

    // ── Paid sounds (domain/sounds.js) ───────────────────────
    // The upload is the one multipart form: read whole (bounded), parsed by ./multipart, refused when malformed.
    const upload = express.raw({ type: 'multipart/form-data', limit: `${Math.ceil(sounds.MAX_BYTES / 1024) + 64}kb` });
    r.post('/dashboard/sounds', withViewer, upload, async (req, res) => {
        if (!req.viewer) return res.redirect(`/auth/login?next=${encodeURIComponent('/dashboard')}`);
        const parsed = multipart.parse(req.body, req.get('content-type'));
        req.body = parsed ? parsed.fields : {};
        if (!csrfOk(req)) return await renderDashboard(req, res, { error: 'That form expired. Please try again.', status: 403 });
        try {
            if (!parsed || !parsed.file || !parsed.file.data.length) throw new TipsError(422, 'tips.invalid_sound', 'Choose a sound file to upload.');
            const p = await ensureProfile(req);
            await sounds.add(p.creator_subject, { name: parsed.fields.name || String(parsed.file.filename || '').replace(/\.[a-z0-9]{1,5}$/i, ''), data: parsed.file.data });
            return res.redirect(303, `/dashboard?done=${encodeURIComponent('Sound added')}#sounds`);
        } catch (e) {
            if (e instanceof TipsError) return await renderDashboard(req, res, { error: e.detail || e.message, status: e.status >= 500 ? 500 : 400 });
            throw e;
        }
    });
    action('/dashboard/sounds/:id/delete', async (req, p) => { await sounds.remove(p.creator_subject, req.params.id); return { done: 'Sound deleted' }; });
    // A sound's file never changes (no edit, only delete), so it is cached for good. Its own audio type, no sniffing,
    // and a CSP that runs nothing: it is a file a creator uploaded.
    r.get('/sounds/:id', async (req, res, next) => {
        const row = await sounds.get(db, req.params.id);
        if (!row) return next();
        res.status(200).set({
            'Content-Type': row.mime, 'Content-Length': String(row.data.length), 'Cache-Control': 'public, max-age=31536000, immutable',
            'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'; sandbox", 'Cross-Origin-Resource-Policy': 'same-origin',
            'Content-Disposition': `inline; filename="${row.id}.${sounds.EXT[row.mime] || 'bin'}"`, ETag: `"${row.sha256}"`,
        }).end(row.data);
    });

    // ── Overlays (token in the path; no cookies involved) ────
    const overlayHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' };
    async function tokenOr404(req, res) {
        const t = await overlays.authenticate(db, req.params.token);
        if (!t) { res.status(404).set(overlayHeaders).type('text/plain').send('This overlay link is not valid (it may have been revoked).'); return null; }
        return t;
    }
    r.get('/overlay/:token', async (req, res) => {
        const t = await tokenOr404(req, res);
        if (!t) return;
        res.status(200).set({ ...overlayHeaders, 'Content-Type': 'text/html; charset=utf-8' }).send(`<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>OpenVibe.Tips overlay</title>
<link rel="stylesheet" href="${asset('css/overlay.css')}"></head>
<body class="overlay"><div id="goals" aria-live="polite"></div><div id="alert" aria-live="assertive"></div>
<noscript><p class="nojs">This overlay needs JavaScript (OBS Browser Sources have it on).</p></noscript>
<script src="${asset('js/overlay.js')}" defer></script></body></html>`);
    });
    r.get('/overlay/:token/events', async (req, res) => {
        const t = await tokenOr404(req, res);
        if (!t) return;
        // A bounded number of open streams per token, counted across every process (overlay-hub.js).
        const slot = await overlays.reserveStream(t);
        if (!slot) {
            res.status(429).set({ ...overlayHeaders, 'Retry-After': '30' }).type('text/plain').send('Too many open streams for this overlay link.');
            return;
        }
        let overlayConfig = null;
        try { overlayConfig = t.config_id ? await overlays.getConfig(db, t.config_id) : null; } catch (e) { overlays.releaseStream(slot); throw e; }
        res.status(200).set({ ...overlayHeaders, 'Content-Type': 'text/event-stream; charset=utf-8', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
        res.flushHeaders();
        res.write('retry: 3000\n\n');
        const lastEventId = req.get('last-event-id') != null ? req.get('last-event-id') : req.query.last_event_id;
        overlays.attach(t, res, slot, { lastEventId: lastEventId != null && lastEventId !== '' ? lastEventId : undefined, config: overlayConfig });
    });
    r.get('/overlay/:token/state', async (req, res) => {
        const t = await tokenOr404(req, res);
        if (!t) return;
        const out = { creator: { type: 'user', id: t.creator_subject }, scopes: t.scopes };
        if (t.scopes.includes('goals')) out.goals = await goals.presentMany(db, await goals.list(db, t.creator_subject, { status: 'active' }));
        if (t.scopes.includes('alerts')) out.alerts = await overlays.recentAlerts(db, t.creator_subject);
        res.set(overlayHeaders).json(out);
    });

    // ── Moderation (the creator and their moderators) ─────────
    // Invitation links carry a secret in the path, like overlay links: no-store, no referrer, noindex.
    const inviteHeaders = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex, nofollow' };
    async function inviteOr404(req, res) {
        const inv = await moderation.findInvite(db, req.params.token);
        const profile = inv && await profiles.bySubject(db, inv.creator_subject);
        if (!inv || !profile) {
            html(res, pageFor(req, { title: 'Invitation', robots: 'noindex,nofollow', body: pages.errorPage({ status: 404, title: 'This invitation is not valid', message: 'It may have been used, revoked or expired. Ask the creator for a new one.' }) }), 404, inviteHeaders);
            return null;
        }
        return { inv, profile };
    }
    r.get('/moderate/invite/:token', withViewer, async (req, res) => {
        if (!req.viewer) return res.set(inviteHeaders).redirect(`/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        const found = await inviteOr404(req, res);
        if (!found) return undefined;
        return html(res, pageFor(req, {
            title: `Moderate ${found.profile.display_name}`, robots: 'noindex,nofollow', canonicalPath: '/',
            body: pages.invitePage({ profile: found.profile, csrf: csrfFor(req.viewer.subject), idem: idem(), secret: req.params.token, isSelf: found.profile.creator_subject === req.viewer.subject }),
        }), 200, inviteHeaders);
    });
    r.post('/moderate/invite/:token', withViewer, form, async (req, res) => {
        if (!req.viewer) return res.set(inviteHeaders).redirect(303, '/auth/login');
        if (!csrfOk(req)) return html(res, pageFor(req, { title: 'Invitation', robots: 'noindex,nofollow', body: pages.errorPage({ status: 403, title: 'That form expired', message: 'Open the invitation link again.' }) }), 403, inviteHeaders);
        try {
            const out = await moderation.acceptInvite(req.params.token, { subject: req.viewer.subject, name: req.viewer.name || req.viewer.username });
            const profile = await profiles.bySubject(db, out.creator);
            return res.set(inviteHeaders).redirect(303, `/moderate/${encodeURIComponent(profile.handle)}?done=${encodeURIComponent('You are now a moderator')}`);
        } catch (e) {
            if (e instanceof TipsError) return html(res, pageFor(req, { title: 'Invitation', robots: 'noindex,nofollow', body: pages.errorPage({ status: e.status, title: 'This invitation is not valid', message: e.detail || e.message }) }), e.status, inviteHeaders);
            throw e;
        }
    });

    /** The creator or one of their moderators, for /moderate/:handle; else null (the page is a 404). */
    async function modAccess(req, write = false) {
        const p = await (write ? profiles.byWriteHandle : profiles.byHandle)(db, req.params.handle);
        if (!p || !req.viewer) return { p };
        return { p, actor: await moderation.actorFor(db, req.viewer, p.creator_subject, false) };
    }
    async function renderModerate(req, res, p, { error, status = 200 } = {}) {
        const state = ['held', 'hidden', 'visible', 'all'].includes(req.query.state) ? req.query.state : 'all';
        const out = await moderation.queue(db, p.creator_subject, { state, cursor: req.query.cursor, limit: 50 });
        const flash = MOD_FLASH.has(String(req.query.done || '')) ? String(req.query.done) : null;
        html(res, pageFor(req, {
            title: `Paid messages — ${p.display_name}`, robots: 'noindex,nofollow', canonicalPath: `/moderate/${p.handle}`,
            body: pages.moderatePage({ profile: p, rows: out.rows, state, next: out.next_cursor, csrf: csrfFor(req.viewer.subject), idem: idem(), flash, error, isCreator: req.viewer.subject === p.creator_subject }),
        }), status);
    }
    r.get('/moderate/:handle', withViewer, async (req, res) => {
        if (!req.viewer) return res.redirect(`/auth/login?next=${encodeURIComponent(req.originalUrl)}`);
        const { p, actor } = await modAccess(req);
        if (!p || !actor) return notFound(req, res);
        return await renderModerate(req, res, p);
    });
    r.post('/moderate/:handle/:id/:act(hide|restore)', withViewer, form, async (req, res) => {
        if (!req.viewer) return res.redirect(303, `/auth/login?next=${encodeURIComponent(`/moderate/${req.params.handle}`)}`);
        const { p, actor } = await modAccess(req, true);
        if (!p || !actor) return notFound(req, res);
        if (!csrfOk(req)) return await renderModerate(req, res, p, { error: 'That form expired. Please try again.', status: 403 });
        const i = await interactions.get(db, req.params.id);
        if (!i || i.creator_subject !== p.creator_subject) return notFound(req, res);
        try {
            await moderation[req.params.act](i, { ...actor, reason: req.body.reason });
        } catch (e) {
            if (e instanceof TipsError) return await renderModerate(req, res, p, { error: e.detail || e.message, status: 400 });
            throw e;
        }
        return res.redirect(303, `/moderate/${encodeURIComponent(p.handle)}?done=${req.params.act === 'hide' ? 'Hidden' : 'Shown'}`);
    });

    // ── Creator pages ──
    const providers = config.billing.providers;
    /**
     * The signed-in person's Vibes, beside "My Vibes balance" (UI note #516, 12-11: the form paid from a balance it never
     * showed, while the bar's only number was OpenCoins). Billing's wallet read, as them, a second and a half at most;
     * no answer leaves the line as it was.
     */
    async function vibesOf(req) {
        const token = req.viewer && req.cookies && req.cookies[ACCESS_COOKIE];
        if (!token || typeof fetch !== 'function') return null;
        try {
            // Billing's own wallet (Network only relays it under /wallet/…; its /api/v1/me/wallet is a 404, so the line was
            // never shown: UI note #535, 12-11).
            const r = await fetch(`${String(config.billing.url).replace(/\/+$/, '')}/api/v1/me/wallet`, {
                headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' }, signal: AbortSignal.timeout(1500),
            });
            if (!r.ok) return null;
            const w = await r.json();
            const v = w && w.balances && w.balances.vibes;
            return v && /^\d{1,15}$/.test(String(v.amount)) ? { amount: String(v.amount), scale: Number(v.scale) || 0 } : null;
        } catch { return null; }
    }
    // Subject links render in place. A redirect back to a handle would allow a
    // saved final URL (or a reassignment between requests) to change recipients.
    async function pageProfile(req) {
        if (Object.hasOwn(req, 'creatorProfile')) return req.creatorProfile;
        const { subject } = req.params;
        return ids.isSubjectId('user', subject) ? profiles.bySubject(db, subject) : null;
    }

    async function creatorView(req, res, { values, error, status = 200 } = {}) {
        const p = await pageProfile(req);
        const owner = !!(p && req.viewer && req.viewer.subject === p.creator_subject);
        if (!p || (!p.page_enabled && !owner)) return notFound(req, res);
        // The page shows what the public sees, for the creator too (a preview); the dashboard has the rest.
        const list = await goals.publicGoals(db, await goals.list(db, p.creator_subject), p);
        // The members-only posts: the title and the tier are public, the text only for a member of a
        // tier that reads it (server/domain/posts.js, after the entitlement check).
        const vipCreator = await domain.vip.creator(p.creator_subject);
        const posts = await domain.posts.view({ creatorSubject: p.creator_subject, memberSubject: req.viewer ? req.viewer.subject : null, plans: vipCreator ? vipCreator.plans : [], owner });
        for (const post of posts) post.join_url = post.unlocked ? null : await domain.vip.joinUrl(p.creator_subject, post.tiers);
        const csrf = req.viewer ? csrfFor(req.viewer.subject) : '';
        const jsonLd = p.page_enabled ? [{ '@context': 'https://schema.org', '@type': 'ProfilePage', name: p.display_name, url: `${config.baseUrl}/u/${p.creator_subject}`, mainEntity: { '@type': 'Person', name: p.display_name, alternateName: p.handle, image: p.avatar_url || undefined } }] : [];
        return html(res, pageFor(req, {
            title: pages.paymentsClosed() ? `${p.display_name} on OpenVibe.Tips` : `Support ${p.display_name}`, active: 'creator', canonicalPath: `/u/${p.creator_subject}`,
            description: pages.paymentsClosed() ? `${p.display_name} on OpenVibe.Tips. Payments are off.` : p.headline || `Tip ${p.display_name} on OpenVibe.Tips: tips, goals, paid messages${p.tts_enabled ? ', text-to-speech' : ''}${p.media_requests_enabled ? ', media requests' : ''}.`,
            robots: p.page_enabled ? 'index,follow' : 'noindex,nofollow', ogImage: p.avatar_url || undefined, jsonLd,
            body: pages.creatorPage({ vibesHave: req.viewer ? await vibesOf(req) : null, profile: p, goals: list, viewer: req.viewer, csrf, idem: idem(), values, providers, error, ownerPreview: !p.page_enabled, sounds: p.sounds_enabled ? await sounds.list(db, p.creator_subject) : [], posts }),
        }), status, p.page_enabled ? {} : { 'X-Robots-Tag': 'noindex, nofollow' });
    }
    r.get('/u/:subject', withViewer, async (req, res) => creatorView(req, res));
    r.get('/u/:subject/goals', withViewer, async (req, res) => {
        const p = await pageProfile(req);
        if (!p) return notFound(req, res);
        const owner = req.viewer && req.viewer.subject === p.creator_subject;
        if (!p.page_enabled && !owner) return notFound(req, res);
        return html(res, pageFor(req, {
            title: `${p.display_name} — goals`, canonicalPath: `/u/${p.creator_subject}/goals`, robots: p.page_enabled ? 'index,follow' : 'noindex,nofollow',
            body: pages.goalsPage({ profile: p, goals: await goals.publicGoals(db, await goals.list(db, p.creator_subject), p) }),
        }));
    });
    r.get('/u/:subject/supporters', withViewer, async (req, res) => {
        const p = await pageProfile(req);
        if (!p) return notFound(req, res);
        const owner = req.viewer && req.viewer.subject === p.creator_subject;
        // Off unless the creator shows it; the creator gets a preview while it is off.
        if ((!p.page_enabled || !p.page.supporters_page) && !owner) return notFound(req, res);
        const [top, recentRows] = await Promise.all([interactions.leaderboard(db, p), p.page.supporters_messages ? interactions.recentPublic(db, p) : null]);
        const leaderboard = top.map((row) => (p.page.supporters_amounts ? row : { ...row, total: null }));
        const recent = recentRows ? recentRows.map((v) => (p.page.supporters_amounts ? v : { ...v, amount: null })) : null;
        const indexable = p.page_enabled && p.page.supporters_page;
        return html(res, pageFor(req, {
            title: `${p.display_name} — supporters`, canonicalPath: `/u/${p.creator_subject}/supporters`, robots: indexable ? 'index,follow' : 'noindex,nofollow',
            body: pages.supportersPage({ profile: p, leaderboard, recent }),
        }), 200, indexable ? {} : { 'X-Robots-Tag': 'noindex, nofollow' });
    });

    // Never replay a name-addressed payment at another URL. Even a browser
    // holding an old 308 must reopen a form bound to a verified subject.
    r.post('/:handle/tip', (_req, res) => res.status(409).set('Cache-Control', 'no-store')
        .send('Reopen the current creator page and confirm the recipient before sending.'));

    r.post('/u/:subject/tip', withViewer, form, async (req, res) => {
        const p = await pageProfile(req);
        if (!p) return notFound(req, res);
        const b = req.body || {};
        if (b.creator_subject !== p.creator_subject) {
            return res.status(409).set('Cache-Control', 'no-store').send('The recipient changed or the form expired. Check the creator and open a new form.');
        }
        if (!req.viewer) return res.redirect(303, `/auth/login?next=${encodeURIComponent(`/u/${p.creator_subject}`)}`);
        req.creatorProfile = p; // Error redisplays keep form data bound to this account.
        const values = {
            kind: b.kind, amount: b.amount, message: b.message, tts_text: b.tts_text, tts_voice: b.tts_voice, media_url: b.media_url, sound_id: b.sound_id, goal_id: b.goal_id, pay_with: b.pay_with,
            anonymous: bool(b.anonymous), hide_amount: bool(b.hide_amount), private_message: bool(b.private_message),
        };
        if (!csrfOk(req)) return await creatorView(req, res, { values, error: 'That form expired. Please send it again.', status: 403 });
        const owner = req.viewer.subject === p.creator_subject;
        if (!p.page_enabled && !owner) return notFound(req, res);
        // Even before the projection rollout, a previously opened form must
        // independently verify the pinned recipient before any payment work.
        if (!domain.accounts) await domain.requireTipRecipient(p.creator_subject);
        // No form key, no payment: without one a second press of Send could not be told from a new tip and would pay
        // twice. Every tip form carries a key (pages.tipForm); one without is not ours, or broken.
        if (!/^form-[A-Za-z0-9_-]{8,40}$/.test(String(b.idem || ''))) return await creatorView(req, res, { values, error: 'That form expired. Please send it again.', status: 400 });
        const key = `form:${req.viewer.subject}:${b.idem}`;
        const funding = b.pay_with === 'checkout' ? 'checkout' : 'credit';
        try {
            // Payments closed (Billing's /rates, read just before this): the form again with Billing's words where the
            // checkout was, and nothing made or sent. A form opened before the close lands here too. A form already
            // sent is not new: its receipt, as on any retry, never a fresh form that could pay a second time.
            if (funding === 'checkout' && pages.paymentsClosed()) {
                const prev = await interactions.replayOf(p, { supporter: req.viewer.subject, idempotencyKey: key });
                if (prev) return res.redirect(303, `/receipts/${prev.id}`);
                return await creatorView(req, res, { values: { ...values, pay_with: 'credit' }, status: 409 });
            }
            const input = {
                kind: b.kind || 'tip', amount: b.amount, message: b.message, goal_id: b.goal_id || undefined,
                tts: b.kind === 'tts' ? { text: b.tts_text || b.message, voice: b.tts_voice } : undefined,
                media: b.kind === 'media_request' ? { url: b.media_url } : undefined,
                sound: b.kind === 'sound' ? { id: b.sound_id } : undefined,
                privacy: { anonymous: values.anonymous, hide_amount: values.hide_amount, private_message: values.private_message },
            };
            const { interaction, replay } = await interactions.request(p, input, { supporter: req.viewer.subject, supporterName: domain.accounts ? null : b.supporter_name || req.viewer.name, funding, idempotencyKey: key });
            let i = interaction;
            if (!replay) {
                if (funding === 'credit') {
                    const out = await interactions.transfer(i);
                    if (out.refused) {
                        // Closed, no checkout or top-up to point at: the form shows Billing's words instead.
                        const low = pages.paymentsClosed() ? 'Your Vibes balance is too low for this.' : 'Your Vibes balance is too low for this. Pay by checkout instead, or top up on OpenVibe.Live.';
                        const msg = out.refused === 'billing.insufficient_funds' ? low : `Billing refused this tip (${out.refused}).`;
                        return await creatorView(req, res, { values, error: msg, status: 409 });
                    }
                } else {
                    i = (await interactions.startCheckout(i, { provider: b.provider })).interaction;
                    if (i.checkout_url) return res.redirect(303, i.checkout_url);
                }
            }
            return res.redirect(303, `/receipts/${i.id}`);
        } catch (e) {
            // Billing closed payments after Tips last asked: ask again, and show its words rather than an error.
            if (e instanceof TipsError && e.code === 'billing.payments_closed') {
                domain.vibes.stale(e.extra && e.extra.payments);
                await domain.vibes.fresh();
                if (pages.paymentsClosed()) return await creatorView(req, res, { values: { ...values, pay_with: 'credit' }, status: 409 });
            }
            if (e instanceof TipsError) return await creatorView(req, res, { values, error: e.detail || e.message, status: e.status >= 500 ? 502 : 400 });
            return next(e);
        }
    });

    return r;
}

module.exports = { createWebRoutes };
