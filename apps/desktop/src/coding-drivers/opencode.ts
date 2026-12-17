import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { CodingContext, CodingEvent, CodingOpenCodeCursor, CodingProviderDriver } from './types';
import type { SourceScan } from '../source-types';

export function openCodeDatabasePath(home: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.OPENCODE_DB) return resolve(env.OPENCODE_DB);
  const data = env.OPENCODE_DATA_HOME
    ? resolve(env.OPENCODE_DATA_HOME)
    : env.XDG_DATA_HOME
      ? join(resolve(env.XDG_DATA_HOME), 'opencode')
      : join(home, '.local/share/opencode');
  return join(data, 'opencode.db');
}

function decodeOpenCodeRow(
  row: any,
  add: (role: CodingEvent['role'], text: string, callId?: string, channel?: unknown) => void,
  events: CodingEvent[],
  at: string | undefined,
  helpers: { time(v: unknown): string | undefined; textParts(v: unknown): string },
): void {
  const data = row.data;
  if (!data || typeof data !== 'object') return;
  const messageId = typeof row.id === 'string' ? row.id : '';
  const native = (suffix: string) => messageId ? `${messageId}:${suffix}` : undefined;
  if (['user', 'system', 'synthetic'].includes(row.type) && typeof data.text === 'string') {
    add('user', data.text);
    if (events.length) {
      events.at(-1)!.nativeId = native('text');
      if (row.type !== 'user') events.at(-1)!.attribution = 'host';
    }
  }
  if (row.type === 'assistant') {
    const content = Array.isArray(data.content) ? data.content : [];
    const hasTools = content.some((part: any) => part?.type === 'tool');
    for (const [index, part] of content.entries()) {
      if (part?.type === 'text' && typeof part.text === 'string' && part.text) {
        add('assistant', part.text, undefined, hasTools ? 'commentary' : data.finish === 'stop' ? 'final' : data.time?.completed != null ? 'commentary' : 'unknown');
        events.at(-1)!.at = helpers.time(part.time?.created) ?? at;
        events.at(-1)!.nativeId = native(`${index}:text`);
      }
      if (part?.type === 'tool') {
        const state = part.state && typeof part.state === 'object' ? part.state : {};
        const callId = typeof part.id === 'string' ? part.id : undefined;
        add('tool_call', JSON.stringify({ name: part.name, arguments: state.input }), callId);
        events.at(-1)!.at = helpers.time(part.time?.created) ?? at;
        events.at(-1)!.nativeId = native(`${index}:call`);
        if (state.status !== 'running') {
          const output = helpers.textParts(state.content) || (typeof state.error?.message === 'string' ? state.error.message : state.error ? JSON.stringify(state.error) : '');
          if (output) {
            add('tool_result', output, callId);
            events.at(-1)!.at = helpers.time(state.time?.completed) ?? helpers.time(part.time?.completed) ?? helpers.time(part.time?.created) ?? at;
            events.at(-1)!.nativeId = native(`${index}:result`);
          }
        }
      }
    }
  }
}

export const openCodeDriver: CodingProviderDriver = {
  id: 'opencode',
  name: 'OpenCode',
  storage: 'file',
  resolveRoot: openCodeDatabasePath,
  decodeEvent(row, _context, add, events, at, helpers) {
    decodeOpenCodeRow(row, add, events, at, helpers);
  },
  async scan(rootPath, options, previous, helpers, signal, limits): Promise<SourceScan> {
    const selected = await lstat(rootPath);
    if (selected.isSymbolicLink()) throw Error('OpenCode database path must not be a symbolic link');
    const root = selected.isFile() ? dirname(await realpath(rootPath)) : selected.isDirectory() ? await realpath(rootPath) : undefined;
    if (!root) throw Error('OpenCode database path must be a regular file or directory');
    const databasePath = selected.isFile() ? join(root, basename(rootPath)) : join(root, 'opencode.db');
    const relativePath = relative(root, databasePath).split('\\').join('/');
    let info;
    try { info = await lstat(databasePath); } catch { throw Error('OpenCode session database not found'); }
    if (!info.isFile() || info.isSymbolicLink()) throw Error('OpenCode session database not found');
    if (await realpath(databasePath) !== databasePath) throw Error('Source path changed');
    const checkpoint = helpers.initCheckpoint(previous);
    if (checkpoint.opencode) {
      if (!checkpoint.opencode.database || typeof checkpoint.opencode.database.fileId !== 'string' || !checkpoint.opencode.sessions || typeof checkpoint.opencode.sessions !== 'object') {
        throw Error('Unsupported Coding checkpoint format; reset the source state before scanning');
      }
      for (const [id, cursor] of Object.entries(checkpoint.opencode.sessions)) {
        if (!id || !cursor || ![cursor.lastSeq, cursor.lastUpdated].every(Number.isSafeInteger) || !Array.isArray(cursor.incomplete) || cursor.incomplete.some(value => typeof value !== 'string') || cursor.continuation && (typeof cursor.continuation.id !== 'string' || typeof cursor.continuation.hash !== 'string' || !Number.isSafeInteger(cursor.continuation.nextItem) || cursor.continuation.nextItem < 0)) {
          throw Error('Unsupported Coding cursor format; reset the source state before scanning');
        }
      }
    }
    checkpoint.scanNumber++;
    checkpoint.scanStartedAt = new Date().toISOString();
    const result: SourceScan = { items: [], seen: [], complete: true, skipped: 0, checkpoint, queue: previous?.initialized ? 'realtime' : options.initialSync === 'new_only' ? 'realtime' : 'history' };
    if (options.excludedPaths.some(path => relativePath === path || relativePath.startsWith(path + '/'))) return result;
    const fileId = `${info.dev}:${info.ino}`;
    const quickHash = helpers.hash(`${fileId}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
    if (!checkpoint.opencode || checkpoint.opencode.database.fileId !== fileId) {
      checkpoint.opencode = { database: { fileId }, sessions: {} };
      checkpoint.initialized = false;
      result.queue = options.initialSync === 'new_only' ? 'realtime' : 'history';
    }
    const state = checkpoint.opencode!;
    const baselined = checkpoint.initialized;
    const itemQueue: 'realtime' | 'history' = baselined ? 'realtime' : 'history';
    let bytes = 0;
    let stopped = false;
    const database = new DatabaseSync(databasePath, { readOnly: true });
    try {
      database.prepare('PRAGMA busy_timeout=2000').get();
      const tables = new Set((database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('session_v2','session_message')").all() as Array<{ name: string }>).map(row => row.name));
      if (!tables.has('session_v2') || !tables.has('session_message')) throw Error('Unsupported OpenCode session database');
      const sessions = database.prepare('SELECT id,parent_id,directory,time_created,time_updated FROM session_v2 ORDER BY time_updated DESC,id').all() as Array<Record<string, unknown>>;
      for (const session of sessions) {
        if (stopped) break;
        signal?.throwIfAborted();
        const sessionId = String(session.id ?? '');
        if (!sessionId || session.parent_id != null) continue;
        const context: CodingContext = { sessionId, ...(typeof session.directory === 'string' && session.directory ? { cwd: session.directory } : {}) };
        const prior = state.sessions[sessionId];
        if (!baselined && !prior && options.initialSync === 'new_only') {
          const max = database.prepare('SELECT coalesce(max(seq),0) AS lastSeq,coalesce(max(time_updated),0) AS lastUpdated FROM session_message WHERE session_id=?').get(sessionId) as { lastSeq: number; lastUpdated: number };
          state.sessions[sessionId] = { lastSeq: Number(max.lastSeq), lastUpdated: Number(max.lastUpdated), incomplete: [] };
          continue;
        }
        const cursor: CodingOpenCodeCursor = prior ? structuredClone(prior) : { lastSeq: 0, lastUpdated: 0, incomplete: [] };
        const pending = cursor.incomplete.slice(0, 200);
        const marks = pending.map(() => '?').join(',');
        const rows = database.prepare(`SELECT id,type,seq,time_created,time_updated,data FROM session_message WHERE session_id=? AND type IN ('user','assistant','system','synthetic') AND (seq>? OR time_updated>?${marks ? ` OR id IN (${marks})` : ''}) ORDER BY seq,time_created,id`)
          .all(sessionId, cursor.lastSeq, cursor.lastUpdated, ...pending) as Array<Record<string, unknown>>;
        const present = new Set(rows.map(row => String(row.id ?? '')));
        cursor.incomplete = cursor.incomplete.filter(id => present.has(id));
        if (cursor.continuation && !present.has(cursor.continuation.id)) delete cursor.continuation;
        let advancedSeq = cursor.lastSeq;
        let advancedUpdated = cursor.lastUpdated;
        for (const row of rows) {
          if (stopped) break;
          signal?.throwIfAborted();
          if (result.items.length >= limits.items || bytes >= limits.bytes) { result.complete = false; stopped = true; break; }
          const messageId = String(row.id ?? '');
          const type = String(row.type ?? '');
          const seq = Number(row.seq);
          const updated = Number(row.time_updated);
          if (!Number.isSafeInteger(seq) || !Number.isFinite(updated)) { result.complete = false; result.skipped++; stopped = true; break; }
          let data: any;
          try { data = JSON.parse(String(row.data)); } catch { result.complete = false; result.skipped++; stopped = true; break; }
          if (type === 'assistant' && data?.time?.completed == null) {
            if (!cursor.incomplete.includes(messageId)) cursor.incomplete.push(messageId);
            advancedSeq = Math.max(advancedSeq, seq);
            advancedUpdated = Math.max(advancedUpdated, updated);
            result.complete = false;
            continue;
          }
          const rowHash = helpers.hash(`${messageId}\0${String(row.data)}`);
          let nextItem = 0;
          if (cursor.continuation?.id === messageId) { nextItem = cursor.continuation.hash === rowHash ? cursor.continuation.nextItem : 0; delete cursor.continuation; }
          const rowCtx: CodingContext = { ...context, entry: seq };
          const at = helpers.time(row.time_created);
          const events: CodingEvent[] = [];
          const add = (role: CodingEvent['role'], text: string, callId?: string, channel?: unknown) => {
            if (!text) return;
            events.push({
              role,
              text,
              callId,
              at,
              order: { entry: seq, event: events.length },
              ...(typeof channel === 'string' && channel.length && channel.length <= 64 ? { channel } : {}),
              ...(['user', 'assistant', 'assistant_delta'].includes(role) ? { attribution: role === 'user' ? 'human' : 'agent' } : {}),
            });
          };
          decodeOpenCodeRow({ id: messageId, type, seq, time_created: row.time_created, time_updated: row.time_updated, data }, add, events, at, helpers);
          const items = helpers.emitItems(openCodeDriver, context, events, rowHash, `${sessionId}:${messageId}`, itemQueue, options, signal);
          if (nextItem > items.length) { result.complete = false; result.skipped++; stopped = true; break; }
          const bytesBefore = bytes;
          while (nextItem < items.length) {
            signal?.throwIfAborted();
            if (result.items.length >= limits.items || bytes > bytesBefore && bytes >= limits.bytes) break;
            const item = items[nextItem++]!;
            result.items.push(item);
            result.seen.push(item.externalId);
            bytes += Buffer.byteLength(item.text, 'utf8');
          }
          if (nextItem < items.length) { cursor.continuation = { id: messageId, hash: rowHash, nextItem }; result.complete = false; stopped = true; break; }
          cursor.incomplete = cursor.incomplete.filter(id => id !== messageId);
          advancedSeq = Math.max(advancedSeq, seq);
          advancedUpdated = Math.max(advancedUpdated, updated);
          if (result.items.length >= limits.items || bytes >= limits.bytes) { result.complete = false; stopped = true; break; }
        }
        cursor.lastSeq = advancedSeq;
        cursor.lastUpdated = advancedUpdated;
        state.sessions[sessionId] = cursor;
        if (stopped) break;
      }
    } finally {
      database.close();
    }
    if (result.complete) checkpoint.initialized = true;
    checkpoint.catalog[relativePath] = { relativePath, fileId, size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, quickHash, lastSeenScan: checkpoint.scanNumber, syncState: result.complete ? 'synced' : 'pending' };
    return result;
  },
};
