import {authorizeFixtureModels,withFixtureOwnerModelWork,fixtureTopicResult} from './fixtures/model-authorization.js';
import {readAgentCredential} from './login-fixture.js';
import {fixtureMemoryPlan,fixtureMemoryWorkResult} from './fixtures/memory-planning.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {memoryRecipeScope,MemoryRecipeSettings} from '../src/memory-recipe-settings.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {memoryReviewReceiptSchema} from '../src/memory-schema.js';
import {prepareTaskContext} from '@mote/agent';

const personal={id:'mote.personal-memory',version:'5'},coding={id:'mote.coding-memory',version:'3'};
const body='I felt proud of finishing the prototype. For the prototype retry path I prevented duplicate writes with an idempotency key and verified the retry.';
const understanding=(input:QueryInput)=>input.question.includes('FINAL UNIFIED RESPONSE CONTRACT');
async function fixture(t:import('node:test').TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-auto-recipes-'));
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-auto-recipes-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'fixture',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  const calls:QueryInput[]=[],control:{failCoding:boolean;emptyResults?:boolean;invalidQuote?:boolean;deletionSame?:boolean;duringExtract?:(input:QueryInput)=>Promise<void>;duringReview?:(input:QueryInput)=>Promise<void>}={failCoding:false};
  let node:Awaited<ReturnType<typeof buildApp>>;
  const dependencies={backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async(input:QueryInput):Promise<QueryResult>=>{
    const topic=fixtureTopicResult(input);if(topic)return topic;
    const plan=await fixtureMemoryPlan(input);if(plan)return plan;
    calls.push(input);
    if(input.question.startsWith('Host Memory deletion review.'))return {answer:JSON.stringify({sameConclusion:control.deletionSame??true,newSupportEvidenceIds:[]}),citations:[],trace:[],runId:randomUUID()};
    const evidence=(await node.memories.readEvidence(input.evidenceIds!))[0],id=evidence.id;
    const common={uncertainty:'Generated session only.',admission:{layer:'memory',reason:'Generated fixture personal experience or evidenced retry decision',scope:'Generated prototype',attribution:'user'},evidenceIds:[id],evidence:[{id,quote:evidence.ocrText.trim()}]};
    const candidates=[{...common,domain:'personal',title:'Generated pride',statement:`Felt proud of finishing the prototype [${id}]`},{...common,domain:'coding',title:'Generated retry decision',statement:`For the prototype retry path, used an idempotency key and verified retry [${id}]`,coding:{kind:'decision',scope:'session',applicability:'Generated prototype retry path',validation:'tested'}}];
    let values=input.question.includes('This selected recipe publishes host-validated extraction directly')?[candidates[0]]:candidates;
    if(input.traceContext?.phase==='review'){
      await control.duringReview?.(input);
      const recipe=(await node.memoryPipeline.get(input.traceContext!.jobId!)).recipes![0];
      if(recipe.id===coding.id&&control.failCoding)throw Error('Generated independent review failure');
      values=recipe.id===coding.id?[candidates[1]]:[candidates[0]];
    }
    if(control.invalidQuote)values=values.map(value=>({...value,evidence:[{id,quote:'This generated quote does not exist in the source.'}]}));
    if(input.traceContext?.phase==='extract')await control.duringExtract?.(input);
    const range=input.evidenceRanges?.find(range=>range.id===id),quote=range?evidence.ocrText.slice(range.offset,range.offset+Math.min(range.length,120)):evidence.ocrText.slice(0,120);
    const generated=fixtureMemoryWorkResult(input,{answer:JSON.stringify(understanding(input)?{summary:'Generated bounded conversation interpretation',evidence:[{id,quote,offset:range?.offset??0}],workRecords:[],events:[],memoryCandidates:control.emptyResults?[]:values,actionCues:[]}:{memories:control.emptyResults?[]:values}),citations:[{id,capturedAt:evidence.capturedAt,appName:evidence.appName,excerpt:''}],trace:[],runId:randomUUID()});
    if(control.invalidQuote){
      // The agent repairs schema and quote failures within the same model
      // session. Exercise the host callback before returning a failed repair.
      const problem=await input.validateOutput!({...generated,runId:randomUUID()});
      assert.equal(problem?.code,'quote_not_found');
    }
    return generated;
  }}};
  node=await buildApp(config,dependencies);await node.app.ready();await authorizeFixtureModels(node);
  const configure=async(recipes:typeof personal[]|null,sourceId?:string)=>{
    const r=await node.app.inject({method:'PUT',url:'/api/memory-recipe-settings',headers:{authorization:'Bearer '+config.privateCredential!.token},payload:{recipes,...(sourceId?{sourceId}:{})}});
    assert.equal(r.statusCode,200,r.body);return r.json();
  };
  const source=async (id:string,isCoding=false)=>{await node.sources.register({id,name:'Generated '+id,kind:isCoding?'coding-agent':'custom',deviceId:'fixture',platform:'import'});await node.sourcePipelines.configure(id,{settleSeconds:0});};
  const add=async(sourceId:string,externalId:string,isCoding=false,revision='1',text=body)=>node.sources.upsert(sourceId,{externalId,revision,observedAt:'2020-01-01T00:00:00Z',kind:'message',layer:'original',text,...(isCoding?{document:{contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated',sessionId:externalId,eventId:'event',role:'user',attribution:'human',part:0,parts:1}}}:{document:{contentRole:'authored'}})});
  const publish=async()=>{await node.materialOrganizer.tick(100);await node.sourcePipelines.tick(100);};
  const run=async()=>{await node.sourcePipelines.drainMemory(node.memoryPipeline,true,100);await Promise.all((await node.memoryPipeline.list()).filter(j=>['queued','running','waiting_for_model'].includes(j.status)).map(j=>node.memoryPipeline.run(j.id)));};
  // Hold scheduling, not admission: the production queue still creates and
  // claims actual jobs. Tests can then choose a producer or restart before work.
  const queue=async()=>{const p=node.memoryPipeline;await node.sourcePipelines.drainMemory({create:async input=>await p.create(input),state:async id=>await p.state(id),cancel:async id=>await p.cancel(id),run:async()=>{}},true,100);await new Promise(resolve=>setImmediate(resolve));};
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  return {get node(){return node;},jobs:async ()=>await Promise.all((await node.memoryPipeline.list()).map(async j=>await node.memoryPipeline.get(j.id))),calls,control,config,configure,source,add,publish,run,queue,count:(phase:string)=>calls.filter(c=>c.traceContext?.phase===phase||phase==='extract'&&understanding(c)).length,async restart(){await node.app.close();node=await buildApp(config,dependencies);await node.app.ready();}};
}

for(const selected of [personal,SINGLE_PASS_PERSONAL_RECIPE])for(const empty of [false,true])test(`owner selection runs ${selected.id} with ${empty?'empty':'selected'} output and truthful publication evidence`,async t=>{
  const f=await fixture(t);await f.source('generated-selected');f.control.emptyResults=empty;
  const catalog=await f.node.app.inject({url:'/api/memory-recipes',headers:{authorization:'Bearer '+f.config.privateCredential!.token}});
  assert.equal(catalog.statusCode,200,catalog.body);
  assert.ok(catalog.json().items.some((item:any)=>item.id===SINGLE_PASS_PERSONAL_RECIPE.id&&item.review===null&&item.available));
  const view=await f.configure([selected],'generated-selected'),binding=view.items[0].binding;
  const direct=selected.id===SINGLE_PASS_PERSONAL_RECIPE.id;
  assert.equal(binding.review===null,direct);
  assert.deepEqual((await f.node.memoryRecipeSettings.selection()).map(value=>value.recipe.id),[SINGLE_PASS_PERSONAL_RECIPE.id],'a source choice does not rewrite the default');
  await f.add('generated-selected','original');await f.publish();await f.queue();
  const queued=await f.jobs();assert.equal(queued.length,1);assert.deepEqual(queued[0].recipes,[selected]);
  assert.deepEqual(queued[0].batches[0].strategy,binding,'the owner-selected identity reaches the actual automatic pipeline');
  await f.run();
  const job=await f.node.memoryPipeline.get(queued[0].id);assert.equal(job.status,'completed');
  assert.equal(f.count('extract'),1);assert.equal(f.count('review'),direct?0:1);assert.equal(f.calls.length,direct?1:2);
  const receipt=memoryReviewReceiptSchema.parse(job.batches[0].reviewReceipt);
  assert.equal(receipt.decision,direct?'not_required':'independent');
  assert.equal(receipt.policy,direct?'recipe-selected-review@1':'bounded-exact-review@1');
  assert.deepEqual(receipt.strategy,direct?binding.recipe:binding.review);
  assert.equal(receipt.reviewRunId===undefined,direct);
  if(direct)assert.equal(receipt.validation,'host-evidence@1');
  const task=prepareTaskContext(f.calls[0]);assert.equal(task.id,'extraction');assert.equal(task.skill?.id,'memory-strategy');assert.equal(task.profile.retrieval,'evidence');
  for(const call of f.calls)assert.match(call.question,/Use contextPriority:"standing" sparingly/);
  if(direct)assert.match(f.calls[0].question,/without an additional independent semantic review/);
  const reviewPhases=(await f.node.store.db.get("SELECT count(*) n FROM jobs WHERE operation_id=$1 AND (kind='memory.phase' OR kind LIKE 'memory.phase.%') AND (input#>>'{phase}')='review' AND state='succeeded'", ['memory:'+job.id]))!.n;
  assert.equal(reviewPhases,direct?0:1,'direct extraction does not manufacture an independent review checkpoint');
  assert.equal(job.memoryIds.length,empty?0:1);
  if(!empty){
    const memory=await f.node.memories.get(job.memoryIds[0]);assert.equal(memory.status,'published');assert.deepEqual(memory.strategy,binding);assert.deepEqual(memory.reviewReceipt,receipt);assert.equal(memory.reviewRunId,receipt.reviewRunId);
    if(direct)assert.equal(receipt.draftRunId,memory.runId);
    const reader=f.node.featureServices.evidenceReader.agent({diagnostics:f.node.featureServices.diagnostics}),read=await reader.memories!({id:memory.id,includeEvidence:true});
    assert.equal(read.items.length,1,'the ordinary Agent reader accepts the published result without requiring a reviewer run');assert.equal(read.sourceSpans?.length,1);assert.equal(read.sourceSpans![0].record.id,memory.evidenceIds[0]);
  }
  const before=f.calls.length;await f.restart();await f.run();assert.equal(f.calls.length,before,'restarting preserves the selected decision and valid checkpoints');
});

for(const selected of [personal,SINGLE_PASS_PERSONAL_RECIPE])for(const mutation of ['version','revoke','recipe-change','cancel','delete'] as const)test(`${selected.id} rejects late output after ${mutation}`,async t=>{
  const f=await fixture(t);await f.source('generated-fence');await f.configure([selected],'generated-fence');
  const original=await f.add('generated-fence','original');await f.publish();await f.queue();
  const job=(await f.jobs())[0];assert.ok(job);const binding=job.batches[0].strategy;
  let entered!:()=>void,release!:()=>void;const reached=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  const hold=async()=>{entered();await held;};
  if(selected.id===SINGLE_PASS_PERSONAL_RECIPE.id)f.control.duringExtract=hold;else f.control.duringReview=hold;
  const running=f.run();await reached;
  try{
    if(mutation==='version'){await f.add('generated-fence','original',false,'2',body+' Generated source revision two.');await f.publish();}
    else if(mutation==='revoke'){
      // Model another host's committed revocation without its local cancel
      // notification: publication must recheck the durable grant itself.
      f.node.memoryRecipeSettings.onApplied=undefined;
      await f.configure([selected.id===personal.id?SINGLE_PASS_PERSONAL_RECIPE:personal],'generated-fence');
    }
    else if(mutation==='recipe-change')await f.configure([selected.id===personal.id?SINGLE_PASS_PERSONAL_RECIPE:personal],'generated-fence');
    else if(mutation==='cancel')await f.node.memoryPipeline.cancel(job.id);
    else await f.node.store.delete(original.id);
  }finally{f.control.duringExtract=undefined;f.control.duringReview=undefined;release();await running;}
  await new Promise<void>(resolve=>setImmediate(resolve));
  const ended=await f.node.memoryPipeline.get(job.id);assert.notEqual(ended.status,'completed');assert.equal(ended.memoryIds.length,0);assert.equal((await f.node.memories.list()).length,0);
  if(mutation==='revoke')assert.equal(ended.batches[0].errorCode,'memory_authorization_revoked');
  assert.deepEqual(ended.batches[0].strategy,binding,'the old result never acquires the replacement recipe decision');
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});

for(const selected of [personal,SINGLE_PASS_PERSONAL_RECIPE])test(`${selected.id} rejects invalid exact quotes before publication`,async t=>{
  const f=await fixture(t);await f.source('generated-invalid');await f.configure([selected],'generated-invalid');f.control.invalidQuote=true;
  await f.add('generated-invalid','original');await f.publish();await f.run();
  const job=(await f.jobs())[0];assert.equal(job.status,'failed');assert.equal(job.memoryIds.length,0);assert.equal((await f.node.memories.list()).length,0);
  assert.ok(job.batches[0].validationFailures?.some(value=>value.code==='quote_not_found'&&value.phase==='extract'));
  assert.equal(new Set(job.batches[0].validationFailures?.filter(value=>value.code==='quote_not_found').map(value=>value.runId)).size,2,'the invalid answer and its failed in-session repair are both rejected');
  assert.equal(f.count('extract'),1,'ordinary validation failures cannot start a second extraction session');assert.equal(f.count('review'),0);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,0);
});

test('the selected direct recipe still checks applicable deletion intent without inventing semantic reviewer approval',async t=>{
  const f=await fixture(t);await f.source('generated-deletion');await f.configure([SINGLE_PASS_PERSONAL_RECIPE],'generated-deletion');
  await f.add('generated-deletion','original');await f.publish();await f.run();
  const first=(await f.jobs())[0],memory=await f.node.memories.get(first.memoryIds[0]),headers={authorization:'Bearer '+f.config.privateCredential!.token};
  const removed=await f.node.app.inject({method:'DELETE',url:'/api/memories/'+memory.id,headers});assert.equal(removed.statusCode,200,removed.body);
  const before=f.calls.length,created=await f.node.app.inject({method:'POST',url:'/api/memory-jobs',headers,payload:{evidenceIds:memory.evidenceIds,contextTime:'2026-09-02T00:00:00Z',recipes:[SINGLE_PASS_PERSONAL_RECIPE]}});
  assert.equal(created.statusCode,202,created.body);const job=await f.node.memoryPipeline.run(created.json().id);assert.equal(job.status,'completed');assert.equal(job.memoryIds.length,0);assert.equal((await f.node.memories.list()).length,0);
  const calls=f.calls.slice(before);assert.equal(calls.length,1);assert.equal(calls.filter(input=>input.traceContext?.phase==='extract').length,1);assert.equal(calls.filter(input=>input.question.startsWith('Host Memory deletion review.')).length,0,'deterministic provenance-matched deletion suppresses candidates without an extra LLM review');
  assert.equal(job.batches[0].reviewReceipt?.decision,'not_required');assert.equal(job.batches[0].reviewReceipt?.reviewRunId,undefined);assert.equal(job.batches[0].reviewReceipt?.deletionSnapshot,await f.node.memories.deletions.snapshot());
});

test('owner-selected automatic recipes share one generation, support source overrides and survive restart without replay',async t=>{
  const f=await fixture(t);assert.deepEqual((await f.node.memoryRecipeSettings.selection()).map(b=>b.recipe.id),[SINGLE_PASS_PERSONAL_RECIPE.id]);assert.equal(f.calls.length,0);
  await f.configure([personal,coding]);await f.source('diary');await f.source('coding-source',true);
  const override=await f.configure([coding],'coding-source');assert.equal(override.inherited,false);
  await f.add('diary','first');await f.add('coding-source','second',true);await f.publish();await f.run();
  assert.equal(f.count('extract'),3,'each current recipe uses its own fixed extractor');assert.equal(f.count('review'),3);
  const jobs=await f.jobs();assert.equal(jobs.length,2);assert.ok(jobs.every(j=>j.status==='completed'));assert.equal(jobs.reduce((sum,j)=>sum+(j.automaticGrants?.length??0),0),3);
  const shared=jobs.filter(j=>j.automaticGrants!.some(grant=>grant.sourceId==='diary'));assert.equal(new Set(shared.flatMap(j=>j.workPackage!.inputs!.filter(input=>input.sourceId==='diary').map(input=>input.contextTime))).size,1,'the same diary receipt keeps its semantic time across transport packages');
  const products=(await Promise.all(jobs.map(async j=>await Promise.all(j.memoryIds.map(async id=>await f.node.memories.get(id)))))).flat();assert.equal(products.length,3);
  const one=products.find(m=>m.domain==='personal')!;await f.node.memories.publish(one.id);
  await f.restart();await f.publish();await f.run();assert.equal(f.count('extract'),3);assert.equal(f.count('review'),3);
  await f.configure([coding]);assert.equal((await f.node.memories.get(one.id)).status,'published','disabling does not erase confirmed products');
  const inherited=await f.configure(null,'coding-source');assert.equal(inherited.inherited,true);assert.equal(inherited.items[0].binding.recipe.id,coding.id);
  const material=(await f.node.materials.list({sourceId:'diary'})).items[0];
  const inputKey=shared[0].automaticGrants![0].inputKey;
  await f.node.materialMemoryWork.observe(material.id,['source-body'],{inputKey,change:'rebuild'});await f.run();assert.equal(f.calls.length,6,'changing selection or rebuilding does not backfill');
});

test('explicit source inheritance withdraws its prior receipt without cancelling other sources',async t=>{
  const f=await fixture(t);await f.configure([personal]);await f.source('ordinary');await f.source('override');await f.configure([coding],'override');
  let entered!:()=>void,release!:()=>void;const reached=new Promise<void>(resolve=>entered=resolve),held=new Promise<void>(resolve=>release=resolve);
  f.control.duringReview=async input=>{if((await f.node.memoryPipeline.get(input.traceContext!.jobId!)).automaticGrants?.some(grant=>grant.sourceId==='override')){entered();await held;}};
  t.after(()=>release());
  await f.add('ordinary','default-receipt');await f.publish();await f.queue();
  await f.add('override','override-receipt');await f.publish();await f.queue();
  const jobs=await f.jobs();assert.equal(jobs.length,2);
  const running=f.run();await reached;
  try{
    await f.configure(null,'override');
    const ordinary=await f.node.store.db.all('SELECT revoked_at FROM memory_input_authorizations WHERE source_id=$1', ['ordinary']);
    const overridden=await f.node.store.db.all('SELECT revoked_at FROM memory_input_authorizations WHERE source_id=$1', ['override']);
    assert.ok(ordinary.length&&ordinary.every(row=>row.revoked_at===null));
    assert.ok(overridden.length&&overridden.every(row=>row.revoked_at!==null),'explicit inheritance withdraws prior source receipts');
  }finally{release();await running;}
  await f.restart();await f.run();
  const surviving=jobs.find(job=>job.automaticGrants?.some(grant=>grant.sourceId==='ordinary'))!;
  const withdrawn=jobs.find(job=>job.automaticGrants?.some(grant=>grant.sourceId==='override'))!;
  assert.equal((await f.node.memoryPipeline.get(surviving.id)).status,'completed');
  assert.equal((await f.node.memoryPipeline.get(withdrawn.id)).status,'cancelled');
  assert.equal((await f.node.memoryPipeline.get(withdrawn.id)).memoryIds.length,0,'late old-source review cannot commit');
  assert.equal(f.calls.length,4,'restart never replays the withdrawn or completed work');
});

test('receipt pins scopes before publication; later enablement and duplicate delivery do not backfill',async t=>{
  const f=await fixture(t);await f.source('diary');
  const denied=await f.add('diary','disabled');
  // Seed a durable denial. Later choices cannot broaden that receipt's
  // original authorization.
  await f.node.store.db.run('UPDATE memory_input_authorizations SET authorized=false WHERE capture_id=$1', [denied.id]);await f.configure([personal,coding]);await f.publish();await f.run();assert.equal(f.calls.length,0);
  assert.equal((await f.add('diary','disabled')).duplicate,true);await f.publish();await f.run();assert.equal(f.calls.length,0);
  assert.ok((await Promise.all((await f.node.materials.list({sourceId:'diary'})).items.map(async m=>await f.node.materialMemoryWork.readyForMemory(m.ref)))).some(Boolean));
  await f.add('diary','pinned');await f.publish();await f.run();
  assert.equal(f.count('extract'),2);assert.equal(f.count('review'),2);
  assert.equal((await f.jobs()).length,2);
  const grants=await f.node.store.db.all('SELECT binding_json,revoked_at FROM memory_input_authorizations WHERE capture_id!=$1 AND authorized=true', [denied.id]);
  assert.equal(grants.length,2);assert.ok(grants.every(g=>g.revoked_at===null));
  const before=f.calls.length;await f.configure([personal,coding]);await f.run();assert.equal(f.calls.length,before,'reenabling cannot restore a revoked receipt or create new work');
  await f.add('diary','fresh');await f.publish();await f.run();assert.equal(f.count('extract'),4);assert.equal(f.count('review'),4);
  const disabledMaterial=(await f.node.materials.list({sourceId:'diary'})).items.find(m=>m.origin.externalId==='disabled')!;
  const explicit=await f.node.memoryPipeline.create({evidenceIds:await f.node.materials.evidenceIds(disabledMaterial.ref),recipes:[personal]});
  assert.equal((await withFixtureOwnerModelWork(f.node,()=>f.node.memoryPipeline.run(explicit.id))).status,'completed','explicit owner work may process the otherwise unauthorized history');
});

test('one automatic reviewer failure preserves the other product and retries only the failed review after restart',async t=>{
  const f=await fixture(t);await f.source('diary');await f.configure([personal,coding]);f.control.failCoding=true;
  await f.add('diary','first');await f.publish();await f.run();
  assert.equal(f.count('extract'),2);assert.equal(f.count('review'),2);
  const failed=(await f.jobs()).find(j=>j.status==='failed')!,completed=(await f.jobs()).find(j=>j.status==='completed')!;
  assert.equal(failed.recipes![0].id,coding.id);const original=await f.node.memories.get(completed.memoryIds[0]);
  await f.restart();f.control.failCoding=false;
  assert.equal((await f.node.memoryPipeline.retry(failed.id)).status,'completed');assert.equal(f.count('extract'),2);assert.equal(f.count('review'),3);
  assert.deepEqual(await f.node.memories.get(original.id),original);
});

test('removing one scope cancels its in-flight result without vetoing an enabled sibling',async t=>{
  const f=await fixture(t);await f.source('diary');await f.configure([personal,coding]);
  let entered!:()=>void,release!:()=>void;const reached=new Promise<void>(r=>{entered=r;}),held=new Promise<void>(r=>{release=r;});
  f.control.duringReview=async input=>{if((await f.node.memoryPipeline.get(input.traceContext!.jobId!)).recipes![0].id===personal.id){entered();await held;}};
  await f.add('diary','first');await f.publish();const running=f.run();await reached;
  await f.configure([coding]);release();await running;await f.run();
  const jobs=await f.jobs();assert.equal(jobs.find(j=>j.recipes![0].id===personal.id)!.status,'cancelled');
  assert.equal(jobs.find(j=>j.recipes![0].id===personal.id)!.memoryIds.length,0);
  assert.equal(jobs.find(j=>j.recipes![0].id===coding.id)!.status,'completed');
  assert.ok((await f.node.memories.list()).every(m=>m.domain==='coding'));
  await f.configure([personal,coding]);await f.run();assert.equal((await f.node.memories.list()).length,1,'reenabling cannot revive the cancelled receipt');
});

test('unavailable selected definitions preserve their pinned receipt and do not prevent another scope from running',async t=>{
  const f=await fixture(t);await f.source('diary');const definition={id:'generated.review',version:'1',input:'memory-candidates@1',output:'memory-candidates@1',permissions:['evidence.read'],policy:'Generated reviewer'};
  const stop=f.node.memoryStrategies.registerReview(definition);
  const custom={id:'generated.recipe',version:'1'};
  f.node.memoryStrategies.registerRecipe({...custom,workContract:'range-evaluation@1',extract:{id:'mote.selected-context-extraction',version:'1'},review:{id:definition.id,version:definition.version}});
  await f.configure([custom,personal]);await f.add('diary','first');stop();await f.publish();await f.run();
  assert.equal(f.count('extract'),1);assert.equal(f.count('review'),1);
  const view=await f.node.memoryRecipeSettings.view();assert.equal(view.items.find(i=>i.binding.recipe.id===custom.id)!.available,false);
  const scope=memoryRecipeScope(view.items.find(i=>i.binding.recipe.id===custom.id)!.binding);
  const pending=await f.node.store.db.get("SELECT (metadata_json#>>'{job_id}') AS job_id,(metadata_json#>>'{error}') AS error FROM pipeline_work_queue WHERE kind='material_memory_request' AND (metadata_json#>>'{scope}')=$1", [scope]);
  assert.equal(pending!.job_id,null);assert.equal(pending!.error,'memory_enqueue_failed');
  assert.equal((await f.jobs()).length,1,'no fallback policy is silently substituted');
});

test('automatic source jobs use the owner batch limit and keep existing ranges through setting changes and restart',async t=>{
  const f=await fixture(t);f.control.emptyResults=true;await f.source('diary');await f.source('coding-source',true);
  const setBudget=async(batchCharacters:number)=>{const r=await f.node.app.inject({method:'PUT',url:'/api/memory-settings',headers:{authorization:'Bearer '+f.config.privateCredential!.token},payload:{revision:f.node.configService.revision,settings:{...f.node.lifecycle.settings(),batchCharacters}}});assert.equal(r.statusCode,200,r.body);};
  await setBudget(257);const text='🍃'.repeat(700)+body;
  await f.add('diary','first',false,'1',text);await f.add('coding-source','first',true,'1',text);await f.publish();await f.queue();
  const jobs=await f.jobs();assert.equal(jobs.length,1);assert.equal(jobs[0].automaticGrants?.length,2);
  const assertBudget=async (job:typeof jobs[number],limit:number)=>{assert.equal(job.batchCharacters,limit);const ranges=job.batches.flatMap(b=>b.evidenceRanges);assert.ok(job.batches.every(b=>b.evidenceRanges.reduce((n,r)=>n+r.length,0)<=limit));
    for(const evidence of await f.node.memories.readEvidence(job.evidenceIds)){let end=0;for(const range of ranges.filter(r=>r.id===evidence.id).sort((a,b)=>a.offset-b.offset)){assert.equal(range.offset,end);end+=range.length;const part=evidence.ocrText.slice(range.offset,end);assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(part),'Unicode remains whole');}assert.equal(end,evidence.ocrText.length);}
  };
  for(const job of jobs)await assertBudget(job,257);
  const before=jobs.map(j=>({id:j.id,ranges:j.batches.map(b=>b.evidenceRanges)}));
  await setBudget(512);await f.restart();for(const old of before)assert.deepEqual((await f.node.memoryPipeline.get(old.id)).batches.map(b=>b.evidenceRanges),old.ranges);
  await f.add('diary','second',false,'1',text);await f.publish();await f.queue();
  const fresh=(await f.jobs()).find(j=>!before.some(old=>old.id===j.id))!;await assertBudget(fresh,512);assert.ok(fresh.batches.some(b=>b.evidenceRanges.some(r=>r.length>257)));
  await f.run();assert.ok((await f.jobs()).every(j=>j.status==='completed'));assert.equal((await f.jobs()).length,2,'settings changes do not create history jobs');
  for(const call of f.calls.filter(c=>c.traceContext?.phase==='extract'||understanding(c)))assert.ok(call.evidenceRanges!.reduce((n,r)=>n+r.length,0)<=(call.traceContext!.jobId===fresh.id?512:257));
});

test('the commit boundary rejects revoked automatic permission even without local cancellation notification',async t=>{
  const f=await fixture(t);await f.source('diary');await f.configure([personal,coding]);
  f.node.memoryRecipeSettings.onApplied=undefined; // Simulate another host saving the shared policy.
  f.control.duringReview=async input=>{if((await f.node.memoryPipeline.get(input.traceContext!.jobId!)).recipes![0].id===personal.id)await f.configure([coding]);};
  await f.add('diary','first');await f.publish();await f.run();
  const rejected=(await f.jobs()).find(j=>j.recipes![0].id===personal.id)!;
  assert.equal(rejected.status,'failed');assert.equal(rejected.memoryIds.length,0);
  assert.equal(rejected.batches[0].errorCode,'memory_authorization_revoked');
  assert.equal((await f.jobs()).find(j=>j.recipes![0].id===coding.id)!.status,'completed');
});

test('enablement and revocation commit atomically and query agent credentials cannot change either',async t=>{
  const f=await fixture(t);await f.source('diary');await f.configure([personal,coding]);await f.add('diary','first');
  const before=await f.node.memoryRecipeSettings.view(),hook=f.node.memoryRecipeSettings.onChange;
  f.node.memoryRecipeSettings.onChange=async ()=>{await hook?.();throw Error('Generated config failure');};
  await assert.rejects(async ()=>await f.node.memoryRecipeSettings.configure({recipes:[coding]}),/Generated config failure/);
  assert.deepEqual(await f.node.memoryRecipeSettings.view(),before);
  assert.equal((await f.node.store.db.get('SELECT count(*) n FROM memory_input_authorizations WHERE revoked_at IS NOT NULL'))!.n,0);
  f.node.memoryRecipeSettings.onChange=hook;
  const {invitation}=f.node.connections.invite({serverUrl:'http://127.0.0.1:3456',label:'Generated collector'});
  const credential=await readAgentCredential(f.node.connections);
  for(const method of ['GET','PUT'] as const){const response=await f.node.app.inject({method,url:'/api/memory-recipe-settings',headers:{authorization:'Bearer '+credential.token},...(method==='PUT'?{payload:{recipes:[]}}:{})});assert.equal(response.statusCode,403);}
  await f.node.store.logicalBytes();
  assert.ok(await f.node.store.tableBytes('memory_control_state')>0);
  await f.publish();assert.ok(await f.node.store.tableBytes('pipeline_work_queue')>0);
});

test('current defaults and source inheritance preserve denied receipts across restart; empty persisted selections are rejected',async t=>{
  const f=await fixture(t);await f.source('diary');await f.source('inherited');
  const pinned=(await f.node.memoryRecipeSettings.selection())[0];assert.equal(pinned.recipe.id,SINGLE_PASS_PERSONAL_RECIPE.id);assert.equal(pinned.recipe.version,'1');
  await f.add('diary','denied');await f.node.store.db.run("UPDATE memory_input_authorizations SET authorized=false WHERE source_id='diary'");
  await f.node.store.db.run("UPDATE memory_control_state SET metadata_json='[]' WHERE id='mrs:default'");
  await f.node.store.db.run("INSERT INTO memory_control_state(id,item_id,kind,metadata_json,created_at,updated_at) VALUES('mrs:source:inherited','inherited','memory_recipe_setting','[]',now(),now())");
  await assert.rejects(async ()=>await f.node.memoryRecipeSettings.selection());
  await f.node.store.db.run("UPDATE memory_control_state SET metadata_json=$1 WHERE id='mrs:default'", [JSON.stringify([pinned])]);
  await assert.rejects(async ()=>await f.node.memoryRecipeSettings.selection('inherited'));
  await f.node.store.db.run("DELETE FROM memory_control_state WHERE id='mrs:source:inherited'");
  await f.restart();
  assert.deepEqual(await f.node.memoryRecipeSettings.selection(),[pinned]);
  assert.equal((await f.node.memoryRecipeSettings.view()).items[0].available,true,'restart preserves the current pinned personal component definitions');
  assert.equal((await f.node.memoryRecipeSettings.view('inherited')).inherited,true);
  assert.deepEqual(await f.node.memoryRecipeSettings.selection('inherited'),[pinned]);
  await f.publish();await f.run();assert.equal(f.calls.length,0,'restart cannot upgrade a durable denial');
  await f.add('diary','fresh');await f.add('inherited','fresh');
  // Startup organization owns its existing run; drive the real scheduler once
  // that run yields so post-startup receipts cannot be mistaken for completion.
  for(let attempt=0;attempt<20;attempt++){
    await f.publish();if((await f.node.materialOrganizer.status()).pendingChanges===0)break;
    await new Promise(resolve=>setImmediate(resolve));
  }
  await f.run();assert.equal((await f.jobs()).length,1);assert.equal((await f.jobs())[0].automaticGrants?.length,2);assert.ok((await f.jobs()).every(job=>job.status==='completed'&&job.recipes![0].id===SINGLE_PASS_PERSONAL_RECIPE.id));
  for(const sourceId of [undefined,'diary']){
    const response=await f.node.app.inject({method:'PUT',url:'/api/memory-recipe-settings',headers:{authorization:'Bearer '+f.config.privateCredential!.token},payload:{recipes:[],...(sourceId?{sourceId}:{})}});
    assert.equal(response.statusCode,400,'a new empty selection cannot disable continuous processing');
  }
});

test('pausing source intake rejects new receipts while previously accepted work retains its authorization',async t=>{
  const f=await fixture(t);await f.source('diary');await f.add('diary','accepted');
  await f.node.sources.update('diary',{enabled:false});
  await assert.rejects(f.add('diary','after-pause'),{statusCode:409});
  assert.equal((await f.node.store.db.get("SELECT count(*) n FROM memory_input_authorizations WHERE source_id='diary'"))!.n,1);
  // A paused source is unreadable in Epoch 8. Preserve the intake grant
  // but withhold execution until the owner reopens access to this original.
  const receipt=()=>f.node.store.db.get("SELECT authorized,scope,input_key,received_at FROM memory_input_authorizations WHERE source_id='diary'");
  const accepted=await receipt();assert.equal(accepted!.authorized,true);
  await f.publish();await f.run();assert.equal((await f.jobs()).length,0);
  await f.node.sources.update('diary',{enabled:true});
  await f.publish();await f.run();assert.equal((await f.jobs()).length,1);assert.equal((await f.jobs())[0].status,'completed');
  assert.deepEqual(await receipt(),accepted);
  await f.add('diary','after-resume');await f.publish();await f.run();assert.equal((await f.jobs()).length,2);
});

test('app.close keeps a held automatic Memory batch interrupted and restartable, never revoked',async t=>{
  const f=await fixture(t);await f.configure([personal,coding]);await f.source('diary');
  await f.add('diary','held');await f.publish();await f.queue();
  let entered!:()=>void;const held=new Promise<void>(resolve=>entered=resolve);let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);
  f.control.duringReview=async()=>{entered();await gate;};
  const running=f.run();await held;
  const closing=f.node.app.close();
  await new Promise(resolve=>setImmediate(resolve));
  release();await closing;await running;
  await f.restart();
  const jobs=await f.jobs();assert.ok(jobs.length>0);assert.ok(jobs.every(job=>job.status!=='failed'),'shutdown must not permanently fail accepted automatic Memory work');
  assert.equal((await f.node.store.db.get("SELECT count(*) n FROM memory_jobs WHERE (json#>>'{errorCode}')='memory_authorization_revoked'"))!.n,0);
  await f.publish();await f.run();
  assert.ok((await f.jobs()).every(job=>job.status==='completed'),'restart resumes the accepted automatic Memory work');
});
