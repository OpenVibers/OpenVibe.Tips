'use strict';
// UI note #2488: the home's five shared feature cards had no visible keyboard focus ring.
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const h = require('openvibe-shared/browser-harness');
const { boot } = require('./helpers/app');
if (!h.findChrome()) throw new Error('Chrome is required for home-focus-chrome');
const tab = async (p) => {
    await p.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
    await p.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
    await new Promise((r) => setTimeout(r, 20));
};
(async () => {
    const t = await boot();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tips-focus-'));
    const browser = await h.launch({ tmpDir: tmp });
    try {
        const p = await h.openPage(browser, await browser.newContext(), { width: 1280, height: 900 });
        await p.goto(t.base + '/');
        const found = [];
        for (let i = 0; i < 180 && found.length < 5; i++) {
            await tab(p);
            const f = JSON.parse(await p.evaluate(`(() => { const e = document.activeElement; const s = getComputedStyle(e); return JSON.stringify({ cls: String(e.className || ''), text: (e.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 60), outline: s.outlineStyle, width: s.outlineWidth, color: s.outlineColor }); })()`));
            if (f.cls.split(/\s+/).includes('sc-card')) found.push(f);
        }
        assert.strictEqual(found.length, 5, 'Tab reaches all five feature cards');
        for (const f of found) {
            assert.notStrictEqual(f.outline, 'none', `${f.text} has an outline`);
            assert.ok(parseFloat(f.width) >= 2, `${f.text} outline ${f.width}`);
        }
        await p.close();
        console.log('home-focus-chrome: ok ' + found.map((f) => `${f.width} ${f.color}`).join(', '));
    } finally { await browser.close(); await t.close(); fs.rmSync(tmp, { recursive: true, force: true }); }
})().catch((e) => { console.error(e); process.exit(1); });
