import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { JSDOM } from 'jsdom';
import { configureLocale } from '@mote/shared/i18n';
import {
  CLIMATE_MAP_BUILD_ID,
  CLIMATE_MAP_PAGE_ID,
  CLIMATE_MAP_PLUGIN_ID,
  type ClimateDayRecord,
  type ClimateMapSettings,
  type ClimateMonthResponse,
  type ClimateYearResponse,
} from '@mote/shared/climate-map';
import type { PluginBuildView, PluginCenterView, ServerConfiguration } from '@mote/shared';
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
const { ClimateMapPage } = await import('../src/plugins/climate-map/ClimateMapPage.js');
const { SkillsPage } = await import('../src/plugins/plugin-center/SkillsPage.js');
const { PluginCenter } = await import('../src/plugins/plugin-center/PluginCenter.js');
const { webFeatures } = await import('../src/features/registry.js');
const { primaryDestination, isSettingsContext } = await import('../src/WorkspaceNavigation.js');
const { climateMap } = await import('../src/plugins/climate-map/plugin.js');
const { pluginContributions } = await import('../src/plugins/default-inventory.js');

const tick = () => new Promise(resolve => setTimeout(resolve, 25));

function makeDay(date: string, overrides: Partial<ClimateDayRecord> = {}): ClimateDayRecord {
  const day: ClimateDayRecord = {
    date,
    weather: 'blank',
    keyword: '',
    energy: null,
    pressure: null,
    summary: '',
    highlight: null,
    ownerNote: '',
    source: 'empty',
    activityMix: { create: 0, collab: 0, life: 0, chores: 0 },
    activities: [],
    evidence: [],
    evidenceCount: 0,
    analyzedAt: null,
    updatedAt: '',
    analysisState: 'quiet',
    ...overrides,
  };
  if (!overrides.analysisState) {
    day.analysisState = day.weather !== 'blank' ? 'analyzed' : day.evidenceCount > 0 ? 'unscanned' : 'quiet';
  }
  return day;
}

test('ClimateMapPage renders Month, Year, Widgets, Settings and calibrates state live', async t => {
  const days = new Map<string, ClimateDayRecord>();
  for (let d = 1; d <= 31; d++) {
    const key = `2026-12-${String(d).padStart(2, '0')}`;
    days.set(
      key,
      d === 10
        ? makeDay(key, {
            weather: 'flow',
            keyword: '破局',
            energy: 88,
            pressure: 35,
            summary: 'Generated clear day summary',
            source: 'inferred',
            evidenceCount: 1,
            evidence: [{ ref: 'capture:11111111-1111-4111-8111-111111111111', kind: 'note', label: 'Daily note', time: '10:00', excerpt: 'Generated excerpt' }],
          })
        : makeDay(key),
    );
  }
  let settings: ClimateMapSettings = {
    sources: { notes: true, chat: true, calendar: true, recordings: true, captures: true, memories: true },
    honestBlank: true,
    timeZone: 'Asia/Shanghai',
  };
  const openedRefs: string[] = [];
  const writes: Array<{ path: string; method: string; body: unknown }> = [];

  const api = {
    request: async (path: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (method !== 'GET') writes.push({ path, method, body });

      if (path.startsWith('/api/climate-map/month')) {
        const list = [...days.values()];
        const res: ClimateMonthResponse = {
          year: 2026,
          month: 12,
          timeZone: 'Asia/Shanghai',
          today: '2026-12-11',
          modelConfigured: true,
          days: list,
          summary: {
            recordedDays: list.filter(x => x.weather !== 'blank').length,
            blankDays: list.filter(x => x.weather === 'blank' && x.date <= '2026-12-11').length,
            sunnyDays: list.filter(x => ['flow', 'bright', 'calm'].includes(x.weather)).length,
            stormDays: list.filter(x => x.weather === 'tense').length,
            avgEnergy: 88,
            avgPressure: 35,
            counts: { flow: 1, bright: 0, calm: 0, steady: 0, tense: 0, drained: 0, blank: 10 },
          },
        };
        return res;
      }
      if (path.startsWith('/api/climate-map/year')) {
        const res: ClimateYearResponse = {
          year: 2026,
          timeZone: 'Asia/Shanghai',
          today: '2026-12-11',
          modelConfigured: true,
          days: [...days.values()].map(d => ({
            date: d.date,
            weather: d.weather,
            keyword: d.keyword,
            energy: d.energy,
            pressure: d.pressure,
            source: d.source,
            highlight: d.highlight,
            summary: d.summary,
            evidenceCount: d.evidenceCount,
          })),
          summary: {
            recordedDays: 1,
            blankDays: 10,
            sunnyDays: 1,
            avgEnergy: 88,
            counts: { flow: 1, bright: 0, calm: 0, steady: 0, tense: 0, drained: 0, blank: 10 },
          },
        };
        return res;
      }
      if (path.startsWith('/api/climate-map/day/') && path.includes('/confirm')) {
        const date = path.split('/')[4]!;
        const next = { ...days.get(date)!, source: 'owner' as const };
        days.set(date, next);
        return next;
      }
      if (path.startsWith('/api/climate-map/day/')) {
        const date = path.split('/')[4]!.split('?')[0]!;
        if (method === 'PUT') {
          const cur = days.get(date) ?? makeDay(date);
          const next: ClimateDayRecord = {
            ...cur,
            weather: body.weather ?? cur.weather,
            ownerNote: body.ownerNote ?? cur.ownerNote,
            energy: body.energy ?? cur.energy ?? 80,
            source: 'owner',
          };
          days.set(date, next);
          return next;
        }
        return days.get(date) ?? makeDay(date);
      }
      if (path === '/api/climate-map/settings') {
        if (method === 'PUT') settings = { ...settings, ...body };
        return settings;
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  } as unknown as Api;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  await act(async () => {
    root.render(React.createElement(ClimateMapPage, { api, onOpen: ref => openedRefs.push(ref), onPage: () => {} }));
    await tick();
    await tick();
  });

  // Select 2026-12-10 and confirm its inferred state
  const day10Btn = container.querySelector<HTMLButtonElement>('[data-climate-day="2026-12-10"]');
  assert.ok(day10Btn, 'renders 2026-12-10 day tile');
  await act(async () => { day10Btn.click(); await tick(); await tick(); });

  const confirmBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '确认');
  assert.ok(confirmBtn, 'inferred day shows Confirm button');
  await act(async () => { confirmBtn.click(); await tick(); await tick(); });
  assert.ok(writes.some(w => w.path.includes('/day/2026-12-10/confirm')));

  // Switch to Year tab and open Postcard modal
  const yearTab = [...container.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(b => b.textContent === '年度')!;
  await act(async () => { yearTab.click(); await tick(); await tick(); });
  const postcardBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('年度明信片'))!;
  assert.ok(postcardBtn, 'Year view shows annual postcard action');
  await act(async () => { postcardBtn.click(); await tick(); });
  assert.ok(container.querySelector('[role=dialog]'), 'Postcard modal opens');

  // Switch to Widgets tab and verify mobile stamp calls PUT
  const closeBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent === '关闭')!;
  await act(async () => { closeBtn.click(); await tick(); });
  const widgetTab = [...container.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(b => b.textContent === '小组件')!;
  await act(async () => { widgetTab.click(); await tick(); await tick(); });
  const stampBtn = container.querySelector<HTMLButtonElement>('.cm-phone-stamp-btn');
  assert.ok(stampBtn, 'Widgets tab renders mobile stamp buttons');
  await act(async () => { stampBtn.click(); await tick(); await tick(); });
  assert.ok(writes.some(w => w.method === 'PUT' && w.path.includes('/api/climate-map/day/2026-12-11')));

  // Switch to Settings tab and verify Long-term memories source toggle renders
  const settingsTab = [...container.querySelectorAll<HTMLButtonElement>('[role=tab]')].find(b => b.textContent === '设置')!;
  await act(async () => { settingsTab.click(); await tick(); await tick(); });
  assert.ok(container.textContent?.includes('长期记忆'), 'Settings tab includes long-term memories toggle');
});

test('ClimateMapPage renders honest analysis states, ensures once, and polls only while pending', async t => {
  const previousHidden = Object.getOwnPropertyDescriptor(document, 'hidden');
  let hidden = false;
  Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });
  t.after(() => {
    if (previousHidden) Object.defineProperty(document, 'hidden', previousHidden);
    else Reflect.deleteProperty(document, 'hidden');
  });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => t.mock.timers.reset());
  const flush = () => new Promise<void>(resolve => setImmediate(resolve));
  let days = [
    makeDay('2026-12-07', { weather: 'blank', evidenceCount: 1, analysisState: 'failed' }),
    makeDay('2026-12-08', {
      weather: 'steady', analysisState: 'analyzed', source: 'inferred', evidenceCount: 2,
      energy: 62, pressure: 30, summary: '专注推进代码与会议，节奏平稳',
    }),
    makeDay('2026-12-09', { weather: 'blank', evidenceCount: 1, analysisState: 'pending' }),
    makeDay('2026-12-10', { weather: 'blank', evidenceCount: 2, analysisState: 'unscanned' }),
    makeDay('2026-12-11', { weather: 'blank', evidenceCount: 0, analysisState: 'quiet' }),
  ];
  let ensureCalls = 0;
  let monthCalls = 0;
  const api = {
    request: async (path: string, init?: RequestInit) => {
      if (path === '/api/climate-map/month/ensure') {
        ensureCalls++;
        assert.deepEqual(JSON.parse(String(init?.body)), { year: 2026, month: 12 });
        return { queuedDates: ['2026-12-10'], pendingDates: ['2026-12-09'], alreadyAnalyzed: 1, modelAuthorized: true };
      }
      if (path.startsWith('/api/climate-map/month')) {
        monthCalls++;
        const counts = { flow: 0, bright: 0, calm: 0, steady: days.filter(day => day.weather === 'steady').length, tense: 0, drained: 0, blank: days.filter(day => day.weather === 'blank').length };
        const response: ClimateMonthResponse = {
          year: 2026, month: 12, timeZone: 'Asia/Shanghai', today: '2026-12-11', modelConfigured: true, days,
          summary: {
            recordedDays: days.filter(day => day.weather !== 'blank').length,
            blankDays: days.filter(day => day.weather === 'blank').length,
            sunnyDays: 0, stormDays: 0, avgEnergy: 62, avgPressure: 30, counts,
          },
        };
        return response;
      }
      if (path.startsWith('/api/climate-map/day/')) {
        const date = path.split('/')[4]!.split('?')[0]!;
        return days.find(day => day.date === date)!;
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  } as unknown as Api;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  await act(async () => {
    root.render(React.createElement(ClimateMapPage, { api, onOpen: () => {}, onPage: () => {} }));
    await flush();
    await flush();
  });

  assert.equal(ensureCalls, 1, 'one unscanned month triggers one ensure');
  assert.match(container.querySelector('[data-climate-day="2026-12-07"]')!.textContent!, /整理失败/);
  assert.match(container.querySelector('[data-climate-day="2026-12-08"]')!.textContent!, /平稳日常/);
  assert.match(container.querySelector('[data-climate-day="2026-12-09"]')!.textContent!, /整理中/);
  assert.match(container.querySelector('[data-climate-day="2026-12-10"]')!.textContent!, /待梳理 · 2 条资料/);
  assert.match(container.querySelector('[data-climate-day="2026-12-11"]')!.textContent!, /静夜/);
  assert.equal(container.querySelectorAll('.cm-analysis-dot').length > 0, true);

  const beforePoll = monthCalls;
  await act(async () => {
    t.mock.timers.tick(5_000);
    await flush();
  });
  assert.equal(monthCalls, beforePoll, 'pending polling no longer hammers /month every 5s');
  await act(async () => {
    t.mock.timers.tick(3_000);
    await flush();
  });
  assert.equal(monthCalls, beforePoll + 1, 'pending day refreshes after 8s backoff');
  assert.equal(ensureCalls, 1, 'refresh never repeats ensure');

  days = days.map(day => day.date === '2026-12-09'
    ? makeDay(day.date, { weather: 'steady', analysisState: 'analyzed', source: 'inferred', evidenceCount: 1, summary: 'Generated steady update' })
    : day);
  await act(async () => {
    t.mock.timers.tick(10_000);
    await flush();
    await flush();
  });
  assert.equal(ensureCalls, 1);
  const stoppedAt = monthCalls;
  await act(async () => { t.mock.timers.tick(30_000); await flush(); });
  assert.equal(monthCalls, stoppedAt, 'polling stops after every day leaves pending');
});

test('ClimateMapPage keeps quick-stamp composer open and preserves draft when save fails', async t => {
  const days = [makeDay('2026-12-11', { weather: 'blank', source: 'empty' })];
  const api = {
    request: async (path: string, init?: RequestInit) => {
      if (init?.method === 'PUT' && path.includes('/api/climate-map/day/')) {
        throw new Error('503 unavailable');
      }
      if (path.startsWith('/api/climate-map/month')) {
        return {
          year: 2026,
          month: 12,
          timeZone: 'Asia/Shanghai',
          today: '2026-12-11',
          modelConfigured: true,
          days,
          summary: { recordedDays: 0, blankDays: 1, sunnyDays: 0, stormDays: 0, avgEnergy: null, avgPressure: null, counts: { flow: 0, bright: 0, calm: 0, steady: 0, tense: 0, drained: 0, blank: 1 } },
        };
      }
      if (path.startsWith('/api/climate-map/day/')) return days[0];
      return {};
    },
  } as unknown as Api;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  await act(async () => {
    root.render(React.createElement(ClimateMapPage, { api, onOpen: () => {}, onPage: () => {} }));
    await tick();
    await tick();
  });

  const openStampBtn = [...container.querySelectorAll<HTMLButtonElement>('button')].find(b => b.textContent?.includes('记录今日'))!;
  await act(async () => { openStampBtn.click(); await tick(); });

  const input = container.querySelector<HTMLInputElement>('.cm-stamp-bar input.cm-input')!;
  assert.ok(input, 'Quick stamp composer opens');
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(input, 'Keep my draft note');
    input.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
  });

  const submitBtn = [...container.querySelectorAll<HTMLButtonElement>('.cm-stamp-bar button')].find(b => b.textContent === '写入')!;
  await act(async () => { submitBtn.click(); await tick(); await tick(); });

  const stillOpenInput = container.querySelector<HTMLInputElement>('.cm-stamp-bar input.cm-input');
  assert.ok(stillOpenInput, 'Composer remains open after failed save');
  assert.equal(stillOpenInput.value, 'Keep my draft note');
  assert.ok(container.querySelector('[role=alert]'), 'Error alert is shown');
});

test('climate-map registers as a standalone page and exposes toggle + pin controls in SkillsPage', async t => {
  const reg = await webFeatures.install({ id: climateMap.id, version: '1', components: [] }, pluginContributions(climateMap));
  t.after(() => reg.dispose());

  assert.equal(primaryDestination(CLIMATE_MAP_PAGE_ID), CLIMATE_MAP_PAGE_ID);
  assert.equal(isSettingsContext(CLIMATE_MAP_PAGE_ID), false);

  let build: PluginBuildView = {
    id: CLIMATE_MAP_BUILD_ID,
    packageId: CLIMATE_MAP_PLUGIN_ID,
    installationId: CLIMATE_MAP_BUILD_ID,
    revision: 1,
    desired: { packageId: CLIMATE_MAP_PLUGIN_ID, version: '1.0.0', configurationRevision: 0 },
    retired: false,
    observed: 'active',
    blockers: [],
    operationId: 'op-1',
    restartRequired: false,
    name: '气候地图',
    version: '1.0.0',
    runtime: 'host',
    source: null,
    configuration: {},
    configurationSchema: [],
    capabilities: [],
    issues: [],
    allowedActions: ['enable', 'disable'],
    package: false,
  };

  const config: ServerConfiguration = {
    version: 1,
    revision: 1,
    configFile: 'generated',
    domains: [{ id: 'ui', saved: { pinnedPages: [] }, effective: { pinnedPages: [] }, fields: [{ path: 'pinnedPages', effect: 'immediate' }], status: 'applied' }],
    lastError: null,
    profile: 'fixture',
    runtime: 'native',
    hostConfigFile: null,
    ownerCredential: { configured: true, source: 'programmatic' },
    baseDir: '/generated',
    readOnly: false,
    restartRequired: false,
    description: 'Generated',
    storage: { dataDir: '/generated', sqlitePath: '/generated/mote.sqlite', assetDir: '/generated/a', logDir: '/generated/l', kind: 'local-directory', source: null, mountPath: null, description: 'Generated' },
  };
  const plugins: PluginCenterView = {
    revision: 1,
    installation: { supported: true, runtime: 'service', restartRequired: false },
    packages: [],
    instances: [],
    builds: [],
    catalog: [],
    sourceContributions: [],
  };

  const api = {
    request: async (path: string, init?: RequestInit) => {
      if (path === '/api/plugins') return structuredClone(plugins);
      if (path === '/api/plugin-builds') return [structuredClone(build)];
      if (path === '/api/configuration') return structuredClone(config);
      if (path.startsWith('/api/plugin-builds/') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        build = { ...build, revision: build.revision + 1, desired: body.selection, observed: body.selection ? 'active' : 'stopped' };
        return structuredClone(build);
      }
      throw new Error(`Unexpected path: ${path}`);
    },
  } as unknown as Api;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  await act(async () => {
    root.render(React.createElement(SkillsPage, { api, pages: webFeatures.pages() }));
    await tick();
    await tick();
  });

  const skillRow = container.querySelector<HTMLElement>(`[data-skill-id="build:${CLIMATE_MAP_BUILD_ID}"]`);
  assert.ok(skillRow, 'SkillsPage renders Climate Map build row');
  assert.match(skillRow.textContent!, /页面/);
  assert.ok(skillRow.querySelector(`[data-page-id="${CLIMATE_MAP_PAGE_ID}"]`), 'enabled build shows pin toggle');

  // Toggle build OFF -> pin toggle hides cleanly
  const switches = skillRow.querySelectorAll<HTMLButtonElement>('[role=switch]');
  const masterSwitch = switches[switches.length - 1]!;
  await act(async () => { masterSwitch.click(); await tick(); await tick(); });

  const updatedRow = container.querySelector<HTMLElement>(`[data-skill-id="build:${CLIMATE_MAP_BUILD_ID}"]`)!;
  assert.equal(updatedRow.getAttribute('data-skill-state'), 'disabled');
  assert.equal(updatedRow.querySelector(`[data-page-id="${CLIMATE_MAP_PAGE_ID}"]`), null, 'disabled build hides pin toggle');
});

test('ClimateMapPage note save preserves blank weather, shows truncated evidence total with library link, and links to model settings', async t => {
  const writes: Array<{ path: string; body: Record<string, unknown> }> = [];
  const sampleEvidence = Array.from({ length: 2 }, (_, i) => ({
    ref: `capture:gen-${i}`,
    kind: 'note',
    label: `Note ${i}`,
    time: `10:0${i}`,
    excerpt: `Generated excerpt ${i}`,
  }));
  const day = makeDay('2026-12-11', {
    weather: 'blank',
    source: 'empty',
    evidence: sampleEvidence,
    evidenceCount: 55,
  });
  const api = {
    request: async (path: string, init?: RequestInit) => {
      if (init?.method === 'PUT' && path.includes('/api/climate-map/day/')) {
        const body = JSON.parse(String(init.body ?? '{}')) as Record<string, unknown>;
        writes.push({ path, body });
        return { ...day, ownerNote: String(body.ownerNote ?? '') };
      }
      if (path.startsWith('/api/climate-map/month')) {
        return {
          year: 2026,
          month: 12,
          timeZone: 'Asia/Shanghai',
          today: '2026-12-11',
          modelConfigured: false,
          days: [day],
          summary: { recordedDays: 0, blankDays: 1, sunnyDays: 0, stormDays: 0, avgEnergy: null, avgPressure: null, counts: { flow: 0, bright: 0, calm: 0, steady: 0, tense: 0, drained: 0, blank: 1 } },
        };
      }
      if (path.startsWith('/api/climate-map/day/')) return day;
      return {};
    },
  } as unknown as Api;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); container.remove(); });

  await act(async () => {
    root.render(React.createElement(ClimateMapPage, { api, onOpen: () => {}, onPage: () => {} }));
    await tick();
    await tick();
  });

  // Model unconfigured guidance link
  assert.ok(container.querySelector('a[href="#/system/models"]'), 'shows link to model settings when unconfigured');

  // Evidence toggle shows displayed / total and library deep-link when expanded
  const evToggle = container.querySelector<HTMLButtonElement>('.cm-ev-btn')!;
  assert.match(evToggle.textContent ?? '', /显示 2 \/ 共 55/);
  await act(async () => { evToggle.click(); await tick(); });
  const libLink = container.querySelector<HTMLAnchorElement>('a[href="#/library?after=2026-12-11&before=2026-12-11"]');
  assert.ok(libLink, 'shows link to Library filtered for the selected day');

  // Saving ownerNote on blank day does NOT inject weather: "steady"
  const noteInput = container.querySelector<HTMLInputElement>('.cm-drawer .cm-field-row input.cm-input')!;
  const saveBtn = container.querySelector<HTMLButtonElement>('.cm-drawer .cm-field-row button.cm-btn')!;
  const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
  await act(async () => {
    setter.call(noteInput, 'Quiet day note');
    noteInput.dispatchEvent(new window.Event('input', { bubbles: true }));
    await tick();
  });
  await act(async () => { saveBtn.click(); await tick(); });
  assert.equal(writes.length, 1);
  assert.equal(writes[0]!.body.ownerNote, 'Quiet day note');
  assert.equal(writes[0]!.body.weather, undefined, 'must not coerce blank weather to steady');
});

test('SkillsPage opens unified settings modal for configurable bundled builds and PluginCenter only shows Data Sources on connector builds', async t => {
  let savedConfig: Record<string, unknown> | undefined;
  const insightBuild: PluginBuildView = {
    id: CLIMATE_MAP_BUILD_ID,
    packageId: CLIMATE_MAP_PLUGIN_ID,
    installationId: CLIMATE_MAP_BUILD_ID,
    revision: 2,
    desired: { packageId: CLIMATE_MAP_PLUGIN_ID, version: '1.0.0', configurationRevision: 0 },
    retired: false,
    observed: 'active',
    blockers: [],
    operationId: 'op-1',
    restartRequired: false,
    name: '气候地图',
    version: '1.0.0',
    runtime: 'host',
    source: null,
    configuration: { autoAnalyze: true, backfillDays: 30, modelProfileId: '' },
    configurationSchema: [
      { id: 'autoAnalyze', label: '自动后台分析', type: 'boolean' },
      { id: 'backfillDays', label: '首次/回溯分析天数', type: 'number', min: 1, max: 365, step: 1 },
      { id: 'modelProfileId', label: '分析模型配置', type: 'model-profile' },
    ],
    capabilities: [{ id: 'insight.page', state: 'verified' }],
    issues: [],
    allowedActions: ['configure', 'enable', 'disable'],
    package: false,
    sourceConnector: false,
  };
  const connectorBuild: PluginBuildView = {
    ...insightBuild,
    id: 'bundled:gmail',
    packageId: 'mote.connector.gmail',
    installationId: 'bundled:gmail',
    name: 'Gmail',
    configuration: {},
    configurationSchema: [],
    allowedActions: ['enable', 'disable'],
    sourceConnector: true,
  };

  const api = {
    request: async (path: string, init?: RequestInit) => {
      if (path === '/api/plugins') {
        return { revision: 1, installation: { supported: true, runtime: 'service', restartRequired: false }, packages: [], instances: [], builds: [insightBuild, connectorBuild], catalog: [], sourceContributions: [] };
      }
      if (path === '/api/plugin-builds') return [insightBuild, connectorBuild];
      if (path === '/api/configuration') {
        return { version: 1, revision: 1, configFile: 'g', domains: [{ id: 'ui', saved: { pinnedPages: [] }, effective: { pinnedPages: [] }, fields: [], status: 'applied' }], lastError: null, profile: 'f', runtime: 'native', hostConfigFile: null, ownerCredential: { configured: true, source: 'programmatic' }, baseDir: '/g', readOnly: false, restartRequired: false, description: 'g', storage: { dataDir: '/g', sqlitePath: '/g/db', assetDir: '/g/a', logDir: '/g/l', kind: 'local-directory', source: null, mountPath: null, description: 'g' } };
      }
      if (path === '/api/model-settings') {
        return { revision: 1, profiles: [{ id: 'prof-1', name: 'Fast Model' }] };
      }
      if (path === `/api/plugin-builds/${encodeURIComponent(CLIMATE_MAP_BUILD_ID)}/configuration` && init?.method === 'PATCH') {
        savedConfig = JSON.parse(String(init.body));
        return { ...insightBuild, revision: insightBuild.revision + 1, configuration: (savedConfig as { configuration: Record<string, unknown> }).configuration };
      }
      if (path === '/api/memory-spaces/default/binding') {
        return { revision: 1, generation: 1, mode: 'modules', modules: [], activePlan: { id: 'p', name: 'Default', mode: 'modules', modules: [], capabilities: [], available: true, allowedActions: [] }, plans: [], admission: { desired: true, state: 'enabled', generation: 1, queued: 0, running: 0, checkpointed: 0, resultUnknown: 0 }, allowedActions: [] };
      }
      if (path === '/api/model-authorization') return { authorization: { revision: 1, state: 'on' } };
      return {};
    },
  } as unknown as Api;

  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => { await act(async () => root.unmount()); container.remove(); });

  await act(async () => {
    root.render(React.createElement(SkillsPage, { api, pages: [] }));
    await tick();
    await tick();
  });

  const insightRow = container.querySelector<HTMLElement>(`[data-skill-id="build:${CLIMATE_MAP_BUILD_ID}"]`)!;
  assert.ok(insightRow.textContent!.includes('自动分析'), 'shows auto-analysis badge when enabled');
  const settingsBtn = insightRow.querySelector<HTMLButtonElement>('button.skills-configure-button');
  assert.ok(settingsBtn, 'SkillsPage renders unified Settings button on configurable bundled build');

  await act(async () => { settingsBtn.click(); await tick(); await tick(); });
  const dialog = container.querySelector<HTMLElement>('[role="dialog"]');
  assert.ok(dialog, 'unified configuration modal opens for bundled build');
  const submitBtn = dialog.querySelector<HTMLButtonElement>('button.primary')!;
  await act(async () => { submitBtn.click(); await tick(); await tick(); });
  assert.ok(savedConfig, 'submits PATCH /api/plugin-builds/:id/configuration');
  assert.equal((savedConfig as { expectedRevision: number }).expectedRevision, 2);

  // Also verify PluginCenter hides Data Sources button on insight plugins, keeps it on connector builds
  window.location.hash = '#/skills?tab=installed';
  await act(async () => {
    root.render(React.createElement(PluginCenter, { api, onPage: () => {} }));
    await tick();
    await tick();
  });
  const pcInsightRow = container.querySelector<HTMLElement>(`[data-build-id="${CLIMATE_MAP_BUILD_ID}"]`)!;
  const pcConnRow = container.querySelector<HTMLElement>(`[data-build-id="bundled:gmail"]`)!;
  assert.ok(!pcInsightRow.textContent!.includes('数据来源'), 'insight build never displays spurious Data Sources button');
  assert.ok(pcInsightRow.textContent!.includes('配置'), 'insight build displays Configure button in PluginCenter');
  assert.ok(pcConnRow.textContent!.includes('数据来源'), 'connector build still displays Data Sources button');
});
