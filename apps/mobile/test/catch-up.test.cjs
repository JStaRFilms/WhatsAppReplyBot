const test = require('node:test');
const assert = require('node:assert/strict');
const {load,nodes,deferred} = require('./render-harness.cjs');
const {lifecycleHooks} = require('./lifecycle-harness.cjs');

const tick = ()=>new Promise(resolve=>setImmediate(resolve));
const item = {conversationId:'private-id',messageId:'private-message',occurredAt:123,reason:'no_later_reply_found'};
const digest = {start:0,end:86400000,asOf:86400000,partial:false,incompleteHistory:true,excludedActivity:3,items:[item]};
function fixture(wide=false) {
  const h = lifecycleHooks(), reads = [];
  const scope = {accountId:'account',profileId:'profile',revision:4};
  const chat = {id:item.conversationId,accountId:'account',contactId:'private-contact',kind:'direct',name:'Synthetic contact',
    mode:'draft_only',control:'manual',excluded:false,pause:{active:true},hours:{start:0,end:0}};
  const group = {id:chat.id,memberIds:[chat.id],sourceEpoch:1,aiBlocked:true};
  const app = {sessionKey:'one',acceptedScope:scope,discovery:{scope,capabilities:{catchUp:true}},palette:{},snapshotFresh:true,
    snapshot:{profileScope:scope,accountId:'account',conversations:[chat],historyGroups:[group],drafts:[]},
    client:{assertActive(){if(app.revoked)throw new Error('revoked');},catchUp(input,signal){
      const task=deferred();reads.push({...task,input:{...input},signal});return task.promise;
    }}};
  const document = Object.assign(new EventTarget(),{visibilityState:'visible',hasFocus:()=>true});
  const router = {useFocusEffect:fn=>h.react.useEffect(()=>{app.blur=fn();return app.blur;},[fn]),useRouter:()=>({})};
  const native = {Text:'Text',View:'View',Modal:'Modal',ScrollView:'Scroll',Pressable:'Pressable'};
  const modules = {'app-state':{useApp:()=>app},theme:{fonts:{}},responsive:{useWideLayout:()=>wide},uuid:{randomUUID:()=>`uuid-${reads.length}`}};
  const libs = prefix=>Object.fromEntries(Object.entries(modules).map(([name,value])=>[prefix+'/lib/'+name,value]));
  const shared = {react:h.react,'react-native':native,'expo-router':router};
  const {CatchUp} = load('components/catch-up.tsx',{...shared,...libs('..'),'./ui':{Button:'Button'},
    '../lib/api':{sameScope:(a,b)=>a===b},'react-native-safe-area-context':{useSafeAreaInsets:()=>({top:0,bottom:0})},
    '../lib/foreground':load('lib/foreground.web.ts',{react:h.react},{document,window:new EventTarget()}),
  },{AbortController});
  const render = ()=>nodes(h.commit(CatchUp));
  const button = label=>render().find(n=>n.type==='Button' && n.props.label===label)?.props;
  const text = ()=>render().filter(n=>n.type==='Text').flatMap(n=>n.props.children).join('');
  const run = ()=>button('Run catch up').onPress();
  const open = ()=>button('Catch up').onPress();
  const review = ()=>{
    const tree = lifecycleHooks();
    const Review = load('app/(tabs)/review.tsx',{...shared,react:tree.react,...libs('../..'),'../../components/ui':{Page:'Page'},
      '../../components/catch-up':{CatchUp},'../../components/owner-tasks':{OwnerTasks:'OwnerTasks'},'../../components/draft-card':{DraftCard:'DraftCard'},
      '../../components/avatar':{Avatar:'Avatar'},'../../lib/local-drafts':{useLocalDraftIds:()=>[]}}).default;
    return nodes(tree.commit(()=>{const root=Review();return wide ? root : root.type();}));
  };
  return {app,chat,group,document,reads,button,text,open,run,render,review,CatchUp,unmount:h.unmount};
}

for (const wide of [false,true]) test(`Review ${wide?'wide':'narrow'} offers Catch up without drafts and retains draft controls`,()=>{
  const f=fixture(wide);
  assert.ok(f.review().some(n=>n.type===f.CatchUp));
  assert.ok(f.review().some(n=>n.type==='OwnerTasks'));
  f.app.discovery.capabilities={};assert.equal(f.button('Catch up'),undefined);
  f.app.discovery.capabilities.catchUp=true;assert.ok(f.button('Catch up'));
  f.app.snapshot.drafts=[{id:'d',conversationId:f.chat.id,state:'stale'}];
  const tree=f.review();
  assert.ok(tree.some(n=>wide ? n.type==='Pressable' : n.props.action?.props.accessibilityLabel==='Clear all outdated drafts (1)'));
  if(!wide)assert.ok(tree.some(n=>n.type==='DraftCard'));
  assert.equal(f.reads.length,0);
});

test('only explicit runs send presets, duplicates are suppressed and late responses cannot replace a newer result',async()=>{
  const f=fixture();f.open();
  assert.match(f.text(),/History may be incomplete/);
  for(const [label,hours] of [['Last 5 hours',5],['Last 7 days',168],['Last 30 days',720],['Last 24 hours',24]]){
    const index=f.reads.length;f.button(label).onPress();assert.equal(f.button(label).selected,true);
    assert.equal(f.reads.length,index);
    if(index)assert.ok(f.reads[index-1].signal.aborted);
    const run=f.button('Run catch up').onPress;run();run();assert.equal(f.reads.length,index+1);
    assert.deepEqual(f.reads[index].input,{lookbackHours:hours,clientRequestId:`uuid-${index}`});
  }
  f.reads.at(-1).resolve({...digest,items:[],partial:true});await tick();
  f.reads[0].resolve(digest);await tick();
  assert.match(f.text(),/No matching chats/);assert.match(f.text(),/Partial results/);
  assert.match(f.text(),/Excluded activity: 3/);assert.match(f.text(),/History may be incomplete/);
  assert.doesNotMatch(f.text(),/Synthetic/);
});

test('manual or paused chats show only local dates, names and the recorded evidence, not IDs or links',async()=>{
  const f=fixture(true);f.open();f.run();f.reads[0].resolve(digest);await tick();
  for (const copy of ['Synthetic contact','No later reply found','History may be incomplete',...[digest.start,digest.end,item.occurredAt].map(t=>new Date(t).toLocaleString())])
    assert.ok(f.text().includes(copy),copy);
  assert.doesNotMatch(f.text(),/private|Partial results/);
  assert.ok(!f.render().some(n=>n.type==='Pressable'));
  f.app.snapshot={...f.app.snapshot,historyGroups:[{...f.group,revision:8,aiBlocked:false}]};assert.match(f.text(),/Synthetic/);
  f.app.snapshot={...f.app.snapshot,conversations:[{...f.chat,name:'Replacement'}]};assert.doesNotMatch(f.text(),/Synthetic|Replacement|Checked/);
});

test('a contact identified only by a phone number gets a neutral label',async()=>{
  const f=fixture();f.chat.nameSource='number';f.chat.name='15550001234';
  f.open();f.run();f.reads[0].resolve(digest);await tick();
  assert.match(f.text(),/Unnamed contact/);assert.doesNotMatch(f.text(),/15550001234|private/);
});

for (const wide of [false,true]) test(`Catch up masks legacy numeric identifiers in ${wide?'wide':'narrow'} Review`,async()=>{
  const f=fixture(wide);
  f.chat.name='15550001234';
  if(wide){
    f.chat.nameSource='legacy';
    f.chat.contactId='15550001234@s.whatsapp.net';
  } else {
    f.chat.id=f.group.id='15550001234@s.whatsapp.net';
    f.group.memberIds=[f.chat.id];
  }
  f.open();f.run();f.reads[0].resolve({...digest,items:[{...item,conversationId:f.chat.id}]});await tick();
  assert.doesNotMatch(f.text(),/15550001234/);
  assert.match(f.text(),/Unnamed contact/);
});

test('missing, excluded and never-reply members suppress results even when a stale server returns them',async()=>{
  for (const extra of [null,{excluded:true},{mode:'never_reply'}]) {
    const f=fixture();f.group.memberIds.push('alias');
    if(extra)f.app.snapshot.conversations.push({...f.chat,id:'alias',...extra});
    f.open();f.run();f.reads[0].resolve(digest);await tick();
    assert.doesNotMatch(f.text(),/Synthetic|private|No later reply found/);assert.match(f.text(),/Partial results/);
  }
});

test('errors do not echo private details and revocation immediately after resolution clears the dialog',async()=>{
  const f=fixture();f.open();f.run();f.reads[0].reject(new Error('private echo'));await tick();
  assert.match(f.text(),/Try again/);assert.doesNotMatch(f.text(),/private/);
  f.run();f.reads[1].resolve(digest);f.app.revoked=true;await tick();assert.equal(f.text(),'');
});

for (const [reason,change] of Object.entries({
  blur:f=>f.app.blur(),close:f=>f.button('Close').onPress(),session:f=>f.app.sessionKey='two',
  client:f=>f.app.client={...f.app.client},scope:f=>f.app.acceptedScope=null,capability:f=>f.app.discovery.capabilities={},
  exclusion:f=>f.app.snapshot={...f.app.snapshot,conversations:[{...f.chat,excluded:true}]},
  identity:f=>f.app.snapshot={...f.app.snapshot,historyGroups:[{...f.group,sourceEpoch:2}]},
  background:f=>{for(const state of ['hidden','visible']){f.document.visibilityState=state;f.document.dispatchEvent(new Event('visibilitychange'));}},
  unmount:f=>f.unmount(),
})) test(`${reason} cancels pending Catch up even when the response arrives late`,async()=>{
  const f=fixture();f.open();f.run();change(f);if(reason!=='unmount')f.render();
  assert.ok(f.reads[0].signal.aborted);f.reads[0].resolve(digest);await tick();
  if(reason!=='unmount')assert.doesNotMatch(f.text(),/Synthetic|Checked|Checking/);
});
