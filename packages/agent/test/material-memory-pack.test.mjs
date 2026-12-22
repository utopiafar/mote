import test from 'node:test';
import assert from 'node:assert/strict';
import {formatEvidenceRef} from '@mote/shared';
import {ToolRegistry} from '../dist/tools/registry.js';
import {createMaterialReadPack} from '../dist/tools/packs/materials.js';
import {createMemoryReadPack} from '../dist/tools/packs/memories.js';
import {createDerivedNavigationPack} from '../dist/tools/packs/derived-navigation.js';

const materialRef = 'material:mat_' + 'a'.repeat(64) + '@' + 'b'.repeat(64);
const originalId = '00000000-0000-4000-8000-000000000001';
const lifecycle = () => {
  const controller = new AbortController();
  return {signal: controller.signal, assertCurrent() { controller.signal.throwIfAborted(); }};
};
const packs = () => [
  ...createMaterialReadPack({timeZone: 'UTC'}),
  ...createMemoryReadPack({timeZone: 'UTC'}),
  ...createDerivedNavigationPack({timeZone: 'UTC', contextTime: '2024-01-03T00:00:00.000Z', incrementalEvidenceIds: ['a', 'b', 'c']}),
];
function assembly() {
  const registry = new ToolRegistry(), lease = lifecycle();
  for (const descriptor of packs()) registry.register(descriptor, lease);
  const snapshot = registry.snapshot(registry.registered());
  return {registry, snapshot};
}
function port(responses, scope = {after: '2024-01-01T00:00:00.000Z', before: '2024-02-01T00:00:00.000Z', deviceId: 'generated-device', limit: 5}) {
  const calls = [];
  return {
    calls,
    port: {
      tool: {name: 'generated', version: '1', fingerprint: 'f'.repeat(64)},
      scope, signal: new AbortController().signal,
      assertCurrent() {}, progress() {},
      actionCatalog() { throw Error('unexpected actionCatalog'); },
      async read(operation, ...args) {
        calls.push({operation, args: args.length === 1 ? args[0] : args});
        if (!(operation in responses)) throw Error('unexpected HostSessionPort operation: ' + operation);
        return typeof responses[operation] === 'function' ? responses[operation](...args) : responses[operation];
      },
    },
  };
}
async function execute(snapshot, name, args, session) {
  const entry = snapshot.entries.find(entry => entry.name === name);
  assert.ok(entry, 'missing tool ' + name);
  return snapshot.resolve(entry).execute(args, session);
}

test('all six descriptors register with exact kind/exposure/requires', () => {
  const {registry, snapshot} = assembly();
  assert.deepEqual(registry.registered().map(entry => entry.name).sort(), ['changes', 'context_index', 'material_catalog', 'material_read', 'memories', 'segments']);
  const entries = Object.fromEntries(snapshot.entries.map(entry => [entry.name, entry]));
  assert.deepEqual(entries.material_catalog.requires, ['materialCatalog']);
  assert.deepEqual(entries.material_read.requires, ['materialRead', 'evidence']);
  assert.deepEqual(entries.memories.requires, ['memories']);
  assert.deepEqual(entries.context_index.requires, ['catalog']);
  assert.deepEqual(entries.segments.requires, ['segments']);
  assert.deepEqual(entries.changes.requires, ['evidence']);
  for (const entry of snapshot.entries) assert.equal(entry.kind, 'derived');
  assert.deepEqual([entries.material_catalog.exposure, entries.material_read.exposure, entries.memories.exposure], ['native', 'native', 'native']);
  assert.deepEqual([entries.context_index.exposure, entries.segments.exposure, entries.changes.exposure], ['catalog', 'catalog', 'catalog']);
  assert.equal(JSON.stringify(snapshot).includes('execute'), false);
  assert.equal(JSON.stringify(snapshot).includes('reader'), false);
});

test('material catalog uses the untrusted body and material_read verifies original evidence', async () => {
  const {snapshot} = assembly();
  const material = {id: 'mat_' + 'a'.repeat(64), ref: materialRef, revision: 'b'.repeat(64), title: 'Generated material', kind: 'generated.material',
    origin: {sourceId: 'generated-source', deviceId: 'generated-device', firstAt: '2024-01-01T00:00:00.000Z', lastAt: '2024-01-01T00:00:00.000Z'},
    textLength: 31, memberCount: 1, coverage: {state: 'complete'}, fidelity: {state: 'lossless'}, retention: {original: 'retained'},
    attributionContext: {version: 1, ownerRelation: 'owner', basis: 'owner_source', itemAnnotations: [{targetId: originalId, revision: 1, fingerprint: 'a'.repeat(64), note: 'private answer'}]}};
  const catalog = {items: [material], nextCursor: null};
  const original = {id: originalId, capturedAt: '2024-01-01T00:00:00.000Z', appName: 'A', deviceId: 'generated-device', ocrText: 'body', contentLayer: 'L1_machine_extraction'};
  const readPage = {
    material, text: 'body',
    textRange: {offset: 0, total: 31, nextOffset: 4},
    spans: [{blockId: 'block-1', kind: 'text', memberIds: [originalId], pageRange: {start: 0, end: 4}, materialRange: {start: 0, end: 4}}],
    originalRefs: [formatEvidenceRef('capture', originalId)], originalRefsTotal: 2, sourceSpans: [{record: original, offset: 0, length: 4}],
  };
  const session = port({materialCatalog: catalog, materialRead: readPage, evidence: [original]});
  const catalogResult = await execute(snapshot, 'material_catalog', {query: 'coding', limit: 2}, session.port);
  assert.equal(catalogResult.source, 'untrusted_personal_context');
  assert.equal(catalogResult.data.items[0].ref, materialRef);
  assert.equal(catalogResult.data.items[0].attributionContext.itemAnnotations[0].note, undefined);
  assert.equal(JSON.stringify(catalogResult).includes('private answer'), false);
  assert.equal(session.calls[0].operation, 'materialCatalog');
  assert.equal(session.calls[0].args.query, 'coding');
  await assert.rejects(execute(snapshot, 'material_catalog', {deviceId: 'other'}, session.port), error => error.code === 'invalid_tool_arguments');
  await assert.rejects(execute(snapshot, 'material_catalog', {limit: 0}, session.port), error => error.code === 'invalid_tool_arguments');
  assert.equal(session.calls.length, 1);

  const scoped = port({materialCatalog: catalog}, {limit: 6, after: '2024-01-01T00:00:00.000Z', before: '2024-02-01T00:00:00.000Z'});
  await execute(snapshot, 'material_catalog', {limit: 100}, scoped.port);
  assert.equal(scoped.calls[0].args.limit, 6);

  const value = await execute(snapshot, 'material_read', {ref: materialRef, offset: 0, length: 4}, session.port);
  assert.equal(value.source, 'untrusted_personal_context');
  assert.equal(value.data.text, 'body');
  assert.equal(value.data.textRange.total, 31);
  assert.equal(value.data.originalRefsTotal, 2);
  assert.equal(value.data.material.attributionContext.itemAnnotations[0].note, undefined);
  assert.equal(JSON.stringify(value).includes('private answer'), false);
  assert.equal(value.data.sourceEvidence.length, 1);
  assert.equal(value.data.sourceEvidence[0].ocrText, 'body');
  assert.deepEqual(value.data.originalRefs, [formatEvidenceRef('capture', originalId)]);
  assert.equal(session.calls[1].operation, 'materialRead');
  assert.equal(session.calls[2].operation, 'evidence');
  assert.deepEqual(session.calls[2].args.ids, [originalId]);
  await assert.rejects(execute(snapshot, 'material_read', {ref: 'material:bad'}, session.port), error => error.code === 'invalid_tool_arguments');
  await assert.rejects(execute(snapshot, 'material_read', {ref: materialRef, offset: -1}, session.port), error => error.code === 'invalid_tool_arguments');
});

test('memories defaults list to durable memory and detail to history without a layer', async () => {
  const {snapshot} = assembly();
  const durable = {id: 'memory-1', evidence: [{quote: 'saved quote', id: 'original-1'}]}, observation = {id: 'observation-1'};
  const page = args => args.id
    ? {items: args.includeHistory ? [durable] : [], references: []}
    : {items: args.layer === 'memory' ? [durable] : [observation, durable], references: []};
  const session = port({memories: page});
  const list = await execute(snapshot, 'memories', {}, session.port);
  assert.equal(session.calls[0].args.layer, 'memory');
  assert.equal(session.calls[0].args.order, 'event');
  assert.equal(session.calls[0].args.includeHistory, undefined);
  assert.deepEqual(list.data.items.map(item => item.id), ['memory-1']);
  const detail = await execute(snapshot, 'memories', {id: 'memory-1', includeEvidence: true}, session.port);
  assert.equal(session.calls[1].args.includeHistory, true);
  assert.equal(session.calls[1].args.layer, undefined);
  assert.deepEqual(detail.data.items.map(item => item.id), ['memory-1']);
  assert.equal(detail.data.items[0].evidence[0].id, 'original-1');
  assert.equal(detail.data.items[0].evidence[0].quote, undefined);
  const allLayers = await execute(snapshot, 'memories', {layer: 'all', sourceId: 'generated-src', order: 'created'}, session.port);
  assert.equal(session.calls[2].args.layer, 'all');
  assert.equal(session.calls[2].args.sourceId, 'generated-src');
  assert.equal(session.calls[2].args.order, 'created');
  assert.deepEqual(allLayers.data.items.map(item => item.id), ['observation-1', 'memory-1']);
  await assert.rejects(execute(snapshot, 'memories', {includeEvidence: true}, session.port), error => error.code === 'invalid_tool_arguments');
  await assert.rejects(execute(snapshot, 'memories', {layer: 'unknown'}, session.port), error => error.code === 'invalid_tool_arguments');
  await assert.rejects(execute(snapshot, 'memories', {order: 'invalid'}, session.port), error => error.code === 'invalid_tool_arguments');
  assert.equal(session.calls.length, 3);
});

test('standing filtering reaches every page and every exact lookup', async () => {
  const {snapshot} = assembly();
  const session = port({memories: {items: [], nextCursor: 'next'}});
  const list = await execute(snapshot, 'memories', {contextPriority: 'standing', cursor: 'page'}, session.port);
  assert.equal(list.pagination.nextCursor, 'next');
  assert.equal(session.calls[0].args.cursor, 'page');
  await execute(snapshot, 'memories', {id: 'one', contextPriority: 'standing'}, session.port);
  await execute(snapshot, 'memories', {ids: ['two', 'three'], contextPriority: 'standing'}, session.port);
  assert.deepEqual(session.calls.map(({args}) => [args.id, args.contextPriority]), [
    [undefined, 'standing'], ['one', 'standing'], ['two', 'standing'], ['three', 'standing'],
  ]);
  for (const contextPriority of ['ordinary', null, ['standing']]) {
    await assert.rejects(execute(snapshot, 'memories', {contextPriority}, session.port), {code: 'invalid_tool_arguments'});
  }
  assert.equal(session.calls.length, 4);
});

test('memories supports batch ids lookup with deduplication, bounded evidence and validation', async () => {
  const {snapshot} = assembly();
  const recA = {id: 'orig-a', capturedAt: '2024-01-02T00:00:00.000Z', appName: 'A', deviceId: 'generated-device', ocrText: 'Alpha quote text'};
  const recB = {id: 'orig-b', capturedAt: '2024-01-03T00:00:00.000Z', appName: 'B', deviceId: 'generated-device', ocrText: 'Beta quote text'};
  const store = {
    'mem-1': {
      items: [{id: 'mem-1', statement: 'First memory', evidence: [{id: 'orig-a', quote: 'SAVED'}]}],
      references: [{id: 'orig-a', capturedAt: recA.capturedAt, characters: 10}],
      sourceSpans: [{record: recA, offset: 0, length: 11}],
    },
    'mem-2': {
      items: [{id: 'mem-2', statement: 'Second memory', evidence: [{id: 'orig-b', quote: 'SAVED'}]}],
      references: [{id: 'orig-b', capturedAt: recB.capturedAt, characters: 10}],
      sourceSpans: [{record: recB, offset: 0, length: 10}],
    },
  };
  const session = port({memories: args => store[args.id] ?? {items: [], references: [], sourceSpans: []}});
  const batch = await execute(snapshot, 'memories', {ids: ['mem-1', 'mem-2', 'mem-1', 'missing'], includeEvidence: true}, session.port);
  assert.deepEqual(session.calls.map(c => c.args.id), ['mem-1', 'mem-2', 'missing'], 'deduplicates requested ids before reading');
  assert.deepEqual(batch.data.items.map(item => item.id), ['mem-1', 'mem-2']);
  assert.equal(batch.data.items[0].evidence[0].quote, undefined);
  assert.deepEqual(batch.data.sourceEvidence.map(r => r.ocrText), ['Alpha quote', 'Beta quote']);
  assert.deepEqual(batch.data.sourceCoverage, {references: 2, delivered: 2, partial: false});
  assert.deepEqual(batch.pagination, {nextCursor: null});

  await assert.rejects(execute(snapshot, 'memories', {id: 'mem-1', ids: ['mem-2']}, session.port), error => error.code === 'invalid_tool_arguments');
  await assert.rejects(execute(snapshot, 'memories', {ids: []}, session.port), error => error.code === 'invalid_tool_arguments');
  await assert.rejects(execute(snapshot, 'memories', {ids: Array.from({length: 16}, (_, i) => 'm-' + i)}, session.port), error => error.code === 'invalid_tool_arguments');
});

test('derived navigation returns untrusted bodies, overview metadata, and scope-bounded pages', async () => {
  const {snapshot} = assembly();
  const records = [
    {id: 'a', capturedAt: '2024-01-01T00:00:00.000Z', appName: 'A', sourceType: 'screen', deviceId: 'generated-device', ocrText: 'secret-a'},
    {id: 'b', capturedAt: '2024-01-02T00:00:00.000Z', appName: 'B', sourceType: 'screen', deviceId: 'generated-device', ocrText: 'secret-b'},
    {id: 'c', capturedAt: '2024-01-03T00:00:00.000Z', appName: 'C', sourceType: 'screen', deviceId: 'generated-device', ocrText: 'secret-c'},
  ];
  const session = port({
    catalog: {entries: [{id: 'memory-1'}]},
    segments: {items: [{id: 'segment-1', members: ['a'], deviceId: 'generated-device', firstAt: '2024-01-02T00:00:00.000Z', lastAt: '2024-01-02T01:00:00.000Z'}], nextCursor: null},
    evidence: args => records.filter(record => args.ids.includes(record.id)),
  });
  assert.deepEqual(await execute(snapshot, 'context_index', {path: '/context/memory'}, session.port), {source: 'untrusted_personal_context', data: {entries: [{id: 'memory-1'}]}});
  assert.equal(session.calls[0].operation, 'catalog');
  assert.deepEqual(await execute(snapshot, 'segments', {query: 'activity'}, session.port), {source: 'untrusted_personal_context', data: {items: [{id: 'segment-1', members: ['a'], deviceId: 'generated-device', firstAt: '2024-01-02T00:00:00.000Z', lastAt: '2024-01-02T01:00:00.000Z'}], nextCursor: null}, pagination: {nextCursor: null}});
  assert.equal(session.calls[1].operation, 'segments');

  const overview = await execute(snapshot, 'changes', {view: 'overview', limit: 2}, session.port);
  assert.equal(overview.source, 'untrusted_personal_context');
  assert.equal(overview.data.length, 2);
  assert.equal(JSON.stringify(overview).includes('secret'), false);
  assert.deepEqual(overview.pagination, {nextCursor: '2'}, 'do not report a total before checking the full visible snapshot');
  assert.deepEqual(session.calls[2].args.ids, ['a', 'b']);
  assert.deepEqual(session.calls[3].args.ids, ['c'], 'look ahead only far enough to find a visible next page');
  assert.deepEqual(session.calls[4].args.ids, ['a', 'b'], 'revalidate the page before disclosure');

  const text = await execute(snapshot, 'changes', {view: 'text', cursor: '2', limit: 2}, session.port);
  assert.equal(text.data.length, 1);
  assert.equal(text.data[0].id, 'c');
  assert.equal(text.data[0].ocrText, 'secret-c');
  assert.deepEqual(text.pagination, {nextCursor: null, totalCount: 3});
  assert.deepEqual(session.calls[5].args.ids, ['a', 'b']);
  assert.deepEqual(session.calls[6].args.ids, ['c']);
  assert.deepEqual(session.calls[7].args.ids, ['c']);
  await assert.rejects(execute(snapshot, 'changes', {view: 'unknown'}, session.port), error => error.code === 'invalid_tool_arguments');
  await assert.rejects(execute(snapshot, 'changes', {cursor: '-1'}, session.port), error => error.code === 'invalid_tool_arguments');

  const bounded = port({evidence: args => records.filter(record => args.ids.includes(record.id))}, {limit: 1, after: '2024-01-01T00:00:00.000Z', before: '2024-02-01T00:00:00.000Z'});
  const boundedResult = await execute(snapshot, 'changes', {view: 'overview', limit: 3}, bounded.port);
  assert.equal(boundedResult.data.length, 1);
  assert.equal(boundedResult.pagination.nextCursor, '1');
});

test('changes accepts a caller limit above 30 and caps by 30 then the Host scope', async () => {
  const ids = Array.from({length: 8}, (_, index) => 'wide-' + index);
  const descriptors = createDerivedNavigationPack({timeZone: 'UTC', incrementalEvidenceIds: ids});
  const registry = new ToolRegistry(), lease = lifecycle();
  for (const descriptor of descriptors) registry.register(descriptor, lease);
  const snapshot = registry.snapshot([{name: 'changes', version: '1'}]);
  const records = ids.map((id, index) => ({id, capturedAt: '2024-01-0' + (index + 1) + 'T00:00:00.000Z', appName: 'W', sourceType: 'screen', ocrText: 'text-' + index}));
  const session = port({evidence: args => records.filter(record => args.ids.includes(record.id))}, {limit: 6, after: '2024-01-01T00:00:00.000Z', before: '2024-02-01T00:00:00.000Z'});
  const value = await execute(snapshot, 'changes', {view: 'overview', limit: 100}, session.port);
  assert.equal(session.calls[0].args.ids.length, 6);
  assert.equal(value.data.length, 6);
  assert.deepEqual(value.pagination, {nextCursor: '6'});
  assert.ok(session.calls.every(call => call.args.ids.length <= 6));
  const last = await execute(snapshot, 'changes', {view: 'overview', limit: 100, cursor: value.pagination.nextCursor}, session.port);
  assert.equal(last.data.length, 2);
  assert.deepEqual(last.pagination, {nextCursor: null, totalCount: 8});
});

test('spotlight defaults use the frozen defaultChangesView and empty runs make no evidence call', async () => {
  const descriptors = createDerivedNavigationPack({timeZone: 'UTC', incrementalEvidenceIds: ['a'], defaultChangesView: 'overview'});
  const registry = new ToolRegistry(), lease = lifecycle();
  for (const descriptor of descriptors) registry.register(descriptor, lease);
  const snapshot = registry.snapshot([{name: 'changes', version: '1'}]);
  const session = port({evidence: [{id: 'a', capturedAt: '2024-01-01T00:00:00.000Z', appName: 'A', sourceType: 'screen', deviceId: 'generated-device', ocrText: 'secret'}]});
  const value = await execute(snapshot, 'changes', {}, session.port);
  assert.equal(value.data[0].characters, 6);
  assert.equal(JSON.stringify(value).includes('secret'), false);

  const empty = createDerivedNavigationPack({timeZone: 'UTC', incrementalEvidenceIds: []});
  const emptyRegistry = new ToolRegistry();
  for (const descriptor of empty) emptyRegistry.register(descriptor, lease);
  const emptySnapshot = emptyRegistry.snapshot([{name: 'changes', version: '1'}]);
  const emptySession = port({});
  assert.deepEqual(await execute(emptySnapshot, 'changes', {view: 'text'}, emptySession.port), {source: 'untrusted_personal_context', data: [], pagination: {nextCursor: null, totalCount: 0}});
  assert.equal(emptySession.calls.length, 0);
});
