'use strict';

const assert = require('assert');
const money = require('../server/money/reasons');

let n = 0;
const ok = (cond, msg) => { assert.ok(cond, msg); n++; };

const quest = money.describe('quest:publish-a-video', { site: 'quest', resolve: { quest: (id) => ({ name: 'Publish a video', url: `https://openvibe.quest/quests/${id}` }) } });
ok(quest.text === 'for the quest Publish a video', 'a quest key is a sentence');
ok(quest.subject.url === 'https://openvibe.quest/quests/publish-a-video', 'with the quest as a link');
ok(quest.site === 'OpenVibe.Quest', 'and its site in words');

const refund = money.describe('Refund: A film', { site: 'live' });
ok(refund.text === 'for a refund of A film' && refund.subject.name === 'A film', 'a media refund names the stream');

const { labelFor } = require('../server/ops/activity');
const id = 'usr_01JAB2C3D4E5F6G7H8J9K0MNPQ';
const creator = { subject_id: id, username: 'bob' };
const tip = labelFor({ type: 'donation', to_subject: id }, { creator });
ok(tip.label === 'for a tip to @bob', 'a tip names its creator');
ok(tip.subject.url === `https://openvibe.live/u/${id}`, 'and links to the immutable recipient');
for (const type of ['donation', 'subscription', 'subscription_share']) {
    ok(labelFor({ type, to_subject: id }, { creator }).subject.url === tip.subject.url, 'all creator lines share the same route');
    for (const invalid of [null, 'bob', 'usr_bad', 'gst_' + id.slice(4), id + '/extra']) {
        const row = labelFor({ type, to_subject: invalid }, { creator: { ...creator, subject_id: invalid } });
        assert.deepStrictEqual(row.subject, { name: 'a creator', url: null });
    }
    const mismatch = labelFor({ type, to_subject: id }, { creator: { ...creator, subject_id: 'usr_01JAB2C3D4E5F6G7H8J9K0MNPZ' } });
    assert.deepStrictEqual(mismatch.subject, { name: 'a creator', url: null });
}

const unknown = money.describe('nobody:declared-this', { site: 'fun' });
ok(!unknown.known && unknown.text === 'for something on OpenVibe.Fun', 'an undeclared key never shows itself');
ok(money.describeRow({ reason: 'quest:go-live', app_id: 'quest' }).text === 'for the quest Go live', 'a raw row is described');

console.log(`openvibe-billing money reasons: ${n} checks passed`);
