import {openTestStore} from './helpers/pg-test-harness.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sourceItemSchema, type SourceItem } from '@mote/shared';
import { builtInSourceAdapters, SourceAdapterRegistry } from '../../desktop/src/source-adapters.js';
import { SourceSync } from '../../desktop/src/source-sync.js';
import { sourceWork } from '../../desktop/src/background.js';
import type { CodingCheckpoint } from '../../desktop/src/coding-agents.js';
import { DEFAULT_SOURCE_OPTIONS, type SourceRequest, type SourceScan } from '../../desktop/src/source-types.js';
import { readCodingSessionEvents, type CodingSessionSummary, type StoredCodingEventHead } from '../src/coding-conversation.js';
import { EvidenceStore as Store } from '../src/evidence-store.js';
import { MaterialStore } from '../src/materials.js';
import { SourcePipelineRuntime } from '../src/source-pipelines.js';
import { SourceStore } from '../src/sources.js';
import { testScope } from './fixtures/plugin-scope.js';

async function readSessionMeta(store: Store, sourceId: string): Promise<CodingSessionSummary & { heads: StoredCodingEventHead[] }> {
  const row = await store.db
    .get("SELECT metadata_json::text AS metadata_json FROM items WHERE source_id=$1 AND modality='conversation' AND external_id LIKE 'coding-session:%' LIMIT 1", [sourceId]) as { metadata_json: string } | undefined;
  assert.ok(row, 'expected coding conversation item row');
  const parsed = JSON.parse(row.metadata_json) as { codingSession: CodingSessionSummary & { events?: unknown; revisions?: unknown } };
  assert.equal(parsed.codingSession.events, undefined, 'events must not be inlined inside items.metadata_json');
  assert.equal(parsed.codingSession.revisions, undefined, 'revisions must not be inlined inside items.metadata_json');
  const heads = await readCodingSessionEvents(store.db, sourceId, parsed.codingSession.group);
  return { ...parsed.codingSession, heads };
}

test('rescanning OpenCode repairs recorded times under stable event identities without rewriting immutable revisions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'mote-opencode-time-replay-'));
  const databasePath = join(root, 'opencode.db');
  const at = Date.parse('2026-09-21T14:13:20Z');
  const session = 'generated-session';
 // Generated OpenCode input uses its own file format. Central opens PostgreSQL.
  const database = new DatabaseSync(databasePath);
  try {
    database.exec(`CREATE TABLE session_v2 (id TEXT PRIMARY KEY,parent_id TEXT,directory TEXT NOT NULL,title TEXT,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL);
CREATE TABLE session_message (id TEXT PRIMARY KEY,session_id TEXT NOT NULL,type TEXT NOT NULL,seq INTEGER NOT NULL,time_created INTEGER NOT NULL,time_updated INTEGER NOT NULL,data TEXT NOT NULL);`);
    database.prepare('INSERT INTO session_v2 VALUES (?,?,?,?,?,?)').run(session, null, '/generated/project', 'Generated session', at, at + 9000);
    const message = database.prepare('INSERT INTO session_message VALUES (?,?,?,?,?,?,?)');
    message.run('user', session, 'user', 1, at, at + 9000, JSON.stringify({ text: 'Generated owner request' }));
    message.run('assistant', session, 'assistant', 2, at + 1000, at + 9000, JSON.stringify({ time: { completed: at + 2000 }, finish: 'stop', content: [{ type: 'text', text: 'Generated reply. '.repeat(600) }] }));
    message.run('tools', session, 'assistant', 3, at + 2000, at + 9000, JSON.stringify({ time: { completed: at + 3000 }, content: [{ type: 'tool', id: 'generated-call', name: 'generated', time: { created: at + 2100, completed: at + 2200 }, state: { status: 'completed', content: [{ type: 'text', text: 'Generated tool output' }] } }] }));
    message.run('system', session, 'system', 4, at + 3000, at + 9000, JSON.stringify({ text: 'Generated host instruction' }));
    message.run('synthetic', session, 'synthetic', 5, at + 4000, at + 9000, JSON.stringify({ text: 'Generated host context' }));
    message.run('running', session, 'assistant', 6, at + 5000, at + 9000, JSON.stringify({ time: { created: at + 5000, completed: null }, content: [{ type: 'text', text: 'Generated unfinished reply' }] }));
  } finally {
    database.close();
  }
  const store = await openTestStore(join(root, 'central'));
  const materials = new MaterialStore(store);
  const runtime = new SourcePipelineRuntime(store, materials, [], testScope(t));
  await runtime.ready;
  const sources = new SourceStore(store, runtime);
  t.after(async () => {
    await sourceWork.close();
    await runtime.close();
    await store.close();
    await rm(root, { recursive: true, force: true });
  });
  const source = { ...DEFAULT_SOURCE_OPTIONS, id: 'generated-opencode', name: 'Generated OpenCode', kind: 'coding-agent', agent: 'opencode' as const, path: databasePath, deviceId: 'generated-device', platform: 'macos' as const, enabled: true };
  await sources.register({ id: source.id, name: source.name, kind: source.kind, deviceId: source.deviceId, platform: source.platform });
  const currentAdapter = builtInSourceAdapters().get('coding-agent');
  const adapters = new SourceAdapterRegistry().register({ ...currentAdapter, version: currentAdapter.version + 1 });
  const statePath = join(root, 'source.json');
  let engine = new SourceSync(statePath);
  await engine.initialize();
  const scan = (checkpoint?: ReturnType<SourceSync['checkpoint']>) =>
    adapters.scan({ source, checkpoint, signal: new AbortController().signal, priorityPaths: [], stateDirectory: root, helperPath: '/never-run-helper', scope: { start: '2026-01-01', end: '2026-12-31' } });
  let loseAck = false;
  const request: SourceRequest = async (route, body) => {
    if (route === '/api/sources') return source;
    assert.ok(route.startsWith(`/api/sources/${source.id}/items`), route);
    const wire = JSON.parse(JSON.stringify(body));
    const items = (wire.items ?? [wire]).map((item: unknown) => sourceItemSchema.parse(item)) as SourceItem[];
    const received = await sources.upsertBatch(source.id, items);
    if (loseAck) {
      loseAck = false;
      throw new Error('Generated ACK loss after raw commit');
    }
    const receipts = received.receipts.map(ack => ({ ...ack, receipt: { ...ack, version: 2, kind: 'source-item', state: 'received' } }));
    return wire.items ? { receipts } : receipts[0];
  };

  const initial = await scan();
  assert.equal(initial.complete, false);
  assert.equal(initial.items.length, 7);
  assert.equal(initial.skipped, 0);
  const legacy: SourceScan = {
    ...initial,
    items: initial.items.map(item =>
      item.document!.coding!.role.startsWith('tool_') ? item : { ...item, document: { ...item.document!, timeBasis: 'unknown', recordedAt: undefined } },
    ),
  };
  await engine.stage(legacy, false, '2026-10-01T00:00:00Z');
  await engine.flush(source, request);
  const initialMeta = await readSessionMeta(store, source.id);
  const group = initialMeta.group;
  const originals = initialMeta.heads;
  assert.equal(originals.length, 7);
  const checkpoint = engine.checkpoint();
  assert.deepEqual((await scan(checkpoint)).items, []);

  const adapterVersion = adapters.get(source.kind).version;
  await engine.ensureAdapterVersion(adapterVersion);
  assert.equal(engine.checkpoint(), undefined);
  const correctedAt = '2026-10-02T00:00:00Z';
  const replay = await scan(engine.checkpoint());
  await engine.stage(replay, false, correctedAt);
  const pending = engine.pendingContent();
  loseAck = true;
  await assert.rejects(engine.flush(source, request), /Generated ACK loss/);
  engine = new SourceSync(statePath);
  await engine.initialize();
  assert.equal(JSON.stringify(engine.pendingContent()), JSON.stringify(pending));
  assert.deepEqual(engine.checkpoint(), replay.checkpoint);
  await engine.ensureAdapterVersion(adapterVersion);
  assert.deepEqual(engine.checkpoint(), replay.checkpoint);
  await engine.flush(source, request);
  assert.equal(engine.status().pending, 0);
  const drained = await scan(engine.checkpoint());
  assert.deepEqual(drained.items, []);
  assert.equal(drained.skipped, 0);
  assert.equal(drained.complete, false);
  assert.deepEqual((drained.checkpoint as CodingCheckpoint).opencode!.sessions[session].incomplete, ['running']);

  const meta = await readSessionMeta(store, source.id);
  const repaired = meta.heads;
  const oldById = new Map(originals.map(head => [head.externalId, head]));
  const legacyById = new Map(legacy.items.map(item => [item.externalId, item]));
  assert.equal(repaired.length, originals.length);
  for (const head of repaired) {
    const old = oldById.get(head.externalId)!;
    const legacyItem = legacyById.get(head.externalId)!;
    assert.ok(old);
    assert.ok(legacyItem);
    if (head.isConversation) {
      assert.ok(head.item && old.item, 'conversation events keep full SourceItem payload');
      assert.deepEqual(head.item.document!.coding, old.item.document!.coding);
      assert.equal(head.item.text, old.item.text);
      assert.equal(head.item.document!.timeBasis, 'recorded');
      const coding = head.item.document!.coding!;
      const expected = coding.role === 'assistant' ? at + 1000 : at;
      assert.equal(head.item.document!.recordedAt, new Date(expected).toISOString());
    } else {
      assert.equal(head.item, undefined, 'non-conversation/non-relation event bodies are stripped from coding_session_events');
    }
    if (legacyItem.document!.timeBasis === 'unknown') {
      assert.notEqual(head.revision, old.revision);
      assert.equal(head.observedAt, new Date(correctedAt).toISOString());
    } else {
      assert.equal(head.revision, old.revision);
    }
  }
  assert.ok(!JSON.stringify(repaired).includes('Generated tool output'), 'raw tool output must not be persisted');
  assert.equal(meta.eventCount, 12);
  const currentCheckpoint = await runtime.groupCheckpoint(source.id, group);
  await engine.stage(await scan(), false, '2026-10-03T00:00:00Z');
  await engine.flush(source, request);
  assert.equal(await runtime.groupCheckpoint(source.id, group), currentCheckpoint);
  assert.equal((await readSessionMeta(store, source.id)).eventCount, 12);
  assert.equal(engine.status().pending, 0);
  assert.ok(!JSON.stringify(repaired).includes('Generated unfinished reply'));
});
