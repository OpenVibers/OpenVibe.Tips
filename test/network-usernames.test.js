'use strict';

// Real routes, sessions, PostgreSQL-compatible persistence and Billing stub. Only Network's
// new reads are fixtures; neither money nor customer data ever crosses the test boundary.
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const people = new Map(), aliases = new Map(), calls = [];
    let mode = 'ok';
    const save = (u, username, display_name, identity_version = 1, more = {}) => {
        people.set(u.subject, { subject: { type: 'user', id: u.subject }, username, display_name, identity_version, ...more });
    };
    const fetchImpl = async (url, init = {}) => {
        const path = new URL(url).pathname;
        if (path === '/internal/identity/resolve-batch') {
            assert.match(init.headers.Authorization, /^Bearer /);
            const { subject_ids } = JSON.parse(init.body);
            calls.push(subject_ids);
            if (mode === 'offline') return new Response('', { status: 503 });
            if (mode === 'wrong') return Response.json({ results: { [subject_ids[0]]: people.get(fan.subject) } });
            return Response.json({ results: Object.fromEntries(subject_ids.map((id) => [id, people.get(id) || null])) });
        }
        if (path.startsWith('/api/v1/users/names/')) {
            assert.equal(init.redirect, 'error');
            if (mode === 'offline') return new Response('', { status: 503 });
            const key = path.split('/').pop();
            const p = [...people.values()].find((x) => x.username === key) || people.get(aliases.get(key));
            if (!p || p.deleted || p.banned) return new Response('', { status: 404 });
            return Response.json({ current: p.username, display_name: p.display_name, subject_id: p.subject.id,
                renamed: key !== p.username, identity_version: p.identity_version });
        }
        return fetch(url, init);
    };
    const t = await boot({ env: { TIPS_NETWORK_USERNAMES: 'on' }, appOpts: { fetchImpl, liveNow: { list: async () => [] } } });
    const owner = t.network.newUser('oldname');
    const other = t.network.newUser('other');
    const fan = t.network.newUser('fan');
    save(owner, 'oldname', 'OldName');
    save(other, 'other', 'Other');
    save(fan, 'fan', 'Fan');
    const enable = (user, settings = {}) => t.call('PATCH', '/api/v1/profiles/me', { user, body: { page_enabled: true, ...settings } });
    const read = (ref) => t.call('GET', `/api/v1/profiles/${ref}`, { token: null });
    const get = (url, viewer = null, body = null) => fetch(t.base + url, {
        redirect: 'manual', headers: viewer ? { Cookie: `ov_token=${t.network.signUser(viewer)}` } : {},
        ...(body ? { method: 'POST', body: new URLSearchParams(body) } : {}),
    });
    const field = (html, name) => html.match(new RegExp(`name="${name}" value="([^"]*)"`))?.[1];
    t.billing.fund(fan.subject, 10_000);
    let form;
    await check('a pre-cutover profile stays attached to its subject; new pages bind a recipient and have no name override', async () => {
        await t.db.exec("INSERT INTO creator_tip_profiles (creator_subject, handle, display_name, page_enabled, created_at, updated_at) VALUES ($1, 'oldname', 'Unrelated', TRUE, now(), now())", [owner.subject]);
        const r = await read('OldName');
        assert.equal(r.status, 200, r.text);
        assert.equal(r.json.profile.display_name, 'OldName');
        assert.equal(r.json.profile.creator.id, owner.subject);
        const page = await get('/@oldname', fan);
        assert.equal(page.status, 200);
        const html = await page.text();
        assert.doesNotMatch(html, /name="supporter_name"|Unrelated/);
        form = { kind: 'tip', amount: '100', csrf: field(html, 'csrf'), idem: field(html, 'idem'), creator_subject: field(html, 'creator_subject') };
        assert.equal(form.creator_subject, owner.subject);
        assert.ok(form.csrf);
        assert.equal((await enable(owner, { display_name: 'Admin' })).status, 422);
        assert.equal((await t.call('PATCH', `/api/v1/profiles/${other.subject}`, { body: { handle: 'oldname' } })).status, 422);
    });
    await check('one temporary hop for a reserved name, no money API alias, no stale name from old sessions', async () => {
        save(owner, 'middle', 'Middle', 2);
        aliases.set('oldname', owner.subject);
        save(owner, 'alexdev', 'AlexDev', 3);
        aliases.set('middle', owner.subject);
        for (const start of ['/@oldname', '/oldname', '/@AlExDeV', '/@middle', `/u/${owner.subject}`]) {
            const r = await get(start + '?via=network');
            assert.equal(r.status, 302, start);
            assert.equal(r.headers.get('location'), '/@alexdev?via=network');
            assert.match(r.headers.get('cache-control'), /no-store/);
        }
        assert.equal((await get('/@oldname/goals.md')).headers.get('location'), '/@alexdev/goals.md');
        assert.equal((await read('oldname')).status, 404);
        assert.equal((await get('/@oldname/tip', fan, form)).status, 404);
        const stale = await enable({ ...owner, display_name: 'Unrelated' });
        assert.equal(stale.status, 200, stale.text);
        assert.equal(stale.json.profile.handle, 'alexdev');
        assert.equal(stale.json.profile.display_name, 'AlexDev');
        assert.equal(stale.json.profile.identity_version, 3);
        aliases.delete('oldname');
        assert.equal((await get('/@oldname')).status, 404);
        assert.equal((await get('/oldname')).status, 404);
    });
    await check('reassignment cannot steal a page, old payment form or API checkout; one batch labels the public list', async () => {
        save(other, 'oldname', 'Unrelated', 2);
        const opened = await enable(other);
        assert.equal(opened.status, 200, opened.text);
        assert.equal(opened.json.profile.display_name, 'oldname');
        assert.equal((await read('oldname')).json.profile.creator.id, other.subject);
        assert.equal((await read(owner.subject)).json.profile.handle, 'alexdev');
        assert.equal((await get('/@oldname/tip', fan, form)).status, 409);
        assert.equal((await get('/@oldname/tip', fan, { ...form, creator_subject: '' })).status, 409);
        assert.equal((await t.call('POST', '/api/v1/checkout', { user: fan, body: { creator: 'oldname', amount: 15 } })).status, 422);
        assert.equal(t.billing.transfers().length, 0);
        const before = calls.length;
        const home = await (await get('/')).text();
        assert.match(home, /AlexDev/);
        assert.doesNotMatch(home, /Unrelated|~usr_/);
        assert.equal(calls.length, before + 1);
        assert.equal(calls.at(-1).length, 2);
        const sitemap = await (await get('/sitemap.xml')).text();
        assert.match(sitemap, /\/@alexdev/);
        assert.doesNotMatch(sitemap, /~usr_/);
    });
    await check('fresh payment uses only the selected subject and the current capitalization, including idempotent retry', async () => {
        save(fan, 'newfan', 'NewFan', 2);
        const send = () => t.call('POST', '/api/v1/checkout', { user: fan, key: 'network-payment-replay-1',
            body: { creator: { type: 'user', id: owner.subject }, amount: 15, supporter_name: 'Staff' } });
        const r = await send();
        assert.equal(r.status, 201, r.text);
        const stored = await t.domain.interactions.get(t.db, r.json.interaction.id);
        assert.equal(stored.creator_subject, owner.subject);
        assert.equal(stored.supporter_subject, fan.subject);
        assert.equal(stored.supporter_name, 'NewFan');
        assert.equal((await send()).json.interaction.id, stored.id);
        assert.equal(t.billing.transfers().length, 1);
    });
    await check('unavailable authority, mismatched subject, account tombstones and hidden pages cannot fall back to local names', async () => {
        mode = 'offline';
        assert.equal((await read('oldname')).status, 503);
        assert.equal((await read(owner.subject)).status, 503);
        mode = 'wrong';
        assert.equal((await read(owner.subject)).status, 503);
        mode = 'ok';
        save(owner, 'alexdev', 'AlexDev', 4, { deleted: true });
        assert.equal((await read(owner.subject)).status, 404);
        assert.equal((await get(`/u/${owner.subject}`)).status, 404);
        save(owner, 'alexdev', 'AlexDev', 5);
        assert.equal((await enable(owner, { page_enabled: false })).status, 200);
        assert.equal((await get('/@middle')).status, 404);
        assert.equal((await get(`/u/${owner.subject}`)).status, 404);
    });
    await check('large sitemaps split into subject-keyed ranges without per-creator fanout', async () => {
        const { ids } = require('openvibe-contracts');
        const subjects = Array.from({ length: 501 }, (_, i) => {
            const subject = ids.newId('user');
            save({ subject }, `creator${i}`, `Creator${i}`);
            return subject;
        });
        await t.db.exec(`INSERT INTO creator_tip_profiles (creator_subject, handle, display_name, page_enabled, created_at, updated_at)
            SELECT id, '~' || id, 'legacy', TRUE, now(), now() FROM unnest($1::text[]) AS input(id)`, [subjects]);
        const before = calls.length;
        const index = await (await get('/sitemap.xml')).text();
        assert.equal(calls.length, before);
        const items = [...index.matchAll(/<loc>http:\/\/tips\.test(\/sitemap\.xml\?start=usr_[A-Z0-9]+)<\/loc>/g)];
        assert.equal(items.length, 2, index.slice(0, 160));
        const pages = await Promise.all(items.map(async (item) => (await get(item[1])).text()));
        assert.equal(calls.length, before + 2);
        assert.ok(calls.slice(before).every((batch) => batch.length <= 500));
        assert.equal(new Set([...pages.join('').matchAll(/\/@creator(\d+)</g)].map((m) => m[1])).size, subjects.length);
    });
    await t.close();
    done();
})().catch((error) => { console.error(error); process.exit(1); });
