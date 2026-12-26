import {authorizeFixtureModels,withFixtureOwnerModelWork} from './fixtures/model-authorization.js';
import {test,type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {ProviderFailure} from '@mote/shared';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';
import {ProviderAdmission} from '../src/provider-admission.js';
import {modelConfiguration} from '../src/model-configuration.js';

const text='Generated semantic failure input.';
async function fixture(t:TestContext){
  const directory=mkdtempSync(join(tmpdir(),'mote-lifecycle-recovery-'));
  const config:ConfigurationPlatformOptions={path:(directory)+'/mote.yaml',privateCredential:{token:'generated-lifecycle-recovery-token',tokenPath:'fixture'},initialDocument:{version:1,revision:0,storage:{dataDir:directory,maxExportBytes:1_000_000},server:{host:'127.0.0.1',port:0,allowedOrigins:[]},execution:{insightIntervalHours:0},models:{deployment:{model:'generated-fixture',provider:'custom',protocol:'openai-completions',baseUrl:'http://127.0.0.1:1/v1',apiKey:'',allowUnauthenticatedLocal:false,agentTimeoutMs:5000,reasoningEffort:'high'},embedding:{model:'',baseUrl:'',apiKey:''}},diagnostics:{enabled:false}}};
  let calls=0;
  // No provider is constructed or contacted; all source text is generated.
  const node=await buildApp(config,{backgroundWorker:false,agent:{configured:true,close:async()=>{},query:async()=>{calls++;throw new ProviderFailure({category:'permanent',code:'generated_semantic_failure'});}}});
  t.after(async()=>{await node.app.close();rmSync(directory,{recursive:true,force:true});});
  const settings=node.lifecycle.settings();for(const id of ['consolidation','insights','working'] as const)settings[id].enabled=false;settings.extraction.minChanges=1;await node.lifecycle.save({revision:node.configService.revision,settings});
  await authorizeFixtureModels(node);
  const recordId=randomUUID();await node.store.ingest({id:recordId,deviceId:'fixture',deviceName:'Generated',platform:'import',capturedAt:'2026-09-27T00:00:00Z',source:'note',ocrText:text,durationMs:0});
  const save=async (kind:'segment'|'semantic')=>{const id=kind==='segment'?'a'.repeat(64):'b'.repeat(64);await node.store.archive.save(id,id,id,{kind,text,metadata:{complete:true,...(kind==='semantic'?{evidenceRanges:[{id:recordId,offset:0,length:text.length}]}:{})}},[{id:recordId,fingerprint:(await node.store.archive.fingerprint(recordId))!}],'fixture','1','fixture');return id;};
  const extraction=async ()=>(await node.lifecycle.view()).extensions.find(extension=>extension.id==='extraction')!;
  const owner={authorization:'Bearer '+config.privateCredential!.token};
  return {node,recordId,save,extraction,owner,calls:()=>calls};
}

test('a terminal semantic child counts once and owner retry executes only its linked child again',async t=>{
  const f=await fixture(t);await f.save('segment');await f.node.lifecycle.tick();
  const stopped=await f.extraction();assert.equal(f.calls(),1);assert.equal(stopped.status,'failed');assert.equal(stopped.failures,1);assert.equal(stopped.manualRetryRequired,true);
  for(let i=0;i<3;i++)await f.node.lifecycle.tick();assert.equal(f.calls(),1);assert.equal((await f.extraction()).failures,1,'polling a terminal child is not another model attempt');
  const unrelated='c'.repeat(64);await f.node.store.archive.save(unrelated,unrelated,unrelated,{kind:'segment',text,metadata:{complete:true}},[{id:f.recordId,fingerprint:(await f.node.store.archive.fingerprint(f.recordId))!}],'fixture','1','fixture');
  const selected=f.node.modelSettings.select('memory'),fingerprint=modelConfiguration(selected.id,selected.settings,f.node.modelSettings.view().revision).fingerprint;
  const foreign=await withFixtureOwnerModelWork(f.node,async()=>(await f.node.workflows.enqueue([{name:'semantic',processor:'mote.segment-understanding',inputs:[],artifactInputs:[{id:unrelated,revision:(await f.node.store.archive.revision(unrelated))!}],config:{artifactId:unrelated,modelFingerprint:fingerprint}}])).semantic);
  await f.node.workflows.tick();assert.equal((await f.node.workflows.view()).jobs.find(job=>job.id===foreign)?.state,'failed');const before=f.calls();assert.equal(before,2);
  const status=await f.node.app.inject({method:'GET',url:'/api/memory-settings',headers:f.owner});assert.equal(status.json().extensions.find((item:{id:string})=>item.id==='extraction').status,'failed');
  const url='/api/memory-settings/extraction/'+stopped.active!.id+'/retry';
  assert.equal((await f.node.app.inject({method:'POST',url})).statusCode,401);
  assert.equal((await f.node.app.inject({method:'POST',url:'/api/memory-settings/extraction/'+randomUUID()+'/retry',headers:f.owner})).statusCode,409);
  const response=await f.node.app.inject({method:'POST',url,headers:f.owner});assert.equal(response.statusCode,202);await f.node.lifecycle.tick();
  const linked=await f.node.store.db.all("SELECT j.id FROM jobs j, jsonb_array_elements(j.ancestors_json) a WHERE (a.value#>>'{op}')=$1 AND j.kind='context-dag.semantic'", ['workflow:lifecycle:'+stopped.active!.id]);
  assert.equal(linked.length,1);await f.node.executor.drain(linked.map(step=>String(step.id)));
  assert.equal(f.calls(),before+1,'explicit owner recovery re-executes only the linked semantic child');assert.equal((await f.node.workflows.view()).jobs.find(job=>job.id===foreign)?.state,'failed');
  const state=JSON.parse(String((await f.node.store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE id='mls:extraction' AND kind='mem_lifecycle_state'"))!.json));state.retryAt=0;await f.node.store.db.run("UPDATE memory_control_state SET metadata_json=$1 WHERE id='mls:extraction' AND kind='mem_lifecycle_state'", [JSON.stringify(state)]);
  await f.node.store.db.run('UPDATE jobs SET available_at=0 WHERE id=$1', ['lifecycle:'+stopped.active!.id]);
  await f.node.lifecycle.tick();assert.equal(f.calls(),before+1);assert.equal((await f.extraction()).failures,1);assert.equal((await f.extraction()).status,'failed');
});

test('a permanent failed batch remains terminal even when its former retry time is cleared',async t=>{
  const f=await fixture(t);await f.save('semantic');await f.node.lifecycle.tick();assert.equal(f.calls(),1);
  const state=JSON.parse(String((await f.node.store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE id='mls:extraction' AND kind='mem_lifecycle_state'"))!.json));state.retryAt=0;await f.node.store.db.run("UPDATE memory_control_state SET metadata_json=$1 WHERE id='mls:extraction' AND kind='mem_lifecycle_state'", [JSON.stringify(state)]);
  const pending=await f.extraction();assert.equal(pending.status,'failed');assert.equal(pending.failures,1);assert.equal(pending.manualRetryRequired,true);
  const response=await f.node.app.inject({method:'GET',url:'/api/memory-settings',headers:f.owner});assert.equal(response.json().extensions.find((item:{id:string})=>item.id==='extraction').status,'failed');
  await f.node.lifecycle.tick();assert.equal(f.calls(),1);
});

test('a shared provider cooldown before the first batch waits without charging a failed turn',async t=>{
  const f=await fixture(t);await f.save('semantic');
  const admission=f.node.featureServices.providerAdmission;
  await admission.run(f.node.modelSettings.select('memory').settings,async()=>{throw new ProviderFailure({category:'transient',code:'rate_limited',retryAfterMs:600000});}).catch(()=>{});
  await f.node.lifecycle.tick();const waiting=await f.extraction();assert.equal(f.calls(),0);assert.equal(waiting.failures,0);assert.equal(waiting.status,'retry_wait');assert.equal(waiting.error,'rate_limited');
});
