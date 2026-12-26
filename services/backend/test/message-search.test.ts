import test from 'node:test';
import assert from 'node:assert/strict';
import { proto } from '@whiskeysockets/baileys';
import { SqliteStore } from '@replybot/core';
import { HistoryPage, MessageSearchPage, SessionDiscovery } from '@replybot/core/api';
import { createApp } from '../src/server.ts';

const profileScope={profileId:'synthetic',accountId:'test',revision:4};
const headers={authorization:'Bearer test-owner','x-otherme-profile':'synthetic','x-otherme-revision':'4'};
const url='/v1/message-search';

test('search is opt-in, owner and profile scoped, read only and independent of model access',async t=>{
  const store=new SqliteStore();let calls=0;
  const app=createApp({store,token:'test-owner',profileScope,accountId:'test',seed:false,
    remoteModel:{generate:async()=>{calls++;throw new Error('unexpected model request');}}});
  t.after(()=>app.close());
  store.saveConversation({id:'c',accountId:'test',contactId:'c',name:'Test',kind:'direct',mode:'never_reply',excluded:true,
    control:'manual',workflowVersion:1,policyVersion:1,lastHumanActivityAt:0,hours:null});
  const message={id:'m',accountId:'test',conversationId:'c',transportId:'m',direction:'inbound',authorship:'contact_written',text:'Synthetic term',
    occurredAt:1000,source:'live',quotedMessageId:null,statusReply:false,statusContext:null,media:null,reaction:null} as const;
  store.saveMessage(message);
  const changes=()=>store['db'].prepare('SELECT total_changes() AS n').get()?.n;
  const before=changes();
  for(const query of ['messageSearch=1','capabilities=1','capabilities=1&messageSearch=1']) {
    const response=await app.inject({url:'/v1/session?'+query,headers});
    assert.equal(SessionDiscovery.parse(response.json()).capabilities?.messageSearch,query.includes('&')?true:undefined);
  }
  for(const path of [url,url+'/open']) {
    const request={method:'POST',url:path,payload:{query:'term'}} as const;
    assert.equal((await app.inject(request)).statusCode,401);
    assert.equal((await app.inject({...request,headers:{authorization:headers.authorization}})).statusCode,426);
    assert.equal((await app.inject({...request,headers:{...headers,'x-otherme-revision':'3'}})).statusCode,409);
  }
  const post=(payload:object,path=url)=>app.inject({method:'POST',url:path,headers,payload});
  for(const input of [{query:' '},{query:'😀'.repeat(129)},{query:'term',accountId:'other'}])
    assert.deepEqual((await post(input)).json(),{error:'invalid_search_input'});
  assert.deepEqual((await post({query:'term',cursor:'tampered'})).json(),{error:'invalid_search_cursor'});
  const response=await post({query:'TERM'});assert.equal(response.headers['cache-control'],'no-store');
  const hit=MessageSearchPage.parse(response.json()).hits[0];assert.ok(hit);
  const {conversationId,memberId,messageId,sourceEpoch,sourceVersion}=hit;
  const source={conversationId,memberId,messageId,sourceEpoch,sourceVersion};
  assert.deepEqual(HistoryPage.parse((await post(source,url+'/open')).json()).messages,[message]);
  assert.equal(changes(),before);assert.equal(calls,0);
  store.saveMessage({...message,text:'updated'});
  const stale=await post(source,url+'/open');assert.equal(stale.statusCode,409);assert.deepEqual(stale.json(),{error:'search_source_changed'});
  store.saveMessage(message);
  const raw=(duration?:number)=>JSON.stringify({protobuf:Buffer.from(proto.WebMessageInfo.encode({
    key:{id:'m',remoteJid:'15550000001:4@c.us'},messageTimestamp:1,
    message:{conversation:message.text,...(duration ? {messageContextInfo:{messageAddOnDurationInSecs:duration}} : {})},
  }).finish()).toString('base64')});
  store.saveWaMessage('test','c','m',raw());
  const ordinary=MessageSearchPage.parse((await post({query:'term',conversationId:'c'})).json()).hits[0];
  assert.ok(ordinary);
  const current={...source,sourceVersion:ordinary.sourceVersion,sourceEpoch:ordinary.sourceEpoch};
  assert.equal((await post(current,url+'/open')).statusCode,200);
  store.saveWaMessage('test','c','m',raw(10));
  assert.equal((await post(current,url+'/open')).statusCode,409);
  assert.deepEqual(MessageSearchPage.parse((await post({query:'term'})).json()).hits,[]);
});
