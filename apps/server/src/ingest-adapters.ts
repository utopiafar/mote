import type { DatabaseSync } from 'node:sqlite';
import type {
  CanonicalIngestEnvelopeInput,
  CaptureInput,
  IngestConversationTurn,
  SourceItem,
  Transcript,
} from '@mote/shared';
import type { EvidenceStore as Store } from './evidence-store.js';
import { findCanonicalDuplicateCapture, listShadowedCaptureIds } from './cross-source-dedup.js';
import { codingDialogueText, codingHostEnvelope } from './coding-envelopes.js';
import type { ItemOutputKind } from './unified-storage.js';

type Platform = CanonicalIngestEnvelopeInput['platform'];

function safePlatform(raw: string | undefined): Platform {
  if (raw === 'macos' || raw === 'windows' || raw === 'linux' || raw === 'android' || raw === 'ios' || raw === 'import') {
    return raw;
  }
  return 'import';
}

function safeSlug(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '');
  if (cleaned.length >= 2 && /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/.test(cleaned)) return cleaned.slice(0, 128);
  return fallback;
}

function safeSourceId(raw: string | undefined, fallback: string): string {
  const cleaned = (raw ?? '').trim();
  if (cleaned && cleaned.length <= 128 && /^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(cleaned)) return cleaned;
  return fallback;
}

function isAudioLike(mime?: string | null, name?: string | null): boolean {
  if (mime && mime.toLowerCase().startsWith('audio/')) return true;
  if (name && /\.(?:mp3|m4a|wav|amr|aac|ogg|opus|flac|3gp|wma)$/i.test(name)) return true;
  return false;
}

export function captureToIngestEnvelope(
  input: CaptureInput,
  id: string,
  blobHash?: string | null,
): CanonicalIngestEnvelopeInput {
  const prov = input.provenance;
  const sourceId = safeSourceId(prov?.sourceId ?? `device:${input.deviceId}`, 'device-capture');
  const sourceKind = safeSlug(input.source, 'capture');
  const isNote = input.source === 'note';
  const isFile = input.source === 'file' || Boolean(blobHash);
  const modality: CanonicalIngestEnvelopeInput['modality'] = isNote
    ? 'document'
    : isFile
      ? 'blob'
      : 'event';
  const mime = prov?.mimeType ?? input.imageMime;
  const text = (input.ocrText ?? '').trim();
  const title = input.windowTitle ?? input.appName ?? '';
  const deviceTz = (prov?.metadata as { file?: { deviceTimeZone?: string } } | undefined)?.file?.deviceTimeZone;
  const cal = prov?.calendar as { start?: string; end?: string; allDay?: boolean; timeZone?: string; uid?: string } | undefined;
  const semanticFp = cal?.uid ? `ical:${cal.uid}` : undefined;

  return {
    id,
    modality,
    sourceId,
    sourceKind,
    externalId: prov?.externalId ?? id,
    revision: prov?.revision ?? '1',
    deviceId: safeSourceId(input.deviceId, 'device'),
    deviceName: input.deviceName ?? '',
    platform: safePlatform(input.platform),
    observedAt: input.capturedAt,
    ...(prov?.modifiedAt ? { modifiedAt: prov.modifiedAt } : {}),
    ...(prov?.document?.occurredAt ? { occurredAt: prov.document.occurredAt, timeBasis: 'occurred' as const } : {}),
    ...(prov?.document?.recordedAt && !prov?.document?.occurredAt ? { occurredAt: prov.document.recordedAt, timeBasis: 'recorded' as const } : {}),
    ...(deviceTz ? { deviceTimeZone: deviceTz } : {}),
    title,
    text,
    ...(mime ? { mimeType: mime } : {}),
    ...(prov?.uri ? { uri: prov.uri } : {}),
    ...(semanticFp ? { semanticFingerprint: semanticFp } : {}),
    privacyExcluded: Boolean(input.privacy?.excluded),
    deleted: Boolean(prov?.deleted),
    ...(modality === 'event'
      ? {
          event: {
            kind: input.source,
            ...(cal?.start ? { start: cal.start } : {}),
            ...(cal?.end ? { end: cal.end } : {}),
            ...(cal?.allDay !== undefined ? { allDay: cal.allDay } : {}),
            ...(cal?.timeZone ? { timeZone: cal.timeZone } : {}),
            ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
            ...(input.appId ? { appId: input.appId } : {}),
            ...(input.appName ? { appName: input.appName } : {}),
          },
        }
      : {}),
    ...(modality === 'document'
      ? {
          document: {
            ...(prov?.document?.path ? { path: prov.document.path } : {}),
            contentRole: isNote ? 'authored' : 'other',
          },
        }
      : {}),
    ...(modality === 'blob'
      ? {
          blob: {
            ...(blobHash && /^[a-f0-9]{64}$/.test(blobHash) ? { assetHash: blobHash } : {}),
            ...(mime ? { mimeType: mime } : {}),
            ...(title ? { fileName: title } : {}),
            ...(prov?.document?.path ? { path: prov.document.path } : {}),
            ...(input.durationMs !== undefined ? { durationMs: input.durationMs } : {}),
          },
        }
      : {}),
  };
}

export function sourceItemToIngestEnvelope(
  source: { id: string; kind: string; deviceId?: string; platform?: string },
  item: SourceItem,
  id: string,
  assetHash?: string | null,
): CanonicalIngestEnvelopeInput {
  const sourceKind = safeSlug(source.kind, 'source');
  const deviceId = safeSourceId(source.deviceId ?? source.id, 'source-device');
  const platform = safePlatform(source.platform);
  const coding = item.document?.coding;

  // Coding sessions fold incrementally into `conversation` modality (1 item per session).
  if (coding) {
    const isUser = coding.role === 'user' && coding.attribution === 'human';
    const isAgent = coding.role === 'assistant' && coding.attribution === 'agent' && ['final', 'commentary', 'partial_answer'].includes(coding.channel ?? '');
    const cleaned = isUser ? codingDialogueText(coding, item.text) : item.text;
    const isHost = isUser && (!cleaned || codingHostEnvelope(coding.provider, cleaned));
    const turns: IngestConversationTurn[] = [];
    if ((isUser || isAgent) && !isHost && cleaned) {
      turns.push({
        id: `${coding.eventId}:${coding.part}`,
        speakerRole: isUser ? 'owner' : 'agent',
        text: cleaned,
        ...(item.document?.recordedAt ? { occurredAt: item.document.recordedAt } : {}),
        ...(coding.channel ? { channel: coding.channel } : {}),
        ...(coding.order ? { order: { entry: coding.order.entry, event: coding.order.event } } : {}),
      });
    }
    const threadId = `${coding.provider}:${coding.projectKey}:${coding.sessionId}`;
    return {
      modality: 'conversation',
      sourceId: safeSourceId(source.id, 'coding-source'),
      sourceKind,
      externalId: `coding-session:${threadId}`,
      revision: item.revision,
      deviceId,
      platform,
      observedAt: item.observedAt,
      title: coding.projectName ? `${coding.provider} · ${coding.projectName}` : item.title || threadId,
      text: '',
      deleted: Boolean(item.deleted),
      conversation: {
        threadId,
        provider: safeSlug(coding.provider, 'coding'),
        ...(coding.parentSessionId ? { parentThreadId: `${coding.provider}:${coding.projectKey}:${coding.parentSessionId}` } : {}),
        projectKey: coding.projectKey,
        ...(coding.projectName ? { projectName: coding.projectName } : {}),
        ...(coding.cwd ? { cwd: coding.cwd } : {}),
        ...(coding.branch ? { branch: coding.branch } : {}),
        appendOnly: true,
        turns,
      },
      providerMeta: {
        provider: coding.provider,
        sessionId: coding.sessionId,
        eventId: coding.eventId,
        role: coding.role,
      },
    };
  }

  const cal = item.calendar as { start?: string; end?: string; allDay?: boolean; timeZone?: string; uid?: string; status?: string } | undefined;
  const calUidRaw = cal?.uid ?? item.providerMeta?.iCalUID ?? item.providerMeta?.uid ?? (item.document?.originalMetadata as Record<string, unknown> | undefined)?.iCalUID;
  const calUid = typeof calUidRaw === 'string' && calUidRaw.trim() ? calUidRaw.trim() : undefined;
  if (cal || item.kind === 'calendar') {
    return {
      id,
      modality: 'event',
      sourceId: safeSourceId(source.id, 'calendar-source'),
      sourceKind,
      externalId: item.externalId,
      revision: item.revision,
      deviceId,
      platform,
      observedAt: item.observedAt,
      ...(item.modifiedAt ? { modifiedAt: item.modifiedAt } : {}),
      title: item.title,
      text: item.text,
      ...(item.uri ? { uri: item.uri } : {}),
      ...(calUid ? { semanticFingerprint: `ical:${calUid}` } : {}),
      deleted: Boolean(item.deleted),
      event: {
        kind: 'calendar',
        ...(cal?.start ? { start: cal.start } : {}),
        ...(cal?.end ? { end: cal.end } : {}),
        ...(cal?.allDay !== undefined ? { allDay: cal.allDay } : {}),
        ...(cal?.timeZone ? { timeZone: cal.timeZone } : {}),
        ...(cal?.status === 'confirmed' || cal?.status === 'tentative' || cal?.status === 'cancelled' ? { status: cal.status } : {}),
      },
    };
  }

  // Recordings/audio with optional pre-provided cloud transcript unify into `blob`.
  const isRecordingTranscript = isAudioLike(item.mimeType, item.title) || sourceKind.includes('recording');
  if (item.kind === 'file' || isRecordingTranscript) {
    return {
      id,
      modality: 'blob',
      sourceId: safeSourceId(source.id, 'file-source'),
      sourceKind,
      externalId: item.externalId,
      revision: item.revision,
      deviceId,
      platform,
      observedAt: item.observedAt,
      ...(item.modifiedAt ? { modifiedAt: item.modifiedAt } : {}),
      ...(item.document?.recordedAt ? { occurredAt: item.document.recordedAt, timeBasis: 'recorded' as const } : {}),
      ...(item.document?.occurredAt ? { occurredAt: item.document.occurredAt, timeBasis: 'occurred' as const } : {}),
      title: item.title,
      text: isRecordingTranscript ? '' : item.text,
      ...(item.uri ? { uri: item.uri } : {}),
      ...(item.mimeType ? { mimeType: item.mimeType } : {}),
      deleted: Boolean(item.deleted),
      blob: {
        ...(assetHash && /^[a-f0-9]{64}$/.test(assetHash) ? { assetHash } : {}),
        ...(item.mimeType ? { mimeType: item.mimeType } : {}),
        ...(item.title ? { fileName: item.title } : {}),
        ...(item.document?.path ? { path: item.document.path } : {}),
        ...(isRecordingTranscript && item.text.trim() ? { transcript: { text: item.text } } : {}),
      },
    };
  }

  return {
    id,
    modality: 'document',
    sourceId: safeSourceId(source.id, 'doc-source'),
    sourceKind,
    externalId: item.externalId,
    revision: item.revision,
    deviceId,
    platform,
    observedAt: item.observedAt,
    ...(item.modifiedAt ? { modifiedAt: item.modifiedAt } : {}),
    ...(item.document?.recordedAt ? { occurredAt: item.document.recordedAt, timeBasis: 'recorded' as const } : {}),
    ...(item.document?.occurredAt ? { occurredAt: item.document.occurredAt, timeBasis: 'occurred' as const } : {}),
    title: item.title,
    text: item.text,
    ...(item.uri ? { uri: item.uri } : {}),
    ...(item.mimeType ? { mimeType: item.mimeType } : {}),
    deleted: Boolean(item.deleted),
    document: {
      ...(item.document?.path ? { path: item.document.path } : {}),
      contentRole: item.document?.contentRole === 'transcript' || item.document?.contentRole === 'summary' || item.document?.contentRole === 'reference'
        ? item.document.contentRole
        : 'authored',
    },
  };
}

export function mapFileArtifactKindToOutputKind(kind: string): ItemOutputKind | undefined {
  switch (kind) {
    case 'refined-dialogue':
    case 'corrected-dialogue':
      return 'refinement';
    case 'dialogue':
    case 'transcript':
      return 'transcript';
    case 'image-text':
      return 'ocr';
    case 'text':
      return 'document_text';
    case 'summary':
      return 'summary';
    case 'translation':
      return 'translation';
    default:
      return undefined;
  }
}

export function extractTranscriptText(transcript?: Transcript, payload?: unknown): string {
  if (transcript?.segments?.length) {
    return transcript.segments
      .map(seg => {
        const speaker = (seg as { speaker?: string }).speaker?.trim();
        const text = seg.text?.trim();
        if (!text) return '';
        return speaker ? `${speaker}: ${text}` : text;
      })
      .filter(Boolean)
      .join('\n');
  }
  if (payload && typeof payload === 'object') {
    const p = payload as Record<string, unknown>;
    if (typeof p.text === 'string' && p.text.trim()) return p.text.trim();
    if (typeof p.answer === 'string' && p.answer.trim()) return p.answer.trim();
    if (p.transcript && typeof p.transcript === 'object') {
      return extractTranscriptText(p.transcript as Transcript);
    }
  }
  return '';
}

const ARTIFACT_PRIORITY: Record<string, number> = {
  'refined-dialogue': 0,
  'corrected-dialogue': 1,
  refinement: 2,
  dialogue: 3,
  transcript: 4,
  asr: 5,
  text: 6,
  document_text: 7,
  'image-text': 8,
  ocr: 9,
  summary: 10,
};

function hasTable(db: DatabaseSync, name: string): boolean {
  return Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
}

function hasColumn(db: DatabaseSync, table: string, col: string): boolean {
  try {
    return (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some(c => c.name === col);
  } catch {
    return false;
  }
}

/** Batch-hydrate derived text for capture/item IDs whose inline `ocrText` is empty.
 * Reads fused `items.content_text` and `item_outputs` (including `kind='file_artifact'`)
 * so `FactStreamReader`, `spending-ledger`, `browsing-footprint`, and `climate-map`
 * never silently drop PDF bills or transcribed call recordings. */
export function hydrateDerivedCaptureText(db: DatabaseSync, ids: readonly string[]): Map<string, string> {
  const result = new Map<string, string>();
  if (!ids.length) return result;
  const unique = [...new Set(ids)];

  const chunkSize = 400;
  const hasItemsContent = hasTable(db, 'items') && hasColumn(db, 'items', 'content_text');
  const hasOutputs = hasTable(db, 'item_outputs');

  for (let i = 0; i < unique.length; i += chunkSize) {
    const batch = unique.slice(i, i + chunkSize);
    const marks = batch.map(() => '?').join(',');

    if (hasItemsContent) {
      const rows = db.prepare(
        `SELECT id, content_text FROM items WHERE id IN (${marks}) AND content_text IS NOT NULL AND content_text != ''`,
      ).all(...batch) as Array<{ id: string; content_text: string }>;
      for (const r of rows) {
        const trimmed = r.content_text.trim();
        if (trimmed) result.set(r.id, trimmed);
      }
    }

    const missingAfterItems = batch.filter(id => !result.has(id));
    if (missingAfterItems.length && hasOutputs) {
      const m2 = missingAfterItems.map(() => '?').join(',');
      const rows = db.prepare(
        `SELECT item_id, kind, content_text FROM item_outputs WHERE item_id IN (${m2}) AND kind != 'file_artifact' AND current = 1 AND content_text != ''`,
      ).all(...missingAfterItems) as Array<{ item_id: string; kind: string; content_text: string }>;
      const best = new Map<string, { rank: number; text: string }>();
      for (const r of rows) {
        const rank = ARTIFACT_PRIORITY[r.kind] ?? 99;
        const text = r.content_text.trim();
        if (!text) continue;
        const prev = best.get(r.item_id);
        if (!prev || rank < prev.rank) best.set(r.item_id, { rank, text });
      }
      for (const [id, entry] of best) result.set(id, entry.text);
    }

    const missingAfterOutputs = batch.filter(id => !result.has(id));
    if (missingAfterOutputs.length && hasOutputs) {
      const m3 = missingAfterOutputs.map(() => '?').join(',');
      const rows = db.prepare(
        `SELECT item_id AS capture_id, revision AS kind, metadata_json AS json FROM item_outputs WHERE item_id IN (${m3}) AND kind = 'file_artifact' AND current = 1`,
      ).all(...missingAfterOutputs) as Array<{ capture_id: string; kind: string; json: string }>;
      const best = new Map<string, { rank: number; text: string }>();
      for (const r of rows) {
        const rank = ARTIFACT_PRIORITY[r.kind] ?? 99;
        if (rank >= 99) continue;
        let text = '';
        try { text = extractTranscriptText(undefined, JSON.parse(r.json)); } catch { continue; }
        if (!text) continue;
        const prev = best.get(r.capture_id);
        if (!prev || rank < prev.rank) best.set(r.capture_id, { rank, text });
      }
      for (const [id, entry] of best) result.set(id, entry.text);
    }
  }
  return result;
}

/** Return true if a capture/item ID is shadowed by a higher-precedence cross-source duplicate
 * (checks both `items.canonical_item_id` and `file_control_state` `file_version` object hash). */
export function isCaptureShadowed(store: Store, captureId: string): boolean {
  if (hasTable(store.db, 'items') && hasColumn(store.db, 'items', 'canonical_item_id')) {
    const row = store.db.prepare('SELECT canonical_item_id FROM items WHERE id=? AND deleted_at IS NULL').get(captureId) as { canonical_item_id: string | null } | undefined;
    if (row?.canonical_item_id) return true;
  }
  return Boolean(findCanonicalDuplicateCapture(store, captureId));
}

/** Return all active capture/item IDs shadowed by a higher-precedence cross-source duplicate. */
export function listAllShadowedIds(db: DatabaseSync, store?: Store): Set<string> {
  const shadowed = store ? listShadowedCaptureIds(store) : new Set<string>();
  if (hasTable(db, 'items') && hasColumn(db, 'items', 'canonical_item_id')) {
    const rows = db.prepare('SELECT id FROM items WHERE canonical_item_id IS NOT NULL AND deleted_at IS NULL').all() as Array<{ id: string }>;
    for (const r of rows) shadowed.add(r.id);
  }
  return shadowed;
}
