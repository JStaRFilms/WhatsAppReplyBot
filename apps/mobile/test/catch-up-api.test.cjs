const test=require('node:test');
const assert=require('node:assert/strict');
const {core,scope,descriptor,json,apiFixture}=require('./profile-fixture.cjs');
const base='http://synthetic.local';
const active=scope('test',7);
const clientRequestId='synthetic';
const preset={clientRequestId,lookbackHours:5};
const range={clientRequestId,start:0,end:30*86_400_000};
const item={conversationId:'chat',messageId:'message',occurredAt:0,reason:'no_later_reply_found'};
const digest={start:0,end:18_000_000,asOf:18_000_000,incompleteHistory:true,partial:false,excludedActivity:0,items:[item]};

test('catch-up accepts one bounded UTC range or a server-relative preset',()=>{
  for(const lookbackHours of [5,24,168,720]) core.CatchUpInput.parse({clientRequestId,lookbackHours});
  core.CatchUpInput.parse({...range,clientRequestId:'x'.repeat(128)});
  core.CatchUpInput.parse({clientRequestId:'x',start:Number.MAX_SAFE_INTEGER-1,end:Number.MAX_SAFE_INTEGER});
  for(const input of [{...preset,...range},{...preset,lookbackHours:6},{...preset,clientRequestId:''},
    {...range,clientRequestId:'x'.repeat(129)},{...range,end:range.end+1},{...range,end:0},{...range,start:range.end+1},
    {...range,start:-1},{...range,start:0.5},{...range,start:Number.MAX_SAFE_INTEGER,end:Number.MAX_SAFE_INTEGER+1},
    {...range,asOf:range.end},{clientRequestId,end:1}]) assert.equal(core.CatchUpInput.safeParse(input).success,false);
});

test('digest requires incomplete history and up to 20 content-free references in [start,end)',()=>{
  core.CatchUpDigest.parse({...digest,items:Array(20).fill({...item,occurredAt:digest.end-1})});
  for(const patch of [{incompleteHistory:false},{asOf:digest.end-1},{excludedActivity:-1},{name:'synthetic'},
    {items:Array(21).fill(item)},{items:[{...item,text:'synthetic'}]},{items:[{...item,reason:'unanswered'}]},
    {items:[{...item,occurredAt:digest.end}]},{start:1},{end:range.end+1,asOf:range.end+1}]){
    assert.equal(core.CatchUpDigest.safeParse({...digest,...patch}).success,false);
  }
});

test('session opts into catch-up and accepts older services',async()=>{
  const calls=[];
  const api=apiFixture(async url=>{
    calls.push(new URL(url).searchParams);
    return json({...descriptor(active),capabilities:calls.length===1?{catchUp:true}:{messageSearch:true}});
  });
  const client=new api.ApiClient(base,'token');
  assert.equal((await client.session()).capabilities.catchUp,true);
  for(const key of ['capabilities','messageSearch','catchUp']) assert.equal(calls[0].get(key),'1');
  assert.equal((await client.session()).capabilities.catchUp,undefined);
  assert.equal(core.SessionDiscovery.safeParse({...descriptor(active),capabilities:{catchUp:false}}).success,false);
});

test('catch-up posts only scoped input and revokes on stale revision',async()=>{
  const calls=[];
  const api=apiFixture(async(url,init)=>{
    calls.push({url,...init});
    return json(digest,200,{'X-Otherme-Profile':'test','X-Otherme-Revision':calls.length===1?'7':'8'});
  });
  await assert.rejects(new api.ApiClient(base,'token').catchUp(preset),/active account/);
  const client=new api.ApiClient(base,'token',active);
  assert.deepEqual(JSON.parse(JSON.stringify(await client.catchUp(preset))),digest);
  const call=calls[0];
  assert.equal(call.url,base+'/v1/reviews');
  assert.equal(call.method,'POST');
  assert.equal(call.redirect,'error');
  assert.equal(call.headers['X-Otherme-Profile'],'test');
  assert.equal(call.headers['X-Otherme-Revision'],'7');
  assert.deepEqual(JSON.parse(call.body),preset);
  await assert.rejects(client.catchUp(range),{code:'profile_scope_changed'});
  assert.deepEqual(JSON.parse(calls[1].body),range);
  await assert.rejects(client.catchUp(preset),/Connection changed/);
  assert.equal(calls.length,2);
});

test('catch-up cancels as a read without retries even when fetch ignores abort',async()=>{
  const calls=[];
  const api=apiFixture((_url,init)=>{calls.push(init);return new Promise(()=>{});});
  const client=new api.ApiClient(base,'token',active);
  const controller=new AbortController();
  const pending=client.catchUp(preset,controller.signal);
  controller.abort();
  await assert.rejects(pending,api.ReadError);
  await assert.rejects(client.catchUp(preset,controller.signal),api.ReadError);
  const refresh=client.catchUp(preset);
  client.abortReads();
  await assert.rejects(refresh,api.ReadError);
  assert.equal(calls.length,2);
  assert.ok(calls.every(call=>call.signal.aborted));
});

test('catch-up sanitizes failed reads and malformed digests',async()=>{
  const secret='synthetic private';
  const responses=[json({error:'invalid_review_input'},422),json({error:secret},400),
    json({error:'review_unavailable'},503),json({...digest,[secret]:true})];
  const api=apiFixture(async()=>responses.shift());
  const client=new api.ApiClient(base,'token',active);
  await assert.rejects(client.catchUp({...preset,[secret]:true}),{code:'invalid_review_input'});
  await assert.rejects(client.catchUp(preset),{code:'invalid_review_input'});
  await assert.rejects(client.catchUp(preset),{code:'review_unavailable'});
  for(let i=0;i<2;i++) await assert.rejects(client.catchUp(preset),error=>error instanceof api.ReadError && !error.message.includes(secret));
});
