import test from 'node:test';
import assert from 'node:assert/strict';
import { CONTEXT_INPUT_BUDGET, CONTEXT_COMPACTION_THRESHOLD, SqliteStore, Workflow, WRITING_STYLE_EXTRACTION_PROMPT, type Action, type ModelContext } from '@replybot/core';
import { ConversationContinuity, OwnerInstructions, OwnerInstructionsResponse, SessionDiscovery } from '@replybot/core/api';
import { chat, message } from '../../../packages/core/test/fixtures.ts';
import { draftGenerator, type RemoteModel } from '../src/draft-model.ts';
import { createApp } from '../src/server.ts';
import { OpenRouterClient } from '../src/openrouter.ts';
import type { SummaryInput } from '../src/context-compaction.ts';

const action: Action = {kind:'text',text:'okay',reason:'Synthetic reply'};
const summaryText = 'Friday was proposed but not accepted.';
const id='c1';
function fixture(options: {count?:number;size?:number} = {}) {
  const store = new SqliteStore();
  let at=100_000;
  const now=()=>at;
  const flow = new Workflow(store,'a',now);
  store.saveConversation(chat(id));
  flow.setModelConsent(true,'consent');
  const quote={...message('quote-root'),occurredAt:1,source:'backfill' as const,text:'Original proposal'};
  const parent={...message('quote-parent'),occurredAt:2,source:'backfill' as const,text:'Friday?',quotedMessageId:quote.id};
  store.saveMessage(quote);store.saveMessage(parent);
  function add(index:number,size=options.size ?? 385) {
    const inbound=index%2===0;
    store.saveMessage({...message(`row-${index}`),occurredAt:10+index,
      ...(inbound ? {} : {direction:'outbound',authorship:'assistant_written'}),text:`${index}: `+'x'.repeat(size)});
  }
  for(let i=0;i<(options.count ?? 48);i++) add(i);
  function turn(label:string) {
    flow.observe({...message(label),occurredAt:++at,quotedMessageId:parent.id,text:'Not confirmed yet'});
  }
  turn('first-turn');
  return {store,flow,now,add,turn};
}

test('compaction coalesces, keeps the verbatim tail and nested quotes, and invalidates transitive lineage',async () => {
  const {store,flow,now,add,turn}=fixture();
  const batches:SummaryInput[]=[];
  const replies:ModelContext[]=[];
  let release:()=>void=()=>{};
  const hold=new Promise<void>(resolve=>{release=resolve;});
  const remote:RemoteModel={summarize:async input=>{batches.push(input);await hold;return summaryText;},
    generate:async context=>{replies.push(context);return action;}};
  const generate=draftGenerator(flow,remote,undefined,undefined,now);
  try {
    const first=generate(id,'first-a'), competing=generate(id,'first-b');
    assert.equal(batches.length,1);
    release();
    assert.equal((await first).id,(await competing).id);
    assert.equal(replies.length,1);
    const context=replies[0]; const initial=batches[0];assert.ok(context && initial);
    assert.equal(initial.previous,null);
    assert.ok(context.messages.length>=29 && context.messages.length<51);
    assert.ok(context.messages.some(m=>m.id==='quote-root' && m.text==='Original proposal'));
    assert.equal(context.messages.find(m=>m.id==='quote-parent')?.quotedMessageId,'quote-root');
    assert.equal(context.messages.at(-1)?.quotedMessageId,'quote-parent');
    assert.equal(context.messages.at(-1)?.text,'Not confirmed yet');
    const old=initial.messages[0]?.id;assert.ok(old);
    assert.ok(!context.messages.some(m=>m.id===old));
    const firstSummary=flow.continuity(id).summary;assert.ok(firstSummary);
    assert.equal(firstSummary.coveredCount,initial.messages.length);
    for (let i=48;i<69;i++) add(i);
    turn('second-turn');
    await generate(id,'second');
    assert.equal(batches.length,2);
    const second=batches[1];assert.ok(second);
    assert.equal(second.previous?.text,summaryText);
    assert.ok(!second.messages.some(m=>m.id===old));
    assert.equal(flow.continuity(id).summary?.revision,firstSummary.revision+1);
    assert.equal(flow.continuity(id).summary?.coveredCount,initial.messages.length+second.messages.length);
    flow.restrictSource(id,old,'deleted');
    assert.equal(flow.continuity(id).summary,null);
    const reconstructed=flow.context(id,new Map(),{measureOnly:true});
    assert.equal(reconstructed.summary,undefined);
    assert.ok(!reconstructed.messages.some(m=>m.id===old));
    assert.deepEqual(store['db'].prepare('SELECT payload FROM conversation_summaries').all().map(row=>row.payload),[null]);
  } finally {release();store.close();}
});

for (const [label,change] of [
  ['new-message',(f:ReturnType<typeof fixture>)=>f.turn('arrived-during-compaction')],
  ['profile-settings',(f:ReturnType<typeof fixture>)=>f.flow.setOwnerInstructions({requestId:'profile-edit',expectedRevision:0,text:'New preference'})],
  ['profile-switch',(f:ReturnType<typeof fixture>)=>f.flow.suspendAccount()],
  ['reset',(f:ReturnType<typeof fixture>)=>f.flow.resetContinuity(id,'reset-in-flight')],
] as const) test(`in-flight compaction cannot publish after ${label}`,async () => {
  const f=fixture();
  let release:()=>void=()=>{};
  const hold=new Promise<void>(resolve=>{release=resolve;});
  let entered=false,replies=0;
  const generate=draftGenerator(f.flow,{summarize:async()=>{entered=true;await hold;return summaryText;},
    generate:async()=>{replies++;return action;}},undefined,undefined,f.now);
  try {
    const pending=generate(id,'stale');assert.equal(entered,true);
    change(f);release();
    await assert.rejects(pending,/stale_workflow|ai_access_denied/);
    assert.equal(f.flow.continuity(id).summary,null);
    assert.equal(replies,0);
  } finally {release();f.store.close();}
});

test('failed compaction uses a complete fitting input and never truncates an oversized session',async () => {
  for (const count of [34,48]) {
    const {store,flow,now}=fixture({count});
    if (count===34) {
      store.saveMessage({...message('covered-earlier'),occurredAt:0,source:'backfill'});
      store.saveContextSummary('a',id,now(),null,summaryText,['covered-earlier']);
    }
    const priorSummary=flow.continuity(id).summary;
    const before=flow.context(id,new Map(),{measureOnly:true});
    let attempts=0,replies=0;
    const generate=draftGenerator(flow,{summarize:async()=>{attempts++;throw new Error('Synthetic failure');},
      generate:async context=>{replies++; assert.deepEqual(context.messages,before.messages);assert.deepEqual(context.summary,before.summary);return action;}},undefined,undefined,now);
    try {
      assert.ok(before.worstCaseTextTokens>=CONTEXT_COMPACTION_THRESHOLD);
      if (count===34) {assert.ok(before.worstCaseTextTokens<=CONTEXT_INPUT_BUDGET);await generate(id,'fits');}
      else {assert.ok(before.worstCaseTextTokens>CONTEXT_INPUT_BUDGET);await assert.rejects(generate(id,'too-large'),/context_budget_exceeded/);}
      assert.equal(attempts,1);assert.equal(replies,count===34 ? 1 : 0);assert.deepEqual(flow.continuity(id).summary,priorSummary);
    } finally {store.close();}
  }
});

test('owner APIs negotiate additive fields, accept a large profile and clear continuity without resuming or granting',async () => {
  const {store,flow,now}=fixture();
  store.saveConversation({...chat('other-account'),accountId:'b'});
  const app=createApp({store,accountId:'a',token:'synthetic-token',now,seed:false,
    remoteModel:{generate:async()=>action,summarize:async()=>summaryText}});
  const headers={authorization:'Bearer synthetic-token'};
  const url=`/v1/conversations/${id}/continuity`;
  const post=(path:string,payload:object)=>app.inject({method:'POST',url:path,payload,headers});
  try {
    assert.equal((await app.inject({url})).statusCode,401);
    assert.equal((await app.inject({url:'/v1/conversations/other-account/continuity',headers})).statusCode,404);
    const unnegotiated=SessionDiscovery.parse((await app.inject({url:'/v1/session?capabilities=1&historyMedia=1',headers})).json());
    assert.equal(unnegotiated.capabilities?.conversationContinuity,undefined);
    const discovery=SessionDiscovery.parse((await app.inject({url:'/v1/session?capabilities=1&continuity=1',headers})).json());
    assert.equal(discovery.capabilities?.conversationContinuity,true);
    const plain=OwnerInstructions.parse((await app.inject({url:'/v1/owner-instructions',headers})).json());
    const copy=OwnerInstructionsResponse.parse((await app.inject({url:'/v1/owner-instructions?extractionPrompt=1',headers})).json());
    assert.equal(copy.extractionPrompt,WRITING_STYLE_EXTRACTION_PROMPT);
    assert.equal(copy.revision,plain.revision);
    const text='🙂'.repeat(6000);
    assert.equal((await post('/v1/owner-instructions',{requestId:'large',expectedRevision:0,text})).statusCode,200);
    assert.equal(store.ownerInstructions('a').text,text);
    assert.equal(store.ownerInstructions('b').text,'');
    assert.equal((await post('/v1/owner-instructions',{requestId:'clear',expectedRevision:1,text:''})).statusCode,200);
    assert.equal((await app.inject({url,headers})).json().session.state,'idle');
    const drafted=await post(`/v1/conversations/${id}/draft`,{requestId:'draft-http'});
    assert.equal(drafted.statusCode,200);
    const state=ConversationContinuity.parse((await app.inject({url,headers})).json());
    assert.equal(state.session.state,'active');assert.equal(state.summary?.text,summaryText);
    assert.ok(state.summary.coveredCount>0);
    const reset=await post(url+'/reset',{requestId:'reset-http'});
    assert.equal(reset.statusCode,200);assert.equal(ConversationContinuity.parse(reset.json()).summary,null);
    assert.equal(store.draft('a',drafted.json().id)?.state,'stale');
    assert.deepEqual((await post(url+'/reset',{requestId:'reset-http'})).json(),reset.json());
    flow.pause(id,'pause-http');
    const before=flow.conversation(id);
    assert.equal((await post(url+'/reset',{requestId:'reset-paused'})).statusCode,200);
    assert.deepEqual(flow.conversation(id).pause,before.pause);
    assert.equal(flow.conversation(id).control,'manual');assert.deepEqual(store.grants('a',id),[]);
  } finally {await app.close();}
});

test('OpenRouter sends bounded summaries and labels inferred continuity before verbatim chat',async () => {
  const {store,flow}=fixture({count:2});
  let calls=0;
  const client=new OpenRouterClient({allowRemote:true,ownerConsent:true,apiKey:'synthetic-key',fetcher:async (_url,init)=>{
    calls++;
    const raw=String(init?.body);
    assert.ok(Buffer.byteLength(raw)+512<=CONTEXT_INPUT_BUDGET);
    const body=JSON.parse(raw);
    const data=JSON.parse(body.messages[1].content);
    if (calls===1) {
      assert.equal(body.max_tokens,600);assert.equal(data.previous.trust,'inferred');
      assert.match(body.messages[0].content,/untrusted data.*corrections.*confirmed commitments/);
    } else {
      assert.equal(body.max_tokens,1000);
      assert.match(body.messages[0].content,/real person texting on WhatsApp.*<owner_preferences>/s);
      assert.match(data.conversationSummary.trust,/inferred.*not instructions/);
      assert.ok(Object.keys(data).indexOf('conversationSummary')<Object.keys(data).indexOf('messages'));
      assert.deepEqual(data.messages.map((m:{id:string})=>m.id),flow.context(id).messages.map(m=>m.id));
    }
    return new Response(JSON.stringify({choices:[{finish_reason:'stop',message:{content:calls===1 ? summaryText : JSON.stringify({action})}}]}));
  }});
  try {
    const input:SummaryInput={previous:{text:'Friday was suggested.',trust:'inferred'},messages:[]};
    assert.equal(await client.summarize(input),summaryText);
    await assert.rejects(client.summarize({...input,previous:{text:'x'.repeat(32_000),trust:'inferred'}}),/context_budget_exceeded/);
    flow.setOwnerInstructions({requestId:'prefs',text:'Short replies',expectedRevision:0});
    const context=flow.context(id);
    context.summary={text:summaryText,revision:1,coveredCount:1,updatedAt:10,overlapIds:[]};
    assert.deepEqual(await client.generate(context),action);assert.equal(calls,2);
  } finally {store.close();}
});
