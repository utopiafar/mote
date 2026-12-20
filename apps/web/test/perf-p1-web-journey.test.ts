import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { configureLocale } from '@mote/shared/i18n';
import type { NavState } from '@mote/shared';
import type { ClimateDayRecord, ClimateMonthResponse } from '@mote/shared/climate-map';
import type { BrowsingFootprintSummaryResponse } from '@mote/shared/browsing-footprint';
import type { SpendingLedgerSummaryResponse } from '@mote/shared/spending-ledger';
import type { TimeAllocationSummaryResponse } from '@mote/shared/time-allocation';
import type { Api } from '../src/api.js';
import { ResourceCache, changedNavigationRevisions, invalidateNavigationResources, resources } from '../src/resource-cache.js';
import { createMemorySwrCache, isCacheableApiPath } from '../src/offline-cache.js';
import { ClimateMapPage } from '../src/plugins/climate-map/ClimateMapPage.js';
import { ActivityMemoryResults } from '../src/ActivityMemoryResults.js';
import { ConversationOrigin } from '../src/NoteOrigin.js';
import { PluginCenter } from '../src/plugins/plugin-center/PluginCenter.js';
import { OwnerQuestionConversation, OwnerQuestionLinks } from '../src/plugins/memory/OwnerQuestions.js';
import { BrowsingFootprintPage } from '../src/plugins/browsing-footprint/BrowsingFootprintPage.js';
import { SpendingLedgerPage } from '../src/plugins/spending-ledger/SpendingLedgerPage.js';
import { TimeAllocationPage } from '../src/plugins/time-allocation/TimeAllocationPage.js';

configureLocale(() => 'zh-CN');

const flush = () => new Promise<void>(resolve => setImmediate(resolve));
const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

function setupDom(t: import('node:test').TestContext, url = 'http://localhost/#/climate-map') {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url, pretendToBeVisual: true });
  let hidden = false;
  Object.defineProperty(dom.window.document, 'hidden', { get: () => hidden, configurable: true });
  const prior = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    location: dom.window.location,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage,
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
      await flush();
    });
  };
  return { dom, d: dom.window.document, w: dom.window, root, setHidden };
}

function makeClimateDay(date: string, overrides: Partial<ClimateDayRecord> = {}): ClimateDayRecord {
  const day: ClimateDayRecord = {
    date,
    weather: 'blank',
    keyword: '',
    energy: null,
    pressure: null,
    summary: '',
    highlight: null,
    ownerNote: '',
    source: 'empty',
    activityMix: { create: 0, collab: 0, life: 0, chores: 0 },
    activities: [],
    evidence: [],
    evidenceCount: 0,
    analyzedAt: null,
    updatedAt: '',
    analysisState: 'quiet',
    ...overrides,
  };
  if (!overrides.analysisState) {
    day.analysisState = day.weather !== 'blank' ? 'analyzed' : day.evidenceCount > 0 ? 'unscanned' : 'quiet';
  }
  return day;
}

function buildMonthResponse(daysMap: Map<string, ClimateDayRecord>, today = '2026-12-20'): ClimateMonthResponse {
  const list = [...daysMap.values()].map(day => ({
    ...day,
    // Simulate lightweight month endpoint rows that omit full evidence payloads.
    evidence: [],
  }));
  const counts = { flow: 0, bright: 0, calm: 0, steady: 0, tense: 0, drained: 0, blank: 0 };
  for (const d of list) counts[d.weather]++;
  return {
    year: 2026,
    month: 12,
    timeZone: 'Asia/Shanghai',
    today,
    modelConfigured: true,
    days: list,
    summary: {
      recordedDays: list.filter(d => d.weather !== 'blank').length,
      blankDays: list.filter(d => d.weather === 'blank' && d.date <= today).length,
      sunnyDays: list.filter(d => ['flow', 'bright', 'calm'].includes(d.weather)).length,
      stormDays: list.filter(d => d.weather === 'tense').length,
      avgEnergy: 78,
      avgPressure: 42,
      counts,
    },
  };
}

test('ClimateMapPage journey: 0ms optimistic drawer, async evidence, per-day cache hit, exact save/confirm invalidation, and pending state transition', async t => {
  const { d, w, root } = setupDom(t);
  const fullDays = new Map<string, ClimateDayRecord>();
  for (let day = 1; day <= 31; day++) {
    const date = `2026-12-${String(day).padStart(2, '0')}`;
    if (day === 18) {
      fullDays.set(date, makeClimateDay(date, {
        weather: 'steady',
        keyword: '平稳推进',
        energy: 68,
        pressure: 35,
        summary: 'Day 18 steady summary text',
        source: 'inferred',
        analysisState: 'analyzed',
        updatedAt: 'u-18-1',
        evidenceCount: 1,
        evidence: [{ ref: 'capture:18', kind: 'note', label: 'Note 18', time: '09:30', excerpt: 'Day 18 evidence excerpt' }],
      }));
    } else if (day === 19) {
      fullDays.set(date, makeClimateDay(date, {
        weather: 'flow',
        keyword: '破局',
        energy: 88,
        pressure: 45,
        summary: 'Day 19 optimistic summary immediately visible',
        source: 'inferred',
        analysisState: 'analyzed',
        updatedAt: 'u-19-1',
        evidenceCount: 2,
        evidence: [
          { ref: 'capture:19a', kind: 'note', label: 'Note 19A', time: '10:00', excerpt: 'Evidence excerpt alpha' },
          { ref: 'capture:19b', kind: 'note', label: 'Note 19B', time: '15:20', excerpt: 'Evidence excerpt beta' },
        ],
      }));
    } else if (day === 20) {
      fullDays.set(date, makeClimateDay(date, {
        weather: 'blank',
        analysisState: 'pending',
        updatedAt: 'u-20-1',
        evidenceCount: 1,
        evidence: [{ ref: 'capture:20', kind: 'note', label: 'Note 20', time: '11:00', excerpt: 'Pending day note' }],
      }));
    } else {
      fullDays.set(date, makeClimateDay(date, { analysisState: 'quiet', updatedAt: `u-${day}-1` }));
    }
  }

  const dayGetCounts = new Map<string, number>();
  let monthCalls = 0;
  const api = {
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (path.startsWith('/api/climate-map/month')) {
        monthCalls++;
        return buildMonthResponse(fullDays, '2026-12-20');
      }
      if (path.startsWith('/api/climate-map/day/') && path.includes('/confirm') && method === 'POST') {
        const date = path.split('/')[4]!;
        const next: ClimateDayRecord = { ...fullDays.get(date)!, source: 'owner', updatedAt: 'u-19-confirmed' };
        fullDays.set(date, next);
        return next;
      }
      if (path.startsWith('/api/climate-map/day/')) {
        const date = path.split('/')[4]!.split('?')[0]!;
        if (method === 'PUT') {
          const cur = fullDays.get(date)!;
          const next: ClimateDayRecord = {
            ...cur,
            ownerNote: body.ownerNote ?? cur.ownerNote,
            source: 'owner',
            updatedAt: 'u-19-saved',
          };
          fullDays.set(date, next);
          return next;
        }
        dayGetCounts.set(date, (dayGetCounts.get(date) ?? 0) + 1);
        await sleep(250);
        return structuredClone(fullDays.get(date)!);
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  } as unknown as Api;

  await act(async () => {
    root.render(React.createElement(ClimateMapPage, { api, onOpen: () => {}, onPage: () => {} }));
    await flush();
  });
  await act(async () => {
    await sleep(320);
  });
  assert.equal(monthCalls, 1);
  const initialDay20Gets = dayGetCounts.get('2026-12-20') ?? 0;

  // Step 1: Click Day 19 -> drawer renders summary IMMEDIATELY (< 50ms, well below 250ms API delay).
  const day19Btn = d.querySelector<HTMLButtonElement>('[data-climate-day="2026-12-19"]')!;
  const clickStart = Date.now();
  await act(async () => {
    day19Btn.click();
    await flush();
  });
  const drawer = d.querySelector<HTMLElement>('.cm-drawer')!;
  const optimisticElapsed = Date.now() - clickStart;
  assert.ok(optimisticElapsed < 100, `drawer must open optimistically before 250ms delay (got ${optimisticElapsed}ms)`);
  assert.match(drawer.textContent!, /澄晴 · 破局/);
  assert.match(drawer.textContent!, /Day 19 optimistic summary immediately visible/);
  assert.ok(drawer.querySelector('[data-climate-evidence-loading="true"]'), 'evidence area shows lightweight loading placeholder while /day/:date is in flight');
  assert.equal(dayGetCounts.get('2026-12-19'), 1);

  // Wait for async 250ms /day/2026-12-19 response to complete and expand evidence.
  await act(async () => {
    await sleep(300);
  });
  assert.equal(drawer.querySelector('[data-climate-evidence-loading="true"]'), null, 'loading indicator clears once day detail arrives');
  await act(async () => {
    drawer.querySelector<HTMLButtonElement>('.cm-ev-btn')!.click();
    await flush();
  });
  assert.match(drawer.textContent!, /Evidence excerpt alpha/);
  assert.match(drawer.textContent!, /Evidence excerpt beta/);

  // Step 2: Click Day 18 -> wait for it -> click Day 19 again -> 0 extra GET /day/2026-12-19!
  const day18Btn = d.querySelector<HTMLButtonElement>('[data-climate-day="2026-12-18"]')!;
  await act(async () => {
    day18Btn.click();
    await flush();
  });
  assert.match(d.querySelector('.cm-drawer')!.textContent!, /Day 18 steady summary text/);
  await act(async () => { await sleep(300); });
  assert.equal(dayGetCounts.get('2026-12-18'), 1);

  await act(async () => {
    day19Btn.click();
    await flush();
  });
  assert.equal(dayGetCounts.get('2026-12-19'), 1, 'returning to Day 19 hits per-day cache with zero extra requests');
  assert.equal(d.querySelector('.cm-drawer [data-climate-evidence-loading="true"]'), null, 'cached Day 19 opens immediately without loading spinner');
  await act(async () => {
    d.querySelector<HTMLButtonElement>('.cm-ev-btn')!.click();
    await flush();
  });
  assert.match(d.querySelector('.cm-drawer')!.textContent!, /Evidence excerpt alpha/);

  // Step 3: Save ownerNote on Day 19 -> exact invalidation & refresh of Day 19 only (Day 18 stays cached).
  const noteInput = d.querySelector<HTMLInputElement>('.cm-drawer .cm-field-row input.cm-input')!;
  const saveBtn = d.querySelector<HTMLButtonElement>('.cm-drawer .cm-field-row button.cm-btn')!;
  const setter = Object.getOwnPropertyDescriptor(w.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(noteInput, 'Updated Day 19 note');
    noteInput.dispatchEvent(new w.Event('input', { bubbles: true }));
    await flush();
  });
  await act(async () => {
    saveBtn.click();
    await sleep(320);
  });
  assert.equal(dayGetCounts.get('2026-12-19'), 2, 'saving Day 19 precisely invalidates and refreshes Day 19');
  assert.equal(dayGetCounts.get('2026-12-18'), 1, 'saving Day 19 never evicts Day 18 cache');

  // Step 4: Verify Day 20 pending -> analyzed transition invalidates Day 20 cache precisely.
  const day20Btn = d.querySelector<HTMLButtonElement>('[data-climate-day="2026-12-20"]')!;
  await act(async () => { day20Btn.click(); await sleep(320); });
  assert.equal(dayGetCounts.get('2026-12-20'), initialDay20Gets, 'Day 20 was already cached from initial today selection');

  fullDays.set('2026-12-20', makeClimateDay('2026-12-20', {
    weather: 'bright',
    keyword: '转晴',
    energy: 82,
    pressure: 30,
    summary: 'Analyzed Day 20 result',
    source: 'inferred',
    analysisState: 'analyzed',
    updatedAt: 'u-20-2',
    evidenceCount: 1,
    evidence: [{ ref: 'capture:20', kind: 'note', label: 'Note 20', time: '11:00', excerpt: 'Fresh analyzed evidence' }],
  }));
  await act(async () => {
    resources(api).invalidate(key => key.startsWith('/api/climate-map/month'));
    await sleep(350);
  });
  assert.equal(dayGetCounts.get('2026-12-20'), initialDay20Gets + 1, 'pending -> analyzed transition invalidates and refetches Day 20');
  assert.equal(dayGetCounts.get('2026-12-18'), 1, 'Day 18 remains cached');
});

test('ClimateMapPage pending polling backs off to 8s, pauses while hidden, and resumes on foreground', async t => {
  const { d, root, setHidden } = setupDom(t);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());

  const days = new Map<string, ClimateDayRecord>([
    ['2026-12-19', makeClimateDay('2026-12-19', { weather: 'blank', analysisState: 'pending', evidenceCount: 1 })],
    ['2026-12-20', makeClimateDay('2026-12-20', { weather: 'quiet' as never, analysisState: 'quiet' })],
  ]);
  days.set('2026-12-20', makeClimateDay('2026-12-20', { weather: 'blank', analysisState: 'quiet' }));
  let monthCalls = 0;
  const api = {
    request: async (path: string) => {
      if (path.startsWith('/api/climate-map/month')) {
        monthCalls++;
        return buildMonthResponse(days, '2026-12-20');
      }
      if (path.startsWith('/api/climate-map/day/')) {
        const date = path.split('/')[4]!.split('?')[0]!;
        return days.get(date)!;
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  } as unknown as Api;

  await act(async () => {
    root.render(React.createElement(ClimateMapPage, { api, onOpen: () => {}, onPage: () => {} }));
    await flush();
  });
  assert.equal(monthCalls, 1);

  // Hidden tab suppresses pending polling completely for 60s.
  await setHidden(true);
  await act(async () => { t.mock.timers.tick(60_000); await flush(); });
  assert.equal(monthCalls, 1, 'hidden tab sends zero pending /month polls');

  // Visible tab does one light refresh immediately, then waits 8s (never hammering every 5s).
  await setHidden(false);
  assert.equal(monthCalls, 2, 'returning to visible refreshes pending month once');
  await act(async () => { t.mock.timers.tick(5_000); await flush(); });
  assert.equal(monthCalls, 2, 'no blind 5s poll');
  await act(async () => { t.mock.timers.tick(3_000); await flush(); });
  assert.equal(monthCalls, 3, 'backed-off poll triggers at 8s');
});

test('ActivityMemoryResults eliminates 22x3s request storm while bounding concurrency', async t => {
  const { root } = setupDom(t, 'http://localhost/#/activity?work=memory%3Agen');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());

  const ids = Array.from({ length: 20 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`);
  const reads: string[] = [];
  let inflightMemory = 0;
  let maxInflightMemory = 0;
  const api = {
    request: async (path: string) => {
      reads.push(path);
      if (path.includes('/memory-results')) return { ids, total: ids.length, nextCursor: null };
      if (path.startsWith('/api/memories/')) {
        inflightMemory++;
        maxInflightMemory = Math.max(maxInflightMemory, inflightMemory);
        await Promise.resolve();
        inflightMemory--;
        const id = decodeURIComponent(path.split('/').at(-1)!);
        return { id, title: `Item ${id}`, status: 'published', createdAt: '2026-12-01T00:00:00Z' };
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  } as unknown as Api;

  await act(async () => {
    root.render(React.createElement(ActivityMemoryResults, {
      api,
      workId: 'memory:gen',
      cursors: [undefined],
      onCursors: () => {},
      onOpen: () => {},
      revision: 0,
      onSettled: () => {},
      live: true,
      version: 'v1',
    }));
    await flush();
  });

  const initialReads = reads.length;
  assert.equal(initialReads, 22);
  assert.ok(maxInflightMemory <= 4, `memory reads must be concurrency-bounded (saw ${maxInflightMemory})`);

  // Advance 10s: previously 3 x 22 = 66 extra requests; now 0!
  await act(async () => { t.mock.timers.tick(10_000); await flush(); });
  assert.equal(reads.length, initialReads, 'advancing 10s must not trigger a 22x3s polling storm');

  // At 15s: only 1 lightweight membership check request (no 20x /api/memories/:id fan-out).
  await act(async () => { t.mock.timers.tick(5_000); await flush(); });
  assert.equal(reads.length, initialReads + 1, 'live poll checks membership page first with 1 request');
});

test('ConversationOrigin deduplicates shared turn polls and pauses when hidden', async t => {
  const { root, setHidden } = setupDom(t, 'http://localhost/#/library');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());

  let conversationReads = 0;
  const api = {
    request: async (path: string) => {
      if (path === '/api/conversations/conv-1') {
        conversationReads++;
        return {
          id: 'conv-1',
          revision: 1,
          turns: [{ id: 'turn-1', question: 'Q?', result: { answer: 'A!', citations: [], trace: [], runId: 'r1' } }],
        };
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  } as unknown as Api;

  await act(async () => {
    root.render(React.createElement(
      React.Fragment,
      null,
      React.createElement(ConversationOrigin, { api, conversationId: 'conv-1', turnId: 'turn-1', text: 'Q?\n\nA!', onOpen: () => {} }),
      React.createElement(ConversationOrigin, { api, conversationId: 'conv-1', turnId: 'turn-1', text: 'Q?\n\nA!', onOpen: () => {} }),
    ));
    await flush();
  });
  assert.equal(conversationReads, 1, 'two quotes referencing the same turn share one origin read');

  await act(async () => { t.mock.timers.tick(10_000); await flush(); });
  assert.equal(conversationReads, 1, 'no aggressive 5s dual polling');

  await setHidden(true);
  await act(async () => { t.mock.timers.tick(60_000); await flush(); });
  assert.equal(conversationReads, 1, 'hidden tab pauses shared origin polling');
});

test('PluginCenter and OwnerQuestions stay calm during idle 10s window', async t => {
  const { root } = setupDom(t, 'http://localhost/#/system/plugins');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());

  const counts = new Map<string, number>();
  const bump = (path: string) => counts.set(path, (counts.get(path) ?? 0) + 1);
  const api = {
    request: async (path: string) => {
      bump(path);
      if (path.startsWith('/api/operations/changes?')) return new Promise(() => {});
      if (path === '/api/plugins') return { revision: 1, installation: { supported: false, runtime: 'service', restartRequired: false }, packages: [], instances: [], catalog: [], sourceContributions: [] };
      if (path === '/api/plugin-builds') return [];
      if (path === '/api/memory-spaces/default/binding') return { revision: 1, generation: 1, mode: 'modules', modules: [], activePlan: { id: 'b', name: 'Base', mode: 'modules', modules: [], capabilities: [], available: true, allowedActions: [] }, plans: [], admission: { desired: true, state: 'enabled', generation: 1, queued: 0, running: 0, checkpointed: 0, resultUnknown: 0 }, allowedActions: [] };
      if (path === '/api/model-authorization') return { authorization: { revision: 1, state: 'on' } };
      if (path.startsWith('/api/owner-questions?')) return { items: [], nextCursor: null };
      if (path === '/api/owner-questions/q1') return { id: 'q1', provider: { id: 'p', version: '1' }, operationId: 'op', workId: 'w', title: 'T', prompt: 'P', evidence: [], choices: [], state: 'answered', revision: 1, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z', messages: [] };
      return {};
    },
  } as unknown as Api;

  await act(async () => {
    root.render(React.createElement(
      React.Fragment,
      null,
      React.createElement(PluginCenter, { api, onPage: () => {} }),
      React.createElement(OwnerQuestionLinks, { api, history: true }),
      React.createElement(OwnerQuestionConversation, { api, id: 'q1', onOpen: () => {} }),
    ));
    await flush();
  });

  const baseline = new Map(counts);
  await act(async () => { t.mock.timers.tick(10_000); await flush(); });
  for (const key of ['/api/plugins', '/api/plugin-builds', '/api/memory-spaces/default/binding', '/api/model-authorization', '/api/owner-questions/q1']) {
    assert.equal(counts.get(key), baseline.get(key), `${key} must not poll aggressively when idle`);
  }
});

test('ResourceCache sends IDB ETag on cold start, first nav-state never wipes 7 cache groups, and whitelist covers insight plugins', async () => {
  for (const path of [
    '/api/climate-map/month?year=2026&month=12',
    '/api/climate-map/day/2026-12-19',
    '/api/plugins/browsing-footprint/summary?from=2026-12-01&to=2026-12-07',
    '/api/plugins/spending-ledger/summary?from=2026-12-01&to=2026-12-07',
    '/api/plugins/time-allocation/summary?from=2026-12-01&to=2026-12-07',
    '/api/context-trees',
    '/api/topics',
    '/api/owner-questions',
  ]) {
    assert.equal(isCacheableApiPath(path), true, `expected cacheable path: ${path}`);
  }
  assert.equal(isCacheableApiPath('/api/login'), false);
  assert.equal(isCacheableApiPath('/api/connections'), false);

  // Cold start sends persisted IDB ETag on the very first conditional request and preserves data on 304.
  const store = createMemorySwrCache();
  const cachedPayload = { year: 2026, month: 12, days: ['day-19'] };
  await store.set('owner-1', '/api/climate-map/month?year=2026&month=12', cachedPayload, 'W/"cold-etag-1"');
  const seenEtags: (string | undefined)[] = [];
  const api = {
    request: async () => { throw new Error('expected requestConditional'); },
    requestConditional: async (_path: string, init?: RequestInit & { etag?: string }) => {
      seenEtags.push(init?.etag);
      return { status: 304 as const, etag: 'W/"cold-etag-1"' };
    },
  } as unknown as Api;

  const cache = new ResourceCache(api, { cacheScope: 'owner-1', persistentCache: store });
  const resource = cache.get<typeof cachedPayload>('/api/climate-map/month?year=2026&month=12');
  const off = resource.subscribe(() => {});
  await sleep(20);
  assert.deepEqual(seenEtags, ['W/"cold-etag-1"'], 'cold-start first request must carry persisted ETag');
  assert.deepEqual(resource.getSnapshot().data, cachedPayload, '304 keeps hydrated cached payload');
  assert.equal(resource.getSnapshot().loading, false);
  off();

  // First /api/nav-state establishes baseline without wiping any of the 7 cache groups.
  const nav1: NavState = {
    revisions: { library: 'l1', cards: 'c1', commitments: 'k1', matters: 'm1', memory: 'mem1', sources: 's1', plugins: 'p1' },
    badges: { ideas: 0, connections: false },
  };
  assert.deepEqual(changedNavigationRevisions(undefined, nav1), [], 'first nav-state snapshot must return no changed revisions');

  let navReads = 0;
  const navApi = {
    request: async () => {
      navReads++;
      return { ok: true };
    },
  } as unknown as Api;
  const groupPaths = [
    '/api/library/browse',
    '/api/assistant-cards',
    '/api/assistant/commitments',
    '/api/assistant/matters',
    '/api/memories',
    '/api/sources',
    '/api/plugins',
  ];
  const offs = groupPaths.map(path => resources(navApi).get(path).subscribe(() => {}));
  await flush();
  assert.equal(navReads, 7);
  const invalidated = invalidateNavigationResources(navApi, undefined, nav1);
  await flush();
  assert.deepEqual(invalidated, []);
  assert.equal(navReads, 7, 'first nav-state must not invalidate or refetch all 7 cache groups');
  assert.deepEqual(changedNavigationRevisions(nav1, { ...nav1, revisions: { ...nav1.revisions, library: 'l2' } }), ['library']);
  offs.forEach(stop => stop());
});

test('BrowsingFootprintPage, SpendingLedgerPage and TimeAllocationPage serve cached SWR data instantly on revisit', async t => {
  const { d, root } = setupDom(t, 'http://localhost/#/plugins');
  let delay = false;
  const browsing: BrowsingFootprintSummaryResponse = {
    from: '2026-12-14', to: '2026-12-20', timeZone: 'Asia/Shanghai', modelConfigured: true,
    totalItems: 3, byApp: [{ appId: 'chrome', appName: 'Chrome', count: 3 }],
    byKind: { post: 1, product: 1, article: 1, video: 0, webpage: 0, chat_topic: 0, other: 0 },
    topTopics: [{ topic: 'Mote', count: 3 }], digests: [],
    items: [{ id: 'b1', date: '2026-12-20', title: 'Cached Browsing Entry', summary: 'Cached summary', appId: 'chrome', appName: 'Chrome', kind: 'article', topic: 'Mote', platform: 'macOS', url: '', evidenceId: '' }],
  };
  const spending: SpendingLedgerSummaryResponse = {
    from: '2026-11-21', to: '2026-12-20', timeZone: 'Asia/Shanghai', modelConfigured: true,
    totalsByCurrency: [{ currency: 'CNY', total: 42 }], byCategory: [{ category: 'dining', currency: 'CNY', total: 42, count: 1 }],
    entries: [{ id: 's1', date: '2026-12-20', merchant: 'Cached Coffee Shop', amount: 42, currency: 'CNY', category: 'dining', itemSummary: 'Latte', channel: '', status: 'confirmed', evidenceId: '', createdAt: '', updatedAt: '' }],
  };
  const timeAlloc: TimeAllocationSummaryResponse = {
    from: '2026-12-14', to: '2026-12-20', timeZone: 'Asia/Shanghai', modelConfigured: true,
    totalMeasuredMs: 3_600_000, totalMediaPlaybackMs: 0,
    categories: { work: 3_600_000, communication: 0, learning: 0, shopping: 0, entertainment: 0, life: 0, other: 0 },
    days: [], topApps: [{ appId: 'vscode', appName: 'Cached VS Code', platform: 'macOS', durationMs: 3_600_000, category: 'work' }],
  };
  const api = {
    request: async (path: string) => {
      if (delay) return new Promise(() => {});
      if (path.startsWith('/api/plugins/browsing-footprint/summary')) return browsing;
      if (path.startsWith('/api/plugins/spending-ledger/summary')) return spending;
      if (path.startsWith('/api/plugins/time-allocation/summary')) return timeAlloc;
      throw new Error(`Unexpected path: ${path}`);
    },
  } as unknown as Api;

  await act(async () => {
    root.render(React.createElement(
      React.Fragment,
      null,
      React.createElement(BrowsingFootprintPage, { api, onOpen: () => {} }),
      React.createElement(SpendingLedgerPage, { api, onOpen: () => {} }),
      React.createElement(TimeAllocationPage, { api }),
    ));
    await flush();
  });
  assert.match(d.body.textContent!, /Cached Browsing Entry/);
  assert.match(d.body.textContent!, /Cached Coffee Shop/);
  assert.match(d.body.textContent!, /Cached VS Code/);

  // Unmount and remount while network revalidation is stalled: cached SWR content displays immediately.
  await act(async () => { root.render(null); });
  delay = true;
  await act(async () => {
    root.render(React.createElement(
      React.Fragment,
      null,
      React.createElement(BrowsingFootprintPage, { api, onOpen: () => {} }),
      React.createElement(SpendingLedgerPage, { api, onOpen: () => {} }),
      React.createElement(TimeAllocationPage, { api }),
    ));
    await flush();
  });
  assert.match(d.body.textContent!, /Cached Browsing Entry/);
  assert.match(d.body.textContent!, /Cached Coffee Shop/);
  assert.match(d.body.textContent!, /Cached VS Code/);
});
