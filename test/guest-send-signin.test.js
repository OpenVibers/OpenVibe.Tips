'use strict';
// A guest's Sign in to send goes to sign-in whatever the form holds, and a field the browser focuses lands below the sticky
// bar (12-09, UI note #451: with an empty amount the guest stayed on the form, and Amount was focused at y=2 behind the bar).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const pages = fs.readFileSync(path.join(__dirname, '..', 'server', 'web', 'pages.js'), 'utf8');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'tips.css'), 'utf8');
assert.ok(pages.includes("<button type=\"submit\" class=\"btn\"${viewer ? '' : ' formnovalidate'}>"), 'the guest button skips the form checks');
assert.match(css, /html \{ scroll-padding-top: calc\(var\(--ovnav-real-h, var\(--ovnav-h, 56px\)\) \+ 16px\); \}/, 'focus lands below the bar');
console.log('guest-send-signin: a guest goes to sign-in; focus lands below the bar: passed');
