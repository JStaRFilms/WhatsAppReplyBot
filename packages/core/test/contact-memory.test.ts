import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { historyDigest, SqliteStore, Workflow } from '../src/index.ts';
import { chat, message } from './fixtures.ts';

const consent = {action:'consent',consent:true,expectedRevision:0,requestId:'enable'} as const;
function evidence(...sourceIds:string[]) {
  return {sourceIds,sourceVersions:sourceIds.map(id=>historyDigest([id,message(id).text,null]))};
}
const proposal = {action:'propose' as const,kind:'preference' as const,text:'Tea',...evidence('m1'),expectedRevision:1,requestId:'tea'};
function fixture() {
  const store = new SqliteStore();
  let now = 100;
  const flow = new Workflow(store,'a',() => now);
  store.saveConversation(chat());
  store.saveMessage(message());
  flow.setModelConsent(true,'model');
  flow.changeContactMemory('c1',consent);
  return {store,flow,advance:() => {now += 100;}};
}

test('an edit before submission rejects the entire proposal without claiming either source',()=>{
  const {flow,store}=fixture();
  store.saveMessage(message('m2'));
  const reviewed={...proposal,...evidence('m1','m2')};
  store.saveMessage({...message('m2'),text:'Coffee'});
  assert.throws(()=>flow.changeContactMemory('c1',reviewed),/memory_source_changed/);
  store.saveMessage({...message('m2'),editedAt:101});
  assert.throws(()=>flow.changeContactMemory('c1',reviewed),/memory_source_changed/);
  assert.deepEqual(flow.contactMemories('c1'),{revision:1,consent:true,replyConsent:false,memories:[]});
  const fresh={...reviewed,sourceVersions:[historyDigest(['m1','hello',null]),historyDigest(['m2','hello',101])]};
  assert.equal(flow.changeContactMemory('c1',fresh).memories.length,1);
});

test('reassignment rejects delayed first consent and delayed re-enabling',()=>{
  const {flow,store}=fixture();
  store.saveConversation(chat('c2'));
  const enable={...consent,requestId:'first',expectedRevision:flow.contactMemories('c2').revision};
  store.saveConversation({...chat('c2'),contactId:'new'});
  assert.throws(()=>flow.changeContactMemory('c2',enable),/memory_revision_conflict/);
  assert.deepEqual(flow.contactMemories('c2'),{revision:1,consent:false,replyConsent:false,memories:[]});
  store.saveConversation({...chat('c2'),contactId:'another'});
  assert.throws(()=>flow.changeContactMemory('c2',{...enable,expectedRevision:1}),/memory_revision_conflict/);
  assert.equal(flow.changeContactMemory('c2',{...enable,expectedRevision:2}).consent,true);
  flow.changeContactMemory('c2',{action:'reply_consent',consent:true,expectedRevision:3,requestId:'replies'});
  store.saveConversation({...chat('c2'),contactId:'newer'});
  assert.equal(flow.contactMemories('c2').replyConsent,false);
});

test('upgrading an existing memory opt-in does not authorize replies',()=>{
  const dir=mkdtempSync(join(tmpdir(),'replybot-memory-'));
  const path=join(dir,'synthetic.sqlite');
  let store=new SqliteStore(path);
  try {
    const flow=new Workflow(store,'a',()=>100);
    store.saveConversation(chat());
    store.saveMessage(message());
    flow.setModelConsent(true,'model');
    flow.changeContactMemory('c1',consent);
    const [item]=flow.changeContactMemory('c1',proposal).memories;assert.ok(item);
    flow.changeContactMemory('c1',{action:'confirm',id:item.id,requestId:'confirm',expectedRevision:2});
    store.close();
    const legacy=new DatabaseSync(path);
    legacy.exec('ALTER TABLE contact_memory DROP COLUMN reply_consent');
    legacy.close();
    store=new SqliteStore(path);
    const upgraded=new Workflow(store,'a',()=>100);
    assert.equal(upgraded.contactMemories('c1').memories[0]?.status,'confirmed');
    assert.equal(upgraded.contactMemories('c1').replyConsent,false);
    assert.equal(store.memory.forReply('a','c1',100),undefined);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('paused owner can erase saved memory after reopen and erasure survives another reopen',()=>{
  const dir=mkdtempSync(join(tmpdir(),'replybot-memory-'));
  const path=join(dir,'synthetic.sqlite');
  let store=new SqliteStore(path);
  try {
    let flow=new Workflow(store,'a',()=>100);
    store.saveConversation(chat());
    store.saveMessage(message());
    flow.setModelConsent(true,'model');
    flow.changeContactMemory('c1',consent);
    flow.changeContactMemory('c1',proposal);
    store.saveConversation({...chat(),control:'manual'});
    store.close();
    store=new SqliteStore(path);
    flow=new Workflow(store,'a',()=>100);
    assert.equal(flow.contactMemories('c1').memories[0]?.text,'Tea');
    flow.changeContactMemory('c1',{...consent,consent:false,expectedRevision:2,requestId:'erase'});
    store.close();
    store=new SqliteStore(path);
    flow=new Workflow(store,'a',()=>100);
    assert.deepEqual(flow.contactMemories('c1'),{revision:3,consent:false,replyConsent:false,memories:[]});
    assert.deepEqual(flow.changeContactMemory('c1',proposal).memories,[]);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

test('correction preserves review status, stale revisions fail and deleted content never replays',() => {
  const {flow,store} = fixture();
  const input = {...proposal};
  const proposed = flow.changeContactMemory('c1',input);
  const [record] = proposed.memories;
  assert.ok(record);
  assert.equal(record.status,'proposed');
  assert.deepEqual(record.sourceIds,['m1']);
  assert.deepEqual(flow.changeContactMemory('c1',input),proposed);
  assert.throws(() => flow.changeContactMemory('c1',{...input,text:'Coffee'}),/request_id_conflict/);
  const confirm = {action:'confirm',id:record.id,expectedRevision:2,requestId:'yes'} as const;
  const edited = flow.changeContactMemory('c1',{...confirm,action:'correct',text:'Green tea',requestId:'edit'});
  assert.deepEqual(edited.memories,[{...record,text:'Green tea'}]);
  assert.throws(() => flow.changeContactMemory('c1',confirm),/memory_revision_conflict/);
  const approved = flow.changeContactMemory('c1',{...confirm,expectedRevision:3});
  assert.equal(approved.memories[0]?.status,'confirmed');
  const removed = flow.changeContactMemory('c1',{...confirm,action:'delete',requestId:'remove',expectedRevision:4});
  assert.deepEqual(removed,{revision:5,consent:true,replyConsent:false,memories:[]});
  assert.deepEqual(flow.changeContactMemory('c1',input),removed);
  assert.deepEqual(store.request('a','edit')?.result,{revision:3});
  assert.throws(() => flow.changeContactMemory('c1',{...input,requestId:'again',expectedRevision:5}),/memory_source_suppressed/);
});

test('rejection erases text and prevents reuse of any claimed source in another combination',() => {
  const {flow,store} = fixture();
  store.saveMessage(message('m2'));
  const [record] = flow.changeContactMemory('c1',{...proposal,...evidence('m1','m2')}).memories;
  assert.ok(record);
  const result = flow.changeContactMemory('c1',{action:'reject',id:record.id,requestId:'reject',expectedRevision:2});
  assert.deepEqual(result.memories,[]);
  assert.throws(() => flow.changeContactMemory('c1',{...proposal,...evidence('m2'),requestId:'again',expectedRevision:3}),/suppressed/);
});

test('account and canonical direct contact constrain reads, writes and history evidence',() => {
  const {flow,store} = fixture();
  const other = new Workflow(store,'b',() => 100);
  other.setModelConsent(true,'model');
  store.saveConversation({...chat('b1'),accountId:'b'});
  store.saveMessage({...message('b-source','b1'),accountId:'b',transportId:'m1'});
  store.saveConversation(chat('c2'));
  store.saveMessage(message('other','c2'));
  store.saveMessage({...message('bot'),direction:'outbound',authorship:'assistant_written'});
  store.saveConversation({...chat('group'),kind:'group'});
  assert.throws(() => flow.contactMemories('group'),/ai_access_denied/);
  assert.throws(() => other.contactMemories('c1'),/conversation_not_found/);
  assert.throws(() => other.changeContactMemory('c1',consent),/conversation_not_found/);
  for (const id of ['other','b-source','missing','bot']) {
    assert.throws(() => flow.changeContactMemory('c1',{...proposal,...evidence('m1',id)}),/source_unavailable/);
  }
  const [entry] = flow.changeContactMemory('c1',{...proposal}).memories;
  assert.ok(entry);
  flow.changeContactMemory('c2',{...consent,requestId:'second'});
  assert.throws(() => flow.changeContactMemory('c2',{action:'confirm',id:entry.id,requestId:'wrong',expectedRevision:1}),/memory_not_found/);
  other.changeContactMemory('b1',consent);
  assert.equal(other.changeContactMemory('b1',{...proposal,...evidence('b-source')}).memories.length,1);
  flow.setModelConsent(false,'revoke');
  assert.equal(other.contactMemories('b1').memories.length,1);
});

test('only verified aliases share inspection, and exclusion of a member clears the group',() => {
  const {flow,store} = fixture();
  const id = '123@s.whatsapp.net', alias = '432@lid';
  store.saveConversation(chat(id));
  store.saveConversation({...chat(alias),kind:'unknown'});
  store.saveMessage(message('alias-source',alias));
  assert.throws(() => flow.contactMemories(alias),/ai_access_denied/);
  store.saveWaAlias('a',alias,id);
  flow.changeContactMemory(id,{...consent,requestId:'direct'});
  const result = flow.changeContactMemory(id,{...proposal,...evidence('alias-source')});
  assert.deepEqual(flow.contactMemories(alias),result);
  assert.throws(() => flow.changeContactMemory(alias,{...consent,requestId:'alias'}),/retired_alias/);
  store.saveConversation({...chat(alias),kind:'unknown',excluded:true});
  assert.throws(() => flow.contactMemories(id),/ai_access_denied/);
  store.saveConversation({...chat(alias),kind:'unknown'});
  assert.deepEqual(flow.contactMemories(id),{revision:3,consent:false,replyConsent:false,memories:[]});
});

for (const reason of ['edited','deleted','expired','view_once','never_reply','contact_changed']) {
  test(`confirmed multi-source memory invalidated when ${reason}`,() => {
    const {flow,store,advance} = fixture();
    store.saveMessage(message('m2'));
    store.saveWaMessage('a','c1','m2',JSON.stringify({historyExpiresAt:200}));
    const [record] = flow.changeContactMemory('c1',{...proposal,...evidence('m1','m2')}).memories;
    assert.ok(record);
    flow.changeContactMemory('c1',{action:'confirm',id:record.id,requestId:'confirm',expectedRevision:2});
    switch (reason) {
      case 'edited': store.saveMessage({...message('m2'),text:'Changed'}); store.saveMessage(message('m2')); break;
      case 'deleted': store.saveMessage({...message('m2'),deleted:true}); break;
      case 'expired': advance(); break;
      case 'view_once': store.saveWaMessage('a','c1','m2','{"historyViewOnce":true}'); break;
      case 'never_reply': store.saveConversation({...chat(),mode:'never_reply'}); store.saveConversation(chat()); break;
      case 'contact_changed': store.saveConversation({...chat(),contactId:'new'}); break;
    }
    assert.deepEqual(flow.contactMemories('c1').memories,[]);
  });
}

test('both opt-ins are required and revocation survives re-enabling and retries',() => {
  const {flow} = fixture();
  flow.changeContactMemory('c1',{...proposal});
  const revoked = flow.changeContactMemory('c1',{...consent,requestId:'off',expectedRevision:2,consent:false});
  assert.deepEqual(revoked,{revision:3,consent:false,replyConsent:false,memories:[]});
  assert.throws(() => flow.changeContactMemory('c1',{...proposal,expectedRevision:3,requestId:'denied'}),/memory_consent_required/);
  flow.changeContactMemory('c1',{...consent,expectedRevision:3,requestId:'on'});
  assert.throws(() => flow.changeContactMemory('c1',{...proposal,expectedRevision:4,requestId:'retry'}),/suppressed/);
  flow.setModelConsent(false,'revoke');
  assert.throws(() => flow.changeContactMemory('c1',{...proposal}),/model_consent_required/);
  assert.throws(() => flow.contactMemories('c1'),/model_consent_required/);
  flow.setModelConsent(true,'restore');
  assert.deepEqual(flow.contactMemories('c1'),{revision:5,consent:false,replyConsent:false,memories:[]});
});
