import assert from 'node:assert/strict';
import test from 'node:test';
import {
  byteLimit,discardRejected,empty,enqueue,queueLimit,restore,settle,withdraw,
} from '../../apps/browser/ledger.js';

const a='https://first.invalid',b='https://second.invalid';
const paired=()=>({...empty(),grant:{credentialId:'owner1'},sites:{[a]:'epoch-a',[b]:'epoch-b'}});
const entry=(index,thread='one',origin=a)=>({
  origin,thread,epoch:origin===a?'epoch-a':'epoch-b',owner:'owner1',fingerprint:'digest'+index,
  item:{externalId:'external'+index,revision:'rev'+index,text:'text '+index,
    providerMeta:{browser:{kind:'message',order:0,sessionId:thread}}},
});
function reject(state,next){
  assert.equal(enqueue(state,next),'accepted');
  assert.equal(settle(state,next,undefined,'permanent'),true);
  assert.equal(state.error,null);
}

test('an old installation resumes each known session without renumbering its offline originals',()=>{
  const state=paired();
  delete state.rejected;
  delete state.positions;
  state.nextOrder=128;
  const earlier=entry(1);
  earlier.item.providerMeta.browser.order=87;
  state.pending=[earlier];
  state.seen=[{id:earlier.item.externalId,thread:'one',origin:a,order:87,fingerprint:earlier.fingerprint}];
  const upgraded=restore(structuredClone(state));
  assert.deepEqual(upgraded.pending,[earlier]);
  assert.equal(enqueue(upgraded,entry(2)),'accepted');
  assert.equal(enqueue(upgraded,entry(3,'another')),'accepted');
  assert.deepEqual(upgraded.pending.map(e=>e.item.providerMeta.browser.order),[87,88,0]);
});

test('permanent failures share the offline count and byte bounds and cannot evict an active head',()=>{
  const state=paired();
  for(let i=0;i<queueLimit-1;i++)reject(state,entry(i));
  const active=entry(queueLimit,'other',b);
  assert.equal(enqueue(state,active),'accepted');
  assert.equal(enqueue(state,entry(queueLimit+1)),'full');
  assert.equal(discardRejected(state,'rev1'),false,'stale selection cannot remove a different failure');
  assert.equal(discardRejected(state,'rev0'),true);
  assert.equal(discardRejected(state,'rev0'),false);
  assert.deepEqual(state.pending,[active]);
  assert.equal(state.rejected.length,queueLimit-2);
  const bytes=paired(),big=entry(1),another=entry(2);
  big.item.text='x'.repeat(byteLimit/2);
  another.item.text=big.item.text;
  reject(bytes,big);
  assert.equal(enqueue(bytes,another),'full');
  assert.equal(bytes.rejected[0].item.revision,'rev1');
  assert.equal(bytes.pending.length,0);
});

test('thread, site, pause and credential changes also fence rejected bodies and stale replies',()=>{
  const state=paired();
  const one=entry(1),two=entry(2,'two'),three=entry(3,'three',b);
  for(const item of [one,two,three])reject(state,item);
  const saved=restore(JSON.parse(JSON.stringify(state)));
  const ack={id:'confirmed',at:'2026-12-01T00:00:00Z'};
  assert.equal(settle(saved,one,ack,null),false);
  assert.equal(saved.last,null);
  assert.equal(withdraw(saved,a,'one'),1);
  assert.equal(withdraw(saved,a),1);
  assert.deepEqual(saved.rejected,[three]);
  assert.equal(discardRejected(saved,one.item.revision),false);
  const other=structuredClone(saved);
  other.grant.credentialId='owner2';
  assert.equal(discardRejected(other,three.item.revision),false);
  assert.equal(enqueue(other,three),'stopped');
  assert.equal(withdraw(saved),1);
  assert.deepEqual(saved.rejected,[]);
  assert.equal(settle(saved,three,ack,null),false);
  assert.ok(!JSON.stringify(saved).includes('text 3'));
});
