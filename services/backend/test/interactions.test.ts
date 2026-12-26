import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as flush } from 'node:timers/promises';
import makeWASocket, { cleanMessage, proto, type WAMessage } from '@whiskeysockets/baileys';
import { SqliteStore, Workflow, type Action } from '@replybot/core';
import { WhatsAppAdapter } from '../src/whatsapp.ts';
import { ReplyWindow } from '../src/reply-window.ts';
import { normalizeWhatsApp } from '../src/whatsapp-normalize.ts';

const chat='123@s.whatsapp.net';
const owner='456@s.whatsapp.net';
function setup(maxUnits=5, waitForGap?: () => Promise<void>) {
  let now=1000;const store=new SqliteStore();
  store.saveConversation({id:chat,accountId:'a',contactId:chat,name:'Synthetic',kind:'direct',mode:'auto_reply',excluded:false,control:'assistant_allowed',workflowVersion:1,policyVersion:1,lastHumanActivityAt:0,hours:null});
  const raw:WAMessage={key:{remoteJid:chat,id:'target',fromMe:true},messageTimestamp:1,message:{conversation:'Synthetic owner target'}};
  const target=normalizeWhatsApp(raw,'a',chat,'live');assert.ok(target);store.saveMessage(target);
  store.saveWaMessage('a',chat,'target',JSON.stringify({protobuf:Buffer.from(proto.WebMessageInfo.encode(raw).finish()).toString('base64')}));
  const inbound=normalizeWhatsApp({...raw,key:{...raw.key,id:'input',fromMe:false}},'a',chat,'live');assert.ok(inbound);store.saveMessage(inbound);
  const flow=new Workflow(store,'a',()=>now,async ms=>{if(waitForGap)await waitForGap();now+=ms;});flow.setModelConsent(true,'consent');
  const grant=flow.propose(chat,{kind:'delegate',maxUnits,expiresAt:100000},'grant');flow.confirm(grant.id,grant.payloadHash,'confirm');
  const presence:string[]=[];const sent:{text:string;quote:string | null}[]=[];
  type Socket=ReturnType<typeof makeWASocket>;
  const socket:Pick<Socket,'user'|'sendPresenceUpdate'|'sendMessage'|'end'>={
    user:{id:owner},end:async()=>{},sendPresenceUpdate:async state=>{presence.push(state);},
    sendMessage:async(jid,content,options)=>{
      const text='text' in content ? content.text : 'reaction';sent.push({text,quote:options?.quoted?.key.id ?? null});
      return {key:{remoteJid:jid,id:options?.messageId ?? 'sent',fromMe:true},messageTimestamp:1,message:{conversation:text}};
    },
  };
  const adapter=new WhatsAppAdapter(flow,'unused',async()=>{},undefined,()=>now);
  Object.defineProperties(adapter,{socket:{value:socket,writable:true},verifiedSocket:{value:socket,writable:true},status:{value:{...adapter.snapshot(),state:'connected'},writable:true}});
  return {store,flow,adapter,socket,target,inbound,presence,sent,advance:(ms:number)=>{now+=ms;}};
}
function queue(flow:Workflow,action:Action) {
  const draft=flow.createDraft(chat,action,flow.conversation(chat).workflowVersion,'draft');return flow.autoSend(draft.id,'send');
}

test('installed Baileys owner target normalization permits an omitted target remoteJid, then live upsert upgrades its observation',async()=>{
  const {store,flow,adapter,target}=setup();
  // This is cleanMessage plus the exact processMessage messages.reaction projection.
  const raw:WAMessage={key:{remoteJid:chat,id:'owner-reaction',fromMe:true},messageTimestamp:2,
    message:{reactionMessage:{key:{id:'target',fromMe:true},text:'🔥',senderTimestampMs:2000}}};
  cleanMessage(raw,owner,'456@lid');const reaction=raw.message?.reactionMessage;assert.ok(reaction?.key);
  assert.equal(reaction.key.remoteJid,undefined);
  try{
    const version=flow.conversation(chat).workflowVersion;
    adapter['receiveReaction'](reaction.key,{...reaction,key:raw.key},'unknown');
    assert.equal(store.message('a',target.id)?.observedReactions?.[0]?.actor,'owner');assert.equal(flow.conversation(chat).workflowVersion,version);
    await adapter['receive'](raw,'live');
    assert.equal(store.message('a',target.id)?.observedReactions?.[0]?.source,'live');assert.equal(flow.conversation(chat).control,'manual');
    assert.equal(flow.conversation(chat).pause?.until,2000+5*60*1000);
  }finally{await adapter.stop();store.close();}
});
test('native reaction envelopes without a chat resolve only within their target and never infer owner from target.fromMe',async()=>{
  const {store,flow,adapter,target}=setup();
  try{
    adapter['receiveReaction']({remoteJid:chat,id:'target',fromMe:true},{key:{id:'contact-react',fromMe:false},text:'🔥',senderTimestampMs:2000},'unknown');
    assert.equal(store.message('a',target.id)?.observedReactions?.[0]?.actor,'contact');assert.equal(flow.conversation(chat).control,'assistant_allowed');
    adapter['receiveReaction']({remoteJid:chat,id:'target',fromMe:true},{key:{id:'unknown-react'},text:'😂',senderTimestampMs:3000},'unknown');
    assert.equal(store.message('a',target.id)?.observedReactions?.at(-1)?.actor,'unknown');assert.equal(flow.conversation(chat).control,'assistant_allowed');
    const before=store.message('a',target.id);
    adapter['receiveReaction']({id:'target'},{key:{id:'unscoped',fromMe:true},text:'❤️',senderTimestampMs:4000},'live');
    adapter['receiveReaction']({remoteJid:chat,id:'target'},{key:{remoteJid:'999@s.whatsapp.net',id:'foreign',fromMe:true},text:'❤️',senderTimestampMs:4000},'live');
    assert.deepEqual(store.message('a',target.id),before);
  }finally{await adapter.stop();store.close();}
});
test('PN/LID alternate envelope keys reconcile before lookup, preserve actors and record contact removals',async()=>{
  const {store,flow,adapter,target}=setup();
  try{
    adapter['receiveReaction']({remoteJid:'123@lid',id:'target',fromMe:true},{key:{remoteJid:'123@lid',remoteJidAlt:chat,id:'contact-fire',fromMe:false},text:'🔥',senderTimestampMs:2000},'unknown');
    assert.equal(store.message('a',target.id)?.observedReactions?.[0]?.emoji,'🔥');assert.equal(store.waCanonical('a','123@lid'),chat);assert.equal(store.waCanonical('another-account','123@lid'),'123@lid');
    adapter['receiveReaction']({remoteJid:chat,id:'target'},{key:{id:'owner-heart',fromMe:true},text:'❤️',senderTimestampMs:3000},'backfill');
    adapter['receiveReaction']({remoteJid:'123@lid',id:'target'},{key:{remoteJid:chat,id:'contact-remove',fromMe:false},text:'',senderTimestampMs:4000},'replay');
    const observations=store.message('a',target.id)?.observedReactions;
    assert.equal(observations?.find(r=>r.actor==='owner')?.emoji,'❤️');assert.equal(observations?.find(r=>r.actor==='contact')?.emoji,null);
    assert.equal(flow.conversation(chat).control,'assistant_allowed');
  }finally{await adapter.stop();store.close();}
});
test('reaction event processing still requires the current account-verified socket',async()=>{
  const {store,adapter,target}=setup();const socket=adapter['socket'];assert.ok(socket);
  try{
    adapter['verifiedSocket']=undefined;
    adapter['enqueueData'](socket,async()=>adapter['receiveReaction']({remoteJid:chat,id:'target'},{key:{id:'blocked',fromMe:true},text:'🔥',senderTimestampMs:2000},'live'));
    await adapter['events'];assert.equal(store.message('a',target.id)?.observedReactions,undefined);
    adapter['verifiedSocket']=socket;adapter['socket']=undefined;
    adapter['enqueueData'](socket,async()=>adapter['receiveReaction']({remoteJid:chat,id:'target'},{key:{id:'old-socket',fromMe:true},text:'🔥',senderTimestampMs:2000},'live'));
    await adapter['events'];assert.equal(store.message('a',target.id)?.observedReactions,undefined);
  }finally{await adapter.stop();store.close();}
});
test('source-shaped assistant reaction echoes never take over and late acceptance preserves a newer human reaction',async()=>{
  const {store,flow,adapter,socket,target}=setup();
  const queued=queue(flow,{kind:'reaction',reaction:{targetMessageId:target.id,emoji:'🔥'},reason:'test'});
  const send=socket.sendMessage;
  socket.sendMessage=async(jid,content,options)=>{
    assert.ok('react' in content);assert.ok(content.react.key);assert.ok(options?.messageId);
    adapter['receiveReaction'](content.react.key,{key:{id:options.messageId,fromMe:true},text:'🔥',senderTimestampMs:2000},'live');
    assert.equal(flow.conversation(chat).control,'assistant_allowed');assert.equal(store.message('a',target.id)?.observedReactions?.[0]?.actor,'assistant');
    adapter['receiveReaction'](content.react.key,{key:{id:'human-reaction',fromMe:true},text:'❤️',senderTimestampMs:3000},'live');
    return send(jid,content,options);
  };
  try{
    assert.equal((await adapter.dispatch(queued.id)).state,'accepted');assert.equal(flow.conversation(chat).control,'manual');
    assert.equal(store.message('a',target.id)?.observedReactions?.[0]?.actor,'owner');assert.equal(store.message('a',target.id)?.reaction,'❤️');
  }finally{await adapter.stop();store.close();}
});
test('mock sequence transport uses each component quote and accepted assistant echoes do not take over',async()=>{
  const {store,flow,adapter,socket,target,inbound,sent}=setup(3);
  const queued=queue(flow,{kind:'text_sequence',messages:[{text:'one',quotedMessageId:target.id},{text:'two'},{text:'three',quotedMessageId:inbound.id}],reason:'test'});
  const raw:WAMessage={key:{remoteJid:chat,id:'input',fromMe:false},messageTimestamp:1,message:{conversation:'input'}};
  store.saveWaMessage('a',chat,'input',JSON.stringify({protobuf:Buffer.from(proto.WebMessageInfo.encode(raw).finish()).toString('base64')}));
  const send=socket.sendMessage;
  socket.sendMessage=async(jid,content,options)=>{
    const result=await send(jid,content,options);assert.ok(result);await adapter['receive'](result,'live');return result;
  };
  try{
    assert.equal((await adapter.dispatch(queued.id)).state,'accepted');assert.deepEqual(sent.map(s=>s.quote),['target',null,'input']);
    assert.equal(flow.conversation(chat).control,'assistant_allowed');assert.equal(store.grants('a',chat)[0]?.successfulUnits,3);
  }finally{await adapter.stop();store.close();}
});
test('disconnect before the first handoff cancels a queued burst and releases its whole reservation',async()=>{
  const {store,flow,adapter,sent}=setup();const queued=queue(flow,{kind:'text_sequence',messages:[{text:'one'},{text:'two'}],reason:'test'});
  try{
    await adapter.stop();const result=await adapter.dispatch(queued.id);assert.equal(result.state,'cancelled');assert.deepEqual(sent,[]);
    assert.equal(store.grants('a',chat)[0]?.reservedUnits,0);assert.equal(store.grants('a',chat)[0]?.successfulUnits,0);
  }finally{store.close();}
});
test('socket loss during an accepted burst cancels only its unsent parts',async()=>{
  const {store,flow,adapter,socket}=setup();
  const queued=queue(flow,{kind:'text_sequence',messages:[{text:'one'},{text:'two'}],reason:'test'});
  const send=socket.sendMessage;socket.sendMessage=async(jid,content,options)=>{
    const result=await send(jid,content,options);adapter['connectionLife'].abort();return result;
  };
  try{
    const result=await adapter.dispatch(queued.id);assert.deepEqual(result.components.map(p=>p.state),['accepted','cancelled']);
    assert.equal(store.grants('a',chat)[0]?.successfulUnits,1);assert.equal(store.grants('a',chat)[0]?.reservedUnits,0);
  }finally{await adapter.stop();store.close();}
});
test('a replacement starts a fresh typing delay bounded by three and seven seconds',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});
  let draw=0;t.mock.method(Math,'random',()=>draw);
  for(const [sample,delay] of [[0,3000],[1-Number.EPSILON,7000]] as const){
    draw=0;
    const {store,adapter,inbound,presence}=setup();
    let release=()=>{};
    const window=new ReplyWindow(async()=>{await new Promise<void>(resolve=>{release=resolve;});},5000,
      (message,current)=>adapter.schedulePresence(message.conversationId,current));
    try{
      const first=window.enqueue(inbound);
      t.mock.timers.tick(2500);await flush();assert.deepEqual(presence,[]);
      draw=sample;
      const latest=window.enqueue({...inbound,id:'next'});await first;
      t.mock.timers.tick(delay-1);await flush();assert.deepEqual(presence,[]);
      t.mock.timers.tick(1);await flush();assert.deepEqual(presence,['composing']);
      if(delay<5000){t.mock.timers.tick(5000-delay);await flush();}
      release();await latest;await flush();assert.deepEqual(presence,['composing','paused']);
    }finally{release();await window.close();await adapter.stop();store.close();}
  }
});
test('a delayed replacement pauses visible typing and ignores stale cleanup',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});t.mock.method(Math,'random',()=>0);
  const {store,adapter,presence}=setup();
  try{
    const previous=adapter.schedulePresence(chat,()=>true);assert.ok(previous);
    t.mock.timers.tick(3000);await flush();assert.deepEqual(presence,['composing']);
    const next=adapter.schedulePresence(chat,()=>true);assert.ok(next);
    await flush();assert.deepEqual(presence,['composing','paused']);
    t.mock.timers.tick(3000);await flush();previous.finish();await flush();
    assert.deepEqual(presence,['composing','paused','composing']);
    next.finish();await flush();assert.equal(presence.at(-1),'paused');
  }finally{await adapter.stop();store.close();}
});
test('presence clears immediately on owner controls, new input and consent loss and never starts in ineligible chats',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});t.mock.method(Math,'random',()=>0);
  for(const cause of ['pause','composer','owner','incoming','consent','draft','excluded','capacity','identity'] as const){
    const {store,flow,adapter,presence,inbound}=setup();
    try{
      if(cause==='draft')store.saveConversation({...flow.conversation(chat),mode:'draft_only'});
      if(cause==='excluded')store.saveConversation({...flow.conversation(chat),excluded:true});
      if(cause==='capacity'){const grant=store.grants('a',chat)[0];assert.ok(grant);store.saveGrant({...grant,successfulUnits:5});}
      if(cause==='identity')adapter['verifiedSocket']=undefined;
      const scheduled=adapter.schedulePresence(chat,()=>true);
      t.mock.timers.tick(3000);await flush();
      if(['draft','excluded','capacity','identity'].includes(cause)){assert.deepEqual(presence,[],cause);continue;}
      assert.deepEqual(presence,['composing']);
      if(cause==='pause')flow.pause(chat,'pause');
      if(cause==='composer')flow.composer(chat,true,'typing');
      if(cause==='owner')flow.observe({...inbound,id:'human',transportId:'human',direction:'outbound'},true);
      if(cause==='incoming')flow.observe({...inbound,id:'new',transportId:'new'});
      if(cause==='consent')flow.setModelConsent(false,'revoke');
      await flush();assert.equal(presence.at(-1),'paused',cause);scheduled?.finish();
    }finally{await adapter.stop();store.close();}
  }
});
test('grant expiry and source-window cancellation clear visible presence',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});t.mock.method(Math,'random',()=>0);
  const {store,adapter,presence,advance}=setup(2);
  try{
    adapter.schedulePresence(chat,()=>true);t.mock.timers.tick(3000);await flush();
    advance(100000);t.mock.timers.tick(1000);await flush();assert.deepEqual(presence,['composing','paused']);
    advance(-100000);let current=true;
    adapter.schedulePresence(chat,()=>current);t.mock.timers.tick(3000);await flush();
    current=false;t.mock.timers.tick(1000);await flush();assert.deepEqual(presence,['composing','paused','composing','paused']);
  }finally{await adapter.stop();store.close();}
});
test('pending presence never appears after a cleared window, consent loss, or disconnect',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});t.mock.method(Math,'random',()=>0);
  for(const cause of ['clear','consent','disconnect'] as const){
    const {store,flow,adapter,inbound,presence}=setup();
    const window=new ReplyWindow(async()=>{},5000,(message,current)=>adapter.schedulePresence(message.conversationId,current));
    try{
      const reply=window.enqueue(inbound);
      t.mock.timers.tick(2999);await flush();assert.deepEqual(presence,[],cause);
      if(cause==='clear')window.clear();
      if(cause==='consent')flow.setModelConsent(false,'revoke');
      if(cause==='disconnect')await adapter.stop();
      t.mock.timers.tick(5001);await reply;await flush();assert.deepEqual(presence,[],cause);
    }finally{await window.close();await adapter.stop();store.close();}
  }
});
test('a fast reply skips typing and a sequence gap shares the original delay',async t=>{
  t.mock.timers.enable({apis:['setTimeout','setInterval']});t.mock.method(Math,'random',()=>1-Number.EPSILON);
  for(const sequence of [false,true]){
    let releaseGap=()=>{};
    const units=sequence ? 2 : 1;
    const {store,flow,adapter,inbound,sent,presence,socket}=setup(units,
      sequence ? ()=>new Promise<void>(resolve=>{releaseGap=resolve;}) : undefined);
    const sendPresence=socket.sendPresenceUpdate;
    socket.sendPresenceUpdate=async(state,jid)=>{
      await sendPresence(state,jid);
      if(state==='composing')throw new Error('Synthetic presence failure');
    };
    const window=new ReplyWindow(async(_message,_current,typing)=>{
      const queued=queue(flow,sequence ? {kind:'text_sequence',messages:[{text:'one'},{text:'two'}],reason:'test'}
        : {kind:'text',text:'one',reason:'test'});
      typing?.trackOutbox(queued.id);
      assert.equal((await adapter.dispatch(queued.id)).state,'accepted');
    },5000,(message,current)=>adapter.schedulePresence(message.conversationId,current));
    try{
      const reply=window.enqueue(inbound);
      t.mock.timers.tick(5000);await flush();
      assert.deepEqual(sent.map(s=>s.text),['one']);assert.deepEqual(presence,[]);
      if(!sequence)assert.equal(store.grants('a',chat)[0]?.successfulUnits,1);
      t.mock.timers.tick(1999);await flush();assert.deepEqual(presence,[]);
      t.mock.timers.tick(1);await flush();assert.deepEqual(presence,sequence ? ['composing'] : []);
      releaseGap();await reply;await flush();
      assert.deepEqual(sent.map(s=>s.text),sequence ? ['one','two'] : ['one']);
      assert.deepEqual(presence,sequence ? ['composing','paused'] : []);
      assert.equal(store.grants('a',chat)[0]?.successfulUnits,units);
    }finally{releaseGap();await window.close();await adapter.stop();store.close();}
  }
});

test('quoting a LID-addressed message preserves the physical quote envelope and avoids false historyConflict on echo',async()=>{
  const {store,flow,adapter,socket}=setup();
  const lid='123@lid';
  store.saveWaAlias('a',lid,chat);
  const lidInboundRaw:WAMessage={key:{remoteJid:lid,id:'lid-msg',fromMe:false},messageTimestamp:1,message:{conversation:'Hi from LID'}};
  const lidInbound=normalizeWhatsApp(lidInboundRaw,'a',chat,'live');assert.ok(lidInbound);
  store.saveMessage(lidInbound);
  store.saveWaMessage('a',chat,'lid-msg',JSON.stringify({protobuf:Buffer.from(proto.WebMessageInfo.encode(lidInboundRaw).finish()).toString('base64')}));
  let sentQuotedJid:string|null|undefined;
  let sentId='';
  socket.sendMessage=async(jid,content,options)=>{
    sentQuotedJid=options?.quoted?.key.remoteJid;
    sentId=options?.messageId ?? 'sent-quote';
    const text='text' in content ? content.text : '';
    return {key:{remoteJid:jid,id:sentId,fromMe:true},messageTimestamp:2,message:{extendedTextMessage:{text,contextInfo:{stanzaId:'lid-msg',remoteJid:lid}}}};
  };
  try{
    const outbox=flow.manualSend(chat,{kind:'text',text:'Quoted reply',reason:'test'},'manual-lid-quote',lidInbound.id);
    const dispatched=await adapter.dispatch(outbox.id);
    assert.equal(dispatched.state,'accepted');
    assert.equal(sentQuotedJid,lid);
    // Even if WhatsApp echoes back contextInfo.remoteJid as the verified LID alias, it must not conflict.
    await adapter['receive']({key:{remoteJid:chat,id:sentId,fromMe:true},messageTimestamp:2,
      message:{extendedTextMessage:{text:'Quoted reply',contextInfo:{stanzaId:'lid-msg',remoteJid:lid}}}},'live');
    const saved=store.eventMessages('a',chat,sentId)[0];assert.ok(saved);
    const source=store.historySource('a',chat,saved.id,2000);
    assert.equal(source?.state,'available');
    assert.equal(source?.message.quotedMessageId,lidInbound.id);
  }finally{await adapter.stop();store.close();}
});

test('reactions with omitted or zero senderTimestampMs fall back to messageTimestamp or clock',async()=>{
  const {store,adapter,target}=setup();
  try{
    await adapter['receive']({key:{remoteJid:chat,id:'wa-react-zero',fromMe:true},messageTimestamp:3,
      message:{reactionMessage:{key:{remoteJid:chat,id:'target',fromMe:true},text:'❤️',senderTimestampMs:0}}},'live');
    assert.equal(store.message('a',target.id)?.observedReactions?.[0]?.emoji,'❤️');
    assert.equal(store.message('a',target.id)?.observedReactions?.[0]?.occurredAt,3000);
    adapter['receiveReaction']({remoteJid:chat,id:'target',fromMe:true},{key:{remoteJid:chat,id:'wa-react-missing',fromMe:false},text:'🔥'},'unknown');
    assert.equal(store.message('a',target.id)?.observedReactions?.find(r=>r.actor==='contact')?.emoji,'🔥');
  }finally{await adapter.stop();store.close();}
});
