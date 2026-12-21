'use strict';
const seo = require('openvibe-shared/seo');

const BASE = 'https://billing.openvibe.network';
const PURPOSE = 'Read OpenVibe prices, plans, Vibes rates and billing policy. Account and payment data are not public.';
// The staff console owns `/` (noindex sign-in / SSO redirect). The public site identity every page's
// JSON-LD points to is the reachable, indexable Prices page.
const PUBLIC_SITE_PATH = '/prices';
const publicSiteUrl = (baseUrl = BASE) => `${String(baseUrl || BASE).replace(/\/+$/, '')}${PUBLIC_SITE_PATH}`;

// Only anonymous, read-only JSON endpoints actually served by the public vhost.
// Internal ledger operations, webhooks, the staff console and customer data are not discovery surfaces.
const resources = [
    { path: '/api/v1/plans', id: 'listPublicPlans', summary: 'Dated public offers and the default channel membership', fields: { as_of: { type: 'string', format: 'date-time' }, plans: { type: 'array', items: { type: 'object' } } } },
    { path: '/api/v1/prices', id: 'listPublicPrices', summary: 'Current public prices, history and promotions', fields: { rule: { type: 'string' }, current: { type: 'array', items: { type: 'object' } }, history: { type: 'object' }, promotions: { type: 'array', items: { type: 'object' } } } },
    { path: '/api/v1/rates', id: 'listPublicRates', summary: 'Vibes pack, fee and creator-share rates', fields: { currency: { const: 'vibes-bits' }, packages: { type: 'array', items: { type: 'object' } }, tips: { type: 'object' } } },
];

const descriptor = {
    network: 'OpenVibe', site: 'billing.openvibe.network', id: 'billing', name: 'OpenVibe Billing', purpose: PURPOSE,
    home: BASE + '/prices', docs: BASE + '/docs', openapi: BASE + '/openapi.json',
    policy: { robots: 'https://openvibe.network/bot.json', billing: BASE + '/policy' },
};

const openapi = {
    openapi: '3.1.0',
    info: { title: 'OpenVibe Billing public read API', version: '1.0.0', description: PURPOSE },
    servers: [{ url: BASE }],
    paths: Object.fromEntries(resources.map(({ path, id, summary, fields }) => [path, { get: {
        operationId: id, summary,
        responses: { 200: { description: 'Current public information', content: {
            'application/json': { schema: { type: 'object', required: Object.keys(fields), properties: fields } },
        } } },
    } }])),
};

function forAgents() {
    return '<aside aria-labelledby="billing-for-agents"><h2 id="billing-for-agents">For AI agents</h2>'
        + '<p><a href="/docs">Public API docs</a> · <a href="/openapi.json">OpenAPI</a> · '
        + '<a href="/.well-known/agent.json">Agent descriptor</a></p></aside>';
}

function mount(app, { baseUrl = BASE } = {}) {
    const base = String(baseUrl || BASE).replace(/\/+$/, '');
    const site = publicSiteUrl(base);
    const docsTitle = 'OpenVibe Billing API: Public Prices, Plans & Rates';
    const docsJsonLd = [
        seo.jsonLd.website({ name: 'OpenVibe Billing', url: site, description: PURPOSE }),
        seo.jsonLd.webPage({ type: 'TechArticle', name: docsTitle, url: base + '/docs', description: PURPOSE, siteUrl: site }),
        seo.jsonLd.organization(),
    ].map(seo.jsonLdTag).join('\n');
    app.get('/.well-known/agent.json', (_req, res) => res.json(descriptor));
    app.get('/openapi.json', (_req, res) => res.json(openapi));
    app.get('/docs', (_req, res) => res.type('html').send(
        '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">'
        + '<meta name="description" content="' + PURPOSE + '">'
        + '<meta property="og:title" content="OpenVibe Billing API: Public Prices, Plans &amp; Rates">'
        + '<meta property="og:description" content="' + PURPOSE + '">'
        + '<meta property="og:type" content="website">'
        + '<meta name="twitter:card" content="summary">'
        + '<meta name="twitter:title" content="OpenVibe Billing API: Public Prices, Plans &amp; Rates">'
        + '<meta name="twitter:description" content="' + PURPOSE + '">'
        + '<link rel="canonical" href="' + base + '/docs">'
        + '<title>OpenVibe Billing API: Public Prices, Plans &amp; Rates</title>' + docsJsonLd + '<main><h1>Public Billing API</h1><p>' + PURPOSE + '</p>'
        + '<p>No credentials are needed for these read-only requests. The published rates are not a transaction quote.</p><ul>'
        + resources.map(({ path, summary }) => '<li><a href="' + path + '"><code>GET ' + path + '</code></a>: ' + summary + '.</li>').join('')
        + '</ul><p>For fees and terms, see the <a href="/policy">billing policy</a>. For your own account, go to the '
        + '<a href="https://openvibe.network/wallet">OpenVibe wallet</a>.</p>' + forAgents() + '</main></html>'
    ));
}

module.exports = { mount, forAgents, publicSiteUrl, PUBLIC_SITE_PATH };
