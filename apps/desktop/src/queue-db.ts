import { DatabaseSync } from 'node:sqlite';
import { chmod, lstat, open } from 'node:fs/promises';
import type { CapturePipelineCheckpoint } from './capture-stages';
import type { QueueRecord } from './queue';

export const QUEUE_DB_FILENAME = 'queue.sqlite';
export const QUEUE_DB_SCHEMA_VERSION = 2;

export interface SyncCheckpointData {
  readonly lastUploadAt?: string;
  readonly nextRetryAt?: string;
  readonly archiveAcknowledgment?: { readonly at: string; readonly origin: string };
}

export interface QueueContentSummaryRow {
  readonly id: string;
  readonly source: QueueRecord['event']['source'];
  readonly appName: string;
  readonly ocrText: string;
  readonly capturedAt: string;
  readonly deviceName: string;
  readonly syncError?: string;
  readonly archiveAcknowledgment?: { readonly at: string; readonly origin: string };
  readonly localContentRelease?: { readonly at: string; readonly pending?: true };
}

export interface QueueContentSearchOptions {
  readonly query?: string;
  readonly pendingOnly?: boolean;
  readonly includeWindowTitle?: boolean;
  readonly offset: number;
  readonly limit: number;
}

export interface QueueContentSearchResult {
  readonly rows: readonly QueueContentSummaryRow[];
  readonly total: number;
}

interface RecordRow {
  readonly id: string;
  readonly seq: number;
  readonly record_json: string;
  readonly record_bytes: number;
}

const SCHEMA_V1_SQL = `
CREATE TABLE IF NOT EXISTS queue_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS records (
  id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  source TEXT NOT NULL,
  app_id TEXT NOT NULL,
  app_name TEXT NOT NULL,
  captured_at TEXT NOT NULL,
  device_name TEXT NOT NULL,
  window_title TEXT,
  ocr_text TEXT NOT NULL DEFAULT '',
  blob_hash TEXT,
  blob_bytes INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  sync_blocked INTEGER NOT NULL DEFAULT 0,
  sync_error TEXT,
  ack_at TEXT,
  ack_origin TEXT,
  release_at TEXT,
  release_pending INTEGER NOT NULL DEFAULT 0,
  release_image_hash TEXT,
  record_json TEXT NOT NULL,
  record_bytes INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_records_pending
  ON records(ack_at, sync_blocked, next_attempt_at, captured_at, seq);

CREATE INDEX IF NOT EXISTS idx_records_source_time
  ON records(source, captured_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_records_captured_at
  ON records(captured_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_records_blob_hash
  ON records(blob_hash) WHERE blob_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_records_sync_error
  ON records(sync_error) WHERE sync_error IS NOT NULL;
`;

const IDX_CONTENT_PAGE_SQL = `CREATE INDEX idx_records_content_page
  ON records(captured_at DESC, id COLLATE NOCASE ASC, id DESC)`;

const IDX_PENDING_CONTENT_PAGE_SQL = `CREATE INDEX idx_records_pending_content_page
  ON records(ack_at, captured_at DESC, id COLLATE NOCASE ASC, id DESC) WHERE ack_at IS NULL`;

const RECORDS_FTS_SQL = `CREATE VIRTUAL TABLE records_fts USING fts5(
  app_name,
  window_title,
  ocr_text,
  content='records',
  content_rowid='rowid',
  tokenize='trigram'
)`;

const TRIGGER_RECORDS_AI_SQL = `CREATE TRIGGER records_ai AFTER INSERT ON records BEGIN
  INSERT INTO records_fts(rowid, app_name, window_title, ocr_text)
  VALUES (new.rowid, new.app_name, new.window_title, new.ocr_text);
END`;

const TRIGGER_RECORDS_AD_SQL = `CREATE TRIGGER records_ad AFTER DELETE ON records BEGIN
  INSERT INTO records_fts(records_fts, rowid, app_name, window_title, ocr_text)
  VALUES ('delete', old.rowid, old.app_name, old.window_title, old.ocr_text);
END`;

const TRIGGER_RECORDS_AU_SQL = `CREATE TRIGGER records_au AFTER UPDATE OF app_name, window_title, ocr_text ON records BEGIN
  INSERT INTO records_fts(records_fts, rowid, app_name, window_title, ocr_text)
  VALUES ('delete', old.rowid, old.app_name, old.window_title, old.ocr_text);
  INSERT INTO records_fts(rowid, app_name, window_title, ocr_text)
  VALUES (new.rowid, new.app_name, new.window_title, new.ocr_text);
END`;

const SCHEMA_V2_UPGRADE_SQL = [
  IDX_CONTENT_PAGE_SQL,
  IDX_PENDING_CONTENT_PAGE_SQL,
  RECORDS_FTS_SQL,
  TRIGGER_RECORDS_AI_SQL,
  TRIGGER_RECORDS_AD_SQL,
  TRIGGER_RECORDS_AU_SQL,
].join(';\n') + ';';

function recordWindowTitle(record: QueueRecord): string | null {
  const value = (record.event as { windowTitle?: unknown }).windowTitle;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseStrictSchemaVersion(raw: string): number {
  if (!/^[1-9]\d*$/.test(raw)) {
    throw new Error(`Unsupported queue database schema version: ${raw}`);
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > QUEUE_DB_SCHEMA_VERSION) {
    throw new Error(`Unsupported queue database schema version: ${raw}`);
  }
  return parsed;
}

async function chmodIfPresent(path: string, mode: number): Promise<void> {
  if (process.platform === 'win32') return;
  try {
    await chmod(path, mode);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw error;
  }
}

const REQUIRED_QUEUE_META_COLUMNS = ['key', 'value'] as const;
const REQUIRED_RECORDS_COLUMNS = [
  'id',
  'seq',
  'source',
  'app_id',
  'app_name',
  'captured_at',
  'device_name',
  'window_title',
  'ocr_text',
  'blob_hash',
  'blob_bytes',
  'attempts',
  'next_attempt_at',
  'sync_blocked',
  'sync_error',
  'ack_at',
  'ack_origin',
  'release_at',
  'release_pending',
  'release_image_hash',
  'record_json',
  'record_bytes',
] as const;
const REQUIRED_V1_INDEXES = [
  'idx_records_pending',
  'idx_records_source_time',
  'idx_records_captured_at',
  'idx_records_blob_hash',
  'idx_records_sync_error',
] as const;
const EXPECTED_V2_INDEX_SQL: ReadonlyMap<string, string> = new Map([
  ['idx_records_content_page', IDX_CONTENT_PAGE_SQL],
  ['idx_records_pending_content_page', IDX_PENDING_CONTENT_PAGE_SQL],
]);
const EXPECTED_V2_TRIGGER_SQL: ReadonlyMap<string, string> = new Map([
  ['records_ai', TRIGGER_RECORDS_AI_SQL],
  ['records_ad', TRIGGER_RECORDS_AD_SQL],
  ['records_au', TRIGGER_RECORDS_AU_SQL],
]);

function normalizeSql(sql: string): string {
  return sql
    .replace(/\s+/g, ' ')
    .replace(/\s*\(\s*/g, '(')
    .replace(/\s*\)\s*/g, ')')
    .replace(/\s*,\s*/g, ',')
    .replace(/;\s*$/, '')
    .trim();
}

function isWellFormedUtf16(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i++;
      else return false;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function canUseTrigramFts(needle: string): boolean {
  if (!isWellFormedUtf16(needle) || needle.includes('\0') || /\p{M}/u.test(needle)) return false;
  const chars = Array.from(needle);
  if (chars.length < 3) return false;
  for (const ch of chars) {
    if (ch.charCodeAt(0) > 0x7f) {
      const lo = ch.toLocaleLowerCase();
      const hi = ch.toLocaleUpperCase();
      if (lo !== hi && (Array.from(lo).length !== 1 || Array.from(hi).length !== 1)) {
        return false;
      }
    }
  }
  return true;
}

function buildTrigramFtsMatch(needle: string, includeWindowTitle: boolean): string {
  const escaped = needle.replace(/"/g, '""');
  return includeWindowTitle ? `"${escaped}"` : `{app_name ocr_text} : "${escaped}"`;
}

function registerSearchFunctions(db: DatabaseSync): void {
  db.function('mote_contains', { deterministic: true }, (col, recordJson, field, rawNeedle, encoded) => {
    if (typeof col !== 'string' || typeof rawNeedle !== 'string') return 0;
    const needle = Number(encoded) ? (JSON.parse(rawNeedle) as string) : rawNeedle;
    // Fast path: SQLite UTF-8 binding only alters strings by converting unpaired UTF-16
    // surrogates into U+FFFD. Any column free of U+FFFD is bit-for-bit lossless.
    if (!col.includes('\uFFFD')) {
      return col.toLocaleLowerCase().includes(needle) ? 1 : 0;
    }
    if (typeof recordJson !== 'string') return col.toLocaleLowerCase().includes(needle) ? 1 : 0;
    const parsed = JSON.parse(recordJson) as { event?: Record<string, unknown> };
    const original = parsed.event?.[String(field)];
    return typeof original === 'string' && original.toLocaleLowerCase().includes(needle) ? 1 : 0;
  });
}

function assertValidSchemaStructure(db: DatabaseSync): number {
  const tables = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string; sql: string | null }[];
  const tableMap = new Map(tables.map(t => [t.name, t.sql ?? '']));
  if (!tableMap.has('queue_meta')) {
    throw new Error('Unsupported queue database schema: missing queue_meta');
  }
  const metaCols = new Set(
    (db.prepare('PRAGMA table_info(queue_meta)').all() as { name: string }[]).map(col => col.name),
  );
  for (const required of REQUIRED_QUEUE_META_COLUMNS) {
    if (!metaCols.has(required)) {
      throw new Error(`Unsupported queue database schema: invalid queue_meta column ${required}`);
    }
  }
  const versionRow = db.prepare("SELECT value FROM queue_meta WHERE key = 'schema_version'").get() as { value: string } | undefined;
  if (!versionRow) {
    throw new Error('Unsupported queue database schema: missing schema_version');
  }
  const version = parseStrictSchemaVersion(versionRow.value);

  if (!tableMap.has('records')) {
    throw new Error('Unsupported queue database schema: missing records');
  }
  const recordCols = new Set(
    (db.prepare('PRAGMA table_info(records)').all() as { name: string }[]).map(col => col.name),
  );
  for (const required of REQUIRED_RECORDS_COLUMNS) {
    if (!recordCols.has(required)) {
      throw new Error(`Unsupported queue database schema: missing records column ${required}`);
    }
  }
  const indexRows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = 'records'")
    .all() as { name: string; sql: string | null }[];
  const indexMap = new Map(indexRows.map(idx => [idx.name, idx.sql ?? '']));
  for (const required of REQUIRED_V1_INDEXES) {
    if (!indexMap.has(required)) {
      throw new Error(`Unsupported queue database schema: missing index ${required}`);
    }
  }

  const triggerRows = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'records'")
    .all() as { name: string; sql: string | null }[];
  const triggerMap = new Map(triggerRows.map(trg => [trg.name, trg.sql ?? '']));

  if (version === 1) {
    // Reject forged/partially-mutated v1 databases that already carry v2 objects.
    if (tableMap.has('records_fts')) {
      throw new Error('Unsupported queue database schema: unexpected records_fts on v1 database');
    }
    for (const name of EXPECTED_V2_INDEX_SQL.keys()) {
      if (indexMap.has(name)) {
        throw new Error(`Unsupported queue database schema: unexpected index ${name} on v1 database`);
      }
    }
    for (const name of EXPECTED_V2_TRIGGER_SQL.keys()) {
      if (triggerMap.has(name)) {
        throw new Error(`Unsupported queue database schema: unexpected trigger ${name} on v1 database`);
      }
    }
  } else if (version >= 2) {
    for (const [name, expectedSql] of EXPECTED_V2_INDEX_SQL) {
      const actualSql = indexMap.get(name);
      if (!actualSql || normalizeSql(actualSql) !== normalizeSql(expectedSql)) {
        throw new Error(`Unsupported queue database schema: missing or invalid index ${name}`);
      }
    }
    const ftsSql = tableMap.get('records_fts');
    if (!ftsSql || normalizeSql(ftsSql) !== normalizeSql(RECORDS_FTS_SQL)) {
      throw new Error('Unsupported queue database schema: missing or invalid records_fts');
    }
    for (const [name, expectedSql] of EXPECTED_V2_TRIGGER_SQL) {
      const actualSql = triggerMap.get(name);
      if (!actualSql || normalizeSql(actualSql) !== normalizeSql(expectedSql)) {
        throw new Error(`Unsupported queue database schema: missing or invalid trigger ${name}`);
      }
    }
  }

  return version;
}

/**
 * Validates an existing queue SQLite database in read-only mode BEFORE opening
 * read-write or running any DDL/PRAGMA mutations, guaranteeing fail-closed
 * byte-unchanged rejection on unsupported, foreign, or malformed databases.
 */
function inspectExistingSchemaReadOnly(path: string): { isBrandNew: boolean; schemaVersion?: number } {
  const probe = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = probe
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    if (tables.length === 0) return { isBrandNew: true };
    return { isBrandNew: false, schemaVersion: assertValidSchemaStructure(probe) };
  } finally {
    probe.close();
  }
}

/**
 * Durable SQLite metadata store for DurableQueue (WAL + synchronous=FULL).
 * Binary image blobs remain content-addressed in sibling `blobs/<sha256>.jpg`.
 */
export class QueueDb {
  private db: DatabaseSync | undefined;
  private nextSeq = 1;

  private constructor(readonly path: string, db: DatabaseSync) {
    this.db = db;
  }

  static async open(path: string): Promise<QueueDb> {
    let existed = false;
    try {
      const info = await lstat(path);
      if (!info.isFile() || info.isSymbolicLink()) {
        throw new Error('Queue database path must be a regular file');
      }
      existed = info.size > 0;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }

    if (existed) {
      // Fail closed BEFORE opening read-write or running any DDL/WAL mutations.
      inspectExistingSchemaReadOnly(path);
    }

    // Create with strict owner-only mode BEFORE SQLite touches the file (no permissive umask window).
    if (process.platform !== 'win32') {
      const handle = await open(path, 'a', 0o600);
      await handle.close();
      await chmod(path, 0o600);
    }

    const db = new DatabaseSync(path);
    registerSearchFunctions(db);
    const instance = new QueueDb(path, db);
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      // Restrict any WAL/SHM sidecars created when entering WAL mode; propagate non-ENOENT failures.
      await instance.restrictPermissions();

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];
      if (tables.length === 0) {
        // Atomic schema bootstrap: DDL + FTS5 + triggers + schema_version commit together so a
        // mid-init crash or disk-full error never leaves a half-initialized self-rejecting DB.
        instance.transaction(() => {
          db.exec(SCHEMA_V1_SQL);
          db.exec(SCHEMA_V2_UPGRADE_SQL);
          db.prepare("INSERT INTO queue_meta(key, value) VALUES('schema_version', ?)").run(String(QUEUE_DB_SCHEMA_VERSION));
        });
      } else {
        const version = assertValidSchemaStructure(db);
        if (version === 1) {
          // Atomic v1 -> v2 upgrade: add covering content-page indexes, trigram FTS5 table + sync triggers,
          // backfill all existing records, and advance schema_version in one transaction.
          instance.transaction(() => {
            db.exec(SCHEMA_V2_UPGRADE_SQL);
            db.exec("INSERT INTO records_fts(records_fts) VALUES('rebuild')");
            db.prepare("UPDATE queue_meta SET value = ? WHERE key = 'schema_version'").run(String(QUEUE_DB_SCHEMA_VERSION));
          });
          assertValidSchemaStructure(db);
        }
      }

      const seqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM records').get() as { max_seq: number };
      const metaSeqRow = db.prepare("SELECT value FROM queue_meta WHERE key = 'next_seq'").get() as { value: string } | undefined;
      const metaNext = metaSeqRow && /^[1-9]\d*$/.test(metaSeqRow.value) ? Number(metaSeqRow.value) : 1;
      instance.nextSeq = Math.max(Number(seqRow.max_seq) + 1, Number.isSafeInteger(metaNext) && metaNext >= 1 ? metaNext : 1);
      await instance.restrictPermissions();
      return instance;
    } catch (error) {
      instance.closeQuietly();
      throw error;
    }
  }

  get isOpen(): boolean {
    return this.db !== undefined;
  }

  private requireDb(): DatabaseSync {
    if (!this.db) throw new Error('Queue database is closed');
    return this.db;
  }

  async restrictPermissions(): Promise<void> {
    if (process.platform === 'win32') return;
    await chmod(this.path, 0o600);
    await chmodIfPresent(`${this.path}-wal`, 0o600);
    await chmodIfPresent(`${this.path}-shm`, 0o600);
  }

  transaction<T>(fn: () => T): T {
    const db = this.requireDb();
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = fn();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* ignore rollback after failed begin/commit */ }
      throw error;
    }
  }

  getMeta(key: string): string | undefined {
    const row = this.requireDb().prepare('SELECT value FROM queue_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row?.value;
  }

  setMeta(key: string, value: string | undefined): void {
    const db = this.requireDb();
    if (value === undefined) {
      db.prepare('DELETE FROM queue_meta WHERE key = ?').run(key);
    } else {
      db.prepare('INSERT INTO queue_meta(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, value);
    }
  }

  readCaptureCheckpoint(): CapturePipelineCheckpoint | undefined {
    const raw = this.getMeta('capture_checkpoint');
    return raw ? (JSON.parse(raw) as CapturePipelineCheckpoint) : undefined;
  }

  readSyncCheckpoint(): SyncCheckpointData | undefined {
    const raw = this.getMeta('sync_checkpoint');
    return raw ? (JSON.parse(raw) as SyncCheckpointData) : undefined;
  }

  writeSyncCheckpoint(checkpoint: SyncCheckpointData): void {
    this.transaction(() => {
      this.setMeta('sync_checkpoint', JSON.stringify(checkpoint));
    });
  }

  allRawRecords(): readonly RecordRow[] {
    return this.requireDb()
      .prepare('SELECT id, seq, record_json, record_bytes FROM records ORDER BY seq ASC')
      .all() as unknown as RecordRow[];
  }

  countBySourceInRange(source: string, after: string, before: string): number {
    const row = this.requireDb()
      .prepare('SELECT COUNT(*) AS n FROM records WHERE source = ? AND captured_at >= ? AND captured_at < ?')
      .get(source, after, before) as { n: number };
    return Number(row.n);
  }

  pageIdsBySourceInRange(source: string, after: string, before: string, offset: number, limit: number): readonly string[] {
    const rows = this.requireDb()
      .prepare(
        'SELECT id FROM records WHERE source = ? AND captured_at >= ? AND captured_at < ? ORDER BY captured_at DESC, id DESC LIMIT ? OFFSET ?',
      )
      .all(source, after, before, limit, offset) as { id: string }[];
    return rows.map(row => row.id);
  }

  /**
   * Indexed search and pagination for local content summaries:
   * - Empty query: walks `idx_records_content_page` / `idx_records_pending_content_page` directly.
   * - >= 3 codepoint query (non-combining, single-codepoint case-folding): drives from FTS5 trigram
   *   index (`records_fts`) with exact `mote_contains` post-filter for zero false positives.
   * - 1–2 codepoint or special Unicode query: runs exact `mote_contains` substring scan.
   */
  searchContentSummaries(options: QueueContentSearchOptions): QueueContentSearchResult {
    const { offset, limit } = options;
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(limit) || limit < 0) {
      throw new Error('Invalid content search pagination');
    }
    const db = this.requireDb();
    const needle = (options.query ?? '').trim().toLocaleLowerCase();
    const pendingOnly = Boolean(options.pendingOnly);
    const includeWindowTitle = Boolean(options.includeWindowTitle);

    type RawSummaryRow = {
      id: string;
      source: QueueRecord['event']['source'];
      app_name: string;
      ocr_text: string;
      captured_at: string;
      device_name: string;
      sync_error: string | null;
      ack_at: string | null;
      ack_origin: string | null;
      release_at: string | null;
      release_pending: number;
      lossless_json: string | null;
    };

    const project = (row: RawSummaryRow): QueueContentSummaryRow => {
      let appName = row.app_name;
      let ocrText = row.ocr_text;
      let deviceName = row.device_name;
      if (row.lossless_json !== null) {
        // Recover exact lossless JS strings (preserving any unpaired UTF-16 surrogates).
        const parsed = JSON.parse(row.lossless_json) as { event?: { appName?: string; ocrText?: string; deviceName?: string } };
        if (typeof parsed.event?.appName === 'string') appName = parsed.event.appName;
        if (typeof parsed.event?.ocrText === 'string') ocrText = parsed.event.ocrText;
        if (typeof parsed.event?.deviceName === 'string') deviceName = parsed.event.deviceName;
      }
      return {
        id: row.id,
        source: row.source,
        appName,
        ocrText,
        capturedAt: row.captured_at,
        deviceName,
        ...(row.sync_error !== null ? { syncError: row.sync_error } : {}),
        ...(row.ack_at !== null && row.ack_origin !== null
          ? { archiveAcknowledgment: { at: row.ack_at, origin: row.ack_origin } }
          : {}),
        ...(row.release_at !== null
          ? { localContentRelease: { at: row.release_at, ...(row.release_pending ? { pending: true as const } : {}) } }
          : {}),
      };
    };

    const losslessExpr =
      'CASE WHEN instr(r.app_name, char(65533)) > 0 OR instr(r.ocr_text, char(65533)) > 0 OR instr(r.device_name, char(65533)) > 0 THEN r.record_json ELSE NULL END AS lossless_json';
    const orderBy = 'ORDER BY r.captured_at DESC, r.id COLLATE NOCASE ASC, r.id DESC';

    if (!needle) {
      const whereClause = pendingOnly ? 'WHERE r.ack_at IS NULL' : '';
      const total = Number((db.prepare(`SELECT COUNT(*) AS n FROM records r ${whereClause}`).get() as { n: number }).n);
      if (limit === 0 || offset >= total) return { rows: [], total };
      const rawRows = db
        .prepare(
          `SELECT r.id, r.source, r.app_name, r.ocr_text, r.captured_at, r.device_name,
                  r.sync_error, r.ack_at, r.ack_origin, r.release_at, r.release_pending, ${losslessExpr}
           FROM records r
           ${whereClause}
           ${orderBy}
           LIMIT ? OFFSET ?`,
        )
        .all(limit, offset) as RawSummaryRow[];
      return { rows: rawRows.map(project), total };
    }

    const needleEncoded = isWellFormedUtf16(needle) ? 0 : 1;
    const needleParam = needleEncoded ? JSON.stringify(needle) : needle;
    const containsClause = includeWindowTitle
      ? "(mote_contains(r.app_name, r.record_json, 'appName', ?, ?) = 1 OR mote_contains(r.window_title, r.record_json, 'windowTitle', ?, ?) = 1 OR mote_contains(r.ocr_text, r.record_json, 'ocrText', ?, ?) = 1)"
      : "(mote_contains(r.app_name, r.record_json, 'appName', ?, ?) = 1 OR mote_contains(r.ocr_text, r.record_json, 'ocrText', ?, ?) = 1)";
    const containsParams = includeWindowTitle
      ? [needleParam, needleEncoded, needleParam, needleEncoded, needleParam, needleEncoded]
      : [needleParam, needleEncoded, needleParam, needleEncoded];
    const pendingClause = pendingOnly ? 'AND r.ack_at IS NULL' : '';

    if (canUseTrigramFts(needle)) {
      const ftsMatch = buildTrigramFtsMatch(needle, includeWindowTitle);
      const total = Number(
        (
          db
            .prepare(
              `SELECT COUNT(*) AS n
               FROM records_fts
               JOIN records r ON r.rowid = records_fts.rowid
               WHERE records_fts MATCH ?
                 AND ${containsClause}
                 ${pendingClause}`,
            )
            .get(ftsMatch, ...containsParams) as { n: number }
        ).n,
      );
      if (limit === 0 || offset >= total) return { rows: [], total };
      const rawRows = db
        .prepare(
          `SELECT r.id, r.source, r.app_name, r.ocr_text, r.captured_at, r.device_name,
                  r.sync_error, r.ack_at, r.ack_origin, r.release_at, r.release_pending, ${losslessExpr}
           FROM records_fts
           JOIN records r ON r.rowid = records_fts.rowid
           WHERE records_fts MATCH ?
             AND ${containsClause}
             ${pendingClause}
           ${orderBy}
           LIMIT ? OFFSET ?`,
        )
        .all(ftsMatch, ...containsParams, limit, offset) as RawSummaryRow[];
      return { rows: rawRows.map(project), total };
    }

    const total = Number(
      (
        db
          .prepare(
            `SELECT COUNT(*) AS n
             FROM records r
             WHERE ${containsClause}
               ${pendingClause}`,
          )
          .get(...containsParams) as { n: number }
      ).n,
    );
    if (limit === 0 || offset >= total) return { rows: [], total };
    const rawRows = db
      .prepare(
        `SELECT r.id, r.source, r.app_name, r.ocr_text, r.captured_at, r.device_name,
                r.sync_error, r.ack_at, r.ack_origin, r.release_at, r.release_pending, ${losslessExpr}
         FROM records r
         WHERE ${containsClause}
           ${pendingClause}
         ${orderBy}
         LIMIT ? OFFSET ?`,
      )
      .all(...containsParams, limit, offset) as RawSummaryRow[];
    return { rows: rawRows.map(project), total };
  }

  verifyFtsIntegrity(): void {
    this.requireDb().exec("INSERT INTO records_fts(records_fts) VALUES('integrity-check')");
  }

  private upsertRecordInTx(record: QueueRecord, serialized = JSON.stringify(record)): void {
    const db = this.requireDb();
    const existing = db.prepare('SELECT seq FROM records WHERE id = ?').get(record.event.id) as { seq: number } | undefined;
    const seq = existing ? Number(existing.seq) : this.nextSeq++;
    const bytes = Buffer.byteLength(serialized);
    const e = record.event;
    db.prepare(`
      INSERT INTO records (
        id, seq, source, app_id, app_name, captured_at, device_name, window_title, ocr_text,
        blob_hash, blob_bytes, attempts, next_attempt_at, sync_blocked, sync_error,
        ack_at, ack_origin, release_at, release_pending, release_image_hash,
        record_json, record_bytes
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        source = excluded.source,
        app_id = excluded.app_id,
        app_name = excluded.app_name,
        captured_at = excluded.captured_at,
        device_name = excluded.device_name,
        window_title = excluded.window_title,
        ocr_text = excluded.ocr_text,
        blob_hash = excluded.blob_hash,
        blob_bytes = excluded.blob_bytes,
        attempts = excluded.attempts,
        next_attempt_at = excluded.next_attempt_at,
        sync_blocked = excluded.sync_blocked,
        sync_error = excluded.sync_error,
        ack_at = excluded.ack_at,
        ack_origin = excluded.ack_origin,
        release_at = excluded.release_at,
        release_pending = excluded.release_pending,
        release_image_hash = excluded.release_image_hash,
        record_json = excluded.record_json,
        record_bytes = excluded.record_bytes
    `).run(
      e.id,
      seq,
      e.source,
      e.appId,
      e.appName,
      e.capturedAt,
      e.deviceName,
      recordWindowTitle(record),
      e.ocrText ?? '',
      record.blobHash ?? null,
      record.blobBytes,
      record.attempts,
      record.nextAttemptAt,
      record.syncBlocked ? 1 : 0,
      record.syncError ?? null,
      record.archiveAcknowledgment?.at ?? null,
      record.archiveAcknowledgment?.origin ?? null,
      record.localContentRelease?.at ?? null,
      record.localContentRelease?.pending ? 1 : 0,
      record.localContentRelease?.imageHash ?? null,
      serialized,
      bytes,
    );
    if (!existing) {
      this.setMeta('next_seq', String(this.nextSeq));
    }
  }

  upsertRecord(record: QueueRecord, beforeCommit?: () => void): void {
    const serialized = JSON.stringify(record);
    this.transaction(() => {
      this.upsertRecordInTx(record, serialized);
      beforeCommit?.();
    });
  }

  upsertRecords(records: readonly QueueRecord[], beforeCommit?: () => void): void {
    const serialized = records.map(record => ({ record, json: JSON.stringify(record) }));
    this.transaction(() => {
      for (const item of serialized) {
        this.upsertRecordInTx(item.record, item.json);
      }
      beforeCommit?.();
    });
  }

  upsertRecordsAndCheckpoint(
    records: readonly QueueRecord[],
    checkpoint: CapturePipelineCheckpoint | undefined,
    beforeCommit?: () => void,
  ): void {
    const serialized = records.map(record => ({ record, json: JSON.stringify(record) }));
    this.transaction(() => {
      for (const item of serialized) {
        this.upsertRecordInTx(item.record, item.json);
      }
      if (checkpoint !== undefined) {
        this.setMeta('capture_checkpoint', JSON.stringify(checkpoint));
      }
      beforeCommit?.();
    });
  }

  importLegacyState(input: {
    readonly records: readonly QueueRecord[];
    readonly captureCheckpoint?: CapturePipelineCheckpoint;
    readonly syncCheckpoint?: SyncCheckpointData;
    readonly cleanupPending?: boolean;
  }): void {
    const serialized = input.records.map(record => ({ record, json: JSON.stringify(record) }));
    this.transaction(() => {
      for (const item of serialized) {
        this.upsertRecordInTx(item.record, item.json);
      }
      if (input.captureCheckpoint !== undefined) {
        this.setMeta('capture_checkpoint', JSON.stringify(input.captureCheckpoint));
      }
      if (input.syncCheckpoint !== undefined && !this.getMeta('sync_checkpoint')) {
        this.setMeta('sync_checkpoint', JSON.stringify(input.syncCheckpoint));
      }
      this.setMeta('legacy_v4_migrated', '1');
      if (input.cleanupPending) {
        this.setMeta('legacy_v4_cleanup_pending', '1');
      }
    });
  }

  deleteRecord(id: string): void {
    this.transaction(() => {
      this.requireDb().prepare('DELETE FROM records WHERE id = ?').run(id);
    });
  }

  /**
   * Flushes WAL frames into the main database file and truncates `-wal`.
   * When `requireComplete` is true (e.g., before QueueStorage.migrate or snapshot export),
   * fails closed if SQLite reports a busy or incomplete checkpoint.
   */
  checkpointWal(requireComplete = false): { readonly busy: number; readonly log: number; readonly checkpointed: number } {
    const row = this.requireDb()
      .prepare('PRAGMA wal_checkpoint(TRUNCATE)')
      .get() as { busy: number; log: number; checkpointed: number } | undefined;
    const result = {
      busy: Number(row?.busy ?? 1),
      log: Number(row?.log ?? -1),
      checkpointed: Number(row?.checkpointed ?? -1),
    };
    if (requireComplete && (result.busy !== 0 || result.log < 0 || result.checkpointed !== result.log)) {
      throw new Error(`Queue WAL checkpoint did not complete cleanly (busy=${result.busy}, log=${result.log}, checkpointed=${result.checkpointed})`);
    }
    return result;
  }

  checkpointAndClose(requireComplete = true): void {
    if (!this.db) return;
    let checkpointError: unknown;
    try {
      this.checkpointWal(requireComplete);
    } catch (error) {
      checkpointError = error;
    }
    try {
      this.close();
    } catch (closeError) {
      if (!checkpointError) throw closeError;
    }
    if (checkpointError) throw checkpointError;
  }

  close(): void {
    if (!this.db) return;
    const active = this.db;
    this.db = undefined;
    active.close();
  }

  closeQuietly(): void {
    if (!this.db) return;
    const active = this.db;
    this.db = undefined;
    try { active.close(); } catch { /* preserve primary error */ }
  }
}
