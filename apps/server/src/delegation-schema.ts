import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation} from './schema-installation.js';
import {LEGACY_ENCRYPTION_ERROR} from './private-storage.js';

const hasTable=(db:DatabaseSync,name:string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
const hasColumn=(db:DatabaseSync,table:string,column:string)=>(db.prepare(`PRAGMA table_info("${table}")`).all() as {name:string}[]).some(row=>row.name===column);

function decodeLegacyEventMessage(raw:string):string|undefined {
 if(!raw)return undefined;
 if(raw.startsWith('aes:'))throw new Error(LEGACY_ENCRYPTION_ERROR);
 if(raw.startsWith('json:'))return JSON.parse(raw.slice(5)) as string;
 return raw;
}

/** Private journal storage is installed only when DelegationStore is opened.
 * Consolidates the former 1:1 payload/result/artifact/event tables directly
 * onto delegation_works and delegation_units while preserving existing vaults. */
export const delegationJournalSchemaInstallation={
 owner:'delegation',requires:[],
 prerequisites:[{owner:'capture',objects:[{type:'table',name:'changes'}]}],
 install(db){
  db.exec(`CREATE TABLE IF NOT EXISTS delegation_works(
      id TEXT PRIMARY KEY,
      json TEXT NOT NULL,
      payload_json TEXT,
      result_json TEXT,
      events_json TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS delegation_units(
      id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL REFERENCES delegation_works(id) ON DELETE CASCADE,
      json TEXT NOT NULL,
      artifact_json TEXT,
      artifact_metadata TEXT
    );
    CREATE INDEX IF NOT EXISTS delegation_units_work ON delegation_units(work_id);
    CREATE TABLE IF NOT EXISTS delegation_dependencies(
      work_id TEXT NOT NULL REFERENCES delegation_works(id) ON DELETE CASCADE,
      evidence_id TEXT NOT NULL,
      PRIMARY KEY(work_id,evidence_id)
    );
    CREATE INDEX IF NOT EXISTS delegation_dependency_evidence ON delegation_dependencies(evidence_id,work_id);`);
  // Idempotent data-preserving upgrade from older 8-table epoch-7 vaults.
  if(!hasColumn(db,'delegation_works','payload_json'))db.exec('ALTER TABLE delegation_works ADD COLUMN payload_json TEXT');
  if(!hasColumn(db,'delegation_works','result_json'))db.exec('ALTER TABLE delegation_works ADD COLUMN result_json TEXT');
  if(!hasColumn(db,'delegation_works','events_json'))db.exec("ALTER TABLE delegation_works ADD COLUMN events_json TEXT NOT NULL DEFAULT '[]'");
  if(!hasColumn(db,'delegation_units','artifact_json'))db.exec('ALTER TABLE delegation_units ADD COLUMN artifact_json TEXT');
  if(!hasColumn(db,'delegation_units','artifact_metadata'))db.exec('ALTER TABLE delegation_units ADD COLUMN artifact_metadata TEXT');
  const legacyTables=['delegation_payloads','delegation_results','delegation_artifacts','delegation_events'].filter(name=>hasTable(db,name));
  const previousSecureDelete=legacyTables.length?Number((db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}|undefined)?.secure_delete??0):1;
  try{
   if(legacyTables.length&&!previousSecureDelete)db.exec('PRAGMA secure_delete=ON');
   if(hasTable(db,'delegation_payloads')){
    db.exec(`UPDATE delegation_works SET payload_json=(SELECT json FROM delegation_payloads WHERE work_id=delegation_works.id)
      WHERE payload_json IS NULL AND EXISTS(SELECT 1 FROM delegation_payloads WHERE work_id=delegation_works.id);
      DELETE FROM delegation_payloads;
      DROP TABLE delegation_payloads;`);
   }
   if(hasTable(db,'delegation_results')){
    db.exec(`UPDATE delegation_works SET result_json=(SELECT json FROM delegation_results WHERE work_id=delegation_works.id)
      WHERE result_json IS NULL AND EXISTS(SELECT 1 FROM delegation_results WHERE work_id=delegation_works.id);
      DELETE FROM delegation_results;
      DROP TABLE delegation_results;`);
   }
   if(hasTable(db,'delegation_artifacts')){
    db.exec(`UPDATE delegation_units
      SET artifact_json=(SELECT json FROM delegation_artifacts WHERE unit_id=delegation_units.id LIMIT 1),
          artifact_metadata=(SELECT metadata FROM delegation_artifacts WHERE unit_id=delegation_units.id LIMIT 1)
      WHERE artifact_json IS NULL AND EXISTS(SELECT 1 FROM delegation_artifacts WHERE unit_id=delegation_units.id);
      DELETE FROM delegation_artifacts;
      DROP TABLE delegation_artifacts;`);
   }
   if(hasTable(db,'delegation_events')){
    const workIds=db.prepare('SELECT DISTINCT work_id FROM delegation_events').all() as {work_id:string}[];
    for(const {work_id} of workIds){
     const rows=db.prepare('SELECT id,type,message,unit_id,at FROM delegation_events WHERE work_id=? ORDER BY id DESC LIMIT 120').all(work_id).reverse() as {id:number;type:string;message:string|null;unit_id:string|null;at:string}[];
     const events=rows.map(row=>{
      const message=row.message!==null?decodeLegacyEventMessage(String(row.message)):undefined;
      return {id:Number(row.id),type:String(row.type),at:String(row.at),...(message!==undefined?{message}:{}),...(row.unit_id?{unitId:String(row.unit_id)}:{})};
     });
     db.prepare("UPDATE delegation_works SET events_json=? WHERE id=? AND events_json='[]'").run(JSON.stringify(events),work_id);
    }
    db.exec('DELETE FROM delegation_events; DROP TABLE delegation_events;');
   }
   if(legacyTables.length&&hasTable(db,'storage_ledger_meters')){
    db.exec("DELETE FROM storage_ledger_meters WHERE name IN ('delegation_payloads','delegation_results','delegation_artifacts','delegation_events');");
   }
  }finally{
   if(legacyTables.length&&!previousSecureDelete)db.exec('PRAGMA secure_delete=OFF');
  }
  db.exec(`DROP TRIGGER IF EXISTS delegation_original_deleted;
    CREATE TRIGGER IF NOT EXISTS delegation_original_deleted AFTER INSERT ON changes WHEN new.operation='delete' BEGIN
      UPDATE delegation_works
        SET json=json_set(json_remove(json,'$.private','$.wait'),'$.status','stale','$.goal','','$.error','evidence_deleted'),
            payload_json=NULL,result_json=NULL,events_json='[]'
        WHERE id IN (SELECT work_id FROM delegation_dependencies WHERE evidence_id=new.id);
      UPDATE delegation_units
        SET json=json_set(json_remove(json,'$.private'),'$.status','stale','$.title','','$.goal','','$.input',json('{}'),'$.error','evidence_deleted'),
            artifact_json=NULL,artifact_metadata=NULL
        WHERE work_id IN (SELECT work_id FROM delegation_dependencies WHERE evidence_id=new.id);
    END;`);
 },
} as const satisfies SchemaInstallation;

/** The runtime-owned extension keeps its later construction boundary. */
export const delegationSourceContextSchemaInstallation={
 owner:'delegation',requires:[],
 prerequisites:[{owner:'delegation',objects:[{type:'table',name:'delegation_works'}]}],
 install(db){db.exec(`CREATE TABLE IF NOT EXISTS delegation_source_context_dependencies(
    work_id TEXT NOT NULL REFERENCES delegation_works(id) ON DELETE CASCADE,unit_id TEXT NOT NULL,
    source_id TEXT NOT NULL,version INTEGER NOT NULL,fingerprint TEXT NOT NULL,kind TEXT NOT NULL DEFAULT 'description',
    PRIMARY KEY(work_id,unit_id,kind,source_id,version,fingerprint));`);},
} as const satisfies SchemaInstallation;
