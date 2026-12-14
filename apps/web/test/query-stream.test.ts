import test from 'node:test';
import assert from 'node:assert/strict';
import React, {act} from 'react';
import {createRoot} from 'react-dom/client';
import {JSDOM} from 'jsdom';
import type {Api} from '../src/api.js';
import {ChatMessage} from '../src/plugins/ask/ChatMessage.js';
import {createSseEventParser, openQueryRunStream, type QueryRunStreamEvent} from '../src/plugins/ask/query-stream.js';

test('createSseEventParser and openQueryRunStream parse chunked SSE events including snapshot, reset, deltas, and done', async () => {
  const parsed: QueryRunStreamEvent[] = [];
  const parser = createSseEventParser(event => parsed.push(event));
  parser.feed(': keepalive\n\nevent: snapshot\ndata: {"type":"snapshot","status":"running","text":"Old","events":[]}\n\n');
  parser.feed('event: reset\ndata: {"type":"reset"}\n\nevent: delta\ndata: {"type":"del');
  parser.feed('ta","delta":"Hello "}\n\nevent: delta\ndata: {"type":"delta","delta":"**Mote**"}\n\n');
  parser.end();

  assert.equal(parsed.length, 4);
  assert.equal(parsed[0]!.type, 'snapshot');
  assert.equal(parsed[1]!.type, 'reset');
  assert.deepEqual(parsed[2], {type: 'delta', delta: 'Hello '});
  assert.deepEqual(parsed[3], {type: 'delta', delta: '**Mote**'});

  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode('event: delta\ndata: {"type":"delta","delta":"Part 1 "}\n\n'));
      controller.enqueue(encoder.encode('event: delta\ndata: {"type":"delta","delta":"Part 2"}\n\n'));
      controller.enqueue(encoder.encode('event: done\ndata: {"type":"done","run":{"id":"run-1","status":"completed","createdAt":"2026-09-15T00:00:00Z","updatedAt":"2026-09-15T00:00:01Z","events":[]}}\n\n'));
      controller.close();
    },
  });

  const api = {
    raw: async (path: string) => {
      assert.equal(path, '/api/query-runs/run-1/stream');
      return new Response(stream, {status: 200, headers: {'content-type': 'text/event-stream'}});
    },
  } as unknown as Api;

  let text = '';
  let doneStatus = '';
  await openQueryRunStream(api, 'run-1', {
    onDelta: delta => { text += delta; },
    onDone: run => { doneStatus = run.status; },
  }, new AbortController().signal);

  assert.equal(text, 'Part 1 Part 2');
  assert.equal(doneStatus, 'completed');
});

test('ChatMessage renders live streamed Markdown alongside progress controls while running', async t => {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {url: 'http://localhost/#/chat'});
  const backups = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    backups.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {value, configurable: true, writable: true});
  }
  const root = createRoot(dom.window.document.querySelector('#root')!);
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, descriptor] of backups) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  });

  const api = {
    request: async () => ({id: 'query:run-1', status: 'running'}),
  } as unknown as Api;

  const turn = {
    id: 'turn-1',
    seq: 1,
    version: 1,
    question: 'What is new?',
    status: 'running' as const,
    runId: 'run-1',
    createdAt: '2026-09-15T00:00:00Z',
    scope: {kind: 'all' as const},
  };

  await act(async () => {
    root.render(React.createElement(ChatMessage, {
      api,
      conversationId: 'conv-1',
      turn,
      pending: [turn],
      turns: [turn],
      highlighted: false,
      cancelling: false,
      canRetry: false,
      streamText: 'Streaming **live** response...',
      onCancel: () => {},
      onRetry: () => {},
      onOpen: () => {},
      openReference: () => {},
      renderAnswer: answer => React.createElement('p', {'data-testid': 'live-answer'}, answer.answer),
    }));
  });

  const live = dom.window.document.querySelector('[data-testid="live-answer"]');
  assert.equal(live?.textContent, 'Streaming **live** response...');
  assert.ok(dom.window.document.querySelector('.chat-streaming[data-streaming="true"]'));
});
