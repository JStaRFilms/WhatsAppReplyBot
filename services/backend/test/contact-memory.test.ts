import test from 'node:test';
import assert from 'node:assert/strict';
import { historyDigest, SqliteStore } from '@replybot/core';
import { ContactMemories } from '@replybot/core/api';
import { chat, message } from '../../../packages/core/test/fixtures.ts';
import { createApp } from '../src/server.ts';

test('owner memory routes validate scope, consent, evidence and revision before publishing',async () => {
  const store = new SqliteStore();
  store.saveConversation(chat());
  store.saveMessage(message());
  store.saveConversation({...chat('foreign'),accountId:'b'});
  const app = createApp({store,accountId:'a',token:'synthetic-token',now:() => 100,seed:false});
  const headers = {authorization:'Bearer synthetic-token'};
  const url = '/v1/conversations/c1/memories';
  const post = (payload:object) => app.inject({method:'POST',url,headers,payload});
  const consent = {action:'consent',consent:true,expectedRevision:0,requestId:'enable'};
  const proposal = {action:'propose',kind:'fact',sourceIds:['m1'],sourceVersions:[historyDigest(['m1','hello',null])],text:'Has a dog',expectedRevision:1,requestId:'fact'};
  try {
    assert.equal((await app.inject({url})).statusCode,401);
    assert.equal((await app.inject({url,method:'POST',payload:consent})).statusCode,401);
    assert.equal((await post(consent)).statusCode,403);
    store.saveModelConsent('a',true);
    assert.equal((await app.inject({url:'/v1/conversations/foreign/memories',headers})).statusCode,404);
    assert.equal((await post({...proposal,expectedRevision:0})).statusCode,403);
    const extended=url+'?replyConsent=1';
    const enable={...consent,action:'reply_consent',requestId:'replies'};
    assert.equal((await app.inject({url:extended,method:'POST',headers,payload:enable})).statusCode,403);
    assert.equal((await post(consent)).statusCode,200);
    assert.equal((await app.inject({url:extended,headers})).json().replyConsent,false);
    for (const invalid of [{status:'confirmed'},{accountId:'b'},{sourceVersions:undefined},{sourceVersions:[]},{sourceVersions:['bad']},{sourceIds:['m1','m2']},{sourceIds:[]},{sourceIds:['m1','m1']},{text:' '},{text:'x'.repeat(501)}]) {
      assert.equal((await post({...proposal,...invalid})).statusCode,422);
    }
    store.saveMessage({...message(),text:'Edited',editedAt:101});
    const stale=await post(proposal);
    assert.equal(stale.statusCode,409);
    assert.deepEqual(stale.json(),{error:'memory_source_changed'});
    proposal.sourceVersions=[historyDigest(['m1','Edited',101])];
    const result = ContactMemories.parse((await post(proposal)).json());
    const [item] = result.memories;
    assert.ok(item);
    assert.equal(item.status,'proposed');
    const confirmation = {action:'confirm',id:item.id,requestId:'yes',expectedRevision:1};
    assert.equal((await post(confirmation)).statusCode,409);
    assert.equal((await post({...confirmation,expectedRevision:2})).statusCode,200);
    const inspected = await app.inject({url,headers});
    assert.equal(inspected.headers['cache-control'],'no-store');
    assert.deepEqual(ContactMemories.parse(inspected.json()).memories,[{...item,status:'confirmed'}]);
    const resultWithPermission=await app.inject({url:extended,method:'POST',headers,payload:{...enable,expectedRevision:3}});
    assert.equal(resultWithPermission.json().replyConsent,true);
    assert.equal((await app.inject({url:extended,headers})).json().replyConsent,true);
    ContactMemories.parse((await app.inject({url,headers})).json());
    for (const paused of [{...chat(),control:'manual' as const},{...chat(),hours:{timezone:'UTC',start:8,end:17}}]) {
      store.saveConversation(paused);
      const snapshot=(await app.inject({url:'/v1/snapshot',headers})).json();
      assert.equal(snapshot.historyGroups.find((group:{id:string})=>group.id==='c1').aiBlocked,true);
      assert.equal(snapshot.conversations.find((c:{id:string})=>c.id==='c1').excluded,false);
      assert.equal((await app.inject({url,headers})).json().memories.length,1);
    }
    store.saveModelConsent('a',false);
    assert.equal((await post(proposal)).statusCode,403);
    store.saveModelConsent('a',true);
    assert.deepEqual((await app.inject({url,headers})).json(),{revision:5,consent:false,memories:[]});
    assert.equal((await app.inject({url:extended,headers})).json().replyConsent,false);
  } finally { await app.close(); }
});
