import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getNativeBridge,
  invokePageNativeBackHandler,
  isEmbeddedShell,
  normalizeBaseUrl,
  readNativeAuth,
  readNativeCaptureStatus,
  registerNativeBackHandler,
  registerPageNativeBackHandler,
} from '../src/native-bridge';
import { createMemorySwrCache, isCacheableApiPath } from '../src/offline-cache';
import { ResourceCache } from '../src/resource-cache';
import { buildPluginPageUrl } from '../src/PluginPageFrame';
import { createApi, type Api } from '../src/api';

test('native-bridge normalizes baseUrl, validates auth/status payloads, and registers back handler', async () => {
  assert.equal(normalizeBaseUrl('https://mote.local:47832///'), 'https://mote.local:47832');
  assert.equal(normalizeBaseUrl('http://127.0.0.1:47832/sub/'), 'http://127.0.0.1:47832/sub');
  assert.equal(normalizeBaseUrl('javascript:alert(1)'), undefined);
  assert.equal(normalizeBaseUrl('https://user:pass@mote.local'), undefined);
  assert.equal(normalizeBaseUrl(''), undefined);

  assert.equal(getNativeBridge({}), null);
  assert.equal(isEmbeddedShell({}, {}), false);

  const fakeWin: Partial<Window> = {
    moteNative: {
      platform: 'ios',
      version: '1.0',
      getAuthConfig: () => JSON.stringify({ baseUrl: 'https://node.example/', token: 'tok-123', serverExpiresAt: 9999 }),
      captureStatus: async () => ({ capturing: true, paused: false, pendingUploads: 2, policyRevision: 4 }),
    },
  };
  assert.ok(getNativeBridge(fakeWin));
  assert.equal(isEmbeddedShell(fakeWin), true);
  assert.deepEqual(await readNativeAuth(fakeWin), { baseUrl: 'https://node.example', token: 'tok-123', serverExpiresAt: 9999 });
  assert.deepEqual(await readNativeCaptureStatus(fakeWin), { capturing: true, paused: false, pendingUploads: 2, policyRevision: 4 });

  // Reject unsafe baseUrl from bridge
  const badWin: Partial<Window> = {
    moteNative: {
      platform: 'android',
      getAuthConfig: () => ({ baseUrl: 'file:///etc/passwd', token: 'tok' }),
    },
  };
  assert.equal(await readNativeAuth(badWin), null);

  let handled = 0;
  const dispose = registerNativeBackHandler(() => { handled++; return true; }, fakeWin);
  assert.equal(fakeWin.__moteHandleBack?.(), true);
  assert.equal(handled, 1);
  dispose();
  assert.equal(fakeWin.__moteHandleBack, undefined);

  // Page-level back handlers run innermost-first, fall through on false, isolate per window, and clean up on dispose
  const calls: string[] = [];
  const otherWin: Partial<Window> = {};
  assert.equal(invokePageNativeBackHandler(fakeWin), false);
  const disposeOuter = registerPageNativeBackHandler(() => { calls.push('outer'); return true; }, fakeWin);
  const disposePassThrough = registerPageNativeBackHandler(() => { calls.push('inner-pass'); return false; }, fakeWin);
  const disposeInner = registerPageNativeBackHandler(() => { calls.push('inner-handle'); return true; }, fakeWin);
  assert.equal(invokePageNativeBackHandler(otherWin), false);
  assert.equal(invokePageNativeBackHandler(fakeWin), true);
  assert.deepEqual(calls, ['inner-handle']);
  disposeInner();
  assert.equal(invokePageNativeBackHandler(fakeWin), true);
  assert.deepEqual(calls, ['inner-handle', 'inner-pass', 'outer']);
  disposePassThrough();
  disposeOuter();
  assert.equal(invokePageNativeBackHandler(fakeWin), false);
});

test('offline SWR cache enforces TTL, capacity bounds, scope isolation, and Resource hydration', async () => {
  assert.equal(isCacheableApiPath('/api/memories?limit=20'), true);
  assert.equal(isCacheableApiPath('/api/assistant/goals'), true);
  assert.equal(isCacheableApiPath('/api/ui/plugin-pages'), true);
  assert.equal(isCacheableApiPath('/api/login'), false);
  assert.equal(isCacheableApiPath('/api/connections'), false);

  let now = 1_000;
  const store = createMemorySwrCache({ maxEntries: 2, maxAgeMs: 5_000, now: () => now });
  await store.set('s1', '/api/memories', { items: ['a'] }, '"e1"');
  now = 2_000;
  await store.set('s1', '/api/activity', { captures: 3 }, '"e2"');
  now = 3_000;
  await store.set('s2', '/api/insights', { items: ['b'] }, '"e3"');
  // Oldest (/api/memories) evicted due to maxEntries=2
  assert.equal(await store.get('s1', '/api/memories'), null);
  assert.deepEqual((await store.get('s1', '/api/activity'))?.data, { captures: 3 });

  // Scope clear drops only s1
  await store.clearScope('s1');
  assert.equal(await store.get('s1', '/api/activity'), null);
  assert.deepEqual((await store.get('s2', '/api/insights'))?.data, { items: ['b'] });

  // TTL expiry
  now = 10_000;
  assert.equal(await store.get('s2', '/api/insights'), null);

  // ResourceCache hydrates stale snapshot immediately while offline fetch rejects
  const swr = createMemorySwrCache();
  await swr.set('owner-1', '/api/memories', { items: ['cached-1'] }, '"v1"');
  const failingApi = {
    request: async () => { throw new TypeError('offline'); },
    raw: async () => { throw new TypeError('offline'); },
    requestConditional: async () => { throw new TypeError('offline'); },
  } as unknown as Api;
  const cache = new ResourceCache(failingApi, { cacheScope: 'owner-1', persistentCache: swr });
  const resource = cache.get<{ items: string[] }>('/api/memories');
  const unsub = resource.subscribe(() => {});
  await new Promise(resolve => setTimeout(resolve, 20));
  const snap = resource.getSnapshot();
  assert.deepEqual(snap.data, { items: ['cached-1'] });
  assert.equal(snap.stale, true);
  assert.equal(snap.loading, false);
  unsub();
});

test('buildPluginPageUrl attaches version/theme/lang and rejects unsafe paths', () => {
  const url = buildPluginPageUrl({
    entryPath: '/plugin-pages/demo/index.html',
    version: '1.2.3',
    scheme: 'dark',
    locale: 'en',
    baseUrl: 'https://central.example/',
  });
  assert.equal(url, 'https://central.example/plugin-pages/demo/index.html?v=1.2.3&theme=dark&lang=en');
  assert.throws(() => buildPluginPageUrl({ entryPath: '//evil.example/x' }));
  assert.throws(() => buildPluginPageUrl({ entryPath: 'relative/x.html' }));
});

test('createApi resolves /api/ paths against explicit native baseUrl without allowing path escape', async () => {
  const seen: Array<{ url: string; auth: string | null }> = [];
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), auth: headers.get('Authorization') });
    return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const api = createApi({ token: 'secret-tok', baseUrl: 'http://127.0.0.1:47832/' });
    const res = await api.request<{ ok: boolean }>('/api/health');
    assert.deepEqual(res, { ok: true });
    assert.deepEqual(seen, [{ url: 'http://127.0.0.1:47832/api/health', auth: 'Bearer secret-tok' }]);
    await assert.rejects(() => api.request('https://evil.example/api/health'));
  } finally {
    globalThis.fetch = prevFetch;
  }
});

test('embedded build emits relative ./ asset links with zero external CDN URLs when present', t => {
  const embeddedHtml = resolve(fileURLToPath(new URL('../dist-embedded/index.html', import.meta.url)));
  if (!existsSync(embeddedHtml)) { t.skip('dist-embedded not built yet'); return; }
  const html = readFileSync(embeddedHtml, 'utf8');
  assert.match(html, /viewport-fit=cover/);
  assert.doesNotMatch(html, /(?:src|href)="https?:\/\//i);
  assert.match(html, /(?:src|href)="\.\/assets\//);
  assert.doesNotMatch(html, /(?:src|href)="\/assets\//);
});
