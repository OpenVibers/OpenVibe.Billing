'use strict';
// The PayPal promotion (the owner, 12-07: "first 10 people to use it get a promotion where there is no additional fees"):
// the first 10 people who pay with PayPal pay no fee on their first purchase; a place is used once that purchase settles;
// the 11th person, and a person's second PayPal purchase, pay PayPal's fee rounded up to 5 cents. The wallet offer tells
// each person whether it applies to them and how many places are left.
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const intents = require('../server/ops/intents');

(async () => {
    const t = await boot({ env: { BILLING_NEXT_RATES_FROM: '2020-01-01T00:00:00Z', BILLING_AUTHORITY: 'billing' } });
    try {
        await check('the first ten pay no fee on their first PayPal purchase, then the fee applies', async () => {
            const people = Array.from({ length: 11 }, (_, i) => t.user(9300 + i, `p${i}`));
            let promo = await intents.paypalPromo(t.ctx, people[0]);
            assert.deepStrictEqual(promo, { first: 10, left: 10, applies: true });
            let i = 0;
            while (i < 10) {
                const it = await intents.create(t.ctx, { provider: 'paypal', kind: 'purchase', subject: people[i], bits: 500 });
                assert.deepStrictEqual([it.amount_cents, it.fee_cents], [500, 0], `person ${i + 1} pays no fee`);
                assert.strictEqual(it.metadata.promo, intents.PAYPAL_PROMO);
                await intents.setStatus(t.ctx, it.id, 'settled');   // settled (the ledger entry itself is not part of this rule)
                i += 1;
            }
            const again = await intents.create(t.ctx, { provider: 'paypal', kind: 'purchase', subject: people[0], bits: 500 });
            assert.deepStrictEqual([again.amount_cents, again.fee_cents], [570, 70], 'a second purchase pays the fee');
            promo = await intents.paypalPromo(t.ctx, people[10]);
            assert.deepStrictEqual(promo, { first: 10, left: 0, applies: false }, 'all ten places used');
            const eleventh = await intents.create(t.ctx, { provider: 'paypal', kind: 'purchase', subject: people[10], bits: 500 });
            assert.deepStrictEqual([eleventh.amount_cents, eleventh.fee_cents], [570, 70], 'the eleventh pays the fee');
            const card = await intents.create(t.ctx, { provider: 'powerchat', kind: 'purchase', subject: people[10], bits: 500 });
            assert.strictEqual(card.fee_cents, 45, 'a card is not part of the promotion');
        });
        await check('an unfinished purchase does not use a place', async () => {
            const t2 = await boot({ env: { BILLING_NEXT_RATES_FROM: '2020-01-01T00:00:00Z', BILLING_AUTHORITY: 'billing' } });
            try {
                const a = t2.user(9400, 'a');
                await intents.create(t2.ctx, { provider: 'paypal', kind: 'purchase', subject: a, bits: 100 });
                assert.deepStrictEqual(await intents.paypalPromo(t2.ctx, a), { first: 10, left: 10, applies: true });
            } finally { await t2.close(); }
        });
    } finally { await t.close(); }
    done();
})();
