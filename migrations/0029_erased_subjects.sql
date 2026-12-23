-- phase: expand
-- Every subject of an erased account, so it is never charged again (server/ops/erased.js). Network's deletion names the
-- account and the accounts merged into it (its aliases); openvibe-sdk/account-data erases them all but its receipt
-- (account_data_events) keeps the account's own subject only, so an alias's membership, Vibes subscription, restream
-- places, late receipt or Stripe subscription would go on charging. Written inside the erase transaction for each of them
-- (server/account-data.js); the ids carry no other data.
--   subject    the erased subject (the account itself or one merged into it)
--   erased_as  the account it was erased with (= subject for the account itself)
--   source     erasure (recorded by the erase) | receipt (an erasure before this migration: its deletion receipt) |
--              network (an alias of such an erasure, found once by asking Network who it was merged into)
CREATE TABLE erased_subjects (
    subject text COLLATE "C" PRIMARY KEY,
    erased_as text COLLATE "C" NOT NULL,
    source text COLLATE "C" NOT NULL CHECK (source IN ('erasure', 'receipt', 'network')),
    recorded_at timestamptz NOT NULL DEFAULT now()
);
INSERT INTO erased_subjects (subject, erased_as, source)
    SELECT DISTINCT subject, subject, 'receipt' FROM account_data_events WHERE kind = 'deletion'
    ON CONFLICT (subject) DO NOTHING;
-- The erasures before this migration recorded no alias: their aliases are found once, by asking Network about the
-- subjects that still renew (server/ops/erased.js backfillAliases). One row once that has run to the end.
CREATE TABLE erased_alias_backfill (
    id smallint PRIMARY KEY CHECK (id = 1),
    checked integer NOT NULL,
    found integer NOT NULL,
    done_at timestamptz NOT NULL DEFAULT now()
);
-- The subjects Network was asked about and answered are not erased (neither an account erased before this migration nor
-- one merged into it): asked once each (server/ops/erased.js check), before a new charge, a capture or a resumed Stripe
-- subscription names a subject the one-time check above never saw (a dormant alias). An erasure from then on records
-- every alias itself, so the answer does not change; the row goes with the account when it is erased.
CREATE TABLE erased_alias_checked (
    subject text COLLATE "C" PRIMARY KEY,
    checked_at timestamptz NOT NULL DEFAULT now()
);
-- An erasure whose alias list may be cut short: Network sends at most 50 aliases with a deletion (OpenVibe.Network
-- server/identity/account-data.js), so an account erased with more merged into it names only the first 50. One row per
-- such erasure (server/account-data.js), no subject in it: from then on every subject is asked about again before it is
-- charged (ops/erased.js assertChecked), and the one-time check runs again over everything that renews (backfillAliases);
-- an answer Network gave before the row was written is never kept.
CREATE TABLE erased_alias_gaps (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    aliases integer NOT NULL,
    recorded_at timestamptz NOT NULL DEFAULT now()
);
