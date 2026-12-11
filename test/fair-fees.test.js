'use strict';
// The fair-fees schedule (the owner, 12-04: "$1 equals 1.00 Vibes … take a small cut, 5% from streamers … undercut …
// transparent"): announced on the policy page before its day, then in force: 100 Vibes cost $1.00, the card processor's
// own fee is added at checkout and named, creators keep 95 % of a tip (OpenVibe 5 %) and of a subscription, a refunded
// tip gives the fee back in proportion, and the books still balance.
const assert = require('assert');
const { boot, fund, check, done } = require('./helpers/app');
const { createSchedule } = require('../server/rates');
// The 12-04 fair-fees schedule (par, a 5 % tip cut, the card and PayPal fees at checkout), set explicitly: Vibes v2
// (12-11) made the defaults fee-free; these mechanisms stay and are tested as configured.
const FAIR_FEES = { BILLING_NEXT_PRICE_TIERS: '[{"min":0,"usd_per_bit":0.01}]', BILLING_NEXT_MIN_PURCHASE_BITS: '100', BILLING_NEXT_CREATOR_FEE_PCT: '5',
    BILLING_NEXT_PROCESSING_FEE_PCT: '2.9', BILLING_NEXT_PROCESSING_FEE_CENTS: '30', BILLING_NEXT_PAYPAL_FEE_PCT: '3.49', BILLING_NEXT_PAYPAL_FEE_CENTS: '49',
    BILLING_NEXT_PAYPAL_ROUND_CENTS: '5' };

(async () => {
    await check('a scheduled change applies at its moment, without a restart', async () => {
        let now = Date.parse('2026-12-10T23:59:59Z');
        const r = createSchedule({ bitsPerUsd: 100, priceTiers: [{ min: 0, usd_per_bit: 0.015 }], subSharePct: 70 }, { from: Date.parse('2026-12-11T00:00:00Z'), priceTiers: [{ min: 0, usd_per_bit: 0.01 }], subSharePct: 95, creatorFeePct: 5, processingFeePct: 2.9, processingFeeFixedCents: 30 }, () => now);
        assert.deepStrictEqual([r.priceCents(1000), r.subSharePct, r.creatorFeeBits(1000), r.processingFeeCents(1000)], [1500, 70, 0, 0]);
        assert.ok(r.schedule.next, 'announced');
        now += 1000;
        assert.deepStrictEqual([r.priceCents(1000), r.subSharePct, r.creatorFeeBits(1000), r.processingFeeCents(1000)], [1000, 95, 50, 59]);
        assert.strictEqual(r.schedule.next, null);
        assert.strictEqual(r.creatorFeeBits(1), 0, 'a one-Vibe tip is never all fee');
        assert.strictEqual(r.snapshot().creator_fee_pct, 5, 'each transaction records the rates it was made at');
    });

    // Before the day: the policy page announces it beside today's numbers.
    const before = await boot({ env: { ...FAIR_FEES, BILLING_NEXT_RATES_FROM: '2099-01-01T00:00:00Z' } });
    try {
        await check('before its day: today\'s rates apply, and the policy page announces the change with its date', async () => {
            const j = await (await fetch(`${before.base}/policy.json`)).json();
            assert.deepStrictEqual([j.tips.creator_receives_pct, j.subscription.creator_share_pct, j.next.from], [100, 70, '2099-01-01T00:00:00.000Z']);
            assert.deepStrictEqual([j.next.tips.creator_receives_pct, j.next.subscription.creator_share_pct, j.next.purchase.tiers.map((x) => x.price_per_100_cents), j.next.purchase.processing_fee], [95, 95, [100], { pct: 2.9, cents: 30 }]);
            const html = await (await fetch(`${before.base}/policy`)).text();
            assert.match(html, /Changing on Thu, 01 Jan 2099: one simple rate/);
            assert.match(html, /100 Vibes cost \$1\.00<\/strong>, shown as 1\.00 Vibes/);
            assert.match(html, /Creators keep <strong>95%<\/strong> of tips; OpenVibe keeps 5%/);
            assert.match(html, /the creator receives all of them/, 'today\'s tip rule still stands');
            const { offers } = require('../server/ops/wallet-checkout');
            const o = offers(before.ctx, before.app.locals.adapters || {}).vibes;
            assert.deepStrictEqual([o.scale, o.creator_receives_pct, o.processing_fee, o.next.from, o.next.creator_receives_pct, o.next.processing_fee, o.next.price_tiers],
                [0, 100, { pct: 0, cents: 0 }, '2099-01-01T00:00:00.000Z', 95, { pct: 2.9, cents: 30 }, [{ min: 0, usd_per_bit: 0.01 }]], 'the wallet offer announces the change');
            const rates = await (await fetch(`${before.base}/api/v1/rates`)).json();
            assert.deepStrictEqual([rates.tips.creator_receives_pct, rates.next.from, rates.next.tips.creator_receives_pct, rates.next.subscription.streamer_share_pct], [100, '2099-01-01T00:00:00.000Z', 95, 95], 'the rates the UI shows carry the change to come');
        });
    } finally { await before.close(); }

    // From the day on.
    const t = await boot({ env: { ...FAIR_FEES, BILLING_NEXT_RATES_FROM: '2020-01-01T00:00:00Z', BILLING_AUTHORITY: 'billing', BILLING_PAYPAL_PROMO_FIRST: '0' } });
    try {
        const fan = t.user(9101, 'fan');
        const creator = t.user(9102, 'creator');
        await check('with PayPal the fan pays PayPal\'s own fee, the total rounded up to 5 cents (the owner, 12-07)', async () => {
            // 3.49 % + $0.49: $1 → $1.5249 → $1.55, $5 → $5.6645 → $5.70, $10 → $10.839 → $10.85, $20 → $21.188 → $21.20
            // The price is set when the intent is made (the route then asks PayPal for an order, not called here)
            const intents = require('../server/ops/intents');
            const got = [];
            for (const bits of [100, 500, 1000, 2000]) {
                const i = await intents.create(t.ctx, { provider: 'paypal', kind: 'purchase', subject: fan, bits });
                got.push([i.amount_cents, i.fee_cents]);
            }
            assert.deepStrictEqual(got, [[155, 55], [570, 70], [1085, 85], [2120, 120]]);
            const card = await t.call('POST', '/api/v1/intents', { body: { provider: 'powerchat', kind: 'purchase', subject: fan, bits: 500 } });
            assert.strictEqual((card.json.intent || card.json).fee_cents, 45, 'a card keeps the card fee (2.9 % + $0.30, no rounding)');
            const rates = await (await fetch(`${t.base}/api/v1/rates`)).json();
            assert.deepStrictEqual(rates.paypal_fee, { pct: 3.49, cents: 49, total_rounded_up_to_cents: 5 });
            const html = await (await fetch(`${t.base}/policy`)).text();
            assert.match(html, /Paying with PayPal costs more, so PayPal's own fee is added instead: 3\.49% \+ \$0\.49, with the total rounded up to the next 5¢/);
            assert.match(html, /those few cents stay with OpenVibe/);
        });
                await check('a purchase: 1,000 Vibes cost $10.00, and the card fee ($0.59) is added and named', async () => {
            const r = await t.call('POST', '/api/v1/intents', { body: { provider: 'powerchat', kind: 'purchase', subject: fan, bits: 1000 } });
            assert.strictEqual(r.status, 201, r.text);
            const i = r.json.intent || r.json;
            assert.deepStrictEqual([i.amount_cents, i.fee_cents, i.bits], [1059, 59, 1000]);
            const rates = await (await fetch(`${t.base}/api/v1/rates`)).json();
            assert.deepStrictEqual(rates.packages.find((p) => p.bits === 1000), { bits: 1000, vibes: 10, price_cents: 1000, credit_cents: 1000, in_price_cents: 0, processing_fee_cents: 59, total_cents: 1059, paypal_fee_cents: 85, paypal_total_cents: 1085 });
            assert.deepStrictEqual([rates.tips.creator_receives_pct, rates.processing_fee], [95, { pct: 2.9, cents: 30 }]);
            assert.ok(!rates.next);
            const j = await (await fetch(`${t.base}/policy.json`)).json();
            assert.ok(!j.next, 'nothing left to announce');
            assert.deepStrictEqual([j.purchase.tiers.map((x) => [x.price_per_100_cents, x.openvibe_keeps_pct]), j.tips.creator_receives_pct], [[[100, 0]], 95]);
        });
        let tip;
        await check('a tip of 1.00 Vibes: the creator gets 0.95, OpenVibe 0.05, and the books balance', async () => {
            await fund(t, fan.id, 1000);
            const r = await t.call('POST', '/api/v1/transfers', { body: { from: fan, to: creator, amount: 100, kind: 'tip' } });
            assert.strictEqual(r.status, 201, r.text);
            tip = r.json.transaction || r.json;
            const fb = await t.balances(fan.id);
            const cb = await t.balances(creator.id);
            assert.deepStrictEqual([fb.credit, cb.payable], [900, 95]);
            const meta = (await t.db.prepare('SELECT metadata FROM transactions WHERE id = ?').get(tip.id)).metadata;
            const m = typeof meta === 'string' ? JSON.parse(meta) : meta;
            assert.deepStrictEqual([m.amount_bits, m.fee_bits, m.creator_bits, m.rates.creator_fee_pct], [100, 5, 95, 5]);
            await t.assertReconciled('after a tip with a fee');
        });
        await check('a refunded tip gives the fee back in proportion', async () => {
            const r = await t.call('POST', `/api/v1/transfers/${tip.id}/refund`, { body: { amount: 60, reason: 'never played' } });
            assert.strictEqual(r.status, 201, r.text);
            const fb = await t.balances(fan.id);
            const cb = await t.balances(creator.id);
            assert.deepStrictEqual([fb.credit, cb.payable], [960, 38], 'the fan gets 60 back; the creator returns 57, OpenVibe 3');
            await t.assertReconciled('after a partial refund');
        });
        await check('the wallet: Vibes read as dollars (scale 2), the card fee is named, nothing left to announce', async () => {
            const { offers } = require('../server/ops/wallet-checkout');
            const o = offers(t.ctx, t.app.locals.adapters || {}).vibes;
            assert.deepStrictEqual([o.scale, o.processing_fee, o.creator_receives_pct, o.next], [2, { pct: 2.9, cents: 30 }, 95, undefined]);
            assert.strictEqual(t.ctx.rates.vibesScale, 2);
            const me = await fetch(`${t.base}/api/me/vibes`, { headers: { Authorization: `Bearer ${t.network.signUser({ subject_id: fan.id, username: 'fan' })}` } });
            assert.strictEqual(me.status, 200);
            assert.strictEqual((await me.json()).scale, 2, 'the menu\'s Vibes line reads the same scale');
            assert.strictEqual((await t.balances(fan.id)).scale, 2, 'a service (Live) reads the scale with the balance');
            const rates = await fetch(`${t.base}/api/v1/rates`);
            assert.strictEqual((await rates.json()).vibes_scale, 2, 'and with the public rates');
        });
        await check('a subscription: the creator keeps 95 %', async () => {
            assert.strictEqual(t.ctx.rates.subShareBits(499), 474);
        });
    } finally { await t.close(); }
    done();
})();
