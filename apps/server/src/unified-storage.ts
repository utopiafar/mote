/** Shared record kinds and stable identities. PostgreSQL owns the schema. */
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
  // Frozen in Epoch 8 `memory_control_state` CHECK constraint; unused by runtime.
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

export const CAPTURE_ITEM_SQL='fingerprint IS NOT NULL AND deleted_at IS NULL';
export const captureItemSql=(alias?:string)=>alias?`${alias}.fingerprint IS NOT NULL AND ${alias}.deleted_at IS NULL`:CAPTURE_ITEM_SQL;

export const SOURCE_REGISTERED_SQL="(config_json->>'id') IS NOT NULL";
export const sourceRegisteredSql=(alias?:string)=>alias?`(${alias}.config_json->>'id') IS NOT NULL`:SOURCE_REGISTERED_SQL;
export const sourceHeadId=(sourceId:string,externalId:string)=>`sh:${JSON.stringify([sourceId,externalId])}`;
export const sourceVersionId=(sourceId:string,externalId:string,revision:string)=>`sv:${JSON.stringify([sourceId,externalId,revision])}`;
export const sourceCaptureCurrentSql=(captureExpr:string)=>
  `(NOT EXISTS(SELECT 1 FROM connector_sync_state v WHERE v.kind='source_version' AND v.content_text=${captureExpr}) OR EXISTS(SELECT 1 FROM connector_sync_state h WHERE h.kind='source_head' AND h.content_text=${captureExpr} AND h.current))`;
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
