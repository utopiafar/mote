import assert from 'node:assert/strict';
import test from 'node:test';
import React, { act, useEffect, useState } from 'react';
import { JSDOM } from 'jsdom';
import { UiPresentationHost, defaultUiLayout, linearUiTheme } from '@mote/shared';
import { PluginI18nRegistry } from '@mote/shared/plugin-i18n';
import { parseUiContribution } from '@mote/shared/plugin-descriptors';
import { configureLocale } from '@mote/shared/i18n';
import {webAppearance} from '../src/appearance';
import { PresentationSurface, WorkspaceShell, type WebShellProps, type WebShellRenderer } from '../src/presentation';

test('a real shell and theme replacement preserves the mounted draft, selection, focus and lifecycle', async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/#/library?sourceId=fixture&evidence=generated' });
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  dom.window.scrollTo = () => {};
  const { createRoot } = await import('react-dom/client'), root = createRoot(dom.window.document.getElementById('root')!);
  const host = new UiPresentationHost<WebShellRenderer>({ theme: linearUiTheme, layout: { ...defaultUiLayout, implementation: WorkspaceShell } });
  let starts = 0, stops = 0;
  function Draft() {
    const [text, setText] = useState('Generated unsaved draft');
    useEffect(() => { starts++; return () => { stops++; }; }, []);
    return React.createElement('textarea', { value: text, onChange: event => setText(event.target.value), 'aria-label': 'Generated draft' });
  }
  function OtherShell({ navigation, toolbar, content, footer }: WebShellProps) {
    return React.createElement('section', { 'data-replacement-shell': true }, toolbar, navigation, React.createElement('article', null, content), footer);
  }
  const theme = { ...linearUiTheme, id: 'fixture.alternate', schemes:undefined, tokens: { ...linearUiTheme.tokens, accent: '#abcdef' } };
  const removeTheme = host.registerTheme(theme), removeLayout = host.registerLayout({ ...defaultUiLayout, id: 'fixture.stacked', detail: 'stack', implementation: OtherShell });
  t.after(async () => { await act(async () => root.unmount()); removeLayout(); removeTheme(); for (const [key, value] of previous) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); } dom.window.close(); });
  await act(async () => root.render(React.createElement(PresentationSurface, { host, navigation: () => 'Generated navigation', toolbar: 'Generated toolbar', footer: 'Generated footer' }, React.createElement(Draft))));
  const field = dom.window.document.querySelector('textarea')!;
  field.focus(); field.setSelectionRange(4, 12); const hash = dom.window.location.hash;
  for(const preference of ['dark','light','auto'] as const){
    await act(async()=>webAppearance.select(preference));
    assert.equal(dom.window.document.querySelector('textarea'),field);assert.equal(field.selectionStart,4);assert.equal(dom.window.document.activeElement,field);assert.equal(dom.window.location.hash,hash);assert.equal(starts,1);assert.equal(stops,0);
  }
  await act(async () => host.activate({ theme, layout: { id: 'fixture.stacked', version: '1' } }));
  assert.ok(dom.window.document.querySelector('[data-replacement-shell] article textarea'));
  assert.equal(dom.window.document.querySelector('textarea'), field, 'the draft subtree is moved rather than reconstructed');
  assert.equal(field.value, 'Generated unsaved draft'); assert.equal(field.selectionStart, 4); assert.equal(field.selectionEnd, 12);
  assert.equal(dom.window.document.activeElement, field); assert.equal(dom.window.location.hash, hash);
  assert.equal(dom.window.document.documentElement.style.getPropertyValue('--mote-accent'), '#abcdef');
  assert.equal(starts, 1); assert.equal(stops, 0, 'presentation never cancels the mounted work');
  await act(async () => removeLayout());
  assert.ok(dom.window.document.querySelector('.app-shell textarea')); assert.equal(dom.window.document.querySelector('textarea'), field);
  await act(async () => removeTheme());
  assert.equal(dom.window.document.documentElement.style.getPropertyValue('--mote-accent'), linearUiTheme.schemes!.light.accent);
  assert.throws(() => host.activate({ theme: { id: 'missing.theme', version: '1' }, layout: defaultUiLayout }), /unavailable/);
  assert.equal(dom.window.document.querySelector('textarea'), field); assert.equal(stops, 0);
});

test('contributed presentation labels reach the shell and the removal notice', async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  dom.window.scrollTo = () => {};
  const { createRoot } = await import('react-dom/client'), root = createRoot(dom.window.document.getElementById('root')!);
  const host = new UiPresentationHost<WebShellRenderer>({ theme: linearUiTheme, layout: { ...defaultUiLayout, implementation: WorkspaceShell } });
  const catalogs = new PluginI18nRegistry();
  catalogs.register('fixture.plugin', 'en', { 'theme.name': 'Studio' });
  const facts = { requirementsAvailable: true, registeredNativeCapabilities: new Set<string>() };
  const theme = { ...linearUiTheme, id: 'fixture.theme', version: '1' };
  const contribution = {
    packageId: 'fixture.pkg',
    descriptor: parseUiContribution({
      id: 'fixture.theme', kind: 'theme', apiVersion: '1', platforms: ['web'],
      presentation: { labelKey: 'theme.name', i18nNamespace: 'fixture.plugin' },
    }),
  };
  const removeTheme = host.registerContribution(contribution, { id: 'fixture.theme', version: '1' }, theme, catalogs, 'web', facts, 'en');
  t.after(async () => {
    await act(async () => root.unmount());
    removeTheme();
    for (const [key, value] of previous) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); }
    dom.window.close();
  });
  await act(async () => root.render(React.createElement(PresentationSurface, { host, navigation: () => 'Generated navigation', toolbar: 'Generated toolbar', footer: 'Generated footer' }, React.createElement('p', null, 'Generated content'))));
  await act(async () => host.activate({ theme, layout: defaultUiLayout }));
  assert.equal(dom.window.document.documentElement.dataset.uiThemeLabel, 'Studio');
  await act(async () => removeTheme());
  assert.equal(dom.window.document.documentElement.dataset.uiThemeLabel, undefined);
  assert.match(dom.window.document.querySelector('.presentation-notice')?.textContent ?? '', /Studio/);
});

test('a removed contributed pack notice re-resolves on a locale change', async t => {
  const dom = new JSDOM('<div id="root"></div>', { url: 'http://localhost/' });
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  dom.window.scrollTo = () => {};
  let locale = 'zh-CN'; configureLocale(() => locale);
  const { createRoot } = await import('react-dom/client'), root = createRoot(dom.window.document.getElementById('root')!);
  const host = new UiPresentationHost<WebShellRenderer>({ theme: linearUiTheme, layout: { ...defaultUiLayout, implementation: WorkspaceShell } });
  const catalogs = new PluginI18nRegistry();
  catalogs.register('fixture.plugin', 'en', { 'theme.name': 'Studio' });
  catalogs.register('fixture.plugin', 'zh-CN', { 'theme.name': '影棚' });
  const facts = { requirementsAvailable: true, registeredNativeCapabilities: new Set<string>() };
  const theme = { ...linearUiTheme, id: 'fixture.theme', version: '1' };
  const contribution = {
    packageId: 'fixture.pkg',
    descriptor: parseUiContribution({
      id: 'fixture.theme', kind: 'theme', apiVersion: '1', platforms: ['web'],
      presentation: { labelKey: 'theme.name', i18nNamespace: 'fixture.plugin' },
    }),
  };
  const removeTheme = host.registerContribution(contribution, { id: 'fixture.theme', version: '1' }, theme, catalogs, 'web', facts);
  t.after(async () => {
    await act(async () => root.unmount());
    removeTheme();
    configureLocale(() => 'zh-CN');
    for (const [key, value] of previous) { if (value) Object.defineProperty(globalThis, key, value); else Reflect.deleteProperty(globalThis, key); }
    dom.window.close();
  });
  await act(async () => root.render(React.createElement(PresentationSurface, { host, navigation: () => 'Generated navigation', toolbar: 'Generated toolbar', footer: 'Generated footer' }, React.createElement('p', null, 'Generated content'))));
  await act(async () => host.activate({ theme, layout: defaultUiLayout }));
  assert.equal(dom.window.document.documentElement.dataset.uiThemeLabel, '影棚');
  await act(async () => removeTheme());
  assert.match(dom.window.document.querySelector('.presentation-notice')?.textContent ?? '', /影棚/);
  locale = 'en';
  await act(async () => host.refresh());
  assert.match(dom.window.document.querySelector('.presentation-notice')?.textContent ?? '', /Studio/);
});

test('embedded PresentationSurface syncs mote:embed-theme in place for built-in and custom themes without remount/focus/scroll loss and cleans up on unmount', async t => {
  const dom = new JSDOM('<!doctype html><html><head><meta name="theme-color" content="#f7f5f1"></head><body><div id="root"></div></body></html>', {
    url: 'http://localhost/?embed=shell#/chat',
    pretendToBeVisual: true,
  });
  const d = dom.window.document;
  const rootEl = d.documentElement;
  rootEl.dataset.embed = 'shell';
  dom.window.sessionStorage.setItem('mote.embed.theme', 'light');
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: d,
    HTMLElement: dom.window.HTMLElement,
    sessionStorage: dom.window.sessionStorage,
    CustomEvent: dom.window.CustomEvent,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  let scrollCalls = 0;
  dom.window.scrollTo = () => { scrollCalls++; };
  Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });

  const { createRoot } = await import('react-dom/client');
  const root = createRoot(d.getElementById('root')!);
  const host = new UiPresentationHost<WebShellRenderer>({
    theme: linearUiTheme,
    layout: { ...defaultUiLayout, implementation: WorkspaceShell },
  });
  const customDualTheme = {
    ...linearUiTheme,
    id: 'fixture.custom-dual',
    tokens: { ...linearUiTheme.tokens, background: '#f1f5f9', surface: '#ffffff', ink: '#0f172a', accent: '#0ea5e9' },
    schemes: {
      light: { ...linearUiTheme.schemes!.light, background: '#f1f5f9', surface: '#ffffff', ink: '#0f172a', accent: '#0ea5e9' },
      dark: { ...linearUiTheme.schemes!.dark, background: '#0b1120', surface: '#111c33', ink: '#e2e8f0', accent: '#38bdf8' },
    },
  };
  const removeCustom = host.registerTheme(customDualTheme);

  let starts = 0, stops = 0;
  function StatefulPane() {
    const [text, setText] = useState('Generated embedded draft');
    useEffect(() => { starts++; return () => { stops++; }; }, []);
    return React.createElement(
      'div',
      { className: 'pane-scroll' },
      React.createElement('textarea', { value: text, onChange: event => setText(event.target.value), 'aria-label': 'Draft' }),
    );
  }

  let unmounted = false;
  const unmount = async () => {
    if (unmounted) return;
    unmounted = true;
    await act(async () => root.unmount());
  };
  t.after(async () => {
    await unmount();
    removeCustom();
    for (const [key, value] of previous) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  });

  await act(async () => root.render(
    React.createElement(PresentationSurface, { host, navigation: () => null, toolbar: null, footer: null }, React.createElement(StatefulPane)),
  ));

  const pane = d.querySelector<HTMLElement>('.pane-scroll')!;
  const field = d.querySelector<HTMLTextAreaElement>('textarea')!;
  const meta = d.querySelector<HTMLMetaElement>('meta[name="theme-color"]')!;
  field.focus();
  field.setSelectionRange(3, 9);
  pane.scrollTop = 240;

  const computed = (prop: string) => dom.window.getComputedStyle(rootEl).getPropertyValue(prop).trim();
  const assertBuiltIn = (scheme: 'light' | 'dark') => {
    const expected = linearUiTheme.schemes![scheme];
    for (const [key, value] of Object.entries(expected)) {
      assert.equal(computed(`--mote-${key}`), value, `computed --mote-${key} for ${scheme}`);
    }
    assert.equal(rootEl.dataset.colorScheme, scheme);
    assert.equal(rootEl.style.colorScheme, scheme);
    assert.equal(meta.content, expected.background);
  };

  // Initial light palette applied from embed theme
  assertBuiltIn('light');

  // Native switches Light -> Dark via shared mote:embed-theme CustomEvent contract
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.CustomEvent('mote:embed-theme', { detail: { scheme: 'dark' } }));
  });
  assertBuiltIn('dark');
  assert.equal(dom.window.sessionStorage.getItem('mote.embed.theme'), 'dark');
  assert.equal(d.querySelector('textarea'), field, 'theme sync must not remount mounted draft subtree');
  assert.equal(field.value, 'Generated embedded draft');
  assert.equal(field.selectionStart, 3);
  assert.equal(field.selectionEnd, 9);
  assert.equal(d.activeElement, field, 'theme sync must preserve focus');
  assert.equal(pane.scrollTop, 240, 'theme sync must preserve container scrollTop');
  assert.equal(scrollCalls, 0, 'theme scheme sync must not reset window scroll');
  assert.equal(starts, 1);
  assert.equal(stops, 0);

  // Invalid / malformed payloads must be ignored
  for (const invalid of [
    new dom.window.Event('mote:embed-theme'),
    new dom.window.CustomEvent('mote:embed-theme', { detail: null }),
    new dom.window.CustomEvent('mote:embed-theme', { detail: 'light' }),
    new dom.window.CustomEvent('mote:embed-theme', { detail: { scheme: 'auto' } }),
    new dom.window.CustomEvent('mote:embed-theme', { detail: { scheme: 'LIGHT' } }),
    new dom.window.CustomEvent('mote:embed-theme', { detail: { scheme: '' } }),
  ]) {
    await act(async () => { dom.window.dispatchEvent(invalid); });
  }
  assertBuiltIn('dark');
  assert.equal(dom.window.sessionStorage.getItem('mote.embed.theme'), 'dark');

  // Switch to custom dual-scheme theme pack and verify active custom palette (not hardcoded colors)
  await act(async () => host.activate({ theme: customDualTheme, layout: defaultUiLayout }));
  assert.equal(computed('--mote-background'), '#0b1120');
  assert.equal(computed('--mote-surface'), '#111c33');
  assert.equal(computed('--mote-ink'), '#e2e8f0');
  assert.equal(computed('--mote-accent'), '#38bdf8');
  assert.equal(meta.content, '#0b1120');

  // Native flips Dark -> Light on custom theme
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.CustomEvent('mote:embed-theme', { detail: { scheme: 'light' } }));
  });
  assert.equal(computed('--mote-background'), '#f1f5f9');
  assert.equal(computed('--mote-surface'), '#ffffff');
  assert.equal(computed('--mote-ink'), '#0f172a');
  assert.equal(computed('--mote-accent'), '#0ea5e9');
  assert.equal(meta.content, '#f1f5f9');
  assert.equal(rootEl.dataset.colorScheme, 'light');

  // Re-dispatching same scheme reapplies custom theme even if host touched root.style.backgroundColor
  rootEl.style.backgroundColor = '#f7f5f1';
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.CustomEvent('mote:embed-theme', { detail: { scheme: 'light' } }));
  });
  assert.equal(computed('--mote-background'), '#f1f5f9');
  assert.equal(rootEl.style.backgroundColor, 'rgb(241, 245, 249)');
  assert.equal(d.querySelector('textarea'), field);
  assert.equal(pane.scrollTop, 240);
  assert.equal(starts, 1);
  assert.equal(stops, 0);

  // Unmount removes listener cleanly
  await unmount();
  dom.window.sessionStorage.setItem('mote.embed.theme', 'light');
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.CustomEvent('mote:embed-theme', { detail: { scheme: 'dark' } }));
  });
  assert.equal(dom.window.sessionStorage.getItem('mote.embed.theme'), 'light', 'unmounted PresentationSurface must remove mote:embed-theme listener');
});

test('non-embedded browser PresentationSurface ignores mote:embed-theme and follows webAppearance', async t => {
  const dom = new JSDOM('<!doctype html><html><head><meta name="theme-color" content="#f7f5f1"></head><body><div id="root"></div></body></html>', {
    url: 'http://localhost/',
    pretendToBeVisual: true,
  });
  const d = dom.window.document;
  const rootEl = d.documentElement;
  const previous = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: d,
    HTMLElement: dom.window.HTMLElement,
    sessionStorage: dom.window.sessionStorage,
    CustomEvent: dom.window.CustomEvent,
    Event: dom.window.Event,
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    previous.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  }
  dom.window.scrollTo = () => {};
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(d.getElementById('root')!);
  const host = new UiPresentationHost<WebShellRenderer>({
    theme: linearUiTheme,
    layout: { ...defaultUiLayout, implementation: WorkspaceShell },
  });
  t.after(async () => {
    await act(async () => { webAppearance.select('auto'); root.unmount(); });
    for (const [key, value] of previous) {
      if (value) Object.defineProperty(globalThis, key, value);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  });

  await act(async () => {
    webAppearance.select('light');
    root.render(React.createElement(PresentationSurface, { host, navigation: () => null, toolbar: null, footer: null }, React.createElement('p', null, 'Browser page')));
  });

  const computed = (prop: string) => dom.window.getComputedStyle(rootEl).getPropertyValue(prop).trim();
  assert.equal(computed('--mote-background'), linearUiTheme.schemes!.light.background);
  assert.equal(rootEl.dataset.colorScheme, 'light');

  // Normal browser ignores mote:embed-theme
  await act(async () => {
    dom.window.dispatchEvent(new dom.window.CustomEvent('mote:embed-theme', { detail: { scheme: 'dark' } }));
  });
  assert.equal(computed('--mote-background'), linearUiTheme.schemes!.light.background);
  assert.equal(rootEl.dataset.colorScheme, 'light');
  assert.equal(dom.window.sessionStorage.getItem('mote.embed.theme'), null);

  // Normal browser appearance toggle continues working
  await act(async () => { webAppearance.select('dark'); });
  assert.equal(computed('--mote-background'), linearUiTheme.schemes!.dark.background);
  assert.equal(rootEl.dataset.colorScheme, 'dark');
});
