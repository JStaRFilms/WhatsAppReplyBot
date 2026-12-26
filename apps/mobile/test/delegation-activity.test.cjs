const test = require('node:test');
const assert = require('node:assert/strict');
const { load } = require('./render-harness.cjs');
const { delegationActivity } = load('lib/delegation-activity.ts');

const scope = { accountId: 'owner', conversationId: 'chat' };
const chat = { accountId: 'owner', id: 'chat', name: 'private', control: 'manual' };
const grant = { ...scope, id: 'g', state: 'active', maxUnits: 5, successfulUnits: 0, reservedUnits: 0, expiresAt: 101 };
const draft = { ...scope, id: 'd', state: 'needs_owner', action: { reason: 'private' } };
function row(id, ...states) {
  return { ...scope, id, grantId: 'g', origin: 'assistant_auto', units: states.length,
    components: states.map((state, index) => ({ id: id + index, state, text: 'private' })) };
}
function snapshot(overrides = {}) {
  return { accountId: 'owner', conversations: [chat], grants: [grant], drafts: [], outbox: [],
    lastMessages: [{ text: 'private' }], tasks: [{ prompt: 'private' }], ...overrides };
}
function project(overrides) {
  return delegationActivity(snapshot(overrides), chat, 100);
}

test('expired and exhausted active grant keeps its recorded counts and partial outcomes', () => {
  const data = snapshot({
    grants: [{ ...grant, successfulUnits: 2, reservedUnits: 3, expiresAt: 100 }], drafts: [draft],
    outbox: [
      { ...row('a', 'accepted', 'unknown', 'cancelled'), state: 'partial' },
      { ...row('b', 'accepted', 'dispatching', 'queued'), origin: 'assistant_approved' },
      row('c', 'failed'),
    ],
  });
  const before = structuredClone(data);
  const activity = delegationActivity(data, chat, 100);
  assert.deepEqual(data, before);
  assert.deepEqual(JSON.parse(JSON.stringify(activity)), {
    status: 'active', openNeedsOwner: 1, handoverHold: false,
    allowance: {
      maxUnits: 5, successfulUnits: 2, reservedUnits: 3, expiresAt: 100, expired: true, remainingUnits: 0,
      automatic: { accepted: 1, unknown: 1, cancelled: 1, failed: 1, queued: 0, dispatching: 0 },
      approved: { accepted: 1, unknown: 0, cancelled: 0, failed: 0, queued: 1, dispatching: 1 },
      evidence: 'consistent',
    },
  });
});

test('unlimited and indefinite are independent of observed unknown reservations', () => {
  const allowance = project({ grants: [{ ...grant, maxUnits: null, expiresAt: null, reservedUnits: 1 }],
    outbox: [row('a', 'unknown')] }).allowance;
  assert.equal(allowance.remainingUnits, null);
  assert.equal(allowance.expired, false);
  assert.equal(allowance.automatic.unknown, 1);
  assert.equal(allowance.evidence, 'consistent');
});

test('only the exact account, physical chat, grant and assistant origins contribute', () => {
  const alias = { conversationId: 'alias' };
  const foreign = { accountId: 'other' };
  const other = [alias, foreign];
  const activity = project({
    historyGroups: [{ id: 'chat', memberIds: ['chat', 'alias'] }],
    conversations: [chat, { ...chat, id: 'alias', pause: { handover: true } }],
    grants: [grant, ...other.map(props => ({ ...grant, ...props })), { ...grant, id: 'old', state: 'ended' }],
    drafts: other.map(props => ({ ...draft, ...props })),
    outbox: [...other, { grantId: null }, { grantId: 'old' }, { origin: 'owner_manual' }]
      .map(props => ({ ...row('a', 'accepted'), ...props })),
  });
  assert.equal(activity.allowance.evidence, 'empty');
  assert.equal(activity.allowance.automatic.accepted, 0);
  assert.equal(activity.allowance.approved.accepted, 0);
  assert.equal(activity.openNeedsOwner, 0);
  assert.equal(activity.handoverHold, false);
});

test('handovers belong to the chat even without an active grant', () => {
  const data = { conversations: [{ ...chat, pause: { handover: true } }], grants: [{ ...grant, state: 'revoked' }],
    drafts: [draft, draft, { ...draft, id: 'closed', state: 'resolved' }] };
  assert.deepEqual({ ...project(data) }, { status: 'none', openNeedsOwner: 1, handoverHold: true });
  assert.equal(project({ ...data, drafts: [] }).handoverHold, true);
});

test('missing or ambiguous selections never pick a grant by order', () => {
  assert.equal(delegationActivity(null, chat, 100).status, 'unavailable');
  assert.equal(project({ accountId: 'other' }).status, 'unavailable');
  assert.equal(project({ conversations: [] }).status, 'unavailable');
  assert.equal(project({ conversations: [chat, chat] }).status, 'unavailable');
  assert.equal(project({ grants: [] }).status, 'none');
  for (const second of [grant, { ...grant, id: 'next' }, { ...grant, state: 'ended' }]) {
    assert.equal(project({ grants: [grant, second] }).status, 'ambiguous');
  }
});

test('missing records do not erase grant accounting or invent automatic outcomes', () => {
  const allowance = project({ grants: [{ ...grant, successfulUnits: 2, reservedUnits: 1 }] }).allowance;
  assert.equal(allowance.remainingUnits, 2);
  assert.equal(allowance.evidence, 'missing');
  assert.equal(allowance.automatic.accepted, 0);
  assert.equal(allowance.expired, false);
});

test('duplicate records and components are excluded, excess evidence is flagged', () => {
  const a = row('a', 'accepted');
  for (const outbox of [[a, a], [a, { ...a, id: 'b', origin: 'assistant_approved' }]]) {
    const allowance = project({ outbox }).allowance;
    assert.equal(allowance.evidence, 'inconsistent');
    assert.equal(allowance.automatic.accepted + allowance.approved.accepted, 0);
  }
  assert.equal(project({ outbox: [a] }).allowance.evidence, 'inconsistent');
  assert.equal(project({ outbox: [{ ...row('b', 'failed'), units: 2 }] }).allowance.evidence, 'inconsistent');
});
