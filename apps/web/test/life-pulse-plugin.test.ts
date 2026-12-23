import test, { type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { configureLocale } from '@mote/shared/i18n';
import type { LifePulseBriefRecord, LifePulseEvidenceItem, LifePulseSummaryResponse } from '@mote/shared/life-pulse';
import type { Api } from '../src/api.js';

configureLocale(() => 'zh-CN');
const dom = new JSDOM('<!doctype html><body></body>', { url: 'http://localhost/#/life-pulse' });
Object.assign(globalThis, { React, window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true });
const { createRoot } = await import('react-dom/client');
const { LifePulsePage } = await import('../src/plugins/life-pulse/LifePulsePage.js');
const { lifePulse } = await import('../src/plugins/life-pulse/plugin.js');

const select = (selector: string) => {
  const el = document.querySelector<HTMLElement>(selector);
  assert.ok(el, `Missing element: ${selector}`);
  return el;
};
const click = async (selector: string) => {
  await act(async () => { select(selector).dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true })); });
};
const change = async (selector: string, value: string) => {
  await act(async () => {
    const input = select(selector) as HTMLSelectElement;
    input.value = value;
    input.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
  });
};

async function render(t: TestContext, empty = false) {
  const element = document.createElement('div');
  document.body.appendChild(element);
  const app = createRoot(element);
  t.after(async () => { await act(async () => app.unmount()); element.remove(); });
  const requests: URL[] = [], posts: Record<string, unknown>[] = [], opened: string[] = [];
  const evidence: LifePulseEvidenceItem = {
    kind: 'capture', id: 'capture:fixture', title: 'Generated note', excerpt: 'Generated excerpt',
    occurredAt: '2025-01-01T05:00:00Z', sourceLabel: 'Fixture', openTarget: { kind: 'capture', id: 'fixture' },
  };
  const counts = { records: empty ? 0 : 3, memories: 0, insights: 0, milestones: 0 };
  const api = {
    async request(path: string, init?: RequestInit) {
      const url = new URL(path, 'http://localhost');
      requests.push(url);
      const params = url.searchParams;
      if (url.pathname.endsWith('/analyze')) {
        const body = JSON.parse(String(init?.body));
        posts.push(body);
        return { periodKey: body.period, analyzed: true, skipped: false };
      }
      if (url.pathname.endsWith('/evidence')) {
        return { date: params.get('date'), timeZone: params.get('tz'), counts, items: empty ? [] : [evidence], brief: null };
      }
      assert.equal(url.pathname, '/api/plugins/life-pulse/summary');
      const granularity = params.get('granularity') as LifePulseSummaryResponse['granularity'];
      const periodKey = params.get('period')!;
      const compareMode = params.get('compare') as LifePulseSummaryResponse['compareMode'];
      const timeZone = params.get('tz')!;
      const from = periodKey + (granularity === 'year' ? '-01-01' : granularity === 'month' ? '-01' : '');
      const to = granularity === 'year' ? periodKey + '-12-31' : granularity === 'month' ?
        new Date(Date.UTC(Number(from.slice(0, 4)), Number(from.slice(5, 7)), 0)).toISOString().slice(0, 10) : from;
      const totalDays = (Date.parse(to) - Date.parse(from)) / 86400000 + 1;
      const comparison = compareMode !== 'none';
      const metric = (value: number) => ({
        value, previousValue: comparison ? 0 : null, delta: comparison ? value : null, deltaPct: null, sparkline: [value, 0, 0],
      });
      const point = (index: number) => ({ ...counts, records: index ? 0 : counts.records, total: index ? 0 : counts.records,
        compareTotal: comparison ? 1 : null });
      const brief: LifePulseBriefRecord | null = posts.length ? {
        granularity, periodKey, timeZone, headline: 'Generated headline ' + posts.length, summary: 'Generated recap',
        analyzedAt: evidence.occurredAt, updatedAt: evidence.occurredAt, source: 'llm', stale: false, inputHash: 'fixture',
        milestones: [{ id: 'm', title: 'Generated milestone', category: 'Generated', date: from, detail: 'Detail', evidenceIds: [evidence.id] }],
        insights: [{ id: 'i', title: 'Generated insight', tag: 'Tag', detail: 'Pattern', evidenceIds: [evidence.id] }],
      } : null;
      return {
        granularity, periodKey, timeZone, from, to, today: new Date().toLocaleDateString('en-CA'), modelConfigured: !empty,
        compareMode, comparePeriodKey: comparison ? '2024' : null, compareFrom: null, compareTo: null,
        kpis: { records: metric(counts.records), memories: metric(0), insights: metric(0), milestones: metric(0) },
        totalDays, activeDays: empty ? 0 : 1, streakDays: empty ? 0 : 1,
        sourceBreakdown: empty ? [] : [{ key: 'capture', count: 3, pct: 100 }],
        dailySeries: granularity === 'day' ? [] : Array.from({ length: totalDays }, (_, i) => ({
          ...point(i), date: new Date(Date.parse(from) + i * 86400000).toISOString().slice(0, 10),
        })),
        monthlySeries: granularity === 'year' ? Array.from({ length: 12 }, (_, i) => ({ ...point(i), month: periodKey + '-' + String(i + 1).padStart(2, '0') })) : [],
        hourlyPulse: granularity === 'day' ? Array.from({ length: 24 }, (_, hour) => ({ ...point(hour), hour })) : [],
        timelineNodes: !empty && granularity === 'day' ? [evidence] : [], evidenceIndex: { [evidence.id]: evidence }, brief,
      } satisfies LifePulseSummaryResponse;
    },
  } as Api;
  await act(async () => { app.render(React.createElement(LifePulsePage, { api, onOpen: id => opened.push(id) })); });
  const summary = () => requests.filter(u => u.pathname.endsWith('/summary')).at(-1)!.searchParams;
  return { summary, requests, posts, opened };
}

test('standalone navigation, comparisons, month and year cells drill into a day and open the original', async t => {
  const page = lifePulse.pages![0];
  assert.equal(page.standalone, true);
  assert.equal(page.icon, 'chart-pie');
  assert.equal(page.route, 'life-pulse');
  assert.deepEqual(page.requires, ['http:GET:/api/plugins/life-pulse/summary']);
  const { summary, requests, opened } = await render(t);
  assert.equal(summary().get('granularity'), 'month');
  assert.equal(document.querySelectorAll('.lp-kpi').length, 4);
  assert.equal(document.querySelectorAll('.lp-spark').length, 4);
  assert.equal(summary().get('compare'), 'previous');
  assert.equal(select('[data-metric=records] .lp-delta').textContent, '+3', 'show absolute change for a zero baseline');
  const initial = summary().get('period');
  await click('[aria-label="上一期"]');
  assert.notEqual(summary().get('period'), initial);
  await click('[aria-label="下一期"]');
  assert.equal(summary().get('period'), initial);
  await change('.lp-select select', 'none');
  assert.equal(summary().get('compare'), 'none');
  assert.equal(document.querySelector('.lp-compare'), null);
  assert.equal(document.querySelector('.lp-delta'), null);
  await change('.lp-select select', 'year_ago');
  assert.equal(summary().get('compare'), 'year_ago');
  assert.ok(select('.lp-compare'));
  await click('[data-metric=records]');
  assert.match(select('[role=dialog]').textContent!, /记忆已计入记录总量/);
  await click('[aria-label="关闭"]');
  await click('.lp-calendar [data-date]');
  assert.match(select('[role=dialog]').textContent!, /Generated excerpt/);
  const selected = requests.at(-1)!.searchParams.get('date');
  await click('.lp-drawer .primary');
  assert.equal(summary().get('period'), selected);
  assert.equal(summary().get('granularity'), 'day');
  assert.equal(document.querySelectorAll('.lp-hit').length, 24);
  await click('.lp-node');
  await click('.lp-evidence button');
  assert.deepEqual(opened, ['capture:fixture']);
  assert.equal(document.querySelector('[role=dialog]'), null);
  await click('.lp-segment button:nth-child(3)');
  assert.equal(summary().get('granularity'), 'year');
  assert.ok(document.querySelectorAll('.lp-year [data-date]').length >= 365);
  assert.equal(document.querySelectorAll('.lp-hit').length, 12);
  await click('.lp-year [data-date][tabindex="0"]');
  assert.match(select('[role=dialog]').textContent!, /Generated note/);
  await click('.lp-drawer .primary');
  assert.match(summary().get('period')!, /-01-01$/);
  await click('.lp-segment button:nth-child(2)');
  assert.equal(summary().get('granularity'), 'month');
});

test('manual generation revalidates resources, retains citations and forces a second generation', async t => {
  const { posts, opened, requests } = await render(t);
  assert.match(select('.lp-brief').textContent!, /尚未提炼/);
  await click('.lp-analyze');
  assert.equal(posts[0].force, false);
  assert.equal(posts[0].granularity, 'month');
  assert.equal(requests.filter(u => u.pathname.endsWith('/summary')).length, 2);
  assert.match(select('.lp-brief').textContent!, /已缓存/);
  assert.match(select('.lp-brief').textContent!, /Generated headline 1/);
  for (const selector of ['.lp-story', '.lp-pattern']) {
    await click(selector);
    assert.match(select('[role=dialog]').textContent!, /Generated excerpt/);
    await click('.lp-evidence button');
  }
  assert.deepEqual(opened, ['capture:fixture', 'capture:fixture']);
  await click('.lp-analyze');
  assert.equal(posts[1].force, true);
  assert.match(select('.lp-brief').textContent!, /Generated headline 2/);
});

test('empty cold start without a model stays navigable and never posts analysis', async t => {
  const { posts } = await render(t, true);
  assert.match(select('.lp-brief').textContent!, /配置模型/);
  assert.match(select('.lp-column').textContent!, /本期暂无记录/);
  assert.equal((select('.lp-analyze') as HTMLButtonElement).disabled, true);
  await click('.lp-analyze');
  assert.equal(posts.length, 0);
  await click('.lp-calendar [data-date]');
  assert.match(select('[role=dialog]').textContent!, /没有可查看的证据/);
  await click('.lp-drawer .primary');
  assert.match(select('.lp-column').textContent!, /当天暂无关键节点/);
  assert.doesNotMatch(document.body.textContent!, /NaN|undefined/);
});
