import { DatabaseSync, backup } from 'node:sqlite';
import { constants, createReadStream } from 'node:fs';
import { mkdir, readdir, readFile, writeFile, copyFile, rm, realpath, lstat, chmod } from 'node:fs/promises';
import { resolve, join, relative, dirname, basename, isAbsolute, sep } from 'node:path';
import { createHash } from 'node:crypto';
import {pluginMemoryBackup} from '../scripts/plugin-memory-backup.mjs';
import {LEGACY_ENCRYPTION_ERROR,hasLegacyEncryptedSqliteState} from '../apps/server/src/legacy-encryption-check.mjs';

const args = process.argv.slice(2);
const usage = 'Stop the central node first. Usage: npm run backup -- --data ./data --out /absolute/new-backup-directory';
if (args.includes('--help')) { console.info(usage + '\nBacks up storage epoch 7 SQLite, referenced chunked originals, source archive batches, processing layers and checksums. Older vaults require their matching older binary or a stopped full-directory backup; legacy encrypted vaults must first be decrypted with ops/decrypt-legacy-vault.mjs. Import scripts/workspaces and tokens/keys are excluded; unfinished imports must be analyzed again after restore.'); process.exit(0); }
function argument(name: string, fallback?: string) {
  const index = args.indexOf(name);
  if (index < 0 && fallback !== undefined) return fallback;
  if (index < 0 || !args[index + 1] || args[index + 1].startsWith('--')) throw new Error(usage);
  return args[index + 1];
}
const source = await realpath(resolve(argument('--data', 'data')));
const requestedOut = resolve(argument('--out'));
function outsideVault(path: string) {
  const delta = relative(source, path);
  if (!(delta === '..' || delta.startsWith('..' + sep) || isAbsolute(delta))) throw new Error('Backup destination must be outside the active vault');
}
outsideVault(requestedOut);
try {
  const pid = Number((await readFile(join(source, 'server.pid'), 'utf8')).trim());
  if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid vault server.pid; inspect it before backing up');
  try { process.kill(pid, 0); throw new Error('The central node is still running. Stop it before copying a consistent database + blob backup.'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; }
} catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
// Resolve aliases before checking containment. Exclusively create the output root so an
// existing directory/symlink is never reused or removed by failure cleanup.
async function canonicalParent(path: string): Promise<string> {
  try { return await realpath(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    // A dangling alias is not a missing directory that we can safely create.
    try { if ((await lstat(path)).isSymbolicLink()) throw new Error('Backup parent links must resolve to an existing directory'); }
    catch (entryError) { if ((entryError as NodeJS.ErrnoException).code !== 'ENOENT') throw entryError; }
    return join(await canonicalParent(dirname(path)), basename(path));
  }
}
const out = join(await canonicalParent(dirname(requestedOut)), basename(requestedOut));
outsideVault(out);
await mkdir(dirname(out), { recursive: true, mode: 0o700 });
outsideVault(join(await realpath(dirname(out)), basename(out)));
await mkdir(out, { mode: 0o700 });
const checksums: Record<string, string> = {};
async function sum(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}
async function ordinarySource(path: string) {
  const info = await lstat(path);
  if (!info.isFile() || info.nlink !== 1 || await realpath(path) !== path) throw new Error('Backup source links and special files are not allowed');
}
async function selectedContentPath(base: string): Promise<string> {
  // Always detect legacy .aes before accepting .plain so mixed-format states fail closed.
  try { await lstat(join(source, base + '.aes')); throw new Error(LEGACY_ENCRYPTION_ERROR); }
  catch (aesError) { if ((aesError as NodeJS.ErrnoException).code !== 'ENOENT') throw aesError; }
  const path = base + '.plain';
  try { await lstat(join(source, path)); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      throw Object.assign(new Error(`ENOENT: referenced content is missing: ${base}`), { code: 'ENOENT' });
    }
    throw error;
  }
  await ordinarySource(join(source, path));
  return path;
}
try {
  await ordinarySource(join(source, 'mote.sqlite'));
  const db = new DatabaseSync(join(source, 'mote.sqlite'), { readOnly: true });
  try {
    const hasTableSrc=(name:string)=>!!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
    const hasSettings=hasTableSrc('settings');
    const hasRuntimeState=hasTableSrc('runtime_state');
    const isV2=hasTableSrc('schema_meta')&&db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get()?.value==='2';
    const isEpoch7=(hasRuntimeState&&db.prepare("SELECT value FROM runtime_state WHERE key='backend_epoch'").get()?.value==='7')
      ||(hasSettings&&db.prepare("SELECT value FROM settings WHERE key='backend_epoch'").get()?.value==='7');
    if(!isV2&&!isEpoch7)throw new Error('Unsupported Mote vault epoch. Back up older vaults with their matching older binary or a stopped full-directory copy. Existing source data was preserved.');
    if(hasLegacyEncryptedSqliteState(db))throw new Error(LEGACY_ENCRYPTION_ERROR);
    const assets=hasTableSrc('asset_references')
      ? db.prepare('SELECT hash,parts,format FROM assets WHERE hash IN (SELECT hash FROM asset_references)').all() as {hash:string;parts:number;format:string}[]
      : hasTableSrc('assets')
        ? db.prepare('SELECT hash,parts,format FROM assets').all() as {hash:string;parts:number;format:string}[]
        : [];
    const pluginMemory=await pluginMemoryBackup(source,db);
    const paths:string[]=[];
    for(const asset of assets){
      if(!/^[a-f0-9]{64}$/.test(asset.hash)||!Number.isSafeInteger(asset.parts)||asset.parts<0||asset.parts>Math.ceil(Number.MAX_SAFE_INTEGER/(4*1024*1024)))throw new Error('Invalid asset metadata');
      if(asset.format!=='chunks')throw new Error('Invalid asset format; epoch 7 requires chunked originals');
      for(let part=0;part<asset.parts;part++)paths.push(await selectedContentPath(`files/objects/${asset.hash}/${part}`));
    }
    // Restored databases are data, never authority to read arbitrary vault files.
    try{for(const folder of await readdir(join(source,'source-archive'))){if(!/^[a-f0-9]{64}$/.test(folder))throw new Error('Invalid archive directory');for(const name of await readdir(join(source,'source-archive',folder))){if(/^[a-f0-9]{64}\.aes$/.test(name))throw new Error(LEGACY_ENCRYPTION_ERROR);if(!/^[a-f0-9]{64}\.plain$/.test(name))throw new Error('Invalid archive file');paths.push('source-archive/'+folder+'/'+name);}}}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
    for(const path of paths)await ordinarySource(join(source,path));
    await backup(db, join(out, 'mote.sqlite'));
    await chmod(join(out, 'mote.sqlite'), 0o600);
    // Workspaces contain generated programs, not authoritative evidence. Reconstruct inputs
    // from archived originals and obtain a fresh reviewed manifest after restoration.
    const snapshot = new DatabaseSync(join(out, 'mote.sqlite'));
    try {
      snapshot.exec('PRAGMA journal_mode=DELETE; PRAGMA foreign_keys=ON; BEGIN IMMEDIATE');
      const hasTable=(name:string)=>!!snapshot.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
      try{
        // Upload staging is excluded. Clients open new sessions from their own durable queues.
        if(hasTable('file_uploads'))snapshot.exec('DELETE FROM file_uploads');
        if(hasTable('asset_pins'))snapshot.exec('DELETE FROM asset_pins');
        if(hasTable('assets')&&hasTable('asset_references'))snapshot.exec('DELETE FROM assets WHERE hash NOT IN (SELECT hash FROM asset_references)');
        if(hasTable('file_parts'))snapshot.exec('DELETE FROM file_parts');
        if(hasTable('file_jobs'))snapshot.exec("UPDATE file_jobs SET state='waiting' WHERE state='running'; UPDATE file_jobs SET summary_state='waiting' WHERE summary_state='running'");
        if(hasTable('pipeline_work_queue'))snapshot.exec("UPDATE pipeline_work_queue SET revision='waiting' WHERE kind='file_job' AND revision='running'; UPDATE pipeline_work_queue SET content_text='waiting' WHERE kind='file_job' AND content_text='running'");
        if(hasTable('file_steps'))snapshot.exec("UPDATE file_steps SET state='waiting' WHERE state='running'");
        // A lease belongs to the original running host, never to the restored vault.
        // Keep attempts/deadlines and completed steps; domain recovery decides whether
        // interrupted work can resume. Interactive model calls are never replayed.
        if(hasTable('execution_steps'))snapshot.exec("UPDATE execution_steps SET lease_until=0,fence=NULL WHERE state='running'");
        if(hasTable('run_execution_owners'))snapshot.exec('DELETE FROM run_execution_owners');
        if(hasTable('runtime_state')){
          const jobs = snapshot.prepare("SELECT key,value AS json FROM runtime_state WHERE key LIKE 'import_job:%'").all() as {key:string;json:string}[];
          for (const row of jobs) {
            const job=JSON.parse(row.json);
            delete job.workspace;delete job.inputs;
            if(job.status!=='completed'){
              delete job.manifestHash;
              job.status=job.blockedArchive?'failed':'queued';job.processingStatus=job.blockedArchive?'blocked':'archived';job.failurePhase='prepare';
              job.progress={total:0,processed:0,imported:0,duplicates:0};delete job.preview;delete job.dispositions;
              if(!job.blockedArchive)job.error='Restored backup: original files are retained. Analyze this import again and review a new preview before continuing.';
            }
            snapshot.prepare('UPDATE runtime_state SET value=? WHERE key=?').run(JSON.stringify(job),row.key);
          }
        }
        if(hasTable('import_jobs')){
          const jobs = snapshot.prepare('SELECT id,json FROM import_jobs').all() as {id:string;json:string}[];
          for (const row of jobs) {
            const job=JSON.parse(row.json);
            delete job.workspace;delete job.inputs;
            if(job.status!=='completed'){
              delete job.manifestHash;
              job.status=job.blockedArchive?'failed':'queued';job.processingStatus=job.blockedArchive?'blocked':'archived';job.failurePhase='prepare';
              job.progress={total:0,processed:0,imported:0,duplicates:0};delete job.preview;delete job.dispositions;
              if(!job.blockedArchive)job.error='Restored backup: original files are retained. Analyze this import again and review a new preview before continuing.';
            }
            snapshot.prepare('UPDATE import_jobs SET json=? WHERE id=?').run(JSON.stringify(job),row.id);
          }
        }
        snapshot.exec('COMMIT');
      }catch(error){if(snapshot.isTransaction)snapshot.exec('ROLLBACK');throw error;}
    }finally{snapshot.close();}
    for(const path of paths){
      await mkdir(dirname(join(out,path)),{recursive:true,mode:0o700});
      await copyFile(join(source,path),join(out,path),constants.COPYFILE_EXCL);
      await chmod(join(out,path),0o600);checksums[path]=await sum(join(out,path));
    }
    for(const path of pluginMemory.paths){
      await ordinarySource(join(source,path));await mkdir(dirname(join(out,path)),{recursive:true,mode:0o700});await copyFile(join(source,path),join(out,path),constants.COPYFILE_EXCL);await chmod(join(out,path),0o600);checksums[path]=await sum(join(out,path));
    }
    // SQLite backup includes committed WAL pages. Copying only the .db bytes
    // would lose acknowledged provider operations after an interrupted exit.
    for(const path of pluginMemory.databases){
      await ordinarySource(join(source,path));await mkdir(dirname(join(out,path)),{recursive:true,mode:0o700});const providerDb=new DatabaseSync(join(source,path),{readOnly:true});try{await backup(providerDb,join(out,path));}finally{providerDb.close();}await chmod(join(out,path),0o600);checksums[path]=await sum(join(out,path));
    }
  } finally { db.close(); }
  checksums['mote.sqlite'] = await sum(join(out, 'mote.sqlite'));
  await writeFile(join(out, 'backup-manifest.json'), JSON.stringify({ version: 1, storageEpoch:7, createdAt: new Date().toISOString(), checksums, note: 'Storage epoch 7 referenced chunked originals and source archive batches use the .plain format. Fixed installed plugin package artifacts are included alongside the SQLite vault. Endpoint credentials, model profiles, unrelated HOME credential stores, import workspaces/scripts and access tokens are excluded. A later owner-started Central follows existing execution recovery and current authorization. Unfinished imports require fresh analysis and preview. Rely on OS/volume encryption for data at rest, and restore model/connector credentials separately.' }, null, 2), { mode: 0o600, flag: 'wx' });
  console.info(`Consistent vault backup written to ${out}. Restore into an empty data directory.`);
} catch (error) { await rm(out, { recursive: true, force: true }); throw error; }
