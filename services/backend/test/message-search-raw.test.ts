import assert from 'node:assert/strict';
import test from 'node:test';
import { proto, type WAMessage } from '@whiskeysockets/baileys';
import { inspectHistoryRaw } from '../src/whatsapp-normalize.ts';

const key = { id:'synthetic', remoteJid:'15550000001@s.whatsapp.net' };
const plain = { conversation:'owner search' };
function encode(message: proto.IMessage | null, overrides: Partial<WAMessage> = {}) {
  return Buffer.from(proto.WebMessageInfo.encode({key,messageTimestamp:100,message,...overrides}).finish()).toString('base64');
}
function inspect(protobuf: unknown) {
  return inspectHistoryRaw(JSON.stringify({protobuf}));
}

test('ordinary inbound and sent text remain searchable, including text with quote metadata', () => {
  assert.equal(inspect(encode(plain)).searchRestricted,false);
  assert.equal(inspect(encode({messageContextInfo:{},extendedTextMessage:{text:'reply',contextInfo:{
    expiration:0, stanzaId:'previous', quotedMessage:plain,
  }}},{key:{...key,fromMe:true}})).searchRestricted,false);
});

test('declared corrupt or incomplete protobuf fails closed without changing envelope-only evidence', () => {
  for (const payload of [null,42,'','!!!','/w==',encode(plain)+'!',encode(null),encode({}),encode({conversation:' '})]) {
    assert.equal(inspect(payload).searchRestricted,true);
  }
  assert.deepEqual(inspectHistoryRaw(JSON.stringify({historyConflict:true,deleted:true,historyViewOnce:true,historyExpiresAt:8})),
    {conflict:true,deleted:true,viewOnce:true,expiresAt:8,mediaIdentity:null});
});

test('disappearing text is restricted even without a calculable expiry', () => {
  const nested = {deviceSentMessage:{message:{ephemeralMessage:{message:plain}}}};
  const expiring = {extendedTextMessage:{text:'reply',contextInfo:{expiration:10}}};
  for (const message of [nested,expiring]) {
    const evidence = inspect(encode(message,{messageTimestamp:null}));
    assert.equal(evidence.searchRestricted,true);
    assert.equal(evidence.expiresAt,null);
    assert.equal(inspect(encode(message)).searchRestricted,true);
  }
  assert.equal(inspect(encode(expiring)).expiresAt,110000);
  assert.equal(inspect(encode(plain,{ephemeralDuration:10})).searchRestricted,true);
});

test('reject view-once, status, attachment, reaction, unsupported and mixed content', () => {
  for (const message of [
    {viewOnceMessageV2:{message:plain}}, {extendedTextMessage:{text:'once',viewOnce:true}},
    {extendedTextMessage:{text:'reply',contextInfo:{remoteJid:'status@broadcast'}}},
    {extendedTextMessage:{text:'reply',contextInfo:{statusSourceType:proto.ContextInfo.StatusSourceType.IMAGE}}},
    {imageMessage:{caption:'caption'}}, {documentMessage:{}}, {reactionMessage:{}}, {protocolMessage:{}},
    {contactMessage:{}}, {...plain,audioMessage:{}}, {...plain,extendedTextMessage:{text:'other'}},
  ]) assert.equal(inspect(encode(message)).searchRestricted,true);
  assert.equal(inspect(encode(plain,{key:{...key,remoteJid:'status@broadcast'}})).searchRestricted,true);
  assert.equal(inspect(encode({viewOnceMessage:{message:plain}})).viewOnce,true);
});
