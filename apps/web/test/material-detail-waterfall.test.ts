import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { configureLocale } from '@mote/shared/i18n';
import { ApiError, type Api } from '../src/api';
import { invalidateEventResources } from '../src/resource-cache';
import { MaterialDetail, type Material } from '../src/Materials';
import { featuresReady } from '../src/features/bootstrap';

function domFixture(t: TestContext) {
  configureLocale(() => 'zh-CN');
  const dom = new JSDOM('<!doctype html><div id="root"></div>', {
    url: 'http://localhost/#/library',
    pretendToBeVisual: true,
  });
  const prior = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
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
    for (const [key, desc] of prior) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  });
  return { root, document: dom.window.document };
}

test('MaterialDetail skips redundant /read on source-view materials, loads /source-view in parallel, and fetches /read only when raw structure is toggled', async t => {
  await featuresReady;
  const { root, document: d } = domFixture(t);
  const id = 'mat_' + 'a'.repeat(64);
  const revision = 'b'.repeat(64);
  const ref = `material:${id}@${revision}`;
  const material: Material = {
    id,
    ref,
    revision,
    kind: 'mote.file',
    schemaVersion: 2,
    title: 'Generated report.pdf',
    sequence: 1,
    textLength: 42,
    blockCount: 1,
    coverage: { state: 'complete' },
    indexing: { state: 'indexed' },
    origin: { sourceId: 'generated-files' },
    retention: { original: 'retained' },
  };
  const paths: string[] = [];
  let withdrawn = false;
  const api = {
    request: async (path: string) => {
      paths.push(path);
      if (withdrawn && path.startsWith('/api/materials/')) throw new ApiError('Generated unavailable', 404);
      if (path === '/api/library/descriptor') return { schemaVersion: 1, revision: 1, types: [] };
      if (path === `/api/materials/${id}`) return material;
      if (path.includes('/source-view?')) {
        return {
          material,
          items: [{ blockId: 'b0', type: 'text', text: 'Decoded source-view content', offset: 0, total: 27, continued: false }],
          next: null,
        };
      }
      if (path.includes('/read?')) {
        return {
          material,
          text: 'Canonical raw structure payload',
          textRange: { offset: 0, total: 31, nextOffset: null },
        };
      }
      if (path.includes('/members?')) return { items: [], nextOffset: null };
      if (path === '/api/sources') return { items: [] };
      throw new Error('Unexpected path: ' + path);
    },
  } as unknown as Api;

  await act(async () => root.render(React.createElement(MaterialDetail, { api, material, onOpen: () => {} })));
  assert.match(d.body.textContent!, /Decoded source-view content/);
  assert.ok(paths.some(p => p.includes('/source-view?')), 'source-view must load directly');
  assert.equal(
    paths.some(p => p.includes('/read?')),
    false,
    'redundant /read must NOT fire while viewing source-view',
  );

  // Open details drawer and switch to raw structure -> lazily fetches /read on demand
  const detailsTrigger = Array.from(d.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent?.includes('来源与处理'));
  assert.ok(detailsTrigger);
  await act(async () => detailsTrigger!.click());
  const rawBtn = Array.from(d.querySelectorAll<HTMLButtonElement>('button')).find(b => b.textContent === '查看原始结构');
  assert.ok(rawBtn);
  await act(async () => rawBtn!.click());

  assert.ok(paths.some(p => p.includes('/read?')), 'toggling 查看原始结构 must lazily fetch /read');
  assert.match(d.body.textContent!, /Canonical raw structure payload/);
  withdrawn = true;
  await act(async () => invalidateEventResources(api, ['library']));
  assert.doesNotMatch(d.body.textContent!, /Canonical raw structure payload|Generated report.pdf|Decoded source-view content/);
  assert.equal(d.querySelector('.reader-details-trigger'), null);
  assert.ok(d.querySelector('[role=alert]'));
});

test('settled MaterialDetail does not schedule 5-second background polling while pending MaterialDetail does', async t => {
  await featuresReady;
  const { root } = domFixture(t);
  const timers: number[] = [];
  const origSetTimeout = globalThis.setTimeout;
  t.mock.method(globalThis, 'setTimeout', ((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    if (typeof ms === 'number') timers.push(ms);
    return origSetTimeout(fn, ms, ...args);
  }) as typeof setTimeout);

  const id = 'mat_' + 'c'.repeat(64);
  const revision = 'd'.repeat(64);
  const base: Material = {
    id,
    ref: `material:${id}@${revision}`,
    revision,
    kind: 'mote.file',
    schemaVersion: 2,
    title: 'Settled doc',
    sequence: 1,
    textLength: 10,
    blockCount: 1,
    coverage: { state: 'complete' },
    indexing: { state: 'indexed' },
    origin: { sourceId: 'generated-files' },
    retention: { original: 'retained' },
  };
  const makeApi = (mat: Material) =>
    ({
      request: async (path: string) => {
        if (path === '/api/library/descriptor') return { schemaVersion: 1, revision: 1, types: [] };
        if (path.includes('/source-view?')) {
          return {
            material: mat,
            items: [{ blockId: 'b0', type: 'text', text: 'Body', offset: 0, total: 4, continued: false }],
            next: null,
          };
        }
        return mat;
      },
    }) as unknown as Api;

  // 1. Settled material should NOT schedule any 5000ms timer
  timers.length = 0;
  await act(async () => root.render(React.createElement(MaterialDetail, { key: 'settled', api: makeApi(base), material: base, onOpen: () => {} })));
  assert.equal(timers.includes(5000), false, `Settled MaterialDetail must not schedule 5000ms polling, saw ${JSON.stringify(timers)}`);

  // 2. Pending material SHOULD schedule 5000ms polling until settled
  const pendingMat: Material = { ...base, coverage: { state: 'pending' }, indexing: { state: 'pending' } };
  timers.length = 0;
  await act(async () => root.render(React.createElement(MaterialDetail, { key: 'pending', api: makeApi(pendingMat), material: pendingMat, onOpen: () => {} })));
  assert.equal(timers.includes(5000), true, `Pending MaterialDetail must schedule 5000ms polling, saw ${JSON.stringify(timers)}`);
});
