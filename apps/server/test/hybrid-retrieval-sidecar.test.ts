import {openTestStore} from './helpers/pg-test-harness.js';
import test, {type TestContext} from 'node:test';
import assert from 'node:assert/strict';
import {createServer, type IncomingMessage, type ServerResponse} from 'node:http';
import type {AddressInfo} from 'node:net';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {EvidenceStore as Store, hasHighSignalVectorText} from '../src/evidence-store.js';
import {Indexer} from '../src/indexer.js';
import {LEXICAL_EMPTY_MIN_VECTOR_SCORE, RRF_DEFAULT_K, fuseRrfHybrid} from '../src/hybrid-retrieval.js';
import {decodeVector, encodeVector, normalizeVector, shapeVector, truncateMrlVector, vectorDigest} from '../src/vector-codec.js';
import {scanVectors, revalidateCandidates} from '../src/vector-work.js';

type EmbeddingRequest = {model: string; input: string};
type ProviderCall = {path: string; method: string; body: EmbeddingRequest};

function capture(text: string, overrides: Record<string, unknown> = {}) {
  return {
    id: randomUUID(), deviceId: 'generated-sidecar-device', deviceName: 'Synthetic sidecar fixture', platform: 'macos',
    capturedAt: '2026-09-12T01:00:00.000Z', durationMs: 15000, appId: 'dev.mote.generated', appName: 'Generated Application',
    ocrText: text, source: 'screen', privacy: {excluded: false, redacted: true, mode: 'local'}, ...overrides,
  };
}

async function fixture(
  t: TestContext,
  respond: (call: ProviderCall) => {status?: number; body: unknown},
  options: {model?: string; targetDimensions?: number} = {},
) {
  const calls: ProviderCall[] = [];
  const provider = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += String(chunk);
      const call = {path: request.url ?? '', method: request.method ?? '', body: JSON.parse(raw) as EmbeddingRequest};
      calls.push(call);
      const reply = respond(call);
      if (!response.destroyed) response.writeHead(reply.status ?? 200, {'Content-Type': 'application/json'}).end(JSON.stringify(reply.body));
    } catch {
      if (!response.destroyed) response.writeHead(500).end('{"error":"synthetic fixture failed"}');
    }
  });
  await new Promise<void>((resolve, reject) => {
    provider.once('error', reject);
    provider.listen(0, '127.0.0.1', () => { provider.off('error', reject); resolve(); });
  });
  const directory = mkdtempSync(join(tmpdir(), 'mote-sidecar-fixture-'));
  const store = await openTestStore(directory, {embeddingEnabled: true});
  const config = {
    model: options.model ?? 'generated-embedding-fixture',
    baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
    apiKey: 'synthetic-provider-token-only',
  };
  const indexer = new Indexer(store, config, undefined, undefined, undefined, options.targetDimensions === undefined ? {} : {targetDimensions: options.targetDimensions});
  t.after(async () => {
    await indexer.close();
    await store.close();
    provider.closeAllConnections();
    await new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve()));
    rmSync(directory, {recursive: true, force: true});
  });
  return {store, indexer, config, calls, directory};
}

test('compact Float32 codec round-trips new BLOBs and still reads legacy JSON vectors', () => {
  const blob = encodeVector([0.25, 0.5, 0.75]);
  assert.ok(Buffer.isBuffer(blob));
  assert.equal(blob.byteLength, 12);
  assert.deepEqual([...decodeVector(blob)!], [0.25, 0.5, 0.75]);
  assert.deepEqual([...decodeVector(new Uint8Array(blob))!], [0.25, 0.5, 0.75]);
  assert.deepEqual(decodeVector('[0.25,0.5,0.75]'), [0.25, 0.5, 0.75]);
  assert.equal(decodeVector('invalid'), undefined);
  assert.equal(decodeVector('{"embedding":[1,0]}'), undefined);
  assert.equal(decodeVector(''), undefined);
  assert.equal(decodeVector(new Uint8Array(5)), undefined);
  assert.equal(decodeVector(new Uint8Array(0)), undefined);
  assert.equal(decodeVector(undefined), undefined);
  // Byte hashing keeps a BLOB row free of String() coercion, so the scan and
  // its post-scan recheck agree on exactly the same identity.
  assert.equal(vectorDigest(blob), vectorDigest(new Uint8Array(blob)));
  assert.notEqual(vectorDigest(blob), vectorDigest('[0.25,0.5,0.75]'));
  assert.equal(vectorDigest('[1,0]'), vectorDigest('[1,0]'));
});

test('MRL truncation and L2 normalization shape a query and a document identically', () => {
  const wide = Array.from({length: 1024}, (_, index) => (index % 7) + 1);
  const shaped = shapeVector(wide, 512);
  assert.equal(shaped.length, 512);
  assert.ok(Math.abs(Math.hypot(...shaped) - 1) < 1e-9);
  assert.deepEqual(shaped.slice(0, 3), normalizeVector(wide.slice(0, 512)).slice(0, 3));
  assert.equal(shapeVector(wide).length, 1024, 'an unconfigured dimension keeps the provider width');
  assert.deepEqual(truncateMrlVector([1, 2, 3], 5), [1, 2, 3], 'truncation never pads');
  assert.deepEqual(truncateMrlVector([1, 2, 3], 2), [1, 2]);
  assert.throws(() => truncateMrlVector([1, 2, 3], 0), RangeError);
  assert.throws(() => truncateMrlVector([1, 2, 3], 1.5), RangeError);
  assert.throws(() => normalizeVector([0, 0, 0]), RangeError);
  assert.deepEqual(normalizeVector([3, 4]), [0.6, 0.8]);
});

test('pgvector scores vectors from compact and legacy JSON codecs with the same exact cosine', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-sidecar-scan-'));
  const store = await openTestStore(directory);
  t.after(async () => { await store.close(); rmSync(directory, {recursive: true, force: true}); });
  const ids = {blobExact: randomUUID(), jsonExact: randomUUID(), blobOrthogonal: randomUUID()};
  const records = [
    {id: ids.blobExact, ocrText: 'Generated sidecar blob row'},
    {id: ids.jsonExact, ocrText: 'Generated sidecar json row'},
    {id: ids.blobOrthogonal, ocrText: 'Generated sidecar orthogonal row'},
  ].map(record => ({...record, deviceId: 'generated-sidecar-device', deviceName: 'Generated', platform: 'import', capturedAt: '2026-09-12T01:00:00.000Z', durationMs: 0, source: 'note'}));
  await store.ingestBatch(records);
  // Both accepted encodings must decode to real PG vectors before storage.
  const set = (source: Uint8Array | string, id: string) =>
    store.db.run("UPDATE items SET embedding=$1::vector,embedding_model='fixture',index_status='indexed' WHERE id=$2", [JSON.stringify(Array.from(decodeVector(source)!)),id]);
  await set(encodeVector([3, 4]), ids.blobExact);
  await set('[3,4]', ids.jsonExact);
  await set(encodeVector([4, -3]), ids.blobOrthogonal);
  const scan = (await scanVectors({db: store.db, queries: [store.vectorQuery('fixture', {deviceId: 'generated-sidecar-device'})], vector: [0.6, 0.8], limit: 3}, AbortSignal.timeout(5000)))[0]!;
  assert.equal(scan.coverage.scanned, 3);
  assert.equal(scan.coverage.invalid, 0);
  assert.deepEqual(scan.candidates.map(candidate => candidate.id).slice(0, 2).sort(), [ids.blobExact, ids.jsonExact].sort(), 'compact and legacy inputs score identically');
  assert.equal(scan.candidates[2]!.id, ids.blobOrthogonal);
  assert.ok(Math.abs(scan.candidates[0]!.score - 1) < 1e-6);
  assert.ok(Math.abs(scan.candidates[1]!.score - 1) < 1e-6);
  assert.ok(Math.abs(scan.candidates[2]!.score) < 1e-6);
  assert.ok(scan.candidates.every(candidate => candidate.embeddingHash.length === 64));
  assert.equal(scan.candidates[0]!.embeddingHash,scan.candidates[1]!.embeddingHash);
  const query=store.vectorQuery('fixture',{deviceId:'generated-sidecar-device'});
  await set('[4,3]',ids.jsonExact);
  assert.deepEqual((await revalidateCandidates(store.db,query,scan)).map(row=>row.id),[ids.blobExact,ids.blobOrthogonal]);
});

test('an instruction-tuned model prefixes queries only and never indexed documents', async t => {
  const {store, indexer, calls} = await fixture(t, () => ({body: {data: [{embedding: [1, 0]}]}}), {model: 'Qwen3-Embedding-0.6B'});
  const document = capture('Generated episode body for an instruction-model fixture.');
  await store.ingest(document);
  await indexer.tick();
  const documentInput = calls[0]!.body.input;
  assert.equal(documentInput.includes('Instruct:'), false, 'indexed documents keep their raw text');
  assert.ok(documentInput.includes('Generated episode body'));
  await indexer.search({query: 'needle'});
  const queryInput = calls.at(-1)!.body.input;
  assert.equal(queryInput, 'Instruct: Given a personal context search query, retrieve relevant activity episodes and records\nQuery: needle');
});

test('a non-instruction model keeps the raw query text and indexed documents stay unprefixed', async t => {
  const {store, indexer, calls} = await fixture(t, () => ({body: {data: [{embedding: [1, 0]}]}}));
  const document = capture('Generated episode body for an ordinary model fixture.');
  await store.ingest(document);
  await indexer.tick();
  await indexer.search({query: 'needle'});
  assert.equal(calls[0]!.body.input.includes('Instruct:'), false);
  assert.equal(calls.at(-1)!.body.input, 'needle');
});

test('MRL target dimensions shape every stored and queried vector to the configured width', async t => {
  const wide = Array.from({length: 1024}, (_, index) => ((index % 11) + 1) / 11);
  const {store, indexer} = await fixture(t, () => ({body: {data: [{embedding: wide}]}}), {model: 'generated-mrl-fixture', targetDimensions: 512});
  const document = capture('Generated MRL body wide enough to exercise truncation.');
  await store.ingest(document);
  await indexer.tick();
  const row = await store.db.get('SELECT embedding FROM items WHERE id=$1', [document.id]) as {embedding: Uint8Array};
  const stored = decodeVector(row.embedding)!;
  assert.equal(stored.length, 512);
  assert.ok(Math.abs(Math.hypot(...stored) - 1) < 1e-6);
  const found = await indexer.search({query: 'needle'});
  assert.equal(found.length, 1);
  assert.equal(found.retrieval.mode, 'hybrid');
});

test('hybrid fusion keeps a lexical hit ahead of a stronger pure vector neighbour', async t => {
  // Generated provider lookup table, never a production intent classifier.
  const vectors: Record<string, number[]> = {
    'Generated Application\n\nGenerated semantic neighbor.': [1, 0],
    'Generated Application\n\nneedle': [0, 1],
    'needle': [1, 0],
  };
  const {store, indexer} = await fixture(t, call => ({body: {data: [{embedding: vectors[call.body.input] ?? [0, 1]}]}}));
  const semantic = capture('Generated semantic neighbor.');
  const lexical = capture('needle', {capturedAt: '2026-09-12T01:00:15.000Z'});
  await store.ingest(semantic);
  await store.ingest(lexical);
  await indexer.tick();
  const matches = await indexer.search({query: 'needle', limit: 2});
  assert.deepEqual(matches.map(record => record.id), [lexical.id, semantic.id]);
  assert.equal(matches.retrieval.mode, 'hybrid');
  assert.equal(matches.retrieval.degraded, false);
  assert.equal(new Set(matches.map(record => record.id)).size, matches.length);
});

test('pure RRF fusion ranks both channels and stays deterministic on ties', () => {
  assert.equal(RRF_DEFAULT_K, 60);
  assert.equal(LEXICAL_EMPTY_MIN_VECTOR_SCORE, 0.42);
  // a: 1/61 + 1/62, c: 1/61, b: 1/62 — a single strong channel rank beats a second lexical rank.
  assert.deepEqual(fuseRrfHybrid({lexicalIds: ['a', 'b'], vectorHits: [{id: 'c', score: 0.9}, {id: 'a', score: 0.8}]}), ['a', 'c', 'b']);
  assert.deepEqual(fuseRrfHybrid({lexicalIds: ['a', 'a', 'b'], vectorHits: [{id: 'c', score: 0.9}, {id: 'c', score: 0.8}]}), ['a', 'c', 'b'], 'each channel is deduplicated first-wins');
  assert.deepEqual(fuseRrfHybrid({lexicalIds: ['a'], vectorHits: [{id: 'b', score: Number.NaN}, {id: '', score: 1}, {id: 'b', score: 0.7}]}), ['a', 'b'], 'malformed hits never reach fusion');
  assert.deepEqual(fuseRrfHybrid({lexicalIds: ['a', 'b', 'c'], vectorHits: [], limit: 2}), ['a', 'b']);
  assert.deepEqual(fuseRrfHybrid({lexicalIds: [], vectorHits: []}), []);
  assert.deepEqual(fuseRrfHybrid({lexicalIds: [], vectorHits: [{id: 'z', score: 0.9}], k: 1, minVectorScoreWhenLexicalEmpty: 0.95}), []);
});

test('the dual gate blocks low-cosine vector hits when the lexical channel is empty', async t => {
  // The negative query has no lexical hit; its vector neighbours are all below
  // the cosine gate. Generated provider fixture, never a production classifier.
  const vectors: Record<string, number[]> = {
    'Generated Application\n\nGenerated unrelated episode.': [0, 1],
    'Generated Application\n\nGenerated weak neighbour.': [0.3, 0.954],
  };
  const {store, indexer} = await fixture(t, call => ({body: {data: [{embedding: vectors[call.body.input] ?? [1, 0]}]}}));
  const unrelated = capture('Generated unrelated episode.');
  const weak = capture('Generated weak neighbour.');
  await store.ingest(unrelated);
  await store.ingest(weak);
  await indexer.tick();
  const negative = {query: 'qzxqzx-absent'};
  assert.deepEqual(await store.search(negative), [], 'the negative query has zero lexical hits, so the gate is what decides');
  const blocked = await indexer.search(negative);
  assert.deepEqual(blocked.map(record => record.id), [], 'a lexical-zero-hit query admits no hit below the cosine gate');
  assert.equal(blocked.retrieval.mode, 'hybrid');
  // The same weak neighbour is admitted once a lexical hit proves the question is on-topic.
  const admitted = await indexer.search({query: 'Generated weak neighbour.'});
  assert.ok(admitted.map(record => record.id).includes(weak.id), 'a lexical hit proves the question is on-topic, so the weak vector neighbour is admitted');
});

test('an unconfigured embedding degrades to the Cap-2 lexical path without throwing', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'mote-sidecar-degraded-'));
  const store = await openTestStore(directory);
  t.after(async () => { await store.close(); rmSync(directory, {recursive: true, force: true}); });
  const indexer = new Indexer(store, {model: '', baseUrl: '', apiKey: ''});
  t.after(() => indexer.close());
  const event = capture('Generated lexical-only evidence for degradation.');
  await store.ingest(event);
  assert.equal(indexer.configured, false);
  const found = await indexer.search({query: 'lexical-only'});
  assert.deepEqual(found.map(record => record.id), [event.id]);
  assert.equal(found.retrieval.mode, 'lexical');
  assert.equal(found.retrieval.degraded, true);
  assert.equal(found.retrieval.reason, 'embedding_not_configured');
  const empty = await indexer.search({query: 'absent-generated-term'});
  assert.deepEqual(empty.map(record => record.id), []);
  assert.equal(empty.retrieval.mode, 'lexical');
});

test('a failing embedding provider degrades to lexical results instead of losing the answer', async t => {
  const {store, indexer} = await fixture(t, () => ({status: 503, body: {error: 'synthetic temporary outage'}}));
  const event = capture('Generated lexical evidence during an embedding outage.');
  await store.ingest(event);
  await indexer.tick();
  const found = await indexer.search({query: 'embedding outage'});
  assert.deepEqual(found.map(record => record.id), [event.id]);
  assert.equal(found.retrieval.mode, 'lexical');
  assert.equal(found.retrieval.degraded, true);
});

test('high-signal gating keeps body-less fragments and desktop noise out of the vector index', async t => {
  assert.equal(hasHighSignalVectorText(''), false);
  assert.equal(hasHighSignalVectorText('   \n\t '), false);
  assert.equal(hasHighSignalVectorText('a'), false);
  assert.equal(hasHighSignalVectorText('Desktop'), false);
  assert.equal(hasHighSignalVectorText('windows desktop'), false);
  assert.equal(hasHighSignalVectorText('桌面'), false);
  assert.equal(hasHighSignalVectorText('锁屏'), false);
  assert.equal(hasHighSignalVectorText('12'), true);
  assert.equal(hasHighSignalVectorText('Generated OCR evidence'), true);

  const {store, indexer, calls} = await fixture(t, () => ({body: {data: [{embedding: [1, 0]}]}}));
  const substantive = capture('Generated substantive episode body.');
  const desktopNoise = capture('Desktop', {windowTitle: 'Desktop'});
  const punctuationOnly = capture('...', {windowTitle: 'Generated Application'});
  await store.ingest(substantive);
  await store.ingest(desktopNoise);
  await store.ingest(punctuationOnly);
  await indexer.tick();
  assert.equal(calls.length, 1, 'only the substantive capture reaches the embedding provider');
  assert.equal(calls[0]!.body.input.includes('substantive episode body'), true);
  const status = async (id: string) => (await store.db.get('SELECT index_status FROM items WHERE id=$1', [id]) as {index_status: string}).index_status;
  assert.equal(await status(substantive.id), 'indexed');
  assert.equal(await status(desktopNoise.id), 'text_ready');
  assert.equal(await status(punctuationOnly.id), 'text_ready');
  // A skipped row leaves the queue, so a later tick is not starved by it.
  await indexer.tick();
  assert.equal(calls.length, 1);
});
