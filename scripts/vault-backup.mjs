import {constants,createReadStream,existsSync} from 'node:fs';
import {mkdir,mkdtemp,readdir,readFile,writeFile,copyFile,rm,realpath,lstat,chmod,rename,unlink} from 'node:fs/promises';
import {resolve,join,dirname,relative,isAbsolute,basename,sep} from 'node:path';
import {tmpdir} from 'node:os';
import {createHash} from 'node:crypto';
import {safePluginBackupPath,packageFiles} from './plugin-memory-backup.mjs';
import {LEGACY_ENCRYPTION_ERROR} from '../apps/server/src/legacy-encryption-check.mjs';

// Source checkout and compiled deployments both run the same vault owner.
async function storage(){
  if(!existsSync(new URL('../apps/server/src/pg-backup.ts',import.meta.url)))return import('../apps/server/dist/pg-backup.js');
  const {tsImport}=await import('tsx/esm/api');
  return tsImport('../apps/server/src/pg-backup.ts',import.meta.url);
}
async function exists(path){
  try{await lstat(path);return true;}catch(error){if(error.code!=='ENOENT')throw error;return false;}
}
async function ordinarySource(path){
  const info=await lstat(path);
  if(!info.isFile()||info.nlink!==1||await realpath(path)!==path)throw Error('Backup source links and special files are not allowed');
}
async function copyPrivate(from,to){
  await ordinarySource(from);
  await mkdir(dirname(to),{recursive:true,mode:0o700});
  await copyFile(from,to,constants.COPYFILE_EXCL);
  await chmod(to,0o600);
}
async function archivePaths(source){
  const root=join(source,'source-archive'),paths=[];
  if(!await exists(root))return paths;
  if(!(await lstat(root)).isDirectory())throw Error('Invalid archive directory');
  for(const folder of await readdir(root,{withFileTypes:true})){
    if(!folder.isDirectory()||!/^[a-f0-9]{64}$/.test(folder.name))throw Error('Invalid archive directory');
    for(const name of await readdir(join(root,folder.name))){
      if(name.endsWith('.aes'))throw Error(LEGACY_ENCRYPTION_ERROR);
      if(!/^[a-f0-9]{64}\.plain$/.test(name))throw Error('Invalid archive file');
      paths.push('source-archive/'+folder.name+'/'+name);
    }
  }
  return paths;
}
async function vaultFiles(root,snapshot,verifyPackage,checksums,signal){
  const {FILE_PART_BYTES}=await import('@mote/shared');
  const paths=await packageFiles(root,snapshot.builds,verifyPackage);
  for(const {hash,parts,bytes,partChecksums} of snapshot.assets){
    const digest=createHash('sha256');
    let total=0;
    for(let part=0;part<parts;part++){
      const name='files/objects/'+hash+'/'+part+'.plain',path=join(root,name);
      if(checksums&&!Object.hasOwn(checksums,name))throw Error('Backup manifest does not match referenced asset parts');
      if(await exists(path.slice(0,-6)+'.aes'))throw Error(LEGACY_ENCRYPTION_ERROR);
      if(!await exists(path))throw Error('ENOENT: referenced content is missing');
      await ordinarySource(path);
      if((await lstat(path)).size!==Math.min(FILE_PART_BYTES,bytes-part*FILE_PART_BYTES))throw Error('Asset part size mismatch');
      const partDigest=createHash('sha256');
      for await(const chunk of createReadStream(path,{signal})){digest.update(chunk);partDigest.update(chunk);total+=chunk.length;}
      if(partChecksums&&partDigest.digest('hex')!==partChecksums[part])throw Error('Asset part checksum mismatch');
      paths.push(name);
    }
    if(total!==bytes||digest.digest('hex')!==hash)throw Error('Asset content checksum mismatch');
  }
  return paths;
}
async function sha(path,signal) { const hash = createHash('sha256'); for await (const chunk of createReadStream(path,{signal})) hash.update(chunk); return hash.digest('hex'); }
async function verifyManifest(backup,signal) {
  const requested=resolve(backup),rootInfo=await lstat(requested);if(!rootInfo.isDirectory()||rootInfo.isSymbolicLink())throw Error('Backup root must be an ordinary directory');
  const directory = await realpath(requested);
  const manifestPath = join(directory, 'backup-manifest.json');
  const manifestInfo=await lstat(manifestPath);if(!manifestInfo.isFile()||manifestInfo.isSymbolicLink()||manifestInfo.nlink!==1||await realpath(manifestPath)!==manifestPath)throw Error('Backup manifest links and special files are not allowed');
  if (manifestInfo.size > 16 * 1024 * 1024) throw Error('Backup manifest exceeds 16 MiB');
  const manifest = JSON.parse(await readFile(manifestPath,'utf8'));
  if (manifest.version !== 1 || !manifest.checksums || typeof manifest.checksums!=='object'||Array.isArray(manifest.checksums)) throw Error('Invalid backup manifest');
  for (const [name, hash] of Object.entries(manifest.checksums)) {
    const legacyAes =
      /^files\/objects\/[a-f0-9]{64}\/(0|[1-9][0-9]*)\.aes$/.test(name) ||
      /^source-archive\/[a-f0-9]{64}\/[a-f0-9]{64}\.aes$/.test(name) ||
      /^native-applications\/[a-f0-9]{64}\/generations\/[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}\/(manifest|0|[1-9][0-9]*)\.aes$/.test(name);
    if (legacyAes) throw Error(LEGACY_ENCRYPTION_ERROR);
    const part=/^files\/objects\/[a-f0-9]{64}\/(0|[1-9][0-9]*)\.plain$/.exec(name);
    const sourceBatch=/^source-archive\/[a-f0-9]{64}\/[a-f0-9]{64}\.plain$/.test(name);
    if (!(name === 'database.dump' || (manifest.storageEpoch===7 && name==='mote.sqlite') || sourceBatch || (part && Number.isSafeInteger(Number(part[1])) && Number.isSafeInteger(Number(part[1])*4*1024*1024)) || safePluginBackupPath(name)) || typeof hash!=='string'|| !/^[a-f0-9]{64}$/.test(hash)) throw Error('Unsafe backup manifest entry');
    const info = await lstat(join(directory, name));
    if (!info.isFile() || info.nlink !== 1 || (await realpath(join(directory, name))) !== join(directory, name)) throw Error('Backup links are not allowed');
    if (await sha(join(directory, name),signal) !== hash) throw Error('Backup checksum mismatch; active data was not changed');
  }
  if(manifest.storageEpoch!==8)throw Error('Unsupported backup storage epoch');
  if(!Object.hasOwn(manifest.checksums,'database.dump')||typeof manifest.vector!=='boolean')throw Error('Invalid backup manifest');
  return {directory,names:Object.keys(manifest.checksums),checksums:manifest.checksums,vector:manifest.vector};
}

export async function createBackup(data,output,databaseUrl='',signal=undefined){
  signal?.throwIfAborted();
  const root=resolve(data);
  if(!(await lstat(root)).isDirectory())throw Error('Expected an ordinary data directory');
  const source=await realpath(root);
  for(const name of ['mote.sqlite','mote.sqlite-wal','mote.sqlite-journal','mote.sqlite-shm']){
   if(await exists(join(source,name)))throw Error('Unsupported Mote vault epoch. Existing SQLite data was preserved untouched.');
  }
  const requestedOut = resolve(output);
  function outsideVault(path) {
    const delta = relative(source, path);
    if (!(delta === '..' || delta.startsWith('..' + sep) || isAbsolute(delta))) throw new Error('Backup destination must be outside the active vault');
  }
  outsideVault(requestedOut);
  const pidFile=join(source,'server.pid');
  try {
    await ordinarySource(pidFile);
    const pid = Number((await readFile(join(source, 'server.pid'), 'utf8')).trim());
    if (!Number.isSafeInteger(pid) || pid < 1) throw new Error('Invalid vault server.pid; inspect it before backing up');
    try { process.kill(pid, 0); throw new Error('The central node is still running. Stop it before copying a consistent database + blob backup.'); }
    catch (error) { if ((error).code !== 'ESRCH') throw error; await unlink(pidFile); }
  } catch (error) { if ((error).code !== 'ENOENT') throw error; }
  // Resolve aliases before checking containment. Exclusively create the output root so an
  // existing directory/symlink is never reused or removed by failure cleanup.
  async function canonicalParent(path) {
    try { return await realpath(path); }
    catch (error) {
      if ((error).code !== 'ENOENT') throw error;
      // A dangling alias is not a missing directory that we can safely create.
      try { if ((await lstat(path)).isSymbolicLink()) throw new Error('Backup parent links must resolve to an existing directory'); }
      catch (entryError) { if ((entryError).code !== 'ENOENT') throw entryError; }
      return join(await canonicalParent(dirname(path)), basename(path));
    }
  }
  const out = join(await canonicalParent(dirname(requestedOut)), basename(requestedOut));
  outsideVault(out);
  await mkdir(dirname(out), { recursive: true, mode: 0o700 });
  outsideVault(join(await realpath(dirname(out)), basename(out)));
  await mkdir(out, { mode: 0o700 });
  try{
    await writeFile(pidFile,String(process.pid),{mode:0o600,flag:'wx'});
    try{
      const {backupDatabase,verifyPackage,archiveName}=await storage();
      const snapshot=await backupDatabase(source,out,databaseUrl,signal);
      signal?.throwIfAborted();
      const names=[...await archivePaths(source),...await vaultFiles(source,snapshot,verifyPackage,undefined,signal)];
      const checksums={[archiveName]:await sha(join(out,archiveName),signal)};
      for(const name of names){
        signal?.throwIfAborted();
        const target=join(out,name);
        await copyPrivate(join(source,name),target);
        checksums[name]=await sha(target,signal);
      }
      await vaultFiles(out,snapshot,verifyPackage,checksums,signal);
      const manifest=JSON.stringify({version:1,storageEpoch:snapshot.storageEpoch,vector:snapshot.vector,createdAt:new Date().toISOString(),checksums},null,2);
      if(Buffer.byteLength(manifest)>16*1024*1024)throw Error('Backup manifest exceeds 16 MiB');
      signal?.throwIfAborted();
      await writeFile(join(out,'backup-manifest.json'),manifest,{mode:0o600,flag:'wx',signal});
    }finally{await unlink(pidFile);}
  }catch(error){await rm(out,{recursive:true,force:true});throw error;}
}

export async function prepareBackupRestore(backup,parent,signal){
  signal?.throwIfAborted();
  const checked=await verifyManifest(backup,signal);
  await mkdir(parent,{recursive:true,mode:0o700});
  const stage=await mkdtemp(join(await realpath(parent),'.mote-restore-'));
  try{
    for(const name of checked.names){
      signal?.throwIfAborted();
      const target=join(stage,name);
      await copyPrivate(join(checked.directory,name),target);
      if(await sha(target,signal)!==checked.checksums[name])throw Error('Backup changed while copying; active data was not changed');
    }
    const {restoreDatabaseStage,archiveName,verifyPackage}=await storage();
    const snapshot=await restoreDatabaseStage(stage,checked.vector,signal);
    const expected=new Set(await vaultFiles(stage,snapshot,verifyPackage,checked.checksums,signal));
    for(const name of checked.names)if(name!==archiveName&&!name.startsWith('source-archive/')&&!expected.has(name))
      throw Error('Backup contains an undeclared asset part or plugin file');
    await unlink(join(stage,archiveName));
    return {stage,checked};
  }catch(error){await rm(stage,{recursive:true,force:true});throw error;}
}

export async function verifiedBackup(backup){
  const {stage,checked}=await prepareBackupRestore(backup,tmpdir());
  await rm(stage,{recursive:true,force:true});
  return checked;
}

export async function publishRestore(stage,target,external='',signal){
  if(await exists(target)&&(!(await lstat(target)).isDirectory()||(await readdir(target)).length))
    throw Error('Restore requires an empty data directory; existing data is never overwritten');
  signal?.throwIfAborted();
  if(!external){
    await rename(stage,target);
    return;
  }
  // Keep the disposable local cluster outside the destination. Refuse to
  // overlay an existing profile, even if the selected database is empty.
  const owned=join(stage,'payload');
  await mkdir(owned,{mode:0o700});
  for(const name of ['files','plugins','source-archive'])if(await exists(join(stage,name)))await rename(join(stage,name),join(owned,name));
  await writeFile(join(owned,'server.pid'),String(process.pid),{flag:'wx',mode:0o600});
  await rename(owned,target);
  try{
    const {exportExternalStage}=await storage();
    await exportExternalStage(stage,external,signal);
  }catch(error){
    if(error.code==='MOTE_RESTORE_OUTCOME_UNKNOWN'){
      await unlink(join(target,'server.pid'));
      throw error;
    }
    await rename(target,owned);
    await mkdir(target,{mode:0o700});
    throw error;
  }
  await unlink(join(target,'server.pid'));
}

// A Docker volume root cannot be renamed. Work inside the empty mount and
// publish the stopped, freshly initialized database last. Roll back only
// entries that this invocation moved. Never merge with an existing vault.
export async function restoreBackup(data,backup,databaseUrl='',volume=false,signal){
  signal?.throwIfAborted();
  const target=resolve(data);
  if(!volume){
    const {stage}=await prepareBackupRestore(backup,dirname(target),signal);
    try{await publishRestore(stage,target,databaseUrl,signal);}
    finally{await rm(stage,{recursive:true,force:true});}
    return;
  }
  if(!(await lstat(target)).isDirectory()||(await readdir(target)).length)throw Error('Restore requires an empty data volume');
  const lock=join(target,'server.pid');
  await writeFile(lock,String(process.pid),{mode:0o600,flag:'wx'});
  try{
    const {stage}=await prepareBackupRestore(backup,target,signal);
    const moved=[];
    try{
      const names=['files','plugins','source-archive',...databaseUrl?[]:['pgdata']];
      for(const name of names){
        signal?.throwIfAborted();
        if(!await exists(join(stage,name)))continue;
        if(await exists(join(target,name)))throw Error('Restore volume changed during validation');
        await rename(join(stage,name),join(target,name));moved.push(name);
      }
      if(databaseUrl)await (await storage()).exportExternalStage(stage,databaseUrl,signal);
    }catch(error){
      if(error.code==='MOTE_RESTORE_OUTCOME_UNKNOWN')throw error;
      for(const name of moved.reverse())await rename(join(target,name),join(stage,name));
      throw error;
    }finally{await rm(stage,{recursive:true,force:true});}
  }finally{await unlink(lock);}
}
