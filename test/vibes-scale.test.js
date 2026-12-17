'use strict';
// One currency (D13, the owner 12-04: "$1 equals 1.00 in vibes"): Billing says scale 2 at par (from 2026-12-11) and
// Tips reads every Vibes amount at it: 500 units are 5.00 Vibes on the pages, in stream alerts and in errors, and a
// person types 5.00 in a form for 500 units. Amounts stay units in the API, the database and Billing.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { createVibesScale } = require('../server/vibes-scale');

(async () => {
    await check('the scale: whole units until Billing answers, 5.00 at par, asked once in five minutes, kept when Billing is away', async () => {
        let t = 0; let asked = 0; let answer = { vibes_scale: 2 };
        const v = createVibesScale({ billing: { rates: async () => { asked++; if (answer instanceof Error) throw answer; return answer; } }, now: () => t, log: { warn() {} } });
        assert.deepStrictEqual([v.scale, v.text(500), v.input(1250), v.units('500'), v.step], [0, '500', '1250', 500, '1']);
        assert.strictEqual(await v.fresh(), 2);
        assert.deepStrictEqual([v.text(500), v.text(123456), v.text(5), v.input(1250), v.step], ['5.00', '1,234.56', '0.05', '12.50', '0.01']);
        assert.deepStrictEqual([v.units('5.00'), v.units('2.5'), v.units('1,000.10'), v.units('-1'), v.units('abc')], [500, 250, 100010, null, null]);
        const body = { amount: '0.25', target_amount: '50', message: '12.5', min_amount: 'x' };
        v.fromForm(body);
        assert.deepStrictEqual(body, { amount: '25', target_amount: '5000', message: '12.5', min_amount: 'x' }, 'only the Vibes fields, only amounts');
        await v.fresh(); t += 299_000; await v.fresh();
        assert.strictEqual(asked, 1, 'cached five minutes');
        answer = new Error('down'); t += 2000;
        assert.strictEqual(await v.fresh(), 2, 'Billing away: the last answer stands');
        assert.strictEqual(asked, 2);
    });

    const t = await boot();
    const { billing, domain } = t;
    billing.state.vibesScale = 2;
    const alex = await t.creator('alex', { settings: { headline: 'Synth nights' } });
    const viewer = t.network.newUser('viewer');
    billing.fund(viewer.subject, 1000);
    const cookie = (u) => `ov_token=${t.network.signUser(u)}`;
    const get = async (p, u) => { const r = await fetch(t.base + p, { headers: u ? { Cookie: cookie(u) } : {}, redirect: 'manual' }); return { status: r.status, headers: r.headers, text: await r.text() }; };
    const post = async (p, u, form) => {
        const r = await fetch(t.base + p, { method: 'POST', redirect: 'manual', headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...(u ? { Cookie: cookie(u) } : {}) }, body: new URLSearchParams(form).toString() });
        return { status: r.status, headers: r.headers, text: await r.text() };
    };
    const field = (html, name) => { const m = html.match(new RegExp(`name="${name}" value="([^"]*)"`)); return m ? m[1] : null; };

    await check('at par the creator page reads 1.00 Vibes and the tip form takes cents', async () => {
        const page = await get(`/u/${alex.subject}`, viewer);
        assert.strictEqual(page.status, 200);
        assert.match(page.text, /<small>from \d+\.\d\d Vibes<\/small>/, 'the minimums at the scale');
        assert.match(page.text, /name="amount" min="0\.01" max="10000000" step="0\.01"/);
        const form = { creator_subject: field(page.text, 'creator_subject'), csrf: field(page.text, 'csrf'), idem: field(page.text, 'idem'), kind: 'tip', amount: '2.50', message: 'at par', pay_with: 'credit', supporter_name: 'Viewer' };
        const r = await post(`/u/${alex.subject}/tip`, viewer, form);
        assert.strictEqual(r.status, 303, r.text.slice(0, 300));
        const id = r.headers.get('location').split('/').pop();
        assert.strictEqual((await domain.interactions.get(t.db, id)).amount, 250, '2.50 typed is 250 units');
        assert.strictEqual(billing.transfers().pop().body.amount, 250, 'and Billing moves 250');
        const receipt = await get(`/receipts/${id}`, viewer);
        assert.match(receipt.text, /<dd>2\.50 Vibes<\/dd>/);
        const home = (await get('/')).text;
        assert.match(home, /maru tipped 5\.00 Vibes/, 'the home\'s example too');
        // What it costs to send (12-11: the minimums read "100 Vibes" for a paid message worth 1.00 Vibes).
        assert.match(home, /Paid message.{0,400}?1\.00 Vibes/s, 'a paid message from 1.00 Vibes');
        assert.ok(!/[^0-9.,]100 Vibes/.test(home), 'no minimum in whole units');
        void alex;
    });

    await check('the checkout price before Send, as Billing charges it (12-08 walk: no dollar price was shown)', async () => {
        const v = createVibesScale({ billing: { rates: async () => ({ vibes_scale: 0, min_purchase_bits: 100,
            price_tiers: [{ min: 0, usd_per_bit: 0.015 }, { min: 500, usd_per_bit: 0.014 }], processing_fee: { pct: 2.9, cents: 30 } }) }, log: { warn() {} } });
        await v.fresh();
        assert.deepStrictEqual(v.quote(100), { cents: 150, fee_cents: 34, total_cents: 184 }, '100 at 1.5¢ + 2.9 % + 30¢');
        assert.deepStrictEqual(v.quote(500), { cents: 700, fee_cents: 50, total_cents: 750 }, 'the 500 tier');
        assert.deepStrictEqual(v.quote(50), { below_min: true, min_bits: 100 }, 'below the checkout minimum');
        assert.strictEqual(v.quote(0), null);
        assert.strictEqual(v.prices.tiers.length, 2, 'the list goes to the page for the live price');
        const js = require('fs').readFileSync(require('path').join(__dirname, '..', 'public', 'js', 'tips.js'), 'utf8');
        assert.ok(js.includes("form.querySelector('[data-pay-quote]')") && js.includes("quote.textContent = 'Checkout: '"), 'the page updates it as the amount changes, as text');
    });

    await check('the API stays in units', async () => {
        const g = await t.call('POST', '/api/v1/goals', { user: alex, body: { title: 'New synth', target_amount: 5000 } });
        assert.ok(g.status === 201 || g.status === 200, JSON.stringify(g.body || g.json || g.text).slice(0, 200));
        const page = await get(`/u/${alex.subject}`);
        assert.match(page.text, /0\.00 of 50\.00 Vibes|of 50\.00 Vibes/, '5000 units read 50.00');
    });

    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
