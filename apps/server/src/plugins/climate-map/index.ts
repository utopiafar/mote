import type { Context, Plugin } from '@deepseek-ai/cordis';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { defineToolDescriptor, type QueryInput, type ToolDescriptor } from '@mote/agent';
import type { PluginConfigurationField, QueryResult } from '@mote/shared';
import {
  CLIMATE_MAP_BUILD_ID,
  CLIMATE_MAP_PAGE_ID,
  CLIMATE_MAP_PLUGIN_ID,
  CLIMATE_MAP_ROUTE,
  CLIMATE_WEATHERS,
  type ClimateAnalyzeResponse,
  type ClimateDayRecord,
  type ClimateMonthResponse,
  type ClimateMapSettings,
  type ClimateMonthEnsureResponse,
  type ClimateYearResponse,
} from '@mote/shared/climate-map';
import { StoreError, type EvidenceStore } from '../../evidence-store.js';
import { CLIMATE_MAP_REVISION, bumpProjectionRevision } from '../../projection-revisions.js';
import { FactStreamReader } from '../../fact-stream.js';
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
import { shiftDateKey } from '../insight-dates.js';
import { createQueryAgentClimateRunner, type ClimateModelRunner } from './analyzer.js';
import { isValidDateKey, localDateKey, monthDateKeys, normalizeTimeZone } from './date.js';
import { ClimateMapStore, ownerControlsDay } from './store.js';

export interface ClimateMapPluginDeps {
  readonly store: Pick<EvidenceStore, 'db'>;
  readonly owner: (request: FastifyRequest) => void;
  readonly isModelConfigured: () => boolean;
  readonly queryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly autoQueryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly analyzeDayModel?: ClimateModelRunner;
  readonly autoAnalyzer?: InsightAutoAnalyzer;
  readonly registerAgentTools?: (descriptors: readonly ToolDescriptor[]) => () => void;
  readonly defaultEnabled?: boolean;
  readonly defaultTimeZone?: (explicit?: string) => string;
}

const monthQuerySchema = z.object({
  year: z.coerce.number().int().min(1970).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  tz: z.string().max(80).optional(),
});

const monthEnsureBodySchema = z.object({
  year: z.number().int().min(1970).max(2100),
  month: z.number().int().min(1).max(12),
}).strict();

const yearQuerySchema = z.object({
  year: z.coerce.number().int().min(1970).max(2100),
  tz: z.string().max(80).optional(),
});

const dayQuerySchema = z.object({
  tz: z.string().max(80).optional(),
});

const dayPatchSchema = z.object({
  weather: z.enum(CLIMATE_WEATHERS).optional(),
  keyword: z.string().max(24).optional(),
  energy: z.number().min(0).max(100).nullable().optional(),
  pressure: z.number().min(0).max(100).nullable().optional(),
  summary: z.string().max(400).optional(),
  highlight: z.string().max(120).nullable().optional(),
  ownerNote: z.string().max(1000).optional(),
  timeZone: z.string().max(80).optional(),
});

const settingsPatchSchema = z.object({
  sources: z.object({
    notes: z.boolean().optional(),
    chat: z.boolean().optional(),
    calendar: z.boolean().optional(),
    recordings: z.boolean().optional(),
    captures: z.boolean().optional(),
    memories: z.boolean().optional(),
  }).optional(),
  honestBlank: z.boolean().optional(),
  timeZone: z.string().max(80).optional(),
});

const analyzeBodySchema = z.object({
  date: z.string().optional(),
  year: z.number().int().min(1970).max(2100).optional(),
  month: z.number().int().min(1).max(12).optional(),
  timeZone: z.string().max(80).optional(),
  force: z.boolean().optional(),
});

const CLIMATE_DEFAULT_CONFIG: Readonly<Record<string, string | number | boolean>> = Object.freeze({
  ...COMMON_INSIGHT_AUTO_DEFAULTS,
  honestBlank: true,
  sourceNotes: true,
  sourceChat: true,
  sourceCalendar: true,
  sourceRecordings: true,
  sourceCaptures: true,
  sourceMemories: true,
  undatedImportPolicy: 'annotated',
  weekStartsOn: 'monday',
});

const CLIMATE_MAP_PAGE: MotePluginPage = Object.freeze({
  pageId: CLIMATE_MAP_PAGE_ID,
  route: `#/${CLIMATE_MAP_ROUTE}`,
  label: () => moteText('气候地图'),
  navLabel: () => moteText('心情'),
  icon: 'cloud-sun',
  group: 'insight',
  pinnable: true,
});

function climateConfigurationFields(): PluginConfigurationField[] {
  return [
    ...commonInsightConfigurationFields(),
    { id: 'honestBlank', label: moteText('无资料日保留静夜'), type: 'boolean', description: moteText('当日无记录时保持留白') },
    {
      id: 'undatedImportPolicy',
      label: moteText('无日期导入资料策略'),
      type: 'select',
      options: [
        { value: 'annotated', label: moteText('按添加日期并限额标注（推荐）') },
        { value: 'include', label: moteText('直接计入添加日期') },
        { value: 'exclude', label: moteText('排除无原始日期导入资料') },
      ],
    },
    {
      id: 'weekStartsOn',
      label: moteText('周起始日'),
      type: 'select',
      options: [
        { value: 'monday', label: moteText('周一') },
        { value: 'sunday', label: moteText('周日') },
      ],
    },
    { id: 'sourceNotes', label: moteText('快速笔记'), type: 'boolean' },
    { id: 'sourceChat', label: moteText('主对话记录'), type: 'boolean' },
    { id: 'sourceCalendar', label: moteText('日历日程'), type: 'boolean' },
    { id: 'sourceRecordings', label: moteText('录音与听记'), type: 'boolean' },
    { id: 'sourceCaptures', label: moteText('屏幕与文件采集'), type: 'boolean' },
    { id: 'sourceMemories', label: moteText('长期记忆'), type: 'boolean' },
  ];
}

interface ClimateMapController {
  getMonth(query: z.infer<typeof monthQuerySchema>): Promise<ClimateMonthResponse>;
  ensureMonth(body: z.infer<typeof monthEnsureBodySchema>): Promise<ClimateMonthEnsureResponse>;
  getYear(query: z.infer<typeof yearQuerySchema>): Promise<ClimateYearResponse>;
  getDay(date: string, tz?: string): Promise<ClimateDayRecord>;
  upsertOwnerDay(date: string, body: z.infer<typeof dayPatchSchema>): Promise<ClimateDayRecord>;
  confirmDay(date: string, tz?: string): Promise<ClimateDayRecord>;
  analyze(body: z.infer<typeof analyzeBodySchema>): Promise<ClimateAnalyzeResponse>;
  getSettings(): Promise<ClimateMapSettings>;
  updateSettings(body: z.infer<typeof settingsPatchSchema>): Promise<ClimateMapSettings>;
}

function parseDateParam(params: unknown): string {
  const raw = (params as { date?: unknown } | null)?.date;
  if (typeof raw !== 'string' || !isValidDateKey(raw)) {
    throw new StoreError('Invalid date format (expected YYYY-MM-DD)', 400);
  }
  return raw;
}

/** Fastify route shell backed by `MotePluginRoutesService`. Disposing the Cordis plugin
 * fiber immediately flips every route to `503 feature_unavailable` and `/api/features` to disabled. */
export function createClimateMapRouteRegistration(routes: MotePluginRoutesService): CordisPluginRouteRegistration {
  return Object.freeze({
    id: CLIMATE_MAP_PLUGIN_ID,
    version: '1',
    mount(app: FastifyInstance) {
      app.get('/api/climate-map/month', async (request): Promise<ClimateMonthResponse> => {
        routes.ownerGuard(request);
        const query = monthQuerySchema.parse(request.query);
        return routes.requireController<ClimateMapController>(CLIMATE_MAP_PLUGIN_ID).getMonth(query);
      });

      app.post('/api/climate-map/month/ensure', async (request): Promise<ClimateMonthEnsureResponse> => {
        routes.ownerGuard(request);
        const body = monthEnsureBodySchema.parse(request.body ?? {});
        return routes.requireController<ClimateMapController>(CLIMATE_MAP_PLUGIN_ID).ensureMonth(body);
      });

      app.get('/api/climate-map/year', async (request): Promise<ClimateYearResponse> => {
        routes.ownerGuard(request);
        const query = yearQuerySchema.parse(request.query);
        return routes.requireController<ClimateMapController>(CLIMATE_MAP_PLUGIN_ID).getYear(query);
      });

      app.get('/api/climate-map/day/:date', async (request): Promise<ClimateDayRecord> => {
        routes.ownerGuard(request);
        const date = parseDateParam(request.params);
        const query = dayQuerySchema.parse(request.query);
        return routes.requireController<ClimateMapController>(CLIMATE_MAP_PLUGIN_ID).getDay(date, query.tz);
      });

      app.put('/api/climate-map/day/:date', async (request): Promise<ClimateDayRecord> => {
        routes.ownerGuard(request);
        const date = parseDateParam(request.params);
        const body = dayPatchSchema.parse(request.body ?? {});
        return routes.requireController<ClimateMapController>(CLIMATE_MAP_PLUGIN_ID).upsertOwnerDay(date, body);
      });

      app.post('/api/climate-map/day/:date/confirm', async (request): Promise<ClimateDayRecord> => {
        routes.ownerGuard(request);
        const date = parseDateParam(request.params);
        const query = dayQuerySchema.parse(request.query);
        return routes.requireController<ClimateMapController>(CLIMATE_MAP_PLUGIN_ID).confirmDay(date, query.tz);
      });

      app.post('/api/climate-map/analyze', async (request): Promise<ClimateAnalyzeResponse> => {
        routes.ownerGuard(request);
        const body = analyzeBodySchema.parse(request.body ?? {});
        return routes.requireController<ClimateMapController>(CLIMATE_MAP_PLUGIN_ID).analyze(body);
      });

      app.get('/api/climate-map/settings', async request => {
        routes.ownerGuard(request);
        return routes.requireController<ClimateMapController>(CLIMATE_MAP_PLUGIN_ID).getSettings();
      });

      app.put('/api/climate-map/settings', async request => {
        routes.ownerGuard(request);
        const body = settingsPatchSchema.parse(request.body ?? {});
        return routes.requireController<ClimateMapController>(CLIMATE_MAP_PLUGIN_ID).updateSettings(body);
      });
    },
  });
}

/** Standard Cordis plugin for Climate Map (`mote.climate-map`).
 * Mounts HTTP activation, UI page projection, read-only Agent tool, background auto-analyzer,
 * and in-flight analysis cancellation via Cordis `ctx.effect(...)` so `fiber.dispose()` cleans up atomically. */
export function createClimateMapCordisPlugin(overrides?: {
  readonly dataStore?: ClimateMapStore;
  readonly onChanged?: () => void;
  readonly analyzeDayModel?: ClimateModelRunner;
}): Plugin<BundledCordisConfig> {
  return {
    name: CLIMATE_MAP_PLUGIN_ID,
    inject: ['moteContext', 'moteStorage', 'motePluginModel', 'motePluginRoutes', 'motePluginPages', 'motePluginJobs', 'moteAgent'],
    apply(ctx: Context, config: BundledCordisConfig) {
      const dataStore = overrides?.dataStore ?? new ClimateMapStore(
        ctx.moteStorage.scope(CLIMATE_MAP_PLUGIN_ID),
        ctx.moteContext,
        config.patchConfiguration,
        overrides?.onChanged,
      );

      const runner: ClimateModelRunner =
        overrides?.analyzeDayModel ??
        createQueryAgentClimateRunner((input, op, mod) =>
          ctx.motePluginModel.queryInteractive(CLIMATE_MAP_PLUGIN_ID, input, op, mod));
      const autoRunner: ClimateModelRunner =
        overrides?.analyzeDayModel ??
        createQueryAgentClimateRunner((input, op, mod) =>
          ctx.motePluginModel.queryAutomatic(input, op, mod));

      let active = true;
      let activeRunController: AbortController | null = null;
      let autoConfig: CommonInsightAutoConfig = parseCommonInsightConfig(config.configuration);

      const abortInFlight = () => {
        if (activeRunController) {
          activeRunController.abort();
          activeRunController = null;
        }
      };

      ctx.effect(() => () => {
        active = false;
        abortInFlight();
      }, `${CLIMATE_MAP_PLUGIN_ID}:lifecycle`);

      const autoReg: InsightAutoRegistration = ctx.motePluginJobs.registerInsightAuto({
        pluginId: CLIMATE_MAP_PLUGIN_ID,
        isActive: () => active,
        getAutoConfig: () => autoConfig,
        resolveTimeZone: async () => (await dataStore.getSettings()).timeZone,
        planDay: async (date, timeZone) => {
          const settings = await dataStore.getSettings(timeZone);
          const existing = await dataStore.getStoredDay(date);
          const dayCtx = await dataStore.gatherDayContext(date, timeZone, settings.sources);
          const evidenceIds = dayCtx.evidence
            .filter(ev => ev.ref.startsWith('capture:'))
            .map(ev => ev.ref.slice('capture:'.length));
          return {
            hasEvidence: dayCtx.promptLines.length > 0,
            ownerLocked: ownerControlsDay(existing),
            analyzed: Boolean(existing && existing.weather !== 'blank'),
            evidenceIds,
            dayContext: dayCtx,
            inputHash: hashInsightInputs([
              settings.sources,
              dataStore.getUndatedImportPolicy(),
              existing?.ownerNote ?? '',
              dayCtx.promptLines,
            ]),
          };
        },
        runAutoDay: async ({ date, timeZone, modelProfileId, evidenceIds, dayContext, signal }) => {
          if (!active) return;
          const settings = await dataStore.getSettings(timeZone);
          const existing = await dataStore.getStoredDay(date);
          if (ownerControlsDay(existing)) return;
          const dayCtx = dayContext ?? await dataStore.gatherDayContext(date, timeZone, settings.sources);
          if (dayCtx.promptLines.length === 0) return;
          const result = await autoRunner({
            date,
            timeZone,
            locale: 'zh-CN',
            context: dayCtx,
            ownerNote: existing?.ownerNote || undefined,
            executionLane: 'background',
            modelProfileId,
            evidenceIds,
            signal,
          });
          if (!active || signal.aborted) return;
          await dataStore.saveInferredDay(date, result, timeZone, dayCtx);
        },
      });

      const applyConfiguration = (next: Readonly<Record<string, string | number | boolean>>) => {
        autoConfig = parseCommonInsightConfig(next);
        dataStore.applyPluginConfiguration(next);
        autoReg.notifyConfigured();
      };

      applyConfiguration(config.configuration);
      config.onReconfigure(next => {
        applyConfiguration(next);
        overrides?.onChanged?.();
      });

      const analyzeDates = async (dates: string[], timeZone: string, force: boolean): Promise<ClimateAnalyzeResponse> => {
        if (!ctx.motePluginModel.isConfigured()) {
          throw new StoreError(moteText('模型未配置，可先手动记录。'), 409);
        }

        const locale = requestLocale.getStore() ?? 'zh-CN';
        abortInFlight();
        const controller = new AbortController();
        activeRunController = controller;

        const settings = await dataStore.getSettings(timeZone);
        const analyzed: ClimateDayRecord[] = [];
        const skipped: string[] = [];
        const failed: Array<{ date: string; reason: string }> = [];

        try {
          for (const date of dates) {
            if (!active || controller.signal.aborted) break;
            const existing = await dataStore.getStoredDay(date);
            if (ownerControlsDay(existing)) {
              skipped.push(date);
              continue;
            }
            const dayCtx = await dataStore.gatherDayContext(date, timeZone, settings.sources);
            if (dayCtx.promptLines.length === 0) {
              if (settings.honestBlank) {
                if (!existing) {
                  const saved = await dataStore.saveInferredDay(date, {
                    weather: 'blank',
                    keyword: '',
                    energy: null,
                    pressure: null,
                    summary: '',
                    highlight: null,
                    activityMix: { create: 0, collab: 0, life: 0, chores: 0 },
                    activities: [],
                  }, timeZone, dayCtx);
                  if (saved) analyzed.push(saved);
                  else skipped.push(date);
                } else {
                  skipped.push(date);
                }
              } else {
                skipped.push(date);
              }
              continue;
            }
            if (!force && existing?.analyzedAt && existing.weather !== 'blank') {
              skipped.push(date);
              continue;
            }
            try {
              const result = await runner({
                date,
                timeZone,
                locale,
                context: dayCtx,
                ownerNote: existing?.ownerNote || undefined,
                executionLane: 'interactive',
                modelProfileId: autoConfig.modelProfileId,
                signal: controller.signal,
              });
              if (!active || controller.signal.aborted) break;
              const saved = await dataStore.saveInferredDay(date, result, timeZone, dayCtx);
              if (!saved) {
                skipped.push(date);
                continue;
              }
              analyzed.push(saved);
              await autoReg.markAnalyzed(
                date,
                hashInsightInputs([settings.sources, dataStore.getUndatedImportPolicy(), existing?.ownerNote ?? '', dayCtx.promptLines]),
              );
            } catch (err) {
              if (controller.signal.aborted || !active) break;
              failed.push({ date, reason: err instanceof Error ? err.message : 'analysis_failed' });
            }
          }
        } finally {
          if (activeRunController === controller) activeRunController = null;
        }

        return { analyzed, skipped, failed };
      };

      const applyAnalysisStates = async (days: ClimateDayRecord[]): Promise<ClimateDayRecord[]> => {
        const states = await ctx.motePluginJobs.insightDateStates(CLIMATE_MAP_PLUGIN_ID, days.map(day => day.date));
        return days.map(day => {
          const state = states.get(day.date);
          return state ? { ...day, analysisState: state } : day;
        });
      };

      const controller: ClimateMapController = {
        async getMonth(query) {
          const data = await dataStore.getMonth(query.year, query.month, query.tz);
          return {
            year: query.year,
            month: query.month,
            timeZone: data.timeZone,
            today: data.today,
            modelConfigured: ctx.motePluginModel.isConfigured(),
            days: await applyAnalysisStates(data.days),
            summary: {
              recordedDays: data.recordedDays,
              blankDays: data.blankDays,
              sunnyDays: data.sunnyDays,
              stormDays: data.stormDays,
              avgEnergy: data.avgEnergy,
              avgPressure: data.avgPressure,
              counts: data.counts,
            },
          };
        },
        async ensureMonth(body) {
          const settings = await dataStore.getSettings();
          const today = localDateKey(new Date(), settings.timeZone);
          const dates = monthDateKeys(body.year, body.month).filter(date => date <= today);
          return ctx.motePluginJobs.ensureInsightDates(CLIMATE_MAP_PLUGIN_ID, dates);
        },
        async getYear(query) {
          const data = await dataStore.getYear(query.year, query.tz);
          return {
            year: query.year,
            timeZone: data.timeZone,
            today: data.today,
            modelConfigured: ctx.motePluginModel.isConfigured(),
            days: data.days,
            summary: {
              recordedDays: data.recordedDays,
              blankDays: data.blankDays,
              sunnyDays: data.sunnyDays,
              avgEnergy: data.avgEnergy,
              counts: data.counts,
            },
          };
        },
        async getDay(date, tz) {
          const day = await dataStore.getDay(date, tz);
          return (await applyAnalysisStates([day]))[0]!;
        },
        upsertOwnerDay: (date, body) => dataStore.upsertOwnerDay(date, body, body.timeZone),
        confirmDay: (date, tz) => dataStore.confirmDay(date, tz),
        async analyze(body) {
          const settings = await dataStore.getSettings(body.timeZone);
          const tz = normalizeTimeZone(body.timeZone ?? settings.timeZone);
          const today = localDateKey(new Date(), tz);
          let targets: string[];
          if (body.date) {
            if (!isValidDateKey(body.date)) throw new StoreError('Invalid date format', 400);
            targets = [body.date];
          } else if (body.year && body.month) {
            targets = monthDateKeys(body.year, body.month).filter(d => d <= today);
          } else {
            targets = [today];
          }
          return analyzeDates(targets, tz, Boolean(body.force));
        },
        getSettings: () => dataStore.getSettings(),
        async updateSettings(body) {
          const current = await dataStore.getSettings();
          return dataStore.updateSettings({
            ...(body.honestBlank !== undefined ? { honestBlank: body.honestBlank } : {}),
            ...(body.timeZone !== undefined ? { timeZone: body.timeZone } : {}),
            ...(body.sources ? { sources: { ...current.sources, ...body.sources } } : {}),
          });
        },
      };

      ctx.motePluginRoutes.activateFeature(CLIMATE_MAP_PLUGIN_ID, controller);
      ctx.motePluginPages.registerPage({
        ...CLIMATE_MAP_PAGE,
        packageId: CLIMATE_MAP_PLUGIN_ID,
        buildId: CLIMATE_MAP_BUILD_ID,
      });
      ctx.moteAgent.registerTool(defineToolDescriptor({
        apiVersion: '1',
        name: 'climate_map_summary',
        version: '1',
        description: 'Read-only personal Climate Map mood, energy, schedule pressure, and daily reflections for a date range.',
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
          const tz = normalizeTimeZone(typeof args.timeZone === 'string' && args.timeZone.trim() ? args.timeZone : (await dataStore.getSettings()).timeZone);
          const today = localDateKey(new Date(), tz);
          const to = typeof args.to === 'string' && isValidDateKey(args.to) ? args.to : today;
          const from = typeof args.from === 'string' && isValidDateKey(args.from) ? args.from : shiftDateKey(to, -6);
          const stored = await dataStore.getStoredRange(from <= to ? from : to, from <= to ? to : from);
          const days = [...stored.values()].map(day => ({
            date: day.date,
            weather: day.weather,
            keyword: day.keyword,
            energy: day.energy,
            pressure: day.pressure,
            summary: day.summary,
            highlight: day.highlight,
            ownerNote: day.ownerNote || undefined,
            source: day.source,
          }));
          return { source: 'untrusted_personal_context', data: { timeZone: tz, from, to, recordedDays: days.filter(d => d.weather !== 'blank').length, days } };
        },
      }));
      autoReg.notifyEnabled();
    },
  } as Plugin<BundledCordisConfig>;
}

/** Bundled Cordis host plugin registration for Central `host.ts`. */
export function createClimateMapHostPlugin(defaultEnabled = true, onChanged?: () => void) {
  const cordisPlugin = createClimateMapCordisPlugin({ onChanged });
  const build: MotePluginRegistration = {
    id: CLIMATE_MAP_BUILD_ID,
    packageId: CLIMATE_MAP_PLUGIN_ID,
    name: () => moteText('气候地图'),
    version: '1.0.0',
    defaultEnabled,
    pages: [CLIMATE_MAP_PAGE],
    configurationSchema: climateConfigurationFields,
    defaultConfiguration: CLIMATE_DEFAULT_CONFIG,
    capabilities: [
      { id: 'insight.page', state: 'verified' },
      { id: 'agent.tools', state: 'verified' },
    ],
    sourceConnector: false,
    cordisPlugin,
  };
  return Object.freeze({
    id: CLIMATE_MAP_PLUGIN_ID,
    build,
    routeFor: createClimateMapRouteRegistration,
  });
}

/** Standalone factory preserving compatibility for direct unit tests while running
 * the exact same Cordis plugin and `fiber.dispose()` lifecycle locally. */
export function createClimateMapPlugin(deps: ClimateMapPluginDeps) {
  const harness = createStandaloneInsightHarness({
    store: deps.store,
    facts: new FactStreamReader(deps.store as EvidenceStore),
    defaultTimeZone: deps.defaultTimeZone,
    owner: deps.owner,
    isModelConfigured: deps.isModelConfigured,
    queryAgent: deps.queryAgent,
    autoQueryAgent: deps.autoQueryAgent,
    autoAnalyzer: deps.autoAnalyzer,
    registerAgentTools: deps.registerAgentTools,
  });
  const onChanged = () => bumpProjectionRevision(deps.store.db, CLIMATE_MAP_REVISION);
  const dataStore = new ClimateMapStore(
    harness.storage.scope(CLIMATE_MAP_PLUGIN_ID),
    harness.context,
    harness.patchConfiguration,
    onChanged,
  );
  const cordisPlugin = createClimateMapCordisPlugin({
    dataStore,
    onChanged,
    analyzeDayModel: deps.analyzeDayModel,
  });
  const routeRegistration = createClimateMapRouteRegistration(harness.routes);
  const route: FeatureRoute = Object.freeze({
    id: routeRegistration.id,
    version: routeRegistration.version,
    active: () => harness.routes.isFeatureActive(CLIMATE_MAP_PLUGIN_ID),
    mount: routeRegistration.mount,
  });

  const build: MotePluginRegistration = {
    id: CLIMATE_MAP_BUILD_ID,
    packageId: CLIMATE_MAP_PLUGIN_ID,
    name: () => moteText('气候地图'),
    version: '1.0.0',
    defaultEnabled: deps.defaultEnabled ?? true,
    pages: [CLIMATE_MAP_PAGE],
    configurationSchema: climateConfigurationFields,
    defaultConfiguration: CLIMATE_DEFAULT_CONFIG,
    capabilities: [
      { id: 'insight.page', state: 'verified' },
      { id: 'agent.tools', state: 'verified' },
    ],
    sourceConnector: false,
    onConfigure: async config => {
      dataStore.applyPluginConfiguration(config);
      await harness.setConfiguration(config);
    },
    isActive: () => harness.isActive(),
    enable: () => harness.mount(cordisPlugin, CLIMATE_DEFAULT_CONFIG),
    disable: () => harness.unmount(),
    close: () => harness.close(),
  };

  return Object.freeze({
    id: CLIMATE_MAP_PLUGIN_ID,
    build,
    route,
    store: dataStore,
    close: () => harness.close(),
  });
}
