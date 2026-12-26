const test=require('node:test');
const assert=require('node:assert/strict');
const {z}=require('zod');
const {load,hooks,nodes,label,deferred}=require('./render-harness.cjs');
const {core,scope,descriptor,snapshot,json,apiFixture,providerFixture}=require('./profile-fixture.cjs');
const settle=()=>new Promise(resolve=>setImmediate(resolve));
const button=(tree,value)=>{const found=nodes(tree).find(n=>n.props?.label===value);assert.ok(found,'Missing '+value);return found;};
const text=tree=>JSON.stringify(tree);

function whatsappFixture({platform='android',capabilities,display,initial}={}){
  const h=hooks(),calls=[],timers=[];
  const a=scope(),base={state:'qr',qr:'synthetic-qr',error:null,historyMessages:0};
  let handle=async()=>initial ?? {...base,state:'disconnected',qr:null};
  const app={snapshot:{...snapshot(a),demo:false},palette:{},status:'online',discovery:{...descriptor(a),capabilities},
    client:{request:(_path,_schema,_payload,signal)=>handle(signal)},
    perform:async(path,schema,payload)=>{calls.push({path,payload});return schema.parse({...base,...(display?{pcDisplay:{requestId:payload.requestId,state:display}}:{})});}};
  const component=load('components/whatsapp-connection.tsx',{'react':h.react,'react-native':{Text:'text',View:'view'},'expo-image':{Image:'image'},'zod':{z},'@replybot/core/api':core,
    '../lib/app-state':{useApp:()=>app},'../lib/uuid':{randomUUID:()=> 'synthetic-qr-request'},'../lib/theme':{fonts:{}},'./ui':{Button:'button'}},
    {AbortController,process:{env:{EXPO_OS:platform}},setInterval:fn=>{timers.push(fn);return timers.length;},clearInterval(){}});
  return{app,h,calls,timers,render:()=>h.render(component.WhatsAppConnection),respond:fn=>{handle=fn;}};
}

test('session opts into capabilities, accepts a legacy response and preserves old-service upgrade errors',async()=>{
  const capabilities={pcQrDisplay:true,desktopBrowser:true,conversationContinuity:true},calls=[];
  const api=apiFixture(async url=>{
    calls.push(url);
    const query=new URL(url).searchParams;
    return json({...descriptor(scope()),...(query.get('capabilities')==='1'?{capabilities:{pcQrDisplay:true,desktopBrowser:true,
      ...(query.get('continuity')==='1'?{conversationContinuity:true}:{})}}:{})});
  });
  const current=await new api.ApiClient('http://synthetic.local','synthetic-token').session();
  assert.deepEqual(current.capabilities,capabilities);assert.equal(current.protocol,2);
  assert.equal(new URL(calls[0]).pathname,'/v1/session');
  assert.equal(new URL(calls[0]).searchParams.get('capabilities'),'1');
  assert.equal(new URL(calls[0]).searchParams.get('continuity'),'1');
  assert.equal(new URL(calls[0]).searchParams.get('writingGuidance'),'1');
  const supported=apiFixture(async()=>json({...descriptor(scope()),capabilities:{writingGuidance:true}}));
  assert.equal((await new supported.ApiClient('http://synthetic.local','synthetic-token').session()).capabilities.writingGuidance,true);
  const legacy=apiFixture(async()=>json(descriptor(scope())));
  assert.equal((await new legacy.ApiClient('http://synthetic.local','synthetic-token').session()).capabilities,undefined);
  const outdated=apiFixture(async()=>json({error:'not_found'},404));
  await assert.rejects(new outdated.ApiClient('http://synthetic.local','synthetic-token').session(),error=>error.code==='client_upgrade_required');
});

test('PC QR intent requires advertised native capability, one mutation, and ready does not promise visible pixels',async()=>{
  for(const capabilities of [undefined,{pcQrDisplay:false},{pcQrDisplay:true}]){
    const f=whatsappFixture({capabilities,display:capabilities?.pcQrDisplay?'ready':undefined});
    f.render();f.h.flush();await settle();const tree=f.render();
    button(tree,'Link WhatsApp').props.onPress();button(tree,'Link WhatsApp').props.onPress();await settle();
    assert.equal(f.calls.length,1);assert.equal(f.calls[0].path,'/v1/whatsapp/connect?pairing=1');
    assert.equal(f.calls[0].payload.displayOnPc,capabilities?.pcQrDisplay?true:undefined);
    assert.equal(f.calls[0].payload.confirm,true);assert.equal(f.calls[0].payload.requestId,'synthetic-qr-request');
    const result=f.render();assert.equal(button(result,'Link WhatsApp').props.disabled,true);
    if(capabilities?.pcQrDisplay){assert.match(text(result),/accepted the QR viewer launch/);assert.match(text(result),/If no QR appears/);assert.doesNotMatch(text(result),/QR is displayed/);}
    else assert.match(text(result),/press P in the Otherme launcher/);
  }
});

test('missing display result and each explicit display state have honest fallback copy',async()=>{
  for(const display of [undefined,'requested','unavailable','expired']){
    const f=whatsappFixture({capabilities:{pcQrDisplay:true},display});f.render();f.h.flush();await settle();
    button(f.render(),'Link WhatsApp').props.onPress();await settle();const tree=f.render();
    if(display==='requested')assert.match(text(tree),/Waiting for the launcher/);
    else assert.match(text(tree),/press P/i);
    assert.doesNotMatch(text(tree),/accepted the QR viewer launch/);
  }
});

test('polling exposes Cancel during pending Link and a late Link cannot restore its QR',async()=>{
  const f=whatsappFixture(),link=deferred();
  const active={state:'connecting',pairingId:'00000000-0000-4000-8000-000000000001',qr:null,error:null,historyMessages:0};
  f.app.perform=async(path,schema,payload)=>{
    f.calls.push({path,payload});
    return path.includes('/connect')?link.promise:{state:'disconnected',qr:null,error:null,historyMessages:0};
  };
  f.render();f.h.flush();await settle();
  button(f.render(),'Link WhatsApp').props.onPress();
  f.respond(async()=>active);f.timers.at(-1)();await settle();
  const cancel=button(f.render(),'Cancel pairing');
  assert.equal(cancel.props.disabled,false);cancel.props.onPress();await settle();
  assert.equal(f.calls[1].payload.pairingId,active.pairingId);
  link.resolve({...active,state:'qr',qr:'late-qr'});await settle();
  assert.match(text(f.render()),/Not linked/);assert.doesNotMatch(text(f.render()),/Cancel pairing|Waiting for QR scan/);
});

test('expired PC viewer leaves local QR available and Cancel pairing targets only the observed attempt',async()=>{
  const pairingId='00000000-0000-4000-8000-000000000001';
  for(const platform of ['android','web']){
    const f=whatsappFixture({platform,capabilities:{pcQrDisplay:true}});
    f.app.perform=async(path,schema,payload)=>{
      f.calls.push({path,payload});
      return schema.parse({error:null,historyMessages:0,...(path.includes('/connect')
        ?{state:'qr',qr:'synthetic-qr',pairingId,pcDisplay:{state:'expired',requestId:payload.requestId}}
        :{state:'disconnected',qr:null})});
    };
    f.render();f.h.flush();await settle();button(f.render(),'Link WhatsApp').props.onPress();await settle();
    if(platform==='android'){
      assert.match(text(f.render()),/display request expired/);
      button(f.render(),'Show QR on this device').props.onPress();
    }
    assert.ok(nodes(f.render()).some(n=>n.type==='image'));
    const cancel=button(f.render(),'Cancel pairing');cancel.props.onPress();cancel.props.onPress();await settle();
    assert.equal(f.calls.length,2);assert.equal(f.calls[1].path,'/v1/whatsapp/cancel');
    assert.deepEqual(Object.keys(f.calls[1].payload),['pairingId']);assert.equal(f.calls[1].payload.pairingId,pairingId);
    assert.doesNotMatch(text(f.render()),/synthetic-qr|Cancel pairing/);
  }
});

test('browser renders QR locally without a second viewer request',async()=>{
  const f=whatsappFixture({platform:'web',capabilities:{pcQrDisplay:true}});f.render();f.h.flush();await settle();
  button(f.render(),'Link WhatsApp').props.onPress();await settle();
  assert.equal(f.calls.length,1);assert.equal(f.calls[0].payload.displayOnPc,undefined);
  assert.ok(nodes(f.render()).some(n=>n.type==='image' && n.props.source.uri==='synthetic-qr'));
});

test('superseded WhatsApp polling cannot overwrite acknowledged link response or expose another profile QR',async()=>{
  const f=whatsappFixture({display:'requested',capabilities:{pcQrDisplay:true}}),late=deferred();
  f.respond(()=>late.promise);f.render();const cleanup=f.h.flush();
  button(f.render(),'Link WhatsApp').props.onPress();await settle();
  late.resolve({state:'connected',qr:null,error:null,historyMessages:0});await settle();
  assert.match(text(f.render()),/Waiting for QR scan/);assert.doesNotMatch(text(f.render()),/Disconnect WhatsApp/);
  f.app.status='offline';assert.match(text(f.render()),/Cached WhatsApp status/);assert.ok(!nodes(f.render()).some(n=>n.type==='image'));
  f.app.client={request:async()=>({state:'disconnected',qr:null,error:null,historyMessages:0})};
  assert.doesNotMatch(text(f.render()),/synthetic-qr/);
  cleanup.forEach(fn=>fn());
});

test('WhatsApp read error clears on recovery and polling alone never launches a viewer',async()=>{
  const f=whatsappFixture();f.respond(async()=>{throw new Error('Synthetic read failure');});f.render();f.h.flush();await settle();
  assert.match(text(f.render()),/not current/);f.respond(async()=>({state:'qr',qr:'synthetic-qr',error:null,historyMessages:0}));
  f.timers.at(-1)();await settle();assert.doesNotMatch(text(f.render()),/Synthetic read failure/);assert.equal(f.calls.length,0);
});

test('authenticated PC button stays connected before Continue and while WhatsApp is not linked',async()=>{
  const h=hooks(),calls=[],app={palette:{},themeChoice:'system',baseUrl:'http://synthetic.local',status:'offline',pcStatus:'authenticated',hasSavedCredential:true,snapshot:null,
    connect:async(...args)=>calls.push(args)};
  const component=load('app/(tabs)/settings.tsx',{'react':h.react,'react-native':{Text:'text',TextInput:'input',View:'view'},'zod':{z},
    'expo-router':{useLocalSearchParams:()=>({})},'../../lib/responsive':{useWideLayout:()=>false},
    '../../components/ui':{Page:'page',Button:'button'},'../../lib/app-state':{useApp:()=>app},'../../components/whatsapp-connection':{WhatsAppConnection:'whatsapp'},
    '../../components/ai-usage':{AiUsage:'usage'},'../../components/release-settings':{ReleaseSettings:'release-settings'},'../../components/profile-controls':{ProfileControls:'profiles'},'../../lib/theme':{fonts:{}}},{process:{env:{EXPO_OS:'android'}}});
  const render=()=>h.render(component.default);
  let tree=render();assert.equal(button(tree,'Connected to Otherme').props.disabled,true);
  assert.equal(label(tree,'Service token').props.value,'');assert.equal(label(tree,'Service token').props.secureTextEntry,true);
  assert.match(text(tree),/reuses the saved service token/);
  app.pcStatus='offline';tree=render();
  assert.doesNotMatch(text(tree),/Service token/);
  button(tree,'Advanced: private connection').props.onPress();
  tree=render();button(tree,'Reconnect to Otherme').props.onPress();await settle();assert.deepEqual(calls,[['http://synthetic.local',undefined]]);
  app.pcStatus='auth-required';assert.match(text(render()),/saved service token was not accepted/);button(render(),'Update service connection');
  app.pcStatus='connecting';assert.equal(button(render(),'Connecting…').props.disabled,true);
  app.pcStatus='offline';app.hasSavedCredential=false;assert.match(text(render()),/connect to Tailscale for a private HTTPS address/);
  app.publicAccess=true;app.pcStatus='authenticated';app.hasSavedCredential=true;
  render();h.flush();assert.doesNotMatch(text(render()),/Service token/);
});

test('service strip separates PC auth, profile acceptance, stale cache, WhatsApp link and AI permission',()=>{
  const app={palette:{},pcStatus:'authenticated',acceptedScope:null,profileBusy:false,snapshot:null,snapshotFresh:false};
  const component=load('components/ui.tsx',{'react':hooks().react,'react-native':{},'react-native-safe-area-context':{useSafeAreaInsets:()=>({bottom:0})},'../lib/app-state':{useApp:()=>app},'../lib/theme':{fonts:{}}});
  assert.match(text(component.ServiceStrip()),/Connected to Otherme · Review profile/);
  app.acceptedScope=scope();app.snapshot={...snapshot(scope()),demo:false};app.snapshotFresh=true;
  assert.match(text(component.ServiceStrip()),/WhatsApp disconnected · AI paused/);
  app.pcStatus='offline';app.snapshotFresh=false;assert.match(text(component.ServiceStrip()),/Otherme service unavailable · Cached data/);
  app.pcStatus='auth-required';assert.match(text(component.ServiceStrip()),/Service token needed · Cached data/);
});

test('desktop public build flag uses browser origin; Metro and native keep their separate defaults',()=>{
  const location={origin:'http://127.0.0.1:43219',hostname:'127.0.0.1'};
  const base=env=>providerFixture({appGlobals:{location,process:{env}}}).render().baseUrl;
  assert.equal(base({EXPO_OS:'web',EXPO_PUBLIC_DESKTOP:'1',EXPO_PUBLIC_BACKEND_URL:'http://old-wifi.synthetic:3210'}),location.origin);
  assert.equal(base({EXPO_OS:'web'}),'http://127.0.0.1:3210');
  assert.equal(base({EXPO_OS:'android',EXPO_PUBLIC_DESKTOP:'1',EXPO_PUBLIC_BACKEND_URL:'http://phone.synthetic:43218'}),'http://phone.synthetic:43218');
});

test('owner sign-in stores only a session, keeps profile review and revokes devices independently',async()=>{
  const writes=[],token='s'.repeat(64),a=scope();
  const f=providerFixture({save:async(_,value)=>writes.push(value)});
  f.respond(async call=>{
    assert.equal(new URL(call.url).origin,'https://otherme.jstarstudios.com');
    if(call.path==='/v1/auth/login'){
      assert.equal(call.redirect,'error');
      assert.deepEqual(JSON.parse(call.body),{device:'browser',email:'owner@example.org',password:'synthetic password'});
      return json({token});
    }
    assert.equal(call.headers.Authorization,'Bearer '+token);
    if(call.path==='/v1/session')return json(descriptor(a));
    if(call.path==='/v1/snapshot')return json(snapshot(a));
    return json({ok:true});
  });
  await f.render().signIn(' owner@example.org ','synthetic password');
  assert.equal(f.render().acceptedScope,null);
  await f.render().continueProfile();
  assert.ok(f.render().snapshot);
  assert.ok(writes.every(value=>!value.includes('synthetic password') && !value.includes('owner@example.org')));
  await f.render().signOut(true);
  assert.equal(f.calls.at(-1).path,'/v1/auth/logout-others');
  assert.ok(f.render().snapshot);
  await f.render().signOut(false);
  assert.equal(f.calls.at(-1).path,'/v1/auth/logout');
  assert.equal(f.render().snapshot,null);
  assert.equal(f.render().hasSavedCredential,false);
  assert.equal(writes.at(-1),'');
});

test('failed owner sign-in leaves an existing private connection intact',async()=>{
  const f=providerFixture();await f.connect();
  const original=f.render().snapshot;
  f.respond(async()=>json({error:'invalid'},401));
  await assert.rejects(f.render().signIn('owner@example.org','wrong'),/Check your email/);
  assert.equal(f.render().snapshot,original);
  assert.equal(f.calls.at(-1).headers.Authorization,undefined);
});

test('an expired device cannot claim that it revoked other sessions',async()=>{
  const f=providerFixture();
  f.respond(async()=>json(descriptor(scope())));
  await f.render().connect('https://otherme.jstarstudios.com','synthetic-session');
  f.respond(async()=>json({error:'owner_auth_required'},401));
  await assert.rejects(f.render().signOut(true),{code:'owner_auth_required'});
  await f.render().signOut(false);
  assert.equal(f.render().hasSavedCredential,false);
});
