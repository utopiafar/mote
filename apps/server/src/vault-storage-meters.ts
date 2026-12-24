import type {StorageMeters} from './storage-ledger.js';

/** Vault and domain tables installed before their feature plugin's own
 * constructor runs. Each group is the owning plugin's declared logical
 * accounting; plugin-created journals register from their own module when
 * they install the tables (see StorageLedger.register). The ledger itself
 * holds no table names. */
export const vaultStorageMeters:Readonly<Record<string,StorageMeters>>=Object.freeze({
  'actions-services':Object.freeze({
    action_meta:'row',
    action_proposals:'row',
    action_targets:'row',
    todos:'row',
  }),
  'activity-services':Object.freeze({
    insight_runs:'row',
    owner_question_replies:'row',
    owner_questions:'row',
  }),
  'capture-intake':Object.freeze({
    sources:'row',
  }),
  'conversations':Object.freeze({
    conversation_retired_roots:'row',
    conversation_retired_turn_roots:'row',
    conversation_turns:'row',
    conversations:'row',
  }),
  'execution-platform':Object.freeze({
    jobs:'row',
  }),
  'files-source':Object.freeze({}),
  'import-services':Object.freeze({}),
  'materials':Object.freeze({
    context_annotations:'row',
  }),
  'memory-record-repository':Object.freeze({
    memories:'row',
    memory_batches:'row',
    memory_deletions:'row',
    memory_input_authorizations:'row',
    memory_input_plans:'row',
    memory_jobs:'row',
    memory_provider_evidence_revocations:'row',
  }),
  'observability-platform':Object.freeze({
    model_prices:'row',
    model_usage:'row',
  }),
  'query-runs':Object.freeze({
    query_runs:'row',
  }),
  'task-records':Object.freeze({task_records:'row'}),
  'vault-platform':Object.freeze({
    assets:'bytes',
    files:'row',
    file_uploads:'row',
    file_parts:'row',
    item_cold_payloads:'row',
    assistant_control_state:'row',
    connector_sync_state:'row',
    evidence_links:'row',
    file_control_state:'row',
    items:'row',
    item_outputs:'row',
    item_chunks:'row',
    material_state:'row',
    memory_control_state:'row',
    memory_events:'row',
    memory_phase_drafts:'row',
    outbound_exports:'row',
    pipeline_work_queue:'row',
    plugin_control_state:'row',
    plugin_kv:'row',
    runtime_state:'row',
  }),
});
