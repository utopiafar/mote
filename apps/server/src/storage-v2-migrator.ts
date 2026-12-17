import { createHash } from 'node:crypto';
import { chmodSync, existsSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';
import type { CaptureInput } from '@mote/shared';
import { captureToIngestEnvelope, extractTranscriptText, mapFileArtifactKindToOutputKind } from './ingest-adapters.js';
import { IngestPipeline } from './ingest-pipeline.js';
import { installCodingConversationSchema, migrateLegacyCodingSessions } from './coding-conversation.js';
import {
  ALLOWED_ITEM_OUTPUT_KINDS,
  V2_SCHEMA_VERSION,
  installV2StorageSchema,
  type ItemOutputKind,
} from './unified-storage.js';

export interface V2MigrationCounts {
  readonly assets: number;
  readonly sources: number;
  readonly items: number;
  readonly shadowedDuplicates: number;
  readonly skippedSupersededCaptures: number;
  readonly migratedConversationsFromItems: number;
  readonly itemOutputs: number;
  readonly skippedNonOutputArtifacts: number;
  readonly itemChunks: number;
  readonly memories: number;
  readonly conversations: number;
  readonly assistantCards: number;
  readonly assistantCommitments: number;
  readonly pluginKv: number;
  readonly pluginCenter: number;
  readonly devices: number;
  readonly changes: number;
  readonly hotwordEntries: number;
  readonly hotwordAliases: number;
  readonly voiceprints: number;
  readonly connections: number;
  readonly runtimeState: number;
  readonly evidenceLinks: number;
}

export interface V2MigrationReport {
  readonly status: 'migrated' | 'already_v2' | 'dry_run';
  readonly dbPath: string;
  readonly backupPath: string | null;
  readonly backupSha256: string | null;
  readonly assetHashDigest: string;
  readonly tableCount: number;
  readonly triggerCount: number;
  readonly counts: V2MigrationCounts;
}

export interface V2MigrationOptions {
  readonly dbFile?: string;
  readonly backupFile?: string;
  readonly now?: () => string;
  readonly dryRun?: boolean;
  readonly overwriteBackup?: boolean;
}

const ALLOWED_OUTPUT_SET = new Set<string>(ALLOWED_ITEM_OUTPUT_KINDS);

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function tableColumns(db: DatabaseSync, name: string): Set<string> {
  if (!hasTable(db, name)) return new Set();
  const rows = db.prepare(`PRAGMA table_info(${name})`).all() as Array<{ name: string }>;
  return new Set(rows.map(r => r.name));
}

function countRows(db: DatabaseSync, table: string): number {
  if (!hasTable(db, table)) return 0;
  return Number((db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
}

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function digestAssetHashes(db: DatabaseSync): string {
  if (!hasTable(db, 'assets')) return createHash('sha256').update('').digest('hex');
  const h = createHash('sha256');
  const rows = db.prepare('SELECT hash FROM assets ORDER BY hash ASC').all() as Array<{ hash: string }>;
  for (const r of rows) h.update(String(r.hash)).update('\n');
  return h.digest('hex');
}

function parseJsonSafe<T>(raw: unknown, fallback: T): T {
  if (typeof raw !== 'string' || !raw) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function assertServerStopped(dataDir: string): void {
  const pidPath = join(dataDir, 'server.pid');
  if (!existsSync(pidPath)) return;
  const pid = Number(readFileSync(pidPath, 'utf8').trim());
  if (!Number.isSafeInteger(pid) || pid < 1) {
    throw new Error(`Invalid server.pid at ${pidPath}; inspect it before migrating`);
  }
  try {
    process.kill(pid, 0);
    throw new Error(`Central server (pid ${pid}) is still running; stop it before migrating to v2`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
  }
}

export function isPristineV2Database(db: DatabaseSync): boolean {
  if (!hasTable(db, 'schema_meta')) return false;
  const row = db.prepare("SELECT value FROM schema_meta WHERE key='schema_version'").get() as { value?: string } | undefined;
  return row?.value === String(V2_SCHEMA_VERSION) && !hasTable(db, 'captures');
}

export function detectSchemaVersion(db: DatabaseSync): number {
  return isPristineV2Database(db) ? V2_SCHEMA_VERSION : 1;
}

function emptyCounts(): V2MigrationCounts {
  return {
    assets: 0,
    sources: 0,
    items: 0,
    shadowedDuplicates: 0,
    skippedSupersededCaptures: 0,
    migratedConversationsFromItems: 0,
    itemOutputs: 0,
    skippedNonOutputArtifacts: 0,
    itemChunks: 0,
    memories: 0,
    conversations: 0,
    assistantCards: 0,
    assistantCommitments: 0,
    pluginKv: 0,
    pluginCenter: 0,
    devices: 0,
    changes: 0,
    hotwordEntries: 0,
    hotwordAliases: 0,
    voiceprints: 0,
    connections: 0,
    runtimeState: 0,
    evidenceLinks: 0,
  };
}

function removeIfExists(path: string): void {
  if (existsSync(path)) rmSync(path, { force: true });
}

function inspectSchemaLimits(db: DatabaseSync): { tableCount: number; triggerCount: number } {
  const tableCount = Number(
    (
      db
        .prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        .get() as { n: number }
    ).n,
  );
  const triggerCount = Number(
    (db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='trigger'").get() as { n: number }).n,
  );
  return { tableCount, triggerCount };
}

/** Idempotent one-shot v1 → v2 clean vault migrator.
 * 1. Verifies server is stopped and detects whether the DB is already pristine v2.
 * 2. Snapshots the source DB (including WAL) to an immutable `*.pre-v2.bak` backup.
 * 3. Builds a fresh v2 database (`<= 40` tables, 3 FTS5 triggers) at `*.v2.tmp`.
 * 4. Migrates all domain data through `IngestPipeline` (recomputing canonical event time,
 *    cross-source duplicate folding, participants, `item_outputs`, `items_fts`, `evidence_links`).
 * 5. Verifies row counts, asset hash digest, integrity check, and foreign keys before atomic swap. */
export async function migrateVaultV1ToV2(
  rawDataDir: string,
  options: V2MigrationOptions = {},
): Promise<V2MigrationReport> {
  const dataDir = resolve(rawDataDir);
  const dbFile = options.dbFile ?? 'mote.sqlite';
  const dbPath = join(dataDir, dbFile);
  if (!existsSync(dbPath)) {
    throw new Error(`Database file not found: ${dbPath}`);
  }
  assertServerStopped(dataDir);

  const now = options.now ?? (() => new Date().toISOString());
  const dryRun = Boolean(options.dryRun);
  const backupFile = options.backupFile ?? `${dbFile}.pre-v2.bak`;
  const backupPath = join(dataDir, backupFile);

  // Inspect version first.
  const probe = new DatabaseSync(dbPath, { readOnly: true });
  try {
    if (detectSchemaVersion(probe) >= V2_SCHEMA_VERSION) {
      const { tableCount, triggerCount } = inspectSchemaLimits(probe);
      return {
        status: 'already_v2',
        dbPath,
        backupPath: existsSync(backupPath) ? backupPath : null,
        backupSha256: existsSync(backupPath) ? sha256File(backupPath) : null,
        assetHashDigest: digestAssetHashes(probe),
        tableCount,
        triggerCount,
        counts: {
          ...emptyCounts(),
          assets: countRows(probe, 'assets'),
          sources: countRows(probe, 'sources'),
          items: countRows(probe, 'items'),
          itemOutputs: countRows(probe, 'item_outputs'),
          itemChunks: countRows(probe, 'item_chunks'),
          memories: countRows(probe, 'memories'),
          conversations: countRows(probe, 'conversations'),
          assistantCards: countRows(probe, 'assistant_cards'),
          assistantCommitments: countRows(probe, 'assistant_commitments'),
          pluginKv: countRows(probe, 'plugin_kv'),
          pluginCenter: countRows(probe, 'plugin_center'),
          devices: countRows(probe, 'devices'),
          changes: countRows(probe, 'changes'),
          hotwordEntries: countRows(probe, 'hotword_entries'),
          hotwordAliases: countRows(probe, 'hotword_aliases'),
          voiceprints: countRows(probe, 'voiceprints'),
          connections: countRows(probe, 'connections'),
          runtimeState: countRows(probe, 'runtime_state'),
          evidenceLinks: countRows(probe, 'evidence_links'),
        },
      };
    }
  } finally {
    probe.close();
  }

  const src = new DatabaseSync(dbPath, { readOnly: true });
  const tmpPath = join(dataDir, `${dbFile}.v2.tmp`);
  let createdBackup = false;
  let backupSha: string | null = null;
  let dst: DatabaseSync | undefined;

  try {
    // Preserve an existing immutable backup if re-running after a partial failure.
    if (!dryRun) {
      if (existsSync(backupPath) && options.overwriteBackup) {
        rmSync(backupPath, { force: true });
      }
      if (!existsSync(backupPath)) {
        const bakTmp = `${backupPath}.tmp`;
        removeIfExists(bakTmp);
        await backup(src, bakTmp);
        chmodSync(bakTmp, 0o600);
        renameSync(bakTmp, backupPath);
        createdBackup = true;
      }
      if (!existsSync(backupPath) || statSync(backupPath).size === 0) {
        throw new Error(`Failed to verify pre-v2 backup at ${backupPath}`);
      }
      backupSha = sha256File(backupPath);
    }

    removeIfExists(tmpPath);
    removeIfExists(`${tmpPath}-wal`);
    removeIfExists(`${tmpPath}-shm`);
    dst = new DatabaseSync(tmpPath);
    installV2StorageSchema(dst);

    // Disable FK enforcement during bulk unordered inserts; verified via PRAGMA foreign_key_check at end.
    dst.exec('PRAGMA foreign_keys=OFF; PRAGMA synchronous=NORMAL;');

    const pipeline = new IngestPipeline(dst, { skipOverlay: true, now });
    const ts = now();

    const srcAssetCount = countRows(src, 'assets');
    const srcAssetDigest = digestAssetHashes(src);
    let assetsCopied = 0;
    if (hasTable(src, 'assets')) {
      const cols = tableColumns(src, 'assets');
      const ins = dst.prepare(
        'INSERT OR REPLACE INTO assets(hash,bytes,parts,format,mime,metadata_json,created_at) VALUES(?,?,?,?,?,?,?)',
      );
      dst.exec('BEGIN IMMEDIATE');
      try {
        for (const row of src.prepare('SELECT * FROM assets').iterate() as Iterable<Record<string, unknown>>) {
          ins.run(
            String(row.hash),
            Number(row.bytes ?? 0),
            Number(row.parts ?? 1),
            String(row.format ?? 'chunks'),
            String(row.mime ?? 'application/octet-stream'),
            cols.has('metadata_json') ? String(row.metadata_json ?? '{}') : '{}',
            cols.has('created_at') ? String(row.created_at ?? ts) : ts,
          );
          assetsCopied++;
        }
        dst.exec('COMMIT');
      } catch (error) {
        if (dst.isTransaction) dst.exec('ROLLBACK');
        throw error;
      }
    }

    // 2. Sources (source_connections + any overlay sources)
    const sourceKinds = new Map<string, string>();
    const insSource = dst.prepare(`
      INSERT OR REPLACE INTO sources(id,kind,name,device_id,platform,enabled,excluded,owner_account_json,config_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
    `);
    const excludedFromAuth = new Set<string>();
    for (const tbl of ['runtime_state', 'settings']) {
      if (!hasTable(src, tbl)) continue;
      const authRow = src
        .prepare(`SELECT value FROM ${tbl} WHERE key='background-model-authorization'`)
        .get() as { value?: string } | undefined;
      const parsed = parseJsonSafe<{ excludedSourceIds?: unknown }>(authRow?.value, {});
      if (Array.isArray(parsed.excludedSourceIds)) {
        for (const id of parsed.excludedSourceIds) if (typeof id === 'string' && id) excludedFromAuth.add(id);
      }
    }

    dst.exec('BEGIN IMMEDIATE');
    try {
      if (hasTable(src, 'source_connections')) {
        for (const row of src.prepare('SELECT id,json FROM source_connections').iterate() as Iterable<{ id: string; json: string }>) {
          const parsed = parseJsonSafe<Record<string, unknown>>(row.json, {});
          const id = String(row.id);
          const kind = String(parsed.kind ?? 'custom');
          sourceKinds.set(id, kind);
          const ownerAccount = parsed.ownerAccount && typeof parsed.ownerAccount === 'object'
            ? JSON.stringify(parsed.ownerAccount)
            : null;
          insSource.run(
            id,
            kind,
            String(parsed.name ?? id),
            typeof parsed.deviceId === 'string' ? parsed.deviceId : null,
            String(parsed.platform ?? 'import'),
            parsed.enabled === false ? 0 : 1,
            excludedFromAuth.has(id) ? 1 : 0,
            ownerAccount,
            row.json || '{}',
            String(parsed.createdAt ?? ts),
            String(parsed.updatedAt ?? ts),
          );
        }
      }
      if (hasTable(src, 'sources')) {
        for (const row of src.prepare('SELECT * FROM sources').iterate() as Iterable<Record<string, unknown>>) {
          const id = String(row.id);
          if (sourceKinds.has(id)) continue;
          const kind = String(row.kind ?? 'custom');
          sourceKinds.set(id, kind);
          insSource.run(
            id,
            kind,
            String(row.name ?? id),
            row.device_id != null ? String(row.device_id) : null,
            String(row.platform ?? 'import'),
            Number(row.enabled ?? 1),
            Number(row.excluded ?? 0) === 1 || excludedFromAuth.has(id) ? 1 : 0,
            row.owner_account_json != null ? String(row.owner_account_json) : null,
            String(row.config_json ?? '{}'),
            String(row.created_at ?? ts),
            String(row.updated_at ?? ts),
          );
        }
      }
      dst.exec('COMMIT');
    } catch (error) {
      if (dst.isTransaction) dst.exec('ROLLBACK');
      throw error;
    }

    // 3. Captures -> items (via IngestPipeline for canonical time, dedup, participants, FTS)
    let skippedSupersededCaptures = 0;
    let shadowedDuplicates = 0;
    const migratedItemIds = new Set<string>();
    const hasFileVersions = hasTable(src, 'file_versions');
    const hasSourceVersions = hasTable(src, 'source_versions');
    const hasSourceHeads = hasTable(src, 'source_heads');
    const hasFileHeads = hasTable(src, 'file_heads');

    if (hasTable(src, 'captures')) {
      const currentHeadIds = new Set<string>();
      const deletedHeadIds = new Set<string>();
      if (hasSourceHeads) {
        for (const r of src.prepare('SELECT capture_id,deleted FROM source_heads').iterate() as Iterable<{ capture_id: string; deleted: number }>) {
          currentHeadIds.add(String(r.capture_id));
          if (Number(r.deleted)) deletedHeadIds.add(String(r.capture_id));
        }
      } else if (hasTable(src, 'connector_sync_state')) {
        for (const r of src.prepare("SELECT content_text AS capture_id,current FROM connector_sync_state WHERE kind='source_head'").iterate() as Iterable<{ capture_id: string; current: number }>) {
          currentHeadIds.add(String(r.capture_id));
          if (!Number(r.current)) deletedHeadIds.add(String(r.capture_id));
        }
      }
      if (hasFileHeads) {
        for (const r of src.prepare('SELECT capture_id FROM file_heads').iterate() as Iterable<{ capture_id: string }>) {
          currentHeadIds.add(String(r.capture_id));
        }
      } else if (hasTable(src, 'file_control_state')) {
        for (const r of src.prepare("SELECT item_id AS capture_id FROM file_control_state WHERE kind='file_head'").iterate() as Iterable<{ capture_id: string }>) {
          currentHeadIds.add(String(r.capture_id));
        }
      }
      const versionedIds = new Set<string>();
      if (hasSourceVersions) {
        for (const r of src.prepare('SELECT capture_id FROM source_versions').iterate() as Iterable<{ capture_id: string }>) {
          versionedIds.add(String(r.capture_id));
        }
      } else if (hasTable(src, 'connector_sync_state')) {
        for (const r of src.prepare("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_version'").iterate() as Iterable<{ capture_id: string }>) {
          versionedIds.add(String(r.capture_id));
        }
      }
      const fileHashes = new Map<string, string>();
      if (hasFileVersions) {
        for (const r of src.prepare('SELECT capture_id,object_hash FROM file_versions WHERE object_hash IS NOT NULL').iterate() as Iterable<{ capture_id: string; object_hash: string }>) {
          fileHashes.set(String(r.capture_id), String(r.object_hash));
        }
      } else if (hasTable(src, 'file_control_state')) {
        for (const r of src.prepare("SELECT item_id AS capture_id,content_text AS object_hash FROM file_control_state WHERE kind='file_version' AND content_text!=''").iterate() as Iterable<{ capture_id: string; object_hash: string }>) {
          fileHashes.set(String(r.capture_id), String(r.object_hash));
        }
      }

      const captureRows = src
        .prepare('SELECT id,blob_hash,mime,summary,json FROM captures ORDER BY captured_at ASC, id ASC')
        .all() as Array<{ id: string; blob_hash: string | null; mime: string | null; summary: string | null; json: string }>;

      dst.exec('BEGIN IMMEDIATE');
      try {
        for (const row of captureRows) {
          if (versionedIds.has(row.id) && !currentHeadIds.has(row.id)) {
            skippedSupersededCaptures++;
            continue;
          }
          const parsed = parseJsonSafe<CaptureInput | null>(row.json, null);
          if (!parsed || typeof parsed.capturedAt !== 'string') {
            skippedSupersededCaptures++;
            continue;
          }
          const hash = fileHashes.get(row.id) ?? row.blob_hash ?? null;
          const env = captureToIngestEnvelope(parsed, row.id, hash);
          const sourceKind = env.sourceId && sourceKinds.has(env.sourceId) ? sourceKinds.get(env.sourceId)! : env.sourceKind;
          const isDeleted = Boolean(env.deleted || deletedHeadIds.has(row.id));
          const res = pipeline.ingest({
            ...env,
            sourceKind: sourceKind.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '') || env.sourceKind,
            deleted: isDeleted,
          });
          if (row.summary) {
            dst.prepare('UPDATE items SET summary=? WHERE id=?').run(row.summary, res.id);
          }
          if (res.shadowed) shadowedDuplicates++;
          migratedItemIds.add(res.id);
        }
        dst.exec('COMMIT');
      } catch (error) {
        if (dst.isTransaction) dst.exec('ROLLBACK');
        throw error;
      }
    }

    // 3b. Extra v1 `items` rows (e.g. coding sessions stored directly in `items` with modality='conversation')
    let migratedConversationsFromItems = 0;
    if (hasTable(src, 'items')) {
      const cols = tableColumns(src, 'items');
      const whereClause = cols.has('modality')
        ? "WHERE modality='conversation' OR external_id LIKE 'coding-session:%'"
        : "WHERE external_id LIKE 'coding-session:%'";
      const insItem = dst.prepare(`
        INSERT OR IGNORE INTO items(
          id,kind,modality,source_id,source_kind,external_id,revision,
          canonical_item_id,semantic_fingerprint,device_id,device_name,platform,
          observed_at,modified_at,occurred_at,occurred_end,time_basis,time_precision,time_source,
          participants_json,owner_role,title,body_text,content_text,summary,uri,mime,asset_hash,
          payload_json,provider_meta_json,metadata_json,index_status,privacy_excluded,created_at,updated_at,deleted_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `);
      dst.exec('BEGIN IMMEDIATE');
      try {
        for (const r of src.prepare(`SELECT * FROM items ${whereClause}`).iterate() as Iterable<Record<string, unknown>>) {
          const id = String(r.id);
          if (migratedItemIds.has(id)) continue;
          const sourceId = String(r.source_id ?? 'coding');
          const externalId = String(r.external_id ?? id);
          const occurredAt = String(r.occurred_at ?? ts);
          const body = String(r.body_text ?? '');
          const content = cols.has('content_text') && r.content_text ? String(r.content_text) : body;
          const res = insItem.run(
            id,
            String(r.kind ?? 'coding-agent'),
            'conversation',
            sourceId,
            cols.has('source_kind') && r.source_kind ? String(r.source_kind) : sourceKinds.get(sourceId) ?? 'coding-agent',
            externalId,
            String(r.revision ?? '1'),
            null,
            null,
            String(r.device_id ?? ''),
            cols.has('device_name') ? String(r.device_name ?? '') : '',
            cols.has('platform') ? String(r.platform ?? 'import') : 'import',
            cols.has('observed_at') && r.observed_at ? String(r.observed_at) : occurredAt,
            null,
            occurredAt,
            null,
            cols.has('time_basis') && r.time_basis ? String(r.time_basis) : 'recorded',
            'instant',
            cols.has('time_source') && r.time_source ? String(r.time_source) : 'migrated',
            cols.has('participants_json') && r.participants_json ? String(r.participants_json) : '[]',
            cols.has('owner_role') && r.owner_role ? String(r.owner_role) : 'participant',
            String(r.title ?? ''),
            body,
            content,
            null,
            null,
            null,
            null,
            cols.has('payload_json') && r.payload_json ? String(r.payload_json) : '{}',
            cols.has('provider_meta_json') && r.provider_meta_json ? String(r.provider_meta_json) : '{}',
            String(r.metadata_json ?? '{}'),
            'ready',
            cols.has('privacy_excluded') ? Number(r.privacy_excluded ?? 0) : 0,
            String(r.created_at ?? ts),
            String(r.updated_at ?? ts),
            r.deleted_at != null ? String(r.deleted_at) : null,
          );
          if (res.changes) {
            migratedConversationsFromItems++;
            migratedItemIds.add(id);
          }
        }
        dst.exec('COMMIT');
      } catch (error) {
        if (dst.isTransaction) dst.exec('ROLLBACK');
        throw error;
      }

      if (migratedConversationsFromItems > 0) {
        const hasEventsTable = hasTable(src, 'coding_session_events');
        const hasRevsTable = hasTable(src, 'coding_session_revisions');
        if (hasEventsTable || hasRevsTable) {
          installCodingConversationSchema(dst);
          dst.exec('BEGIN IMMEDIATE');
          try {
            if (hasEventsTable) {
              const insEv = dst.prepare(
                `INSERT OR IGNORE INTO coding_session_events(
                  source_id,external_id,group_key,revision,observed_at,deleted,is_conversation,has_relations,item_json
                ) VALUES(?,?,?,?,?,?,?,?,?)`,
              );
              for (const ev of src.prepare('SELECT * FROM coding_session_events ORDER BY rowid ASC').iterate() as Iterable<Record<string, unknown>>) {
                insEv.run(
                  String(ev.source_id),
                  String(ev.external_id),
                  String(ev.group_key),
                  String(ev.revision),
                  String(ev.observed_at),
                  Number(ev.deleted ?? 0),
                  Number(ev.is_conversation ?? 0),
                  Number(ev.has_relations ?? 0),
                  ev.item_json != null ? String(ev.item_json) : null,
                );
              }
            }
            if (hasRevsTable) {
              const insRev = dst.prepare(
                `INSERT OR IGNORE INTO coding_session_revisions(
                  source_id,external_id,revision,group_key,content_hash,observed_at
                ) VALUES(?,?,?,?,?,?)`,
              );
              for (const rv of src.prepare('SELECT * FROM coding_session_revisions').iterate() as Iterable<Record<string, unknown>>) {
                insRev.run(
                  String(rv.source_id),
                  String(rv.external_id),
                  String(rv.revision),
                  String(rv.group_key),
                  String(rv.content_hash),
                  String(rv.observed_at),
                );
              }
            }
            dst.exec('COMMIT');
          } catch (error) {
            if (dst.isTransaction) dst.exec('ROLLBACK');
            throw error;
          }
        } else {
          // Extract any legacy inline codingSession.{events,revisions} from copied conversation items.
          const hasLegacy = dst
            .prepare(
              "SELECT 1 FROM items WHERE external_id LIKE 'coding-session:%' AND (instr(metadata_json,'\"events\"')>0 OR instr(metadata_json,'\"revisions\"')>0) LIMIT 1",
            )
            .get();
          if (hasLegacy) migrateLegacyCodingSessions(dst);
        }
      }
    }

    // 4. Derived outputs (`file_artifacts` and strictly-allowlisted `item_outputs`)
    let skippedNonOutputArtifacts = 0;
    const seenOutputs = new Set<string>();
    const addOutput = (id: string, itemId: string, kind: ItemOutputKind, revision: string, text: string, metadata: Record<string, unknown>, current: boolean) => {
      if (!migratedItemIds.has(itemId)) return;
      if (seenOutputs.has(id)) return;
      seenOutputs.add(id);
      pipeline.recordOutput({ id, itemId, kind, revision, contentText: text, metadata, current });
    };

    dst.exec('BEGIN IMMEDIATE');
    try {
      if (hasTable(src, 'item_outputs')) {
        for (const r of src.prepare('SELECT * FROM item_outputs').iterate() as Iterable<Record<string, unknown>>) {
          const kind = String(r.kind ?? '');
          if (kind === 'file_artifact') {
            const mapped = mapFileArtifactKindToOutputKind(String(r.revision ?? ''));
            if (!mapped) {
              skippedNonOutputArtifacts++;
              continue;
            }
            const payload = parseJsonSafe<unknown>(r.metadata_json, undefined);
            const text = extractTranscriptText(undefined, payload);
            if (!text) continue;
            addOutput(
              String(r.id),
              String(r.item_id),
              mapped,
              String(r.content_text ?? '1'),
              text,
              { legacyKind: r.revision },
              Number(r.current ?? 1) === 1,
            );
            continue;
          }
          if (!ALLOWED_OUTPUT_SET.has(kind)) {
            skippedNonOutputArtifacts++;
            continue;
          }
          addOutput(
            String(r.id),
            String(r.item_id),
            kind as ItemOutputKind,
            String(r.revision ?? '1'),
            String(r.content_text ?? ''),
            parseJsonSafe<Record<string, unknown>>(r.metadata_json, {}),
            Number(r.current ?? 1) === 1,
          );
        }
      }
      if (hasTable(src, 'file_artifacts')) {
        for (const r of src.prepare('SELECT id,capture_id,kind,config_revision,json,current FROM file_artifacts').iterate() as Iterable<Record<string, unknown>>) {
          const mapped = mapFileArtifactKindToOutputKind(String(r.kind ?? ''));
          if (!mapped) {
            skippedNonOutputArtifacts++;
            continue;
          }
          const payload = parseJsonSafe<unknown>(r.json, undefined);
          const text = extractTranscriptText(undefined, payload);
          if (!text) continue;
          addOutput(
            String(r.id),
            String(r.capture_id),
            mapped,
            String(r.config_revision ?? '1'),
            text,
            { legacyKind: r.kind },
            Number(r.current ?? 1) === 1,
          );
        }
      }
      if (hasTable(src, 'pipeline_work_queue')) {
        skippedNonOutputArtifacts += countRows(src, 'pipeline_work_queue');
      }
      dst.exec('COMMIT');
    } catch (error) {
      if (dst.isTransaction) dst.exec('ROLLBACK');
      throw error;
    }

    // 5. Chunks (`file_chunks` + v1 `item_chunks`)
    const insChunk = dst.prepare(
      'INSERT OR IGNORE INTO item_chunks(id,item_id,seq,start_offset,end_offset,text,metadata_json,created_at) VALUES(?,?,?,?,?,?,?,?)',
    );
    dst.exec('BEGIN IMMEDIATE');
    try {
      if (hasTable(src, 'file_chunks')) {
        for (const r of src.prepare('SELECT id,capture_id,ordinal,start_ms,end_ms,text,metadata FROM file_chunks').iterate() as Iterable<Record<string, unknown>>) {
          const itemId = String(r.capture_id);
          if (!migratedItemIds.has(itemId)) continue;
          insChunk.run(
            String(r.id),
            itemId,
            Number(r.ordinal ?? 0),
            r.start_ms != null ? Math.round(Number(r.start_ms)) : null,
            r.end_ms != null ? Math.round(Number(r.end_ms)) : null,
            String(r.text ?? ''),
            String(r.metadata ?? '{}'),
            ts,
          );
        }
      }
      if (hasTable(src, 'item_chunks')) {
        for (const r of src.prepare('SELECT id,item_id,seq,start_offset,end_offset,text,metadata_json,created_at FROM item_chunks').iterate() as Iterable<Record<string, unknown>>) {
          const itemId = String(r.item_id);
          if (!migratedItemIds.has(itemId)) continue;
          insChunk.run(
            String(r.id),
            itemId,
            Number(r.seq ?? 0),
            r.start_offset != null ? Number(r.start_offset) : null,
            r.end_offset != null ? Number(r.end_offset) : null,
            String(r.text ?? ''),
            String(r.metadata_json ?? '{}'),
            String(r.created_at ?? ts),
          );
        }
      }
      dst.exec('COMMIT');
    } catch (error) {
      if (dst.isTransaction) dst.exec('ROLLBACK');
      throw error;
    }

    // 6. Memories
    const srcMemoryCount = countRows(src, 'memories');
    if (hasTable(src, 'memories')) {
      const cols = tableColumns(src, 'memories');
      const ins = dst.prepare(`
        INSERT OR REPLACE INTO memories(id,domain,kind,status,title,statement,event_time_start,event_time_end,event_time_basis,sort_at,json,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)
      `);
      dst.exec('BEGIN IMMEDIATE');
      try {
        for (const r of src.prepare('SELECT * FROM memories').iterate() as Iterable<Record<string, unknown>>) {
          const parsed = parseJsonSafe<Record<string, unknown>>(r.json, {});
          const eventTime = parsed.eventTime as { start?: string; end?: string } | undefined;
          const start = (cols.has('event_start') && r.event_start ? String(r.event_start) : null)
            ?? (cols.has('event_time_start') && r.event_time_start ? String(r.event_time_start) : null)
            ?? (typeof eventTime?.start === 'string' ? eventTime.start : null);
          const end = (cols.has('event_end') && r.event_end ? String(r.event_end) : null)
            ?? (cols.has('event_time_end') && r.event_time_end ? String(r.event_time_end) : null)
            ?? (typeof eventTime?.end === 'string' ? eventTime.end : null);
          ins.run(
            String(r.id),
            String(parsed.domain ?? r.domain ?? 'personal'),
            String(parsed.kind ?? r.kind ?? 'fact'),
            String(parsed.status ?? r.status ?? 'active'),
            String(parsed.title ?? r.title ?? ''),
            String(parsed.statement ?? r.statement ?? ''),
            start,
            end,
            String(r.event_time_basis ?? 'occurred'),
            Number(r.sort_at ?? 0),
            String(r.json ?? '{}'),
            String(r.created_at ?? ts),
            String(parsed.updatedAt ?? r.updated_at ?? r.created_at ?? ts),
          );
        }
        dst.exec('COMMIT');
      } catch (error) {
        if (dst.isTransaction) dst.exec('ROLLBACK');
        throw error;
      }
    }

    // 7. Conversations
    const srcConversationCount = countRows(src, 'conversations');
    if (hasTable(src, 'conversations')) {
      const ins = dst.prepare('INSERT OR REPLACE INTO conversations(id,title,json,created_at,updated_at) VALUES(?,?,?,?,?)');
      dst.exec('BEGIN IMMEDIATE');
      try {
        for (const r of src.prepare('SELECT id,title,json,created_at,updated_at FROM conversations').iterate() as Iterable<Record<string, unknown>>) {
          ins.run(String(r.id), String(r.title ?? ''), String(r.json ?? '{}'), String(r.created_at ?? ts), String(r.updated_at ?? ts));
        }
        dst.exec('COMMIT');
      } catch (error) {
        if (dst.isTransaction) dst.exec('ROLLBACK');
        throw error;
      }
    }

    // 8. Assistant cards
    if (hasTable(src, 'assistant_cards')) {
      const cols = tableColumns(src, 'assistant_cards');
      const versions = new Map<string, Record<string, unknown>>();
      if (hasTable(src, 'assistant_card_versions')) {
        for (const v of src.prepare('SELECT card_id,version,state,stale,private_json,created_at FROM assistant_card_versions ORDER BY seq ASC').iterate() as Iterable<Record<string, unknown>>) {
          versions.set(`${v.card_id}:${v.version}`, v);
        }
      }
      const ins = dst.prepare('INSERT OR REPLACE INTO assistant_cards(id,kind,status,json,created_at,updated_at) VALUES(?,?,?,?,?,?)');
      dst.exec('BEGIN IMMEDIATE');
      try {
        for (const r of src.prepare('SELECT * FROM assistant_cards').iterate() as Iterable<Record<string, unknown>>) {
          const curVer = cols.has('current_version') ? versions.get(`${r.id}:${r.current_version}`) : undefined;
          const payload = cols.has('json') && r.json
            ? String(r.json)
            : JSON.stringify({ ...r, currentVersionData: curVer ?? null });
          ins.run(
            String(r.id),
            String(r.kind ?? ''),
            String(r.state ?? r.status ?? 'open'),
            payload,
            String(r.created_at ?? ts),
            String(r.updated_at ?? ts),
          );
        }
        dst.exec('COMMIT');
      } catch (error) {
        if (dst.isTransaction) dst.exec('ROLLBACK');
        throw error;
      }
    }

    // 9. Assistant commitments
    if (hasTable(src, 'assistant_commitments')) {
      const cols = tableColumns(src, 'assistant_commitments');
      const ins = dst.prepare('INSERT OR REPLACE INTO assistant_commitments(id,status,json,created_at,updated_at) VALUES(?,?,?,?,?)');
      dst.exec('BEGIN IMMEDIATE');
      try {
        for (const r of src.prepare('SELECT * FROM assistant_commitments').iterate() as Iterable<Record<string, unknown>>) {
          ins.run(
            String(r.id),
            String(r.status ?? 'open'),
            cols.has('json') && r.json ? String(r.json) : JSON.stringify(r),
            String(r.created_at ?? ts),
            String(r.updated_at ?? ts),
          );
        }
        dst.exec('COMMIT');
      } catch (error) {
        if (dst.isTransaction) dst.exec('ROLLBACK');
        throw error;
      }
    }

    // 10. plugin_kv & plugin_center
    const srcPluginKvCount = countRows(src, 'plugin_kv');
    if (hasTable(src, 'plugin_kv')) {
      const cols = tableColumns(src, 'plugin_kv');
      const ins = dst.prepare('INSERT OR REPLACE INTO plugin_kv(plugin_id,namespace,key,value_json,updated_at) VALUES(?,?,?,?,?)');
      dst.exec('BEGIN IMMEDIATE');
      try {
        for (const r of src.prepare('SELECT * FROM plugin_kv').iterate() as Iterable<Record<string, unknown>>) {
          ins.run(String(r.plugin_id), cols.has('namespace') && r.namespace ? String(r.namespace) : 'default', String(r.key), String(r.value_json ?? 'null'), String(r.updated_at ?? ts));
        }
        dst.exec('COMMIT');
      } catch (error) {
        if (dst.isTransaction) dst.exec('ROLLBACK');
        throw error;
      }
    }
    if (hasTable(src, 'plugin_center')) {
      const cols = tableColumns(src, 'plugin_center');
      const ins = dst.prepare('INSERT OR REPLACE INTO plugin_center(key,value_json,updated_at) VALUES(?,?,?)');
      dst.exec('BEGIN IMMEDIATE');
      try {
        for (const r of src.prepare('SELECT * FROM plugin_center').iterate() as Iterable<Record<string, unknown>>) {
          const key = String(r.key ?? r.id ?? '');
          if (!key) continue;
          ins.run(
            key,
            cols.has('value_json') ? String(r.value_json ?? '{}') : String(r.json ?? JSON.stringify(r)),
            String(r.updated_at ?? ts),
          );
        }
        dst.exec('COMMIT');
      } catch (error) {
        if (dst.isTransaction) dst.exec('ROLLBACK');
        throw error;
      }
    }

    // 11. devices, changes, hotwords, voiceprints, connections
    dst.exec('BEGIN IMMEDIATE');
    try {
      if (hasTable(src, 'devices')) {
        const ins = dst.prepare('INSERT OR REPLACE INTO devices(id,name,platform,json,updated_at) VALUES(?,?,?,?,?)');
        for (const r of src.prepare('SELECT * FROM devices').iterate() as Iterable<Record<string, unknown>>) {
          const p = parseJsonSafe<Record<string, unknown>>(r.json, {});
          ins.run(String(r.id), String(p.name ?? r.name ?? ''), String(p.platform ?? r.platform ?? 'other'), String(r.json ?? '{}'), String(p.lastSeenAt ?? r.updated_at ?? ts));
        }
      }
      if (hasTable(src, 'changes')) {
        const cols = tableColumns(src, 'changes');
        const ins = dst.prepare('INSERT INTO changes(entity_type,entity_id,op,at) VALUES(?,?,?,?)');
        const order = cols.has('seq') ? 'ORDER BY seq ASC' : '';
        for (const r of src.prepare(`SELECT * FROM changes ${order}`).iterate() as Iterable<Record<string, unknown>>) {
          ins.run(String(r.entity_type ?? 'item'), String(r.entity_id ?? r.id ?? ''), String(r.op ?? r.operation ?? 'update'), String(r.at ?? r.changed_at ?? ts));
        }
      }
      if (hasTable(src, 'hotword_entries')) {
        const cols = tableColumns(src, 'hotword_entries');
        const ins = dst.prepare('INSERT OR REPLACE INTO hotword_entries(id,term,json,updated_at) VALUES(?,?,?,?)');
        for (const r of src.prepare('SELECT * FROM hotword_entries').iterate() as Iterable<Record<string, unknown>>) {
          ins.run(String(r.id), String(r.term ?? ''), cols.has('json') && r.json ? String(r.json) : JSON.stringify(r), String(r.updated_at ?? ts));
        }
      }
      if (hasTable(src, 'hotword_aliases')) {
        const ins = dst.prepare('INSERT OR IGNORE INTO hotword_aliases(alias,entry_id) VALUES(?,?)');
        for (const r of src.prepare('SELECT alias,entry_id FROM hotword_aliases').iterate() as Iterable<Record<string, unknown>>) {
          ins.run(String(r.alias), String(r.entry_id));
        }
      }
      if (hasTable(src, 'voiceprints')) {
        const cols = tableColumns(src, 'voiceprints');
        const ins = dst.prepare('INSERT OR REPLACE INTO voiceprints(id,label,is_owner,json,updated_at) VALUES(?,?,?,?,?)');
        for (const r of src.prepare('SELECT * FROM voiceprints').iterate() as Iterable<Record<string, unknown>>) {
          ins.run(String(r.id), String(r.label ?? r.name ?? ''), Number(r.is_owner ?? 0), cols.has('json') && r.json ? String(r.json) : JSON.stringify(r), String(r.updated_at ?? ts));
        }
      }
      if (hasTable(src, 'connections')) {
        const cols = tableColumns(src, 'connections');
        const ins = dst.prepare('INSERT OR REPLACE INTO connections(id,scope,json,revoked_at,created_at) VALUES(?,?,?,?,?)');
        for (const r of src.prepare('SELECT * FROM connections').iterate() as Iterable<Record<string, unknown>>) {
          ins.run(String(r.id), String(r.scope ?? 'device'), cols.has('json') && r.json ? String(r.json) : JSON.stringify(r), r.revoked_at != null ? String(r.revoked_at) : null, String(r.created_at ?? ts));
        }
      }
      dst.exec('COMMIT');
    } catch (error) {
      if (dst.isTransaction) dst.exec('ROLLBACK');
      throw error;
    }

    // 12. settings -> runtime_state
    const insState = dst.prepare('INSERT OR REPLACE INTO runtime_state(key,value,updated_at) VALUES(?,?,?)');
    dst.exec('BEGIN IMMEDIATE');
    try {
      if (hasTable(src, 'settings')) {
        for (const r of src.prepare('SELECT key,value FROM settings').iterate() as Iterable<{ key: string; value: string }>) {
          insState.run(String(r.key), String(r.value), ts);
        }
      }
      if (hasTable(src, 'runtime_state')) {
        for (const r of src.prepare('SELECT key,value,updated_at FROM runtime_state').iterate() as Iterable<Record<string, unknown>>) {
          insState.run(String(r.key), String(r.value), String(r.updated_at ?? ts));
        }
      }
      dst.exec('COMMIT');
    } catch (error) {
      if (dst.isTransaction) dst.exec('ROLLBACK');
      throw error;
    }

    // 13. Unified evidence_links from all legacy relation tables
    const insLink = dst.prepare(
      'INSERT OR IGNORE INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES(?,?,?,?,?,?,?)',
    );
    const linkSpecs: Array<{ table: string; sql: string; ownerType: string; targetType: string; role: string }> = [
      { table: 'file_evidence_links', sql: 'SELECT parent_id AS o, capture_id AS t FROM file_evidence_links', ownerType: 'item', targetType: 'item', role: 'attachment' },
    ];
    dst.exec('BEGIN IMMEDIATE');
    try {
      for (const spec of linkSpecs) {
        if (!hasTable(src, spec.table)) continue;
        for (const r of src.prepare(spec.sql).iterate() as Iterable<{ o: string; t: string }>) {
          insLink.run(spec.ownerType, String(r.o), spec.targetType, String(r.t), spec.role, '{}', ts);
        }
      }
      if (hasTable(src, 'evidence_links')) {
        for (const r of src.prepare('SELECT owner_type,owner_id,target_type,target_id,role,metadata_json,created_at FROM evidence_links').iterate() as Iterable<Record<string, unknown>>) {
          if (String(r.owner_type) === 'file' && String(r.role) === 'file_evidence') {
            insLink.run('item', String(r.owner_id), 'item', String(r.target_id), 'attachment', '{}', String(r.created_at ?? ts));
          } else {
            insLink.run(String(r.owner_type), String(r.owner_id), String(r.target_type), String(r.target_id), String(r.role ?? 'evidence'), String(r.metadata_json ?? '{}'), String(r.created_at ?? ts));
          }
        }
      }
      dst.exec('COMMIT');
    } catch (error) {
      if (dst.isTransaction) dst.exec('ROLLBACK');
      throw error;
    }

    // 14. Verification before atomic swap
    const { tableCount, triggerCount } = inspectSchemaLimits(dst);
    if (tableCount > 40) throw new Error(`v2 table count ${tableCount} exceeds limit 40`);
    if (triggerCount >= 15) throw new Error(`v2 trigger count ${triggerCount} exceeds limit 14`);

    const dstAssetCount = countRows(dst, 'assets');
    if (dstAssetCount < srcAssetCount || assetsCopied !== srcAssetCount) {
      throw new Error(`Asset count mismatch: src=${srcAssetCount}, copied=${assetsCopied}, dst=${dstAssetCount}`);
    }
    const dstAssetDigest = digestAssetHashes(dst);
    // If all migrated captures only referenced existing assets (no synthetic unbacked hashes), digests must match.
    if (dstAssetCount === srcAssetCount && dstAssetDigest !== srcAssetDigest) {
      throw new Error('Asset SHA-256 hash digest mismatch after migration');
    }

    const dstMemories = countRows(dst, 'memories');
    const dstConversations = countRows(dst, 'conversations');
    const dstPluginKv = countRows(dst, 'plugin_kv');
    if (dstMemories !== srcMemoryCount) throw new Error(`Memory count mismatch: src=${srcMemoryCount}, dst=${dstMemories}`);
    if (dstConversations !== srcConversationCount) throw new Error(`Conversation count mismatch: src=${srcConversationCount}, dst=${dstConversations}`);
    if (dstPluginKv !== srcPluginKvCount) throw new Error(`plugin_kv count mismatch: src=${srcPluginKvCount}, dst=${dstPluginKv}`);

    const integrity = dst.prepare('PRAGMA integrity_check').get() as { integrity_check?: string } | undefined;
    if (integrity?.integrity_check !== 'ok') {
      throw new Error(`v2 integrity_check failed: ${JSON.stringify(integrity)}`);
    }
    const fkViolations = dst.prepare('PRAGMA foreign_key_check').all();
    if (fkViolations.length > 0) {
      throw new Error(`v2 foreign_key_check failed with ${fkViolations.length} violation(s)`);
    }

    dst.prepare("INSERT OR REPLACE INTO schema_meta(key,value,updated_at) VALUES('migrated_from_v1_at',?,?)").run(ts, ts);
    dst.exec('PRAGMA wal_checkpoint(TRUNCATE); PRAGMA journal_mode=DELETE;');

    const counts: V2MigrationCounts = {
      assets: dstAssetCount,
      sources: countRows(dst, 'sources'),
      items: countRows(dst, 'items'),
      shadowedDuplicates,
      skippedSupersededCaptures,
      migratedConversationsFromItems,
      itemOutputs: countRows(dst, 'item_outputs'),
      skippedNonOutputArtifacts,
      itemChunks: countRows(dst, 'item_chunks'),
      memories: dstMemories,
      conversations: dstConversations,
      assistantCards: countRows(dst, 'assistant_cards'),
      assistantCommitments: countRows(dst, 'assistant_commitments'),
      pluginKv: dstPluginKv,
      pluginCenter: countRows(dst, 'plugin_center'),
      devices: countRows(dst, 'devices'),
      changes: countRows(dst, 'changes'),
      hotwordEntries: countRows(dst, 'hotword_entries'),
      hotwordAliases: countRows(dst, 'hotword_aliases'),
      voiceprints: countRows(dst, 'voiceprints'),
      connections: countRows(dst, 'connections'),
      runtimeState: countRows(dst, 'runtime_state'),
      evidenceLinks: countRows(dst, 'evidence_links'),
    };

    dst.close();
    dst = undefined;
    src.close();

    if (dryRun) {
      removeIfExists(tmpPath);
      removeIfExists(`${tmpPath}-wal`);
      removeIfExists(`${tmpPath}-shm`);
      return {
        status: 'dry_run',
        dbPath,
        backupPath: null,
        backupSha256: null,
        assetHashDigest: dstAssetDigest,
        tableCount,
        triggerCount,
        counts,
      };
    }

    chmodSync(tmpPath, 0o600);
    renameSync(tmpPath, dbPath);
    removeIfExists(`${dbPath}-wal`);
    removeIfExists(`${dbPath}-shm`);

    return {
      status: 'migrated',
      dbPath,
      backupPath,
      backupSha256: backupSha,
      assetHashDigest: dstAssetDigest,
      tableCount,
      triggerCount,
      counts,
    };
  } catch (error) {
    try { dst?.close(); } catch { /* ignore */ }
    try { src.close(); } catch { /* ignore */ }
    removeIfExists(tmpPath);
    removeIfExists(`${tmpPath}-wal`);
    removeIfExists(`${tmpPath}-shm`);
    if (createdBackup && existsSync(backupPath) && !existsSync(dbPath)) {
      // Never delete the backup if anything failed; keep original & backup intact.
    }
    throw error;
  }
}
