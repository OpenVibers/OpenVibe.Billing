-- phase: expand
-- A membership's AI credit (the owner's decision of 2026-12-07 §10: Plus "$2+" of AI, Pro more; plan
-- plan-memberships-1208.md: Plus $2.50, Pro $6 a month). A member's credit is its own account kind, nano-USD like the
-- Balance float, owned by user:<usr_id>; the same kind with no owner is the issuer it is granted from and returned to
-- (as usd_credit_sandbox does). It pays AI and compute holds only, before the person's Vibes, and lapses at the end
-- of each paid period. It is never Vibes: a Vibe can be tipped to a creator who cashes out, a member's credit cannot.
-- Reconciliation keeps it isolated (member.isolated): a transaction that touches it touches nothing else.

ALTER TABLE accounts DROP CONSTRAINT accounts_kind_check;
ALTER TABLE accounts ADD CONSTRAINT accounts_kind_check CHECK (kind IN ('user_credit', 'creator_payable', 'provider_clearing', 'platform_revenue', 'payouts_pending',
    'refunds', 'import_adjustment', 'chargeback_loss', 'fx_conversion', 'promo_credit', 'promo_reserve', 'usd_credit', 'usd_credit_sandbox',
    'credit_topup_debt', 'project_payable', 'vibes_credit_sandbox', 'project_payable_sandbox', 'vibes_sandbox', 'usd_credit_member')) NOT VALID;
ALTER TABLE accounts VALIDATE CONSTRAINT accounts_kind_check;
