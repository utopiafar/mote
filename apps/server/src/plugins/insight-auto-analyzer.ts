import { scheduler } from '../scheduler.js';
import { createHash } from 'node:crypto';
import type { PgDatabase } from '../pg-database.js';
import { lockEvidence } from '../pg-evidence.js';
import { ProviderFailure, type PluginConfigurationField } from '@mote/shared';
import { BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS } from '../background-model-authorization.js';
import { yieldTurn } from '../event-loop-yield.js';
import { ExecutionEngine, ExecutionFailure } from '../execution-engine.js';
import { EXECUTION_POLICIES } from '../execution-policy.js';
import { readBackgroundModelAuthorized } from '../fact-stream.js';
import { moteText } from '../i18n.js';
import { localDateKey, normalizeTimeZone, shiftDateKey } from './insight-dates.js';
import type { DayContextSnapshot } from './climate-map/store.js';

export const DEFAULT_INSIGHT_BACKFILL_DAYS = 30;
export const DEFAULT_INSIGHT_INTERVAL_HOURS = 24;

export interface CommonInsightAutoConfig {
  readonly autoAnalyze: boolean;
  readonly autoAnalyzeIntervalHours: number;
  readonly backfillDays: number;
  readonly modelProfileId?: string;
}

export const COMMON_INSIGHT_AUTO_DEFAULTS: Readonly<Record<string, string | number | boolean>> = Object.freeze({
  autoAnalyze: true,
  autoAnalyzeIntervalHours: String(DEFAULT_INSIGHT_INTERVAL_HOURS),
  backfillDays: DEFAULT_INSIGHT_BACKFILL_DAYS,
});

export function commonInsightConfigurationFields(): PluginConfigurationField[] {
  return [
    {
      id: 'autoAnalyze',
      label: moteText('自动后台分析'),
      type: 'boolean',
      description: moteText('开启后按周期在后台分析近期资料；仍受全局后台模型处理开关控制。'),
    },
    {
      id: 'autoAnalyzeIntervalHours',
      label: moteText('自动分析周期'),
      type: 'select',
      options: [
        { value: '6', label: moteText('每 6 小时') },
        { value: '12', label: moteText('每 12 小时') },
        { value: '24', label: moteText('每天（24 小时）') },
        { value: '48', label: moteText('每 2 天（48 小时）') },
      ],
    },
    {
      id: 'backfillDays',
      label: moteText('首次/回溯分析天数'),
      type: 'number',
      min: 1,
      max: 365,
      step: 1,
      description: moteText('默认回溯最近 30 天内有资料但尚未分析的日期。'),
    },
    {
      id: 'modelProfileId',
      label: moteText('分析模型配置'),
      type: 'model-profile',
      description: moteText('留空则跟随系统默认分析模型。'),
    },
  ];
}

export function parseCommonInsightConfig(
  raw: Readonly<Record<string, string | number | boolean>> | undefined,
): CommonInsightAutoConfig {
  const autoAnalyze = typeof raw?.autoAnalyze === 'boolean' ? raw.autoAnalyze : true;
  const intervalRaw = Number(raw?.autoAnalyzeIntervalHours ?? DEFAULT_INSIGHT_INTERVAL_HOURS);
  const autoAnalyzeIntervalHours = [6, 12, 24, 48].includes(intervalRaw) ? intervalRaw : DEFAULT_INSIGHT_INTERVAL_HOURS;
  const backfillRaw = Number(raw?.backfillDays ?? DEFAULT_INSIGHT_BACKFILL_DAYS);
  const backfillDays = Number.isFinite(backfillRaw) ? Math.max(1, Math.min(365, Math.trunc(backfillRaw))) : DEFAULT_INSIGHT_BACKFILL_DAYS;
  const profileRaw = typeof raw?.modelProfileId === 'string' ? raw.modelProfileId.trim() : '';
  return {
    autoAnalyze,
    autoAnalyzeIntervalHours,
    backfillDays,
    ...(profileRaw ? { modelProfileId: profileRaw } : {}),
  };
}

export function hashInsightInputs(parts: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export interface InsightAutoDayPlan {
  readonly hasEvidence: boolean;
  readonly inputHash: string;
  readonly evidenceIds: readonly string[];
  readonly ownerLocked?: boolean;
  readonly analyzed?: boolean;
  readonly dayContext?: DayContextSnapshot;
  readonly planData?: unknown;
}

export interface InsightAutoBatchPlan extends InsightAutoDayPlan {
  readonly date: string;
  readonly alreadyAnalyzed?: boolean;
  readonly skippedState?: InsightAutoDateState;
}

export interface InsightAutoTarget {
  readonly pluginId: string;
  readonly isActive: () => boolean;
  readonly getAutoConfig: () => CommonInsightAutoConfig;
  readonly resolveTimeZone: () => Promise<string> | string;
  readonly planDay: (date: string, timeZone: string) => Promise<InsightAutoDayPlan> | InsightAutoDayPlan;
  readonly planBatch?: (
    dates: readonly string[],
    timeZone: string,
    context: { readonly onlyUnscanned: boolean; readonly maxAutomaticRetries: number },
  ) => Promise<readonly InsightAutoBatchPlan[] | undefined>;
  readonly runAutoDay: (input: {
    date: string;
    timeZone: string;
    modelProfileId?: string;
    evidenceIds: readonly string[];
    dayContext?: DayContextSnapshot;
    planData?: unknown;
    signal: AbortSignal;
  }) => Promise<void>;
}

export interface InsightAutoRegistration {
  notifyConfigured(): void;
  notifyEnabled(): void;
  notifyDisabled(): void;
  markAnalyzed(date: string, inputHash: string): void | Promise<void>;
  dispose(): void;
}

export interface InsightAutoAnalyzerOptions {
  readonly db: PgDatabase;
  readonly executor: ExecutionEngine;
  readonly isModelConfigured: () => boolean;
  readonly isBackgroundAuthorized?: () => boolean | Promise<boolean>;
  readonly enabled?: boolean;
  readonly now?: () => number;
  readonly tickIntervalMs?: number;
  readonly startupDelayMs?: number;
  readonly dirtyDebounceMs?: number;
  readonly retryBackoffMs?: number;
}

export type InsightAutoDateState = 'pending' | 'failed';

export interface InsightAutoEnsureResult {
  queuedDates: string[];
  pendingDates: string[];
  alreadyAnalyzed: number;
  modelAuthorized: boolean;
}

const INSIGHT_AUTO_JOB_KIND = 'plugin.insight.analyze';
const MAX_ENQUEUE_PER_SCAN = 31;
const MAX_AUTOMATIC_RETRIES = 3;
const DEFAULT_DIRTY_DEBOUNCE_MS = 2 * 60_000;
const DEFAULT_RETRY_BACKOFF_MS = 60_000;

/** Shared ExecutionEngine-backed background auto-analyzer for insight plugins.
 * Runs strictly on the background lane with input-fingerprint dedup so
 * unchanged days never re-run and manual/background authorization stay cleanly separated. */
export class InsightAutoAnalyzer {
  private readonly db: PgDatabase;
  private readonly executor: ExecutionEngine;
  private readonly isModelConfigured: () => boolean;
  private readonly isBackgroundAuthorized: () => boolean | Promise<boolean>;
  private readonly enabled: boolean;
  private readonly now: () => number;
  private readonly targets = new Map<string, InsightAutoTarget>();
  private readonly disposeHandler: () => Promise<void>;
  private readonly dirtyDebounceMs: number;
  private readonly retryBackoffMs: number;
  private readonly dirtyDates = new Map<string, Set<string>>();
  private readonly dirtyTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private closed = false;
  private timer: (() => void) | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: InsightAutoAnalyzerOptions) {
    this.db = options.db;
    this.executor = options.executor;
    this.isModelConfigured = options.isModelConfigured;
    this.isBackgroundAuthorized = options.isBackgroundAuthorized ?? (() => readBackgroundModelAuthorized(this.db));
    this.enabled = options.enabled ?? true;
    this.now = options.now ?? (() => Date.now());
    this.dirtyDebounceMs = Math.max(0, options.dirtyDebounceMs ?? DEFAULT_DIRTY_DEBOUNCE_MS);
    this.retryBackoffMs = Math.max(1, options.retryBackoffMs ?? DEFAULT_RETRY_BACKOFF_MS);
    this.disposeHandler = this.executor.register({
      kind: INSIGHT_AUTO_JOB_KIND,
      pool: 'plugin-insights',
      concurrency: () => 1,
      policy: EXECUTION_POLICIES.modelCall,
      admit: async () => {
        if (this.closed) return new ExecutionFailure('waiting', 'insight_auto_closing', 1000);
        if (!await this.isBackgroundAuthorized()) {
          return new ExecutionFailure('waiting', 'background_model_authorization_required', BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS);
        }
        return undefined;
      },
      validate: step => {
        const pluginId = String(step.input.pluginId ?? '');
        const target = this.targets.get(pluginId);
        return Boolean(target && target.isActive() && target.getAutoConfig().autoAnalyze);
      },
      execute: async (step, signal) => {
        const pluginId = String(step.input.pluginId ?? '');
        const date = String(step.input.date ?? '');
        const timeZone = normalizeTimeZone(String(step.input.timeZone ?? 'UTC'));
        const target = this.targets.get(pluginId);
        if (!target || !target.isActive()) return { skipped: true, reason: 'plugin_inactive' };
        const cfg = target.getAutoConfig();
        if (!cfg.autoAnalyze) return { skipped: true, reason: 'auto_disabled' };
        if (!this.isModelConfigured()) return { skipped: true, reason: 'model_unconfigured' };
        if (!await this.isBackgroundAuthorized()) {
          throw new ExecutionFailure('waiting', 'background_model_authorization_required', BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS);
        }
        const plan = await target.planDay(date, timeZone);
        if (!plan.hasEvidence || plan.ownerLocked) return { skipped: true, reason: 'no_work' };
        if (await this.isHashAnalyzed(pluginId, date, plan.inputHash)) return { skipped: true, reason: 'unchanged' };
        try {
          if (this.targets.get(pluginId) !== target || !target.isActive() || !target.getAutoConfig().autoAnalyze)
            return { skipped: true, reason: 'plugin_inactive' };
          if (!await this.isBackgroundAuthorized()) throw new ExecutionFailure('waiting', 'background_model_authorization_required', BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS);
          signal.throwIfAborted();
          await target.runAutoDay({
            date,
            timeZone,
            modelProfileId: cfg.modelProfileId,
            evidenceIds: plan.evidenceIds,
            dayContext: plan.dayContext,
            planData: plan.planData,
            signal,
          });
          signal.throwIfAborted();
          if (this.targets.get(pluginId) !== target || !target.isActive()) return { skipped: true, reason: 'plugin_inactive' };
          return { skipped: false, inputHash: plan.inputHash };
        } catch (error) {
          if (error instanceof ProviderFailure && error.details.code === 'background_model_authorization_required') {
            throw new ExecutionFailure('waiting', 'background_model_authorization_required', error.details.retryAfterMs ?? 60_000);
          }
          const finalTransient = step.attempts >= EXECUTION_POLICIES.modelCall.maxAttempts && (!(error instanceof ProviderFailure) || error.details.category === 'transient');
          const permanent = error instanceof ExecutionFailure && error.category === 'permanent';
          if (finalTransient || permanent) await this.deferFailedStep(pluginId, date, step.id);
          throw error;
        }
      },
      commit: async (step, result) => {
        const out = result as { skipped?: boolean; inputHash?: string } | undefined;
        if (!out || out.skipped) return;
        const pluginId = String(step.input.pluginId ?? '');
        const date = String(step.input.date ?? '');
        const inputHash = String(out.inputHash ?? step.input.inputHash ?? '');
        if (pluginId && date && inputHash) {
          if (!await this.isBackgroundAuthorized()) throw new ExecutionFailure('waiting', 'background_model_authorization_required', BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS);
          await this.markAnalyzed(pluginId, date, inputHash);
        }
      },
      classify: error => {
        if (error instanceof ExecutionFailure) return error;
        if (error instanceof ProviderFailure) {
          if (error.details.code === 'background_model_authorization_required' || error.details.admissionWaiting) {
            return new ExecutionFailure('waiting', error.details.code, error.details.retryAfterMs ?? 60_000);
          }
          if (error.details.category === 'transient') {
            return new ExecutionFailure('transient', error.details.code, error.details.retryAfterMs);
          }
          return new ExecutionFailure('blocked', error.details.code);
        }
        return new ExecutionFailure('transient', 'insight_auto_analyze_failed');
      },
    });

    if (this.enabled) {
      const intervalMs = Math.max(60_000, options.tickIntervalMs ?? 15 * 60_000);
      this.timer = scheduler.register('plugin.insight-auto-analyzer.scan', intervalMs, () => this.scanAll(false));

      const delayMs = Math.max(100, options.startupDelayMs ?? 10_000);
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        if (!this.closed) void this.scanAll(false).catch(() => {});
      }, delayMs);
      this.startupTimer.unref();
    }
  }

  private async isHashAnalyzed(pluginId: string, date: string, inputHash: string): Promise<boolean> {
    const row = await this.db.get('SELECT input_hash FROM plugin_insight_auto_state WHERE plugin_id = $1 AND date = $2',[pluginId,date]) as { input_hash?: string } | undefined;
    return row?.input_hash === inputHash;
  }

  async markAnalyzed(pluginId: string, date: string, inputHash: string): Promise<void> {
    const nowIso = new Date(this.now()).toISOString();
    await this.db.run(`
      INSERT INTO plugin_insight_auto_state (plugin_id, date, input_hash, analyzed_at)
      VALUES ($1, $2, $3, $4)
      ON CONFLICT(plugin_id, date) DO UPDATE SET
        input_hash = excluded.input_hash,
        analyzed_at = excluded.analyzed_at
    `,[pluginId,date,inputHash,nowIso]);
  }

  register(target: InsightAutoTarget): InsightAutoRegistration {
    this.targets.set(target.pluginId, target);
    return {
      notifyConfigured: () => {
        if (this.enabled && !this.closed && target.isActive() && target.getAutoConfig().autoAnalyze) {
          void this.scanPlugin(target.pluginId, true).catch(() => {});
        }
      },
      notifyEnabled: () => {
        // During initial server startup (while startupTimer has not yet fired),
        // let the delayed startupTimer run scanAll(false) after HTTP is listening
        // instead of launching a heavy backfill scan during pluginControl.startBuilds().
        if (this.enabled && !this.closed && !this.startupTimer && target.getAutoConfig().autoAnalyze) {
          void this.scanPlugin(target.pluginId, false).catch(() => {});
        }
      },
      notifyDisabled: () => {
        // Active steps check target.isActive() and abort/skip cleanly.
      },
      markAnalyzed: (date: string, inputHash: string) => {
        if (this.targets.get(target.pluginId) === target && target.isActive()) return this.markAnalyzed(target.pluginId, date, inputHash);
      },
      dispose: () => {
        if (this.targets.get(target.pluginId) === target) {
          this.targets.delete(target.pluginId);
        }
      },
    };
  }

  /** Scan all registered active insight plugins and enqueue due days. Returns count of newly enqueued steps. */
  async scanAll(forceScan = false): Promise<number> {
    if (this.closed) return 0;
    let total = 0;
    for (const pluginId of this.targets.keys()) {
      total += await this.scanPlugin(pluginId, forceScan);
    }
    return total;
  }

  markDirtyDates(dates: readonly string[]): void {
    if (!this.enabled || this.closed) return;
    for (const pluginId of this.targets.keys()) this.markTargetDirty(pluginId, dates);
  }

  notifyContentChanged(occurredAt: readonly string[]): void {
    if (!this.enabled || this.closed || !occurredAt.length) return;
    for (const [pluginId, target] of this.targets) {
      void (async () => {
        if (!target.isActive() || !target.getAutoConfig().autoAnalyze) return;
        const timeZone = normalizeTimeZone(await target.resolveTimeZone());
        const dates = [...new Set(occurredAt.map(value => localDateKey(value, timeZone)).filter(Boolean))];
        const today = localDateKey(new Date(this.now()), timeZone);
        const earliest = shiftDateKey(today, -(Math.max(1, Math.min(365, target.getAutoConfig().backfillDays)) - 1));
        const eligible = dates.filter(date => date >= earliest && date <= today);
        if (eligible.length) this.scheduleDirtyScan(pluginId, eligible);
      })().catch(() => {});
    }
  }

  private markTargetDirty(pluginId: string, dates: readonly string[]): void {
    const target = this.targets.get(pluginId);
    if (!target) return;
    void (async () => {
      if (!target.isActive() || !target.getAutoConfig().autoAnalyze) return;
      const timeZone = normalizeTimeZone(await target.resolveTimeZone());
      const today = localDateKey(new Date(this.now()), timeZone);
      const earliest = shiftDateKey(today, -(Math.max(1, Math.min(365, target.getAutoConfig().backfillDays)) - 1));
      const eligible = dates.filter(date => date >= earliest && date <= today);
      if (eligible.length) this.scheduleDirtyScan(pluginId, eligible);
    })().catch(() => {});
  }

  private scheduleDirtyScan(pluginId: string, dates: readonly string[]): void {
    if (this.closed) return;
    let pending = this.dirtyDates.get(pluginId);
    if (!pending) {
      pending = new Set<string>();
      this.dirtyDates.set(pluginId, pending);
    }
    for (const date of dates) pending.add(date);
    const prior = this.dirtyTimers.get(pluginId);
    if (prior) clearTimeout(prior);
    const timer = setTimeout(() => {
      this.dirtyTimers.delete(pluginId);
      const batch = [...(this.dirtyDates.get(pluginId) ?? [])];
      this.dirtyDates.delete(pluginId);
      if (batch.length) void this.scanDates(pluginId, batch, true).catch(() => {});
    }, this.dirtyDebounceMs);
    timer.unref();
    this.dirtyTimers.set(pluginId, timer);
  }

  /** Scan one insight plugin across its configured `backfillDays` window (default 30 days). */
  async scanPlugin(pluginId: string, forceScan = false): Promise<number> {
    if (this.closed) return 0;
    const target = this.targets.get(pluginId);
    if (!target || !target.isActive()) return 0;
    const cfg = target.getAutoConfig();
    if (!cfg.autoAnalyze || !this.isModelConfigured()) return 0;

    const nowMs = this.now();
    if (!forceScan) {
      const lastRow = await this.db.get('SELECT last_scan_at FROM plugin_insight_auto_runs WHERE plugin_id = $1',[pluginId]) as { last_scan_at?: number } | undefined;
      const intervalMs = cfg.autoAnalyzeIntervalHours * 3600_000;
      if (lastRow?.last_scan_at && nowMs - lastRow.last_scan_at < intervalMs) return 0;
    }

    const timeZone = normalizeTimeZone(await target.resolveTimeZone());
    const today = localDateKey(new Date(nowMs), timeZone);
    const totalDays = Math.max(1, Math.min(365, cfg.backfillDays));
    const dates = Array.from({ length: totalDays }, (_, offset) => offset === 0 ? today : shiftDateKey(today, -offset));
    const result = await this.scanDates(pluginId, dates, false);
    await this.db.run(`
      INSERT INTO plugin_insight_auto_runs (plugin_id, last_scan_at)
      VALUES ($1, $2)
      ON CONFLICT(plugin_id) DO UPDATE SET last_scan_at = excluded.last_scan_at
    `,[pluginId,nowMs]);
    return result.queuedDates.length;
  }

  async ensureDates(pluginId: string, dates: readonly string[]): Promise<InsightAutoEnsureResult> {
    const target = this.targets.get(pluginId);
    const modelAuthorized = this.isModelConfigured() && await this.isBackgroundAuthorized();
    if (!modelAuthorized) return { queuedDates: [], pendingDates: [], alreadyAnalyzed: 0, modelAuthorized: false };
    if (this.closed || !target || !target.isActive() || !target.getAutoConfig().autoAnalyze) {
      return { queuedDates: [], pendingDates: [], alreadyAnalyzed: 0, modelAuthorized: true };
    }
    return this.scanDates(pluginId, dates, false, true);
  }

  private async enqueuePlannedDay(
    pluginId: string,
    date: string,
    timeZone: string,
    today: string,
    onlyUnscanned: boolean,
    plan: InsightAutoDayPlan & { readonly alreadyAnalyzed?: boolean },
    queuedDates: string[],
    pendingDates: string[],
  ): Promise<'analyzed' | 'queued' | 'pending' | 'skipped'> {
    if (!plan.hasEvidence) return 'skipped';
    if (plan.ownerLocked || (onlyUnscanned && plan.analyzed) || plan.alreadyAnalyzed) {
      return 'analyzed';
    }
    if (await this.isHashAnalyzed(pluginId, date, plan.inputHash)) {
      return 'analyzed';
    }
    const digest = createHash('sha256').update(`${pluginId}:${date}:${plan.inputHash}`).digest('hex').slice(0, 24);
    const stepId = `insight-auto:${digest}`;
    const outcome = await this.db.transaction(async tx => {
      await lockEvidence(tx, ['insight:auto:' + stepId]);
      const target = this.targets.get(pluginId);
      if (this.closed || !target?.isActive() || !target.getAutoConfig().autoAnalyze) return 'skipped';
      if (await this.isHashAnalyzed(pluginId, date, plan.inputHash)) return 'analyzed';
      const existing = await this.executor.get(stepId);
      if (existing?.state === 'waiting' || existing?.state === 'running') {
        return 'pending';
      }
      if (existing?.state === 'superseded' || existing?.state === 'cancelled') {
        await this.executor.retry(stepId, false);
        return 'queued';
      }
      if (existing?.state === 'succeeded' || existing && existing.state !== 'failed') return 'skipped';
      if (existing?.state === 'failed') {
        const retry = await this.retryFailedStep(pluginId, date, stepId);
        if (retry === 'queued') {
          return 'queued';
        }
        return 'skipped';
      }
      await this.executor.enqueue(
        `insight-auto:${pluginId}:${today}`,
        INSIGHT_AUTO_JOB_KIND,
        { pluginId, date, timeZone, inputHash: plan.inputHash },
        { id: stepId },
      );
      return 'queued';
    });
    if (outcome === 'queued') queuedDates.push(date);
    if (outcome === 'pending') pendingDates.push(date);
    return outcome;
  }

  private async scanDates(pluginId: string, dates: readonly string[], restrictBackfill: boolean, onlyUnscanned = false): Promise<InsightAutoEnsureResult> {
    const target = this.targets.get(pluginId);
    const modelAuthorized = this.isModelConfigured() && await this.isBackgroundAuthorized();
    if (this.closed || !target || !target.isActive() || !target.getAutoConfig().autoAnalyze || !this.isModelConfigured()) {
      return { queuedDates: [], pendingDates: [], alreadyAnalyzed: 0, modelAuthorized };
    }
    const timeZone = normalizeTimeZone(await target.resolveTimeZone());
    const today = localDateKey(new Date(this.now()), timeZone);
    const earliest = shiftDateKey(today, -(Math.max(1, Math.min(365, target.getAutoConfig().backfillDays)) - 1));
    const queuedDates: string[] = [];
    const pendingDates: string[] = [];
    let alreadyAnalyzed = 0;

    const candidateDates = [...new Set(dates)]
      .slice(0, MAX_ENQUEUE_PER_SCAN)
      .filter(date => !restrictBackfill || (date >= earliest && date <= today));
    if (!candidateDates.length) {
      return { queuedDates, pendingDates, alreadyAnalyzed, modelAuthorized };
    }

    if (target.planBatch) {
      const batchPlans = await target.planBatch(candidateDates, timeZone, {
        onlyUnscanned,
        maxAutomaticRetries: MAX_AUTOMATIC_RETRIES,
      });
      if (batchPlans) {
        for (const plan of batchPlans) {
          await yieldTurn();
          if (this.closed || !target.isActive()) break;
          if (plan.skippedState === 'pending') {
            pendingDates.push(plan.date);
            continue;
          }
          if (plan.skippedState === 'failed') continue;
          const outcome = await this.enqueuePlannedDay(pluginId, plan.date, timeZone, today, onlyUnscanned, plan, queuedDates, pendingDates);
          if (outcome === 'analyzed') alreadyAnalyzed++;
        }
        if (queuedDates.length) this.db.afterCommit(() => { void this.executor.tick().catch(() => {}); });
        return { queuedDates, pendingDates, alreadyAnalyzed, modelAuthorized };
      }
    }

    const dateStates = onlyUnscanned ? await this.getDateStatesAsync(pluginId, candidateDates) : new Map<string, InsightAutoDateState>();

    for (const date of candidateDates) {
      await yieldTurn();
      if (this.closed || !target.isActive()) break;
      const dateState = dateStates.get(date);
      if (dateState === 'pending') {
        pendingDates.push(date);
        continue;
      }
      if (dateState === 'failed') continue;
      const plan = await target.planDay(date, timeZone);
      const outcome = await this.enqueuePlannedDay(pluginId, date, timeZone, today, onlyUnscanned, plan, queuedDates, pendingDates);
      if (outcome === 'analyzed') alreadyAnalyzed++;
    }
    if (queuedDates.length) this.db.afterCommit(() => { void this.executor.tick().catch(() => {}); });
    return { queuedDates, pendingDates, alreadyAnalyzed, modelAuthorized };
  }

  private async retryFailedStep(pluginId: string, date: string, stepId: string): Promise<'queued' | 'scheduled' | 'exhausted'> {
    const nowMs = this.now();
    const existing = await this.db.get('SELECT retry_count, next_retry_at FROM plugin_insight_auto_retries WHERE step_id = $1',[stepId]) as { retry_count: number; next_retry_at: number } | undefined;
    const retryCount = Number(existing?.retry_count ?? 0);
    if (retryCount >= MAX_AUTOMATIC_RETRIES) return 'exhausted';
    if (!existing || existing.next_retry_at === 0) {
      await this.deferFailedStep(pluginId, date, stepId);
      return 'scheduled';
    }
    if (nowMs < existing.next_retry_at) {
      this.db.afterCommit(() => this.scheduleRetry(pluginId, date, stepId, existing.next_retry_at));
      return 'scheduled';
    }
    await this.db.run('UPDATE plugin_insight_auto_retries SET retry_count = $1, next_retry_at = 0 WHERE step_id = $2',[retryCount + 1,stepId]);
    await this.executor.retry(stepId, true);
    return 'queued';
  }

  private async deferFailedStep(pluginId: string, date: string, stepId: string): Promise<void> {
    if (this.closed) return;
    const existing = await this.db.get('SELECT retry_count, next_retry_at FROM plugin_insight_auto_retries WHERE step_id = $1',[stepId]) as { retry_count: number; next_retry_at: number } | undefined;
    const retryCount = Number(existing?.retry_count ?? 0);
    if (retryCount >= MAX_AUTOMATIC_RETRIES) return;
    const nextRetryAt = existing?.next_retry_at || this.now() + this.retryBackoffMs * 2 ** retryCount;
    await this.db.run(`
      INSERT INTO plugin_insight_auto_retries(step_id, retry_count, next_retry_at) VALUES($1, $2, $3)
      ON CONFLICT(step_id) DO UPDATE SET next_retry_at = excluded.next_retry_at
    `,[stepId,retryCount,nextRetryAt]);
    this.db.afterCommit(() => this.scheduleRetry(pluginId, date, stepId, nextRetryAt));
  }

  private scheduleRetry(pluginId: string, date: string, stepId: string, at: number): void {
    const prior = this.retryTimers.get(stepId);
    if (prior) clearTimeout(prior);
    const timer = setTimeout(() => {
      this.retryTimers.delete(stepId);
      if (!this.closed) void this.scanDates(pluginId, [date], false).catch(() => {});
    }, Math.max(0, at - this.now()));
    timer.unref();
    this.retryTimers.set(stepId, timer);
  }

  getDateStatesAsync(pluginId: string, dates: readonly string[]) {
    return this.getDateStates(pluginId, dates);
  }

  async getDateStates(pluginId: string, dates: readonly string[]): Promise<ReadonlyMap<string, InsightAutoDateState>> {
    const states = new Map<string, InsightAutoDateState>();
    if (!dates.length) return states;
    const rows = await this.db.all<{date:string;state:string;exhausted:boolean}>(`
      SELECT DISTINCT ON (j.input->>'date') j.input->>'date' AS date, j.state,
        COALESCE(r.retry_count >= $3,false) AS exhausted
      FROM jobs j LEFT JOIN plugin_insight_auto_retries r ON r.step_id=j.id
      WHERE j.kind='plugin.insight.analyze' AND j.input->>'pluginId'=$1 AND j.input->>'date'=ANY($2::text[])
      ORDER BY j.input->>'date',j.queue_seq DESC`, [pluginId, dates, MAX_AUTOMATIC_RETRIES]);
    for (const row of rows) {
      if (row.state === 'waiting' || row.state === 'running') states.set(row.date, 'pending');
      if (row.state === 'failed' && row.exhausted) states.set(row.date, 'failed');
    }
    return states;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) {
      this.timer();
      this.timer = null;
    }
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    for (const timer of this.dirtyTimers.values()) clearTimeout(timer);
    for (const timer of this.retryTimers.values()) clearTimeout(timer);
    this.dirtyTimers.clear();
    this.retryTimers.clear();
    this.dirtyDates.clear();
    this.targets.clear();
    await this.disposeHandler();
  }
}
