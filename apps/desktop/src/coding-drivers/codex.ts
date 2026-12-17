import { lstatSync, readdirSync } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { codingDialogueText, codingHostEnvelope } from '../coding-envelopes';
import { repositoryCandidate } from '../coding-project';
import { codexAttachedParent, codexThreadLaunch } from '../codex-session-links';
import type { CodingContext, CodingEvent, CodingProviderDriver, CodingSqliteSessionCursor } from './types';
import type { SourceScan } from '../source-types';

function findLatestNumberedSqlite(dir: string, prefix: string): string | undefined {
  let entries: string[];
  try { entries = readdirSync(dir); } catch { return undefined; }
  const re = new RegExp(`^${prefix}_(\\d+)\\.sqlite$`);
  let best: { num: number; path: string } | undefined;
  for (const name of entries) {
    const match = re.exec(name);
    if (!match) continue;
    const full = join(dir, name);
    try {
      const st = lstatSync(full);
      if (!st.isFile() || st.isSymbolicLink()) continue;
    } catch { continue; }
    const num = Number(match[1]);
    if (!best || num > best.num) best = { num, path: full };
  }
  return best?.path;
}

export function codexHistoryDatabasePath(home: string, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (env.CODEX_HISTORY_DB) return resolve(env.CODEX_HISTORY_DB);
  const base = env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(home, '.codex');
  return findLatestNumberedSqlite(base, 'thread_history');
}

interface CodexThreadMeta {
  cwd?: string;
  branch?: string;
  repositoryKey?: string;
  parentSessionId?: string;
  hostSession?: boolean;
}

function readCodexStateMeta(dir: string): Map<string, CodexThreadMeta> {
  const map = new Map<string, CodexThreadMeta>();
  const statePath = findLatestNumberedSqlite(dir, 'state');
  if (!statePath) return map;
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(statePath, { readOnly: true });
    db.prepare('PRAGMA busy_timeout=1000').get();
    const hasThreads = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='threads'").get();
    if (!hasThreads) return map;
    const cols = new Set((db.prepare('PRAGMA table_info(threads)').all() as Array<{ name: string }>).map(c => c.name));
    const hasParent = cols.has('attached_thread_parent_id');
    const hasThreadSource = cols.has('thread_source');
    const hasGitOrigin = cols.has('git_origin_url');
    const hasGitBranch = cols.has('git_branch');
    const rows = db.prepare(
      `SELECT id, cwd, source${hasGitBranch ? ', git_branch' : ''}${hasGitOrigin ? ', git_origin_url' : ''}${hasParent ? ', attached_thread_parent_id' : ''}${hasThreadSource ? ', thread_source' : ''} FROM threads`,
    ).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = String(row.id ?? '');
      if (!id) continue;
      let hostSession = false;
      if (typeof row.source === 'string' && row.source.includes('subagent')) hostSession = true;
      if (typeof row.thread_source === 'string' && row.thread_source === 'agent_created_thread') hostSession = true;
      map.set(id, {
        ...(typeof row.cwd === 'string' && row.cwd ? { cwd: row.cwd } : {}),
        ...(typeof row.git_branch === 'string' && row.git_branch ? { branch: row.git_branch } : {}),
        ...(typeof row.git_origin_url === 'string' && row.git_origin_url ? { repositoryKey: repositoryCandidate(row.git_origin_url) } : {}),
        ...(typeof row.attached_thread_parent_id === 'string' && row.attached_thread_parent_id ? { parentSessionId: row.attached_thread_parent_id } : {}),
        ...(hostSession ? { hostSession: true } : {}),
      });
    }
  } catch {
    // State metadata is best-effort enrichment; history DB remains authoritative.
  } finally {
    db?.close();
  }
  return map;
}

function decodeCodexSqliteItem(
  itemType: string,
  item: Record<string, any>,
  isFinalAgentItem: boolean,
  context: CodingContext,
  add: (role: CodingEvent['role'], text: string, callId?: string, channel?: unknown) => void,
  events: CodingEvent[],
  at: string | undefined,
  textParts: (content: unknown) => string,
): void {
  if (context.hostSession) return;
  const kind = itemType || (typeof item.type === 'string' ? item.type : '');
  const itemId = typeof item.id === 'string' ? item.id : undefined;

  if (kind === 'userMessage') {
    const raw = typeof item.text === 'string' ? item.text : textParts(item.content);
    const stripped = codingDialogueText({ role: 'user', provider: 'codex' }, raw);
    const body = stripped || raw;
    if (!body) return;
    const start = events.length;
    add('user', body);
    for (const ev of events.slice(start)) {
      ev.at = at;
      ev.nativeId = itemId;
      ev.attribution = !stripped || codingHostEnvelope('codex', body) ? 'host' : 'human';
    }
    return;
  }

  if (kind === 'agentMessage') {
    const text = typeof item.text === 'string' ? item.text : textParts(item.content);
    if (!text) return;
    const phase = item.phase;
    const channel = isFinalAgentItem || phase === 'final_answer'
      ? 'final'
      : phase === 'commentary' || phase === 'partial_answer'
        ? phase
        : 'unknown';
    const start = events.length;
    add('assistant', text, undefined, channel);
    for (const ev of events.slice(start)) {
      ev.at = at;
      ev.nativeId = itemId;
    }
    return;
  }

  if (kind === 'commandExecution') {
    const callId = itemId;
    add('tool_call', JSON.stringify({ name: 'shell', command: item.command, cwd: item.cwd }), callId);
    if (events.length) { events.at(-1)!.at = at; events.at(-1)!.nativeId = itemId ? `${itemId}:call` : undefined; }
    if (typeof item.aggregatedOutput === 'string' && item.aggregatedOutput) {
      add('tool_result', item.aggregatedOutput, callId);
      events.at(-1)!.at = at;
      events.at(-1)!.nativeId = itemId ? `${itemId}:result` : undefined;
    }
    return;
  }

  if (kind === 'mcpToolCall') {
    const callId = itemId;
    const launch = codexThreadLaunch({ item }, context.sessionId);
    if (launch) {
      events.push({ role: 'tool_result', text: '', at, launch, ...(context.entry !== undefined ? { order: { entry: context.entry, event: 0 } } : {}) });
      return;
    }
    add('tool_call', JSON.stringify({ name: `${item.server ?? 'mcp'}.${item.tool ?? 'call'}`, arguments: item.arguments }), callId);
    if (events.length) { events.at(-1)!.at = at; events.at(-1)!.nativeId = itemId ? `${itemId}:call` : undefined; }
    const out = item.result != null
      ? (typeof item.result === 'string' ? item.result : JSON.stringify(item.result))
      : item.error != null
        ? (typeof item.error === 'string' ? item.error : JSON.stringify(item.error))
        : '';
    if (out) {
      add('tool_result', out, callId);
      events.at(-1)!.at = at;
      events.at(-1)!.nativeId = itemId ? `${itemId}:result` : undefined;
    }
    return;
  }

  if (kind === 'fileChange') {
    add('tool_call', JSON.stringify({ name: 'file_change', changes: item.changes }), itemId);
    if (events.length) { events.at(-1)!.at = at; events.at(-1)!.nativeId = itemId ? `${itemId}:call` : undefined; }
    return;
  }

  if (kind === 'functionCallOutput') {
    const out = typeof item.output === 'string' ? item.output : textParts(item.output) || JSON.stringify(item.output ?? '');
    if (out) {
      add('tool_result', out, itemId);
      events.at(-1)!.at = at;
      events.at(-1)!.nativeId = itemId;
    }
  }
  // reasoning, sleep, contextCompaction, subAgentActivity, webSearch, etc. stay excluded from dialogue.
}

async function scanCodexSqlite(
  databasePath: string,
  root: string,
  options: Parameters<NonNullable<CodingProviderDriver['scan']>>[1],
  previous: Parameters<NonNullable<CodingProviderDriver['scan']>>[2],
  helpers: Parameters<NonNullable<CodingProviderDriver['scan']>>[3],
  signal: Parameters<NonNullable<CodingProviderDriver['scan']>>[4],
  limits: Parameters<NonNullable<CodingProviderDriver['scan']>>[5],
): Promise<SourceScan> {
  const info = await lstat(databasePath);
  if (!info.isFile() || info.isSymbolicLink()) throw Error('Codex history database not found');
  if (await realpath(databasePath) !== databasePath) throw Error('Source path changed');
  const relativePath = relative(root, databasePath).split('\\').join('/');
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
  const existing = checkpoint.sqlite.codex;
  if (!existing || existing.database.fileId !== fileId) {
    checkpoint.sqlite.codex = { database: { fileId }, sessions: {} };
    checkpoint.initialized = false;
    result.queue = options.initialSync === 'new_only' ? 'realtime' : 'history';
  }
  const state = checkpoint.sqlite.codex!;
  const baselined = checkpoint.initialized;
  const itemQueue: 'realtime' | 'history' = baselined ? 'realtime' : 'history';
  const metaMap = readCodexStateMeta(dirname(databasePath));

  let bytes = 0;
  let stopped = false;
  const db = new DatabaseSync(databasePath, { readOnly: true });
  try {
    db.prepare('PRAGMA busy_timeout=2000').get();
    const tables = new Set(
      (db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('thread_items','thread_turns')").all() as Array<{ name: string }>)
        .map(r => r.name),
    );
    if (!tables.has('thread_items')) throw Error('Unsupported Codex history database');

    const finalByThread = new Map<string, Set<string>>();
    if (tables.has('thread_turns')) {
      const turns = db.prepare('SELECT thread_id, final_agent_item_id FROM thread_turns WHERE final_agent_item_id IS NOT NULL').all() as Array<{ thread_id: string; final_agent_item_id: string }>;
      for (const t of turns) {
        let set = finalByThread.get(t.thread_id);
        if (!set) { set = new Set(); finalByThread.set(t.thread_id, set); }
        set.add(t.final_agent_item_id);
      }
    }

    const threadIds = (db.prepare(
      'SELECT thread_id, max(rollout_ordinal) AS maxOrd FROM thread_items GROUP BY thread_id ORDER BY max(created_at_ms) DESC, thread_id',
    ).all() as Array<{ thread_id: string; maxOrd: number }>);

    for (const thread of threadIds) {
      if (stopped) break;
      signal?.throwIfAborted();
      const threadId = String(thread.thread_id ?? '');
      if (!threadId) continue;
      const meta = metaMap.get(threadId);
      if (meta?.hostSession) continue;
      const prior = state.sessions[threadId];
      if (!baselined && !prior && options.initialSync === 'new_only') {
        state.sessions[threadId] = { lastSeq: Number(thread.maxOrd ?? 0) };
        continue;
      }
      const cursor: CodingSqliteSessionCursor = prior ? structuredClone(prior) : { lastSeq: -1 };
      const rows = db.prepare(
        'SELECT turn_id, item_id, rollout_ordinal, created_at_ms, item_type, item_json FROM thread_items WHERE thread_id = ? AND rollout_ordinal > ? ORDER BY rollout_ordinal ASC, item_id ASC',
      ).all(threadId, cursor.lastSeq) as Array<Record<string, unknown>>;
      const finals = finalByThread.get(threadId);
      let advancedOrd = cursor.lastSeq;
      for (const row of rows) {
        if (stopped) break;
        signal?.throwIfAborted();
        if (result.items.length >= limits.items || bytes >= limits.bytes) {
          result.complete = false;
          stopped = true;
          break;
        }
        const ordinal = Number(row.rollout_ordinal);
        const itemId = String(row.item_id ?? '');
        const turnId = String(row.turn_id ?? '');
        let parsed: Record<string, any>;
        try { parsed = JSON.parse(String(row.item_json ?? '{}')); } catch {
          result.complete = false;
          result.skipped++;
          stopped = true;
          break;
        }
        const rowCtx: CodingContext = {
          sessionId: threadId,
          entry: ordinal,
          turnId: turnId || undefined,
          cwd: meta?.cwd,
          branch: meta?.branch,
          repositoryKey: meta?.repositoryKey,
          parentSessionId: meta?.parentSessionId,
          ...(meta?.parentSessionId ? { childSession: true } : {}),
        };
        const at = helpers.time(row.created_at_ms);
        const events: CodingEvent[] = [];
        const add = (role: CodingEvent['role'], text: string, callId?: string, channel?: unknown) => {
          if (!text) return;
          events.push({
            role,
            text,
            callId,
            at,
            order: { entry: ordinal, event: events.length },
            ...(typeof channel === 'string' && channel.length && channel.length <= 64 ? { channel } : {}),
            ...(['user', 'assistant', 'assistant_delta'].includes(role) ? { attribution: role === 'user' ? 'human' : 'agent' } : {}),
          });
        };
        decodeCodexSqliteItem(String(row.item_type ?? ''), parsed, Boolean(finals?.has(itemId)), rowCtx, add, events, at, helpers.textParts);
        const rowHash = helpers.hash(`${threadId}\0${turnId}\0${itemId}\0${String(row.item_json ?? '')}`);
        const items = helpers.emitItems(codexDriver, rowCtx, events, rowHash, `${threadId}:${itemId}`, itemQueue, options, signal);
        let nextItem = cursor.continuation?.id === itemId && cursor.continuation.hash === rowHash ? cursor.continuation.nextItem : 0;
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
          cursor.continuation = { id: itemId, hash: rowHash, nextItem };
          result.complete = false;
          stopped = true;
          break;
        }
        advancedOrd = Math.max(advancedOrd, ordinal);
      }
      cursor.lastSeq = advancedOrd;
      state.sessions[threadId] = cursor;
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
}

/** Codex driver supporting both modern SQLite (`thread_history_*.sqlite` + `state_*.sqlite`)
 * and legacy JSONL rollout logs (`~/.codex/sessions/*.jsonl`). */
export const codexDriver: CodingProviderDriver = {
  id: 'codex',
  name: 'Codex',
  storage: 'auto',
  resolveRoot(home, env) {
    if (env.CODEX_HISTORY_DB) return resolve(env.CODEX_HISTORY_DB);
    const base = env.CODEX_HOME ? resolve(env.CODEX_HOME) : join(home, '.codex');
    if (findLatestNumberedSqlite(base, 'thread_history')) return base;
    return join(base, 'sessions');
  },
  isHostEnvelope: (text) => codingHostEnvelope('codex', text),
  stripHostEnvelope: (text) => codingDialogueText({ role: 'user', provider: 'codex' }, text),
  decodeEvent(row, context, add, events, at, helpers) {
    const p = row.payload;
    if (row.type === 'session_meta' && p) {
      context.sessionId = String(p.id ?? p.session_id ?? context.sessionId);
      context.cwd = typeof p.cwd === 'string' ? p.cwd : context.cwd;
      const attachment = codexAttachedParent(p, context.sessionId);
      context.parentSessionId = attachment?.id ?? (typeof p.parent_thread_id === 'string' ? p.parent_thread_id : undefined);
      context.parentBeforeEntry = attachment?.beforeEntry;
      context.childSession = p.thread_source === 'agent_created_thread' || p.attached_thread === true || context.parentSessionId ? true : undefined;
      context.hostSession = Boolean(p.source && typeof p.source === 'object' && p.source.subagent);
      context.repositoryKey = repositoryCandidate(p.git?.repository_url);
      context.branch = typeof p.git?.branch === 'string' ? p.git.branch : undefined;
    }
    if (context.hostSession) return;
    if (row.type === 'event_msg' && p?.type === 'task_started') {
      context.turnId = p.turn_id;
      context.finalEmitted = false;
      context.lastAssistantHash = undefined;
    }
    if (row.type === 'event_msg') {
      const launch = codexThreadLaunch(p, context.sessionId);
      if (launch) {
        events.push({ role: 'tool_result', text: '', at, launch, ...(context.entry !== undefined ? { order: { entry: context.entry, event: 0 } } : {}) });
        return;
      }
    }
    if (row.type === 'event_msg' && p?.type === 'task_complete' && !context.finalEmitted && typeof p.last_agent_message === 'string') {
      if (helpers.hash(p.last_agent_message) !== context.lastAssistantHash) add('assistant', p.last_agent_message, undefined, 'final');
      context.finalEmitted = true;
      for (const event of events) event.nativeId = String(p.turn_id ?? context.turnId ?? '') || undefined;
      return;
    }
    if (row.type !== 'response_item' || !p) return;
    if (p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
      const channel = p.role === 'assistant'
        ? (p.phase == null ? p.channel ?? 'unknown' : p.phase === 'final_answer' ? 'final' : ['commentary', 'partial_answer'].includes(p.phase) ? p.phase : 'unknown')
        : p.channel;
      let content = p.content;
      if (p.role === 'user') {
        const provenance = p.internal_chat_message_metadata_passthrough;
        const items = provenance?.content_item_metadata;
        if (Array.isArray(content) && Array.isArray(items) && items.length === content.length && items.every((item: any) => typeof item?.provenance?.type === 'string')) {
          content = content.filter((_: unknown, index: number) => items[index].provenance.type === 'user');
        } else if (context.parentBeforeEntry !== undefined && !context.turnId && provenance) {
          return;
        }
      }
      add(p.role, helpers.textParts(content), undefined, channel);
      if (p.role === 'assistant' && ['commentary', 'partial_answer', 'final'].includes(channel) && events.length) {
        context.lastAssistantHash = helpers.hash(events.at(-1)!.text);
      }
      if (channel === 'final') context.finalEmitted = true;
    }
    if (['function_call', 'custom_tool_call'].includes(p.type)) {
      add('tool_call', JSON.stringify({ name: p.name, arguments: p.arguments ?? p.input }), p.call_id);
    }
    if (['function_call_output', 'custom_tool_call_output'].includes(p.type)) {
      add('tool_result', typeof p.output === 'string' ? p.output : Array.isArray(p.output) ? helpers.textParts(p.output) || JSON.stringify(p.output) : JSON.stringify(p.output ?? ''), p.call_id);
    }
    for (const event of events) if (typeof p.id === 'string' && p.id) event.nativeId = p.id;
  },
  async scan(rootPath, options, previous, helpers, signal, limits) {
    const selected = await lstat(rootPath);
    if (selected.isSymbolicLink()) throw Error('Codex source path must not be a symbolic link');
    if (selected.isFile()) {
      const real = await realpath(rootPath);
      return scanCodexSqlite(real, dirname(real), options, previous, helpers, signal, limits);
    }
    if (selected.isDirectory()) {
      const real = await realpath(rootPath);
      const historyDb = findLatestNumberedSqlite(real, 'thread_history');
      if (historyDb) {
        return scanCodexSqlite(historyDb, real, options, previous, helpers, signal, limits);
      }
    }
    return helpers.scanJsonlDirectory(codexDriver, rootPath, options, previous, signal, limits);
  },
};
