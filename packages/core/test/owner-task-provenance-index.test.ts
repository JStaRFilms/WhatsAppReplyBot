import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { historyDigest, SqliteStore, type Component, type Message, type Outbox } from '../src/index.ts';
import { chat, message } from './fixtures.ts';

const phone = '15550000001@s.whatsapp.net';
const phoneB = '15550000002@s.whatsapp.net';
const lidA = '111@lid';
const lidB = '222@lid';
const uuid1 = '00000000-0000-4000-8000-000000000001';
const uuid2 = '00000000-0000-4000-8000-000000000002';

function makeComponent(index: number, overrides: Partial<Component> = {}): Component {
  return {
    id: `comp-${index}`,
    kind: 'text',
    text: `body-${index}`,
    reaction: null,
    state: 'accepted',
    transportId: `tid-${index}`,
    ...overrides,
  };
}

function makeOutbox(id: string, conversationId: string, components: Component[], overrides: Partial<Outbox> = {}): Outbox {
  const firstText = components.find(c => c.text)?.text ?? 'hello';
  return {
    id,
    accountId: 'a',
    conversationId,
    requestId: `req-${id}`,
    workflowVersion: 1,
    policyVersion: 1,
    action: { kind: 'text', text: firstText, reason: 'manual' },
    origin: 'owner_manual',
    state: 'accepted',
    components,
    quotedMessageId: null,
    grantId: null,
    units: components.length,
    transportId: components.find(c => c.transportId)?.transportId ?? null,
    authoredAs: 'owner_written',
    createdAt: 1000,
    ...overrides,
  };
}

function outboundMsg(id: string, conversationId: string, transportId: string, text: string, overrides: Partial<Message> = {}): Message {
  return {
    ...message(id, conversationId),
    transportId,
    direction: 'outbound',
    authorship: 'owner_written',
    text,
    source: 'live',
    ...overrides,
  };
}

function taskInput(conversationId: string, m: Message) {
  return {
    conversationId,
    contactId: conversationId,
    memberId: m.conversationId,
    messageId: m.id,
    displayVersion: historyDigest([m.id, m.text, m.editedAt ?? null, m.occurredAt, m.direction, m.authorship]),
  };
}

test('ownerProvenance uses covering outbox_transports_lookup index without scanning outbox or copying text', t => {
  const store = new SqliteStore();
  t.after(() => store.close());
  const db = store['db'];

  const cols = db.prepare('PRAGMA table_info(outbox_transports)').all().map(r => String(r.name));
  assert.deepEqual(cols, ['outbox_id', 'component_index', 'account_id', 'conversation_id', 'transport_id']);
  const tableSql = String(db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='outbox_transports'").get()?.sql ?? '');
  assert.match(tableSql, /WITHOUT ROWID/i);

  store.saveConversation({ ...chat(phone), mode: 'never_reply' });
  store.saveConversation({ ...chat(lidA), kind: 'unknown', excluded: true });
  store.saveWaAlias('a', lidA, phone);

  const insert = db.prepare('INSERT INTO outbox(id,account_id,conversation_id,payload) VALUES(?,?,?,?)');
  db.exec('BEGIN');
  for (let i = 0; i < 2000; i++) {
    const ob = makeOutbox(`ob-${i}`, phone, [makeComponent(i, { text: `msg-${i}`, transportId: `tid-${i}` })]);
    insert.run(ob.id, ob.accountId, ob.conversationId, JSON.stringify(ob));
  }
  db.exec('COMMIT');

  const prepare = db.prepare.bind(db);
  const plans: string[][] = [];
  t.mock.method(db, 'prepare', (sql: string) => {
    if (sql.includes('outbox_transports')) {
      const plan = prepare('EXPLAIN QUERY PLAN ' + sql).all('a', JSON.stringify([lidA, phone]), 'tid-1999');
      plans.push(plan.map(row => String(row.detail)));
    }
    return prepare(sql);
  });

  const lateMsg = outboundMsg(uuid1, phone, 'tid-1999', 'msg-1999');
  store.saveMessage(lateMsg);
  const source = store.tasks.source('a', taskInput(phone, lateMsg), 2000);
  const task = store.tasks.create('a', source, 'follow up', null, 2000);
  assert.deepEqual(store.tasks.get('a', task.id, 2001), task);

  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, phone, 'tid-0', 'msg-0'), [lidA, phone]), 'accepted');
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, phone, 'tid-absent', 'from-phone'), [lidA, phone]), 'phone');

  assert.ok(plans.length >= 3);
  for (const plan of plans) {
    assert.ok(
      plan.some(line => /SEARCH t USING COVERING INDEX outbox_transports_lookup \(account_id=\? AND conversation_id=\? AND transport_id=\?\)/.test(line)),
      plan.join('\n'),
    );
    assert.ok(
      plan.some(line => /SEARCH o USING INDEX sqlite_autoindex_outbox_1 \(id=\?\)/.test(line)),
      plan.join('\n'),
    );
    assert.ok(!plan.some(line => /SCAN outbox\b|outbox_conversation/.test(line)), plan.join('\n'));
  }
});

test('ownerProvenance preserves exact semantics for duplicates, multi-component sequences, aliases, unknown states and account isolation', t => {
  const store = new SqliteStore();
  t.after(() => store.close());
  store.saveConversation({ ...chat(phone), mode: 'never_reply' });
  store.saveConversation({ ...chat(lidA), kind: 'unknown', excluded: true });
  store.saveConversation({ ...chat(lidB), kind: 'unknown', excluded: true });
  store.saveConversation({ ...chat(phoneB), accountId: 'b', mode: 'never_reply' });
  store.saveWaAlias('a', lidA, phone);
  store.saveWaAlias('a', lidB, phone);
  const members = [lidA, lidB, phone];

  // 5-component sequence: late position index 4 matches; null transportId ignored
  store.saveOutbox(makeOutbox('seq5', phone, [
    makeComponent(0, { transportId: 'seq-0', text: 'p0' }),
    makeComponent(1, { transportId: null, state: 'queued', text: 'p1' }),
    makeComponent(2, { transportId: 'seq-2', text: 'p2' }),
    makeComponent(3, { transportId: 'seq-3', text: 'p3' }),
    makeComponent(4, { transportId: 'seq-4', text: 'p4' }),
  ]));
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 'seq-4', 'p4'), members), 'accepted');
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 'seq-4', 'wrong'), members), 'conflict');
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 'seq-4', 'p4', { source: 'backfill' }), members), 'conflict');

  // Old/unexpected persisted record with >5 components (index 6)
  const db = store['db'];
  const sevenParts = Array.from({ length: 7 }, (_, i) => makeComponent(i, { transportId: `wide-${i}`, text: `w${i}` }));
  db.prepare('INSERT INTO outbox(id,account_id,conversation_id,payload) VALUES(?,?,?,?)')
    .run('wide', 'a', phone, JSON.stringify({ ...makeOutbox('wide', phone, [sevenParts[0]!]), components: sevenParts }));
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 'wide-6', 'w6'), members), 'accepted');

  // Two components with the same transportId in the SAME outbox => conflict
  store.saveOutbox(makeOutbox('dup-same', phone, [
    makeComponent(0, { transportId: 'dup-in-one', text: 'hello' }),
    makeComponent(1, { transportId: 'dup-in-one', text: 'hello' }),
  ]));
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 'dup-in-one', 'hello'), members), 'conflict');

  // Duplicate across two outboxes on different aliases in the same group => conflict
  store.saveOutbox(makeOutbox('dup-a', phone, [makeComponent(0, { transportId: 'dup-alias', text: 'hi' })]));
  store.saveOutbox(makeOutbox('dup-b', lidA, [makeComponent(0, { transportId: 'dup-alias', text: 'hi' })]));
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 'dup-alias', 'hi'), members), 'conflict');

  // Single match on alias lidB: accepted only when message belongs to lidB, conflict for phone
  store.saveOutbox(makeOutbox('only-lid', lidB, [makeComponent(0, { transportId: 'lid-tid', text: 'via-lid' })]));
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, lidB, 'lid-tid', 'via-lid'), members), 'accepted');
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 'lid-tid', 'via-lid'), members), 'conflict');

  // Unknown provenance / non-manual / non-owner / non-text states MUST conflict (never treated as phone)
  store.saveOutbox(makeOutbox('unknown-state', phone, [makeComponent(0, { transportId: 'tid-unk', state: 'unknown', text: 'u' })]));
  store.saveOutbox(makeOutbox('assistant-origin', phone, [makeComponent(0, { transportId: 'tid-asst', text: 'a' })], { origin: 'assistant_auto' }));
  store.saveOutbox(makeOutbox('edited-author', phone, [makeComponent(0, { transportId: 'tid-edit', text: 'e' })], { authoredAs: 'owner_edited_assistant' }));
  store.saveOutbox(makeOutbox('reaction-kind', phone, [makeComponent(0, { transportId: 'tid-rxn', kind: 'reaction', text: null, reaction: { targetMessageId: 'm1', emoji: '👍' } })]));
  for (const [tid, text] of [['tid-unk', 'u'], ['tid-asst', 'a'], ['tid-edit', 'e'], ['tid-rxn', '👍']] as const) {
    assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, tid, text), members), 'conflict');
  }

  // Cross-account isolation: same conversationId & transportId in account 'b' must not match or conflict for account 'a'
  store.saveOutbox(makeOutbox('other-acct', phoneB, [makeComponent(0, { transportId: 'seq-4', text: 'p4' })], { accountId: 'b' }));
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 'seq-4', 'p4'), [...members, phoneB]), 'accepted');
  store.saveOutbox(makeOutbox('only-b', phoneB, [makeComponent(0, { transportId: 'only-in-b', text: 'x' })], { accountId: 'b' }));
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phoneB, 'only-in-b', 'x'), [phoneB]), 'phone');
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phoneB, 'only-in-b', 'x', { accountId: 'b' }), [phoneB]), 'accepted');
});

test('existing DB upgrades atomically via one-time backfill and re-open performs zero backfill writes', () => {
  const dir = mkdtempSync(join(tmpdir(), 'otherme-prov-upgrade-'));
  const file = join(dir, 'test.sqlite');
  let store: SqliteStore | undefined;
  try {
    store = new SqliteStore(file);
    store.saveConversation({ ...chat(phone), mode: 'never_reply' });
    store.saveConversation({ ...chat(lidA), kind: 'unknown', excluded: true });
    store.saveWaAlias('a', lidA, phone);

    // Populate outbox then simulate a pre-migration DB (no outbox_transports table or triggers)
    const db = store['db'];
    db.exec(`DROP TRIGGER IF EXISTS outbox_transports_insert;
      DROP TRIGGER IF EXISTS outbox_transports_update;
      DROP TRIGGER IF EXISTS outbox_transports_delete;
      DROP TABLE IF EXISTS outbox_transports;`);

    const insert = db.prepare('INSERT INTO outbox(id,account_id,conversation_id,payload) VALUES(?,?,?,?)');
    db.exec('BEGIN');
    for (let i = 0; i < 500; i++) {
      const ob = makeOutbox(`pre-${i}`, phone, [
        makeComponent(0, { transportId: i % 10 === 0 ? null : `pre-tid-${i}`, text: `pre-${i}` }),
      ]);
      insert.run(ob.id, ob.accountId, ob.conversationId, JSON.stringify(ob));
    }
    // Pre-existing duplicate in one outbox + unknown state + malformed non-array components
    const dup = makeOutbox('pre-dup', phone, [
      makeComponent(0, { transportId: 'pre-dup-tid', text: 'dup' }),
      makeComponent(1, { transportId: 'pre-dup-tid', text: 'dup' }),
    ]);
    insert.run(dup.id, dup.accountId, dup.conversationId, JSON.stringify(dup));
    const unk = makeOutbox('pre-unk', lidA, [makeComponent(0, { transportId: 'pre-unk-tid', state: 'unknown', text: 'u' })]);
    insert.run(unk.id, unk.accountId, unk.conversationId, JSON.stringify(unk));
    insert.run('pre-odd', 'a', phone, JSON.stringify({ components: [null, 'str', { transportId: 123 }] }));
    db.exec('COMMIT');

    const msg = outboundMsg(uuid1, phone, 'pre-tid-499', 'pre-499');
    store.saveMessage(msg);
    store.close();
    store = undefined;

    // Upgrade open: backfills existing rows atomically
    store = new SqliteStore(file);
    const upgradedCount = Number(store['db'].prepare('SELECT COUNT(*) AS n FROM outbox_transports').get()?.n);
    assert.equal(upgradedCount, 450 + 2 + 1);
    const triggers = store['db'].prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'outbox_transports_%' ORDER BY name")
      .all().map(r => String(r.name));
    assert.deepEqual(triggers, ['outbox_transports_delete', 'outbox_transports_insert', 'outbox_transports_update']);

    assert.equal(store.tasks['ownerProvenance'](msg, [lidA, phone]), 'accepted');
    assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, phone, 'pre-dup-tid', 'dup'), [lidA, phone]), 'conflict');
    assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, lidA, 'pre-unk-tid', 'u'), [lidA, phone]), 'conflict');
    assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, phone, 'pre-tid-0', 'pre-0'), [lidA, phone]), 'phone');
    const source = store.tasks.source('a', taskInput(phone, msg), 2000);
    const task = store.tasks.create('a', source, 'survived upgrade', null, 2000);

    // Re-open: already migrated, MUST NOT scan/backfill outbox again (0 total_changes on startup)
    store.close();
    store = undefined;
    store = new SqliteStore(file);
    assert.equal(Number(store['db'].prepare('SELECT total_changes() AS n').get()?.n), 0);
    assert.deepEqual(store.tasks.get('a', task.id, 2001), task);
    assert.equal(store.tasks['ownerProvenance'](msg, [lidA, phone]), 'accepted');
  } finally {
    store?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('triggers stay consistent across outbox inserts, updates, deletions and rolled-back transactions', t => {
  const store = new SqliteStore();
  t.after(() => store.close());
  store.saveConversation({ ...chat(phone), mode: 'never_reply' });
  store.saveConversation({ ...chat(lidA), kind: 'unknown', excluded: true });
  store.saveWaAlias('a', lidA, phone);
  const db = store['db'];
  const members = [lidA, phone];
  const indexedRows = (outboxId: string) =>
    db.prepare('SELECT component_index,account_id,conversation_id,transport_id FROM outbox_transports WHERE outbox_id=? ORDER BY component_index').all(outboxId);

  // Queued insert (null transportId) => 0 index rows
  const base = makeOutbox('ob-live', phone, [makeComponent(0, { state: 'queued', transportId: null, text: 'hello' })], { state: 'queued' });
  store.saveOutbox(base);
  assert.deepEqual(indexedRows('ob-live'), []);
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 't1', 'hello'), members), 'phone');

  // Update adds transportId => indexed and accepted
  const accepted = makeOutbox('ob-live', phone, [makeComponent(0, { state: 'accepted', transportId: 't1', text: 'hello' })]);
  store.saveOutbox(accepted);
  assert.equal(indexedRows('ob-live').length, 1);
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 't1', 'hello'), members), 'accepted');

  // Create a task backed by the accepted outbox, then verify rollback leaves index & task intact
  const msg = outboundMsg(uuid1, phone, 't1', 'hello');
  store.saveMessage(msg);
  const task = store.tasks.create('a', store.tasks.source('a', taskInput(phone, msg), 2000), 'do thing', null, 2000);

  assert.throws(() => store.transaction(() => {
    store.saveOutbox(makeOutbox('ob-live', phone, [makeComponent(0, { state: 'accepted', transportId: 't-rolled', text: 'hello' })]));
    assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 't-rolled', 'hello'), members), 'accepted');
    assert.equal(store.tasks['ownerProvenance'](msg, members), 'phone');
    throw new Error('force rollback');
  }), /force rollback/);
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid1, phone, 't-rolled', 'hello'), members), 'phone');
  assert.equal(store.tasks['ownerProvenance'](msg, members), 'accepted');
  assert.deepEqual(store.tasks.get('a', task.id, 2001), task);

  // Update replaces transportId t1 -> t2, then adds duplicate t2, then removes duplicate
  store.saveOutbox(makeOutbox('ob-live', phone, [makeComponent(0, { state: 'accepted', transportId: 't2', text: 'hello' })]));
  assert.equal(store.tasks['ownerProvenance'](msg, members), 'phone');
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, phone, 't2', 'hello'), members), 'accepted');
  assert.equal(store.tasks.get('a', task.id, 2002), undefined);

  store.saveOutbox(makeOutbox('ob-live', phone, [
    makeComponent(0, { state: 'accepted', transportId: 't2', text: 'hello' }),
    makeComponent(1, { state: 'accepted', transportId: 't2', text: 'hello' }),
  ]));
  assert.equal(indexedRows('ob-live').length, 2);
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, phone, 't2', 'hello'), members), 'conflict');

  store.saveOutbox(makeOutbox('ob-live', phone, [
    makeComponent(0, { state: 'accepted', transportId: 't2', text: 'hello' }),
    makeComponent(1, { state: 'accepted', transportId: 't3', text: 'world' }),
  ]));
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, phone, 't2', 'hello'), members), 'accepted');
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, phone, 't3', 'world'), members), 'accepted');

  // Direct SQL UPDATE of conversation_id and id updates outbox_transports cleanly
  db.prepare('UPDATE outbox SET id=?, conversation_id=? WHERE id=?').run('ob-renamed', lidA, 'ob-live');
  assert.deepEqual(indexedRows('ob-live'), []);
  assert.equal(indexedRows('ob-renamed').length, 2);
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, lidA, 't2', 'hello'), members), 'accepted');
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, phone, 't2', 'hello'), members), 'conflict');

  // Rolled-back DELETE keeps index rows
  db.exec('BEGIN');
  db.prepare('DELETE FROM outbox WHERE id=?').run('ob-renamed');
  assert.deepEqual(indexedRows('ob-renamed'), []);
  db.exec('ROLLBACK');
  assert.equal(indexedRows('ob-renamed').length, 2);

  // Committed DELETE removes index rows
  db.prepare('DELETE FROM outbox WHERE id=?').run('ob-renamed');
  assert.deepEqual(indexedRows('ob-renamed'), []);
  assert.equal(store.tasks['ownerProvenance'](outboundMsg(uuid2, lidA, 't2', 'hello'), members), 'phone');
});
