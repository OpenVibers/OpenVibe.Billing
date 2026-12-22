-- phase: expand
-- What Billing did at a provider because payments were closed (the owner, 2026-12-22; server/ops/payments-drain.js),
-- one row per thing it touched, so it is done once, shown to staff, and undone when payments open again:
--   target_type   checkout (a hosted checkout of payment_intents.id) | subscription (a Stripe renewal of subscriptions.id)
--   action        expired | deleted (withdrawn at the provider) | complete (already paid: its notice settles it) |
--                 held (Billing never captures it while closed) | not_supported (the provider cannot withdraw it) |
--                 paused (the provider's renewals are paused) | failed (the provider refused; tried again next sweep)
--   resumed_at    when payments opened again and the pause was lifted (resume_action: resumed | canceled)
-- No money: nothing here is a ledger write; a payment a provider took is settled by its own notice, as always.
CREATE TABLE payments_pause_actions (
    target_type text COLLATE "C" NOT NULL CHECK (target_type IN ('checkout', 'subscription')),
    target_id text COLLATE "C" NOT NULL,
    provider text COLLATE "C" NOT NULL,
    provider_ref text COLLATE "C",
    action text COLLATE "C" NOT NULL CHECK (action IN ('expired', 'deleted', 'complete', 'held', 'not_supported', 'paused', 'failed')),
    detail text,
    attempts bigint NOT NULL DEFAULT 1,
    acted_at text COLLATE "C" NOT NULL,
    resumed_at text COLLATE "C",
    resume_action text COLLATE "C" CHECK (resume_action IS NULL OR resume_action IN ('resumed', 'canceled')),
    PRIMARY KEY (target_type, target_id)
);
CREATE INDEX payments_pause_actions_open ON payments_pause_actions (target_type, action) WHERE resumed_at IS NULL;
