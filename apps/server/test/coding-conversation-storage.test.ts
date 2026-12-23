import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceItemSchema, type SourceItem } from '@mote/shared';
import {
  codingGroupCheckpoint,
  codingGroupKey,
  codingSessionExternalId,
  hashValue,
  migrateLegacyCodingSessions,
  readCodingSessionEvents,
} from '../src/coding-conversation.js';
import { EvidenceStore as Store } from '../src/evidence-store.js';
import { MaterialStore } from '../src/materials.js';
import { SourcePipelineRuntime } from '../src/source-pipelines.js';
import { SourceStore } from '../src/sources.js';
import { testScope } from './fixtures/plugin-scope.js';

function makeItem(overrides: {
  externalId: string;
  revision?: string;
  observedAt?: string;
  recordedAt?: string;
  sessionId?: string;
  role: 'user' | 'assistant' | 'tool_call' | 'tool_result';
  attribution?: 'human' | 'agent' | 'host';
  channel?: 'final' | 'commentary' | 'analysis';
  text: string;
  entry?: number;
  event?: number;
  deleted?: boolean;
  parentSessionId?: string;
  launch?: { childSessionId: string; turnId: string };
}): SourceItem {
  const sessionId = overrides.sessionId ?? 'sess-1';
  const entry = overrides.entry ?? 1;
  return {
    externalId: overrides.externalId,
    revision: overrides.revision ?? 'rev-1',
    observedAt: overrides.observedAt ?? '2026-10-10T00:00:00.000Z',
    kind: 'message',
    layer: 'original',
    title: '',
    text: overrides.text,
    deleted: Boolean(overrides.deleted),
    document: {
      recordedAt: overrides.recordedAt ?? '2026-10-10T00:00:00.000Z',
      timeBasis: 'recorded',
      coding: {
        version: 1,
        provider: 'codex',
        projectKey: 'proj-key',
        sessionId,
        eventId: overrides.externalId,
        role: overrides.role,
        ...(overrides.attribution ? { attribution: overrides.attribution } : {}),
        ...(overrides.channel ? { channel: overrides.channel } : {}),
        order: { entry, event: overrides.event ?? 0 },
        part: 0,
        parts: 1,
        ...(overrides.parentSessionId ? { parentSessionId: overrides.parentSessionId } : {}),
        ...(overrides.launch ? { launch: overrides.launch } : {}),
      },
    },
  };
}

async function setup(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'mote-coding-storage-'));
  const store = new Store(join(root, 'central'));
  const materials = new MaterialStore(store);
  const runtime = new SourcePipelineRuntime(store, materials, [], testScope(t));
  await runtime.ready;
  const sources = new SourceStore(store, runtime);
  sources.register({
    id: 'src-coding',
    name: 'Generated Codex',
    kind: 'coding-agent',
    deviceId: 'dev-1',
    platform: 'macos',
  });
  t.after(async () => {
    await runtime.close();
    store.close();
    await rm(root, { recursive: true, force: true });
  });
  return { store, materials, runtime, sources };
}

test('keeps items.metadata_json compact, strips tool_result/tool_call text, and preserves exact 409 hash conflict checks', async t => {
  const { store, sources, materials } = await setup(t);
  const hugeToolBody = 'SECRET_TOOL_STDOUT_'.repeat(5000);
  const userItem = makeItem({
    externalId: 'ev-user-1',
    role: 'user',
    attribution: 'human',
    text: 'Please summarize this run.',
    entry: 1,
    recordedAt: '2026-10-10T00:00:01.000Z',
  });
  const toolItem = makeItem({
    externalId: 'ev-tool-1',
    revision: 'r1',
    role: 'tool_result',
    text: hugeToolBody,
    entry: 2,
    recordedAt: '2026-10-10T00:00:02.000Z',
  });
  const group = codingGroupKey(userItem);

  const first = await sources.upsertBatch('src-coding', [userItem, toolItem]);
  assert.equal(first.receipts.length, 2);
  assert.ok(first.receipts.every(r => !r.duplicate));

  // Verify items.metadata_json is compact and has no inline events/revisions.
  const itemRow = store.db
    .prepare('SELECT metadata_json, payload_json, revision FROM items WHERE source_id=? AND external_id=?')
    .get('src-coding', codingSessionExternalId(group)) as { metadata_json: string; payload_json: string; revision: string };
  assert.ok(itemRow.metadata_json.length < 1024, `expected compact metadata_json, got ${itemRow.metadata_json.length} bytes`);
  const parsedMeta = JSON.parse(itemRow.metadata_json) as { codingSession: Record<string, unknown> };
  assert.equal(parsedMeta.codingSession.events, undefined);
  assert.equal(parsedMeta.codingSession.revisions, undefined);
  assert.equal(parsedMeta.codingSession.eventCount, 2);
  assert.equal(parsedMeta.codingSession.headCount, 2);
  assert.equal(parsedMeta.codingSession.activeCount, 2);

  // Verify raw tool stdout is absent from items and coding_session_events.
  assert.ok(!itemRow.metadata_json.includes('SECRET_TOOL_STDOUT_'));
  assert.ok(!itemRow.payload_json.includes('SECRET_TOOL_STDOUT_'));
  const heads = readCodingSessionEvents(store.db, 'src-coding', group);
  assert.equal(heads.length, 2);
  const storedUser = heads.find(h => h.externalId === 'ev-user-1')!;
  const storedTool = heads.find(h => h.externalId === 'ev-tool-1')!;
  assert.equal(storedUser.isConversation, true);
  assert.equal(storedUser.item?.text, 'Please summarize this run.');
  assert.equal(storedTool.isConversation, false);
  assert.equal(storedTool.item, undefined);

  // Exact duplicate replay returns duplicate: true.
  const dup = await sources.upsertBatch('src-coding', [{ ...toolItem, observedAt: '2026-10-10T01:00:00.000Z' }]);
  assert.equal(dup.receipts[0]!.duplicate, true);

  // Same (externalId, revision) with mutated tool text MUST still raise 409 conflict.
  await assert.rejects(
    sources.upsertBatch('src-coding', [{ ...toolItem, text: hugeToolBody + 'TAMPERED' }]),
    { statusCode: 409 },
  );

  // Pure tool-only append advances checkpoint without altering items.payload_json.
  const cpBefore = codingGroupCheckpoint(store.db, 'src-coding', group);
  const payloadBefore = itemRow.payload_json;
  await sources.upsertBatch('src-coding', [
    makeItem({
      externalId: 'ev-tool-2',
      role: 'tool_call',
      text: 'MORE_SECRET_ARGS_'.repeat(3000),
      entry: 3,
      recordedAt: '2026-10-10T00:00:03.000Z',
    }),
  ]);
  const afterTool = store.db
    .prepare('SELECT payload_json, revision FROM items WHERE source_id=? AND external_id=?')
    .get('src-coding', codingSessionExternalId(group)) as { payload_json: string; revision: string };
  assert.notEqual(afterTool.revision, cpBefore);
  assert.equal(afterTool.payload_json, payloadBefore);

  // Tail conversation append uses appendOnly and keeps existing turn.
  await sources.upsertBatch('src-coding', [
    makeItem({
      externalId: 'ev-asst-1',
      role: 'assistant',
      attribution: 'agent',
      channel: 'final',
      text: 'All checks passed.',
      entry: 4,
      recordedAt: '2026-10-10T00:00:04.000Z',
    }),
  ]);
  const afterAppend = store.db
    .prepare('SELECT payload_json, body_text FROM items WHERE source_id=? AND external_id=?')
    .get('src-coding', codingSessionExternalId(group)) as { payload_json: string; body_text: string };
  assert.ok(afterAppend.body_text.includes('Please summarize this run.'));
  assert.ok(afterAppend.body_text.includes('All checks passed.'));
  assert.equal(materials.list().items.length, 1);
});

test('preserves relation metadata on non-conversation tool_result launch without storing tool text', async t => {
  const { store, sources, materials } = await setup(t);
  const turnId = '11111111-1111-4111-8111-111111111111';
  const childSessionId = '22222222-2222-4222-8222-222222222222';
  const launchCall = makeItem({
    externalId: 'ev-launch',
    role: 'tool_result',
    text: 'DO_NOT_STORE_LAUNCH_BODY',
    entry: 1,
    launch: { childSessionId, turnId },
  });
  const group = codingGroupKey(launchCall);
  await sources.upsertBatch('src-coding', [launchCall]);

  const heads = readCodingSessionEvents(store.db, 'src-coding', group);
  assert.equal(heads.length, 1);
  assert.equal(heads[0]!.hasRelations, true);
  assert.equal(heads[0]!.item?.text, '');
  assert.deepEqual(heads[0]!.item?.document?.coding?.launch, { childSessionId, turnId });

  const mat = materials.list().items[0]!;
  const base = materials.codingBase(mat.id);
  assert.ok(base?.codingRelations.some(r => r.kind === 'launch' && r.turnId === turnId));
});

test('handles cross-session event move and cleans up indexed tables on forget', async t => {
  const { store, sources, runtime } = await setup(t);
  const evA = makeItem({
    externalId: 'ev-move',
    revision: 'r1',
    observedAt: '2026-10-10T00:00:00.000Z',
    sessionId: 'sess-a',
    role: 'user',
    attribution: 'human',
    text: 'Hello from A',
  });
  const evB = makeItem({
    externalId: 'ev-move',
    revision: 'r2',
    observedAt: '2026-10-10T00:05:00.000Z',
    sessionId: 'sess-b',
    role: 'user',
    attribution: 'human',
    text: 'Moved to B',
  });
  await sources.upsertBatch('src-coding', [evA]);
  await sources.upsertBatch('src-coding', [evB]);

  assert.equal(readCodingSessionEvents(store.db, 'src-coding', codingGroupKey(evA)).length, 0);
  const headsB = readCodingSessionEvents(store.db, 'src-coding', codingGroupKey(evB));
  assert.equal(headsB.length, 1);
  assert.equal(headsB[0]!.item?.text, 'Moved to B');

  runtime.forget('src-coding');
  assert.equal((store.db.prepare('SELECT COUNT(*) c FROM coding_session_events WHERE source_id=?').get('src-coding') as { c: number }).c, 0);
  assert.equal((store.db.prepare('SELECT COUNT(*) c FROM coding_session_revisions WHERE source_id=?').get('src-coding') as { c: number }).c, 0);
});

test('migrateLegacyCodingSessions extracts inline events/revisions idempotently and strips tool text', async t => {
  const { store, sources } = await setup(t);
  const userItem = sourceItemSchema.parse(makeItem({
    externalId: 'leg-user',
    revision: 'r1',
    role: 'user',
    attribution: 'human',
    text: 'Legacy visible prompt',
    sessionId: 'sess-legacy',
  }));
  const toolItem = sourceItemSchema.parse(makeItem({
    externalId: 'leg-tool',
    revision: 'r1',
    role: 'tool_result',
    text: 'LEGACY_RAW_TOOL_OUTPUT_'.repeat(200),
    sessionId: 'sess-legacy',
  }));
  const group = codingGroupKey(userItem);
  const extId = codingSessionExternalId(group);
  const { observedAt: _u, ...uSem } = userItem;
  const { observedAt: _t, ...tSem } = toolItem;
  const legacyMeta = {
    codingSession: {
      group,
      checkpoint: 'cp-legacy-1',
      appendEpoch: 2,
      eventCount: 2,
      bytes: 9999,
      events: { 'leg-user': userItem, 'leg-tool': toolItem },
      revisions: {
        [JSON.stringify(['leg-user', 'r1'])]: { hash: hashValue(uSem), observedAt: userItem.observedAt },
        [JSON.stringify(['leg-tool', 'r1'])]: { hash: hashValue(tSem), observedAt: toolItem.observedAt },
      },
    },
  };
  store.db
    .prepare(
      `INSERT INTO items(id,kind,modality,source_id,source_kind,external_id,revision,title,body_text,content_text,occurred_at,metadata_json,created_at,updated_at)
       VALUES('legacy-item-1','coding-agent','conversation','src-coding','coding-agent',?,?,?,?,?,?,?,?,?)`,
    )
    .run(extId, 'cp-legacy-1', 'sess-legacy', '', '', '2026-10-10T00:00:00.000Z', JSON.stringify(legacyMeta), '2026-10-10T00:00:00.000Z', '2026-10-10T00:00:00.000Z');

  const firstRun = migrateLegacyCodingSessions(store.db);
  assert.deepEqual(firstRun, { migratedSessions: 1, migratedEvents: 2, migratedRevisions: 2 });
  const secondRun = migrateLegacyCodingSessions(store.db);
  assert.deepEqual(secondRun, { migratedSessions: 0, migratedEvents: 0, migratedRevisions: 0 });

  const row = store.db.prepare('SELECT metadata_json FROM items WHERE id=?').get('legacy-item-1') as { metadata_json: string };
  assert.ok(!row.metadata_json.includes('LEGACY_RAW_TOOL_OUTPUT_'));
  const summary = (JSON.parse(row.metadata_json) as { codingSession: Record<string, unknown> }).codingSession;
  assert.equal(summary.checkpoint, 'cp-legacy-1');
  assert.equal(summary.appendEpoch, 2);
  assert.equal(summary.eventCount, 2);
  assert.equal(summary.bytes, 9999);
  assert.equal(summary.events, undefined);
  assert.equal(summary.revisions, undefined);

  // Deduplication and 409 checks still work against migrated revision hashes.
  const dup = await sources.upsertBatch('src-coding', [toolItem]);
  assert.equal(dup.receipts[0]!.duplicate, true);
  await assert.rejects(
    sources.upsertBatch('src-coding', [{ ...toolItem, text: 'DIFFERENT' }]),
    { statusCode: 409 },
  );
});

test('dedup lookup uses indexed tables without scanning sibling sessions', async t => {
  const { store, sources } = await setup(t);
  const plan = store.db
    .prepare('EXPLAIN QUERY PLAN SELECT content_hash FROM coding_session_revisions WHERE source_id=? AND external_id=? AND revision=?')
    .all('src-coding', 'ev', 'r1') as Array<{ detail: string }>;
  assert.ok(plan.some(p => /SEARCH coding_session_revisions USING PRIMARY KEY/i.test(p.detail)), JSON.stringify(plan));

  // Seed 200 sibling sessions, then verify a single new batch stays fast.
  const seed = Array.from({ length: 200 }, (_, i) =>
    makeItem({
      externalId: `seed-${i}`,
      sessionId: `sess-${i}`,
      role: 'user',
      attribution: 'human',
      text: `Prompt ${i}`,
    }),
  );
  await sources.upsertBatch('src-coding', seed);
  const t0 = performance.now();
  await sources.upsertBatch('src-coding', [
    makeItem({
      externalId: 'new-1',
      sessionId: 'sess-new',
      role: 'tool_result',
      text: 'x'.repeat(2000),
    }),
  ]);
  const elapsed = performance.now() - t0;
  assert.ok(elapsed < 1000, `expected fast indexed ingest, took ${elapsed.toFixed(1)}ms`);
});

test('forget removes coding text and its FTS keys only for the erased source', async t => {
  const { store, sources, runtime } = await setup(t);
  sources.register({id:'other-coding',name:'Other generated source',kind:'coding-agent',deviceId:'dev-2',platform:'macos'});
  const term='GeneratedCodingSearchToken';
  for(const id of ['src-coding','other-coding']){
    await sources.upsertBatch(id,[makeItem({externalId:'event',role:'user',attribution:'human',text:term})]);
  }
  const matches=()=>store.db.prepare("SELECT item_id FROM items_fts WHERE kind='coding-agent' AND items_fts MATCH ?").all(term).map(row=>row.item_id);
  const removed=store.db.prepare("SELECT id FROM items WHERE source_id='src-coding' AND modality='conversation'").get()!.id;
  assert.equal(matches().length,2);
  const control=matches().filter(id=>id!==removed);
  assert.equal(control.length,1);
  runtime.forget('src-coding');
  assert.deepEqual(matches(),control);
  assert.equal(store.db.prepare("SELECT 1 FROM items_fts_keys WHERE item_id=? AND kind='coding-agent'").get(removed),undefined);
});
