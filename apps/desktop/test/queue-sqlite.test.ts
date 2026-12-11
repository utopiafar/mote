import { afterEach, describe, expect, it } from 'vitest';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, unlink, writeFile } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { DurableQueue, imageHash, type QueueRecord } from '../src/queue';
import { QUEUE_DB_FILENAME, QUEUE_DB_SCHEMA_VERSION, QueueDb } from '../src/queue-db';
import { QueueStorage } from '../src/queue-storage';
import { ConfigStore, defaultConfig } from '../src/config';
import { DESKTOP_STORAGE_VERSION } from '../src/storage-format';
import { event, image } from './fixtures';

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(prefix = 'mote-queue-sqlite-'): Promise<string> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  roots.push(dir);
  return dir;
}

describe('SQLite-backed DurableQueue (PR 4)', () => {
  it('configures WAL, synchronous=FULL, busy_timeout, foreign_keys, 0o600 permissions (incl. WAL/SHM) and fails closed byte-unchanged on unsupported schemas', async () => {
    const dir = await tempDir();
    const queue = new DurableQueue(dir, {});
    await queue.initialize();
    await queue.enqueue(event(), image);

    // storage-format.json stays at DESKTOP_STORAGE_VERSION (4); queue_meta carries independent schema_version.
    expect(JSON.parse(await readFile(join(dir, 'storage-format.json'), 'utf8'))).toEqual({ version: DESKTOP_STORAGE_VERSION });

    const dbPath = join(dir, QUEUE_DB_FILENAME);
    const liveDb = (queue as unknown as { db?: { db?: DatabaseSync } }).db!.db!;
    expect((liveDb.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode.toLowerCase()).toBe('wal');
    expect((liveDb.prepare('PRAGMA synchronous').get() as { synchronous: number }).synchronous).toBe(2); // FULL
    expect((liveDb.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout).toBe(5000);
    expect((liveDb.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number }).foreign_keys).toBe(1);
    const schemaRow = liveDb.prepare("SELECT value FROM queue_meta WHERE key = 'schema_version'").get() as { value: string };
    expect(Number(schemaRow.value)).toBe(QUEUE_DB_SCHEMA_VERSION);

    if (process.platform !== 'win32') {
      expect((await stat(dbPath)).mode & 0o777).toBe(0o600);
      expect((await stat(`${dbPath}-wal`)).mode & 0o777).toBe(0o600);
      expect((await stat(`${dbPath}-shm`)).mode & 0o777).toBe(0o600);
    }
    await queue.close();

    // Unknown future schema version ("99") and malformed version ("1garbage") must fail closed without mutating DB bytes.
    for (const badVersion of ['99', '1garbage', '0']) {
      const mutator = new DatabaseSync(dbPath);
      try {
        mutator.prepare("UPDATE queue_meta SET value = ? WHERE key = 'schema_version'").run(badVersion);
        mutator.exec('PRAGMA wal_checkpoint(TRUNCATE)');
      } finally {
        mutator.close();
      }
      const beforeBytes = await readFile(dbPath);
      const futureQueue = new DurableQueue(dir, {});
      await expect(futureQueue.initialize()).rejects.toThrow('Unsupported queue database schema version');
      const afterBytes = await readFile(dbPath);
      expect(afterBytes.equals(beforeBytes)).toBe(true);
    }

    // Foreign database missing queue_meta/records must reject cleanly.
    const foreignDir = await tempDir('mote-queue-foreign-');
    await writeFile(join(foreignDir, 'storage-format.json'), JSON.stringify({ version: DESKTOP_STORAGE_VERSION }));
    const foreignPath = join(foreignDir, QUEUE_DB_FILENAME);
    const foreignDb = new DatabaseSync(foreignPath);
    try {
      foreignDb.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY)');
    } finally {
      foreignDb.close();
    }
    await expect(QueueDb.open(foreignPath)).rejects.toThrow('missing required tables');
  });

  it('preserves insertion seq across updates and restarts, and rolls back failed transactions cleanly', async () => {
    const dir = await tempDir();
    const queue = new DurableQueue(dir, {});
    await queue.initialize();

    const sameTimestamp = '2026-10-01T12:00:00.000Z';
    const ids = [
      '00000000-0000-4000-8000-00000000000c',
      '00000000-0000-4000-8000-00000000000a',
      '00000000-0000-4000-8000-00000000000b',
    ];
    for (const id of ids) {
      await queue.enqueue({
        ...event(id),
        source: 'note',
        durationMs: 0,
        imageMime: undefined,
        ocr: undefined,
        capturedAt: sameTimestamp,
        ocrText: `Note ${id}`,
        privacy: { excluded: false, redacted: false, mode: 'none' },
      });
    }

    // Updating the first record (retry/failure + reset) must preserve its original seq order.
    await queue.failed(ids[0], 1000, () => 0.5);
    await queue.resetRetries();
    expect((await queue.nextBatch(10)).map(item => item.record.event.id)).toEqual(ids);

    // Failing beforeCommit inside QueueDb.upsertRecord rolls back the transaction cleanly.
    const internalDb = (queue as unknown as { db: QueueDb }).db;
    const rogueId = '00000000-0000-4000-8000-000000000099';
    const rogueRecord: QueueRecord = {
      event: {
        ...event(rogueId),
        source: 'note',
        durationMs: 0,
        imageMime: undefined,
        ocr: undefined,
        capturedAt: sameTimestamp,
        ocrText: 'Must roll back',
        privacy: { excluded: false, redacted: false, mode: 'none' },
      },
      blobBytes: 0,
      attempts: 0,
      nextAttemptAt: 0,
    };
    expect(() =>
      internalDb.upsertRecord(rogueRecord, () => {
        throw new Error('synthetic pre-commit abort');
      }),
    ).toThrow('synthetic pre-commit abort');
    expect(internalDb.allRawRecords().some(row => row.id === rogueId)).toBe(false);

    await queue.close();

    // Restart preserves exact insertion seq tie-breaking order.
    const reopened = new DurableQueue(dir, {});
    await reopened.initialize();
    expect((await reopened.nextBatch(10)).map(item => item.record.event.id)).toEqual(ids);
    await reopened.close();
  });

  it('detects busy WAL checkpoints and fails closed when requireComplete=true', async () => {
    const dir = await tempDir();
    const dbPath = join(dir, QUEUE_DB_FILENAME);
    const db = await QueueDb.open(dbPath);
    const sample: QueueRecord = {
      event: {
        ...event(randomUUID()),
        source: 'note',
        durationMs: 0,
        imageMime: undefined,
        ocr: undefined,
        ocrText: 'Checkpoint target',
        privacy: { excluded: false, redacted: false, mode: 'none' },
      },
      blobBytes: 0,
      attempts: 0,
      nextAttemptAt: 0,
    };
    db.upsertRecord(sample);

    // Hold an open read transaction on a second connection to block WAL truncation.
    const reader = new DatabaseSync(dbPath, { readOnly: true });
    try {
      reader.exec('BEGIN');
      reader.prepare('SELECT COUNT(*) FROM records').get();

      // Add a new WAL frame after reader began its snapshot.
      db.upsertRecord({ ...sample, attempts: 1 });
      // Use a short busy_timeout only for this intentionally blocked checkpoint assertion.
      (db as unknown as { db: DatabaseSync }).db.exec('PRAGMA busy_timeout = 50');

      const bestEffort = db.checkpointWal(false);
      expect(bestEffort.busy).toBe(1);
      expect(() => db.checkpointWal(true)).toThrow('WAL checkpoint did not complete cleanly');
      (db as unknown as { db: DatabaseSync }).db.exec('PRAGMA busy_timeout = 5000');

      reader.exec('COMMIT');
    } finally {
      reader.close();
    }

    const clean = db.checkpointWal(true);
    expect(clean.busy).toBe(0);
    db.checkpointAndClose(true);
  });

  it('checkpoints WAL cleanly before QueueStorage.migrate(), recovers source on busy checkpoint, and marks uninitialized if source reopen fails', async () => {
    const root = await tempDir();
    const profile = join(root, 'profile');
    const external = join(root, 'external');
    await mkdir(profile);
    await mkdir(external);
    const config = { ...defaultConfig(), deviceId: event().deviceId, serverUrl: '', token: undefined };
    const store = new ConfigStore(profile, { available: () => true, encrypt: v => Buffer.from(v), decrypt: v => v.toString() });
    await store.save(config);

    const storage = new QueueStorage(profile, 'test', config.deviceId);
    const source = await storage.open('');
    const queue = new DurableQueue(source, config);
    queue.setStorageGuard(() => storage.assertOwned(queue.directory));
    await queue.initialize();

    for (let i = 0; i < 15; i++) {
      await queue.enqueue({ ...event(randomUUID()), capturedAt: `2026-10-01T10:00:${String(i).padStart(2, '0')}.000Z` }, image);
    }

    const target = await storage.candidate(external, source);

    // Hold a reader lock so checkpointAndClose(true) fails; relocate must fail AND reopen source cleanly.
    const blocker = new DatabaseSync(join(source, QUEUE_DB_FILENAME), { readOnly: true });
    try {
      blocker.exec('BEGIN');
      blocker.prepare('SELECT COUNT(*) FROM records').get();
      await queue.enqueue({ ...event(randomUUID()), capturedAt: '2026-10-01T10:00:59.000Z' }, image);
      (queue as unknown as { db: { db: DatabaseSync } }).db.db.exec('PRAGMA busy_timeout = 50');
      await expect(
        queue.relocate(target, storage, () => store.save({ ...config, captureStorageDirectory: target }), async () => (await store.load()).captureStorageDirectory || storage.defaultDirectory),
      ).rejects.toThrow('WAL checkpoint did not complete cleanly');
      blocker.exec('COMMIT');
    } finally {
      blocker.close();
    }
    // Queue remained usable after aborted checkpoint!
    expect(queue.stats().depth).toBe(16);

    // Clean relocation succeeds with zero WAL/SHM sidecars copied.
    await queue.relocate(target, storage, () => store.save({ ...config, captureStorageDirectory: target }), async () => (await store.load()).captureStorageDirectory || storage.defaultDirectory);
    await queue.close();

    const targetFiles = await readdir(target);
    expect(targetFiles).toContain(QUEUE_DB_FILENAME);
    expect(targetFiles).not.toContain(`${QUEUE_DB_FILENAME}-wal`);
    expect(targetFiles).not.toContain(`${QUEUE_DB_FILENAME}-shm`);
    expect((await stat(join(target, QUEUE_DB_FILENAME))).size).toBeGreaterThan(0);

    const reopened = new DurableQueue(await storage.open(target), config);
    await reopened.initialize();
    expect(reopened.stats().depth).toBe(16);

    // If migrate fails AND source DB cannot be reopened, relocate must clear initialized instead of stranding queue.
    const fakeStorage = {
      async migrate() {
        await unlink(join(target, QUEUE_DB_FILENAME));
        await mkdir(join(target, QUEUE_DB_FILENAME)); // Non-file prevents QueueDb.open from reopening source!
        throw new Error('synthetic migrate failure');
      },
    } as unknown as QueueStorage;
    await expect(
      reopened.relocate(join(external, 'second-target'), fakeStorage, async () => {}, async () => target),
    ).rejects.toThrow('failed to reopen source queue database');
    await expect(reopened.enqueue(event(randomUUID()), image)).rejects.toThrow('持久队列尚未初始化');
  });

  it('streams >500 records in archive-export, honors AbortSignal/CAS without clobbering existing file, and does not silently fall back on non-ENOENT DB errors', async () => {
    const dir = await tempDir();
    const sourceDir = join(dir, 'source');
    const targetDir = join(dir, 'target');
    const archivePath = join(dir, 'export.json');

    const source = new DurableQueue(sourceDir, {});
    await source.initialize();
    const total = 525; // Exceeds 500-row SQLite worker streaming batch size.
    for (let i = 0; i < total; i++) {
      const id = `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`;
      await source.enqueue({
        ...event(id),
        source: 'note',
        durationMs: 0,
        imageMime: undefined,
        ocr: undefined,
        capturedAt: new Date(Date.parse('2026-10-01T00:00:00.000Z') + i * 1000).toISOString(),
        ocrText: `Note #${i}`,
        privacy: { excluded: false, redacted: false, mode: 'none' },
      });
    }
    await source.exportArchiveFile(archivePath);

    // Cancelled export leaves an existing destination file completely intact and cleans up temp files.
    const sentinelPath = join(dir, 'existing-export.json');
    await writeFile(sentinelPath, '{"keep":true}', { mode: 0o600 });
    const aborted = new AbortController();
    aborted.abort();
    await expect(source.exportArchiveFile(sentinelPath, undefined, aborted.signal)).rejects.toThrow();
    expect(await readFile(sentinelPath, 'utf8')).toBe('{"keep":true}');
    expect((await readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([]);

    // Mid-export cancellation during streaming progress also leaves destination untouched.
    const midAbort = new AbortController();
    await expect(
      source.exportArchiveFile(
        sentinelPath,
        () => {
          midAbort.abort();
        },
        midAbort.signal,
      ),
    ).rejects.toThrow();
    expect(await readFile(sentinelPath, 'utf8')).toBe('{"keep":true}');
    expect((await readdir(dir)).filter(name => name.endsWith('.tmp'))).toEqual([]);

    await source.close();

    const target = new DurableQueue(targetDir, {});
    await target.initialize();
    const imported = await target.importArchiveFile(archivePath);
    expect(imported).toBe(total);
    expect(target.stats().depth).toBe(total);
    expect(target.recordForHistory('00000000-0000-4000-8000-000000000525')?.event.ocrText).toBe('Note #524');
    await target.close();

    // Non-ENOENT error on queue.sqlite (e.g. non-file directory) must NOT fall back to stale events/.
    const brokenDir = await tempDir('mote-queue-broken-export-');
    await mkdir(join(brokenDir, QUEUE_DB_FILENAME), { recursive: true });
    await mkdir(join(brokenDir, 'events'), { recursive: true });
    const { archiveWork } = await import('../src/background');
    await expect(
      archiveWork.run({ kind: 'archive-export', directory: brokenDir, path: join(dir, 'should-not-exist.json') }),
    ).rejects.toThrow();
    await expect(stat(join(dir, 'should-not-exist.json'))).rejects.toMatchObject({ code: 'ENOENT' });

    // Confirm chmod failure on queue.sqlite rejects opening rather than silently swallowing permissions failure.
    if (process.platform !== 'win32') {
      const roDir = await tempDir('mote-queue-ro-');
      await chmod(roDir, 0o500);
      try {
        await expect(QueueDb.open(join(roDir, QUEUE_DB_FILENAME))).rejects.toThrow();
      } finally {
        await chmod(roDir, 0o700);
      }
    }
  });
});
