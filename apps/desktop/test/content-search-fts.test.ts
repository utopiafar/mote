import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DurableQueue } from '../src/queue';
import { QUEUE_DB_FILENAME, QUEUE_DB_SCHEMA_VERSION, QueueDb } from '../src/queue-db';
import { localContentPage, type ContentItem } from '../src/content-library';
import { DESKTOP_STORAGE_VERSION } from '../src/storage-format';
import { moteText } from '@mote/shared/i18n';
import type { LocalSourceManager } from '../src/source-manager';
import type { CaptureEvent } from '../src/contracts';
import { event, image } from './fixtures';

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of roots.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(prefix = 'mote-fts-search-'): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

function makeNote(id: string, capturedAt: string, ocrText: string, appName = 'Notes'): CaptureEvent {
  const base = event(id);
  return {
    ...base,
    source: 'note',
    capturedAt,
    appName,
    durationMs: 0,
    imageMime: undefined,
    ocr: undefined,
    ocrText,
    privacy: { excluded: false, redacted: false, mode: 'none' },
  };
}

function emptySources(): LocalSourceManager {
  return { pendingContentSummaries: () => [] } as unknown as LocalSourceManager;
}

const V1_SCHEMA_SQL = `
  CREATE TABLE queue_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
  CREATE TABLE records (
    id TEXT PRIMARY KEY, seq INTEGER NOT NULL, source TEXT NOT NULL, app_id TEXT NOT NULL,
    app_name TEXT NOT NULL, captured_at TEXT NOT NULL, device_name TEXT NOT NULL,
    window_title TEXT, ocr_text TEXT NOT NULL DEFAULT '', blob_hash TEXT, blob_bytes INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0,
    sync_blocked INTEGER NOT NULL DEFAULT 0, sync_error TEXT, ack_at TEXT, ack_origin TEXT,
    release_at TEXT, release_pending INTEGER NOT NULL DEFAULT 0, release_image_hash TEXT,
    record_json TEXT NOT NULL, record_bytes INTEGER NOT NULL DEFAULT 0
  );
  CREATE INDEX idx_records_pending ON records(ack_at, sync_blocked, next_attempt_at, captured_at, seq);
  CREATE INDEX idx_records_source_time ON records(source, captured_at DESC, id DESC);
  CREATE INDEX idx_records_captured_at ON records(captured_at DESC, id DESC);
  CREATE INDEX idx_records_blob_hash ON records(blob_hash) WHERE blob_hash IS NOT NULL;
  CREATE INDEX idx_records_sync_error ON records(sync_error) WHERE sync_error IS NOT NULL;
`;

describe('SQLite FTS5 trigram local search (PR 5)', () => {
  it('rolls back failed v1->v2 upgrade atomically, upgrades cleanly on retry, and rejects forged v1/v2 or future v3 DBs byte-unchanged', async () => {
    const dir = await tempDir('mote-fts-upgrade-');
    await writeFile(join(dir, 'storage-format.json'), JSON.stringify({ version: DESKTOP_STORAGE_VERSION }));
    await writeFile(join(dir, 'connection-binding.json'), JSON.stringify({ kind: 'unbound' }), { mode: 0o600 });
    const dbPath = join(dir, QUEUE_DB_FILENAME);

    // Construct an authentic PR 4 schema v1 database plus a temporary trigger that aborts at the
    // final statement (schema_version update) to verify full DDL+rebuild transaction rollback.
    const v1Note = makeNote(randomUUID(), '2026-10-01T10:00:00.000Z', 'Legacy v1 中文会议纪要 alpha-token');
    const v1Record = { event: v1Note, blobBytes: 0, attempts: 0, nextAttemptAt: 0 };
    const v1Json = JSON.stringify(v1Record);
    const v1Db = new DatabaseSync(dbPath);
    try {
      v1Db.exec(V1_SCHEMA_SQL);
      v1Db.exec(`
        INSERT INTO queue_meta(key, value) VALUES('schema_version', '1');
        INSERT INTO queue_meta(key, value) VALUES('legacy_v4_migrated', '1');
        CREATE TRIGGER fail_v2_upgrade BEFORE UPDATE OF value ON queue_meta
        WHEN NEW.key = 'schema_version' AND NEW.value = '2'
        BEGIN SELECT RAISE(ABORT, 'synthetic upgrade failure'); END;
      `);
      v1Db.prepare(`
        INSERT INTO records(id, seq, source, app_id, app_name, captured_at, device_name, window_title, ocr_text, blob_hash, blob_bytes, attempts, next_attempt_at, sync_blocked, sync_error, ack_at, ack_origin, release_at, release_pending, release_image_hash, record_json, record_bytes)
        VALUES(?, 1, 'note', ?, ?, ?, ?, NULL, ?, NULL, 0, 0, 0, 0, NULL, NULL, NULL, NULL, 0, NULL, ?, ?)
      `).run(v1Note.id, v1Note.appId, v1Note.appName, v1Note.capturedAt, v1Note.deviceName, v1Note.ocrText, v1Json, Buffer.byteLength(v1Json));
    } finally {
      v1Db.close();
    }

    // Attempted upgrade aborts at version bump and rolls back every v2 index, FTS table, and trigger!
    await expect(QueueDb.open(dbPath)).rejects.toThrow('synthetic upgrade failure');
    const afterAbort = new DatabaseSync(dbPath);
    try {
      expect((afterAbort.prepare("SELECT value FROM queue_meta WHERE key = 'schema_version'").get() as { value: string }).value).toBe('1');
      expect((afterAbort.prepare('SELECT COUNT(*) AS n FROM records').get() as { n: number }).n).toBe(1);
      const v2Objects = afterAbort
        .prepare("SELECT name FROM sqlite_master WHERE name IN ('records_fts', 'idx_records_content_page', 'idx_records_pending_content_page', 'records_ai', 'records_ad', 'records_au')")
        .all();
      expect(v2Objects).toEqual([]);
      // Remove fault trigger so retry can upgrade cleanly.
      afterAbort.exec('DROP TRIGGER fail_v2_upgrade; PRAGMA wal_checkpoint(TRUNCATE);');
    } finally {
      afterAbort.close();
    }

    // Retry opens via DurableQueue, upgrades v1 -> v2 atomically, and backfills records_fts!
    const queue = new DurableQueue(dir, {});
    await queue.initialize();
    const internalDb = (queue as unknown as { db: QueueDb }).db;
    expect(Number(internalDb.getMeta('schema_version'))).toBe(QUEUE_DB_SCHEMA_VERSION);
    internalDb.verifyFtsIntegrity();

    expect(localContentPage(queue, emptySources(), 0, '中文会议').items.map(i => i.key)).toEqual([`queue:${v1Note.id}`]);
    expect(localContentPage(queue, emptySources(), 0, 'ALPHA-TOKEN').items.map(i => i.key)).toEqual([`queue:${v1Note.id}`]);
    await queue.close();

    // Forged v2 DB with present-but-wrong no-op records_ai trigger must fail closed byte-unchanged with zero sidecars!
    const forgedTriggerDir = await tempDir('mote-fts-forged-trigger-');
    const forgedTriggerPath = join(forgedTriggerDir, QUEUE_DB_FILENAME);
    const forgedTrigger = new DatabaseSync(forgedTriggerPath);
    try {
      forgedTrigger.exec(`
        ${V1_SCHEMA_SQL}
        CREATE INDEX idx_records_content_page ON records(captured_at DESC, id COLLATE NOCASE ASC, id DESC);
        CREATE INDEX idx_records_pending_content_page ON records(ack_at, captured_at DESC, id COLLATE NOCASE ASC, id DESC) WHERE ack_at IS NULL;
        CREATE VIRTUAL TABLE records_fts USING fts5(app_name, window_title, ocr_text, content='records', content_rowid='rowid', tokenize='trigram');
        CREATE TRIGGER records_ai AFTER INSERT ON records BEGIN SELECT 1; END;
        CREATE TRIGGER records_ad AFTER DELETE ON records BEGIN INSERT INTO records_fts(records_fts, rowid, app_name, window_title, ocr_text) VALUES ('delete', old.rowid, old.app_name, old.window_title, old.ocr_text); END;
        CREATE TRIGGER records_au AFTER UPDATE OF app_name, window_title, ocr_text ON records BEGIN INSERT INTO records_fts(records_fts, rowid, app_name, window_title, ocr_text) VALUES ('delete', old.rowid, old.app_name, old.window_title, old.ocr_text); INSERT INTO records_fts(rowid, app_name, window_title, ocr_text) VALUES (new.rowid, new.app_name, new.window_title, new.ocr_text); END;
        INSERT INTO queue_meta(key, value) VALUES('schema_version', '2');
      `);
    } finally {
      forgedTrigger.close();
    }
    const forgedTriggerBefore = await readFile(forgedTriggerPath);
    await expect(QueueDb.open(forgedTriggerPath)).rejects.toThrow('missing or invalid trigger records_ai');
    expect((await readFile(forgedTriggerPath)).equals(forgedTriggerBefore)).toBe(true);
    expect(await readdir(forgedTriggerDir)).toEqual([QUEUE_DB_FILENAME]);

    // Forged v2 DB with wrong FTS5 definition (missing window_title/content='records') fails closed byte-unchanged.
    const forgedFtsDir = await tempDir('mote-fts-forged-fts-');
    const forgedFtsPath = join(forgedFtsDir, QUEUE_DB_FILENAME);
    const forgedFts = new DatabaseSync(forgedFtsPath);
    try {
      forgedFts.exec(`
        ${V1_SCHEMA_SQL}
        CREATE INDEX idx_records_content_page ON records(captured_at DESC, id COLLATE NOCASE ASC, id DESC);
        CREATE INDEX idx_records_pending_content_page ON records(ack_at, captured_at DESC, id COLLATE NOCASE ASC, id DESC) WHERE ack_at IS NULL;
        CREATE VIRTUAL TABLE records_fts USING fts5(app_name, ocr_text, tokenize='trigram');
        INSERT INTO queue_meta(key, value) VALUES('schema_version', '2');
      `);
    } finally {
      forgedFts.close();
    }
    const forgedFtsBefore = await readFile(forgedFtsPath);
    await expect(QueueDb.open(forgedFtsPath)).rejects.toThrow('missing or invalid records_fts');
    expect((await readFile(forgedFtsPath)).equals(forgedFtsBefore)).toBe(true);
    expect(await readdir(forgedFtsDir)).toEqual([QUEUE_DB_FILENAME]);

    // Forged v1 DB with pre-existing rogue v2 trigger must fail closed byte-unchanged instead of upgrading over it.
    const forgedV1Dir = await tempDir('mote-fts-forged-v1-');
    const forgedV1Path = join(forgedV1Dir, QUEUE_DB_FILENAME);
    const forgedV1 = new DatabaseSync(forgedV1Path);
    try {
      forgedV1.exec(`
        ${V1_SCHEMA_SQL}
        CREATE TRIGGER records_ai AFTER INSERT ON records BEGIN SELECT 1; END;
        INSERT INTO queue_meta(key, value) VALUES('schema_version', '1');
      `);
    } finally {
      forgedV1.close();
    }
    const forgedV1Before = await readFile(forgedV1Path);
    await expect(QueueDb.open(forgedV1Path)).rejects.toThrow('unexpected trigger records_ai on v1 database');
    expect((await readFile(forgedV1Path)).equals(forgedV1Before)).toBe(true);
    expect(await readdir(forgedV1Dir)).toEqual([QUEUE_DB_FILENAME]);

    // Unsupported future schema version 3 must also fail closed byte-unchanged.
    const mutator = new DatabaseSync(dbPath);
    try {
      mutator.prepare("UPDATE queue_meta SET value = '3' WHERE key = 'schema_version'").run();
      mutator.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } finally {
      mutator.close();
    }
    const v3Before = await readFile(dbPath);
    await expect(QueueDb.open(dbPath)).rejects.toThrow('Unsupported queue database schema version: 3');
    expect((await readFile(dbPath)).equals(v3Before)).toBe(true);
  });

  it('matches English, CJK (1/2/3+ chars), Unicode edge cases, unpaired surrogates, emojis, and literal FTS5 operators accurately', async () => {
    const dir = await tempDir('mote-fts-multilingual-');
    const queue = new DurableQueue(dir, {});
    await queue.initialize();

    const id1 = randomUUID();
    const id2 = randomUUID();
    const id3 = randomUUID();
    const idSurrogate = randomUUID();
    const idReplacement = randomUUID();
    await queue.enqueue(makeNote(id1, '2026-10-01T10:00:00.000Z', '会议纪要：项目进度更新 AND "quoted" OR NOT (expr) 100%_literal * -', 'LarkDocs'));
    await queue.enqueue(makeNote(id2, '2026-10-01T10:01:00.000Z', 'Café Straße İstanbul Привет 🚀✨ launch zebra', 'Safari'));
    await queue.enqueue(
      {
        ...event(id3),
        capturedAt: '2026-10-01T10:02:00.000Z',
        appName: 'VSCode',
        windowTitle: 'Architecture-Design-README.md',
        ocrText: 'TypeScript SQLite trigram body',
      },
      image,
    );
    await queue.enqueue(makeNote(idSurrogate, '2026-10-01T10:03:00.000Z', 'lone\uD800surrogate payload', 'SurrogateApp'));
    await queue.enqueue(makeNote(idReplacement, '2026-10-01T10:04:00.000Z', 'lone\uFFFDsurrogate payload', 'ReplacementApp'));

    const sources = emptySources();
    const hitKeys = (query: string) => localContentPage(queue, sources, 0, query).items.map(item => item.key);

    // 3+ char FTS5 trigram queries (English, CJK, Cyrillic, accented Latin, FTS5 syntax literals)
    expect(hitKeys('项目进度')).toEqual([`queue:${id1}`]);
    expect(hitKeys('"quoted"')).toEqual([`queue:${id1}`]);
    expect(hitKeys('AND')).toEqual([`queue:${id1}`]);
    expect(hitKeys('OR NOT (expr)')).toEqual([`queue:${id1}`]);
    expect(hitKeys('100%_literal * -')).toEqual([`queue:${id1}`]);
    expect(hitKeys('larkdocs')).toEqual([`queue:${id1}`]);
    expect(hitKeys('CAFÉ')).toEqual([`queue:${id2}`]);
    expect(hitKeys('ПРИВЕТ')).toEqual([`queue:${id2}`]);
    expect(hitKeys('🚀✨ ')).toEqual([`queue:${id2}`]);
    expect(hitKeys('typescript')).toEqual([`queue:${id3}`]);

    // 1–2 codepoint and special Unicode queries (combining-mark, sharp-s, 2-codepoint emoji with UTF-16 length 3)
    expect(hitKeys('会')).toEqual([`queue:${id1}`]);
    expect(hitKeys('会议')).toEqual([`queue:${id1}`]);
    expect(hitKeys('🚀✨')).toEqual([`queue:${id2}`]);
    expect(hitKeys('É')).toEqual([`queue:${id2}`]);
    expect(hitKeys('straße')).toEqual([`queue:${id2}`]);
    expect(hitKeys('İstanbul')).toEqual([`queue:${id2}`]);
    expect(hitKeys('z')).toEqual([`queue:${id2}`]);
    expect(hitKeys('missing\0byte')).toEqual([]);

    // Unpaired UTF-16 surrogates must NEVER falsely match U+FFFD or distinct surrogates, and previews stay lossless!
    expect(hitKeys('lone\uFFFDsurrogate')).toEqual([`queue:${idReplacement}`]);
    expect(hitKeys('lone\uD800surrogate')).toEqual([`queue:${idSurrogate}`]);
    expect(hitKeys('lone\uD801surrogate')).toEqual([]);
    const surrogateItem = localContentPage(queue, sources, 0, 'SurrogateApp').items[0];
    expect(surrogateItem.preview).toBe('lone\uD800surrogate payload');

    // localContentPage searches appName + ocrText (exact parity), whereas includeWindowTitle searches windowTitle too.
    expect(hitKeys('Architecture-Design')).toEqual([]);
    expect(queue.searchContentSummaries({ query: 'architecture-design', includeWindowTitle: true, offset: 0, limit: 10 }).rows.map(r => r.id)).toEqual([id3]);
    expect(queue.searchContentSummaries({ query: 'architecture-design', includeWindowTitle: false, offset: 0, limit: 10 }).rows).toEqual([]);

    // Closed in-memory fallback must match SQLite behavior identically for lone surrogates.
    await queue.close();
    expect(localContentPage(queue, sources, 0, 'lone\uFFFDsurrogate').items.map(i => i.key)).toEqual([`queue:${idReplacement}`]);
    expect(localContentPage(queue, sources, 0, 'lone\uD800surrogate').items.map(i => i.key)).toEqual([`queue:${idSurrogate}`]);
    expect(localContentPage(queue, sources, 0, 'SurrogateApp').items[0].preview).toBe('lone\uD800surrogate payload');
  });

  it('keeps records_fts in atomic lockstep across releaseContent, rejectReview, acknowledge, and updates', async () => {
    const dir = await tempDir('mote-fts-lifecycle-');
    const queue = new DurableQueue(dir, {});
    await queue.initialize();

    const screenId = randomUUID();
    const reviewId = randomUUID();
    await queue.enqueue(
      {
        ...event(screenId),
        capturedAt: '2026-10-01T10:00:00.000Z',
        appName: 'BrowserApp',
        windowTitle: 'Confidential-Window-Title-XYZ',
        ocrText: 'Private body text secret-phrase-12345',
      },
      image,
    );
    await queue.enqueue(
      makeNote(reviewId, '2026-10-01T10:01:00.000Z', 'Review-held unique-phrase-99999'),
      undefined,
      true,
    );

    const internalDb = (queue as unknown as { db: QueueDb }).db;
    expect(localContentPage(queue, emptySources(), 0, 'secret-phrase-12345').total).toBe(1);
    expect(queue.searchContentSummaries({ query: 'Confidential-Window-Title', includeWindowTitle: true, offset: 0, limit: 10 }).total).toBe(1);
    expect(localContentPage(queue, emptySources(), 0, 'unique-phrase-99999').total).toBe(1);

    // Acknowledge screen record: hidden when pendingOnly=true, still searchable when pendingOnly=false.
    await queue.acknowledge(screenId, undefined, 'https://central.example');
    expect(localContentPage(queue, emptySources(), 0, 'secret-phrase-12345', undefined, true).total).toBe(0);
    expect(localContentPage(queue, emptySources(), 0, 'secret-phrase-12345', undefined, false).total).toBe(1);

    // releaseContent must immediately purge BOTH ocrText and windowTitle from records_fts!
    await queue.releaseContent(screenId);
    expect(localContentPage(queue, emptySources(), 0, 'secret-phrase-12345').total).toBe(0);
    expect(queue.searchContentSummaries({ query: 'Confidential-Window-Title', includeWindowTitle: true, offset: 0, limit: 10 }).total).toBe(0);
    // Released metadata (appName) remains searchable as a receipt.
    expect(localContentPage(queue, emptySources(), 0, 'BrowserApp').items.map(i => i.key)).toEqual([`queue:${screenId}`]);

    // rejectReview deletes from records and removes from records_fts atomically.
    await queue.rejectReview(reviewId);
    expect(localContentPage(queue, emptySources(), 0, 'unique-phrase-99999').total).toBe(0);

    internalDb.verifyFtsIntegrity();
    await queue.close();
  });

  it('matches brute-force merged pagination across queue, sources, and meetings including mixed-case UUID ties', async () => {
    const dir = await tempDir('mote-fts-merged-');
    const queue = new DurableQueue(dir, {});
    await queue.initialize();

    // Include explicit mixed-case and case-equivalent UUIDs at the exact same timestamp to verify
    // SQLite `id COLLATE NOCASE ASC, id DESC` matches JS `localeCompare` on every page boundary.
    const tieIds = [
      'AAAAAAAA-0000-4000-8000-000000000001',
      'aaaaaaaa-0000-4000-8000-000000000001',
      'AaAaAaAa-0000-4000-8000-000000000001',
      'BBBBBBBB-0000-4000-8000-000000000001',
      'bbbbbbbb-0000-4000-8000-000000000001',
    ];
    for (const id of tieIds) {
      await queue.enqueue(makeNote(id, '2026-10-05T12:00:00.000Z', `AlphaTarget tie ${id}`));
    }

    for (let i = 0; i < 40; i++) {
      const id = randomUUID();
      const ts = i % 5 === 0
        ? '2026-10-05T12:00:00.000Z'
        : new Date(Date.UTC(2026, 9, 1, 0, i * 3)).toISOString();
      const note = makeNote(id, ts, `${i % 2 === 0 ? 'AlphaTarget' : 'Other'} queue record #${i}`);
      await queue.enqueue(note);
      if (i % 4 === 0) await queue.acknowledge(id, undefined, 'https://central.example');
    }

    const fakeSourceRows = Array.from({ length: 12 }, (_, i) => ({
      sourceId: i < 6 ? 'src-a' : 'src-b',
      sourceKind: 'local-files' as const,
      sourceName: i < 6 ? 'Docs A' : 'Docs B',
      key: `rev-${i}`,
      item: {
        externalId: `ext-${i}`,
        revision: `rev-${i}`,
        title: `${i % 2 === 0 ? 'AlphaTarget' : 'Plain'} file ${i}`,
        text: `File text ${i}`,
        observedAt: i % 3 === 0 ? '2026-10-05T12:00:00.000Z' : new Date(Date.UTC(2026, 9, 1, 0, i * 10 + 1)).toISOString(),
      },
    }));
    const sources = { pendingContentSummaries: () => fakeSourceRows } as unknown as LocalSourceManager;

    const meetings: ContentItem[] = Array.from({ length: 8 }, (_, i) => ({
      key: `meeting:${i}`,
      source: 'audio',
      title: `${i % 2 === 0 ? 'AlphaTarget' : 'Standup'} meeting ${i}`,
      observedAt: i % 2 === 0 ? '2026-10-05T12:00:00.000Z' : new Date(Date.UTC(2026, 9, 1, 0, i * 12 + 2)).toISOString(),
      preview: 'Meeting recording',
      sourceName: 'Mic + System',
      ...(i % 3 === 0 ? { archiveAcknowledgment: { at: '2026-10-06T00:00:00.000Z', origin: 'https://central.example' } } : {}),
    }));

    const reference = (offset: number, query: string | undefined, pendingOnly: boolean, limit: number) => {
      const needle = query?.trim().toLocaleLowerCase() ?? '';
      const matches = (...vals: (string | undefined)[]) => !needle || vals.some(v => v?.toLocaleLowerCase().includes(needle));
      const all: ContentItem[] = [
        ...meetings.filter(item => (!pendingOnly || !item.archiveAcknowledgment) && matches(item.title, item.sourceName)),
        ...queue.contentSummaries()
          .filter(r => (!pendingOnly || !r.archiveAcknowledgment) && matches(r.appName, r.ocrText))
          .map(r => ({
            key: `queue:${r.id}`,
            source: r.source,
            title: r.source === 'note' ? r.ocrText?.split('\n')[0].slice(0, 100) || moteText('记录') : r.appName,
            observedAt: r.capturedAt,
            preview: (r.ocrText ?? '').slice(0, 160),
            sourceName: r.deviceName,
            error: r.syncError,
            archiveAcknowledgment: r.archiveAcknowledgment,
            localContentRelease: r.localContentRelease,
          })),
        ...fakeSourceRows
          .filter(row => matches(row.item.title, row.item.text))
          .map(({ sourceId, sourceName, item, key }) => ({
            key: `source:${sourceId}:${key}`,
            source: 'file' as const,
            title: item.title,
            observedAt: item.observedAt,
            preview: item.text.slice(0, 160),
            sourceName,
            error: undefined,
          })),
      ].sort((a, b) => b.observedAt.localeCompare(a.observedAt) || a.key.localeCompare(b.key));
      const end = offset + limit;
      return { items: all.slice(offset, end), total: all.length, ...(end < all.length ? { nextOffset: end } : {}) };
    };

    for (const query of [undefined, 'AlphaTarget', 'al', 'nonexistent-xyz']) {
      for (const pendingOnly of [false, true]) {
        // Test page sizes and boundary offsets (< M, === M, > M, >= total) plus 1-item paging across mixed-case UUID ties!
        for (const offset of [0, 1, 2, 3, 4, 5, 19, 20, 21, 35, 55, 200]) {
          expect(localContentPage(queue, sources, offset, query, undefined, pendingOnly, meetings, 7)).toEqual(
            reference(offset, query, pendingOnly, 7),
          );
        }
      }
    }

    // Verify closed in-memory fallback orders the mixed-case UUID ties identically to SQLite.
    const liveTiePage = localContentPage(queue, emptySources(), 0, 'AlphaTarget tie', undefined, false, [], 5);
    await queue.close();
    const closedTiePage = localContentPage(queue, emptySources(), 0, 'AlphaTarget tie', undefined, false, [], 5);
    expect(liveTiePage).toEqual(closedTiePage);
  });

  it('uses FTS5 virtual table and covering indexes in EXPLAIN QUERY PLAN and bounds retrieval over 2,000 records with 0 clones', async () => {
    const dir = await tempDir('mote-fts-scale-');
    const queue = new DurableQueue(dir, {});
    await queue.initialize();

    const padding = 'lorem ipsum background text '.repeat(70); // ~2 KB per record
    const records = Array.from({ length: 2000 }, (_, i) => ({
      event: makeNote(
        randomUUID(),
        new Date(Date.UTC(2026, 9, 1, 0, 0, i)).toISOString(),
        i % 200 === 0 ? `SpecialTargetNeedle ${i} ${padding}` : `Standard note ${i} ${padding}`,
      ),
      blobBytes: 0,
      attempts: 0,
      nextAttemptAt: 0,
    }));
    await queue.importArchive({ format: 'mote-desktop-queue', version: DESKTOP_STORAGE_VERSION, records, blobs: {} });

    // Verify SQLite query plans use records_fts and covering/partial indexes (no full table scan on FTS5 or empty pagination).
    const rawDb = (queue as unknown as { db: { db: DatabaseSync } }).db.db;
    const ftsPlan = rawDb
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT r.id FROM records_fts JOIN records r ON r.rowid = records_fts.rowid
         WHERE records_fts MATCH ? AND (mote_contains(r.app_name, r.record_json, 'appName', ?, 0) = 1 OR mote_contains(r.ocr_text, r.record_json, 'ocrText', ?, 0) = 1)
         ORDER BY r.captured_at DESC, r.id COLLATE NOCASE ASC, r.id DESC LIMIT 30 OFFSET 0`,
      )
      .all('{app_name ocr_text} : "specialtargetneedle"', 'specialtargetneedle', 'specialtargetneedle') as { detail: string }[];
    expect(ftsPlan.some(step => /SCAN records_fts VIRTUAL TABLE/i.test(step.detail))).toBe(true);
    expect(ftsPlan.some(step => /SEARCH r USING INTEGER PRIMARY KEY/i.test(step.detail))).toBe(true);

    const emptyAllPlan = rawDb
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM records ORDER BY captured_at DESC, id COLLATE NOCASE ASC, id DESC LIMIT 30 OFFSET 0')
      .all() as { detail: string }[];
    expect(emptyAllPlan.some(step => /idx_records_content_page/i.test(step.detail))).toBe(true);
    expect(emptyAllPlan.some(step => /TEMP B-TREE/i.test(step.detail))).toBe(false);

    const emptyPendingPlan = rawDb
      .prepare('EXPLAIN QUERY PLAN SELECT id FROM records WHERE ack_at IS NULL ORDER BY captured_at DESC, id COLLATE NOCASE ASC, id DESC LIMIT 30 OFFSET 0')
      .all() as { detail: string }[];
    expect(emptyPendingPlan.some(step => /idx_records_pending_content_page/i.test(step.detail))).toBe(true);
    expect(emptyPendingPlan.some(step => /TEMP B-TREE/i.test(step.detail))).toBe(false);

    // Verify bounded indexed lookup with 0 structuredClone calls (deterministic, no wall-clock flakiness).
    const cloneSpy = vi.spyOn(globalThis, 'structuredClone');
    const page = localContentPage(queue, emptySources(), 0, 'SpecialTargetNeedle');
    expect(cloneSpy).not.toHaveBeenCalled();
    expect(page.total).toBe(10);
    expect(page.items).toHaveLength(10);

    const partial = queue.searchContentSummaries({ query: 'SpecialTargetNeedle', offset: 2, limit: 3 });
    expect(partial.total).toBe(10);
    expect(partial.rows).toHaveLength(3);
    expect(queue.searchContentSummaries({ query: 'SpecialTargetNeedle', offset: 5000, limit: 30 })).toEqual({ rows: [], total: 10 });

    await queue.close();
  });
});
