import type {PgDatabase} from './pg-database.js';
import {visibleCaptureSql} from './file-access.js';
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
  const sourceKind = prov?.providerMeta?.browser ? 'custom' : safeSlug(input.source, 'capture');
  const isNote = input.source === 'note';
  const isFile = input.source === 'file' || Boolean(blobHash);
  const modality: CanonicalIngestEnvelopeInput['modality'] = isNote
    ? 'document'
    : isFile
      ? 'blob'
      : 'event';
  const mime = prov?.mimeType ?? input.imageMime;
  const text = prov?.providerMeta?.browser ? input.ocrText : (input.ocrText ?? '').trim();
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
    ...(prov?.providerMeta ? { providerMeta: prov.providerMeta } : {}),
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

  // Browser records are observations, even when the page labels a message
  // "user". They never take the authored-document or Coding dialogue path.
  if (item.providerMeta?.browser) {
    return {
      id, modality: 'event', sourceId: source.id, sourceKind, deviceId, platform,
      externalId: item.externalId, revision: item.revision, observedAt: item.observedAt,
      title: item.title, text: item.text, uri: item.uri, deleted: item.deleted,
      event: { kind: item.kind }, providerMeta: item.providerMeta,
    };
  }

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
      ...(item.providerMeta ? { providerMeta: item.providerMeta } : {}),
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
      ...(item.providerMeta ? { providerMeta: item.providerMeta } : {}),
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
    ...(item.providerMeta ? { providerMeta: item.providerMeta } : {}),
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

export async function hydrateDerivedCaptureText(db:PgDatabase,ids:readonly string[]){
  // A file capture's content_text contains searchable titles even when
  // its original body is empty. Only a body can replace the derived text.
  const body="CASE WHEN i.capture_source='file' THEN i.body_text ELSE i.content_text END";
  const rows=await db.all<{id:string;body:string;kind:string;output:string;artifact:unknown}>(`
    SELECT i.id,${body} body,CASE WHEN o.kind='file_artifact' THEN o.revision ELSE o.kind END kind,
      CASE WHEN o.kind<>'file_artifact' THEN o.content_text END output,
      CASE WHEN o.kind='file_artifact' THEN o.metadata_json END artifact
    FROM items i LEFT JOIN item_outputs o ON o.item_id=i.id AND o.current AND btrim(${body})=''
      AND o.kind NOT IN ('file_snapshot_text','file_snapshot_index','perception_result','image_product')
    WHERE i.id=ANY($1) AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.canonical_item_id IS NULL
      AND ${visibleCaptureSql(db)} ORDER BY i.id,o.created_at DESC,o.id`,[ids]);
  const result=new Map<string,string>(),ranks=new Map<string,number>();
  for(const r of rows){
    const rank=r.body.trim()?-1:ARTIFACT_PRIORITY[r.kind]??99;
    if(rank>=(ranks.get(r.id)??99))continue;
    const text=r.body.trim()||r.output?.trim()||extractTranscriptText(undefined,r.artifact);
    if(text){result.set(r.id,text);ranks.set(r.id,rank);}
  }
  return result;
}
export async function isCaptureShadowed(store:Store,captureId:string){
  return !!await store.db.get('SELECT 1 FROM items WHERE id=$1 AND deleted_at IS NULL AND canonical_item_id IS NOT NULL',[captureId])
    ||!!await findCanonicalDuplicateCapture(store,captureId);
}
export async function listAllShadowedIds(db:PgDatabase,store?:Store){
  const shadowed=store?await listShadowedCaptureIds(store):new Set<string>();
  for(const row of await db.all<{id:string}>('SELECT id FROM items WHERE canonical_item_id IS NOT NULL AND deleted_at IS NULL'))
    shadowed.add(row.id);
  return shadowed;
}
