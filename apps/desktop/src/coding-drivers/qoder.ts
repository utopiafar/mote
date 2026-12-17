import { join, resolve } from 'node:path';
import type { CodingProviderDriver } from './types';

function isClaudeStyleHostRow(row: any): boolean {
  const m = row.message;
  return Boolean(
    row.isMeta ||
    row.isCompactSummary ||
    row.isVisibleInTranscriptOnly ||
    row.userType === 'internal' ||
    (row.type === 'user' && Array.isArray(m?.content) && m.content.some((part: any) => part?.type === 'tool_result')),
  );
}

/** Shared decoder for Claude Code and Qoder project JSONL transcripts. */
export function decodeClaudeCompatibleEvent(
  row: any,
  context: Parameters<NonNullable<CodingProviderDriver['decodeEvent']>>[1],
  add: Parameters<NonNullable<CodingProviderDriver['decodeEvent']>>[2],
  events: Parameters<NonNullable<CodingProviderDriver['decodeEvent']>>[3],
  helpers: Parameters<NonNullable<CodingProviderDriver['decodeEvent']>>[5],
  options: { checkQoderOrigin?: boolean } = {},
): void {
  if (typeof row.cwd === 'string') context.cwd = row.cwd;
  if (options.checkQoderOrigin && row.type === 'workspace-directories' && Array.isArray(row.directories) && typeof row.directories[0] === 'string') {
    context.cwd ??= row.directories[0];
  }
  if (typeof row.sessionId === 'string') context.sessionId = row.sessionId;
  if (typeof row.gitBranch === 'string') context.branch = row.gitBranch;
  // Sidechain journals repeat the parent's UUIDs. Do not let a process copy
  // replace the canonical human/final message in the upload outbox.
  if (row.isSidechain || row.agentId) return;
  if (!['user', 'assistant'].includes(row.type) || !row.message) return;
  const m = row.message;
  const qoderSystemOrigin = Boolean(options.checkQoderOrigin && row.origin && typeof row.origin === 'object' && row.origin.kind && row.origin.kind !== 'user');
  const host = isClaudeStyleHostRow(row) || qoderSystemOrigin;
  const hasTools = Array.isArray(m.content) && m.content.some((part: any) => ['tool_use', 'server_tool_use'].includes(part?.type));
  const channel = host ? 'analysis' : !hasTools && ['end_turn', 'stop_sequence'].includes(m.stop_reason) ? 'final' : Array.isArray(m.content) ? 'commentary' : 'unknown';
  add(
    row.type,
    helpers.textParts(row.type === 'assistant' ? (Array.isArray(m.content) ? m.content.filter((part: any) => part?.type === 'text' && typeof part.text === 'string') : []) : m.content),
    undefined,
    row.type === 'assistant' ? channel : undefined,
  );
  if (host) for (const event of events) event.attribution = 'host';
  if (Array.isArray(m.content)) {
    for (const part of m.content) {
      if (part?.type === 'tool_use') add('tool_call', JSON.stringify({ name: part.name, arguments: part.input }), part.id);
      if (part?.type === 'tool_result') add('tool_result', helpers.textParts(part.content), part.tool_use_id);
    }
  }
  for (const event of events) if (typeof row.uuid === 'string' && row.uuid) event.nativeId = row.uuid;
}

export const claudeDriver: CodingProviderDriver = {
  id: 'claude',
  name: 'Claude Code',
  storage: 'directory',
  resolveRoot(home, env) {
    if (env.CLAUDE_CONFIG_DIR) return join(resolve(env.CLAUDE_CONFIG_DIR), 'projects');
    return join(home, '.claude', 'projects');
  },
  decodeEvent(row, context, add, events, _at, helpers) {
    decodeClaudeCompatibleEvent(row, context, add, events, helpers);
  },
};

export const qoderDriver: CodingProviderDriver = {
  id: 'qoder',
  name: 'Qoder',
  storage: 'directory',
  resolveRoot(home, env) {
    if (env.QODER_HOME) return join(resolve(env.QODER_HOME), 'projects');
    return join(home, '.qoder', 'projects');
  },
  shouldSkipRelativePath(relativePath) {
    const parts = relativePath.split('/');
    // Skip nested subagents and Mote's own transient qodercli run workspaces to avoid self-ingestion loops.
    return parts.includes('subagents') || parts.some(part => part.includes('mote-cli-run-'));
  },
  decodeEvent(row, context, add, events, _at, helpers) {
    decodeClaudeCompatibleEvent(row, context, add, events, helpers, { checkQoderOrigin: true });
  },
};
