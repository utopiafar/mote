import assert from 'node:assert/strict';
import {once} from 'node:events';
import {createHash} from 'node:crypto';
import {mkdir,readdir,readFile,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {serializeConfigDocument} from '@mote/shared/config-file';
import {buildApp} from '../../src/app.js';
import {configurationFromFile} from '../../src/config.js';
import {startServer} from '../../src/start-server.js';
import {MaterialMemoryWork} from '../../src/material-memory-work.js';
import {MemoryPipeline} from '../../src/memory-pipeline.js';
import type {EvidenceStore as Store} from '../../src/evidence-store.js';
import type {QueryAgent} from '../../src/query-agent.js';
import {authorizeFixtureModels} from './model-authorization.js';
import {seedSourceMemoryBacklog} from './source-memory-backlog.js';

const [mode,directory,port]=process.argv.slice(2),configFile=join(directory,'mote.yaml');
if(!process.send)throw Error('The parent must provide a private database');
const [databaseUrl]=await once(process,'message');
const database=typeof databaseUrl==='string'?URL.parse(databaseUrl):null;
if(!database||database.protocol!=='postgresql:'||database.hostname||!/^\/mote_test_[a-f0-9]{32}$/.test(database.pathname)||
   !/^\/tmp\/mote-pg-[a-f0-9]{16}$/.test(database.searchParams.get('host')??''))
 throw Error('The parent must provide a private database');
const webRoot=process.env.MOTE_STARTUP_WEB_ROOT??join(directory,'web');
const digest=(bytes:Buffer)=>createHash('sha256').update(bytes).digest('hex');
const agent:QueryAgent={configured:true,close:async()=>{},query:async input=>{
 process.send?.({type:'model'});assert.ok(input.signal);input.signal.throwIfAborted();
 return new Promise((_resolve,reject)=>input.signal!.addEventListener('abort',()=>reject(input.signal!.reason),{once:true}));
}};
if(mode==='seed'){
 await writeFile(configFile,serializeConfigDocument({version:1,revision:0,
  server:{profile:'test',runtime:'native',host:'127.0.0.1',port:Number(port),token:'generated-source-backlog-owner-only'},
  storage:{dataDir:directory,maxExportBytes:1024**2,},
  models:{deployment:{provider:'custom',protocol:'openai-completions',model:'generated-source-model',contextWindow:1000000,baseUrl:'https://generated.invalid/v1',apiKey:'generated-model-fixture-only'}},
  diagnostics:{enabled:true,level:'debug',debug:true},
 }),{mode:0o600});
 if(!process.env.MOTE_STARTUP_WEB_ROOT){
  await mkdir(join(webRoot,'assets'),{recursive:true});
  await writeFile(join(webRoot,'index.html'),'<!doctype html><title>Generated source startup web</title>');
  await writeFile(join(webRoot,'build-info.json'),await readFile(new URL('../../package.json',import.meta.url),'utf8'));
  for(let index=0;index<175;index++)await writeFile(join(webRoot,'assets',`generated-${index}.js`),'/* Generated static source startup asset */'.repeat(100));
 }
 const node=await buildApp(configurationFromFile(configFile),{backgroundWorker:false,webRoot,agent,databaseUrl});
 try{
  await node.app.ready();await authorizeFixtureModels(node);
  const {ids,receipts,text,sourceId}=await seedSourceMemoryBacklog(node,540,{review:true});
  // Reproduce saved work that has not yet had a native transport allowance.
  // Reopening it must measure the real native request/review envelope while
  // retaining the entire frozen job catalog and all source claims.
  const {contextWindow:_contextWindow,apiKey:_apiKey,headers:_headers,extraBody:_extraBody,...settings}=node.modelSettings.current();
  await node.modelSettings.update({revision:node.modelSettings.view().revision,settings:{...settings,provider:'codex',protocol:'codex-app-server',baseUrl:'',model:'gpt-6.1-terra',reasoningEffort:'auto',serviceTier:'default',maxTokens:65536,modelRequestTimeoutMs:null,agentTimeoutMs:null,apiKey:''}});
  await authorizeFixtureModels(node);
  // Persist a full dormant page ahead of a resumed request, plus completed
  // history. These are generated lifecycle snapshots, never owner originals.
  const db=node.store.db;
  await db.transaction(async tx=>{
   // Admit one full 261-range target per job on the large-window source.
   // Restore the pre-sizing state without altering any target, input or grant.
   assert.equal((await tx.run(`UPDATE memory_batches SET json=json-'readRanges'
    WHERE job_id=ANY($1) AND jsonb_array_length(json->'chunks')=261 AND jsonb_array_length(json->'evidenceRanges')=261`,[ids])).changes,540);
   for(const [status,jobIds] of [['paused',ids.slice(0,65)],['completed',ids.slice(65,205)]] as const){
    if(status==='completed')await tx.run("UPDATE memory_batches SET json=json || jsonb_build_object('status',$1::text) WHERE job_id=ANY($2)",[status,jobIds]);
    assert.equal((await tx.run("UPDATE memory_jobs SET json=json || jsonb_build_object('status',$1::text) WHERE id=ANY($2)",[status,jobIds])).changes,jobIds.length);
    const patch={ready_at:Number.MAX_SAFE_INTEGER,error:status==='paused'?'memory_job_paused':null};
    assert.equal((await tx.run(`UPDATE pipeline_work_queue SET metadata_json=metadata_json || $1::jsonb
     WHERE kind='material_memory_request' AND metadata_json->>'job_id'=ANY($2)`,[patch,jobIds])).changes,jobIds.length);
   }
  });
  const material=(await db.get("SELECT item_id FROM pipeline_work_queue WHERE kind='material_memory_request' AND metadata_json->>'job_id'=$1",[ids[0]]))!.item_id;
  const asset=(await readdir(join(webRoot,'assets'))).filter(name=>name.endsWith('.js')).sort().at(-1)!;assert.ok(asset);
  await writeFile(join(directory,'expected.json'),JSON.stringify({ids,resumedId:ids[64],receipts,text,sourceId,material,range:await node.materials.read(material,{offset:27,length:81}),webHash:digest(await readFile(join(webRoot,'index.html'))),asset:'/assets/'+asset,assetHash:digest(await readFile(join(webRoot,'assets',asset)))}),{mode:0o600});
 }finally{await node.app.close();}
 process.send?.({type:'seeded',jobs:540,ranges:261});process.disconnect?.();
}else if(mode==='serve'){
 const expected=JSON.parse(await readFile(join(directory,'expected.json'),'utf8')) as {resumedId:string};
 let insideDrain=0,drains=0,rejoins=0,fullDetailReads=0;
 const get=MemoryPipeline.prototype.get;
 MemoryPipeline.prototype.get=function(...args){if(insideDrain)fullDetailReads++;return get.apply(this,args);};
 const prototype=MaterialMemoryWork.prototype as unknown as {rejoinResumed:(...args:unknown[])=>void};
 const rejoin=prototype.rejoinResumed;
 prototype.rejoinResumed=function(...args){rejoins++;return rejoin.apply(this,args);};
 const drain=MaterialMemoryWork.prototype.drainBounded;
 MaterialMemoryWork.prototype.drainBounded=async function(...args){
  const began=performance.now(),cpu=process.cpuUsage();insideDrain++;
  try{return await drain.apply(this,args);}finally{
   insideDrain--;drains++;
   const store=(this as unknown as {store:Store}).store;
   const request=(await store.db.get("SELECT metadata_json FROM pipeline_work_queue WHERE kind='material_memory_request' AND metadata_json->>'job_id'=$1",[expected.resumedId]))!.metadata_json;
   const used=process.cpuUsage(cpu);
   process.send?.({type:'drain',drains,rejoins,fullDetailReads,durationMs:performance.now()-began,cpuMs:(used.user+used.system)/1000,resumed:request.error===null&&Number(request.ready_at)<Number.MAX_SAFE_INTEGER});
  }
 };
 await startServer({dependencies:{webRoot,agent,databaseUrl}});
}else throw Error('Unknown generated source startup fixture mode');
