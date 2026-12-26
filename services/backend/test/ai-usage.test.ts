import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import test from 'node:test';
import { SqliteStore, Workflow } from '@replybot/core';
import { OpenRouterClient } from '../src/openrouter.ts';
import { draftGenerator } from '../src/draft-model.ts';
import { createApp } from '../src/server.ts';
import { DEMO_ACCOUNT } from '../src/seed.ts';

const input={previous:null,messages:[]};
function client(store:SqliteStore,fetcher:typeof fetch) {
  return new OpenRouterClient({allowRemote:true,ownerConsent:true,apiKey:'synthetic',fetcher,
    usage:{store,accountId:'a',conversationId:'chat'}});
}

test('account for replies, summaries and ASR independently of output validation',async t=>{
  const store=new SqliteStore();t.after(()=>store.close());
  const reply=client(store,async()=>Response.json({choices:[],usage:{cost:0.125,total_tokens:11}}));
  await assert.rejects(reply.generate({instructions:'test',messages:[],memories:[],styleExamples:[],limitations:[],worstCaseTextTokens:10}),/invalid_model_response/);
  const summary=client(store,async()=>Response.json({choices:[{message:{content:'Synthetic summary'}}],usage:{cost:0,total_tokens:1.5}}));
  assert.equal(await summary.summarize(input),'Synthetic summary');
  const voice=client(store,async()=>Response.json({text:'Synthetic transcript',usage:{cost:0.25}}));
  await assert.rejects(voice.transcribe(Buffer.of(1),()=>{throw new Error('blocked');}),/blocked/);
  await voice.transcribe(Buffer.of(1),()=>{});
  assert.deepEqual(store.aiUsage('a'),{calls:3,knownCostUsd:0.375,unknownCostCalls:0,byPurpose:[
    {purpose:'asr',calls:1,knownCostUsd:0.25,unknownCostCalls:0,reportedTokens:null},
    {purpose:'reply',calls:1,knownCostUsd:0.125,unknownCostCalls:0,reportedTokens:11},
    {purpose:'summary',calls:1,knownCostUsd:0,unknownCostCalls:0,reportedTokens:null},
  ]});
});

test('owner limits require active scope, validate both fields and replay without reverting later changes',async t=>{
  const store=new SqliteStore();
  const app=createApp({store,token:'synthetic',profileScope:{accountId:DEMO_ACCOUNT,profileId:'original',revision:1}});
  t.after(()=>app.close());
  const headers={authorization:'Bearer synthetic','x-otherme-profile':'original','x-otherme-revision':'1'};
  const url='/v1/ai-usage/limits',method='POST' as const;
  const expected={warningUsd:null,stopUsd:null};
  const payload={requestId:'set',warningUsd:0.1,stopUsd:1,expected};
  const get=async()=> (await app.inject({url:'/v1/ai-usage/periods',headers})).json().limits;
  assert.deepEqual(await get(),{warningUsd:null,stopUsd:null,blockedReason:null,warningReached:false});
  assert.equal((await app.inject({method,url,payload})).statusCode,401);
  assert.equal((await app.inject({method,url,payload,headers:{...headers,'x-otherme-revision':'2'}})).statusCode,409);
  for(const bad of [{expected:undefined},{stopUsd:0},{stopUsd:-1},{warningUsd:'1'},{warningUsd:2},{accountId:'other'},{stopUsd:undefined}]){
    assert.equal((await app.inject({method,url,payload:{...payload,...bad},headers})).statusCode,422);
  }
  assert.equal((await app.inject({method,url,payload,headers})).statusCode,200);
  assert.equal((await get()).stopUsd,1);
  assert.equal((await app.inject({method,url,payload:{...payload,stopUsd:null},headers})).statusCode,409);
  const stale={expected,requestId:'desktop',warningUsd:0.2,stopUsd:null};
  assert.equal((await app.inject({method,url,payload:stale,headers})).statusCode,409);
  assert.equal((await get()).stopUsd,1);
  const disable={expected:{warningUsd:0.1,stopUsd:1},warningUsd:null,stopUsd:null,requestId:'off'};
  assert.equal((await app.inject({method,url,payload:disable,headers})).statusCode,200);
  assert.equal((await app.inject({method,url,payload,headers})).statusCode,200);
  assert.equal((await get()).stopUsd,null);
});

test('UTC periods reset independently, including prior unknowns, with chat and account isolation',async t=>{
  const start=Date.UTC(2028,0,1);
  t.mock.timers.enable({apis:['Date'],now:start-1});
  const store=new SqliteStore(),headers={authorization:'Bearer synthetic'};
  const app=createApp({store,token:'synthetic'});
  t.after(()=>app.close());
  store.beginAiCall(DEMO_ACCOUNT,'demo-chat-0','asr','test')();
  store.saveAiLimits(DEMO_ACCOUNT,'set',{warningUsd:0.3,stopUsd:0.9},{warningUsd:null,stopUsd:null});
  assert.throws(()=>store.beginAiCall(DEMO_ACCOUNT,'demo-chat-1','reply','test'),/ai_cost_unknown/);
  t.mock.timers.setTime(start);
  const usage={costUsd:0.3,promptTokens:null,completionTokens:null,totalTokens:null};
  store.beginAiCall(DEMO_ACCOUNT,'demo-chat-0','summary','test')(usage);
  assert.equal(store.aiUsagePeriods(DEMO_ACCOUNT,start).limits?.warningReached,true);
  t.mock.timers.setTime(start+86_400_000);
  store.beginAiCall(DEMO_ACCOUNT,'demo-chat-1','reply','test')({...usage,costUsd:0.6});
  store.beginAiCall('other','demo-chat-0','reply','test');
  const account=(await app.inject({url:'/v1/ai-usage/periods',headers})).json();
  assert.equal(account.monthEnd,Date.UTC(2028,1,1));
  assert.equal(account.limits.blockedReason,'ai_monthly_limit');
  assert.deepEqual([account.today.calls,account.month.calls,account.lifetime.calls],[1,2,3]);
  const chat=(await app.inject({url:'/v1/conversations/demo-chat-0/ai-usage/periods',headers})).json();
  assert.deepEqual([chat.today.calls,chat.month.calls,chat.lifetime.calls],[0,1,2]);
  assert.equal(chat.lifetime.unknownCostCalls,1);
  assert.equal(chat.month.knownCostUsd,0.3);
  assert.equal(chat.limits,undefined);
});

test('a pending summary blocks a competing connection across UTC rollover without moving spend',async t=>{
  const midnight=Date.UTC(2028,0,1);
  t.mock.timers.enable({apis:['Date'],now:midnight-1});
  const dir=mkdtempSync('.usage-');
  const first=new SqliteStore(`${dir}/test.db`),other=new SqliteStore(`${dir}/test.db`);
  t.after(()=>{first.close();other.close();rmSync(dir,{recursive:true});});
  first.saveAiLimits('a','on',{warningUsd:null,stopUsd:1},{warningUsd:null,stopUsd:null});
  let resolve:(response:Response)=>void=()=>{};
  const pending=client(first,()=>new Promise<Response>(done=>{resolve=done;})).summarize(input);
  let calls=0;
  const competitor=client(other,async()=>{
    calls++;
    return Response.json({choices:[{message:{content:'Next'}}],usage:{cost:0}});
  });
  await assert.rejects(competitor.summarize(input),/ai_cost_unknown/);
  t.mock.timers.setTime(midnight);
  await assert.rejects(competitor.summarize(input),/ai_cost_unknown/);
  t.mock.timers.setTime(midnight+60_000);
  await assert.rejects(competitor.summarize(input),/ai_cost_unknown/);
  assert.equal(calls,0);
  const periods=()=>other.aiUsagePeriods('a',Date.now());
  assert.equal(periods().month.calls,0);
  assert.equal(periods().limits?.blockedReason,'ai_cost_unknown');
  assert.equal(periods().lifetime.calls,1);
  other.saveAiLimits('a','off',{warningUsd:null,stopUsd:null},{warningUsd:null,stopUsd:1});
  assert.equal(periods().limits?.blockedReason,null);
  await competitor.summarize(input);
  other.saveAiLimits('a','again',{warningUsd:null,stopUsd:1},{warningUsd:null,stopUsd:null});
  await assert.rejects(competitor.summarize(input),/ai_cost_unknown/);
  resolve(Response.json({choices:[{message:{content:'Previous'}}],usage:{cost:2}}));
  await pending;
  assert.equal(periods().limits?.blockedReason,null);
  assert.equal(periods().month.knownCostUsd,0);
  assert.equal(periods().lifetime.knownCostUsd,2);
  await competitor.summarize(input);
  assert.equal(calls,2);
});

test('abandoned calls expire after timeout plus grace without clearing monthly unknown costs',t=>{
  const midnight=Date.UTC(2028,0,1);
  t.mock.timers.enable({apis:['Date'],now:midnight-1});
  let elapsed=0;
  const store=new SqliteStore(':memory:',()=>elapsed);t.after(()=>store.close());
  const begin=()=>store.beginAiCall('a','chat','summary','test');
  begin();
  store.saveAiLimits('a','on',{warningUsd:null,stopUsd:1},{warningUsd:null,stopUsd:null});
  t.mock.timers.setTime(midnight);
  elapsed=34_999;
  assert.throws(begin,/ai_cost_unknown/);
  elapsed++;
  begin();
  elapsed+=35_000;
  assert.throws(begin,/ai_cost_unknown/);
  assert.equal(store.aiUsage('a').unknownCostCalls,2);
});

test('one in-flight call blocks every provider path, then reported spend can overshoot once',async t=>{
  const store=new SqliteStore();t.after(()=>store.close());
  store.saveAiLimits('a','set',{warningUsd:null,stopUsd:0.25},{warningUsd:null,stopUsd:null});
  let resolve:(response:Response)=>void=()=>{};
  const pending=new Promise<Response>(done=>{resolve=done;});
  let calls=0;
  const model=client(store,()=>{calls++;return pending;});
  const first=model.summarize(input);
  const reply=()=>model.generate({instructions:'test',messages:[],memories:[],styleExamples:[],limitations:[],worstCaseTextTokens:10});
  await assert.rejects(reply(),/ai_cost_unknown/);
  await assert.rejects(model.transcribe(Buffer.of(1),()=>{}),/ai_cost_unknown/);
  await assert.rejects(model.summarize(input),/ai_cost_unknown/);
  resolve(Response.json({choices:[{message:{content:'Summary'}}],usage:{cost:0.3}}));
  await first;
  await assert.rejects(reply(),/ai_monthly_limit/);
  assert.equal(calls,1);
  assert.equal(store.aiUsage('a').calls,1);
  assert.equal(store.aiUsage('a').knownCostUsd,0.3);
});

test('unreported costs stop further calls until disabled, warning alone never blocks',async t=>{
  const store=new SqliteStore();t.after(()=>store.close());
  store.saveAiLimits('a','set',{warningUsd:0.1,stopUsd:1},{warningUsd:null,stopUsd:null});
  const model=client(store,async()=>Response.json({choices:[{message:{content:'Summary'}}]}));
  await model.summarize(input);
  await assert.rejects(model.summarize(input),/ai_cost_unknown/);
  store.saveAiLimits('a','off',{warningUsd:0.1,stopUsd:null},{warningUsd:0.1,stopUsd:1});
  await model.summarize(input);
  assert.equal(store.aiUsage('a').unknownCostCalls,2);
});

test('replayed drafts still work while new owner and automatic drafts stop before generation',async t=>{
  const store=new SqliteStore();let calls=0;
  const remoteModel={generate:async()=>{
    calls++;return {kind:'text' as const,text:'Hi',reason:'Synthetic'};
  }};
  const app=createApp({store,token:'synthetic',remoteModel});
  t.after(()=>app.close());
  const flow=new Workflow(store,DEMO_ACCOUNT);
  flow.setModelConsent(true,'consent');
  const draft=(id:string)=>app.inject({method:'POST',url:'/v1/conversations/demo-chat-6/draft',
    headers:{authorization:'Bearer synthetic'},payload:{requestId:id}});
  const first=await draft('first');
  assert.equal(first.statusCode,200);
  flow.dismissDraft(first.json().id,'dismiss');
  store.beginAiCall(DEMO_ACCOUNT,'demo-chat-1','reply','test');
  store.saveAiLimits(DEMO_ACCOUNT,'set',{warningUsd:null,stopUsd:1},{warningUsd:null,stopUsd:null});
  assert.deepEqual((await draft('first')).json(),first.json());
  const blocked=await draft('next');
  assert.equal(blocked.statusCode,429);
  assert.equal(blocked.json().error,'ai_cost_unknown');
  const generate=draftGenerator(flow,remoteModel);
  await assert.rejects(generate('demo-chat-6','automatic','auto_reply'),/ai_cost_unknown/);
  assert.deepEqual(store.reviewDrafts(DEMO_ACCOUNT,['demo-chat-6']),[]);
  assert.equal(calls,1);
});

test('malformed or absent billing data and failed attempts never imply free calls',async t=>{
  const midnight=Date.UTC(2028,0,1);
  t.mock.timers.enable({apis:['Date'],now:midnight-1});
  const store=new SqliteStore();t.after(()=>store.close());
  for(const usage of [undefined,null,{cost:'0'},{cost:-1,total_tokens:4}]) {
    const model=client(store,async()=>Response.json({choices:[{message:{content:'Summary'}}],usage}));
    assert.equal(await model.summarize(input),'Summary');
  }
  await assert.rejects(client(store,async()=>new Response('{')).summarize(input),/invalid_model_response/);
  await assert.rejects(client(store,async()=>new Response(null,{status:503})).summarize(input),/model_request_failed/);
  await assert.rejects(client(store,async()=>{throw new Error('timeout');}).summarize(input),/timeout/);
  await assert.rejects(client(store,async()=>{throw new Error('timeout');}).transcribe(Buffer.of(1),()=>{}),/transcription_unknown/);
  store.saveAiLimits('a','on',{warningUsd:null,stopUsd:1},{warningUsd:null,stopUsd:null});
  assert.throws(()=>store.assertAiSpending('a',Date.now()),/ai_cost_unknown/);
  t.mock.timers.setTime(midnight);
  store.assertAiSpending('a',Date.now());
  assert.deepEqual(store.aiUsage('a'),{calls:8,knownCostUsd:null,unknownCostCalls:8,byPurpose:[
    {purpose:'asr',calls:1,knownCostUsd:null,unknownCostCalls:1,reportedTokens:null},
    {purpose:'summary',calls:7,knownCostUsd:null,unknownCostCalls:7,reportedTokens:4},
  ]});
});

test('owner totals isolate chats and accounts and ignore repeated settlement',async t=>{
  const store=new SqliteStore();
  const app=createApp({store,token:'synthetic',profileScope:{accountId:DEMO_ACCOUNT,profileId:'original',revision:1}});
  t.after(()=>app.close());
  assert.deepEqual(store.aiUsage(DEMO_ACCOUNT),{calls:0,knownCostUsd:null,unknownCostCalls:0,byPurpose:[]});
  const settle=store.beginAiCall(DEMO_ACCOUNT,'demo-chat-0','reply','test');
  const usage={costUsd:0.5,promptTokens:null,completionTokens:null,totalTokens:null};
  settle(usage);settle({...usage,costUsd:1});
  store.beginAiCall(DEMO_ACCOUNT,'demo-chat-1','asr','test');
  store.beginAiCall('other','demo-chat-0','reply','test')(usage);
  const url='/v1/ai-usage';
  const headers={authorization:'Bearer synthetic','x-otherme-profile':'original','x-otherme-revision':'1'};
  assert.equal((await app.inject({url})).statusCode,401);
  assert.equal((await app.inject({url,headers:{...headers,'x-otherme-revision':'2'}})).statusCode,409);
  const result=await app.inject({url,headers});
  assert.equal(result.statusCode,200);
  assert.equal(result.json().calls,2);assert.equal(result.json().knownCostUsd,0.5);assert.equal(result.json().unknownCostCalls,1);
  const chat=await app.inject({url:'/v1/conversations/demo-chat-0/ai-usage',headers});
  assert.deepEqual(chat.json(),{calls:1,knownCostUsd:0.5,unknownCostCalls:0,byPurpose:[
    {purpose:'reply',calls:1,knownCostUsd:0.5,unknownCostCalls:0,reportedTokens:null},
  ]});
});
