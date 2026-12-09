-- phase: expand
-- A computer's hour (the owner's decision of 2026-12-07 §4, "desktop_cents: 10", kept on 12-08): a browser or desktop
-- on OpenVibe's machines is 10¢ an hour, charged by the minute; on your own Link machine it is free. A price-book row,
-- so it is public at /api/v1/prices and locked like every price (the price when you joined is the most you pay).
-- Market on 12-08: Anchor 5¢, Browser Use 6¢, Steel 8-10¢, Browserbase 10-12¢ plus a plan fee; no plan fee here.
INSERT INTO price_book (item, kind, unit, value, effective_from, note, created_at, created_by) VALUES
    ('computer.hour', 'unit_price_nano', 'hour', 100000000, '2026-12-08T00:00:00.000Z', 'A browser or desktop on OpenVibe''s machines: 10¢ an hour, charged by the minute. On your own Link machine it is free.', '2026-12-08T00:00:00.000Z', 'owner')
ON CONFLICT (item, effective_from) DO NOTHING;
