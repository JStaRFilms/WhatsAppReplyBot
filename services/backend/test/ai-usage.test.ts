import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteStore } from '@replybot/core';
import { OpenRouterClient } from '../src/openrouter.ts';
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

test('malformed or absent billing data and failed attempts never imply free calls',async t=>{
  const store=new SqliteStore();t.after(()=>store.close());
  for(const usage of [undefined,null,{cost:'0'},{cost:-1,total_tokens:4}]) {
    const model=client(store,async()=>Response.json({choices:[{message:{content:'Summary'}}],usage}));
    assert.equal(await model.summarize(input),'Summary');
  }
  await assert.rejects(client(store,async()=>new Response('{')).summarize(input),/invalid_model_response/);
  await assert.rejects(client(store,async()=>new Response(null,{status:503})).summarize(input),/model_request_failed/);
  await assert.rejects(client(store,async()=>{throw new Error('timeout');}).summarize(input),/timeout/);
  assert.deepEqual(store.aiUsage('a'),{calls:7,knownCostUsd:null,unknownCostCalls:7,byPurpose:[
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
