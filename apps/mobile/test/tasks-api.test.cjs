const test=require('node:test');
const assert=require('node:assert/strict');
const {scope,descriptor,json,apiFixture}=require('./profile-fixture.cjs');
const base='http://synthetic.local';
const active=scope('test',7);
const refs={conversationId:'chat',memberId:'member',messageId:'message',contactId:'contact'};
const input={...refs,displayVersion:'a'.repeat(64)};
const source={...input,sourceVersion:'version'};
const list={group:'undated',cursor:'cursor'};
const id='23144534-5f45-43fe-8220-9da880dc0be8';
const text='synthetic private task';
const create={action:'create',source,text,dueAt:null,requestId:'stable'};
const receipt={id,revision:0,deleted:false};
const page={group:list.group,asOf:10,nextCursor:null,items:[{...refs,id,text,dueAt:null,completedAt:null,createdAt:1,revision:0}]};

test('session negotiates tasks without requiring support from older services',async()=>{
  const api=apiFixture(async url=>{
    const params=new URL(url).searchParams;
    for(const key of ['capabilities','catchUp','tasks']) assert.equal(params.get(key),'1');
    return json({...descriptor(active),capabilities:{tasks:true}});
  });
  assert.equal((await new api.ApiClient(base,'token').session()).capabilities.tasks,true);
  const old=apiFixture(async()=>json(descriptor(active)));
  assert.equal((await new old.ApiClient(base,'token').session()).capabilities?.tasks,undefined);
});

test('task calls require scope, use strict POST bodies and preserve explicit mutation IDs',async()=>{
  const calls=[];
  const api=apiFixture(async(url,init)=>{
    calls.push({url,...init});
    return json([source,page,receipt][calls.length-1]);
  });
  const unscoped=new api.ApiClient(base,'token');
  const client=new api.ApiClient(base,'token',active);
  for(const [method,body] of [['taskSource',input],['listTasks',list],['mutateTask',create]]){
    await assert.rejects(unscoped[method](body),/active account/);
    await assert.rejects(client[method]({...body,[text]:true}),{code:'invalid_task_input'});
  }
  await assert.rejects(client.mutateTask({...create,requestId:undefined}),{code:'invalid_task_input'});
  assert.equal(calls.length,0);
  assert.deepEqual(JSON.parse(JSON.stringify(await client.taskSource(input))),source);
  assert.deepEqual(JSON.parse(JSON.stringify(await client.listTasks(list))),page);
  assert.deepEqual(JSON.parse(JSON.stringify(await client.mutateTask({...create,text:` ${text} `}))),receipt);
  for(const [i,call] of calls.entries()){
    assert.equal(call.url,base+'/v1/tasks'+['/source','/list',''][i]);
    assert.equal(call.method,'POST');
    assert.equal(call.redirect,'error');
    assert.equal(call.cache,'no-store');
    assert.equal(call.headers['X-Otherme-Profile'],'test');
    assert.equal(call.headers['X-Otherme-Revision'],'7');
    assert.deepEqual(JSON.parse(call.body),[input,list,create][i]);
  }
});

test('task reads abort even when transport ignores cancellation; pending writes survive abortReads',async()=>{
  const calls=[];
  const api=apiFixture((_url,init)=>new Promise(resolve=>calls.push({init,resolve})));
  const client=new api.ApiClient(base,'token',active);
  const controller=new AbortController();
  const pending=client.taskSource(input,controller.signal);
  controller.abort();
  await assert.rejects(pending,api.ReadError);
  await assert.rejects(client.listTasks(list,controller.signal),api.ReadError);
  const read=client.listTasks(list);
  const write=client.mutateTask(create);
  client.abortReads();
  await assert.rejects(read,api.ReadError);
  assert.deepEqual(calls.map(c=>c.init.signal.aborted),[true,true,false]);
  client.revoke();
  calls[2].resolve(json(receipt));
  await assert.rejects(write,api.UnconfirmedMutationError);
});

test('private error bodies and malformed successes stay out of errors; uncertain writes never retry',async()=>{
  const responses=[json({...source,text}),json({...page,items:[{...page.items[0],[text]:true}]}),json({error:text},400),
    json({...receipt,text}),json({error:text},500),new Response(text),new Error(text),json({...receipt,deleted:true})];
  let calls=0;
  const api=apiFixture(async()=>{
    const result=responses[calls++];
    if(result instanceof Error) throw result;
    return result;
  });
  const client=new api.ApiClient(base,'token',active);
  const sanitized=Type=>error=>error instanceof Type && !`${error.stack} ${JSON.stringify(error)}`.includes(text);
  await assert.rejects(client.taskSource(input),sanitized(api.ReadError));
  await assert.rejects(client.listTasks(list),sanitized(api.ReadError));
  await assert.rejects(client.listTasks(list),{code:'tasks_unavailable'});
  for(let i=3;i<responses.length;i++) await assert.rejects(client.mutateTask(create),sanitized(api.UnconfirmedMutationError));
  assert.equal(calls,responses.length);
});

test('task calls preserve known failures and revoke on stale scope',async()=>{
  const responses=[json({error:text},401),json({error:'invalid_task_cursor'},400),json({error:'task_duplicate'},409),
    json(page,200,{'X-Otherme-Revision':'8'})];
  const api=apiFixture(async()=>responses.shift());
  const invalid=[];
  const client=new api.ApiClient(base,'token',active,error=>invalid.push(error.code));
  await assert.rejects(client.mutateTask(create),{code:'owner_auth_required'});
  await assert.rejects(client.listTasks(list),{code:'invalid_task_cursor'});
  await assert.rejects(client.mutateTask(create),{code:'task_duplicate'});
  await assert.rejects(client.listTasks(list),{code:'profile_scope_changed'});
  assert.deepEqual(invalid,['profile_scope_changed']);
  await assert.rejects(client.taskSource(input),/Connection changed/);
});
