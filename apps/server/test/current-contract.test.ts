import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,readFileSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import sharp from 'sharp';
import {formatEvidenceRef} from '@mote/shared';
import {buildApp} from '../src/app.js';
import {RETIRED_DEPENDENCY_TABLES,RETIRED_U4_1_TABLES,RETIRED_U4_2_TABLES,RETIRED_U4_3_TABLES} from '../src/unified-storage.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {parse} from 'yaml';

const inactive={configured:false,query:async()=>{throw Error('No fixture model call authorized');},close:async()=>{}};
const config=(dataDir:string):ConfigurationPlatformOptions=>({path:(dataDir)+'/mote.yaml',privateCredential:{token:'generated-contract-owner',tokenPath:'generated'},initialDocument:{version:1,revision:0,storage:{dataDir:dataDir,maxExportBytes:20_000_000},server:{profile:'test',host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'',baseUrl:'https://generated.invalid',apiKey:'',allowUnauthenticatedLocal:false,protocol:'deepseek',reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}}}});

test('fresh epoch 7 installs final schema and refuses an old epoch without changing its persisted rows',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-epoch4-contract-')),node=await buildApp(config(directory),{agent:inactive,backgroundWorker:false});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 assert.equal(node.store.db.prepare("SELECT value FROM runtime_state WHERE key='backend_epoch'").get()!.value,'7');
 assert.equal(node.store.db.prepare('PRAGMA user_version').get()!.user_version,7);
 for(const [table,column] of [['jobs','recovery_deadline'],['material_state','metadata_json'],['file_control_state','metadata_json'],['item_chunks','metadata_json'],['item_outputs','metadata_json'],['pipeline_work_queue','metadata_json'],['evidence_links','metadata_json'],['sources','config_json'],['runtime_state','value']])assert.ok(node.store.db.prepare(`PRAGMA table_info(${table})`).all().some(row=>row.name===column),table+'.'+column);
 for(const retired of [...RETIRED_DEPENDENCY_TABLES,'item_artifacts','ctx_artifact_edges',...RETIRED_U4_1_TABLES,...RETIRED_U4_2_TABLES,...RETIRED_U4_3_TABLES])assert.equal(node.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(retired),undefined,retired);
 const triggers=(node.store.db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as {name:string}[]).map(r=>r.name);
 assert.deepEqual(triggers.filter(name=>!/_fts_/.test(name)),[],'no non-FTS business triggers may remain on a fresh vault');
 node.store.db.prepare("INSERT INTO runtime_state(key,value) VALUES('generated-preserved','yes')").run();node.store.db.prepare("UPDATE runtime_state SET value='2' WHERE key='backend_epoch'").run();
 assert.throws(()=>new Store(directory),/epoch|backend/i);
 assert.equal(node.store.db.prepare("SELECT value FROM runtime_state WHERE key='backend_epoch'").get()!.value,'2');
 assert.equal(node.store.db.prepare("SELECT value FROM runtime_state WHERE key='generated-preserved'").get()!.value,'yes');
});

test('current resource IDs, typed readers, explicit policies and frozen Memory jobs have distinct strict contracts',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-current-contract-')),node=await buildApp(config(directory),{agent:inactive,backgroundWorker:false});
 t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
 const id=randomUUID(),bytes=await sharp({create:{width:8,height:8,channels:3,background:'#16495c'}}).png().toBuffer();
 await node.store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'screen',capturedAt:'2026-09-20T00:00:00Z',durationMs:0,ocrText:'Generated current evidence.',ocr:{status:'completed'},imageMime:'image/png',imageBase64:bytes.toString('base64')});
 const reader=node.featureServices.evidenceReader;
 assert.equal(reader.evidence([id]).length,0);assert.equal(reader.evidence([formatEvidenceRef('capture',id)]).length,1);
 const headers={authorization:'Bearer generated-contract-owner'},image=await node.app.inject({url:`/api/captures/${id}/image`,headers});assert.equal(image.statusCode,200);assert.deepEqual(image.rawPayload,bytes);
 assert.equal((await node.app.inject({url:`/api/captures/${encodeURIComponent(formatEvidenceRef('capture',id))}/image`,headers})).statusCode,400);
 const view=node.processing.view();assert.throws(()=>node.processing.update({revision:view.revision,settings:view.settings}));
 const audio=view.policy.profiles.find(profile=>profile.processorId==='audio.local-dialogue')!;assert.equal(audio.serviceId,'asr-local','fresh defaults bind current builtins before plugin initialization');
 const job=node.memoryPipeline.create({evidenceIds:[id],contextTime:'2026-10-01T00:00:00Z'});assert.equal(job.inputPlanVersion,1);assert.equal(job.contextTime,'2026-10-01T00:00:00Z');assert.ok(Array.isArray(job.materialInputs));assert.ok(Array.isArray(job.recipeProgress));assert.equal(job.memoryCount,0);assert.equal(job.inputPlans.total,0);assert.equal(job.activationRequired,true);
 node.store.db.prepare("UPDATE memory_jobs SET json=json_remove(json,'$.contextTime') WHERE id=?").run(job.id);assert.throws(()=>node.memoryPipeline.get(job.id),/Unsupported Memory job/);
});

test('current model registry persists in mote.yaml and ignores the retired JSON source',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-profile-contract-')),node=await buildApp(config(directory),{agent:inactive,backgroundWorker:false,createModelAgent:async()=>inactive});
 let restarted:Awaited<ReturnType<typeof buildApp>>|undefined;
 t.after(async()=>{
  const errors:unknown[]=[];
  for(const runtime of [restarted,node])try{await runtime?.app.close();}catch(error){errors.push(error);}
  if(errors.length)throw new AggregateError(errors,'Current model registry fixture cleanup failed');
  rmSync(directory,{recursive:true,force:true});
 });
 await node.modelSettings.update({revision:0,settings:{...node.modelSettings.current(),model:'generated-model'}});
 const path=join(directory,'mote.yaml'),saved=parse(readFileSync(path,'utf8'));assert.equal(saved.version,1);assert.ok(saved.models.profiles.some((profile:{id:string})=>profile.id==='primary'));assert.ok(saved.models.defaults);assert.ok(saved.models.defaultModels);assert.equal(saved.models.settings,undefined);
 const retired=JSON.stringify({version:1,revision:999,settings:{...node.modelSettings.current(),model:'retired-model'}});writeFileSync(join(directory,'model-settings.json'),retired);
 await node.app.close();restarted=await buildApp(config(directory),{agent:inactive,backgroundWorker:false,createModelAgent:async()=>inactive});
 assert.equal(restarted.modelSettings.current().model,'generated-model');assert.equal(readFileSync(join(directory,'model-settings.json'),'utf8'),retired);
});
