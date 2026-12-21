import type { DatabaseSync } from 'node:sqlite';
import type { NormalizedFact } from './fact-stream.js';
import type { VectorQuery, VectorScan } from './vector-work.js';

export const BACKGROUND_WORKER_ENV = 'MOTE_BG_WORKER';
export const BACKGROUND_WORKER_BUSY_TIMEOUT_MS = 10_000;

export type InsightAutoDateStateWire = 'pending' | 'failed';
export type UndatedImportPolicyWire = 'annotated' | 'exclude';

export interface SpendingDayBatchPlanWire {
  readonly date: string;
  readonly hasEvidence: boolean;
  readonly inputHash: string;
  readonly evidenceIds: readonly string[];
  readonly alreadyAnalyzed: boolean;
  readonly skippedState?: InsightAutoDateStateWire;
  readonly facts?: readonly NormalizedFact[];
}

export type BackgroundWorkerRequest =
  | { readonly type: 'ping' }
  | {
      readonly type: 'vector.scan';
      readonly dbPath: string;
      readonly queries: readonly VectorQuery[];
      readonly vector: readonly number[];
      readonly limit: number;
    }
  | {
      readonly type: 'insight.getDateStates';
      readonly dbPath: string;
      readonly pluginId: string;
      readonly dates: readonly string[];
      readonly maxAutomaticRetries: number;
    }
  | {
      readonly type: 'insight.gatherSpendingDay';
      readonly dbPath: string;
      readonly date: string;
      readonly timeZone: string;
      readonly undatedImportPolicy: UndatedImportPolicyWire;
      readonly excludedSourceIds: readonly string[];
      readonly maxDated?: number;
      readonly maxUndated?: number;
    }
  | {
      readonly type: 'insight.planSpendingBatch';
      readonly dbPath: string;
      readonly pluginId: string;
      readonly dates: readonly string[];
      readonly timeZone: string;
      readonly undatedImportPolicy: UndatedImportPolicyWire;
      readonly minAmount: number;
      readonly excludedSourceIds: readonly string[];
      readonly onlyUnscanned?: boolean;
      readonly maxAutomaticRetries?: number;
      readonly includeFacts?: boolean;
      readonly maxDated?: number;
      readonly maxUndated?: number;
    }
  | {
      readonly type: 'jobs.findBlockedDependents';
      readonly dbPath: string;
    };

export interface BackgroundWorkerResponseMap {
  'ping': {
    readonly ok: true;
    readonly threadId: number;
    readonly uptimeMs: number;
    readonly sqliteConnections: number;
    readonly journalMode: string | null;
  };
  'vector.scan': {
    readonly threadId: number;
    readonly scans: VectorScan[];
  };
  'insight.getDateStates': {
    readonly threadId: number;
    readonly states: Array<[string, InsightAutoDateStateWire]>;
  };
  'insight.gatherSpendingDay': {
    readonly threadId: number;
    readonly facts: NormalizedFact[];
    readonly totalMatched: number;
  };
  'insight.planSpendingBatch': {
    readonly threadId: number;
    readonly plans: SpendingDayBatchPlanWire[];
  };
  'jobs.findBlockedDependents': {
    readonly threadId: number;
    readonly blockedIds: string[];
  };
}

export type BackgroundWorkerRequestType = BackgroundWorkerRequest['type'];

export type MainToWorkerMessage =
  | { readonly kind: 'request'; readonly id: number; readonly payload: BackgroundWorkerRequest }
  | { readonly kind: 'cancel'; readonly id: number }
  | { readonly kind: 'shutdown' };

export type WorkerToMainMessage =
  | { readonly kind: 'ready'; readonly threadId: number }
  | { readonly kind: 'result'; readonly id: number; readonly threadId: number; readonly result: unknown }
  | {
      readonly kind: 'error';
      readonly id: number;
      readonly threadId: number;
      readonly error: { readonly name: string; readonly message: string; readonly code?: string };
    };

/** Returns false when `MOTE_BG_WORKER=0` disables off-thread SQLite offloading. */
export function isBackgroundWorkerEnabled(): boolean {
  return process.env[BACKGROUND_WORKER_ENV] !== '0';
}

export function isDiskSqlitePath(dbPath: string | undefined): dbPath is string {
  if (!dbPath) return false;
  const trimmed = dbPath.trim();
  if (!trimmed || trimmed === ':memory:') return false;
  if (/^file::memory:/i.test(trimmed) || /[?&]mode=memory(?:&|$)/i.test(trimmed)) return false;
  return true;
}

/** Resolve the underlying on-disk SQLite file path for a `DatabaseSync` connection.
 * Returns `undefined` when background workers are disabled (`MOTE_BG_WORKER=0`) or
 * when the connection is an in-memory database. */
export function resolveDiskSqlitePath(db: DatabaseSync, explicitPath?: string): string | undefined {
  if (!isBackgroundWorkerEnabled()) return undefined;
  if (explicitPath !== undefined) {
    return isDiskSqlitePath(explicitPath) ? explicitPath : undefined;
  }
  try {
    const rows = db.prepare('PRAGMA database_list').all() as Array<{ name?: unknown; file?: unknown }>;
    const main = rows.find(row => row.name === 'main');
    const file = typeof main?.file === 'string' ? main.file : undefined;
    return isDiskSqlitePath(file) ? file : undefined;
  } catch {
    return undefined;
  }
}
