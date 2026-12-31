import type { Context, Plugin } from '@deepseek-ai/cordis';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { defineToolDescriptor, type QueryInput, type ToolDescriptor } from '@mote/agent';
import type { PluginConfigurationField, QueryResult } from '@mote/shared';
import {
  BROWSING_FOOTPRINT_BUILD_ID,
  BROWSING_FOOTPRINT_PAGE_ID,
  BROWSING_FOOTPRINT_PLUGIN_ID,
  BROWSING_FOOTPRINT_ROUTE,
  BROWSING_ITEM_KINDS,
  type BrowsingAnalyzeResponse,
  type BrowsingFootprintSummaryResponse,
  type BrowsingItemKind,
} from '@mote/shared/browsing-footprint';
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
import {
  createQueryAgentBrowsingRunner,
  inferBrowsingHeuristic,
  type BrowsingModelRunner,
} from './analyzer.js';
import { BrowsingFootprintStore } from './store.js';

export interface BrowsingFootprintPluginDeps {
  readonly store: EvidenceStore;
  readonly facts: FactStreamReader;
  readonly owner: (request: FastifyRequest) => void;
  readonly isModelConfigured: () => boolean;
  readonly queryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly autoQueryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly analyzeDayModel?: BrowsingModelRunner;
  readonly autoAnalyzer?: InsightAutoAnalyzer;
  readonly registerAgentTools?: (descriptors: readonly ToolDescriptor[]) => () => void;
  readonly defaultEnabled?: boolean;
  readonly defaultTimeZone?: (explicit?: string) => string;
}

const rangeQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  tz: z.string().max(80).optional(),
  appId: z.string().max(200).optional(),
  kind: z.enum(BROWSING_ITEM_KINDS).optional(),
  limit: z.coerce.number().int().min(1).max(500).optional(),
});

const analyzeBodySchema = z.object({
  date: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  timeZone: z.string().max(80).optional(),
  force: z.boolean().optional(),
});

const BROWSING_DEFAULT_CONFIG: Readonly<Record<string, string | number | boolean>> = Object.freeze({
  ...COMMON_INSIGHT_AUTO_DEFAULTS,
  includeMedia: true,
  retentionDays: 365,
});

const BROWSING_FOOTPRINT_PAGE: MotePluginPage = Object.freeze({
  pageId: BROWSING_FOOTPRINT_PAGE_ID,
  route: `#/${BROWSING_FOOTPRINT_ROUTE}`,
  label: () => moteText('浏览足迹'),
  navLabel: () => moteText('足迹'),
  icon: 'footprints',
  group: 'insight',
  pinnable: true,
});

function browsingConfigurationFields(): PluginConfigurationField[] {
  return [
    ...commonInsightConfigurationFields(),
    { id: 'includeMedia', label: moteText('包含音视频播放足迹'), type: 'boolean' },
    { id: 'retentionDays', label: moteText('历史保留天数'), type: 'number', min: 7, max: 3650, step: 1, description: moteText('超出保留天数的自动整理足迹将在后续整理时清理。') },
    { id: 'excludedApps', label: moteText('忽略应用或域名'), type: 'text', description: moteText('以英文逗号分隔要跳过的 appId、应用名或域名关键词。') },
  ];
}

interface BrowsingFootprintController {
  getSummary(query: z.infer<typeof rangeQuerySchema>): Promise<BrowsingFootprintSummaryResponse>;
  listItems(query: z.infer<typeof rangeQuerySchema>): Promise<{ items: Awaited<ReturnType<BrowsingFootprintStore['listItems']>> }>;
  analyze(body: z.infer<typeof analyzeBodySchema>): Promise<BrowsingAnalyzeResponse>;
  deleteItem(id: string): Promise<{ deleted: true; id: string }>;
}

/** Fastify route shell backed by `MotePluginRoutesService`. */
export function createBrowsingFootprintRouteRegistration(routes: MotePluginRoutesService): CordisPluginRouteRegistration {
  return Object.freeze({
    id: BROWSING_FOOTPRINT_PLUGIN_ID,
    version: '1',
    mount(app: FastifyInstance) {
      app.get('/api/plugins/browsing-footprint/summary', async (request): Promise<BrowsingFootprintSummaryResponse> => {
        routes.ownerGuard(request);
        const query = rangeQuerySchema.parse(request.query);
        return routes.requireController<BrowsingFootprintController>(BROWSING_FOOTPRINT_PLUGIN_ID).getSummary(query);
      });

      app.get('/api/plugins/browsing-footprint/items', async request => {
        routes.ownerGuard(request);
        const query = rangeQuerySchema.parse(request.query);
        return routes.requireController<BrowsingFootprintController>(BROWSING_FOOTPRINT_PLUGIN_ID).listItems(query);
      });

      app.post('/api/plugins/browsing-footprint/analyze', async (request): Promise<BrowsingAnalyzeResponse> => {
        routes.ownerGuard(request);
        const body = analyzeBodySchema.parse(request.body ?? {});
        return routes.requireController<BrowsingFootprintController>(BROWSING_FOOTPRINT_PLUGIN_ID).analyze(body);
      });

      app.delete('/api/plugins/browsing-footprint/items/:id', async request => {
        routes.ownerGuard(request);
        const id = String((request.params as { id?: string }).id ?? '');
        return routes.requireController<BrowsingFootprintController>(BROWSING_FOOTPRINT_PLUGIN_ID).deleteItem(id);
      });
    },
  });
}

/** Standard Cordis plugin for Browsing Footprint (`mote.browsing-footprint`). */
export function createBrowsingFootprintCordisPlugin(overrides?: {
  readonly dataStore?: BrowsingFootprintStore;
  readonly analyzeDayModel?: BrowsingModelRunner;
}): Plugin<BundledCordisConfig> {
  return {
    name: BROWSING_FOOTPRINT_PLUGIN_ID,
    inject: ['moteContext', 'moteStorage', 'motePluginModel', 'motePluginRoutes', 'motePluginPages', 'motePluginJobs', 'moteAgent'],
    apply(ctx: Context, config: BundledCordisConfig) {
      const dataStore = overrides?.dataStore ?? new BrowsingFootprintStore(
        ctx.moteStorage.scope(BROWSING_FOOTPRINT_PLUGIN_ID),
        ctx.moteContext,
      );

      const runner: BrowsingModelRunner =
        overrides?.analyzeDayModel ??
        createQueryAgentBrowsingRunner((input, op, mod) =>
          ctx.motePluginModel.queryInteractive(BROWSING_FOOTPRINT_PLUGIN_ID, input, op, mod));
      const autoRunner: BrowsingModelRunner =
        overrides?.analyzeDayModel ??
        createQueryAgentBrowsingRunner((input, op, mod) =>
          ctx.motePluginModel.queryAutomatic(input, op, mod));

      let active = true;
      let activeRunController: AbortController | null = null;
      let autoConfig: CommonInsightAutoConfig = parseCommonInsightConfig(config.configuration);
      let includeMedia = true;
      let retentionDays = 365;
      let excludedApps: string[] = [];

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
      }, `${BROWSING_FOOTPRINT_PLUGIN_ID}:lifecycle`);

      const autoReg: InsightAutoRegistration = ctx.motePluginJobs.registerInsightAuto({
        pluginId: BROWSING_FOOTPRINT_PLUGIN_ID,
        isActive: () => active,
        getAutoConfig: () => autoConfig,
        resolveTimeZone: () => resolveTz(),
        planDay: async (date, timeZone) => {
          const dayFacts = await dataStore.gatherDayFacts(date, timeZone, { includeMedia, excludedApps });
          return {
            hasEvidence: dayFacts.length > 0,
            evidenceIds: dayFacts.map(f => f.id),
            inputHash: hashInsightInputs([includeMedia, excludedApps, dayFacts.map(f => [f.id, f.capturedAt, f.url ?? '', f.text.slice(0, 120)])]),
          };
        },
        runAutoDay: async ({ date, timeZone, modelProfileId, evidenceIds, signal }) => {
          if (!active) return;
          const dayFacts = await dataStore.gatherDayFacts(date, timeZone, { includeMedia, excludedApps });
          if (!dayFacts.length) return;
          const output = await autoRunner({
            date,
            timeZone,
            locale: 'zh-CN',
            facts: dayFacts,
            executionLane: 'background',
            modelProfileId,
            evidenceIds,
            signal,
          });
          if (!active || signal.aborted) return;
          await dataStore.replaceDayAnalysis(date, timeZone, output.items, output.digest, dayFacts.map(f => f.id));
          const cutoff = shiftDateKey(localDateKey(new Date(), timeZone), -retentionDays);
          await dataStore.pruneOlderThan(cutoff);
        },
      });

      const applyConfiguration = (next: Readonly<Record<string, string | number | boolean>>) => {
        autoConfig = parseCommonInsightConfig(next);
        includeMedia = typeof next.includeMedia === 'boolean' ? next.includeMedia : true;
        retentionDays = typeof next.retentionDays === 'number' && Number.isFinite(next.retentionDays)
          ? Math.max(7, Math.min(3650, Math.trunc(next.retentionDays)))
          : 365;
        excludedApps = typeof next.excludedApps === 'string'
          ? next.excludedApps.split(',').map(part => part.trim()).filter(Boolean)
          : [];
        autoReg.notifyConfigured();
      };

      applyConfiguration(config.configuration);
      config.onReconfigure(applyConfiguration);

      const analyzeDates = async (dates: string[], timeZone: string, force: boolean): Promise<BrowsingAnalyzeResponse> => {
        const locale = requestLocale.getStore() ?? 'zh-CN';
        abortInFlight();
        const controller = new AbortController();
        activeRunController = controller;

        const analyzedDates: string[] = [];
        const skippedDates: string[] = [];
        const failed: Array<{ date: string; reason: string }> = [];
        let itemsSaved = 0;

        try {
          for (const date of dates) {
            if (!active || controller.signal.aborted) break;
            if (!force && await dataStore.hasDayAnalysis(date, excludedApps)) {
              skippedDates.push(date);
              continue;
            }
            const dayFacts = await dataStore.gatherDayFacts(date, timeZone, { includeMedia, excludedApps });
            if (!dayFacts.length) {
              skippedDates.push(date);
              continue;
            }
            try {
              const output = ctx.motePluginModel.isConfigured()
                ? await runner({
                    date,
                    timeZone,
                    locale,
                    facts: dayFacts,
                    executionLane: 'interactive',
                    modelProfileId: autoConfig.modelProfileId,
                    signal: controller.signal,
                  })
                : inferBrowsingHeuristic(dayFacts);
              if (!active || controller.signal.aborted) break;
              const saved = await dataStore.replaceDayAnalysis(date, timeZone, output.items, output.digest, dayFacts.map(f => f.id));
              itemsSaved += saved.length;
              analyzedDates.push(date);
              await autoReg.markAnalyzed(
                date,
                hashInsightInputs([includeMedia, excludedApps, dayFacts.map(f => [f.id, f.capturedAt, f.url ?? '', f.text.slice(0, 120)])]),
              );
            } catch (error) {
              if (controller.signal.aborted || !active) break;
              failed.push({ date, reason: error instanceof Error ? error.message : 'analysis_failed' });
            }
          }
        } finally {
          if (activeRunController === controller) activeRunController = null;
        }

        return { analyzedDates, skippedDates, failed, itemsSaved };
      };

      const controller: BrowsingFootprintController = {
        async getSummary(query) {
          const { from, to, tz } = await resolveRange(query.from, query.to, query.tz);
          const summary = await dataStore.getSummary(from, to, tz, excludedApps);
          return {
            ...summary,
            modelConfigured: ctx.motePluginModel.isConfigured(),
          };
        },
        async listItems(query) {
          const { from, to, tz } = await resolveRange(query.from, query.to, query.tz);
          return { items: await dataStore.listItems({ from, to, appId: query.appId, kind: query.kind, limit: query.limit, timeZone: tz, excludedApps }) };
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
        async deleteItem(id) {
          if (!id || !(await dataStore.deleteItem(id))) {
            throw new StoreError('Browsing footprint item not found', 404);
          }
          return { deleted: true, id };
        },
      };

      ctx.motePluginRoutes.activateFeature(BROWSING_FOOTPRINT_PLUGIN_ID, controller);
      ctx.motePluginPages.registerPage({
        ...BROWSING_FOOTPRINT_PAGE,
        packageId: BROWSING_FOOTPRINT_PLUGIN_ID,
        buildId: BROWSING_FOOTPRINT_BUILD_ID,
      });
      ctx.moteAgent.registerTool(defineToolDescriptor({
        apiVersion: '1',
        name: 'browsing_footprint_summary',
        version: '1',
        description: 'Read-only personal Browsing Footprint daily digests, top topics, and browsed items for a date range.',
        fields: {
          from: { type: 'string', description: 'Start date YYYY-MM-DD (default: 7 days ago).' },
          to: { type: 'string', description: 'End date YYYY-MM-DD (default: today).' },
          kind: { type: 'string', description: 'Optional item kind filter: post|product|article|video|webpage|chat_topic|other.' },
          limit: { type: 'integer', description: 'Optional max items to return (default 40, max 100).' },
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
          const start = from <= to ? from : to;
          const end = from <= to ? to : from;
          const summary = await dataStore.getSummary(start, end, tz, excludedApps);
          const kind = typeof args.kind === 'string' && (BROWSING_ITEM_KINDS as readonly string[]).includes(args.kind)
            ? (args.kind as BrowsingItemKind)
            : undefined;
          const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(100, Math.trunc(args.limit))) : 40;
          const items = kind ? await dataStore.listItems({ from: start, to: end, kind, limit, timeZone: tz, excludedApps }) : summary.items.slice(0, limit);
          return {
            source: 'untrusted_personal_context',
            data: {
              from: summary.from,
              to: summary.to,
              timeZone: summary.timeZone,
              totalItems: summary.totalItems,
              byKind: summary.byKind,
              topTopics: summary.topTopics,
              digests: summary.digests,
              items: items.map(i => ({
                date: i.date,
                appName: i.appName,
                kind: i.kind,
                title: i.title,
                topic: i.topic,
                url: i.url,
                ...(i.browser ? { visits: i.browser.visits, foregroundMs: i.browser.foregroundMs, evidenceRefs: i.browser.evidenceRefs } : {}),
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
export function createBrowsingFootprintHostPlugin(defaultEnabled = true) {
  const cordisPlugin = createBrowsingFootprintCordisPlugin();
  const build: MotePluginRegistration = {
    id: BROWSING_FOOTPRINT_BUILD_ID,
    packageId: BROWSING_FOOTPRINT_PLUGIN_ID,
    name: () => moteText('浏览足迹'),
    version: '1.0.0',
    defaultEnabled,
    pages: [BROWSING_FOOTPRINT_PAGE],
    configurationSchema: browsingConfigurationFields,
    defaultConfiguration: BROWSING_DEFAULT_CONFIG,
    capabilities: [
      { id: 'insight.page', state: 'verified' },
      { id: 'agent.tools', state: 'verified' },
    ],
    sourceConnector: false,
    cordisPlugin,
  };
  return Object.freeze({
    id: BROWSING_FOOTPRINT_PLUGIN_ID,
    build,
    routeFor: createBrowsingFootprintRouteRegistration,
  });
}

/** Standalone factory preserving compatibility for direct unit tests while running
 * the exact same Cordis plugin and `fiber.dispose()` lifecycle locally. */
export function createBrowsingFootprintPlugin(deps: BrowsingFootprintPluginDeps) {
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
  const dataStore = new BrowsingFootprintStore(harness.storage.scope(BROWSING_FOOTPRINT_PLUGIN_ID), harness.context);
  const cordisPlugin = createBrowsingFootprintCordisPlugin({
    dataStore,
    analyzeDayModel: deps.analyzeDayModel,
  });
  const routeRegistration = createBrowsingFootprintRouteRegistration(harness.routes);
  const route: FeatureRoute = Object.freeze({
    id: routeRegistration.id,
    version: routeRegistration.version,
    active: () => harness.routes.isFeatureActive(BROWSING_FOOTPRINT_PLUGIN_ID),
    mount: routeRegistration.mount,
  });

  const build: MotePluginRegistration = {
    id: BROWSING_FOOTPRINT_BUILD_ID,
    packageId: BROWSING_FOOTPRINT_PLUGIN_ID,
    name: () => moteText('浏览足迹'),
    version: '1.0.0',
    defaultEnabled: deps.defaultEnabled ?? true,
    pages: [BROWSING_FOOTPRINT_PAGE],
    configurationSchema: browsingConfigurationFields,
    defaultConfiguration: BROWSING_DEFAULT_CONFIG,
    capabilities: [
      { id: 'insight.page', state: 'verified' },
      { id: 'agent.tools', state: 'verified' },
    ],
    sourceConnector: false,
    onConfigure: config => harness.setConfiguration(config),
    isActive: () => harness.isActive(),
    enable: () => harness.mount(cordisPlugin, BROWSING_DEFAULT_CONFIG),
    disable: () => harness.unmount(),
    close: () => harness.close(),
  };

  return Object.freeze({
    id: BROWSING_FOOTPRINT_PLUGIN_ID,
    build,
    route,
    store: dataStore,
    close: () => harness.close(),
  });
}
