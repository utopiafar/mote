// Frozen negative catalog assertions for the pre-epoch storage owners.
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
export const RETIRED_U4_3_TABLES=[
  'captures_fts',
  'captures',
] as const;
