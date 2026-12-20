import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildApp } from '../src/app.js';
import type { ConfigurationPlatformOptions } from '../src/config.js';
import { yieldTurn } from '../src/event-loop-yield.js';

const token = 'generated-perf-p1-owner-token-1234567890';
const ownerHeaders = { authorization: `Bearer ${token}`, 'x-mote-ingress-version': '2' };
const baseMs = Date.parse('2026-12-01T00:00:00.000Z');
const at = (offset: number) => new Date(baseMs + offset).toISOString();
const itemId = (index: number) => `10000000-0000-4000-8000-${String(index).padStart(12, '0')}`;
const memoryId = (index: number) => `20000000-0000-4000-8000-${String(index).padStart(12, '0')}`;

function config(directory: string): ConfigurationPlatformOptions {
  return {
    path: join(directory, 'mote.yaml'),
    privateCredential: { token, tokenPath: 'fixture-only' },
    initialDocument: {
      version: 1,
      revision: 0,
      storage: { dataDir: directory, maxExportBytes: 2_000_000 },
      server: { host: '127.0.0.1', port: 0, allowedOrigins: [] },
      execution: { insightIntervalHours: 0 },
      models: {
        deployment: { model: '', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high' },
        embedding: { model: '', baseUrl: '', apiKey: '' },
      },
      diagnostics: { level: 'silent' },
    },
  };
}

function insertContextJob(
  db: DatabaseSync,
  id: string,
  updatedAt: number,
  parentId = 'perf-parent',
) {
  db.prepare(`
    INSERT INTO jobs(id,operation_id,kind,pool,input,state,created_at,updated_at,payload_json)
    VALUES(?,?,?,?,?,'failed',?,?,?)
  `).run(
    id,
    'memory:perf-memory-job',
    'context-dag.semantic',
    'semantic',
    '{}',
    updatedAt,
    updatedAt,
    JSON.stringify({
      parentGrant: { stepId: parentId, fence: 'fixture-fence' },
      processor: 'mote.coding-conversation-understanding',
      config: { memoryPreparation: 1, generationContract: 'generation-1', modelFingerprint: 'model-1' },
    }),
  );
}

function seed(db: DatabaseSync) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const item = db.prepare(`
      INSERT INTO items(id,kind,modality,source_id,source_kind,external_id,observed_at,occurred_at,created_at,updated_at,title,body_text,content_text,fingerprint,payload_json)
      VALUES(?,'note','document','perf-source','generated',?,?,?,?,?,?,?,?,?,?)
    `);
    for (let i = 0; i < 1_500; i++) {
      const timestamp = at(i * 1_000);
      const payload = JSON.stringify({ id: itemId(i), capturedAt: timestamp, source: 'note', deviceId: 'generated-device', privacy: { excluded: false, collection: 'content' } });
      item.run(itemId(i), `external-${i}`, timestamp, timestamp, timestamp, timestamp, `Generated item ${i}`, `Generated body ${i}`, `Generated body ${i}`, String(i).padStart(64, '0'), payload);
    }

    const memory = db.prepare(`
      INSERT INTO memories(id,created_at,json,sort_at,event_start,event_end,event_time_basis)
      VALUES(?,?,?,?,?,?,?)
    `);
    for (let i = 0; i < 2_000; i++) {
      const createdAt = at(i * 1_000);
      const validFrom = i % 3 === 0 ? at(i * 1_000 - 10_000) : null;
      const validUntil = i % 3 === 1 ? at(baseMs + 90 * 86_400_000 + i * 1_000) : null;
      const supersededAt = i % 10 === 0 ? at(i * 1_000 + 500) : null;
      const json = {
        id: memoryId(i),
        title: `Generated memory ${i}`,
        statement: `Generated statement ${i}`,
        status: i % 20 === 0 ? 'stale' : 'published',
        tier: i % 2 === 0 ? 'episode' : 'consolidated',
        kind: i % 2 === 0 ? 'episodic' : 'semantic',
        ...(validFrom ? { validFrom } : {}),
        ...(validUntil ? { validUntil } : {}),
        ...(supersededAt ? { supersededBy: memoryId((i + 1) % 2_000), supersededAt } : {}),
        evidence: [],
        evidenceIds: [],
      };
      memory.run(memoryId(i), createdAt, JSON.stringify(json), baseMs + i * 1_000, createdAt, createdAt, 'observed');
    }

    const link = db.prepare(`
      INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at)
      VALUES('memory',?,'item',?,'evidence',?,?)
    `);
    for (let i = 0; i < 8_000; i++) {
      link.run(memoryId(Math.floor(i / 4)), itemId(i % 1_500), JSON.stringify({ material_id: `material-${i % 100}` }), at(i));
    }

    const question = db.prepare('INSERT INTO owner_questions(id,identity,created_at,updated_at,json) VALUES(?,?,?,?,?)');
    for (let i = 0; i < 250; i++) {
      const timestamp = at(i * 1_000);
      question.run(`question-${i}`, `identity-${i}`, timestamp, timestamp, JSON.stringify({
        id: `question-${i}`,
        state: i % 10 === 0 ? 'superseded' : i % 2 === 0 ? 'open' : 'deferred',
        operationId: `operation-${i % 20}`,
        workId: `work-${i % 25}`,
        materialId: `material-${i % 50}`,
      }));
    }

    const job = db.prepare(`
      INSERT INTO jobs(id,operation_id,kind,pool,input,state,available_at,created_at,updated_at)
      VALUES(?,?,?,?,'{}','waiting',?,?,?)
    `);
    const future = Date.now() + 3_600_000;
    for (let i = 0; i < 120; i++) job.run(`job-${i}`, `perf-operation-${i}`, 'perf.background', 'perf', future, future, future);
    job.run('perf-parent', 'memory:perf-memory-job', 'memory.batch', 'memory.batch', future, future, future);
    db.prepare("UPDATE jobs SET input=?,error='semantic_processing_pending' WHERE id='perf-parent'").run(JSON.stringify({ jobId: 'perf-memory-job', batchId: 'perf-parent', evidenceIds: [] }));
    db.prepare('INSERT INTO memory_jobs(id,created_at,json) VALUES(?,?,?)').run(
      'perf-memory-job',
      at(0),
      JSON.stringify({ id: 'perf-memory-job', status: 'queued', configuration: { fingerprint: 'model-1' } }),
    );
    db.prepare('INSERT INTO memory_batches(id,job_id,idx,json) VALUES(?,?,?,?)').run(
      'perf-parent',
      'perf-memory-job',
      0,
      JSON.stringify({ id: 'perf-parent', status: 'pending', generationContract: 'generation-1', configuration: { fingerprint: 'model-1' }, artifactRefs: [] }),
    );
    insertContextJob(db, 'perf-child-1', Date.now());

    const conversation = at(0);
    db.prepare('INSERT INTO conversations(id,title,created_at,updated_at,json) VALUES(?,?,?,?,?)').run('perf-conversation', 'Generated history', conversation, conversation, '{}');
    const turn = db.prepare('INSERT INTO conversation_turns(conversation_id,idx,id,json) VALUES(?,?,?,?)');
    for (let i = 0; i < 400; i++) {
      turn.run('perf-conversation', i, `turn-${i}`, JSON.stringify({
        id: `turn-${i}`,
        runId: `run-${i % 80}`,
        taskSteering: { targetTaskId: `task-${i % 40}` },
        status: 'completed',
      }));
    }

    const plugin = db.prepare('INSERT INTO plugin_kv(plugin_id,namespace,key,value_json,updated_at) VALUES(?,?,?,?,?)');
    for (let i = 0; i < 1_200; i++) {
      const id = `bf_${String(i).padStart(6, '0')}`;
      const timestamp = at(i * 1_000);
      const date = '2026-12-01';
      plugin.run('mote.browsing-footprint', 'items', `${date}/${id}`, JSON.stringify({
        id,
        date,
        capturedAt: timestamp,
        platform: 'web',
        deviceId: 'generated-device',
        appId: i % 3 === 0 ? 'app.target' : 'app.other',
        appName: 'Generated browser',
        kind: i % 2 === 0 ? 'article' : 'webpage',
        title: `Generated browsing item ${i}`,
        summary: `Generated browsing summary ${i}`,
        url: null,
        topic: `Topic ${i % 12}`,
        evidenceId: null,
        source: 'heuristic',
        createdAt: timestamp,
        updatedAt: timestamp,
      }), timestamp);

      const spendingId = `sp_${String(i).padStart(6, '0')}`;
      plugin.run('mote.spending-ledger', 'entries', `${date}/${spendingId}`, JSON.stringify({
        id: spendingId,
        date,
        occurredAt: timestamp,
        merchant: `Merchant ${i % 30}`,
        itemSummary: `Generated purchase ${i}`,
        amount: i % 20 + 1,
        currency: 'CNY',
        category: 'dining',
        channel: 'generated',
        status: i % 10 === 0 ? 'ignored' : 'detected',
        evidenceId: null,
        evidenceExcerpt: '',
        source: 'inferred',
        ownerNote: '',
        createdAt: timestamp,
        updatedAt: timestamp,
      }), timestamp);
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
  db.exec('ANALYZE');
}

function plan(db: DatabaseSync, sql: string, ...params: Array<string | number>): string {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ detail: string }>)
    .map(row => row.detail)
    .join(' | ');
}

function assertIndex(db: DatabaseSync, index: string, sql: string, ...params: Array<string | number>): string {
  const detail = plan(db, sql, ...params);
  assert.match(detail, new RegExp(`SEARCH .*USING (COVERING )?INDEX ${index}( |$)`), `${index}: ${detail}`);
  assert.doesNotMatch(detail, /SCAN (owner_questions|conversation_turns|evidence_links|memories|jobs)( |$)/, detail);
  return `${index}: ${detail}`;
}

function percentile95(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)]!;
}

test('P1 hot indexes and cooperative background ticks preserve real user journeys under generated load', async (t: TestContext) => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-perf-p1-background-'));
  const node = await buildApp(config(directory), { backgroundWorker: false, webRoot: join(directory, 'no-web') });
  t.after(async () => {
    await node.app.close();
    rmSync(directory, { recursive: true, force: true });
  });
  await node.app.ready();
  seed(node.store.db);

  assert.equal(node.store.db.prepare('SELECT count(*) n FROM memories').get()!.n, 2_000);
  assert.equal(node.store.db.prepare('SELECT count(*) n FROM items').get()!.n, 1_500);
  assert.equal(node.store.db.prepare('SELECT count(*) n FROM evidence_links').get()!.n, 8_000);
  assert.equal(node.store.db.prepare('SELECT count(*) n FROM owner_questions').get()!.n, 250);
  assert.ok(Number(node.store.db.prepare('SELECT count(*) n FROM jobs').get()!.n) >= 100);

  const plans = [
    assertIndex(node.store.db, 'owner_questions_state_recent', "SELECT id FROM owner_questions WHERE json_extract(json,'$.state')=? ORDER BY updated_at DESC,id DESC LIMIT 30", 'open'),
    assertIndex(node.store.db, 'owner_questions_operation_recent', "SELECT id FROM owner_questions WHERE json_extract(json,'$.operationId')=? ORDER BY updated_at DESC,id DESC LIMIT 30", 'operation-1'),
    assertIndex(node.store.db, 'owner_questions_work_recent', "SELECT id FROM owner_questions WHERE json_extract(json,'$.workId')=? ORDER BY updated_at DESC,id DESC LIMIT 30", 'work-1'),
    assertIndex(node.store.db, 'owner_questions_material_recent', "SELECT id FROM owner_questions WHERE json_extract(json,'$.materialId')=? ORDER BY updated_at DESC,id DESC LIMIT 30", 'material-1'),
    assertIndex(node.store.db, 'conversation_turns_run_id', "SELECT conversation_id,json FROM conversation_turns WHERE json_extract(json,'$.runId')=?", 'run-1'),
    assertIndex(node.store.db, 'conversation_turns_steering_target', "SELECT id FROM conversation_turns WHERE json_extract(json,'$.taskSteering.targetTaskId')=? ORDER BY rowid", 'task-1'),
    assertIndex(node.store.db, 'evidence_links_material_id', "SELECT owner_id FROM evidence_links WHERE json_extract(metadata_json,'$.material_id')=?", 'material-1'),
    assertIndex(node.store.db, 'memories_tier', "SELECT id FROM memories WHERE json_extract(json,'$.tier')=?", 'episode'),
    assertIndex(node.store.db, 'memories_kind', "SELECT id FROM memories WHERE json_extract(json,'$.kind')=?", 'episodic'),
    assertIndex(node.store.db, 'memories_valid_from', "SELECT json_extract(json,'$.validFrom') FROM memories WHERE json_extract(json,'$.validFrom') IS NOT NULL AND julianday(json_extract(json,'$.validFrom'))>julianday(?)", at(0)),
    assertIndex(node.store.db, 'memories_valid_until', "SELECT json_extract(json,'$.validUntil') FROM memories WHERE json_extract(json,'$.validUntil') IS NOT NULL AND julianday(json_extract(json,'$.validUntil'))>julianday(?)", at(0)),
    assertIndex(node.store.db, 'memories_superseded_at', "SELECT json_extract(json,'$.supersededAt') FROM memories WHERE json_extract(json,'$.supersededBy') IS NOT NULL AND json_extract(json,'$.supersededAt') IS NOT NULL AND julianday(json_extract(json,'$.supersededAt'))>julianday(?)", at(0)),
    assertIndex(node.store.db, 'jobs_context_dag_cursor', "SELECT id,kind,state,updated_at FROM jobs INDEXED BY jobs_context_dag_cursor WHERE kind LIKE 'context-dag.%' AND updated_at>=0 ORDER BY updated_at DESC,id DESC LIMIT 1"),
  ];
  t.diagnostic(`Generated rows: memories=2000 items=1500 evidence_links=8000 owner_questions=250 jobs=122 browsing=1200 spending=1200`);
  for (const detail of plans) t.diagnostic(detail);

  const settleRaw = (node.memoryPipeline as unknown as {
    terminalPreparationParents(now: number): Array<{ id: string; childState: 'failed' | 'succeeded' }>;
  }).terminalPreparationParents.bind(node.memoryPipeline);
  const settle = (now: number) => settleRaw(now).map(row => ({ ...row }));
  assert.deepEqual(settle(Number.MAX_SAFE_INTEGER), [{ id: 'perf-parent', childState: 'failed' }]);

  let heavyQueries = 0;
  let cursorQueries = 0;
  const pluginReadLimits: number[] = [];
  const db = node.store.db;
  const originalPrepare = db.prepare.bind(db);
  (db as unknown as { prepare: (sql: string) => StatementSync }).prepare = (sql: string) => {
    const statement = originalPrepare(sql);
    if (sql.includes('WITH candidates AS MATERIALIZED')) heavyQueries++;
    if (sql.includes('INDEXED BY jobs_context_dag_cursor')) cursorQueries++;
    if (sql.includes('FROM plugin_kv') && sql.startsWith('SELECT')) {
      const all = statement.all.bind(statement);
      (statement as unknown as Record<string, unknown>).all = (...args: unknown[]) => {
        if (args[1] === 'items' || args[1] === 'entries') pluginReadLimits.push(Number(args.at(-1)));
        return all(...args as Parameters<typeof all>);
      };
    }
    return statement;
  };
  t.after(() => {
    (db as unknown as { prepare: typeof originalPrepare }).prepare = originalPrepare;
  });

  for (let i = 0; i < 100; i++) assert.deepEqual(settle(Number.MAX_SAFE_INTEGER), []);
  assert.equal(heavyQueries, 0, 'unchanged context-dag cursor must skip the settlement CTE');
  assert.equal(cursorQueries, 0, 'unchanged total_changes avoids even the context-dag cursor lookup');
  db.prepare("UPDATE jobs SET attempts=attempts+1 WHERE id='job-0'").run();
  settle(Number.MAX_SAFE_INTEGER);
  assert.equal(heavyQueries, 0, 'unrelated job writes must not invalidate the context-dag cursor');
  const terminalAt = Date.now() + 1;
  insertContextJob(db, 'perf-child-2', terminalAt);
  settle(Number.MAX_SAFE_INTEGER);
  assert.equal(heavyQueries, 1, 'a new context-dag result invalidates the cursor exactly once');
  insertContextJob(db, 'perf-child-0', terminalAt);
  settle(Number.MAX_SAFE_INTEGER);
  assert.equal(heavyQueries, 2, 'a lower-ID result in the same millisecond still invalidates the cursor');

  const healthLatencies: number[] = [];
  const pageLatencies: number[] = [];
  const background = async () => {
    for (let i = 0; i < 120; i++) {
      settle(Number.MAX_SAFE_INTEGER);
      if (i % 4 === 0) await node.executor.tick();
      else await yieldTurn();
    }
  };
  const health = async () => {
    for (let i = 0; i < 120; i++) {
      const started = performance.now();
      const response = await node.app.inject({ method: 'GET', url: '/api/health' });
      healthLatencies.push(performance.now() - started);
      assert.equal(response.statusCode, 200, response.body);
    }
  };
  const pages = async () => {
    const get = async (url: string) => {
      const started = performance.now();
      const response = await node.app.inject({ method: 'GET', url, headers: ownerHeaders });
      pageLatencies.push(performance.now() - started);
      assert.equal(response.statusCode, 200, `${url}: ${response.body}`);
      return response.json();
    };
    const range = 'from=2026-12-01&to=2026-12-01';
    const browsing = await get(`/api/plugins/browsing-footprint/items?${range}&limit=500`);
    assert.equal(browsing.items.length, 500);
    assert.equal(browsing.items[0].id, 'bf_001199');
    const filtered = await get(`/api/plugins/browsing-footprint/items?${range}&appId=app.target&kind=article&limit=25`);
    assert.equal(filtered.items.length, 25);
    assert.equal(filtered.items[0].id, 'bf_001194');
    assert.ok(filtered.items.every((item: { appId: string; kind: string }) => item.appId === 'app.target' && item.kind === 'article'));
    const browsingSummary = await get(`/api/plugins/browsing-footprint/summary?${range}`);
    assert.equal(browsingSummary.totalItems, 500);
    assert.equal(browsingSummary.items[0].id, 'bf_001199');

    const spending = await get(`/api/plugins/spending-ledger/summary?${range}`);
    assert.equal(spending.entries.length, 1_200, 'pagination must not truncate the ledger at one page');
    assert.equal(spending.entries[0].id, 'sp_001199');
    const expectedTotal = Array.from({ length: 1_200 }, (_, i) => i % 10 === 0 ? 0 : i % 20 + 1)
      .reduce((sum, amount) => sum + amount, 0);
    assert.equal(spending.totalsByCurrency.find((row: { currency: string }) => row.currency === 'CNY').total, expectedTotal);

    await node.evidenceReader.memoryPageAsync({ includeHistory: true, includeStale: true, tier: 'episode', kind: 'episodic', limit: 20 }, true);
    const history = await get('/api/memories?includeHistory=true&tier=episode&kind=episodic&limit=20');
    assert.equal(history.items.length, 20);
    assert.ok(history.items.every((item: { tier: string; kind: string }) => item.tier === 'episode' && item.kind === 'episodic'));
  };

  await Promise.all([background(), health(), pages()]);
  const p95 = percentile95(healthLatencies);
  const slowestPage = Math.max(...pageLatencies);
  t.diagnostic(`Concurrent journey: health P95=${p95.toFixed(2)}ms max=${Math.max(...healthLatencies).toFixed(2)}ms; slowest page=${slowestPage.toFixed(2)}ms; cursor reads=${cursorQueries}; unchanged heavy CTE executions=${heavyQueries - 2}`);
  assert.ok(p95 < 100, `/api/health P95 ${p95.toFixed(2)}ms must stay below 100ms`);
  assert.ok(slowestPage < 1_000, `plugin/history page took ${slowestPage.toFixed(2)}ms`);
  assert.equal(heavyQueries, 2, 'concurrent unchanged ticks must remain O(1) short circuits');
  assert.equal(cursorQueries, 6, 'only the three detected writes should require cursor reads');
  assert.ok(pluginReadLimits.length >= 12, `expected bounded multi-page plugin reads, got ${pluginReadLimits.length}`);
  assert.ok(pluginReadLimits.every(limit => limit > 0 && limit <= 500), `plugin read limits: ${pluginReadLimits.join(',')}`);
});
