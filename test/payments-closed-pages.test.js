'use strict';
const assert = require('assert');
const pages = require('../server/web/pages');

const profile = { creator_subject: 'user_01M644DY8BFX4H7MTRKPGG052R', display_name: 'Alex', accepting: true, min_amount: 1, paid_message_min: 1, page: { supporters_page: true, supporters_messages: true } };
const goal = { title: 'A microphone', description: '', current_amount: 20, target_amount: 100, percent: 20, supporters: [], status: 'active' };
const args = { profile, goals: [goal], viewer: null, csrf: '', idem: 'test', values: {}, providers: [], error: null, ownerPreview: false };
const money = { text: n => String(n), input: n => String(n), step: '1' };

pages.useVibes({ ...money, payments: { open: false } });
const closed = {
    home: pages.home({ creators: [{ creator_subject: profile.creator_subject, display_name: profile.display_name, goal }], live: [] }),
    creator: pages.creatorPage(args),
    goals: pages.goalsPage({ profile, goals: [goal] }),
    supporters: pages.supportersPage({ profile, leaderboard: [{ name: 'Pat', total: 50 }], recent: [] }),
};
for (const [name, html] of Object.entries(closed)) {
    assert.ok(html.includes('Payments are off'), `${name} says payments are off`);
    assert.ok(!html.includes('50 Vibes') && !html.includes('20 of 100 Vibes'), `${name} has no money number`);
    assert.ok(!html.includes('tip-form') && !html.includes('Start your tip page'), `${name} has no payment invitation`);
}
assert.ok(!closed.home.includes('maru tipped'), 'the closed home does not show sample money');
assert.ok(!closed.creator.includes('pay-closed'), 'no words from Billing: only the plain status');

// Billing's own two sentences (not its real ones: the page shows whatever Billing says) beside the plain status.
const WORDS = { title: 'Test title from Billing', message: 'Test message from Billing.' };
pages.useVibes({ ...money, payments: { open: false, ...WORDS } });
const said = pages.creatorPage(args);
assert.ok(said.includes('Payments are off') && said.includes('class="pay-closed"') && said.includes(WORDS.title) && said.includes(WORDS.message), 'the closed creator page shows Billing\'s words');
assert.ok(!said.includes('tip-form'), 'and still no form');

// No page offers the balance while closed, so the plain words do not point at it (a pending checkout's receipt).
pages.useVibes({ ...money, payments: null });
const receipt = pages.receiptPage({ i: { id: 'tip_1', kind: 'tip', amount: 10, privacy: {}, funding: 'checkout', checkout: { url: 'https://pay.example/x' }, payment: { state: 'pending' }, delivery: { state: 'awaiting_payment' } }, profile, as: 'supporter' });
assert.ok(receipt.includes('Checkout is not available right now') && !receipt.includes('Continue to checkout'), 'the receipt: plain words, no dead link');
assert.ok(!/Vibes balance/.test(receipt), 'no invitation to send from a balance');

pages.useVibes({ ...money, payments: { open: true } });
const open = {
    home: pages.home({ creators: [], live: [] }),
    creator: pages.creatorPage(args),
    goals: pages.goalsPage({ profile, goals: [goal] }),
    supporters: pages.supportersPage({ profile, leaderboard: [{ name: 'Pat', total: 50 }], recent: [] }),
};
assert.ok(open.home.includes('Start your tip page'), 'open home shows tip page action');
assert.ok(open.creator.includes('tip-form'), 'open creator page shows tip form');
assert.ok(open.goals.includes('20 of 100 Vibes'), 'open goals show totals');
assert.ok(open.supporters.includes('50 Vibes'), 'open supporters show totals');

pages.useVibes({ ...money, payments: null });
assert.ok(pages.home({ creators: [], live: [] }).includes('Payments are off'), 'no Billing answer counts as closed');
console.log('payments-closed-pages: closed, open and unknown pages pass');
