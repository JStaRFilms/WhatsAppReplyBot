import assert from 'node:assert/strict';
import test from 'node:test';
import { SqliteStore, type Conversation, type Message } from '@replybot/core';
import { ContactInsights } from '@replybot/core/api';
import { createApp } from '../src/server.ts';

const phone='15550000001@s.whatsapp.net',lid='123@lid',accountId='a';
const month=Date.UTC(2026,1,1),today=Date.UTC(2026,1,3),now=today+100;
function chat(id:string,accountId='a'):Conversation {
  return {id,accountId,contactId:id,name:'Synthetic',kind:'direct',mode:null,excluded:false,control:'assistant_allowed',
    workflowVersion:1,policyVersion:1,lastHumanActivityAt:0,hours:null};
}
function message(transportId:string,occurredAt:number,options:Partial<Message>={}):Message {
  return {id:transportId,transportId,conversationId:phone,accountId,occurredAt,authorship:'contact_written',direction:'inbound',
    text:'Private',source:'live',quotedMessageId:null,statusReply:false,statusContext:null,media:null,reaction:null,...options};
}

test('insights enforce scope, resolve raw restrictions across aliases and report current UTC counts without writes',async t=>{
  const store=new SqliteStore();let clock=now;
  const app=createApp({store,token:'synthetic',accountId,seed:false,now:()=>clock,profileScope:{accountId,profileId:'original',revision:1}});
  t.after(()=>app.close());
  for (const c of [chat(phone),chat(lid),chat('other'),chat('foreign','b')]) store.saveConversation(c);
  store.saveWaAlias(accountId,lid,phone);
  store.saveWaAlias(accountId,'456@lid',phone); // Verified before any chat exists for this alias.
  const headers={authorization:'Bearer synthetic','x-otherme-profile':'original','x-otherme-revision':'1'};
  const url=`/v1/conversations/${lid}/insights`;
  assert.equal((await app.inject({url})).statusCode,401);
  assert.equal((await app.inject({url,headers:{...headers,'x-otherme-revision':'2'}})).statusCode,409);
  assert.equal((await app.inject({url:'/v1/conversations/foreign/insights',headers})).statusCode,404);
  const outgoing={direction:'outbound',authorship:'assistant_written'} as const;
  for (const m of [message('foreign-row',today,{conversationId:'foreign',accountId:'b'}),message('unrelated',today,{conversationId:'other'}),
    message('old',month-1,{authorship:'unknown'}),message('start',month,{...outgoing,authorship:'owner_written'}),
    message('edited',today-1,outgoing),message('edited',today-1,{...outgoing,editedAt:today,authorship:'owner_edited_assistant'}),
    message('echo',today,outgoing),message('contact',now,{conversationId:lid}),message('future',now+10),
    message('partial',today,{contentState:'partial'}),message('conflict',today),message('conflict',month,{id:'copy',conversationId:lid})]) store.saveMessage(m);
  const receipt={level:'read',observedAt:now,source:'wa_status'} as const;
  assert.ok(store.observeOutgoingReceipt(accountId,phone,'echo',receipt));
  store.saveMessage(message('echo',today,{...outgoing,id:'duplicate',conversationId:lid}));
  store.saveOutbox({id:'send',accountId,conversationId:phone,requestId:'request',workflowVersion:1,policyVersion:1,
    action:{kind:'text',text:'Private',reason:'test'},origin:'owner_manual',state:'unknown',quotedMessageId:null,
    components:[{id:'component',kind:'text',text:'Private',reaction:null,state:'unknown',transportId:'start'}],
    grantId:null,units:1,transportId:null,authoredAs:'owner_written',createdAt:month});
  assert.ok(store.observeOutgoingReceipt(accountId,phone,'start',receipt));
  for (const [id,evidence] of Object.entries({expired:{historyExpiresAt:now},hidden:{historyViewOnce:true},deleted:{deleted:true},bad:{historyConflict:true}})) {
    store.saveMessage(message(id,now));
    store.saveWaMessage(accountId,lid,id,JSON.stringify(evidence));
  }
  store.saveWaMessage(accountId,phone,'contact',JSON.stringify({historyExpiresAt:now+1}));
  const changes=store['db'].prepare('SELECT total_changes() AS n');
  const before=changes.get();
  const response=await app.inject({url,headers});
  assert.equal(response.statusCode,200);
  assert.equal(response.headers['cache-control'],'no-store');
  const result=ContactInsights.parse(response.json());
  assert.equal(result.coverage,'recorded');
  assert.equal(result.asOf,now);
  assert.deepEqual(result.recorded,{total:5,byDirection:{inbound:2,outbound:3},byAuthorship:{
    contact_written:1,unknown:1,owner_written:1,assistant_written:1,owner_edited_assistant:1}});
  assert.equal(result.month.total,4);
  assert.equal(result.today.total,2);
  assert.deepEqual(result.recent.map(r=>[r.occurredAt,r.receipt]),[[now,null],[today,null],[today-1,null],[month,'read'],[month-1,null]]);
  assert.deepEqual((await app.inject({url:`/v1/conversations/${phone}/insights`,headers})).json(),result);
  clock++;
  assert.equal(ContactInsights.parse((await app.inject({url,headers})).json()).today.total,1);
  assert.deepEqual(changes.get(),before);
  const send=store.outbox(accountId,'send');
  assert.ok(send && send.state==='unknown');
  for(let i=0;i<100;i++) store.saveOutbox({...send,id:`extra${i}`,requestId:`extra${i}`,
    components:send.components.map(part=>({...part,transportId:`extra${i}`}))});
  const capped=ContactInsights.parse((await app.inject({url,headers})).json());
  assert.equal(capped.recorded.total,4);
  assert.equal(capped.recent.find(r=>r.occurredAt===month)?.receipt,null);
});

test('an alias lookup reuses the canonical history group without enumerating members again',t=>{
  const store=new SqliteStore();t.after(()=>store.close());
  store.saveConversation(chat(phone));store.saveConversation(chat(lid));
  store.saveWaAlias(accountId,lid,phone);
  const read=store.historyRead(accountId);
  const group=store.historyGroup(accountId,phone,read);
  const enumerate=t.mock.method(read.aliasesByCanonical,'get');
  assert.equal(store.historyGroup(accountId,lid,read),group);
  assert.equal(enumerate.mock.callCount(),0);
});

test('physical row cap includes restricted rows and recent activity stays bounded',t=>{
  const store=new SqliteStore();t.after(()=>store.close());store.saveConversation(chat(phone));
  for(let i=0;i<500;i++) store.saveMessage(message(String(i),month+i));
  assert.equal(store.contactInsights(accountId,phone,now).coverage,'recorded');
  store.saveMessage(message('deleted',now,{deleted:true}));
  const result=store.contactInsights(accountId,phone,now);
  assert.equal(result.coverage,'partial');
  assert.equal(result.recorded.total,499);
  assert.deepEqual(result.recent.map(r=>r.occurredAt),Array.from({length:20},(_,i)=>month+499-i));
  for(let i=0;i<8;i++) {const id=`${i}@lid`;store.saveConversation(chat(id));store.saveWaAlias(accountId,id,phone);}
  const truncated=store.contactInsights(accountId,phone,now);
  assert.equal(truncated.coverage,'partial');
  assert.equal(truncated.recorded.total,0);
  assert.deepEqual(truncated.recent,[]);
});
