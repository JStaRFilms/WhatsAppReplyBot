const test = require('node:test');
const assert = require('node:assert/strict');
const { load, nodes, label, deferred } = require('./render-harness.cjs');
const { lifecycleHooks } = require('./lifecycle-harness.cjs');
const { core, apiFixture } = require('./profile-fixture.cjs');
const api = apiFixture(() => assert.fail('Unexpected network request'));
const settle = () => new Promise(resolve => setImmediate(resolve));
const source = { conversationId:'chat', memberId:'member', contactId:'person', messageId:'message',
  displayVersion:'a'.repeat(64), sourceVersion:'verified' };
const originalZone = process.env.TZ;
test.afterEach(() => {
  if (originalZone === undefined) delete process.env.TZ;
  else process.env.TZ = originalZone;
});

function editor(target = {source}) {
  const hooks = lifecycleHooks();
  const writes = [], events = [];
  let serial = 0;
  const client = {mutateTask(input) {
    const request = deferred();
    writes.push({input,...request});
    return request.promise;
  }};
  const {TaskEditor} = load('components/task-editor.tsx', {
    react:hooks.react, 'react-native':{View:'view',Text:'text',TextInput:'input'}, './ui':{Button:'button'},
    '../lib/app-state':{useApp:()=>({client,palette:{}})}, '../lib/theme':{fonts:{}}, '../lib/api':api,
    '../lib/task-time':load('lib/task-time.ts'), '../lib/uuid':{randomUUID:()=>`save-${++serial}`}, '@replybot/core/api':core,
  });
  const render = () => hooks.commit(()=>TaskEditor({target,onSaved:()=>events.push('saved'),onCancel:()=>events.push('cancel')}));
  const button = name => {
    const node = nodes(render()).find(n=>n.props?.label===name);
    assert.ok(node,name);
    return node.props;
  };
  const input = name => label(render(),name).props;
  const press = name => { const b=button(name); assert.ok(!b.disabled,name); b.onPress(); };
  const copy = () => nodes(render()).filter(n=>n.type==='text').flatMap(n=>n.props.children).join('');
  return {writes,events,button,press,input,copy,close:hooks.unmount,
    text:value=>input('Task text').onChangeText(value),date:value=>input('Date, YYYY-MM-DD').onChangeText(value),
    time:value=>input('Time, HH:MM, 24-hour').onChangeText(value)};
}

test('create starts blank and cancellation discards invalid or unsaved text',()=>{
  const f=editor();
  assert.equal(f.input('Task text').value,'');
  for(const value of ['   ','x'.repeat(501),'😀'.repeat(376),'a\0b']){
    f.text(value);
    assert.equal(f.button('Save task').disabled,true);
  }
  f.text('Call back');
  const save=f.button('Save task');
  f.press('Cancel');
  save.onPress();
  assert.deepEqual(f.events,['cancel']);
  assert.equal(f.writes.length,0);
});

test('reject skipped and repeated times and recheck the displayed offset at save',async()=>{
  process.env.TZ='America/New_York';
  const f=editor();
  f.text('  Call back  ');f.press('Add deadline');
  for(const [date,time] of [['2024-02-30','12:00'],['2024-03-10','02:30'],['2024-11-03','01:30']]){
    f.date(date);f.time(time);
    assert.equal(f.button('Save task').disabled,true);
  }
  assert.match(f.copy(),/occurs twice/);
  f.time('03:30');
  assert.match(f.copy(),/2024-11-03 03:30 UTC-05:00/);
  const save=f.button('Save task');
  process.env.TZ='Asia/Kathmandu';
  save.onPress();
  assert.equal(f.writes.length,0);
  assert.match(f.copy(),/2024-11-03 03:30 UTC\+05:45/);
  assert.match(f.copy(),/local time changed/);
  f.press('Save task');
  assert.deepEqual(structuredClone(f.writes[0].input),{action:'create',source,requestId:'save-1',text:'Call back',dueAt:Date.UTC(2024,10,2,21,45)});
  f.writes[0].resolve();await settle();
  assert.deepEqual(f.events,['saved']);
});

test('editing a repeated hour preserves the exact instant unless changed or removed',()=>{
  process.env.TZ='America/New_York';
  const task={id:'ada6cc6e-e768-425f-b9b5-d574aeeed994',revision:4,text:'Call',dueAt:Date.UTC(2024,10,3,6,30,17,50)};
  for(const dueAt of [task.dueAt,null,Date.UTC(2024,10,3,8)]){
    const f=editor({task});
    assert.equal(f.input('Task text').value,'Call');
    assert.match(f.copy(),/01:30 UTC-05:00/);
    f.text('Call Pat');
    if(dueAt===null)f.press('Remove deadline');
    else if(dueAt!==task.dueAt){f.press('Change deadline');f.time('03:00');}
    f.press('Save task');
    assert.deepEqual({...f.writes[0].input},{action:'update',id:task.id,expectedRevision:4,requestId:'save-1',text:'Call Pat',dueAt});
  }
});

test('only explicit retry replays an uncertain write, even across a zone change',async()=>{
  process.env.TZ='UTC';
  const f=editor();
  f.text('Call');f.press('Add deadline');f.date('2027-01-01');f.time('12:00');
  const save=f.button('Save task');
  save.onPress();save.onPress();
  assert.equal(f.writes.length,1);
  f.writes[0].reject(new api.UnconfirmedMutationError());await settle();
  process.env.TZ='Asia/Tokyo';
  assert.match(f.copy(),/21:00 UTC\+09:00/);
  assert.equal(f.input('Task text').editable,false);
  save.onPress();
  assert.equal(f.writes.length,1);
  const retry=f.button('Retry save');
  retry.onPress();retry.onPress();
  assert.equal(f.writes.length,2);
  assert.equal(f.writes[1].input,f.writes[0].input);
  f.close();f.writes[1].resolve();await settle();
  assert.deepEqual(f.events,[]);
});

test('a rejected duplicate can be corrected and submitted as a distinct task',async()=>{
  const f=editor();
  f.text('Call');f.press('Save task');
  f.writes[0].reject(new api.ApiError('task_duplicate'));await settle();
  assert.match(f.copy(),/already saved/);
  f.text('Email');f.press('Save task');
  assert.equal(f.writes[1].input.text,'Email');
  assert.equal(f.writes[1].input.dueAt,null);
  assert.notEqual(f.writes[1].input.requestId,f.writes[0].input.requestId);
});
