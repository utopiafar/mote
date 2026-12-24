import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {captureSchema} from '@mote/shared';
import {EvidenceStore} from '../src/evidence-store.js';
import {InsightRuns} from '../src/insight-runs.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {EvidenceReader} from '../src/evidence-reader.js';
import {SourceStore} from '../src/sources.js';

const scope={after:'2025-02-01T00:00:00.000Z',before:'2025-02-01T00:01:00.000Z',timeZone:'UTC'};
const capture=(deviceId:string,capturedAt='2025-02-01T00:00:30.000Z')=>captureSchema.parse({
  id:randomUUID(),deviceId,deviceName:'Generated device',platform:'macos',source:'activity',appId:'fixture.app',
  appName:'Generated activity',capturedAt,durationMs:30000,privacy:{excluded:false,redacted:false,mode:'none',collection:'activity'}
});
const report=()=>({runId:randomUUID(),answer:'Generated report',citations:[],trace:[]});
async function fixture(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-insights-'),store=await EvidenceStore.open(dir,{databaseUrl:''});
  const executor=new ExecutionEngine(store),evidenceReader=new EvidenceReader(store,new SourceStore(store));
  let runs:InsightRuns|undefined;
  t.after(async()=>{await runs?.stop();await executor.close();await store.close();await rm(dir,{recursive:true,force:true});});
  runs=new InsightRuns(store,{executor,evidenceReader});
  await runs.initialize();
  return {store,runs,executor};
}

test('review snapshots union measured coverage and serialize concurrent versions with durable sanitized progress',async t=>{
  const {store,runs}=await fixture(t);
  await store.ingest(capture('generated-desktop'));await store.ingest(capture('generated-phone'));
  const requests=[randomUUID(),randomUUID()];
  await Promise.all(requests.map(id=>runs.perform(id,{...scope,prompt:'private prompt'},async observe=>{
    observe({stage:'model'});observe({stage:'validating'});
    return report();
  })));
  const [first,next]=(await runs.list()).sort((a,b)=>a.snapshot!.version-b.snapshot!.version);
  assert.equal(first.snapshot!.coverage.measured.observedDurationMs,30000);
  assert.equal(first.snapshot!.coverage.measured.deviceDurationMs,60000);
  assert.equal(first.snapshot!.coverage.measured.overlapDurationMs,30000);
  assert.equal(first.snapshot!.coverage.measured.unobservedDurationMs,30000);
  assert.equal(next.snapshot!.version,2);
  assert.equal(next.snapshot!.previousRunId,first.id);
  assert.equal(first.snapshot!.scopeFingerprint,next.snapshot!.scopeFingerprint);
  assert.deepEqual(first.events.map(x=>x.stage),['starting','model','validating']);
  assert.doesNotMatch(JSON.stringify(first),/private prompt/);
  assert.equal((await runs.detail(first.id)).result?.answer,'Generated report');
  assert.equal((await store.insights()).items.length,2);
});

test('review replay admits one provider and a cancelled lease cannot commit an uncooperative response',async t=>{
  const {runs,store,executor}=await fixture(t);
  let release!:()=>void,start!:()=>void,calls=0;
  const id=randomUUID(),started=new Promise<void>(resolve=>start=resolve);
  const response=new Promise<void>(resolve=>release=resolve);
  const work=async()=>{calls++;start();await response;return report();};
  try{
    await Promise.all([runs.start(id,scope,work),runs.start(id,scope,work)]);
    await started;
    await assert.rejects(runs.start(id,{...scope,prompt:'different'},work),/another request/);
    assert.equal((await runs.cancel(id)).status,'cancelled');
  }finally{release();}
  await executor.drain(['insight:'+id]);
  assert.equal(calls,1);
  assert.equal((await runs.detail(id)).result,undefined);
  assert.equal((await store.insights()).items.length,0);
});

test('rolled back admission and asynchronous revocation leave no report or terminal success',async t=>{
  const {runs,store}=await fixture(t);
  let calls=0;
  const id=randomUUID();
  await assert.rejects(store.db.transaction(async()=>{
    await runs.start(id,scope,async()=>{calls++;return report();});
    throw Error('rollback');
  }),/rollback/);
  assert.equal((await runs.list()).length,0);
  await assert.rejects(runs.perform(id,scope,async()=>report(),{beforeCommit:async()=>{
    await store.db.get('SELECT 1');throw Error('revoked');
  }}));
  assert.equal((await runs.get(id)).status,'failed');
  assert.equal((await store.insights()).items.length,0);
  assert.equal(calls,0);
});
