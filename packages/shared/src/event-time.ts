import { z } from 'zod';

/** Bounded JSON record (max depth 8, max 200 keys per object, max 32,000 serialized chars,
 * rejects prototype-pollution keys). Used for `originalMetadata` and `providerMeta`. */
export const boundedJsonRecordSchema: z.ZodType<Record<string, unknown>> = z.unknown().superRefine((value, ctx) => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    ctx.addIssue({ code: 'custom', message: 'Metadata must be a plain JSON object' });
    return;
  }
  const stack: { value: unknown; depth: number }[] = [{ value, depth: 0 }];
  let valid = true;
  while (stack.length && valid) {
    const item = stack.pop()!;
    if (item.depth > 8) { valid = false; break; }
    if (item.value === null || typeof item.value === 'boolean' || typeof item.value === 'string') continue;
    if (typeof item.value === 'number') { valid = Number.isFinite(item.value); continue; }
    if (typeof item.value !== 'object') { valid = false; break; }
    const keys = Object.keys(item.value);
    if (keys.length > 200 || (!Array.isArray(item.value) && Object.getPrototypeOf(item.value) !== Object.prototype && Object.getPrototypeOf(item.value) !== null)) {
      valid = false;
      break;
    }
    const record = item.value as Record<string, unknown>;
    for (const key of keys) {
      if (['__proto__', 'prototype', 'constructor'].includes(key)) { valid = false; break; }
      stack.push({ value: record[key], depth: item.depth + 1 });
    }
  }
  if (!valid || JSON.stringify(value).length > 32000) {
    ctx.addIssue({ code: 'custom', message: 'Metadata must be bounded JSON (32,000 characters, depth 8)' });
  }
}) as z.ZodType<Record<string, unknown>>;

export interface CallRecordingMetadata {
  readonly isCallRecording: boolean;
  readonly contactName?: string;
  readonly phoneNumber?: string;
  readonly localTimestamp?: string;
  readonly isServiceNumber: boolean;
  readonly filenameTerms: string[];
}

const SERVICE_NUMBER_PATTERN = /^(?:100\d{2}|95\d{3,5}|96\d{3,5}|400\d{7}|800\d{7}|110|119|120|122|123\d{2}|106\d{5,})$/;
const PURE_PHONE_PATTERN = /^(?:\+?\d[\d\s-]{5,18}\d)$/;
const AUDIO_EXTENSION_PATTERN = /\.(?:mp3|m4a|wav|amr|aac|ogg|opus|flac|3gp|wma)$/i;

function stripExtension(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  return base.replace(/\.[a-z0-9]{1,8}$/i, '').trim();
}

function formatCompactTimestamp(digits: string): string | undefined {
  if (!/^\d{14}$/.test(digits)) return undefined;
  const y = digits.slice(0, 4), m = digits.slice(4, 6), d = digits.slice(6, 8);
  const H = digits.slice(8, 10), M = digits.slice(10, 12), S = digits.slice(12, 14);
  const year = Number(y), month = Number(m), day = Number(d), hour = Number(H), minute = Number(M), second = Number(S);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59 || second > 59) return undefined;
  return `${y}-${m}-${d}T${H}:${M}:${S}`;
}

function normalizePhone(raw: string): string {
  return raw.replace(/[\s-]+/g, '').trim();
}

function extractTerms(contactName?: string): string[] {
  if (!contactName) return [];
  const cleaned = contactName.replace(/[()（）【】[\]_,，。！？!?]+/g, ' ').trim();
  if (!cleaned || PURE_PHONE_PATTERN.test(cleaned)) return [];
  const parts = cleaned.split(/\s+/).filter(part => part.length >= 2 && part.length <= 32);
  return [...new Set([cleaned, ...parts])].slice(0, 6);
}

/** Single deterministic parser for Android/iOS call recording filename conventions.
 * Never invents personal identities; extracts only explicit filename tokens. */
export function parseCallRecordingFilename(filename: string): CallRecordingMetadata {
  const stem = stripExtension(filename);
  // Pattern 1: "<Contact>(<Phone>)_<YYYYMMDDHHMMSS>" (e.g., MIUI / HyperOS / ColorOS)
  let match = /^(.+?)\(([+\d\s-]{3,20})\)_(\d{14})(?:_\d+)?$/.exec(stem);
  if (match) {
    const rawContact = match[1]!.trim(), phone = normalizePhone(match[2]!), localTimestamp = formatCompactTimestamp(match[3]!);
    const contactName = PURE_PHONE_PATTERN.test(rawContact) ? undefined : rawContact;
    return {
      isCallRecording: true,
      ...(contactName ? { contactName } : {}),
      phoneNumber: phone,
      ...(localTimestamp ? { localTimestamp } : {}),
      isServiceNumber: SERVICE_NUMBER_PATTERN.test(phone),
      filenameTerms: extractTerms(contactName),
    };
  }
  // Pattern 2: "<Phone>_<YYYYMMDDHHMMSS>" (including 3-5 digit service shortcodes like 10086/95555)
  match = /^([+\d][\d\s-]{1,18}\d)_(\d{14})(?:_\d+)?$/.exec(stem);
  if (match) {
    const phone = normalizePhone(match[1]!), localTimestamp = formatCompactTimestamp(match[2]!);
    return {
      isCallRecording: true,
      phoneNumber: phone,
      ...(localTimestamp ? { localTimestamp } : {}),
      isServiceNumber: SERVICE_NUMBER_PATTERN.test(phone),
      filenameTerms: [],
    };
  }
  // Pattern 3: "<Contact>_<YYYYMMDD>_<HHMMSS>" (with optional trailing counter)
  match = /^(.+?)[_-](\d{8})[_-](\d{6})(?:[_-]\d+)?$/.exec(stem);
  if (match) {
    const rawContact = match[1]!.trim(), localTimestamp = formatCompactTimestamp(match[2]! + match[3]!);
    const phone = PURE_PHONE_PATTERN.test(rawContact) ? normalizePhone(rawContact) : undefined;
    const contactName = phone ? undefined : rawContact;
    return {
      isCallRecording: Boolean(localTimestamp),
      ...(contactName ? { contactName } : {}),
      ...(phone ? { phoneNumber: phone } : {}),
      ...(localTimestamp ? { localTimestamp } : {}),
      isServiceNumber: Boolean(phone && SERVICE_NUMBER_PATTERN.test(phone)),
      filenameTerms: extractTerms(contactName),
    };
  }
  // Pattern 3b: "<Contact>_<YYYY-MM-DD HH-MM-SS>" (with optional trailing counter)
  match = /^(.+?)[_-](\d{4})-(\d{2})-(\d{2})[\s_T-](\d{2})[:-](\d{2})[:-](\d{2})(?:[_-]\d+)?$/.exec(stem);
  if (match) {
    const rawContact = match[1]!.trim();
    const localTimestamp = formatCompactTimestamp(match[2]! + match[3]! + match[4]! + match[5]! + match[6]! + match[7]!);
    const phone = PURE_PHONE_PATTERN.test(rawContact) ? normalizePhone(rawContact) : undefined;
    const contactName = phone ? undefined : rawContact;
    return {
      isCallRecording: Boolean(localTimestamp),
      ...(contactName ? { contactName } : {}),
      ...(phone ? { phoneNumber: phone } : {}),
      ...(localTimestamp ? { localTimestamp } : {}),
      isServiceNumber: Boolean(phone && SERVICE_NUMBER_PATTERN.test(phone)),
      filenameTerms: extractTerms(contactName),
    };
  }
  // Pattern 4: "<YYYY-MM-DD HH-MM-SS>" or "<YYYY-MM-DD HH-MM-SS>_<Contact>"
  match = /^(\d{4})-(\d{2})-(\d{2})[\s_T](\d{2})[:-](\d{2})[:-](\d{2})(?:[_-](.+))?$/.exec(stem);
  if (match) {
    const localTimestamp = formatCompactTimestamp(match[1]! + match[2]! + match[3]! + match[4]! + match[5]! + match[6]!);
    const rawContact = match[7]?.trim();
    const phone = rawContact && PURE_PHONE_PATTERN.test(rawContact) ? normalizePhone(rawContact) : undefined;
    const contactName = rawContact && !phone ? rawContact : undefined;
    return {
      isCallRecording: Boolean(localTimestamp && rawContact),
      ...(contactName ? { contactName } : {}),
      ...(phone ? { phoneNumber: phone } : {}),
      ...(localTimestamp ? { localTimestamp } : {}),
      isServiceNumber: Boolean(phone && SERVICE_NUMBER_PATTERN.test(phone)),
      filenameTerms: extractTerms(contactName),
    };
  }
  return { isCallRecording: false, isServiceNumber: false, filenameTerms: [] };
}

export const eventTimeBases = ['occurred', 'recorded', 'scheduled', 'observed', 'inferred', 'unknown'] as const;
export type EventTimeBasis = (typeof eventTimeBases)[number];
export const eventTimePrecisions = ['instant', 'day', 'month', 'year', 'range'] as const;
export type EventTimePrecision = (typeof eventTimePrecisions)[number];

export interface ResolvedEventTime {
  /** Authoritative or inferred event start (UTC ISO), or null when `basis === 'unknown'`. */
  readonly start: string | null;
  /** Authoritative or inferred event end (UTC ISO), or null when `basis === 'unknown'`. */
  readonly end: string | null;
  /** Non-null chronological index timestamp (`start ?? capturedAt`). */
  readonly effectiveAt: string;
  /** Non-null chronological range end (`end ?? stateSeries last sample ?? effectiveAt`). */
  readonly effectiveEnd: string;
  readonly basis: EventTimeBasis;
  readonly precision: EventTimePrecision;
  readonly source: string;
}

export type EventTimeRecordInput = {
  capturedAt: string;
  source?: string;
  mime?: string | null;
  windowTitle?: string;
  durationMs?: number;
  stateSeries?: { samples?: ReadonlyArray<{ at?: string; durationMs?: number }> };
  metadata?: { uiPage?: { observations?: { firstAt?: string; lastAt?: string } } };
  provenance?: {
    mimeType?: string;
    modifiedAt?: string;
    calendar?: { start?: string; end?: string; allDay?: boolean; timeZone?: string };
    metadata?: { file?: { deviceTimeZone?: string } };
    document?: {
      path?: string;
      recordedAt?: string;
      occurredAt?: string;
      inferredAt?: string;
      inferredPrecision?: 'instant' | 'day' | 'month' | 'year';
      inferredBasis?: string;
      timeBasis?: 'recorded' | 'occurred' | 'unknown';
      coding?: { role?: string };
      codingMessages?: ReadonlyArray<{ recordedAt?: string }>;
      activity?: { time?: { precision?: string; start?: string; end?: string } };
      originalMetadata?: Record<string, unknown>;
    };
  };
};

export const MODIFIED_AT_EARLIER_THRESHOLD_MS = 60_000;
const SAME_INSTANT_TOLERANCE_MS = 5_000;

function isoOrNull(raw: string | undefined): string | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

/** Convert a wall-clock `YYYY-MM-DDTHH:MM:SS` string in an explicit IANA timezone to UTC ISO. */
export function resolveLocalTimestampToIso(localTimestamp: string, timeZone?: string): { iso: string; precision: 'instant' | 'day' } | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/.exec(localTimestamp);
  if (!m) return null;
  const year = Number(m[1]), month = Number(m[2]), day = Number(m[3]);
  const hour = Number(m[4]), minute = Number(m[5]), second = Number(m[6]);
  const tz = timeZone?.trim();
  if (tz) {
    try {
      const targetWall = Date.UTC(year, month - 1, day, hour, minute, second);
      let guess = targetWall;
      const fmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
      for (let i = 0; i < 2; i++) {
        const parts = fmt.formatToParts(new Date(guess));
        const get = (t: string) => Number(parts.find(p => p.type === t)?.value ?? '0');
        const wall = Date.UTC(get('year'), get('month') - 1, get('day'), get('hour') === 24 ? 0 : get('hour'), get('minute'), get('second'));
        guess -= wall - targetWall;
      }
      return { iso: new Date(guess).toISOString(), precision: 'instant' };
    } catch {
      /* fall through to noon-UTC civil-day precision */
    }
  }
  const iso = isoOrNull(`${m[1]}-${m[2]}-${m[3]}T12:00:00.000Z`);
  return iso ? { iso, precision: 'day' } : null;
}

function extractMetadataInferredDate(meta: Record<string, unknown> | undefined): { iso: string; precision: EventTimePrecision; source: string } | null {
  if (!meta || typeof meta !== 'object') return null;
  const candidates: Array<[unknown, string]> = [
    [meta.inferredAt, 'originalMetadata.inferredAt'],
    [meta.inferredDate, 'originalMetadata.inferredDate'],
    [meta.filenameDate, 'originalMetadata.filenameDate'],
    [meta.inferred_date, 'originalMetadata.inferred_date'],
    [(meta.dateInference as Record<string, unknown> | undefined)?.date, 'originalMetadata.dateInference'],
    [(meta.filenameInference as Record<string, unknown> | undefined)?.date, 'originalMetadata.filenameInference'],
  ];
  for (const [raw, source] of candidates) {
    if (typeof raw !== 'string') continue;
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
      const iso = isoOrNull(`${trimmed}T12:00:00.000Z`);
      if (iso) return { iso, precision: 'day', source };
    }
    if (/^\d{4}-\d{2}$/.test(trimmed)) {
      const iso = isoOrNull(`${trimmed}-15T12:00:00.000Z`);
      if (iso) return { iso, precision: 'month', source };
    }
    if (/^\d{4}$/.test(trimmed)) {
      const iso = isoOrNull(`${trimmed}-07-01T12:00:00.000Z`);
      if (iso) return { iso, precision: 'year', source };
    }
    const exact = isoOrNull(trimmed);
    if (exact) return { iso: exact, precision: 'instant', source };
  }
  return null;
}

function extractAudioFilenameDate(record: EventTimeRecordInput): { iso: string; precision: EventTimePrecision; source: string } | null {
  const mime = record.mime ?? record.provenance?.mimeType ?? '';
  const rawName = record.windowTitle || record.provenance?.document?.path || '';
  if (!rawName) return null;
  const isAudio = mime.startsWith('audio/') || AUDIO_EXTENSION_PATTERN.test(rawName);
  if (!isAudio) return null;
  const parsed = parseCallRecordingFilename(rawName);
  if (!parsed.localTimestamp) return null;
  const resolved = resolveLocalTimestampToIso(parsed.localTimestamp, record.provenance?.metadata?.file?.deviceTimeZone);
  return resolved ? { iso: resolved.iso, precision: resolved.precision, source: 'filename.call_recording' } : null;
}

/** Single source of truth for resolving a capture's event time and time-basis
 * provenance (`occurred`, `recorded`, `scheduled`, `observed`, `inferred`, `unknown`).
 * Priority:
 * 1. `calendar.start` (`scheduled`)
 * 2. `document.occurredAt` (`occurred`, when `timeBasis === 'occurred'`)
 * 3. `document.recordedAt` (`recorded`, when `timeBasis !== 'unknown'`)
 * 4. `codingMessages` span (`recorded`)
 * 5. `document.activity.time.start` (`recorded`)
 * 6. `document.inferredAt` / `originalMetadata` inferred hints (`inferred`)
 * 7. Audio/call-recording filename timestamp (`inferred`, via `parseCallRecordingFilename`)
 * 8. `provenance.modifiedAt` >= 60s earlier than ingest (`inferred`, `source: 'file.modifiedAt'`)
 * 9. Undated file / `timeBasis === 'unknown'` -> `unknown` (`added_fallback`)
 * 10. Live capture -> `observed` (`capture.live`) */
export function resolveCaptureEventTime(record: EventTimeRecordInput): ResolvedEventTime {
  const capturedIso = isoOrNull(record.capturedAt) ?? record.capturedAt;
  const capturedMs = Date.parse(capturedIso);
  const stateLast = isoOrNull(record.stateSeries?.samples?.at(-1)?.at);
  const calendar = record.provenance?.calendar;
  const calStart = isoOrNull(calendar?.start);
  if (calStart) {
    const calEnd = isoOrNull(calendar?.end) ?? calStart;
    return {
      start: calStart, end: calEnd, effectiveAt: calStart, effectiveEnd: calEnd,
      basis: 'scheduled', precision: calendar?.allDay ? 'day' : 'instant', source: 'calendar',
    };
  }
  const document = record.provenance?.document;
  if (document?.timeBasis === 'occurred') {
    const occurred = isoOrNull(document.occurredAt);
    if (occurred) return { start: occurred, end: occurred, effectiveAt: occurred, effectiveEnd: occurred, basis: 'occurred', precision: 'instant', source: 'document.occurredAt' };
  }
  if (document?.timeBasis !== 'unknown') {
    const recorded = isoOrNull(document?.recordedAt);
    if (recorded) return { start: recorded, end: recorded, effectiveAt: recorded, effectiveEnd: recorded, basis: 'recorded', precision: 'instant', source: 'document.recordedAt' };
  }
  if (document?.coding?.role === 'transcript' && document.codingMessages?.length) {
    const times = document.codingMessages.map(span => Date.parse(span.recordedAt ?? ''));
    if (times.every(Number.isFinite)) {
      const start = new Date(Math.min(...times)).toISOString(), end = new Date(Math.max(...times)).toISOString();
      return { start, end, effectiveAt: start, effectiveEnd: end, basis: 'recorded', precision: 'instant', source: 'coding.messages' };
    }
  }
  const actStart = isoOrNull(document?.activity?.time?.start);
  if (actStart) {
    const actEnd = isoOrNull(document?.activity?.time?.end) ?? actStart;
    const rawPrec = document?.activity?.time?.precision;
    const precision: EventTimePrecision = rawPrec === 'day' ? 'day' : rawPrec === 'range' ? 'range' : 'instant';
    return { start: actStart, end: actEnd, effectiveAt: actStart, effectiveEnd: actEnd, basis: 'recorded', precision, source: 'document.activity' };
  }
  const explicitInferred = isoOrNull(document?.inferredAt);
  if (explicitInferred) {
    return {
      start: explicitInferred, end: explicitInferred, effectiveAt: explicitInferred, effectiveEnd: explicitInferred,
      basis: 'inferred', precision: document?.inferredPrecision ?? 'day', source: document?.inferredBasis ?? 'document.inferredAt',
    };
  }
  const metaInferred = extractMetadataInferredDate(document?.originalMetadata);
  if (metaInferred) {
    return {
      start: metaInferred.iso, end: metaInferred.iso, effectiveAt: metaInferred.iso, effectiveEnd: metaInferred.iso,
      basis: 'inferred', precision: metaInferred.precision, source: metaInferred.source,
    };
  }
  const isFileOrUnknown = record.source === 'file' || document?.timeBasis === 'unknown';
  if (isFileOrUnknown) {
    const callInferred = extractAudioFilenameDate(record);
    if (callInferred) {
      return {
        start: callInferred.iso, end: callInferred.iso, effectiveAt: callInferred.iso, effectiveEnd: callInferred.iso,
        basis: 'inferred', precision: callInferred.precision, source: callInferred.source,
      };
    }
    const modIso = isoOrNull(record.provenance?.modifiedAt);
    if (modIso) {
      const modMs = Date.parse(modIso);
      if (
        Number.isFinite(modMs) &&
        (!Number.isFinite(capturedMs) || (capturedMs - modMs >= MODIFIED_AT_EARLIER_THRESHOLD_MS && modMs <= capturedMs + 86_400_000))
      ) {
        return {
          start: modIso, end: modIso, effectiveAt: modIso, effectiveEnd: modIso,
          basis: 'inferred', precision: 'instant', source: 'file.modifiedAt',
        };
      }
    }
  }
  if (document?.timeBasis === 'unknown' || (record.source === 'file' && !document?.occurredAt && !document?.recordedAt)) {
    const fallbackEnd = stateLast ?? capturedIso;
    return { start: null, end: null, effectiveAt: capturedIso, effectiveEnd: fallbackEnd, basis: 'unknown', precision: 'instant', source: 'added_fallback' };
  }
  const effectiveEnd = stateLast ?? capturedIso;
  return { start: capturedIso, end: effectiveEnd, effectiveAt: capturedIso, effectiveEnd, basis: 'observed', precision: 'instant', source: 'capture.live' };
}

/** A document's effective event/recording time (UTC ISO). */
export function sourceContentTime(record: EventTimeRecordInput): string {
  return resolveCaptureEventTime(record).effectiveAt;
}

export interface ContentTimeFallbackInput {
  readonly contentAt?: string;
  readonly ingestedAt?: string;
  readonly title?: string;
  readonly modifiedAt?: string;
  readonly timeZone?: string;
}

/** Resolve the effective content timestamp (epoch ms) for historical-backfill
 * and age-decay checks using the single unified `parseCallRecordingFilename`
 * and `resolveLocalTimestampToIso` / `modifiedAt` (>= 60s earlier) contract. */
export function effectiveContentTimeMs(input: ContentTimeFallbackInput): number | undefined {
  const contentMs = input.contentAt ? Date.parse(input.contentAt) : NaN;
  const ingestedMs = input.ingestedAt ? Date.parse(input.ingestedAt) : NaN;
  const fellBackToIngested = !Number.isFinite(contentMs)
    || (Number.isFinite(ingestedMs) && Math.abs(contentMs - ingestedMs) <= SAME_INSTANT_TOLERANCE_MS);

  if (!fellBackToIngested) return contentMs;

  if (input.title) {
    const meta = parseCallRecordingFilename(input.title);
    if (meta.localTimestamp) {
      const resolved = resolveLocalTimestampToIso(meta.localTimestamp, input.timeZone ?? 'UTC');
      if (resolved) {
        const parsed = Date.parse(resolved.iso);
        if (Number.isFinite(parsed) && (!Number.isFinite(ingestedMs) || parsed <= ingestedMs + 86_400_000)) {
          return parsed;
        }
      }
    }
  }

  if (input.modifiedAt) {
    const modMs = Date.parse(input.modifiedAt);
    if (Number.isFinite(modMs) && (!Number.isFinite(ingestedMs) || ingestedMs - modMs >= MODIFIED_AT_EARLIER_THRESHOLD_MS)) {
      return modMs;
    }
  }

  return Number.isFinite(contentMs) ? contentMs : (Number.isFinite(ingestedMs) ? ingestedMs : undefined);
}

export function isHistoricalContentBackfill(input: ContentTimeFallbackInput, maxAgeMs: number): boolean {
  if (!Number.isFinite(maxAgeMs) || maxAgeMs < 0) return false;
  const ingestedMs = input.ingestedAt ? Date.parse(input.ingestedAt) : NaN;
  if (!Number.isFinite(ingestedMs)) return false;
  const contentMs = effectiveContentTimeMs(input);
  if (contentMs === undefined) return false;
  return ingestedMs - contentMs > maxAgeMs;
}
