'use strict';
// Payments closed (12-23; no page asks for money, 12-26), in a real browser at 390 and 1280 px, dark and light: the
// creator page shows the plain status and Shared's payments note (openvibe-shared/ov-payments-note, #1012) with Billing's
// words instead of the tip form, readable and inside the page (no sideways scroll, a long link or an unbroken word
// included), its links a finger's size; a pending checkout's receipt shows the same note where its link was. Open, the
// form is back with its checkout and Send a finger's size; Billing not answering, closed with the plain status only, and
// the receipt has Shared's "we can't check" note.
// Without JavaScript the server's words stay where the note would be.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/app');
if (!h.findChrome()) throw new Error('Chrome is required for payments-closed-chrome');

const WORDS = { title: 'Test title from Billing', message: 'Test message from Billing, two sentences. The second one.' };
const SHOTS = process.env.TIPS_SHOTS_DIR || null;

// What the page shows, measured in the page: the notice (Shared's note or the server's words), its heading, its links'
// sizes and the contrast of its words on the page, the checkout radio, Send's size, the width.
const MEASURE = `(() => {
    const note = document.querySelector('[data-payments="closed"]');
    const send = document.querySelector('.tip-form button[type=submit]');
    const rgb = (c) => (c.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
    const lum = (c) => { const v = rgb(c).map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    let ratio = null; let box = null; let links = null; let heading = null; let spill = 0;
    if (note) {
        const a = lum(getComputedStyle(note.querySelector('p')).color); const b = lum(getComputedStyle(document.body).backgroundColor);
        ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const r = note.getBoundingClientRect(); box = { left: r.left, right: r.right, height: r.height };
        links = [...note.querySelectorAll('a')].map((x) => { const q = x.getBoundingClientRect(); return { text: x.innerText.trim(), h: q.height, left: q.left, right: q.right }; });
        const hd = note.querySelector('h2, h3'); heading = hd ? hd.tagName.toLowerCase() : null;
        spill = Math.max(0, ...[...note.querySelectorAll('h2, h3, p')].map((x) => x.scrollWidth - x.clientWidth));
    }
    const sb = send ? send.getBoundingClientRect() : null;
    return JSON.stringify({
        text: note ? [...note.querySelectorAll('h2, h3, p')].map((x) => x.innerText.trim()).join(' ') : null, ratio, box, links, heading, spill,
        shared: !!(note && note.classList.contains('ov-paynote')), local: !!document.querySelector('.pay-closed'),
        off: note ? [...note.querySelectorAll('.ov-paynote-off li')].map((x) => x.innerText.trim()) : null,
        status: (document.querySelector('.creator-head .notice') || {}).innerText || null,
        form: !!document.querySelector('.tip-form'),
        checkout: !!document.querySelector('input[name=pay_with][value=checkout]'),
        link: !!document.querySelector('a[href^="https://checkout.stripe.test/"]'),
        send: sb ? { w: sb.width, h: sb.height } : null,
        wide: document.documentElement.scrollWidth - window.innerWidth,
        mode: document.documentElement.getAttribute('data-theme-mode') || 'dark',
    });
})()`;
const UNKNOWN = 'We can’t check payments right now Nothing can be bought until we can, so nobody is charged. Try again in a few minutes.';

(async () => {
    const t = await boot();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tips-paycl-'));
    const browser = await h.launch({ tmpDir: tmp });
    const alex = await t.creator('alex', { settings: { headline: 'Synth nights', tts_enabled: true } });
    const viewer = t.network.newUser('viewer');
    t.billing.fund(viewer.subject, 1000);
    const token = t.network.signUser(viewer);
    // A checkout started while payments were open: its receipt is where a closed checkout's note goes.
    const co = await t.call('POST', '/api/v1/checkout', { user: viewer, body: { creator: 'alex', amount: 150, pay_with: 'checkout', provider: 'stripe' } });
    assert.ok(co.status < 300, co.text);
    const pending = await t.db.value('SELECT id FROM tip_interactions ORDER BY created_at DESC LIMIT 1');
    const seen = [];
    async function look(state, width, theme, { where: at = `/u/${alex.subject}`, js = true } = {}) {
        const p = await h.openPage(browser, await browser.newContext(), { width, height: 900, js });
        try {
            await p.send('Network.setCookie', { name: 'ov_token', value: token, url: t.base });
            if (theme) await p.send('Network.setCookie', { name: 'ov_theme_id', value: theme, url: t.base });
            await p.goto(`${t.base}${at}`);
            // tips.js draws the note on DOMContentLoaded: measure once the page has loaded, never after a timer (none without scripts).
            if (js) await p.evaluate("document.readyState === 'complete' || new Promise((r) => addEventListener('load', r, { once: true }))");
            const m = JSON.parse(await p.evaluate(MEASURE));
            const where = `${state} ${width}px ${m.mode}`;
            if (SHOTS) {
                await p.evaluate("document.querySelector('fieldset.pay') && document.querySelector('fieldset.pay').scrollIntoView({ block: 'center' })");
                const shot = await p.send('Page.captureScreenshot', { format: 'png' });
                fs.writeFileSync(path.join(SHOTS, `${state}-${width}-${m.mode}.png`), Buffer.from(shot.data, 'base64'));
            }
            assert.ok(m.wide <= 0, `${where}: scrolls sideways by ${m.wide}px`);
            assert.ok(m.spill <= 0, `${where}: the note's words run ${m.spill}px out of their line`);
            if (width < 700 && m.form) assert.ok(m.send && m.send.h >= 44, `${where}: Send is ${m.send && m.send.h}px tall`);
            for (const l of m.links || []) assert.ok(l.h >= 44 && l.left >= 0 && l.right <= width, `${where}: ${l.text} is ${l.h}px tall, ${l.left}-${l.right}`);
            seen.push(`${where}${m.ratio ? ` ${m.ratio.toFixed(1)}:1` : ''}`);
            return { m, where };
        } finally { await p.close(); }
    }
    const turn = (payments, { down = false } = {}) => { t.billing.state.payments = payments; t.billing.state.ratesDown = down; t.domain.vibes.stale(); };
    try {
        for (const width of [390, 1280]) {
            for (const theme of [null, 'daylight']) {
                turn({ open: false, ...WORDS });
                const closed = await look('closed', width, theme);
                assert.ok(closed.m.shared && !closed.m.local, `${closed.where}: Shared's note, not the local words`);
                assert.strictEqual(closed.m.text, `${WORDS.title} ${WORDS.message}`, `${closed.where}: Billing's words`);
                assert.strictEqual(closed.m.heading, 'h2', `${closed.where}: a heading under the page's h1`);
                assert.deepStrictEqual(closed.m.off, ['Cards', 'PayPal', 'Crypto'], `${closed.where}: what is switched off`);
                assert.deepStrictEqual(closed.m.links.map((l) => l.text), ['Read the code', 'Report a bug'], `${closed.where}: the note's two links`);
                assert.ok(!closed.m.form && !closed.m.checkout && !closed.m.send, `${closed.where}: no form, no checkout, no Send`);
                assert.strictEqual(closed.m.status, 'Payments are off. Tips and paid messages are unavailable here.', `${closed.where}: the plain status`);
                assert.ok(closed.m.ratio >= 4.5, `${closed.where}: contrast ${closed.m.ratio}`);
                assert.ok(closed.m.box.left >= 0 && closed.m.box.right <= width, `${closed.where}: inside the page`);

                const receipt = await look('closed-receipt', width, theme, { where: `/receipts/${pending}` });
                assert.ok(receipt.m.shared && !receipt.m.local && !receipt.m.link, `${receipt.where}: Shared's note, no checkout link`);
                assert.strictEqual(receipt.m.text, `${WORDS.title} ${WORDS.message}`, `${receipt.where}: Billing's words`);
                assert.strictEqual(receipt.m.heading, 'h2', `${receipt.where}: a heading under Receipt`);
                assert.ok(receipt.m.ratio >= 4.5, `${receipt.where}: contrast ${receipt.m.ratio}`);

                turn({ open: true });
                const open = await look('open', width, theme);
                assert.ok(open.m.form && open.m.checkout && open.m.text === null, `${open.where}: the form and its checkout are back`);
                assert.ok(open.m.send, `${open.where}: Send is there`);
                const paying = await look('open-receipt', width, theme, { where: `/receipts/${pending}` });
                assert.ok(paying.m.link && paying.m.text === null, `${paying.where}: the checkout link, no note`);

                turn({ open: true }, { down: true });
                const down = await look('billing-away', width, theme);
                assert.ok(!down.m.form && !down.m.checkout && /^Payments are off\./.test(down.m.status || ''), `${down.where}: closed, the plain status`);
                assert.strictEqual(down.m.text, null, `${down.where}: no words Billing did not send`);
                const away = await look('billing-away-receipt', width, theme, { where: `/receipts/${pending}` });
                assert.ok(away.m.shared && !away.m.link, `${away.where}: Shared's note, no checkout link`);
                assert.strictEqual(away.m.text, UNKNOWN, `${away.where}: Shared's own words when Billing sent none`);
                assert.strictEqual(away.m.off.length, 0, `${away.where}: nothing said to be switched off`);
            }
        }
        // Without JavaScript the server's words stay where the note goes: Billing's, on the creator page and the receipt.
        turn({ open: false, ...WORDS });
        for (const at of [`/u/${alex.subject}`, `/receipts/${pending}`]) {
            const plain = await look('no-js', 390, null, { where: at, js: false });
            assert.ok(plain.m.local && !plain.m.shared && !plain.m.link, `${plain.where} ${at}: the server's notice`);
            assert.strictEqual(plain.m.text, `${WORDS.title} ${WORDS.message}`, `${plain.where} ${at}: Billing's words`);
        }
        // Billing's words with a long link and an unbroken word (Tips takes up to 400 characters): they wrap inside Shared's
        // note as they did in the server's box, so the page never scrolls sideways and no line runs out of the note.
        const LONG = { title: `Paused:${'x'.repeat(80)}`, message: `Read https://status.openvibe.network/incidents/${'y'.repeat(340)}` };
        turn({ open: false, ...LONG });
        for (const at of [`/u/${alex.subject}`, `/receipts/${pending}`]) {
            const long = await look('long-words', 390, null, { where: at });
            assert.ok(long.m.shared && long.m.text === `${LONG.title} ${LONG.message}`, `${long.where} ${at}: Shared's note with Billing's words`);
            assert.ok(long.m.box.left >= 0 && long.m.box.right <= 390, `${long.where} ${at}: inside the page`);
        }
        assert.ok(seen.some((s) => / light/.test(s)), 'the light theme was painted');
        console.log('payments-closed-chrome: ok\n  ' + seen.join('\n  '));
    } finally { await browser.close(); await t.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
