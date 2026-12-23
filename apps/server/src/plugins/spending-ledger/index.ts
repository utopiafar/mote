import type { Context, Plugin } from '@deepseek-ai/cordis';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { defineToolDescriptor, type QueryInput, type ToolDescriptor } from '@mote/agent';
import type { PluginConfigurationField, QueryResult } from '@mote/shared';
import {
  SPENDING_CATEGORIES,
  SPENDING_WIDGET_IDS,
  defaultSpendingViewPreferences,
  spendingPresetLayout,
  type SpendingLedgerViewPreferences,
  SPENDING_ENTRY_STATUSES,
  SPENDING_LEDGER_BUILD_ID,
  SPENDING_LEDGER_PAGE_ID,
  SPENDING_LEDGER_PLUGIN_ID,
  SPENDING_LEDGER_ROUTE,
  type SpendingAnalyzeResponse,
  type SpendingLedgerSummaryResponse,
} from '@mote/shared/spending-ledger';
import { resolveDiskSqlitePath } from '../../background-worker-protocol.js';
import { BackgroundWorkerRunner } from '../../background-worker-runner.js';
import { StoreError, type EvidenceStore } from '../../evidence-store.js';
import type { FactStreamReader, NormalizedFact } from '../../fact-stream.js';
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
  createQueryAgentSpendingRunner,
  gatherSpendingDayOffThread,
  partitionSpendingFacts,
  planSpendingBatchOffThread,
  type SpendingModelRunner,
  type SpendingWorkerOptions,
} from './analyzer.js';
import { SpendingLedgerStore } from './store.js';

export interface SpendingLedgerPluginDeps {
  readonly store: Pick<EvidenceStore, 'db'>;
  readonly facts: FactStreamReader;
  readonly owner: (request: FastifyRequest) => void;
  readonly isModelConfigured: () => boolean;
  readonly queryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly autoQueryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly analyzeDayModel?: SpendingModelRunner;
  readonly autoAnalyzer?: InsightAutoAnalyzer;
  readonly registerAgentTools?: (descriptors: readonly ToolDescriptor[]) => () => void;
  readonly defaultEnabled?: boolean;
  readonly defaultTimeZone?: (explicit?: string) => string;
  readonly worker?: BackgroundWorkerRunner;
  readonly dbPath?: string;
  readonly getExcludedSourceIds?: () => readonly string[];
}

const rangeQuerySchema = z.object({
  from: z.string().optional(),
  to: z.string().optional(),
  tz: z.string().max(80).optional(),
});

const preferencesSchema = z.object({
  preset: z.enum(['balanced', 'atlas', 'deep', 'all', 'custom']).optional(),
  layout: z.array(z.object({
    id: z.enum(SPENDING_WIDGET_IDS),
    enabled: z.boolean(),
    span: z.enum(['half', 'full']),
  }).strict()).min(1).max(SPENDING_WIDGET_IDS.length)
    .refine(items => new Set(items.map(item => item.id)).size === items.length).optional(),
  heatmapMode: z.enum(['month', 'year']).optional(),
  heatmapColor: z.enum(['amount', 'rhythm', 'category', 'count']).optional(),
  timeHeatmapMetric: z.enum(['amount', 'count']).optional(),
  structureView: z.enum(['treemap', 'bubble', 'both']).optional(),
  inlineEdit: z.boolean().optional(),
  monthlyBudget: z.number().finite().min(0).max(10_000_000).nullable().optional(),
}).strict().refine(body => Object.keys(body).length > 0);

const analyzeBodySchema = z.object({
  date: z.string().optional(),
  from: z.string().optional(),
  to: z.string().optional(),
  timeZone: z.string().max(80).optional(),
  force: z.boolean().optional(),
});

const createEntrySchema = z.object({
  date: z.string().refine(isValidDateKey, 'Expected YYYY-MM-DD'),
  occurredAt: z.string().optional(),
  merchant: z.string().trim().min(1).max(120),
  itemSummary: z.string().max(200).optional(),
  amount: z.number().positive().max(10_000_000),
  currency: z.string().trim().min(1).max(10).optional(),
  category: z.enum(SPENDING_CATEGORIES).optional(),
  channel: z.string().max(60).optional(),
  ownerNote: z.string().max(500).optional(),
});

const patchEntrySchema = z.object({
  merchant: z.string().trim().min(1).max(120).optional(),
  itemSummary: z.string().max(200).optional(),
  amount: z.number().positive().max(10_000_000).optional(),
  currency: z.string().trim().min(1).max(10).optional(),
  category: z.enum(SPENDING_CATEGORIES).optional(),
  status: z.enum(SPENDING_ENTRY_STATUSES).optional(),
  ownerNote: z.string().max(500).optional(),
});

const SPENDING_DEFAULT_CONFIG: Readonly<Record<string, string | number | boolean>> = Object.freeze({
  ...COMMON_INSIGHT_AUTO_DEFAULTS,
  defaultCurrency: 'CNY',
  minAmount: 0,
  monthlyBudget: 0,
  undatedImportPolicy: 'annotated',
});

const SPENDING_LEDGER_PAGE: MotePluginPage = Object.freeze({
  pageId: SPENDING_LEDGER_PAGE_ID,
  route: `#/${SPENDING_LEDGER_ROUTE}`,
  label: () => moteText('消费账本'),
  navLabel: () => moteText('账本'),
  icon: 'receipt',
  group: 'insight',
  pinnable: true,
});

function spendingConfigurationFields(): PluginConfigurationField[] {
  return [
    ...commonInsightConfigurationFields(),
    {
      id: 'defaultCurrency',
      label: moteText('默认币种'),
      type: 'select',
      options: [
        { value: 'CNY', label: 'CNY (¥)' },
        { value: 'USD', label: 'USD ($)' },
        { value: 'EUR', label: 'EUR (€)' },
        { value: 'GBP', label: 'GBP (£)' },
        { value: 'JPY', label: 'JPY (¥)' },
        { value: 'HKD', label: 'HKD (HK$)' },
      ],
    },
    { id: 'minAmount', label: moteText('最小记账金额'), type: 'number', min: 0, max: 100000, step: 1, description: moteText('低于该金额的自动识别记录将被忽略（0 为不限制）。') },
    { id: 'monthlyBudget', label: moteText('月度预算'), type: 'number', min: 0, max: 10000000, step: 100, description: moteText('0 表示暂不设置月度预算参考线。') },
    {
      id: 'undatedImportPolicy',
      label: moteText('无日期导入资料策略'),
      type: 'select',
      options: [
        { value: 'annotated', label: moteText('按添加日期并限额标注（推荐）') },
        { value: 'exclude', label: moteText('排除无原始日期导入资料') },
      ],
    },
  ];
}

interface SpendingLedgerController {
  savePreferences(body: z.infer<typeof preferencesSchema>): Promise<SpendingLedgerViewPreferences>;
  getSummary(query: z.infer<typeof rangeQuerySchema>): Promise<SpendingLedgerSummaryResponse>;
  analyze(body: z.infer<typeof analyzeBodySchema>): Promise<SpendingAnalyzeResponse>;
  createEntry(body: z.infer<typeof createEntrySchema>): ReturnType<SpendingLedgerStore['createOwnerEntry']>;
  patchEntry(id: string, body: z.infer<typeof patchEntrySchema>): Promise<NonNullable<Awaited<ReturnType<SpendingLedgerStore['patchEntry']>>>>;
  deleteEntry(id: string): Promise<{ deleted: true; id: string }>;
}

/** Fastify route shell backed by `MotePluginRoutesService`. */
export function createSpendingLedgerRouteRegistration(routes: MotePluginRoutesService): CordisPluginRouteRegistration {
  return Object.freeze({
    id: SPENDING_LEDGER_PLUGIN_ID,
    version: '1',
    mount(app: FastifyInstance) {
      app.get('/api/plugins/spending-ledger/summary', async (request): Promise<SpendingLedgerSummaryResponse> => {
        routes.ownerGuard(request);
        const query = rangeQuerySchema.parse(request.query);
        return routes.requireController<SpendingLedgerController>(SPENDING_LEDGER_PLUGIN_ID).getSummary(query);
      });

      app.put('/api/plugins/spending-ledger/preferences', async request => {
        routes.ownerGuard(request);
        const body = preferencesSchema.parse(request.body);
        return routes.requireController<SpendingLedgerController>(SPENDING_LEDGER_PLUGIN_ID).savePreferences(body);
      });

      app.post('/api/plugins/spending-ledger/analyze', async (request): Promise<SpendingAnalyzeResponse> => {
        routes.ownerGuard(request);
        const body = analyzeBodySchema.parse(request.body ?? {});
        return routes.requireController<SpendingLedgerController>(SPENDING_LEDGER_PLUGIN_ID).analyze(body);
      });

      app.post('/api/plugins/spending-ledger/entries', async (request, reply) => {
        routes.ownerGuard(request);
        const body = createEntrySchema.parse(request.body ?? {});
        const created = await routes.requireController<SpendingLedgerController>(SPENDING_LEDGER_PLUGIN_ID).createEntry(body);
        return reply.code(201).send(created);
      });

      app.patch('/api/plugins/spending-ledger/entries/:id', async request => {
        routes.ownerGuard(request);
        const id = String((request.params as { id?: string }).id ?? '');
        const body = patchEntrySchema.parse(request.body ?? {});
        return routes.requireController<SpendingLedgerController>(SPENDING_LEDGER_PLUGIN_ID).patchEntry(id, body);
      });

      app.delete('/api/plugins/spending-ledger/entries/:id', async request => {
        routes.ownerGuard(request);
        const id = String((request.params as { id?: string }).id ?? '');
        return routes.requireController<SpendingLedgerController>(SPENDING_LEDGER_PLUGIN_ID).deleteEntry(id);
      });
    },
  });
}

/** Standard Cordis plugin for Spending Ledger (`mote.spending-ledger`). */
export function createSpendingLedgerCordisPlugin(overrides?: {
  readonly dataStore?: SpendingLedgerStore;
  readonly analyzeDayModel?: SpendingModelRunner;
  readonly worker?: SpendingWorkerOptions;
}): Plugin<BundledCordisConfig> {
  return {
    name: SPENDING_LEDGER_PLUGIN_ID,
    inject: ['moteContext', 'moteStorage', 'motePluginModel', 'motePluginRoutes', 'motePluginPages', 'motePluginJobs', 'moteAgent'],
    apply(ctx: Context, config: BundledCordisConfig) {
      const dataStore = overrides?.dataStore ?? new SpendingLedgerStore(
        ctx.moteStorage.scope(SPENDING_LEDGER_PLUGIN_ID),
        ctx.moteContext,
      );

      const runner: SpendingModelRunner =
        overrides?.analyzeDayModel ??
        createQueryAgentSpendingRunner((input, op, mod) =>
          ctx.motePluginModel.queryInteractive(SPENDING_LEDGER_PLUGIN_ID, input, op, mod));
      const autoRunner: SpendingModelRunner =
        overrides?.analyzeDayModel ??
        createQueryAgentSpendingRunner((input, op, mod) =>
          ctx.motePluginModel.queryAutomatic(input, op, mod));

      let active = true;
      let activeRunController: AbortController | null = null;
      let autoConfig: CommonInsightAutoConfig = parseCommonInsightConfig(config.configuration);
      let defaultCurrency = 'CNY';
      let minAmount = 0;
      let monthlyBudget = 0;
      let undatedImportPolicy: 'annotated' | 'exclude' = 'annotated';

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
        const from = rawFrom ?? shiftDateKey(to, -29);
        if (!isValidDateKey(from) || !isValidDateKey(to) || from > to) {
          throw new StoreError('Invalid date range (expected YYYY-MM-DD)', 400);
        }
        return { from, to, tz, today };
      };

      ctx.effect(() => () => {
        active = false;
        abortInFlight();
      }, `${SPENDING_LEDGER_PLUGIN_ID}:lifecycle`);

      const gatherDayFacts = async (date: string, timeZone: string, signal?: AbortSignal): Promise<NormalizedFact[]> => {
        const { facts } = await gatherSpendingDayOffThread({
          date,
          timeZone,
          undatedImportPolicy,
          workerOptions: overrides?.worker,
          signal,
          fallback: () => dataStore.gatherDayFacts(date, timeZone, { undatedImportPolicy }),
        });
        return facts;
      };

      const autoReg: InsightAutoRegistration = ctx.motePluginJobs.registerInsightAuto({
        pluginId: SPENDING_LEDGER_PLUGIN_ID,
        isActive: () => active,
        getAutoConfig: () => autoConfig,
        resolveTimeZone: () => resolveTz(),
        planBatch: async (dates, timeZone, context) => {
          const batch = await planSpendingBatchOffThread({
            pluginId: SPENDING_LEDGER_PLUGIN_ID,
            dates,
            timeZone,
            undatedImportPolicy,
            minAmount,
            onlyUnscanned: context.onlyUnscanned,
            maxAutomaticRetries: context.maxAutomaticRetries,
            workerOptions: overrides?.worker,
          });
          return batch?.plans;
        },
        planDay: async (date, timeZone) => {
          const dayFacts = await gatherDayFacts(date, timeZone);
          return {
            hasEvidence: dayFacts.length > 0,
            evidenceIds: dayFacts.map(f => f.id),
            inputHash: hashInsightInputs([undatedImportPolicy, minAmount, dayFacts.map(f => [f.id, f.occurredAt, f.text.slice(0, 160)])]),
            planData: dayFacts,
          };
        },
        runAutoDay: async ({ date, timeZone, modelProfileId, evidenceIds, planData, signal }) => {
          if (!active) return;
          const dayFacts = Array.isArray(planData)
            ? planData as NormalizedFact[]
            : await gatherDayFacts(date, timeZone, signal);
          if (!dayFacts.length) return;
          const drafts = await autoRunner({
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
          await dataStore.saveInferredDay(date, timeZone, drafts, { minAmount });
        },
      });

      const applyConfiguration = (next: Readonly<Record<string, string | number | boolean>>) => {
        autoConfig = parseCommonInsightConfig(next);
        defaultCurrency = typeof next.defaultCurrency === 'string' && next.defaultCurrency.trim() ? next.defaultCurrency.trim().toUpperCase() : 'CNY';
        monthlyBudget = typeof next.monthlyBudget === 'number' && Number.isFinite(next.monthlyBudget) && next.monthlyBudget > 0 ? next.monthlyBudget : 0;
        minAmount = typeof next.minAmount === 'number' && Number.isFinite(next.minAmount) && next.minAmount > 0 ? next.minAmount : 0;
        undatedImportPolicy = next.undatedImportPolicy === 'exclude' ? 'exclude' : 'annotated';
        autoReg.notifyConfigured();
      };

      applyConfiguration(config.configuration);
      config.onReconfigure(applyConfiguration);

      const analyzeDates = async (dates: string[], timeZone: string, force: boolean): Promise<SpendingAnalyzeResponse> => {
        const locale = requestLocale.getStore() ?? 'zh-CN';
        abortInFlight();
        const controller = new AbortController();
        activeRunController = controller;

        const analyzedDates: string[] = [];
        const skippedDates: string[] = [];
        const failed: Array<{ date: string; reason: string }> = [];
        let entriesAdded = 0;

        try {
          for (const date of dates) {
            if (!active || controller.signal.aborted) break;
            if (!force && (await dataStore.isDateAnalyzed(date))) {
              skippedDates.push(date);
              continue;
            }
            const dayFacts = await gatherDayFacts(date, timeZone, controller.signal);
            if (!dayFacts.length) {
              skippedDates.push(date);
              continue;
            }
            const local = ctx.motePluginModel.isConfigured() ? undefined : partitionSpendingFacts(dayFacts);
            if (local && !local.deterministic.length) {
              throw new StoreError(moteText('模型未配置，可先手动记账。'), 409);
            }
            try {
              const drafts = local?.deterministic ?? await runner({
                date,
                timeZone,
                locale,
                facts: dayFacts,
                executionLane: 'interactive',
                modelProfileId: autoConfig.modelProfileId,
                signal: controller.signal,
              });
              if (!active || controller.signal.aborted) break;
              // Unstructured observations can still be analyzed once a model is configured.
              const partial = Boolean(local?.fallbackFacts.length);
              entriesAdded += await dataStore.saveInferredDay(date, timeZone, drafts, { minAmount, partial });
              analyzedDates.push(date);
              if (partial) continue;
              autoReg.markAnalyzed(
                date,
                hashInsightInputs([undatedImportPolicy, minAmount, dayFacts.map(f => [f.id, f.occurredAt, f.text.slice(0, 160)])]),
              );
            } catch (error) {
              if (controller.signal.aborted || !active) break;
              failed.push({ date, reason: error instanceof Error ? error.message : 'analysis_failed' });
            }
          }
        } finally {
          if (activeRunController === controller) activeRunController = null;
        }

        return { analyzedDates, skippedDates, failed, entriesAdded };
      };

      const controller: SpendingLedgerController = {
        async getSummary(query) {
          const { from, to, tz } = await resolveRange(query.from, query.to, query.tz);
          const summary = await dataStore.getSummary(from, to, tz);
          return {
            ...summary,
            monthlyBudget,
            defaultCurrency,
            viewPreferences: await dataStore.getViewPreferences() ?? defaultSpendingViewPreferences(),
            modelConfigured: ctx.motePluginModel.isConfigured(),
          };
        },
        async savePreferences(body) {
          const current = await dataStore.getViewPreferences() ?? defaultSpendingViewPreferences();
          const preset = body.preset ?? (body.layout ? 'custom' : current.preset);
          const layout = body.layout ?? (body.preset && body.preset !== 'custom' ? spendingPresetLayout(body.preset) : current.layout);
          return dataStore.saveViewPreferences({
            ...current, ...body, preset, layout,
            monthlyBudget: body.monthlyBudget === null ? undefined : body.monthlyBudget ?? current.monthlyBudget,
          });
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
        createEntry(body) {
          return dataStore.createOwnerEntry({ ...body, currency: body.currency ?? defaultCurrency });
        },
        async patchEntry(id, body) {
          const updated = await dataStore.patchEntry(id, body);
          if (!updated) throw new StoreError('Spending entry not found', 404);
          return updated;
        },
        async deleteEntry(id) {
          if (!id || !(await dataStore.deleteEntry(id))) {
            throw new StoreError('Spending entry not found', 404);
          }
          return { deleted: true, id };
        },
      };

      ctx.motePluginRoutes.activateFeature(SPENDING_LEDGER_PLUGIN_ID, controller);
      ctx.motePluginPages.registerPage({
        ...SPENDING_LEDGER_PAGE,
        packageId: SPENDING_LEDGER_PLUGIN_ID,
        buildId: SPENDING_LEDGER_BUILD_ID,
      });
      ctx.moteAgent.registerTool(defineToolDescriptor({
        apiVersion: '1',
        name: 'spending_ledger_summary',
        version: '1',
        description: 'Read-only personal Spending Ledger totals by currency/category and recorded transactions for a date range.',
        fields: {
          from: { type: 'string', description: 'Start date YYYY-MM-DD (default: 30 days ago).' },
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
          const from = typeof args.from === 'string' && isValidDateKey(args.from) ? args.from : shiftDateKey(to, -29);
          const summary = await dataStore.getSummary(from <= to ? from : to, from <= to ? to : from, tz);
          return {
            source: 'untrusted_personal_context',
            data: {
              from: summary.from,
              to: summary.to,
              timeZone: summary.timeZone,
              totalsByCurrency: summary.totalsByCurrency,
              byCategory: summary.byCategory,
              entryCount: summary.entries.length,
              entries: summary.entries.slice(0, 60).map(e => ({
                date: e.date,
                merchant: e.merchant,
                itemSummary: e.itemSummary,
                amount: e.amount,
                currency: e.currency,
                category: e.category,
                status: e.status,
                source: e.source,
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
export function createSpendingLedgerHostPlugin(defaultEnabled = true, worker?: SpendingWorkerOptions) {
  const cordisPlugin = createSpendingLedgerCordisPlugin({ worker });
  const build: MotePluginRegistration = {
    id: SPENDING_LEDGER_BUILD_ID,
    packageId: SPENDING_LEDGER_PLUGIN_ID,
    name: () => moteText('消费账本'),
    version: '1.0.0',
    defaultEnabled,
    pages: [SPENDING_LEDGER_PAGE],
    configurationSchema: spendingConfigurationFields,
    defaultConfiguration: SPENDING_DEFAULT_CONFIG,
    capabilities: [
      { id: 'insight.page', state: 'verified' },
      { id: 'agent.tools', state: 'verified' },
    ],
    sourceConnector: false,
    cordisPlugin,
  };
  return Object.freeze({
    id: SPENDING_LEDGER_PLUGIN_ID,
    build,
    routeFor: createSpendingLedgerRouteRegistration,
  });
}

/** Standalone factory preserving compatibility for direct unit tests while running
 * the exact same Cordis plugin and `fiber.dispose()` lifecycle locally. */
export function createSpendingLedgerPlugin(deps: SpendingLedgerPluginDeps) {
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
  const dataStore = new SpendingLedgerStore(harness.storage.scope(SPENDING_LEDGER_PLUGIN_ID), harness.context);
  const dbPath = resolveDiskSqlitePath(deps.store.db, deps.dbPath);
  const ownedWorker = !deps.worker && dbPath
    ? new BackgroundWorkerRunner({ name: 'spending-ledger-worker', maxWorkers: 1, idleTimeoutMs: 60_000 })
    : undefined;
  const workerOptions: SpendingWorkerOptions | undefined = (deps.worker ?? ownedWorker) && dbPath
    ? { dbPath, worker: deps.worker ?? ownedWorker, getExcludedSourceIds: deps.getExcludedSourceIds }
    : undefined;
  const closePlugin = () => Promise.resolve(harness.close()).finally(() => ownedWorker?.close());
  const cordisPlugin = createSpendingLedgerCordisPlugin({
    dataStore,
    analyzeDayModel: deps.analyzeDayModel,
    worker: workerOptions,
  });
  const routeRegistration = createSpendingLedgerRouteRegistration(harness.routes);
  const route: FeatureRoute = Object.freeze({
    id: routeRegistration.id,
    version: routeRegistration.version,
    active: () => harness.routes.isFeatureActive(SPENDING_LEDGER_PLUGIN_ID),
    mount: routeRegistration.mount,
  });

  const build: MotePluginRegistration = {
    id: SPENDING_LEDGER_BUILD_ID,
    packageId: SPENDING_LEDGER_PLUGIN_ID,
    name: () => moteText('消费账本'),
    version: '1.0.0',
    defaultEnabled: deps.defaultEnabled ?? true,
    pages: [SPENDING_LEDGER_PAGE],
    configurationSchema: spendingConfigurationFields,
    defaultConfiguration: SPENDING_DEFAULT_CONFIG,
    capabilities: [
      { id: 'insight.page', state: 'verified' },
      { id: 'agent.tools', state: 'verified' },
    ],
    sourceConnector: false,
    onConfigure: config => harness.setConfiguration(config),
    isActive: () => harness.isActive(),
    enable: () => harness.mount(cordisPlugin, SPENDING_DEFAULT_CONFIG),
    disable: () => harness.unmount(),
    close: closePlugin,
  };

  return Object.freeze({
    id: SPENDING_LEDGER_PLUGIN_ID,
    build,
    route,
    store: dataStore,
    close: closePlugin,
  });
}
