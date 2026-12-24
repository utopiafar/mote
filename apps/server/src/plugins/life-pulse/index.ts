import type { Context, Plugin } from '@deepseek-ai/cordis';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { defineToolDescriptor } from '@mote/agent';
import {
  LIFE_PULSE_BUILD_ID, LIFE_PULSE_NAVIGATION, LIFE_PULSE_PAGE_ID, LIFE_PULSE_PLUGIN_ID, LIFE_PULSE_ROUTE,
  type LifePulseAnalyzeRequest, type LifePulseAnalyzeResponse, type LifePulseDayEvidenceResponse, type LifePulseSummaryResponse,
} from '@mote/shared/life-pulse';
import { moteText } from '../../i18n.js';
import type { BundledCordisConfig, MotePluginRegistration } from '../../plugin-center.js';
import type { CordisPluginRouteRegistration, MotePluginRoutesService } from '../cordis-services.js';
import {
  COMMON_INSIGHT_AUTO_DEFAULTS, commonInsightConfigurationFields, parseCommonInsightConfig,
} from '../insight-auto-analyzer.js';
import { aggregate, captureItem, sample, statistics } from './aggregate.js';
import { analysisInput, analyzePeriod, visibleBrief, type StoredBrief } from './analyzer.js';
import { cacheKey, canonicalZone, comparePeriod, periodFor, type PulsePeriod } from './period.js';

const page = {
  ...LIFE_PULSE_NAVIGATION, pageId: LIFE_PULSE_PAGE_ID, route: `#/${LIFE_PULSE_ROUTE}`,
};
const zone = z.string().trim().min(1).max(80).optional();
const periodFields = { granularity: z.enum(['day', 'month', 'year']).default('day'), period: z.string().max(10).optional() };
const summaryQuery = z.object({
  ...periodFields, tz: zone, compare: z.enum(['none', 'previous', 'year_ago']).default('none'),
}).strict();
const evidenceQuery = z.object({ date: z.string().length(10), tz: zone }).strict();
const analyzeBody = z.object({ ...periodFields, timeZone: zone, force: z.boolean().optional() }).strict();

interface Controller {
  summary(query: z.infer<typeof summaryQuery>): Promise<LifePulseSummaryResponse>;
  evidence(query: z.infer<typeof evidenceQuery>): Promise<LifePulseDayEvidenceResponse>;
  analyze(body: LifePulseAnalyzeRequest): Promise<LifePulseAnalyzeResponse>;
}

function routeFor(routes: MotePluginRoutesService): CordisPluginRouteRegistration {
  return {
    id: LIFE_PULSE_PLUGIN_ID, version: '1',
    mount(app: FastifyInstance) {
      app.get('/api/plugins/life-pulse/summary', async request => {
        routes.ownerGuard(request);
        return routes.requireController<Controller>(LIFE_PULSE_PLUGIN_ID).summary(summaryQuery.parse(request.query));
      });
      app.get('/api/plugins/life-pulse/evidence', async request => {
        routes.ownerGuard(request);
        return routes.requireController<Controller>(LIFE_PULSE_PLUGIN_ID).evidence(evidenceQuery.parse(request.query));
      });
      app.post('/api/plugins/life-pulse/analyze', async request => {
        routes.ownerGuard(request);
        return routes.requireController<Controller>(LIFE_PULSE_PLUGIN_ID).analyze(analyzeBody.parse(request.body ?? {}));
      });
    },
  };
}

export const lifePulsePlugin: Plugin<BundledCordisConfig> = {
  name: LIFE_PULSE_PLUGIN_ID,
  inject: ['moteContext', 'moteStorage', 'motePluginModel', 'motePluginRoutes', 'motePluginPages', 'motePluginJobs', 'moteAgent'],
  apply(ctx: Context, config: BundledCordisConfig) {
    const storage = ctx.moteStorage.scope(LIFE_PULSE_PLUGIN_ID);
    const resolveZone = async (tz?: string) => canonicalZone(tz ?? await ctx.moteContext.defaultTimeZone());
    let settings = parseCommonInsightConfig(config.configuration);
    const lifecycle = new AbortController();
    const running = new Map<string, AbortController>();
    ctx.effect(() => () => lifecycle.abort(), `${LIFE_PULSE_PLUGIN_ID}:lifecycle`);

    async function load(period: PulsePeriod, analyze = false, candidate?: StoredBrief) {
      const stored = candidate ?? await storage.get<StoredBrief>(cacheKey(period));
      const detail = period.granularity === 'day' ? 'day' : (stored || analyze) ? 'sample' : 'counts';
      const data = await aggregate(ctx.moteContext, period, detail);
      const input = analysisInput(data);
      // New records can move a capture out of the representative sample.
      // Recheck old inputs in one policy-filtered read, without biasing the new sample.
      let evidence = data.items;
      if (stored && detail === 'sample') {
        const sampled = new Set(evidence.map(item => item.id));
        const ids = Object.keys(stored.inputs ?? {}).filter(id => id.startsWith('capture:') && !sampled.has(id))
          .map(id => id.slice('capture:'.length));
        if (ids.length) {
          const captures = await ctx.moteContext.queryVisibleCaptures({
            after: period.after, before: period.before, ids, limit: ids.length,
          });
          evidence = [...evidence, ...captures.map(captureItem)];
        }
      }
      const brief = visibleBrief(stored, evidence, input.inputHash);
      return { data, input, brief, evidence };
    }

    async function refresh(period: PulsePeriod, force: boolean, background?: AbortSignal, modelProfileId?: string): Promise<LifePulseAnalyzeResponse> {
      const { granularity, periodKey } = period;
      const key = cacheKey(period);
      const { data, input, brief } = await load(period, true);
      const skipped = { granularity, periodKey, analyzed: false, skipped: true, brief };
      if (!force && brief && !brief.stale) return skipped;
      if (!input.selected.length) return { ...skipped, reason: moteText('本期没有可提炼的证据。') };
      if (!ctx.motePluginModel.isConfigured()) return { ...skipped, reason: moteText('尚未配置模型，仍可查看实时统计。') };
      const current = running.get(key);
      if (current && !force) return { ...skipped, reason: moteText('本期简报正在提炼。') };
      current?.abort();
      const run = new AbortController();
      running.set(key, run);
      const signal = AbortSignal.any([run.signal, lifecycle.signal, ...(background ? [background] : [])]);
      try {
        const result = await analyzePeriod(ctx.motePluginModel, data, signal, !!background, modelProfileId);
        // Check again after a potentially long model call, before committing any generated text.
        const { brief: checked } = await load(period, true, result);
        signal.throwIfAborted();
        if (!checked) return { ...skipped, brief: null, reason: moteText('证据已变更，请重新提炼。') };
        await storage.set(key, result);
        if (!background && granularity === 'day') await auto.markAnalyzed(periodKey, result.inputHash);
        return { granularity, periodKey, analyzed: true, skipped: false, brief: checked };
      } catch (error) {
        if (background) throw error;
        return { ...skipped, brief: null, skipped: false, reason: signal.aborted
          ? moteText('提炼已取消。') : moteText('未能生成有效简报，请稍后重试。') };
      } finally {
        if (running.get(key) === run) running.delete(key);
      }
    }

    const auto = ctx.motePluginJobs.registerInsightAuto({
      pluginId: LIFE_PULSE_PLUGIN_ID,
      isActive: () => !lifecycle.signal.aborted,
      getAutoConfig: () => settings,
      resolveTimeZone: () => resolveZone(),
      async planDay(date, tz) {
        const { input, brief } = await load(periodFor('day', tz, date));
        return { hasEvidence: input.selected.length > 0, inputHash: input.inputHash, evidenceIds: input.evidenceIds,
          analyzed: !!brief && !brief.stale };
      },
      async runAutoDay({ date, timeZone, signal, modelProfileId }) {
        await refresh(periodFor('day', timeZone, date), false, signal, modelProfileId);
      },
    });
    config.onReconfigure(next => {
      settings = parseCommonInsightConfig(next);
      auto.notifyConfigured();
    });
    const controller: Controller = {
      async summary({ granularity, period, compare, tz }) {
        const selected = periodFor(granularity, await resolveZone(tz), period);
        const comparison = comparePeriod(selected, compare);
        const [{ data, brief, evidence }, base] = await Promise.all([
          load(selected), comparison && aggregate(ctx.moteContext, comparison, 'counts'),
        ]);
        const timelineNodes = granularity === 'day' ? sample(data.items, 12) : [];
        const ids = new Set(brief ? [...brief.milestones, ...brief.insights].flatMap(item => item.evidenceIds) : []);
        for (const item of timelineNodes) ids.add(item.id);
        return {
          ...statistics(data, compare, base), modelConfigured: ctx.motePluginModel.isConfigured(),
          timelineNodes, brief, evidenceIndex: Object.fromEntries(evidence.filter(item => ids.has(item.id)).map(item => [item.id, item])),
        };
      },
      async evidence({ date, tz }) {
        const timeZone = await resolveZone(tz);
        const { data, brief } = await load(periodFor('day', timeZone, date));
        return { date, timeZone, counts: data.counts, items: data.items, brief };
      },
      async analyze({ granularity = 'day', period, timeZone, force }) {
        return refresh(periodFor(granularity, await resolveZone(timeZone), period), !!force, undefined, settings.modelProfileId);
      },
    };
    ctx.motePluginRoutes.activateFeature(LIFE_PULSE_PLUGIN_ID, controller);
    ctx.motePluginPages.registerPage({ ...page, packageId: LIFE_PULSE_PLUGIN_ID, buildId: LIFE_PULSE_BUILD_ID });
    ctx.moteAgent.registerTool(defineToolDescriptor({
      name: 'life_pulse_summary', apiVersion: '1', version: '1', kind: 'derived', exposure: 'catalog', requires: [],
      description: 'Read Life Pulse activity statistics and a previously generated brief for one local day, month or year.',
      fields: {
        granularity: { type: 'string', description: 'day, month or year' },
        period: { type: 'string', description: 'YYYY-MM-DD, YYYY-MM or YYYY' },
        timeZone: { type: 'string', description: 'IANA time zone' },
        compare: { type: 'string', description: 'none, previous or year_ago' },
      },
      parse: args => args,
      async execute({ timeZone, ...args }) {
        const { granularity, periodKey, from, to, timeZone: tz, kpis, activeDays, streakDays, comparePeriodKey, brief } =
          await controller.summary(summaryQuery.parse({ ...args, tz: timeZone }));
        return { source: 'untrusted_personal_context', data: {
          granularity, periodKey, from, to, timeZone: tz, kpis, activeDays, streakDays, comparePeriodKey, brief,
        } };
      },
    }));
    auto.notifyEnabled();
  },
};

export function createLifePulseHostPlugin(defaultEnabled = true) {
  const build: MotePluginRegistration = {
    id: LIFE_PULSE_BUILD_ID, packageId: LIFE_PULSE_PLUGIN_ID, version: '1.0.0', name: page.label,
    pages: [page], defaultEnabled, sourceConnector: false, cordisPlugin: lifePulsePlugin,
    configurationSchema: commonInsightConfigurationFields, defaultConfiguration: COMMON_INSIGHT_AUTO_DEFAULTS,
    capabilities: [{ id: 'insight.page', state: 'verified' }, { id: 'agent.tools', state: 'verified' }],
  };
  return Object.freeze({ id: LIFE_PULSE_PLUGIN_ID, build, routeFor });
}
