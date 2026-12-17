import { lstatSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { CodingProviderDriver } from './types';

function isDirectory(path: string): boolean {
  try { return lstatSync(path).isDirectory(); } catch { return false; }
}

export const kimiDriver: CodingProviderDriver = {
  id: 'kimi',
  name: 'Kimi Code',
  storage: 'directory',
  resolveRoot(home, env) {
    if (env.KIMI_CODE_HOME) return join(resolve(env.KIMI_CODE_HOME), 'sessions');
    const current = join(home, '.kimi-code', 'sessions');
    const cli = join(home, '.kimi', 'sessions');
    return isDirectory(current) || !isDirectory(cli) ? current : cli;
  },
  isWireFile: (filePath) => basename(filePath) === 'wire.jsonl',
  shouldSkipRelativePath: (rel) => rel.split('/').includes('subagents') || /\/agents\/(?!main(?:\/|$))[^/]+(?:\/|$)/.test('/' + rel),
  matchesFile: (filePath) => ['wire.jsonl', 'context.jsonl'].includes(basename(filePath)),
  selectFiles(files) {
    // A wire journal survives context compaction. Never ingest both representations.
    return files.filter(entry =>
      basename(entry.path) === 'wire.jsonl' ||
      !files.some(other => other.path === join(dirname(entry.path), 'wire.jsonl')),
    );
  },
  sessionIdFromFile(filePath) {
    const parent = dirname(filePath);
    return basename(parent) === 'main' && basename(dirname(parent)) === 'agents'
      ? basename(dirname(dirname(parent)))
      : basename(parent);
  },
  resetBaselineContext(context) {
    context.kimiText = '';
    context.kimiAt = undefined;
    context.kimiOrder = undefined;
    context.kimiHostTurn = true;
    context.kimiStepId = undefined;
    context.kimiParts = [];
  },
  decodeEvent(row, context, add, events, at, helpers, wire = false) {
    const clearKimiText = () => { context.kimiText = ''; context.kimiAt = undefined; context.kimiOrder = undefined; };
    const flushKimiText = (channel: 'commentary' | 'final') => {
      if (context.kimiText) {
        add('assistant', context.kimiText, undefined, channel);
        const event = events.at(-1)!;
        event.at = context.kimiAt ?? at;
        event.order = context.kimiOrder;
        if (context.kimiHostTurn) event.attribution = 'host';
        if (context.kimiStepId && context.kimiOrder) event.nativeId = `${context.kimiStepId}:text:${context.kimiOrder.entry}`;
      }
      clearKimiText();
    };
    const appendKimiText = (text: string, recordedAt = at) => {
      add('assistant_delta', text, undefined, 'commentary');
      if (!text) return;
      const event = events.at(-1)!;
      event.at = recordedAt;
      if (context.kimiHostTurn) event.attribution = 'host';
      context.kimiAt ??= recordedAt;
      context.kimiOrder ??= event.order;
      context.kimiText = (context.kimiText ?? '') + text;
    };

    if (wire && typeof row.type === 'string') {
      if (typeof row.agentId === 'string' && row.agentId !== 'main') return;
      context.kimiHostTurn ??= true;
      if (row.type === 'config.update' && typeof row.cwd === 'string') context.cwd = row.cwd;
      if (row.type === 'turn.prompt' || row.type === 'turn.steer') {
        const origin = row.origin;
        const parts = Array.isArray(row.input) ? row.input : [];
        const activations = Array.isArray(origin?.skillActivations) ? origin.skillActivations.length : 0;
        const tagged = parts.filter((part: any) => part?.type === 'text' && part?.meta?.source === 'skill activation').length;
        const ambiguous = activations > tagged;
        const hostSteer = row.type === 'turn.steer' && context.kimiHostTurn !== false;
        if (row.type === 'turn.prompt') {
          clearKimiText();
          context.kimiToolStep = false;
          context.kimiHostTurn = origin?.kind !== 'user' || ambiguous;
          context.kimiCodeTurnId = row.turnId == null ? undefined : String(row.turnId);
          context.kimiStepId = undefined;
          context.kimiStepClosed = false;
          context.kimiParts = [];
        } else {
          flushKimiText('commentary');
        }
        const userParts = parts.filter((part: any) => !['skill activation', 'user prompt submit hook'].includes(part?.meta?.source));
        const first = events.length;
        add('user', helpers.textParts(userParts));
        if (origin?.kind !== 'user' || hostSteer) for (const event of events.slice(first)) event.attribution = 'host';
        else if (ambiguous) for (const event of events.slice(first)) event.attribution = 'unknown';
      }
      if (row.type === 'context.append_loop_event') {
        const event = row.event;
        if (event?.type === 'step.begin') {
          flushKimiText('commentary');
          context.kimiToolStep = false;
          context.kimiStepId = event.uuid;
          context.kimiStepClosed = false;
          context.kimiParts = [];
          if (event.turnId != null) context.kimiCodeTurnId = String(event.turnId);
        }
        const sameStep = !context.kimiStepClosed && (!context.kimiStepId || !event?.stepUuid || context.kimiStepId === event.stepUuid);
        if (event?.type === 'content.part' && sameStep && event.part?.type === 'text' && typeof event.part.text === 'string') {
          if (typeof event.uuid === 'string') {
            if (context.kimiParts?.includes(event.uuid)) return;
            (context.kimiParts ??= []).push(event.uuid);
          }
          appendKimiText(event.part.text, helpers.time(event.startedAt) ?? at);
          if (context.kimiHostTurn !== false) for (const output of events) output.attribution = 'host';
        }
        if (event?.type === 'tool.call' && sameStep) {
          flushKimiText('commentary');
          context.kimiToolStep = true;
          add('tool_call', JSON.stringify({ name: event.name, arguments: event.args }), event.toolCallId);
        }
        if (event?.type === 'tool.result') {
          add('tool_result', typeof event.result === 'string' ? event.result : JSON.stringify(event.result ?? ''), event.toolCallId);
        }
        if (event?.type === 'step.end' && !context.kimiStepClosed && (!context.kimiStepId || !event.uuid || context.kimiStepId === event.uuid)) {
          context.kimiStepClosed = true;
          if (['interrupted', 'error'].includes(event.finishReason)) {
            clearKimiText();
            context.kimiToolStep = true;
          } else if (context.kimiToolStep) {
            flushKimiText('commentary');
          }
        }
      }
      if (row.type === 'turn.ended') {
        if (context.kimiCodeTurnId && row.turnId != null && context.kimiCodeTurnId !== String(row.turnId)) return;
        if (row.reason === 'completed') {
          if (context.kimiHostTurn !== false) context.kimiHostTurn = true;
          flushKimiText(context.kimiToolStep ? 'commentary' : 'final');
        } else {
          clearKimiText();
        }
        context.kimiToolStep = false;
        context.kimiHostTurn = undefined;
        context.kimiCodeTurnId = undefined;
        context.kimiStepId = undefined;
        context.kimiStepClosed = true;
        context.kimiParts = [];
      }
    } else if (wire) {
      const m = row.message;
      const p = m?.payload;
      if (!m || !p) return;
      if (m.type === 'TurnBegin') { clearKimiText(); context.kimiToolStep = false; context.kimiCompacting = false; context.kimiHostTurn = false; add('user', helpers.textParts(p.user_input)); }
      if (m.type === 'StepBegin') { flushKimiText('commentary'); context.kimiToolStep = false; }
      if (m.type === 'StepRetry') { clearKimiText(); context.kimiToolStep = false; context.callId = undefined; }
      if (['StepInterrupted', 'TurnInterrupted'].includes(m.type)) { clearKimiText(); context.kimiToolStep = true; }
      if (m.type === 'CompactionBegin') { clearKimiText(); context.kimiCompacting = true; }
      if (m.type === 'CompactionEnd') context.kimiCompacting = false;
      if (m.type === 'ContentPart' && p.type === 'text' && typeof p.text === 'string' && !context.kimiCompacting) appendKimiText(p.text);
      if (m.type === 'TurnEnd') flushKimiText(context.kimiToolStep ? 'commentary' : 'final');
      if (m.type === 'ToolCall') { flushKimiText('commentary'); context.kimiToolStep = true; context.callId = p.id; add('tool_call', JSON.stringify({ name: p.function?.name, arguments: p.function?.arguments }), p.id); }
      if (m.type === 'ToolCallPart') add('tool_call_delta', String(p.arguments_part ?? ''), context.callId);
      if (m.type === 'ToolResult') add('tool_result', typeof p.return_value === 'string' ? p.return_value : JSON.stringify(p.return_value ?? ''), p.tool_call_id);
    } else {
      if (['user', 'assistant', 'tool'].includes(row.role)) {
        add(row.role === 'tool' ? 'tool_result' : row.role, helpers.textParts(row.content), row.tool_call_id, row.role === 'assistant' ? (row.finish_reason === 'stop' && !row.tool_calls?.length ? 'final' : 'unknown') : undefined);
      }
      if (row.role === 'assistant') for (const call of row.tool_calls ?? []) add('tool_call', JSON.stringify(call.function), call.id);
    }
  },
};
