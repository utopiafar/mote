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
    owner_question_replies:'length(CAST(question_id AS BLOB))+length(CAST(request_id AS BLOB))+length(CAST(request_hash AS BLOB))+128',
    owner_questions:'length(CAST(json AS BLOB))+length(CAST(id AS BLOB))+length(CAST(identity AS BLOB))+256',
  }),
  'capture-intake':Object.freeze({
    captures:'length(CAST(json AS BLOB))',
    source_connections:'length(CAST(json AS BLOB))',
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
    file_artifacts:'length(CAST(json AS BLOB))',
    file_chunks:'length(CAST(text AS BLOB))+COALESCE(length(embedding),0)',
    file_versions:'length(CAST(manifest AS BLOB))',
  }),
  'import-services':Object.freeze({
    import_jobs:'length(CAST(json AS BLOB))',
  }),
  'materials':Object.freeze({
    context_annotations:'length(CAST(target_id AS BLOB))+length(CAST(note AS BLOB))+128',
    material_block_payloads:'length(CAST(text AS BLOB))',
    material_block_versions:'256',
    material_blocks:'256',
    material_evidence:'128',
    material_evidence_dependencies:'128',
    material_members:'256',
    material_memory_requests:'length(CAST(required_json AS BLOB))+COALESCE(length(CAST(binding_json AS BLOB)),0)+512',
    material_revisions:'length(CAST(manifest AS BLOB))+256',
  }),
  'memory-record-repository':Object.freeze({
    memories:'length(CAST(json AS BLOB))',
    memory_batches:'length(CAST(json AS BLOB))',
    memory_deletions:'length(CAST(json AS BLOB))',
    memory_input_authorizations:'length(CAST(source_id AS BLOB))+length(CAST(input_key AS BLOB))+length(CAST(scope AS BLOB))+COALESCE(length(CAST(binding_json AS BLOB)),0)+256',
    memory_input_plans:'length(CAST(json AS BLOB))',
    memory_jobs:'length(CAST(json AS BLOB))',
    memory_provider_evidence_revocations:'length(CAST(json AS BLOB))+length(CAST(id AS BLOB))+length(CAST(state AS BLOB))+136',
  }),
  'observability-platform':Object.freeze({
    model_prices:'length(CAST(json AS BLOB))',
    model_usage:'length(CAST(json AS BLOB))',
  }),
  'query-runs':Object.freeze({
    query_runs:'length(CAST(json AS BLOB))',
  }),
  'vault-platform':Object.freeze({
    assets:'bytes',
    assistant_control_state:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    connector_sync_state:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    evidence_links:'length(CAST(owner_type AS BLOB))+length(CAST(owner_id AS BLOB))+length(CAST(target_type AS BLOB))+length(CAST(target_id AS BLOB))+length(CAST(role AS BLOB))+length(CAST(metadata_json AS BLOB))+64',
    file_control_state:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    items:'length(CAST(title AS BLOB))+length(CAST(body_text AS BLOB))+length(CAST(metadata_json AS BLOB))+COALESCE(length(embedding),0)+128',
    item_outputs:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    item_chunks:'length(CAST(text AS BLOB))+COALESCE(length(embedding),0)+length(CAST(metadata_json AS BLOB))+96',
    material_state:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    memory_control_state:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    memory_events:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    memory_phase_drafts:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    outbound_exports:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    pipeline_work_queue:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    plugin_control_state:'length(CAST(content_text AS BLOB))+length(CAST(metadata_json AS BLOB))+128',
    plugin_kv:'length(CAST(value_json AS BLOB))+64',
    runtime_state:'length(CAST(value AS BLOB))+64',
  }),
});
