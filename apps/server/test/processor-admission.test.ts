import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {ProviderFailure} from '@mote/shared';
import {EvidenceStore as Store} from '../src/evidence-store.js';
import {ProcessorAdmission,PROCESSOR_BUSY_RECHECK_MS} from '../src/processor-admission.js';

test('worker busy is shared by stages in memory and isolates independent workers',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-processor-admission-')),store=await openTestStore(dir);let now=10000,calls=0;
 t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 const admission=new ProcessorAdmission(store,()=>now);
 const endpoint='http://127.0.0.1:19009/transcribe';
 await assert.rejects(admission.run(endpoint,async()=>{calls++;throw new ProviderFailure({category:'transient',code:'rate_limited',executionStarted:false});}),e=>e instanceof ProviderFailure&&e.details.retryAfterMs===PROCESSOR_BUSY_RECHECK_MS);
 await assert.rejects(admission.run('http://localhost:19009/diarize',async()=>{calls++;}),e=>e instanceof ProviderFailure&&e.details.executionStarted===false&&e.details.retryAfterMs===PROCESSOR_BUSY_RECHECK_MS);
 assert.equal(calls,1);
 assert.equal(await admission.run('http://127.0.0.1:19010/transcribe',async()=>42),42);
 assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='processor_cooldowns'"),undefined);
 now+=PROCESSOR_BUSY_RECHECK_MS;
 assert.equal(await admission.run(endpoint,async()=>42),42);
});

test('a late success cannot erase shared busy, and longer concurrent Retry-After wins',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-processor-racing-')),store=await openTestStore(dir),admission=new ProcessorAdmission(store,()=>10000);
 t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 let release!:()=>void;const held=new Promise<void>(r=>release=r),endpoint='http://127.0.0.1:19009';
 const success=admission.run(endpoint,async()=>{await held;return 42;});
 let rejectLate!:(e:unknown)=>void;const late=admission.run(endpoint,()=>new Promise((_r,reject)=>rejectLate=reject));
 const observed=assert.rejects(late,e=>e instanceof ProviderFailure&&e.details.retryAfterMs===60000);
 await assert.rejects(admission.run(endpoint,async()=>{throw new ProviderFailure({category:'transient',code:'rate_limited',executionStarted:false,retryAfterMs:60000});}),ProviderFailure);
 rejectLate(new ProviderFailure({category:'transient',code:'rate_limited',executionStarted:false,retryAfterMs:1000}));await observed;
 release();assert.equal(await success,42);
 assert.throws(()=>admission.check(endpoint),e=>e instanceof ProviderFailure&&e.details.retryAfterMs===60000);
});

test('unknown responses and model/input failures do not manufacture a service-wide busy condition',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-processor-unknown-')),store=await openTestStore(dir),admission=new ProcessorAdmission(store);
 t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 const endpoint='http://127.0.0.1:19009';
 for(const details of [{category:'transient',code:'rate_limited'},{category:'transient',code:'provider_timeout'},{category:'transient',code:'provider_unavailable',executionStarted:false},{category:'permanent',code:'unsupported_format'}] as const){
  await assert.rejects(admission.run(endpoint,async()=>{throw new ProviderFailure(details);}),ProviderFailure);
  assert.doesNotThrow(()=>admission.check(endpoint));
 }
 assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='processor_cooldowns'"),undefined);
});
