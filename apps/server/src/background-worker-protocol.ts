import type {QuestionFilter} from './assistant-ideas.js';
import type {ReadyQuery,ReadyRow,pendingFollowups,RetryQuery,retryCandidates} from './assistant-discovery.js';
import type {CandidateQuery,organizerRepairs} from './job-discovery.js';
import type {StorageStatistics} from '@mote/shared/storage-statistics';
import type {MeterGroups,StorageMeterBreakdown} from './storage-ledger.js';
import type {EvidenceStore} from './evidence-store.js';
import type {FeedQuery,FeedFollowupStatus} from '@mote/shared';
import type {Locale} from '@mote/shared/i18n';
import type {ReadExposureSnapshot} from './evidence-reader.js';
import type {FollowupPolicy} from './assistant-followup-status.js';
import type {readNavAggregates} from './nav-state.js';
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
  | {type:'maintenance.discover';dbPath:string;directory:string;now:number}
  | {type:'assistant.pending';dbPath:string;after:[string,string]}
  | {type:'assistant.retryPage';dbPath:string;query:RetryQuery}
  | {type:'assistant.ready';dbPath:string;query:ReadyQuery}
  | {type:'jobs.candidates';dbPath:string;query:CandidateQuery}
  | {type:'organizer.repairs';dbPath:string;kind:string;previous:string}
  | {type:'index.pending';dbPath:string;model?:string}
  | {type:'index.counts';dbPath:string}
  | {type:'storage.summary'|'storage.meters'|'storage.breakdown';dbPath:string;meters:MeterGroups}
  | {type:'storage.statistics';dbPath:string;directory:string;objects:string}
  | {type:'assistant.feed';dbPath:string;query:FeedQuery;locale:Locale;exposure:ReadExposureSnapshot;status?:FeedFollowupStatus}
  | {type:'assistant.followupStatus';dbPath:string;policy:FollowupPolicy}
  | {type:'nav.questions';dbPath:string;exposure:ReadExposureSnapshot;filter:QuestionFilter}
  | {type:'nav.read';dbPath:string;now:number;exposure?:ReadExposureSnapshot}
  | { readonly type: 'ping'; readonly preload?: boolean }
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
  'maintenance.discover':{threadId:number;needsSweep:boolean};
  'assistant.pending':{threadId:number;rows:ReturnType<typeof pendingFollowups>};
  'assistant.retryPage':{threadId:number;rows:ReturnType<typeof retryCandidates>};
  'assistant.ready':{threadId:number;rows:ReadyRow[]};
  'jobs.candidates':{threadId:number;ids:string[]};
  'organizer.repairs':{threadId:number;repairs:ReturnType<typeof organizerRepairs>};
  'index.pending':{threadId:number;captures:string[];files:string[]};
  'index.counts':{threadId:number;counts:ReturnType<EvidenceStore['indexCounts']>};
  'storage.summary':{threadId:number;storage:ReturnType<EvidenceStore['stats']>};
  'storage.breakdown':{threadId:number;breakdown:StorageMeterBreakdown};
  'storage.meters':{threadId:number;totals:[string,number][]};
  'storage.statistics':{threadId:number;report:StorageStatistics};
  'assistant.feed':{threadId:number;snapshot:{body:string;etag:string}};
  'assistant.followupStatus':{threadId:number;status:FeedFollowupStatus};
  'nav.questions':{threadId:number;visible:number[]};
  'nav.read':ReturnType<typeof readNavAggregates>&{threadId:number;ideas?:{count:number;nextSnoozeAt:number}};
  'ping': {
    readonly ok: true;
    readonly threadId: number;
    readonly uptimeMs: number;
    readonly sqliteConnections: number;
    readonly journalMode: string | null;
    readonly queryOnly: boolean;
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
      readonly error: { readonly name: string; readonly message: string; readonly code?: string; readonly statusCode?: number };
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
  const rows = db.prepare('PRAGMA database_list').all() as Array<{ name?: unknown; file?: unknown }>;
  const main = rows.find(row => row.name === 'main');
  if (!main) throw new Error('Missing main SQLite connection');
  const file = typeof main.file === 'string' ? main.file : undefined;
  return isDiskSqlitePath(file) ? file : undefined;
}
