-- phase: expand
-- Memberships (the owner's decision of 2026-12-07 §10; design ~/Claude/Notes/plan-memberships-1208.md): Plus $4.99 and
-- Pro $10 a month, paid in Vibes into OpenVibe's revenue (never a creator's), each period an entitlement of kind
-- 'membership' (scope = the plan) that every service reads with billing.entitlement.check. The prices are price-book
-- rows, so they are public and locked like every price (the prices when you joined are the most you pay).
CREATE TABLE memberships (
    id text COLLATE "C" PRIMARY KEY,                 -- mbr_<ULID>
    subject text COLLATE "C" NOT NULL,
    plan text COLLATE "C" NOT NULL CHECK (plan IN ('plus', 'pro')),
    status text COLLATE "C" NOT NULL CHECK (status IN ('active', 'cancelled', 'expired')),
    auto_renew boolean NOT NULL DEFAULT true,
    period_start text COLLATE "C" NOT NULL,
    period_end text COLLATE "C" NOT NULL,
    price_cents integer NOT NULL CHECK (price_cents >= 0),
    last_txn text COLLATE "C" REFERENCES transactions (id),
    cancelled_at text COLLATE "C",
    created_at text COLLATE "C" NOT NULL,
    updated_at text COLLATE "C" NOT NULL
);
-- One membership a person at a time (a change of plan ends one and starts the other).
CREATE UNIQUE INDEX memberships_one_open ON memberships (subject) WHERE status IN ('active', 'cancelled');
CREATE INDEX memberships_renewal ON memberships (period_end) WHERE status = 'active' AND auto_renew;

INSERT INTO price_book (item, kind, unit, value, effective_from, note, created_at, created_by) VALUES
    ('membership.plus', 'unit_price_nano', 'month', 4990000000, '2026-12-08T00:00:00.000Z', 'Plus: 100 GB of storage, restream to 5 places, your look, AI credit every month, a short name and your own address.', '2026-12-08T00:00:00.000Z', 'owner'),
    ('membership.pro', 'unit_price_nano', 'month', 10000000000, '2026-12-08T00:00:00.000Z', 'Pro: everything in Plus, more storage and AI, every restream place, global emotes, up to 10 own addresses.', '2026-12-08T00:00:00.000Z', 'owner')
ON CONFLICT (item, effective_from) DO NOTHING;
