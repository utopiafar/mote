import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { configureLocale } from '@mote/shared/i18n';
import type { Api } from '../src/api.js';
import { OperationFeed } from '../src/plugins/work/operation-feed.js';
import { AssistantTaskResults } from '../src/plugins/ask/AssistantTaskResults.js';
import { useAssistantRead } from '../src/plugins/assistant/common.js';
import { ViewActivityContext } from '../src/view-activity.js';

configureLocale(() => 'zh-CN');

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

function setupDom(t: import('node:test').TestContext) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'http://localhost/#/ask',
    pretendToBeVisual: true,
  });
  let hidden = false;
  Object.defineProperty(dom.window.document, 'hidden', { get: () => hidden, configurable: true });
  const prior = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    prior.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  const root = createRoot(dom.window.document.getElementById('root')!);
  t.after(async () => {
    await act(async () => root.unmount());
    dom.window.close();
    for (const [key, value] of prior) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
  });
  const setHidden = async (next: boolean) => {
    hidden = next;
    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.Event('visibilitychange'));
      await turn();
    });
  };
  return { dom, root, setHidden };
}

test('OperationFeed aborts in-flight poll and emits zero wakeups while tab is hidden, then resumes cleanly when visible', async t => {
  const { setHidden } = setupDom(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());

  let pollCount = 0;
  let lastSignal: AbortSignal | undefined;
  let holdSecond = false;
  const api = {
    request: async (_path: string, init?: RequestInit) => {
      pollCount++;
      lastSignal = init?.signal ?? undefined;
      if (holdSecond && pollCount === 2) {
        return new Promise(() => {});
      }
      return { ids: [], cursor: pollCount, hasMore: false, reset: false };
    },
  } as unknown as Api;

  const feed = new OperationFeed(api, 1500);
  let notifications = 0;
  const unsubscribe = feed.subscribe(() => {
    notifications++;
  });
  t.after(() => unsubscribe());

  await turn();
  assert.equal(pollCount, 1);
  assert.equal(notifications, 1);

  // Trigger second poll and hold it in flight, then hide the tab.
  holdSecond = true;
  t.mock.timers.tick(1500);
  await turn();
  assert.equal(pollCount, 2);
  assert.equal(lastSignal?.aborted, false);

  await setHidden(true);
  assert.equal(lastSignal?.aborted, true, 'hiding tab must abort in-flight operation feed poll');
  const notificationsAtHide = notifications;

  // Advance 60s while hidden: zero additional polls AND zero listener notifications.
  holdSecond = false;
  for (let i = 0; i < 40; i++) {
    t.mock.timers.tick(1500);
    await turn();
  }
  assert.equal(pollCount, 2, 'hidden tab must issue zero OperationFeed polls');
  assert.equal(notifications, notificationsAtHide, 'hidden tab must trigger zero subscriber wakeups');

  // Return to visible: resumes polling at its normal 1500ms cadence.
  await setHidden(false);
  t.mock.timers.tick(1500);
  await turn();
  assert.equal(pollCount, 3, 'visible tab resumes OperationFeed cleanly');
});

test('AssistantTaskResults backs off settled polling to 15s and pauses when hidden or view-inactive', async t => {
  const { root, setHidden } = setupDom(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());

  let state: 'running' | 'completed' = 'running';
  let reads = 0;
  const api = {
    request: async () => {
      reads++;
      return { items: [{ task: { id: 't1', state, revision: 1 } }] };
    },
  } as unknown as Api;

  const renderWithActive = (active: boolean) =>
    act(async () => {
      root.render(
        React.createElement(
          ViewActivityContext.Provider,
          { value: active },
          React.createElement(AssistantTaskResults, {
            api,
            conversationId: 'c1',
            turnId: 'm1',
            scope: { kind: 'all' },
            refresh: 0,
            renderAnswer: () => null,
            onOpen: () => {},
            onFound: () => {},
          }),
        ),
      );
      await turn();
    });

  await renderWithActive(true);
  assert.equal(reads, 1);

  // Active running task polls at 2000ms.
  await act(async () => { t.mock.timers.tick(2000); await turn(); });
  assert.equal(reads, 2);

  // Once settled (completed), polling backs off from 5s to 15s.
  state = 'completed';
  await act(async () => { t.mock.timers.tick(2000); await turn(); });
  assert.equal(reads, 3);

  await act(async () => { t.mock.timers.tick(10_000); await turn(); });
  assert.equal(reads, 3, 'settled task must not poll within 10s');

  await act(async () => { t.mock.timers.tick(5_000); await turn(); });
  assert.equal(reads, 4, 'settled task polls at 15s');

  // Hiding tab pauses periodic reads completely, and becoming visible re-reads immediately.
  await setHidden(true);
  await act(async () => { t.mock.timers.tick(60_000); await turn(); });
  assert.equal(reads, 4, 'hidden tab must not poll AssistantTaskResults');

  await setHidden(false);
  assert.equal(reads, 5, 'returning to visible refreshes AssistantTaskResults once');

  // Marking the view inactive stops polling completely.
  await renderWithActive(false);
  await act(async () => { t.mock.timers.tick(60_000); await turn(); });
  assert.equal(reads, 5, 'inactive view must not poll AssistantTaskResults');
});

test('useAssistantRead calms idle polling to 15s (with revision) / 10s (without) and refreshes immediately on revision change', async t => {
  const { root } = setupDom(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());

  const counts = new Map<string, number>();
  const api = {
    request: async (path: string) => {
      counts.set(path, (counts.get(path) ?? 0) + 1);
      return { ok: true };
    },
  } as unknown as Api;

  function Harness({ revision }: { revision?: string }) {
    useAssistantRead(api, '/api/assistant/revisioned', revision);
    useAssistantRead(api, '/api/assistant/unrevisioned');
    return null;
  }

  await act(async () => {
    root.render(React.createElement(Harness, { revision: 'rev-1' }));
    await turn();
  });
  assert.equal(counts.get('/api/assistant/revisioned'), 1);
  assert.equal(counts.get('/api/assistant/unrevisioned'), 1);

  // Neither resource should fire at the old 3000ms cadence (check after 9000ms).
  await act(async () => { t.mock.timers.tick(9_000); await turn(); });
  assert.equal(counts.get('/api/assistant/revisioned'), 1, 'revisioned assistant read must not poll at 3s');
  assert.equal(counts.get('/api/assistant/unrevisioned'), 1, 'unrevisioned assistant read must not poll at 3s');

  // At 10_000ms total, unrevisioned refreshes; revisioned waits until 15_000ms.
  await act(async () => { t.mock.timers.tick(1_000); await turn(); });
  assert.equal(counts.get('/api/assistant/unrevisioned'), 2);
  assert.equal(counts.get('/api/assistant/revisioned'), 1);

  await act(async () => { t.mock.timers.tick(5_000); await turn(); });
  assert.equal(counts.get('/api/assistant/revisioned'), 2);

  // Updating revision triggers an immediate refresh without waiting for the 15s timer.
  await act(async () => {
    root.render(React.createElement(Harness, { revision: 'rev-2' }));
    await turn();
  });
  assert.equal(counts.get('/api/assistant/revisioned'), 3);
});
