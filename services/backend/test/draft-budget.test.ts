import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DomainError, SqliteStore, Workflow, type Action } from '@replybot/core';
import { draftBudget, draftGenerator } from '../src/draft-model.ts';
import { createApp } from '../src/server.ts';
import { DEMO_ACCOUNT, seedDemo } from '../src/seed.ts';

const chat = 'demo-chat-6', otherChat = 'demo-chat-7';
const action: Action = {kind:'text',text:'Okay',reason:'Synthetic draft'};

test('contact draft attempts survive restart and mode changes, and reset at midnight UTC', async t => {
  const dir = mkdtempSync(join(tmpdir(),'otherme-draft-budget-'));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,'test.sqlite');
  let at = 86_400_000 + 1_000_000, calls = 0;
  const now = ()=>at;
  const model = {generate:async()=>{calls++;return action;}};
  const store = new SqliteStore(path);
  try {
    seedDemo(store,at);
    const flow = new Workflow(store,DEMO_ACCOUNT,now);
    flow.setModelConsent(true,'consent');
    const generate = draftGenerator(flow,model,undefined,undefined,now);
    for (let i=0;i<5;i++) {
      const draft = await generate(chat,'auto-'+i,'background');
      flow.dismissDraft(draft.id,'dismiss-auto-'+i);
    }
    await assert.rejects(generate(chat,'over-first-limit','background'), /contact_draft_limit/);
    assert.equal(calls,5);
  } finally {store.close();}

  const reopened = new SqliteStore(path);
  const app = createApp({store:reopened,seed:false,token:'test-owner-token',now,remoteModel:model});
  const post = (requestId:string)=>app.inject({method:'POST',url:`/v1/conversations/${chat}/draft`,
    headers:{authorization:'Bearer test-owner-token'},payload:{requestId}});
  try {
    const flow = new Workflow(reopened,DEMO_ACCOUNT,now);
    for (const mode of ['auto_reply','draft_only'] as const) {
      const proposal = flow.propose(chat,{kind:'change_mode',mode},'change-'+mode);
      flow.confirm(proposal.id,proposal.payloadHash,'confirm-'+mode);
    }
    const generate = draftGenerator(flow,model,undefined,undefined,now);
    await assert.rejects(generate(chat,'over-after-restart','background'), /contact_draft_limit/);
    for (let i=0;i<5;i++) {
      const result = await post('manual-'+i);
      assert.equal(result.statusCode,200);
      flow.dismissDraft(result.json().id,'dismiss-manual-'+i);
    }
    const limited = await post('eleventh-attempt');
    assert.equal(limited.statusCode,429); assert.deepEqual(limited.json(),{error:'contact_draft_limit'});
    assert.equal(reopened.outboxes(DEMO_ACCOUNT).length,0);
    assert.equal(calls,10);
    const resetsAt = draftBudget(flow,[chat],at,null).resetsAt;
    at = resetsAt;
    assert.equal(draftBudget(flow,[chat],at,null).attempts,0);
    assert.equal(calls,10);
    const previous = reopened.recentMessages(DEMO_ACCOUNT,chat).at(-1);
    assert.ok(previous);
    flow.observe({...previous,id:'next-day-inbound',transportId:'next-day-inbound',occurredAt:at,source:'live'});
    await generate(chat,'next-day','background');
    assert.equal(calls,11);
  } finally {await app.close();}
});

test('an account background limit counts failed attempts without blocking an explicit draft', async () => {
  const store = new SqliteStore();
  const now = ()=>10_000_000;
  seedDemo(store,now());
  const flow = new Workflow(store,DEMO_ACCOUNT,now);
  flow.setModelConsent(true,'consent');
  let calls = 0;
  const generate = draftGenerator(flow,{generate:async()=>{
    if (++calls===1) throw new DomainError('model_request_failed',502);
    return action;
  }},undefined,undefined,now,1);
  try {
    await assert.rejects(generate(chat,'failed','background'), /model_request_failed/);
    await assert.rejects(generate(otherChat,'blocked','background'), /account_draft_limit/);
    assert.equal(calls,1);
    const draft = await generate(otherChat,'draft-once');
    assert.equal(draft.state,'pending');
    assert.equal(calls,2);
    assert.equal(draftBudget(flow,[otherChat],now(),1).accountBackgroundAttempts,1);
    const sent = flow.manualSend(otherChat,action,'owner-answer');
    await flow.dispatch(sent.id,async()=>({state:'accepted',transportId:'owner-sent'}));
    assert.equal(store.draft(DEMO_ACCOUNT,draft.id)?.state,'dismissed');
  } finally {store.close();}
});
