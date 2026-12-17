'use strict';

// Real Tips HTTP and loopback-only Network transport failures, not hand-injected verdicts.
const assert = require('node:assert/strict');
const http = require('node:http');
const { ids } = require('openvibe-contracts');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const legacy = '/internal/identity/resolve', batch = '/internal/identity/resolve-batch', token = '/oauth/token';
    const faults = new Map();
    const calls = [];
    const server = http.createServer((req, res) => {
        const key = new URL(req.url, 'http://loopback.test').pathname;
        const fault = faults.get(key);
        assert.ok(fault, key);
        calls.push({ key, method: req.method, url: req.url });
        if (key !== token) assert.match(req.headers.authorization, /^Bearer /);
        if (fault === 'timeout') return; // The client's real abort deadline closes the request.
        if (fault === 'disconnect') return req.socket.destroy();
        req.resume();
        res.writeHead(fault.status, { 'Content-Type': 'application/json', ...fault.headers });
        res.end(typeof fault.body === 'string' ? fault.body : JSON.stringify(fault.body || {}));
    });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const fetchImpl = (url, init) => {
        const u = new URL(url);
        assert.equal(u.hostname, '127.0.0.1');
        const identityToken = u.pathname === token && new URLSearchParams(init.body).get('scope') === 'identity.subject.resolve';
        const target = faults.has(u.pathname) && (u.pathname !== token || identityToken) ? origin + u.pathname + u.search : url;
        return fetch(target, init);
    };
    const appOpts = { fetchImpl, liveNow: { list: async () => [] } };
    const read = (t, path, options) => fetch(t.base + path, { redirect: 'manual', ...options });
    const result = async (t, path, expected, options) => {
        const r = await read(t, path, options);
        assert.equal(r.status, expected, path);
        assert.match(r.headers.get('cache-control'), /no-store/);
        assert.equal(r.headers.get('location'), null);
        const body = await r.text();
        if (expected !== 200) assert.doesNotMatch(body, /Panel headline|Local-only headline|Off page headline|usr_/);
        return { r, body };
    };
    let t;
    try {
        t = await boot({ appOpts });
        const a = await t.creator('paneluser', { settings: { headline: 'Panel headline' } });
        const b = await t.creator('other');
        const hidden = await t.creator('offpage', { settings: { page_enabled: false, headline: 'Off page headline' } });
        const viewer = t.network.newUser('separatesupporter');
        const cookies = { Cookie: `ov_token=${t.network.signUser(viewer)}` };
        const stable = '/u/' + a.subject;
        const field = (html, name) => html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1];
        const healthy = await result(t, stable, 200, { headers: cookies });
        assert.ok(healthy.body.includes(`action="${stable}/tip"`));
        const form = { creator_subject: field(healthy.body, 'creator_subject'), csrf: field(healthy.body, 'csrf'),
            idem: field(healthy.body, 'idem'), amount: '250' };
        assert.equal(form.creator_subject, a.subject);
        assert.ok(form.csrf);
        const legacyHtml = '/@PaNelUser/?source=twitch%2Fpanel';
        const legacyMd = '/paneluser.md';
        async function publicOffline(t, path, md = false, headers = cookies, subject = a.subject, title = 'Panel headline') {
            const { r, body } = await result(t, path, 200, { headers });
            assert.match(r.headers.get('content-type'), md ? /^text\/markdown\b/ : /^text\/html\b/);
            assert.match(r.headers.get('x-robots-tag'), /noindex/);
            assert.match(r.headers.get('vary'), /Accept/i);
            assert.ok(body.includes(title), path);
            assert.ok(body.includes(`/u/${subject}/goals`), 'links only to a pinned subject');
            assert.doesNotMatch(body, /tip-form|name="creator_subject"|Checkout \(|Sign in to send|separatesupporter/);
            assert.ok(!body.includes(viewer.subject) && !body.includes(b.subject) && !body.includes(`/u/${subject}/tip`));
        }
        await check('pre-reuse: top-level HTML and Markdown survive real timeout, socket failure, 429 and 5xx', async () => {
            for (const fault of ['timeout', 'disconnect', { status: 429 }, { status: 503 }]) {
                faults.set(legacy, fault);
                await Promise.all([publicOffline(t, legacyHtml), publicOffline(t, legacyMd, true)]);
            }
            await publicOffline(t, '/@paneluser?format=markdown&from=bookmark', true);
            await publicOffline(t, '/paneluser', true, { ...cookies, Accept: 'text/markdown' });
            await publicOffline(t, '/@paneluser.md/', true);
            assert.ok(calls.some((x) => x.url === `${legacy}?legacy_username=paneluser` && x.method === 'GET'));
            for (const path of ['/paneluser/goals', '/@paneluser/goals.md', '/@paneluser/supporters?format=markdown']) {
                await result(t, path, 503);
            }
            await result(t, '/@paneluser', 503, { method: 'HEAD' });
            const fresh = await t.call('GET', '/api/v1/profiles/paneluser', { token: null });
            assert.equal(fresh.status, 200);
            assert.equal(fresh.json.profile.url, 'http://tips.test' + stable);
        });
        await check('public outage read requires exactly one eligible local row, and no owner preview', async () => {
            const solo = ids.newId('user');
            await t.db.exec(`INSERT INTO creator_tip_profiles (creator_subject, handle, display_name, headline, page_enabled, created_at, updated_at)
                VALUES ($1, 'onlylocal', 'OnlyLocal', 'Local-only headline', true, now(), now())`, [solo]);
            await publicOffline(t, '/@onlylocal', false, cookies, solo, 'Local-only headline');
            await result(t, '/@offpage', 503, { headers: { Cookie: `ov_token=${t.network.signUser(hidden)}` } });
            await result(t, '/@notlocal.md', 503);
            await t.db.exec(`INSERT INTO creator_tip_profiles (creator_subject, handle, display_name, page_enabled, created_at, updated_at)
                VALUES ('malformed-local-id', 'PanelUser', 'Invalid row', false, now(), now())`);
            try { await result(t, '/@paneluser', 503); } finally {
                await t.db.exec("DELETE FROM creator_tip_profiles WHERE creator_subject = 'malformed-local-id'");
            }
        });
        await check('authoritative not found, unsafe or malformed proof, bad auth, older selectors and redirects never fall back', async () => {
            const good = { network_id: 1, current: 'paneluser', renamed: false, subject_id: a.subject, legacy_link: true };
            for (const fault of [
                { status: 404 },
                { status: 200, body: { ...good, legacy_link: false } },
                { status: 200, body: { ...good, subject_id: b.subject } },
                { status: 200, body: { ...good, subject_id: 'not-a-subject' } },
                { status: 200, body: 'bad json' },
                { status: 429, body: { ...good, legacy_link: false } },
                { status: 502, body: { code: 'identity.subject_not_found' } },
                { status: 503, body: { status: 403 } },
                { status: 400 },
                { status: 401 },
                { status: 403 },
                { status: 302, headers: { Location: origin + '/not-followed' } },
            ]) {
                faults.set(legacy, fault);
                await result(t, legacyHtml, fault.status === 404 ? 404 : 503);
                await result(t, legacyMd, fault.status === 404 ? 404 : 503);
            }
            assert.ok(!calls.some((entry) => entry.url === '/not-followed'));
        });
        await check('strict, projection or propagated reuse setting disables compatibility even with this local row', async () => {
            faults.set(legacy, { status: 503 });
            for (const env of [{ TIPS_LEGACY_PROFILE_STRICT: '1' }, { TIPS_NETWORK_USERNAMES: 'on' },
                { NETWORK_USERNAME_ENABLED: '1' }, { TIPS_LEGACY_PROFILE_STRICT: 'mistyped' }]) {
                const cold = await boot({ share: t, db: t.db, appOpts, env });
                try {
                    await result(cold, legacyHtml, 503);
                    await result(cold, legacyMd, 503);
                } finally { await cold.close(); }
            }
        });
        await check('cold token timeouts, 429 and 5xx permit only the default read; auth, redirect and malformed token errors do not', async () => {
            const cold = await boot({ share: t, db: t.db, appOpts });
            try {
                for (const fault of ['timeout', { status: 429 }, { status: 502 }]) {
                    faults.set(token, fault);
                    await Promise.all([publicOffline(cold, legacyHtml), publicOffline(cold, legacyMd, true)]);
                }
                for (const fault of [{ status: 401 }, { status: 403 }, { status: 200, body: 'not a token' },
                    { status: 502, body: { error: 'invalid_client' } },
                    { status: 302, headers: { Location: origin + '/not-followed' } }]) {
                    faults.set(token, fault);
                    await result(cold, legacyHtml, 503);
                    await result(cold, legacyMd, 503);
                }
                // One allowed retry for an expired token never converts an explicit 401 into local coverage.
                faults.delete(token);
                faults.set(legacy, { status: 401 });
                await result(cold, legacyHtml, 503);
                assert.ok(!calls.some((entry) => entry.url === '/not-followed'));
            } finally { faults.delete(token); await cold.close(); }
        });
        await check('saved handle, pinned browser, paid API and other handle-addressed writes refuse the outage without side effects', async () => {
            faults.set(legacy, { status: 503 });
            faults.set(batch, { status: 429 });
            const before = await t.db.value('SELECT count(*) FROM tip_interactions');
            const beforeGoals = await t.db.value('SELECT count(*) FROM tip_goals');
            const browserTip = (path, pay_with, expected) => result(t, path, expected,
                { method: 'POST', headers: cookies, body: new URLSearchParams({ ...form, pay_with }) });
            for (const funding of ['credit', 'checkout']) {
                await browserTip('/@paneluser/tip', funding, 409);
                await browserTip(stable + '/tip', funding, 503);
            }
            await result(t, '/moderate/paneluser/tint_missing/hide', 503, { method: 'POST',
                headers: { Cookie: `ov_token=${t.network.signUser(a)}` }, body: new URLSearchParams({ reason: 'fixture' }) });
            for (const [method, path, options] of [
                ['POST', '/checkout', { user: viewer, body: { creator: 'paneluser', amount: 250 } }],
                ['POST', '/paid-messages', { user: viewer, body: { creator: 'paneluser', amount: 250, message: 'A note' } }],
                ['POST', '/tts-requests', { user: viewer, body: { creator: 'paneluser', amount: 250, tts: { text: 'A note' } } }],
                ['POST', '/media-requests', { user: viewer, body: { creator: 'paneluser', amount: 250 } }],
                ['POST', '/sound-requests', { user: viewer, body: { creator: 'paneluser', amount: 250 } }],
                ['POST', '/interactions/external', { body: { creator: 'paneluser', amount: 250 } }],
                ['PATCH', '/profiles/paneluser', { user: a, body: { headline: 'Should not be written' } }],
                ['POST', '/goals', { user: a, body: { creator: 'paneluser', title: 'Should not be created', target_amount: 5000 } }],
            ]) {
                const out = await t.call(method, '/api/v1' + path, options);
                assert.equal(out.status, 503, out.text);
                assert.match(out.text, /tips\.identity_unavailable/);
            }
            assert.equal(await t.db.value('SELECT count(*) FROM tip_interactions'), before);
            assert.equal(await t.db.value('SELECT count(*) FROM tip_goals'), beforeGoals);
            assert.equal(t.billing.transfers().length, 0);
            assert.equal(t.billing.intents.size, 0);
            assert.equal(await t.db.value('SELECT headline FROM creator_tip_profiles WHERE creator_subject = $1', [a.subject]), 'Panel headline');
            faults.clear();
            const updated = await t.call('PATCH', '/api/v1/profiles/paneluser', { user: a, body: { headline: 'Verified update' } });
            assert.equal(updated.status, 200, updated.text);
            assert.equal(updated.json.profile.creator.id, a.subject);
            const missing = await t.call('PATCH', '/api/v1/profiles/onlylocal', { body: { headline: 'Must not update a local-only row' } });
            assert.equal(missing.status, 404, missing.text);
        });
    } finally {
        if (t) await t.close();
        server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
