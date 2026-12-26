const test=require('node:test');
const assert=require('node:assert/strict');
const {load,nodes,label,deferred}=require('./render-harness.cjs');
const {lifecycleHooks}=require('./lifecycle-harness.cjs');
const {providerFixture,core,contracts,scope,snapshot,json,descriptor,apiFixture}=require('./profile-fixture.cjs');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const button=(tree,value)=>{const result=nodes(tree).find(node=>node.props?.label===value);assert.ok(result,'Missing button '+value);return result;};
const copy=tree=>nodes(tree).filter(node=>node.type==='text').map(node=>node.props.children).flat().join(' ');
const draft=(extra={})=>({id:'draft-current',accountId:scope().accountId,conversationId:'chat',triggerMessageId:'source',workflowVersion:1,policyVersion:1,revision:1,
  action:{kind:'text',text:'A suggested response',reason:'Synthetic draft'},state:'pending',createdAt:2,edited:false,...extra});
function fixture(options={}){
  const h=lifecycleHooks(),response=deferred(),reads=deferred(),requests=[],locates=[];let id='chat',serial=0,text='',foreground=true;
  const api=apiFixture(()=>assert.fail('No network'));
  const conversation={...snapshot(scope()).conversations[0],id:'chat',control:'assistant_allowed',workflowVersion:1};
  let cached=options.cold?undefined:{messages:[{id:'source',text:'Invented source',conversationId:id}]};
  const historyCalls=[],viewedIds=[],frames=[],timers=new Map();let timerSerial=0;
  const scrolling={scroll:{current:null},position:{positioned:true,dragging:false,target:null},positioned:true,visibleIds:[],settled:true,visibilityRevision:0,verifyVisibility:(verified,current)=>{if(current())verified();return()=>{};},locate:value=>locates.push(value),latest(){},...options.scrolling};
  const read=kind=>{historyCalls.push(kind);return reads.promise.then(value=>{if(value)cached=value;return value;});};
  const app={snapshot:{...snapshot(scope()),historyVersions:{},conversations:[conversation,{...conversation,id:'other'}]},palette:{},status:'online',client:{request:async()=>options.budget ?? null},
    intents:{subscribe(){},get:()=>[]},history:{subscribe(){},get:()=>cached,load:()=>read('refresh'),around:(_id,source)=>read('around:'+source)},
    mediaCache:{setViewerOpen(){},revalidate:async()=>{},invalidate(){}},discovery:options.paging?{capabilities:{historyPaging:true,privateMediaCache:true}}:null,
    composer:async()=>{},viewedMessages:async(_id,ids)=>{viewedIds.push([...ids]);},viewed:async()=>{},reportError:()=>assert.fail('Draft feedback must not clear or replace unrelated domain/unknown warnings'),refresh:async()=>{},
    mutate:async(path,schema,payload)=>{requests.push({path,payload});return schema.parse(await response.promise);}};
  const draftBudget=load('lib/draft-budget.ts',{react:h.react,'@replybot/core/api':core,'./app-state':{useApp:()=>app},'./client-clock':{useClientNow:()=>1}},{AbortController});
  const component=load('app/conversation/[id].tsx',{react:h.react,'react-native':{View:'view',Text:'text',TextInput:'input',Pressable:'pressable',ScrollView:'scroll',Modal:'modal',ActivityIndicator:'spinner'},
    'expo-router':{useLocalSearchParams:()=>({id,draftId:options.draftId}),useRouter:()=>({}),useFocusEffect:fn=>h.react.useEffect(fn,[fn])},'lucide-react-native':{},'expo-image':{Image:'image'},
    '@replybot/core/contracts':contracts,'../../components/media-viewer':{MediaViewer:'viewer'},'../../lib/uuid':{randomUUID:()=> 'draft-request-'+(++serial)},'../../lib/app-state':{useApp:()=>app},
    '../../lib/api':api,'../../lib/pending-intents':{intentVisible:()=>true},'../../lib/media-lease':{},
    '../../lib/local-drafts':{useLocalDraftIds:()=>options.localIds ?? [],useLocalDraft:()=>({text,setText:value=>{text=value;},ready:true})},'../../lib/theme':{fonts:{}},
    '../../lib/foreground':{isForeground:()=>foreground,useForeground:()=>foreground},
    '../../lib/composer-focus':{useComposerFocus:()=>h.react.useMemo(()=>({input:{current:null},focus(){},clear(){},onFocus(){},onBlur(){}}),[])},
    '../../lib/draft-budget':draftBudget,'../../lib/conversation-scroll':{useConversationScroll:()=>scrolling},
    ...Object.fromEntries(['voice-composer','attachment-picker','avatar','ui','chat-badge','message-bubble','draft-card','desktop-draft-dock','desktop-reactions','pause-controls','permission-sheet','outgoing-status'].map(name=>['../../components/'+name,{
      VoiceComposer:'voice',AttachmentPicker:'attachment',Avatar:'avatar',Page:'page',Button:'button',ChatBadge:'badge',MessageBubble:'bubble',DraftCard:'draft',PauseControls:'pause',PermissionSheet:'permissions',OutboxStatus:'outbox'}])),
  },{Map,requestAnimationFrame:fn=>{frames.push(fn);return frames.length;},clearTimeout:id=>timers.delete(id),setTimeout:(fn,delay)=>{const id=++timerSerial;timers.set(id,{fn,delay});return id;}});
  const render=()=>h.commit(component.default);
  const request=()=>{label(render().props.header,'Draft reply').props.onPress();return render();};
  return{h,app,response,reads,requests,locates,render,request,api,historyCalls,viewedIds,scrolling,fireFrames:()=>frames.splice(0).forEach(fn=>fn()),fireVisible:()=>{for(const [id,timer] of timers)if(timer.delay===600){timers.delete(id);timer.fn();}},background:()=>{foreground=false;return render();},context:value=>{cached=value;return render();},route:next=>{id=next;return render();}};
}
test('voice retry requires confirmation, respects manual control and ignores duplicate taps',async()=>{
  const f=fixture(),pending=deferred(),calls=[];
  const row={messageId:'source',attemptId:'one',workflowVersion:1};
  f.app.snapshot.modelConsent=true;
  const chat=f.app.snapshot.conversations[0];chat.mode='draft_only';chat.kind='direct';chat.excluded=false;
  f.app.client.transcriptRetries=async()=>[row];
  f.app.client.retryTranscript=(id,body)=>{calls.push({id,body});return pending.promise;};
  const note={id:'source',direction:'inbound',occurredAt:1,media:{kind:'audio',access:'available',expiresAt:null}};
  chat.control='manual';f.context({messages:[note]});await settle();
  assert.ok(!nodes(f.render()).some(n=>n.props?.label==='Retry transcription'));
  chat.control='assistant_allowed';f.render();await settle();
  button(f.render(),'Retry transcription').props.onPress();
  assert.match(copy(f.render()),/charged again/);
  button(f.render(),'Cancel').props.onPress();assert.equal(calls.length,0);
  button(f.render(),'Retry transcription').props.onPress();
  const confirm=button(f.render(),'Confirm paid retry').props.onPress;
  confirm();confirm();assert.deepEqual(calls,[{id:'chat',body:row}]);
  pending.resolve({completed:true});await settle();assert.match(copy(f.render()),/Transcript saved/);
  assert.equal(f.requests.length,0);f.h.unmount();
});

test('Drafting is immediate, typing/history/quote stay available; validated result and View do not wait for snapshot/history reads',async()=>{
  const f=fixture();let tree=f.request();assert.equal(label(tree.props.header,'Draft reply').props.accessibilityState.busy,true);assert.equal(label(tree,'Message').props.editable,true);
  label(tree,'Message').props.onChangeText('New owner composition');nodes(tree).find(node=>node.type==='bubble').props.onQuote({id:'source',text:'Invented source'});
  f.response.resolve(draft());await settle();tree=f.render();assert.match(copy(tree),/Draft ready/);assert.equal(label(tree,'Message').props.value,'New owner composition');assert.ok(label(tree,'Remove quote'));
  assert.equal(nodes(tree).filter(node=>node.type==='spinner').length,0);assert.deepEqual(f.locates,[]);
  nodes(tree).find(node=>node.props?.testID==='turn-source').props.onLayout({nativeEvent:{layout:{y:234}}});
  nodes(tree).find(node=>node.type==='view' && node.props?.children?.type==='draft').props.onLayout({nativeEvent:{layout:{y:80}}});
  button(tree,'View draft').props.onPress();await settle();assert.deepEqual(f.locates,[314]);assert.equal(f.requests.length,1);
  assert.equal(label(f.render(),'Message').props.value,'New owner composition');f.h.unmount();
});
test('mobile stale card gets the newer-message note and updates through the existing draft request only when allowed',async()=>{
  const budget={attempts:5,totalLimit:10,resetsAt:86_400_000};
  const f=fixture({budget});
  f.app.snapshot.drafts=[draft({state:'stale'})];
  const card=()=>{const cards=nodes(f.render()).filter(node=>node.type==='draft');assert.equal(cards.length,1);return cards[0].props;};
  f.context({messages:[{id:'source',direction:'inbound',occurredAt:1},{id:'outbound',direction:'outbound',occurredAt:4}]});
  await settle();assert.equal(card().newMessages,false);
  f.app.snapshot.lastMessages=[{id:'incoming',conversationId:'chat',direction:'inbound',occurredAt:3}];
  assert.equal(card().newMessages,true);
  const conversation=f.app.snapshot.conversations[0];
  conversation.control='manual';assert.equal(card().refreshDraft,undefined);
  conversation.control='assistant_allowed';
  budget.attempts=10;assert.equal(card().refreshDraft,undefined);
  budget.attempts=5;assert.equal(card().refreshDraft.disabled,false);
  card().refreshDraft.run();
  assert.equal(card().refreshDraft.disabled,true);
  assert.deepEqual(f.requests.map(({path})=>path),['/v1/conversations/chat/draft']);
  f.response.reject(new f.api.UnconfirmedMutationError());await settle();
  assert.equal(card().refreshDraft.disabled,true);
  f.h.unmount();
});
test('silence, handover and source invalidation explain the typed draft outcome',async()=>{
  for(const [extra,expected] of [[{action:{kind:'silence',reason:'No response needed'},state:'resolved'},/No reply suggested.*No response needed/],
    [{action:{kind:'handover',reason:'Owner must decide'},state:'needs_owner'},/Needs your input.*Owner must decide/],
    [{state:'stale'},/conversation changed.*outdated/]]){
    const f=fixture();f.request();f.response.resolve(draft(extra));await settle();assert.match(copy(f.render()),expected);f.h.unmount();
  }
  const f=fixture();f.request();f.app.snapshot={...f.app.snapshot,conversations:f.app.snapshot.conversations.map(c=>({...c,workflowVersion:2}))};
  f.response.resolve(draft());await settle();assert.match(copy(f.render()),/outdated/);f.h.unmount();
});
test('current explicit error is actionable, unknown timeout is unconfirmed with readonly refresh and no automatic duplicate request',async()=>{
  for(const explicit of [true,false]){
    const f=fixture();f.request();f.request();assert.equal(f.requests.length,1);
    f.response.reject(explicit?new f.api.ApiError('model_request_failed'):new f.api.UnconfirmedMutationError());await settle();const tree=f.render();
    assert.match(copy(tree),explicit?/model request failed.*Review/i:/outcome unconfirmed/);
    if(!explicit){
      button(tree,'Refresh draft status').props.onPress();await settle();assert.equal(f.requests.length,1);
      f.app.snapshot={...f.app.snapshot,drafts:[draft()]};const updated=f.render();button(updated,'View draft');assert.match(copy(updated),/earlier request outcome is still unconfirmed/);
    }
    assert.equal(nodes(tree).filter(node=>node.type==='spinner').length,0);f.h.unmount();
  }
});
test('late Draft result/error cannot repaint another chat or a new client, including leave-return',async()=>{
  for(const change of ['chat','client','leave-return'])for(const fail of [false,true]){
    const f=fixture();f.request();
    if(change==='client'){f.app.client={};f.render();}else{f.route('other');if(change==='leave-return')f.route('chat');}
    label(f.render(),'Message').props.onChangeText('Unfinished newer owner text');
    if(fail)f.response.reject(new Error('Old timeout'));else f.response.resolve(draft());await settle();
    const tree=f.render();assert.doesNotMatch(copy(tree),/Draft ready|outcome unconfirmed/);assert.equal(label(tree,'Message').props.value,'Unfinished newer owner text');f.h.unmount();
  }
});
test('perform/mutate release validated data before separate snapshot, and a read failure never replaces action feedback',async()=>{
  const f=providerFixture();await f.connect();const waiting=deferred();
  f.respond(async call=>call.path==='/v1/session'?json(descriptor(scope())):call.path==='/v1/model-consent'?json({consent:true}):waiting.promise);
  f.render().reportError('An earlier send is unknown. Do not resend.');
  const value=await f.render().perform('/v1/model-consent',require('zod').z.object({consent:require('zod').z.boolean()}),{consent:true});
  assert.equal(value.consent,true);assert.match(f.render().error,/earlier send is unknown/);
  waiting.resolve(json({error:'service_error'},503));await settle();assert.match(f.render().error,/earlier send is unknown/);
});
function pathToDraft(tree,id,path=[]){
  if(!tree || typeof tree!=='object')return null;
  if(Array.isArray(tree)){for(const child of tree){const found=pathToDraft(child,id,path);if(found)return found;}return null;}
  const next=[...path,{type:tree.type,key:tree.key,style:tree.props?.style}];
  if(tree.type==='draft' && tree.props.draft.id===id)return next;
  return pathToDraft(tree.props?.children,id,next);
}
function assertVisibleDraft(tree,id){const path=pathToDraft(tree,id);assert.ok(path,'Known draft is mounted before context resolves');
  for(const ancestor of path){assert.notEqual(ancestor.style?.opacity,0);assert.notEqual(ancestor.style?.display,'none');}
  return path.map(({type,key})=>type+':'+(key ?? '')).join('/');
}
test('cached-first specific draft paints before held history, stays visible after a context failure and keeps a stable keyed editor parent',async()=>{
  const f=fixture({cold:true,draftId:'draft-current',paging:true});f.app.snapshot.drafts=[draft()];let tree=f.render();
  const path=assertVisibleDraft(tree,'draft-current');assert.equal(nodes(tree).filter(node=>node.type==='draft').length,1);assert.equal(f.requests.length,0);
  assert.equal(nodes(tree).find(node=>node.type==='draft').props.sourceReady,false);
  label(tree,'Message').props.onChangeText('Unsent owner typing');f.reads.reject(new Error('Synthetic context unavailable'));await settle();tree=f.render();
  assert.equal(assertVisibleDraft(tree,'draft-current'),path);assert.match(copy(tree),/context unavailable|Original source unavailable/);assert.equal(label(tree,'Message').props.value,'Unsent owner typing');
  f.context({messages:[{id:'source',conversationId:'chat',text:'Genuine loaded source'}]});tree=f.render();
  assert.equal(assertVisibleDraft(tree,'draft-current'),path);assert.equal(nodes(tree).filter(node=>node.type==='draft').length,1);assert.equal(f.requests.length,0);f.h.unmount();
});
test('a selected cached draft is located before held context, then genuine source layout preserves its card location without duplicate identity',async()=>{
  const f=fixture({cold:true,paging:true,draftId:'draft-current'});f.app.snapshot.drafts=[draft()];let tree=f.render();const key=assertVisibleDraft(tree,'draft-current');
  nodes(tree).find(node=>node.props?.testID==='turn-source').props.onLayout({nativeEvent:{layout:{y:200,height:220}}});
  nodes(tree).find(node=>node.type==='view' && node.props?.children?.type==='draft').props.onLayout({nativeEvent:{layout:{y:40}}});
  assert.deepEqual(f.locates,[240]);assert.equal(f.requests.length,0);
  f.reads.resolve({messages:[{id:'source',conversationId:'chat',text:'Genuine stored source'}]});await settle();tree=f.render();assert.equal(assertVisibleDraft(tree,'draft-current'),key);
  const turn=nodes(tree).find(node=>node.props?.testID==='turn-source');turn.props.onLayout({nativeEvent:{layout:{y:500,height:300}}});
  nodes(turn).find(node=>node!==turn && node.key==='source').props.onLayout({nativeEvent:{layout:{y:0,height:90}}});f.fireFrames();
  assert.equal(f.locates.at(-1),590);assert.equal(nodes(tree).filter(node=>node.type==='draft').length,1);f.h.unmount();
});

test('source arrival during draft editing preserves the same card/input and unsaved conflict text, without mutation warming',async()=>{
  const f=fixture({cold:true,paging:true,draftId:'draft-current'});f.app.snapshot.drafts=[draft()];const initial=f.render(),keyPath=assertVisibleDraft(initial,'draft-current');
  const h=lifecycleHooks(),calls=[];const component=load('components/draft-card.tsx',{react:h.react,'react-native':{View:'view',Text:'text',TextInput:'input'},
    '@replybot/core/contracts':contracts,'../lib/app-state':{useApp:()=>({...f.app,mutate:async(...args)=>{calls.push(args);throw new f.api.ApiError('stale_draft');}})},
    '../lib/api':f.api,'../lib/theme':{fonts:{}},'./ui':{Button:'button'},'./outgoing-status':{OutboxStatus:'outbox'}},{setTimeout,clearTimeout});
  let card=nodes(initial).find(node=>node.type==='draft');const render=()=>h.commit(()=>component.DraftCard(card.props));
  button(render(),'Edit').props.onPress();label(render(),'Edit draft').props.onChangeText('Unsaved phone edit');
  f.reads.resolve({messages:[{id:'source',conversationId:'chat',text:'Real source, not the draft body'}]});await settle();const arrived=f.render();
  assert.equal(assertVisibleDraft(arrived,'draft-current'),keyPath);card=nodes(arrived).find(node=>node.type==='draft');assert.equal(label(render(),'Edit draft').props.value,'Unsaved phone edit');assert.equal(calls.length,0);
  f.app.snapshot.drafts=[draft({revision:2,action:{kind:'text',text:'New PC revision',reason:'Synthetic'}})];card=nodes(f.render()).find(node=>node.type==='draft');
  assert.equal(label(render(),'Edit draft').props.value,'Unsaved phone edit');assert.match(copy(render()),/changed on another client/);
  button(render(),'Save draft').props.onPress();await settle();assert.equal(calls[0][2].revision,1);assert.equal(label(render(),'Edit draft').props.value,'Unsaved phone edit');assert.match(copy(render()),/outdated/);
  h.unmount();f.h.unmount();
});
test('warm cached history and draft remain painted during forced refresh, and exact visible IDs never acknowledge unseen newer history',async()=>{
  const f=fixture({paging:true,scrolling:{visibleIds:['old-2','old-3']}});const messages=Array.from({length:120},(_,n)=>({id:'old-'+n,conversationId:'chat',direction:'inbound',text:'Stored '+n}));
  f.app.snapshot.drafts=[draft({triggerMessageId:'old-1'})];let tree=f.context({messages});assertVisibleDraft(tree,'draft-current');assert.equal(nodes(tree).filter(node=>node.type==='bubble').length,120);f.fireVisible();assert.equal(f.viewedIds.length,0);
  f.reads.resolve({messages,hasNewer:true});await settle();f.render();f.fireVisible();await settle();assert.deepEqual(f.viewedIds,[['old-2','old-3']]);assert.ok(!f.viewedIds.flat().includes('newest-unseen'));
  f.scrolling.visibilityRevision++;f.scrolling.settled=false;f.render();f.fireVisible();assert.equal(f.viewedIds.length,1);
  f.scrolling.settled=true;f.scrolling.visibilityRevision++;f.render();nodes(f.render()).find(node=>node.type==='bubble').props.onOpenMedia({id:'old-2',conversationId:'chat',media:{kind:'image'}});f.render();f.fireVisible();assert.equal(f.viewedIds.length,1);
  f.background();f.fireVisible();assert.equal(f.viewedIds.length,1);f.h.unmount();
});
test('same-revision server lifecycle changes beat a local edit acknowledgment while older reads cannot erase the edit',async()=>{
  for(const [state,title] of [['stale','This draft is outdated'], ['dismissed','Dismissed'],['resolved','Resolved']]){
    const h=lifecycleHooks(),client={},api=apiFixture(()=>assert.fail('No network'));
    const edited=draft({revision:2,edited:true,action:{kind:'text',text:'Acknowledged local edit',reason:'Owner edit'}});
    const component=load('components/draft-card.tsx',{react:h.react,'react-native':{View:'view',Text:'text',TextInput:'input'},
      '@replybot/core/contracts':contracts,'../lib/app-state':{useApp:()=>({palette:{},status:'online',client,mutate:async()=>({draft:edited})})},
      '../lib/api':api,'../lib/theme':{fonts:{}},'./ui':{Button:'button'},'./outgoing-status':{OutboxStatus:'outbox'}});
    let provided=draft();const render=()=>h.commit(()=>component.DraftCard({draft:provided}));
    button(render(),'Edit').props.onPress();label(render(),'Edit draft').props.onChangeText('Acknowledged local edit');
    button(render(),'Save draft').props.onPress();await settle();
    assert.match(copy(render()),/Acknowledged local edit/);
    provided={...edited,state};const tree=render();assert.match(copy(tree),new RegExp(title));
    assert.equal(nodes(tree).some(node=>node.props?.label==='Send reply'),false);
    h.unmount();
  }
});

test('a read begun before a newer validated draft result cannot replace that result, including another client revision',async()=>{
  const f=providerFixture();await f.connect();const old=deferred(),fresh=deferred();let snapshots=0;
  const value=draft({conversationId:'same-jid'});
  f.respond(async call=>call.path==='/v1/session'?json(descriptor(scope())):call.path.endsWith('/decision')?json({draft:{...value,revision:3,action:{kind:'text',text:'Validated newer edit',reason:'Synthetic'}}}):++snapshots===1?old.promise:fresh.promise);
  const reading=f.render().refresh();await settle();const result=await f.render().mutate('/v1/drafts/draft-current/decision',f.api.DecisionResult,{operation:'edit',revision:2});
  assert.equal(result.draft.revision,3);old.resolve(json({...snapshot(scope()),drafts:[value]}));await reading;
  assert.equal(f.render().snapshot.drafts[0].revision,3);
  fresh.resolve(json({...snapshot(scope()),drafts:[{...value,revision:2}]}));await settle();assert.equal(f.render().snapshot.drafts[0].revision,3);
});

test('outdated drafts expose Send anyway (not Send reply) for sendable actions and dispatch send_stale',async()=>{
  const h=lifecycleHooks(),calls=[],sent=[];
  const api=apiFixture(()=>assert.fail('No network'));
  const client={};
  const staleDraft=draft({state:'stale',revision:1,action:{kind:'reaction_plus_text',reaction:{targetMessageId:'source',emoji:'❤️'},text:'Still relevant',quotedMessageId:'source',reason:'Synthetic'}});
  const approved={...staleDraft,state:'approved'};
  const outbox={id:'o1',accountId:'a',conversationId:'chat',requestId:'r1',workflowVersion:2,policyVersion:1,action:staleDraft.action,origin:'owner_manual',authoredAs:'assistant_written',state:'accepted',components:[{id:'c1',kind:'reaction',text:null,reaction:staleDraft.action.reaction,state:'accepted',transportId:'t1'},{id:'c2',kind:'text',text:'Still relevant',reaction:null,state:'accepted',transportId:'t2'}],quotedMessageId:'source',grantId:null,units:1,transportId:'t2',createdAt:10};
  const component=load('components/draft-card.tsx',{react:h.react,'react-native':{View:'view',Text:'text',TextInput:'input'},
    '@replybot/core/contracts':contracts,'../lib/app-state':{useApp:()=>({palette:{},status:'online',client,mutate:async(...args)=>{calls.push(args);return {draft:approved,outbox,simulated:false};}})},
    '../lib/api':api,'../lib/theme':{fonts:{}},'./ui':{Button:'button'},'./outgoing-status':{OutboxStatus:'outbox'}});
  const render=value=>h.commit(()=>component.DraftCard({draft:value,onSent:()=>sent.push(true)}));
  const tree=render(staleDraft);
  assert.match(copy(tree),/Suggested reply.*This draft is outdated/);assert.match(copy(tree),/React ❤️/);assert.match(copy(tree),/Quoted reply/);
  assert.equal(nodes(tree).some(node=>['Send reply','Edit'].includes(node.props?.label)),false);
  button(tree,'Send anyway').props.onPress();await settle();
  assert.equal(calls.length,1);assert.equal(calls[0][2].operation,'send_stale');assert.equal(calls[0][2].revision,1);
  assert.equal(sent.length,1);assert.equal(nodes(render(staleDraft)).filter(node=>node.type==='outbox').length,1);
  const silenceStale=draft({id:'d-silence',state:'stale',action:{kind:'silence',reason:'No reply needed'}});
  assert.equal(nodes(render(silenceStale)).some(node=>node.props?.label==='Send anyway'),false);
  h.unmount();
});

test('approving or dismissing a locally drafted card clears the card and draft feedback banner immediately, while unconfirmed sends stay visible',async()=>{
  const f=fixture();f.request();f.response.resolve(draft());await settle();
  let tree=f.render();
  assert.equal(nodes(tree).filter(node=>node.type==='draft').length,1);
  assert.match(copy(tree),/Draft ready/);
  nodes(tree).find(node=>node.type==='draft').props.onResolved('draft-current');
  tree=f.render();
  assert.equal(nodes(tree).filter(node=>node.type==='draft').length,0);
  assert.doesNotMatch(copy(tree),/Draft ready|Draft approved/);
  f.h.unmount();

  for(const [state,expectResolved] of [['accepted',true],['unknown',false],['failed',false]]){
    const h=lifecycleHooks(),resolved=[],api=apiFixture(()=>assert.fail('No network'));
    const client={};
    const pendingDraft=draft();
    const outbox={id:'o1',accountId:'a',conversationId:'chat',requestId:'r1',workflowVersion:1,policyVersion:1,action:pendingDraft.action,origin:'assistant_approved',authoredAs:'assistant_written',state,components:[{id:'c1',kind:'text',text:'A suggested response',reaction:null,state,transportId:state==='accepted'?'t1':null}],quotedMessageId:null,grantId:null,units:1,transportId:state==='accepted'?'t1':null,createdAt:10};
    const component=load('components/draft-card.tsx',{react:h.react,'react-native':{View:'view',Text:'text',TextInput:'input'},
      '@replybot/core/contracts':contracts,'../lib/app-state':{useApp:()=>({palette:{},status:'online',client,mutate:async()=>({draft:{...pendingDraft,state:'approved'},outbox,simulated:false})})},
      '../lib/api':api,'../lib/theme':{fonts:{}},'./ui':{Button:'button'},'./outgoing-status':{OutboxStatus:'outbox'}});
    const render=()=>h.commit(()=>component.DraftCard({draft:pendingDraft,onResolved:id=>resolved.push(id)}));
    button(render(),'Send reply').props.onPress();await settle();
    assert.deepEqual(resolved,expectResolved?['draft-current']:[]);
    h.unmount();
  }
});

test('guidance requires an active scoped chat and model consent, even for a paused contact',()=>{
  const f=fixture(),{app}=f,chat=app.snapshot.conversations[0];
  const available=()=>nodes(f.render()).find(n=>n.type==='permissions').props.guidanceAvailable;
  chat.control='manual';app.acceptedScope=scope();app.discovery=descriptor(scope());
  label(f.render().props.header,'Contact permissions').props.onPress();
  assert.equal(available(),false);
  app.discovery.capabilities={writingGuidance:true};assert.equal(available(),false);
  app.snapshot.modelConsent=true;
  app.snapshot.historyGroups=[{id:'chat',memberIds:['chat'],aiBlocked:true}];
  assert.equal(available(),true);
  for(const [object,key,value] of [[app,'status','offline'],[app,'acceptedScope',null],[app.discovery,'scope',scope('original',2)],
    [app.snapshot,'profileScope',scope('other')],[chat,'excluded',true],[chat,'mode','never_reply'],[chat,'kind','group'],
    [app.snapshot,'historyGroups',[{id:'other',memberIds:['chat'],aiBlocked:false}]]]){
    const previous=object[key];object[key]=value;assert.equal(available(),false,key);object[key]=previous;
  }
  f.background();assert.equal(available(),false);f.h.unmount();
});

test('PermissionSheet defaults auto-reply to limit 20 and Indefinitely duration',()=>{
  const h=lifecycleHooks(),performs=[];
  const conversation={...snapshot(scope()).conversations[0],id:'chat',mode:'auto_reply'};
  const component=load('components/permission-sheet.tsx',{react:h.react,'react-native':{Modal:'modal',Pressable:'pressable',ScrollView:'scroll',Text:'text',TextInput:'input',View:'view'},
    '@replybot/core/contracts':contracts,'../lib/app-state':{useApp:()=>({palette:{},status:'online',perform:async(...args)=>{performs.push(args);return null;}})},
    '../lib/theme':{fonts:{}},'./ui':{Button:'button',ErrorNotice:'notice',SecondaryHeader:'secondary-header'},'./date-time-field':{DateTimeField:'date'},
    './ai-usage':{AiUsage:'usage'},'./delegation-activity':{DelegationActivityDetails:'delegation'},'./contact-insights':{ContactInsightsDetails:'insights'},'./writing-guidance':{WritingGuidanceDetails:'guidance'},'./contact-memory':{ContactMemoryDetails:'memory'},'./conversation-continuity':{ConversationContinuityDetails:'continuity'}});
  const tree=h.commit(()=>component.PermissionSheet({conversation,visible:true,onClose(){}}));
  assert.equal(button(tree,'20').props.secondary,false);
  assert.equal(button(tree,'Indefinitely').props.secondary,false);
  assert.equal(button(tree,'30 min').props.secondary,true);
  assert.equal(label(tree,'Custom reply limit').props.value,'20');
  assert.ok(label(tree,'Accept extended automation risk'));
  h.unmount();
});
