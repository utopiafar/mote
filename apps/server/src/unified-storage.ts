import {createHash} from 'node:crypto';
import type {DatabaseSync} from 'node:sqlite';
import type {SchemaInstallation,SchemaPrerequisite} from './schema-installation.js';
import {DAILY_EVIDENCE_STATS_DDL} from './daily-evidence-stats.js';

export const V2_SCHEMA_VERSION = 2;

/** Strict allow-list of derived output kinds allowed in `item_outputs`.
 * Queues, dirty flags, and GC leases are forbidden here (use `jobs` / `runtime_state`). */
export const ALLOWED_ITEM_OUTPUT_KINDS = [
  'ocr',
  'asr',
  'transcript',
  'summary',
  'visual',
  'document_text',
  'translation',
  'refinement',
  'extracted_fields',
  'chunk_summary',
  'ctx_artifact',
  'perception_result',
  'image_product',
  'ocr_layout',
  'structured_fact',
  'file_summary_page',
  'file_snapshot_index',
  'file_snapshot_text',
  'file_review',
  'file_coverage',
  'file_artifact',
] as const;
export type ItemOutputKind = (typeof ALLOWED_ITEM_OUTPUT_KINDS)[number];
const OUTPUT_KINDS_SQL = ALLOWED_ITEM_OUTPUT_KINDS.map(k => `'${k}'`).join(',');

/**
 * Unified Storage Schema (Clean v2 transition — Phase 3).
 *
 * Strictly separates concerns (no EAV `item_artifacts` junk drawer; queues,
 * dirty flags, cursors, and GC leases are forbidden in `item_outputs`):
 *  - assets: single content-addressed binary store
 *  - items: unified documents (captures, files, notes, source items, materials)
 *  - item_outputs: strictly allow-listed derived understanding outputs
 *  - item_chunks: unified indexed chunks/segments
 *  - evidence_links: unified lineage, provenance, and context-artifact edges
 *  - runtime_state / plugin_kv: keyed runtime state and connector/plugin KV
 *  - dedicated, CHECK-guarded control/queue/staging tables for runtime queues,
 *    dirty flags, sync cursors, export ledgers, phase drafts, and event streams
 *  - items_fts: single FTS5 trigram full-text search index across all kinds
 */
export const unifiedStorageSchemaInstallation={
  owner:'unified-storage',
  requires:[],
  install:installUnifiedStorageSchema,
} as const satisfies SchemaInstallation;

export const CONTEXT_ANNOTATIONS_DDL=`
  CREATE TABLE IF NOT EXISTS context_annotations(
    target_type TEXT NOT NULL CHECK(target_type IN ('source','item')),
    target_id TEXT NOT NULL,
    owner_relation TEXT NOT NULL,
    note TEXT NOT NULL DEFAULT '',
    revision INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(target_type, target_id)
  );
`;

export const EVIDENCE_LINKS_DDL=`
  CREATE TABLE IF NOT EXISTS evidence_links(
    owner_type TEXT NOT NULL,
    owner_id TEXT NOT NULL,
    target_type TEXT NOT NULL,
    target_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'evidence',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    PRIMARY KEY(owner_type,owner_id,target_type,target_id,role)
  ) WITHOUT ROWID;
  CREATE INDEX IF NOT EXISTS evidence_links_target ON evidence_links(target_type,target_id,owner_type,owner_id);
  CREATE INDEX IF NOT EXISTS evidence_links_owner_role ON evidence_links(owner_type,owner_id,role,target_type,target_id);
  CREATE INDEX IF NOT EXISTS evidence_links_material_id ON evidence_links(json_extract(metadata_json,'$.material_id')) WHERE json_extract(metadata_json,'$.material_id') IS NOT NULL;
`;

export const RETIRED_DEPENDENCY_TABLES=[
  'memory_dependencies',
  'memory_batch_dependencies',
  'memory_job_dependencies',
  'memory_deletion_dependencies',
  'owner_question_dependencies',
  'assistant_card_evidence',
  'assistant_card_context',
  'assistant_commitment_evidence',
  'assistant_commitment_context',
  'task_evidence',
] as const;

export const RETIRED_DEPENDENCY_TABLES_DROP_SQL=`
  DROP TRIGGER IF EXISTS memory_phase_dependency_removed;
  ${RETIRED_DEPENDENCY_TABLES.map(table=>`DROP TABLE IF EXISTS ${table};`).join('\n  ')}
`;

export const RETIRED_ARTIFACT_TABLES_DROP_SQL=`
  DROP TRIGGER IF EXISTS ctx_artifact_edges_insert;
  DROP TRIGGER IF EXISTS ctx_artifact_edges_update;
  DROP TRIGGER IF EXISTS ctx_artifact_edges_delete;
  DROP TRIGGER IF EXISTS context_history_invalidation;
  DROP TRIGGER IF EXISTS artifact_memory_invalidation;
  DROP TRIGGER IF EXISTS artifact_invalidate_descendants;
  DROP TRIGGER IF EXISTS artifacts_fts_unified_insert;
  DROP TRIGGER IF EXISTS artifacts_fts_unified_delete;
  DROP TRIGGER IF EXISTS action_semantic_checkpoint_deleted;
  DROP TRIGGER IF EXISTS image_product_publish;
  DROP TRIGGER IF EXISTS image_product_retire;
  DROP TRIGGER IF EXISTS memory_phase_late_insert;
  DROP TABLE IF EXISTS ctx_artifact_edges;
  DROP TABLE IF EXISTS item_artifacts;
`;

export const SOURCES_DDL=`
  CREATE TABLE IF NOT EXISTS sources(
    id TEXT PRIMARY KEY,
    kind TEXT NOT NULL,
    name TEXT NOT NULL DEFAULT '',
    device_id TEXT,
    platform TEXT NOT NULL DEFAULT 'other',
    enabled INTEGER NOT NULL DEFAULT 1,
    excluded INTEGER NOT NULL DEFAULT 0,
    owner_account_json TEXT,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS sources_kind ON sources(kind);
`;

export const RETIRED_U4_1_TABLES=[
  'source_connections',
  'source_heads',
  'source_versions',
  'settings',
  'import_jobs',
  'action_jobs',
  'assistant_change_work',
  'material_memory_requests',
] as const;

export const RETIRED_U4_1_TABLES_DROP_SQL=RETIRED_U4_1_TABLES.map(table=>`DROP TABLE IF EXISTS ${table};`).join('\n  ');

export const RETIRED_U4_2_TABLES=[
  'file_chunks',
  'file_artifacts',
  'file_jobs',
  'file_heads',
  'file_evidence_links',
  'file_versions',
  'material_evidence_dependencies',
  'material_evidence',
  'material_blocks',
  'material_block_versions',
  'material_block_payloads',
  'material_members',
  'material_revisions',
  'material_heads',
] as const;

export const RETIRED_U4_2_TABLES_DROP_SQL=`
  DROP TRIGGER IF EXISTS file_chunk_fts_unified_insert;
  DROP TRIGGER IF EXISTS file_chunk_fts_unified_delete;
  DROP TRIGGER IF EXISTS file_chunk_fts_unified_update;
  DROP TRIGGER IF EXISTS file_chunk_trigram_insert;
  DROP TRIGGER IF EXISTS file_chunk_trigram_delete;
  DROP TRIGGER IF EXISTS file_chunk_trigram_update;
  DROP TRIGGER IF EXISTS file_version_artifacts_cascade;
  DROP TRIGGER IF EXISTS file_artifact_reviews_cascade;
  DROP TRIGGER IF EXISTS material_search_delete;
  DROP TRIGGER IF EXISTS material_revision_delete;
  DROP TRIGGER IF EXISTS material_evidence_delete;
  DROP TRIGGER IF EXISTS material_block_asset_insert;
  DROP TRIGGER IF EXISTS material_block_asset_delete;
  DROP TRIGGER IF EXISTS material_block_payload_delete;
  DROP TRIGGER IF EXISTS material_block_version_delete;
  DROP TRIGGER IF EXISTS material_capture_delete;
  DROP TABLE IF EXISTS file_chunks_trigram;
  DROP TABLE IF EXISTS file_objects;
  DROP TABLE IF EXISTS file_snapshot_inputs;
  DROP TABLE IF EXISTS file_snapshot_text;
  DROP TABLE IF EXISTS file_snapshot_index;
  DROP TABLE IF EXISTS file_forgotten;
  DROP TABLE IF EXISTS file_parts;
  DROP TABLE IF EXISTS file_upload_scopes;
  DROP TABLE IF EXISTS file_uploads;
  DROP TABLE IF EXISTS file_steps;
  DROP TABLE IF EXISTS file_assets;
  DROP TABLE IF EXISTS file_reviews;
  DROP TABLE IF EXISTS material_searchable;
  DROP TABLE IF EXISTS material_evidence_context;
  DROP TABLE IF EXISTS material_fts;
  DROP TABLE IF EXISTS material_fts_blocks;
  DROP TABLE IF EXISTS material_index_garbage;
  DROP TABLE IF EXISTS material_coding_snapshots;
  DROP TABLE IF EXISTS material_index_requests;
  DROP TABLE IF EXISTS material_coding_relations;
  ${RETIRED_U4_2_TABLES.map(table=>`DROP TABLE IF EXISTS ${table};`).join('\n  ')}
`;

export const RETIRED_U4_3_TABLES=[
  'captures_fts',
  'captures',
] as const;

export const RETIRED_U4_3_TABLES_DROP_SQL=`
  DROP TRIGGER IF EXISTS captures_fts_insert;
  DROP TRIGGER IF EXISTS captures_fts_delete;
  DROP TRIGGER IF EXISTS captures_fts_update;
  DROP TRIGGER IF EXISTS captures_words_delete;
  DROP TRIGGER IF EXISTS captures_trigram_insert;
  DROP TRIGGER IF EXISTS captures_trigram_delete;
  DROP TRIGGER IF EXISTS captures_trigram_update;
  DROP TRIGGER IF EXISTS gallery_insert;
  DROP TRIGGER IF EXISTS file_chunk_fts_insert;
  DROP TRIGGER IF EXISTS file_chunk_fts_delete;
  DROP TABLE IF EXISTS captures_trigram;
  DROP TABLE IF EXISTS capture_gallery;
  DROP TABLE IF EXISTS blobs;
  DROP TABLE IF EXISTS capture_ocr_receipts;
  DROP TABLE IF EXISTS file_chunks_fts;
  DROP TABLE IF EXISTS file_usage;
  ${RETIRED_U4_3_TABLES.map(table=>`DROP TABLE IF EXISTS ${table};`).join('\n  ')}
`;

export const RUNTIME_STATE_DDL=`
  CREATE TABLE IF NOT EXISTS runtime_state(
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT ''
  ) WITHOUT ROWID;
`;

export const PLUGIN_KV_DDL=`
  CREATE TABLE IF NOT EXISTS plugin_kv(
    plugin_id TEXT NOT NULL,
    namespace TEXT NOT NULL DEFAULT 'default',
    key TEXT NOT NULL,
    value_json TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY(plugin_id,namespace,key)
  ) WITHOUT ROWID;
`;

const scopedRecordTable=(name:string,kinds:readonly string[],extraSql='')=>`
  CREATE TABLE IF NOT EXISTS ${name}(
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN (${kinds.map(k=>`'${k}'`).join(',')})),
    revision TEXT NOT NULL DEFAULT '1',
    content_text TEXT NOT NULL DEFAULT '',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    current INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS ${name}_item ON ${name}(item_id,kind,current);
  CREATE INDEX IF NOT EXISTS ${name}_kind ON ${name}(kind,updated_at DESC);
  ${extraSql}
`;

export const ITEM_OUTPUTS_UNIFIED_DDL=`
  CREATE TABLE IF NOT EXISTS item_outputs(
    id TEXT PRIMARY KEY,
    item_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK(kind IN (${OUTPUT_KINDS_SQL})),
    revision TEXT NOT NULL DEFAULT '1',
    content_text TEXT NOT NULL DEFAULT '',
    metadata_json TEXT NOT NULL DEFAULT '{}',
    current INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS item_outputs_item ON item_outputs(item_id,kind,current);
  CREATE INDEX IF NOT EXISTS item_outputs_kind ON item_outputs(kind,updated_at DESC);
  CREATE INDEX IF NOT EXISTS item_outputs_kind_created ON item_outputs(kind,created_at DESC);
  CREATE INDEX IF NOT EXISTS item_outputs_image_product_content ON item_outputs(kind,content_text,item_id) WHERE kind='image_product' AND current=1;
  CREATE INDEX IF NOT EXISTS item_outputs_file_artifact_item ON item_outputs(item_id,revision,current) WHERE kind='file_artifact';
  CREATE INDEX IF NOT EXISTS item_outputs_file_artifact_rev ON item_outputs(revision,current,item_id) WHERE kind='file_artifact';
`;

export const PIPELINE_WORK_QUEUE_KINDS=[
  'perception_job',
  'image_input',
  'image_attachment_intent',
  'image_backfill',
  'material_index_request',
  'material_mem_revocation',
  'material_memory_request',
  'source_pipeline_work',
  'ctx_dirty',
  'file_step',
  'file_job',
  'mo_group',
  'mo_input',
  'mo_digest',
  'mo_backfill',
  'topic_batch',
  'action_job',
  'assistant_change_work',
] as const;

export const CONNECTOR_SYNC_STATE_KINDS=[
  'recording_cursor',
  'recording_export',
  'recording_media',
  'source_pipeline_binding',
  'source_pipeline_config',
  'source_archive_version',
  'source_head',
  'source_version',
  'file_forgotten',
] as const;

export const OUTBOUND_EXPORTS_KINDS=[
  'outbound_export_instance',
  'outbound_export_item',
] as const;

export const MEMORY_CONTROL_STATE_KINDS=[
  'memory_recipe_setting',
  'mem_auto_fence',
  'mem_ctrl_cmd',
  'mem_int_delivery',
  'mem_lifecycle_state',
  'topic_head',
] as const;

export const MEMORY_EVENTS_KINDS=[
  'memory_event',
  'ctx_artifact_event',
] as const;

export const FILE_CONTROL_STATE_KINDS=[
  'asset_pin',
  'file_version',
  'file_head',
  'file_asset',
  'archived_file',
  'capture_file',
  'file_snapshot_input',
  'file_config_snapshot',
  'file_diarization_override',
  'file_semantic_withdrawal',
  'file_semantic_call',
  'image_intake_override',
  'image_exclusion',
  'media_model_intent',
  'media_execution_call',
] as const;

export const PLUGIN_CONTROL_STATE_KINDS=[
  'plugin_instance_state',
  'plugin_build_instance',
  'plugin_command',
  'plugin_control_receipt',
  'plugin_release_preview',
  'action_cap_grant',
  'action_cap_draft',
  'action_cap_cmd',
  'action_dev_cap',
  'developer_event',
  'developer_delivery',
  'usage_tool_attempt',
] as const;

export const ASSISTANT_CONTROL_STATE_KINDS=[
  'assistant_action_link',
  'assistant_auto_archive',
  'assistant_onboarding_item',
  'assistant_task_runtime',
  'assistant_task_scope',
  'assistant_task_turn',
] as const;

export const MATERIAL_STATE_KINDS=[
  'material_searchable',
  'material_coding_snapshot',
  'material_coding_relation',
  'material_evidence_ctx',
  'material_head',
  'material_revision',
  'material_evidence',
  'material_block',
  'material_block_version',
  'material_payload',
] as const;

const CONTROL_AND_QUEUE_TABLES_DDL=`
  ${RUNTIME_STATE_DDL}
  ${PLUGIN_KV_DDL}
  ${scopedRecordTable('pipeline_work_queue',PIPELINE_WORK_QUEUE_KINDS,`
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_kind_created ON pipeline_work_queue(kind,created_at DESC);
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_kind_rev_content ON pipeline_work_queue(kind,revision,content_text);
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_mat_idx_active ON pipeline_work_queue(kind,current,content_text,updated_at,item_id) WHERE kind='material_index_request' AND current=1 AND content_text IN ('pending','running');
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_image_input_active ON pipeline_work_queue(kind,current) WHERE kind='image_input' AND current=1;
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_pjob_active ON pipeline_work_queue(item_id,kind,content_text) WHERE kind='perception_job' AND content_text IN ('waiting','blocked','failed','stale');
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_ctx_dirty_pending ON pipeline_work_queue(kind,content_text,updated_at) WHERE kind='ctx_dirty' AND content_text='';
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_spw_active ON pipeline_work_queue(kind,revision,updated_at) WHERE kind='source_pipeline_work' AND revision IN ('pending','blocked','failed');
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_acw_material ON pipeline_work_queue(json_extract(metadata_json,'$.material_id')) WHERE kind='assistant_change_work' AND json_extract(metadata_json,'$.material_id') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_acw_capture ON pipeline_work_queue(json_extract(metadata_json,'$.capture_id')) WHERE kind='assistant_change_work' AND json_extract(metadata_json,'$.capture_id') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_acw_started ON pipeline_work_queue(revision) WHERE kind='assistant_change_work' AND revision!='';
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_acw_unclaimed ON pipeline_work_queue(CAST(json_extract(metadata_json,'$.last_at') AS INTEGER) DESC,id) WHERE kind='assistant_change_work' AND revision='' AND current=1;
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_mmr_input ON pipeline_work_queue(content_text,revision,item_id) WHERE kind='material_memory_request';
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_mmr_job ON pipeline_work_queue(json_extract(metadata_json,'$.job_id')) WHERE kind='material_memory_request' AND json_extract(metadata_json,'$.job_id') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_mmr_due ON pipeline_work_queue(CAST(json_extract(metadata_json,'$.ready_at') AS INTEGER),json_extract(metadata_json,'$.job_id')) WHERE kind='material_memory_request';
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_mmr_dormant_err ON pipeline_work_queue(CAST(json_extract(metadata_json,'$.ready_at') AS INTEGER),item_id,revision) WHERE kind='material_memory_request' AND current=1 AND json_extract(metadata_json,'$.job_id') IS NOT NULL AND json_extract(metadata_json,'$.error') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_fj_pending ON pipeline_work_queue(CAST(COALESCE(json_extract(metadata_json,'$.available_at'),0) AS INTEGER),item_id) WHERE kind='file_job' AND current=1 AND revision='waiting';
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_fj_summary_waiting ON pipeline_work_queue(CAST(COALESCE(json_extract(metadata_json,'$.available_at'),0) AS INTEGER),item_id) WHERE kind='file_job' AND current=1 AND revision='succeeded' AND content_text='waiting';
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_fj_wait_errors ON pipeline_work_queue(item_id) WHERE kind='file_job' AND json_extract(metadata_json,'$.error') IN ('processor_still_running','processor_response_unknown','model_missing');
    CREATE INDEX IF NOT EXISTS pipeline_work_queue_fj_policy_active ON pipeline_work_queue(item_id) WHERE kind='file_job' AND current=1 AND revision NOT IN ('succeeded','cancelled','skipped') AND json_extract(metadata_json,'$.policy_json') IS NOT NULL;
  `)}
  ${scopedRecordTable('connector_sync_state',CONNECTOR_SYNC_STATE_KINDS,`
    CREATE INDEX IF NOT EXISTS connector_sync_state_sh_capture ON connector_sync_state(content_text,current) WHERE kind='source_head';
    CREATE INDEX IF NOT EXISTS connector_sync_state_sh_ext ON connector_sync_state(item_id,revision,current) WHERE kind='source_head';
    CREATE UNIQUE INDEX IF NOT EXISTS connector_sync_state_sv_capture ON connector_sync_state(content_text) WHERE kind='source_version';
    CREATE INDEX IF NOT EXISTS connector_sync_state_sv_ext ON connector_sync_state(item_id,revision) WHERE kind='source_version';
    CREATE INDEX IF NOT EXISTS connector_sync_state_sv_rev ON connector_sync_state(item_id,revision,json_extract(metadata_json,'$.revision')) WHERE kind='source_version';
  `)}
  ${scopedRecordTable('outbound_exports',OUTBOUND_EXPORTS_KINDS)}
  ${scopedRecordTable('memory_phase_drafts',['memory_phase_output'],`
    CREATE INDEX IF NOT EXISTS memory_phase_drafts_rev_content ON memory_phase_drafts(revision,content_text);
  `)}
  ${scopedRecordTable('memory_events',MEMORY_EVENTS_KINDS,`
    CREATE INDEX IF NOT EXISTS memory_events_ctx_seq ON memory_events(kind) WHERE kind='ctx_artifact_event';
    CREATE INDEX IF NOT EXISTS memory_events_mem_seq ON memory_events(revision) WHERE kind='memory_event';
  `)}
  ${scopedRecordTable('memory_control_state',MEMORY_CONTROL_STATE_KINDS)}
  ${scopedRecordTable('file_control_state',FILE_CONTROL_STATE_KINDS,`
    CREATE INDEX IF NOT EXISTS file_control_state_kind_rev_content ON file_control_state(kind,revision,content_text);
    CREATE UNIQUE INDEX IF NOT EXISTS file_control_state_fv_identity ON file_control_state(json_extract(metadata_json,'$.source_id'),json_extract(metadata_json,'$.external_id'),revision) WHERE kind='file_version';
    CREATE INDEX IF NOT EXISTS file_control_state_fv_hash ON file_control_state(content_text) WHERE kind='file_version' AND content_text!='';
    CREATE INDEX IF NOT EXISTS file_control_state_fh_identity ON file_control_state(revision,content_text) WHERE kind='file_head';
  `)}
  ${scopedRecordTable('plugin_control_state',PLUGIN_CONTROL_STATE_KINDS,`
    CREATE INDEX IF NOT EXISTS plugin_control_state_kind_created ON plugin_control_state(kind,created_at DESC);
    CREATE INDEX IF NOT EXISTS plugin_control_state_kind_rev_content ON plugin_control_state(kind,revision,content_text);
  `)}
  ${scopedRecordTable('assistant_control_state',ASSISTANT_CONTROL_STATE_KINDS,`
    CREATE INDEX IF NOT EXISTS assistant_control_state_kind_rev_content ON assistant_control_state(kind,revision,content_text);
  `)}
  ${scopedRecordTable('material_state',MATERIAL_STATE_KINDS,`
    CREATE INDEX IF NOT EXISTS material_state_kind_rev_content ON material_state(kind,revision,content_text);
  `)}
`;

const ITEMS_OVERLAY_COLUMNS:ReadonlyArray<readonly [string,string]>=[
  ['modality',"TEXT NOT NULL DEFAULT 'document'"],
  ['source_kind',"TEXT NOT NULL DEFAULT 'unknown'"],
  ['canonical_item_id','TEXT'],
  ['semantic_fingerprint','TEXT'],
  ['device_name',"TEXT NOT NULL DEFAULT ''"],
  ['platform',"TEXT NOT NULL DEFAULT 'other'"],
  ['observed_at',"TEXT NOT NULL DEFAULT ''"],
  ['modified_at','TEXT'],
  ['occurred_end','TEXT'],
  ['time_basis',"TEXT NOT NULL DEFAULT 'unknown'"],
  ['time_precision',"TEXT NOT NULL DEFAULT 'instant'"],
  ['time_source',"TEXT NOT NULL DEFAULT 'legacy'"],
  ['participants_json',"TEXT NOT NULL DEFAULT '[]'"],
  ['owner_role',"TEXT NOT NULL DEFAULT 'unknown'"],
  ['summary','TEXT'],
  ['uri','TEXT'],
  ['content_text',"TEXT NOT NULL DEFAULT ''"],
  ['payload_json',"TEXT NOT NULL DEFAULT '{}'"],
  ['provider_meta_json',"TEXT NOT NULL DEFAULT '{}'"],
  ['capture_source','TEXT'],
  ['provenance_source_id','TEXT'],
  ['content_role','TEXT'],
  ['privacy_collection','TEXT'],
  ['privacy_excluded','INTEGER NOT NULL DEFAULT 0'],
  ['fingerprint','TEXT'],
  ['original_fingerprint','TEXT'],
  ['context_at','TEXT'],
  ['context_end','TEXT'],
  ['event_time_basis','TEXT'],
  ['observation_key','TEXT'],
  ['embedding_model','TEXT'],
  ['index_error','TEXT'],
  ['attempts','INTEGER NOT NULL DEFAULT 0'],
];

/** Predicate selecting live capture-origin rows in single-track `items` (excludes `archived_file` and soft-deleted rows). */
export const CAPTURE_ITEM_SQL='fingerprint IS NOT NULL AND deleted_at IS NULL';
export const captureItemSql=(alias?:string)=>alias?`${alias}.fingerprint IS NOT NULL AND ${alias}.deleted_at IS NULL`:CAPTURE_ITEM_SQL;
export const CAPTURE_ROW_COLS='id,device_id,occurred_at AS captured_at,created_at AS received_at,payload_json AS json,fingerprint,original_fingerprint,asset_hash AS blob_hash,mime,index_status,context_at,context_end,summary,embedding,embedding_model,index_error,attempts,observation_key,event_time_basis';
export const captureRowCols=(alias:string)=>`${alias}.id,${alias}.device_id,${alias}.occurred_at AS captured_at,${alias}.created_at AS received_at,${alias}.payload_json AS json,${alias}.fingerprint,${alias}.original_fingerprint,${alias}.asset_hash AS blob_hash,${alias}.mime,${alias}.index_status,${alias}.context_at,${alias}.context_end,${alias}.summary,${alias}.embedding,${alias}.embedding_model,${alias}.index_error,${alias}.attempts,${alias}.observation_key,${alias}.event_time_basis`;

export function backfillItemMaterialColumns(db:DatabaseSync,batchSize=500):number{
 const done=db.prepare("SELECT value FROM schema_meta WHERE key='items_materialized_version'").get();
 if(done?.value==='1')return 0;
 let lastRowId=0,updated=0;
 const update=db.prepare('UPDATE items SET capture_source=?,provenance_source_id=?,content_role=?,privacy_collection=?,privacy_excluded=? WHERE rowid=?');
 while(true){
  const rows=db.prepare('SELECT rowid AS row_id,payload_json FROM items WHERE rowid>? ORDER BY rowid LIMIT ?').all(lastRowId,batchSize) as Array<{row_id:number;payload_json:string}>;
  if(!rows.length)break;
  for(const row of rows){
   let payload:Record<string,unknown>={};
   try{const value=JSON.parse(String(row.payload_json));if(value&&typeof value==='object')payload=value as Record<string,unknown>;}catch{/* retain safe defaults for malformed legacy JSON */}
   const provenance=payload.provenance&&typeof payload.provenance==='object'?payload.provenance as Record<string,unknown>:{};
   const document=provenance.document&&typeof provenance.document==='object'?provenance.document as Record<string,unknown>:{};
   const privacy=payload.privacy&&typeof payload.privacy==='object'?payload.privacy as Record<string,unknown>:{};
   const text=(value:unknown)=>typeof value==='string'&&value?value:null;
   update.run(text(payload.source),text(provenance.sourceId),text(document.contentRole),text(privacy.collection),privacy.excluded===true?1:0,row.row_id);
   lastRowId=row.row_id;updated++;
  }
  if(rows.length<batchSize)break;
 }
 db.prepare("INSERT INTO schema_meta(key,value,updated_at) VALUES('items_materialized_version','1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(new Date().toISOString());
 return updated;
}

export function installUnifiedStorageSchema(db:DatabaseSync){
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_meta(
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID;

    ${SOURCES_DDL}
    CREATE TABLE IF NOT EXISTS assets(
      hash TEXT PRIMARY KEY,
      bytes INTEGER NOT NULL,
      parts INTEGER NOT NULL DEFAULT 1,
      format TEXT NOT NULL DEFAULT 'chunks',
      mime TEXT NOT NULL DEFAULT 'application/octet-stream',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT ''
    );

    CREATE TABLE IF NOT EXISTS items(
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      modality TEXT NOT NULL DEFAULT 'document',
      source_id TEXT,
      source_kind TEXT NOT NULL DEFAULT 'unknown',
      device_id TEXT,
      device_name TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'other',
      external_id TEXT,
      revision TEXT NOT NULL DEFAULT '1',
      canonical_item_id TEXT,
      semantic_fingerprint TEXT,
      fingerprint TEXT,
      original_fingerprint TEXT,
      title TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '',
      content_text TEXT NOT NULL DEFAULT '',
      summary TEXT,
      uri TEXT,
      asset_hash TEXT,
      mime TEXT,
      observed_at TEXT NOT NULL DEFAULT '',
      modified_at TEXT,
      occurred_at TEXT NOT NULL,
      occurred_end TEXT,
      context_at TEXT,
      context_end TEXT,
      time_basis TEXT NOT NULL DEFAULT 'unknown',
      time_precision TEXT NOT NULL DEFAULT 'instant',
      time_source TEXT NOT NULL DEFAULT 'legacy',
      event_time_basis TEXT,
      observation_key TEXT,
      participants_json TEXT NOT NULL DEFAULT '[]',
      owner_role TEXT NOT NULL DEFAULT 'unknown',
      payload_json TEXT NOT NULL DEFAULT '{}',
      provider_meta_json TEXT NOT NULL DEFAULT '{}',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      embedding BLOB,
      embedding_model TEXT,
      index_status TEXT NOT NULL DEFAULT 'pending',
      index_error TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      privacy_excluded INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT
    );

    CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS changes(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL, operation TEXT NOT NULL, changed_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS changes_entity_operation ON changes(id,operation);
    CREATE INDEX IF NOT EXISTS changes_operation_seq ON changes(operation,seq DESC);
  `);
  for(const [col,def] of ITEMS_OVERLAY_COLUMNS){
    if(!hasColumn(db,'items',col))db.exec(`ALTER TABLE items ADD COLUMN ${col} ${def}`);
  }
  backfillItemMaterialColumns(db);
  // One-time migration: expression indexes superseded by #1469 materialized
  // columns must be dropped before the column-based replacements can be created
  // under the same names. Runs once so large vaults never rebuild indexes on boot.
  const supersededItemIndexes=['items_cap_device_source_time','items_cap_collection','items_cap_source_id','items_cap_source_external','items_cap_privacy_excluded','items_cap_source','items_cap_ios_notification_key','items_cap_ui_page_scope'];
  if(!db.prepare("SELECT 1 FROM schema_meta WHERE key='items_indexes_v2'").get()){
    db.exec(supersededItemIndexes.map(name=>`DROP INDEX IF EXISTS ${name};`).join('\n'));
    db.prepare("INSERT INTO schema_meta(key,value,updated_at) VALUES('items_indexes_v2','1',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(new Date().toISOString());
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS items_occurred ON items(occurred_at DESC,id DESC) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_kind_occurred ON items(kind,occurred_at DESC,id DESC) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_source_ext ON items(source_id,external_id) WHERE source_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_asset ON items(asset_hash) WHERE asset_hash IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_kind_source ON items(kind,source_id,revision);
    CREATE INDEX IF NOT EXISTS items_canonical ON items(canonical_item_id) WHERE canonical_item_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_semantic_fp ON items(semantic_fingerprint) WHERE semantic_fingerprint IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_modality_occurred ON items(modality,occurred_at DESC,id DESC) WHERE deleted_at IS NULL AND canonical_item_id IS NULL;
    CREATE INDEX IF NOT EXISTS items_active_canonical ON items(occurred_at DESC,id DESC) WHERE deleted_at IS NULL AND canonical_item_id IS NULL AND privacy_excluded=0;
    CREATE INDEX IF NOT EXISTS items_context ON items(context_at DESC,id DESC) WHERE fingerprint IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_context_device ON items(device_id,context_at DESC,id DESC) WHERE fingerprint IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_cap_vectors ON items(embedding_model,occurred_at DESC,id) WHERE embedding IS NOT NULL AND fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_time ON items(occurred_at DESC,id DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_effective_time ON items(COALESCE(context_at,occurred_at) DESC,id DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_materialized_source ON items(capture_source,provenance_source_id,occurred_at DESC,id DESC) WHERE fingerprint IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_cap_materialized_privacy ON items(privacy_collection,privacy_excluded,capture_source,occurred_at DESC,id DESC) WHERE fingerprint IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_cap_materialized_role ON items(content_role,capture_source,mime,occurred_at DESC,id DESC) WHERE fingerprint IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_cap_context_basis ON items(event_time_basis,context_at DESC,id DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_observation_key ON items(observation_key,occurred_at,id) WHERE observation_key IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_state_series ON items(id) WHERE fingerprint IS NOT NULL AND json_extract(payload_json,'$.stateSeries.samples') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_privacy_excluded ON items(id) WHERE fingerprint IS NOT NULL AND deleted_at IS NULL AND privacy_excluded=1;
    CREATE INDEX IF NOT EXISTS items_cap_device ON items(device_id,occurred_at DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_device_capture_source ON items(device_id,capture_source,occurred_at DESC,id DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_app ON items(json_extract(payload_json,'$.appId'),occurred_at DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_source ON items(capture_source,occurred_at DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_ios_notification_key ON items(device_id,json_extract(payload_json,'$.metadata.notification.notificationKey')) WHERE fingerprint IS NOT NULL AND platform='ios' AND capture_source='notification';
    CREATE INDEX IF NOT EXISTS items_cap_ui_page_scope ON items(device_id,json_extract(payload_json,'$.appId'),json_extract(payload_json,'$.metadata.uiPage.objects[0].kind'),occurred_at DESC,id DESC) WHERE fingerprint IS NOT NULL AND capture_source='ui_page' AND json_extract(payload_json,'$.metadata.uiPage.version')=3;
    CREATE INDEX IF NOT EXISTS items_cap_coding_repository ON items(json_extract(payload_json,'$.provenance.document.coding.repositoryKey'),occurred_at DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_coding_project ON items(json_extract(payload_json,'$.provenance.document.coding.projectKey'),occurred_at DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_coding_session ON items(json_extract(payload_json,'$.provenance.document.coding.sessionId'),occurred_at DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_coding_provider ON items(json_extract(payload_json,'$.provenance.document.coding.provider'),occurred_at DESC) WHERE fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_cap_pending_received ON items(created_at,id) WHERE index_status='pending' AND fingerprint IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_index_status ON items(index_status);

    ${ITEM_OUTPUTS_UNIFIED_DDL}
    ${CONTROL_AND_QUEUE_TABLES_DDL}

    CREATE TABLE IF NOT EXISTS item_chunks(
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      start_offset INTEGER,
      end_offset INTEGER,
      text TEXT NOT NULL,
      embedding BLOB,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS item_chunks_item ON item_chunks(item_id,seq);
    CREATE INDEX IF NOT EXISTS item_chunks_artifact ON item_chunks(json_extract(metadata_json,'$.artifact_id')) WHERE json_extract(metadata_json,'$.artifact_id') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS item_chunks_unembedded ON item_chunks(json_extract(metadata_json,'$.artifact_id'),item_id) WHERE json_extract(metadata_json,'$.artifact_id') IS NOT NULL AND json_extract(metadata_json,'$.index_error') IS NULL AND embedding IS NULL;
    CREATE INDEX IF NOT EXISTS item_chunks_embed_model ON item_chunks(json_extract(metadata_json,'$.embedding_model'),json_extract(metadata_json,'$.artifact_id'),item_id) WHERE json_extract(metadata_json,'$.artifact_id') IS NOT NULL AND json_extract(metadata_json,'$.index_error') IS NULL AND embedding IS NOT NULL;

    CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
      item_id UNINDEXED,
      kind UNINDEXED,
      title,
      body,
      tokenize='trigram'
    );

    CREATE TABLE IF NOT EXISTS items_fts_keys(
      kind TEXT NOT NULL,
      item_id TEXT NOT NULL,
      fts_rowid INTEGER NOT NULL,
      PRIMARY KEY(kind, item_id, fts_rowid)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS items_fts_keys_item ON items_fts_keys(item_id, kind);
    ${DAILY_EVIDENCE_STATS_DDL}
    ${CONTEXT_ANNOTATIONS_DDL}
    ${EVIDENCE_LINKS_DDL}
    DROP TRIGGER IF EXISTS capture_import_declaration_removed;
    DROP TABLE IF EXISTS capture_import_declarations;
    DROP TABLE IF EXISTS import_owner_declarations;
    DROP TABLE IF EXISTS record_context_declarations;
    DROP TABLE IF EXISTS source_context_declarations;
    DROP TABLE IF EXISTS material_owner_declarations;
    ${RETIRED_DEPENDENCY_TABLES_DROP_SQL}
    ${RETIRED_ARTIFACT_TABLES_DROP_SQL}
    ${RETIRED_U4_1_TABLES_DROP_SQL}
    ${RETIRED_U4_2_TABLES_DROP_SQL}
    ${RETIRED_U4_3_TABLES_DROP_SQL}
  `);
  if(!isV2ExternalContentFts(db)){
    const hasSearchUdf=Boolean(db.prepare("SELECT 1 FROM pragma_function_list WHERE name='mote_search_text' LIMIT 1").get());
    if(!hasSearchUdf){
      db.function('mote_search_text',{deterministic:true},raw=>{
        try{
          const r=JSON.parse(String(raw??'{}')) as Record<string,unknown>;
          return [r.appId,r.appName,r.windowTitle,r.ocrText,r.mood].filter((v):v is string=>typeof v==='string'&&v.length>0).join('\n');
        }catch{return '';}
      });
    }
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS items_v2_fts_ai AFTER INSERT ON items WHEN new.fingerprint IS NOT NULL AND new.deleted_at IS NULL BEGIN
        INSERT INTO items_fts(item_id,kind,title,body) VALUES(new.id,'capture','',mote_search_text(new.payload_json));
        INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES('capture',new.id,last_insert_rowid());
      END;
      CREATE TRIGGER IF NOT EXISTS items_v2_fts_ad AFTER DELETE ON items WHEN old.fingerprint IS NOT NULL BEGIN
        DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='capture' AND item_id=old.id);
        DELETE FROM items_fts_keys WHERE kind='capture' AND item_id=old.id;
      END;
      CREATE TRIGGER IF NOT EXISTS items_v2_fts_au AFTER UPDATE OF payload_json,deleted_at ON items WHEN (old.fingerprint IS NOT NULL OR new.fingerprint IS NOT NULL) AND (new.payload_json!=old.payload_json OR COALESCE(new.deleted_at,'')!=COALESCE(old.deleted_at,'')) BEGIN
        DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='capture' AND item_id=old.id);
        DELETE FROM items_fts_keys WHERE kind='capture' AND item_id=old.id;
        INSERT INTO items_fts(item_id,kind,title,body) SELECT new.id,'capture','',mote_search_text(new.payload_json) WHERE new.fingerprint IS NOT NULL AND new.deleted_at IS NULL;
        INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) SELECT 'capture',new.id,last_insert_rowid() WHERE new.fingerprint IS NOT NULL AND new.deleted_at IS NULL;
      END;
    `);
    // One-time backfill for existing vaults that populated items_fts before items_fts_keys existed.
    if(!db.prepare('SELECT 1 FROM items_fts_keys LIMIT 1').get()&&db.prepare('SELECT 1 FROM items_fts LIMIT 1').get()){
      db.exec('INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) SELECT kind,item_id,rowid FROM items_fts');
    }
  }
}

export function ftsQuote(term:string):string{
  return '"'+term.replaceAll('"','""')+'"';
}

export const SOURCE_REGISTERED_SQL="json_extract(config_json,'$.id') IS NOT NULL";
export const sourceRegisteredSql=(alias?:string)=>alias?`json_extract(${alias}.config_json,'$.id') IS NOT NULL`:SOURCE_REGISTERED_SQL;
export const sourceHeadId=(sourceId:string,externalId:string)=>`sh:${JSON.stringify([sourceId,externalId])}`;
export const sourceVersionId=(sourceId:string,externalId:string,revision:string)=>`sv:${JSON.stringify([sourceId,externalId,revision])}`;
export const sourceCaptureCurrentSql=(captureExpr:string)=>
  `(NOT EXISTS(SELECT 1 FROM connector_sync_state v WHERE v.kind='source_version' AND v.content_text=${captureExpr}) OR EXISTS(SELECT 1 FROM connector_sync_state h WHERE h.kind='source_head' AND h.content_text=${captureExpr} AND h.current=1))`;
export const IMPORT_JOB_KEY_PREFIX='import_job:';
export const importJobKey=(id:string)=>`${IMPORT_JOB_KEY_PREFIX}${id}`;
export const actionJobId=(key:string)=>`aj:${key}`;
export const assistantChangeWorkId=(key:string)=>`acw:${key}`;
export const materialMemoryRequestId=(materialId:string,scope:string)=>`mmr:${JSON.stringify([materialId,scope])}`;
export const fileVersionId=(captureId:string)=>`fv:${captureId}`;
export const fileHeadId=(sourceId:string,externalId:string)=>`fh:${JSON.stringify([sourceId,externalId])}`;
export const fileJobId=(captureId:string)=>`fj:${captureId}`;
export const materialHeadId=(id:string)=>`mh:${id}`;
export const materialRevisionId=(id:string,revision:string)=>`mr:${id}@${revision}`;
export const materialEvidenceId=(anchorId:string)=>`me:${anchorId}`;
export const materialPayloadId=(hash:string)=>`mp:${hash}`;
export const materialBlockId=(id:string,revision:string,idx:number)=>`mb:${id}@${revision}#${idx}`;
export const materialBlockVersionId=(id:string,fromRevision:string,idx:number)=>`mbv:${id}@${fromRevision}#${idx}`;
export const materialRevOwnerId=(id:string,revision:string)=>`${id}@${revision}`;
export const FILE_EVIDENCE_OWNER='file';
export const FILE_EVIDENCE_ROLE='file_evidence';
export const MATERIAL_REV_OWNER='material_rev';
export const MATERIAL_ANCHOR_OWNER='material_anchor';
export const MATERIAL_ANCHOR_ROLE='evidence';

export const materialHeadsPrerequisite={owner:'unified-storage',objects:[{type:'table',name:'material_state'}]} as const satisfies SchemaPrerequisite;
export const materialSchemaInstallation={
  owner:'material',
  requires:[],
  prerequisites:[{owner:'unified-storage',objects:[{type:'table',name:'material_state'},{type:'table',name:'evidence_links'}]}],
  install(db:DatabaseSync){
    db.exec(`
      ${RETIRED_U4_2_TABLES_DROP_SQL}
      CREATE INDEX IF NOT EXISTS material_state_head_source ON material_state(content_text,updated_at DESC,item_id DESC) WHERE kind='material_head';
      CREATE INDEX IF NOT EXISTS material_state_head_recent ON material_state(current,updated_at DESC,item_id DESC) WHERE kind='material_head';
      CREATE INDEX IF NOT EXISTS material_state_head_library_order ON material_state(current,COALESCE(json_extract(metadata_json,'$.last_at'),updated_at) DESC,item_id DESC) WHERE kind='material_head';
      CREATE UNIQUE INDEX IF NOT EXISTS material_state_rev_seq ON material_state(item_id,CAST(json_extract(metadata_json,'$.sequence') AS INTEGER)) WHERE kind='material_revision';
      CREATE UNIQUE INDEX IF NOT EXISTS material_state_ev_anchor ON material_state(content_text) WHERE kind='material_evidence';
      CREATE INDEX IF NOT EXISTS material_state_ev_parent ON material_state(item_id,revision) WHERE kind='material_evidence';
      CREATE INDEX IF NOT EXISTS material_state_ev_invalidated ON material_state(item_id,content_text) WHERE kind='material_evidence' AND current=0;
      CREATE INDEX IF NOT EXISTS material_state_block_rev ON material_state(item_id,revision,CAST(json_extract(metadata_json,'$.end_offset') AS INTEGER)) WHERE kind='material_block';
      CREATE INDEX IF NOT EXISTS material_state_block_anchor ON material_state(item_id,revision,json_extract(metadata_json,'$.anchor_id')) WHERE kind='material_block';
      CREATE UNIQUE INDEX IF NOT EXISTS material_state_block_id ON material_state(item_id,revision,json_extract(metadata_json,'$.block_id')) WHERE kind='material_block';
      CREATE INDEX IF NOT EXISTS material_state_block_chunk ON material_state(json_extract(metadata_json,'$.source_chunk_id')) WHERE kind IN ('material_block','material_block_version') AND json_extract(metadata_json,'$.source_chunk_id') IS NOT NULL;
      CREATE INDEX IF NOT EXISTS material_state_bv_range ON material_state(item_id,CAST(json_extract(metadata_json,'$.start_offset') AS INTEGER),CAST(json_extract(metadata_json,'$.from_sequence') AS INTEGER),CAST(json_extract(metadata_json,'$.until_sequence') AS INTEGER)) WHERE kind='material_block_version';
      CREATE INDEX IF NOT EXISTS material_state_bv_idx ON material_state(item_id,CAST(json_extract(metadata_json,'$.idx') AS INTEGER),CAST(json_extract(metadata_json,'$.from_sequence') AS INTEGER),CAST(json_extract(metadata_json,'$.until_sequence') AS INTEGER)) WHERE kind='material_block_version';
      CREATE INDEX IF NOT EXISTS material_state_bv_anchor ON material_state(item_id,json_extract(metadata_json,'$.anchor_id'),CAST(json_extract(metadata_json,'$.from_sequence') AS INTEGER),CAST(json_extract(metadata_json,'$.until_sequence') AS INTEGER)) WHERE kind='material_block_version';
    `);
  },
} as const satisfies SchemaInstallation;

export function hasMaterialsSchema(db:DatabaseSync):boolean{
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='material_state_head_source'").get());
}

/** Insert a default `file_job` row into `pipeline_work_queue`. */
export function insertFileJob(db:DatabaseSync,captureId:string,now=new Date().toISOString()):void{
  db.prepare(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES(?,?,'file_job','waiting','waiting',?,1,?,?)`)
    .run(fileJobId(captureId),captureId,JSON.stringify({stage:'transcribe',attempts:0,available_at:0,error:null,config_revision:null,policy_json:null,reuse_allowed:1}),now,now);
}

/** Insert a `file_version` row into `file_control_state` (manifest stored as nested JSON object). */
export function insertFileVersion(db:DatabaseSync,captureId:string,sourceId:string,externalId:string,revision:string,manifest:unknown,objectHash:string|null,now=new Date().toISOString()):void{
  const manifestObj=typeof manifest==='string'?JSON.parse(manifest):manifest;
  db.prepare(`INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES(?,?,'file_version',?,?,?,1,?,?)`)
    .run(fileVersionId(captureId),captureId,revision,objectHash??'',JSON.stringify({source_id:sourceId,external_id:externalId,revision,manifest:manifestObj,object_hash:objectHash}),now,now);
}

/** Insert or delete file chunk entries in `items_fts` without triggers (transitional FTS mode). */
export function syncFileChunkFtsInsert(db:DatabaseSync,chunkId:string,text:string):void{
  if(!isV2ExternalContentFts(db)&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='items_fts_keys'").get()){
    insertItemFts(db,chunkId,'file_chunk','',text);
  }
}

export function syncFileChunkFtsDelete(db:DatabaseSync,chunkIds:readonly string[]):void{
  if(!chunkIds.length)return;
  if(!isV2ExternalContentFts(db)&&db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='items_fts_keys'").get()){
    for(const id of chunkIds)deleteItemFts(db,id,'file_chunk');
  }
}

/** Copy-on-delete: before removing `item_chunks` rows, materialize payload copies
 * for any surviving zero-copy `material_block` / `material_block_version` rows referencing them. */
export function preserveZeroCopyChunks(db:DatabaseSync,chunkIds:readonly string[]):void{
  if(!chunkIds.length)return;
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_state'").get())return;
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='item_chunks'").get())return;
  const encoded=JSON.stringify([...new Set(chunkIds)]);
  const refs=db.prepare(`SELECT DISTINCT c.id AS chunk_id,c.text,b.content_text AS payload_hash
    FROM item_chunks c
    JOIN material_state b ON b.kind IN ('material_block','material_block_version') AND json_extract(b.metadata_json,'$.source_chunk_id')=+c.id
    WHERE c.id IN (SELECT value FROM json_each(?))`).all(encoded) as Array<{chunk_id:string;text:string;payload_hash:string}>;
  if(!refs.length)return;
  const now=new Date().toISOString();
  const ins=db.prepare(`INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
    VALUES(?,?,'material_payload','1',?,'{}',1,?,?)`);
  const clr=db.prepare(`UPDATE material_state SET metadata_json=json_set(metadata_json,'$.source_chunk_id',null),updated_at=?
    WHERE kind IN ('material_block','material_block_version') AND json_extract(metadata_json,'$.source_chunk_id')=?`);
  for(const ref of refs){
    const h=ref.payload_hash||createHash('sha256').update(ref.text).digest('hex');
    if(ref.text!=='')ins.run(materialPayloadId(h),h,ref.text,now,now);
    clr.run(now,ref.chunk_id);
  }
}

/** Delete all `material_*` rows stored across `material_state`, `evidence_links`,
 * and `memory_input_plans` for the given material IDs. Returns deleted `material_head` IDs. */
export function deleteMaterialsRows(db:DatabaseSync,materialIds:readonly string[]):string[]{
  const unique=[...new Set(materialIds.filter(Boolean))];
  if(!unique.length)return [];
  const encoded=JSON.stringify(unique);
  const hasMat=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_state'").get());
  const hasLinks=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_links'").get());
  const hasPlans=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_input_plans'").get());
  if(hasPlans){
    db.prepare('DELETE FROM memory_input_plans WHERE material_id IN (SELECT value FROM json_each(?))').run(encoded);
  }
  if(hasMat&&hasLinks){
    db.prepare(`DELETE FROM evidence_links WHERE owner_type='${MATERIAL_ANCHOR_OWNER}' AND owner_id IN (
      SELECT content_text FROM material_state WHERE kind='material_evidence' AND item_id IN (SELECT value FROM json_each(?))
    )`).run(encoded);
    db.prepare(`DELETE FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id IN (
      SELECT item_id||'@'||revision FROM material_state WHERE kind='material_revision' AND item_id IN (SELECT value FROM json_each(?))
    )`).run(encoded);
  }
  if(!hasMat)return [];
  db.prepare(`DELETE FROM material_state WHERE item_id IN (SELECT value FROM json_each(?))
    AND kind IN ('material_evidence','material_block','material_block_version','material_revision')`).run(encoded);
  return (db.prepare(`DELETE FROM material_state WHERE kind='material_head' AND item_id IN (SELECT value FROM json_each(?)) RETURNING item_id`)
    .all(encoded) as Array<{item_id:string}>).map(r=>String(r.item_id));
}

/** Upsert a registered SourceConnection into Clean v2 `sources` while preserving `excluded`. */
export function upsertRegisteredSource(db:DatabaseSync,source:Record<string,unknown>):void{
  const id=String(source.id);
  const kind=String(source.kind??'custom');
  const name=String(source.name??id);
  const deviceId=typeof source.deviceId==='string'?source.deviceId:null;
  const platform=String(source.platform??'other');
  const enabled=source.enabled===false?0:1;
  const ownerAccountJson=source.ownerAccount&&typeof source.ownerAccount==='object'?JSON.stringify(source.ownerAccount):null;
  const now=new Date().toISOString();
  const createdAt=typeof source.createdAt==='string'&&source.createdAt?source.createdAt:now;
  const updatedAt=typeof source.updatedAt==='string'&&source.updatedAt?source.updatedAt:now;
  const configJson=JSON.stringify(source);
  db.prepare(`
    INSERT INTO sources(id,kind,name,device_id,platform,enabled,excluded,owner_account_json,config_json,created_at,updated_at)
    VALUES(?,?,?,?,?,?,0,?,?,?,?)
    ON CONFLICT(id) DO UPDATE SET
      kind=excluded.kind,
      name=excluded.name,
      device_id=excluded.device_id,
      platform=excluded.platform,
      enabled=excluded.enabled,
      owner_account_json=excluded.owner_account_json,
      config_json=excluded.config_json,
      updated_at=excluded.updated_at
  `).run(id,kind,name,deviceId,platform,enabled,ownerAccountJson,configJson,createdAt,updatedAt);
}

export function insertItemFts(db:DatabaseSync,itemId:string,kind:string,title:string,body:string){
  const res=db.prepare('INSERT INTO items_fts(item_id,kind,title,body) VALUES(?,?,?,?)').run(itemId,kind,title,body);
  db.prepare('INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES(?,?,?)').run(kind,itemId,Number(res.lastInsertRowid));
}

export function upsertItemFts(db:DatabaseSync,itemId:string,kind:string,title:string,body:string){
  deleteItemFts(db,itemId,kind);
  if(title||body)insertItemFts(db,itemId,kind,title,body);
}

export function deleteItemFts(db:DatabaseSync,itemId:string,kind?:string){
  if(kind){
    db.prepare('DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind=? AND item_id=?)').run(kind,itemId);
    db.prepare('DELETE FROM items_fts_keys WHERE kind=? AND item_id=?').run(kind,itemId);
  }else{
    db.prepare('DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE item_id=?)').run(itemId);
    db.prepare('DELETE FROM items_fts_keys WHERE item_id=?').run(itemId);
  }
}

function hasColumn(db:DatabaseSync,table:string,column:string):boolean{
  const cols=db.prepare(`PRAGMA table_info(${table})`).all() as Array<{name:string}>;
  return cols.some(c=>c.name===column);
}

/** True when `items_fts` is the clean v2 external-content FTS5 table managed by SQLite triggers. */
export function isV2ExternalContentFts(db:DatabaseSync):boolean{
  const row=db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='items_fts'").get() as {sql?:string}|undefined;
  return Boolean(row?.sql&&/content\s*=\s*'?items'?/i.test(row.sql));
}

/** Idempotently install the unified single-track Clean v2 schema on a database. */
export function installV2CoreOverlay(db:DatabaseSync){
  installUnifiedStorageSchema(db);
}

/** Install the pristine v2 clean storage schema on a brand-new SQLite database
 * (core domain tables + unified `evidence_links` + 3 FTS5 sync triggers only;
 * zero legacy tables, zero EAV artifact dumps, zero implicit cascade triggers). */
export function installV2StorageSchema(db:DatabaseSync){
  db.exec(`
    PRAGMA journal_mode=WAL;
    PRAGMA foreign_keys=ON;

    CREATE TABLE IF NOT EXISTS schema_meta(
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS runtime_state(
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT ''
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS assets(
      hash TEXT PRIMARY KEY,
      bytes INTEGER NOT NULL,
      parts INTEGER NOT NULL DEFAULT 1,
      format TEXT NOT NULL DEFAULT 'chunks',
      mime TEXT NOT NULL DEFAULT 'application/octet-stream',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL DEFAULT ''
    );

    ${SOURCES_DDL}

    CREATE TABLE IF NOT EXISTS items(
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT '',
      modality TEXT NOT NULL CHECK(modality IN ('event','document','conversation','blob')),
      source_id TEXT NOT NULL,
      source_kind TEXT NOT NULL,
      external_id TEXT NOT NULL,
      revision TEXT NOT NULL DEFAULT '1',
      canonical_item_id TEXT,
      semantic_fingerprint TEXT,
      device_id TEXT NOT NULL DEFAULT '',
      device_name TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'other',
      observed_at TEXT NOT NULL,
      modified_at TEXT,
      occurred_at TEXT NOT NULL,
      occurred_end TEXT,
      time_basis TEXT NOT NULL DEFAULT 'unknown',
      time_precision TEXT NOT NULL DEFAULT 'instant',
      time_source TEXT NOT NULL DEFAULT 'added_fallback',
      participants_json TEXT NOT NULL DEFAULT '[]',
      owner_role TEXT NOT NULL DEFAULT 'unknown',
      title TEXT NOT NULL DEFAULT '',
      body_text TEXT NOT NULL DEFAULT '',
      content_text TEXT NOT NULL DEFAULT '',
      summary TEXT,
      uri TEXT,
      mime TEXT,
      asset_hash TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      provider_meta_json TEXT NOT NULL DEFAULT '{}',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      embedding BLOB,
      index_status TEXT NOT NULL DEFAULT 'ready',
      capture_source TEXT,
      provenance_source_id TEXT,
      content_role TEXT,
      privacy_collection TEXT,
      privacy_excluded INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      deleted_at TEXT,
      UNIQUE(source_id,external_id)
    );
    CREATE INDEX IF NOT EXISTS items_active_canonical ON items(occurred_at DESC,id DESC) WHERE deleted_at IS NULL AND canonical_item_id IS NULL AND privacy_excluded=0;
    CREATE INDEX IF NOT EXISTS items_modality_occurred ON items(modality,occurred_at DESC,id DESC) WHERE deleted_at IS NULL AND canonical_item_id IS NULL;
    CREATE INDEX IF NOT EXISTS items_source_occurred ON items(source_id,occurred_at DESC) WHERE deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_asset ON items(asset_hash) WHERE asset_hash IS NOT NULL AND deleted_at IS NULL;
    CREATE INDEX IF NOT EXISTS items_canonical ON items(canonical_item_id) WHERE canonical_item_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS items_semantic_fp ON items(semantic_fingerprint) WHERE semantic_fingerprint IS NOT NULL AND deleted_at IS NULL;

    CREATE TABLE IF NOT EXISTS item_outputs(
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN (${OUTPUT_KINDS_SQL})),
      revision TEXT NOT NULL DEFAULT '1',
      content_text TEXT NOT NULL DEFAULT '',
      metadata_json TEXT NOT NULL DEFAULT '{}',
      current INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS item_outputs_item ON item_outputs(item_id,kind,current);
    CREATE INDEX IF NOT EXISTS item_outputs_kind ON item_outputs(kind,updated_at DESC);

    CREATE TABLE IF NOT EXISTS item_chunks(
      id TEXT PRIMARY KEY,
      item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
      seq INTEGER NOT NULL,
      start_offset INTEGER,
      end_offset INTEGER,
      text TEXT NOT NULL,
      embedding BLOB,
      metadata_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS item_chunks_item ON item_chunks(item_id,seq);
    CREATE INDEX IF NOT EXISTS item_chunks_artifact ON item_chunks(json_extract(metadata_json,'$.artifact_id')) WHERE json_extract(metadata_json,'$.artifact_id') IS NOT NULL;
    CREATE INDEX IF NOT EXISTS item_chunks_unembedded ON item_chunks(json_extract(metadata_json,'$.artifact_id'),item_id) WHERE json_extract(metadata_json,'$.artifact_id') IS NOT NULL AND json_extract(metadata_json,'$.index_error') IS NULL AND embedding IS NULL;
    CREATE INDEX IF NOT EXISTS item_chunks_embed_model ON item_chunks(json_extract(metadata_json,'$.embedding_model'),json_extract(metadata_json,'$.artifact_id'),item_id) WHERE json_extract(metadata_json,'$.artifact_id') IS NOT NULL AND json_extract(metadata_json,'$.index_error') IS NULL AND embedding IS NOT NULL;

    CREATE VIRTUAL TABLE IF NOT EXISTS items_fts USING fts5(
      title,
      content_text,
      content='items',
      content_rowid='rowid',
      tokenize='trigram'
    );
    CREATE TRIGGER IF NOT EXISTS items_v2_fts_ai AFTER INSERT ON items WHEN new.deleted_at IS NULL BEGIN
      INSERT INTO items_fts(rowid,title,content_text) VALUES(new.rowid,new.title,new.content_text);
    END;
    CREATE TRIGGER IF NOT EXISTS items_v2_fts_ad AFTER DELETE ON items WHEN old.deleted_at IS NULL BEGIN
      INSERT INTO items_fts(items_fts,rowid,title,content_text) VALUES('delete',old.rowid,old.title,old.content_text);
    END;
    CREATE TRIGGER IF NOT EXISTS items_v2_fts_au AFTER UPDATE OF title,content_text,deleted_at ON items BEGIN
      INSERT INTO items_fts(items_fts,rowid,title,content_text) SELECT 'delete',old.rowid,old.title,old.content_text WHERE old.deleted_at IS NULL;
      INSERT INTO items_fts(rowid,title,content_text) SELECT new.rowid,new.title,new.content_text WHERE new.deleted_at IS NULL;
    END;

    ${EVIDENCE_LINKS_DDL}

    CREATE TABLE IF NOT EXISTS jobs(
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      subject_item_id TEXT,
      lane TEXT NOT NULL DEFAULT 'default',
      pool TEXT NOT NULL DEFAULT 'default',
      state TEXT NOT NULL DEFAULT 'queued',
      priority INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      blocked_reason TEXT,
      last_error TEXT,
      next_run_at TEXT,
      payload_json TEXT NOT NULL DEFAULT '{}',
      result_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS jobs_dispatch ON jobs(state,next_run_at,priority DESC,created_at ASC);
    CREATE INDEX IF NOT EXISTS jobs_subject ON jobs(subject_item_id) WHERE subject_item_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS jobs_kind_state ON jobs(kind,state);

    CREATE TABLE IF NOT EXISTS memories(
      id TEXT PRIMARY KEY,
      domain TEXT NOT NULL DEFAULT 'personal',
      kind TEXT NOT NULL DEFAULT 'fact',
      status TEXT NOT NULL DEFAULT 'active',
      title TEXT NOT NULL DEFAULT '',
      statement TEXT NOT NULL DEFAULT '',
      event_time_start TEXT,
      event_time_end TEXT,
      event_time_basis TEXT NOT NULL DEFAULT 'occurred',
      sort_at INTEGER NOT NULL DEFAULT 0,
      superseded_by TEXT,
      superseded_at TEXT,
      valid_from TEXT,
      valid_until TEXT,
      tier TEXT,
      json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS memories_status_sort ON memories(status,sort_at DESC);
    CREATE INDEX IF NOT EXISTS memories_materialized_status_sort ON memories(status,superseded_by,sort_at DESC,created_at DESC,id DESC);
    CREATE INDEX IF NOT EXISTS memories_materialized_validity ON memories(valid_from,valid_until,status,superseded_by);
    CREATE INDEX IF NOT EXISTS memories_materialized_tier_kind ON memories(tier,kind,status,sort_at DESC);
    CREATE INDEX IF NOT EXISTS memories_materialized_pending ON memories(id) WHERE status IS NULL;
    ${DAILY_EVIDENCE_STATS_DDL}

    CREATE TABLE IF NOT EXISTS conversations(
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT '',
      json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assistant_cards(
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'open',
      json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS assistant_commitments(
      id TEXT PRIMARY KEY,
      status TEXT NOT NULL DEFAULT 'open',
      json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS plugin_kv(
      plugin_id TEXT NOT NULL,
      namespace TEXT NOT NULL DEFAULT 'default',
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY(plugin_id,namespace,key)
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS plugin_center(
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS devices(
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL DEFAULT '',
      platform TEXT NOT NULL DEFAULT 'other',
      json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS changes(
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      entity_type TEXT NOT NULL,
      entity_id TEXT NOT NULL,
      op TEXT NOT NULL,
      at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hotword_entries(
      id TEXT PRIMARY KEY,
      term TEXT NOT NULL,
      json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS hotword_aliases(
      alias TEXT PRIMARY KEY,
      entry_id TEXT NOT NULL REFERENCES hotword_entries(id) ON DELETE CASCADE
    ) WITHOUT ROWID;

    CREATE TABLE IF NOT EXISTS voiceprints(
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL DEFAULT '',
      is_owner INTEGER NOT NULL DEFAULT 0,
      embedding BLOB,
      json TEXT NOT NULL DEFAULT '{}',
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS connections(
      id TEXT PRIMARY KEY,
      scope TEXT NOT NULL,
      json TEXT NOT NULL DEFAULT '{}',
      revoked_at TEXT,
      created_at TEXT NOT NULL
    );
    ${CONTEXT_ANNOTATIONS_DDL}
  `);
  const now=new Date().toISOString();
  db.prepare("INSERT OR REPLACE INTO schema_meta(key,value,updated_at) VALUES('schema_version',?,?)").run(String(V2_SCHEMA_VERSION),now);
}
