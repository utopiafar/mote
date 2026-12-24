import type { Context, Plugin } from '@deepseek-ai/cordis';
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
import type { BundledCordisConfig, MotePluginPage, MotePluginRegistration } from '../../plugin-center.js';
import {
  createStandaloneInsightHarness,
  type CordisPluginRouteRegistration,
  type MotePluginRoutesService,
} from '../cordis-services.js';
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
import { sameMeasurement, TimeAllocationStore } from './store.js';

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

const TIME_ALLOCATION_PAGE: MotePluginPage = Object.freeze({
  pageId: TIME_ALLOCATION_PAGE_ID,
  route: `#/${TIME_ALLOCATION_ROUTE}`,
  label: () => moteText('时间分配'),
  navLabel: () => moteText('时间'),
  icon: 'clock',
  group: 'insight',
  pinnable: true,
});

function timeAllocationConfigurationFields(): PluginConfigurationField[] {
  return [
    ...commonInsightConfigurationFields(),
    { id: 'workHoursStart', label: moteText('工作时段开始（小时）'), type: 'number', min: 0, max: 23, step: 1 },
    { id: 'workHoursEnd', label: moteText('工作时段结束（小时）'), type: 'number', min: 1, max: 24, step: 1 },
    { id: 'deviceFilter', label: moteText('设备过滤'), type: 'text', description: moteText('留空统计全部设备；填写设备 ID 关键词可仅统计匹配设备。') },
  ];
}

interface TimeAllocationController {
  getSummary(query: z.infer<typeof rangeQuerySchema>): Promise<TimeAllocationSummaryResponse>;
  analyze(body: z.infer<typeof analyzeBodySchema>): Promise<TimeAllocationAnalyzeResponse>;
  setOverride(body: z.infer<typeof overrideSchema>): ReturnType<TimeAllocationStore['setOverride']>;
  deleteOverride(appId: string): Promise<{ deleted: true; appId: string }>;
}

/** Fastify route shell backed by `MotePluginRoutesService`. */
export function createTimeAllocationRouteRegistration(routes: MotePluginRoutesService): CordisPluginRouteRegistration {
  return Object.freeze({
    id: TIME_ALLOCATION_PLUGIN_ID,
    version: '1',
    mount(app: FastifyInstance) {
      app.get('/api/plugins/time-allocation/summary', async (request): Promise<TimeAllocationSummaryResponse> => {
        routes.ownerGuard(request);
        const query = rangeQuerySchema.parse(request.query);
        return routes.requireController<TimeAllocationController>(TIME_ALLOCATION_PLUGIN_ID).getSummary(query);
      });

      app.post('/api/plugins/time-allocation/analyze', async (request): Promise<TimeAllocationAnalyzeResponse> => {
        routes.ownerGuard(request);
        const body = analyzeBodySchema.parse(request.body ?? {});
        return routes.requireController<TimeAllocationController>(TIME_ALLOCATION_PLUGIN_ID).analyze(body);
      });

      app.put('/api/plugins/time-allocation/overrides', async request => {
        routes.ownerGuard(request);
        const body = overrideSchema.parse(request.body ?? {});
        return routes.requireController<TimeAllocationController>(TIME_ALLOCATION_PLUGIN_ID).setOverride(body);
      });

      app.delete('/api/plugins/time-allocation/overrides/:appId', async request => {
        routes.ownerGuard(request);
        const appId = decodeURIComponent(String((request.params as { appId?: string }).appId ?? ''));
        return routes.requireController<TimeAllocationController>(TIME_ALLOCATION_PLUGIN_ID).deleteOverride(appId);
      });
    },
  });
}

/** Standard Cordis plugin for Time Allocation (`mote.time-allocation`). */
export function createTimeAllocationCordisPlugin(overrides?: {
  readonly dataStore?: TimeAllocationStore;
  readonly analyzeDayModel?: TimeAllocationModelRunner;
}): Plugin<BundledCordisConfig> {
  return {
    name: TIME_ALLOCATION_PLUGIN_ID,
    inject: ['moteContext', 'moteStorage', 'motePluginModel', 'motePluginRoutes', 'motePluginPages', 'motePluginJobs', 'moteAgent'],
    apply(ctx: Context, config: BundledCordisConfig) {
      const dataStore = overrides?.dataStore ?? new TimeAllocationStore(
        ctx.moteStorage.scope(TIME_ALLOCATION_PLUGIN_ID),
        ctx.moteContext,
      );

      const runner: TimeAllocationModelRunner =
        overrides?.analyzeDayModel ??
        createQueryAgentTimeAllocationRunner((input, op, mod) =>
          ctx.motePluginModel.queryInteractive(TIME_ALLOCATION_PLUGIN_ID, input, op, mod));
      const autoRunner: TimeAllocationModelRunner =
        overrides?.analyzeDayModel ??
        createQueryAgentTimeAllocationRunner((input, op, mod) =>
          ctx.motePluginModel.queryAutomatic(input, op, mod));

      let active = true;
      let activeRunController: AbortController | null = null;
      let autoConfig: CommonInsightAutoConfig = parseCommonInsightConfig(config.configuration);
      let deviceFilter = '';

      const abortInFlight = () => {
        if (activeRunController) {
          activeRunController.abort();
          activeRunController = null;
        }
      };

      const resolveTz = async (rawTz?: string): Promise<string> =>
        normalizeTimeZone(rawTz?.trim() ? rawTz : await ctx.moteContext.defaultTimeZone());

      const resolveRange = async (rawFrom?: string, rawTo?: string, rawTz?: string) => {
        const tz = await resolveTz(rawTz);
        const today = localDateKey(new Date(), tz);
        const to = rawTo ?? today;
        const from = rawFrom ?? shiftDateKey(to, -6);
        if (!isValidDateKey(from) || !isValidDateKey(to) || from > to) {
          throw new StoreError('Invalid date range (expected YYYY-MM-DD)', 400);
        }
        return { from, to, tz, today };
      };

      ctx.effect(() => () => {
        active = false;
        abortInFlight();
      }, `${TIME_ALLOCATION_PLUGIN_ID}:lifecycle`);

      const autoReg: InsightAutoRegistration = ctx.motePluginJobs.registerInsightAuto({
        pluginId: TIME_ALLOCATION_PLUGIN_ID,
        isActive: () => active,
        getAutoConfig: () => autoConfig,
        resolveTimeZone: () => resolveTz(),
        planDay: async (date, timeZone) => {
          const measured = await dataStore.measureDay(date, timeZone, deviceFilter ? { deviceFilter } : undefined);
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
          if (!active) return;
          const measured = await dataStore.measureDay(date, timeZone, deviceFilter ? { deviceFilter } : undefined);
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
          await dataStore.saveInferredDay(measured, output.appCategories, output.summary, output.focusInsight);
        },
      });

      const applyConfiguration = (next: Readonly<Record<string, string | number | boolean>>) => {
        autoConfig = parseCommonInsightConfig(next);
        deviceFilter = typeof next.deviceFilter === 'string' ? next.deviceFilter.trim() : '';
        autoReg.notifyConfigured();
      };

      applyConfiguration(config.configuration);
      config.onReconfigure(applyConfiguration);

      const analyzeDates = async (dates: string[], timeZone: string, force: boolean): Promise<TimeAllocationAnalyzeResponse> => {
        if (!ctx.motePluginModel.isConfigured()) {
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
            const measured = await dataStore.measureDay(date, timeZone, deviceFilter ? { deviceFilter } : undefined);
            if (measured.totalMeasuredMs === 0 && measured.mediaPlaybackMs === 0) {
              skippedDates.push(date);
              continue;
            }
            const existing = await dataStore.getStoredDay(date);
            if (!force && existing?.analyzedAt && sameMeasurement(existing, measured, measured.timeZone)) {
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
              await dataStore.saveInferredDay(measured, output.appCategories, output.summary, output.focusInsight);
              analyzedDates.push(date);
              await autoReg.markAnalyzed(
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
      };

      const controller: TimeAllocationController = {
        async getSummary(query) {
          const { from, to, tz } = await resolveRange(query.from, query.to, query.tz);
          const summary = await dataStore.getSummary(from, to, tz, deviceFilter ? { deviceFilter } : undefined);
          return {
            ...summary,
            modelConfigured: ctx.motePluginModel.isConfigured(),
          };
        },
        async analyze(body) {
          const tz = await resolveTz(body.timeZone);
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
        },
        setOverride: body => dataStore.setOverride(body.appId, body.category),
        async deleteOverride(appId) {
          if (!appId || !(await dataStore.deleteOverride(appId))) {
            throw new StoreError('Override not found', 404);
          }
          return { deleted: true, appId };
        },
      };

      ctx.motePluginRoutes.activateFeature(TIME_ALLOCATION_PLUGIN_ID, controller);
      ctx.motePluginPages.registerPage({
        ...TIME_ALLOCATION_PAGE,
        packageId: TIME_ALLOCATION_PLUGIN_ID,
        buildId: TIME_ALLOCATION_BUILD_ID,
      });
      ctx.moteAgent.registerTool(defineToolDescriptor({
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
        execute: async args => {
          const tz = await resolveTz(typeof args.timeZone === 'string' ? args.timeZone : undefined);
          const today = localDateKey(new Date(), tz);
          const to = typeof args.to === 'string' && isValidDateKey(args.to) ? args.to : today;
          const from = typeof args.from === 'string' && isValidDateKey(args.from) ? args.from : shiftDateKey(to, -6);
          const summary = await dataStore.getSummary(from <= to ? from : to, from <= to ? to : from, tz, deviceFilter ? { deviceFilter } : undefined);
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
      }));
      autoReg.notifyEnabled();
    },
  } as Plugin<BundledCordisConfig>;
}

/** Bundled Cordis host plugin registration for Central `host.ts`. */
export function createTimeAllocationHostPlugin(defaultEnabled = true) {
  const cordisPlugin = createTimeAllocationCordisPlugin();
  const build: MotePluginRegistration = {
    id: TIME_ALLOCATION_BUILD_ID,
    packageId: TIME_ALLOCATION_PLUGIN_ID,
    name: () => moteText('时间分配'),
    version: '1.0.0',
    defaultEnabled,
    pages: [TIME_ALLOCATION_PAGE],
    configurationSchema: timeAllocationConfigurationFields,
    defaultConfiguration: TIME_ALLOCATION_DEFAULT_CONFIG,
    capabilities: [
      { id: 'insight.page', state: 'verified' },
      { id: 'agent.tools', state: 'verified' },
    ],
    sourceConnector: false,
    cordisPlugin,
  };
  return Object.freeze({
    id: TIME_ALLOCATION_PLUGIN_ID,
    build,
    routeFor: createTimeAllocationRouteRegistration,
  });
}

/** Standalone factory preserving compatibility for direct unit tests while running
 * the exact same Cordis plugin and `fiber.dispose()` lifecycle locally. */
export function createTimeAllocationPlugin(deps: TimeAllocationPluginDeps) {
  const harness = createStandaloneInsightHarness({
    store: deps.store,
    facts: deps.facts,
    defaultTimeZone: deps.defaultTimeZone,
    owner: deps.owner,
    isModelConfigured: deps.isModelConfigured,
    queryAgent: deps.queryAgent,
    autoQueryAgent: deps.autoQueryAgent,
    autoAnalyzer: deps.autoAnalyzer,
    registerAgentTools: deps.registerAgentTools,
  });
  const dataStore = new TimeAllocationStore(harness.storage.scope(TIME_ALLOCATION_PLUGIN_ID), harness.context);
  const cordisPlugin = createTimeAllocationCordisPlugin({
    dataStore,
    analyzeDayModel: deps.analyzeDayModel,
  });
  const routeRegistration = createTimeAllocationRouteRegistration(harness.routes);
  const route: FeatureRoute = Object.freeze({
    id: routeRegistration.id,
    version: routeRegistration.version,
    active: () => harness.routes.isFeatureActive(TIME_ALLOCATION_PLUGIN_ID),
    mount: routeRegistration.mount,
  });

  const build: MotePluginRegistration = {
    id: TIME_ALLOCATION_BUILD_ID,
    packageId: TIME_ALLOCATION_PLUGIN_ID,
    name: () => moteText('时间分配'),
    version: '1.0.0',
    defaultEnabled: deps.defaultEnabled ?? true,
    pages: [TIME_ALLOCATION_PAGE],
    configurationSchema: timeAllocationConfigurationFields,
    defaultConfiguration: TIME_ALLOCATION_DEFAULT_CONFIG,
    capabilities: [
      { id: 'insight.page', state: 'verified' },
      { id: 'agent.tools', state: 'verified' },
    ],
    sourceConnector: false,
    onConfigure: config => harness.setConfiguration(config),
    isActive: () => harness.isActive(),
    enable: () => harness.mount(cordisPlugin, TIME_ALLOCATION_DEFAULT_CONFIG),
    disable: () => harness.unmount(),
    close: () => harness.close(),
  };

  return Object.freeze({
    id: TIME_ALLOCATION_PLUGIN_ID,
    build,
    route,
    store: dataStore,
    close: () => harness.close(),
  });
}
