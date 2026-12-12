import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { configureLocale } from '@mote/shared/i18n';
import type { BrowsingFootprintSummaryResponse } from '@mote/shared/browsing-footprint';
import type { SpendingLedgerSummaryResponse } from '@mote/shared/spending-ledger';
import type { TimeAllocationSummaryResponse } from '@mote/shared/time-allocation';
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
const { BrowsingFootprintPage } = await import('../src/plugins/browsing-footprint/BrowsingFootprintPage.js');
const { SpendingLedgerPage } = await import('../src/plugins/spending-ledger/SpendingLedgerPage.js');
const { TimeAllocationPage } = await import('../src/plugins/time-allocation/TimeAllocationPage.js');

const tick = () => new Promise(resolve => setTimeout(resolve, 25));

test('BrowsingFootprintPage, SpendingLedgerPage, and TimeAllocationPage render summary data and trigger actions', async t => {
  const calls: Array<{ path: string; method: string }> = [];
  const openedRefs: string[] = [];

  const api = {
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      calls.push({ path, method });
      if (path.startsWith('/api/plugins/browsing-footprint/summary')) {
        const res: BrowsingFootprintSummaryResponse = {
          from: '2026-11-01',
          to: '2026-11-07',
          timeZone: 'Asia/Shanghai',
          today: '2026-11-07',
          modelConfigured: true,
          totalItems: 1,
          byApp: [{ appId: 'com.taobao.taobao', appName: 'Taobao', count: 1 }],
          byKind: { post: 0, product: 1, article: 0, video: 0, webpage: 0, chat_topic: 0, other: 0 },
          topTopics: [{ topic: 'Headphones', count: 1 }],
          digests: [{ date: '2026-11-05', timeZone: 'Asia/Shanghai', headline: 'Headphone shopping', summary: 'Checked Sony XM5', topTopics: ['Headphones'], itemCount: 1, analyzedAt: '2026-11-05T10:00:00Z', updatedAt: '2026-11-05T10:00:00Z' }],
          items: [{
            id: 'bf_1', date: '2026-11-05', capturedAt: '2026-11-05T03:00:00Z', platform: 'android', deviceId: 'dev-1',
            appId: 'com.taobao.taobao', appName: 'Taobao', kind: 'product', title: 'Sony WH-1000XM5', summary: '¥1899',
            url: null, topic: 'Headphones', evidenceId: 'ev-1', source: 'inferred', createdAt: '', updatedAt: '',
          }],
        };
        return res;
      }
      if (path.startsWith('/api/plugins/spending-ledger/summary')) {
        const res: SpendingLedgerSummaryResponse = {
          from: '2026-10-08',
          to: '2026-11-07',
          timeZone: 'Asia/Shanghai',
          today: '2026-11-07',
          modelConfigured: true,
          totalsByCurrency: [{ currency: 'CNY', total: 1899, count: 1 }],
          byCategory: [{ category: 'digital', currency: 'CNY', total: 1899, count: 1 }],
          topMerchants: [{ merchant: 'Sony Flagship', currency: 'CNY', total: 1899, count: 1 }],
          dailyTotals: [{ date: '2026-11-05', currency: 'CNY', total: 1899, count: 1 }],
          entries: [{
            id: 'sp_1', date: '2026-11-05', occurredAt: '2026-11-05T03:05:00Z', merchant: 'Sony Flagship', itemSummary: 'WH-1000XM5',
            amount: 1899, currency: 'CNY', category: 'digital', channel: 'Taobao', status: 'detected',
            evidenceId: 'ev-2', evidenceExcerpt: 'Paid ¥1899', source: 'inferred', ownerNote: '', createdAt: '', updatedAt: '',
          }],
        };
        return res;
      }
      if (path.startsWith('/api/plugins/time-allocation/summary')) {
        const res: TimeAllocationSummaryResponse = {
          from: '2026-11-01',
          to: '2026-11-07',
          timeZone: 'Asia/Shanghai',
          today: '2026-11-07',
          modelConfigured: true,
          totalMeasuredMs: 5_400_000,
          totalMediaPlaybackMs: 900_000,
          categories: { work: 5_400_000, communication: 0, learning: 0, shopping: 0, entertainment: 0, life: 0, other: 0 },
          topApps: [{ appId: 'com.microsoft.VSCode', appName: 'VS Code', platform: 'macos', durationMs: 5_400_000, category: 'work' }],
          days: [{
            date: '2026-11-05', timeZone: 'Asia/Shanghai', totalMeasuredMs: 5_400_000, mediaPlaybackMs: 900_000,
            categories: { work: 5_400_000, communication: 0, learning: 0, shopping: 0, entertainment: 0, life: 0, other: 0 },
            apps: [{ appId: 'com.microsoft.VSCode', appName: 'VS Code', platform: 'macos', durationMs: 5_400_000, category: 'work' }],
            summary: 'Deep coding session in VS Code', focusInsight: 'Minimal context switching', source: 'inferred', analyzedAt: '2026-11-05T10:00:00Z', updatedAt: '',
          }],
          overrides: [],
        };
        return res;
      }
      return {};
    },
  } as unknown as Api;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => { root.unmount(); });
    container.remove();
  });

  // 1. BrowsingFootprintPage
  await act(async () => { root.render(React.createElement(BrowsingFootprintPage, { api, onOpen: ref => openedRefs.push(ref) })); });
  await act(tick);
  assert.ok(container.textContent?.includes('Sony WH-1000XM5'));
  const viewBtn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('查看证据'));
  assert.ok(viewBtn);
  await act(async () => { viewBtn.click(); });
  assert.deepEqual(openedRefs, ['capture:ev-1']);

  // 2. SpendingLedgerPage
  await act(async () => { root.render(React.createElement(SpendingLedgerPage, { api, onOpen: ref => openedRefs.push(ref) })); });
  await act(tick);
  assert.ok(container.textContent?.includes('Sony Flagship'));
  assert.ok(container.textContent?.includes('1899.00'));

  // 3. TimeAllocationPage
  await act(async () => { root.render(React.createElement(TimeAllocationPage, { api })); });
  await act(tick);
  assert.ok(container.textContent?.includes('VS Code'));
  assert.ok(container.textContent?.includes('1h 30m'));
  assert.ok(container.textContent?.includes('Deep coding session in VS Code'));
  assert.ok(calls.some(c => c.path.startsWith('/api/plugins/browsing-footprint/summary')));
  assert.ok(calls.some(c => c.path.startsWith('/api/plugins/spending-ledger/summary')));
  assert.ok(calls.some(c => c.path.startsWith('/api/plugins/time-allocation/summary')));
});
