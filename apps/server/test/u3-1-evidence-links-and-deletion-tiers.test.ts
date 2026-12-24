import {assertNativeSearchIndexes,checkOldEpochRefusal} from './helpers/pg-catalog.js';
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
import { RETIRED_DEPENDENCY_TABLES } from './fixtures/retired-tables.js';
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
  let current=node;
  t.after(async () => {
    try { await current.app.close(); } finally { rmSync(dir, { recursive: true, force: true }); }
  });
  return {node,async reopen(){
    await current.app.close();
    return current=await buildApp(makeConfig(dir),{agent:inactive,backgroundWorker:false});
  }};
}

test('U3-1: drops all 10 legacy dependency tables and removes implicit triggers from the 13 migrated modules', async t => {
  const { reopen, node } = await openNode(t);
  const db = node.store.db;

  for (const table of RETIRED_DEPENDENCY_TABLES) {
    assert.equal(
      await db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname=$1", [table]),
      undefined,
      `fresh vault must not contain ${table}`,
    );
  }
  assert.ok(await db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname='evidence_links'"));

  const triggers = (await db
    .all("SELECT tgname AS name FROM pg_trigger WHERE NOT tgisinternal ORDER BY tgname"))
    .map(row => String((row as { name: string }).name));

  await assertNativeSearchIndexes(db);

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

  // Refuse an older epoch containing all ten dependency relations and
  // leave its schema intact. Then verify the current vault reopens cleanly.
  await checkOldEpochRefusal(db,RETIRED_DEPENDENCY_TABLES.map(table=>`CREATE TABLE ${table}(id TEXT);`).join('\n'));
  const reopened=await reopen();
  for (const table of RETIRED_DEPENDENCY_TABLES) {
    assert.equal(
      await reopened.store.db.get("SELECT 1 FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relname=$1", [table]),
      undefined,
      `reopened vault must not contain legacy table ${table}`,
    );
  }
});

test('U3-1: insertMemoryRow computes sort_at and event_time columns in application code without triggers', async t => {
  const { node } = await openNode(t);
  const db = node.store.db;
  const id = randomUUID();
  const createdAt = '2026-12-16T08:00:00.000Z';
  const recordedAt = '2026-11-20T05:00:00.000Z';
  await insertMemoryRow(db, id, createdAt, {
    id,
    title: 'Generated historical memory',
    statement: 'Generated statement',
    status: 'published',
    tier: 'episode',
    evidence: [{ id: randomUUID(), capturedAt: createdAt, recordedAt, timeBasis: 'recorded' }],
  } as any);
  const row = await db
    .get('SELECT sort_at, event_start, event_end, event_time_basis FROM memories WHERE id=$1', [id]) as { sort_at: number; event_start: Date; event_end: Date; event_time_basis: string };
  assert.equal(row.sort_at, Date.parse(recordedAt));
  assert.equal(row.event_start.toISOString(), recordedAt);
  assert.equal(row.event_end.toISOString(), recordedAt);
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
  await db.run('INSERT INTO assets(hash,bytes,parts,created_at) VALUES($1,1024,1,$2)', [assetHash1, at]);
  await db.run('INSERT INTO assets(hash,bytes,parts,created_at) VALUES($1,2048,1,$2)', [sharedHash, at]);
  await db.run("INSERT INTO items(id,kind,source_id,title,body_text,asset_hash,occurred_at,metadata_json,created_at,updated_at) VALUES($1,'file','s1','Audio','Extracted transcript',$2,$3,'{}',$4,$5)", [item1, assetHash1, at, at, at]);
  const item1Sibling = randomUUID();
  await db.run("INSERT INTO items(id,kind,source_id,title,body_text,asset_hash,occurred_at,metadata_json,created_at,updated_at) VALUES($1,'file','s1','Audio2','Shared',$2,$3,'{}',$4,$5)", [item1Sibling, sharedHash, at, at, at]);
  await addEvidenceLinks(db, EVIDENCE_LINK_OWNER.memory, 'mem-tier1', EVIDENCE_LINK_TARGET.item, [item1], EVIDENCE_LINK_ROLE.evidence, { createdAt: at });
  await insertMemoryRow(db, 'mem-tier1', at, { id: 'mem-tier1', title: 'Kept', statement: 'Kept after release', status: 'published' } as any);

  const releaseRes = await deletion.releaseOriginalAsset({ itemIds: [item1] }, { gcAssets: true });
  assert.deepEqual(releaseRes.releasedItemIds, [item1]);
  assert.deepEqual(releaseRes.freedAssetHashes, [assetHash1]);
  assert.equal((await db.get('SELECT asset_hash FROM items WHERE id=$1', [item1]))!.asset_hash, null);
  assert.equal((await db.get('SELECT body_text FROM items WHERE id=$1', [item1]))!.body_text, 'Extracted transcript');
  assert.equal(await db.get('SELECT 1 FROM assets WHERE hash=$1', [assetHash1]), undefined);
  assert.ok(await db.get('SELECT 1 FROM assets WHERE hash=$1', [sharedHash]), 'unreferenced check keeps shared asset');
  assert.ok(await db.get('SELECT 1 FROM memories WHERE id=$1', ['mem-tier1']));
  assert.equal((await db.get("SELECT count(*) n FROM evidence_links WHERE owner_id='mem-tier1'"))!.n, 1);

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
  await db.run("UPDATE items SET source_id='s2' WHERE id=$1", [cap2]);
  const memories = node.featureServices.evidenceReader.memories;
  const mem2 = await memories.publish(
    (await memories.extract(
      await fixtureMemoryResult(memories, {
        answer: JSON.stringify({ memories: [{ title: 'Tier 2 memory', statement: `Remember [${cap2}]`, uncertainty: 'Fixture', evidenceIds: [cap2] }] }),
        citations: [{ id: cap2, capturedAt: at, appName: 'Fixture', excerpt: 'Generated tier 2' }],
        trace: [],
        runId: randomUUID(),
      }),
      'fixture',
    )).items[0]!.id,
  );
  // One in-flight task (retired) + one succeeded task (preserved)
  const runningTask = randomUUID();
  const doneTask = randomUUID();
  for (const [tid, state] of [[runningTask, 'running'], [doneTask, 'succeeded']] as const) {
    await db.run('INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash,created_at,updated_at) VALUES($1,$2,$3,$4,1,$5,$6,$7,$8)', [tid, 'op:' + tid, 'generated', state, 'req-' + tid, 'hash-' + tid, at, at]);
    await addEvidenceLinks(db, EVIDENCE_LINK_OWNER.task, tid, EVIDENCE_LINK_TARGET.item, [cap2], EVIDENCE_LINK_ROLE.evidence, { createdAt: at });
  }
  // Pending owner question (retired)
  const q2 = randomUUID();
  await db.run('INSERT INTO owner_questions(id,identity,created_at,updated_at,json) VALUES($1,$2,$3,$4,$5)', [q2, 'id:' + q2, at, at, JSON.stringify({ id: q2, state: 'open', revision: 1, title: 'Pending?' })]);
  await addEvidenceLinks(db, EVIDENCE_LINK_OWNER.ownerQuestion, q2, EVIDENCE_LINK_TARGET.item, [cap2], EVIDENCE_LINK_ROLE.evidence, { createdAt: at });
  // Reminder card & question card (retired) vs plain briefing card (preserved)
  const reminderCard = randomUUID();
  const questionCard = randomUUID();
  const briefingCard = randomUUID();
  const encryptedCard = randomUUID();
  let seq=0;
  for (const [cid, kind, payload] of [
    [reminderCard, 'briefing', 'json:{"title":"T","body":"B","reminderReason":"Due soon"}'],
    [questionCard, 'question', 'json:{"title":"Q","body":"B"}'],
    [briefingCard, 'briefing', 'json:{"title":"T","body":"B"}'],
    [encryptedCard, 'briefing', 'enc:v1:opaque-ciphertext'],
  ] as const) {
    await db.run("INSERT INTO assistant_cards(seq,id,cursor_key,kind,revision,current_version,state,created_at,updated_at) VALUES($5,$1,$1,$2,1,'v1','open',$3,$4)", [cid, kind, at, at,++seq]);
    await db.run("INSERT INTO assistant_card_versions(seq,card_id,version,request_hash,state,private_json,created_at) VALUES($4,$1,'v1','h','open',$2,$3)", [cid, payload.startsWith('json:')?payload.slice(5):JSON.stringify(payload), at,seq]);
    await addEvidenceLinks(db, EVIDENCE_LINK_OWNER.assistantCard, cid, EVIDENCE_LINK_TARGET.item, [cap2], cardEvidenceRole('v1'), { createdAt: at });
  }
  // Conversation referencing cap2 (prose kept, marked evidenceUnavailable)
  const conv = await node.conversations.append(undefined, { question: 'What did note 2 say?' }, {
    answer: 'Preserved prose answer.',
    citations: [],
    trace: [],
    runId: randomUUID(),
    evidenceDependencies: { version: 1, complete: true, ids: [cap2] },
  });

  const normalRes = await deletion.normalDelete({ itemIds: [cap2], captureIds: [cap2] });
  assert.deepEqual(normalRes.hiddenItemIds, [cap2]);
  assert.ok(normalRes.preservedMemoryIds.includes(mem2.id));
  assert.ok(normalRes.retiredTaskIds.includes(runningTask));
  assert.ok(!normalRes.retiredTaskIds.includes(doneTask));
  assert.ok(normalRes.retiredQuestionIds.includes(q2));
  assert.ok(normalRes.retiredCardIds.includes(reminderCard));
  assert.ok(normalRes.retiredCardIds.includes(questionCard));
  assert.ok(!normalRes.retiredCardIds.includes(briefingCard));
  assert.ok(!normalRes.retiredCardIds.includes(encryptedCard));
  assert.ok((await db.get('SELECT deleted_at FROM items WHERE id=$1', [cap2]))!.deleted_at);
  assert.ok(await db.get('SELECT 1 FROM memories WHERE id=$1', [mem2.id]), 'normalDelete must preserve generated memory');
  assert.equal((await db.get('SELECT state FROM task_records WHERE id=$1', [doneTask]))!.state, 'succeeded');
  assert.notEqual((await db.get('SELECT state FROM task_records WHERE id=$1', [runningTask]))!.state, 'running');
  assert.equal(JSON.parse(String((await db.get('SELECT json::text AS json FROM owner_questions WHERE id=$1', [q2]))!.json)).state, 'superseded');
  assert.equal((await db.get('SELECT state FROM assistant_cards WHERE id=$1', [briefingCard]))!.state, 'open');
  const turn = (await node.conversations.get(conv.conversationId)).turns[0]!;
  assert.equal(turn.result?.answer, 'Preserved prose answer.');
  assert.equal(turn.evidenceUnavailable, true);
  assert.equal(deletedEvents.length, 1);

  // --- Tier 3: privacyForget (with rollback atomicity check) ---
  const cap3 = randomUUID();
  const assetHash3 = '3'.repeat(64);
  await db.run('INSERT INTO assets(hash,bytes,parts,created_at) VALUES($1,512,1,$2)', [assetHash3, at]);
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
  await db.run("UPDATE items SET source_id='s3',asset_hash=$1 WHERE id=$2", [assetHash3, cap3]);
  const mem3 = await memories.publish(
    (await memories.extract(
      await fixtureMemoryResult(memories, {
        answer: JSON.stringify({ memories: [{ title: 'Secret mem', statement: `Secret [${cap3}]`, uncertainty: 'Fixture', evidenceIds: [cap3] }] }),
        citations: [{ id: cap3, capturedAt: at, appName: 'Fixture', excerpt: 'Secret' }],
        trace: [],
        runId: randomUUID(),
      }),
      'fixture',
    )).items[0]!.id,
  );
  const card3 = randomUUID();
  await db.run("INSERT INTO assistant_cards(seq,id,cursor_key,kind,revision,current_version,state,created_at,updated_at) VALUES($4,$1,$1,'briefing',1,'v1','open',$2,$3)", [card3, at, at,++seq]);
  await db.run("INSERT INTO assistant_card_versions(seq,card_id,version,request_hash,state,private_json,created_at) VALUES($3,$1,'v1','h','open','{\"secret\":1}',$2)", [card3, at,seq]);
  await addEvidenceLinks(db, EVIDENCE_LINK_OWNER.assistantCard, card3, EVIDENCE_LINK_TARGET.item, [cap3], cardEvidenceRole('v1'), { createdAt: at });
  const task3 = randomUUID();
  await db.run('INSERT INTO task_records(id,operation_id,kind,state,revision,request_id,request_hash,input_json,result_json,created_at,updated_at) VALUES($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10)', [task3, 'op:t3', 'generated', 'succeeded', 'req-t3', 'hash-t3', '{"secret":1}', '{"secret":1}', at, at]);
  await addEvidenceLinks(db, EVIDENCE_LINK_OWNER.task, task3, EVIDENCE_LINK_TARGET.item, [cap3], EVIDENCE_LINK_ROLE.evidence, { createdAt: at });
  const q3 = randomUUID();
  await db.run('INSERT INTO owner_questions(id,identity,created_at,updated_at,json) VALUES($1,$2,$3,$4,$5)', [q3, 'id:' + q3, at, at, JSON.stringify({ id: q3, state: 'open', revision: 1, private: { title: 'Secret Q' } })]);
  await addEvidenceLinks(db, EVIDENCE_LINK_OWNER.ownerQuestion, q3, EVIDENCE_LINK_TARGET.item, [cap3], EVIDENCE_LINK_ROLE.evidence, { createdAt: at });
  const conv3 = await node.conversations.append(undefined, { question: 'What is secret 3?' }, {
    answer: 'PRIVATE_FORGET_SECRET answer',
    citations: [],
    trace: [],
    runId: randomUUID(),
    evidenceDependencies: { version: 1, complete: true, ids: [cap3] },
  });
  await db.run("INSERT INTO outbound_exports(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'outbound_export_item','1','','{}',true,$3,$4)", ['exp:' + cap3, cap3, at, at]);

  // Inject failure midway and confirm full rollback + no event emitted
  await db.exec(`CREATE FUNCTION u3_1_fail_forget() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF old.id='${cap3}' THEN RAISE EXCEPTION 'injected_forget_fail'; END IF; RETURN OLD; END $$; CREATE TRIGGER u3_1_fail_forget BEFORE DELETE ON items FOR EACH ROW EXECUTE FUNCTION u3_1_fail_forget();`);
  await assert.rejects(async () => await deletion.privacyForget({ itemIds: [cap3], captureIds: [cap3] }), /injected_forget_fail/);
  assert.equal(forgottenEvents.length, 0);
  assert.ok(await db.get('SELECT 1 FROM memories WHERE id=$1', [mem3.id]), 'rollback preserves memory');
  assert.ok(await db.get('SELECT 1 FROM items WHERE id=$1', [cap3]), 'rollback preserves item');
  assert.ok(await db.get("SELECT 1 FROM outbound_exports WHERE id=$1", ['exp:' + cap3]), 'rollback preserves export');
  await db.exec('DROP TRIGGER u3_1_fail_forget ON items; DROP FUNCTION u3_1_fail_forget()');

  // Execute real privacyForget
  const forgetRes = await deletion.privacyForget({ itemIds: [cap3], captureIds: [cap3] });
  assert.ok(forgetRes.deletedItemIds.includes(cap3));
  assert.ok(forgetRes.forgottenCaptureIds.includes(cap3));
  assert.ok(forgetRes.retiredMemoryIds.includes(mem3.id));
  assert.ok(forgetRes.freedAssetHashes.includes(assetHash3));
  assert.ok(forgetRes.removedExports >= 1);
  assert.equal(await db.get('SELECT 1 FROM items WHERE id=$1', [cap3]), undefined);
  assert.equal(await db.get('SELECT 1 FROM memories WHERE id=$1', [mem3.id]), undefined);
  assert.equal(await db.get('SELECT 1 FROM assets WHERE hash=$1', [assetHash3]), undefined);
  // PostgreSQL hard forget removes the shells and their private bodies.
  assert.equal(await db.get('SELECT 1 FROM assistant_cards WHERE id=$1',[card3]),undefined);
  assert.equal(await db.get('SELECT 1 FROM assistant_card_versions WHERE card_id=$1',[card3]),undefined);
  assert.equal(await db.get('SELECT 1 FROM task_records WHERE id=$1',[task3]),undefined);
  assert.equal(await db.get('SELECT 1 FROM owner_questions WHERE id=$1', [q3]), undefined);
  assert.equal(await db.get("SELECT 1 FROM outbound_exports WHERE id=$1", ['exp:' + cap3]), undefined);
  assert.equal((await db.get('SELECT count(*) n FROM evidence_links WHERE target_id=$1 OR owner_id=$2', [cap3, mem3.id]))!.n, 0);
  const wipedTurn = (await node.conversations.get(conv3.conversationId)).turns[0]!;
  assert.equal(wipedTurn.evidenceDeleted, true);
  assert.doesNotMatch(wipedTurn.result?.answer ?? '', /PRIVATE_FORGET_SECRET/);
  assert.equal(forgottenEvents.length, 1);
});
