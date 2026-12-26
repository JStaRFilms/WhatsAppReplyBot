import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { SqliteStore, Workflow } from '../src/index.ts';
import { chat, message } from './fixtures.ts';

const input = {text:'Prefer short sentences',replyEnabled:true,expectedRevision:0,requestId:'save'};
const empty = {text:'',revision:0,replyEnabled:false};
function fixture(id='c1') {
  const store = new SqliteStore();
  store.saveConversation(chat(id));
  store.saveModelConsent('a',true);
  const flow = new Workflow(store,'a',()=>100);
  return {store,flow,generation:()=>store.guidance.generation('a',id)};
}

test('upgrade starts off even with memory enabled; competing saves, replay and clear survive reopen',()=>{
  const dir = mkdtempSync('guidance-test-');
  const path = join(dir,'synthetic.sqlite');
  try {
    const legacy = new SqliteStore(path);
    legacy.saveConversation(chat());
    legacy.saveModelConsent('a',true);
    const owner = new Workflow(legacy,'a',()=>100);
    owner.changeContactMemory('c1',{action:'consent',consent:true,expectedRevision:0,requestId:'memory'});
    owner.changeContactMemory('c1',{action:'reply_consent',consent:true,expectedRevision:1,requestId:'replies'});
    legacy.close();
    const db = new DatabaseSync(path);
    db.exec('DROP TABLE contact_writing_guidance');
    db.close();
    const store = new SqliteStore(path), second = new SqliteStore(path);
    const flow = new Workflow(store,'a',()=>100), other = new Workflow(second,'a',()=>100);
    assert.deepEqual(flow.writingGuidance('c1'),empty);
    flow.setWritingGuidance('c1',input);
    assert.throws(()=>other.setWritingGuidance('c1',{...input,requestId:'race'}),/revision_conflict/);
    assert.deepEqual(store.request('a','save')?.result,{revision:1});
    other.setWritingGuidance('c1',{text:'',replyEnabled:false,expectedRevision:1,requestId:'clear'});
    assert.equal(flow.contactMemories('c1').replyConsent,true);
    store.close(); second.close();
    const reopened = new SqliteStore(path);
    assert.deepEqual(new Workflow(reopened,'a',()=>100).setWritingGuidance('c1',input),{...empty,revision:2});
    assert.equal(reopened.guidance.generation('a','c1'),2);
    reopened.close();
  } finally { rmSync(dir,{recursive:true,force:true}); }
});

test('policy loss fences first saves, retains disabled text and denies replay until authorized again',()=>{
  for (const reason of ['exclusion','never','consent','suspension']) {
    const {store,flow,generation} = fixture();
    store.saveConversation(chat('untouched'));
    flow.setWritingGuidance('c1',input);
    if (reason==='suspension') flow.suspendAccount();
    else if (reason==='consent') flow.setModelConsent(false,'deny');
    else for (const c of store.conversations('a')) store.saveConversation({...c,excluded:reason==='exclusion',mode:reason==='never'?'never_reply':null});
    assert.throws(()=>flow.setWritingGuidance('c1',input),/access_denied|consent_required|profile_transition/);
    const restored = new Workflow(store,'a',()=>100);
    restored.setModelConsent(true,'restore');
    for (const c of store.conversations('a')) store.saveConversation({...c,excluded:false,mode:null});
    const current = restored.setWritingGuidance('c1',input);
    assert.equal(current.text,input.text);
    assert.equal(current.replyEnabled,false);
    assert.equal(generation(),2);
    for (const id of ['untouched','c1']) assert.throws(()=>restored.setWritingGuidance(id,{...input,requestId:'late'+id}),/revision_conflict/);
    store.close();
  }
});

test('verified join disables canonical use, fences both chats and respects member restrictions and reassignment',()=>{
  const id='123@s.whatsapp.net', alias='456@lid';
  const {store,flow,generation}=fixture(id);
  store.saveConversation({...chat(alias),kind:'unknown'});
  assert.throws(()=>flow.writingGuidance(alias),/ai_access_denied/);
  flow.setWritingGuidance(id,input);
  flow.verifyAlias(alias,id);
  const joined=flow.writingGuidance(id);
  assert.deepEqual(joined,{text:input.text,replyEnabled:false,revision:2});
  assert.equal(generation(),2);
  assert.equal(store.guidance.generation('a',alias),1);
  assert.deepEqual(flow.writingGuidance(alias),joined);
  assert.throws(()=>flow.setWritingGuidance(alias,{...input,requestId:'alias'}),/retired_alias/);
  flow.setWritingGuidance(id,{...input,expectedRevision:joined.revision,requestId:'again'});
  store.saveConversation({...chat(alias),kind:'unknown',excluded:true});
  assert.throws(()=>flow.writingGuidance(id),/ai_access_denied/);
  store.saveConversation({...chat(alias),kind:'unknown'});
  assert.equal(flow.writingGuidance(id).replyEnabled,false);
  store.saveConversation({...chat(alias),kind:'unknown',contactId:'new'});
  assert.equal(flow.setWritingGuidance(id,input).text,'');
  store.close();
});

test('reassignment erases canonical guidance while the mapped chat is temporarily ineligible',t=>{
  const id='123@s.whatsapp.net', alias='456@lid';
  const {store,flow,generation}=fixture(id);
  t.after(()=>store.close());
  store.saveConversation({...chat(alias),kind:'unknown'});
  flow.verifyAlias(alias,id);
  const save={...input,expectedRevision:flow.writingGuidance(id).revision};
  flow.setWritingGuidance(id,save);
  store.saveConversation({...chat(id),kind:'unknown'});
  const before=generation();
  store.saveConversation({...chat(alias),kind:'unknown',contactId:'new'});
  store.saveConversation(chat(id));
  assert.equal(flow.setWritingGuidance(id,save).text,'');
  assert.equal(generation(),before+1);
});

test('verified aliases without physical rows can read but not write canonical guidance',t=>{
  const id='123@s.whatsapp.net', alias='456@lid';
  const {store,flow}=fixture(id);
  t.after(()=>store.close());
  flow.verifyAlias(alias,id);
  const saved=flow.setWritingGuidance(id,{...input,expectedRevision:flow.writingGuidance(id).revision});
  assert.deepEqual(flow.writingGuidance(alias),saved);
  assert.throws(()=>flow.setWritingGuidance(alias,{...input,requestId:'alias'}),/retired_alias/);
  assert.throws(()=>flow.writingGuidance('789@lid'),/conversation_not_found/);
  store.saveConversation({...chat(id),excluded:true});
  assert.throws(()=>flow.writingGuidance(alias),/ai_access_denied/);
});

test('join and reassignment fence absent records',()=>{
  const id='123@s.whatsapp.net';
  const {store,flow}=fixture(id);
  flow.verifyAlias('432@lid',id);
  assert.throws(()=>flow.setWritingGuidance(id,input),/revision_conflict/);
  store.saveConversation(chat());
  store.saveConversation({...chat(),contactId:'new'});
  assert.throws(()=>flow.setWritingGuidance('c1',input),/revision_conflict/);
  store.close();
});

test('only effective changes advance generation and invalidate AI work; manual sequences remain current',()=>{
  const {store,flow,generation}=fixture();
  store.saveMessage(message());
  const draft=flow.createDraft('c1',{kind:'text',text:'Hi',reason:'test'},1,'draft');
  flow.setWritingGuidance('c1',{...input,replyEnabled:false,requestId:'off'});
  assert.equal(generation(),0);
  assert.equal(store.draft('a',draft.id)?.state,'pending');
  flow.setWritingGuidance('c1',{...input,expectedRevision:1});
  assert.equal(store.draft('a',draft.id)?.state,'stale');
  flow.setWritingGuidance('c1',{...input,expectedRevision:2,requestId:'same'});
  assert.equal(generation(),1);
  const manual=flow.manualSend('c1',{kind:'text_sequence',messages:[{text:'One'},{text:'Two'}],reason:'test'},'manual');
  flow.setWritingGuidance('c1',{...input,text:'New',expectedRevision:3,requestId:'edit'});
  assert.equal(generation(),2);
  assert.equal(store.outbox('a',manual.id)?.workflowVersion,flow.conversation('c1').workflowVersion);
  store.close();
});
