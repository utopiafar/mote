import {CaptureTimeline} from '../src/capture-timeline.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PgTransaction } from '../src/pg-database.js';
import { buildApp } from '../src/app.js';
import { EvidenceStore } from '../src/evidence-store.js';
import { updateMemoryRowJson } from '../src/memory-storage-schema.js';
import { materialId } from '../src/materials.js';
import { fixtureMemoryResult } from './fixtures/memory-result.js';

const token = 'generated-query-indexes-e2e-token-1234567890';
const ownerHeaders = { authorization: `Bearer ${token}`, 'x-mote-ingress-version': '2' };

async function fixture(t: TestContext) {
  const directory = mkdtempSync(join(tmpdir(), 'mote-query-indexes-e2e-'));
  const runtime = await buildApp(
    {
      path: join(directory, 'mote.yaml'),
      privateCredential: { token, tokenPath: 'fixture-only' },
      initialDocument: {
        version: 1,
        revision: 0,
        storage: { dataDir: directory, maxExportBytes: 2_000_000 },
        server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
        execution: { insightIntervalHours: 0 },
        models: {
          deployment: {
            model: '',
            apiKey: '',
            allowUnauthenticatedLocal: false,
            protocol: 'deepseek',
            reasoningEffort: 'high',
          },
          embedding: { model: '', baseUrl: '', apiKey: '' },
        },
      },
    },
    { backgroundWorker: false, webRoot: join(directory, 'no-web') },
  );
  t.after(async () => {
    await runtime.app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await runtime.app.ready();
  await new Promise(resolve => setTimeout(resolve, 25));
  return { ...runtime, directory };
}

async function planOf(store: EvidenceStore, sql: string, ...params: unknown[]) {
  const rows = await store.db.all('EXPLAIN (ANALYZE, BUFFERS) ' + sql, params);
  return rows.map(row => row['QUERY PLAN']).join('\n');
}

// Observe each execution, including named queries and transaction-bound calls.
function statements(t: TestContext, store: EvidenceStore) {
  const pool = t.mock.method(store.db, 'query');
  const tx = t.mock.method(PgTransaction.prototype, 'query');
  return {
    reset() { pool.mock.resetCalls(); tx.mock.resetCalls(); },
    sql() { return [...pool.mock.calls, ...tx.mock.calls].map(c => c.arguments[0]); },
  };
}

test('E2E: PostgreSQL hot paths use targeted indexes without sorting ordered pages', async t => {
  const { app, store } = await fixture(t);
  const catalogRes = await app.inject({ url: '/api/library/catalog?limit=10', headers: ownerHeaders });
  assert.equal(catalogRes.statusCode, 200, catalogRes.body);
  await store.db.exec(`
    CREATE TEMP TABLE samples AS SELECT n,'generated-'||n id,
      '2026-10-01T00:00:00Z'::timestamptz + n*interval '1 day' sample_at FROM generate_series(1,5000) n;
    INSERT INTO items(id,kind,device_id,fingerprint,observed_at,occurred_at,context_at,observation_key,asset_hash,payload_json)
      SELECT id,'capture','dev',id,sample_at,sample_at,sample_at,id,CASE WHEN n=1 THEN id END,
        CASE WHEN n=5000 THEN '{"stateSeries":{"samples":[{"at":"2026-10-01T10:00:00Z"}]}}'::jsonb ELSE '{}' END FROM samples;
    INSERT INTO material_state(id,item_id,kind,metadata_json,updated_at)
      SELECT 'mh:'||id,id,'material_head',jsonb_build_object('sequence',1,'last_at',sample_at,'last_epoch',extract(epoch FROM sample_at)),sample_at FROM samples;
    INSERT INTO memories(id,sort_at) SELECT id,n FROM samples;
    INSERT INTO plugin_control_state(id,item_id,kind,created_at) SELECT id,id,'usage_tool_attempt',sample_at FROM samples;
    DROP TABLE samples; ANALYZE;`);
  // An ordered index scan must satisfy LIMIT directly. A top-N heapsort is
  // still a sort even when PostgreSQL never spills the work to disk.
  async function ordered(index: string, sql: string, ...params: unknown[]) {
    const plan = await planOf(store, sql, ...params);
    assert.match(plan, new RegExp('Index .*' + index));
    assert.doesNotMatch(plan, /Sort|temp (?:read|written)/);
  }
  await ordered('items_observation', `SELECT id FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL
    AND observation_key=$1 ORDER BY occurred_at,id LIMIT 1001`, 'generated-1');
  const climate = await planOf(store, `SELECT id FROM items WHERE fingerprint IS NOT NULL AND deleted_at IS NULL
    AND context_at >= $1 AND context_at <= $2`, '2026-10-01T00:00:00Z', '2026-10-31T00:00:00Z');
  assert.match(climate, /Index .*items_context/);
  assert.match(await planOf(store, 'SELECT DISTINCT asset_hash FROM items WHERE asset_hash IS NOT NULL AND deleted_at IS NULL'), /Index .*items_asset/);
  const heads = "SELECT h.item_id FROM material_state h WHERE h.kind='material_head' AND h.current ORDER BY ";
  await ordered('material_catalog_source_order', heads + "coalesce(to_timestamp((h.metadata_json->>'last_epoch')::float8),to_timestamp((h.metadata_json->>'first_epoch')::float8),h.updated_at) DESC,h.item_id DESC LIMIT 25");
  await ordered('material_head_library_order', heads + "coalesce(to_timestamp((h.metadata_json->>'last_epoch')::float8),h.updated_at) DESC,h.item_id DESC LIMIT 25");
  await ordered('memories_recent', "SELECT id FROM memories WHERE status!='stale' ORDER BY sort_at DESC,created_at DESC,id DESC LIMIT 31");
  const tools = await planOf(store, `SELECT content_text FROM plugin_control_state WHERE kind='usage_tool_attempt'
    AND created_at >= $1 AND created_at < $2`, '2026-10-01T00:00:00Z', '2026-10-31T00:00:00Z');
  assert.match(tools, /Index .*usage_tool_window/);
  const scope = store.captureBrowseScope({ after: '2026-10-01T00:00:00Z', before: '2026-10-03T00:00:00Z' });
  const sql = 'SELECT i.id FROM items i WHERE ' + scope.where;
  const timeline = await planOf(store, sql, ...scope.values);
  assert.match(timeline, /Index .*items_occurred/);
  assert.match(timeline, /Index .*items_state_series/);
  assert.doesNotMatch(timeline, /Seq Scan on items/);
  assert.deepEqual((await store.db.all(sql,scope.values)).map(r=>r.id).sort(), ['generated-1','generated-5000']);
});

test('E2E: GET /api/materials/:id and /source-view batch anchor checks and reuse read metadata across blocks', async t => {
  const { app, store, sources, materials } = await fixture(t);
  const queries = statements(t, store);
  await sources.register({
    id: 'generated-doc-source',
    name: 'Generated doc source',
    kind: 'custom',
    deviceId: 'generated-device',
    platform: 'import',
  });
  const ack = await sources.upsert('generated-doc-source', {
    externalId: 'generated-multi-block-doc',
    revision: '1',
    observedAt: '2026-10-15T08:00:00.000Z',
    kind: 'message',
    layer: 'original',
    text: 'Generated multi-block source body',
  });

  const blockCount = 60;
  const id = materialId('generated-doc-source', 'generated-multi-block-doc');
  const published = await materials.publish({
    id,
    kind: 'mote.message',
    schemaVersion: 1,
    title: 'Generated 60-block material',
    origin: {
      sourceId: 'generated-doc-source',
      externalId: 'generated-multi-block-doc',
      deviceId: 'generated-device',
      firstAt: '2026-10-15T08:00:00.000Z',
      lastAt: '2026-10-15T08:00:00.000Z',
    },
    coverage: { state: 'complete' },
    fidelity: { state: 'lossless' },
    retention: { original: 'retained', policy: 'keep' },
    members: [{ id: 'm0', kind: 'capture', ref: `capture:${ack.id}` }],
    blocks: Array.from({ length: blockCount }, (_, i) => ({
      id: `b-${i}`,
      kind: 'text' as const,
      format: 'plain' as const,
      text: `Block ${i} generated paragraph.`,
      memberIds: ['m0'],
    })),
  });

  // 1. GET /api/materials/:id with 60 anchors must NOT run 60 separate isCurrentEvidence queries.
  queries.reset();
  const detailRes = await app.inject({ url: `/api/materials/${id}`, headers: ownerHeaders });
  assert.equal(detailRes.statusCode, 200, detailRes.body);
  const detailBody = detailRes.json();
  assert.equal(detailBody.memorySource.status, 'ready');
  assert.equal(detailBody.memorySource.evidenceIds.length, blockCount);
  assert.ok(
    queries.sql().length < 25,
    `Expected batched anchor check (< 25 statements), got ${queries.sql().length}`,
  );

  // 2. GET /api/materials/:id/source-view with 32 blocks per page must reuse readMetadata (head lookup once, not 32x).
  queries.reset();
  const viewRes = await app.inject({
    url: `/api/materials/${id}/source-view?revision=${published.revision}&block=0&length=4000`,
    headers: ownerHeaders,
  });
  assert.equal(viewRes.statusCode, 200, viewRes.body);
  const viewBody = viewRes.json();
  assert.equal(viewBody.items.length, 32);
  // Include both the scalar read and the joined metadata read. A scalar
  // fallback per block must count against the same one-lookup budget.
  const headSelects = queries.sql().filter(sql => sql.includes("FROM material_state h WHERE h.id=$1")||
    sql.includes("JOIN material_state h ON h.id='mh:'||requested.id"));
  assert.ok(headSelects.some(sql=>sql.includes("h.id='mh:'||requested.id")&&sql.includes("h.kind='material_head'")));
  assert.equal(headSelects.length, 1, `Expected 1 material head lookup via withReadMetadata, got ${headSelects.length}`);

  // The fresh permission checks use v.head. Keep them independent from
  // metadata reuse and constant per page, including the response boundary.
  assert.equal(queries.sql().filter(sql=>sql.includes('JOIN material_state h ON h.id=v.head')).length,2);
  assert.equal(queries.sql().filter(sql=>sql.includes('AS block_id')&&sql.includes('AS payload')).length,1);

  // 3. Invalidating a single anchor must immediately drop it from currentEvidenceIds and flip memorySource off ready.
  assert.equal((await store.db.run("UPDATE material_state SET current=false WHERE kind='material_evidence' AND id='me:'||$1", [detailBody.memorySource.evidenceIds[10]])).changes, 1);
  assert.equal((await materials.currentEvidenceIds(detailBody.memorySource.evidenceIds)).size, blockCount - 1);
  const invalidatedRes = await app.inject({ url: `/api/materials/${id}`, headers: ownerHeaders });
  assert.equal(invalidatedRes.statusCode, 200, invalidatedRes.body);
  const invalidatedBody = invalidatedRes.json();
  assert.equal(invalidatedBody.coverage.reason, 'source_evidence_changed');
  assert.equal(invalidatedBody.memorySource.status, 'waiting');
});

test('E2E: GET /api/usage-statistics over 30 days runs O(1) SQL queries with exact daily & total counts', async t => {
  const { app, store } = await fixture(t);
  const sample = {
    deviceId: 'generated-mac',
    deviceName: 'Generated Mac',
    platform: 'macos' as const,
    durationMs: 0,
    appId: 'com.generated.editor',
    appName: 'Editor',
    privacy: { mode: 'none' as const },
  };
  const dates = ['2026-10-02', '2026-10-15', '2026-10-28'];
  for (const day of dates) {
    await store.ingest({
      ...sample,
      id: randomUUID(),
      capturedAt: `${day}T04:00:00.000Z`,
      source: 'screen',
      ocrText: `Generated screen on ${day}`,
    });
  }

  const queries = statements(t, store);
  const result = await app.inject({
      url: '/api/usage-statistics?from=2026-10-01&to=2026-10-30&timeZone=Asia/Shanghai',
      headers: ownerHeaders,
  });
  const executions = queries.sql();
  assert.equal(result.statusCode, 200, result.body);
  const summary = result.json();
  assert.equal(summary.days.length, 30);
  assert.equal(summary.total.captures.screen, 3);
  for (const day of dates) {
    const entry = summary.days.find((d: { day: string }) => d.day === day);
    assert.equal(entry?.captures.screen, 1, `Expected 1 capture on ${day}`);
  }
  const usageSqls = executions.filter(sql =>
    sql.includes('FROM items') ||
    sql.includes('conversation_turns') ||
    sql.includes('usage_tool_attempt') ||
    sql.includes('FROM jobs'),
  );
  assert.ok(
    usageSqls.length <= 6,
    `Expected O(1) usage SQL statements (<= 6), got ${usageSqls.length}: ${JSON.stringify(usageSqls)}`,
  );
});

test('E2E: GET /api/plugins/time-allocation/summary over 30 days runs O(1) SQL queries and ignores screen noise', async t => {
  const { app, store } = await fixture(t);
  await store.ingestBatch([
    {
      id: randomUUID(),
      deviceId: 'generated-mac',
      deviceName: 'Generated Mac',
      platform: 'macos',
      source: 'activity',
      capturedAt: '2026-10-05T03:00:00.000Z',
      durationMs: 120_000,
      appId: 'com.microsoft.VSCode',
      appName: 'VS Code',
      privacy: { collection: 'activity', mode: 'none' },
      ocrText: '',
    },
    {
      id: randomUUID(),
      deviceId: 'generated-mac',
      deviceName: 'Generated Mac',
      platform: 'macos',
      source: 'activity',
      capturedAt: '2026-10-20T05:00:00.000Z',
      durationMs: 180_000,
      appId: 'com.apple.Safari',
      appName: 'Safari',
      privacy: { collection: 'activity', mode: 'none' },
      ocrText: '',
    },
    {
      id: randomUUID(),
      deviceId: 'generated-mac',
      deviceName: 'Generated Mac',
      platform: 'macos',
      source: 'media',
      capturedAt: '2026-10-20T05:10:00.000Z',
      durationMs: 60_000,
      appId: 'com.spotify.client',
      appName: 'Spotify',
      metadata: {
        version: 1,
        observedAt: '2026-10-20T05:10:00.000Z',
        media: {
          status: 'available',
          sessions: [
            {
              sessionId: 'generated-media-session-1',
              appId: 'com.spotify.client',
              appName: 'Spotify',
              title: 'Generated Track',
              playbackState: 'playing',
              appVisibility: 'background',
              playbackType: 'local',
              durationMs: 60_000,
            },
          ],
        },
      },
      ocrText: '',
    },
    // Screen noise across multiple days should not inflate query count or duration
    ...Array.from({ length: 20 }, (_, i) => ({
      id: randomUUID(),
      deviceId: 'generated-mac',
      deviceName: 'Generated Mac',
      platform: 'macos' as const,
      source: 'screen' as const,
      capturedAt: `2026-10-${String((i % 25) + 1).padStart(2, '0')}T06:00:00.000Z`,
      durationMs: 0,
      appId: 'com.generated.noise',
      appName: 'Noise',
      ocrText: 'Large generated screen text '.repeat(50),
    })),
  ]);

  const queries = statements(t, store);
  const result = await app.inject({
      url: '/api/plugins/time-allocation/summary?from=2026-10-01&to=2026-10-30&tz=Asia/Shanghai',
      headers: ownerHeaders,
  });
  const executions = queries.sql();
  assert.equal(result.statusCode, 200, result.body);
  const body = result.json();
  assert.equal(body.totalMeasuredMs, 300_000);
  assert.equal(body.totalMediaPlaybackMs, 60_000);
  assert.equal(body.days.length, 2);
  assert.ok(
    executions.length <= 15,
    `Expected O(1) SQL statements for 30-day time-allocation summary (<= 15), got ${executions.length}`,
  );
});

test('E2E: memories.sort_at ordering, rollback safety, and upgraded-vault observation_key backfill', async t => {
  const { app, store, directory } = await fixture(t);
  const early = {
    id: randomUUID(),
    deviceId: 'generated-dev',
    deviceName: 'Generated',
    platform: 'import' as const,
    source: 'note' as const,
    capturedAt: '2026-09-01T10:00:00.000Z',
    durationMs: 0,
    ocrText: 'Generated early note decision.',
  };
  const late = {
    id: randomUUID(),
    deviceId: 'generated-dev',
    deviceName: 'Generated',
    platform: 'import' as const,
    source: 'note' as const,
    capturedAt: '2026-10-20T10:00:00.000Z',
    durationMs: 0,
    ocrText: 'Generated late note decision.',
  };
  await store.ingestBatch([early, late]);

  // Verify observation_key populated on insert and aggregate works via index.
  const keys = await store.db.all('SELECT id, observation_key FROM items WHERE id IN ($1, $2)', [early.id, late.id]) as {
    id: string;
    observation_key: string | null;
  }[];
  assert.equal(keys.length, 2);
  assert.ok(keys.every(k => typeof k.observation_key === 'string' && k.observation_key.length === 64));

  // Extract two memories in reverse order (late first, early second) and verify event-order sorting via sort_at.
  const memories = (await import('../src/memory.js')).openEvidenceMemoryRecords(store);
  const mLate = (await memories.extract(
    await fixtureMemoryResult(memories, {
      answer: JSON.stringify({
        memories: [
          {
            title: 'Late decision',
            statement: `Late decision [${late.id}]`,
            uncertainty: 'Fixture',
            evidenceIds: [late.id],
            evidence: [{ id: late.id, quote: late.ocrText }],
          },
        ],
      }),
      citations: [{ id: late.id, capturedAt: late.capturedAt, appName: 'Generated', excerpt: late.ocrText }],
      trace: [],
      runId: randomUUID(),
    }),
    'fixture',
  )).items[0]!;
  const mEarly = (await memories.extract(
    await fixtureMemoryResult(memories, {
      answer: JSON.stringify({
        memories: [
          {
            title: 'Early decision',
            statement: `Early decision [${early.id}]`,
            uncertainty: 'Fixture',
            evidenceIds: [early.id],
            evidence: [{ id: early.id, quote: early.ocrText }],
          },
        ],
      }),
      citations: [{ id: early.id, capturedAt: early.capturedAt, appName: 'Generated', excerpt: early.ocrText }],
      trace: [],
      runId: randomUUID(),
    }),
    'fixture',
  )).items[0]!;
  await memories.publish(mLate.id);
  await memories.publish(mEarly.id);

  const listRes = await app.inject({ url: '/api/memories?limit=10', headers: ownerHeaders });
  assert.equal(listRes.statusCode, 200, listRes.body);
  const titles = listRes.json().items.map((item: { title: string }) => item.title);
  assert.deepEqual(titles, ['Late decision', 'Early decision']);

  // Verify sort_at updates transactionally and rolls back cleanly.
  const sortAt = async (db: EvidenceStore['db']) => Number((await db.get('SELECT sort_at FROM memories WHERE id=$1', [mEarly.id]))!.sort_at);
  const beforeSortAt = await sortAt(store.db);
  assert.equal(beforeSortAt, Date.parse(early.capturedAt));
  const rollback = new Error('generated temporal rollback');
  await assert.rejects(store.db.transaction(async () => {
    const existingEarly = JSON.parse(String((await store.db.get('SELECT json::text FROM memories WHERE id=$1', [mEarly.id]))!.json));
    existingEarly.evidence[0].capturedAt = '2026-11-01T00:00:00.000Z';
    await updateMemoryRowJson(store.db, mEarly.id, existingEarly);
    assert.equal(await sortAt(store.db), Date.parse('2026-11-01T00:00:00.000Z'));
    throw rollback;
  }), error => error === rollback);
  assert.equal(await sortAt(store.db), beforeSortAt);

  // Reinstall a missing derived column and its native indexes over populated
  // Epoch 8 rows. The capture hash must be recovered from the canonical input.
  await store.db.run('UPDATE items SET observation_key=NULL WHERE id=$1', [early.id]);
  await store.db.exec('ALTER TABLE memories DROP COLUMN sort_at');
  await app.close();
  const reopened = await EvidenceStore.open(directory, {databaseUrl:'',maintenance:true});
  try {
    const backfilled = await reopened.db.get('SELECT observation_key FROM items WHERE id=$1', [early.id]);
    assert.equal(backfilled!.observation_key, keys.find(k => k.id === early.id)!.observation_key);
    assert.equal(await sortAt(reopened.db), beforeSortAt);
    assert.ok((await reopened.archive.aggregate(10)) >= 1);
  } finally { await reopened.close(); }
});

test('E2E: parent grants and JSONB ancestry avoid scanning job history on tick and import restore', async t => {
  const { store } = await fixture(t);
  await store.db.exec(`
    INSERT INTO jobs(id,operation_id,kind,pool,input,state,ancestors_json,payload_json)
      SELECT 'hist-'||n,'op-'||n,'context-dag.legacy','history','{}','succeeded',
        CASE WHEN n=2 THEN '["capture:test"]'::jsonb ELSE '[]'::jsonb END,
        jsonb_build_object('parentGrant',jsonb_build_object('stepId','old-parent-'||n)) FROM generate_series(1,6000) n;
    INSERT INTO memory_jobs(id,json) SELECT 'job-'||n,'{}' FROM generate_series(1,1000) n;
    INSERT INTO memory_batches(id,job_id,idx,json) SELECT 'batch-parent-'||n,'job-'||n,0,'{"status":"pending"}' FROM generate_series(1,1000) n;
    INSERT INTO jobs(id,operation_id,kind,pool,input,state,error)
      SELECT 'batch-parent-'||n,'job-'||n,'memory.batch','memory.batch','{}','waiting','semantic_processing_pending' FROM generate_series(1,1000) n;
    INSERT INTO jobs(id,operation_id,kind,pool,input,state,payload_json) VALUES
      ('one','capture:test','context-dag.semantic','semantic','{}','failed',
       '{"processor":"mote.coding-conversation-understanding","parentGrant":{"stepId":"batch-parent-1"},"config":{"memoryPreparation":true}}'),
      ('two','job-2','context-dag.prepare','semantic','{}','waiting','{"parentGrant":{"stepId":"batch-parent-2"}}');
    ANALYZE;`);
  const linkPlan = await planOf(store, `SELECT id,ancestors_json FROM jobs WHERE operation_id=$1
    UNION SELECT id,ancestors_json FROM jobs WHERE ancestors_json @> jsonb_build_array($1::text)`, 'capture:test');
  assert.match(linkPlan, /Index .*jobs_operation/);
  assert.match(linkPlan, /Index .*jobs_ancestors/);
  assert.doesNotMatch(linkPlan, /Seq Scan on jobs/);

  const siblingPlan = await planOf(
    store,
    "SELECT 1 FROM jobs sibling WHERE sibling.payload_json IS NOT NULL AND (sibling.payload_json#>>'{parentGrant,stepId}')=$1 AND sibling.state IN ('waiting','running','succeeded')",
    'batch-parent-1',
  );
  assert.ok(siblingPlan.includes('jobs_parent_grant_step'), `expected jobs_parent_grant_step index, got: ${siblingPlan}`);

  // Settlement starts from terminal semantic children. Each child looks up its
  // parent by ID and any live siblings by the parent grant.
  const settlementPlan = await planOf(
    store,
    `WITH candidates AS MATERIALIZED (
      SELECT child.id AS child_id, child.state AS child_state, child.payload_json AS child_payload, parent.id AS parent_id
      FROM jobs child
      JOIN jobs parent ON parent.id=(child.payload_json#>>'{parentGrant,stepId}')
      JOIN memory_batches b ON b.id=parent.id
      JOIN memory_jobs j ON j.id=b.job_id
      WHERE child.pool='semantic' AND child.kind='context-dag.semantic'
        AND child.state IN ('failed','succeeded') AND child.payload_json IS NOT NULL
        AND (child.payload_json#>>'{parentGrant,stepId}') IS NOT NULL
        AND (child.payload_json->>'processor')='mote.coding-conversation-understanding'
        AND child.payload_json#>>'{config,memoryPreparation}'='true'
        AND parent.pool='memory.batch' AND parent.kind='memory.batch' AND parent.state='waiting' AND parent.available_at<=$1
        AND parent.error IN ('semantic_processing_pending','background_model_authorization_required','interrupted')
    )
    SELECT DISTINCT c.parent_id AS id, c.child_state AS childState
    FROM candidates c
    WHERE NOT EXISTS(SELECT 1 FROM jobs sibling
      WHERE sibling.payload_json IS NOT NULL
        AND (sibling.payload_json#>>'{parentGrant,stepId}')=c.parent_id
        AND sibling.state IN ('waiting','running','succeeded')
        AND sibling.kind LIKE 'context-dag.%'
        AND sibling.id!=c.child_id)`,
    Date.now(),
  );
  assert.match(settlementPlan, /Index .*jobs_kind_state on jobs child/, `settlementPlan: ${settlementPlan}`);
  assert.match(settlementPlan, /(?:Index Scan using jobs_parent_grant_step on jobs sibling|Bitmap Heap Scan on jobs sibling[^]*Bitmap Index Scan on jobs_parent_grant_step)/, `settlementPlan: ${settlementPlan}`);
  assert.match(settlementPlan, /Index .*jobs_pkey on jobs parent/, `settlementPlan: ${settlementPlan}`);
  assert.doesNotMatch(settlementPlan, /Seq Scan on jobs (?:child|sibling|parent)|jobs_recovery_deadline/, `settlementPlan: ${settlementPlan}`);

  const pendingPrepPlan = await planOf(
    store,
    `SELECT e.available_at FROM memory_batches b
     JOIN jobs e ON e.kind LIKE 'context-dag.%' AND e.payload_json IS NOT NULL
       AND (e.payload_json#>>'{parentGrant,stepId}')=$1
     WHERE b.job_id=$2 AND b.id=$3 AND e.state IN ('waiting','running') ORDER BY e.available_at LIMIT 1`,
    'batch-parent-1',
    'job-1',
    'batch-parent-1',
  );
  assert.match(pendingPrepPlan, /(?:Index Scan using jobs_parent_grant_step on jobs e|Bitmap Heap Scan on jobs e[^]*Bitmap Index Scan on jobs_parent_grant_step)/, `pendingPrepPlan: ${pendingPrepPlan}`);
});

test('timeline pages and expansions compute their cursor and results from one scoped session query',async t=>{
  const {store,app}=await fixture(t);
  const timeline=new CaptureTimeline(store),range={after:'2026-01-01T00:00:00Z',before:'2026-01-02T00:00:00Z',timeZone:'UTC',limit:1};
  const queries=statements(t,store);
  const scopes=()=>queries.sql().filter(sql=>sql.includes('scope_records AS')).length;
  const empty=await timeline.page(range,'generated');
  assert.deepEqual(empty.items,[]);
  assert.ok(empty.revision);
  assert.equal(scopes(),1,'the empty result still carries the digest');
  const id=randomUUID();
  const response=await app.inject({method:'POST',url:'/api/captures',headers:ownerHeaders,payload:{
    id,deviceId:'generated',deviceName:'Generated',platform:'macos',capturedAt:range.after,durationMs:1000,
    appId:'generated',appName:'Generated',windowTitle:'',source:'activity',ocrText:'',metadata:{version:1,observedAt:range.after},privacy:{collection:'activity',mode:'none'}}});
  assert.equal(response.statusCode,201,response.body);
  queries.reset();
  const page=await timeline.page(range,'generated');
  assert.notEqual(page.revision,empty.revision);
  assert.equal(page.items[0]?.type,'group');
  assert.equal(scopes(),1);
  queries.reset();
  const members=await timeline.members(range,'generated',page.items[0]!.id);
  assert.equal(members.revision,page.revision);
  assert.deepEqual(members.items.map(m=>m.record.id),[id]);
  assert.equal(scopes(),1);
});

test('note search resolves file membership and presentation roles in sets without archive accounting',async t=>{
  const {app,store}=await fixture(t);
  const ids=Array.from({length:12},()=>randomUUID());
  const others=Array.from({length:12},()=>randomUUID());
  for(const [offset,id] of [...others,...ids].entries()){
    const index=offset-others.length;
    const text=index<0?'Unrelated note '+index:index===0?'星图 星图':'合成记录 星图 Generated note '+index;
    const response=await app.inject({method:'POST',url:'/api/notes',headers:ownerHeaders,payload:{
      id,deviceId:'generated',deviceName:'Generated',platform:'import',text,capturedAt:new Date(Date.UTC(2026,0,1,0,0,index)).toISOString()}});
    assert.equal(response.statusCode,201,response.body);
  }
  // The oldest matching note is the strongest lexical hit. The merged context
  // page must still use source time, including across different readers.
  const recall=await store.searchPage({query:'星图',limit:30});
  assert.equal(recall.items[0]?.id,ids[0]);
  const queries=statements(t,store);
  const response=await app.inject({url:'/api/context/search?'+new URLSearchParams({query:'星图',limit:'30'}),headers:ownerHeaders});
  assert.equal(response.statusCode,200,response.body);
  assert.deepEqual(response.json().items.map((item:{id:string})=>item.id),ids.slice().reverse());
  assert.equal(response.json().coverage.originalLatestAt,'2026-01-01T00:00:11.000Z');
  const sql=queries.sql();
  assert.equal(sql.filter(q=>q.startsWith('SELECT id FROM files WHERE id=$1 UNION ALL')).length,0);
  assert.equal(sql.filter(q=>q.startsWith('SELECT 1 FROM material_state WHERE id=$1')).length,0);
  assert.equal(sql.filter(q=>q.includes('pg_column_size')).length,0);
  assert.equal(sql.filter(q=>q.includes('WITH RECURSIVE originals(')).length,1,'one revision walk keyed by original');
  assert.equal(sql.filter(q=>q.includes('WITH RECURSIVE originals_by_channel(')).length,1,'one separate channel walk keyed by request');
  assert.ok(sql.length<=24,`twelve notes issued ${sql.length} queries`);
});
