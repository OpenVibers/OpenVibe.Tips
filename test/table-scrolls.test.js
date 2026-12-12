'use strict';
// A wide table on a narrow screen scrolls inside itself, never the page (12-12, Codex's measured note 554: /dashboard was
// 567 px wide in a 509 px window because of table.list).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'tips.css'), 'utf8');
assert.match(css, /@media \(max-width: 700px\) \{ table\.list \{ display: block; max-width: 100%; overflow-x: auto; white-space: nowrap; \} \}/);
console.log('table scrolls: a wide table scrolls inside itself on a narrow screen');
