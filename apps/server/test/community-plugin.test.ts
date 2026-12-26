import {openTestStore} from './helpers/pg-test-harness.js';
import {testScope} from './fixtures/plugin-scope.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ProcessingRuntime} from '../src/processing-runtime.js';
import {FileProcessorRuntime} from '../src/file-processors.js';

test('a separately installed module shares the durable DAG, cache, lineage and unload boundary',async(t)=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-community-plugin-')),store=await openTestStore(directory),workflows=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));
 const textNormalization={name:'example-text-normalization',inject:['moteContextProcessors'],apply(ctx:any){ctx.effect(()=>ctx.moteContextProcessors.register({id:'community.text-normalization',version:'1.0.0',lane:'extract',async process({observations,signal}:{observations:any[];signal:AbortSignal}){signal.throwIfAborted();return observations.map(row=>({kind:'normalized-text',text:row.ocrText.replace(/\r\n/g,'\n'),metadata:{sourceId:row.id,transformation:'CRLF to LF'}}));}}));}};
 const plugins=new FileProcessorRuntime(undefined,[textNormalization],[],workflows.registry,testScope(t));
 try{
  await plugins.ready;const id=randomUUID();await store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-08-01T00:00:00Z',durationMs:0,ocrText:'First\r\nSecond'});
  const graph=[{name:'normalize',processor:'community.text-normalization',inputs:[id]}];const jobs=await workflows.enqueue(graph);await workflows.tick();
  assert.equal((await workflows.engine.get(jobs.normalize))?.state,'succeeded');
  const output=(await store.archive.page({query:'Second'})).items.find(item=>item.kind==='normalized-text');assert.ok(output);assert.equal(output.text,'First\nSecond');assert.equal((await store.evidence([id]))[0].ocrText,'First\r\nSecond');
  assert.deepEqual(await workflows.enqueue(graph),jobs);assert.equal((await workflows.engine.get(jobs.normalize))?.attempts,1);
  await plugins.close();assert.equal(workflows.registry.get('community.text-normalization'),undefined);
  await store.delete(id);assert.equal(await store.archive.get(output.id),undefined);
 }finally{await plugins.close();await workflows.close();await store.close();rmSync(directory,{recursive:true,force:true});}
});

test('unloading a processor fences an in-flight result and supports explicit recovery after reinstall',async(t)=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-community-unload-')),store=await openTestStore(directory),runtime=new ProcessingRuntime(store,undefined,undefined,undefined,undefined,undefined,testScope(t));
 try{
  const id=randomUUID();await store.ingest({id,deviceId:'generated',deviceName:'Generated',platform:'import',source:'note',capturedAt:'2026-08-01T00:00:00Z',durationMs:0,ocrText:'Generated evidence'});
  let release!:()=>void,entered!:()=>void;const wait=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
  const processor={id:'community.slow',version:'1',lane:'extract' as const,async process(){entered();await wait;return [{kind:'text',text:'Generated result',metadata:{}}];}};
  const unload=runtime.registry.register(processor),job=(await runtime.enqueue([{name:'slow',processor:processor.id,inputs:[id]}])).slow,run=runtime.tick();await started;unload();release();await run;
  assert.equal((await runtime.engine.get(job))?.state,'blocked');assert.equal((await store.archive.stats()).artifacts,0);
  runtime.registry.register(processor);await runtime.retry(job);await runtime.tick();assert.equal((await runtime.engine.get(job))?.state,'succeeded');
 }finally{await runtime.close();await store.close();rmSync(directory,{recursive:true,force:true});}
});
