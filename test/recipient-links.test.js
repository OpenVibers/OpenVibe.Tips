'use strict';

// The real Tips HTTP handlers and database, with Network's *responses* as fixtures.
// Network tests its registry and reuse policy. Tips is never told the coverage or
// reuse flag: even with its own projection flag off it must respect each verdict.
const assert = require('node:assert/strict');
const { boot, check, done } = require('./helpers/app');
const { startVip } = require('./helpers/stubs');

(async () => {
    const vip = await startVip();
    let verdict;
    let requests = 0;
    let discovery = 0;
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(url);
        if (u.pathname === '/internal/identity/resolve') {
            requests++;
            assert.equal(init.method, 'GET');
            assert.equal(init.redirect, 'manual');
            assert.match(new Headers(init.headers).get('authorization'), /^Bearer /);
            assert.equal(u.search, '?legacy_username=presskit');
            return verdict ? Response.json(verdict) : new Response(null, { status: 404 });
        }
        if (u.pathname.startsWith('/api/v1/users/names/')) discovery++;
        assert.equal(u.hostname, '127.0.0.1');
        return fetch(url, init);
    };
    const t = await boot({ env: { TIPS_NETWORK_USERNAMES: 'off', TIPS_VIP_URL: vip.url, TIPS_VIP_PLANS_TTL_MS: '0', TIPS_VIP_PUBLIC_URL: 'https://openvibe.vip' },
        appOpts: { fetchImpl, liveNow: { list: async () => [] } } });
    try {
        const a = await t.creator('presskit', { settings: { page: { supporters_page: true } } });
        const b = await t.creator('second');
        const stable = '/u/' + a.subject;
        const safe = { network_id: 1, subject_id: a.subject, current: 'presskit', renamed: false, legacy_link: true };
        const read = (path, options = {}) => fetch(t.base + path, { redirect: 'manual', ...options });
        const cases = [];
        for (const stem of ['/@PrEssKit', '/presskit']) {
            for (const subpage of ['', '/goals', '/supporters']) {
                for (const kind of ['html', 'slash', 'md', 'query', 'accept', 'head']) {
                    const suffix = subpage + (kind === 'md' ? '.md' : '');
                    const query = (kind === 'query' ? '?format=markdown&' : '?') + 'ref=twitch%2Fpanel';
                    cases.push({
                        path: stem + suffix + (kind === 'slash' ? '/' : '') + query, destination: stable + suffix + query,
                        options: { method: kind === 'head' ? 'HEAD' : 'GET', headers: kind === 'accept' ? { Accept: 'text/markdown' } : {} },
                        markdown: ['md', 'query', 'accept'].includes(kind),
                    });
                }
            }
        }
        assert.equal(cases.length, 36);
        async function panels(answer, follow = false) {
            verdict = answer;
            const before = requests;
            for (const { path, destination, options, markdown } of cases) {
                const r = await read(path, options);
                assert.equal(r.status, answer ? 302 : 404, path);
                assert.match(r.headers.get('cache-control'), /no-store/);
                assert.equal(r.headers.get('location'), answer ? destination : null, path);
                const body = await r.text();
                assert.ok(!body.includes(b.subject));
                if (!answer) assert.ok(!body.includes(a.subject));
                if (!follow) continue;
                const final = await read(destination, options);
                assert.equal(final.status, 200, path);
                assert.equal(final.headers.get('location'), null, path);
                if (markdown) assert.match(final.headers.get('content-type'), /text\/markdown/);
                else assert.match(final.headers.get('cache-control'), /private, no-store/);
                assert.ok(!(await final.text()).includes(b.subject));
            }
            assert.equal(requests - before, cases.length, 'one authoritative check per saved URL, no warm fallback');
            assert.equal(discovery, 0);
        }
        await check('reuse OFF, empty coverage: affirmative Network proof preserves all 36 Twitch panel variants', async () => {
            await panels(safe, true);
            const before = requests;
            for (const path of ['/index.md', '/updates', '/sitemap.xml', '/api/v1/profiles/presskit']) {
                const r = await read(path);
                assert.equal(r.status, 200, path);
                await r.text();
            }
            assert.equal(requests, before, 'site routes and fresh API discovery are not payment landings');
        });
        await check('reuse ON without coverage: denied panels cannot fall back to a matching local row', async () => {
            await panels(null);
            await panels(safe); // Once the authority attests coverage, a clean link is usable again.
        });
        await check('known reuse (same Network refusal in either state): all variants stay denied; old forms never redirect or pay', async () => {
            // The second user takes the old name locally too. Neither row is a continuity proof.
            await t.db.exec("UPDATE creator_tip_profiles SET handle = 'newpress' WHERE creator_subject = $1", [a.subject]);
            await t.db.exec("UPDATE creator_tip_profiles SET handle = 'presskit' WHERE creator_subject = $1", [b.subject]);
            // Both reuse states produce the same anonymous 404 for a known reused key.
            await panels(null);
            for (const path of ['/@presskit/tip', '/presskit/tip']) {
                const r = await read(path, { method: 'POST', body: new URLSearchParams({ creator_subject: a.subject, amount: '100' }) });
                assert.equal(r.status, 409);
                assert.equal(r.headers.get('location'), null);
                assert.match(r.headers.get('cache-control'), /no-store/);
            }
            assert.equal(t.billing.transfers().length, 0);
        });
        await check('the original subject page, form, Watch and VIP Join remain on A after reuse', async () => {
            vip.state.creators.set(a.subject, { username: 'presskit',
                plans: [{ id: 'plan_gold', slug: 'gold', tier: 1, purchasable: true, current_version: { name: 'Gold' } }] });
            const post = await t.call('POST', '/api/v1/profiles/me/posts', { user: a, body: { title: 'Member note', body: 'private', tiers: [1] } });
            assert.equal(post.status, 201, post.text);
            const page = await read(stable);
            assert.equal(page.status, 200);
            assert.equal(page.headers.get('location'), null);
            const html = await page.text();
            for (const link of [stable + '/goals', stable + '/supporters', 'https://openvibe.live' + stable, 'https://openvibe.vip' + stable + '#plan-gold']) {
                assert.ok(html.includes('href="' + link + '"'), link);
            }
            assert.ok(html.includes('action="' + stable + '/tip"'));
            assert.ok(html.includes('name="creator_subject" value="' + a.subject + '"'));
            assert.ok(!html.includes(b.subject));
            const fresh = await t.call('GET', '/api/v1/profiles/presskit', { token: null });
            assert.equal(fresh.status, 200);
            assert.equal(fresh.json.profile.creator.id, b.subject);
            assert.equal(fresh.json.profile.url, 'http://tips.test/u/' + b.subject);
            assert.equal(t.billing.transfers().length, 0);
        });
    } finally {
        await t.close();
        await vip.close();
    }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
