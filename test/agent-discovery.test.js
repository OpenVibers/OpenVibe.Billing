'use strict';

const assert = require('node:assert/strict');
const { boot, done } = require('./helpers/app');

(async () => {
    const t = await boot();
    const get = (path) => t.call('GET', path, { token: null });
    try {
        const d = await get('/.well-known/agent.json');
        assert.equal(d.status, 200);
        assert.equal(d.json.id, 'billing');
        assert.match(d.json.purpose, /read .*prices/i);
        assert.equal(d.json.mcp, undefined);
        for (const field of [d.json.home, d.json.docs, d.json.openapi, d.json.policy.billing]) {
            const url = new URL(field);
            assert.equal(url.origin, 'https://billing.openvibe.network');
            assert.equal((await get(url.pathname)).status, 200, field);
        }
        const prices = await get('/prices');
        assert.match(prices.text, /For AI agents/);
        const paths = Object.entries((await get('/openapi.json')).json.paths);
        assert.deepEqual(paths.map(([path]) => path).sort(), ['/api/v1/plans', '/api/v1/prices', '/api/v1/rates']);
        for (const [path, operations] of paths) {
            assert.deepEqual(Object.keys(operations), ['get']);
            const live = await get(path);
            assert.equal(live.status, 200, path);
            const schema = operations.get.responses[200].content['application/json'].schema;
            for (const field of schema.required) {
                const v = live.json[field], shape = schema.properties[field];
                assert.ok(Object.hasOwn(live.json, field), path + ':' + field);
                if (shape.const) assert.equal(v, shape.const);
                else assert.equal(Array.isArray(v) ? 'array' : typeof v, shape.type, path + ':' + field);
            }
        }
        assert.notEqual((await get('/api/me/activity')).status, 200, 'wallet remains private');
        assert.notEqual((await t.call('POST', '/openapi.json', { token: null })).status, 200, 'no discovery writes');
    } finally { await t.close(); }
    done();
})().catch((error) => { console.error(error); process.exit(1); });
