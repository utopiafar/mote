import type {StorageMeters} from './storage-ledger.js';

/** Vault and domain tables installed before their feature plugin's own
 * constructor runs. Each group is the owning plugin's declared logical
 * accounting; plugin-created journals register from their own module when
 * they install the tables (see StorageLedger.register). The ledger itself
 * holds no table names. */
export const vaultStorageMeters:Readonly<Record<string,StorageMeters>>=Object.freeze({
  'actions-services':Object.freeze({
    action_meta:'length(CAST(json AS BLOB))',
    action_proposals:'length(CAST(json AS BLOB))',
    action_targets:'length(CAST(json AS BLOB))',
    todos:'length(CAST(json AS BLOB))',
  }),
  'activity-services':Object.freeze({
    insight_runs:'length(CAST(json AS BLOB))',
    owner_question_dependencies:'length(CAST(question_id AS BLOB))+length(CAST(evidence_id AS BLOB))+64',
    owner_question_replies:'length(CAST(question_id AS BLOB))+length(CAST(request_id AS BLOB))+length(CAST(request_hash AS BLOB))+128',
    owner_questions:'length(CAST(json AS BLOB))+length(CAST(id AS BLOB))+length(CAST(identity AS BLOB))+256',
  }),
  'authorization-platform':Object.freeze({
    background_model_authorization:'length(CAST(json AS BLOB))+128',
  }),
  'capture-intake':Object.freeze({
    blobs:'bytes',
    captures:'length(CAST(json AS BLOB))',
    source_connections:'length(CAST(json AS BLOB))',
  }),
  'connector-host':Object.freeze({
    mcp_import_manifests:'length(CAST(source_id AS BLOB))+length(CAST(identity AS BLOB))+length(CAST(members AS BLOB))+128',
  }),
  'conversations':Object.freeze({
    conversation_retired_roots:'length(CAST(json AS BLOB))+length(CAST(id AS BLOB))+128',
    conversation_retired_turn_roots:'length(CAST(conversation_id AS BLOB))+length(CAST(turn_id AS BLOB))+length(CAST(evidence_id AS BLOB))+length(CAST(result_run_id AS BLOB))+128',
    conversation_turns:'length(CAST(json AS BLOB))',
    conversations:'length(CAST(json AS BLOB))',
  }),
  'execution-platform':Object.freeze({
    jobs:'length(CAST(input AS BLOB))+coalesce(length(CAST(payload_json AS BLOB)),0)+coalesce(length(CAST(failure_json AS BLOB)),0)+512',
  }),
  'files-source':Object.freeze({
    archived_files:'length(CAST(json AS BLOB))',
    file_artifacts:'length(CAST(json AS BLOB))',
    file_blobs:'bytes',
    file_chunks:'length(CAST(text AS BLOB))+COALESCE(length(embedding),0)',
    file_objects:'bytes',
    file_parts:'bytes',
    file_reviews:'length(CAST(json AS BLOB))',
    file_snapshot_index:'length(CAST(json AS BLOB))+128',
    file_snapshot_inputs:'256',
    file_snapshot_text:'192',
    file_uploads:'length(CAST(manifest AS BLOB))',
    file_versions:'length(CAST(manifest AS BLOB))',
  }),
  'import-services':Object.freeze({
    capture_import_declarations:'256',
    image_intake_overrides:'192',
    import_jobs:'length(CAST(json AS BLOB))',
    import_owner_declarations:'length(CAST(json AS BLOB))+256',
    import_upload_parts:'bytes',
    import_uploads:'length(CAST(json AS BLOB))',
  }),
  'materials':Object.freeze({
    context_artifacts:'length(CAST(json AS BLOB))',
    context_contents:'length(CAST(json AS BLOB))',
    material_block_payloads:'length(CAST(text AS BLOB))',
    material_block_versions:'256',
    material_blocks:'256',
    material_coding_snapshots:'256',
    material_evidence:'128',
    material_evidence_context:'length(CAST(json AS BLOB))+128',
    material_evidence_dependencies:'128',
    material_index_garbage:'64',
    material_index_requests:'length(CAST(material_id AS BLOB))+length(CAST(revision AS BLOB))+length(CAST(state AS BLOB))+coalesce(length(CAST(error AS BLOB)),0)+128',
    material_members:'256',
    material_memory_requests:'length(CAST(required_json AS BLOB))+COALESCE(length(CAST(binding_json AS BLOB)),0)+512',
    material_owner_declarations:'length(CAST(json AS BLOB))+length(CAST(material_id AS BLOB))+length(CAST(id AS BLOB))+128',
    material_revisions:'length(CAST(manifest AS BLOB))+256',
    record_context_declarations:'length(CAST(json AS BLOB))+length(CAST(capture_id AS BLOB))+256',
    source_archive_groups:'length(CAST(group_key AS BLOB))+256',
    source_archive_heads:'384',
    source_archive_indexed_sources:'128',
    source_archive_sizes:'bytes',
    source_archive_versions:'512',
    source_context_declarations:'length(CAST(json AS BLOB))+length(CAST(source_id AS BLOB))+256',
  }),
  'media-processing':Object.freeze({
    image_attachment_intents:'256',
    image_backfill_items:'length(CAST(batch_id AS BLOB))+length(CAST(capture_id AS BLOB))+coalesce(length(CAST(intent_id AS BLOB)),0)+128',
    image_backfills:'length(CAST(query AS BLOB))+256',
    image_inputs:'coalesce(length(CAST(policy_json AS BLOB)),0)+512',
    image_products:'length(CAST(json AS BLOB))+length(CAST(fingerprint AS BLOB))+256',
    media_model_intents:'length(CAST(capture_id AS BLOB))+length(CAST(phase AS BLOB))+length(CAST(intent_id AS BLOB))+128',
    perception_results:'length(CAST(json AS BLOB))',
  }),
  'memory-lifecycle':Object.freeze({
    memory_lifecycle_effective:'length(CAST(json AS BLOB))',
    memory_lifecycle_state:'length(CAST(json AS BLOB))',
    memory_phase_outputs:'length(CAST(json AS BLOB))+256',
    memory_recipe_settings:'length(CAST(json AS BLOB))',
    working_memories:'length(CAST(json AS BLOB))',
  }),
  'memory-record-repository':Object.freeze({
    memories:'length(CAST(json AS BLOB))',
    memory_batches:'length(CAST(json AS BLOB))',
    memory_deletion_dependencies:'length(CAST(deletion_id AS BLOB))+length(CAST(evidence_id AS BLOB))+length(CAST(origin_keys AS BLOB))+length(CAST(lineage_keys AS BLOB))+128',
    memory_deletions:'length(CAST(json AS BLOB))',
    memory_input_authorizations:'length(CAST(source_id AS BLOB))+length(CAST(input_key AS BLOB))+length(CAST(scope AS BLOB))+COALESCE(length(CAST(binding_json AS BLOB)),0)+256',
    memory_input_plans:'length(CAST(json AS BLOB))',
    memory_integration_deliveries:'length(CAST(json AS BLOB))+length(CAST(operation_id AS BLOB))+length(CAST(inputs_hash AS BLOB))+coalesce(length(CAST(step_id AS BLOB)),0)+128',
    memory_job_dependencies:'length(CAST(job_id AS BLOB))+length(CAST(evidence_id AS BLOB))+64',
    memory_jobs:'length(CAST(json AS BLOB))',
    memory_provider_evidence_revocations:'length(CAST(json AS BLOB))+length(CAST(id AS BLOB))+length(CAST(state AS BLOB))+136',
  }),
  'memory-topics':Object.freeze({
    context_topic_batches:'length(CAST(json AS BLOB))+length(CAST(operation_id AS BLOB))+128',
    context_topic_heads:'length(CAST(snapshot_key AS BLOB))+length(CAST(operation_id AS BLOB))+128',
  }),
  'observability-platform':Object.freeze({
    model_prices:'length(CAST(json AS BLOB))',
    model_usage:'length(CAST(json AS BLOB))',
  }),
  'processing-services':Object.freeze({
    file_configuration_snapshots:'length(CAST(receipt AS BLOB))+128',
    file_semantic_calls:'128',
    file_semantic_withdrawals:'128',
    file_summary_pages:'length(CAST(json AS BLOB))+length(CAST(capture_id AS BLOB))+length(CAST(fingerprint AS BLOB))+128',
  }),
  'query-runs':Object.freeze({
    query_runs:'length(CAST(json AS BLOB))',
  }),
  'vault-platform':Object.freeze({
    assets:'bytes',
  }),
});
