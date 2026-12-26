import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import type { TaskGroup, TaskMutation } from '../src/api.ts';
import { historyDigest, SqliteStore, Workflow } from '../src/index.ts';
import { chat, message } from './fixtures.ts';

function setup(t:TestContext,path?:string) {
  const store=new SqliteStore(path);
  t.after(()=>store.close());
  const m=message();
  store.saveConversation({...chat(),excluded:true,mode:'never_reply'});
  store.saveMessage(m);
  const source=store.tasks.source('a',{conversationId:m.conversationId,contactId:m.conversationId,
    memberId:m.conversationId,messageId:m.id,displayVersion:historyDigest([m.id,m.text,null,m.occurredAt,m.direction,m.authorship])},100);
  const create=(requestId:string,text:string,dueAt:number|null=null):TaskMutation=>({action:'create',source,text,dueAt,requestId});
  const save=(body:TaskMutation,now=200)=>store.tasks.mutate('a',body,now);
  return {store,tasks:store.tasks,create,save};
}
const gone={code:'task_gone',status:409};
const conflict={code:'request_id_conflict',status:409};
const duplicate={code:'task_duplicate',status:409};

test('revision checks, duplicate tasks and metadata-only retries across edit, completion and deletion',t=>{
  const {store,tasks,create,save}=setup(t);
  const body=create('first','  private description  ',250);
  const first=save(body), {id}=first;
  assert.deepEqual(first,{id,revision:0,deleted:false});
  assert.deepEqual(save(body),first);
  assert.throws(()=>save(create('first','private description',251)),conflict);
  assert.throws(()=>save(create('second','private description')),duplicate);
  save(create('second','private alternative'));
  const edit={action:'update',id,expectedRevision:0,text:'private correction',dueAt:null,requestId:'edit'} satisfies TaskMutation;
  assert.throws(()=>save({...edit,text:'private alternative'}),duplicate);
  const updated=save(edit);
  assert.deepEqual(updated,{id,revision:1,deleted:false});
  assert.throws(()=>save({...edit,requestId:'race'}),{code:'task_changed',status:409});
  assert.throws(()=>save({...edit,expectedRevision:1}),conflict);
  assert.throws(()=>tasks.mutate('b',edit,201),gone);
  const complete={action:'complete',id,expectedRevision:1,requestId:'finish'} satisfies TaskMutation;
  save(complete,300);
  assert.deepEqual(save(edit),updated);
  assert.deepEqual(tasks.list('a',{group:'done'},400).items.map(x=>[x.text,x.dueAt,x.completedAt,x.revision]),
    [['private correction',null,300,2]]);
  assert.throws(()=>save({...complete,action:'delete'}),conflict);
  save({action:'reopen',id,expectedRevision:2,requestId:'open'},401);
  assert.equal(tasks.get('a',id,401)?.completedAt,null);
  for (const key of ['first','second','edit','finish','open']) assert.doesNotMatch(JSON.stringify(store.request('a',key)),/private/);
  assert.doesNotMatch(JSON.stringify(new Workflow(store,'a').snapshot()),/private/);
  const remove={action:'delete',id,expectedRevision:3,requestId:'remove'} satisfies TaskMutation;
  const deleted=save(remove);
  assert.deepEqual(deleted,{id,revision:4,deleted:true});
  assert.deepEqual(save(remove),deleted);
  for (const retry of [body,edit,complete]) assert.throws(()=>save(retry),gone);
  assert.equal(tasks.get('a',id,500),undefined);
  assert.throws(()=>save(create('first','different')),conflict);
  assert.throws(()=>save(create('bad',' ')),{code:'invalid_task_input',status:422});
});

test('group pages keep a fixed due boundary, order ties by ID, and reject foreign or altered cursors',t=>{
  const {tasks,create,save}=setup(t);
  const invalid={code:'invalid_task_cursor',status:422};
  for (const group of ['due','upcoming','undated','done'] satisfies TaskGroup[]) {
    const dated=group==='due' || group==='upcoming';
    const ids:string[]=[];
    for (let i=0;i<23;i++) {
      const key=`${group}${i}`;
      const {id}=save(create(key,key,group==='due'?300:group==='upcoming'?301:null));
      if (group==='done') save({action:'complete',requestId:'finish'+key,id,expectedRevision:0},250);
      ids.push(id);
    }
    ids.sort();
    if (!dated) ids.reverse();
    const page=tasks.list('a',{group},300), cursor=page.nextCursor;
    assert.ok(cursor);
    assert.deepEqual(page.items.map(x=>x.id),ids.slice(0,20));
    const last=page.items.at(-1);
    assert.ok(last);
    tasks.erase('a',last.id);
    const next=tasks.list('a',{group,cursor},500);
    assert.equal(next.asOf,300);
    assert.deepEqual(next.items.map(x=>x.id),ids.slice(20));
    assert.equal(next.nextCursor,null);
    assert.throws(()=>tasks.list('b',{group,cursor},300),invalid);
    assert.throws(()=>tasks.list('a',{group:group==='due'?'upcoming':'due',cursor},300),invalid);
    for (const bad of ['',cursor+'!',cursor.slice(1)]) assert.throws(()=>tasks.list('a',{group,cursor:bad},300),invalid);
  }
  const earlier=save(create('early','early',299)),later=save(create('later','later',302));
  const newest=save(create('newest','newest'),290);
  assert.equal(tasks.list('a',{group:'due'},300).items[0]?.id,earlier.id);
  assert.equal(tasks.list('a',{group:'upcoming'},301).items[0]?.id,later.id);
  assert.equal(tasks.list('a',{group:'undated'},300).items[0]?.id,newest.id);
  save({action:'complete',id:earlier.id,expectedRevision:0,requestId:'recent'},300);
  assert.equal(tasks.list('a',{group:'done'},300).items[0]?.id,earlier.id);
  assert.deepEqual(tasks.list('b',{group:'done'},300).items,[]);
});

test('evidence erasure commits on mutation and replay conflicts, and empty pages still advance',t=>{
  const dir=mkdtempSync('./synthetic-task-actions-'),path=dir+'/tasks.sqlite';
  const {save,create,tasks}=setup(t,path);
  const db=new DatabaseSync(path);
  t.after(()=>{db.close();rmSync(dir,{recursive:true});});
  const body=create('original','one'), {id}=save(body);
  const other=save(create('other','two'));
  save({action:'complete',requestId:'done',id,expectedRevision:0});
  for (let i=0;i<21;i++) save(create(`key${i}`,`text${i}`,100));
  // Simulate evidence drift without triggering store write hooks.
  db.exec(`UPDATE messages SET payload=json_set(payload,'$.text','changed')`);
  const count=()=>db.prepare('SELECT count(*) AS n FROM owner_tasks').get()?.n;
  assert.throws(()=>save(body),gone);
  assert.equal(count(),22);
  assert.throws(()=>save({action:'delete',id:other.id,expectedRevision:0,requestId:'delete'}),gone);
  assert.equal(count(),21);
  const page=tasks.list('a',{group:'due'},300);
  assert.deepEqual(page.items,[]);
  assert.ok(page.nextCursor);
  assert.equal(count(),1);
  assert.deepEqual(tasks.list('a',{group:'due',cursor:page.nextCursor},310),{asOf:300,group:'due',items:[],nextCursor:null});
  assert.equal(count(),0);
});
