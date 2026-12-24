import {openTestPeer} from './helpers/pg-test-harness.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import type { PgDatabase } from '../src/pg-database.js';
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

async function insertContextJob(
  db: PgDatabase,
  id: string,
  updatedAt: number,
  parentId = 'perf-parent',
) {
  await db.run(`
    INSERT INTO jobs(id,operation_id,kind,pool,input,state,created_at,updated_at,payload_json)
    VALUES($1,$2,$3,$4,$5,'failed',$6,$7,$8)
  `, [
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
      config: { memoryPreparation: true, generationContract: 'generation-1', modelFingerprint: 'model-1' },
    }),
  ]);
}

async function seed(db: PgDatabase) {
  await db.transaction(async()=>{
    const item = `
      INSERT INTO items(id,kind,modality,source_id,source_kind,external_id,observed_at,occurred_at,created_at,updated_at,title,body_text,content_text,fingerprint,payload_json)
      VALUES($1,'note','document','perf-source','generated',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
    `;
    for (let i = 0; i < 1_500; i++) {
      const timestamp = at(i * 1_000);
      const payload = JSON.stringify({ id: itemId(i), capturedAt: timestamp, source: 'note', deviceId: 'generated-device', privacy: { excluded: false, collection: 'content' } });
      await db.run(item,[itemId(i), `external-${i}`, timestamp, timestamp, timestamp, timestamp, `Generated item ${i}`, `Generated body ${i}`, `Generated body ${i}`, String(i).padStart(64, '0'), payload]);
    }

    const memory = `
      INSERT INTO memories(id,created_at,json,sort_at,event_start,event_end,event_time_basis,status,tier,kind,valid_from,valid_until,superseded_by,superseded_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
    `;
    for (let i = 0; i < 2_000; i++) {
      const createdAt = at(i * 1_000);
      const validFrom = i % 3 === 0 ? at(i * 1_000 - 10_000) : null;
      const validUntil = i % 3 === 1 ? at(90 * 86_400_000 + i * 1_000) : null;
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
      await db.run(memory,[memoryId(i), createdAt, JSON.stringify(json), baseMs + i * 1_000, createdAt, createdAt, 'observed',json.status,json.tier,json.kind,validFrom,validUntil,json.supersededBy,supersededAt]);
    }

    const link = `
      INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at)
      VALUES('memory',$1,'item',$2,'evidence',$3,$4)
    `;
    for (let i = 0; i < 8_000; i++) {
      await db.run(link,[memoryId(Math.floor(i / 4)), itemId(i % 1_500), JSON.stringify({ material_id: `material-${i % 100}` }), at(i)]);
    }

    const question = 'INSERT INTO owner_questions(id,identity,created_at,updated_at,json) VALUES($1,$2,$3,$4,$5)';
    for (let i = 0; i < 250; i++) {
      const timestamp = at(i * 1_000);
      await db.run(question,[`question-${i}`, `identity-${i}`, timestamp, timestamp, JSON.stringify({
        id: `question-${i}`,
        state: i % 10 === 0 ? 'superseded' : i % 2 === 0 ? 'open' : 'deferred',
        operationId: `operation-${i % 20}`,
        workId: `work-${i % 25}`,
        materialId: `material-${i % 50}`,
      })]);
    }

    const job = `
      INSERT INTO jobs(id,operation_id,kind,pool,input,state,available_at,created_at,updated_at)
      VALUES($1,$2,$3,$4,'{}','waiting',$5,$6,$7)
    `;
    const future = Date.now() + 3_600_000;
    for (let i = 0; i < 120; i++) await db.run(job,[`job-${i}`, `perf-operation-${i}`, 'perf.background', 'perf', future, future, future]);
    await db.run(job,['perf-parent', 'memory:perf-memory-job', 'memory.batch', 'memory.batch', future, future, future]);
    await db.run("UPDATE jobs SET input=$1,error='semantic_processing_pending' WHERE id='perf-parent'", [JSON.stringify({ jobId: 'perf-memory-job', batchId: 'perf-parent', evidenceIds: [] })]);
    await db.run('INSERT INTO memory_jobs(id,created_at,json) VALUES($1,$2,$3)', [
      'perf-memory-job',
      at(0),
      JSON.stringify({ id: 'perf-memory-job', status: 'queued', configuration: { fingerprint: 'model-1' } }),
    ]);
    await db.run('INSERT INTO memory_batches(id,job_id,idx,json) VALUES($1,$2,$3,$4)', [
      'perf-parent',
      'perf-memory-job',
      0,
      JSON.stringify({ id: 'perf-parent', status: 'pending', generationContract: 'generation-1', configuration: { fingerprint: 'model-1' }, artifactRefs: [] }),
    ]);
    await insertContextJob(db, 'perf-child-1', Date.now());

    const conversation = at(0);
    await db.run('INSERT INTO conversations(id,title,created_at,updated_at,json) VALUES($1,$2,$3,$4,$5)', ['perf-conversation', 'Generated history', conversation, conversation, '{}']);
    const turn = 'INSERT INTO conversation_turns(conversation_id,idx,id,json) VALUES($1,$2,$3,$4)';
    for (let i = 0; i < 400; i++) {
      await db.run(turn,['perf-conversation', i, `turn-${i}`, JSON.stringify({
        id: `turn-${i}`,
        runId: `run-${i % 80}`,
        taskSteering: { targetTaskId: `task-${i % 40}` },
        status: 'completed',
      })]);
    }

    const plugin = 'INSERT INTO plugin_kv(plugin_id,namespace,key,value_json,updated_at) VALUES($1,$2,$3,$4,$5)';
    for (let i = 0; i < 1_200; i++) {
      const id = `bf_${String(i).padStart(6, '0')}`;
      const timestamp = at(i * 1_000);
      const date = '2026-12-01';
      await db.run(plugin,['mote.browsing-footprint', 'items', `${date}/${id}`, JSON.stringify({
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
      }), timestamp]);

      const spendingId = `sp_${String(i).padStart(6, '0')}`;
      await db.run(plugin,['mote.spending-ledger', 'entries', `${date}/${spendingId}`, JSON.stringify({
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
      }), timestamp]);
    }
  });
  await db.exec('ANALYZE');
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
  await seed(node.store.db);

  assert.equal((await node.store.db.get('SELECT count(*) n FROM memories'))!.n, 2_000);
  assert.equal((await node.store.db.get('SELECT count(*) n FROM items'))!.n, 1_500);
  assert.equal((await node.store.db.get('SELECT count(*) n FROM evidence_links'))!.n, 8_000);
  assert.equal((await node.store.db.get('SELECT count(*) n FROM owner_questions'))!.n, 250);
  assert.ok(Number((await node.store.db.get('SELECT count(*) n FROM jobs'))!.n) >= 100);

  const db = node.store.db;
  // Check natural PostgreSQL plans. The generated columns take the place of
  // JSON expression indexes. Conversation position replaces implicit rowid.
  const plans = [
    ['questions_state',"SELECT id FROM owner_questions WHERE state=$1 ORDER BY updated_at DESC,id DESC LIMIT 30",'open'],
    ['questions_operation',"SELECT id FROM owner_questions WHERE operation_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 30",'operation-1'],
    ['questions_work',"SELECT id FROM owner_questions WHERE work_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 30",'work-1'],
    ['questions_material',"SELECT id FROM owner_questions WHERE material_id=$1 ORDER BY updated_at DESC,id DESC LIMIT 30",'material-1'],
    ['conversation_turns_run',"SELECT conversation_id,json FROM conversation_turns WHERE run_id=$1",'run-1'],
    ['conversation_steering',"SELECT id FROM conversation_turns WHERE steering_target=$1 ORDER BY conversation_id,idx",'task-1'],
    ['evidence_links_material',"SELECT owner_id FROM evidence_links WHERE metadata_json ? 'material_id' AND metadata_json->>'material_id'=$1",'material-1'],
    ['memories_tier_kind',"SELECT id FROM memories WHERE tier=$1",'episode'],
    ['memories_tier_kind',"SELECT id FROM memories WHERE kind=$1",'episodic'],
    ['memories_valid_from',"SELECT min(valid_from) FROM memories WHERE valid_from>$1",at(0)],
    ['memories_valid_until',"SELECT min(valid_until) FROM memories WHERE valid_until>$1",at(0)],
    ['memories_superseded_at',"SELECT min(superseded_at) FROM memories WHERE superseded_by IS NOT NULL AND superseded_at>$1",at(0)],
    ['jobs_parent_grant_step',"SELECT id FROM jobs WHERE payload_json IS NOT NULL AND payload_json#>>'{parentGrant,stepId}'=$1",'perf-parent'],
  ] as const;
  // Roll back selective history after the planner checks to preserve the
  // original row counts throughout the concurrent HTTP benchmark.
  const missing:string[]=[];
  await assert.rejects(db.transaction(async tx=>{
    await tx.exec(`INSERT INTO owner_questions(id,identity,json) SELECT 'old-'||i,'old-'||i,'{"state":"ignored"}' FROM generate_series(1,4000) i;
      INSERT INTO conversation_turns(conversation_id,idx,id,json) SELECT 'perf-conversation',i,'old-'||i,'{}' FROM generate_series(401,4400) i;
      INSERT INTO memories(id,status) SELECT 'old-'||i,'stale' FROM generate_series(1,16000) i;
      INSERT INTO jobs(id,operation_id,kind,state) SELECT 'old-'||i,'past','other','succeeded' FROM generate_series(1,4000) i;
      ANALYZE owner_questions; ANALYZE conversation_turns; ANALYZE memories; ANALYZE jobs;`);
    for(const [index,sql,param] of plans){
      const plan=(await tx.all('EXPLAIN (ANALYZE, BUFFERS) '+sql,[param])).map(row=>row['QUERY PLAN']).join('\n');
      if(!plan.includes(index)){missing.push(index);t.diagnostic(plan);}
    }
    throw Error('end generated planner history');
  }),/end generated planner history/);
  await db.exec('ANALYZE');
  assert.deepEqual(missing,[]);
  assert.equal(await node.memories.nextTimedVisibilityBoundary(at(0)),baseMs+500);
  const settle=()=>node.memoryPipeline['terminalPreparationParents'](Number.MAX_SAFE_INTEGER);
  const terminal=[{id:'perf-parent',childState:'failed'}];
  assert.deepEqual(await settle(),terminal);

  const reads=t.mock.method(db,'query');
  const heavyQueries=()=>reads.mock.calls.filter(({arguments:[sql]})=>sql.includes('WITH candidates AS MATERIALIZED')).length;
  const cursorQueries=()=>reads.mock.calls.filter(({arguments:[sql]})=>sql.includes('child.xmin')).length;
  for(let i=0;i<100;i++)assert.deepEqual(await settle(),[]);
  assert.equal(heavyQueries(),0,'no unchanged settlement CTE');
  assert.equal(cursorQueries(),100,'one indexed eligibility check per poll');
  await db.run("UPDATE jobs SET attempts=attempts+1 WHERE id='job-0'");
  assert.deepEqual(await settle(),[]);
  assert.equal(heavyQueries(),0,'unrelated job writes do not invalidate preparation');
  const terminalAt=Date.now()+1;
  await insertContextJob(db,'perf-child-2',terminalAt);
  assert.deepEqual(await settle(),terminal);
  assert.equal(heavyQueries(),1,'a new result invalidates the cursor once');
  await insertContextJob(db,'perf-child-0',terminalAt);
  assert.deepEqual(await settle(),terminal);
  assert.equal(heavyQueries(),2,'an earlier ID in the same millisecond is still observed');
  assert.equal(cursorQueries(),103);

  const healthLatencies: number[] = [];
  const pageLatencies: number[] = [];
  const background = async () => {
    for (let i = 0; i < 120; i++) {
      assert.deepEqual(await settle(),[]);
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
  t.diagnostic(`Concurrent journey: health P95=${p95.toFixed(2)}ms max=${Math.max(...healthLatencies).toFixed(2)}ms; slowest page=${slowestPage.toFixed(2)}ms; eligibility reads=${cursorQueries()}; unchanged heavy CTE executions=${heavyQueries() - 2}`);
  assert.ok(p95 < 100, `/api/health P95 ${p95.toFixed(2)}ms must stay below 100ms`);
  assert.ok(slowestPage < 1_000, `plugin/history page took ${slowestPage.toFixed(2)}ms`);
  assert.equal(heavyQueries(), 2, 'concurrent unchanged ticks must remain O(1) short circuits');
  assert.equal(cursorQueries(),223,'one indexed poll, no per-child scans');
  const peer=await openTestPeer(directory);
  try{
    assert.equal((await peer.db.run("UPDATE jobs SET state='waiting' WHERE id='perf-child-0'")).changes,1);
    assert.deepEqual(await settle(),[],'a live sibling blocks settlement');
    await peer.db.run("UPDATE jobs SET state='failed' WHERE id='perf-child-0'");
    assert.deepEqual(await settle(),terminal,'a second backend can finish the same job without changing its timestamp');
    assert.deepEqual(await settle(),[]);
    assert.equal(heavyQueries(),4);
  }finally{await peer.close();}
  const pluginReadLimits=reads.mock.calls.flatMap(({arguments:[sql,params]})=>
    sql.includes('FROM plugin_kv')&&sql.includes('LIMIT')&&['items','entries'].includes(String(params?.[1]))?[Number(params?.at(-1))]:[]);
  assert.ok(pluginReadLimits.length >= 12, `expected bounded multi-page plugin reads, got ${pluginReadLimits.length}`);
  assert.ok(pluginReadLimits.every(limit => limit > 0 && limit <= 500), `plugin read limits: ${pluginReadLimits.join(',')}`);
});
