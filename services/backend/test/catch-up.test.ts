import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '@replybot/core';
import { SessionDiscovery } from '@replybot/core/api';
import { chat, message } from '../../../packages/core/test/fixtures.ts';
import { makeOwnerConfig, publicOrigin } from '../src/owner-auth.ts';
import { ProfileRegistry } from '../src/profiles.ts';
import { createApp } from '../src/server.ts';

const profileScope={profileId:'synthetic',accountId:'a',revision:4};
const options={accountId:'a',token:'test-owner',profileScope,seed:false};
const headers={authorization:'Bearer test-owner','x-otherme-profile':'synthetic','x-otherme-revision':'4'};
const payload={clientRequestId:'manual',lookbackHours:5};
const request={method:'POST',url:'/v1/reviews',headers,payload} as const;
const asOf=18_000_100;

test('catch-up is opt-in and reads only the active account without writes or external calls',async t=>{
  const store=new SqliteStore();
  const model=t.mock.fn(async()=>assert.fail('unexpected model request'));
  const push=t.mock.fn(async()=>assert.fail('unexpected notification'));
  const app=createApp({...options,store,now:()=>asOf,remoteModel:{generate:model},pushSender:push});
  t.after(()=>app.close());
  for(const query of ['catchUp=1','capabilities=1','capabilities=1&messageSearch=1','capabilities=1&catchUp=1']) {
    const response=await app.inject({url:'/v1/session?'+query,headers});
    const capabilities=SessionDiscovery.parse(response.json()).capabilities;
    assert.equal(capabilities?.catchUp,query==='capabilities=1&catchUp=1'?true:undefined);
    assert.equal(capabilities?.messageSearch,query.includes('messageSearch')?true:undefined);
  }
  store.saveConversation({...chat(),name:'Synthetic name'});
  store.saveMessage(message());
  store.saveConversation({...chat('excluded'),excluded:true});
  store.saveMessage(message('hidden','excluded'));
  store.saveConversation({...chat('foreign'),accountId:'b'});
  store.saveMessage({...message('other','foreign'),accountId:'b'});
  const changes=()=>store['db'].prepare('SELECT total_changes() AS n').get()?.n;
  const before=changes();
  for(const body of [payload,{clientRequestId:'manual',start:100,end:asOf}]) {
    const response=await app.inject({...request,payload:body});
    assert.equal(response.statusCode,200);
    assert.equal(response.headers['cache-control'],'no-store');
    assert.equal(response.headers['x-content-type-options'],'nosniff');
    assert.equal(response.headers['x-otherme-profile'],'synthetic');
    assert.equal(response.headers['x-otherme-revision'],'4');
    assert.deepEqual(response.json(),{start:100,end:asOf,asOf,incompleteHistory:true,partial:false,excludedActivity:1,
      items:[{conversationId:'c1',messageId:'m1',occurredAt:100,reason:'no_later_reply_found'}]});
  }
  assert.equal(changes(),before);
  assert.equal(model.mock.callCount(),0);
  assert.equal(push.mock.callCount(),0);
});

test('reviews enforce private authentication, scope and strict input, and hide storage errors',async t=>{
  const store=new SqliteStore();
  const app=createApp({...options,store,now:()=>asOf});
  t.after(()=>app.close());
  assert.equal((await app.inject({...request,headers:{}})).statusCode,401);
  assert.equal((await app.inject({...request,headers:{authorization:headers.authorization}})).statusCode,426);
  assert.equal((await app.inject({...request,headers:{...headers,'x-otherme-revision':'3'}})).statusCode,409);
  for(const body of ['{','x'.repeat(16385),{...payload,accountId:'b'},{...payload,lookbackHours:6},
    {...payload,clientRequestId:''},{clientRequestId:'r',start:100,end:asOf+1}]) {
    const response=await app.inject({...request,headers:{...headers,'content-type':'application/json'},payload:body});
    assert.equal(response.statusCode,422);
    assert.deepEqual(response.json(),{error:'invalid_review_input'});
  }
  store['db'].exec('DROP INDEX message_search_time');
  const failed=await app.inject(request);
  assert.equal(failed.statusCode,503);
  assert.deepEqual(failed.json(),{error:'review_unavailable'});
});

test('reviews recheck public authentication and active profile after body parsing',async t=>{
  let at=asOf, transitioning=false,revision=4;
  const registry=new ProfileRegistry('unused');
  t.mock.method(registry,'blocked',()=>transitioning);
  t.mock.method(registry,'scope',()=>({...profileScope,revision}));
  const credentials={email:'owner@example.test',password:'fake test password only'};
  const publicOwner=await makeOwnerConfig(credentials.email,credentials.password);
  const store=new SqliteStore();
  const read=t.mock.method(store,'catchUp');
  const app=createApp({...options,store,profiles:{registry},publicOwner,now:()=>at});
  t.after(()=>app.close());
  let change=()=>{};
  app.addHook('preValidation',async req=>{if(req.url===request.url) change();});
  const proxy={host:new URL(publicOrigin).host,'x-otherme-public-ip':'192.0.2.1'};
  const login=await app.inject({method:'POST',url:'/v1/auth/login',headers:proxy,payload:{...credentials,device:'browser'}});
  assert.equal(login.statusCode,200);
  const publicRequest={...request,headers:{...headers,...proxy,authorization:`Bearer ${login.json().token}`}};
  assert.equal((await app.inject(publicRequest)).statusCode,200);
  change=()=>{at+=12*60*60_000;};
  assert.equal((await app.inject(publicRequest)).statusCode,401);
  change=()=>{transitioning=true;};
  const blocked=await app.inject(request);
  assert.equal(blocked.statusCode,409);
  assert.deepEqual(blocked.json(),{error:'profile_transition_in_progress'});
  transitioning=false;
  change=()=>{revision++;};
  const stale=await app.inject(request);
  assert.equal(stale.statusCode,409);
  assert.deepEqual(stale.json(),{error:'profile_scope_changed'});
  assert.equal(read.mock.callCount(),1);
});
