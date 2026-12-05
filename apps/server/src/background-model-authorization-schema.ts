import type {SchemaInstallation} from './schema-installation.js';

const STEP_OVERRIDES_KEY='background_model_step_overrides';
const RETIRED_TABLES=['background_model_lineage','background_model_receipts','background_model_step_authority','background_model_trigger_claims','background_model_work'] as const;

/** Installs the single owner background-model switch row, backfills legacy
 * epoch-7 step authority metadata before dropping the 5 retired formal ledger
 * tables, and cleans up retired triggers and storage meters idempotently. */
export const backgroundModelAuthorizationSchemaInstallation={
  owner:'background-model-authorization',requires:[],
  install(db){
    db.exec('CREATE TABLE IF NOT EXISTS background_model_authorization(id INTEGER PRIMARY KEY CHECK(id=1),json TEXT NOT NULL);');
    const hasTable=(name:string)=>Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
    if(hasTable('execution_steps')&&hasTable('background_model_step_authority')&&hasTable('background_model_work')){
      // Preserve automatic vs. manual classification on pre-upgrade epoch-7 batches
      // so stopAutomatic() and restart recovery keep working after table drop.
      db.exec(`UPDATE execution_steps
        SET input=json_set(input,'$.automatic',
          CASE WHEN (SELECT json_extract(w.json,'$.kind') FROM background_model_step_authority a JOIN background_model_work w ON w.id=a.work_id WHERE a.step_id=execution_steps.id)='automatic'
          THEN json('true') ELSE json('false') END)
        WHERE kind IN ('batch.item','batch.reduce')
          AND json_extract(input,'$.automatic') IS NULL
          AND EXISTS(SELECT 1 FROM background_model_step_authority a WHERE a.step_id=execution_steps.id);`);
      // Preserve pre-upgrade owner-renewed automatic memory steps and generic
      // automatic execution steps across upgrade in settings.
      if(hasTable('settings')){
        const raw=db.prepare('SELECT value FROM settings WHERE key=?').get(STEP_OVERRIDES_KEY)?.value;
        let overrides:Record<string,'manual'|'automatic'>={};
        if(typeof raw==='string'){try{const parsed=JSON.parse(raw);if(parsed&&typeof parsed==='object'&&!Array.isArray(parsed))overrides=parsed;}catch{}}
        const rows=db.prepare(`SELECT e.id,e.kind,e.operation_id,json_extract(w.json,'$.kind') AS work_kind
          FROM execution_steps e
          JOIN background_model_step_authority a ON a.step_id=e.id
          JOIN background_model_work w ON w.id=a.work_id
          WHERE e.state IN ('waiting','running','blocked','failed')`).all() as {id:string;kind:string;operation_id:string;work_kind:string}[];
        let changed=false;
        for(const row of rows){
          const isMemory=row.kind==='memory.batch'||row.kind==='memory.input'||row.kind==='memory.topics'||row.kind.startsWith('memory.phase.');
          const isBatch=row.kind==='batch.item'||row.kind==='batch.reduce';
          const isBuiltinManual=row.operation_id.startsWith('query:')||row.kind==='imports.prepare'||row.kind==='imports.commit';
          if(isMemory&&row.work_kind==='manual'){overrides[row.id]='manual';changed=true;}
          else if(!isBatch&&!isMemory&&!isBuiltinManual&&row.work_kind==='automatic'){overrides[row.id]='automatic';changed=true;}
        }
        if(changed)db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(STEP_OVERRIDES_KEY,JSON.stringify(overrides));
      }
    }
    db.exec(`DROP TRIGGER IF EXISTS assistant_change_original;
      DROP TRIGGER IF EXISTS assistant_change_archive_supersede;
      DROP TABLE IF EXISTS background_model_step_authority;
      DROP TABLE IF EXISTS background_model_trigger_claims;
      DROP TABLE IF EXISTS background_model_work;
      DROP TABLE IF EXISTS background_model_lineage;
      DROP TABLE IF EXISTS background_model_receipts;`);
    if(hasTable('storage_ledger_meters')){
      db.prepare(`DELETE FROM storage_ledger_meters WHERE name IN (${RETIRED_TABLES.map(()=>'?').join(',')})`).run(...RETIRED_TABLES);
    }
    if(!db.prepare('SELECT 1 FROM background_model_authorization WHERE id=1').get()){
      const json=JSON.stringify({revision:0,state:'on',excludedSourceIds:[]});
      db.prepare('INSERT INTO background_model_authorization VALUES(1,?)').run(json);
    }
  },
} as const satisfies SchemaInstallation;
