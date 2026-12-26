const test=require('node:test');
const assert=require('node:assert/strict');
const {load,nodes,deferred}=require('./render-harness.cjs');
const {lifecycleHooks}=require('./lifecycle-harness.cjs');
const {core}=require('./profile-fixture.cjs');

const source={conversationId:'group',memberId:'member',messageId:'m',sourceEpoch:2,sourceVersion:'v'};
const hit={...source,occurredAt:123,direction:'outbound',authorship:'assistant_written',snippet:'<b>Synthetic .*%</b>'};
const result={hits:[hit],nextCursor:null,partial:false};
const message={id:'m',accountId:'account',conversationId:'member',text:'Synthetic .*%',media:null,reaction:null,
  direction:hit.direction,authorship:hit.authorship,occurredAt:hit.occurredAt};
const fresh={conversationId:'group',sourceEpoch:2,unavailableSourceIds:[],messages:[message]};
const tick=()=>new Promise(resolve=>setImmediate(resolve));
function fixture(conversationId,web) {
  const hooks=lifecycleHooks(),reads=[],opens=[],delivered=[];
  const call=list=>(input,signal)=>{
    const task=deferred();list.push({...task,input:{...input},signal});return task.promise;
  };
  const group={id:'group',memberIds:['group','member'],revision:4,sourceEpoch:2,aiBlocked:true};
  const app={sessionKey:'one',acceptedScope:{accountId:'account'},palette:{},foreground:true,
    snapshot:{accountId:'account',conversations:[{id:'group',name:'Synthetic chat'}],historyGroups:[group]},
    client:{assertActive(){if(app.revoked)throw new Error('revoked');},searchMessages:call(reads),openSearchSource:call(opens)}};
  const props={conversationId,onClose:()=>props.closed=true,onOpen:(...args)=>delivered.push(args),positioning:false,openError:false};
  const {MessageSearch}=load('components/message-search.tsx',{
    react:hooks.react,'react-native':{Text:'Text',TextInput:'Input',Pressable:'Pressable',Modal:'Modal',ScrollView:'Scroll',View:'View',KeyboardAvoidingView:'Keyboard'},
    'react-native-safe-area-context':{useSafeAreaInsets:()=>({top:0,bottom:0})},'@replybot/core/api':core,
    '../lib/app-state':{useApp:()=>app},'../lib/theme':{fonts:{}},'../lib/responsive':{useWideLayout:()=>true},
    '../lib/foreground':web ? load('lib/foreground.web.ts',{react:hooks.react},web) : {useForeground:()=>app.foreground,isForeground:()=>app.foreground},'./ui':{Button:'Button'},
  },{AbortController});
  const render=()=>nodes(hooks.commit(()=>MessageSearch(props)));
  const find=(type,label)=>render().find(n=>n.type===type && (!label || n.props.label===label))?.props;
  const text=()=>render().filter(n=>n.type==='Text').flatMap(n=>n.props.children).join(' ');
  const submit=()=>{find('Input').onChangeText('  SyNthetic .*%  ');find('Input').onSubmitEditing();};
  const show=async()=>{submit();reads.at(-1).resolve(result);await tick();};
  return {app,group,props,reads,opens,delivered,find,text,submit,show,render,unmount:hooks.unmount};
}

test('manual inbox search preserves literals, direction and all authors, including an AI-excluded chat',async()=>{
  const f=fixture();
  assert.ok(f.find('Input').autoFocus);
  f.find('Input').onChangeText('  SyNthetic .*%  ');
  assert.equal(f.reads.length,0);
  f.find('Button','Search').onPress();
  assert.deepEqual(f.reads[0].input,{query:'SyNthetic .*%'});
  const authors=['contact_written','owner_written','assistant_written','owner_edited_assistant','unknown'];
  f.reads[0].resolve({...result,hits:authors.map((authorship,i)=>({...hit,authorship,messageId:String(i),direction:i?'outbound':'inbound'}))});
  await tick();
  for(const copy of ['Incoming','Outgoing','Contact','You','AI','AI draft you edited','Unknown author','Synthetic chat',hit.snippet])assert.ok(f.text().includes(copy),copy);
  assert.equal(f.opens.length,0);assert.equal(f.delivered.length,0);
});

test('chat search advances sparse pages explicitly, retries the cursor and keeps incomplete coverage visible',async()=>{
  const f=fixture('group');f.submit();
  f.reads[0].resolve({hits:[],nextCursor:'opaque',partial:true});await tick();
  assert.match(f.text(),/No matches in this batch/);assert.equal(f.reads.length,1);
  f.find('Button','Search older messages').onPress();
  f.reads[1].reject(new Error('private echo'));await tick();
  assert.doesNotMatch(f.text(),/private echo/);
  f.find('Button','Retry').onPress();
  for(const read of f.reads.slice(1))assert.deepEqual(read.input,{query:'SyNthetic .*%',conversationId:'group',cursor:'opaque'});
  f.reads[2].resolve(result);await tick();
  assert.match(f.text(),/could not be searched/);assert.ok(f.text().includes(hit.snippet));
  assert.equal(f.find('Button','Search older messages'),undefined);
});

test('a stale cursor discards old snippets and retries from the start',async()=>{
  const f=fixture();f.submit();f.reads[0].resolve({...result,nextCursor:'old'});await tick();
  f.find('Button','Search older messages').onPress();
  f.reads[1].reject(Object.assign(new Error('private echo'),{code:'invalid_search_cursor'}));await tick();
  assert.ok(!f.text().includes(hit.snippet));f.find('Button','Retry').onPress();
  assert.deepEqual(f.reads[2].input,f.reads[0].input);
});

test('Open sends identity only, waits for a verified window and stays covered while positioning',async()=>{
  const f=fixture();await f.show();
  const button=f.find('Pressable');assert.match(button.accessibilityLabel,/Open message in Synthetic chat/);
  button.onPress();button.onPress();
  assert.equal(f.opens.length,1);assert.deepEqual(f.opens[0].input,source);assert.equal(f.delivered.length,0);
  f.opens[0].resolve(fresh);await tick();
  assert.equal(f.delivered.length,1);assert.deepEqual({...f.delivered[0][0]},source);assert.equal(f.delivered[0][1],fresh);
  f.props.positioning=true;f.find('Pressable').onPress();assert.equal(f.opens.length,1);assert.ok(f.find('Modal').visible);
  f.props.positioning=false;f.props.openError=true;assert.match(f.text(),/unavailable/);assert.ok(!f.text().includes(hit.snippet));
});

test('a reaction attached to a verified text match does not prevent opening the original',async()=>{
  const f=fixture();await f.show();f.find('Pressable').onPress();
  f.opens[0].resolve({...fresh,messages:[{...message,reaction:'👍'}]});await tick();
  assert.equal(f.delivered.length,1);
});

test('missing, conflicting, deleted, mismatched and rejected sources never open a nearby message',async()=>{
  const f=fixture();
  for(const page of [{...fresh,messages:[{...message,id:'nearby'}]},{...fresh,unavailableSourceIds:['m']},
    {...fresh,messages:[{...message,deleted:true}]},{...fresh,sourceEpoch:3},null]){
    await f.show();f.find('Pressable').onPress();
    if(page)f.opens.at(-1).resolve(page);else f.opens.at(-1).reject(new Error('private echo'));
    await tick();assert.match(f.text(),/unavailable/);assert.doesNotMatch(f.text(),/private echo/);assert.equal(f.delivered.length,0);
  }
});

test('edits supersede late search results and invalid input never starts a read',async()=>{
  const f=fixture();f.submit();f.find('Input').onChangeText('x'.repeat(129));f.find('Input').onSubmitEditing();
  assert.equal(f.reads.length,1);assert.ok(f.reads[0].signal.aborted);
  f.submit();f.reads[1].resolve({...result,hits:[]});await tick();f.reads[0].resolve(result);await tick();
  assert.match(f.text(),/No matches/);assert.equal(f.find('Pressable'),undefined);
});

test('revocation after resolution prevents displaying or opening a result',async()=>{
  for(const opening of [false,true]){
    const f=fixture();
    if(opening){await f.show();f.find('Pressable').onPress();f.opens[0].resolve(fresh);}
    else {f.submit();f.reads[0].resolve(result);}
    f.app.revoked=true;await tick();
    assert.equal(f.delivered.length,0);assert.equal(f.find('Input').value,'');assert.ok(!f.text().includes(hit.snippet));
  }
});

test('hidden then visible before render clears the query and aborts a pending open',async()=>{
  const document=Object.assign(new EventTarget(),{visibilityState:'visible',hasFocus:()=>true});
  const f=fixture(undefined,{document,window:new EventTarget()});await f.show();f.find('Pressable').onPress();
  for(const state of ['hidden','visible']){
    document.visibilityState=state;document.dispatchEvent(new Event('visibilitychange'));
  }
  assert.ok(f.opens[0].signal.aborted);f.opens[0].resolve(fresh);await tick();
  assert.equal(f.delivered.length,0);assert.equal(f.find('Input').value,'');assert.ok(!f.text().includes(hit.snippet));
  f.unmount();
});

test('a chat discovered during a search is validated against the latest committed groups',async()=>{
  const f=fixture();f.submit();
  f.app.snapshot.historyGroups=[f.group,{...f.group,id:'new',memberIds:['new']}];f.render();
  f.reads[0].resolve({...result,hits:[hit,{...hit,conversationId:'new',memberId:'new',messageId:'other',snippet:'New chat'}]});await tick();
  assert.ok(f.text().includes(hit.snippet));assert.match(f.text(),/New chat/);
});

test('ordinary polling keeps hits, but authoritative source changes cancel pending reads',async()=>{
  const f=fixture();await f.show();f.app.snapshot.historyGroups=[{...f.group,revision:5}];
  assert.ok(f.text().includes(hit.snippet));f.find('Pressable').onPress();
  f.app.snapshot.historyGroups=[{...f.group,sourceEpoch:3}];assert.match(f.text(),/unavailable/);
  assert.ok(f.opens[0].signal.aborted);f.opens[0].resolve(fresh);await tick();assert.equal(f.delivered.length,0);
  f.submit();f.app.snapshot.historyGroups=[];f.render();assert.ok(f.reads[1].signal.aborted);
});

for(const [reason,change] of Object.entries({
  profile:f=>f.app.sessionKey='two',chat:f=>f.props.conversationId='group',background:f=>f.app.foreground=false,
  close:f=>f.find('Button','Close').onPress(),escape:f=>f.find('Modal').onRequestClose(),edit:f=>f.find('Input').onChangeText('new'),unmount:f=>f.unmount(),
}))test(`${reason} discards a pending source read even when the client ignores cancellation`,async()=>{
  const f=fixture();await f.show();f.find('Pressable').onPress();change(f);
  if(reason!=='unmount'){
    assert.ok(!f.text().includes(hit.snippet));
    if(reason!=='edit')assert.ok(!f.find('Input')?.value);
  }
  assert.ok(f.opens[0].signal.aborted);f.opens[0].resolve(fresh);await tick();assert.equal(f.delivered.length,0);
});
