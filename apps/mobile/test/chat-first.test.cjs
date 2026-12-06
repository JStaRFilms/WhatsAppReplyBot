const test = require('node:test');
const assert = require('node:assert/strict');
const { setImmediate: settle } = require('node:timers/promises');
const { hooks, load, nodes, label } = require('./render-harness.cjs');

const hasText = (tree,text)=>nodes(tree).some(node=>node.props?.children===text);
const button = (tree,text)=>nodes(tree).find(node=>node.type==='button' && node.props.label===text);

test('desktop draft budget keeps manual drafting separate from cooldown and stops at the daily limit',async()=>{
  const h=hooks();
  let attempts=5, requested=0, resumed=0, modelDrafts=0;
  const client={request:async()=>{
    requested++;
    return {attempts,automaticLimit:5,totalLimit:10,resetsAt:86_400_000,accountBackgroundAttempts:5,accountBackgroundLimit:null};
  }};
  const app={client,status:'online',palette:{},clock:{},snapshot:{serverTime:30_000},control:async()=>{resumed++;}};
  const budget=load('lib/draft-budget.ts',{react:h.react,'@replybot/core/api':{DraftBudget:{}},
    './app-state':{useApp:()=>app},'./client-clock':{useClientNow:()=>30_000}},{AbortController});
  const {DesktopDraftDock}=load('components/desktop-draft-dock.tsx',{
    'react-native':{View:'view',Text:'text'},'../lib/app-state':{useApp:()=>app},'../lib/draft-budget':budget,'../lib/theme':{fonts:{}},
    './ui':{Button:'button'},'./draft-card':{DraftCard:'draft'},
  });
  const conversation={id:'chat',mode:'draft_only',control:'assistant_allowed',workflowVersion:1};
  const props={conversation,latest:{direction:'inbound'},canDraft:true,draftDisabled:false,onDraft:()=>modelDrafts++};
  const render=()=>h.render(()=>DesktopDraftDock(props));
  render();h.flush();await settle();
  const automatic=render();
  assert.ok(hasText(automatic,'Automatic draft limit reached'));
  assert.equal(modelDrafts,0);
  assert.equal(button(automatic,'Draft once').props.disabled,false);
  button(automatic,'Draft once').props.onPress();
  assert.equal(modelDrafts,1);assert.equal(resumed,0);
  attempts=10;conversation.workflowVersion++;
  render();h.flush();await settle();
  assert.ok(hasText(render(),'All drafts used today'));
  assert.equal(button(render(),'Draft once'),undefined);
  assert.equal(requested,2);
});

test('desktop shows one stale suggested reply with the inline note and a primary Update draft action',()=>{
  const h=hooks();let refreshed=0;
  const app={'../lib/app-state':{useApp:()=>({status:'online',palette:{}})},'../lib/theme':{fonts:{}},'./ui':{Button:'button'}};
  const native={'react-native':{View:'view',Text:'text',TextInput:'input'}};
  const {DraftCard}=load('components/draft-card.tsx',{...app,...native,react:h.react,'@replybot/core/contracts':{},'../lib/api':{},'./outgoing-status':{}});
  const {DesktopDraftDock}=load('components/desktop-draft-dock.tsx',{...app,...native,
    '../lib/draft-budget':{useDraftBudget:()=>null},'./draft-card':{DraftCard},
  });
  const draft={id:'stale',state:'stale',conversationId:'chat',action:{kind:'text',text:'Original'}};
  const tree=DesktopDraftDock({conversation:{id:'chat',mode:'draft_only'},draft,newMessages:true,
    open:true,sourceReady:true,canDraft:true,onDraft:()=>refreshed++});
  const cards=nodes(tree).filter(node=>node.type===DraftCard);
  assert.equal(cards.length,1);
  assert.equal(hasText(tree,'Newer messages aren’t in this draft.'),false);
  const card=h.render(()=>DraftCard(cards[0].props));
  assert.ok(hasText(card,'Suggested reply'));
  assert.ok(hasText(card,'Newer messages aren’t in this draft.'));
  assert.ok(hasText(card,'Original'));
  assert.equal(hasText(card,'Not sent'),false);
  assert.equal(button(card,'Edit'),undefined);
  assert.ok(button(card,'Send anyway').props.secondary);
  assert.ok(button(card,'Dismiss'));
  const update=button(card,'Update draft');
  assert.ok(!update.props.secondary);
  assert.equal(refreshed,0);
  update.props.onPress();
  assert.equal(refreshed,1);
});

test('desktop reactions keep their anchor when expanded, search, and toggle your current emoji off',()=>{
  const h=hooks(),reactions=[];
  const {DesktopReactions}=load('components/desktop-reactions.tsx',{
    react:h.react,'react-native':{View:'view',Text:'text',Pressable:'pressable',Modal:'modal',ScrollView:'scroll',TextInput:'input',useWindowDimensions:()=>({width:1280,height:800})},
    'lucide-react-native':{},'@replybot/core/contracts':{SingleEmoji:{safeParse:()=>({success:false})}},
    '../lib/message-reactions':{groupMessageReactions:()=>[{emoji:'❤️',actors:['You']}]},'../lib/theme':{fonts:{}},
  });
  const render=()=>h.render(()=>DesktopReactions({anchor:{x:330,y:400,width:32,height:32},palette:{},message:{},recent:[],onReact:emoji=>reactions.push(emoji)}));
  const rail=tree=>nodes(tree).find(node=>node.props?.testID==='quick-reactions').props.style;
  const first=render();
  label(first,'React ❤️').props.onPress();
  assert.deepEqual(reactions,['']);
  label(first,'More reactions').props.onPress();
  const expanded=render();
  assert.equal(rail(first).top,rail(expanded).top);assert.equal(rail(first).left,rail(expanded).left);
  label(expanded,'Search reactions').props.onChangeText('fire');
  label(render(),'React 🔥').props.onPress();
  assert.deepEqual(reactions,['','🔥']);
});

test('a stale draft can be dismissed when its source is missing, without enabling a send',async()=>{
  const h=hooks(),calls=[];let resolved;
  const draft={id:'old',state:'stale',revision:1,action:{kind:'text',text:'Original'}};
  const client={};
  const {DraftCard}=load('components/draft-card.tsx',{
    react:h.react,'react-native':{View:'view',Text:'text',TextInput:'input'},'@replybot/core/contracts':{},
    '../lib/app-state':{useApp:()=>({palette:{},status:'online',client,mutate:async(_path,_schema,payload)=>{
      calls.push(payload.operation);return {draft:{...draft,state:'dismissed'}};
    }})},'../lib/api':{ApiError:class extends Error{}},'../lib/theme':{fonts:{}},
    './ui':{Button:'button'},'./outgoing-status':{OutboxStatus:'outbox'},
  });
  const tree=h.render(()=>DraftCard({draft,compact:true,sourceReady:false,onResolved:id=>{resolved=id;}}));
  assert.equal(button(tree,'Send anyway'),undefined);
  assert.equal(button(tree,'Dismiss').props.disabled,false);
  button(tree,'Dismiss').props.onPress();await settle();
  assert.deepEqual(calls,['dismiss']);assert.equal(resolved,'old');
});

test('send edited desktop draft approves only the server-acknowledged revision',async()=>{
  const h=hooks(),calls=[];let resolved;
  const draft={id:'draft',state:'pending',revision:1,action:{kind:'text',text:'Original'}};
  const client={};
  const {DraftCard}=load('components/draft-card.tsx',{
    react:h.react,'react-native':{View:'view',Text:'text',TextInput:'input'},'@replybot/core/contracts':{},
    '../lib/app-state':{useApp:()=>({palette:{},status:'online',client,mutate:async(_path,_schema,payload)=>{
      calls.push(payload);
      return payload.operation==='edit' ? {draft:{...draft,revision:2,action:payload.action}} : {outbox:{state:'accepted'}};
    }})},'../lib/api':{ApiError:class extends Error{}},'../lib/theme':{fonts:{}},
    './ui':{Button:'button'},'./outgoing-status':{OutboxStatus:'outbox'},
  });
  const render=()=>h.render(()=>DraftCard({draft,compact:true,onResolved:id=>{resolved=id;}}));
  button(render(),'Edit').props.onPress();
  label(render(),'Edit draft').props.onChangeText('Owner edit');
  assert.equal(calls.length,0);
  button(render(),'Send edited reply').props.onPress();
  await settle();
  assert.equal(calls[0].action.text,'Owner edit');
  assert.deepEqual(calls.map(call=>[call.operation,call.revision]),[['edit',1],['approve',2]]);
  assert.equal(resolved,'draft');
});
