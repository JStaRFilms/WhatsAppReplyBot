import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CONTEXT_IDLE_MS, SqliteStore, Workflow } from '../src/index.ts';
import { chat, message } from './fixtures.ts';

const phone='15550000001@s.whatsapp.net',lid='123@lid';
const text='A time was proposed, not agreed.';

test('summary persistence and timed expiry work across aliases, idle rotation, restart and draft approval', () => {
  const dir=mkdtempSync(join(tmpdir(),'otherme-summary-'));
  const path=join(dir,'history.sqlite');
  let store=new SqliteStore(path), now=1000;
  try {
    let flow=new Workflow(store,'a',()=>now);
    store.saveConversation(chat(phone));store.saveConversation({...chat(lid),kind:'unknown'});
    store.saveWaAlias('a',lid,phone);
    flow.setModelConsent(true,'consent');
    const expiresAt=now+CONTEXT_IDLE_MS+1000;
    store.saveMessage({...message('old-source',lid),media:{kind:'image',access:'available',fixture:null,
      description:'Synthetic attachment',viewOnce:false,expiresAt}});
    store.saveMessage({...message('latest',phone),occurredAt:500});
    flow.context(phone);
    store.saveContextSummary('a',lid,now,null,text,['old-source']);
    const state=flow.continuity(lid);
    assert.deepEqual(flow.continuity(phone),state);assert.equal(state.summary?.text,text);
    assert.deepEqual(store.drafts('a'),[]);
    store.close();store=new SqliteStore(path);flow=new Workflow(store,'a',()=>now);
    assert.deepEqual(flow.continuity(phone),state);
    now+=CONTEXT_IDLE_MS;
    assert.equal(flow.continuity(lid).session.state,'idle');
    const next=flow.context(phone);
    assert.equal(next.summary?.text,text);
    assert.equal(flow.continuity(lid).session.startedAt,now);
    const draft=flow.createDraft(phone,{kind:'text',text:'okay',reason:'Synthetic'},flow.conversation(phone).workflowVersion,'draft');
    now=expiresAt;
    assert.throws(()=>flow.approve(draft.id,draft.revision,'approve'),/stale_draft/);
    assert.equal(flow.continuity(phone).summary,null);
    assert.equal(flow.continuity(lid).summary,null);
    assert.ok(!flow.context(phone).messages.some(m=>m.id==='old-source'));
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});

for (const reason of ['conflict','exclusion','revoked-consent'] as const) test(`${reason} clears a summary across verified aliases`, () => {
  const store=new SqliteStore();
  const flow=new Workflow(store,'a',()=>1000);
  try {
    store.saveConversation(chat(phone));store.saveConversation({...chat(lid),kind:'unknown'});store.saveWaAlias('a',lid,phone);
    store.saveConversation({...chat('b-chat'),accountId:'b'});
    store.saveMessage(message('alias-source',lid));
    store.saveMessage({...message('other-source','b-chat'),accountId:'b',transportId:'alias-source'});
    flow.setModelConsent(true,'consent');store.saveModelConsent('b',true);
    store.saveContextSummary('b','b-chat',1000,null,'Different account.',['other-source']);
    store.saveContextSummary('a',phone,1000,null,text,['alias-source']);
    if (reason==='conflict') flow.restrictSource(phone,'alias-source','conflict');
    else if (reason==='exclusion') store.saveConversation({...flow.conversation(lid),excluded:true});
    else flow.setModelConsent(false,'revoke');
    assert.equal(flow.continuity(lid).summary,null);
    assert.equal(flow.continuity(phone).summary,null);
    assert.equal(store.continuity('b','b-chat',1000).summary?.text,'Different account.');
  } finally {store.close();}
});
