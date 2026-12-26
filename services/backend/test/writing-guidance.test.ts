import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '@replybot/core';
import { SessionDiscovery, WritingGuidance } from '@replybot/core/api';
import { chat } from '../../../packages/core/test/fixtures.ts';
import { createApp } from '../src/server.ts';

test('session includes writing guidance only for clients that explicitly request it',async()=>{
  const store=new SqliteStore();
  const app=createApp({store,accountId:'a',token:'synthetic-token',seed:false});
  const headers={authorization:'Bearer synthetic-token'};
  const session=async(query:string)=>SessionDiscovery.parse((await app.inject({url:'/v1/session?'+query,headers})).json());
  try {
    assert.equal((await session('writingGuidance=1')).capabilities,undefined);
    const legacy='capabilities=1&historyMedia=1&continuity=1';
    const old=(await session(legacy)).capabilities;
    assert.equal(old?.writingGuidance,undefined);
    assert.deepEqual((await session(legacy+'&writingGuidance=0')).capabilities,old);
    assert.deepEqual((await session(legacy+'&writingGuidance=1')).capabilities,{...old,writingGuidance:true});
  } finally {await app.close();}
});

test('guidance requires current owner scope and direct chat consent, but not active hours or assistant control', async()=>{
  const store = new SqliteStore();
  store.saveConversation({...chat(),control:'manual',hours:{timezone:'UTC',start:8,end:17}});
  store.saveConversation({...chat('foreign'),accountId:'b'});
  store.saveConversation({...chat('group'),kind:'group'});
  const profileScope={accountId:'a',profileId:'original',revision:2};
  const app=createApp({store,accountId:'a',token:'synthetic-token',now:()=>100,seed:false,profileScope});
  const headers={authorization:'Bearer synthetic-token','x-otherme-profile':'original','x-otherme-revision':'2'};
  const url='/v1/conversations/c1/writing-guidance?contactId=c1';
  const input={text:'Private synthetic guidance',expectedRevision:0,replyEnabled:true,requestId:'save'};
  const post=(payload:object)=>app.inject({method:'POST',url,headers,payload});
  try {
    assert.equal((await app.inject({url})).statusCode,401);
    assert.equal((await app.inject({url,method:'POST',payload:input})).statusCode,401);
    assert.equal((await app.inject({url,headers:{...headers,'x-otherme-revision':'1'}})).statusCode,409);
    assert.equal((await post(input)).statusCode,403);
    store.saveModelConsent('a',true);
    for (const [id,status] of [['foreign',404],['group',403]] as const) {
      const target=url.replace('c1',id);
      assert.equal((await app.inject({url:target,headers})).statusCode,status);
      assert.equal((await app.inject({url:target,headers,method:'POST',payload:input})).statusCode,status);
    }
    const initial=await app.inject({url,headers});
    assert.equal(initial.headers['cache-control'],'no-store');
    assert.deepEqual(initial.json(),{text:'',revision:0,replyEnabled:false});
    for (const invalid of [{text:'  '},{text:'a'.repeat(1001)},{text:'😀'.repeat(501)},{text:'\u0000'},
      {replyEnabled:undefined},{expectedRevision:-1},{revision:0},{requestId:''},{accountId:'b'}]) {
      assert.equal((await post({...input,...invalid})).statusCode,422);
    }
    const saved=WritingGuidance.parse((await post(input)).json());
    assert.deepEqual(saved,{text:input.text,revision:1,replyEnabled:true});
    assert.equal((await post({...input,text:'Changed'})).statusCode,409);
    assert.equal((await post({...input,requestId:'late'})).statusCode,409);
    const snapshot=await app.inject({url:'/v1/snapshot',headers});
    assert.equal(snapshot.statusCode,200);
    assert.ok(!snapshot.body.includes(input.text));
    const boundary={...input,requestId:'next',text:'é'.repeat(1000),expectedRevision:1,replyEnabled:false};
    const current=WritingGuidance.parse((await post(boundary)).json());
    assert.deepEqual((await post(input)).json(),current);
    assert.deepEqual((await app.inject({url,headers})).json(),current);
    store.saveConversation({...chat(),contactId:'replacement'});
    const fresh=await app.inject({url:url.replace('=c1','=replacement'),headers});
    assert.equal(fresh.statusCode,200);
    assert.equal((await app.inject({url,headers})).statusCode,409);
    assert.equal((await post(input)).statusCode,409);
    assert.equal((await post({...input,expectedRevision:fresh.json().revision,requestId:'wrong-contact'})).statusCode,409);
    assert.equal((await app.inject({url:url.slice(0,url.indexOf('?')),headers})).statusCode,422);
    assert.equal(store.guidance.inspect('a','c1').text,'');
  } finally { await app.close(); }
});
