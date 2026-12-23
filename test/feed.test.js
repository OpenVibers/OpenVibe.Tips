'use strict';
/**
 * Creator listing feeds (SEO plan: feeds on every listing): RSS, Atom and JSON Feed are public, include
 * enabled creator pages only, stay ordered by the public profile query, and the home links all three.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const alex = await t.creator('alex', { settings: { headline: 'Late-night synth streams' } });
    const bob = await t.creator('bob', { settings: { headline: 'Cooking with leftovers' } });
    await t.creator('charlie', { settings: { page_enabled: false, headline: 'Hidden page' } });

    await check('RSS lists enabled creators with their public page, headline and absolute self link', async () => {
        const res = await t.call('GET', '/feed.xml');
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual(res.headers.get('cache-control'), 'no-store');
        assert.match(res.headers.get('content-type'), /application\/rss\+xml/);
        assert.match(res.text, /<rss version="2\.0" xmlns:atom="http:\/\/www\.w3\.org\/2005\/Atom"/);
        assert.match(res.text, /<title>OpenVibe\.Tips creators<\/title>/);
        assert.match(res.text, /<atom:link href="http:\/\/tips\.test\/feed\.xml" rel="self" type="application\/rss\+xml"\/>/);
        assert.match(res.text, /@alex/);
        assert.match(res.text, /Late-night synth streams/);
        assert.match(res.text, /@bob/);
        assert.match(res.text, /Cooking with leftovers/);
        assert.match(res.text, /http:\/\/tips\.test\/u\/usr_/);
        assert.ok(!res.text.includes('charlie'), 'a switched-off page is not listed');
        assert.ok(!res.text.includes('Hidden page'));
        assert.strictEqual(res.text.includes('<link>http://tips.test/u/'), true);
    });

    await check('Atom is the same public creator listing in Atom 1.0', async () => {
        const res = await t.call('GET', '/atom.xml');
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual(res.headers.get('cache-control'), 'no-store');
        assert.match(res.headers.get('content-type'), /application\/atom\+xml/);
        assert.match(res.text, /<feed xmlns="http:\/\/www\.w3\.org\/2005\/Atom" xml:lang="en">/);
        assert.match(res.text, /<link rel="self" href="http:\/\/tips\.test\/atom\.xml"\/>/);
        assert.match(res.text, /<entry><id>http:\/\/tips\.test\/u\/usr_[^<]+<\/id>/);
        assert.match(res.text, /<title>.*@alex.*<\/title>/);
        assert.ok(!res.text.includes('charlie'));
        const times = [...res.text.matchAll(/<updated>([^<]+)<\/updated>/g)].slice(1).map((m) => m[1]);
        assert.strictEqual(times.length, 2);
        assert.ok(times.every(Boolean));
    });

    await check('JSON Feed is the same public creator listing as JSON Feed 1.1', async () => {
        const res = await t.call('GET', '/feed.json');
        assert.strictEqual(res.status, 200, res.text);
        assert.strictEqual(res.headers.get('cache-control'), 'no-store');
        assert.match(res.headers.get('content-type'), /application\/feed\+json/);
        const body = JSON.parse(res.text);
        assert.strictEqual(body.version, 'https://jsonfeed.org/version/1.1');
        assert.strictEqual(body.title, 'OpenVibe.Tips creators');
        assert.strictEqual(body.home_page_url, 'http://tips.test/');
        assert.strictEqual(body.feed_url, 'http://tips.test/feed.json');
        assert.strictEqual(body.items.length, 2);
        assert.ok(body.items.some((it) => it.title.includes('@alex') && it.content_text.includes('Late-night synth streams')));
        assert.ok(body.items.some((it) => it.title.includes('@bob')));
        assert.ok(!res.text.includes('charlie'), 'a switched-off page is not listed');
        assert.ok(body.items.every((it) => /^http:\/\/tips\.test\/u\/usr_/.test(it.url)));
    });

    await check('the home listing advertises all three feeds with absolute URLs', async () => {
        const res = await t.call('GET', '/');
        assert.strictEqual(res.status, 200, res.text);
        assert.match(res.text, /<link rel="alternate" type="application\/rss\+xml" title="OpenVibe\.Tips creators" href="http:\/\/tips\.test\/feed\.xml">/);
        assert.match(res.text, /<link rel="alternate" type="application\/atom\+xml" title="OpenVibe\.Tips creators" href="http:\/\/tips\.test\/atom\.xml">/);
        assert.match(res.text, /<link rel="alternate" type="application\/feed\+json" title="OpenVibe\.Tips creators" href="http:\/\/tips\.test\/feed\.json">/);
    });

    await check('turning a page off after both formats were read takes the creator out immediately', async () => {
        // Read both formats first (a warmed cache cannot retain them: no-store), then disable alex.
        assert.strictEqual((await t.call('GET', '/feed.xml')).status, 200);
        assert.strictEqual((await t.call('GET', '/atom.xml')).status, 200);
        assert.strictEqual((await t.call('GET', '/feed.json')).status, 200);
        const subject = alex.subject || alex.id;
        await t.domain.profiles.update(subject, { page_enabled: false });
        const rss = await t.call('GET', '/feed.xml');
        const atom = await t.call('GET', '/atom.xml');
        const json = await t.call('GET', '/feed.json');
        for (const res of [rss, atom, json]) {
            assert.strictEqual(res.status, 200);
            assert.strictEqual(res.headers.get('cache-control'), 'no-store');
            assert.ok(!res.text.includes('alex'), 'the disabled creator is gone from the feed');
            assert.ok(!res.text.includes('Late-night synth streams'), 'nor their headline');
            assert.ok(res.text.includes('bob'), 'other creators stay');
        }
    });

    await t.close();
    done();
})().catch((err) => { console.error(err); process.exit(1); });
