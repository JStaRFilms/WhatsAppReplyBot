import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { historyDigest, SqliteStore, type Message } from '../src/index.ts';
import { chat, message } from './fixtures.ts';

const input=(m:Message)=>({conversationId:m.conversationId,contactId:m.conversationId,memberId:m.conversationId,messageId:m.id,
  displayVersion:historyDigest([m.id,m.text,m.editedAt ?? null,m.occurredAt,m.direction,m.authorship])});
const changed={code:'task_source_changed',status:409};

test('manual tasks survive AI erasure, reactions and restart, but not contact reassignment, even after Done',t=>{
  const dir=mkdtempSync('./synthetic-tasks-'), path=dir+'/test.sqlite';
  let store=new SqliteStore(path);
  const db=new DatabaseSync(path);
  t.after(()=>{store.close();db.close();rmSync(dir,{recursive:true});});
  const c=chat(), m=message();
  store.saveConversation(c);store.saveMessage(m);
  store.saveModelConsent('a',true);
  store.memory.change('a',c.id,{action:'consent',consent:true,expectedRevision:0,requestId:'enable'},110);
  const source=store.tasks.source('a',input(m),120);
  const task=store.tasks.create('a',source,'  call back  ',null,150);
  assert.equal(task.text,'call back');
  assert.throws(()=>store.tasks.create('a',source,task.text,200,151),{code:'task_duplicate',status:409});
  store.tasks.create('a',source,'send notes',200,152);
  assert.equal(store.tasks.get('b',task.id,160),undefined);
  assert.throws(()=>store.tasks.erase('b',task.id),{code:'task_gone',status:409});
  db.prepare('UPDATE owner_tasks SET completed_at=160 WHERE id=?').run(task.id);
  store.saveMessage({...m,reaction:'👍'});
  store.memory.revoke('a');store.saveModelConsent('a',false);
  store.saveConversation({...c,excluded:true,mode:'never_reply'});
  store.close();store=new SqliteStore(path);
  assert.deepEqual(store.tasks.get('a',task.id,180),{...task,completedAt:160});
  assert.deepEqual(store.tasks.source('a',input(m),180),source);
  store.saveConversation({...c,contactId:'someone-else'});store.saveConversation(c);
  assert.equal(db.prepare('SELECT count(*) AS n FROM owner_tasks').get()?.n,0);
  assert.throws(()=>store.tasks.create('a',source,'stale',null,190),changed);
  const fresh=store.tasks.source('a',input(m),190);
  assert.notEqual(fresh.sourceVersion,source.sourceVersion);
  store.tasks.create('a',fresh,'after reassignment',null,190);
  store.saveMessage({...m,deleted:true});
  assert.equal(db.prepare('SELECT count(*) AS n FROM owner_tasks').get()?.n,0);
});

test('requires the exact displayed event and verified ordinary human authorship',t=>{
  const store=new SqliteStore();t.after(()=>store.close());
  const m=message();store.saveConversation({...chat(),excluded:true,mode:'never_reply'});store.saveMessage(m);
  const ids=input(m),source=store.tasks.source('a',ids,100);
  assert.throws(()=>store.tasks.source('b',ids,100),changed);
  for (const key of Object.keys(source)) assert.throws(()=>store.tasks.create('a',{...source,[key]:'0'.repeat(64)},'x',null,100),changed);
  const task=store.tasks.create('a',source,'x',null,100);
  store.saveMessage({...m,text:'replacement'});
  assert.equal(store.tasks.get('a',task.id,100),undefined);
  assert.throws(()=>store.tasks.create('a',source,'stale',null,100),changed);
  const invalid:Partial<Message>[]=[{direction:'outbound'},{authorship:'unknown'},{source:'unknown'},{statusReply:true},
    {deleted:true},{editedAt:101},{contentState:'partial'},{text:' '},{direction:'outbound',authorship:'assistant_written'},
    {direction:'outbound',authorship:'owner_edited_assistant'}];
  for (const patch of invalid) {
    const next={...m,...patch};store.saveMessage(next);
    assert.throws(()=>store.tasks.source('a',input(next),110),changed);
  }
  const owner:Message={...m,direction:'outbound',authorship:'owner_written'};store.saveMessage(owner);
  const saved=store.tasks.create('a',store.tasks.source('a',input(owner),110),'local',null,110);
  store.saveWaMessage('a',m.conversationId,m.transportId,JSON.stringify({historySearchRestricted:true}));
  assert.equal(store.tasks.get('a',saved.id,120),undefined);
});
