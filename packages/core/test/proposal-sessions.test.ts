import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CONTEXT_IDLE_MS as idle, historyDigest, SqliteStore, Workflow } from '../src/index.ts';
import { proposalEligibility } from '../src/proposal-eligibility.ts';
import { chat, message } from './fixtures.ts';

const text = 'I prefer evening appointments because I work mornings at the hospital';
const live = (id:string,chatId='c1') => ({...message(id,chatId),text});
function fixture(id='c1',path=':memory:') {
  const store = new SqliteStore(path);
  const clock = {now:5000};
  const flow = new Workflow(store,'a',()=>clock.now);
  store.saveConversation(chat(id));
  flow.setModelConsent(true,'model');
  flow.changeContactMemory(id,{action:'consent',consent:true,expectedRevision:0,requestId:'storage'});
  const enable = (revision=1) => store.memory.setProposalConsent('a',id,true,revision,clock.now);
  return {clock,store,flow,enable};
}

test('offline heuristic rejects owner-only, repeated boilerplate, greetings and completed inputs',()=>{
  const source = {message:live('m'),key:'transport',fingerprint:'v1'};
  for (const line of ['Hey, good morning!', 'ok thanks', '👍', 'yes yes yes yes yes yes yes'])
    assert.equal(proposalEligibility([{...source,message:{...source.message,text:line}}]).state,'insufficient');
  assert.equal(proposalEligibility([{...source,message:{...source.message,direction:'outbound',authorship:'owner_written'}}]).state,'insufficient');
  assert.equal(proposalEligibility([source,{...source,key:'another'}]).state,'insufficient');
  const first = proposalEligibility([source]);
  assert.equal(first.state,'eligible');
  assert.equal(proposalEligibility([source],first.digest).state,'unchanged');
  assert.notEqual(proposalEligibility([{...source,fingerprint:'v2'}]).digest,first.digest);
});

test('observed idle boundary survives restart without a seed or draft and consumes no source claim',()=>{
  const dir = mkdtempSync(join(tmpdir(),'proposal-test-'));
  const path = join(dir,'synthetic.sqlite');
  const {flow,clock,enable,store} = fixture('c1',path);
  try {
    flow.observe(live('before'));
    enable();
    flow.observe(live('first'));
    clock.now += idle-1;
    flow.observe({...live('image'),media:{kind:'image',access:'available',fixture:null,description:'photo',viewOnce:false,expiresAt:null}});
    clock.now += idle-1;
    assert.equal(flow.observe(live('first')),false);
    flow.observe({...live('history'),source:'backfill'});
    flow.observe({...live('old'),source:'replay'});
    flow.observe({...live('repair'),contentRecovered:true});
    flow.observe({...live('edited'),editedAt:42});
    flow.observe({...live('reaction'),reaction:'👍'});
    assert.equal(flow.assessMemoryProposals('c1'),undefined);
    store.close();
    const reopened = new SqliteStore(path);
    try {
      clock.now++;
      const next = new Workflow(reopened,'a',()=>clock.now);
      const result = next.assessMemoryProposals('c1');
      assert.equal(result?.state,'eligible');
      assert.deepEqual(result.sourceIds,['first']);
      assert.equal(result.generation,1);
      assert.equal(next.assessMemoryProposals('c1'),undefined);
      const saved = next.changeContactMemory('c1',{action:'propose',kind:'preference',text:'Evenings',sourceIds:['first'],
        sourceVersions:[historyDigest(['first',text,null])],requestId:'save',expectedRevision:2});
      assert.equal(saved.memories.length,1);
    } finally {reopened.close();}
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('superseded sessions never contribute evidence, and skipped outcomes persist without text',()=>{
  const dir = mkdtempSync(join(tmpdir(),'proposal-test-'));
  const path = join(dir,'synthetic.sqlite');
  const {flow,clock,enable,store} = fixture('c1',path);
  try {
    enable();
    flow.observe(live('missed'));
    clock.now += idle;
    flow.observe(message('ack'));
    clock.now += idle;
    assert.deepEqual(flow.assessMemoryProposals('c1'),{state:'insufficient',generation:2,consentGeneration:2});
    store.close();
    const db = new DatabaseSync(path,{readOnly:true});
    try {
      const row = db.prepare('SELECT * FROM memory_proposal_sessions').get();
      assert.equal(row?.state,'insufficient');
      assert.equal(row?.candidates,'[]');
    } finally {db.close();}
  } finally {rmSync(dir,{recursive:true,force:true});}
});

test('reply consent cannot enroll evidence and revoked permissions cannot resurrect a generation',()=>{
  const {flow,clock,enable,store} = fixture();
  flow.changeContactMemory('c1',{action:'reply_consent',consent:true,requestId:'replies',expectedRevision:1});
  flow.observe(live('before'));
  clock.now += idle;
  assert.equal(flow.assessMemoryProposals('c1'),undefined);
  assert.throws(()=>enable(),/memory_revision_conflict/);
  enable(2);
  flow.observe(live('after'));
  store.memory.setProposalConsent('a','c1',false,3,clock.now);
  enable(4);
  clock.now += idle;
  assert.equal(flow.assessMemoryProposals('c1'),undefined);
  flow.observe(live('new'));
  flow.changeContactMemory('c1',{action:'consent',consent:false,requestId:'erase',expectedRevision:5});
  assert.throws(()=>enable(6),/memory_consent_required/);
  clock.now += idle;
  assert.equal(flow.assessMemoryProposals('c1'),undefined);
  store.close();
});

test('alias merge resets consent, verified activity shares the canonical generation, account revocation clears it',()=>{
  const phone='123@s.whatsapp.net',lid='42@lid';
  const {flow,clock,enable,store} = fixture(phone);
  enable();
  flow.observe(live('prior',phone));
  store.saveConversation(chat(lid));
  store.saveWaAlias('a',lid,phone);
  clock.now += idle;
  assert.equal(flow.assessMemoryProposals(phone),undefined);
  enable(3);
  flow.observe(live('alias',lid));
  clock.now += idle;
  assert.equal(flow.assessMemoryProposals(phone)?.state,'eligible');
  flow.observe(live('later',phone));
  flow.setModelConsent(false,'revoke');
  clock.now += idle;
  assert.equal(flow.assessMemoryProposals(phone),undefined);
  store.close();
});

test('changed, expired, claimed and conflicting evidence cannot qualify a session',()=>{
  const {flow,clock,enable,store} = fixture();
  enable();
  for (const id of ['edit','expired','claimed','conflict','deleted']) flow.observe({...live(id),text:text+' '+id});
  store.saveMessage({...live('edit'),text:'I prefer afternoon appointments instead of weekend appointments'});
  store.saveWaMessage('a','c1','expired',JSON.stringify({historyExpiresAt:clock.now+idle}));
  store.saveWaMessage('a','c1','conflict',JSON.stringify({historyConflict:true}));
  store.saveWaMessage('a','c1','deleted',JSON.stringify({deleted:true}));
  flow.changeContactMemory('c1',{action:'propose',kind:'fact',text:'Saved',sourceIds:['claimed'],
    sourceVersions:[historyDigest(['claimed',text+' claimed',null])],requestId:'claim',expectedRevision:2});
  clock.now += idle;
  assert.equal(flow.assessMemoryProposals('c1')?.state,'insufficient');
  store.close();
});

test('verified owner and accepted manual messages extend the deadline in observation order',async()=>{
  const {flow,clock,enable,store} = fixture();
  enable();
  flow.observe(live('contact'));
  clock.now += idle-1;
  flow.observe({...message('phone'),direction:'outbound',text:'Noted'},true);
  clock.now += idle-1;
  const out = flow.manualSend('c1',{kind:'text',text:'See you then',reason:'Owner reply'},'manual');
  await flow.dispatch(out.id,async()=>({state:'accepted',transportId:'manual-id'}));
  const accepted = store.messages('a','c1').find(m=>m.transportId==='manual-id');
  assert.ok(accepted);
  clock.now += idle-1;
  flow.expirePauses();
  assert.equal(flow.assessMemoryProposals('c1'),undefined);
  clock.now++;
  const result = flow.assessMemoryProposals('c1');
  assert.equal(result?.state,'eligible');
  assert.deepEqual(result.sourceIds,['contact','phone',accepted.id]);
  store.close();
});

test('current manual control, hours and latest ten gate the offline pass',()=>{
  for (const rule of ['manual','hours','rank']) {
    const {flow,clock,enable,store} = fixture();
    enable();
    flow.observe(live('m'));
    if (rule==='manual') store.saveConversation({...chat(),control:'manual'});
    if (rule==='hours') store.saveConversation({...chat(),hours:{timezone:'UTC',start:10,end:11}});
    if (rule==='rank') for(let i=0;i<10;i++) store.saveConversation({...chat('other'+i),lastHumanActivityAt:200});
    clock.now += idle;
    assert.equal(flow.assessMemoryProposals('c1')?.state,'restricted');
    store.close();
  }
});
