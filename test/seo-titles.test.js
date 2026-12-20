'use strict';
/**
 * Searched titles (M6-1): the two public Billing pages (/prices and /docs on billing.openvibe.network)
 * carry searched titles instead of bare labels, and both now serve Open Graph/X cards mirroring the
 * title and description (previously neither page had any social meta). The console and APIs are
 * signed-in/machine surfaces and unchanged.
 */
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');
const { renderPrices } = require('../server/prices-page');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');

const PRICES_TITLE = 'OpenVibe Prices: Plans, Fees and Rates';
const PRICES_DESC = "OpenVibe's own prices: what they cost us, our margin and your price. Tips, purchases, cashouts and refunds follow the billing policy.";
const DOCS_TITLE = 'OpenVibe Billing API: Public Prices, Plans & Rates';

(async () => {
    await check('the prices page title and social cards carry the searched words', () => {
        const html = renderPrices({ rule: 'r', current: [], history: {} });
        assert.strictEqual(titleOf(html), PRICES_TITLE);
        assert.ok(titleOf(html).length <= 60, `prices title too long (${titleOf(html).length})`);
        assert.strictEqual(metaOf(html, 'description'), PRICES_DESC);
        assert.strictEqual(metaOf(html, 'og:title'), PRICES_TITLE);
        assert.strictEqual(metaOf(html, 'og:description'), PRICES_DESC);
        assert.strictEqual(metaOf(html, 'twitter:title'), PRICES_TITLE);
        assert.strictEqual(metaOf(html, 'twitter:description'), PRICES_DESC);
        assert.ok(!PRICES_TITLE.includes('Every') && !PRICES_DESC.includes('Every price'), 'the headline no longer claims every charge is listed here');
        assert.ok(PRICES_DESC.includes('Tips, purchases, cashouts and refunds follow the billing policy'), 'the four topics point to /policy');
        assert.ok(html.includes('<h2>Tips, purchases, cashouts and refunds</h2>'), 'the closing section names all four topics');
        assert.ok(!html.includes('Every price OpenVibe charges'), 'the lead no longer overclaims');
    });

    const t = await boot({ env: {} });
    try {
        await check('served /prices and /docs carry the searched titles with social cards', async () => {
            const prices = await fetch(`${t.base}/prices`);
            assert.strictEqual(prices.status, 200);
            const pricesHtml = await prices.text();
            assert.strictEqual(titleOf(pricesHtml), PRICES_TITLE);
            assert.strictEqual(metaOf(pricesHtml, 'og:title'), PRICES_TITLE);
            assert.strictEqual(metaOf(pricesHtml, 'og:description'), PRICES_DESC);
            assert.strictEqual(metaOf(pricesHtml, 'twitter:title'), PRICES_TITLE);

            const docs = await fetch(`${t.base}/docs`);
            assert.strictEqual(docs.status, 200);
            const docsHtml = await docs.text();
            assert.strictEqual(titleOf(docsHtml), DOCS_TITLE);
            assert.ok(titleOf(docsHtml).length <= 60, `docs title too long (${titleOf(docsHtml).length})`);
            assert.strictEqual(metaOf(docsHtml, 'og:title'), DOCS_TITLE);
            assert.strictEqual(metaOf(docsHtml, 'twitter:title'), DOCS_TITLE);
            assert.ok(metaOf(docsHtml, 'description').startsWith('Read OpenVibe prices, plans, Vibes rates and billing policy'), metaOf(docsHtml, 'description'));
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
