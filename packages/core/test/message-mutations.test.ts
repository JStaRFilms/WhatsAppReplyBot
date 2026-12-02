import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Action, SqliteStore, Workflow, type Conversation, type Draft, type Message } from '../src/index.ts';

const chat = '15550000001@s.whatsapp.net';
const lid = '123@lid';
const other = '15550000002@s.whatsapp.net';
const conversation = (id: string, accountId = 'a'): Conversation => ({id,accountId,contactId:id,name:'Synthetic',
  kind:id === lid ? 'unknown' : 'direct',mode:'draft_only',excluded:false,control:'assistant_allowed',
  workflowVersion:1,policyVersion:1,lastHumanActivityAt:0,hours:null});
const outgoing = (id: string, conversationId = chat): Message => ({id,accountId:'a',conversationId,transportId:'target',
  direction:'outbound',authorship:'assistant_written',text:'Original assistant text',occurredAt:1000,source:'live',
  quotedMessageId:null,statusReply:false,statusContext:null,media:null,reaction:null});
const action = {kind:'text',text:'Synthetic draft',reason:'Synthetic reason'} as const;
const draft = (id: string, conversationId: string, state: Draft['state']): Draft => ({id,accountId:'a',conversationId,state,
  triggerMessageId:'input',workflowVersion:1,policyVersion:1,revision:1,action,createdAt:1000,edited:false});

test('bulk dismiss is atomic, group-scoped and request-idempotent, and leaves handover and unknown delivery alone', async t => {
  const store = new SqliteStore();
  t.after(() => store.close());
  for (const id of [chat,lid,other]) store.saveConversation(conversation(id));
  const flow = new Workflow(store,'a',() => 10000);
  flow.verifyAlias(lid,chat);
  const manual = flow.manualSend(chat,action,'manual');
  const unknown = await flow.dispatch(manual.id,async () => ({state:'unknown'}));
  for (const d of [draft('alias',lid,'stale'),draft('pending',chat,'pending'),draft('handover',chat,'needs_owner'),
    draft('approved',chat,'approved'),draft('other',other,'pending')]) store.saveDraft(d);
  const saveDraft = store.saveDraft.bind(store);
  const fault = t.mock.method(store,'saveDraft',(record: Draft) => {
    if (record.id === 'pending') throw new Error('test write failure');
    saveDraft(record);
  });
  assert.throws(() => flow.dismissAllDrafts(chat,'dismiss'),/test write failure/);
  assert.equal(store.draft('a','alias')?.state,'stale');
  assert.equal(store.request('a','dismiss'),undefined);
  fault.mock.restore();
  const result = flow.dismissAllDrafts(chat,'dismiss');
  assert.deepEqual(result,{dismissedCount:2,draftIds:['alias','pending']});
  store.saveDraft(draft('new',chat,'pending'));
  assert.deepEqual(flow.dismissAllDrafts(chat,'dismiss'),result);
  assert.equal(store.draft('a','new')?.state,'pending');
  assert.equal(store.draft('a','handover')?.state,'needs_owner');
  assert.equal(store.draft('a','approved')?.state,'approved');
  assert.equal(store.draft('a','other')?.state,'pending');
  assert.deepEqual(store.outbox('a',manual.id),unknown);
  assert.throws(() => flow.dismissAllDrafts(other,'dismiss'),/request_id_conflict/);
});

test('dismiss stale is atomic and request-idempotent across chats in the active account only', async t => {
  const store = new SqliteStore();
  t.after(() => store.close());
  for (const id of [chat,lid,other]) store.saveConversation(conversation(id));
  const foreign = '15550000003@s.whatsapp.net';
  store.saveConversation(conversation(foreign,'foreign'));
  const flow = new Workflow(store,'a',() => 10000);
  flow.verifyAlias(lid,chat);
  const queued = flow.manualSend(chat,action,'manual');
  for (const entry of [draft('alias-stale',lid,'stale'),draft('other-stale',other,'stale'),draft('pending',chat,'pending'),
    draft('handover',chat,'needs_owner'),draft('approved',chat,'approved'),
    {...draft('foreign-stale',foreign,'stale'),accountId:'foreign'}]) store.saveDraft(entry);
  const saveDraft = store.saveDraft.bind(store);
  let firstWrite = false;
  const fault = t.mock.method(store,'saveDraft',(record: Draft) => {
    if (record.id === 'other-stale') throw new Error('test write failure');
    saveDraft(record);
    if (record.id === 'alias-stale') firstWrite = true;
  });
  assert.throws(() => flow.dismissStaleDrafts('dismiss'),/test write failure/);
  assert.ok(firstWrite);
  assert.equal(store.draft('a','alias-stale')?.state,'stale');
  assert.equal(store.request('a','dismiss'),undefined);
  fault.mock.restore();

  const result = flow.dismissStaleDrafts('dismiss');
  assert.deepEqual(result,{dismissedCount:2,draftIds:['alias-stale','other-stale']});
  assert.equal(store.draft('a','alias-stale')?.state,'dismissed');
  assert.equal(store.draft('a','other-stale')?.state,'dismissed');
  assert.equal(store.draft('a','pending')?.state,'pending');
  assert.equal(store.draft('a','handover')?.state,'needs_owner');
  assert.equal(store.draft('a','approved')?.state,'approved');
  assert.equal(store.draft('foreign','foreign-stale')?.state,'stale');
  assert.deepEqual(store.outbox('a',queued.id),queued);
  store.saveDraft(draft('new-stale',chat,'stale'));
  assert.deepEqual(flow.dismissStaleDrafts('dismiss'),result);
  assert.equal(store.draft('a','new-stale')?.state,'stale');
  assert.throws(() => flow.dismissStaleDrafts('manual'),/request_id_conflict/);
  assert.deepEqual(flow.dismissStaleDrafts('second'),{dismissedCount:1,draftIds:['new-stale']});
  assert.deepEqual(flow.dismissStaleDrafts('empty'),{dismissedCount:0,draftIds:[]});
});

test('owner edit updates equivalent physical copies, preserves provenance, and stales pending drafts', async t => {
  const store = new SqliteStore();
  t.after(() => store.close());
  for (const id of [chat,lid,other]) store.saveConversation(conversation(id));
  const flow = new Workflow(store,'a',() => 10000);
  store.saveMessage(outgoing('physical',lid));
  store.saveMessage(outgoing('duplicate'));
  flow.verifyAlias(lid,chat);
  store.saveDraft(draft('pending',chat,'pending'));
  const revision = store.historyVersions('a')[chat] ?? 0;
  const result = await flow.mutateOwnerMessage(chat,'duplicate',{kind:'edit',text:'  Owner revision  '},'edit');
  assert.deepEqual(result,{state:'accepted',simulated:true,messageId:'physical'});
  assert.deepEqual(await flow.mutateOwnerMessage(chat,'duplicate',{kind:'edit',text:'Owner revision'},'edit'),result);
  assert.equal(store.historySource('a',chat,'duplicate')?.state,'available');
  for (const id of ['physical','duplicate']) {
    const edited = store.message('a',id);
    assert.equal(edited?.text,'Owner revision');
    assert.equal(edited?.editedAt,10000);
    assert.equal(edited?.occurredAt,1000);
    assert.equal(edited?.authorship,'owner_edited_assistant');
  }
  assert.ok((store.historyVersions('a')[chat] ?? 0) > revision);
  assert.equal(store.draft('a','pending')?.state,'stale');
  assert.ok((flow.conversation(chat).pause?.until ?? 0) > 10000);
  await assert.rejects(flow.mutateOwnerMessage(other,'physical',{kind:'delete'},'cross'),/message_not_found/);
  await flow.mutateOwnerMessage(chat,'physical',{kind:'delete'},'delete');
  assert.equal(store.historySource('a',chat,'duplicate')?.state,'deleted');
  assert.equal(store.message('a','physical')?.deleted,true);
  assert.equal(flow.observeEdit(chat,'target','Late edit',20000,true),false);
});

test('an uncertain mutation persists before transport and cannot resend after reopen', async () => {
  const dir = mkdtempSync(join(tmpdir(),'otherme-mutation-'));
  const path = join(dir,'test.sqlite');
  let store = new SqliteStore(path);
  let handoffs = 0;
  const mutation = {kind:'edit',text:'Changed'} as const;
  const prepare = () => async () => {
    handoffs++;
    assert.deepEqual(store.request('a','edit')?.result,{state:'unknown',simulated:false,messageId:'sent'});
    throw new Error('synthetic socket loss');
  };
  try {
    store.saveConversation(conversation(chat));
    store.saveMessage(outgoing('sent'));
    const flow = new Workflow(store,'a',() => 10000);
    const result = await flow.mutateOwnerMessage(chat,'sent',mutation,'edit',prepare);
    store.close();
    store = new SqliteStore(path);
    const reopened = new Workflow(store,'a',() => 10000);
    assert.deepEqual(await reopened.mutateOwnerMessage(chat,'sent',mutation,'edit',prepare),result);
    await assert.rejects(reopened.mutateOwnerMessage(chat,'sent',{kind:'delete'},'edit',prepare),/request_id_conflict/);
    assert.equal(handoffs,1);
    assert.equal(store.message('a','sent')?.text,'Original assistant text');
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('empty reactions use the manual delivery path without widening the model Action or removing contact reactions', async t => {
  const store = new SqliteStore();
  t.after(() => store.close());
  store.saveConversation(conversation(chat));
  store.saveMessage(outgoing('sent'));
  const flow = new Workflow(store,'a',() => 10000);
  flow.observeReaction(chat,'sent',{actor:'contact',actorId:chat,transportId:'contact',emoji:'👍',occurredAt:1000,source:'backfill'});
  flow.observeReaction(chat,'sent',{actor:'owner',actorId:'account',transportId:'owner',emoji:'🔥',occurredAt:2000,source:'backfill'},true);
  const removal = {kind:'reaction',reason:'Remove own reaction',reaction:{targetMessageId:'sent',emoji:''}} as const;
  assert.equal(Action.safeParse(removal).success,false);
  const queued = flow.manualSend(chat,removal,'remove');
  const result = await flow.dispatch(queued.id,async part => {
    assert.equal(part.reaction?.emoji,'');
    return {state:'accepted',transportId:'removed'};
  });
  assert.equal(result.state,'accepted');
  assert.deepEqual(store.message('a','sent')?.observedReactions?.map(r => [r.actor,r.emoji]),[['contact','👍'],['owner',null]]);
});
