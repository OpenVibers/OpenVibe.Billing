-- phase: expand
-- Founders (the owner's decision of 2026-12-07 §8: "first 100 keep 100 % for a year + founder badge + wall"): the first
-- 100 streamers keep every bit of their tips and subscriptions for a year from the day they became a founder, while
-- everyone else gives OpenVibe the fair-fees cut (5 % from 2026-12-11). Billing enforces the rule itself: at most 100
-- seats, ranks 1-100, each for exactly 365 days; OpenVibe.Live says who started streaming first.
CREATE TABLE founders (
    subject text COLLATE "C" PRIMARY KEY,
    rank integer NOT NULL UNIQUE CHECK (rank BETWEEN 1 AND 100),
    since text COLLATE "C" NOT NULL,
    until text COLLATE "C" NOT NULL,
    granted_by text COLLATE "C" NOT NULL,
    created_at text COLLATE "C" NOT NULL
);
