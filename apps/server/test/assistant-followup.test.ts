import {assertQueryAuthority} from '../src/query-authority.js';
import {assistantChangeWork,linkedChange} from './fixtures/assistant-change-work.js';
import {testScope} from './fixtures/plugin-scope.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {AgentResponseError,assembleHostContext,estimateSerializedTokens,originalEvidenceReceipt,type QueryInput} from '@mote/agent';
import type {AttributionContext,QueryResult,QueryScope} from '@mote/shared';
import {ProviderFailure} from '@mote/shared';
import {OPENCODE_GO_PROVIDER} from '@mote/shared/models';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {TaskRecords} from '../src/task-records.js';
import {ProcessingRuntime} from '../src/processing-runtime.js';
import {semanticProcessor} from '../src/semantic-extraction.js';
import {UsageLedger} from '../src/usage.js';
import {agentModelConnection} from '../src/model-authorization-host.js';
import {StoreError,sha256} from '../src/evidence-store.js';
import {removeArtifacts} from '../src/pg-evidence.js';
import {materialId,MaterialStore} from '../src/materials.js';
import {ContextAnnotationStore} from '../src/context-annotations.js';
import {fixtureFilePolicy} from './fixtures/file-policy.js';
import {fixtureMemoryResult} from './fixtures/memory-result.js';
import {assistantBatchContext,assistantQueryInput,assistantQueryWithinCapacity,assistantRequestUsage} from '../src/assistant-request-budget.js';
import type {CodingEvidence,SourceItem} from '@mote/shared';

const all:QueryScope={kind:'all'};
const at='2026-10-01T10:00:00.000Z';
const headers={authorization:'Bearer generated-followup-owner'};
type Context={materials:{ref:string;origin:{externalId:string};changed?:boolean;attributionContext?:AttributionContext;products:{summary:string;events:unknown[]}[];body?:{text:string;complete:boolean};recording?:'new'|'context'}[];originals:{id:string;offset:number;quote:string}[];
 topicMatters?:{id:string;goal:string}[];
 cards:{id:string;revision:number;state:string;title:string;body?:string;feed?:{category?:string;subject?:string};suppressionOnly?:boolean;feedback:{action:string;note?:string}[]}[];memories:{id:string;statement:string}[];commitments:{id:string;status:string}[];mode:{kind:string}};
type Program=(context:Context,input:QueryInput)=>unknown|Promise<unknown>;
const evidence=(context:Context,needle:string)=>{
 const source=context.originals.find(original=>original.quote.includes(needle));assert.ok(source,`Original not supplied: ${needle}; context=${JSON.stringify(context.materials)}; originals=${JSON.stringify(context.originals)}`);
 return {id:source.id,offset:source.offset+source.quote.indexOf(needle),quote:needle};
};
const card=(proof:ReturnType<typeof evidence>,changes:Record<string,unknown>={})=>({action:'new',cardId:null,relatedCardIds:[],title:'Generated missing item',body:'The generated plan needs an owner.',reason:'The requirement asks for an owner.',evidence:[proof],matterId:null,...changes});
const answer=(cards:unknown[]=[],commitments:unknown[]=[],reason='Generated result')=>({reason,cards,commitments});
async function until(check:()=>boolean|Promise<boolean>,timeoutMs=10000){const end=Date.now()+timeoutMs;while(Date.now()<end){if(await check())return;await new Promise(resolve=>setTimeout(resolve,10));}throw Error('Timed out waiting for the generated batch');}

async function fixture(t:TestContext,contextWindow?:number,taskAnswer?:string,batchTimeoutMs?:number){
 const dataDir=mkdtempSync(join(tmpdir(),'mote-assistant-followup-'));
 const config:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:'generated-followup-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',baseUrl:'https://generated.invalid',...(contextWindow?{contextWindow,maxTokens:4000}:{}),apiKey:'generated-key',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 const programs:Program[]=[],seen:Context[]=[],grants:string[][]=[];let providerFailure:unknown;
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,query:async(input:QueryInput):Promise<QueryResult>=>{
  // Component-only provider double. The HTTP journeys exercise the actual
  // complete-request gate; this estimate only bounds this generated input.
  const tokens=estimateSerializedTokens({question:input.question,taskContext:input.taskContext,evidenceIds:input.evidenceIds,contextTime:input.contextTime}).tokens;
  assert.ok(tokens+4000<=32000,'generated request must fit the declared small fixture window');
  if(taskAnswer&&input.taskContext?.originatingSuggestion)return {
   answer:JSON.stringify({answer:taskAnswer,actions:[]}),citations:[],trace:[],runId:randomUUID(),
   evidenceDependencies:{version:1,complete:true,ids:[...(input.evidenceIds??[])]},
  };
  const context=input.taskContext as unknown as Context;assert.ok(context?.materials);seen.push(context);grants.push([...new Set([...(input.evidenceIds??[]),...(input.evidenceReadRanges??[]).map(range=>range.id)])]);
  const program=programs.shift();assert.ok(program,'A generated model response must be explicitly supplied');
  try{
   const produced=await program(context,input) as Record<string,unknown>;
   const hasRanges=produced&&typeof produced==='object'&&'__readRanges' in produced&&'payload' in produced;
   const answerPayload=hasRanges?produced.payload:produced;
   const evidenceReadRanges=hasRanges?produced.__readRanges as {id:string;offset:number;length:number}[]:undefined;
   return {answer:JSON.stringify(answerPayload),citations:[],trace:[],runId:randomUUID(),...(evidenceReadRanges?{evidenceReadRanges}:{}),evidenceDependencies:{version:1,complete:true,ids:[...(input.contextEvidenceDependencies?.ids??[])]}};
  }
  catch(error){providerFailure=error;throw error;}
 },close:async()=>{}}});
 const reader=node.featureServices.evidenceReader;
 const assertCurrent=async (ids:readonly string[])=>{if(!await reader.contextDependenciesAllowed(ids))throw new StoreError('Generated evidence changed',409);};
 const batch=node.batchProcessing,service=node.featureServices.assistantFollowup;
 const tasks=new TaskRecords(node.store);
 await node.app.ready();
 const runtime=new ProcessingRuntime(node.store,[],{},Date.now,undefined,node.materials,testScope(t));
 t.after(async()=>{await runtime.close();await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
 const add=async(text:string,deviceId='generated-device')=>{
  const id=randomUUID(),response=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId,deviceName:'Generated',platform:'import',capturedAt:at,text}});
  assert.equal(response.statusCode,201,response.body);await node.materialOrganizer.tick(100);
  const material=(await node.materials.list({kind:'mote.note',limit:100})).items.find(value=>value.origin.externalId===id);assert.ok(material);return {id,text,material};
 };
 const produce=async(note:Awaited<ReturnType<typeof add>>,summary="Generated requirement product",largeEvents=false)=>{
  await node.store.archive.aggregate();const segment=(await node.store.archive.page({kind:'segment'})).items.find(item=>item.members.includes(note.id));assert.ok(segment);
  const model={owner:'models' as const,fingerprint:'a'.repeat(64),revision:1,profileId:'fixture',provider:'openai',model:'generated',configured:true};
  runtime.registry.register(semanticProcessor({store:node.store,memories:node.memories,records:async ids=>await node.store.evidence(ids),selection:()=>model,usage:new UsageLedger(node.store),query:async()=>({
   answer:JSON.stringify({summary,evidence:[{id:note.id,quote:note.text}],events:largeEvents?Array.from({length:12},(_,index)=>({statement:'生成事件'+index+'。'+'丁'.repeat(1190),uncertainty:'Generated requirement',evidence:[{id:note.id,quote:note.text}]})):[{statement:'Owner asks for a named owner',uncertainty:'Generated requirement',evidence:[{id:note.id,quote:note.text}]}],memoryCandidates:[],actionCues:[]}),
   citations:[{id:note.id,capturedAt:at,appName:'Generated',excerpt:note.text}],trace:[],runId:randomUUID(),
  })}));
  const job=(await runtime.enqueue([{name:'semantic',processor:'mote.segment-understanding',artifactInputs:[{id:segment.id,revision:segment.revision}],config:{artifactId:segment.id,modelFingerprint:model.fingerprint}}])).semantic;
  await runtime.tick();assert.equal((await runtime.engine.get(job))?.state,'succeeded');
  return (JSON.parse(String((await node.store.db.get('SELECT payload_json::text AS json FROM jobs WHERE id=$1', [job]))!.json)).outputs as string[])[0];
 };
 const profile=node.modelSettings.select('chat'),admission={identities:[],connections:[agentModelConnection({kind:'profile',id:profile.id},profile.settings)]};
 const start=async(refs:string[],mode:{kind:'change'}|{kind:'briefing';after:string;before:string}={kind:'change'},scope:QueryScope=all)=>service.start({operationId:'generated:'+randomUUID(),requestId:randomUUID(),scope,materialRefs:refs,mode},admission);
 const wait=async(task:{id:string;revision:number})=>{
  const batchId=(await service.progress(task.id)).batch!.task.id;
  await until(async ()=>{
   const progress=await batch.progress(batchId);
   return ['succeeded','failed','stale','cancelled'].includes(progress.task.state)||progress.items.some(item=>['failed','stale','blocked'].includes(item.state));
  },batchTimeoutMs);
  if(providerFailure)throw providerFailure;
  const progress=await batch.progress(batchId);assert.equal(progress.task.state,'succeeded',JSON.stringify(progress));
 };
 const run=async(refs:string[],program:Program,mode?:Parameters<typeof start>[1],scope?:QueryScope)=>{programs.push(program);const task=await start(refs,mode,scope);await wait(task);return service.finish(task.id);};
 return {node,reader,batch,service,tasks,assertCurrent,programs,seen,grants,add,produce,start,wait,run,admission};
}

test('automatic recording review publishes quiet activities and updates the same goals and sources',async t=>{
 const f=await fixture(t),sourceId='generated-recording-topics';
 const {assistantCards:cards,assistantMatters:matters}=f.node.featureServices;
 t.mock.method(cards as unknown as {now:()=>string},'now',()=> '2026-10-10T12:00:00.000Z');
 t.mock.method(f.service as unknown as {now:()=>string},'now',()=> '2026-10-10T12:00:00.000Z');
 await f.node.sources.register({id:sourceId,name:'Generated recordings',kind:'feishu.recordings',deviceId:sourceId,platform:'import',retention:'archive'});
 await f.node.sourcePipelines.configure(sourceId,{settleSeconds:0});
 const matter=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated delivery review',scope:all},
  {currentEvidence:()=>[],currentTask:()=>undefined});
 let clock=Date.now();
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>clock;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const runRecording=async (captureId:string,program:Program)=>{
  f.programs.push(program);
  await f.node.assistantChanges.tick(100);
  clock+=60001;
  await f.service.tick(f.node.assistantChanges);
  const analysis=await f.node.store.db.get(`SELECT f.id FROM ${assistantChangeWork} w JOIN task_records b ON b.id=w.started_batch
   JOIN task_records f ON f.operation_id=b.operation_id WHERE w.capture_id=$1 AND f.kind='assistant.followup'`, [captureId]);
  assert.ok(analysis,'the recording enters automatic follow-up');
  const task=await f.tasks.get(String(analysis.id));
  await f.wait(task);
  await f.service.tick(f.node.assistantChanges);
  assert.equal((await f.tasks.get(task.id)).state,'succeeded');
  return f.service.finish(task.id);
 };
 const speaker='Generated speaker',opening='Generated recording context. '.repeat(50);
 const addRecording=async (externalId:string,recordedAt:string,lines:string[])=>{
  clock=Date.now();
  const ack=await f.node.files.transcriptRevision(sourceId,{externalId,kind:'file',title:'Generated recording',observedAt:at,
   document:{contentRole:'transcript',recordedAt,timeBasis:'recorded'}},lines.join('\n'),
   {durationMs:lines.length*10000,coverage:'full',engine:'generated',segments:lines.map((text,index)=>({startMs:index*10000,endMs:(index+1)*10000,text,speaker}))},()=>{});
  await f.node.materialOrganizer.tick(100);
  await f.node.sourcePipelines.tick(100);
  await f.node.executor.tick();
  await until(async ()=>['blocked','succeeded','failed'].includes(String((await f.node.store.db.get("SELECT content_text AS summary_state FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1", [ack.id]))?.summary_state)));
  const material=(await f.node.materials.list({sourceId})).items.find(value=>value.origin.externalId===externalId);
  assert.ok(material);
  return {id:ack.id,ref:material.ref};
 };
 const quote='I want to return to whether we need a delivery rehearsal.';
 const planQuote='I will inspect delivery samples on Friday.';
 const prerequisite='The access request for delivery samples has been submitted.';
 const original=await addRecording('generated-original',at,[opening,quote,planQuote,prerequisite]);
 const title='Is a delivery rehearsal needed?',body='The recording left open whether to run a rehearsal before delivery.';
 const planTitle='Inspect delivery samples';
 const activityTitle='Delivery access request submitted';
 const activity=(original:ReturnType<typeof evidence>,cardId:string|null=null)=>({
  cardId,title:activityTitle,body:'The recording reports a submitted access request.',
  feed:{category:'Work',subject:'Delivery',action:'Submitted',gist:'Requested access to delivery samples'},evidence:[original],
 });
 const result=await runRecording(original.id,context=>{
  assert.deepEqual(context.topicMatters,[{id:matter.id,goal:matter.goal}]);
  const origin=evidence(context,quote);
  return {...answer(),recordingItems:[
   {action:'new',kind:'topic',matterId:matter.id,title,body:`${body} [${origin.id}]`,evidence:{id:origin.id,quote:origin.quote}},
   {action:'new',kind:'plan',matterId:matter.id,title:planTitle,body:'The recording set aside time to inspect the delivery samples.',dueText:'Friday',
    evidence:evidence(context,planQuote),progress:{summary:'The access request was submitted.',evidence:evidence(context,prerequisite)}},
  ],activities:[activity(evidence(context,prerequisite))]};
 });
 assert.equal(result.cardIds.length,3);
 const [id,planId,activityId]=result.cardIds;
 const goals=async()=>{
  const response=await f.node.app.inject({url:'/api/assistant/goals?'+new URLSearchParams({group:'matter',scope:JSON.stringify(all)}),headers});
  assert.equal(response.statusCode,200,response.body);
  return response.json().groups.find((group:{key:{id?:string}})=>group.key.id===matter.id);
 };
 const items=async()=>(await goals())?.recordingItems as import('@mote/shared').GoalRecordingItem[];
 const feed=async()=>{
  const response=await f.node.app.inject({url:'/api/assistant-cards?'+new URLSearchParams({kinds:'activity,briefing,artifact,discovery',window:'earlier',scope:JSON.stringify(all)}),headers});
  assert.equal(response.statusCode,200,response.body);
  return response.json() as import('@mote/shared').FeedPage;
 };
 const initial=await items();
 assert.deepEqual(initial.find(item=>item.id===id),{id,kind:'topic',title,body,sourceLabel:'Generated recordings',evidenceId:original.id,recordedAt:at,revision:1});
 assert.equal(initial.find(item=>item.id===planId)?.kind,'plan');
 assert.equal(initial.find(item=>item.id===planId)?.dueText,'Friday');
 assert.deepEqual(initial.find(item=>item.id===planId)?.lastProgress,{summary:'The access request was submitted.',at,evidenceId:original.id});
 assert.equal((await cards.get(id,all)).evidence[0]?.quote,quote);
 const initialFeed=await feed();
 assert.deepEqual(initialFeed.items[0]?.activity,{kind:'milestone',at});
 assert.deepEqual(initialFeed.items.map(item=>[item.id,item.kind,item.title,item.gist,item.evidence[0].ref,item.readAt]),
  [[activityId,'activity',activityTitle,'Requested access to delivery samples','capture:'+original.id,null]]);
 assert.deepEqual(initialFeed.categories,[{name:'Work',count:1}]);
 const laterAt='2026-10-03T10:00:00.000Z',laterQuote='We set a rehearsal scope and are waiting on the schedule.';
 const clarification='The access request we sent only included the first delivery sample.';
 const later=await addRecording('generated-later',laterAt,[laterQuote,clarification]);
 const updated=await runRecording(later.id,context=>{
  assert.equal(context.cards.find(value=>value.id===id)?.title,title);
  assert.equal(context.materials.find(value=>value.ref===original.ref)?.recording,'context');
  assert.equal(context.materials.find(value=>value.ref===later.ref)?.recording,'new');
  return {...answer(),recordingItems:[{action:'update',cardId:id,progress:{summary:'Rehearsal scope set.\nSchedule pending.',evidence:evidence(context,laterQuote)}}],
   activities:[{...activity(evidence(context,clarification),activityId),body:'The submitted request only covered the first sample.'}]};
 });
 assert.deepEqual(updated.cardIds,[id,activityId]);
 assert.equal((await items()).length,2);
 assert.deepEqual((await items()).find(item=>item.id===id),{...initial.find(item=>item.id===id),revision:2,
  lastProgress:{summary:'Rehearsal scope set. Schedule pending.',at:laterAt,evidenceId:later.id}});
 assert.deepEqual((await cards.get(id,all)).evidence.map(value=>value.ref),['capture:'+original.id,'capture:'+later.id]);
 const updatedFeed=await feed();
 assert.deepEqual(updatedFeed.items.map(item=>[item.id,item.revision,item.body,item.evidence[0].ref]),
  [[activityId,2,'The submitted request only covered the first sample.','capture:'+later.id]]);
 const olderQuote='We have yet to discuss what to rehearse.';
 const older=await addRecording('generated-backfill','2026-10-02T10:00:00.000Z',[olderQuote]);
 assert.deepEqual((await runRecording(older.id,context=>({...answer(),recordingItems:[
  {action:'update',cardId:id,progress:{summary:'Rehearsal scope pending.',evidence:evidence(context,olderQuote)}},
 ]}))).cardIds,[]);
 assert.equal((await items()).find(item=>item.id===id)?.revision,2);
 const finalQuote='We decided to cancel the rehearsal.';
 const final=await addRecording('generated-final','2026-10-04T10:00:00.000Z',[finalQuote]);
 assert.deepEqual((await runRecording(final.id,context=>({...answer(),recordingItems:[
  {action:'resolve',cardId:id,progress:{summary:'The rehearsal was cancelled.',evidence:evidence(context,finalQuote)}},
 ]}))).cardIds,[id]);
 assert.deepEqual((await items()).map(item=>item.id),[planId]);
 await assert.rejects(f.run([later.ref],context=>{
  const proof=evidence(context,clarification);
  return {...answer(),activities:[activity(proof),activity({...proof,quote:'Generated fabricated activity evidence.'})]};
 }),/outside the selected new recording/);
 assert.deepEqual((await feed()).items,updatedFeed.items,'a failed proof cannot partially publish another activity');
 assert.deepEqual(await cards.notificationCandidates(all),[]);
});

test('Coding progress stays in history, while a current next step must cite the actual owner request',async t=>{
 const f=await fixture(t),source='generated-coding',parent=randomUUID(),child=randomUUID(),turn=randomUUID();
 await f.node.sources.register({id:source,name:'Generated Coding',kind:'coding-agent',deviceId:'generated-device',platform:'macos'});
 await f.node.sourcePipelines.configure(source,{settleSeconds:0});
 const event=(sessionId:string,entry:number,role:CodingEvidence['role'],text:string,extra:Partial<CodingEvidence>={}):SourceItem=>({
  externalId:sessionId+':'+entry,revision:'initial',kind:'message',layer:'original',observedAt:at,text,title:'',
  document:{recordedAt:at,contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-workspace',
   sessionId,turnId:turn,eventId:sessionId+':'+entry,role,order:{entry,event:0},part:0,parts:1,
   ...(role==='user'?{attribution:'human' as const}:role==='assistant'?{attribution:'agent' as const,channel:'final'}:{}),...extra}},
 });
 const report='Generated agent report of prior work.',request='Generated request to prepare the parent review.',steer='Generated change to a delegated check.';
 await f.node.sources.upsertBatch(source,[event(child,1,'assistant',report,{childSession:true}),event(child,2,'user',steer,{childSession:true})]);
 await f.node.sourcePipelines.tick();
 const material=(await f.node.materials.list({sourceId:source})).items.find(value=>value.origin.sessionId===child)!;
 assert.ok(material);const anchor=(await f.node.materials.evidenceIds(material.ref))[0]!;
 const cards=f.node.featureServices.assistantCards,legacy=randomUUID();
 await cards.publish({id:legacy,kind:'suggestion',matterId:null,version:'old',state:'open',title:'Generated older suggestion',body:report,reminderReason:'Generated old reminder',
  evidence:[{id:anchor,quote:report}],evidenceDependencies:{version:1,complete:true,ids:[anchor]}},undefined,all,f.assertCurrent);
 assert.equal((await cards.page({scope:all})).items.length,0);
 assert.equal((await cards.notificationCandidates(all)).length,0);
 assert.equal((await cards.get(legacy,all)).taskScope,null);
 const withoutParent=await f.run([material.ref],context=>answer([card(evidence(context,report)),card(evidence(context,steer),{
  codingNextStep:{kind:'prepare',whyNow:'Generated check is pending.',goal:'Prepare the delegated check.',request:evidence(context,steer)},
 })]));
 assert.deepEqual(withoutParent.cardIds,[]);
 await f.node.sources.upsertBatch(source,[event(parent,1,'user',request),event(parent,2,'tool_result','',{launch:{childSessionId:child,turnId:turn}})]);
 await f.node.sourcePipelines.tick();
 const parentMaterial=(await f.node.materials.get((await f.node.materials.codingContext(material))!.ref))!;
 const next=await f.run([material.ref],context=>answer([card(evidence(context,report),{
  codingNextStep:{kind:'prepare',whyNow:'Generated review is tomorrow.',goal:'Prepare a one-page review checklist.',request:evidence(context,request)},
 })]));
 assert.equal(next.cardIds.length,1);
 const published=(await cards.page({scope:all})).items[0]!;
 assert.equal(published.codingNextStep?.goal,'Prepare a one-page review checklist.');
 assert.deepEqual(published.evidenceOrigins.map(item=>[item.provider,item.speaker,item.recordedAt]),[['codex','agent',at],['codex','user',at]]);
 assert.deepEqual(published.evidence.map(item=>item.quote),[report,request]);
 await f.node.materials.redactUntilRebuilt(parentMaterial.id);
 assert.equal(await f.node.materials.codingContext(material),undefined);
 assert.equal((await cards.page({scope:all})).items.length,0);
});

test('large owner selection stays host-side while the model sees only the chosen originals',async t=>{
 const f=await fixture(t),note=await f.add('Generated scoped original with a complete exact quote.');
 const anchors=await f.node.materials.evidenceIds(note.material.ref),unavailable=Array.from({length:53_000},()=>randomUUID());
 const scope:QueryScope={kind:'selection',evidenceIds:[note.id,...anchors,...unavailable],timeZone:'Asia/Shanghai'};
 assert.ok(Buffer.byteLength(JSON.stringify(scope))>2_000_000,'one complete frozen selection can exceed the general task payload limit');
 f.programs.push(()=>answer());
 const task=await f.start([note.material.ref],{kind:'change'},scope);
 await f.wait(task);
 assert.deepEqual((await f.tasks.input<{input:{scope:QueryScope}}>(task.id,task.revision,f.assertCurrent)).input.scope,scope);
 assert.deepEqual((f.seen[0] as Context&{scope:unknown}).scope,{kind:'selection',timeZone:'Asia/Shanghai'});
 assert.deepEqual(new Set(f.grants[0]),new Set([note.id,...anchors]));
 assert.ok(f.seen[0].originals.some(item=>anchors.includes(item.id)&&item.quote===note.text));
 assert.equal((await f.service.finish(task.id)).reason,'Generated result');
});

test('each execution grant validates shared Assistant context once and checks again after revocation',async t=>{
 const f=await fixture(t),note=await f.add('Generated original for a shared batch authority check.');
 f.programs.push(async (_context,input)=>{
  assert.ok(input.assertContextAuthority);
  const checks=t.mock.method(f.service,'assertBatchDependencies');
  input.assertContextAuthority();await assertQueryAuthority();
  assert.equal(checks.mock.callCount(),1,'parent and item should share the current Assistant dependency check');
  input.assertContextAuthority();await assertQueryAuthority();
  assert.equal(checks.mock.callCount(),2,'a new authority boundary must check again');
  await f.node.store.delete(note.id);
  await assert.rejects(async()=>{input.assertContextAuthority!();await assertQueryAuthority();});
  return answer();
 });
 const task=await f.start([note.material.ref]),batchId=(await f.service.progress(task.id)).batch!.task.id;
 await until(async ()=>(await f.batch.progress(batchId)).items[0].state==='superseded');
 assert.equal((await f.batch.progress(batchId)).items[0].error,'input_changed');
 await assert.rejects(async ()=>await f.batch.result(batchId),{statusCode:409});
});

test('assistant analysis retains exact scoped import authorship and source dates without Memory, and a changed declaration fences its saved result',async t=>{
 const f=await fixture(t),sourceId='generated-authored-journal',otherSource='generated-unrelated-dialogue';
 for(const id of [sourceId,otherSource])await f.node.sources.register({id,name:id,kind:'custom',deviceId:'generated-device',platform:'import'});
 await f.node.sources.update(sourceId,{ownerRelation:'owner'});
 const instruction='  I authored the journal narrator. The visitor and quoted AI remain separate actors.\nOriginal dates use +08:00.  ';
 const description='  Generated journal dates are authored dates, not import times.\nOnly the narrator is me; other participants remain distinct.  ';
 await f.node.sources.updateContext(sourceId,{expectedVersion:0,description});
 const attribution=new ContextAnnotationStore(f.node.store);
 const text='2026-09-30T19:30:00+08:00 Narrator: I plan a walk. Visitor: I prefer staying home. AI: I can explain the route.';
 const capture=await f.node.sources.upsert(sourceId,{externalId:'journal',revision:'1',observedAt:at,kind:'message',layer:'original',text},undefined,async ack=>{if(!ack.duplicate)await attribution.setImportNote(ack.id,instruction);});
 const other=await f.node.sources.upsert(otherSource,{externalId:'dialogue',revision:'1',observedAt:at,kind:'message',layer:'original',text:'Narrator: I prefer cycling.'});
 const publish=async (id:string,originalId:string,body:string)=>await f.node.materials.publish({id:materialId(id,'entry'),kind:'mote.message',schemaVersion:1,title:'Generated participant dialogue',origin:{sourceId:id,externalId:'entry'},
  members:[{id:'original',kind:'capture',ref:'capture:'+originalId}],blocks:[{id:'body',kind:'text',format:'plain',text:body,memberIds:['original']}],
  artifacts:[{key:'body',state:'ready',blockIds:['body']}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const material=await publish(sourceId,capture.id,text),unrelated=await publish(otherSource,other.id,'Narrator: I prefer cycling.');
 const inspect=(context:Context,expectedDescription:string|undefined,version:number)=>{
  assert.deepEqual(context.memories,[],'original declarations must not depend on a generated Memory to reach the interpreter');
  const selected=context.materials.find(value=>value.ref.includes(material.id))!,current=selected.attributionContext;
  assert.ok(current,'the interpreter receives the current authorized attribution context');assert.equal(current.ownerRelation,'owner');
  assert.equal(current.itemAnnotations?.find(entry=>entry.targetId===capture.id)?.note,instruction);
  assert.equal(current.sourceContexts?.[0]?.sourceId,sourceId);assert.equal(current.sourceContexts?.[0]?.version,version);
  if(expectedDescription!==undefined)assert.equal(current.sourceContexts?.[0]?.description,expectedDescription);
  assert.deepEqual(selected.products,[]);assert.ok(selected.body?.text.includes('2026-09-30T19:30:00+08:00'));
  const separate=context.materials.find(value=>value.ref===unrelated.ref)!.attributionContext!;
  assert.equal(separate.ownerRelation,'unknown');assert.equal(separate.itemAnnotations,undefined);assert.equal(separate.sourceContexts,undefined,'a shared participant label cannot inherit another original’s declaration');
  return evidence(context,'Narrator: I plan a walk.');
 };
 f.programs.push(context=>answer([card(inspect(context,description,1))]));
 const task=await f.start([material.ref,unrelated.ref]);await f.wait(task);
 const changed='Generated revised source declaration: retain the original +08:00 dates and keep the visitor and AI separate.';
 await f.node.sources.updateContext(sourceId,{expectedVersion:1,description:changed});
 await assert.rejects(f.service.finish(task.id),error=>error instanceof StoreError&&[404,409].includes(error.statusCode));
 assert.deepEqual((await f.node.featureServices.assistantCards.page({scope:all})).items,[],'an old saved interpretation cannot publish after its owner declaration changed');
 const retained=(await f.node.materials.get(material.id))!;assert.equal(retained.ref,material.ref,'source description updates apply forward-only without republishing existing Materials');
 const oldRun=await f.run([retained.ref,unrelated.ref],context=>answer([card(inspect(context,undefined,1))]));
 assert.equal(oldRun.cardIds.length,1,'new analysis on an existing historical Material succeeds without 409 deadlock');
 const laterCapture=await f.node.sources.upsert(sourceId,{externalId:'journal-later',revision:'1',observedAt:at,kind:'message',layer:'original',text},undefined,async ack=>{if(!ack.duplicate)await attribution.setImportNote(ack.id,instruction);});
 const laterMaterial=await f.node.materials.publish({id:materialId(sourceId,'entry-later'),kind:'mote.message',schemaVersion:1,title:'Generated participant dialogue later',origin:{sourceId,externalId:'entry-later'},
  members:[{id:'original',kind:'capture',ref:'capture:'+laterCapture.id}],blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:['original']}],
  artifacts:[{key:'body',state:'ready',blockIds:['body']}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
 const result=await f.run([laterMaterial.ref,unrelated.ref],context=>{
  const selected=context.materials.find(value=>value.ref===laterMaterial.ref)!,current=selected.attributionContext!;
  assert.equal(current.sourceContexts?.[0]?.version,2);assert.equal(current.sourceContexts?.[0]?.description,changed);
  return answer([card(evidence(context,'Narrator: I plan a walk.'))]);
 });
 assert.equal(result.cardIds.length,1);assert.ok((await f.node.featureServices.assistantCards.get(result.cardIds[0],all)).sourceContextDependencies.some(value=>value.sourceId===sourceId&&value.version===2));
});

test('preparing an assistant preview of many small blocks batches original checks and lets unrelated work run',async t=>{
 const f=await fixture(t),parts=Array.from({length:80},(_,n)=>'Generated block '+n+'. '),note=await f.add(parts.join(''));
 const blocks=parts.map((text,n)=>({id:'generated-block-'+n,kind:'text' as const,format:'plain',text,memberIds:['original']}));
 const material=await f.node.materials.publish({id:note.material.id,kind:'mote.note',schemaVersion:1,title:'Generated segmented note',origin:note.material.origin,
  blocks,members:[{id:'original',kind:'capture',ref:'capture:'+note.id}],artifacts:[{key:'source-body',state:'ready',blockIds:blocks.map(block=>block.id)}],coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}},{expectedRevision:note.material.revision});
 const expected=new Map((await f.node.materials.evidenceIds(material.ref)).map((id,index)=>[id,parts[index]]));
 f.programs.push(context=>{
  assert.equal(context.materials[0].body?.complete,false,'the bounded preview must not claim the whole source');
  assert.ok(context.originals.length>30);for(const original of context.originals)assert.equal(original.quote,expected.get(original.id)?.slice(original.offset,original.offset+original.quote.length));
  assert.equal(context.originals[0].quote,parts[0]);return answer();
 });
 let fullReads=0;const evidenceIds=MaterialStore.prototype.evidenceIds;
 const spy=t.mock.method(MaterialStore.prototype,'evidenceIds',async function(this:MaterialStore,...args:Parameters<typeof evidenceIds>){if(args[0]===material.ref)fullReads++;return await evidenceIds.apply(this,args);});
 let yielded=false;const turn=new Promise<void>(resolve=>setImmediate(()=>{yielded=true;resolve();}));
 const task=await f.start([material.ref]);spy.mock.restore();
 t.diagnostic(`preview preparation checked the full Material ${fullReads} times`);
 assert.ok(fullReads<=8,`the whole Material must not be checked again for each preview quote (${fullReads} reads)`);
 assert.equal(yielded,true,'unrelated event-loop work must run before preview preparation completes');
 await turn;await f.wait(task);
 const batchId=(await f.service.progress(task.id)).batch!.task.id,firstAnchor=[...expected.keys()][0];
 const reads=t.mock.method(f.reader.memories,'readEvidence');
 assert.equal(await f.service.assertBatchDependencies(batchId,[firstAnchor]),true);
 const hydratedActiveBody=reads.mock.calls.some(call=>call.arguments[0].some(id=>expected.has(id)));reads.mock.restore();
 assert.equal(hydratedActiveBody,false,'an active Formal anchor needs the same current identity and disclosure checks without reopening its body');
 const result=await f.service.finish(task.id);assert.deepEqual(result.cardIds,[]);assert.deepEqual(result.commitmentIds,[]);
});

test('deletion during assistant preview preparation prevents model admission after its event-loop yield',async t=>{
 const f=await fixture(t),note=await f.add('Generated original withdrawn during preview preparation.');
 f.programs.push(()=>answer());let deleted=false;
 const withdrawal=new Promise<void>(resolve=>setImmediate(async ()=>{await f.node.store.delete(note.id);deleted=true;resolve();}));
 await assert.rejects(f.start([note.material.ref]),error=>error instanceof StoreError&&[404,409].includes(error.statusCode));
 await withdrawal;assert.equal(deleted,true);assert.equal(f.seen.length,0,'withdrawn originals must not reach the interpreter');
});

async function versionedMaterial(f:Awaited<ReturnType<typeof fixture>>,sourceId='generated-revision-source',externalId='generated-document'){
 await f.node.sources.register({id:sourceId,name:'Generated',kind:'custom',deviceId:'generated-device',platform:'import'});
 return async(revision:string,text:string)=>{
  const capture=await f.node.sources.upsert(sourceId,{externalId,revision,observedAt:at,kind:'message',layer:'original',text});
  const id=materialId(sourceId,externalId),previous=await f.node.materials.get(id);
  const material=await f.node.materials.publish({id,kind:'mote.message',schemaVersion:1,title:'Generated document',origin:{sourceId,externalId,deviceId:'generated-device',firstAt:at,lastAt:at},
   blocks:[{id:'body',kind:'text',format:'plain',text,memberIds:['original']}],members:[{id:'original',kind:'capture',ref:'capture:'+capture.id}],coverage:{state:'complete'},fidelity:{state:'derived'},retention:{original:'retained',policy:'keep'}},previous?{expectedRevision:previous.revision}:undefined);
  return {capture,material};
 };
}

test('real stored Material and semantic product feed the batch consumer; the later original resolves the same suggestion and updates a commitment',async t=>{
 const f=await fixture(t),requirement=await f.add('Generated requirement: name an owner.'),draft=await f.add('Generated draft: the owner is missing.'),artifact=await f.produce(requirement);
 const first=await f.run([requirement.material.ref,draft.material.ref],context=>{
  assert.ok(context.materials.some(material=>material.products.some(product=>product.summary==='Generated requirement product')));
  const requirementProof=evidence(context,requirement.text),draftProof=evidence(context,draft.text);
  return answer([{...card(requirementProof),evidence:[requirementProof,draftProof]}],[{commitmentId:null,kind:'commitment',occurredAt:null,summary:'Generated owner assignment is pending.',changes:{title:'Assign an owner',status:'pending_confirmation'},evidence:[requirementProof]}]);
 });
 assert.equal(first.cardIds.length,1);assert.equal(first.commitmentIds.length,1);
 const original=await f.node.featureServices.assistantCards.get(first.cardIds[0],all);assert.equal(original.state,'open');
 const update=await f.add('Generated update: Alex is the owner.');
 const second=await f.run([requirement.material.ref,draft.material.ref,update.material.ref],context=>{
  const proof=evidence(context,update.text),existing=context.cards.find(value=>value.id===original.id)!;
  assert.equal(existing.revision,original.revision);
  return answer([card(proof,{action:'resolve',cardId:existing.id,relatedCardIds:[existing.id],title:'Owner assigned',body:'Alex is the owner.',reason:'The later original names Alex.'})],
   [{commitmentId:first.commitmentIds[0],kind:'progress',occurredAt:null,summary:'The owner was assigned.',changes:{status:'completed'},evidence:[proof]}]);
 });
 assert.deepEqual(second.cardIds,[original.id]);assert.deepEqual(second.commitmentIds,first.commitmentIds);
 const resolved=await f.node.featureServices.assistantCards.get(original.id,all);assert.equal(resolved.state,'resolved');assert.equal(resolved.revision,2);
 assert.equal((await f.node.featureServices.assistantCommitments.get(first.commitmentIds[0],all)).status,'completed');
 assert.equal((await f.node.featureServices.assistantCards.history(original.id,{scope:all})).items.length,2);
 assert.ok(resolved.evidence.some(item=>item.quote===update.text));
 await f.node.store.db.transaction(tx=>removeArtifacts(tx,[artifact]));
 await assert.rejects(async ()=>await f.node.featureServices.assistantCards.get(original.id,all),{statusCode:404});
 await assert.rejects(async ()=>await f.node.featureServices.assistantCommitments.get(first.commitmentIds[0],all),{statusCode:404});
 assert.equal((await f.node.store.evidence([requirement.id])).length,1,'retiring a derived product does not delete its original');
});

test('no new help is a valid serialized result and empty selection never reaches the model',async t=>{
 const f=await fixture(t),note=await f.add('Generated independent note.');
 const result=await f.run([note.material.ref],()=>answer([],[],'No supported new help.'));
 assert.deepEqual(result,{reason:'No supported new help.',cardIds:[],commitmentIds:[]});
 const before=f.seen.length;await assert.rejects(f.start([note.material.ref],undefined,{kind:'selection',evidenceIds:[]}),{statusCode:409});assert.equal(f.seen.length,before);
});

test('owner correction fences a completed older analysis and is read by the next interpretation',async t=>{
 const f=await fixture(t),note=await f.add('Generated requirement: deliver the plan.'),refs=[note.material.ref];
 const created=await f.run(refs,context=>answer([card(evidence(context,note.text))]));const id=created.cardIds[0];
 f.programs.push(context=>answer([card(evidence(context,note.text),{action:'update',cardId:id,relatedCardIds:[id],body:'Outdated interpretation.'})]));
 const pending=await f.start(refs);await f.wait(pending);
 const snapshot=await f.tasks.input<{batchId:string}>(pending.id,pending.revision,f.assertCurrent),itemId=((await f.batch.progress(snapshot.batchId)).items[0].input as {itemId:string}).itemId;
 const current=await f.node.featureServices.assistantCards.get(id,all);
 const feedback=await f.node.app.inject({method:'POST',url:`/api/assistant-cards/${id}/feedback?scope=${encodeURIComponent(JSON.stringify(all))}`,headers,payload:{expectedRevision:current.revision,action:'correct',note:'The owner says the plan is already delivered.'}});
 assert.equal(feedback.statusCode,200,feedback.body);await assert.rejects(f.service.finish(pending.id),{statusCode:409});
 for(const workId of [pending.id,snapshot.batchId,itemId]){const row=(await f.node.store.db.get('SELECT state,input_json,result_json FROM task_records WHERE id=$1', [workId]))!;
  assert.equal(row.state,'stale');assert.equal(row.input_json,null);assert.equal(row.result_json,null);
 }
 const next=await f.run(refs,context=>{
  const original=context.cards.find(value=>value.id===id)!;assert.ok(original.feedback.some(value=>value.note==='The owner says the plan is already delivered.'));
  return answer([card(evidence(context,note.text),{action:'resolve',cardId:id,relatedCardIds:[id],body:'The owner corrected the previous assessment.',reason:'The owner confirmed delivery.'})]);
 });
 assert.deepEqual(next.cardIds,[id]);const saved=await f.node.featureServices.assistantCards.get(id,all);assert.equal(saved.state,'resolved');assert.doesNotMatch(saved.body,/Outdated interpretation/);
});

test('two analyses based on one card revision cannot overwrite each other and a fresh interpretation preserves both inputs',async t=>{
 const f=await fixture(t),initial=await f.add('Generated requirement: record both details.'),a=await f.add('Generated first detail: budget approved.'),b=await f.add('Generated second detail: date confirmed.');
 const created=await f.run([initial.material.ref],context=>answer([card(evidence(context,initial.text))]));const id=created.cardIds[0];
 f.programs.push(context=>answer([card(evidence(context,a.text),{action:'update',cardId:id,relatedCardIds:[id],body:'Budget approved.'})]));
 const one=await f.start([initial.material.ref,a.material.ref]);
 f.programs.push(context=>answer([card(evidence(context,b.text),{action:'update',cardId:id,relatedCardIds:[id],body:'Date confirmed.'})]));
 const two=await f.start([initial.material.ref,b.material.ref]);await Promise.all([f.wait(one),f.wait(two)]);
 await f.service.finish(one.id);await assert.rejects(f.service.finish(two.id),{statusCode:409});
 const retry=await f.run([initial.material.ref,a.material.ref,b.material.ref],context=>{
  assert.match(context.cards.find(value=>value.id===id)!.body!,/Budget approved/);
  return answer([card(evidence(context,a.text),{action:'update',cardId:id,relatedCardIds:[id],body:'Budget approved; date confirmed.',evidence:[evidence(context,a.text),evidence(context,b.text)]})]);
 });
 assert.deepEqual(retry.cardIds,[id]);const saved=await f.node.featureServices.assistantCards.get(id,all);assert.match(saved.body,/Budget approved; date confirmed/);
 assert.deepEqual(new Set(saved.evidence.map(item=>item.quote)),new Set([a.text,b.text]));
});

test('never-remind feedback suppresses the same issue even under a different title, while a separate issue remains possible',async t=>{
 const f=await fixture(t),note=await f.add('Generated plan has an open owner question.'),later=await f.add('Generated new source mentions the same owner question.');
 const first=await f.run([note.material.ref],context=>answer([card(evidence(context,note.text))]));const id=first.cardIds[0];
 const current=await f.node.featureServices.assistantCards.get(id,all),response=await f.node.app.inject({method:'POST',url:`/api/assistant-cards/${id}/feedback?scope=${encodeURIComponent(JSON.stringify(all))}`,headers,payload:{expectedRevision:current.revision,action:'never_remind'}});
 assert.equal(response.statusCode,200,response.body);
 const result=await f.run([note.material.ref,later.material.ref],context=>{
  assert.ok(context.cards.find(value=>value.id===id)!.feedback.some(item=>item.action==='never_remind'));
  return answer([card(evidence(context,later.text),{title:'Completely renamed suggestion',relatedCardIds:[id]})],[],'Owner opted out of this issue.');
 });
 assert.deepEqual(result.cardIds,[]);assert.equal((await f.node.featureServices.assistantCards.page({scope:all})).items.length,1);
 const other=await f.run([note.material.ref,later.material.ref],context=>answer([card(evidence(context,later.text),{title:'Different independent issue',body:'An independent issue.'})]));
 assert.equal(other.cardIds.length,1);assert.notEqual(other.cardIds[0],id);
});

test('briefing reads corrected current Memory and keeps cancellation distinct from completed progress',async t=>{
 const f=await fixture(t),work=await f.add('Generated project progress: draft delivered.'),life=await f.add('Generated appointment is Monday.');
 const record=(await f.node.store.evidence([life.id]))[0]!;
 const result:QueryResult={answer:JSON.stringify({memories:[{title:'Generated appointment',statement:`${life.text} [${life.id}]`,uncertainty:'Generated fixture',evidenceIds:[life.id]}]}),citations:[{id:life.id,capturedAt:at,appName:'Generated',excerpt:life.text}],trace:[],runId:randomUUID()};
 const draft=(await f.node.memories.extract(await fixtureMemoryResult(f.node.memories,result),'generated')).items[0]!,old=await f.node.memories.publish(draft.id,draft.version);
 const correction=await f.node.app.inject({method:'POST',url:`/api/memories/${old.id}/correct`,headers,payload:{version:old.version,title:'Generated corrected appointment',statement:'The appointment was cancelled.'}});
 assert.equal(correction.statusCode,200,correction.body);
 const current=correction.json();
 const briefing=await f.run([work.material.ref,life.material.ref],context=>{
  assert.ok(context.memories.some(memory=>memory.id===current.id&&memory.statement.includes('cancelled')));
  assert.ok(!context.memories.some(memory=>memory.id===old.id));
  return answer([card(evidence(context,work.text),{title:'Generated daily briefing',body:'The draft was delivered. The appointment was cancelled.',reason:'Current Memory contains the owner correction.'})]);
 },{kind:'briefing',after:'2026-10-01T00:00:00Z',before:'2026-10-02T00:00:00Z'});
 const saved=await f.node.featureServices.assistantCards.get(briefing.cardIds[0],all);assert.equal(saved.kind,'briefing');assert.match(saved.body,/cancelled/);assert.doesNotMatch(saved.body,/Monday/);
 assert.ok(saved.evidenceDependencies.ids.includes(current.id));
});

test('a life correction without a new file retires the old reminder and reaches the next real follow-up',async t=>{
 const f=await fixture(t),order=await f.add('Generated family travel order: departure is Monday.','generated-life'),calendar=await f.add('Generated calendar: a work meeting is on Monday.','generated-work');
 (f.service as unknown as {now:()=>string}).now=()=>at;
 const raw:QueryResult={answer:JSON.stringify({memories:[{title:'Generated family departure',statement:`The family departure is Monday. [${order.id}]`,uncertainty:'A plan, not proof of travel',evidenceIds:[order.id]}]}),citations:[{id:order.id,capturedAt:at,appName:'Generated',excerpt:order.text}],trace:[],runId:randomUUID()};
 const draft=(await f.node.memories.extract(await fixtureMemoryResult(f.node.memories,raw),'generated')).items[0]!,memory=await f.node.memories.publish(draft.id,draft.version);
 const first=await f.run([order.material.ref,calendar.material.ref],context=>{
  assert.ok(context.memories.some(value=>value.id===memory.id));
  return answer([card(evidence(context,order.text),{title:'Generated Monday conflict',body:'The planned family departure conflicts with the work meeting.',reminderReason:'The two plans conflict.',evidence:[evidence(context,order.text),evidence(context,calendar.text)]})]);
 });
 f.programs.push(context=>answer([card(evidence(context,order.text),{action:'update',cardId:first.cardIds[0],relatedCardIds:first.cardIds,body:'GENERATED OUTDATED MONDAY REMINDER'})]));
 const late=await f.start([order.material.ref,calendar.material.ref]);await f.wait(late);
 t.mock.timers.enable({apis:['Date'],now:new Date(at)});
 let corrected:Awaited<ReturnType<typeof f.node.app.inject>>;
 try{corrected=await f.node.app.inject({method:'POST',url:`/api/memories/${memory.id}/correct`,headers,payload:{version:memory.version,title:'Generated corrected departure',statement:'The family departure is now Tuesday; the trip has not yet happened.'}});}finally{t.mock.timers.reset();}
 assert.equal(corrected.statusCode,200,corrected.body);const current=corrected.json();
 await assert.rejects(f.service.finish(late.id),{statusCode:409});
 await f.node.materialOrganizer.tick(100);
 const correction=(await f.node.materials.list({kind:'mote.note',limit:100})).items.find(value=>value.origin.externalId===current.correction.noteId);assert.ok(correction,'the real correction API creates the new owner evidence');
 const next=await f.run([order.material.ref,calendar.material.ref,correction.ref],context=>{
  assert.ok(context.memories.some(value=>value.id===current.id&&value.statement.includes('Tuesday')));assert.ok(!context.memories.some(value=>value.id===memory.id));
  assert.doesNotMatch(JSON.stringify(context.cards),/GENERATED OUTDATED MONDAY REMINDER/);
  assert.ok(context.cards.some(value=>value.id===first.cardIds[0]));
  return answer([card(evidence(context,'The family departure is now Tuesday; the trip has not yet happened.'),{action:'resolve',cardId:first.cardIds[0],relatedCardIds:first.cardIds,title:'Generated corrected travel plan',body:'The departure is planned for Tuesday. The Monday conflict is withdrawn; travel is unverified.'})]);
 });
 assert.deepEqual(next.cardIds,first.cardIds);
 const page=await f.node.featureServices.assistantCards.page({scope:all});assert.deepEqual(page.items.map(value=>value.id),next.cardIds);assert.match(page.items[0].body,/planned for Tuesday/);
 const notices=await f.node.app.inject({url:'/api/assistant-notifications?'+new URLSearchParams({scope:JSON.stringify(all)}),headers});assert.equal(notices.statusCode,200,notices.body);assert.deepEqual(notices.json().items,[],'the corrected old conflict cannot keep notifying');
 assert.equal((await f.node.store.db.get("SELECT count(*) n FROM file_control_state WHERE kind='file_version'"))!.n,0,'only the owner correction was added, with no new file');
});

test('scope filters mixed cards before model disclosure and deletion prevents a late publication',async t=>{
 const f=await fixture(t),privateNote=await f.add('GENERATED_PRIVATE_WORK', 'private-device'),selected=await f.add('Generated selected public note.', 'selected-device');
 const mixed:QueryResult={answer:JSON.stringify({memories:[{title:'GENERATED_PRIVATE_MIXED_MEMORY',statement:`GENERATED_PRIVATE_WORK and selected context [${privateNote.id}] [${selected.id}]`,uncertainty:'Generated mixed sources',evidenceIds:[privateNote.id,selected.id]}]}),citations:[privateNote,selected].map(note=>({id:note.id,capturedAt:at,appName:'Generated',excerpt:note.text})),trace:[],runId:randomUUID()};
 const draft=(await f.node.memories.extract(await fixtureMemoryResult(f.node.memories,mixed),'generated')).items[0]!;await f.node.memories.publish(draft.id,draft.version);
 await f.run([privateNote.material.ref,selected.material.ref],context=>answer([card(evidence(context,selected.text),{body:'GENERATED_PRIVATE_WORK is mixed into this card.'})]));
 const scope:QueryScope={kind:'selection',evidenceIds:[selected.id]};
 const scoped=await f.run([selected.material.ref],context=>{assert.doesNotMatch(JSON.stringify(context),/GENERATED_PRIVATE_WORK|GENERATED_PRIVATE_MIXED_MEMORY/);assert.equal(context.cards.length,0);assert.equal(context.memories.length,0);return answer();},undefined,scope);
 assert.deepEqual(scoped.cardIds,[]);
 const workbench=await f.node.app.inject({url:'/api/assistant/workbench?'+new URLSearchParams({request:JSON.stringify({template:'project',scope})}),headers});assert.equal(workbench.statusCode,200,workbench.body);assert.doesNotMatch(workbench.body,/GENERATED_PRIVATE_WORK|GENERATED_PRIVATE_MIXED_MEMORY/);
 f.programs.push(context=>answer([card(evidence(context,selected.text))]));const pending=await f.start([selected.material.ref]);await f.wait(pending);
 const removed=await f.node.app.inject({method:'DELETE',url:`/api/notes/${selected.id}`,headers});assert.equal(removed.statusCode,200,removed.body);
 await assert.rejects(f.service.finish(pending.id),{statusCode:409});assert.equal((await f.tasks.get(pending.id)).state,'stale');
});

test('forged quotes fail without a partial card or commitment publication',async t=>{
 const f=await fixture(t),note=await f.add('Generated proof is available.'),refs=[note.material.ref];
 f.programs.push(context=>answer([card(evidence(context,note.text))],[{commitmentId:null,kind:'commitment',occurredAt:null,summary:'Unsupported assertion',changes:{title:'Generated invalid commitment'},evidence:[{id:context.originals[0].id,offset:0,quote:'fabricated'}]}]));
 const task=await f.start(refs);await f.wait(task);await assert.rejects(f.service.finish(task.id),{statusCode:409});
 assert.equal((await f.node.featureServices.assistantCards.page({scope:all})).items.length,0);assert.equal((await f.node.featureServices.assistantCommitments.page({scope:all})).items.length,0);
});

test('replaying an owner request returns its original task and does not call the provider twice',async t=>{
 const f=await fixture(t),note=await f.add('Generated idempotent request.');
 const request={operationId:'generated-idempotent',requestId:randomUUID(),scope:all,materialRefs:[note.material.ref],mode:{kind:'change' as const}};
 f.programs.push(context=>answer([card(evidence(context,note.text))]));
 const [one,two]=await Promise.all([f.service.start(request,f.admission),f.service.start(request,f.admission)]);assert.equal(one.id,two.id);
 await f.wait(one);const result=await f.service.finish(one.id);assert.deepEqual(await f.service.finish(two.id),result);
 const replay=await f.service.start(request,f.admission);assert.equal(replay.id,one.id);assert.equal(f.seen.length,1);
 await assert.rejects(f.service.start({...request,operationId:'generated-different'},f.admission),{statusCode:409});
});

test('a superseded never-remind card allows current-version analysis without reviving the issue or sending historical prose',async t=>{
 const f=await fixture(t),put=await versionedMaterial(f),oldText='Generated first version has an open owner issue. GENERATED_OBSOLETE_SOURCE_ONLY';
 const first=await put('1',oldText);
 const matter=await f.node.featureServices.assistantMatters.command({type:'create',requestId:randomUUID(),goal:'GENERATED_OBSOLETE_MATTER_ONLY',scope:all,evidenceIds:[first.capture.id]},{
  currentEvidence:ids=>ids.filter(id=>id===first.capture.id).map(id=>({id,title:'Generated prior document',deviceId:'generated-device',at})),currentTask:()=>undefined,
 });
 const made=await f.run([first.material.ref],context=>answer([card(evidence(context,oldText),{title:'Generated plan owner question',body:'GENERATED_OBSOLETE_CARD_ONLY',matterId:matter.id})]));
 const cards=f.node.featureServices.assistantCards,prior=await cards.get(made.cardIds[0],all);
 await cards.feedback(prior.id,{expectedRevision:prior.revision,action:'never_remind',note:'GENERATED_OBSOLETE_FEEDBACK_ONLY'},all);
 const currentText='Generated newer version still has an owner question and also lacks a review date.',newer=await put('2',currentText);
 const stale=await cards.get(prior.id,all),history=await cards.history(prior.id,{scope:all});
 assert.equal(stale.state,'stale');assert.ok(stale.feedback.some(value=>value.action==='never_remind'&&value.evidenceStale));
 f.programs.push(context=>{
  const suppressed=context.cards.find(value=>value.id===prior.id)!;
  assert.equal(suppressed.state,'stale');assert.equal(suppressed.title,prior.title);assert.equal(suppressed.suppressionOnly,true);
  assert.equal(suppressed.body,undefined);assert.deepEqual(suppressed.feedback,[{action:'never_remind'}]);
  assert.doesNotMatch(JSON.stringify(context),/GENERATED_OBSOLETE_/,'historical text is not sent to a current-evidence-only batch');
  assert.ok(!f.grants.at(-1)!.includes(first.capture.id),'suppression history is not a current retrieval grant');
  const proof=evidence(context,currentText);
  return answer([card(proof,{relatedCardIds:[prior.id],title:'Completely renamed owner suggestion'}),
   card(proof,{title:'Independent review date question',body:'The new version needs a review date.'})]);
 });
 const task=await f.start([newer.material.ref]);await f.wait(task);
 const result=await f.service.finish(task.id);assert.equal(result.cardIds.length,1);assert.notEqual(result.cardIds[0],prior.id);
 assert.deepEqual(await f.service.finish(task.id),result);
 const independent=await cards.get(result.cardIds[0],all);assert.equal(independent.title,'Independent review date question');
 assert.ok(independent.evidence.some(value=>value.quote===currentText));
 assert.ok(!independent.evidenceDependencies.ids.includes(first.capture.id),'suppressed history does not become evidence for the independent issue');
 assert.deepEqual(await cards.get(prior.id,all),stale,'the old card stays stale with its original never-remind feedback');
 assert.deepEqual(await cards.history(prior.id,{scope:all}),history,'analysis neither deletes nor rewrites the suppressed history');
 assert.deepEqual((await cards.page({scope:all})).items.map(value=>value.id),result.cardIds);
 const next=await f.run([newer.material.ref],context=>{
  assert.equal(context.cards.find(value=>value.id===prior.id)!.suppressionOnly,true);
  assert.ok(context.cards.some(value=>value.id===independent.id),'the independent suggestion remains usable in later analysis');
  assert.doesNotMatch(JSON.stringify(context),/GENERATED_OBSOLETE_/);return answer();
 });
 assert.deepEqual(next.cardIds,[],'suppression history does not block subsequent current-version analysis');
});

test('follow-up publication keeps suppression pins when the prior card bodies exceed the task storage limit',async t=>{
 const f=await fixture(t),put=await versionedMaterial(f),cards=f.node.featureServices.assistantCards;
 const oldText='Generated previous text.',first=await put('1',oldText),body='档'.repeat(31000);
 const past=[];
 for(let index=0;index<22;index++){
  const prior=await cards.publish({id:randomUUID(),kind:'suggestion',matterId:null,version:'generated-prior',state:'open',
   title:`Generated issue ${index}`,body,evidence:[{id:first.capture.id,offset:0,quote:oldText}],
   evidenceDependencies:{version:1,complete:true,ids:[first.capture.id]}},undefined,all,f.assertCurrent);
  await cards.feedback(prior.id,{expectedRevision:prior.revision,action:'never_remind'},all);past.push(prior.id);
 }
 assert.ok(Buffer.byteLength(body)*past.length>2000000);
 const currentText='Generated fresh version revisits the old issue.',current=await put('2',currentText);
 const result=await f.run([current.material.ref],context=>{
  assert.equal(context.cards.length,past.length);
  assert.ok(context.cards.every(item=>item.suppressionOnly&&item.body===undefined));
  return answer([card(evidence(context,currentText),{relatedCardIds:[past[0]]})]);
 });
 assert.deepEqual(result.cardIds,[],'the saved suppression pin still prevents publication');
 assert.equal((await cards.history(past[0],{scope:all})).items[0].body,body);
});

test('an unsuppressed stale card sharing suppression history still requires a historical grant',async t=>{
 const f=await fixture(t),put=await versionedMaterial(f),first=await put('1','Generated original has owner and review date questions.');
 const made=await f.run([first.material.ref],context=>answer([card(evidence(context,'owner'),{title:'Generated owner question'}),card(evidence(context,'review date'),{title:'Generated review date question'})]));
 const cards=f.node.featureServices.assistantCards,suppressed=await cards.get(made.cardIds[0],all),unsuppressed=await cards.get(made.cardIds[1],all);
 await cards.feedback(suppressed.id,{expectedRevision:suppressed.revision,action:'never_remind'},all);
 await cards.feedback(unsuppressed.id,{expectedRevision:unsuppressed.revision,action:'ignore'},all);
 const newer=await put('2','Generated new version names an owner and leaves the review date open.'),calls=f.seen.length;
 assert.equal((await cards.get(suppressed.id,all)).state,'stale');assert.equal((await cards.get(unsuppressed.id,all)).state,'stale');
 await assert.rejects(f.start([newer.material.ref]),{statusCode:409,message:'Historical assistant context requires a current-evidence review'});
 assert.equal(f.seen.length,calls,'unsuppressed historical prose is not sent without a grant');
 assert.equal((await cards.history(unsuppressed.id,{scope:all})).items.length,1);
});

test('never-remind feedback with stale earlier-version lineage stays a constraint and still retires private batch data on deletion',async t=>{
 const f=await fixture(t),current=await f.add('Generated current supporting note.'),put=await versionedMaterial(f),first=await put('1','GENERATED_EARLIER_SUPPRESSION_SOURCE');
 const made=await f.run([first.material.ref],context=>answer([card(evidence(context,'GENERATED_EARLIER_SUPPRESSION_SOURCE'))]));
 const cards=f.node.featureServices.assistantCards,prior=await cards.get(made.cardIds[0],all);
 const updated=await cards.publish({id:prior.id,kind:prior.kind,matterId:null,version:'generated-current',state:'open',title:prior.title,body:'GENERATED_EARLIER_SUPPRESSION_BODY',
  evidence:[{id:current.id,quote:current.text}],evidenceDependencies:{version:1,complete:true,ids:[current.id]}},prior.revision,all,f.assertCurrent);
 await cards.feedback(prior.id,{expectedRevision:updated.revision,action:'never_remind',note:'GENERATED_EARLIER_SUPPRESSION_NOTE'},all);
 const newer=await put('2','Generated fresh document evidence.'),saved=await cards.get(prior.id,all);
 assert.equal(saved.state,'open');assert.equal(saved.evidenceStale,undefined);assert.ok(saved.feedback.some(value=>value.action==='never_remind'&&value.evidenceStale));
 f.programs.push(context=>{
  assert.equal(context.cards.find(value=>value.id===prior.id)!.suppressionOnly,true);
  assert.doesNotMatch(JSON.stringify(context),/GENERATED_EARLIER_SUPPRESSION_/);return answer();
 });
 const task=await f.start([newer.material.ref]);await f.wait(task);
 const batchId=(await f.service.progress(task.id)).batch!.task.id,itemId=((await f.batch.progress(batchId)).items[0].input as {itemId:string}).itemId;
 await f.node.store.delete(first.capture.id);
 for(const id of [task.id,batchId,itemId]){const row=(await f.node.store.db.get('SELECT state,input_json,result_json FROM task_records WHERE id=$1', [id]))!;
  assert.equal(row.state,'stale');assert.equal(row.input_json,null);assert.equal(row.result_json,null);
 }
 await assert.rejects(f.service.finish(task.id),{statusCode:409});
});

test('a Memory correction clears both K4 frozen inputs and the follow-up snapshot before a late result can publish',async t=>{
 const f=await fixture(t),note=await f.add('Generated original appointment is Monday.');
 const result:QueryResult={answer:JSON.stringify({memories:[{title:'Generated appointment',statement:`${note.text} [${note.id}]`,uncertainty:'Generated fixture',evidenceIds:[note.id]}]}),
  citations:[{id:note.id,capturedAt:at,appName:'Generated',excerpt:note.text}],trace:[],runId:randomUUID()};
 const draft=(await f.node.memories.extract(await fixtureMemoryResult(f.node.memories,result),'generated')).items[0]!,old=await f.node.memories.publish(draft.id,draft.version);
 f.programs.push(context=>{assert.ok(context.memories.some(memory=>memory.id===old.id));return answer([card(evidence(context,note.text))]);});
 const task=await f.start([note.material.ref]),snapshot=await f.tasks.input<{batchId:string}>(task.id,task.revision,f.assertCurrent),progress=await f.batch.progress(snapshot.batchId);
 const itemId=(progress.items[0].input as {itemId:string}).itemId;await f.wait(task);
 const correction=await f.node.app.inject({method:'POST',url:`/api/memories/${old.id}/correct`,headers,payload:{version:old.version,title:'Generated correction',statement:'The appointment is cancelled.'}});
 assert.equal(correction.statusCode,200,correction.body);
 for(const id of [task.id,snapshot.batchId,itemId]){const row=(await f.node.store.db.get('SELECT state,input_json,result_json FROM task_records WHERE id=$1', [id]))!;
  assert.equal(row.state,'stale');assert.equal(row.input_json,null);assert.equal(row.result_json,null);
 }
 await assert.rejects(f.service.finish(task.id),{statusCode:409});assert.equal((await f.node.featureServices.assistantCards.page({scope:all})).items.length,0);
});

test('a matter linked to readable evidence and its owner correction enter the interpretation',async t=>{
 const f=await fixture(t),note=await f.add('Generated evidence for the owner matter.');
 const matters=f.node.featureServices.assistantMatters;
 const matter=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated tracked goal',scope:all,evidenceIds:[note.id],correction:'Owner says the goal is urgent.'},{
  currentEvidence:ids=>ids.filter(id=>id===note.id).map(id=>({id,title:'Generated note',deviceId:'generated-device',at})),currentTask:()=>undefined,
 });
 const result=await f.run([note.material.ref],context=>{
  const selected=(context as Context&{matters:{id:string;goal:string;correction:string}[]}).matters.find(item=>item.id===matter.id);
  assert.equal(selected?.goal,'Generated tracked goal');assert.equal(selected?.correction,'Owner says the goal is urgent.');
  return answer([card(evidence(context,note.text),{matterId:matter.id})]);
 });
 assert.equal((await f.node.featureServices.assistantCards.get(result.cardIds[0],all)).matterId,matter.id);
});

test('feedback depending on earlier card versions carries all of its original lineage into K4',async t=>{
 const f=await fixture(t),earlier=await f.add('Generated earlier card evidence.'),current=await f.add('Generated current card evidence.'),fresh=await f.add('Generated new evidence.');
 const cards=f.node.featureServices.assistantCards,id=randomUUID(),publication=(version:string,note:typeof earlier)=>({id,kind:'suggestion' as const,matterId:null,version,state:'open' as const,
  title:'Generated issue',body:'Generated interpretation',evidence:[{id:note.id,quote:note.text}],evidenceDependencies:{version:1 as const,complete:true as const,ids:[note.id]}});
 const first=await cards.publish(publication('first',earlier),undefined,all,f.assertCurrent),second=await cards.publish(publication('second',current),first.revision,all,f.assertCurrent);
 await cards.feedback(id,{expectedRevision:second.revision,action:'correct',note:'Generated correction after reading both versions.'},all);
 f.programs.push(context=>{assert.ok(context.cards[0].feedback.some(item=>item.action==='correct'));return answer();});
 const task=await f.start([current.material.ref,fresh.material.ref]),snapshot=await f.tasks.input<{batchId:string}>(task.id,task.revision,f.assertCurrent);
 assert.ok((await f.tasks.evidenceDependencies(task.id,task.revision,f.assertCurrent)).ids.includes(earlier.id));
 const itemId=((await f.batch.progress(snapshot.batchId)).items[0].input as {itemId:string}).itemId;
 await f.wait(task);
 assert.ok((await f.tasks.evidenceDependencies(itemId,(await f.tasks.get(itemId)).revision,f.assertCurrent)).ids.includes(earlier.id));
 await f.node.store.delete(earlier.id);
 for(const id of [task.id,snapshot.batchId,itemId]){const row=(await f.node.store.db.get('SELECT state,input_json,result_json FROM task_records WHERE id=$1', [id]))!;
  assert.equal(row.state,'stale');assert.equal(row.input_json,null);assert.equal(row.result_json,null);
 }
 await assert.rejects(f.service.finish(task.id),{statusCode:409});
});

test('a newly completed understanding product forces a fresh analysis before publication',async t=>{
 const f=await fixture(t),note=await f.add('Generated requirement: name an owner.');
 f.programs.push(context=>{assert.deepEqual(context.materials[0].products,[]);return answer([card(evidence(context,note.text))]);});
 const task=await f.start([note.material.ref]);await f.wait(task);await f.produce(note);
 await assert.rejects(f.service.finish(task.id),/Understanding changed; analyze again/);
 assert.equal((await f.node.featureServices.assistantCards.page({scope:all})).items.length,0);
 const retry=await f.run([note.material.ref],context=>{assert.equal(context.materials[0].products[0].summary,'Generated requirement product');return answer();});
 assert.deepEqual(retry.cardIds,[]);
});

test('a review at capacity delivers exact original spans once and preserves its read grants',async t=>{
 const f=await fixture(t),note=await f.add('Generated original with independent citations. '.repeat(25));
 const record=(await f.reader.memories.readCurrentEvidence([note.id]))[0];
 const originals=[{id:record.id,offset:9,quote:record.ocrText.slice(9,809)}];
 const context={turns:[],originals,scope:{kind:'all'},asOf:at};
 const input:QueryInput={question:'Review the generated evidence',evidenceIds:[note.id],taskContext:context};
 const prepared=assistantQueryInput(input,originals,[record]);
 const reserve={contextWindow:64000,maxOutputTokens:512,draftTokens:512};
 const full=assistantRequestUsage(prepared,[record],reserve);
 const compactContext={turns:[],scope:context.scope,asOf:at};
 const compact=assistantRequestUsage({...prepared,taskContext:compactContext},[record],reserve);
 const capacity={...reserve,contextWindow:Math.ceil((Math.floor((full.inputTokens+compact.inputTokens)/2)+reserve.maxOutputTokens)*10/9)};
 assert.equal(assistantRequestUsage(prepared,[record],capacity).fits,false);
 const selected=assistantQueryWithinCapacity(input,originals,[record],capacity);assert.ok(selected);
 assert.equal(assistantRequestUsage(selected,[record],capacity).fits,true);
 assert.deepEqual(selected.taskContext,compactContext);
 assert.deepEqual(selected.evidenceIds,prepared.evidenceIds);
 assert.deepEqual(selected.evidenceRanges,prepared.evidenceRanges);
 assert.deepEqual(selected.evidenceReadRanges,prepared.evidenceReadRanges);
 const receipt=originalEvidenceReceipt(record,originals[0].offset,originals[0].quote.length);
 assert.equal(receipt.ocrText,originals[0].quote);assert.equal(receipt.textRange.start,originals[0].offset);
 assert.ok(assembleHostContext(selected,[receipt],reserve.draftTokens).prompt.includes(originals[0].quote));
 assert.equal(assistantQueryWithinCapacity(input,originals,[record],{...capacity,contextWindow:512}),undefined);
});

test('batch transport can omit a duplicate while the saved original still stages an exact receipt',async t=>{
 const f=await fixture(t),note=await f.add('Generated authorized original. '.repeat(45));
 const record=(await f.reader.memories.readCurrentEvidence([note.id]))[0],originals=[{id:record.id,offset:50,quote:record.ocrText.slice(50,650)}];
 const context={turns:[],materials:[{ref:note.material.ref}],originals},limit=300;
 assert.ok(assistantBatchContext(context,limit,()=>false).bytes>limit);
 const compact=assistantBatchContext(context,limit,()=>true);assert.ok(compact.bytes<=limit);
 assert.deepEqual(compact.context,{turns:[],materials:context.materials});assert.equal(context.originals,originals);
 const input:QueryInput={question:'Review the authorized original',evidenceIds:[record.id],taskContext:compact.context};
 const selected=assistantQueryWithinCapacity(input,originals,[record],{contextWindow:64000,maxOutputTokens:512,draftTokens:512});assert.ok(selected);
 assert.deepEqual(selected.evidenceRanges,[{id:record.id,offset:50,length:600}]);
 const receipt=originalEvidenceReceipt(record,50,600);assert.equal(receipt.ocrText,originals[0].quote);
 assert.ok(assembleHostContext(selected,[receipt]).prompt.includes(originals[0].quote));
});

test('a review can send compact quotes for all originals and defer full receipts that exceed capacity',async t=>{
 const f=await fixture(t),notes=[await f.add('Generated first exact original.'),await f.add('Generated second exact original.')];
 const evidenceIds=notes.map(note=>note.id),records=(await f.reader.memories.readCurrentEvidence(evidenceIds)).map((record,index)=>({...record,windowTitle:`Generated file ${index} metadata. `.repeat(50)}));
 const originals=records.map(record=>({id:record.id,offset:0,quote:record.ocrText})),taskContext={turns:[],originals};
 const input:QueryInput={question:'Review all generated originals',evidenceIds,taskContext};
 const prepared=assistantQueryInput(input,originals,records),firstRange=prepared.evidenceRanges![0];
 const reserve={contextWindow:64000,maxOutputTokens:512,draftTokens:512};
 const packed={...prepared,evidenceReadRangeFormat:'tuple' as const};
 const compact=assistantRequestUsage({...packed,taskContext:{turns:[]}},records,reserve);
 const first=assistantRequestUsage({...packed,evidenceIds:[firstRange.id],evidenceRanges:[firstRange]},records,reserve);
 const capacity={...reserve,contextWindow:Math.ceil((Math.floor((compact.inputTokens+first.inputTokens)/2)+reserve.maxOutputTokens)*10/9)};
 assert.equal(assistantRequestUsage({...packed,taskContext:{turns:[]}},records,capacity).fits,false);
 const selected=assistantQueryWithinCapacity(input,originals,records,capacity);assert.ok(selected);
 assert.deepEqual(selected.taskContext,taskContext,'every exact original and offset stays in the model context');
 assert.deepEqual(selected.evidenceIds,[firstRange.id]);
 assert.deepEqual(selected.evidenceRanges,[firstRange]);
 assert.deepEqual(selected.evidenceReadRanges,prepared.evidenceReadRanges,'all originals still have their full paged read grants');
});

test('Assistant packing keeps the complete range catalog when only its compact representation fits',async t=>{
 const f=await fixture(t),note=await f.add('Generated exact original.');
 const original=(await f.reader.memories.readCurrentEvidence([note.id]))[0],records=[original,...Array.from({length:140},()=>({...original,id:randomUUID()}))];
 const originals=[{id:original.id,offset:0,quote:original.ocrText}],context={turns:[],originals};
 const input:QueryInput={question:'Review the generated original with paged context',evidenceIds:records.map(record=>record.id),taskContext:context};
 const prepared=assistantQueryInput(input,originals,records),compact={...prepared,taskContext:{turns:[]}};
 const reserve={contextWindow:64000,maxOutputTokens:512,draftTokens:512};
 const objects=assistantRequestUsage(compact,records,reserve),tuples=assistantRequestUsage({...compact,evidenceReadRangeFormat:'tuple'},records,reserve);
 const capacity={...reserve,contextWindow:Math.ceil((Math.floor((objects.inputTokens+tuples.inputTokens)/2)+reserve.maxOutputTokens)*10/9)};
 assert.equal(assistantRequestUsage(compact,records,capacity).fits,false);
 const selected=assistantQueryWithinCapacity(input,originals,records,capacity);assert.ok(selected);
 assert.equal(selected.evidenceReadRangeFormat,'tuple');assert.ok(assistantRequestUsage(selected,records,capacity).fits);
 assert.deepEqual(selected.evidenceReadRanges,prepared.evidenceReadRanges);
 assert.deepEqual(selected.evidenceRanges,prepared.evidenceRanges);
});

test('a very long Assistant file pages every exact original grant when its inline catalog exceeds model capacity',async t=>{
 const f=await fixture(t),note=await f.add('Generated exact original for a long file.');
 const original=(await f.reader.memories.readCurrentEvidence([note.id]))[0];
 const records=[original,...Array.from({length:18105},()=>({...original,id:randomUUID()}))];
 const originals=[{id:original.id,offset:0,quote:original.ocrText}],context={turns:[],originals};
 let authorityChecks=0;const assertContextAuthority=()=>{authorityChecks++;};
 const input:QueryInput={question:'Review the generated original and inspect only needed context.',evidenceIds:records.map(record=>record.id),taskContext:context,assertContextAuthority};
 const capacity={contextWindow:272000,maxOutputTokens:128000,draftTokens:65536};
 const prepared=assistantQueryInput(input,originals,records),compact={...prepared,taskContext:{turns:[]}};
 assert.equal(assistantRequestUsage({...compact,evidenceReadRangeFormat:'tuple'},records,capacity).fits,false);
 authorityChecks=0;
 assert.equal(assistantQueryWithinCapacity(input,originals,records,capacity),undefined,'the caller can still require group splitting');
 assert.equal(authorityChecks,1);
 const selected=assistantQueryWithinCapacity(input,originals,records,capacity,true);assert.ok(selected);
 assert.equal(authorityChecks,2,'the alternative serialized shapes share the same synchronous authority check');
 assert.equal(selected.assertContextAuthority,assertContextAuthority);
 assert.equal(selected.evidenceReadRangeFormat,'paged');assert.equal(assistantRequestUsage(selected,records,capacity).fits,true);
 assert.deepEqual(selected.evidenceRanges,prepared.evidenceRanges);
 assert.deepEqual(selected.evidenceReadRanges,prepared.evidenceReadRanges);
});

test('OpenCode Go follow-up fits original quotes to the model window and retains the full read grants',async t=>{
 const dataDir=mkdtempSync(join(tmpdir(),'mote-followup-budget-'));let calls=0;
 let grantedIds:string[]=[];
 const config:ConfigurationPlatformOptions={path:(dataDir)+'/mote.yaml',privateCredential:{token:'generated-followup-owner',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:1000000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-model',maxTokens:512,contextWindow:32000,provider:OPENCODE_GO_PROVIDER.id,baseUrl:OPENCODE_GO_PROVIDER.baseUrl,apiKey:'generated-key',allowUnauthenticatedLocal:false,protocol:OPENCODE_GO_PROVIDER.protocol,reasoningEffort:'max'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{level:'silent'}}};
 const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,query:async(input:QueryInput)=>{
  calls++;assert.deepEqual(input.modelBudget,{contextWindow:32000,maxTokens:512,outputReserve:512,historyRatio:0.8,lowWatermarkRatio:0.55,tokenCounting:'estimated',contextWindowSource:'configured'});
  assert.ok(input.evidenceRanges?.length);
  assert.ok(input.evidenceReadRanges?.length);
  assert.deepEqual(input.evidenceIds,[...new Set(input.evidenceRanges.map(range=>range.id))]);
  for(const range of input.evidenceRanges)assert.ok(input.evidenceReadRanges.some(grant=>grant.id===range.id&&grant.offset<=range.offset&&grant.offset+grant.length>=range.offset+range.length));
  grantedIds=input.evidenceReadRanges.map(grant=>grant.id);
  const result={answer:JSON.stringify(answer()),citations:[],trace:[],runId:randomUUID(),evidenceDependencies:input.contextEvidenceDependencies};
  assert.equal((await input.validateOutput?.({...result,answer:'Generated plain-language summary.'}))?.code,'assistant_output_schema');
  assert.equal((await input.validateOutput?.({...result,answer:JSON.stringify({reason:'Generated incomplete result'})}))?.code,'assistant_output_schema');
  assert.equal(await input.validateOutput?.(result),undefined);
  return result;
 },close:async()=>{}}});
 await node.app.ready();t.after(async()=>{await node.app.close();rmSync(dataDir,{recursive:true,force:true});});
 const id=randomUUID(),created=await node.app.inject({method:'POST',url:'/api/notes',headers,payload:{id,deviceId:'generated-device',deviceName:'Generated',platform:'import',capturedAt:at,text:'Generated budget-block note.'}});
 assert.equal(created.statusCode,201,created.body);await node.materialOrganizer.tick(100);
 const material=(await node.materials.list({kind:'mote.note',limit:100})).items.find(item=>item.origin.externalId===id)!;assert.ok(material);
 const profile=node.modelSettings.select('chat'),task=await node.featureServices.assistantFollowup.start({operationId:'generated-production-budget',requestId:randomUUID(),scope:all,materialRefs:[material.ref],mode:{kind:'change'}},
  {identities:[],connections:[agentModelConnection({kind:'profile',id:profile.id},profile.settings)]});
 const tasks=new TaskRecords(node.store),snapshot=await tasks.input<{batchId:string;evidenceIds:string[]}>(task.id,task.revision,()=>{});
 await until(async ()=>(await node.batchProcessing.progress(snapshot.batchId)).items.some(item=>['succeeded','failed','blocked'].includes(item.state)));
 assert.equal((await node.batchProcessing.progress(snapshot.batchId)).items[0].state,'succeeded');assert.equal(calls,1);
 assert.deepEqual(new Set(grantedIds),new Set(snapshot.evidenceIds));
 assert.deepEqual((await node.featureServices.assistantFollowup.finish(task.id)).cardIds,[]);
});

test('owner retries the same follow-up batch with a large frozen selection',async t=>{
 const f=await fixture(t),note=await f.add('Generated original to retry.');
 const scope={kind:'selection' as const,evidenceIds:[note.id,...await f.node.materials.evidenceIds(note.material.ref),...Array.from({length:900},()=>randomUUID())]};
 f.programs.push(()=>{throw new ProviderFailure({category:'permanent',code:'processing_limit',executionStarted:false});},()=>answer());
 const task=await f.start([note.material.ref],{kind:'change'},scope),batch=(await f.service.progress(task.id)).batch!.task.id;
 await until(async ()=>(await f.batch.progress(batch)).items[0]?.state==='failed');
 assert.equal((await f.node.app.inject({method:'GET',url:`/api/assistant/followups/${task.id}`,headers})).statusCode,404,'retired followup HTTP route is not mounted');
 const view=await f.service.retryView(task.id,all);
 assert.deepEqual(view.allowedActions,['retry']);
 assert.deepEqual(view.scope,scope);
 assert.ok(Buffer.byteLength(JSON.stringify({expectedRevision:view.task.revision,scope}))>32768);
 await assert.rejects(async ()=>await f.service.retry(task.id,view.task.revision,{...scope,evidenceIds:[...scope.evidenceIds,randomUUID()]},f.node.assistantChanges),{statusCode:409});
 const retry=await f.service.retry(task.id,view.task.revision,scope,f.node.assistantChanges);
 assert.equal(retry.batch.task.id,batch);
 await until(async ()=>(await f.batch.progress(batch)).items[0]?.state==='succeeded');
 assert.equal(f.seen.length,2);
 assert.deepEqual(f.grants[0],f.grants[1]);
 assert.deepEqual((await f.service.finish(task.id)).cardIds,[]);
});


test('a new file version lets A14 resolve the existing suggestion instead of losing its identity',async t=>{
 const f=await fixture(t,undefined,undefined,30_000),requirement=await f.add('Generated requirement: name an owner.');
 const source=await f.node.app.inject({method:'POST',url:'/api/sources',headers,payload:{id:'generated-followup-files',name:'Generated files',kind:'local-files',deviceId:'generated-followup',platform:'macos',retention:'archive'}});assert.equal(source.statusCode,200,source.body);
 const settings={...f.node.processing.view().settings,enabled:true,summarize:false};
 await f.node.processing.save({revision:f.node.processing.view().revision,settings,policy:fixtureFilePolicy(settings,f.node.processing.runtime.registry)});
 const upload=async(revision:string,previousRevision:string|null,text:string)=>{
  const bytes=Buffer.from(text),payload={sourceId:'generated-followup-files',relativePath:'draft.txt',previousRevision,item:{externalId:'draft.txt',revision,observedAt:new Date().toISOString(),title:'Generated draft',kind:'file',layer:'original',text:'',mimeType:'text/plain',deleted:false},sizeBytes:bytes.length,sha256:sha256(bytes)};
  const begin=await f.node.app.inject({method:'POST',url:'/api/file-sync/v1/uploads',headers,payload});assert.equal(begin.statusCode,200,begin.body);const id=begin.json().uploadId;
  const part=await f.node.app.inject({method:'PUT',url:`/api/file-sync/v1/uploads/${id}/parts/0`,headers:{...headers,'content-type':'application/octet-stream'},payload:bytes});assert.equal(part.statusCode,200,part.body);
  const done=await f.node.app.inject({method:'POST',url:`/api/file-sync/v1/uploads/${id}/commit`,headers,payload:{}});assert.equal(done.statusCode,200,done.body);
  await f.node.processing.tick();await f.node.materialOrganizer.tick(100);
  const material=await f.node.materials.get(materialId('generated-followup-files','draft.txt'));assert.ok(material);return {...material,captureId:done.json().id as string};
 };
 const missing='Generated draft: the owner is missing.',complete='Generated draft: Alex is the owner.';
 const before=await upload('1',null,missing);
 const first=await f.run([requirement.material.ref,before.ref],context=>answer([card(evidence(context,requirement.text),{evidence:[evidence(context,requirement.text),evidence(context,missing)]})]));
 const cardId=first.cardIds[0];assert.equal((await f.node.featureServices.assistantCards.get(cardId,all)).state,'open');
 const after=await upload('2','1',complete);
 assert.equal((await f.node.featureServices.assistantCards.get(cardId,all)).state,'stale');
 const second=await f.run([requirement.material.ref,after.ref],context=>{
  const prior=context.cards.find(value=>value.id===cardId);assert.ok(prior,'the interpreter can identify the earlier suggestion');
  assert.equal(prior.state,'stale');assert.equal(prior.suppressionOnly,undefined);assert.ok(prior.body,'the unsuppressed prior interpretation remains available for an update');
  const observation=(context as Context&{fileObservations:{previous:{captureId:string}|null;comparison:{status:string;before?:{excerpt:string}}}[]}).fileObservations[0];
  assert.equal(observation.previous?.captureId,before.captureId);assert.equal(observation.comparison.status,'available');
  assert.ok(observation.comparison.before?.excerpt,'the selected successor grants the actual predecessor context');
  return answer([card(evidence(context,complete),{action:'resolve',cardId,relatedCardIds:[cardId]})],
   [{commitmentId:null,kind:'commitment',occurredAt:null,summary:'Generated next owner review.',changes:{title:'Review the assigned plan'},evidence:[evidence(context,complete)]}]);
 });
 assert.deepEqual(second.cardIds,[cardId]);assert.equal((await f.node.featureServices.assistantCards.get(cardId,all)).state,'resolved');
 const commitment=await f.node.featureServices.assistantCommitments.get(second.commitmentIds[0],all);
 assert.equal(commitment.title,'Review the assigned plan');assert.ok(commitment.evidenceDependencies.ids.includes(before.captureId));
 assert.ok(!JSON.stringify(commitment).includes('historicalEvidenceIds'),'private dependency roles do not extend the public contract');
 assert.deepEqual((await f.node.featureServices.assistantCommitments.page({scope:{kind:'selection',evidenceIds:[after.captureId]}})).items,[]);
 const correctionId=randomUUID(),corrected=await f.node.featureServices.assistantCommitments.correct({commitmentId:commitment.id,eventId:correctionId,
  targetEventId:commitment.timeline[0].eventId,occurredAt:null,summary:'Generated owner cancels the next review.',changes:{status:'cancelled'},
  evidence:[{id:requirement.id,offset:0,quote:requirement.text}],evidenceDependencies:commitment.evidenceDependencies},commitment.revision,all,f.assertCurrent);
 assert.equal(corrected.status,'cancelled','owner corrections retain their precedence with historical file context');
 const cards=f.node.featureServices.assistantCards,resolved=await cards.get(cardId,all);
 assert.ok(resolved.evidenceDependencies.ids.includes(before.captureId),'the revised interpretation retains the historical disclosure lineage');
 assert.deepEqual((await cards.page({scope:{kind:'selection',evidenceIds:[after.captureId]}})).items,[],'a narrow current-file scope cannot expose mixed requirement or historical card context');
 await cards.feedback(cardId,{expectedRevision:resolved.revision,action:'never_remind'},all);
 const later=await upload('3','2','Generated draft: Alex remains the owner.');
 const suppressed=await f.run([requirement.material.ref,later.ref],context=>{
  assert.ok(context.cards.find(value=>value.id===cardId)!.feedback.some(value=>value.action==='never_remind'));
  return answer([card(evidence(context,'Alex remains the owner.'),{relatedCardIds:[cardId],title:'A renamed version of the same issue'})]);
 });
 assert.deepEqual(suppressed.cardIds,[],'another file version and title cannot revive a suppressed suggestion');
 assert.equal((await f.node.store.db.get('SELECT count(*) n FROM assistant_cards'))!.n,1);
 await f.node.store.delete(before.captureId);
 await assert.rejects(async ()=>await cards.get(cardId,all),{statusCode:404},'deleting a historical dependency clears the revised derived body too');
 for(const eventId of [commitment.timeline[0].eventId,correctionId])assert.equal((await f.node.store.db.get('SELECT private_json FROM assistant_commitment_events WHERE event_id=$1', [eventId]))!.private_json,null);
 assert.equal((await f.node.sources.getItem('generated-followup-files','draft.txt'))?.captureId,later.captureId,'the independently retained current file survives');
});


test('settling note and upload in the catalog are each claimed once with a due original',async t=>{
 const f=await fixture(t);let now=Date.now();
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const due=await f.add('Generated due original requires an owner.'),later=()=>f.add('Generated current catalog context is already included in this review.','generated-later');
 await f.node.assistantChanges.tick(100);now+=60001;
 const sourceId='generated-catalog-upload',text='Generated settling upload with a separate update.';
 await f.node.sources.register({id:sourceId,name:'Generated',kind:'upload',deviceId:'generated-upload',platform:'import'});
 const upload=await f.node.sources.upsert(sourceId,{externalId:'catalog',revision:'1',observedAt:at,kind:'message',layer:'original',text});
 const context=await later();await f.node.assistantChanges.tick(100);
 assert.deepEqual((await f.node.assistantChanges.ready()).map(item=>item.input.captureId),[due.id],'both later originals are still settling');
 let afterBatch=false,afterFollowup=false;
 const commit=f.batch['commit'].bind(f.batch),processor=f.batch as unknown as {commit:typeof commit};
 t.mock.method(processor,'commit',async (...args:Parameters<typeof commit>)=>{
  await commit(...args);setImmediate(()=>{afterBatch=true;});
 });
 const finish=f.service.finish.bind(f.service);
 t.mock.method(f.service,'finish',async(...args:Parameters<typeof finish>)=>{
  assert.ok(afterBatch,'host callbacks can run between the batch commit and follow-up publication');
  const saved=await finish(...args);setImmediate(()=>{afterFollowup=true;});return saved;
 });
 const complete=f.node.assistantChanges.complete.bind(f.node.assistantChanges);
 t.mock.method(f.node.assistantChanges,'complete',async (...args:Parameters<typeof complete>)=>{
  assert.ok(afterFollowup,'host callbacks can run between follow-up publication and change completion');
  return await complete(...args);
 });
 paused.mock.restore();f.programs.push(()=>answer([],[],'Generated current inputs were reviewed.'));
 await f.service.tick(f.node.assistantChanges);
 const task=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup'");assert.ok(task);await f.wait(await f.tasks.get(String(task.id)));await f.service.tick(f.node.assistantChanges);
 const rows=await f.node.store.db.all(`SELECT capture_id,started_batch,t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE capture_id IN ($1,$2,$3)`, [due.id,context.id,upload.id]);
 assert.equal(rows.length,3);assert.ok(rows[0].started_batch);
 assert.ok(rows.every(row=>row.state==='succeeded'&&row.started_batch===rows[0].started_batch));
 assert.ok(f.seen[0].originals.some(original=>original.quote.includes(text)),'the upload reached the same review');
 assert.ok(f.seen[0].originals.some(original=>original.quote.includes(context.text)),'the covered original was actually supplied in the existing review');
 now+=60001;await f.service.tick(f.node.assistantChanges);
 assert.equal((await f.node.assistantChanges.ready()).length,0);assert.equal(f.seen.length,1);assert.equal((await f.node.store.db.get("SELECT count(*) n FROM task_records WHERE kind='assistant.followup'"))!.n,1);
});

test('follow-up repairs conflicting same-issue identity before accepting a model answer',async t=>{
 const f=await fixture(t),note=await f.add('Generated original for a continuing issue.'),refs=[note.material.ref];
 const first=await f.run(refs,context=>answer([card(evidence(context,note.text))])),id=first.cardIds[0];
 const corrected=await f.run(refs,async(context,input)=>{
  const proof=evidence(context,note.text);
  const check=(cards:unknown[])=>input.validateOutput!({answer:JSON.stringify(answer(cards)),citations:[],trace:[],runId:randomUUID()});
  const other=card(proof,{title:'Generated independent suggestion'});
  const duplicate=await check([other,card(proof,{relatedCardIds:[id]})]);
  assert.match(duplicate!.feedback,/cards\[1\].*same-issue/);
  assert.ok(!duplicate!.feedback.includes(note.text));
  const unknown=await check([card(proof,{relatedCardIds:[randomUUID()]})]);
  assert.match(unknown!.feedback,/unavailable card/);
  const update=card(proof,{action:'update',cardId:id,relatedCardIds:[id],body:'Generated supported update.'});
  assert.equal(await check([update,other]),undefined);return answer([update,other]);
 });
 assert.equal(corrected.cardIds.length,2);assert.equal(corrected.cardIds[0],id);
 assert.equal((await f.node.featureServices.assistantCards.get(id,all)).body.split('\n')[0],'Generated supported update.');
});

test('an owner can resume independent cards from a saved duplicate proposal without repeating inference',async t=>{
 const f=await fixture(t);let now=Date.now();
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 const note=await f.add('Generated source with two independent issues.');
 const first=await f.run([note.material.ref],context=>answer([card(evidence(context,note.text))])),id=first.cardIds[0];
 const prior=await f.node.featureServices.assistantCards.get(id,all);
 await f.node.assistantChanges.tick(100);now+=60001;
 f.programs.push(context=>{
  assert.ok(context.cards.some(c=>c.id===id));const proof=evidence(context,note.text);
  return answer([card(proof,{relatedCardIds:[id]}),card(proof,{title:'Generated independent suggestion'})]);
 });
 // The previous publisher rejected the whole stored answer after its model batch succeeded.
 const legacy=t.mock.method(f.service,'finish',async()=>{throw new StoreError('Assistant card identity is inconsistent',409);});
 paused.mock.restore();await f.service.tick(f.node.assistantChanges);
 const row=await f.node.store.db.get(`SELECT f.id FROM ${assistantChangeWork} w JOIN task_records b ON b.id=w.started_batch JOIN task_records f ON f.operation_id=b.operation_id WHERE w.capture_id=$1 AND f.kind='assistant.followup'`, [note.id]);
 assert.ok(row);const task=await f.tasks.get(String(row.id));await f.wait(task);await f.service.tick(f.node.assistantChanges);legacy.mock.restore();
 assert.equal((await f.tasks.get(task.id)).state,'blocked');
 const calls=f.seen.length,change=f.node.assistantChanges,batch=(await f.service.progress(task.id)).batch!;
 const read=async ()=>await f.service.retryView(task.id,all);
 assert.equal(batch.task.state,'succeeded');assert.equal(batch.items.length,1);
 await f.node.modelAuthorization.command({action:'off',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 assert.deepEqual((await read()).allowedActions,[]);
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const view=await read();assert.deepEqual(view.allowedActions,['retry']);
 await f.service.retry(task.id,view.task.revision,view.scope,change);
 await f.service.tick(change);const result=await f.service.finish(task.id);
 assert.equal(result.cardIds.length,1);assert.equal((await f.node.featureServices.assistantCards.get(result.cardIds[0],all)).title,'Generated independent suggestion');
 assert.equal((await f.node.featureServices.assistantCards.get(id,all)).revision,prior.revision);
 assert.equal((await f.tasks.get(task.id)).state,'succeeded');assert.equal((await f.batch.progress(batch.task.id)).items[0].attempts,batch.items[0].attempts);
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.started_batch=$1`, [batch.task.id]))!.state,'succeeded');
 await assert.rejects(async ()=>await f.service.retry(task.id,view.task.revision,view.scope,change),{statusCode:409});
 assert.equal(f.seen.length,calls);
});

test('a blocked automatic analysis does not keep processing the same finished batch',async t=>{
 const f=await fixture(t);let now=Date.now();
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 await f.add('Generated automatic review with an unusable result.');
 await f.node.assistantChanges.tick(100);now+=60001;
 paused.mock.restore();f.programs.push(()=>({reason:'Generated result omits the required card and commitment lists'}));
 const finish=t.mock.method(f.service,'finish');
 await f.service.tick(f.node.assistantChanges);
 const analysis=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup'");assert.ok(analysis);
 const task=await f.tasks.get(String(analysis.id));await f.wait(task);
 await f.service.tick(f.node.assistantChanges);
 assert.equal((await f.tasks.get(task.id)).state,'blocked');
 assert.deepEqual((await f.service.retryView(task.id,all)).allowedActions,[]);
 assert.equal((await f.node.store.db.get("SELECT state FROM task_records WHERE kind='assistant.change'"))!.state,'blocked');
 await f.service.tick(f.node.assistantChanges);
 await f.service.tick(f.node.assistantChanges);
 assert.equal(finish.mock.callCount(),1);
 assert.equal(f.seen.length,1);
 const blocked=await f.tasks.get(task.id);await f.tasks.setState(blocked.id,blocked.revision,'stale');
 await f.service.tick(f.node.assistantChanges);
 const linked=(await f.node.store.db.get("SELECT state,input_json,result_json FROM task_records WHERE kind='assistant.change'"))!;
 assert.equal(linked.state,'stale');assert.equal(linked.input_json,null);assert.equal(linked.result_json,null);
 assert.equal(finish.mock.callCount(),1);assert.equal(f.seen.length,1);
});

test('automatic follow-up keeps a prior card’s Memory artifact in lineage without granting it as an original',async t=>{
 const f=await fixture(t),prior=await f.add('Generated original supporting an earlier card.'),artifact=await f.produce(prior);
 const raw:QueryResult={answer:JSON.stringify({memories:[{title:'Generated prior Memory',statement:`${prior.text} [${prior.id}]`,uncertainty:'Generated fixture',evidenceIds:[prior.id]}]}),
  citations:[{id:prior.id,capturedAt:at,appName:'Generated',excerpt:prior.text}],trace:[],runId:randomUUID()};
 const draft=(await f.node.memories.extract(await fixtureMemoryResult(f.node.memories,raw),'generated')).items[0]!,memory=await f.node.memories.publish(draft.id,draft.version);
 await f.node.store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'ctx_artifact',$2,'artifact_dep','{}',$3)", [memory.id,artifact,at]);
 const existing=await f.node.featureServices.assistantCards.publish({id:randomUUID(),kind:'suggestion',matterId:null,version:'generated-initial',state:'open',
  title:'Generated earlier suggestion',body:'Generated history for the new review.',evidence:[{id:prior.id,offset:0,quote:prior.text}],
  evidenceDependencies:{version:1,complete:true,ids:[prior.id,memory.id]}},undefined,all,f.assertCurrent);
 let now=Date.now();(f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const note=await f.add('Generated new original is ready for automatic review.','generated-next');
 await f.node.assistantChanges.tick(100);now+=60001;
 f.programs.push((context,input)=>{
  assert.ok(context.cards.some(value=>value.id===existing.id));
  const granted=new Set([...input.evidenceIds!,...(input.evidenceReadRanges??[]).map(range=>range.id)]);
  assert.ok(granted.has(note.id));
  assert.ok(!granted.has(artifact));
  return answer();
 });
 paused.mock.restore();await f.service.tick(f.node.assistantChanges);
 const analysis=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup'");
 assert.ok(analysis,'the artifact dependency must not block admission to an original selection');
 const task=await f.tasks.get(String(analysis.id));
 assert.ok((await f.tasks.evidenceDependencies(task.id,task.revision,f.assertCurrent)).ids.includes(artifact));
 await f.wait(task);await f.service.tick(f.node.assistantChanges);
 const completed=await f.tasks.get(task.id);assert.equal(completed.state,'succeeded');
 assert.deepEqual((await f.tasks.evidenceDependencies(task.id,completed.revision,f.assertCurrent)).ids,[],'settled automatic work prunes private links');
});

test('automatic follow-up reads and respects all visible cards when their count exceeds the preview limit',async t=>{
 const f=await fixture(t),cards=f.node.featureServices.assistantCards;
 let now=Date.now();(f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 const prior=await f.add('Generated source keeps the older issue in scope.');
 const existing=[];
 for(let index=0;index<31;index++)existing.push(await cards.publish({id:randomUUID(),kind:'suggestion',matterId:null,
  version:'generated-initial',state:'open',title:`Generated issue ${index}`,body:'Generated scoped review context.',
  evidence:[{id:prior.id,offset:0,quote:prior.text}],evidenceDependencies:{version:1,complete:true,ids:[prior.id]}},undefined,all,f.assertCurrent));
 const oldest=existing[0];
 await cards.feedback(oldest.id,{expectedRevision:oldest.revision,action:'never_remind'},all);
 const suppressed=await cards.get(oldest.id,all);
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const note=await f.add('Generated new source revisits the older issue.');
 f.programs.push(context=>{
  assert.deepEqual(new Set(context.cards.map(value=>value.id)),new Set(existing.map(value=>value.id)));
  assert.ok(context.cards.find(value=>value.id===oldest.id)!.feedback.some(value=>value.action==='never_remind'));
  return answer([card(evidence(context,note.text),{action:'update',cardId:oldest.id,relatedCardIds:[oldest.id]})],[]);
 });
 await f.node.assistantChanges.tick(100);now+=60001;
 assert.deepEqual(new Set((await f.node.assistantChanges.ready()).map(item=>item.input.captureId)),new Set([prior.id,note.id]));
 paused.mock.restore();
 await f.service.tick(f.node.assistantChanges);
 const analysis=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup'");
 assert.ok(analysis,'a fitting review is admitted with all 31 scoped cards');
 const task=await f.tasks.get(String(analysis.id));await f.wait(task);await f.service.tick(f.node.assistantChanges);
 assert.equal((await f.tasks.get(task.id)).state,'succeeded');
 assert.equal((await cards.get(oldest.id,all)).revision,suppressed.revision,'the oldest visible never-remind decision still prevents publication');
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [note.id]))!.state,'succeeded');
});

test('an oversized automatic group is split with headroom and every original reaches a completed analysis',async t=>{
 const f=await fixture(t,42000);let now=Date.now()+60001;
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const notes=[await f.add('生成首份资料。'+'甲'.repeat(990),'generated-first')];
 await f.produce(notes[0],'生成理解。'+'乙'.repeat(5990));
 for(let n=1;n<6;n++)notes.push(await f.add('生成资料'+n+'。'+'丙'.repeat(990),'generated-'+n));
 await f.node.assistantChanges.tick(100);now+=60001;
 const quotes:string[]=[];
 for(let n=0;n<12;n++)f.programs.push(async (_context,input)=>{
  // Packing can remove duplicate quotes when the exact spans are already seeded.
  for(const range of input.evidenceRanges??[]){
   const [record]=await f.node.memories.readEvidence([range.id]);
   quotes.push(record.ocrText.slice(range.offset,range.offset+range.length));
  }
  return answer([],[],'Generated reviewed input; no supported new help.');
 });
 for(let n=0;n<12;n++){
  await f.service.tick(f.node.assistantChanges);
  const pending=await f.node.store.db.all("SELECT id FROM task_records WHERE kind='assistant.followup' AND state='waiting'");
  for(const task of pending)await f.wait(await f.tasks.get(String(task.id)));
  await f.service.tick(f.node.assistantChanges);
  if((await Promise.all(notes.map(async note=>(await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [note.id]))?.state==='succeeded'))).every(Boolean))break;
 }
 for(const note of notes){
  assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [note.id]))?.state,'succeeded');
  assert.ok(quotes.some(quote=>quote.includes(note.text.slice(0,30))),'the original is supplied without dropping later queued work');
 }
 assert.ok(f.seen.length>=2,'the oversized group must be processed in smaller batches');
 assert.ok(f.seen.every(context=>Buffer.byteLength(JSON.stringify(context))<=38400),'automatic contexts retain twenty percent transport headroom');
 assert.equal((await f.node.featureServices.assistantCards.page({scope:all})).items.length,0,'a supported empty result is completed honestly');
});


test('one oversized original stays visibly blocked and unclaimed while later work completes, then recovers without reimport',async t=>{
 const f=await fixture(t,32000);let now=Date.now()+60001;
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const oversized=await f.add('Generated oversized source with intact original.','generated-oversized');
 const artifact=await f.produce(oversized,'生成理解。'+'乙'.repeat(5990),true);
 const later=await f.add('Generated later source must still be reviewed.','generated-later');
 await f.node.assistantChanges.tick(100);now+=60001;
 const diagnostics=t.mock.method(f.node.diagnostics,'record');
 for(let n=0;n<6;n++)f.programs.push(()=>answer([],[],'Generated current input was reviewed.'));
 for(let n=0;n<4;n++){
  await f.service.tick(f.node.assistantChanges);
  for(const row of await f.node.store.db.all("SELECT id FROM task_records WHERE kind='assistant.followup' AND state='waiting'"))await f.wait(await f.tasks.get(String(row.id)));
 }
 await f.service.tick(f.node.assistantChanges);
 const state=async (id:string)=>(await f.node.store.db.get(`SELECT t.state,w.started_batch FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [id]))!;
 assert.equal((await state(oversized.id)).state,'blocked');assert.equal((await state(oversized.id)).started_batch,null);
 assert.equal((await state(later.id)).state,'succeeded');
 const failure=diagnostics.mock.calls.find(call=>call.arguments[0]==='agent.failed'&&call.arguments[1]?.category==='too_large');
 assert.ok(failure);assert.ok(failure.arguments[1]!.bytes!>48000);
 assert.doesNotMatch(JSON.stringify(failure.arguments),/Generated oversized|生成理解|丁/,'diagnostics contain fixed fields and sizes, never source/model prose');
 // Simulate retirement of an oversized derived product, retaining the original
 // and its unconsumed receipt. This is generated storage, not a real profile.
 await f.node.store.db.transaction(tx=>removeArtifacts(tx,[artifact]));
 await f.service.tick(f.node.assistantChanges);
 const analysis=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup' AND state='waiting'");assert.ok(analysis);
 await f.wait(await f.tasks.get(String(analysis.id)));await f.service.tick(f.node.assistantChanges);
 assert.equal((await state(oversized.id)).state,'succeeded');
 assert.ok(f.seen.some(context=>context.originals.some(original=>original.quote.includes(oversized.text))));
});

test('model-supplied feed annotations are stored with the card and survive the public projection',async t=>{
 const f=await fixture(t),note=await f.add('Generated feed annotation requirement.');
 const result=await f.run([note.material.ref],context=>answer([card(evidence(context,'Generated feed annotation requirement.'),{
  feed:{category:'工作',subject:'Alex',action:'提交',gist:'Generated key point'},
 })]));
 const saved=await f.node.featureServices.assistantCards.get(result.cardIds[0],all);
 assert.equal(saved.category,'工作');assert.equal(saved.subject,'Alex');assert.equal(saved.action,'提交');assert.equal(saved.gist,'Generated key point');
});

test('unsuppressed stale cards without a historical grant do not deadlock automatic follow-up while open cards and never-remind constraints remain active',async t=>{
 const f=await fixture(t),cards=f.node.featureServices.assistantCards;
 const putStale=await versionedMaterial(f,'generated-stale-unsuppressed'),putSuppressed=await versionedMaterial(f,'generated-stale-suppressed');
 const openNote=await f.add('Generated current open context stays visible.');
 const openMade=await f.run([openNote.material.ref],context=>answer([card(evidence(context,openNote.text),{title:'Generated active open suggestion'})]));
 const openCardId=openMade.cardIds[0];
 const staleFirst=await putStale('1','Generated versioned source that becomes stale without never-remind.');
 const staleMade=await f.run([staleFirst.material.ref],context=>answer([card(evidence(context,'Generated versioned source'),{title:'Generated stale unsuppressed suggestion'})]));
 const staleCardId=staleMade.cardIds[0];
 const suppressedFirst=await putSuppressed('1','Generated suppressed source with never-remind.');
 const suppressedMade=await f.run([suppressedFirst.material.ref],context=>answer([card(evidence(context,'Generated suppressed source'),{title:'Generated stale suppressed suggestion'})]),undefined,{kind:'selection',sourceIds:['generated-stale-suppressed']});
 const suppressedCard=await cards.get(suppressedMade.cardIds[0],all);
 await cards.feedback(suppressedCard.id,{expectedRevision:suppressedCard.revision,action:'never_remind'},all);
 await putStale('2','Generated revised source supersedes the first version.');
 assert.equal((await cards.get(staleCardId,all)).state,'stale');
 await putSuppressed('2','Generated revised suppressed source.');
 assert.equal((await cards.get(suppressedCard.id,all)).state,'stale');
 let now=Date.now();(f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const fresh=await f.add('Generated unrelated automatic original must proceed cleanly.');
 await f.node.assistantChanges.tick(100);now+=60001;
 const diagnostics=t.mock.method(f.node.diagnostics,'record');
 f.programs.push(context=>{
  const seenIds=new Set(context.cards.map(value=>value.id));
  assert.ok(seenIds.has(openCardId),'open card remains visible in automatic review');
  assert.ok(seenIds.has(suppressedCard.id),'never-remind stale card remains visible as a suppression constraint');
  assert.equal(context.cards.find(value=>value.id===suppressedCard.id)?.suppressionOnly,true);
  assert.ok(!seenIds.has(staleCardId),'unsuppressed stale card without a historical grant is omitted from automatic review');
  return answer([],[],'Generated automatic review completed cleanly without 409 deadlock.');
 });
 paused.mock.restore();
 await f.service.tick(f.node.assistantChanges);
 assert.equal(diagnostics.mock.calls.filter(call=>call.arguments[0]==='agent.failed').length,0,'automatic follow-up must not fail with 409');
 const work=await f.node.store.db.get(`SELECT started_batch FROM ${assistantChangeWork} WHERE capture_id=$1`, [fresh.id]) as {started_batch:string|null}|undefined;
 assert.ok(work?.started_batch,'automatic batch was submitted');
 const analysis=await f.node.store.db.get("SELECT f.id FROM task_records b JOIN task_records f ON f.operation_id=b.operation_id WHERE b.id=$1 AND f.kind='assistant.followup'", [work!.started_batch]) as {id:string}|undefined;
 assert.ok(analysis);
 await f.wait(await f.tasks.get(analysis!.id));
 await f.service.tick(f.node.assistantChanges);
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [fresh.id]))!.state,'succeeded');
});

test('a never-remind stale card sharing invalidated evidence with an unsuppressed stale card does not deadlock unrelated automatic follow-up',async t=>{
 const f=await fixture(t),cards=f.node.featureServices.assistantCards,put=await versionedMaterial(f,'generated-shared-stale-pair');
 const first=await put('1','Generated original has both owner and review date questions.');
 const made=await f.run([first.material.ref],context=>answer([
  card(evidence(context,'owner'),{title:'Generated suppressed owner question'}),
  card(evidence(context,'review date'),{title:'Generated unsuppressed review question'}),
 ]));
 const suppressed=await cards.get(made.cardIds[0],all),unsuppressed=await cards.get(made.cardIds[1],all);
 await cards.feedback(suppressed.id,{expectedRevision:suppressed.revision,action:'never_remind'},all);
 await cards.feedback(unsuppressed.id,{expectedRevision:unsuppressed.revision,action:'ignore'},all);
 const newer=await put('2','Generated replacement invalidates both earlier cards.');
 assert.equal((await cards.get(suppressed.id,all)).state,'stale');assert.equal((await cards.get(unsuppressed.id,all)).state,'stale');
 // Manual full-scope review still enforces the historical grant gate.
 await assert.rejects(f.start([newer.material.ref]),{statusCode:409,message:'Historical assistant context requires a current-evidence review'});
 let now=Date.now();(f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const unrelated=await f.add('Generated unrelated automatic note after shared stale pair.');
 await f.node.assistantChanges.tick(100);now+=60001;
 f.programs.push(context=>{
  assert.ok(!context.cards.some(value=>value.id===unsuppressed.id));
  return answer([],[],'Generated unrelated automatic review succeeded.');
 });
 paused.mock.restore();
 await f.service.tick(f.node.assistantChanges);
 const work=await f.node.store.db.get(`SELECT started_batch FROM ${assistantChangeWork} WHERE capture_id=$1`, [unrelated.id]) as {started_batch:string|null}|undefined;
 assert.ok(work?.started_batch);
 const analysis=await f.node.store.db.get("SELECT f.id FROM task_records b JOIN task_records f ON f.operation_id=b.operation_id WHERE b.id=$1 AND f.kind='assistant.followup'", [work!.started_batch]) as {id:string}|undefined;
 await f.wait(await f.tasks.get(analysis!.id));
 await f.service.tick(f.node.assistantChanges);
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [unrelated.id]))!.state,'succeeded');
});

test('repeatedly failing automatic follow-up backs off exponentially and immediately retries when relevant state changes',async t=>{
 const f=await fixture(t,32000);
 let changeNow=Date.now()+60001,serviceNow=Date.parse('2026-10-01T12:00:00.000Z');
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>changeNow;
 (f.service as unknown as {now:()=>string}).now=()=>new Date(serviceNow).toISOString();
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const oversized=await f.add('Generated repeatedly oversized original.','generated-backoff');
 const artifact=await f.produce(oversized,'生成理解。'+'乙'.repeat(5990),true);
 await f.node.assistantChanges.tick(100);changeNow+=60001;
 const diagnostics=t.mock.method(f.node.diagnostics,'record');
 const failures=()=>diagnostics.mock.calls.filter(call=>call.arguments[0]==='agent.failed').length;
 await f.service.tick(f.node.assistantChanges);
 assert.equal(failures(),1,'initial oversized attempt records one failure and enters backoff');
 // Immediate repeated polls while nothing changed must not re-run the failing task.
 await f.service.tick(f.node.assistantChanges);
 await f.service.tick(f.node.assistantChanges);
 assert.equal(failures(),1,'deferred task is skipped during initial 30s backoff window');
 // After 30s, retry once and back off to 60s.
 serviceNow+=30_001;
 await f.service.tick(f.node.assistantChanges);
 assert.equal(failures(),2,'deferred task retries once after 30s backoff expires');
 serviceNow+=30_001;
 await f.service.tick(f.node.assistantChanges);
 assert.equal(failures(),2,'second failure backs off to 60s so +30s is still skipped');
 // Deleting the oversized artifact changes the state stamp and retries immediately without waiting.
 await f.node.store.db.transaction(tx=>removeArtifacts(tx,[artifact]));
 f.programs.push(()=>answer([],[],'Generated recovered review after artifact retirement.'));
 await f.service.tick(f.node.assistantChanges);
 const analysis=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup' AND state='waiting'") as {id:string}|undefined;
 assert.ok(analysis,'state-stamp change bypasses backoff immediately');
 await f.wait(await f.tasks.get(analysis!.id));
 await f.service.tick(f.node.assistantChanges);
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [oversized.id]))!.state,'succeeded');
});

test('unrelated artifact mutations and capture supersedes do not reset deferred follow-up exponential backoff',async t=>{
 const f=await fixture(t,32000);
 let changeNow=Date.now()+60001,serviceNow=Date.parse('2026-10-01T12:00:00.000Z');
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>changeNow;
 (f.service as unknown as {now:()=>string}).now=()=>new Date(serviceNow).toISOString();
 const unrelatedSource='generated-unrelated-backoff';
 await f.node.sources.register({id:unrelatedSource,name:'Generated unrelated backoff',kind:'custom',deviceId:'generated-unrelated-device',platform:'import'});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 await f.node.modelAuthorization.command({action:'exclude',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID(),excludedSourceIds:[unrelatedSource]});
 const oversized=await f.add('Generated repeatedly oversized original for scoped backoff.','generated-scoped-backoff');
 const artifact=await f.produce(oversized,'生成理解。'+'丙'.repeat(5990),true);
 await f.node.assistantChanges.tick(100);changeNow+=60001;
 const diagnostics=t.mock.method(f.node.diagnostics,'record');
 const failures=()=>diagnostics.mock.calls.filter(call=>call.arguments[0]==='agent.failed').length;
 await f.service.tick(f.node.assistantChanges);
 assert.equal(failures(),1,'initial oversized attempt records one failure and enters 30s backoff');

 // Create and delete unrelated ctx_artifacts AND supersede/delete unrelated captures
 // while oversized is within its backoff window. Neither global artifact count nor global
 // deletionRevision changes may reset oversized's exponential backoff.
 const unrelatedV1=await f.node.sources.upsert(unrelatedSource,{externalId:'noise',revision:'1',observedAt:at,kind:'message',layer:'original',text:'Generated unrelated noise v1.'});
 const artifactCountBefore=await f.node.store.archive.artifactCount();
 const deletionRevBefore=await f.node.store.deletionRevision();
 await f.node.store.archive.aggregate();
 assert.ok(await f.node.store.archive.artifactCount()>artifactCountBefore,'unrelated ctx_artifact was created');
 await f.node.sources.upsert(unrelatedSource,{externalId:'noise',revision:'2',observedAt:at,kind:'message',layer:'original',text:'Generated unrelated noise v2.'});
 assert.ok(await f.node.store.deletionRevision()>deletionRevBefore,'unrelated capture supersede advanced global deletionRevision');
 await f.node.store.delete(unrelatedV1.id);
 serviceNow+=5_000;
 await f.service.tick(f.node.assistantChanges);
 assert.equal(failures(),1,'unrelated artifact and capture mutations must not bypass 30s backoff');

 // After 30s backoff expires, retry once and enter 60s backoff.
 serviceNow+=30_000;
 await f.service.tick(f.node.assistantChanges);
 assert.equal(failures(),2,'deferred task retries once after 30s backoff expires');

 // More unrelated noise during the 60s window must still hold backoff.
 await f.node.sources.upsert(unrelatedSource,{externalId:'noise-2',revision:'1',observedAt:at,kind:'message',layer:'original',text:'Generated unrelated noise 2 v1.'});
 await f.node.store.archive.aggregate();
 await f.node.sources.upsert(unrelatedSource,{externalId:'noise-2',revision:'2',observedAt:at,kind:'message',layer:'original',text:'Generated unrelated noise 2 v2.'});
 serviceNow+=30_000;
 await f.service.tick(f.node.assistantChanges);
 assert.equal(failures(),2,'unrelated mutations must not bypass 60s backoff either');

 // Deleting oversized's OWN artifact immediately invalidates its scoped stamp and recovers.
 await f.node.store.db.transaction(tx=>removeArtifacts(tx,[artifact]));
 f.programs.push(()=>answer([],[],'Generated recovered review after own artifact deletion.'));
 await f.service.tick(f.node.assistantChanges);
 const analysis=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup' AND state='waiting'") as {id:string}|undefined;
 assert.ok(analysis,'mutating the deferred task own artifact bypasses backoff immediately');
 await f.wait(await f.tasks.get(analysis!.id));
 await f.service.tick(f.node.assistantChanges);
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [oversized.id]))!.state,'succeeded');
});

test('an invalid background catalog material does not abort catalog padding for a healthy ready material',async t=>{
 const f=await fixture(t);
 let changeNow=Date.now()+60001;
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>changeNow;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const healthyBg=await f.add('Generated healthy background material.','generated-bg-healthy');
 const corruptBg=await f.add('Generated corrupt background material.','generated-bg-corrupt');
 await f.node.assistantChanges.tick(100);changeNow+=60001;
 f.programs.push(()=>answer([],[],'Generated initial background review succeeded.'));
 paused.mock.restore();
 await f.service.tick(f.node.assistantChanges);
 const initialBatch=await f.node.store.db.get(`SELECT started_batch FROM ${assistantChangeWork} WHERE capture_id=$1`, [healthyBg.id]) as {started_batch:string|null}|undefined;
 assert.ok(initialBatch?.started_batch);
 const initialAnalysis=await f.node.store.db.get("SELECT f.id FROM task_records b JOIN task_records f ON f.operation_id=b.operation_id WHERE b.id=$1 AND f.kind='assistant.followup'", [initialBatch!.started_batch]) as {id:string}|undefined;
 await f.wait(await f.tasks.get(initialAnalysis!.id));
 await f.service.tick(f.node.assistantChanges);

 // Now produce and corrupt a semantic artifact on corruptBg so AssistantUnderstandingReader throws 409 on it.
 const corruptArtifact=await f.produce(corruptBg,'Generated corrupt semantic product.');
 const rawRow=(await f.node.store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE id=$1 AND kind='ctx_artifact'", [corruptArtifact]))!;
 const tampered=JSON.parse(String(rawRow.json));
 tampered.metadata.events[0].evidence[0].quote='tampered-nonexistent-quote';
 await f.node.store.db.run("UPDATE item_outputs SET metadata_json=$1 WHERE id=$2 AND kind='ctx_artifact'", [JSON.stringify(tampered),corruptArtifact]);

 // Add one new healthy target material; catalog padding encounters corruptBg (409 -> skipped) and healthyBg (included).
 const paused2=t.mock.method(f.service,'tick',async()=>{});
 const target=await f.add('Generated healthy target material.','generated-target');
 await f.node.assistantChanges.tick(100);changeNow+=60001;
 const seenBefore=f.seen.length;
 const diagnostics=t.mock.method(f.node.diagnostics,'record');
 f.programs.push(()=>answer([],[],'Generated target review succeeded with healthy catalog context.'));
 paused2.mock.restore();
 await f.service.tick(f.node.assistantChanges);
 const work=await f.node.store.db.get(`SELECT started_batch FROM ${assistantChangeWork} WHERE capture_id=$1`, [target.id]) as {started_batch:string|null}|undefined;
 assert.ok(work?.started_batch,'healthy target material must submit despite invalid background catalog artifact');
 const analysis=await f.node.store.db.get("SELECT f.id FROM task_records b JOIN task_records f ON f.operation_id=b.operation_id WHERE b.id=$1 AND f.kind='assistant.followup'", [work!.started_batch]) as {id:string}|undefined;
 await f.wait(await f.tasks.get(analysis!.id));
 await f.service.tick(f.node.assistantChanges);
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [target.id]))!.state,'succeeded');
 assert.equal(diagnostics.mock.calls.filter(call=>call.arguments[0]==='agent.failed').length,0,'no agent.failed should be logged for skipped 409 catalog padding');
 assert.ok(f.seen[seenBefore].materials.some(m=>m.ref===healthyBg.material.ref),'healthy background material remains included in catalog padding');
 assert.ok(!f.seen[seenBefore].materials.some(m=>m.ref===corruptBg.material.ref),'corrupt background material is omitted from catalog padding');
});

test('published cards and goals bind only their own cited lineage and survive unrelated source updates',async t=>{
 const f=await fixture(t),cards=f.node.featureServices.assistantCards,matters=f.node.featureServices.assistantMatters;
 const sourceId='generated-isolated-recordings';
 t.mock.method(cards as unknown as {now:()=>string},'now',()=>'2026-10-10T12:00:00.000Z');
 await f.node.sources.register({id:sourceId,name:'Generated isolated recordings',kind:'feishu.recordings',deviceId:sourceId,platform:'import',retention:'archive'});
 await f.node.sourcePipelines.configure(sourceId,{settleSeconds:0});
 const matter=await matters.command({type:'create',requestId:randomUUID(),goal:'Generated release tracker',scope:all},
  {currentEvidence:()=>[],currentTask:()=>undefined});
 const unrelatedSource='generated-unrelated-source';
 await f.node.sources.register({id:unrelatedSource,name:'Generated unrelated',kind:'custom',deviceId:'generated-device',platform:'import'});
 const putUnrelated=async(revision:string,text:string)=>{
  const capture=await f.node.sources.upsert(unrelatedSource,{externalId:'generated-unrelated-doc',revision,observedAt:at,kind:'message',layer:'original',text});
  await f.node.materialOrganizer.tick(100);
  const material=(await f.node.materials.list({sourceId:unrelatedSource,limit:10})).items.find(item=>item.origin.externalId==='generated-unrelated-doc');
  assert.ok(material);
  return {capture,material};
 };
 const unrelatedV1=await putUnrelated('1','Generated unrelated coding draft v1.');
 const unrelatedRun=await f.run([unrelatedV1.material.ref],context=>answer([
  card(evidence(context,'Generated unrelated coding draft v1.'),{title:'Generated unrelated suggestion'}),
 ]));
 const unrelatedCardId=unrelatedRun.cardIds[0]!;
 assert.equal((await cards.get(unrelatedCardId,all)).state,'open');

 let clock=Date.now();
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>clock;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const planQuote='I will ship the generated migration checklist on Friday.';
 const topicQuote='We still need to decide whether to run a dry run.';
 const progressQuote='The migration draft is ready for review.';
 const ack=await f.node.files.transcriptRevision(sourceId,{externalId:'isolated-rec-1',kind:'file',title:'Generated sync recording',observedAt:at,
  document:{contentRole:'transcript',recordedAt:at,timeBasis:'recorded'}},[planQuote,topicQuote,progressQuote].join('\n'),
  {durationMs:30000,coverage:'full',engine:'generated',segments:[planQuote,topicQuote,progressQuote].map((text,index)=>({startMs:index*10000,endMs:(index+1)*10000,text,speaker:'Owner'}))},()=>{});
 await f.node.materialOrganizer.tick(100);
 await f.node.sourcePipelines.tick(100);
 await f.node.executor.tick();
 await until(async ()=>['blocked','succeeded','failed'].includes(String((await f.node.store.db.get("SELECT content_text AS summary_state FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1", [ack.id]))?.summary_state)));
 await f.node.assistantChanges.tick(100);
 clock+=60001;
 f.programs.push(context=>{
  assert.ok(context.cards.some(item=>item.id===unrelatedCardId),'prior open card stays visible as deduplication context');
  const planProof=evidence(context,planQuote),topicProof=evidence(context,topicQuote),progressProof=evidence(context,progressQuote);
  return {
   // The recording's speaker label cannot assign this pending promise to the owner.
   ...answer([],[{commitmentId:null,kind:'commitment',occurredAt:null,summary:'A participant will ship the generated migration checklist.',changes:{title:'Ship migration checklist'},direction:'theirs',evidence:[planProof]}]),
   recordingItems:[
    {action:'new',kind:'plan',matterId:matter.id,title:'Ship migration checklist',body:'Recorded personal plan to ship the checklist.',dueText:'Friday',evidence:planProof},
    {action:'new',kind:'topic',matterId:matter.id,title:'Decide on dry run',body:'Open question from the recording.',evidence:topicProof},
   ],
   activities:[{cardId:null,title:'Migration draft prepared',body:'The migration draft is ready for review.',
    feed:{category:'Work',subject:'Migration',action:'Ready',gist:'Migration draft ready for review'},evidence:[progressProof]}],
  };
 });
 paused.mock.restore();
 await f.service.tick(f.node.assistantChanges);
 const analysis=await f.node.store.db.get(`SELECT f.id FROM ${assistantChangeWork} w JOIN task_records b ON b.id=w.started_batch
  JOIN task_records f ON f.operation_id=b.operation_id WHERE w.capture_id=$1 AND f.kind='assistant.followup'`, [ack.id]) as {id:string}|undefined;
 assert.ok(analysis);
 await f.wait(await f.tasks.get(analysis!.id));
 await f.service.tick(f.node.assistantChanges);
 const published=await f.service.finish(analysis!.id);
 assert.equal(published.cardIds.length,3);
 assert.equal(published.commitmentIds.length,1);
 for(const cardId of published.cardIds){
  const saved=await cards.get(cardId,all);
  assert.ok(saved.evidenceDependencies.ids.includes(ack.id),'recording card binds its own cited original');
  assert.ok(!saved.evidenceDependencies.ids.includes(unrelatedV1.capture.id),'recording card must not inherit unrelated open card lineage');
 }
 const commitment=await f.node.featureServices.assistantCommitments.get(published.commitmentIds[0]!,all);
 assert.ok(commitment.evidenceDependencies.ids.includes(ack.id));
 assert.ok(!commitment.evidenceDependencies.ids.includes(unrelatedV1.capture.id));

 // Updating the unrelated source invalidates only its own card; recording goals, feed activity, and commitment survive.
 await putUnrelated('2','Generated unrelated coding draft v2.');
 assert.equal((await cards.get(unrelatedCardId,all)).state,'stale');
 for(const cardId of published.cardIds)assert.equal((await cards.get(cardId,all)).state,'open');
 assert.equal((await f.node.featureServices.assistantCommitments.get(commitment.id,all)).status,'pending_confirmation');
 const goalsRes=await f.node.app.inject({url:'/api/assistant/goals?'+new URLSearchParams({group:'matter',scope:JSON.stringify(all)}),headers});
 assert.equal(goalsRes.statusCode,200,goalsRes.body);
 const group=goalsRes.json().groups.find((entry:{key:{id?:string}})=>entry.key.id===matter.id);
 assert.equal(group.recordingItems.length,2);
 const feedRes=await f.node.app.inject({url:'/api/assistant-cards?'+new URLSearchParams({kinds:'activity,briefing,artifact,discovery',window:'earlier',scope:JSON.stringify(all)}),headers});
 assert.equal(feedRes.statusCode,200,feedRes.body);
 assert.ok(feedRes.json().items.some((item:{id:string})=>item.id===published.cardIds[2]));
});

test('automatic follow-up ranks fresh uploads with recordings, then reviews historical work separately',async t=>{
 const f=await fixture(t,undefined,undefined,30_000);
 const uploadSource='generated-bulk-upload',recSource='generated-priority-recordings';
 await f.node.sources.register({id:uploadSource,name:'Generated upload archive',kind:'upload',deviceId:'generated-upload-device',platform:'import',retention:'archive'});
 await f.node.sources.register({id:recSource,name:'Generated priority recordings',kind:'feishu.recordings',deviceId:recSource,platform:'import',retention:'archive'});
 await f.node.sourcePipelines.configure(recSource,{settleSeconds:0});
 let clock=Date.now();
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>clock;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});

 const ago=(days:number)=>new Date(clock-days*86_400_000).toISOString(),ingestAt=ago(0);
 const uploadCapture=await f.node.sources.upsert(uploadSource,{externalId:'bulk-diary-1',revision:'1',observedAt:ingestAt,kind:'message',layer:'original',text:'Generated bulk imported diary entry.'});
 const addRec=async(externalId:string,recordedAt:string,text:string,sourceId=recSource)=>{
  const ack=await f.node.files.transcriptRevision(sourceId,{externalId,kind:'file',deleted:false,title:externalId,observedAt:ingestAt,
   document:{contentRole:'transcript',recordedAt,timeBasis:'recorded'}},text,
   {durationMs:10000,coverage:'full',engine:'generated',segments:[{startMs:0,endMs:10000,text,speaker:'Owner'}]},()=>{});
  await f.node.processing.tick();await f.node.materialOrganizer.tick(100);
  const material=(await f.node.materials.list({sourceId,limit:50})).items.find(item=>item.origin.externalId===externalId);
  assert.ok(material);
  return {id:ack.id,ref:material.ref};
 };
 const backfill=await addRec('rec-backfill',ago(39),'Generated 39-day-old historical backfill recording.',uploadSource);
 const recent=[],transcript=(days:number)=>'Generated recording number '+days+'.';
 for(let days=6;days>=1;days--)recent.push(await addRec('rec-'+days,ago(days),transcript(days)));
 const copy=await addRec('rec-copy',ago(6),transcript(6),uploadSource);
 const uploadMaterial=(await f.node.materials.list({sourceId:uploadSource,limit:10})).items.find(item=>item.origin.externalId==='bulk-diary-1');
 assert.ok(uploadMaterial);
 await f.node.assistantChanges.tick(100);
 clock+=60001;

 const batches=[
  [{id:uploadCapture.id,ref:uploadMaterial.ref},...recent.slice(2)],
  recent.slice(0,2),
  [backfill],
 ];
 for(const _ of batches)f.programs.push(()=>answer());
 paused.mock.restore();
 await f.service.tick(f.node.assistantChanges);
 for(const [index,expected] of batches.entries()){
  const analysis=await f.node.store.db.get<{id:string}>(`SELECT f.id FROM ${assistantChangeWork} w JOIN task_records b ON b.id=w.started_batch
   JOIN task_records f ON f.operation_id=b.operation_id WHERE w.capture_id=$1 AND f.kind='assistant.followup'`,[expected[0].id]);
  assert.ok(analysis,'expected automatic batch '+(index+1));
  await f.wait(await f.tasks.get(analysis.id));
  await f.service.tick(f.node.assistantChanges);
  const materials=f.seen[index].materials;
  assert.ok(materials.length<=5);
  assert.deepEqual(materials.filter(m=>m.changed).map(m=>m.ref).sort(),expected.map(m=>m.ref).sort());
  assert.deepEqual(materials.filter(m=>m.recording==='new').map(m=>m.ref).sort(),expected.filter(m=>m.id!==uploadCapture.id).map(m=>m.ref).sort());
  for(const item of expected)assert.equal((await linkedChange(f.node.store,item.id))?.state,'succeeded');
 }
 assert.equal(f.seen.length,3);
 assert.equal((await linkedChange(f.node.store,copy.id))?.state,'succeeded','settle a byte-identical copy without a second review');
 assert.ok(f.seen.every(ctx=>ctx.materials.every(m=>m.ref!==copy.ref)),'catalog context must also respect deduplication');

 // Explicit manual review of a bulk upload import remains supported.
 const manual=await f.run([uploadMaterial.ref],context=>{
  assert.ok(context.materials.some(item=>item.ref===uploadMaterial.ref));
  return answer([card(evidence(context,'Generated bulk imported diary entry.'),{title:'Manual upload review'})]);
 });
 assert.equal(manual.cardIds.length,1);
});

async function automaticRecordings(t:TestContext,taskAnswer?:string){
 const f=await fixture(t,undefined,taskAnswer),sourceId='generated-recording-uploads',changes=f.node.assistantChanges;
 await f.node.sources.register({id:sourceId,name:'Generated uploads',kind:'upload',deviceId:sourceId,platform:'import',retention:'archive'});
 let clock=Date.now();
 t.mock.method(changes as unknown as {now:()=>number},'now',()=>clock);
 // Drive both polls explicitly so the submitted review can be inspected before settlement.
 const poll=f.service.tick.bind(f.service);
 t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const reviewPending=async(backfill:boolean,program:Program)=>{
  await changes.tick(100);clock+=60001;
  f.programs.push(program);await poll(changes);
  const [work]=(await changes.pendingFollowups(['',''])).rows;assert.ok(work);
  const task=await f.tasks.get(work.id);
  const snapshot=await f.tasks.input<{backfill?:boolean}>(task.id,task.revision,f.assertCurrent);
  assert.equal(Boolean(snapshot.backfill),backfill);
  await f.wait(task);await poll(changes);
  return (await f.service.finish(task.id)).cardIds;
 };
 const review=async(daysAgo:number,text:string,program:Program)=>{
  const now=Date.now(),recordedAt=new Date(now-daysAgo*86_400_000).toISOString();
  const ack=await f.node.files.transcriptRevision(sourceId,{externalId:randomUUID(),kind:'file',deleted:false,title:'Generated review',observedAt:new Date(now).toISOString(),
   document:{contentRole:'transcript',recordedAt,timeBasis:'recorded'}},text,
   {durationMs:10000,coverage:'full',engine:'generated',segments:[{startMs:0,endMs:10000,text,speaker:'Owner'}]},()=>{});
  await f.node.processing.tick();await f.node.materialOrganizer.tick(100);
  const ids=await reviewPending(daysAgo>30,program);
  assert.equal((await linkedChange(f.node.store,ack.id))?.state,'succeeded');
  return ids;
 };
 return {...f,review,reviewPending};
}

for(const [scenario,name] of [
 ['historical','historical resolution and update preserve the accepted task and owner alarm'],
 ['newer','newer evidence can resolve and update the same suggestions'],
 ['catalog','parity3 | old primary quotes with fresh supporting evidence preserve the accepted task and Later alarm'],
 ['oldCoding','parity4 | an old Coding message beside an undated one preserves the accepted task and Later alarm'],
 ['newCoding','parity4 | a current Coding message after an old one can resolve the same suggestions'],
] as const){
 test(name,async t=>{
  const f=await automaticRecordings(t,'Generated packing checklist.'),{assistantCards:cards,assistantNotifications:notifications}=f.node.featureServices;
  const packing='We need a packing checklist.',route='Compare the train routes.';
  const [taskCard,alarmCard]=await f.review(1,packing+' '+route,context=>answer([
   card(evidence(context,packing),{title:'Draft a packing checklist',body:packing}),
   card(evidence(context,route),{title:'Compare train routes',body:route}),
  ]));
  const offer=await cards.get(taskCard,all);assert.ok(offer.taskScope);
  const accepted=await f.node.app.inject({method:'POST',url:'/api/assistant/tasks',headers,payload:{
   requestId:randomUUID(),cardId:taskCard,expectedRevision:offer.revision,scope:offer.taskScope,goal:offer.title,
  }});
  assert.equal(accepted.statusCode,200,accepted.body);
  const {taskId}=accepted.json<{taskId:string}>();
  await until(async()=>(await f.tasks.get(taskId)).state==='succeeded');
  assert.equal((await cards.get(taskCard,all)).acceptedTaskId,taskId);
  const due=Date.now()+3_600_000,untilAt=new Date(due).toISOString();
  const armed=await cards.feedback(alarmCard,{action:'later',expectedRevision:1,remind:true,until:untilAt},all);
  t.mock.method(notifications as unknown as {now:()=>number},'now',()=>due);
  const notices=async()=>(await notifications.snapshot(all)).items.map(item=>[item.id,item.eligibleAt]);
  assert.deepEqual(await notices(),[[alarmCard,untilAt]]);
  const done='The packing checklist is complete.',change='Compare bus routes instead.',idea='Keep a reusable travel budget template.';
  if(scenario==='oldCoding'||scenario==='newCoding'){
   const source='generated-coding',fresh=scenario==='newCoding',now=Date.now(),observedAt=new Date(now).toISOString();
   const other='The workshop has a new logo.',compared='The train routes have been compared.',report=done+' '+compared;
   await f.node.sources.register({id:source,name:'Generated Coding',kind:'coding-agent',deviceId:'generated-device',platform:'macos'});
   const event=(entry:number,text:string,recordedAt?:string)=>({externalId:String(entry),revision:'1',observedAt,kind:'message',layer:'original',text,
    document:{recordedAt,contentRole:'transcript',coding:{version:1,provider:'codex',projectKey:'generated-workspace',sessionId:'travel',
     eventId:String(entry),role:'user',attribution:'human',order:{entry,event:0},part:0,parts:1}}});
   await f.node.sources.upsertBatch(source,[event(1,fresh?other:report,new Date(now-180*86_400_000).toISOString()),
    event(2,fresh?report:other,fresh?observedAt:undefined)]);
   const ids=await f.reviewPending(false,context=>{
    assert.ok(context.materials.some(item=>item.changed&&item.body?.text.includes(done)));
    assert.equal(evidence(context,done).id,evidence(context,other).id,'both messages must share one transcript block');
    return answer([card(evidence(context,done),{action:'resolve',cardId:taskCard,relatedCardIds:[taskCard],title:'Checklist complete',body:done}),
     card(evidence(context,compared),{action:'resolve',cardId:alarmCard,relatedCardIds:[alarmCard],title:'Routes compared',body:compared})]);
   });
   const saved=await cards.get(taskCard,all),alarm=await cards.get(alarmCard,all);
   if(fresh){
    assert.deepEqual([saved.state,alarm.state],['resolved','resolved']);
    assert.equal(saved.evidenceOrigins[0].recordedAt,observedAt);
   }else{
    assert.deepEqual([saved.version,saved.acceptedTaskId,(await f.tasks.get(taskId)).state,alarm.version,await notices()],
     [offer.version,taskId,'succeeded',armed.version,[[alarmCard,untilAt]]]);
    assert.deepEqual(ids,[]);
   }
   return;
  }
  const report=done+' '+change,related='Packing and travel routes are on the agenda.';
  if(scenario==='catalog')await f.review(180,report,()=>answer());
  const ids=await f.review(scenario==='historical'?180:0,(scenario==='catalog'?related:report)+' '+idea,context=>{
   const updates=[
    card(evidence(context,done),{action:'resolve',cardId:taskCard,relatedCardIds:[taskCard],title:'Checklist complete',body:done}),
    card(evidence(context,change),{action:'update',cardId:alarmCard,relatedCardIds:[alarmCard],title:'Compare bus routes',body:change}),
   ];
   if(scenario==='catalog'){
    assert.ok(context.materials.some(item=>item.changed===false&&item.body?.text.includes(done)));
    for(const update of updates)update.evidence.push(evidence(context,related));
   }
   return answer([...updates,card(evidence(context,idea),{title:'Draft a travel budget template',body:idea})]);
  });
  const saved=await cards.get(taskCard,all),alarm=await cards.get(alarmCard,all);
  const independent=ids.find(id=>id!==taskCard&&id!==alarmCard);assert.ok(independent);
  assert.equal((await cards.get(independent,all)).title,'Draft a travel budget template');
  if(scenario==='newer'){
   assert.deepEqual([saved.state,alarm.title],['resolved','Compare bus routes']);
   return;
  }
  assert.deepEqual({task:(await f.tasks.get(taskId)).state,link:saved.acceptedTaskId,versions:[saved.version,alarm.version],notices:await notices()},
   {task:'succeeded',link:taskId,versions:[offer.version,armed.version],notices:[[alarmCard,untilAt]]});
  assert.deepEqual(ids,[independent]);
 });
}

for(const daysAgo of [180,0]){
 test(daysAgo?'a durable historical idea drops expired urgency from its body and feed':'a current idea retains supported timing in its body and feed',async t=>{
  const f=await automaticRecordings(t),idea='Prepare a reusable permit checklist.',urgent='The permit expires tomorrow.';
  const text=idea+' '+urgent;
  const [id]=await f.review(daysAgo,text,context=>answer([
   card(evidence(context,text),{title:idea,body:text,reason:'The checklist is reusable.',feed:{subject:'Permit',gist:urgent}}),
  ]));
  const saved=await f.node.featureServices.assistantCards.get(id,all);
  assert.deepEqual([saved.kind,saved.state,saved.title,saved.subject,saved.evidence[0].quote],['suggestion','open',idea,'Permit',text]);
  assert.deepEqual([saved.body,saved.gist].map(value=>/expires tomorrow/i.test(value??'')),[!daysAgo,!daysAgo]);
 });
}

test('historical recording plans keep only the still-future deadline in Goals',async t=>{
 const f=await automaticRecordings(t),day=(offset:number)=>new Date(Date.now()+offset*86_400_000).toISOString().slice(0,10);
 const today=day(0),clock=f.service as unknown as {now:()=>string;defaultTimeZone:()=>string};
 t.mock.method(clock,'now',()=>today+'T03:00:00.000Z');
 t.mock.method(clock,'defaultTimeZone',()=>'UTC');
 const future=today+'T01:00:00.125-04:00';
 const plans=[['Index the archive','tomorrow'],['Check the inventory',day(-10)],['Review the catalogue',day(40)],
  ['Check the shelves',today+'T09:00:00.000+08:00'],['Label the boxes',today.replace('-','年').replace('-','月')+'日凌晨1点'],
  ['Update the register',future]]
  .map(([title,dueText])=>({title,dueText,quote:`I will ${title.toLowerCase()} by ${dueText}.`}));
 await f.review(39,plans.map(plan=>plan.quote).join(' '),context=>({...answer(),recordingItems:plans.map(({title,dueText,quote})=>({
  action:'new',kind:'plan',title,body:title,dueText,evidence:evidence(context,quote),
 }))}));
 const goals=await f.node.featureServices.assistantGoals.view({group:'matter',scope:all});
 const items=goals.groups.flatMap(group=>group.recordingItems??[]);
 assert.deepEqual(Object.fromEntries(items.map(item=>[item.title,item.dueText])),
  {'Index the archive':undefined,'Check the inventory':undefined,'Review the catalogue':plans[2].dueText,
   'Check the shelves':undefined,'Label the boxes':undefined,'Update the register':future});
});

for(const [name,quote,dueText,expectedDueText] of [
 ['parity5 | a trailing sentence cannot displace an independent historical plan after its deadline expires',
  'I will check the shelves by 01:00 on 2027-01-02. The ladder is in the hall.','01:00 on 2027-01-02',undefined],
 ['parity5 | an independent historical plan keeps its future offset deadline before a trailing sentence',
  'I will check the shelves by 2027-01-02T01:00:00.125-04:00. The ladder is in the hall.','2027-01-02T01:00:00.125-04:00','2027-01-02T01:00:00.125-04:00'],
] as const){
 test(name,async t=>{
  const f=await automaticRecordings(t),packing='We need a packing checklist.';
  const [prior]=await f.review(1,packing,context=>answer([card(evidence(context,packing),{title:'Draft a packing checklist',body:packing})]));
  const clock=f.service as unknown as {now:()=>string;defaultTimeZone:()=>string};
  const now='2027-01-02T03:00:00Z';
  t.mock.method(clock,'now',()=>now);
  t.mock.method(clock,'defaultTimeZone',()=>'UTC');
  const daysAgo=39+Math.max(0,Math.floor((Date.now()-Date.parse(now))/86_400_000));
  await f.review(daysAgo,quote,context=>{
   assert.ok(context.cards.some(item=>item.id===prior&&item.state==='open'));
   return {...answer(),recordingItems:[{action:'new',kind:'plan',title:'Check the shelves',body:'Check the shelves',dueText,evidence:evidence(context,quote)}]};
  });
  const goals=await f.node.featureServices.assistantGoals.view({group:'matter',scope:all});
  const items=goals.groups.flatMap(group=>group.recordingItems??[]);
  assert.equal(items.length,1);
  const [item]=items;
  assert.equal(item.kind,'plan');
  assert.match(item.title,/check the shelves/i);
  assert.match(item.body,/check the shelves/i);
  assert.equal(item.dueText,expectedDueText);
  if(!expectedDueText)assert.doesNotMatch(item.title+' '+item.body,/2027-01-02|01:00/);
  const cards=f.node.featureServices.assistantCards,saved=await cards.get(item.id,all);
  assert.ok(!saved.evidenceDependencies.ids.includes((await cards.get(prior,all)).evidence[0].id));
  assert.deepEqual(saved.evidence.map(({id,offset,quote})=>({id,offset,quote})),[evidence(f.seen.at(-1)!,quote)]);
 });
}

test('parity4 | an independent historical plan keeps its untimed clause and original citation in Goals',async t=>{
 const f=await automaticRecordings(t),today=new Date().toISOString().slice(0,10);
 const clock=f.service as unknown as {now:()=>string;defaultTimeZone:()=>string};
 t.mock.method(clock,'now',()=>today+'T03:00:00.000Z');
 t.mock.method(clock,'defaultTimeZone',()=>'UTC');
 const packing='We need a packing checklist.';
 const [prior]=await f.review(1,packing,context=>answer([card(evidence(context,packing),{title:'Draft a packing checklist',body:packing})]));
 const dueText=today+'T09:00:00.000+08:00',quote=`I will check the shelves by ${dueText}.`;
 await f.review(39,quote,context=>{
  assert.ok(context.cards.some(item=>item.id===prior&&item.state==='open'));
  return {...answer(),recordingItems:[{action:'new',kind:'plan',title:'Check the shelves',body:'Check the shelves',dueText,evidence:evidence(context,quote)}]};
 });
 const goals=await f.node.featureServices.assistantGoals.view({group:'matter',scope:all});
 const items=goals.groups.flatMap(group=>group.recordingItems??[]);
 assert.equal(items.length,1);
 const [item]=items;
 assert.equal(item.kind,'plan');assert.equal(item.dueText,undefined);
 assert.match(item.body,/check the shelves/i);
 assert.doesNotMatch(item.title+' '+item.body,/\d{4}-|09:00/);
 const cards=f.node.featureServices.assistantCards,saved=await cards.get(item.id,all);
 assert.ok(!saved.evidenceDependencies.ids.includes((await cards.get(prior,all)).evidence[0].id));
 const [span]=saved.evidence;
 assert.deepEqual({id:span.id,offset:span.offset,quote:span.quote},evidence(f.seen.at(-1)!,quote));
});

test('assistant-card-output accepts optional exact quote on workEvidenceIndex, expands invalid_union errors, and logs structured diagnostics',async t=>{
 const {assistantActivityEvidenceRef,assistantOriginalQuote,assistantWorkEvidenceRef,resolveAssistantWorkEvidence,withAssistantCardOutput}=await import('../src/assistant-card-output.js');
 const {z}=await import('zod');
 const {ServerDiagnostics}=await import('../src/diagnostics.js');
 const workId=randomUUID();
 const workEntries=[{id:workId,offset:10,quote:'Recorded: 2026-12-03T17:59:33.171Z shipped file-thumbnails fix'}];
 const parsedRef=assistantWorkEvidenceRef.parse({workEvidenceIndex:0,quote:'shipped file-thumbnails fix'});
 assert.deepEqual(resolveAssistantWorkEvidence(parsedRef,workEntries),{id:workId,offset:45,quote:'shipped file-thumbnails fix'});
 assert.deepEqual(resolveAssistantWorkEvidence(assistantWorkEvidenceRef.parse({workEvidenceIndex:0}),workEntries),workEntries[0]);
 assert.equal(resolveAssistantWorkEvidence(assistantWorkEvidenceRef.parse({workEvidenceIndex:0,quote:'not inside span'}),workEntries),undefined);

 const unionSchema=z.object({
  activities:z.array(z.object({
   evidence:z.array(z.union([assistantOriginalQuote.partial({offset:true}),assistantWorkEvidenceRef,assistantActivityEvidenceRef])).min(1),
  }).strict()),
 }).strict();
 const failures:unknown[]=[];
 const dir=mkdtempSync(join(tmpdir(),'mote-followup-diag-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const diagnostics=new ServerDiagnostics({directory:dir,level:'warn'});
 await diagnostics.init();
 t.after(()=>diagnostics.close());
 const query=withAssistantCardOutput({question:'Generated check'},unionSchema,'Format.',undefined,failure=>{
  failures.push(failure);
  diagnostics.record('agent.output_validation_failed',{
   runId:failure.runId,validationPhase:'followup',validationCode:failure.code,
   ...(failure.fieldPath?{fieldPath:failure.fieldPath}:{}),
   ...(failure.problem?{problem:failure.problem}:{}),
  },'warn');
 });
 const runId=randomUUID();
 const issue=await query.validateOutput?.({
  answer:JSON.stringify({activities:[{evidence:[{workEvidenceIndex:0,citationIds:['ignored'],PRIVATE_SECRET_KEY:'PRIVATE_SECRET_VALUE'}]}]}),
  citations:[],trace:[],runId,
 } as never);
 assert.ok(issue);
 assert.match(issue.feedback,/unrecognized_keys: citationIds/);
 assert.doesNotMatch(issue.feedback,/PRIVATE_SECRET_KEY/);
 assert.doesNotMatch(issue.feedback,/PRIVATE_SECRET_VALUE/);
 assert.deepEqual(failures,[{runId,code:'assistant_output_schema',fieldPath:'activities[0].evidence[0]',problem:'unrecognized_keys'}]);
 await diagnostics.flush();
 const recorded=diagnostics.events().items.find(item=>item.event==='agent.output_validation_failed');
 assert.ok(recorded);
 assert.equal(recorded.validationPhase,'followup');
 assert.equal(recorded.validationCode,'assistant_output_schema');
 assert.equal(recorded.fieldPath,'activities[0].evidence[0]');
 assert.equal(recorded.problem,'unrecognized_keys');
 assert.doesNotMatch(JSON.stringify(recorded),/PRIVATE_SECRET/);
});

test('assistant-card-output strips markdown fences and resolves unique verbatim offsets while rejecting ambiguous and coding-request mismatches',async()=>{
 const {assistantCardQuoteIssue,assistantExactOriginalQuote,assistantOriginalQuote,containsAssistantQuote,containsExactAssistantQuote,readAssistantCardOutput,resolveAssistantOriginalQuote,withAssistantCardOutput}=await import('../src/assistant-card-output.js');
 const {z}=await import('zod');
 const id=randomUUID();
 const originals=[{id,offset:100,quote:'prefix exact verbatim target suffix repeated_phrase middle repeated_phrase end'}];
 assert.deepEqual(resolveAssistantOriginalQuote(originals,{id,offset:0,quote:'exact verbatim target'}),{id,offset:107,quote:'exact verbatim target'});
 assert.deepEqual(resolveAssistantOriginalQuote(originals,{id,quote:'exact verbatim target'}),{id,offset:107,quote:'exact verbatim target'});
 // Ambiguous repeated substring without exact offset must NOT rebind to first match.
 assert.equal(resolveAssistantOriginalQuote(originals,{id,offset:0,quote:'repeated_phrase'}),undefined);
 assert.equal(resolveAssistantOriginalQuote(originals,{id,offset:136,quote:'repeated_phrase'})?.offset,136);
 assert.equal(resolveAssistantOriginalQuote(originals,{id,offset:159,quote:'repeated_phrase'})?.offset,159);
 assert.equal(resolveAssistantOriginalQuote(originals,{id,offset:0,quote:'forged quote'}),undefined);
 assert.equal(containsAssistantQuote(originals,{id,offset:0,quote:'exact verbatim target'}),true);
 assert.equal(containsAssistantQuote(originals,{id,offset:0,quote:'forged quote'}),false);
 assert.equal(containsExactAssistantQuote(originals,{id,offset:107,quote:'exact verbatim target'}),true);
 assert.equal(containsExactAssistantQuote(originals,{id,offset:0,quote:'exact verbatim target'}),false);
 // General card quotes allow omitting offset (resolved by host) and strip harmless extra keys; codingNextStep.request still requires exact offset.
 assert.deepEqual(assistantOriginalQuote.parse({id,quote:'exact verbatim target',notes:'harmless'}),{id,quote:'exact verbatim target'});
 assert.throws(()=>assistantExactOriginalQuote.parse({id,quote:'missing offset'}));
 // Host-owned authority keys remain forbidden across assistant outputs even when harmless keys are stripped.
 const tolerantSchema=z.object({reason:z.string()});
 assert.deepEqual(readAssistantCardOutput(tolerantSchema,JSON.stringify({reason:'ok',confidence:0.9})),{reason:'ok'});
 assert.throws(()=>readAssistantCardOutput(tolerantSchema,JSON.stringify({reason:'forged',citationIds:[id]})));
 assert.throws(()=>readAssistantCardOutput(tolerantSchema,JSON.stringify({reason:'forged',scopeRefs:['repo:x']})));

 // codingNextStep.request requires strict exact offset and never uses fallback repair.
 const badCodingCard={
  action:'new' as const,cardId:null,relatedCardIds:[],title:'Coding',body:'Body',reason:'Reason',matterId:null,
  evidence:[{id,offset:107,quote:'exact verbatim target'}],
  codingNextStep:{kind:'prepare' as const,whyNow:'Now',goal:'Do it',request:{id,offset:0,quote:'exact verbatim target'}},
 };
 assert.ok(assistantCardQuoteIssue([badCodingCard],originals));
 const goodCodingCard={...badCodingCard,codingNextStep:{...badCodingCard.codingNextStep,request:{id,offset:107,quote:'exact verbatim target'}}};
 assert.equal(assistantCardQuoteIssue([goodCodingCard],originals),undefined);

 const schema=z.object({reason:z.string()}).strict();
 const fenced='```json\n{"reason":"fenced ok"}\n```';
 assert.deepEqual(readAssistantCardOutput(schema,fenced),{reason:'fenced ok'});
 const query=withAssistantCardOutput({question:'Generated check'},schema,'Format.');
 assert.equal(await query.validateOutput?.({answer:fenced,citations:[],trace:[],runId:randomUUID()} as never),undefined);
});

test('follow-up resolves retrieved tail quotes while rejecting unretrieved ones, validates commitment identity/rules in repair, tolerates mirrored recordingItem keys, and passes feed labels',async t=>{
 const f=await fixture(t);
 // The queued responses belong to the manual reviews, even if organizing crosses the settle window.
 t.mock.method(f.service,'tick',async()=>{});
 const tailNeedle='TAIL_VERBATIM_OUTCOME_SENTENCE';
 const longNote=await f.add('Header context. '+'甲'.repeat(5000)+' '+tailNeedle+' ending.');
 const tailOffset=longNote.text.indexOf(tailNeedle);
 assert.ok(tailOffset>4200,'tail needle lies past the initial 4200-char inline excerpt');
 const tailReadRange={id:longNote.id,offset:tailOffset-20,length:tailNeedle.length+40};

 // 1. Non-recording activity & card can cite a retrieved tail verbatim substring (delivered via evidenceReadRanges) even with an off-by-N offset.
 let capturedValidate:QueryInput['validateOutput'];
 const first=await f.run([longNote.material.ref],(context,input)=>{
  capturedValidate=input.validateOutput;
  assert.ok(!context.originals.some(o=>o.quote.includes(tailNeedle)),'tail needle is not in the initial inline excerpt');
  return {
   __readRanges:[tailReadRange],
   payload:{
    reason:'Tail quote test',
    cards:[card({id:longNote.id,offset:0,quote:tailNeedle},{title:'Tail card'})],
    commitments:[],
    activities:[{
     cardId:null,update:'milestone',matterId:null,
     title:'Project workstream milestone',body:'Detailed body.',
     feed:{category:'工作',subject:'Mote',action:'上线',gist:'完成主线发布'},
     evidence:[{id:longNote.id,offset:0,quote:tailNeedle}],
    }],
   },
  };
 });
 assert.equal(first.cardIds.length,2);
 const publishedCard=await f.node.featureServices.assistantCards.get(first.cardIds[0],all);
 const publishedActivity=await f.node.featureServices.assistantCards.get(first.cardIds[1],all);
 assert.equal(publishedCard.evidence[0].offset,tailOffset);
 assert.equal(publishedActivity.evidence[0].offset,tailOffset);
 assert.equal(publishedActivity.category,'工作');
 assert.equal(publishedActivity.subject,'Mote');

 // 2. validateOutput rejects unretrieved tail quotes, forged quotes, and invalid commitment kind/id/status combinations inside the turn.
 assert.ok(capturedValidate);
 const unretrievedTail=await capturedValidate!({
  answer:JSON.stringify({reason:'unretrieved',cards:[card({id:longNote.id,offset:tailOffset,quote:tailNeedle})],commitments:[]}),
  citations:[],trace:[],runId:randomUUID(),
 } as never);
 assert.ok(unretrievedTail&&/outside its supplied original/.test(unretrievedTail.feedback),'unretrieved tail quote without evidenceReadRanges must fail');

 const badCommitment=await capturedValidate!({
  answer:JSON.stringify({reason:'bad commitment',cards:[],commitments:[{
   commitmentId:null,kind:'commitment',occurredAt:null,summary:'Already done',
   changes:{title:'Done thing',status:'completed'},
   evidence:[{id:longNote.id,offset:0,quote:tailNeedle}],
  }]}),citations:[],trace:[],runId:randomUUID(),evidenceReadRanges:[tailReadRange],
 } as never);
 assert.ok(badCommitment&&/pending_confirmation/.test(badCommitment.feedback),`Expected repair hint for completed new commitment: ${JSON.stringify(badCommitment)}`);

 const badNewProgress=await capturedValidate!({
  answer:JSON.stringify({reason:'new progress without id',cards:[],commitments:[{
   commitmentId:null,kind:'progress',occurredAt:null,summary:'Progress on missing commitment',
   changes:{status:'confirmed'},
   evidence:[{id:longNote.id,offset:0,quote:tailNeedle}],
  }]}),citations:[],trace:[],runId:randomUUID(),evidenceReadRanges:[tailReadRange],
 } as never);
 assert.ok(badNewProgress&&/must use kind "commitment"/.test(badNewProgress.feedback));

 const badReminder=await capturedValidate!({
  answer:JSON.stringify({reason:'bad reminder',cards:[],commitments:[{
   commitmentId:null,kind:'reminder',occurredAt:null,summary:'Reminder',
   changes:{title:'Not allowed on reminder'},
   evidence:[{id:longNote.id,offset:0,quote:tailNeedle}],
  }]}),citations:[],trace:[],runId:randomUUID(),evidenceReadRanges:[tailReadRange],
 } as never);
 assert.ok(badReminder&&/must use kind "commitment"/.test(badReminder.feedback));

 const forgedTail=await capturedValidate!({
  answer:JSON.stringify({reason:'forged',cards:[card({id:longNote.id,offset:0,quote:'FABRICATED_TAIL_QUOTE'})],commitments:[]}),
  citations:[],trace:[],runId:randomUUID(),evidenceReadRanges:[tailReadRange],
 } as never);
 assert.ok(forgedTail&&/outside its supplied original/.test(forgedTail.feedback));

 // 3. Subsequent review sees existing card's feed category & subject in model context.
 const secondNote=await f.add('Follow-up progress note.');
 await f.run([secondNote.material.ref],context=>{
  const offered=context.cards.find(c=>c.id===publishedActivity.id);
  assert.deepEqual(offered?.feed,{category:'工作',subject:'Mote'});
  return answer();
 });

 // 4. Recording item update tolerates read-only mirrored fields (kind/title/body/matterId/evidence/reason) and new allows cardId:null.
 const recSource='generated-rec-tolerant';
 await f.node.sources.register({id:recSource,name:'Rec',kind:'feishu.recordings',deviceId:recSource,platform:'import',retention:'archive'});
 await f.node.sourcePipelines.configure(recSource,{settleSeconds:0});
 const addTranscript=async(externalId:string,recordedAt:string,text:string)=>{
  await f.node.files.transcriptRevision(recSource,{externalId,kind:'file',title:externalId,observedAt:'2026-10-10T12:00:00.000Z',
   document:{contentRole:'transcript',recordedAt,timeBasis:'recorded'}},text,
   {durationMs:10000,coverage:'full',engine:'generated',segments:[{startMs:0,endMs:10000,text,speaker:'Owner'}]},()=>{});
  await f.node.processing.tick();await f.node.materialOrganizer.tick(100);
  return (await f.node.materials.list({sourceId:recSource,limit:10})).items.find(m=>m.origin.externalId===externalId)!;
 };
 const rec1Mat=await addTranscript('rec-1','2026-10-05T10:00:00.000Z','Plan to sleep early tonight.');
 const createdTopic=await f.run([rec1Mat.ref],()=>({
  reason:'new plan with cardId null',cards:[],commitments:[],
  recordingItems:[{action:'new',cardId:null,kind:'plan',title:'Sleep early',body:'Go to bed earlier.',dueText:'null',caveat:'个人自述，注意观察',evidence:{evidenceIndex:0,quote:'Plan to sleep early tonight.'}}],
 }));
 assert.equal(createdTopic.cardIds.length,1);
 const topicId=createdTopic.cardIds[0];
 const openAfterCreate=(await f.node.featureServices.assistantCards.openRecordingItems({kind:'all'},20)).find(item=>item.id===topicId);
 assert.ok(openAfterCreate);
 assert.equal(openAfterCreate.dueText,undefined,'string literal "null" must not become a dueText');
 assert.equal(openAfterCreate.caveat,'个人自述，注意观察');
 assert.equal(openAfterCreate.sourceLabel,'Rec');

 const rec2Mat=await addTranscript('rec-2','2026-10-06T10:00:00.000Z','Went to bed at midnight and felt better.');
 const updatedTopic=await f.run([rec2Mat.ref],()=>({
  reason:'update with mirrored keys',cards:[],commitments:[],
  recordingItems:[{
   action:'update',cardId:topicId,kind:'plan',matterId:null,title:'Sleep early',body:'Mirrored',reason:'Mirrored',
   caveat:null,
   evidence:{evidenceIndex:0,quote:'Went to bed at midnight'},
   progress:{summary:'Slept at midnight and felt better.',evidence:{evidenceIndex:0,quote:'Went to bed at midnight'}},
  }],
 }));
 assert.deepEqual(updatedTopic.cardIds,[topicId]);
 const openAfterUpdate=(await f.node.featureServices.assistantCards.openRecordingItems({kind:'all'},20)).find(item=>item.id===topicId);
 assert.equal(openAfterUpdate?.caveat,undefined,'explicit caveat:null on update withdraws the caveat');

 const feishuSource='feishu-recordings-generated1234';
 await f.node.sources.register({id:feishuSource,name:'feishu recordings',kind:'feishu.recordings',deviceId:feishuSource,platform:'import',retention:'archive'});
 await f.node.sourcePipelines.configure(feishuSource,{settleSeconds:0});
 await f.node.files.transcriptRevision(feishuSource,{externalId:'feishu-1',kind:'file',title:'feishu-1',observedAt:'2026-10-10T12:00:00.000Z',
  document:{contentRole:'transcript',recordedAt:'2026-10-07T10:00:00.000Z',timeBasis:'recorded'}},'Finish refactor summary later.',
  {durationMs:10000,coverage:'full',engine:'generated',segments:[{startMs:0,endMs:10000,text:'Finish refactor summary later.',speaker:'Owner'}]},()=>{});
 await f.node.processing.tick();await f.node.materialOrganizer.tick(100);
 const feishuMat=(await f.node.materials.list({sourceId:feishuSource,limit:10})).items[0]!;
 const feishuTopic=await f.run([feishuMat.ref],()=>({
  reason:'feishu source label projection',cards:[],commitments:[],
  recordingItems:[{action:'new',cardId:null,kind:'plan',title:'Wrap up summary',body:'Finish refactor before summarizing.',dueText:null,caveat:'null',evidence:{evidenceIndex:0,quote:'Finish refactor summary later.'}}],
 }));
 const projectedFeishu=(await f.node.featureServices.assistantCards.openRecordingItems({kind:'all'},20)).find(item=>item.id===feishuTopic.cardIds[0]);
 assert.equal(projectedFeishu?.sourceLabel,'飞书妙记');
 assert.equal(projectedFeishu?.caveat,undefined,'string literal "null" must not become a caveat');
});

test('blocked multi-item automatic follow-up splits into single-item retries so healthy items publish',async t=>{
 const f=await fixture(t),sourceId='generated-split-retry';
 await f.node.sources.register({id:sourceId,name:'Split Retry',kind:'feishu.recordings',deviceId:sourceId,platform:'import',retention:'archive'});
 await f.node.sourcePipelines.configure(sourceId,{settleSeconds:0});
 let clock=Date.now();
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>clock;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});

 const putRec=async(externalId:string,recordedAt:string,text:string)=>{
  const ack=await f.node.files.transcriptRevision(sourceId,{externalId,kind:'file',title:externalId,observedAt:'2026-10-10T12:00:00.000Z',
   document:{contentRole:'transcript',recordedAt,timeBasis:'recorded'}},text,
   {durationMs:10000,coverage:'full',engine:'generated',segments:[{startMs:0,endMs:10000,text,speaker:'Owner'}]},()=>{});
  await f.node.processing.tick();await f.node.materialOrganizer.tick(100);
  return ack.id;
 };
 const goodId=await putRec('good-rec','2026-10-09T10:00:00.000Z','Healthy item should survive split.');
 const badId=await putRec('bad-rec','2026-10-10T10:00:00.000Z','Bad item causes host validation failure.');
 await f.node.assistantChanges.tick(100);
 clock+=60001;

 const seenBatchSizes:number[]=[];
 // First combined batch (2 items) fails host validation -> should split into single-item runs.
 f.programs.push(context=>{
  seenBatchSizes.push(context.materials.filter(m=>m.recording==='new').length);
  throw new AgentResponseError('Generated combined batch validation failure','host_validation');
 });
 // First isolated item (newest = bad-rec) still fails -> settles as blocked.
 f.programs.push(context=>{
  seenBatchSizes.push(context.materials.filter(m=>m.recording==='new').length);
  throw new AgentResponseError('Generated single item validation failure','host_validation');
 });
 // Second isolated item (good-rec) succeeds and publishes!
 f.programs.push(context=>{
  seenBatchSizes.push(context.materials.filter(m=>m.recording==='new').length);
  return {
   reason:'Healthy split item published',cards:[],commitments:[],
   activities:[{
    cardId:null,update:'milestone',matterId:null,title:'Healthy split card',body:'Published after split.',
    feed:{category:'生活',subject:'测试主题',action:'完成',gist:'拆分后健康条目正常发布'},
    evidence:[{evidenceIndex:0,quote:'Healthy item should survive split.'}],
   }],
  };
 });

 const waitActiveBatch=async()=>{
  const row=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='batch' AND state IN ('waiting','running') ORDER BY created_at DESC LIMIT 1") as {id:string}|undefined;
  if(!row)return;
  await until(async ()=>['succeeded','failed','stale','cancelled','blocked'].includes((await f.batch.progress(row.id)).task.state)||(await f.batch.progress(row.id)).items.some(i=>['failed','blocked','stale'].includes(i.state)));
 };

 paused.mock.restore();
 // Tick 1: starts 2-item batch -> fails.
 await f.service.tick(f.node.assistantChanges);
 await waitActiveBatch();
 // Simulate a restart clearing in-memory isolatedWorkIds while a fresh waiting item arrives!
 await f.service.tick(f.node.assistantChanges);
 await waitActiveBatch();
 (f.service as unknown as {isolatedWorkIds:Set<string>}).isolatedWorkIds.clear();
 // Tick 3 settles bad-rec and starts good-rec solo (durable blocked state keeps isolation!) -> Tick 4 publishes.
 for(let step=0;step<2;step++){
  await f.service.tick(f.node.assistantChanges);
  await waitActiveBatch();
 }
 assert.deepEqual(seenBatchSizes,[2,1,1],'failed 2-item batch splits into durable isolated 1-item retries');
 const feed=(await f.node.featureServices.assistantCards.page({scope:all})).items.filter(c=>c.kind==='activity');
 assert.equal(feed.length,1);
 assert.equal(feed[0].title,'Healthy split card');
 const badWork=await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [badId]) as {state:string};
 const goodWork=await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [goodId]) as {state:string};
 assert.equal(badWork.state,'blocked');
 assert.equal(goodWork.state,'succeeded');
});

test('preparation-error fallback preserves singleton isolation for remaining blocked items',async t=>{
 const f=await fixture(t),sourceId='generated-prep-fallback';
 await f.node.sources.register({id:sourceId,name:'Prep Fallback',kind:'feishu.recordings',deviceId:sourceId,platform:'import',retention:'archive'});
 await f.node.sourcePipelines.configure(sourceId,{settleSeconds:0});
 let clock=Date.now();
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>clock;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});

 const putRec=async(externalId:string,recordedAt:string,text:string)=>{
  const ack=await f.node.files.transcriptRevision(sourceId,{externalId,kind:'file',title:externalId,observedAt:'2026-10-10T12:00:00.000Z',
   document:{contentRole:'transcript',recordedAt,timeBasis:'recorded'}},text,
   {durationMs:10000,coverage:'full',engine:'generated',segments:[{startMs:0,endMs:10000,text,speaker:'Owner'}]},()=>{});
  await f.node.materialOrganizer.tick(100);
  return ack.id;
 };
 await putRec('iso-b','2026-10-08T10:00:00.000Z','Isolated item B.');
 await putRec('iso-a','2026-10-09T10:00:00.000Z','Isolated item A.');
 const prepFailId=await putRec('prep-fail','2026-10-10T10:00:00.000Z','Waiting item whose prep fails.');
 await f.node.assistantChanges.tick(100);
 clock+=60001;

 // Mark iso-a and iso-b as durable blocked unclaimed items (as left by releaseForSplit).
 const readyAll=await f.node.assistantChanges.ready();
 for(const item of readyAll)if(item.input.captureId!==prepFailId)await f.node.assistantChanges.defer(item.task.id);

 // Force consumeGroup to fail during preparation when given prepFailId, and record submitted group sizes.
 const origConsumeGroup=(f.service as unknown as {consumeGroup:(...args:unknown[])=>Promise<void>}).consumeGroup.bind(f.service);
 const attemptedSizes:number[]=[];
 t.mock.method(f.service as unknown as {consumeGroup:(...args:unknown[])=>Promise<void>},'consumeGroup',async(...args:unknown[])=>{
  const group=args[1] as {input:{captureId?:string}}[];
  attemptedSizes.push(group.length);
  if(group.some(item=>item.input.captureId===prepFailId))throw new StoreError('Generated prep failure',413);
  return origConsumeGroup(...args);
 });
 f.programs.push(()=>answer([],[],'Isolated A completed'));
 paused.mock.restore();
 await f.service.tick(f.node.assistantChanges);
 // prep-fail is tried with catalog, then without catalog, then deferred; fallback MUST try iso-a alone (1), never [iso-a, iso-b] (2).
 assert.deepEqual(attemptedSizes,[1,1,1]);
});

test('assistant followup respects the configured action, notification and explicit scope time zones',async t=>{
 const f=await fixture(t);
 const note=await f.add('Generated reminder to review sprint notes.');
 const seenZones:(string|undefined)[]=[];
 // The default action zone takes priority over notifications.
 const expectedLocal='Asia/Shanghai';
 await f.run([note.material.ref],(_context,input)=>{seenZones.push(input.timeZone);return answer([],[],'Unset local fallback check');});
 assert.deepEqual(seenZones,[expectedLocal]);

 // Explicitly configured UTC is honored even on a non-UTC host.
 let view=await f.node.app.inject({method:'GET',url:'/api/configuration',headers});
 assert.equal(view.statusCode,200,view.body);
 const actions=await f.node.app.inject({method:'PUT',url:'/api/configuration/actions',headers,payload:{revision:view.json().revision,value:{enabled:false,timeZone:'UTC'}}});
 assert.equal(actions.statusCode,200,actions.body);
 view=await f.node.app.inject({method:'GET',url:'/api/configuration',headers});
 let updated=await f.node.app.inject({method:'PUT',url:'/api/configuration/notifications',headers,payload:{revision:view.json().revision,value:{enabled:true,timeZone:'UTC',quietHours:null,minIntervalMinutes:60}}});
 assert.equal(updated.statusCode,200,updated.body);
 await f.run([note.material.ref],(_context,input)=>{seenZones.push(input.timeZone);return answer([],[],'Explicit UTC check');});
 assert.deepEqual(seenZones,[expectedLocal,'UTC']);

 // Non-UTC configured timezone is honored; explicit scope.timeZone still takes precedence.
 view=await f.node.app.inject({method:'GET',url:'/api/configuration',headers});
 updated=await f.node.app.inject({method:'PUT',url:'/api/configuration/notifications',headers,payload:{revision:view.json().revision,value:{enabled:true,timeZone:'Asia/Tokyo',quietHours:null,minIntervalMinutes:60}}});
 assert.equal(updated.statusCode,200,updated.body);
 await f.run([note.material.ref],(_context,input)=>{seenZones.push(input.timeZone);return answer([],[],'Configured Tokyo check');});
 await f.run([note.material.ref],(_context,input)=>{seenZones.push(input.timeZone);return answer([],[],'Explicit scope zone check');},{kind:'change'},{kind:'all',timeZone:'America/New_York'});
 assert.deepEqual(seenZones,[expectedLocal,'UTC','Asia/Tokyo','America/New_York']);
});

test('concurrent follow-up requests all wait for the same next read',async t=>{
 const f=await fixture(t),changes=f.node.assistantChanges;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 await f.service.tick(changes);
 const started=Promise.withResolvers<void>(),resume=Promise.withResolvers<void>();
 const again=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
 let reads=0;
 t.mock.method(changes,'selectReady',async()=>{
  if(++reads===1){started.resolve();await resume.promise;}
  else if(reads===2){again.resolve();await release.promise;}
  return [];
 });
 const first=f.service.tick(changes);
 await started.promise;
 const finished:string[]=[];
 const second=f.service.tick(changes).then(()=>finished.push('second'));
 const third=f.service.tick(changes).then(()=>finished.push('third'));
 try{
  resume.resolve();await again.promise;
  assert.deepEqual([...finished],[],'a coalesced caller cannot return while its read is still pending');
 }finally{release.resolve();await Promise.all([first,second,third]);}
 assert.equal(reads,2);
 assert.deepEqual(finished.sort(),['second','third']);
});

test('legacy multi-item blocked automatic follow-up splits once on tick and publishes healthy siblings newest-first',async t=>{
 const f=await fixture(t),sourceId='generated-legacy-blocked-split';
 await f.node.sources.register({id:sourceId,name:'Legacy Split',kind:'feishu.recordings',deviceId:sourceId,platform:'import',retention:'archive'});
 await f.node.sourcePipelines.configure(sourceId,{settleSeconds:0});
 let clock=Date.now();
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>clock;
 // Keep the modern completion wake paused until the historical state is durable.
 const admit=f.service.tick.bind(f.service);
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});

 const putRec=async(externalId:string,recordedAt:string,text:string)=>{
  const ack=await f.node.files.transcriptRevision(sourceId,{externalId,kind:'file',title:externalId,observedAt:'2026-10-10T12:00:00.000Z',
   document:{contentRole:'transcript',recordedAt,timeBasis:'recorded'}},text,
   {durationMs:10000,coverage:'full',engine:'generated',segments:[{startMs:0,endMs:10000,text,speaker:'Owner'}]},()=>{});
  await f.node.processing.tick();await f.node.materialOrganizer.tick(100);
  return ack.id;
 };
 const olderId=await putRec('legacy-older','2026-10-08T10:00:00.000Z','Older healthy recording from legacy batch.');
 const newerId=await putRec('legacy-newer','2026-10-10T10:00:00.000Z','Newer recording from legacy batch.');
 await f.node.assistantChanges.tick(100);
 clock+=60001;

 // Start a 2-item batch and simulate a pre-split legacy settled blocked state in PostgreSQL.
 const seenOrder:string[]=[];
 f.programs.push(()=>{throw new AgentResponseError('Legacy combined batch failure','host_validation');});
 await admit(f.node.assistantChanges);
 const batchRow=(await f.tasks.page()).items.find(task=>task.kind==='batch');
 assert.ok(batchRow);
 await until(async ()=>(await f.batch.progress(batchRow.id)).items.some(step=>['failed','blocked'].includes(step.state)));
 const progress=await f.batch.progress(batchRow.id);
 await f.node.executor.drain(progress.items.map(step=>step.id));
 const followupTask=(await f.tasks.page({operationId:batchRow.operationId})).items.find(task=>task.kind==='assistant.followup');
 assert.ok(followupTask);
 await f.tasks.setState(followupTask.id,followupTask.revision,'blocked');
 await f.node.assistantChanges.settle(batchRow.id,'blocked');
 assert.equal((await f.tasks.get(followupTask.id)).state,'blocked');
 paused.mock.restore();

 // Next ticks split the legacy multi-item blocked batch ONCE, then run newest-first as isolated singletons.
 f.programs.push(context=>{
  const title=context.materials.find(m=>m.recording==='new')?.origin.externalId??'';
  seenOrder.push(title);
  return {reason:'Recovered newer',cards:[],commitments:[],activities:[{cardId:null,update:'milestone',matterId:null,title:'Recovered newer',body:'Newer recovered.',feed:{category:'生活',subject:'测试',action:'记录',gist:'较新录音恢复'},evidence:[{evidenceIndex:0,quote:'Newer recording from legacy batch.'}]}]};
 });
 f.programs.push(context=>{
  const title=context.materials.find(m=>m.recording==='new')?.origin.externalId??'';
  seenOrder.push(title);
  return {reason:'Recovered older',cards:[],commitments:[],activities:[{cardId:null,update:'milestone',matterId:null,title:'Recovered older',body:'Older recovered.',feed:{category:'生活',subject:'测试',action:'记录',gist:'较早录音恢复'},evidence:[{evidenceIndex:0,quote:'Older healthy recording from legacy batch.'}]}]};
 });

 const waitBatch=async()=>{
  const row=(await f.tasks.page()).items.find(task=>task.kind==='batch'&&['waiting','running'].includes(task.state));
  if(row)await until(async ()=>['succeeded','failed','stale','cancelled','blocked'].includes((await f.batch.progress(row.id)).task.state)||(await f.batch.progress(row.id)).items.some(step=>['failed','blocked','stale'].includes(step.state)));
 };
 for(let step=0;step<4;step++){
  await f.service.tick(f.node.assistantChanges);
  await waitBatch();
 }
 assert.deepEqual(seenOrder,['legacy-newer','legacy-older']);
 assert.equal((await f.tasks.get(followupTask.id)).state,'cancelled');
 for(const id of [olderId,newerId]){
  const current=await linkedChange(f.node.store,id);
  assert.equal(current?.state,'succeeded');
 }
});

test('feed exposes followupStatus for blocked recent work and owner retry-blocked recovers stale blocked batches',async t=>{
 const f=await fixture(t),sourceId='generated-feed-retry-blocked';
 await f.node.sources.register({id:sourceId,name:'Feed Retry',kind:'feishu.recordings',deviceId:sourceId,platform:'import',retention:'archive'});
 await f.node.sourcePipelines.configure(sourceId,{settleSeconds:0});
 let clock=Date.now();
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>clock;
 const paused=t.mock.method(f.service,'tick',async()=>{});
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});

 const nowIso=new Date().toISOString();
 const ack=await f.node.files.transcriptRevision(sourceId,{externalId:'rec-retry-1',kind:'file',title:'Retry recording',observedAt:nowIso,
  document:{contentRole:'transcript',recordedAt:nowIso,timeBasis:'recorded'}},'Owner recorded a badminton recap.',
  {durationMs:10000,coverage:'full',engine:'generated',segments:[{startMs:0,endMs:10000,text:'Owner recorded a badminton recap.',speaker:'Owner'}]},()=>{});
 await f.node.processing.tick();await f.node.materialOrganizer.tick(100);
 await f.node.assistantChanges.tick(100);
 clock+=60001;

 // First attempt fails permanently -> settles as blocked single-item batch.
 f.programs.push(()=>{throw new AgentResponseError('Transient schema rejection','host_validation');});
 paused.mock.restore();
 await f.service.tick(f.node.assistantChanges);
 const firstBatch=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='batch' ORDER BY created_at DESC LIMIT 1") as {id:string};
 await until(async ()=>(await f.batch.progress(firstBatch.id)).items.some(step=>['failed','blocked'].includes(step.state)));
 await f.service.tick(f.node.assistantChanges);

 // Unrestricted feed exposes followupStatus; scoped feed omits global followupStatus.
 const feedAll=await f.node.app.inject({url:'/api/assistant-cards?scope='+encodeURIComponent(JSON.stringify({kind:'all'})),headers});
 assert.equal(feedAll.statusCode,200,feedAll.body);
 assert.deepEqual(feedAll.json().followupStatus,{pendingCount:0,blockedCount:1,canRetry:true});
 const feedScoped=await f.node.app.inject({url:'/api/assistant-cards?scope='+encodeURIComponent(JSON.stringify({kind:'all',deviceId:'other-device'})),headers});
 assert.equal(feedScoped.statusCode,200,feedScoped.body);
 assert.equal(feedScoped.json().followupStatus,undefined);

 // Collector is forbidden from triggering retry-blocked.
 const {invitation}=f.node.connections.invite({label:'Generated collector',serverUrl:'http://127.0.0.1',deviceId:sourceId},'collector');
 const collector=await f.node.connections.redeem({code:invitation.code,deviceId:sourceId,deviceName:'Generated',platform:'macos'});
 const forbidden=await f.node.app.inject({method:'POST',url:'/api/assistant/followup/retry-blocked',headers:{authorization:'Bearer '+collector.token}});
 assert.equal(forbidden.statusCode,403);

 // Publish an unrelated card so the blocked batch's frozen snapshot becomes stale!
 const unrelated=await f.add('Unrelated later note.');
 await f.node.featureServices.assistantCards.publish({
  id:randomUUID(),kind:'activity',matterId:null,version:'unrelated-v1',state:'open',
  title:'Unrelated card',body:'Changes card snapshot.',evidence:[{id:unrelated.id,offset:0,quote:unrelated.text}],
  activity:{kind:'milestone',at:at},evidenceDependencies:{version:1,complete:true,ids:[unrelated.id]},
 },undefined,all,()=>{});

 // Owner retry-blocked supersedes the stale blocked batch and publishes the recovered card.
 f.programs.push(()=>({
  reason:'Recovered after owner retry',cards:[],commitments:[],
  activities:[{cardId:null,update:'milestone',matterId:null,title:'Badminton recap',body:'Recovered via owner retry.',feed:{category:'生活',subject:'羽毛球',action:'记录',gist:'复盘羽毛球对局'},evidence:[{evidenceIndex:0,quote:'Owner recorded a badminton recap.'}]}],
 }));
 const retryRes=await f.node.app.inject({method:'POST',url:'/api/assistant/followup/retry-blocked',headers});
 assert.equal(retryRes.statusCode,200,retryRes.body);
 assert.equal(retryRes.json().retried,1);
 await until(async ()=>(await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [ack.id]))?.state==='succeeded');
 const afterFeed=await f.node.app.inject({url:'/api/assistant-cards?scope='+encodeURIComponent(JSON.stringify({kind:'all'})),headers});
 assert.equal(afterFeed.statusCode,200);
 // The blocked recording is now succeeded (blockedCount=0); only the newly added unrelated note remains pending.
 assert.deepEqual(afterFeed.json().followupStatus,{pendingCount:1,blockedCount:0,canRetry:false});
 assert.ok(afterFeed.json().items.some((card:{title:string})=>card.title==='Badminton recap'));

 // Turning automatic assistant off rejects retry-blocked with 409.
 await f.node.modelAuthorization.command({action:'off',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 const offRes=await f.node.app.inject({method:'POST',url:'/api/assistant/followup/retry-blocked',headers});
 assert.equal(offRes.statusCode,409);
});

test('unrelated concurrent memory publication does not abort an automatic change follow-up, while card conflict logs diagnostics and auto-retries cleanly',async t=>{
 const f=await fixture(t),note=await f.add('Generated follow-up note during concurrent memory write.'),other=await f.add('Generated concurrent memory source.');
 const raw:QueryResult={answer:JSON.stringify({memories:[{title:'Generated baseline memory',statement:`${note.text} [${note.id}]`,uncertainty:'Generated fixture',evidenceIds:[note.id]}]}),citations:[{id:note.id,capturedAt:at,appName:'Generated',excerpt:note.text}],trace:[],runId:randomUUID()};
 const draft=(await f.node.memories.extract(await fixtureMemoryResult(f.node.memories,raw),'generated')).items[0]!;
 await f.node.memories.publish(draft.id,draft.version);
 let now=Date.now()+60001;
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 await f.node.assistantChanges.tick(100);now+=60001;
 f.programs.push(context=>({
  ...answer([card(evidence(context,note.text),{title:'Published despite concurrent memory'})]),
  quietRefs:[other.material.ref],
 }));
 const paused=t.mock.method(f.service,'tick',async()=>{});
 paused.mock.restore();
 // Run only the initial submission, pause auto-tick before waiting on batch.
 await f.service.tick(f.node.assistantChanges);
 const pause2=t.mock.method(f.service,'tick',async()=>{});
 const followupRow=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup' AND state='waiting'") as {id:string}|undefined;
 assert.ok(followupRow);
 const followupTask=await f.tasks.get(followupRow.id);
 await f.wait(followupTask);
 pause2.mock.restore();
 // Publish 12 unrelated new memories while the follow-up was running (pushing
 // the pinned baseline memory past the top-10 page): pinned memory is intact, so
 // finish() must succeed without 409!
 for(let i=0;i<12;i++){
  const mRaw:QueryResult={answer:JSON.stringify({memories:[{title:`Generated concurrent memory ${i}`,statement:`Concurrent fact ${i}: ${other.text} [${other.id}]`,uncertainty:'Generated fixture',evidenceIds:[other.id]}]}),citations:[{id:other.id,capturedAt:at,appName:'Generated',excerpt:other.text}],trace:[],runId:randomUUID()};
  const mDraft=(await f.node.memories.extract(await fixtureMemoryResult(f.node.memories,mRaw),'generated')).items[0]!;
  await f.node.memories.publish(mDraft.id,mDraft.version);
 }
 await f.service.tick(f.node.assistantChanges);
 assert.equal((await f.tasks.get(followupTask.id)).state,'succeeded','unrelated concurrent memory writes must not abort an intact change follow-up');
 assert.ok((await f.node.featureServices.assistantCards.page({scope:all})).items.some(c=>c.title==='Published despite concurrent memory'));
 assert.equal((await linkedChange(f.node.store,other.id))?.state,'succeeded','the concurrent memory source was explicitly reviewed as quiet');

 // Now test an actual recoverable 409 conflict (cards_changed) on a single-item
 // automatic follow-up: logs exact rejectReason/rejectPhase without duplicate
 // agent.failed, auto-retries cleanly with a fresh snapshot, and succeeds.
 const note2=await f.add('Generated note encountering card conflict.','generated-card-conflict');
 const unrelated=await f.add('Generated unrelated card trigger.','generated-unrelated-card');
 await f.node.assistantChanges.tick(100);now+=60001;
 // Settle unrelated first or isolate note2 by completing unrelated.
 await f.node.store.db.run(`UPDATE task_records SET state='succeeded' WHERE id IN (SELECT task_id FROM ${assistantChangeWork} WHERE capture_id=$1)`, [unrelated.id]);
 f.programs.push(
  context=>answer([card(evidence(context,note2.text),{title:'First attempt before card conflict'})]),
  context=>answer([card(evidence(context,note2.text),{title:'Recovered after auto-retry'})]),
 );
 await f.service.tick(f.node.assistantChanges);
 const pause3=t.mock.method(f.service,'tick',async()=>{});
 const row2=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup' AND state='waiting'") as {id:string}|undefined;
 assert.ok(row2);
 const task2=await f.tasks.get(row2.id);
 await f.wait(task2);
 pause3.mock.restore();
 // Publish a new card referencing unrelated so the snapshot's card fence changes.
 await f.node.featureServices.assistantCards.publish({
  id:randomUUID(),kind:'suggestion',matterId:null,version:'concurrent-card-v1',state:'open',
  title:'Concurrent card',body:'Drifts card snapshot.',evidence:[{id:unrelated.id,offset:0,quote:unrelated.text}],
  evidenceDependencies:{version:1,complete:true,ids:[unrelated.id]},
 },undefined,all,()=>{});
 const diagnostics=t.mock.method(f.node.diagnostics,'record');
 await f.service.tick(f.node.assistantChanges);
 const failedCalls=diagnostics.mock.calls.filter(call=>call.arguments[0]==='agent.failed'&&call.arguments[1]?.jobId===task2.id);
 assert.equal(failedCalls.length,1,'consumer catch must not emit a duplicate agent.failed');
 assert.equal(failedCalls[0].arguments[1]?.rejectReason,'cards_changed');
 assert.equal(failedCalls[0].arguments[1]?.rejectPhase,'snapshot_check');
 const rejectedCall=diagnostics.mock.calls.find(call=>call.arguments[0]==='agent.followup_rejected'&&call.arguments[1]?.jobId===task2.id);
 assert.ok(rejectedCall);
 assert.equal(rejectedCall.arguments[1]?.rejectReason,'cards_changed');
 assert.equal(rejectedCall.arguments[1]?.sizes?.cardsAdded,1);
 const retryLifecycle=diagnostics.mock.calls.find(call=>call.arguments[0]==='agent.followup_lifecycle'&&call.arguments[1]?.sizes?.conflictAutoRetry===1);
 assert.ok(retryLifecycle,'recoverable 409 triggers bounded automatic retry');
 assert.doesNotMatch(JSON.stringify(rejectedCall.arguments),/Concurrent card|Generated note/,'diagnostics never contain prose');
 // The auto-retry batch is now running/waiting; wait for it to finish and complete!
 const rowRetry=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup' AND state='waiting'") as {id:string}|undefined;
 assert.ok(rowRetry,'auto-retry submitted a fresh follow-up batch');
 await f.wait(await f.tasks.get(rowRetry.id));
 await f.service.tick(f.node.assistantChanges);
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [note2.id]))?.state,'succeeded');
 assert.ok((await f.node.featureServices.assistantCards.page({scope:all})).items.some(c=>c.title==='Recovered after auto-retry'));
});

test('empty silent audio recording with zero speech spans settles directly without calling the model',async t=>{
 const f=await fixture(t),sourceId='generated-silent-call-rec';
 await f.node.sources.register({id:sourceId,name:'call_rec',kind:'local-files',deviceId:sourceId,platform:'android',retention:'archive'});
 const bytes=Buffer.from('ID3-generated-silent-mp3-fixture');
 const digest=createHash('sha256').update(bytes).digest('hex');
 const session=await f.node.files.begin({sourceId,relativePath:'silent-call-001.mp3',sha256:digest,sizeBytes:bytes.length,
  item:{externalId:'silent-call-001.mp3',revision:'v1',kind:'file',title:'silent-call-001.mp3',observedAt:at,mimeType:'audio/mpeg',layer:'original'}},()=>{});
 await f.node.files.part(session.uploadId,0,bytes,()=>{});
 const ack=await f.node.files.commit(session.uploadId,()=>{});
 // Simulate finished FunASR transcription with 0 speech segments (exact shape of silent call_rec).
 await f.node.store.db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact','transcript','1',$3,true,$4,$5)", [randomUUID(),ack.id,JSON.stringify({transcript:{durationMs:1000,coverage:'full',segments:[]},complete:true,coverage:'full'}),at,at]);
 await f.node.store.db.run("UPDATE pipeline_work_queue SET revision='succeeded' WHERE kind='file_job' AND item_id=$1", [ack.id]);
 await f.node.materialOrganizer.tick(100);
 let now=Date.now()+60001;
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 await f.node.assistantChanges.tick(100);now+=60001;
 const callsBefore=f.seen.length;
 const diagnostics=t.mock.method(f.node.diagnostics,'record');
 await f.service.tick(f.node.assistantChanges);
 assert.equal(f.seen.length,callsBefore,'empty silent audio recording must not invoke the model');
 const workRow=await f.node.store.db.get(`SELECT t.state,w.started_batch,w.needs_review FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [ack.id]) as {state:string;started_batch:string|null;needs_review:number}|undefined;
 assert.ok(workRow);
 assert.equal(workRow.state,'succeeded');
 assert.equal(workRow.started_batch,null);
 assert.equal(workRow.needs_review,0);
 assert.equal((await f.service.feedStatus()).blockedCount,0);
 assert.ok(diagnostics.mock.calls.some(call=>call.arguments[0]==='agent.followup_lifecycle'&&call.arguments[1]?.sizes?.skippedEmptyRecording===1));
});

test('single-item recoverable 409 stops auto-retrying after the cap and recovers on owner retry-blocked',async t=>{
 const f=await fixture(t),note=await f.add('Generated capped conflict note.');
 const unrelated=await f.add('Generated unrelated conflict trigger.','generated-capped-other');
 let now=Date.now()+60001;
 (f.node.assistantChanges as unknown as {now:()=>number}).now=()=>now;
 await f.node.modelAuthorization.command({action:'on',revision:(await f.node.modelAuthorization.view()).revision,operationId:randomUUID()});
 await f.node.assistantChanges.tick(100);now+=60001;
 await f.node.store.db.run(`UPDATE task_records SET state='succeeded' WHERE id IN (SELECT task_id FROM ${assistantChangeWork} WHERE capture_id=$1)`, [unrelated.id]);
 for(let i=0;i<4;i++)f.programs.push(context=>answer([card(evidence(context,note.text),{title:`Attempt ${i}`})]));
 await f.service.tick(f.node.assistantChanges);
 // Cause 3 consecutive cards_changed conflicts: attempts 1 and 2 auto-retry, attempt 3 settles to blocked.
 for(let attempt=0;attempt<3;attempt++){
  const pause=t.mock.method(f.service,'tick',async()=>{});
  const row=await f.node.store.db.get("SELECT id FROM task_records WHERE kind='assistant.followup' AND state='waiting'") as {id:string}|undefined;
  assert.ok(row,`attempt ${attempt+1} must have a waiting follow-up`);
  await f.wait(await f.tasks.get(row.id));
  // The completion callback must see committed card drift on each attempt.
  await f.node.featureServices.assistantCards.publish({
   id:randomUUID(),kind:'suggestion',matterId:null,version:`cap-drift-${attempt}`,state:'open',
   title:`Drift ${attempt}`,body:'Forces snapshot card drift.',evidence:[{id:unrelated.id,offset:0,quote:unrelated.text}],
   evidenceDependencies:{version:1,complete:true,ids:[unrelated.id]},
  },undefined,all,()=>{});
  pause.mock.restore();
  await f.service.tick(f.node.assistantChanges);
 }
 assert.equal((await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [note.id]))?.state,'blocked','after 2 automatic retries, the 3rd conflict blocks honestly');
 assert.equal((await f.service.feedStatus()).blockedCount,1);
 // Explicit owner retry clears the automatic retry cap and succeeds.
 const retryRes=await f.node.app.inject({method:'POST',url:'/api/assistant/followup/retry-blocked',headers});
 assert.equal(retryRes.statusCode,200,retryRes.body);
 assert.equal(retryRes.json().retried,1);
 await until(async ()=>(await f.node.store.db.get(`SELECT t.state FROM ${assistantChangeWork} w JOIN task_records t ON t.id=w.task_id WHERE w.capture_id=$1`, [note.id]))?.state==='succeeded');
 assert.equal((await f.service.feedStatus()).blockedCount,0);
});

test('generic activity updates retain event time and read headline and deduplicate both paths',async t=>{
 const f=await fixture(t),cards=f.node.featureServices.assistantCards;
 const first=await f.add('Generated project kickoff.'),next=await f.add('Generated supporting diagram.');
 const activity=(proof:ReturnType<typeof evidence>,cardId:string|null)=>({
  cardId,title:'Generated kickoff',body:'Generated project started.',evidence:[proof],update:'milestone',
 });
 const {cardIds:[id]}=await f.run([first.material.ref],context=>({...answer(),activities:[activity(evidence(context,first.text),null)]}));
 const head=await cards.feedback(id,{action:'read',expectedRevision:1},all);
 const generic=(context:Context)=>card(evidence(context,next.text),{
  action:'update',cardId:id,relatedCardIds:[id],title:'Generated alternate headline',reminderReason:'Generated noisy reminder',
 });
 await f.run([next.material.ref],context=>answer([generic(context)]));
 const updated=await cards.get(id,all),history=(await cards.history(id,{scope:all})).items;
 assert.equal(updated.revision,2);
 assert.deepEqual([updated.version,updated.title,updated.readAt,updated.activity],[head.version,head.title,head.readAt,head.activity]);
 assert.deepEqual(history[0].activity,{kind:'detail',at});
 assert.equal(history[0].reminderReason,undefined);
 assert.equal(history[0].body,'The generated plan needs an owner.');
 await f.run([next.material.ref],context=>answer([generic(context)]));
 await f.run([next.material.ref],context=>({...answer([generic(context)]),activities:[activity(evidence(context,next.text),id)]}));
 assert.equal((await cards.history(id,{scope:all})).items.length,2);
 assert.equal((await cards.get(id,all)).readAt,head.readAt);
});

test('mobile Material citations drop duration-only proposals while retaining a grounded browsing row',async t=>{
 const f=await fixture(t),cards=f.node.featureServices.assistantCards,appName='Fixture reader';
 const base={deviceId:'generated-handset',deviceName:'Generated',platform:'android',appName,appId:'test.reader',capturedAt:at};
 const idle=randomUUID(),post=randomUUID(),text='Generated article on river habitats';
 await f.node.store.ingest({...base,id:idle,source:'activity',durationMs:4000,privacy:{collection:'activity'}});
 await f.node.store.ingest({...base,id:post,source:'screen',durationMs:0,ocrText:text,ocr:{status:'completed'}});
 await f.node.materialOrganizer.tick(100);
 const refs=await Promise.all(['mote.state-series','mote.capture-event'].map(async kind=>(await f.node.materials.list({kind})).items[0]!.ref));
 const result=await f.run(refs,(context,input)=>{
  assert.match(input.question,/Mobile captures/);
  const duration=evidence(context,'durationMs'),article=evidence(context,text);
  return {...answer([card(duration)]),activities:[
   {title:'Generated switch',body:'Generated foreground snapshot.',evidence:[duration]},
   {title:'Generated river reading',body:'An article about habitats.',evidence:[article]},
  ]};
 });
 assert.equal(result.cardIds.length,1);
 const saved=await cards.get(result.cardIds[0],all);
 assert.equal(saved.title,'Generated river reading');
 assert.equal(saved.track,'browsing');
 assert.equal(saved.sourceApp,appName);
 assert.deepEqual(await cards.ideaCandidates(all,Date.now()),[]);
 assert.equal((await f.node.store.evidence([idle,post])).length,2);
});
