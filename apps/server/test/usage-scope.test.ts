import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {PluginHost,type HostScope} from '../src/runtime-scope.js';
import type {PluginLifecycle} from '@mote/shared/plugin-contracts';
import {UsageLedger} from '../src/usage.js';
import {createVaultPlatformAssembly} from '../src/plugins/vault-platform.js';
import {createObservabilityPlatform,type ObservabilityPlatform} from '../src/plugins/observability-platform.js';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

const tokens={requests:1,reportedRequests:1,inputTokens:1000000,outputTokens:100000,totalTokens:1100000,cacheReadTokens:500000,cacheWriteTokens:100000};
const price={provider:'generated',model:'generated-model',currency:'USD',input:2,output:8,cacheRead:0.5,cacheWrite:3};
const attribution=(operationId:string)=>({operationId,agentId:'generated',moduleId:'generated',skillId:null});
const lifecycle=():PluginLifecycle=>({prepare(){},start(){},quiesce(){},stop(){},dispose(){}});

async function fixture(t:import('node:test').TestContext){
 const directory=mkdtempSync(join(tmpdir(),'mote-usage-scope-')),store=await openTestStore(directory),host=new PluginHost({kind:'central',id:randomUUID()});
 const captured:{vault?:ReturnType<typeof createVaultPlatformAssembly>;scope?:HostScope}={};
 const identity=(id:string)=>({host:host.identity,packageId:'generated.usage',installationId:id,instanceId:id,activationId:randomUUID()});
 const owner=await host.install({identity:identity('vault'),contributions:[],factory:context=>{
  const vault=createVaultPlatformAssembly({dataDir:directory},{store});captured.vault=vault;captured.scope=context.scope;
  context.scope.defer(()=>vault.close());
  return {...lifecycle(),prepare:()=>vault.prepare(),stop:()=>vault.close(),dispose:()=>vault.close()};
 }});
 if(!captured.vault||!captured.scope)throw Error('Generated Vault did not start');
 const vault=captured.vault,ownerScope=captured.scope;
 t.after(async()=>{try{await host.close();}finally{await store.close();rmSync(directory,{recursive:true,force:true});}});
 const consumer=async(id:string)=>{
  const result:{scope?:HostScope}={};
  const handle=await host.install({identity:identity(id),contributions:[],factory:context=>{result.scope=context.scope;return lifecycle();}});
  if(!result.scope)throw Error('Generated consumer did not start');return {scope:result.scope,handle};
 };
 const observability=async()=>{
  const result:{platform?:ObservabilityPlatform}={};
  const handle=await host.install({identity:identity('observability'),contributions:[{id:'observability-platform',apiVersion:'1'}],
   factory:context=>{
    const platform=createObservabilityPlatform({logDirectory:join(directory,'logs'),update:{currentVersion:'0.4.0',runtime:'native'}},{usageForScope:scope=>vault.usageForAssembly(ownerScope,scope)},context.scope);
    context.scope.defer(()=>platform.close());
    return {...platform,start:()=>{platform.start();result.platform=platform;}};
   }});
  if(!result.platform)throw Error('Generated observability did not start');return {platform:result.platform,handle};
 };
 return {directory,store,host,vault,owner,ownerScope,consumer,observability};
}

test('real Vault owner opens usage lazily; sibling views neither expose storage nor repeat schema/recovery',async t=>{
 const f=await fixture(t),a=await f.consumer('a'),b=await f.consumer('b');
 // PG installs the schema eagerly. The owner must still recover running receipts
 // exactly once on first use, never when a second consumer view opens.
 await f.store.db.exec(`CREATE SEQUENCE recovery_attempts;
  CREATE FUNCTION recovery_attempt() RETURNS trigger LANGUAGE plpgsql AS $$
   BEGIN PERFORM nextval('recovery_attempts'); RETURN NULL; END $$;
  CREATE TRIGGER recovery_attempt AFTER UPDATE ON model_usage FOR EACH STATEMENT EXECUTE FUNCTION recovery_attempt()`);
 assert.equal((await f.store.db.get('SELECT is_called FROM recovery_attempts'))!.is_called,false);
 const first=f.vault.usageForAssembly(f.ownerScope,a.scope);assert.ok(first instanceof UsageLedger);
 assert.deepEqual(Reflect.ownKeys(first),[]);
 assert.deepEqual(Object.getOwnPropertyNames(Object.getPrototypeOf(first)).sort(),['constructor','drain','operation','ready','setPrice','start','summary']);
 for(const name of ['store','db','backend','directory','prices','close'])assert.equal(name in first,false,name);
 await first.ready();
 assert.deepEqual(await f.store.db.get('SELECT last_value,is_called FROM recovery_attempts'),{last_value:1,is_called:true});
 const running=first.start('generated','generated-model','generated-running');await running.update(tokens);
 const beforeSibling=await f.store.db.get('SELECT last_value,is_called FROM recovery_attempts');
 const second=f.vault.usageForAssembly(f.ownerScope,b.scope),derived=new UsageLedger(first);
 await second.ready();
 assert.deepEqual(await f.store.db.get('SELECT last_value,is_called FROM recovery_attempts'),beforeSibling,'opening a sibling must not recover running usage');
 const receipt=(await second.summary(new Date().toISOString().slice(0,10),new Date().toISOString().slice(0,10),'UTC')).items[0];
 assert.equal(receipt.status,'running');assert.deepEqual(receipt.tokens,tokens,'opening B did not recover A as a failed run');
 await a.handle.close('disabled');
 await assert.rejects(async ()=>await derived.operation('missing'),{statusCode:503},'copying a view cannot remove its parent scope');
 await assert.rejects(async ()=>await running.finish('failed'),{statusCode:503});
 const meterB=second.start('generated','generated-model','b-running');await meterB.finish('completed');
 await f.owner.close('disabled');
 await assert.rejects(async ()=>await second.operation('missing'),{statusCode:503});
 await assert.rejects(async ()=>await meterB.update(tokens),{statusCode:503});await assert.rejects(async ()=>await meterB.finish('failed'),{statusCode:503});await assert.rejects(async ()=>await meterB.discard(),{statusCode:503});
 assert.equal((await f.store.db.get('SELECT 1 AS ok'))?.ok,1,'stopping the Vault assembly does not close a borrowed Store');
 assert.equal((await f.store.db.get('SELECT count(*) count FROM model_usage'))!.count,2);
});

test('released observability access rejects retained views and meters without stopping sibling usage',async t=>{
 const f=await fixture(t),o=await f.observability(),a=await f.consumer('a'),b=await f.consumer('b');
 const accessA=o.platform.forAssembly(a.scope),accessB=o.platform.forAssembly(b.scope),viewA=accessA.usage,viewB=accessB.usage;
 const start=viewA.start.bind(viewA);
 viewA.start=(...args)=>{
  const meter=start(...args),finish=meter.finish;
  meter.finish=async status=>await finish(status);
  return meter;
 };
 const meterA=viewA.start('generated','generated-model','a',attribution('a')),meterB=viewB.start('generated','generated-model','b',attribution('b'));
 const admitted=accessA.admittedUsage('generated','generated-model','admitted-a');admitted.modelStarted();
 await viewA.drain();
 assert.deepEqual(await f.store.db.all("SELECT json->>'operation' AS operation,json->>'status' AS status FROM model_usage ORDER BY operation"),
  ['a','admitted-a','b'].map(operation=>({operation,status:'running'})));
 const before=JSON.stringify(await f.store.db.all('SELECT json::text AS json FROM model_usage ORDER BY id'));
 accessA.release();
 await assert.rejects(async()=>viewA.drain(),{statusCode:503});
 for(const write of [()=>viewA.start('generated','generated-model','late'),async ()=>await viewA.setPrice(price),async ()=>await viewA.operation('a'),async ()=>await viewA.summary('2026-11-17','2026-11-17','UTC'),async ()=>await meterA.update(tokens),async ()=>await meterA.finish('failed'),async ()=>await meterA.discard(),()=>admitted.update(tokens),async ()=>await admitted.complete()])await assert.rejects(async()=>write(),{statusCode:503});
 assert.equal(JSON.stringify(await f.store.db.all('SELECT json::text AS json FROM model_usage ORDER BY id')),before);
 await o.handle.quiesce('restart');await meterB.update(tokens);assert.equal((await meterB.finish('completed')).status,'completed');
 assert.equal((await viewB.operation('b')).total.totalTokens,tokens.totalTokens,'accepted B drains during quiesce');
 await o.handle.close('disabled');
 await assert.rejects(async ()=>await meterB.finish('failed'),{statusCode:503});await assert.rejects(async ()=>await viewB.operation('b'),{statusCode:503});
 assert.equal((await f.store.db.get('SELECT 1 AS ok'))?.ok,1);
 const stillOwned=f.vault.usageForAssembly(f.ownerScope,b.scope);assert.equal((await stillOwned.operation('b')).items.length,1,'stopping observability did not close Vault usage');
});

test('a pending write rejected by one release cannot fail a sibling operation read',async t=>{
 const f=await fixture(t),o=await f.observability(),a=await f.consumer('a'),b=await f.consumer('b');
 const accessA=o.platform.forAssembly(a.scope),viewB=o.platform.forAssembly(b.scope).usage;
 const visible=await viewB.start('generated','generated-model','b',attribution('shared')).finish('completed');
 const pending=accessA.usage.start('generated','generated-model','a',attribution('shared')).update(tokens);
 // Both operations are in flight. Release A before its asynchronous price read returns.
 const sibling=viewB.operation('shared');
 accessA.release();
 const [result]=await Promise.all([sibling,assert.rejects(pending,{statusCode:503})]);
 assert.deepEqual(result.items,[visible]);
 assert.equal((await f.store.db.get('SELECT count(*) n FROM model_usage'))!.n,1);
});

test('a database failure still rejects both the usage write and a concurrent sibling read',async t=>{
 const f=await fixture(t),a=await f.consumer('a'),b=await f.consumer('b');
 const first=f.vault.usageForAssembly(f.ownerScope,a.scope),second=f.vault.usageForAssembly(f.ownerScope,b.scope);
 await first.ready();
 await f.store.db.exec("ALTER TABLE model_usage ADD CONSTRAINT reject_generated CHECK (json->>'operation' <> 'invalid')");
 const pending=first.start('generated','generated-model','invalid',attribution('shared')).finish('completed');
 await Promise.all([assert.rejects(pending,{code:'23514'}),assert.rejects(second.operation('shared'),{code:'23514'})]);
 assert.deepEqual((await second.operation('shared')).items,[]);
});

test('a consumer revoked during DTO copying cannot commit a late meter or price write',async t=>{
 const f=await fixture(t),a=await f.consumer('a'),b=await f.consumer('b');
 const first=f.vault.usageForAssembly(f.ownerScope,a.scope),second=f.vault.usageForAssembly(f.ownerScope,b.scope),meter=first.start('generated','generated-model','a');
 await first.drain();
 assert.equal((await f.store.db.get('SELECT count(*) n FROM model_usage'))!.n,1);
 const before=JSON.stringify(await f.store.db.all('SELECT json::text AS json FROM model_usage'));
 const lateTokens={...tokens,get inputTokens(){void a.handle.close('disabled');return tokens.inputTokens;}};
 await assert.rejects(async ()=>await meter.update(lateTokens),{statusCode:503});await a.handle.close('disabled');
 assert.equal(JSON.stringify(await f.store.db.all('SELECT json::text AS json FROM model_usage')),before);
 const latePrice={...price,get model(){void b.handle.close('disabled');return price.model;}};
 await assert.rejects(async ()=>await second.setPrice(latePrice),{statusCode:503});await b.handle.close('disabled');
 assert.equal((await f.store.db.get('SELECT count(*) count FROM model_prices'))!.count,0);
});

test('bootstrap usage meter feeds actual owner HTTP totals and price snapshots; stopped cached meters cannot write',async t=>{
 const directory=mkdtempSync(join(tmpdir(),'mote-usage-http-')),token='generated-usage-owner-token-0123456789';
 const config:ConfigurationPlatformOptions={path:join(directory,'mote.yaml'),initialDocument:{version:1,revision:0,storage:{dataDir:directory}},privateCredential:{token,tokenPath:'generated'}};
 const node=await buildApp(config,{backgroundWorker:false});t.after(async()=>{try{await node.app.close();}finally{rmSync(directory,{recursive:true,force:true});}});
 const url=await node.app.listen({host:'127.0.0.1',port:0}),day=new Date().toISOString().slice(0,10),path='/api/usage?from='+day+'&to='+day+'&timeZone=UTC';
 const headers={authorization:'Bearer '+token,'content-type':'application/json'};
 assert.equal((await fetch(url+path)).status,401);
 assert.equal((await fetch(url+'/api/usage/prices',{method:'PUT',headers:{'content-type':'application/json'},body:JSON.stringify(price)})).status,401);
 assert.equal((await node.store.db.get('SELECT count(*) count FROM model_prices'))!.count,0);
 const priced=await fetch(url+'/api/usage/prices',{method:'PUT',headers,body:JSON.stringify(price)});assert.equal(priced.status,200);
 const ledger:UsageLedger=node.observabilityAssembly.usage,meter=ledger.start('generated','generated-model','generated-http',{operationId:'generated-http',agentId:'generated-agent',moduleId:'generated-module',skillId:null});
 assert.equal((await fetch(url+'/api/usage/prices',{method:'PUT',headers,body:JSON.stringify({...price,input:999})})).status,200);
 await meter.update(tokens);assert.equal((await meter.finish('completed')).estimatedCost,2.15);
 const response=await fetch(url+path,{headers});assert.equal(response.status,200);const summary=await response.json();
 assert.equal(summary.total.runs,1);assert.equal(summary.total.costs.USD,2.15);assert.equal(summary.items[0].attribution.operationId,'generated-http');assert.equal(summary.prices[0].input,999);
 await node.observabilityPlatform.stop('disabled');
 assert.equal((await fetch(url+path,{headers})).status,503);await assert.rejects(async ()=>await meter.update(tokens),{statusCode:503});await assert.rejects(async ()=>await meter.discard(),{statusCode:503});
 assert.equal((await node.store.db.get('SELECT 1 AS ok'))?.ok,1);assert.equal((await node.store.db.get('SELECT count(*) count FROM model_usage'))!.count,1);
});
