'use strict';

/**
 * Money arithmetic, from configured rates (config.rates). Every helper is integer-in,
 * integer-out; nothing here rounds twice.
 *
 *   value rate   bitsPerUsd bits = $1 of creator value (Live: 100, so 1 bit = 1 cent)
 *   price tiers  what a viewer pays per bit when buying (Live's volume discounts)
 */
function createRates(r) {
    const tiers = [...r.priceTiers].sort((a, b) => b.min - a.min);

    /** Creator/cashout value of `bits`, in USD cents. */
    const valueCents = (bits) => Math.round((bits * 100) / r.bitsPerUsd);
    /** Bits worth `cents` at the value rate (income converted into bits, e.g. a sub share). */
    const bitsForValueCents = (cents) => Math.max(0, Math.round((cents * r.bitsPerUsd) / 100));

    /** Purchase price (cents) of `bits` under the tiers. */
    function priceCents(bits) {
        const tier = tiers.find((t) => bits >= t.min) || tiers[tiers.length - 1];
        return Math.round(bits * tier.usd_per_bit * 100);
    }

    /** The most bits `cents` buys under the tiers (0 when too little). */
    function bitsForPriceCents(cents) {
        let best = 0;
        for (const t of tiers) {
            const b = Math.floor((cents + 1e-9) / (t.usd_per_bit * 100));
            if (b >= t.min && b > best && priceCents(b) <= cents) best = b;
        }
        return best;
    }

    /** The card processor's fee on a purchase of `cents`, added at checkout and named there (0 when none is set). */
    const cardFeeCents = (cents) => (cents > 0 && (r.processingFeePct > 0 || r.processingFeeFixedCents > 0) ? Math.round((cents * (r.processingFeePct || 0)) / 100 + (r.processingFeeFixedCents || 0)) : 0);
    /** PayPal's own fee when one is set (it costs more than a card), the fan's total rounded UP to paypalRoundCents. */
    const paypalFeeCents = (cents) => {
        if (!(cents > 0) || !(r.paypalFeePct > 0 || r.paypalFeeFixedCents > 0)) return cardFeeCents(cents);
        const raw = (cents * (r.paypalFeePct || 0)) / 100 + (r.paypalFeeFixedCents || 0);
        const step = Math.max(1, Math.round(r.paypalRoundCents || 1));
        return Math.ceil((cents + raw - 1e-9) / step) * step - cents;
    };
    /** The processor's fee on a purchase of `cents` through `provider` (a card's by default), added at checkout. */
    const processingFeeCents = (cents, provider) => (String(provider || '').toLowerCase() === 'paypal' ? paypalFeeCents(cents) : cardFeeCents(cents));
    /** What OpenVibe keeps of a tip of `bits` (rounded; never the whole tip). */
    const creatorFeeBits = (bits) => (r.creatorFeePct > 0 ? Math.min(Math.max(0, bits - 1), Math.round((bits * r.creatorFeePct) / 100)) : 0);

    /** Subscription split: the creator's share (bits) of a base price (cents). */
    const subShareBits = (baseCents) => bitsForValueCents(Math.floor((baseCents * r.subSharePct) / 100));
    const siteFeeCents = (baseCents) => Math.round((baseCents * r.siteRouteFeePct) / 100);

    /** Snapshot recorded on each transaction. */
    const snapshot = (extra = {}) => ({ bits_per_usd: r.bitsPerUsd, ...(r.creatorFeePct ? { creator_fee_pct: r.creatorFeePct } : {}), ...(r.processingFeePct || r.processingFeeFixedCents ? { processing_fee_pct: r.processingFeePct, processing_fee_cents: r.processingFeeFixedCents } : {}), ...extra });

    // At par (one price, a dollar per bitsPerUsd), Vibes read as dollars: 400 of them show as 4.00 (scale 2).
    const par = r.priceTiers.length === 1 && Math.abs(r.priceTiers[0].usd_per_bit - 1 / r.bitsPerUsd) < 1e-9;
    return { ...r, vibesScale: par && r.bitsPerUsd === 100 ? 2 : 0, creatorFeePct: r.creatorFeePct || 0, processingFeePct: r.processingFeePct || 0, processingFeeFixedCents: r.processingFeeFixedCents || 0,
        paypalFeePct: r.paypalFeePct || 0, paypalFeeFixedCents: r.paypalFeeFixedCents || 0, paypalRoundCents: r.paypalRoundCents || 1, paypalFeeCents,
        paypalPromoFirst: r.paypalPromoFirst || 0,
        valueCents, bitsForValueCents, priceCents, bitsForPriceCents, subShareBits, siteFeeCents, processingFeeCents, creatorFeeBits, snapshot };
}

/**
 * Today's rates, and a scheduled change: `rates` until `next.from`, then `rates` with `next`'s values over them. The
 * returned object reads `now()` on every property access, so a change applies at its moment without a restart, and
 * every transaction records (snapshot) the rates it was made at.
 */
function createSchedule(base, next = null, now = () => Date.now()) {
    const current = createRates(base);
    if (!next || !Number.isFinite(next.from)) return Object.assign(current, { schedule: { next: null } });
    const { from, ...over } = next;
    const later = createRates({ ...base, ...over });
    const pick = () => (now() >= from ? later : current);
    return new Proxy({}, {
        get(_t, k) {
            if (k === 'schedule') return { from, next: now() >= from ? null : later, current: pick() };
            return pick()[k];
        },
        has(_t, k) { return k in pick(); },
        ownKeys() { return Reflect.ownKeys(pick()); },
        getOwnPropertyDescriptor(_t, k) { const v = pick()[k]; return v === undefined ? undefined : { value: v, enumerable: true, configurable: true, writable: false }; },
    });
}

module.exports = { createRates, createSchedule };
