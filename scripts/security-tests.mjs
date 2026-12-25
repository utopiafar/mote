import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, rm, stat, symlink, link, readdir, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { execFile } from 'node:child_process';
import {register} from 'tsx/esm/api';
import {FILE_PART_BYTES} from '@mote/shared';
import { createHash } from 'node:crypto';
import { repository, verifiedBackup, restoreProfile } from './profile-lib.mjs';

register();
const {ManagedPostgresRuntime}=await import('../apps/server/src/pg-runtime.ts');
const {PgDatabase}=await import('../apps/server/src/pg-database.ts');
const {installPgEpoch8Schema}=await import('../apps/server/src/pg-schema.ts');
const {validateChunkMetadata}=await import('../apps/server/src/assets.ts');
const run = promisify(execFile);

async function withVault(dataDir,action,init=false){
  const runtime=await new ManagedPostgresRuntime({dataDir,databaseUrl:''}).start();
  const db=new PgDatabase(runtime.poolConfig);
  try{
    if(init)await installPgEpoch8Schema(db,{directory:dataDir,hasPgVector:runtime.hasPgVector});
    return await action(db);
  }finally{try{await db.close();}finally{await runtime.stop();}}
}

async function asset(db,hash,bytes,parts=1){
  await db.run('INSERT INTO assets(hash,bytes,parts) VALUES($1,$2,$3)',[hash,bytes,parts]);
  await db.run("INSERT INTO asset_references(owner_type,owner_id,role,asset_hash) VALUES('capture',$1,'original',$1)",[hash]);
}
async function deleteAsset(db,hash){
  await db.run('DELETE FROM asset_references WHERE asset_hash=$1',[hash]);
  await db.run('DELETE FROM assets WHERE hash=$1',[hash]);
}

async function fixture(action) {
  const directory = await mkdtemp(join(tmpdir(), 'mote-security-fixture-'));
  try { await action(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}
async function vault(directory, hash = createHash('sha256').update('generated blob').digest('hex')) {
  const source = join(directory, 'vault');
  await mkdir(join(source, 'blobs'), { recursive: true, mode: 0o700 });
  await withVault(source,db=>asset(db,hash,Buffer.byteLength('generated blob')),true);
  const partPath=join(source,'files','objects',hash,'0.plain');
  if (/^[a-f0-9]{64}$/.test(hash)){await mkdir(join(source,'files','objects',hash),{recursive:true,mode:0o700});await writeFile(partPath,'generated blob');}
  return { source, hash, partPath };
}
async function currentAsset(source,hash,parts,suffixes=parts.map(()=>'.plain')){
  await mkdir(join(source,'files','objects',hash),{recursive:true});
  for(const [index,bytes] of parts.entries())await writeFile(join(source,'files','objects',hash,index+suffixes[index]),bytes);
  await withVault(source,db=>asset(db,hash,Buffer.concat(parts).length,parts.length));
}
const backup = (source, out) => run(process.execPath, [join(repository, 'ops/backup.ts'), '--data', source, '--out', out], { timeout: 15000, env:{...process.env,MOTE_DATABASE_URL:''} });

test('backup makes private files and preserves only the database and ordinary referenced chunks', async () => fixture(async directory => {
  const { source, hash } = await vault(directory), out = join(directory, 'snapshot');
  await writeFile(join(source, 'access-token'), 'synthetic-owner-token');
  await backup(source, out);
  assert.deepEqual((await readdir(out)).sort(), ['backup-manifest.json', 'database.dump', 'files']);
  assert.equal((await stat(out)).mode & 0o777, 0o700);
  for (const name of ['database.dump', 'backup-manifest.json', `files/objects/${hash}/0.plain`]) assert.equal((await stat(join(out, name))).mode & 0o777, 0o600);
  assert.equal(await readFile(join(out, 'files','objects', hash,'0.plain'), 'utf8'), 'generated blob');
}));

test('malicious database blob paths cannot overwrite files outside the snapshot', async () => fixture(async directory => {
  const { source } = await vault(directory, '../../sentinel'), out = join(directory, 'exports', 'snapshot');
  await mkdir(join(directory, 'exports'));
  await writeFile(join(directory, 'sentinel'), 'attacker-directed overwrite');
  await writeFile(join(directory, 'exports', 'sentinel'), 'keep existing file');
  await assert.rejects(backup(source, out), /Invalid asset metadata/);
  await assert.rejects(lstat(out), { code: 'ENOENT' });
  assert.equal(await readFile(join(directory, 'exports', 'sentinel'), 'utf8'), 'keep existing file');
}));

test('backup refuses linked blobs and leaves existing output directories untouched', async () => fixture(async directory => {
  const { source, partPath } = await vault(directory), out = join(directory, 'snapshot');
  await mkdir(out); await writeFile(join(out, 'sentinel'), 'keep');
  await assert.rejects(backup(source, out));
  assert.equal(await readFile(join(out, 'sentinel'), 'utf8'), 'keep');
  const secret = join(source, 'access-token'); await writeFile(secret, 'synthetic-owner-token');
  await rm(partPath); await symlink(secret, partPath);
  await assert.rejects(backup(source, join(directory, 'linked-blob')), /links and special files/);
  await rm(partPath); await link(secret, partPath);
  await assert.rejects(backup(source, join(directory, 'hardlinked-blob')), /links and special files/);
  await symlink(out, join(directory, 'linked-output'));
  await assert.rejects(backup(source, join(directory, 'linked-output')));
  assert.equal(await readFile(join(out, 'sentinel'), 'utf8'), 'keep');
}));

test('backup containment rejects dot-dot names and symlink aliases into the active vault', async () => fixture(async directory => {
  const { source } = await vault(directory);
  await assert.rejects(backup(source, join(source, '..snapshot')), /outside the active vault/);
  await assert.rejects(backup(source, join(source, '..\\snapshot')), /outside the active vault/);
  await symlink(source, join(directory, 'alias'));
  await assert.rejects(backup(source, join(directory, 'alias', 'snapshot')), /outside the active vault/);
  await assert.rejects(backup(source, join(directory, 'alias', 'new-parent', 'snapshot')), /outside the active vault/);
  assert.deepEqual((await readdir(source)).sort(), ['blobs', 'files', 'pgdata']);
}));

test('backup includes private file originals, excludes workspaces, and restores checksum-verified files',async()=>fixture(async directory=>{
  const {source}=await vault(directory),out=join(directory,'snapshot'),original=Buffer.from('synthetic plain original'),hash=createHash('sha256').update(original).digest('hex');
  await currentAsset(source,hash,[original],['.plain']);await writeFile(join(source,'files','unreferenced'),'do not copy');
  await mkdir(join(source,'imports','synthetic'),{recursive:true});await writeFile(join(source,'imports','synthetic','script.mjs'),'throw new Error("synthetic generated script")');
  const job={id:'synthetic',status:'importing',workspace:join(source,'imports','synthetic'),inputs:[{path:join(source,'imports','synthetic','input.txt')}],captureIds:['retained-evidence-id'],progress:{total:2,processed:1,imported:1,duplicates:0},preview:{count:2},manifestHash:'old-manifest'};
  await withVault(source,db=>db.run("INSERT INTO runtime_state(key,value) VALUES('import_job:synthetic',$1)",[JSON.stringify(job)]));
  const file=`files/objects/${hash}/0.plain`;
  await backup(source,out);assert.deepEqual((await readdir(out)).sort(),['backup-manifest.json','database.dump','files']);assert.deepEqual(await readdir(join(out,'files')),['objects']);
  assert.equal((await stat(join(out,'files'))).mode&0o777,0o700);assert.equal((await stat(join(out,file))).mode&0o777,0o600);
  const checked=await verifiedBackup(out);assert.ok(checked.names.includes(file));
  const target=join(directory,'restored');await restoreProfile({meta:{runtime:'native',release:repository},env:{},dataDir:target,processFile:join(directory,'absent-process.json')},out);assert.deepEqual(await readFile(join(target,file)),original);assert.equal((await stat(join(target,file))).mode&0o777,0o600);
  const readJob=async db=>JSON.parse((await db.get("SELECT value FROM runtime_state WHERE key='import_job:synthetic'")).value);
  const saved=await withVault(target,readJob);
  assert.equal(saved.status,'queued');assert.equal(saved.processingStatus,'archived');assert.equal(saved.failurePhase,'prepare');assert.equal(saved.workspace,undefined);assert.equal(saved.inputs,undefined);assert.equal(saved.manifestHash,undefined);assert.equal(saved.preview,undefined);assert.equal(saved.progress.processed,0);assert.deepEqual(saved.captureIds,['retained-evidence-id']);
  assert.equal((await withVault(source,readJob)).status,'importing');
  await writeFile(join(out,file),'changed');await assert.rejects(verifiedBackup(out),/checksum mismatch/);
}));

test('backup rejects unsafe file-original hashes and links just as it rejects image links',async()=>fixture(async directory=>{
  const {source}=await vault(directory);
  await withVault(source,db=>asset(db,'../token',1));
  await assert.rejects(backup(source,join(directory,'bad-file-hash')),/Invalid asset metadata/);
  const hash='a'.repeat(64);
  await withVault(source,db=>deleteAsset(db,'../token'));
  await currentAsset(source,hash,[Buffer.from('generated')]);
  const file=join(source,'files','objects',hash,'0.plain');await rm(file);await writeFile(join(source,'secret'),'synthetic token');await symlink(join(source,'secret'),file);await assert.rejects(backup(source,join(directory,'linked-file')),/links and special files/);
}));

test('backup preserves current plain chunks and processing history while recovering only interrupted stages',async()=>fixture(async directory=>{
  const {source}=await vault(directory),out=join(directory,'snapshot'),original=Buffer.from('synthetic sealed import bytes'),parts=[Buffer.alloc(FILE_PART_BYTES,42),Buffer.from('synthetic sealed part one')];
  const hash=createHash('sha256').update(Buffer.concat(parts)).digest('hex');
  const originalHash=createHash('sha256').update(original).digest('hex');await currentAsset(source,originalHash,[original],['.plain']);await currentAsset(source,hash,parts,['.plain','.plain']);
  await mkdir(join(source,'files','uploads','pending'),{recursive:true});await writeFile(join(source,'files','uploads','pending','0'),'uncommitted staging');
  await writeFile(join(source,'file-processing.json'),'synthetic processing credentials');
  const job={capture_id:'running',state:'running',summary_state:'running',stage:'align',attempts:3,available_at:12345,policy_json:'{"profile":"generated"}',trace_json:'{"event":"generated"}'};
  await withVault(source,async db=>{
    await db.exec(`INSERT INTO file_uploads(id,source_id,mime,bytes,state) VALUES('pending','fixture','text/plain',1,'pending');
      INSERT INTO file_parts(upload_id,idx,bytes,hash) VALUES('pending',0,1,'fixture');
      INSERT INTO usage_events(id,kind,json) VALUES('usage','audio','{"audio_ms":3456}');
      INSERT INTO item_outputs(id,item_id,kind,metadata_json) VALUES
        ('artifact','done','file_artifact','{"preserved":true}'),('review','done','file_review','{"approved":true}');`);
    for(const {capture_id,state,summary_state,...metadata} of [job,
      {capture_id:'done',state:'succeeded',summary_state:'succeeded',stage:'indexed',attempts:2,available_at:999},
      {capture_id:'blocked',state:'blocked',summary_state:'blocked',stage:'transcribe',attempts:1,available_at:555}]){
      await db.run("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json) VALUES($1,$2,'file_job',$3,$4,$5)",
        ['job:'+capture_id,capture_id,state,summary_state,metadata]);
    }
    for(const [id,state,attempts,artifact_id] of [['running','running',2,'cached'],['done','succeeded',1,'artifact']]){
      await db.run("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json) VALUES($1,$2,'file_step','fingerprint',$3,$4)",
        ['step:'+id,id,state,{state,attempts,artifact_id}]);
    }
  });
  await backup(source,out);const checked=await verifiedBackup(out);
  for(const name of [`files/objects/${originalHash}/0.plain`,`files/objects/${hash}/0.plain`,`files/objects/${hash}/1.plain`])assert.ok(checked.names.includes(name));
  assert.deepEqual((await readdir(join(out,'files'))).sort(),['objects']);
  await assert.rejects(lstat(join(out,'file-processing.json')),{code:'ENOENT'});
  const target=join(directory,'restored'),profile={meta:{runtime:'native',release:repository},env:{},dataDir:target,processFile:join(directory,'absent-process.json')};await restoreProfile(profile,out);
  assert.deepEqual(await readFile(join(target,'files','objects',originalHash,'0.plain')),original);
  for(const [index,bytes] of parts.entries())assert.deepEqual(await readFile(join(target,'files','objects',hash,index+'.plain')),bytes);
  for(const path of [target,join(target,'files'),join(target,'files','objects'),join(target,'files','objects',hash)])assert.equal((await stat(path)).mode&0o777,0o700);
  for(const name of checked.names.filter(name=>name!=='database.dump'))assert.equal((await stat(join(target,name))).mode&0o777,0o600);
  assert.equal((await stat(join(target,'pgdata'))).mode&0o777,0o700);
  await assert.rejects(lstat(join(target,'database.dump')),{code:'ENOENT'});
  const readJob=async(db,id)=>{
    const {metadata_json,...row}=await db.get("SELECT item_id AS capture_id,revision AS state,content_text AS summary_state,metadata_json FROM pipeline_work_queue WHERE kind='file_job' AND item_id=$1",[id]);
    return {...row,...metadata_json};
  };
  await withVault(target,async restored=>{
    assert.deepEqual(await readJob(restored,'running'),{...job,state:'waiting',summary_state:'waiting'});
    assert.equal((await readJob(restored,'done')).state,'succeeded');
    assert.equal((await readJob(restored,'blocked')).state,'blocked');
    const step=await restored.get("SELECT revision,content_text,metadata_json FROM pipeline_work_queue WHERE id='step:running'");
    assert.deepEqual(step,{revision:'fingerprint',content_text:'waiting',metadata_json:{state:'waiting',attempts:2,artifact_id:'cached'}});
    assert.equal((await restored.get("SELECT content_text FROM pipeline_work_queue WHERE id='step:done'")).content_text,'succeeded');
    for(const table of ['file_uploads','file_parts'])assert.equal((await restored.get(`SELECT COUNT(*) n FROM ${table}`)).n,0);
    assert.equal((await restored.get("SELECT json FROM usage_events WHERE id='usage'")).json.audio_ms,3456);
    assert.deepEqual((await restored.get("SELECT metadata_json FROM item_outputs WHERE id='artifact'")).metadata_json,{preserved:true});
    assert.deepEqual((await restored.get("SELECT metadata_json FROM item_outputs WHERE id='review'")).metadata_json,{approved:true});
  });
  await withVault(source,async untouched=>{
    assert.deepEqual(await readJob(untouched,'running'),job);
    assert.equal((await untouched.get('SELECT COUNT(*) n FROM file_parts')).n,1);
  });
  await assert.rejects(restoreProfile(profile,out),/empty data directory/);assert.deepEqual(await readFile(join(target,'files','objects',originalHash,'0.plain')),original);
  await writeFile(join(out,'files','objects',hash,'1.plain'),'changed part');await assert.rejects(verifiedBackup(out),/checksum mismatch/);
}));

test('backup rejects invalid part counts, linked parts and missing committed bytes without leaving partial output',async()=>fixture(async directory=>{
  const {source}=await vault(directory),hash='c'.repeat(64);await mkdir(join(source,'files','objects',hash),{recursive:true});
  await withVault(source,db=>asset(db,hash,1));
  for(const [index,parts] of [-1,Math.ceil(Number.MAX_SAFE_INTEGER/FILE_PART_BYTES)+1,1.5,'invalid',null].entries()){
    const out=join(directory,'invalid-'+index);
    assert.throws(()=>validateChunkMetadata({hash,parts,bytes:1,format:'chunks'}),/Invalid asset metadata/);
    const update=withVault(source,db=>db.run("UPDATE assets SET parts=$1 WHERE hash=$2",[parts,hash]));
    if(Number.isInteger(parts)&&parts<=2147483647){
      await update;
      await assert.rejects(backup(source,out),/Invalid asset metadata/);
    }else await assert.rejects(update,error=>['22003','22P02','23502'].includes(error.code));
    await assert.rejects(lstat(out),{code:'ENOENT'});
  }
  await withVault(source,async db=>{await db.run('UPDATE assets SET parts=1 WHERE hash=$1',[hash]);await asset(db,'../secret',1);});
  await assert.rejects(backup(source,join(directory,'bad-hash')),/Invalid asset metadata/);
  await withVault(source,db=>deleteAsset(db,'../secret'));
  const missing=join(directory,'missing');await assert.rejects(backup(source,missing),/ENOENT/);await assert.rejects(lstat(missing),{code:'ENOENT'});
  await writeFile(join(source,'secret'),'synthetic token');await symlink(join(source,'secret'),join(source,'files','objects',hash,'0.plain'));await assert.rejects(backup(source,join(directory,'linked')),/links and special files/);
  await rm(join(source,'files','objects',hash,'0.plain'));await link(join(source,'secret'),join(source,'files','objects',hash,'0.plain'));await assert.rejects(backup(source,join(directory,'hardlinked')),/links and special files/);
}));

test('restore only accepts canonical bounded file part paths before touching the destination',async()=>fixture(async directory=>{
  const {source}=await vault(directory),out=join(directory,'snapshot'),target=join(directory,'untouched'),hash='d'.repeat(64);await backup(source,out);
  const manifest=JSON.parse(await readFile(join(out,'backup-manifest.json'),'utf8'));await mkdir(target);await writeFile(join(target,'sentinel'),'keep');
  for(const name of [`files/objects/${hash}/128`,`files/objects/${hash}/-1`,`files/objects/${hash}/01`,`files/objects/${hash}/0.0`,`files/objects/${hash}/0/extra`,`files/objects/${hash}/../secret`,`files/uploads/${hash}/0`,`imports/${hash}/script.mjs`]){
    await writeFile(join(out,'backup-manifest.json'),JSON.stringify({...manifest,checksums:{...manifest.checksums,[name]:hash}}));
    await assert.rejects(restoreProfile({meta:{runtime:'native',release:repository},env:{},dataDir:target,processFile:join(directory,'none')},out),/Unsafe backup manifest entry/);assert.equal(await readFile(join(target,'sentinel'),'utf8'),'keep');
  }
}));


test('verified restore requires exactly the database-declared referenced parts',async()=>fixture(async directory=>{
  const {source,hash}=await vault(directory),out=join(directory,'snapshot');await backup(source,out);
  const path=`files/objects/${hash}/0.plain`,manifestPath=join(out,'backup-manifest.json'),manifest=JSON.parse(await readFile(manifestPath,'utf8'));
  const missing={...manifest,checksums:{...manifest.checksums}};delete missing.checksums[path];
  await writeFile(manifestPath,JSON.stringify(missing));await assert.rejects(verifiedBackup(out),/does not match referenced asset parts/);
  const extra=`files/objects/${hash}/1.plain`;await writeFile(join(out,extra),'generated extra');
  await writeFile(manifestPath,JSON.stringify({...manifest,checksums:{...manifest.checksums,[extra]:createHash('sha256').update('generated extra').digest('hex')}}));
  await assert.rejects(verifiedBackup(out),/undeclared asset part/);
  const encrypted=`files/objects/${hash}/0.aes`;await writeFile(join(out,encrypted),'generated unsupported format');
  await writeFile(manifestPath,JSON.stringify({...manifest,checksums:{...manifest.checksums,[encrypted]:createHash('sha256').update('generated unsupported format').digest('hex')}}));
  await assert.rejects(verifiedBackup(out),/decrypt-legacy-vault\.mjs/);
  await writeFile(manifestPath,JSON.stringify(manifest));assert.ok((await verifiedBackup(out)).names.includes(path));
}));
