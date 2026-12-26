const test=require('node:test');
const assert=require('node:assert/strict');
const {core,scope,descriptor,json,apiFixture}=require('./profile-fixture.cjs');
const base='http://synthetic.local';
const active=scope('test',7);
const source={conversationId:'canonical',memberId:'physical',messageId:'sent',sourceEpoch:2,sourceVersion:'opaque'};
const hit={...source,occurredAt:123,direction:'outbound',authorship:'assistant_written',snippet:'synthetic match'};
const page={hits:[hit],nextCursor:'more',partial:false};
const history={conversationId:'canonical',messages:[],unavailableSourceIds:[],revision:3,sourceEpoch:2,
  beforeCursor:null,afterCursor:null,hasOlder:false,hasNewer:false,latestMessageId:null};

test('search contracts count Unicode points, reject extra fields and separate coverage from paging',()=>{
  const query='😀'.repeat(128);
  assert.equal(core.MessageSearchInput.parse({query:` ${query} `}).query,query);
  for(const input of [{query:' '},{query:query+'a'},{query:'a\0'},{query:'\ud800'},{query,cursor:''},
    {query,cursor:'a'.repeat(2049)},{query,conversationId:''},{query,requestId:'id'}]){
    assert.equal(core.MessageSearchInput.safeParse(input).success,false);
  }
  assert.equal(core.MessageSearchSource.safeParse(hit).success,false);
  assert.equal(core.MessageSearchSource.safeParse({...source,sourceEpoch:-1}).success,false);
  assert.equal(core.MessageSearchHit.safeParse({...hit,snippet:'😀'.repeat(240)}).success,true);
  assert.equal(core.MessageSearchHit.safeParse({...hit,snippet:'😀'.repeat(241)}).success,false);
  assert.equal(core.MessageSearchPage.safeParse({...page,hits:Array(20).fill(hit),partial:true,nextCursor:null}).success,true);
  assert.equal(core.MessageSearchPage.safeParse({...page,hits:Array(21).fill(hit)}).success,false);
});

test('session opts into message search without relaxing strict discovery',async()=>{
  const api=apiFixture(async url=>{
    const params=new URL(url).searchParams;
    return json({...descriptor(active),capabilities:{messageSearch:params.get('capabilities')==='1' && params.get('messageSearch')==='1'}});
  });
  assert.equal((await new api.ApiClient(base,'token').session()).capabilities.messageSearch,true);
  assert.equal(core.SessionDiscovery.safeParse({...descriptor(active),capabilities:{unexpected:true}}).success,false);
});

for(const [method,path,input,result] of [
  ['searchMessages','/v1/message-search',{query:' synthetic term ',conversationId:'canonical',cursor:'opaque'},page],
  ['openSearchSource','/v1/message-search/open',source,history],
]){
  test(`${method} sends only scoped JSON and rejects a different profile`,async()=>{
    const calls=[];
    const api=apiFixture(async(url,init)=>{
      calls.push({url,...init});
      return json(result,200,{'X-Otherme-Profile':calls.length===1?'test':'different','X-Otherme-Revision':'7'});
    });
    await assert.rejects(new api.ApiClient(base,'token')[method](input),/active account/);
    const client=new api.ApiClient(base,'token',active);
    const reply=await client[method](input);
    assert.deepEqual(JSON.parse(JSON.stringify(reply)),result);
    assert.equal(calls.length,1);
    const call=calls[0];
    assert.equal(call.url,base+path);
    assert.equal(call.method,'POST');
    assert.equal(call.headers['X-Otherme-Profile'],'test');
    assert.equal(call.headers['X-Otherme-Revision'],'7');
    assert.equal(call.headers['Content-Type'],'application/json');
    assert.deepEqual(JSON.parse(call.body),input.query?{...input,query:input.query.trim()}:input);
    await assert.rejects(client[method](input),{code:'profile_scope_changed'});
    await assert.rejects(client[method](input),/Connection changed/);
    assert.equal(calls.length,2);
  });

  test(`${method} cancels as a read even if fetch ignores the signal`,async()=>{
    const calls=[];
    const api=apiFixture((_url,init)=>{calls.push(init);return new Promise(()=>{});});
    const client=new api.ApiClient(base,'token',active);
    const controller=new AbortController();
    const pending=client[method](input,controller.signal);
    controller.abort();
    await assert.rejects(pending,api.ReadError);
    await assert.rejects(client[method](input,controller.signal),api.ReadError);
    const refresh=client[method](input);
    client.abortReads();
    await assert.rejects(refresh,api.ReadError);
    const final=client[method](input);
    client.revoke();
    await assert.rejects(final,/Connection changed/);
    assert.equal(calls.length,3);
    assert.ok(calls.every(call=>call.signal.aborted));
  });

  test(`${method} hides invalid input, server echoes and malformed responses`,async()=>{
    const secret='synthetic confidential';
    const responses=[json({error:secret},400),json({...result,[secret]:true}),json({error:'search_source_changed'},409)];
    const api=apiFixture(async()=>responses.shift());
    const client=new api.ApiClient(base,'token',active);
    await assert.rejects(client[method]({...input,[secret]:true}),{code:'invalid_search_input'});
    await assert.rejects(client[method](input),{code:'search_unavailable'});
    await assert.rejects(client[method](input),error=>error instanceof api.ReadError && !error.message.includes(secret));
    await assert.rejects(client[method](input),{code:'search_source_changed'});
  });
}
