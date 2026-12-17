import type { DatabaseSync } from 'node:sqlite';
import { StoreError } from '../evidence-store.js';

/** Reject any plugin archive entry that ships a native C++ Node addon (`.node`).
 * Heavy native/CPU work stays inside the host's isolated worker pools. */
export function assertNoNativeAddons(paths: Iterable<string>): void {
  for (const rawPath of paths) {
    if (rawPath.endsWith('/')) continue;
    if (/\.node$/i.test(rawPath)) {
      throw new StoreError(`Plugin archive may not contain native binary addon "${rawPath}"`, 422);
    }
  }
}

export interface PluginCrashLoopGuardOptions {
  /** Number of consecutive interrupted boots before automatically disabling a plugin. Default: 2. */
  readonly maxCrashes?: number;
  readonly now?: () => number;
}

export interface PluginBootGuardState {
  readonly pluginId: string;
  readonly booting: boolean;
  readonly consecutiveCrashes: number;
  readonly disabled: boolean;
}

/** Tracks in-flight plugin startup in SQLite so a plugin that crashes the host
 * process during boot is automatically skipped on subsequent restarts instead
 * of putting the server into a crash loop. */
export class PluginCrashLoopGuard {
  private readonly maxCrashes: number;
  private readonly now: () => number;
  private schemaReady = false;

  constructor(private readonly db: DatabaseSync, options: PluginCrashLoopGuardOptions = {}) {
    this.maxCrashes = Math.max(1, options.maxCrashes ?? 2);
    this.now = options.now ?? (() => Date.now());
  }

  private ensureSchema(): void {
    if (this.schemaReady) return;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS plugin_boot_guard (
        plugin_id TEXT PRIMARY KEY,
        booting INTEGER NOT NULL DEFAULT 0,
        consecutive_crashes INTEGER NOT NULL DEFAULT 0,
        disabled INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
    `);
    this.schemaReady = true;
  }

  state(pluginId: string): PluginBootGuardState {
    this.ensureSchema();
    const row = this.db
      .prepare('SELECT booting, consecutive_crashes, disabled FROM plugin_boot_guard WHERE plugin_id = ?')
      .get(pluginId) as { booting: number; consecutive_crashes: number; disabled: number } | undefined;
    if (!row) {
      return { pluginId, booting: false, consecutiveCrashes: 0, disabled: false };
    }
    return {
      pluginId,
      booting: row.booting === 1,
      consecutiveCrashes: Number(row.consecutive_crashes) || 0,
      disabled: row.disabled === 1,
    };
  }

  isDisabled(pluginId: string): boolean {
    return this.state(pluginId).disabled;
  }

  /** Record that `pluginId` is starting. If the previous boot never reached
   * `finishBoot()` (indicating a hard process crash), increments the crash counter
   * and auto-disables the plugin once `maxCrashes` is reached. */
  beginBoot(pluginId: string): void {
    this.ensureSchema();
    const nowIso = new Date(this.now()).toISOString();
    const current = this.state(pluginId);
    if (current.disabled) {
      throw new StoreError(`Plugin "${pluginId}" is disabled after repeated startup crashes`, 503);
    }
    const crashes = current.booting ? current.consecutiveCrashes + 1 : current.consecutiveCrashes;
    if (crashes >= this.maxCrashes) {
      this.db.prepare(`
        INSERT INTO plugin_boot_guard (plugin_id, booting, consecutive_crashes, disabled, updated_at)
        VALUES (?, 0, ?, 1, ?)
        ON CONFLICT(plugin_id) DO UPDATE SET booting = 0, consecutive_crashes = excluded.consecutive_crashes, disabled = 1, updated_at = excluded.updated_at
      `).run(pluginId, crashes, nowIso);
      throw new StoreError(`Plugin "${pluginId}" is disabled after repeated startup crashes`, 503);
    }
    this.db.prepare(`
      INSERT INTO plugin_boot_guard (plugin_id, booting, consecutive_crashes, disabled, updated_at)
      VALUES (?, 1, ?, 0, ?)
      ON CONFLICT(plugin_id) DO UPDATE SET booting = 1, consecutive_crashes = excluded.consecutive_crashes, disabled = 0, updated_at = excluded.updated_at
    `).run(pluginId, crashes, nowIso);
  }

  finishBoot(pluginId: string): void {
    this.ensureSchema();
    const nowIso = new Date(this.now()).toISOString();
    this.db.prepare(`
      INSERT INTO plugin_boot_guard (plugin_id, booting, consecutive_crashes, disabled, updated_at)
      VALUES (?, 0, 0, 0, ?)
      ON CONFLICT(plugin_id) DO UPDATE SET booting = 0, consecutive_crashes = 0, disabled = 0, updated_at = excluded.updated_at
    `).run(pluginId, nowIso);
  }

  /** Clear the `booting` flag after a caught synchronous/async startup error so
   * ordinary config/dependency errors are not misclassified as hard process crashes. */
  abortBoot(pluginId: string): void {
    this.ensureSchema();
    const nowIso = new Date(this.now()).toISOString();
    this.db.prepare('UPDATE plugin_boot_guard SET booting = 0, updated_at = ? WHERE plugin_id = ?').run(nowIso, pluginId);
  }

  /** Explicitly re-arm a plugin (e.g. when the owner manually re-enables or upgrades it). */
  reset(pluginId: string): void {
    this.ensureSchema();
    this.db.prepare('DELETE FROM plugin_boot_guard WHERE plugin_id = ?').run(pluginId);
  }
}

export interface PluginCircuitBreakerOptions {
  /** Consecutive failures before tripping the plugin's circuit breaker. Default: 5. */
  readonly failureThreshold?: number;
  /** Synchronous wall-clock duration (ms) above which a stall warning is emitted. Default: 500. */
  readonly stallThresholdMs?: number;
  readonly now?: () => number;
  readonly onTrip?: (pluginId: string, error: unknown, label: string) => void | Promise<void>;
  readonly onStall?: (pluginId: string, durationMs: number, label: string) => void;
}

/** Unified runtime error boundary, consecutive-failure circuit breaker, and
 * synchronous event-loop stall monitor for in-process Cordis plugins. */
export class PluginCircuitBreaker {
  private readonly failureThreshold: number;
  private readonly stallThresholdMs: number;
  private readonly now: () => number;
  private readonly onTrip?: PluginCircuitBreakerOptions['onTrip'];
  private readonly onStall?: PluginCircuitBreakerOptions['onStall'];
  private readonly failures = new Map<string, number>();
  private readonly tripped = new Set<string>();

  constructor(options: PluginCircuitBreakerOptions = {}) {
    this.failureThreshold = Math.max(1, options.failureThreshold ?? 5);
    this.stallThresholdMs = Math.max(1, options.stallThresholdMs ?? 500);
    this.now = options.now ?? (() => performance.now());
    this.onTrip = options.onTrip;
    this.onStall = options.onStall;
  }

  isTripped(pluginId: string): boolean {
    return this.tripped.has(pluginId);
  }

  consecutiveFailures(pluginId: string): number {
    return this.failures.get(pluginId) ?? 0;
  }

  reset(pluginId: string): void {
    this.failures.delete(pluginId);
    this.tripped.delete(pluginId);
  }

  async run<T>(pluginId: string, label: string, fn: () => Promise<T> | T): Promise<T> {
    if (this.tripped.has(pluginId)) {
      throw new StoreError(`Plugin "${pluginId}" is temporarily suspended after repeated failures`, 503);
    }
    const syncStart = this.now();
    let resultOrPromise: Promise<T> | T;
    try {
      resultOrPromise = fn();
    } catch (syncError) {
      this.checkStall(pluginId, label, syncStart);
      await this.recordFailure(pluginId, label, syncError);
      throw syncError;
    }
    this.checkStall(pluginId, label, syncStart);
    try {
      const resolved = await resultOrPromise;
      this.failures.delete(pluginId);
      return resolved;
    } catch (asyncError) {
      await this.recordFailure(pluginId, label, asyncError);
      throw asyncError;
    }
  }

  wrap<TArgs extends readonly unknown[], TResult>(
    pluginId: string,
    label: string,
    fn: (...args: TArgs) => Promise<TResult> | TResult,
  ): (...args: TArgs) => Promise<TResult> {
    return (...args: TArgs) => this.run(pluginId, label, () => fn(...args));
  }

  private checkStall(pluginId: string, label: string, startMs: number): void {
    const elapsed = this.now() - startMs;
    if (elapsed >= this.stallThresholdMs) {
      try {
        this.onStall?.(pluginId, elapsed, label);
      } catch {
        // Diagnostic observers never fail plugin execution.
      }
    }
  }

  private async recordFailure(pluginId: string, label: string, error: unknown): Promise<void> {
    const next = (this.failures.get(pluginId) ?? 0) + 1;
    this.failures.set(pluginId, next);
    if (next >= this.failureThreshold && !this.tripped.has(pluginId)) {
      this.tripped.add(pluginId);
      try {
        await this.onTrip?.(pluginId, error, label);
      } catch {
        // Trip handlers must never mask the triggering failure.
      }
    }
  }
}
