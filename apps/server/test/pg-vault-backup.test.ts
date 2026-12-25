import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,mkdir,rm,readdir,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {existsSync,symlinkSync} from 'node:fs';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {ManagedPostgresRuntime,resolvePostgresBinaries} from '../src/pg-runtime.js';
import {execFileSync,spawn} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {createTestPgDatabase,openTestStore,testDatabaseUrl} from './helpers/pg-test-harness.js';
import {EvidenceStore,sha256} from '../src/evidence-store.js';
import {InstanceState} from '../src/plugin-instance-state-storage.js';
import {testScope} from './fixtures/plugin-scope.js';
import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {repository,restoreProfile} from '../../../scripts/profile-lib.mjs';

test('external backup restores into an empty database only, without credentials, and rolls back staged files on refusal',async t=>{
 const root=await mkdtemp(join(tmpdir(),'mote-external-backup-')),source=join(root,'test','data'),backup=join(root,'snapshot'),target=join(root,'target');
 const cli=(args:string[],database?:string)=>execFileSync(process.execPath,[
   fileURLToPath(new URL('../../../scripts/mote.mjs',import.meta.url)),...args,'--home',root,'--profile','test'],
   {env:{...process.env,MOTE_DATABASE_URL:'ambient-must-never-be-used',MOTE_FIXTURE_DB:database},stdio:'pipe'});
 cli(['init']);
 const metadata=join(root,'test','profile.json'),profile=JSON.parse(await readFile(metadata,'utf8'));
 await writeFile(metadata,JSON.stringify({...profile,databaseUrlEnv:'MOTE_FIXTURE_DB'}));
 const original=await openTestStore(source),empty=await createTestPgDatabase({empty:true});
 t.after(async()=>{await original.close();await empty.close();await rm(root,{force:true,recursive:true});});
 const file=await new ArchivedFileStore(original).put({name:'generated.txt',bytes:Buffer.from('retained attachment')});
 const sentinel=randomUUID();
 await original.db.run("INSERT INTO connections(id,scope,json) VALUES('test','owner',$1)",[{token:sentinel}]);
 await original.db.run("INSERT INTO runtime_state(key,value) VALUES('audio.auxiliaryAsr.apiKey',$1)",[sentinel]);
 const scope=testScope(t);
 const state=new InstanceState(original,scope,scope.assertCurrent);
 const cursor=await state.compareAndSet('cursor',null,{page:7});
 await state.compareAndSet('oauth',null,{access_token:sentinel});
 await state.compareAndSet('auth.refresh-token',null,sentinel);
 await state.compareAndSet('settings',null,{provider:{'client-secret':sentinel}});
 const databaseUrl=await testDatabaseUrl(source);
 await original.close();
 assert.throws(()=>cli(['backup','--out',backup]),/external database URL is missing/);
 cli(['backup','--out',backup],databaseUrl);
 assert.equal((await readFile(metadata,'utf8')).includes(databaseUrl),false);
 assert.deepEqual((await readdir(backup)).sort(),['backup-manifest.json','database.dump','files']);
 const payload=execFileSync('pg_restore',['--data-only','--file=-',join(backup,'database.dump')],{maxBuffer:16*1024*1024});
 assert.equal(payload.includes(sentinel),false,'credentials must be absent from the dump itself');
 const url=new URL(databaseUrl);url.pathname='/'+empty.databaseName;
 const restore=(connection:string)=>restoreProfile({meta:{runtime:'native',release:repository},env:{MOTE_DATABASE_URL:connection},dataDir:target,processFile:join(root,'absent')},backup);
 await mkdir(target);
 await assert.rejects(restore(databaseUrl),/empty external database/);
 assert.deepEqual(await readdir(target),[]);
 const sourceAgain=await openTestStore(source);
 try{
   const current=new InstanceState(sourceAgain,scope,scope.assertCurrent);
   assert.equal((await current.get('auth.refresh-token'))?.value,sentinel);
   assert.deepEqual(await current.get('cursor'),cursor);
   assert.equal((await sourceAgain.db.get("SELECT json->>'token' AS value FROM connections WHERE id='test'"))?.value,sentinel);
 }finally{await sourceAgain.close();}
 const release=await empty.db.claimCentral();
 try{
   await assert.rejects(restore(url.href),/Stop Central/);
   assert.deepEqual(await readdir(target),[]);
 }finally{await release();}
 await restore(url.href);
 assert.deepEqual(await readdir(target),['files']);
 for(let round=0;round<2;round++){
   const restored=await EvidenceStore.open(target,{databaseUrl:url.href,maintenance:true});
   try{
     assert.equal((await new ArchivedFileStore(restored).read(file.id)).toString(),'retained attachment');
     assert.equal(await restored.db.get('SELECT 1 FROM connections'),undefined);
     const recovered=new InstanceState(restored,scope,scope.assertCurrent);
     assert.deepEqual(await recovered.list(),[cursor]);
     assert.equal(await recovered.get('auth.refresh-token'),undefined);
     assert.equal(await recovered.get('settings'),undefined);
     assert.deepEqual(await restored.db.all("SELECT content_text AS key,metadata_json->>'json' AS value FROM plugin_control_state WHERE kind='plugin_instance_state'"),[{key:'cursor',value:'{"page":7}'}]);
   }finally{await restored.close();}
 }
 const dump=join(backup,'database.dump'),manifestPath=join(backup,'backup-manifest.json');
 const manifest=JSON.parse(await readFile(manifestPath,'utf8')),bad=Buffer.from('PGDMP invalid');
 manifest.checksums['database.dump']=sha256(bad);
 await writeFile(dump,bad);await writeFile(manifestPath,JSON.stringify(manifest));
 await assert.rejects(restore(url.href),/unsafe backup database/);
 assert.deepEqual(await readdir(target),['files']);
 assert.equal((await readdir(root)).some(name=>name.startsWith('.mote-restore-')),false);
});

import {createBackup} from '../../../scripts/vault-backup.mjs';

test('offline backup rejects every lost original and incorrect part metadata before publishing',async t=>{
 const root=await mkdtemp(join(tmpdir(),'generated-originals-')),source=join(root,'source'),out=join(root,'out');
 const store=await openTestStore(source),database=await testDatabaseUrl(source);
 t.after(async()=>{await store.close();await rm(root,{recursive:true,force:true});});
 const bytes=Buffer.from('generated immutable bytes'),{hash}=await new ArchivedFileStore(store).put({name:'original.txt',bytes});
 const part=join(source,'files','objects',hash,'0.plain');
 const backup=()=>createBackup(source,out,database);
 const reject=async(pattern:RegExp)=>{
   await assert.rejects(backup(),pattern);
   await assert.rejects(readdir(out),{code:'ENOENT'});
   assert.ok(await store.db.get('SELECT FROM items WHERE asset_hash=$1',[hash]));
 };
 await store.db.run("UPDATE assets SET metadata_json=$1 WHERE hash=$2",[{partChecksums:['0'.repeat(64)]},hash]);
 await reject(/part checksum/i);
 await store.db.run("UPDATE assets SET metadata_json=$1 WHERE hash=$2",[{partChecksums:[hash]},hash]);
 await rm(part);await reject(/missing/);
 await writeFile(part,Buffer.alloc(bytes.length));
 await store.db.run("UPDATE assets SET metadata_json=$1 WHERE hash=$2",[{partChecksums:[sha256(Buffer.alloc(bytes.length))]},hash]);
 await reject(/content checksum/i);
 await writeFile(part,bytes);
 await store.db.run("UPDATE assets SET metadata_json=$1 WHERE hash=$2",[{partChecksums:[hash]},hash]);
 await backup();
 const target=join(root,'target'),manifestPath=join(out,'backup-manifest.json');
 await mkdir(target);
 const manifest=JSON.parse(await readFile(manifestPath,'utf8'));
 const name='files/objects/'+hash+'/0.plain';
 const replace=async(name:string,data:Buffer)=>{
   await writeFile(join(out,name),data);
   manifest.checksums[name]=sha256(data);
   await writeFile(manifestPath,JSON.stringify(manifest));
 };
 // Even an internally consistent manifest cannot override original checksums.
 await replace(name,Buffer.alloc(bytes.length));
 await assert.rejects(restoreBackup(target,out),/part checksum/i);
 assert.deepEqual(await readdir(target),[]);
 await replace(name,bytes);
 await store.db.run('DELETE FROM assets WHERE hash=$1',[hash]);
 const runtime=new ManagedPostgresRuntime({dataDir:source,databaseUrl:database});
 await runtime.dumpDatabase(join(root,'missing.dump'),true);
 await replace('database.dump',await readFile(join(root,'missing.dump')));
 await assert.rejects(restoreBackup(target,out),/missing asset/i);
 assert.deepEqual(await readdir(target),[]);
 await rm(out,{recursive:true});
 await reject(/missing asset/i);
 assert.deepEqual(await readFile(part),bytes);
});

import {installPgEpoch8Schema,verifyVaultIdentity} from '../src/pg-schema.js';
import {Indexer,forOwnerRetrieval} from '../src/indexer.js';
import {restoreBackup} from '../../../scripts/vault-backup.mjs';

test('lexical vault remains lexical across extension installation, restore and second backup',async t=>{
 const root=await mkdtemp(join(tmpdir(),'generated-lexical-')),source=join(root,'source'),out=join(root,'out'),target=join(root,'target');
 const empty=await createTestPgDatabase({empty:true});
 t.after(async()=>{await empty.close();await rm(root,{recursive:true,force:true});});
 const url=new URL(await testDatabaseUrl(join(root,'seed')));url.pathname='/'+empty.databaseName;
 await installPgEpoch8Schema(empty.db,{hasPgVector:false});await verifyVaultIdentity(empty.db,source,true);
 assert.equal(await empty.db.get("SELECT FROM pg_extension WHERE extname='vector'"),undefined);
 await empty.db.exec('CREATE EXTENSION vector');
 const store=await EvidenceStore.open(source,{databaseUrl:url.href,embeddingEnabled:true});
 const indexer=new Indexer(store,{model:'generated',baseUrl:'http://127.0.0.1:1',apiKey:''});
 let calls=0;
 t.mock.method(indexer,'embed',async()=>{calls++;return [1,2];});
 try{
   const sources=new SourceStore(store),files=new FileStore(store,sources);
   try{
     await sources.register({id:'generated',kind:'custom',name:'Generated',deviceId:'generated',platform:'import'});
     const segments=['first','second','third'].map((text,i)=>({text,startMs:i*1000,endMs:(i+1)*1000}));
     await files.transcriptRevision('generated',{externalId:'recording',kind:'file',title:'Generated',deleted:false,observedAt:'2026-10-01T00:00:00Z',document:{contentRole:'transcript'}},
       'first\nsecond\nthird',{durationMs:3000,coverage:'full',engine:'generated',segments},()=>{});
     const pending=await files.pendingIndex('generated');
     assert.equal(pending.length,3);
     assert.equal(await files.indexFailed(pending[0].id),true);
     assert.equal(await files.skipIndex(pending[1].id),true);
     assert.equal(await files.indexed(pending[2].id,[1,0],'generated'),true);
     assert.deepEqual(await files.pendingIndex('generated'),[]);
   }finally{await files.close();}
   const result=await indexer.search(forOwnerRetrieval({query:'generated'}));
   assert.equal(calls,0);assert.equal(result.retrieval.mode,'lexical');assert.equal(result.retrieval.reason,'vector_unavailable');
 }finally{await indexer.close();await store.close();}
 await createBackup(source,out,url.href);
 await restoreBackup(target,out);
 const restored=await EvidenceStore.open(target);
 try{assert.equal((await restored.db.get("SELECT format_type(atttypid,NULL) t FROM pg_attribute WHERE attrelid='items'::regclass AND attname='embedding'"))?.t,'real[]');}
 finally{await restored.close();}
 const external=await createTestPgDatabase({empty:true});
 try{
   const destination=new URL(url);destination.pathname='/'+external.databaseName;
   await restoreBackup(join(root,'external'),out,destination.href);
   assert.equal(await external.db.get("SELECT FROM pg_extension WHERE extname='vector'"),undefined,'a lexical dump does not require vector on an empty external target');
 }finally{await external.close();}
 await createBackup(target,join(root,'again'));
 for(const directory of [out,join(root,'again')])assert.equal(JSON.parse(await readFile(join(directory,'backup-manifest.json'),'utf8')).vector,false);
});

test('a cancelled backup releases the managed cluster and never publishes a snapshot',async t=>{
 const root=await mkdtemp(join(tmpdir(),'mote-interrupted-')),source=join(root,'source'),out=join(root,'backup');
 t.after(()=>rm(root,{recursive:true,force:true}));
 await (await EvidenceStore.open(source)).close();
 const controller=new AbortController();
 controller.abort();
 await assert.rejects(createBackup(source,out,'',controller.signal),{name:'AbortError'});
 assert.deepEqual(await readdir(root),['source']);
 const tools=join(root,'tools'),marker=join(root,'dumping'),bin=resolvePostgresBinaries().binDir;
 await mkdir(tools);
 for(const name of ['postgres','initdb','pg_ctl','pg_isready','pg_restore','psql'])symlinkSync(join(bin,name),join(tools,name));
 await writeFile(join(tools,'pg_dump'),'#!/bin/sh\ntouch "$DUMP_MARKER"\nexec sleep 20\n',{mode:0o700});
 const child=spawn(process.execPath,['--input-type=module','-e',`
   import {backupProfile} from './scripts/profile-lib.mjs';
   await backupProfile({meta:{runtime:'native'},env:{},profile:'test',dataDir:process.argv[1]},process.argv[2]);
 `,source,out],{cwd:repository,stdio:'ignore',env:{HOME:root,PATH:process.env.PATH,TMPDIR:tmpdir(),MOTE_PG_BIN_DIR:tools,DUMP_MARKER:marker}});
 const closed=once(child,'close');
 try{
   for(let i=0;i<500&&!existsSync(marker)&&child.exitCode===null;i++)await delay(20);
   assert.ok(existsSync(marker),'managed database reached pg_dump');
 }finally{child.kill('SIGTERM');await closed;}
 assert.equal(child.signalCode,null);
 assert.notEqual(child.exitCode,0);
 for(const path of [out,join(source,'server.pid'),join(source,'pgdata','postmaster.pid')])assert.equal(existsSync(path),false,path);
 await createBackup(source,out);
 assert.ok(existsSync(join(out,'backup-manifest.json')));
});

test('managed startup refuses unbound originals and existing unmarked databases without changing bytes',async t=>{
 const root=await mkdtemp(join(tmpdir(),'unpaired-')),source=join(root,'source'),bytes=Buffer.from('generated original');
 const objects=join(source,'files','objects',sha256(bytes)),part=join(objects,'0.plain');
 t.after(()=>rm(root,{force:true,recursive:true}));
 await mkdir(objects,{recursive:true});await writeFile(part,bytes);
 const reopen=async()=>{const store=await EvidenceStore.open(source,{maintenance:true});try{await store.assets.sweep();}finally{await store.close();}};
 await assert.rejects(reopen(),{code:'MOTE_PG_VAULT_MISMATCH'});
 assert.deepEqual(await readFile(part),bytes);
 assert.equal(existsSync(join(source,'files','.vault-id')),false);
 const existing=join(root,'existing'),store=await EvidenceStore.open(existing);
 await store.db.run("DELETE FROM runtime_state WHERE key='vault-id'");
 await store.close();await rm(join(existing,'files','.vault-id'));
 await assert.rejects(async()=>{await (await EvidenceStore.open(existing)).close();},{code:'MOTE_PG_VAULT_MISMATCH'});
});

test('rollback of first schema installation leaves no orphan marker and allows a clean retry',async t=>{
 const root=await mkdtemp(join(tmpdir(),'binding-')),empty=await createTestPgDatabase({empty:true});
 t.after(async()=>{await empty.close();await rm(root,{force:true,recursive:true});});
 await assert.rejects(empty.db.transaction(async()=>{
   await installPgEpoch8Schema(empty.db,{directory:root});
   throw Error('generated rollback');
 }),/generated rollback/);
 assert.equal(existsSync(join(root,'files','.vault-id')),false);
 await installPgEpoch8Schema(empty.db,{directory:root});
 await verifyVaultIdentity(empty.db,root);
});

for(const damage of ['metadata','import reference'] as const)test('snapshot refuses a broken archived original '+damage,async t=>{
 const root=await mkdtemp(join(tmpdir(),'archive-binding-')),source=join(root,'source'),out=join(root,'out');
 const store=await openTestStore(source),database=await testDatabaseUrl(source);
 t.after(async()=>{await store.close();await rm(root,{force:true,recursive:true});});
 const bytes=Buffer.from('generated original'),file=await new ArchivedFileStore(store).put({name:'generated.txt',bytes});
 if(damage==='metadata')await store.db.run('UPDATE items SET metadata_json=$2 WHERE id=$1',[file.id,{...file,hash:sha256(Buffer.from('other'))}]);
 else{
   const id=randomUUID();
   await store.db.run('INSERT INTO runtime_state(key,value) VALUES ($1,$2)',['import_job:'+id,JSON.stringify({id,status:'completed',files:[file]})]);
   await store.db.run('DELETE FROM items WHERE id=$1',[file.id]);
 }
 await assert.rejects(createBackup(source,out,database),/archived original/i);
 assert.equal(existsSync(out),false);
 assert.deepEqual(await readFile(join(source,'files','objects',file.hash,'0.plain')),bytes);
});

test('aborting the staging utility removes volume locks and leaves an immediate retry possible',async t=>{
 const root=await mkdtemp(join(tmpdir(),'generated-restore-')),source=join(root,'source'),out=join(root,'backup'),target=join(root,'target');
 t.after(()=>rm(root,{recursive:true,force:true}));
 await (await EvidenceStore.open(source)).close();
 await createBackup(source,out);
 const tools=join(root,'tools'),bin=resolvePostgresBinaries().binDir,marker=join(root,'restoring');
 await mkdir(tools);await mkdir(target);
 for(const name of ['postgres','initdb','pg_ctl','pg_isready','pg_dump','psql'])symlinkSync(join(bin,name),join(tools,name));
 await writeFile(join(tools,'pg_restore'),`#!/bin/sh
touch "${marker}"
exec sleep 2
`,{mode:0o700});
 const before=process.env.MOTE_PG_BIN_DIR;process.env.MOTE_PG_BIN_DIR=tools;
 try{
   const controller=new AbortController();
   const interrupted=assert.rejects(restoreBackup(target,out,'',true,controller.signal),{name:'AbortError'});
   for(let i=0;i<500&&!existsSync(marker);i++)await delay(20);
   controller.abort();await interrupted;
   assert.ok(existsSync(marker),'cancel during pg_restore');
   assert.deepEqual(await readdir(target),[]);
 }finally{if(before===undefined)delete process.env.MOTE_PG_BIN_DIR;else process.env.MOTE_PG_BIN_DIR=before;}
 // Exercise the real native CLI signal path, including cleanup before exit.
 await rm(marker);
 const child=spawn(process.execPath,['--input-type=module','-e',`
   import {restoreProfile,repository} from './scripts/profile-lib.mjs';
   await restoreProfile({meta:{runtime:'native',release:repository},env:{},dataDir:process.argv[1],processFile:process.argv[3]},process.argv[2]);
 `,target,out,join(root,'absent')],{cwd:repository,stdio:['ignore','ignore','pipe'],env:{HOME:root,PATH:process.env.PATH,TMPDIR:tmpdir(),MOTE_PG_BIN_DIR:tools}});
 let errors='';child.stderr.on('data',chunk=>errors+=chunk.toString());
 const done=once(child,'close');
 try{
   for(let i=0;i<500&&!existsSync(marker)&&child.exitCode===null;i++)await delay(20);
   assert.ok(existsSync(marker),errors);
 }finally{child.kill('SIGTERM');await done;}
 assert.equal(child.signalCode,null);assert.notEqual(child.exitCode,0);
 assert.equal((await readdir(root)).some(name=>name.startsWith('.mote-restore-')),false);
 assert.deepEqual(await readdir(target),[]);
 await restoreBackup(target,out,'',true);
 await (await EvidenceStore.open(target)).close();
});

for(const mode of ['occupied','unknown','unknown-volume','after-three','before-three','after-guard-text'] as const)test('external publication at the final utility boundary: '+mode,async t=>{
 const root=await mkdtemp(join(tmpdir(),'generated-publication-')),source=join(root,'source'),out=join(root,'backup'),target=join(root,'target');
 const empty=await createTestPgDatabase({empty:true});
 const url=new URL(await testDatabaseUrl(source));url.pathname='/'+empty.databaseName;
 t.after(async()=>{await empty.close();await rm(root,{recursive:true,force:true});});
 const store=await openTestStore(source),bytes=Buffer.from('generated exact bytes');
 const file=await new ArchivedFileStore(store).put({name:'generated.txt',bytes});
 await store.close();
 await createBackup(source,out,await testDatabaseUrl(source));
 const bin=resolvePostgresBinaries().binDir,tools=join(root,'tools');
 await mkdir(tools);await mkdir(target);
 for(const name of ['postgres','initdb','pg_ctl','pg_isready','pg_dump'])symlinkSync(join(bin,name),join(tools,name));
 for(const name of ['pg_restore','psql'])await writeFile(join(tools,name),`#!/bin/sh
set -e
case "$2" in
  postgres:/*|postgresql:/*)
    ${mode==='occupied'?`"${bin}/psql" -X -d "$2" -c 'CREATE TABLE intervening (v int)'`:mode==='before-three'?'exit 3':`"${bin}/${name}" "$@"; ${mode==='after-guard-text'?'echo MOTE_RESTORE_NOT_EMPTY >&2; ':''}exit ${mode==='after-three'?'3':'2'}`}
  ;;
esac
exec "${bin}/${name}" "$@"
`,{mode:0o700});
 const before=process.env.MOTE_PG_BIN_DIR;
 process.env.MOTE_PG_BIN_DIR=tools;
 try{
   const restore=restoreBackup(target,out,url.href,mode==='unknown-volume');
   if(mode==='before-three'){
     await assert.rejects(restore,/External database restore failed/);
     assert.deepEqual(await readdir(target),[]);
     assert.equal(await empty.db.get("SELECT FROM pg_tables WHERE tablename='runtime_state'"),undefined);
   }else if(mode==='occupied'){
     await assert.rejects(restore,/empty external database/);
     assert.deepEqual(await readdir(target),[]);
     assert.ok(await empty.db.get("SELECT FROM pg_tables WHERE tablename='intervening'"));
     assert.equal(await empty.db.get("SELECT FROM pg_tables WHERE tablename='runtime_state'"),undefined);
   }else{
     await assert.rejects(restore,{code:'MOTE_RESTORE_OUTCOME_UNKNOWN',binding:'matched'});
     assert.deepEqual(await readdir(target),['files']);
     const recovered=await EvidenceStore.open(target,{databaseUrl:url.href});
     try{assert.deepEqual(await new ArchivedFileStore(recovered).read(file.id),bytes);}
     finally{await recovered.close();}
   }
 }finally{if(before===undefined)delete process.env.MOTE_PG_BIN_DIR;else process.env.MOTE_PG_BIN_DIR=before;}
});

test('first binding rejects a leftover source archive even when objects are empty',async t=>{
 const root=await mkdtemp(join(tmpdir(),'archive-unbound-')),empty=await createTestPgDatabase({empty:true});
 t.after(async()=>{await empty.close();await rm(root,{force:true,recursive:true});});
 const batch=join(root,'source-archive',randomUUID());
 await mkdir(batch,{recursive:true});await writeFile(join(batch,'original'),'generated');
 await assert.rejects(installPgEpoch8Schema(empty.db,{directory:root}),{code:'MOTE_PG_VAULT_MISMATCH'});
 assert.equal(await readFile(join(batch,'original'),'utf8'),'generated');
 assert.equal((await empty.db.get("SELECT to_regclass('runtime_state') AS installed"))?.installed,null);
});

for(const damage of ['none','truncated','different'] as const)test('interrupted vault publication only recovers matching durable proof: '+damage,async t=>{
 const root=await mkdtemp(join(tmpdir(),'interrupted-binding-')),empty=await createTestPgDatabase({empty:true});
 t.after(async()=>{await empty.close();await rm(root,{force:true,recursive:true});});
 const {PgTransaction}=await import('../src/pg-database.js');
 // Simulate interruption after SQL COMMIT by dropping the publication callback.
 const hook=t.mock.method(PgTransaction.prototype,'afterCommit',()=>{});
 await installPgEpoch8Schema(empty.db,{directory:root});hook.mock.restore();
 const marker=join(root,'files','.vault-id'),pending=marker+'.pending';
 const id=String((await empty.db.get("SELECT value FROM runtime_state WHERE key='vault-id'"))!.value);
 assert.equal(existsSync(marker),false);
 assert.equal(await readFile(pending,'utf8'),id);
 if(damage!=='none'){
   await writeFile(pending,damage==='different'?randomUUID():id.slice(0,8));
   await assert.rejects(installPgEpoch8Schema(empty.db,{directory:root}),{code:'MOTE_PG_VAULT_MISMATCH'});
   assert.equal(existsSync(marker),false);
   await writeFile(pending,id);
 }
 await installPgEpoch8Schema(empty.db,{directory:root});
 assert.equal(await readFile(marker,'utf8'),id);assert.equal(existsSync(pending),false);
 await rm(marker);
 await assert.rejects(installPgEpoch8Schema(empty.db,{directory:root}),{code:'MOTE_PG_VAULT_MISMATCH'});
});

test('a short first marker write fails before SQL commit and permits retry',async t=>{
 const root=await mkdtemp(join(tmpdir(),'short-binding-')),empty=await createTestPgDatabase({empty:true});
 t.after(async()=>{await empty.close();await rm(root,{force:true,recursive:true});});
 const {default:fs}=await import('node:fs'),{syncBuiltinESMExports}=await import('node:module');
 const write=fs.writeFileSync;
 let injected=false;
 const hook=t.mock.method(fs,'writeFileSync',(...args:Parameters<typeof write>)=>{
   if(typeof args[0]==='number'&&typeof args[1]==='string'&&args[1].length===36){
     injected=true;args[1]=args[1].slice(0,8);
   }
   return write(...args);
 });
 syncBuiltinESMExports();
 try{await assert.rejects(installPgEpoch8Schema(empty.db,{directory:root}),{code:'MOTE_PG_VAULT_MISMATCH'});}
 finally{hook.mock.restore();syncBuiltinESMExports();}
 assert.ok(injected);
 assert.equal((await empty.db.get("SELECT to_regclass('runtime_state') AS installed"))?.installed,null);
 assert.deepEqual(await readdir(join(root,'files')),[]);
 await installPgEpoch8Schema(empty.db,{directory:root});
 await verifyVaultIdentity(empty.db,root);
});
