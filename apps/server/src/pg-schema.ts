import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {closeSync,fsyncSync,lstatSync,openSync,readFileSync,readdirSync,renameSync,unlinkSync,writeFileSync} from 'node:fs';
import {privateDirectory} from './private-storage.js';
import {PgDatabase,PgTransaction,type PgExecutor} from './pg-database.js';
import {escapeLiteral} from 'pg';
import {ALL_SCOPES} from './projection-scopes.js';
import {StoreError} from './store-error.js';
import {LEGACY_ENCRYPTION_ERROR} from './legacy-encryption-check.mjs';
import {
  ALLOWED_ITEM_OUTPUT_KINDS, ASSISTANT_CONTROL_STATE_KINDS, CONNECTOR_SYNC_STATE_KINDS,
  FILE_CONTROL_STATE_KINDS, MATERIAL_STATE_KINDS, MEMORY_CONTROL_STATE_KINDS, MEMORY_EVENTS_KINDS,
  OUTBOUND_EXPORTS_KINDS, PIPELINE_WORK_QUEUE_KINDS, PLUGIN_CONTROL_STATE_KINDS,
} from './unified-storage.js';

export const PG_EPOCH8_VERSION = 8;

const vault = `
  CREATE TABLE IF NOT EXISTS runtime_state (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS projection_revisions (
    name TEXT PRIMARY KEY, value BIGINT NOT NULL DEFAULT 0 CHECK (value >= 0)
  );
  CREATE TABLE IF NOT EXISTS change_sequences (
    name TEXT PRIMARY KEY, value BIGINT NOT NULL DEFAULT 0 CHECK (value BETWEEN 0 AND 9007199254740991)
  );
  CREATE TABLE IF NOT EXISTS changes (
    seq BIGINT PRIMARY KEY, id TEXT NOT NULL, operation TEXT NOT NULL,
    changed_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS changes_entity ON changes (id, operation);
  CREATE INDEX IF NOT EXISTS changes_operation ON changes (operation, seq DESC);
  CREATE TABLE IF NOT EXISTS devices (
    id TEXT PRIMARY KEY, name TEXT NOT NULL DEFAULT '', platform TEXT NOT NULL DEFAULT 'other',
    json JSONB NOT NULL DEFAULT '{}', updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS sources (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, name TEXT NOT NULL DEFAULT '', device_id TEXT,
    platform TEXT NOT NULL DEFAULT 'other', enabled BOOLEAN NOT NULL DEFAULT true,
    excluded BOOLEAN NOT NULL DEFAULT false, owner_account_json JSONB, config_json JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS sources_kind ON sources (kind);
  CREATE TABLE IF NOT EXISTS connections (
    id TEXT PRIMARY KEY, scope TEXT NOT NULL, json JSONB NOT NULL, revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS assets (
    hash TEXT PRIMARY KEY, bytes BIGINT NOT NULL CHECK (bytes >= 0), parts INTEGER NOT NULL DEFAULT 1,
    format TEXT NOT NULL DEFAULT 'chunks', mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    metadata_json JSONB NOT NULL DEFAULT '{}', created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS asset_references (
    owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, role TEXT NOT NULL,
    asset_hash TEXT NOT NULL REFERENCES assets(hash), created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_type, owner_id, role, asset_hash)
  );
  CREATE INDEX IF NOT EXISTS asset_references_hash ON asset_references (asset_hash);
  CREATE TABLE IF NOT EXISTS asset_pins (
    id TEXT PRIMARY KEY, asset_hash TEXT NOT NULL REFERENCES assets(hash),
    expires_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS asset_pins_hash ON asset_pins (asset_hash, expires_at);
  CREATE TABLE IF NOT EXISTS file_uploads (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL, external_id TEXT, mime TEXT NOT NULL,
    bytes BIGINT NOT NULL CHECK (bytes >= 0), expected_hash TEXT, state TEXT NOT NULL,
    metadata_json JSONB NOT NULL DEFAULT '{}', expires_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS file_uploads_expiry ON file_uploads (expires_at);
  CREATE TABLE IF NOT EXISTS file_parts (
    upload_id TEXT NOT NULL REFERENCES file_uploads(id) ON DELETE CASCADE, idx INTEGER NOT NULL,
    bytes BIGINT NOT NULL CHECK (bytes >= 0), hash TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (upload_id, idx)
  );
`;

// The unified ingest path supplies the materialized fields. Context time is
// the existing effectiveAt/effectiveEnd pair, never a second time resolver here.
// Captures can retain multiple revisions of the same external source identity.
function evidence(embedding: string) {
  return `
  CREATE TABLE IF NOT EXISTS items (
    ingest_seq BIGINT GENERATED ALWAYS AS IDENTITY,
    id TEXT PRIMARY KEY, kind TEXT NOT NULL,
    modality TEXT NOT NULL DEFAULT 'document' CHECK (modality IN ('event','document','conversation','blob')),
    source_id TEXT, source_kind TEXT NOT NULL DEFAULT 'unknown', external_id TEXT,
    revision TEXT NOT NULL DEFAULT '1', canonical_item_id TEXT, semantic_fingerprint TEXT,
    fingerprint TEXT, original_fingerprint TEXT, device_id TEXT, device_name TEXT NOT NULL DEFAULT '',
    platform TEXT NOT NULL DEFAULT 'other', app_id TEXT, title TEXT NOT NULL DEFAULT '',
    body_text TEXT NOT NULL DEFAULT '', content_text TEXT NOT NULL DEFAULT '', summary TEXT,
    uri TEXT, asset_hash TEXT, mime TEXT, observed_at TIMESTAMPTZ, modified_at TIMESTAMPTZ,
    occurred_at TIMESTAMPTZ NOT NULL, occurred_end TIMESTAMPTZ,
    context_at TIMESTAMPTZ, context_end TIMESTAMPTZ, event_time_basis TEXT, observation_key TEXT,
    time_basis TEXT NOT NULL DEFAULT 'unknown', time_precision TEXT NOT NULL DEFAULT 'instant',
    time_source TEXT NOT NULL DEFAULT 'added_fallback', participants_json JSONB NOT NULL DEFAULT '[]',
    owner_role TEXT NOT NULL DEFAULT 'unknown', payload_json JSONB NOT NULL DEFAULT '{}',
    provider_meta_json JSONB NOT NULL DEFAULT '{}', metadata_json JSONB NOT NULL DEFAULT '{}',
    capture_source TEXT, provenance_source_id TEXT, content_role TEXT, privacy_collection TEXT,
    privacy_excluded BOOLEAN NOT NULL DEFAULT false, index_status TEXT NOT NULL DEFAULT 'pending',
    index_error TEXT, attempts INTEGER NOT NULL DEFAULT 0, embedding ${embedding}, embedding_model TEXT,
    search_text TEXT NOT NULL DEFAULT '', indexable_capture_text BOOLEAN NOT NULL DEFAULT false,
    ocr_status TEXT, central_ocr_status TEXT, image_device_hash TEXT, screen_image_mode TEXT,
    image_policy JSONB, catalog_parent TEXT, historical_followup BOOLEAN,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    deleted_at TIMESTAMPTZ
  );
  CREATE INDEX IF NOT EXISTS items_search ON items USING gin (search_text gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS items_context ON items (context_at DESC, id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS items_context_end ON items (context_end) WHERE context_end IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_context_basis ON items (event_time_basis, context_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS items_missing_observation ON items (id)
    WHERE fingerprint IS NOT NULL AND observation_key IS NULL AND deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS items_observation ON items (observation_key, occurred_at, id) WHERE observation_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_indexable ON items (indexable_capture_text, index_status, created_at, id)
    WHERE indexable_capture_text AND deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS items_ocr ON items (ocr_status, context_at DESC) WHERE ocr_status IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_central_ocr ON items (central_ocr_status, context_at DESC) WHERE central_ocr_status IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_image_device ON items (image_device_hash) WHERE image_device_hash IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_screen_mode ON items (screen_image_mode, occurred_at DESC) WHERE screen_image_mode IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_image_policy ON items USING gin (image_policy) WHERE image_policy IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_catalog ON items (catalog_parent, source_id) WHERE catalog_parent IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_followup ON items (historical_followup, context_at DESC) WHERE historical_followup IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_state_series ON items (id)
    WHERE deleted_at IS NULL AND payload_json ? 'stateSeries';
  CREATE INDEX IF NOT EXISTS items_occurred ON items (occurred_at DESC, id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS items_kind_time ON items (kind, occurred_at DESC, id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS items_source_ext ON items (source_id, external_id, revision) WHERE source_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_browser_session ON items (source_id,(provider_meta_json#>>'{browser,sessionId}'),context_at,id)
    WHERE deleted_at IS NULL AND provider_meta_json#>>'{browser,kind}'='message';
  CREATE INDEX IF NOT EXISTS items_browser_reading ON items (source_id,
    md5(coalesce(nullif(lower(regexp_replace(btrim(title),'[[:space:]]+',' ','g')),''),uri)),context_at DESC,id DESC)
    WHERE deleted_at IS NULL AND provider_meta_json#>>'{browser,kind}' IN ('article','answer');
  CREATE INDEX IF NOT EXISTS items_browser_overlap ON items (context_at DESC,id DESC)
    WHERE deleted_at IS NULL AND provider_meta_json#>>'{browser,kind}' IN ('article','answer');
  CREATE INDEX IF NOT EXISTS items_device_time ON items (device_id, context_at DESC, id DESC) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS items_app_time ON items (app_id, occurred_at DESC) WHERE app_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_asset ON items (asset_hash) WHERE asset_hash IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_canonical ON items (canonical_item_id) WHERE canonical_item_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_semantic_fp ON items (semantic_fingerprint) WHERE semantic_fingerprint IS NOT NULL AND deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS items_capture_backfill ON items(ingest_seq) WHERE fingerprint IS NOT NULL AND deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS items_active ON items (modality, occurred_at DESC, id DESC)
    WHERE deleted_at IS NULL AND canonical_item_id IS NULL AND NOT privacy_excluded;
  CREATE INDEX IF NOT EXISTS items_capture_source ON items (capture_source, provenance_source_id, occurred_at DESC) WHERE deleted_at IS NULL;
  CREATE INDEX IF NOT EXISTS items_privacy_excluded ON items (id) WHERE privacy_excluded;
  CREATE INDEX IF NOT EXISTS items_collection ON items (privacy_collection, content_role, occurred_at DESC) WHERE NOT privacy_excluded;
  CREATE INDEX IF NOT EXISTS items_embedding_model ON items (embedding_model, occurred_at DESC) WHERE embedding IS NOT NULL;
  CREATE INDEX IF NOT EXISTS items_index_status ON items (index_status);
  CREATE INDEX IF NOT EXISTS items_pending ON items (created_at, id) WHERE index_status = 'pending';

  CREATE TABLE IF NOT EXISTS item_chunks (
    id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE,
    seq INTEGER NOT NULL, start_offset BIGINT, end_offset BIGINT, content_text TEXT NOT NULL,
    embedding ${embedding}, metadata_json JSONB NOT NULL DEFAULT '{}',
    artifact_id TEXT GENERATED ALWAYS AS (metadata_json->>'artifact_id') STORED,
    embedding_model TEXT GENERATED ALWAYS AS (metadata_json->>'embedding_model') STORED,
    index_error TEXT GENERATED ALWAYS AS (metadata_json->>'index_error') STORED,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS chunks_item ON item_chunks (item_id, seq);
  CREATE INDEX IF NOT EXISTS chunks_search ON item_chunks USING gin (content_text gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS chunks_artifact ON item_chunks (artifact_id, item_id) WHERE artifact_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS chunks_unembedded ON item_chunks (item_id, seq) WHERE embedding IS NULL AND index_error IS NULL;
  CREATE INDEX IF NOT EXISTS chunks_model ON item_chunks (embedding_model, item_id) WHERE embedding IS NOT NULL;
  CREATE TABLE IF NOT EXISTS item_cold_payloads (
    item_id TEXT NOT NULL REFERENCES items(id) ON DELETE CASCADE, kind TEXT NOT NULL,
    encoding TEXT NOT NULL, raw_bytes BIGINT NOT NULL CHECK (raw_bytes >= 0), payload BYTEA NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (item_id, kind)
  );
  CREATE TABLE IF NOT EXISTS evidence_links (
    owner_type TEXT NOT NULL, owner_id TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL,
    role TEXT NOT NULL DEFAULT 'evidence', metadata_json JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (owner_type, owner_id, target_type, target_id, role)
  );
  CREATE INDEX IF NOT EXISTS evidence_links_target ON evidence_links (target_type, target_id, owner_type, owner_id);
  CREATE INDEX IF NOT EXISTS evidence_links_role ON evidence_links (owner_type, owner_id, role);
  CREATE INDEX IF NOT EXISTS evidence_links_material ON evidence_links ((metadata_json->>'material_id'))
    WHERE metadata_json ? 'material_id';
  CREATE TABLE IF NOT EXISTS context_annotations (
    target_type TEXT NOT NULL CHECK (target_type IN ('source','item')), target_id TEXT NOT NULL,
    owner_relation TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', revision BIGINT NOT NULL DEFAULT 1,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (target_type, target_id)
  );
  CREATE TABLE IF NOT EXISTS daily_evidence_stats (
    time_zone TEXT NOT NULL, date_key TEXT NOT NULL, record_kind TEXT NOT NULL CHECK (record_kind IN ('capture','memory')),
    source_kind TEXT NOT NULL, provenance_source_id TEXT NOT NULL DEFAULT '', content_role TEXT NOT NULL DEFAULT '',
    mime TEXT NOT NULL DEFAULT '', event_time_basis TEXT NOT NULL DEFAULT '', evidence_count BIGINT NOT NULL CHECK (evidence_count >= 0),
    PRIMARY KEY (time_zone, date_key, record_kind, source_kind, provenance_source_id, content_role, mime, event_time_basis)
  );
  CREATE TABLE IF NOT EXISTS daily_evidence_stats_state (
    time_zone TEXT PRIMARY KEY, projection_version INTEGER NOT NULL, source_revision TEXT NOT NULL DEFAULT '',
    built_at TIMESTAMPTZ NOT NULL
  );
  `;
}

// A scoped record may belong to an aggregate (e.g. a context group), not
// necessarily to one items row. Each owner has a separate kind allow-list.
function scopedRecords(table: string, kinds: readonly string[], extraColumns = '') {
  return `
  CREATE TABLE IF NOT EXISTS ${table} (
    id TEXT PRIMARY KEY, item_id TEXT NOT NULL, kind TEXT NOT NULL CHECK (kind IN (${kinds.map(escapeLiteral).join(', ')})),
    revision TEXT NOT NULL DEFAULT '1', content_text TEXT NOT NULL DEFAULT '', metadata_json JSONB NOT NULL DEFAULT '{}',
    current BOOLEAN NOT NULL DEFAULT true, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()${extraColumns}
  );
  CREATE INDEX IF NOT EXISTS ${table}_item ON ${table} (item_id, kind, current);
  CREATE INDEX IF NOT EXISTS ${table}_kind ON ${table} (kind, updated_at DESC);
  `;
}

const scoped = `
  ${scopedRecords('item_outputs', ALLOWED_ITEM_OUTPUT_KINDS)}
  ${scopedRecords('pipeline_work_queue', PIPELINE_WORK_QUEUE_KINDS)}
  ${scopedRecords('connector_sync_state', CONNECTOR_SYNC_STATE_KINDS)}
  ${scopedRecords('outbound_exports', OUTBOUND_EXPORTS_KINDS)}
  ${scopedRecords('memory_phase_drafts', ['memory_phase_output'])}
  ${scopedRecords('memory_events', MEMORY_EVENTS_KINDS, ', seq BIGINT NOT NULL UNIQUE')}
  ${scopedRecords('memory_control_state', MEMORY_CONTROL_STATE_KINDS)}
  -- Only per-source recipes depend on a source. Other controls and the
  -- global recipe defaults must survive deletion of an unrelated source.
  ALTER TABLE memory_control_state ADD COLUMN IF NOT EXISTS recipe_source_id text
    GENERATED ALWAYS AS (CASE WHEN kind='memory_recipe_setting' THEN nullif(item_id,'') END) STORED
    REFERENCES sources(id) ON DELETE CASCADE;
  CREATE INDEX IF NOT EXISTS memory_recipe_source ON memory_control_state(recipe_source_id)
    WHERE recipe_source_id IS NOT NULL;
  ${scopedRecords('file_control_state', FILE_CONTROL_STATE_KINDS)}
  ${scopedRecords('plugin_control_state', PLUGIN_CONTROL_STATE_KINDS)}
  ${scopedRecords('assistant_control_state', ASSISTANT_CONTROL_STATE_KINDS)}
  ${scopedRecords('material_state', MATERIAL_STATE_KINDS)}
  CREATE INDEX IF NOT EXISTS outputs_search ON item_outputs USING gin (content_text gin_trgm_ops) WHERE current;
  CREATE INDEX IF NOT EXISTS outputs_artifact ON item_outputs (item_id, revision) WHERE kind = 'file_artifact' AND current;
  CREATE INDEX IF NOT EXISTS pipeline_work_active ON pipeline_work_queue (kind, revision, updated_at, item_id) WHERE current;
  CREATE INDEX IF NOT EXISTS pipeline_organizer_members ON pipeline_work_queue USING hash(content_text) WHERE kind='mo_input';
  CREATE INDEX IF NOT EXISTS pipeline_work_material ON pipeline_work_queue ((metadata_json->>'material_id')) WHERE kind = 'assistant_change_work';
  CREATE INDEX IF NOT EXISTS pipeline_work_capture ON pipeline_work_queue ((metadata_json->>'capture_id')) WHERE kind = 'assistant_change_work';
  ALTER TABLE pipeline_work_queue ADD COLUMN IF NOT EXISTS work_seq BIGINT GENERATED ALWAYS AS IDENTITY;
  ALTER TABLE item_outputs ADD COLUMN IF NOT EXISTS output_seq BIGINT GENERATED ALWAYS AS IDENTITY;
  ALTER TABLE file_control_state ADD COLUMN IF NOT EXISTS control_seq BIGINT GENERATED ALWAYS AS IDENTITY;
  ALTER TABLE item_chunks ADD COLUMN IF NOT EXISTS chunk_seq BIGINT GENERATED ALWAYS AS IDENTITY;
  ALTER TABLE plugin_control_state ADD COLUMN IF NOT EXISTS control_seq BIGINT GENERATED ALWAYS AS IDENTITY;
  ALTER TABLE connector_sync_state ADD COLUMN IF NOT EXISTS receive_seq BIGINT GENERATED ALWAYS AS IDENTITY;
  CREATE INDEX IF NOT EXISTS connector_received ON connector_sync_state(item_id,revision,receive_seq DESC) WHERE kind='source_version';
  CREATE INDEX IF NOT EXISTS connector_heads ON connector_sync_state (item_id, revision, current) WHERE kind = 'source_head';
  CREATE UNIQUE INDEX IF NOT EXISTS connector_version ON connector_sync_state (content_text) WHERE kind = 'source_version';
  CREATE INDEX IF NOT EXISTS connector_external ON connector_sync_state (item_id, revision) WHERE kind = 'source_version';
  CREATE INDEX IF NOT EXISTS memory_events_stream ON memory_events (kind, revision, seq);
  CREATE INDEX IF NOT EXISTS memory_artifact_stream ON memory_events (seq) WHERE kind = 'ctx_artifact_event';
  CREATE UNIQUE INDEX IF NOT EXISTS file_version_identity ON file_control_state
    ((metadata_json->>'source_id'), (metadata_json->>'external_id'), revision) WHERE kind = 'file_version';
  CREATE INDEX IF NOT EXISTS file_heads_identity ON file_control_state (revision, content_text) WHERE kind = 'file_head';
  CREATE UNIQUE INDEX IF NOT EXISTS plugin_delivery ON plugin_control_state (item_id, content_text) WHERE kind = 'developer_delivery';
  CREATE UNIQUE INDEX IF NOT EXISTS assistant_task_turn ON assistant_control_state
    ((metadata_json->>'conversation_id'), (metadata_json->>'turn_id'), ((metadata_json->>'draft_revision')::bigint))
    WHERE kind = 'assistant_task_turn';
  CREATE INDEX IF NOT EXISTS assistant_action_target ON assistant_control_state (content_text) WHERE kind='assistant_action_link';
  CREATE INDEX IF NOT EXISTS material_search_text ON material_state USING gin(content_text gin_trgm_ops) WHERE kind='material_searchable' AND current;
  -- Text to timestamptz depends on the session DateStyle. Keep the source
  -- offsets in the manifest and index UTC instants on the read projection.
  DO $$ BEGIN
    IF to_regclass('material_catalog_source_order') IS NULL THEN
      UPDATE material_state SET metadata_json=metadata_json||jsonb_build_object(
        'first_epoch',extract(epoch from (metadata_json->>'first_at')::timestamptz),
        'last_epoch',extract(epoch from (metadata_json->>'last_at')::timestamptz))
      WHERE kind='material_head' AND NOT metadata_json ? 'last_epoch';
    END IF;
  END $$;
  CREATE INDEX IF NOT EXISTS material_catalog_source_order ON material_state
    (coalesce(to_timestamp((metadata_json->>'last_epoch')::float8),to_timestamp((metadata_json->>'first_epoch')::float8),updated_at) DESC,item_id DESC)
    WHERE kind='material_head' AND current;
  CREATE INDEX IF NOT EXISTS material_head_library_order ON material_state
    (coalesce(to_timestamp((metadata_json->>'last_epoch')::float8),updated_at) DESC,item_id DESC)
    WHERE kind='material_head' AND current;
  CREATE INDEX IF NOT EXISTS material_head_source ON material_state (content_text, updated_at DESC, item_id DESC) WHERE kind = 'material_head';
  CREATE UNIQUE INDEX IF NOT EXISTS material_rev_seq ON material_state (item_id, ((metadata_json->>'sequence')::bigint)) WHERE kind = 'material_revision';
  CREATE UNIQUE INDEX IF NOT EXISTS material_anchor ON material_state (content_text) WHERE kind = 'material_evidence';
  CREATE UNIQUE INDEX IF NOT EXISTS material_block_id ON material_state (item_id, revision, (metadata_json->>'block_id')) WHERE kind = 'material_block';
  CREATE INDEX IF NOT EXISTS material_block_anchor ON material_state (item_id, (metadata_json->>'anchor_id'), revision)
    WHERE kind IN ('material_block', 'material_block_version');
  CREATE INDEX IF NOT EXISTS material_block_chunk ON material_state ((metadata_json->>'source_chunk_id'))
    WHERE kind IN ('material_block', 'material_block_version');
`;

const library = `
  CREATE TABLE IF NOT EXISTS files (
    id TEXT PRIMARY KEY REFERENCES items(id) ON DELETE CASCADE, source_id TEXT, external_id TEXT,
    revision TEXT NOT NULL, asset_hash TEXT REFERENCES assets(hash), mime TEXT NOT NULL,
    manifest JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (source_id, external_id, revision)
  );
  CREATE INDEX IF NOT EXISTS files_asset ON files (asset_hash);
  CREATE TABLE IF NOT EXISTS materials (
    id TEXT PRIMARY KEY, source_id TEXT NOT NULL, external_id TEXT NOT NULL, revision TEXT NOT NULL,
    sequence BIGINT NOT NULL, min_visible_sequence BIGINT NOT NULL DEFAULT 1,
    title TEXT NOT NULL DEFAULT '', first_at TIMESTAMPTZ, last_at TIMESTAMPTZ, manifest JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (source_id, external_id)
  );
  CREATE INDEX IF NOT EXISTS materials_recent ON materials (last_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS materials_source ON materials (source_id, last_at DESC, id DESC);
  CREATE TABLE IF NOT EXISTS coding_session_events (
    receive_seq BIGINT GENERATED ALWAYS AS IDENTITY,
    source_id TEXT NOT NULL, external_id TEXT NOT NULL, group_key TEXT NOT NULL, revision TEXT NOT NULL,
    observed_at TIMESTAMPTZ NOT NULL, deleted BOOLEAN NOT NULL DEFAULT false,
    is_conversation BOOLEAN NOT NULL DEFAULT false, has_relations BOOLEAN NOT NULL DEFAULT false,
    item_json JSONB, PRIMARY KEY (source_id, external_id)
  );
  CREATE INDEX IF NOT EXISTS coding_session_group ON coding_session_events (source_id, group_key, is_conversation, has_relations) WHERE NOT deleted;
  CREATE TABLE IF NOT EXISTS coding_session_revisions (
    source_id TEXT NOT NULL, external_id TEXT NOT NULL, revision TEXT NOT NULL, group_key TEXT NOT NULL,
    content_hash TEXT NOT NULL, observed_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (source_id, external_id, revision)
  );
  CREATE INDEX IF NOT EXISTS coding_revisions_group ON coding_session_revisions (source_id, group_key);
  CREATE TABLE IF NOT EXISTS import_create_requests (
    request_id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, job_id TEXT NOT NULL
  );
`;

function memory(embedding: string) {
  return `
  CREATE TABLE IF NOT EXISTS memories (
    id TEXT PRIMARY KEY, domain TEXT NOT NULL DEFAULT 'personal', kind TEXT NOT NULL DEFAULT 'fact',
    status TEXT NOT NULL DEFAULT 'active', title TEXT NOT NULL DEFAULT '', statement TEXT NOT NULL DEFAULT '',
    search_text TEXT NOT NULL DEFAULT '', embedding ${embedding}, embedding_model TEXT,
    sort_at BIGINT NOT NULL DEFAULT 0, event_start TIMESTAMPTZ, event_end TIMESTAMPTZ, event_time_basis TEXT,
    superseded_by TEXT, superseded_at TIMESTAMPTZ, valid_from TIMESTAMPTZ, valid_until TIMESTAMPTZ, tier TEXT,
    json JSONB NOT NULL DEFAULT '{}', fingerprint TEXT GENERATED ALWAYS AS (json->>'fingerprint') STORED,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE memories ADD COLUMN IF NOT EXISTS nav_version bigint
    GENERATED ALWAYS AS ((json->>'version')::bigint) STORED;
  CREATE INDEX IF NOT EXISTS memories_version ON memories (nav_version);
  CREATE INDEX IF NOT EXISTS memories_related_ids ON memories USING gin ((json->'relatedMemoryIds'));
  CREATE INDEX IF NOT EXISTS memories_search ON memories USING gin (search_text gin_trgm_ops);
  CREATE INDEX IF NOT EXISTS memories_recent ON memories (sort_at DESC, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS memories_status ON memories (status, superseded_by, sort_at DESC, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS memories_validity ON memories (valid_from, valid_until) WHERE superseded_by IS NULL;
  CREATE INDEX IF NOT EXISTS memories_valid_from ON memories (valid_from) WHERE valid_from IS NOT NULL;
  CREATE INDEX IF NOT EXISTS memories_valid_until ON memories (valid_until) WHERE valid_until IS NOT NULL;
  CREATE INDEX IF NOT EXISTS memories_superseded_at ON memories (superseded_at)
    WHERE superseded_by IS NOT NULL AND superseded_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS memories_tier_kind ON memories (tier, kind, status, sort_at DESC);
  CREATE INDEX IF NOT EXISTS memories_event_window ON memories (event_start DESC, event_end DESC);
  CREATE INDEX IF NOT EXISTS memories_fingerprint ON memories (fingerprint) WHERE fingerprint IS NOT NULL;
  CREATE TABLE IF NOT EXISTS memory_jobs (
    id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), json JSONB NOT NULL,
    status TEXT GENERATED ALWAYS AS (json->>'status') STORED,
    origin_key TEXT GENERATED ALWAYS AS (json->>'originKey') STORED,
    import_job_id TEXT GENERATED ALWAYS AS (json->>'importJobId') STORED
  );
  CREATE INDEX IF NOT EXISTS memory_jobs_created ON memory_jobs (created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS memory_jobs_scheduling ON memory_jobs (status, created_at);
  CREATE INDEX IF NOT EXISTS memory_jobs_origin ON memory_jobs (origin_key) WHERE origin_key IS NOT NULL;
  CREATE INDEX IF NOT EXISTS memory_jobs_import ON memory_jobs (import_job_id) WHERE import_job_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS memory_batches (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES memory_jobs(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL, json JSONB NOT NULL, status TEXT GENERATED ALWAYS AS (json->>'status') STORED
  );
  ALTER TABLE memory_batches ADD COLUMN IF NOT EXISTS attempts INTEGER GENERATED ALWAYS AS (coalesce((json->>'attempts')::int,0)) STORED;
  CREATE INDEX IF NOT EXISTS memory_batches_counts ON memory_batches (job_id) INCLUDE (status,attempts);
  CREATE INDEX IF NOT EXISTS memory_batches_with_memories ON memory_batches (job_id) WHERE jsonb_array_length(json->'memoryIds')>0;
  CREATE INDEX IF NOT EXISTS memory_batches_job ON memory_batches (job_id, idx);
  CREATE INDEX IF NOT EXISTS memory_generation_context ON memory_batches ((json->>'generationContract'));
  CREATE INDEX IF NOT EXISTS memory_continuation_parent ON memory_jobs ((json->>'continuationOf')) WHERE json->>'continuationOf' IS NOT NULL;
  CREATE INDEX IF NOT EXISTS memory_batches_ready ON memory_batches (job_id, status, idx);
  CREATE TABLE IF NOT EXISTS memory_checkpoints (
    key TEXT PRIMARY KEY, evidence_id TEXT NOT NULL, completed_at TIMESTAMPTZ NOT NULL
  );
  CREATE INDEX IF NOT EXISTS memory_checkpoint_evidence ON memory_checkpoints (evidence_id);
  CREATE TABLE IF NOT EXISTS memory_input_plans (
    id TEXT PRIMARY KEY, job_id TEXT NOT NULL REFERENCES memory_jobs(id) ON DELETE CASCADE,
    material_id TEXT NOT NULL, json JSONB NOT NULL
  );
  ALTER TABLE memory_input_plans ADD COLUMN IF NOT EXISTS plan_seq BIGINT GENERATED ALWAYS AS IDENTITY;
  CREATE INDEX IF NOT EXISTS memory_input_job ON memory_input_plans (job_id);
  CREATE INDEX IF NOT EXISTS memory_input_material ON memory_input_plans (material_id);
  CREATE TABLE IF NOT EXISTS memory_input_authorizations (
    source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE, input_key TEXT NOT NULL, scope TEXT NOT NULL,
    capture_id TEXT REFERENCES items(id) ON DELETE CASCADE, authorized BOOLEAN NOT NULL, received_at TIMESTAMPTZ NOT NULL,
    job_id TEXT, binding_json JSONB, revoked_at TIMESTAMPTZ, PRIMARY KEY (source_id, input_key, scope)
  );
  CREATE INDEX IF NOT EXISTS memory_authorizations_capture ON memory_input_authorizations (capture_id) WHERE capture_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS memory_deletions (id TEXT PRIMARY KEY, json JSONB NOT NULL);
  CREATE TABLE IF NOT EXISTS memory_lifecycle_events (
    seq BIGINT PRIMARY KEY, id TEXT NOT NULL UNIQUE, memory_id TEXT NOT NULL, kind TEXT NOT NULL,
    json JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS memory_lifecycle_history ON memory_lifecycle_events (memory_id, seq);
  CREATE TABLE IF NOT EXISTS memory_provider_evidence_revocations (
    id TEXT PRIMARY KEY, generation BIGINT NOT NULL, json JSONB NOT NULL, state TEXT NOT NULL
  );
  `;
}

const lineage = `
  CREATE OR REPLACE VIEW evidence_dependency_edges (parent_kind, parent_id, child_kind, child_id) AS
    SELECT 'capture', target_id, 'context_artifact', owner_id FROM evidence_links
      WHERE owner_type = 'ctx_artifact' AND target_type IN ('item','capture') AND role = 'input'
    UNION ALL SELECT 'context_artifact', target_id, 'context_artifact', owner_id FROM evidence_links
      WHERE owner_type = 'ctx_artifact' AND target_type = 'ctx_artifact' AND role = 'parent'
    UNION ALL SELECT 'capture', item_id, 'file_artifact', id FROM item_outputs WHERE kind = 'file_artifact'
    UNION ALL SELECT 'file_artifact', p.value, 'file_artifact', a.id FROM item_outputs a
      CROSS JOIN LATERAL jsonb_array_elements_text(a.metadata_json->'inputArtifacts') p WHERE a.kind = 'file_artifact'
    UNION ALL SELECT 'file_artifact', artifact_id, 'file_chunk', id FROM item_chunks WHERE artifact_id IS NOT NULL
    UNION ALL SELECT CASE WHEN m.id IS NOT NULL THEN 'material_evidence' WHEN c.id IS NULL THEN 'capture' ELSE 'file_chunk' END,
      d.target_id, CASE WHEN d.owner_type = 'material_anchor' THEN 'material_evidence' ELSE d.owner_type END, d.owner_id
      FROM evidence_links d LEFT JOIN item_chunks c ON c.id = d.target_id
      LEFT JOIN material_state m ON m.id = 'me:' || d.target_id AND m.kind = 'material_evidence'
      WHERE d.role = 'evidence' AND ((d.owner_type = 'material_anchor' AND d.target_type = 'item')
        OR (d.owner_type IN ('memory','memory_batch') AND d.target_type IN ('item','capture')))
    UNION ALL SELECT 'context_artifact', target_id, 'memory', owner_id FROM evidence_links
      WHERE owner_type = 'memory' AND target_type = 'ctx_artifact' AND role = 'artifact_dep'
    UNION ALL SELECT 'memory', p.value, 'memory', m.id FROM memories m
      CROSS JOIN LATERAL jsonb_array_elements_text(m.json->'relatedMemoryIds') p;
`;

const conversations = `
  CREATE TABLE IF NOT EXISTS conversations (
    id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', json JSONB NOT NULL DEFAULT '{}',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS conversations_updated ON conversations (updated_at DESC, id DESC);
  CREATE TABLE IF NOT EXISTS conversation_turns (
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    idx INTEGER NOT NULL, id TEXT NOT NULL UNIQUE, json JSONB NOT NULL,
    client_request_id TEXT GENERATED ALWAYS AS (json->>'clientRequestId') STORED UNIQUE,
    run_id TEXT GENERATED ALWAYS AS (json->>'runId') STORED,
    steering_target TEXT GENERATED ALWAYS AS (json#>>'{taskSteering,targetTaskId}') STORED,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (conversation_id, idx)
  );
  CREATE INDEX IF NOT EXISTS conversation_turns_run ON conversation_turns (run_id) WHERE run_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS conversation_steering ON conversation_turns (steering_target) WHERE steering_target IS NOT NULL;
  CREATE TABLE IF NOT EXISTS conversation_messages (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    turn_id TEXT REFERENCES conversation_turns(id) ON DELETE CASCADE, idx INTEGER NOT NULL, role TEXT NOT NULL,
    json JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (conversation_id, idx)
  );
  CREATE TABLE IF NOT EXISTS conversation_runs (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE,
    state TEXT NOT NULL, request_hash TEXT NOT NULL, json JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS conversation_runs_recent ON conversation_runs (conversation_id, created_at DESC);
  CREATE TABLE IF NOT EXISTS conversation_retired_roots (id TEXT PRIMARY KEY, json JSONB NOT NULL, expires_at TIMESTAMPTZ);
  CREATE TABLE IF NOT EXISTS conversation_retired_turn_roots (
    conversation_id TEXT NOT NULL REFERENCES conversations(id) ON DELETE CASCADE, turn_id TEXT NOT NULL,
    evidence_id TEXT NOT NULL REFERENCES conversation_retired_roots(id) ON DELETE CASCADE, result_run_id TEXT NOT NULL,
    PRIMARY KEY (turn_id, evidence_id)
  );
  CREATE INDEX IF NOT EXISTS conversation_retired_by_conversation ON conversation_retired_turn_roots (conversation_id);
  CREATE TABLE IF NOT EXISTS query_runs (id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, json JSONB NOT NULL);
`;

// The execution engine's lease and scheduling clocks are integer milliseconds.
// A claim scans one pool in due order and locks only the selected live rows.
const execution = `
  CREATE TABLE IF NOT EXISTS jobs (
    id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, kind TEXT NOT NULL, pool TEXT NOT NULL DEFAULT 'default',
    lane TEXT NOT NULL DEFAULT 'background', priority INTEGER NOT NULL DEFAULT 0, input JSONB NOT NULL DEFAULT '{}',
    state TEXT NOT NULL DEFAULT 'waiting', attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
    available_at BIGINT NOT NULL DEFAULT 0, lease_until BIGINT NOT NULL DEFAULT 0, fence TEXT, error TEXT,
    failure_json JSONB, depends_on JSONB NOT NULL DEFAULT '[]', payload_json JSONB, result_json JSONB,
    subject_item_id TEXT, slot TEXT NOT NULL DEFAULT '', generation TEXT NOT NULL DEFAULT '',
    active BOOLEAN NOT NULL DEFAULT true, optional BOOLEAN NOT NULL DEFAULT false,
    ancestors_json JSONB NOT NULL DEFAULT '[]', recovery_deadline BIGINT NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL DEFAULT (extract(epoch FROM now()) * 1000)::bigint,
    updated_at BIGINT NOT NULL DEFAULT (extract(epoch FROM now()) * 1000)::bigint
  );
  ALTER TABLE jobs ADD COLUMN IF NOT EXISTS queue_seq BIGINT GENERATED ALWAYS AS IDENTITY;
  ALTER TABLE jobs ADD COLUMN IF NOT EXISTS resource_keys TEXT[] NOT NULL DEFAULT '{}';
  ALTER TABLE jobs ADD COLUMN IF NOT EXISTS automatic_model_sources TEXT[];
  ALTER TABLE jobs ADD COLUMN IF NOT EXISTS automatic_model_scope_pending BOOLEAN;
  ALTER TABLE jobs ADD COLUMN IF NOT EXISTS model_admission_wait BOOLEAN NOT NULL DEFAULT false;
  CREATE UNIQUE INDEX IF NOT EXISTS jobs_queue_seq ON jobs(queue_seq);
  CREATE INDEX IF NOT EXISTS jobs_batch_id ON jobs ((input->>'batchId')) WHERE input->>'batchId' IS NOT NULL;
  CREATE INDEX IF NOT EXISTS jobs_ready_schedule ON jobs (pool,operation_id,created_at,queue_seq)
    WHERE active AND state='waiting' AND available_at=0;
  CREATE INDEX IF NOT EXISTS jobs_claim ON jobs (pool, available_at, priority DESC, created_at, id)
    WHERE state = 'waiting' AND active;
  CREATE INDEX IF NOT EXISTS jobs_waiting_deps ON jobs (id) WHERE active AND state='waiting' AND depends_on!='[]';
  CREATE INDEX IF NOT EXISTS jobs_lease ON jobs (lease_until, id) WHERE state = 'running';
  CREATE INDEX IF NOT EXISTS jobs_operation ON jobs (operation_id, active, created_at);
  CREATE INDEX IF NOT EXISTS jobs_subject ON jobs (subject_item_id) WHERE subject_item_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS jobs_kind_state ON jobs (kind, state, updated_at DESC);
  CREATE INDEX IF NOT EXISTS jobs_insight_auto_lookup ON jobs ((input->>'pluginId'), (input->>'date'), queue_seq DESC)
    WHERE kind='plugin.insight.analyze';
  CREATE INDEX IF NOT EXISTS jobs_parent_grant_step ON jobs ((payload_json#>>'{parentGrant,stepId}'))
    WHERE payload_json IS NOT NULL;
  CREATE INDEX IF NOT EXISTS jobs_ancestors ON jobs USING gin (ancestors_json jsonb_path_ops);
  CREATE TABLE IF NOT EXISTS operation_changes (
    seq BIGINT PRIMARY KEY, operation_id TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS operation_parents (
    child_id TEXT NOT NULL, parent_id TEXT NOT NULL, PRIMARY KEY(child_id,parent_id), CHECK(child_id<>parent_id)
  );
  CREATE INDEX IF NOT EXISTS operation_parents_parent ON operation_parents(parent_id,child_id);
  CREATE TABLE IF NOT EXISTS operation_projections (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, revision BIGINT NOT NULL DEFAULT 0,
    total INTEGER NOT NULL DEFAULT 0, not_scheduled INTEGER NOT NULL DEFAULT 0, waiting INTEGER NOT NULL DEFAULT 0,
    running INTEGER NOT NULL DEFAULT 0, blocked INTEGER NOT NULL DEFAULT 0, succeeded INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0, cancelled INTEGER NOT NULL DEFAULT 0, superseded INTEGER NOT NULL DEFAULT 0,
    created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS operation_projections_recent ON operation_projections (updated_at DESC, id DESC);
  CREATE TABLE IF NOT EXISTS task_records (
    id TEXT PRIMARY KEY, operation_id TEXT NOT NULL, kind TEXT NOT NULL, state TEXT NOT NULL,
    revision BIGINT NOT NULL, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
    input_json JSONB, result_json JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  ALTER TABLE task_records ADD COLUMN IF NOT EXISTS task_seq BIGINT GENERATED ALWAYS AS IDENTITY;
  -- A runtime row belongs to one accepted task. A model selection is
  -- written atomically, so an unselected row cannot carry a partial pin.
  ALTER TABLE assistant_control_state ADD COLUMN IF NOT EXISTS runtime_task_id text
    GENERATED ALWAYS AS (CASE WHEN kind='assistant_task_runtime' THEN item_id END) STORED
    REFERENCES task_records(id) ON DELETE CASCADE
    CHECK (kind<>'assistant_task_runtime' OR num_nonnulls(metadata_json->>'profile_id',
      metadata_json->>'model_id',metadata_json->>'configuration_fingerprint') IN (0,3));
  CREATE UNIQUE INDEX IF NOT EXISTS assistant_runtime_task ON assistant_control_state(runtime_task_id)
    WHERE runtime_task_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS tasks_operation ON task_records (operation_id, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS tasks_recent ON task_records (created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS tasks_active_changes ON task_records (id, state)
    WHERE kind = 'assistant.change' AND state IN ('waiting','running','blocked');
`;

const assistant = `
  CREATE TABLE IF NOT EXISTS assistant_cards (
    seq BIGINT PRIMARY KEY, id TEXT NOT NULL UNIQUE, cursor_key TEXT NOT NULL, kind TEXT NOT NULL,
    matter_id TEXT, revision BIGINT NOT NULL, current_version TEXT NOT NULL, state TEXT NOT NULL,
    accepted_task_id TEXT, read_at TIMESTAMPTZ, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS assistant_cards_revision ON assistant_cards (revision);
  CREATE INDEX IF NOT EXISTS assistant_cards_accepted ON assistant_cards (accepted_task_id) WHERE accepted_task_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS assistant_cards_feed ON assistant_cards (created_at DESC, id DESC) WHERE state <> 'stale';
  CREATE TABLE IF NOT EXISTS assistant_card_versions (
    seq BIGINT PRIMARY KEY, card_id TEXT NOT NULL REFERENCES assistant_cards(id) ON DELETE CASCADE,
    version TEXT NOT NULL, request_hash TEXT NOT NULL, state TEXT NOT NULL, stale BOOLEAN NOT NULL DEFAULT false,
    private_json JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), UNIQUE (card_id, version)
  );
  CREATE INDEX IF NOT EXISTS assistant_versions_history ON assistant_card_versions (card_id, seq DESC);
  CREATE INDEX IF NOT EXISTS assistant_notification_proposals ON assistant_card_versions (created_at)
    WHERE private_json ? 'reminderReason';
  CREATE TABLE IF NOT EXISTS assistant_card_feedback (
    seq BIGINT PRIMARY KEY, card_id TEXT NOT NULL, version TEXT NOT NULL, action TEXT NOT NULL,
    private_json JSONB, stale BOOLEAN NOT NULL DEFAULT false, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    FOREIGN KEY (card_id, version) REFERENCES assistant_card_versions(card_id, version) ON DELETE CASCADE
  );
  CREATE INDEX IF NOT EXISTS assistant_feedback_history ON assistant_card_feedback (card_id, seq);
  CREATE INDEX IF NOT EXISTS assistant_notification_later_created ON assistant_card_feedback (created_at)
    WHERE action='later' AND private_json ? 'until';
  CREATE INDEX IF NOT EXISTS assistant_notification_later_due ON assistant_card_feedback ((private_json->>'until') COLLATE "C")
    WHERE action='later' AND private_json ? 'until';
  CREATE TABLE IF NOT EXISTS assistant_card_feedback_evidence (
    feedback_seq BIGINT NOT NULL REFERENCES assistant_card_feedback(seq) ON DELETE CASCADE,
    evidence_id TEXT NOT NULL, PRIMARY KEY (feedback_seq, evidence_id)
  );
  CREATE INDEX IF NOT EXISTS assistant_feedback_evidence ON assistant_card_feedback_evidence (evidence_id, feedback_seq);
  CREATE TABLE IF NOT EXISTS assistant_card_feedback_context (
    feedback_seq BIGINT NOT NULL REFERENCES assistant_card_feedback(seq) ON DELETE CASCADE,
    source_id TEXT NOT NULL, PRIMARY KEY (feedback_seq, source_id)
  );
  CREATE INDEX IF NOT EXISTS assistant_feedback_source ON assistant_card_feedback_context (source_id, feedback_seq);
  CREATE TABLE IF NOT EXISTS assistant_commitments (
    seq BIGINT PRIMARY KEY, id TEXT NOT NULL UNIQUE, cursor_key TEXT NOT NULL, revision BIGINT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS assistant_commitments_revision ON assistant_commitments (revision);
  CREATE TABLE IF NOT EXISTS assistant_commitment_events (
    seq BIGINT PRIMARY KEY, event_id TEXT NOT NULL UNIQUE,
    commitment_id TEXT NOT NULL REFERENCES assistant_commitments(id) ON DELETE CASCADE,
    target_event_id TEXT, request_hash TEXT NOT NULL, stale BOOLEAN NOT NULL DEFAULT false,
    private_json JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS commitment_timeline ON assistant_commitment_events (commitment_id, seq);
  CREATE INDEX IF NOT EXISTS commitment_target ON assistant_commitment_events (target_event_id);
  CREATE TABLE IF NOT EXISTS assistant_matters (
    id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    archived_at TIMESTAMPTZ, state TEXT NOT NULL, revision BIGINT NOT NULL, request_id TEXT NOT NULL UNIQUE,
    request_hash TEXT NOT NULL, json JSONB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS matters_state ON assistant_matters (state, created_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS matters_revision ON assistant_matters (revision);
  CREATE TABLE IF NOT EXISTS assistant_routines (
    id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, revision BIGINT NOT NULL,
    enabled BOOLEAN NOT NULL, next_due TIMESTAMPTZ, event_revision TEXT, json JSONB NOT NULL, event_rule BOOLEAN NOT NULL
  );
  CREATE INDEX IF NOT EXISTS routines_due ON assistant_routines (next_due) WHERE enabled;
  CREATE INDEX IF NOT EXISTS reminder_event_source ON assistant_routines ((json#>>'{event,sourceId}'))
    WHERE event_rule AND json->>'delivery'='reminder';
  CREATE INDEX IF NOT EXISTS reminder_selected_sources ON assistant_routines USING gin ((json#>'{scope,sourceIds}'))
    WHERE event_rule AND json->>'delivery'='reminder';
  CREATE TABLE IF NOT EXISTS assistant_routine_occurrences (
    rule_id TEXT NOT NULL REFERENCES assistant_routines(id), revision BIGINT NOT NULL,
    scheduled_at TIMESTAMPTZ NOT NULL, first_due TIMESTAMPTZ NOT NULL, event_revision TEXT,
    request_id TEXT NOT NULL UNIQUE, receipt TEXT NOT NULL UNIQUE, task_id TEXT REFERENCES task_records(id),
    PRIMARY KEY (rule_id, revision, scheduled_at), UNIQUE (rule_id, revision, first_due)
  );
  CREATE TABLE IF NOT EXISTS assistant_change_log (
    seq BIGINT PRIMARY KEY, kind TEXT NOT NULL, identity TEXT NOT NULL, source_id TEXT,
    object_id TEXT, previous_revision TEXT, at TIMESTAMPTZ NOT NULL
  );
  CREATE INDEX IF NOT EXISTS assistant_change_identity ON assistant_change_log (kind, identity);
  CREATE TABLE IF NOT EXISTS assistant_change_state (
    id INTEGER PRIMARY KEY CHECK (id = 1), cursor BIGINT NOT NULL, initial_captures BIGINT NOT NULL,
    initial_materials BIGINT NOT NULL, initial_complete BIGINT NOT NULL, initial_partial BIGINT NOT NULL,
    initial_pending BIGINT NOT NULL, initial_at TIMESTAMPTZ NOT NULL
  );
  CREATE TABLE IF NOT EXISTS owner_questions (
    id TEXT PRIMARY KEY, identity TEXT NOT NULL UNIQUE, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), json JSONB NOT NULL,
    state TEXT GENERATED ALWAYS AS (json->>'state') STORED,
    operation_id TEXT GENERATED ALWAYS AS (json->>'operationId') STORED,
    work_id TEXT GENERATED ALWAYS AS (json->>'workId') STORED,
    material_id TEXT GENERATED ALWAYS AS (json->>'materialId') STORED
  );
  CREATE INDEX IF NOT EXISTS questions_recent ON owner_questions (updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS questions_state ON owner_questions (state, updated_at DESC, id DESC);
  CREATE INDEX IF NOT EXISTS questions_operation ON owner_questions (operation_id, updated_at DESC) WHERE operation_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS questions_work ON owner_questions (work_id, updated_at DESC) WHERE work_id IS NOT NULL;
  CREATE INDEX IF NOT EXISTS questions_material ON owner_questions (material_id, updated_at DESC) WHERE material_id IS NOT NULL;
  CREATE TABLE IF NOT EXISTS owner_question_replies (
    question_id TEXT NOT NULL REFERENCES owner_questions(id) ON DELETE CASCADE,
    request_id TEXT NOT NULL, request_hash TEXT NOT NULL, PRIMARY KEY (question_id, request_id)
  );
  CREATE TABLE IF NOT EXISTS todos (
    id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), status TEXT NOT NULL,
    version BIGINT NOT NULL, request_hash TEXT NOT NULL, json JSONB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS todos_page ON todos (status, created_at DESC, id DESC);
`;

const actionsAndPlugins = `
  CREATE TABLE IF NOT EXISTS actions (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, state TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE,
    request_hash TEXT NOT NULL, json JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS actions_state ON actions (state, updated_at DESC);
  CREATE TABLE IF NOT EXISTS external_calendar_actions (
    action_id TEXT PRIMARY KEY REFERENCES actions(id) ON DELETE CASCADE, calendar_id TEXT NOT NULL,
    event_id TEXT, revision TEXT, receipt_json JSONB, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS external_calendar_event ON external_calendar_actions (calendar_id, event_id);
  CREATE TABLE IF NOT EXISTS action_meta (key TEXT PRIMARY KEY, json JSONB NOT NULL);
  CREATE TABLE IF NOT EXISTS action_proposals (
    proposal_seq BIGINT GENERATED ALWAYS AS IDENTITY UNIQUE,
    id TEXT PRIMARY KEY, json JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS action_proposals_recent ON action_proposals (created_at DESC, id DESC);
  CREATE TABLE IF NOT EXISTS action_semantic_checkpoints (artifact_id TEXT PRIMARY KEY, revision TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS action_targets (device_id TEXT PRIMARY KEY, json JSONB NOT NULL);
  CREATE TABLE IF NOT EXISTS action_chunk_changes (seq BIGINT PRIMARY KEY, id TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS plugin_center (
    key TEXT PRIMARY KEY, value_json JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS plugin_instance_state (
    plugin_id TEXT NOT NULL, instance_id TEXT NOT NULL, revision BIGINT NOT NULL DEFAULT 0, state_json JSONB NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (plugin_id, instance_id)
  );
  CREATE TABLE IF NOT EXISTS plugin_kv (
    plugin_id TEXT NOT NULL, namespace TEXT NOT NULL DEFAULT 'default', key TEXT NOT NULL,
    value_json JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (plugin_id, namespace, key)
  );
  CREATE TABLE IF NOT EXISTS plugin_boot_guard (
    plugin_id TEXT PRIMARY KEY, booting BOOLEAN NOT NULL DEFAULT false, consecutive_crashes INTEGER NOT NULL DEFAULT 0,
    disabled BOOLEAN NOT NULL DEFAULT false, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS plugin_insight_auto_state (
    plugin_id TEXT NOT NULL, date TEXT NOT NULL, input_hash TEXT NOT NULL,
    analyzed_at TIMESTAMPTZ NOT NULL, PRIMARY KEY (plugin_id, date)
  );
  CREATE TABLE IF NOT EXISTS plugin_insight_auto_runs (plugin_id TEXT PRIMARY KEY, last_scan_at BIGINT NOT NULL);
  CREATE TABLE IF NOT EXISTS plugin_insight_auto_retries (
    step_id TEXT PRIMARY KEY, retry_count INTEGER NOT NULL DEFAULT 0, next_retry_at BIGINT NOT NULL DEFAULT 0
  );
`;

function auxiliary(embedding: string) {
  return `
  CREATE TABLE IF NOT EXISTS hotword_entries (
    id TEXT PRIMARY KEY, term TEXT NOT NULL UNIQUE, normalized_term TEXT NOT NULL, phonetic_key TEXT NOT NULL,
    category TEXT NOT NULL DEFAULT 'custom', tier TEXT NOT NULL DEFAULT 'T2', source TEXT NOT NULL,
    weight DOUBLE PRECISION NOT NULL DEFAULT 1, enabled BOOLEAN NOT NULL DEFAULT true,
    hit_count BIGINT NOT NULL DEFAULT 0, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS hotword_phonetic ON hotword_entries (phonetic_key);
  CREATE INDEX IF NOT EXISTS hotword_rank ON hotword_entries (tier, weight DESC) WHERE enabled;
  CREATE TABLE IF NOT EXISTS hotword_aliases (
    alias TEXT NOT NULL, entry_id TEXT NOT NULL REFERENCES hotword_entries(id) ON DELETE CASCADE,
    phonetic_key TEXT NOT NULL, source TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (alias, entry_id)
  );
  CREATE INDEX IF NOT EXISTS aliases_entry ON hotword_aliases (entry_id);
  CREATE TABLE IF NOT EXISTS hotwords (
    id TEXT PRIMARY KEY REFERENCES hotword_entries(id) ON DELETE CASCADE,
    revision BIGINT NOT NULL, json JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS voiceprint_profiles (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'contact', phone_number TEXT,
    confirmed BOOLEAN NOT NULL DEFAULT false, prototype_json JSONB NOT NULL, sample_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS voiceprint_role ON voiceprint_profiles (role, confirmed);
  CREATE TABLE IF NOT EXISTS voiceprints (
    id TEXT PRIMARY KEY REFERENCES voiceprint_profiles(id) ON DELETE CASCADE, embedding ${embedding} NOT NULL,
    embedding_model TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS voiceprint_samples (
    id TEXT PRIMARY KEY, capture_id TEXT NOT NULL, artifact_id TEXT NOT NULL, speaker_label TEXT NOT NULL,
    phone_number TEXT, contact_hint TEXT, duration_ms DOUBLE PRECISION NOT NULL, vector_json JSONB NOT NULL,
    assigned_profile_id TEXT REFERENCES voiceprint_profiles(id) ON DELETE SET NULL,
    confidence DOUBLE PRECISION, match_basis TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (capture_id, artifact_id, speaker_label)
  );
  CREATE INDEX IF NOT EXISTS voiceprint_phone ON voiceprint_samples (phone_number) WHERE phone_number IS NOT NULL;
  CREATE TABLE IF NOT EXISTS insights (
    id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), json JSONB NOT NULL
  );
  CREATE INDEX IF NOT EXISTS insights_recent ON insights (created_at DESC, id DESC);
  CREATE TABLE IF NOT EXISTS insight_runs (id TEXT PRIMARY KEY, request_hash TEXT NOT NULL, json JSONB NOT NULL);
  CREATE INDEX IF NOT EXISTS usage_tool_window ON plugin_control_state(created_at DESC,id DESC) WHERE kind='usage_tool_attempt';
  CREATE INDEX IF NOT EXISTS usage_tool_run ON plugin_control_state(item_id) WHERE kind='usage_tool_attempt' AND revision='failed';
  CREATE TABLE IF NOT EXISTS usage_events (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, operation_id TEXT, json JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS usage_events_operation ON usage_events (operation_id, created_at);
  CREATE TABLE IF NOT EXISTS model_usage (
    id TEXT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT now(), json JSONB NOT NULL,
    operation_id TEXT GENERATED ALWAYS AS (json#>>'{attribution,operationId}') STORED
  );
  CREATE INDEX IF NOT EXISTS model_usage_created ON model_usage (created_at);
  CREATE INDEX IF NOT EXISTS model_usage_operation ON model_usage (operation_id, created_at, id);
  CREATE TABLE IF NOT EXISTS model_prices (id TEXT PRIMARY KEY, json JSONB NOT NULL);
  CREATE TABLE IF NOT EXISTS storage_meters (
    name TEXT PRIMARY KEY, plugin TEXT NOT NULL, bytes BIGINT NOT NULL CHECK (bytes >= 0),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
  );
  `;
}

function mismatch():never{
  throw Object.assign(new StoreError('PostgreSQL vault identity mismatch or missing binding',409),{code:'MOTE_PG_VAULT_MISMATCH'});
}
function syncDirectory(directory:string){
  const fd=openSync(directory,'r');
  try{fsyncSync(fd);}finally{closeSync(fd);}
}
function matchesMarker(path:string,id:string){
  const entry=lstatSync(path,{throwIfNoEntry:false});
  return entry?.isFile()&&entry.nlink===1&&entry.size===36&&readFileSync(path,'utf8')===id;
}

// Before COMMIT, fsync the exact binding being installed. Only that pending
// file and the matching committed UUID can finish an interrupted publication.
export async function verifyVaultIdentity(db:PgExecutor,directory:string,initialize=false):Promise<void>{
  if(initialize&&db instanceof PgDatabase)return db.transaction(tx=>verifyVaultIdentity(tx,directory,true));
  const files=join(directory,'files'),path=join(files,'.vault-id'),pending=path+'.pending';
  const row=await db.get<{value:string}>("SELECT value FROM runtime_state WHERE key='vault-id'");
  const publish=(id:string)=>{
    if(!lstatSync(files).isDirectory())mismatch();
    if(lstatSync(path,{throwIfNoEntry:false})){
      if(!matchesMarker(path,id)||lstatSync(pending,{throwIfNoEntry:false}))mismatch();
      return;
    }
    if(!matchesMarker(pending,id))mismatch();
    renameSync(pending,path);
    syncDirectory(files);
  };
  if(!row&&initialize&&db instanceof PgTransaction){
    privateDirectory(files);
    if(!lstatSync(files).isDirectory()||lstatSync(path,{throwIfNoEntry:false})||lstatSync(pending,{throwIfNoEntry:false}))mismatch();
    const id=randomUUID();
    await db.run("INSERT INTO runtime_state(key,value) VALUES('vault-id',$1)",[id]);
    db.assertAtCommit(()=>{
      const fd=openSync(pending,'wx',0o600);
      try{
        writeFileSync(fd,id);
        fsyncSync(fd);
        if(!matchesMarker(pending,id))mismatch();
        syncDirectory(files);
        syncDirectory(directory);
      }catch(error){unlinkSync(pending);throw error;}
      finally{closeSync(fd);}
    });
    db.afterCommit(()=>publish(id));
    return;
  }
  if(!row||!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.value)||
    !lstatSync(files,{throwIfNoEntry:false})?.isDirectory())mismatch();
  publish(row.value);
}

export async function installTrigram(query:(sql:string)=>Promise<unknown>){
  try{await query('CREATE EXTENSION IF NOT EXISTS pg_trgm');}
  catch(error){
    if(!['0A000','58P01','42501'].includes((error as {code:string}).code))throw error;
    throw Object.assign(new StoreError('Install pg_trgm for this PostgreSQL version or have the database owner enable it',503),{code:'MOTE_PG_TRGM_REQUIRED'});
  }
}

// Installing pgvector later does not change the type of restored columns.
export async function storedVectorType(db:PgExecutor){
  const types=await db.all<{storage:string}>(`SELECT DISTINCT format_type(atttypid,NULL) storage
    FROM pg_attribute WHERE attname='embedding' AND NOT attisdropped
    AND attrelid IN (to_regclass('items'),to_regclass('item_chunks'),to_regclass('memories'),to_regclass('voiceprints'))`);
  if(!types.length)return undefined;
  if(types.length!==1||!['vector','real[]'].includes(types[0].storage))throw new StoreError('Inconsistent embedding column types',409);
  return types[0].storage==='vector';
}

// A pre-provisioned cluster may already contain extension-owned objects.
// A user function, application relation or user schema is not an empty target.
const nonExtensionObjects=`SELECT FROM (
    SELECT 'pg_class'::regclass AS catalog,oid,relnamespace AS namespace FROM pg_class
    UNION ALL SELECT 'pg_proc'::regclass,oid,pronamespace FROM pg_proc
    UNION ALL SELECT 'pg_type'::regclass,oid,typnamespace FROM pg_type WHERE typelem=0
    UNION ALL SELECT 'pg_namespace'::regclass,oid,oid FROM pg_namespace WHERE nspname<>'public'
  ) o JOIN pg_namespace n ON n.oid=o.namespace
    WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema'
    AND NOT EXISTS (SELECT FROM pg_depend d WHERE d.classid=o.catalog AND d.objid=o.oid AND d.deptype='e') LIMIT 1`;
export async function emptyExternalVault(db:PgExecutor){
  return !await db.get(nonExtensionObjects);
}

// This runs in the same psql transaction as the trusted stage's DDL and
// COPY. Serialize with both Central ownership and first schema installation.
const restoreLocks=`
  IF NOT pg_try_advisory_xact_lock(hashtext('mote.central'),0) THEN
    RAISE EXCEPTION 'MOTE_RESTORE_IN_USE';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext(current_database()),${PG_EPOCH8_VERSION});
`;
export const externalRestoreGuard=`DO $$ BEGIN
  ${restoreLocks}
  IF EXISTS (${nonExtensionObjects}) THEN
    RAISE EXCEPTION 'MOTE_RESTORE_NOT_EMPTY';
  END IF;
END $$;`;

// Reacquire the same locks after a lost psql acknowledgement. Only a
// writable primary with no installed runtime_state proves non-publication.
export async function externalRestoreOutcome(db:PgDatabase,id:string){
  return db.transaction(async tx=>{
    await tx.exec(`SET LOCAL lock_timeout='5s'; DO $$ BEGIN ${restoreLocks} END $$;`);
    const target=await tx.get<{primary:boolean;installed:boolean}>(`SELECT NOT pg_is_in_recovery()
      AND current_setting('transaction_read_only')='off' AS primary,
      to_regclass('public.runtime_state') IS NOT NULL AS installed`);
    if(!target?.primary)return 'unknown';
    if(!target.installed)return await emptyExternalVault(tx)?'empty':'occupied';
    const row=await tx.get("SELECT value FROM public.runtime_state WHERE key='vault-id'");
    return row?.value===id?'matched':'unknown';
  },{maxRetries:0});
}

export async function installPgEpoch8Schema(db: PgDatabase, options: {directory?:string; external?:boolean; hasPgVector?: boolean; restoreData?:boolean} = {}) {
  return db.transaction(async tx => {
    // Serialize competing first opens, including extension creation and seeding.
    await tx.query('SELECT pg_advisory_xact_lock(hashtext(current_database()), $1)', [PG_EPOCH8_VERSION]);
    const initialize=!await tx.get("SELECT WHERE to_regclass('public.runtime_state') IS NOT NULL");
    if(options.external&&!options.directory)throw new StoreError('External database requires a file vault',409);
    if(options.directory){
      if(!initialize)await verifyVaultIdentity(tx,options.directory);
      else{
        const files=join(options.directory,'files'),archive=join(options.directory,'source-archive');
        const nonempty=(path:string)=>!lstatSync(path).isDirectory()||readdirSync(path).length>0;
        if((lstatSync(archive,{throwIfNoEntry:false})&&nonempty(archive))||
           (lstatSync(files,{throwIfNoEntry:false})&&(!lstatSync(files).isDirectory()||
             readdirSync(files).some(name=>name!=='objects'||nonempty(join(files,name)))))||
           !await emptyExternalVault(tx))
          throw Object.assign(new StoreError('Database or original files have no vault identity',409),{code:'MOTE_PG_VAULT_MISMATCH'});
      }
    }
    await tx.exec(vault);
    if (await tx.get("SELECT 1 FROM runtime_state WHERE key='content-key-id'")) {
      throw new StoreError(LEGACY_ENCRYPTION_ERROR, 409);
    }
    const version = String(PG_EPOCH8_VERSION);
    const incompatible = await tx.get(`SELECT key FROM runtime_state
      WHERE key IN ('backend_epoch','schema_version') AND value <> $1`, [version]);
    if (incompatible) throw new StoreError('Incompatible Mote PostgreSQL schema. Epoch 8 requires a clean start.', 409);

    await installTrigram(sql=>tx.exec(sql));
    if(options.external){
      try{await db.transaction(inner=>inner.exec('CREATE EXTENSION IF NOT EXISTS vector'));}
      catch(error){if(!['0A000','58P01','42501'].includes((error as {code:string}).code))throw error;}
    }
    if (options.hasPgVector) await tx.exec('CREATE EXTENSION IF NOT EXISTS vector');
    const available=options.hasPgVector??!!await tx.get("SELECT 1 FROM pg_extension WHERE extname='vector'");
    const vector=await storedVectorType(tx)??available;
    if(vector&&!available)throw new StoreError('This vault requires pgvector',409);
    // Models may use different dimensions. Rank only within one model.
    const embedding = vector ? 'vector' : 'real[]';
    // Rebuild a missing sort projection on a populated Epoch 8 installation
    // before creating its indexes. Use the normal temporal contract for every row.
    if (await tx.get(`SELECT 1 WHERE to_regclass('memories') IS NOT NULL AND NOT EXISTS (
      SELECT FROM pg_attribute WHERE attrelid=to_regclass('memories') AND attname='sort_at' AND NOT attisdropped)`)) {
      const {computeMemoryTemporalColumns} = await import('./memory-storage-schema.js');
      await tx.exec('ALTER TABLE memories ADD COLUMN sort_at BIGINT');
      let after: string | null = null;
      for (;;) {
        const rows: {id:string; created_at:Date; json:string}[] = await tx.all(
          'SELECT id,created_at,json::text FROM memories WHERE ($1::text IS NULL OR id>$1) ORDER BY id LIMIT 256', [after]);
        if (!rows.length) break;
        await tx.run(`UPDATE memories m SET sort_at=v.sort_at
          FROM unnest($1::text[],$2::bigint[]) AS v(id,sort_at) WHERE m.id=v.id`,
          [rows.map(r=>r.id),rows.map(r=>computeMemoryTemporalColumns(r.created_at.toISOString(),r.json).sortAt)]);
        after = rows[rows.length-1].id;
      }
      await tx.exec('ALTER TABLE memories ALTER COLUMN sort_at SET NOT NULL, ALTER COLUMN sort_at SET DEFAULT 0');
    }
    for (const sql of [
      evidence(embedding), scoped, library, memory(embedding), lineage, conversations,
      execution, assistant, actionsAndPlugins, auxiliary(embedding),
    ]) await tx.exec(sql);

    if(options.restoreData)return vector;
    // Old snapshots retained at most 512 generic automatic IDs. The first
    // job-column migration also wrote empty sets without a scope verdict.
    // Include older siblings when that history is saturated. Never infer a
    // grant from a missing or partially resolvable set of evidence.
    await tx.exec(`
      WITH saved AS MATERIALIZED (
        SELECT key,value::jsonb AS policy FROM runtime_state WHERE key='background-model-authorization'
      ), policy AS (
        UPDATE runtime_state r SET value=(s.policy-'automaticStepIds')::text FROM saved s
          WHERE r.key=s.key AND s.policy ? 'automaticStepIds'
        RETURNING s.policy->'automaticStepIds' AS ids
      ), known AS MATERIALIZED (
        SELECT id,kind,queue_seq FROM jobs WHERE automatic_model_scope_pending IS NULL
          AND (automatic_model_sources='{}' OR id IN (SELECT jsonb_array_elements_text(ids) FROM policy))
      ), candidates AS (
        SELECT id,input FROM jobs j WHERE automatic_model_scope_pending IS NULL AND (
          id IN (SELECT id FROM known) OR (automatic_model_sources IS NULL
            AND input->'automatic' IS DISTINCT FROM 'false'::jsonb
            AND ((SELECT count(*) FROM known)>=512 OR (SELECT jsonb_array_length(ids) FROM policy)>=512)
            AND queue_seq<=(SELECT max(queue_seq) FROM known)
            AND (kind IN (SELECT kind FROM known) OR input->'automatic'='true'::jsonb)))
      ), roots AS (
        SELECT id,CASE WHEN jsonb_typeof(input->'sourceId')='string' THEN nullif(input->>'sourceId','') END source
          FROM candidates WHERE input ? 'sourceId'
        UNION ALL
        SELECT id,NULL FROM candidates WHERE input ? 'evidenceIds' AND jsonb_typeof(input->'evidenceIds')<>'array'
        UNION ALL
        SELECT j.id,coalesce(nullif(i.source_id,''),'device:'||nullif(i.device_id,''))
          FROM candidates j CROSS JOIN LATERAL jsonb_array_elements(
            (CASE WHEN input ? 'captureId' THEN jsonb_build_array(input->'captureId') ELSE '[]' END) ||
            (CASE WHEN jsonb_typeof(input->'evidenceIds')='array' THEN input->'evidenceIds' ELSE '[]' END)
          ) e(ref) LEFT JOIN items i ON jsonb_typeof(e.ref)='string' AND i.id=regexp_replace(e.ref#>>'{}','^capture:','')
            AND i.fingerprint IS NOT NULL AND i.deleted_at IS NULL
      ), bindings AS (
        SELECT c.id,coalesce(array_agg(DISTINCT source ORDER BY source) FILTER(WHERE source IS NOT NULL),'{}') sources,
          bool_or(source IS NULL) pending FROM candidates c LEFT JOIN roots USING(id) GROUP BY c.id
      )
      UPDATE jobs j SET automatic_model_sources=b.sources,automatic_model_scope_pending=b.pending
        FROM bindings b WHERE j.id=b.id;
    `);
    await tx.run('INSERT INTO projection_revisions(name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [ALL_SCOPES]);
    await tx.run(`INSERT INTO change_sequences(name) SELECT unnest($1::text[]) ON CONFLICT DO NOTHING`, [[
      'changes', 'action_chunk_changes', 'assistant_change_log', 'assistant_cards', 'assistant_card_versions',
      'assistant_card_feedback', 'assistant_commitments', 'assistant_commitment_events', 'memory_events', 'memory_lifecycle_events',
    ]]);
    await tx.run(`INSERT INTO runtime_state(key, value) VALUES ('backend_epoch',$1), ('schema_version',$1)
      ON CONFLICT DO NOTHING`, [version]);
    if(initialize&&options.directory)await verifyVaultIdentity(tx,options.directory,true);
    return vector;
  });
}

export async function listInstalledPgTables(db: PgDatabase): Promise<string[]> {
  const rows = await db.all<{tablename: string}>(
    'SELECT tablename FROM pg_tables WHERE schemaname = current_schema() ORDER BY tablename',
  );
  return rows.map(row => row.tablename);
}
