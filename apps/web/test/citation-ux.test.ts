import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRoot } from 'react-dom/client';
import { JSDOM } from 'jsdom';
import { configureLocale } from '@mote/shared/i18n';
import type { Api, Answer } from '../src/api.js';
import { AnswerMarkdown } from '../src/plugins/ask/AnswerMarkdown.js';
import { cleanCitationExcerpt, groupCitationSources } from '../src/plugins/ask/citation-display.js';
import { AnswerView } from '../src/shell-components.js';
import { Sources } from '../src/plugins/sources/Sources.js';

configureLocale(() => 'zh-CN');

async function domFixture(t: test.TestContext) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>', { url: 'http://localhost/#/chat', pretendToBeVisual: true });
  const prior = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    Node: dom.window.Node,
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
  return { dom, d: dom.window.document, root };
}

test('cleanCitationExcerpt removes legacy coding headers, speech JSON wrappers and respects code-point limits', () => {
  const codingRaw = '# Coding dialogue (OpenCode)\nProject: mote\nSession: s-1\n\n## user · 2026-11-01T10:00:00Z\nEvent: ev-1\n\nImplement clean weekly summary view';
  assert.equal(cleanCitationExcerpt(codingRaw), 'Implement clean weekly summary view');

  const speechJson = '{"speaker":"Alice","text":"Need to slow down and rest this week"}';
  assert.equal(cleanCitationExcerpt(speechJson), 'Alice: Need to slow down and rest this week');

  const truncatedSpeech = '{"speaker":"Bob","uncertain":true,"text":"Truncated transcript body without closing quote';
  assert.equal(cleanCitationExcerpt(truncatedSpeech), 'Bob: Truncated transcript body without closing quote');

  const truncatedEscapedSurrogate = '{"speaker":"Bob","text":"Done \\ud83d';
  const cleanedSurrogate = cleanCitationExcerpt(truncatedEscapedSurrogate);
  assert.equal(cleanedSurrogate, 'Bob: Done');
  assert.doesNotMatch(cleanedSurrogate, /[\uD800-\uDFFF]/u);

  const emojiLong = '😀'.repeat(20);
  const clipped = cleanCitationExcerpt(emojiLong, 10);
  assert.equal(clipped, '😀'.repeat(10) + '…');
  assert.doesNotMatch(clipped, /[\uD800-\uDFFF]/u);
});

test('groupCitationSources orders distinct source groups by count descending', () => {
  const groups = groupCitationSources(
    [{ appName: 'Notes' }, { appName: 'OpenCode' }, { appName: 'OpenCode' }, { appName: '' }],
    '上下文记录',
  );
  assert.deepEqual(groups, [
    { label: 'OpenCode', count: 2 },
    { label: 'Notes', count: 1 },
    { label: '上下文记录', count: 1 },
  ]);
});

test('inline citation shows lightweight hover/focus preview and closes on Escape while opening on click', async (t) => {
  const { d, root } = await domFixture(t);
  const id = '11111111-1111-4111-8111-111111111111';
  const opened: string[] = [];
  const answer: Answer = {
    answer: `Weekly check-in [${id}].`,
    runId: 'run-1',
    trace: [],
    citations: [{
      id,
      appName: 'OpenCode',
      capturedAt: '2026-11-06T08:00:00Z',
      excerpt: '# Coding dialogue (OpenCode)\nProject: mote\n## user\nEvent: e1\nClean body preview',
    }],
  };

  await act(async () => root.render(React.createElement(AnswerMarkdown, { answer, numericCitations: true, onOpen: (ref) => opened.push(ref) })));
  assert.equal(d.querySelector('.inline-citation-preview'), null);

  const button = d.querySelector<HTMLButtonElement>('.inline-citation')!;
  assert.equal(button.textContent, '1');
  await act(async () => { button.focus(); });
  const preview = d.querySelector('.inline-citation-preview');
  assert.ok(preview);
  assert.ok(preview.id);
  assert.equal(button.getAttribute('aria-describedby'), preview.id);
  assert.match(preview.textContent!, /OpenCode/);
  assert.match(preview.textContent!, /Clean body preview/);
  assert.doesNotMatch(preview.textContent!, /Coding dialogue/);

  await act(async () => { button.dispatchEvent(new d.defaultView!.KeyboardEvent('keydown', { key: 'Escape', bubbles: true })); });
  assert.equal(d.querySelector('.inline-citation-preview'), null);
  assert.equal(button.getAttribute('aria-describedby'), null);

  await act(async () => button.click());
  assert.deepEqual(opened, ['capture:' + id]);
});

test('AnswerView collapses citations by default in compact mode with grouped source chips and expands in full mode', async (t) => {
  const { d, root } = await domFixture(t);
  const answer: Answer = {
    answer: 'Summary text.',
    runId: 'run-2',
    trace: [],
    citations: [
      { id: '11111111-1111-4111-8111-111111111111', appName: 'OpenCode', capturedAt: '2026-11-06T08:00:00Z', excerpt: 'First body' },
      { id: '22222222-2222-4222-8222-222222222222', appName: 'OpenCode', capturedAt: '2026-11-06T09:00:00Z', excerpt: 'Second body' },
      { id: '33333333-3333-4333-8333-333333333333', appName: 'Voice Notes', capturedAt: '2026-11-07T09:00:00Z', excerpt: '{"speaker":"Me","text":"Third body"}' },
    ],
  };

  await act(async () => root.render(React.createElement(AnswerView, { answer, onOpen: () => {}, compact: true })));
  const details = d.querySelector<HTMLDetailsElement>('details.citations')!;
  assert.equal(details.open, false);
  const summary = details.querySelector('.citations-summary')!.textContent!;
  assert.match(summary, /依据 · 3/);
  assert.match(summary, /OpenCode ×2/);
  assert.match(summary, /Voice Notes/);
  assert.match(details.textContent!, /Me: Third body/);

  await act(async () => root.render(React.createElement(AnswerView, { answer, onOpen: () => {}, compact: false })));
  assert.equal(d.querySelector<HTMLDetailsElement>('details.citations')!.open, true);
});

test('Sources shows one-click owner attribution for unattributed recording sources and opens owner context details', async (t) => {
  const { dom, d, root } = await domFixture(t);
  dom.window.location.hash = '#/connections?sourceId=feishu-rec-1';
  const patches: { path: string; body: unknown }[] = [];
  let ownerRelation: 'owner' | undefined;
  const api = {
    request: async (path: string, init?: RequestInit) => {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        patches.push({ path, body });
        ownerRelation = body.ownerRelation;
        return { id: 'feishu-rec-1', ownerRelation };
      }
      if (path === '/api/sources') {
        return {
          items: [{
            id: 'feishu-rec-1',
            name: 'Feishu Recordings',
            kind: 'feishu.recordings',
            deviceId: 'dev-1',
            platform: 'macos',
            retention: 'archive',
            enabled: true,
            ...(ownerRelation ? { ownerRelation } : {}),
            status: { state: 'idle' },
          }],
        };
      }
      if (path === '/api/connectors/status') return { feishu: { recordings: { enabled: true } } };
      if (path === '/api/plugins') return { instances: [] };
      if (path.startsWith('/api/source-items?')) return { items: [], nextCursor: null };
      if (path.startsWith('/api/library/browse')) return { sources: [{ id: 'feishu-rec-1', count: 3 }], sourcesTruncated: false };
      if (path.endsWith('/context')) return { version: 0, description: '' };
      throw new Error('Unexpected API call: ' + path);
    },
  } as unknown as Api;

  await act(async () => root.render(React.createElement(Sources, { api, onOpen: () => {}, onImport: () => {} })));
  assert.match(d.body.textContent!, /录音归属未设置/);
  const ownerDetails = d.querySelector<HTMLDetailsElement>('.source-owner-context')!;
  assert.equal(ownerDetails.open, true);

  const quickButton = [...d.querySelectorAll('button')].find((b) => b.textContent?.trim() === '设为我的表达')!;
  assert.ok(quickButton);
  await act(async () => quickButton.click());
  assert.deepEqual(patches, [{ path: '/api/sources/feishu-rec-1', body: { ownerRelation: 'owner' } }]);
  assert.doesNotMatch(d.body.textContent!, /录音归属未设置/);
});
