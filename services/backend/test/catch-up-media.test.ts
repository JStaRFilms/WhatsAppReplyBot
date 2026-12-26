import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteStore } from '@replybot/core';
import { proto } from '@whiskeysockets/baileys';
import { chat, message } from '../../../packages/core/test/fixtures.ts';
import { inspectHistoryRaw, normalizeWhatsApp } from '../src/whatsapp-normalize.ts';

const phone='123@s.whatsapp.net',lid='345@lid';
const key={remoteJid:phone,id:'reply',fromMe:true};
const audio={audioMessage:{ptt:true,seconds:2,mimetype:'audio/ogg'}};
const image={imageMessage:{caption:'reply caption',mimetype:'image/jpeg'}};
function encode(content:proto.IMessage,markers:Record<string,unknown>={},remote=key,messageTimestamp=2) {
  const bytes=proto.WebMessageInfo.encode({key:remote,messageTimestamp,message:content}).finish();
  return JSON.stringify({protobuf:Buffer.from(bytes).toString('base64'),...markers});
}
function fixture(content:proto.IMessage) {
  const store=new SqliteStore();
  store.inspectHistoryRaw=inspectHistoryRaw;
  store.saveConversation(chat(phone));store.saveWaAlias('a',lid,phone);
  store.saveMessage({...message('question',phone),occurredAt:1000});
  const reply=normalizeWhatsApp({key,messageTimestamp:2,message:content},'a',phone,'live');
  assert.ok(reply);store.saveMessage(reply);
  return {store,save:(payload:string,id=phone)=>store.saveWaMessage('a',id,key.id,payload),
    review:(end=3000)=>store.catchUp('a',{clientRequestId:'manual',start:500,end},3000)};
}

for (const [kind,content] of Object.entries({audio,image})) test(`${kind} replies count as activity but never searchable text`,t=>{
  const {store,save,review}=fixture(content);t.after(()=>store.close());
  const payload=encode(content);
  assert.equal(inspectHistoryRaw(payload).searchRestricted,true);
  for(const end of [3000,1500]) {
    save(payload);
    const result=review(end);
    assert.deepEqual(result.items,[]);assert.equal(result.partial,false);
    assert.deepEqual(store.searchMessages('a',{query:'caption'}).hits,[]);
  }
});

for(const timestamp of [1,3]) test(`raw alias time ${timestamp} compares with WhatsApp time, not local send time`,t=>{
  const {store,save,review}=fixture(audio);t.after(()=>store.close());
  save(encode(audio,{},key,3));
  save(encode(audio,{},{...key,remoteJid:lid},timestamp),lid);
  const result=review();assert.deepEqual(result.items,[]);assert.equal(result.partial,timestamp!==3);
});

test('restricted, mixed and mismatched raw media cannot verify a reply through an alias',()=>{
  for(const payload of [
    '{}',encode(audio),encode({conversation:'reply caption'}),encode({...image,conversation:'mixed'}),
    encode({imageMessage:{caption:'different'}}),
    encode({imageMessage:{...image.imageMessage,viewOnce:true}}),encode({ephemeralMessage:{message:image}}),
    encode({...image,messageContextInfo:{messageAddOnDurationInSecs:10}}),
    encode({imageMessage:{...image.imageMessage,contextInfo:{remoteJid:'status@broadcast'}}}),
    encode({...image,messageContextInfo:{messageAssociation:{parentMessageKey:{remoteJid:'status@broadcast'}}}}),
    encode(image,{}, {...key,fromMe:false}),encode(image,{}, {...key,id:'different'}),
    encode(image,{}, {...key,remoteJid:'987@s.whatsapp.net'}),JSON.stringify({protobuf:'!!!'}),
    ...[{historySearchRestricted:true},{historyConflict:true},{historyViewOnce:true},{historyExpiresAt:9000},
      {historyViewOnce:'false'},{deleted:true}].map(marker=>encode(image,marker)),
  ]) {
    const {store,save,review}=fixture(image);
    try {
      save(encode(image));save(payload,lid);
      const result=review();assert.deepEqual(result.items,[]);assert.equal(result.partial,true,payload);
    } finally {store.close();}
  }
});

test('a restrictive replay stays blocked after another ordinary save',t=>{
  const {store,save,review}=fixture(audio);t.after(()=>store.close());
  save(encode(audio));
  save(encode({audioMessage:{...audio.audioMessage,contextInfo:{disappearingMode:{}}}}));
  save(encode(audio));
  const result=review();assert.deepEqual(result.items,[]);assert.equal(result.partial,true);
});
