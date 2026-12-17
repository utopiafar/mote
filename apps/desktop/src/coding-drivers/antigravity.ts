import { lstatSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { CodingProviderDriver } from './types';

function stripAntigravityHostWrappers(text: string): string {
  let value = text.trim();
  for (;;) {
    const tagMatch = /^<(CONTEXT_SUMMARY|SYSTEM_MESSAGE|system_instruction|identity|skills|user_rules)>[\s\S]*?<\/\1>\s*/.exec(value);
    if (tagMatch) {
      value = value.slice(tagMatch[0].length).trimStart();
      continue;
    }
    break;
  }
  const req = /^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>$/.exec(value);
  if (req) value = req[1]!.trim();
  return value;
}

function isAntigravityHostEnvelope(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  return stripAntigravityHostWrappers(trimmed) === '';
}

function directoryExists(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

/** Antigravity stores conversation transcripts at
 * `~/.gemini/antigravity/brain/<conversation-id>/.system_generated/logs/transcript[_full].jsonl`. */
export const antigravityDriver: CodingProviderDriver = {
  id: 'antigravity',
  name: 'Antigravity',
  storage: 'directory',
  resolveRoot(home, env) {
    if (env.ANTIGRAVITY_HOME) {
      const base = resolve(env.ANTIGRAVITY_HOME);
      const brain = join(base, 'brain');
      return directoryExists(brain) ? brain : base;
    }
    return join(home, '.gemini', 'antigravity', 'brain');
  },
  isHostEnvelope: isAntigravityHostEnvelope,
  stripHostEnvelope: stripAntigravityHostWrappers,
  shouldSkipRelativePath(relativePath) {
    const parts = relativePath.split('/');
    return parts.includes('scratch') || parts.includes('tasks') || parts.includes('browser_sandbox');
  },
  matchesFile(filePath, relativePath) {
    const base = basename(filePath);
    if (base !== 'transcript.jsonl' && base !== 'transcript_full.jsonl') return false;
    return relativePath.includes('.system_generated/logs/') || relativePath === base;
  },
  selectFiles(files) {
    // Prefer untruncated transcript_full.jsonl over compact transcript.jsonl when both exist.
    return files.filter(entry =>
      basename(entry.path) === 'transcript_full.jsonl' ||
      !files.some(other => other.path === join(dirname(entry.path), 'transcript_full.jsonl')),
    );
  },
  sessionIdFromFile(_filePath, relativePath) {
    const parts = relativePath.split('/').filter(Boolean);
    const sysIdx = parts.indexOf('.system_generated');
    if (sysIdx >= 1) return parts[sysIdx - 1]!;
    return parts[0]?.replace(/\.jsonl$/, '') || 'antigravity-session';
  },
  decodeEvent(row, context, add, events, at, helpers) {
    const rowType = typeof row.type === 'string' ? row.type : '';
    const source = typeof row.source === 'string' ? row.source : '';
    const stepAt = helpers.time(row.created_at ?? row.timestamp) ?? at;
    const stepId = row.step_index != null ? `step:${String(row.step_index)}` : undefined;

    if (rowType === 'USER_INPUT') {
      const raw = typeof row.content === 'string' ? row.content : helpers.textParts(row.content);
      const explicit = source === 'USER_EXPLICIT';
      const cleaned = explicit ? stripAntigravityHostWrappers(raw) : raw;
      const body = cleaned || raw;
      const start = events.length;
      add('user', body);
      for (const ev of events.slice(start)) {
        ev.at = stepAt;
        ev.nativeId = stepId ? `${stepId}:user` : undefined;
        ev.attribution = !explicit || !cleaned || context.hostSession ? 'host' : 'human';
      }
      return;
    }

    if (rowType === 'PLANNER_RESPONSE') {
      // Never emit `thinking` as dialogue evidence.
      const toolCalls = Array.isArray(row.tool_calls) ? row.tool_calls : [];
      const text = typeof row.content === 'string' ? row.content : helpers.textParts(row.content);
      if (text) {
        const start = events.length;
        add('assistant', text, undefined, toolCalls.length > 0 ? 'commentary' : 'final');
        for (const ev of events.slice(start)) {
          ev.at = stepAt;
          ev.nativeId = stepId ? `${stepId}:assistant` : undefined;
        }
      }
      for (const [idx, call] of toolCalls.entries()) {
        if (!call || typeof call !== 'object') continue;
        const callId = typeof call.id === 'string' ? call.id : undefined;
        const start = events.length;
        add('tool_call', JSON.stringify({ name: call.name ?? call.tool, arguments: call.arguments ?? call.args }), callId);
        for (const ev of events.slice(start)) {
          ev.at = stepAt;
          ev.nativeId = stepId ? `${stepId}:call:${idx}` : undefined;
        }
      }
      return;
    }

    if (rowType === 'GENERIC' || rowType === 'TOOL_RESULT') {
      const text = typeof row.content === 'string'
        ? row.content
        : typeof row.error === 'string'
          ? row.error
          : helpers.textParts(row.content);
      if (text) {
        const start = events.length;
        add('tool_result', text, typeof row.tool_call_id === 'string' ? row.tool_call_id : undefined);
        for (const ev of events.slice(start)) {
          ev.at = stepAt;
          ev.nativeId = stepId ? `${stepId}:result` : undefined;
        }
      }
    }
    // SYSTEM_MESSAGE and CHECKPOINT are host control records; skip them.
  },
};
