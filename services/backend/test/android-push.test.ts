import test from 'node:test';
import assert from 'node:assert/strict';
import { OwnerSessions, makeOwnerConfig } from '../src/owner-auth.ts';
import { notification, messagePreview } from '../src/android-push.ts';

test('expired media cannot leak a caption before its access flag updates',()=>{
  const media={kind:'image' as const,access:'available' as const,expiresAt:1,viewOnce:false,description:'Photo',fixture:null};
  assert.equal(messagePreview('Alex',{text:'Private caption',media}).body,'New message');
});

test('new-message alerts hide routing IDs, deduplicate a phone and stop on revocation or expiry', async()=>{
  const input={email:'test@example.com',password:'synthetic password only'};
  let now=100;
  const sessions=new OwnerSessions(await makeOwnerConfig(input.email,input.password),()=>now);
  const login=async(device:'phone'|'browser')=>{
    const {token}=await sessions.login({...input,device},'127.0.0.1');
    const key=sessions.authenticate('Bearer '+token);
    assert.ok(key);
    return key;
  };
  const sent:ReturnType<typeof notification>[]=[];
  const preview=messagePreview('Alex',{text:'Hello\nthere',media:null});
  const notify=(chat='private-contact')=>sessions.notify(chat,preview,async(...args)=>{sent.push(notification(...args));});
  const browser=await login('browser'),first=await login('phone'),second=await login('phone');
  assert.equal(sessions.registerPhone(browser,'token'),false);
  sessions.registerPhone(first,'token');
  sessions.registerPhone(second,'token');
  notify();
  assert.equal(sent.length,1);
  assert.doesNotMatch(JSON.stringify(sent),/private-contact/);
  assert.equal(sessions.alertTarget(sent[0]?.data.alertId ?? ''),'private-contact');
  assert.deepEqual(sent[0]?.notification,{title:'Alex',body:'Hello there'});
  assert.equal(sent[0]?.android.notification.visibility,'PRIVATE');
  notify();notify('another-chat');
  assert.equal(sent[0]?.android.notification.tag,sent[1]?.android.notification.tag);
  assert.equal(sent[0]?.data.tag,sent[1]?.android.notification.tag);
  assert.notEqual(sent[0]?.data.tag,sent[2]?.data.tag);
  assert.notEqual(sent[0]?.data.alertId,sent[1]?.data.alertId);
  sent.splice(1);
  sessions.logout(second);
  notify();
  assert.equal(sent.length,1);
  sessions.registerPhone(first,'rotated');
  notify();
  assert.equal(sent[1]?.token,'rotated');
  sessions.registerPhone(first,null);
  notify();
  sessions.registerPhone(first,'token');
  now+=31*86400000;
  notify();
  assert.equal(sent.length,2);
});
