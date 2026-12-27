'use strict';
// Payments closed (12-23; no page asks for money, 12-26), in a real browser at 390 and 1280 px, dark and light: the
// creator page shows the plain status and Billing's words instead of the tip form, readable and inside the page (no
// sideways scroll); open, the form is back with its checkout and Send a finger's size; Billing not answering, closed with
// the plain status only.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/app');
if (!h.findChrome()) throw new Error('Chrome is required for payments-closed-chrome');

const WORDS = { title: 'Test title from Billing', message: 'Test message from Billing, two sentences. The second one.' };
const SHOTS = process.env.TIPS_SHOTS_DIR || null;

// What the page shows, measured in the page: the notice's box and colours, the checkout radio, Send's size, the width.
const MEASURE = `(() => {
    const note = document.querySelector('.pay-closed');
    const send = document.querySelector('.tip-form button[type=submit]');
    const rgb = (c) => (c.match(/[\\d.]+/g) || []).slice(0, 3).map(Number);
    const lum = (c) => { const v = rgb(c).map((x) => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); }); return 0.2126 * v[0] + 0.7152 * v[1] + 0.0722 * v[2]; };
    let ratio = null; let box = null;
    if (note) {
        const s = getComputedStyle(note.querySelector('p'));
        const a = lum(s.color); const b = lum(getComputedStyle(note).backgroundColor);
        ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
        const r = note.getBoundingClientRect(); box = { left: r.left, right: r.right, height: r.height };
    }
    const sb = send ? send.getBoundingClientRect() : null;
    return JSON.stringify({
        text: note ? note.innerText.replace(/\\s+/g, ' ').trim() : null, ratio, box,
        status: (document.querySelector('.creator-head .notice') || {}).innerText || null,
        form: !!document.querySelector('.tip-form'),
        checkout: !!document.querySelector('input[name=pay_with][value=checkout]'),
        send: sb ? { w: sb.width, h: sb.height } : null,
        wide: document.documentElement.scrollWidth - window.innerWidth,
        mode: document.documentElement.getAttribute('data-theme-mode') || 'dark',
    });
})()`;

(async () => {
    const t = await boot();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tips-paycl-'));
    const browser = await h.launch({ tmpDir: tmp });
    const alex = await t.creator('alex', { settings: { headline: 'Synth nights', tts_enabled: true } });
    const viewer = t.network.newUser('viewer');
    t.billing.fund(viewer.subject, 1000);
    const token = t.network.signUser(viewer);
    const seen = [];
    async function look(state, width, theme) {
        const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
        try {
            await p.send('Network.setCookie', { name: 'ov_token', value: token, url: t.base });
            if (theme) await p.send('Network.setCookie', { name: 'ov_theme_id', value: theme, url: t.base });
            await p.goto(`${t.base}/u/${alex.subject}`);
            await p.evaluate('new Promise((r) => setTimeout(r, 300))');
            const m = JSON.parse(await p.evaluate(MEASURE));
            const where = `${state} ${width}px ${m.mode}`;
            if (SHOTS) {
                await p.evaluate("document.querySelector('fieldset.pay') && document.querySelector('fieldset.pay').scrollIntoView({ block: 'center' })");
                const shot = await p.send('Page.captureScreenshot', { format: 'png' });
                fs.writeFileSync(path.join(SHOTS, `${state}-${width}-${m.mode}.png`), Buffer.from(shot.data, 'base64'));
            }
            assert.ok(m.wide <= 0, `${where}: scrolls sideways by ${m.wide}px`);
            if (width < 700 && m.form) assert.ok(m.send && m.send.h >= 44, `${where}: Send is ${m.send && m.send.h}px tall`);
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
                assert.strictEqual(closed.m.text, `${WORDS.title} ${WORDS.message}`, `${closed.where}: Billing's words`);
                assert.ok(!closed.m.form && !closed.m.checkout && !closed.m.send, `${closed.where}: no form, no checkout, no Send`);
                assert.strictEqual(closed.m.status, 'Payments are off. Tips and paid messages are unavailable here.', `${closed.where}: the plain status`);
                assert.ok(closed.m.ratio >= 4.5, `${closed.where}: contrast ${closed.m.ratio}`);
                assert.ok(closed.m.box.left >= 0 && closed.m.box.right <= width, `${closed.where}: inside the page`);

                turn({ open: true });
                const open = await look('open', width, theme);
                assert.ok(open.m.form && open.m.checkout && open.m.text === null, `${open.where}: the form and its checkout are back`);
                assert.ok(open.m.send, `${open.where}: Send is there`);

                turn({ open: true }, { down: true });
                const down = await look('billing-away', width, theme);
                assert.ok(!down.m.form && !down.m.checkout && /^Payments are off\./.test(down.m.status || ''), `${down.where}: closed, the plain status`);
                assert.strictEqual(down.m.text, null, `${down.where}: no words Billing did not send`);
            }
        }
        assert.ok(seen.some((s) => / light/.test(s)), 'the light theme was painted');
        console.log('payments-closed-chrome: ok\n  ' + seen.join('\n  '));
    } finally { await browser.close(); await t.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
