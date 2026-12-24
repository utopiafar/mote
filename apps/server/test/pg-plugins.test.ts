import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtemp,rm} from 'node:fs/promises';
import test from 'node:test';
import {EvidenceStore} from '../src/evidence-store.js';
async function setup(t:import('node:test').TestContext){
  const dir=await mkdtemp('/tmp/mote-pg-plugins-');
  const store=await EvidenceStore.open(dir,{databaseUrl:''});
  t.after(async()=>{await store.close();await rm(dir,{recursive:true,force:true});});
  return store;
}
import {createTestScope} from './fixtures/plugin-scope.js';
import {createVaultInstanceState,bindInstanceStateCommit} from '../src/plugin-instance-state-storage.js';
import {createVaultPluginControlStore} from '../src/plugin-control-storage.js';
import {PluginCrashLoopGuard} from '../src/plugins/plugin-guardrails.js';
import {stateLimits} from '@mote/shared/plugin-contracts';

test('Cordis instance state fences concurrent keys, scope changes, quotas and rollback of joined commits',async t=>{
 const store=await setup(t),owner=createTestScope(),other=createTestScope();
 t.after(async()=>{await owner.close();await other.close();});
 const limits={...stateLimits,namespaceRecords:1};
 const state=createVaultInstanceState(store,owner.scope,()=>{},limits,['generated']);
 assert.deepEqual(Object.keys(state).sort(),['checkpoint','compareAndSet','get','list']);
 const races=await Promise.allSettled(['a','b'].map(k=>state.compareAndSet(k,null,{a:2,b:'文本'})));
 assert.equal(races.filter(r=>r.status==='fulfilled').length,1);
 assert.match(races.find(r=>r.status==='rejected')?.reason.code,/namespace_limit/);
 const [first]=await state.list();
 assert.deepEqual(await state.get(first.key),first);
 const checkpoint=await state.checkpoint();
 assert.equal(checkpoint.bytes,first.bytes+1);
 const joined=bindInstanceStateCommit(state,first.key);
 await assert.rejects(store.db.transaction(async()=>{await joined(1,{next:true});throw Error('outer');}),/outer/);
 assert.deepEqual(await state.checkpoint(),checkpoint);
 await assert.rejects(state.compareAndSet(first.key,1,true,{sourceId:'generated',syncScopeVersion:1}),{code:'condition_failed'});
 await store.db.run("INSERT INTO sources(id,kind,config_json) VALUES('generated','generated',$1)",[JSON.stringify({id:'generated',syncScopeVersion:1,enabled:true})]);
 const writes=await Promise.allSettled([2,3].map(value=>state.compareAndSet(first.key,1,value,{sourceId:'generated',syncScopeVersion:1})));
 assert.equal(writes.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(writes.find(r=>r.status==='rejected')?.reason.code,'conflict');
 assert.equal((await state.get(first.key))?.revision,2);
 assert.deepEqual(await createVaultInstanceState(store,other.scope,()=>{}).list(),[]);
 await owner.close();
 await assert.rejects(state.get(first.key),{code:'stale_scope'});
});

test('control commands serialize fresh revisions and publish an acknowledgement only on commit',async t=>{
 const store=await setup(t);
 let current=true;
 const control=createVaultPluginControlStore(store,()=>{if(!current)throw Error('retired');});
 const input={operationId:randomUUID(),expectedRevision:1};
 const observed=await createVaultPluginControlStore(store,()=>{}).observeBuild('generated');
 const apply=()=>control.saveBuild({id:'generated',packageId:'generated',installationId:'local',revision:1,
    desired:null,retired:false,observed:'stopped',blockers:[],operationId:input.operationId});
 await assert.rejects(control.command('enable',input,control.revision,async()=>{await apply();current=false;}),/retired/);
 current=true;
 assert.equal(await control.revision(),1);
 assert.deepEqual(await control.builds(),[]);
 assert.equal(observed(),undefined);
 assert.equal(await control.receipt(input.operationId),undefined);
 const race=await Promise.all([1,2].map(()=>control.command('enable',input,control.revision,apply)));
 assert.deepEqual(race.sort(),[false,true]);
 assert.equal(await control.revision(),2);
 assert.equal((await control.builds()).length,1);
 assert.deepEqual(observed(),await control.build('generated'));
 assert.deepEqual(await control.receipt(input.operationId),{kind:'enable',operationId:input.operationId,revision:2});
 await assert.rejects(control.command('disable',input,control.revision,apply),/identity conflict/);
 await assert.rejects(control.command('enable',{...input,operationId:randomUUID()},control.revision,apply),/settings changed/);
});

test('an interrupted boot is counted across restarts, a handled failure is not',async t=>{
 const {db}=await setup(t),guard=new PluginCrashLoopGuard(db);
 await guard.beginBoot('generated');
 await guard.abortBoot('generated');
 await guard.beginBoot('generated');
 assert.equal((await guard.state('generated')).consecutiveCrashes,0);
 await new PluginCrashLoopGuard(db).beginBoot('generated');
 await assert.rejects(new PluginCrashLoopGuard(db).beginBoot('generated'),/disabled/);
 assert.equal(await guard.isDisabled('generated'),true);
 await guard.reset('generated');
 await guard.beginBoot('generated');
 await guard.finishBoot('generated');
 assert.deepEqual(await guard.state('generated'),{pluginId:'generated',booting:false,disabled:false,consecutiveCrashes:0});
});

import {Context} from '@deepseek-ai/cordis';
import {PluginCenter} from '../src/plugin-center.js';
import {JobQueue} from '../src/job-queue.js';
import {GitHubPluginReleases} from '../src/plugin-release.js';

test('plugin activation runs after receipt commit and rejected builds replay without disrupting siblings',async t=>{
  const store=await setup(t),queue=new JobQueue(store),control=createVaultPluginControlStore(store,()=>{});
  const root=new Context(),dir=await mkdtemp('/tmp/mote-pg-package-');
  const center=new PluginCenter(store,queue,new GitHubPluginReleases(dir),control);
  center.agentContext=root;
  let attempts=0,disposed=0;
  try{
    const operationId=randomUUID();
    await center.registerPlugin({id:'first',packageId:'fixture.first',version:'1.0.0',name:'First',defaultEnabled:false,
      cordisPlugin:{name:'fixture.first',async apply(ctx){
        assert.equal(store.db.inTransaction,false);
        assert.ok(await control.receipt(operationId));
        ctx.effect(()=>()=>{disposed++;});
      }}});
    await center.registerPlugin({id:'bad',packageId:'fixture.bad',version:'1.0.0',name:'Bad',defaultEnabled:false,
      cordisPlugin:{name:'fixture.bad',apply(){attempts++;throw Error('activation rejected');}}});
    await center.startBuilds();
    const selection={packageId:'fixture.first',version:'1.0.0',configurationRevision:0};
    const first=await center.selectBuild('first',{operationId,expectedRevision:1,selection});
    assert.equal(first.observed,'active');
    const command={expectedRevision:1,operationId:randomUUID(),selection:{...selection,packageId:'fixture.bad'}};
    const failed=await center.selectBuild('bad',command);
    assert.equal(failed.observed,'blocked');
    assert.deepEqual(failed.blockers,['plugin_activation_failed']);
    assert.deepEqual(await center.selectBuild('bad',command),failed);
    assert.equal(attempts,1);
    assert.equal((await center.buildView('first')).observed,'active');
    assert.equal(disposed,0);
    assert.equal((await center.view()).revision,3);
  }finally{
    await center.close();await root.fiber.dispose();await queue.close();await rm(dir,{recursive:true,force:true});
  }
  assert.equal(disposed,1);
});

import {DeveloperAccessHost} from '../src/developer-access.js';
import {Connections} from '../src/connections.js';
import {SourceStore} from '../src/sources.js';

test('developer events publish only committed scoped metadata and recheck revocation after the read',async t=>{
  const store=await setup(t),connections=new Connections(store,new SourceStore(store));
  const access=new DeveloperAccessHost({store,connections});
  try{
    await connections.init();
    const endpoint=randomUUID(),id=randomUUID(),sourceId='generated';
    await store.db.run(`INSERT INTO plugin_control_state(id,item_id,kind,content_text,revision,metadata_json)
      VALUES($1,$2,'developer_delivery',$3,'pending',$4)`,['dev_del:'+id,'unavailable',endpoint,
      JSON.stringify({id,attempts:0,next_attempt_at:Date.now(),event_sequence:1})]);
    await access.init();
    const inventory=await access.inventory();
    assert.equal(inventory.deliveries[0].status,'failed');
    assert.equal(inventory.deliveries[0].lastError,'endpoint_disabled');
    const {token}=await access.mintCredential({label:'Local test',sourceIds:[sourceId]});
    const credential=connections.authenticate('Bearer '+token)!;
    const event={id:randomUUID(),sourceId,kind:'mote.note',revision:'1',occurredAt:new Date().toISOString()};
    await assert.rejects(store.db.transaction(async()=>{await access.recordPublication(event);throw Error('outer');}),/outer/);
    assert.deepEqual((await access.events(credential,{})).events,[]);
    await access.recordPublication({...event,kind:'mote.coding-session'});
    await access.recordPublication({...event,sourceId:'ungranted'});
    await access.recordPublication(event);
    await access.recordPublication({...event,revision:'2'});
    const first=await access.events(credential,{limit:'1'});
    assert.equal(first.events[0]?.material.revision,'1');
    assert.equal(first.hasMore,true);
    const last=await access.events(credential,{after:String(first.nextCursor)});
    assert.deepEqual(last.events.map(e=>e.material.revision),['2']);
    await store.db.run("INSERT INTO sources(id,kind,enabled) VALUES($1,'upload',false)",[sourceId]);
    assert.deepEqual((await access.events(credential,{})).events,[]);
    await store.db.run('UPDATE sources SET enabled=true WHERE id=$1',[sourceId]);
    const inactive=connections.assertActive.bind(connections);
    let calls=0;
    connections.assertActive=value=>{inactive(value);if(++calls===2)throw Error('just revoked');};
    await assert.rejects(access.events(credential,{}),/just revoked/);
    connections.assertActive=inactive;
    await access.revokeCredential(credential.id);
    await assert.rejects(access.events(credential,{}));
  }finally{await access.close();await connections.close();}
});

test('collector device bindings are checked again on replay, pause and revocation during PostgreSQL lookup',async t=>{
  const store=await setup(t),sources=new SourceStore(store),connections=new Connections(store,sources);
  await connections.init();t.after(()=>connections.close());
  const deviceId='generated',identity={deviceId,deviceName:'Generated',platform:'other'};
  const invite=connections.invite({serverUrl:'http://127.0.0.1:12345',label:'Generated'},'collector');
  const issued=await connections.redeem({...identity,code:invite.invitation.code});
  const credential=connections.authenticate('Bearer '+issued.token)!;
  assert.ok(credential);
  const source={id:'generated',name:'Generated',deviceId,kind:'upload',platform:'import',retention:'archive',enabled:true};
  await connections.assertSyncSource(credential,source.id,source);
  await sources.register(source);
  await connections.assertOwnSource(credential,source.id);
  const body={id:randomUUID(),deviceId,source:'note',platform:'import'};
  await connections.assertCapture(credential,body);
  await store.ingest({...body,source:'note',platform:'import',deviceId:'other',deviceName:'Other',capturedAt:'2026-10-12T00:00:00Z',durationMs:0,ocrText:'private'});
  await assert.rejects(connections.assertCapture(credential,body));
  await sources.update(source.id,{enabled:false});
  await assert.rejects(connections.assertSyncSource(credential,source.id,source));
  const get=sources.getSource.bind(sources);
  sources.getSource=async id=>{const value=await get(id);await connections.revoke(issued.credentialId);return value;};
  await assert.rejects(connections.assertOwnSource(credential,source.id));
});

test('closing a borrowed store fences a retained plugin control lease before database access', async t=>{
  const store=await setup(t),owner=createTestScope(),consumer=createTestScope();
  const {createVaultPlatformAssembly}=await import('../src/plugins/vault-platform.js');
  const vault=createVaultPlatformAssembly({dataDir:store.directory},{store});
  t.after(async()=>{await consumer.close();await owner.close();await vault.close();});
  await vault.prepare();
  const control=vault.pluginControlForAssembly(owner.scope,consumer.scope);
  assert.equal(await control.revision(),1);
  await store.close();
  await assert.rejects(async()=>control.revision(),{statusCode:503});
  assert.throws(()=>vault.pluginControlForAssembly(owner.scope,consumer.scope),{statusCode:503});
});
