import assert from 'node:assert/strict';
import test from 'node:test';
import React, {act} from 'react';
import {JSDOM} from 'jsdom';
import {configureLocale} from '@mote/shared/i18n';
import {ApiError, INSIGHT_HISTORY_PATH, type Api} from '../src/api';
import {resources} from '../src/resource-cache';
import {CodingUploads} from '../src/CodingUploads';
import {FileProcessingSettings} from '../src/FileProcessingSettings';
import {FileProcessingControls} from '../src/FileProcessingControls';
import {Insights} from '../src/plugins/discovery/Insights';
import {Files} from '../src/plugins/intake/Files';
import {LibraryTimeline} from '../src/plugins/library/LibraryTimeline';
import {MemoryWorkChoices} from '../src/plugins/memory/MemoryWorkChoices';
import {useMemoryJob} from '../src/plugins/memory/MemoryProgress';
import {webFeatures} from '../src/features/registry';
import {OwnerQuestionConversation} from '../src/plugins/memory/OwnerQuestions';
import {Connections} from '../src/plugins/sources/Connections';
import {Actions} from '../src/plugins/work/Actions';

configureLocale(() => 'zh-CN');

const turn = () => new Promise<void>(resolve => setImmediate(resolve));

async function domFixture(t: import('node:test').TestContext, hash = '#/') {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {url: 'http://localhost/' + hash, pretendToBeVisual: true});
  const w = dom.window, d = w.document;
  const before = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: w, location: w.location, document: d, HTMLElement: w.HTMLElement,
    localStorage: w.localStorage, IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    before.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, {value, configurable: true, writable: true});
  }
  w.scrollTo = () => {};
  w.HTMLElement.prototype.scrollIntoView = () => {};
  const {createRoot} = await import('react-dom/client');
  const root = createRoot(d.getElementById('root')!);
  t.after(async () => {
    await act(async () => root.unmount());
    for (const [key, value] of before) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  });
  const button = (label: string) => {
    const found = [...d.querySelectorAll<HTMLButtonElement>('button')].find(item => item.textContent?.trim() === label);
    assert.ok(found, 'missing button: ' + label);
    return found;
  };
  return {root, d, w, button};
}

test('Insights retry clears pagination moreError on unchanged page-1 200 and recovers runHistory/abilities/feed errors', async t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const {root, d, button} = await domFixture(t, '#/library/insights');
  let failMore = true, failAbilities = false, failFeed = false, feedCalls = 0;
  const firstItem = {runId: 'r1', answer: 'Generated insight 1', citations: [], trace: [], createdAt: '2026-10-01T00:00:00Z'};
  const api = {
    request: async (path: string) => {
      if (path.startsWith('/api/operations/changes?')) {
        feedCalls++;
        if (failFeed) throw new ApiError('Generated feed 502', 502);
        return {ids: [], cursor: feedCalls, hasMore: false, reset: false};
      }
      if (path === INSIGHT_HISTORY_PATH) return {items: [firstItem], nextCursor: 'p2'};
      if (path.includes('cursor=p2')) {
        if (failMore) throw new ApiError('Generated page-2 502', 502);
        return {items: [], nextCursor: null};
      }
      if (path === '/api/skills') {
        if (failAbilities) throw new ApiError('Generated skills 503', 503);
        return {items: []};
      }
      return {items: []};
    },
  } as unknown as Api;
  await act(async () => {
    root.render(React.createElement(Insights, {api, range: {}, configured: true, onOpen: () => {}, onSettings: () => {}, onChanged: () => {}}));
    await turn();
  });
  assert.equal(d.querySelector('.error-banner'), null);

  await act(async () => { button('加载更多').click(); await turn(); });
  assert.ok(d.querySelector('.error-banner'));
  await act(async () => { button('重新读取').click(); await turn(); });
  assert.equal(d.querySelector('.error-banner'), null, 'retrying history must clear moreError even when first-page boundary is unchanged');

  failAbilities = true;
  await act(async () => { resources(api).get('/api/skills').refresh(); await turn(); });
  assert.ok(d.querySelector('.error-banner'));
  failAbilities = false;
  await act(async () => { button('重新读取').click(); await turn(); });
  assert.equal(d.querySelector('.error-banner'), null, 'retrying must also refresh abilities');

  failFeed = true;
  await act(async () => { t.mock.timers.tick(1500); await turn(); });
  assert.ok(d.querySelector('.error-banner'));
  failFeed = false;
  const before = feedCalls;
  await act(async () => { button('重新读取').click(); await turn(); });
  assert.equal(feedCalls, before + 1);
  assert.equal(d.querySelector('.error-banner'), null);
});

test('Actions retry refreshes failed deviceRead and clears local mutation error', async t => {
  const {root, d, button} = await domFixture(t, '#/actions');
  let failDevices = true, failPost = true, deviceReads = 0;
  const proposal = {
    id: '71e38cca-8f55-4f2c-b450-c0dc0dc0dc01', version: 1, kind: 'calendar.create', status: 'proposed',
    event: {title: 'Generated meeting', start: '2099-01-01T10:00:00Z', end: '2099-01-01T11:00:00Z', timeZone: 'UTC', allDay: false, location: '', description: ''},
    evidence: [],
  };
  const api = {
    request: async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/operations/changes?')) return new Promise(() => {});
      if (path === '/api/devices') {
        deviceReads++;
        if (failDevices) throw new ApiError('Generated devices 502', 502);
        return {items: []};
      }
      if (path === '/api/action-capabilities') return {providers: [], declarations: [], sources: [], drafts: [], grants: [], deviceCapabilities: [], centralConnectors: []};
      if (init?.method === 'POST') {
        if (failPost) throw new ApiError('Generated post failure', 500);
        return {status: 'dismissed'};
      }
      return {revision: 1, authorizationRevision: 1, items: [proposal], total: 1, nextCursor: null, targets: [], settings: {enabled: true, timeZone: 'UTC', reviewDeviceIds: []}, progress: {configured: true, running: false, jobs: [], error: null}};
    },
  } as unknown as Api;
  await act(async () => {
    root.render(React.createElement(Actions, {api, onOpen: () => {}}));
    await turn();
  });
  assert.equal(deviceReads, 1);
  assert.ok(d.querySelector('.notice.error'));

  failDevices = false;
  await act(async () => { button('重新读取').click(); await turn(); });
  assert.equal(deviceReads, 2);
  assert.equal(d.querySelector('.notice.error'), null);

  // Trigger a local mutation error, then clear it via 重新读取.
  await act(async () => { d.querySelector<HTMLButtonElement>('.calendar-final-row')!.click(); await turn(); });
  await act(async () => { button('忽略').click(); await turn(); });
  assert.ok(d.querySelector('.notice.error'));
  await act(async () => { button('重新读取').click(); await turn(); });
  assert.equal(d.querySelector('.notice.error'), null);
});

test('CodingPublished and MemoryWorkChoices recover when 409 reset receives conditional HTTP 304', async t => {
  const {root, d, button} = await domFixture(t);
  const feature = await webFeatures.install({id: 'generated.retry-recovery', version: '1', components: []}, [
    {surface: 'page', entry: {id: 'archive', route: 'library', render: () => null}},
    {surface: 'collection', entry: {id: 'materials', label: 'Generated materials', order: 1, requires: ['http:GET:/api/library/browse'], render: () => null}},
  ]);
  t.after(async () => { await feature.dispose(); });
  const firstPage = {
    items: [{entryType: 'material', ref: 'material:mat_' + 'a'.repeat(64) + '@' + 'b'.repeat(64), contentAt: '2026-10-01T00:00:00Z',
      material: {title: 'Generated coding doc', ref: 'material:mat_' + 'a'.repeat(64) + '@' + 'b'.repeat(64), revision: 'b'.repeat(64), origin: {sourceId: 'src-1'}}}],
    nextCursor: 'p2',
  };
  let page1Calls = 0;
  const api = {
    request: async () => { throw new Error('expected conditional read'); },
    requestConditional: async (path: string) => {
      if (path === '/api/features') return {status: 200 as const, data: {schemaVersion: 1, revision: 1, features: [], capabilities: [{id: 'http:GET:/api/library/browse', version: '1', state: 'active', featureId: 'generated.retry-recovery', surface: 'data'}]}, etag: 'W/"f1"'};
      if (path.startsWith('/api/coding/uploads')) {
        return {status: 200 as const, data: {items: [{source: {id: 'src-1', name: 'Generated Coding', deviceId: 'dev-1', enabled: true}, received: {events: 1, lastObservedAt: null}, archiveBytes: 10, materials: 2, indexedMaterials: 2, memory: [], work: [], pipeline: null}], nextOffset: null}, etag: 'W/"u1"'};
      }
      if (path.includes('cursor=p2')) throw new ApiError('Cursor changed', 409);
      if (path.startsWith('/api/library/browse?')) {
        page1Calls++;
        if (page1Calls === 1) return {status: 200 as const, data: firstPage, etag: 'W/"b1"'};
        return {status: 304 as const, etag: 'W/"b1"'};
      }
      throw new Error('Unexpected path ' + path);
    },
  } as unknown as Api;
  await act(async () => {
    root.render(React.createElement(CodingUploads, {api}));
    await turn();
  });
  assert.match(d.body.textContent!, /Generated coding doc/);
  await act(async () => { button('下一页').click(); await turn(); });
  assert.match(d.body.textContent!, /当前正文列表已变化/);
  await act(async () => { button('重新读取').click(); await turn(); });
  assert.equal(page1Calls, 2);
  assert.match(d.body.textContent!, /Generated coding doc/, '304 after reset must restore first page instead of hiding it forever');

  // Same 304-after-409 reset check on MemoryWorkChoices.
  let choicePage1Calls = 0;
  const choiceApi = {
    request: async () => { throw new Error('expected conditional read'); },
    requestConditional: async (path: string) => {
      if (path.includes('cursor=p2')) throw new ApiError('Cursor changed', 409);
      choicePage1Calls++;
      if (choicePage1Calls === 1) return {status: 200 as const, data: firstPage, etag: 'W/"c1"'};
      return {status: 304 as const, etag: 'W/"c1"'};
    },
  } as unknown as Api;
  await act(async () => {
    root.render(React.createElement(MemoryWorkChoices, {api: choiceApi, kind: 'extract', onMaterial: () => {}, onMemory: () => {}}));
    await turn();
  });
  assert.match(d.body.textContent!, /Generated coding doc/);
  await act(async () => { button('下一页').click(); await turn(); });
  assert.match(d.body.textContent!, /分页内容已变化/);
  await act(async () => { button('重新读取').click(); await turn(); });
  assert.equal(choicePage1Calls, 2);
  assert.match(d.body.textContent!, /Generated coding doc/);
});

test('LibraryTimeline recovers when conditional retry after 409 returns HTTP 304', async t => {
  const {root, d, button} = await domFixture(t);
  let calls = 0;
  const pageData = {
    revision: 'rev-1', nextCursor: null,
    items: [{type: 'record', day: '2026-10-01', firstAt: '2026-10-01T09:00:00Z', lastAt: '2026-10-01T09:00:00Z',
      record: {id: '10000000-0000-4000-8000-000000000010', source: 'screen', appName: 'Generated App', windowTitle: 'Generated Timeline Title', deviceName: 'Generated Mac', textPreview: '', hasImage: false}}],
  };
  const api = {
    request: async () => { throw new Error('expected conditional read'); },
    requestConditional: async () => {
      calls++;
      if (calls === 1) return {status: 200 as const, data: pageData, etag: 'W/"tl1"'};
      if (calls === 2) throw new ApiError('Conflict', 409);
      return {status: 304 as const, etag: 'W/"tl1"'};
    },
  } as unknown as Api;
  await act(async () => {
    root.render(React.createElement(LibraryTimeline, {api, devices: [], onOpen: () => {}, revision: 1}));
    await turn();
  });
  assert.match(d.body.textContent!, /Generated Timeline Title/);

  await act(async () => { resources(api).invalidate(key => key.startsWith('/api/capture-browser/timeline')); await turn(); });
  assert.doesNotMatch(d.body.textContent!, /Generated Timeline Title/);
  await act(async () => { button('重试').click(); await turn(); });
  assert.equal(calls, 3);
  assert.match(d.body.textContent!, /Generated Timeline Title/);
});

test('FileProcessingSettings, Files, Connections, OwnerQuestions and useMemoryJob clear errors on retry/refresh', async t => {
  const {root, d, button} = await domFixture(t);

  // 1. FileProcessingSettings: retry clears sourceList.error, 304 preserves dirty edits, and 重新加载 restores server data on 304.
  let failProc = false, failSources = true, procCalls = 0;
  const procView = {revision: 1, settings: {enabled: true, maxAudioMinutes: 60, timeoutMs: 1000}, policy: {profiles: [], rules: [], services: []}, processors: []};
  const fpApi = {
    request: async (path: string) => {
      if (path === '/api/sources') {
        if (failSources) throw new ApiError('Generated sources 503', 503);
        return {items: []};
      }
      if (path === '/api/media-models') return {dialogue: {state: 'ready', runtimeReady: true}};
      if (failProc) throw new ApiError('Generated proc 502', 502);
      return procView;
    },
    requestConditional: async (path: string) => {
      if (path === '/api/sources') {
        if (failSources) throw new ApiError('Generated sources 503', 503);
        return {status: 200 as const, data: {items: []}, etag: 'W/"src1"'};
      }
      if (path === '/api/media-models') return {status: 200 as const, data: {dialogue: {state: 'ready', runtimeReady: true}}, etag: 'W/"mm1"'};
      if (path === '/api/media-preparation') return {status: 200 as const, data: {}, etag: 'W/"mp1"'};
      if (path === '/api/file-processing') {
        if (failProc) throw new ApiError('Generated proc 502', 502);
        procCalls++;
        if (procCalls === 1) return {status: 200 as const, data: procView, etag: 'W/"fp1"'};
        return {status: 304 as const, etag: 'W/"fp1"'};
      }
      throw new Error('Unexpected fpApi path ' + path);
    },
  } as unknown as Api;
  await act(async () => { root.render(React.createElement(FileProcessingSettings, {api: fpApi})); await turn(); });
  assert.ok(d.querySelector('.error-banner'));
  failSources = false;
  await act(async () => { button('重新读取').click(); await turn(); });
  assert.equal(d.querySelector('.error-banner'), null);

  // Edit form to become dirty; a background 304 refresh must preserve dirty edits.
  const audioMaxInput = () => d.querySelector<HTMLInputElement>('input[aria-label="单个音频最长（分钟）"]')!;
  assert.equal(audioMaxInput().value, '60');
  await act(async () => {
    Object.getOwnPropertyDescriptor(d.defaultView!.HTMLInputElement.prototype, 'value')!.set!.call(audioMaxInput(), '95');
    audioMaxInput().dispatchEvent(new d.defaultView!.Event('input', {bubbles: true}));
    await turn();
  });
  assert.equal(audioMaxInput().value, '95');
  assert.match(d.body.textContent!, /有未保存修改/);
  await act(async () => { resources(fpApi).get('/api/file-processing').refresh(); await turn(); });
  assert.equal(procCalls, 2);
  assert.equal(audioMaxInput().value, '95', 'background 304 refresh must preserve dirty edits');

  // After a read failure, 重新加载 discards dirty edits, restores server data on 304, and clears the error banner.
  failProc = true;
  await act(async () => { resources(fpApi).get('/api/file-processing').refresh(); await turn(); });
  assert.ok(d.querySelector('.error-banner'));
  failProc = false;
  await act(async () => { button('重新加载').click(); await turn(); });
  assert.equal(procCalls, 3);
  assert.equal(d.querySelector('.error-banner'), null);
  assert.equal(audioMaxInput().value, '60', '重新加载 must discard dirty edits and restore server data even on HTTP 304');

  // 1b. FileProcessingControls: mutation error -> revoked read -> early-branch 重新读取 clears the old mutation error.
  let ctrlMode: 'ok' | 'revoked' = 'ok';
  const ctrlApi = {
    request: async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/operations/changes?')) return {ids: [], cursor: 1, hasMore: false, reset: false};
      if (init?.method === 'POST') throw new ApiError('Generated retry mutation 500', 500);
      if (ctrlMode === 'revoked') throw new ApiError('Generated file revoked 404', 404);
      return {id: 'file-1', job: {state: 'failed'}, cancellation: {canCancel: false, wait: 'none'}};
    },
  } as unknown as Api;
  await act(async () => { root.render(React.createElement(FileProcessingControls, {api: ctrlApi, id: 'file-1'})); await turn(); });
  await act(async () => { button('重新转写 / 提取').click(); await turn(); });
  assert.match(d.querySelector('.error-banner')!.textContent!, /500|Generated retry mutation|服务暂时不可用|处理失败/);
  ctrlMode = 'revoked';
  await act(async () => { resources(ctrlApi).get('/api/files/file-1').refresh(); await turn(); });
  assert.ok(button('重新读取'));
  ctrlMode = 'ok';
  await act(async () => { button('重新读取').click(); await turn(); });
  assert.equal(d.querySelector('.error-banner'), null, 'early no-file retry must clear previous mutation error');

  // 2. Files list: 查找 / 刷新 also retries failed /api/sources.
  let failFileSources = true;
  const filesApi = {
    request: async (path: string) => {
      if (path.startsWith('/api/operations/changes?')) return {ids: [], cursor: 1, hasMore: false, reset: false};
      if (path === '/api/sources') {
        if (failFileSources) throw new ApiError('Generated file sources 503', 503);
        return {items: []};
      }
      return {items: [], nextCursor: null};
    },
  } as unknown as Api;
  await act(async () => { root.render(React.createElement(Files, {api: filesApi, onOpen: () => {}})); await turn(); });
  assert.ok(d.querySelector('.error-banner'));
  failFileSources = false;
  await act(async () => { d.querySelector<HTMLFormElement>('form.source-toolbar')!.dispatchEvent(new d.defaultView!.Event('submit', {bubbles: true, cancelable: true})); await turn(); });
  assert.equal(d.querySelector('.error-banner'), null);

  // 3. Connections: 刷新 also retries failed /api/configuration.
  let failConfig = true;
  const connApi = {
    request: async (path: string) => {
      if (path === '/api/configuration') {
        if (failConfig) throw new ApiError('Generated config 503', 503);
        return {domains: []};
      }
      if (path === '/api/connections') return {items: [], mcp: {enabled: false, writeEnabled: false, writeSourceIds: []}};
      if (path === '/api/developer') return {credentials: [], endpoints: [], deliveries: []};
      return {items: []};
    },
  } as unknown as Api;
  await act(async () => { root.render(React.createElement(Connections, {api: connApi, serverUrl: 'http://localhost', devices: [], mode: 'chatbot'})); await turn(); });
  assert.ok(d.querySelector('.notice.error'));
  failConfig = false;
  await act(async () => { button('刷新').click(); await turn(); });
  assert.equal(d.querySelector('.notice.error'), null);

  // 4. OwnerQuestionConversation: 刷新 clears local reply error.
  const qApi = {
    request: async (path: string, init?: RequestInit) => {
      if (init?.method === 'POST') throw new ApiError('Generated reply 500', 500);
      return {
        id: 'q1', revision: 1, state: 'open', title: 'Generated question', prompt: 'Need detail',
        createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z',
        provider: {id: 'test'}, choices: [], messages: [], evidence: [], workId: 'w1',
      };
    },
  } as unknown as Api;
  await act(async () => { root.render(React.createElement(OwnerQuestionConversation, {api: qApi, id: 'q1', onOpen: () => {}})); await turn(); });
  await act(async () => { button('我也不知道').click(); await turn(); });
  assert.ok(d.querySelector('.notice.error'));
  await act(async () => { button('刷新').click(); await turn(); });
  assert.equal(d.querySelector('.notice.error'), null);

  // 5. useMemoryJob: reload also refreshes OperationFeed when feedError is present.
  t.mock.timers.enable({apis: ['setTimeout']});
  let failJobFeed = true, jobFeedCalls = 0;
  const jobApi = {
    request: async (path: string) => {
      if (path.startsWith('/api/operations/changes?')) {
        jobFeedCalls++;
        if (failJobFeed) throw new ApiError('Generated job feed 502', 502);
        return {ids: [], cursor: 1, hasMore: false, reset: false};
      }
      return {id: 'j1', status: 'completed', createdAt: '2026-10-01T00:00:00Z', updatedAt: '2026-10-01T00:00:00Z', evidenceIds: [], totalBatches: 1, completedBatches: 1, failedBatches: 0, skippedChunks: 0, memoryIds: [], memoryCount: 0, skillVersion: '1', inputPlans: {total: 1, waiting: 0, blocked: 0, stale: 0, completed: 1}, recipeProgress: []};
    },
  } as unknown as Api;
  let reloadJob!: () => void;
  function JobProbe() {
    const state = useMemoryJob(jobApi, 'j1');
    reloadJob = state.reload;
    return React.createElement('p', {id: 'job-err'}, state.error);
  }
  await act(async () => { root.render(React.createElement(JobProbe)); await turn(); });
  assert.equal(jobFeedCalls, 1);
  assert.ok(d.querySelector('#job-err')!.textContent!.length > 0);
  failJobFeed = false;
  await act(async () => { reloadJob(); await turn(); });
  assert.equal(jobFeedCalls, 2);
  assert.equal(d.querySelector('#job-err')!.textContent, '');
});
