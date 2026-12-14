import {readAnswerEnvelope} from '../answer-parser.js';

export const VIRTUAL_DRAFT_TOOL_NAMES = ['draft_write', 'draft_validate'] as const;
const MAX_VIRTUAL_DRAFT_BYTES = 128 * 1024;
const MAX_VIRTUAL_DRAFT_OPS = 64;
const SECTION_KEY_PATTERN = /^[a-zA-Z][a-zA-Z0-9_]{0,47}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const VIRTUAL_DRAFT_INSTRUCTIONS =
  'Optional host-managed virtual draft tools (draft_write, draft_validate) are available in this run. ' +
  'For small outputs you may return the complete JSON object directly. ' +
  'For larger multi-section outputs, prefer staging sections incrementally with draft_write (for example summary, evidence, workRecords, events, memoryCandidates, actionCues, coverage/memories), then call draft_validate to run full host verification before finishing. ' +
  'If draft_validate reports any issue, patch only the affected section/item with draft_write and call draft_validate again. ' +
  'Once draft_validate returns ready=true, return {"draftComplete":true} as your final response.';

export function virtualDraftToolDefinitions(): [string, string, Record<string, Record<string, unknown>>][] {
  return [
    [
      'draft_write',
      'Stage or update a section or item of your structured JSON output in a host-managed in-memory virtual draft (no filesystem access). Prefer small per-section calls (set, append, replace_at, remove_at, merge, clear), then verify with draft_validate.',
      {
        section: {
          type: 'string',
          description: 'Top-level section key (e.g. summary, evidence, workRecords, events, memoryCandidates, actionCues, coverage, memories). Omit when operation=merge or clear.',
        },
        operation: {
          type: 'string',
          enum: ['set', 'merge', 'append', 'replace_at', 'remove_at', 'clear'],
          description: 'Mutation to apply. Defaults to set when section is supplied, or merge when section is omitted.',
        },
        valueJson: {
          type: 'string',
          description: 'JSON-encoded value to stage for this section or array item (or a JSON object when operation=merge).',
        },
        index: {
          type: 'number',
          description: 'Zero-based array index for replace_at or remove_at.',
        },
      },
    ],
    [
      'draft_validate',
      'Validate the currently staged virtual draft through the exact host schema, anchor, evidence and coverage checks. Returns ready=true on success or actionable validation feedback to fix with draft_write before finishing.',
      {},
    ],
  ];
}

export interface VirtualDraftStageResult {
  readonly payload: {
    readonly ok: boolean;
    readonly error?: string;
    readonly sections?: readonly string[];
    readonly counts?: Readonly<Record<string, number>>;
    readonly bytes?: number;
  };
  commit(): void;
}

export interface VirtualDraftBuffer {
  hasContent(): boolean;
  serialize(): string;
  byteLength(): number;
  stage(args: Readonly<Record<string, unknown>>): VirtualDraftStageResult;
}

function summarizeDraft(state: Record<string, unknown>): {sections: string[]; counts: Record<string, number>; bytes: number} {
  const sections = Object.keys(state);
  const counts: Record<string, number> = {};
  for (const [key, value] of Object.entries(state)) {
    if (Array.isArray(value)) counts[key] = value.length;
  }
  return {sections, counts, bytes: Buffer.byteLength(JSON.stringify(state))};
}

function parseValueJson(raw: unknown, allowPlainString = false): {ok: true; value: unknown} | {ok: false; error: string} {
  if (typeof raw !== 'string') return {ok: false, error: 'valueJson must be a JSON-encoded string.'};
  const trimmed = raw.trim();
  if (!trimmed) return {ok: false, error: 'valueJson must be non-empty.'};
  try {
    return {ok: true, value: JSON.parse(trimmed)};
  } catch {
    try {
      return {ok: true, value: readAnswerEnvelope(trimmed)};
    } catch {
      if (allowPlainString && !trimmed.startsWith('{') && !trimmed.startsWith('[')) {
        return {ok: true, value: raw};
      }
      return {ok: false, error: 'valueJson is not valid JSON. Encode a valid JSON value (e.g. an object, array, or quoted string).'};
    }
  }
}

export function createVirtualDraftBuffer(): VirtualDraftBuffer {
  let state: Record<string, unknown> = {};
  let ops = 0;

  return {
    hasContent: () => Object.keys(state).length > 0,
    serialize: () => JSON.stringify(state),
    byteLength: () => Buffer.byteLength(JSON.stringify(state)),
    stage(args: Readonly<Record<string, unknown>>): VirtualDraftStageResult {
      const fail = (error: string): VirtualDraftStageResult => ({payload: {ok: false, error}, commit() {}});
      if (ops >= MAX_VIRTUAL_DRAFT_OPS) return fail(`Virtual draft reached the per-run limit of ${MAX_VIRTUAL_DRAFT_OPS} writes. Call draft_validate or return the final response.`);

      const rawSection = args.section;
      const section = typeof rawSection === 'string' && rawSection.trim() ? rawSection.trim() : undefined;
      if (rawSection !== undefined && rawSection !== null && rawSection !== '' && (!section || !SECTION_KEY_PATTERN.test(section) || FORBIDDEN_KEYS.has(section))) {
        return fail('Invalid section key. Use an alphanumeric top-level schema key such as summary, evidence, workRecords, events, memoryCandidates, actionCues, coverage or memories.');
      }

      const rawOp = typeof args.operation === 'string' ? args.operation.trim() : undefined;
      const operation = rawOp ?? (section ? 'set' : 'merge');
      if (!['set', 'merge', 'append', 'replace_at', 'remove_at', 'clear'].includes(operation)) {
        return fail('Invalid operation. Use set, merge, append, replace_at, remove_at or clear.');
      }

      const next = structuredClone(state);

      if (operation === 'clear') {
        if (section) delete next[section];
        else for (const key of Object.keys(next)) delete next[key];
      } else if (operation === 'merge') {
        if (section) return fail('operation=merge merges a top-level object and must omit section.');
        const parsed = parseValueJson(args.valueJson);
        if (!parsed.ok) return fail(parsed.error);
        if (!parsed.value || typeof parsed.value !== 'object' || Array.isArray(parsed.value)) {
          return fail('operation=merge requires valueJson to encode a JSON object.');
        }
        for (const [key, value] of Object.entries(parsed.value as Record<string, unknown>)) {
          if (!SECTION_KEY_PATTERN.test(key) || FORBIDDEN_KEYS.has(key)) return fail(`Invalid top-level key in merge payload.`);
          next[key] = value;
        }
      } else {
        if (!section) return fail(`operation=${operation} requires a section key.`);
        if (operation === 'set') {
          const parsed = parseValueJson(args.valueJson, section === 'summary');
          if (!parsed.ok) return fail(parsed.error);
          next[section] = parsed.value;
        } else if (operation === 'append') {
          const parsed = parseValueJson(args.valueJson);
          if (!parsed.ok) return fail(parsed.error);
          const existing = next[section];
          if (existing !== undefined && !Array.isArray(existing)) {
            return fail(`Section ${section} is not an array; use operation=set to replace it.`);
          }
          const arr = Array.isArray(existing) ? existing : [];
          arr.push(parsed.value);
          next[section] = arr;
        } else if (operation === 'replace_at' || operation === 'remove_at') {
          const idx = args.index;
          const existing = next[section];
          if (!Array.isArray(existing)) return fail(`Section ${section} is not an existing array.`);
          if (typeof idx !== 'number' || !Number.isSafeInteger(idx) || idx < 0 || idx >= existing.length) {
            return fail(`index must be a valid zero-based integer in [0, ${existing.length - 1}] for ${section}.`);
          }
          if (operation === 'remove_at') {
            existing.splice(idx, 1);
          } else {
            const parsed = parseValueJson(args.valueJson);
            if (!parsed.ok) return fail(parsed.error);
            existing[idx] = parsed.value;
          }
        }
      }

      const summary = summarizeDraft(next);
      if (summary.bytes > MAX_VIRTUAL_DRAFT_BYTES) {
        return fail(`Staged virtual draft exceeds the ${MAX_VIRTUAL_DRAFT_BYTES}-byte limit (${summary.bytes} bytes). Shorten or remove excess entries.`);
      }
      return {
        payload: {ok: true, ...summary},
        commit() {
          state = next;
          ops++;
        },
      };
    },
  };
}

/** Detect a model's explicit signal to finalize the host-staged virtual draft. */
export function isDraftCompleteSignal(rawCandidate: string): boolean {
  try {
    const decoded = readAnswerEnvelope(rawCandidate);
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) return false;
    const obj = decoded as Record<string, unknown>;
    if (obj.draftComplete === true && Object.keys(obj).every(key => key === 'draftComplete' || key === 'citationIds')) return true;
    if (obj.answer === 'draftComplete' || obj.answer === '{"draftComplete":true}') return true;
    if (obj.answer && typeof obj.answer === 'object' && !Array.isArray(obj.answer)) {
      const inner = obj.answer as Record<string, unknown>;
      if (inner.draftComplete === true && Object.keys(inner).length === 1) return true;
    }
    return false;
  } catch {
    return false;
  }
}
