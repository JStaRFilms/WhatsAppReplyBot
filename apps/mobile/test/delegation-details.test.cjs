const test = require('node:test');
const assert = require('node:assert/strict');
const { load, nodes } = require('./render-harness.cjs');
const { scope, snapshot, apiFixture } = require('./profile-fixture.cjs');
const api = apiFixture(assert.fail);
const projection = load('lib/delegation-activity.ts');

function fixture() {
  const data = snapshot(scope());
  data.demo = false;
  data.serverTime = Date.UTC(2025, 1, 1);
  const conversation = { ...data.conversations[0] };
  const chat = { accountId: data.accountId, conversationId: conversation.id };
  const grant = { ...chat, id: 'secret-grant', state: 'active', maxUnits: 3, successfulUnits: 2, reservedUnits: 1, expiresAt: data.serverTime + 60000 };
  data.grants.push(grant);
  const app = { snapshot: data, acceptedScope: scope(), snapshotFresh: true, status: 'online', client: { request: assert.fail }, perform: assert.fail };
  const { DelegationActivityDetails } = load('components/delegation-activity.tsx', {
    'react-native': { Text: 'text', View: 'view' }, '../lib/app-state': { useApp: () => app },
    '../lib/api': api, '../lib/theme': { fonts: {} }, '../lib/delegation-activity': projection,
  });
  function render() {
    const tree = DelegationActivityDetails({ conversation, colors: {} });
    assert.doesNotMatch(JSON.stringify(tree), /secret|same-jid|whatsapp-owner/);
    return nodes(tree).filter(n => n.type === 'text').map(n => [n.props.children].flat().join('')).join(' ');
  }
  return { app, data, chat, conversation, grant, render };
}

test('read-only breakdown uses snapshot time, counts components by origin and separates handovers', () => {
  const { data, chat, grant, render } = fixture();
  data.outbox = ['assistant_auto', 'assistant_approved'].map((origin, i) => ({
    ...chat, grantId: grant.id, id: `secret-row${i}`, origin, units: 2,
    components: ['accepted', i ? 'failed' : 'unknown'].map(state => ({ id: `secret-${i}-${state}`, state, text: 'secret' })),
  }));
  data.drafts.push({ ...chat, id: 'secret-draft', state: 'needs_owner', action: { reason: 'secret' } });
  data.conversations[0].pause = { handover: true };
  const copy = render();
  assert.ok(copy.includes(new Date(data.serverTime).toLocaleString()));
  assert.match(copy, /Linked chats are excluded.*Action limit: 3 · Expires.*Accepted by WhatsApp: 2.*Reserved: 1 · Remaining: 0.*Reservations account/);
  assert.match(copy, /Automatic: 1 accepted by WhatsApp · 1 unknown.*Owner-approved: 1 accepted by WhatsApp · 1 failed/);
  data.serverTime = grant.expiresAt;
  grant.successfulUnits = 3;
  grant.reservedUnits = 0;
  data.outbox = [];
  assert.match(render(), /Expired.*Limit exhausted.*records are missing.*Automatic: None recorded/);
  data.grants.push({ ...grant, id: 'secret-other' });
  assert.match(render(), /Conflicting records.*Waiting for you: 1 · Handover hold: On/);
  data.grants = [];
  assert.match(render(), /No active grant recorded.*Waiting for you: 1 · Handover hold: On/);
});

test('stale, offline and demo snapshots stay labeled', () => {
  const { app, data, grant, render } = fixture();
  app.snapshotFresh = false;
  assert.match(render(), /Cached data may be out of date/);
  app.status = 'offline';
  data.demo = true;
  grant.expiresAt = grant.maxUnits = null;
  const copy = render();
  assert.match(copy, /Simulated demo.*Offline.*Unlimited actions · No expiry.*Simulated acceptances: 2.*Remaining: Unlimited/);
  assert.doesNotMatch(copy, /accepted by WhatsApp/i);
});

test('reject missing snapshots and mismatched sessions, accounts, chat kinds and contacts', () => {
  const { app, data, conversation, render } = fixture();
  for (const patch of [{ accountId: 'other' }, { profileScope: scope('original', 1) }, { profileScope: { ...scope(), profileId: 'other' } },
    { conversations: [{ ...conversation, contactId: 'other' }] }, { conversations: [{ ...conversation, kind: 'group' }] }]) {
    app.snapshot = { ...data, ...patch };
    assert.equal(render(), 'Delegation activity is unavailable for this chat.');
  }
  app.snapshot = null;
  assert.match(render(), /unavailable/);
  app.snapshot = data;
  app.acceptedScope = null;
  assert.match(render(), /unavailable/);
});
