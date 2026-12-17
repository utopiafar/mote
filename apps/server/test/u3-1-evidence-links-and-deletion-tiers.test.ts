import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { DeletionService } from '../src/deletion-service.js';
import { InvalidationCoordinator, type ItemsDeletedEvent, type ItemsForgottenEvent } from '../src/invalidation-coordinator.js';
import { EvidenceStore } from '../src/evidence-store.js';
import { insertMemoryRow } from '../src/memory-storage-schema.js';
import { RETIRED_DEPENDENCY_TABLES } from '../src/unified-storage.js';
import { addEvidenceLinks, EVIDENCE_LINK_OWNER, EVIDENCE_LINK_ROLE, EVIDENCE_LINK_TARGET, cardEvidenceRole } from '../src/evidence-links.js';
import { fixtureMemoryResult } from './fixtures/memory-result.js';

const inactive = {
  configured: false,
  query: async () => { throw new Error('No fixture model call authorized'); },
  close: async () => {},
};

const makeConfig = (dataDir: string): ConfigurationPlatformOptions => ({
  path: join(dataDir, 'mote.yaml'),
  privateCredential: { token: 'generated-u3-1-token', tokenPath: 'fixture' },
  initialDocument: {
    version: 1,
    revision: 0,
    storage: { dataDir, maxExportBytes: 20_000_000 },
    server: { profile: 'test', host: '127.0.0.1', port: 0, allowedOrigins: [] },
    execution: { insightIntervalHours: 0 },
    models: {
      deployment: { model: '', baseUrl: 'https://generated.invalid', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' },
      embedding: { model: '', baseUrl: '', apiKey: '' },
    },
    diagnostics: { level: 'silent' },
  },
});

async function openNode(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'mote-u3-1-'));
  const node = await buildApp(makeConfig(dir), { agent: inactive, backgroundWorker: false });
  t.after(async () => {
    try { await node.app.close(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, node };
}

test('U3-1: drops all 10 legacy dependency tables and removes implicit triggers from the 13 migrated modules', async t => {
  const { dir, node } = await openNode(t);
  const db = node.store.db;

  for (const table of RETIRED_DEPENDENCY_TABLES) {
    assert.equal(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
      undefined,
      `fresh vault must not contain ${table}`,
    );
  }
  assert.ok(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='evidence_links'").get());

  const triggers = db
    .prepare("SELECT name FROM sqlite_master WHERE type='trigger' ORDER BY name")
    .all()
    .map(row => String((row as { name: string }).name));

  // FTS triggers stay intact
  assert.ok(triggers.includes('memories_fts_unified_insert'));
  assert.ok(triggers.includes('memories_fts_unified_delete'));
  assert.ok(triggers.includes('memories_fts_unified_update'));

  // Retired U3-1 cascade/state-sync triggers must be absent
  const retiredTriggers = [
    'memory_evidence_edited',
    'memory_evidence_removed',
    'memory_original_release_card_removed',
    'memories_sort_at_insert',
    'memories_sort_at_update',
    'memory_phase_dependency_removed',
    'memory_deletion_evidence_removed',
    'memory_deletion_anchor_removed',
    'owner_question_original_deleted',
    'owner_question_file_chunks_retired',
    'owner_question_material_evidence_retired',
    'owner_question_material_deleted',
    'task_evidence_capture_deleted',
    'task_context_artifacts_deleted',
    'assistant_cards_captures_deleted',
    'assistant_cards_memories_deleted',
    'assistant_cards_context_artifacts_deleted',
    'assistant_commitments_captures_deleted',
    'assistant_commitments_context_artifacts_deleted',
    'assistant_action_proposal_retired',
    'assistant_onboarding_forget',
    'assistant_task_question_retired',
    'assistant_task_runtime_deleted',
    'memory_lifecycle_insert',
    'memory_lifecycle_delete',
  ];
  for (const name of retiredTriggers) {
    assert.ok(!triggers.includes(name), `retired trigger ${name} must not exist`);
  }

  // Reopening a vault that had legacy tables pre-created drops all 10 cleanly
  await node.app.close();
  const raw = new EvidenceStore(dir);
  for (const table of RETIRED_DEPENDENCY_TABLES) {
    raw.db.exec(`CREATE TABLE IF NOT EXISTS ${table}(id TEXT)`);
  }
  raw.close();

  const reopened = await buildApp(makeConfig(dir), { agent: inactive, backgroundWorker: false });
  t.after(async () => { await reopened.app.close(); });
  for (const table of RETIRED_DEPENDENCY_TABLES) {
    assert.equal(
      reopened.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
      undefined,
      `reopened vault must drop legacy table ${table}`,
    );
  }
});

test('U3-1: insertMemoryRow computes sort_at and event_time columns in application code without triggers', async t => {
  const { node } = await openNode(t);
  const db = node.store.db;
  const id = randomUUID();
  const createdAt = '2026-12-16T08:00:00.000Z';
  const recordedAt = '2026-11-20T05:00:00.000Z';
  insertMemoryRow(db, id, createdAt, {
    id,
    title: 'Generated historical memory',
    statement: 'Generated statement',
    status: 'published',
    tier: 'episode',
    evidence: [{ id: randomUUID(), capturedAt: createdAt, recordedAt, timeBasis: 'recorded' }],
  } as any);
  const row = db
    .prepare('SELECT sort_at, event_start, event_end, event_time_basis FROM memories WHERE id=?')
    .get(id) as { sort_at: number; event_start: string; event_end: string; event_time_basis: string };
  assert.equal(row.sort_at, Date.parse(recordedAt));
  assert.equal(row.event_start, recordedAt);
  assert.equal(row.event_end, recordedAt);
  assert.equal(row.event_time_basis, 'recorded');
});

test('U3-1: DeletionService 3-tier retirement contract (release original, normal delete, privacy forget + rollback)', async t => {
  const { node } = await openNode(t);
  const db = node.store.db;
  const invalidation = new InvalidationCoordinator(db);
  const deletedEvents: ItemsDeletedEvent[] = [];
  const forgottenEvents: ItemsForgottenEvent[] = [];
  invalidation.subscribe('itemsDeleted', e => deletedEvents.push(e));
  invalidation.subscribe('itemsForgotten', e => forgottenEvents.push(e));
  const deletion = new DeletionService(db, { invalidation });
  const at = '2026-12-15T10:00:00.000Z';

  // --- Tier 1: releaseOriginalAsset ---
  const item1 = randomUUID();
  const assetHash1 = '1'.repeat(64);
  const sharedHash = '2'.repeat(64);
  db.prepare('INSERT INTO assets(hash,bytes,parts,created_at) VALUES(?,1024,1,?)').run(assetHash1, at);
  db.prepare('INSERT INTO assets(hash,bytes,parts,created_at) VALUES(?,2048,1,?)').run(sharedHash, at);
  db.prepare("INSERT INTO items(id,kind,source_id,title,body_text,asset_hash,occurred_at,metadata_json,created_at,updated_at) VALUES(?,'file','s1','Audio','Extracted transcript',?,?,'{}',?,?)").run(item1, assetHash1, at, at, at);
  const item1Sibling = randomUUID();
  db.prepare("INSERT INTO items(id,kind,source_id,title,body_text,asset_hash,occurred_at,metadata_json,created_at,updated_at) VALUES(?,'file','s1','Audio2','Shared',?,?,'{}',?,?)").run(item1Sibling, sharedHash, at, at, at);
  addEvidenceLinks(db, EVIDENCE_LINK_OWNER.memory, 'mem-tier1', EVIDENCE_LINK_TARGET.item, [item1], EVIDENCE_LINK_ROLE.evidence, { createdAt: at });
  insertMemoryRow(db, 'mem-tier1', at, { id: 'mem-tier1', title: 'Kept', statement: 'Kept after release', status: 'published' } as any);

  const releaseRes = deletion.releaseOriginalAsset({ itemIds: [item1] }, { gcAssets: true });
  assert.deepEqual(releaseRes.releasedItemIds, [item1]);
  assert.deepEqual(releaseRes.freedAssetHashes, [assetHash1]);
  assert.equal(db.prepare('SELECT asset_hash FROM items WHERE id=?').get(item1)!.asset_hash, null);
  assert.equal(db.prepare('SELECT body_text FROM items WHERE id=?').get(item1)!.body_text, 'Extracted transcript');
  assert.equal(db.prepare('SELECT 1 FROM assets WHERE hash=?').get(assetHash1), undefined);
  assert.ok(db.prepare('SELECT 1 FROM assets WHERE hash=?').get(sharedHash), 'unreferenced check keeps shared asset');
  assert.ok(db.prepare('SELECT 1 FROM memories WHERE id=?').get('mem-tier1'));
  assert.equal(db.prepare("SELECT count(*) n FROM evidence_links WHERE owner_id='mem-tier1'").get()!.n, 1);

  // --- Tier 2: normalDelete ---
  const cap2 = randomUUID();
  await node.store.ingest({
    id: cap2,
    deviceId: 'dev',
    deviceName: 'Dev',
    platform: 'import',
    source: 'note',
    capturedAt: at,
    durationMs: 0,
    ocrText: 'Generated tier 2 original note',
  });
  db.prepare("INSERT INTO items(id,kind,source_id,title,body_text,occurred_at,metadata_json,created_at,updated_at) VALUES(?,'note','s2','Note 2','Generated tier 2 original note',?,'{}',?,?)").run(cap2, at, at, at);
  const memories = node.featureServices.evidenceReader.memories;
  const mem2 = memories.publish(
    memories.extract(
      fixtureMemoryResult(memories, {
        answer: JSON.stringify({ memories: [{ title: 'Tier 2 memory', statement: `Remember [${cap2}]`, uncertainty: 'Fixture', evidenceIds: [cap2] }] }),
        citations: [{ id: cap2, capturedAt: at, appName: 'Fixture', excerpt: 'Generated tier 2' }],
        trace: [],
        runId: randomUUID(),
      }),
      'fixture',
    ).items[0]!.id,
  );
  // One in-flight task (retired) + one succeeded task (preserved)
  const runningTask = randomUUID();
  const doneTask = randomUUID();
  for (const [tid, state] of [[runningTask, 'running'], [doneTask, 'succeeded']] as const) {
    db.prepare('INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?,?)')
      .run(tid, 'op:' + tid, 'generated', state, 'req-' + tid, 'hash-' + tid, at, at);
    addEvidenceLinks(db, EVIDENCE_LINK_OWNER.task, tid, EVIDENCE_LINK_TARGET.item, [cap2], EVIDENCE_LINK_ROLE.evidence, { createdAt: at });
  }
  // Pending owner question (retired)
  const q2 = randomUUID();
  db.prepare('INSERT INTO owner_questions(id,identity,created_at,updated_at,json) VALUES(?,?,?,?,?)')
    .run(q2, 'id:' + q2, at, at, JSON.stringify({ id: q2, state: 'open', revision: 1, title: 'Pending?' }));
  addEvidenceLinks(db, EVIDENCE_LINK_OWNER.ownerQuestion, q2, EVIDENCE_LINK_TARGET.item, [cap2], EVIDENCE_LINK_ROLE.evidence, { createdAt: at });
  // Reminder card & question card (retired) vs plain briefing card (preserved)
  const reminderCard = randomUUID();
  const questionCard = randomUUID();
  const briefingCard = randomUUID();
  const encryptedCard = randomUUID();
  for (const [cid, kind, payload] of [
    [reminderCard, 'briefing', 'json:{"title":"T","body":"B","reminderReason":"Due soon"}'],
    [questionCard, 'question', 'json:{"title":"Q","body":"B"}'],
    [briefingCard, 'briefing', 'json:{"title":"T","body":"B"}'],
    [encryptedCard, 'briefing', 'enc:v1:opaque-ciphertext'],
  ] as const) {
    db.prepare("INSERT INTO assistant_cards(id,cursor_key,kind,revision,current_version,state,created_at,updated_at) VALUES(?,hex(randomblob(16)),?,1,'v1','open',?,?)")
      .run(cid, kind, at, at);
    db.prepare("INSERT INTO assistant_card_versions(card_id,version,request_hash,state,private_json,created_at) VALUES(?,'v1','h','open',?,?)")
      .run(cid, payload, at);
    addEvidenceLinks(db, EVIDENCE_LINK_OWNER.assistantCard, cid, EVIDENCE_LINK_TARGET.item, [cap2], cardEvidenceRole('v1'), { createdAt: at });
  }
  // Conversation referencing cap2 (prose kept, marked evidenceUnavailable)
  const conv = node.conversations.append(undefined, { question: 'What did note 2 say?' }, {
    answer: 'Preserved prose answer.',
    citations: [],
    trace: [],
    runId: randomUUID(),
    evidenceDependencies: { version: 1, complete: true, ids: [cap2] },
  });

  const normalRes = deletion.normalDelete({ itemIds: [cap2], captureIds: [cap2] });
  assert.deepEqual(normalRes.hiddenItemIds, [cap2]);
  assert.ok(normalRes.preservedMemoryIds.includes(mem2.id));
  assert.ok(normalRes.retiredTaskIds.includes(runningTask));
  assert.ok(!normalRes.retiredTaskIds.includes(doneTask));
  assert.ok(normalRes.retiredQuestionIds.includes(q2));
  assert.ok(normalRes.retiredCardIds.includes(reminderCard));
  assert.ok(normalRes.retiredCardIds.includes(questionCard));
  assert.ok(!normalRes.retiredCardIds.includes(briefingCard));
  assert.ok(!normalRes.retiredCardIds.includes(encryptedCard));
  assert.ok(db.prepare('SELECT deleted_at FROM items WHERE id=?').get(cap2)!.deleted_at);
  assert.ok(db.prepare('SELECT 1 FROM memories WHERE id=?').get(mem2.id), 'normalDelete must preserve generated memory');
  assert.equal(db.prepare('SELECT state FROM task_records WHERE id=?').get(doneTask)!.state, 'succeeded');
  assert.notEqual(db.prepare('SELECT state FROM task_records WHERE id=?').get(runningTask)!.state, 'running');
  assert.equal(JSON.parse(String(db.prepare('SELECT json FROM owner_questions WHERE id=?').get(q2)!.json)).state, 'superseded');
  assert.equal(db.prepare('SELECT state FROM assistant_cards WHERE id=?').get(briefingCard)!.state, 'open');
  const turn = node.conversations.get(conv.conversationId).turns[0]!;
  assert.equal(turn.result?.answer, 'Preserved prose answer.');
  assert.equal(turn.evidenceUnavailable, true);
  assert.equal(deletedEvents.length, 1);

  // --- Tier 3: privacyForget (with rollback atomicity check) ---
  const cap3 = randomUUID();
  const assetHash3 = '3'.repeat(64);
  db.prepare('INSERT INTO assets(hash,bytes,parts,created_at) VALUES(?,512,1,?)').run(assetHash3, at);
  await node.store.ingest({
    id: cap3,
    deviceId: 'dev',
    deviceName: 'Dev',
    platform: 'import',
    source: 'note',
    capturedAt: at,
    durationMs: 0,
    ocrText: 'PRIVATE_FORGET_SECRET',
  });
  db.prepare("INSERT INTO items(id,kind,source_id,title,body_text,asset_hash,occurred_at,metadata_json,created_at,updated_at) VALUES(?,'note','s3','Secret','PRIVATE_FORGET_SECRET',?,?,'{}',?,?)").run(cap3, assetHash3, at, at, at);
  const mem3 = memories.publish(
    memories.extract(
      fixtureMemoryResult(memories, {
        answer: JSON.stringify({ memories: [{ title: 'Secret mem', statement: `Secret [${cap3}]`, uncertainty: 'Fixture', evidenceIds: [cap3] }] }),
        citations: [{ id: cap3, capturedAt: at, appName: 'Fixture', excerpt: 'Secret' }],
        trace: [],
        runId: randomUUID(),
      }),
      'fixture',
    ).items[0]!.id,
  );
  const card3 = randomUUID();
  db.prepare("INSERT INTO assistant_cards(id,cursor_key,kind,revision,current_version,state,created_at,updated_at) VALUES(?,hex(randomblob(16)),'briefing',1,'v1','open',?,?)").run(card3, at, at);
  db.prepare("INSERT INTO assistant_card_versions(card_id,version,request_hash,state,private_json,created_at) VALUES(?,'v1','h','open','json:{\"secret\":1}',?)").run(card3, at);
  addEvidenceLinks(db, EVIDENCE_LINK_OWNER.assistantCard, card3, EVIDENCE_LINK_TARGET.item, [cap3], cardEvidenceRole('v1'), { createdAt: at });
  const task3 = randomUUID();
  db.prepare('INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash,input_json,result_json,created_at,updated_at) VALUES(?,?,?,?,1,?,?,?,?,?,?)')
    .run(task3, 'op:t3', 'generated', 'succeeded', 'req-t3', 'hash-t3', '{"secret":1}', '{"secret":1}', at, at);
  addEvidenceLinks(db, EVIDENCE_LINK_OWNER.task, task3, EVIDENCE_LINK_TARGET.item, [cap3], EVIDENCE_LINK_ROLE.evidence, { createdAt: at });
  const q3 = randomUUID();
  db.prepare('INSERT INTO owner_questions(id,identity,created_at,updated_at,json) VALUES(?,?,?,?,?)')
    .run(q3, 'id:' + q3, at, at, JSON.stringify({ id: q3, state: 'open', revision: 1, private: { title: 'Secret Q' } }));
  addEvidenceLinks(db, EVIDENCE_LINK_OWNER.ownerQuestion, q3, EVIDENCE_LINK_TARGET.item, [cap3], EVIDENCE_LINK_ROLE.evidence, { createdAt: at });
  const conv3 = node.conversations.append(undefined, { question: 'What is secret 3?' }, {
    answer: 'PRIVATE_FORGET_SECRET answer',
    citations: [],
    trace: [],
    runId: randomUUID(),
    evidenceDependencies: { version: 1, complete: true, ids: [cap3] },
  });
  db.prepare("INSERT INTO outbound_exports(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'outbound_export_item','1','','{}',1,?,?)")
    .run('exp:' + cap3, cap3, at, at);

  // Inject failure midway and confirm full rollback + no event emitted
  db.exec(`CREATE TEMP TRIGGER u3_1_fail_forget BEFORE DELETE ON items WHEN old.id='${cap3}' BEGIN SELECT RAISE(ABORT,'injected_forget_fail'); END`);
  assert.throws(() => deletion.privacyForget({ itemIds: [cap3], captureIds: [cap3] }), /injected_forget_fail/);
  assert.equal(forgottenEvents.length, 0);
  assert.ok(db.prepare('SELECT 1 FROM memories WHERE id=?').get(mem3.id), 'rollback preserves memory');
  assert.ok(db.prepare('SELECT 1 FROM items WHERE id=?').get(cap3), 'rollback preserves item');
  assert.ok(db.prepare('SELECT 1 FROM captures WHERE id=?').get(cap3), 'rollback preserves capture');
  assert.ok(db.prepare("SELECT 1 FROM outbound_exports WHERE id=?").get('exp:' + cap3), 'rollback preserves export');
  db.exec('DROP TRIGGER temp.u3_1_fail_forget');

  // Execute real privacyForget
  const forgetRes = deletion.privacyForget({ itemIds: [cap3], captureIds: [cap3] });
  assert.ok(forgetRes.deletedItemIds.includes(cap3));
  assert.ok(forgetRes.forgottenCaptureIds.includes(cap3));
  assert.ok(forgetRes.retiredMemoryIds.includes(mem3.id));
  assert.ok(forgetRes.freedAssetHashes.includes(assetHash3));
  assert.ok(forgetRes.removedExports >= 1);
  assert.equal(db.prepare('SELECT 1 FROM items WHERE id=?').get(cap3), undefined);
  assert.equal(db.prepare('SELECT 1 FROM captures WHERE id=?').get(cap3), undefined);
  assert.equal(db.prepare('SELECT 1 FROM memories WHERE id=?').get(mem3.id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM assets WHERE hash=?').get(assetHash3), undefined);
  assert.equal(db.prepare('SELECT private_json FROM assistant_card_versions WHERE card_id=?').get(card3)!.private_json, null);
  assert.equal(db.prepare('SELECT input_json FROM task_records WHERE id=?').get(task3)!.input_json, null);
  assert.equal(db.prepare('SELECT 1 FROM owner_questions WHERE id=? AND json LIKE ?').get(q3, '%Secret Q%'), undefined);
  assert.equal(db.prepare("SELECT 1 FROM outbound_exports WHERE id=?").get('exp:' + cap3), undefined);
  assert.equal(db.prepare('SELECT count(*) n FROM evidence_links WHERE target_id=? OR owner_id=?').get(cap3, mem3.id)!.n, 0);
  const wipedTurn = node.conversations.get(conv3.conversationId).turns[0]!;
  assert.equal(wipedTurn.evidenceDeleted, true);
  assert.doesNotMatch(wipedTurn.result?.answer ?? '', /PRIVATE_FORGET_SECRET/);
  assert.equal(forgottenEvents.length, 1);
});
