'use strict';
/**
 * billing.openvibe.network/prices (plan AD.43 §4.2): every price in words, from the price book the ledger charges, with
 * the lock rule, the policy's link and the JSON's; robots.txt lets search engines read it. In Chrome at 390 px the
 * table becomes rows with no sideways scroll.
 *
 *   node test/prices-page.test.js
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { boot, check, done } = require('./helpers/app');
const { priceWords } = require('../server/prices-page');

(async () => {
    console.log('prices page');
    assert.strictEqual(priceWords({ kind: 'margin_percent', value: '3' }), 'What it costs us, plus 3 %');
    assert.strictEqual(priceWords({ kind: 'unit_price_nano', value: '100000000', unit: 'hour' }), '10¢ an hour');
    assert.strictEqual(priceWords({ kind: 'unit_price_nano', value: '4990000000', unit: 'month' }), '$4.99 a month');

    // Chrome starts while the server boots: the two are independent and each pays its own startup. The
    // launch is only awaited inside the Chrome check below, so a launch failure is still that check's failure.
    let h = null;
    try { h = require('openvibe-shared/browser-harness'); } catch { h = null; }
    const wantChrome = !!(h && h.findChrome() && process.env.OV_SKIP_BROWSER !== '1');
    const tmp = wantChrome ? fs.mkdtempSync(path.join(os.tmpdir(), 'ov-prices-')) : null;
    const browserPromise = wantChrome ? h.launch({ tmpDir: tmp }) : null;
    if (browserPromise) browserPromise.catch(() => {});

    const t = await boot({ env: {} });
    let html = '';
    await check('every price, in words, with the rule and both links', async () => {
        const r = await fetch(`${t.base}/prices`);
        assert.strictEqual(r.status, 200);
        assert.match(r.headers.get('content-type'), /text\/html/);
        html = await r.text();
        assert.ok(html.includes('The prices in force when you joined are the most you will ever pay'), 'the rule');
        assert.ok(html.includes('AI, model by model') && html.includes('What it costs us, plus 3 %'), 'AI at cost plus 3 %');
        assert.ok(html.includes('Your own GPU') && html.includes('What it costs us, plus 5 %'), 'GPU at cost plus 5 %');
        assert.ok(html.includes('A browser or desktop') && html.includes('10¢ an hour'), 'a desktop hour');
        assert.ok(html.includes('Plus membership') && html.includes('$4.99 a month'), 'Plus');
        assert.ok(html.includes('Pro membership') && html.includes('$10.00 a month'), 'Pro');
        assert.ok(html.includes('href="/policy"') && html.includes('href="/api/v1/prices"'), 'the policy and the JSON');
    });
    await check('search engines may read it', async () => {
        const robots = await (await fetch(`${t.base}/robots.txt`)).text();
        assert.match(robots, /Allow: \/prices/);
    });

    if (wantChrome) {
        await check('in Chrome at 390 px: rows, no sideways scroll', async () => {
            const browser = await browserPromise;
            try {
                const ctx = await browser.newContext();
                const p = await h.openPage(browser, ctx, { width: 390, height: 900 });
                // scrollWidth is read once the page is loaded (settle still waits out in-flight requests), not after 600 ms of quiet.
                await p.goto(`${t.base}/prices`, { quietMs: 250, maxMs: 5000 });
                const sw = await p.evaluate('document.documentElement.scrollWidth');
                assert.ok(sw <= 390, `no sideways scroll (${sw})`);
                if (process.env.OV_PRICES_SHOT) fs.writeFileSync(process.env.OV_PRICES_SHOT, Buffer.from((await p.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: true })).data, 'base64'));
                await p.close();
            } finally { await browser.close(); }
        });
    }
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
    await t.close();
    done();
})().catch((e) => { console.error(e); process.exit(1); });
