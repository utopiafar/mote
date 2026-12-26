import assert from 'node:assert/strict';
import {Client,Pool} from 'pg';
import {MemoryInputAdmission} from '../../src/memory-input-admission.js';
import {randomUUID} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';
import {buildApp} from '../../src/app.js';
import {materialId} from '../../src/materials.js';
import {sha256} from '../../src/evidence-store.js';
import {authorizeFixtureModels,withFixtureOwnerModelWork} from './model-authorization.js';
import {generatedMemoryOutput} from './memory-planning.js';

// The parent's private profile contains only generated originals. Exercise the
// real organizers, Memory admission, extraction/review and publication fences;
// only the external provider is replaced with generated responses.
const directory=process.argv[2],recordings=8,segmentsPerRecording=296,notes=344;
const config={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-memory-health-owner',tokenPath:'fixture'},initialDocument:{version:1 as const,revision:0,storage:{dataDir:directory,maxExportBytes:1e6},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0,memoryConcurrency:3},models:{deployment:{model:'generated',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
const dispatches:Record<string,number>={};
let followupCalls=0;
const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async input=>{
  if(input.taskContext&&'materials' in input.taskContext&&input.taskContext.materials){
    followupCalls++;
    return {answer:'{"reason":"Generated material needs no follow-up.","cards":[],"commitments":[]}',citations:[],trace:[],runId:randomUUID(),evidenceDependencies:input.contextEvidenceDependencies};
  }
  const phase=input.traceContext?.phase??'unclassified';
  dispatches[phase]=(dispatches[phase]??0)+1;
  process.send!({type:'model',dispatches,phase});await delay(100);
  return {answer:generatedMemoryOutput(input),citations:[],trace:[],runId:randomUUID()};
}}});
try{
  await node.app.listen({host:'127.0.0.1',port:0});await authorizeFixtureModels(node);
  const sourceId='generated-memory-health-source';
  await node.sources.register({id:sourceId,name:'Generated originals',kind:'custom',deviceId:'generated-device',platform:'import',retention:'archive'});
  for(let recording=0;recording<recordings;recording++){
    const segments=Array.from({length:segmentsPerRecording},(_,index)=>({startMs:index*2000,endMs:(index+1)*2000,speaker:'Generated speaker',text:`Generated recording ${recording} segment ${index} with complete original text and exact timing.`}));
    await node.files.transcriptRevision(sourceId,{externalId:'recording-'+recording,kind:'file',deleted:false,title:'Generated recording '+recording,observedAt:'2026-10-01T00:00:00.000Z',document:{recordedAt:'2026-09-30T23:00:00.000Z',contentRole:'transcript'}},
      segments.map(segment=>segment.text).join('\n'),{durationMs:segmentsPerRecording*2000,coverage:'full',engine:'generated',segments},()=>{});
  }
  for(let index=0;index<notes;index++)await node.sources.upsert(sourceId,{externalId:'note-'+index,revision:'1',kind:'message',layer:'original',observedAt:'2026-10-01T00:00:00Z',text:`Generated independent note ${index} with exact owner provenance.`});
  while(await node.materialOrganizer.tick(500)){}
  const selections:string[][]=[];
  for(let recording=0;recording<recordings;recording++)selections.push((await node.materials.input(materialId(sourceId,'recording-'+recording),['extracted-text']))!.evidenceIds);
  for(let group=0;group<notes/8;group++)selections.push((await Promise.all(Array.from({length:8},(_,index)=>node.materials.evidenceIds(materialId(sourceId,'note-'+(group*8+index)))))).flat());
  // Count actual driver calls in this disposable process, including transaction
  // commands, background work and the independent parent's database probes.
  const counts=()=>({sql:0,materialRefs:0,checkpoints:0,published:0,checkouts:0,checkoutMs:0,maxCheckoutMs:0,maxQueue:0,
    templates:new Map<string,{calls:number;ms:number}>()});
  const report=({templates,...stats}:ReturnType<typeof counts>)=>({...stats,
    busiest:[...templates].sort((a,b)=>b[1].ms-a[1].ms).slice(0,12)
      .map(([sql,{calls,ms}])=>({sql:sql.trim().replace(/\s+/g,' ').slice(0,100),calls,ms:Math.round(ms)}))});
  const creating=counts(),processing=counts();
  let phase=creating;
  const query=Client.prototype.query,connect=Pool.prototype.connect;
  Client.prototype.query=function(this:Client,...args:unknown[]){
    const sql=typeof args[0]==='string'?args[0]:(args[0] as {text?:string}).text??'';
    phase.sql++;
    if(sql.startsWith('SELECT e.content_text evidence_id,h.item_id'))phase.materialRefs++;
    if(sql.startsWith('SELECT key FROM memory_checkpoints'))phase.checkpoints++;
    if(sql.startsWith('INSERT INTO memory_checkpoints'))phase.published++;
    const sample=phase.templates.get(sql)??{calls:0,ms:0};
    if(!sample.calls)phase.templates.set(sql,sample);
    sample.calls++;
    const start=performance.now(),finished=()=>{sample.ms+=performance.now()-start;};
    const callback=args.at(-1);
    if(typeof callback==='function')args[args.length-1]=(...result:unknown[])=>{finished();return callback(...result);};
    const pending=Reflect.apply(query,this,args);
    if(pending instanceof Promise)pending.then(finished,finished);
    return pending;
  } as typeof query;
  Pool.prototype.connect=function(this:Pool,...args:unknown[]){
    const stats=phase,start=performance.now(),callback=args[0];
    const acquired=()=>{const elapsed=performance.now()-start;stats.checkouts++;stats.checkoutMs+=elapsed;stats.maxCheckoutMs=Math.max(stats.maxCheckoutMs,elapsed);};
    if(typeof callback==='function')args[0]=(...result:unknown[])=>{acquired();return callback(...result);};
    const pending=Reflect.apply(connect,this,args);
    stats.maxQueue=Math.max(stats.maxQueue,this.waitingCount);
    if(pending instanceof Promise)pending.then(acquired,acquired);
    return pending;
  } as typeof connect;
  // Creation is serial. Separate fresh admission rechecks from initial selection.
  let admissionReads=0;
  const admit=MemoryInputAdmission.prototype.admit;
  MemoryInputAdmission.prototype.admit=async function(...args){
    const before=creating.materialRefs;
    try{return await admit.apply(this,args);}finally{admissionReads+=creating.materialRefs-before;}
  };
  process.send!({type:'creating',port:(node.app.server.address() as {port:number}).port});
  await new Promise<void>(resolve=>process.once('message',()=>resolve()));
  const beganCreating=performance.now();
  const jobs=[];
  for(const evidenceIds of selections)jobs.push(await withFixtureOwnerModelWork(node,()=>node.memoryPipeline.create({evidenceIds,recipes:[{id:'mote.personal-memory',version:'5'}]})));
  const creationMs=performance.now()-beganCreating;
  MemoryInputAdmission.prototype.admit=admit;
  const originals=async ()=>sha256(JSON.stringify({
    captures:await node.store.db.all('SELECT id,payload_json FROM items WHERE fingerprint IS NOT NULL ORDER BY id'),
    chunks:await node.store.db.all('SELECT * FROM item_chunks ORDER BY id'),
    files:await node.store.db.all("SELECT item_id,metadata_json,content_text FROM file_control_state WHERE kind='file_version' ORDER BY item_id"),
    materials:await node.store.db.all("SELECT item_id,revision FROM material_state WHERE kind='material_head' ORDER BY item_id"),
  })),saved=await originals();
  assert.equal(jobs.length,51);assert.equal(selections.flat().length,2712);
  process.send!({type:'ready',creating:report(creating),admissionReads,creationMs});
  await new Promise<void>(resolve=>process.once('message',()=>resolve()));
  phase=processing;
  process.send!({type:'processing'});
  const began=performance.now(),running=jobs.map(job=>withFixtureOwnerModelWork(node,()=>node.memoryPipeline.run(job.id)));
  process.send!({type:'queued',durationMs:performance.now()-began});
  const completed=await Promise.all(running);
  assert.ok(completed.every(job=>job.status==='completed'));
  const batches=completed.flatMap(job=>job.batches),coverage=batches.flatMap(batch=>batch.coverage??[]);
  assert.equal(batches.length,67);assert.deepEqual(dispatches,{extract:batches.length,review:batches.length},'each batch extracts and independently reviews exactly once');
  assert.ok(batches.every(batch=>batch.attempts===1));
  assert.equal(coverage.length,2712);assert.equal(new Set(coverage.map(member=>member.key)).size,2712);
  assert.ok(coverage.every(member=>member.state==='no_candidates'));
  assert.equal((await node.store.db.get('SELECT count(*) n FROM memory_checkpoints'))!.n,2712);
  assert.equal((await node.store.db.get("SELECT count(*) n FROM jobs WHERE kind='memory.batch' AND (state!='succeeded' OR attempts!=1 OR error IS NOT NULL)"))!.n,0);
  assert.equal(await originals(),saved,'processing preserves every original, transcript segment, source time, file identity and Material revision');
  Client.prototype.query=query;
  Pool.prototype.connect=connect;
  const operations=[creating.materialRefs-admissionReads,creating.checkpoints,processing.checkpoints,processing.published];
  assert.deepEqual(operations,[jobs.length,jobs.length,batches.length,batches.length]);
  const selected=operations.reduce((sum,n)=>sum+n,0);
  process.send!({type:'done',creating:report(creating),processing:report(processing),admissionReads,creationMs,selected,durationMs:performance.now()-began,jobs:completed.length,batches:batches.length,originals:coverage.length,dispatches,followupCalls});
  await new Promise<void>(resolve=>process.once('message',()=>resolve()));
}catch(error){
  process.send!({type:'failed',error:error instanceof Error?error.stack:String(error)});
  throw error;
}finally{await node.app.close();}
process.disconnect();
