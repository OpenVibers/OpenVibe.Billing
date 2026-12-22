-- phase: expand
-- More restream places (the owner's decision of 2026-12-07 §9: two places free, more for a monthly price; design
-- plan-restream-tiers-1208.md step 3). A platform subscription paid in Vibes into OpenVibe's revenue (never a
-- creator's), each period an entitlement of kind 'restream_places' (scope = the places it brings) that OpenVibe.Live
-- reads with billing.entitlement.check, as it reads a membership's places.
-- No price row here: the product cannot be bought until the owner adds the price-book row 'restream.places' (unit month;
-- a row in another unit is no price for it)
-- and turns BILLING_RESTREAM_PLACES on. Until then a quote says why and a purchase answers 503 billing.plan_unavailable.
CREATE TABLE restream_place_plans (
    id text COLLATE "C" PRIMARY KEY,                 -- rsp_<ULID>
    subject text COLLATE "C" NOT NULL,
    places integer NOT NULL CHECK (places > 0),      -- what it brings, kept for the plan's life
    status text COLLATE "C" NOT NULL CHECK (status IN ('active', 'cancelled', 'expired')),
    auto_renew boolean NOT NULL DEFAULT true,
    period_start text COLLATE "C" NOT NULL,
    period_end text COLLATE "C" NOT NULL,
    price_cents integer NOT NULL CHECK (price_cents >= 0),  -- the monthly price the person approved: the most a renewal charges
    last_txn text COLLATE "C" REFERENCES transactions (id),
    cancelled_at text COLLATE "C",
    created_at text COLLATE "C" NOT NULL,
    updated_at text COLLATE "C" NOT NULL
);
-- One open plan a person.
CREATE UNIQUE INDEX restream_place_plans_one_open ON restream_place_plans (subject) WHERE status IN ('active', 'cancelled');
CREATE INDEX restream_place_plans_renewal ON restream_place_plans (period_end) WHERE status IN ('active', 'cancelled');
