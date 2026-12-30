import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { configureLocale } from '@mote/shared/i18n';
import { PresentationSurface } from '../src/presentation';
import { WorkspaceMenu, WorkspaceSidebar } from '../src/WorkspaceSidebar';
import type { WorkspaceNavItem } from '../src/navigation';
import { TimeAllocationPage } from '../src/plugins/time-allocation/TimeAllocationPage';
import { BrowsingFootprintPage } from '../src/plugins/browsing-footprint/BrowsingFootprintPage';
import { ClimateMapPage } from '../src/plugins/climate-map/ClimateMapPage';
import type { Api } from '../src/api';
import { at, chatDom, chatId, chatPath, generatedApi, turnId } from './fixtures/chat-dom';

configureLocale(() => 'zh-CN');

const srcDir = resolve(fileURLToPath(new URL('../src', import.meta.url)));
const readSrc = (rel: string) => readFileSync(resolve(srcDir, rel), 'utf8');

/** Extracts the balanced bodies of all `@media (<query>) { ... }` blocks matching `queryPattern`. */
function mediaBlocks(css: string, queryPattern: RegExp): string {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  const out: string[] = [];
  const re = /@media\s*([^{]+)\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(clean))) {
    const query = m[1]!.trim().replace(/^\(|\)$/g, '').trim();
    if (!queryPattern.test(query)) continue;
    let i = m.index + m[0].length;
    let depth = 1;
    const start = i;
    while (i < clean.length && depth > 0) {
      if (clean[i] === '{') depth++;
      else if (clean[i] === '}') depth--;
      i++;
    }
    out.push(clean.slice(start, i - 1));
  }
  return out.join('\n');
}

/** Computes CSS Selectors Level 4 specificity (a, b, c) for a single selector, treating :where(...) as (0, 0, 0). */
function selectorSpecificity(selector: string): [number, number, number] {
  let stripped = selector.trim();
  while (/:where\([^()]*\)/.test(stripped)) stripped = stripped.replace(/:where\([^()]*\)/g, '');
  stripped = stripped.replace(/:(?:is|not|has)\(([^()]*)\)/g, ' $1 ');
  const ids = (stripped.match(/#[A-Za-z_-][\w-]*/g) ?? []).length;
  const withoutIds = stripped.replace(/#[A-Za-z_-][\w-]*/g, '');
  const attrs = (withoutIds.match(/\[[^\]]+\]/g) ?? []).length;
  const classes = (withoutIds.replace(/\[[^\]]+\]/g, '').match(/\.[A-Za-z_-][\w-]*/g) ?? []).length;
  const pseudoClasses = (withoutIds.replace(/\[[^\]]+\]/g, '').match(/(?<!:):[A-Za-z_-][\w-]*/g) ?? []).length;
  const types = (withoutIds
    .replace(/\[[^\]]+\]/g, ' ')
    .replace(/\.[A-Za-z_-][\w-]*/g, ' ')
    .replace(/:{1,2}[A-Za-z_-][\w-]*/g, ' ')
    .match(/\b[A-Za-z][A-Za-z0-9-]*/g) ?? []).length;
  return [ids, attrs + classes + pseudoClasses, types];
}

function compareSpecificity(a: [number, number, number], b: [number, number, number]): number {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

/** Asserts that `css` declares an exact selector rule whose body matches `bodyPattern`. */
function assertCssRule(css: string, selector: string, bodyPattern: RegExp, label?: string) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+');
  const re = new RegExp(`(?:^|[},;\\s])${escaped}\\s*\\{([^}]*)\\}`, 'gm');
  const matches = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(re)];
  assert.ok(matches.length > 0, `${label ?? selector}: rule not found`);
  assert.ok(
    matches.some(m => bodyPattern.test(m[1]!)),
    `${label ?? selector}: unexpected declaration body`,
  );
}

let activeUnmount: (() => Promise<void>) | null = null;

async function mountShell(
  t: TestContext,
  opts: {
    embed?: 'mobile' | 'shell';
    page: string;
    content: React.ReactNode;
    withEvidenceReader?: boolean;
    groups?: { daily: WorkspaceNavItem[]; manage: WorkspaceNavItem[] };
  },
) {
  if (activeUnmount) await activeUnmount();
  const dom = new JSDOM('<!doctype html><html><head></head><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  Object.defineProperty(dom.window, 'matchMedia', {
    value: () => ({ matches: false, media: '', addEventListener() {}, removeEventListener() {} }),
    configurable: true,
  });
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
  const d = dom.window.document;
  if (opts.embed) d.documentElement.dataset.embed = opts.embed;
  const globals = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: d,
    HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage,
    sessionStorage: dom.window.sessionStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    globals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const root = createRoot(d.querySelector('#root')!);
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    if (activeUnmount === close) activeUnmount = null;
    await act(async () => root.unmount());
    for (const [key, value] of globals) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  };
  activeUnmount = close;
  t.after(close);

  const mobileEmbed = opts.embed === 'mobile';
  const navGroups: { daily: WorkspaceNavItem[]; manage: WorkspaceNavItem[] } = opts.groups ?? { daily: [], manage: [] };
  const dummyApi = { request: async () => ({}) } as unknown as Api;

  await act(async () => {
    root.render(
      React.createElement(
        React.Fragment,
        null,
        React.createElement(
          PresentationSurface,
          {
            navigation: () =>
              !mobileEmbed
                ? React.createElement(WorkspaceSidebar, { groups: navGroups, page: opts.page as never, onPage: () => {}, api: dummyApi })
                : null,
            toolbar: !mobileEmbed
              ? React.createElement(
                  'header',
                  { className: 'topbar' },
                  React.createElement(WorkspaceMenu, {
                    groups: navGroups,
                    page: opts.page as never,
                    onPage: () => true,
                    pageLabel: 'Mote',
                    api: dummyApi,
                  }),
                  React.createElement('span', { className: 'breadcrumb' }, React.createElement('strong', null, 'Mote')),
                  React.createElement(
                    'div',
                    { className: 'topbar-actions' },
                    React.createElement('div', { className: 'global-retrieval' }, React.createElement('input', { type: 'search', 'aria-label': '搜索' })),
                    React.createElement('button', { type: 'button', className: 'button quick-note' }, '记录'),
                  ),
                )
              : null,
            footer: null,
          },
          React.createElement(
            'div',
            { 'data-page': opts.page, 'data-session': 'ready', className: 'content' },
            React.createElement('div', { className: 'workspace-tools' }, React.createElement('div', { className: 'workspace-range' })),
            opts.content,
          ),
        ),
        opts.withEvidenceReader
          ? React.createElement(
              'div',
              { className: 'modal-backdrop evidence-reader-backdrop' },
              React.createElement(
                'section',
                { className: 'modal evidence-modal evidence-reader' },
                React.createElement('div', { className: 'evidence-dock' }, React.createElement('a', { className: 'evidence-ask' }, 'Ask')),
              ),
            )
          : null,
      ),
    );
  });

  const inlineCss = () => [...d.querySelectorAll('style')].map(el => el.textContent ?? '').join('\n');
  const el = <T extends Element = Element>(selector: string): T => {
    const node = d.querySelector<T>(selector);
    assert.ok(node, `Missing rendered element: ${selector}`);
    return node;
  };
  return { d, el, inlineCss };
}

test('Control: desktop and standard mobile (no data-embed) keep existing layout rules and never match embedded overrides', async t => {
  const styles = readSrc('styles.css');
  const workspace = readSrc('workspace.css');
  const chat = readSrc('chat-page.css');

  // Existing desktop & standard mobile rules stay intact
  assertCssRule(workspace, '.app-shell[data-navigation] .content[data-page=archive]', /padding:\s*34px 42px 70px/);
  assertCssRule(mediaBlocks(workspace, /^max-width:\s*560px$/), '.app-shell[data-navigation] .content[data-page=archive]', /padding:\s*27px 20px 60px/);
  assertCssRule(styles, '.evidence-reader-backdrop', /top:\s*61px;[\s\S]*left:\s*var\(--mote-sidebar-width\)/);
  assertCssRule(mediaBlocks(styles, /^max-width:\s*760px$/), '.evidence-reader-backdrop', /left:\s*0;\s*top:\s*65px/);
  assertCssRule(styles, '.connect-modal', /width:\s*min\(440px,\s*100%\)/);
  assertCssRule(mediaBlocks(styles, /^max-width:\s*760px$/), '.connect-modal', /width:\s*min\(425px,\s*100%\)/);
  assertCssRule(chat, '.chat-page.conversation-layout', /height:\s*max\(380px,\s*calc\(100dvh - 61px\)\)/);
  assertCssRule(mediaBlocks(chat, /^max-width:\s*760px$/), '.chat-page.conversation-layout', /height:\s*max\(350px,\s*calc\(100dvh - 65px\)\)/);
  assertCssRule(chat, '.chat-page .chat-compose-form textarea', /var\(--mote-font-body\)/, 'desktop fine-pointer textarea keeps body token');
  assertCssRule(chat, '.chat-composer-area', /padding-block:\s*10px max\(24px,\s*env\(safe-area-inset-bottom\)\)/);

  // Real non-embedded DOM never matches embedded selectors
  const normal = await mountShell(t, {
    page: 'ask',
    withEvidenceReader: true,
    content: React.createElement('section', { className: 'conversation-layout chat-page' }),
  });
  assert.equal(normal.el('.content').matches(':root[data-embed="mobile"] .app-shell[data-navigation] > .main .content:not(:has(> .chat-page))'), false);
  assert.equal(normal.el('.evidence-reader-backdrop').matches(':root[data-embed="mobile"] .evidence-reader-backdrop'), false);
  assert.equal(normal.el('.chat-page').matches(':root[data-embed] .chat-page.conversation-layout'), false);
  assert.equal(normal.d.documentElement.matches(':root[data-embed="shell"]:has(.app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar)'), false);
});

test('W1: embed=mobile targets real PresentationSurface portal outlet, overrides !important gutters, and prevents double padding', async t => {
  const styles = readSrc('styles.css');
  const spendingCss = readSrc('plugins/spending-ledger/spending-ledger.css');

  // Dead pre-fix selectors must not return
  assert.doesNotMatch(styles, /:root\[data-embed="mobile"\]\s*\.app-shell\s*\{\s*grid-template-columns:/);
  assert.doesNotMatch(styles, /:root\[data-embed="mobile"\]\s*\.app-shell\s*>\s*\.main\s*>\s*\.content\b/);

  // Real selector contracts (using max() so host pre-padded env==0 never double-pads)
  const mainSel = ':root[data-embed="mobile"] .app-shell[data-navigation] > .main';
  const contentSel = ':root[data-embed="mobile"] .app-shell[data-navigation] > .main .content:not(:has(> .chat-page))';
  assertCssRule(styles, mainSel, /width:\s*100%;\s*margin-left:\s*0/);
  assertCssRule(
    styles,
    contentSel,
    /padding:\s*max\(14px,\s*env\(safe-area-inset-top\)\)\s+max\(16px,\s*env\(safe-area-inset-right\)\)\s+max\(28px,\s*env\(safe-area-inset-bottom\)\)\s+max\(16px,\s*env\(safe-area-inset-left\)\)\s*!important;\s*max-width:\s*100%\s*!important/,
  );
  assertCssRule(
    mediaBlocks(styles, /^min-width:\s*761px$/),
    contentSel,
    /padding:\s*max\(16px,\s*env\(safe-area-inset-top\)\)\s+max\(24px,\s*env\(safe-area-inset-right\)\)\s+max\(32px,\s*env\(safe-area-inset-bottom\)\)\s+max\(24px,\s*env\(safe-area-inset-left\)\)\s*!important/,
  );
  assertCssRule(spendingCss, ':root[data-embed="mobile"] .spending-plugin-page', /padding:\s*0 0 24px/);

  // Verify selectors against actual rendered PresentationSurface portal DOM
  const ext = await mountShell(t, { embed: 'mobile', page: 'extensions', content: React.createElement('div', null, 'extensions') });
  assert.equal(ext.d.querySelector('.app-shell > .main > .content'), null, 'PresentationSurface wraps .content inside .presentation-content-outlet > div');
  assert.ok(ext.d.querySelector('.app-shell > .main > .presentation-content-outlet > div > .content'));
  assert.equal(ext.el('.main').matches(mainSel), true);
  assert.equal(ext.el('.content').matches(contentSel), true);

  // Chat .content[data-page="ask"]:has(> .chat-page) must remain excluded so padding:0 !important stays intact
  const chat = await mountShell(t, {
    embed: 'mobile',
    page: 'ask',
    content: React.createElement('section', { className: 'conversation-layout chat-page' }),
  });
  assert.equal(chat.el('.content').matches(contentSel), false);
  assert.equal(chat.el('.content').matches('.content[data-page="ask"]:has(> .chat-page)'), true);

  // Real TimeAllocationPage & BrowsingFootprintPage remove inner horizontal/top double padding in embed=mobile
  const pendingApi = { request: async () => new Promise(() => {}), raw: async () => new Promise(() => {}) } as unknown as Api;
  const ta = await mountShell(t, { embed: 'mobile', page: 'timeAllocation', content: React.createElement(TimeAllocationPage, { api: pendingApi }) });
  assertCssRule(ta.inlineCss(), ':root[data-embed="mobile"] .time-plugin-page', /padding:\s*0 0 24px/);
  assert.equal(ta.el('.time-plugin-page').matches(':root[data-embed="mobile"] .time-plugin-page'), true);

  const bf = await mountShell(t, {
    embed: 'mobile',
    page: 'browsingFootprint',
    content: React.createElement(BrowsingFootprintPage, { api: pendingApi, onOpen: () => {} }),
  });
  assertCssRule(bf.inlineCss(), ':root[data-embed="mobile"] .insight-plugin-page', /padding:\s*0 0 24px/);
  assert.equal(bf.el('.insight-plugin-page').matches(':root[data-embed="mobile"] .insight-plugin-page'), true);
});

test('W2: EvidenceReader fills embed=mobile viewport without top/left gaps, honors dock safe-area, and tracks embed=shell rail/topbar insets', async t => {
  const styles = readSrc('styles.css');
  const mobileBackdropSel = ':root[data-embed="mobile"] .evidence-reader-backdrop';
  const shellBackdropSel = ':root[data-embed="shell"] .evidence-reader-backdrop';

  assertCssRule(
    styles,
    mobileBackdropSel,
    /top:\s*0;\s*left:\s*0;\s*padding:\s*max\(16px,\s*env\(safe-area-inset-top\)\)\s+max\(16px,\s*env\(safe-area-inset-right\)\)\s+0\s+max\(16px,\s*env\(safe-area-inset-left\)\)/,
  );
  assertCssRule(
    mediaBlocks(styles, /^min-width:\s*761px$/),
    mobileBackdropSel,
    /padding:\s*max\(20px,\s*env\(safe-area-inset-top\)\)\s+max\(24px,\s*env\(safe-area-inset-right\)\)\s+0\s+max\(24px,\s*env\(safe-area-inset-left\)\)/,
  );
  assertCssRule(styles, '.evidence-dock', /padding:\s*12px 0 max\(16px,\s*env\(safe-area-inset-bottom\)\)/);
  assertCssRule(
    mediaBlocks(styles, /^min-width:\s*761px$/),
    shellBackdropSel,
    /top:\s*calc\(61px \+ max\(0px,\s*env\(safe-area-inset-top\) - 10px\)\);[\s\S]*padding-right:\s*max\(42px,\s*env\(safe-area-inset-right\)\)/,
  );
  assertCssRule(
    mediaBlocks(styles, /^max-width:\s*760px$/),
    shellBackdropSel,
    /top:\s*calc\(65px \+ max\(0px,\s*env\(safe-area-inset-top\) - 12px\)\)/,
  );

  const mobile = await mountShell(t, { embed: 'mobile', page: 'archive', withEvidenceReader: true, content: React.createElement('div') });
  assert.equal(mobile.d.querySelector('.workspace-sidebar'), null);
  assert.equal(mobile.d.querySelector('.topbar'), null);
  assert.equal(mobile.el('.evidence-reader-backdrop').matches(mobileBackdropSel), true);
  assert.equal(mobile.el('.evidence-reader-backdrop').matches(shellBackdropSel), false);

  const shell = await mountShell(t, { embed: 'shell', page: 'archive', withEvidenceReader: true, content: React.createElement('div') });
  assert.equal(shell.el('.evidence-reader-backdrop').matches(shellBackdropSel), true);
  const railVarSel = ':root[data-embed="shell"]:has(.app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar)';
  const railPadSel = ':root[data-embed="shell"] .app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar';
  const sidebarWide = mediaBlocks(shell.inlineCss(), /^min-width:\s*761px$/);
  assertCssRule(sidebarWide, railVarSel, /--workspace-rail-width:\s*calc\(72px \+ env\(safe-area-inset-left\)\)/);
  assertCssRule(
    sidebarWide,
    railPadSel,
    /padding:\s*max\(16px,\s*env\(safe-area-inset-top\)\)\s+6px\s+max\(16px,\s*env\(safe-area-inset-bottom\)\)\s+calc\(6px \+ env\(safe-area-inset-left\)\)/,
  );
  assert.equal(shell.d.documentElement.matches(railVarSel), true);
  assert.equal(shell.el('.workspace-sidebar').matches(railPadSel), true);
});

test('W3a: embedded chat replaces fixed 350/380px height floor with flex height chain and keeps short-height/touch ergonomics', async t => {
  const chat = readSrc('chat-page.css');

  // Embedded override must appear after @media (max-width: 760px) floor rule and never clip .main dropdowns
  const mobileFloorIdx = chat.indexOf('height: max(350px, calc(100dvh - 65px))');
  const embedFlexIdx = chat.indexOf(':root[data-embed] .chat-page.conversation-layout');
  assert.ok(mobileFloorIdx >= 0 && embedFlexIdx > mobileFloorIdx, 'embedded flex height must override mobile floor');

  const shellSel = ':root[data-embed] .app-shell[data-navigation]:has(.chat-page)';
  const mainSel = ':root[data-embed] .app-shell[data-navigation]:has(.chat-page) > .main';
  const topbarSel = ':root[data-embed] .app-shell[data-navigation]:has(.chat-page) > .main > .topbar';
  const nonChatSel = ':root[data-embed] .app-shell[data-navigation]:has(.chat-page) .content[data-page="ask"]:has(> .chat-page) > :not(.chat-page)';
  const chatSel = ':root[data-embed] .chat-page.conversation-layout';

  assertCssRule(chat, shellSel, /height:\s*100dvh;\s*min-height:\s*0/);
  assertCssRule(chat, mainSel, /height:\s*100%;\s*min-height:\s*0/);
  assert.doesNotMatch(
    chat.match(/:root\[data-embed\] \.app-shell\[data-navigation\]:has\(\.chat-page\) > \.main\s*\{([^}]*)\}/)?.[1] ?? '',
    /overflow\s*:\s*hidden/,
    '.main must not clip .shell-mobile-menu dropdown',
  );
  assertCssRule(chat, topbarSel, /flex:\s*none/);
  assertCssRule(chat, nonChatSel, /flex:\s*none/);
  assertCssRule(chat, chatSel, /height:\s*auto;\s*flex:\s*1;\s*min-height:\s*0/);
  assertCssRule(chat, '.chat-add-panel', /max-height:\s*calc\(100dvh - 120px\);[\s\S]*overflow-y:\s*auto/);
  assertCssRule(mediaBlocks(chat, /^pointer:\s*coarse$/), '.chat-page .chat-compose-form textarea', /font-size:\s*16px/);

  const shortHeight = mediaBlocks(chat, /^max-height:\s*480px$/);
  assertCssRule(shortHeight, ':root[data-embed] .chat-header', /min-height:\s*38px/);
  assertCssRule(shortHeight, ':root[data-embed] .chat-page .chat-thread', /padding-block:\s*10px 8px/);
  assertCssRule(shortHeight, ':root[data-embed] .chat-composer-area', /padding-block:\s*6px max\(8px,\s*env\(safe-area-inset-bottom\)\)/);
  assertCssRule(shortHeight, ':root[data-embed] .chat-page .chat-compose-form textarea', /max-height:\s*min\(96px,\s*24dvh\)/);

  // Verify selectors match real rendered DOM in both embed=mobile and embed=shell
  for (const embed of ['mobile', 'shell'] as const) {
    const mounted = await mountShell(t, {
      embed,
      page: 'ask',
      content: React.createElement('section', { className: 'conversation-layout chat-page' }),
    });
    assert.equal(mounted.el('.app-shell').matches(shellSel), true);
    assert.equal(mounted.el('.main').matches(mainSel), true);
    assert.equal(mounted.el('.presentation-content-outlet').matches(':root[data-embed] .app-shell[data-navigation]:has(.chat-page) .presentation-content-outlet'), true);
    assert.equal(mounted.el('.presentation-content-outlet > div').matches(':root[data-embed] .app-shell[data-navigation]:has(.chat-page) .presentation-content-outlet > div'), true);
    assert.equal(mounted.el('.content').matches(':root[data-embed] .app-shell[data-navigation]:has(.chat-page) .content[data-page="ask"]:has(> .chat-page)'), true);
    assert.equal(mounted.el('.workspace-tools').matches(nonChatSel), true);
    assert.equal(mounted.el('.chat-page').matches(chatSel), true);
    if (embed === 'shell') assert.equal(mounted.el('.topbar').matches(topbarSel), true);
  }
});

test('W3b: Conversations ResizeObserver observes .chat-viewport vertical shrink (IME open) and preserves mid-thread scroll when scrolled up', async t => {
  const observed = new Map<Element, () => void>();
  const prevRO = globalThis.ResizeObserver;
  class FakeResizeObserver {
    private cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) { this.cb = cb; }
    observe(target: Element) { observed.set(target, () => this.cb([], this as unknown as ResizeObserver)); }
    unobserve(target: Element) { observed.delete(target); }
    disconnect() { observed.clear(); }
  }
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
  t.after(() => { globalThis.ResizeObserver = prevRO; });

  const f = await chatDom(t);
  const api = generatedApi(path => {
    if (path === '/api/conversations/main') return { id: chatId, title: '主对话', updatedAt: at };
    if (path === chatPath()) {
      return {
        id: chatId,
        title: '主对话',
        updatedAt: at,
        turns: [{ id: turnId, question: '今天日程', answer: '下午三点开会', createdAt: at, status: 'completed' }],
      };
    }
    if (path === '/api/assistant/tasks') return { items: [] };
    if (path === '/api/assistant/questions/open') return { items: [] };
    if (path === '/api/models') return { profiles: [], defaultProfileId: null };
    if (path === '/api/onboarding/status') return { active: false };
    return {};
  });
  await f.render(api);
  await f.waitFor(() => f.d.querySelector('article.chat-message'), 'chat message renders');

  const viewport = f.element<HTMLElement>('.chat-viewport');
  const thread = f.element<HTMLElement>('.chat-thread');
  assert.ok(observed.has(thread), 'should observe .chat-thread growth');
  assert.ok(observed.has(viewport), 'should observe .chat-viewport shrink when IME opens or device folds');

  let clientHeight = 600;
  Object.defineProperty(viewport, 'scrollHeight', { value: 1400, configurable: true });
  Object.defineProperty(viewport, 'clientHeight', { get: () => clientHeight, configurable: true });

  // Case 1: At bottom (scrollToBottom=true), IME shrinks viewport 600 -> 220
  viewport.scrollTop = 800;
  await act(async () => { viewport.dispatchEvent(new f.w.Event('scroll')); });
  clientHeight = 220;
  await act(async () => { observed.get(viewport)!(); });
  assert.equal(viewport.scrollTop, 1400, 'should keep latest turn pinned at bottom after IME shrinks .chat-viewport');

  // Case 2: Scrolled up reading older messages (scrollToBottom=false), IME shrinks viewport
  clientHeight = 600;
  viewport.scrollTop = 180;
  await act(async () => { viewport.dispatchEvent(new f.w.Event('scroll')); });
  clientHeight = 220;
  await act(async () => { observed.get(viewport)!(); });
  assert.equal(viewport.scrollTop, 180, 'must not yank reader away from earlier turns when scrolled up');

  // Case 3: Repeat transitions (IME close -> fold narrow re-wrap -> IME open/close -> scroll back to bottom -> IME open)
  let scrollHeight = 1400;
  Object.defineProperty(viewport, 'scrollHeight', { get: () => scrollHeight, configurable: true });
  // Stay scrolled up across IME close & unfold unwrap
  clientHeight = 340;
  await act(async () => { observed.get(viewport)!(); });
  assert.equal(viewport.scrollTop, 180, 'IME close must keep scrolled-up reading position');
  scrollHeight = 1300;
  await act(async () => { observed.get(thread)!(); });
  assert.equal(viewport.scrollTop, 180, 'unfold unwrap must keep scrolled-up reading position');
  // Return to bottom, then fold/re-wrap and reopen IME repeatedly
  viewport.scrollTop = 960;
  await act(async () => { viewport.dispatchEvent(new f.w.Event('scroll')); });
  scrollHeight = 1650;
  clientHeight = 340;
  await act(async () => { observed.get(thread)!(); observed.get(viewport)!(); });
  assert.equal(viewport.scrollTop, 1650, 'returning to bottom re-enables pinning on fold re-wrap');
  clientHeight = 180;
  await act(async () => { observed.get(viewport)!(); });
  assert.equal(viewport.scrollTop, 1650, 'second IME open still pins latest turn at bottom');
});

test('Fold overflow & short-height dialogs: shell topbar, insight plugin rows, sticky filters, and dvh modal bounds', async t => {
  const styles = readSrc('styles.css');
  const workspace = readSrc('workspace.css');
  const spendingCss = readSrc('plugins/spending-ledger/spending-ledger.css');

  // embed=shell narrow cover (<=380px) & portrait unfolded (<=760px) fluid topbar
  const narrow760 = mediaBlocks(styles, /^max-width:\s*760px$/);
  const narrow380 = mediaBlocks(styles, /^max-width:\s*380px$/);
  const wide761 = mediaBlocks(styles, /^min-width:\s*761px$/);
  assertCssRule(narrow760, ':root[data-embed="shell"] .app-shell[data-navigation] .topbar-actions', /flex:\s*1 1 auto;\s*width:\s*auto;\s*max-width:\s*420px;\s*min-width:\s*0/);
  assertCssRule(narrow760, ':root[data-embed="shell"] .app-shell[data-navigation] .global-retrieval', /flex:\s*1 1 0;\s*width:\s*auto;\s*min-width:\s*0/);
  assertCssRule(narrow380, ':root[data-embed="shell"] .app-shell[data-navigation] .topbar', /padding-inline:\s*max\(12px,\s*env\(safe-area-inset-left\)\)\s+max\(12px,\s*env\(safe-area-inset-right\)\);\s*gap:\s*8px/);
  assertCssRule(spendingCss, ':root[data-embed="mobile"] .sp-filters', /top:\s*0/);

  // dvh bounds for short / IME-open viewports
  assertCssRule(workspace, '.recording-dialog', /max-height:\s*88dvh/);
  assertCssRule(styles, '.workspace-list', /max-height:\s*calc\(100dvh - 130px\)/);
  assertCssRule(wide761, ':where(:root[data-embed="mobile"]) .workspace-list', /top:\s*14px;\s*max-height:\s*calc\(100dvh - 28px\)/);
  assertCssRule(mediaBlocks(styles, /^min-width:\s*1000px$/), '.evidence-modal', /height:\s*calc\(100dvh - 32px\)/);
  assertCssRule(styles, '.note-composer-actions .note-more-content', /max-height:\s*55dvh/);

  // Verify embed=shell topbar selectors match rendered DOM
  const shell = await mountShell(t, { embed: 'shell', page: 'archive', content: React.createElement('div') });
  assert.equal(shell.el('.topbar-actions').matches(':root[data-embed="shell"] .app-shell[data-navigation] .topbar-actions'), true);
  assert.equal(shell.el('.global-retrieval').matches(':root[data-embed="shell"] .app-shell[data-navigation] .global-retrieval'), true);

  // Real TimeAllocationPage, BrowsingFootprintPage, and ClimateMapPage inline style contracts
  const pendingApi = { request: async () => new Promise(() => {}), raw: async () => new Promise(() => {}) } as unknown as Api;
  const ta = await mountShell(t, { embed: 'mobile', page: 'timeAllocation', content: React.createElement(TimeAllocationPage, { api: pendingApi }) });
  assertCssRule(ta.inlineCss(), '.ta-row', /flex-wrap:\s*wrap/);
  assertCssRule(ta.inlineCss(), '.ta-controls input, .ta-row select', /min-width:\s*0;\s*max-width:\s*100%/);
  assertCssRule(ta.inlineCss(), '.ta-cards', /minmax\(min\(180px,\s*100%\),\s*1fr\)/);

  const bf = await mountShell(t, {
    embed: 'mobile',
    page: 'browsingFootprint',
    content: React.createElement(BrowsingFootprintPage, { api: pendingApi, onOpen: () => {} }),
  });
  assertCssRule(bf.inlineCss(), '.ip-row', /flex-wrap:\s*wrap/);
  assertCssRule(bf.inlineCss(), '.ip-row-main', /overflow-wrap:\s*anywhere/);
  assertCssRule(bf.inlineCss(), '.ip-controls input[type="date"]', /min-width:\s*0;\s*max-width:\s*100%/);
  assertCssRule(bf.inlineCss(), '.ip-cards', /minmax\(min\(180px,\s*100%\),\s*1fr\)/);

  const cm = await mountShell(t, {
    embed: 'mobile',
    page: 'climateMap',
    content: React.createElement(ClimateMapPage, { api: pendingApi, onOpen: () => {} }),
  });
  assertCssRule(cm.inlineCss(), '.cm-modal', /max-height:\s*calc\(100dvh - 32px\);[\s\S]*overflow-y:\s*auto/);
});

test('Defect A: workspace rail scrolls vertically without clipping on short landscape/IME viewports while preserving tap targets and menus', async t => {
  const navItem = (id: WorkspaceNavItem['id'], label: string, icon: WorkspaceNavItem['icon'], group: 'daily' | 'manage', page: string): WorkspaceNavItem => ({
    id,
    label,
    icon,
    group,
    page,
    packageId: 'core',
  });
  const fullGroups = {
    daily: [
      navItem('chat', '对话', 'message-circle', 'daily', 'ask'),
      navItem('feed', '动态', 'newspaper', 'daily', 'feed'),
      navItem('ideas', '灵感', 'lightbulb', 'daily', 'ideas'),
      navItem('tasks', '待办', 'square-check', 'daily', 'tasks'),
      navItem('library', '资料库', 'layout-grid', 'daily', 'archive'),
    ],
    manage: [
      navItem('memory', '记忆', 'brain', 'manage', 'memory'),
      navItem('connections', '连接', 'plug', 'manage', 'connections'),
      navItem('settings', '设置', 'sliders-horizontal', 'manage', 'settings'),
    ],
  };

  const shell = await mountShell(t, {
    embed: 'shell',
    page: 'search',
    groups: fullGroups,
    content: React.createElement('section', { className: 'conversation-layout chat-page' }),
  });
  const css = shell.inlineCss();
  const wide = mediaBlocks(css, /^min-width:\s*761px$/);
  const shortWide = mediaBlocks(css, /^min-width:\s*761px\)\s+and\s+\(max-height:\s*600px$/);

  const railSel = '.app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar';
  const brandSel = '.app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar > .brand';
  const navSel = '.app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar > nav';
  const groupSel = '.app-shell[data-navigation]:not([data-navigation=top]) > .workspace-sidebar > nav > [data-nav-group]';
  const itemSel = '.app-shell[data-navigation] .workspace-sidebar nav button[data-nav-item]';
  const topNavSel = '.app-shell[data-navigation=top] > .workspace-sidebar > nav';

  // Wide rail stays bounded to viewport height, never clips nav items with overflow:visible, and scrolls <nav> vertically
  assertCssRule(wide, railSel, /max-height:\s*100dvh;[\s\S]*overflow:\s*hidden/);
  assertCssRule(wide, brandSel, /flex:\s*none/);
  assertCssRule(wide, navSel, /flex:\s*1 1 0;[\s\S]*min-height:\s*0;[\s\S]*overflow-y:\s*auto;[\s\S]*overflow-x:\s*hidden;[\s\S]*overscroll-behavior-y:\s*contain/);
  assert.doesNotMatch(
    wide.match(/\.app-shell\[data-navigation\]:not\(\[data-navigation=top\]\)\s*>\s*\.workspace-sidebar\s*>\s*nav\s*\{([^}]*)\}/)?.[1] ?? '',
    /overflow\s*:\s*visible/,
    'vertical rail nav must not override overflow to visible',
  );
  assertCssRule(wide, groupSel, /flex:\s*none/);
  assertCssRule(wide, itemSel, /flex:\s*none;[\s\S]*min-height:\s*54px/);
  assertCssRule(wide, `${itemSel}:focus-visible`, /outline-offset:\s*-3px/);
  assertCssRule(wide, '.workspace-sidebar [data-nav-group=manage]', /margin-top:\s*auto/);
  assertCssRule(wide, topNavSel, /overflow:\s*visible/);

  // Short-height landscape & IME viewports (<= 600px) tighten spacing while keeping >= 48px tap targets
  assertCssRule(shortWide, railSel, /padding:\s*8px 6px;\s*gap:\s*8px/);
  assertCssRule(
    shortWide,
    `:root[data-embed="shell"] ${railSel}`,
    /padding:\s*max\(8px,\s*env\(safe-area-inset-top\)\)\s+6px\s+max\(8px,\s*env\(safe-area-inset-bottom\)\)\s+calc\(6px \+ env\(safe-area-inset-left\)\)/,
  );
  assertCssRule(shortWide, `${railSel} .brand .mote-mark`, /width:\s*24px;\s*height:\s*24px/);
  assertCssRule(shortWide, navSel, /gap:\s*8px/);
  assertCssRule(shortWide, `${railSel} [data-nav-group]`, /gap:\s*2px/);
  assertCssRule(shortWide, `${railSel} nav button[data-nav-item]`, /min-height:\s*48px;[\s\S]*gap:\s*2px;[\s\S]*padding:\s*4px 1px/);

  // All 8 built-in rail items render inside the scrollable <nav> and match the rail selectors; top nav & mobile menu stay unaffected
  const nav = shell.el('.workspace-sidebar > nav');
  const renderedIds = [...nav.querySelectorAll('button[data-nav-item]')].map(btn => btn.getAttribute('data-nav-item'));
  assert.deepEqual(renderedIds, ['chat', 'feed', 'ideas', 'tasks', 'library', 'memory', 'connections', 'settings']);
  assert.equal(shell.el('.workspace-sidebar').matches(railSel), true);
  assert.equal(shell.el('.workspace-sidebar > .brand').matches(brandSel), true);
  assert.equal(nav.matches(navSel), true);
  assert.equal(shell.el('.workspace-sidebar > nav > [data-nav-group="daily"]').matches(groupSel), true);
  assert.equal(shell.el('.workspace-sidebar > nav > [data-nav-group="manage"]').matches(groupSel), true);
  assert.equal(shell.el('.workspace-sidebar nav button[data-nav-item="settings"]').matches(`${railSel} nav button[data-nav-item]`), true);
  assert.equal(shell.el('.shell-mobile-menu button[data-nav-item="settings"]').matches(itemSel), false);

  // Switching to data-navigation="top" opts out of vertical rail scroll rules and keeps top nav intact
  shell.el('.app-shell').setAttribute('data-navigation', 'top');
  assert.equal(nav.matches(navSel), false);
  assert.equal(nav.matches(topNavSel), true);

  // Accessible controls & keyboard Escape recovery on WorkspaceMenu + active landmark integrity
  assert.ok(nav.getAttribute('aria-label'), 'rail nav must keep an accessible landmark label');
  for (const btn of nav.querySelectorAll<HTMLButtonElement>('button[data-nav-item]')) {
    assert.equal(btn.type, 'button');
    assert.ok(btn.getAttribute('aria-label'), `rail button ${btn.dataset.navItem} must have aria-label`);
  }
  assert.equal(nav.querySelectorAll('button[aria-current="page"]').length, 1);
  const mobileMenu = shell.el('.shell-mobile-menu') as HTMLDetailsElement;
  const summary = shell.el('.shell-mobile-menu > summary') as HTMLElement;
  mobileMenu.open = true;
  await act(async () => {
    mobileMenu.dispatchEvent(new shell.d.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  });
  assert.equal(mobileMenu.open, false, 'Escape closes open mobile navigation menu');
  assert.equal(shell.d.activeElement, summary, 'Escape returns keyboard focus to menu summary trigger');
});

test('Review #7: embed=mobile .workspace-list rule stays lower specificity than .final-* lists so max-height:none wins on unfolded viewports', async t => {
  const styles = readSrc('styles.css');
  const workspace = readSrc('workspace.css');
  const wide761 = mediaBlocks(styles, /^min-width:\s*761px$/);

  // Extract the actual embed=mobile .workspace-list selector declared in styles.css @media (min-width: 761px)
  const mobileListMatch = wide761.match(/([^{};]*data-embed="mobile"[^{};]*\.workspace-list)\s*\{([^}]*)\}/);
  assert.ok(mobileListMatch, 'styles.css @media (min-width:761px) must define an embed=mobile .workspace-list rule');
  const mobileListSelector = mobileListMatch[1]!.trim();
  assert.match(mobileListMatch[2]!, /top:\s*14px;\s*max-height:\s*calc\(100dvh - 28px\)/);

  // Cascade precedence: embed=mobile rule must match base .workspace-list (0,1,0) and yield to every .final-* page list (0,2,0)
  const baseSpec = selectorSpecificity('.workspace-list');
  const mobileSpec = selectorSpecificity(mobileListSelector);
  assert.ok(compareSpecificity(mobileSpec, baseSpec) >= 0, `${mobileListSelector} must still override base .workspace-list`);

  for (const finalPageClass of ['final-imports', 'final-memories', 'final-insights'] as const) {
    const finalSel = `.${finalPageClass} .workspace-list`;
    assertCssRule(workspace, finalSel, /position:\s*static;[\s\S]*max-height:\s*none|max-height:\s*none;[\s\S]*position:\s*static/);
    const finalSpec = selectorSpecificity(finalSel);
    assert.ok(
      compareSpecificity(mobileSpec, finalSpec) < 0,
      `${mobileListSelector} (${mobileSpec.join(',')}) must have strictly lower specificity than ${finalSel} (${finalSpec.join(',')}) so max-height:none wins`,
    );
  }

  // Real DOM selector matching across Memories/Imports/Insights and generic sticky list + embed mode toggles
  const mounted = await mountShell(t, {
    embed: 'mobile',
    page: 'memory',
    content: React.createElement(
      React.Fragment,
      null,
      React.createElement('section', { className: 'memories-page final-memories' }, React.createElement('aside', { className: 'workspace-list' }), React.createElement('details', { className: 'memory-developer-tools' })),
      React.createElement('section', { className: 'imports-page final-imports' }, React.createElement('aside', { className: 'workspace-list import-queue-list' })),
      React.createElement('section', { className: 'insights-page final-insights' }, React.createElement('aside', { className: 'workspace-list' })),
      React.createElement('aside', { className: 'workspace-list generic-list' }),
    ),
  });
  const genericList = mounted.el('.generic-list');
  assert.equal(genericList.matches(mobileListSelector), true);
  assert.equal(mounted.el('.final-memories .workspace-list').matches('.final-memories .workspace-list'), true);
  assert.equal(mounted.el('.final-imports .workspace-list').matches('.final-imports .workspace-list'), true);
  assert.equal(mounted.el('.final-insights .workspace-list').matches('.final-insights .workspace-list'), true);

  mounted.d.documentElement.dataset.embed = 'shell';
  assert.equal(genericList.matches(mobileListSelector), false);
  delete mounted.d.documentElement.dataset.embed;
  assert.equal(genericList.matches(mobileListSelector), false);
});

test('Defect 2 (CSS + DOM + Controls): compact embedded chat IME collapses stacked headers at <=220px, fits composer/send at 110px, and keeps ordinary/wide/non-embedded views unchanged', async t => {
  const chat = readSrc('chat-page.css');

  // Compact IME rules must appear after @media (max-height: 480px) so they override short-height defaults
  const short480Idx = chat.indexOf('@media (max-height: 480px)');
  const compact220Idx = chat.indexOf('@media (max-height: 220px)');
  assert.ok(short480Idx >= 0 && compact220Idx > short480Idx, 'compact IME @media (max-height: 220px) must follow @media (max-height: 480px)');

  const compactMedia = mediaBlocks(chat, /^max-height:\s*220px$/);
  assert.ok(compactMedia.length > 0, 'chat-page.css must define @media (max-height: 220px) for compact embedded IME');

  const topbarHideSel = ':root[data-embed] .app-shell[data-navigation]:has(.chat-page) > .main > .topbar:not(:focus-within):not(:has(.shell-mobile-menu[open]))';
  const headerHideSel = ':root[data-embed] .chat-page.conversation-layout > .chat-header:not(:focus-within):not(:has(.conversation-dialog-backdrop:not([hidden])))';
  const bannerHideSel = ':root[data-embed] .app-shell[data-navigation]:has(.chat-page) .content[data-page="ask"]:has(> .chat-page) > :is(.offline-banner, .notice):not(:focus-within)';

  // Both layout-resize (@media max-height: 220px) and visualViewport-driven ([data-chat-compact-ime="true"]) collapse stacked chrome
  assert.ok(compactMedia.includes(topbarHideSel), 'compact @media must collapse unfocused shell .topbar');
  assert.ok(compactMedia.includes(headerHideSel), 'compact @media must collapse unfocused .chat-header');
  assert.ok(compactMedia.includes(bannerHideSel), 'compact @media must collapse unfocused sibling banners above chat');
  assert.match(compactMedia, /display:\s*none/, 'compact @media must hide stacked headers');
  assert.doesNotMatch(compactMedia, /\.chat-viewport\s*\{[^}]*display:\s*none/, 'must never hide .chat-viewport with display:none (would reset scrollTop)');

  assertCssRule(
    chat,
    ':root[data-embed][data-chat-compact-ime="true"] .app-shell[data-navigation]:has(.chat-page)',
    /height:\s*var\(--mote-chat-viewport-height,\s*100dvh\)/,
    'visualViewport compact IME shell height',
  );
  assert.ok(
    chat.includes(`:root[data-embed][data-chat-compact-ime="true"] .app-shell[data-navigation]:has(.chat-page) > .main > .topbar:not(:focus-within):not(:has(.shell-mobile-menu[open]))`),
    'attribute-driven compact IME must also collapse .topbar for visualViewport-only hosts',
  );
  assert.ok(
    chat.includes(`:root[data-embed][data-chat-compact-ime="true"] .chat-page.conversation-layout > .chat-header:not(:focus-within):not(:has(.conversation-dialog-backdrop:not([hidden])))`),
    'attribute-driven compact IME must also collapse .chat-header for visualViewport-only hosts',
  );

  // Composer & full 36px send button must fit strictly within 110px (overriding coarse-pointer 48px min-height on summary/.text-button)
  assertCssRule(compactMedia, ':root[data-embed] .chat-page .chat-thread', /padding-block:\s*4px/);
  assertCssRule(
    compactMedia,
    ':root[data-embed] .chat-composer-area',
    /flex:\s*none;[\s\S]*padding-block:\s*3px max\(3px,\s*env\(safe-area-inset-bottom\)\)/,
  );
  assertCssRule(compactMedia, ':root[data-embed] .chat-page .chat-compose-form', /padding:\s*3px 6px/);
  assertCssRule(
    compactMedia,
    ':root[data-embed] .chat-page .chat-compose-form .chat-add > summary',
    /width:\s*36px;[\s\S]*height:\s*36px;[\s\S]*min-height:\s*36px/,
  );
  assertCssRule(
    compactMedia,
    ':root[data-embed] .chat-page .chat-compose-form textarea',
    /min-height:\s*36px;[\s\S]*max-height:\s*clamp\(36px,\s*calc\(var\(--mote-chat-viewport-height,\s*100dvh\) - 56px\),\s*68px\);[\s\S]*overflow-y:\s*auto/,
  );
  assertCssRule(
    compactMedia,
    ':root[data-embed] .chat-page .chat-compose-form .send-button',
    /flex:\s*0 0 36px;[\s\S]*width:\s*36px;[\s\S]*height:\s*36px;[\s\S]*min-height:\s*36px/,
  );
  assertCssRule(compactMedia, ':root[data-embed] .chat-composer-area :is(.chat-error, .filter-bar) .text-button', /min-height:\s*22px/);

  // Verify real mounted DOM selector behavior across focus, blur (iOS WebKit send tap), search/dialog preservation, and controls
  const chatMarkup = React.createElement(
    'section',
    { className: 'conversation-layout chat-page' },
    React.createElement(
      'header',
      { className: 'chat-header' },
      React.createElement('h1', null, '聊天'),
      React.createElement('button', { type: 'button', className: 'icon-button chat-search-toggle' }, '搜'),
      React.createElement('div', { hidden: true, className: 'conversation-dialog-backdrop' }),
    ),
    React.createElement('div', { className: 'chat-viewport' }, React.createElement('div', { className: 'conversation-messages chat-thread' })),
    React.createElement(
      'div',
      { className: 'chat-composer-area' },
      React.createElement(
        'footer',
        { className: 'conversation-compose chat-dock' },
        React.createElement(
          'form',
          { className: 'ask-form chat-compose-form' },
          React.createElement(
            'div',
            { className: 'chat-compose-row' },
            React.createElement('details', { className: 'chat-add' }, React.createElement('summary', { className: 'icon-button' }, '+')),
            React.createElement('textarea', { 'aria-label': '向 Mote 提问' }),
            React.createElement('button', { type: 'submit', className: 'send-button', 'aria-label': '发送' }, '↑'),
          ),
        ),
      ),
    ),
  );

  // Embedded shell chat: composer focused -> both headers collapse; WebKit send-tap blur -> headers stay collapsed
  const shellChat = await mountShell(t, { embed: 'shell', page: 'ask', content: chatMarkup });
  const topbar = shellChat.el('.topbar');
  const chatHeader = shellChat.el('.chat-header');
  const textarea = shellChat.el<HTMLTextAreaElement>('.chat-compose-form textarea');
  const globalSearch = shellChat.el<HTMLInputElement>('.global-retrieval input');
  const mobileMenu = shellChat.el<HTMLDetailsElement>('.shell-mobile-menu');
  const chatDialog = shellChat.el<HTMLElement>('.conversation-dialog-backdrop');

  textarea.focus();
  assert.equal(topbar.matches(topbarHideSel), true, 'focused composer collapses .topbar in compact embedded IME');
  assert.equal(chatHeader.matches(headerHideSel), true, 'focused composer collapses .chat-header in compact embedded IME');

  textarea.blur();
  assert.equal(topbar.matches(topbarHideSel), true, 'blur on iOS send-button touchstart must not bounce .topbar back before click');
  assert.equal(chatHeader.matches(headerHideSel), true, 'blur on iOS send-button touchstart must not bounce .chat-header back before click');

  // Focusing .topbar search or opening mobile menu preserves .topbar; opening ChatSearch dialog preserves .chat-header
  globalSearch.focus();
  assert.equal(topbar.matches(topbarHideSel), false, 'focused global search inside .topbar must stay visible');
  assert.equal(chatHeader.matches(headerHideSel), true, '.chat-header still yields while .topbar search is focused');
  textarea.focus();
  mobileMenu.open = true;
  assert.equal(topbar.matches(topbarHideSel), false, 'open .shell-mobile-menu must keep .topbar visible');
  mobileMenu.open = false;
  chatDialog.hidden = false;
  assert.equal(chatHeader.matches(headerHideSel), false, 'open ChatSearch dialog inside .chat-header must stay mounted and visible');
  chatDialog.hidden = true;

  // Embedded mobile chat (no .topbar) also collapses .chat-header
  const mobileChat = await mountShell(t, { embed: 'mobile', page: 'ask', content: chatMarkup });
  assert.equal(mobileChat.el('.chat-header').matches(headerHideSel), true, 'embed=mobile collapses .chat-header in compact IME');

  // Control: embedded non-chat page (Library/Archive) never collapses .topbar
  const shellArchive = await mountShell(t, { embed: 'shell', page: 'archive', content: React.createElement('div', null, 'library') });
  assert.equal(shellArchive.el('.topbar').matches(topbarHideSel), false, 'non-chat embedded pages keep .topbar untouched');

  // Control: non-embedded desktop/standard mobile chat never matches embedded compact IME selectors
  const standardChat = await mountShell(t, { page: 'ask', content: chatMarkup });
  assert.equal(standardChat.el('.topbar').matches(topbarHideSel), false, 'non-embedded chat never collapses .topbar');
  assert.equal(standardChat.el('.chat-header').matches(headerHideSel), false, 'non-embedded chat never collapses .chat-header');
});

test('Defect 2 (Runtime Continuity + Controls): Conversations toggles compact embedded IME at 110px, keeps draft/focus/scroll/send intact, restores chrome on dismiss, and leaves portrait/wide/non-embedded views unchanged', async t => {
  const observed = new Map<Element, () => void>();
  const prevRO = globalThis.ResizeObserver;
  class FakeResizeObserver {
    private cb: ResizeObserverCallback;
    constructor(cb: ResizeObserverCallback) { this.cb = cb; }
    observe(target: Element) { observed.set(target, () => this.cb([], this as unknown as ResizeObserver)); }
    unobserve(target: Element) { observed.delete(target); }
    disconnect() { observed.clear(); }
  }
  globalThis.ResizeObserver = FakeResizeObserver as unknown as typeof ResizeObserver;
  t.after(() => { globalThis.ResizeObserver = prevRO; });

  const f = await chatDom(t);
  f.d.documentElement.dataset.embed = 'shell';

  let innerHeight = 420;
  let scrollY = 0;
  Object.defineProperty(f.w, 'innerHeight', { get: () => innerHeight, configurable: true });
  Object.defineProperty(f.w, 'scrollY', { get: () => scrollY, configurable: true });
  Object.defineProperty(f.w, 'scrollTo', {
    value: (_x: number | ScrollToOptions, y?: number) => {
      scrollY = typeof _x === 'object' ? (_x.top ?? 0) : (y ?? 0);
    },
    configurable: true,
  });

  const vv = new f.w.EventTarget() as EventTarget & { height: number; scale: number };
  vv.height = 420;
  vv.scale = 1;
  Object.defineProperty(f.w, 'visualViewport', { value: vv, configurable: true });

  const sentBodies: Array<{ question?: string }> = [];
  const api = generatedApi((path, init) => {
    if (path === '/api/conversations/main') return { id: chatId, title: '主对话', updatedAt: at };
    if (path === chatPath()) {
      return {
        id: chatId,
        title: '主对话',
        updatedAt: at,
        revision: 1,
        scope: {},
        turns: [{ id: turnId, question: '今天日程', answer: '下午三点开会', createdAt: at, status: 'completed' }],
      };
    }
    if (path === '/api/conversations/messages' && init.method === 'POST') {
      const body = JSON.parse(String(init.body ?? '{}')) as { conversationId?: string; clientRequestId?: string; question?: string };
      sentBodies.push(body);
      return {
        id: '10000000-0000-4000-8000-000000000099',
        conversationId: body.conversationId ?? chatId,
        clientRequestId: body.clientRequestId ?? 'req-1',
        seq: 2,
        question: body.question ?? '',
        scope: { kind: 'all' },
        status: 'accepted',
        revision: 2,
        createdAt: at,
      };
    }
    if (path === chatPath() + '/assistant-tasks') return { items: [] };
    if (path === '/api/assistant/questions/open') return { items: [] };
    if (path === '/api/models') return { profiles: [], defaultProfileId: null };
    if (path === '/api/onboarding/status') return { active: false };
    return {};
  });

  await f.render(api);
  await f.waitFor(() => f.d.querySelector('article.chat-message'), 'chat message renders');

  const rootEl = f.d.documentElement;
  const textarea = f.element<HTMLTextAreaElement>('.chat-compose-form textarea');
  const sendBtn = f.element<HTMLButtonElement>('.chat-compose-form .send-button');
  const viewport = f.element<HTMLElement>('.chat-viewport');

  // Control: ordinary phone portrait with keyboard (420px) stays in normal mode
  assert.equal(rootEl.dataset.chatCompactIme, undefined, 'portrait keyboard (420px) must not enter compact IME mode');

  // Control: wide landscape with keyboard (iPad mini 284px) stays in normal mode
  innerHeight = 284;
  vv.height = 284;
  await act(async () => { f.w.dispatchEvent(new f.w.Event('resize')); });
  assert.equal(rootEl.dataset.chatCompactIme, undefined, 'wide iPad mini landscape keyboard (284px) must not enter compact IME mode');

  // Control: phone landscape without keyboard (381px) stays in normal mode
  innerHeight = 381;
  vv.height = 381;
  await act(async () => { f.w.dispatchEvent(new f.w.Event('resize')); });
  assert.equal(rootEl.dataset.chatCompactIme, undefined, 'landscape without keyboard (381px) must not enter compact IME mode');

  // Focus composer, type draft, and establish scrolled-up reading position
  await f.field('.chat-compose-form textarea', 'iOS折叠QA实测草稿-110px');
  assert.equal(f.d.activeElement, textarea);
  let clientHeight = 260;
  Object.defineProperty(viewport, 'scrollHeight', { value: 1400, configurable: true });
  Object.defineProperty(viewport, 'clientHeight', { get: () => clientHeight, configurable: true });
  viewport.scrollTop = 180;
  await act(async () => { viewport.dispatchEvent(new f.w.Event('scroll')); });

  // Enter iPhone 17 landscape + keyboard (110px layout height) with transient outer window scroll drift
  scrollY = 44;
  innerHeight = 110;
  vv.height = 110;
  await act(async () => { f.w.dispatchEvent(new f.w.Event('resize')); });
  assert.equal(rootEl.dataset.chatCompactIme, 'true', '110px embedded viewport must activate compact IME mode');
  assert.equal(rootEl.style.getPropertyValue('--mote-chat-viewport-height'), '', 'layout-resized 110px uses 100dvh directly');
  assert.equal(scrollY, 0, 'transient outer window scrollY drift is reset to keep composer inside 110px viewport');
  assert.equal(f.element<HTMLTextAreaElement>('.chat-compose-form textarea'), textarea, 'textarea DOM node must never remount');
  assert.equal(f.d.activeElement, textarea, 'composer focus must survive transition to 110px');
  assert.equal(textarea.value, 'iOS折叠QA实测草稿-110px', 'draft must survive transition to 110px');

  // Even if .chat-viewport briefly collapses to 0px and fires scroll, scrolled-up position must stay intact
  clientHeight = 0;
  await act(async () => {
    viewport.dispatchEvent(new f.w.Event('scroll'));
    observed.get(viewport)?.();
  });
  assert.equal(viewport.scrollTop, 180, 'collapsed 0px viewport must preserve scrolled-up scrollTop');

  // Dismiss keyboard (110px -> 381px): chrome restores while preserving draft and scroll position
  innerHeight = 381;
  vv.height = 381;
  clientHeight = 260;
  await act(async () => {
    f.w.dispatchEvent(new f.w.Event('resize'));
    observed.get(viewport)?.();
  });
  assert.equal(rootEl.dataset.chatCompactIme, undefined, 'dismissing keyboard (381px) must restore chrome');
  assert.equal(textarea.value, 'iOS折叠QA实测草稿-110px', 'draft must survive keyboard dismiss');
  assert.equal(viewport.scrollTop, 180, 'mid-thread scroll position must survive keyboard dismiss');

  // Return to bottom pinning, then test visualViewport-only shrink (381px layout / 110px visualViewport)
  viewport.scrollTop = 1140;
  await act(async () => { viewport.dispatchEvent(new f.w.Event('scroll')); });
  vv.height = 110;
  vv.scale = 1;
  clientHeight = 56;
  await act(async () => {
    vv.dispatchEvent(new f.w.Event('resize'));
    observed.get(viewport)?.();
  });
  assert.equal(rootEl.dataset.chatCompactIme, 'true', 'visualViewport-only 110px shrink must activate compact IME mode');
  assert.equal(rootEl.style.getPropertyValue('--mote-chat-viewport-height'), '110px', 'visualViewport-only shrink sets exact visible height');
  assert.equal(viewport.scrollTop, 1400, 'pinned-at-bottom thread stays pinned after compact IME shrink');

  // Pinch-zoom must NOT falsely trigger compact IME
  vv.height = 180;
  vv.scale = 2.1;
  await act(async () => { vv.dispatchEvent(new f.w.Event('resize')); });
  assert.equal(rootEl.dataset.chatCompactIme, undefined, 'pinch-zoomed visualViewport must not trigger compact IME');
  assert.equal(rootEl.style.getPropertyValue('--mote-chat-viewport-height'), '', 'pinch-zoom clears viewport height override');

  // Re-enter 110px compact IME and send draft even after iOS-style blur before click
  innerHeight = 110;
  vv.height = 110;
  vv.scale = 1;
  await act(async () => { f.w.dispatchEvent(new f.w.Event('resize')); });
  assert.equal(sendBtn.disabled, false, 'send button must be enabled with non-empty draft');
  textarea.blur();
  assert.equal(rootEl.dataset.chatCompactIme, 'true', 'compact IME remains active during send tap blur');
  await act(async () => { sendBtn.click(); });
  await f.waitFor(() => sentBodies.length === 1, 'send submits draft from 110px compact IME');
  assert.equal(sentBodies[0]?.question, 'iOS折叠QA实测草稿-110px');

  // Unmounting cleans up documentElement compact IME state
  await act(async () => { f.root.render(null); });
  assert.equal(rootEl.dataset.chatCompactIme, undefined, 'unmounting Chat must clear data-chat-compact-ime');
  assert.equal(rootEl.style.getPropertyValue('--mote-chat-viewport-height'), '', 'unmounting Chat must clear --mote-chat-viewport-height');

  // Control: non-embedded Chat (no data-embed) never toggles compact IME even at 110px
  delete rootEl.dataset.embed;
  innerHeight = 110;
  vv.height = 110;
  await f.render(api);
  await act(async () => { f.w.dispatchEvent(new f.w.Event('resize')); });
  assert.equal(rootEl.dataset.chatCompactIme, undefined, 'non-embedded Chat must never set data-chat-compact-ime');
  assert.equal(rootEl.style.getPropertyValue('--mote-chat-viewport-height'), '', 'non-embedded Chat must never set --mote-chat-viewport-height');
});
