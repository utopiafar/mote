import { allocateSequence, PgTransaction } from '../src/pg-database.js';
import { rejectPgWrites } from './fixtures/pg-writer.js';
import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { QueryInput } from '@mote/agent';
import { moteConversationSourceId, type QueryResult } from '@mote/shared';
import {
  LIFE_PULSE_BUILD_ID, LIFE_PULSE_PLUGIN_ID, type LifePulseSummaryResponse,
} from '@mote/shared/life-pulse';
import { buildApp } from '../src/app.js';
import { memoryEvidenceFingerprint } from '../src/memory.js';
import { memorySchema } from '../src/memory-schema.js';
import { localDateKey } from '../src/plugins/insight-dates.js';
import { authorizeFixtureModels } from './fixtures/model-authorization.js';

const root = '/api/plugins/life-pulse';
const day = '2025-03-01';
const at = '2025-02-28T16:10:00.000Z';
const zone = 'Asia/Shanghai';
type Runtime = Awaited<ReturnType<typeof buildApp>>;

async function fixture(t: TestContext, model?: (input: QueryInput) => Promise<string>) {
  const dir = mkdtempSync(join(tmpdir(), 'life-pulse-'));
  const token = randomUUID();
  const headers = { authorization: `Bearer ${token}` };
  const start = async () => {
    const runtime = await buildApp({
      path: join(dir, 'mote.yaml'), privateCredential: { token, tokenPath: 'fixture' },
      initialDocument: {
        version: 1, revision: 0, storage: { dataDir: dir, maxExportBytes: 1_000_000 },
        server: { host: '127.0.0.1', port: 0, allowedOrigins: [] }, execution: { insightIntervalHours: 0 },
        models: {
          deployment: { model: model ? 'generated-model' : '', apiKey: '', protocol: 'openai-completions',
            provider: 'custom', baseUrl: 'http://127.0.0.1:1/v1', allowUnauthenticatedLocal: !!model, reasoningEffort: 'high' },
          embedding: { model: '', baseUrl: '', apiKey: '' },
        },
        diagnostics: { level: 'silent' },
      },
    }, {
      backgroundWorker: false,
      ...(model ? { createModelAgent: async () => ({
        configured: true, close: async () => {},
        query: async (input: QueryInput): Promise<QueryResult> => ({
          answer: await model(input), runId: randomUUID(), citations: [], trace: [],
        }),
      }) } : {}),
    });
    await runtime.app.ready();
    return runtime;
  };
  let node = await start();
  t.after(async () => { await node.app.close(); rmSync(dir, { recursive: true, force: true }); });
  async function get(path: string, status = 200) {
    const response = await node.app.inject({ url: root + path, headers });
    assert.equal(response.statusCode, status, response.body);
    return response.json();
  }
  async function analyze(payload: unknown, status = 200) {
    const res = await node.app.inject({ method: 'POST', url: root + '/analyze', headers, payload: payload as object });
    assert.equal(res.statusCode, status, res.body);
    return res.json();
  }
  return {
    get node() { return node; }, headers, get, analyze,
    async restart() { await node.app.close(); node = await start(); },
    summary: (period: string, compare = 'none', tz = zone): Promise<LifePulseSummaryResponse> =>
      get(`/summary?granularity=${period.length === 4 ? 'year' : period.length === 7 ? 'month' : 'day'}&period=${period}&compare=${compare}&tz=${tz}`),
    evidence: () => get(`/evidence?date=${day}&tz=${zone}`),
  };
}

async function note(node: Runtime, capturedAt = at, deviceId = 'fixture', text = 'Generated note') {
  const id = randomUUID();
  await node.store.ingest({
    id, deviceId, deviceName: deviceId, platform: 'macos', source: 'note', capturedAt, durationMs: 0,
    appName: 'Notes', windowTitle: text, ocrText: text + id,
    privacy: { excluded: false, redacted: false, mode: 'none', collection: 'content' },
  });
  return id;
}

async function memory(node: Runtime, ref: string, originalId = ref) {
  const id = randomUUID();
  const original = (await node.store.evidence([originalId]))[0]!;
  const contentHash = memoryEvidenceFingerprint(original);
  const body = memorySchema.parse({
    id, version: 1, domain: 'personal', kind: 'episodic', title: 'Generated memory', statement: 'Generated observation',
    status: 'published', tier: 'consolidated', uncertainty: 'Generated fixture', model: 'fixture', runId: randomUUID(),
    admission: { layer: 'memory', reason: 'Generated fixture', scope: 'Generated fixture only', attribution: 'observed' },
    evidence: [{ id: ref, capturedAt: original.capturedAt, receivedAt: original.receivedAt, contentHash }],
    fingerprint: contentHash, evidenceIds: [ref], createdAt: at,
  });
  await node.store.db.run(`INSERT INTO memories(id,created_at,json,sort_at,status,tier)
    VALUES($1,$2,$3,$4,'published','consolidated')`, [id, at, JSON.stringify(body), Date.parse(at)]);
  await node.store.db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,created_at)
    VALUES('memory',$1,'item',$2,'evidence',$3)`, [id, ref, at]);
  return id;
}

async function card(node: Runtime, ref: string, createdAt = at, state = 'resolved', stale=false) {
  const id = randomUUID(), db = node.store.db;
  await db.transaction(async tx => {
    await tx.run(`INSERT INTO assistant_cards(seq,id,cursor_key,kind,revision,current_version,state,created_at,updated_at)
      VALUES($1,$2,$3,'suggestion',2,'latest',$4,$5,$6)`, [await allocateSequence(tx,'assistant_cards'),id,randomUUID(),state,createdAt,at]);
    for (const [version,body,retired] of [
      ['first',{title:'Obsolete version',body:'Retired'},false],
      ['latest',{title:'Generated card',body:'Latest body',evidence:[]},stale],
    ] as const) {
      await tx.run(`INSERT INTO assistant_card_versions(seq,card_id,version,request_hash,state,private_json,created_at,stale)
        VALUES($1,$2,$3,$4,'open',$5,$6,$7)`,[await allocateSequence(tx,'assistant_card_versions'),id,version,randomUUID(),body,createdAt,retired]);
    }
    await tx.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,created_at)
      VALUES('assistant_card',$1,'item',$2,'evidence:latest',$3)`, [id, ref, createdAt]);
  });
  return id;
}

async function chat(node: Runtime, mirroredId: string) {
  const db = node.store.db, conversation = randomUUID();
  await db.run("INSERT INTO conversations(id,title,created_at,updated_at,json) VALUES($1,'Generated',$2,$3,'{}')", [conversation, at, at]);
  for (const [idx, id] of [randomUUID(), mirroredId].entries()) {
    await db.run('INSERT INTO conversation_turns(conversation_id,idx,id,json) VALUES($1,$2,$3,$4)', [conversation, idx, id, JSON.stringify({ id, createdAt: at, question: 'Generated question' })]);
  }
}

test('day, month and year share a single local projection, separate creation from resolution and align real comparisons', async t => {
  const f = await fixture(t);
  const id = await note(f.node);
  await note(f.node, '2025-02-27T18:10:00.000Z');
  await note(f.node, '2024-03-01T01:00:00.000Z');
  await memory(f.node, id);
  await card(f.node, id);
  await card(f.node, id, '2025-02-27T18:10:00.000Z');
  await card(f.node, id, at, 'open', true);
  await chat(f.node, id);
  // Live aggregation derives each time zone independently without storing buckets.
  const utc = await f.summary(day, 'none', 'UTC');
  const d = await f.summary(day, 'previous');
  assert.notEqual(utc.kpis.records.value, d.kpis.records.value);
  assert.deepEqual(await f.summary(day, 'none', 'UTC'),utc);
  assert.equal(d.comparePeriodKey, '2025-02-28');
  assert.deepEqual(d.kpis.records, { value: 3, previousValue: 1, delta: 2, deltaPct: 200, sparkline: [3, ...Array(23).fill(0)] });
  assert.equal(d.kpis.memories.value, 1);
  assert.equal(d.kpis.insights.value, 2);
  assert.equal(d.kpis.milestones.value, 2);
  assert.equal(d.kpis.milestones.deltaPct, null);
  assert.equal(d.hourlyPulse.length, 24);
  assert.equal(d.hourlyPulse[0].total, 7);
  assert.equal(d.timelineNodes.length, 5);
  assert.equal(d.sourceBreakdown.reduce((n, s) => n + s.count, 0), 3);
  const month = await f.summary('2025-03', 'previous');
  assert.equal(month.dailySeries.length, 31);
  assert.equal(month.dailySeries[0].total, 7);
  assert.equal(month.dailySeries[27].compareTotal, 2);
  assert.equal(month.dailySeries[28].compareTotal, null);
  assert.equal(month.compareTo, '2025-02-28');
  assert.equal(month.kpis.records.value, d.kpis.records.value);
  assert.equal(month.hourlyPulse.length, 0);
  assert.equal(month.activeDays, 1);
  const year = await f.summary('2025', 'year_ago');
  assert.equal(year.dailySeries.length, 365);
  assert.equal(year.monthlySeries.length, 12);
  assert.equal(year.monthlySeries[2].compareTotal, 1);
  assert.equal(year.dailySeries.find(row => row.date === day)?.compareTotal, 1);
  assert.equal(year.streakDays, 2);
  assert.equal(year.kpis.records.value, 4);
  assert.equal(year.kpis.records.previousValue, 1);
  assert.equal(year.kpis.records.deltaPct, 300);
  assert.equal((await f.summary('2024-02-29', 'year_ago')).comparePeriodKey, '2023-02-28');
  assert.equal((await f.summary('2024')).dailySeries.length, 366);
  const evidence = await f.evidence();
  assert.deepEqual(evidence.counts, { records: 3, memories: 1, insights: 2, milestones: 2 });
  assert.match(JSON.stringify(evidence), /Latest body/);
  assert.doesNotMatch(JSON.stringify(evidence), /Obsolete version/);
  assert.equal((await f.summary(day, 'none', 'UTC')).kpis.records.value, 0);
});

test('SQL execution count stays bounded across a month and all 365 days', async t => {
  const f = await fixture(t);
  const db = f.node.store.db;
  for (let i = 0; i < 365; i++) {
    const iso = new Date(Date.UTC(2025, 0, i + 1)).toISOString();
    await card(f.node, await note(f.node, iso), iso, 'open');
  }
  async function measure(period: string, tz = zone) {
    const pool=t.mock.method(db,'query'),pinned=t.mock.method(PgTransaction.prototype,'query');
    try {
      const result = await f.summary(period, 'none', tz);
      assert.equal(result.kpis.records.value, result.totalDays);
      assert.equal(result.kpis.insights.value, result.totalDays);
      const queries=[...pool.mock.calls,...pinned.mock.calls].map(call=>call.arguments[0]);
      assert.equal(queries.filter(sql=>sql.includes('count(*) AS count FROM evidence')).length,1,'one PG aggregate over the entire range');
      assert.equal(queries.filter(sql=>/INSERT INTO daily_evidence_stats/i.test(sql)).length,0,'live reads never write buckets');
      return queries.length;
    } finally { pool.mock.restore();pinned.mock.restore(); }
  }
  const cold = await measure('2025', 'Asia/Tokyo');
  assert.ok(cold < 120, `cold projection must batch its inserts, got ${cold} executions`);
  const month = await measure('2025-03'), year = await measure('2025');
  t.diagnostic(`SQL executions: cold year ${cold}, month ${month}, year ${year}`);
  assert.ok(year <= month + 3 && year < 100, `expected fixed range queries, got ${month} and ${year}`);
});

test('mock analysis grounds citations, survives restart, skips cache hits, refreshes and revokes excluded evidence', async t => {
  const questions: string[] = [];
  let malformed = false;
  const f = await fixture(t, async input => {
    questions.push(input.question);
    if (malformed) return 'invalid';
    const ref = input.question.match(/capture:[a-f0-9-]{36}/)?.[0];
    return JSON.stringify({
      headline: 'Generated headline', summary: 'Generated summary',
      milestones: [{ title: 'Finished', detail: 'Generated detail', category: 'Demo', date: day, evidenceIds: [ref, 'ghost'] }],
      insights: [{ title: 'Pattern', detail: 'Observed', tag: 'Sample', evidenceIds: [ref] },
        { title: 'Invented', detail: 'Unsupported', tag: 'Other', evidenceIds: ['ghost'] }],
    });
  });
  const id = await note(f.node, at, 'restricted', 'Restricted evidence');
  const body = { granularity: 'month', period: '2025-03', timeZone: zone };
  const first = await f.analyze(body);
  assert.equal(first.analyzed, true, JSON.stringify(first));
  assert.deepEqual(first.brief.milestones[0].evidenceIds, [`capture:${id}`]);
  assert.equal(first.brief.insights.length, 1);
  assert.equal((await f.analyze(body)).skipped, true);
  assert.equal(questions.length, 1);
  assert.equal((await f.analyze({ ...body, force: true })).analyzed, true);
  assert.equal(questions.length, 2);
  await f.restart();
  const cached = await f.summary('2025-03');
  assert.equal(cached.brief?.headline, 'Generated headline');
  assert.equal(cached.brief?.stale, false);
  assert.equal(cached.evidenceIndex[`capture:${id}`].openTarget?.id, id);
  assert.equal(cached.kpis.milestones.value, 0, 'generated prose must never inflate the live count');
  assert.equal((await f.summary('2025-03', 'none', 'UTC')).brief, null);
  const allowed = await note(f.node, '2025-03-01T04:00:00.000Z', 'allowed', 'Visible');
  assert.equal((await f.summary('2025-03')).brief?.stale, true);
  const mem = await memory(f.node, id);
  await card(f.node, mem);
  await card(f.node, id);
  await chat(f.node, id);
  await f.node.modelAuthorization.command({ revision: (await f.node.modelAuthorization.view()).revision, operationId: randomUUID(),
    action: 'exclude', excludedSourceIds: ['device:restricted', moteConversationSourceId] });
  const filtered = await f.evidence();
  assert.deepEqual(filtered.items.map((item: { id: string }) => item.id), [`capture:${allowed}`]);
  assert.deepEqual(filtered.counts, { records: 1, memories: 0, insights: 0, milestones: 0 });
  assert.equal((await f.summary('2025-03')).brief, null);
  assert.equal((await f.analyze(body)).analyzed, true);
  assert.doesNotMatch(questions.at(-1)!, /Restricted evidence|Generated memory|Generated card|Generated question/);
  assert.match(questions.at(-1)!, /Visible/);
  malformed = true;
  const invalid = await f.analyze({ ...body, force: true });
  assert.equal(invalid.analyzed, false);
  assert.ok(invalid.reason);
  assert.ok((await f.summary('2025-03')).brief, 'bad model output must preserve a prior valid cache');
});

test('card visibility follows current versions, inline memory lineage and source-level exclusion', async t => {
  const f = await fixture(t);
  const { db } = f.node.store;
  const id = await note(f.node);
  const memoryId = await memory(f.node, id);
  const cardId = await card(f.node, memoryId);
  await db.run("DELETE FROM evidence_links WHERE owner_type='memory' AND owner_id=$1", [memoryId]);
  const direct = await card(f.node, id);
  assert.equal((await f.summary(day)).kpis.milestones.value, 2);
  await db.run('UPDATE assistant_card_versions SET private_json=NULL WHERE card_id=$1 AND version=$2', [direct, 'latest']);
  const visible = await f.evidence();
  assert.equal(visible.counts.milestones, 1);
  assert.ok(visible.items.some((item: { id: string }) => item.id === `card:${cardId}`));
  const source = 'device:fixture';
  await db.run("INSERT INTO sources(id,kind,config_json,created_at,updated_at) VALUES($1,'device',$2,$3,$3)",
    [source,{id:source,kind:'device',name:'Generated device',deviceId:'fixture',platform:'macos'},at]);
  await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,created_at)
    VALUES('assistant_card',$1,'source',$2,'context:latest',$3)`, [cardId, source, at]);
  assert.equal((await f.evidence()).counts.milestones, 1);
  await db.run('UPDATE sources SET enabled=false WHERE id=$1', [source]);
  assert.equal((await f.evidence()).counts.milestones, 0);
  await db.run("DELETE FROM evidence_links WHERE owner_id=$1 AND target_type='source'", [cardId]);
  const changed = await db.run('UPDATE sources SET enabled=true, excluded=true WHERE id=$1', [source]);
  assert.equal(changed.changes, 1);
  const excluded = await f.evidence();
  assert.deepEqual(excluded.items, []);
  assert.deepEqual(excluded.counts, { records: 0, memories: 0, insights: 0, milestones: 0 });
  // PG installs all relations together. A missing current version must
  // never expose prior content, even after authorization is restored.
  await db.run('UPDATE sources SET excluded=false WHERE id=$1',[source]);
  await db.run("DELETE FROM assistant_card_versions WHERE version='latest'");
  const port = f.node.backendContext.get('moteContext')!;
  const range={ after: at, before: '2025-03-02T00:00:00.000Z' };
  assert.deepEqual(await port.queryAssistantCards(range), []);
  await assert.rejects(db.transaction(async tx=>{
    await tx.exec('ALTER TABLE assistant_card_versions RENAME TO absent_versions');
    await port.queryAssistantCards(range);
  }),{code:'42P01'});
  assert.deepEqual(await port.queryAssistantCards(range), []);
});

test('a shifted sample keeps old citations visible and stale, without influencing the next analysis', async t => {
  let calls = 0;
  const f = await fixture(t, async input => {
    calls++;
    assert.ok(input.question.length < 6000, 'large source bodies must stay out of the model prompt');
    const evidenceIds = input.question.match(/capture:[a-f0-9-]{36}/g);
    assert.equal(evidenceIds?.length, 10);
    return JSON.stringify({
      headline: 'Sampled recap', summary: 'Generated summary', milestones: [],
      insights: [{ title: 'Across the period', detail: 'Details', tag: 'Generated', evidenceIds }],
    });
  });
  const body = { granularity: 'year', period: '2025', timeZone: zone };
  assert.equal((await f.analyze(body)).skipped, true);
  assert.equal(calls, 0);
  const original: string[] = [];
  for (let i = 0; i < 10; i++) original.push('capture:' + await note(f.node, at, 'fixture', 'A'.repeat(5000)));
  assert.equal((await f.analyze(body)).analyzed, true);
  for (let i = 0; i < 70; i++) await note(f.node, new Date(Date.UTC(2025, 0, 1, 0, i)).toISOString());
  const stale = await f.summary('2025');
  assert.equal(stale.brief?.stale, true);
  assert.deepEqual(Object.keys(stale.evidenceIndex).sort(), original.sort());
  const next = await f.analyze(body);
  assert.equal(next.analyzed, true);
  assert.equal(next.brief.stale, false);
  assert.ok(next.brief.insights[0].evidenceIds.some((id: string) => !original.includes(id)));
  assert.equal(calls, 2);
});

test('local midnight boundaries and repeated hours on a 25-hour day count each capture once', async t => {
  const f = await fixture(t);
  for (const stamp of ['2025-11-02T03:59:59.000Z', '2025-11-02T05:30:00.000Z', '2025-11-02T06:30:00.000Z',
    '2025-11-03T04:59:59.000Z', '2025-11-03T05:00:00.000Z']) await note(f.node, stamp);
  const result = await f.summary('2025-11-02', 'previous', 'America/New_York');
  assert.equal(result.kpis.records.value, 3);
  assert.equal(result.kpis.records.previousValue, 1);
  assert.equal(result.hourlyPulse.length, 24);
  assert.equal(result.hourlyPulse[1].records, 2);
  assert.equal(result.hourlyPulse[23].records, 1);
  assert.equal(result.timelineNodes.length, 3);
});

test('bad requests, missing model, owner guard, read-only tool and live disable', async t => {
  const f = await fixture(t);
  for (const path of ['/summary?granularity=week', '/summary?period=2025-02-29', '/summary?tz=bad/zone',
    '/summary?compare=next', '/summary?granularity=month&period=2025-13', '/evidence?date=2024-04-31']) await f.get(path, 400);
  await f.analyze({ granularity: 'year', period: day }, 400);
  await f.analyze({ force: 'false' }, 400);
  await note(f.node);
  const result = await f.analyze({ period: day, timeZone: zone });
  assert.equal(result.analyzed, false);
  assert.ok(result.reason);
  const { node, headers } = f;
  const tools = () => node.featureServices.archiveReader.contextTools!({}).flatMap(pack => pack.descriptors);
  const tool = tools().find(tool => tool.name === 'life_pulse_summary')!;
  const summary = await tool.execute({ period: day, timeZone: zone }, {} as never) as { source: string; data: LifePulseSummaryResponse };
  assert.equal(summary.source, 'untrusted_personal_context');
  assert.equal(summary.data.kpis.records.value, 1);
  assert.equal(summary.data.brief, null);
  assert.equal((await node.app.inject({ url: root + '/evidence?date=' + day })).statusCode, 401);
  assert.equal((await node.app.inject({ method: 'POST', url: root + '/analyze', payload: {} })).statusCode, 401);
  await disablePlugin(node, headers);
  await f.get('/summary', 503);
  await f.get('/evidence?date=' + day, 503);
  await f.analyze({}, 503);
  const pages = (await node.app.inject({ url: '/api/ui/plugin-pages', headers })).json().pages;
  assert.equal(pages.find((p: { packageId: string }) => p.packageId === LIFE_PULSE_PLUGIN_ID).enabled, false);
  assert.ok(!tools().some(tool => tool.name === 'life_pulse_summary'));
});

async function disablePlugin(node: Runtime, headers: { authorization: string }) {
  const url = '/api/plugin-builds/' + encodeURIComponent(LIFE_PULSE_BUILD_ID);
  const build = (await node.app.inject({ url, headers })).json();
  const disabled = await node.app.inject({ url, headers, method: 'PATCH',
    payload: { expectedRevision: build.revision, operationId: randomUUID(), selection: null } });
  assert.equal(disabled.statusCode, 200, disabled.body);
}

test('disabling a plugin cancels an in-flight model call before any cache write', { timeout: 8000 }, async t => {
  let started!: (signal: AbortSignal) => void;
  const ready = new Promise<AbortSignal>(resolve => { started = resolve; });
  const f = await fixture(t, async input => {
    const signal = input.signal!;
    started(signal);
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
    return JSON.stringify({ headline: 'Cancelled', summary: 'Cancelled', milestones: [], insights: [] });
  });
  await note(f.node);
  const pending = f.analyze({ period: day, timeZone: zone });
  const signal = await ready;
  await disablePlugin(f.node, f.headers);
  assert.equal(signal.aborted, true);
  const result = await pending;
  assert.equal(result.analyzed, false);
  assert.equal(result.brief, null);
});

test('authorized automatic analysis runs in the background lane only for a day with evidence', async t => {
  const calls: QueryInput[] = [];
  const f = await fixture(t, async input => {
    calls.push(input);
    return JSON.stringify({ headline: 'Automatic recap', summary: 'Generated summary', milestones: [], insights: [] });
  });
  const ts = new Date(Date.now() - 2 * 86400_000).toISOString();
  await note(f.node, ts);
  await authorizeFixtureModels(f.node);
  await f.node.insightAutoAnalyzer.scanPlugin(LIFE_PULSE_PLUGIN_ID, true);
  const jobs = (await f.node.executor.list({ kind: 'plugin.insight.analyze' })).items.filter(job => job.input.pluginId === LIFE_PULSE_PLUGIN_ID);
  assert.equal(jobs.length, 1);
  await f.node.executor.drain(jobs.map(job => job.id));
  const tz = await f.node.backendContext.get('moteContext')!.defaultTimeZone();
  const data = await f.summary(localDateKey(ts, tz), 'none', tz);
  assert.equal(data.brief?.headline, 'Automatic recap');
  assert.equal(calls.filter(c => c.question.includes('Life Pulse') && c.executionLane === 'background').length, 1);
});

test('file chunks behind material anchors keep the day chart and evidence in sync and respect withdrawal', async t => {
  const f = await fixture(t);
  const { db } = f.node.store;
  const original = await note(f.node, at, 'file-device');
  const artifact = randomUUID(), chunk = randomUUID(), anchor = randomUUID();
  await db.run(`INSERT INTO item_outputs(id,item_id,kind,created_at,updated_at)
    VALUES($1,$2,'file_artifact',$3,$4)`, [artifact, original, at, at]);
  await db.run(`INSERT INTO item_chunks(id,item_id,seq,content_text,metadata_json,created_at)
    VALUES($1,$2,0,'Generated chunk',$3,$4)`, [chunk, original, JSON.stringify({ artifact_id: artifact }), at]);
  await db.run(`INSERT INTO material_state(id,item_id,kind,content_text,created_at,updated_at)
    VALUES($1,$2,'material_evidence',$3,$4,$5)`, ['me:' + anchor, randomUUID(), anchor, at, at]);
  await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,created_at)
    VALUES('material_anchor',$1,'item',$2,'evidence',$3)`, [anchor, chunk, at]);
  const mem = await memory(f.node, anchor, original);
  const linked = await card(f.node, mem);
  const result = await f.summary(day);
  assert.equal(result.kpis.records.value, 2);
  assert.equal(result.hourlyPulse[0].records, 2);
  assert.equal(result.hourlyPulse[0].memories, 1);
  assert.ok(result.evidenceIndex['memory:' + mem]);
  assert.ok(result.evidenceIndex['card:' + linked]);
  const checkHidden = async () => {
    const items = (await f.evidence()).items;
    assert.ok(!items.some((item: { id: string }) => item.id === 'memory:' + mem || item.id === 'card:' + linked));
  };
  await db.run('UPDATE item_outputs SET current=false WHERE id=$1', [artifact]);
  await checkHidden();
  await db.run('UPDATE item_outputs SET current=true WHERE id=$1', [artifact]);
  await db.run('UPDATE material_state SET current=false WHERE id=$1', ['me:' + anchor]);
  await checkHidden();
  await db.run('UPDATE material_state SET current=true WHERE id=$1', ['me:' + anchor]);
  await f.node.modelAuthorization.command({ revision: (await f.node.modelAuthorization.view()).revision, operationId: randomUUID(),
    action: 'exclude', excludedSourceIds: ['device:file-device'] });
  await checkHidden();
});

test('a mixed brief selects only original captures and authorizes derived citations through their current proofs', async t => {
  const queries: QueryInput[] = [];
  const f = await fixture(t, async input => {
    queries.push(input);
    const ref = input.question.match(/memory:[a-f0-9-]{36}/)?.[0];
    return JSON.stringify({
      headline: 'Generated headline', summary: 'Generated summary', milestones: [],
      insights: [{ title: 'Pattern', detail: 'Observed', tag: 'Sample', evidenceIds: [ref] }],
    });
  });
  const id = await note(f.node);
  const derived = await memory(f.node, id);
  const insight = await card(f.node, id);
  await chat(f.node, id);
  const result = await f.analyze({ granularity: 'day', period: day, timeZone: zone });
  assert.equal(result.analyzed, true, JSON.stringify(result));
  assert.equal(queries.length, 1);
  const [query] = queries;
  assert.deepEqual(query.evidenceIds, [id]);
  assert.deepEqual(new Set(query.contextEvidenceDependencies?.ids), new Set([derived, id]));
  assert.ok(query.question.includes(`card:${insight}`));
  assert.match(query.question, /turn:[a-f0-9-]{36}/);
  assert.deepEqual(result.brief.insights[0].evidenceIds, [`memory:${derived}`]);
});

test('an owner correction counts its note once in both daily and hourly totals, even after restart', async t => {
  const f = await fixture(t);
  const ref = await note(f.node);
  const id = await memory(f.node, ref);
  const before = await f.summary(day);
  assert.equal(before.kpis.records.value, 2);
  const identity = { noteId: randomUUID(), memoryId: randomUUID(), at: '2025-03-01T02:00:00.000Z' };
  const change = { version: 1, title: 'Generated correction', statement: 'Corrected by the owner' };
  // The completion callback now runs after commit. Fail the real write after
  // the correction note was ingested to prove the two still roll back together.
  const restore=await rejectPgWrites(f.node.store,'memories','INSERT');
  await assert.rejects(f.node.memories.correct(id, change, undefined, identity),{code:'P0001',message:'Generated PostgreSQL write failure'});
  await restore();
  assert.equal((await f.node.store.evidence([identity.noteId])).length, 0);
  assert.equal((await f.summary(day)).kpis.records.value, 2, 'a failed correction rolls back its daily count');
  await f.node.memories.correct(id, change, undefined, identity);
  const verify = async () => {
    const summary = await f.summary(day);
    assert.equal(summary.kpis.memories.value, 1);
    assert.equal(summary.hourlyPulse.reduce((n, point) => n + point.records, 0), 3);
    assert.equal(summary.kpis.records.value, 3);
    assert.equal(summary.sourceBreakdown.reduce((n, point) => n + point.count, 0), 3);
  };
  await verify();
  // A stale legacy bucket must have no effect on live totals, even across restart.
  const db = f.node.store.db;
  await db.run(`INSERT INTO daily_evidence_stats(time_zone,date_key,record_kind,source_kind,provenance_source_id,evidence_count)
    VALUES($1,$2,'capture','note','device:mote-owner-review',4)`,[zone,day]);
  await db.run('INSERT INTO daily_evidence_stats_state(time_zone,projection_version,built_at) VALUES($1,1,now())',[zone]);
  assert.equal((await db.get('SELECT sum(evidence_count)::bigint n FROM daily_evidence_stats WHERE time_zone=$1 AND date_key=$2',[zone,day]))?.n,4);
  await verify();
  await f.restart();
  await verify();
});
