'use strict';
// Buttons are 44 px on a touch screen (12-09, UI note #398: Send hit at 71 x 43 and Sign in to send at 150 x 43).
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const css = fs.readFileSync(path.join(__dirname, '..', 'public', 'css', 'tips.css'), 'utf8');
assert.match(css, /@media \(pointer: coarse\) \{ \.btn \{ min-height: 44px; \} \}/);
console.log('btn-touch: buttons are 44 px on a touch screen: passed');
