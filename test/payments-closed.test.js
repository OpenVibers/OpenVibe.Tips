'use strict';
// Payments closed (the owner, 12-23): Billing says `payments.open: false` in GET /api/v1/rates with its own two
// sentences. While closed, no page asks for money (the owner, 12-26): the creator page shows the plain status and those
// words instead of the tip form, and a pending checkout's receipt shows them where its link was, never an error or a dead
// button. A balance tip sent from a form opened before the close still pays, once. Open again, the form and the checkout
// come back by itself. Billing not answering (or an older Billing without the field) counts as closed, in plain words.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { createVibesScale, readPayments } = require('../server/vibes-scale');

// Not Billing's real sentences: the page must show whatever Billing says, not a copy kept here.
const WORDS = { title: 'Test title from Billing', message: 'Test message from Billing, two sentences. The second one.' };

(async () => {
    await check('Billing\'s answer: open only on open: true; an error, a missing field or no words are closed', async () => {
        assert.deepStrictEqual(readPayments({ open: true }), { open: true });
        assert.deepStrictEqual(readPayments({ open: false, ...WORDS }), { open: false, ...WORDS });
        for (const odd of [undefined, null, {}, { open: 'true' }, { open: 1 }, { open: false }, { open: false, title: 'only a title' }]) {
            assert.deepStrictEqual(readPayments(odd), { open: false, title: null, message: null }, JSON.stringify(odd));
        }
        let t = 0; let asked = 0; let answer = { vibes_scale: 2, payments: { open: true } };
        const v = createVibesScale({ billing: { rates: async () => { asked++; if (answer instanceof Error) throw answer; return answer; } }, now: () => t, log: { warn() {} } });
        assert.strictEqual(v.payments.open, false, 'closed until Billing first answers');
        await v.fresh();
        assert.strictEqual(v.payments.open, true);
        answer = new Error('down'); t += 300_000;
        await v.fresh();
        assert.deepStrictEqual([v.payments.open, v.scale], [false, 2], 'Billing away: no checkout, the scale stands');
        answer = { vibes_scale: 2, payments: { open: true } }; t += 30_000;
        await v.fresh();
        assert.deepStrictEqual([asked, v.payments.open], [3, true], 'asked again 30 s after a failure, not five minutes');

        // Two at once: a stale() while an ask is out must not be undone by that older answer.
        let release; answer = new Promise((r) => { release = r; });
        const slow = createVibesScale({ billing: { rates: async () => { asked++; return await answer; } }, now: () => t, log: { warn() {} } });
        const first = slow.fresh();
        slow.stale();
        release({ vibes_scale: 2, payments: { open: true } });
        await first;
        answer = Promise.resolve({ vibes_scale: 2, payments: { open: false, ...WORDS } });
        const before = asked;
        await slow.fresh();
        assert.deepStrictEqual([asked - before, slow.payments.open, slow.payments.title], [1, false, WORDS.title], 'asked again after a stale() that raced an ask');
    });

    await check('a refusal while an older ask is out: the form waits for a new answer, and the older one lands without effect', async () => {
        // A page started the five-minute ask (Billing still said open); a checkout is refused as closed meanwhile, and
        // the form asks again (stale(), then fresh()) before it shows the notice.
        const replies = [];
        const v = createVibesScale({ billing: { rates: () => new Promise((r) => replies.push(r)) }, now: () => 0, log: { warn() {} } });
        const older = v.fresh();
        v.stale();
        const newer = v.fresh();
        assert.strictEqual(replies.length, 2, 'a new ask, not the older one joined');
        replies[1]({ vibes_scale: 2, payments: { open: false, ...WORDS } });
        await newer;
        assert.deepStrictEqual([v.payments.open, v.payments.title], [false, WORDS.title], 'the form reads the newer answer');
        replies[0]({ vibes_scale: 2, payments: { open: true } });
        await older;
        assert.deepStrictEqual([v.payments.open, v.payments.title], [false, WORDS.title], 'the older "open" arriving late does not reopen the checkout');
        await v.fresh();
        assert.strictEqual(replies.length, 2, 'the newer answer stands for five minutes: no extra ask');

        // The other order: the older answer first, then the newer one.
        const r2 = [];
        const w = createVibesScale({ billing: { rates: () => new Promise((r) => r2.push(r)) }, now: () => 0, log: { warn() {} } });
        const o2 = w.fresh();
        w.stale();
        const n2 = w.fresh();
        r2[0]({ vibes_scale: 2, payments: { open: true } });
        await o2;
        assert.strictEqual(w.payments.open, false, 'an answer older than the refusal opens nothing');
        r2[1]({ vibes_scale: 2, payments: { open: false, ...WORDS } });
        await n2;
        assert.deepStrictEqual([r2.length, w.payments.title], [2, WORDS.title]);
    });

    await check('a refusal closes the checkout at once: a page between the refusal and the fresh answer sees no checkout', async () => {
        const replies = [];
        const v = createVibesScale({ billing: { rates: () => new Promise((r) => replies.push(r)) }, now: () => 0, log: { warn() {} } });
        const first = v.fresh();
        replies[0]({ vibes_scale: 2, payments: { open: true } });
        await first;
        assert.strictEqual(v.payments.open, true, 'open, as Billing last said');
        v.stale({ open: true, ...WORDS });   // a refusal's words: closed whatever they say about open
        assert.deepStrictEqual(v.payments, { open: false, ...WORDS }, 'closed with Billing\'s words before any new answer');
        const asking = v.fresh();
        assert.strictEqual(v.payments.open, false, 'still closed while the new ask is out');
        replies[1]({ vibes_scale: 2, payments: { open: true } });
        await asking;
        assert.strictEqual(v.payments.open, true, 'the new answer decides');
        v.stale();
        assert.deepStrictEqual(v.payments, { open: false, title: null, message: null }, 'no words: closed, in plain words');
    });

    const t = await boot();
    const { billing, domain } = t;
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
    const count = async () => Number(await t.db.value('SELECT count(*) FROM tip_interactions'));
    const intentCalls = () => billing.calls.filter((c) => c.url === '/api/v1/intents').length;
    const fiveMinutes = () => { t.clock.offset += 301_000; };
    // Closed: the plain status, and no form, no checkout, no price line, no Send.
    const closedPage = (html) => html.includes('Payments are off. Tips and paid messages are unavailable here.') && !/tip-form|name="pay_with"|data-pay-quote|>Send<\/button>/.test(html);
    const billingWords = (html) => /class="pay-closed"/.test(html) && html.includes(WORDS.title) && html.includes(WORDS.message);
    const send = (page, over) => post(`/u/${alex.subject}/tip`, viewer, { creator_subject: alex.subject, csrf: field(page.text, 'csrf'), idem: field(page.text, 'idem'), kind: 'tip', amount: '200', ...over });

    let pending = null;
    let sentForm = null;   // the form the open checkout was sent from, to send again once closed
    await check('open: the checkout is offered and a pending checkout\'s receipt links to it', async () => {
        const page = await get(`/u/${alex.subject}`, viewer);
        sentForm = page;
        assert.ok(/name="pay_with" value="checkout"/.test(page.text) && !/pay-closed/.test(page.text), 'the checkout, no notice');
        const co = await send(page, { pay_with: 'checkout', provider: 'stripe' });
        assert.strictEqual(co.status, 303, co.text.slice(0, 300));
        pending = (await t.db.value('SELECT id FROM tip_interactions ORDER BY created_at DESC LIMIT 1'));
        assert.match((await get(`/receipts/${pending}`, viewer)).text, /Continue to checkout/);
    });

    await check('closed: the plain status and Billing\'s words, no form; a balance form opened before still pays once; a checkout form makes nothing', async () => {
        const opened = await get(`/u/${alex.subject}`, viewer);   // opened while open
        billing.state.payments = { open: false, ...WORDS };
        fiveMinutes();
        const page = await get(`/u/${alex.subject}`, viewer);
        assert.ok(closedPage(page.text), 'no form, no checkout to pick, no price line, no Send');
        assert.ok(billingWords(page.text), 'Billing\'s own words');
        assert.ok(!/class="notice error"/.test(page.text));

        const [n, asked] = [await count(), intentCalls()];
        const late = await send(opened, { pay_with: 'checkout', provider: 'stripe', message: 'kept' });
        assert.strictEqual(late.status, 409);
        assert.ok(closedPage(late.text) && billingWords(late.text), 'the closed page with the words');
        assert.ok(!/class="notice error"/.test(late.text), 'not an error');
        assert.deepStrictEqual([await count(), intentCalls()], [n, asked], 'no interaction, no intent at Billing');

        // The same form sent again (a retry, a second press, Back and Send) is not a new checkout: its receipt, as when
        // open, never a fresh form with the balance picked that would pay a second time.
        const again = await send(sentForm, { pay_with: 'checkout', provider: 'stripe' });
        assert.deepStrictEqual([again.status, again.headers.get('location')], [303, `/receipts/${pending}`], again.text.slice(0, 300));
        assert.deepStrictEqual([await count(), intentCalls()], [n, asked], 'nothing new made or asked');

        const credit = await send(opened, { pay_with: 'credit', amount: '150', idem: 'form-closed-credit-01' });
        assert.strictEqual(credit.status, 303, credit.text.slice(0, 300));
        assert.match(credit.headers.get('location'), /^\/receipts\//, 'spending Vibes from a form opened before works');
        const twice = await send(opened, { pay_with: 'credit', amount: '150', idem: 'form-closed-credit-01' });
        assert.deepStrictEqual([twice.status, twice.headers.get('location')], [303, credit.headers.get('location')], 'the same press twice pays once');
        assert.strictEqual(await count(), n + 1, 'one interaction');

        const low = await send(opened, { pay_with: 'credit', amount: '99999', idem: 'form-closed-low-0001' });
        assert.strictEqual(low.status, 409);
        assert.ok(closedPage(low.text), 'the closed page, not a form to send again');
        // The refusal is said, not swallowed by the closed page: the person must learn the tip did not go through.
        assert.match(low.text, /class="notice error" role="alert">Your Vibes balance is too low for this\.</, 'the refusal is shown');
        assert.ok(!/Pay by checkout instead|top up/.test(low.text), 'no checkout or top-up to point at while closed');
        assert.strictEqual(await count(), n + 2, 'the refused one is kept as a failed payment, nothing more');

        const receipt = await get(`/receipts/${pending}`, viewer);
        assert.ok(!/Continue to checkout/.test(receipt.text) && receipt.text.includes(WORDS.title), 'the receipt: words, not a dead link');
    });

    await check('a tip form without a valid key pays nothing: twice the same press could not be told from two tips', async () => {
        // Open, the answer is a fresh form; closed, the closed page (no form to send again). Neither pays.
        billing.state.payments = { open: true };
        fiveMinutes();
        const page = await get(`/u/${alex.subject}`, viewer);
        for (const open of [true, false]) {
            if (!open) { billing.state.payments = { open: false, ...WORDS }; fiveMinutes(); }
            const [n, moved] = [await count(), billing.transfers().length];
            for (const idem of [undefined, '', 'nope', 'form-short', `form-${'x'.repeat(41)}`, 'form-bad key!!']) {
                const form = { creator_subject: alex.subject, csrf: field(page.text, 'csrf'), kind: 'tip', amount: '10', pay_with: 'credit' };
                if (idem !== undefined) form.idem = idem;
                for (let k = 0; k < 2; k++) {
                    const r = await post(`/u/${alex.subject}/tip`, viewer, form);
                    assert.strictEqual(r.status, 400, `${open} ${idem}: ${r.text.slice(0, 200)}`);
                    if (open) {
                        assert.match(r.text, /That form expired\. Please send it again\./);
                        assert.match(r.text, /name="idem" value="form-/, 'a fresh form to send from');
                    } else {
                        assert.ok(closedPage(r.text), `closed ${idem}: the closed page`);
                        assert.match(r.text, /class="notice error" role="alert">That form expired\./, `closed ${idem}: why nothing was sent`);
                    }
                }
            }
            assert.deepStrictEqual([await count(), billing.transfers().length], [n, moved], `${open}: no interaction, no transfer`);
        }
    });

    await check('the API: Billing\'s refusal carries its words on', async () => {
        const r = await t.call('POST', '/api/v1/checkout', { user: viewer, body: { creator: 'alex', amount: 150, pay_with: 'checkout', provider: 'stripe' } });
        assert.deepStrictEqual([r.status, r.json.code], [409, 'billing.payments_closed'], r.text);
        assert.deepStrictEqual(r.json.details.payments, { open: false, ...WORDS });
    });

    await check('the API: a refusal closes the checkout on the pages at once, before Billing is asked again', async () => {
        billing.state.payments = { open: true };
        fiveMinutes();
        await get(`/u/${alex.subject}`, viewer);
        assert.strictEqual(domain.vibes.payments.open, true, 'open, as Tips last heard');
        billing.state.payments = { open: false, ...WORDS };   // closed after that answer
        const r = await t.call('POST', '/api/v1/checkout', { user: viewer, body: { creator: 'alex', amount: 150, pay_with: 'checkout', provider: 'stripe' } });
        assert.deepStrictEqual([r.status, r.json.code], [409, 'billing.payments_closed'], r.text);
        // The API does not ask Billing's /rates: the refusal alone must have closed it, with Billing's words.
        assert.deepStrictEqual(domain.vibes.payments, { open: false, ...WORDS });
        assert.ok(require('../server/web/pages').paymentsClosed(), 'a page rendered now offers no checkout');
    });

    await check('open again: the checkout comes back by itself', async () => {
        billing.state.payments = { open: true };
        fiveMinutes();
        const page = await get(`/u/${alex.subject}`, viewer);
        assert.ok(/name="pay_with" value="checkout"/.test(page.text) && !/pay-closed|Payments are off/.test(page.text));
        assert.match((await get(`/receipts/${pending}`, viewer)).text, /Continue to checkout/);
    });

    await check('closed after Tips last asked: Billing refuses, and the closed page shows its words, not an error', async () => {
        const page = await get(`/u/${alex.subject}`, viewer);
        billing.state.payments = { open: false, ...WORDS };   // Tips' answer is still "open"
        const r = await send(page, { pay_with: 'checkout', provider: 'stripe' });
        assert.strictEqual(r.status, 409);
        assert.ok(closedPage(r.text) && billingWords(r.text), r.text.slice(0, 400));
        assert.ok(!/class="notice error"/.test(r.text));
        assert.ok(closedPage((await get(`/u/${alex.subject}`, viewer)).text), 'and stays closed');
    });

    await check('refused as closed while another page\'s older ask is still out: the notice, not an error beside a checkout', async () => {
        billing.state.payments = { open: true };
        fiveMinutes();
        const page = await get(`/u/${alex.subject}`, viewer);
        assert.ok(/name="pay_with" value="checkout"/.test(page.text), 'open, as Tips last heard');
        const { rates, createIntent } = domain.billing;
        let release; const held = new Promise((r) => { release = r; });
        let other = null;
        // While this checkout is at Billing, the five minutes pass and another page asks Billing again: Billing
        // answers "open" (before the close) and that answer is slow to arrive. Then the owner closes payments.
        domain.billing.createIntent = async (...a) => {
            domain.billing.createIntent = createIntent;
            fiveMinutes();
            const answered = new Promise((ok) => {
                domain.billing.rates = async () => { domain.billing.rates = rates; const r = await rates(); ok(); await held; return r; };
            });
            other = get(`/u/${alex.subject}`, viewer);
            await answered;
            billing.state.payments = { open: false, ...WORDS };
            return await createIntent(...a);
        };
        // The older answer arrives once the refused form has asked again.
        const { stale } = domain.vibes;
        domain.vibes.stale = () => { stale(); setImmediate(release); };
        try {
            const r = await send(page, { pay_with: 'checkout', provider: 'stripe' });
            assert.strictEqual(r.status, 409, (r.text.match(/class="notice error"[^<]*>[^<]*/) || [''])[0]);
            assert.ok(closedPage(r.text) && billingWords(r.text), 'the closed page with Billing\'s words');
            assert.ok(!/class="notice error"/.test(r.text), 'not an error box');
            await other;
            assert.ok(closedPage((await get(`/u/${alex.subject}`, viewer)).text), 'the older "open" did not reopen the checkout');
        } finally {
            Object.assign(domain.billing, { rates, createIntent });
            domain.vibes.stale = stale;
            release();
        }
    });

    await check('Billing not answering, or an older Billing without the field: closed, in plain words', async () => {
        billing.state.payments = { open: true };
        billing.state.ratesDown = true;
        fiveMinutes();
        const down = await get(`/u/${alex.subject}`, viewer);
        assert.strictEqual(down.status, 200);
        assert.ok(closedPage(down.text), 'no form, no checkout while Billing is away');
        assert.ok(!/class="pay-closed"/.test(down.text) && !down.text.includes(WORDS.title), 'the plain status only, no stale words');
        billing.state.ratesDown = false;
        billing.state.payments = null;
        fiveMinutes();
        assert.ok(closedPage((await get(`/u/${alex.subject}`, viewer)).text), 'no payments field is not "open"');
        billing.state.payments = undefined;
        domain.vibes.stale();
    });

    done();
})();
