import {openTestStore} from './helpers/pg-test-harness.js';
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {ProviderFailure} from '@mote/shared';
import {seedFileChunk} from './fixtures/file-chunk.js';
import {SourceStore} from '../src/sources.js';
import {FileStore} from '../src/files.js';
import { EvidenceStore as Store, sha256 } from '../src/evidence-store.js';
import { forOwnerRetrieval, Indexer } from '../src/indexer.js';
import { decodeVector } from '../src/vector-codec.js';

type EmbeddingRequest = { model: string; input: string };
type ProviderCall = { path: string; method: string; authorization?: string; body: EmbeddingRequest };
type ProviderReply = { status?: number; body: unknown };

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

async function fixture(
  t: TestContext,
  respond: (call: ProviderCall, response: ServerResponse, request: IncomingMessage) => ProviderReply | Promise<ProviderReply>,
) {
  const calls: ProviderCall[] = [];
  const provider = createServer(async (request, response) => {
    try {
      let raw = '';
      for await (const chunk of request) raw += chunk.toString();
      const call = {
        path: request.url ?? '', method: request.method ?? '', authorization: request.headers.authorization,
        body: JSON.parse(raw) as EmbeddingRequest,
      };
      calls.push(call);
      const reply = await respond(call, response, request);
      if (!response.destroyed) response.writeHead(reply.status ?? 200, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply.body));
    } catch {
      if (!response.destroyed) response.writeHead(500).end('{"error":"synthetic fixture failed"}');
    }
  });
  await new Promise<void>((resolve, reject) => {
    provider.once('error', reject);
    provider.listen(0, '127.0.0.1', () => { provider.off('error', reject); resolve(); });
  });
  const directory = mkdtempSync(join(tmpdir(), 'mote-indexer-fixture-'));
  const store = await openTestStore(directory, { embeddingEnabled: true });
  const config = {
    model: 'generated-embedding-fixture',
    baseUrl: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`,
    apiKey: 'synthetic-provider-token-only',
  };
  const indexer = new Indexer(store, config);
  let storeClosed = false;
  const closeStore = async () => { if (!storeClosed) { await store.close(); storeClosed = true; } };
  t.after(async () => {
    await indexer.close();
    await closeStore();
    provider.closeAllConnections();
    await new Promise<void>((resolve, reject) => provider.close(error => error ? reject(error) : resolve()));
    rmSync(directory, { recursive: true, force: true });
  });
  return { store, indexer, config, calls, closeStore };
}

function capture(text: string, overrides: Record<string, unknown> = {}) {
  return {
    id: randomUUID(), deviceId: 'generated-indexer-device', deviceName: 'Synthetic indexer fixture', platform: 'macos',
    capturedAt: '2026-09-12T01:00:00.000Z', durationMs: 15000, appId: 'dev.mote.generated', appName: 'Generated Application',
    ocrText: text, source: 'screen', privacy: { excluded: false, redacted: true, mode: 'local' }, ...overrides,
  };
}

test('local synthetic embedding provider moves pending observations to indexed and preserves original evidence', async t => {
  const { store, indexer, calls, config } = await fixture(t, () => ({ body: { data: [{ embedding: [0.25, 0.5, 0.75] }] } }));
  const event = capture('Generated OCR evidence for an indexing fixture.');
  await store.ingest(event);
  assert.equal((await store.evidence([event.id]))[0].indexingStatus, 'pending');
  assert.equal(indexer.configured, true);
  await indexer.tick();
  const saved = (await store.evidence([event.id]))[0];
  assert.equal(saved.indexingStatus, 'indexed');
  assert.equal(saved.ocrText, event.ocrText);
  assert.equal((await store.pending()).length, 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, '/v1/embeddings');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[0].authorization, `Bearer ${config.apiKey}`);
  assert.deepEqual(calls[0].body, { model: config.model, input: `Generated Application\n\n${event.ocrText}` });
  const row = await store.db.get('SELECT embedding,embedding_model FROM items WHERE id=$1', [event.id]) as { embedding: Uint8Array; embedding_model: string };
  assert.deepEqual([...decodeVector(row.embedding)!], [0.25, 0.5, 0.75]);
  assert.equal(row.embedding_model, config.model);
});

test('hybrid search embeds the query and invokes both vector and lexical retrieval with the selected scope', async t => {
  // This lookup table is an explicit generated provider fixture, never a production intent classifier.
  const vectors: Record<string, number[]> = {
    'Generated Application\n\nGenerated semantic neighbor.': [1, 0],
    'Generated Application\n\nneedle': [0, 1],
    'needle': [1, 0],
  };
  const { store, indexer, calls, config } = await fixture(t, call => ({ body: { data: [{ embedding: vectors[call.body.input] }] } }));
  const semantic = capture('Generated semantic neighbor.');
  const lexical = capture('needle', { capturedAt: '2026-09-12T01:00:15.000Z' });
  await store.ingest(semantic); await store.ingest(lexical); await indexer.tick();
  const vectorCalls: Parameters<Store['vectorQuery']>[] = [];
  const lexicalCalls: Parameters<Store['search']>[] = [];
  const originalVector = store.vectorQuery.bind(store), originalSearch = store.search.bind(store);
  t.mock.method(store, 'vectorQuery', (...args: Parameters<Store['vectorQuery']>) => { vectorCalls.push(args); return originalVector(...args); });
  t.mock.method(store, 'search', async (...args: Parameters<Store['search']>) => { lexicalCalls.push(args); return await originalSearch(...args); });
  const scope = { query: 'needle', after: '2026-09-12T00:00:00Z', before: '2026-09-13T00:00:00Z', deviceId: semantic.deviceId, limit: 2 };
  const queries=t.mock.method(store.db,'all');
  const matches = await indexer.search(scope);
  assert.deepEqual(matches.map(record => record.id), [lexical.id, semantic.id]);
  assert.deepEqual(vectorCalls, [[config.model, scope]]);
  // One lexical read inside REPEATABLE READ. Revalidate the exact row
  // versions after hydration rather than re-running the whole search.
  assert.deepEqual(lexicalCalls, [[scope]]);
  const receipts=queries.mock.calls.filter(({arguments:[sql]})=>sql.includes('i.xmin::text AS version'));
  assert.equal(receipts.length,2);
  for(const call of receipts)assert.deepEqual(call.arguments[1]?.at(-1),[lexical.id,semantic.id]);
  assert.equal(calls.at(-1)?.body.input, 'needle');
  assert.equal(new Set(matches.map(record => record.id)).size, matches.length);
});

test('async model grants fence embedding transport, completion and cached vectors',async t=>{
  const {store,config,calls}=await fixture(t,()=>({body:{data:[{embedding:[1,0]}]}}));
  const entered=Promise.withResolvers<void>(),release=Promise.withResolvers<void>();
  let allow=true,checks=0;
  const guarded=new Indexer(store,config,undefined,undefined,undefined,{assertModel:async()=>{
    checks++;entered.resolve();
    await release.promise;
    if(!allow)throw new ProviderFailure({category:'blocked',code:'background_model_authorization_required'});
  }});
  t.after(async()=>{release.resolve();await guarded.close();});
  const pending=guarded.search({query:'generated permission'});
  await entered.promise;
  await new Promise<void>(resolve=>setImmediate(resolve));
  assert.equal(calls.length,0,'pending authority cannot issue a request');
  release.resolve();
  assert.equal((await pending).retrieval.mode,'hybrid');
  assert.equal(checks,2,'recheck after the response');
  allow=false;
  const cached=await guarded.search({query:'generated permission'});
  assert.equal(cached.retrieval.mode,'lexical');
  assert.equal(cached.retrieval.reason,'background_model_authorization_required');
  assert.equal((await guarded.search({query:'generated separate'})).retrieval.reason,'background_model_authorization_required');
  assert.equal(calls.length,1);
});

test('owner query vectors are not reused across embedding model changes',async t=>{
  const {indexer,config,calls}=await fixture(t,()=>({body:{data:[{embedding:[1,0]}]}}));
  const search=()=>indexer.search(forOwnerRetrieval({query:'generated model change'}));
  const original=config.model;
  await search();await search();
  assert.deepEqual(calls.map(call=>call.body.model),[original]);
  config.model='generated-replacement';
  await search();
  assert.deepEqual(calls.map(call=>call.body.model),[original,config.model]);
});

test('a lexical match deleted during the asynchronous query embedding is not returned',async t=>{
 const entered=deferred(),release=deferred();const {store,indexer}=await fixture(t,async()=>{entered.resolve();await release.promise;return {body:{data:[{embedding:[1,0]}]}};});
 const event=capture('needle');await store.ingest(event);const task=indexer.search({query:'needle'});await entered.promise;await store.delete(event.id);release.resolve();
 assert.equal((await task).length,0);
});

test('prefix embeddings disclose their coverage and leave text beyond the prefix searchable',async t=>{
 const {store,indexer,calls}=await fixture(t,()=>({body:{data:[{embedding:[1,0]}]}}));
 const event=capture('generated '.repeat(2500)+'tailonlyneedle');await store.ingest(event);await indexer.tick();
 assert.equal(calls[0].body.input.length,20000);assert.ok(!calls[0].body.input.includes('tailonlyneedle'));
 const found=await indexer.search({query:'tailonlyneedle'});assert.equal(found[0].id,event.id);
 assert.equal((await store.evidence([event.id]))[0].ocrText,event.ocrText);
 assert.deepEqual(found.retrieval.embeddingInput,{maxUtf16CodeUnits:20000,evidencePolicy:'prefix_per_capture_or_file_chunk',queryTruncated:false,fullTextFallback:'lexical'});
 const longQuery='z'.repeat(20001),empty=await indexer.search({query:longQuery,after:'2027-01-01T00:00:00Z'});
 assert.equal(empty.length,0);assert.equal(empty.retrieval.embeddingInput?.queryTruncated,true);assert.equal(calls.at(-1)!.body.input.length,20000);
});

test('provider failure marks evidence failed; explicit retry returns it to pending and recovers without changing event identity', async t => {
  let failing = true;
  const { store, indexer, calls } = await fixture(t, () => failing
    ? { status: 503, body: { error: 'synthetic temporary outage' } }
    : { body: { data: [{ embedding: [1, 0, 0] }] } });
  const event = capture('Generated retry evidence.'); await store.ingest(event);
  await indexer.tick();
  assert.equal((await store.evidence([event.id]))[0].indexingStatus, 'failed');
  const failed = await store.db.get('SELECT attempts,index_error FROM items WHERE id=$1', [event.id]) as { attempts: number; index_error: string };
  assert.equal(failed.attempts, 1); assert.match(failed.index_error, /provider_unavailable/);
  await indexer.tick(); assert.equal(calls.length, 1, 'failed rows wait for explicit retry');
  assert.deepEqual(await indexer.retry(), { queued: 1 });
  assert.equal((await store.evidence([event.id]))[0].indexingStatus, 'pending');
  failing = false; await indexer.tick();
  assert.equal((await store.evidence([event.id]))[0].indexingStatus, 'indexed');
  assert.equal((await store.evidence([event.id]))[0].ocrText, event.ocrText);
  assert.deepEqual(calls[1].body, calls[0].body);
  assert.equal((await store.db.get('SELECT index_error FROM items WHERE id=$1', [event.id]) as { index_error: null }).index_error, null);
});

test('malformed provider vectors fail closed instead of storing unusable embeddings', async t => {
  const { store, indexer } = await fixture(t, () => ({ body: { data: [{ embedding: [1, 'not-a-number'] }] } }));
  const event = capture('Generated malformed-vector evidence.'); await store.ingest(event); await indexer.tick();
  const row = await store.db.get('SELECT index_status,embedding,index_error FROM items WHERE id=$1', [event.id]) as { index_status: string; embedding: null; index_error: string };
  assert.equal(row.index_status, 'failed'); assert.equal(row.embedding, null); assert.match(row.index_error, /embedding_invalid/);
});

test('oversized provider JSON is bounded even when its embedding is valid, and retry can recover',async t=>{
  let oversized=true;
  const {store,indexer,calls}=await fixture(t,()=>({body:{data:[{embedding:[1,0]}],...(oversized?{padding:'x'.repeat(2*1024*1024)}:{})}}));
  const event=capture('Generated bounded-provider-response test');await store.ingest(event);await indexer.tick();
  assert.equal((await store.evidence([event.id]))[0].indexingStatus,'failed');assert.equal(calls.length,1);
  const row=await store.db.get('SELECT embedding,index_error FROM items WHERE id=$1', [event.id]) as {embedding:null;index_error:string};
  assert.equal(row.embedding,null);assert.match(row.index_error,/embedding_invalid/);
  oversized=false;await indexer.retry();await indexer.tick();assert.equal((await store.evidence([event.id]))[0].indexingStatus,'indexed');
});

test('close aborts an in-flight embedding, waits for the worker, and allows the database to close without later writes', { timeout: 5000 }, async t => {
  const started = deferred(), release = deferred(), disconnected = deferred();
  const { store, indexer, calls, closeStore } = await fixture(t, async (_call, response) => {
    response.once('close', () => disconnected.resolve());
    started.resolve(); await release.promise;
    return { body: { data: [{ embedding: [1, 0] }] } };
  });
  t.after(() => release.resolve());
  const event = capture('Generated slow-provider evidence.'); await store.ingest(event);
  const writes: string[] = [];
  const originalIndexed = store.indexed.bind(store), originalFailed = store.indexFailed.bind(store);
  t.mock.method(store, 'indexed', async (...args: Parameters<Store['indexed']>) => { writes.push('indexed'); return await originalIndexed(...args); });
  t.mock.method(store, 'indexFailed', async (...args: Parameters<Store['indexFailed']>) => { writes.push('failed'); return await originalFailed(...args); });
  const running = indexer.tick();
  assert.equal(indexer.tick(), running, 'concurrent timer ticks share the tracked worker');
  await started.promise;
  await indexer.close();
  await running;
  assert.equal((await store.evidence([event.id]))[0].indexingStatus, 'pending', 'shutdown does not turn an interrupted job into permanent failure');
  assert.deepEqual(writes, []);
  await closeStore();
  release.resolve(); await disconnected.promise;
  await indexer.tick();
  assert.equal(calls.length, 1, 'a closed indexer never starts another provider request');
  assert.deepEqual(writes, [], 'no completion writes occur after closing the database');
});

test('an unconfigured indexer keeps lexical queries available without contacting the provider', async t => {
  const { store, config, calls } = await fixture(t, () => ({ body: { data: [{ embedding: [1] }] } }));
  const event = capture('Generated offline lexical evidence.'); await store.ingest(event);
  const indexer = new Indexer(store, { ...config, model: '' });
  t.after(() => indexer.close());
  assert.equal(indexer.configured, false); await indexer.tick();
  const found = await indexer.search({ query: 'offline' });
  assert.deepEqual(found.map(record => record.id), [event.id]); assert.equal(calls.length, 0);
});

test('embedding outage returns scoped lexical evidence and explicit degradation',async t=>{
 const {store,indexer}=await fixture(t,()=>({status:503,body:{error:'generated outage'}}));
 const item=capture('Offline fallback needle');await store.ingest(item);
 const found=await indexer.search({query:'needle',deviceId:item.deviceId});
 assert.equal(found[0].id,item.id);assert.equal(found.retrieval.degraded,true);assert.equal(found.retrieval.reason,'embedding_unavailable');
 const empty=await indexer.search({query:'absent-generated-term'});assert.equal(empty.length,0);assert.equal(empty.retrieval.degraded,true);
});

test('rank fusion admits ordinary records alongside abundant file matches',async t=>{
 const {store,config}=await fixture(t,()=>({body:{data:[{embedding:[1,0]}]}}));
 const note=capture('fusion needle',{id:'11111111-1111-4111-8111-111111111111'});await store.ingest(note);
 const sources=new SourceStore(store),files=new FileStore(store,sources);
 t.after(()=>files.close());
 await sources.register({id:'generated-files',name:'Generated files',kind:'local-files',deviceId:'fixture-device',platform:'import',retention:'archive'});
 const chunks=new Set<string>();
 for(let i=0;i<20;i++){
   const bytes=Buffer.from('Generated original '+i),key='file-'+i;
   const upload=await files.begin({sourceId:'generated-files',item:{externalId:key,revision:'v1',observedAt:'2026-09-20T00:00:00Z',title:key,kind:'file',layer:'original',text:'',mimeType:'text/plain'},sizeBytes:bytes.length,sha256:sha256(bytes)},()=>{});
   await files.part(upload.uploadId,0,bytes,()=>{});
   const parent=await files.commit(upload.uploadId,()=>{}),chunk=randomUUID();
   await seedFileChunk(store.db,parent.id,randomUUID(),chunk,'fusion needle '+i,'text');
   chunks.add(chunk);
 }
 assert.equal((await files.search({query:'needle',limit:30})).length,20);
 const indexer=new Indexer(store,{...config,model:''},undefined,files);t.after(()=>indexer.close());
 const result=await indexer.search({query:'needle',limit:3});
 assert.ok(result.some(r=>r.id===note.id));assert.ok(result.some(r=>chunks.has(r.id)));assert.equal(new Set(result.map(r=>r.id)).size,3);
});
