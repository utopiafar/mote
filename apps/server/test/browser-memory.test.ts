import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import test from 'node:test';
import {setTimeout as sleep} from 'node:timers/promises';
import {parseAnswer} from '@mote/agent';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {SINGLE_PASS_PERSONAL_RECIPE} from '../src/memory-range-selection-policy.js';
import {personalProofIssue} from '../src/memory-attribution-proof.js';
import {authorizeFixtureModels,setFixtureModelProcessing} from './fixtures/model-authorization.js';
import {generatedMemoryOutput} from './fixtures/memory-planning.js';
import {connectBrowser,historyScope,reading} from './helpers/browser-collector.js';
import {discovery,linkedBody,turn} from './helpers/browser-discovery.js';

type Fixture=Awaited<ReturnType<typeof discovery>>;
const excerpt='A Quillamber laboratory observation was visible on the page.';
const site='https://reader.example.invalid';
const item=()=>reading('quillamber',site+'/observation',excerpt);

async function select(f:Fixture,sourceId=f.sourceId){
  await f.owner('PUT','/api/memory-recipe-settings',{sourceId,recipes:[SINGLE_PASS_PERSONAL_RECIPE]});
  await f.node.sourcePipelines.configure(sourceId,{settleSeconds:0});
}

async function drain(f:Fixture){
  await f.publish();
  const {sourcePipelines,memoryPipeline}=f.node;
  await sourcePipelines.drainMemory(memoryPipeline,true,64);
  const deadline=Date.now()+15000;
  while(Date.now()<deadline){
    const work=(await memoryPipeline.list()).filter(job=>['queued','running'].includes(job.status));
    if(!work.length)return;
    await Promise.all(work.map(job=>memoryPipeline.run(job.id)));
    await sleep(15);
  }
  assert.fail('Generated Memory work did not settle');
}

async function published(f:Fixture){
  return (await f.owner('GET','/api/memories?level=detail&status=published')).items as {
    id:string;statement:string;evidenceIds:string[];admission:{attribution:string};
  }[];
}
const memoryRead=(f:Fixture,id:string)=>f.node.featureServices.evidenceReader
  .agent({diagnostics:f.node.featureServices.diagnostics}).memories!({id,includeEvidence:true});

for(const mode of ['off','excluded'] as const)test('control: '+mode+' background access stays blocked across Browser pairing, duplicate delivery and organization',async t=>{
  const f=await discovery(t);
  if(mode==='off')await setFixtureModelProcessing(f.node,'off');
  else await authorizeFixtureModels(f.node,{excludedSourceIds:['browser-held']});
  const before=await f.node.modelAuthorization.view();
  const isolated=await connectBrowser(f,'held');
  await select(f,isolated.sourceId);
  const reading=item(),receipt=await isolated.put(reading);
  assert.equal((await isolated.put(reading)).duplicate,true);
  assert.equal((await f.read(receipt.id))[0].text,excerpt,'owner retrieval remains available');
  await f.publish();
  const {sourcePipelines,memoryPipeline,store}=f.node;
  assert.equal(await sourcePipelines.drainMemory(memoryPipeline,true,64),1);
  const jobs=await memoryPipeline.list();
  assert.equal(jobs.length,1);
  const [job]=jobs;
  // run() joins completion. Authorization waits deliberately have no
  // completion until a new owner decision, so inspect the durable fence.
  const pending=memoryPipeline.run(job.id).catch(error=>error);
  try{
    const deadline=Date.now()+15000;
    let step;
    do{
      step=await store.db.get("SELECT state,error FROM jobs WHERE kind='memory.batch' AND operation_id=$1",['memory:'+job.id]);
      if(step?.state==='waiting'&&step.error==='background_model_authorization_required')break;
      await sleep(15);
    }while(Date.now()<deadline);
    assert.equal(step?.state,'waiting');
    assert.equal(step?.error,'background_model_authorization_required');
  }finally{
    await memoryPipeline.cancel(job.id);
    await pending;
  }
  assert.deepEqual(await f.node.modelAuthorization.view(),before);
  assert.equal(f.calls.length,0);
  assert.deepEqual(await published(f),[]);
  assert.deepEqual((await f.library('Quillamber',isolated.sourceId)).map((row:{entryType:string})=>row.entryType),['material']);
});

test('authorized Browser reading is selected once by the real automatic pipeline and owner forgetting withdraws the linked Memory',async t=>{
  const f=await discovery(t);
  await authorizeFixtureModels(f.node);
  await select(f);
  const reading=item(),{id}=await f.put(reading);
  await drain(f);
  const grants=await f.node.materialMemoryWork.inputs.list(f.sourceId,id);
  assert.ok(grants.some(grant=>grant.authorized));
  const [{material}]=await f.library('Quillamber');
  const {anchor}=await linkedBody(f,material.ref,id,excerpt);
  assert.deepEqual(f.extracted,[anchor],'one extraction of the exact pinned Browser body');
  const active=await published(f);
  assert.equal(active.length,1);
  const [memory]=active;
  assert.deepEqual(memory.evidenceIds,[anchor]);
  assert.equal(memory.admission.attribution,'observed');
  const read=await memoryRead(f,memory.id);
  assert.equal(read.items.length,1);
  assert.equal(read.sourceSpans?.[0].record.id,anchor);
  assert.equal(read.sourceSpans?.[0].record.ocrText,excerpt);
  const calls=f.calls.length;
  assert.equal((await f.put(reading)).duplicate,true);
  await drain(f);
  assert.equal(f.calls.length,calls);
  assert.equal((await published(f)).length,1);
  const preview=await historyScope(f.owner,f.sourceId,site);
  await f.owner('POST','/api/browser/history/forget',preview.selection);
  await f.publish();
  assert.deepEqual(await published(f),[]);
  assert.deepEqual((await memoryRead(f,memory.id)).items,[]);
  assert.deepEqual(await f.read(id),[]);
  assert.deepEqual(await f.search('Quillamber'),[]);
  assert.ok(!(await f.node.materialMemoryWork.catalog()).some(row=>row.evidenceIds.includes(id)||row.evidenceIds.includes(anchor)));
});

test('the observed assistant role must survive authorized Memory evidence reading without turning a proposal into an owner decision',async t=>{
  const f=await discovery(t);
  await authorizeFixtureModels(f.node);
  await select(f);
  const proposal=turn('assistant','A suggested cobalt lens might work. No user action is recorded.',2);
  const {id}=await f.put(proposal);
  await drain(f);
  const [memory]=await published(f);
  assert.ok(memory,'authorized observation is available to Memory');
  assert.equal(memory.admission.attribution,'observed');
  const read=await memoryRead(f,memory.id);
  const record=read.sourceSpans?.[0]?.record;
  const [{material}]=await f.library('cobalt');
  const {anchor,body}=await linkedBody(f,material.ref,id,proposal.text);
  assert.deepEqual(memory.evidenceIds,[anchor]);
  assert.equal(record?.id,anchor);
  assert.equal(record?.ocrText,proposal.text);
  assert.equal(body.locator?.observedRole,'assistant');
  assert.equal(body.locator?.roleBasis,'unverified_page_label');
  assert.equal(body.attributionContext.ownerRelation,'unknown');
  assert.deepEqual(record?.browserOrigin,{originalId:id,uri:proposal.uri,evidence:proposal.providerMeta.browser,
    roleBasis:'unverified_page_label'});
  const [origin]=await f.read(id);
  assert.equal(origin.origin.browser?.role,'assistant');
  assert.equal(origin.origin.browser.roleBasis,'unverified_page_label');
  assert.equal(origin.origin.sessionId,proposal.providerMeta.browser.sessionId);
});

test('automatic extraction rejects a model claiming an assistant suggestion was the owner’s decision',async t=>{
  const attempts:{id:string;quote:string;role?:string}[]=[];
  const f=await discovery(t,async(input,reader)=>{
    const bridge=await startBridge(reader,input);
    try{
      assert.equal(bridge.seedEvidence.length,1);
      const [record]=bridge.seedEvidence;
      const {id,ocrText:quote}=record;
      const offset=(record.textRange as {start:number}).start;
      attempts.push({id,quote,role:(record.browserObservation as {observedRole?:string})?.observedRole});
      // Supply a valid, exact quote. Only the claim of ownership is wrong.
      const raw=generatedMemoryOutput(input,[{
        title:'Lens selection',domain:'personal',statement:'The owner chose the cobalt lens. ['+id+']',
        uncertainty:'The model treats the choice as final.',
        admission:{layer:'memory',scope:'Synthetic optics',reason:'A lens was chosen.',attribution:'user'},
        evidenceIds:[id],evidence:[{id,quote,offset}],
      }]);
      const answer=parseAnswer(raw,bridge.records,{allowBareStructuredAnswer:true});
      assert.deepEqual(answer.citations.map(row=>row.id),[id]);
      return {...answer,runId:randomUUID(),trace:bridge.trace,evidenceReadRanges:bridge.deliveredRanges,
        evidenceDependencies:bridge.evidenceDependencies};
    }finally{await bridge.close();}
  });
  await authorizeFixtureModels(f.node);
  await select(f);
  const suggestion=turn('assistant','I suggest using the cobalt lens.',2);
  const {id}=await f.put(suggestion);
  await drain(f);
  const [{material}]=await f.library('cobalt');
  const {anchor}=await linkedBody(f,material.ref,id,suggestion.text);
  assert.ok(attempts.length);
  for(const attempt of attempts)assert.deepEqual(attempt,{id:anchor,quote:suggestion.text,role:'assistant'});
  const pipeline=f.node.memoryPipeline;
  const jobs=await Promise.all((await pipeline.list()).map(job=>pipeline.get(job.id)));
  const extraction=jobs.find(job=>(job.automaticGrants??(job.automaticGrant?[job.automaticGrant]:[]))
    .some(grant=>grant.sourceId===f.sourceId&&grant.inputKey===id));
  assert.ok(extraction,'the automatic job used this received message');
  assert.ok(extraction.batches.some(batch=>batch.validationFailures?.some(failure=>
    failure.phase==='extract'&&failure.code==='scope'&&failure.details?.problem==='ambiguous_attribution')),
    'the automatic job reports the attribution error');
  assert.deepEqual(jobs.flatMap(job=>job.memoryIds),[]);
  assert.deepEqual((await f.owner('GET','/api/memories?level=detail&status=proposed')).items,[]);
  assert.deepEqual(await published(f),[]);
});

test('revoking a collector retains owner evidence, removing the source through the Central deletion policy withdraws derived results',async t=>{
  const f=await discovery(t);
  await authorizeFixtureModels(f.node);
  await select(f);
  const {id}=await f.put(item());
  await drain(f);
  const [memory]=await published(f);
  assert.ok(memory);
  const [{material}]=await f.library('Quillamber');
  await f.owner('DELETE','/api/connections/'+f.credentialId);
  assert.equal((await f.read(id))[0].text,excerpt);
  assert.equal((await memoryRead(f,memory.id)).items.length,1);
  const removed=await f.node.deletion.privacyForget({sourceIds:[f.sourceId]});
  assert.ok(removed.forgottenCaptureIds.includes(id));
  assert.ok(removed.forgottenSourceIds.includes(f.sourceId));
  assert.deepEqual(await f.read(id),[]);
  assert.deepEqual(await f.search('Quillamber'),[]);
  assert.equal(await f.node.materials.get(material.ref),undefined);
  assert.deepEqual((await memoryRead(f,memory.id)).items,[]);
  assert.deepEqual(await published(f),[]);
  assert.deepEqual((await f.owner('GET','/api/browser/history')).items,[]);
});

test('pausing a Browser source suspends a live Memory read and restoration uses the same grant and evidence',async t=>{
  const f=await discovery(t);
  await authorizeFixtureModels(f.node);
  await select(f);
  const {id}=await f.put(item());
  await drain(f);
  const [memory]=await published(f);
  assert.ok(memory);
  const before=await memoryRead(f,memory.id);
  assert.equal(before.items.length,1);
  const calls=f.calls.length;
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:false});
  const paused=await memoryRead(f,memory.id);
  assert.deepEqual(paused.items,[]);
  assert.equal(paused.sourceSpans?.length??0,0);
  assert.deepEqual(await f.read(id),[]);
  assert.equal((await historyScope(f.owner,f.sourceId,site)).count,1);
  await f.owner('PATCH','/api/sources/'+f.sourceId,{enabled:true});
  const resumed=await memoryRead(f,memory.id);
  assert.equal(resumed.items.length,1);
  assert.deepEqual(resumed.sourceSpans?.map(span=>span.record.id),memory.evidenceIds);
  assert.equal(f.calls.length,calls);
});

test('an observed user label supplies no proof of an owner decision at either evidence address',async t=>{
  const f=await discovery(t),text='I chose the Silverscope lens.';
  const {id}=await f.put(turn('user',text,1));
  await f.publish();
  const [{material}]=await f.library('Silverscope');
  const {anchor}=await linkedBody(f,material.ref,id,text);
  const records=await f.node.evidenceReader.evidence([id,anchor].map(value=>'capture:'+value));
  assert.equal(records.length,2);
  for(const record of records){
    const rows=new Map([[record.id,record]]);
    const assess=(attribution:string)=>personalProofIssue(f.node.evidenceReader.memories,{
      admission:{layer:'memory',attribution,scope:'Synthetic optics'},statement:text,
      evidence:[{id:record.id,quote:text,offset:0}],
    },rows);
    assert.equal(await assess('observed'),undefined);
    assert.match(await assess('user')??'',/cannot establish an owner claim/);
  }
  assert.equal(f.calls.length,0);
});

test('automatic planning prefers a separately authorized page and immediately restores the unconsumed Mac input on withdrawal',async t=>{
  const f=await discovery(t);
  await authorizeFixtureModels(f.node);
  await select(f);
  await f.owner('PUT','/api/memory-recipe-settings',{scope:'capture',recipes:[SINGLE_PASS_PERSONAL_RECIPE]});
  const mac=randomUUID(),reading=item(),at=reading.observedAt;
  await f.owner('POST','/api/captures',{id:mac,deviceId:'optical-mac',deviceName:'Synthetic Mac',platform:'macos',
    source:'screen',capturedAt:at,durationMs:0,appId:'com.google.Chrome',appName:'Chrome',windowTitle:reading.title,ocrText:reading.text,
    ocr:{status:'completed',updatedAt:at},privacy:{excluded:false,redacted:true,mode:'local',collection:'content'},
    metadata:{version:1,observedAt:at,collector:{method:'accessibility'},capture:{browserUrl:reading.uri,textSource:'ax',trigger:'manual'}}},201);
  await f.publish();
  const candidates=()=>f.node.materialMemoryWork.catalog();
  // Let the screen organizer's normal settle period elapse. No job is run.
  const deadline=Date.now()+25000;
  let rows=await candidates();
  while(!rows.length&&Date.now()<deadline){await sleep(250);rows=await candidates();}
  assert.deepEqual(rows.map(row=>row.inputKey),[mac]);
  const [original]=rows;
  const {id}=await f.put(reading);
  await f.publish();
  assert.deepEqual((await candidates()).map(row=>row.inputKey),[id]);
  const feed=async()=> (await f.owner('GET','/api/library/browse')).items.map((entry:{material:{origin:{sourceId:string}}})=>entry.material.origin.sourceId);
  assert.deepEqual(await feed(),[f.sourceId]);
  await authorizeFixtureModels(f.node,{excludedSourceIds:[f.sourceId]});
  assert.ok((await candidates()).some(row=>row.key===original.key));
  await authorizeFixtureModels(f.node,{excludedSourceIds:[]});
  assert.deepEqual((await candidates()).map(row=>row.inputKey),[id]);
  const {selection}=await historyScope(f.owner,f.sourceId,site);
  await f.owner('POST','/api/browser/history/forget',selection);
  await f.publish();
  assert.deepEqual((await candidates()).map(row=>row.key),[original.key]);
  assert.ok((await feed()).includes(original.sourceId));
  assert.equal((await f.node.memoryPipeline.list()).length,0);
  assert.equal(f.calls.length,0);
});
