import {ManagedPostgresRuntime} from '../src/pg-runtime.js';
import {testDatabaseUrl,dumpTestStore,restoreTestStore,openTestStore} from './helpers/pg-test-harness.js';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,linkSync,mkdirSync,mkdtempSync,readFileSync,readdirSync,realpathSync,renameSync,rmSync,symlinkSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
import {randomUUID} from 'node:crypto';
import {FILE_PART_BYTES} from '@mote/shared';
import {EvidenceStore as Store,sha256} from '../src/evidence-store.js';
import {ArchivedFileStore} from '../src/archived-files.js';
import {FileStore} from '../src/files.js';
import {SourceStore} from '../src/sources.js';
import {hashValue} from '../src/coding-conversation.js';
import {ImportStore,type ImportPreparation} from '../src/imports.js';
import {restoreProfile,verifiedBackup,repository} from '../../../scripts/profile-lib.mjs';

const backupScript=fileURLToPath(new URL('../../../ops/backup.ts',import.meta.url));
const takeBackup=(source:string,snapshot:string)=>execFileSync(process.execPath,[backupScript,'--data',source,'--out',snapshot],{stdio:'pipe'});

// The CLI must emit one native database archive alongside the file tree.
// Identify it by PostgreSQL's custom format instead of assuming its filename.
function databaseDump(directory:string){
 const files=readdirSync(directory,{withFileTypes:true}).filter(f=>f.isFile()&&f.name!=='backup-manifest.json');
 assert.equal(files.length,1);
 assert.equal(readFileSync(join(directory,files[0].name)).subarray(0,5).toString(),'PGDMP');
 return files[0].name;
}

test('restored import rebases all paths and replays a partial import without losing new evidence IDs',async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-import-backup-'))),originalDirectory=join(root,'original'),snapshot=join(root,'snapshot'),target=join(root,'restored');
 const original=await openTestStore(originalDirectory),files=new ArchivedFileStore(original),sources=new SourceStore(original);
 const cleanup:Array<()=>Promise<void>>=[];let restored:Store|undefined;t.after(async()=>{for(const close of cleanup.reverse())await close();await original.close();await restored?.close();rmSync(root,{recursive:true,force:true});});
 const parser=async({workspace,inputPaths}:ImportPreparation)=>{const rows=['first','second'].map(id=>({item:{externalId:id,revision:'v1',observedAt:'2026-09-15T12:00:00Z',title:id,text:'Synthetic preserved text '+id,kind:'file',layer:'original'},evidencePaths:inputPaths}));writeFileSync(join(workspace,'records.jsonl'),rows.map(row=>JSON.stringify(row)).join('\n'));return {summary:'Two synthetic records'};};
 const imports=new ImportStore(original,files,sources,{prepare:parser});cleanup.push(()=>imports.stop());const job=await imports.create({files:[{name:'original.txt',dataBase64:Buffer.from('synthetic source').toString('base64')}]});await imports.prepare(job.id);
 const attach=files.attach.bind(files);let fail=true;files.attach=async (id,ids)=>{if(fail&&(await original.evidence([id]))[0].provenance?.externalId==='second'){fail=false;throw Error('Synthetic interruption');}await attach(id,ids);};
 const partial=await imports.confirm(job.id);assert.equal(partial.progress.processed,1);const oldWorkspace=join(originalDirectory,'imports',job.id);writeFileSync(join(oldWorkspace,'generated-secret-script.mjs'),'synthetic original marker');
 const completed=await imports.create({files:[{name:'completed.txt',dataBase64:Buffer.from('another synthetic source').toString('base64')}]});await imports.prepare(completed.id);await imports.confirm(completed.id);
 await dumpTestStore(originalDirectory,snapshot);
 restored=await restoreTestStore(snapshot,target);const resumedIds:string[][]=[];
 const resumed=new ImportStore(restored,new ArchivedFileStore(restored),new SourceStore(restored),{prepare:async input=>{assert.ok(input.workspace.startsWith(target+'/imports/'));assert.ok(input.inputPaths.every(path=>path.startsWith(target+'/imports/')));assert.equal(readFileSync(input.inputPaths[0],'utf8'),'synthetic source');return parser(input);},onImported:async ids=>{resumedIds.push(ids);return {memoryJobId:'resumed-memory'};}});
 cleanup.push(()=>resumed.stop());const restoredJob=await resumed.get(job.id);assert.equal(restoredJob.status,'queued');assert.equal(restoredJob.processingStatus,'archived');assert.equal(restoredJob.progress.processed,0);assert.deepEqual(restoredJob.captureIds,partial.captureIds);await assert.rejects(resumed.confirm(job.id),{statusCode:409});
 assert.equal((await resumed.get(completed.id)).status,'completed');assert.equal((await resumed.confirm(completed.id)).status,'completed');assert.deepEqual(resumedIds,[]);
 assert.equal((await resumed.retry(job.id)).status,'awaiting_confirmation');const finished=await resumed.confirm(job.id);assert.equal(finished.status,'completed');assert.equal(finished.progress.duplicates,1);assert.equal(finished.progress.imported,1);assert.equal(finished.captureIds.length,2);assert.deepEqual(resumedIds,[finished.captureIds]);assert.equal((await restored.list()).items.length,4);
 await resumed.delete(job.id);assert.equal(readFileSync(join(oldWorkspace,'generated-secret-script.mjs'),'utf8'),'synthetic original marker');
});

test('current backups omit the retired empty blob directory and legacy plugin instance directories while restoring archived files and sources',async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-backup-current-plugin-'))),source=join(root,'source'),snapshot=join(root,'snapshot'),target=join(root,'restored');
 let original:Store|undefined,restored:Store|undefined,reopened:Store|undefined;
 t.after(async ()=>{await reopened?.close();await restored?.close();await original?.close();rmSync(root,{recursive:true,force:true});});
 original=await Store.open(source,{databaseUrl:'',maintenance:true});
 const archived=new ArchivedFileStore(original),file=await archived.put({name:'generated.txt',bytes:Buffer.from('Generated backup roundtrip')});
 const sources=new SourceStore(original);await sources.register({id:'generated-backup-source',name:'Generated backup source',kind:'custom',deviceId:'generated-device',platform:'import'});
 const retained=await sources.upsert('generated-backup-source',{externalId:'generated-note',revision:'v1',observedAt:'2026-10-01T00:00:00Z',kind:'message',layer:'original',text:'Generated retained source'});
 const instanceId=randomUUID(),configuration='configuration-'+sha256(instanceId),providerRelative=`plugins/instances/${instanceId}/${configuration}`,providerFile=providerRelative+'/provider.json';
 mkdirSync(join(source,providerRelative),{recursive:true});writeFileSync(join(source,providerFile),JSON.stringify({version:1,records:[]}));
 await original.close();
 takeBackup(source,snapshot);
 const dump=databaseDump(snapshot);
 assert.deepEqual(readdirSync(snapshot).sort(),['backup-manifest.json','files',dump].sort());
 const manifest=JSON.parse(readFileSync(join(snapshot,'backup-manifest.json'),'utf8'));
 assert.equal(manifest.storageEpoch,8);
 assert.equal(manifest.checksums[dump],sha256(readFileSync(join(snapshot,dump))));
 await verifiedBackup(snapshot);
 assert.equal(existsSync(join(snapshot,'blobs')),false);
 assert.equal(existsSync(join(snapshot,'plugins')),false);
 assert.equal(Object.keys(manifest.checksums).some(name=>/hindsight|plugins\/instances/i.test(name)),false);
 await restoreProfile({meta:{runtime:'native',release:repository},env:{},dataDir:target,processFile:join(root,'missing-process.json')},snapshot);
 const verify=async (store:Store)=>{assert.equal((await new ArchivedFileStore(store).read(file.id)).toString(),'Generated backup roundtrip');assert.equal((await new SourceStore(store).history('generated-backup-source','generated-note'))[0]?.captureId,retained.id);};
 restored=await Store.open(target,{databaseUrl:'',maintenance:true});await verify(restored);await restored.close();restored=undefined;
 reopened=await Store.open(target,{databaseUrl:'',maintenance:true});await verify(reopened);
});

for(const backup of ['server','CLI'] as const)test(backup+' backup restores imported originals and multipart client files through their original readers',async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-plain-backup-'))),source=join(root,'source'),snapshot=join(root,'snapshot'),target=join(root,'target');
 const original=backup==='server'?await openTestStore(source):await Store.open(source,{databaseUrl:'',maintenance:true}),sources=new SourceStore(original),archived=new ArchivedFileStore(original),files=new FileStore(original,sources);let restored:Store|undefined;const cleanup:Array<()=>Promise<void>>=[];
 t.after(async()=>{for(const close of cleanup.reverse())await close();await original.close();await restored?.close();rmSync(root,{recursive:true,force:true});});
 const imports=new ImportStore(original,archived,sources);cleanup.push(()=>imports.stop());const imported=await imports.create({files:[{name:'generated.txt',dataBase64:Buffer.from('Synthetic imported original').toString('base64')}]});
 await sources.register({id:'backup-phone',name:'Synthetic backup phone',kind:'local-files',deviceId:'phone',platform:'android',retention:'archive'});
 const bytes=Buffer.alloc(FILE_PART_BYTES+37,9),revision={sourceId:'backup-phone',previousRevision:null,item:{externalId:'generated://backup/file',revision:'v1',observedAt:'2026-09-16T00:00:00Z',title:'Synthetic multipart file',kind:'file',layer:'original',text:'',mimeType:'application/octet-stream',deleted:false},relativePath:'generated/file.bin',sizeBytes:bytes.length,sha256:sha256(bytes)};
 const session=await files.begin(revision,()=>{});for(let part=0;part<2;part++)await files.part(session.uploadId,part,bytes.subarray(part*FILE_PART_BYTES,(part+1)*FILE_PART_BYTES),()=>{});const ack=await files.commit(session.uploadId,()=>{});
 const partBase=join(files.objects,sha256(bytes));
 assert.deepEqual(readFileSync(join(partBase,'0.plain')),bytes.subarray(0,FILE_PART_BYTES));
 assert.equal((await original.db.run(`UPDATE pipeline_work_queue SET revision='running',content_text='running',
   metadata_json=metadata_json||'{"attempts":2,"available_at":12345}'::jsonb WHERE kind='file_job' AND item_id=$1`,[ack.id])).changes,1);
 if(backup==='server'){
   await dumpTestStore(source,snapshot);
   restored=await restoreTestStore(snapshot,target);
 }else{
   await imports.stop();await original.close();
   takeBackup(source,snapshot);
   const manifest=JSON.parse(readFileSync(join(snapshot,'backup-manifest.json'),'utf8'));
   assert.ok(Object.hasOwn(manifest.checksums,`files/objects/${sha256(bytes)}/0.plain`));
   assert.ok(Object.hasOwn(manifest.checksums,`files/objects/${sha256(bytes)}/1.plain`));
   assert.ok(Object.hasOwn(manifest.checksums,`files/objects/${imported.files[0].hash}/0.plain`));
   for(const path of Object.keys(manifest.checksums).filter(path=>path.startsWith('files/')))assert.deepEqual(readFileSync(join(snapshot,path)),readFileSync(join(source,path)));
   await restoreProfile({meta:{runtime:'native',release:repository},env:{},dataDir:target,processFile:join(root,'none')},snapshot);
   restored=await Store.open(target,{databaseUrl:'',maintenance:true});
 }
 const restoredSources=new SourceStore(restored),restoredArchived=new ArchivedFileStore(restored),restoredFiles=new FileStore(restored,restoredSources),restoredImports=new ImportStore(restored,restoredArchived,restoredSources);
 cleanup.push(()=>restoredImports.stop());assert.equal((await restoredArchived.read(imported.files[0].id)).toString('utf8'),'Synthetic imported original');assert.equal((await restoredImports.get(imported.id)).status,'queued');
 assert.deepEqual(Buffer.concat(await Array.fromAsync(restoredFiles.bytes(ack.id))),bytes);assert.deepEqual(Buffer.concat(await Array.fromAsync(restoredFiles.bytes(ack.id,FILE_PART_BYTES-3,FILE_PART_BYTES+3))),bytes.subarray(FILE_PART_BYTES-3,FILE_PART_BYTES+4));
 const job=(await restoredFiles.detail(ack.id)).job;assert.equal(job.state,'waiting');assert.equal(job.summary_state,'waiting');assert.equal(job.attempts,2);
 assert.equal((await restored.db.get("SELECT (metadata_json->>'available_at')::bigint available_at FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1", [ack.id]))!.available_at,12345);assert.equal(readdirSync(restoredFiles.uploads).filter(name=>name.endsWith('.session.json')).length,0);
 assert.equal((await restoredFiles.detail(ack.id)).hasOriginal,true);assert.equal((await restoredSources.history('backup-phone',revision.item.externalId)).length,1);
});

test('backups reject unsafe file entries and remove incomplete destinations',async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-backup-links-'))),source=join(root,'source'),outside=join(root,'outside');
 const store=await Store.open(source,{databaseUrl:'',maintenance:true}),archived=new ArchivedFileStore(store);
 t.after(async ()=>{await store.close();rmSync(root,{recursive:true,force:true});});
 const file=await archived.put({name:'generated.txt',bytes:Buffer.from('Generated stored content')}),target=join(store.assets.directory,file.hash,'0.plain');
 await store.close();writeFileSync(outside,'Generated unrelated content');
 for(const kind of ['symlink','dangling','hardlink','directory']){
   const snapshot=join(root,'snapshot-'+kind);
   rmSync(target,{recursive:true,force:true});
   if(kind==='symlink')symlinkSync(outside,target);
   else if(kind==='dangling')symlinkSync(join(root,'missing'),target);
   else if(kind==='hardlink')linkSync(outside,target);
   else mkdirSync(target);
   assert.throws(()=>takeBackup(source,snapshot),/Backup source links and special files are not allowed/);
   assert.equal(existsSync(snapshot),false);rmSync(target,{recursive:true,force:true});
 }
 assert.equal(readFileSync(outside,'utf8'),'Generated unrelated content');
});

test('restore format allowlist rejects traversal, credentials, unsupported suffixes and linked files',async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-backup-manifest-'))),hash='ab'.repeat(32),database=Buffer.from('Generated manifest validation fixture');
 t.after(()=>rmSync(root,{recursive:true,force:true}));writeFileSync(join(root,'mote.sqlite'),database);
 for(const name of [`files/${hash}.plain/../content-key`,`files/${hash}.plain.tmp`,`blobs/${hash}.plain`,`blobs/${hash}`,`files/${hash}.plain`,`files/objects/${hash}/0`,`files/objects/${hash}/9007199254740992.plain`,`files/objects/${hash}/00.plain`,`source-archive/${hash}/manifest.plain`,'content-key']){
   writeFileSync(join(root,'backup-manifest.json'),JSON.stringify({version:1,storageEpoch:7,checksums:{'mote.sqlite':sha256(database),[name]:sha256(database)}}));
   await assert.rejects(verifiedBackup(root),/Unsafe backup manifest entry/);
 }
 writeFileSync(join(root,'backup-manifest.json'),JSON.stringify({version:1,storageEpoch:7,checksums:{'mote.sqlite':sha256(database),[`files/objects/${hash}/0.aes`]:sha256(database)}}));
 await assert.rejects(verifiedBackup(root),/decrypt-legacy-vault\.mjs/);
 const file=`files/objects/${hash}/0.plain`;mkdirSync(join(root,'files','objects',hash),{recursive:true});
 const outside=join(root,'original');writeFileSync(outside,database);linkSync(outside,join(root,file));
 writeFileSync(join(root,'backup-manifest.json'),JSON.stringify({version:1,storageEpoch:7,checksums:{'mote.sqlite':sha256(database),[file]:sha256(database)}}));
 await assert.rejects(verifiedBackup(root),/Backup links are not allowed/);
});

test('backup rejects an old or unmarked vault without adopting its schema or leaving output',t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-backup-epoch-')));t.after(()=>rmSync(root,{recursive:true,force:true}));
 for(const epoch of [undefined,'2']){
  const source=join(root,epoch??'unmarked'),snapshot=join(root,'snapshot-'+(epoch??'unmarked'));mkdirSync(source);
  const db=new DatabaseSync(join(source,'mote.sqlite'));db.exec('CREATE TABLE captures(id TEXT PRIMARY KEY,json TEXT)');db.prepare('INSERT INTO captures VALUES(?,?)').run('generated-retained','generated original');
  if(epoch!==undefined){db.exec('CREATE TABLE settings(key TEXT PRIMARY KEY,value TEXT)');db.prepare('INSERT INTO settings VALUES(?,?)').run('backend_epoch',epoch);}db.close();
  const before=readFileSync(join(source,'mote.sqlite'));assert.throws(()=>takeBackup(source,snapshot),/Unsupported Mote vault epoch/);assert.equal(existsSync(snapshot),false);assert.deepEqual(readFileSync(join(source,'mote.sqlite')),before);
 }
});

test('Epoch 8 backup rejects retired asset formats and does not adopt bare chunk bytes',async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-backup-current-format-'))),source=join(root,'source'),store=await Store.open(source,{databaseUrl:'',maintenance:true}),archived=new ArchivedFileStore(store);
 t.after(async ()=>{await store.close();rmSync(root,{recursive:true,force:true});});
 const bytes=Buffer.from('Generated canonical asset'),file=await archived.put({name:'generated.txt',bytes}),part=join(store.assets.directory,file.hash,'0.plain');
 await store.close();
 for(const format of ['image-legacy','archive-legacy']){
  const edit=await Store.open(source,{databaseUrl:'',maintenance:true});
  try{assert.equal((await edit.db.run('UPDATE assets SET format=$1 WHERE hash=$2',[format,file.hash])).changes,1);}finally{await edit.close();}
  const snapshot=join(root,format);
  assert.throws(()=>takeBackup(source,snapshot),/Invalid asset format/);assert.equal(existsSync(snapshot),false);assert.deepEqual(readFileSync(part),bytes);
 }
 const edit=await Store.open(source,{databaseUrl:'',maintenance:true});
 try{assert.equal((await edit.db.run("UPDATE assets SET format='chunks' WHERE hash=$1",[file.hash])).changes,1);}finally{await edit.close();}
 renameSync(part,join(store.assets.directory,file.hash,'0'));const snapshot=join(root,'bare');
 assert.throws(()=>takeBackup(source,snapshot),/referenced content is missing/);assert.equal(existsSync(snapshot),false);assert.deepEqual(readFileSync(join(store.assets.directory,file.hash,'0')),bytes);
});

test('legacy source archive batches round trip through backup and restore',async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-backup-source-archive-'))),source=join(root,'source'),snapshot=join(root,'snapshot'),target=join(root,'restored'),original=await Store.open(source,{databaseUrl:'',maintenance:true});
 let restored:Store|undefined;t.after(async ()=>{await original.close();await restored?.close();rmSync(root,{recursive:true,force:true});});
 const sourceId='generated-coding-source',items=[{externalId:'generated-message',revision:'v1',observedAt:'2026-10-01T00:00:00Z',title:'Generated archive message',kind:'message' as const,layer:'original' as const,text:'Generated retained source content'}];
 const rel=`source-archive/${hashValue(sourceId)}/${hashValue(items)}.plain`,abs=join(source,rel);
 mkdirSync(join(source,'source-archive',hashValue(sourceId)),{recursive:true});writeFileSync(abs,JSON.stringify(items));
 await original.close();takeBackup(source,snapshot);const manifest=JSON.parse(readFileSync(join(snapshot,'backup-manifest.json'),'utf8'));
 assert.equal(manifest.storageEpoch,8);assert.ok(Object.hasOwn(manifest.checksums,rel));assert.deepEqual(readFileSync(join(snapshot,rel)),readFileSync(abs));
 await restoreProfile({meta:{runtime:'native',release:repository},env:{},dataDir:target,processFile:join(root,'none')},snapshot);restored=await Store.open(target,{databaseUrl:'',maintenance:true});
 assert.deepEqual(readFileSync(join(target,rel)),readFileSync(abs));
});

test('backup rejects retired source archive manifests and restores reject a missing or old backup epoch',async t=>{
 const root=realpathSync(mkdtempSync(join(tmpdir(),'mote-backup-archive-format-'))),source=join(root,'source'),store=await Store.open(source,{databaseUrl:'',maintenance:true}),folder=join(source,'source-archive','ab'.repeat(32));
 t.after(async ()=>{await store.close();rmSync(root,{recursive:true,force:true});});mkdirSync(folder,{recursive:true});writeFileSync(join(folder,'manifest.plain'),'generated retired manifest');
 await store.close();const snapshot=join(root,'invalid');assert.throws(()=>takeBackup(source,snapshot),/Invalid archive file/);assert.equal(existsSync(snapshot),false);assert.equal(readFileSync(join(folder,'manifest.plain'),'utf8'),'generated retired manifest');
 rmSync(join(folder,'manifest.plain'));takeBackup(source,snapshot);const manifest=JSON.parse(readFileSync(join(snapshot,'backup-manifest.json'),'utf8'));
 for(const storageEpoch of [undefined,2,6,7]){writeFileSync(join(snapshot,'backup-manifest.json'),JSON.stringify({...manifest,storageEpoch}));await assert.rejects(verifiedBackup(snapshot),/Unsupported backup storage epoch/);}
 const oldTarget=join(root,'old-epoch-target');mkdirSync(oldTarget);
 writeFileSync(join(snapshot,'backup-manifest.json'),JSON.stringify({...manifest,storageEpoch:6}));
 await assert.rejects(restoreProfile({meta:{runtime:'native',release:repository},env:{},dataDir:oldTarget,processFile:join(root,'none')},snapshot),/Unsupported backup storage epoch/);
 assert.deepEqual(readdirSync(oldTarget),[]);
 const dump=databaseDump(snapshot),other=join(root,'other-data'),old=await openTestStore(other);
 try{assert.equal((await old.db.run("UPDATE runtime_state SET value='2' WHERE key='backend_epoch'")).changes,1);}finally{await old.close();}
 const pg=new ManagedPostgresRuntime({dataDir:other,databaseUrl:await testDatabaseUrl(other)});
 await pg.dumpDatabase(join(snapshot,dump));
 writeFileSync(join(snapshot,'backup-manifest.json'),JSON.stringify({...manifest,checksums:{...manifest.checksums,[dump]:sha256(readFileSync(join(snapshot,dump)))}}));
 const target=join(root,'untouched');mkdirSync(target);await assert.rejects(restoreProfile({meta:{runtime:'native',release:repository},env:{},dataDir:target,processFile:join(root,'none')},snapshot),/Unsupported backup database epoch/);assert.equal(existsSync(join(target,'mote.sqlite')),false);
});
