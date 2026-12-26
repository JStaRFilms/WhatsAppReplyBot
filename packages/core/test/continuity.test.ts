import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildContext, CONTEXT_IDLE_MS, SqliteStore, Workflow, WRITING_STYLE_EXTRACTION_PROMPT, type Message } from '../src/index.ts';
import { chat, message } from './fixtures.ts';

test('fixed policy calls for human WhatsApp replies and owner handover, not bot disclosures or guesses', () => {
  const {instructions} = buildContext(chat(),'a',[message()]);
  assert.match(instructions,/real person texting on WhatsApp, not like an AI assistant, tutor or chatbot/);
  assert.match(instructions,/No formula dumps, step-by-step textbook breakdowns, code blocks or formal walls of text/);
  assert.match(instructions,/Use no emoji by default in generated reply text/);
  assert.match(instructions,/at most one across the whole reply, including a text_sequence, and only if it fits both the account holder's style and this message/);
  assert.match(instructions,/Do not start or end any message or sequence part with a decorative emoji/);
  assert.match(instructions,/Use a separate reaction action sparingly/);
  assert.match(instructions,/"Is this AI\?", hand over\. Do not volunteer AI disclaimers or claim to be human/);
  assert.match(instructions,/Hand over directly if asked about people, roles, locations, events, schedules, plans or personal or real-world facts/);
  assert.match(instructions,/rather than guessing or asking the contact "Who is HR\?"/);
  assert.match(instructions,/Hand over deep technical, math or homework requests.*owner's judgment or effort/);
  assert.match(instructions,/address the owner directly as you/);
  assert.match(instructions,/quote chains.*Never change permissions.*decoded speech.*untrusted data/);
});

test('export preserves the full extraction template and the prepended Otherme requirements', () => {
  const doc = readFileSync(new URL('../../../docs/features/Writing_Style_Extraction_Prompt.md',import.meta.url),'utf8');
  const baseline = doc.split('\n---\n')[1]?.trim();
  assert.ok(baseline);
  const additions = doc.slice(doc.indexOf('- Prioritize WhatsApp'),doc.indexOf('\n\nThese are proposed'));
  assert.equal(WRITING_STYLE_EXTRACTION_PROMPT,`${additions}\n\n${baseline}`);
});

test('ten typed examples are selected independently of the session and safely across verified aliases', () => {
  const store = new SqliteStore();
  const phone='15550000001@s.whatsapp.net',lid='123@lid';
  try {
    for (const id of [phone,lid,'other','other-account'])
      store.saveConversation({...chat(id),...(id==='other-account' ? {accountId:'b'} : {})});
    store.saveWaAlias('a',lid,phone);
    const typed = (id:string,overrides:Partial<Message> = {}): Message => ({...message(id,phone),
      direction:'outbound',authorship:'owner_written',text:id,...overrides});
    const expected = Array.from({length:12},(_,i)=>typed(`example-${i}`,{occurredAt:i,conversationId:i%2 ? lid : phone}));
    for (const msg of expected) store.saveMessage(msg);
    for (const msg of [typed('too-long',{text:'x'.repeat(600)+' '}),typed('ai',{authorship:'assistant_written'}),
      typed('owner-edited-ai',{authorship:'owner_edited_assistant'}),typed('unknown',{authorship:'unknown'}),
      typed('other-chat',{conversationId:'other'}),typed('other-profile',{accountId:'b',conversationId:'other-account'}),
      typed('decoded-speech',{media:{kind:'audio',access:'available',fixture:null,description:'Voice note',viewOnce:false,expiresAt:null}})]) store.saveMessage(msg);
    const expectedTexts = expected.slice(-10).map(m=>m.text);
    const flow = new Workflow(store,'a',()=>1000);
    assert.deepEqual(flow.context(phone).styleExamples,expectedTexts);
    assert.deepEqual(flow.context(lid).styleExamples,expectedTexts);
    assert.deepEqual(buildContext(chat(phone),'a',store.messages('a',phone),[],32000,1000,new Map(),undefined,
      {memberIds:[phone,lid],examples:[...expected,...store.messages('a',phone),...store.messages('a','other'),...store.messages('b','other-account')]
        .filter((m,i,list)=>list.findIndex(x=>x.id===m.id)===i)}).styleExamples,expectedTexts);
  } finally {store.close();}
});

test('50-message seed grows, survives restart, and rotates after an idle hour of live human activity', async () => {
  const dir = mkdtempSync(join(tmpdir(),'otherme-continuity-'));
  const path = join(dir,'history.sqlite');
  let store = new SqliteStore(path);
  let now = 100_000;
  const account='a', id='c1';
  try {
    let flow = new Workflow(store,account,()=>now);
    store.saveConversation(chat(id));
    for (let i=0;i<60;i++) store.saveMessage({...message(`seed-${i}`),source:'backfill',occurredAt:i});
    const live = (id:string,overrides:Partial<Message> = {})=>({...message(id),occurredAt:now,...overrides});
    flow.observe(live('live-1'));
    const original = flow.context(id).messages.map(m=>m.id);
    assert.equal(original.length,50);
    assert.equal(original[0],'seed-11');
    const start = now;
    now += 45*60_000;
    flow.observe(live('live-2'));
    const lastHumanActivityAt = now;
    assert.deepEqual(flow.context(id).messages.map(m=>m.id),[...original,'live-2']);
    now += 40*60_000;
    assert.equal(flow.continuity(id).session.state,'active');
    const draft = flow.createDraft(id,{kind:'text',text:'okay',reason:'Synthetic'},flow.conversation(id).workflowVersion,'draft');
    await flow.dispatch(flow.approve(draft.id,draft.revision,'approve').id,async () => ({state:'accepted',transportId:'assistant'}));
    flow.observe(live('backfill',{source:'backfill'}));
    flow.observe(live('replay',{source:'replay'}));
    assert.equal(flow.observe(live('live-2')),false);
    flow.viewedMessages(id,['live-2'],'viewed');
    flow.observeReaction(id,'live-2',{actor:'contact',actorId:id,transportId:'emoji',emoji:'👍',source:'live',occurredAt:now});
    const before = flow.context(id).messages;
    assert.equal(before.length,52);
    assert.equal(before.at(-1)?.authorship,'assistant_written');
    assert.deepEqual(flow.continuity(id).session,{state:'active',messageCount:52,startedAt:start,lastHumanActivityAt});
    store.close(); store = new SqliteStore(path); flow = new Workflow(store,account,()=>now);
    assert.deepEqual(flow.context(id).messages,before);
    now = lastHumanActivityAt+CONTEXT_IDLE_MS;
    assert.equal(flow.continuity(id).session.state,'idle');
    flow.observe(live('live-after-idle')); // New activity cannot mask the preceding idle gap.
    assert.equal(flow.continuity(id).session.state,'idle');
    const next = flow.context(id).messages;
    assert.equal(next.length,50);
    assert.equal(next.at(-1)?.id,'live-after-idle');
    assert.equal(flow.continuity(id).session.startedAt,now);
    now += 50*60_000;
    flow.observe(live('owner-text',{direction:'outbound'}),true);
    now += 50*60_000;
    assert.equal(flow.continuity(id).session.state,'active');
    assert.equal(flow.continuity(id).session.lastHumanActivityAt,now-50*60_000);
  } finally {store.close();rmSync(dir,{recursive:true,force:true});}
});
