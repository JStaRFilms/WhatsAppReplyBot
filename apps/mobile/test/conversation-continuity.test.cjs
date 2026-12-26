const test=require('node:test');
const assert=require('node:assert/strict');
const {load,nodes,label,deferred}=require('./render-harness.cjs');
const {lifecycleHooks}=require('./lifecycle-harness.cjs');
const {core,contracts,scope,snapshot}=require('./profile-fixture.cjs');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const copy=tree=>nodes(tree).filter(n=>n.type==='text').flatMap(n=>n.props.children).join(' ').replace(/\s+/g,' ');
const button=(tree,name)=>{const found=nodes(tree).find(n=>n.props?.label===name);assert.ok(found,'Missing '+name);return found;};
const native={Modal:'modal',View:'view',Text:'text',Pressable:'pressable',ScrollView:'scroll',TextInput:'input'};
const ui={Button:'button',ErrorNotice:'notice',SecondaryHeader:'secondary-header'};

test('chat reply rules open continuity as a detail on mobile and desktop only when supported',()=>{
  for(const desktop of [false,true]){
    const h=lifecycleHooks(),conversation=snapshot(scope()).conversations[0];
    const focus=[];
    const {PermissionSheet}=load('components/permission-sheet.tsx',{react:h.react,'react-native':native,
      '@replybot/core/contracts':contracts,'../lib/app-state':{useApp:()=>({palette:{},status:'online'})},
      '../lib/theme':{fonts:{}},'./ui':ui,'./date-time-field':{DateTimeField:'date'},'./ai-usage':{AiUsage:'usage'},'./delegation-activity':{DelegationActivityDetails:'delegation'},'./contact-insights':{ContactInsightsDetails:'insights'},'./writing-guidance':{WritingGuidanceDetails:'guidance'},'./contact-memory':{ContactMemoryDetails:'memory'},'./conversation-continuity':{ConversationContinuityDetails:'continuity'}},
      {requestAnimationFrame:fn=>fn(),cancelAnimationFrame(){}});
    let continuityAvailable=false,guidanceAvailable=false,memory;
    const render=()=>h.commit(()=>{
      const tree=PermissionSheet({conversation,visible:true,desktop,continuityAvailable,guidanceAvailable,memory,onClose:()=>assert.fail('Back should return to reply rules')});
      for(const {props} of nodes(tree)){
        const ref=props?.buttonRef ?? props?.titleRef;
        if(ref)ref.current={focus:()=>focus.push(props.label ?? props.title)};
      }
      return tree;
    });
    assert.equal(nodes(render()).some(n=>n.props?.label==='Conversation continuity'),false);
    assert.equal(nodes(render()).find(n=>n.type==='usage').props.conversationId,conversation.id);
    label(render(),'Auto reply').props.onPress();
    label(render(),'Custom reply limit').props.onChangeText('17');
    button(render(),'Insights').props.onPress();
    const insights=render();
    assert.equal(nodes(insights).find(n=>n.type==='insights').props.conversation,conversation);
    assert.equal(nodes(insights).some(n=>n.type==='usage'),false);
    insights.props.onRequestClose();
    assert.equal(label(render(),'Custom reply limit').props.value,'17');
    assert.deepEqual(focus,['Contact insights','Insights']);
    const activity='Delegation activity';
    assert.equal(button(render(),activity).props.style.minHeight,44);
    for(const escape of [true,false]){
      button(render(),activity).props.onPress();
      const page=render();
      assert.equal(nodes(page).find(n=>n.type==='delegation').props.conversation,conversation);
      assert.equal(nodes(page).some(n=>n.props?.label==='Save'),false);
      if(escape)page.props.onRequestClose();
      else nodes(page).find(n=>n.type==='secondary-header').props.onBack();
      assert.equal(label(render(),'Custom reply limit').props.value,'17');
      assert.deepEqual(focus.slice(-2),[activity,activity]);
    }
    conversation.kind='group';
    assert.equal(nodes(render()).some(n=>n.props?.label===activity),false);
    conversation.kind='direct';
    assert.equal(nodes(render()).some(n=>n.props?.label==='Writing guidance'),false);
    guidanceAvailable=true;button(render(),'Writing guidance').props.onPress();
    const guidance=render();
    assert.match(copy(guidance),/Synthetic/);
    assert.equal(nodes(guidance).find(n=>n.type==='guidance').props.conversationId,conversation.id);
    guidanceAvailable=false;assert.equal(nodes(render()).some(n=>n.type==='guidance'),false);
    guidanceAvailable=true;nodes(render()).find(n=>n.type==='secondary-header').props.onBack();
    assert.equal(label(render(),'Custom reply limit').props.value,'17');
    assert.deepEqual(focus.slice(-2),['Writing guidance','Writing guidance']);
    memory={messages:[],onLocate(){}};
    button(render(),'Contact memory').props.onPress();
    assert.equal(nodes(render()).find(n=>n.type==='memory').props.conversationId,conversation.id);
    memory=undefined;assert.equal(nodes(render()).some(n=>n.type==='memory'),false);
    nodes(render()).find(n=>n.type==='secondary-header').props.onBack();
    continuityAvailable=true;button(render(),'Conversation continuity').props.onPress();const detail=render();
    assert.equal(nodes(detail).find(n=>n.type==='continuity').props.conversationId,conversation.id);
    assert.equal(nodes(detail).some(n=>['Done','Save'].includes(n.props?.label)),false);
    const header=nodes(detail).find(n=>n.type==='secondary-header');
    assert.equal(header.props.title,'Conversation continuity');header.props.onBack();
    button(render(),'Conversation continuity');assert.equal(nodes(render()).some(n=>n.type==='continuity'),false);h.unmount();
  }
});

test('continuity uses a clamped preview, labeled chevron, and one inline reset after confirmation',async()=>{
  const h=lifecycleHooks(),calls=[],response=deferred();
  const summary={text:'Earlier messages from this synthetic chat. '.repeat(24).trim(),coveredCount:20,revision:1,updatedAt:1700000000000};
  const session={state:'active',messageCount:48,startedAt:null,lastHumanActivityAt:null};
  const app={status:'online',client:{request:async(path,schema,payload,signal)=>{
    calls.push({path,payload,signal});return schema.parse({session,summary});
  }},mutate:async(path,schema,payload)=>{calls.push({path,payload});return schema.parse(await response.promise);}};
  const {ConversationContinuityDetails}=load('components/conversation-continuity.tsx',{react:h.react,'react-native':native,
    'lucide-react-native':{ChevronUp:'up',ChevronDown:'down'},'@replybot/core/api':core,'../lib/app-state':{useApp:()=>app},
    '../lib/uuid':{randomUUID:()=> 'reset-synthetic-summary'},'../lib/theme':{fonts:{}},'./ui':ui},{AbortController});
  const render=()=>h.commit(()=>ConversationContinuityDetails({conversationId:'synthetic/chat',colors:{}}));
  render();await settle();const collapsed=render();
  const path='/v1/conversations/synthetic%2Fchat/continuity';
  assert.equal(calls[0].path,path);assert.equal(calls[0].payload,undefined);
  assert.match(copy(collapsed),/Session active.*48.*60 minutes.*50 recent eligible messages/);
  assert.doesNotMatch(copy(collapsed),/Summary active|No summary|Covers 20/);
  assert.equal(nodes(collapsed).find(n=>n.props?.children===summary.text).props.numberOfLines,3);
  const show=label(collapsed,'Show full summary');assert.equal(show.props.accessibilityState.expanded,false);assert.ok(nodes(show).some(n=>n.type==='down'));
  show.props.onPress();const expanded=render();
  const hide=label(expanded,'Hide full summary');assert.equal(hide.props.accessibilityState.expanded,true);assert.ok(nodes(hide).some(n=>n.type==='up'));
  const scroll=nodes(expanded).find(n=>n.type==='scroll');assert.equal(scroll.props.nestedScrollEnabled,true);assert.equal(scroll.props.children.props.children,summary.text);assert.ok(scroll.props.style.maxHeight);
  assert.match(copy(expanded),/Covers 20 eligible messages from this chat/);
  hide.props.onPress();const reset=()=>button(render(),'Reset summary');
  reset().props.onPress();const confirmation=render();assert.match(copy(confirmation),/WhatsApp messages and reply rules stay untouched. Pending AI drafts become outdated/);
  assert.equal(calls.length,1);button(confirmation,'Cancel').props.onPress();assert.doesNotMatch(copy(render()),/Reset this summary\?/);assert.equal(calls.length,1);
  reset().props.onPress();const confirm=reset();confirm.props.onPress();confirm.props.onPress();
  assert.equal(calls.length,2);assert.equal(calls[1].path,path+'/reset');assert.deepEqual({...calls[1].payload},{requestId:'reset-synthetic-summary'});
  assert.equal(button(render(),'Resetting…').props.disabled,true);
  response.resolve({session:{...session,state:'idle',messageCount:0},summary:null});await settle();const cleared=render();
  assert.match(copy(cleared),/Session idle.*0 messages/);assert.match(copy(cleared),/no summary yet.*Summary reset.*does not erase contact memory/);
  assert.equal(nodes(cleared).some(n=>n.props?.label==='Reset summary'),false);
  h.unmount();assert.equal(calls[0].signal.aborted,true);
});
