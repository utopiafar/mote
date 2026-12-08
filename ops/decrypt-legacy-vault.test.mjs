import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createCipheriv, createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { EvidenceStore as Store } from '../apps/server/src/evidence-store.js';
import { contentFileExists, readContentFile } from '../apps/server/src/private-storage.js';
import { decodeMemoryPrivate } from '../apps/server/src/plugins/memory-private-storage.js';
import { decryptLegacyVault } from './decrypt-legacy-vault.mjs';
import { verifiedBackup } from '../scripts/profile-lib.mjs';

const backupScript = fileURLToPath(new URL('./backup.ts', import.meta.url));

function sealAes(key, plain) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  return Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

test('offline decrypt-legacy-vault converts .aes files and aes: SQLite rows so EvidenceStore can open them', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-legacy-decrypt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const key = randomBytes(32);
  const keyHex = key.toString('hex');
  const keyId = createHash('sha256').update(key).digest('hex');

  // Initialize a real epoch-7 vault, then seed legacy encrypted artifacts.
  const initial = new Store(dir);
  const sampleBytes = Buffer.from('legacy encrypted binary payload');
  const sampleHash = createHash('sha256').update(sampleBytes).digest('hex');
  const assetDir = join(dir, 'files', 'objects', sampleHash);
  mkdirSync(assetDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(assetDir, '0.aes'), sealAes(key, sampleBytes), { mode: 0o600 });

  const archiveDir = join(dir, 'source-archive', 'a'.repeat(64));
  mkdirSync(archiveDir, { recursive: true, mode: 0o700 });
  const batchBytes = Buffer.from(JSON.stringify([{ externalId: '1', revision: '1', text: 'archived' }]));
  writeFileSync(join(archiveDir, `${'b'.repeat(64)}.aes`), sealAes(key, batchBytes), { mode: 0o600 });

  // Seed legacy content-key-id and encrypted rows across top-level, nested, and event-string tables.
  initial.db.prepare("INSERT OR REPLACE INTO settings(key,value) VALUES('content-key-id',?)").run(keyId);
  const taskId = randomUUID();
  const encryptedTaskInput = 'aes:' + sealAes(key, Buffer.from(JSON.stringify({ prompt: 'secret task' }))).toString('base64');
  initial.db.prepare("INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash,input_json,created_at,updated_at) VALUES(?,?,?,'waiting',1,?,?,?,?,?)")
    .run(taskId, 'op-1', 'assistant.task', 'req-1', 'h1', encryptedTaskInput, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

  initial.db.exec('CREATE TABLE IF NOT EXISTS owner_questions(id TEXT PRIMARY KEY, identity TEXT NOT NULL, json TEXT NOT NULL, updated_at TEXT NOT NULL)');
  const encryptedQuestion = 'aes:' + sealAes(key, Buffer.from(JSON.stringify({ title: 'legacy question', prompt: 'p' }))).toString('base64');
  initial.db.prepare('INSERT INTO owner_questions VALUES(?,?,?,?)')
    .run('q-1', 'id-1', JSON.stringify({ id: 'q-1', state: 'pending', private: encryptedQuestion }), '2026-01-01T00:00:00Z');

  initial.db.exec('CREATE TABLE IF NOT EXISTS delegation_events(id INTEGER PRIMARY KEY AUTOINCREMENT, work_id TEXT NOT NULL, type TEXT NOT NULL, message TEXT, unit_id TEXT, at TEXT NOT NULL)');
  const encryptedEvent = 'aes:' + sealAes(key, Buffer.from(JSON.stringify('delegation event text'))).toString('base64');
  initial.db.prepare('INSERT INTO delegation_events(work_id,type,message,unit_id,at) VALUES(?,?,?,?,?)')
    .run('w-1', 'work.started', encryptedEvent, null, '2026-01-01T00:00:00Z');

  initial.close();
  writeFileSync(join(dir, 'content-key'), `${keyHex}\n`, { mode: 0o600 });

  // Runtime EvidenceStore must fail closed before offline decryption.
  assert.throws(() => new Store(dir), /decrypt-legacy-vault/);

  // Wrong key must fail closed without mutating files or DB.
  assert.throws(() => decryptLegacyVault({ dataDir: dir, keyHex: '00'.repeat(32) }), /key mismatch/i);

  // Dry run reports exact counts without modifying files or DB.
  const dry = decryptLegacyVault({ dataDir: dir, dryRun: true });
  assert.equal(dry.filesConverted, 2);
  assert.equal(dry.rowsConverted, 3);
  assert.equal(dry.keyIdCleared, true);
  assert.equal(existsSync(join(assetDir, '0.aes')), true);

  // Real migration decrypts everything atomically.
  const converted = decryptLegacyVault({ dataDir: dir });
  assert.equal(converted.filesConverted, 2);
  assert.equal(converted.rowsConverted, 3);
  assert.equal(converted.keyIdCleared, true);
  assert.equal(existsSync(join(assetDir, '0.aes')), false);
  assert.deepEqual(readFileSync(join(assetDir, '0.plain')), sampleBytes);
  assert.deepEqual(readFileSync(join(archiveDir, `${'b'.repeat(64)}.plain`)), batchBytes);

  // Idempotent second run succeeds as a no-op.
  const second = decryptLegacyVault({ dataDir: dir });
  assert.equal(second.alreadyPlain, true);

  // Reopened EvidenceStore now opens cleanly and reads decrypted rows.
  const reopened = new Store(dir);
  t.after(() => reopened.close());
  const taskRow = reopened.db.prepare('SELECT input_json FROM task_records WHERE id=?').get(taskId);
  assert.deepEqual(decodeMemoryPrivate(reopened, String(taskRow.input_json)), { prompt: 'secret task' });
  const qRow = reopened.db.prepare('SELECT json FROM owner_questions WHERE id=?').get('q-1');
  assert.deepEqual(decodeMemoryPrivate(reopened, JSON.parse(String(qRow.json)).private), { title: 'legacy question', prompt: 'p' });
  const evRow = reopened.db.prepare('SELECT message FROM delegation_events WHERE work_id=?').get('w-1');
  assert.equal(String(evRow.message), 'json:"delegation event text"');
});

test('residual aes: rows without content-key-id fail closed on Store open and backup, and mixed .plain+.aes fails closed', t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-legacy-residual-'));
  const backupOut = join(tmpdir(), 'mote-legacy-residual-bak-' + randomUUID());
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(backupOut, { recursive: true, force: true });
  });

  const key = randomBytes(32);
  const keyHex = key.toString('hex');
  const initial = new Store(dir);
  const taskId = randomUUID();
  const encryptedTaskInput = 'aes:' + sealAes(key, Buffer.from(JSON.stringify({ prompt: 'residual task' }))).toString('base64');
  initial.db
    .prepare("INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash,input_json,created_at,updated_at) VALUES(?,?,?,'waiting',1,?,?,?,?,?)")
    .run(taskId, 'op-r', 'assistant.task', 'req-r', 'hr', encryptedTaskInput, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');
  initial.close();

  // No settings.content-key-id exists, yet Store open and backup must still fail closed.
  assert.throws(() => new Store(dir), /decrypt-legacy-vault\.mjs/);
  assert.throws(() => execFileSync(process.execPath, [backupScript, '--data', dir, '--out', backupOut], { stdio: 'pipe' }), /decrypt-legacy-vault\.mjs/);

  // Simultaneous .plain and .aes must fail closed on runtime readers.
  const objDir = join(dir, 'files', 'objects', 'c'.repeat(64));
  mkdirSync(objDir, { recursive: true, mode: 0o700 });
  const plainBytes = Buffer.from('same payload');
  writeFileSync(join(objDir, '0.plain'), plainBytes, { mode: 0o600 });
  writeFileSync(join(objDir, '0.aes'), sealAes(key, plainBytes), { mode: 0o600 });
  assert.throws(() => contentFileExists(join(objDir, '0')), /decrypt-legacy-vault\.mjs/);
  assert.throws(() => readContentFile(join(objDir, '0')), /decrypt-legacy-vault\.mjs/);

  // Conflicting .plain + .aes fails closed in migrator without removing either file.
  writeFileSync(join(objDir, '0.plain'), Buffer.from('different payload'), { mode: 0o600 });
  assert.throws(() => decryptLegacyVault({ dataDir: dir, keyHex }), /Conflicting \.plain and \.aes/);
  assert.equal(existsSync(join(objDir, '0.aes')), true);
  assert.equal(existsSync(join(objDir, '0.plain')), true);

  // Restoring identical .plain lets migrator deduplicate and clear residual SQLite rows.
  writeFileSync(join(objDir, '0.plain'), plainBytes, { mode: 0o600 });
  const converted = decryptLegacyVault({ dataDir: dir, keyHex });
  assert.equal(converted.filesConverted, 1);
  assert.equal(converted.rowsConverted, 1);
  assert.equal(existsSync(join(objDir, '0.aes')), false);
  assert.deepEqual(readFileSync(join(objDir, '0.plain')), plainBytes);

  const reopened = new Store(dir);
  t.after(() => reopened.close());
  const row = reopened.db.prepare('SELECT input_json FROM task_records WHERE id=?').get(taskId);
  assert.deepEqual(decodeMemoryPrivate(reopened, String(row.input_json)), { prompt: 'residual task' });
});

test('migrator rejects SQLite sidecar links and ignores ordinary native-app working/*.aes files', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-legacy-sidecar-'));
  const outside = mkdtempSync(join(tmpdir(), 'mote-legacy-outside-'));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  });

  const key = randomBytes(32);
  const keyHex = key.toString('hex');
  const initial = new Store(dir);
  initial.close();

  // Ordinary workspace file ending in .aes under native-applications/<id>/working/ must NOT be touched.
  const identity = 'd'.repeat(64);
  const genToken = randomUUID();
  const workingFile = join(dir, 'native-applications', identity, 'working', 'workspace', 'report.aes');
  const genDir = join(dir, 'native-applications', identity, 'generations', genToken);
  mkdirSync(join(dir, 'native-applications', identity, 'working', 'workspace'), { recursive: true, mode: 0o700 });
  mkdirSync(genDir, { recursive: true, mode: 0o700 });
  writeFileSync(workingFile, 'not-mote-ciphertext', { mode: 0o600 });
  writeFileSync(join(genDir, 'manifest.aes'), sealAes(key, Buffer.from('{"version":1}')), { mode: 0o600 });

  // Symlink / dangling symlink / hardlink on SQLite sidecars must fail closed before opening DB.
  const target = join(outside, 'external-wal');
  writeFileSync(target, 'outside-wal');
  const walPath = join(dir, 'mote.sqlite-wal');
  rmSync(walPath, { force: true });
  symlinkSync(target, walPath);
  assert.throws(() => decryptLegacyVault({ dataDir: dir, keyHex }), /ordinary private file/);
  rmSync(walPath, { force: true });
  symlinkSync(join(outside, 'dangling-target'), walPath);
  assert.throws(() => decryptLegacyVault({ dataDir: dir, keyHex }), /ordinary private file/);
  rmSync(walPath, { force: true });
  linkSync(target, walPath);
  assert.throws(() => decryptLegacyVault({ dataDir: dir, keyHex }), /ordinary private file/);
  rmSync(walPath, { force: true });

  // Now migration succeeds: sealed generation file is converted, working/workspace/report.aes is untouched.
  const res = decryptLegacyVault({ dataDir: dir, keyHex });
  assert.equal(res.filesConverted, 1);
  assert.equal(readFileSync(workingFile, 'utf8'), 'not-mote-ciphertext');
  assert.equal(existsSync(join(genDir, 'manifest.aes')), false);
  assert.equal(readFileSync(join(genDir, 'manifest.plain'), 'utf8'), '{"version":1}');

  // Legacy native-application .aes backup manifest points directly to decrypt-legacy-vault.mjs.
  const fakeBackup = mkdtempSync(join(tmpdir(), 'mote-legacy-natbak-'));
  t.after(() => rmSync(fakeBackup, { recursive: true, force: true }));
  const dbBytes = readFileSync(join(dir, 'mote.sqlite'));
  writeFileSync(join(fakeBackup, 'mote.sqlite'), dbBytes);
  const sha = bytes => createHash('sha256').update(bytes).digest('hex');
  writeFileSync(
    join(fakeBackup, 'backup-manifest.json'),
    JSON.stringify({
      version: 1,
      storageEpoch: 7,
      checksums: {
        'mote.sqlite': sha(dbBytes),
        [`native-applications/${identity}/generations/${genToken}/manifest.aes`]: sha(dbBytes),
      },
    }),
  );
  await assert.rejects(verifiedBackup(fakeBackup), /decrypt-legacy-vault\.mjs/);
});

test('delegation events prefixed with aes: or json:, multi-chunk/empty streaming files, and Dockerfile script inventory work cleanly', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mote-legacy-edge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const key = randomBytes(32);
  const keyHex = key.toString('hex');
  const initial = new Store(dir);

  // Seed empty (0-byte) and multi-chunk (>128 KiB) .aes files to verify true streaming AES-GCM.
  const emptyDir = join(dir, 'files', 'objects', 'e'.repeat(64));
  const largeDir = join(dir, 'files', 'objects', 'f'.repeat(64));
  mkdirSync(emptyDir, { recursive: true, mode: 0o700 });
  mkdirSync(largeDir, { recursive: true, mode: 0o700 });
  const largePayload = randomBytes(200 * 1024 + 17);
  writeFileSync(join(emptyDir, '0.aes'), sealAes(key, Buffer.alloc(0)), { mode: 0o600 });
  writeFileSync(join(largeDir, '0.aes'), sealAes(key, largePayload), { mode: 0o600 });

  // Seed a legacy delegation work plus encrypted, json:-enveloped, and legacy raw delegation_events rows.
  const { AgentYieldError } = await import('@mote/agent');
  const { DelegationRuntime } = await import('../apps/server/src/delegation-runtime.js');
  const { ExecutionEngine } = await import('../apps/server/src/execution-engine.js');
  const seedEngine = new ExecutionEngine(initial);
  const seedRuntime = new DelegationRuntime(initial, seedEngine, { autoPump: false });
  seedRuntime.registerCoordinator({ id: 'seed-coord', execute: async () => 'done' });
  seedRuntime.start({ id: 'w-edge', profileId: 'seed-coord', goal: 'edge', input: {}, allowedCapabilities: [] });
  await seedRuntime.close();
  await seedEngine.close();
  initial.db.prepare("UPDATE delegation_works SET events_json='[]' WHERE id=?").run('w-edge');
  initial.db.exec('CREATE TABLE IF NOT EXISTS delegation_events(id INTEGER PRIMARY KEY AUTOINCREMENT, work_id TEXT NOT NULL, type TEXT NOT NULL, message TEXT, unit_id TEXT, at TEXT NOT NULL)');
  for (const literal of ['aes:status', 'json:not-json']) {
    const sealed = 'aes:' + sealAes(key, Buffer.from(JSON.stringify(literal))).toString('base64');
    initial.db.prepare('INSERT INTO delegation_events(work_id,type,message,unit_id,at) VALUES(?,?,?,?,?)')
      .run('w-edge', 'work.waiting', sealed, null, '2026-01-01T00:00:00Z');
  }
  for (const legacyValue of ['json:"legacy-envelope"', 'ordinary legacy text', 'null', '{}', '']) {
    initial.db.prepare('INSERT INTO delegation_events(work_id,type,message,unit_id,at) VALUES(?,?,?,?,?)')
      .run('w-edge', 'work.waiting', legacyValue, null, '2026-01-01T00:00:01Z');
  }
  initial.close();

  const migrated = decryptLegacyVault({ dataDir: dir, keyHex });
  assert.equal(migrated.filesConverted, 2);
  assert.equal(migrated.rowsConverted, 2);
  assert.deepEqual(readFileSync(join(emptyDir, '0.plain')), Buffer.alloc(0));
  assert.deepEqual(readFileSync(join(largeDir, '0.plain')), largePayload);

  // Reopening EvidenceStore and reading through DelegationRuntime.get() must migrate
  // and decode legacy `aes:`/`json:` rows, `json:` envelopes, and raw text compatibly.
  const reopened = new Store(dir);
  t.after(() => reopened.close());
  const rawMigrated = reopened.db
    .prepare('SELECT message FROM delegation_events WHERE work_id=? ORDER BY id')
    .all('w-edge')
    .map(r => String(r.message));
  assert.deepEqual(rawMigrated.slice(0, 2), ['json:"aes:status"', 'json:"json:not-json"']);
  const engine = new ExecutionEngine(reopened);
  const runtime = new DelegationRuntime(reopened, engine, { autoPump: false });
  t.after(async () => { await runtime.close(); await engine.close(); });
  const edgeWork = runtime.get('w-edge');
  assert.deepEqual(
    edgeWork.events.map(e => e.message),
    ['aes:status', 'json:not-json', 'legacy-envelope', 'ordinary legacy text', 'null', '{}', undefined],
  );

  // New DelegationRuntime writes with `aes:`, `json:`, and empty messages must round-trip and reopen cleanly.
  runtime.register({
    id: 'fixture',
    version: '1',
    description: 'Generated fixture',
    execute: async () => ({ value: 'ok' }),
  });
  runtime.registerCoordinator({
    id: 'test-coord',
    execute: async ({ work, controls }) => {
      if (!work.units.length) {
        await controls.execute('delegation_submit', {
          units: [
            { id: 'u1', capabilityId: 'fixture', title: 'json:not-json', goal: 'test', input: {} },
            { id: 'u2', capabilityId: 'fixture', title: 'null', goal: 'test', input: {} },
          ],
        });
        await controls.execute('delegation_yield', { mode: 'all', message: 'aes:status' });
        throw new AgentYieldError();
      }
      return 'done';
    },
  });
  runtime.start({ id: 'w-live', profileId: 'test-coord', goal: 'test', input: {}, allowedCapabilities: ['fixture'] });
  let loaded = runtime.get('w-live');
  for (let i = 0; i < 50 && !['succeeded', 'failed', 'cancelled', 'stale'].includes(loaded.status); i++) {
    await runtime.tick();
    loaded = runtime.get('w-live');
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.equal(loaded.status, 'succeeded');
  assert.ok(loaded.events.some(e => e.message === 'aes:status'));
  assert.ok(loaded.events.some(e => e.message === 'json:not-json'));
  assert.ok(loaded.events.some(e => e.message === 'null'));
  const rawLiveMessages = JSON.parse(String(reopened.db.prepare('SELECT events_json FROM delegation_works WHERE id=?').get('w-live').events_json))
    .filter(event => event.message !== undefined)
    .map(event => event.message);
  assert.deepEqual(rawLiveMessages, ['json:not-json', 'null', 'aes:status']);
  await runtime.close();
  await engine.close();
  reopened.close();

  // Reopen Store again to prove live `aes:status` event never trips the legacy startup guard.
  const reopenedAgain = new Store(dir);
  t.after(() => reopenedAgain.close());

  // Verify Dockerfile ships ops/decrypt-legacy-vault.mjs and legacy-encryption-check.mjs in both core and deploy-cli stages.
  const dockerfile = readFileSync(fileURLToPath(new URL('../Dockerfile', import.meta.url)), 'utf8');
  const stages = dockerfile.split(/^FROM /m);
  const coreStage = stages.find(s => /^node:.* AS core\b/.test(s)) ?? '';
  const deployCliStage = stages.find(s => /^node:.* AS deploy-cli\b/.test(s)) ?? '';
  assert.ok(coreStage.includes('ops/decrypt-legacy-vault.mjs'));
  assert.ok(coreStage.includes('apps/server/src/legacy-encryption-check.mjs'));
  assert.ok(deployCliStage.includes('ops/decrypt-legacy-vault.mjs'));
  assert.ok(deployCliStage.includes('apps/server/src/legacy-encryption-check.mjs'));
});
