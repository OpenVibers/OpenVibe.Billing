'use strict';
/**
 * The prices page labels its $1 figure as creator-side value and derives the
 * Vibes amount from the configured value rate (bitsPerUsd), not a hardcoded $1.
 */
const assert = require('assert');
const { renderPrices } = require('../server/prices-page');

const html = (bitsPerUsd) => renderPrices({ rule: 'r', current: [], history: {} }, { bitsPerUsd });

let failed = 0;
const check = (name, fn) => {
    try { fn(); console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
};

check('at the default rate the figure is labelled creator-side value', () => {
    assert.ok(html(100).includes('1.00 Vibes is $1 of creator-side value'), 'default-rate wording');
    assert.ok(html(undefined).includes('1.00 Vibes is $1 of creator-side value'), 'no rate passed still derives the default');
});

check('the figure derives from the configured rate', () => {
    assert.ok(html(250).includes('2.50 Vibes is $1 of creator-side value'), '250 bits/$1 shows 2.50 Vibes');
    assert.ok(!html(250).includes('1.00 Vibes is $1'), 'hardcoded figure gone at a non-default rate');
});

check('the bare unlabelled claim is gone', () => {
    assert.ok(!html(100).includes('1.00 Vibes is $1.</p>'), 'old closing sentence replaced');
});

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
