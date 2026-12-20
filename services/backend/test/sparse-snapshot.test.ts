import test from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { Message, SqliteStore, Workflow } from '@replybot/core';
import { ClientSnapshot } from '@replybot/core/api';
import { createApp } from '../src/server.ts';
import { fixture, accountId, now, phone } from './snapshot-fixture.ts';

for (const dense of [false,true]) test(`${dense ? 'dense 200000-message' : 'sparse 3437-contact'} snapshot reuses account and group reads`, async t => {
  const store=fixture(dense);
  const app=createApp({store,accountId,token:'synthetic',seed:false,now:()=>now});
  try {
    await app.ready();
    const db=store['db'],prepare=db.prepare.bind(db);
    let total=0,conversations=0,outboxes=0,aliasScans=0,latest=0;
    t.mock.method(db,'prepare',(sql:string)=>{
      total++;
      // Abort the original quadratic path early, without a wall-clock threshold.
      if(total>10000)throw new Error('snapshot SQL budget exceeded');
      if(sql==='SELECT payload FROM conversations WHERE account_id=? ORDER BY rowid')conversations++;
      if(sql==='SELECT payload FROM outbox WHERE account_id=? ORDER BY rowid')outboxes++;
      if(sql.startsWith('SELECT alias FROM wa_aliases'))aliasScans++;
      if(sql.startsWith('SELECT result.payload'))latest++;
      return prepare(sql);
    });
    const result=await app.inject({url:'/v1/snapshot',headers:{authorization:'Bearer synthetic'}});
    assert.equal(result.statusCode,200,result.body);
    const body=result.json();
    assert.equal(body.conversations.length,dense?100:3437);
    assert.equal(body.historyGroups.length,dense?100:3437,'empty legacy conversations remain visible');
    assert.equal(body.lastMessages.length,dense?100:345);
    assert.equal(body.drafts.length,dense?0:166);
    assert.equal(body.outbox.length,dense?0:135);
    assert.equal(conversations,1); assert.equal(outboxes,1); assert.equal(aliasScans,0);
    assert.equal(latest,1,'reuse the bounded latest query across populated groups');
    assert.ok(total<3500,`${total} SQL preparations`);
    assert.equal(body.unreadCounts[phone(0)],dense?2000:275);
    assert.equal(body.historyGroups.at(-1).lastMessageId,dense?'synthetic-199999':null);
    assert.equal(body.lastMessages.find((m:{conversationId:string})=>m.conversationId===phone(0)).id,dense?'synthetic-199900':'synthetic-274');
  } finally { t.mock.restoreAll(); await app.close(); }
});

test('many-contact policy listing projects physical outboxes only once', t => {
  const store=fixture();
  try {
    const flow=new Workflow(store,accountId,()=>now);
    const db=store['db'],prepare=db.prepare.bind(db);let outboxes=0,total=0;
    t.mock.method(db,'prepare',(sql:string)=>{
      if(++total>10000)throw new Error('policy SQL budget exceeded');
      if(sql==='SELECT payload FROM outbox WHERE account_id=? ORDER BY rowid')outboxes++;
      return prepare(sql);
    });
    assert.equal(flow.effectiveConversations().length,3437);
    assert.equal(outboxes,1); assert.ok(total<1000,`${total} SQL preparations`);
  } finally { t.mock.restoreAll(); store.close(); }
});

test('large snapshot benchmark covers permitted hours, JSON serialization and gzip', async t => {
  const store = fixture(false, { timezone: 'UTC', start: 0, end: 23 });
  const app = createApp({ store, accountId, token: 'synthetic', seed: false, now: () => now });
  const poll = (encoding: string) => app.inject({ url: '/v1/snapshot', headers: { authorization: 'Bearer synthetic', 'accept-encoding': encoding } });
  try {
    const hourFormats = t.mock.getter(Intl.DateTimeFormat.prototype, 'format');
    assert.equal((await poll('gzip')).statusCode, 200, 'warm synthetic snapshot');
    assert.equal(hourFormats.mock.callCount(), 1, 'one timezone conversion for 3437 contacts at the same instant');
    hourFormats.mock.restore();
    const start = performance.now();
    const plain = await poll('gzip;q=0');
    const elapsedPlain = performance.now() - start;
    const startGzip = performance.now();
    const zipped = await poll('gzip');
    t.diagnostic(`3437 contacts: JSON ${elapsedPlain.toFixed(1)} ms, JSON + gzip ${(performance.now() - startGzip).toFixed(1)} ms`);
    for (const result of [plain, zipped]) {
      assert.equal(result.statusCode, 200);
      assert.equal(result.headers['cache-control'], 'no-store');
      assert.deepEqual(new Set(String(result.headers.vary).split(/,\s*/)), new Set(['Origin', 'Accept-Encoding']));
    }
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(zipped.headers['content-encoding'], 'gzip');
    assert.ok(zipped.rawPayload.byteLength < plain.rawPayload.byteLength / 3, `expected >3x compression (${zipped.rawPayload.byteLength} vs ${plain.rawPayload.byteLength})`);
    const body = ClientSnapshot.parse(plain.json());
    assert.equal(body.conversations.length, 3437);
    assert.equal(body.latestTenIds.length, 10);
    assert.deepEqual(body, plain.json());
    assert.deepEqual(JSON.parse(gunzipSync(zipped.rawPayload).toString('utf8')), body);
  } finally { await app.close(); }
});

test('snapshot reflects writes and clock boundaries on the next poll', async () => {
  let at = Date.UTC(2026, 0, 1, 12);
  const store = new SqliteStore(), id = phone(0);
  store.saveConversation({ id, accountId, contactId: id, name: 'Invented contact', kind: 'direct', mode: null,
    excluded: false, control: 'assistant_allowed', workflowVersion: 1, policyVersion: 1, lastHumanActivityAt: 0,
    hours: { timezone: 'UTC', start: 12, end: 13 }, pause: { until: at + 1000, indefinite: false, handover: false,
      composing: false, typingUntil: null, sending: false, catchUpMessageId: null } });
  const app = createApp({ store, accountId, token: 'synthetic', seed: false, now: () => at });
  const poll = async () => {
    const result = await app.inject({ url: '/v1/snapshot', headers: { authorization: 'Bearer synthetic' } });
    assert.equal(result.statusCode, 200, result.body);
    assert.equal(result.headers['cache-control'], 'no-store');
    const snapshot = ClientSnapshot.parse(result.json());
    assert.equal(snapshot.serverTime, at);
    return snapshot;
  };
  try {
    const held = await poll();
    assert.equal(held.conversations[0]?.control, 'manual');
    assert.equal(held.historyGroups?.[0]?.aiBlocked, true);
    at += 1000;
    const ready = await poll();
    assert.equal(ready.conversations[0]?.control, 'assistant_allowed');
    assert.equal(ready.historyGroups?.[0]?.aiBlocked, false);
    assert.deepEqual(ready.latestTenIds, [id]);

    const inbound = Message.parse({ id: 'synthetic-inbound', transportId: 'invented-inbound', accountId, conversationId: id,
      direction: 'inbound', authorship: 'contact_written', text: 'Invented arrival', occurredAt: at, source: 'live',
      quotedMessageId: null, statusReply: false, statusContext: null, media: null, reaction: null });
    store.saveMessage(inbound);
    const conversation = store.conversation(accountId, id); assert.ok(conversation);
    store.saveConversation({ ...conversation, name: 'Updated synthetic contact' });
    store.saveModelConsent(accountId, true);
    const received = await poll();
    assert.equal(received.lastMessages[0]?.id, inbound.id);
    assert.equal(received.unreadCounts[id], 1);
    assert.equal(received.conversations[0]?.name, 'Updated synthetic contact');
    assert.equal(received.modelConsent, true);

    store.markViewed(accountId, id, inbound.id);
    const outbound = { ...inbound, id: 'synthetic-outbound', transportId: 'invented-outbound',
      direction: 'outbound', authorship: 'owner_written', occurredAt: at + 1 } satisfies Message;
    store.saveMessage(outbound);
    assert.equal((await poll()).lastMessages[0]?.outgoingReceipt, undefined);
    assert.equal(store.observeOutgoingReceipt(accountId, id, outbound.transportId, { level: 'read', source: 'wa_status', observedAt: at + 2 }), true);
    const seen = await poll();
    assert.equal(seen.unreadCounts[id], undefined);
    assert.equal(seen.lastMessages[0]?.outgoingReceipt?.level, 'read');

    at = Date.UTC(2026, 0, 1, 13);
    const closed = await poll();
    assert.deepEqual(closed.latestTenIds, []);
    assert.equal(closed.historyGroups?.[0]?.aiBlocked, true);
  } finally { await app.close(); }
});
