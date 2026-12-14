import test from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {parseAnswer} from '@mote/agent';
import {buildApp} from '../src/app.js';
import type {ConfigurationPlatformOptions} from '../src/config.js';

const token = 'generated-stream-owner-token';
const headers = {authorization: `Bearer ${token}`};
const config = (dataDir: string): ConfigurationPlatformOptions => ({
  path: join(dataDir, 'mote.yaml'),
  privateCredential: {token, tokenPath: 'fixture'},
  initialDocument: {
    version: 1,
    revision: 0,
    storage: {dataDir, maxExportBytes: 1_000_000},
    server: {host: '127.0.0.1', port: 0, allowedOrigins: []},
    execution: {insightIntervalHours: 0},
    models: {
      deployment: {model: 'generated-fixture', apiKey: '', allowUnauthenticatedLocal: false, protocol: 'deepseek', reasoningEffort: 'high'},
      embedding: {model: '', baseUrl: '', apiKey: ''},
    },
  },
});

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => { resolve = r; });
  return {promise, resolve};
}

test('GET /api/query-runs/:id/stream delivers live SSE snapshot, reset, deltas, and done, and returns 404 for unknown runs', async t => {
  const dataDir = mkdtempSync(join(tmpdir(), 'mote-query-stream-'));
  const gate1 = deferred();
  const gate2 = deferred();
  const entered = deferred();
  let observedStreamFlag: boolean | undefined;

  const node = await buildApp(config(dataDir), {
    backgroundWorker: false,
    createModelAgent: async () => ({
      configured: true,
      close: async () => {},
      query: async input => {
        observedStreamFlag = input.streamMarkdown;
        entered.resolve();
        input.onTextDelta?.('Interim ');
        await gate1.promise;
        input.onTextReset?.();
        input.onTextDelta?.('## Live ');
        await gate2.promise;
        input.onTextDelta?.('**answer**');
        return {
          ...parseAnswer('## Live **answer**', new Map(), {streamMarkdown: true}),
          trace: [],
          runId: randomUUID(),
          evidenceDependencies: {version: 1 as const, complete: true, ids: []},
        };
      },
    }),
  });
  await node.app.listen({host: '127.0.0.1', port: 0});
  t.after(async () => {
    await node.app.close();
    rmSync(dataDir, {recursive: true, force: true});
  });

  const addr = node.app.server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // Unknown run ID returns JSON 404 cleanly.
  const missing = await fetch(`${baseUrl}/api/query-runs/${randomUUID()}/stream`, {headers});
  assert.equal(missing.status, 404);

  const runId = randomUUID();
  const startRes = await fetch(`${baseUrl}/api/query-runs`, {
    method: 'POST',
    headers: {...headers, 'content-type': 'application/json'},
    body: JSON.stringify({id: runId, input: {question: 'Stream test'}}),
  });
  assert.equal(startRes.status, 202);
  await entered.promise;

  // Connect SSE subscriber 1 while run is in flight after first interim delta.
  const streamRes = await fetch(`${baseUrl}/api/query-runs/${runId}/stream`, {
    headers: {...headers, accept: 'text/event-stream'},
  });
  assert.equal(streamRes.status, 200);
  assert.match(streamRes.headers.get('content-type') ?? '', /text\/event-stream/);
  const reader = streamRes.body!.getReader();
  const decoder = new TextDecoder();
  const events: Array<{type: string; [key: string]: unknown}> = [];
  let buf = '';

  const readUntil = async (predicate: () => boolean) => {
    while (!predicate()) {
      const {done, value} = await reader.read();
      if (done) break;
      buf += decoder.decode(value, {stream: true});
      let sep: number;
      while ((sep = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, sep);
        buf = buf.slice(sep + 2);
        const dataLine = frame.split('\n').find(l => l.startsWith('data:'));
        if (dataLine) events.push(JSON.parse(dataLine.slice(5).trim()));
      }
    }
  };

  // First event must be snapshot carrying the already-buffered interim text.
  await readUntil(() => events.some(e => e.type === 'snapshot'));
  assert.equal(events.find(e => e.type === 'snapshot')?.text, 'Interim ');

  gate1.resolve();
  await readUntil(() => events.some(e => e.type === 'delta' && e.delta === '## Live '));

  // Late subscriber joining mid-stream receives snapshot of current streamed text.
  const lateRes = await fetch(`${baseUrl}/api/query-runs/${runId}/stream`, {
    headers: {...headers, accept: 'text/event-stream'},
  });
  const lateReader = lateRes.body!.getReader();
  let lateBuf = '';
  const lateEvents: Array<{type: string; [key: string]: unknown}> = [];
  while (!lateEvents.some(e => e.type === 'snapshot')) {
    const {done, value} = await lateReader.read();
    if (done) break;
    lateBuf += decoder.decode(value, {stream: true});
    let sep: number;
    while ((sep = lateBuf.indexOf('\n\n')) >= 0) {
      const frame = lateBuf.slice(0, sep);
      lateBuf = lateBuf.slice(sep + 2);
      const dataLine = frame.split('\n').find(l => l.startsWith('data:'));
      if (dataLine) lateEvents.push(JSON.parse(dataLine.slice(5).trim()));
    }
  }
  assert.equal(lateEvents.find(e => e.type === 'snapshot')?.text, '## Live ');

  gate2.resolve();
  await readUntil(() => events.some(e => e.type === 'done'));
  await lateReader.cancel().catch(() => {});

  assert.equal(observedStreamFlag, true, 'interactive chat preparation must enable streamMarkdown');
  assert.ok(events.some(e => e.type === 'reset'));
  assert.ok(events.some(e => e.type === 'delta' && e.delta === '**answer**'));
  const doneEvent = events.find(e => e.type === 'done');
  assert.equal((doneEvent?.run as {status?: string})?.status, 'completed');
});
