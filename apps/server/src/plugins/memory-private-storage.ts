import {moteText} from '../i18n.js';
import type {EvidenceStore as Store} from '../evidence-store.js';
import {LEGACY_ENCRYPTION_ERROR} from '../private-storage.js';
import type {MemoryJob,MemoryBatch} from '../memory-pipeline.js';

export function encodeMemoryPrivate(_store:Store,value:unknown):string {return JSON.stringify(value);}
export function decodeMemoryPrivate<T>(_store:Store,value:string):T {
 if(value.startsWith('aes:'))throw new Error(LEGACY_ENCRYPTION_ERROR);
 if(value.startsWith('json:'))return JSON.parse(value.slice(5)) as T;
 return JSON.parse(value) as T;
}
/** Keep identity/ranges queryable; retired records scrub prose permanently. */
export function decodeMemoryJob<T extends MemoryJob=MemoryJob>(store:Store,json:string):T {
 const {private:body,privateRetired:retired,...value}=JSON.parse(json);
 if(body&&!retired){const payload=decodeMemoryPrivate<{workPackage?:{goal:string;instruction:string}}>(store,body);if(value.workPackage&&payload.workPackage)Object.assign(value.workPackage,payload.workPackage);}
 if(retired&&value.workPackage){value.workPackage.goal=moteText('整理所选资料的记忆');value.workPackage.instruction='Previously authorized input was retired; require current authorization before processing.';}
 return value as T;
}
export function encodeMemoryJob(_store:Store,job:Pick<MemoryJob,'workPackage'>,retired=false):string {
 const value:any=structuredClone(job);delete value.private;delete value.privateRetired;
 if(value.workPackage&&retired){const {goal:_g,instruction:_i,...metadata}=value.workPackage;value.workPackage=metadata;value.privateRetired=true;}
 return JSON.stringify(value);
}
export function decodeMemoryBatch<T extends MemoryBatch=MemoryBatch>(store:Store,json:string):T {
 const {private:body,privateRetired:retired,...value}=JSON.parse(json);
 if(body&&!retired){const payload=decodeMemoryPrivate<{workerGoal?:string;workerInstruction?:string;coverage?:PrivateCoverage[]}>(store,body);if(payload.workerGoal!==undefined)value.workerGoal=payload.workerGoal;if(payload.workerInstruction!==undefined)value.workerInstruction=payload.workerInstruction;for(const row of payload.coverage??[]){const entry=value.coverage?.find((entry:{key:string})=>entry.key===row.key);if(entry)Object.assign(entry,row);}}
 if(retired){delete value.workerGoal;delete value.workerInstruction;value.coverage?.forEach(stripCoverageProse);}
 return value as T;
}
type PrivateCoverage=Pick<NonNullable<MemoryBatch['coverage']>[number],'key'|'reason'|'contextRefs'|'question'|'attributionContext'>;
const stripCoverageProse=(row:PrivateCoverage)=>{delete row.reason;delete row.contextRefs;delete row.question;delete row.attributionContext;};
export function encodeMemoryBatch(_store:Store,batch:MemoryBatch,retired=false):string {
 const value:any=structuredClone(batch);delete value.private;delete value.privateRetired;
 if(retired){value.coverage?.forEach(stripCoverageProse);delete value.workerGoal;delete value.workerInstruction;value.privateRetired=true;}
 return JSON.stringify(value);
}
const RETIRED_EXTERNAL_MEMORY_TRIGGERS=[
 'memory_publication_original_retired_insert',
 'memory_publication_original_retired_update',
 'memory_publication_memory_retired',
 'memory_publication_operation_retired',
 'memory_provider_writes_private_retired_insert',
 'memory_provider_writes_private_retired_update',
 'memory_publications_private_retired_insert',
 'memory_publications_private_retired_update',
 'memory_publication_outputs_private_retired_insert',
 'memory_publication_outputs_private_retired_update',
 'memory_owner_mutations_private_retired_insert',
 'memory_owner_mutations_private_retired_update',
] as const;

const RETIRED_EXTERNAL_MEMORY_INDEXES=[
 'memory_engine_stage_checkpoint',
 'memory_publication_original_dependencies',
] as const;

// Drop child tables before parent tables (never touch memory_provider_evidence_revocations,
// which is actively used for local original-release tracking).
const RETIRED_EXTERNAL_MEMORY_TABLES=[
 'memory_publication_dependencies',
 'memory_publication_outputs',
 'memory_publication_retirements',
 'memory_provider_writes',
 'memory_provider_erases',
 'memory_provider_receipts',
 'memory_provider_configurations',
 'memory_owner_mutations',
 'memory_publications',
 'memory_binding_commands',
 'memory_preparation',
 'memory_plan_binding',
 'memory_engine_stage_cleanups',
 'memory_engine_stage_drafts',
 'memory_engine_stage_checkpoint',
] as const;

/** Idempotently drops retired external-memory-provider triggers, indexes, tables,
 * and storage meters on upgraded epoch-7 vaults, zeroing freed SQLite pages so
 * retired private payloads cannot linger after deletion or leak into backups. */
export function retireLegacyExternalMemoryStorage(db:Pick<Store['db'],'exec'|'prepare'|'isTransaction'>){
 const tablePlaceholders=RETIRED_EXTERNAL_MEMORY_TABLES.map(()=>'?').join(',');
 const triggerPlaceholders=RETIRED_EXTERNAL_MEMORY_TRIGGERS.map(()=>'?').join(',');
 const hasLegacy=db.prepare(
  `SELECT 1 FROM sqlite_master WHERE (type='table' AND name IN (${tablePlaceholders})) OR (type='trigger' AND name IN (${triggerPlaceholders})) LIMIT 1`,
 ).get(...RETIRED_EXTERNAL_MEMORY_TABLES,...RETIRED_EXTERNAL_MEMORY_TRIGGERS);
 if(!hasLegacy)return false;
 const previousSecureDelete=Number((db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}|undefined)?.secure_delete??0);
 const own=!db.isTransaction;
 try{
  db.exec('PRAGMA secure_delete=ON');
  if(own)db.exec('BEGIN IMMEDIATE');
  for(const trigger of RETIRED_EXTERNAL_MEMORY_TRIGGERS)db.exec(`DROP TRIGGER IF EXISTS "${trigger}"`);
  for(const index of RETIRED_EXTERNAL_MEMORY_INDEXES)db.exec(`DROP INDEX IF EXISTS "${index}"`);
  for(const table of RETIRED_EXTERNAL_MEMORY_TABLES)db.exec(`DROP TABLE IF EXISTS "${table}"`);
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_ledger_meters'").get()){
   db.prepare(`DELETE FROM storage_ledger_meters WHERE name IN (${tablePlaceholders})`).run(...RETIRED_EXTERNAL_MEMORY_TABLES);
  }
  if(own)db.exec('COMMIT');
  return true;
 }catch(error){
  if(own&&db.isTransaction)db.exec('ROLLBACK');
  throw error;
 }finally{
  if(!previousSecureDelete)db.exec('PRAGMA secure_delete=OFF');
 }
}

/** Purge private prose in the same transaction as evidence invalidation.
 * Retired markers prevent a late in-memory save from restoring removed prose. */
export function installMemoryPrivateRetirement(store:Store){
 const db=store.db;
 retireLegacyExternalMemoryStorage(db);
 db.exec(`DROP TRIGGER IF EXISTS memory_private_batch_retired;
 CREATE TRIGGER memory_private_batch_retired AFTER UPDATE OF json ON memory_batches
 WHEN json_extract(new.json,'$.status')='invalidated' AND coalesce(json_extract(new.json,'$.privateRetired'),0)!=1 BEGIN
  UPDATE memory_batches SET json=json_set(json_remove(json,'$.private','$.workerGoal','$.workerInstruction'),'$.privateRetired',json('true'),'$.coverage',json(coalesce((SELECT json_group_array(json_remove(value,'$.reason','$.contextRefs','$.question','$.attributionContext')) FROM json_each(new.json,'$.coverage')),'[]'))) WHERE id=new.id;
  UPDATE memory_jobs SET json=json_set(json_remove(json,'$.private','$.workPackage.goal','$.workPackage.instruction'),'$.privateRetired',json('true')) WHERE id=new.job_id;
 END;
 CREATE TRIGGER IF NOT EXISTS memory_private_original_deleted AFTER DELETE ON captures BEGIN
  UPDATE memory_jobs SET json=json_set(json_remove(json,'$.private','$.workPackage.goal','$.workPackage.instruction'),'$.privateRetired',json('true')) WHERE id IN (SELECT job_id FROM memory_job_dependencies WHERE evidence_id=old.id);
 END;
 CREATE TABLE IF NOT EXISTS memory_job_dependencies(job_id TEXT NOT NULL REFERENCES memory_jobs(id) ON DELETE CASCADE,evidence_id TEXT NOT NULL,PRIMARY KEY(job_id,evidence_id));
 CREATE INDEX IF NOT EXISTS memory_job_original_dependencies ON memory_job_dependencies(evidence_id,job_id);
 `);
 if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_evidence'").get())db.exec("CREATE TRIGGER IF NOT EXISTS memory_private_material_retired AFTER UPDATE OF invalidated ON material_evidence WHEN new.invalidated=1 BEGIN UPDATE memory_jobs SET json=json_set(json_remove(json,'$.private','$.workPackage.goal','$.workPackage.instruction'),'$.privateRetired',json('true')) WHERE id IN (SELECT job_id FROM memory_job_dependencies WHERE evidence_id=new.id); END;");
 for(const row of db.prepare("SELECT id,json FROM memory_batches WHERE json_extract(json,'$.privateRetired')=1").all()){const json=encodeMemoryBatch(store,decodeMemoryBatch(store,String(row.json)),true);if(json!==row.json)db.prepare('UPDATE memory_batches SET json=? WHERE id=?').run(json,row.id);}
}
