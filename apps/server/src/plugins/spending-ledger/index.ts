import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { QueryInput } from '@mote/agent';
import type { QueryResult } from '@mote/shared';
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
import { expandDateRangeRecent, isValidDateKey, localDateKey, normalizeTimeZone, shiftDateKey } from '../insight-dates.js';
import { createQueryAgentSpendingRunner, type SpendingModelRunner } from './analyzer.js';
import { SpendingLedgerStore } from './store.js';

export interface SpendingLedgerPluginDeps {
  readonly store: Pick<EvidenceStore, 'db'>;
  readonly facts: FactStreamReader;
  readonly owner: (request: FastifyRequest) => void;
  readonly isModelConfigured: () => boolean;
  readonly queryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly analyzeDayModel?: SpendingModelRunner;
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

/** Self-contained toggleable Spending Ledger plugin (mote.spending-ledger). */
export function createSpendingLedgerPlugin(deps: SpendingLedgerPluginDeps) {
  const dataStore = new SpendingLedgerStore(deps.store.db, deps.facts);
  const runner: SpendingModelRunner | undefined =
    deps.analyzeDayModel ?? (deps.queryAgent ? createQueryAgentSpendingRunner(deps.queryAgent) : undefined);

  let active = false;
  let activeRunController: AbortController | null = null;

  function abortInFlight(): void {
    if (activeRunController) {
      activeRunController.abort();
      activeRunController = null;
    }
  }

  const build: BundledPluginRegistration = {
    id: SPENDING_LEDGER_BUILD_ID,
    packageId: SPENDING_LEDGER_PLUGIN_ID,
    name: () => moteText('消费账本'),
    version: '1.0.0',
    defaultEnabled: deps.defaultEnabled ?? true,
    pages: [{ pageId: SPENDING_LEDGER_PAGE_ID, route: `#/${SPENDING_LEDGER_ROUTE}`, label: () => moteText('消费账本'), navLabel: () => moteText('账本'), icon: 'receipt', group: 'insight', pinnable: true }],
    isActive: () => active,
    enable() {
      dataStore.ensureSchema();
      active = true;
    },
    disable() {
      active = false;
      abortInFlight();
    },
    close() {
      active = false;
      abortInFlight();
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
        const dayFacts = dataStore.gatherDayFacts(date, timeZone);
        if (!dayFacts.length) {
          skippedDates.push(date);
          continue;
        }
        try {
          const drafts = await runner({ date, timeZone, locale, facts: dayFacts, signal: controller.signal });
          if (!active || controller.signal.aborted) break;
          entriesAdded += dataStore.saveInferredDay(date, timeZone, drafts);
          analyzedDates.push(date);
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
        const created = dataStore.createOwnerEntry(body);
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
