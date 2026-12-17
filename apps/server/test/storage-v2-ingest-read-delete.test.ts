import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { installV2CoreOverlay, installV2StorageSchema } from '../src/unified-storage.js';
import { IngestPipeline } from '../src/ingest-pipeline.js';
import { ContextReadService } from '../src/context-read-service.js';
import { DeletionService } from '../src/deletion-service.js';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

test('T4-1-01 pristine v2 schema stays <= 40 tables, < 15 triggers (FTS-only), and blocks queue/dirty kinds in item_outputs', () => {
  const db = new DatabaseSync(':memory:');
  try {
    installV2StorageSchema(db);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>;
    const triggers = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").all() as Array<{ name: string }>;
    const userTables = tables.filter(t => !t.name.startsWith('items_fts_') && t.name !== 'sqlite_sequence');
    assert.ok(tables.length <= 40, `expected <= 40 total tables, got ${tables.length}: ${tables.map(t => t.name).join(',')}`);
    assert.ok(userTables.length <= 30, `expected <= 30 user tables, got ${userTables.length}`);
    assert.equal(triggers.length, 3, `expected 3 FTS5 triggers, got ${triggers.length}: ${triggers.map(t => t.name).join(',')}`);

    const pipeline = new IngestPipeline(db, { skipOverlay: true });
    const item = pipeline.ingest({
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
      assert.throws(
        () => pipeline.recordOutput({ itemId: item.id, kind: forbidden as never, contentText: '' }),
        /Disallowed item_outputs kind/,
      );
      // SQLite CHECK constraint rejection even on raw SQL
      assert.throws(() => {
        db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,?,'1','','{}',1,'2026-10-10T10:00:00.000Z','2026-10-10T10:00:00.000Z')")
          .run(randomUUID(), item.id, forbidden);
      });
    }
  } finally {
    db.close();
  }
});

for (const mode of ['v2-clean', 'v1-overlay'] as const) {
  test(`T4-1-02 cross-source dedup, pre-provided transcripts, incremental conversation, and fused text (${mode})`, () => {
    const db = new DatabaseSync(':memory:');
    try {
      if (mode === 'v2-clean') installV2StorageSchema(db);
      else installV2CoreOverlay(db);

      const pipeline = new IngestPipeline(db, {
        skipOverlay: mode === 'v2-clean',
        getOwnerIdentity: () => ({
          canonicalName: 'Lin Owner',
          aliases: ['Lin'],
          phoneNumbers: ['13900139000'],
        }),
      });
      const reader = new ContextReadService(db);

      const audioHash = sha('fake-pcm-call-recording-bytes');
      // 1. Static ZIP upload arrives FIRST
      const zipRes = pipeline.ingest({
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
      const syncRes = pipeline.ingest({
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
      const dupRes = pipeline.ingest({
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
      assert.equal(reader.query({ modalities: ['blob'] }).length, 1);
      assert.equal(reader.query({ modalities: ['blob'] })[0]!.id, syncRes.id);
      const prov = reader.listProvenance(zipRes.id);
      assert.equal(prov.length, 3);
      assert.deepEqual(prov.map(p => p.sourceId).sort(), ['src-android', 'src-import-2', 'src-zip']);

      // 4. Cloud recording with pre-provided transcript skips ASR and is immediately searchable
      const cloudRes = pipeline.ingest({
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
      assert.equal(reader.searchFts('unified storage engine').some(i => i.id === cloudRes.id), true);

      // 5. PDF receipt gets derived document_text output -> immediately folded into content_text & FTS
      const pdfRes = pipeline.ingest({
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
      assert.equal(reader.getById(pdfRes.id)!.contentText, '');
      pipeline.recordOutput({ itemId: pdfRes.id, kind: 'document_text', contentText: 'Merchant: Blue Bottle Coffee Total: $18.50' });
      assert.match(reader.getById(pdfRes.id)!.contentText, /Blue Bottle Coffee/);
      assert.equal(reader.searchFts('Blue Bottle').some(i => i.id === pdfRes.id), true);

      // 6. Semantic fingerprint dedup across calendar sources
      const cal1 = pipeline.ingest({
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
      const cal2 = pipeline.ingest({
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
      pipeline.upsertSource({ id: 'src-slack', kind: 'slack', ownerAccount: { id: 'U-OWNER', name: 'Lin Owner' } });
      const conv1 = pipeline.ingest({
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
      const conv2 = pipeline.ingest({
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
      const convView = reader.getById(conv1.id)!;
      assert.match(convView.contentText, /First line/);
      assert.match(convView.contentText, /Second line/);
    } finally {
      db.close();
    }
  });
}

test('T4-1-03 ContextReadService enforces excludedSourceIds, device exclusion, and global background OFF switch', () => {
  const db = new DatabaseSync(':memory:');
  try {
    installV2StorageSchema(db);
    const pipeline = new IngestPipeline(db, { skipOverlay: true });
    let bgAuthorized = true;
    const reader = new ContextReadService(db, {
      getExcludedSourceIds: () => ['src-secret', 'device:dev-private'],
      isBackgroundAuthorized: () => bgAuthorized,
    });

    const a = pipeline.ingest({ modality: 'document', sourceId: 'src-ok', sourceKind: 'notes', externalId: '1', revision: '1', deviceId: 'dev-1', platform: 'macos', observedAt: '2026-10-10T10:00:00.000Z', title: 'Public note', text: 'needle alpha' });
    pipeline.ingest({ modality: 'document', sourceId: 'src-secret', sourceKind: 'notes', externalId: '2', revision: '1', deviceId: 'dev-1', platform: 'macos', observedAt: '2026-10-10T10:01:00.000Z', title: 'Secret note', text: 'needle beta' });
    pipeline.ingest({ modality: 'document', sourceId: 'src-dev', sourceKind: 'screen', externalId: '3', revision: '1', deviceId: 'dev-private', platform: 'android', observedAt: '2026-10-10T10:02:00.000Z', title: 'Private screen', text: 'needle gamma' });
    pipeline.ingest({ modality: 'document', sourceId: 'src-ok', sourceKind: 'notes', externalId: '4', revision: '1', deviceId: 'dev-1', platform: 'macos', observedAt: '2026-10-10T10:03:00.000Z', title: 'Flagged note', text: 'needle delta', privacyExcluded: true });

    assert.deepEqual(reader.query().map(i => i.id), [a.id]);
    assert.deepEqual(reader.searchFts('needle').map(i => i.id), [a.id]);

    bgAuthorized = false;
    assert.deepEqual(reader.query({ mode: 'background' }), []);
    assert.deepEqual(reader.searchFts('needle', { mode: 'background' }), []);
    assert.equal(reader.getById(a.id, { mode: 'background' }), undefined);
    // Interactive mode remains readable
    assert.deepEqual(reader.query({ mode: 'interactive' }).map(i => i.id), [a.id]);
  } finally {
    db.close();
  }
});

test('T4-1-04 DeletionService handles soft/restore, sibling promotion, evidence_links, memory retirement, and asset GC', () => {
  const db = new DatabaseSync(':memory:');
  try {
    installV2StorageSchema(db);
    const pipeline = new IngestPipeline(db, { skipOverlay: true });
    const reader = new ContextReadService(db);
    const deleter = new DeletionService(db);

    const sharedHash = sha('shared-audio');
    const uniqueHash = sha('unique-doc');
    const primary = pipeline.ingest({ modality: 'blob', sourceId: 's1', sourceKind: 'local-files', externalId: 'a.mp3', revision: '1', deviceId: 'd1', platform: 'android', observedAt: '2026-10-10T10:00:00.000Z', title: 'a.mp3', blob: { assetHash: sharedHash, sizeBytes: 100 } });
    const backup = pipeline.ingest({ modality: 'blob', sourceId: 's2', sourceKind: 'upload', externalId: 'a.mp3', revision: '1', deviceId: 'd2', platform: 'import', observedAt: '2026-10-10T10:01:00.000Z', title: 'a.mp3', blob: { assetHash: sharedHash, sizeBytes: 100 } });
    const other = pipeline.ingest({ modality: 'blob', sourceId: 's3', sourceKind: 'local-files', externalId: 'b.pdf', revision: '1', deviceId: 'd1', platform: 'macos', observedAt: '2026-10-10T10:02:00.000Z', title: 'b.pdf', blob: { assetHash: uniqueHash, sizeBytes: 200 } });

    pipeline.recordOutput({ itemId: other.id, kind: 'document_text', contentText: 'Orphaned pdf text' });
    db.prepare("INSERT INTO memories(id,status,title,statement,created_at,updated_at) VALUES('mem-sole','active','Sole','Only from other','2026-10-10T10:00:00Z','2026-10-10T10:00:00Z')").run();
    db.prepare("INSERT INTO memories(id,status,title,statement,created_at,updated_at) VALUES('mem-shared','active','Shared','From two','2026-10-10T10:00:00Z','2026-10-10T10:00:00Z')").run();
    pipeline.addEvidenceLink({ ownerType: 'memory', ownerId: 'mem-sole', targetType: 'item', targetId: other.id });
    pipeline.addEvidenceLink({ ownerType: 'memory', ownerId: 'mem-shared', targetType: 'item', targetId: other.id });
    pipeline.addEvidenceLink({ ownerType: 'memory', ownerId: 'mem-shared', targetType: 'item', targetId: backup.id });

    // Soft delete primary -> backup promoted to canonical
    const soft = deleter.softDeleteItem(primary.id);
    assert.equal(soft.deleted, true);
    assert.equal(soft.promotedItemId, backup.id);
    assert.equal(reader.getById(backup.id)!.canonicalItemId, null);

    // Restore primary
    assert.equal(deleter.restoreItem(primary.id), true);
    assert.ok(reader.getById(primary.id));

    // Hard delete primary -> shared asset NOT freed because backup still references it
    const hardPrimary = deleter.hardDeleteItem(primary.id, { gcAssets: true, retireMemories: true });
    assert.deepEqual(hardPrimary.freedAssetHashes, []);

    // Hard delete other -> unique asset freed, mem-sole retired, mem-shared stays active
    const hardOther = deleter.hardDeleteItem(other.id, { gcAssets: true, retireMemories: true });
    assert.deepEqual(hardOther.freedAssetHashes, [uniqueHash]);
    assert.deepEqual(hardOther.retiredMemoryIds, ['mem-sole']);
    assert.equal(hardOther.removedEvidenceLinks, 2);
    assert.equal((db.prepare("SELECT status FROM memories WHERE id='mem-shared'").get() as { status: string }).status, 'active');
    assert.equal(reader.getOutputs(other.id, { currentOnly: false }).length, 0);
    assert.deepEqual(reader.searchFts('Orphaned pdf'), []);

    // Hard delete backup -> shared asset now freed
    const hardBackup = deleter.hardDeleteItem(backup.id, { gcAssets: true });
    assert.deepEqual(hardBackup.freedAssetHashes, [sharedHash]);
  } finally {
    db.close();
  }
});
