import {rejectPgWrites} from './fixtures/pg-writer.js';
import {openTestStore} from './helpers/pg-test-harness.js';
import {testPluginControl,testPluginStorage} from './fixtures/plugin-storage.js';
import test,{type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {zipSync,strToU8} from 'fflate';
import {PluginHost} from '../src/runtime-scope.js';
import {type ScopeIdentity} from '@mote/shared/plugin-contracts';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {GitHubPluginReleases,type PluginManifest} from '../src/plugin-release.js';
import {createPluginControlPlatform,pluginControlDeclaration,type MotePluginRegistration} from '../src/plugin-center.js';

const command=(expectedRevision:number)=>({operationId:randomUUID(),expectedRevision});
function directory(t:TestContext){const path=mkdtempSync(join(tmpdir(),'mote-c07-'));t.after(()=>rmSync(path,{recursive:true,force:true}));return path;}
function build(options:{id?:string;version?:string;replacement?:'hot'|'restart';entered?:()=>void;disposed?:()=>void;broken?:boolean}={}):MotePluginRegistration{
  const version=options.version??'1.0.0';
  return {
    id:options.id??`fixture.build@${version}`,
    packageId:'fixture.build',
    name:'Fixture build',
    version,
    defaultEnabled:false,
    seedBuild:false,
    retirable:true,
    skipInterruptedStart:true,
    restartRequired:options.replacement==='restart',
    cordisPlugin:{
      name:`fixture.build@${version}`,
      apply(ctx){
        options.entered?.();
        ctx.effect(()=>()=>{options.disposed?.();});
        if(options.broken)throw Error('generated activation failure');
      },
    },
  };
}
async function platform(path:string,builds:MotePluginRegistration[]=[],releases?:GitHubPluginReleases){
  const store=await openTestStore(path),executor=new ExecutionEngine(store),host=new PluginHost({kind:'central',id:randomUUID()});
  const control=createPluginControlPlatform({store,executor,host,releases:releases??new GitHubPluginReleases(join(path,'packages')),controlForScope:testPluginStorage(store).controlForScope},builds);
  const identity:ScopeIdentity={host:host.identity,packageId:'mote.control',installationId:'control-install',instanceId:'control-instance',activationId:randomUUID()};
  const handle=await host.install({identity,contributions:[pluginControlDeclaration],factory:control.factory});
  await control.startBuilds();
  return {store,executor,host,control,handle,plugins:control.assembly,async close(){await handle.close('shutdown');await host.close();await executor.close();await store.close();}};
}
const selection={packageId:'fixture.build',version:'1.0.0',configurationRevision:0};

// User failure: a lost response or two stale editors must not duplicate effects
// or lose the acknowledgement after reopening the same private vault.
test('control intent and receipt commit atomically; replay and CAS survive restart',async t=>{
  const path=directory(t);let store=await openTestStore(path),control=testPluginControl(store);
  const input=command(await control.revision());let applied=0;
  assert.equal(await control.command('enable',input,async ()=>await control.revision(),()=>applied++),true);
  const receipt=(await control.receipt(input.operationId))!;assert.equal(receipt.revision,2);
  assert.equal(await control.command('enable',input,async ()=>await control.revision(),()=>applied++),false);assert.equal(applied,1);
  await assert.rejects(async ()=>await control.command('disable',input,async ()=>await control.revision(),()=>{}),{statusCode:409});
  const stale=command(1);await assert.rejects(async ()=>await control.command('enable',stale,async ()=>await control.revision(),()=>{}),{statusCode:409});assert.equal(await control.receipt(stale.operationId),undefined);
  const failed=command(2);await assert.rejects(async ()=>await control.command('fail',failed,async ()=>await control.revision(),async ()=>{await store.db.run("UPDATE runtime_state SET value='99' WHERE key='plugin-center-revision'");throw Error('fixture rollback');}),/fixture rollback/);
  assert.equal(await control.revision(),2);assert.equal(await control.receipt(failed.operationId),undefined);
  await store.close();store=await openTestStore(path);t.after(async ()=>await store.close());control=testPluginControl(store);
  assert.deepEqual(await control.receipt(input.operationId),receipt);assert.equal(await control.command('enable',input,async ()=>await control.revision(),()=>applied++),false);assert.equal(applied,1);
  const expected=await control.revision(),results=await Promise.allSettled([1,2].map(()=>Promise.resolve().then(async ()=>await control.command('edit',command(expected),async ()=>await control.revision(),()=>{}))));
  assert.equal(results.filter(value=>value.status==='fulfilled').length,1);assert.equal(results.filter(value=>value.status==='rejected'&&value.reason.statusCode===409).length,1);
});

test('two actual host instances isolate lifecycles; disable retains identity and retirement preserves state ownership',async t=>{
  let starts=0,disposes=0;
  const f=await platform(directory(t),[build({entered:()=>starts++,disposed:()=>disposes++})]);t.after(()=>f.close());
  const a=await f.plugins.selectBuild('one',{...command(await f.plugins.revision()),selection});
  const b=await f.plugins.selectBuild('two',{...command(await f.plugins.revision()),selection});
  assert.equal(a.observed,'active');assert.equal(b.observed,'active');assert.notEqual(a.installationId,b.installationId);
  assert.equal(starts,2);
  const disabled=await f.plugins.selectBuild('one',{...command(a.revision),selection:null});
  assert.equal(disabled.observed,'stopped');assert.equal(disabled.installationId,a.installationId);assert.equal(disposes,1);
  assert.equal((await f.plugins.buildView('two')).observed,'active');
  const next=await f.plugins.selectBuild('one',{...command(disabled.revision),selection});
  assert.equal(next.installationId,a.installationId);assert.equal(starts,3);
  f.plugins.references=id=>id==='one'?['submitted memory operation']:[];
  const draining=await f.plugins.selectBuild('one',{...command(next.revision),selection:null});assert.equal(draining.observed,'draining');assert.ok(draining.active);
  await assert.rejects(f.plugins.retireBuild('one',command(draining.revision)),{statusCode:409});
  f.plugins.references=()=>[];
  const stopped=await f.plugins.selectBuild('one',{...command(draining.revision),selection:null});
  const retired=await f.plugins.retireBuild('one',command(stopped.revision));assert.equal(retired.retired,true);assert.equal(retired.installationId,a.installationId);
  await assert.rejects(f.plugins.selectBuild('one',{...command(retired.revision),selection}),{statusCode:409});
});

test('restart-only selection saves intent without activation and applies only in a new host startup',async t=>{
  const path=directory(t);let starts=0,f=await platform(path,[build({replacement:'restart',entered:()=>starts++})]);
  const input={...command(await f.plugins.revision()),selection};const desired=await f.plugins.selectBuild('foundation',input);
  assert.equal(desired.restartRequired,true);assert.equal(desired.active,null);assert.equal(starts,0);
  await f.plugins.selectBuild('foundation',input);assert.equal(starts,0);
  const receipt=await f.plugins.commandReceipt(input.operationId);await f.close();
  f=await platform(path,[build({replacement:'restart',entered:()=>starts++})]);t.after(()=>f.close());
  const actual=await f.plugins.buildView('foundation');assert.equal(actual.observed,'active');assert.equal(actual.installationId,desired.installationId);assert.equal(starts,1);
  assert.deepEqual(await f.plugins.commandReceipt(input.operationId),receipt);
  const pending=await f.plugins.selectBuild('foundation',{...command(actual.revision),selection:{...selection,configurationRevision:1}});
  assert.equal(pending.restartRequired,true);assert.equal(pending.active!.configurationRevision,0);assert.equal(starts,1);
  const disabled=await f.plugins.selectBuild('foundation',{...command(pending.revision),selection:null});
  const again=await f.plugins.selectBuild('foundation',{...command(disabled.revision),selection:null});
  assert.equal(again.restartRequired,true);assert.ok(again.active,'repeated stop selection cannot hot-unload a restart platform');
  await f.close();f=await platform(path,[build({replacement:'restart',entered:()=>starts++})]);
  assert.equal((await f.plugins.buildView('foundation')).observed,'stopped');assert.equal((await f.plugins.buildView('foundation')).restartRequired,false);assert.equal(starts,1);
});

test('unregistered plugin build is rejected cleanly and never starts a fiber',async t=>{
  let calls=0;
  const f=await platform(directory(t),[build({entered:()=>calls++})]);t.after(()=>f.close());
  const input={...command(await f.plugins.revision()),selection:{packageId:'fixture.missing',version:'1.0.0',configurationRevision:0}};
  await assert.rejects(f.plugins.selectBuild('one',input),{statusCode:409});
  assert.equal(calls,0);
});

function releaseFixture(path:string,hold?:{entered:()=>void;wait:Promise<void>}){
  const source=`export default { apiVersion: 1, id: 'fixture.service', sourceKinds: ['generated'], create() { return { init() {}, close() {} }; } };\n`;
  const archive=zipSync({'service.mjs':strToU8(source)}),repository='generated-fixture/control',tag='v1.0.0',base=`https://github.com/${repository}/releases/download/${tag}/`;
  const manifest:PluginManifest={
    schemaVersion:1,id:'fixture.service',name:'Fixture service',version:'1.0.0',runtime:'service',entry:'service.mjs',
    archive:{asset:'service.zip',sha256:sha256(Buffer.from(archive))},
    contributions:[{id:'fixture.service.ingress',version:'1',surface:'ingress',runtime:'service',entry:'service.mjs',capabilities:['source.connector']}],
    capabilities:['source.connector'],configuration:[{id:'log',label:'Fixture submission log',type:'text',required:true}],dependencies:[],access:['Generated private profile'],
  };
  const releases=new GitHubPluginReleases(join(path,'packages'),async url=>{
    if(url===`https://api.github.com/repos/${repository}/releases/tags/${tag}`)return {bytes:strToU8(JSON.stringify({tag_name:tag,draft:false,assets:['mote-plugin.json','service.zip'].map(name=>({name,browser_download_url:base+name}))}))};
    if(url===`https://api.github.com/repos/${repository}/commits/${tag}`)return {bytes:strToU8(JSON.stringify({sha:'a'.repeat(40)}))};
    if(url===base+'mote-plugin.json'){hold?.entered();await hold?.wait;return {bytes:strToU8(JSON.stringify(manifest))};}
    if(url===base+'service.zip')return {bytes:archive};throw Error('Unexpected external fixture URL');
  });return {releases,repository,tag};
}
async function until(check:()=>boolean|Promise<boolean>){const deadline=Date.now()+5000;while(!await check()){assert.ok(Date.now()<deadline,'controlled operation settles');await delay(5);}}

test('service package and trusted native builds expose the same control projection fields',async t=>{
  const path=directory(t),r=releaseFixture(path),f=await platform(path,[build()],r.releases);t.after(()=>f.close());
  f.plugins.connectorHost={install:async()=>{},restart:async()=>{},uninstall:async()=>{},inventory:()=>[]};
  const native=await f.plugins.selectBuild('native',{...command(await f.plugins.revision()),selection});assert.equal(native.runtime,'host');
  const preview=await f.plugins.resolve({repository:r.repository,tag:r.tag});await f.plugins.install({...command(await f.plugins.revision()),previewId:preview.id});await until(async ()=>(await f.plugins.view()).packages[0]?.state==='installed');
  const instance=await f.plugins.configure(undefined,{...command(await f.plugins.revision()),packageId:(await f.plugins.view()).packages[0]!.id,name:'Generated shared projection',scope:'default',configuration:{log:join(path,'submitted.log')}});
  await f.plugins.action(instance.id,'check',command(instance.revision));await until(async ()=>(await f.plugins.instanceView(instance.id)).observed!=='checking');await f.plugins.action(instance.id,'enable',command((await f.plugins.instanceView(instance.id)).revision));await until(async ()=>(await f.plugins.buildView(instance.id)).observed==='active');
  const service=await f.plugins.buildView(instance.id);
  assert.equal(service.runtime,'service');assert.equal(service.observed,'active');
  assert.deepEqual(Object.keys(service).sort(),Object.keys(native).sort(),'Web and Android consume one field set for both build sources');
});

test('control JSON rows are counted and a PostgreSQL receipt failure rolls intent, state and receipt back together',async t=>{
  const path=directory(t),store=await openTestStore(path);t.after(async ()=>await store.close());const control=testPluginControl(store);
  const before=await store.logicalBytes();const input=command(await control.revision());
  await control.command('select',input,async ()=>await control.revision(),async ()=>await control.saveBuild({id:'fixture',packageId:'fixture.build',installationId:randomUUID(),revision:1,desired:selection,retired:false,observed:'queued',blockers:[],operationId:input.operationId}));
  const rows=await Promise.all(['plugin_build_instance','plugin_control_receipt'].map(async kind=>({
    kind,
    bytes:Number((await store.db.get('SELECT COALESCE(SUM(pg_column_size(p)),0) AS bytes FROM plugin_control_state p WHERE kind=$1', [kind]))!.bytes),
  })));
  assert.equal(rows.length,2);assert.ok(rows.every(row=>row.bytes>128));assert.ok(await store.tableBytes('plugin_control_state')>=rows[0]!.bytes+rows[1]!.bytes);assert.ok(await store.logicalBytes()>before);
  const queued=(await control.build('fixture'))!,grown={...queued,blockers:['Generated quota detail 🌱']};
  const counted=()=>store.db.get<{bytes:number}>('SELECT sum(pg_column_size(p))::bigint AS bytes FROM plugin_control_state p');
  const originalBytes=await store.logicalBytes(),originalRows=(await counted())!.bytes;
  await control.saveBuild(grown);
  const growth=(await counted())!.bytes-originalRows;
  assert.ok(growth>0);
  const grownBytes=originalBytes+growth;
  assert.equal(await store.logicalBytes(),grownBytes,'a replacement counts exactly its PostgreSQL row growth');
  await control.saveBuild(grown);await control.saveBuild({...grown,observed:'active'});
  assert.equal(await store.logicalBytes(),grownBytes,'replaying or updating an equal-size status counts no extra bytes');
  await control.saveBuild({...grown,observed:'active',blockers:[]});
  assert.ok(await store.logicalBytes()<grownBytes,'a smaller status releases its previous payload bytes');
  const previous=(await control.build('fixture'))!,revision=await control.revision(),failed=command(revision);
  // Fail the actual receipt INSERT after the build intent has been written.
  const recover=await rejectPgWrites(store,'plugin_control_state','INSERT','plugin_control_receipt');
  await assert.rejects(async ()=>await control.command('select',failed,async ()=>await control.revision(),async ()=>await control.saveBuild({...previous,blockers:['x'.repeat(1024)]})),/Generated PostgreSQL write failure/);await recover();
  assert.deepEqual(await control.build('fixture'),previous);assert.equal(await control.revision(),revision);assert.equal(await control.receipt(failed.operationId),undefined);
});

// Descriptive metadata cannot make an unpublished implementation ready.
test('missing publication cleans its lifecycle and a failed receipt is not retried on restart',async t=>{
  const path=directory(t);let starts=0,disposed=0;
  const broken:MotePluginRegistration=build({broken:true,entered:()=>starts++,disposed:()=>disposed++});
  let f=await platform(path,[broken]);
  const result=await f.plugins.selectBuild('broken',{...command(await f.plugins.revision()),selection});
  assert.equal(result.observed,'blocked');assert.equal(result.active,null);assert.equal(starts,1);assert.equal(disposed,1);
  await f.close();f=await platform(path,[broken]);t.after(()=>f.close());
  assert.equal((await f.plugins.buildView('broken')).observed,'blocked');assert.equal(starts,1);assert.equal(disposed,1);
});

test('a release resolve returning after owner shutdown cannot persist a late preview',async t=>{
  let entered!:()=>void,release!:()=>void;
  const waiting=new Promise<void>(done=>entered=done),wait=new Promise<void>(done=>release=done);
  const path=directory(t),r=releaseFixture(path,{entered,wait});
  const f=await platform(path,[],r.releases);t.after(()=>f.close());
  const resolving=f.plugins.resolve({repository:r.repository,tag:r.tag}),rejected=assert.rejects(resolving,/quiescing/);
  await waiting;await f.handle.close('disabled');release();await rejected;
  assert.equal((await f.store.db.get("SELECT count(*) AS count FROM plugin_control_state WHERE kind='plugin_release_preview'"))!.count,0);
  assert.equal((await f.store.db.get("SELECT count(*) AS count FROM plugin_control_state WHERE kind='plugin_command'"))!.count,0);
});

test('an unstarted restart selection does not prevent hot activation while a live restart provider is preserved',async t=>{
  const path=directory(t),restart=build({replacement:'restart'}),hot:MotePluginRegistration=build({version:'1.1.0'});
  let f=await platform(path,[restart,hot]);t.after(()=>f.close());
  const pending=await f.plugins.selectBuild('foundation',{...command(await f.plugins.revision()),selection});assert.equal(pending.active,null);
  const control=testPluginControl(f.store),before=await control.build('foundation'),invalid=command(pending.revision);
  await assert.rejects(f.plugins.selectBuild('foundation',{...invalid,selection:{...selection,version:'999.0.0'}}),{statusCode:409});
  assert.deepEqual(await control.build('foundation'),before);
  assert.equal(await control.receipt(invalid.operationId),undefined);
  const active=await f.plugins.selectBuild('foundation',{...command(pending.revision),selection:{...selection,version:'1.1.0'}});
  assert.equal(active.observed,'active');assert.equal(active.restartRequired,false);assert.equal(active.active!.version,'1.1.0');assert.equal(active.installationId,pending.installationId);
  const next=await f.plugins.selectBuild('foundation',{...command(active.revision),selection});assert.equal(next.restartRequired,true);assert.equal(next.active!.version,'1.1.0');
  await f.close();f=await platform(path,[restart,hot]);assert.equal((await f.plugins.buildView('foundation')).active!.version,'1.0.0');
  const actual=await f.plugins.buildView('foundation'),deferred=await f.plugins.selectBuild('foundation',{...command(actual.revision),selection:{...selection,version:'1.1.0'}});
  assert.equal(deferred.restartRequired,true);assert.equal(deferred.active!.version,'1.0.0','an actually running restart provider is not hot-unloaded');
});
