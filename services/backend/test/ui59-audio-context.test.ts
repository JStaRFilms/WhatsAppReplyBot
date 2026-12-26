import test from 'node:test';
import assert from 'node:assert/strict';
import { proto, type WAMessage } from '@whiskeysockets/baileys';
import { z } from 'zod';
import { AiSpendingError, AudioTranscript, SqliteStore, Workflow, type Message } from '@replybot/core';
import { AudioService } from '../src/audio.ts';
import { createApp } from '../src/server.ts';
import { draftGenerator } from '../src/draft-model.ts';
import { ASR_PROVENANCE, OpenRouterClient } from '../src/openrouter.ts';
import { WhatsAppAdapter } from '../src/whatsapp.ts';
import { normalizeWhatsApp } from '../src/whatsapp-normalize.ts';

const chat='15550000059@s.whatsapp.net';
function fixture() {
  const store=new SqliteStore(),flow=new Workflow(store,'ui59-synthetic',()=>10000);
  store.saveConversation({id:chat,accountId:flow.accountId,contactId:chat,name:'Synthetic',kind:'direct',mode:'draft_only',
    excluded:false,control:'assistant_allowed',workflowVersion:1,policyVersion:1,lastHumanActivityAt:0,hours:null});
  store.saveModelConsent(flow.accountId,true);
  const adapter=new WhatsAppAdapter(flow,'unused-ui59-auth',async()=>{},undefined,()=>10000);
  const state={loads:0,messages:0};
  const add=(id='voice',fromMe=false,media:Partial<NonNullable<Message['media']>>={})=>{
    const raw:WAMessage={key:{remoteJid:chat,id,fromMe},messageTimestamp:++state.messages,message:{audioMessage:{seconds:2,mimetype:'audio/ogg',
      fileSha256:Buffer.alloc(32,1),mediaKey:Buffer.alloc(32,2),fileLength:12}}};
    const normalized=normalizeWhatsApp(raw,flow.accountId,chat,'live');assert.ok(normalized?.media);
    const message={...normalized,media:{...normalized.media,...media}};
    store.saveMessage(message);store.saveWaMessage(flow.accountId,chat,id,JSON.stringify({protobuf:Buffer.from(proto.WebMessageInfo.encode(raw).finish()).toString('base64')}));
    return message;
  };
  const source=(m:Message)=>{
    const ref=store.historySource(flow.accountId,chat,m.id,10000);
    if(ref?.state!=='available')return undefined;
    const contentId=adapter.audioIdentity(ref.message);
    return contentId ? {message:ref.message,contentId} : undefined;
  };
  const service=()=>new AudioService(async()=>{state.loads++;return Buffer.from('synthetic-ogg');},m=>adapter.mediaCurrent(m),()=>10000,
    {store,profileId:'ui59-profile',source,normalize:async()=>({bytes:Buffer.from('synthetic-mp3'),duration:2})});
  const identity=(message:Message)=>{
    const ref=source(message);assert.ok(ref);
    return {accountId:flow.accountId,profileId:'ui59-profile',conversationId:chat,messageId:message.id,
      transportId:message.transportId,contentId:ref.contentId};
  };
  const resume=()=>flow.quickControl(chat,'resume','resume-'+flow.conversation(chat).workflowVersion);
  return {store,flow,state,add,source,service,identity,resume};
}
test('a spending stop on an explicit retry keeps the original unknown outcome and requires fresh confirmation',async t=>{
  const f=fixture(),note=f.add(),identity=f.identity(note),service=f.service();
  t.after(()=>{service.close();f.store.close();});
  const old=f.store.reserveAsr(identity,null,10000);
  f.store.unknownAsr(identity.accountId,old);
  const model={transcribe:async()=>{throw new AiSpendingError('ai_cost_unknown');}};
  await assert.rejects(service.transcript(note,model,()=>{},old),AiSpendingError);
  const pending=f.store.asrAttempt(identity,10000);
  assert.equal(pending?.state,'unknown');
  assert.notEqual(pending?.attemptId,old);
  for(const retry of [undefined,old]){
    await assert.rejects(service.transcript(note,model,()=>{},retry),{code:'audio_attempt_unavailable'});
  }
});

test('owner confirmation consumes only the current unknown attempt, including concurrent and lost responses',async t=>{
  const f=fixture(),note=f.add(),identity=f.identity(note);
  const scope={profileId:identity.profileId,accountId:f.flow.accountId,revision:7};
  const headers={authorization:'Bearer synthetic-token','x-otherme-profile':scope.profileId,'x-otherme-revision':'7'};
  const url='/v1/conversations/'+encodeURIComponent(chat)+'/transcript-retry';
  let calls=0;
  const preview=t.mock.method(AudioService.prototype,'preview',async()=>Buffer.from('synthetic-mp3'));
  const app=createApp({store:f.store,token:'synthetic-token',profileScope:scope,accountId:scope.accountId,
    whatsapp:{authDir:'unused-ui59-auth'},now:()=>10000,remoteModel:{
      generate:async()=>assert.fail('retry must not generate a reply'),
      transcribe:async()=>{if(++calls===1)throw new Error('lost response');return {text:'Synthetic',uncertain:false};},
    }});
  try{
    const attemptId=f.store.reserveAsr(identity,null,10000);
    const get=()=>app.inject({method:'GET',url,headers});
    assert.deepEqual((await get()).json(),[]);
    f.store.unknownAsr(scope.accountId,attemptId);
    const row={messageId:note.id,attemptId,workflowVersion:f.flow.effectiveConversation(chat).workflowVersion};
    assert.deepEqual((await get()).json(),[row]);
    const payload={...row,requestId:'retry',confirmCharge:true};
    const post=(body=payload,h=headers)=>app.inject({method:'POST',url,headers:h,payload:body});
    assert.equal((await post(payload,{...headers,authorization:''})).statusCode,401);
    assert.equal((await post(payload,{...headers,'x-otherme-revision':'6'})).statusCode,409);
    assert.equal((await post({...payload,confirmCharge:false})).statusCode,422);
    assert.equal((await post({...payload,messageId:'another'})).statusCode,409);
    assert.equal((await post({...payload,workflowVersion:0})).statusCode,409);
    const conversation=f.flow.conversation(chat);
    f.store.saveConversation({...conversation,control:'manual'});
    assert.equal((await post()).statusCode,403);
    f.store.saveConversation(conversation);
    assert.equal(preview.mock.callCount(),0);
    const pair=await Promise.all([post(),post({...payload,requestId:'double-click'})]);
    assert.deepEqual(pair.map(r=>r.statusCode).sort(),[409,502]);
    assert.equal(calls,1);
    assert.equal((await post()).statusCode,409);
    const next=f.store.asrAttempt(identity,10000);assert.ok(next && next.state==='unknown');
    assert.notEqual(next.attemptId,attemptId);
    const again={...payload,attemptId:next.attemptId,requestId:'confirmed-again'};
    assert.deepEqual((await post(again)).json(),{completed:true});
    assert.equal((await post(again)).statusCode,409);
    assert.deepEqual((await get()).json(),[]);
    assert.equal(f.store.asrAttempt(identity,10000)?.transcript?.text,'Synthetic');
    f.store.saveModelConsent(scope.accountId,false);
    assert.equal((await post(again)).statusCode,403);
    assert.equal(calls,2);assert.equal(f.store.outboxes(scope.accountId).length,0);
  }finally{await app.close();}
});

test('retry cannot override suppressed or changed sources, or export after guard revocation',async()=>{
  const f=fixture(),note=f.add(),identity=f.identity(note),audio=f.service();
  const id=f.store.reserveAsr(identity,null,10000);
  f.store.unknownAsr(identity.accountId,id);
  const model={transcribe:async()=>assert.fail('must not export')};
  try{
    let allowed=true;
    const pending=audio.transcript(note,model,()=>{if(!allowed)throw new Error('revoked');},id);
    allowed=false;await assert.rejects(pending,/revoked/);
    const changed=new AudioService(async()=>assert.fail('must not download'),()=>true,()=>10000,
      {store:f.store,profileId:identity.profileId,source:()=>({message:note,contentId:'b'.repeat(64)})});
    try{await assert.rejects(changed.transcript(note,model,()=>{},id),/audio_attempt_unavailable/);}
    finally{changed.close();}
    assert.equal(f.store.asrAttempt(identity,10000)?.state,'suppressed');
    await assert.rejects(audio.transcript(note,model,()=>{},id),/audio_attempt_unavailable/);
  }finally{audio.close();f.store.close();}
});

const Request=z.object({messages:z.array(z.object({role:z.string(),content:z.string()}))});
const Transcript=z.object({messages:z.array(z.object({id:z.string(),audioTranscript:AudioTranscript.extend({actor:z.string(),source:z.literal('decoded_audio')}).optional()}))});
function remote(fetcher:typeof fetch) {
  const client=new OpenRouterClient({apiKey:'ui59-invented-key',allowRemote:true,ownerConsent:true,fetcher});
  return {asrProvenance:ASR_PROVENANCE,transcribe:client.transcribe.bind(client),generate:client.generate.bind(client)};
}

test('ui59 full fake STT pipeline reaches the serialized reply request and durable reuse avoids another export',async()=>{
  const f=fixture(),message=f.add();let asr=0,replies=0;let audio=f.service();
  const model=remote(async(url,init)=>{
    if(String(url).endsWith('/audio/transcriptions')){
      asr++;assert.equal(z.object({input_audio:z.object({data:z.string()})}).parse(JSON.parse(String(init?.body))).input_audio.data,Buffer.from('synthetic-mp3').toString('base64'));
      return Response.json({text:'Meet at six, abeg.',language:'en',confidence:0.95});
    }
    replies++;
    const request=Request.parse(JSON.parse(String(init?.body))),content=request.messages.find(m=>m.role==='user')?.content;assert.ok(content);
    const received=Transcript.parse(JSON.parse(content)).messages.find(m=>m.id===message.id);
    assert.deepEqual(received?.audioTranscript,{text:'Meet at six, abeg.',uncertain:false,actor:'contact_written',source:'decoded_audio'});
    assert.equal(String(init?.body).includes('input_audio'),false);
    return Response.json({choices:[{message:{content:JSON.stringify({action:{kind:'text',text:'Six works.',reason:'Respond to the note'}})}}]});
  });
  try {
    let generate=draftGenerator(f.flow,model,undefined,audio,()=>10000);
    const first=await generate(chat,'first');assert.deepEqual(first.audioSourceIds,[message.id]);
    f.flow.dismissDraft(first.id,'dismiss');audio.close();audio=f.service();
    generate=draftGenerator(f.flow,model,undefined,audio,()=>10000);await generate(chat,'after-service-restart');
    assert.equal(asr,1);assert.equal(replies,2);assert.equal(f.state.loads,1);
    assert.equal(f.store.asrAttempt(f.identity(message),10000)?.state,'complete');
  }finally{audio.close();f.store.close();}
});

for(const mode of ['network','http','malformed','suppressed'] as const) {
  test(`ui59 ${mode} ASR cannot produce a normal reply or automatically repeat a paid attempt`,async()=>{
    const f=fixture(),message=f.add(),audio=f.service();let asr=0,replies=0;
    const identity=f.identity(message);
    if(mode==='suppressed'){const attempt=f.store.reserveAsr(identity,null,10000);f.store.unknownAsr(f.flow.accountId,attempt);f.store.suppressAsr(f.flow.accountId,chat,message.transportId);}
    const model=remote(async url=>{
      if(String(url).endsWith('/audio/transcriptions')){
        asr++;
        if(mode==='network')throw new Error('synthetic network loss');
        return mode==='http' ? new Response('synthetic error',{status:503}) : Response.json({choices:[]});
      }
      replies++;return Response.json({choices:[{message:{content:JSON.stringify({action:{kind:'text',text:'Please listen and interpret the attached audio.',reason:'No transcript'}})}}]});
    });
    const generate=draftGenerator(f.flow,model,undefined,audio,()=>10000);
    try {
      const draft=await generate(chat,'first');assert.equal(draft.action.kind,'handover');assert.equal(draft.state,'needs_owner');
      assert.equal(replies,0);assert.equal(asr,mode==='suppressed' ? 0 : 1);
      assert.equal(f.store.asrAttempt(identity,10000)?.state,mode==='suppressed' ? 'suppressed' : 'unknown');
      assert.equal(f.store.outboxes(f.flow.accountId).length,0);
      f.resume();const second=await generate(chat,'explicit-second');assert.equal(second.action.kind,'handover');
      assert.equal(replies,0);assert.equal(asr,mode==='suppressed' ? 0 : 1);
    }finally{audio.close();f.store.close();}
  });
}

test('ui59 unavailable required audio hands over without export; uncertain and silent successful transcripts stay distinct',async()=>{
  for(const mode of ['expired','viewOnce','tooLong','unsupported','missing-adapter','uncertain','silence'] as const){
    const f=fixture(),message=f.add('voice',false,mode==='expired' ? {expiresAt:9000} : mode==='viewOnce' ? {viewOnce:true}
      : mode==='tooLong' ? {duration:301} : mode==='unsupported' ? {access:'unsupported'} : {});
    const audio=f.service();let asr=0,replies=0;
    const model=remote(async url=>{
      if(String(url).endsWith('/audio/transcriptions')){asr++;return Response.json({text:mode==='silence' ? '' : 'Maybe six'});}
      replies++;return Response.json({choices:[{message:{content:JSON.stringify({action:{kind:'silence',reason:'No confident answer'}})}}]});
    });
    try {
      const result=draftGenerator(f.flow,mode==='missing-adapter' ? {generate:model.generate} : model,undefined,audio,()=>10000)(chat,'draft');
      if(mode==='expired' || mode==='viewOnce'){
        await assert.rejects(result,/no_inbound_message/);assert.equal(asr,0);assert.equal(f.state.loads,0);continue;
      }
      const draft=await result;
      if(mode==='uncertain' || mode==='silence'){
        assert.equal(draft.action.kind,'silence');assert.equal(asr,1);assert.equal(replies,1);
        assert.equal(f.store.asrAttempt(f.identity(message),10000)?.transcript?.uncertain,true);
      }else{assert.equal(draft.action.kind,'handover',mode);assert.equal(asr,0);assert.equal(replies,0);}
    }finally{audio.close();f.store.close();}
  }
});

test('ui59 outbound voice notes are transcribed and actor-labeled alongside inbound notes, capped at four recent notes',async()=>{
  for(const gate of ['allowed','consent','noAI'] as const){
    const f=fixture();
    const oldest=f.add('old',false);
    const second=f.add('second',true);
    const middle=f.add('middle',false);
    const latest=f.add('latest',false);
    const outgoing=f.add('outgoing',true);
    if(gate==='consent')f.store.saveModelConsent(f.flow.accountId,false);
    if(gate==='noAI')f.store.saveConversation({...f.flow.conversation(chat),mode:'never_reply'});
    const audio=f.service();let asr=0,replies=0;
    let received:Array<{id:string;actor:string | undefined}>=[];
    const model={
      transcribe:async()=>{asr++;return {text:'Synthetic words',uncertain:false};},
      generate:async(ctx:import('@replybot/core').ModelContext)=>{
        replies++;
        received=ctx.messages.filter(m=>m.audioTranscript).map(m=>({id:m.id,actor:m.audioTranscript?.actor}));
        return {kind:'silence' as const,reason:'Synthetic'};
      },
    };
    try {
      const result=draftGenerator(f.flow,model,undefined,audio,()=>10000)(chat,'draft');
      if(gate==='allowed'){
        const draft=await result;assert.equal(asr,4);assert.equal(replies,1);
        assert.equal(f.store.asrAttempt(f.identity(oldest),10000),undefined);
        assert.deepEqual(draft.audioSourceIds,[second.id,middle.id,latest.id,outgoing.id]);
        assert.deepEqual(received,[
          {id:second.id,actor:'owner_written'},
          {id:middle.id,actor:'contact_written'},
          {id:latest.id,actor:'contact_written'},
          {id:outgoing.id,actor:'owner_written'},
        ]);
      }else{await assert.rejects(result,/model_consent_required|ai_access_denied/);assert.equal(asr,0);assert.equal(replies,0);assert.equal(f.state.loads,0);}
    }finally{audio.close();f.store.close();}
  }
});
