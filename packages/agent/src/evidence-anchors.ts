import type {ContextRecord} from './context-contracts.js';

export type EvidenceAnchor = Readonly<{
  anchor: string;
  id: string;
  offset: number;
  length: number;
  quote: string;
}>;

export type EvidenceAnchorRecordView = Readonly<{
  id: string;
  anchors: readonly EvidenceAnchor[];
  anchoredText: string;
}>;

export type EvidenceAnchorBundle = Readonly<{
  anchors: readonly EvidenceAnchor[];
  byRecord: readonly EvidenceAnchorRecordView[];
}>;

const TARGET_SEGMENT_CHARS = 240;
const HARD_MAX_SEGMENT_CHARS = 360;
const ANCHOR_TOKEN_PATTERN = /^\[?\s*S0*([1-9]\d*)\s*\]?$/i;
const ANCHOR_RANGE_PATTERN = /^\[?\s*S0*([1-9]\d*)\s*[-–—]\s*S0*([1-9]\d*)\s*\]?$/i;
const MAX_ANCHOR_RANGE_SPAN = 3;
const INLINE_ANCHOR_PATTERN = /\[(S0*[1-9]\d*)\]/g;

function isHighSurrogate(code: number): boolean {
  return code >= 0xd800 && code <= 0xdbff;
}

function isLowSurrogate(code: number): boolean {
  return code >= 0xdc00 && code <= 0xdfff;
}

/** Never slice between a UTF-16 high and low surrogate pair. */
function safeSplitIndex(text: string, index: number, min: number, max: number): number {
  let at = Math.max(min, Math.min(max, index));
  if (at > min && at < max && isHighSurrogate(text.charCodeAt(at - 1)) && isLowSurrogate(text.charCodeAt(at))) {
    at--;
    if (at <= min && index + 1 <= max) at = index + 1;
  }
  return at;
}

function trimLocalRange(text: string, start: number, end: number): {start: number; end: number} | undefined {
  let s = start, e = end;
  while (s < e && /\s/.test(text[s]!)) s++;
  while (e > s && /\s/.test(text[e - 1]!)) e--;
  return e > s ? {start: s, end: e} : undefined;
}

/** Split one bounded slice (never crossing a codingMessage boundary) into
 * compact UTF-16-safe verbatim spans suitable for [S01]-style grounding. */
function splitLocalSpan(text: string, spanStart: number, spanEnd: number): {start: number; end: number}[] {
  const trimmed = trimLocalRange(text, spanStart, spanEnd);
  if (!trimmed) return [];
  if (trimmed.end - trimmed.start <= HARD_MAX_SEGMENT_CHARS) return [trimmed];

  const out: {start: number; end: number}[] = [];
  // Prefer paragraph breaks first, then line breaks, then sentence/whitespace splits.
  const paragraphSlices: {start: number; end: number}[] = [];
  let cursor = trimmed.start;
  while (cursor < trimmed.end) {
    const breakAt = text.indexOf('\n\n', cursor);
    if (breakAt < 0 || breakAt >= trimmed.end) {
      const part = trimLocalRange(text, cursor, trimmed.end);
      if (part) paragraphSlices.push(part);
      break;
    }
    const part = trimLocalRange(text, cursor, breakAt);
    if (part) paragraphSlices.push(part);
    cursor = breakAt + 2;
  }

  // Merge tiny consecutive paragraphs up to TARGET_SEGMENT_CHARS, split large ones.
  let pending: {start: number; end: number} | undefined;
  const flushPending = () => {
    if (pending) { out.push(pending); pending = undefined; }
  };

  const emitChunk = (chunkStart: number, chunkEnd: number) => {
    const chunk = trimLocalRange(text, chunkStart, chunkEnd);
    if (!chunk) return;
    if (chunk.end - chunk.start <= HARD_MAX_SEGMENT_CHARS) {
      if (pending && chunk.end - pending.start <= TARGET_SEGMENT_CHARS) {
        pending = {start: pending.start, end: chunk.end};
      } else {
        flushPending();
        pending = chunk;
      }
      return;
    }
    flushPending();
    // Split oversized single paragraph by newline, then sentence boundary, then space.
    let pos = chunk.start;
    while (pos < chunk.end) {
      if (chunk.end - pos <= HARD_MAX_SEGMENT_CHARS) {
        const tail = trimLocalRange(text, pos, chunk.end);
        if (tail) out.push(tail);
        break;
      }
      const limit = safeSplitIndex(text, pos + HARD_MAX_SEGMENT_CHARS, pos + 1, chunk.end);
      const target = safeSplitIndex(text, pos + TARGET_SEGMENT_CHARS, pos + 1, limit);
      const window = text.slice(pos, limit);
      let cut = -1;
      // 1. Prefer a newline near target.
      const nl = window.lastIndexOf('\n');
      if (nl >= Math.floor((target - pos) * 0.4)) cut = pos + nl + 1;
      // 2. Sentence ending punctuation (CJK or Latin).
      if (cut < 0) {
        for (let i = window.length - 1; i >= Math.floor((target - pos) * 0.4); i--) {
          const ch = window[i]!;
          if (ch === '。' || ch === '！' || ch === '？' || ch === '；') {
            cut = pos + i + 1;
            break;
          }
          if ((ch === '.' || ch === '!' || ch === '?' || ch === ';') && (i + 1 >= window.length || /\s/.test(window[i + 1]!))) {
            cut = pos + i + 1;
            break;
          }
        }
      }
      // 3. Whitespace break.
      if (cut < 0) {
        for (let i = window.length - 1; i >= Math.floor((target - pos) * 0.4); i--) {
          if (/\s/.test(window[i]!)) {
            cut = pos + i + 1;
            break;
          }
        }
      }
      if (cut <= pos) cut = limit;
      cut = safeSplitIndex(text, cut, pos + 1, chunk.end);
      const piece = trimLocalRange(text, pos, cut);
      if (piece) out.push(piece);
      pos = cut;
    }
  };

  for (const para of paragraphSlices) emitChunk(para.start, para.end);
  flushPending();
  return out;
}

function recordCodingMessageBounds(record: ContextRecord, baseOffset: number, textLength: number): {start: number; end: number}[] {
  const provenance = record.provenance as {document?: {codingMessages?: {start?: unknown; end?: unknown}[]}} | undefined;
  const raw = provenance?.document?.codingMessages;
  if (!Array.isArray(raw) || !raw.length) return [{start: 0, end: textLength}];
  const sliceEnd = baseOffset + textLength;
  const spans: {start: number; end: number}[] = [];
  for (const item of raw) {
    if (typeof item?.start !== 'number' || typeof item?.end !== 'number') continue;
    const s = Math.max(baseOffset, item.start) - baseOffset;
    const e = Math.min(sliceEnd, item.end) - baseOffset;
    if (e > s) spans.push({start: s, end: e});
  }
  if (!spans.length) return [{start: 0, end: textLength}];
  spans.sort((a, b) => a.start - b.start || a.end - b.end);
  // Preserve any uncovered gaps before/between/after message spans so no text is ever dropped.
  const ordered: {start: number; end: number}[] = [];
  let cursor = 0;
  for (const span of spans) {
    if (span.start > cursor) ordered.push({start: cursor, end: span.start});
    const clampedStart = Math.max(cursor, span.start);
    if (span.end > clampedStart) {
      ordered.push({start: clampedStart, end: span.end});
      cursor = span.end;
    }
  }
  if (cursor < textLength) ordered.push({start: cursor, end: textLength});
  return ordered;
}

/** Deterministically segment projected seed evidence into compact host anchors
 * (`S01`, `S02`, ...) with exact absolute UTF-16 offsets and verbatim quotes. */
export function buildEvidenceAnchors(seedEvidence: readonly ContextRecord[]): EvidenceAnchorBundle {
  const all: EvidenceAnchor[] = [];
  const byRecord: EvidenceAnchorRecordView[] = [];
  let seq = 1;

  for (const record of seedEvidence) {
    const text = record.ocrText ?? '';
    const range = record.textRange as {start?: number; end?: number} | undefined;
    const baseOffset = typeof range?.start === 'number' && Number.isSafeInteger(range.start) && range.start >= 0 ? range.start : 0;
    const recordAnchors: EvidenceAnchor[] = [];

    if (text.length > 0) {
      const blocks = recordCodingMessageBounds(record, baseOffset, text.length);
      for (const block of blocks) {
        for (const piece of splitLocalSpan(text, block.start, block.end)) {
          const anchor = `S${String(seq++).padStart(2, '0')}`;
          const quote = text.slice(piece.start, piece.end);
          const entry: EvidenceAnchor = Object.freeze({
            anchor,
            id: record.id,
            offset: baseOffset + piece.start,
            length: piece.end - piece.start,
            quote,
          });
          all.push(entry);
          recordAnchors.push(entry);
        }
      }
    }

    const anchoredText = recordAnchors.length
      ? recordAnchors.map(item => `[${item.anchor}] ${item.quote}`).join('\n')
      : text;
    byRecord.push(Object.freeze({
      id: record.id,
      anchors: Object.freeze(recordAnchors),
      anchoredText,
    }));
  }

  return Object.freeze({
    anchors: Object.freeze(all),
    byRecord: Object.freeze(byRecord),
  });
}

/** Build the identical anchor table from full records and explicit authorized ranges. */
export function buildEvidenceAnchorsFromRanges(
  records: readonly ContextRecord[],
  ranges: readonly {id: string; offset: number; length: number}[],
): EvidenceAnchorBundle {
  const byId = new Map(records.map(record => [record.id, record]));
  const projected: ContextRecord[] = [];
  for (const range of ranges) {
    const record = byId.get(range.id);
    if (!record) continue;
    const text = record.ocrText ?? '';
    const end = Math.min(text.length, range.offset + range.length);
    const slice = text.slice(range.offset, end);
    projected.push({
      ...record,
      ocrText: slice,
      textRange: {start: range.offset, end, total: text.length, complete: range.offset === 0 && end === text.length},
    });
  }
  return buildEvidenceAnchors(projected);
}

export type ExpandEvidenceAnchorsResult =
  | {ok: true; text: string; expandedIds: string[]; changed: boolean}
  | {ok: false; feedback: string};

function normalizeAnchorKey(token: string): string | undefined {
  const match = ANCHOR_TOKEN_PATTERN.exec(token.trim());
  if (!match) return undefined;
  return `S${String(Number(match[1])).padStart(2, '0')}`;
}

function parseAnchorRange(token: string): {start: number; end: number} | undefined {
  const match = ANCHOR_RANGE_PATTERN.exec(token.trim());
  if (!match) return undefined;
  return {start: Number(match[1]), end: Number(match[2])};
}

function isAnchorTokenOrRange(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  return ANCHOR_TOKEN_PATTERN.test(trimmed) || ANCHOR_RANGE_PATTERN.test(trimmed);
}

function hasAnchorObjectKey(node: Record<string, unknown>): boolean {
  return Object.hasOwn(node, 'anchor') || Object.hasOwn(node, 'anchors') || Object.hasOwn(node, 'ref') || Object.hasOwn(node, 'refs');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

// A partial list must never stand in for a candidate's complete source set.
export function evidenceSpanIds(spans: readonly unknown[]): string[] | undefined {
  const ids = new Set<string>();
  for (const span of spans) {
    if (!isPlainRecord(span) || typeof span.id !== 'string') return;
    ids.add(span.id);
  }
  return [...ids];
}

function safeAnchorLabel(raw: unknown): string {
  if (typeof raw !== 'string') return '(non-string)';
  const trimmed = raw.trim();
  return /^\[?S\d{1,4}(?:[-–—]S\d{1,4})?\]?$/i.test(trimmed) ? trimmed : '(invalid)';
}

/** Deterministically expand `{anchor:"S01"}` / `{ref:"S01"}` / `{anchors:["S01","S02"]}` / `"S01"` / `"S01-S02"`
 * anchor references inside `evidence` arrays (and scoped `replacement` patches)
 * into verbatim `{id, offset, quote}` entries from the host anchor map.
 * Never touches `artifactRefs[*].ref` or non-evidence fields. */
export function expandEvidenceAnchors(answer: string, anchors: readonly EvidenceAnchor[], strictQuotes = false): ExpandEvidenceAnchorsResult {
  return expand(answer,anchors,strictQuotes);
}

// A redundant offset or length can be invalid while the quoted occurrence
// is still fully determined. Expansion and repair must bind the same interval.
export function anchorQuoteOffset(entry:EvidenceAnchor,quote:unknown) {
  if (quote===undefined||quote===entry.quote) return entry.offset;
  if (typeof quote!=='string'||!quote.length) return;
  const i=entry.quote.indexOf(quote);
  if (i>=0&&entry.quote.indexOf(quote,i+1)<0) return entry.offset+i;
}

// Host-local repair state only. Preserve the submitted quote and coordinates
// even when the segment (and therefore its source) resolved successfully.
type RejectedDraft = {value?:unknown;spans:Map<unknown,EvidenceAnchor|undefined>};
export function rejectedAnchorDraft(answer:string,anchors:readonly EvidenceAnchor[]) {
  const draft:RejectedDraft={spans:new Map()};
  expand(answer,anchors,true,draft);
  return draft;
}

function expand(answer:string,anchors:readonly EvidenceAnchor[],strictQuotes:boolean,draft?:RejectedDraft):ExpandEvidenceAnchorsResult {
  if (!anchors.length) return {ok: true, text: answer, expandedIds: [], changed: false};
  let decoded: unknown;
  try { decoded = JSON.parse(answer); } catch { return {ok: true, text: answer, expandedIds: [], changed: false}; }
  if (!isPlainRecord(decoded)) return {ok: true, text: answer, expandedIds: [], changed: false};

  const map = new Map<string, EvidenceAnchor>();
  for (const item of anchors) map.set(item.anchor, item);
  const firstAnchor = anchors[0]!.anchor;
  const lastAnchor = anchors[anchors.length - 1]!.anchor;
  const expandedIds = new Set<string>();
  const errors: string[] = [];
  let changed = false;

  const lookupAnchor = (raw: unknown, expectedId?: unknown): EvidenceAnchor | undefined => {
    if (typeof raw !== 'string') {
      errors.push(`Invalid anchor token ${safeAnchorLabel(raw)}; valid anchors are ${firstAnchor}–${lastAnchor}.`);
      return undefined;
    }
    const key = normalizeAnchorKey(raw);
    const found = key ? map.get(key) : undefined;
    if (!found) {
      errors.push(`Unknown evidence anchor ${safeAnchorLabel(raw)}; valid anchors in this batch are ${firstAnchor}–${lastAnchor}.`);
      return undefined;
    }
    if (expectedId !== undefined && expectedId !== found.id) {
      errors.push(`Anchor ${found.anchor} does not belong to the declared evidence id.`);
      // Reject expansion, but retain the conflicting segment for the repair guard.
      return found;
    }
    expandedIds.add(found.id);
    return found;
  };

  const lookupAnchorOrRange = (raw: unknown, expectedId?: unknown): EvidenceAnchor[] => {
    if (typeof raw === 'string') {
      const range = parseAnchorRange(raw);
      if (range) {
        if (!Number.isSafeInteger(range.end) || range.end < range.start || range.end - range.start + 1 > MAX_ANCHOR_RANGE_SPAN) {
          errors.push(`Anchor range ${safeAnchorLabel(raw)} must span 1 to ${MAX_ANCHOR_RANGE_SPAN} ascending anchors (${firstAnchor}–${lastAnchor}).`);
          return [];
        }
        const resolved: EvidenceAnchor[] = [];
        for (let n = range.start; n <= range.end; n++) {
          const found = lookupAnchor(`S${String(n).padStart(2, '0')}`, expectedId);
          if (found) resolved.push(found);
        }
        return resolved.length === range.end - range.start + 1 ? resolved : [];
      }
    }
    const found = lookupAnchor(raw, expectedId);
    return found ? [found] : [];
  };

  const toSpan = (entry: EvidenceAnchor, candidateQuote?: unknown) => {
    const offset=anchorQuoteOffset(entry,candidateQuote);
    if (offset!==undefined&&typeof candidateQuote==='string') return {id:entry.id,offset,quote:candidateQuote};
    if (strictQuotes && offset===undefined) {
      errors.push('Supply a unique verbatim quote within the cited anchor. Do not change or broaden the evidence.');
    }
    return {id: entry.id, offset: entry.offset, quote: entry.quote};
  };

  // Resolve once, before checking redundant fields. A one-segment range
  // and a single token confer exactly the same binding, even on rejection.
  const singleReference = (item: unknown) => {
    if (!isPlainRecord(item)) return null;
    const key = Object.hasOwn(item, 'anchor') ? 'anchor' : Object.hasOwn(item, 'ref') ? 'ref' : undefined;
    return key ? {key, anchors: lookupAnchorOrRange(item[key], item.id)} : null;
  };

  const expandEvidenceEntry = (item: unknown, single = singleReference(item)): unknown[] => {
    if (isAnchorTokenOrRange(item)) {
      const found = lookupAnchorOrRange(item);
      if (found.length) { changed = true; return found.map(entry => toSpan(entry)); }
      return [item];
    }
    if (!isPlainRecord(item)) return [item];
    const singleKey = single?.key;
    const multiKey = Object.hasOwn(item, 'anchors') ? 'anchors' : Object.hasOwn(item, 'refs') ? 'refs' : undefined;
    if (!singleKey && !multiKey) return [item];

    const allowedKeys = singleKey
      ? new Set([singleKey, 'id', 'quote', 'offset', 'length'])
      : new Set([multiKey!, 'id']);
    if (Object.keys(item).some(key => !allowedKeys.has(key))) {
      errors.push(`Evidence anchor entries may only contain anchor/ref (with optional matching id/quote) or anchors/refs; valid anchors are ${firstAnchor}–${lastAnchor}.`);
      return [item];
    }
    if (single) {
      const found = single.anchors;
      if (found.length) {
        changed = true;
        if (strictQuotes) {
          const ref=found[0]!;
          if (found.length!==1&&(item.quote!==undefined||item.offset!=null||item.length!=null))
            errors.push('A positioned anchor must identify one delivered segment.');
          if (item.offset!=null && (typeof item.offset!=='number'||!Number.isSafeInteger(item.offset)||
              item.offset<ref.offset||item.offset>=ref.offset+ref.quote.length))
            errors.push('The supplied offset must be within the cited segment.');
          const text=typeof item.quote==='string'?item.quote:ref.quote;
          if (item.length!=null&&item.length!==text.length&&item.length!==[...text].length)
            errors.push('The supplied length must match the exact quoted text.');
        }
        const spans=found.map(entry => toSpan(entry, found.length === 1 ? item.quote : undefined));
        if (strictQuotes && item.offset!=null && item.offset!==spans[0]!.offset)
          errors.push('The supplied offset must identify the exact quoted passage within the anchor.');
        return spans;
      }
      return [item];
    }
    const list = item[multiKey!];
    if (!Array.isArray(list) || list.length === 0) {
      errors.push(`Evidence ${multiKey} must be a non-empty array of anchor IDs (${firstAnchor}–${lastAnchor}).`);
      return [item];
    }
    const spans: ReturnType<typeof toSpan>[] = [];
    for (const token of list) {
      for (const found of lookupAnchorOrRange(token, item.id)) {
        spans.push(toSpan(found));
      }
    }
    if (spans.length) changed = true;
    return spans;
  };

  const expandEvidenceArray = (entries: unknown[]): unknown[] => {
    const out: unknown[] = [];
    const seenSpan = new Set<string>();
    for (const item of entries) {
      const prior=errors.length,single=singleReference(item),entries=expandEvidenceEntry(item,single);
      if (draft&&errors.length>prior) {
        // Fill only an omitted ID. Never overwrite an explicit conflict or
        // substitute the full segment for an invalid subquote.
        const segment=single?.anchors.length===1?single.anchors[0]:undefined;
        const rejected=segment&&isPlainRecord(item)?{id:segment.id,...item}:item;
        draft.spans.set(rejected,segment);
        out.push(rejected);
        continue;
      }
      for (const expanded of entries) {
        if (isPlainRecord(expanded) && typeof expanded.id === 'string' && typeof expanded.quote === 'string' && typeof expanded.offset === 'number') {
          const dedupKey = `${expanded.id}:${expanded.offset}:${expanded.quote.length}`;
          if (seenSpan.has(dedupKey)) continue;
          seenSpan.add(dedupKey);
        }
        out.push(expanded);
      }
    }
    return out;
  };

  const replaceInlineAnchors = (text: string): string => {
    const replaced = text.replace(INLINE_ANCHOR_PATTERN, (full, token: string) => {
      const key = normalizeAnchorKey(token);
      const found = key ? map.get(key) : undefined;
      if (!found) return full;
      expandedIds.add(found.id);
      return `[${found.id}]`;
    });
    if (replaced !== text) changed = true;
    return replaced;
  };

  const walk = (node: unknown, parentKey?: string): unknown => {
    if (Array.isArray(node)) {
      if (parentKey === 'evidence') return expandEvidenceArray(node);
      return node.map(item => walk(item));
    }
    if (!isPlainRecord(node)) return node;

    // Scoped quote repair patch: `{"replacement": {"anchor": "S05"}}` (or `ref`).
    if (parentKey === 'replacement' && hasAnchorObjectKey(node)) {
      const expanded = expandEvidenceEntry(node);
      if (expanded.length === 1) return expanded[0];
      if (expanded.length > 1) {
        errors.push(`Scoped quote repair replacement must reference a single anchor (${firstAnchor}–${lastAnchor}).`);
      }
      return node;
    }

    // Scoped conversation_claims patch targeting a top-level evidence slot:
    // `{"path": "evidence[0]", "value": {"anchor": "S02"}}`.
    if (typeof node.path === 'string' && /^(?:(?:memories|memoryCandidates|events)\[\d+\]\.|coverage\[\d+\]\.question\.|workRecords\[\d+\]\.\w+\[\d+\]\.)?evidence\[\d+\]$/.test(node.path) && Object.hasOwn(node, 'value')) {
      const val = node.value;
      if (isAnchorTokenOrRange(val) || (isPlainRecord(val) && hasAnchorObjectKey(val))) {
        const expanded = expandEvidenceEntry(val);
        if (expanded.length === 1) return {...node, value: expanded[0]};
        if (expanded.length > 1) {
          errors.push(`A quote patch must reference a single anchor (${firstAnchor}–${lastAnchor}).`);
        }
        return node;
      }
    }

    const next: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      next[key] = walk(value, key);
    }

    // Expand inline [S01] tags in top-level summaries and claim statements/uncertainty
    // (covers conversation summary, workRecords claims, events, and memory candidates).
    if (typeof next.summary === 'string' && Array.isArray(next.evidence)) {
      next.summary = replaceInlineAnchors(next.summary);
    }
    if (typeof next.statement === 'string' && Array.isArray(next.evidence)) {
      next.statement = replaceInlineAnchors(next.statement);
      if (typeof next.uncertainty === 'string') next.uncertainty = replaceInlineAnchors(next.uncertainty);
    }

    // Memory candidate helper: expand anchor IDs (including [S01] and S01-S02) inside
    // evidenceIds, and derive omitted or empty evidenceIds from expanded evidence spans.
    const isMemoryCandidate = typeof next.title === 'string' && typeof next.statement === 'string' && Array.isArray(next.evidence);
    if (isMemoryCandidate) {
      if (Array.isArray(next.evidenceIds) && next.evidenceIds.length > 0) {
        const ids: string[] = [];
        const seen = new Set<string>();
        for (const entry of next.evidenceIds) {
          if (isAnchorTokenOrRange(entry)) {
            const foundList = lookupAnchorOrRange(entry);
            if (foundList.length) {
              changed = true;
              for (const found of foundList) {
                if (!seen.has(found.id)) { seen.add(found.id); ids.push(found.id); }
              }
              continue;
            }
          }
          if (typeof entry === 'string') {
            if (!seen.has(entry)) { seen.add(entry); ids.push(entry); }
          } else {
            ids.push(entry as never);
          }
        }
        next.evidenceIds = ids;
      } else if ((next.evidenceIds == null || (Array.isArray(next.evidenceIds) && next.evidenceIds.length === 0)) && Array.isArray(next.evidence)) {
        if (draft&&next.evidence.some(span=>draft.spans.has(span)&&!draft.spans.get(span))) return next;
        const derived = evidenceSpanIds(next.evidence);
        if (derived?.length) {
          next.evidenceIds = derived;
          changed = true;
        }
      }
    }

    return next;
  };

  const expanded = walk(decoded);
  if (errors.length) {
    if (draft) draft.value=expanded;
    return {ok: false, feedback: [...new Set(errors)].slice(0, 4).join(' ')};
  }
  return {
    ok: true,
    text: changed ? JSON.stringify(expanded) : answer,
    expandedIds: [...expandedIds],
    changed,
  };
}
