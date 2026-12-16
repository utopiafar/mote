import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { defineToolDescriptor, type QueryInput, type ToolDescriptor } from '@mote/agent';
import type { PluginConfigurationField, QueryResult } from '@mote/shared';
import {
  SPENDING_CATEGORIES,
  SPENDING_ENTRY_STATUSES,
  SPENDING_LEDGER_BUILD_ID,
  SPENDING_LEDGER_PAGE_ID,
  SPENDING_LEDGER_PLUGIN_ID,
  SPENDING_LEDGER_ROUTE,
  type SpendingAnalyzeResponse,
  type SpendingLedgerSummaryResponse,
} from '@mote/shared/spending-ledger';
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
import { createQueryAgentSpendingRunner, type SpendingModelRunner } from './analyzer.js';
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

/** Self-contained toggleable Spending Ledger plugin (mote.spending-ledger). */
export function createSpendingLedgerPlugin(deps: SpendingLedgerPluginDeps) {
  const dataStore = new SpendingLedgerStore(deps.store.db, deps.facts);
  const runner: SpendingModelRunner | undefined =
    deps.analyzeDayModel ?? (deps.queryAgent ? createQueryAgentSpendingRunner(deps.queryAgent) : undefined);
  const autoRunner: SpendingModelRunner | undefined =
    deps.analyzeDayModel ?? (deps.autoQueryAgent ? createQueryAgentSpendingRunner(deps.autoQueryAgent) : runner);

  let active = false;
  let activeRunController: AbortController | null = null;
  let autoConfig: CommonInsightAutoConfig = parseCommonInsightConfig(SPENDING_DEFAULT_CONFIG);
  let defaultCurrency = 'CNY';
  let minAmount = 0;
  let undatedImportPolicy: 'annotated' | 'exclude' = 'annotated';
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
      execute: args => {
        const tz = resolveTz(typeof args.timeZone === 'string' ? args.timeZone : undefined);
        const today = localDateKey(new Date(), tz);
        const to = typeof args.to === 'string' && isValidDateKey(args.to) ? args.to : today;
        const from = typeof args.from === 'string' && isValidDateKey(args.from) ? args.from : shiftDateKey(to, -29);
        const summary = dataStore.getSummary(from <= to ? from : to, from <= to ? to : from, tz);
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
    });
  }

  function applyConfiguration(config: Readonly<Record<string, string | number | boolean>>): void {
    autoConfig = parseCommonInsightConfig(config);
    defaultCurrency = typeof config.defaultCurrency === 'string' && config.defaultCurrency.trim() ? config.defaultCurrency.trim().toUpperCase() : 'CNY';
    minAmount = typeof config.minAmount === 'number' && Number.isFinite(config.minAmount) && config.minAmount > 0 ? config.minAmount : 0;
    undatedImportPolicy = config.undatedImportPolicy === 'exclude' ? 'exclude' : 'annotated';
    autoReg?.notifyConfigured();
  }

  if (deps.autoAnalyzer) {
    autoReg = deps.autoAnalyzer.register({
      pluginId: SPENDING_LEDGER_PLUGIN_ID,
      isActive: () => active,
      getAutoConfig: () => autoConfig,
      resolveTimeZone: () => resolveTz(),
      planDay: (date, timeZone) => {
        const dayFacts = dataStore.gatherDayFacts(date, timeZone, { undatedImportPolicy });
        return {
          hasEvidence: dayFacts.length > 0,
          evidenceIds: dayFacts.map(f => f.id),
          inputHash: hashInsightInputs([undatedImportPolicy, minAmount, dayFacts.map(f => [f.id, f.occurredAt, f.text.slice(0, 160)])]),
        };
      },
      runAutoDay: async ({ date, timeZone, modelProfileId, evidenceIds, signal }) => {
        if (!autoRunner || !active) return;
        const dayFacts = dataStore.gatherDayFacts(date, timeZone, { undatedImportPolicy });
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
        dataStore.saveInferredDay(date, timeZone, drafts, { minAmount });
      },
    });
  }

  const build: BundledPluginRegistration = {
    id: SPENDING_LEDGER_BUILD_ID,
    packageId: SPENDING_LEDGER_PLUGIN_ID,
    name: () => moteText('消费账本'),
    version: '1.0.0',
    defaultEnabled: deps.defaultEnabled ?? true,
    pages: [{ pageId: SPENDING_LEDGER_PAGE_ID, route: `#/${SPENDING_LEDGER_ROUTE}`, label: () => moteText('消费账本'), navLabel: () => moteText('账本'), icon: 'receipt', group: 'insight', pinnable: true }],
    configurationSchema: spendingConfigurationFields,
    defaultConfiguration: SPENDING_DEFAULT_CONFIG,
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
    const from = rawFrom ?? shiftDateKey(to, -29);
    if (!isValidDateKey(from) || !isValidDateKey(to) || from > to) {
      throw new StoreError('Invalid date range (expected YYYY-MM-DD)', 400);
    }
    return { from, to, tz, today };
  }

  async function analyzeDates(dates: string[], timeZone: string, force: boolean): Promise<SpendingAnalyzeResponse> {
    if (!deps.isModelConfigured() || !runner) {
      throw new StoreError(moteText('模型未配置，可先手动记账。'), 409);
    }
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
        if (!force && dataStore.isDateAnalyzed(date)) {
          skippedDates.push(date);
          continue;
        }
        const dayFacts = dataStore.gatherDayFacts(date, timeZone, { undatedImportPolicy });
        if (!dayFacts.length) {
          skippedDates.push(date);
          continue;
        }
        try {
          const drafts = await runner({
            date,
            timeZone,
            locale,
            facts: dayFacts,
            executionLane: 'interactive',
            modelProfileId: autoConfig.modelProfileId,
            signal: controller.signal,
          });
          if (!active || controller.signal.aborted) break;
          entriesAdded += dataStore.saveInferredDay(date, timeZone, drafts, { minAmount });
          analyzedDates.push(date);
          autoReg?.markAnalyzed(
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
  }

  const route: FeatureRoute = Object.freeze({
    id: SPENDING_LEDGER_PLUGIN_ID,
    version: '1',
    active: () => active,
    mount(app: FastifyInstance) {
      app.get('/api/plugins/spending-ledger/summary', async (request): Promise<SpendingLedgerSummaryResponse> => {
        deps.owner(request);
        const query = rangeQuerySchema.parse(request.query);
        const { from, to, tz } = resolveRange(query.from, query.to, query.tz);
        const summary = dataStore.getSummary(from, to, tz);
        return {
          ...summary,
          modelConfigured: deps.isModelConfigured(),
        };
      });

      app.post('/api/plugins/spending-ledger/analyze', async (request): Promise<SpendingAnalyzeResponse> => {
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

      app.post('/api/plugins/spending-ledger/entries', async (request, reply) => {
        deps.owner(request);
        const body = createEntrySchema.parse(request.body ?? {});
        const created = dataStore.createOwnerEntry({ ...body, currency: body.currency ?? defaultCurrency });
        return reply.code(201).send(created);
      });

      app.patch('/api/plugins/spending-ledger/entries/:id', async request => {
        deps.owner(request);
        const id = String((request.params as { id?: string }).id ?? '');
        const body = patchEntrySchema.parse(request.body ?? {});
        const updated = dataStore.patchEntry(id, body);
        if (!updated) throw new StoreError('Spending entry not found', 404);
        return updated;
      });

      app.delete('/api/plugins/spending-ledger/entries/:id', async request => {
        deps.owner(request);
        const id = String((request.params as { id?: string }).id ?? '');
        if (!id || !dataStore.deleteEntry(id)) {
          throw new StoreError('Spending entry not found', 404);
        }
        return { deleted: true, id };
      });
    },
  });

  return Object.freeze({
    id: SPENDING_LEDGER_PLUGIN_ID,
    build,
    route,
    store: dataStore,
    close: () => build.close?.(),
  });
}
