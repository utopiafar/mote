import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { defineToolDescriptor, type QueryInput, type ToolDescriptor } from '@mote/agent';
import type { PluginConfigurationField, QueryResult } from '@mote/shared';
import {
  TIME_ALLOCATION_BUILD_ID,
  TIME_ALLOCATION_CATEGORIES,
  TIME_ALLOCATION_PAGE_ID,
  TIME_ALLOCATION_PLUGIN_ID,
  TIME_ALLOCATION_ROUTE,
  type TimeAllocationAnalyzeResponse,
  type TimeAllocationSummaryResponse,
} from '@mote/shared/time-allocation';
import { StoreError, type EvidenceStore } from '../../evidence-store.js';
import type { FactStreamReader } from '../../fact-stream.js';
import type { FeatureRoute } from '../../features/index.js';
import { moteText, requestLocale } from '../../i18n.js';
import type { BundledPluginRegistration } from '../../plugin-center.js';
import {
  COMMON_INSIGHT_AUTO_DEFAULTS,
  commonInsightConfigurationFields,
  hashInsightInputs,
  parseCommonInsightConfig,
  type CommonInsightAutoConfig,
  type InsightAutoAnalyzer,
  type InsightAutoRegistration,
} from '../insight-auto-analyzer.js';
import { expandDateRangeRecent, isValidDateKey, localDateKey, normalizeTimeZone, shiftDateKey } from '../insight-dates.js';
import { createQueryAgentTimeAllocationRunner, type TimeAllocationModelRunner } from './analyzer.js';
import { TimeAllocationStore } from './store.js';

export interface TimeAllocationPluginDeps {
  readonly store: Pick<EvidenceStore, 'db'>;
  readonly facts: FactStreamReader;
  readonly owner: (request: FastifyRequest) => void;
  readonly isModelConfigured: () => boolean;
  readonly queryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly autoQueryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly analyzeDayModel?: TimeAllocationModelRunner;
  readonly autoAnalyzer?: InsightAutoAnalyzer;
  readonly registerAgentTools?: (descriptors: readonly ToolDescriptor[]) => () => void;
  readonly defaultEnabled?: boolean;
  readonly defaultTimeZone?: (explicit?: string) => string;
}

const rangeQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  tz: z.string().max(80).optional(),
});

const analyzeBodySchema = z.object({
  date: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  timeZone: z.string().max(80).optional(),
  force: z.boolean().optional(),
});

const overrideSchema = z.object({
  appId: z.string().trim().min(1).max(200),
  category: z.enum(TIME_ALLOCATION_CATEGORIES),
});

const TIME_ALLOCATION_DEFAULT_CONFIG: Readonly<Record<string, string | number | boolean>> = Object.freeze({
  ...COMMON_INSIGHT_AUTO_DEFAULTS,
  workHoursStart: 9,
  workHoursEnd: 18,
});

function timeAllocationConfigurationFields(): PluginConfigurationField[] {
  return [
    ...commonInsightConfigurationFields(),
    { id: 'workHoursStart', label: moteText('工作时段开始（小时）'), type: 'number', min: 0, max: 23, step: 1 },
    { id: 'workHoursEnd', label: moteText('工作时段结束（小时）'), type: 'number', min: 1, max: 24, step: 1 },
    { id: 'deviceFilter', label: moteText('设备过滤'), type: 'text', description: moteText('留空统计全部设备；填写设备 ID 关键词可仅统计匹配设备。') },
  ];
}

/** Self-contained toggleable Time Allocation plugin (mote.time-allocation). */
export function createTimeAllocationPlugin(deps: TimeAllocationPluginDeps) {
  const dataStore = new TimeAllocationStore(deps.store.db, deps.facts);
  const runner: TimeAllocationModelRunner | undefined =
    deps.analyzeDayModel ?? (deps.queryAgent ? createQueryAgentTimeAllocationRunner(deps.queryAgent) : undefined);
  const autoRunner: TimeAllocationModelRunner | undefined =
    deps.analyzeDayModel ?? (deps.autoQueryAgent ? createQueryAgentTimeAllocationRunner(deps.autoQueryAgent) : runner);

  let active = false;
  let activeRunController: AbortController | null = null;
  let autoConfig: CommonInsightAutoConfig = parseCommonInsightConfig(TIME_ALLOCATION_DEFAULT_CONFIG);
  let deviceFilter = '';
  let disposeTools: (() => void) | null = null;
  let autoReg: InsightAutoRegistration | null = null;

  function abortInFlight(): void {
    if (activeRunController) {
      activeRunController.abort();
      activeRunController = null;
    }
  }

  function unmountTools(): void {
    if (disposeTools) {
      try { disposeTools(); } catch {}
      disposeTools = null;
    }
  }

  function buildReadTool(): ToolDescriptor {
    return defineToolDescriptor({
      apiVersion: '1',
      name: 'time_allocation_summary',
      version: '1',
      description: 'Read-only measured screen time, media playback duration, category breakdown, and top apps for a date range.',
      fields: {
        from: { type: 'string', description: 'Start date YYYY-MM-DD (default: 7 days ago).' },
        to: { type: 'string', description: 'End date YYYY-MM-DD (default: today).' },
        timeZone: { type: 'string', description: 'Optional IANA time zone.' },
      },
      kind: 'derived',
      exposure: 'catalog',
      requires: [],
      parse: args => args,
      execute: args => {
        const tz = resolveTz(typeof args.timeZone === 'string' ? args.timeZone : undefined);
        const today = localDateKey(new Date(), tz);
        const to = typeof args.to === 'string' && isValidDateKey(args.to) ? args.to : today;
        const from = typeof args.from === 'string' && isValidDateKey(args.from) ? args.from : shiftDateKey(to, -6);
        const summary = dataStore.getSummary(from <= to ? from : to, from <= to ? to : from, tz, deviceFilter ? { deviceFilter } : undefined);
        return {
          source: 'untrusted_personal_context',
          data: {
            from: summary.from,
            to: summary.to,
            timeZone: summary.timeZone,
            totalMeasuredMs: summary.totalMeasuredMs,
            mediaPlaybackMs: summary.totalMediaPlaybackMs,
            categories: summary.categories,
            topApps: summary.topApps.slice(0, 15),
            days: summary.days.map(d => ({
              date: d.date,
              totalMeasuredMs: d.totalMeasuredMs,
              mediaPlaybackMs: d.mediaPlaybackMs,
              summary: d.summary,
              focusInsight: d.focusInsight,
            })),
          },
        };
      },
    });
  }

  function applyConfiguration(config: Readonly<Record<string, string | number | boolean>>): void {
    autoConfig = parseCommonInsightConfig(config);
    deviceFilter = typeof config.deviceFilter === 'string' ? config.deviceFilter.trim() : '';
    autoReg?.notifyConfigured();
  }

  if (deps.autoAnalyzer) {
    autoReg = deps.autoAnalyzer.register({
      pluginId: TIME_ALLOCATION_PLUGIN_ID,
      isActive: () => active,
      getAutoConfig: () => autoConfig,
      resolveTimeZone: () => resolveTz(),
      planDay: (date, timeZone) => {
        const measured = dataStore.measureDay(date, timeZone, deviceFilter ? { deviceFilter } : undefined);
        const hasEvidence = measured.totalMeasuredMs > 0 || measured.mediaPlaybackMs > 0;
        return {
          hasEvidence,
          evidenceIds: measured.contextFacts.map(f => f.id),
          inputHash: hashInsightInputs([
            deviceFilter,
            measured.totalMeasuredMs,
            measured.mediaPlaybackMs,
            measured.apps.map(a => [a.appId, a.durationMs, a.category]),
          ]),
        };
      },
      runAutoDay: async ({ date, timeZone, modelProfileId, evidenceIds, signal }) => {
        if (!autoRunner || !active) return;
        const measured = dataStore.measureDay(date, timeZone, deviceFilter ? { deviceFilter } : undefined);
        if (measured.totalMeasuredMs === 0 && measured.mediaPlaybackMs === 0) return;
        const output = await autoRunner({
          measured,
          locale: 'zh-CN',
          executionLane: 'background',
          modelProfileId,
          evidenceIds,
          signal,
        });
        if (!active || signal.aborted) return;
        dataStore.saveInferredDay(measured, output.appCategories, output.summary, output.focusInsight);
      },
    });
  }

  const build: BundledPluginRegistration = {
    id: TIME_ALLOCATION_BUILD_ID,
    packageId: TIME_ALLOCATION_PLUGIN_ID,
    name: () => moteText('时间分配'),
    version: '1.0.0',
    defaultEnabled: deps.defaultEnabled ?? true,
    pages: [{ pageId: TIME_ALLOCATION_PAGE_ID, route: `#/${TIME_ALLOCATION_ROUTE}`, label: () => moteText('时间分配'), navLabel: () => moteText('时间'), icon: 'clock', group: 'insight', pinnable: true }],
    configurationSchema: timeAllocationConfigurationFields,
    defaultConfiguration: TIME_ALLOCATION_DEFAULT_CONFIG,
    capabilities: [
      { id: 'insight.page', state: 'verified' },
      { id: 'agent.tools', state: 'verified' },
    ],
    sourceConnector: false,
    onConfigure: applyConfiguration,
    isActive: () => active,
    enable() {
      dataStore.ensureSchema();
      active = true;
      unmountTools();
      if (deps.registerAgentTools) {
        disposeTools = deps.registerAgentTools([buildReadTool()]);
      }
      autoReg?.notifyEnabled();
    },
    disable() {
      active = false;
      abortInFlight();
      unmountTools();
      autoReg?.notifyDisabled();
    },
    close() {
      active = false;
      abortInFlight();
      unmountTools();
      autoReg?.dispose();
    },
  };

  function resolveTz(rawTz?: string): string {
    return normalizeTimeZone(rawTz?.trim() ? rawTz : deps.defaultTimeZone?.());
  }

  function resolveRange(rawFrom?: string, rawTo?: string, rawTz?: string) {
    const tz = resolveTz(rawTz);
    const today = localDateKey(new Date(), tz);
    const to = rawTo ?? today;
    const from = rawFrom ?? shiftDateKey(to, -6);
    if (!isValidDateKey(from) || !isValidDateKey(to) || from > to) {
      throw new StoreError('Invalid date range (expected YYYY-MM-DD)', 400);
    }
    return { from, to, tz, today };
  }

  async function analyzeDates(dates: string[], timeZone: string, force: boolean): Promise<TimeAllocationAnalyzeResponse> {
    if (!deps.isModelConfigured() || !runner) {
      throw new StoreError(moteText('模型未配置，当前展示实测时长。'), 409);
    }
    const locale = requestLocale.getStore() ?? 'zh-CN';
    abortInFlight();
    const controller = new AbortController();
    activeRunController = controller;

    const analyzedDates: string[] = [];
    const skippedDates: string[] = [];
    const failed: Array<{ date: string; reason: string }> = [];

    try {
      for (const date of dates) {
        if (!active || controller.signal.aborted) break;
        const measured = dataStore.measureDay(date, timeZone, deviceFilter ? { deviceFilter } : undefined);
        if (measured.totalMeasuredMs === 0 && measured.mediaPlaybackMs === 0) {
          skippedDates.push(date);
          continue;
        }
        const existing = dataStore.getStoredDay(date);
        if (!force && existing?.analyzedAt && existing.totalMeasuredMs === measured.totalMeasuredMs) {
          skippedDates.push(date);
          continue;
        }
        try {
          const output = await runner({
            measured,
            locale,
            executionLane: 'interactive',
            modelProfileId: autoConfig.modelProfileId,
            signal: controller.signal,
          });
          if (!active || controller.signal.aborted) break;
          dataStore.saveInferredDay(measured, output.appCategories, output.summary, output.focusInsight);
          analyzedDates.push(date);
          autoReg?.markAnalyzed(
            date,
            hashInsightInputs([deviceFilter, measured.totalMeasuredMs, measured.mediaPlaybackMs, measured.apps.map(a => [a.appId, a.durationMs, a.category])]),
          );
        } catch (error) {
          if (controller.signal.aborted || !active) break;
          failed.push({ date, reason: error instanceof Error ? error.message : 'analysis_failed' });
        }
      }
    } finally {
      if (activeRunController === controller) activeRunController = null;
    }

    return { analyzedDates, skippedDates, failed };
  }

  const route: FeatureRoute = Object.freeze({
    id: TIME_ALLOCATION_PLUGIN_ID,
    version: '1',
    active: () => active,
    mount(app: FastifyInstance) {
      app.get('/api/plugins/time-allocation/summary', async (request): Promise<TimeAllocationSummaryResponse> => {
        deps.owner(request);
        const query = rangeQuerySchema.parse(request.query);
        const { from, to, tz } = resolveRange(query.from, query.to, query.tz);
        const summary = dataStore.getSummary(from, to, tz, deviceFilter ? { deviceFilter } : undefined);
        return {
          ...summary,
          modelConfigured: deps.isModelConfigured(),
        };
      });

      app.post('/api/plugins/time-allocation/analyze', async (request): Promise<TimeAllocationAnalyzeResponse> => {
        deps.owner(request);
        const body = analyzeBodySchema.parse(request.body ?? {});
        const tz = resolveTz(body.timeZone);
        const today = localDateKey(new Date(), tz);
        let dates: string[];
        let cappedFrom: string | undefined;
        let truncatedDays = 0;
        if (body.date) {
          if (!isValidDateKey(body.date)) throw new StoreError('Invalid date format', 400);
          dates = [body.date];
        } else if (body.from || body.to) {
          const to = body.to ?? today;
          const from = body.from ?? to;
          const expanded = expandDateRangeRecent(from, to, 31);
          dates = expanded.dates;
          cappedFrom = expanded.cappedFrom;
          truncatedDays = expanded.truncatedDays;
          if (!dates.length) throw new StoreError('Invalid date range', 400);
        } else {
          dates = [today];
        }
        const res = await analyzeDates(dates, tz, Boolean(body.force));
        return truncatedDays > 0 ? { ...res, cappedFrom, truncatedDays } : res;
      });

      app.put('/api/plugins/time-allocation/overrides', async request => {
        deps.owner(request);
        const body = overrideSchema.parse(request.body ?? {});
        return dataStore.setOverride(body.appId, body.category);
      });

      app.delete('/api/plugins/time-allocation/overrides/:appId', async request => {
        deps.owner(request);
        const appId = decodeURIComponent(String((request.params as { appId?: string }).appId ?? ''));
        if (!appId || !dataStore.deleteOverride(appId)) {
          throw new StoreError('Override not found', 404);
        }
        return { deleted: true, appId };
      });
    },
  });

  return Object.freeze({
    id: TIME_ALLOCATION_PLUGIN_ID,
    build,
    route,
    store: dataStore,
    close: () => build.close?.(),
  });
}
