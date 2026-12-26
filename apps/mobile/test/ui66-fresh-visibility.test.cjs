const test=require('node:test');
const assert=require('node:assert/strict');
const {load,nodes,label}=require('./render-harness.cjs');
const {lifecycleHooks}=require('./lifecycle-harness.cjs');

function screenFixture(){
  const h=lifecycleHooks(),frames=new Map(),timers=new Map(),reads=[],viewed=[],moves=[],attached=new Map();let serial=0,offset=4496,foreground=true,chat='chat',viewportY=134,contentHeight=6000;
  const positions=new Map([['photo',2087],['old-coordinate',4496],['outbound',4780]]);
  const messages=[...positions.keys()].map(id=>({id,conversationId:'chat',direction:id==='outbound'?'outbound':'inbound',text:'Synthetic '+id,
    media:id==='photo'?{kind:'image',access:'available',viewOnce:false,expiresAt:null}:null}));
  let cached={messages,sourceEpoch:1,revision:1};
  const animation={requestAnimationFrame:fn=>{frames.set(++serial,fn);return serial;},cancelAnimationFrame:key=>frames.delete(key),
    setTimeout:(fn,delay)=>{timers.set(++serial,{fn,delay});return serial;},clearTimeout:key=>timers.delete(key)};
  const scrolling=load('lib/conversation-scroll.ts',{react:h.react,'react-native':{UIManager:{measureInWindow:(_target,callback)=>reads.push(()=>callback(0,134+positions.get('photo')+245-offset,390,54))}}},animation);
  const draft={id:'draft',conversationId:'chat',triggerMessageId:'photo',workflowVersion:1,revision:1,state:'pending',action:{kind:'text',text:'Keep this edit'}};
  const history={subscribe(){},get:()=>cached,load:async()=>cached,pin(){},anchor:()=>undefined};
  const app={snapshot:{accountId:'synthetic',outbox:[],conversations:[{id:'chat',kind:'direct',control:'assistant_allowed',mode:'draft_only',workflowVersion:1}],
    lastMessages:[],drafts:[draft],historyVersions:{chat:1}},history,status:'online',palette:{},client:{},discovery:{capabilities:{historyPaging:true}},
    intents:{subscribe(){},get:()=>[]},composer:async()=>{},viewedMessages:async(_id,ids)=>viewed.push([...ids]),mediaCache:{revalidate:async()=>{},setViewerOpen(){},invalidate(){}},
    reportError:()=>assert.fail('No network or domain operations')};
  const component=load('app/conversation/[id].tsx',{react:h.react,
    '../../lib/search-session':{useSearchSession:()=>app.search},
    'react-native':{View:'view',Text:'text',TextInput:'input',Pressable:'pressable',ScrollView:'scroll'},
    'expo-router':{useLocalSearchParams:()=>({id:chat,nav:app.localNav}),useRouter:()=>({}),useFocusEffect:fn=>h.react.useEffect(fn,[fn])},'lucide-react-native':{},
    '@replybot/core/contracts':{},'expo-image':{Image:'image'},'../../lib/uuid':{randomUUID:()=> 'synthetic'},'../../lib/app-state':{useApp:()=>app},'../../lib/draft-budget':{useDraftBudget:()=>null},
    '../../lib/api':{},'../../lib/pending-intents':{intentVisible:()=>true},'../../lib/media-lease':{},'../../lib/theme':{fonts:{}},
    '../../lib/local-drafts':{useLocalDraftIds:()=>[],useLocalDraft:()=>({text:'Unsent composition',setText(){},ready:true})},
    '../../lib/foreground':{isForeground:()=>foreground,useForeground:()=>foreground},'../../lib/conversation-scroll':scrolling,
    '../../lib/composer-focus':{useComposerFocus:()=>h.react.useMemo(()=>({input:{current:null},clear(){},focus(){}}),[])},
    ...Object.fromEntries(['voice-composer','attachment-picker','avatar','ui','chat-badge','message-bubble','draft-card','desktop-draft-dock','desktop-reactions','pause-controls','permission-sheet','outgoing-status','media-viewer'].map(name=>['../../components/'+name,{
      VoiceComposer:'voice',AttachmentPicker:'attachment',Avatar:'avatar',Page:'page',Button:'button',ChatBadge:'badge',MessageBubble:'bubble',DraftCard:'draft',PauseControls:'pause',PermissionSheet:'permissions',OutboxStatus:'outbox',MediaViewer:'viewer'}])),
  },animation);
  const viewport={measureInWindow:callback=>reads.push(()=>callback(0,viewportY,390,609))};
  const content={measureInWindow:callback=>reads.push(()=>callback(0,134-offset,390,contentHeight))};
  const scroll={getNativeScrollRef:()=>viewport,scrollTo:({y})=>{moves.push(y);offset=y;},scrollResponderScrollNativeHandleToKeyboard(){}};
  const render=()=>{
    const tree=h.commit(component.default);label(tree,'Conversation history').props.ref.current=scroll;
    const contentView=nodes(tree).find(node=>node.props?.testID==='history-content');if(contentView)contentView.props.ref.current=content;
    for(const turn of nodes(tree).filter(node=>node.props?.testID?.startsWith('turn-'))){
      const id=turn.props.testID.slice(5),source=nodes(turn).find(node=>node.key==='source' || node.key==='missing-source');
      for(const [kind,node] of [['turn',turn],['source',source]]){
        const ref=node.props.ref;if(!ref || attached.get(id+kind)===ref)continue;
        attached.set(id+kind,ref);ref({measureInWindow:callback=>reads.push(()=>callback(0,134+positions.get(id)-offset,390,kind==='turn' && id==='photo'?425:245))});
      }
    }
    return tree;
  };
  const scrolled=y=>{offset=y;label(render(),'Conversation history').props.onScroll({nativeEvent:{contentOffset:{y},layoutMeasurement:{height:609},contentSize:{height:6000}}});};
  const frame=()=>{const pending=[...frames.values()];frames.clear();pending.forEach(fn=>fn());};
  const complete=()=>{for(let n=0;n<10 && (frames.size || reads.length);n++){frame();const pending=reads.splice(0);pending.forEach(fn=>fn());render();}assert.equal(frames.size+reads.length,0);};
  const fireViewed=()=>{for(const [key,timer] of timers)if(timer.delay===600){timers.delete(key);timer.fn();}};
  return{h,render,animation,commitWindow:value=>{cached=value;},complete,frame,scrolled,positions,timers,viewed,fireViewed,frames,moves,app,reads,viewportMove:()=>{viewportY+=10;},contentResize:()=>{contentHeight+=10;},physical:y=>{offset=y;},navigate:()=>{app.snapshot.conversations.push({...app.snapshot.conversations[0],id:'other'});chat='other';render();},
    background:()=>{foreground=false;render();},scope:()=>{app.client={};render();},
    replace:()=>{cached={...cached,sourceEpoch:cached.sourceEpoch+1,revision:cached.revision+1};return render();}};
}


async function readyScreen(){
 const f=screenFixture();let tree=f.render(),history=label(tree,'Conversation history');
 history.props.onLayout({nativeEvent:{layout:{height:609}}});history.props.onContentSizeChange(390,6000);
 f.frame();f.scrolled(5391);history=label(f.render(),'Conversation history');history.props.onScrollBeginDrag();f.scrolled(4496);history.props.onScrollEndDrag();
 await new Promise(resolve=>setImmediate(resolve));f.render();f.complete();f.render();
 assert.ok([...f.timers.values()].some(t=>t.delay===600));return f;
}

function controller(f,MessageSearch='modal'){
 const h=lifecycleHooks(),events={},routes=[],actions=[];let id='chat',nav,serial=0;
 const navigation={
   getRootState:()=>({key:'container',index:0,routes:[{name:'__root',key:'wrapper',state:{
     key:'app',index:1,routes:[{key:'home'},{key:'route-'+nav,params:{id,nav}}],
   }}]}),
   dispatch:action=>{actions.push(action);routes.push('back');},
 };
 const {SearchSession}=load('lib/search-session.tsx',{
   react:{...h.react,createContext:()=> 'provider'},'react-native':{AppState:{addEventListener:(_,fn)=>{events.state=fn;return{remove(){}};}}},
   'expo-router':{useNavigationContainerRef:()=>navigation,useRouter:()=>({push:r=>routes.push(r),back:()=>{actions.push({type:'GO_BACK'});routes.push('back');},setParams:params=>{routes.push({params:{...params}});nav=f.app.localNav=params.nav;}}),usePathname:()=>id?'/conversation/'+id:'/',useGlobalSearchParams:()=>id?(nav?{id,nav}:{id}):{}},
   './uuid':{randomUUID:()=>`push-${++serial}`},
   '../components/message-search':{MessageSearch},'./app-state':{useApp:()=>f.app},'./foreground':{isForeground:()=>true},
 },{...f.animation,window:{addEventListener:(name,fn)=>events[name]=fn,removeEventListener(){}}});
 f.app.discovery.capabilities.messageSearch=true;
 if(!f.app.history.searchWindow)Object.assign(f.app.history,{searchWindow:(_,page)=>page,cancelPageReads(){},commitSearch:(_,page)=>f.commitWindow(page)});
 const render=()=>{const tree=h.commit(()=>SearchSession({}));f.app.search=tree.props.value;return nodes(tree).find(n=>n.type===MessageSearch)?.props;};
 render();return {render,events,routes,actions,route:value=>{id=value;nav=undefined;return render();},arrive:(index=0)=>{({id,nav}=routes[index].params);f.app.localNav=nav;return render();},unmount:h.unmount};
}

async function openFromInbox(t){
 const f=screenFixture(),{app}=f,h=lifecycleHooks(),calls=[];
 const {core}=require('./profile-fixture.cjs');
 const {HistoryCache}=load('lib/history-cache.ts',{'./api':{},'@replybot/core/api':core});
 const group={id:'chat',memberIds:['chat'],revision:1,sourceEpoch:1};
 const source={conversationId:'chat',memberId:'chat',messageId:'old-coordinate',sourceEpoch:1,sourceVersion:'v'};
 const message={...app.history.get().messages[1],accountId:'synthetic',authorship:'contact_written',occurredAt:123};
 const page={conversationId:'chat',sourceEpoch:1,revision:1,unavailableSourceIds:[],messages:[message]};
 app.snapshot.historyGroups=[group];app.acceptedScope={accountId:'synthetic'};
 app.client={scope:app.acceptedScope,assertActive(){},searchMessages:async()=>({hits:[{...source,...message,snippet:message.text}]}),
   openSearchSource:async()=>page,request:async path=>{calls.push(path);return {...page,messages:[{...message,id:'latest'}]};}};
 app.composer=async(id,text)=>calls.push({id,text});
 app.mediaCache.revalidate=async()=>calls.push('revalidate');
 app.history=new HistoryCache(app.client);app.history.configure(true,[group]);
 const {MessageSearch}=load('components/message-search.tsx',{
   react:h.react,'react-native':{Text:'Text',TextInput:'Input',Pressable:'Pressable',Modal:'Modal',ScrollView:'Scroll',View:'View',KeyboardAvoidingView:'Keyboard'},
   'react-native-safe-area-context':{useSafeAreaInsets:()=>({top:0,bottom:0})},'@replybot/core/api':core,
   '../lib/app-state':{useApp:()=>app},'../lib/theme':{fonts:{}},'../lib/responsive':{useWideLayout:()=>true},
   '../lib/foreground':{useForeground:()=>true,isForeground:()=>true},'./ui':{Button:'Button'},
 },{AbortController});
 const s=controller(f,MessageSearch);
 t.after(()=>{h.unmount();s.unmount();f.h.unmount();});
 const find=(type,label)=>nodes(h.commit(()=>MessageSearch(s.render()))).find(n=>n.type===type && (!label || n.props.label===label)).props;
 s.route(null);app.search.show(null);find('Input').onChangeText('Synthetic');find('Input').onSubmitEditing();
 await new Promise(resolve=>setImmediate(resolve));find('Pressable').onPress();await new Promise(resolve=>setImmediate(resolve));
 assert.ok(s.render().positioning);assert.equal(s.routes.length,1);
 return {f,s,calls,close:()=>find('Button','Close').onPress(),timeout:()=>[...f.timers.values()].find(t=>t.delay===5000).fn()};
}

for(const phase of ['before push','after timeout before pop'])test('Close '+phase+' prevents abandoned history and composer requests',async t=>{
 const {f,s,calls,close,timeout}=await openFromInbox(t);
 if(phase==='before push'){
   close();assert.equal(s.render(),undefined);assert.equal(f.app.search.covered,false);assert.equal(s.routes.length,1);
   s.arrive();
 }else{
   s.arrive();f.render();timeout();assert.ok(s.render().openError);close();s.render();
 }
 f.render();await new Promise(resolve=>setImmediate(resolve));f.render();
 assert.deepEqual(calls,[]);assert.deepEqual(f.viewed,[]);assert.deepEqual(s.routes.slice(1),['back']);
 assert.equal(f.app.search.covered,true);s.route(null);assert.equal(f.app.search.covered,false);
 f.render();assert.deepEqual(calls,[]); // The popped screen can outlive the route change.
 s.route('chat');assert.equal(f.app.search.covered,false);assert.equal(s.routes.length,2);
});

for(const type of [null,'PUSH','REPLACE'])test('nested stack cancellation '+(type?'with queued '+type:'alone'),async t=>{
 const {s,close}=await openFromInbox(t);
 close();s.render();s.arrive();
 const {StackRouter}=require('expo-router/build/react-navigation/routers/StackRouter');
 const stack=StackRouter({});
 const state={key:'app',index:1,routeNames:['home','chat'],preloadedRoutes:[],
   routes:[{name:'home',key:'home'},{name:'chat',key:'route-push-1',params:s.routes[0].params}]};
 const options={routeParamList:{},routeGetIdList:{}};
 assert.equal(s.actions.length,1);
 assert.equal(s.actions[0].target,state.key);
 assert.equal(s.actions[0].source,state.routes[1].key);
 const queue=type?[{type,payload:{name:'chat',params:{id:'chat'}}},...s.actions]:s.actions;
 const result=queue.reduce((current,action)=>stack.getStateForAction(current,action,options) ?? current,state);
 assert.deepEqual(result.routes.map(r=>r.name),type?['home','chat']:['home']);
 if(type)assert.deepEqual(result.routes[result.index].params,{id:'chat'});
});

test('a cancelled push that never arrives leaves the origin and unrelated routes alone',async t=>{
 const {f,s,close,timeout}=await openFromInbox(t);timeout();close();s.render();
 for(const id of [null,'chat','other']){s.route(id);assert.equal(f.app.search.covered,false);}
 assert.equal(s.routes.length,1);
});

test('an unrelated route cannot release a cancelled push',async t=>{
 const {f,s,calls,close}=await openFromInbox(t);
 close();s.render();s.route('other');s.arrive();
 f.render();await new Promise(resolve=>setImmediate(resolve));f.render();
 assert.deepEqual(calls,[]);assert.deepEqual(f.viewed,[]);
 assert.deepEqual(s.routes.slice(1),['back']);assert.equal(f.app.search.covered,true);
 s.route('other');assert.equal(f.app.search.covered,false);
});

test('an ordinary open cannot adopt a pending search for the same chat',async t=>{
 const {f,s,calls}=await openFromInbox(t);
 assert.equal(s.route('chat'),undefined);assert.equal(f.app.search.target,undefined);
 assert.equal(f.app.search.covered,false);assert.equal(s.routes.length,1);
 s.arrive();assert.equal(f.app.search.covered,true);assert.equal(s.routes.at(-1),'back');
 s.route('chat');assert.equal(f.app.search.covered,false);
 f.render();assert.deepEqual(calls,[]);assert.deepEqual(f.viewed,[]); // The cancelled screen is still mounted.
});

test('a late cancelled push cannot claim a second search to the same chat',()=>{
 const f=screenFixture(),s=controller(f);
 try{
   s.route(null);
   for(const messageId of ['first','second']){
     f.app.search.show(null);s.render().onOpen({conversationId:'chat',messageId},{});
     if(messageId==='first')s.render().onClose();
     s.render();
   }
   assert.notEqual(s.routes[0].params.nav,s.routes[1].params.nav);
   s.arrive(0);assert.equal(f.app.search.target,undefined);assert.equal(s.routes.at(-1),'back');
   s.route(null);s.arrive(1);const pending=f.app.search;
   assert.equal(pending.target.source.messageId,'second');
   s.arrive(0);assert.equal(pending.confirm(pending.target),false);
   s.arrive(1);assert.equal(f.app.search.confirm(pending.target),true);
 }finally{s.unmount();f.h.unmount();}
});

test('a staged local draft syncs only after the search window commits',async t=>{
 const {f,s,calls}=await openFromInbox(t);s.arrive();
 const history=label(f.render(),'Conversation history');assert.deepEqual(calls,[]);
 history.props.onLayout({nativeEvent:{layout:{height:609}}});history.props.onContentSizeChange(390,6000);
 for(let i=0;i<40 && (f.frames.size || f.reads.length);i++){
   f.frame();f.reads.splice(0).forEach(fn=>fn());s.render();f.render();
 }
 assert.deepEqual(s.routes.slice(1),[{params:{nav:undefined}}]);
 assert.equal(s.render(),undefined);assert.equal(f.app.history.anchor('chat').id,'old-coordinate');
 assert.deepEqual(calls,[{id:'chat',text:true},'revalidate']);
});

for(const change of ['session revocation','canonical regrouping'])test(change+' before confirmation rejects the staged window',async t=>{
 const {f,s}=await openFromInbox(t);s.arrive();f.render();
 const session=f.app.search;
 if(change==='session revocation')f.app.client.assertActive=()=>{throw new Error('Revoked');};
 else {
   f.app.snapshot.historyGroups=[{id:'other',memberIds:['other','chat'],revision:1,sourceEpoch:1}];
   f.app.history.configure(true,f.app.snapshot.historyGroups);s.render();
 }
 assert.equal(session.confirm(session.target),false);assert.equal(f.app.history.get('chat'),undefined);
 assert.equal(s.render().openError,true);assert.equal(s.routes.at(-1),'back');
});

test('search cancels desktop viewed proof synchronously, measures the old source and starts a fresh interval',async()=>{
 const f=screenFixture(),s=controller(f);try{
   const render=()=>{s.render();return f.render();};
   const history=label(render(),'Conversation history');
   history.props.onLayout({nativeEvent:{layout:{height:609}}});history.props.onContentSizeChange(390,6000);
   f.frame();f.scrolled(5391);history.props.onScrollBeginDrag();f.scrolled(4496);history.props.onScrollEndDrag();
   await new Promise(resolve=>setImmediate(resolve));render();f.complete();render();
   f.fireViewed();f.frame();assert.ok(f.reads.length);
   f.app.search.show(null);
   while(f.reads.length)f.reads.shift()();
   assert.deepEqual(f.viewed,[]);render();
   const old={id:'old',conversationId:'chat',direction:'inbound',text:'Synthetic old source'};
   f.positions.set('old',2087);
   const page={messages:[old],revision:2,sourceEpoch:1,hasNewer:true,afterCursor:'old-edge'};
   f.app.history.latest=f.app.history.load=f.app.history.newer=()=>assert.fail('No history loads');
   s.render().onOpen({conversationId:'chat',messageId:'old'},page);
   render();f.frame();assert.equal(s.render().positioning,true);assert.deepEqual(s.routes,[]);
   for(let i=0;i<40 && (f.frames.size || f.reads.length);i++){f.frame();f.reads.splice(0).forEach(fn=>fn());render();}
   assert.equal(f.moves.at(-1),2087);assert.equal(s.render(),undefined);assert.deepEqual(f.viewed,[]);
   assert.equal(f.app.history.get(),page);
   assert.ok([...f.timers.values()].some(t=>t.delay===600));f.fireViewed();f.complete();
   assert.deepEqual(f.viewed,[['old']]);
 }finally{s.unmount();f.h.unmount();}
});

test('excluded chat search is capability gated and a geometry timeout leaves the previous window untouched',()=>{
 const f=screenFixture(),s=controller(f);try{
   f.app.snapshot.conversations[0].excluded=true;
   f.app.discovery.capabilities.historyPaging=false;s.render();assert.equal(f.app.search.enabled,false);
   f.app.discovery.capabilities.historyPaging=true;s.render();
   label(f.render().props.header,'Search this chat').props.onPress();
   const prior=f.app.history.get(),modal=s.render();assert.equal(modal.conversationId,'chat');
   modal.onOpen({conversationId:'chat',messageId:'old'},{messages:[]});s.render();
   const pending=f.app.search;
   [...f.timers.values()].find(t=>t.delay===5000).fn();
   assert.equal(s.render().openError,true);assert.equal(pending.confirm(pending.target),false);
   assert.equal(f.app.history.get(),prior);assert.deepEqual(s.routes,[]);assert.deepEqual(f.viewed,[]);
 }finally{s.unmount();f.h.unmount();}
});

test('search routes only by id and opaque navigation identity, restores opener on Escape and rejects callbacks after background or route exit',()=>{
 const f=screenFixture(),s=controller(f);try{
   let focused=0;s.route(null);f.app.search.show({focus:()=>focused++});s.render();
   s.events.keydown({key:'Escape',preventDefault(){}});f.frame();assert.equal(focused,1);
   s.render();f.app.search.show(null);const old=s.render();s.events.state('background');
   const source={conversationId:'chat',messageId:'old'};
   old.onOpen(source,{});assert.deepEqual(s.routes,[]);assert.equal(s.render(),undefined);
   f.app.search.show(null);s.render().onOpen(source,{});assert.equal(JSON.stringify(s.routes),JSON.stringify([{pathname:'/conversation/[id]',params:{id:'chat',nav:'push-1'}}]));
   assert.ok(s.arrive().positioning);const pending=f.app.search;
   s.events.state('background');assert.equal(pending.confirm(pending.target),false);s.render();assert.equal(s.routes.at(-1),'back');
   s.route(null);f.app.search.show(null);s.render();assert.equal(s.route('other'),undefined);
 }finally{s.unmount();f.h.unmount();}
});

for(const movement of ['offset','source'])test('ui66 held-native-event '+movement+' cannot acknowledge old geometry; new IDs require another 600ms',async()=>{
 const f=await readyScreen();try{
  if(movement==='offset')f.physical(2087);
  else {f.positions.set('old-coordinate',2087);f.positions.set('photo',4496);}
  f.fireViewed();f.frame();f.reads.splice(0).forEach(fn=>fn());f.complete();assert.deepEqual(f.viewed,[]);
  assert.ok([...f.timers.values()].some(t=>t.delay===600),'restart settling, not immediate acknowledgment');
  f.fireViewed();f.complete();assert.deepEqual(f.viewed,[['photo']]);
  assert.equal([...f.timers.values()].filter(t=>t.delay===600).length,0);
 }finally{f.h.unmount();assert.equal(f.frames.size+f.timers.size,0);}
});
test('ui66 unchanged verification posts once without republishing visibility or restarting media/settle',async()=>{
 const f=await readyScreen();try{
  const before=nodes(f.render()).filter(n=>n.type==='bubble').map(n=>n.props.visible);
  f.fireViewed();f.frame();assert.ok(f.reads.length,'fresh physical read, not cached event state');
  assert.deepEqual(nodes(f.render()).filter(n=>n.type==='bubble').map(n=>n.props.visible),before);
  f.complete();assert.deepEqual(f.viewed,[['old-coordinate']]);
  for(let i=0;i<5;i++){f.render();f.complete();f.fireViewed();}
  assert.deepEqual(f.viewed,[['old-coordinate']]);assert.equal(f.frames.size+f.timers.size,0);
 }finally{f.h.unmount();}
});
for(const transition of ['background','scope','navigate','replace','dialog','dialog-cycle','page-without-render','offline','ref','viewport-ref','gesture','layout','unmount'])test('ui66 '+transition+' during fresh read rejects retained old callbacks',async()=>{
 const f=await readyScreen();try{
  f.fireViewed();f.frame();assert.ok(f.reads.length);
  f.reads.shift()();const old=f.reads.splice(0);
  if(transition==='dialog')nodes(f.render().props.header).find(n=>n.type==='pause').props.onDialogVisibilityChange(true);
  else if(transition==='dialog-cycle'){
   const change=nodes(f.render().props.header).find(n=>n.type==='pause').props.onDialogVisibilityChange;change(true);change(false);
  }else if(transition==='page-without-render'){const page=f.app.history.get();f.app.history.get=()=>({...page});}
  else if(transition==='offline'){f.app.status='offline';f.render();}
  else if(transition==='viewport-ref')label(f.render(),'Conversation history').props.ref.current=null;
  else if(transition==='ref'){
   const row=nodes(f.render()).find(n=>n.props?.testID==='turn-old-coordinate');nodes(row).find(n=>n.key==='source').props.ref(null);
  }else if(transition==='gesture')label(f.render(),'Conversation history').props.onScrollBeginDrag();
  else if(transition==='layout')label(f.render(),'Conversation history').props.onLayout({nativeEvent:{layout:{width:390,height:609}}});
  else if(transition==='unmount')f.h.unmount();
  else f[transition]();
  old.forEach(fn=>fn());if(transition!=='unmount')f.complete();
  assert.deepEqual(f.viewed,[]);
 }finally{f.h.unmount();assert.equal(f.frames.size+f.timers.size,0);}
});
test('ui66 dropped probe callbacks terminate within existing retries; late completion cannot post; later layout recovers',async()=>{
 const f=await readyScreen();try{
  f.fireViewed();f.frame();const old=f.reads.splice(0);
  for(let i=0;i<4;i++){
   const pending=[...f.timers.entries()].filter(([,t])=>t.delay===100);
   for(const [key,t]of pending){f.timers.delete(key);t.fn();}f.frame();f.reads.splice(0);
  }
  assert.equal(f.frames.size+f.timers.size,0);old.forEach(fn=>fn());f.complete();assert.deepEqual(f.viewed,[]);
  label(f.render(),'Conversation history').props.onLayout({nativeEvent:{layout:{width:390,height:609}}});
  f.complete();f.fireViewed();f.complete();assert.deepEqual(f.viewed,[['old-coordinate']]);
 }finally{f.h.unmount();}
});

for(const movement of ['viewportMove','contentResize'])test('ui66 physical '+movement+' without event restarts settling even for unchanged IDs',async()=>{
 const f=await readyScreen();try{
  f[movement]();f.fireViewed();f.frame();f.reads.splice(0).forEach(fn=>fn());f.complete();
  assert.deepEqual(f.viewed,[]);assert.ok([...f.timers.values()].some(t=>t.delay===600));
  f.fireViewed();f.complete();assert.deepEqual(f.viewed,[['old-coordinate']]);
 }finally{f.h.unmount();}
});
test('ui66 source reflow after first sample invalidates the mixed batch and recovers without a native event',async()=>{
 const f=await readyScreen();try{
  f.fireViewed();f.frame();
  for(let i=0;i<3;i++)f.reads.splice(0).forEach(fn=>fn());
  f.positions.set('old-coordinate',2087);f.positions.set('photo',4496);
  f.reads.splice(0).forEach(fn=>fn());f.reads.splice(0).forEach(fn=>fn());
  // The inconsistent first probe is discarded. Complete the bounded retry,
  // then the ordinary replacement read separately, without firing its timer.
  for(let i=0;i<6;i++){f.frame();f.reads.splice(0).forEach(fn=>fn());f.render();}
  f.complete();assert.deepEqual(f.viewed,[]);assert.ok([...f.timers.values()].some(t=>t.delay===600));
  f.fireViewed();f.complete();assert.deepEqual(f.viewed,[['photo']]);
 }finally{f.h.unmount();}
});

test('ui66 physical viewport movement during the closing source reads cannot use an earlier viewport sample',async()=>{
 const f=await readyScreen();try{
  f.fireViewed();f.frame();
  for(let i=0;i<4;i++)f.reads.splice(0).forEach(fn=>fn());
  f.viewportMove();
  for(let i=0;i<6;i++){f.frame();f.reads.splice(0).forEach(fn=>fn());f.render();}
  f.complete();assert.deepEqual(f.viewed,[]);assert.ok([...f.timers.values()].some(t=>t.delay===600));
  f.fireViewed();f.complete();assert.deepEqual(f.viewed,[['old-coordinate']]);
 }finally{f.h.unmount();}
});
