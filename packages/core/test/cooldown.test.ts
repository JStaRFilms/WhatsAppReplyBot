import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/store.ts';
import { automaticDecision } from '../src/policy.ts';
import { Workflow } from '../src/workflow.ts';
import { chat,message } from './fixtures.ts';
function setup(){const store=new SqliteStore();store.saveConversation({...chat(),mode:'auto_reply'});store.saveMessage(message());let now=1000;const flow=new Workflow(store,'a',()=>now);const p=flow.propose('c1',{kind:'delegate',maxUnits:20,expiresAt:1000000},'grant');flow.confirm(p.id,p.payloadHash,'confirmed');return{store,flow,setNow:(n:number)=>{now=n;}};}
async function ownerReply(flow:Workflow,id:string){const o=flow.manualSend('c1',{kind:'text',text:'Owner answer',reason:'Test'},id);await flow.dispatch(o.id,async()=>({state:'accepted',transportId:id}));}
test('owner cooldown produces a catch-up draft job and preserves original grant limits',async()=>{
 const {store,flow,setNow}=setup();try{
 const g=store.grants('a')[0];await ownerReply(flow,'owner');
 assert.equal(flow.conversation('c1').pause?.until,301000);assert.equal(store.grants('a')[0]?.state,'active');
 setNow(10000);flow.observe({...message('new'),occurredAt:10000});setNow(300999);assert.deepEqual(flow.expirePauses(),[]);
 setNow(301000);const jobs=flow.expirePauses();assert.equal(jobs[0]?.conversationId,'c1');assert.equal(jobs[0]?.messageId,'new');assert.equal(flow.conversation('c1').control,'assistant_allowed');
 assert.equal(store.grants('a')[0]?.id,g?.id);assert.equal(store.grants('a')[0]?.maxUnits,20);
 flow.finishCatchUp('c1','new');assert.deepEqual(flow.expirePauses(),[]);
 }finally{store.close();}
});
test('replaying an accepted dispatch cannot extend its owner cooldown',async()=>{
 const {store,flow,setNow}=setup();try{
 const out=flow.manualSend('c1',{kind:'text',text:'Owner reply',reason:'Test'},'sent');let calls=0;
 await flow.dispatch(out.id,async()=>{calls++;return{state:'accepted',transportId:'sent'};});const until=flow.conversation('c1').pause?.until;
 setNow(90000);await flow.dispatch(out.id,async()=>{calls++;return{state:'accepted',transportId:'duplicate'};});
 assert.equal(calls,1);assert.equal(flow.conversation('c1').pause?.until,until);
 }finally{store.close();}
});
test('empty composer releases only its hold; unsent text and indefinite pause remain protected',async()=>{
 const {store,flow,setNow}=setup();try{
 await ownerReply(flow,'owner');flow.composer('c1',true,'type');flow.composer('c1',false,'clear');setNow(11001);flow.expirePauses();assert.equal(flow.conversation('c1').control,'manual');
 flow.composer('c1',true,'draft');setNow(400000);flow.expirePauses();assert.equal(flow.conversation('c1').control,'manual');assert.throws(()=>flow.quickControl('c1','resume','blocked'),/composer_has_text/);
 flow.quickControl('c1','indefinite','hold');flow.composer('c1',false,'empty');setNow(500000);flow.expirePauses();assert.equal(flow.conversation('c1').control,'manual');
 flow.quickControl('c1','resume','resume');assert.equal(flow.conversation('c1').control,'assistant_allowed');assert.equal(store.grants('a')[0]?.maxUnits,20);
 }finally{store.close();}
});
test('one device clearing its composer cannot release another device draft',()=>{
 const {store,flow,setNow}=setup();try{
 flow.composer('c1',true,'pc','desktop');flow.composer('c1',true,'phone','phone');
 flow.composer('c1',false,'clear-pc','desktop');setNow(20000);flow.expirePauses();
 assert.equal(flow.conversation('c1').pause?.composing,true);assert.equal(flow.conversation('c1').control,'manual');
 flow.composer('c1',false,'clear-phone','phone');setNow(30001);flow.expirePauses();assert.equal(flow.conversation('c1').control,'assistant_allowed');
 }finally{store.close();}
});
for (const handled of [false,true]) test(`a delayed owner reply cannot release a ${handled?'dismissed':'pending'} edited handover`,()=>{
 const {store,flow,setNow}=setup();try{
  const grant=store.grants('a')[0];
  const draft=flow.createDraft('c1',{kind:'text',text:'Draft',reason:'Test'},flow.conversation('c1').workflowVersion,'draft');
  setNow(2000);flow.editDraft(draft.id,{kind:'handover',reason:'Confirm this.'},1,'edit');
  if(handled)flow.dismissDraft(draft.id,'handled');
  flow.observe({...message('late'),direction:'outbound',occurredAt:1500},true);
  setNow(302000);flow.expirePauses();
  const held=flow.effectiveConversation('c1');
  assert.equal(held.pause?.until,null);
  assert.equal(store.draft('a',draft.id)?.state,handled?'dismissed':'needs_owner');
  assert.deepEqual([held.control,automaticDecision(held,[held],'a',302000,'live',grant)],['manual','none']);
  assert.equal(held.pause?.handover,true);
  flow.observe({...message('answer'),direction:'outbound',occurredAt:302000},true);
  assert.equal(store.draft('a',draft.id)?.state,handled?'dismissed':'resolved');
  assert.equal(flow.conversation('c1').control,'manual');
  setNow(603000);flow.expirePauses();
  const resumed=flow.effectiveConversation('c1');
  assert.deepEqual(store.grants('a')[0],grant);
  assert.equal(automaticDecision(resumed,[resumed],'a',603000,'live',grant),'auto');
 }finally{store.close();}
});
test('subsequent owner sends reset cooldown; handovers wait for an owner response',async()=>{
 const {store,flow,setNow}=setup();try{
 const d=flow.createDraft('c1',{kind:'handover',reason:'Confirm this.'},flow.conversation('c1').workflowVersion,'h');setNow(400000);assert.deepEqual(flow.expirePauses(),[]);assert.equal(flow.conversation('c1').control,'manual');
 await ownerReply(flow,'response');assert.equal(store.draft('a',d.id)?.state,'resolved');assert.equal(flow.conversation('c1').pause?.until,700000);
 setNow(500000);await ownerReply(flow,'followup');assert.equal(flow.conversation('c1').pause?.until,800000);
 flow.quickControl('c1','extend','extend');assert.equal(flow.conversation('c1').pause?.until,1100000);
 }finally{store.close();}
});

test('messaging a default-paused chat from the app graduates it to draft_only with cooldown, while manual pause stays paused forever',async()=>{
 const store=new SqliteStore();let now=1000;const flow=new Workflow(store,'a',()=>now);
 const phone='15550000010@s.whatsapp.net', lid='15550000010@lid';
 const defaultPause={until:null,indefinite:true,handover:false,composing:false,typingUntil:null,sending:false,catchUpMessageId:null};
 try{
  store.saveConversation({...chat(phone),mode:null,control:'manual',pause:defaultPause});
  store.saveConversation({...chat(lid),kind:'unknown',mode:null,control:'manual',pause:defaultPause});
  store.saveWaAlias('a',lid,phone);
  // Native WhatsApp phone send must NOT graduate a default-paused chat.
  flow.observe({...message('phone-out',phone),direction:'outbound',authorship:'owner_written',occurredAt:1000},true);
  assert.equal(flow.conversation(phone).mode,null);
  assert.equal(flow.conversation(phone).pause?.indefinite,true);
  now=400000;flow.expirePauses();
  assert.equal(flow.effectiveConversation(phone).control,'manual');

  // Sending from Otherme graduates default-paused chat (and unblocks its alias) to draft_only with 5-min cooldown.
  const appSend=flow.manualSend(phone,{kind:'text',text:'Hey from Otherme',reason:'Owner message'},'app-send-1');
  await flow.dispatch(appSend.id,async()=>({state:'accepted',transportId:'app-t1'}));
  assert.equal(flow.conversation(phone).mode,'draft_only');
  assert.equal(flow.conversation(phone).pause?.indefinite,false);
  assert.equal(flow.conversation(phone).pause?.until,700000);
  assert.equal(flow.conversation(lid).pause?.indefinite,false);
  now=410000;flow.observe({...message('contact-reply',phone),occurredAt:410000});
  now=700000;const jobs=flow.expirePauses();
  assert.equal(flow.effectiveConversation(phone).control,'assistant_allowed');
  assert.equal(jobs[0]?.conversationId,phone);assert.equal(jobs[0]?.messageId,'contact-reply');

  // Manual pause locks the chat forever even when messaging from Otherme, until explicitly resumed.
  const manualChat='15550000011@s.whatsapp.net';
  store.saveConversation({...chat(manualChat),mode:null,control:'manual',pause:defaultPause});
  flow.quickControl(manualChat,'indefinite','manual-pause');
  assert.equal(flow.conversation(manualChat).pause?.manualPause,true);
  const blockedSend=flow.manualSend(manualChat,{kind:'text',text:'Still paused',reason:'Owner message'},'app-send-2');
  await flow.dispatch(blockedSend.id,async()=>({state:'accepted',transportId:'app-t2'}));
  assert.equal(flow.conversation(manualChat).mode,null);
  assert.equal(flow.conversation(manualChat).pause?.indefinite,true);
  assert.equal(flow.conversation(manualChat).pause?.manualPause,true);
  now=2000000;flow.expirePauses();
  assert.equal(flow.effectiveConversation(manualChat).control,'manual');
  flow.quickControl(manualChat,'resume','unpause');
  assert.equal(flow.effectiveConversation(manualChat).control,'assistant_allowed');
  assert.equal(flow.conversation(manualChat).pause?.manualPause,undefined);

  // AI off (never_reply) must never graduate.
  const offChat='15550000012@s.whatsapp.net';
  store.saveConversation({...chat(offChat),mode:'never_reply',control:'manual',pause:defaultPause});
  const offSend=flow.manualSend(offChat,{kind:'text',text:'No AI here',reason:'Owner message'},'app-send-3');
  await flow.dispatch(offSend.id,async()=>({state:'accepted',transportId:'app-t3'}));
  assert.equal(flow.conversation(offChat).mode,'never_reply');
  assert.equal(flow.conversation(offChat).pause?.indefinite,true);
 }finally{store.close();}
});
