import { createHash, randomUUID } from 'node:crypto';
import type {PgDatabase,PgTransaction} from './pg-database.js';
import {visibleCaptureSql} from './file-access.js';
import {revokeMemoryEvidence} from './memory-evidence-revocation.js';
import {lockEvidence,writeChanges,removeArtifacts} from './pg-evidence.js';
import {bumpProjectionRevision} from './projection-revisions.js';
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
  type ItemOutputKind,
} from './unified-storage.js';
import { StoreError } from './store-error.js';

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
  readonly metadata?: Record<string, unknown>;
}

export interface ItemOutputInput {
  readonly expectedRevision?: string;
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
  // A page title can look like a recording filename. It is not identity proof.
  if (envelope.providerMeta?.browser) return { participants: [], ownerRole: 'unknown' };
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

// The capture and canonical envelope writers share one winner selection,
// including withdrawal of derived content when a previously visible peer loses.
export async function regroupIngestSiblings(db:PgDatabase,tx:PgTransaction,itemId:string,ts:string,
  assetHash:string|null,semanticFp:string|null,existing?:{asset_hash:string|null;semantic_fingerprint:string|null}){
  let canonicalItemId:string|null=null;
  const promotedSiblingIds:string[]=[];
  const regroup=async(hash:string|null,semantic:string|null)=>{
    if(!hash&&!semantic)return;
    const rows=await tx.all<Omit<SiblingCandidate,'observed_at'>&{observed_at:Date}>(`
      SELECT id,source_id,source_kind,observed_at,canonical_item_id FROM items
      WHERE (asset_hash=$1 OR semantic_fingerprint=$2) AND deleted_at IS NULL AND NOT privacy_excluded
        AND (metadata_json ? 'ingestFingerprint' OR (capture_source='calendar' AND semantic_fingerprint=$2
          AND EXISTS (SELECT FROM connector_sync_state h WHERE h.kind='source_head' AND h.current
            AND h.item_id=items.source_id AND h.revision=items.external_id AND h.content_text=items.id)))
      ORDER BY id FOR UPDATE`,[hash,semantic]);
    const ranked=rankSiblings(rows.map(row=>({...row,observed_at:row.observed_at.toISOString()})));
    const multiple=new Set(rows.map(row=>row.source_id)).size>1;
    for(const row of ranked){
      const winner=multiple&&row!==ranked[0]?ranked[0]!.id:null;
      if(row.id===itemId)canonicalItemId=winner;
      if(row.canonical_item_id===winner)continue;
      await tx.run('UPDATE items SET canonical_item_id=$2,updated_at=$3 WHERE id=$1',[row.id,winner,ts]);
      if(row.id!==itemId){
        if(!promotedSiblingIds.includes(row.id))promotedSiblingIds.push(row.id);
        if(winner){
          const stale=await removeArtifacts(tx,[],[row.id]);
          await revokeMemoryEvidence(db,[row.id,...stale],false);
        }
      }
    }
  };
  if(existing&&(existing.asset_hash!==assetHash||existing.semantic_fingerprint!==semanticFp))
    await regroup(existing.asset_hash,existing.semantic_fingerprint);
  await regroup(assetHash,semanticFp);
  return {canonicalItemId,promotedSiblingIds};
}

export class IngestPipeline {
  private readonly now: () => string;
  constructor(private readonly db: PgDatabase, private readonly options: IngestPipelineOptions = {}) {
    this.now = options.now ?? (() => new Date().toISOString());
  }

  async upsertSource(input: IngestSourceInput) {
    await this.db.run(`INSERT INTO sources(id,kind,name,device_id,platform,enabled,excluded,owner_account_json,config_json,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$10)
      ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,name=coalesce(nullif(excluded.name,''),sources.name),
        device_id=COALESCE(excluded.device_id,sources.device_id),platform=excluded.platform,
        enabled=excluded.enabled,excluded=excluded.excluded,
        owner_account_json=COALESCE(excluded.owner_account_json,sources.owner_account_json),
        config_json=coalesce(nullif(excluded.config_json,'{}'),sources.config_json),updated_at=excluded.updated_at`,
      [input.id,input.kind,input.name??'',input.deviceId,input.platform??'other',input.enabled??true,
        input.excluded??false,input.ownerAccount,input.config??{},this.now()]);
  }

  async ensureAsset(input: IngestAssetInput) {
    await this.db.run(`INSERT INTO assets(hash,bytes,parts,format,mime,metadata_json,created_at)
      VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [input.hash,input.bytes,input.parts??1,'chunks',input.mime??'application/octet-stream',input.metadata??{},this.now()]);
  }

  async addEvidenceLink(input: EvidenceLinkInput) {
    await this.db.transaction(async tx=>{
      if(['item','capture'].includes(input.targetType) && !await tx.get(
        'SELECT id FROM items WHERE id=$1 AND deleted_at IS NULL AND NOT privacy_excluded FOR SHARE',[input.targetId]))
        throw new StoreError('Evidence unavailable',410);
      await tx.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at)
        VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(owner_type,owner_id,target_type,target_id,role)
        DO UPDATE SET metadata_json=excluded.metadata_json`,
        [input.ownerType,input.ownerId,input.targetType,input.targetId,input.role??'evidence',input.metadata??{},this.now()]);
    });
  }

  async recordOutput(input: ItemOutputInput) {
    if(!OUTPUT_KIND_SET.has(input.kind))throw new StoreError('Disallowed item_outputs kind',422);
    return this.db.transaction(async tx=>{
      const item=await tx.get<{revision:string;body_text:string}>(`SELECT i.revision,i.body_text FROM items i
        WHERE i.id=$1 AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.canonical_item_id IS NULL
          AND ${visibleCaptureSql(this.db)} FOR UPDATE OF i`,[input.itemId]);
      if(!item)throw new StoreError('Item not found',404);
      if(input.expectedRevision!==undefined&&item.revision!==input.expectedRevision)throw new StoreError('Item revision changed',409);
      const id=input.id??randomUUID(), current=input.current!==false, ts=this.now();
      if(current)await tx.run('UPDATE item_outputs SET current=false,updated_at=$1 WHERE item_id=$2 AND kind=$3 AND current',[ts,input.itemId,input.kind]);
      const saved=await tx.run(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$8) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,
        content_text=excluded.content_text,metadata_json=excluded.metadata_json,current=excluded.current,updated_at=excluded.updated_at
        WHERE item_outputs.item_id=excluded.item_id AND item_outputs.kind=excluded.kind`,
        [id,input.itemId,input.kind,input.revision??'1',input.contentText,input.metadata??{},current,ts]);
      if(!saved.changes)throw new StoreError('Output identity conflict',409);
      await this.rebuildItemContentText(tx,input.itemId,item.body_text);
      await writeChanges(tx,[input.itemId],'upsert');
      await bumpProjectionRevision(this.db,'ideas-content','library');
      return id;
    });
  }

  private async rebuildItemContentText(tx:PgTransaction,id:string,body:string) {
    const outputs=await tx.all<{content_text:string}>(`SELECT content_text FROM item_outputs
      WHERE item_id=$1 AND current AND content_text!='' AND kind NOT IN ('file_artifact','file_coverage','file_snapshot_text','file_snapshot_index','file_review')
      ORDER BY CASE kind WHEN 'transcript' THEN 0 WHEN 'asr' THEN 1 WHEN 'refinement' THEN 2 WHEN 'document_text' THEN 3 WHEN 'ocr' THEN 4 ELSE 5 END,created_at,id`,[id]);
    const fused=[...new Set([body,...outputs.map(o=>o.content_text)].map(s=>s.trim()).filter(Boolean))].join('\n\n');
    await tx.run(`UPDATE items SET content_text=$2,search_text=concat_ws(chr(10),title,$2::text,summary),
      embedding=NULL,embedding_model=NULL,updated_at=$3 WHERE id=$1`,[id,fused,this.now()]);
  }

  async ingest(raw:CanonicalIngestEnvelopeInput) {
    return (await this.ingestBatch([raw]))[0]!;
  }

  async ingestBatch(raw:readonly CanonicalIngestEnvelopeInput[]) {
    const envelopes=raw.map(e=>canonicalIngestEnvelopeSchema.parse(e));
    return this.db.transaction(async tx=>{
      await lockEvidence(tx,envelopes.flatMap(e=>[
        JSON.stringify([e.sourceId,e.externalId]),...(e.id?[e.id]:[]),
        ...(e.blob?.assetHash?[e.blob.assetHash]:[]),...(e.semanticFingerprint?[e.semanticFingerprint]:[])
      ]));
      const results:IngestResult[]=[];
      for(const envelope of envelopes)results.push(await this.ingestInTx(tx,envelope));
      if(results.some(r=>!r.deduplicated))await bumpProjectionRevision(this.db,'ideas-content','library');
      return results;
    });
  }

  private async ingestInTx(tx:PgTransaction,envelope:CanonicalIngestEnvelope):Promise<IngestResult>{
    const ts=this.now();
    await tx.run(`INSERT INTO sources(id,kind,name,device_id,platform,created_at,updated_at)
      VALUES($1,$2,$2,$3,$4,$5,$5) ON CONFLICT DO NOTHING`,[envelope.sourceId,envelope.sourceKind,envelope.deviceId,envelope.platform,ts]);
    const source=await tx.get<{owner_account_json:Record<string,unknown>;enabled:boolean;excluded:boolean}>(
      'SELECT owner_account_json,enabled,excluded FROM sources WHERE id=$1 FOR SHARE',[envelope.sourceId]);
    if(!envelope.deleted&&(!source?.enabled||source.excluded))throw new StoreError('Source unavailable',403);
    const existing=await tx.get<{id:string;revision:string;asset_hash:string|null;semantic_fingerprint:string|null;payload_json:{turns?:IngestConversationTurn[]};canonical_item_id:string|null;
      deleted_at:Date|null;occurred_at:Date;time_basis:EventTimeBasis;time_source:string;owner_role:IngestOwnerRole;signature:string}>(`
      SELECT *,metadata_json->>'ingestFingerprint' AS signature FROM items
      WHERE source_id=$1 AND external_id=$2 AND fingerprint IS NULL AND metadata_json ? 'ingestFingerprint' FOR UPDATE`,
      [envelope.sourceId,envelope.externalId]);
    const signature=createHash('sha256').update(JSON.stringify(envelope)).digest('hex');
    const isAppendConversation=Boolean(envelope.modality==='conversation'&&envelope.conversation?.appendOnly);
    if(existing&&envelope.id&&existing.id!==envelope.id)throw new StoreError('Item identity conflict',409);
    if(existing?.deleted_at&&!envelope.deleted)throw new StoreError('Item deleted',410);
    if(existing?.revision===envelope.revision&&Boolean(existing.deleted_at)===Boolean(envelope.deleted)){
      if(existing.signature===signature)return {
        id:existing.id,created:false,updated:false,deduplicated:true,shadowed:existing.canonical_item_id!==null,
        canonicalItemId:existing.canonical_item_id,promotedSiblingIds:[],shouldProcess:false,needsAsr:false,
        occurredAt:existing.occurred_at.toISOString(),timeBasis:existing.time_basis,timeSource:existing.time_source,ownerRole:existing.owner_role
      };
      if(!isAppendConversation)throw new StoreError('Conflicting item revision',409);
    }
    const itemId=existing?.id??envelope.id??randomUUID();
    if(!existing&&await tx.get("SELECT 1 FROM changes WHERE id=$1 AND operation='delete'",[itemId]))throw new StoreError('Item deleted',410);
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
          const parsed = existing.payload_json as { turns?: IngestConversationTurn[] };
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
      await this.ensureAsset({
        hash: envelope.blob.assetHash,
        bytes: envelope.blob.sizeBytes ?? 0,
        mime: envelope.blob.mimeType ?? envelope.mimeType ?? 'application/octet-stream',
      });
    }

    const resolvedTime = resolveEnvelopeEventTime(effectiveEnvelope);
    const { participants, ownerRole } = bindParticipantsAndOwnerRole(
      effectiveEnvelope,
      this.options.getOwnerIdentity?.(),
      source?.owner_account_json,
      this.options.getOwnerSpeakerForItem?.(itemId),
    );

    const mime = envelope.blob?.mimeType ?? envelope.mimeType ?? null;
    const assetHash = envelope.blob?.assetHash ?? null;
    const semanticFp = envelope.semanticFingerprint ?? null;
    const kind = envelope.sourceKind;
    const deletedAt = envelope.deleted ? ts : null;
    const fields={
      kind,modality:envelope.modality,source_id:envelope.sourceId,source_kind:kind,external_id:envelope.externalId,
      revision:envelope.revision,semantic_fingerprint:semanticFp,canonical_item_id:null,device_id:envelope.deviceId,
      device_name:envelope.deviceName??'',platform:envelope.platform,observed_at:envelope.observedAt,modified_at:envelope.modifiedAt,
      occurred_at:resolvedTime.occurredAt,occurred_end:resolvedTime.occurredEnd,context_at:resolvedTime.occurredAt,
      context_end:resolvedTime.occurredEnd??resolvedTime.occurredAt,event_time_basis:resolvedTime.basis,time_basis:resolvedTime.basis,
      time_precision:resolvedTime.precision,time_source:resolvedTime.source,participants_json:JSON.stringify(participants),
      owner_role:ownerRole,title:envelope.title,body_text:bodyText,summary:envelope.summary,uri:envelope.uri,mime,asset_hash:assetHash,
      payload_json:payload,provider_meta_json:envelope.providerMeta??{},metadata_json:{ingestFingerprint:signature},
      index_status:'ready',privacy_excluded:envelope.privacyExcluded??false,updated_at:ts,deleted_at:deletedAt
    };
    const names=Object.keys(fields),values=Object.values(fields);
    if(existing){
      const chunks=await tx.all<{id:string}>('SELECT id FROM item_chunks WHERE item_id=$1 FOR UPDATE',[itemId]);
      const inputs=[itemId,...chunks.map(r=>r.id)];
      const obsolete=await removeArtifacts(tx,[],inputs);
      await revokeMemoryEvidence(this.db,[...inputs,...obsolete],!!envelope.deleted||!!envelope.privacyExcluded);
      await tx.run(`UPDATE items SET ${names.map((n,i)=>n+'=$'+(i+2))} WHERE id=$1`,[itemId,...values]);
      await tx.run('UPDATE item_outputs SET current=false WHERE item_id=$1 AND current',[itemId]);
      await tx.run('DELETE FROM item_chunks WHERE item_id=$1',[itemId]);
    }else{
      const inserted=await tx.run(`INSERT INTO items(id,${names},created_at)
        VALUES($1,${names.map((_,i)=>'$'+(i+2))},$${values.length+2}) ON CONFLICT DO NOTHING`,[itemId,...values,ts]);
      if(!inserted.changes)throw new StoreError('Item identity conflict',409);
    }
    const transcript=envelope.blob?.transcript;
    const hasPreProvidedTranscript=Boolean(transcript);
    if(transcript&&!envelope.deleted){
      await tx.run(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,created_at,updated_at)
        VALUES($1,$2,'transcript',$3,$4,$5,$6,$6)`,[randomUUID(),itemId,envelope.revision,
        transcript.text||renderConversationText(transcript.turns??[]),
        {language:transcript.language,turns:transcript.turns,preProvided:true},ts]);
    }
    await this.rebuildItemContentText(tx,itemId,bodyText);
    const {canonicalItemId,promotedSiblingIds}=await regroupIngestSiblings(this.db,tx,itemId,ts,assetHash,semanticFp,existing);
    await writeChanges(tx,[itemId],envelope.deleted?'delete':'upsert');
    await writeChanges(tx,promotedSiblingIds,'supersede');
    const shadowed = canonicalItemId !== null;
    const shouldProcess = !envelope.deleted && !envelope.privacyExcluded && !shadowed;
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
