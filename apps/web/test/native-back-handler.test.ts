import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { act } from 'react';
import { JSDOM } from 'jsdom';

const chatId = '10000000-0000-4000-8000-000000000001';
const captureId = '10000000-0000-4000-8000-000000000010';
const at = '2026-11-21T00:00:00.000Z';

test('W5 real main.tsx __moteHandleBack delegates history to native canGoBack/dismiss, handles history.length>1 at root, and preserves modal/reader priority and browser history', { timeout: 30_000 }, async t => {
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
      : key === '__MOTE_WEB_VERSION__' ? 'generated-w5-back'
      : key === 'IS_REACT_ACT_ENVIRONMENT' ? true
      : (dom.window as unknown as Record<string, unknown>)[key];
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {}, scrollIntoView() {} });
  dom.window.scrollTo = () => {};
  Object.defineProperty(dom.window, 'matchMedia', {
    value: () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} }),
    configurable: true,
  });
  dom.window.localStorage.setItem('mote.language', 'zh-CN');
  let rejectAuth = false;
  dom.window.moteNative = {
    platform: 'ios',
    version: '1.0',
    getAuthConfig: () => rejectAuth ? null : ({ token: 'generated-w5-native-owner', baseUrl: 'http://localhost' }),
  };

  // Mirror real WKWebView/Android WebView backForwardList index alongside jsdom history
  let historyIndex = 0;
  let jsBackCalls = 0;
  let inNativeHistoryMove = false;
  const origPushState = dom.window.history.pushState.bind(dom.window.history);
  const origBack = dom.window.history.back.bind(dom.window.history);
  const origForward = dom.window.history.forward.bind(dom.window.history);

  dom.window.history.pushState = (data: unknown, unused: string, url?: string | URL | null) => {
    origPushState(data, unused, url);
    historyIndex++;
  };
  dom.window.history.back = () => {
    if (!inNativeHistoryMove) jsBackCalls++;
    if (historyIndex > 0) historyIndex--;
    origBack();
  };
  dom.window.history.forward = () => {
    if (historyIndex + 1 < dom.window.history.length) historyIndex++;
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
      inNativeHistoryMove = true;
      try {
        await act(async () => { dom.window.history.back(); });
      } finally {
        inNativeHistoryMove = false;
      }
      return 'native-goBack';
    }
    return 'native-dismiss';
  };

  const statusPayload = {
    profile: 'generated-w5',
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
  const capturePayload = {
    id: captureId,
    deviceId: 'generated-device',
    deviceName: 'Generated device',
    platform: 'ios',
    capturedAt: at,
    source: 'note',
    appName: 'Generated note',
    windowTitle: 'Generated back-handler evidence',
    durationMs: 0,
    hasImage: false,
    ocr: { status: 'not_applicable' },
    ocrText: 'Generated evidence body text',
    textPreview: 'Generated evidence body text',
    blobHash: null,
    indexingStatus: 'text_ready',
    privacy: { redacted: false, mode: 'none' },
    deletion: { available: true, kind: 'capture' },
  };

  const priorFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const raw = String(input);
    const path = raw.startsWith('http://localhost') ? raw.slice('http://localhost'.length) : raw;
    const json = (value: unknown, statusCode = 200) =>
      new Response(JSON.stringify(value), { status: statusCode, headers: { 'content-type': 'application/json' } });
    if (rejectAuth) return json({ error: 'unauthorized' }, 401);
    if (path === '/api/nav-state') return json(navPayload);
    if (path === '/api/status') return json(statusPayload);
    if (path === '/api/devices') return json({ items: [] });
    if (path === '/api/features') return json({ schemaVersion: 1, revision: 1, features: [], capabilities: [] });
    if (path === '/api/configuration') return json({ domains: [] });
    if (path.startsWith('/api/operations/changes?')) return json({ cursor: 1, ids: [], reset: false, hasMore: false });
    if (path === '/api/conversations/main') return json({ id: chatId });
    if (path === `/api/conversations/${chatId}`) {
      return json({ id: chatId, title: '', createdAt: at, updatedAt: at, turnCount: 0, scope: {}, status: 'completed', revision: 1, nextCursor: null, turns: [] });
    }
    if (path === `/api/conversations/${chatId}/assistant-tasks`) return json({ items: [] });
    if (path === `/api/capture-browser/${captureId}` || path === `/api/captures/${captureId}`) return json(capturePayload);
    if (path.startsWith('/api/library/browse')) return json({ schemaVersion: 1, types: [], sources: [], items: [], nextCursor: null });
    if (path === '/api/model-settings') return json({ version: 1, revision: 1, profiles: [], defaults: {}, defaultModels: {} });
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
      assert.ok(Date.now() < deadline, `real main.tsx did not settle: ${label}`);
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

  await act(async () => { await import('../src/boot'); });
  await until(() => d.querySelector('.content')?.getAttribute('data-session') === 'ready', 'session ready');
  await until(() => typeof dom.window.__moteHandleBack === 'function', '__moteHandleBack registered');
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'ask', 'chat page mounted (id=ask)');

  // 1. At root #/chat (history.length === 1), native back must not be intercepted -> native dismisses
  assert.equal(dom.window.history.length, 1);
  assert.equal(await nativeTapBack(), 'native-dismiss', 'initial root #/chat delegates directly to native dismiss');
  assert.equal(jsBackCalls, 0);

  // 2. Modal & reader priority controls: QuickNote on top of EvidenceReader closes QuickNote first, then Reader
  await act(async () => {
    dom.window.history.pushState({ moteEvidenceReturn: '#/chat' }, '', `#/chat?evidence=capture:${captureId}`);
    dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange'));
  });
  await until(() => Boolean(d.querySelector('.evidence-reader')), 'EvidenceDialog opens');

  const quickNoteBtn = d.querySelector<HTMLButtonElement>('button.quick-note');
  assert.ok(quickNoteBtn, 'quick-note button rendered in shell topbar');
  await act(async () => { quickNoteBtn.click(); });
  await until(() => Boolean(d.querySelector('.quick-note-dialog')), 'QuickNoteDialog opens over reader');

  assert.equal(await nativeTapBack(), 'web-handled', 'QuickNoteDialog takes priority over EvidenceDialog on back');
  await until(() => !d.querySelector('.quick-note-dialog'), 'QuickNoteDialog closes');
  assert.ok(d.querySelector('.evidence-reader'), 'EvidenceDialog remains open after QuickNoteDialog closes');

  assert.equal(await nativeTapBack(), 'web-handled', 'EvidenceDialog handles back when open');
  await until(() => !d.querySelector('.evidence-reader'), 'EvidenceDialog closes');
  await until(() => dom.window.location.hash === '#/chat', 'closing reader returns to #/chat');

  // After closing reader, we are back at root #/chat (page=ask, canGoBack=false) with history.length > 1 (forward stack)
  assert.ok(dom.window.history.length > 1, 'history.length remains > 1 after closing reader due to forward stack');
  assert.equal(nativeCanGoBack(), false, 'native canGoBack is false at root #/chat');
  jsBackCalls = 0;
  assert.equal(await nativeTapBack(), 'native-dismiss', 'root #/chat with history.length > 1 must delegate to native dismiss instead of trapping');
  assert.equal(jsBackCalls, 0);

  // 3. LIVE10 reproduction: Chat (#/chat, page=ask) -> Library (#/library?view=materials) -> back -> root dismiss
  const libraryBtn = d.querySelector<HTMLButtonElement>('button[data-nav-item="library"]');
  assert.ok(libraryBtn, 'library nav button rendered');
  await act(async () => { libraryBtn.click(); });
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'archive', 'navigated to archive/library');
  assert.ok(dom.window.history.length > 1, 'history.length > 1 after in-app navigation');
  assert.equal(nativeCanGoBack(), true, 'native host sees canGoBack === true on Library');

  jsBackCalls = 0;
  // On Library, __moteHandleBack returns false so native host performs canGoBack -> goBack()
  assert.equal(await nativeTapBack(), 'native-goBack', 'in-app Library back delegates to native canGoBack/goBack');
  assert.equal(jsBackCalls, 0, 'Web __moteHandleBack must not bypass native canGoBack with window.history.back()');
  await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'ask', 'native goBack returned to chat (page=ask)');

  // Now at root #/chat (index 0, canGoBack === false) while window.history.length is STILL > 1 (forward stack holds Library)
  assert.ok(dom.window.history.length > 1, 'window.history.length stays > 1 due to forward stack');
  assert.equal(nativeCanGoBack(), false, 'native host sees canGoBack === false at root');
  assert.equal(await nativeTapBack(), 'native-dismiss', 'root #/chat with history.length > 1 must return false so native dismisses');
  assert.equal(jsBackCalls, 0, 'root back must never call no-op window.history.back()');

  // 4. Control: ordinary browser forward/back navigation remains completely intact
  inNativeHistoryMove = true;
  try {
    await act(async () => { dom.window.history.forward(); });
    await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'archive', 'ordinary browser forward reaches library');
    await act(async () => { dom.window.history.back(); });
    await until(() => d.querySelector('.content')?.getAttribute('data-page') === 'ask', 'ordinary browser back returns to chat');
  } finally {
    inNativeHistoryMove = false;
  }

  // 5. Control: LoginDialog (showConnect) consumes back before native dismiss, and signed-out back delegates to native
  rejectAuth = true;
  await act(async () => {
    dom.window.location.hash = '#/activity';
    dom.window.dispatchEvent(new dom.window.HashChangeEvent('hashchange'));
  });
  await until(() => Boolean(d.querySelector('.connect-modal')), 'LoginDialog (showConnect) opens on 401');
  assert.equal(await nativeTapBack(), 'web-handled', 'LoginDialog consumes native back');
  await until(() => !d.querySelector('.connect-modal'), 'LoginDialog closes on back');
  // Once LoginDialog is closed, next back delegates to native (not trapped by history.length > 1)
  assert.equal(await nativeTapBack(), nativeCanGoBack() ? 'native-goBack' : 'native-dismiss', 'after closing LoginDialog, back delegates to native');
});
