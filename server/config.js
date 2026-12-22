'use strict';

/**
 * OpenVibe.Billing configuration. Everything comes from the environment (.env in development,
 * /etc/openvibe/billing.env in production). loadConfig(env) is pure so tests build their own.
 *
 * Money rates are configuration, never constants in the code paths (ADR-012): every transaction
 * records the rates it was computed with in its metadata, so a later change of rates never
 * rewrites history.
 */
require('dotenv').config();

const int = (v, d) => { const n = parseInt(v, 10); return Number.isFinite(n) ? n : d; };
const num = (v, d) => { const n = Number(v); return v != null && v !== '' && Number.isFinite(n) ? n : d; };
const bool = (v, d = false) => (v == null || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const trim = (u) => String(u || '').replace(/\/+$/, '');

// Live's purchase price tiers (server/monetization/vibes.js BUCKS_PRICE_TIERS): USD per bit,
// bigger buys are cheaper. The spread over the value rate is platform revenue.
const DEFAULT_PRICE_TIERS = [
    { min: 25000, usd_per_bit: 0.0110 },
    { min: 10000, usd_per_bit: 0.0115 },
    { min: 5000, usd_per_bit: 0.0120 },
    { min: 2500, usd_per_bit: 0.0124 },
    { min: 1000, usd_per_bit: 0.0130 },
    { min: 500, usd_per_bit: 0.0140 },
    { min: 0, usd_per_bit: 0.0150 },
];

/** Vibes v2's packs as tiers: each pack's own price per Vibe, so 500 is $5.99, 1,000 $11.49 … 25,000 $263.49. */
const VIBES_V2_TIERS = Object.freeze([
    { min: 25000, usd_per_bit: 0.0105396 },
    { min: 10000, usd_per_bit: 0.010549 },
    { min: 5000, usd_per_bit: 0.010998 },
    { min: 2500, usd_per_bit: 0.011196 },
    { min: 1000, usd_per_bit: 0.01149 },
    { min: 0, usd_per_bit: 0.01198 },
]);
/** The packs a wallet offers (Vibes v2). */
const VIBES_V2_PACKS = Object.freeze([500, 1000, 2500, 5000, 10000, 25000]);

function parseTiers(raw) {
    if (!raw) return DEFAULT_PRICE_TIERS;
    const tiers = JSON.parse(raw);
    if (!Array.isArray(tiers) || !tiers.length) throw new Error('BILLING_PRICE_TIERS must be a non-empty JSON array');
    for (const t of tiers) {
        if (!Number.isInteger(t.min) || t.min < 0 || !(t.usd_per_bit > 0)) throw new Error('BILLING_PRICE_TIERS entries are { min: int >= 0, usd_per_bit: > 0 }');
    }
    return [...tiers].sort((a, b) => b.min - a.min);
}

// Canonical user subject ids (usr_ + ULID). Anything else in BILLING_STAFF_SUBJECTS is ignored
// (and reported at boot) — a typo must never widen access, and must not stop the money API.
const USER_SUBJECT_RE = /^usr_[0-9A-HJKMNP-TV-Z]{26}$/;
function parseStaff(raw) {
    const items = String(raw || '').split(',').map((s) => s.trim()).filter(Boolean);
    return { subjects: [...new Set(items.filter((s) => USER_SUBJECT_RE.test(s)))], invalid: items.filter((s) => !USER_SUBJECT_RE.test(s)) };
}

// Who keeps the money books (docs/live-cutover.md): 'live' while OpenVibe.Live is the ledger and
// receives the PowerChat webhook (Billing runs in shadow), 'billing' once the webhook points here.
// Anything else is refused at boot — a typo must not silently change what Billing announces.
const AUTHORITIES = ['live', 'billing'];
function parseAuthority(raw) {
    const v = String(raw == null || raw === '' ? 'live' : raw).trim().toLowerCase();
    if (!AUTHORITIES.includes(v)) throw new Error(`BILLING_AUTHORITY must be one of ${AUTHORITIES.join(', ')} (got "${raw}")`);
    return v;
}

function loadConfig(env = process.env) {
    const nodeEnv = env.NODE_ENV || 'development';
    const isProduction = nodeEnv === 'production';
    const port = int(env.PORT, 4600);
    const networkUrl = trim(env.OV_NETWORK_URL || 'https://openvibe.network');
    const baseUrl = trim(env.BASE_URL || (isProduction ? 'https://billing.openvibe.network' : `http://localhost:${port}`));
    const staff = parseStaff(env.BILLING_STAFF_SUBJECTS);
    return {
        nodeEnv,
        isProduction,
        port,
        host: env.HOST || '127.0.0.1',
        baseUrl,
        trustProxy: env.TRUST_PROXY != null ? Number(env.TRUST_PROXY) : 1,
        // PostgreSQL (ADR-035): DATABASE_URL serves (PgBouncer), DATABASE_DIRECT_URL migrates (owner).
        db: { url: env.DATABASE_URL || '', directUrl: env.DATABASE_DIRECT_URL || '' },
        valkey: { url: env.VALKEY_URL || '', prefix: env.VALKEY_PREFIX || 'ov:billing:' },
        // 'live' (default, shadow): EXTERNAL PowerChat tips are recorded but not announced, because
        // Live announces them from its own webhook. 'billing': they are announced as
        // billing.receipt.external (OpenVibe.Tips turns that into the chat line, alert and goal).
        authority: parseAuthority(env.BILLING_AUTHORITY),

        // Identity: service tokens are RS256 JWTs signed by OpenVibe.Network.
        network: {
            url: networkUrl,
            internalUrl: trim(env.OV_NETWORK_INTERNAL_URL || 'http://127.0.0.1:4000'),
            issuer: trim(env.OV_NETWORK_ISSUER || networkUrl),
            publicKey: env.OV_NETWORK_PUBLIC_KEY ? env.OV_NETWORK_PUBLIC_KEY.replace(/\\n/g, '\n') : null,
        },
        audience: env.BILLING_AUDIENCE || 'openvibe.billing',
        // Subject assertions (ADR-003, the 2026-11-06 amendment; plan H1): a money route that names
        // a person carries the person's own Network-signed assertion (X-OV-Subject-Assertion).
        // BILLING_REQUIRE_SUBJECT_ASSERTION=on refuses the old way (the service vouching for its
        // person) and turns the check on for every per-person route.
        subjectAssertion: {
            required: String(env.BILLING_REQUIRE_SUBJECT_ASSERTION || 'off').toLowerCase() === 'on',
        },
        // Per-person limits on /api/v1's money-creating routes (server/api/actor-limits.js, roadmap WS-R
        // task 4). minute/hour: a person's history reads; the money routes set tighter numbers there.
        // BILLING_LIMITS=off counts nobody (a rollback lever).
        actorLimits: {
            enabled: String(env.BILLING_LIMITS || 'on').toLowerCase() !== 'off',
            minute: Math.max(1, int(env.BILLING_LIMITS_MINUTE, 120)),
            hour: Math.max(1, int(env.BILLING_LIMITS_HOUR, 3000)),
        },
        oauth: {
            clientId: env.OV_OAUTH_CLIENT_ID || 'billing',
            clientSecret: env.OV_OAUTH_CLIENT_SECRET || '',
        },

        // The fair-fees schedule (the owner, 12-04: "$1 equals 1.00 Vibes … take a small cut, 5% from streamers …
        // undercut … transparent"): Vibes at par (100 Vibes for $1, shown as 1.00), the card processor's own fee added
        // at checkout as what it is, creators keep 95 % of tips and subscriptions. The policy page announces it from now
        // and it applies from `from` (BILLING_NEXT_RATES_FROM; 'off' keeps today's rates); each value can be set alone.
        // Vibes v2 (12-11 night, the owner; ~/Claude/Notes/plan-vibes-v2-1211.md, plan 1.10): 100 Vibes = $1 of credit,
        // shown as whole Vibes again (any price above par reads at scale 0, so 4.00 shows as 400; the ledger already
        // counts cents, so no balance changes); one all-in price per pack whatever way you pay (no card or PayPal fee
        // added at checkout: PayPal's terms, the card rules and the all-in price laws); creators keep 100 % of every tip,
        // 95 % of memberships; the smallest pack is 500 Vibes. Packs: 500 $5.99, 1,000 $11.49, 2,500 $27.99, 5,000
        // $54.99, 10,000 $105.49, 25,000 $263.49 (a tier per pack, so each pack is exactly its price).
        ratesNext: String(env.BILLING_NEXT_RATES_FROM || '2026-12-11T00:00:00Z').toLowerCase() === 'off' ? null : {
            from: Date.parse(String(env.BILLING_NEXT_RATES_FROM || '2026-12-11T00:00:00Z')),
            priceTiers: env.BILLING_NEXT_PRICE_TIERS ? parseTiers(env.BILLING_NEXT_PRICE_TIERS) : VIBES_V2_TIERS,
            minPurchaseBits: int(env.BILLING_NEXT_MIN_PURCHASE_BITS, 500),
            subSharePct: num(env.BILLING_NEXT_SUB_SHARE_PCT, 95),
            creatorFeePct: num(env.BILLING_NEXT_CREATOR_FEE_PCT, 0),
            processingFeePct: num(env.BILLING_NEXT_PROCESSING_FEE_PCT, 0),
            processingFeeFixedCents: int(env.BILLING_NEXT_PROCESSING_FEE_CENTS, 0),
            paypalFeePct: num(env.BILLING_NEXT_PAYPAL_FEE_PCT, 0),
            paypalFeeFixedCents: int(env.BILLING_NEXT_PAYPAL_FEE_CENTS, 0),
            paypalRoundCents: int(env.BILLING_NEXT_PAYPAL_ROUND_CENTS, 1),
            paypalPromoFirst: Math.max(0, int(env.BILLING_NEXT_PAYPAL_PROMO_FIRST, 0)),
        },

        // Money rates (Live's current values are the defaults).
        rates: {
            bitsPerUsd: int(env.BILLING_BITS_PER_USD, 100),               // value rate (Live bucks_per_usd)
            priceTiers: parseTiers(env.BILLING_PRICE_TIERS),                // purchase price tiers
            minPurchaseBits: int(env.BILLING_MIN_PURCHASE_BITS, 100),
            maxBits: int(env.BILLING_MAX_BITS, 10_000_000),
            subPriceCents: int(env.BILLING_SUB_PRICE_CENTS, 500),
            // Creator-priced subscription tiers (ops/tiers.js): the bounds a creator's monthly price must stay within,
            // and how many tiers one creator may sell. Tier 1 without a price keeps subPriceCents.
            tierMinCents: int(env.BILLING_TIER_MIN_CENTS, 100),
            tierMaxCents: int(env.BILLING_TIER_MAX_CENTS, 50_000),
            maxTiers: Math.min(10, Math.max(1, int(env.BILLING_MAX_TIERS, 10))),
            subSharePct: num(env.BILLING_SUB_SHARE_PCT, 70),                // streamer share of a sub
            creatorFeePct: num(env.BILLING_CREATOR_FEE_PCT, 0),             // what OpenVibe keeps of a tip
            processingFeePct: num(env.BILLING_PROCESSING_FEE_PCT, 0),       // the card processor's fee, added at checkout
            processingFeeFixedCents: int(env.BILLING_PROCESSING_FEE_CENTS, 0),
            paypalFeePct: num(env.BILLING_PAYPAL_FEE_PCT, 0),              // PayPal's own fee, when it differs from a card's
            paypalFeeFixedCents: int(env.BILLING_PAYPAL_FEE_CENTS, 0),
            paypalRoundCents: int(env.BILLING_PAYPAL_ROUND_CENTS, 1),       // the fan's PayPal total rounded up to this step
            // The first N people who pay with PayPal pay no fee on their first purchase (the owner, 12-07: "first 10 people
            // to use it get a promotion where there is no additional fees … so we break even"); 0 = no promotion.
            paypalPromoFirst: Math.max(0, int(env.BILLING_PAYPAL_PROMO_FIRST, 10)),
            siteRouteFeePct: num(env.BILLING_SITE_ROUTE_FEE_PCT, 10),       // PowerChat site-route fee
            subPeriodDays: int(env.BILLING_SUB_PERIOD_DAYS, 31),
            minCashoutBits: int(env.BILLING_MIN_CASHOUT_BITS, 500),
            escrowDays: num(env.BILLING_ESCROW_DAYS, 14),
            stripeGraceDays: num(env.BILLING_STRIPE_GRACE_DAYS, 3),
            // A failed credit renewal stays past_due (retried by the sweep) this many days past the period end;
            // 0 = end it at once (renewal_insufficient_credit).
            renewalGraceDays: Math.max(0, num(env.BILLING_RENEWAL_GRACE_DAYS, 3)),
        },

        // Provider adapters: each is enabled only when its secrets are set.
        providers: {
            powerchat: {
                webhookSecret: env.POWERCHAT_WEBHOOK_SECRET || '',
                siteUsername: String(env.POWERCHAT_SITE_USERNAME || '').trim().toLowerCase(),
                allowTest: bool(env.POWERCHAT_ALLOW_TEST_FULFILLMENT),
                maxSkewMs: int(env.POWERCHAT_MAX_SKEW_MS, 15 * 60 * 1000),
            },
            stripe: {
                // The environment's values; the owner's billing.cards namespace wins when set (config-store.js stripeSettings).
                secretKey: env.STRIPE_SECRET_KEY || '',
                publishableKey: env.STRIPE_PUBLISHABLE_KEY || '',
                webhookSecret: env.STRIPE_WEBHOOK_SECRET || '',
                apiBase: trim(env.STRIPE_API_BASE || 'https://api.stripe.com/v1'),
                toleranceSec: int(env.STRIPE_TOLERANCE_SEC, 300),
            },
            paypal: {
                clientId: env.PAYPAL_CLIENT_ID || '',
                clientSecret: env.PAYPAL_CLIENT_SECRET || '',
                webhookId: env.PAYPAL_WEBHOOK_ID || '',
                apiBase: trim(env.PAYPAL_API_BASE || (env.PAYPAL_MODE === 'live' ? 'https://api-m.paypal.com' : 'https://api-m.sandbox.paypal.com')),
            },
            nowpayments: {
                apiKey: env.NOWPAYMENTS_API_KEY || '',
                ipnSecret: env.NOWPAYMENTS_IPN_SECRET || '',
                apiBase: trim(env.NOWPAYMENTS_API_BASE || 'https://api.nowpayments.io/v1'),
            },
        },

        // Durable events: the SDK relay runs when EVENTS_URL and the OAuth client secret are set.
        events: {
            url: trim(env.EVENTS_URL || ''),
            intervalMs: int(env.EVENTS_RELAY_INTERVAL_MS, 2000),
            // Signing secret of Billing's own subscriptions (account export and deletion, server/account-data.js);
            // comma-separated so a rotation can accept the old and the new value.
            webhookSecrets: String(env.BILLING_EVENTS_SECRET || '').split(',').map((v) => v.trim()).filter(Boolean),
        },
        jobs: {
            enabled: env.BILLING_JOBS !== 'off',
            sweepIntervalMs: int(env.BILLING_SWEEP_INTERVAL_MS, 60 * 60 * 1000),
            webhookRetryMs: int(env.BILLING_WEBHOOK_RETRY_MS, 60 * 1000),
            // Vibes Pay app webhooks (D12): due deliveries from vibes_webhook_outbox, retried with backoff.
            vibesWebhookIntervalMs: Math.max(0, int(env.BILLING_VIBES_WEBHOOK_INTERVAL_MS, 5000)),
            // Scheduled reconciliation (0 turns it off): stored like any other run; passing scheduled
            // runs older than reconcileKeepDays are pruned, failed ones are kept.
            reconcileIntervalMs: int(env.BILLING_RECONCILE_INTERVAL_MS, 60 * 60 * 1000),
            reconcileKeepDays: int(env.BILLING_RECONCILE_KEEP_DAYS, 30),
            // Usage rating (ops/rating.js): off by default (0); BILLING_RATING_BATCH readings per pass.
            ratingIntervalMs: int(env.BILLING_RATING_INTERVAL_MS, 0),
            ratingBatch: Math.max(1, Math.min(5000, int(env.BILLING_RATING_BATCH, 500))),
        },
        rating: {
            // Reviewed rate cards (platform.rate-card@1): a JSON array, inline or a file path; loaded only by
            // scripts/load-rate-cards.js, never by the service itself.
            cards: env.OV_RATE_CARDS || '',
            // A reading the balance or a hard budget refused is tried again this long after.
            retryMs: Math.max(60_000, int(env.BILLING_RATING_RETRY_MS, 60 * 60 * 1000)),
        },
        reconcile: {
            // A provider receipt still unprocessed this long after it arrived (economy not frozen)
            // fails reconciliation: the provider was paid and the ledger does not show it yet.
            staleReceiptMin: int(env.BILLING_RECONCILE_STALE_RECEIPT_MIN, 60),
        },
        liveUrl: String(env.LIVE_URL || 'https://openvibe.live').replace(/\/+$/, ''),
        inventoryUrl: String(env.INVENTORY_URL || 'https://inventory.openvibe.network').replace(/\/+$/, ''),
        // The quest catalog names a quest in an OpenCoins reason (billing.money-reason@1); public, cached.
        quests: { url: String(env.QUESTS_URL || 'https://openvibe.quest').replace(/\/+$/, '') },

        credits: {
            // AI Exchange D2/D12: high-precision Balance ledger. Off by default; no inference money moves without it.
            enabled: bool(env.BILLING_CREDITS),
            // Synthetic inference credit grants, for development and integration tests only.
            sandbox: bool(env.BILLING_CREDITS_SANDBOX),
            // Default hold lease duration in seconds; extended holds get at least one extra minute.
            leaseSeconds: Math.max(1, Math.min(86400, int(env.BILLING_INFERENCE_LEASE_SECONDS, 300))),
            // Background sweeper interval for expired holds (0 = off, default off until the subledger is enabled).
            sweepIntervalMs: int(env.BILLING_INFERENCE_SWEEP_MS, 0),
            // D13: a person's metered calls are held from their Vibes (ops/credits.js, the float). On unless set to 0.
            vibesFloat: env.BILLING_VIBES_FLOAT !== '0',
            // A membership's AI credit (ops/memberships.js grants it): pays holds first. On unless set to 0.
            memberCredit: env.BILLING_MEMBER_AI_CREDIT !== '0',
            // The credit a paid period brings, nano-USD (plan-memberships-1208.md: Plus $2.50, Pro $6).
            memberCreditNano: { plus: String(env.BILLING_MEMBER_AI_PLUS_NANO || '2500000000'), pro: String(env.BILLING_MEMBER_AI_PRO_NANO || '6000000000') },
            // A GPU rent is charged at most its cost plus the person's ai.gpu margin (ops/credits.js gpuCeiling). Off by
            // default until OpenVibe.AI records the charge Billing's receipt confirms instead of the one it asked for.
            gpuMarginCap: bool(env.BILLING_GPU_MARGIN_CAP),
        },

        // More restream places (ops/restream-places.js; the owner's 12-07 §9). Off by default: nothing is sold until it
        // is on and the owner's price-book row 'restream.places' exists. places: what one plan brings (Live caps a slot
        // at 10 destinations, so 10 is every destination).
        restreamPlaces: {
            enabled: bool(env.BILLING_RESTREAM_PLACES),
            places: Math.max(1, Math.min(10, int(env.BILLING_RESTREAM_PLACES_COUNT, 10))),
        },

        // D12 `billing.vibes`: Vibes Pay limits and Get Vibes with Balance. The defaults are closed; the store in
        // server/config-store.js applies the owner's values live, with these env names as x-env pins.
        vibes: {
            pay: bool(env.BILLING_VIBES_PAY),
            maxChargeVibes: Math.max(0, int(env.BILLING_VIBES_MAX_CHARGE, 0)),
            dailyAppSpendVibesPerPerson: Math.max(0, int(env.BILLING_VIBES_DAILY_APP_SPEND, 0)),
            fromBalance: bool(env.BILLING_VIBES_FROM_BALANCE),
            // D12 step 4: the pay sheet lives on openvibe.network; a charge's expires_at is this far after creation.
            payBaseUrl: trim(env.BILLING_VIBES_PAY_BASE_URL || 'https://openvibe.network'),
            chargeTtlSeconds: Math.max(1, Math.min(86_400, int(env.BILLING_VIBES_CHARGE_TTL_SECONDS, 1800))),
            // Test grants and sandbox charges (like BILLING_CREDITS_SANDBOX): off by default, worth nothing.
            sandbox: bool(env.BILLING_VIBES_SANDBOX),
            // Development only: let a webhook point at a private address. Production always applies the egress guard.
            allowPrivateWebhooks: bool(env.BILLING_VIBES_ALLOW_PRIVATE_WEBHOOKS),
        },

        // Staff console (server/console): Network SSO (authorization code + PKCE S256, OAuth
        // client `billing`), only for Network admins listed in BILLING_STAFF_SUBJECTS.
        console: {
            staffSubjects: staff.subjects,
            invalidStaffSubjects: staff.invalid,
            // Signs the sign-in flow cookie and keys the IP hashes in staff_audit. Required in
            // production (the console answers 503 without it); tests/dev get an ephemeral one.
            sessionSecret: env.BILLING_SESSION_SECRET || '',
            sessionTtlMin: Math.max(5, Math.min(12 * 60, int(env.BILLING_SESSION_TTL_MIN, 60))),
            redirectUri: `${baseUrl}/auth/callback`,
            // Secure cookies whenever the console is served over https (always in production).
            cookieSecure: baseUrl.startsWith('https://'),
            // Audience a Network user token must carry (Network user tokens are not minted for
            // openvibe.billing; the Network's own audience is always present).
            ssoAudience: env.BILLING_SSO_AUDIENCE || 'openvibe.network',
            // Staff also hold this capability of the contracts staff map (owner-only: money, ADR-012).
            staffCapability: 'staff.money.cashouts',
        },
    };
}

module.exports = { VIBES_V2_TIERS, VIBES_V2_PACKS, loadConfig, DEFAULT_PRICE_TIERS, USER_SUBJECT_RE, AUTHORITIES };
