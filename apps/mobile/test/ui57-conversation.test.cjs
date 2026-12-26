const test=require('node:test');
const assert=require('node:assert/strict');
const {load,hooks,nodes,label,deferred}=require('./render-harness.cjs');
const {lifecycleHooks}=require('./lifecycle-harness.cjs');
const {createHash}=require('node:crypto');
const {core,contracts,apiFixture,scope}=require('./profile-fixture.cjs');
const {pendingModule,memoryStorage,outbox}=require('./pending-fixture.cjs');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const api=apiFixture(()=>assert.fail('No external transport'));
const {groupMessageReactions}=load('lib/message-reactions.ts');
const message=(id='source',extra={})=>({id,accountId:scope().accountId,conversationId:'chat',transportId:'wa-'+id,direction:'inbound',authorship:'contact_written',source:'live',occurredAt:100,text:'Synthetic source',quotedMessageId:null,statusReply:false,statusContext:null,media:null,reaction:null,...extra});
function fixture(rows=[message()],width=390){
  const activity={foreground:true,blur:undefined};
  const h=hooks(),read=deferred(),mutation=deferred(),calls=[],errors=[],storage=memoryStorage();let cached={messages:rows,hasNewer:false},serial=0;
  const client={baseUrl:'http://synthetic.invalid',scope:scope(),assertActive(){},request:async(path,schema,body)=>{calls.push({path,body});return schema.parse(await mutation.promise);}};
  const {PendingIntents,intentVisible}=pendingModule(api,storage),intents=new PendingIntents(client,scope(),1);
  const history={subscribe(){},get:()=>cached,load:()=>read.promise,latest:()=>{calls.push({path:'latest'});return read.promise;},newer:()=>{calls.push({path:'newer'});return read.promise;},cancelPageReads:()=>calls.push({path:'cancel'}),pin(){}};
  const scrolling={position:{following:false,offset:0,height:400,contentHeight:1000,editor:null},positioned:true,atBottom:false,showLatest:true,visibleIds:['source'],visibilityRevision:0,settled:true,
    scroll:{current:null},content:{current:null},editorSpace:0,latest:()=>{calls.push({path:'scroll-latest'});scrolling.position.following=true;},preserve:()=>calls.push({path:'preserve'}),restore:()=>calls.push({path:'restore'}),retainRows(){},hasCurrentGeometry:()=>true,isVisibilityCurrent:()=>true};
  const app={snapshot:{accountId:scope().accountId,conversations:[{id:'chat',accountId:scope().accountId,kind:'direct',mode:'draft_only',control:'manual',name:'Synthetic'}],lastMessages:[rows.at(-1)],historyVersions:{chat:1},drafts:[],outbox:[]},palette:{},history,intents,client,status:'online',discovery:{capabilities:{historyPaging:true}},composer:async()=>{},reportError:error=>errors.push(error),mediaCache:{setViewerOpen(){},revalidate:async()=>{}},clock:{now:()=>Date.now()}};
  const sourceHooks=lifecycleHooks(),editorHooks=lifecycleHooks();
  const {TaskEditor}=load('components/task-editor.tsx',{
    react:editorHooks.react,'react-native':{Text:'text',TextInput:'input',View:'view'},'./ui':{Button:'button'},
    '../lib/app-state':{useApp:()=>app},'../lib/api':api,'@replybot/core/api':core,'../lib/theme':{fonts:{}},
    '../lib/uuid':{randomUUID:()=>`task-${++serial}`},'../lib/task-time':load('lib/task-time.ts'),
  });
  const task=load('components/task-source.tsx',{
    react:sourceHooks.react,'react-native':{Text:'text'},'../lib/app-state':{useApp:()=>app},
    '../lib/foreground':{isForeground:()=>activity.foreground},'../lib/theme':{fonts:{}},
    './ui':{Button:'button'},'./task-editor':{TaskEditor},
    '@noble/hashes/sha2':require('@noble/hashes/sha2'),'@noble/hashes/utils':require('@noble/hashes/utils'),
  },{AbortController});
  const component=load('app/conversation/[id].tsx',{
    '../../components/task-source':task,
    react:h.react,'react-native':{View:'view',Text:'text',Pressable:'pressable',TextInput:'input',ScrollView:'scroll',Modal:'modal',ActivityIndicator:'spinner'},
    'expo-router':{useLocalSearchParams:()=>({id:'chat'}),useFocusEffect:fn=>h.react.useEffect(()=>{const cleanup=fn();activity.focus=fn;activity.blur=cleanup;return cleanup;},[]),useRouter:()=>({dismissTo:route=>calls.push({route})})},'lucide-react-native':{},'expo-image':{Image:'image'},
    '../../lib/uuid':{randomUUID:()=> 'composer-'+(++serial)},'@replybot/core/contracts':contracts,
    '../../components/voice-composer':{VoiceComposer:'voice'},'../../components/attachment-picker':{AttachmentPicker:'attachments'},'../../components/ui':{Page:'page',Button:'button'},
    '../../components/avatar':{Avatar:'avatar'},'../../components/chat-badge':{ChatBadge:'badge'},'../../components/media-viewer':{MediaViewer:'viewer'},'../../components/message-bubble':{MessageBubble:'bubble'},
    '../../components/draft-card':{DraftCard:'draft'},'../../components/desktop-draft-dock':{DesktopDraftDock:'desktop-dock'},'../../components/desktop-reactions':{DesktopReactions:'desktop-reactions'},'../../components/pause-controls':{PauseControls:'pause'},'../../components/permission-sheet':{PermissionSheet:'permissions'},
    '../../lib/app-state':{useApp:()=>app},'../../lib/draft-budget':{useDraftBudget:()=>null},'../../lib/api':api,'../../lib/pending-intents':{intentVisible},'../../lib/media-lease':{releaseMedia(){},releaseImage(){}},
    '../../components/outgoing-status':{OutgoingStatus:'status',OutboxStatus:'outbox-status'},'../../lib/local-drafts':{useLocalDraftIds:()=>[],useLocalDraft:()=>({text:'',setText(){},ready:true})},
    '../../lib/theme':{fonts:{}},'../../lib/history-cache':{},'../../lib/conversation-scroll':{useConversationScroll:()=>scrolling},
    '../../lib/composer-focus':{useComposerFocus:()=>({input:{current:null},focus(){},clear(){}})},'../../lib/foreground':{isForeground:()=>activity.foreground,useForeground:onBackground=>{activity.background=onBackground;return activity.foreground;}},
  },{window:{innerWidth:width,addEventListener(){},removeEventListener(){}},setTimeout,clearTimeout,requestAnimationFrame:fn=>fn()});
  return{h,task,sourceHooks,editorHooks,TaskEditor,app,intents,storage,read,mutation,calls,errors,scrolling,activity,render:()=>h.render(component.default),cache:value=>{cached=value;}};
}
async function taskFixture(width=390,extra={}){
  const m=message('source',{conversationId:'123@lid',reaction:'👍',...extra});
  const f=fixture([m],width);
  const {app}=f;
  app.snapshotFresh=true;app.sessionKey='active';app.acceptedScope=app.discovery.scope=app.snapshot.profileScope=scope();
  app.discovery.capabilities.tasks=true;
  const chat=app.snapshot.conversations[0];
  Object.assign(chat,{contactId:'canonical',excluded:true,mode:'never_reply'});
  app.snapshot.conversations.push({...chat,id:'123@lid',kind:'unknown',contactId:'original'});
  app.snapshot.historyGroups=[{id:'chat',sourceEpoch:1,revision:1,memberIds:['chat','123@lid'],aiBlocked:true}];
  f.cache({messages:[m],sourceEpoch:1});
  f.render();f.h.flush();f.read.resolve();await settle();
  const render=()=>{f.render();f.h.flush();return f.render();};
  const action=()=>nodes(render()).find(n=>n.props?.label==='Add task');
  const form=()=>nodes(render()).find(n=>n.type===f.task.TaskSourceForm);
  const open=()=>{
    const row=bubble(render()).props;
    if(width>=900)row.onAddTask(row.message);
    else {row.onSelect(row.message);action().props.onPress();}
    return form();
  };
  return {...f,m,render,action,form,open,chat};
}

test('Add task uses canonical contact, physical member and exact human evidence even in excluded Never reply chats',async()=>{
  for(const [width,extra] of [[390,{}],[1200,{direction:'outbound',authorship:'owner_written'}]]){
    const f=await taskFixture(width,extra);
    const {m,app,sourceHooks}=f;
    const input={conversationId:'chat',memberId:'123@lid',contactId:'canonical',messageId:m.id,
      displayVersion:createHash('sha256').update(JSON.stringify([m.id,m.text,m.editedAt ?? null,m.occurredAt,m.direction,m.authorship])).digest('hex')};
    const verified={...input,sourceVersion:'v1'};
    let calls=0;
    app.client.taskSource=async data=>{calls++;assert.deepEqual({...data},input);return verified;};
    const form=f.open(),render=()=>sourceHooks.commit(()=>form.type(form.props));
    assert.notEqual(render().type,f.TaskEditor);await settle();
    const editor=render();assert.equal(editor.type,f.TaskEditor);assert.equal(editor.props.target.source,verified);
    assert.equal(calls,1);editor.props.onSaved();assert.equal(f.form(),undefined);sourceHooks.unmount();
  }
});

test('task actions reject ineligible messages, unsupported services and stale action sheets',async()=>{
  const f=await taskFixture(1200);
  for(const patch of [{editedAt:101},{editedLocally:true},{media:{}},{statusReply:true},{deleted:true},{text:'  '},{text:'[Source unavailable]'},{source:'unknown'},
    {contentState:'partial'},{authorship:'unknown'},{authorship:'owner_written'},{direction:'outbound',authorship:'assistant_written'},
    {direction:'outbound',authorship:'owner_edited_assistant'}])assert.equal(f.task.taskMessage({...f.m,...patch}),false);
  f.app.discovery.capabilities.tasks=false;
  assert.equal(bubble(f.render()).props.onAddTask,undefined);
  f.app.discovery.capabilities.tasks=true;f.chat.kind='group';
  assert.equal(bubble(f.render()).props.onAddTask,undefined);
  const narrow=await taskFixture();
  bubble(narrow.render()).props.onSelect(narrow.m);assert.ok(narrow.action());
  narrow.cache({messages:[{...narrow.m,text:'Changed'}],sourceEpoch:1});
  assert.equal(narrow.action(),undefined);
});

test('task form is discarded on blur, background, stale scope, identity change or evidence loss',async()=>{
  for(const invalidate of [f=>f.activity.blur(),f=>f.activity.foreground=false,f=>f.app.snapshotFresh=false,
    f=>f.app.discovery.scope={...scope(),revision:99},f=>f.chat.contactId='other',f=>f.app.snapshot.historyGroups[0].sourceEpoch++,
    f=>f.cache({messages:[],sourceEpoch:1}),f=>f.cache({messages:[{...f.m,transportId:'new'}],sourceEpoch:1})]){
    const f=await taskFixture();assert.ok(f.open());invalidate(f);assert.equal(f.form(),undefined);
    assert.equal(nodes(f.render()).find(n=>n.type==='modal').props.visible,false);
  }
});

for(const width of [390,1200])for(const action of ['Save task','Retry save']){
  for(const dismissal of ['close','blur','background'])test(`${width}: queued ${action} stays blocked after ${dismissal} and reopen`,async()=>{
    const f=await taskFixture(width),writes=[];
    f.app.client.taskSource=async input=>({...input,sourceVersion:'v1'});
    f.app.client.mutateTask=async input=>{writes.push(input);throw new Error('Unconfirmed');};
    const form=f.open(),source=()=>f.sourceHooks.commit(()=>form.type(form.props));
    source();await settle();
    const editor=source(),render=()=>f.editorHooks.commit(()=>editor.type(editor.props));
    const press=name=>nodes(render()).find(n=>n.props?.label===name).props.onPress;
    label(render(),'Task text').props.onChangeText('Synthetic task');
    if(action==='Retry save'){press('Save task')();await settle();assert.equal(writes[0].action,'create');}
    const queued=press(action),expected=action==='Retry save'?1:0;
    if(dismissal==='close')nodes(f.render()).find(n=>n.type==='modal').props.onRequestClose();
    else if(dismissal==='blur')f.activity.blur();
    else {f.activity.foreground=false;f.activity.background();}
    queued();assert.equal(writes.length,expected);
    assert.equal(f.form(),undefined);
    f.activity.foreground=true;
    if(dismissal==='blur')f.activity.focus();
    // Keep the old child mounted so its own unmount guard cannot mask a revived callback.
    assert.ok(f.open());queued();assert.equal(writes.length,expected);
    f.editorHooks.unmount();f.sourceHooks.unmount();
  });
}

test('a late preflight or mismatched echo cannot open the task editor',async()=>{
  for(const field of ['contactId','memberId','messageId','conversationId','displayVersion',null]){
    const f=await taskFixture(),pending=deferred();let signal;
    f.app.client.taskSource=async(input,s)=>{signal=s;await pending.promise;return {...input,sourceVersion:'v1',...(field?{[field]:'wrong'}:{})};};
    const form=f.open(),render=()=>f.sourceHooks.commit(()=>form.type(form.props));
    render();
    if(!field){form.props.onClose();assert.equal(f.form(),undefined);f.sourceHooks.unmount();assert.ok(signal.aborted);}
    pending.resolve();await settle();
    if(field){assert.notEqual(render().type,f.TaskEditor);f.sourceHooks.unmount();}
  }
});

const outgoing=tree=>nodes(tree).filter(n=>n.props?.accessibilityLabel==='Pending outgoing message');
const bubble=tree=>nodes(tree).find(n=>n.type==='bubble');
const allText=tree=>nodes(tree).filter(n=>n.type==='text').map(n=>n.props.children).filter(v=>typeof v==='string');
test('desktop can close an open or still connecting chat and return to Chats',()=>{
  const f=fixture(undefined,1280);
  label(f.render().props.header,'Close chat').props.onPress();
  assert.equal(f.calls.at(-1).route,'/(tabs)');
  f.app.snapshot=null;f.app.status='connecting';
  const page=f.render();
  label(page.props.header,'Close chat').props.onPress();
  assert.equal(f.calls.at(-1).route,'/(tabs)');
  assert.ok(allText(page).includes('Loading conversation…'));
});
test('a fresh snapshot retries a failed history read even when the version is unchanged',async()=>{
  const f=fixture();let reads=0;
  f.app.history.load=async()=>{if(++reads===1)throw new api.ReadError('History interrupted');};
  const render=async()=>{f.render();f.h.flush();await settle();};
  await render();await render();
  assert.equal(reads,1);
  f.app.snapshot={...f.app.snapshot};
  await render();await render();
  assert.equal(reads,2);
  assert.ok(!allText(f.render()).includes('History interrupted'));
  f.app.snapshot={...f.app.snapshot};
  await render();await render();
  assert.equal(reads,2);
});
test('ui61 actual voice caller distinguishes route blur even while a picker has backgrounded the app',()=>{
  const f=fixture();f.render();f.h.flush();f.activity.foreground=false;
  let voice=nodes(f.render()).find(node=>node.type==='voice');assert.equal(voice.props.active,false);assert.equal(voice.props.inactiveReason,'background');
  f.activity.blur();voice=nodes(f.render()).find(node=>node.type==='voice');assert.equal(voice.props.active,false);assert.equal(voice.props.inactiveReason,'chat');
});
test('ui57 warm Latest scrolls before a held GET; repeat taps supersede old page work',async()=>{
  const f=fixture();label(f.render(),'Jump to latest message').props.onPress();
  assert.equal(f.calls.some(c=>c.path==='scroll-latest'),true,'Latest must not wait for GET');
  assert.ok(f.calls.findIndex(c=>c.path==='cancel')<f.calls.findIndex(c=>c.path==='latest'));
  label(f.render(),'Jump to latest message').props.onPress();f.read.resolve();await settle();
  assert.equal(f.errors.length,0);
});
test('ui57 near-end history requests one bounded newer page without a manual button',()=>{
  const f=fixture();f.cache({messages:[message()],hasNewer:true,afterCursor:'edge'});f.scrolling.atBottom=true;f.scrolling.settled=true;
  f.render();f.h.flush();f.render();f.h.flush();
  assert.equal(f.calls.filter(c=>c.path==='newer').length,1);
  assert.equal(nodes(f.render()).some(n=>n.props?.label==='Load newer'),false);
});
test('ui57 owner reaction appears on target while mutation is held, never in an outgoing bubble',async()=>{
  const f=fixture();bubble(f.render()).props.onSelect(message());label(f.render(),'React 🔥').props.onPress();
  assert.equal(groupMessageReactions(bubble(f.render()).props.message)[0]?.emoji,'🔥','feedback precedes journal/mutation completion');await settle();
  const tree=f.render(),target=bubble(tree).props.message;
  assert.equal(groupMessageReactions(target)[0]?.emoji,'🔥');assert.equal(outgoing(tree).length,0);
  assert.equal(f.calls.filter(c=>c.path.includes('manual-send')).length,1);
  assert.equal(f.calls.some(c=>c.path==='scroll-latest'),false);
  const row=f.intents.get()[0],box=outbox(row.requestId);box.action=row.action;box.components=[{...box.components[0],kind:'reaction',text:null,reaction:row.action.reaction}];
  f.mutation.resolve({outbox:box,simulated:false});await settle();
  assert.equal(groupMessageReactions(bubble(f.render()).props.message)[0]?.emoji,'🔥');
  f.cache({messages:[message('source',{reaction:'🔥',observedReactions:[{actor:'owner',actorId:'account',transportId:box.components[0].transportId,emoji:'🔥',occurredAt:Date.now(),source:'live'}]})]});
  assert.equal(groupMessageReactions(bubble(f.render()).props.message).length,1);assert.equal(outgoing(f.render()).length,0);
});
test('ui57 reaction failure rolls back overlay; unknown retains feedback without replay; scope cannot leak',async()=>{
  for(const unknown of [false,true]){
    const f=fixture();bubble(f.render()).props.onSelect(message());label(f.render(),'React ❤️').props.onPress();await settle();
    f.mutation.reject(unknown?new Error('Lost response'):new api.ApiError('rejected'));await settle();
    const tree=f.render();assert.equal(outgoing(tree).length,0);
    assert.equal(groupMessageReactions(bubble(tree).props.message).length,unknown?1:0);
    assert.ok(allText(tree).some(t=>unknown?/unconfirmed|uncertain/i.test(t):/not sent|rejected/i.test(t)));
    assert.equal(f.calls.filter(c=>c.path.includes('manual-send')).length,1);
    f.cache({messages:[message('source',{accountId:'different-account'})]});
    assert.equal(groupMessageReactions(bubble(f.render()).props.message).length,0);
  }
});
test('ui57 pending text and media each render once; exact accepted echo replaces only its component',async()=>{
  for(const kind of ['text','audio','image']){
    const f=fixture(),row={service:f.app.client.baseUrl,scope:scope(),epoch:1,conversationId:'chat',requestId:'pending-'+kind,uploadRequestId:'upload',order:1,revision:1,text:kind==='audio'?'':'Only once',quotedMessageId:null,mediaKind:kind==='text'?null:kind,action:null,phase:'sending',submitted:true};
    f.app.intents={subscribe(){},get:()=>[row]};let tree=f.render();
    assert.equal(outgoing(tree).length,1);assert.equal(nodes(tree).some(n=>n.type==='outbox-status'),false);
    assert.equal(allText(tree).filter(t=>t==='Sending').length,0);assert.equal(nodes(tree).filter(n=>n.type==='status').length,1);
    if(kind!=='text')assert.ok(nodes(tree).some(n=>n.props?.accessibilityLabel===(kind==='audio'?'Voice message':'Photo')));
    const box=outbox(row.requestId);box.components[0]={...box.components[0],kind,text:row.text};row.outbox=box;row.phase='accepted';
    tree=f.render();assert.equal(nodes(tree).filter(n=>n.type==='status').length,1);assert.equal(allText(tree).filter(t=>t==='Only once').length,kind==='audio'?0:1);
    f.cache({messages:[message(),message('echo',{direction:'outbound',transportId:box.components[0].transportId,media:kind==='text'?null:{kind},text:row.text})]});
    assert.equal(outgoing(f.render()).length,0);
  }
});
test('ui57 AI reaction belongs to its target; ordinary emoji text and target metadata stay visible',()=>{
  const f=fixture([message('source',{reaction:'👍'}),message('emoji',{text:'😂'})]);const box=outbox('ai');box.origin='assistant_auto';box.state='dispatching';box.components[0]={...box.components[0],kind:'reaction',reaction:{targetMessageId:'source',emoji:'🔥'},text:null,state:'dispatching'};f.app.snapshot.outbox=[box];
  const tree=f.render();assert.equal(groupMessageReactions(bubble(tree).props.message)[0]?.emoji,'🔥');
  assert.equal(nodes(tree).filter(n=>n.type==='bubble').length,2);assert.equal(nodes(tree).some(n=>n.type==='outbox-status'),false);
});
test('ui57 partial sequence echo removes only the exact outbound component, not equal text or inbound IDs',()=>{
  const f=fixture(),box=outbox('sequence','partial');box.components=[
    {...box.components[0],id:'sent-part',text:'First',state:'accepted',transportId:'first-wa'},
    {...box.components[0],id:'unknown-part',text:'Second',state:'unknown',transportId:null},
  ];f.app.snapshot.outbox=[box];f.cache({messages:[message(),message('echo',{direction:'outbound',transportId:'first-wa',text:'First'})]});
  let tree=f.render();assert.equal(allText(tree).filter(t=>t==='First').length,0);assert.equal(allText(tree).filter(t=>t==='Second').length,1);
  assert.ok(allText(tree).some(t=>/Do not resend/.test(t)));
  f.cache({messages:[message(),message('not-echo',{transportId:'first-wa',text:'First'})]});tree=f.render();assert.equal(allText(tree).filter(t=>t==='First').length,1);
  f.cache({messages:[message(),message('wrong-scope',{direction:'outbound',accountId:'different',transportId:'first-wa',text:'First'})]});
  assert.equal(allText(f.render()).filter(t=>t==='First').length,1);
});
test('ui57 reaction event identity does not hide ordinary emoji or target reaction metadata',()=>{
  const f=fixture(),box=outbox('reaction');box.components[0]={...box.components[0],kind:'reaction',reaction:{targetMessageId:'source',emoji:'🔥'},text:null};
  f.app.snapshot.outbox=[box];f.cache({messages:[message('source',{reaction:'❤️'}),message('emoji',{direction:'outbound',text:'🔥'}),message('event',{direction:'outbound',text:'🔥',transportId:box.components[0].transportId})]});
  assert.deepEqual(nodes(f.render()).filter(n=>n.type==='bubble').map(n=>n.props.message.id),['source','emoji']);
});
test('ui57 exact accepted reaction observations and later owner removals supersede overlays',()=>{
  const f=fixture(),box=outbox('reaction');box.components[0]={...box.components[0],kind:'reaction',reaction:{targetMessageId:'source',emoji:'🔥'},text:null};f.app.snapshot.outbox=[box];
  for(const observation of [
    {transportId:box.components[0].transportId,emoji:'🔥',occurredAt:2},
    {transportId:'native-later',emoji:null,occurredAt:3},
  ]){
    const target=message('source',{observedReactions:[{actor:'owner',actorId:'account',source:'live',...observation}]});f.cache({messages:[target]});
    assert.equal(bubble(f.render()).props.message,target);
    assert.equal(groupMessageReactions(target).length,observation.emoji?1:0);
  }
});
test('ui57 a newer waiting reaction cannot hide an earlier unknown, even if its source is not loaded',()=>{
  const f=fixture(),unknown=outbox('unconfirmed','unknown');unknown.components[0]={...unknown.components[0],kind:'reaction',reaction:{targetMessageId:'source',emoji:'❤️'},text:null};
  const waiting={...unknown,id:'waiting',requestId:'waiting',state:'queued',createdAt:2,components:[{...unknown.components[0],id:'waiting',state:'queued',reaction:{targetMessageId:'source',emoji:'🔥'},transportId:null}]};
  f.app.snapshot.outbox=[unknown,waiting];let tree=f.render();assert.ok(allText(tree).some(t=>/Reaction outcome unconfirmed/.test(t)));
  assert.equal(groupMessageReactions(bubble(tree).props.message)[0]?.emoji,'🔥');
  f.cache({messages:[message('other')]});tree=f.render();assert.ok(allText(tree).some(t=>/Reaction outcome unconfirmed/.test(t)));assert.equal(outgoing(tree).length,0);
});
test('ui57 reaction reconciliation needs the scoped target and account-actor observation, not an ordinary emoji echo',()=>{
  const {intentVisible}=pendingModule(api,memoryStorage()),box=outbox('reaction');box.components[0]={...box.components[0],kind:'reaction',reaction:{targetMessageId:'source',emoji:'🔥'},text:null};
  const row={outbox:box,phase:'accepted',scope:scope(),conversationId:'chat'};
  assert.equal(intentVisible(row,[message('emoji',{direction:'outbound',transportId:box.components[0].transportId,text:'🔥'})]),true);
  assert.equal(intentVisible(row,[message('source',{reaction:'🔥'})]),true);
  const observation={actor:'contact',actorId:'contact',transportId:box.components[0].transportId,emoji:'🔥',occurredAt:1,source:'live'};
  assert.equal(intentVisible(row,[message('source',{observedReactions:[observation]})]),true);
  observation.actor='owner';assert.equal(intentVisible(row,[message('source',{observedReactions:[observation]})]),false);
  assert.equal(intentVisible(row,[message('source',{accountId:'different',observedReactions:[observation]})]),true);
});
test('ui57 a failed replacement does not erase an earlier accepted reaction while its target refresh is held',()=>{
  const f=fixture(),accepted=outbox('first'),failed=outbox('second','failed');
  accepted.components[0]={...accepted.components[0],kind:'reaction',reaction:{targetMessageId:'source',emoji:'❤️'},text:null};
  failed.createdAt=2;failed.components[0]={...failed.components[0],kind:'reaction',reaction:{targetMessageId:'source',emoji:'🔥'},text:null};f.app.snapshot.outbox=[accepted,failed];
  const tree=f.render();assert.equal(groupMessageReactions(bubble(tree).props.message)[0]?.emoji,'❤️');assert.ok(allText(tree).some(t=>t==='Reaction not sent.'));
});
test('ui57 unrelated history reads do not freeze composition/send, while real connection blockers remain visible',()=>{
  const f=fixture();f.render();f.h.flush();let tree=f.render();
  assert.equal(nodes(tree).find(n=>n.type==='voice').props.disabled,false);assert.equal(label(tree,'Message').props.editable,true);
  f.app.status='connecting';tree=f.render();assert.equal(nodes(tree).find(n=>n.type==='voice').props.disabled,true);
  assert.ok(allText(tree).some(t=>/active account to be confirmed/.test(t)));
  f.app.status='offline';tree=f.render();assert.ok(allText(tree).some(t=>/Connect to the service to send/.test(t)));
  f.app.status='online';assert.equal(nodes(f.render()).find(n=>n.type==='voice').props.disabled,false);
});
test('live-tail refresh calls latest without preserve when following, and out-of-window accepted outboxes stay hidden',async()=>{
  const f=fixture([message('m1',{occurredAt:1000}),message('m2',{occurredAt:2000})]);
  f.scrolling.position.following=true;
  f.render();f.h.flush();f.read.resolve();await settle();
  f.calls.length=0;
  f.app.snapshot.historyVersions.chat=2;
  f.app.snapshot.lastMessages=[message('m3',{occurredAt:3000})];
  f.render();f.h.flush();await settle();
  assert.equal(f.calls.some(c=>c.path==='latest'),true);
  assert.equal(f.calls.some(c=>c.path==='preserve'),false);

  const oldAccepted=outbox('old-sent','accepted');oldAccepted.createdAt=500;oldAccepted.components[0]={...oldAccepted.components[0],text:'Old sent message'};
  const unknownOld=outbox('old-unknown','unknown');unknownOld.createdAt=500;unknownOld.components[0]={...unknownOld.components[0],text:'Still unconfirmed',state:'unknown',transportId:null};
  const freshAccepted=outbox('fresh-sent','accepted');freshAccepted.createdAt=2500;freshAccepted.components[0]={...freshAccepted.components[0],text:'Just sent now'};
  f.app.snapshot.outbox=[oldAccepted,unknownOld,freshAccepted];
  f.cache({messages:[message('m1',{occurredAt:1000}),message('m2',{occurredAt:2000})],hasOlder:true,hasNewer:false});
  let tree=f.render();
  assert.equal(allText(tree).includes('Old sent message'),false,'accepted outbox older than loaded window must not appear at bottom');
  assert.equal(allText(tree).includes('Still unconfirmed'),true,'unknown outbox warning must remain visible');
  assert.equal(allText(tree).includes('Just sent now'),true,'fresh accepted outbox awaiting echo at tail remains visible');

  f.cache({messages:[message('m1',{occurredAt:1000}),message('m2',{occurredAt:2000})],hasOlder:true,hasNewer:true});
  tree=f.render();
  assert.equal(allText(tree).includes('Just sent now'),false,'accepted outbox must not appear below an older history window');
  assert.equal(allText(tree).includes('Still unconfirmed'),true);
});
