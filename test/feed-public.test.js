'use strict';
/**
 * The public network feed source (openvibe-shared/feed-source, plan 10c): Tips' newest public, opt-in goals at
 * GET /api/v1/feed/public, in the feed.item@1 shape Network's site-feeds reads from every open site.
 *
 * Goals and profiles are seeded through the real API (plus direct-row edits only for malformed rows, hostile
 * markup/control characters and deterministic times the API itself does not take).
 */
const assert = require('assert');
const { normaliseItem, FEED_PATH } = require('openvibe-shared/feed-source');
const { boot, check, done } = require('./helpers/app');

const ORIGIN = 'https://openvibe.tips';
const HTML = /<script|window\.__tipsPwned|<\/?[a-z][^>]*>/i;

(async () => {
    const t = await boot();
    try {
        // At par (Billing scale 2): 1,200 units read 12.00 Vibes, 5,000 read 50.00.
        t.billing.state.vibesScale = 2;

        await check('empty store: an empty public feed with the shared envelope and headers', async () => {
            const r = await t.call('GET', FEED_PATH, { token: null });
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json;
            assert.deepStrictEqual(Object.keys(body).sort(), ['generated_at', 'items', 'restored', 'site', 'site_name', 'withdrawn']);
            assert.strictEqual(body.site, 'tips');
            assert.strictEqual(body.site_name, 'Tips');
            assert.deepStrictEqual(body.items, []);
            assert.deepStrictEqual(body.withdrawn, []);
            assert.deepStrictEqual(body.restored, []);
            assert.ok(Number.isFinite(Date.parse(body.generated_at)), 'generated_at is an instant');
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(r.headers.get('cache-control'), 'no-store');
            assert.ok(r.headers.get('etag'));
        });

        const alex = await t.creator('alex');
        const dana = await t.creator('dana', { settings: { page: { goal_amounts: false } } });
        const blair = await t.creator('blair', { settings: { page_enabled: false } });
        const fan = t.network.newUser('fan');
        t.billing.fund(fan.subject, 100_000);

        async function goal(user, body) {
            const r = await t.call('POST', '/api/v1/goals', { user, body });
            assert.strictEqual(r.status, 201, r.text);
            return r.json.goal;
        }
        async function tip(body) {
            const r = await t.call('POST', '/api/v1/checkout', { user: fan, body: { pay_with: 'credit', ...body } });
            assert.strictEqual(r.status, 201, r.text);
            return r.json.interaction;
        }

        const closed = await goal(alex, { title: 'Studio chair', description: 'Ergonomic chair for the desk.', target_amount: 2000 });
        const reached = await goal(alex, { title: 'Stream lights', description: 'Two soft lights for the wall.', target_amount: 100 });
        const hiddenAmounts = await goal(dana, { title: 'Quiet goal', description: 'Amounts hidden here.', target_amount: 5000 });
        const hostile = await goal(alex, {
            title: 'Hostile <script>alert("xss")</script> goal',
            description: '<p>Bright goal.</p><script>window.__tipsPwned = true</script><p>Keep <b>plain</b> text.</p>',
            target_amount: 500,
        });
        const active = await goal(alex, { title: 'New microphone', description: 'A clear mic for late-night streams.', target_amount: 5000 });
        const disabledGoal = await goal(blair, { title: 'Disabled page secret goal', description: 'Never listed.', target_amount: 100 });

        const close = await t.call('POST', `/api/v1/goals/${closed.id}/close`, { user: alex });
        assert.strictEqual(close.status, 200, close.text);
        const tipReached = await tip({ creator: 'alex', amount: 100, goal_id: reached.id, supporter_name: 'Secret Supporter', message: 'reached private note', privacy: { private_message: true } });
        const tipActive = await tip({ creator: 'alex', amount: 1200, goal_id: active.id, supporter_name: 'Secret Supporter', message: 'private note never in feed', privacy: { private_message: true } });
        const tipHidden = await tip({ creator: 'dana', amount: 2500, goal_id: hiddenAmounts.id, supporter_name: 'Hidden Amount Supporter', message: 'hidden goal note', privacy: { private_message: true } });
        assert.strictEqual(await t.db.value('SELECT count(*) FROM tip_goal_contributions WHERE goal_id = $1', [active.id]), 1);
        assert.ok(await t.db.value('SELECT reached_at FROM tip_goals WHERE id = $1', [reached.id]), 'the reached milestone is set');
        assert.strictEqual(Number(await t.db.value('SELECT COALESCE(SUM(amount - reversed_amount), 0) FROM tip_goal_contributions WHERE goal_id = $1', [hiddenAmounts.id])), 2500);

        // Hostile stored description with control characters and markup the page escapes; the feed cleans it.
        await t.db.exec('UPDATE tip_goals SET description = $2 WHERE id = $1', [
            hostile.id, 'Bright goal.\u0007 <p>Keep <b>plain</b> text.</p><script>window.__tipsPwned = true</script>\u0001',
        ]);

        const OLD = '2026-11-01T00:00:00.000Z';
        const insertGoal = (id, subject, title, description) => t.db.exec(
            `INSERT INTO tip_goals (id, creator_subject, title, description, target_amount, status, created_at, updated_at)
             VALUES ($1, $2, $3, $4, 100, 'active', $5, $5)`, [id, subject, title, description, OLD]);
        await insertGoal('bad goal id', alex.subject, 'Malformed id secret', 'Never listed.');
        await insertGoal('tgoal_scriptonly', alex.subject, '<script>only</script>', 'Blank title after cleaning.');
        await t.db.exec("INSERT INTO creator_tip_profiles (creator_subject, handle, display_name, page_enabled, created_at, updated_at) VALUES ('not-a-subject', 'malformed-feed-profile', 'Malformed', true, $1, $1)", [OLD]);
        await insertGoal('tgoal_badsubject', 'not-a-subject', 'Malformed subject secret', 'Never listed.');

        // Distinct, deterministic times for the valid goals (oldest to newest).
        const seedTimes = [
            [closed.id, '2026-12-01T10:00:00.000Z'],
            [reached.id, '2026-12-02T10:00:00.000Z'],
            [hiddenAmounts.id, '2026-12-03T10:00:00.000Z'],
            [hostile.id, '2026-12-04T10:00:00.000Z'],
            [active.id, '2026-12-05T10:00:00.000Z'],
        ];
        for (const [id, at] of seedTimes) await t.db.exec('UPDATE tip_goals SET created_at = $2, updated_at = $2 WHERE id = $1', [id, at]);

        let feedIds = [];

        await check('newest public opt-in goals as feed.item@1, in canonical order, no private data or actor', async () => {
            const r = await t.call('GET', `${FEED_PATH}?limit=100`, { token: null });
            assert.strictEqual(r.status, 200, r.text);
            const body = r.json;
            assert.deepStrictEqual(Object.keys(body).sort(), ['generated_at', 'items', 'restored', 'site', 'site_name', 'withdrawn']);
            assert.strictEqual(body.site, 'tips');
            assert.strictEqual(body.site_name, 'Tips');
            assert.match(body.generated_at, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
            assert.deepStrictEqual(body.withdrawn, []);
            assert.deepStrictEqual(body.restored, []);
            assert.strictEqual(body.items.length, 5, 'only the five valid goals of switched-on pages');
            feedIds = body.items.map((i) => i.id);
            assert.deepStrictEqual(feedIds, [active.id, hostile.id, hiddenAmounts.id, reached.id, closed.id], 'deterministic newest-first order');
            for (const id of [disabledGoal.id, 'bad goal id', 'tgoal_scriptonly', 'tgoal_badsubject']) {
                assert.ok(!feedIds.includes(id), `${id} must not appear`);
            }
            for (const marker of [
                'Disabled page secret goal', 'Malformed id secret', 'Malformed subject secret', 'Blank title after cleaning',
                'Secret Supporter', 'Hidden Amount Supporter', 'private note never in feed', 'reached private note', 'hidden goal note',
                tipReached.id, tipActive.id, tipHidden.id, '@alex', '@dana', '"creator_subject"', '"supporter_name"', '"interaction_id"', '"payment"',
                '"contributions"', '"reached_at"', '"page_settings"', '"opening_amount"', '"currency"', '"creator"',
            ]) {
                assert.ok(!r.text.includes(marker), `${marker} must not leak into the public feed`);
            }

            for (const item of body.items) {
                assert.deepStrictEqual(Object.keys(item).sort(), ['at', 'id', 'kind', 'text', 'title', 'type', 'url']);
                assert.strictEqual(item.type, 'goal');
                assert.strictEqual(item.kind, 'update');
                assert.ok(item.title.length > 0 && item.title.length <= 300);
                assert.ok(item.text.length > 0 && item.text.length <= 500);
                assert.ok(Number.isFinite(Date.parse(item.at)));
                assert.strictEqual(item.at, new Date(item.at).toISOString());
                assert.ok(!('actor' in item) && !('picture' in item) && !('counts' in item) && !('visibility' in item));
                assert.match(item.url, new RegExp(`^${ORIGIN.replace(/\./g, '\\.')}/u/usr_[0-9A-HJKMNP-TV-Z]{26}/goals$`));
                assert.deepStrictEqual(normaliseItem(item, { origin: ORIGIN }), item, 'the item is what Network normaliseItem accepts');
            }

            const activeItem = body.items.find((i) => i.id === active.id);
            assert.strictEqual(activeItem.title, 'New microphone');
            assert.strictEqual(activeItem.text, '12.00 of 50.00 Vibes (24%) · A clear mic for late-night streams.');
            assert.strictEqual(activeItem.url, `${ORIGIN}/u/${alex.subject}/goals`);
            assert.strictEqual(activeItem.at, '2026-12-05T10:00:00.000Z');

            const hostileItem = body.items.find((i) => i.id === hostile.id);
            assert.strictEqual(hostileItem.title, 'Hostile goal', 'script content is stripped from the title');
            assert.strictEqual(hostileItem.text, '0.00 of 5.00 Vibes (0%) · Bright goal. Keep plain text.');
            assert.ok(!HTML.test(`${hostileItem.title} ${hostileItem.text}`), 'no raw HTML or script survives');
            assert.ok(!/[\u0000-\u001f\u007f]/.test(`${hostileItem.title} ${hostileItem.text}`), 'no control characters survive');

            const hiddenItem = body.items.find((i) => i.id === hiddenAmounts.id);
            assert.strictEqual(hiddenItem.text, '50% funded · Amounts hidden here.');
            assert.ok(!/vibes|12\.50|25\.00|2,500|5,000/i.test(hiddenItem.text), 'goal_amounts off hides every amount');

            const reachedItem = body.items.find((i) => i.id === reached.id);
            assert.strictEqual(reachedItem.text, '1.00 of 1.00 Vibes (100%) · reached · Two soft lights for the wall.');
            const closedItem = body.items.find((i) => i.id === closed.id);
            assert.strictEqual(closedItem.text, '0.00 of 20.00 Vibes (0%) · closed · Ergonomic chair for the desk.');

            const page = await t.call('GET', `/u/${alex.subject}/goals`, { token: null });
            assert.strictEqual(page.status, 200, 'the canonical public goals path exists');
            assert.ok(page.text.includes('New microphone') && page.text.includes('Studio chair'));
        });

        await check('turning a creator page off takes its goals out of the feed at once', async () => {
            const casey = await t.creator('casey');
            const g = await goal(casey, { title: 'Temporarily public goal', description: 'Visible only while the page is on.', target_amount: 1000 });
            await t.db.exec('UPDATE tip_goals SET created_at = $2, updated_at = $2 WHERE id = $1', [g.id, '2026-12-06T10:00:00.000Z']);
            const on = await t.call('GET', `${FEED_PATH}?limit=100`, { token: null });
            assert.strictEqual(on.status, 200, on.text);
            assert.ok(on.json.items.some((i) => i.id === g.id), 'a switched-on page lists its goal');
            await t.domain.profiles.update(casey.subject, { page_enabled: false });
            const off = await t.call('GET', `${FEED_PATH}?limit=100`, { token: null });
            assert.strictEqual(off.status, 200, off.text);
            assert.ok(!off.json.items.some((i) => i.id === g.id), 'switched off: gone');
            assert.ok(!off.text.includes('Temporarily public goal'));
            assert.deepStrictEqual(off.json.items.map((i) => i.id), feedIds, 'the other public goals stay');
        });

        await check('limit is respected and bad or oversized values clamp', async () => {
            const bodyOf = async (q) => {
                const r = await t.call('GET', `${FEED_PATH}${q}`, { token: null });
                assert.strictEqual(r.status, 200, r.text);
                return r.json;
            };
            const two = await bodyOf('?limit=2');
            assert.deepStrictEqual(Object.keys(two).sort(), ['generated_at', 'items', 'restored', 'site', 'site_name', 'withdrawn']);
            assert.deepStrictEqual(two.items.map((i) => i.id), feedIds.slice(0, 2));
            assert.deepStrictEqual((await bodyOf('?limit=0')).items.map((i) => i.id), feedIds.slice(0, 1));
            assert.deepStrictEqual((await bodyOf('?limit=-5')).items.map((i) => i.id), feedIds.slice(0, 1));
            assert.deepStrictEqual((await bodyOf('?limit=9999')).items.map((i) => i.id), feedIds);
            assert.deepStrictEqual((await bodyOf('?limit=nonsense')).items.map((i) => i.id), feedIds);
        });

        await check('CORS *, no-store feed policy, ETag and If-None-Match 304', async () => {
            const r = await t.call('GET', `${FEED_PATH}?limit=2`, { token: null });
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            assert.strictEqual(r.headers.get('cache-control'), 'no-store', 'feeds are never shared-cacheable');
            assert.match(r.headers.get('content-type'), /^application\/json; charset=utf-8$/i);
            assert.strictEqual(r.headers.get('x-content-type-options'), 'nosniff');
            const etag = r.headers.get('etag');
            assert.ok(etag && /^"[A-Za-z0-9_-]+"$/.test(etag), `unexpected etag ${etag}`);
            const again = await t.call('GET', `${FEED_PATH}?limit=2`, { token: null });
            assert.strictEqual(again.headers.get('etag'), etag, 'stable ETag between identical calls');
            assert.strictEqual(again.headers.get('cache-control'), 'no-store');
            const cached = await t.call('GET', `${FEED_PATH}?limit=2`, { token: null, headers: { 'if-none-match': etag } });
            assert.strictEqual(cached.status, 304);
            assert.strictEqual(cached.text, '');
            assert.strictEqual(cached.headers.get('cache-control'), 'no-store', '304 keeps the no-store policy');
            assert.strictEqual(cached.headers.get('etag'), etag);
            assert.strictEqual((await t.call('GET', `${FEED_PATH}?limit=2`, { token: null, headers: { 'if-none-match': `W/${etag}` } })).status, 304);
            assert.strictEqual((await t.call('GET', `${FEED_PATH}?limit=2`, { token: null, headers: { 'if-none-match': '"stale"' } })).status, 200);
        });

        await check('malformed rows, unsupported status, bad times and missing created_at fallback are handled', async () => {
            const { itemOf } = require('../server/feed-source');
            const base = {
                id: `tgoal_${'0'.repeat(25)}1`, creator_subject: alex.subject, title: 'Direct item', description: '',
                target_amount: 100, opening_amount: 0, contributed_amount: 0, currency: 'vibes-bits', status: 'active',
                reached_at: null, page_settings: { goal_amounts: false }, created_at: null, updated_at: '2026-12-07T01:02:03.000Z',
            };
            const fallback = itemOf({ ...base }, { formatAmount: (n) => String(n) });
            assert.ok(fallback);
            assert.strictEqual(fallback.at, '2026-12-07T01:02:03.000Z', 'missing created_at falls back to updated_at');
            assert.strictEqual(itemOf({ ...base, updated_at: 'not-a-date' }), null, 'no usable time is skipped');
            assert.strictEqual(itemOf({ ...base, id: 'bad id' }), null, 'bad id is skipped');
            assert.strictEqual(itemOf({ ...base, creator_subject: 'not-a-subject' }), null, 'bad subject is skipped');
            assert.strictEqual(itemOf({ ...base, status: 'draft' }), null, 'unsupported status is skipped');
            assert.strictEqual(itemOf({ ...base, title: '<script>only</script>' }), null, 'blank title after cleaning is skipped');
            const cleaned = itemOf({ ...base, created_at: '2026-12-07T01:02:03.000Z', title: '<script>alert(1)</script> Plain title', description: 'Line\u0000 one\u0007 <b>two</b>' });
            assert.strictEqual(cleaned.title, 'Plain title');
            assert.strictEqual(cleaned.text, '0% funded · Line one two');
            assert.ok(!/[\u0000-\u001f\u007f<>]/.test(`${cleaned.title} ${cleaned.text}`));
        });

        await check('a failing store answers 503 feed.unavailable instead of crashing', async () => {
            // Break the list read itself rather than renaming the table: hosted Postgres runs tests as a role that
            // does not own tip_goals, so DDL fails before the route is reached. The handler must turn a store
            // rejection into the shared feed-source 503.
            const many = t.db.many;
            t.db.many = async () => { throw new Error('feed store unavailable'); };
            try {
                const r = await t.call('GET', FEED_PATH, { token: null });
                assert.strictEqual(r.status, 503, r.text);
                assert.strictEqual(r.json.code, 'feed.unavailable');
                assert.strictEqual(r.headers.get('cache-control'), 'no-store');
                assert.strictEqual(r.headers.get('access-control-allow-origin'), '*');
            } finally {
                t.db.many = many;
            }
            const recovered = await t.call('GET', FEED_PATH, { token: null });
            assert.strictEqual(recovered.status, 200, recovered.text);
            assert.ok(Array.isArray(recovered.json.items), 'the feed recovers once the store answers again');
            assert.ok(recovered.json.items.length >= 5);
        });
    } finally { await t.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
