const test=require('node:test');
const assert=require('node:assert/strict');
const {load,nodes,label,deferred}=require('./render-harness.cjs');
const {lifecycleHooks}=require('./lifecycle-harness.cjs');
const {core,apiFixture}=require('./profile-fixture.cjs');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const initial={text:'',revision:0,replyEnabled:false};
const saved={...initial,text:'Short replies',revision:2};

function fixture(data=initial){
  let hooks=lifecycleHooks(),id='chat',serial=0;
  const reads=[],posts=[],api=apiFixture(()=>assert.fail('No network'));
  const app={client:{baseUrl:'https://synthetic.test',scope:{profileId:'original',accountId:'a',revision:1},request:async(path,schema,body,signal)=>{
    assert.equal(body,undefined);reads.push({path,signal});return schema.parse(await data);
  }},mutate:async(path,schema,body)=>{
    const request=deferred();posts.push({path,...body,...request});return schema.parse(await request.promise);
  }};
  const {WritingGuidanceDetails}=load('components/writing-guidance.tsx',{
    react:{useLayoutEffect:(...args)=>hooks.react.useLayoutEffect(...args),useState:v=>hooks.react.useState(v),useRef:v=>hooks.react.useRef(v)},
    'react-native':{View:'view',Text:'text',TextInput:'input'},'./ui':{Button:'button'},'../lib/theme':{fonts:{}},
    '../lib/app-state':{useApp:()=>app},'../lib/uuid':{randomUUID:()=>`id-${++serial}`},'../lib/api':api,'@replybot/core/api':core,
  },{AbortController,URL});
  const render=()=>hooks.commit(()=>WritingGuidanceDetails({conversationId:id,contactId:'contact/'+id,colors:{}}));
  const button=name=>{const node=nodes(render()).find(n=>n.props?.label===name);assert.ok(node,name);return node.props;};
  const press=name=>{const b=button(name);assert.ok(!b.disabled,name);b.onPress();};
  const input=()=>label(render(),'Writing guidance').props;
  const copy=()=>nodes(render()).filter(n=>n.type==='text').flatMap(n=>n.props.children).join('');
  render();
  return {api,reads,posts,render,button,press,input,copy,reconnect:(baseUrl=app.client.baseUrl)=>{app.client={...app.client,baseUrl,scope:{...app.client.scope}};render();},change:value=>{data=value;},
    switchChat:(next,value)=>{data=value;id=next;render();},reopen:()=>{hooks.unmount();hooks=lifecycleHooks();render();},close:()=>hooks.unmount()};
}

test('store text, opt in, turn off, confirm clear and save again without restoring use',async()=>{
  const f=fixture();await settle();
  assert.match(f.copy(),/AI provider/);assert.equal(f.button('Allow use in replies').disabled,true);
  for(const invalid of [' ','a'.repeat(1001),'😀'.repeat(501),'\u0000']){
    f.input().onChangeText(invalid);assert.equal(f.button('Save guidance').disabled,true);
  }
  const text='😀'.repeat(500);f.input().onChangeText(text);
  assert.equal(f.button('Allow use in replies').disabled,true);assert.equal(f.posts.length,0);
  const action=async(name,value,replyEnabled)=>{
    const index=f.posts.length,button=f.button(name);assert.equal(button.disabled,false);
    button.onPress();button.onPress();assert.equal(f.posts.length,index+1);
    const {path,text,expectedRevision,requestId,resolve,...post}=f.posts[index];
    assert.equal(path,'/v1/conversations/chat/writing-guidance?contactId=contact%2Fchat');assert.equal(path,f.reads[0].path);assert.equal(text,value);
    assert.equal(expectedRevision,index);assert.equal(post.replyEnabled,replyEnabled);assert.equal(requestId,`id-${index+1}`);
    resolve({text,replyEnabled,revision:index+1});await settle();
  };
  await action('Save guidance',text,false);await action('Allow use in replies',text,true);
  f.input().onChangeText('Local edit');await action('Turn off use in replies',text,false);
  assert.equal(f.input().value,'Local edit');await action('Save guidance','Local edit',false);
  await action('Allow use in replies','Local edit',true);
  f.press('Clear guidance');f.press('Cancel');assert.equal(f.posts.length,5);
  f.press('Clear guidance');await action('Confirm clear','',false);
  f.input().onChangeText('New');await action('Save guidance','New',false);f.close();
});

test('ignore stale reads, writes and callbacks after changing chat or closing the sheet',async()=>{
  const late=deferred(),f=fixture(late.promise);
  f.switchChat('next',saved);await settle();assert.ok(f.reads[0].signal.aborted);
  late.resolve(initial);await settle();assert.equal(f.input().value,saved.text);
  const enable=f.button('Allow use in replies').onPress;
  enable();f.switchChat('third',initial);await settle();enable();
  f.posts[0].resolve({...saved,replyEnabled:true,revision:3});await settle();
  assert.equal(f.input().value,'');assert.equal(f.posts.length,1);
  f.input().onChangeText('Never submit');const stale=f.button('Save guidance').onPress;
  f.close();stale();assert.equal(f.posts.length,1);
});

test('reopen waits for a delayed enable; a stale GET after timeout requires explicit fenced disable',async()=>{
  const f=fixture(saved);await settle();f.press('Allow use in replies');f.reopen();await settle();
  assert.equal(f.reads.length,1);assert.match(f.copy(),/Loading/);
  f.posts[0].reject(new f.api.UnconfirmedMutationError());await settle();
  assert.match(f.copy(),/may still go through/);assert.equal(f.posts.length,1);
  f.reconnect();await settle();assert.match(f.copy(),/may still go through/);
  f.reconnect('https://synthetic.test/other');await settle();assert.match(f.copy(),/Off/);
  f.reconnect('https://SYNTHETIC.test:443/');await settle();assert.match(f.copy(),/may still go through/);
  f.press('Reload saved guidance');f.render();await settle();assert.equal(f.posts.length,1);
  f.press('Turn off use in replies');const off=f.posts[1];
  assert.equal(off.replyEnabled,false);assert.equal(off.expectedRevision,2);assert.equal(off.text,saved.text);
  assert.notEqual(off.requestId,f.posts[0].requestId);
  off.reject(new f.api.ApiError('writing_guidance_revision_conflict'));await settle();
  assert.match(f.copy(),/changed elsewhere/);f.change({...saved,revision:3,replyEnabled:true});
  f.press('Reload saved guidance');f.render();await settle();assert.match(f.copy(),/On/);
  f.press('Turn off use in replies');assert.equal(f.posts[2].expectedRevision,3);
  f.posts[2].resolve({...saved,revision:4});await settle();assert.match(f.copy(),/Off/);f.close();
});

test('explicit off advances the original fence even if the latest read still says off',async()=>{
  const f=fixture(saved);await settle();f.press('Allow use in replies');
  f.posts[0].reject(new f.api.UnconfirmedMutationError());await settle();
  f.press('Reload saved guidance');f.render();await settle();
  f.press('Turn off use in replies');assert.equal(f.posts[1].expectedRevision,2);
  assert.equal(f.posts[1].replyEnabled,false);assert.equal(f.posts[1].text,saved.text);
  f.posts[1].resolve({...saved,revision:3});await settle();
  assert.equal(f.button('Allow use in replies').disabled,false);
  assert.equal(f.posts.length,2);f.close();
});

test('an unconfirmed text save is never retried, even when reopening before a late commit',async()=>{
  const f=fixture();await settle();f.input().onChangeText(saved.text);f.press('Save guidance');
  f.posts[0].reject(new f.api.UnconfirmedMutationError());await settle();assert.match(f.copy(),/Nothing was retried/);
  assert.match(f.copy(),/Short replies/);f.reopen();await settle();assert.match(f.copy(),/may still go through/);
  f.change(saved);f.press('Reload saved guidance');f.render();await settle();
  assert.equal(f.input().value,saved.text);assert.equal(f.posts.length,1);f.close();
});
