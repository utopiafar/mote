import {insertMemoryRow} from '../src/memory-storage-schema.js';
import {dumpTestStore,restoreTestStore,openTestStore} from './helpers/pg-test-harness.js';
import {testPluginControl} from './fixtures/plugin-storage.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {cp,mkdtemp,rm,readFile,lstat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {randomUUID,createHash} from 'node:crypto';
import {zipSync,strToU8} from 'fflate';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {MemoryStore} from '../src/memory.js';
import {ExecutionEngine} from '../src/execution-engine.js';
import {PluginCenter} from '../src/plugin-center.js';
import {GitHubPluginReleases,type PluginManifest,type PluginReleaseTransport} from '../src/plugin-release.js';
import {memorySchema,type Memory} from '../src/memory-schema.js';
import {restoreProfile,verifiedBackup,repository as releaseRepository} from '../../../scripts/profile-lib.mjs';

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const backupScript=fileURLToPath(new URL('../../../ops/backup.ts',import.meta.url));
const takeBackup=(source:string,out:string)=>execFileSync(process.execPath,[backupScript,'--data',source,'--out',out],{stdio:'pipe'});

for(const backup of ['server','CLI'] as const)test('stopped-host '+backup+' backup and fresh restore preserve memories, invalidation state and installed fixed plugin artifacts',async t=>{
 const directory=await mkdtemp(join(tmpdir(),'mote-plugin-backup-')),source=join(directory,'source'),snapshot=join(directory,'snapshot'),target=join(directory,'restored'),store=backup==='server'?await openTestStore(source):await Store.open(source,{databaseUrl:'',maintenance:true}),memories=new MemoryStore(store),executor=new ExecutionEngine(store);
 const repository='generated-fixture/backup-service',tag='v1.0.0',commit='a'.repeat(40),payload='export default { kind: "generated-backup-service" };\n',archive=zipSync({'service.mjs':strToU8(payload)});
 const manifest:PluginManifest={
  schemaVersion:1,id:'generated.backup-service',name:'Generated backup service',version:'1.0.0',runtime:'service',entry:'service.mjs',
  archive:{asset:'service.zip',sha256:sha256(archive)},
  contributions:[{id:'generated.backup-service.ingress',version:'1',surface:'ingress',runtime:'service',entry:'service.mjs',capabilities:['source.connector']}],
  capabilities:['source.connector'],configuration:[],dependencies:[],access:['Generated fixture directory only'],
 };
 const base=`https://github.com/${repository}/releases/download/${tag}/`,transport:PluginReleaseTransport=async url=>{
  if(url.endsWith('/releases/tags/'+tag))return {bytes:strToU8(JSON.stringify({tag_name:tag,draft:false,assets:[{name:'mote-plugin.json',browser_download_url:base+'mote-plugin.json'},{name:'service.zip',browser_download_url:base+'service.zip'}]}))};
  if(url.endsWith('/commits/'+tag))return {bytes:strToU8(JSON.stringify({sha:commit}))};
  if(url===base+'mote-plugin.json')return {bytes:strToU8(JSON.stringify(manifest))};
  if(url===base+'service.zip')return {bytes:archive};
  throw Error('Unexpected generated release request');
 };
 const releases=new GitHubPluginReleases(join(source,'plugins/packages'),transport),plugins=new PluginCenter(store,executor,releases,testPluginControl(store)),instanceId=randomUUID();
 let restored:Store|undefined,restoredPlugins:PluginCenter|undefined,restoredExecutor:ExecutionEngine|undefined;
 t.after(async()=>{await restoredPlugins?.close();await restoredExecutor?.close();await restored?.close();await plugins.close();await executor.close();await store.close();await rm(directory,{recursive:true,force:true});});

 const preview=await plugins.resolve({repository,tag}),installId=randomUUID();
 await plugins.install({previewId:preview.id,expectedRevision:await plugins.revision(),operationId:installId});
 await executor.drain(['plugin-install:'+installId]);
 const pkg=(await plugins.view()).packages[0]!;assert.equal(pkg.state,'installed');
 await plugins.configure(undefined,{packageId:pkg.id,name:'Generated backup service instance',scope:'default',configuration:{},expectedRevision:await plugins.revision(),operationId:instanceId});

 const originalId=randomUUID(),at='2026-10-12T00:00:00Z';
 await store.ingest({id:originalId,deviceId:'generated-device',deviceName:'Generated',platform:'import',source:'message',capturedAt:at,durationMs:0,appId:'generated',appName:'Generated',ocrText:'Generated original telescope preference',privacy:{excluded:false,redacted:false,mode:'none'}});
 const saved:Memory=memorySchema.parse({id:randomUUID(),version:2,title:'Corrected generated telescope',statement:'The fixture uses an amber telescope.',uncertainty:'Generated only',status:'published',domain:'personal',tier:'episode',kind:'episodic',createdAt:at,evidenceIds:[originalId],evidence:[],model:'fixture',runId:'fixture',fingerprint:hash('generated-correction'),admission:{layer:'memory',reason:'Generated fixture',scope:'Generated only',attribution:'observed'}});
 await insertMemoryRow(store.db,saved.id,at,saved);
 await store.db.run("INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('memory',$1,'item',$2,'evidence','{}',now())", [saved.id,originalId]);
 await store.invalidateMemoryEvidence(originalId);
 const projected=await memories.get(saved.id);
 assert.equal(projected.status,'stale');assert.ok(projected.updatedAt);assert.equal(projected.version,saved.version);

 await plugins.close();await executor.close();await store.close();
 if(backup==='server'){
   await dumpTestStore(source,snapshot);
   // Transfer only this generated, pinned package. The CLI branch checks
   // package discovery, manifest checksums and credential exclusions.
   const relative=join('plugins','packages',preview.source.digest);
   await cp(join(source,relative),join(target,relative),{recursive:true});
   restored=await restoreTestStore(snapshot,target);
 }else{
   takeBackup(source,snapshot);
   const checked=await verifiedBackup(snapshot);
   assert.ok(checked.names.includes('plugins/packages/'+preview.source.digest+'/mote-install-lock.json'));
   assert.ok(checked.names.includes('plugins/packages/'+preview.source.digest+'/service.mjs'));
   assert.ok(!checked.names.some(name=>name.includes('credentials')||name.includes('sdk-state')));

   await restoreProfile({meta:{runtime:'native',release:releaseRepository},env:{},dataDir:target,processFile:join(directory,'absent-process')},snapshot);
   restored=await Store.open(target,{databaseUrl:'',maintenance:true});
 }
 assert.deepEqual(await new MemoryStore(restored).get(saved.id),projected,'host memory history and invalidation state restore cleanly');
 restoredPlugins=new PluginCenter(restored,restoredExecutor=new ExecutionEngine(restored),new GitHubPluginReleases(join(target,'plugins/packages')),testPluginControl(restored));
 const restoredPackage=await restoredPlugins.packageForInstance(instanceId);
 assert.equal(restoredPackage.directory,join(target,'plugins/packages',preview.source.digest));
 assert.equal(await readFile(join(restoredPackage.directory!,'service.mjs'),'utf8'),payload);

 if(backup==='CLI'){
   await restoredPlugins.close();await restoredExecutor.close();await restored.close();
   // Missing installed plugin package artifact fails closed before producing a backup.
   await rm(join(target,'plugins/packages',preview.source.digest),{recursive:true});
   assert.throws(()=>takeBackup(target,join(directory,'missing-failure')),/ENOENT|artifact/);
   await assert.rejects(lstat(join(directory,'missing-failure')),{code:'ENOENT'});
 }

});
