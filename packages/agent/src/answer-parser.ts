import {assistantDraftProposalSchema,fileEvidenceSchema,recordMetadataSchema,type AssistantDraftProposal} from '@mote/shared';
import {evidenceExcerpt,excerptSlice} from './evidence-ledger.js';
import {expandEvidenceAnchors,type EvidenceAnchor} from './evidence-anchors.js';
import {validateInlineCitations} from './citations.js';
import {AgentResponseError} from './types.js';
import type {ContextRecord} from './context-contracts.js';

/** Lossless wire normalization: some models emit literal newlines inside JSON
 * strings. Escape only those control bytes, without guessing keys or content. */
function escapeJsonStringControls(raw: string): string {
  let inside = false, escaped = false, normalized = '';
  for (const character of raw) {
    if (inside && !escaped && character.charCodeAt(0) < 0x20) {
      normalized += `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`;
      escaped = false;
      continue;
    }
    normalized += character;
    if (escaped) escaped = false;
    else if (inside && character === '\\') escaped = true;
    else if (character === '"') inside = !inside;
  }
  return normalized;
}

/** Lossless syntax fallback: strip trailing commas immediately before `}` or `]`
 * strictly outside JSON string literals, without altering string contents or
 * closing truncated structures. */
function stripTrailingJsonCommas(raw: string): string {
  let inside = false, escaped = false, normalized = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inside) {
      normalized += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inside = false;
      continue;
    }
    if (ch === '"') {
      inside = true;
      normalized += ch;
      continue;
    }
    if (ch === ',') {
      let next = i + 1;
      while (next < raw.length && (raw[next] === ' ' || raw[next] === '\t' || raw[next] === '\n' || raw[next] === '\r')) next++;
      if (raw[next] === '}' || raw[next] === ']') continue;
    }
    normalized += ch;
  }
  return normalized;
}

function tryParseJson(raw: string): {ok: true; value: unknown} | {ok: false} {
  const escaped = escapeJsonStringControls(raw);
  try { return {ok: true, value: JSON.parse(escaped)}; } catch {}
  try { return {ok: true, value: JSON.parse(stripTrailingJsonCommas(escaped))}; } catch {}
  return {ok: false};
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function extractUniqueJsonObject(raw: string): Record<string, unknown> | undefined {
  // 1. Single valid fenced code block (e.g. CLI preamble/epilogue prose around ```json ... ```).
  const fencedMatches: Record<string, unknown>[] = [];
  for (const match of raw.matchAll(/```(?:json)?\s*\n([\s\S]*?)\n?```/g)) {
    const parsed = tryParseJson(match[1]!.trim());
    if (parsed.ok && isPlainObject(parsed.value)) fencedMatches.push(parsed.value);
  }
  if (fencedMatches.length === 1) return fencedMatches[0];
  if (fencedMatches.length > 1) return undefined;

  // 2. Single balanced top-level `{...}` JSON object surrounded by non-JSON prose.
  const objectMatches: Record<string, unknown>[] = [];
  let inside = false, escaped = false, depth = 0, start = -1;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (inside) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inside = false;
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inside = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth++;
    } else if (ch === '}' && depth > 0) {
      depth--;
      if (depth === 0 && start >= 0) {
        const parsed = tryParseJson(raw.slice(start, i + 1));
        if (parsed.ok && isPlainObject(parsed.value)) objectMatches.push(parsed.value);
        start = -1;
      }
    }
  }
  return objectMatches.length === 1 ? objectMatches[0] : undefined;
}

const UUID_PATTERN = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;

/** Deterministically resolve citations for a bare structured JSON payload strictly
 * from UUIDs already present in the Host's verified delivery ledger. */
function deriveVerifiedBareCitations(serialized: string, records: ReadonlyMap<string, ContextRecord>): string[] {
  if (!records.size) return [];
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const match of serialized.matchAll(UUID_PATTERN)) {
    const raw = match[0]!;
    const resolved = records.has(raw) ? raw : records.has(raw.toLowerCase()) ? raw.toLowerCase() : undefined;
    if (resolved && !seen.has(resolved)) {
      seen.add(resolved);
      ids.push(resolved);
    }
  }
  return ids;
}

/** Parse the common outer response before resolving citations against the Host ledger. */
export function readAnswerEnvelope(raw: string): unknown {
  if (typeof raw !== 'string' || raw.length > 1_000_000)
    throw new AgentResponseError('The model response exceeds the answer size limit.', 'response_too_large');
  const clean = raw
    .trim()
    .replace(/^```(?:json)?\s*\n?/, "")
    .replace(/\n?```$/, "");
  const direct = tryParseJson(clean);
  if (direct.ok) return direct.value;
  const extracted = extractUniqueJsonObject(raw);
  if (extracted) return extracted;
  throw new AgentResponseError(
    "The model did not return a valid evidence-backed response. Please retry.", 'invalid_json',
  );
}

const MOTE_META_FENCE_PATTERN = /\n*```mote-meta\s*\n([\s\S]*?)\n?```\s*$/;

function parseStreamedMarkdownEnvelope(raw: string): {answer: string; draft?: unknown; rememberCurrentMessage?: unknown} | undefined {
  if (typeof raw !== 'string' || raw.length > 1_000_000) {
    throw new AgentResponseError('The model response exceeds the answer size limit.', 'response_too_large');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new AgentResponseError('The model response must contain a non-empty answer.', 'invalid_shape');
  }
  // Backwards-compatible fallback: if a model or fixture still emits the classic
  // {"answer": "...", "citationIds": [...]} envelope, delegate to the JSON parser.
  if (trimmed.startsWith('{') || trimmed.startsWith('```json')) {
    const clean = trimmed.replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```$/, '');
    const parsed = tryParseJson(clean);
    if (parsed.ok && isPlainObject(parsed.value) && typeof parsed.value.answer === 'string' && Array.isArray(parsed.value.citationIds)) {
      return undefined;
    }
  }
  let body = trimmed;
  let draft: unknown;
  let rememberCurrentMessage: unknown;
  const metaMatch = MOTE_META_FENCE_PATTERN.exec(body);
  if (metaMatch) {
    body = body.slice(0, metaMatch.index).trimEnd();
    const parsedMeta = tryParseJson(metaMatch[1]!.trim());
    if (!parsedMeta.ok || !isPlainObject(parsedMeta.value)) {
      throw new AgentResponseError('The trailing mote-meta block must be one valid JSON object.', 'invalid_shape');
    }
    const unknownKeys = Object.keys(parsedMeta.value).filter(key => key !== 'draft' && key !== 'rememberCurrentMessage');
    if (unknownKeys.length) {
      throw new AgentResponseError('The trailing mote-meta block may contain only draft and rememberCurrentMessage.', 'invalid_shape');
    }
    draft = parsedMeta.value.draft;
    rememberCurrentMessage = parsedMeta.value.rememberCurrentMessage;
  }
  if (!body.trim()) {
    throw new AgentResponseError('The model response must contain a non-empty answer.', 'invalid_shape');
  }
  return {answer: body, ...(draft !== undefined ? {draft} : {}), ...(rememberCurrentMessage !== undefined ? {rememberCurrentMessage} : {})};
}

export function parseAnswer(raw: string, records: ReadonlyMap<string, ContextRecord>, options: {draft?: boolean;currentInstruction?:boolean;currentAction?:boolean;selectChatMemory?:boolean;allowBareStructuredAnswer?:boolean;allowObjectStructuredAnswer?:boolean;strictAnchorQuotes?:boolean;streamMarkdown?:boolean;evidenceAnchors?:readonly EvidenceAnchor[];extraCitationText?:string} = {}) {
  if (options.streamMarkdown) {
    const markdown = parseStreamedMarkdownEnvelope(raw);
    if (markdown) {
      let answerText = markdown.answer;
      let rawAnswerBytes: number | undefined;
      if (options.evidenceAnchors?.length) {
        rawAnswerBytes = Buffer.byteLength(answerText);
        const expanded = expandEvidenceAnchors(answerText, options.evidenceAnchors, options.strictAnchorQuotes);
        if (!expanded.ok) throw new AgentResponseError(expanded.feedback, 'host_validation',false,undefined,undefined,{origin:'parser',problem:'invalid_anchor'});
        if (expanded.changed) answerText = expanded.text;
      }
      const citationSource = options.extraCitationText ? `${answerText}\n${options.extraCitationText}` : answerText;
      const ids = deriveVerifiedBareCitations(citationSource, records);
      validateInlineCitations(answerText, ids, records.keys());
      let draftProposal: AssistantDraftProposal | undefined;
      if (markdown.draft !== undefined) {
        if (!options.draft) {
          if (markdown.draft !== null) {
            throw new AgentResponseError('The model returned a draft when the host did not request one. Omit the draft field.', 'invalid_shape');
          }
        } else if (markdown.draft !== null) {
          const parsed = assistantDraftProposalSchema.safeParse(markdown.draft);
          if (!parsed.success || parsed.data.input && !options.currentInstruction || parsed.data.input === 'current-action' && !options.currentAction) {
            throw new AgentResponseError('The model draft must contain a nonempty goal and only the Host-permitted current-input selection.', 'invalid_shape');
          }
          draftProposal = {...parsed.data, goal: parsed.data.goal.trim()};
        }
      }
      return {
        answer: answerText,
        ...(rawAnswerBytes !== undefined ? {rawAnswerBytes} : {}),
        citations: ids.map(id => {
          const record = records.get(id)!;
          const {displayObservedAt: _, ...rawMetadata} = (record.metadata ?? {}) as Record<string, unknown>;
          const metadata = recordMetadataSchema.safeParse(rawMetadata);
          const mediaExcerpt = metadata.success ? metadata.data.media?.sessions.map(session => [session.title, session.artist, session.album, session.appName].filter(Boolean).join(' · ')).join(' / ') : undefined;
          return {
            id,
            capturedAt: record.capturedAt,
            appName: record.appName,
            excerpt: excerptSlice(evidenceExcerpt(record) || record.summary || mediaExcerpt || '', 600),
            ...(typeof record.contentAt === 'string' ? {contentAt: record.contentAt} : {}),
            ...(fileEvidenceSchema.safeParse(record.fileEvidence).success ? {fileEvidence: fileEvidenceSchema.parse(record.fileEvidence)} : {}),
            ...(record.provenance ? {provenance: record.provenance as import('./types.js').Citation['provenance']} : {}),
          };
        }),
        ...(draftProposal ? {draftProposal} : {}),
        ...(options.selectChatMemory && markdown.rememberCurrentMessage === true ? {rememberCurrentMessage: true as const} : {}),
      };
    }
  }
  const decoded=readAnswerEnvelope(raw) as {answer?:unknown;citationIds?:unknown;draft?:unknown;rememberCurrentMessage?:unknown};
  if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
    throw new AgentResponseError(
      'The model response must be one JSON object with answer and citationIds.', 'invalid_shape',
    );
  }
  // The product's validator still owns every field and proof. A bare object
  // cannot acquire ordinary Chat citations or draft authority from this adapter;
  // it may only reference records already verified in the Host ledger.
  const hasNonEnvelopeKey = Object.keys(decoded).some(key => key !== 'answer' && key !== 'citationIds' && key !== 'draft');
  const bare = Boolean(
    options.allowBareStructuredAnswer &&
    !options.draft &&
    !Object.hasOwn(decoded, 'citationIds') &&
    !Object.hasOwn(decoded, 'draft') &&
    (!Object.hasOwn(decoded, 'answer') || hasNonEnvelopeKey),
  );
  const unwrappedObjectAnswer = Boolean(
    !bare &&
    options.allowBareStructuredAnswer &&
    !options.draft &&
    decoded.citationIds === undefined &&
    decoded.draft === undefined &&
    isPlainObject(decoded.answer),
  );
  let value:typeof decoded;
  if (bare) {
    value = {answer: JSON.stringify(decoded), citationIds: []};
  } else if (unwrappedObjectAnswer) {
    value = {answer: JSON.stringify(decoded.answer), citationIds: []};
  } else {
    value = decoded;
  }
  // For structured non-prose tasks, accept a plain JSON object inside answer
  // and serialize it deterministically so the product validator owns every
  // field and proof without requiring manual double-escaping of large JSON.
  if (!bare && !unwrappedObjectAnswer && options.allowObjectStructuredAnswer && value.answer !== null && typeof value.answer === 'object' && !Array.isArray(value.answer)) {
    value = {...value, answer: JSON.stringify(value.answer)};
  }
  if (typeof value.answer !== 'string' || !value.answer.trim()) {
    const detail = value.answer === undefined
      ? 'The model response is missing a non-empty string answer field.'
      : value.answer !== null && typeof value.answer === 'object'
        ? 'The model response set answer to a JSON object or array instead of a non-empty string. Return user-facing text or serialized JSON as a string inside answer.'
        : 'The model response must contain a non-empty string answer field.';
    throw new AgentResponseError(detail, 'invalid_shape');
  }
  let answerText: string = value.answer;
  let expandedAnchorIds: string[] = [];
  let rawAnswerBytes: number | undefined;
  if (options.evidenceAnchors?.length) {
    rawAnswerBytes = Buffer.byteLength(answerText);
    const expanded = expandEvidenceAnchors(answerText, options.evidenceAnchors, options.strictAnchorQuotes);
    if (!expanded.ok) {
      throw new AgentResponseError(expanded.feedback, 'host_validation',false,undefined,undefined,{origin:'parser',problem:'invalid_anchor'});
    }
    if (expanded.changed) answerText = expanded.text;
    expandedAnchorIds = expanded.expandedIds;
  }
  if (bare || unwrappedObjectAnswer) {
    const citationSource = options.extraCitationText ? `${answerText}\n${options.extraCitationText}` : answerText;
    value = {...value, answer: answerText, citationIds: deriveVerifiedBareCitations(citationSource, records)};
  } else if (options.evidenceAnchors?.length && Array.isArray(value.citationIds) && value.citationIds.every(id => typeof id === 'string')) {
    const anchorByKey = new Map(options.evidenceAnchors.map(item => [item.anchor, item.id]));
    const resolved = (value.citationIds as string[]).map(id => {
      const m = /^\[?\s*S0*([1-9]\d*)\s*\]?$/i.exec(id.trim());
      return m ? (anchorByKey.get(`S${String(Number(m[1])).padStart(2, '0')}`) ?? id) : id;
    });
    value = {...value, answer: answerText, citationIds: [...new Set([...resolved, ...expandedAnchorIds.filter(id => records.has(id))])]};
  }
  if (!Array.isArray(value.citationIds) || value.citationIds.some((id) => typeof id !== 'string')) {
    throw new AgentResponseError(
      'The model response must contain citationIds as an array of retrieved evidence ID strings (use [] when none apply).', 'invalid_shape',
    );
  }
  const ids = [...new Set(value.citationIds as string[])];
  if (ids.some((id) => !records.has(id)))
    throw new AgentResponseError(
      "The model cited evidence that was not retrieved in this run.", 'unretrieved_citation',
    );
  // Bare structured answers have no ordinary Chat citation envelope; the
  // product's own validateOutput owns every field and evidence proof.
  if (!bare && !unwrappedObjectAnswer) validateInlineCitations(answerText, ids, records.keys());
  let draftProposal: AssistantDraftProposal | undefined;
  if (value.draft !== undefined) {
    // A draft is a semantic proposal. It never carries scope, identity,
    // revision or capability. A permitted current Action branch is still only
    // proposed content for one opaque Host target, never execution authority.
    if (!options.draft) {
      // A null draft carries no proposal or authority; ignore it defensively
      // while still rejecting any non-null draft when the host did not opt in.
      if (value.draft !== null) {
        throw new AgentResponseError(
          'The model returned a draft when the host did not request one. Omit the draft field.', 'invalid_shape',
        );
      }
    } else if (value.draft !== null) {
      const parsed = assistantDraftProposalSchema.safeParse(value.draft);
      if (!parsed.success || parsed.data.input && !options.currentInstruction || parsed.data.input==='current-action'&&!options.currentAction)
        throw new AgentResponseError(
          "The model draft must contain a nonempty goal and only the Host-permitted current-input selection.", 'invalid_shape',
        );
      draftProposal = {...parsed.data,goal: parsed.data.goal.trim()};
    }
  }
  return {
    answer: answerText,
    ...(rawAnswerBytes !== undefined ? {rawAnswerBytes} : {}),
    citations: ids.map((id) => {
      const record = records.get(id)!;
      const {displayObservedAt:_, ...rawMetadata} = (record.metadata ?? {}) as Record<string,unknown>;
      const metadata = recordMetadataSchema.safeParse(rawMetadata);
      const mediaExcerpt = metadata.success ? metadata.data.media?.sessions.map(session => [session.title, session.artist, session.album, session.appName].filter(Boolean).join(' · ')).join(' / ') : undefined;
      return {
        id,
        capturedAt: record.capturedAt,
        appName: record.appName,
        excerpt: excerptSlice(evidenceExcerpt(record) || record.summary || mediaExcerpt || "",600),
        ...(typeof record.contentAt==='string'?{contentAt:record.contentAt}:{}),
        ...(fileEvidenceSchema.safeParse(record.fileEvidence).success?{fileEvidence:fileEvidenceSchema.parse(record.fileEvidence)}:{}),
        ...(record.provenance?{provenance:record.provenance as import('./types.js').Citation['provenance']}:{}),
      };
    }),
    ...(draftProposal ? {draftProposal} : {}),
    ...(options.selectChatMemory&&value.rememberCurrentMessage===true?{rememberCurrentMessage:true as const}:{}),
  };
}

