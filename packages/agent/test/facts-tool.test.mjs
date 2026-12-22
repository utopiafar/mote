import test from 'node:test';
import assert from 'node:assert/strict';
import {ToolRegistry} from '../dist/tools/registry.js';
import {createFactsReadPack, FACTS_MAX_LIMIT, FACTS_MAX_TOP_N} from '../dist/tools/packs/facts.js';
import {createOfficialReadPacks} from '../dist/tools/official-read-packs.js';
import {CONTEXT_TOOLS} from '../dist/context-tools.js';
import {pinContextTools, contextToolSnapshot, releaseContextTools} from '../dist/tool-contributions.js';
import {startBridge} from '../dist/bridge.js';
import {hostFixture} from './fixtures/read-pack-host.mts';
import {parseAnswer} from '../dist/answer-parser.js';

const INVALID = {code: 'invalid_tool_arguments'};
const SPENDING_ID = '11111111-1111-4111-8111-111111111111';
const COMMITMENT_ID = '22222222-2222-4222-8222-222222222222';
const ACTIVITY_ID = '33333333-3333-4333-8333-333333333333';
const UNDISCOVERED_ID = '44444444-4444-4444-8444-444444444444';

const makePort = (reader, scope = {}, calls = {facts: [], asserts: 0}) => ({
  calls,
  tool: {name: 'facts', version: '1', fingerprint: 'f'.repeat(64)},
  scope,
  signal: new AbortController().signal,
  assertCurrent() { calls.asserts++; },
  read(operation, args) { return reader[operation](args); },
  actionCatalog() { throw Error('facts never reaches the action catalog'); },
  progress() { throw Error('facts never reports progress'); },
});

const resolveFacts = () => {
  const registry = new ToolRegistry();
  for (const descriptor of createFactsReadPack()) registry.register(descriptor);
  const snapshot = registry.snapshot(registry.registered());
  const entry = snapshot.entries.find(candidate => candidate.name === 'facts');
  return snapshot.resolve({name: entry.name, version: entry.version, fingerprint: entry.fingerprint});
};

const projection = overrides => ({
  domain: 'spending',
  projection: 'deterministic_structured_read_model',
  note: 'Deterministic structured projection over the scanned range. To quote original text, expand the returned evidenceIds with the evidence tool; only those IDs are valid discovery anchors.',
  scannedFacts: 12,
  truncated: false,
  evidenceIds: [SPENDING_ID],
  transactions: [],
  disclosureDependencies: {version: 1, complete: true, ids: [SPENDING_ID]},
  sourceContextDependencies: [{sourceId: 'generated-source', version: 1, fingerprint: 'a'.repeat(64)}],
  ...overrides,
});

test('the facts pack publishes one read-only catalog capability that matches the frozen public schema', () => {
  const registry = new ToolRegistry();
  for (const descriptor of createFactsReadPack()) registry.register(descriptor);
  const snapshot = registry.snapshot(registry.registered());
  assert.deepEqual(snapshot.entries.map(entry => entry.name), ['facts']);
  const [entry] = snapshot.entries;
  const [, description, fields] = CONTEXT_TOOLS.find(([name]) => name === 'facts');
  assert.equal(entry.version, '1');
  assert.equal(entry.kind, 'metadata');
  assert.equal(entry.exposure, 'catalog');
  assert.deepEqual(entry.requires, ['facts']);
  assert.equal(entry.description, description);
  assert.deepEqual(entry.fields, fields);
  assert.equal(fields.domain.required, true);
  assert.deepEqual(fields.domain.enum, ['spending', 'commitments', 'activity']);
  assert.match(description, /evidenceIds/);
  assert.match(description, /evidence/);
  assert.equal(FACTS_MAX_LIMIT, 2000);
  assert.equal(FACTS_MAX_TOP_N, 50);
  assert.ok(createOfficialReadPacks().some(descriptor => descriptor.name === 'facts'), 'the official batch installs the facts pack');
});

test('facts passes the intersected scope through and keeps lineage receipts out of the public data', async () => {
  const calls = {facts: [], asserts: 0};
  const reader = {facts: args => { calls.facts.push(args); return projection(); }};
  const port = makePort(reader, {after: '2026-01-01T00:00:00.000Z', before: '2026-02-01T00:00:00.000Z', deviceId: 'scope-device', limit: 6}, calls);
  const tool = resolveFacts();
  const args = {domain: 'spending', after: '2026-01-05T00:00:00.000Z', appId: 'com.example.pay', topN: 3};
  const result = await tool.execute(args, port);
  assert.deepEqual(calls.facts, [{after: '2026-01-05T00:00:00.000Z', before: '2026-02-01T00:00:00.000Z', deviceId: 'scope-device', appId: 'com.example.pay', domain: 'spending', topN: 3}], 'the parent per-page default never clamps a deterministic scan');
  assert.equal(result.source, 'untrusted_personal_context');
  assert.equal(result.data.domain, 'spending');
  assert.equal(result.data.projection, 'deterministic_structured_read_model');
  assert.match(result.data.note, /expand the returned evidenceIds with the evidence tool/);
  assert.deepEqual(result.disclosureDependencies, {version: 1, complete: true, ids: [SPENDING_ID]});
  assert.deepEqual(result.sourceContextDependencies, [{sourceId: 'generated-source', version: 1, fingerprint: 'a'.repeat(64)}]);
  assert.equal(JSON.stringify(result.data).includes('disclosureDependencies'), false);
  assert.equal(JSON.stringify(result.data).includes('sourceContextDependencies'), false);
  assert.equal(calls.asserts, 4);
  // The tool normalizes and forwards only; it never recomputes an amount, a
  // commitment or a duration, so the host body is returned unchanged.
  assert.deepEqual(result.data.transactions, []);
});

test('facts rejects an unknown domain, an out-of-scope range and unbounded scan arguments', async () => {
  const calls = {facts: [], asserts: 0};
  const port = makePort({facts: args => { calls.facts.push(args); return projection({domain: args.domain}); }}, {after: '2026-01-01T00:00:00.000Z', before: '2026-02-01T00:00:00.000Z', deviceId: 'scope-device'}, calls);
  const [descriptor] = createFactsReadPack();
  const tool = resolveFacts();
  const valid = {domain: 'activity', after: '2026-01-05T00:00:00.000Z', limit: 500, topN: 10};
  // The declared parse entry is the argument boundary every dispatch goes through.
  for (const bad of [
    {domain: 'unknown'},
    {domain: undefined},
    {domain: 7},
    {after: '2026-03-01T00:00:00.000Z', before: '2026-02-01T00:00:00.000Z'},
    {after: 'not-a-time'},
    {limit: 0},
    {limit: FACTS_MAX_LIMIT + 1},
    {limit: 1.5},
    {topN: 0},
    {topN: FACTS_MAX_TOP_N + 1},
    {appId: ''},
  ]) {
    assert.throws(() => descriptor.parse({...valid, ...bad}), INVALID);
  }
  // Scope conflicts are also refused at execution, before any host read.
  for (const bad of [{deviceId: 'other-device'}, {after: '2026-03-01T00:00:00.000Z', before: '2026-02-01T00:00:00.000Z'}, {appId: ''}, {after: 'not-a-time'}]) {
    await assert.rejects(tool.execute({...valid, ...bad}, port), INVALID);
  }
  assert.equal(calls.facts.length, 0, 'no invalid argument reaches the host read');
  for (const domain of ['spending', 'commitments', 'activity']) {
    const result = await tool.execute({...valid, domain}, port);
    assert.equal(result.data.domain, domain);
  }
  assert.equal(calls.facts.length, 3);
  assert.deepEqual(descriptor.parse({...valid, domain: 'commitments'}), {...valid, domain: 'commitments'});
});

test('a host without the facts read capability contributes no facts tool', () => {
  const withoutFacts = {search: async () => [], timeline: async () => ({items: [], nextCursor: null}), evidence: async () => [], activity: async () => ({}), devices: async () => []};
  const input = pinContextTools({question: 'Generated facts capability', hostContextToolMode: 'all-native'}, withoutFacts);
  try {
    assert.equal(contextToolSnapshot(input).entries.some(entry => entry.name === 'facts'), false);
  } finally { releaseContextTools(input); }
  const withFacts = {...withoutFacts, facts: async () => projection()};
  const pinned = pinContextTools({question: 'Generated facts capability', hostContextToolMode: 'catalog'}, withFacts);
  try {
    const entry = contextToolSnapshot(pinned).entries.find(candidate => candidate.name === 'facts');
    assert.ok(entry, 'a host that exposes facts advertises the catalog capability');
    assert.equal(entry.exposure, 'catalog');
    assert.deepEqual(entry.requires, ['facts']);
  } finally { releaseContextTools(pinned); }
});

test('facts evidenceIds are discovery anchors that evidence can expand, and nothing else is', {timeout: 15000}, async t => {
  const records = {
    [SPENDING_ID]: {id: SPENDING_ID, capturedAt: '2026-12-19T04:31:00.000Z', appName: 'Generated pay', ocrText: '合成支付成功 ¥1,299.50'},
    [COMMITMENT_ID]: {id: COMMITMENT_ID, capturedAt: '2026-12-19T09:00:00.000Z', appName: 'Generated chat', ocrText: '好的，明天发给你'},
    [ACTIVITY_ID]: {id: ACTIVITY_ID, capturedAt: '2026-12-19T13:00:00.000Z', appName: 'Generated editor', ocrText: 'Generated activity sample'},
    [UNDISCOVERED_ID]: {id: UNDISCOVERED_ID, capturedAt: '2026-12-19T15:00:00.000Z', appName: 'Generated other', ocrText: 'Generated never disclosed original'},
  };
  const reader = {
    search: async () => [], timeline: async () => ({items: [], nextCursor: null}), activity: async () => ({}), devices: async () => [],
    facts: async args => projection({domain: args.domain, evidenceIds: [SPENDING_ID, COMMITMENT_ID, ACTIVITY_ID]}),
    evidence: async args => args.ids.map(id => records[id]).filter(Boolean),
  };
  const input = pinContextTools({question: 'Generated facts end to end', hostContextToolMode: 'all-native'}, reader);
  const bridge = await startBridge(reader, input);
  t.after(async () => { try { await bridge.close(); } catch (error) { if (error.code !== 'ERR_SERVER_NOT_RUNNING') throw error; } });
  const delivered = [];
  const session = await hostFixture(bridge, input, async (host, attempt) => {
    await host.tools.deliver(attempt, {callId: 'facts', name: 'facts', arguments: {domain: 'spending', after: '2026-12-19T00:00:00.000Z', before: '2026-12-21T00:00:00.000Z'}}, async payload => {
      const value = JSON.parse(payload.text);
      assert.equal(value.source, 'untrusted_personal_context');
      assert.equal(value.data.projection, 'deterministic_structured_read_model');
      assert.deepEqual(value.data.evidenceIds, [SPENDING_ID, COMMITMENT_ID, ACTIVITY_ID]);
      assert.equal(payload.text.includes('disclosureDependencies'), false, 'the Host sender never sees a lineage receipt');
      assert.equal(payload.text.includes('sourceContextDependencies'), false);
      delivered.push('facts');
    });
    await host.tools.deliver(attempt, {callId: 'expand', name: 'evidence', arguments: {ids: [SPENDING_ID, ACTIVITY_ID]}}, async payload => {
      const value = JSON.parse(payload.text);
      assert.deepEqual(value.data.map(record => record.id), [SPENDING_ID, ACTIVITY_ID]);
      assert.match(value.data[0].ocrText, /合成支付成功/);
      delivered.push('evidence');
    });
    let refused = null;
    try {
      await host.tools.deliver(attempt, {callId: 'foreign', name: 'evidence', arguments: {ids: [UNDISCOVERED_ID]}}, async () => { delivered.push('foreign'); });
    } catch (error) { refused = error; }
    assert.ok(refused, 'an id absent from the facts result is not a discovery anchor');
    assert.match(String(refused.message ?? refused), /Discover originals in this run before expanding evidence/);
    return {terminal: {kind: 'completed'}, candidate: {text: JSON.stringify({answer: 'Generated facts answer', citationIds: [SPENDING_ID]})}};
  });
  const result = await session.execute();
  assert.deepEqual(delivered, ['facts', 'evidence']);
  assert.equal(result.citations.length, 1);
  assert.equal(result.citations[0].id, SPENDING_ID);
  assert.equal(JSON.stringify(result).includes('Generated never disclosed original'), false);
});

test('an out-of-scope facts call is refused before any host read', {timeout: 15000}, async t => {
  let reads = 0;
  const reader = {
    search: async () => [], timeline: async () => ({items: [], nextCursor: null}), evidence: async () => [], activity: async () => ({}), devices: async () => [],
    facts: async args => { reads++; return projection({domain: args.domain}); },
  };
  const input = pinContextTools({question: 'Generated facts bounds', hostContextToolMode: 'all-native', after: '2026-12-19T00:00:00.000Z', before: '2026-12-21T00:00:00.000Z', deviceId: 'scope-device'}, reader);
  const bridge = await startBridge(reader, input);
  t.after(async () => { try { await bridge.close(); } catch (error) { if (error.code !== 'ERR_SERVER_NOT_RUNNING') throw error; } });
  const session = await hostFixture(bridge, input, async (host, attempt) => {
    let refused = null;
    try {
      await host.tools.deliver(attempt, {callId: 'outside', name: 'facts', arguments: {domain: 'spending', deviceId: 'other-device'}}, async () => {});
    } catch (error) { refused = error; }
    assert.ok(refused);
    await host.tools.deliver(attempt, {callId: 'inside', name: 'facts', arguments: {domain: 'commitments', after: '2026-12-20T00:00:00.000Z'}}, async payload => {
      assert.equal(JSON.parse(payload.text).data.domain, 'commitments');
    });
    return {terminal: {kind: 'completed'}, candidate: {text: JSON.stringify({answer: 'Generated bounded answer', citationIds: []})}};
  });
  await session.execute();
  assert.equal(reads, 1, 'only the in-scope call reaches the host facts read');
});
