import {rejectSqliteWrites} from './fixtures/sqlite-writer.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {parameterSchemaSpecToJsonSchema} from '@deepseek-ai/dsh-tools';
import {AgentYieldError,ContextToolError,HOST_DELEGATION_CONTROL_DEFINITIONS} from '@mote/agent';
import {startBridge} from '../../../packages/agent/dist/bridge.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ExecutionEngine,ExecutionFailure} from '../src/execution-engine.js';
import {registerQueryDelegation} from '../src/agent-delegation-plugin.js';
import {DelegationRuntime,type DelegationCoordinatorContext} from '../src/delegation-runtime.js';

function fixture(t:any,concurrency=2,options:ConstructorParameters<typeof Store>[1]={}){const directory=mkdtempSync(join(tmpdir(),'mote-delegation-')),store=new Store(directory,options),engine=new ExecutionEngine(store),runtime=new DelegationRuntime(store,engine,{concurrency:()=>concurrency,autoPump:false});t.after(async()=>{await runtime.close();await engine.close();store.close();rmSync(directory,{recursive:true,force:true});});return {store,engine,runtime};}
const proposal=(id:string,capabilityId='fixture',extra:Record<string,unknown>={})=>({id,capabilityId,title:'Generated branch '+id,goal:'Inspect generated evidence',input:{id},...extra});
async function settle(runtime:DelegationRuntime,id:string){for(let i=0;i<50;i++){await runtime.tick();const work=runtime.get(id);if(['succeeded','failed','cancelled','stale'].includes(work.status))return work;await new Promise(resolve=>setImmediate(resolve));}throw Error('Generated work did not settle');}

test('declared bounds compile and invalid arguments survive the real HTTP bridge with corrective errors',async t=>{
 const {runtime}=fixture(t);let release!:()=>void;const held=new Promise<void>(resolve=>release=resolve);
 runtime.register({id:'fixture',version:'1',description:'Generated fixture',execute:async()=>({value:'ok'})});
 runtime.registerCoordinator({id:'generated.plan',execute:async()=>{await held;return null;}});
 runtime.start({id:'argument-plan',profileId:'generated.plan',goal:'Generated',input:{},allowedCapabilities:['fixture']});
 const controls=runtime.controlChannel('argument-plan');
 try{
  for(const definition of HOST_DELEGATION_CONTROL_DEFINITIONS)assert.doesNotThrow(()=>parameterSchemaSpecToJsonSchema(definition.fields as any));
  assert.match(HOST_DELEGATION_CONTROL_DEFINITIONS.find(tool=>tool.name==='delegation_submit')!.description,/1–8/);
  const bridge=await startBridge({search:async()=>[],timeline:async()=>({items:[],nextCursor:null}),evidence:async()=>[],activity:async()=>({}),devices:async()=>[]},{question:'Generated input',hostRetrieval:'none',hostControlChannel:controls},24);t.after(()=>bridge.close());
  const call=async(tool:string,body:unknown)=>{const response=await fetch(bridge.url+'/'+tool,{method:'POST',headers:{Authorization:'Bearer '+bridge.token,'Content-Type':'application/json'},body:JSON.stringify(body)});return {status:response.status,body:await response.json() as any};};
  for(const [tool,body,message] of [['delegation_submit',{units:Array.from({length:25},(_,i)=>proposal('p'+i))},/1–8/],['delegation_results',{limit:100},/1–30/],['delegation_submit',{units:[{id:'missing',capabilityId:'fixture',title:'Generated',input:{}}]},/goal/]] as const){
   const response=await call(tool,body);assert.equal(response.status,400);assert.equal(response.body.toolError.code,'invalid_delegation_arguments');assert.equal(response.body.toolError.recovery,'correct_arguments');assert.match(response.body.toolError.message,message);
  }
  assert.equal((await call('delegation_submit',{units:[proposal('one')]})).status,200);assert.equal((await call('delegation_results',{limit:30})).status,200);
 }finally{release();await settle(runtime,'argument-plan');}
});

test('coordinator submits a batch immediately, releases its only slot, and resumes from private artifacts',async t=>{
 const {runtime}=fixture(t,1),order:string[]=[],committed:unknown[]=[];
 runtime.register({id:'fixture',version:'1',description:'Generated fixture',execute:async unit=>{order.push(unit.id);return {value:{read:unit.input.id},summary:'Generated result'};}});
 runtime.registerCoordinator({id:'coordinator',execute:async({work,controls})=>{
  order.push('coordinator:'+work.revision);
  if(!work.units.length){const receipt=await controls.execute('delegation_submit',{units:[proposal('a'),proposal('b')]});assert.equal((receipt.data as {units:unknown[]}).units.length,2);assert.deepEqual(order,['coordinator:1']);await controls.execute('delegation_yield',{mode:'all'});throw new AgentYieldError();}
  assert.ok(work.units.every(unit=>unit.status==='succeeded'));
  const result=await controls.execute('delegation_read',{artifactId:work.units[0].artifactId});assert.equal(JSON.parse((result.data as {text:string}).text).read,'a');return 'Generated final answer';
 },commit:(_work,value)=>committed.push(value)});
 runtime.start({id:'fixture-work',profileId:'coordinator',goal:'Generated task',input:{},allowedCapabilities:['fixture']});
 const work=await settle(runtime,'fixture-work');assert.equal(work.status,'succeeded');assert.equal(work.revision,2);assert.deepEqual(order,['coordinator:1','fixture-work:unit:a','fixture-work:unit:b','coordinator:2']);assert.deepEqual(committed,['Generated final answer']);assert.equal(runtime.result('fixture-work'),'Generated final answer');assert.equal(runtime.artifactMetadata(work.id).length,2);
 assert.deepEqual(work.events.map(event=>event.type),['work.started','branch.started','branch.started','work.waiting','branch.completed','branch.completed','work.resumed','work.completed']);
});

test('one failed branch can retry without recreating the successful artifact',async t=>{
 const {runtime}=fixture(t),calls:Record<string,number>={};
 runtime.register({id:'fixture',version:'1',description:'Generated fixture',execute:async unit=>{const id=String(unit.input.id);calls[id]=(calls[id]??0)+1;if(id==='b'&&calls[id]===1)throw new ExecutionFailure('permanent','generated_failure');return {value:id};}});
 runtime.registerCoordinator({id:'coordinator',execute:async({work,controls})=>{
  if(!work.units.length){await controls.execute('delegation_submit',{units:[proposal('a'),proposal('b')]});await controls.execute('delegation_yield',{});throw new AgentYieldError();}
  const failed=work.units.find(unit=>unit.status==='failed');if(failed){await controls.execute('delegation_retry',{unitId:failed.id});await controls.execute('delegation_yield',{unitIds:[failed.id]});throw new AgentYieldError();}return 'Finished';
 }});
 runtime.start({id:'retry-work',profileId:'coordinator',goal:'Generated task',input:{},allowedCapabilities:['fixture']});const work=await settle(runtime,'retry-work');assert.equal(work.status,'succeeded');assert.deepEqual(calls,{a:1,b:2});assert.equal(runtime.artifactMetadata(work.id).length,2);assert.equal(work.units[1].attempts,2);
});

test('a terminal coordinator releases running child slots and retains local retry handles',async t=>{
 const {runtime,engine}=fixture(t,2),calls:Record<string,number>={};let childActive=0,aborted=false,enter!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve);
 runtime.register({id:'fixture',version:'1',description:'Generated work',execute:async(unit,{signal})=>{const id=String(unit.input.id);calls[id]=(calls[id]??0)+1;childActive++;
  try{if(id==='slow'&&calls[id]===1){enter();await new Promise<void>(resolve=>signal.addEventListener('abort',()=>{aborted=true;resolve();},{once:true}));return {value:'late generated product'};}if(id==='fast')await entered;return {value:id};}finally{childActive--;}
 }});
 runtime.registerCoordinator({id:'coordinator',execute:async({work,controls})=>{
  if(!work.units.length){await controls.execute('delegation_submit',{units:[proposal('fast'),proposal('slow')]});await controls.execute('delegation_yield',{mode:'any'});throw new AgentYieldError();}
  if(work.revision===2)throw new ExecutionFailure('permanent','generated_coordinator_failure');
  const failed=work.units.find(unit=>unit.status==='failed');if(failed){await controls.execute('delegation_retry',{unitId:failed.id});await controls.execute('delegation_yield',{unitIds:[failed.id]});throw new AgentYieldError();}return 'Recovered generated answer';
 }});
 runtime.start({id:'failed-parent-work',profileId:'coordinator',goal:'Generated task',input:{},allowedCapabilities:['fixture']});const failed=await settle(runtime,'failed-parent-work');await engine.drain(['failed-parent-work:unit:slow']);
 assert.equal(failed.status,'failed');assert.equal(aborted,true);assert.equal(childActive,0);assert.equal(runtime.unit('failed-parent-work:unit:slow').status,'failed');assert.equal(runtime.unit('failed-parent-work:unit:slow').error,'parent_failed');assert.equal(runtime.artifactMetadata(failed.id).length,1);const successfulArtifact=runtime.unit('failed-parent-work:unit:fast').artifactId;
 runtime.retry(failed.id);const recovered=await settle(runtime,failed.id);assert.equal(recovered.status,'succeeded');assert.deepEqual(calls,{fast:1,slow:2});assert.equal(runtime.unit('failed-parent-work:unit:fast').artifactId,successfulArtifact);assert.equal(runtime.artifactMetadata(failed.id).length,2);
});

test('immutable unit IDs, scope narrowing and DAG validation reject forged submissions atomically',async t=>{
 const {runtime}=fixture(t);let captured!:DelegationCoordinatorContext;let finish!:()=>void;
 runtime.register({id:'fixture',version:'1',description:'Generated fixture',execute:async()=>({value:'fixture'})});
 assert.throws(()=>runtime.register({id:'fixture',version:'1',description:'Generated duplicate',execute:async()=>({value:null})}),/Duplicate delegation capability/);
 assert.throws(()=>runtime.register({id:'delegation.second-level',version:'1',maxDepth:2,description:'Generated second level',execute:async()=>({value:null})}),/Invalid delegation capability/);
 runtime.registerCoordinator({id:'coordinator',execute:async context=>{captured=context;await new Promise<void>(resolve=>finish=resolve);return 'done';}});
 runtime.start({id:'bounded-work',profileId:'coordinator',goal:'Generated task',input:{},scope:{deviceId:'selected',after:'2026-01-02T00:00:00Z',before:'2026-02-01T00:00:00Z',evidenceIds:['authorized']},allowedCapabilities:['fixture']});await new Promise(resolve=>setImmediate(resolve));t.after(()=>finish?.());
 await assert.rejects(captured.controls.execute('delegation_submit',{units:[proposal('bad','fixture',{scope:{deviceId:'other'}})]}),/scope exceeds/);
 await assert.rejects(captured.controls.execute('delegation_submit',{units:[proposal('bad','fixture',{scope:{after:'2026-01-01T00:00:00Z'}})]}),/scope exceeds/);
 await assert.rejects(captured.controls.execute('delegation_submit',{units:[proposal('bad','fixture',{scope:{before:'2026-03-01T00:00:00Z'}})]}),/scope exceeds/);
 await assert.rejects(captured.controls.execute('delegation_submit',{units:[proposal('bad','fixture',{scope:{evidenceIds:['forged']}})]}),/evidence exceeds/);
 await assert.rejects(captured.controls.execute('delegation_submit',{units:[proposal('bad','fixture',{scope:{evidenceIds:null}})]}),/cannot remove/);
 await assert.rejects(captured.controls.execute('delegation_submit',{units:[proposal('bad','unknown-capability')]}),/allowed capabilityId/);
 await assert.rejects(captured.controls.execute('delegation_submit',{units:[proposal('a','fixture',{dependencies:['b']}),proposal('b','fixture',{dependencies:['a']})]}),/acyclic/);
 assert.equal(runtime.get('bounded-work').units.length,0);
 await captured.controls.execute('delegation_submit',{units:[proposal('a'),proposal('b','fixture',{dependencies:['a']})]});
 await captured.controls.execute('delegation_submit',{units:[proposal('a')]});assert.equal(runtime.get('bounded-work').units.length,2);
 await assert.rejects(captured.controls.execute('delegation_submit',{units:[proposal('a','fixture',{goal:'different'})]}),/another package/);
 await captured.controls.execute('delegation_cancel',{unitId:'bounded-work:unit:a'});await captured.controls.execute('delegation_cancel',{unitId:'bounded-work:unit:b'});finish();await settle(runtime,'bounded-work');
});

test('durable handles resume on a replacement harness without repeating completed child work',async t=>{
 const {store,engine,runtime}=fixture(t,1);let runs=0;
 const capability={id:'fixture',version:'1',description:'Generated fixture',execute:async()=>{runs++;return {value:'generated original result'};}};
 const profile={id:'coordinator',execute:async({work,controls}:DelegationCoordinatorContext)=>{if(!work.units.length){await controls.execute('delegation_submit',{units:[proposal('a')]});await controls.execute('delegation_yield',{});throw new AgentYieldError();}return 'resumed';}};
 runtime.register(capability);runtime.registerCoordinator(profile);runtime.start({id:'restart-work',profileId:'coordinator',goal:'Generated task',input:{},allowedCapabilities:['fixture']});await settle(runtime,'restart-work');assert.equal(runs,1);
 // Simulate a crash after the validated child commit and before the resumed fragment.
 store.db.prepare("UPDATE delegation_works SET json=json_set(json,'$.status','waiting','$.revision',2) WHERE id='restart-work'").run();
 store.db.prepare("UPDATE execution_steps SET state='waiting',available_at=0 WHERE id='restart-work:coordinator:2'").run();await runtime.close();
 const replacement=new DelegationRuntime(store,engine,{autoPump:false,concurrency:()=>1});t.after(()=>replacement.close());replacement.register(capability);replacement.registerCoordinator(profile);
 const resumed=await settle(replacement,'restart-work');assert.equal(resumed.status,'succeeded');assert.equal(runs,1);assert.equal(replacement.artifactMetadata(resumed.id).length,1);
});

test('cancellation revokes the child commit even if its model returns late',async t=>{
 const {runtime,engine}=fixture(t);let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve),held=new Promise<void>(resolve=>release=resolve);
 runtime.register({id:'fixture',version:'1',description:'Generated fixture',execute:async()=>{enter();await held;return {value:'late private result'};}});
 runtime.registerCoordinator({id:'coordinator',execute:async({controls})=>{await controls.execute('delegation_submit',{units:[proposal('a')]});await controls.execute('delegation_yield',{});throw new AgentYieldError();}});
 runtime.start({id:'cancel-work',profileId:'coordinator',goal:'Generated task',input:{},allowedCapabilities:['fixture']});await entered;runtime.cancel('cancel-work');release();await engine.drain(['cancel-work:unit:a']);assert.equal(runtime.get('cancel-work').status,'cancelled');assert.equal(runtime.artifactMetadata('cancel-work').length,0);
});

test('deleting a used original clears its products while an unrelated work keeps its receipt',async t=>{
 const {runtime,store}=fixture(t);
 runtime.registerCoordinator({id:'coordinator',execute:async()=>({answer:'Generated private result'})});
 runtime.start({id:'used-work',profileId:'coordinator',goal:'Generated private goal',input:{evidenceIds:['used-id'],conversation:{turns:[{question:'private prompt',answer:'private context'}]}},allowedCapabilities:[]});
 runtime.start({id:'other-work',profileId:'coordinator',goal:'Unrelated generated goal',input:{evidenceIds:['other-id']},allowedCapabilities:[]});await settle(runtime,'used-work');await settle(runtime,'other-work');
 store.db.prepare("INSERT INTO changes(id,operation,changed_at) VALUES(?,'delete',?)").run('used-id',new Date().toISOString());
 assert.equal(runtime.get('used-work').status,'stale');assert.equal(runtime.get('used-work').goal,'');assert.equal(runtime.get('used-work').events.length,0);assert.throws(()=>runtime.journal.payload('used-work'),/no longer available/);assert.equal(runtime.result('used-work'),undefined);assert.equal(runtime.get('other-work').status,'succeeded');assert.deepEqual(runtime.result('other-work'),{answer:'Generated private result'});
});

test('a stable work cancellation alias fences a coordinator from another database connection',async t=>{
 const {runtime,store}=fixture(t),other=new Store(store.directory),external=new ExecutionEngine(other);t.after(async()=>{await external.close();other.close();});let enter!:()=>void,release!:()=>void;const entered=new Promise<void>(resolve=>enter=resolve),held=new Promise<void>(resolve=>release=resolve);let commits=0;
 runtime.registerCoordinator({id:'coordinator',execute:async()=>{enter();await held;return 'late result';},commit:()=>{commits++;}});runtime.start({id:'alias-work',profileId:'coordinator',goal:'Generated task',input:{},allowedCapabilities:[]});await entered;
 external.cancel('alias-work');assert.equal(runtime.get('alias-work').status,'cancelled');release();await settle(runtime,'alias-work');assert.equal(commits,0);assert.equal(runtime.result('alias-work'),undefined);
});

test('formal anchor revision preserves completed delegated results while explicit erasure clears them',async t=>{
 const {runtime,store}=fixture(t);runtime.registerCoordinator({id:'coordinator',execute:async()=>({answer:'generated derived private prose'})});runtime.start({id:'anchor-work',profileId:'coordinator',goal:'Generated private anchor goal',input:{evidenceIds:['formal-anchor-id']},allowedCapabilities:[]});await settle(runtime,'anchor-work');
 store.invalidateConversationAnswers(['formal-anchor-id']);
 assert.equal(runtime.get('anchor-work').status,'succeeded');assert.deepEqual(runtime.result('anchor-work'),{answer:'generated derived private prose'});
 store.invalidateConversationAnswers(['formal-anchor-id'],true);
 assert.equal(runtime.get('anchor-work').status,'stale');assert.throws(()=>runtime.journal.payload('anchor-work'),/no longer available/);assert.equal(runtime.result('anchor-work'),undefined);
});

test('query workers receive no controls and independent scoped contexts',async t=>{
 const {runtime}=fixture(t);const seen:Parameters<Parameters<typeof registerQueryDelegation>[1]['query']>[0][]=[],answer={answer:'Generated answer',citations:[],trace:[],runId:'fixture'};
 registerQueryDelegation(runtime,{query:async input=>{seen.push(input);if(input.hostControlChannel&&seen.length===1){await input.hostControlChannel.execute('delegation_submit',{units:[{...proposal('a','context.research'),input:{question:'Generated subquestion'}}]});await input.hostControlChannel.execute('delegation_yield',{});throw new AgentYieldError();}return answer;}});
 runtime.start({id:'query-work',profileId:'query',goal:'Generated task',input:{question:'Generated question',conversation:{turns:[],omittedTurns:0},taskContext:{turns:[]}},scope:{deviceId:'selected'},allowedCapabilities:['context.research']});await settle(runtime,'query-work');assert.equal(seen.length,3);assert.equal(seen[1].hostControlChannel,undefined);assert.equal(seen[1].conversation,undefined);assert.equal(seen[1].taskContext,undefined);assert.equal(seen[1].deviceId,'selected');assert.equal(seen[1].question,'Generated subquestion');
});

test('private branch prose and replay metadata retire cleanly on conversation invalidation',async t=>{
 const {runtime,store}=fixture(t,1),secret='Generated secret for delegation';
 runtime.register({id:'fixture',version:'1',description:'Generated fixture',execute:async()=>({value:{secret},summary:secret,coverage:{note:secret}})});
 runtime.registerCoordinator({id:'coordinator',execute:async({work,controls})=>{
  if(!work.units.length){await controls.execute('delegation_submit',{units:[{...proposal('a'),title:secret,goal:secret,input:{secret}}]});await controls.execute('delegation_yield',{message:secret});throw new AgentYieldError();}
  return {secret};
 }});runtime.start({id:'encrypted-work',profileId:'coordinator',goal:secret,input:{secret},allowedCapabilities:['fixture']});await settle(runtime,'encrypted-work');
 assert.equal(runtime.get('encrypted-work').goal,secret);assert.equal(runtime.get('encrypted-work').units[0].input.secret,secret);assert.equal(runtime.artifactMetadata('encrypted-work')[0].summary,secret);
 assert.equal(runtime.result<any>('encrypted-work').secret,secret);
 store.invalidateConversationAnswers();assert.equal(runtime.get('encrypted-work').goal,'');assert.deepEqual(runtime.get('encrypted-work').units[0].input,{});assert.ok(!JSON.stringify(store.db.prepare('SELECT * FROM delegation_units').all()).includes(secret));
});

test('artifact summaries stay behind dependency validation even when no original is requested',async t=>{
 const {store,engine}=fixture(t);let permitted=true;
 const runtime=new DelegationRuntime(store,engine,{autoPump:false,validateDependencies:ids=>{assert.deepEqual(ids,['generated-original']);if(!permitted)throw Error('Generated policy revoked');}});t.after(()=>runtime.close());
 runtime.register({id:'private',version:'1',description:'Generated private data',execute:async()=>({value:{private:'Generated private body'},summary:'Generated private summary',dependencyIds:['generated-original']})});
 runtime.registerCoordinator({id:'private',execute:async({work,controls})=>{if(!work.units.length){await controls.execute('delegation_submit',{units:[proposal('a','private')]});await controls.execute('delegation_yield',{});throw new AgentYieldError();}return 'Done';}});
 runtime.start({id:'private-work',profileId:'private',goal:'Generated task',input:{},allowedCapabilities:['private']});await settle(runtime,'private-work');store.db.prepare("UPDATE delegation_works SET json=json_set(json,'$.status','waiting') WHERE id='private-work'").run();const controls=runtime.controlChannel('private-work');
 const metadata=await controls.execute('delegation_results',{});assert.ok(!JSON.stringify(metadata.data).includes('Generated private summary'));permitted=false;
 await assert.rejects(controls.execute('delegation_read',{artifactId:runtime.get('private-work').units[0].artifactId,evidenceIds:[]}),/policy revoked/);
});


test('every durable host control contract compiles for the actual SDK and Codex adapters',()=>{for(const control of HOST_DELEGATION_CONTROL_DEFINITIONS)assert.doesNotThrow(()=>parameterSchemaSpecToJsonSchema(control.fields as any),control.name);});


test('older active work settles behind more than one history page and remains addressable',async t=>{
 const {runtime,engine,store}=fixture(t);let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);
 runtime.registerCoordinator({id:'active',execute:async()=>{await gate;return 'generated complete';}});
 runtime.registerCoordinator({id:'history',execute:async()=>null});
 runtime.start({id:'older-active',profileId:'active',goal:'Generated older task',input:{},allowedCapabilities:[]});
 for(let i=0;i<105;i++){const id='generated-history-'+i;runtime.start({id,profileId:'history',goal:'Generated history',input:{},allowedCapabilities:[]});store.db.prepare("UPDATE delegation_works SET json=json_set(json,'$.status','succeeded') WHERE id=?").run(id);engine.cancel(id);}
 assert.ok(!runtime.list().some(work=>work.id==='older-active'));const first=runtime.page({limit:100}),second=runtime.page({cursor:first.nextCursor!,limit:100});assert.ok(second.items.some(work=>work.id==='older-active'));
 release();const settled=await settle(runtime,'older-active');assert.equal(settled.status,'succeeded');assert.equal(runtime.result('older-active'),'generated complete');
});

test('autoPump stays idle when no active work exists and stops automatically once admitted work settles or blocks',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-delegation-idle-pump-')),store=new Store(directory),engine=new ExecutionEngine(store),runtime=new DelegationRuntime(store,engine,{autoPump:true});
 t.after(async()=>{await runtime.close();await engine.close();store.close();rmSync(directory,{recursive:true,force:true});});
 assert.equal(runtime.pumping,false,'no idle polling timer should run without active work');
 let holdRelease!:()=>void;const held=new Promise<void>(resolve=>holdRelease=resolve);
 runtime.registerCoordinator({id:'quick',execute:async()=>'done'});
 runtime.registerCoordinator({id:'blockable',execute:async()=>{await held;return 'done';}});
 runtime.start({id:'idle-check',profileId:'quick',goal:'Generated quick work',input:{},allowedCapabilities:[]});
 assert.equal(runtime.pumping,true,'admitting work starts the reconciliation pump');
 await runtime.wait('idle-check');
 await runtime.tick();
 assert.equal(runtime.pumping,false,'settling all active work stops the polling timer');
 runtime.start({id:'blocked-check',profileId:'blockable',goal:'Generated blocked work',input:{},allowedCapabilities:[]});
 assert.equal(runtime.pumping,true);
 runtime.block('blocked-check','model_snapshot_unavailable');
 holdRelease();
 await runtime.tick();
 assert.equal(runtime.pumping,false,'blocked work must not keep the idle-stopping pump alive forever');
});

test('opening an upgraded 8-table epoch-7 vault migrates payloads, results, artifacts and events into 4 tables and zeroes dropped pages',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-delegation-upgrade-')),store=new Store(directory),db=store.db,engine=new ExecutionEngine(store);
 t.after(async()=>{await engine.close();store.close();rmSync(directory,{recursive:true,force:true});});
 db.exec(`CREATE TABLE delegation_works(id TEXT PRIMARY KEY,json TEXT NOT NULL);
  CREATE TABLE delegation_payloads(work_id TEXT PRIMARY KEY REFERENCES delegation_works(id) ON DELETE CASCADE,json TEXT NOT NULL);
  CREATE TABLE delegation_results(work_id TEXT PRIMARY KEY REFERENCES delegation_works(id) ON DELETE CASCADE,json TEXT NOT NULL);
  CREATE TABLE delegation_units(id TEXT PRIMARY KEY,work_id TEXT NOT NULL REFERENCES delegation_works(id) ON DELETE CASCADE,json TEXT NOT NULL);
  CREATE TABLE delegation_artifacts(id TEXT PRIMARY KEY,work_id TEXT NOT NULL REFERENCES delegation_works(id) ON DELETE CASCADE,unit_id TEXT NOT NULL REFERENCES delegation_units(id) ON DELETE CASCADE,json TEXT NOT NULL,metadata TEXT NOT NULL);
  CREATE TABLE delegation_events(id INTEGER PRIMARY KEY AUTOINCREMENT,work_id TEXT NOT NULL REFERENCES delegation_works(id) ON DELETE CASCADE,type TEXT NOT NULL,message TEXT,unit_id TEXT,at TEXT NOT NULL);
  CREATE TABLE delegation_dependencies(work_id TEXT NOT NULL REFERENCES delegation_works(id) ON DELETE CASCADE,evidence_id TEXT NOT NULL,PRIMARY KEY(work_id,evidence_id));`);
 const at='2026-10-01T00:00:00Z',discardedSentinel='GENERATED_DISCARDED_LEGACY_EVENT_SENTINEL_9999';
 db.prepare('INSERT INTO delegation_works VALUES(?,?)').run('w-legacy',JSON.stringify({id:'w-legacy',operationId:'w-legacy',profileId:'query',goal:'',private:JSON.stringify({goal:'Legacy goal'}),status:'succeeded',createdAt:at,updatedAt:at,revision:1,requestHash:'h',scope:{},allowedCapabilities:[],evidenceRevision:0}));
 db.prepare('INSERT INTO delegation_payloads VALUES(?,?)').run('w-legacy',JSON.stringify({question:'Legacy question'}));
 db.prepare('INSERT INTO delegation_results VALUES(?,?)').run('w-legacy',JSON.stringify({answer:'Legacy answer'}));
 db.prepare('INSERT INTO delegation_units VALUES(?,?,?)').run('w-legacy:unit:u1','w-legacy',JSON.stringify({id:'w-legacy:unit:u1',workId:'w-legacy',capabilityId:'context.research',capabilityVersion:'1',title:'',goal:'',input:{},private:JSON.stringify({title:'U1',goal:'G1',input:{q:'1'}}),scope:{},dependencies:[],stepId:'w-legacy:unit:u1',status:'succeeded',attempts:1,artifactId:'w-legacy:unit:u1:artifact'}));
 db.prepare('INSERT INTO delegation_artifacts VALUES(?,?,?,?,?)').run('w-legacy:unit:u1:artifact','w-legacy','w-legacy:unit:u1',JSON.stringify({value:{answer:'Legacy branch'}}),JSON.stringify({id:'w-legacy:unit:u1:artifact',workId:'w-legacy',unitId:'w-legacy:unit:u1',summary:'Legacy summary'}));
 // First event falls outside the retained 120-event window and must be zeroed from SQLite pages on drop.
 db.prepare('INSERT INTO delegation_events(work_id,type,message,unit_id,at) VALUES(?,?,?,?,?)').run('w-legacy','work.waiting',`json:${JSON.stringify(discardedSentinel)}`,null,at);
 for(let i=0;i<120;i++)db.prepare('INSERT INTO delegation_events(work_id,type,message,unit_id,at) VALUES(?,?,?,?,?)').run('w-legacy','work.started',`json:${JSON.stringify('Legacy event '+i)}`,null,at);
 const runtime=new DelegationRuntime(store,engine,{autoPump:false});t.after(()=>runtime.close());
 assert.equal(Number((db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}).secure_delete),0,'secure_delete is restored after migration');
 db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
 assert.equal(readFileSync(join(directory,'mote.sqlite')).includes(discardedSentinel),false,'dropped legacy table pages are zeroed on disk');
 for(const dropped of ['delegation_payloads','delegation_results','delegation_artifacts','delegation_events']){
  assert.equal(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(dropped),undefined,`${dropped} should be dropped after migration`);
 }
 const work=runtime.get('w-legacy');
 assert.equal(work.goal,'Legacy goal');
 assert.deepEqual(runtime.journal.payload('w-legacy'),{question:'Legacy question'});
 assert.deepEqual(runtime.result('w-legacy'),{answer:'Legacy answer'});
 assert.deepEqual(runtime.journal.artifact('w-legacy:unit:u1:artifact'),{value:{answer:'Legacy branch'}});
 assert.equal(runtime.artifactMetadata('w-legacy')[0].summary,'Legacy summary');
 assert.equal(work.events.length,120);
 assert.equal(work.events.at(-1)?.message,'Legacy event 119');
 assert.equal(db.prepare("SELECT value FROM settings WHERE key='backend_epoch'").get()!.value,'7');
});

test('cancellation revokes every coordinator beyond a hundred-step operation page',async t=>{
 const {runtime,engine}=fixture(t);let release!:()=>void,enter!:()=>void;const held=new Promise<void>(resolve=>release=resolve),entered=new Promise<void>(resolve=>enter=resolve);runtime.registerCoordinator({id:'held',execute:async()=>{enter();await held;return 'late';}});runtime.start({id:'many-step-work',profileId:'held',goal:'Generated task',input:{},allowedCapabilities:[]});await entered;
 engine.register({kind:'many-history',pool:'many-history',concurrency:()=>1,validate:()=>true,execute:async()=>null,commit:()=>{}});for(let i=0;i<110;i++)engine.enqueue('many-step-work','many-history',{i},{id:'many-history-'+i});
 runtime.cancel('many-step-work');assert.equal(engine.get('many-step-work:coordinator:1')?.state,'cancelled');assert.equal(engine.cancellationAliasRevoked('many-step-work'),true);assert.equal(runtime.store.db.prepare("SELECT count(*) n FROM execution_steps WHERE operation_id='many-step-work' AND state IN ('waiting','running','blocked')").get()?.n,0);release();await engine.drain(['many-step-work:coordinator:1']);assert.equal(runtime.result('many-step-work'),undefined);
});


test('private durable payload history is metered and a failed write rolls back a start',async t=>{
 const {runtime,store}=fixture(t,1,{});runtime.registerCoordinator({id:'quota',execute:async()=>null});const initial=store.logicalBytes();runtime.start({id:'quota-one',profileId:'quota',goal:'Generated task',input:{generated:'x'.repeat(24000)},allowedCapabilities:[]});assert.ok(store.logicalBytes()>=initial+24000);runtime.start({id:'quota-two',profileId:'quota',goal:'Generated task',input:{generated:'x'.repeat(24000)},allowedCapabilities:[]});const recover=rejectSqliteWrites(store,'delegation_works','UPDATE');assert.throws(()=>runtime.start({id:'quota-refused',profileId:'quota',goal:'Generated task',input:{generated:'x'.repeat(40000)},allowedCapabilities:[]}),/Generated SQLite write failure/);assert.throws(()=>runtime.get('quota-refused'),/not found/);assert.equal(store.db.prepare("SELECT count(*) n FROM delegation_works WHERE id='quota-refused'").get()?.n,0);recover();
});


test('model-facing branch retry cannot renew an exhausted automatic budget',async t=>{
 const {runtime}=fixture(t);let calls=0,retried=false;
 runtime.register({id:'fixture',version:'1',description:'Generated bounded failure',execute:async()=>{calls++;throw new ExecutionFailure('transient','provider_network',0);}});
 runtime.registerCoordinator({id:'bounded-coordinator',execute:async({work,controls})=>{
  if(!work.units.length){await controls.execute('delegation_submit',{units:[proposal('bounded')]});await controls.execute('delegation_yield',{mode:'all'});throw new AgentYieldError();}
  if(!retried){retried=true;await controls.execute('delegation_retry',{unitId:work.units[0].id});await controls.execute('delegation_yield',{mode:'all'});throw new AgentYieldError();}
  return 'The branch remains failed within its original budget';
 }});
 runtime.start({id:'bounded-work',profileId:'bounded-coordinator',goal:'Generated task',input:{},allowedCapabilities:['fixture']});const work=await settle(runtime,'bounded-work');
 assert.equal(retried,true);assert.equal(calls,3);assert.equal(work.units[0].attempts,3);assert.equal(work.units[0].status,'failed');assert.equal(runtime.artifactMetadata(work.id).length,0);
});


test('closing after work admission fences its queued engine wake before storage teardown',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-delegation-queued-close-')),store=new Store(directory),engine=new ExecutionEngine(store),runtime=new DelegationRuntime(store,engine,{autoPump:false});let ticks=0,calls=0,dbClosed=false;
 const tick=engine.tick.bind(engine);engine.tick=()=>{ticks++;return tick();};runtime.registerCoordinator({id:'generated',execute:async()=>{calls++;return null;}});
 try{
  const work=runtime.start({id:'generated-close',profileId:'generated',goal:'Generated queued work',input:{},allowedCapabilities:[]});
  assert.equal(engine.get(work.id+':coordinator:1')!.state,'waiting');assert.equal(ticks,0,'the admitted work has a queued wake before close');
  const closing=runtime.close();store.close();dbClosed=true;await closing;await engine.close();
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(ticks,0,'the closed runtime cannot wake the executor against closed storage');assert.equal(calls,0);
 }finally{await runtime.close();await engine.close();if(!dbClosed)store.close();rmSync(directory,{recursive:true,force:true});}
});

test('event-driven wait resolves immediately on work transitions and honors AbortSignal without polling',async t=>{
 const {runtime}=fixture(t);let release!:()=>void;const gate=new Promise<void>(resolve=>release=resolve);
 runtime.registerCoordinator({id:'ev',execute:async()=>{await gate;return 'done';}});
 runtime.start({id:'ev-work',profileId:'ev',goal:'Generated event wait',input:{},allowedCapabilities:[]});
 const abort=new AbortController();
 const aborted=assert.rejects(runtime.wait('ev-work',abort.signal),/aborted/i);
 abort.abort(new Error('aborted immediately'));
 await aborted;
 const waiting=runtime.wait('ev-work');
 const t0=performance.now();
 release();
 const settled=await waiting;
 assert.equal(settled.status,'succeeded');
 assert.ok(performance.now()-t0<200,'wait resolves via work notification instead of waiting for fallback polling');
});
