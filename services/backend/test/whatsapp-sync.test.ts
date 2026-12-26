import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createCipheriv, createHmac } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import makeWASocket, { decryptMessageNode, DisconnectReason, initAuthCreds, MessageRetryManager, proto, type WAMessage } from '@whiskeysockets/baileys';
import { makeLibSignalRepository } from '@whiskeysockets/baileys/lib/Signal/libsignal.js';
import pino from 'pino';
import { historyDigest, SqliteStore, Workflow, type Message } from '@replybot/core';
import { WhatsAppAdapter } from '../src/whatsapp.ts';
import { decodeStoredMessage, normalizeWhatsApp } from '../src/whatsapp-normalize.ts';

const chat = '15550000001@s.whatsapp.net';
const owner = '15550000999@s.whatsapp.net';
const ownerLid = '999@lid';
const lid = '123@lid';
const foreign = '15550000002@s.whatsapp.net';
const protocol = proto.Message.ProtocolMessage.Type;
const now = 100_000;
const raw = (id: string, remoteJid = chat, fromMe = false, seconds = now / 1000): WAMessage => ({
  key:{id,remoteJid,fromMe},messageTimestamp:seconds,message:{conversation:'Original '+id},
});
const editSecret = Buffer.alloc(32,42);
const secretType = proto.Message.SecretEncryptedMessage.SecretEncType;
function secretEdit(targetMessageKey: WAMessage['key'] & {id: string}, content: proto.IMessage,
  sender = owner, editor = sender, aad = '', secret = editSecret): proto.Message.ISecretEncryptedMessage {
  const encIv = Buffer.alloc(12,17);
  const key0 = createHmac('sha256', Buffer.alloc(32)).update(secret).digest();
  const key = createHmac('sha256', key0)
    .update(targetMessageKey.id + sender + editor + 'Message Edit').update(Buffer.from([1])).digest();
  const cipher = createCipheriv('aes-256-gcm',key,encIv).setAAD(Buffer.from(aad));
  const encPayload = Buffer.concat([cipher.update(proto.Message.encode(content).finish()),cipher.final(),cipher.getAuthTag()]);
  return {targetMessageKey,encPayload,encIv,secretEncType:secretType.MESSAGE_EDIT};
}
const withSecret = (message: WAMessage): WAMessage => ({...message,message:{...message.message,messageContextInfo:{messageSecret:editSecret}}});

type Config = Parameters<typeof makeWASocket>[0];
type Send = ReturnType<typeof makeWASocket>['sendMessage'];
async function fixture(t: TestContext, sendMessage?: Send, open = true, saved = true, path?: string) {
  const auth = mkdtempSync(join(tmpdir(),'otherme-sync-'));
  writeFileSync(join(auth,'owner-identity.json'),JSON.stringify({owner}));
  const store = new SqliteStore(path);
  const flow = new Workflow(store,'a',() => now);
  const incoming: Message[] = [];
  const adapter = new WhatsAppAdapter(flow,auth,async message => {incoming.push(message);},undefined,() => now,true);
  const sockets: {ev:EventEmitter;config:Config;cache:MessageRetryManager}[] = [];
  Object.defineProperties(adapter,{
    loadAuth:{value:async () => ({state:{creds:saved ? {me:{id:owner}} : {},keys:{}},saveCreds:async () => {}})},
    makeSocket:{value:(config: Config) => {
      const ev = new EventEmitter();
      const cache = new MessageRetryManager(pino({level:'silent'}),config.maxMsgRetryCount ?? 0);
      sockets.push({ev,config,cache});
      return {ev,user:{id:owner,lid:ownerLid.replace('@',':2@')},messageRetryManager:cache,end:() => cache.clear(),sendMessage};
    }},
  });
  t.after(async () => {await adapter.stop();for (const s of sockets) s.cache.clear();store.close();rmSync(auth,{recursive:true,force:true});});
  await adapter.start();
  const first = sockets[0];assert.ok(first);
  const wait = () => adapter['events'];
  const upsert = async (messages: WAMessage[], type = 'notify', requestId?: string) => {
    first.ev.emit('messages.upsert',{messages,type,requestId});await wait();
  };
  if (open) first.ev.emit('connection.update',{connection:'open'});
  return {store,flow,adapter,incoming,sockets,upsert,wait,...first};
}

const voice:WAMessage={...raw('voice',chat,true,99),message:{audioMessage:{ptt:true,seconds:2}}};
const blank={...voice,message:{conversation:''}};
const review=(store:SqliteStore)=>store.catchUp('a',{clientRequestId:'manual',start:90000,end:now},now);

for (const [name,replay] of Object.entries({
  blank:{...voice,message:null}, empty:blank, once:{...voice,message:{viewOnceMessage:{}}},
  ephemeral:{...voice,message:null,ephemeralDuration:10},
  retry:{...voice,message:null,messageStubType:proto.WebMessageInfo.StubType.CIPHERTEXT},
  expiredRetry:{...voice,message:null,messageStubType:proto.WebMessageInfo.StubType.CIPHERTEXT,ephemeralDuration:10},
})) test(`bodyless ${name} replay only applies explicit restrictions to matching replies`,async t=>{
  const f=await fixture(t);
  await f.upsert([raw('question',chat,false,98),voice],'append');
  assert.equal(review(f.store).partial,false);
  const before=f.store.waMessage('a',chat,'voice');assert.ok(before);
  if(name!=='empty') {
    await f.upsert([{...replay,key:{...voice.key,id:'unknown'}}],'append');
    assert.equal(f.store.waMessage('a',chat,'unknown'),undefined);
  }
  await f.upsert([replay,voice],'append');
  const restricted=name==='once'||name==='ephemeral'||name==='expiredRetry';
  assert.equal(review(f.store).partial,restricted);
  if(!restricted)assert.equal(f.store.waMessage('a',chat,'voice'),before);
  if(name==='once')assert.equal(f.store.historySource('a',chat,'wa:'+chat+':voice',now)?.state,'view_once');
  if(name==='ephemeral') {
    f.store.saveWaMessage('a',chat,'voice',before);
    assert.equal(review(f.store).partial,true);
    assert.equal(f.store.historySource('a',chat,'wa:'+chat+':voice',now)?.state,'available');
  }
});

for(const restricted of [false,true]) test(`voice recovery preserves only explicit restrictions, restricted=${restricted}`,async t=>{
  const f=await fixture(t);
  await f.upsert([raw('question',chat,false,98),blank],'append');
  if(restricted)await f.upsert([{...voice,message:null,ephemeralDuration:10}],'append');
  await f.upsert([voice],'append');
  const source=f.store.historySource('a',chat,'wa:'+chat+':voice',now);
  assert.equal(source?.state,'available');assert.equal(source.message.contentRecovered,true);
  assert.equal(review(f.store).partial,restricted);
  assert.deepEqual(review(f.store).items,[]);
});

for(const restricted of [false,true]) test(`quoted placeholder recovers voice, restricted=${restricted}`,async t=>{
  const f=await fixture(t);
  const quote={stanzaId:'question',remoteJid:chat,quotedMessage:{conversation:'Original question'}};
  await f.upsert([raw('question',chat,false,98),{...voice,message:{extendedTextMessage:{text:'',contextInfo:quote}}}],'append');
  if(restricted)await f.upsert([{...voice,message:{extendedTextMessage:{text:'',contextInfo:{...quote,expiration:10}}}}],'append');
  await f.upsert([{...voice,message:{audioMessage:{ptt:true,seconds:2,contextInfo:quote}}}],'append');
  assert.equal(review(f.store).partial,restricted);
  assert.deepEqual(review(f.store).items,[]);
  if(!restricted)assert.equal(f.store.historySource('a',chat,'wa:'+chat+':voice',now)?.message?.contentRecovered,true);
});

test('bodyless expiry only blocks search for a matching sender and stored event',async t=>{
  const f=await fixture(t), original=raw('searchable');
  await f.upsert([original],'append');
  const search=()=>f.store.searchMessages('a',{query:'searchable'}).hits;
  const replay={...original,message:{conversation:''},ephemeralDuration:10};
  await f.upsert([{...replay,key:{...original.key,fromMe:true}},{...replay,key:{...original.key,id:'unknown'}}],'append');
  assert.equal(search().length,1);
  assert.equal(f.store.waMessage('a',chat,'unknown'),undefined);
  const version=f.flow.conversation(chat).workflowVersion;
  await f.upsert([replay,original],'append');
  assert.deepEqual(search(),[]);
  assert.equal(f.flow.conversation(chat).workflowVersion,version);
});

test('duplicate add-on expiry blocks search and reopening without replacing original evidence',async t=>{
  const f=await fixture(t), original=raw('duplicate-expiry');
  await f.upsert([original]);
  const search=()=>f.store.searchMessages('a',{query:'duplicate-expiry'});
  const hit=search().hits[0];assert.ok(hit);
  const {conversationId,memberId,messageId,sourceEpoch,sourceVersion}=hit;
  const before=f.store.waMessage('a',chat,'duplicate-expiry');assert.ok(before);
  const version=f.flow.conversation(chat).workflowVersion;
  await f.upsert([{...original,message:{...original.message,messageContextInfo:{messageAddOnDurationInSecs:10}}}]);
  assert.deepEqual(search().hits,[]);
  assert.throws(()=>f.store.openSearchSource('a',{conversationId,memberId,messageId,sourceEpoch,sourceVersion}),/search_source_changed/);
  assert.equal(JSON.parse(f.store.waMessage('a',chat,'duplicate-expiry') ?? '{}').protobuf,JSON.parse(before).protobuf);
  assert.equal(f.flow.conversation(chat).workflowVersion,version);
  assert.equal(f.store.historyGroup('a',chat).sourceEpoch,sourceEpoch);
});

test('cancel drains pending QR work and late socket events cannot restore or cancel a replacement', async t => {
  const f = await fixture(t,undefined,false,false);
  const id = f.adapter.pairingId; assert.ok(id);
  f.ev.emit('connection.update',{qr:'synthetic'}); await f.wait();
  assert.ok(f.adapter.snapshot().qr);
  f.ev.emit('connection.update',{qr:'delayed'});
  const drain = f.adapter.cancelPairing(id); assert.ok(drain);
  assert.equal(f.adapter.snapshot().qr,null);
  await drain;
  await f.adapter.start();
  const next = f.adapter.pairingId; assert.ok(next); assert.notEqual(next,id);
  f.ev.emit('connection.update',{qr:'late',connection:'open'}); await f.wait();
  assert.equal(f.adapter.cancelPairing(id),undefined);
  assert.equal(f.adapter.pairingId,next);
  assert.equal(f.adapter.snapshot().state,'connecting'); assert.equal(f.adapter.snapshot().qr,null);
});

test('QR timeout remains cancellable during backoff and delayed socket startup', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = await fixture(t,undefined,false,false);
  const timeout = () => f.ev.emit('connection.update',{connection:'close',lastDisconnect:{error:{output:{statusCode:DisconnectReason.timedOut}}}});
  const id = f.adapter.pairingId; assert.ok(id); timeout();
  assert.equal(f.adapter.pairingId,id);
  await f.adapter.cancelPairing(id);
  t.mock.timers.tick(32000); await setImmediate(); assert.equal(f.sockets.length,1);
  let release = () => {};
  const version = new Promise<void>(resolve => { release = resolve; });
  Object.defineProperty(f.adapter,'loadVersion',{value:async()=>{ await version; return undefined; }});
  const starting = f.adapter.start(); await setImmediate();
  const next = f.adapter.pairingId; assert.ok(next);
  const stopping = f.adapter.cancelPairing(next);
  release(); await starting; await stopping;
  assert.equal(f.sockets.length,1); assert.equal(f.adapter.snapshot().state,'disconnected');
});

test('saved, newly paired before restart, and connected sessions reject cancellation', async t => {
  const saved = await fixture(t,undefined,false);
  assert.equal(saved.adapter.pairingId,undefined);
  const f = await fixture(t,undefined,false,false);
  const id = f.adapter.pairingId; assert.ok(id);
  f.config.auth.creds.me = {id:owner,name:'Synthetic'};
  f.ev.emit('creds.update',{me:f.config.auth.creds.me});
  assert.equal(f.adapter.cancelPairing(id),undefined);
  f.ev.emit('connection.update',{isNewLogin:true});
  assert.equal(f.adapter.cancelPairing(id),undefined);
  f.ev.emit('connection.update',{connection:'open'});
  assert.equal(f.adapter.cancelPairing(id),undefined);
  f.adapter.requireReady();
});

test('allows device and server stanzas while ingesting only normalized direct chats', async t => {
  const f = await fixture(t);
  const phoneDevice = chat.replace('@',':12@');
  const lidDevice = lid.replace('@',':1@');
  const group = '100-200@g.us', broadcast = '100@broadcast', newsletter = '100@newsletter';
  for (const jid of [chat,phoneDevice,chat.replace('@',':0@'),lidDevice,'s.whatsapp.net','@s.whatsapp.net','0@s.whatsapp.net','server@c.us']) {
    assert.equal(f.config.shouldIgnoreJid?.(jid),false,jid);
  }
  for (const jid of [group,broadcast,'status@broadcast',newsletter]) assert.equal(f.config.shouldIgnoreJid?.(jid),true,jid);
  await f.upsert([raw('linked-contact',phoneDevice),raw('phone-echo',phoneDevice,true),raw('linked-lid',lidDevice),
    raw('group',group),raw('broadcast',broadcast),raw('newsletter',newsletter),raw('system','s.whatsapp.net')]);
  assert.deepEqual(f.store.conversations('a').map(c=>c.id).sort(),[chat,lid].sort());
  assert.deepEqual(f.store.recentMessages('a',chat).map(m=>[m.transportId,m.authorship]),[
    ['linked-contact','contact_written'],['phone-echo','owner_written'],
  ]);
  assert.equal(f.store.recentMessages('a',lid)[0]?.transportId,'linked-lid');
  assert.deepEqual(f.incoming.map(m=>m.transportId),['linked-contact','linked-lid']);
});

test('pre-open events wait for verification and drain in arrival order as catch-up', async t => {
  const f = await fixture(t,undefined,false);
  f.flow.setContactNames({requestId:'names',expectedRevision:0,enabled:true});
  const phoneDevice = chat.replace('@',':4@');
  const lidDevice = lid.replace('@',':2@');
  const historyPhone = foreign.replace('@',':3@');
  const historyLid = '124:5@lid';
  f.ev.emit('lid-mapping.update',{lid:lidDevice,pn:phoneDevice});
  await f.upsert([raw('offline',lidDevice)],'append');
  await f.upsert([raw('pre-open-notify',phoneDevice)]);
  f.ev.emit('contacts.upsert',[{id:lidDevice,name:'Address book'}]);
  f.ev.emit('messaging-history.set',{contacts:[{id:historyLid,phoneNumber:historyPhone,name:'History contact'}],messages:[raw('backfill',historyLid)]});
  f.ev.emit('contacts.update',[{id:phoneDevice,name:'Updated address book'}]);
  f.ev.emit('connection.update',{qr:'synthetic test QR'});
  await f.wait();
  assert.equal(f.adapter.snapshot().state,'qr');
  assert.equal(f.store.waCanonical('a',lid),lid);
  assert.deepEqual(f.store.conversations('a'),[]);
  assert.deepEqual(f.store.contactNames('a',chat),[]);
  f.ev.emit('connection.update',{connection:'open'});
  await f.wait();
  assert.equal(f.adapter.snapshot().state,'connected');
  assert.equal(f.store.waCanonical('a',lid),chat);
  assert.deepEqual(f.store.messages('a',lid),[]);
  assert.deepEqual(f.store.recentMessages('a',chat).map(m=>[m.transportId,m.source]),[
    ['offline','replay'],['pre-open-notify','replay'],
  ]);
  assert.equal(f.flow.conversation(chat).name,'Updated address book');
  assert.equal(f.store.recentMessages('a',foreign)[0]?.source,'backfill');
  assert.equal(f.flow.conversation(foreign).name,'History contact');
  assert.deepEqual(f.store.unreadCounts('a'),{});
  assert.equal(f.incoming.length,0);
  await f.upsert([raw('live',phoneDevice)]);
  assert.deepEqual(f.incoming.map(m=>m.transportId),['live']);
});

test('closed pre-open sockets cannot flush their data into a verified reconnect', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = await fixture(t,undefined,false);
  await f.upsert([raw('closed-socket')],'append');
  f.ev.emit('lid-mapping.update',{lid,pn:foreign});
  f.ev.emit('connection.update',{connection:'close'});
  t.mock.timers.tick(1000);await setImmediate();
  const next = f.sockets.at(-1);assert.ok(next && next.ev !== f.ev);
  next.ev.emit('messages.upsert',{messages:[raw('reconnect-append')],type:'append'});
  f.ev.emit('connection.update',{connection:'open'});
  await f.upsert([raw('late-old-event')]);
  assert.deepEqual(f.store.conversations('a'),[]);
  next.ev.emit('connection.update',{connection:'open'});
  await f.wait();
  assert.equal(f.store.waCanonical('a',lid),lid);
  assert.deepEqual(f.store.recentMessages('a',chat).map(m=>[m.transportId,m.source]),[['reconnect-append','replay']]);
  assert.deepEqual(f.incoming,[]);
});

test('pre-open data is discarded on missing or mismatched owner identity or local stop', async t => {
  for (const cause of ['missing','mismatch','stop'] as const) await t.test(cause,async t => {
    const f = await fixture(t,undefined,false);
    f.ev.emit('lid-mapping.update',{lid,pn:chat});
    f.ev.emit('contacts.upsert',[{id:chat,name:'Never stored'}]);
    await f.upsert([raw('never-stored')],'append');
    assert.deepEqual(f.store.conversations('a'),[]);
    if (cause === 'stop') await f.adapter.stop();
    else if (cause === 'mismatch') f.config.auth.creds.me = {id:foreign};
    else delete f.config.auth.creds.me;
    f.ev.emit('connection.update',{connection:'open'});
    await f.wait();
    assert.equal(f.adapter.snapshot().state,cause === 'stop' ? 'disconnected' : 'error');
    assert.equal(f.store.waCanonical('a',lid),lid);
    assert.deepEqual(f.store.contactNames('a',chat),[]);
    assert.deepEqual(f.store.conversations('a'),[]);
    assert.deepEqual(f.incoming,[]);
  });
});

test('sync diagnostics emit only fixed labels, safe error metadata and batch counts', async t => {
  const f = await fixture(t);
  const warn = t.mock.method(console,'warn',() => {});
  const error = t.mock.method(console,'error',() => {});
  const info = t.mock.method(console,'info',() => {});
  const privateValues = [chat,'123:7@lid','123-456@g.us','15556667777','+1 (555) 123-4567','Synthetic Contact',
    'synthetic message body','https://example.test/secret','test-auth-token','test-signal-key'];
  const privateText = privateValues.join(' ');
  const secretError = Object.assign(new Error('Bad MAC: '+privateText),{name:privateText,code:privateText,output:{statusCode:500}});
  const logger = f.config.logger?.child({jid:chat,key:Buffer.from(privateText)});
  assert.ok(logger);
  logger.debug(secretError,'failed to decrypt message');
  logger.info(privateText);
  logger.warn(privateText);
  logger.error({err:secretError,key:Buffer.from(privateText),body:privateText},'failed to decrypt message');
  logger.warn({contact:privateText},'unexpected error in \'processing offline message '+privateText+'\'');
  assert.deepEqual(warn.mock.calls.map(call=>call.arguments),[
    ['WhatsApp protocol.',{message:'[redacted]'}],['WhatsApp protocol.',{message:'Offline processing error'}],
  ]);
  assert.deepEqual(error.mock.calls[0]?.arguments,['WhatsApp protocol.',{
    message:'failed to decrypt message',error:{name:'Error',code:500,message:'Bad MAC'},
  }]);
  assert.equal(info.mock.calls.length,0);

  await f.upsert([{...raw('batch'),message:{conversation:privateText},pushName:'Synthetic Contact'},raw('group','123-456@g.us')],'append');
  f.ev.emit('messaging-history.set',{contacts:[],messages:[raw('batch'),raw('history')]});
  await f.wait();
  await f.upsert([]);
  assert.deepEqual(info.mock.calls.map(call=>call.arguments),[
    ['WhatsApp sync.',{event:'upsert',type:'append',total:2,stored:1,skipped:1}],
    ['WhatsApp sync.',{event:'history',total:2,stored:1,skipped:1}],
  ]);

  const failure = t.mock.method(f.flow,'observe',() => {
    throw Object.assign(new TypeError(privateText),{code:'ERR_SQLITE_ERROR'});
  });
  await f.upsert([raw('throw')],privateText);
  assert.deepEqual(error.mock.calls[1]?.arguments,['WhatsApp event error.',{name:'TypeError',code:'ERR_SQLITE_ERROR',message:'[redacted]'}]);
  assert.deepEqual(info.mock.calls[2]?.arguments,['WhatsApp sync.',{event:'upsert',type:'unknown',total:1,stored:0,skipped:1}]);
  failure.mock.restore();
  await f.upsert([raw('after-error')],'append');
  assert.ok(f.store.eventMessages('a',chat,'after-error').length);
  const output = JSON.stringify([warn,error,info].flatMap(mock => mock.mock.calls.map(call=>call.arguments)));
  for (const value of privateValues) assert.ok(!output.includes(value),value);
});

test('enables bounded Baileys recovery and ingests append, history and placeholder recovery without new unread or replies', async t => {
  const f = await fixture(t);
  assert.equal(f.config.maxMsgRetryCount,5);
  assert.equal(f.config.enableAutoSessionRecreation,true);
  assert.equal(f.config.enableRecentMessageCache,true);
  assert.equal(f.config.syncFullHistory,false);
  await f.upsert([raw('offline',lid)],'append');
  await f.upsert([raw('recovered',lid)],'notify','placeholder-request');
  const version = f.store.historyVersions('a')[lid] ?? 0;
  f.ev.emit('messaging-history.set',{contacts:[{id:lid,phoneNumber:chat}],messages:[raw('backfill',chat)]});
  await f.wait();
  assert.ok((f.store.historyVersions('a')[chat] ?? 0) > version);
  assert.deepEqual(f.store.recentMessages('a',chat).map(m => [m.transportId,m.source]),[
    ['offline','replay'],['recovered','replay'],['backfill','backfill'],
  ]);
  assert.deepEqual(f.store.unreadCounts('a'),{});
  assert.equal(f.incoming.length,0);
  const latest = f.store.historyVersions('a');
  await f.upsert([raw('backfill',chat)],'append');
  assert.deepEqual(f.store.historyVersions('a'),latest);
  await f.upsert([raw('live',chat)]);
  assert.equal(f.incoming[0]?.transportId,'live');
  assert.deepEqual(f.store.unreadCounts('a'),{[chat]:1});
});

test('socket/stream 500 reconnects with bounded backoff, while explicit bad session and identity failures stop', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const f = await fixture(t);
  const close = (ev: EventEmitter, code: number, message: string, tag?: string) => ev.emit('connection.update',{
    connection:'close',lastDisconnect:{error:{message,output:{statusCode:code},data:tag ? {tag} : undefined}},
  });
  for (let attempt = 0; attempt < 5; attempt++) {
    const s = f.sockets.at(-1);assert.ok(s);
    close(s.ev,500,attempt ? 'Stream Errored (unknown)' : 'WebSocket Error (unexpected close)');
    assert.equal(f.adapter.snapshot().state,'disconnected');
    t.mock.timers.tick(1000 * 2 ** attempt);await setImmediate();
    assert.equal(f.sockets.length,attempt + 2);
    f.sockets.at(-1)?.ev.emit('connection.update',{connection:'open'});
  }
  close(f.sockets.at(-1)?.ev ?? f.ev,500,'Stream Errored (unknown)');
  assert.equal(f.adapter.snapshot().state,'error');
  for (const [code,message,tag] of [
    [500,'Stream Errored (unknown)','bad-session'],[401,'Logged out',undefined],
    [403,'Forbidden',undefined],[440,'Connection replaced',undefined],[500,'Stream Errored (unknown)','conflict'],
  ] as const) {
    await f.adapter.start();
    const s = f.sockets.at(-1);assert.ok(s);s.ev.emit('connection.update',{connection:'open'});
    const count = f.sockets.length;
    close(s.ev,code,message,tag);
    t.mock.timers.tick(32_000);await setImmediate();
    assert.equal(f.sockets.length,count);
    assert.equal(f.adapter.snapshot().state,'error');
  }
  assert.equal(DisconnectReason.badSession,500);
});

test('both reaction events accept alias-scoped removals and a slightly slower phone clock, but not stale echoes', async t => {
  const sends: Parameters<Send>[1][] = [];
  const f = await fixture(t,async (jid,content,options) => {
    sends.push(content);return {key:{remoteJid:jid,id:options?.messageId ?? null,fromMe:true}};
  });
  await f.upsert([raw('target',chat,true)]);
  f.ev.emit('lid-mapping.update',{lid,pn:chat});await f.wait();
  const target = f.store.recentMessages('a',chat)[0];assert.ok(target);
  const react = (emoji: string, request: string) => f.adapter.dispatch(f.flow.manualSend(chat,
    {kind:'reaction',reason:'Owner action',reaction:{targetMessageId:target.id,emoji}},request).id);
  const added = await react('🔥','set');
  const actor = (who: string) => f.store.message('a',target.id)?.observedReactions?.find(r => r.actor === who);
  const revision = f.store.historyVersions('a')[chat] ?? 0;
  f.ev.emit('messages.reaction',[{key:{remoteJid:lid,id:'target'},reaction:{key:{remoteJid:chat,fromMe:true,id:'phone-remove'},text:null,senderTimestampMs:now-1000}}]);
  await f.wait();assert.equal(actor('owner')?.emoji,null);
  assert.ok((f.store.historyVersions('a')[chat] ?? 0) > revision);
  const after = f.store.historyVersions('a');
  const echo: WAMessage = {...raw('echo',chat,true),key:{remoteJid:chat,fromMe:true,id:added.transportId},
    message:{reactionMessage:{key:{remoteJid:lid,id:'target'},text:'🔥',senderTimestampMs:now}}};
  await f.upsert([echo],'append');
  assert.deepEqual(f.store.historyVersions('a'),after);
  await f.upsert([{...raw('contact-add',lid),message:{reactionMessage:{key:{remoteJid:chat,id:'target'},text:'👍',senderTimestampMs:now}}}]);
  assert.equal(actor('contact')?.emoji,'👍');
  await f.upsert([{...raw('contact-remove',chat),message:{reactionMessage:{key:{remoteJid:lid,id:'target'},text:'',senderTimestampMs:now+1}}}]);
  assert.equal(actor('contact')?.emoji,null);
  await f.upsert([{...raw('phone-add',lid,true),message:{reactionMessage:{key:{remoteJid:chat,id:'target'},text:'❤️',senderTimestampMs:now+2}}}]);
  assert.equal(actor('owner')?.emoji,'❤️');
  assert.equal((await react('','remove')).state,'accepted');
  assert.equal(actor('owner')?.emoji,null);
  const last = sends.at(-1);assert.ok(last && 'react' in last);assert.equal(last.react.text,'');
  assert.deepEqual(f.incoming,[]);
});

test('edit and revoke stay distinct across update/upsert and aliases, and cannot resurrect deleted history', async t => {
  const f = await fixture(t);
  await f.upsert([raw('target',lid,true,80)],'append');
  f.ev.emit('lid-mapping.update',{lid,pn:chat});await f.wait();
  const target = f.store.recentMessages('a',chat)[0];assert.ok(target);
  const edit = (text: string, timestampMs: number): proto.IMessage => ({protocolMessage:{type:protocol.MESSAGE_EDIT,
    key:{remoteJid:lid,id:'target'},editedMessage:{conversation:text},timestampMs}});
  const version = () => f.store.historyVersions('a')[chat] ?? 0;
  const start = version();
  f.ev.emit('messages.update',[{key:{remoteJid:chat,id:'edit-envelope',fromMe:true},update:{message:edit('Updated',now-2000)}}]);
  await f.wait();
  assert.equal(f.store.message('a',target.id)?.text,'Updated');assert.equal(f.store.message('a',target.id)?.editedAt,now-2000);
  assert.ok(version() > start);
  await f.upsert([{...raw('wrong-edit',foreign,true),message:edit('Wrong destination',now+1)},
    {...raw('stale-edit',chat,true),message:edit('Stale edit',now-3000)},raw('target',lid,true,80)],'append');
  assert.equal(f.store.historySource('a',chat,target.id)?.message.text,'Updated');
  await f.upsert([{...raw('second-edit',chat,true),message:edit('Updated again',now+1000)}]);
  f.ev.emit('messages.update',[{key:{remoteJid:chat,id:'target',fromMe:true},update:{messageTimestamp:102,
    message:{editedMessage:{message:{extendedTextMessage:{text:'Wrapper edit'}}}}}}]);
  await f.wait();assert.equal(f.store.historySource('a',chat,target.id)?.message.text,'Wrapper edit');
  const revoke: proto.IMessage = {protocolMessage:{type:protocol.REVOKE,key:{remoteJid:lid,id:'target'}}};
  const before = version();
  await f.upsert([{...raw('revoke',chat,true),message:revoke}]);
  assert.ok(version() > before);
  assert.equal(f.store.historySource('a',chat,target.id)?.state,'deleted');
  const deleted = version();
  f.ev.emit('messages.update',[{key:{remoteJid:chat,id:'target',fromMe:true},update:{message:null,messageStubType:proto.WebMessageInfo.StubType.REVOKE}}]);
  await f.wait();
  await f.upsert([raw('target',lid,true,80),{...raw('late-edit',chat,true),message:edit('Late edit',now+3000)}]);
  assert.equal(version(),deleted);
  assert.deepEqual(f.incoming,[]);
});

test('Baileys unwraps a device-sent message without losing either context', async t => {
  const logger = pino({level:'silent'});
  const repository = makeLibSignalRepository({creds:initAuthCreds(),keys:{get:()=>({}),set:()=>{}}},logger);
  t.after(() => repository.close?.());
  const innerSecret = Buffer.alloc(32,7);
  for (const context of [undefined,{deviceListMetadataVersion:2},{deviceListMetadataVersion:2,messageSecret:innerSecret}]) {
    const encoded = proto.Message.encode({
      deviceSentMessage:{destinationJid:chat,message:{conversation:'Phone-sent text',messageContextInfo:context ?? null}},
      messageContextInfo:{messageSecret:editSecret,deviceListMetadataVersion:1,reportingTokenVersion:3},
    }).finish();
    const {fullMessage,decrypt} = decryptMessageNode({tag:'message',attrs:{id:'device-sent',from:ownerLid,recipient:chat,t:'100'},
      content:[{tag:'plaintext',attrs:{},content:encoded}]},owner,ownerLid,repository,logger);
    await decrypt();
    assert.equal(fullMessage.message?.conversation,'Phone-sent text');
    assert.ok(!fullMessage.message?.deviceSentMessage);
    const merged = fullMessage.message?.messageContextInfo;
    assert.deepEqual(merged?.messageSecret,context?.messageSecret ?? editSecret);
    assert.equal(merged?.deviceListMetadataVersion,context?.deviceListMetadataVersion ?? 1);
    assert.equal(merged?.reportingTokenVersion,3);
  }
});

function taskInput(m:Message) {
  return {conversationId:chat,contactId:chat,memberId:m.conversationId,messageId:m.id,
    displayVersion:historyDigest([m.id,m.text,m.editedAt ?? null,m.occurredAt,m.direction,m.authorship])};
}

for(const bodyless of [true,false])test(`bot metadata on a ${bodyless?'bodyless':'text'} replay disqualifies task evidence without changing history`,async t=>{
  const f=await fixture(t);
  const event=raw('target',chat,false);
  await f.upsert([event],'append');
  const m=f.store.message('a',`wa:${chat}:target`);assert.ok(m);
  const input=taskInput(m),source=f.store.tasks.source('a',input,now);
  const task=f.store.tasks.create('a',source,'private',null,now);
  f.store.tasks.mutate('a',{action:'complete',id:task.id,expectedRevision:0,requestId:'finish-task'},now);
  await f.upsert([{...event,message:{...(bodyless?{}:event.message),messageContextInfo:{botMetadata:{}}}}],'append');
  await f.upsert([event],'append');
  assert.equal(f.store['db'].prepare('SELECT 1 FROM owner_tasks WHERE id=?').get(task.id),undefined);
  assert.throws(()=>f.store.tasks.source('a',input,now),{code:'task_source_changed'});
  assert.throws(()=>f.store.tasks.create('a',source,'stale',null,now),{code:'task_source_changed'});
  assert.deepEqual(f.store.message('a',m.id),m);
  assert.deepEqual(f.incoming,[]);
});

test('missing secret erases Done and fences task saves only for the matching sender and chat',async t=>{
  const f=await fixture(t);
  await f.upsert([raw('target',chat,true)],'append');
  const m=f.store.message('a',`wa:${chat}:target`);assert.ok(m);
  const source=f.store.tasks.source('a',taskInput(m),now);
  const task=f.store.tasks.create('a',source,'private',null,now);
  const db=f.store['db'];
  db.prepare('UPDATE owner_tasks SET completed_at=? WHERE id=?').run(now,task.id);
  const edit=secretEdit({remoteJid:chat,id:'target'},{conversation:'Changed'});
  const send=(jid:string,fromMe:boolean)=>f.upsert([{...raw('envelope',jid,fromMe),message:{secretEncryptedMessage:edit}}]);
  f.store.tasks.restrictSource('b',chat,'target',true);
  await send(foreign,true);await send(chat,false);
  assert.equal(f.store.tasks.get('a',task.id,now)?.completedAt,now);
  await send(chat,true);
  assert.equal(db.prepare('SELECT 1 FROM owner_tasks WHERE id=?').get(task.id),undefined);
  assert.throws(()=>f.store.tasks.create('a',source,'stale',null,now),{code:'task_source_changed'});
  assert.deepEqual(f.store.message('a',m.id),m);
  assert.deepEqual(f.incoming,[]);
});

test('protocol edit before original blocks task evidence through a later raw-only alias and restart',async t=>{
  const dir=mkdtempSync('./synthetic-edits-'),path=join(dir,'test.sqlite');
  t.after(()=>rmSync(dir,{recursive:true}));
  await t.test('receive the edit before the alias is known',async child=>{
    const f=await fixture(child,undefined,true,true,path);
    await f.upsert([{...raw('envelope',lid),message:{protocolMessage:{type:protocol.MESSAGE_EDIT,
      key:{remoteJid:lid,id:'early'},editedMessage:{conversation:'Changed'}}}}],'append');
  });
  const f=await fixture(t,undefined,true,true,path);
  await f.upsert([raw('early')],'append');
  const m=f.store.message('a',`wa:${chat}:early`);assert.ok(m);
  const input=taskInput(m);
  f.store.tasks.source('a',input,now);
  f.store.saveWaAlias('a',lid,chat);
  assert.equal(f.store.conversation('a',lid),undefined);
  assert.throws(()=>f.store.tasks.source('a',input,now),{code:'task_source_changed'});
});

test('native edits update owner and contact text across PN and LID without inserting envelopes', async t => {
  const f = await fixture(t);
  // Start under the LID so target lookup must cross the verified alias.
  await f.upsert([withSecret(raw('outbound',lid,true,80)),{...raw('inbound',lid,false,81),messageSecret:editSecret}],'append');
  f.ev.emit('lid-mapping.update',{lid,pn:chat});await f.wait();
  const outbound = {id:'outbound',remoteJid:lid};
  const initial = f.store.recentMessages('a',chat).map(m => m.id);
  assert.equal(initial.length,2);
  const edits = [
    secretEdit(outbound,{protocolMessage:{editedMessage:{extendedTextMessage:{text:'PN edit'}},timestampMs:now+27}}),
    secretEdit(outbound,{editedMessage:{message:{conversation:'LID edit'}}},ownerLid,ownerLid,`outbound\u0000${ownerLid}`),
    secretEdit(outbound,{conversation:'Cross-address edit'},owner,ownerLid),
  ];
  for (const [i,edit] of edits.entries()) {
    await f.upsert([{...raw('owner-envelope-'+i,chat,true,now/1000+i),message:{secretEncryptedMessage:edit}}]);
    const updated = f.store.historySource('a',chat,`wa:${lid}:outbound`,now)?.message;
    assert.equal(updated?.text,['PN edit','LID edit','Cross-address edit'][i]);
    assert.equal(updated?.editedAt,[now+27,now+1000,now+2000][i]);
  }
  const contactEdit = secretEdit({id:'inbound',remoteJid:chat},{conversation:'Contact edit'},lid,chat,`inbound\u0000${chat}`);
  f.ev.emit('messages.update',[{key:{remoteJid:chat,id:'contact-envelope',fromMe:false},update:{messageTimestamp:103,
    message:{ephemeralMessage:{message:{secretEncryptedMessage:contactEdit}}}}}]);
  await f.wait();
  const contact = f.store.historySource('a',chat,`wa:${lid}:inbound`,now)?.message;
  assert.equal(contact?.text,'Contact edit');
  assert.equal(contact?.editedAt,now+3000);
  assert.deepEqual(f.store.recentMessages('a',chat).map(m => m.id),initial);
  assert.deepEqual(f.incoming,[]);
  assert.deepEqual(f.store.unreadCounts('a'),{});
});

test('a live whole-second phone edit can follow Otherme without admitting stale catch-up edits', async t => {
  let echoLocalEdit: () => Promise<void>;
  const localProtocol = {type:protocol.MESSAGE_EDIT,key:{id:'target',remoteJid:chat},
    timestampMs:now+400,editedMessage:{conversation:'Otherme edit'}};
  const f = await fixture(t,async (jid,_content,options) => {
    await echoLocalEdit();
    return {key:{remoteJid:jid,id:options?.messageId ?? null,fromMe:true},message:{protocolMessage:localProtocol}};
  });
  echoLocalEdit = () => f.upsert([{...raw('local-echo',chat,true),message:{protocolMessage:localProtocol}}],'append');
  await f.upsert([withSecret(raw('target',chat,true,80))],'append');
  const target = f.store.recentMessages('a',chat)[0];assert.ok(target);
  const current = () => f.store.message('a',target.id);
  const accepted = await f.flow.mutateOwnerMessage(chat,target.id,{kind:'edit',text:'Otherme edit'},'local-edit',
    f.adapter.prepareMutation.bind(f.adapter,chat));
  assert.equal(accepted.state,'accepted');
  assert.equal(current()?.editedAt,now+400);
  const targetKey = {id:'target',remoteJid:chat};
  const encrypted = (id: string, content: proto.IMessage) => ({...raw(id,chat,true),
    message:{secretEncryptedMessage:secretEdit(targetKey,content)}});
  const stale = encrypted('replayed',{conversation:'Old coarse edit'});
  await f.upsert([stale],'append');
  await f.upsert([stale],'notify','history-request');
  assert.equal(current()?.text,'Otherme edit');
  const native = encrypted('live-edit',{conversation:'Phone edit'});
  await f.upsert([native]);
  assert.equal(current()?.text,'Phone edit');
  assert.equal(current()?.editedAt,now+999);
  await f.upsert([native,stale]);
  await f.upsert([encrypted('older-precise',{protocolMessage:{timestampMs:now+700,editedMessage:{conversation:'Older precise edit'}}})],'append');
  assert.equal(current()?.text,'Phone edit');
  assert.equal(current()?.editedAt,now+999);
  await f.upsert([{...encrypted('next-second',{conversation:'Next phone edit'}),messageTimestamp:101}]);
  assert.equal(current()?.text,'Next phone edit');
  assert.equal(current()?.editedAt,now+1000);
  assert.deepEqual(f.store.recentMessages('a',chat).map(m => m.id),[target.id]);
});

test('unavailable, undecryptable and unsupported secret edits never become content or log private data', async t => {
  const warn = t.mock.method(console,'warn',() => {});
  const error = t.mock.method(console,'error',() => {});
  const f = await fixture(t);
  await f.upsert([raw('no-secret',chat,true),withSecret(raw('target',chat,true))],'append');
  const edit = (id = 'target') => secretEdit({id,remoteJid:chat},{conversation:'Never applied'});
  const cases: proto.Message.ISecretEncryptedMessage[] = [edit('no-secret'),
    secretEdit({id:'target',remoteJid:chat},{conversation:'Wrong key'},owner,owner,'',Buffer.alloc(32,2)),
    {...edit(),secretEncType:secretType.EVENT_EDIT},{...edit(),encIv:null}];
  for (const [i,encrypted] of cases.entries()) {
    const envelope = {...raw('invalid-envelope-'+i,chat,true),message:{secretEncryptedMessage:encrypted}};
    assert.equal(normalizeWhatsApp(envelope,'a',chat,'live'),null);
    await f.upsert([envelope]);
  }
  for (const content of [{conversation:'  '},{conversation:'x'.repeat(100_001)},{conversation:'Image',imageMessage:{}}]) {
    await f.upsert([{...raw('invalid-text',chat,true),message:{secretEncryptedMessage:secretEdit({id:'target',remoteJid:chat},content)}}]);
  }
  await f.upsert([{...raw('foreign-chat',foreign,true),message:{secretEncryptedMessage:edit()}}]);
  assert.deepEqual(warn.mock.calls.map(call => call.arguments),[
    ['WhatsApp secret edit skipped.',{reason:'missing_message_secret'}],
    ['WhatsApp secret edit skipped.',{reason:'decrypt_failed'}],
  ]);
  assert.equal(error.mock.callCount(),0);
  assert.deepEqual(f.store.recentMessages('a',chat).map(m => m.text),['Original no-secret','Original target']);
  assert.equal(f.store.conversation('a',foreign),undefined);
});

test('matching backfill and echoes restore missing secrets without rewriting an edited message', async t => {
  const f = await fixture(t);
  const original = {...raw('backfill-upgrade',chat,true,80),message:{conversation:'Original text',messageContextInfo:{reportingTokenVersion:3}}};
  const echo = raw('echo-upgrade',chat,true,81);
  const conflict = raw('conflict',chat,true,82);
  const expired = raw('expired',chat,true,83);
  await f.upsert([original,echo,conflict,expired],'append');
  assert.equal(f.flow.observeEdit(chat,'backfill-upgrade','Already edited',now,true),true);
  f.ev.emit('messaging-history.set',{contacts:[],messages:[{...original,message:{conversation:'Original text',messageContextInfo:{messageSecret:editSecret}}}]});
  await f.wait();
  await f.upsert([{...echo,messageSecret:editSecret},
    {...conflict,message:{conversation:'Other text',messageContextInfo:{messageSecret:editSecret}}},
    {...expired,messageSecret:editSecret,message:{extendedTextMessage:{text:'Original expired',contextInfo:{expiration:1}}}}]);
  const stored = (id: string) => decodeStoredMessage(f.store.waMessage('a',chat,id));
  assert.deepEqual(stored('backfill-upgrade')?.message?.messageContextInfo?.messageSecret,editSecret);
  assert.equal(stored('backfill-upgrade')?.message?.messageContextInfo?.reportingTokenVersion,3);
  assert.equal(stored('backfill-upgrade')?.message?.conversation,'Original text');
  assert.deepEqual(stored('echo-upgrade')?.message?.messageContextInfo?.messageSecret,editSecret);
  assert.equal(stored('conflict')?.message?.messageContextInfo?.messageSecret,undefined);
  assert.equal(stored('expired')?.message?.messageContextInfo?.messageSecret,undefined);
  assert.equal(f.store.historySource('a',chat,`wa:${chat}:expired`,now)?.state,'expired');
  const edited = f.store.message('a',`wa:${chat}:backfill-upgrade`);
  assert.equal(edited?.text,'Already edited');
  assert.equal(edited?.editedAt,now);
});

test('buffer-folded edits and reactions restore history without triggering AI or fake unread', async t => {
  const f = await fixture(t);
  await f.upsert([{...raw('buffered'),message:{editedMessage:{message:{conversation:'Edited before flush'}}}},
    {...raw('with-reactions'),reactions:[{key:{remoteJid:chat,id:'attached',fromMe:true},text:'👍',senderTimestampMs:now}]}],'append');
  const messages = f.store.recentMessages('a',chat);
  assert.equal(messages.find(m => m.transportId === 'buffered')?.editedAt,now);
  assert.equal(messages.find(m => m.transportId === 'with-reactions')?.reaction,'👍');
  await f.upsert([raw('buffered',chat,false,90)],'append');
  assert.equal(f.store.recentMessages('a',chat).find(m => m.transportId === 'buffered')?.text,'Edited before flush');
  assert.deepEqual(f.incoming,[]);assert.deepEqual(f.store.unreadCounts('a'),{});
});

test('accepted handoffs use the physical outbound key and retry reads stop at deletion', async t => {
  const calls: {jid:string;content:Parameters<Send>[1]}[] = [];
  const f = await fixture(t,async (jid,content,options) => {
    calls.push({jid,content});return {key:{remoteJid:jid,id:options?.messageId ?? null,fromMe:true},message:'text' in content ? {conversation:content.text} : null};
  });
  const original = raw('target',lid,true,80);
  await f.upsert([original],'append');
  f.ev.emit('lid-mapping.update',{lid,pn:chat});await f.wait();
  const target = f.store.recentMessages('a',chat)[0];assert.ok(target && original.message);
  f.cache.addRecentMessage(chat,'target',original.message);
  assert.equal((await f.config.getMessage?.({remoteJid:chat,id:'target',fromMe:true}))?.conversation,original.message.conversation);
  assert.ok(f.cache.getRecentMessage(chat,'target'));
  const prepare = f.adapter.prepareMutation.bind(f.adapter,chat);
  const edit = await f.flow.mutateOwnerMessage(chat,target.id,{kind:'edit',text:'Edited by owner'},'edit',prepare);
  assert.equal(edit.state,'accepted');
  assert.equal(f.store.message('a',target.id)?.text,'Edited by owner');
  const deletion = await f.flow.mutateOwnerMessage(chat,target.id,{kind:'delete'},'delete',prepare);
  assert.equal(deletion.state,'accepted');
  assert.deepEqual(calls.map(c => c.jid),[lid,lid]);
  const sentEdit = calls[0]?.content;const sentDelete = calls[1]?.content;
  assert.ok(sentEdit && 'edit' in sentEdit && sentDelete && 'delete' in sentDelete);
  assert.equal(sentEdit.edit?.id,'target');assert.equal(sentDelete.delete.remoteJid,lid);
  assert.equal(f.cache.getRecentMessage(chat,'target'),undefined);
  assert.equal(await f.config.getMessage?.({remoteJid:chat,id:'target',fromMe:true}),undefined);
  const sent = await f.adapter.dispatch(f.flow.manualSend(chat,{kind:'text',text:'New message',reason:'Send'},'new').id);
  const local = f.store.eventMessages('a',chat,sent.transportId ?? '')[0];assert.ok(local);
  assert.equal((await f.flow.mutateOwnerMessage(chat,local.id,{kind:'edit',text:'No echo needed'},'local-edit',prepare)).state,'accepted');
});

test('history contacts with both identity fields and pre-alias LID names resolve without leaking opted-out saved names', async t => {
  const f = await fixture(t);
  f.flow.setContactNames({requestId:'on',expectedRevision:0,enabled:true});
  await f.upsert([{...raw('unresolved',lid),pushName:'Native push'}],'append');
  f.ev.emit('contacts.upsert',[{id:lid,name:'Saved on LID'},{id:foreign,name:'No conversation'}]);await f.wait();
  assert.equal(f.flow.conversation(lid).name,'Unknown contact');
  f.ev.emit('messaging-history.set',{contacts:[{id:lid,lid,phoneNumber:chat}],messages:[]});await f.wait();
  assert.equal(f.store.waCanonical('a',lid),chat);assert.equal(f.flow.conversation(chat).name,'Saved on LID');
  assert.deepEqual(f.store.contactNames('a',lid),[]);
  assert.equal(f.store.conversation('a',foreign),undefined);
  f.flow.setContactNames({requestId:'off',expectedRevision:1,enabled:false});
  assert.equal(f.flow.conversation(chat).name,'Native push');
  await f.upsert([{...raw('older'),pushName:'Old history name'}],'append');
  assert.equal(f.flow.conversation(chat).name,'Native push');
  assert.equal(f.store.contactNames('a',chat).some(row => row.source === 'wa_saved'),false);
});

test('Baileys patch acks top-level status stanzas, drains multi-batch offline queues, and diagnostics label them safely', async t => {
  const f = await fixture(t);
  const warn = t.mock.method(console,'warn',() => {});
  const logger = f.config.logger;
  assert.ok(logger);
  logger.warn('Buffer timeout reached, auto-flushing');
  logger.warn({ error: new Error('WebSocket Error: 15556667777') }, 'failed to request offline batch');
  assert.deepEqual(warn.mock.calls.map(call => call.arguments), [
    ['WhatsApp protocol.', { message: 'Buffer timeout reached, auto-flushing' }],
    ['WhatsApp protocol.', { message: 'failed to request offline batch', error: { name: 'Error', code: null, message: 'WebSocket error' } }],
  ]);
  const { readFileSync } = await import('node:fs');
  const { createRequire } = await import('node:module');
  const req = createRequire(import.meta.url);
  const baileysRoot = req.resolve('@whiskeysockets/baileys').replace(/\/lib\/index\.js$/, '');
  const socketSrc = readFileSync(`${baileysRoot}/lib/Socket/socket.js`, 'utf8');
  const recvSrc = readFileSync(`${baileysRoot}/lib/Socket/messages-recv.js`, 'utf8');
  assert.match(socketSrc, /const requestOfflineBatch = async/);
  assert.match(socketSrc, /offlineStanzas >= 100/);
  assert.match(socketSrc, /offlineDone = true/);
  assert.match(recvSrc, /ws\.on\('CB:status'/);
  assert.match(recvSrc, /\['status', handleStatus\]/);
});
