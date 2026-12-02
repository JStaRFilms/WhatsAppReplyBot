import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore, type Conversation, type Draft, type Message } from '@replybot/core';
import { ClientSnapshot, DismissAllDraftsResult, MessageMutationResult } from '@replybot/core/api';
import { createApp } from '../src/server.ts';

const chat = '15550000001@s.whatsapp.net';
const profileScope = {profileId:'synthetic',accountId:'test',revision:4};
const headers = {authorization:'Bearer test-owner','x-otherme-profile':'synthetic','x-otherme-revision':'4'};
const action = {kind:'text',text:'Synthetic draft',reason:'Synthetic reason'} as const;
const conversation = (id: string, accountId = 'test'): Conversation => ({id,accountId,contactId:id,name:'Test chat',kind:'direct',
  mode:'draft_only',excluded:false,control:'assistant_allowed',workflowVersion:1,policyVersion:1,lastHumanActivityAt:0,hours:null});
const message = (id: string, direction: Message['direction'], conversationId = chat, accountId = 'test'): Message => ({id,accountId,
  conversationId,transportId:id,direction,authorship:direction === 'outbound' ? 'owner_written' : 'contact_written',text:'Original '+id,
  occurredAt:1000,source:'live',quotedMessageId:null,statusReply:false,statusContext:null,media:null,reaction:null});
const draft = (id: string, state: Draft['state']): Draft => ({id,state,accountId:'test',conversationId:chat,triggerMessageId:'inbound',
  workflowVersion:1,policyVersion:1,revision:1,action,createdAt:1000,edited:false});
const path = '/v1/conversations/'+encodeURIComponent(chat);

test('authenticated scoped edit/delete and bulk dismiss contracts support demo history and request replay', async t => {
  const store = new SqliteStore();
  const app = createApp({store,token:'test-owner',profileScope,accountId:'test',seed:false,now:() => 10000});
  t.after(() => app.close());
  const foreign = '15550000002@s.whatsapp.net';
  store.saveConversation(conversation(chat));store.saveConversation(conversation(foreign,'other'));
  store.saveMessage(message('inbound','inbound'));store.saveMessage(message('sent','outbound'));
  store.saveMessage(message('foreign','outbound',foreign,'other'));
  for (const [id,state] of [['pending','pending'],['stale','stale'],['handover','needs_owner']] as const) store.saveDraft(draft(id,state));
  const post = (suffix: string, payload: object, auth = headers) => app.inject({method:'POST',url:path+suffix,headers:auth,payload});
  const snap = async () => ClientSnapshot.parse((await app.inject({url:'/v1/snapshot',headers})).json());
  assert.equal((await post('/messages/sent/edit',{requestId:'edit',text:'Test edit'},{...headers,authorization:''})).statusCode,401);
  assert.equal((await post('/messages/sent/delete',{requestId:'delete'},{...headers,'x-otherme-revision':'3'})).statusCode,409);
  assert.equal((await post('/messages/sent/edit',{requestId:'bad',text:'   '})).statusCode,422);
  assert.equal((await post('/messages/sent/edit',{requestId:'bad',text:'x'.repeat(4001)})).statusCode,422);
  assert.equal((await post('/messages/inbound/delete',{requestId:'wrong'})).statusCode,422);
  assert.equal((await post('/messages/foreign/edit',{requestId:'foreign',text:'Test'})).statusCode,404);
  const dismissed = await post('/drafts/dismiss-all',{requestId:'dismiss'});
  assert.equal(dismissed.statusCode,200);
  assert.deepEqual(DismissAllDraftsResult.parse(dismissed.json()),{dismissedCount:2,draftIds:['pending','stale']});
  assert.equal(store.draft('test','handover')?.state,'needs_owner');
  assert.deepEqual((await post('/drafts/dismiss-all',{requestId:'dismiss'})).json(),dismissed.json());
  const start = (await snap()).historyVersions[chat] ?? 0;
  const edited = await post('/messages/sent/edit',{requestId:'edit',text:'   Trimmed text  '});
  assert.equal(edited.statusCode,200);
  assert.deepEqual(MessageMutationResult.parse(edited.json()),{state:'accepted',simulated:true,messageId:'sent'});
  const updated = await snap();
  assert.ok((updated.historyVersions[chat] ?? 0) > start);
  assert.equal(store.message('test','sent')?.editedAt,10000);
  assert.equal(store.message('test','sent')?.text,'Trimmed text');
  assert.equal((await post('/messages/sent/edit',{requestId:'edit',text:'Conflicting text'})).json().error,'request_id_conflict');
  const deleted = await post('/messages/sent/delete',{requestId:'delete'});
  assert.deepEqual(deleted.json(),edited.json());
  const latest = await snap();
  assert.ok((latest.historyVersions[chat] ?? 0) > (updated.historyVersions[chat] ?? 0));
  assert.equal(latest.lastMessages.find(m => m.id === 'sent')?.deleted,true);
  assert.deepEqual((await post('/messages/sent/delete',{requestId:'delete'})).json(),deleted.json());
  assert.equal((await post('/messages/sent/edit',{requestId:'edit-after-delete',text:'Resurrect'})).statusCode,422);
  assert.equal((await post('/manual-send',{requestId:'remove-reaction',action:{kind:'reaction',reason:'Remove reaction',reaction:{targetMessageId:'inbound',emoji:''}}})).json().outbox.state,'accepted');
});

test('dismiss-stale requires owner scope and replays its account-wide result', async t => {
  const store = new SqliteStore();
  const app = createApp({store,token:'test-owner',profileScope,accountId:'test',seed:false});
  t.after(() => app.close());
  const second = '15550000002@s.whatsapp.net';
  store.saveConversation(conversation(chat));
  store.saveConversation(conversation(second));
  for (const entry of [draft('first','stale'),{...draft('second','stale'),conversationId:second},
    draft('pending','pending'),draft('handover','needs_owner')]) store.saveDraft(entry);
  const post = (payload: object, auth = headers) => app.inject({method:'POST',url:'/v1/drafts/dismiss-stale',headers:auth,payload});
  assert.equal((await post({requestId:'valid'},{...headers,authorization:''})).statusCode,401);
  assert.equal((await post({requestId:'valid'},{...headers,'x-otherme-revision':'3'})).statusCode,409);
  for (const input of [{},{requestId:''},{requestId:'x'.repeat(97)},{requestId:'valid',conversationId:chat}]) {
    assert.equal((await post(input)).statusCode,422);
  }
  assert.equal(store.draft('test','first')?.state,'stale');
  const input = {requestId:'x'.repeat(96)};
  const dismissed = await post(input);
  assert.equal(dismissed.statusCode,200);
  assert.deepEqual(DismissAllDraftsResult.parse(dismissed.json()),{dismissedCount:2,draftIds:['first','second']});
  assert.equal(store.draft('test','pending')?.state,'pending');
  assert.equal(store.draft('test','handover')?.state,'needs_owner');
  assert.deepEqual((await post(input)).json(),dismissed.json());
  const conflict = await app.inject({method:'POST',url:path+'/drafts/dismiss-all',headers,payload:input});
  assert.equal(conflict.statusCode,409);
  assert.deepEqual(conflict.json(),{error:'request_id_conflict'});
  assert.deepEqual((await post({requestId:'y'})).json(),{dismissedCount:0,draftIds:[]});
});

test('live mutation does not reserve a failed offline preflight', async t => {
  const store = new SqliteStore();store.saveConversation(conversation(chat));store.saveMessage(message('sent','outbound'));
  const app = createApp({store,token:'test-owner',profileScope,accountId:'test',whatsapp:{authDir:'unused-test-path'}});
  t.after(() => app.close());
  const response = await app.inject({method:'POST',url:path+'/messages/sent/edit',headers,payload:{requestId:'edit',text:'Offline'}});
  assert.equal(response.statusCode,503);
  assert.deepEqual(response.json(),{error:'whatsapp_not_connected'});
  assert.equal(store.request('test','edit'),undefined);
});
