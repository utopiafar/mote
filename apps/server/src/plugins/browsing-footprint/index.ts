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

function browsingConfigurationFields(): PluginConfigurationField[] {
  return [
    ...commonInsightConfigurationFields(),
    { id: 'includeMedia', label: moteText('包含音视频播放足迹'), type: 'boolean' },
    { id: 'retentionDays', label: moteText('历史保留天数'), type: 'number', min: 7, max: 3650, step: 1, description: moteText('超出保留天数的自动整理足迹将在后续整理时清理。') },
    { id: 'excludedApps', label: moteText('忽略应用或域名'), type: 'text', description: moteText('以英文逗号分隔要跳过的 appId、应用名或域名关键词。') },
  ];
}

/** Self-contained toggleable Browsing Footprint plugin (mote.browsing-footprint). */
export function createBrowsingFootprintPlugin(deps: BrowsingFootprintPluginDeps) {
  const dataStore = new BrowsingFootprintStore(deps.store.db, deps.facts);
  const runner: BrowsingModelRunner | undefined =
    deps.analyzeDayModel ?? (deps.queryAgent ? createQueryAgentBrowsingRunner(deps.queryAgent) : undefined);
  const autoRunner: BrowsingModelRunner | undefined =
    deps.analyzeDayModel ?? (deps.autoQueryAgent ? createQueryAgentBrowsingRunner(deps.autoQueryAgent) : runner);

  let active = false;
  let activeRunController: AbortController | null = null;
  let autoConfig: CommonInsightAutoConfig = parseCommonInsightConfig(BROWSING_DEFAULT_CONFIG);
  let includeMedia = true;
  let retentionDays = 365;
  let excludedApps: string[] = [];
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
      execute: args => {
        const tz = resolveTz(typeof args.timeZone === 'string' ? args.timeZone : undefined);
        const today = localDateKey(new Date(), tz);
        const to = typeof args.to === 'string' && isValidDateKey(args.to) ? args.to : today;
        const from = typeof args.from === 'string' && isValidDateKey(args.from) ? args.from : shiftDateKey(to, -6);
        const start = from <= to ? from : to;
        const end = from <= to ? to : from;
        const summary = dataStore.getSummary(start, end, tz);
        const kind = typeof args.kind === 'string' && (BROWSING_ITEM_KINDS as readonly string[]).includes(args.kind)
          ? (args.kind as BrowsingItemKind)
          : undefined;
        const limit = typeof args.limit === 'number' && Number.isFinite(args.limit) ? Math.max(1, Math.min(100, Math.trunc(args.limit))) : 40;
        const items = dataStore.listItems({ from: start, to: end, kind, limit });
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
            })),
          },
        };
      },
    });
  }

  function applyConfiguration(config: Readonly<Record<string, string | number | boolean>>): void {
    autoConfig = parseCommonInsightConfig(config);
    includeMedia = typeof config.includeMedia === 'boolean' ? config.includeMedia : true;
    retentionDays = typeof config.retentionDays === 'number' && Number.isFinite(config.retentionDays)
      ? Math.max(7, Math.min(3650, Math.trunc(config.retentionDays)))
      : 365;
    excludedApps = typeof config.excludedApps === 'string'
      ? config.excludedApps.split(',').map(part => part.trim()).filter(Boolean)
      : [];
    autoReg?.notifyConfigured();
  }

  if (deps.autoAnalyzer) {
    autoReg = deps.autoAnalyzer.register({
      pluginId: BROWSING_FOOTPRINT_PLUGIN_ID,
      isActive: () => active,
      getAutoConfig: () => autoConfig,
      resolveTimeZone: () => resolveTz(),
      planDay: (date, timeZone) => {
        const dayFacts = dataStore.gatherDayFacts(date, timeZone, { includeMedia, excludedApps });
        return {
          hasEvidence: dayFacts.length > 0,
          evidenceIds: dayFacts.map(f => f.id),
          inputHash: hashInsightInputs([includeMedia, excludedApps, dayFacts.map(f => [f.id, f.capturedAt, f.url ?? '', f.text.slice(0, 120)])]),
        };
      },
      runAutoDay: async ({ date, timeZone, modelProfileId, evidenceIds, signal }) => {
        if (!autoRunner || !active) return;
        const dayFacts = dataStore.gatherDayFacts(date, timeZone, { includeMedia, excludedApps });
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
        dataStore.replaceDayAnalysis(date, timeZone, output.items, output.digest);
        const cutoff = shiftDateKey(localDateKey(new Date(), timeZone), -retentionDays);
        dataStore.pruneOlderThan(cutoff);
      },
    });
  }

  const build: BundledPluginRegistration = {
    id: BROWSING_FOOTPRINT_BUILD_ID,
    packageId: BROWSING_FOOTPRINT_PLUGIN_ID,
    name: () => moteText('浏览足迹'),
    version: '1.0.0',
    defaultEnabled: deps.defaultEnabled ?? true,
    pages: [{ pageId: BROWSING_FOOTPRINT_PAGE_ID, route: `#/${BROWSING_FOOTPRINT_ROUTE}`, label: () => moteText('浏览足迹'), navLabel: () => moteText('足迹'), icon: 'footprints', group: 'insight', pinnable: true }],
    configurationSchema: browsingConfigurationFields,
    defaultConfiguration: BROWSING_DEFAULT_CONFIG,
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
        const dayFacts = dataStore.gatherDayFacts(date, timeZone, { includeMedia, excludedApps });
        if (!dayFacts.length) {
          skippedDates.push(date);
          continue;
        }
        try {
          const output = deps.isModelConfigured() && runner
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
          const saved = dataStore.replaceDayAnalysis(date, timeZone, output.items, output.digest);
          itemsSaved += saved.length;
          analyzedDates.push(date);
          autoReg?.markAnalyzed(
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
