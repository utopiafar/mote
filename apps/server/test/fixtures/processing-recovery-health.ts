import {createTestScope} from './plugin-scope.js';
import assert from 'node:assert/strict';
import {EvidenceStore as Store} from '../../src/evidence-store.js';
import {SourceStore} from '../../src/sources.js';
import {MaterialStore,materialId} from '../../src/materials.js';
import {ProcessingRuntime} from '../../src/processing-runtime.js';
import {buildApp} from '../../src/app.js';
import type {ConfigurationPlatformOptions} from '../../src/config.js';

// Only the parent-created temporary profile is used. No models or devices.
const directory=process.argv[2],sourceId='generated-recovery',total=64;
const store=await Store.open(directory,{databaseUrl:''}),sources=new SourceStore(store),materials=new MaterialStore(store);
const owner=createTestScope();
const runtime=new ProcessingRuntime(store,[],{},Date.now,undefined,materials,owner.scope);
const ids:string[]=[],jobs:string[]=[];
const material=materialId(sourceId,'generated-group');
try{
  await sources.register({id:sourceId,name:'Generated recovery',kind:'custom',deviceId:'generated-device',platform:'import',retention:'archive'});
  const result=await sources.upsertBatch(sourceId,Array.from({length:100},(_,n)=>({externalId:'generated-'+n,revision:'1',observedAt:'2026-10-01T00:00:00.000Z',title:'Generated '+n,text:'Generated evidence '+n,kind:'message',layer:'original'})));
  ids.push(...result.receipts.map(row=>row.id));
  await materials.publish({id:material,kind:'fixture.generated',schemaVersion:1,title:'Generated group',origin:{sourceId,externalId:'generated-group'},
    members:ids.map(id=>({id,kind:'capture',ref:'capture:'+id})),blocks:ids.map((id,n)=>({id,kind:'text',format:'plain',text:'Generated evidence '+n,memberIds:[id]})),
    coverage:{state:'complete'},fidelity:{state:'lossless'},retention:{original:'retained',policy:'keep'}});
  runtime.registry.register({id:'fixture.retired',version:'1',lane:'semantic',async process(){assert.fail('An unavailable processor must never execute');}});
  for(let n=0;n<total;n++)jobs.push((await runtime.enqueue([{name:'recover',processor:'fixture.retired',inputs:ids,config:{n}}])).recover);
  // Persist a not-yet-due backlog so the parent can first verify the real HTTP
  // listener, then make it due at a controlled recovery boundary after reopen.
  await store.db.run("UPDATE jobs SET available_at=$1 WHERE kind='context-dag.semantic'", [Date.now()+60000]);
}finally{await runtime.close();await owner.close();await store.close();}

const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'synthetic-recovery-owner-token-only',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1e6},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',provider:'custom',protocol:'openai-completions' as const,apiKey:'',allowUnauthenticatedLocal:false,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
const node=await buildApp(config,{backgroundWorker:false});
const rows=()=>Promise.all(jobs.map(async id=>{
  const step=await node.executor.get(id);
  const lease=await node.store.db.get<{fence:string|null;leaseUntil:number;createdAt:number;recoveryDeadline:number}>(
    'SELECT fence,lease_until AS "leaseUntil",created_at AS "createdAt",recovery_deadline AS "recoveryDeadline" FROM jobs WHERE id=$1',[id]);
  assert.ok(step);assert.ok(lease);
  return {...step,...lease};
}));
const evidence=async ()=>await node.store.evidence(ids);
const materialSnapshot=async ()=>{
  const value=(await node.materials.get(material))!;
  return {ref:value.ref,sequence:value.sequence,createdAt:value.createdAt,updatedAt:value.updatedAt,coverage:value.coverage,
    context:value.attributionContext,members:await node.materials.members(material,{limit:200}),text:(await node.materials.read(material,{length:12000})).text};
};
try{
  await node.app.listen({host:'127.0.0.1',port:0});
  const address=node.app.server.address() as {port:number};
  process.send!({type:'ready',port:address.port});
  await new Promise<void>(resolve=>process.once('message',()=>resolve()));
  const originals=await evidence(),published=await materialSnapshot(),queued=await rows();
  assert.ok(queued.every(row=>row.state==='waiting'&&row.attempts===0));
  await node.store.db.run("UPDATE jobs SET available_at=0 WHERE kind='context-dag.semantic'");
  process.send!({type:'recovering'});
  let timerDuring:number|undefined,transactionDuring:boolean|undefined;
  // The first timer can fire before PostgreSQL commits even one step.
  // Require a timer during the partially committed backlog, outside any
  // inherited transaction. Wait for the probe before closing its pool.
  let finished=false;
  const probe=(async()=>{
    while(!finished){
      await new Promise<void>(resolve=>setTimeout(resolve,0));
      if(finished)return;
      transactionDuring=node.store.db.inTransaction;
      timerDuring=Number((await node.store.db.get("SELECT count(*) AS n FROM jobs WHERE id=ANY($1) AND state='blocked'",[jobs]))!.n);
      if(timerDuring>0)return;
    }
  })();
  const began=performance.now();
  try{await node.workflows.tick();}finally{finished=true;await probe;}
  const completed=await rows();
  for(const [index,row] of completed.entries()){
    assert.equal(row.state,'blocked');assert.equal(row.error,'processor_version_unavailable');assert.equal(row.attempts,0);
    assert.equal(row.fence,null);assert.equal(row.leaseUntil,0);assert.equal(row.availableAt,0);
    assert.deepEqual(row.input,queued[index].input);assert.equal(row.operationId,queued[index].operationId);
    assert.equal(row.createdAt,queued[index].createdAt);assert.equal(row.recoveryDeadline,queued[index].recoveryDeadline);
  }
  const projected=(await node.workflows.view()).jobs;
  assert.equal(projected.length,total);
  for(const job of projected){
    assert.equal(job.state,'blocked');assert.equal(job.reason,'processor_version_unavailable');
    assert.equal(job.attempts,0);assert.equal(job.availableAt,0);assert.deepEqual(job.outputs,[]);
  }
  assert.deepEqual(await evidence(),originals,'recovery must preserve original content, provenance and timestamps');
  assert.deepEqual(await materialSnapshot(),published,'recovery must preserve material content, members, context and revision metadata');
  process.send!({type:'done',durationMs:performance.now()-began,timerDuring,transactionDuring,total:completed.length});
}finally{await node.app.close();}
process.disconnect();
