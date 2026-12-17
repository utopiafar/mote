import type { CodingEvidence } from '@mote/shared';
import type { CodingProvider } from '../contracts/sources';
import type { SourceOptions, SourceScan, ScannedItem } from '../source-types';

export type CodingEventOrder = NonNullable<CodingEvidence['order']>;

export interface CodingContext {
  entry?: number;
  sessionId: string;
  cwd?: string;
  repositoryKey?: string;
  branch?: string;
  parentSessionId?: string;
  parentBeforeEntry?: number;
  childSession?: true;
  callId?: string;
  hostSession?: boolean;
  turnId?: string;
  finalEmitted?: boolean;
  lastAssistantHash?: string;
  kimiText?: string;
  kimiAt?: string;
  kimiOrder?: CodingEventOrder;
  kimiToolStep?: boolean;
  kimiHostTurn?: boolean;
  kimiCodeTurnId?: string;
  kimiStepId?: string;
  kimiStepClosed?: boolean;
  kimiParts?: string[];
  kimiCompacting?: boolean;
}

export interface CodingEvent {
  role: 'user' | 'assistant' | 'tool_call' | 'tool_result' | 'assistant_delta' | 'tool_call_delta';
  text: string;
  callId?: string;
  at?: string;
  channel?: string;
  nativeId?: string;
  order?: CodingEventOrder;
  attribution?: CodingEvidence['attribution'];
  launch?: CodingEvidence['launch'];
}

export interface CodingFileCursor {
  offset: number;
  anchor: string;
  ino: number;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  quickHash: string;
  generation: number;
  context: CodingContext;
  pendingEvent?: { hash: string; nextItem: number };
}

export interface CodingCatalogEntry {
  relativePath: string;
  fileId: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  quickHash: string;
  contentHash?: string;
  lastSeenScan: number;
  syncState: 'pending' | 'synced' | 'error';
}

export interface CodingOpenCodeCursor {
  lastSeq: number;
  lastUpdated: number;
  incomplete: string[];
  continuation?: { id: string; hash: string; nextItem: number };
}

export interface CodingOpenCodeState {
  database: { fileId: string };
  sessions: Record<string, CodingOpenCodeCursor>;
}

export interface CodingSqliteSessionCursor {
  lastSeq: number;
  lastUpdated?: number;
  incomplete?: string[];
  continuation?: { id: string; hash: string; nextItem: number };
}

export interface CodingSqliteState {
  database: { fileId: string };
  sessions: Record<string, CodingSqliteSessionCursor>;
}

export interface CodingCheckpoint {
  version: 3;
  files: Record<string, CodingFileCursor>;
  initialized: boolean;
  catalog: Record<string, CodingCatalogEntry>;
  scanNumber: number;
  scanStartedAt: string;
  nextFile?: string;
  opencode?: CodingOpenCodeState;
  sqlite?: Record<string, CodingSqliteState>;
}

export interface CodingFileEntry {
  path: string;
  relativePath: string;
  size: number;
  mtimeMs: number;
  ctimeMs: number;
  ino: number;
  fileId: string;
  quickHash: string;
}

export interface CodingScanLimits {
  items: number;
  bytes: number;
}

export type CodingAbortSignal = Pick<AbortSignal, 'aborted' | 'throwIfAborted'>;

export type CodingEventAdder = (
  role: CodingEvent['role'],
  text: string,
  callId?: string,
  channel?: unknown,
) => void;

export interface CodingDriverHelpers {
  hash(value: string | Buffer): string;
  time(value: unknown): string | undefined;
  textParts(content: unknown): string;
  initCheckpoint(previous?: CodingCheckpoint): CodingCheckpoint;
  emitItems(
    driver: Pick<CodingProviderDriver, 'id' | 'name'>,
    context: CodingContext,
    events: CodingEvent[],
    eventHash: string,
    identityPrefix: string,
    itemQueue: 'realtime' | 'history',
    options: SourceOptions,
    signal?: CodingAbortSignal,
  ): ScannedItem[];
  scanJsonlDirectory(
    driver: CodingProviderDriver,
    rootPath: string,
    options: SourceOptions,
    previous: CodingCheckpoint | undefined,
    signal: CodingAbortSignal | undefined,
    limits: CodingScanLimits,
  ): Promise<SourceScan>;
  providerName(provider: CodingProvider): string;
}

export interface CodingProviderDriver {
  readonly id: string;
  readonly name: string;
  /** Expected root filesystem node kind for discovery. `'auto'` accepts a regular directory or regular file. */
  readonly storage: 'directory' | 'file' | 'auto';
  resolveRoot(home: string, env: NodeJS.ProcessEnv): string;
  isAvailable?(rootPath: string): Promise<boolean>;
  isHostEnvelope?(text: string): boolean;
  stripHostEnvelope?(text: string): string;
  isWireFile?(filePath: string): boolean;
  shouldSkipRelativePath?(relativePath: string): boolean;
  matchesFile?(filePath: string, relativePath: string): boolean;
  selectFiles?(files: readonly CodingFileEntry[]): CodingFileEntry[];
  sessionIdFromFile?(filePath: string, relativePath: string): string;
  resetBaselineContext?(context: CodingContext): void;
  decodeEvent?(
    row: any,
    context: CodingContext,
    add: CodingEventAdder,
    events: CodingEvent[],
    at: string | undefined,
    helpers: CodingDriverHelpers,
    wire?: boolean,
  ): void;
  scan?(
    rootPath: string,
    options: SourceOptions,
    previous: CodingCheckpoint | undefined,
    helpers: CodingDriverHelpers,
    signal: CodingAbortSignal | undefined,
    limits: CodingScanLimits,
  ): Promise<SourceScan>;
}
