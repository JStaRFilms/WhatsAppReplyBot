import assert from 'node:assert/strict';
import test from 'node:test';
import { historyDigest, SqliteStore, Workflow, type Message } from '@replybot/core';
import { proto } from '@whiskeysockets/baileys';
import { chat } from '../../../packages/core/test/fixtures.ts';
import { inspectHistoryRaw, normalizeWhatsApp } from '../src/whatsapp-normalize.ts';

const phone='123@s.whatsapp.net',lid='345@lid';
const key={remoteJid:phone,id:'event',fromMe:false};
const envelope={key,messageTimestamp:2,message:{conversation:'hello'}};
function encode(raw:proto.IWebMessageInfo=envelope) {
  return JSON.stringify({protobuf:Buffer.from(proto.WebMessageInfo.encode(raw).finish()).toString('base64')});
}
const input=(m:Message)=>({conversationId:phone,contactId:phone,memberId:m.conversationId,messageId:m.id,
  displayVersion:historyDigest([m.id,m.text,m.editedAt ?? null,m.occurredAt,m.direction,m.authorship])});
const changed={code:'task_source_changed',status:409};
function fixture() {
  const store=new SqliteStore();store.inspectHistoryRaw=inspectHistoryRaw;
  store.saveConversation({...chat(phone),mode:'never_reply'});
  return store;
}

for(const [kind,raw] of Object.entries({
  missingAuthor:{...envelope,key:{remoteJid:phone,id:key.id}},
  bot:{...envelope,message:{...envelope.message,messageContextInfo:{botMetadata:{}}}},
}))test(`task evidence rejects ${kind} on backfill`,t=>{
  const store=fixture();t.after(()=>store.close());
  const m=normalizeWhatsApp(raw,'a',phone,'backfill');assert.ok(m);
  store.saveMessage(m);store.saveWaMessage('a',phone,key.id,encode(raw));
  assert.throws(()=>store.tasks.source('a',input(m),3000),changed);
});

test('requires matching raw text, chat, timestamp, direction and transport, including raw-only aliases',t=>{
  const store=fixture();t.after(()=>store.close());
  const m=normalizeWhatsApp(envelope,'a',phone,'backfill');assert.ok(m);store.saveMessage(m);
  const source=()=>store.tasks.source('a',input(m),3000);
  assert.throws(source,changed);
  for (const raw of [encode({...envelope,message:{conversation:'other'}}),encode({...envelope,messageTimestamp:3}),
    ...[{id:'other'},{remoteJid:lid},{fromMe:true}].map(patch=>encode({...envelope,key:{...key,...patch}}))]) {
    store.saveWaMessage('a',phone,key.id,raw);assert.throws(source,changed);
  }
  store.saveWaMessage('a',phone,key.id,encode());
  const token=source(),task=store.tasks.create('a',token,'private',null,3000);
  store.saveWaMessage('b',lid,key.id,JSON.stringify({deleted:true}));
  store.saveWaMessage('a',lid,key.id,encode({...envelope,key:{...key,remoteJid:lid},ephemeralDuration:10}));
  assert.deepEqual(store.tasks.get('a',task.id,3001),task);
  store.saveWaAlias('a',lid,phone);
  assert.equal(store.tasks.get('a',task.id,3001),undefined);
  assert.throws(()=>store.tasks.create('a',token,'stale',null,3001),changed);
});

test('an alias conflict signals task erasure without changing the source epoch or another account',t=>{
  const store=fixture();t.after(()=>store.close());
  store.saveWaAlias('a',lid,phone);
  const m=normalizeWhatsApp(envelope,'a',phone,'backfill');assert.ok(m);
  store.saveMessage(m);store.saveWaMessage('a',phone,key.id,encode());
  const task=store.tasks.create('a',store.tasks.source('a',input(m),3000),'private',null,3000);
  const epoch=store.historyGroup('a',phone).sourceEpoch;
  const before=store.tasks.erasureVersion('a'),other=store.tasks.erasureVersion('b');
  store.saveWaMessage('a',lid,key.id,encode({...envelope,message:{conversation:'different'}}));
  assert.equal(store.historyGroup('a',phone).sourceEpoch,epoch);
  assert.notEqual(store.tasks.erasureVersion('a'),before);
  assert.equal(store.tasks.erasureVersion('b'),other);
  assert.equal(store.tasks.get('a',task.id,3001),undefined);
});

test('verified alias member, not the canonical chat, owns the displayed message',t=>{
  const store=fixture();t.after(()=>store.close());
  const raw={...envelope,key:{...key,remoteJid:lid,fromMe:true}};
  store.saveConversation({...chat(lid),kind:'unknown',excluded:true});store.saveWaAlias('a',lid,phone);
  const m=normalizeWhatsApp(raw,'a',lid,'live');assert.ok(m);store.saveMessage(m);store.saveWaMessage('a',lid,key.id,encode(raw));
  assert.throws(()=>store.tasks.source('a',{...input(m),memberId:phone},3000),changed);
  const task=store.tasks.create('a',store.tasks.source('a',input(m),3000),'x',null,3000);
  store.saveWaMessage('a',phone,key.id,encode({...envelope,key:{...key,fromMe:true}}));
  assert.deepEqual(store.tasks.get('a',task.id,3000),task);
  store.saveWaMessage('a',phone,key.id,JSON.stringify({historyConflict:true}));
  assert.equal(store.tasks.get('a',task.id,3001),undefined);
});

test('accepted manual send needs no echo, survives receipt and matching echo, loses eligibility on conflicting echo',async t=>{
  const store=fixture();t.after(()=>store.close());
  const flow=new Workflow(store,'a',()=>2555);
  const out=flow.manualSend(phone,{kind:'text',text:'hello',reason:'manual'},'request');
  await flow.dispatch(out.id,async()=>({state:'accepted',transportId:key.id}));
  const m=store.messages('a',phone)[0];assert.ok(m);
  const task=store.tasks.create('a',store.tasks.source('a',input(m),3000),'x',null,3000);
  store.observeOutgoingReceipt('a',phone,key.id,{level:'read',source:'wa_status',observedAt:3001});
  const raw={...envelope,key:{...key,fromMe:true}};
  store.saveWaMessage('a',phone,key.id,encode(raw));
  assert.deepEqual(store.tasks.get('a',task.id,3002),task);
  store.saveWaMessage('a',phone,key.id,encode({...raw,message:{conversation:'different'}}));
  assert.equal(store.tasks.get('a',task.id,3003),undefined);
});
