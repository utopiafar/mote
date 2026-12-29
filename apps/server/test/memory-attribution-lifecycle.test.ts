import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test,{type TestContext} from 'node:test';
import {setTimeout as delay} from 'node:timers/promises';
import {autonomyFixture,dialogue,observation,prompt,question,quote,type AutonomyFixture} from './fixtures/memory-autonomy.js';
import {published} from './fixtures/memory-attribution-review.js';
import {commands,historical,waiting} from './fixtures/memory-historical-wait.js';
import {assessment,checked} from './fixtures/memory-semantic.js';
import {rejectPgWrites} from './fixtures/pg-writer.js';

async function reached(gate:Promise<void>){
  const timed=Promise.withResolvers<void>();
  const timer=setTimeout(()=>timed.reject(Error('The generated provider was not reached')),15_000);
  try{await Promise.race([gate,timed.promise]);}finally{clearTimeout(timer);}
}

const trialReplay=(id:string)=>({json:{
  memories:[observation(id)],coverage:[checked('T01',[0])],
  attributionAssessments:[assessment('T01','attribution_only'),assessment('presented','attribution_only')],
}});

test('R8 simultaneous different request keys leave exactly one admitted child and cannot impersonate an owner',async t=>{
  const f=await autonomyFixture(t,{memoryConcurrency:2}),old=await waiting(t,f);
  const unauthenticated=await f.node.app.inject({method:'POST',url:old.path,payload:old.command});
  assert.ok([401,403].includes(unauthenticated.statusCode),unauthenticated.body);
  const start=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  f.respond(async()=>{start.resolve();await release.promise;return trialReplay(old.a.id);});
  try{
    const response=await old.retry();assert.equal(response.statusCode,202,response.body);
    await reached(start.promise);
    const [same,other]=await Promise.all([old.retry(),f.api('POST',old.path,{...old.command,requestId:randomUUID()})]);
    assert.equal(same.statusCode,202,same.body);assert.equal(other.statusCode,409,other.body);
    assert.deepEqual(await old.read(),old.pending);
  }finally{release.resolve();}
  const job=await f.node.memoryPipeline.run(old.job.id);f.check();
  assert.equal(job.status,'completed',job.errorCode);assert.equal(job.batches.length,2);
  assert.equal(f.calls.length,1);assert.deepEqual(await f.checkpoints(),[old.a.id]);
  assert.equal((await published(f)).length,1);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,0);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM context_annotations'))!.n,0);
});

test('R11 ordinary question publication and replay commit on two workers without a lock-order victim',async t=>{
  const f=await autonomyFixture(t,{memoryConcurrency:2}),old=await waiting(t,f);
  const text='The owner must approve release of this draft.';
  const ordinary=await f.add('private',text,'authored'),selected=await f.create([ordinary]);
  const permission=question(ordinary.id,text,'May I release the draft?');
  permission.question.purpose='permission';
  const start=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  f.respond(async turn=>{
    if(turn.members[0].id===old.a.id){
      start.resolve();await release.promise;
      return trialReplay(old.a.id);
    }
    assert.equal(turn.members[0].id,ordinary.id);
    return {json:{memories:[],coverage:[permission]}};
  });
  // Hold the real outer publication transaction after the ledger acquisition
  // and immediately before owner-question creation. The second worker is
  // released only here. Observe PostgreSQL's own wait graph before resuming.
  const store=f.node.memories,extract=store.extract.bind(store);
  let entered=false,contended=false;
  const barrier=t.mock.method(store,'extract',async(...args:Parameters<typeof extract>)=>{
    const [result,model,options]=args;
    const save=options?.onSaved;
    if(!save||!result.answer.includes(ordinary.id))return extract(...args);
    return extract(result,model,{...options,onSaved:async (items,candidateIndexes)=>{
      assert.ok(f.node.store.db.inTransaction);entered=true;
      release.resolve();
      const end=Date.now()+10_000;
      while(Date.now()<end){
        const waiting=await f.node.store.db.get(`SELECT 1 FROM pg_locks
          WHERE NOT granted AND pid<>pg_backend_pid() AND pg_backend_pid()=ANY(pg_blocking_pids(pid))
          AND locktype='advisory' LIMIT 1`);
        if(waiting){contended=true;break;}
        await delay(10);
      }
      await save(items,candidateIndexes);
    }});
  });
  let jobs;
  try{
    const accepted=await old.retry();assert.equal(accepted.statusCode,202,accepted.body);
    await reached(start.promise);
    jobs=await Promise.all([f.run(selected.id),f.node.memoryPipeline.run(old.job.id)]);
  }finally{release.resolve();barrier.mock.restore();}
  f.check();
  assert.ok(entered&&contended,'no concurrent PostgreSQL lock wait observed, coverage is inconclusive');
  const [regular,replay]=jobs;
  assert.deepEqual(jobs.map(j=>[j.status,j.errorCode,j.failedBatches]),
    [['waiting_for_input','memory_owner_input_required',0],['completed',undefined,0]]);
  assert.deepEqual((await f.questions(regular.id)).map(q=>q.prompt),[permission.question.prompt]);
  assert.equal((await old.read()).state,'superseded');
  assert.deepEqual(await f.checkpoints(),[old.a.id]);
  assert.deepEqual((await published(f)).map(m=>m.id),replay.memoryIds);
  assert.equal(replay.memoryCount,1);assert.equal(f.calls.length,2);
});

async function withFailure(t:TestContext,f:AutonomyFixture){
  const statement='Independent publication.';
  const a=await f.add('trial',dialogue),b=await f.add('other',statement.padEnd(256,'x'));
  const selected=await f.create([a,b],[],undefined,256);assert.equal(selected.batches.length,2);
  const restore=await rejectPgWrites(f.node.store,'memory_checkpoints');
  f.respond(turn=>{
    assert.deepEqual(turn.members.map(m=>m.id),[b.id]);
    return {json:{memories:[observation(b.id,statement)]}};
  });
  const {job,questions}=await historical(t,f,selected,{question:m=>m.id===a.id?question(a.id).question:undefined}).finally(()=>restore());
  assert.deepEqual(job.batches.filter(batch=>batch.status==='failed').map(batch=>[batch.evidenceRanges[0].id,batch.errorCode]),
    [[b.id,'memory_publication_failed']]);
  return {job,a,...commands(f,job.id,questions[0])};
}

for(const action of ['unknown','ignore'] as const)for(const timing of ['in flight','failed publication','failed publication and sibling'] as const){
  test('R12 '+action+' retires only the obsolete replay — '+timing,async t=>{
    const f=await autonomyFixture(t);
    const old=timing==='failed publication and sibling'?await withFailure(t,f):await waiting(t,f);
    const sibling=old.job.batches.find(b=>b.status==='failed'),calls=f.calls.length;
    const start=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
    f.respond(async turn=>{
      assert.deepEqual(turn.members.map(m=>m.id),[old.a.id]);
      start.resolve();
      if(timing==='in flight')await release.promise;
      return trialReplay(old.a.id);
    });
    const restore=timing==='in flight'?undefined:await rejectPgWrites(f.node.store,'memory_checkpoints');
    try{
      const accepted=await old.retry();assert.equal(accepted.statusCode,202,accepted.body);
      await reached(start.promise);
      if(timing==='in flight')await old.close(action);
      else{
        const attempted=await f.node.memoryPipeline.run(old.job.id);f.check();
        assert.ok(attempted.batches.some(b=>b.id!==sibling?.id&&b.errorCode==='memory_publication_failed'));
        assert.deepEqual(await old.read(),old.pending);
        assert.deepEqual(await f.checkpoints(),[]);
      }
    }finally{release.resolve();await restore?.();}
    if(timing!=='in flight')await old.close(action);
    await f.node.memoryPipeline.run(old.job.id);f.check();
    const inspect=async()=>{
      const current=await f.node.memoryPipeline.get(old.job.id);
      const q=await old.read();
      assert.equal(q.state,action==='unknown'?'closed':'ignored');
      assert.equal(q.messages.filter(m=>m.role==='user').length,action==='unknown'?1:0);
      assert.deepEqual(await f.checkpoints(),[old.a.id]);
      assert.deepEqual(await published(f),[]);
      const activity=await f.api('GET','/api/operations/'+encodeURIComponent('memory:'+old.job.id));
      assert.equal(activity.statusCode,200,activity.body);
      const view=activity.json() as {operation:{state:string};steps:{id:string;state:string;current:boolean}[]};
      const broken=view.steps.filter(step=>step.current&&['failed','blocked','running','waiting'].includes(step.state));
      assert.deepEqual({job:current.status,failed:current.failedBatches,operation:view.operation.state,
        activeFailures:broken.map(s=>s.id),batches:current.batches.filter(b=>b.status==='failed').map(b=>b.id)},
      {job:sibling?'failed':'completed',failed:sibling?1:0,operation:sibling?'failed':'succeeded',
        activeFailures:sibling?[sibling.id]:[],batches:sibling?[sibling.id]:[]});
      if(sibling)assert.deepEqual(current.batches.find(b=>b.id===sibling.id),sibling);
      for(const step of await f.node.store.db.all<{id:string;state:string;active:boolean}>(
        "SELECT id,state,active FROM jobs WHERE operation_id=$1 AND kind='memory.batch'",['memory:'+old.job.id])){
        if(step.id!==sibling?.id&&step.active)assert.ok(['succeeded','superseded','skipped','cancelled'].includes(step.state),step.state);
      }
      assert.equal(f.calls.length,calls+1);
    };
    await inspect();await f.restart();await inspect();
    const rejected=await f.api('POST',old.path,{...old.command,requestId:randomUUID()});
    assert.equal(rejected.statusCode,409,rejected.body);
  });
}

test('C6 pausing an in-flight replay and resuming finishes the unchanged proposal once',async t=>{
  const f=await autonomyFixture(t),old=await waiting(t,f);
  const pipeline=f.node.memoryPipeline,path='/api/memory-jobs/'+old.job.id;
  const started=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  f.respond(async turn=>{
    assert.ok(turn.wire.includes(old.pending.prompt));
    started.resolve();await release.promise;
    return trialReplay(old.a.id);
  });
  try{
    const accepted=await old.retry();assert.equal(accepted.statusCode,202,accepted.body);
    await reached(started.promise);
    const pause=await f.api('POST',path+'/pause');
    assert.equal(pause.statusCode,200,pause.body);assert.equal(pause.json().status,'pausing');
    // Pausing still fences external writes, even while the admitted call drains.
    const reply=await f.api('POST','/api/owner-questions/'+old.pending.id+'/reply',
      {action:'unknown',expectedRevision:old.pending.revision,requestId:randomUUID()});
    assert.equal(reply.statusCode,409,reply.body);
    assert.deepEqual(await old.read(),old.pending);
    assert.deepEqual(await f.checkpoints(),[]);
  }finally{release.resolve();}
  const paused=await pipeline.run(old.job.id);f.check();
  assert.equal(paused.status,'paused');
  const resume=await f.api('POST',path+'/resume');assert.equal(resume.statusCode,200,resume.body);
  // Only the resume route can restart work. Observe without dispatching a run.
  await t.waitFor(async()=>assert.ok(['completed','waiting_for_input','failed'].includes(
    (await pipeline.state(old.job.id)).status)),{timeout:10_000});
  const done=await pipeline.get(old.job.id);f.check();
  assert.deepEqual([paused.failedBatches,done.status,done.failedBatches,done.completedBatches],
    [0,'completed',0,2],paused.batches[1].errorCode);
  assert.equal(f.calls.length,1);
  assert.deepEqual(done.batches[0].coverage![0].continuationBatchIds,[paused.batches[1].id]);
  assert.deepEqual(await f.checkpoints(),[old.a.id]);
  assert.deepEqual((await published(f)).map(m=>m.statement),[observation(old.a.id).statement]);
  assert.equal((await old.read()).state,'superseded');
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM owner_question_replies'))!.n,0);
});

test('R12 a parked replay cannot escape its original grant via a smaller generic model retry',async t=>{
  const f=await autonomyFixture(t,{smallProfile:true});
  const settings=f.node.lifecycle.settings();settings.batchCharacters=12000;
  await f.node.lifecycle.save({revision:f.node.configService.revision,settings});
  const old=await waiting(t,f,'long',{text:dialogue+' 片段'.repeat(3900)});
  const p=f.node.memoryPipeline,run=p.run.bind(p);
  const original=old.job.batches[0];
  assert.equal(old.job.batches.length,1);
  const before=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  // Hold only detached dispatch between the committed POST and worker pickup.
  // Use the real pause route, then remove the barrier before changing models.
  let dispatch:ReturnType<typeof run>|undefined;
  const parked=t.mock.method(p,'run',(id:string)=>{
    before.resolve();return dispatch=release.promise.then(()=>run(id));
  });
  try{
    const accepted=await old.retry();assert.equal(accepted.statusCode,202,accepted.body);
    await reached(before.promise);
    const paused=await f.api('POST','/api/memory-jobs/'+old.job.id+'/pause');
    assert.equal(paused.statusCode,200,paused.body);assert.equal(paused.json().status,'paused');
  }finally{parked.mock.restore();release.resolve();}
  await dispatch;
  const children=async()=>f.node.store.db.all<{id:string;guard:{questionId:string;expectedRevision:number;parentId:string}|null;
    reads:unknown;status:string}>(`SELECT id,json->'attributionReplay' AS guard,json->'readRanges' AS reads,status
      FROM memory_batches WHERE job_id=$1 AND id<>$2 ORDER BY idx`,[old.job.id,original.id]);
  const initial=await children();
  assert.equal(initial.length,1);assert.equal(initial[0].guard?.questionId,old.pending.id);
  assert.equal(initial[0].status,'pending');assert.ok(Array.isArray(initial[0].reads));
  assert.equal(f.calls.length,0);
  const small=f.node.modelSettings.select('memory','generated-small');
  assert.equal(small.settings.contextWindow,16384);
  assert.notEqual(small.id,old.job.configuration?.profileId);
  f.respond(turn=>{
    assert.ok(turn.wire.includes(prompt),'a descendant ran without the proposal');
    assert.deepEqual(turn.members.map(m=>[m.id,m.offset,m.length]),[[old.a.id,0,old.a.text.length]]);
    return {json:{memories:[observation(old.a.id)]}};
  });
  const response=await f.api('POST','/api/memory-jobs/'+old.job.id+'/retry',{modelProfileId:small.id});
  assert.ok([202,409].includes(response.statusCode),response.body);
  if(response.statusCode===202)await p.run(old.job.id);
  f.check();
  const after=await children();
  assert.ok(after.length);
  for(const batch of after){
    assert.equal(batch.guard?.questionId,old.pending.id);
    assert.equal(batch.guard?.expectedRevision,old.pending.revision);
    assert.equal(batch.guard?.parentId,original.id);
    assert.deepEqual(batch.reads,initial[0].reads);
  }
  const state=await p.get(old.job.id);
  assert.deepEqual(state.authorizedChunks,old.job.authorizedChunks);
  assert.deepEqual(await old.read(),old.pending);
  assert.deepEqual(await f.checkpoints(),[]);
  assert.deepEqual(await published(f),[]);
  assert.equal(f.calls.length,0,'a generic profile change cannot reauthorize a frozen child');
  if(response.statusCode===409)assert.deepEqual(after,initial);
});
