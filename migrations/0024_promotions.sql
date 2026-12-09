-- phase: expand
-- Promotions (the owner, 2026-12-08: "we do have those promotions that we're going to offer for some sites"; plan
-- ~/Claude/Notes/plan-price-lock-1208.md §5). A promotion lowers one price-book item for a while, per site, after the
-- person's locked price, and shows as a line of its own on the receipt. It never raises a price, and it is never free:
-- something free is a promo allowance (0003), not a promotion.
--   site          the site or service it is offered on (live, network, chat …), or '*' for every site
--   item          the price-book item it lowers (membership.plus …)
--   percent_off   1-99
--   audience      everyone | members (a Plus or Pro member) | list (the subjects in audience_list, a JSON array)
--   starts_at, ends_at  ISO 8601 UTC; every promotion has an end
--   title         the receipt line, in plain words
--   ended_at      set when the owner ends it early
CREATE TABLE promotions (
    id text COLLATE "C" PRIMARY KEY,
    site text COLLATE "C" NOT NULL CHECK (site = '*' OR site ~ '^[a-z][a-z0-9-]{0,39}$'),
    item text COLLATE "C" NOT NULL CHECK (item ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$'),
    percent_off integer NOT NULL CHECK (percent_off BETWEEN 1 AND 99),
    audience text COLLATE "C" NOT NULL DEFAULT 'everyone' CHECK (audience IN ('everyone', 'members', 'list')),
    audience_list text NOT NULL DEFAULT '[]',
    starts_at text COLLATE "C" NOT NULL,
    ends_at text COLLATE "C" NOT NULL,
    title text NOT NULL CHECK (length(title) BETWEEN 1 AND 120),
    created_at text COLLATE "C" NOT NULL,
    created_by text COLLATE "C" NOT NULL,
    ended_at text COLLATE "C",
    CHECK (ends_at > starts_at)
);
CREATE INDEX promotions_item ON promotions (item, ends_at);
