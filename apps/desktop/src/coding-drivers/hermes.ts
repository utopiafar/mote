import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { repositoryCandidate } from '../coding-project';
import type { CodingContext, CodingEvent, CodingProviderDriver, CodingSqliteSessionCursor } from './types';
import type { SourceScan } from '../source-types';

function decodeHermesRow(
  row: Record<string, unknown>,
  context: CodingContext,
  add: (role: CodingEvent['role'], text: string, callId?: string, channel?: unknown) => void,
  events: CodingEvent[],
  at: string | undefined,
): void {
  const role = typeof row.role === 'string' ? row.role : '';
  const msgUid = typeof row.message_uid === 'string' && row.message_uid ? row.message_uid : String(row.id ?? '');
  const native = (suffix: string) => msgUid ? `${msgUid}:${suffix}` : undefined;
  const content = typeof row.content === 'string' ? row.content : '';
  const isCompressed = Number(row._compressed_summary ?? 0) === 1;

  if (role === 'system' || isCompressed) {
    if (content) {
      const start = events.length;
      add('user', content);
      for (const ev of events.slice(start)) {
        ev.at = at;
        ev.nativeId = native('host');
        ev.attribution = 'host';
      }
    }
    return;
  }

  if (role === 'user') {
    if (content) {
      const start = events.length;
      add('user', content);
      for (const ev of events.slice(start)) {
        ev.at = at;
        ev.nativeId = native('user');
        if (context.hostSession) ev.attribution = 'host';
      }
    }
    return;
  }

  if (role === 'assistant') {
    let toolCalls: unknown[] = [];
    if (typeof row.tool_calls === 'string' && row.tool_calls.trim()) {
      try {
        const parsed = JSON.parse(row.tool_calls);
        if (Array.isArray(parsed)) toolCalls = parsed;
      } catch { /* ignore malformed tool_calls */ }
    } else if (Array.isArray(row.tool_calls)) {
      toolCalls = row.tool_calls;
    }
    // Never expose `reasoning` or `reasoning_content` as dialogue.
    const finish = typeof row.finish_reason === 'string' ? row.finish_reason : '';
    if (content) {
      const channel = (toolCalls.length > 0 || finish === 'tool_calls')
        ? 'commentary'
        : (finish === 'stop' || finish === 'end_turn' || finish === '')
          ? 'final'
          : 'unknown';
      const start = events.length;
      add('assistant', content, undefined, channel);
      for (const ev of events.slice(start)) {
        ev.at = at;
        ev.nativeId = native('assistant');
      }
    }
    for (const [idx, call] of toolCalls.entries()) {
      if (!call || typeof call !== 'object') continue;
      const c = call as Record<string, any>;
      const callId = typeof c.id === 'string' ? c.id : undefined;
      const start = events.length;
      add('tool_call', JSON.stringify({ name: c.function?.name ?? c.name, arguments: c.function?.arguments ?? c.arguments }), callId);
      for (const ev of events.slice(start)) {
        ev.at = at;
        ev.nativeId = native(`call:${idx}`);
      }
    }
    return;
  }

  if (role === 'tool') {
    if (content) {
      const start = events.length;
      add('tool_result', content, typeof row.tool_call_id === 'string' ? row.tool_call_id : undefined);
      for (const ev of events.slice(start)) {
        ev.at = at;
        ev.nativeId = native('tool');
      }
    }
  }
}

export function hermesDatabasePath(home: string, env: NodeJS.ProcessEnv = process.env): string {
  if (env.HERMES_DB) return resolve(env.HERMES_DB);
  const base = env.HERMES_HOME ? resolve(env.HERMES_HOME) : join(home, '.hermes');
  return join(base, 'state.db');
}

/** Hermes stores sessions and messages in `~/.hermes/state.db`.
 * Read-only, never touches credentials/auth files, skips delegated child sessions. */
export const hermesDriver: CodingProviderDriver = {
  id: 'hermes',
  name: 'Hermes',
  storage: 'file',
  resolveRoot: hermesDatabasePath,
  decodeEvent(row, context, add, events, at) {
    decodeHermesRow(row, context, add, events, at);
  },
  async scan(rootPath, options, previous, helpers, signal, limits): Promise<SourceScan> {
    const selected = await lstat(rootPath);
    if (selected.isSymbolicLink()) throw Error('Hermes database path must not be a symbolic link');
    const root = selected.isFile() ? dirname(await realpath(rootPath)) : selected.isDirectory() ? await realpath(rootPath) : undefined;
    if (!root) throw Error('Hermes database path must be a regular file or directory');
    const databasePath = selected.isFile() ? join(root, basename(rootPath)) : join(root, 'state.db');
    const relativePath = relative(root, databasePath).split('\\').join('/');
    let info;
    try { info = await lstat(databasePath); } catch { throw Error('Hermes session database not found'); }
    if (!info.isFile() || info.isSymbolicLink()) throw Error('Hermes session database not found');
    if (await realpath(databasePath) !== databasePath) throw Error('Source path changed');

    const checkpoint = helpers.initCheckpoint(previous);
    checkpoint.scanNumber++;
    checkpoint.scanStartedAt = new Date().toISOString();
    const result: SourceScan = {
      items: [],
      seen: [],
      complete: true,
      skipped: 0,
      checkpoint,
      queue: previous?.initialized ? 'realtime' : options.initialSync === 'new_only' ? 'realtime' : 'history',
    };
    if (options.excludedPaths.some(p => relativePath === p || relativePath.startsWith(p + '/'))) return result;

    const fileId = `${info.dev}:${info.ino}`;
    const quickHash = helpers.hash(`${fileId}:${info.size}:${info.mtimeMs}:${info.ctimeMs}`);
    checkpoint.sqlite ??= {};
    const existing = checkpoint.sqlite.hermes;
    if (!existing || existing.database.fileId !== fileId) {
      checkpoint.sqlite.hermes = { database: { fileId }, sessions: {} };
      checkpoint.initialized = false;
      result.queue = options.initialSync === 'new_only' ? 'realtime' : 'history';
    }
    const state = checkpoint.sqlite.hermes!;
    const baselined = checkpoint.initialized;
    const itemQueue: 'realtime' | 'history' = baselined ? 'realtime' : 'history';

    let bytes = 0;
    let stopped = false;
    const db = new DatabaseSync(databasePath, { readOnly: true });
    try {
      db.prepare('PRAGMA busy_timeout=2000').get();
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('sessions','messages')").all() as Array<{ name: string }>)
          .map(r => r.name),
      );
      if (!tables.has('sessions') || !tables.has('messages')) throw Error('Unsupported Hermes session database');

      const sessionCols = new Set(
        (db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map(c => c.name),
      );
      const hasHidden = sessionCols.has('hidden');
      const hasRepo = sessionCols.has('git_repo_root');
      const hasBranch = sessionCols.has('git_branch');
      const hasCwd = sessionCols.has('cwd');
      const hasLastAct = sessionCols.has('last_activity_at');
      const sessions = db.prepare(
        `SELECT id, parent_session_id` +
        `${hasCwd ? ', cwd' : ''}${hasBranch ? ', git_branch' : ''}${hasRepo ? ', git_repo_root' : ''}${hasHidden ? ', hidden' : ''} ` +
        `FROM sessions ORDER BY ${hasLastAct ? 'coalesce(last_activity_at, started_at)' : 'started_at'} DESC, id`,
      ).all() as Array<Record<string, unknown>>;

      const msgCols = new Set(
        (db.prepare('PRAGMA table_info(messages)').all() as Array<{ name: string }>).map(c => c.name),
      );
      const hasActive = msgCols.has('active');
      const hasCompressed = msgCols.has('_compressed_summary');
      const hasUid = msgCols.has('message_uid');

      for (const session of sessions) {
        if (stopped) break;
        signal?.throwIfAborted();
        const sessionId = String(session.id ?? '');
        if (!sessionId || session.parent_session_id != null || Number(session.hidden ?? 0) === 1) continue;
        const cwd = typeof session.cwd === 'string' && session.cwd ? session.cwd : undefined;
        const context: CodingContext = {
          sessionId,
          ...(cwd ? { cwd } : {}),
          ...(typeof session.git_branch === 'string' && session.git_branch ? { branch: session.git_branch } : {}),
          ...(typeof session.git_repo_root === 'string' && session.git_repo_root ? { repositoryKey: repositoryCandidate(session.git_repo_root) } : {}),
        };
        const prior = state.sessions[sessionId];
        if (!baselined && !prior && options.initialSync === 'new_only') {
          const max = db.prepare('SELECT coalesce(max(id), 0) AS lastId FROM messages WHERE session_id = ?').get(sessionId) as { lastId: number };
          state.sessions[sessionId] = { lastSeq: Number(max.lastId) };
          continue;
        }
        const cursor: CodingSqliteSessionCursor = prior ? structuredClone(prior) : { lastSeq: 0 };
        const rows = db.prepare(
          `SELECT id, role, content, tool_call_id, tool_calls, timestamp, finish_reason` +
          `${hasCompressed ? ', _compressed_summary' : ''}${hasUid ? ', message_uid' : ''} ` +
          `FROM messages WHERE session_id = ? AND id > ?${hasActive ? ' AND coalesce(active, 1) = 1' : ''} ORDER BY id ASC`,
        ).all(sessionId, cursor.lastSeq) as Array<Record<string, unknown>>;

        let advancedId = cursor.lastSeq;
        for (const row of rows) {
          if (stopped) break;
          signal?.throwIfAborted();
          if (result.items.length >= limits.items || bytes >= limits.bytes) {
            result.complete = false;
            stopped = true;
            break;
          }
          const msgId = Number(row.id);
          if (!Number.isSafeInteger(msgId)) {
            result.complete = false;
            result.skipped++;
            stopped = true;
            break;
          }
          const rowCtx: CodingContext = { ...context, entry: msgId };
          const at = helpers.time(row.timestamp);
          const events: CodingEvent[] = [];
          const add = (role: CodingEvent['role'], text: string, callId?: string, channel?: unknown) => {
            if (!text) return;
            events.push({
              role,
              text,
              callId,
              at,
              order: { entry: msgId, event: events.length },
              ...(typeof channel === 'string' && channel.length && channel.length <= 64 ? { channel } : {}),
              ...(['user', 'assistant', 'assistant_delta'].includes(role) ? { attribution: role === 'user' ? 'human' : 'agent' } : {}),
            });
          };
          decodeHermesRow(row, rowCtx, add, events, at);
          const rowKey = String(row.message_uid ?? msgId);
          const rowHash = helpers.hash(`${rowKey}\0${String(row.role ?? '')}\0${String(row.content ?? '')}\0${String(row.tool_calls ?? '')}`);
          const items = helpers.emitItems(hermesDriver, rowCtx, events, rowHash, `${sessionId}:${rowKey}`, itemQueue, options, signal);
          let nextItem = cursor.continuation?.id === rowKey && cursor.continuation.hash === rowHash ? cursor.continuation.nextItem : 0;
          delete cursor.continuation;
          const bytesBefore = bytes;
          while (nextItem < items.length) {
            signal?.throwIfAborted();
            if (result.items.length >= limits.items || (bytes > bytesBefore && bytes >= limits.bytes)) break;
            const item = items[nextItem++]!;
            result.items.push(item);
            result.seen.push(item.externalId);
            bytes += Buffer.byteLength(item.text, 'utf8');
          }
          if (nextItem < items.length) {
            cursor.continuation = { id: rowKey, hash: rowHash, nextItem };
            result.complete = false;
            stopped = true;
            break;
          }
          advancedId = Math.max(advancedId, msgId);
        }
        cursor.lastSeq = advancedId;
        state.sessions[sessionId] = cursor;
      }
    } finally {
      db.close();
    }

    if (result.complete) checkpoint.initialized = true;
    checkpoint.catalog[relativePath] = {
      relativePath,
      fileId,
      size: info.size,
      mtimeMs: info.mtimeMs,
      ctimeMs: info.ctimeMs,
      quickHash,
      lastSeenScan: checkpoint.scanNumber,
      syncState: result.complete ? 'synced' : 'pending',
    };
    return result;
  },
};
