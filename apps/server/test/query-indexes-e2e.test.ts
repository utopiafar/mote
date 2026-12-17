import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { StatementSync } from 'node:sqlite';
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

function planOf(store: EvidenceStore, sql: string, ...params: (string | number | null)[]): string {
  const rows = store.db.prepare('EXPLAIN QUERY PLAN ' + sql).all(...params) as Array<{ detail?: string }>;
  return rows.map(row => String(row.detail ?? '')).join(' | ');
}

function countStatements<T>(store: EvidenceStore, work: () => Promise<T>): Promise<{ result: T; executions: string[] }> {
  const executions: string[] = [];
  const originalPrepare = store.db.prepare.bind(store.db);
  (store.db as unknown as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    const stmt = originalPrepare(sql);
    const wrap = <K extends 'get' | 'all' | 'run' | 'iterate'>(method: K) => {
      const orig = stmt[method].bind(stmt) as (...args: unknown[]) => unknown;
      (stmt as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        executions.push(sql);
        return orig(...args);
      };
    };
    wrap('get');
    wrap('all');
    wrap('run');
    wrap('iterate');
    return stmt;
  };
  return work()
    .then(result => ({ result, executions }))
    .finally(() => {
      (store.db as unknown as { prepare: typeof originalPrepare }).prepare = originalPrepare;
    });
}

test('E2E: SQLite query plans use targeted indexes with zero temp B-tree sorts on hot paths', async t => {
  const { app, store } = await fixture(t);

  // Trigger lazy MaterialCatalog index installation via live HTTP.
  const catalogRes = await app.inject({ url: '/api/library/catalog?limit=10', headers: ownerHeaders });
  assert.equal(catalogRes.statusCode, 200, catalogRes.body);

  // 1. EvidenceArchive observation_key lookup
  const obsPlan = planOf(store, 'SELECT id FROM captures WHERE observation_key=? ORDER BY captured_at,id LIMIT 1001', 'a'.repeat(64));
  assert.match(obsPlan, /USING (COVERING )?INDEX captures_observation_key/, `obsPlan: ${obsPlan}`);
  assert.doesNotMatch(obsPlan, /TEMP B-TREE/, `obsPlan: ${obsPlan}`);

  // 2. ClimateMap effective-time range scan
  const climatePlan = planOf(
    store,
    'SELECT id FROM captures WHERE COALESCE(context_at,captured_at)>=? AND COALESCE(context_at,captured_at)<=?',
    '2026-10-01T00:00:00.000Z',
    '2026-10-31T00:00:00.000Z',
  );
  assert.match(climatePlan, /USING (COVERING )?INDEX captures_effective_time/, `climatePlan: ${climatePlan}`);

  // 3. Captures blob_hash partial index
  const blobPlan = planOf(store, 'SELECT DISTINCT blob_hash FROM captures WHERE blob_hash IS NOT NULL');
  assert.match(blobPlan, /USING (COVERING )?INDEX captures_blob_hash/, `blobPlan: ${blobPlan}`);

  // 4. MaterialCatalog order='source' (strftime sort)
  const sourceOrderPlan = planOf(
    store,
    "SELECT h.id FROM material_heads h WHERE h.retired=0 ORDER BY strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(h.last_at,h.first_at,h.updated_at)) DESC,h.id DESC LIMIT 25",
  );
  assert.match(sourceOrderPlan, /USING (COVERING )?INDEX material_catalog_source_order/, `sourceOrderPlan: ${sourceOrderPlan}`);
  assert.doesNotMatch(sourceOrderPlan, /TEMP B-TREE/, `sourceOrderPlan: ${sourceOrderPlan}`);

  // 5. MaterialStore order='library'
  const libraryOrderPlan = planOf(
    store,
    'SELECT h.id FROM material_heads h WHERE h.retired=0 ORDER BY COALESCE(h.last_at,h.updated_at) DESC,h.id DESC LIMIT 25',
  );
  assert.match(libraryOrderPlan, /USING (COVERING )?INDEX material_heads_library_order/, `libraryOrderPlan: ${libraryOrderPlan}`);
  assert.doesNotMatch(libraryOrderPlan, /TEMP B-TREE/, `libraryOrderPlan: ${libraryOrderPlan}`);

  // 6. MemoryStore event-order sort
  const memoryPlan = planOf(
    store,
    "SELECT id FROM memories WHERE json_extract(memories.json,'$.status')!='stale' ORDER BY memories.sort_at DESC,memories.created_at DESC,memories.id DESC LIMIT 31",
  );
  assert.match(memoryPlan, /USING INDEX memories_sort_order/, `memoryPlan: ${memoryPlan}`);
  assert.doesNotMatch(memoryPlan, /TEMP B-TREE/, `memoryPlan: ${memoryPlan}`);

  // 7. UsageStatistics tool attempts time range
  const toolPlan = planOf(
    store,
    "SELECT content_text FROM plugin_control_state WHERE kind='usage_tool_attempt' AND created_at>=? AND created_at<?",
    '2026-10-01T00:00:00.000Z',
    '2026-10-31T00:00:00.000Z',
  );
  assert.match(toolPlan, /USING INDEX plugin_control_state_kind_created/, `toolPlan: ${toolPlan}`);

  // 8. CaptureTimeline browse scope uses captures_time + captures_state_series instead of full SCAN captures
  const scope = store.captureBrowseScope({ after: '2026-10-01T00:00:00.000Z', before: '2026-10-02T00:00:00.000Z' });
  const timelinePlan = planOf(store, `SELECT id FROM captures${scope.where}`, ...(scope.values as (string | number)[]));
  assert.match(timelinePlan, /captures_time/, `timelinePlan: ${timelinePlan}`);
  assert.match(timelinePlan, /captures_state_series/, `timelinePlan: ${timelinePlan}`);
});

test('E2E: GET /api/materials/:id and /source-view batch anchor checks and reuse read metadata across blocks', async t => {
  const { app, store, sources, materials } = await fixture(t);
  // Install prepare spy before publishing so even MaterialStore's cached StatementSync handles are counted.
  const executions: string[] = [];
  const originalPrepare = store.db.prepare.bind(store.db);
  (store.db as unknown as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    const stmt = originalPrepare(sql);
    for (const method of ['get', 'all', 'run', 'iterate'] as const) {
      const orig = stmt[method].bind(stmt) as (...args: unknown[]) => unknown;
      (stmt as unknown as Record<string, unknown>)[method] = (...args: unknown[]) => {
        executions.push(sql);
        return orig(...args);
      };
    }
    return stmt;
  };
  t.after(() => {
    (store.db as unknown as { prepare: typeof originalPrepare }).prepare = originalPrepare;
  });

  sources.register({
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
  const published = materials.publish({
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
  executions.length = 0;
  const detailRes = await app.inject({ url: `/api/materials/${id}`, headers: ownerHeaders });
  assert.equal(detailRes.statusCode, 200, detailRes.body);
  const detailBody = detailRes.json();
  assert.equal(detailBody.memorySource.status, 'ready');
  assert.equal(detailBody.memorySource.evidenceIds.length, blockCount);
  assert.ok(
    executions.length < 25,
    `Expected batched anchor check (< 25 statements), got ${executions.length}`,
  );

  // 2. GET /api/materials/:id/source-view with 32 blocks per page must reuse readMetadata (head lookup once, not 32x).
  executions.length = 0;
  const viewRes = await app.inject({
    url: `/api/materials/${id}/source-view?revision=${published.revision}&block=0&length=4000`,
    headers: ownerHeaders,
  });
  assert.equal(viewRes.statusCode, 200, viewRes.body);
  const viewBody = viewRes.json();
  assert.equal(viewBody.items.length, 32);
  const headSelects = executions.filter(sql => sql.includes('FROM material_heads WHERE id=?'));
  assert.equal(headSelects.length, 1, `Expected 1 material_heads lookup via withReadMetadata, got ${headSelects.length}`);

  // 3. Invalidating a single anchor must immediately drop it from currentEvidenceIds and flip memorySource off ready.
  store.db.prepare('UPDATE material_evidence SET invalidated=1 WHERE id=?').run(detailBody.memorySource.evidenceIds[10]);
  assert.equal(materials.currentEvidenceIds(detailBody.memorySource.evidenceIds).size, blockCount - 1);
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

  const run = await countStatements(store, () =>
    app.inject({
      url: '/api/usage-statistics?from=2026-10-01&to=2026-10-30&timeZone=Asia/Shanghai',
      headers: ownerHeaders,
    }),
  );
  assert.equal(run.result.statusCode, 200, run.result.body);
  const summary = run.result.json();
  assert.equal(summary.days.length, 30);
  assert.equal(summary.total.captures.screen, 3);
  for (const day of dates) {
    const entry = summary.days.find((d: { day: string }) => d.day === day);
    assert.equal(entry?.captures.screen, 1, `Expected 1 capture on ${day}`);
  }
  const usageSqls = run.executions.filter(sql =>
    sql.includes('captures') ||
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

  const run = await countStatements(store, () =>
    app.inject({
      url: '/api/plugins/time-allocation/summary?from=2026-10-01&to=2026-10-30&tz=Asia/Shanghai',
      headers: ownerHeaders,
    }),
  );
  assert.equal(run.result.statusCode, 200, run.result.body);
  const body = run.result.json();
  assert.equal(body.totalMeasuredMs, 300_000);
  assert.equal(body.totalMediaPlaybackMs, 60_000);
  assert.equal(body.days.length, 2);
  assert.ok(
    run.executions.length <= 15,
    `Expected O(1) SQL statements for 30-day time-allocation summary (<= 15), got ${run.executions.length}`,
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
  const keys = store.db.prepare('SELECT id, observation_key FROM captures WHERE id IN (?, ?)').all(early.id, late.id) as {
    id: string;
    observation_key: string | null;
  }[];
  assert.equal(keys.length, 2);
  assert.ok(keys.every(k => typeof k.observation_key === 'string' && k.observation_key.length === 64));

  // Extract two memories in reverse order (late first, early second) and verify event-order sorting via sort_at.
  const memories = (await import('../src/memory.js')).openEvidenceMemoryRecords(store);
  const mLate = memories.extract(
    fixtureMemoryResult(memories, {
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
  ).items[0]!;
  const mEarly = memories.extract(
    fixtureMemoryResult(memories, {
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
  ).items[0]!;
  memories.publish(mLate.id);
  memories.publish(mEarly.id);

  const listRes = await app.inject({ url: '/api/memories?limit=10', headers: ownerHeaders });
  assert.equal(listRes.statusCode, 200, listRes.body);
  const titles = listRes.json().items.map((item: { title: string }) => item.title);
  assert.deepEqual(titles, ['Late decision', 'Early decision']);

  // Verify sort_at updates transactionally and rolls back cleanly.
  const beforeSortAt = Number(store.db.prepare('SELECT sort_at FROM memories WHERE id=?').get(mEarly.id)!.sort_at);
  store.db.exec('BEGIN');
  const existingEarly = JSON.parse(String((store.db.prepare('SELECT json FROM memories WHERE id=?').get(mEarly.id) as { json: string }).json));
  existingEarly.evidence[0].capturedAt = '2026-11-01T00:00:00.000Z';
  updateMemoryRowJson(store.db, mEarly.id, existingEarly);
  const inTxSortAt = Number(store.db.prepare('SELECT sort_at FROM memories WHERE id=?').get(mEarly.id)!.sort_at);
  assert.equal(inTxSortAt, Date.parse('2026-11-01T00:00:00.000Z'));
  store.db.exec('ROLLBACK');
  const afterRollbackSortAt = Number(store.db.prepare('SELECT sort_at FROM memories WHERE id=?').get(mEarly.id)!.sort_at);
  assert.equal(afterRollbackSortAt, beforeSortAt);

  // Verify upgraded-vault NULL observation_key backfill on reopen + aggregate,
  // AND verify ALTER TABLE memories ADD COLUMN sort_at succeeds when existing
  // captures triggers referencing mote_observation_key are already in sqlite_master.
  store.db.prepare('UPDATE captures SET observation_key=NULL WHERE id=?').run(early.id);
  store.db.exec(`
    DROP TRIGGER IF EXISTS memories_sort_at_insert;
    DROP TRIGGER IF EXISTS memories_sort_at_update;
    DROP INDEX IF EXISTS memories_sort_order;
    DROP INDEX IF EXISTS memories_status_sort_order;
    ALTER TABLE memories DROP COLUMN sort_at;
  `);
  const reopened = new EvidenceStore(directory);
  t.after(() => reopened.close());
  const backfilled = reopened.db.prepare('SELECT observation_key FROM captures WHERE id=?').get(early.id) as {
    observation_key: string | null;
  };
  assert.equal(backfilled.observation_key, keys.find(k => k.id === early.id)!.observation_key);
  const backfilledSortAt = Number(reopened.db.prepare('SELECT sort_at FROM memories WHERE id=?').get(mEarly.id)!.sort_at);
  assert.equal(backfilledSortAt, beforeSortAt);
  assert.ok(reopened.archive.aggregate(10) >= 1);
});

test('E2E: jobs_parent_grant_step and jobs_ancestors_covering eliminate full-table scans on tick and import restore', async t => {
  const { store } = await fixture(t);

  const linkPlan = planOf(
    store,
    "SELECT id,ancestors_json FROM jobs WHERE operation_id=? UNION SELECT id,ancestors_json FROM jobs WHERE ancestors_json!='[]' AND instr(ancestors_json,?)>0 AND EXISTS(SELECT 1 FROM json_each(ancestors_json) a WHERE json_extract(a.value,'$.op')=?)",
    'capture:test',
    'capture:test',
    'capture:test',
  );
  assert.ok(linkPlan.includes('jobs_operation'), `expected jobs_operation index, got: ${linkPlan}`);
  assert.ok(linkPlan.includes('jobs_ancestors_covering'), `expected jobs_ancestors_covering index, got: ${linkPlan}`);
  assert.ok(!linkPlan.split(' | ').some(line => /^SCAN jobs$/.test(line.trim())), `unexpected full SCAN jobs: ${linkPlan}`);

  const siblingPlan = planOf(
    store,
    "SELECT 1 FROM jobs sibling WHERE sibling.payload_json IS NOT NULL AND json_extract(sibling.payload_json,'$.parentGrant.stepId')=? AND sibling.state IN ('waiting','running','succeeded')",
    'batch-parent-1',
  );
  assert.ok(siblingPlan.includes('jobs_parent_grant_step'), `expected jobs_parent_grant_step index, got: ${siblingPlan}`);

  // Verify the actual terminalPreparationParents join + sibling subquery use
  // SEARCH ... USING INDEX jobs_parent_grant_step (unary + strips TEXT column affinity).
  const settlementPlan = planOf(
    store,
    `WITH candidates AS MATERIALIZED (
      SELECT child.id AS child_id, child.state AS child_state, child.payload_json AS child_payload, parent.id AS parent_id
      FROM jobs parent
      JOIN memory_batches b ON b.id=parent.id
      JOIN memory_jobs j ON j.id=b.job_id
      JOIN jobs child ON child.payload_json IS NOT NULL
        AND json_extract(child.payload_json,'$.parentGrant.stepId')=+parent.id
        AND child.state IN ('failed','succeeded')
        AND child.pool='semantic'
        AND child.kind='context-dag.semantic'
      WHERE parent.pool='memory.batch' AND parent.kind='memory.batch' AND parent.state='waiting' AND parent.available_at<=?
        AND parent.error IN ('semantic_processing_pending','background_model_authorization_required','interrupted')
    )
    SELECT DISTINCT c.parent_id AS id, c.child_state AS childState
    FROM candidates c
    WHERE NOT EXISTS(SELECT 1 FROM jobs sibling
      WHERE sibling.payload_json IS NOT NULL
        AND json_extract(sibling.payload_json,'$.parentGrant.stepId')=+c.parent_id
        AND sibling.state IN ('waiting','running','succeeded')
        AND sibling.kind LIKE 'context-dag.%'
        AND sibling.id!=c.child_id)`,
    Date.now(),
  );
  assert.match(settlementPlan, /SEARCH child USING INDEX jobs_parent_grant_step/, `settlementPlan: ${settlementPlan}`);
  assert.match(settlementPlan, /SEARCH sibling USING INDEX jobs_parent_grant_step/, `settlementPlan: ${settlementPlan}`);
  assert.doesNotMatch(settlementPlan, /jobs_kind_state|jobs_recovery_deadline/, `settlementPlan: ${settlementPlan}`);

  const pendingPrepPlan = planOf(
    store,
    `SELECT e.available_at FROM memory_batches b INDEXED BY memory_batches_scheduling
     JOIN jobs e ON e.kind LIKE 'context-dag.%' AND e.payload_json IS NOT NULL
       AND json_extract(e.payload_json,'$.parentGrant.stepId')=?
     WHERE b.job_id=? AND b.id=? AND e.state IN ('waiting','running') ORDER BY e.available_at LIMIT 1`,
    'batch-parent-1',
    'job-1',
    'batch-parent-1',
  );
  assert.match(pendingPrepPlan, /SEARCH e USING INDEX jobs_parent_grant_step/, `pendingPrepPlan: ${pendingPrepPlan}`);
});
