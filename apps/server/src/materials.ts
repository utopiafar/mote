import {OutboundExports} from './outbound-exports.js';
import {asyncFilter,asyncFlatMap,asyncMap} from './async-collections.js';
import {forgetRetiredConversationRoots,retiredConversationRoot} from './conversation-retention.js';
import {isDeepStrictEqual} from 'node:util';
import {AsyncLocalStorage} from 'node:async_hooks';
import {lockEvidence,removeArtifacts,PgParams,substringPattern} from './pg-evidence.js';
import {MaterialCatalog} from './material-catalog.js';
import {archiveSourceVisibleSql} from './file-access.js';
import {browserFeedPredicate,browserOrigins,preferBrowserReading} from './browser-evidence-storage.js';
import {materialBlockId,materialBlockVersionId,materialEvidenceId,materialHeadId,materialPayloadId,materialRevOwnerId,materialRevisionId,MATERIAL_ANCHOR_OWNER,MATERIAL_ANCHOR_ROLE,MATERIAL_REV_OWNER} from './unified-storage.js';
import {CODING_DIALOGUE_SCHEMA_VERSION,attributionContextMetadata,documentSchema,attributionContextSchema,ownerRelationSchema,sourceContextPins,sourceOwnerAccountSchema,unknownAttributionContext,type AttributionContext,type ItemAnnotationEntry,type OwnerRelation,type CaptureRecord,type SourceContextEntry} from '@mote/shared';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {StoreError,type EvidenceStore as Store,type Range} from './evidence-store.js';
import {materialDependencyStatus,materialRequirementsSchema,type MaterialInputPin} from './material-readiness.js';
import {materialIndexRuntime,type MaterialIndexRuntime,type MaterialIndexStatus} from './material-index.js';
import type {ExecutionEngine} from './execution-engine.js';
import {ContextAnnotationStore} from './context-annotations.js';
import {InvalidationCoordinator} from './invalidation-coordinator.js';
import {IDEAS_BASE_REVISION,LIBRARY_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {SourceContextStore} from './source-context.js';
import {captureContextLineages,captureContextMembers,isCaptureContextSourceId} from './capture-context.js';
import type {LibraryMaterialType} from '@mote/shared';
import {materialTypePredicate} from './material-type-filter.js';
import {retireMemoryProducts} from './memory-evidence-revocation.js';
import {onMaterialHeadUpdated,forgetMaterialRows} from './material-retirement.js';
import {materialDerivationSchema,type MaterialDerivation} from './material-derivation.js';
import {codingMessages,codingSessionRef,codingSessionRelationsSchema,type CodingSessionRelation} from './coding-session-context.js';

export type MaterialBrowsePreview={excerpt?:string;sourceExcerpt?:string;captureId?:string};
export type MaterialBrowseFileBlock=Pick<MaterialStoredBlock,'id'|'kind'|'format'|'text'|'memberIds'|'locator'|'asset'>;

// PostgreSQL JSONB normalizes object keys and whitespace. Compare the JSON
// values, keeping the order of member arrays and ignoring omitted fields.
function sameJson(left:unknown,right:unknown){
  return isDeepStrictEqual(JSON.parse(JSON.stringify(left??null)),JSON.parse(JSON.stringify(right??null)));
}

const MATERIAL_PREFIX='mat_';
const materialIdSchema=z.string().regex(/^mat_[a-f0-9]{64}$/);
const revisionSchema=z.string().regex(/^[a-f0-9]{64}$/);
const nameSchema=z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._/-]*$/);
const locatorSchema=z.record(z.unknown()).refine(value=>{
  try{JSON.stringify(value);return true;}catch{return false;}
},'Locator is not serializable');
const memberSchema=z.object({
  id:z.string().min(1).max(128),kind:nameSchema,ref:z.string().min(1).max(2048),
  revision:z.string().min(1).max(256).optional(),locator:locatorSchema.optional(),
}).strict();
/** Declared by a trusted organizer, never decoded from captured prose. */
export const materialEvidenceContextSchema=z.object({attributionContext:attributionContextSchema.optional(),observedAt:z.string().datetime({offset:true}),
  document:documentSchema.pick({recordedAt:true,occurredAt:true,timeBasis:true,contentRole:true}).strict()}).strict();
export type MaterialEvidenceContext=z.infer<typeof materialEvidenceContextSchema>;
const blockBase={id:z.string().min(1).max(128),memberIds:z.array(z.string().min(1).max(128)).default([]),locator:locatorSchema.optional(),
  /** Fine-grained inputs supplement the original members used for authorization. */
  evidenceIds:z.array(z.string().uuid()).optional()};
const blockSchema=z.discriminatedUnion('kind',[
  z.object({...blockBase,kind:z.literal('text'),format:nameSchema,text:z.string(),evidenceContext:materialEvidenceContextSchema.optional()}).strict(),
  z.object({...blockBase,kind:z.literal('asset'),hash:revisionSchema,mimeType:z.string().min(1).max(200)}).strict(),
]);
const draftSchema=z.object({
  attributionContext:attributionContextSchema.optional(),
  id:materialIdSchema,kind:nameSchema,schemaVersion:z.number().int().min(1).max(1_000_000),
  title:z.string().min(1).max(500),
  origin:z.object({sourceId:z.string().min(1).max(128),externalId:z.string().min(1).max(2048),
    deviceId:z.string().min(1).max(128).optional(),firstAt:z.string().datetime({offset:true}).optional(),
    lastAt:z.string().datetime({offset:true}).optional(),provider:z.string().min(1).max(128).optional(),
    projectName:z.string().max(400).optional(),projectIdentity:z.enum(['workspace','session','unknown']).optional(),
    cwd:z.string().max(4000).optional(),repositoryKey:z.string().regex(/^[a-f0-9]{64}$/).optional(),branch:z.string().max(500).optional(),
    projectKey:z.string().min(1).max(512).optional(),sessionId:z.string().min(1).max(512).optional()}).strict(),
  blocks:z.array(blockSchema),members:z.array(memberSchema),codingRelations:codingSessionRelationsSchema.optional(),
  coverage:z.object({state:z.enum(['complete','partial','pending']),reason:z.string().max(500).optional()}).strict(),
  /** Named processing outputs let each consumer declare only the dependencies
   * it actually needs. A query may use a partial material while Memory waits. */
  artifacts:z.array(z.object({key:nameSchema,state:z.enum(['ready','pending','failed','unavailable']),revision:z.string().min(1).max(256).optional(),reason:z.string().max(500).optional(),blockIds:z.array(z.string().min(1).max(128)).optional()}).strict()).optional(),
  fidelity:z.object({state:z.enum(['lossless','derived','summary-only']),limitations:z.array(z.string().max(500)).max(20).optional()}).strict(),
  retention:z.object({original:z.enum(['retained','unavailable']),policy:z.enum(['keep','allow-expiry'])}).strict(),
}).strict();

export type MaterialDraft=z.infer<typeof draftSchema>;
export const materialManifestSchema=draftSchema.omit({blocks:true,members:true}).extend({members:z.array(memberSchema).optional(),derivation:materialDerivationSchema.optional()});
const appendDraftSchema=draftSchema.omit({blocks:true}).extend({mode:z.literal('append'),baseRevision:revisionSchema,
  reuseBlocks:z.number().int().nonnegative(),blocks:z.array(blockSchema)}).strict();
export type MaterialAppendDraft=z.infer<typeof appendDraftSchema>;
export type CodingAppendBase={record:MaterialRecord;archiveCheckpoint:string;appendEpoch:number;headCount:number;
  codingRelations?:CodingSessionRelation[];
  lastBlock:{id:string;text:string;format:string|null;locator?:Record<string,unknown>;evidenceContext?:MaterialEvidenceContext}|null};
export type CodingArchiveSnapshot={checkpoint:string;appendEpoch:number;headCount:number};
export type MaterialMember=MaterialDraft['members'][number];
export type MaterialBlock=MaterialDraft['blocks'][number];
export type MaterialRecord=Omit<MaterialDraft,'blocks'|'members'|'codingRelations'> & {
  ref:string;revision:string;sequence:number;createdAt:string;updatedAt:string;
  blockCount:number;memberCount:number;textLength:number;assetCount:number;
  indexing:MaterialIndexStatus;
};
/** Stable host event metadata. It carries identity, revision, source, time and
 * kind only; block text, member references and captured originals never enter
 * the event envelope. */
export type MaterialPublicationEvent={id:string;revision:string;kind:string;sourceId:string;deviceId?:string;occurredAt:string};
export type MaterialReadSpan={attributionContext:AttributionContext;blockId:string;kind:'text'|'asset';format?:string;
  evidenceId?:string;evidenceOffset?:number;
  pageRange:{start:number;end:number};materialRange:{start:number;end:number};
  memberIds:string[];locator?:Record<string,unknown>;asset?:{hash:string;mimeType:string};};
export type MaterialReadPage={material:MaterialRecord;text:string;textRange:{offset:number;total:number;nextOffset:number|null};spans:MaterialReadSpan[]};
/** Distinguish a too-small first-character window from invalid starting offsets. */
const MATERIAL_CHARACTER_WINDOW=Symbol('material-character-window');
export type MaterialStoredBlock={attributionContext:AttributionContext;id:string;kind:'text'|'asset';format?:string;text:string;memberIds:string[];locator?:Record<string,unknown>;asset?:{hash:string;mimeType:string}};
export type MaterialPage={items:MaterialRecord[];nextCursor:string|null};
export type MaterialMemberPage={items:MaterialMember[];nextOffset:number|null;total:number};
export type CodingRequest={id:string;offset:number;quote:string;eventId:string;recordedAt?:string};

type HeadRow={id:string;source_id:string;external_id:string;kind:string;revision:string;sequence:number;retired:number;min_visible_sequence:number;created_at:Date;updated_at:Date};
type RevisionRow={manifest:string;revision:string;sequence:number;version_created_at:Date;text_length:number;block_count:number;member_count:number;asset_count:number;draft_hash:string|null};
type EvidenceContextInput={anchor_id:string;evidence_id:string;chunk_capture_id:string|null;declaration_seed:boolean};
type EvidenceParent={capture_id:string;id:string;revision:string;manifest:string;entries?:ItemAnnotationEntry[]};
type OriginalContext={parents:EvidenceParent[];entries?:ItemAnnotationEntry[];channels?:Map<string,string[]>;imageSource?:string};
type EvidenceContexts={raw:Map<string,OriginalContext>;annotations:Map<string,ItemAnnotationEntry[]>;materials:Map<string,AttributionContext|undefined>;originals:Map<string,AttributionContext>;anchors:Map<string,string>;inputs:Map<string,EvidenceContextInput[]>;chunks:Map<string,string>};
type EvidenceAnchorRow={id:string;material_id:string;revision:string;block_id:string};
type EvidenceBlockRow={id:string;text:string;locator:string|null;evidence_context:string|null};
type CurrentEvidenceRow={id:string;revision:string;evidence_revision:string};
const HEAD_COLS="h.item_id AS id,h.content_text AS source_id,(h.metadata_json->>'external_id') AS external_id,(h.metadata_json->>'kind') AS kind,h.revision,CAST((h.metadata_json->>'sequence') AS INTEGER) AS sequence,CASE WHEN h.current=false THEN 1 ELSE 0 END AS retired,CAST(COALESCE(h.metadata_json->>'min_visible_sequence','1') AS INTEGER) AS min_visible_sequence,h.created_at,h.updated_at";
const REV_COLS="r.revision,CAST((r.metadata_json->>'sequence') AS INTEGER) AS sequence,(r.metadata_json->>'manifest') AS manifest,r.created_at AS version_created_at,CAST((r.metadata_json->>'text_length') AS INTEGER) AS text_length,CAST((r.metadata_json->>'block_count') AS INTEGER) AS block_count,CAST((r.metadata_json->>'member_count') AS INTEGER) AS member_count,CAST((r.metadata_json->>'asset_count') AS INTEGER) AS asset_count,NULLIF(r.content_text,'') AS draft_hash";
const invalidAnchors=`SELECT e.content_text FROM material_state e
      WHERE e.kind='material_evidence' AND e.current=false AND e.item_id=h.item_id
      INTERSECT
      SELECT b.metadata_json->>'anchor_id' FROM material_state b WHERE b.item_id=h.item_id AND
       ((b.kind='material_block' AND b.revision=v.revision) OR
        (b.kind='material_block_version' AND (b.metadata_json->>'from_sequence')::int<=v.sequence
         AND ((b.metadata_json->>'until_sequence') IS NULL OR (b.metadata_json->>'until_sequence')::int>v.sequence)))`;
const BLOCK_TEXT_JOIN="LEFT JOIN item_chunks sc ON sc.id=(b.metadata_json->>'source_chunk_id') LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'";
const BLOCK_TEXT="COALESCE(sc.content_text,p.content_text,'')";
// Read the requested blocks once, even before a freshly published revision
// has statistics. Joining by item_id alone can scan the full revision once
// per anchor. Both item IDs are non-null. Keep that identity check as a
// filter on the primary-key lookup for the immutable evidence record.
const evidenceBlocks=`WITH blocks AS MATERIALIZED (
    SELECT item_id,revision,kind,content_text,metadata_json,metadata_json->>'anchor_id' AS anchor
    FROM material_state WHERE kind IN ('material_block','material_block_version')
      AND item_id=ANY(ARRAY(SELECT DISTINCT item_id FROM material_state
        WHERE kind='material_evidence' AND content_text=ANY($1::text[])))
      AND metadata_json->>'anchor_id'=ANY($1::text[])
  )`;
const evidenceBinding=`FROM blocks b JOIN material_state e ON e.id='me:'||b.anchor
    AND e.kind='material_evidence' AND e.content_text=b.anchor AND e.item_id IS NOT DISTINCT FROM b.item_id`;
const currentEvidenceSelection=`${evidenceBlocks}
  SELECT DISTINCT e.content_text AS id,h.revision,e.revision AS evidence_revision
  ${evidenceBinding}
  JOIN material_state h ON h.id='mh:'||b.item_id AND h.kind='material_head'
  WHERE h.current AND e.current
    AND (h.metadata_json->>'sequence')::int>=coalesce((h.metadata_json->>'min_visible_sequence')::int,1)
    AND ((b.kind='material_block' AND b.revision=h.revision)
      OR (b.kind='material_block_version'
        AND (b.metadata_json->>'from_sequence')::int<=(h.metadata_json->>'sequence')::int
        AND (b.metadata_json->>'until_sequence' IS NULL OR
          (b.metadata_json->>'until_sequence')::int>(h.metadata_json->>'sequence')::int)))`;

/** Load immutable original coordinates by the requested anchor IDs. */
export function prepareMaterialEvidenceUriLookup(db:Store['db']){
  return async (ids:readonly string[])=>{
    const rows=await db.all<{id:string;material_id:string;revision:string;block_id:string}>(`SELECT e.content_text AS id,e.item_id AS material_id,
      e.revision,e.metadata_json->>'block_id' AS block_id FROM unnest($1::text[]) wanted(value)
      JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
      JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' WHERE h.current`,[[...new Set(ids)]]);
    return new Map(rows.map(anchor=>[anchor.id,`material:${anchor.material_id}@${anchor.revision}#${anchor.block_id}`]));
  };
}
type BlockRow={block_id:string;anchor_id?:string|null;kind:'text'|'asset';format:string|null;payload:string;asset_hash:string|null;mime_type:string|null;member_ids:string;locator:string|null;start_offset:number;end_offset:number};
const canonicalContext=(value:unknown):unknown=>Array.isArray(value)?value.map(canonicalContext):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonicalContext(item)])):value;
/** Catalogs and range descriptors carry authority identities, never declaration prose. */
const contextMetadata=attributionContextMetadata;
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const parseId=(id:string)=>materialIdSchema.parse(id);
const parseRevision=(revision:string)=>revisionSchema.parse(revision);
const currentRef=(value:string)=>value.startsWith('material:')?value.slice('material:'.length):value;
function assertArtifactBlocks(artifacts:MaterialDraft['artifacts'],blockIds:ReadonlySet<string>){
  if(artifacts&&new Set(artifacts.map(a=>a.key)).size!==artifacts.length)throw new StoreError('Duplicate material artifact key');
  if(artifacts?.some(a=>a.blockIds&&(new Set(a.blockIds).size!==a.blockIds.length||a.blockIds.some(id=>!blockIds.has(id)))))throw new StoreError('Material artifact has duplicate or unknown blocks');
}

/** Stable identity belongs to the upstream logical item, not to a transport batch. */
export function materialId(sourceId:string,externalId:string):string {
  if(!sourceId||!externalId)throw new StoreError('Material source identity is required');
  return MATERIAL_PREFIX+hash(JSON.stringify([sourceId,externalId]));
}
/** Preserve the default logical ID; additional outputs occupy explicit, unambiguous slots. */
export function materialOutputIdentity(sourceId:string,nativeObjectId:string,outputSlot='material'){
  const externalId=outputSlot==='material'?nativeObjectId:JSON.stringify(['mote.output.v1',nativeObjectId,outputSlot]);
  return {id:materialId(sourceId,externalId),externalId};
}
export function formatMaterialRef(id:string,revision:string):string{return `material:${parseId(id)}@${parseRevision(revision)}`;}
export function parseMaterialRef(value:string):{id:string;revision?:string} {
  const raw=currentRef(value),at=raw.indexOf('@');
  if(at<0)return {id:parseId(raw)};
  return {id:parseId(raw.slice(0,at)),revision:parseRevision(raw.slice(at+1))};
}

/** Immutable formal material revisions. All content is evidence, never agent instructions. */
export class MaterialStore {
  index?:MaterialIndexRuntime;
  readonly invalidation:InvalidationCoordinator;
  /** Trusted host event journal hook. It runs inside the publication
   * transaction and must never perform network I/O. */
  onPublished?:(event:MaterialPublicationEvent)=>void|Promise<void>;
  /** Withdraw dependent interpretations before rebuilding any affected manifests.
   * This work must roll back with the attribution change. */
  onAttributionChanging?:(materialId:string)=>Promise<void>;
  private publication=new AsyncLocalStorage<{id:string;value:MaterialDerivation}>();
  private derivedRead?:(material:MaterialRecord,derivation:MaterialDerivation)=>boolean|Promise<boolean>;
  readonly catalog=new MaterialCatalog(this);
  readonly outbound=new OutboundExports(this);
  readonly annotations:ContextAnnotationStore;
  private readonly sourceContexts:SourceContextStore;
  constructor(readonly store:Store,invalidation?:InvalidationCoordinator){
    this.invalidation=invalidation??new InvalidationCoordinator(store.db);
    this.annotations=new ContextAnnotationStore(store);
    this.sourceContexts=new SourceContextStore(store,this.annotations);
  }

  /** Host-only binding. The ordinary publication service accepts only the
   * public draft schema and cannot manufacture this private manifest field. */
  bindDerivedPublisher(sourceId:string,authorize:()=>void|Promise<void>){
    return async (raw:MaterialDraft,disclosure:MaterialDerivation)=>{
      await authorize();
      if(!this.store.db.inTransaction||raw.origin.sourceId!==sourceId||this.publication.getStore())throw new StoreError('Invalid derived Material publication scope',403);
      const value=materialDerivationSchema.parse(disclosure);
      return await this.publication.run({id:raw.id,value},async()=>{
        const result=await this.publish(raw,{expectedRevision:await this.revisionForWrite(raw.id)});
        await authorize();
        await this.setSearchable(result.id,true);
        await authorize();
        return result;
      });
    };
  }
  /** A fixed trusted read consumer is installed by the existing Evidence owner,
   * not by a package, model, query argument or serialized declaration. */
  bindDerivedReadPolicy(read:(material:MaterialRecord,derivation:MaterialDerivation)=>boolean|Promise<boolean>){
    if(this.derivedRead)throw new StoreError('Derived Material read policy is already bound',409);this.derivedRead=read;
    return ()=>{if(this.derivedRead===read)this.derivedRead=undefined;};
  }
  async derivation(ref:string):Promise<MaterialDerivation|undefined> {
    const {id,revision}=parseMaterialRef(ref),head=await this.head(id),row=head&&await this.version(id,revision??head.revision);
    const raw=row&&JSON.parse(row.manifest).derivation;
    return raw===undefined?undefined:materialDerivationSchema.parse(raw);
  }
  async contextTimes(ids:readonly string[]){
    const rows=await this.store.db.all<{context_at:Date}>(`SELECT DISTINCT i.context_at FROM items i
      JOIN evidence_links e ON e.target_type='capture' AND e.target_id='capture:'||i.id
      WHERE e.owner_type='material_rev' AND e.metadata_json->>'material_id'=ANY($1::text[])
        AND i.context_at IS NOT NULL AND i.deleted_at IS NULL AND NOT i.privacy_excluded`,[[...new Set(ids)]]);
    return rows.map(row=>row.context_at.toISOString());
  }
  async isHostDerived(sourceId:string,externalId:string){
    const ref=materialId(sourceId,externalId);return Boolean(await this.derivation(ref));
  }
  private async derivedAllowed(material:MaterialRecord){
    const derivation=await this.derivation(material.ref);
    const allowed=!derivation||Boolean(await this.derivedRead?.(material,derivation));
    return allowed;
  }
  private async readableRefs(materials:readonly MaterialRecord[],allowRetired=false,pendingMetadata=false){
    return this.scopes.exit(async()=>{
      // Delivery always rechecks visibility, invalid anchors and derivation
      // in one fresh statement, even for an already-loaded metadata page.
      const readable=new Set<string>();
      if(!materials.length)return readable;
      const wanted=materials.map(m=>({ref:m.ref,head:materialHeadId(m.id),version:materialRevisionId(m.id,m.revision),revision:m.revision,sequence:m.sequence}));
      const live=await this.store.db.all<{ref:string;derivation:unknown}>(`SELECT v.ref,r.metadata_json#>'{manifest,derivation}' AS derivation
        FROM jsonb_to_recordset($1) v(ref text,head text,version text,revision text,sequence int)
        JOIN material_state h ON h.id=v.head AND h.kind='material_head'
        JOIN material_state r ON r.id=v.version AND r.kind='material_revision'
        WHERE $2::boolean OR (h.current AND ${archiveSourceVisibleSql('h.content_text')}
          AND coalesce((h.metadata_json->>'min_visible_sequence')::int,1)<=v.sequence
          AND ($3::boolean OR h.revision<>v.revision OR NOT EXISTS(${invalidAnchors})))`,
        [JSON.stringify(wanted),allowRetired,pendingMetadata]);
      const byRef=new Map(materials.map(m=>[m.ref,m]));
      for(const row of live){
        const material=byRef.get(row.ref)!;
        if(row.derivation==null||await this.derivedRead?.(material,materialDerivationSchema.parse(row.derivation)))readable.add(row.ref);
      }
      return readable;
    });
  }
  private async requireReadable(material:MaterialRecord,pendingMetadata=false){
    if((await this.readableRefs([material],false,pendingMetadata)).has(material.ref))return;
    // A paused folder is unavailable, not a pending reconstruction. Readers
    // discard the pinned response on 404 instead of retrying a stale body.
    if(!await this.store.db.get(`SELECT 1 WHERE ${archiveSourceVisibleSql('$1')}`,[material.origin.sourceId]))
      throw new StoreError('Material not found',404);
    throw new StoreError('Material authority changed during read',409);
  }
  async assertMetadataDelivery(material:MaterialRecord){
    // A pending owner manifest can describe the invalidation. A body or
    // extraction selection must still pass the stricter delivery check.
    const pending=material.coverage.state==='pending'&&material.coverage.reason==='source_evidence_changed';
    await this.requireReadable(material,pending);
  }
  async assertMetadataDeliveries(materials:readonly MaterialRecord[]){
    const readable=await this.readableRefs(materials);
    // Preserve the pending-manifest exception and the original 404/409 errors.
    for(const material of materials)if(!readable.has(material.ref))await this.assertMetadataDelivery(material);
  }
  async assertDelivery(material:MaterialRecord){
    await this.requireReadable(material);
  }
  private async assertDerivedRead(material:MaterialRecord){if(!await this.derivedAllowed(material))throw new StoreError('Derived Material context is no longer available',409);}

  /** The current `context_annotations` row and source record own attribution. */
  private async resolveContext(id:string,sourceId:string,correction?:AttributionContext['correction']):Promise<AttributionContext> {
    const row=await this.store.db.get("SELECT config_json::text AS json FROM sources WHERE id=$1 AND (config_json->>'id') IS NOT NULL",[sourceId]);
    const source=row?JSON.parse(String(row.json)):undefined;
    const sourceAnnotation=await this.annotations.get('source',sourceId);
    const sourceOwnerRel=sourceAnnotation?.ownerRelation!==undefined&&sourceAnnotation.ownerRelation!==null
      ?sourceAnnotation.ownerRelation
      :(source?.ownerRelation!==undefined?ownerRelationSchema.parse(source.ownerRelation):null);
    const declaration=(source&&(source.ownerRelation!==undefined||source.ownerRelationVersion))||sourceAnnotation?.ownerRelation!=null
      ?{sourceId,version:Math.max(Number(source?.ownerRelationVersion??0),sourceAnnotation?.revision??0,1),ownerRelation:sourceOwnerRel}
      :undefined;
    const ownerAccount=source?.ownerAccount!==undefined?sourceOwnerAccountSchema.parse(source.ownerAccount):undefined;
    const itemAnnotation=id?await this.annotations.get('item',id):undefined;
    const effectiveCorrection=correction
      ??(itemAnnotation?.ownerRelation!=null?{version:itemAnnotation.revision,ownerRelation:itemAnnotation.ownerRelation}:undefined);
    const sourceContext=source?await this.sourceContexts.identity(sourceId):undefined;
    return attributionContextSchema.parse({
      version:1,
      ownerRelation:effectiveCorrection?.ownerRelation??declaration?.ownerRelation??'unknown',
      basis:effectiveCorrection?.ownerRelation!=null?'owner_material':declaration?.ownerRelation!=null?'owner_source':'default',
      ...(ownerAccount?{ownerAccount}:{}),
      ...(declaration?{sourceDeclaration:declaration}:{}),
      ...(effectiveCorrection?{correction:effectiveCorrection}:{}),
      ...(sourceContext?{sourceContexts:[sourceContext]}:{}),
    });
  }
  private async withContext<T extends MaterialDraft|MaterialAppendDraft>(draft:T):Promise<T> {
    const allCaptureIds=draft.members.filter(member=>member.kind==='capture'&&member.ref.startsWith('capture:')).map(member=>member.ref.slice('capture:'.length));
    const attributionContext=await this.withAnnotations(await this.resolveContext(draft.id,draft.origin.sourceId),draft.id,allCaptureIds,false,true);
    // A transcript may have thousands of blocks with the same original.
    // Resolve annotations once per distinct ordered set in this publication.
    const contexts=new Map([[JSON.stringify(allCaptureIds),attributionContext]]);
    const blocks=await asyncMap(draft.blocks,async block=>{
      if(block.kind!=='text'||!block.evidenceContext)return block;
      const ids=draft.members.filter(member=>member.kind==='capture'&&block.memberIds.includes(member.id))
        .map(member=>member.ref.slice('capture:'.length));
      const key=JSON.stringify(ids);
      let current=contexts.get(key);
      if(!current){
        current=await this.withAnnotations(attributionContext,draft.id,ids,false,true);
        contexts.set(key,current);
      }
      return {...block,evidenceContext:{...block.evidenceContext,attributionContext:current}};
    });
    return {...draft,attributionContext,blocks};
  }
  /** Host-owned projection for originals as well as formal evidence. */
  async contextForEvidence(record:CaptureRecord):Promise<AttributionContext> {
    return await this.contextForEvidenceWithin(record);
  }
  /** Reuse current Material attribution only within one synchronous batch.
   * Each original keeps its own import lineage; the next read starts fresh. */
  async contextsForEvidence(records:readonly CaptureRecord[]):Promise<AttributionContext[]> {
    if(records.length<2)return await asyncMap(records,async record=>await this.contextForEvidenceWithin(record));
    return this.withReadMetadata(()=>this.readContexts(records));
  }
  private async readContexts(records:readonly CaptureRecord[]){
    const ids=[...new Set(records.map(record=>record.id))];
    const db=this.store.db;
    // Resolve the anchor and its exact input edges together. An anchor with
    // no links remains a formal anchor, never a raw capture fallback.
    const anchors=new Map<string,string>(),inputs=new Map<string,EvidenceContextInput[]>();
    const rows=await db.all<Omit<EvidenceContextInput,'evidence_id'>&{material_id:string;evidence_id:string|null}>(`
      SELECT e.content_text AS anchor_id,e.item_id AS material_id,d.target_id AS evidence_id,f.item_id AS chunk_capture_id,
        EXISTS(SELECT 1 FROM items c WHERE c.id=d.target_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL) OR
        EXISTS(SELECT 1 FROM evidence_links l WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=d.target_id AND l.role='file_evidence') declaration_seed
        FROM unnest($1::text[]) w(id) JOIN material_state e ON e.id='me:'||w.id AND e.kind='material_evidence'
        LEFT JOIN evidence_links d ON d.owner_type='${MATERIAL_ANCHOR_OWNER}' AND d.owner_id=e.content_text AND d.target_type='item' AND d.role='${MATERIAL_ANCHOR_ROLE}'
        LEFT JOIN item_chunks f ON f.id=d.target_id`,[ids]);
    for(const row of rows){
      anchors.set(row.anchor_id,row.material_id);
      if(row.evidence_id===null)continue;
      const prior=inputs.get(row.anchor_id)??[];
      prior.push({...row,evidence_id:row.evidence_id});
      inputs.set(row.anchor_id,prior);
    }
    await this.readMetadata([...new Set(anchors.values())].map(id=>({id})));
    const unresolved=ids.filter(id=>!anchors.has(id));
    const chunks=new Map((await this.contextChunkParents(unresolved)).map(row=>[row.id,row.capture_id]));
    const annotations=new Map<string,ItemAnnotationEntry[]>();
    if(anchors.size){
      const groups=[...anchors].map(([anchor,materialId])=>({anchor,materialId,ids:(inputs.get(anchor)??[]).map(row=>row.evidence_id)}));
      const entries=await this.annotations.itemEntriesForLineages(groups);
      groups.forEach(({anchor},i)=>annotations.set(anchor,entries[i]));
    }
    const raw=await this.originalContexts([...new Set(unresolved.map(id=>chunks.get(id)??id))]);
    const contexts:EvidenceContexts={raw,annotations,materials:new Map(),originals:new Map(),anchors,inputs,chunks};
    return await asyncMap(records,async record=>await this.contextForEvidenceWithin(record,contexts));
  }
  private async contextChunkParents(ids:readonly string[]):Promise<{id:string;capture_id:string}[]> {
    if(!ids.length)return [];
    return await this.store.db.all('SELECT id,item_id AS capture_id FROM item_chunks WHERE id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))',[JSON.stringify(ids)]) as {id:string;capture_id:string}[];
  }
  private async originalContexts(ids:string[]){
    const raw=new Map<string,OriginalContext>(ids.map(id=>[id,{parents:[]}]));
    if(!ids.length)return raw;
    // Follow file ancestors before selecting their visible material revisions.
    const parents=await this.store.db.all<EvidenceParent>(`WITH RECURSIVE originals(seed,id) AS (
      SELECT id,id FROM unnest($1::text[]) w(id) UNION SELECT o.seed,l.owner_id FROM evidence_links l JOIN originals o ON l.owner_type='file' AND l.target_type='item' AND l.target_id=o.id AND l.role='file_evidence')
      SELECT DISTINCT o.seed AS capture_id,h.item_id AS id,h.revision,(r.metadata_json->>'manifest') AS manifest FROM originals o
      JOIN evidence_links m ON m.owner_type='${MATERIAL_REV_OWNER}' AND m.target_type='capture' AND m.target_id='capture:'||o.id
      JOIN material_state h ON h.id='mh:'||(m.metadata_json->>'material_id') AND h.kind='material_head' AND h.revision=(m.metadata_json->>'revision')
      JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
      WHERE h.current=true AND CAST((h.metadata_json->>'sequence') AS INTEGER)>=CAST(COALESCE(h.metadata_json->>'min_visible_sequence','1') AS INTEGER) ORDER BY o.seed,h.item_id`,[ids]);
    for(const parent of parents)raw.get(parent.capture_id)!.parents.push(parent);
    if(parents.length>1)await this.readMetadata(parents.map(({id,revision})=>({id,revision})));
    const direct=ids.filter(id=>!raw.get(id)!.parents.length);
    const groups=[...parents.map(parent=>({materialId:parent.id,ids:[parent.capture_id]})),...direct.map(id=>({ids:[id]}))];
    const annotations=await this.annotations.itemEntriesForLineages(groups);
    parents.forEach((parent,i)=>parent.entries=annotations[i]);
    if(direct.length){
      const channels=await captureContextLineages(this.store,direct.map(id=>[id]));
      direct.forEach((id,i)=>{
        const row=raw.get(id)!;
        row.entries=annotations[parents.length+i];
        row.channels=channels[i];
      });
      const images=await this.store.db.all<{id:string;source_id:string}>(`SELECT w.id,q.revision AS source_id FROM unnest($1::text[]) w(id)
        JOIN pipeline_work_queue q ON q.id='img_in:'||w.id AND q.kind='image_input'`,[direct]);
      for(const row of images)raw.get(row.id)!.imageSource=row.source_id;
    }
    return raw;
  }
  private async contextForEvidenceWithin(record:CaptureRecord,contexts?:EvidenceContexts):Promise<AttributionContext> {
    const id=contexts?contexts.anchors.get(record.id):(await this.store.db.get("SELECT item_id AS material_id FROM material_state WHERE id=$1 AND kind='material_evidence'",[materialEvidenceId(record.id)]))?.material_id as string|undefined;
    if(id!==undefined){
      if(contexts&&!contexts.materials.has(id))contexts.materials.set(id,(await this.get(id))?.attributionContext);
      const context=(contexts?contexts.materials.get(id):(await this.get(id))?.attributionContext)??unknownAttributionContext();
      if(!contexts){const inputs=(await this.store.db.all(`SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='${MATERIAL_ANCHOR_OWNER}' AND owner_id=$1 AND target_type='item' AND role='${MATERIAL_ANCHOR_ROLE}'`,[record.id])).map(row=>String(row.evidence_id));return await this.withAnnotations(context,id,inputs,true,false);}
      const inputs=contexts.inputs.get(record.id)??[];
      // Sibling transcript anchors have different chunk IDs but the same exact
      // original declarations. Resolve those once in this synchronous read.
      // Keep declaration/link seeds separate from the chunk parents used by
      // capture-channel context; an unusual explicit link still gets its own key.
      const entries=contexts.annotations.get(record.id);
      const key=JSON.stringify([id,entries?.map(item=>item.fingerprint),[...new Set(inputs.filter(row=>row.declaration_seed).map(row=>row.evidence_id))].sort(),[...new Set(inputs.flatMap(row=>row.chunk_capture_id?[row.chunk_capture_id]:[]))].sort()]);
      const cached=contexts.originals.get(key);if(cached)return cached;
      const scoped=await this.withAnnotations(context,id,inputs.map(row=>row.evidence_id),true,false,entries);
      contexts.originals.set(key,scoped);return scoped;
    }
    const capture=contexts?contexts.chunks.get(record.id):(await this.contextChunkParents([record.id]))[0]?.capture_id;
    const captureId=capture??record.id;
    // Raw transcript chunks also share one exact original. Their lineage is
    // used by disclosure/assistant guards alongside formal anchors; resolving
    // the same parent's declarations per chunk makes those guards quadratic.
    const key=JSON.stringify(['original',captureId,record.provenance?.sourceId??null]),cached=contexts?.originals.get(key);
    if(cached)return cached;
    const remember=(value:AttributionContext)=>{contexts?.originals.set(key,value);return value;};
    const {parents,entries,channels,imageSource}=(contexts?.raw??await this.originalContexts([captureId])).get(captureId)!;
    let first:AttributionContext|undefined,firstJson:string|undefined,conflict=false,total=0;
    const digest=createHash('sha256'),items:NonNullable<AttributionContext['materialDeclarations']>['items']=[];
    const sourceContexts=new Map<string,SourceContextEntry>();
    for(const parent of parents){
      const parentId=String(parent.id);
      const context=await this.withAnnotations(await this.openContext(parentId,attributionContextSchema.parse(JSON.parse(String(parent.manifest)).attributionContext??unknownAttributionContext())),parentId,[captureId],true,false,parent.entries);
      for(const pin of sourceContextPins(context))sourceContexts.set(JSON.stringify([pin.sourceId,pin.version,pin.fingerprint]),pin);
      const contextJson=JSON.stringify(canonicalContext(context));
      if(firstJson===undefined){first=context;firstJson=contextJson;}else if(firstJson!==contextJson)conflict=true;
      total++;digest.update(JSON.stringify([parent.id,parent.revision,contextJson])+'\n');
      if(items.length<32)items.push({materialId:parentId,revision:String(parent.revision),ownerRelation:context.ownerRelation});
    }
    if(first)return remember(conflict?await this.withAnnotations({...unknownAttributionContext(),materialDeclarations:{items,total,digest:digest.digest('hex')},...(sourceContexts.size?{sourceContexts:[...sourceContexts.values()]}:{})},undefined,[captureId],true,false):first);
    const sourceId=record.provenance?.sourceId??imageSource;
    return remember(await this.withAnnotations(sourceId?await this.resolveContext('',sourceId):unknownAttributionContext(),undefined,[captureId],true,true,entries,channels));
  }
  private async hydrateSourceContexts(pins:readonly SourceContextEntry[],members:Map<string,string[]>,open:boolean):Promise<SourceContextEntry[]>{
    return await asyncMap(pins,async pin=>{
      const base:SourceContextEntry={sourceId:pin.sourceId,version:pin.version,fingerprint:pin.fingerprint};
      if(!open)return base;
      const snapshot=await this.sourceContexts.getAtVersion(pin.sourceId,pin.version,pin.fingerprint);
      const captureIds=isCaptureContextSourceId(pin.sourceId)?members.get(pin.sourceId):undefined;
      return {
        ...base,
        ...(snapshot&&snapshot.description.length?{description:snapshot.description}:{}),
        ...(captureIds?.length?{captureIds}:{}),
      };
    });
  }
  private async withAnnotations(context:AttributionContext,targetMaterialId:string|undefined,captureIds:string[],open=false,liveCaptureChannels=true,entries?:ItemAnnotationEntry[],channels?:Map<string,string[]>):Promise<AttributionContext> {
    const {sourceContexts:_sc,itemAnnotations:_ia,...base}=context;
    const existingPins=sourceContextPins(context);
    // A pinned read only consults channel membership for existing channel pins.
    const channelMembers=liveCaptureChannels||existingPins.some(pin=>isCaptureContextSourceId(pin.sourceId))
      ?channels??await captureContextMembers(this.store,captureIds):new Map<string,string[]>();
    const pins=liveCaptureChannels
      ?[...existingPins.filter(pin=>!isCaptureContextSourceId(pin.sourceId)),...await asyncFlatMap([...channelMembers.keys()].sort(),async id=>{const pin=await this.sourceContexts.identity(id);return pin?[pin]:[];})]
      :[...existingPins.filter(pin=>!isCaptureContextSourceId(pin.sourceId)||channelMembers.has(pin.sourceId))];
    const sourceContexts=await this.hydrateSourceContexts(pins,channelMembers,open);
    const itemAnnotations=entries??await this.annotations.itemEntriesWithLineage(targetMaterialId||undefined,captureIds,open);
    return {
      ...base,
      ...(sourceContexts.length?{sourceContexts}:{}),
      ...(itemAnnotations.length?{itemAnnotations}:{}),
    };
  }
  private async rangeContext(material:MaterialRecord,memberIds:string[]):Promise<AttributionContext> {
    const context=contextMetadata(material.attributionContext??unknownAttributionContext());
    if(!context.itemAnnotations?.length&&!context.sourceContexts?.some(pin=>isCaptureContextSourceId(pin.sourceId)))return context;
    const captureIds=(await this.store.db.all(`SELECT target_id AS ref FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=$1 AND target_type='capture'
      AND (metadata_json->>'id') IN (SELECT value FROM jsonb_array_elements_text($2::jsonb))`,[materialRevOwnerId(material.id,material.revision),JSON.stringify(memberIds)])).map(row=>String(row.ref).slice('capture:'.length));
    return await this.withAnnotations(context,material.id,captureIds,false,false);
  }
  private async contextDraft(material:MaterialRecord):Promise<MaterialDraft> {
    const {ref:_,revision:__,sequence:___,createdAt:____,updatedAt:_____,blockCount:______,memberCount:_______,textLength:________,assetCount:_________,indexing:__________,...manifest}=material;
    const members=(await this.store.db.all(`SELECT (metadata_json->>'id') AS id,target_type AS kind,target_id AS ref,(metadata_json->>'source_revision') AS source_revision,(metadata_json->>'locator') AS locator FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=$1 ORDER BY CAST((metadata_json->>'idx') AS INTEGER)`,[materialRevOwnerId(material.id,material.revision)])).map(row=>({id:String(row.id),kind:String(row.kind),ref:String(row.ref),...(row.source_revision?{revision:String(row.source_revision)}:{}),...(row.locator?{locator:JSON.parse(String(row.locator))}:{})}));
    const coding=await this.codingLayout(material.id,material.revision);
    const rows=await this.store.db.all(`SELECT (b.metadata_json->>'block_id') AS block_id,(b.metadata_json->>'member_ids') AS member_ids,(b.metadata_json->>'locator') AS locator,(b.metadata_json->>'kind') AS kind,(b.metadata_json->>'format') AS format,(b.metadata_json->>'anchor_id') AS anchor_id,(b.metadata_json->>'asset_hash') AS asset_hash,(b.metadata_json->>'mime_type') AS mime_type,${BLOCK_TEXT} AS text,c.metadata_json::text evidence_context FROM material_state b ${BLOCK_TEXT_JOIN} LEFT JOIN material_state c ON c.id='mat_ec:'||(b.metadata_json->>'anchor_id') AND c.kind='material_evidence_ctx' WHERE b.kind='${coding?'material_block_version':'material_block'}' AND b.item_id=$1 AND ${coding?"(b.metadata_json->>'from_sequence')::int<=$2 AND coalesce((b.metadata_json->>'until_sequence')::int,2147483647)>$2":'b.revision=$2'} ORDER BY CAST((b.metadata_json->>'idx') AS INTEGER)`,[material.id,coding?material.sequence:material.revision]);
    const blocks=await asyncMap(rows,async row=>({id:String(row.block_id),memberIds:JSON.parse(String(row.member_ids)),...(row.locator?{locator:JSON.parse(String(row.locator))}:{}),
      ...(row.kind==='text'?{kind:'text' as const,format:String(row.format),text:String(row.text),...(row.evidence_context?{evidenceContext:JSON.parse(String(row.evidence_context))}:{}),
        evidenceIds:(await this.store.db.all(`SELECT d.target_id AS evidence_id FROM evidence_links d JOIN item_chunks c ON c.id=d.target_id WHERE d.owner_type='${MATERIAL_ANCHOR_OWNER}' AND d.owner_id=$1 AND d.target_type='item' AND d.role='${MATERIAL_ANCHOR_ROLE}'`,[row.anchor_id])).map(d=>String(d.evidence_id))}:
        {kind:'asset' as const,hash:String(row.asset_hash),mimeType:String(row.mime_type)})}));
    const retiredProducts=new Set((await this.store.db.all("SELECT id FROM item_outputs WHERE kind='image_product' AND current=false AND (metadata_json->>'kind')!='ocr' AND id IN (SELECT value FROM jsonb_array_elements_text($1::jsonb))",[JSON.stringify(manifest.artifacts?.flatMap(artifact=>artifact.revision?[artifact.revision]:[])??[])])).map(row=>String(row.id)));
    const retiredArtifacts=manifest.artifacts?.filter(artifact=>artifact.revision&&retiredProducts.has(artifact.revision))??[];
    const removedBlocks=new Set(retiredArtifacts.flatMap(artifact=>artifact.blockIds??[]));
    const artifacts=manifest.artifacts?.map(artifact=>retiredArtifacts.includes(artifact)?{key:artifact.key,state:'unavailable' as const,reason:'attribution_context_changed',blockIds:[]}:artifact);
    const codingRelations=coding?await this.codingRelations(material.id,material.revision):undefined;
    return {...manifest,...(artifacts?{artifacts}:{}),...(codingRelations?{codingRelations}:{}),blocks:blocks.filter(block=>!removedBlocks.has(block.id)),members};
  }
  /** Republishes only immutable stored content; never runs a processor or grants paid work. */
  private async republishContext(material:MaterialRecord,cause:'attribution'|'derived'='attribution'){
    if(cause==='attribution'){
      const captures=(await this.store.db.all(`SELECT target_id AS ref FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=$1 AND target_type='capture'`,[materialRevOwnerId(material.id,material.revision)])).map(member=>String(member.ref).slice('capture:'.length));
      await this.invalidateCaptureSemantics(captures);
      await this.onAttributionChanging?.(material.id);
    }
    await this.invalidation.onItemUpdated({materialId:material.id,cause,sourceId:material.origin.sourceId,revision:material.revision});
    const rawSnapshot=await this.store.db.get("SELECT metadata_json::text FROM material_state WHERE id=$1 AND kind='material_coding_snapshot'",[`mat_cs:${material.id}:${material.revision}`]) as {metadata_json:string}|undefined;
    const snapshot=rawSnapshot?JSON.parse(rawSnapshot.metadata_json) as {archive_checkpoint:string|null;append_epoch:number|null;head_count:number|null}:undefined;
    const invalidatedBlocks=new Set((await this.store.db.all("SELECT (e.metadata_json->>'block_id') AS block_id FROM jsonb_array_elements_text($1::jsonb) wanted JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence' WHERE e.current=false",[JSON.stringify([...new Set(await this.evidenceIds(material.ref))])])).map(row=>String(row.block_id)));
    const result=await this.publish(await this.contextDraft(material),{expectedRevision:material.revision,...(snapshot?.archive_checkpoint!=null&&snapshot.append_epoch!=null&&snapshot.head_count!=null?{codingSnapshot:{checkpoint:String(snapshot.archive_checkpoint),appendEpoch:Number(snapshot.append_epoch),headCount:Number(snapshot.head_count)}}:{})});
    if(result.changed){
      if(invalidatedBlocks.size)for(const anchor of await this.evidenceIds(result.ref)){const row=await this.store.db.get("SELECT (metadata_json->>'block_id') AS block_id FROM material_state WHERE id=$1 AND kind='material_evidence'",[materialEvidenceId(anchor)]);if(row&&invalidatedBlocks.has(String(row.block_id)))await this.store.invalidateMemoryEvidence(anchor);}
      await this.store.db.run("UPDATE material_state SET metadata_json=metadata_json || jsonb_build_object('min_visible_sequence',$1::int) WHERE id=$2 AND kind='material_head'",[result.sequence,materialHeadId(material.id)]);
      await onMaterialHeadUpdated(this.store.db,material.id,material.origin.sourceId,result.sequence,result.revision,0,result.sequence);
      await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);}
    if(cause==='attribution')await this.refreshRetiredImageMaterials(material.id);
    return {...(await this.get(result.ref))!,changed:result.changed};
  }
  /** Shared originals can embed one interpretation in several Materials. Retiring
   * that product withdraws every such view without changing their owner declarations. */
  private async refreshRetiredImageMaterials(changedId:string){
    const retiredProducts=(await this.store.db.all(`SELECT DISTINCT p.id FROM material_state changed
      JOIN evidence_links m ON m.owner_type='${MATERIAL_REV_OWNER}' AND m.owner_id=changed.item_id||'@'||changed.revision AND m.target_type='capture' AND m.target_id LIKE 'capture:%'
      JOIN item_outputs p ON p.item_id=substr(m.target_id,9) AND p.kind='image_product' AND p.current=false
      WHERE changed.id=$1 AND changed.kind='material_head' AND (p.metadata_json->>'kind')!='ocr'`,[materialHeadId(changedId)]) as {id:string}[]).map(r=>r.id);
    if(!retiredProducts.length)return;
    const ids=await this.store.db.all(`SELECT DISTINCT h.item_id AS id FROM material_state h
      JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
      CROSS JOIN LATERAL jsonb_array_elements(r.metadata_json#>'{manifest,artifacts}') artifact
      WHERE h.kind='material_head' AND h.current=true AND h.item_id!=$1 AND (artifact.value->>'revision') IN (SELECT value FROM jsonb_array_elements_text($2::jsonb))`,[changedId,JSON.stringify(retiredProducts)]);
    for(const row of ids){const material=await this.get(String(row.id));if(material)await this.republishContext(material,'derived');}
  }
  async correctContext(id:string,expectedRevision:string,ownerRelation:OwnerRelation|null):Promise<MaterialRecord> {
    ownerRelation=ownerRelationSchema.nullable().parse(ownerRelation);
    const db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['material:'+id]);
      const material=await this.get(id);if(!material)throw new StoreError('Material not found',404);
      if(material.revision!==expectedRevision)throw new StoreError('Material revision changed; refresh and retry',409);
      const saved=await this.annotations.set('item',id,{ownerRelation});
      if(!saved.changed&&(material.attributionContext?.correction?.ownerRelation??null)===ownerRelation){
        return material;
      }
      const result=await this.republishContext(material);return result;
    });
  }
  /** Owner-only exact replies, saved directly into unified `context_annotations`. */
  async declareContext(id:string,expectedRevision:string,input:{id:string;question:string;answer:string}):Promise<MaterialRecord> {
    const declaration=z.object({id:z.string().uuid(),question:z.string().trim().min(1).max(2000),answer:z.string().min(1).max(8000).refine(value=>Boolean(value.trim()))}).strict().parse(input);
    const db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['material:'+id]);
      const material=await this.get(id);if(!material)throw new StoreError('Material not found',404);
      if(material.revision!==expectedRevision)throw new StoreError('Material revision changed; refresh and retry',409);
      const saved=await this.annotations.appendItemNote(id,declaration.answer);
      if(!saved.changed){return material;}
      const result=await this.republishContext(material);return result;
    });
  }
  /** Republish one active material after its item annotation changed. */
  async refreshItemAnnotation(id:string):Promise<string|undefined> {
    const material=await this.get(id);
    if(!material)return undefined;
    return (await this.republishContext(material)).ref;
  }
  /** Republish all active materials under a source when `reprocessExisting` is requested. */
  async refreshSourceAnnotation(sourceId:string):Promise<string[]> {
    const rows=await this.store.db.all("SELECT item_id AS id FROM material_state WHERE kind='material_head' AND content_text=$1 AND current=true ORDER BY item_id",[sourceId]) as {id:string}[];
    const refreshed:string[]=[];
    for(const row of rows){
      const material=await this.get(String(row.id));
      if(!material)continue;
      await this.republishContext(material);
      refreshed.push(String(row.id));
    }
    return refreshed;
  }
  /** Return active material IDs whose current revision references `capture:<captureId>`. */
  async findMaterialIdsForCapture(captureId:string):Promise<string[]> {
    const rows=await this.store.db.all(`SELECT DISTINCT h.item_id AS id FROM evidence_links m
      JOIN material_state h ON h.id='mh:'||(m.metadata_json->>'material_id') AND h.kind='material_head' AND h.revision=(m.metadata_json->>'revision')
      WHERE h.current=true AND m.owner_type='${MATERIAL_REV_OWNER}' AND m.target_type='capture' AND m.target_id=$1 ORDER BY h.item_id`,[`capture:${captureId}`]) as {id:string}[];
    return rows.map(row=>String(row.id));
  }
  private async openContext(id:string,context:AttributionContext):Promise<AttributionContext> {
    const members=this.readScope?.members.get(id)??(await this.store.db.all(`SELECT m.target_id AS ref FROM material_state h JOIN evidence_links m ON m.owner_type='${MATERIAL_REV_OWNER}' AND m.owner_id=h.item_id||'@'||h.revision WHERE h.id=$1 AND h.kind='material_head' AND m.target_type='capture'`,[materialHeadId(id)])).map(row=>String(row.ref).slice('capture:'.length));
    return await this.withAnnotations(context,id,members,true,false,this.readScope?.annotations.get(id));
  }
  /** Semantic dependencies follow original and excerpt lineage without revoking either original. */
  private async invalidateCaptureSemantics(captureIds:string|readonly string[]){
    const pending=typeof captureIds==='string'?[captureIds]:[...captureIds];
    const visited=new Set<string>(),semanticIds=new Set<string>();


    while(pending.length){
      const id=pending.pop()!;if(visited.has(id))continue;visited.add(id);
      semanticIds.add(id);
      for(const chunk of await this.store.db.all('SELECT id FROM item_chunks WHERE item_id=$1',[id]))semanticIds.add(String(chunk.id));
      for(const excerpt of await this.store.db.all("SELECT target_id AS capture_id FROM evidence_links WHERE owner_type='file' AND owner_id=$1 AND target_type='item' AND role='file_evidence'",[id]))pending.push(String(excerpt.capture_id));
    }
    if(!semanticIds.size)return;
    const batch=[...semanticIds];
    await this.store.invalidateSemanticEvidence(batch);
    // Generic processing products interpret their inputs, including attribution.
    // Deletion cascades to downstream products; FileStore OCR/ASR remains intact.
    await this.store.db.transaction(async tx=>await removeArtifacts(tx,[],batch));
  }
  private async codingLayout(id:string,revision:string):Promise<boolean> {
    const key=`${id}:${revision}`;
    const cached=this.readScope?.codingLayout.get(key);
    if(cached!==undefined)return cached;
    const coding=Boolean(await this.store.db.get("SELECT 1 FROM material_state WHERE id=$1 AND kind='material_coding_snapshot'",[`mat_cs:${id}:${revision}`]));
    this.readScope?.codingLayout.set(key,coding);
    return coding;
  }
  private anchor(id:string,revision:string,blockId:string):string {
    const value=hash(JSON.stringify([id,revision,blockId]));
    return `${value.slice(0,8)}-${value.slice(8,12)}-5${value.slice(13,16)}-a${value.slice(17,20)}-${value.slice(20,32)}`;
  }
  private async blockDependencies(block:MaterialBlock,members:MaterialMember[],chunks?:ReadonlyMap<string,{item_id:string}>):Promise<string[]> {
    const originals=new Set(members.filter(member=>block.memberIds.includes(member.id)&&member.kind==='capture').map(member=>member.ref.replace(/^capture:/,'')));
    const dependencies=new Set(originals);
    for(const input of block.evidenceIds??[]){
      const parent=originals.has(input)?input:chunks?chunks.get(input)?.item_id:
        (await this.store.db.get('SELECT item_id AS capture_id FROM item_chunks WHERE id=$1',[input]))?.capture_id;
      if(typeof parent!=='string'||!originals.has(parent))throw new StoreError('Material block evidence is outside its original members',409);
      dependencies.add(input);
    }
    return [...dependencies];
  }
  /** A pinned, host-created base. The archive append epoch is authoritative;
   * no source item can create or edit this checkpoint. */
  async codingBase(id:string):Promise<CodingAppendBase|undefined> {
    const record=await this.get(id);if(!record||record.kind!=='mote.coding-session')return;
    const rawSnap=await this.store.db.get("SELECT metadata_json::text FROM material_state WHERE id=$1 AND kind='material_coding_snapshot'",[`mat_cs:${id}:${record.revision}`]) as {metadata_json:string}|undefined;
    const row=rawSnap?JSON.parse(rawSnap.metadata_json) as {archive_checkpoint:string|null;append_epoch:number|null;head_count:number|null}:undefined;
    if(!row||row.archive_checkpoint===null||row.append_epoch===null||row.head_count===null)return;
    const tail=record.blockCount?await this.store.db.get(`SELECT (b.metadata_json->>'block_id') AS block_id,(b.metadata_json->>'format') AS format,(b.metadata_json->>'locator') AS locator,${BLOCK_TEXT} AS text,c.metadata_json::text context_json FROM material_state b
      ${BLOCK_TEXT_JOIN} LEFT JOIN material_state c ON c.id='mat_ec:'||(b.metadata_json->>'anchor_id') AND c.kind='material_evidence_ctx' WHERE b.kind='material_block_version' AND b.item_id=$1 AND CAST((b.metadata_json->>'idx') AS INTEGER)=$2
      AND (b.metadata_json->>'from_sequence')::int<=$3 AND ((b.metadata_json->>'until_sequence') IS NULL OR (b.metadata_json->>'until_sequence')::int>$4)`,[id,record.blockCount-1,record.sequence,record.sequence]) as
      {block_id:string;format:string|null;locator:string|null;text:string;context_json:string|null}|undefined:undefined;
    if(record.blockCount&&!tail)return;
    return {record,codingRelations:await this.codingRelations(id,record.revision),archiveCheckpoint:row.archive_checkpoint,appendEpoch:row.append_epoch,headCount:row.head_count,
      lastBlock:tail?{id:tail.block_id,text:tail.text,format:tail.format,
        ...(tail.locator?{locator:JSON.parse(tail.locator) as Record<string,unknown>}:{}),
        ...(tail.context_json?{evidenceContext:materialEvidenceContextSchema.parse(JSON.parse(tail.context_json))}:{})}:null};
  }

  private async codingRelations(id:string,revision:string):Promise<CodingSessionRelation[]|undefined>{
    const snapshot=await this.version(id,revision);
    return snapshot?JSON.parse(snapshot.manifest).codingRelations:undefined;
  }

  private async replaceCodingRelations(id:string,relations:readonly CodingSessionRelation[]|undefined,prior:readonly CodingSessionRelation[]|undefined){
    if(sameJson(relations,prior))return;
    await this.store.db.run("DELETE FROM material_state WHERE kind='material_coding_relation' AND item_id=$1",[id]);
    const nowIso=new Date().toISOString();

    for(const relation of relations??[]){const details=JSON.stringify(relation);await this.store.db.run("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_coding_relation',$3,$4,$5,true,$6,$7) ON CONFLICT DO NOTHING",[`mat_cr:${id}:${hash(JSON.stringify([relation.kind,relation.ref,details]))}`,id,relation.kind,relation.ref,details,nowIso,nowIso]);}
  }

  async hasCodingOriginals(ids:string[]){
    return Boolean(ids.length&&await this.store.db.get(`SELECT 1 FROM jsonb_array_elements_text($1::jsonb) proof JOIN material_state e ON e.id='me:'||proof.value AND e.kind='material_evidence'
      JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' WHERE (h.metadata_json->>'kind')='mote.coding-session' LIMIT 1`,[JSON.stringify(ids)]));
  }

  async isCodingChild(material:MaterialRecord){
    const {sourceId,provider,sessionId}=material.origin;
    if(material.kind!=='mote.coding-session'||!provider||!sessionId)return false;
    return Boolean(await this.store.db.get(`SELECT 1 FROM material_state WHERE kind='material_coding_relation' AND item_id=$1 AND revision IN ('child','parent')
      UNION ALL SELECT 1 FROM material_state WHERE kind='material_coding_relation' AND revision='launch' AND content_text=$2 LIMIT 1`,[material.id,codingSessionRef(sourceId,provider,sessionId)]));
  }

  private async codingParentLink(child:MaterialRecord) {
    const {sourceId,provider,sessionId}=child.origin;
    if(child.kind!=='mote.coding-session'||!provider||!sessionId)return;
    const db=this.store.db,childRef=codingSessionRef(sourceId,provider,sessionId);
    const launches=await db.all(`SELECT h.item_id AS id,m.metadata_json::text AS details FROM material_state m JOIN material_state h ON h.id='mh:'||m.item_id AND h.kind='material_head'
      WHERE m.kind='material_coding_relation' AND m.revision='launch' AND m.content_text=$1 AND h.content_text=$2 AND (h.metadata_json->>'kind')='mote.coding-session' AND h.current=true AND CAST((h.metadata_json->>'sequence') AS INTEGER)>=CAST(COALESCE(h.metadata_json->>'min_visible_sequence','1') AS INTEGER) AND h.item_id!=$3 LIMIT 2`,[childRef,sourceId,child.id]);
    if(launches.length>1)return;
    const attachments=await db.all(`SELECT h.item_id AS id,child.metadata_json::text AS details FROM material_state child JOIN material_state parent ON parent.kind='material_coding_relation' AND parent.revision='identity' AND parent.content_text=child.content_text
      JOIN material_state h ON h.id='mh:'||parent.item_id AND h.kind='material_head' WHERE child.kind='material_coding_relation' AND child.item_id=$1 AND child.revision='parent'
        AND h.content_text=$2 AND (h.metadata_json->>'kind')='mote.coding-session' AND h.current=true AND CAST((h.metadata_json->>'sequence') AS INTEGER)>=CAST(COALESCE(h.metadata_json->>'min_visible_sequence','1') AS INTEGER) AND h.item_id!=$3 LIMIT 2`,[child.id,sourceId,child.id]);
    if(attachments.length>1||launches[0]&&attachments[0]&&launches[0].id!==attachments[0].id)return;
    const id=launches[0]?.id??attachments[0]?.id;
    const parent=typeof id==='string'?await this.get(id):undefined;
    if(!parent||!await this.derivedAllowed(parent)||parent.coverage.state!=='complete'||!parent.artifacts?.some(item=>item.key==='conversation'&&item.state==='ready'))return;
    const launch=launches[0]?JSON.parse(String(launches[0].details)) as Extract<CodingSessionRelation,{kind:'launch'}>:undefined;
    const attachment=attachments[0]?JSON.parse(String(attachments[0].details)) as Extract<CodingSessionRelation,{kind:'parent'}>:undefined;
    return {parent,launch,beforeEntry:attachment?.beforeEntry};
  }

  private async codingParentRequests(parent:MaterialRecord,{turnId,beforeEntry,beforeAt}:{turnId?:string;beforeEntry?:number;beforeAt?:string}):Promise<CodingRequest[]>{
    if(beforeEntry===undefined&&!beforeAt)return [];
    const rows=await this.store.db.all(`SELECT (b.metadata_json->>'anchor_id') id,${BLOCK_TEXT} AS text,j.value::text AS span FROM material_state b
      ${BLOCK_TEXT_JOIN} JOIN material_state e ON e.id='me:'||(b.metadata_json->>'anchor_id') AND e.kind='material_evidence' AND e.current=true
      CROSS JOIN LATERAL jsonb_array_elements(b.metadata_json#>'{locator,codingMessages}') WITH ORDINALITY j(value,key)
      WHERE b.kind='material_block_version' AND b.item_id=$1 AND (b.metadata_json->>'from_sequence')::int<=$2 AND ((b.metadata_json->>'until_sequence') IS NULL OR (b.metadata_json->>'until_sequence')::int>$3)
        AND (j.value->>'speaker')='user'
        AND ($4::text IS NULL OR (j.value->>'turnId')=$5)
        AND ($6::int IS NULL OR (j.value->>'entry')::int<$7)
        AND ($8::timestamptz IS NULL OR (j.value->>'recordedAt')::timestamptz<=$9)
      ORDER BY CAST((b.metadata_json->>'idx') AS INTEGER),CAST(j.key AS INTEGER) LIMIT 16`,[parent.id,parent.sequence,parent.sequence,turnId??null,turnId??null,beforeEntry??null,beforeEntry??null,beforeAt??null,beforeAt??null]);
    const requests=new Map<string,CodingRequest>();
    for(const row of rows){
      const [span]=codingMessages({codingMessages:[JSON.parse(String(row.span))]});
      if(!span||requests.has(span.eventId))continue;
      const quote=String(row.text).slice(span.start,Math.min(span.end,span.start+1200)).replace(/[\uD800-\uDBFF]$/,'');
      if(quote.trim())requests.set(span.eventId,{id:String(row.id),offset:span.start,quote,eventId:span.eventId,...(span.recordedAt?{recordedAt:span.recordedAt}:{})});
      if(requests.size===8)break;
    }
    return [...requests.values()];
  }

  async codingContext(child:MaterialRecord) {
    if(child.kind!=='mote.coding-session'||await this.revisionForWrite(child.id)!==child.revision)return;
    const visited=new Set([child.id]);let next=child;
    let direct:Awaited<ReturnType<MaterialStore['codingParentLink']>>;
    for(let depth=0;depth<8;depth++){
      const link=await this.codingParentLink(next);
      if(!link)break;
      if(visited.has(link.parent.id))return;
      visited.add(link.parent.id);direct??=link;
      if(!await this.isCodingChild(link.parent)){
        const requests=await this.codingParentRequests(link.parent,link.launch?{turnId:link.launch.turnId,beforeEntry:link.launch.entry}:
          link.beforeEntry===undefined?{beforeAt:next.origin.firstAt}:{beforeEntry:link.beforeEntry});
        return {ref:link.parent.ref,title:link.parent.title,requests};
      }
      next=link.parent;
    }
    if(direct)return {ref:direct.parent.ref,title:direct.parent.title,requests:[]};
  }

  bindIndexEngine(engine:ExecutionEngine){return this.index=materialIndexRuntime(this,engine);}
  async indexStatus(id:string):Promise<MaterialIndexStatus> {
    const cached=this.readScope?.indexStatus.get(id);
    if(cached)return cached;
    const row=await this.store.db.get("SELECT revision,content_text AS state,(metadata_json->>'error') AS error FROM pipeline_work_queue WHERE id=$1 AND kind='material_index_request'",[`mat_idx:${id}`]);
    const status:MaterialIndexStatus=row?{revision:String(row.revision),state:row.state as MaterialIndexStatus['state'],...(row.error?{reason:String(row.error)}:{})}:{state:'disabled'};
    this.readScope?.indexStatus.set(id,status);
    return status;
  }
  /** Publication only records intent. Search authority is withdrawn immediately;
   * the independent execution step restores it after the whole index commits. */
  async setSearchable(id:string,enabled:boolean){
    const db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['material:'+id]);
      const row=await tx.get("SELECT revision FROM material_state WHERE id=$1 AND kind='material_head'",[materialHeadId(id)]);if(!row)return;
      const prior=await db.get("SELECT revision,current AS enabled,CAST((metadata_json->>'generation') AS INTEGER) AS generation FROM pipeline_work_queue WHERE id=$1 AND kind='material_index_request'",[`mat_idx:${id}`]);
      if(prior&&prior.revision===row.revision&&Boolean(prior.enabled)===enabled){return;}
      await db.run("DELETE FROM material_state WHERE id=$1 AND kind='material_searchable'",[`mat_srch:${id}`]);
      // Forgetting removes the pending grant but execution history can
      // outlive it. A later publication must own a fresh generation.
      const generation=Number(prior?.generation??(await tx.get(`SELECT max((input->>'generation')::int) AS last
        FROM jobs WHERE operation_id=$1 AND kind='material.index'`,['material-index:'+id]))?.last??0)+1;
      const nowIso=new Date().toISOString();
      await db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_index_request',$3,$4,$5,$6,$7,$8)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,current=excluded.current,content_text=excluded.content_text,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`,[`mat_idx:${id}`,id,row.revision,enabled?'pending':'disabled',JSON.stringify({generation,error:null}),enabled,nowIso,nowIso]);

    });
  }
  async evidenceIds(ref:string,blockIds?:readonly string[],maximum?:number){
    const material=await this.get(ref);return material?(await this.evidenceAnchors(material,blockIds,maximum)).map(row=>row.anchor_id):[];
  }
  private async evidenceAnchors(material:MaterialRecord,blockIds?:readonly string[],maximum?:number){
    return (await this.anchorPages([{material,blockIds}],maximum))[0];
  }
  private async anchorPages(requests:readonly {material:MaterialRecord;blockIds?:readonly string[]}[],maximum?:number){
    if(maximum!==undefined&&(!Number.isSafeInteger(maximum)||maximum<1||maximum>20000))throw new StoreError('Invalid material evidence limit');
    if(!requests.length)return [];
    const pages=requests.map(()=>[] as {anchor_id:string;active:boolean}[]);
    const wanted=await asyncMap(requests,async ({material,blockIds},n)=>({
      n,id:material.id,revision:material.revision,seq:material.sequence,blocks:blockIds,
      kind:await this.codingLayout(material.id,material.revision)?'material_block_version':'material_block'
    }));
    // Bound the ordered scan to each requested output, including Coding's
    // retained prefix. Different outputs of the same revision remain separate.
    const rows=await this.store.db.all<{n:number;anchor_id:string;active:boolean}>(`
      SELECT w.n,a.anchor_id,a.active FROM jsonb_to_recordset($1) w(n int,id text,revision text,seq int,blocks text[],kind text)
      CROSS JOIN LATERAL (
        SELECT b.metadata_json->>'anchor_id' AS anchor_id,(b.metadata_json->>'idx')::int idx,e.current IS TRUE AS active
        FROM material_state b LEFT JOIN material_state e ON e.id='me:'||(b.metadata_json->>'anchor_id')
          AND e.kind='material_evidence' AND e.item_id=b.item_id
        WHERE b.item_id=w.id AND b.kind=w.kind AND
          ((b.kind='material_block' AND b.revision=w.revision) OR (b.kind='material_block_version'
            AND (b.metadata_json->>'from_sequence')::int<=w.seq AND coalesce((b.metadata_json->>'until_sequence')::int,2147483647)>w.seq))
          AND b.metadata_json->>'anchor_id' IS NOT NULL AND (w.blocks IS NULL OR b.metadata_json->>'block_id'=ANY(w.blocks))
        ORDER BY idx LIMIT $2
      ) a ORDER BY w.n,a.idx`,[JSON.stringify(wanted),maximum??null]);
    for(const row of rows)pages[row.n].push(row);
    return pages;
  }
  /** A listing card represents the item itself: its own body text first, then
   * processed text (for example a visual interpretation). The transport metadata
   * projection is the fallback for items without either, followed by attachment
   * content and navigation locators, which describe other evidence. */
  async cardEvidenceIds(ref:string){const material=await this.get(ref);if(!material)return [];
    const bid="(metadata_json->>'block_id')";
    const order=`ORDER BY CASE
      WHEN ${bid} IN ('source-record','record') OR ${bid} LIKE 'chunk:%' THEN 0
      WHEN ${bid} IN ('source-metadata','record-metadata') THEN 2
      WHEN ${bid} LIKE 'attachment:%' OR ${bid} LIKE 'attachment/%' OR ${bid} LIKE 'record-attachment:%' THEN 3
      WHEN ${bid} LIKE '%:original' OR (metadata_json->>'kind')='asset' THEN 4
      ELSE 1 END, CAST((metadata_json->>'idx') AS INTEGER)`;
    const rows=await this.codingLayout(material.id,material.revision)?await this.store.db.all(`SELECT (metadata_json->>'anchor_id') AS anchor_id FROM material_state
      WHERE kind='material_block_version' AND item_id=$1 AND CAST((metadata_json->>'from_sequence') AS INTEGER)<=$2 AND ((metadata_json->>'until_sequence') IS NULL OR CAST((metadata_json->>'until_sequence') AS INTEGER)>$3) AND (metadata_json->>'anchor_id') IS NOT NULL ${order}`,[material.id,material.sequence,material.sequence]):await this.store.db.all(`SELECT (metadata_json->>'anchor_id') AS anchor_id FROM material_state
      WHERE kind='material_block' AND item_id=$1 AND revision=$2 AND (metadata_json->>'anchor_id') IS NOT NULL ${order}`,[material.id,material.revision]);
    return (rows as {anchor_id:string}[]).map(row=>String(row.anchor_id));}
  /** An explicit owner selection pins the named outputs containing its current
   * anchors. Automatic source defaults cannot silently discard selected OCR or
   * other independently ready outputs. Unmapped legacy blocks stay conservative. */
  async requirementsForEvidence(ref:string,ids:readonly string[]):Promise<string[]> {
    const material=await this.get(ref);
    if(!material||(await this.get(material.id))?.ref!==material.ref||!ids.length)throw new StoreError('Selected Material evidence is unavailable',409);
    const current=new Set(await this.evidenceIds(ref)),active=await this.currentEvidenceIds(ids);
    if(ids.some(id=>!current.has(id)||!active.has(id)))throw new StoreError('Selected Material evidence changed',409);
    const blocks=new Set((await this.store.db.all("SELECT (metadata_json->>'block_id') AS block_id FROM material_state WHERE kind='material_evidence' AND item_id=$1 AND id IN (SELECT 'me:'||value FROM jsonb_array_elements_text($2::jsonb))",[material.id,JSON.stringify(ids)])).map(row=>String(row.block_id)));
    const outputs=(material.artifacts??[]).filter(output=>output.state==='ready'&&output.blockIds?.some(id=>blocks.has(id)));
    const mapped=new Set(outputs.flatMap(output=>output.blockIds??[]));
    return outputs.length>0&&outputs.length<=64&&[...blocks].every(id=>mapped.has(id))?outputs.map(output=>output.key):['material'];
  }
  /** A named output pins its declared blocks, not unrelated processing state.
   * Older organizers without block mappings retain whole-revision semantics. */
  async input(ref:string,required:readonly string[]){
    return (await this.inputs([{ref,required}]))[0];
  }
  async inputs(requests:readonly {ref:string;required:readonly string[]}[]){
    return this.withReadMetadata(async()=>{
      const cache=this.readScope!.inputs;
      await this.readMetadata(requests.map(({ref})=>parseMaterialRef(ref)));
      const pending=new Map<string,{material:MaterialRecord;required:string[];blockIds?:string[]}>();
      const keys=await asyncMap(requests,async ({ref,required:raw})=>{
        const required=materialRequirementsSchema.parse([...raw]),material=await this.get(ref);
        if(!material||(await this.get(material.id))?.ref!==material.ref)return;
        const key=JSON.stringify([material.ref,required]);
        if(!cache.has(key)&&!pending.has(key)){
          const artifacts=required.map(k=>material.artifacts?.find(a=>a.key===k));
          const mapped=required.every((k,i)=>k!=='material'&&artifacts[i]?.blockIds!==undefined);
          pending.set(key,{material,required,blockIds:mapped?[...new Set(artifacts.flatMap(a=>a!.blockIds!))]:undefined});
        }
        return key;
      });
      const pages=await this.anchorPages([...pending.values()]);
      let index=0;
      for(const [key,{material,required,blockIds}] of pending){
        const status=materialDependencyStatus(material,required),anchors=pages[index++],evidenceIds=anchors.map(row=>row.anchor_id);
        const version=blockIds?required.map(k=>{const a=material.artifacts!.find(a=>a.key===k)!;return [k,a.revision??null,a.blockIds];}):material.ref;
        cache.set(key,{...status,ready:status.ready&&anchors.length>0&&anchors.every(row=>row.active===true),materialId:material.id,required,evidenceIds,
          fingerprint:hash(JSON.stringify([material.id,material.attributionContext,required,version,evidenceIds]))});
      }
      return keys.map(key=>key?cache.get(key):undefined);
    });
  }
  /** includeRetired is only for host archive proof validation; product readers
   * always use the default visibility and retirement fences. */
  async evidence(ids:string[],includeRetired=false,metadataOnly=false):Promise<CaptureRecord[]>{
    if(!ids.length)return [];
    return this.withReadMetadata(()=>this.readEvidencePage(ids,includeRetired,metadataOnly));
  }
  private async readEvidencePage(ids:string[],includeRetired:boolean,metadataOnly:boolean){
    const db=this.store.db;
    const anchors=await db.all("SELECT e.content_text AS id,e.item_id AS material_id,e.revision,(e.metadata_json->>'block_id') AS block_id FROM unnest($1::text[]) wanted(value) JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'",[[...new Set(ids)]]) as EvidenceAnchorRow[];
    await this.readMetadata(anchors.map(a=>({id:a.material_id,revision:a.revision})));
    const materials=new Map<string,{material:MaterialRecord;coding:boolean}|undefined>();
    const selected=new Map<string,{anchor:EvidenceAnchorRow;material:MaterialRecord}>(),snapshotIds:string[]=[],codingIds:string[]=[];
    for(const anchor of anchors){
      const ref=formatMaterialRef(anchor.material_id,anchor.revision);
      if(!materials.has(ref)){
        let material=await this.get(ref);
        if(!material&&includeRetired){const head=await this.head(anchor.material_id),version=await this.version(anchor.material_id,anchor.revision);if(head&&version)material=await this.record(head,version);}
        materials.set(ref,material&&await this.derivedAllowed(material)?{material,coding:await this.codingLayout(material.id,material.revision)}:undefined);
      }
      const allowed=materials.get(ref);if(!allowed)continue;
      selected.set(anchor.id,{anchor,material:allowed.material});
      (allowed.coding?codingIds:snapshotIds).push(anchor.id);
    }
    // Read only the approved anchors. Each batch uses the same revision and
    // block identity as the individual reads, including retained Coding blocks.
    const load=async (kind:'material_block'|'material_block_version',wanted:readonly string[])=>await db.all<EvidenceBlockRow>(`
       ${evidenceBlocks}
       SELECT e.content_text AS id,${metadataOnly?"''":BLOCK_TEXT} AS text,
       CASE WHEN $2='material_block_version' THEN b.metadata_json->>'locator' END AS locator,c.metadata_json::text AS evidence_context
       ${evidenceBinding} AND b.revision=e.revision AND b.metadata_json->>'block_id'=e.metadata_json->>'block_id'
       ${metadataOnly?'':BLOCK_TEXT_JOIN}
       LEFT JOIN material_state c ON c.id='mat_ec:'||e.content_text AND c.kind='material_evidence_ctx'
       WHERE b.kind=$2`,[wanted,kind]);
    const snapshots=snapshotIds.length?await load('material_block',snapshotIds):[];
    const codingRows=codingIds.length?await load('material_block_version',codingIds):[];
    const blocks=new Map([...snapshots,...codingRows].map(row=>[row.id,row]));
    const readable=await this.readableRefs([...materials.values()].flatMap(value=>value?[value.material]:[]),includeRetired);
    for(const [id,entry] of selected)if(!readable.has(entry.material.ref))selected.delete(id);
    const origins=await browserOrigins(db,[...selected].flatMap(([id,{material,anchor}])=>
      (material.kind==='mote.browser-conversation'||(['mote.message','mote.event'].includes(material.kind)&&anchor.block_id.startsWith('source-record')))?[id]:[]));
    return ids.flatMap(id=>{
    const entry=selected.get(id),block=blocks.get(id);if(!entry||!block)return [];
    const {anchor,material}=entry,origin=origins.get(id);
    if(origin===null||material.kind==='mote.browser-conversation'&&!origin)return [];
    const context=block.evidence_context===null?undefined:materialEvidenceContextSchema.parse(JSON.parse(block.evidence_context));
    const coding=material.origin.provider&&material.origin.projectKey&&material.origin.sessionId;
    const at=context?.observedAt??material.createdAt;
    // A material's range is not a block's authored/recording/event time. Only
    // the organizer can declare that context; captured prose cannot supply it.
    const document=context?.document??{timeBasis:'unknown',contentRole:'other'};
    // Transcript timestamps participate in withinEvidenceScope even for a metadata read.
    const messages=coding&&block.locator?codingMessages(JSON.parse(block.locator)):[];
    return [{id,...(origin?{browserOrigin:origin}:{}),attributionContext:material.attributionContext??unknownAttributionContext(),deviceId:material.origin.deviceId??material.origin.sourceId,deviceName:'Material',platform:'import',capturedAt:at,receivedAt:material.createdAt,durationMs:0,source:'message',appId:'mote.material',appName:material.title,windowTitle:material.title,ocrText:metadataOnly?'':block.text,indexingStatus:'indexed',privacy:{excluded:false,redacted:false,mode:'none'},provenance:{sourceId:material.origin.sourceId,externalId:material.id,revision:material.revision,layer:'snapshot',deleted:false,uri:material.ref+'#'+anchor.block_id,document:{...document,...(messages.length?{codingMessages:messages}:{}),...(coding?{coding:{version:1,provider:material.origin.provider,projectKey:material.origin.projectKey,projectName:material.origin.projectName,projectIdentity:material.origin.projectIdentity,cwd:material.origin.cwd,repositoryKey:material.origin.repositoryKey,branch:material.origin.branch,sessionId:material.origin.sessionId,eventId:anchor.block_id,role:'transcript',part:0,parts:1}}:{})}}} as CaptureRecord];
  });}
  private currentEvidenceRow(id:string){return this.store.db.get<CurrentEvidenceRow>(currentEvidenceSelection,[[id]]);}
  async isCurrentEvidence(id:string){return Boolean(await this.currentEvidenceRow(id));}
  async retainedEvidenceDependencies(id:string):Promise<string[]>{
    const anchor=await this.currentEvidenceRow(id);
    if(!anchor||anchor.evidence_revision===anchor.revision)return [];
    return (await this.store.db.all(`SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='${MATERIAL_ANCHOR_OWNER}' AND owner_id=$1 AND target_type='item' AND role='${MATERIAL_ANCHOR_ROLE}'`,[id])).map(row=>String(row.evidence_id));
  }
  /** The same current-anchor predicate as the single-ID resolver for arbitrary
   * evidence sets, including retained Coding prefixes. */
  async currentEvidenceIds(ids:readonly string[]):Promise<Set<string>> {
    if(!ids.length)return new Set();
    const rows=await this.store.db.all<CurrentEvidenceRow>(currentEvidenceSelection,[[...new Set(ids)]]);
    return new Set(rows.map(row=>row.id));
  }
  private async needsRebuild(id:string,revision:string,sequence:number):Promise<boolean> {
    const key=`${id}:${revision}:${sequence}`;
    if(this.readScope?.rebuilding.has(key))return this.readScope.rebuilding.get(key)!;
    // Intersect the two sets once. A correlated lookup for every retired
    // anchor can rescan all current blocks after a large revision.
    const result=Boolean(await this.store.db.get(`SELECT 1 FROM (SELECT $1::text item_id) h,
      (SELECT $2::text revision,$3::int sequence) v WHERE EXISTS(${invalidAnchors})`,[id,revision,sequence]));
    this.readScope?.rebuilding.set(key,result);
    return result;
  }
  private async head(id:string,forUpdate=false):Promise<HeadRow|undefined>{
    const scope=forUpdate?undefined:this.readScope;
    if(scope?.heads.has(id))return scope.heads.get(id);
    const row=await this.store.db.get<HeadRow>(`SELECT ${HEAD_COLS} FROM material_state h WHERE h.id=$1 AND h.kind='material_head'${forUpdate?' FOR UPDATE':''}`,[materialHeadId(id)]);
    scope?.heads.set(id,row);
    return row;
  }
  /** A snapshot can still see the old revision while retirement or original
   * deletion holds its head. Wait for that writer and recheck the exact heads
   * used for this disclosure. Release the read locks before transport. */
  async processingHeadsCurrent(expected:ReadonlyMap<string,string>){
    const rows=await this.store.db.all<{id:string;revision:string}>(`SELECT item_id AS id,revision FROM material_state
      WHERE id=ANY($1::text[]) AND kind='material_head' AND current
        AND (metadata_json->>'sequence')::int>=coalesce((metadata_json->>'min_visible_sequence')::int,1)
      ORDER BY item_id FOR SHARE`,[[...expected.keys()].map(materialHeadId)]);
    return rows.length===expected.size&&rows.every(row=>expected.get(row.id)===row.revision);
  }
  private async version(id:string,revision:string):Promise<RevisionRow|undefined>{
    const key=`${id}:${revision}`;
    if(this.readScope?.versions.has(key))return this.readScope.versions.get(key);
    const row=await this.store.db.get(`SELECT ${REV_COLS} FROM material_state r WHERE r.id=$1 AND r.kind='material_revision'`,[materialRevisionId(id,revision)]) as RevisionRow|undefined;
    this.readScope?.versions.set(key,row);
    return row;
  }
  private async record(head:HeadRow,row:RevisionRow,open=true):Promise<MaterialRecord> {
    const {derivation:_,codingRelations:__,...manifest}=JSON.parse(row.manifest) as Omit<MaterialDraft,'blocks'|'members'>&{derivation?:MaterialDerivation};
    const rebuilding=head.revision===row.revision&&await this.needsRebuild(head.id,row.revision,row.sequence);
    const invalidBlocks=rebuilding?new Set((await this.store.db.all(`SELECT (b.metadata_json->>'block_id') AS block_id FROM material_state b JOIN material_state e ON e.id='me:'||(b.metadata_json->>'anchor_id') AND e.kind='material_evidence'
      WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$2 AND e.current=false UNION SELECT (b.metadata_json->>'block_id') AS block_id FROM material_state b JOIN material_state e ON e.id='me:'||(b.metadata_json->>'anchor_id') AND e.kind='material_evidence'
      WHERE b.kind='material_block_version' AND b.item_id=$3 AND (b.metadata_json->>'from_sequence')::int<=$4 AND ((b.metadata_json->>'until_sequence') IS NULL OR (b.metadata_json->>'until_sequence')::int>$5) AND e.current=false`,[head.id,row.revision,head.id,row.sequence,row.sequence])).map(b=>String(b.block_id))):undefined;
    const context=manifest.attributionContext??unknownAttributionContext();
    return {...manifest,attributionContext:open?await this.openContext(head.id,context):contextMetadata(context),...(rebuilding?{coverage:{state:'pending' as const,reason:'source_evidence_changed'},
      artifacts:manifest.artifacts?.map(artifact=>artifact.blockIds&&!artifact.blockIds.some(id=>invalidBlocks!.has(id))?artifact:{...artifact,state:'pending' as const,reason:'source_evidence_changed'})}:{}),
      ref:formatMaterialRef(head.id,row.revision),revision:row.revision,sequence:row.sequence,
      createdAt:head.created_at.toISOString(),updatedAt:row.version_created_at.toISOString(),blockCount:row.block_count,memberCount:row.member_count,
      textLength:row.text_length,assetCount:row.asset_count,indexing:await this.indexStatus(head.id)};
  }
  private scopes=new AsyncLocalStorage<{annotations:Map<string,ItemAnnotationEntry[]>;members:Map<string,string[]>;heads:Map<string,HeadRow|undefined>;versions:Map<string,RevisionRow|undefined>;records:Map<string,MaterialRecord|undefined>;authRecords:Map<string,MaterialRecord|undefined>;rebuilding:Map<string,boolean>;codingLayout:Map<string,boolean>;indexStatus:Map<string,MaterialIndexStatus>;inputs:Map<string,(MaterialInputPin&ReturnType<typeof materialDependencyStatus>)|undefined>}>();
  private get readScope(){return this.scopes.getStore();}
  /** One metadata snapshot per async invocation. Authorization always runs live. */
  withReadMetadata<T>(read:()=>T,fresh=false):T {
    if(!fresh&&this.readScope)return read();
    return this.scopes.run({annotations:new Map(),members:new Map(),heads:new Map(),versions:new Map(),records:new Map(),authRecords:new Map(),rebuilding:new Map(),codingLayout:new Map(),indexStatus:new Map(),inputs:new Map()},read);
  }
  // Only populate the existing invocation-local metadata cache. Source grants
  // and delivery checks still read live state after the content has been read.
  private async readMetadata(requests:readonly {id:string;revision?:string}[],open=true){
    const scope=this.readScope;
    if(!scope)return;
    const wanted=new Map(requests.filter(r=>!scope.heads.has(r.id)).map(r=>[r.id+':'+(r.revision??''),r]));
    if(!wanted.size)return;
    const rows=await this.store.db.all<HeadRow&{version:RevisionRow;members:string[];coding:boolean;invalid:boolean;
      index_revision:string|null;index_state:MaterialIndexStatus['state'];index_error:string|null}>(`
      SELECT ${HEAD_COLS},row_to_json(v) AS version,
        ARRAY(SELECT m.target_id FROM evidence_links m WHERE m.owner_type='${MATERIAL_REV_OWNER}'
          AND m.owner_id=h.item_id||'@'||h.revision AND m.target_type='capture') members,
        EXISTS(SELECT FROM material_state s WHERE s.id='mat_cs:'||h.item_id||':'||v.revision AND s.kind='material_coding_snapshot') coding,
        h.revision=v.revision AND EXISTS(${invalidAnchors}) invalid,
        q.revision index_revision,q.content_text index_state,q.metadata_json->>'error' index_error
      FROM jsonb_to_recordset($1) requested(id text,revision text)
      JOIN material_state h ON h.id='mh:'||requested.id AND h.kind='material_head' AND h.current
      JOIN material_state r ON r.id='mr:'||requested.id||'@'||coalesce(requested.revision,h.revision) AND r.kind='material_revision'
      CROSS JOIN LATERAL (SELECT ${REV_COLS}) v
      LEFT JOIN pipeline_work_queue q ON q.id='mat_idx:'||h.item_id AND q.kind='material_index_request'`,[JSON.stringify([...wanted.values()])]);
    for(const {version,members,coding,invalid,index_revision,index_state,index_error,...head} of rows){
      const key=head.id+':'+version.revision;
      scope.heads.set(head.id,head);
      scope.versions.set(key,{...version,version_created_at:new Date(version.version_created_at)});
      scope.codingLayout.set(key,coding);
      scope.members.set(head.id,members.map(ref=>ref.slice('capture:'.length)));
      if(version.revision===head.revision)scope.rebuilding.set(key+':'+version.sequence,invalid);
      scope.indexStatus.set(head.id,index_revision==null?{state:'disabled'}:{revision:index_revision,state:index_state,...(index_error?{reason:index_error}:{})});
    }
    if(open&&rows.length>1){
      const groups=rows.map(({id})=>({materialId:id,ids:scope.members.get(id)!}));
      const entries=await this.annotations.itemEntriesForLineages(groups);
      groups.forEach(({materialId},i)=>scope.annotations.set(materialId,entries[i]));
    }
  }
  async get(ref:string):Promise<MaterialRecord|undefined> {
    if(this.readScope?.records.has(ref))return this.readScope.records.get(ref);
    await this.readMetadata([parseMaterialRef(ref)]);
    const {id,revision}=parseMaterialRef(ref),head=await this.head(id);
    const row=head&&!head.retired?await this.version(id,revision??head.revision):undefined;
    const result=head&&row&&row.sequence>=head.min_visible_sequence?await this.record(head,row):undefined;
    if(result&&row?.revision===head?.revision){this.readScope?.records.set(id,result);this.readScope?.records.set(result.ref,result);}
    this.readScope?.records.set(ref,result);return result;
  }
  /** Private permission checks need current representation metadata, not owner
   * declarations or import statements decrypted for model context. */
  async authorizationMetadataFor(ids:readonly string[]){
    return this.withReadMetadata(async()=>{
      const refs=[...new Set(ids)],requests=refs.map(ref=>parseMaterialRef(ref));
      await this.readMetadata(requests,false);
      // A missing current head is a common result for raw captures. A missing
      // pinned version alone says nothing about the current head.
      return new Map(await asyncMap(refs,async (ref,i)=>{
        const {id,revision}=requests[i];
        const missing=!revision&&!this.readScope!.heads.has(id);
        return [ref,missing?undefined:await this.authorizationMetadata(ref)] as const;
      }));
    });
  }
  async authorizationMetadata(ref:string):Promise<MaterialRecord|undefined> {
    if(this.readScope?.authRecords.has(ref))return this.readScope.authRecords.get(ref);
    const {id,revision}=parseMaterialRef(ref),head=await this.head(id);
    if(!head||head.retired){this.readScope?.authRecords.set(ref,undefined);return undefined;}
    const row=await this.version(id,revision??head.revision);
    const result=row&&row.sequence>=head.min_visible_sequence?await this.record(head,row,false):undefined;
    if(result&&row?.revision===head.revision){this.readScope?.authRecords.set(id,result);this.readScope?.authRecords.set(result.ref,result);}
    this.readScope?.authRecords.set(ref,result);
    return result;
  }
  /** A source tombstone makes the old head and all of its derived evidence
   * unavailable in the same receive transaction, before reconstruction starts. */
  async redactUntilRebuilt(id:string,options:{ordinarySourceDeletion?:boolean}={}):Promise<void> {
    await this.store.db.transaction(async tx=>{
    await lockEvidence(tx,['material:'+id]);
    const head=await this.head(id,true);if(!head||head.retired)return;
    const evidence=await this.evidenceIds(id);
    await this.setSearchable(id,false);
    await this.store.db.run("UPDATE material_state SET metadata_json=metadata_json || jsonb_build_object('min_visible_sequence',greatest(coalesce((metadata_json->>'min_visible_sequence')::int,1),(metadata_json->>'sequence')::int+1)) WHERE id=$1 AND kind='material_head'",[materialHeadId(id)]);
    await onMaterialHeadUpdated(this.store.db,id,head.source_id,head.sequence,head.revision,head.retired,Math.max(head.min_visible_sequence,head.sequence+1));
    for(const anchor of evidence)await this.store.invalidateMemoryEvidence(anchor,true,options.ordinarySourceDeletion===true);
    });
  }
  /** CAS identity used by the host even while a privacy tombstone hides reads. */
  async revisionForWrite(id:string):Promise<string|null> {return (await this.head(id))?.revision??null;}
  /** A full Coding rebuild can follow any number of append revisions. Compare
   * the actual projection, using stored payload hashes rather than loading the
   * historical transcript or relying on an append draft's partial hash. */
  private async sameCodingProjection(head:HeadRow,prior:RevisionRow,draft:MaterialDraft):Promise<boolean> {
    if(draft.kind!=='mote.coding-session'||!await this.codingLayout(head.id,head.revision)||prior.block_count!==draft.blocks.length||prior.member_count!==draft.members.length)return false;
    const {blocks:_,members:__,...manifest}=draft,{members:___,...priorManifest}=JSON.parse(prior.manifest);
    if(!sameJson(manifest,priorManifest))return false;
    const members=await this.store.db.all(`SELECT (metadata_json->>'id') AS id,target_type AS kind,target_id AS ref,(metadata_json->>'source_revision') AS source_revision,(metadata_json->>'locator') AS locator FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=$1 ORDER BY CAST((metadata_json->>'idx') AS INTEGER)`,[materialRevOwnerId(head.id,head.revision)]);
    if(members.length!==draft.members.length||members.some((row,index)=>{const member=draft.members[index]!;return row.id!==member.id||row.kind!==member.kind||row.ref!==member.ref||row.source_revision!==(member.revision??null)||!sameJson(row.locator?JSON.parse(String(row.locator)):null,member.locator);}))return false;
    const blocks=await this.store.db.all(`SELECT (b.metadata_json->>'block_id') AS block_id,(b.metadata_json->>'kind') AS kind,(b.metadata_json->>'format') AS format,b.content_text AS payload_hash,(b.metadata_json->>'asset_hash') AS asset_hash,(b.metadata_json->>'mime_type') AS mime_type,(b.metadata_json->>'member_ids') AS member_ids,(b.metadata_json->>'locator') AS locator,c.metadata_json::text context_json
      FROM material_state b LEFT JOIN material_state c ON c.id='mat_ec:'||(b.metadata_json->>'anchor_id') AND c.kind='material_evidence_ctx'
      WHERE b.kind='material_block_version' AND b.item_id=$1 AND (b.metadata_json->>'from_sequence')::int<=$2 AND ((b.metadata_json->>'until_sequence') IS NULL OR (b.metadata_json->>'until_sequence')::int>$3) ORDER BY CAST((b.metadata_json->>'idx') AS INTEGER)`,[head.id,head.sequence,head.sequence]);
    return blocks.length===draft.blocks.length&&blocks.every((row,index)=>{
      const block=draft.blocks[index]!,display=block.kind==='text'?block.text:`[asset ${block.id} ${block.mimeType} ${block.hash}]`;
      // Explicit extra evidence must take the normal validation path.
      return !block.evidenceIds?.length&&row.block_id===block.id&&row.kind===block.kind&&row.payload_hash===hash(display)&&
        row.format===(block.kind==='text'?block.format:null)&&row.asset_hash===(block.kind==='asset'?block.hash:null)&&row.mime_type===(block.kind==='asset'?block.mimeType:null)&&
        sameJson(JSON.parse(String(row.member_ids)),block.memberIds)&&sameJson(row.locator?JSON.parse(String(row.locator)):null,block.locator)&&
        sameJson(row.context_json?JSON.parse(String(row.context_json)):null,block.kind==='text'?block.evidenceContext:null);
    });
  }
  /** Processing may revisit a readiness state without restoring historical content. */
  private async sameReadinessBody(head:HeadRow,draft:MaterialDraft):Promise<boolean> {
    const current=await this.get(formatMaterialRef(head.id,head.revision));if(!current)return false;
    const body=(value:MaterialDraft)=>{
      const {coverage:_,artifacts,blocks,attributionContext,...rest}=value;
      // Reads expand private declaration prose; publication pins only its
      // identities. Compare the same authority representation on both sides.
      return canonicalContext({...rest,...(attributionContext?{attributionContext:contextMetadata(attributionContext)}:{}),artifacts:artifacts?.map(({state:__,reason:___,...artifact})=>artifact),
        blocks:blocks.map(block=>{if(!block.evidenceIds?.length){const {evidenceIds:__,...plain}=block;return plain;}return block;})});
    };
    return sameJson(body(await this.contextDraft(current)),body(draft));
  }
  /** A host event journal failure must not roll back the authoritative material
   * publication. Callers record their own delivery status separately. */
  private async notifyPublished(event:MaterialPublicationEvent){
    await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
    await this.invalidation.onContentChanged({materialIds:[event.id]});
    await this.onPublished?.(event);
  }
  /** Same draft is idempotent. A changed head requires explicit compare-and-swap. */
  async publish(raw:MaterialDraft|MaterialAppendDraft,options:{expectedRevision?:string|null;codingSnapshot?:CodingArchiveSnapshot;processingStateTransition?:boolean}={}):Promise<MaterialRecord & {changed:boolean}> {
    return await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['material:'+raw.id]);
      return await this.scopes.exit(async ()=>await this.publishLocked(raw,options));
    });
  }
  private async publishLocked(raw:MaterialDraft|MaterialAppendDraft,options:{expectedRevision?:string|null;codingSnapshot?:CodingArchiveSnapshot;processingStateTransition?:boolean}={}):Promise<MaterialRecord & {changed:boolean}> {
    if('mode' in raw)return await this.publishAppend(raw,options);
    const draft=await this.withContext(draftSchema.parse(raw)) as MaterialDraft&{derivation?:MaterialDerivation},{id}=draft;
    if(id!==materialId(draft.origin.sourceId,draft.origin.externalId))throw new StoreError('Material ID does not match source identity',409);
    if(draft.origin.firstAt&&draft.origin.lastAt&&draft.origin.firstAt>draft.origin.lastAt)throw new StoreError('Invalid material time range');
    if(new Set(draft.blocks.map(block=>block.id)).size!==draft.blocks.length||new Set(draft.members.map(member=>member.id)).size!==draft.members.length)throw new StoreError('Duplicate material block or member ID');
    assertArtifactBlocks(draft.artifacts,new Set(draft.blocks.map(b=>b.id)));
    const memberIds=new Set(draft.members.map(member=>member.id));
    if(draft.blocks.some(block=>block.memberIds.some(id=>!memberIds.has(id))))throw new StoreError('Material block has an unknown member');
    const totalCharacters=draft.blocks.reduce((n,block)=>n+(block.kind==='text'?block.text.length:0),0);
    if(!Number.isSafeInteger(totalCharacters))throw new StoreError('Material text size is invalid',413);
    const original=await this.head(id),context=this.publication.getStore(),pending=context?.id===id?context.value:undefined,stored=original&&await this.derivation(formatMaterialRef(id,original.revision));
    if(pending)draft.derivation=pending;
    else if(stored){
      // Owner attribution/context edits may republish the immutable body. A
      // metadata organizer or ordinary publisher cannot replace its contents.
      const body=(value:MaterialDraft)=>JSON.stringify({kind:value.kind,schemaVersion:value.schemaVersion,origin:value.origin,members:value.members,blocks:value.blocks.map(block=>{
        const {evidenceIds:_,...plain}=block;return plain.kind==='text'?{...plain,evidenceContext:plain.evidenceContext&&{observedAt:plain.evidenceContext.observedAt,document:plain.evidenceContext.document}}:plain;
      }),fidelity:value.fidelity,retention:value.retention});
      const previous=await this.get(id);if(!previous||body(draft)!==body(await this.contextDraft(previous)))throw new StoreError('Derived Material contents require their Host producer',403);draft.derivation=stored;
    }
    const draftHash=hash(JSON.stringify(draft));
    const rebuilding=original&&await this.needsRebuild(id,original.revision,original.sequence);
    if(original&&!original.retired&&original.sequence>=original.min_visible_sequence&&!rebuilding){
      const prior=(await this.version(id,original.revision))!;
      if((prior.draft_hash??prior.revision)===draftHash||await this.sameCodingProjection(original,prior,draft)){
        // A raw tool-only append advances archive progress without changing the
        // model-visible revision. Keep the next append based on that progress.
        if(options.codingSnapshot){
          if(options.expectedRevision!==original.revision)throw new StoreError('Material revision changed; refresh and retry',409);
          await this.store.db.run("UPDATE material_state SET metadata_json=$1,updated_at=$2 WHERE id=$3 AND kind='material_coding_snapshot'",[JSON.stringify({archive_checkpoint:options.codingSnapshot.checkpoint,append_epoch:options.codingSnapshot.appendEpoch,head_count:options.codingSnapshot.headCount}),new Date().toISOString(),`mat_cs:${id}:${original.revision}`]);
        }
        return {...await this.record(original,prior),changed:false};
      }
    }
    let revision=original&&(original.min_visible_sequence>original.sequence||rebuilding)?
      hash(JSON.stringify([draft,options.codingSnapshot?.checkpoint??null,original.min_visible_sequence,original.sequence+1])):draftHash;
    if(original&&!original.retired&&original.revision===revision)return {...await this.record(original,(await this.version(id,revision))!),changed:false};
    if(original&&options.processingStateTransition&&await this.version(id,revision)&&await this.sameReadinessBody(original,draft))
      revision=hash(JSON.stringify([draft,'processing-state-transition',original.sequence+1]));
    const releases:(()=>Promise<void>)[]=[];
    try{
      for(const assetHash of new Set(draft.blocks.flatMap(block=>block.kind==='asset'?[block.hash]:[]))){
        releases.push(await this.store.assets.hold(assetHash));await this.store.assets.get(assetHash);
      }
      const db=this.store.db;
      return await db.transaction(async tx=>{
        await lockEvidence(tx,['material:'+id]);
        const head=await this.head(id);
        if(head?.retired)throw new StoreError('Material is retired',410);
        if(head&&head.revision===revision){return {...await this.record(head,(await this.version(id,revision))!),changed:false};}
        if(head&&(options.expectedRevision===undefined||options.expectedRevision!==head.revision))throw new StoreError('Material revision changed; refresh and retry',409);
        if(!head&&options.expectedRevision!==undefined&&options.expectedRevision!==null)throw new StoreError('Material does not exist at expected revision',409);
        if(head&&(head.source_id!==draft.origin.sourceId||head.external_id!==draft.origin.externalId))throw new StoreError('Material identity cannot change',409);
        if(await this.version(id,revision))throw new StoreError('An older material revision cannot become the current head',409);
        const captureIds=new Set(draft.members.filter(member=>member.kind==='capture').map(member=>{
          if(!member.ref.startsWith('capture:'))throw new StoreError('Material capture members require a typed reference',400);
          return z.string().uuid().parse(member.ref.slice('capture:'.length));
        }));
        if(captureIds.size&&(await db.all('SELECT id FROM items WHERE id=ANY($1) AND fingerprint IS NOT NULL AND deleted_at IS NULL',[[...captureIds]])).length!==captureIds.size)
          throw new StoreError('Material source capture is missing',409);
        const now=new Date().toISOString(),sequence=(head?.sequence??0)+1;
        const {blocks:_,members:__,...manifest}=draft;
        const manifestJson=JSON.stringify(manifest);
        let offset=0,assetCount=0;
        if(!head)await db.run(`INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
          VALUES($1,$2,'material_head','',$3,$4,true,$5,$6)`,[materialHeadId(id),id,draft.origin.sourceId,JSON.stringify({external_id:draft.origin.externalId,kind:draft.kind,sequence:0,device_id:draft.origin.deviceId??null,first_at:draft.origin.firstAt??null,last_at:draft.origin.lastAt??null,min_visible_sequence:1}),now,now]);
        await db.run(`INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
          VALUES($1,$2,'material_revision',$3,$4,$5,true,$6,$7)`,[materialRevisionId(id,revision),id,revision,draftHash,JSON.stringify({sequence,manifest:JSON.parse(manifestJson),text_length:0,block_count:draft.blocks.length,member_count:draft.members.length,asset_count:draft.blocks.filter(b=>b.kind==='asset').length,draft_hash:draftHash}),now,now]);
        const coding=draft.kind==='mote.coding-session';
        if(head&&await this.codingLayout(id,head.revision))await db.run("UPDATE material_state SET current=false,metadata_json=metadata_json || jsonb_build_object('until_sequence',$1::int) WHERE kind='material_block_version' AND item_id=$2 AND (metadata_json->>'until_sequence') IS NULL",[sequence,id]);
        if(coding)await db.run("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_coding_snapshot',$3,'',$4,true,$5,$6) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at",[`mat_cs:${id}:${revision}`,id,revision,JSON.stringify({archive_checkpoint:options.codingSnapshot?.checkpoint??null,append_epoch:options.codingSnapshot?.appendEpoch??null,head_count:options.codingSnapshot?.headCount??null}),now,now]);
        const searchable=Boolean(await db.get("SELECT 1 FROM pipeline_work_queue WHERE id=$1 AND kind='material_index_request' AND current=true",[`mat_idx:${id}`]));
        const lineageIds=new Set(draft.members.filter(member=>member.kind==='archive'||member.kind==='capture').map(member=>member.id));
        const retained=new Set<string>();
        const derivationIds=draft.derivation?.groups.flatMap(group=>[...group.evidenceDependencies.ids,...group.originalEvidenceIds])??[];
        const previous=new Map<string,{identity:string;anchor:string}>();
        if(!coding&&head){
          const rows=await db.all<{block_id:string;identity:string;anchor:string}>(`
            SELECT b.metadata_json->>'block_id' AS block_id,b.metadata_json->>'identity_hash' AS identity,
              b.metadata_json->>'anchor_id' AS anchor
            FROM material_state b JOIN material_state e ON e.id='me:'||(b.metadata_json->>'anchor_id')
              AND e.kind='material_evidence' AND e.current
            WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$2`,[id,head.revision]);
          for(const row of rows)previous.set(row.block_id,row);
        }
        // A page is only a transport bound. Every row and anchor belongs to
        // this same revision transaction. Block conflicts must still abort it.
        type StateRow={id:string;item_id:string;kind:string;revision:string;content_text:string;metadata_json:unknown};
        const insertRows=async(rows:StateRow[],idempotent:boolean)=>{
          if(!rows.length)return;
          await db.run(`INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
            SELECT id,item_id,kind,revision,content_text,metadata_json,true,$2,$2
            FROM jsonb_to_recordset($1::jsonb) AS x(id text,item_id text,kind text,revision text,content_text text,metadata_json jsonb)
            ${idempotent?'ON CONFLICT DO NOTHING':''}`,[JSON.stringify(rows),now]);
        };
        for(let start=0;start<draft.blocks.length;start+=500){
          const page=draft.blocks.slice(start,start+500),chunkIds=new Set<string>(),locators=new Set<string>();
          for(const block of page){
            if(block.kind==='text'&&typeof block.locator?.chunkId==='string')locators.add(block.locator.chunkId);
            for(const input of block.evidenceIds??[])if(!captureIds.has(input))chunkIds.add(input);
          }
          for(const id of locators)chunkIds.add(id);
          const chunks=new Map((chunkIds.size?await db.all<{id:string;item_id:string;content_text:string|null}>(`SELECT id,item_id,
            CASE WHEN id=ANY($2::text[]) THEN content_text END AS content_text FROM item_chunks WHERE id=ANY($1::text[])`,
            [[...chunkIds],[...locators]]):[]).map(row=>[row.id,row]));
          const payloads=new Map<string,StateRow>(),blocks:StateRow[]=[],evidence:StateRow[]=[];
          const links:{anchor:string;input:string}[]=[];
          for(const [position,block] of page.entries()){
            const index=start+position;
            const display=block.kind==='text'?block.text:`[asset ${block.id} ${block.mimeType} ${block.hash}]`;
            const payloadHash=hash(display);
            const chunkId=block.kind==='text'?block.locator?.chunkId:undefined;
            const sourceChunkId=display.length>0&&typeof chunkId==='string'&&chunks.get(chunkId)?.content_text===display?chunkId:null;
            if(!sourceChunkId&&display.length>0)payloads.set(payloadHash,{id:materialPayloadId(payloadHash),item_id:payloadHash,
              kind:'material_payload',revision:'1',content_text:display,metadata_json:{}});
            const end=offset+display.length+(block.kind==='text'&&block.format==='markdown-fragment'?0:1);
            const members=draft.members.filter(member=>block.memberIds.includes(member.id));
            const dependencies=new Set([...await this.blockDependencies(block,members,chunks),...derivationIds]);
            const identity=hash(JSON.stringify([draft.kind,draft.schemaVersion,draft.title,draft.origin,draft.attributionContext,draft.fidelity,draft.retention,block,members]));
            const prior=previous.get(block.id);
            const anchor=block.kind==='text'&&block.memberIds.some(memberId=>lineageIds.has(memberId))?
              (prior?.identity===identity?prior.anchor:this.anchor(id,revision,block.id)):null;
            blocks.push({id:coding?materialBlockVersionId(id,revision,index):materialBlockId(id,revision,index),
              item_id:id,kind:coding?'material_block_version':'material_block',revision,content_text:payloadHash,
              metadata_json:{...(coding?{from_sequence:sequence,until_sequence:null}:{identity_hash:identity}),
                idx:index,block_id:block.id,kind:block.kind,format:block.kind==='text'?block.format:null,
                asset_hash:block.kind==='asset'?block.hash:null,mime_type:block.kind==='asset'?block.mimeType:null,
                member_ids:block.memberIds,locator:block.locator??null,start_offset:offset,end_offset:end,anchor_id:anchor,source_chunk_id:sourceChunkId}});
            if(anchor){
              evidence.push({id:materialEvidenceId(anchor),item_id:id,kind:'material_evidence',revision,content_text:anchor,metadata_json:{block_id:block.id}});
              if(block.kind==='text'&&block.evidenceContext)evidence.push({id:`mat_ec:${anchor}`,item_id:anchor,
                kind:'material_evidence_ctx',revision:'1',content_text:'',metadata_json:block.evidenceContext});
              retained.add(anchor);
              for(const input of dependencies)links.push({anchor,input});
            }
            offset=end;
            if(block.kind==='asset')assetCount++;
          }
          await lockEvidence(tx,[...payloads.keys()].map(key=>'material-payload:'+key));
          await insertRows([...payloads.values()],true);
          await insertRows(blocks,false);
          await insertRows(evidence,true);
          if(links.length)await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at)
            SELECT '${MATERIAL_ANCHOR_OWNER}',anchor,'item',input,'${MATERIAL_ANCHOR_ROLE}','{}',$2
            FROM jsonb_to_recordset($1::jsonb) AS x(anchor text,input text) ON CONFLICT DO NOTHING`,[JSON.stringify(links),now]);
        }
        const revOwner=materialRevOwnerId(id,revision);

        for(const [index,member] of draft.members.entries())await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('${MATERIAL_REV_OWNER}',$1,$2,$3,$4,$5,$6)`,[revOwner,member.kind,member.ref,`member:${member.id}`,JSON.stringify({material_id:id,revision,idx:index,id:member.id,kind:member.kind,ref:member.ref,source_revision:member.revision??null,locator:member.locator??null}),now]);
        await db.run("UPDATE material_state SET metadata_json=metadata_json || jsonb_build_object('text_length',$1::int,'asset_count',$2::int) WHERE id=$3 AND kind='material_revision'",[offset,assetCount,materialRevisionId(id,revision)]);
        // Collect old anchors before moving the head. Reserve its change
        // sequence before retirement. All projection bumps flush at commit.
        const superseded=(await this.evidenceIds(id)).filter(anchor=>!retained.has(anchor));
        await db.run("UPDATE material_state SET revision=$1,current=true,metadata_json=metadata_json || jsonb_build_object('sequence',$2::int,'kind',$3::text,'device_id',$4::text,'first_at',$5::text,'last_at',$6::text,'first_epoch',extract(epoch from $5::text::timestamptz),'last_epoch',extract(epoch from $6::text::timestamptz)),updated_at=$7 WHERE id=$8 AND kind='material_head'",[revision,sequence,draft.kind,draft.origin.deviceId??null,draft.origin.firstAt??null,draft.origin.lastAt??null,now,materialHeadId(id)]);
        if(!head||head.revision!==revision||head.retired!==0)await onMaterialHeadUpdated(db,id,draft.origin.sourceId,sequence,revision,0,head?.min_visible_sequence??0);
        await this.store.retireMaterialEvidenceRevisions(superseded);
        if(coding)await this.replaceCodingRelations(id,draft.codingRelations,head?await this.codingRelations(id,head.revision):undefined);
        await this.setSearchable(id,searchable);
        await this.notifyPublished({id,revision,kind:draft.kind,sourceId:draft.origin.sourceId,...(draft.origin.deviceId?{deviceId:draft.origin.deviceId}:{}),occurredAt:now});

        return {...(await this.get(formatMaterialRef(id,revision)))!,changed:true};
      });
    }finally{for(const release of releases)await release();}
  }

  /** Coding's append path reuses immutable active prefix blocks and their
   * evidence anchors. Only the mutable tail obtains a new interval and FTS row. */
  private async publishAppend(raw:MaterialAppendDraft,options:{expectedRevision?:string|null;codingSnapshot?:CodingArchiveSnapshot}):Promise<MaterialRecord & {changed:boolean}> {
    const draft=await this.withContext(appendDraftSchema.parse(raw)),snapshot=options.codingSnapshot;
    if(draft.kind!=='mote.coding-session'||!snapshot||draft.id!==materialId(draft.origin.sourceId,draft.origin.externalId))throw new StoreError('Invalid Coding append',409);
    if(new Set(draft.blocks.map(block=>block.id)).size!==draft.blocks.length||new Set(draft.members.map(member=>member.id)).size!==draft.members.length)
      throw new StoreError('Duplicate material block or member ID');
    if(draft.blocks.some(block=>block.kind!=='text'||block.format!=='markdown-fragment'||block.memberIds.some(id=>!draft.members.some(member=>member.id===id))))
      throw new StoreError('Invalid Coding append block',409);
    const db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['material:'+draft.id]);
      const head=await this.head(draft.id),base=head?await this.version(draft.id,head.revision):undefined;
      if(!head||head.retired||!base||head.revision!==draft.baseRevision||options.expectedRevision!==head.revision||
        !await this.codingLayout(draft.id,head.revision)||await this.needsRebuild(draft.id,head.revision,head.sequence)||draft.reuseBlocks>base.block_count||draft.reuseBlocks<base.block_count-1)
        throw new StoreError('Coding append base changed',409);
      const rawPrior=await this.store.db.get("SELECT metadata_json::text FROM material_state WHERE id=$1 AND kind='material_coding_snapshot'",[`mat_cs:${draft.id}:${head.revision}`]) as {metadata_json:string}|undefined;
      const prior=rawPrior?JSON.parse(rawPrior.metadata_json) as {append_epoch:number|null;head_count:number|null}:undefined;
      if(!prior||prior.append_epoch!==snapshot.appendEpoch||prior.head_count===null||snapshot.headCount<prior.head_count)
        throw new StoreError('Coding append archive changed',409);
      const prefixIds=draft.artifacts?.some(a=>a.blockIds)?(await db.all(`SELECT (metadata_json->>'block_id') AS block_id FROM material_state WHERE kind='material_block_version' AND item_id=$1 AND CAST((metadata_json->>'idx') AS INTEGER)<$2
        AND CAST((metadata_json->>'from_sequence') AS INTEGER)<=$3 AND ((metadata_json->>'until_sequence') IS NULL OR CAST((metadata_json->>'until_sequence') AS INTEGER)>$4)`,[draft.id,draft.reuseBlocks,head.sequence,head.sequence])).map(b=>String(b.block_id)):[];
      assertArtifactBlocks(draft.artifacts,new Set([...prefixIds,...draft.blocks.map(b=>b.id)]));
      const {mode:_,baseRevision:__,reuseBlocks:___,blocks:____,...manifest}=draft,manifestJson=JSON.stringify(manifest);
      // Full revisions keep members in their own table; appended revisions may
      // also carry them in the manifest. Compare the same body and the actual
      // ordered members before treating an empty append as a no-op.
      const {members:_nextMembers,...nextBody}=manifest,{members:_priorMembers,...priorBody}=JSON.parse(base.manifest);
      const sameMembers=async ()=>{
        const rows=await db.all(`SELECT (metadata_json->>'id') AS id,target_type AS kind,target_id AS ref,(metadata_json->>'source_revision') AS source_revision,(metadata_json->>'locator') AS locator FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=$1 ORDER BY CAST((metadata_json->>'idx') AS INTEGER)`,[materialRevOwnerId(draft.id,head.revision)]);
        return rows.length===draft.members.length&&rows.every((row,index)=>{
          const member=draft.members[index];return row.id===member.id&&row.kind===member.kind&&row.ref===member.ref&&row.source_revision===(member.revision??null)&&sameJson(row.locator?JSON.parse(String(row.locator)):null,member.locator);
        });
      };
      if(draft.blocks.length===0&&draft.reuseBlocks===base.block_count&&sameJson(nextBody,priorBody)&&await sameMembers()){
        await db.run("UPDATE material_state SET metadata_json=metadata_json || jsonb_build_object('archive_checkpoint',$1::text,'head_count',$2::int),updated_at=$3 WHERE id=$4 AND kind='material_coding_snapshot'",[snapshot.checkpoint,snapshot.headCount,new Date().toISOString(),`mat_cs:${draft.id}:${head.revision}`]);
        return {...await this.record(head,base),changed:false};
      }
      if(draft.origin.firstAt&&draft.origin.lastAt&&draft.origin.firstAt>draft.origin.lastAt)throw new StoreError('Invalid material time range');
      const prefix=draft.reuseBlocks?await db.get(`SELECT CAST((metadata_json->>'end_offset') AS INTEGER) AS end_offset FROM material_state WHERE kind='material_block_version' AND item_id=$1 AND CAST((metadata_json->>'idx') AS INTEGER)=$2
        AND CAST((metadata_json->>'from_sequence') AS INTEGER)<=$3 AND ((metadata_json->>'until_sequence') IS NULL OR CAST((metadata_json->>'until_sequence') AS INTEGER)>$4)`,[draft.id,draft.reuseBlocks-1,head.sequence,head.sequence]) as
        {end_offset:number}|undefined:undefined;
      if(draft.reuseBlocks&&!prefix)throw new StoreError('Coding append prefix missing',409);
      const revision=hash(JSON.stringify(draft)),sequence=head.sequence+1,now=new Date().toISOString();
      if(await this.version(draft.id,revision))throw new StoreError('An older material revision cannot become current',409);
      await db.run(`INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
        VALUES($1,$2,'material_revision',$3,'',$4,true,$5,$6)`,[materialRevisionId(draft.id,revision),draft.id,revision,JSON.stringify({sequence,manifest:JSON.parse(manifestJson),text_length:0,block_count:draft.reuseBlocks+draft.blocks.length,member_count:draft.members.length,asset_count:0,draft_hash:null}),now,now]);
      await db.run("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_coding_snapshot',$3,'',$4,true,$5,$6) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at",[`mat_cs:${draft.id}:${revision}`,draft.id,revision,JSON.stringify({archive_checkpoint:snapshot.checkpoint,append_epoch:snapshot.appendEpoch,head_count:snapshot.headCount}),now,now]);
      const replaced=await db.all(`SELECT (metadata_json->>'anchor_id') AS anchor_id FROM material_state WHERE kind='material_block_version' AND item_id=$1 AND CAST((metadata_json->>'idx') AS INTEGER)>=$2 AND (metadata_json->>'until_sequence') IS NULL
        AND (metadata_json->>'anchor_id') IS NOT NULL`,[draft.id,draft.reuseBlocks]) as {anchor_id:string}[];
      await db.run("UPDATE material_state SET current=false,metadata_json=metadata_json || jsonb_build_object('until_sequence',$1::int) WHERE kind='material_block_version' AND item_id=$2 AND CAST((metadata_json->>'idx') AS INTEGER)>=$3 AND (metadata_json->>'until_sequence') IS NULL",[sequence,draft.id,draft.reuseBlocks]);
      for(const row of replaced)await this.store.invalidateMemoryEvidence(row.anchor_id);
      const searchable=Boolean(await db.get("SELECT 1 FROM pipeline_work_queue WHERE id=$1 AND kind='material_index_request' AND current=true",[`mat_idx:${draft.id}`]));





      let offset=prefix?.end_offset??0;
      for(const [i,block] of draft.blocks.entries()){
        const idx=draft.reuseBlocks+i;if(block.id!==`section-${idx}`)throw new StoreError('Coding append block order changed',409);
        const text=(block as Extract<MaterialBlock,{kind:'text'}>).text,payloadHash=hash(text),anchor=this.anchor(draft.id,revision,block.id);
        if(text.length>0)await lockEvidence(tx,['material-payload:'+payloadHash]);
        if(text.length>0)await db.run("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_payload','1',$3,'{}',true,$4,$5) ON CONFLICT DO NOTHING",[materialPayloadId(payloadHash),payloadHash,text,now,now]);
        const end=offset+text.length;
        await db.run("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_block_version',$3,$4,$5,true,$6,$7)",[materialBlockVersionId(draft.id,revision,idx),draft.id,revision,payloadHash,JSON.stringify({from_sequence:sequence,until_sequence:null,idx,block_id:block.id,kind:'text',format:'markdown-fragment',asset_hash:null,mime_type:null,member_ids:block.memberIds,locator:block.locator??null,start_offset:offset,end_offset:end,anchor_id:anchor,source_chunk_id:null}),now,now]);
        await db.run("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_evidence',$3,$4,$5,true,$6,$7)",[materialEvidenceId(anchor),draft.id,revision,anchor,JSON.stringify({block_id:block.id}),now,now]);
        if(block.kind==='text'&&block.evidenceContext)await db.run("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_evidence_ctx','1','',$3,true,$4,$5) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at",[`mat_ec:${anchor}`,anchor,JSON.stringify(block.evidenceContext),now,now]);
        for(const input of await this.blockDependencies(block,draft.members))await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('${MATERIAL_ANCHOR_OWNER}',$1,'item',$2,'${MATERIAL_ANCHOR_ROLE}','{}',$3) ON CONFLICT DO NOTHING`,[anchor,input,now]);
        offset=end;
      }
      const revOwner=materialRevOwnerId(draft.id,revision);

      for(const [index,member] of draft.members.entries())await db.run(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('${MATERIAL_REV_OWNER}',$1,$2,$3,$4,$5,$6)`,[revOwner,member.kind,member.ref,`member:${member.id}`,JSON.stringify({material_id:draft.id,revision,idx:index,id:member.id,kind:member.kind,ref:member.ref,source_revision:member.revision??null,locator:member.locator??null}),now]);
      await db.run("UPDATE material_state SET metadata_json=metadata_json || jsonb_build_object('text_length',$1::int) WHERE id=$2 AND kind='material_revision'",[offset,materialRevisionId(draft.id,revision)]);
      await db.run("UPDATE material_state SET revision=$1,current=true,metadata_json=metadata_json || jsonb_build_object('sequence',$2::int,'kind',$3::text,'device_id',$4::text,'first_at',$5::text,'last_at',$6::text,'first_epoch',extract(epoch from $5::text::timestamptz),'last_epoch',extract(epoch from $6::text::timestamptz)),updated_at=$7 WHERE id=$8 AND kind='material_head'",[revision,sequence,draft.kind,draft.origin.deviceId??null,draft.origin.firstAt??null,draft.origin.lastAt??null,now,materialHeadId(draft.id)]);
      if(head.revision!==revision||head.retired!==0)await onMaterialHeadUpdated(db,draft.id,draft.origin.sourceId,sequence,revision,0,head.min_visible_sequence);
      await this.replaceCodingRelations(draft.id,draft.codingRelations,priorBody.codingRelations);
      await this.setSearchable(draft.id,searchable);
      await this.notifyPublished({id:draft.id,revision,kind:draft.kind,sourceId:draft.origin.sourceId,...(draft.origin.deviceId?{deviceId:draft.origin.deviceId}:{}),occurredAt:now});
      return {...(await this.get(formatMaterialRef(draft.id,revision)))!,changed:true};
    });
  }

  async list(args:{browserFeed?:boolean;id?:string;sourceIds?:readonly string[];sourceId?:string;kind?:string;type?:LibraryMaterialType;deviceId?:string;after?:string;before?:string;limit?:number;cursor?:string;query?:string;order?:'source'|'library'}={}):Promise<MaterialPage> {
    const limit=args.limit??30;if(!Number.isInteger(limit)||limit<1||limit>100)throw new StoreError('Invalid material page size');
    const params=new PgParams();
    const clauses=["h.kind='material_head'",'h.current',archiveSourceVisibleSql('h.content_text'),"(h.metadata_json->>'sequence')::int>=coalesce((h.metadata_json->>'min_visible_sequence')::int,1)"];
    if(args.sourceIds!==undefined)clauses.push(`h.content_text=ANY(${params.bind(args.sourceIds)}::text[])`);
    const terms=args.query?.trim().split(/\s+/).filter(Boolean);
    const matched=terms?.length?`EXISTS(SELECT 1 FROM material_state s WHERE s.item_id=h.item_id AND s.revision=h.revision
      AND s.kind='material_searchable' AND s.current AND ${terms.map(term=>`s.content_text ILIKE ${params.bind(substringPattern(term))}`).join(' AND ')})`:undefined;
    if(matched)clauses.push(matched);
    for(const [key,column] of [['sourceId','h.content_text'],['kind',"h.metadata_json->>'kind'"],['deviceId',"h.metadata_json->>'device_id'"]] as const)
      if(args[key])clauses.push(`${column}=${params.bind(args[key])}`);
    if(args.id)clauses.push(`h.id=${params.bind(materialHeadId(parseId(args.id)))}`);
    if(args.type)clauses.push(materialTypePredicate(args.type,params));
    if(!args.id){
      if(args.browserFeed)clauses.push(browserFeedPredicate(params,args,matched?.replaceAll('h.','g.')));
      else clauses.push("h.metadata_json->>'kind' IS DISTINCT FROM 'mote.browser-conversation'");
    }
    const lastAt="to_timestamp((h.metadata_json->>'last_epoch')::float8)",firstAt="to_timestamp((h.metadata_json->>'first_epoch')::float8)";
    const librarySort=`coalesce(${lastAt},h.updated_at)`;
    if(args.after)clauses.push(`${args.order==='library'?librarySort:lastAt}>=${params.bind(new Date(args.after).toISOString())}`);
    if(args.before)clauses.push(`${args.order==='library'?librarySort:firstAt}<${params.bind(new Date(args.before).toISOString())}`);
    const sort=args.order==='library'?librarySort:args.order==='source'?`coalesce(${lastAt},${firstAt},h.updated_at)`:'h.updated_at';
    if(args.cursor){
      try{
        const cursor=z.object({u:z.string().datetime({offset:true}),id:materialIdSchema}).parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));
        clauses.push(`(${sort},h.item_id)<(${params.bind(cursor.u)},${params.bind(cursor.id)})`);
      }catch{throw new StoreError('Invalid material cursor');}
    }
    const rows=await this.store.db.all<HeadRow&RevisionRow&{sort_at:Date}>(`SELECT ${HEAD_COLS},${sort} AS sort_at,${REV_COLS}
      FROM material_state h JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
      WHERE ${clauses.join(' AND ')} ORDER BY ${sort} DESC,h.item_id DESC LIMIT ${params.bind(limit+1)}`,params.values);
    const page=await asyncFilter((await asyncMap(rows.slice(0,limit),async row=>await this.record(row,row,false))),async material=>!args.query||await this.derivedAllowed(material));
    const last=rows.length>limit?rows[limit-1]:undefined;
    return {items:page,nextCursor:last?Buffer.from(JSON.stringify({u:last.sort_at,id:last.id})).toString('base64url'):null};
  }

  /** Batch-extract bounded list excerpts and file capture identities for a page of materials. */
  async browsePreviews(items:readonly MaterialRecord[],extractFileExcerpt?:(blocks:readonly MaterialBrowseFileBlock[])=>string|undefined):Promise<Map<string,MaterialBrowsePreview>> {
    const result=new Map<string,MaterialBrowsePreview>();
    if(!items.length)return result;
    const byId=new Map<string,MaterialRecord>();
    for(const item of items)byId.set(item.id,item);
    const ensure=(ref:string)=>{let entry=result.get(ref);if(!entry){entry={};result.set(ref,entry);}return entry;};

    // 1. Resolve first capture member (idx=0) for mote.file materials at their exact requested revision.
    const fileItems=items.filter(item=>item.kind==='mote.file');
    if(fileItems.length){
      const memberRows=await this.store.db.all(`WITH req(id,rev) AS (SELECT (value->>'id'),(value->>'rev') FROM jsonb_array_elements($1::jsonb))
        SELECT req.id AS material_id,req.rev AS revision,m.target_id AS ref
        FROM req JOIN evidence_links m ON m.owner_type='${MATERIAL_REV_OWNER}' AND m.owner_id=req.id||'@'||req.rev AND CAST((m.metadata_json->>'idx') AS INTEGER)=0 AND m.target_type='capture'`,[JSON.stringify(fileItems.map(item=>({id:item.id,rev:item.revision})))]) as {material_id:string;revision:string;ref:string}[];
      for(const row of memberRows){
        const item=byId.get(row.material_id);
        if(!item||item.revision!==row.revision)continue;
        if(/^capture:[a-f0-9-]{36}$/i.test(row.ref))ensure(item.ref).captureId=row.ref.slice(8);
      }
    }

    const readable=await asyncFilter(items,async item=>item.textLength>0&&item.coverage.reason!=='source_evidence_changed'&&await this.derivedAllowed(item));
    if(!readable.length)return result;

    const regularItems:MaterialRecord[]=[];
    const fileSourceItems:MaterialRecord[]=[];
    const codingItems:MaterialRecord[]=[];
    for(const item of readable){
      if(await this.codingLayout(item.id,item.revision))codingItems.push(item);
      else if(item.kind==='mote.file'&&[1,2].includes(item.schemaVersion))fileSourceItems.push(item);
      else regularItems.push(item);
    }

    const buildReadExcerpt=(item:MaterialRecord,rows:{kind:string;format:string|null;start_offset:number;end_offset:number;payload:string}[])=>{
      const limit=Math.min(item.textLength,240);
      let cursor=0;
      const parts:string[]=[];
      for(const row of rows){
        const start=Math.max(0,row.start_offset);
        let stop=Math.min(limit,row.end_offset);
        if(stop<=start)continue;
        const rendered=row.payload+(row.format==='markdown-fragment'?'':'\n');
        const sliceStart=start-row.start_offset;
        let sliceStop=Math.min(rendered.length,stop-row.start_offset);
        if(sliceStop>sliceStart&&sliceStop<rendered.length&&/[\uD800-\uDBFF]/.test(rendered[sliceStop-1])&&/[\uDC00-\uDFFF]/.test(rendered[sliceStop]))sliceStop--;
        if(sliceStop<=sliceStart)continue;
        const slice=rendered.slice(sliceStart,sliceStop);
        cursor=start+(sliceStop-sliceStart);
        if(item.kind==='mote.note'){
          if(row.kind==='text'&&row.format!=='json')parts.push(slice);
        }else{
          parts.push(slice);
        }
        if(cursor>=limit)break;
      }
      return item.kind==='mote.note'?parts.join('\n'):parts.join('');
    };

    // 2. Non-coding regular materials pinned to their exact requested (material_id, revision) in SQL.
    if(regularItems.length){
      const rows=await this.store.db.all(`WITH req(id,rev) AS (SELECT (value->>'id'),(value->>'rev') FROM jsonb_array_elements($1::jsonb))
        SELECT b.item_id AS material_id,b.revision,CAST((b.metadata_json->>'idx') AS INTEGER) AS idx,(b.metadata_json->>'kind') AS kind,(b.metadata_json->>'format') AS format,CAST((b.metadata_json->>'start_offset') AS INTEGER) AS start_offset,CAST((b.metadata_json->>'end_offset') AS INTEGER) AS end_offset,substr(${BLOCK_TEXT},1,256) payload
        FROM req
        JOIN material_state b ON b.kind='material_block' AND b.item_id=req.id AND b.revision=req.rev
        ${BLOCK_TEXT_JOIN}
        WHERE CAST((b.metadata_json->>'start_offset') AS INTEGER)<240 AND CAST((b.metadata_json->>'end_offset') AS INTEGER)>0
        ORDER BY b.item_id,CAST((b.metadata_json->>'idx') AS INTEGER)`,[JSON.stringify(regularItems.map(item=>({id:item.id,rev:item.revision})))]) as {material_id:string;revision:string;idx:number;kind:string;format:string|null;start_offset:number;end_offset:number;payload:string}[];
      const grouped=new Map<string,typeof rows>();
      for(const row of rows){
        const item=byId.get(row.material_id);
        if(!item||item.revision!==row.revision)continue;
        let list=grouped.get(item.id);if(!list){list=[];grouped.set(item.id,list);}
        if(list.length<64)list.push(row);
      }
      for(const item of regularItems){
        const group=grouped.get(item.id);
        ensure(item.ref).excerpt=group?buildReadExcerpt(item,group):'';
      }
    }

    // 3. File source-view excerpts pinned to exact requested (material_id, revision) with bounded payload projection.
    if(fileSourceItems.length&&extractFileExcerpt){
      const rows=await this.store.db.all(`WITH req(id,rev) AS (SELECT (value->>'id'),(value->>'rev') FROM jsonb_array_elements($1::jsonb)),
        ranked AS (
          SELECT b.item_id AS material_id,b.revision,CAST((b.metadata_json->>'idx') AS INTEGER) AS idx,(b.metadata_json->>'block_id') AS block_id,(b.metadata_json->>'kind') AS kind,(b.metadata_json->>'format') AS format,(b.metadata_json->>'member_ids') AS member_ids,(b.metadata_json->>'locator') AS locator,(b.metadata_json->>'mime_type') AS mime_type,b.content_text AS payload_hash,(b.metadata_json->>'source_chunk_id') AS source_chunk_id,
            ROW_NUMBER() OVER (PARTITION BY b.item_id ORDER BY CAST((b.metadata_json->>'idx') AS INTEGER)) AS rn
          FROM req
          JOIN material_state b ON b.kind='material_block' AND b.item_id=req.id AND b.revision=req.rev
          WHERE CAST((b.metadata_json->>'idx') AS INTEGER)<16 AND (b.metadata_json->>'kind')='text'
        )
        SELECT r.material_id,r.revision,r.idx,r.block_id,r.kind,r.format,r.member_ids,r.locator,r.mime_type,r.rn,
          CASE
            WHEN r.format IN ('json','speech-text') THEN CASE WHEN length(COALESCE(sc.content_text,p.content_text,''))<=4096 THEN COALESCE(sc.content_text,p.content_text,'') ELSE NULL END
            ELSE substr(COALESCE(sc.content_text,p.content_text,''),1,256)
          END AS payload
        FROM ranked r
        LEFT JOIN item_chunks sc ON sc.id=r.source_chunk_id
        LEFT JOIN material_state p ON p.id='mp:'||r.payload_hash AND p.kind='material_payload'
        WHERE r.rn<=4
        ORDER BY r.material_id,r.idx`,[JSON.stringify(fileSourceItems.map(item=>({id:item.id,rev:item.revision})))]) as {material_id:string;revision:string;idx:number;block_id:string;kind:'text'|'asset';format:string|null;member_ids:string;locator:string|null;mime_type:string|null;rn:number;payload:string|null}[];
      const grouped=new Map<string,typeof rows>();
      for(const row of rows){
        const item=byId.get(row.material_id);
        if(!item||item.revision!==row.revision)continue;
        let list=grouped.get(item.id);if(!list){list=[];grouped.set(item.id,list);}
        list.push(row);
      }
      for(const item of fileSourceItems){
        const group=grouped.get(item.id)??[];
        let excerpt:string|undefined;
        let unboundedStructured=false;
        for(const row of group){
          if(row.payload===null){unboundedStructured=true;break;}
          excerpt=extractFileExcerpt([{
            id:row.block_id,
            kind:row.kind,
            ...(row.format?{format:row.format}:{}),
            text:row.payload,
            memberIds:JSON.parse(row.member_ids) as string[],
            ...(row.locator?{locator:JSON.parse(row.locator) as Record<string,unknown>}:{}),
            ...(row.mime_type?{asset:{hash:'',mimeType:row.mime_type}}:{}),
          }]);
          if(excerpt!==undefined)break;
        }
        if(excerpt!==undefined)ensure(item.ref).sourceExcerpt=excerpt;
        else if(!unboundedStructured&&group.length<4&&item.blockCount<=16)ensure(item.ref).sourceExcerpt='';
      }
    }

    // 4. Coding-session materials filtered by requested (material_id, sequence) in SQL.
    if(codingItems.length){
      const rows=await this.store.db.all(`WITH req(id,seq) AS (SELECT (value->>'id'),CAST((value->>'seq') AS INTEGER) FROM jsonb_array_elements($1::jsonb))
        SELECT b.item_id AS material_id,CAST((b.metadata_json->>'from_sequence') AS INTEGER) AS from_sequence,CASE WHEN (b.metadata_json->>'until_sequence') IS NULL THEN NULL ELSE CAST((b.metadata_json->>'until_sequence') AS INTEGER) END AS until_sequence,CAST((b.metadata_json->>'idx') AS INTEGER) AS idx,(b.metadata_json->>'kind') AS kind,(b.metadata_json->>'format') AS format,CAST((b.metadata_json->>'start_offset') AS INTEGER) AS start_offset,CAST((b.metadata_json->>'end_offset') AS INTEGER) AS end_offset,substr(${BLOCK_TEXT},1,256) payload
        FROM req
        JOIN material_state b ON b.kind='material_block_version' AND b.item_id=req.id AND CAST((b.metadata_json->>'from_sequence') AS INTEGER)<=req.seq AND ((b.metadata_json->>'until_sequence') IS NULL OR CAST((b.metadata_json->>'until_sequence') AS INTEGER)>req.seq)
        ${BLOCK_TEXT_JOIN}
        WHERE CAST((b.metadata_json->>'start_offset') AS INTEGER)<240 AND CAST((b.metadata_json->>'end_offset') AS INTEGER)>0
        ORDER BY b.item_id,CAST((b.metadata_json->>'idx') AS INTEGER)`,[JSON.stringify(codingItems.map(item=>({id:item.id,seq:item.sequence})))]) as {material_id:string;from_sequence:number;until_sequence:number|null;idx:number;kind:string;format:string|null;start_offset:number;end_offset:number;payload:string}[];
      const grouped=new Map<string,typeof rows>();
      for(const row of rows){
        const item=byId.get(row.material_id);
        if(!item||row.from_sequence>item.sequence||(row.until_sequence!==null&&row.until_sequence<=item.sequence))continue;
        let list=grouped.get(item.id);if(!list){list=[];grouped.set(item.id,list);}
        if(list.length<64)list.push(row);
      }
      for(const item of codingItems){
        const group=grouped.get(item.id);
        ensure(item.ref).excerpt=group?buildReadExcerpt(item,group):'';
      }
    }

    return result;
  }

  /** Read a pinned revision through a bounded character window and at most 64 blocks. */
  async read(ref:string,args:{offset?:number;length?:number}={},blockLimit=64):Promise<MaterialReadPage> {
    if(!Number.isSafeInteger(blockLimit)||blockLimit<1||blockLimit>64)throw new StoreError('Invalid material block limit');
    const material=await this.get(ref);if(!material)throw new StoreError('Material not found',404);
    await this.assertDerivedRead(material);
    if(material.coverage.reason==='source_evidence_changed')throw new StoreError('Material source evidence changed; reconstruction is pending',409);
    const offset=args.offset??0,length=args.length??4000;
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<1||length>12000)throw new StoreError('Invalid material read range');
    const total=material.textLength;if(offset>total)throw new StoreError('Material read offset exceeds length',416);
    const end=Math.min(total,offset+length),{id,revision}=parseMaterialRef(material.ref);
    const readCols=`(b.metadata_json->>'block_id') AS block_id,(b.metadata_json->>'anchor_id') AS anchor_id,(b.metadata_json->>'kind') AS kind,(b.metadata_json->>'format') AS format,${BLOCK_TEXT} AS payload,(b.metadata_json->>'asset_hash') AS asset_hash,(b.metadata_json->>'mime_type') AS mime_type,(b.metadata_json->>'member_ids') AS member_ids,(b.metadata_json->>'locator') AS locator,CAST((b.metadata_json->>'start_offset') AS INTEGER) AS start_offset,CAST((b.metadata_json->>'end_offset') AS INTEGER) AS end_offset`;
    const rows=await this.codingLayout(id,revision!)?await this.store.db.all(`SELECT ${readCols}
      FROM material_state b ${BLOCK_TEXT_JOIN}
      WHERE b.kind='material_block_version' AND b.item_id=$1 AND (b.metadata_json->>'from_sequence')::int<=$2 AND ((b.metadata_json->>'until_sequence') IS NULL OR (b.metadata_json->>'until_sequence')::int>$3)
        AND CAST((b.metadata_json->>'end_offset') AS INTEGER)>$4 AND CAST((b.metadata_json->>'start_offset') AS INTEGER)<$5 ORDER BY CAST((b.metadata_json->>'idx') AS INTEGER) LIMIT $6`,[id,material.sequence,material.sequence,offset,end,blockLimit+1]) as BlockRow[]:
      await this.store.db.all(`SELECT ${readCols}
      FROM material_state b ${BLOCK_TEXT_JOIN}
      WHERE b.kind='material_block' AND b.item_id=$1 AND b.revision=$2 AND CAST((b.metadata_json->>'end_offset') AS INTEGER)>$3 AND CAST((b.metadata_json->>'start_offset') AS INTEGER)<$4 ORDER BY CAST((b.metadata_json->>'idx') AS INTEGER) LIMIT $5`,[id,revision!,offset,end,blockLimit+1]) as BlockRow[];
    const selected=rows.slice(0,blockLimit),pageEnd=rows.length>blockLimit?Math.min(end,selected.at(-1)!.end_offset):end;
    let text='',cursor=offset;const spans:MaterialReadSpan[]=[];
    for(const row of selected){
      const start=Math.max(offset,row.start_offset);let stop=Math.min(pageEnd,row.end_offset);
      if(stop<=start)continue;
      const rendered=row.payload+(row.format==='markdown-fragment'?'':'\n');
      const splitsPair=(at:number)=>at>0&&at<rendered.length&&/[\uD800-\uDBFF]/.test(rendered[at-1])&&/[\uDC00-\uDFFF]/.test(rendered[at]);
      if(splitsPair(start-row.start_offset))throw new StoreError('Material read offset splits a UTF-16 pair; use the returned continuation offset');
      if(splitsPair(stop-row.start_offset))stop--;
      if(stop<=start){if(text.length)break;throw new StoreError('Material read length cannot deliver a complete Unicode character; request at least two UTF-16 units',400,{cause:MATERIAL_CHARACTER_WINDOW});}
      const slice=rendered.slice(start-row.start_offset,stop-row.start_offset);
      const pageStart=text.length;text+=slice;cursor=stop;
      const memberIds=JSON.parse(row.member_ids) as string[];
      spans.push({attributionContext:await this.rangeContext(material,memberIds),blockId:row.block_id,kind:row.kind,...(row.format?{format:row.format}:{}),
        ...(row.anchor_id?{evidenceId:row.anchor_id,evidenceOffset:start-row.start_offset}:{}),
        pageRange:{start:pageStart,end:text.length},materialRange:{start, end:stop},
        memberIds,...(row.locator?{locator:JSON.parse(row.locator) as Record<string,unknown>}:{}) ,
        ...(row.asset_hash?{asset:{hash:row.asset_hash,mimeType:row.mime_type!}}:{})});
    }
    const nextOffset=cursor<total?cursor:null;
    await this.assertDelivery(material);
    return {material,text,textRange:{offset,total,nextOffset},spans};
  }

  /** Named-product ranges are resolved by the content authority, not by a plugin reading SQL or paths. */
  async product(ref:string,key:string,args:{offset?:number;length?:number}={}){
    const pin=await this.input(ref,[key]);if(!pin?.ready)throw new StoreError('Material product is not ready',409);
    const material=(await this.get(ref))!,artifact=material.artifacts?.find(value=>value.key===key);
    const offset=args.offset??0,length=args.length??4000;
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<1||length>12000)throw new StoreError('Invalid product range',400);
    if(!artifact?.blockIds){const page=await this.read(ref,{offset,length});return {pin,pages:[page],ranges:[{ref,offset,length:page.text.length}]};}
    const coding=await this.codingLayout(material.id,material.revision);
    const rows=await this.store.db.all<{start_offset:number;end_offset:number}>(`SELECT (metadata_json->>'start_offset')::int AS start_offset,
      (metadata_json->>'end_offset')::int AS end_offset FROM material_state WHERE kind=$1 AND item_id=$2 AND
      (($1='material_block' AND revision=$3) OR ($1='material_block_version' AND (metadata_json->>'from_sequence')::int<=$4
        AND coalesce((metadata_json->>'until_sequence')::int,2147483647)>$4))
      AND metadata_json->>'block_id'=ANY($5::text[]) ORDER BY (metadata_json->>'idx')::int`,
      [coding?'material_block_version':'material_block',material.id,material.revision,material.sequence,artifact.blockIds]);
    const total=rows.reduce((n,row)=>n+row.end_offset-row.start_offset,0);if(offset>total)throw new StoreError('Product offset exceeds length',416);
    let remaining=length,skip=offset;const pages:MaterialReadPage[]=[],ranges:{ref:string;offset:number;length:number}[]=[];
    for(const row of rows){const size=row.end_offset-row.start_offset;if(skip>=size){skip-=size;continue;}
      const readLength=Math.min(remaining,size-skip),range={ref,offset:row.start_offset+skip,length:readLength};
      if(readLength>0){
        let page:MaterialReadPage;
        try{page=await this.read(ref,range);}catch(error){if(pages.length&&error instanceof StoreError&&error.cause===MATERIAL_CHARACTER_WINDOW)break;throw error;}
        pages.push(page);ranges.push({...range,length:page.text.length});remaining-=page.text.length;
        // A Unicode-safe short read leaves this block's suffix undelivered.
        // Keep the product continuation there instead of jumping to the next block.
        if(page.text.length<readLength)break;
      }
      skip=0;if(!remaining||pages.length===32)break;
    }
    return {pin,pages,ranges};
  }

  /** Host-only conversion from pinned original anchors to bounded model pages. */
  async conversationInputs(ref:string,ranges:readonly {id:string;offset:number;length:number}[]){
    const material=await this.get(ref);if(!material||material.kind!=='mote.coding-session'||material.schemaVersion<CODING_DIALOGUE_SCHEMA_VERSION)throw new StoreError('Clean conversation unavailable',409);
    const result=(await asyncMap(ranges,async range=>{
      const row=await this.store.db.get(`SELECT CAST((b.metadata_json->>'start_offset') AS INTEGER) AS start_offset,CAST((b.metadata_json->>'end_offset') AS INTEGER) AS end_offset,(CAST((b.metadata_json->>'end_offset') AS INTEGER)-CAST((b.metadata_json->>'start_offset') AS INTEGER)) characters FROM material_state b WHERE b.kind='material_block_version' AND b.item_id=$1 AND (b.metadata_json->>'anchor_id')=$2
        AND (b.metadata_json->>'from_sequence')::int<=$3 AND ((b.metadata_json->>'until_sequence') IS NULL OR (b.metadata_json->>'until_sequence')::int>$4)`,[material.id,range.id,material.sequence,material.sequence]);
      if(!row||range.offset<0||range.length<1||range.offset+range.length>Number(row.characters))throw new StoreError('Conversation original range changed',409);
      return {ref:material.ref,offset:Number(row.start_offset)+range.offset,length:range.length};
    })).sort((a,b)=>a.offset-b.offset);
    const pages:typeof result=[];
    for(const next of result){const prior=pages.at(-1);if(prior&&next.offset===prior.offset+prior.length&&prior.length+next.length<=12000)prior.length+=next.length;else pages.push(next);}
    return pages;
  }

  /** A presentation plugin can decode one bounded, immutable block without
   * assembling the whole material. Never exposed as a model tool. */
  async block(ref:string,index:number):Promise<{material:MaterialRecord;block:MaterialStoredBlock}|undefined> {
    const {material,blocks}=await this.blockPage(ref,index,1);
    if(blocks.length)return {material,block:blocks[0]};
  }

  async blockPage(ref:string,index:number,limit:number):Promise<{material:MaterialRecord;blocks:MaterialStoredBlock[]}> {
    const material=await this.get(ref);if(!material)throw new StoreError('Material not found',404);
    await this.assertDerivedRead(material);
    if(material.coverage.reason==='source_evidence_changed')throw new StoreError('Material source evidence changed; reconstruction is pending',409);
    if(!Number.isSafeInteger(index)||index<0||index>material.blockCount)throw new StoreError('Invalid material block index');
    if(!Number.isSafeInteger(limit)||limit<1||limit>32)throw new StoreError('Invalid material page size');
    const length=Math.min(limit,material.blockCount-index);
    if(!length)return {material,blocks:[]};
    const columns=`(b.metadata_json->>'block_id') AS block_id,(b.metadata_json->>'kind') AS kind,(b.metadata_json->>'format') AS format,${BLOCK_TEXT} AS payload,(b.metadata_json->>'asset_hash') AS asset_hash,(b.metadata_json->>'mime_type') AS mime_type,(b.metadata_json->>'member_ids') AS member_ids,(b.metadata_json->>'locator') AS locator`;
    const coding=await this.codingLayout(material.id,material.revision);
    const rows=await this.store.db.all<BlockRow&{idx:number}>(`SELECT ${columns},(b.metadata_json->>'idx')::int idx
      FROM material_state b ${BLOCK_TEXT_JOIN}
      WHERE ${coding?`b.kind='material_block_version' AND b.item_id=$1
        AND (b.metadata_json->>'idx')::int BETWEEN $2 AND $3
        AND (b.metadata_json->>'from_sequence')::int<=$4
        AND ((b.metadata_json->>'until_sequence') IS NULL OR (b.metadata_json->>'until_sequence')::int>$4)`
        :`b.id=ANY($1::text[]) AND b.kind='material_block'`} ORDER BY idx`,
      coding?[material.id,index,index+length-1,material.sequence]:
        [Array.from({length},(_,i)=>materialBlockId(material.id,material.revision,index+i))]);
    if(rows.length!==length||rows.some((row,i)=>row.idx!==index+i))throw new StoreError('Material block is unavailable',404);
    const blocks=await asyncMap(rows,async row=>{
      const memberIds=JSON.parse(row.member_ids) as string[];
      const attributionContext=await this.rangeContext(material,memberIds);
      return {attributionContext,id:row.block_id,kind:row.kind,text:row.payload,...(row.format?{format:row.format}:{}),memberIds,
        ...(row.locator?{locator:JSON.parse(row.locator)}:{}),...(row.asset_hash?{asset:{hash:row.asset_hash,mimeType:row.mime_type!}}:{})};
    });
    await this.assertDelivery(material);
    return {material,blocks};
  }

  /** Compare the original members of the admitted search cards in one batch.
   * A mixed segment or a frame with an image carries independent evidence. */
  async mirroredDesktopRefs(materials:readonly MaterialRecord[],browserIds:readonly string[],scope:Range){
    const hidden=new Set<string>();
    if(!browserIds.length)return hidden;
    const owners=new Map(materials.filter(m=>m.memberCount===1&&
      (m.kind==='mote.screen-segment'||m.kind==='mote.capture-event')).map(m=>[materialRevOwnerId(m.id,m.revision),m.ref]));
    if(!owners.size)return hidden;
    const p=new PgParams(),preferred=preferBrowserReading(scope,p,{candidates:browserIds});
    const rows=await this.store.db.all<{owner_id:string}>(`SELECT m.owner_id
      FROM evidence_links m JOIN items i ON i.id=substr(m.target_id,9)
      WHERE m.owner_type='${MATERIAL_REV_OWNER}' AND m.owner_id=ANY(${p.bind([...owners.keys()])}::text[])
        AND m.target_type='capture' AND i.asset_hash IS NULL AND NOT ${preferred}`,p.values);
    for(const row of rows)hidden.add(owners.get(row.owner_id)!);
    return hidden;
  }

  async members(ref:string,args:{offset?:number;limit?:number}={}):Promise<MaterialMemberPage> {
    const material=await this.get(ref);if(!material)throw new StoreError('Material not found',404);
    const offset=args.offset??0,limit=args.limit??100;
    const items=(await this.memberPages([material],offset,limit)).get(material.ref)!;
    await this.assertMetadataDelivery(material);
    return {items,nextOffset:offset+items.length<material.memberCount?offset+items.length:null,total:material.memberCount};
  }
  /** A bounded member page per immutable revision. The caller still checks
   * every file, attachment and authored-original binding before disclosure. */
  async memberPages(materials:readonly MaterialRecord[],offset=0,limit=200){
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>200)throw new StoreError('Invalid member range');
    const pages=new Map(materials.map(m=>[m.ref,[] as MaterialMember[]]));
    if(!pages.size)return pages;
    const owners=new Map(materials.map(m=>[materialRevOwnerId(m.id,m.revision),m.ref]));
    const rows=await this.store.db.all<{owner_id:string;id:string;kind:MaterialMember['kind'];ref:string;source_revision:string|null;locator:string|null}>(`
      SELECT w.owner_id,page.* FROM unnest($1::text[]) w(owner_id) CROSS JOIN LATERAL (
        SELECT metadata_json->>'id' AS id,target_type AS kind,target_id AS ref,metadata_json->>'source_revision' AS source_revision,
          metadata_json->>'locator' AS locator,(metadata_json->>'idx')::int idx FROM evidence_links
        WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=w.owner_id AND (metadata_json->>'idx')::int>=$2
        ORDER BY idx LIMIT $3
      ) page ORDER BY w.owner_id,page.idx`,[[...owners.keys()],offset,limit]);
    for(const row of rows)pages.get(owners.get(row.owner_id)!)!.push({id:row.id,kind:row.kind,ref:row.ref,
      ...(row.source_revision?{revision:row.source_revision}:{}),...(row.locator?{locator:JSON.parse(row.locator)}:{})});
    return pages;
  }

  async retire(id:string,options:{expectedRevision:string}):Promise<{id:string;revision:string;retired:true}> {
    parseId(id);parseRevision(options.expectedRevision);
    const db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['material:'+id]);
      const head=await this.head(id,true);if(!head)throw new StoreError('Material not found',404);
      if(head.retired){return {id,revision:head.revision,retired:true};}
      if(head.revision!==options.expectedRevision)throw new StoreError('Material revision changed; refresh and retry',409);
      await this.setSearchable(id,false);
      // Generic retirement keeps its prior clearing contract. An organizer may
      // run after an ordinary original deletion already retired these exact
      // anchors; it must not relabel that proven ordinary mutation as privacy.
      const erase=await asyncFilter((await this.store.db.all("SELECT content_text AS id FROM material_state WHERE kind='material_evidence' AND item_id=$1",[id])).map(row=>String(row.id)),async anchor=>!await retiredConversationRoot(this.store,anchor));
      if(erase.length)await this.store.invalidateConversationAnswers(erase,true);
      for(const anchor of await this.evidenceIds(id))await this.store.invalidateMemoryEvidence(anchor);
      const now=new Date().toISOString(),revision=hash(JSON.stringify(['retire',id,head.revision])),sequence=head.sequence+1;
      await db.run("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_revision',$3,'',$4,true,$5,$6)",[materialRevisionId(id,revision),id,revision,JSON.stringify({sequence,manifest:{id,kind:head.kind,retired:true},text_length:0,block_count:0,member_count:0,asset_count:0,draft_hash:null}),now,now]);
      await db.run("UPDATE material_state SET revision=$1,current=false,metadata_json=metadata_json || jsonb_build_object('sequence',$2::int),updated_at=$3 WHERE id=$4 AND kind='material_head'",[revision,sequence,now,materialHeadId(id)]);
      await onMaterialHeadUpdated(db,id,head.source_id,sequence,revision,1,head.min_visible_sequence);
      return {id,revision,retired:true};
    });
  }
  /** Explicit privacy erasure removes all revisions, payloads unique to them and asset refs. */
  async forget(id:string):Promise<boolean> {
    parseId(id);
    const db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['material:'+id]);
      await this.head(id,true);
      await forgetRetiredConversationRoots(this.store,{materialId:id});
      await this.store.revokeReleasedMemory({materialId:id});
      await this.setSearchable(id,false);
      for(const anchor of await db.all("SELECT content_text AS id FROM material_state WHERE kind='material_evidence' AND item_id=$1",[id]))await this.store.invalidateMemoryEvidence(String(anchor.id),true);
      const anchors=await tx.all<{id:string}>("SELECT content_text AS id FROM material_state WHERE kind='material_evidence' AND item_id=$1",[id]);
      const deleted=await forgetMaterialRows(this.store.db,tx,id);
      await retireMemoryProducts(this.store.db,anchors.map(row=>row.id),true);
      if(deleted)await this.invalidation.onItemsForgotten({materialIds:[id]});
      return deleted;
    });
  }
}
