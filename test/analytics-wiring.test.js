'use strict';
/**
 * Request analytics wiring (openvibe-sdk analytics.forService, whose own tests cover the collector): with
 * ANALYTICS_INGEST_URL set, an API request reaches the ingest labelled with its mounted template and this site, on a
 * network.analytics.ingest service token; without the visitor key or in a drill (TIPS_DRILL) nothing is mounted; the
 * process stop flushes it last, after the database closes.
 */
const assert = require('assert');
const http = require('http');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const batches = [];
    const ingest = http.createServer(async (req, res) => {
        let raw = '';
        for await (const c of req) raw += c;
        batches.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
        res.writeHead(202).end();
    });
    await new Promise((r) => ingest.listen(0, '127.0.0.1', r));
    const env = {
        ANALYTICS_INGEST_URL: `http://127.0.0.1:${ingest.address().port}/api/v1/analytics/ingest`,
        ANALYTICS_VISITOR_KEY: Buffer.alloc(32, 7).toString('base64url'),
    };

    await check('an API request reaches the ingest as /api/v1/profiles/:creator on this site, then the stop flushes it last', async () => {
        const t = await boot({ env });
        try {
            const traffic = t.app.locals.traffic;
            assert.ok(traffic, 'the collector is mounted');
            await t.call('GET', '/api/v1/profiles/nobody-here');
            const steps = [];
            const spy = (obj, method, label) => { const orig = obj[method].bind(obj); obj[method] = (...a) => { steps.push(label); return orig(...a); }; };
            spy(t.app.locals.db, 'close', 'db.close');
            spy(traffic, 'stop', 'traffic.stop');
            const server = http.createServer(t.app);
            await new Promise((r) => server.listen(0, '127.0.0.1', r));
            const { createLifecycle } = require('../server/index');
            await createLifecycle({ server, app: t.app, exit() {}, signals: false }).stop('SIGTERM');
            assert.strictEqual(steps.at(-1), 'traffic.stop', steps.join(', '));
            assert.ok(steps.indexOf('db.close') < steps.indexOf('traffic.stop'));
            const events = batches.flatMap((b) => b.body.events);
            const hit = events.find((e) => e.route === '/api/v1/profiles/:creator');
            assert.ok(hit, JSON.stringify(events.map((e) => e.route)));
            assert.strictEqual(hit.site, 'tips.test');
            assert.match(batches[0].auth, /^Bearer \S+$/);
            assert.ok(t.network.grants.some((g) => g.scope === 'network.analytics.ingest'), 'a token for the ingest grant');
        } finally {
            try { await t.close(); } catch { /* the lifecycle above already closed the database */ }
        }
    });

    await check('without the visitor key, or in a drill, nothing is mounted and nothing is sent', async () => {
        batches.length = 0;
        for (const extra of [{ ANALYTICS_VISITOR_KEY: '' }, { TIPS_DRILL: '1' }]) {
            const t = await boot({ env: { ...env, ...extra } });
            try {
                assert.strictEqual(t.app.locals.traffic, null, JSON.stringify(extra));
                await t.call('GET', '/api/v1/profiles/nobody-here');
            } finally { await t.close(); }
        }
        assert.strictEqual(batches.length, 0);
    });

    await new Promise((r) => ingest.close(r));
    done();
})().catch((err) => { console.error(err); process.exit(1); });
