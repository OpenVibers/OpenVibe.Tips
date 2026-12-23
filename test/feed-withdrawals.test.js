'use strict';
/**
 * Explicit feed withdrawals, reconciliation/restoration and Network identity enforcement (Tips#484 FIX).
 *
 * Goals served by GET /api/v1/feed/public are tracked internally; disabled pages, deleted goals and
 * missing/deleted/banned/merged creators withdraw them at every position (oldest/newest/last/empty,
 * beyond the page limit and across 304 refreshes). Tracked public goals outside the current page slice
 * are reconciled in `restored` (amount settings/contributions/status) at their original timestamp, and
 * republished goals come back at their original position. Withdrawal wins over items/restored before
 * serialization and ETag; identity outages fail closed with 503 feed.unavailable.
 */
const assert = require('assert');
const { normaliseItem } = require('openvibe-shared/feed-source');
const { boot, check, done } = require('./helpers/app');
const feedSource = require('../server/feed-source');

const ORIGIN = 'https://openvibe.tips';
const FEED = '/api/v1/feed/public';
const HTML = /<script|<\/?[a-z][^>]*>/i;
const keysOf = (body) => Object.keys(body).sort();
const sortedWithdrawn = (list) => [...list].sort((a, b) => a.type.localeCompare(b.type) || a.id.localeCompare(b.id));

(async () => {
    const t = await boot();
    try {
        t.billing.state.vibesScale = 2;

        async function reset() {
            await t.db.exec('DELETE FROM tip_feed_publications');
            await t.db.exec('DELETE FROM tip_goal_contributions');
            await t.db.exec('DELETE FROM tip_goals');
            await t.db.exec('DELETE FROM creator_tip_profiles');
        }
        async function goal(user, body) {
            const r = await t.call('POST', '/api/v1/goals', { user, body });
            assert.strictEqual(r.status, 201, r.text);
            return r.json.goal;
        }
        async function setTime(id, at) {
            await t.db.exec('UPDATE tip_goals SET created_at = $2, updated_at = $2 WHERE id = $1', [id, at]);
        }
        async function feed(limit = 50, headers = {}) {
            return await t.call('GET', `${FEED}?limit=${limit}`, { token: null, headers });
        }
        async function flagOf(id) {
            const row = await t.db.maybe('SELECT withdrawn FROM tip_feed_publications WHERE goal_id = $1', [id]);
            return row ? row.withdrawn : null;
        }

        await check('disabled pages and deleted goals withdraw at oldest, newest, last and empty feed with ETag/304', async () => {
            await reset();
            const cOld = await t.creator('wold');
            const cPage = await t.creator('wpage');
            const cDel = await t.creator('wdel');
            const cNew = await t.creator('wnew');
            const gOld = await goal(cOld, { title: 'Oldest goal to withdraw', description: 'Oldest description.', target_amount: 1000 });
            const gPage = await goal(cPage, { title: 'Page disabled goal', description: 'Page off later.', target_amount: 1000 });
            const gDel = await goal(cDel, { title: 'Deleted goal', description: 'Deleted later.', target_amount: 1000 });
            const gNew = await goal(cNew, { title: 'Newest goal to withdraw', description: 'Newest description.', target_amount: 1000 });
            await setTime(gOld.id, '2026-12-01T10:00:00.000Z');
            await setTime(gPage.id, '2026-12-02T10:00:00.000Z');
            await setTime(gDel.id, '2026-12-03T10:00:00.000Z');
            await setTime(gNew.id, '2026-12-04T10:00:00.000Z');

            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(keysOf(r.json), ['generated_at', 'items', 'restored', 'site', 'site_name', 'withdrawn']);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gNew.id, gDel.id, gPage.id, gOld.id]);
            assert.deepStrictEqual(r.json.withdrawn, []);
            assert.deepStrictEqual(r.json.restored, []);
            const firstEtag = r.headers.get('etag');
            assert.strictEqual(await t.db.value('SELECT count(*) FROM tip_feed_publications'), 4, 'only served goals are tracked');
            for (const g of [gOld, gPage, gDel, gNew]) assert.strictEqual(await flagOf(g.id), false);

            // Disable the oldest goal's page: explicit withdrawal, old ETag invalidated, repeat is 304.
            await t.domain.profiles.update(cOld.subject, { page_enabled: false });
            r = await feed(50, { 'If-None-Match': firstEtag });
            assert.strictEqual(r.status, 200, 'withdrawal changes the ETag');
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gNew.id, gDel.id, gPage.id]);
            assert.deepStrictEqual(r.json.withdrawn, [{ id: gOld.id, type: 'goal' }]);
            assert.deepStrictEqual(r.json.restored, []);
            assert.ok(!r.text.includes('Oldest goal to withdraw') && !r.text.includes('Oldest description.'), 'withdrawn goal text does not leak');
            assert.strictEqual(await flagOf(gOld.id), true);
            const afterOld = r.headers.get('etag');
            assert.notStrictEqual(afterOld, firstEtag);
            assert.strictEqual((await feed(50, { 'If-None-Match': afterOld })).status, 304);

            // Delete the newest goal (missing row): still withdrawn explicitly.
            await t.db.exec('DELETE FROM tip_goals WHERE id = $1', [gNew.id]);
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gDel.id, gPage.id]);
            assert.deepStrictEqual(r.json.withdrawn, sortedWithdrawn([
                { id: gOld.id, type: 'goal' }, { id: gNew.id, type: 'goal' },
            ]));
            assert.ok(!r.text.includes('Newest goal to withdraw'));
            assert.strictEqual(await flagOf(gNew.id), true);

            // Disable the page of another survivor, then delete the last one: the empty feed still names every withdrawal.
            await t.domain.profiles.update(cPage.subject, { page_enabled: false });
            r = await feed(50);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gDel.id]);
            assert.deepStrictEqual(r.json.withdrawn, sortedWithdrawn([
                { id: gOld.id, type: 'goal' }, { id: gNew.id, type: 'goal' }, { id: gPage.id, type: 'goal' },
            ]));
            assert.strictEqual(await flagOf(gPage.id), true);
            await t.db.exec('DELETE FROM tip_goals WHERE id = $1', [gDel.id]);
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            const all = [gOld.id, gPage.id, gDel.id, gNew.id].sort().map((id) => ({ id, type: 'goal' }));
            assert.deepStrictEqual(r.json.items, []);
            assert.deepStrictEqual(r.json.withdrawn, sortedWithdrawn(all));
            assert.deepStrictEqual(r.json.restored, []);
            for (const title of ['Oldest goal to withdraw', 'Page disabled goal', 'Deleted goal', 'Newest goal to withdraw']) {
                assert.ok(!r.text.includes(title), `${title} must not leak from the empty feed`);
            }
            for (const g of [gOld, gPage, gDel, gNew]) assert.strictEqual(await flagOf(g.id), true);
            const emptyEtag = r.headers.get('etag');
            assert.strictEqual((await feed(50, { 'If-None-Match': emptyEtag })).status, 304);
        });

        await check('out-of-window tracked goal withdrawals and shrunk-page reconciliation in restored', async () => {
            await reset();
            const cOld = await t.creator('woutsideold');
            const cNew = await t.creator('woutsidenew');
            const gOld = await goal(cOld, { title: 'Tracked outside page goal', description: 'Outside page description.', target_amount: 500 });
            const gNew = await goal(cNew, { title: 'Top page goal', description: 'Top description.', target_amount: 1000 });
            await setTime(gOld.id, '2026-12-01T10:00:00.000Z');
            await setTime(gNew.id, '2026-12-10T10:00:00.000Z');

            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gNew.id, gOld.id]);
            assert.deepStrictEqual(r.json.restored, []);

            // Shrinking the page keeps the still-public tracked older goal with current full item in restored.
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gNew.id]);
            assert.deepStrictEqual(r.json.withdrawn, []);
            assert.deepStrictEqual(r.json.restored.map((i) => i.id), [gOld.id]);
            assert.strictEqual(r.json.restored[0].at, '2026-12-01T10:00:00.000Z');
            assert.strictEqual(r.json.restored[0].text, '0.00 of 5.00 Vibes (0%) · Outside page description.');
            assert.deepStrictEqual(normaliseItem(r.json.restored[0], { origin: ORIGIN }), r.json.restored[0]);
            const restoredEtag = r.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': restoredEtag })).status, 304, 'shrunk snapshot is stable');

            // Withdraw the out-of-window tracked goal: beyond-limit row is explicitly withdrawn, not restored.
            await t.domain.profiles.update(cOld.subject, { page_enabled: false });
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gNew.id]);
            assert.deepStrictEqual(r.json.withdrawn, [{ id: gOld.id, type: 'goal' }]);
            assert.deepStrictEqual(r.json.restored, []);
            assert.strictEqual(await flagOf(gOld.id), true);
            const withdrawnEtag = r.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': withdrawnEtag })).status, 304);
        });

        await check('stale amounts, amount-hidden settings and status for out-of-window goals reconcile via restored', async () => {
            await reset();
            const dana = await t.creator('wdana');
            const fan = t.network.newUser('wfan');
            t.billing.fund(fan.subject, 100_000);
            const oldGoal = await goal(dana, { title: 'Old amount goal', description: 'Old goal description.', target_amount: 5000 });
            const newGoal = await goal(dana, { title: 'New page goal', description: 'New goal description.', target_amount: 2000 });
            await setTime(oldGoal.id, '2026-12-01T10:00:00.000Z');
            await setTime(newGoal.id, '2026-12-10T10:00:00.000Z');

            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [newGoal.id, oldGoal.id]);
            assert.deepStrictEqual(r.json.restored, []);

            // Never-served older public history added later must not appear in restored.
            const neverId = 'tgoal_never_served_history';
            await t.db.exec(
                `INSERT INTO tip_goals (id, creator_subject, title, description, target_amount, status, created_at, updated_at)
                 VALUES ($1, $2, 'Never served history', 'Not tracked.', 100, 'active', $3, $3)`,
                [neverId, dana.subject, '2026-11-01T10:00:00.000Z'],
            );

            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [newGoal.id]);
            assert.deepStrictEqual(r.json.restored.map((i) => i.id), [oldGoal.id], 'never-served older history is not included');
            assert.ok(r.json.restored[0].text.startsWith('0.00 of 50.00 Vibes (0%) · Old goal description.'));
            const amountsShownEtag = r.headers.get('etag');

            // Hide amounts: the out-of-window goal's restored card drops all amount text while keeping progress.
            await t.domain.profiles.update(dana.subject, { page: { goal_amounts: false } });
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.restored.length, 1);
            assert.strictEqual(r.json.restored[0].id, oldGoal.id);
            assert.ok(r.json.restored[0].text.startsWith('0% funded · Old goal description.'), r.json.restored[0].text);
            assert.ok(!/Vibes|\b50\.00\b|12\.00/.test(r.json.restored[0].text), 'hidden amounts never persist in restored text');
            const hiddenEtag = r.headers.get('etag');
            assert.notStrictEqual(hiddenEtag, amountsShownEtag, 'amount toggle changes the ETag');
            assert.strictEqual((await feed(1, { 'If-None-Match': hiddenEtag })).status, 304);

            // Show amounts again and add a contribution: restored carries the fresh amount for the old goal.
            await t.domain.profiles.update(dana.subject, { page: { goal_amounts: true } });
            const tip = await t.call('POST', '/api/v1/checkout', {
                user: fan, body: { pay_with: 'credit', creator: dana.subject, amount: 1200, goal_id: oldGoal.id },
            });
            assert.strictEqual(tip.status, 201, tip.text);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.restored[0].id, oldGoal.id);
            assert.ok(r.json.restored[0].text.startsWith('12.00 of 50.00 Vibes (24%) · Old goal description.'), r.json.restored[0].text);
            const contributedEtag = r.headers.get('etag');
            assert.notStrictEqual(contributedEtag, amountsShownEtag, 'contribution changes the restored card/ETag');

            // Close the old goal outside the page: restored keeps the original `at` and carries closed status.
            const closed = await t.call('POST', `/api/v1/goals/${oldGoal.id}/close`, { user: dana });
            assert.strictEqual(closed.status, 200, closed.text);
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.json.restored[0].id, oldGoal.id);
            assert.strictEqual(r.json.restored[0].at, '2026-12-01T10:00:00.000Z', 'status change keeps original creation timestamp');
            assert.ok(r.json.restored[0].text.startsWith('12.00 of 50.00 Vibes (24%) · closed · Old goal description.'), r.json.restored[0].text);
            assert.strictEqual((await feed(1, { 'If-None-Match': r.headers.get('etag') })).status, 304);
        });

        await check('republished goal restores outside then inside the page at original timestamp/position and clears flag', async () => {
            await reset();
            const oldCreator = await t.creator('wrestoreold');
            const newCreator = await t.creator('wrestorenew');
            const gOld = await goal(oldCreator, { title: 'Republished old goal', description: 'Restores in place.', target_amount: 700 });
            const gNew = await goal(newCreator, { title: 'Newer survivor goal', description: 'Stays on top.', target_amount: 900 });
            await setTime(gOld.id, '2026-12-03T10:00:00.000Z');
            await setTime(gNew.id, '2026-12-08T10:00:00.000Z');

            let r = await feed(50);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gNew.id, gOld.id]);
            await t.domain.profiles.update(oldCreator.subject, { page_enabled: false });
            r = await feed(50);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gNew.id]);
            assert.deepStrictEqual(r.json.withdrawn, [{ id: gOld.id, type: 'goal' }]);
            assert.strictEqual(await flagOf(gOld.id), true);
            assert.strictEqual((await feed(50, { 'If-None-Match': r.headers.get('etag') })).status, 304);

            // Re-enable the page while limit=1 hides the old goal: restored full item keeps original `at` and ETag is stable.
            await t.domain.profiles.update(oldCreator.subject, { page_enabled: true });
            r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gNew.id]);
            assert.deepStrictEqual(r.json.withdrawn, []);
            assert.deepStrictEqual(r.json.restored.map((i) => i.id), [gOld.id]);
            assert.strictEqual(r.json.restored[0].at, '2026-12-03T10:00:00.000Z');
            assert.strictEqual(r.json.restored[0].title, 'Republished old goal');
            const outsideEtag = r.headers.get('etag');
            assert.strictEqual((await feed(1, { 'If-None-Match': outsideEtag })).status, 304);

            // Widen the page: it returns in items at its original older position/timestamp and clears the withdrawn flag.
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gNew.id, gOld.id]);
            assert.deepStrictEqual(r.json.items.map((i) => i.at), ['2026-12-08T10:00:00.000Z', '2026-12-03T10:00:00.000Z']);
            assert.deepStrictEqual(r.json.withdrawn, []);
            assert.deepStrictEqual(r.json.restored, []);
            assert.strictEqual(await flagOf(gOld.id), false, 'serving inside items clears the flag');

            // Narrowing again preserves the still-public history and keeps reconciling it in restored without withdrawing.
            r = await feed(1);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gNew.id]);
            assert.deepStrictEqual(r.json.withdrawn, []);
            assert.deepStrictEqual(r.json.restored.map((i) => i.id), [gOld.id]);
            assert.strictEqual(await flagOf(gOld.id), false);
        });

        await check('progress/status stay visible under long and markdown descriptions; descriptions are plain text', async () => {
            const base = {
                id: `tgoal_${'0'.repeat(25)}long`, creator_subject: 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W',
                title: 'Long description goal', target_amount: 500, opening_amount: 0, contributed_amount: 0,
                currency: 'vibes-bits', status: 'closed', reached_at: '2026-12-01T00:00:00.000Z',
                page_settings: { goal_amounts: true }, created_at: '2026-12-01T00:00:00.000Z',
                updated_at: '2026-12-01T00:00:00.000Z',
            };
            const fmt = (n) => (Number(n) / 100).toFixed(2);
            const description = '![chart](https://evil.example/goal-chart.png) [details](https://evil.example/details) '
                + '<img src="https://evil.example/raw.png"> <b>bold</b> ' + 'detail '.repeat(120);
            const long = feedSource.itemOf({ ...base, description }, { formatAmount: fmt });
            assert.ok(long, 'long description row still yields a feed item');
            assert.ok(long.text.startsWith('0.00 of 5.00 Vibes (0%) · reached · closed'), long.text);
            assert.ok(long.text.length <= 280, `text fits Network's 280-card bound (${long.text.length})`);
            assert.ok(long.text.length <= feedSource.TEXT_MAX);
            assert.ok(!HTML.test(long.text), 'no raw HTML survives');
            assert.ok(!/!\[|\]\(/.test(long.text), 'no markdown image or link syntax survives');
            assert.ok(!long.text.includes('evil.example'), 'markdown/HTML image and link URLs never survive');
            assert.ok(long.text.includes('chart details bold detail'), 'markdown image/link labels stay as plain words');
            assert.ok(!/[\u0000-\u001f\u007f<>]/.test(long.text));

            const hidden = feedSource.itemOf({
                ...base, description: 'Quiet goal description.', page_settings: { goal_amounts: false },
            }, { formatAmount: fmt });
            assert.ok(hidden.text.startsWith('0% funded · reached · closed · Quiet goal description.'), hidden.text);
            assert.ok(!/Vibes|\b5\.00\b/.test(hidden.text));

            // The same cleaning applies over HTTP: a stored hostile/long description cannot crowd out progress.
            await reset();
            const longCreator = await t.creator('wlong');
            const g = await goal(longCreator, { title: 'HTTP long goal', description: 'short', target_amount: 500 });
            await setTime(g.id, '2026-12-20T10:00:00.000Z');
            const hostileDescription = '![chart](https://evil.example/chart.png) [details](https://evil.example/details) '
                + '<img src="https://evil.example/raw.png"><p>Plain <b>words</b>.</p><script>window.__tipsPwned = true</script> '
                + 'detail '.repeat(120);
            await t.db.exec('UPDATE tip_goals SET description = $2 WHERE id = $1', [g.id, hostileDescription]);
            const r = await feed(1);
            assert.strictEqual(r.status, 200, r.text);
            const item = r.json.items.find((i) => i.id === g.id);
            assert.ok(item && item.text.startsWith('0.00 of 5.00 Vibes (0%) · chart details Plain words'), item && item.text);
            assert.ok(item.text.length <= 280);
            assert.ok(!HTML.test(item.text) && !/!\[|\]\(/.test(item.text) && !item.text.includes('evil.example'));
        });

        await check('publication ledger keeps only goal id/withdrawn and withdraws after the creator profile is erased', async () => {
            await reset();
            const c = await t.creator('wprivacy');
            const g = await goal(c, { title: 'Erased creator goal', description: 'Ledger privacy.', target_amount: 1000 });
            await setTime(g.id, '2026-12-15T10:00:00.000Z');
            let r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(r.json.items.some((i) => i.id === g.id));
            const cols = (await t.db.many(`SELECT column_name FROM information_schema.columns
                WHERE table_schema = current_schema() AND table_name = 'tip_feed_publications' ORDER BY ordinal_position`)).map((x) => x.column_name);
            assert.deepStrictEqual(cols, ['goal_id', 'withdrawn', 'created_at'], 'no creator subject column is retained in the ledger');
            const rows = await t.db.many('SELECT * FROM tip_feed_publications');
            assert.deepStrictEqual(rows.map((x) => Object.keys(x).sort()), [['created_at', 'goal_id', 'withdrawn']]);
            assert.ok(!JSON.stringify(rows).includes(c.subject), 'the ledger does not contain the creator subject');

            // Account erasure deletes the creator's profile; the goal id alone is enough to withdraw the card.
            await t.db.exec('DELETE FROM creator_tip_profiles WHERE creator_subject = $1', [c.subject]);
            r = await feed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(!r.json.items.some((i) => i.id === g.id));
            assert.deepStrictEqual(r.json.withdrawn, [{ id: g.id, type: 'goal' }]);
            assert.strictEqual(await flagOf(g.id), true);
            assert.ok(!JSON.stringify(await t.db.many('SELECT * FROM tip_feed_publications')).includes(c.subject));
        });

        await check('page and amount visibility are rechecked after identity lookup for new and restored goals', async () => {
            const subject = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
            const row = (id, title, at, settings = { goal_amounts: true }, status = 'active') => ({
                id, creator_subject: subject, title, description: `${title} description.`,
                target_amount: 1000, opening_amount: 0, contributed_amount: 0, currency: 'vibes-bits',
                status, reached_at: null, created_at: at, updated_at: at, page_settings: { ...settings },
            });
            function standin(initialRows, tracked = []) {
                let rows = initialRows;
                const flags = new Map(tracked);
                const events = [];
                const db = {
                    async many(text) {
                        if (text.includes('FROM tip_feed_publications')) {
                            events.push('tracked');
                            return [...flags.entries()].sort(([a], [b]) => (a < b ? -1 : 1)).map(([goalId, withdrawn]) => {
                                const g = rows.find((r) => r.id === goalId);
                                return { goal_id: goalId, withdrawn, creator_subject: g ? g.creator_subject : null };
                            });
                        }
                        events.push('rows');
                        return rows.map((r) => ({ ...r, page_settings: { ...r.page_settings } }));
                    },
                    async query(text, args) {
                        if (text.includes('SET withdrawn = true')) for (const id of args[0]) if (flags.has(id)) flags.set(id, true);
                        else if (text.includes('INSERT INTO tip_feed_publications')) for (const id of args[0]) if (!flags.has(id)) flags.set(id, false);
                        else if (text.includes('SET withdrawn = false')) for (const id of args[0]) if (flags.has(id)) flags.set(id, false);
                    },
                    async tx(fn) { return await fn(); },
                };
                const feed = feedSource.createTipsFeed({
                    db, log: { warn() {} },
                    accounts: {
                        async many(subjects) {
                            events.push('lookup');
                            if (standin.onLookup) await standin.onLookup((next) => { rows = next; });
                            return new Map(subjects.map((s) => [s, { creator_subject: s, handle: 'creator', display_name: 'Creator', identity_version: 1, is_test: false }]));
                        },
                    },
                });
                return { feed, flags, events };
            }

            const newId = `tgoal_${'0'.repeat(25)}racenew`;
            const oldId = `tgoal_${'0'.repeat(25)}raceold`;
            const statusId = `tgoal_${'0'.repeat(24)}racestatus`;
            const initial = [
                row(newId, 'Race new page secret', '2026-12-10T10:00:00.000Z'),
                row(statusId, 'Race deleted status secret', '2026-12-05T10:00:00.000Z'),
                row(oldId, 'Race restored page secret', '2026-12-01T10:00:00.000Z'),
            ];

            // Page switched off while Network is resolving identities: the fresh new goal is not served,
            // and the previously served out-of-window goal is explicitly withdrawn.
            {
                const h = standin(initial, [[oldId, false], [newId, false]]);
                standin.onLookup = async (setRows) => { await new Promise((resolve) => setImmediate(resolve)); setRows([]); };
                const out = await h.feed.serve({ limit: 1 });
                standin.onLookup = null;
                assert.deepStrictEqual(h.events, ['rows', 'tracked', 'lookup', 'rows', 'tracked'], 'public rows are read again after the identity lookup');
                assert.deepStrictEqual(out.items, []);
                assert.deepStrictEqual(out.restored, []);
                assert.deepStrictEqual(out.withdrawn, sortedWithdrawn([
                    { id: newId, type: 'goal' }, { id: oldId, type: 'goal' },
                ]));
                assert.strictEqual(h.flags.get(newId), true);
                assert.strictEqual(h.flags.get(oldId), true);
            }

            // Amounts hidden while Network answers: both the in-page item and the restored out-of-window
            // card use the fresh goal_amounts=false settings, never the stale amount text.
            {
                const h = standin(initial, [[oldId, false]]);
                standin.onLookup = async (setRows) => {
                    await new Promise((resolve) => setImmediate(resolve));
                    setRows(initial.map((r) => ({ ...r, page_settings: { goal_amounts: false } })));
                };
                const out = await h.feed.serve({ limit: 1 });
                assert.deepStrictEqual(h.events, ['rows', 'tracked', 'lookup', 'rows', 'tracked']);
                assert.deepStrictEqual(out.items.map((i) => i.id), [newId]);
                assert.deepStrictEqual(out.restored.map((i) => i.id), [oldId]);
                assert.ok(out.items[0].text.startsWith('0% funded · Race new page secret description.'), out.items[0].text);
                assert.ok(out.restored[0].text.startsWith('0% funded · Race restored page secret description.'), out.restored[0].text);
                for (const item of [out.items[0], out.restored[0]]) assert.ok(!/Vibes|\b10\.00\b/.test(item.text), 'stale amounts must not leak');
                assert.deepStrictEqual(out.withdrawn, []);
                assert.strictEqual(out.restored[0].at, '2026-12-01T10:00:00.000Z');
            }

            // Goal deleted or its status changed while Network answers: no stale row survives; tracked
            // goals withdraw explicitly.
            {
                const h = standin(initial, [[statusId, false], [oldId, false]]);
                standin.onLookup = async (setRows) => {
                    setRows([row(oldId, 'Race restored page secret', '2026-12-01T10:00:00.000Z', { goal_amounts: true }, 'draft')]);
                };
                const out = await h.feed.serve({ limit: 50 });
                assert.deepStrictEqual(h.events, ['rows', 'tracked', 'lookup', 'rows', 'tracked']);
                assert.deepStrictEqual(out.items, []);
                assert.deepStrictEqual(out.restored, []);
                assert.deepStrictEqual(out.withdrawn, sortedWithdrawn([
                    { id: statusId, type: 'goal' }, { id: oldId, type: 'goal' },
                ]));
            }

            // A goal of a creator the lookup did not cover (served by a concurrent poll meanwhile) is neither
            // served nor withdrawn on this poll: it is decided on the next one, with its creator looked up.
            {
                const otherSubject = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7X';
                const lateId = `tgoal_${'0'.repeat(24)}racelate1`;
                const h = standin([row(oldId, 'Race restored page secret', '2026-12-01T10:00:00.000Z')], [[oldId, false]]);
                standin.onLookup = async (setRows) => {
                    setRows([
                        { ...row(lateId, 'Late creator goal', '2026-12-11T10:00:00.000Z'), creator_subject: otherSubject },
                        row(oldId, 'Race restored page secret', '2026-12-01T10:00:00.000Z'),
                    ]);
                    h.flags.set(lateId, false);
                };
                const out = await h.feed.serve({ limit: 50 });
                standin.onLookup = null;
                assert.deepStrictEqual(out.items.map((i) => i.id), [oldId]);
                assert.deepStrictEqual(out.withdrawn, [], 'an unlooked creator is not withdrawn for want of an answer');
                assert.strictEqual(h.flags.get(lateId), false);
            }

            // list() also uses the fresh settings after the awaited lookup.
            {
                const h = standin(initial);
                standin.onLookup = async (setRows) => { setRows(initial.map((r) => ({ ...r, page_settings: { goal_amounts: false } }))); };
                const items = await h.feed.list({ limit: 10 });
                assert.strictEqual(items.length, 3);
                for (const item of items) assert.ok(item.text.startsWith('0% funded · '), item.text);
                assert.ok(items.every((item) => !/Vibes|\b10\.00\b/.test(item.text)));
            }
        });

        await check('withdrawal wins over items and restored before serialization and ETag (handler overlap)', async () => {
            const subject = 'usr_01JQ8Z6K6M0V8Y2Q3R4S5T6V7W';
            const raceId = `tgoal_${'0'.repeat(25)}race`;
            const cleanId = `tgoal_${'0'.repeat(24)}clean`;
            const restoredRaceId = `tgoal_${'0'.repeat(23)}restoredrace`;
            const restoredCleanId = `tgoal_${'0'.repeat(22)}restoredclean`;
            const item = (id, title, text) => ({
                id, type: 'goal', kind: 'update', title, text,
                url: `${ORIGIN}/u/${subject}/goals`, at: '2026-12-05T10:00:00.000Z',
            });
            const feed = feedSource.createTipsFeed({
                db: { many: async () => [] },
                log: { warn() {} },
                serve: async () => ({
                    items: [
                        item(raceId, 'Race secret title', 'Race secret text'),
                        item(cleanId, 'Clean public title', '0.00 of 5.00 Vibes (0%) · Clean public text'),
                    ],
                    withdrawn: [{ id: raceId, type: 'goal' }, { id: restoredRaceId, type: 'goal' }],
                    restored: [
                        item(restoredRaceId, 'Restored race secret', 'Restored secret text'),
                        item(restoredCleanId, 'Restored clean title', '0.00 of 5.00 Vibes (0%) · Restored clean text'),
                    ],
                }),
            });
            const res = {
                headers: {},
                set(obj) { Object.assign(this.headers, obj); return this; },
                status(code) { this.statusCode = code; return this; },
                send(body) { this.body = body; return this; },
                end() { this.ended = true; return this; },
            };
            await feed.handler({ query: { limit: '50' }, get: () => null }, res);
            assert.strictEqual(res.statusCode, 200);
            const body = JSON.parse(res.body);
            assert.deepStrictEqual(body.withdrawn, sortedWithdrawn([
                { id: restoredRaceId, type: 'goal' }, { id: raceId, type: 'goal' },
            ]));
            assert.deepStrictEqual(body.items.map((i) => i.id), [cleanId], 'withdrawn item is removed before serialization/limit');
            assert.deepStrictEqual(body.restored.map((i) => i.id), [restoredCleanId], 'withdrawn restored item is removed');
            assert.ok(!res.body.includes('Race secret') && !res.body.includes('Restored race secret'), 'withdrawn text never reaches the cached body');
            assert.deepStrictEqual(keysOf(body), ['generated_at', 'items', 'restored', 'site', 'site_name', 'withdrawn']);
            assert.ok(res.headers.ETag);
            assert.strictEqual(res.headers['Cache-Control'], 'no-store');
        });
    } finally { await t.close(); }

    // ── Network identity enabled (fail closed) ───────────────────────────────────────────────
    const states = new Map();
    const batchCalls = [];
    let batchFault = null;
    let batchDelay = 0;
    let onBatch = null;
    const fetchImpl = async (url, init = {}) => {
        const u = new URL(String(url));
        if (u.pathname === '/internal/identity/resolve-batch' && init.method === 'POST') {
            const body = JSON.parse(init.body || '{}');
            batchCalls.push(Array.isArray(body.subject_ids) ? [...body.subject_ids] : []);
            if (onBatch) onBatch();
            if (batchDelay) await new Promise((resolve) => setTimeout(resolve, batchDelay));
            if (batchFault === '503') return new Response('', { status: 503 });
            if (batchFault === 'offline') throw new TypeError('fetch failed');
            const res = await fetch(url, init);
            if (!res.ok) return res;
            const data = await res.json();
            const results = data && data.results && typeof data.results === 'object' ? data.results : {};
            for (const id of Object.keys(results)) {
                const state = states.get(id) || 'ok';
                if (state === 'missing') results[id] = null;
                else if (state === 'deleted' && results[id]) results[id] = { ...results[id], deleted: true };
                else if (state === 'banned' && results[id]) results[id] = { ...results[id], banned: true };
                else if (state === 'merged' && results[id]) results[id] = { ...results[id], merged: true };
                else if (state === 'test' && results[id]) results[id] = { ...results[id], is_test: true };
                else if (state === 'badtest' && results[id]) results[id] = { ...results[id], is_test: 'yes' };
                else if (state === 'missingtest' && results[id]) { const { is_test, ...rest } = results[id]; results[id] = rest; }
            }
            return Response.json({ ...data, results });
        }
        return await fetch(url, init);
    };

    const id = await boot({ env: { TIPS_NETWORK_USERNAMES: 'on' }, appOpts: { fetchImpl, liveNow: { list: async () => [] } } });
    try {
        id.billing.state.vibesScale = 2;
        async function idGoal(user, body) {
            const r = await id.call('POST', '/api/v1/goals', { user, body });
            assert.strictEqual(r.status, 201, r.text);
            return r.json.goal;
        }
        async function idFeed(limit = 50, headers = {}) {
            return await id.call('GET', `${FEED}?limit=${limit}`, { token: null, headers });
        }

        await check('Network identity mode rejects missing/deleted/banned/merged creators and disabled pages, fails closed on outage', async () => {
            const keep = await id.creator('ikeep');
            const missing = await id.creator('imissing');
            const deleted = await id.creator('ideleted');
            const banned = await id.creator('ibanned');
            const merged = await id.creator('imerged');
            const pageOff = await id.creator('ipageoff');
            const goals = {
                keep: await idGoal(keep, { title: 'Identity keep goal', description: 'Keep.', target_amount: 1000 }),
                missing: await idGoal(missing, { title: 'Identity missing secret', description: 'Missing.', target_amount: 1000 }),
                deleted: await idGoal(deleted, { title: 'Identity deleted secret', description: 'Deleted.', target_amount: 1000 }),
                banned: await idGoal(banned, { title: 'Identity banned secret', description: 'Banned.', target_amount: 1000 }),
                merged: await idGoal(merged, { title: 'Identity merged secret', description: 'Merged.', target_amount: 1000 }),
                pageOff: await idGoal(pageOff, { title: 'Identity page-off secret', description: 'Off.', target_amount: 1000 }),
            };
            const times = [
                [goals.pageOff.id, '2026-12-01T10:00:00.000Z'], [goals.merged.id, '2026-12-02T10:00:00.000Z'],
                [goals.banned.id, '2026-12-03T10:00:00.000Z'], [goals.deleted.id, '2026-12-04T10:00:00.000Z'],
                [goals.missing.id, '2026-12-05T10:00:00.000Z'], [goals.keep.id, '2026-12-06T10:00:00.000Z'],
            ];
            for (const [gid, at] of times) await id.db.exec('UPDATE tip_goals SET created_at = $2, updated_at = $2 WHERE id = $1', [gid, at]);
            // Malformed subject rows are never public even with identity enabled or disabled.
            await id.db.exec("INSERT INTO creator_tip_profiles (creator_subject, handle, display_name, page_enabled, created_at, updated_at) VALUES ('not-a-subject', 'imalformed', 'Malformed', true, $1, $1)", ['2026-12-01T00:00:00.000Z']);
            await id.db.exec("INSERT INTO tip_goals (id, creator_subject, title, description, target_amount, status, created_at, updated_at) VALUES ('tgoal_badidentity', 'not-a-subject', 'Malformed secret', 'Never.', 100, 'active', $1, $1)", ['2026-12-01T00:00:00.000Z']);

            batchCalls.length = 0;
            const first = await idFeed(50);
            assert.strictEqual(first.status, 200, first.text);
            assert.strictEqual(batchCalls.length, 1, 'one batched identity lookup for the feed request');
            assert.ok(batchCalls[0].includes(keep.subject) && batchCalls[0].includes(missing.subject) && batchCalls[0].includes(pageOff.subject), 'all involved subjects batched');
            assert.deepStrictEqual(first.json.items.map((i) => i.id), [
                goals.keep.id, goals.missing.id, goals.deleted.id, goals.banned.id, goals.merged.id, goals.pageOff.id,
            ]);
            assert.ok(!first.json.items.some((i) => i.id === 'tgoal_badidentity'));
            assert.deepStrictEqual(first.json.withdrawn, []);
            assert.deepStrictEqual(first.json.restored, []);
            const firstEtag = first.headers.get('etag');

            // Page off + missing/deleted/banned/merged accounts: all tracked goals withdraw explicitly; only keep stays.
            const off = await id.domain.profiles.update(pageOff.subject, { page_enabled: false });
            assert.strictEqual(off.page_enabled, false);
            states.set(missing.subject, 'missing');
            states.set(deleted.subject, 'deleted');
            states.set(banned.subject, 'banned');
            states.set(merged.subject, 'merged');
            const withdrawIds = [goals.missing.id, goals.deleted.id, goals.banned.id, goals.merged.id, goals.pageOff.id];
            const expectedWithdrawn = withdrawIds.map((gid) => ({ id: gid, type: 'goal' })).sort((a, b) => a.id.localeCompare(b.id));

            batchCalls.length = 0;
            const changed = await idFeed(50, { 'If-None-Match': firstEtag });
            assert.strictEqual(changed.status, 200, changed.text);
            assert.strictEqual(batchCalls.length, 1, 'batch includes tracked subjects even after page/account changes');
            assert.deepStrictEqual(changed.json.items.map((i) => i.id), [goals.keep.id]);
            assert.deepStrictEqual(changed.json.withdrawn, expectedWithdrawn);
            assert.deepStrictEqual(changed.json.restored, []);
            for (const title of ['Identity missing secret', 'Identity deleted secret', 'Identity banned secret', 'Identity merged secret', 'Identity page-off secret']) {
                assert.ok(!changed.text.includes(title), `${title} must not be served or leak`);
            }
            const changedEtag = changed.headers.get('etag');
            assert.notStrictEqual(changedEtag, firstEtag);
            const tracked = await id.db.many('SELECT goal_id, withdrawn FROM tip_feed_publications ORDER BY goal_id');
            for (const row of tracked) {
                if (row.goal_id === goals.keep.id) assert.strictEqual(row.withdrawn, false);
                else assert.ok(withdrawIds.includes(row.goal_id) && row.withdrawn === true, `${row.goal_id} marked withdrawn`);
            }
            assert.strictEqual((await idFeed(50, { 'If-None-Match': changedEtag })).status, 304);

            // Identity unavailable (HTTP 503 or transport failure): fail closed with 503 feed.unavailable/no-store,
            // no partial items/withdrawals, and the old ETag/response survives untouched.
            for (const fault of ['503', 'offline']) {
                batchFault = fault;
                try {
                    const failed = await idFeed(50, { 'If-None-Match': changedEtag });
                    assert.strictEqual(failed.status, 503, `${fault}: ${failed.text}`);
                    assert.deepStrictEqual(keysOf(failed.json), ['code', 'error']);
                    assert.strictEqual(failed.json.code, 'feed.unavailable');
                    assert.strictEqual(failed.headers.get('cache-control'), 'no-store');
                    assert.strictEqual(failed.headers.get('access-control-allow-origin'), '*');
                    assert.ok(!failed.text.includes('Identity keep goal'), 'no rows served during identity outage');
                    assert.ok(!failed.text.includes(goals.missing.id), 'no partial withdrawals during identity outage');
                } finally { batchFault = null; }
                assert.strictEqual((await idFeed(50, { 'If-None-Match': changedEtag })).status, 304, 'response/ETag unchanged after outage');
            }
            const recovered = await idFeed(50);
            assert.strictEqual(recovered.status, 200, recovered.text);
            assert.strictEqual(recovered.headers.get('etag'), changedEtag);
            assert.deepStrictEqual(recovered.json.withdrawn, expectedWithdrawn);

            // A restored account comes back outside the page in restored at its original timestamp, then in items.
            states.delete(banned.subject);
            const one = await idFeed(1);
            assert.strictEqual(one.status, 200, one.text);
            assert.deepStrictEqual(one.json.items.map((i) => i.id), [goals.keep.id]);
            assert.deepStrictEqual(one.json.withdrawn, expectedWithdrawn.filter((w) => w.id !== goals.banned.id));
            assert.deepStrictEqual(one.json.restored.map((i) => i.id), [goals.banned.id]);
            assert.strictEqual(one.json.restored[0].at, '2026-12-03T10:00:00.000Z');
            assert.strictEqual(await id.db.value('SELECT withdrawn FROM tip_feed_publications WHERE goal_id = $1', [goals.banned.id]), true);
            const wide = await idFeed(50);
            assert.deepStrictEqual(wide.json.items.map((i) => i.id), [goals.keep.id, goals.banned.id]);
            assert.deepStrictEqual(wide.json.withdrawn, expectedWithdrawn.filter((w) => w.id !== goals.banned.id));
            assert.deepStrictEqual(wide.json.restored, []);
            assert.strictEqual(await id.db.value('SELECT withdrawn FROM tip_feed_publications WHERE goal_id = $1', [goals.banned.id]), false);
        });

        await check('test creators (is_test) are excluded from publication, tracked test cards withdraw, malformed is_test fails closed', async () => {
            await id.db.exec('DELETE FROM tip_feed_publications');
            await id.db.exec('DELETE FROM tip_goals');
            await id.db.exec('DELETE FROM creator_tip_profiles');
            states.clear();
            const ordinary = await id.creator('ordinaryfeed');
            const tester = await id.creator('testfeed');
            states.set(tester.subject, 'test');
            const gOrd = await idGoal(ordinary, { title: 'Ordinary public goal', description: 'Ordinary.', target_amount: 1000 });
            const gTest = await idGoal(tester, { title: 'Test creator secret goal', description: 'Test secret.', target_amount: 1000 });
            await id.db.exec('UPDATE tip_goals SET created_at = $2, updated_at = $2 WHERE id = $1', [gOrd.id, '2026-12-18T10:00:00.000Z']);
            await id.db.exec('UPDATE tip_goals SET created_at = $2, updated_at = $2 WHERE id = $1', [gTest.id, '2026-12-19T10:00:00.000Z']);

            let r = await idFeed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.strictEqual(r.headers.get('cache-control'), 'no-store');
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gOrd.id]);
            assert.deepStrictEqual(r.json.withdrawn, []);
            assert.deepStrictEqual(r.json.restored, []);
            assert.ok(!r.text.includes('Test creator secret goal') && !r.text.includes('Test secret.'));
            assert.deepStrictEqual((await id.db.many('SELECT goal_id FROM tip_feed_publications')).map((x) => x.goal_id), [gOrd.id],
                'a test creator goal is never tracked as published');

            // A previously tracked test-creator card (as if served before this check existed) is withdrawn.
            await id.db.exec('INSERT INTO tip_feed_publications (goal_id, withdrawn) VALUES ($1, false)', [gTest.id]);
            r = await idFeed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gOrd.id]);
            assert.deepStrictEqual(r.json.withdrawn, [{ id: gTest.id, type: 'goal' }]);
            assert.deepStrictEqual(r.json.restored, []);
            assert.ok(!r.text.includes('Test creator secret goal') && !r.text.includes('Test secret.'));
            assert.strictEqual(await id.db.value('SELECT withdrawn FROM tip_feed_publications WHERE goal_id = $1', [gTest.id]), true);
            const etag = r.headers.get('etag');
            assert.strictEqual((await idFeed(50, { 'If-None-Match': etag })).status, 304);

            // The default username-rollout-off instance still verifies is_test: ordinary goals serve, tracked
            // test goals withdraw, and missing/non-boolean is_test fails closed.
            const off = await boot({ db: id.db, share: id, env: { TIPS_NETWORK_USERNAMES: 'off' }, appOpts: { fetchImpl, liveNow: { list: async () => [] } } });
            try {
                assert.strictEqual(off.config.networkUsernames, false, 'username rollout flag is off');
                assert.strictEqual(off.domain.accounts, null, 'profile username mode stays off');
                assert.ok(off.domain.feedAccounts, 'feed still has the identity authority');
                const offFeed = async () => await off.call('GET', `${FEED}?limit=50`, { token: null });
                r = await offFeed();
                assert.strictEqual(r.status, 200, r.text);
                assert.deepStrictEqual(r.json.items.map((i) => i.id), [gOrd.id]);
                assert.deepStrictEqual(r.json.withdrawn, [{ id: gTest.id, type: 'goal' }], 'tracked test goal withdraws with the flag off');
                assert.ok(!r.text.includes('Test creator secret goal') && !r.text.includes('Test secret.'));
                states.set(tester.subject, 'missingtest');
                r = await offFeed();
                assert.strictEqual(r.status, 503, 'a missing is_test Boolean fails closed');
                assert.strictEqual(r.json.code, 'feed.unavailable');
                assert.strictEqual(r.headers.get('cache-control'), 'no-store');
                assert.ok(!r.text.includes('Ordinary public goal'));
                states.set(tester.subject, 'badtest');
                r = await offFeed();
                assert.strictEqual(r.status, 503, 'a non-boolean is_test fails closed');
                states.set(tester.subject, 'test');
                r = await offFeed();
                assert.strictEqual(r.status, 200, r.text);
                assert.deepStrictEqual(r.json.items.map((i) => i.id), [gOrd.id], 'verified ordinary goals still serve');
            } finally {
                await off.close();
            }

            // A malformed is_test answer from the authority fails closed as 503 feed.unavailable/no-store.
            states.set(tester.subject, 'missingtest');
            r = await idFeed(50);
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.json.code, 'feed.unavailable');
            assert.strictEqual(r.headers.get('cache-control'), 'no-store');
            assert.ok(!r.text.includes('Ordinary public goal'));
            states.set(tester.subject, 'badtest');
            r = await idFeed(50);
            assert.strictEqual(r.status, 503, r.text);
            assert.strictEqual(r.json.code, 'feed.unavailable');
            assert.strictEqual(r.headers.get('cache-control'), 'no-store');
            assert.ok(!r.text.includes('Ordinary public goal'));
            states.set(tester.subject, 'test');
            r = await idFeed(50);
            assert.strictEqual(r.status, 200, r.text);
            assert.deepStrictEqual(r.json.items.map((i) => i.id), [gOrd.id]);
            assert.deepStrictEqual(r.json.withdrawn, [{ id: gTest.id, type: 'goal' }]);
        });

        await check('a slow Network answer never holds a database transaction open (other queries keep running)', async () => {
            states.clear();
            const slow = await id.creator('islow');
            await idGoal(slow, { title: 'Slow identity goal', description: 'Slow.', target_amount: 1000 });
            const realTx = id.db.tx;
            let open = 0;
            const openDuringLookup = [];
            id.db.tx = async (...args) => {
                open += 1;
                try { return await realTx.apply(id.db, args); } finally { open -= 1; }
            };
            onBatch = () => openDuringLookup.push(open);
            batchDelay = 1500;
            try {
                const polling = idFeed(50);
                await new Promise((resolve) => setTimeout(resolve, 200));
                const started = Date.now();
                assert.strictEqual(await id.db.value('SELECT 1'), 1);
                const waited = Date.now() - started;
                const r = await polling;
                assert.strictEqual(r.status, 200, r.text);
                assert.ok(r.json.items.some((i) => i.title === 'Slow identity goal'));
                assert.ok(openDuringLookup.length >= 1);
                assert.deepStrictEqual(openDuringLookup, openDuringLookup.map(() => 0), 'Network is asked with no transaction open');
                assert.ok(waited < 700, `an unrelated query waited ${waited} ms for the feed's Network lookup`);
            } finally {
                id.db.tx = realTx;
                onBatch = null;
                batchDelay = 0;
            }
        });
    } finally { await id.close(); }
    done();
})().catch((err) => { console.error(err); process.exit(1); });
