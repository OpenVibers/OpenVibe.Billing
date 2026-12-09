-- phase: expand
-- Locked prices (the owner, 2026-12-08: "it locks in the current kind of pricing setup … if you make an account like
-- now … just in case"; with "transparent and straight forward … the good guys"). The price book is every margin and
-- unit price OpenVibe charges, append-only: a change is a new row with the day it takes effect, so the history is
-- public and nothing is rewritten. A person's price for an item is the lower of today's row and the row in force on
-- their lock day: a price that goes up never reaches someone who joined before it; one that goes down reaches everyone.
--   item            what is priced: ai.credits, ai.gpu, computer.desktop, … (lowercase words and dots)
--   kind            margin_percent (on top of what it costs OpenVibe) | unit_price_nano (nano-USD per unit)
--   unit            for unit_price_nano: hour | minute | month | gb_month | each; null for a margin
--   value           the percent (0-100) or the nano-USD amount, as an exact integer
--   effective_from  ISO 8601 UTC: the row is in force from then until a later row of the same item
--   note            the plain reason, shown on the public prices page
CREATE TABLE price_book (
    id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    item text COLLATE "C" NOT NULL CHECK (item ~ '^[a-z][a-z0-9_]*(\.[a-z][a-z0-9_]*){1,3}$'),
    kind text COLLATE "C" NOT NULL CHECK (kind IN ('margin_percent', 'unit_price_nano')),
    unit text COLLATE "C" CHECK (unit IS NULL OR unit IN ('hour', 'minute', 'month', 'gb_month', 'each')),
    value bigint NOT NULL CHECK (value >= 0),
    effective_from text COLLATE "C" NOT NULL,
    note text NOT NULL DEFAULT '',
    created_at text COLLATE "C" NOT NULL,
    created_by text COLLATE "C" NOT NULL,
    CHECK (kind <> 'margin_percent' OR (value <= 100 AND unit IS NULL)),
    CHECK (kind <> 'unit_price_nano' OR unit IS NOT NULL),
    UNIQUE (item, effective_from)
);
CREATE INDEX price_book_item ON price_book (item, effective_from);

-- The day a person's prices are locked to: when they joined (the caller passes the account's creation date), or the
-- first time Billing saw them, whichever is earlier. Never moved later.
CREATE TABLE price_locks (
    subject text COLLATE "C" PRIMARY KEY,
    locked_at text COLLATE "C" NOT NULL,
    created_at text COLLATE "C" NOT NULL
);

-- Today's prices (the owner's decisions of 2026-12-08): AI credits at cost +3 %, a rented GPU at cost +5 %.
INSERT INTO price_book (item, kind, unit, value, effective_from, note, created_at, created_by) VALUES
    ('ai.credits', 'margin_percent', NULL, 3, '2026-12-08T00:00:00.000Z', 'AI at what the model costs us, plus 3 %.', '2026-12-08T00:00:00.000Z', 'owner'),
    ('ai.gpu', 'margin_percent', NULL, 5, '2026-12-08T00:00:00.000Z', 'Your own GPU at what the rental costs us, plus 5 %.', '2026-12-08T00:00:00.000Z', 'owner')
ON CONFLICT (item, effective_from) DO NOTHING;
