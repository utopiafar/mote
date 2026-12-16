import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { QueryInput } from '@mote/agent';
import type { QueryResult } from '@mote/shared';
import {
  CLIMATE_MAP_BUILD_ID,
  CLIMATE_MAP_PAGE_ID,
  CLIMATE_MAP_PLUGIN_ID,
  CLIMATE_MAP_ROUTE,
  CLIMATE_WEATHERS,
  type ClimateAnalyzeResponse,
  type ClimateDayRecord,
  type ClimateMonthResponse,
  type ClimateYearResponse,
} from '@mote/shared/climate-map';
import { StoreError, type EvidenceStore } from '../../evidence-store.js';
import type { FeatureRoute } from '../../features/index.js';
import { moteText, requestLocale } from '../../i18n.js';
import type { BundledPluginRegistration } from '../../plugin-center.js';
import { createQueryAgentClimateRunner, type ClimateModelRunner } from './analyzer.js';
import { isValidDateKey, localDateKey, monthDateKeys, normalizeTimeZone } from './date.js';
import { ClimateMapStore } from './store.js';

export interface ClimateMapPluginDeps {
  readonly store: Pick<EvidenceStore, 'db'>;
  readonly owner: (request: FastifyRequest) => void;
  readonly isModelConfigured: () => boolean;
  readonly queryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly analyzeDayModel?: ClimateModelRunner;
  readonly defaultEnabled?: boolean;
  readonly defaultTimeZone?: (explicit?: string) => string;
}

const monthQuerySchema = z.object({
  year: z.coerce.number().int().min(1970).max(2100),
  month: z.coerce.number().int().min(1).max(12),
  tz: z.string().max(80).optional(),
});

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

/** Self-contained Climate Map plugin. Disabling stops all HTTP routes and cancels
 * in-flight analysis immediately without touching core Mote tables or routes. */
export function createClimateMapPlugin(deps: ClimateMapPluginDeps) {
  const dataStore = new ClimateMapStore(deps.store.db, deps.defaultTimeZone);
  const runner: ClimateModelRunner | undefined =
    deps.analyzeDayModel ?? (deps.queryAgent ? createQueryAgentClimateRunner(deps.queryAgent) : undefined);

  // Activated explicitly by PluginCenter (startBuilds / enable) so a failed
  // startup activation never leaves routes exposed.
  let active = false;
  let activeRunController: AbortController | null = null;

  function abortInFlight(): void {
    if (activeRunController) {
      activeRunController.abort();
      activeRunController = null;
    }
  }

  const build: BundledPluginRegistration = {
    id: CLIMATE_MAP_BUILD_ID,
    packageId: CLIMATE_MAP_PLUGIN_ID,
    name: () => moteText('气候地图'),
    version: '1.0.0',
    defaultEnabled: deps.defaultEnabled ?? true,
    pages: [{ pageId: CLIMATE_MAP_PAGE_ID, route: `#/${CLIMATE_MAP_ROUTE}`, label: () => moteText('气候地图'), navLabel: () => moteText('心情'), icon: 'cloud-sun', group: 'insight', pinnable: true }],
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

  function parseDateParam(params: unknown): string {
    const raw = (params as { date?: unknown } | null)?.date;
    if (typeof raw !== 'string' || !isValidDateKey(raw)) {
      throw new StoreError('Invalid date format (expected YYYY-MM-DD)', 400);
    }
    return raw;
  }

  async function analyzeDates(
    dates: string[],
    timeZone: string,
    force: boolean,
  ): Promise<ClimateAnalyzeResponse> {
    if (!deps.isModelConfigured() || !runner) {
      throw new StoreError(moteText('模型未配置，可先手动记录。'), 409);
    }

    const locale = requestLocale.getStore() ?? 'zh-CN';
    abortInFlight();
    const controller = new AbortController();
    activeRunController = controller;

    const settings = dataStore.getSettings(timeZone);
    const analyzed: ClimateDayRecord[] = [];
    const skipped: string[] = [];
    const failed: Array<{ date: string; reason: string }> = [];

    try {
      for (const date of dates) {
        if (!active || controller.signal.aborted) break;
        const existing = dataStore.getStoredDay(date);
        if (!force && existing && existing.source === 'owner') {
          skipped.push(date);
          continue;
        }
        const ctx = dataStore.gatherDayContext(date, timeZone, settings.sources);
        if (ctx.promptLines.length === 0) {
          if (settings.honestBlank) {
            if (!existing) {
              analyzed.push(
                dataStore.saveInferredDay(date, {
                  weather: 'blank',
                  keyword: '',
                  energy: null,
                  pressure: null,
                  summary: '',
                  highlight: null,
                  activityMix: { create: 0, collab: 0, life: 0, chores: 0 },
                  activities: [],
                }, timeZone),
              );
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
            context: ctx,
            ownerNote: existing?.ownerNote || undefined,
            signal: controller.signal,
          });
          if (!active || controller.signal.aborted) break;
          analyzed.push(dataStore.saveInferredDay(date, result, timeZone));
        } catch (err) {
          if (controller.signal.aborted || !active) break;
          failed.push({ date, reason: err instanceof Error ? err.message : 'analysis_failed' });
        }
      }
    } finally {
      if (activeRunController === controller) activeRunController = null;
    }

    return { analyzed, skipped, failed };
  }

  const route: FeatureRoute = Object.freeze({
    id: CLIMATE_MAP_PLUGIN_ID,
    version: '1',
    active: () => active,
    mount(app: FastifyInstance) {
      app.get('/api/climate-map/month', async (request): Promise<ClimateMonthResponse> => {
        deps.owner(request);
        const query = monthQuerySchema.parse(request.query);
        const data = dataStore.getMonth(query.year, query.month, query.tz);
        return {
          year: query.year,
          month: query.month,
          timeZone: data.timeZone,
          today: data.today,
          modelConfigured: deps.isModelConfigured(),
          days: data.days,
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
      });

      app.get('/api/climate-map/year', async (request): Promise<ClimateYearResponse> => {
        deps.owner(request);
        const query = yearQuerySchema.parse(request.query);
        const data = dataStore.getYear(query.year, query.tz);
        return {
          year: query.year,
          timeZone: data.timeZone,
          today: data.today,
          modelConfigured: deps.isModelConfigured(),
          days: data.days,
          summary: {
            recordedDays: data.recordedDays,
            blankDays: data.blankDays,
            sunnyDays: data.sunnyDays,
            avgEnergy: data.avgEnergy,
            counts: data.counts,
          },
        };
      });

      app.get('/api/climate-map/day/:date', async (request): Promise<ClimateDayRecord> => {
        deps.owner(request);
        const date = parseDateParam(request.params);
        const query = dayQuerySchema.parse(request.query);
        return dataStore.getDay(date, query.tz);
      });

      app.put('/api/climate-map/day/:date', async (request): Promise<ClimateDayRecord> => {
        deps.owner(request);
        const date = parseDateParam(request.params);
        const body = dayPatchSchema.parse(request.body ?? {});
        return dataStore.upsertOwnerDay(date, body, body.timeZone);
      });

      app.post('/api/climate-map/day/:date/confirm', async (request): Promise<ClimateDayRecord> => {
        deps.owner(request);
        const date = parseDateParam(request.params);
        const query = dayQuerySchema.parse(request.query);
        return dataStore.confirmDay(date, query.tz);
      });

      app.post('/api/climate-map/analyze', async (request): Promise<ClimateAnalyzeResponse> => {
        deps.owner(request);
        const body = analyzeBodySchema.parse(request.body ?? {});
        const settings = dataStore.getSettings(body.timeZone);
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
      });

      app.get('/api/climate-map/settings', async (request) => {
        deps.owner(request);
        return dataStore.getSettings();
      });

      app.put('/api/climate-map/settings', async (request) => {
        deps.owner(request);
        const body = settingsPatchSchema.parse(request.body ?? {});
        const current = dataStore.getSettings();
        return dataStore.updateSettings({
          ...(body.honestBlank !== undefined ? { honestBlank: body.honestBlank } : {}),
          ...(body.timeZone !== undefined ? { timeZone: body.timeZone } : {}),
          ...(body.sources ? { sources: { ...current.sources, ...body.sources } } : {}),
        });
      });
    },
  });

  return Object.freeze({
    id: CLIMATE_MAP_PLUGIN_ID,
    build,
    route,
    store: dataStore,
    close: () => build.close?.(),
  });
}
