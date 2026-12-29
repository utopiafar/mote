import assert from 'node:assert/strict';
import test,{type TestContext} from 'node:test';
import type {OwnerIdentityReprocessCandidates} from '@mote/shared';
import {blocked,continuationFixture,type ContinuationFixture} from './fixtures/memory-continuation.js';

const path='/api/owner-identity/reprocess-candidates';

async function preview(f:ContinuationFixture){
  const response=await f.node.app.inject({url:path,headers:f.headers});
  assert.equal(response.statusCode,200,response.body);
  return response.json<OwnerIdentityReprocessCandidates>();
}

async function partialReprocess(t:TestContext,sameMaterial:boolean){
  const f=await continuationFixture(t);
  const east='The east K7 shelter opened.',west='The west K7 shelter closed.';
  const [a,b]=sameMaterial?await f.add('shelters',east,west):[...await f.add('east',east),...await f.add('west',west)];
  // Seed real published observations. Owner confirmation alone must not
  // replace these cards, enqueue another extraction or clear checkpoints.
  f.respond(()=>({checked:[a,b]}));
  const prior=await f.run((await f.create([a,b])).id);
  assert.equal(prior.status,'completed',prior.errorCode);
  assert.equal(prior.memoryCount,2);
  assert.equal(prior.materialRefs[a]===prior.materialRefs[b],sameMaterial);
  const confirm=await f.node.app.inject({method:'POST',url:'/api/owner-identity/confirm',headers:f.headers,
    payload:{canonicalName:'Generated Trial Observer'}});
  assert.equal(confirm.statusCode,200,confirm.body);
  const before=await preview(f);
  assert.equal(before.count,sameMaterial?1:2);
  assert.equal(f.calls.length,1);
  await f.checkpoints(prior,[a,b]);

  f.respond(({ids})=>({checked:ids.filter(id=>id===a),incomplete:[b]}));
  const start=await f.node.app.inject({method:'POST',url:path,headers:f.headers,payload:{}});
  assert.equal(start.statusCode,200,start.body);
  const {jobIds,queued,identityFingerprint}=start.json();
  assert.equal(queued,before.count);
  assert.equal(identityFingerprint,before.identityFingerprint);
  assert.equal(jobIds.length,1);
  const initial=await f.settle(jobIds[0]),parent=blocked(initial);
  assert.equal(initial.batches.length,1);
  assert.deepEqual([...f.calls[1].ids].sort(),[a,b].sort());
  assert.equal(parent.evaluation?.assessedTargets,1);
  assert.equal(parent.evaluation?.incompleteTargets,1);
  await f.checkpoints(prior,[]);
  await f.checkpoints(initial,[]);

  const partial=await f.retry(initial.id,parent.id),gap=blocked(partial);
  assert.deepEqual(f.calls.slice(2).map(call=>call.ids),[[b]]);
  assert.deepEqual(gap.evidenceRanges.map(r=>r.id),[b]);
  assert.equal(gap.coverage?.[0].state,'incomplete');
  assert.equal(partial.memoryCount,1);
  const saved=await f.node.memories.get(partial.memoryIds[0]);
  assert.ok(!prior.memoryIds.includes(saved.id));
  assert.equal(saved.runId,f.calls[1].runId);
  assert.deepEqual(saved.evidenceIds,[a]);
  assert.equal(saved.evidence[0].quote,east);
  assert.equal(saved.supersededBy,undefined);
  await f.checkpoints(partial,[a]);
  await f.restart();
  assert.equal((await f.read(initial.id)).status,'failed');
  assert.equal(f.calls.length,3);
  return {f,a,b,prior,partial,gap,saved,identityFingerprint};
}

test('identity reprocessing keeps the unfinished original in the same identity preview',async t=>{
  const {f,a,b,prior,partial,gap,identityFingerprint}=await partialReprocess(t,false);
  const remaining=await preview(f);
  assert.equal(remaining.identityFingerprint,identityFingerprint);
  assert.equal(remaining.count,1,'only the assessed Material can be marked complete');
  assert.deepEqual(remaining.bySource.map(({sourceId,count})=>[sourceId,count]),[['generated-west',1]]);
  const old=await Promise.all(prior.memoryIds.map(id=>f.node.memories.get(id)));
  assert.equal(old.find(card=>card.evidenceIds.includes(b))!.supersededBy,undefined);
  await f.checkpoints(partial,[a]);
  assert.equal(f.calls.length,3,'preview cannot perform the missing assessment');

  f.respond(()=>({}));
  const done=await f.retry(partial.id,gap.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.deepEqual(f.calls.slice(3).map(call=>call.ids),[[b]]);
  await f.checkpoints(done,[a,b]);
  assert.equal((await preview(f)).count,0);
});

test('publishing the second block of one Material cannot supersede its recovered sibling',async t=>{
  const {f,a,b,partial,gap,saved}=await partialReprocess(t,true);
  // Exercise the second publication independently of the preview assertion.
  const outstanding=await preview(f);
  f.respond(()=>({checked:[b]}));
  const done=await f.retry(partial.id,gap.id);
  assert.equal(done.status,'completed',done.errorCode);
  assert.deepEqual(f.calls.slice(3).map(call=>call.ids),[[b]]);
  assert.equal(done.memoryCount,2);
  const child=done.batches.find(batch=>batch.id===gap.id)!;
  assert.equal(child.memoryIds.length,1);
  const added=await f.node.memories.get(child.memoryIds[0]);
  assert.notEqual(added.id,saved.id);
  assert.equal(added.runId,f.calls[3].runId);
  assert.deepEqual(added.evidenceIds,[b]);
  assert.equal(added.evidence[0].quote,'The west K7 shelter closed.');
  await f.checkpoints(done,[a,b]);
  await f.restart();
  const survivor=await f.node.memories.get(saved.id);
  assert.equal(survivor.supersededBy,undefined,'the replacement search included a publication from this recovery');
  assert.deepEqual(survivor,saved);
  const active=await f.node.memories.list({status:'published',layer:'all'});
  assert.deepEqual(active.map(card=>card.id).sort(),[saved.id,added.id].sort());
  assert.equal(outstanding.count,1,'one completed block cannot complete the entire Material');
  assert.equal((await preview(f)).count,0);
  assert.equal(f.calls.length,4);
});
