import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {InsightRuns} from '../src/insight-runs.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {createInsightSnapshot} from '../src/insight-snapshots.js';
import type {InsightSnapshot} from '@mote/shared';
const scope={after:'2025-02-01T00:00:00.000Z',before:'2025-02-01T00:01:00.000Z',timeZone:'UTC'};
const capture=(deviceId:string,at='2025-02-01T00:00:30.000Z')=>({id:randomUUID(),deviceId,deviceName:'Generated device',platform:'macos',source:'activity',appId:'fixture.app',appName:'Generated activity',capturedAt:at,durationMs:30000,privacy:{excluded:false,redacted:false,mode:'none',collection:'activity'}});
async function fixture(t:any){const directory=mkdtempSync(join(tmpdir(),'mote-insight-snapshots-')),store=await openTestStore(directory),executor=new ExecutionEngine(store),runs=new InsightRuns(store,{executor});t.after(async()=>{await executor.close();await runs.close();await store.close();rmSync(directory,{recursive:true,force:true});});return {store,runs};}

test('review coverage unions two devices, persists gaps, and versions late data without altering the old report',async t=>{
 const {store,runs}=await fixture(t);await store.ingest(capture('generated-desktop'));await store.ingest(capture('generated-phone'));
 const generate=async(id:string)=>runs.perform(id,scope,async(_observe,_signal,snapshot)=>({runId:randomUUID(),answer:'Generated report version '+snapshot.version,citations:[],trace:[],snapshot}));
 const firstId=randomUUID(),first=await generate(firstId),original=JSON.stringify(await runs.detail(firstId));
 const snapshot=(await runs.get(firstId)).snapshot!;assert.equal(snapshot.coverage.measured.observedDurationMs,30000);assert.equal(snapshot.coverage.measured.deviceDurationMs,60000);assert.equal(snapshot.coverage.measured.overlapDurationMs,30000);assert.equal(snapshot.coverage.measured.unobservedDurationMs,30000);assert.ok(snapshot.coverage.limitations.includes('observed_samples_do_not_establish_work_time'));
 await store.ingest(capture('generated-desktop','2025-02-01T00:01:00.000Z'));
 const secondId=randomUUID(),second=await generate(secondId),next=(await runs.get(secondId)).snapshot!;
 assert.equal(next.seriesId,snapshot.seriesId);assert.equal(next.version,2);assert.equal(next.previousRunId,firstId);assert.ok(next.watermark>snapshot.watermark);assert.notEqual(next.scopeFingerprint,snapshot.scopeFingerprint);assert.equal(next.coverage.measured.observedDurationMs,60000);
 assert.notEqual(first.runId,second.runId);assert.equal(JSON.stringify(await runs.detail(firstId)),original);assert.equal((await store.db.get('SELECT count(*) n FROM insights'))!.n,2);
});

test('late originals change the next receipt without failing an in-flight review',async t=>{
 const {store,runs}=await fixture(t);await store.ingest(capture('selected'));const selected={...scope,deviceId:'selected'};const snapshot=await createInsightSnapshot(store,randomUUID(),selected);
 await store.ingest(capture('other'));await store.ingest(capture('selected','2025-02-02T00:00:30.000Z'));
 assert.equal((await createInsightSnapshot(store,randomUUID(),selected)).scopeFingerprint,snapshot.scopeFingerprint);
 const started=Promise.withResolvers<InsightSnapshot>();let release!:()=>void;const id=randomUUID(),pending=runs.perform(id,selected,async(_observe,_signal,receipt)=>{started.resolve(receipt);await new Promise<void>(resolve=>release=resolve);return {runId:randomUUID(),answer:'Generated report despite a late arrival',citations:[],trace:[]};});
 const captured=await Promise.race([started.promise,pending.then(()=>assert.fail('review did not enter its work callback'))]);
 await store.ingest({...capture('selected'),id:randomUUID()});
 assert.notEqual((await createInsightSnapshot(store,randomUUID(),selected)).scopeFingerprint,captured.scopeFingerprint);
 release();const result=await pending;
 assert.equal((await runs.get(id)).status,'completed');assert.equal((await runs.get(id)).resultRunId,result.runId);
 assert.equal((await runs.detail(id)).result.snapshot.scopeFingerprint,captured.scopeFingerprint);
 assert.equal((await store.db.get('SELECT count(*) n FROM insights'))!.n,1);
});
