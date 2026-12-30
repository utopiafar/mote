import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { act } from 'react';
import { JSDOM } from 'jsdom';

const chatId = '10000000-0000-4000-8000-000000000001';
const captureId = '10000000-0000-4000-8000-000000000010';
const materialId = 'mat_' + 'a'.repeat(64);
const materialRev = 'b'.repeat(64);
const materialRef = `material:${materialId}@${materialRev}`;
const at = '2026-11-21T00:00:00.000Z';

test('FINAL16 real Archive detail native Back mirrors UI return with previous scroll, preserves overlays/wide-control/browser-history, and unwinds cleanly to root exit', { timeout: 30_000 }, async t => {
  const dom = new JSDOM(readFileSync(new URL('../index.html', import.meta.url), 'utf8'), {
    url: 'http://localhost/?embed=shell#/chat',
    pretendToBeVisual: true,
  });
  const d = dom.window.document;
  const priorGlobals = new Map<string, PropertyDescriptor | undefined>();
  for (const key of [
    'window', 'document', 'navigator', 'location', 'history',
    'localStorage', 'sessionStorage', 'HTMLElement', 'HTMLInputElement',
    'HTMLTextAreaElement', 'Element', 'Node', 'Event', 'HashChangeEvent',
    'MutationObserver', '__MOTE_WEB_VERSION__', 'IS_REACT_ACT_ENVIRONMENT',
  ] as const) {
    priorGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    const value =
      key === 'window' ? dom.window
      : key === '__MOTE_WEB_VERSION__' ? 'generated-detail25-back'
      : key === 'IS_REACT_ACT_ENVIRONMENT' ? true
      : (dom.window as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {}, scrollIntoView() {} });

  let scrollY = 0;
  let innerWidth = 840;
  Object.defineProperty(dom.window, 'scrollY', { get: () => scrollY, configurable: true });
  Object.defineProperty(dom.window, 'innerWidth', { get: () => innerWidth, configurable: true });
  Object.defineProperty(dom.window, 'scrollTo', {
    value: (x: number | ScrollToOptions, y?: number) => {
      scrollY = typeof x === 'object' ? (x.top ?? 0) : (y ?? 0);
    },
    configurable: true,
  });
  Object.defineProperty(dom.window, 'matchMedia', {
    value: () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} }),
    configurable: true,
  });
  dom.window.localStorage.setItem('mote.language', 'zh-CN');
  dom.window.moteNative = {
    platform: 'android',
    version: '1.0',
    getAuthConfig: () => ({ token: 'generated-detail25-owner', baseUrl: 'http://localhost' }),
  };

  // Mirror real WKWebView / Android WebView backForwardList index alongside JSDOM history
  let historyIndex = 0;
  let historySize = 1;
  const origPushState = dom.window.history.pushState.bind(dom.window.history);
  const origBack = dom.window.history.back.bind(dom.window.history);
  const origForward = dom.window.history.forward.bind(dom.window.history);
  dom.window.history.pushState = (data: unknown, unused: string, url?: string | URL | null) => {
    origPushState(data, unused, url);
    historyIndex++;
    historySize = historyIndex + 1;
  };
  dom.window.history.back = () => {
    if (historyIndex > 0) historyIndex--;
    origBack();
  };
  dom.window.history.forward = () => {
    if (historyIndex + 1 < historySize) historyIndex++;
    origForward();
  };
  const nativeCanGoBack = () => historyIndex > 0;

  const nativeTapBack = async (): Promise<'web-handled' | 'native-goBack' | 'native-dismiss'> => {
    let handled = false;
    await act(async () => {
      handled = Boolean(dom.window.__moteHandleBack?.());
    });
    if (handled) return 'web-handled';
    if (nativeCanGoBack()) {
      await act(async () => { dom.window.history.back(); });
      return 'native-goBack';
    }
    return 'native-dismiss';
  };

  const material = {
    id: materialId,
    ref: materialRef,
    revision: materialRev,
    kind: 'mote.note',
    schemaVersion: 1,
    title: 'Generated detail material',
    sequence: 1,
    textLength: 42,
    blockCount: 1,
    coverage: { state: 'complete' },
    origin: { sourceId: 'material-source', firstAt: at, lastAt: at },
    createdAt: at,
    updatedAt: at,
    retention: { original: 'kept' },
  };
  const capturePayload = {
    id: captureId,
    deviceId: 'generated-device',
    deviceName: 'Generated device',
    platform: 'android',
    capturedAt: at,
    source: 'note',
    appName: 'Generated note',
    windowTitle: 'Generated capture overlay',
    durationMs: 0,
    hasImage: false,
    ocr: { status: 'not_applicable' },
    ocrText: 'Generated capture evidence overlay body',
    textPreview: 'Generated capture evidence overlay body',
    blobHash: null,
    indexingStatus: 'text_ready',
    privacy: { redacted: false, mode: 'none' },
    deletion: { available: true, kind: 'capture' },
  };
  const statusPayload = {
    profile: 'generated-detail25',
    agent: { configured: true, model: 'generated-model', provider: 'generated' },
    storage: { captures: 1, blobs: 0, bytes: 0, imageBytes: 0, logicalBytes: 0, indexing: [] },
    index: { mode: 'text', model: null },
    insightIntervalHours: 0,
    serverTime: at,
  };
  const navPayload = {
    revisions: { library: 'l1', cards: 'c1', commitments: 'm1', matters: 't1', memory: 'e1', sources: 's1', plugins: 'p1' },
    badges: { ideas: 0, connections: false },
  };

  const priorFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const raw = String(input);
    const path = raw.startsWith('http://localhost') ? raw.slice('http://localhost'.length) : raw;
    const json = (value: unknown, statusCode = 200) =>
      new Response(JSON.stringify(value), { status: statusCode, headers: { 'content-type': 'application/json' } });
    if (path === '/api/nav-state') return json(navPayload);
    if (path === '/api/status') return json(statusPayload);
    if (path === '/api/devices') return json({ items: [] });
    if (path === '/api/features') {
      return json({
        schemaVersion: 1,
        revision: 1,
        features: [],
        capabilities: ['/api/library/browse', '/api/materials/:id/read', '/api/capture-browser'].map(p => ({ id: 'http:GET:' + p, version: '1', state: 'active' })),
      });
    }
    if (path === '/api/configuration') return json({ domains: [] });
    if (path === '/api/library/descriptor') return json({ schemaVersion: 1, revision: 1, types: [] });
    if (path.startsWith('/api/operations/changes?')) return json({ cursor: 1, ids: [], reset: false, hasMore: false });
    if (path === '/api/conversations/main') return json({ id: chatId });
    if (path === `/api/conversations/${chatId}`) {
      return json({ id: chatId, title: '', createdAt: at, updatedAt: at, turnCount: 0, scope: {}, status: 'completed', revision: 1, nextCursor: null, turns: [] });
    }
    if (path === `/api/conversations/${chatId}/assistant-tasks`) return json({ items: [] });
    if (path.startsWith('/api/library/browse?')) {
      return json({
        schemaVersion: 1,
        types: [],
        sources: [{ id: 'material-source', label: 'Material source', count: 1 }],
        items: [{ entryType: 'material', ref: materialRef, contentAt: at, material }],
        nextCursor: null,
      });
    }
    if (path === `/api/materials/${materialId}` || path === `/api/materials/${materialId}/revisions/${materialRev}`) return json(material);
    if (path.startsWith(`/api/materials/${materialId}/read?`)) {
      return json({ material, text: 'Generated detail material body content.', textRange: { offset: 0, total: 39, nextOffset: null } });
    }
    if (path.startsWith(`/api/materials/${materialId}/members?`)) return json({ items: [], nextOffset: null });
    if (path === `/api/capture-browser/${captureId}`) return json(capturePayload);
    if (path === '/api/model-settings') return json({ version: 1, revision: 1, profiles: [], defaults: {}, defaultModels: {} });
    if (path === '/api/model-authorization') return json({ authorization: { state: 'off' } });
    if (path.startsWith('/api/work-activity?')) return json({ counts: { active: 0, queued: 0, failed: 0 }, items: [] });
    return json({ items: [], nextCursor: null });
  }) as typeof fetch;

  const hook = registerHooks({
    load(url, context, next) {
      return url.endsWith('.css') ? { format: 'module', source: 'export {};', shortCircuit: true } : next(url, context);
    },
  });

  const until = async (ready: () => boolean, label: string) => {
    const deadline = Date.now() + 15_000;
    while (!ready()) {
      assert.ok(Date.now() < deadline, `real main.tsx/Archive did not settle: ${label}`);
      await act(async () => { await new Promise(resolve => setTimeout(resolve, 15)); });
    }
  };

  t.after(async () => {
    await act(async () => {
      dom.window.dispatchEvent(new dom.window.Event('pagehide'));
      await new Promise(resolve => setTimeout(resolve, 30));
    });
    hook.deregister();
    globalThis.fetch = priorFetch;
    for (const [key, desc] of priorGlobals) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  });

  // Boot at root #/chat -> navigate to Library (#/library?view=materials)
  await act(async () => { await import('../src/boot'); });
  await until(() => d.querySelector('.content')?.getAttribute('data-session') === 'ready', 'session ready');
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'ask', 'chat root');

  const libraryNav = d.querySelector<HTMLButtonElement>('button[data-nav-item="library"]');
  assert.ok(libraryNav, 'library nav button');
  await act(async () => { libraryNav.click(); });
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'archive', 'archive mounted');
  await until(() => Boolean(d.querySelector<HTMLButtonElement>(`button.library-record[data-reference="${materialRef}"]`)), 'material row renders');

  // Scroll Library list down (676px), focus and tap material -> enters obscured Archive detail (replaceState)
  const historyBeforeSelect = dom.window.history.length;
  scrollY = 676;
  const materialRow = d.querySelector<HTMLButtonElement>(`button.library-record[data-reference="${materialRef}"]`)!;
  materialRow.focus();
  await act(async () => { materialRow.click(); });
  await until(() => d.querySelector('.library-browser')?.classList.contains('has-selection') === true, 'Archive detail opened');
  await until(() => Boolean(d.querySelector('.library-detail .evidence-back')), 'detail UI back button rendered');
  assert.equal(d.querySelector<HTMLElement>('.library-master')!.hidden, true, 'Archive detail obscures Library list');
  assert.equal(dom.window.history.length, historyBeforeSelect, 'Archive selection preserves replaceState contract (does not push extra browser history entry)');
  assert.equal(scrollY, 0, 'opening detail scrolls reader to top');

  // Simulate live fold/refold & rotation while viewing Material Detail
  for (const width of [402, 840, 402]) {
    innerWidth = width;
    await act(async () => { dom.window.dispatchEvent(new dom.window.Event('resize')); });
  }
  assert.equal(d.querySelector('.library-browser')?.classList.contains('has-selection'), true, 'detail survives fold/rotate');

  // Priority control 1: QuickNoteDialog opened on top of Material Detail closes FIRST
  const quickNoteBtn = d.querySelector<HTMLButtonElement>('button.quick-note')!;
  await act(async () => { quickNoteBtn.click(); });
  await until(() => Boolean(d.querySelector('.quick-note-dialog')), 'QuickNoteDialog opens over detail');
  assert.equal(await nativeTapBack(), 'web-handled', 'Back closes QuickNoteDialog before Material Detail');
  await until(() => !d.querySelector('.quick-note-dialog'), 'QuickNoteDialog closed');
  assert.equal(d.querySelector('.library-browser')?.classList.contains('has-selection'), true, 'Material Detail stays open after closing QuickNoteDialog');

  // Priority control 2: Top-level EvidenceDialog overlay (?evidence=...) opened on top of Material Detail closes FIRST
  const detailHash = dom.window.location.hash;
  await act(async () => {
    dom.window.history.pushState({ moteEvidenceReturn: detailHash }, '', `${detailHash}&evidence=capture:${captureId}`);
    dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange'));
  });
  await until(() => Boolean(d.querySelector('.evidence-reader-backdrop')), 'EvidenceDialog overlay opens over Material Detail');
  assert.equal(await nativeTapBack(), 'web-handled', 'Back closes EvidenceDialog overlay before Material Detail');
  await until(() => !d.querySelector('.evidence-reader-backdrop'), 'EvidenceDialog overlay closed');
  await until(() => dom.window.location.hash === detailHash, 'closing EvidenceDialog overlay settles back to detail hash');
  assert.equal(d.querySelector('.library-browser')?.classList.contains('has-selection'), true, 'Material Detail remains open after closing overlay');

  // Priority control 3: ReaderDetails modal dialog inside Material Detail closes BEFORE Material Detail
  await until(() => Boolean(d.querySelector<HTMLButtonElement>('.library-detail button.reader-details-trigger')), 'ReaderDetails trigger rendered');
  const detailsTrigger = d.querySelector<HTMLButtonElement>('.library-detail button.reader-details-trigger')!;
  await act(async () => { detailsTrigger.click(); });
  await until(() => Boolean(d.querySelector('.reader-details-backdrop:not([hidden])')), 'ReaderDetails modal opens');
  assert.equal(await nativeTapBack(), 'web-handled', 'Back closes ReaderDetails modal before Material Detail');
  await until(() => !d.querySelector('.reader-details-backdrop:not([hidden])'), 'ReaderDetails modal closed');
  assert.equal(d.querySelector('.library-browser')?.classList.contains('has-selection'), true, 'Material Detail stays open after closing ReaderDetails');

  // FINAL16 defect: native Back from obscured Material Detail must mirror UI Back -> return to Library with previous scroll (676)
  assert.equal(await nativeTapBack(), 'web-handled', 'native Back from obscured Material Detail must mirror UI back instead of skipping Library');
  await until(() => d.querySelector('.library-browser')?.classList.contains('has-selection') === false, 'Archive detail closed back to Library list');
  assert.equal(d.querySelector('.content')?.getAttribute('data-page'), 'archive', 'must stay on Library page after closing detail');
  assert.equal(d.querySelector<HTMLElement>('.library-master')!.hidden, false, 'Library list becomes visible again');
  assert.equal(new URLSearchParams(dom.window.location.hash.split('?')[1] ?? '').has('selected'), false, 'selected param cleared from URL');
  assert.equal(scrollY, 676, 'returning to Library restores previous scroll position');
  assert.equal(d.activeElement, materialRow, 'returning to Library restores opener focus');

  // Next legitimate Back unwinds Library -> Chat via native canGoBack/goBack
  assert.equal(await nativeTapBack(), 'native-goBack', 'second Back unwinds Library -> Chat via native canGoBack');
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'ask', 'returned to Chat');

  // Final Back at root #/chat (with forward stack history.length > 1) exits cleanly to native without trapping
  assert.ok(dom.window.history.length > 1);
  assert.equal(nativeCanGoBack(), false);
  assert.equal(await nativeTapBack(), 'native-dismiss', 'root #/chat exits natively without trap');

  // Control: wide side-by-side layout (master NOT obscured) does NOT intercept native Back
  await act(async () => { libraryNav.click(); });
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'archive', 're-entered Library');
  const row2 = d.querySelector<HTMLButtonElement>(`button.library-record[data-reference="${materialRef}"]`)!;
  await act(async () => { row2.click(); });
  await until(() => d.querySelector('.library-browser')?.classList.contains('has-selection') === true, 're-opened detail');
  const masterEl = d.querySelector<HTMLElement>('.library-browser.has-selection > .library-master')!;
  masterEl.hidden = false;
  masterEl.style.display = 'block';
  assert.equal(await nativeTapBack(), 'native-goBack', 'when master list is visible side-by-side, native Back delegates directly to browser history');
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'ask', 'side-by-side Back returned directly to Chat');

  // Control: ordinary browser history.back() from Archive detail (replaceState) & unmount cleanup when leaving Library to Settings
  await act(async () => { libraryNav.click(); });
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'archive', 'entered Library for browser control');
  const row3 = d.querySelector<HTMLButtonElement>(`button.library-record[data-reference="${materialRef}"]`)!;
  await act(async () => { row3.click(); });
  await until(() => d.querySelector('.library-browser')?.classList.contains('has-selection') === true, 'detail opened for browser control');
  const settingsNav = d.querySelector<HTMLButtonElement>('button[data-nav-item="settings"]')!;
  await act(async () => { settingsNav.click(); });
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'about', 'navigated to Settings (page=about) while detail was open');
  assert.equal(await nativeTapBack(), 'native-goBack', 'unmounted Archive does not leak stale page back handler onto Settings');
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'archive', 'back from Settings returns to Library');
  // Ordinary browser history.back() still traverses directly back to Chat (replaceState contract unaltered)
  await act(async () => { dom.window.history.back(); });
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'ask', 'ordinary browser history.back() remains unaltered');
});
