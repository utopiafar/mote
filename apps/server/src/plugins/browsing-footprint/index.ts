import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { QueryInput } from '@mote/agent';
import type { QueryResult } from '@mote/shared';
import {
  BROWSING_FOOTPRINT_BUILD_ID,
  BROWSING_FOOTPRINT_PAGE_ID,
  BROWSING_FOOTPRINT_PLUGIN_ID,
  BROWSING_FOOTPRINT_ROUTE,
  BROWSING_ITEM_KINDS,
  type BrowsingAnalyzeResponse,
  type BrowsingFootprintSummaryResponse,
} from '@mote/shared/browsing-footprint';
import { StoreError, type EvidenceStore } from '../../evidence-store.js';
import type { FactStreamReader } from '../../fact-stream.js';
import type { FeatureRoute } from '../../features/index.js';
import { moteText, requestLocale } from '../../i18n.js';
import type { BundledPluginRegistration } from '../../plugin-center.js';
import { expandDateRangeRecent, isValidDateKey, localDateKey, normalizeTimeZone, shiftDateKey } from '../insight-dates.js';
import {
  createQueryAgentBrowsingRunner,
  inferBrowsingHeuristic,
  type BrowsingModelRunner,
} from './analyzer.js';
import { BrowsingFootprintStore } from './store.js';

export interface BrowsingFootprintPluginDeps {
  readonly store: Pick<EvidenceStore, 'db'>;
  readonly facts: FactStreamReader;
  readonly owner: (request: FastifyRequest) => void;
  readonly isModelConfigured: () => boolean;
  readonly queryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly analyzeDayModel?: BrowsingModelRunner;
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

/** Self-contained toggleable Browsing Footprint plugin (mote.browsing-footprint). */
export function createBrowsingFootprintPlugin(deps: BrowsingFootprintPluginDeps) {
  const dataStore = new BrowsingFootprintStore(deps.store.db, deps.facts);
  const runner: BrowsingModelRunner | undefined =
    deps.analyzeDayModel ?? (deps.queryAgent ? createQueryAgentBrowsingRunner(deps.queryAgent) : undefined);

  let active = false;
  let activeRunController: AbortController | null = null;

  function abortInFlight(): void {
    if (activeRunController) {
      activeRunController.abort();
      activeRunController = null;
    }
  }

  const build: BundledPluginRegistration = {
    id: BROWSING_FOOTPRINT_BUILD_ID,
    packageId: BROWSING_FOOTPRINT_PLUGIN_ID,
    name: () => moteText('浏览足迹'),
    version: '1.0.0',
    defaultEnabled: deps.defaultEnabled ?? true,
    pages: [{ pageId: BROWSING_FOOTPRINT_PAGE_ID, route: `#/${BROWSING_FOOTPRINT_ROUTE}`, label: () => moteText('浏览足迹'), navLabel: () => moteText('足迹'), icon: 'footprints', group: 'insight', pinnable: true }],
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
    const from = rawFrom ?? shiftDateKey(to, -6);
    if (!isValidDateKey(from) || !isValidDateKey(to) || from > to) {
      throw new StoreError('Invalid date range (expected YYYY-MM-DD)', 400);
    }
    return { from, to, tz, today };
  }

  async function analyzeDates(dates: string[], timeZone: string, force: boolean): Promise<BrowsingAnalyzeResponse> {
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
        const existing = dataStore.getDigest(date);
        if (!force && existing?.analyzedAt) {
          skippedDates.push(date);
          continue;
        }
        const dayFacts = dataStore.gatherDayFacts(date, timeZone);
        if (!dayFacts.length) {
          skippedDates.push(date);
          continue;
        }
        try {
          const output = deps.isModelConfigured() && runner
            ? await runner({ date, timeZone, locale, facts: dayFacts, signal: controller.signal })
            : inferBrowsingHeuristic(dayFacts);
          if (!active || controller.signal.aborted) break;
          const saved = dataStore.replaceDayAnalysis(date, timeZone, output.items, output.digest);
          itemsSaved += saved.length;
          analyzedDates.push(date);
        } catch (error) {
          if (controller.signal.aborted || !active) break;
          failed.push({ date, reason: error instanceof Error ? error.message : 'analysis_failed' });
        }
      }
    } finally {
      if (activeRunController === controller) activeRunController = null;
    }

    return { analyzedDates, skippedDates, failed, itemsSaved };
  }

  const route: FeatureRoute = Object.freeze({
    id: BROWSING_FOOTPRINT_PLUGIN_ID,
    version: '1',
    active: () => active,
    mount(app: FastifyInstance) {
      app.get('/api/plugins/browsing-footprint/summary', async (request): Promise<BrowsingFootprintSummaryResponse> => {
        deps.owner(request);
        const query = rangeQuerySchema.parse(request.query);
        const { from, to, tz } = resolveRange(query.from, query.to, query.tz);
        const summary = dataStore.getSummary(from, to, tz);
        return {
          ...summary,
          modelConfigured: deps.isModelConfigured(),
        };
      });

      app.get('/api/plugins/browsing-footprint/items', async request => {
        deps.owner(request);
        const query = rangeQuerySchema.parse(request.query);
        const { from, to } = resolveRange(query.from, query.to, query.tz);
        return { items: dataStore.listItems({ from, to, appId: query.appId, kind: query.kind, limit: query.limit }) };
      });

      app.post('/api/plugins/browsing-footprint/analyze', async (request): Promise<BrowsingAnalyzeResponse> => {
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

      app.delete('/api/plugins/browsing-footprint/items/:id', async request => {
        deps.owner(request);
        const id = String((request.params as { id?: string }).id ?? '');
        if (!id || !dataStore.deleteItem(id)) {
          throw new StoreError('Browsing footprint item not found', 404);
        }
        return { deleted: true, id };
      });
    },
  });

  return Object.freeze({
    id: BROWSING_FOOTPRINT_PLUGIN_ID,
    build,
    route,
    store: dataStore,
    close: () => build.close?.(),
  });
}
