import type {DatabaseSync,StatementSync} from 'node:sqlite';
import {installSchemaPlan,type SchemaInstallation} from './schema-installation.js';

export const IDEAS_BASE_REVISION='ideas-base';
export const IDEAS_STARTED_REVISION='ideas-started';

const TRIGGER_PREFIX='proj_rev_ideas_v1_';
const bumpBase=`UPDATE projection_revisions SET value=value+1 WHERE name='${IDEAS_BASE_REVISION}';`;
const bumpStarted=`UPDATE projection_revisions SET value=value+1 WHERE name='${IDEAS_STARTED_REVISION}';`;

const IDEAS_ARTIFACT_KINDS=[
  'source_context_declaration',
  'ctx_artifact',
  'material_owner_decl',
  'material_mem_revocation',
  'image_input',
  'image_product',
  'material_coding_snapshot',
  'memory_recipe_setting',
  'source_pipeline_binding',
  'source_pipeline_config',
  'mo_group',
  'capture_file',
  'file_forgotten',
  'material_index_request',
] as const;

const ARTIFACT_KINDS_SQL=IDEAS_ARTIFACT_KINDS.map(kind=>`'${kind}'`).join(',');
const EXEMPT_SETTINGS_SQL="'material-organizer-cursor','physical-storage-snapshot','usage-tool-coverage'";

const ALWAYS_BASE_TABLES=[
  'owner_questions',
  'owner_question_dependencies',
  'assistant_card_versions',
  'assistant_card_evidence',
  'assistant_card_context',
  'assistant_card_feedback',
  'assistant_card_feedback_evidence',
  'assistant_card_feedback_context',
  'source_connections',
  'source_heads',
  'source_versions',
  'file_versions',
  'file_heads',
  'file_evidence_links',
  'memories',
  'memory_dependencies',
  'memory_provider_evidence_revocations',
  'memory_deletions',
  'memory_deletion_dependencies',
  'material_heads',
  'material_revisions',
  'material_members',
  'memory_input_authorizations',
  'material_memory_requests',
  'memory_input_plans',
  'import_owner_declarations',
  'capture_import_declarations',
  'record_context_declarations',
  'conversation_retired_roots',
] as const;

const STARTED_TABLES=[
  'task_records',
  'task_evidence',
] as const;

const MEMORY_JOB_SEMANTIC_CHANGED=[
  "json_extract(old.json,'$.status') IS NOT json_extract(new.json,'$.status')",
  "json_extract(old.json,'$.cancellationCause') IS NOT json_extract(new.json,'$.cancellationCause')",
  "json_extract(old.json,'$.configuration') IS NOT json_extract(new.json,'$.configuration')",
  "json_extract(old.json,'$.modelProfileId') IS NOT json_extract(new.json,'$.modelProfileId')",
  "json_extract(old.json,'$.modelOverride') IS NOT json_extract(new.json,'$.modelOverride')",
  "json_extract(old.json,'$.automaticGrant') IS NOT json_extract(new.json,'$.automaticGrant')",
  "json_extract(old.json,'$.automaticGrants') IS NOT json_extract(new.json,'$.automaticGrants')",
  "json_extract(old.json,'$.recipes') IS NOT json_extract(new.json,'$.recipes')",
  "json_extract(old.json,'$.materialInputs') IS NOT json_extract(new.json,'$.materialInputs')",
  "json_extract(old.json,'$.materialRefs') IS NOT json_extract(new.json,'$.materialRefs')",
  "json_extract(old.json,'$.workPackage') IS NOT json_extract(new.json,'$.workPackage')",
  "json_extract(old.json,'$.privateRetired') IS NOT json_extract(new.json,'$.privateRetired')",
].join(' OR ');

const MEMORY_BATCH_SEMANTIC_CHANGED=[
  "json_extract(old.json,'$.status') IS NOT json_extract(new.json,'$.status')",
  "json_extract(old.json,'$.strategy') IS NOT json_extract(new.json,'$.strategy')",
  "json_extract(old.json,'$.planIds') IS NOT json_extract(new.json,'$.planIds')",
  "json_extract(old.json,'$.materialInputs') IS NOT json_extract(new.json,'$.materialInputs')",
  "json_extract(old.json,'$.materialRefs') IS NOT json_extract(new.json,'$.materialRefs')",
  "json_extract(old.json,'$.chunks') IS NOT json_extract(new.json,'$.chunks')",
  "json_extract(old.json,'$.coverage') IS NOT json_extract(new.json,'$.coverage')",
  "json_extract(old.json,'$.privateRetired') IS NOT json_extract(new.json,'$.privateRetired')",
].join(' OR ');

type TriggerSpec={readonly name:string;readonly table:string;readonly requiresTables?:readonly string[];readonly sql:string};

function buildTriggerSpecs():TriggerSpec[]{
  const specs:TriggerSpec[]=[];
  const add=(table:string,suffix:string,event:string,body:string,when?:string,requiresTables?:readonly string[])=>{
    const name=`${TRIGGER_PREFIX}${table}_${suffix}`;
    specs.push({
      name,
      table,
      requiresTables,
      sql:`CREATE TRIGGER IF NOT EXISTS ${name} AFTER ${event} ON ${table}${when?` WHEN ${when}`:''} BEGIN ${body} END;`,
    });
  };

  for(const table of ALWAYS_BASE_TABLES){
    add(table,'ins','INSERT',bumpBase);
    add(table,'upd','UPDATE',bumpBase);
    add(table,'del','DELETE',bumpBase);
  }

  for(const table of STARTED_TABLES){
    add(table,'ins','INSERT',bumpStarted);
    add(table,'upd','UPDATE',bumpStarted);
    add(table,'del','DELETE',bumpStarted);
  }

  // assistant_cards: only suggestion/question cards affect Ideas; accepted cards also affect started.
  add('assistant_cards','ins','INSERT',bumpBase,"new.kind IN ('suggestion','question')");
  add('assistant_cards','upd','UPDATE',bumpBase,"old.kind IN ('suggestion','question') OR new.kind IN ('suggestion','question')");
  add('assistant_cards','del','DELETE',bumpBase,"old.kind IN ('suggestion','question')");
  add('assistant_cards','started_ins','INSERT',bumpStarted,"new.kind IN ('suggestion','question') AND new.accepted_task_id IS NOT NULL");
  add('assistant_cards','started_upd','UPDATE',bumpStarted,"(old.kind IN ('suggestion','question') OR new.kind IN ('suggestion','question')) AND (old.accepted_task_id IS NOT NULL OR new.accepted_task_id IS NOT NULL)");
  add('assistant_cards','started_del','DELETE',bumpStarted,"old.kind IN ('suggestion','question') AND old.accepted_task_id IS NOT NULL");

  // captures: skip pure index_status updates while catching privacy/content/device/fingerprint edits.
  add('captures','ins','INSERT',bumpBase);
  add('captures','del','DELETE',bumpBase);
  add('captures','upd','UPDATE',bumpBase,'old.json IS NOT new.json OR old.device_id IS NOT new.device_id OR old.fingerprint IS NOT new.fingerprint');

  // file_chunks: skip embedding/index_error updates; inserts are covered by file_artifacts activation.
  add('file_chunks','del','DELETE',bumpBase);
  add('file_chunks','upd','UPDATE',bumpBase,'old.text IS NOT new.text OR old.artifact_id IS NOT new.artifact_id OR old.capture_id IS NOT new.capture_id OR old.metadata IS NOT new.metadata');

  // file_artifacts: active artifact transitions.
  add('file_artifacts','ins','INSERT',bumpBase,'new.current=1');
  add('file_artifacts','del','DELETE',bumpBase,'old.current=1');
  add('file_artifacts','upd','UPDATE',bumpBase,'old.current IS NOT new.current OR (new.current=1 AND old.kind IS NOT new.kind)');

  // material_evidence / blocks / payloads: publish updates material_heads in the same tx;
  // track direct invalidations, edits, and deletions without firing per-block on publish.
  add('material_evidence','del','DELETE',bumpBase);
  add('material_evidence','upd','UPDATE',bumpBase,'old.invalidated IS NOT new.invalidated OR old.revision IS NOT new.revision OR old.block_id IS NOT new.block_id OR old.material_id IS NOT new.material_id');
  for(const table of ['material_blocks','material_block_versions','material_block_payloads'] as const){
    add(table,'del','DELETE',bumpBase);
    add(table,'upd','UPDATE',bumpBase);
  }

  // memory_jobs & memory_batches: only semantic/authority fields invalidate Ideas, ignoring progress heartbeats.
  add('memory_jobs','del','DELETE',bumpBase);
  add('memory_jobs','upd','UPDATE',bumpBase,MEMORY_JOB_SEMANTIC_CHANGED);
  add('memory_batches','del','DELETE',bumpBase);
  add('memory_batches','upd','UPDATE',bumpBase,MEMORY_BATCH_SEMANTIC_CHANGED);

  // item_artifacts: filter strictly by relevant kinds so high-churn archive/cursor/usage rows never bump.
  add('item_artifacts','ins','INSERT',bumpBase,`new.kind IN (${ARTIFACT_KINDS_SQL})`);
  add('item_artifacts','del','DELETE',bumpBase,`old.kind IN (${ARTIFACT_KINDS_SQL})`);
  add('item_artifacts','upd','UPDATE',bumpBase,`old.kind IN (${ARTIFACT_KINDS_SQL}) OR new.kind IN (${ARTIFACT_KINDS_SQL})`);

  // settings: default-invalidate with proven high-churn exemptions; background-model-authorization only
  // invalidates on policy changes (revision/state/excludedSourceIds), ignoring automaticStepIds churn.
  add('settings','ins','INSERT',bumpBase,`new.key NOT IN (${EXEMPT_SETTINGS_SQL})`);
  add('settings','del','DELETE',bumpBase,`old.key NOT IN (${EXEMPT_SETTINGS_SQL})`);
  add(
    'settings',
    'upd',
    'UPDATE',
    bumpBase,
    `(old.key NOT IN (${EXEMPT_SETTINGS_SQL}) OR new.key NOT IN (${EXEMPT_SETTINGS_SQL})) AND (new.key!='background-model-authorization' OR old.key!='background-model-authorization' OR json_extract(old.value,'$.revision') IS NOT json_extract(new.value,'$.revision') OR json_extract(old.value,'$.state') IS NOT json_extract(new.value,'$.state') OR json_extract(old.value,'$.excludedSourceIds') IS NOT json_extract(new.value,'$.excludedSourceIds'))`,
  );

  // jobs: only bump ideas-started when the operation backs an accepted suggestion/question card.
  const startedJobExists=(opExpr:string)=>
    `${opExpr} IS NOT NULL AND EXISTS(SELECT 1 FROM assistant_cards c JOIN task_records t ON t.id=c.accepted_task_id WHERE c.accepted_task_id IS NOT NULL AND t.operation_id=${opExpr})`;
  add('jobs','started_ins','INSERT',bumpStarted,startedJobExists('new.operation_id'),['assistant_cards','task_records']);
  add('jobs','started_del','DELETE',bumpStarted,startedJobExists('old.operation_id'),['assistant_cards','task_records']);
  add(
    'jobs',
    'started_upd',
    'UPDATE',
    bumpStarted,
    `(${startedJobExists('new.operation_id')}) OR (${startedJobExists('old.operation_id')})`,
    ['assistant_cards','task_records'],
  );

  return specs;
}

const IDEAS_TRIGGER_SPECS=buildTriggerSpecs();

export const projectionRevisionsSchemaInstallation={
  owner:'projection-revisions',
  requires:[],
  install:(db:DatabaseSync)=>{
    db.exec(`CREATE TABLE IF NOT EXISTS projection_revisions(
      name TEXT PRIMARY KEY,
      value INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO projection_revisions(name,value) VALUES('${IDEAS_BASE_REVISION}',0),('${IDEAS_STARTED_REVISION}',0);`);
  },
} as const satisfies SchemaInstallation;

export type IdeasRevisionSnapshot={
  readonly ready:boolean;
  readonly schemaVersion:number;
  readonly dataVersion:number;
  readonly baseRevision:number;
  readonly startedRevision:number;
};

/** Transactional monotonic revision counters for derived read projections.
 * Triggers execute in the writer's SQLite transaction (rolling back on abort),
 * avoiding collision-prone aggregate version keys and same-connection data_version blind spots. */
export class IdeasProjectionRevisions {
  private installedSchemaVersion=-1;
  private schemaVersionStmt?:StatementSync;
  private dataVersionStmt?:StatementSync;
  private readRevisionsStmt?:StatementSync;

  constructor(private readonly db:DatabaseSync){
    installSchemaPlan(db,[projectionRevisionsSchemaInstallation]);
    this.ensureTriggers();
  }

  private schemaVersion():number{
    return Number(((this.schemaVersionStmt??=this.db.prepare('PRAGMA schema_version')).get() as {schema_version:number}).schema_version);
  }

  private dataVersion():number{
    return Number(((this.dataVersionStmt??=this.db.prepare('PRAGMA data_version')).get() as {data_version:number}).data_version);
  }

  /** Idempotently install triggers for all currently present relevant tables.
   * Returns true when triggers match the current SQLite schema_version. */
  ensureTriggers():boolean{
    const currentSchema=this.schemaVersion();
    if(this.installedSchemaVersion===currentSchema)return true;
    const existingTables=new Set(
      (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {name:string}[]).map(r=>r.name),
    );
    const existingTriggers=new Set(
      (this.db.prepare(`SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE '${TRIGGER_PREFIX}%'`).all() as {name:string}[]).map(r=>r.name),
    );
    const missing=IDEAS_TRIGGER_SPECS.filter(spec=>
      existingTables.has(spec.table)
      &&(!spec.requiresTables||spec.requiresTables.every(req=>existingTables.has(req)))
      &&!existingTriggers.has(spec.name),
    );
    if(!missing.length){
      this.installedSchemaVersion=currentSchema;
      return true;
    }
    if(this.db.isTransaction)return false;
    this.db.exec('BEGIN IMMEDIATE');
    try{
      for(const spec of missing)this.db.exec(spec.sql);
      this.db.exec('COMMIT');
    }catch(error){
      if(this.db.isTransaction)this.db.exec('ROLLBACK');
      throw error;
    }
    this.installedSchemaVersion=this.schemaVersion();
    return true;
  }

  read():IdeasRevisionSnapshot{
    const ready=this.ensureTriggers();
    const schemaVersion=this.schemaVersion();
    const dataVersion=this.dataVersion();
    const rows=(this.readRevisionsStmt??=this.db.prepare(
      `SELECT name,value FROM projection_revisions WHERE name IN ('${IDEAS_BASE_REVISION}','${IDEAS_STARTED_REVISION}')`,
    )).all() as {name:string;value:number}[];
    let baseRevision=0,startedRevision=0;
    for(const row of rows){
      if(row.name===IDEAS_BASE_REVISION)baseRevision=Number(row.value);
      else if(row.name===IDEAS_STARTED_REVISION)startedRevision=Number(row.value);
    }
    return {ready,schemaVersion,dataVersion,baseRevision,startedRevision};
  }
}
