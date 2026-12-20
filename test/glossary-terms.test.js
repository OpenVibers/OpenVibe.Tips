'use strict';
/**
 * /glossary (plan-link-graph-1218 piece 7, Tips): the per-site glossary page rendered from the network
 * term registry. The registry client caches by TTL, serves its last good entry when a refresh fails,
 * and propagates the failure when it has nothing — the page then answers an honest 503. Entries
 * without a label or an https target never reach the page. The route is exempt from the legacy
 * handle middleware, so /glossary is a page, not somebody's handle.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/app');
const { createTermsClient, cleanTerm } = require('../server/clients/terms');
const pages = require('../server/web/pages');

const TERMS = {
    version: '2026-12-19.1',
    terms: [
        { id: 't1', label: 'OpenVibe.Live', url: 'https://openvibe.live/', summary: 'Watch streams live.', site: 'live', kind: 'site', aliases: ['Live'] },
        { id: 't2', label: 'WebRTC', url: 'https://openvibe.wiki/s/openvibe/webrtc', summary: 'Real-time media in the browser.', site: 'wiki', kind: 'concept', aliases: [] },
        { id: 't3', label: 'javascript:alert(1)', url: 'javascript:alert(1)', kind: 'concept' },
        { id: 't4', label: '', url: 'https://openvibe.live/no-label', kind: 'site' },
        'not-an-object',
    ],
};
const jsonRes = (body, ok = true, status = 200) => ({ ok, status, json: async () => body });

(async () => {
    // cleanTerm: only labelled https targets survive.
    assert.equal(cleanTerm(null), null);
    assert.equal(cleanTerm({ label: 'X', url: 'javascript:alert(1)' }), null);
    assert.equal(cleanTerm({ label: 'X', url: 'http://openvibe.live/' }), null, 'http targets are not linked');
    assert.equal(cleanTerm({ label: ' ', url: 'https://openvibe.live/' }), null);
    assert.deepStrictEqual(cleanTerm(TERMS.terms[0]).aliases, ['Live']);

    // Client: TTL cache, stale-on-error, propagate-with-nothing.
    let now = 1000000;
    let calls = 0;
    let fail = false;
    const client = createTermsClient({
        networkUrl: 'https://network.test', ttlMs: 60000, now: () => now,
        fetchImpl: async () => { calls++; if (fail) throw new Error('registry down'); return jsonRes(TERMS); },
    });
    const first = await client.list();
    assert.equal(first.version, '2026-12-19.1');
    assert.deepStrictEqual(first.terms.map((t) => t.id), ['t1', 't2'], 'bad entries filtered');
    await client.list();
    assert.equal(calls, 1, 'fresh cache serves without fetching');
    now += 61000;
    await client.list();
    assert.equal(calls, 2, 'expired cache refetches');
    fail = true;
    now += 61000;
    assert.equal((await client.list()).terms.length, 2, 'failed refresh serves the last good entry');
    const empty = createTermsClient({ networkUrl: 'https://network.test', fetchImpl: async () => { throw new Error('down'); } });
    await assert.rejects(empty.list(), /down/);
    const badStatus = createTermsClient({ networkUrl: 'https://network.test', fetchImpl: async () => jsonRes({}, false, 503) });
    await assert.rejects(badStatus.list(), /503/);

    // Renderer: kind order, label order, escaping, honest empty state.
    const page = String(pages.glossaryPage({ version: 'v9', terms: [
        { label: 'WebRTC', url: 'https://openvibe.wiki/s/openvibe/webrtc', summary: 'Real-time media.', site: 'wiki', kind: 'concept', aliases: [] },
        { label: 'OpenVibe.Live', url: 'https://openvibe.live/', summary: 'Watch streams live.', site: 'live', kind: 'site', aliases: ['Live'] },
        { label: '<script>alert(1)</script>', url: 'https://openvibe.live/x', summary: '', site: '', kind: 'site', aliases: [] },
    ] }));
    assert.ok(page.indexOf('>Sites<') > -1 && page.indexOf('>Sites<') < page.indexOf('>Concepts<'), 'plan kind order: sites before concepts');
    assert.ok(page.indexOf('&lt;script&gt;') > -1 && !page.includes('<script>alert(1)</script>'), 'labels are escaped');
    assert.match(page, /Also called: Live/);
    assert.match(page, /version v9/);
    assert.match(String(pages.glossaryPage({ terms: [] })), /Nothing is in the network glossary yet/);

    // Route: /glossary serves the registry page past the legacy-handle middleware.
    const stub = http.createServer((req, res) => {
        if (req.url.startsWith('/api/v1/terms')) {
            res.writeHead(200, { 'content-type': 'application/json', etag: `"${TERMS.version}"` });
            return res.end(JSON.stringify(TERMS));
        }
        res.writeHead(404).end();
    });
    await new Promise((r) => stub.listen(0, '127.0.0.1', r));
    const t = await boot({ env: { OV_NETWORK_URL: `http://127.0.0.1:${stub.address().port}` } });
    try {
        await check('/glossary renders the stub registry anonymously, with JSON-LD', async () => {
            const res = await fetch(`${t.base}/glossary`);
            assert.strictEqual(res.status, 200, `status ${res.status}`);
            const html = await res.text();
            assert.ok(html.includes('>OpenVibe.Live</a>'), 'site term linked by label');
            assert.ok(html.includes('https://openvibe.live/'), 'site target present');
            assert.ok(html.includes('WebRTC'), 'concept term listed');
            assert.ok(!html.includes('javascript:alert(1)'), 'non-https targets never render');
            assert.ok(html.includes('ItemList'), 'JSON-LD list rides the page');
        });
    } finally {
        await t.close();
        stub.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
