'use strict';
/**
 * Vibes v2 (the owner, 12-11 night; ~/Claude/Notes/plan-vibes-v2-1211.md): 100 Vibes = $1 of credit shown as whole Vibes,
 * one all-in price per pack whatever way you pay, creators keep 100 % of tips and 95 % of memberships, the smallest pack
 * is 500 Vibes, and Vibes never expire. These are the defaults: no environment needed.
 */
const assert = require('assert');
const { boot } = require('./helpers/app');

(async () => {
    const t = await boot({ env: { BILLING_AUTHORITY: 'billing', BILLING_NEXT_RATES_FROM: '2020-01-01T00:00:00Z' } });
    try {
        const res = await fetch(`${t.base}/api/v1/rates`);
        assert.strictEqual(res.status, 200);
        const r = await res.json();
        assert.strictEqual(r.vibes_scale, 0, 'whole Vibes: 400 reads 400, not 4.00');
        assert.strictEqual(r.bits_per_usd, 100, '100 Vibes = $1 of credit');
        assert.strictEqual(r.min_purchase_bits, 500, 'the smallest pack is 500 Vibes');
        assert.strictEqual(r.expires, false, 'Vibes never expire');
        const packs = Object.fromEntries(r.packages.map((p) => [p.bits, p]));
        assert.deepStrictEqual(Object.keys(packs).map(Number), [500, 1000, 2500, 5000, 10000, 25000], 'no pack below 500');
        const want = { 500: 599, 1000: 1149, 2500: 2799, 5000: 5499, 10000: 10549, 25000: 26349 };
        for (const [bits, cents] of Object.entries(want)) {
            const p = packs[bits];
            assert.strictEqual(p.price_cents, cents, `${bits} Vibes is $${(cents / 100).toFixed(2)}`);
            assert.strictEqual(p.total_cents, cents, `${bits}: nothing added at checkout`);
            assert.ok(!('paypal_total_cents' in p), `${bits}: PayPal at the same price`);
            assert.strictEqual(p.vibes, Number(bits), `${bits}: shown as whole Vibes`);
            assert.strictEqual(p.credit_cents, Number(bits), `${bits}: holds $${Number(bits) / 100} of credit`);
            assert.strictEqual(p.in_price_cents, cents - Number(bits), `${bits}: what else is in the price, as information`);
        }
        assert.deepStrictEqual(r.tips, { creator_receives_pct: 100, openvibe_keeps_pct: 0 }, 'creators keep every Vibe they are tipped');
        assert.strictEqual(r.processing_fee.pct, 0);
        assert.strictEqual(r.processing_fee.cents, 0);
        assert.ok(!r.paypal_fee, 'no PayPal fee');
        assert.strictEqual(r.subscription.streamer_share_pct, 95, 'memberships: the creator keeps 95 %');
        console.log('vibes-v2: whole Vibes, the six packs at their prices, nothing added, 100 % of tips, never expire');
    } finally {
        await t.close();
    }
})().catch((e) => { console.error(e); process.exit(1); });
