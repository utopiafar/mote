import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { configureLocale } from '@mote/shared/i18n';
import {
  defaultSpendingViewPreferences, spendingPresetLayout,
  type SpendingLedgerEntry, type SpendingLedgerSummaryResponse,
} from '@mote/shared/spending-ledger';
import type { Api } from '../src/api.js';
import { analyzeLedger, pairedWidgets, yearCalendar } from '../src/plugins/spending-ledger/types-and-model.js';

configureLocale(() => 'zh-CN');
const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://localhost/' });
Object.assign(globalThis, {
  window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true,
});
const { createRoot } = await import('react-dom/client');
const { SpendingLedgerPage } = await import('../src/plugins/spending-ledger/SpendingLedgerPage.js');

function sample(count: number): SpendingLedgerSummaryResponse {
  const entries: SpendingLedgerEntry[] = Array.from({ length: count }, (_, i) => {
    const date = '2024-02-' + String(i + 1).padStart(2, '0');
    return {
      id: 'entry-' + i, date, occurredAt: date + 'T04:30:00Z', merchant: 'Fixture ' + i,
      itemSummary: 'Generated item', amount: 10 * (i + 1), currency: 'CNY',
      channel: i % 2 ? 'Card' : 'Wallet', category: i % 2 ? 'shopping' : 'dining',
      status: i < 2 ? 'detected' : 'confirmed', evidenceId: 'e-' + i, evidenceExcerpt: 'Generated receipt ' + i,
      source: 'inferred', ownerNote: '', createdAt: '', updatedAt: '',
    };
  });
  return {
    from: '2024-02-01', to: '2024-02-29', today: '2024-02-18', timeZone: 'Asia/Shanghai', modelConfigured: true,
    monthlyBudget: 6000, defaultCurrency: 'CNY', viewPreferences: defaultSpendingViewPreferences(),
    entries, totalsByCurrency: [], byCategory: [], topMerchants: [], dailyTotals: [],
  };
}

async function render(t: TestContext, count = 5, unsupported = false) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2024-02-18T12:00:00Z') });
  dom.window.localStorage.clear();
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(() => { act(() => root.unmount()); container.remove(); });
  const summary = sample(count);
  const opened: string[] = [];
  const calls: { path: string; method: string; body: Record<string, any> }[] = [];
  const api = {
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = JSON.parse(String(init?.body ?? '{}'));
      calls.push({ path, method, body });
      if (method === 'GET') {
        const params = new URL(path, 'http://localhost').searchParams;
        const from = params.get('from')!, to = params.get('to')!;
        return { ...summary, from, to, entries: summary.entries.filter(e => e.date >= from && e.date <= to) };
      }
      if (method === 'PUT') {
        if (unsupported) throw new Error('Unsupported fixture API');
        return summary.viewPreferences = body;
      }
      if (method === 'PATCH') {
        const index = summary.entries.findIndex(e => path.endsWith('/' + e.id));
        assert.ok(index >= 0);
        return summary.entries[index] = { ...summary.entries[index], ...body };
      }
      if (method === 'DELETE') summary.entries = summary.entries.filter(e => !path.endsWith('/' + e.id));
      if (method === 'POST') summary.entries.push({ ...sample(1).entries[0], ...body, id: 'added' });
      return {};
    },
  } as unknown as Api;
  await act(async () => { root.render(React.createElement(SpendingLedgerPage, { api, onOpen: ref => opened.push(ref) })); });
  const get = (selector: string) => {
    const node = container.querySelector<HTMLElement>(selector);
    assert.ok(node, selector);
    return node;
  };
  const click = async (selector: string) => act(async () => {
    get(selector).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, cancelable: true }));
  });
  const select = async (preset: string) => {
    await click('.sp-controls .sp-primary');
    await click(`[data-preset="${preset}"]`);
    await click('dialog footer .sp-primary');
  };
  const ids = () => [...container.querySelectorAll<HTMLElement>('[data-widget]')].map(el => el.dataset.widget);
  const list = () => [...container.querySelectorAll('article.sp-row')];
  return { container, get, click, select, calls, opened, ids, list, summary };
}

test('presets, pairing, drawer and inline controls persist order, size and visibility', async t => {
  const { get, click, select, calls, ids } = await render(t);
  assert.deepEqual(ids(), ['pulse-gauge', 'category-donut', 'ai-triage', 'calendar-heatmap']);
  assert.equal(calls.filter(c => c.method === 'GET').length, 2);
  for (const [name, count] of [['atlas', 5], ['deep', 5], ['all', 9], ['balanced', 4]] as const) {
    await select(name);
    assert.equal(ids().length, count);
    assert.equal(calls.at(-1)?.body.preset, name);
  }
  await click('.sp-controls .sp-primary');
  const part = '[data-part="pulse-gauge"] ';
  await click(part + 'button[aria-label^="下移"]');
  assert.equal(ids()[1], 'pulse-gauge');
  await click(part + '.sp-width');
  assert.equal(calls.at(-1)?.body.layout[1].span, 'full');
  assert.ok(get('[data-widget="category-donut"]').classList.contains('sp-wide'), 'single half fills a row');
  await click(part + '[role="switch"]');
  assert.equal(ids().length, 3);
  await click(part + '[role="switch"]');
  await click('button[aria-label="页内快捷排序"]');
  await click('dialog footer .sp-primary');
  await click('[data-widget="pulse-gauge"] .sp-inline button[aria-label^="上移"]');
  assert.equal(ids()[0], 'pulse-gauge');
  await click('[data-widget="category-donut"] .sp-inline button:last-child');
  assert.equal(ids().length, 3);
  await click('.sp-controls .sp-primary');
  assert.equal(JSON.parse(get('dialog pre').textContent!).preset, 'custom');
  await click('dialog footer button:first-child');
  assert.equal(ids().length, 4);
  assert.deepEqual(calls.at(-1), { path: '/api/plugins/spending-ledger/preferences', method: 'PUT',
    body: { ...defaultSpendingViewPreferences(), monthlyBudget: null } });
  assert.equal(calls.filter(c => c.method === 'GET').length, 2, 'layouts do not refetch summaries');
  assert.equal(pairedWidgets(spendingPresetLayout('all')).size, 4);
});

test('category, time, channel, tree, merchant and date share focus, with evidence and lazy year loading', async t => {
  const { container, get, click, select, calls, list, opened } = await render(t);
  await select('all');
  await click('path[data-category="dining"]');
  assert.equal(list().length, 3);
  assert.equal(get('[data-day="2024-02-02"]').dataset.value, '0');
  assert.equal(get('[data-day="2024-02-01"]').dataset.value, '10');
  assert.equal(container.querySelectorAll('[data-slot]').length, 42);
  await click('[data-slot="3-2"]');
  assert.equal(list().length, 1);
  assert.match(list()[0].textContent!, /Fixture 0/);
  assert.equal(container.querySelectorAll('.sp-filters .sp-tonal').length, 2);
  await click('.sp-filters .sp-link');
  assert.equal(list().length, 5);
  await click('[data-node="Card"]');
  assert.equal(list().length, 2);
  await click('[data-tree="shopping"]');
  await click('[data-merchant="Fixture 1"]');
  assert.equal(list().length, 1);
  await click('.sp-filters .sp-link');
  await click('[data-choice="year"]');
  assert.equal(calls.filter(c => c.method === 'GET').length, 3);
  assert.match(calls.filter(c => c.method === 'GET').at(-1)!.path, /-01-01&to=\d+-12-31/);
  assert.equal(container.querySelectorAll('[data-day]').length, 366);
  await click('[data-choice="rhythm"]');
  assert.equal(calls.filter(c => c.method === 'GET').length, 3);
  await click('[data-day="2024-02-01"]');
  assert.equal(list().length, 1);
  assert.match(get('dialog blockquote').textContent!, /Generated receipt 0/);
  await click('dialog .sp-link');
  assert.deepEqual(opened, ['capture:e-0']);
  await click('.sp-filters .sp-link');
  await click('.sp-insights button');
  assert.ok(get('.sp-evidence'));
});

test('review includes pending transactions, keeps confirmed spend, removes ignored spend and collapses', async t => {
  const { get, click, calls, container } = await render(t);
  assert.equal(get('.sp-summary strong').textContent, '¥150.00');
  await click('.sp-review .sp-tonal');
  assert.deepEqual(calls.find(c => c.method === 'PATCH')?.body, { status: 'confirmed' });
  assert.equal(get('.sp-review .sp-tag').textContent, '1');
  assert.equal(get('.sp-summary strong').textContent, '¥150.00');
  await click('.sp-review .sp-flex button:nth-of-type(2)');
  assert.equal(get('.sp-summary strong').textContent, '¥130.00');
  assert.match(get('.sp-summary').textContent!, /4 笔/);
  assert.equal(container.querySelector('.sp-review'), null);
  assert.match(get('[data-widget="ai-triage"]').textContent!, /本月账单已全部核对/);
  assert.equal(container.querySelectorAll('article.ignored').length, 1);
});

test('manual entry, inline editing, viewing original evidence and deleting a row use the ledger endpoints', async t => {
  const { get, click, calls, opened, list } = await render(t);
  const submit = (selector: string) => act(async () => {
    get(selector).dispatchEvent(new dom.window.Event('submit', { bubbles: true, cancelable: true }));
  });
  const set = (key: string, value: string) => { (get('form [name="' + key + '"]') as HTMLInputElement).value = value; };
  await click('.sp-controls button:nth-child(4)');
  set('merchant', 'Generated bookshop');
  set('date', '2024-02-08');
  set('currency', 'USD');
  set('category', 'shopping');
  set('amount', '12.34');
  set('channel', 'Card');
  await submit('dialog form.sp-form');
  const added = calls.find(c => c.method === 'POST')!;
  assert.equal(added.path, '/api/plugins/spending-ledger/entries');
  assert.deepEqual(added.body, { date: '2024-02-08', amount: 12.34, merchant: 'Generated bookshop',
    currency: 'USD', category: 'shopping', channel: 'Card', itemSummary: '' });
  assert.equal(list().length, 6);
  await click('article button[aria-label="编辑"]');
  set('amount', '37');
  set('category', 'bills');
  await submit('article.sp-row form');
  const edit = calls.find(c => c.method === 'PATCH')!;
  assert.equal(edit.body.amount, 37);
  assert.equal(edit.body.category, 'bills');
  await click('article .sp-link');
  await click('dialog .sp-link');
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^capture:e-/);
  await click('article button[aria-label="移除"]');
  await click('article .sp-danger');
  assert.equal(list().length, 5);
});

for (const size of [0, 5]) test('all widgets handle ' + size + ' entries and unsupported preference writes', async t => {
  const { container, ids, select, click } = await render(t, size, true);
  await select('all');
  assert.equal(ids().length, 9);
  assert.doesNotMatch(container.innerHTML, /NaN|Infinity/);
  await click('[data-choice="year"]');
  await click('[data-choice="category"]');
  assert.equal(container.querySelectorAll('[data-day]').length, 366);
  assert.doesNotMatch(container.innerHTML, /NaN|Infinity/);
  assert.equal(container.querySelector('[role="alert"]'), null);
});

test('the model respects the summary clock, compares the matching days and never invents a conversion', () => {
  const data = sample(9), previous = sample(3);
  data.entries[0].occurredAt = '2024-02-01T16:30:00Z';
  data.entries[0].currency = 'USD';
  data.entries[1].currency = 'XYZ';
  previous.entries[2].date = '2024-01-22';
  const model = analyzeLedger(data, previous, {}, { ...defaultSpendingViewPreferences(), monthlyBudget: 0 });
  assert.equal(model.budget, 0);
  assert.equal(model.rows[0].slot, '4-0');
  assert.equal(model.rows[0].value, 72);
  assert.equal(model.rows[1].rated, false);
  assert.equal(model.total, 492);
  assert.equal(model.categories.find(c => c.key === 'dining')?.prev, 10);
  assert.equal(yearCalendar(data, {}).calendar.length, 366);
});

test('budget quick picks and a custom override can be turned off or returned to the plugin setting', async t => {
  const { get, calls, click } = await render(t);
  const budget = '.sp-controls button[aria-label="月度预算"]';
  assert.match(get(budget).textContent!, /6,000/);
  await click(budget);
  await click('.sp-budget button:nth-child(2)');
  assert.equal(calls.at(-1)?.body.monthlyBudget, 8000);
  await click(budget);
  (get('dialog input[name="budget"]') as HTMLInputElement).value = '7150.25';
  await click('dialog button[type="submit"]');
  assert.equal(calls.at(-1)?.body.monthlyBudget, 7150.25);
  await click(budget);
  await click('dialog .sp-panel-body .sp-between button:first-child');
  assert.equal(calls.at(-1)?.body.monthlyBudget, 0);
  assert.match(get('.sp-summary').textContent!, /预算已关/);
  await click(budget);
  await click('dialog .sp-link');
  assert.equal(calls.at(-1)?.body.monthlyBudget, null);
  assert.match(get(budget).textContent!, /6,000/);
});

test('single-currency months stay native, annual totals use their own base, and filters do not inflate the budget', () => {
  const month = sample(9);
  month.entries.forEach(e => { e.currency = 'USD'; });
  const model = analyzeLedger(month, undefined, { category: 'dining' }, {});
  assert.equal(model.currency, 'USD');
  assert.equal(model.total, 250);
  assert.equal(model.whole, 450);
  assert.equal(model.balance, 383.33);
  assert.doesNotMatch(model.detail(model.rows), /参考汇率/);
  const annual = { ...month, entries: [...month.entries, { ...sample(1).entries[0], date: '2024-01-01' }] };
  const year = yearCalendar(annual, {});
  assert.equal(year.currency, 'CNY');
  assert.equal(year.calendar.find(d => d.date === '2024-02-01')?.value, 72);
  assert.equal(year.calendar.find(d => d.date === '2024-01-01')?.value, 10);
});
