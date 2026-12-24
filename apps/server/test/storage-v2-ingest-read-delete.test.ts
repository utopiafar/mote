import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { installPgEpoch8Schema, listInstalledPgTables } from '../src/pg-schema.js';
import { createTestPgDatabase } from './helpers/pg-test-harness.js';
import { assertNativeSearchIndexes, expectedTables } from './helpers/pg-catalog.js';
import { IngestPipeline } from '../src/ingest-pipeline.js';
import { ContextReadService } from '../src/context-read-service.js';
import { DeletionService } from '../src/deletion-service.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

// The old <=40 bound covered only the stand-alone ingest installer. Epoch 8
// installs every domain together, with an exact inventory and no FTS triggers.
test('T4-1-01 pristine Epoch 8 schema has only declared tables and rejects queue/dirty output kinds', async () => {
  const {db,close} = await createTestPgDatabase({empty:true});
  try {
    await installPgEpoch8Schema(db);
    assert.deepEqual((await listInstalledPgTables(db)).sort(), expectedTables);
    await assertNativeSearchIndexes(db);

    const pipeline = new IngestPipeline(db);
    const item = await pipeline.ingest({
      modality: 'document',
      sourceId: 'src-notes',
      sourceKind: 'notes',
      externalId: 'n1',
      revision: '1',
      deviceId: 'dev-1',
      platform: 'macos',
      observedAt: '2026-10-10T10:00:00.000Z',
      title: 'Note',
      text: 'Hello',
    });

    // Application-level rejection
    for (const forbidden of ['ctx_dirty', 'source_pipeline_work', 'perception_job', 'gc_lease']) {
      await assert.rejects(
        () => pipeline.recordOutput({ itemId: item.id, kind: forbidden as never, contentText: '' }),
        /Disallowed item_outputs kind/,
      );
      await assert.rejects(db.run('INSERT INTO item_outputs(id,item_id,kind) VALUES($1,$2,$3)',
        [randomUUID(), item.id, forbidden]), {code:'23514', constraint:'item_outputs_kind_check'});
    }
  } finally {
    await close();
  }
});

// Fresh and already-populated installations replace the v2-clean/v1-overlay pair.
for (const mode of ['fresh', 'reinstall'] as const) {
  test(`T4-1-02 cross-source dedup, pre-provided transcripts, incremental conversation, and fused text (${mode})`, async () => {
    const {db,close} = await createTestPgDatabase({empty:mode==='fresh'});
    try {
      if(mode==='reinstall') await db.run("INSERT INTO runtime_state(key,value) VALUES('generated','survives')");
      await installPgEpoch8Schema(db);
      if(mode==='reinstall') assert.equal((await db.get("SELECT value FROM runtime_state WHERE key='generated'"))?.value,'survives');

      const pipeline = new IngestPipeline(db, {
        getOwnerIdentity: () => ({
          canonicalName: 'Lin Owner',
          aliases: ['Lin'],
          phoneNumbers: ['13900139000'],
        }),
      });
      const reader = new ContextReadService(db);

      const audioHash = sha('fake-pcm-call-recording-bytes');
      // 1. Static ZIP upload arrives FIRST
      const zipRes = await pipeline.ingest({
        modality: 'blob',
        sourceId: 'src-zip',
        sourceKind: 'upload',
        externalId: 'zip/Alice(13800138000)_20260501143022.mp3',
        revision: '1',
        deviceId: 'web-1',
        platform: 'import',
        observedAt: '2026-10-10T10:00:00.000Z',
        modifiedAt: '2026-05-01T06:30:22.000Z',
        deviceTimeZone: 'UTC',
        title: 'Alice(13800138000)_20260501143022.mp3',
        blob: { assetHash: audioHash, sizeBytes: 4096, mimeType: 'audio/mpeg', fileName: 'Alice(13800138000)_20260501143022.mp3' },
      });
      assert.equal(zipRes.created, true);
      assert.equal(zipRes.shadowed, false);
      assert.equal(zipRes.needsAsr, true);
      assert.equal(zipRes.timeBasis, 'inferred');
      assert.equal(zipRes.occurredAt, '2026-05-01T14:30:22.000Z');

      // 2. Android synced local-files copy arrives SECOND -> outranks upload and demotes zip copy!
      const syncRes = await pipeline.ingest({
        modality: 'blob',
        sourceId: 'src-android',
        sourceKind: 'local-files',
        externalId: 'Recordings/Alice(13800138000)_20260501143022.mp3',
        revision: '1',
        deviceId: 'phone-1',
        platform: 'android',
        observedAt: '2026-10-10T10:05:00.000Z',
        deviceTimeZone: 'UTC',
        title: 'Alice(13800138000)_20260501143022.mp3',
        blob: { assetHash: audioHash, sizeBytes: 4096, mimeType: 'audio/mpeg', fileName: 'Alice(13800138000)_20260501143022.mp3' },
      });
      assert.equal(syncRes.shadowed, false);
      assert.deepEqual(syncRes.promotedSiblingIds, [zipRes.id]);
      assert.equal(syncRes.shouldProcess, true);

      // 3. Re-uploading a 3rd copy from another import stays immediately shadowed & skips ASR
      const dupRes = await pipeline.ingest({
        modality: 'blob',
        sourceId: 'src-import-2',
        sourceKind: 'import',
        externalId: 'copy.mp3',
        revision: '1',
        deviceId: 'web-1',
        platform: 'import',
        observedAt: '2026-10-10T10:06:00.000Z',
        title: 'copy.mp3',
        blob: { assetHash: audioHash, sizeBytes: 4096, mimeType: 'audio/mpeg' },
      });
      assert.equal(dupRes.shadowed, true);
      assert.equal(dupRes.canonicalItemId, syncRes.id);
      assert.equal(dupRes.shouldProcess, false);
      assert.equal(dupRes.needsAsr, false);

      // ContextReadService collapses to 1 canonical copy by default, while provenance exposes all 3
      assert.equal((await reader.query({ modalities: ['blob'] })).length, 1);
      assert.equal((await reader.query({ modalities: ['blob'] }))[0]!.id, syncRes.id);
      const prov = (await reader.listProvenance(zipRes.id));
      assert.equal(prov.length, 3);
      assert.deepEqual(prov.map(p => p.sourceId).sort(), ['src-android', 'src-import-2', 'src-zip']);

      // 4. Cloud recording with pre-provided transcript skips ASR and is immediately searchable
      const cloudRes = await pipeline.ingest({
        modality: 'blob',
        sourceId: 'src-feishu-rec',
        sourceKind: 'feishu-recordings',
        externalId: 'rec-99',
        revision: '1',
        deviceId: 'central',
        platform: 'import',
        observedAt: '2026-10-10T11:00:00.000Z',
        title: 'Weekly sync',
        blob: {
          assetHash: sha('cloud-audio'),
          sizeBytes: 1024,
          mimeType: 'audio/m4a',
          transcript: { text: 'We agreed to ship the unified storage engine on Friday.', language: 'en' },
        },
      });
      assert.equal(cloudRes.needsAsr, false);
      assert.equal((await reader.searchFts('unified storage engine')).some(i => i.id === cloudRes.id), true);

      // 5. PDF receipt gets derived document_text output -> immediately folded into content_text & FTS
      const pdfRes = await pipeline.ingest({
        modality: 'blob',
        sourceId: 'src-mac-files',
        sourceKind: 'local-files',
        externalId: 'receipts/invoice-42.pdf',
        revision: '1',
        deviceId: 'mac-1',
        platform: 'macos',
        observedAt: '2026-10-10T12:00:00.000Z',
        modifiedAt: '2026-10-08T12:00:00.000Z',
        title: 'invoice-42.pdf',
        blob: { assetHash: sha('pdf-bytes'), sizeBytes: 500, mimeType: 'application/pdf', fileName: 'invoice-42.pdf' },
      });
      assert.equal(pdfRes.timeBasis, 'inferred');
      assert.equal(pdfRes.timeSource, 'file.modifiedAt');
      assert.equal((await reader.getById(pdfRes.id))!.contentText, '');
      await pipeline.recordOutput({ itemId: pdfRes.id, kind: 'document_text', contentText: 'Merchant: Blue Bottle Coffee Total: $18.50' });
      assert.match((await reader.getById(pdfRes.id))!.contentText, /Blue Bottle Coffee/);
      assert.equal((await reader.searchFts('Blue Bottle')).some(i => i.id === pdfRes.id), true);

      // 6. Semantic fingerprint dedup across calendar sources
      const cal1 = await pipeline.ingest({
        modality: 'event',
        sourceId: 'src-gcal',
        sourceKind: 'google-calendar',
        externalId: 'evt-1',
        revision: '1',
        deviceId: 'central',
        platform: 'import',
        observedAt: '2026-10-10T08:00:00.000Z',
        semanticFingerprint: 'ical:uid-12345',
        title: 'Design Review',
        event: { kind: 'calendar', start: '2026-10-11T09:00:00.000Z', end: '2026-10-11T10:00:00.000Z' },
      });
      const cal2 = await pipeline.ingest({
        modality: 'event',
        sourceId: 'src-lark',
        sourceKind: 'lark',
        externalId: 'evt-lark-1',
        revision: '1',
        deviceId: 'central',
        platform: 'import',
        observedAt: '2026-10-10T08:01:00.000Z',
        semanticFingerprint: 'ical:uid-12345',
        title: 'Design Review',
        event: { kind: 'calendar', start: '2026-10-11T09:00:00.000Z', end: '2026-10-11T10:00:00.000Z' },
      });
      assert.equal(cal1.shadowed, false);
      assert.equal(cal2.shadowed, true);
      assert.equal(cal2.canonicalItemId, cal1.id);

      // 7. Incremental append-only conversation merges turns & binds ownerRole
      await pipeline.upsertSource({ id: 'src-slack', kind: 'slack', ownerAccount: { id: 'U-OWNER', name: 'Lin Owner' } });
      const conv1 = await pipeline.ingest({
        modality: 'conversation',
        sourceId: 'src-slack',
        sourceKind: 'slack',
        externalId: 'thread-7',
        revision: '1',
        deviceId: 'central',
        platform: 'import',
        observedAt: '2026-10-10T13:00:00.000Z',
        title: 'Thread 7',
        participants: [{ id: 'U-OWNER', role: 'unknown' }, { id: 'U-BOB', name: 'Bob', role: 'unknown' }],
        conversation: {
          threadId: 'thread-7',
          appendOnly: true,
          turns: [{ id: 't1', speaker: 'Bob', speakerRole: 'other', text: 'First line', occurredAt: '2026-10-10T12:55:00.000Z', order: { entry: 1, event: 0 } }],
        },
      });
      assert.equal(conv1.ownerRole, 'participant');
      const conv2 = await pipeline.ingest({
        modality: 'conversation',
        sourceId: 'src-slack',
        sourceKind: 'slack',
        externalId: 'thread-7',
        revision: '2',
        deviceId: 'central',
        platform: 'import',
        observedAt: '2026-10-10T13:01:00.000Z',
        title: 'Thread 7',
        conversation: {
          threadId: 'thread-7',
          appendOnly: true,
          turns: [{ id: 't2', speaker: 'Lin', speakerRole: 'owner', text: 'Second line', occurredAt: '2026-10-10T13:00:30.000Z', order: { entry: 2, event: 0 } }],
        },
      });
      assert.equal(conv2.id, conv1.id);
      assert.equal(conv2.updated, true);
      const convView = (await reader.getById(conv1.id))!;
      assert.match(convView.contentText, /First line/);
      assert.match(convView.contentText, /Second line/);
    } finally {
      await close();
    }
  });
}

test('T4-1-03 ContextReadService enforces excludedSourceIds, device exclusion, and global background OFF switch', async () => {
  const {db,close} = await createTestPgDatabase();
  try {
    const pipeline = new IngestPipeline(db);
    let bgAuthorized = true;
    const reader = new ContextReadService(db, {
      getExcludedSourceIds: () => ['src-secret', 'device:dev-private'],
      isBackgroundAuthorized: () => bgAuthorized,
    });

    const a = await pipeline.ingest({ modality: 'document', sourceId: 'src-ok', sourceKind: 'notes', externalId: '1', revision: '1', deviceId: 'dev-1', platform: 'macos', observedAt: '2026-10-10T10:00:00.000Z', title: 'Public note', text: 'needle alpha' });
    await pipeline.ingest({ modality: 'document', sourceId: 'src-secret', sourceKind: 'notes', externalId: '2', revision: '1', deviceId: 'dev-1', platform: 'macos', observedAt: '2026-10-10T10:01:00.000Z', title: 'Secret note', text: 'needle beta' });
    await pipeline.ingest({ modality: 'document', sourceId: 'src-dev', sourceKind: 'screen', externalId: '3', revision: '1', deviceId: 'dev-private', platform: 'android', observedAt: '2026-10-10T10:02:00.000Z', title: 'Private screen', text: 'needle gamma' });
    await pipeline.ingest({ modality: 'document', sourceId: 'src-ok', sourceKind: 'notes', externalId: '4', revision: '1', deviceId: 'dev-1', platform: 'macos', observedAt: '2026-10-10T10:03:00.000Z', title: 'Flagged note', text: 'needle delta', privacyExcluded: true });

    assert.deepEqual((await reader.query()).map(i => i.id), [a.id]);
    assert.deepEqual((await reader.searchFts('needle')).map(i => i.id), [a.id]);

    bgAuthorized = false;
    assert.deepEqual((await reader.query({ mode: 'background' })), []);
    assert.deepEqual((await reader.searchFts('needle', { mode: 'background' })), []);
    assert.equal((await reader.getById(a.id, { mode: 'background' })), undefined);
    // Interactive mode remains readable
    assert.deepEqual((await reader.query({ mode: 'interactive' })).map(i => i.id), [a.id]);
  } finally {
    await close();
  }
});

test('T4-1-04 DeletionService handles soft/restore, sibling promotion, evidence_links, memory retirement, and asset GC', async () => {
  const {db,close} = await createTestPgDatabase();
  try {
    const pipeline = new IngestPipeline(db);
    const reader = new ContextReadService(db);
    const deleter = new DeletionService(db);

    const sharedHash = sha('shared-audio');
    const uniqueHash = sha('unique-doc');
    const primary = await pipeline.ingest({ modality: 'blob', sourceId: 's1', sourceKind: 'local-files', externalId: 'a.mp3', revision: '1', deviceId: 'd1', platform: 'android', observedAt: '2026-10-10T10:00:00.000Z', title: 'a.mp3', blob: { assetHash: sharedHash, sizeBytes: 100 } });
    const backup = await pipeline.ingest({ modality: 'blob', sourceId: 's2', sourceKind: 'upload', externalId: 'a.mp3', revision: '1', deviceId: 'd2', platform: 'import', observedAt: '2026-10-10T10:01:00.000Z', title: 'a.mp3', blob: { assetHash: sharedHash, sizeBytes: 100 } });
    const other = await pipeline.ingest({ modality: 'blob', sourceId: 's3', sourceKind: 'local-files', externalId: 'b.pdf', revision: '1', deviceId: 'd1', platform: 'macos', observedAt: '2026-10-10T10:02:00.000Z', title: 'b.pdf', blob: { assetHash: uniqueHash, sizeBytes: 200 } });

    await pipeline.recordOutput({ itemId: other.id, kind: 'document_text', contentText: 'Orphaned pdf text' });
    await db.run("INSERT INTO memories(id,status,title,statement,created_at,updated_at) VALUES('mem-sole','active','Sole','Only from other','2026-10-10T10:00:00Z','2026-10-10T10:00:00Z')");
    await db.run("INSERT INTO memories(id,status,title,statement,created_at,updated_at) VALUES('mem-shared','active','Shared','From two','2026-10-10T10:00:00Z','2026-10-10T10:00:00Z')");
    await pipeline.addEvidenceLink({ ownerType: 'memory', ownerId: 'mem-sole', targetType: 'item', targetId: other.id });
    await pipeline.addEvidenceLink({ ownerType: 'memory', ownerId: 'mem-shared', targetType: 'item', targetId: other.id });
    await pipeline.addEvidenceLink({ ownerType: 'memory', ownerId: 'mem-shared', targetType: 'item', targetId: backup.id });

    // Soft delete primary -> backup promoted to canonical
    const soft = await deleter.softDeleteItem(primary.id);
    assert.equal(soft.deleted, true);
    assert.equal(soft.promotedItemId, backup.id);
    assert.equal((await reader.getById(backup.id))!.canonicalItemId, null);

    // Restore primary
    assert.equal(await deleter.restoreItem(primary.id), true);
    assert.ok((await reader.getById(primary.id)));

    // Hard delete primary -> shared asset NOT freed because backup still references it
    const hardPrimary = await deleter.hardDeleteItem(primary.id, { gcAssets: true, retireMemories: true });
    assert.deepEqual(hardPrimary.freedAssetHashes, []);

    // Hard delete other -> unique asset freed, mem-sole retired, mem-shared stays active
    const hardOther = await deleter.hardDeleteItem(other.id, { gcAssets: true, retireMemories: true });
    assert.deepEqual(hardOther.freedAssetHashes, [uniqueHash]);
    assert.deepEqual(hardOther.retiredMemoryIds, ['mem-sole']);
    assert.equal(hardOther.removedEvidenceLinks, 2);
    assert.equal((await db.get("SELECT status FROM memories WHERE id='mem-shared'") as { status: string }).status, 'active');
    assert.equal((await reader.getOutputs(other.id, { currentOnly: false })).length, 0);
    assert.deepEqual((await reader.searchFts('Orphaned pdf')), []);

    // Hard delete backup -> shared asset now freed
    const hardBackup = await deleter.hardDeleteItem(backup.id, { gcAssets: true });
    assert.deepEqual(hardBackup.freedAssetHashes, [sharedHash]);
    assert.deepEqual(hardBackup.retiredMemoryIds, ['mem-shared']);
    assert.equal(hardBackup.removedEvidenceLinks, 1);
  } finally {
    await close();
  }
});

test('concurrent item removals cannot each rely on the other link, and privacy forget revokes every dependent', async t => {
  const {db,close} = await createTestPgDatabase();
  t.after(close);
  const pipeline = new IngestPipeline(db);
  const deletion = new DeletionService(db);
  const original = (key:string) => pipeline.ingest({
    modality:'document', sourceId:'generated', sourceKind:'notes', externalId:key, revision:'1',
    deviceId:'generated', platform:'macos', observedAt:'2026-10-10T10:00:00Z', title:key, text:key,
  });
  const share = async (ownerId:string, targets:string[], frozen=false) => {
    await db.run('INSERT INTO memories(id,json) VALUES($1,$2)',[ownerId,frozen?{evidenceIds:targets}:{}]);
    for(const targetId of targets)await pipeline.addEvidenceLink({ownerType:'memory',ownerId,targetType:'item',targetId});
  };
  const {id:a}=await original('a'),{id:b}=await original('b');
  await share('corroborated',[a,b]);
  const both=await Promise.all([deletion.hardDeleteItem(a),deletion.hardDeleteItem(b)]);
  assert.deepEqual(both.flatMap(r=>r.retiredMemoryIds),['corroborated']);
  assert.deepEqual(both.map(r=>r.removedEvidenceLinks),[1,1]);

  const {id:c}=await original('c'),{id:d}=await original('d'),{id:e}=await original('e');
  await share('frozen',[c,d],true);
  await share('sensitive',[d,e]);
  assert.deepEqual((await deletion.hardDeleteItem(c)).retiredMemoryIds,['frozen']);
  assert.deepEqual((await deletion.privacyForget({itemIds:[e]})).retiredMemoryIds,['sensitive']);
  assert.deepEqual(await db.all('SELECT id FROM memories'),[]);
  assert.deepEqual(await db.all("SELECT owner_id FROM evidence_links WHERE owner_type='memory'"),[]);
  assert.deepEqual(await db.all('SELECT id FROM items'),[{id:d}]);
});
