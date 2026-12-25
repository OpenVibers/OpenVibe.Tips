'use strict';
// Plan 336 in a real browser at 390 and 1280 px, dark and light: the home's "Open code, your data" block under
// "What it costs to send" is shown, inside the page (no sideways scroll), one column on a phone, and every link in it
// is a finger's size (44 px) with a colour from the theme.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/app');
if (!h.findChrome()) throw new Error('Chrome is required for home-own-chrome');

const MEASURE = `(() => {
    const own = document.querySelector('#costs .sc-own');
    const r = own ? own.getBoundingClientRect() : null;
    const items = own ? [...own.querySelectorAll('.sc-own-i')].map((e) => Math.round(e.getBoundingClientRect().left)) : [];
    const links = own ? [...own.querySelectorAll('a')].map((a) => { const b = a.getBoundingClientRect(); return { text: a.textContent, h: b.height, w: b.width, color: getComputedStyle(a).color }; }) : [];
    return JSON.stringify({
        shown: !!(r && r.height > 0 && r.width > 0), left: r && r.left, right: r && r.right,
        columns: new Set(items).size, rows: items.length, links,
        bg: getComputedStyle(document.body).backgroundColor,
        wide: document.documentElement.scrollWidth - window.innerWidth,
        mode: document.documentElement.getAttribute('data-theme-mode') || 'dark',
    });
})()`;

(async () => {
    const t = await boot();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tips-own-'));
    const browser = await h.launch({ tmpDir: tmp });
    const seen = [];
    try {
        for (const width of [390, 1280]) {
            for (const theme of [null, 'daylight']) {
                const p = await h.openPage(browser, await browser.newContext(), { width, height: 900 });
                try {
                    if (theme) await p.send('Network.setCookie', { name: 'ov_theme_id', value: theme, url: t.base });
                    await p.goto(t.base + '/');
                    // On a phone the home is a row of tabs: pick "What it costs" the way a person would.
                    await p.evaluate(`(() => { const l = [...document.querySelectorAll('#pick-parts label[for]')].find((x) => /-costs$/.test(x.htmlFor)); if (l && l.offsetParent) l.click(); })()`);
                    await p.evaluate('new Promise((r) => setTimeout(r, 200))');
                    const m = JSON.parse(await p.evaluate(MEASURE));
                    const where = `${width}px ${m.mode}`;
                    assert.ok(m.shown, `${where}: the block is shown`);
                    assert.ok(m.wide <= 0, `${where}: scrolls sideways by ${m.wide}px`);
                    assert.ok(m.left >= 0 && m.right <= width, `${where}: inside the page`);
                    assert.strictEqual(m.rows, 3, `${where}: run it yourself, what the site does, your data`);
                    if (width < 700) assert.strictEqual(m.columns, 1, `${where}: one column on a phone`);
                    else assert.ok(m.columns > 1, `${where}: side by side on a computer`);
                    assert.deepStrictEqual(m.links.map((l) => l.text), ['Source code', 'Licence', 'How to host it', 'Download or delete']);
                    for (const l of m.links) {
                        assert.ok(Math.round(l.h) >= 44, `${where}: ${l.text} is ${l.h}px tall`);
                        assert.notStrictEqual(l.color, m.bg, `${where}: ${l.text} is readable`);
                    }
                    seen.push(`${where} ${m.columns} col`);
                } finally { await p.close(); }
            }
        }
        assert.ok(seen.some((s) => / light /.test(s)), 'the light theme was painted');
        console.log('home-own-chrome: ok\n  ' + seen.join('\n  '));
    } finally { await browser.close(); await t.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
