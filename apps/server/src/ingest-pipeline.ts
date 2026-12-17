import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  canonicalIngestEnvelopeSchema,
  parseCallRecordingFilename,
  resolveCaptureEventTime,
  type CanonicalIngestEnvelope,
  type CanonicalIngestEnvelopeInput,
  type EventTimeBasis,
  type EventTimePrecision,
  type IngestConversationTurn,
  type IngestOwnerRole,
  type IngestParticipant,
} from '@mote/shared';
import {
  ALLOWED_ITEM_OUTPUT_KINDS,
  installV2CoreOverlay,
  isV2ExternalContentFts,
  upsertItemFts,
  type ItemOutputKind,
} from './unified-storage.js';
import { StoreError } from './evidence-store.js';

export interface OwnerIdentitySnapshot {
  readonly canonicalName?: string;
  readonly aliases?: readonly string[];
  readonly phoneNumbers?: readonly string[];
  readonly ownerSpeakerLabels?: readonly string[];
  readonly accountHandles?: readonly string[];
}

export interface IngestSourceInput {
  readonly id: string;
  readonly kind: string;
  readonly name?: string;
  readonly deviceId?: string | null;
  readonly platform?: string;
  readonly enabled?: boolean;
  readonly excluded?: boolean;
  readonly ownerAccount?: Record<string, unknown> | null;
  readonly config?: Record<string, unknown>;
}

export interface IngestAssetInput {
  readonly hash: string;
  readonly bytes: number;
  readonly mime?: string;
  readonly parts?: number;
  readonly format?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface ItemOutputInput {
  readonly id?: string;
  readonly itemId: string;
  readonly kind: ItemOutputKind;
  readonly revision?: string;
  readonly contentText: string;
  readonly metadata?: Record<string, unknown>;
  readonly current?: boolean;
}

export interface EvidenceLinkInput {
  readonly ownerType: string;
  readonly ownerId: string;
  readonly targetType: string;
  readonly targetId: string;
  readonly role?: string;
  readonly metadata?: Record<string, unknown>;
}

export interface IngestResult {
  readonly id: string;
  readonly created: boolean;
  readonly updated: boolean;
  readonly deduplicated: boolean;
  readonly shadowed: boolean;
  readonly canonicalItemId: string | null;
  readonly promotedSiblingIds: readonly string[];
  /** False when shadowed by a higher-precedence duplicate or deleted/unchanged. */
  readonly shouldProcess: boolean;
  /** False when not audio/blob, shadowed, deleted, or pre-provided transcript already present. */
  readonly needsAsr: boolean;
  readonly occurredAt: string;
  readonly timeBasis: EventTimeBasis;
  readonly timeSource: string;
  readonly ownerRole: IngestOwnerRole;
}

export interface IngestPipelineOptions {
  readonly now?: () => string;
  readonly getOwnerIdentity?: () => OwnerIdentitySnapshot | undefined;
  readonly getOwnerSpeakerForItem?: (itemId: string) => string | undefined;
  readonly skipOverlay?: boolean;
}

const OUTPUT_KIND_SET = new Set<string>(ALLOWED_ITEM_OUTPUT_KINDS);

function normalizeToken(value: string): string {
  return value.trim().toLocaleLowerCase().replace(/[\s\-_()（）【】[\]·.,，。]+/g, '');
}

function normalizePhone(value: string): string {
  return value.replace(/[\s\-()+]/g, '').trim();
}

/** Source precedence for byte-identical or semantically-identical cross-source duplicates:
 * live/synced sources (0) > device/unknown (1) > static upload/import archives (2). */
export function ingestSourcePrecedence(sourceKind: string | null | undefined): number {
  if (!sourceKind) return 1;
  const k = sourceKind.toLowerCase();
  if (k === 'upload' || k === 'import' || k === 'zip-import' || k === 'archive-upload') return 2;
  if (k.startsWith('local-') || k.includes('sync') || k.includes('connector') || k.includes('recording') || k === 'lark' || k === 'gmail' || k === 'google-calendar' || k === 'feishu' || k === 'dingtalk' || k === 'notion' || k === 'slack' || k === 'coding-agent') return 0;
  return 1;
}

function isAudioMimeOrName(mime?: string, fileName?: string): boolean {
  if (mime && mime.toLowerCase().startsWith('audio/')) return true;
  if (fileName && /\.(?:mp3|m4a|wav|amr|aac|ogg|opus|flac|3gp|wma)$/i.test(fileName)) return true;
  return false;
}

function isoOrFallback(raw: string | undefined, fallback: string): string {
  if (!raw) return fallback;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : fallback;
}

function renderConversationText(turns: readonly IngestConversationTurn[]): string {
  return turns
    .map(t => {
      const label = t.speaker?.trim() || (t.speakerRole === 'owner' ? 'Owner' : t.speakerRole === 'agent' ? 'Assistant' : t.speakerRole === 'other' ? 'Other' : '');
      return label ? `${label}: ${t.text}` : t.text;
    })
    .filter(Boolean)
    .join('\n');
}

function mergeConversationTurns(
  existing: readonly IngestConversationTurn[],
  incoming: readonly IngestConversationTurn[],
): IngestConversationTurn[] {
  const byId = new Map<string, IngestConversationTurn>();
  for (const t of existing) byId.set(t.id, t);
  for (const t of incoming) byId.set(t.id, t);
  return [...byId.values()].sort((a, b) => {
    const ae = a.order?.entry ?? Number.MAX_SAFE_INTEGER;
    const be = b.order?.entry ?? Number.MAX_SAFE_INTEGER;
    if (ae !== be) return ae - be;
    const aev = a.order?.event ?? 0;
    const bev = b.order?.event ?? 0;
    if (aev !== bev) return aev - bev;
    const at = a.occurredAt ? Date.parse(a.occurredAt) : (a.startMs ?? 0);
    const bt = b.occurredAt ? Date.parse(b.occurredAt) : (b.startMs ?? 0);
    if (at !== bt) return at - bt;
    return a.id.localeCompare(b.id);
  });
}

function resolveEnvelopeEventTime(envelope: CanonicalIngestEnvelope): {
  occurredAt: string;
  occurredEnd: string | null;
  basis: EventTimeBasis;
  precision: EventTimePrecision;
  source: string;
} {
  if (envelope.occurredAt && envelope.timeBasis && envelope.timeBasis !== 'unknown') {
    const start = isoOrFallback(envelope.occurredAt, envelope.observedAt);
    const end = envelope.occurredEnd ? isoOrFallback(envelope.occurredEnd, start) : null;
    return {
      occurredAt: start,
      occurredEnd: end,
      basis: envelope.timeBasis,
      precision: envelope.timePrecision ?? 'instant',
      source: envelope.timeSource ?? 'envelope.occurredAt',
    };
  }

  const turns = envelope.conversation?.turns ?? [];
  const turnTimes = turns
    .map(t => (t.occurredAt ? Date.parse(t.occurredAt) : NaN))
    .filter(Number.isFinite);
  if (turnTimes.length > 0 && !envelope.occurredAt) {
    const start = new Date(Math.min(...turnTimes)).toISOString();
    const end = new Date(Math.max(...turnTimes)).toISOString();
    return { occurredAt: start, occurredEnd: end, basis: 'recorded', precision: 'instant', source: 'conversation.turns' };
  }

  const isFileLike = envelope.modality === 'blob' || envelope.modality === 'document' || Boolean(envelope.modifiedAt);
  const resolved = resolveCaptureEventTime({
    capturedAt: envelope.observedAt,
    source: isFileLike ? 'file' : envelope.sourceKind,
    mime: envelope.blob?.mimeType ?? envelope.mimeType ?? null,
    windowTitle: envelope.blob?.fileName ?? envelope.title,
    durationMs: envelope.event?.durationMs ?? envelope.blob?.durationMs,
    provenance: {
      mimeType: envelope.blob?.mimeType ?? envelope.mimeType,
      modifiedAt: envelope.modifiedAt,
      calendar: envelope.event?.start
        ? {
            start: envelope.event.start,
            end: envelope.event.end,
            allDay: envelope.event.allDay,
            timeZone: envelope.event.timeZone,
          }
        : undefined,
      metadata: envelope.deviceTimeZone ? { file: { deviceTimeZone: envelope.deviceTimeZone } } : undefined,
      document: envelope.occurredAt
        ? {
            recordedAt: envelope.occurredAt,
            timeBasis:
              envelope.timeBasis === 'occurred' || envelope.timeBasis === 'recorded' || envelope.timeBasis === 'unknown'
                ? envelope.timeBasis
                : 'recorded',
          }
        : envelope.timeBasis === 'unknown'
          ? { timeBasis: 'unknown' }
          : undefined,
    },
  });
  return {
    occurredAt: resolved.effectiveAt,
    occurredEnd: resolved.end ?? (envelope.occurredEnd ? isoOrFallback(envelope.occurredEnd, resolved.effectiveAt) : null),
    basis: resolved.basis,
    precision: resolved.precision,
    source: resolved.source,
  };
}

function bindParticipantsAndOwnerRole(
  envelope: CanonicalIngestEnvelope,
  ownerIdentity: OwnerIdentitySnapshot | undefined,
  sourceOwnerAccount: Record<string, unknown> | undefined,
  ownerSpeakerLabel: string | undefined,
): { participants: IngestParticipant[]; ownerRole: IngestOwnerRole } {
  const ownerNames = new Set<string>();
  const ownerPhones = new Set<string>();
  const ownerHandles = new Set<string>();
  const ownerSpeakers = new Set<string>();

  if (ownerIdentity?.canonicalName) ownerNames.add(normalizeToken(ownerIdentity.canonicalName));
  for (const alias of ownerIdentity?.aliases ?? []) ownerNames.add(normalizeToken(alias));
  for (const phone of ownerIdentity?.phoneNumbers ?? []) ownerPhones.add(normalizePhone(phone));
  for (const handle of ownerIdentity?.accountHandles ?? []) ownerHandles.add(handle.trim().toLowerCase());
  for (const sp of ownerIdentity?.ownerSpeakerLabels ?? []) ownerSpeakers.add(sp.trim().toLowerCase());
  if (ownerSpeakerLabel) ownerSpeakers.add(ownerSpeakerLabel.trim().toLowerCase());
  if (sourceOwnerAccount) {
    for (const k of ['id', 'userId', 'openId', 'accountId', 'email', 'handle', 'senderId']) {
      const v = sourceOwnerAccount[k];
      if (typeof v === 'string' && v.trim()) ownerHandles.add(v.trim().toLowerCase());
    }
    if (typeof sourceOwnerAccount.name === 'string' && sourceOwnerAccount.name.trim()) {
      ownerNames.add(normalizeToken(sourceOwnerAccount.name));
    }
  }
  ownerNames.delete('');
  ownerPhones.delete('');

  const participants: IngestParticipant[] = (envelope.participants ?? []).map(p => ({ ...p }));

  // Enrich from call-recording filename tokens when absent.
  const filename = envelope.blob?.fileName ?? envelope.title;
  if (filename && isAudioMimeOrName(envelope.blob?.mimeType ?? envelope.mimeType, filename)) {
    const meta = parseCallRecordingFilename(filename);
    if (meta.isCallRecording && (meta.contactName || meta.phoneNumber)) {
      const exists = participants.some(
        p =>
          (meta.phoneNumber && p.phoneNumber && normalizePhone(p.phoneNumber) === normalizePhone(meta.phoneNumber)) ||
          (meta.contactName && p.name && normalizeToken(p.name) === normalizeToken(meta.contactName)),
      );
      if (!exists) {
        participants.push({
          ...(meta.contactName ? { name: meta.contactName } : {}),
          ...(meta.phoneNumber ? { phoneNumber: meta.phoneNumber } : {}),
          role: 'unknown',
        });
      }
    }
  }

  // Classify owner participant matches.
  let hasOwner = false;
  let hasOther = false;
  for (const p of participants) {
    if (p.role === 'unknown') {
      const matchesHandle = Boolean(
        (p.id && ownerHandles.has(p.id.trim().toLowerCase())) ||
        (p.handle && ownerHandles.has(p.handle.trim().toLowerCase())) ||
        (p.email && ownerHandles.has(p.email.trim().toLowerCase())),
      );
      const matchesPhone = Boolean(p.phoneNumber && ownerPhones.has(normalizePhone(p.phoneNumber)));
      const matchesName = Boolean(p.name && ownerNames.has(normalizeToken(p.name)));
      const matchesSpeaker = Boolean(p.speakerLabel && ownerSpeakers.has(p.speakerLabel.trim().toLowerCase()));
      if (matchesHandle || matchesPhone || matchesName || matchesSpeaker) {
        p.role = 'owner';
      } else if (p.name || p.phoneNumber || p.email || p.id || p.handle) {
        p.role = 'other';
      }
    }
    if (p.role === 'owner') hasOwner = true;
    else if (p.role === 'other' || p.role === 'agent') hasOther = true;
  }

  if (envelope.ownerRole && envelope.ownerRole !== 'unknown') {
    return { participants, ownerRole: envelope.ownerRole };
  }
  const hasOwnerTurn = (envelope.conversation?.turns ?? []).some(t => t.speakerRole === 'owner');
  if (hasOwnerTurn) return { participants, ownerRole: 'participant' };
  if (hasOwner && !hasOther) return { participants, ownerRole: 'author' };
  if (hasOwner && hasOther) return { participants, ownerRole: 'participant' };
  if (envelope.document?.contentRole === 'authored') return { participants, ownerRole: 'author' };
  if (hasOther) return { participants, ownerRole: 'observer' };
  return { participants, ownerRole: 'unknown' };
}

type SiblingCandidate = {
  id: string;
  source_id: string;
  source_kind: string;
  observed_at: string;
  canonical_item_id: string | null;
};

function rankSiblings(candidates: SiblingCandidate[]): SiblingCandidate[] {
  return [...candidates].sort((a, b) => {
    const pa = ingestSourcePrecedence(a.source_kind);
    const pb = ingestSourcePrecedence(b.source_kind);
    if (pa !== pb) return pa - pb;
    if (a.observed_at !== b.observed_at) return a.observed_at < b.observed_at ? -1 : 1;
    if (a.source_id !== b.source_id) return a.source_id < b.source_id ? -1 : 1;
    return a.id.localeCompare(b.id);
  });
}

function runInTx<T>(db: DatabaseSync, fn: () => T): T {
  const own = !db.isTransaction;
  if (own) db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    if (own) db.exec('COMMIT');
    return out;
  } catch (error) {
    if (own && db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

/** Single canonical ingest pipeline for all ingress channels (device capture,
 * file-sync, connectors, imports, coding agents, notes, MCP, and plugins). */
export class IngestPipeline {
  private readonly now: () => string;
  private readonly externalFts: boolean;

  constructor(
    private readonly db: DatabaseSync,
    private readonly options: IngestPipelineOptions = {},
  ) {
    this.now = options.now ?? (() => new Date().toISOString());
    if (!options.skipOverlay) installV2CoreOverlay(db);
    this.externalFts = isV2ExternalContentFts(db);
  }

  upsertSource(input: IngestSourceInput): void {
    const ts = this.now();
    this.db.prepare(`
      INSERT INTO sources(id,kind,name,device_id,platform,enabled,excluded,owner_account_json,config_json,created_at,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(id) DO UPDATE SET
        kind=excluded.kind,
        name=CASE WHEN excluded.name!='' THEN excluded.name ELSE sources.name END,
        device_id=COALESCE(excluded.device_id,sources.device_id),
        platform=excluded.platform,
        enabled=excluded.enabled,
        excluded=excluded.excluded,
        owner_account_json=COALESCE(excluded.owner_account_json,sources.owner_account_json),
        config_json=CASE WHEN excluded.config_json='{}' AND sources.config_json!='{}' THEN sources.config_json ELSE excluded.config_json END,
        updated_at=excluded.updated_at
    `).run(
      input.id,
      input.kind,
      input.name ?? '',
      input.deviceId ?? null,
      input.platform ?? 'other',
      input.enabled === false ? 0 : 1,
      input.excluded === true ? 1 : 0,
      input.ownerAccount ? JSON.stringify(input.ownerAccount) : null,
      JSON.stringify(input.config ?? {}),
      ts,
      ts,
    );
  }

  ensureAsset(input: IngestAssetInput): void {
    const ts = this.now();
    this.db.prepare(`
      INSERT OR IGNORE INTO assets(hash,bytes,parts,format,mime,metadata_json,created_at)
      VALUES(?,?,?,?,?,?,?)
    `).run(
      input.hash,
      input.bytes,
      input.parts ?? 1,
      input.format ?? 'chunks',
      input.mime ?? 'application/octet-stream',
      JSON.stringify(input.metadata ?? {}),
      ts,
    );
  }

  addEvidenceLink(input: EvidenceLinkInput): void {
    this.db.prepare(`
      INSERT OR REPLACE INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at)
      VALUES(?,?,?,?,?,?,?)
    `).run(
      input.ownerType,
      input.ownerId,
      input.targetType,
      input.targetId,
      input.role ?? 'evidence',
      JSON.stringify(input.metadata ?? {}),
      this.now(),
    );
  }

  /** Record a derived output (OCR, ASR, transcript, summary, document_text, etc.)
   * and immediately fold it back into `items.content_text` + `items_fts`.
   * Rejects queue/dirty-flag/lease kinds at both application and SQLite CHECK levels. */
  recordOutput(input: ItemOutputInput): string {
    if (!OUTPUT_KIND_SET.has(input.kind)) {
      throw new StoreError(`Disallowed item_outputs kind "${input.kind}" (queues and dirty flags belong in jobs/runtime_state)`, 422);
    }
    return runInTx(this.db, () => {
      const item = this.db.prepare('SELECT id,kind,title,body_text FROM items WHERE id=?').get(input.itemId) as
        | { id: string; kind: string; title: string; body_text: string }
        | undefined;
      if (!item) throw new StoreError(`Item not found: ${input.itemId}`, 404);
      const id = input.id ?? randomUUID();
      const ts = this.now();
      const isCurrent = input.current !== false;
      if (isCurrent) {
        this.db.prepare('UPDATE item_outputs SET current=0,updated_at=? WHERE item_id=? AND kind=? AND current=1').run(ts, input.itemId, input.kind);
      }
      this.db.prepare(`
        INSERT OR REPLACE INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)
      `).run(
        id,
        input.itemId,
        input.kind,
        input.revision ?? '1',
        input.contentText,
        JSON.stringify(input.metadata ?? {}),
        isCurrent ? 1 : 0,
        ts,
        ts,
      );
      this.rebuildItemContentText(input.itemId, item.kind, item.title, item.body_text);
      return id;
    });
  }

  private rebuildItemContentText(itemId: string, kind: string, title: string, bodyText: string): string {
    const outputs = this.db.prepare(
      "SELECT content_text FROM item_outputs WHERE item_id=? AND current=1 AND content_text!='' AND kind NOT IN ('file_artifact','file_coverage','file_snapshot_text','file_snapshot_index','file_review') ORDER BY CASE kind WHEN 'transcript' THEN 0 WHEN 'asr' THEN 1 WHEN 'refinement' THEN 2 WHEN 'document_text' THEN 3 WHEN 'ocr' THEN 4 ELSE 5 END, created_at ASC",
    ).all(itemId) as Array<{ content_text: string }>;
    const parts: string[] = [];
    const seen = new Set<string>();
    for (const raw of [bodyText, ...outputs.map(o => o.content_text)]) {
      const trimmed = raw.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      parts.push(trimmed);
    }
    const fused = parts.join('\n\n');
    this.db.prepare('UPDATE items SET content_text=?,updated_at=? WHERE id=?').run(fused, this.now(), itemId);
    if (!this.externalFts) {
      upsertItemFts(this.db, itemId, kind, title, fused);
    }
    return fused;
  }

  private readSourceOwnerAccount(sourceId: string): Record<string, unknown> | undefined {
    const row = this.db.prepare('SELECT owner_account_json FROM sources WHERE id=?').get(sourceId) as { owner_account_json: string | null } | undefined;
    if (!row?.owner_account_json) return undefined;
    try {
      const parsed = JSON.parse(row.owner_account_json);
      return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  ingest(rawInput: CanonicalIngestEnvelopeInput): IngestResult {
    const envelope = canonicalIngestEnvelopeSchema.parse(rawInput);
    return runInTx(this.db, () => this.ingestInTx(envelope));
  }

  ingestBatch(rawInputs: readonly CanonicalIngestEnvelopeInput[]): IngestResult[] {
    const envelopes = rawInputs.map(i => canonicalIngestEnvelopeSchema.parse(i));
    return runInTx(this.db, () => envelopes.map(e => this.ingestInTx(e)));
  }

  private ingestInTx(envelope: CanonicalIngestEnvelope): IngestResult {
    const ts = this.now();
    // Ensure source row exists lazily if adapter didn't pre-register it.
    this.db.prepare(`
      INSERT OR IGNORE INTO sources(id,kind,name,device_id,platform,enabled,excluded,config_json,created_at,updated_at)
      VALUES(?,?,?,?,?,1,0,'{}',?,?)
    `).run(envelope.sourceId, envelope.sourceKind, envelope.sourceKind, envelope.deviceId, envelope.platform, ts, ts);

    const existing = this.db.prepare(
      'SELECT id,revision,body_text,payload_json,canonical_item_id,deleted_at,occurred_at,time_basis,time_source,owner_role FROM items WHERE source_id=? AND external_id=?',
    ).get(envelope.sourceId, envelope.externalId) as
      | {
          id: string;
          revision: string;
          body_text: string;
          payload_json: string;
          canonical_item_id: string | null;
          deleted_at: string | null;
          occurred_at: string;
          time_basis: string;
          time_source: string;
          owner_role: string;
        }
      | undefined;

    const isAppendConversation = Boolean(envelope.modality === 'conversation' && envelope.conversation?.appendOnly);
    if (existing && existing.revision === envelope.revision && !envelope.deleted && !existing.deleted_at && !isAppendConversation) {
      return {
        id: existing.id,
        created: false,
        updated: false,
        deduplicated: true,
        shadowed: existing.canonical_item_id !== null,
        canonicalItemId: existing.canonical_item_id,
        promotedSiblingIds: [],
        shouldProcess: false,
        needsAsr: false,
        occurredAt: existing.occurred_at,
        timeBasis: (existing.time_basis as EventTimeBasis) || 'unknown',
        timeSource: existing.time_source || 'legacy',
        ownerRole: (existing.owner_role as IngestOwnerRole) || 'unknown',
      };
    }

    const itemId = existing?.id ?? envelope.id ?? randomUUID();

    // Merge append-only conversation turns if updating an existing thread.
    let payload: Record<string, unknown> = {};
    let bodyText = envelope.text;
    let effectiveEnvelope = envelope;
    if (envelope.modality === 'event' && envelope.event) payload = { ...envelope.event };
    else if (envelope.modality === 'document' && envelope.document) payload = { ...envelope.document };
    else if (envelope.modality === 'blob' && envelope.blob) {
      const { transcript: _t, ...blobRest } = envelope.blob;
      payload = blobRest;
    } else if (envelope.modality === 'conversation' && envelope.conversation) {
      let priorTurns: IngestConversationTurn[] = [];
      if (existing && isAppendConversation) {
        try {
          const parsed = JSON.parse(existing.payload_json) as { turns?: IngestConversationTurn[] };
          if (Array.isArray(parsed.turns)) priorTurns = parsed.turns;
        } catch { /* ignore */ }
      }
      const mergedTurns = isAppendConversation
        ? mergeConversationTurns(priorTurns, envelope.conversation.turns)
        : envelope.conversation.turns;
      const mergedConv = { ...envelope.conversation, turns: mergedTurns };
      payload = mergedConv;
      effectiveEnvelope = { ...envelope, conversation: mergedConv };
      if (!bodyText && mergedTurns.length > 0) bodyText = renderConversationText(mergedTurns);
    }

    if (envelope.blob?.assetHash) {
      this.ensureAsset({
        hash: envelope.blob.assetHash,
        bytes: envelope.blob.sizeBytes ?? 0,
        mime: envelope.blob.mimeType ?? envelope.mimeType ?? 'application/octet-stream',
      });
    }

    const resolvedTime = resolveEnvelopeEventTime(effectiveEnvelope);
    const { participants, ownerRole } = bindParticipantsAndOwnerRole(
      effectiveEnvelope,
      this.options.getOwnerIdentity?.(),
      this.readSourceOwnerAccount(envelope.sourceId),
      this.options.getOwnerSpeakerForItem?.(itemId),
    );

    const mime = envelope.blob?.mimeType ?? envelope.mimeType ?? null;
    const assetHash = envelope.blob?.assetHash ?? null;
    const semanticFp = envelope.semanticFingerprint ?? null;
    const kind = envelope.sourceKind;
    const deletedAt = envelope.deleted ? ts : null;

    if (!existing) {
      this.db.prepare(`
        INSERT INTO items(
          id,kind,modality,source_id,source_kind,external_id,revision,
          canonical_item_id,semantic_fingerprint,device_id,device_name,platform,
          observed_at,modified_at,occurred_at,occurred_end,time_basis,time_precision,time_source,
          participants_json,owner_role,title,body_text,content_text,summary,uri,mime,asset_hash,
          payload_json,provider_meta_json,metadata_json,index_status,privacy_excluded,
          created_at,updated_at,deleted_at
        ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)
      `).run(
        itemId,
        kind,
        envelope.modality,
        envelope.sourceId,
        envelope.sourceKind,
        envelope.externalId,
        envelope.revision,
        null,
        semanticFp,
        envelope.deviceId,
        envelope.deviceName ?? '',
        envelope.platform,
        envelope.observedAt,
        envelope.modifiedAt ?? null,
        resolvedTime.occurredAt,
        resolvedTime.occurredEnd,
        resolvedTime.basis,
        resolvedTime.precision,
        resolvedTime.source,
        JSON.stringify(participants),
        ownerRole,
        envelope.title,
        bodyText,
        bodyText,
        envelope.summary ?? null,
        envelope.uri ?? null,
        mime,
        assetHash,
        JSON.stringify(payload),
        JSON.stringify(envelope.providerMeta ?? {}),
        '{}',
        'ready',
        envelope.privacyExcluded ? 1 : 0,
        ts,
        ts,
        deletedAt,
      );
    } else {
      this.db.prepare(`
        UPDATE items SET
          kind=?,modality=?,source_kind=?,revision=?,
          semantic_fingerprint=?,device_id=?,device_name=?,platform=?,
          observed_at=?,modified_at=?,occurred_at=?,occurred_end=?,time_basis=?,time_precision=?,time_source=?,
          participants_json=?,owner_role=?,title=?,body_text=?,summary=?,uri=?,mime=?,asset_hash=?,
          payload_json=?,provider_meta_json=?,privacy_excluded=?,updated_at=?,deleted_at=?
        WHERE id=?
      `).run(
        kind,
        envelope.modality,
        envelope.sourceKind,
        envelope.revision,
        semanticFp,
        envelope.deviceId,
        envelope.deviceName ?? '',
        envelope.platform,
        envelope.observedAt,
        envelope.modifiedAt ?? null,
        resolvedTime.occurredAt,
        resolvedTime.occurredEnd,
        resolvedTime.basis,
        resolvedTime.precision,
        resolvedTime.source,
        JSON.stringify(participants),
        ownerRole,
        envelope.title,
        bodyText,
        envelope.summary ?? null,
        envelope.uri ?? null,
        mime,
        assetHash,
        JSON.stringify(payload),
        JSON.stringify(envelope.providerMeta ?? {}),
        envelope.privacyExcluded ? 1 : 0,
        ts,
        deletedAt,
        itemId,
      );
    }

    // Store optional pre-provided transcript on blobs (e.g. cloud recordings).
    let hasPreProvidedTranscript = false;
    if (envelope.blob?.transcript && !envelope.deleted) {
      hasPreProvidedTranscript = true;
      const tText = envelope.blob.transcript.text || (envelope.blob.transcript.turns ? renderConversationText(envelope.blob.transcript.turns) : '');
      this.db.prepare("UPDATE item_outputs SET current=0,updated_at=? WHERE item_id=? AND kind='transcript' AND current=1").run(ts, itemId);
      this.db.prepare(`
        INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
        VALUES(?,?,?,?,?,?,1,?,?)
      `).run(
        randomUUID(),
        itemId,
        'transcript',
        envelope.revision,
        tText,
        JSON.stringify({
          ...(envelope.blob.transcript.language ? { language: envelope.blob.transcript.language } : {}),
          ...(envelope.blob.transcript.turns ? { turns: envelope.blob.transcript.turns } : {}),
          preProvided: true,
        }),
        ts,
        ts,
      );
    }

    this.rebuildItemContentText(itemId, kind, envelope.title, bodyText);

    // Cross-source deduplication (asset_hash or semantic_fingerprint across distinct sources).
    let canonicalItemId: string | null = null;
    const promotedSiblingIds: string[] = [];
    if (!envelope.deleted && (assetHash || semanticFp)) {
      const siblingMap = new Map<string, SiblingCandidate>();
      if (assetHash) {
        const rows = this.db.prepare(
          'SELECT id,source_id,source_kind,observed_at,canonical_item_id FROM items WHERE asset_hash=? AND deleted_at IS NULL',
        ).all(assetHash) as SiblingCandidate[];
        for (const r of rows) siblingMap.set(r.id, r);
      }
      if (semanticFp) {
        const rows = this.db.prepare(
          'SELECT id,source_id,source_kind,observed_at,canonical_item_id FROM items WHERE semantic_fingerprint=? AND deleted_at IS NULL',
        ).all(semanticFp) as SiblingCandidate[];
        for (const r of rows) siblingMap.set(r.id, r);
      }
      const distinctSources = new Set([...siblingMap.values()].map(s => s.source_id));
      if (distinctSources.size > 1) {
        const ranked = rankSiblings([...siblingMap.values()]);
        const winner = ranked[0]!;
        if (winner.id === itemId) {
          canonicalItemId = null;
          this.db.prepare('UPDATE items SET canonical_item_id=NULL,updated_at=? WHERE id=?').run(ts, itemId);
          for (const sibling of ranked.slice(1)) {
            if (sibling.canonical_item_id !== itemId) {
              this.db.prepare('UPDATE items SET canonical_item_id=?,updated_at=? WHERE id=?').run(itemId, ts, sibling.id);
              promotedSiblingIds.push(sibling.id);
            }
          }
        } else {
          canonicalItemId = winner.id;
          this.db.prepare('UPDATE items SET canonical_item_id=?,updated_at=? WHERE id=?').run(winner.id, ts, itemId);
        }
      }
    }

    const shadowed = canonicalItemId !== null;
    const shouldProcess = !envelope.deleted && !shadowed;
    const needsAsr = shouldProcess && envelope.modality === 'blob' && isAudioMimeOrName(mime ?? undefined, envelope.blob?.fileName ?? envelope.title) && !hasPreProvidedTranscript;

    return {
      id: itemId,
      created: !existing,
      updated: Boolean(existing),
      deduplicated: false,
      shadowed,
      canonicalItemId,
      promotedSiblingIds,
      shouldProcess,
      needsAsr,
      occurredAt: resolvedTime.occurredAt,
      timeBasis: resolvedTime.basis,
      timeSource: resolvedTime.source,
      ownerRole,
    };
  }
}
