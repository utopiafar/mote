import { DatabaseSync } from 'node:sqlite';
import { chmod, lstat, open } from 'node:fs/promises';
import type { CapturePipelineCheckpoint } from './capture-stages';
import type { QueueRecord } from './queue';

export const QUEUE_DB_FILENAME = 'queue.sqlite';
export const QUEUE_DB_SCHEMA_VERSION = 1;

export interface SyncCheckpointData {
  readonly lastUploadAt?: string;
  readonly nextRetryAt?: string;
  readonly archiveAcknowledgment?: { readonly at: string; readonly origin: string };
}

interface RecordRow {
  readonly id: string;
  readonly seq: number;
  readonly record_json: string;
  readonly record_bytes: number;
}

const SCHEMA_SQL = `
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
const REQUIRED_INDEXES = [
  'idx_records_pending',
  'idx_records_source_time',
  'idx_records_captured_at',
  'idx_records_blob_hash',
  'idx_records_sync_error',
] as const;

function assertValidSchemaStructure(db: DatabaseSync): void {
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
    .all() as { name: string }[];
  const tableNames = new Set(tables.map(t => t.name));
  if (!tableNames.has('queue_meta')) {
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
  parseStrictSchemaVersion(versionRow.value);

  if (!tableNames.has('records')) {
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
  const indexes = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'records'").all() as { name: string }[]).map(
      idx => idx.name,
    ),
  );
  for (const required of REQUIRED_INDEXES) {
    if (!indexes.has(required)) {
      throw new Error(`Unsupported queue database schema: missing index ${required}`);
    }
  }
}

/**
 * Validates an existing queue SQLite database in read-only mode BEFORE opening
 * read-write or running any DDL/PRAGMA mutations, guaranteeing fail-closed
 * byte-unchanged rejection on unsupported, foreign, or malformed databases.
 */
function inspectExistingSchemaReadOnly(path: string): { isBrandNew: boolean } {
  const probe = new DatabaseSync(path, { readOnly: true });
  try {
    const tables = probe
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
      .all() as { name: string }[];
    if (tables.length === 0) return { isBrandNew: true };
    assertValidSchemaStructure(probe);
    return { isBrandNew: false };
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
    const instance = new QueueDb(path, db);
    try {
      db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
      // Restrict any WAL/SHM sidecars created when entering WAL mode; propagate non-ENOENT failures.
      await instance.restrictPermissions();

      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .all() as { name: string }[];
      if (tables.length === 0) {
        // Atomic schema bootstrap: DDL + schema_version commit together so a mid-init
        // crash or disk-full error never leaves a half-initialized self-rejecting DB.
        instance.transaction(() => {
          db.exec(SCHEMA_SQL);
          db.prepare("INSERT INTO queue_meta(key, value) VALUES('schema_version', ?)").run(String(QUEUE_DB_SCHEMA_VERSION));
        });
      } else {
        assertValidSchemaStructure(db);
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
