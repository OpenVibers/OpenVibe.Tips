'use strict';
// Plan 336: the home's "What it costs to send" says what everyone keeps whatever they send: the code is open under
// the licence it really carries (read from package.json, checked against LICENSE), where the source and the hosting
// guide are, what the hosted site does for you, and where to download your data or delete your account.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const pages = require('../server/web/pages');

const ROOT = path.join(__dirname, '..');
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const hrefs = (html) => [...html.matchAll(/<a href="([^"]+)">([^<]+)<\/a>/g)].map((m) => [m[2], m[1].replace(/&amp;/g, '&')]);

(async () => {
    const t = await boot();
    try {
        await check('the costs part ends with open code and your data, with the real licence and links', async () => {
            const r = await t.call('GET', '/', { token: null });
            assert.strictEqual(r.status, 200, r.text);
            const pane = r.text.slice(r.text.indexOf('<div class="pick-pane" id="costs">'));
            assert.ok(pane.startsWith('<div class="pick-pane" id="costs">'), 'the costs part is on the home');
            const at = pane.indexOf('<div class="sc-own"');
            assert.ok(at > 0 && at < pane.indexOf('</section>'), 'the block sits inside the pricing section');
            const own = pane.slice(at, pane.indexOf('</div>', at) + 6);
            assert.match(own, /<h3 id="[^"]+-own">Open code, your data<\/h3>/);
            assert.ok(own.includes(`The code is open under the ${pkg.license} licence.`), 'names the licence package.json carries');
            assert.ok(own.includes('On openvibe.tips we run it for you: the servers, sign-in, checkout through OpenVibe.Billing'), "Tips' own words for the hosted site, not a plan");
            assert.ok(!/\bplans?\b/i.test(own), 'Tips sells no plan, so no row or text in the block speaks of one');
            assert.ok(own.includes('You may run it on your own machine.'), 'says what you may do with the code');
            assert.ok(!/\bfree\b|\$0\b|no ads/i.test(own), 'no pricing claim ("free", "$0", "no ads"): the copy rule of test/pages.test.js');
            assert.deepStrictEqual([...own.matchAll(/<b>.*?<span>([^<]+)<\/span><\/b>/g)].map((x) => x[1]), ['Run it yourself', 'What the site does', 'Your data']);
            assert.deepStrictEqual(hrefs(own), [
                ['Source code', 'https://github.com/OpenVibers/OpenVibe.Tips'],
                ['Licence', 'https://github.com/OpenVibers/OpenVibe.Tips/blob/main/LICENSE'],
                ['How to host it', 'https://github.com/OpenVibers/OpenVibe.Tips/blob/main/README.md#run-it'],
                ['Download or delete', 'https://openvibe.network/my#accounts'],
            ]);
        });

        await check("the home's Markdown twin says the same (server/agent-pages.js renders the same home)", async () => {
            const r = await t.call('GET', '/?format=markdown', { token: null });
            assert.strictEqual(r.status, 200, r.text);
            assert.ok(r.text.includes(`The code is open under the ${pkg.license} licence.`), r.text.slice(0, 400));
            assert.ok(r.text.includes('https://github.com/OpenVibers/OpenVibe.Tips/blob/main/README.md#run-it'));
            assert.ok(r.text.includes('https://openvibe.network/my#accounts'));
            assert.ok(r.text.includes('What the site does') && !/What a plan pays for/i.test(r.text), 'the twin has no plan row either');
            assert.ok(r.text.includes('You may run it on your own machine.') && !/for free/i.test(r.text), 'the twin makes no pricing claim either');
        });

        await check('every claim points at something true in this repository', async () => {
            assert.strictEqual(pkg.repository, 'github:OpenVibers/OpenVibe.Tips');
            if (/^AGPL-3\.0/.test(pkg.license)) assert.match(fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8'), /GNU AFFERO GENERAL PUBLIC LICENSE\s+Version 3/);
            assert.match(fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8'), /^## Run it$/m, 'the hosting guide anchor exists');
            // Network's export and deletion reach Tips' data: the account-data receiver is wired.
            assert.match(fs.readFileSync(path.join(ROOT, 'server', 'domain', 'account-data.js'), 'utf8'), /openvibe-sdk\/account-data/);
        });

        await check('without a licence or a GitHub source it never calls the code open', async () => {
            assert.strictEqual(pages.ownCode({ repository: 'github:OpenVibers/OpenVibe.Tips' }), true);
            assert.strictEqual(pages.ownCode({ license: 'AGPL-3.0-only' }), true);
            assert.strictEqual(pages.ownCode({ license: 'AGPL-3.0-only', repository: 'https://gitlab.com/a/b' }), true);
            assert.strictEqual(pages.ownCode({ license: { type: 'MIT' }, repository: 'github:a/b' }), true);
            // npm's words for "no open licence" are not a licence: the page never says "open under the UNLICENSED licence".
            assert.strictEqual(pages.ownCode({ license: 'UNLICENSED', repository: 'github:a/b' }), true);
            assert.strictEqual(pages.ownCode({ license: 'SEE LICENSE IN LICENSE.txt', repository: 'github:a/b' }), true);
            assert.strictEqual(pages.ownCode({ license: '(MIT OR Apache-2.0)', repository: 'github:a/b' }).licence, '(MIT OR Apache-2.0)');
            assert.strictEqual(pages.ownCode({ license: 'MIT', repository: { type: 'git', url: 'git+https://github.com/a/b.git' } }).source, 'https://github.com/a/b');
            const html = require('openvibe-shared/showcase').pricing({ title: 'X', tiers: [{ name: 'A', price: 1 }], own: pages.ownCode({}) });
            assert.ok(html.includes('Download or delete') && !html.includes('Run it yourself'), 'only the data row is left');
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
