import {assertQueryAuthority} from '../src/query-authority.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {ExecutionFailure} from '../src/execution-engine.js';
import {TaskRecords} from '../src/task-records.js';
import {invalidateTaskEvidence} from '../src/task-evidence.js';
import {agentModelConnection} from '../src/model-authorization-host.js';
import {hostRun} from './fixtures/host-run.js';
import type {QueryRunLease} from '../src/query-agent.js';
import {SourceContextStore} from '../src/source-context.js';

const headers={authorization:'Bearer generated-batch-owner-token'};
const answer=(input:QueryInput):QueryResult=>({answer:`Generated answer: ${input.question}`,citations:[],trace:[],runId:randomUUID(),evidenceDependencies:{version:1,complete:true,ids:[...(input.contextEvidenceDependencies?.ids??[])]}});
const gate=()=>{let release!:()=>void;const promise=new Promise<void>(resolve=>{release=resolve;});return {promise,release};};
const reached=(signal:Promise<void>)=>Promise.race([signal,new Promise<never>((_,reject)=>{const timeout=setTimeout(()=>reject(Error('Timed out waiting for generated model')),10000);timeout.unref();})]);
async function until(check:()=>boolean|Promise<boolean>){const end=Date.now()+10000;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,10));}throw Error('Timed out waiting for generated batch state');}
async function fixture(t:TestContext,model:(input:QueryInput,lease?:QueryRunLease)=>Promise<QueryResult>,configured=true){
  const dataDir=mkdtempSync(join(tmpdir(),'mote-batch-'));
  const config:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:'generated-batch-owner-token',tokenPath:'fixture-only'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',baseUrl:'https://generated.invalid',apiKey:'generated-key',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}};
  const build=()=>buildApp(config,{backgroundWorker:false,agent:{configured,query:model,close:async()=>{}}});
  let node=await build();
  let batch=node.batchProcessing;await node.app.ready();
  t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
  return {get node(){return node;},get batch(){return batch;},async restart(){await node.app.close();node=await build();batch=node.batchProcessing;await node.app.ready();},async note(label:string,deviceId='generated-device'){
    const id=randomUUID(),r=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId,deviceName:'Generated',platform:'android',capturedAt:'2026-10-01T00:00:00Z',text:`Generated original ${label}`}});
    assert.equal(r.statusCode,201,r.body);return id;
  },async command(action:'on'|'off'|'stop'|'exclude',excludedSourceIds:string[]=[]){const control=node.modelAuthorization;return await control.command({action,operationId:randomUUID(),revision:(await control.view()).revision,...(action==='exclude'?{excludedSourceIds}:{})});}};
}
const manual=(node:Awaited<ReturnType<typeof buildApp>>)=>{const profile=node.modelSettings.select('chat');return {kind:'manual' as const,identities:[],connections:[agentModelConnection({kind:'profile',id:profile.id},profile.settings)]};};
const request=(ids:string[],reduce='Summarize generated items')=>({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:ids.map((id,index)=>({question:`Generated item ${index+1}`,evidenceIds:[id]})),reduce});

test('completed items survive a real server restart and only the interrupted item is retried',async t=>{
  const calls:string[]=[],times:string[]=[],third=gate(),entered=gate();let block=true;t.after(()=>third.release());
  const f=await fixture(t,async input=>{calls.push(input.question);times.push(input.contextTime!);assert.equal(input.executionLane,'background');
    if(input.question==='Generated item 3'&&block){entered.release();await third.promise;}return answer(input);});
  const ids=[await f.note('one'),await f.note('two'),await f.note('three')],batch=await f.batch.submit(request(ids),manual(f.node));
  await reached(entered.promise);
  assert.equal((await f.batch.progress(batch.id)).completed,2);
  assert.ok((await f.batch.progress(batch.id)).items.every(step=>!JSON.stringify(step.input).includes('Generated item')));
  const closing=(async()=>{await f.batch.close();await f.node.app.close();})();await until(async ()=>!f.node.executor.isActiveStep((await f.batch.progress(batch.id)).items[2].id));
  block=false;third.release();await closing;
  await f.restart();
  await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
  assert.deepEqual(calls.filter(q=>q.startsWith('Generated item')),
    ['Generated item 1','Generated item 2','Generated item 3','Generated item 3']);
  assert.equal(calls.filter(q=>q==='Summarize generated items').length,1);assert.equal(new Set(times).size,1);assert.ok(times[0]);
  assert.equal((await f.batch.progress(batch.id)).completed,3);
  assert.equal((await f.batch.result(batch.id))?.answer,'Generated answer: Summarize generated items');
});

test('a failed reducer retries without repeating successful items, and one item needs no reducer',async t=>{
  const calls:string[]=[];let fail=true;
  const f=await fixture(t,async input=>{calls.push(input.question);if(input.question==='Summarize generated items'&&fail){fail=false;throw new ExecutionFailure('permanent','generated_reduce_failed');}return answer(input);});
  const ids=[await f.note('one'),await f.note('two'),await f.note('three')],batch=await f.batch.submit(request(ids),manual(f.node));
  await until(async ()=>(await f.batch.progress(batch.id)).reduce?.state==='failed');
  assert.equal((await f.batch.progress(batch.id)).completed,3);
  await f.restart();assert.equal((await f.batch.progress(batch.id)).completed,3);
  await f.batch.retry(batch.id);
  await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
  assert.deepEqual(calls,['Generated item 1','Generated item 2','Generated item 3','Summarize generated items','Summarize generated items']);
  const single={operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Generated single query',evidenceIds:[ids[0]]}]};
  const one=await f.batch.submit(single,manual(f.node));await until(async ()=>(await f.batch.progress(one.id)).task.state==='succeeded');
  assert.equal((await f.batch.result(one.id))?.answer,'Generated answer: Generated single query');
  assert.equal((await f.batch.progress(one.id)).reduce,undefined);
  assert.equal((await f.batch.submit(single,manual(f.node))).id,one.id);
  await new Promise(resolve=>setTimeout(resolve,25));assert.equal(calls.filter(q=>q==='Generated single query').length,1);
});

test('an item authority check revalidates its frozen originals once per check',async t=>{
  let f!:Awaited<ReturnType<typeof fixture>>;
  const checked:number[]=[];
  f=await fixture(t,async input=>{
    const reads=t.mock.method(f.node.featureServices.evidenceReader.memories,'readCurrentEvidence');
    try{
      // Cancellation is synchronous. Model grants also await the PostgreSQL authority guard.
      assert.ok(input.assertContextAuthority);
      input.assertContextAuthority();await assertQueryAuthority();checked.push(reads.mock.callCount());
      input.assertContextAuthority();await assertQueryAuthority();checked.push(reads.mock.callCount());
    }finally{reads.mock.restore();}
    return answer(input);
  });
  const id=await f.note('item authority');
  const batch=await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Generated query',evidenceIds:[id]}]},manual(f.node));
  await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
  assert.deepEqual(checked,[1,2],'each fresh grant validates the current frozen input once');
});

test('a matching block name cannot authorize or disclose a different Material anchor',async t=>{
  const f=await fixture(t,async()=>assert.fail('No model work is authorized'),false);
  const id=await f.note('anchor mismatch');
  await f.node.materialOrganizer.tick(100);
  const {materials,store,featureServices:{evidenceReader}}=f.node;
  const note=(await materials.list({kind:'mote.note',limit:10})).items.find(item=>item.origin.externalId===id);
  assert.ok(note);
  const [anchor]=await materials.evidenceIds(note.ref);
  assert.ok(anchor);
  assert.deepEqual((await materials.evidence([anchor])).map(record=>record.id),[anchor]);
  assert.equal(await evidenceReader.contextDependenciesAllowed([anchor]),true);
  // Simulate a stale binding while the revision and block name still match.
  const changed=await store.db.run(`UPDATE material_state SET metadata_json=jsonb_set(metadata_json,'{anchor_id}',to_jsonb($1::text))
    WHERE kind='material_block' AND item_id=$2 AND revision=$3 AND metadata_json->>'anchor_id'=$4`,
    [randomUUID(),note.id,note.revision,anchor]);
  assert.equal(changed.changes,1);
  const bodies=await materials.evidence([anchor]),allowed=await evidenceReader.contextDependenciesAllowed([anchor]);
  assert.deepEqual({bodies:bodies.map(record=>record.id),allowed},{bodies:[],allowed:false});
});

test('batch admission retains all original pins for a long Material',async t=>{
  const f=await fixture(t,async()=>assert.fail('The model is deliberately unavailable'),false);
  const id=await f.note('x'.repeat(14_200));
  await f.node.materialOrganizer.tick(100);
  const prior=(await f.node.materials.list({kind:'mote.note',limit:10})).items.find(material=>material.origin.externalId===id);assert.ok(prior);
  const blocks=Array.from({length:14_200},(_,index)=>({id:`generated-${index}`,kind:'text' as const,format:'plain',text:'x',memberIds:['original']}));
  const material=await f.node.materials.publish({id:prior.id,kind:prior.kind,schemaVersion:1,title:'Generated long Material',origin:prior.origin,blocks,
    members:[{id:'original',kind:'capture',ref:'capture:'+id}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}},{expectedRevision:prior.revision});
  const evidenceIds=await f.node.materials.evidenceIds(material.ref);
  assert.equal(evidenceIds.length,14_200);
  const task=await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Generated long review',evidenceIds}]},manual(f.node));
  const tasks=new TaskRecords(f.node.store),item=await tasks.get(String((await f.batch.progress(task.id)).items[0].input.itemId));
  const saved=await tasks.input<{evidenceIds:string[];processingEvidence:Record<string,string>}>(item.id,item.revision,ids=>{
    assert.equal(ids.length,evidenceIds.length+1);assert.ok(ids.includes(id));
  });
  assert.ok(Buffer.byteLength(JSON.stringify(saved))>2_000_000);
  assert.deepEqual(saved.evidenceIds,evidenceIds);
  assert.ok(evidenceIds.every(pin=>saved.processingEvidence[pin]?.length===64));
  await invalidateTaskEvidence(f.node.store,[evidenceIds.at(-1)!]);
  assert.equal((await tasks.get(item.id)).state,'stale');
  await assert.rejects(async ()=>await tasks.input(item.id,item.revision,()=>assert.fail('Withdrawn input is unavailable')),{statusCode:409});
});

test('cancel before start or during a model call prevents all late item and reduce publication',async t=>{
  const started=gate(),release=gate(),calls:string[]=[];let inFlight:QueryInput|undefined;t.after(()=>release.release());
  const f=await fixture(t,async input=>{calls.push(input.question);inFlight=input;started.release();await release.promise;return answer(input);});
  const id=await f.note('one'),queued=await f.batch.submit(request([id]),manual(f.node));
  await f.batch.cancel(queued.id);await new Promise(resolve=>setTimeout(resolve,25));assert.deepEqual(calls,[]);
  const running=await f.batch.submit(request([id]),manual(f.node));await reached(started.promise);
  await f.batch.cancel(running.id);assert.equal(inFlight!.signal!.aborted,true);release.release();
  await until(async ()=>(await f.batch.progress(running.id)).items.every(step=>step.state==='cancelled'));
  assert.equal((await f.batch.progress(running.id)).task.state,'cancelled');
  assert.equal((await f.batch.progress(running.id)).reduce?.state,'cancelled');
  assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [running.id]))!.result_json,null);
  assert.deepEqual(calls,['Generated item 1']);
});

test('off drains already admitted automatic steps but admits no new work or empty selections',async t=>{
  const calls:string[]=[];const f=await fixture(t,async input=>{calls.push(input.question);return answer(input);});
  const ids=[await f.note('one'),await f.note('two'),await f.note('three'),await f.note('new')];await f.command('on');
  const roots=ids.slice(0,3).map(id=>'capture:'+id),batch=await f.batch.submit(request(ids.slice(0,3)),{kind:'automatic',purpose:'working',roots});
  await f.command('off');
  await assert.rejects(async ()=>await f.batch.submit(request([ids[3]]),{kind:'automatic',purpose:'working',roots:['capture:'+ids[3]]}));
  await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
  assert.deepEqual(calls,['Generated item 1','Generated item 2','Generated item 3','Summarize generated items']);
  await f.command('on');
  await assert.rejects(async ()=>await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'No permitted evidence',evidenceIds:[]}]},{kind:'automatic',purpose:'working',roots:['capture:'+ids[3]]}));
  assert.equal(calls.length,4);
  await assert.rejects(async ()=>await f.batch.submit(request([ids[0]]),{kind:'automatic',purpose:'working',roots:['capture:'+ids[0]]}));
});

test('stop cancels queued and in-flight automatic batches, including a late response after restart',async t=>{
  const entered=gate(),release=gate(),calls:string[]=[];let held:QueryInput|undefined;t.after(()=>release.release());
  const f=await fixture(t,async input=>{calls.push(input.question);held=input;entered.release();await release.promise;return answer(input);});
  const ids=[await f.note('one'),await f.note('two')];await f.command('on');
  const running=await f.batch.submit(request([ids[0]]),{kind:'automatic',purpose:'working',roots:['capture:'+ids[0]]});await reached(entered.promise);
  const queued=await f.batch.submit(request([ids[1]]),{kind:'automatic',purpose:'working',roots:['capture:'+ids[1]]});
  await f.command('stop');assert.equal(held!.signal!.aborted,true);release.release();
  assert.equal((await f.batch.progress(running.id)).task.state,'cancelled');assert.equal((await f.batch.progress(queued.id)).task.state,'cancelled');
  await f.restart();await f.command('on');await new Promise(resolve=>setTimeout(resolve,50));
  assert.equal((await f.batch.progress(running.id)).task.state,'cancelled');assert.equal((await f.batch.progress(queued.id)).task.state,'cancelled');
  assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [running.id]))!.result_json,null);
  assert.deepEqual(calls,['Generated item 1']);
});

test('retiring one original erases its checkpoint and prevents the aggregate or a late result',async t=>{
  const entered=gate(),release=gate();let calls=0;t.after(()=>release.release());
  const f=await fixture(t,async input=>{calls++;if(input.question==='Generated item 2'){entered.release();await release.promise;}return answer(input);});
  const ids=[await f.note('one'),await f.note('two')],batch=await f.batch.submit(request(ids),manual(f.node));await reached(entered.promise);
  assert.equal((await f.batch.progress(batch.id)).completed,1);
  const childId=String((await f.batch.progress(batch.id)).items[0].input.itemId);
  await f.node.store.delete(ids[0]);release.release();
  await until(async ()=>(await f.batch.progress(batch.id)).task.state==='stale'&&!f.node.executor.isActiveStep((await f.batch.progress(batch.id)).items[1].id));
  const tasks=new TaskRecords(f.node.store);assert.equal((await tasks.get(childId)).state,'stale');
  const child=(await f.node.store.db.get('SELECT input_json,result_json FROM task_records WHERE id=$1', [childId]))!;assert.equal(child.input_json,null);assert.equal(child.result_json,null);
  assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [batch.id]))!.result_json,null);
  assert.equal(calls,2);
});


test('stopping during reduce rejects its late output after completed item checkpoints',async t=>{
  const entered=gate(),release=gate(),calls:string[]=[];let reducer:QueryInput|undefined;t.after(()=>release.release());
  const f=await fixture(t,async input=>{calls.push(input.question);if(input.question==='Summarize generated items'){reducer=input;entered.release();await release.promise;}return answer(input);});
  const id=await f.note('one');await f.command('on');
  const batch=await f.batch.submit(request([id]),{kind:'automatic',purpose:'working',roots:['capture:'+id]});
  await reached(entered.promise);assert.equal((await f.batch.progress(batch.id)).completed,1);
  await f.command('stop');assert.equal(reducer!.signal!.aborted,true);release.release();
  await until(async ()=>!f.node.executor.isActiveStep((await f.batch.progress(batch.id)).reduce!.id));
  assert.equal((await f.batch.progress(batch.id)).task.state,'cancelled');
  assert.equal((await f.batch.progress(batch.id)).reduce?.state,'cancelled');
  assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [batch.id]))!.result_json,null);
  assert.deepEqual(calls,['Generated item 1','Summarize generated items']);
});

test('excluding contextual evidence during a call prevents publication even when another root admitted it',async t=>{
  const entered=gate(),release=gate(),calls:string[]=[];t.after(()=>release.release());
  const f=await fixture(t,async input=>{calls.push(input.question);entered.release();await release.promise;return answer(input);});
  const root=await f.note('root','generated-root'),context=await f.note('context','generated-context');await f.command('on');
  const disclosure=t.mock.method(f.node.modelAuthorizationHost,'disclosure');
  const batch=await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Generated contextual query',evidenceIds:[context]}]},
    {kind:'automatic',purpose:'working',roots:['capture:'+root]});
  await reached(entered.promise);
  assert.equal(disclosure.mock.callCount(),0,'an empty exclusion list requires no source lookup');
  await f.command('exclude',['device:generated-context']);release.release();
  await until(async ()=>!f.node.executor.isActiveStep((await f.batch.progress(batch.id)).items[0].id));
  assert.notEqual((await f.batch.progress(batch.id)).items[0].state,'succeeded');
  assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [batch.id]))!.result_json,null);
  assert.ok(disclosure.mock.callCount()>0,'the next boundary resolves contextual evidence under the changed exclusions');
  assert.deepEqual(calls,['Generated contextual query']);
});

test('a waiting background batch leaves the interactive query lane available',async t=>{
  const entered=gate(),release=gate(),calls:string[]=[];t.after(()=>release.release());
  const f=await fixture(t,async input=>{calls.push(input.question);if(input.question==='Generated item 1'){entered.release();await release.promise;}return answer(input);});
  const ids=[await f.note('one'),await f.note('two'),await f.note('three')];
  const batch=await f.batch.submit(request(ids),manual(f.node));await reached(entered.promise);
  const response=await f.node.app.inject({method:'POST',url:'/api/query',headers,payload:{question:'Generated interactive question'}});
  assert.equal(response.statusCode,200,response.body);assert.ok(calls.includes('Generated interactive question'));
  assert.equal((await f.batch.progress(batch.id)).completed,0);release.release();
  await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
});


test('assembled batches wait for a configured model without starting a provider attempt',async t=>{
  let calls=0;const f=await fixture(t,async input=>{calls++;return answer(input);},false);
  const id=await f.note('budget'),batch=await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Generated guarded query',evidenceIds:[id]}]},manual(f.node));
  await until(async ()=>(await f.batch.progress(batch.id)).items[0].state==='blocked');
  assert.equal((await f.batch.progress(batch.id)).items[0].error,'model_not_configured');assert.equal((await f.batch.progress(batch.id)).items[0].attempts,0);
  assert.equal(calls,0);assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [batch.id]))!.result_json,null);
});

for(const change of ['last-segment','source-disabled'] as const)test(`retrying a recording batch freshly rejects ${change} before model admission`,async t=>{
  let calls=0;const f=await fixture(t,async input=>{calls++;return answer(input);},false);
  const sourceId='generated-recording-retry';
  await f.node.sources.register({id:sourceId,name:'Generated recording retry',kind:'custom',deviceId:'generated-recording-device',platform:'import',retention:'archive'});
  const transcript={durationMs:32000,coverage:'full' as const,engine:'generated',segments:Array.from({length:32},(_,index)=>({
    startMs:index*1000,endMs:(index+1)*1000,speaker:'Generated speaker',text:'Generated unchanged recording segment '+index,
  }))};
  const original=await f.node.files.transcriptRevision(sourceId,{externalId:'recording',kind:'file',title:'Generated recording',deleted:false,observedAt:'2026-10-01T00:00:00Z'},'Generated original recording export',transcript,()=>{});
  const chunks=await f.node.files.chunks(original.id,0,200),ids=chunks.map(chunk=>chunk.id);
  assert.equal(ids.length,32);
  const batch=await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Review every generated recording segment',evidenceIds:ids}]},manual(f.node));
  await until(async ()=>(await f.batch.progress(batch.id)).items[0].state==='blocked');
  assert.equal((await f.batch.progress(batch.id)).items[0].error,'model_not_configured');
  if(change==='last-segment')await f.node.store.db.run('UPDATE item_chunks SET content_text=$1 WHERE id=$2', ['Generated replacement of the final exact segment',ids.at(-1)!]);
  else await f.node.sources.update(sourceId,{enabled:false});
  await f.batch.retry(batch.id);
  await until(async ()=>(await f.batch.progress(batch.id)).items[0].state==='superseded');
  const step=(await f.batch.progress(batch.id)).items[0];
  assert.equal(step.error,'input_changed');assert.equal(step.attempts,0);assert.equal(calls,0);
  assert.equal((await f.batch.progress(batch.id)).task.state,'stale');
  const itemId=String(step.input.itemId);assert.equal((await new TaskRecords(f.node.store).get(itemId)).state,'stale');
  assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [batch.id]))!.result_json,null);
  if(change==='source-disabled'){
    assert.deepEqual(await f.node.store.evidence([original.id]),[]);
    await f.node.sources.update(sourceId,{enabled:true});
  }
  assert.equal((await f.node.store.evidence([original.id]))[0].capturedAt,'2026-10-01T00:00:00.000Z');
  assert.deepEqual(await f.node.files.chunks(original.id,0,31),chunks.slice(0,31),'unrelated original segments retain their text, attribution and timing');
  if(change==='last-segment'){
    // Model the old persisted mismatch using only generated state metadata.
    await f.node.store.db.run("UPDATE task_records SET state='waiting' WHERE id IN ($1,$2)", [batch.id,itemId]);
    await f.restart();
    assert.equal((await f.batch.progress(batch.id)).task.state,'stale');assert.equal((await new TaskRecords(f.node.store).get(itemId)).state,'stale');
    assert.equal(calls,0,'startup reconciles existing terminal steps without a provider request');
  }
});


test('item and reduce calls retain the existing query usage receipts',async t=>{
  const f=await fixture(t,async(input,lease)=>{
    lease?.onFinalizer?.('host');const runId=hostRun(input,{usage:{requests:1,reportedRequests:1,inputTokens:12,outputTokens:4,totalTokens:16,cacheReadTokens:0,cacheWriteTokens:0}});
    return {...answer(input),runId};
  });
  const id=await f.note('usage'),input=request([id]),batch=await f.batch.submit(input,manual(f.node));
  await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
  const receipts=(await f.node.store.db.all("SELECT json::text AS json FROM model_usage WHERE (json#>>'{attribution,operationId}')=$1", [input.operationId]) as {json:string}[]).map(row=>JSON.parse(row.json));
  assert.equal(receipts.length,2);assert.ok(receipts.every(receipt=>receipt.status==='completed'&&receipt.tokens.inputTokens===12&&receipt.tokens.outputTokens===4));
  assert.equal((await f.batch.result(batch.id))?.usage?.status,'completed');
});


test('an admitted automatic batch resumes after restart while the owner switch remains off',async t=>{
  const entered=gate(),release=gate(),calls:string[]=[];let block=true;t.after(()=>release.release());
  const f=await fixture(t,async input=>{calls.push(input.question);if(block){entered.release();await release.promise;}return answer(input);});
  const id=await f.note('off-restart');await f.command('on');
  const batch=await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Generated admitted work',evidenceIds:[id]}]},
    {kind:'automatic',purpose:'working',roots:['capture:'+id]});
  await reached(entered.promise);await f.command('off');
  const closing=(async()=>{await f.batch.close();await f.node.app.close();})();
  await until(async ()=>!f.node.executor.isActiveStep((await f.batch.progress(batch.id)).items[0].id));
  block=false;release.release();await closing;await f.restart();
  await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
  assert.equal((await f.node.modelAuthorization.view()).state,'off');assert.deepEqual(calls,['Generated admitted work','Generated admitted work']);
});


test('a source context revision during reduce invalidates earlier item context before publication',async t=>{
  const entered=gate(),release=gate();let pin:Awaited<ReturnType<SourceContextStore['identity']>>;t.after(()=>release.release());
  const f=await fixture(t,async input=>{
    if(input.question==='Summarize generated items'){assert.deepEqual(input.contextSourceContextDependencies,[pin]);entered.release();await release.promise;return answer(input);}
    return {...answer(input),sourceContextDependencies:[pin!]};
  });
  await f.node.sources.register({id:'generated-context-source',name:'Generated source',kind:'local-files',deviceId:'generated-device',platform:'import'});
  await f.node.sources.updateContext('generated-context-source',{expectedVersion:0,description:'Generated original declaration'});
  pin=(await new SourceContextStore(f.node.store).identity('generated-context-source'))!;
  const id=await f.note('source-context'),batch=await f.batch.submit(request([id]),manual(f.node));
  await reached(entered.promise);
  await f.node.sources.updateContext('generated-context-source',{expectedVersion:1,description:'Generated revised declaration'});release.release();
  await until(async ()=>!f.node.executor.isActiveStep((await f.batch.progress(batch.id)).reduce!.id));
  assert.notEqual((await f.batch.progress(batch.id)).reduce!.state,'succeeded');
  assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [batch.id]))!.result_json,null);
});

test('a continuation freezes owner input and retains its inherited source context revision',async t=>{
 const entered=gate(),release=gate();let observed:QueryInput|undefined;t.after(()=>release.release());
 const f=await fixture(t,async input=>{observed=input;entered.release();await release.promise;return answer(input);});
 const sourceId='generated-continuation-source';await f.node.sources.register({id:sourceId,name:'Generated source',kind:'local-files',deviceId:'generated-device',platform:'import'});
 await f.node.sources.updateContext(sourceId,{expectedVersion:0,description:'Generated original declaration'});
 const pin=(await f.node.sources.contexts.identity(sourceId))!,id=await f.note('continuation');
 const taskContext={turns:[],ownerClarificationReply:{questionId:randomUUID(),reply:'  Generated literal owner input.\n'}};
 const batch=await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Generated continuation',evidenceIds:[id],taskContext,contextSourceContextDependencies:[pin]}]},manual(f.node));
 taskContext.ownerClarificationReply.reply='Generated caller mutation after admission';
 await reached(entered.promise);assert.deepEqual(observed!.contextSourceContextDependencies,[pin]);
 assert.equal((observed!.taskContext!.ownerClarificationReply as {reply:string}).reply,'  Generated literal owner input.\n');
 await f.node.sources.updateContext(sourceId,{expectedVersion:1,description:'Generated revised declaration'});release.release();
 await until(async ()=>!f.node.executor.isActiveStep((await f.batch.progress(batch.id)).items[0].id));
 assert.notEqual((await f.batch.progress(batch.id)).items[0].state,'succeeded');assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [batch.id]))!.result_json,null);
});


test('a rejected outer cancellation cannot abort work that the transaction rolls back',async t=>{
  const entered=gate(),release=gate();let held:QueryInput|undefined;t.after(()=>release.release());
  const f=await fixture(t,async input=>{held=input;entered.release();await release.promise;return answer(input);});
  const id=await f.note('transaction'),batch=await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Generated transactional cancellation',evidenceIds:[id]}]},manual(f.node));
  await reached(entered.promise);await assert.rejects(f.node.store.db.transaction(async()=>{await assert.rejects(async ()=>await f.batch.cancel(batch.id),{statusCode:409});throw Error('generated outer rollback');}),/generated outer rollback/);
  assert.equal(held!.signal!.aborted,false);release.release();
  await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
});

test('an owner request with an empty selection can answer without opening archive retrieval',async t=>{
  let observed:QueryInput|undefined;const f=await fixture(t,async input=>{observed=input;return answer(input);});
  await f.note('must-remain-outside-selection');
  const batch=await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Generated owner-only question',evidenceIds:[]}]},manual(f.node));
  await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
  assert.deepEqual(observed!.evidenceIds,[]);assert.equal(observed!.hostRetrieval,'none');
  assert.deepEqual(observed!.contextEvidenceDependencies,{version:1,complete:true,ids:[]});
  assert.equal((await f.batch.result(batch.id))?.answer,'Generated answer: Generated owner-only question');
});


test('a failed batch projects its failure and an explicit retry resumes the same immutable input',async t=>{
 let attempts=0;
 const f=await fixture(t,async input=>{if(++attempts===1)throw new ExecutionFailure('blocked','model_not_configured');return answer(input);});
 const id=await f.note('retry'),batch=await f.batch.submit({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question:'Generated retry',evidenceIds:[id]}]},manual(f.node));
 await until(async ()=>(await f.batch.progress(batch.id)).items[0].state==='blocked');
 const itemId=String((await f.batch.progress(batch.id)).items[0].input.itemId),tasks=new TaskRecords(f.node.store);
 assert.equal((await f.batch.progress(batch.id)).task.state,'blocked');assert.equal((await tasks.get(itemId)).state,'blocked');
 await f.batch.retry(batch.id);await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
 assert.equal((await tasks.get(itemId)).state,'succeeded');assert.equal(attempts,2);assert.equal((await f.batch.result(batch.id))?.answer,'Generated answer: Generated retry');
});

test('batch and owner query isolate cancellation cleanly across restart',async t=>{
 const batchEntered=gate(),batchRelease=gate(),queryEntered=gate(),queryRelease=gate(),cancelEntered=gate(),cancelRelease=gate();
 t.after(()=>{batchRelease.release();queryRelease.release();cancelRelease.release();});
 let heldBatch:QueryInput|undefined,heldQuery:QueryInput|undefined,heldCancelled:QueryInput|undefined;
 const calls:string[]=[];
 const f=await fixture(t,async input=>{
  calls.push(input.question);
  if(input.question==='Generated independent batch'){heldBatch=input;batchEntered.release();await batchRelease.promise;}
  if(input.question==='Generated cancelled owner query'){heldQuery=input;queryEntered.release();await queryRelease.promise;}
  if(input.question==='Generated cancelled batch'){heldCancelled=input;cancelEntered.release();await cancelRelease.promise;}
  return answer(input);
 });
 const original=await f.note('shared executor'),single=(question:string)=>({operationId:'workflow:'+randomUUID(),requestId:randomUUID(),items:[{question,evidenceIds:[original]}]});
 const batch=await f.batch.submit(single('Generated independent batch'),manual(f.node));await reached(batchEntered.promise);
 const queryId=randomUUID(),accepted=await f.node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id:queryId,input:{question:'Generated cancelled owner query'}}});
 assert.equal(accepted.statusCode,202,accepted.body);await reached(queryEntered.promise);
 const batchStep=(await f.batch.progress(batch.id)).items[0];
 assert.equal((await f.node.executor.get(batchStep.id))?.state,'running');assert.equal((await f.node.queryRuns.get(queryId)).status,'running');
 const cancelled=await f.node.app.inject({method:'POST',url:'/api/query-runs/'+queryId+'/cancel',headers,payload:{}});
 assert.equal(cancelled.statusCode,200,cancelled.body);assert.equal(cancelled.json().status,'cancelled');
 assert.equal(heldQuery!.signal!.aborted,true);assert.equal(heldBatch!.signal!.aborted,false);
 queryRelease.release();await until(()=>!f.node.queryRuns.isActive(queryId));
 assert.equal((await f.node.queryRuns.get(queryId)).status,'cancelled');
 assert.equal((await f.node.queryRuns.get(queryId)).turnId,undefined,'the late cancelled answer cannot write a conversation turn');
 batchRelease.release();await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
 const saved=(await f.batch.result(batch.id))!;assert.equal(saved.answer,'Generated answer: Generated independent batch');
 const item=(await f.batch.progress(batch.id)).items[0];assert.equal((await f.node.executor.get(item.id))?.state,'succeeded');
 const records=new TaskRecords(f.node.store),task=await records.get(String(item.input.itemId));
 assert.equal(task.state,'succeeded');assert.equal((await records.result<QueryResult>(task.id,task.revision,async ids=>{assert.deepEqual(ids,[original]);assert.ok(await f.node.store.isCurrentEvidence(original));}))?.runId,saved.runId);
 await f.restart();
 assert.deepEqual(await f.batch.result(batch.id),saved);
 assert.equal((await f.node.queryRuns.get(queryId)).status,'cancelled');
 assert.equal(calls.filter(value=>value==='Generated independent batch').length,1);assert.equal(calls.filter(value=>value==='Generated cancelled owner query').length,1);

 const unfinished=await f.batch.submit(single('Generated cancelled batch'),manual(f.node));await reached(cancelEntered.promise);
 const completedId=randomUUID(),other=await f.node.app.inject({method:'POST',url:'/api/query-runs',headers,payload:{id:completedId,input:{question:'Generated independent owner query'}}});
 assert.equal(other.statusCode,202,other.body);await until(async ()=>(await f.node.queryRuns.get(completedId)).status==='completed');
 const receipt=await f.node.queryRuns.get(completedId),conversation=(await f.node.app.inject({url:'/api/conversations/'+receipt.conversationId,headers})).json();
 assert.equal(conversation.turnCount,1);assert.equal(conversation.turns[0].result.answer,'Generated answer: Generated independent owner query');
 await f.batch.cancel(unfinished.id);assert.equal(heldCancelled!.signal!.aborted,true);cancelRelease.release();
 await until(async ()=>!f.node.executor.isActiveStep((await f.batch.progress(unfinished.id)).items[0].id));
 assert.equal((await f.batch.progress(unfinished.id)).task.state,'cancelled');
 assert.equal((await f.node.store.db.get('SELECT result_json FROM task_records WHERE id=$1', [unfinished.id]))!.result_json,null);
 assert.equal((await f.node.queryRuns.get(completedId)).status,'completed');
 assert.equal((await f.node.app.inject({url:'/api/conversations/'+receipt.conversationId,headers})).json().turnCount,1);
});

test('restart recovers interrupted batch and conversation-backed owner query while retaining checkpoints through reducer failure and retry',async t=>{
 const batchEntered=gate(),queryEntered=gate(),release=gate();t.after(()=>release.release());
 let interrupt=true,failReduce=true;const calls:string[]=[],times=new Map<string,Set<string>>();
 const f=await fixture(t,async input=>{
  calls.push(input.question);const values=times.get(input.question)??new Set<string>();values.add(input.contextTime!);times.set(input.question,values);
  if(interrupt&&input.question==='Generated item 3'){batchEntered.release();await release.promise;}
  if(interrupt&&input.question==='Generated restart owner query'){queryEntered.release();await release.promise;}
  if(input.question==='Summarize generated items'&&failReduce){failReduce=false;throw new ExecutionFailure('permanent','generated_reduce_failed');}
  return answer(input);
 });
 const ids=[await f.note('one'),await f.note('two'),await f.note('three')],batch=await f.batch.submit(request(ids),manual(f.node));await reached(batchEntered.promise);
 const progress=await f.batch.progress(batch.id),completed=progress.items.slice(0,2).map(step=>({stepId:step.id,taskId:String(step.input.itemId)}));
 assert.equal(progress.completed,2);
 const retained=async ()=>await Promise.all(completed.map(async ({stepId,taskId})=>({stepId,state:(await f.node.executor.get(stepId))?.state,...await f.node.store.db.get<{input_json:unknown;result_json:unknown}>('SELECT input_json,result_json FROM task_records WHERE id=$1', [taskId])})));
 const before=await retained();assert.ok(before.every(row=>row.state==='succeeded'&&Boolean(row.input_json)&&Boolean(row.result_json)));
 const mainId=(await f.node.app.inject({url:'/api/conversations/main',headers})).json().id;
 const accepted=await f.node.app.inject({method:'POST',url:'/api/conversations/messages',headers,payload:{conversationId:mainId,clientRequestId:randomUUID(),question:'Generated restart owner query',scope:{kind:'all'}}});
 assert.equal(accepted.statusCode,202,accepted.body);await reached(queryEntered.promise);
 const queryId=accepted.json().id as string;
 const closing=f.node.app.close();
 await until(()=>!f.node.executor.isActiveStep(progress.items[2].id)&&!f.node.queryRuns.isActive(queryId));
 interrupt=false;release.release();await closing;await f.restart();
 await until(async ()=>(await f.batch.progress(batch.id)).reduce?.state==='failed'&&(await f.node.queryRuns.get(queryId)).status==='completed');
 assert.deepEqual(await retained(),before,'restart and reducer failure retain the exact encrypted successful checkpoints');
 assert.equal((await f.batch.progress(batch.id)).task.state,'failed');assert.equal((await f.batch.progress(batch.id)).completed,3);
 const receipt=await f.node.queryRuns.get(queryId);assert.equal(receipt.conversationId,mainId);
 assert.equal((await f.node.app.inject({url:'/api/conversations/'+mainId,headers})).json().turnCount,1);
 await f.restart();assert.equal((await f.batch.progress(batch.id)).task.state,'failed');assert.deepEqual(await retained(),before);
 await f.batch.retry(batch.id);await until(async ()=>(await f.batch.progress(batch.id)).task.state==='succeeded');
 assert.equal((await f.batch.result(batch.id))?.answer,'Generated answer: Summarize generated items');assert.deepEqual(await retained(),before);
 assert.deepEqual(calls.filter(value=>value.startsWith('Generated item')),['Generated item 1','Generated item 2','Generated item 3','Generated item 3']);
 assert.equal(calls.filter(value=>value==='Summarize generated items').length,2);assert.equal(calls.filter(value=>value==='Generated restart owner query').length,2);
 assert.ok([...times.values()].every(values=>values.size===1),'each accepted consumer retains its semantic time through recovery');
 assert.equal((await f.node.queryRuns.get(queryId)).status,'completed');assert.equal((await f.node.app.inject({url:'/api/conversations/'+mainId,headers})).json().turnCount,1);
});

test('a failed authority read rejects without turning a valid batch into stale evidence',async t=>{
  const entered=gate(),resume=gate();
  const f=await fixture(t,async input=>{entered.release();await resume.promise;return answer(input);});
  const id=await f.note('authorization read failure');
  const batch=await f.batch.submit(request([id]),manual(f.node));
  try{
    await reached(entered.promise);
    const [item]=(await f.batch.progress(batch.id)).items;
    const reader=t.mock.method(f.node.featureServices.evidenceReader.memories,'readCurrentEvidence',async()=>{throw Error('Generated storage fault');});
    try{await assert.rejects(f.node.executor.isCurrentInputAuthority(item.id),/Generated storage fault/);}
    finally{reader.mock.restore();}
    assert.equal(await f.node.executor.isCurrentInputAuthority(item.id),true);
    await f.batch.cancel(batch.id);
    assert.equal((await f.batch.progress(batch.id)).task.state,'cancelled');
  }finally{resume.release();}
});
