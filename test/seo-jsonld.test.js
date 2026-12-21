'use strict';
/**
 * The public Billing pages (/prices, /policy, /docs) describe themselves with the shared
 * openvibe-shared/seo JSON-LD helpers: one WebSite (#site), one OpenVibe Organization (#org),
 * and a WebPage/TechArticle matching each page's canonical URL and description. JSON-LD is not
 * executable script; no page gains a script tag other than the ld+json block.
 */
const assert = require('assert');
const { boot, check, done } = require('./helpers/app');

const BASE = 'https://billing.openvibe.network';
const ORG_ID = 'https://openvibe.network/#org';
const SITE_PATH = '/prices';

function jsonLdOf(html) {
    const scripts = [...html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/g)];
    assert.ok(scripts.every((m) => /^<script type="application\/ld\+json">/.test(m[0])), 'no executable scripts are added');
    return scripts.map((m) => JSON.parse(m[1]));
}

(async () => {
    const t = await boot({ env: {} });
    const base = String(t.config.baseUrl).replace(/\/+$/, '');
    const site = `${base}${SITE_PATH}`;
    const siteId = `${site}#site`;
    try {
        await check('prices: WebSite, WebPage and Organization JSON-LD match the canonical and meta description', async () => {
            const res = await fetch(`${t.base}/prices`);
            assert.strictEqual(res.status, 200);
            const html = await res.text();
            const nodes = jsonLdOf(html);
            const byType = (type) => nodes.find((x) => x['@type'] === type);
            const website = byType('WebSite');
            assert.ok(website, 'WebSite node');
            assert.strictEqual(website['@id'], siteId);
            assert.strictEqual(website.name, 'OpenVibe Billing');
            assert.strictEqual(website.url, site);
            assert.strictEqual(website.publisher['@id'], ORG_ID);
            const page = byType('WebPage');
            assert.ok(page, 'WebPage node');
            assert.strictEqual(page['@id'], `${base}/prices#page`);
            assert.strictEqual(page.url, `${base}/prices`);
            assert.ok(page.isPartOf && page.isPartOf['@id'] === siteId);
            assert.strictEqual(page.description, "OpenVibe's own prices: what they cost us, our margin and your price. Tips, purchases, cashouts and refunds follow the billing policy.");
            const org = byType('Organization');
            assert.ok(org, 'Organization node');
            assert.strictEqual(org['@id'], ORG_ID);
            assert.strictEqual(org.name, 'OpenVibe');
            assert.ok(Array.isArray(org.sameAs) && org.sameAs.some((u) => /github\.com\/OpenVibers/.test(u)));
            assert.ok(html.includes(`<link rel="canonical" href="${base}/prices">`));
        });

        await check('policy: WebSite, WebPage and Organization JSON-LD with the wording date', async () => {
            const res = await fetch(`${t.base}/policy`);
            assert.strictEqual(res.status, 200);
            const html = await res.text();
            const nodes = jsonLdOf(html);
            const page = nodes.find((x) => x['@type'] === 'WebPage');
            assert.ok(page, 'WebPage node');
            assert.strictEqual(page['@id'], `${base}/policy#page`);
            assert.strictEqual(page.url, `${base}/policy`);
            assert.strictEqual(page.dateModified, '2026-12-11');
            assert.strictEqual(page.isPartOf['@id'], siteId);
            assert.ok(nodes.some((x) => x['@type'] === 'WebSite' && x['@id'] === siteId && x.url === site));
            assert.ok(nodes.some((x) => x['@type'] === 'Organization' && x['@id'] === ORG_ID));
            assert.ok(!/<script(?![^>]*type="application\/ld\+json")/i.test(html), 'no executable scripts');
        });

        await check('docs: TechArticle JSON-LD matches the docs canonical and purpose', async () => {
            const res = await fetch(`${t.base}/docs`);
            assert.strictEqual(res.status, 200);
            const html = await res.text();
            const nodes = jsonLdOf(html);
            const docs = nodes.find((x) => x['@type'] === 'TechArticle');
            assert.ok(docs, 'TechArticle node');
            assert.strictEqual(docs['@id'], `${base}/docs#page`);
            assert.strictEqual(docs.url, `${base}/docs`);
            assert.strictEqual(docs.name, 'OpenVibe Billing API: Public Prices, Plans & Rates');
            assert.ok(docs.description.startsWith('Read OpenVibe prices, plans, Vibes rates and billing policy'));
            assert.strictEqual(docs.isPartOf['@id'], siteId);
            assert.ok(nodes.some((x) => x['@type'] === 'WebSite' && x['@id'] === siteId && x.url === site));
            assert.ok(nodes.some((x) => x['@type'] === 'Organization' && x['@id'] === ORG_ID));
            assert.ok(html.includes(`<link rel="canonical" href="${base}/docs">`));
        });

        await check('all three pages share one reachable public site identity, not the noindex staff console', async () => {
            const seen = [];
            for (const path of ['/prices', '/policy', '/docs']) {
                const html = await (await fetch(`${t.base}${path}`)).text();
                const nodes = jsonLdOf(html);
                const website = nodes.find((x) => x['@type'] === 'WebSite');
                const page = nodes.find((x) => x['@type'] === 'WebPage' || x['@type'] === 'TechArticle');
                assert.ok(website && page, path);
                assert.strictEqual(website['@id'], siteId, path);
                assert.strictEqual(website.url, site, path);
                assert.strictEqual(page.isPartOf['@id'], siteId, path);
                seen.push([website['@id'], website.url, page.isPartOf['@id']]);
            }
            assert.deepStrictEqual(seen, Array.from({ length: 3 }, () => [siteId, site, siteId]));
            const target = new URL(site);
            assert.notStrictEqual(target.pathname, '/', 'site identity is not the staff console root');
            const linked = await fetch(`${t.base}${target.pathname}`, { headers: { Accept: 'text/html' } });
            assert.strictEqual(linked.status, 200);
            assert.match(linked.headers.get('content-type'), /text\/html/);
            assert.ok(!linked.headers.get('x-robots-tag'), 'the linked target is indexable');
            const linkedHtml = await linked.text();
            assert.ok(linkedHtml.includes('<h1>Prices</h1>'), 'the site identity is the public Prices page');
            assert.ok(!/Billing staff|Sign in/i.test(linkedHtml), 'the linked target is not the staff console');
            // The console root itself remains noindex (never used as the public site identity).
            const root = await fetch(`${t.base}/`, { redirect: 'manual' });
            assert.match(root.headers.get('x-robots-tag') || '', /noindex/);
        });
    } finally {
        await t.close();
    }
    done();
})().catch((e) => { console.error(e); process.exit(1); });
