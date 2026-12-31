'use strict';

/**
 * Page shell for every server-rendered page, composed by openvibe-shared/shell: full <head> SEO
 * (title, description, canonical, robots, Open Graph, JSON-LD), the shared OpenVibe Frame (navbar.js
 * from the Network, the SSR footer and a <noscript> navigation), plus this site's app icon,
 * stylesheet, boost marker and its small progressive script. Everything is useful without JavaScript.
 */
const crypto = require('crypto');
const ovServe = require('openvibe-shared/serve');
const fs = require('fs');
const path = require('path');
const appIcon = require('openvibe-shared/app-icon');
const frame = require('openvibe-shared/frame');
const { foldBlock } = require('../render/short');
const shell = require('openvibe-shared/shell');

const SITE_NAME = 'OpenVibe.Tips';
const NETWORK_URL = 'https://openvibe.network';
const DEFAULT_DESCRIPTION = 'Support the creators you watch on OpenVibe: tips, goals, paid messages, text-to-speech and media requests, with stream overlays for creators.';
const PUBLIC_DIR = path.join(__dirname, '..', '..', 'public');

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const _hashes = new Map();
function asset(rel) {
    if (!_hashes.has(rel)) {
        let v = 'dev';
        try { v = crypto.createHash('sha256').update(fs.readFileSync(path.join(PUBLIC_DIR, rel))).digest('hex').slice(0, 10); } catch { /* missing in tests */ }
        _hashes.set(rel, v);
    }
    return `/${rel}?v=${_hashes.get(rel)}`;
}
const assetVersion = (rel) => { asset(rel); return _hashes.get(rel); };

// The deployed release (app.js sets it from openvibe-shared/release): openvibe-shared/boost swaps a page in place only
// between pages of the same release, and does a normal load across a deploy.
let RELEASE = 'dev';
function setRelease(id) { if (id) RELEASE = String(id); }

const NAV_LINKS = [
    { label: 'Dashboard', href: '/dashboard' },
    { label: 'Receipts', href: '/receipts' },
];

// A page that carries the closed payments notice (pages.paymentsNote).
const PAY_NOTE = /data-payments="closed"/;

function createLayout({ config, release }) {
    const abs = (p) => (/^https?:\/\//i.test(p) ? p : `${config.baseUrl}${p.startsWith('/') ? '' : '/'}${p}`);

    /**
     * o: title, description, canonicalPath, robots ('index,follow' | 'noindex,nofollow'), body,
     *    active ('home'|'dashboard'|'receipts'|'creator'), ogImage, jsonLd (array), feeds, viewer, wide (the home: 1080 px)
     */
    function page(o) {
        const description = (o.description || DEFAULT_DESCRIPTION).replace(/\s+/g, ' ').trim().slice(0, 300);
        const canonical = abs(o.canonicalPath || '/');
        const robots = o.robots || 'index,follow';
        const nav = {
            service: 'tips', apiBase: NETWORK_URL,
            links: NAV_LINKS.map((l) => ({ ...l, active: o.active === l.label.toLowerCase() })),
            history: { type: 'page', title: o.title || SITE_NAME },
            silentLogin: `${config.baseUrl}/auth/login?silent=1&next={url}`,
            sessionUrl: '/auth/me',
            loginUrl: '/auth/login?next={path}',   // filled from the current page (boost moves between pages)
            logoutUrl: '/auth/logout?next={path}',   // Sign out in the shared navbar ends this site's session too
            notificationsRealtime: true,   // the bell hears new notifications over OpenVibe.Events (Shared 1.22.0)
        };
        const footer = { service: 'tips', variant: 'auto', path: o.canonicalPath, mount: '#ov-footer', brandName: SITE_NAME, updates: '/updates' };   // full on the front page only (Shared 4.19)
        // Every indexable page has a Markdown twin (server/agent-pages.js) and names it in the head. A page
        // rendered for a signed-in person (noindex) never advertises one.
        const agentHead = o.canonicalPath && !String(robots).includes('noindex')
            ? require('openvibe-shared/agent-layer').linkHeaderTags(canonical, `${String(config.baseUrl).replace(/\/+$/, '')}/llms.txt`).head
            : '';
        const who = o.viewer
            ? `<span class="who">Signed in as <b>${esc(o.viewer.name || o.viewer.username || 'you')}</b> · <a href="/auth/logout?next=/">Sign out</a></span>`
            : `<a class="who" href="/auth/login?next=${encodeURIComponent(o.canonicalPath || '/')}">Sign in</a>`;
        // shell.page writes the document, the SEO head, the theme-loader, navbar.js/footer.js with the
        // navbar init, the noscript nav and the SSR footer; the rest of the head is this site's own.
        return shell.page({
            name: SITE_NAME, service: 'tips', lang: 'en',
            title: o.title || `${SITE_NAME} — support the creators you watch`,
            titleSuffix: o.title ? ` · ${SITE_NAME}` : undefined,
            siteName: SITE_NAME, description, canonical, robots,
            type: o.ogType || 'website', image: o.ogImage, jsonLd: o.jsonLd,
            navbar: nav, footer, home: '/', navLinks: NAV_LINKS,
            head: [
                '<meta name="referrer" content="strict-origin-when-cross-origin">',
                agentHead,
                o.feeds ? require('openvibe-shared/seo').feedLinkTags(o.feeds) : '',
                appIcon.headTags({ site: 'tips' }),
                release ? release.metaTag() : '',
                `<link rel="stylesheet" href="${asset('css/tips.css')}">`,
                `<link rel="stylesheet" href="${ovServe.url('kit.css')}">`,
                // openvibe-shared stylesheets a page asks for by name (the home's showcase.css).
                ...(o.styles || []).map((name) => `<link rel="stylesheet" href="${ovServe.url(name)}">`),
                o.uploadKit ? `<link rel="stylesheet" href="${ovServe.url('ov-upload.css')}">` : '',
                o.uploadKit ? `<script src="${ovServe.url('ov-upload.js')}" defer></script>` : '',
                o.uploadKit ? `<script src="${asset('js/sound-upload.js')}" defer></script>` : '',
                `<meta name="ov-boost" content="tips@${esc(RELEASE)}">`,
                `<script src="${ovServe.url('boost.js')}" data-main="#main" defer></script>`,
                // Payments closed: Shared's note, drawn by tips.js over the words the page carries (pages.paymentsNote).
                ...(PAY_NOTE.test(o.body || '') ? [`<link rel="stylesheet" href="${ovServe.url('ov-payments-note.css')}" data-ov-payments-note>`,
                    `<script src="${ovServe.url('ov-payments-note.js')}" defer></script>`] : []),
                `<script src="${asset('js/tips.js')}" defer></script>`,
                // The rules that show the picked part of a pick block are written for the page, because there is one per part.
                ...(o.inlineStyles || []).map((css) => `<style>${css}</style>`),
            ].filter(Boolean).join('\n'),
            body: `<div id="navbar-mount"></div>
<header class="site-head"><a class="brand" href="/">${SITE_NAME}</a><nav>${NAV_LINKS.map((l) => `<a href="${l.href}"${o.active === l.label.toLowerCase() ? ' aria-current="page"' : ''}>${l.label}</a>`).join('')}</nav>${who}</header>
<main id="main" class="page${o.wide ? ' page-wide' : ''}">
${o.body || ''}
${o.canonicalPath === '/' && o.active === 'home' ? foldBlock({ id: 'shipped', head: `<h2 id="h-shipped">Recently shipped on ${SITE_NAME}</h2>`, html: frame.shipped({ service: 'tips', title: `Recently shipped on ${SITE_NAME}` }) }) : ''}
</main>
<script>
window.__OV_PAGE = ${JSON.stringify({ navbar: nav, footer }).replace(/</g, '\\u003c')};
window.addEventListener('DOMContentLoaded', function () {
  if (window.OpenVibeNavbar) document.documentElement.classList.add('ov-has-navbar');
  try { if (window.OpenVibeFooter) OpenVibeFooter.init(window.__OV_PAGE.footer); } catch (e) { /* the SSR footer stays */ }
});
</script>`,
            bodyAttributes: { 'data-page': o.active || 'page' },
        });
    }

    return { page, abs };
}

module.exports = { createLayout, setRelease, esc, asset, assetVersion, SITE_NAME, DEFAULT_DESCRIPTION };
