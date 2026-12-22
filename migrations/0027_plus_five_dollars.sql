-- phase: expand
-- Plus is $5 a month (the owner, 2026-12-22: "make the $4.99 plan to $5 just to make it clean with our $10 plan"). A new
-- price-book row, so the history stays, and the rule holds: the price when you joined is the most you will ever pay, so
-- anyone here before this row keeps $4.99.
INSERT INTO price_book (item, kind, unit, value, effective_from, note, created_at, created_by) VALUES
    ('membership.plus', 'unit_price_nano', 'month', 5000000000, '2026-12-22T10:30:00.000Z', 'Plus: 100 GB of storage, restream to 5 places, your look, AI credit every month, a short name and your own address.', '2026-12-22T10:30:00.000Z', 'owner')
ON CONFLICT (item, effective_from) DO NOTHING;
