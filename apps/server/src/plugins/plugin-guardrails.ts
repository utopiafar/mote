import type {PgDatabase} from '../pg-database.js';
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
  current?:()=>void;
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

/** Tracks in-flight plugin startup in PostgreSQL so a plugin that crashes the host
 * process during boot is automatically skipped on subsequent restarts instead
 * of putting the server into a crash loop. */
export class PluginCrashLoopGuard {
  private readonly maxCrashes: number;
  private readonly now: () => number;

  readonly #db: PgDatabase;
  readonly #current?:()=>void;

  constructor(db: PgDatabase, options: PluginCrashLoopGuardOptions = {}) {
    this.#db=db;
    this.#current=options.current;
    this.maxCrashes = Math.max(1, options.maxCrashes ?? 2);
    this.now = options.now ?? (() => Date.now());
  }

  async state(pluginId:string):Promise<PluginBootGuardState>{
    this.#current?.();
    const row=await this.#db.get<PluginBootGuardState>(`SELECT plugin_id AS "pluginId",booting,
      consecutive_crashes AS "consecutiveCrashes",disabled FROM plugin_boot_guard WHERE plugin_id=$1`,[pluginId]);
    return row??{pluginId,booting:false,consecutiveCrashes:0,disabled:false};
  }

  async isDisabled(pluginId:string){return (await this.state(pluginId)).disabled;}

  /** Commit the disable flag even when the caller must reject activation. */
  async beginBoot(pluginId:string){
    this.#current?.();
    const result=await this.#db.get<{disabled:boolean}>(`INSERT INTO plugin_boot_guard AS g(plugin_id,booting,updated_at)
      VALUES($1,true,$2) ON CONFLICT(plugin_id) DO UPDATE SET
        consecutive_crashes=g.consecutive_crashes+g.booting::int,
        disabled=g.consecutive_crashes+g.booting::int >= $3,
        booting=g.consecutive_crashes+g.booting::int < $3,updated_at=excluded.updated_at
      WHERE NOT g.disabled RETURNING disabled`,[pluginId,new Date(this.now()),this.maxCrashes]);
    if(!result||result.disabled)throw new StoreError(`Plugin "${pluginId}" is disabled after repeated startup crashes`,503);
  }

  async finishBoot(pluginId:string){
    this.#current?.();
    await this.#db.run(`INSERT INTO plugin_boot_guard(plugin_id,updated_at) VALUES($1,$2)
      ON CONFLICT(plugin_id) DO UPDATE SET booting=false,consecutive_crashes=0,disabled=false,updated_at=excluded.updated_at`,[pluginId,new Date(this.now())]);
  }

  async abortBoot(pluginId:string){
    this.#current?.();
    await this.#db.run('UPDATE plugin_boot_guard SET booting=false,updated_at=$2 WHERE plugin_id=$1',[pluginId,new Date(this.now())]);
  }

  async reset(pluginId:string){this.#current?.();await this.#db.run('DELETE FROM plugin_boot_guard WHERE plugin_id=$1',[pluginId]);}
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
