import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { configureLocale } from '@mote/shared/i18n';
import type { SpendingLedgerSummaryResponse } from '@mote/shared/spending-ledger';
import type { TimeAllocationSummaryResponse } from '@mote/shared/time-allocation';
import type { BrowsingFootprintSummaryResponse } from '@mote/shared/browsing-footprint';
import type { Api } from '../src/api.js';

configureLocale(() => 'zh-CN');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
Object.assign(globalThis, {
  window: dom.window,
  document: dom.window.document,
  HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
});

const { createRoot } = await import('react-dom/client');
const { SpendingLedgerPage } = await import('../src/plugins/spending-ledger/SpendingLedgerPage.js');
const { TimeAllocationPage } = await import('../src/plugins/time-allocation/TimeAllocationPage.js');
const { BrowsingFootprintPage } = await import('../src/plugins/browsing-footprint/BrowsingFootprintPage.js');

const tick = () => new Promise(resolve => setTimeout(resolve, 20));

function setInputValue(el: HTMLInputElement | HTMLSelectElement, value: string) {
  const proto = el.tagName === 'SELECT' ? dom.window.HTMLSelectElement.prototype : dom.window.HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
  setter?.call(el, value);
  el.dispatchEvent(new dom.window.Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }));
  el.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
}

test('UX-01 SpendingLedger defaults to incremental analyze, supports date/currency/inline edit and model link', async t => {
  const calls: Array<{ path: string; method: string; body?: Record<string, unknown> }> = [];
  let modelConfigured = false;
  const summary: SpendingLedgerSummaryResponse = {
    from: '2026-11-17',
    to: '2026-12-16',
    timeZone: 'Asia/Shanghai',
    today: '2026-12-16',
    modelConfigured: false,
    totalsByCurrency: [{ currency: 'CNY', total: 42.5, count: 1 }],
    byCategory: [{ category: 'dining', currency: 'CNY', total: 42.5, count: 1 }],
    topMerchants: [{ merchant: 'Generated Cafe', currency: 'CNY', total: 42.5, count: 1 }],
    dailyTotals: [{ date: '2026-12-15', currency: 'CNY', total: 42.5, count: 1 }],
    entries: [{
      id: 'sp_gen_1',
      date: '2026-12-15',
      occurredAt: '2026-12-15T04:00:00.000Z',
      merchant: 'Generated Cafe',
      itemSummary: 'Latte',
      amount: 42.5,
      currency: 'CNY',
      category: 'dining',
      channel: 'Alipay',
      status: 'detected',
      evidenceId: null,
      evidenceExcerpt: '',
      source: 'inferred',
      ownerNote: '',
      createdAt: '2026-12-15T04:00:00.000Z',
      updatedAt: '2026-12-15T04:00:00.000Z',
    }],
  };
  const api = {
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
      calls.push({ path, method, body });
      if (path.startsWith('/api/plugins/spending-ledger/summary')) return { ...summary, modelConfigured };
      if (path === '/api/plugins/spending-ledger/analyze') {
        return { analyzedDates: ['2026-12-16'], skippedDates: [], failed: [], entriesAdded: 1, cappedFrom: '2026-11-16', truncatedDays: 5 };
      }
      return {};
    },
  } as unknown as Api;

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  t.after(() => { act(() => root.unmount()); container.remove(); });

  await act(async () => {
    root.render(React.createElement(SpendingLedgerPage, { api, onOpen: () => {} }));
    await tick();
  });

  // Unconfigured model shows direct setup link
  const modelLink = container.querySelector<HTMLAnchorElement>('a[href="#/system/models"]');
  assert.ok(modelLink, 'renders direct link to model settings when unconfigured');

  // Manual entry uses explicit date & chosen currency
  const add = Array.from(container.querySelectorAll('button')).find(button => button.textContent?.includes('记一笔'));
  assert.ok(add, 'opens the manual entry form');
  await act(async () => { add.click(); });
  const form = container.querySelector<HTMLFormElement>('form.sp-form')!;
  const dateInput = form.querySelector<HTMLInputElement>('input[type="date"]')!;
  const merchantInput = form.querySelector<HTMLInputElement>('input[type="text"]')!;
  const amountInput = form.querySelector<HTMLInputElement>('input[type="number"]')!;
  const currencySelect = form.querySelector<HTMLSelectElement>('select[aria-label="币种"]')!;
  await act(async () => {
    setInputValue(dateInput, '2026-12-10');
    setInputValue(merchantInput, 'Generated Bookshop');
    setInputValue(amountInput, '18.5');
    setInputValue(currencySelect, 'USD');
    await tick();
  });
  await act(async () => {
    form.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
  });
  const createCall = calls.find(c => c.path === '/api/plugins/spending-ledger/entries' && c.method === 'POST')!;
  assert.equal(createCall.body?.date, '2026-12-10');
  assert.equal(createCall.body?.currency, 'USD');
  assert.equal(createCall.body?.amount, 18.5);

  // Inline edit sends PATCH with updated amount and category
  const editBtn = container.querySelector<HTMLButtonElement>('button[aria-label="编辑"]')!;
  await act(async () => { editBtn.click(); await tick(); });
  const editForm = container.querySelector<HTMLFormElement>('article.sp-row form')!;
  const editAmount = editForm.querySelector<HTMLInputElement>('input[type="number"]')!;
  await act(async () => {
    setInputValue(editAmount, '55');
    await tick();
  });
  await act(async () => {
    editForm.dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
    await tick();
  });
  const patchCall = calls.find(c => c.path === '/api/plugins/spending-ledger/entries/sp_gen_1' && c.method === 'PATCH')!;
  assert.equal(patchCall.body?.amount, 55);

  // Now enable model and test primary (force:false) vs secondary (force:true) + truncation notice
  modelConfigured = true;
  await act(async () => {
    root.render(React.createElement(SpendingLedgerPage, { api: { ...api }, onOpen: () => {} }));
    await tick();
  });
  const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>('.sp-controls button'));
  const primaryBtn = buttons.find(b => b.textContent?.includes('AI 识别账单'))!;
  const forceBtn = buttons.find(b => b.textContent?.includes('重新分析'))!;
  await act(async () => { primaryBtn.click(); await tick(); });
  const firstAnalyze = calls.filter(c => c.path === '/api/plugins/spending-ledger/analyze')[0]!;
  assert.equal(firstAnalyze.body?.force, false);
  assert.match(container.textContent ?? '', /略过更早的 5 天/);

  await act(async () => { forceBtn.click(); await tick(); });
  const secondAnalyze = calls.filter(c => c.path === '/api/plugins/spending-ledger/analyze')[1]!;
  assert.equal(secondAnalyze.body?.force, true);
});

test('UX-02 TimeAllocation & BrowsingFootprint default to force:false and separate force:true re-analyze', async t => {
  const taBodies: Array<Record<string, unknown>> = [];
  const taApi = {
    request: async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/plugins/time-allocation/summary')) {
        return {
          from: '2026-12-10', to: '2026-12-16', timeZone: 'Asia/Shanghai', today: '2026-12-16',
          modelConfigured: true, totalMeasuredMs: 0, totalMediaPlaybackMs: 0,
          categories: { work: 0, communication: 0, learning: 0, shopping: 0, entertainment: 0, life: 0, other: 0 },
          topApps: [], days: [], overrides: [],
        } satisfies TimeAllocationSummaryResponse;
      }
      taBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return { analyzedDates: [], skippedDates: ['2026-12-16'], failed: [] };
    },
  } as unknown as Api;

  const bfBodies: Array<Record<string, unknown>> = [];
  const bfApi = {
    request: async (path: string, init?: RequestInit) => {
      if (path.startsWith('/api/plugins/browsing-footprint/summary')) {
        return {
          from: '2026-12-10', to: '2026-12-16', timeZone: 'Asia/Shanghai', today: '2026-12-16',
          modelConfigured: false, totalItems: 0, byApp: [],
          byKind: { post: 0, product: 0, article: 0, video: 0, webpage: 0, chat_topic: 0, other: 0 },
          topTopics: [], digests: [], items: [],
        } satisfies BrowsingFootprintSummaryResponse;
      }
      bfBodies.push(JSON.parse(String(init?.body ?? '{}')));
      return { analyzedDates: ['2026-12-16'], skippedDates: [], failed: [], itemsSaved: 2 };
    },
  } as unknown as Api;

  const container = document.createElement('div');
  document.body.append(container);
  const root = createRoot(container);
  t.after(() => { act(() => root.unmount()); container.remove(); });

  await act(async () => { root.render(React.createElement(TimeAllocationPage, { api: taApi })); await tick(); });
  const taBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('.ta-controls button'));
  await act(async () => { taBtns[0]!.click(); await tick(); });
  await act(async () => { taBtns[1]!.click(); await tick(); });
  assert.equal(taBodies[0]?.force, false);
  assert.equal(taBodies[1]?.force, true);

  await act(async () => { root.render(React.createElement(BrowsingFootprintPage, { api: bfApi, onOpen: () => {} })); await tick(); });
  assert.ok(container.querySelector('a[href="#/system/models"]'), 'BrowsingFootprint links to model config when unconfigured');
  const bfBtns = Array.from(container.querySelectorAll<HTMLButtonElement>('.ip-controls button'));
  await act(async () => { bfBtns[0]!.click(); await tick(); });
  await act(async () => { bfBtns[1]!.click(); await tick(); });
  assert.equal(bfBodies[0]?.force, false);
  assert.equal(bfBodies[1]?.force, true);
});
