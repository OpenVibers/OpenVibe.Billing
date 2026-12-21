'use strict';
/**
 * The prices page labels its $1 figure as creator-side value and derives the
 * Vibes amount from the effective rate and scale (the /api/v1/rates rule):
 * bitsPerUsd bits are $1 of creator value, read at the effective vibesScale —
 * whole Vibes per creator dollar (100 at the current rate), and 1.00 only at
 * par (scale 2, 100 bits per $1), before a scheduled switch to whole Vibes.
 */
const assert = require('assert');
const { renderPrices, pricesMaxAge } = require('../server/prices-page');
const { createSchedule } = require('../server/rates');

const html = (rates) => renderPrices({ rule: 'r', current: [], history: {} }, rates);

let failed = 0;
const check = (name, fn) => {
    try { fn(); console.log(`  ✓ ${name}`); }
    catch (e) { failed++; console.log(`  ✗ ${name}\n      ${e.message}`); }
};

check('whole-Vibes tiers: 100, 137 and 250 Vibes per creator dollar', () => {
    assert.ok(html({ bitsPerUsd: 100, vibesScale: 0 }).includes('100 Vibes is $1 of creator-side value'), '100 bits/$1 at scale 0');
    assert.ok(html({ bitsPerUsd: 137, vibesScale: 0 }).includes('137 Vibes is $1 of creator-side value'), '137 bits/$1 at scale 0');
    assert.ok(html({ bitsPerUsd: 250, vibesScale: 0 }).includes('250 Vibes is $1 of creator-side value'), '250 bits/$1 at scale 0');
});

check('1.00 only at par (scale 2)', () => {
    assert.ok(html({ bitsPerUsd: 100, vibesScale: 2 }).includes('1.00 Vibes is $1 of creator-side value'), 'par reads 1.00');
    assert.ok(!html({ bitsPerUsd: 100, vibesScale: 0 }).includes('1.00 Vibes is $1'), 'no 1.00 at whole-Vibes scale');
});

check('before, at and after a scheduled switch the figure follows the effective rate', () => {
    const base = { bitsPerUsd: 100, priceTiers: [{ min: 0, usd_per_bit: 0.01 }] }; // par: scale 2
    const from = Date.parse('2026-12-11T00:00:00Z');
    const next = { from, priceTiers: [{ min: 0, usd_per_bit: 0.02 }, { min: 500, usd_per_bit: 0.0119 }] }; // whole Vibes: scale 0
    const figure = (now) => {
        const rt = createSchedule(base, next, () => now);
        return html({ bitsPerUsd: rt.bitsPerUsd, vibesScale: rt.vibesScale });
    };
    assert.ok(figure(from - 1).includes('1.00 Vibes is $1 of creator-side value'), 'before the switch: par');
    assert.ok(figure(from).includes('100 Vibes is $1 of creator-side value'), 'at the switch: whole Vibes');
    assert.ok(figure(from + 1000).includes('100 Vibes is $1 of creator-side value'), 'after the switch: whole Vibes');
});

check('cached /prices freshness ends at the scheduled switch (cold, warm, at, after)', () => {
    const from = Date.parse('2026-12-11T00:00:00Z');
    const cfg = { ratesNext: { from } };
    assert.strictEqual(pricesMaxAge({}, from - 3600_000), 300, 'no switch scheduled: normal freshness');
    assert.strictEqual(pricesMaxAge(cfg, from - 3600_000), 300, 'cold read an hour before: normal freshness');
    assert.strictEqual(pricesMaxAge(cfg, from - 120_000), 120, 'warm read two minutes before: freshness ends at the boundary');
    assert.strictEqual(pricesMaxAge(cfg, from - 500), 0, 'half a second before: no freshness across the boundary');
    assert.strictEqual(pricesMaxAge(cfg, from), 0, 'at the boundary: revalidate');
    assert.strictEqual(pricesMaxAge(cfg, from + 60_000), 300, 'after the switch: fresh page caches normally');
});

if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log('\nall passed');
