import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { ProviderFailure, type PluginConfigurationField } from '@mote/shared';
import { BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS } from '../background-model-authorization.js';
import { ExecutionEngine, ExecutionFailure } from '../execution-engine.js';
import { EXECUTION_POLICIES } from '../execution-policy.js';
import { readBackgroundModelAuthorized } from '../fact-stream.js';
import { moteText } from '../i18n.js';
import { localDateKey, normalizeTimeZone, shiftDateKey } from './insight-dates.js';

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
}

export interface InsightAutoTarget {
  readonly pluginId: string;
  readonly isActive: () => boolean;
  readonly getAutoConfig: () => CommonInsightAutoConfig;
  readonly resolveTimeZone: () => Promise<string> | string;
  readonly planDay: (date: string, timeZone: string) => Promise<InsightAutoDayPlan> | InsightAutoDayPlan;
  readonly runAutoDay: (input: {
    date: string;
    timeZone: string;
    modelProfileId?: string;
    evidenceIds: readonly string[];
    signal: AbortSignal;
  }) => Promise<void>;
}

export interface InsightAutoRegistration {
  notifyConfigured(): void;
  notifyEnabled(): void;
  notifyDisabled(): void;
  markAnalyzed(date: string, inputHash: string): void;
  dispose(): void;
}

export interface InsightAutoAnalyzerOptions {
  readonly db: DatabaseSync;
  readonly executor: ExecutionEngine;
  readonly isModelConfigured: () => boolean;
  readonly isBackgroundAuthorized?: () => boolean;
  readonly enabled?: boolean;
  readonly now?: () => number;
  readonly tickIntervalMs?: number;
  readonly startupDelayMs?: number;
}

const INSIGHT_AUTO_JOB_KIND = 'plugin.insight.analyze';
const MAX_ENQUEUE_PER_SCAN = 31;

/** Shared ExecutionEngine-backed background auto-analyzer for insight plugins.
 * Runs strictly on the background lane with input-fingerprint dedup so
 * unchanged days never re-run and manual/background authorization stay cleanly separated. */
export class InsightAutoAnalyzer {
  private readonly db: DatabaseSync;
  private readonly executor: ExecutionEngine;
  private readonly isModelConfigured: () => boolean;
  private readonly isBackgroundAuthorized: () => boolean;
  private readonly enabled: boolean;
  private readonly now: () => number;
  private readonly targets = new Map<string, InsightAutoTarget>();
  private readonly disposeHandler: () => Promise<void>;
  private schemaReady = false;
  private closed = false;
  private timer: ReturnType<typeof setInterval> | null = null;
  private startupTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(options: InsightAutoAnalyzerOptions) {
    this.db = options.db;
    this.executor = options.executor;
    this.isModelConfigured = options.isModelConfigured;
    this.isBackgroundAuthorized = options.isBackgroundAuthorized ?? (() => readBackgroundModelAuthorized(this.db));
    this.enabled = options.enabled ?? true;
    this.now = options.now ?? (() => Date.now());

    this.disposeHandler = this.executor.register({
      kind: INSIGHT_AUTO_JOB_KIND,
      pool: 'plugin-insights',
      concurrency: () => 1,
      policy: EXECUTION_POLICIES.modelCall,
      admit: () => {
        if (this.closed) return new ExecutionFailure('waiting', 'insight_auto_closing', 1000);
        if (!this.isBackgroundAuthorized()) {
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
        if (!this.isBackgroundAuthorized()) {
          throw new ExecutionFailure('waiting', 'background_model_authorization_required', BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS);
        }
        const plan = await target.planDay(date, timeZone);
        if (!plan.hasEvidence || plan.ownerLocked) return { skipped: true, reason: 'no_work' };
        if (this.isHashAnalyzed(pluginId, date, plan.inputHash)) return { skipped: true, reason: 'unchanged' };
        try {
          await target.runAutoDay({
            date,
            timeZone,
            modelProfileId: cfg.modelProfileId,
            evidenceIds: plan.evidenceIds,
            signal,
          });
          return { skipped: false, inputHash: plan.inputHash };
        } catch (error) {
          if (error instanceof ProviderFailure && error.details.code === 'background_model_authorization_required') {
            throw new ExecutionFailure('waiting', 'background_model_authorization_required', error.details.retryAfterMs ?? 60_000);
          }
          throw error;
        }
      },
      commit: (step, result) => {
        const out = result as { skipped?: boolean; inputHash?: string } | undefined;
        if (!out || out.skipped) return;
        const pluginId = String(step.input.pluginId ?? '');
        const date = String(step.input.date ?? '');
        const inputHash = String(out.inputHash ?? step.input.inputHash ?? '');
        if (pluginId && date && inputHash) {
          this.markAnalyzed(pluginId, date, inputHash);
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
      this.timer = setInterval(() => {
        void this.scanAll(false).catch(() => {});
      }, intervalMs);
      this.timer.unref();

      const delayMs = Math.max(100, options.startupDelayMs ?? 10_000);
      this.startupTimer = setTimeout(() => {
        this.startupTimer = null;
        if (!this.closed) void this.scanAll(false).catch(() => {});
      }, delayMs);
      this.startupTimer.unref();
    }
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_insight_auto_state (
        plugin_id TEXT NOT NULL,
        date TEXT NOT NULL,
        input_hash TEXT NOT NULL,
        analyzed_at TEXT NOT NULL,
        PRIMARY KEY (plugin_id, date)
      );
      CREATE TABLE IF NOT EXISTS plugin_insight_auto_runs (
        plugin_id TEXT PRIMARY KEY,
        last_scan_at INTEGER NOT NULL
      );
    `);
    this.schemaReady = true;
  }

  private isHashAnalyzed(pluginId: string, date: string, inputHash: string): boolean {
    this.ensureSchema();
    const row = this.db
      .prepare('SELECT input_hash FROM plugin_insight_auto_state WHERE plugin_id = ? AND date = ?')
      .get(pluginId, date) as { input_hash?: string } | undefined;
    return row?.input_hash === inputHash;
  }

  markAnalyzed(pluginId: string, date: string, inputHash: string): void {
    this.ensureSchema();
    const nowIso = new Date(this.now()).toISOString();
    this.db.prepare(`
      INSERT INTO plugin_insight_auto_state (plugin_id, date, input_hash, analyzed_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(plugin_id, date) DO UPDATE SET
        input_hash = excluded.input_hash,
        analyzed_at = excluded.analyzed_at
    `).run(pluginId, date, inputHash, nowIso);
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
        if (this.enabled && !this.closed && target.getAutoConfig().autoAnalyze) {
          void this.scanPlugin(target.pluginId, false).catch(() => {});
        }
      },
      notifyDisabled: () => {
        // Active steps check target.isActive() and abort/skip cleanly.
      },
      markAnalyzed: (date: string, inputHash: string) => {
        this.markAnalyzed(target.pluginId, date, inputHash);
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

  /** Scan one insight plugin across its configured `backfillDays` window (default 30 days). */
  async scanPlugin(pluginId: string, forceScan = false): Promise<number> {
    if (this.closed) return 0;
    const target = this.targets.get(pluginId);
    if (!target || !target.isActive()) return 0;
    const cfg = target.getAutoConfig();
    if (!cfg.autoAnalyze) return 0;
    if (!this.isModelConfigured()) return 0;

    this.ensureSchema();
    const nowMs = this.now();
    if (!forceScan) {
      const lastRow = this.db
        .prepare('SELECT last_scan_at FROM plugin_insight_auto_runs WHERE plugin_id = ?')
        .get(pluginId) as { last_scan_at?: number } | undefined;
      const intervalMs = cfg.autoAnalyzeIntervalHours * 3600_000;
      if (lastRow?.last_scan_at && nowMs - lastRow.last_scan_at < intervalMs) {
        return 0;
      }
    }

    const timeZone = normalizeTimeZone(await target.resolveTimeZone());
    if (this.closed || !target.isActive()) return 0;
    const today = localDateKey(new Date(nowMs), timeZone);
    const totalDays = Math.max(1, Math.min(365, cfg.backfillDays));
    let enqueued = 0;
    const operationId = `insight-auto:${pluginId}:${today}`;

    for (let offset = 0; offset < totalDays && enqueued < MAX_ENQUEUE_PER_SCAN; offset++) {
      if (this.closed || !target.isActive()) break;
      const date = offset === 0 ? today : shiftDateKey(today, -offset);
      const plan = await target.planDay(date, timeZone);
      if (!plan.hasEvidence || plan.ownerLocked) continue;
      if (this.isHashAnalyzed(pluginId, date, plan.inputHash)) continue;
      const digest = createHash('sha256').update(`${pluginId}:${date}:${plan.inputHash}`).digest('hex').slice(0, 24);
      const stepId = `insight-auto:${digest}`;
      const existing = this.executor.get(stepId);
      if (existing && (existing.state === 'waiting' || existing.state === 'running' || existing.state === 'succeeded')) {
        continue;
      }
      if (existing) continue;
      this.executor.enqueue(
        operationId,
        INSIGHT_AUTO_JOB_KIND,
        { pluginId, date, timeZone, inputHash: plan.inputHash },
        { id: stepId },
      );
      enqueued++;
    }

    this.db.prepare(`
      INSERT INTO plugin_insight_auto_runs (plugin_id, last_scan_at)
      VALUES (?, ?)
      ON CONFLICT(plugin_id) DO UPDATE SET last_scan_at = excluded.last_scan_at
    `).run(pluginId, nowMs);

    if (enqueued > 0) {
      void this.executor.tick().catch(() => {});
    }
    return enqueued;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.startupTimer) {
      clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    this.targets.clear();
    await this.disposeHandler();
  }
}
