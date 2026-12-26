import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/store.ts';
import { chat, message } from './fixtures.ts';

const input={clientRequestId:'manual',start:100,end:200};
const phone='123@s.whatsapp.net',lid='345@lid',missing='678@lid';
function fixture() {
  const s=new SqliteStore();
  s.saveConversation(chat(phone));s.saveConversation({...chat(lid),kind:'unknown'});
  s.saveWaAlias('a',lid,phone);s.saveWaAlias('a',missing,phone);
  return s;
}
const reply=(id:string,occurredAt:number)=>({...message(id,phone),occurredAt,direction:'outbound' as const,authorship:'unknown' as const});

test('window is half-open, uses the server clock and stays within the account and read transaction',t=>{
  const s=fixture();t.after(()=>s.close());
  s.saveConversation({...chat('other'),accountId:'b'});s.saveMessage({...message('foreign','other'),accountId:'b'});
  s.saveMessage({...message('before',phone),occurredAt:99});s.saveMessage(message('start',lid));
  s.saveMessage({...message('end',phone),occurredAt:200});
  const changes=()=>s['db'].prepare('SELECT total_changes() AS n').get()?.n;
  const before=changes();
  for (const method of ['historyRead','historyGroup','historyPage','contextMessages','outgoingReceipt'] as const)
    t.mock.method(s,method,()=>assert.fail(method));
  for(let i=0;i<2;i++)assert.deepEqual(s.catchUp('a',input,300),{start:100,end:200,asOf:300,partial:false,incompleteHistory:true,
    excludedActivity:0,items:[{conversationId:phone,messageId:'start',occurredAt:100,reason:'no_later_reply_found'}]});
  for (const lookbackHours of [5,24,168,720] as const) {
    const asOf=100+lookbackHours*3600000;
    const result=s.catchUp('a',{clientRequestId:'r',lookbackHours},asOf);
    assert.equal(result.start,100);assert.equal(result.end,asOf);assert.equal(result.items[0]?.messageId,'end');
  }
  assert.equal(changes(),before);
  for(const [start,end] of [[100,100],[100,99],[-1,1],[1.1,2],[0,2592000001],[0,Number.MAX_SAFE_INTEGER+1]] as const)
    assert.throws(()=>s.catchUp('a',{...input,start,end},Number.MAX_SAFE_INTEGER),{code:'invalid_review_input',status:422});
  assert.throws(()=>s.catchUp('a',input,199),{code:'invalid_review_input',status:422});
  t.mock.method(s['db'],'prepare',()=>{throw new Error('storage error');});
  assert.throws(()=>s.catchUp('a',input,300),{code:'review_unavailable',status:503});
});

test('latest retained inbound wins across aliases, later substantive activity through asOf suppresses it',t=>{
  const s=fixture();t.after(()=>s.close());
  s.saveMessage(message('first',lid));s.saveMessage(reply('earlier',110));
  const last={...message('latest',lid),occurredAt:199,source:'backfill' as const,reaction:'👍'};
  s.saveMessage(last);s.saveMessage({...last,id:'copy',conversationId:phone,source:'replay'});
  s.saveMessage({...reply('reaction',210),text:'',reaction:'👍'});
  s.saveMessage({...reply('media',301),text:'',authorship:'assistant_written',media:{kind:'image',description:'file',access:'available',fixture:null,expiresAt:null,viewOnce:false}});
  assert.deepEqual(s.catchUp('a',input,300).items.map(i=>i.messageId),['latest']);
  assert.equal(s.catchUp('a',input,301).items.length,0);
  s.saveMessage(reply('external',250));assert.equal(s.catchUp('a',input,250).items.length,0);
  s.saveMessage(reply('tie',199));const result=s.catchUp('a',input,200);
  assert.equal(result.partial,true);assert.equal(result.items.length,0);
});

test('strictest alias policy counts distinct window events without reading copies or raw evidence',t=>{
  const s=fixture();t.after(()=>s.close());
  s.saveConversation({...chat(lid),kind:'unknown',mode:'never_reply'});
  s.saveConversation({...chat('private'),excluded:true});
  s.saveMessage(message('secret',phone));s.saveMessage({...message('duplicate',lid),transportId:'secret'});
  s.saveMessage(message('another','private'));s.saveMessage(reply('outside',200));
  const db=s['db'],prepare=db.prepare.bind(db);
  t.mock.method(db,'prepare',(sql:string)=>{
    assert.doesNotMatch(sql,/message_transport_id|FROM wa_messages|SELECT payload FROM messages/i);
    return prepare(sql);
  });
  assert.deepEqual(s.catchUp('a',input,300),{start:100,end:200,asOf:300,incompleteHistory:true,partial:false,excludedActivity:2,items:[]});
});

test('restricted, ambiguous and conflicting evidence fails closed, including later replies and raw-only aliases',t=>{
  const s=fixture();t.after(()=>s.close());
  s.saveMessage(message('good',lid));s.saveMessage(reply('later',250));
  s.saveWaMessage('a',missing,'later',JSON.stringify({historySearchRestricted:true}));
  const restricted=s.catchUp('a',input,300);assert.equal(restricted.partial,true);assert.deepEqual(restricted.items,[]);
  s.saveMessage({...message('conflict',phone),transportId:'good',text:'different'});
  const conflict=s.catchUp('a',input,200);assert.equal(conflict.partial,true);assert.deepEqual(conflict.items,[]);
  for (const [id,patch] of Object.entries({partial:{contentState:'partial'},unknown:{source:'unknown'},status:{statusReply:true},deleted:{deleted:true}} as const)) {
    s.saveConversation(chat(id));s.saveMessage({...message(id,id),...patch});
  }
  for (const [i,flags] of [{historyViewOnce:true},{historyExpiresAt:99999},{historySearchRestricted:true},{protobuf:'unknown'}].entries()) {
    const id='raw'+i;s.saveConversation(chat(id));s.saveMessage(message(id,id));s.saveWaMessage('a',id,id,JSON.stringify(flags));
  }
  assert.deepEqual(s.catchUp('a',input,200).items,[]);
});

test('mapped evidence, unresolved identities and oversized alias groups cannot expose source IDs',t=>{
  const s=fixture();t.after(()=>s.close());
  s.saveConversation(chat('222@lid'));s.saveMessage(message('unresolved','222@lid'));
  s.saveMessage({...message('replay',phone),source:'replay'});
  assert.deepEqual(s.catchUp('a',input,300).items.map(i=>i.messageId),['replay']);
  s.saveWaMessage('a',missing,'replay',JSON.stringify({historySearchRestricted:true}));
  assert.deepEqual(s.catchUp('a',input,300).items,[]);
  s.saveMessage({...message('recent',phone),occurredAt:180});
  for(let i=0;i<6;i++)s.saveWaAlias('a',`${800+i}@lid`,phone);
  const result=s.catchUp('a',input,300);assert.equal(result.partial,true);assert.deepEqual(result.items,[]);
});

test('indexed seeks bound dense windows and later evidence independently; ties use stable display order',t=>{
  const s=fixture();t.after(()=>s.close());const db=s['db'];
  const insert=db.prepare('INSERT INTO messages(id,account_id,conversation_id,payload) VALUES(?,?,?,?)');
  s.saveMessage(message('anchor',phone));
  for(let i=0;i<501;i++) {
    const m={...message('dense'+i,phone),occurredAt:250};insert.run(m.id,'a',phone,JSON.stringify(m));
  }
  for(let i=0;i<21;i++) {
    const id='chat'+String(i).padStart(2,'0');s.saveConversation(chat(id));s.saveMessage({...message(id,id),occurredAt:500});
  }
  const prepare=db.prepare.bind(db),plans=new Set<string>();
  t.mock.method(db,'prepare',(sql:string)=>{
    if(sql.includes('FROM messages INDEXED BY') && sql.includes('ORDER BY')) {
      const details=prepare('EXPLAIN QUERY PLAN '+sql).all(...Array(sql.split('?').length-1).fill(null));
      assert.equal(details.length,1);plans.add(String(details[0]?.detail));
    }
    return prepare(sql);
  });
  const result=s.catchUp('a',input,300);assert.equal(result.partial,true);assert.deepEqual(result.items,[]);
  assert.equal(s.catchUp('a',input,200).partial,false);
  s.saveConversation({...chat(phone),excluded:true});
  const dense=s.catchUp('a',{...input,start:250,end:300},300);assert.equal(dense.excludedActivity,500);assert.equal(dense.partial,true);
  const tied=s.catchUp('a',{...input,start:500,end:501},501);assert.equal(tied.items.length,20);assert.equal(tied.partial,true);
  assert.equal(tied.items[0]?.messageId,'chat20');assert.equal(tied.items.at(-1)?.messageId,'chat01');
  for (const index of ['message_paging','message_search_time']) assert.ok([...plans].some(p=>p.includes(index) && p.includes('<expr>>? AND <expr><?')),[...plans].join('\n'));
});
