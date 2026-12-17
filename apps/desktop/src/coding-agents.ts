import type { BuiltinCodingProvider, CodingProvider } from './contracts/sources';
export type { BuiltinCodingProvider, CodingProvider } from './contracts/sources';
import { moteText } from '@mote/shared/i18n';
import { constants } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { createHash } from 'node:crypto';
import type { SourceOptions, SourceScan, ScannedItem } from './source-types';
import { redactSourceText } from './source-types';
import {
  CodingDriverRegistry,
  createDefaultCodingDriverRegistry,
  openCodeDatabasePath as resolveOpenCodeDb,
  codexHistoryDatabasePath as resolveCodexHistoryDb,
  hermesDatabasePath as resolveHermesDb,
  type CodingAbortSignal,
  type CodingCatalogEntry,
  type CodingCheckpoint,
  type CodingContext,
  type CodingDriverHelpers,
  type CodingEvent,
  type CodingEventOrder,
  type CodingFileCursor,
  type CodingFileEntry,
  type CodingOpenCodeCursor,
  type CodingOpenCodeState,
  type CodingProviderDriver,
  type CodingScanLimits,
  type CodingSqliteSessionCursor,
  type CodingSqliteState,
} from './coding-drivers';

export {
  CodingDriverRegistry,
  createDefaultCodingDriverRegistry,
  type CodingCatalogEntry,
  type CodingCheckpoint,
  type CodingContext,
  type CodingDriverHelpers,
  type CodingEvent,
  type CodingEventOrder,
  type CodingFileCursor,
  type CodingFileEntry,
  type CodingOpenCodeCursor,
  type CodingOpenCodeState,
  type CodingProviderDriver,
  type CodingScanLimits,
  type CodingSqliteSessionCursor,
  type CodingSqliteState,
};

export const codingDriverRegistry = createDefaultCodingDriverRegistry();

export const codingProviders: Record<BuiltinCodingProvider, string> = {
  claude: 'Claude Code',
  codex: 'Codex',
  kimi: 'Kimi Code',
  opencode: 'OpenCode',
  antigravity: 'Antigravity',
  qoder: 'Qoder',
  hermes: 'Hermes',
};

export function registerCodingDriver(driver: CodingProviderDriver): void {
  codingDriverRegistry.register(driver);
}

export function hasCodingProvider(provider: string): boolean {
  return codingDriverRegistry.has(provider);
}

export function getCodingDriver(provider: string): CodingProviderDriver {
  const driver = codingDriverRegistry.get(provider);
  if (!driver) throw new Error(moteText("不支持的 Coding Agent"));
  return driver;
}

const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');

const time = (v: unknown): string | undefined => {
  const ms = typeof v === 'number' ? (v > 1e11 ? v : v * 1000) : typeof v === 'string' ? Date.parse(v) : NaN;
  const date = new Date(ms);
  return Number.isFinite(date.getTime()) ? date.toISOString() : undefined;
};

const textParts = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? content
          .flatMap((p: any) =>
            p?.type === 'text' || p?.type === 'input_text' || p?.type === 'output_text'
              ? [String(p.text ?? '')]
              : p?.type === 'image' || p?.type === 'input_image' || p?.type === 'image_url'
                ? ['[image attachment omitted]']
                : [],
          )
          .join('\n')
      : '';

export function openCodeDatabasePath(home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  return resolveOpenCodeDb(home, env);
}

export function codexHistoryDatabasePath(home = homedir(), env: NodeJS.ProcessEnv = process.env): string | undefined {
  return resolveCodexHistoryDb(home, env);
}

export function hermesDatabasePath(home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  return resolveHermesDb(home, env);
}

export function codingRoot(provider: CodingProvider, home = homedir(), env: NodeJS.ProcessEnv = process.env): string {
  return getCodingDriver(provider).resolveRoot(home, env);
}

async function defaultIsAvailable(driver: CodingProviderDriver, rootPath: string): Promise<boolean> {
  if (driver.isAvailable) return driver.isAvailable(rootPath);
  return lstat(rootPath).then(
    stat => {
      if (stat.isSymbolicLink()) return false;
      if (driver.storage === 'file') return stat.isFile();
      if (driver.storage === 'directory') return stat.isDirectory();
      return stat.isDirectory() || stat.isFile();
    },
    () => false,
  );
}

export async function discoverCodingAgents(
  home = homedir(),
  env: NodeJS.ProcessEnv = process.env,
  registry: CodingDriverRegistry = codingDriverRegistry,
): Promise<import('./contracts/sources').CodingAgentDiscovery[]> {
  return Promise.all(
    registry.list().map(async driver => {
      const path = driver.resolveRoot(home, env);
      return {
        provider: driver.id,
        name: driver.name,
        path,
        available: await defaultIsAvailable(driver, path),
      };
    }),
  );
}

function initCheckpoint(previous?: CodingCheckpoint): CodingCheckpoint {
  const checkpoint: CodingCheckpoint = structuredClone(
    previous ?? { version: 3, files: {}, initialized: false, catalog: {}, scanNumber: 0, scanStartedAt: new Date().toISOString() },
  );
  if (checkpoint.version !== 3 || !checkpoint.catalog || !Number.isSafeInteger(checkpoint.scanNumber) || !Number.isFinite(Date.parse(checkpoint.scanStartedAt))) {
    throw Error('Unsupported Coding checkpoint format; reset the source state before scanning');
  }
  return checkpoint;
}

/** Bounded output pieces for one decoded event. Native identity plus the
 * immutable raw-event version stay independent of scan scheduling. */
function codingEventItems(
  driver: Pick<CodingProviderDriver, 'id' | 'name'>,
  context: CodingContext,
  events: CodingEvent[],
  eventHash: string,
  identityPrefix: string,
  itemQueue: 'realtime' | 'history',
  options: SourceOptions,
  signal?: CodingAbortSignal,
): ScannedItem[] {
  const provider = driver.id;
  const sessionId = redactSourceText(context.sessionId, options.redactLiterals).slice(0, 500);
  const parentSessionId =
    context.parentSessionId &&
    sessionId === context.sessionId &&
    redactSourceText(context.parentSessionId, options.redactLiterals) === context.parentSessionId
      ? context.parentSessionId.slice(0, 500)
      : undefined;
  const bodies = events.map(event => {
    const body = redactSourceText(event.text, options.redactLiterals);
    const pieces: string[] = [];
    if (event.launch && sessionId === context.sessionId && [event.launch.childSessionId, event.launch.turnId].every(id => redactSourceText(id, options.redactLiterals) === id)) {
      pieces.push('');
    }
    for (let offset = 0; offset < body.length;) {
      signal?.throwIfAborted();
      let end = Math.min(offset + 8000, body.length);
      if (end < body.length && /[\uD800-\uDBFF]/.test(body[end - 1]!)) end--;
      pieces.push(body.slice(offset, end));
      offset = end;
    }
    return { event, pieces };
  });
  const items: ScannedItem[] = [];
  for (const [eventIndex, { event, pieces }] of bodies.entries()) {
    const identity = event.nativeId ? `${provider}:${context.sessionId}:${event.nativeId}:${eventIndex}` : `${identityPrefix}:${eventIndex}`;
    const eventId = hash(`${identity}:${eventHash}`);
    const cwd = context.cwd ? redactSourceText(context.cwd, options.redactLiterals) : undefined;
    const turnId =
      typeof context.turnId === 'string' && context.turnId
        ? redactSourceText(context.turnId, options.redactLiterals).slice(0, 200)
        : undefined;
    for (const [part, text] of pieces.entries()) {
      items.push({
        externalId: `coding:${provider}:${eventId}:${part}`,
        kind: 'message',
        layer: options.retention === 'reference' ? 'reference' : 'snapshot',
        title: `${driver.name} · ${sessionId.slice(0, 80)} · ${event.role}`,
        text: options.retention === 'reference' ? '' : text,
        mimeType: 'text/plain',
        syncQueue: itemQueue,
        document: {
          contentRole: 'transcript',
          timeBasis: event.at ? 'recorded' : 'unknown',
          recordedAt: event.at,
          coding: {
            version: 1,
            provider,
            sessionId,
            projectIdentity: context.cwd ? 'workspace' : 'session',
            projectKey: hash(context.cwd ?? `${provider}:${context.sessionId}`),
            cwd,
            projectName: cwd ? basename(cwd).slice(0, 400) : undefined,
            repositoryKey: context.repositoryKey,
            branch: context.branch ? redactSourceText(context.branch, options.redactLiterals).slice(0, 500) : undefined,
            eventId,
            role: event.role,
            childSession: context.childSession,
            turnId,
            launch: event.launch,
            ...(event.order ? { order: event.order } : {}),
            ...(event.channel ? { channel: event.channel } : {}),
            ...(event.attribution ? { attribution: event.attribution } : {}),
            callId: event.callId ? redactSourceText(event.callId, options.redactLiterals).slice(0, 500) : undefined,
            parentSessionId,
            parentBeforeEntry: parentSessionId ? context.parentBeforeEntry : undefined,
            part,
            parts: pieces.length,
          },
        },
      });
    }
  }
  return items;
}

const helpers: CodingDriverHelpers = {
  hash,
  time,
  textParts,
  initCheckpoint,
  emitItems: codingEventItems,
  scanJsonlDirectory,
  providerName: (provider) => codingDriverRegistry.get(provider)?.name ?? provider,
};

function decodeWithDriver(driver: CodingProviderDriver, row: any, context: CodingContext, wire = false): CodingEvent[] {
  if (!row || typeof row !== 'object') throw Error('Invalid transcript event');
  if (!driver.decodeEvent) return [];
  const at = time(driver.id === 'opencode' ? row.time_created : row.timestamp ?? row.time ?? row.created_at);
  const events: CodingEvent[] = [];
  const add = (role: CodingEvent['role'], text: string, callId?: string, channel?: unknown) => {
    if (!text) return;
    events.push({
      role,
      text,
      callId,
      at,
      ...(context.entry !== undefined ? { order: { entry: context.entry, event: events.length } } : {}),
      ...(typeof channel === 'string' && channel.length && channel.length <= 64 ? { channel } : {}),
      ...(['user', 'assistant', 'assistant_delta'].includes(role)
        ? { attribution: context.hostSession ? 'host' : role === 'user' ? (driver.isHostEnvelope?.(text) ? 'host' : 'human') : 'agent' }
        : {}),
    });
  };
  driver.decodeEvent(row, context, add, events, at, helpers, wire);
  return events;
}

/** Decode syntax only; no keywords select topics, intent or memory value.
 * Reasoning and host instructions are not conversation evidence. */
export function decodeCodingEvent(provider: CodingProvider, row: any, context: CodingContext, wire = false): CodingEvent[] {
  return decodeWithDriver(getCodingDriver(provider), row, context, wire);
}

async function scanJsonlDirectory(
  driver: CodingProviderDriver,
  rootPath: string,
  options: SourceOptions,
  previous: CodingCheckpoint | undefined,
  signal: CodingAbortSignal | undefined,
  limits: CodingScanLimits,
): Promise<SourceScan> {
  const selected = await lstat(rootPath);
  if (!selected.isDirectory() || selected.isSymbolicLink()) throw Error(moteText("Agent 来源必须是普通目录"));
  const root = await realpath(rootPath);
  const priorScanStartedAt = previous?.scanStartedAt;
  const checkpoint = initCheckpoint(previous);
  for (const cursor of Object.values(checkpoint.files)) {
    if (![cursor.size, cursor.mtimeMs, cursor.ctimeMs].every(Number.isFinite) || typeof cursor.quickHash !== 'string' || cursor.pendingEvent && (!/^[a-f0-9]{64}$/.test(cursor.pendingEvent.hash) || !Number.isSafeInteger(cursor.pendingEvent.nextItem) || cursor.pendingEvent.nextItem < 0)) {
      throw Error('Unsupported Coding cursor format; reset the source state before scanning');
    }
  }
  checkpoint.scanNumber++;
  checkpoint.scanStartedAt = new Date().toISOString();
  const result: SourceScan = { items: [], seen: [], complete: true, skipped: 0, checkpoint, queue: previous?.initialized ? 'realtime' : options.initialSync === 'new_only' ? 'realtime' : 'history' };
  const files: CodingFileEntry[] = [];
  let visited = 0;
  let bytes = 0;
  async function visit(path: string, depth: number): Promise<void> {
    signal?.throwIfAborted();
    if (++visited > 20000 || depth > 12) { result.complete = false; result.skipped++; return; }
    const rel = relative(root, path).split('\\').join('/');
    if (options.excludedPaths.some(p => rel === p || rel.startsWith(p + '/'))) return;
    if (driver.shouldSkipRelativePath?.(rel)) return;
    const info = await lstat(path);
    if (info.isSymbolicLink()) return;
    if (info.isDirectory()) {
      for (const entry of (await readdir(path)).sort()) await visit(join(path, entry), depth + 1);
    } else if (info.isFile() && (driver.matchesFile ? driver.matchesFile(path, rel) : path.endsWith('.jsonl'))) {
      const fileId = `${info.dev}:${info.ino}`;
      const quickHash = hash(`${fileId}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
      files.push({ path, relativePath: rel, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino, fileId, quickHash });
    }
  }
  await visit(root, 0);
  const selectedFiles = driver.selectFiles ? driver.selectFiles(files) : files;
  const cursorIndex = checkpoint.nextFile ? selectedFiles.findIndex(entry => entry.relativePath === checkpoint.nextFile) : -1;
  const rotated = cursorIndex < 0 ? selectedFiles : [...selectedFiles.slice(cursorIndex + 1), ...selectedFiles.slice(0, cursorIndex + 1)];
  const urgent = rotated.filter(entry => {
    const old = checkpoint.files[hash(entry.relativePath)];
    const catalog = checkpoint.catalog[entry.relativePath];
    return !catalog || (priorScanStartedAt !== undefined && entry.mtimeMs >= Date.parse(priorScanStartedAt)) || (old !== undefined && entry.size > old.offset);
  });
  const routine = rotated.filter(entry => !urgent.includes(entry));
  const orderedFiles = [...urgent, ...routine];
  for (const entry of orderedFiles) {
    const path = entry.path;
    signal?.throwIfAborted();
    const rel = entry.relativePath;
    const key = hash(rel);
    const old = checkpoint.files[key];
    if (result.items.length >= limits.items || bytes >= limits.bytes) { result.complete = false; break; }
    let handle;
    const itemStart = result.items.length;
    const seenStart = result.seen.length;
    const isWire = driver.isWireFile ? driver.isWireFile(path) : false;
    try {
      if (await realpath(path) !== path) throw Error('Source path changed');
      handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      const info = await handle.stat();
      if (!info.isFile()) throw Error('Invalid source');
      const read = async (start: number, length: number) => {
        const buffer = Buffer.alloc(length);
        const { bytesRead } = await handle!.read(buffer, 0, length, start);
        return buffer.subarray(0, bytesRead);
      };
      const sessionId = driver.sessionIdFromFile ? driver.sessionIdFromFile(path, rel) : basename(path, '.jsonl');
      let cursor: CodingFileCursor = old ? structuredClone(old) : { offset: 0, anchor: hash(''), ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, quickHash: entry.quickHash, generation: 0, context: { sessionId } };
      if (old && (info.ino !== old.ino || info.size < old.offset || hash(await read(Math.max(0, old.offset - 256), Math.min(old.offset, 256))) !== old.anchor)) {
        cursor = { offset: 0, anchor: hash(''), ino: info.ino, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, quickHash: entry.quickHash, generation: old.generation + 1, context: { sessionId: old.context.sessionId } };
      }
      const itemQueue: 'realtime' | 'history' = old && info.size > old.offset ? 'realtime' : checkpoint.catalog[rel] && priorScanStartedAt && info.mtimeMs >= Date.parse(priorScanStartedAt) ? 'realtime' : checkpoint.initialized ? 'realtime' : 'history';
      if (!checkpoint.initialized && !old && options.initialSync === 'new_only') {
        const header = await read(0, Math.min(info.size, 65536));
        for (const line of header.toString('utf8').split('\n').slice(0, -1)) {
          try { decodeWithDriver(driver, JSON.parse(line), cursor.context, isWire); } catch { break; }
        }
        driver.resetBaselineContext?.(cursor.context);
        let end = info.size;
        cursor.offset = 0;
        while (end > 0) {
          signal?.throwIfAborted();
          const start = Math.max(0, end - 65536);
          const tail = await read(start, end - start);
          const newline = tail.lastIndexOf(10);
          if (newline >= 0) { cursor.offset = start + newline + 1; break; }
          end = start;
        }
      } else if (cursor.offset < info.size) {
        let buffer: Buffer = Buffer.alloc(0);
        let position = cursor.offset;
        const nextLine = async (): Promise<Buffer | undefined> => {
          const chunks: Buffer[] = [];
          let length = 0;
          while (true) {
            signal?.throwIfAborted();
            const newline = buffer.indexOf(10);
            if (newline >= 0) {
              const tail = buffer.subarray(0, newline);
              chunks.push(tail);
              length += tail.length;
              buffer = buffer.subarray(newline + 1);
              return Buffer.concat(chunks, length);
            }
            if (buffer.length) { chunks.push(buffer); length += buffer.length; buffer = Buffer.alloc(0); }
            if (position >= info.size) return undefined;
            buffer = await read(position, Math.min(info.size - position, 65536));
            position += buffer.length;
            if (!buffer.length) return undefined;
          }
        };
        while (cursor.offset < info.size) {
          const raw = await nextLine();
          if (raw === undefined) { result.complete = false; break; }
          const context = { ...structuredClone(cursor.context), entry: cursor.offset };
          let events: CodingEvent[];
          try {
            const row = raw.length ? JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw)) : {};
            events = decodeWithDriver(driver, row, context, isWire);
          } catch {
            result.complete = false;
            result.skipped++;
            break;
          }
          const eventHash = hash(raw);
          if (cursor.pendingEvent && cursor.pendingEvent.hash !== eventHash) { cursor.generation++; delete cursor.pendingEvent; }
          const items = codingEventItems(driver, context, events, eventHash, `${key}:${cursor.generation}:${cursor.offset}`, itemQueue, options, signal);
          let nextItem = cursor.pendingEvent?.nextItem ?? 0;
          if (nextItem > items.length) throw Error('Invalid Coding event continuation');
          const bytesBefore = bytes;
          while (nextItem < items.length) {
            signal?.throwIfAborted();
            if (result.items.length >= limits.items || bytes > bytesBefore && bytes >= limits.bytes) break;
            const item = items[nextItem++]!;
            result.items.push(item);
            result.seen.push(item.externalId);
            bytes += Buffer.byteLength(item.text, 'utf8');
          }
          if (nextItem < items.length) { cursor.pendingEvent = { hash: eventHash, nextItem }; result.complete = false; break; }
          delete cursor.pendingEvent;
          cursor.context = context;
          cursor.offset += raw.length + 1;
          bytes = Math.max(bytes, bytesBefore + raw.length);
          if (result.items.length >= limits.items || bytes >= limits.bytes) { result.complete = false; break; }
        }
      }
      cursor.anchor = hash(await read(Math.max(0, cursor.offset - 256), Math.min(cursor.offset, 256)));
      if (await realpath(path) !== path) throw Error('Source path changed');
      cursor.size = info.size;
      cursor.mtimeMs = info.mtimeMs;
      cursor.ctimeMs = info.ctimeMs;
      cursor.quickHash = entry.quickHash;
      checkpoint.files[key] = cursor;
      checkpoint.nextFile = rel;
      checkpoint.catalog[rel] = { relativePath: rel, fileId: entry.fileId, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, quickHash: entry.quickHash, lastSeenScan: checkpoint.scanNumber, syncState: result.complete ? 'synced' : 'pending' };
    } catch (error) {
      if (signal?.aborted) throw error;
      result.items.splice(itemStart);
      result.seen.splice(seenStart);
      result.complete = false;
      result.skipped++;
    } finally {
      await handle?.close();
    }
  }
  if (result.complete) checkpoint.initialized = true;
  return result;
}

/** Incremental complete-event reader with bounded, durable output-piece turns.
 * Event-piece continuation and the cursor commit atomically with SourceSync's outbox. */
export async function scanCodingAgent(
  rootPath: string,
  provider: CodingProvider,
  options: SourceOptions,
  previous?: CodingCheckpoint,
  signal?: CodingAbortSignal,
  limits: CodingScanLimits = { items: 200, bytes: 4 * 1024 * 1024 },
): Promise<SourceScan> {
  const driver = getCodingDriver(provider);
  if (driver.scan) return driver.scan(rootPath, options, previous, helpers, signal, limits);
  return scanJsonlDirectory(driver, rootPath, options, previous, signal, limits);
}
