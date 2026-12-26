import assert from 'node:assert/strict';
import test from 'node:test';
import { historyDigest, SqliteStore } from '@replybot/core';
import { SessionDiscovery, TaskPage, TaskReceipt, TaskSource } from '@replybot/core/api';
import { chat, message } from '../../../packages/core/test/fixtures.ts';
import { makeOwnerConfig, publicOrigin } from '../src/owner-auth.ts';
import { ProfileRegistry } from '../src/profiles.ts';
import { createApp } from '../src/server.ts';

const profileScope={profileId:'synthetic',accountId:'a',revision:4};
const options={accountId:'a',token:'test-owner',profileScope,seed:false};
const headers={authorization:'Bearer test-owner','x-otherme-profile':'synthetic','x-otherme-revision':'4'};
const tasks='/v1/tasks', sourcePath=tasks+'/source', listPath=tasks+'/list';
function displayed(m=message()) {
  return {conversationId:m.conversationId,contactId:m.conversationId,memberId:m.conversationId,messageId:m.id,
    displayVersion:historyDigest([m.id,m.text,null,m.occurredAt,m.direction,m.authorship])};
}

test('tasks are negotiated, private to the active account and never queued for messaging or AI',async t=>{
  const store=new SqliteStore();
  const model=t.mock.fn(async()=>assert.fail('unexpected model request'));
  const push=t.mock.fn(async()=>assert.fail('unexpected notification'));
  let at=500;
  const app=createApp({...options,store,now:()=>at,remoteModel:{generate:model},pushSender:push});
  t.after(()=>app.close());
  const post=(url:string,payload:object)=>app.inject({method:'POST',url,headers,payload});
  for (const query of ['tasks=1','capabilities=1','capabilities=1&tasks=0','capabilities=1&tasks=1']) {
    const response=await app.inject({url:'/v1/session?'+query,headers});
    assert.equal(SessionDiscovery.parse(response.json()).capabilities?.tasks,query==='capabilities=1&tasks=1'?true:undefined);
  }
  store.saveConversation({...chat(),excluded:true,mode:'never_reply'});
  store.saveMessage(message());
  const foreign=message('other','foreign');
  store.saveConversation({...chat('foreign'),accountId:'b'});
  store.saveMessage({...foreign,accountId:'b'});
  const other=store.tasks.create('b',store.tasks.source('b',displayed(foreign),at),'foreign task',at,at);
  assert.deepEqual((await post(sourcePath,displayed(foreign))).json(),{error:'task_source_changed'});
  assert.deepEqual((await post(tasks,{action:'delete',requestId:'foreign',id:other.id,expectedRevision:0})).json(),{error:'task_gone'});
  assert.ok(store.tasks.get('b',other.id,at));

  const source=TaskSource.parse((await post(sourcePath,displayed())).json());
  const create={requestId:'first',action:'create',source,text:'private synthetic task',dueAt:at};
  const receipt=TaskReceipt.parse((await post(tasks,create)).json());
  assert.deepEqual((await post(tasks,create)).json(),receipt);
  assert.deepEqual((await post(tasks,{...create,text:'changed'})).json(),{error:'request_id_conflict'});
  assert.deepEqual((await post(tasks,{...create,requestId:'duplicate'})).json(),{error:'task_duplicate'});
  TaskReceipt.parse((await post(tasks,{...create,requestId:'second',text:'another',dueAt:null})).json());
  const list=async(group:string)=>TaskPage.parse((await post(listPath,{group})).json());
  const due=await list('due');
  assert.equal(due.asOf,at);
  assert.deepEqual(due.items.map(item=>item.text),[create.text]);
  const complete={action:'complete',id:receipt.id,expectedRevision:0,requestId:'done'};
  at++;
  assert.equal(TaskReceipt.parse((await post(tasks,complete)).json()).revision,1);
  assert.equal((await list('done')).items[0]?.completedAt,at);
  assert.deepEqual((await post(tasks,{...complete,requestId:'stale'})).json(),{error:'task_changed'});
  const snapshot=await app.inject({url:'/v1/snapshot',headers});
  assert.equal(snapshot.statusCode,200);
  assert.ok(!snapshot.body.includes(create.text));
  assert.ok(!JSON.stringify(store['db'].prepare('SELECT * FROM api_requests').all()).includes(create.text));
  assert.deepEqual(store.drafts('a'),[]);
  assert.deepEqual(store['db'].prepare('SELECT * FROM outbox').all(),[]);
  assert.equal(model.mock.callCount(),0);
  assert.equal(push.mock.callCount(),0);

  store.saveMessage({...message(),text:'edited',editedAt:at});
  assert.deepEqual((await list('done')).items,[]);
  assert.deepEqual((await list('undated')).items,[]);
  assert.deepEqual((await post(tasks,create)).json(),{error:'task_gone'});
  assert.deepEqual((await post(tasks,{...create,requestId:'new'})).json(),{error:'task_source_changed'});
});

test('task routes enforce authentication, bounded strict bodies and static failures',async t=>{
  const store=new SqliteStore();
  const app=createApp({...options,store});
  t.after(()=>app.close());
  const request={method:'POST',headers:{...headers,'content-type':'application/json'}} as const;
  for (const [url,input] of [[sourcePath,displayed()],[listPath,{group:'done'}],
    [tasks,{action:'delete',id:crypto.randomUUID(),expectedRevision:0,requestId:'delete'}]] as const) {
    assert.equal((await app.inject({...request,url,headers:{}})).statusCode,401);
    assert.equal((await app.inject({...request,url,headers:{authorization:headers.authorization}})).statusCode,426);
    for (const payload of ['{"private":','x'.repeat(16385),{...input,accountId:'b'}]) {
      const response=await app.inject({...request,url,payload});
      assert.equal(response.headers['cache-control'],'no-store');
      assert.equal(response.statusCode,422);
      assert.deepEqual(response.json(),{error:'invalid_task_input'});
    }
  }
  assert.deepEqual((await app.inject({...request,url:listPath,payload:{group:'done',cursor:'bad'}})).json(),{error:'invalid_task_cursor'});
  store['db'].exec('DROP INDEX tasks_done');
  const failed=await app.inject({...request,url:listPath,payload:{group:'done'}});
  assert.equal(failed.statusCode,503);
  assert.deepEqual(failed.json(),{error:'tasks_unavailable'});
});

test('task routes recheck public logout, transition and active account after parsing',async t=>{
  let transitioning=false,accountId='a';
  const registry=new ProfileRegistry('unused');
  t.mock.method(registry,'blocked',()=>transitioning);
  t.mock.method(registry,'scope',()=>({...profileScope,accountId}));
  const credentials={email:'owner@example.test',password:'fake test password only'};
  const publicOwner=await makeOwnerConfig(credentials.email,credentials.password);
  const store=new SqliteStore();
  const app=createApp({...options,store,profiles:{registry},publicOwner});
  t.after(()=>app.close());
  const proxy={host:new URL(publicOrigin).host,'x-otherme-public-ip':'192.0.2.1'};
  app.addHook('preValidation',async req=>{
    if (req.url===tasks) {
      const logout=await app.inject({method:'POST',url:'/v1/auth/logout',headers:{...proxy,authorization:req.headers.authorization},payload:{}});
      assert.equal(logout.statusCode,200);
    } else if (req.url===sourcePath) transitioning=true;
    else if (req.url===listPath) accountId='b';
  });
  const login=await app.inject({method:'POST',url:'/v1/auth/login',headers:proxy,payload:{...credentials,device:'browser'}});
  assert.equal(login.statusCode,200);
  const revoked=await app.inject({method:'POST',url:tasks,headers:{...headers,...proxy,authorization:`Bearer ${login.json().token}`},
    payload:{action:'delete',id:crypto.randomUUID(),expectedRevision:0,requestId:'revoked'}});
  assert.equal(revoked.statusCode,401);
  assert.deepEqual(revoked.json(),{error:'owner_auth_required'});
  const blocked=await app.inject({method:'POST',url:sourcePath,headers,payload:displayed()});
  assert.deepEqual(blocked.json(),{error:'profile_transition_in_progress'});
  transitioning=false;
  const stale=await app.inject({method:'POST',url:listPath,headers,payload:{group:'due'}});
  assert.deepEqual(stale.json(),{error:'profile_scope_changed'});
});
