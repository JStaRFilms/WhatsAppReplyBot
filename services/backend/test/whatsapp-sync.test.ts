import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setImmediate } from 'node:timers/promises';
import makeWASocket, { DisconnectReason, MessageRetryManager, proto, type WAMessage } from '@whiskeysockets/baileys';
import pino from 'pino';
import { SqliteStore, Workflow, type Message } from '@replybot/core';
import { WhatsAppAdapter } from '../src/whatsapp.ts';

const chat = '15550000001@s.whatsapp.net';
const owner = '15550000999@s.whatsapp.net';
const lid = '123@lid';
const foreign = '15550000002@s.whatsapp.net';
const protocol = proto.Message.ProtocolMessage.Type;
const now = 100_000;
const raw = (id: string, remoteJid = chat, fromMe = false, seconds = now / 1000): WAMessage => ({
  key:{id,remoteJid,fromMe},messageTimestamp:seconds,message:{conversation:'Original '+id},
});
type Config = Parameters<typeof makeWASocket>[0];
type Send = ReturnType<typeof makeWASocket>['sendMessage'];
async function fixture(t: TestContext, sendMessage?: Send) {
  const auth = mkdtempSync(join(tmpdir(),'otherme-sync-'));
  writeFileSync(join(auth,'owner-identity.json'),JSON.stringify({owner}));
  const store = new SqliteStore();
  const flow = new Workflow(store,'a',() => now);
  const incoming: Message[] = [];
  const adapter = new WhatsAppAdapter(flow,auth,async message => {incoming.push(message);},undefined,() => now,true);
  const sockets: {ev:EventEmitter;config:Config;cache:MessageRetryManager}[] = [];
  Object.defineProperties(adapter,{
    loadAuth:{value:async () => ({state:{creds:{me:{id:owner}},keys:{}},saveCreds:async () => {}})},
    makeSocket:{value:(config: Config) => {
      const ev = new EventEmitter();
      const cache = new MessageRetryManager(pino({level:'silent'}),config.maxMsgRetryCount ?? 0);
      sockets.push({ev,config,cache});
      return {ev,user:{id:owner},messageRetryManager:cache,end:() => cache.clear(),sendMessage};
    }},
  });
  t.after(async () => {await adapter.stop();for (const s of sockets) s.cache.clear();store.close();rmSync(auth,{recursive:true,force:true});});
  await adapter.start();
  const first = sockets[0];assert.ok(first);
  const wait = () => adapter['events'];
  const upsert = async (messages: WAMessage[], type = 'notify', requestId?: string) => {
    first.ev.emit('messages.upsert',{messages,type,requestId});await wait();
  };
  first.ev.emit('connection.update',{connection:'open'});
  return {store,flow,adapter,incoming,sockets,upsert,wait,...first};
}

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
