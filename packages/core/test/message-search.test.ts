import test from 'node:test';
import assert from 'node:assert/strict';
import { SqliteStore } from '../src/store.ts';
import { MessageSearchSource, type MessageSearchHit } from '../src/api.ts';
import { chat, message } from './fixtures.ts';

const phone='123@s.whatsapp.net',lid='345@lid',missing='678@lid';
function source(hit:MessageSearchHit|undefined) {
  assert.ok(hit);
  const {conversationId,memberId,messageId,sourceEpoch,sourceVersion}=hit;
  return MessageSearchSource.parse({conversationId,memberId,messageId,sourceEpoch,sourceVersion});
}
function fixture() {
  const s=new SqliteStore();
  s.saveConversation({...chat(phone),excluded:true});
  s.saveConversation({...chat(lid),kind:'unknown'});
  s.saveWaAlias('a',lid,phone);
  s.saveWaAlias('a',missing,phone);
  return s;
}

test('manual literal search preserves authorship, scopes verified aliases and opens the exact physical event without writes',t=>{
  const s=fixture();t.after(()=>s.close());
  const text='😀'.repeat(300)+'X.*[a]_%'+'😀'.repeat(300);
  const m={...message('first',lid),text,reaction:'👍',transportId:'same'};
  s.saveMessage(m);s.saveMessage({...m,id:'zz-copy',conversationId:phone});
  s.saveMessage({...message('sent',phone),text,direction:'outbound',authorship:'assistant_written'});
  s.saveConversation(chat());s.saveMessage({...message(),text,occurredAt:99});
  s.saveConversation({...chat('other'),accountId:'b'});s.saveMessage({...message('foreign','other'),text,accountId:'b'});
  const changes=()=>s['db'].prepare('SELECT total_changes() AS n').get()?.n;
  const before=changes();
  for (const method of ['historyRead','historyGroup','historyPage','contextMessages','outgoingReceipt'] as const)
    t.mock.method(s,method,()=>assert.fail(method));
  const query=' x.*[A]_% ';
  assert.deepEqual(s.searchMessages('a',{query}).hits.map(h=>h.messageId),['sent','first','m1']);
  assert.equal(s.searchMessages('a',{query:'👍'}).hits.length,0);
  const page=s.searchMessages('a',{query,conversationId:lid});
  assert.deepEqual(page.hits.map(h=>[h.messageId,h.authorship]),[['sent','assistant_written'],['first','contact_written']]);
  assert.equal(page.partial,false);assert.equal(page.nextCursor,null);
  for(const hit of page.hits){assert.equal([...hit.snippet].length,240);assert.ok(hit.snippet.includes('X.*[a]_%'));}
  const ref=source(page.hits[1]);assert.equal(ref.conversationId,phone);assert.equal(ref.memberId,lid);
  const opened=s.openSearchSource('a',ref);
  assert.deepEqual(opened.messages.map(m=>m.id),['first','sent']);assert.equal(opened.latestMessageId,'sent');
  for (const diff of [{sourceEpoch:1+ref.sourceEpoch},{memberId:phone},{messageId:'zz-copy'},{sourceVersion:'fake'},{conversationId:lid}])
    assert.throws(()=>s.openSearchSource('a',{...ref,...diff}),/search_source_changed/);
  assert.throws(()=>s.openSearchSource('b',ref),/search_source_changed/);
  assert.equal(changes(),before);
});

test('opening a match redacts neighbors restricted on a mapped alias without a chat',t=>{
  const s=fixture();t.after(()=>s.close());
  s.saveMessage({...message('anchor',phone),text:'needle'});
  for(const [id,marker] of Object.entries({removed:{deleted:true},expired:{historyExpiresAt:1},once:{historyViewOnce:true},conflict:{historyConflict:true}})){
    s.saveMessage({...message(id,phone),text:'redact '+id});
    s.saveWaMessage('a',missing,id,JSON.stringify(marker));
  }
  const ref=source(s.searchMessages('a',{query:'needle'}).hits[0]);
  const page=s.openSearchSource('a',ref);
  assert.equal(page.messages.length,5);
  assert.ok(!JSON.stringify(page).includes('redact '));
  assert.ok(page.unavailableSourceIds.includes('conflict'));
});

test('all mapped evidence, including aliases without a conversation, gates both reads',t=>{
  const s=fixture();t.after(()=>s.close());
  s.inspectHistoryRaw=payload=>{
    const flags:unknown=JSON.parse(payload);
    assert.ok(flags && typeof flags==='object');
    return {deleted:false,viewOnce:false,expiresAt:null,mediaIdentity:null,...flags};
  };
  const search=()=>s.searchMessages('a',{query:'hello'});
  for (const [i,restriction] of [{deleted:true},{conflict:true},{viewOnce:true},{expiresAt:0},{expiresAt:9e14},{unverifiedRaw:true},{searchRestricted:true}].entries()) {
    const id='r'+i;s.saveMessage(message(id,phone));const ref=source(search().hits[0]);
    s.saveWaMessage('a',i%2?lid:missing,id,JSON.stringify(restriction));
    assert.equal(search().hits.length,0);assert.throws(()=>s.openSearchSource('a',ref),/search_source_changed/);
  }
  s.saveWaMessage('a',missing,'r6','{}');
  assert.equal(search().hits.length,0,'a raw replacement must not erase a search restriction');
  s.saveMessage({...message('media',phone),media:{kind:'image',description:'hello',access:'available',fixture:null,viewOnce:false,expiresAt:null}});
  s.saveMessage({...message('partial',phone),contentState:'partial'});
  s.saveMessage({...message('status',phone),statusReply:true});s.saveMessage({...message('unknown',phone),source:'unknown'});
  s.saveMessage({...message('deleted',phone),deleted:true});s.saveMessage(message('conflict',phone));
  s.saveMessage({...message('different',lid),transportId:'conflict',text:'other'});
  assert.equal(search().hits.length,0);assert.equal(search().partial,true);
  s.saveMessage(message('good',phone));const ref=source(search().hits[0]);
  s.saveConversation({...chat(phone),excluded:true,contactId:'new'});
  assert.throws(()=>s.openSearchSource('a',ref),/search_source_changed/);
  const second=source(search().hits[0]);s.saveConversation({...chat(missing),kind:'unknown'});
  assert.throws(()=>s.openSearchSource('a',second),/search_source_changed/);
  for(let i=0;i<6;i++)s.saveWaAlias('a',`${800+i}@lid`,phone);
  assert.deepEqual(search(),{hits:[],nextCursor:null,partial:true});
});

test('sparse scans advance 500 rows across deep ties using separate indexed seeks; fences exclude backfills',t=>{
  const s=fixture();t.after(()=>s.close());const db=s['db'];
  const insert=db.prepare('INSERT INTO messages(id,account_id,conversation_id,payload) VALUES(?,?,?,?)');
  for(let i=0;i<1022;i++){
    const m=message(String(i).padStart(4,'0'),i%2?phone:lid);
    insert.run(m.id,'a',m.conversationId,JSON.stringify({...m,text:i<22?'target':'skip',occurredAt:i===0?90:100}));
  }
  const prepare=db.prepare.bind(db),plans=new Set<string>();
  t.mock.method(db,'prepare',(sql:string)=>{
    if(sql.includes('ORDER BY') && sql.includes('FROM messages INDEXED BY')) {
      const details=prepare('EXPLAIN QUERY PLAN '+sql).all(...Array(sql.split('?').length-1).fill(null));
      assert.equal(details.length,1);plans.add(String(details[0]?.detail));
    }
    return prepare(sql);
  });
  const query='target';
  for(const scope of [{},{conversationId:phone}]) {
    const first=s.searchMessages('a',{query,...scope});assert.ok(first.nextCursor);assert.equal(first.hits.length,0);assert.equal(first.partial,false);
    const next=s.searchMessages('a',{query,...scope,cursor:first.nextCursor});assert.ok(next.nextCursor);assert.equal(next.hits.length,0);
    const page=s.searchMessages('a',{query,...scope,cursor:next.nextCursor});assert.equal(page.hits.length,20);assert.ok(page.nextCursor);
    if ('conversationId' in scope) s.saveMessage({...message('0001b',lid),text:query,source:'backfill'});
    const rest=s.searchMessages('a',{query,...scope,cursor:page.nextCursor});assert.equal(rest.nextCursor,null);
    assert.deepEqual(rest.hits.map(h=>h.messageId),['0001','0000']);
  }
  for(const index of ['message_paging','message_search_time']) {
    const details=[...plans].filter(plan=>plan.includes(index)).join('\n');
    t.diagnostic(details);assert.match(details,/<expr>=\? AND id<\?/);assert.match(details,/<expr><\?/);assert.doesNotMatch(details,/SCAN|TEMP/);
  }
});

test('cursors reject tampering, scope changes, edits, raw restrictions and duplicate additions',t=>{
  const s=fixture();t.after(()=>s.close());
  for(let i=0;i<25;i++)s.saveMessage(message('m'+i,phone));
  const query='hello';
  const continuation=()=>{const cursor=s.searchMessages('a',{query}).nextCursor;assert.ok(cursor);return cursor;};
  const cursor=continuation();
  const hit=source(s.searchMessages('a',{query}).hits[0]);
  const opened=s.openSearchSource('a',hit);assert.ok(opened.beforeCursor);
  assert.equal(opened.messages.length,25);
  assert.deepEqual(s.historyPage('a',phone,{before:opened.beforeCursor}).messages,[]);
  for(const diff of [{cursor:cursor+'A'},{query:'ell'},{conversationId:phone}])assert.throws(()=>s.searchMessages('a',{query,cursor,...diff}),/invalid_search_cursor/);
  assert.throws(()=>s.searchMessages('b',{query,cursor}),/invalid_search_cursor/);
  for(const change of [()=>s.saveMessage({...message('m0',phone),text:'edit'}),()=>s.saveWaMessage('a',missing,'m2','{"historyViewOnce":true}'),
    ()=>s.saveMessage({...message('copy',lid),transportId:'m3'}),()=>s.saveWaAlias('a','999@lid',phone)]) {
    const cursor=continuation();change();assert.throws(()=>s.searchMessages('a',{query,cursor}),/invalid_search_cursor/);
  }
});
