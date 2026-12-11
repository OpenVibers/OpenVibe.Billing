-- phase: expand
-- Which OpenVibe service a person's yes paid for (openvibe-contracts 0.462.0 for_service; OpenVibe.AI spend consents):
-- shown on the wallet line beside the model ("Codes · claude-sonnet-5-5 · 3 requests"). Display only; additive.
ALTER TABLE credit_holds ADD COLUMN IF NOT EXISTS for_service text;
