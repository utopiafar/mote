import assert from 'node:assert/strict';
import test from 'node:test';
import {byteLimit,empty,enqueue,permitted,queueLimit,settle,withdraw} from '../../apps/browser/ledger.js';
import {verifiedReceipt} from '../../apps/browser/transport.js';

const a='https://first.example.invalid',b='https://second.example.invalid';
const entry=(id,origin=a,thread='conversation')=>({
  origin,thread,epoch:'allow',owner:'one',fingerprint:'body-'+id,
  item:{externalId:'message-'+id,revision:'r'+id,text:'generated '+id,
    providerMeta:{browser:{kind:'message',sessionId:thread,order:0}}},
});
const state=()=>({...empty(),grant:{credentialId:'one'},sites:{[a]:'allow',[b]:'allow'}});
const ack={id:'11221122-e4fc-4ac2-9043-1f5b0dbabdeb',at:'2026-06-01T00:00:00Z'};

test('bound queue by both encoded size and entry count without evicting an unacknowledged revision',()=>{
  const ledger=state();
  for(let i=0;i<queueLimit;i++)assert.equal(enqueue(ledger,entry(i)),'accepted');
  assert.equal(enqueue(ledger,entry(0)),'duplicate');
  assert.equal(enqueue(ledger,entry(queueLimit)),'full');
  assert.equal(ledger.pressure,true);
  assert.equal(ledger.pending.length,queueLimit);
  assert.equal(ledger.pending[0].item.revision,'r0');
  assert.equal(ledger.seen.length,queueLimit);
  const large=state(),next=entry(3);
  next.item.text='字'.repeat(Math.ceil(byteLimit/3));
  assert.equal(enqueue(large,next),'full');
  assert.deepEqual(large.seen,[]);
  assert.deepEqual(large.pending,[]);
  assert.equal(large.pressure,true);
});

test('a persisted edit keeps the original order and retry, exclusion, pause and re-pair cannot settle the wrong item',()=>{
  const first=entry(1),second=entry(2,a,'other'),third=entry(3,b,'separate'),ledger=state();
  assert.equal(enqueue(ledger,first),'accepted');
  assert.equal(settle(ledger,first,undefined,'offline'),true);
  const restored=structuredClone(ledger);
  assert.equal(enqueue(restored,second),'accepted');
  assert.equal(enqueue(restored,third),'accepted');
  const edit={...entry(4),item:{...entry(4).item,externalId:first.item.externalId}};
  assert.equal(enqueue(restored,edit),'accepted');
  const order=e=>e.item.providerMeta.browser.order;
  assert.deepEqual(restored.pending.map(order),[0,0,0,0]);
  const again=JSON.parse(JSON.stringify(restored));
  for(const [i,previous] of [third,first,second].entries()){
    const next=entry(i+5,previous.origin,previous.thread);
    assert.equal(enqueue(again,next),'accepted');
    assert.equal(order(next),1,'each saved session resumes after its own original, including after an edit');
  }
  assert.equal(enqueue(again,entry(8)),'accepted');
  assert.deepEqual(again.pending.map(order),[0,0,0,0,1,1,1,2]);
  assert.equal(settle(restored,second,ack,null),false);
  assert.equal(withdraw(restored,a,first.thread),2);
  assert.equal(restored.error,null);
  assert.equal(settle(restored,first,ack,null),false);
  assert.equal(restored.last,null);
  assert.equal(permitted(restored,edit),false);
  assert.equal(settle(restored,second,ack,null),true);
  assert.equal(restored.last.id,ack.id);
  withdraw(restored,a);
  assert.equal(restored.last,null);
  assert.deepEqual(restored.pending,[third]);
  assert.equal(withdraw(restored),1);
  assert.equal(permitted(restored,third),false);
  restored.paused=false;
  assert.equal(permitted(restored,third),false,'old page epoch');
  const replacement=state();
  replacement.grant.credentialId='two';
  assert.equal(enqueue(replacement,first),'stopped');
  assert.equal(settle(replacement,first,ack,null),false);
});

test('an explicit Central tombstone retires only the deleted head and never impersonates a delivery receipt',()=>{
  const ledger=state(),one=entry(1),two=entry(2);
  enqueue(ledger,one);enqueue(ledger,two);
  assert.equal(settle(ledger,one,undefined,'removed'),true);
  assert.equal(ledger.removed,true);
  assert.equal(ledger.last,null);
  assert.deepEqual(ledger.pending,[two]);
  assert.equal(settle(ledger,two,ack,null),true);
  assert.equal(ledger.last.id,ack.id);
});

test('a received source version and its duplicate verify, mismatched envelope or receipt fields never do',()=>{
  const {item}=entry(1),sourceId='browser-local';
  const receipt={version:2,kind:'source-item',state:'received',sourceId,id:ack.id,duplicate:false,
    externalId:item.externalId,revision:item.revision};
  const verifies=(patch={},outer={})=>verifiedReceipt({id:ack.id,duplicate:false,receipt:{...receipt,...patch},...outer},sourceId,item);
  assert.equal(verifies(),true);
  assert.equal(verifies({duplicate:true},{duplicate:true}),true);
  for(const patch of [{version:1},{kind:'capture'},{state:'queued'},{sourceId:'other'},{externalId:'other'},
    {revision:'earlier'},{id:crypto.randomUUID()},{duplicate:true}])assert.equal(verifies(patch),false);
  assert.equal(verifies({},{id:crypto.randomUUID()}),false);
});
