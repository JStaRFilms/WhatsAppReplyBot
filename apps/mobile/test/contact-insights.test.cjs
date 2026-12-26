const test=require('node:test');
const assert=require('node:assert/strict');
const {load,nodes,label,deferred}=require('./render-harness.cjs');
const {lifecycleHooks}=require('./lifecycle-harness.cjs');
const {core}=require('./profile-fixture.cjs');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const copy=tree=>nodes(tree).filter(n=>n.type==='text').flatMap(n=>n.props.children).join(' ').replace(/\s+/g,' ');
const button=(tree,name)=>nodes(tree).find(n=>n.props?.label===name).props;
const counts=total=>({total,byDirection:{inbound:0,outbound:total},byAuthorship:{owner_written:0,assistant_written:0,owner_edited_assistant:total,contact_written:0,unknown:0}});
const data={asOf:Date.UTC(2026,5,12,1),coverage:'partial',today:counts(1),month:counts(2),recorded:counts(6),
  recent:[12,1,0,-1,-2,-3].map(day=>({occurredAt:Date.UTC(2026,5,day),direction:'outbound',authorship:'owner_edited_assistant',receipt:null}))};
test('period buttons expose their pressed or selected state and keep a 44px target',async()=>{
  for(const os of ['web','android']){
    const {Button}=load('components/ui.tsx',{react:{},'react-native':{Pressable:'pressable',Text:'text'},'react-native-safe-area-context':{},
      '../lib/app-state':{useApp:()=>({palette:{}})},'../lib/theme':{fonts:{}}},{process:{env:{EXPO_OS:os}}});
    const {render,h,calls}=fixture();render();calls[0].resolve(data);
    await settle();
    for(const name of ['Today','Recorded']){
      const {props}=Button(button(render(),name));
      assert.equal(os==='web' ? props['aria-pressed'] : props.accessibilityState.selected,name==='Recorded');
      assert.equal(props.style[1].minHeight,44);
    }
    h.unmount();
  }
});

function fixture(){
  const h=lifecycleHooks(),calls=[];
  const app={status:'online',acceptedScope:{accountId:'a'},sessionKey:'one',client:{request(path,schema,payload,signal){
    const response=deferred();calls.push({path,payload,signal,...response});return response.promise.then(value=>schema.parse(value));
  }}};
  const {ContactInsightsDetails}=load('components/contact-insights.tsx',{react:h.react,'react-native':{Text:'text',View:'view'},
    '@replybot/core/api':core,'../lib/app-state':{useApp:()=>app},'../lib/theme':{fonts:{}},'./ui':{Button:'button'}},{AbortController});
  const render=()=>h.commit(()=>ContactInsightsDetails({conversation:{id:'chat/1',accountId:'a'},colors:{},desktop:false,focusHeading:()=>{}}));
  return {app,calls,render,h};
}

test('scoped GET defaults to Recorded and filters activity and paired counts at UTC day and month boundaries',async()=>{
  const {render,calls,h}=fixture();
  assert.equal(copy(render()),'Loading insights…');assert.equal(calls[0].path,'/v1/conversations/chat%2F1/insights');assert.equal(calls[0].payload,undefined);
  calls[0].resolve(data);await settle();
  assert.equal(button(render(),'Recorded').selected,true);
  for(const [name,total,totalLabel] of [['Recorded',6,'Recorded messages'],['This month',2,'Messages this month'],['Today',1,'Messages today']]){
    button(render(),name).onPress();const tree=render();
    assert.equal(button(tree,name).selected,true);assert.match(copy(tree),/Partial coverage.*Otherme may not have received/);
    for(const key of [totalLabel,'Outgoing','AI drafts you edited'])assert.equal(label(tree,key+': at least '+total).props.accessible,true);
    assert.equal(label(tree,'Incoming: at least 0').props.role,'group');assert.equal(copy(tree).match(/AI draft you edited/g).length,Math.min(5,total));
    assert.match(copy(tree),/12 Jun, 00:00 UTC/);
  }
  assert.equal(calls.length,1);h.unmount();
});

test('partial zero, recorded empty, invalid evidence and retry remain distinct',async()=>{
  const {render,calls,h}=fixture();render();
  const empty={...data,today:counts(0),month:counts(0),recorded:counts(0),recent:[]};
  calls[0].resolve(empty);await settle();assert.match(copy(render()),/not enough history/);assert.doesNotMatch(copy(render()),/No messages|\b0\b/);
  button(render(),'Refresh insights').onPress();assert.equal(copy(render()),'Loading insights…');
  calls[1].resolve({...empty,coverage:'recorded'});await settle();assert.match(copy(render()),/No messages recorded for this period.*Otherme may not have received/);
  button(render(),'Refresh insights').onPress();render();calls[2].resolve({});await settle();assert.equal(copy(render()),'Could not load insights.');
  button(render(),'Retry').onPress();render();calls[3].resolve(data);await settle();assert.match(copy(render()),/Who wrote them/);h.unmount();
});

test('offline and mismatched accounts cannot read, and profile switches discard pending and displayed results',async()=>{
  const {render,calls,app,h}=fixture();app.status='offline';assert.equal(copy(render()),'Connect to Otherme to see contact insights.');
  app.status='online';app.acceptedScope.accountId='b';assert.equal(copy(render()),'Could not load insights.');assert.equal(calls.length,0);
  app.acceptedScope.accountId='a';render();app.sessionKey='two';render();assert.equal(calls[0].signal.aborted,true);
  calls[0].resolve(data);await settle();assert.equal(copy(render()),'Loading insights…');
  calls[1].resolve(data);await settle();assert.match(copy(render()),/Who wrote them/);
  app.sessionKey='three';assert.equal(copy(render()),'Loading insights…');h.unmount();assert.equal(calls[2].signal.aborted,true);
});
