import {readAnswerEnvelope} from '../answer-parser.js';
import {restoreMemoryCoverageKeys} from '../tasks/memory-context.js';

/** Only the host can choose the part of a rejected answer that may change. */
export type MemoryRepairScope = {
  readonly section: 'memories' | 'coverage';
  readonly index: number;
  readonly spanIndex?: number;
  readonly feedback: string;
} | {
  readonly section: 'evidence';
  readonly maxItems: number;
  readonly feedback: string;
  readonly index?: never;
  readonly spanIndex?: never;
} | {
  readonly section: 'conversation_claims';
  readonly targets: readonly string[];
  readonly feedback: string;
  readonly index?: never;
  readonly spanIndex?: never;
};

export interface MemoryReviewDraft {
  readonly answer: string;
  readonly citationIds: readonly string[];
}

type MemoryOutput = {memories: unknown[]; coverage?: unknown[]} & Record<string, unknown>;
type Reply = {answer: string; citationIds: string[]; bare?: boolean};
type RepairBase = {scope: MemoryRepairScope; reply: Reply};
const object = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const indexIn = (index: unknown, rows: readonly unknown[]): index is number =>
  typeof index === 'number' && Number.isSafeInteger(index) && index >= 0 && index < rows.length;

function readReply(text: string, allowBare = false): Reply | undefined {
  try {
    const value = object(readAnswerEnvelope(text));
    if (!value) return;
    const keys = Object.keys(value);
    const hasEnvelopeKey = keys.some(key => key === 'answer' || key === 'citationIds' || key === 'draft');
    if (!hasEnvelopeKey) {
      if (allowBare) return {answer: JSON.stringify(value), citationIds: [], bare: true};
      return;
    }
    if (keys.some(key => key !== 'answer' && key !== 'citationIds' && key !== 'draft')) return;
    if (Object.hasOwn(value, 'draft') && value.draft !== null) return;
    const rawAnswer = typeof value.answer === 'string'
      ? value.answer
      : value.answer && typeof value.answer === 'object' && !Array.isArray(value.answer)
        ? JSON.stringify(value.answer)
        : undefined;
    if (rawAnswer !== undefined && Array.isArray(value.citationIds) && value.citationIds.every(id => typeof id === 'string')) {
      return {answer: rawAnswer, citationIds: value.citationIds};
    }
    if (allowBare && value.citationIds === undefined && value.answer && typeof value.answer === 'object' && !Array.isArray(value.answer)) {
      return {answer: JSON.stringify(value.answer), citationIds: [], bare: true};
    }
  } catch { /* The regular output validator diagnoses an invalid full reply. */ }
}
function json(text: string): Record<string, unknown> | undefined {
  try { return object(JSON.parse(text)); } catch { return undefined; }
}
function work(text: string): MemoryOutput | undefined {
  const value = json(text);
  if (Array.isArray(value?.memories) && (value.coverage === undefined || Array.isArray(value.coverage))) return value as MemoryOutput;
}

const CONVERSATION_TARGET_PATTERN = /^(evidence|events|memoryCandidates)\[(\d+)\]$|^workRecords\[(\d+)\]\.(requirements|constraints|decisions|results|validation|openItems|artifactRefs)\[(\d+)\]$/;

type ConversationTargetRef =
  | {readonly kind: 'top'; readonly array: 'evidence' | 'events' | 'memoryCandidates'; readonly index: number; readonly path: string}
  | {readonly kind: 'work'; readonly workIndex: number; readonly field: string; readonly index: number; readonly path: string};

function parseConversationTarget(path: string): ConversationTargetRef | undefined {
  const match = CONVERSATION_TARGET_PATTERN.exec(path);
  if (!match) return undefined;
  if (match[1]) {
    return {kind: 'top', array: match[1] as 'evidence' | 'events' | 'memoryCandidates', index: Number(match[2]), path};
  }
  return {kind: 'work', workIndex: Number(match[3]), field: match[4]!, index: Number(match[5]), path};
}

function resolveConversationArray(value: Record<string, unknown>, target: ConversationTargetRef): unknown[] | undefined {
  if (target.kind === 'top') {
    const arr = value[target.array];
    return Array.isArray(arr) ? arr : undefined;
  }
  const works = value.workRecords;
  if (!Array.isArray(works) || !indexIn(target.workIndex, works)) return undefined;
  const record = object(works[target.workIndex]);
  const arr = record?.[target.field];
  return Array.isArray(arr) ? arr : undefined;
}

/** Reference existing rows only. */
export function prepareMemoryRepair(text: string, scope: MemoryRepairScope, allowBare = false): RepairBase | undefined {
  const reply = readReply(text, allowBare);
  if (!reply) return;
  if (scope.section === 'evidence') {
    const value = json(reply.answer);
    if (Number.isSafeInteger(scope.maxItems) && scope.maxItems > 0 && Array.isArray(value?.evidence) &&
        value.evidence.length > scope.maxItems && Array.isArray(value.workRecords) && Array.isArray(value.memoryCandidates)) return {scope, reply};
    return;
  }
  if (scope.section === 'conversation_claims') {
    const value = json(reply.answer);
    if (!value || !scope.targets.length || scope.targets.length > 8 || typeof value.summary !== 'string' || !Array.isArray(value.evidence)) return;
    const seen = new Set<string>();
    for (const raw of scope.targets) {
      if (seen.has(raw)) return;
      seen.add(raw);
      const parsed = parseConversationTarget(raw);
      if (!parsed) return;
      const arr = resolveConversationArray(value, parsed);
      if (!arr || !indexIn(parsed.index, arr)) return;
    }
    return {scope, reply};
  }
  const value = work(reply.answer);
  const rows = value?.[scope.section];
  if (!value || !Array.isArray(rows) || !indexIn(scope.index, rows)) return;
  const row = object(rows[scope.index]);
  if (!row) return;
  if (scope.spanIndex !== undefined && (scope.section !== 'memories' || !Array.isArray(row.evidence) || !indexIn(scope.spanIndex,row.evidence) || typeof object(row.evidence[scope.spanIndex])?.id !== 'string')) return;
  return {scope, reply};
}

function referencedIds(value: MemoryOutput) {
  const ids = new Set<string>();
  for (const row of value.memories) {
    const evidenceIds = object(row)?.evidenceIds;
    if (Array.isArray(evidenceIds)) for (const id of evidenceIds) if (typeof id === 'string') ids.add(id);
  }
  for (const row of value.coverage ?? []) {
    const evidence = object(object(row)?.question)?.evidence;
    if (Array.isArray(evidence)) for (const proof of evidence) {
      const id = object(proof)?.id;
      if (typeof id === 'string') ids.add(id);
    }
  }
  return ids;
}
function envelope(value: MemoryOutput, baseCitationIds: readonly string[], suppliedCitationIds: readonly string[], includeReferenced = false) {
  const referenced = referencedIds(value);
  const citationIds = [...new Set([...baseCitationIds.filter(id => referenced.has(id)), ...suppliedCitationIds, ...(includeReferenced ? referenced : [])])];
  return JSON.stringify({answer: JSON.stringify(value), citationIds});
}

/** Patch only the Host's requested row. A normal complete response may still
 * pass through. The model cannot select another row via a path in its JSON. */
export function applyMemoryRepair(text: string, base: RepairBase, task?: Record<string, unknown>, allowBare = false): string {
  const effectiveBare = allowBare || base.reply.bare === true;
  const reply = readReply(text, effectiveBare);
  const patch = reply && json(reply.answer);
  if (!reply || !patch || Object.keys(patch).length !== 1) return text;
  if (base.scope.section === 'evidence') {
    const keep = patch.keepEvidence;
    const value = json(base.reply.answer)!;
    const evidence = value.evidence as unknown[];
    if (!Array.isArray(keep) || !keep.length || keep.length > base.scope.maxItems ||
        !keep.every(index => indexIn(index,evidence)) || new Set(keep).size !== keep.length ||
        (!effectiveBare && reply.citationIds.some(id => !base.reply.citationIds.includes(id)))) return text;
    const selected = new Set(keep);
    value.evidence = evidence.filter((_,index) => selected.has(index));
    if (effectiveBare) return JSON.stringify(value);
    return JSON.stringify({answer: JSON.stringify(value), citationIds: reply.citationIds});
  }
  if (base.scope.section === 'conversation_claims') {
    const patches = patch.patches;
    if (!Array.isArray(patches) || !patches.length) return text;
    const allowed = new Set(base.scope.targets);
    const seen = new Set<string>();
    const parsedOps: {ref: ConversationTargetRef; drop: boolean; value?: unknown}[] = [];
    for (const rawOp of patches) {
      const op = object(rawOp);
      if (!op || typeof op.path !== 'string' || !allowed.has(op.path) || seen.has(op.path)) return text;
      const keys = Object.keys(op);
      const isDrop = op.drop === true && keys.every(k => k === 'path' || k === 'drop');
      const isReplace = Object.hasOwn(op, 'value') && keys.every(k => k === 'path' || k === 'value') && object(op.value) !== undefined;
      if (!isDrop && !isReplace) return text;
      const ref = parseConversationTarget(op.path);
      if (!ref) return text;
      seen.add(op.path);
      parsedOps.push({ref, drop: isDrop, value: op.value});
    }
    const value = json(base.reply.answer)!;
    // Apply replacements first (indices unchanged), then drops in descending index order per array.
    const drops: ConversationTargetRef[] = [];
    for (const op of parsedOps) {
      const arr = resolveConversationArray(value, op.ref);
      if (!arr || !indexIn(op.ref.index, arr)) return text;
      if (op.drop) drops.push(op.ref);
      else arr[op.ref.index] = op.value;
    }
    drops.sort((a, b) => b.index - a.index);
    for (const ref of drops) {
      const arr = resolveConversationArray(value, ref);
      if (!arr || !indexIn(ref.index, arr)) return text;
      if (ref.kind === 'top' && ref.array === 'evidence' && arr.length <= 1) return text;
      arr.splice(ref.index, 1);
    }
    if (effectiveBare) return JSON.stringify(value);
    const citationIds = [...new Set([...base.reply.citationIds, ...reply.citationIds])];
    return JSON.stringify({answer: JSON.stringify(value), citationIds});
  }
  const replacement = object(patch.replacement);
  if (!replacement) return text;
  const value = work(base.reply.answer)!;
  const {section,index,spanIndex} = base.scope;
  const rows = value[section] as unknown[];
  const row = object(rows[index])!;
  if (spanIndex !== undefined) {
    const evidence = row.evidence as unknown[];
    const prior = object(evidence[spanIndex]);
    if (replacement.id !== prior?.id || typeof replacement.quote !== 'string' || !replacement.quote ||
        Object.keys(replacement).some(key => !['id','quote','offset','length'].includes(key))) return text;
    evidence[spanIndex] = replacement;
  } else {
    // The repaired coverage row must still account for the same target.
    if (section === 'coverage' && resolveCoverageKey(replacement, task) !== resolveCoverageKey(row, task)) return text;
    rows[index] = replacement;
  }
  if (effectiveBare) return JSON.stringify(value);
  return envelope(value,base.reply.citationIds,reply.citationIds);
}

/** When applyMemoryRepair left a response unchanged, distinguish a deliberate
 * full-response fallback from a malformed scoped patch so the Host keeps the
 * original full draft and repair scope instead of misreporting missing memories. */
export function diagnoseMemoryRepairPatch(text: string, base: RepairBase, task?: Record<string, unknown>, allowBare = false): string | undefined {
  const isFullProduct = (candidate: Record<string, unknown> | undefined) => {
    if (!candidate) return false;
    if (base.scope.section === 'evidence' || base.scope.section === 'conversation_claims') {
      return 'summary' in candidate || 'workRecords' in candidate || 'memoryCandidates' in candidate;
    }
    return 'memories' in candidate || 'coverage' in candidate;
  };
  const effectiveBare = allowBare || base.reply.bare === true;
  const reply = readReply(text, effectiveBare);
  if (!reply) {
    try {
      const outer = object(readAnswerEnvelope(text));
      if (isFullProduct(outer)) return undefined;
    } catch {
      return effectiveBare
        ? 'Scoped repair response was not valid JSON. Return the requested patch JSON object directly, or return the complete corrected product.'
        : 'Scoped repair response was not valid JSON. Return {"answer":..., "citationIds":[...]} with the requested patch object, or return the complete corrected response.';
    }
    return effectiveBare
      ? 'Scoped repair response must be the requested patch JSON object or the complete corrected product.'
      : 'Scoped repair response must be {"answer":..., "citationIds":[...]} with no extra top-level fields, or return the complete corrected response.';
  }
  const patch = json(reply.answer);
  if (!patch) {
    return 'Scoped repair answer must contain a JSON object with the requested patch property, or the complete corrected response.';
  }
  if (isFullProduct(patch)) return undefined;
  if (base.scope.section === 'evidence') {
    if (Object.keys(patch).length !== 1 || !('keepEvidence' in patch)) {
      return 'Scoped evidence repair answer must contain ONLY {"keepEvidence":[zero-based indices]}, or return the complete corrected product.';
    }
    const keep = patch.keepEvidence;
    const value = json(base.reply.answer)!;
    const evidence = value.evidence as unknown[];
    if (!Array.isArray(keep) || !keep.length || keep.length > base.scope.maxItems) {
      return `Scoped evidence repair requires keepEvidence with 1 to ${base.scope.maxItems} zero-based indices.`;
    }
    if (!keep.every(index => indexIn(index, evidence)) || new Set(keep).size !== keep.length) {
      return 'Scoped evidence repair keepEvidence indices must be distinct valid zero-based indices of the prior evidence array.';
    }
    if (reply.citationIds.some(id => !base.reply.citationIds.includes(id))) {
      return 'Scoped evidence repair cannot introduce new citationIds; keep only citationIds from the prior response or return the complete corrected product.';
    }
    return 'Scoped evidence repair patch was invalid. Return ONLY {"keepEvidence":[...]} or the complete corrected product.';
  }
  if (base.scope.section === 'conversation_claims') {
    if (Object.keys(patch).length !== 1 || !Array.isArray(patch.patches) || !patch.patches.length) {
      return 'Scoped conversation repair requires ONLY {"patches":[{"path":"...","value":{...}} | {"path":"...","drop":true}]} targeting the listed paths, or the complete corrected product.';
    }
    const allowed = new Set(base.scope.targets);
    for (const rawOp of patch.patches) {
      const op = object(rawOp);
      if (!op || typeof op.path !== 'string' || !allowed.has(op.path)) {
        return `Scoped conversation repair may only edit these paths: ${base.scope.targets.join(', ')}.`;
      }
      if (op.drop !== true && !object(op.value)) {
        return `Each patch entry for ${op.path} must supply either a replacement JSON object in value or drop:true.`;
      }
    }
    return 'Scoped conversation repair patch was invalid (check for duplicate paths or dropping the last summary evidence). Return ONLY {"patches":[...]} or the complete corrected product.';
  }
  if (Object.keys(patch).length !== 1 || !('replacement' in patch)) {
    return 'Scoped repair answer must contain ONLY {"replacement": ...} for the requested zero-based index, or return the complete memories and coverage object.';
  }
  const replacement = object(patch.replacement);
  if (!replacement) {
    return 'Scoped repair replacement must be a JSON object.';
  }
  const value = work(base.reply.answer)!;
  const {section, index, spanIndex} = base.scope;
  const rows = value[section] as unknown[];
  const row = object(rows[index])!;
  if (spanIndex !== undefined) {
    const evidence = row.evidence as unknown[];
    const prior = object(evidence[spanIndex]);
    if (replacement.id !== prior?.id) {
      return 'Scoped quote repair must keep the exact existing evidence id at the given spanIndex, or return the complete memories and coverage object.';
    }
    if (typeof replacement.quote !== 'string' || !replacement.quote) {
      return 'Scoped quote repair requires a non-empty exact quote string from the authorized original.';
    }
    if (Object.keys(replacement).some(key => !['id', 'quote', 'offset', 'length'].includes(key))) {
      return 'Scoped quote repair replacement may contain only id, quote, and optional offset/length.';
    }
  } else if (section === 'coverage' && resolveCoverageKey(replacement, task) !== resolveCoverageKey(row, task)) {
    return 'Scoped coverage repair must preserve the exact target key at the given coverage index.';
  }
  return 'Scoped repair patch was invalid. Return ONLY {"replacement": ...} for the specified index, or return the complete memories and coverage object.';
}

export const memoryReviewEditsInstruction = "After independently inspecting the originals and checking every target, you may return a compact review if the candidate count, order and coverage keys stay the same. Return a JSON object with exactly memoryChanges:[{index,candidate}] and coverageChanges:[{index,row}], using zero-based indices of the supplied draft. Supply complete replacement objects only for rows that need changes. Keep every unchanged row. Both arrays may be empty after complete independent assessment of a correct non-empty draft. The host validates all citations used by retained and updated rows against originals delivered in this review. Read original evidence even for rows you keep. If a candidate must be added, dropped, reordered, or otherwise changes the structure, return the full normal memories and coverage object.";

function resolveCoverageKey(row: Record<string, unknown>, task?: Record<string, unknown>): unknown {
  const value = restoreMemoryCoverageKeys(JSON.stringify({coverage:[row]}),task);
  return JSON.parse(value).coverage[0].key;
}

export function applyMemoryReviewEdits(text: string, draft: MemoryReviewDraft, task?: Record<string, unknown>, allowBare = false): string {
  const value = work(draft.answer);
  const reply = readReply(text, allowBare);
  const patch = reply && json(reply.answer);
  if (!value || !reply || !patch || Object.keys(patch).length !== 2 ||
      !Array.isArray(patch.memoryChanges) || !Array.isArray(patch.coverageChanges)) return text;
  const coverageRows = value.coverage ?? [];
  if (patch.coverageChanges.length && !Array.isArray(value.coverage)) return text;
  for (const [changes, rows, key] of [
    [patch.memoryChanges,value.memories,'candidate'],
    [patch.coverageChanges,coverageRows,'row'],
  ] as const) {
    const seen = new Set<number>();
    if (changes.length > rows.length) return text;
    for (const edit of changes) {
      const replacement = object(edit?.[key]), index = edit?.index;
      if (!object(edit) || Object.keys(edit).length !== 2 || !indexIn(index,rows) || seen.has(index) || !replacement) return text;
      if (key === 'row') {
        const prior = object(rows[index]);
        if (!prior || resolveCoverageKey(replacement, task) !== resolveCoverageKey(prior, task)) return text;
      }
      seen.add(index);
      rows[index] = replacement;
    }
  }
  return envelope(value,draft.citationIds,reply.citationIds,allowBare||reply.bare===true);
}
