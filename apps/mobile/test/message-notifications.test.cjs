const test=require('node:test');
const assert=require('node:assert/strict');
const {load,hooks}=require('./render-harness.cjs');
const flush=()=>new Promise(resolve=>setImmediate(resolve));

test('Android registers after public sign-in, follows one cold tap and clears registration on permission loss',async()=>{
  const h=hooks(),listeners=new Map(),tokens=[],opened=[];
  const listen=name=>fn=>{listeners.set(name,fn);return {remove:()=>listeners.delete(name)};};
  let granted=false,reads=0,cleared=0,prompts=0,lookups=0;
  class ApiError extends Error{constructor(code){super(code);this.code=code;}}
  const errors=[];
  const expired='cd53f477-c0be-4387-86c9-452cabc34a10';
  const alertId='ad53f477-c0be-4387-86c9-452cabc34a10';
  const response={notification:{request:{content:{data:{alertId}}}}};
  let saved=response;
  const app={publicAccess:false,status:'online',client:{scope:{},async request(path,schema,body){
    if(body){tokens.push(body.token);return schema.parse({ok:true});}
    if(path.endsWith(expired))throw new ApiError('notification_expired');
    assert.equal(path,'/v1/android/notifications/'+alertId);
    if(++lookups===1)await new Promise(resolve=>setImmediate(resolve));
    return schema.parse({conversationId:'chat'});
  }},reportError:e=>errors.push(e),refresh:async()=>{}};
  const {useMessageNotifications}=load('lib/message-notifications.android.ts',{
    react:h.react,'./api':{ApiError},zod:require('zod'),'./app-state':{useApp:()=>app},
    'expo-router':{useRouter:()=>({push:r=>opened.push(r.params.id)})},
    'react-native':{AppState:{addEventListener:(name,fn)=>listen(name)(fn)}},
    'expo-notifications':{
      setNotificationHandler(){},AndroidImportance:{HIGH:4},async setNotificationChannelAsync(){},
      getPermissionsAsync:async()=>({granted,status:granted?'granted':'denied',canAskAgain:true}),
      requestPermissionsAsync:async()=>{prompts++;granted=true;return {granted};},getDevicePushTokenAsync:async()=>{reads++;return {data:'first'};},
      addPushTokenListener:listen('rotate'),addNotificationReceivedListener:listen('received'),
      addNotificationResponseReceivedListener:listen('tap'),getLastNotificationResponse:()=>saved,
      clearLastNotificationResponse:()=>{cleared++;saved=null;},
    },
  });
  h.render(useMessageNotifications);h.flush();
  assert.equal(listeners.size,0);
  app.publicAccess=true;
  h.render(useMessageNotifications);
  const [interrupt]=h.flush();
  interrupt();
  h.render(useMessageNotifications);
  const [cleanup]=h.flush();
  await flush();
  listeners.get('tap')(response);
  listeners.get('rotate')({type:'android',data:'second'});
  await flush();
  granted=false;
  listeners.get('change')('active');
  await flush();
  assert.deepEqual(tokens,['first','second',null]);
  assert.equal(prompts,1);assert.equal(lookups,2);assert.equal(reads,1);
  assert.deepEqual(opened,['chat']);
  assert.equal(cleared,1);
  const stale={notification:{request:{content:{data:{alertId:expired}}}}};
  saved=stale;
  listeners.get('tap')(stale);
  saved=response; // Expo has stored the newer tap before its JS callback arrives.
  await flush();
  listeners.get('tap')(stale);await flush();
  assert.equal(cleared,1);assert.equal(saved,response);assert.equal(errors.length,1);
  cleanup();
  assert.equal(listeners.size,0);
});
