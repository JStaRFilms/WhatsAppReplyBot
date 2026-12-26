const test = require('node:test');
const assert = require('node:assert/strict');
const {load,nodes,deferred} = require('./render-harness.cjs');
const {lifecycleHooks} = require('./lifecycle-harness.cjs');

const tick = ()=>new Promise(resolve=>setImmediate(resolve));
const {core,apiFixture}=require('./profile-fixture.cjs');
const api=apiFixture(()=>assert.fail('Unexpected network request'));
const {ApiError,UnconfirmedMutationError}=api;
const task = {id:'private-task',conversationId:'private-chat',memberId:'private-member',contactId:'private-contact',
  messageId:'private-message',revision:4,text:'Call the bakery',dueAt:100,completedAt:null};
function fixture(wide=false) {
  const h=lifecycleHooks(), reads=[], writes=[];
  const scope={accountId:'account',profileId:'profile',revision:1};
  const chat={id:task.conversationId,accountId:'account',contactId:task.contactId,kind:'direct',excluded:true,mode:'never_reply'};
  const group={id:chat.id,memberIds:[chat.id,task.memberId],sourceEpoch:3,aiBlocked:true};
  const app={sessionKey:'one',acceptedScope:scope,discovery:{scope,capabilities:{tasks:true}},palette:{},snapshotFresh:true,
    snapshot:{profileScope:scope,accountId:'account',conversations:[chat,{...chat,id:task.memberId,kind:'unknown'}],historyGroups:[group]},
    client:{assertActive(){if(app.revoked)throw new Error('revoked');},
      listTasks(input,signal){const d=deferred();reads.push({...d,input:{...input},signal});return d.promise;},
      mutateTask(input){const d=deferred();writes.push({...d,input});return d.promise;}}};
  const document=Object.assign(new EventTarget(),{visibilityState:'visible',hasFocus:()=>true});
  let id=0;
  const shared={
    'react-native':{Text:'Text',TextInput:'TextInput',View:'View',Modal:'Modal',ScrollView:'Scroll'},
    './ui':{Button:'Button'},'../lib/app-state':{useApp:()=>app},'../lib/api':api,
    '../lib/theme':{fonts:{}},'../lib/uuid':{randomUUID:()=>`uuid-${++id}`},'../lib/task-time':load('lib/task-time.ts'),
  };
  const {OwnerTasks}=load('components/owner-tasks.tsx',{
    ...shared,react:h.react,
    'expo-router':{useFocusEffect:fn=>h.react.useEffect(()=>{app.blur=fn();return app.blur;},[fn])},
    'react-native-safe-area-context':{useSafeAreaInsets:()=>({top:0,bottom:0})},'./task-editor':{TaskEditor:'Editor'},
    '../lib/responsive':{useWideLayout:()=>wide},
    '../lib/foreground':load('lib/foreground.web.ts',{react:h.react},{document,window:new EventTarget()}),
  },{AbortController});
  let child;
  function render(){
    const tree=nodes(h.commit(OwnerTasks));
    const editor=tree.find(n=>n.type==='Editor');
    if(!editor){child?.unmount();child=null;return tree;}
    if(!child){
      child=lifecycleHooks();
      child.Editor=load('components/task-editor.tsx',{...shared,react:child.react,'@replybot/core/api':core}).TaskEditor;
    }
    return tree.concat(nodes(child.commit(()=>child.Editor(editor.props))));
  }
  const text=()=>render().filter(n=>n.type==='Text').flatMap(n=>n.props.children).join('');
  const button=label=>render().find(n=>n.type==='Button' && n.props.label===label)?.props;
  const press=label=>button(label).onPress();
  async function resolve(items=[task],extra={}) {
    const read=reads.at(-1);
    read.resolve({items,group:read.input.group,asOf:100,nextCursor:null,...extra});await tick();
  }
  return {app,chat,group,document,reads,writes,render,text,button,press,resolve,unmount:()=>{child?.unmount();h.unmount();}};
}

for(const wide of [false,true]) test(`Tasks on ${wide?'desktop':'mobile'} require capability and an explicit open, not AI access`,async()=>{
  const f=fixture(wide);
  f.app.discovery.capabilities={};assert.equal(f.button('Tasks'),undefined);
  f.app.discovery.capabilities.tasks=true;assert.ok(f.button('Tasks'));assert.equal(f.reads.length,0);
  f.press('Tasks');assert.match(f.text(),/don't send alerts/);
  for(const [label,group,dueAt,completedAt] of [['Overdue','due',100,null],['Upcoming','upcoming',101,null],['Undated','undated',null,null],['Done','done',50,70]]) {
    f.press(label);assert.equal(f.button(label).selected,true);
    assert.deepEqual(f.reads.at(-1).input,{group});
    await f.resolve([{...task,dueAt,completedAt}],{nextCursor:'next'});
    assert.match(f.text(),/Call the bakery/);assert.match(f.text(),dueAt===null?/No deadline/:/UTC/);
    assert.doesNotMatch(f.text(),/private/);
    f.press('Load more');assert.deepEqual(f.reads.at(-1).input,{group,cursor:'next'});
    await f.resolve([{...task,id:'second',text:'Pick up cake',dueAt,completedAt}]);
    assert.match(f.text(),/bakery.*Pick up cake/);assert.equal(f.button('Load more'),undefined);
  }
  f.press('Refresh');await f.resolve([]);assert.match(f.text(),/No tasks here/);
  f.press('Refresh');f.reads.at(-1).reject(new Error('private echo'));await tick();
  assert.match(f.text(),/Could not load/);assert.doesNotMatch(f.text(),/private/);
  assert.equal(f.writes.length,0);
});

test('reject mismatched groups, identities, duplicate tasks and changed cursor boundaries',async()=>{
  const f=fixture();f.press('Tasks');
  for(const [item,extra] of [[task,{group:'done'}],[{...task,completedAt:1}],[{...task,contactId:'wrong'}],
    [{...task,memberId:'missing'}],[{...task,conversationId:task.memberId}]]) {
    await f.resolve([item],extra);assert.match(f.text(),/Could not load/);assert.doesNotMatch(f.text(),/bakery/);f.press('Refresh');
  }
  for(const [id,asOf] of [['other',101],[task.id,100]]) {
    await f.resolve([task],{nextCursor:'next'});f.press('Load more');await f.resolve([{...task,id}],{asOf});
    assert.match(f.text(),/Could not load/);assert.doesNotMatch(f.text(),/bakery/);f.press('Refresh');
  }
  const pending=f.reads.at(-1);f.press('Upcoming');assert.ok(pending.signal.aborted);
  await f.resolve([]);pending.resolve({group:'due',items:[task],asOf:100,nextCursor:null});await tick();
  assert.match(f.text(),/No tasks here/);assert.doesNotMatch(f.text(),/bakery/);
});

test('edit inside the same modal, refresh after save, and require confirmation to delete',async()=>{
  const f=fixture();f.press('Tasks');await f.resolve();f.press('Edit');
  assert.equal(f.render().find(n=>n.type==='TextInput').props.value,task.text);
  assert.equal(f.render().filter(n=>n.type==='Modal').length,1);
  f.press('Save task');const update=f.writes.shift();assert.equal(update.input.action,'update');
  update.resolve({});await tick();await f.resolve();f.press('Delete');assert.equal(f.writes.length,0);
  f.press('Cancel');await f.resolve();assert.equal(f.writes.length,0);
  f.press('Delete');f.press('Confirm delete');assert.equal(f.writes[0].input.action,'delete');
  f.writes[0].reject(new Error('private error'));await tick();assert.doesNotMatch(f.text(),/private|bakery/);
  assert.equal(f.button('Retry change'),undefined);assert.equal(f.writes.length,1);
});

async function openEditor(f,retry){
  f.press('Tasks');await f.resolve();f.press('Edit');
  if(retry){f.press('Save task');f.writes[0].reject(new UnconfirmedMutationError());await tick();}
  return f.button(retry?'Retry save':'Save task').onPress;
}

for(const wide of [false,true]) test(`Review clears erased edits and retries (wide=${wide})`,async()=>{
  for(const retry of [false,true])for(const reason of ['version','task_gone']){
    const f=fixture(wide),save=await openEditor(f,retry);
    assert.equal(f.render().find(n=>n.type==='TextInput').props.value,task.text);
    if(reason==='version')f.app.snapshot={...f.app.snapshot,taskErasureVersion:'changed'};
    else {save();f.writes.at(-1).reject(new ApiError('task_gone'));await tick();}
    assert.ok(!f.render().some(n=>n.type==='TextInput'));
    save();assert.equal(f.writes.length,Number(retry)+Number(reason==='task_gone'));
    assert.equal(f.reads.length,2);await f.resolve([]);assert.match(f.text(),/No tasks here/);
  }
});

test('erasure drops cached pages and late reads, then refreshes the same group once',async()=>{
  const f=fixture();f.press('Tasks');f.press('Done');
  const done={...task,completedAt:1};await f.resolve([done],{nextCursor:'more'});
  f.press('Load more');const late=f.reads.at(-1);
  f.app.snapshot={...f.app.snapshot,taskErasureVersion:'changed'};
  assert.doesNotMatch(f.text(),/bakery/);assert.ok(late.signal.aborted);
  assert.deepEqual(f.reads.at(-1).input,{group:'done'});
  await f.resolve([]);late.resolve({group:'done',items:[{...done,id:'late'}],asOf:100,nextCursor:null});await tick();
  f.app.snapshot={...f.app.snapshot};assert.match(f.text(),/No tasks here/);assert.equal(f.reads.length,4);
});

test('a delete snapshot before acknowledgement keeps Review open without a second refresh',async()=>{
  const f=fixture();f.press('Tasks');await f.resolve();f.press('Delete');f.press('Confirm delete');
  f.app.snapshot={...f.app.snapshot,taskErasureVersion:'deleted'};f.render();
  f.writes[0].resolve({});await tick();await f.resolve([]);
  assert.match(f.text(),/No tasks here/);assert.equal(f.reads.length,2);
});

for(const action of ['complete','reopen','delete']) test(`${action} retries only on request with the original frozen change`,async()=>{
  const f=fixture();f.press('Tasks');if(action==='reopen')f.press('Done');
  await f.resolve([{...task,completedAt:action==='reopen'?80:null}]);
  if(action==='delete')f.press('Delete');
  const run=f.button({complete:'Complete',reopen:'Reopen',delete:'Confirm delete'}[action]).onPress;
  run();run();assert.equal(f.writes.length,1);
  const {input}=f.writes[0];assert.ok(Object.isFrozen(input));
  assert.deepEqual({...input},{action,id:task.id,expectedRevision:4,requestId:'uuid-1'});
  f.writes[0].reject(new UnconfirmedMutationError('private echo'));await tick();
  assert.match(f.text(),/Could not confirm/);assert.doesNotMatch(f.text(),/private|bakery/);assert.equal(f.writes.length,1);
  const retry=f.button('Retry change').onPress;retry();retry();assert.equal(f.writes.length,2);assert.equal(f.writes[1].input,input);
  f.writes[1].resolve({});await tick();assert.deepEqual(f.reads.at(-1).input,{group:action==='reopen'?'done':'due'});
  await f.resolve([]);assert.match(f.text(),/No tasks here/);
});

test('Close blocks a queued retry before React unmounts the editor',async()=>{
  const f=fixture(),retry=await openEditor(f,true);
  f.press('Close');retry();assert.equal(f.writes.length,1);
});

for (const [reason,reset] of Object.entries({
  blur:f=>f.app.blur(),close:f=>f.press('Close'),session:f=>f.app.sessionKey='two',client:f=>f.app.client={...f.app.client},
  stale:f=>f.app.snapshotFresh=false,scope:f=>f.app.acceptedScope=null,capability:f=>f.app.discovery.capabilities={},
  contact:f=>f.app.snapshot={...f.app.snapshot,conversations:[{...f.chat,contactId:'changed'}]},
  source:f=>f.app.snapshot={...f.app.snapshot,historyGroups:[{...f.group,sourceEpoch:4}]},
  background:f=>{for(const state of ['hidden','visible']){f.document.visibilityState=state;f.document.dispatchEvent(new Event('visibilitychange'));}},
  unmount:f=>f.unmount(),
})) test(`${reason} discards pending pages, edits and late mutation results`,async()=>{
  for(const stage of ['read','edit','write']) {
    const f=fixture();f.press('Tasks');
    if(stage!=='read'){await f.resolve();f.press(stage==='edit'?'Edit':'Complete');}
    const save=stage==='edit' && f.button('Save task').onPress;
    reset(f);
    if(save && ['blur','close','background'].includes(reason)){save();assert.equal(f.writes.length,0);}
    if(reason!=='unmount')f.render();
    if(stage==='read'){assert.ok(f.reads[0].signal.aborted);await f.resolve();}
    if(stage==='write'){f.writes[0].resolve({});await tick();assert.equal(f.reads.length,1);}
    if(reason!=='unmount')assert.ok(!f.render().some(n=>['Modal','Editor'].includes(n.type)));
  }
});
