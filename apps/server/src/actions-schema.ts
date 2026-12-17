import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';

/** Actions keeps its original constructor stages. These installers check
 * already-active owners; they never construct an Engine, seed or recover jobs. */
export const actionsSchemaInstallation={
 owner:'actions',requires:[],
 prerequisites:[
  {owner:'file',objects:[{type:'table',name:'file_chunks'},{type:'table',name:'file_artifacts'}]},
  {owner:'unified-storage',objects:[{type:'table',name:'item_outputs'}]},
 ],install:actionsSchema,
} as const satisfies SchemaInstallation;

/** Runs only after the borrowed or owned Engine has installed its tables. */
export const actionsExecutionSchemaInstallation={
 owner:'actions',requires:[],
 prerequisites:[
  {owner:'actions',objects:[{type:'table',name:'action_jobs'}]},
  {owner:'execution',objects:[{type:'table',name:'jobs'}]},
 ],install(db:DatabaseSync){
    db.exec('DROP TRIGGER IF EXISTS action_execution_created; DROP TRIGGER IF EXISTS action_execution_changed;');
 },
} as const satisfies SchemaInstallation;

/** Original final-stage erasure projections, after registration and recovery. */
export const actionsRetirementSchemaInstallation={
 owner:'actions',requires:[],
 prerequisites:[
  {owner:'actions',objects:[{type:'table',name:'action_proposals'},{type:'table',name:'action_jobs'}]},
  {owner:'capture',objects:[{type:'table',name:'captures'}]},
  {owner:'file',objects:[{type:'table',name:'file_chunks'}]},
 ],install:actionsRetirementSchema,
} as const satisfies SchemaInstallation;

function actionsSchema(db:DatabaseSync){
    db.exec(`CREATE TABLE IF NOT EXISTS action_meta(key TEXT PRIMARY KEY,json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS action_proposals(id TEXT PRIMARY KEY,json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS action_semantic_checkpoints(artifact_id TEXT PRIMARY KEY,revision TEXT NOT NULL);
      DROP TRIGGER IF EXISTS action_semantic_checkpoint_deleted;
      CREATE TABLE IF NOT EXISTS action_targets(device_id TEXT PRIMARY KEY,json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS action_jobs(key TEXT PRIMARY KEY,id TEXT NOT NULL,offset INTEGER NOT NULL,length INTEGER NOT NULL,fingerprint TEXT NOT NULL,status TEXT NOT NULL DEFAULT 'pending',attempts INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS action_chunk_changes(seq INTEGER PRIMARY KEY AUTOINCREMENT,id TEXT NOT NULL);
      DROP TRIGGER IF EXISTS action_chunk_added;
      DROP TRIGGER IF EXISTS action_artifact_changed;
      CREATE INDEX IF NOT EXISTS action_jobs_status ON action_jobs(status);
      CREATE INDEX IF NOT EXISTS action_jobs_active ON action_jobs(status,key) WHERE status NOT IN ('completed','cancelled','stale');`);
}


function actionsRetirementSchema(db:DatabaseSync){
    db.exec(`DROP TRIGGER IF EXISTS actions_captures_deleted;
      DROP TRIGGER IF EXISTS actions_file_chunks_deleted;
      DROP TRIGGER IF EXISTS actions_related_captures_deleted;
      DROP TRIGGER IF EXISTS actions_related_file_chunks_deleted;`);
}
