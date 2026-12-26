const test=require('node:test');
const assert=require('node:assert/strict');
const {load,nodes,label,deferred}=require('./render-harness.cjs');
const {lifecycleHooks}=require('./lifecycle-harness.cjs');
const {core}=require('./profile-fixture.cjs');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const digest=text=>require('node:crypto').createHash('sha256').update(text).digest('hex');
const source={id:'a',text:'Tea',editedAt:17,direction:'inbound',authorship:'contact_written',source:'live',occurredAt:1};
const entry={id:'a1111111-1111-4111-8111-111111111111',text:'Tea',sourceIds:['a'],kind:'preference',status:'proposed',updatedAt:1};
const off={revision:0,consent:false,memories:[]};
const saved={revision:2,consent:true,memories:[entry]};
function fixture(){
  const h=lifecycleHooks(),calls=[],located=[];
  const request=(path,schema,input,signal)=>{
    const response=deferred();calls.push({path,input,signal,...response});
    return response.promise.then(result=>schema.parse(result));
  };
  const app={client:{request},mutate:request};
  const props={conversationId:'chat/a',colors:{},messages:[source],onLocate:id=>located.push(id)};
  const {ContactMemoryDetails}=load('components/contact-memory.tsx',{react:h.react,'react-native':{View:'view',Text:'text',Pressable:'press',TextInput:'input'},
    '@noble/hashes/sha2':require('@noble/hashes/sha2'),'@noble/hashes/utils':require('@noble/hashes/utils'),
    '@replybot/core/api':core,'../lib/app-state':{useApp:()=>app},'../lib/uuid':{randomUUID:()=>`request-${calls.length}`},'../lib/theme':{fonts:{}},'./ui':{Button:'button'}},{AbortController,crypto:{}});
  const render=()=>h.commit(()=>ContactMemoryDetails(props));
  const button=name=>{const b=nodes(render()).find(n=>n.props?.label===name);assert.ok(b,'missing '+name);return b.props;};
  const press=name=>{const b=button(name);assert.ok(!b.disabled);b.onPress();};
  const resolve=async data=>{calls.at(-1).resolve(data);await settle();render();};
  render();return {h,calls,app,props,located,render,button,press,resolve};
}

test('without crypto.subtle, proposals reach POST with the reviewed digest and edits use the displayed revision',async()=>{
  const {h,calls,props,located,render,button,press,resolve}=fixture();
  assert.equal(calls[0].path,'/v1/conversations/chat%2Fa/memories');assert.equal(calls[0].input,undefined);
  await resolve(off);press('Enable memory');assert.equal(calls[1].input.consent,true);
  await resolve({...off,revision:1,consent:true});
  props.messages=[source,...[{deleted:true},{source:'unknown'},{statusReply:true},{media:{viewOnce:true}},{reaction:'x'},{contentState:'partial'},
    {authorship:'assistant_written',direction:'outbound'},{text:'  '}].map((fields,i)=>({...source,id:String(i),...fields}))];
  press('Add from chat');const options=nodes(render()).filter(n=>n.type==='press');assert.equal(options.length,1);
  options[0].props.onPress();press('Preference');const edit=value=>label(render(),'Memory text').props.onChangeText(value);
  edit('x'.repeat(501));assert.ok(button('Propose memory').disabled);edit('Green tea');
  props.messages=[];assert.equal(nodes(render()).some(n=>n.type==='input'),false);props.messages=[source];
  const submit=button('Propose memory');submit.onPress();submit.onPress();await settle();assert.equal(calls.length,3);
  assert.deepEqual(JSON.parse(JSON.stringify(calls[2].input)),{action:'propose',text:'Green tea',kind:'preference',sourceIds:['a'],sourceVersions:[digest('["a","Tea",17]')],requestId:'request-2',expectedRevision:1});
  await resolve(saved);press('View source');assert.deepEqual(located,['a']);press('Correct');edit('Mint tea');press('Save correction');
  assert.equal(calls[3].input.text,'Mint tea');const corrected={...entry,text:'Mint tea'};
  await resolve({...saved,revision:3,memories:[corrected]});press('Confirm');
  await resolve({...saved,revision:4,memories:[{...corrected,status:'confirmed'}]});
  assert.ok(!nodes(render()).some(n=>n.props?.label==='Confirm'));press('Delete');assert.equal(calls.length,5);press('Delete permanently');
  assert.deepEqual(calls.slice(3).map(c=>[c.input.action,c.input.id,c.input.expectedRevision]),[['correct',entry.id,2],['confirm',entry.id,3],['delete',entry.id,4]]);
  h.unmount();
});

test('reject removes a proposal and disabling needs a separate erase confirmation',async()=>{
  const {h,calls,press,resolve}=fixture();await resolve(saved);press('Reject');assert.equal(calls[1].input.action,'reject');
  await resolve({...saved,revision:3,memories:[]});press('Turn off memory');press('Cancel');assert.equal(calls.length,2);
  press('Turn off memory');press('Erase all and turn off');assert.equal(calls[2].input.consent,false);assert.equal(calls[2].input.expectedRevision,3);
  await resolve(off);h.unmount();
});

test('read failure and revision conflict require a fresh read, never an automatic write',async()=>{
  const {h,calls,press,resolve,render}=fixture();calls[0].reject(new Error());await settle();press('Reload memory');render();await resolve(saved);
  press('Confirm');calls[2].reject({code:'memory_revision_conflict'});await settle();
  assert.match(nodes(render()).find(n=>n.props?.accessibilityRole==='alert').props.children,/Memory changed/);
  assert.equal(calls.length,3);press('Reload memory');render();await resolve({...saved,revision:8});press('Confirm');assert.equal(calls[4].input.expectedRevision,8);h.unmount();
});

test('account and chat changes discard pending reads, editors and late writes',async()=>{
  const {h,calls,app,props,press,button,resolve,render}=fixture();app.client={...app.client};render();assert.ok(calls[0].signal.aborted);
  await resolve(saved);calls[0].resolve(off);await settle();press('Correct');press('Save correction');
  props.conversationId='other';render();assert.equal(calls[3].path,'/v1/conversations/other/memories');
  await resolve(off);calls[2].resolve(saved);await settle();button('Enable memory');h.unmount();assert.ok(calls[3].signal.aborted);
});
