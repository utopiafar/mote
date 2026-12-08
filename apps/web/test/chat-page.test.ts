import assert from 'node:assert/strict';
import test from 'node:test';
import React, {act} from 'react';
import {pageHash} from '@mote/shared';
import {ApiError} from '../src/api';
import {resources} from '../src/resource-cache';
import {at, chatDom, chatId, chatPath, generatedApi, turnId} from './fixtures/chat-dom';

test('CH1-07 opens the current main conversation and leaves an empty thread above the composer', async t => {
  const other = '10000000-0000-4000-8000-000000000003';
  const f = await chatDom(t, pageHash('chat', {conversation: other, turn: turnId}));
  const requests: string[] = [];
  const api = generatedApi(path => {
    requests.push(path);
    if (path.endsWith('/main')) return {id: chatId};
    if (path === chatPath() + '/assistant-tasks') return {items: []};
    assert.equal(path, chatPath());
    return {id: chatId, scope: {}, revision: 1, turns: []};
  });
  await f.render(api);
  assert.deepEqual(requests, ['/api/conversations/main', chatPath(), chatPath() + '/assistant-tasks']);
  assert.equal(f.d.querySelector('.conversation-history, .new-conversation-button, .conversation-turn'), null);
  assert.equal(f.d.querySelector('.chat-thread')?.children.length, 0);
  assert.ok(f.d.querySelector('form.ask-form textarea'));
});

test('CH1-05 searches older pages of the main conversation and selects, scrolls and focuses the matching turn', async t => {
  const f = await chatDom(t);
  const original = '10000000-0000-4000-8000-000000000003';
  const stale = '10000000-0000-4000-8000-000000000005';
  const withdrawn = '10000000-0000-4000-8000-000000000004';
  const query = '冷杉';
  const requests: string[] = [];
  const base = {id: chatId, scope: {}, revision: 3};
  const api = generatedApi(path => {
    requests.push(path);
    if (path.endsWith('/main')) return {id: chatId};
    if (path === chatPath()) return {...base, nextCursor: '20', turns: [
      {id: turnId, status: 'completed', question: '生成的近期消息', createdAt: at},
    ]};
    if (path === chatPath() + '?cursor=20') return {...base, nextCursor: null, turns: [
      {id: original, status: 'completed', question: '三周前的冷杉步道记录', createdAt: '2026-10-30T01:00:00.000Z'},
      {id: stale, status: 'completed', question: '旧版本问答', createdAt: '2026-10-29T01:00:00.000Z', evidenceStale: true,
        result: {answer: '保留的冷杉历史回答', citations: [], trace: [], runId: 'stale-turn'}},
      {id: withdrawn, status: 'completed', question: '另一条生成消息', createdAt: at, evidenceDeleted: true,
        result: {answer: '已清除的冷杉内容', citations: [], trace: [], runId: 'withdrawn'}},
    ]};
    assert.fail('Unexpected fixture read ' + path);
  });
  await f.render(api);
  await f.click('.chat-search-toggle');
  await f.field('.chat-search-form input', query);
  await f.click('.chat-search-form button');
  assert.equal(requests.filter(path => path.includes('cursor=')).length, 1);
  assert.equal(f.d.querySelectorAll('.chat-search-hits button').length, 2);
  const originalHit = [...f.d.querySelectorAll<HTMLButtonElement>('.chat-search-hits button')].find(item => item.textContent?.includes('三周前的冷杉步道记录'))!;
  await act(async () => originalHit.click());
  const target = f.element('#conversation-turn-' + original);
  assert.equal(target.getAttribute('data-source-turn'), 'true');
  assert.equal(f.d.activeElement, target);
  assert.ok(f.scrolls.includes(target.id));
  assert.equal(f.d.querySelector('#conversation-turn-' + stale + ' [data-message-kind="stale"]')?.getAttribute('role'), 'status');
  assert.match(f.d.body.textContent!, /保留的冷杉历史回答/);
  assert.equal(f.d.querySelector('#conversation-turn-' + withdrawn + ' [data-message-kind="stale"]')?.getAttribute('role'), 'status');
  assert.doesNotMatch(f.d.body.textContent!, /已清除的冷杉内容/);
});

test('CH1-05 a newer history revision withholds old search text and the cached head during revalidation', async t => {
  const f = await chatDom(t);
  let checked = false;
  let release!: () => void;
  const confirmed = new Promise<void>(resolve => {release = resolve;});
  const original = {id: turnId, status: 'completed', question: '生成的历史问题', createdAt: at,
    result: {answer: 'Generated withdrawn answer', citations: [], trace: [], runId: 'withdrawn'}};
  const api = generatedApi(async path => {
    if (path.endsWith('/main')) return {id: chatId};
    if (path.includes('cursor=')) {
      checked = true;
      return {id: chatId, scope: {}, revision: 2, turns: [original]};
    }
    if (checked) await confirmed;
    return {id: chatId, scope: {}, revision: checked ? 2 : 1, nextCursor: checked ? null : '5',
      turns: [checked ? {...original, evidenceDeleted: true} : original]};
  });
  await f.render(api);
  assert.ok(f.d.querySelector('.chat-answer'));
  await f.click('.chat-search-toggle');
  await f.field('.chat-search-form input', 'withdrawn');
  await f.click('.chat-search-form button');
  assert.equal(f.d.querySelector('.chat-search-hits'), null);
  assert.equal(f.d.querySelector('.chat-answer'), null);
  await act(async () => release());
  assert.ok(f.d.querySelector('[data-message-kind="stale"]'));
});

test('CH1-11 shows a retry on an offline main read and recovers the same page', async t => {
  const f = await chatDom(t);
  let offline = true;
  const reads: string[] = [];
  const api = generatedApi(path => {
    reads.push(path);
    if (offline) throw new TypeError('Generated offline');
    if (path.endsWith('/main')) return {id: chatId};
    if (path === chatPath() + '/assistant-tasks') return {items: []};
    return {id: chatId, scope: {}, revision: 1,
      turns: [{id: turnId, status: 'completed', question: 'Generated persisted message', createdAt: at}]};
  });
  await f.render(api);
  assert.equal(f.d.querySelector('.chat-error')?.getAttribute('role'), 'alert');
  assert.match(f.d.querySelector('.chat-error')!.textContent!, /没连上/);
  assert.equal(f.element<HTMLButtonElement>('.send-button').disabled, true);
  offline = false;
  await f.click('.chat-error button');
  assert.deepEqual(reads, ['/api/conversations/main', '/api/conversations/main', chatPath(), chatPath() + '/assistant-tasks']);
  assert.ok(f.d.querySelector('.conversation-turn[data-state="completed"]'));
  assert.equal(f.d.querySelector('.chat-error'), null);
});

test('CH1-11 a lost admission retries the same message and keeps a later draft', async t => {
  const f = await chatDom(t);
  const attempts: string[] = [];
  let online = false;
  const api = generatedApi((path, init) => {
    if (path.endsWith('/main')) return {id: chatId};
    if (path === chatPath()) return {id: chatId, scope: {}, revision: 1, turns: []};
    assert.equal(path, '/api/conversations/messages');
    attempts.push(String(init.body));
    if (!online) throw new TypeError('Generated lost acknowledgement');
    const input = JSON.parse(String(init.body));
    return {...input, id: turnId, seq: 1, createdAt: at, status: 'accepted'};
  });
  await f.render(api);
  await f.field('.chat-compose-form textarea', 'Generated message with a lost acknowledgement');
  await f.submit();
  assert.equal(attempts.length, 2);
  assert.equal(f.d.querySelector('.chat-error')?.getAttribute('role'), 'alert');
  await f.field('.chat-compose-form textarea', 'Generated later unsent draft');
  online = true;
  await f.click('.chat-error button');
  assert.deepEqual(attempts, [attempts[0], attempts[0], attempts[0]]);
  assert.equal(f.element<HTMLTextAreaElement>('.chat-compose-form textarea').value, 'Generated later unsent draft');
  assert.equal(f.d.querySelector('.chat-error'), null);
});

test('an unavailable main conversation withdraws old messages and can refresh the main identity', async t => {
  const f = await chatDom(t);
  let revoked = false;
  const newId = '10000000-0000-4000-8000-000000000005';
  const api = generatedApi(path => {
    if (path.endsWith('/main')) return {id: revoked ? newId : chatId};
    if (path === chatPath(newId)) return {id: newId, scope: {}, revision: 1, turns: []};
    if (revoked) throw new ApiError('Generated missing conversation', 404);
    return {id: chatId, scope: {}, revision: 1, turns: [{id: turnId, status: 'running', question: 'Generated revoked message', createdAt: at}]};
  });
  await f.render(api);
  assert.ok(f.d.querySelector('.chat-message'));
  revoked = true;
  await act(async () => resources(api).invalidate(path => path === chatPath()));
  assert.equal(f.d.querySelector('.chat-message'), null);
  await f.click('.chat-error button');
  assert.equal(f.d.querySelector('.chat-message, .chat-error'), null);
});

test('chat assistant-tasks polls slowly while idle and accelerates while a task is running', async t => {
  const f = await chatDom(t);
  t.mock.timers.enable({apis: ['setTimeout', 'setInterval']});
  let taskState: 'idle' | 'running' | 'completed' = 'idle';
  let taskReads = 0;
  const taskId = '10000000-0000-4000-8000-000000000009';
  const api = generatedApi(path => {
    if (path.endsWith('/main')) return {id: chatId};
    if (path === chatPath()) return {id: chatId, scope: {}, revision: 1, turns: []};
    if (path === chatPath() + '/assistant-tasks') {
      taskReads++;
      if (taskState === 'idle') return {items: []};
      return {items: [{task: {id: taskId, state: taskState, goal: 'Generated active task', scope: {kind: 'all'}}, actions: []}]};
    }
    throw new Error('Unexpected read ' + path);
  });
  await f.render(api);
  assert.equal(taskReads, 1);

  // While idle, 3s and 10s ticks must not trigger another read; 30s does.
  await act(async () => { t.mock.timers.tick(10_000); });
  assert.equal(taskReads, 1, 'idle chat must not poll assistant-tasks at 3s');
  taskState = 'running';
  await act(async () => { t.mock.timers.tick(20_000); await Promise.resolve(); });
  assert.equal(taskReads, 2, 'idle chat polls at 30s');

  // With a running task, polling accelerates to 3s.
  taskState = 'completed';
  await act(async () => { t.mock.timers.tick(3000); await Promise.resolve(); });
  assert.equal(taskReads, 3, 'running task must poll at 3s');

  // Once completed, polling slows back down to 30s.
  await act(async () => { t.mock.timers.tick(10_000); await Promise.resolve(); });
  assert.equal(taskReads, 3, 'completed task returns to 30s idle polling');
});

test('chat retry refreshes main when a background main read fails with cached data retained', async t => {
  const f = await chatDom(t);
  let failMain = false;
  const reads: string[] = [];
  const api = generatedApi(path => {
    reads.push(path);
    if (path.endsWith('/main')) {
      if (failMain) throw new ApiError('Generated gateway 502', 502);
      return {id: chatId};
    }
    if (path === chatPath() + '/assistant-tasks') return {items: []};
    return {id: chatId, scope: {}, revision: 1,
      turns: [{id: turnId, status: 'completed', question: 'Generated message', createdAt: at}]};
  });
  await f.render(api);
  assert.equal(f.d.querySelector('.chat-error'), null);
  assert.ok(f.d.querySelector('.chat-message'));

  failMain = true;
  await act(async () => resources(api).get('/api/conversations/main').refresh());
  assert.match(f.element('.chat-error').textContent!, /读取失败/);
  assert.ok(f.d.querySelector('.chat-message'), 'non-revoked main failure keeps existing thread visible');

  failMain = false;
  reads.length = 0;
  await f.click('.chat-error button');
  assert.ok(reads.includes('/api/conversations/main'), 'retry must refresh errored main even when main.data is retained');
  assert.ok(reads.includes(chatPath()));
  assert.equal(f.d.querySelector('.chat-error'), null);
});

test('chat retry immediately refreshes OperationFeed when feedError triggered the error banner', async t => {
  const f = await chatDom(t);
  t.mock.timers.enable({apis: ['setTimeout']});
  let failFeed = true;
  let feedCalls = 0;
  const api = {request: async (path: string) => {
    if (path.startsWith('/api/operations/changes?')) {
      feedCalls++;
      if (failFeed) throw new ApiError('Generated feed 502', 502);
      return {cursor: 2, ids: [], hasMore: false, reset: false};
    }
    if (path.endsWith('/main')) return {id: chatId};
    if (path === chatPath() + '/assistant-tasks') return {items: []};
    return {id: chatId, scope: {}, revision: 1, turns: [{id: turnId, status: 'completed', question: 'Generated', createdAt: at}]};
  }} as unknown as import('../src/api').Api;
  await f.render(api);
  assert.equal(feedCalls, 1);
  assert.match(f.element('.chat-error').textContent!, /读取失败/);

  // Without advancing the 3s backoff timer, clicking Retry must immediately repoll OperationFeed.
  failFeed = false;
  await f.click('.chat-error button');
  assert.equal(feedCalls, 2);
  assert.equal(f.d.querySelector('.chat-error'), null);
});

test('chat invalidation recovers when conditional detail refresh returns 304', async t => {
  const f = await chatDom(t);
  let detailCalls = 0;
  const page = {id: chatId, scope: {}, revision: 1, nextCursor: '5',
    turns: [{id: turnId, status: 'completed', question: 'Generated history', createdAt: at,
      result: {answer: 'Generated answer', citations: [], trace: [], runId: 'r1'}}]};
  const api = {
    request: async (path: string) => {
      if (path.startsWith('/api/operations/changes?')) return {cursor: 1, ids: [], hasMore: false, reset: false};
      if (path.endsWith('/main')) return {id: chatId};
      if (path === chatPath() + '/assistant-tasks') return {items: []};
      if (path.includes('cursor=')) return {...page, revision: 2};
      return page;
    },
    requestConditional: async (path: string) => {
      if (path.endsWith('/main')) return {status: 200 as const, data: {id: chatId}, etag: 'W/"m1"'};
      if (path === chatPath() + '/assistant-tasks') return {status: 200 as const, data: {items: []}, etag: 'W/"t1"'};
      if (path === chatPath()) {
        detailCalls++;
        if (detailCalls === 1) return {status: 200 as const, data: page, etag: 'W/"d1"'};
        return {status: 304 as const, etag: 'W/"d1"'};
      }
      throw new Error('Unexpected conditional path ' + path);
    },
  } as unknown as import('../src/api').Api;
  await f.render(api);
  assert.ok(f.d.querySelector('.chat-answer'));
  await f.click('.chat-search-toggle');
  await f.field('.chat-search-form input', 'Generated');
  await f.click('.chat-search-form button');
  assert.equal(detailCalls, 2);
  assert.ok(f.d.querySelector('.chat-answer'), '304 revalidation must not leave head permanently revoked');
});

test('chat invalidation after an intervening 304 still withdraws old thread during revalidation and recovers on 304', async t => {
  const f = await chatDom(t);
  let detailCalls = 0;
  let resolveOlder!: (value: unknown) => void;
  let resolveRevalidate!: (value: {status: 304; etag: string}) => void;
  const page = {id: chatId, scope: {}, revision: 1, nextCursor: '5',
    turns: [{id: turnId, status: 'completed', question: 'Generated history', createdAt: at,
      result: {answer: 'Generated answer', citations: [], trace: [], runId: 'r1'}}]};
  const api = {
    request: async (path: string) => {
      if (path.startsWith('/api/operations/changes?')) return {cursor: 1, ids: [], hasMore: false, reset: false};
      if (path.endsWith('/main')) return {id: chatId};
      if (path === chatPath() + '/assistant-tasks') return {items: []};
      if (path.includes('cursor=')) return new Promise(resolve => { resolveOlder = resolve; });
      return page;
    },
    requestConditional: async (path: string) => {
      if (path.endsWith('/main')) return {status: 200 as const, data: {id: chatId}, etag: 'W/"m1"'};
      if (path === chatPath() + '/assistant-tasks') return {status: 200 as const, data: {items: []}, etag: 'W/"t1"'};
      if (path === chatPath()) {
        detailCalls++;
        if (detailCalls === 1) return {status: 200 as const, data: page, etag: 'W/"d1"'};
        if (detailCalls === 2) return {status: 304 as const, etag: 'W/"d1"'};
        return new Promise(resolve => { resolveRevalidate = resolve; });
      }
      throw new Error('Unexpected conditional path ' + path);
    },
  } as unknown as import('../src/api').Api;
  await f.render(api);
  assert.ok(f.d.querySelector('.chat-answer'));

  // Start loadOlder at settled = 1, then advance detail via background 304 to settled = 2.
  await f.click('.chat-older');
  await act(async () => { resources(api).get(chatPath()).refresh(); await Promise.resolve(); });
  assert.equal(detailCalls, 2);
  assert.ok(f.d.querySelector('.chat-answer'));

  // Now loadOlder detects revision change and calls invalidate(head).
  await act(async () => { resolveOlder({...page, revision: 2}); await Promise.resolve(); });
  assert.equal(detailCalls, 3);
  assert.equal(f.d.querySelector('.chat-answer'), null, 'old thread must be withdrawn during revalidation even after an intervening 304');

  // Revalidation settles with 304 and restores the thread.
  await act(async () => { resolveRevalidate({status: 304, etag: 'W/"d1"'}); await Promise.resolve(); });
  assert.ok(f.d.querySelector('.chat-answer'), 'thread recovers once revalidation settles with 304');
});
