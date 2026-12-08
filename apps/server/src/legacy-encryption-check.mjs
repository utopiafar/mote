export const LEGACY_ENCRYPTION_ERROR =
  'Legacy application-encrypted content detected. Run `node ops/decrypt-legacy-vault.mjs --data <dataDir>` first.';

/** Exhaustive list of SQLite tables/columns that previously stored `aes:` envelopes. */
export const LEGACY_ENCRYPTED_COLUMNS = Object.freeze([
  ['delegation_payloads', 'json', 'top'],
  ['delegation_results', 'json', 'top'],
  ['delegation_artifacts', 'json', 'top'],
  ['delegation_artifacts', 'metadata', 'top'],
  ['delegation_works', 'json', 'nested'],
  ['delegation_works', 'payload_json', 'top'],
  ['delegation_works', 'result_json', 'top'],
  ['delegation_units', 'json', 'nested'],
  ['delegation_units', 'artifact_json', 'top'],
  ['delegation_units', 'artifact_metadata', 'top'],
  ['delegation_events', 'message', 'string'],
  ['memory_jobs', 'json', 'nested'],
  ['memory_batches', 'json', 'nested'],
  ['memory_extraction_drafts', 'json', 'nested'],
  ['memory_phase_outputs', 'json', 'nested'],
  ['owner_questions', 'json', 'nested'],
  ['material_owner_declarations', 'json', 'nested'],
  ['import_owner_declarations', 'json', 'top'],
  ['source_context_declarations', 'json', 'top'],
  ['record_context_declarations', 'json', 'top'],
  ['action_meta', 'json', 'nested'],
  ['assistant_commitment_events', 'private_json', 'top'],
  ['assistant_matters', 'json', 'top'],
  ['assistant_matter_revisions', 'json', 'top'],
  ['assistant_routines', 'json', 'top'],
  ['assistant_card_versions', 'private_json', 'top'],
  ['assistant_card_feedback', 'private_json', 'top'],
  ['assistant_card_feedback_scopes', 'private_json', 'top'],
  ['assistant_task_scopes', 'snapshot_json', 'top'],
  ['task_records', 'input_json', 'top'],
  ['task_records', 'result_json', 'top'],
]);

/** Fast fail-closed check for legacy application encryption state in SQLite:
 * checks both `settings.content-key-id` and every legacy encrypted column
 * (including tables previously omitted by old bulk decryption). */
export function hasLegacyEncryptedSqliteState(db) {
  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(row => String(row.name)),
  );
  if (tables.has('settings') && db.prepare("SELECT 1 FROM settings WHERE key='content-key-id' LIMIT 1").get()) {
    return true;
  }
  const columnsByTable = new Map();
  const hasColumn = (table, column) => {
    let cols = columnsByTable.get(table);
    if (!cols) {
      cols = new Set(db.prepare(`PRAGMA table_info("${table}")`).all().map(row => String(row.name)));
      columnsByTable.set(table, cols);
    }
    return cols.has(column);
  };
  for (const [table, column, mode] of LEGACY_ENCRYPTED_COLUMNS) {
    if (!tables.has(table) || !hasColumn(table, column)) continue;
    const hit =
      mode === 'nested'
        ? db
            .prepare(
              `SELECT 1 FROM "${table}" WHERE typeof("${column}")='text' AND "${column}" LIKE '%"aes:%' AND json_valid("${column}") AND typeof(json_extract("${column}", '$.private'))='text' AND json_extract("${column}", '$.private') LIKE 'aes:%' LIMIT 1`,
            )
            .get()
        : db.prepare(`SELECT 1 FROM "${table}" WHERE typeof("${column}")='text' AND "${column}" LIKE 'aes:%' LIMIT 1`).get();
    if (hit) return true;
  }
  return false;
}
