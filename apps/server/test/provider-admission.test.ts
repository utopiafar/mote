import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';import assert from 'node:assert/strict';import {mkdtempSync,rmSync} from 'node:fs';import {join} from 'node:path';import {tmpdir} from 'node:os';
import {ProviderFailure} from '@mote/shared';import {EvidenceStore as Store} from '../src/evidence-store.js';import {ProviderAdmission} from '../src/provider-admission.js';import {ConcurrencyGate} from '../src/concurrency.js';
const settings={protocol:'openai-completions' as const,provider:'custom',baseUrl:'http://127.0.0.1:1234/v1',apiKey:'generated-private-key',headers:{'X-Fixture':'generated-private-header'}};
test('provider cooldown shares credentials across models in memory without persisting settings or tables',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-provider-admission-')),store=await openTestStore(dir);let now=10000,calls=0;
 t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 const admission=new ProviderAdmission(store,()=>now);
 await assert.rejects(admission.run(settings,async()=>{calls++;throw new ProviderFailure({category:'transient',code:'rate_limited',retryAfterMs:12000});}),ProviderFailure);
 await assert.rejects(admission.run({...settings,baseUrl:settings.baseUrl+'/'},async()=>{calls++;return 1;}),error=>error instanceof ProviderFailure&&error.details.retryAfterMs===12000);assert.equal(calls,1);
 assert.throws(()=>admission.check(settings),error=>error instanceof ProviderFailure&&error.details.executionStarted===false&&error.details.admissionWaiting===true);
 assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='provider_cooldowns'"),undefined);
 assert.equal(await admission.run({...settings,apiKey:'independent-generated-key'},async()=>42),42);assert.deepEqual(admission.snapshot(),{coolingDown:1,nextEligibleAt:22000});
 now=22000;assert.equal(await admission.run(settings,async()=>42),42);assert.equal(admission.snapshot().coolingDown,0);
});
test('work queued before a rate limit rechecks admission and independent providers keep progressing',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-provider-queued-')),store=await openTestStore(dir),admission=new ProviderAdmission(store),gate=new ConcurrencyGate(1);t.after(async ()=>{gate.close();await store.close();rmSync(dir,{recursive:true,force:true});});
 let release!:()=>void,entered!:()=>void,calls=0;const held=new Promise<void>(r=>release=r),started=new Promise<void>(r=>entered=r);
 const first=gate.run(()=>admission.run(settings,async()=>{calls++;entered();await held;throw new ProviderFailure({category:'transient',code:'rate_limited',retryAfterMs:30000});}));const fail=assert.rejects(first,ProviderFailure);await started;
 const waiting=gate.run(()=>admission.run(settings,async()=>{calls++;return 1;})),denied=assert.rejects(waiting,ProviderFailure),independent=gate.run(()=>admission.run({...settings,baseUrl:'http://127.0.0.1:2345'},async()=>42));release();await fail;await denied;assert.equal(await independent,42);assert.equal(calls,1);
});
test('an in-flight success cannot erase another request cooldown, and input errors do not block a provider',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-provider-late-')),store=await openTestStore(dir),admission=new ProviderAdmission(store);t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 let release!:()=>void;const held=new Promise<void>(r=>release=r),success=admission.run(settings,async()=>{await held;return 42;});
 await assert.rejects(admission.run(settings,async()=>{throw new ProviderFailure({category:'transient',code:'provider_unavailable',retryAfterMs:60000});}),ProviderFailure);release();assert.equal(await success,42);assert.throws(()=>admission.check(settings),ProviderFailure);
 const other={...settings,apiKey:'other'};await assert.rejects(admission.run(other,async()=>{throw new ProviderFailure({category:'permanent',code:'provider_request_invalid'});}),ProviderFailure);assert.doesNotThrow(()=>admission.check(other));
});

for(const code of ['provider_timeout','provider_network','provider_unavailable'])test(`${code} without upstream Retry-After does not block another model or survive as a shared cooldown`,async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-provider-task-local-')),store=await openTestStore(dir);t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 const admission=new ProviderAdmission(store);let calls=0;
 const background={...settings,model:'generated-background'},interactive={...settings,model:'generated-interactive'};
 await assert.rejects(admission.run(background,async()=>{calls++;throw new ProviderFailure({category:'transient',code});}),ProviderFailure);
 assert.equal(await new ProviderAdmission(store).run(interactive,async()=>{calls++;return 'generated answer';}),'generated answer');
 assert.equal(calls,2);assert.equal(admission.snapshot().coolingDown,0);assert.equal(await store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='provider_cooldowns'"),undefined);
});
test('upstream 429 without Retry-After still defers shared admission',async t=>{
 const dir=mkdtempSync(join(tmpdir(),'mote-provider-429-')),store=await openTestStore(dir);t.after(async ()=>{await store.close();rmSync(dir,{recursive:true,force:true});});
 const admission=new ProviderAdmission(store,()=>10000);
 await assert.rejects(admission.run(settings,async()=>{throw new ProviderFailure({category:'transient',code:'rate_limited'});}),error=>error instanceof ProviderFailure&&error.details.retryAfterMs===30000);
 assert.throws(()=>admission.check(settings),error=>error instanceof ProviderFailure&&error.details.retryAfterMs===30000);
});
