import {discardImportPreview} from './import-recovery.js';
import type {InternalJob} from './imports.js';
import {assetPartChecksums,durableAssetHashes,validateChunkMetadata,UnsupportedAssetFormat} from './assets.js';
import {mkdtemp,rm} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {PgDatabase} from './pg-database.js';
import {ManagedPostgresRuntime} from './pg-runtime.js';
import {emptyExternalVault,storedVectorType,verifyVaultIdentity,installPgEpoch8Schema,PG_EPOCH8_VERSION} from './pg-schema.js';
import type {BuildInstance} from './plugins/plugin-control-store.js';
import {GitHubPluginReleases} from './plugin-release.js';

export const archiveName='database.dump';

async function checkEpoch(db:PgDatabase) {
  const version=String(PG_EPOCH8_VERSION);
  if(!await db.get("SELECT 1 WHERE to_regclass('public.runtime_state') IS NOT NULL")||
    !await db.get(`SELECT 1 FROM runtime_state WHERE key IN ('backend_epoch','schema_version')
      AND value=$1 AND NOT EXISTS (SELECT FROM runtime_state WHERE key='content-key-id')
      HAVING count(*)=2`,[version]))throw Error('Unsupported backup database epoch');
}

async function contents(db:PgDatabase) {
  if(await db.get(`SELECT FROM (${durableAssetHashes}) refs
    WHERE NOT EXISTS(SELECT FROM assets WHERE hash=refs.h) LIMIT 1`))throw Error('Missing asset for a durable original');
  // Readers resolve attachment and import IDs via ArchivedFileStore.get
  // and use the returned JSON digest. Check both identities in the dump,
  // including references whose item (and thus asset_hash) disappeared.
  if(await db.get(`WITH originals AS (
      SELECT id,asset_hash,metadata_json,deleted_at,privacy_excluded FROM items WHERE kind='archived_file'
    ), refs AS (
      SELECT content_text id,metadata_json->>'hash' hash FROM file_control_state WHERE kind='capture_file'
      UNION ALL
      SELECT f->>'id',f->>'hash' FROM
        (SELECT value FROM runtime_state WHERE starts_with(key,'import_job:')) jobs,
        LATERAL jsonb_array_elements(jobs.value::jsonb->'files') f
    )
    SELECT FROM originals o JOIN assets a ON a.hash=o.asset_hash
      WHERE o.metadata_json->>'id' IS DISTINCT FROM o.id OR o.metadata_json->>'hash' IS DISTINCT FROM a.hash
        OR o.metadata_json->'sizeBytes' IS DISTINCT FROM to_jsonb(a.bytes)
    UNION ALL
    SELECT FROM refs r LEFT JOIN originals o ON r.id=o.id
      WHERE o.asset_hash IS NULL OR o.deleted_at IS NOT NULL OR o.privacy_excluded OR r.hash IS DISTINCT FROM o.asset_hash
    LIMIT 1`))throw Error('Missing or inconsistent archived original');
  const rows=await db.all<{hash:string;parts:number;bytes:number;format:string;metadata_json:string}>(`SELECT hash,parts,bytes,format,metadata_json::text FROM assets
    ORDER BY hash`);
  try{for(const asset of rows)validateChunkMetadata(asset);}
  catch(error){
    if(error instanceof UnsupportedAssetFormat)throw Error('Invalid asset format',{cause:error});
    throw error;
  }
  const builds=(await db.all<{metadata_json:BuildInstance}>(
    "SELECT metadata_json FROM plugin_control_state WHERE kind='plugin_build_instance' ORDER BY control_seq")).map(row=>row.metadata_json);
  return {assets:rows.map(asset=>({...asset,partChecksums:assetPartChecksums(asset)})),builds};
}

// The state contract reserves credentials for private configuration. Also
// exclude earlier OAuth records, scalar credential slots and nested fields
// from the portable snapshot. Leave unrelated cursors and revisions intact.
const credentialField='(access[-_]?token|refresh[-_]?token|api[-_]?key|password|secret|client[-_]?secret|private[-_]?key|authorization|credentials?|token)';

// Only the scratch copy is changed. Never install or upgrade a schema on the source.
// ImportStore owns reconstruction and the reviewed-preview transition on next boot.
async function prepareOfflineCopy(db:PgDatabase) {
  await db.transaction(async tx=>{
    await tx.exec(`
      DELETE FROM runtime_state WHERE key='vault-id';
      DELETE FROM file_uploads;
      DELETE FROM asset_pins;
      DELETE FROM assets WHERE hash NOT IN (${durableAssetHashes});
      DELETE FROM connections;
      DELETE FROM runtime_state WHERE starts_with(key,'audio.auxiliaryAsr.');
      DELETE FROM plugin_control_state WHERE kind='plugin_release_preview';
      DELETE FROM plugin_control_state WHERE kind='plugin_instance_state' AND
        (content_text IN ('slack','notion') OR content_text ~* '(^|[.:/_-])${credentialField}$'
          OR metadata_json->>'json' ~* '"${credentialField}"[[:space:]]*:');
      UPDATE plugin_control_state SET metadata_json=metadata_json#-'{package,directory}'
        WHERE kind='plugin_build_instance' AND metadata_json->>'kind'='package';
    `);
    for(const row of await tx.all<{key:string;value:string}>("SELECT key,value FROM runtime_state WHERE starts_with(key,'import_job:')")){
      const job=JSON.parse(row.value) as InternalJob;
      if(job.status!=='completed')discardImportPreview(job);
      const {workspace,inputs,...offline}=job;
      await tx.run('UPDATE runtime_state SET value=$2 WHERE key=$1',[row.key,JSON.stringify(offline)]);
    }
  });
}

export function verifyPackage(root:string,build:NonNullable<BuildInstance['package']>){
  const digest=build.view.source.digest;
  new GitHubPluginReleases(join(root,'plugins','packages')).verifyInstalled(join(root,'plugins','packages',digest),digest,build.manifest,true);
}

async function loadStage(directory:string,dump:string,vector:boolean,backup?:{source:string;output:string},signal?:AbortSignal){
  signal?.throwIfAborted();
  const runtime=await new ManagedPostgresRuntime({dataDir:directory,databaseUrl:'',archiveOwner:Boolean(backup),installVector:vector}).start();
  const db=new PgDatabase(runtime.poolConfig);
  try{
    if(vector&&!runtime.hasPgVector)throw Error('The backup requires the vector extension');
    await installPgEpoch8Schema(db,{hasPgVector:vector,restoreData:true});
    try {await runtime.restoreDatabase(dump,'vault-data',signal);}
    catch {signal?.throwIfAborted();throw Error('Invalid or unsafe backup database. Unsupported backup database epoch or contents');}
    await checkEpoch(db);
    // pg_dump opens its own connection. Check the snapshot itself before
    // removing its binding from the portable copy.
    if(backup)await verifyVaultIdentity(db,backup.source);
    await prepareOfflineCopy(db);
    if(backup)await runtime.dumpDatabase(backup.output,true,signal);
    else await verifyVaultIdentity(db,directory,true);
    return await contents(db);
  }finally{try{await db.close();}finally{await runtime.stop();}}
}

export async function backupDatabase(directory:string,out:string,databaseUrl:string,signal?:AbortSignal){
  const source=new ManagedPostgresRuntime({dataDir:directory,databaseUrl});
  const scratch=await mkdtemp(join(tmpdir(),'mote-backup-'));
  try{
    const dump=join(scratch,'source.dump');
    await source.openForBackup();
    const db=new PgDatabase(source.poolConfig);
    let vector:boolean;
    try{
      await checkEpoch(db);
      await verifyVaultIdentity(db,directory);
      const storage=await storedVectorType(db);
      if(storage===undefined)throw Error('Missing embedding columns');
      vector=storage;
      await source.dumpDatabase(dump,true,signal);
    }finally{try{await db.close();}finally{await source.stop();}}
    // Derive all file identities from the actual snapshot, never a second
    // transaction against a moving database.
    return {...await loadStage(scratch,dump,vector,{source:directory,output:join(out,archiveName)},signal),vector,storageEpoch:PG_EPOCH8_VERSION};
  }finally{await rm(scratch,{recursive:true,force:true});}
}

export function restoreDatabaseStage(directory:string,vector:boolean,signal?:AbortSignal){
  return loadStage(directory,join(directory,archiveName),vector,undefined,signal);
}

/** External targets must be explicitly provisioned and empty. Publish the
 * already checked, recovered local schema and data in one native transaction. */
export async function exportExternalStage(stage:string,databaseUrl:string,signal?:AbortSignal){
  signal?.throwIfAborted();
  const target=new ManagedPostgresRuntime({dataDir:stage,databaseUrl});
  if(!target.databaseUrl)throw Error('An external database must be selected explicitly');
  const db=new PgDatabase(target.poolConfig);
  try{
    if(!await emptyExternalVault(db))
      throw Error('Restore requires an empty external database');
  }finally{await db.close();}
  const runtime=await new ManagedPostgresRuntime({dataDir:stage,databaseUrl:''}).openForBackup();
  const dump=join(stage,archiveName);
  try {await runtime.dumpDatabase(dump,false,signal);}finally{await runtime.stop();}
  await target.restoreDatabase(dump,'empty',signal);
}
