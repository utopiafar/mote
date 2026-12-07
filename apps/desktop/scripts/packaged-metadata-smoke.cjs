// Run with the packaged executable and ELECTRON_RUN_AS_NODE=1. No normal App, screen, calendar, or real Keychain.
const assert = require('node:assert/strict');
const { join, resolve } = require('node:path');
const { tmpdir } = require('node:os');
const { mkdtemp, mkdir, readFile, writeFile, rm } = require('node:fs/promises');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
function readSqliteRecordJson(queueDir, dbFilename, id) {
  const db = new DatabaseSync(join(queueDir, dbFilename), { readOnly: true });
  try {
    const row = db.prepare('SELECT record_json FROM records WHERE id = ?').get(id);
    assert(row && typeof row.record_json === 'string', `Expected SQLite record for ${id}`);
    return row.record_json;
  } finally {
    db.close();
  }
}
(async () => {
  const resources = resolve(process.argv[2]), asar = join(resources, 'app.asar');
  const packagedRequire = createRequire(join(asar, 'package.json'));
  const metadataPath = packagedRequire.resolve('@mote/shared/metadata'); assert(metadataPath.startsWith(asar + '/'), 'Metadata must load from the actual package');
  const { recordMetadataSchema } = packagedRequire('@mote/shared/metadata');
  assert(recordMetadataSchema.safeParse({ version: 1, observedAt: '2026-09-14T00:00:00Z', device: { model: 'Generated' } }).success);
  assert(!recordMetadataSchema.safeParse({ version: 1, observedAt: '2026-09-14T00:00:00Z', device: { serialNumber: 'forbidden' } }).success);
  const current = require(join(asar, 'dist/config.js')); const { DurableQueue } = require(join(asar, 'dist/queue.js')); const { QUEUE_DB_FILENAME } = require(join(asar, 'dist/queue-db.js'));
  const { NoteDraftStore } = require(join(asar, 'dist/note-draft.js')); const { collectionForApp } = require(join(asar, 'dist/app-collection.js'));
  const version = packagedRequire('./package.json').version;
  const directory = await mkdtemp(join(tmpdir(), 'mote-packaged-metadata-'));
  try {
    const config = { ...current.defaultConfig(), deviceName: 'Generated current format fixture', token: 'synthetic-old-token-not-keychain', appCollectionRules: {'dev.generated.private':{duration:false,screenshots:false,structured:false}}, masks: [{ x: 0, y: 0, width: .1, height: .1 }] };
    const secrets = { available: () => true, encrypt: value => Buffer.from(value).map(byte => byte ^ 71), decrypt: value => Buffer.from(value).map(byte => byte ^ 71).toString() };
    const oldStore = new current.ConfigStore(directory, secrets); await oldStore.save(config);
    const queueDir = join(directory, 'queue');
    const oldQueue = new DurableQueue(queueDir, config); await oldQueue.initialize();
    const screenshot = { id: randomUUID(), deviceId: config.deviceId, deviceName: config.deviceName, platform: 'macos', capturedAt: '2026-09-14T00:00:00Z', durationMs: 15000, appId: 'dev.generated.old', appName: 'Generated app', source: 'screen', imageMime: 'image/jpeg', ocrText: 'Generated old image envelope', privacy: { excluded: false, redacted: true, mode: 'local', reason: 'synthetic fixture mask' } };
    const jpegEnvelope = Buffer.from([255,216,255,224,0,4,77,84,255,217]); await oldQueue.enqueue(screenshot, jpegEnvelope);
    const oldDraft = new NoteDraftStore(join(directory, 'notes')); await oldDraft.initialize();
    const draft = { ...oldDraft.get(), text: '旧版合成草稿与准备记录 🧑🏽‍💻', mood: '合成心情', revision: 1 };
    await assert.rejects(oldDraft.submit(draft, config, 'macos', { enqueue: async event => { await oldQueue.enqueue(event); throw new Error('generated crash after queue write'); } }), /generated crash/);
    const normalize = archive => ({ ...archive, records: [...archive.records].sort((a,b) => a.event.id.localeCompare(b.event.id)) });
    const beforeArchive = normalize(await oldQueue.exportArchive()); const beforeEventRecords = new Map(); for (const record of beforeArchive.records) beforeEventRecords.set(record.event.id, readSqliteRecordJson(queueDir, QUEUE_DB_FILENAME, record.event.id));
    await oldQueue.close();
    const beforeDraft = await readFile(join(directory, 'notes/draft.json'));
    await mkdir(join(directory, 'models')); const modelFixture = Buffer.from('generated untouched model placeholder'); await writeFile(join(directory, 'models/model.fixture'), modelFixture);
    const store = new current.ConfigStore(directory, secrets), migrated = await store.load();
    assert.deepEqual(migrated.defaultCollection, {duration:true,screenshots:true,structured:true}); assert.deepEqual(migrated.appCollectionRules, config.appCollectionRules); assert.equal(migrated.metadataEnabled, true);
    assert.equal(migrated.deviceId, config.deviceId); assert.equal(migrated.token, config.token); assert.deepEqual(migrated.masks, config.masks); assert.deepEqual(migrated.appCollectionRules, config.appCollectionRules);
    assert.deepEqual(collectionForApp('dev.generated.private', migrated), {duration:false,screenshots:false,structured:false});
    const queue = new DurableQueue(queueDir, migrated); await queue.initialize(); assert.deepEqual(normalize(await queue.exportArchive()), beforeArchive); for (const [id, raw] of beforeEventRecords) assert.equal(readSqliteRecordJson(queueDir, QUEUE_DB_FILENAME, id), raw);
    const notes = new NoteDraftStore(join(directory, 'notes')); await notes.initialize(); assert.deepEqual(await readFile(join(directory, 'notes/draft.json')), beforeDraft); assert.equal(notes.get().prepared, true);
    await notes.submit(draft, migrated, 'macos', queue, async () => { throw new Error('Prepared note must never resample metadata'); }); assert.deepEqual(normalize(await queue.exportArchive()), beforeArchive); for (const [id, raw] of beforeEventRecords) assert.equal(readSqliteRecordJson(queueDir, QUEUE_DB_FILENAME, id), raw);
    await store.save(migrated); assert.equal((await store.load()).deviceId, config.deviceId); assert.deepEqual(await readFile(join(directory, 'models/model.fixture')), modelFixture);
    const savedConfig=await readFile(join(directory,'config.json'));
    await writeFile(join(directory,'config.json'),JSON.stringify({version:1,config}));
    await assert.rejects(store.load(),/Unsupported desktop storage format/);
    await writeFile(join(directory,'config.json'),savedConfig);
    const activity = { id: randomUUID(), deviceId: migrated.deviceId, deviceName: migrated.deviceName, platform: 'macos', capturedAt: '2026-09-14T00:01:00.000Z', durationMs: 0, appId: 'dev.generated.activity', appName: 'Generated activity', source: 'activity', privacy: { excluded: false, redacted: false, mode: 'none', collection: 'activity' }, metadata: { version: 1, observedAt: '2026-09-14T00:01:00Z', capture: { intervalMs: 15000 } } };
    await queue.enqueue(activity);
    await queue.enqueue({...activity,id:randomUUID(),capturedAt:'2026-09-14T00:01:15.000Z',durationMs:15000});
    await queue.close();
    const restarted = new DurableQueue(queueDir, migrated); await restarted.initialize(); assert.equal(restarted.stats().depth, 3);
    assert.deepEqual((await restarted.exportArchive()).records.find(record => record.event.id === activity.id).event, {...activity,stateSeries:{version:1,samples:[{at:activity.capturedAt,durationMs:0},{at:'2026-09-14T00:01:15.000Z',durationMs:15000}]}});
    await restarted.close();
    const helper = join(resources, 'native/mote-helper');
    assert(execFileSync('/usr/bin/nm', [helper], { encoding: 'utf8' }).includes('visibleWindowIdentities'), 'Production Swift window policy must be linked into packaged helper');
    const QRCode = require('qrcode'); const payload = 'mote-generated-qr-fixture-no-invitation'; const png = await QRCode.toBuffer(payload, { type: 'png', width: 256 });
    const decoded = JSON.parse(execFileSync(helper, ['qr'], { input: png, encoding: 'utf8', timeout: 15000 })); assert.deepEqual(decoded.payloads, [payload]);
    const { inspectBundle } = require(join(asar, 'dist/update-install.js'));
    const development=Boolean(packagedRequire('./package.json').moteDevelopment);
    const inspect=()=>inspectBundle(join(resources,'native/mote-updater'),resolve(resources,'../..'),version,process.arch);
    if(development)await assert.rejects(inspect,{message:'UPDATE_BUNDLE_INVALID'});else await inspect();
    const result = { ok: true, version, packagedExecutableNodeMode: true, metadataSubpathResolvedInsideAsar: true, strictSchemaAndActivityQueue: true, nativeWindowPolicyLinked: true, packagedNativeQrFixture: true, nativeUpdaterIdentity: true, desktopStorageFormat:4, configDeviceTokenPrivacyPreserved: true, currentDefaults: { defaultCollection: migrated.defaultCollection, metadataEnabled: migrated.metadataEnabled }, oldQueueBytesAndPreparedDraftPreserved: true, preparedRetryNoDuplicateOrNewMetadata: true, syntheticModelUnchanged: true, realKeychainUsed: false, normalAppStarted: false, personalScreensOrCalendarRead: false, qwenExecuted: false };
    if (process.argv[4]) await writeFile(process.argv[4], JSON.stringify(result, null, 2), { mode: 0o600 }); process.stdout.write(JSON.stringify(result) + '\n');
  } finally { await rm(directory, { recursive: true, force: true }); }
})().catch(error => { process.stderr.write('Packaged metadata fixture failed: ' + error.message + '\n'); process.exitCode = 1; });
