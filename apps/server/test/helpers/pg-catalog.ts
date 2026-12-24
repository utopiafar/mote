import type {PgExecutor} from '../../src/pg-database.js';
import assert from 'node:assert/strict';
import {escapeLiteral} from 'pg';
import type {PgDatabase} from '../../src/pg-database.js';
import {installPgEpoch8Schema} from '../../src/pg-schema.js';

// Compare public definitions across reinstallation and reopen, without depending
// on physical relfilenodes, object IDs or statistics changed by VACUUM.
export function schemaSnapshot(db: PgExecutor) {
  return db.all(`
    SELECT c.relkind AS type, c.relname AS name,
      CASE WHEN c.relkind='i' THEN pg_get_indexdef(c.oid) END AS definition,
      ARRAY(SELECT (a.attname,format_type(a.atttypid,a.atttypmod),a.attnotnull,
                    a.attidentity,a.attgenerated,pg_get_expr(d.adbin,d.adrelid))::text
            FROM pg_attribute a LEFT JOIN pg_attrdef d ON d.adrelid=a.attrelid AND d.adnum=a.attnum
            WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum) AS columns,
      ARRAY(SELECT pg_get_constraintdef(oid) FROM pg_constraint WHERE conrelid=c.oid ORDER BY conname) AS constraints,
      ARRAY(SELECT pg_get_triggerdef(oid) FROM pg_trigger WHERE tgrelid=c.oid AND NOT tgisinternal ORDER BY tgname) AS triggers
    FROM pg_class c WHERE relnamespace=current_schema()::regnamespace
    ORDER BY c.relkind,c.relname`);
}

// Replaces per-connection SQLite authorizer faults. Run only in a disposable
// empty database. Fail *after* PostgreSQL builds the selected real index.
export async function checkInstallRetry(db:PgDatabase,index:string,nested:boolean){
  await db.exec(`CREATE TABLE generated_outer(value text);
    CREATE FUNCTION generated_deny_index() RETURNS event_trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_event_trigger_ddl_commands() d
        JOIN pg_class c ON c.oid=d.objid WHERE c.relname=${escapeLiteral(index)}) THEN
        RAISE EXCEPTION 'generated index refusal' USING ERRCODE='42501';
      END IF;
    END $$;
    CREATE EVENT TRIGGER generated_ddl ON ddl_command_end WHEN TAG IN ('CREATE INDEX')
      EXECUTE FUNCTION generated_deny_index()`);
  const before=await schemaSnapshot(db);
  const failure=async()=>{
    await assert.rejects(installPgEpoch8Schema(db),{code:'42501',message:'generated index refusal'});
    assert.equal(db.inTransaction,nested);
    assert.deepEqual(await schemaSnapshot(db),before);
  };
  if(nested){
    await db.transaction(async tx=>{
      await tx.run("INSERT INTO generated_outer VALUES('before')");
      await failure();
      await tx.run("INSERT INTO generated_outer VALUES('after')");
    });
    assert.deepEqual(await db.all('SELECT value FROM generated_outer ORDER BY value'),[{value:'after'},{value:'before'}]);
  }else await failure();
  await db.exec('DROP EVENT TRIGGER generated_ddl; DROP FUNCTION generated_deny_index()');
  const rollback=new Error('generated caller rollback');
  await assert.rejects(db.transaction(async()=>{
    await installPgEpoch8Schema(db);
    assert.equal(db.inTransaction,true);
    assert.ok((await schemaSnapshot(db)).some(row=>row.name===index));
    throw rollback;
  }),error=>error===rollback);
  assert.deepEqual(await schemaSnapshot(db),before);
  await installPgEpoch8Schema(db);
  const installed=await schemaSnapshot(db);
  assert.ok(installed.some(row=>row.name===index));
  await installPgEpoch8Schema(db);
  assert.deepEqual(await schemaSnapshot(db),installed);
  assert.equal(db.inTransaction,false);
}

// The six SQLite FTS maintenance triggers and the file chunk key table
// were replaced by transactional trigram indexes on the owning relations.
export async function assertNativeSearchIndexes(db:PgExecutor){
  assert.deepEqual(await db.all(`SELECT tgname FROM pg_trigger t JOIN pg_class c ON c.oid=t.tgrelid
    WHERE c.relnamespace=current_schema()::regnamespace AND NOT t.tgisinternal`),[]);
  const indexes=await db.all(`SELECT c.relname AS name FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid
    WHERE c.relnamespace=current_schema()::regnamespace AND i.indisvalid AND i.indisready
      AND pg_get_indexdef(c.oid) LIKE '%USING gin%gin_trgm_ops%' ORDER BY c.relname`);
  assert.deepEqual(indexes.map(row=>row.name),['chunks_search','items_search','material_search_text','memories_search','outputs_search']);
}

// SQLite destructively dropped legacy tables on open. Epoch 8 must refuse
// an incompatible vault without mutating it, including inside a savepoint.
export async function checkOldEpochRefusal(db:PgDatabase,ddl:string){
  await assert.rejects(db.transaction(async tx=>{
    await tx.exec(ddl);
    await tx.run("UPDATE runtime_state SET value='7' WHERE key='backend_epoch'");
    const before=await schemaSnapshot(tx);
    await assert.rejects(installPgEpoch8Schema(db),{statusCode:409});
    assert.deepEqual(await schemaSnapshot(tx),before);
    assert.equal((await tx.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"))?.value,'7');
    throw Error('generated rollback of incompatible vault');
  }),/generated rollback of incompatible vault/);
  assert.equal((await db.get("SELECT value FROM runtime_state WHERE key='backend_epoch'"))?.value,'8');
  await installPgEpoch8Schema(db);
}

export const expectedTables = `
  runtime_state schema_meta projection_revisions change_sequences changes devices sources connections
  assets asset_references asset_pins file_uploads file_parts files file_control_state materials material_state
  items item_chunks item_outputs item_cold_payloads evidence_links context_annotations daily_evidence_stats daily_evidence_stats_state
  coding_session_events coding_session_revisions import_create_requests pipeline_work_queue connector_sync_state outbound_exports
  memories memory_jobs memory_batches memory_checkpoints memory_input_plans memory_input_authorizations memory_deletions
  memory_lifecycle_events memory_provider_evidence_revocations memory_phase_drafts memory_events memory_control_state
  conversations conversation_turns conversation_messages conversation_runs conversation_retired_roots conversation_retired_turn_roots
  query_runs jobs operation_changes operation_parents operation_projections task_records assistant_cards assistant_card_versions assistant_card_feedback
  assistant_card_feedback_evidence assistant_card_feedback_context assistant_commitments assistant_commitment_events
  assistant_matters assistant_routines assistant_routine_occurrences assistant_change_log assistant_change_state
  assistant_control_state owner_questions owner_question_replies todos actions external_calendar_actions action_meta
  action_proposals action_semantic_checkpoints action_targets action_chunk_changes plugin_center plugin_instance_state
  plugin_kv plugin_control_state plugin_boot_guard plugin_insight_auto_state plugin_insight_auto_runs plugin_insight_auto_retries
  hotwords hotword_entries hotword_aliases voiceprints voiceprint_profiles voiceprint_samples insights insight_runs
  usage_events model_usage model_prices storage_meters
`.trim().split(/\s+/).sort();
