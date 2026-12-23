import {forgetRetiredConversationRoots,retiredConversationRoot} from './conversation-retention.js';
import type {StatementSync} from 'node:sqlite';
import {MaterialCatalog} from './material-catalog.js';
import {isQueryOnly,installSchemaPlan} from './schema-installation.js';
import {materialSchemaInstallation,deleteMaterialsRows,materialBlockId,materialBlockVersionId,materialEvidenceId,materialHeadId,materialPayloadId,materialRevOwnerId,materialRevisionId,MATERIAL_ANCHOR_OWNER,MATERIAL_ANCHOR_ROLE,MATERIAL_REV_OWNER} from './unified-storage.js';
import {CODING_DIALOGUE_SCHEMA_VERSION,attributionContextMetadata,documentSchema,attributionContextSchema,ownerRelationSchema,sourceContextPins,sourceOwnerAccountSchema,unknownAttributionContext,type AttributionContext,type OwnerRelation,type CaptureRecord,type SourceContextEntry} from '@mote/shared';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {installEvidenceDependencies} from './evidence-dependencies.js';
import {materialDependencyStatus,materialRequirementsSchema,type MaterialInputPin} from './material-readiness.js';
import {materialIndexRuntime,type MaterialIndexRuntime,type MaterialIndexStatus} from './material-index.js';
import type {ExecutionEngine} from './execution-engine.js';
import {ContextAnnotationStore} from './context-annotations.js';
import {InvalidationCoordinator} from './invalidation-coordinator.js';
import {IDEAS_BASE_REVISION,LIBRARY_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {SourceContextStore} from './source-context.js';
import {captureContextMembers,isCaptureContextSourceId} from './capture-context.js';
import type {LibraryMaterialType} from '@mote/shared';
import {materialTypePredicate} from './material-type-filter.js';
import {finishMaterialsDeletion,onMaterialHeadUpdated,onMaterialsDeleted} from './retirement-hooks.js';
import {reconcileRetiredTaskRecords} from './task-evidence.js';
import {materialDerivationSchema,type MaterialDerivation} from './material-derivation.js';
import {codingMessages,codingSessionRef,codingSessionRelationsSchema,type CodingSessionRelation} from './coding-session-context.js';

export type MaterialBrowsePreview={excerpt?:string;sourceExcerpt?:string;captureId?:string};
export type MaterialBrowseFileBlock=Pick<MaterialStoredBlock,'id'|'kind'|'format'|'text'|'memberIds'|'locator'|'asset'>;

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

type HeadRow={id:string;source_id:string;external_id:string;kind:string;revision:string;sequence:number;retired:number;min_visible_sequence:number;created_at:string;updated_at:string};
type RevisionRow={manifest:string;revision:string;sequence:number;version_created_at:string;text_length:number;block_count:number;member_count:number;asset_count:number;draft_hash:string|null};
type EvidenceContextInput={anchor_id:string;evidence_id:string;chunk_capture_id:string|null;declaration_seed:number};
type EvidenceContexts={materials:Map<string,AttributionContext|undefined>;originals:Map<string,AttributionContext>;anchors:Map<string,string>;inputs:Map<string,EvidenceContextInput[]>;chunks:Map<string,string>};
type EvidenceAnchorRow={id:string;material_id:string;revision:string;block_id:string};
type EvidenceBlockRow={id:string;text:string;locator:string|null;evidence_context:string|null};
type CurrentEvidenceRow={id:string;source_id:string;sequence:number;min_visible_sequence:number;retired:number;revision:string;evidence_revision:string;coding_active:number;snapshot_active:number;invalidated:number};
const HEAD_COLS="h.item_id AS id,h.content_text AS source_id,json_extract(h.metadata_json,'$.external_id') AS external_id,json_extract(h.metadata_json,'$.kind') AS kind,h.revision,CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER) AS sequence,CASE WHEN h.current=0 THEN 1 ELSE 0 END AS retired,CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER) AS min_visible_sequence,h.created_at,h.updated_at";
const REV_COLS="r.revision,CAST(json_extract(r.metadata_json,'$.sequence') AS INTEGER) AS sequence,json_extract(r.metadata_json,'$.manifest') AS manifest,r.created_at AS version_created_at,CAST(json_extract(r.metadata_json,'$.text_length') AS INTEGER) AS text_length,CAST(json_extract(r.metadata_json,'$.block_count') AS INTEGER) AS block_count,CAST(json_extract(r.metadata_json,'$.member_count') AS INTEGER) AS member_count,CAST(json_extract(r.metadata_json,'$.asset_count') AS INTEGER) AS asset_count,NULLIF(r.content_text,'') AS draft_hash";
const BLOCK_TEXT_JOIN="LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id') LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'";
const BLOCK_TEXT="COALESCE(sc.text,p.content_text,'')";
const BV_ACTIVE="CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER)<=? AND (json_extract(b.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER)>?)";
const currentEvidenceColumns=`SELECT e.content_text AS id,h.content_text AS source_id,CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER) AS sequence,CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER) AS min_visible_sequence,CASE WHEN h.current=0 THEN 1 ELSE 0 END AS retired,h.revision,e.revision evidence_revision,CASE WHEN e.current=0 THEN 1 ELSE 0 END AS invalidated,
    EXISTS(SELECT 1 FROM material_state b WHERE b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision AND json_extract(b.metadata_json,'$.anchor_id')=+e.content_text) snapshot_active,
    EXISTS(SELECT 1 FROM material_state b WHERE b.kind='material_block_version' AND json_extract(b.metadata_json,'$.anchor_id')=+e.content_text AND b.item_id=h.item_id AND CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER)<=CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)
      AND (json_extract(b.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER)>CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER))) coding_active`;
const currentEvidenceSelection=`${currentEvidenceColumns}
    FROM material_state e JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'`;
const currentEvidenceAllowed=(row:CurrentEvidenceRow|undefined)=>Boolean(row&&!row.retired&&!row.invalidated&&row.sequence>=row.min_visible_sequence&&(row.snapshot_active||row.coding_active));

/** Load immutable original coordinates by the requested anchor IDs. */
export function prepareMaterialEvidenceUriLookup(db:Store['db']){
  // A head-first join can scan all retained evidence for a single requested ID.
  const anchors=db.prepare(`SELECT e.content_text AS id,e.item_id AS material_id,e.revision,json_extract(e.metadata_json,'$.block_id') AS block_id FROM json_each(?) wanted
    CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
    CROSS JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' WHERE h.current=1`);
  return (ids:readonly string[]):ReadonlyMap<string,string>=>{
    const rows=anchors.all(JSON.stringify([...new Set(ids)])) as {id:string;material_id:string;revision:string;block_id:string}[];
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
  // Only compiled handles are retained; every call below executes against the current transaction.
  private headStatement?:StatementSync;
  private versionStatement?:StatementSync;
  private currentEvidenceStatement?:StatementSync;
  private rebuildStatement?:StatementSync;
  private indexStatusStatement?:StatementSync;
  private contextAnchorStatement?:StatementSync;
  private contextDependenciesStatement?:StatementSync;
  private contextChunkStatement?:StatementSync;
  private contextMembersStatement?:StatementSync;
  private evidenceAnchorsStatement?:StatementSync;
  private snapshotEvidenceStatement?:StatementSync;
  private codingEvidenceStatement?:StatementSync;
  private snapshotEvidenceMetaStatement?:StatementSync;
  private codingEvidenceMetaStatement?:StatementSync;
  index?:MaterialIndexRuntime;
  readonly invalidation:InvalidationCoordinator;
  /** Trusted host event journal hook. It runs inside the publication
   * transaction and must never perform network I/O. */
  onPublished?:(event:MaterialPublicationEvent)=>void;
  private pendingDerivation?:{id:string;value:MaterialDerivation};
  private derivedRead?:(material:MaterialRecord,derivation:MaterialDerivation)=>boolean;
  readonly catalog=new MaterialCatalog(this);
  readonly annotations:ContextAnnotationStore;
  private readonly sourceContexts:SourceContextStore;
  constructor(readonly store:Store,invalidation?:InvalidationCoordinator){
    this.invalidation=invalidation??new InvalidationCoordinator(store.db);
    this.annotations=new ContextAnnotationStore(store);
    this.sourceContexts=new SourceContextStore(store,this.annotations);
    if(isQueryOnly(store.db))return;
    installSchemaPlan(store.db,[materialSchemaInstallation]);
    installEvidenceDependencies(store);
  }

  /** Host-only binding. The ordinary publication service accepts only the
   * public draft schema and cannot manufacture this private manifest field. */
  bindDerivedPublisher(sourceId:string,authorize:()=>void){
    return (raw:MaterialDraft,disclosure:MaterialDerivation)=>{
      authorize();if(!this.store.db.isTransaction||raw.origin.sourceId!==sourceId||this.pendingDerivation)throw new StoreError('Invalid derived Material publication scope',403);
      const value=materialDerivationSchema.parse(disclosure),prior=this.pendingDerivation;
      this.pendingDerivation={id:raw.id,value};
      try{const result=this.publish(raw,{expectedRevision:this.revisionForWrite(raw.id)});authorize();this.setSearchable(result.id,true);authorize();return result;}
      finally{this.pendingDerivation=prior;}
    };
  }
  /** A fixed trusted read consumer is installed by the existing Evidence owner,
   * not by a package, model, query argument or serialized declaration. */
  bindDerivedReadPolicy(read:(material:MaterialRecord,derivation:MaterialDerivation)=>boolean){
    if(this.derivedRead)throw new StoreError('Derived Material read policy is already bound',409);this.derivedRead=read;
    return ()=>{if(this.derivedRead===read)this.derivedRead=undefined;};
  }
  derivation(ref:string):MaterialDerivation|undefined {
    const {id,revision}=parseMaterialRef(ref),head=this.head(id),row=head&&this.version(id,revision??head.revision);
    const raw=row&&JSON.parse(row.manifest).derivation;
    return raw===undefined?undefined:materialDerivationSchema.parse(raw);
  }
  isHostDerived(sourceId:string,externalId:string){
    const ref=materialId(sourceId,externalId);return Boolean(this.derivation(ref));
  }
  private derivedAllowed(material:MaterialRecord){
    const cached=this.readScope?.derivedAllowed.get(material.ref);
    if(cached!==undefined)return cached;
    const derivation=this.derivation(material.ref);
    const allowed=!derivation||Boolean(this.derivedRead?.(material,derivation));
    this.readScope?.derivedAllowed.set(material.ref,allowed);
    return allowed;
  }
  private assertDerivedRead(material:MaterialRecord){if(!this.derivedAllowed(material))throw new StoreError('Derived Material context is no longer available',409);}

  /** The current `context_annotations` row and source record own attribution. */
  private resolveContext(id:string,sourceId:string,correction?:AttributionContext['correction']):AttributionContext {
    const row=this.store.db.prepare("SELECT config_json AS json FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(sourceId);
    const source=row?JSON.parse(String(row.json)):undefined;
    const sourceAnnotation=this.annotations.get('source',sourceId);
    const sourceOwnerRel=sourceAnnotation?.ownerRelation!==undefined&&sourceAnnotation.ownerRelation!==null
      ?sourceAnnotation.ownerRelation
      :(source?.ownerRelation!==undefined?ownerRelationSchema.parse(source.ownerRelation):null);
    const declaration=(source&&(source.ownerRelation!==undefined||source.ownerRelationVersion))||sourceAnnotation?.ownerRelation!=null
      ?{sourceId,version:Math.max(Number(source?.ownerRelationVersion??0),sourceAnnotation?.revision??0,1),ownerRelation:sourceOwnerRel}
      :undefined;
    const ownerAccount=source?.ownerAccount!==undefined?sourceOwnerAccountSchema.parse(source.ownerAccount):undefined;
    const itemAnnotation=id?this.annotations.get('item',id):undefined;
    const effectiveCorrection=correction
      ??(itemAnnotation?.ownerRelation!=null?{version:itemAnnotation.revision,ownerRelation:itemAnnotation.ownerRelation}:undefined);
    const sourceContext=source?this.sourceContexts.identity(sourceId):undefined;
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
  private withContext<T extends MaterialDraft|MaterialAppendDraft>(draft:T):T {
    const allCaptureIds=draft.members.filter(member=>member.kind==='capture'&&member.ref.startsWith('capture:')).map(member=>member.ref.slice('capture:'.length));
    const attributionContext=this.withAnnotations(this.resolveContext(draft.id,draft.origin.sourceId),draft.id,allCaptureIds,false,true);
    return {...draft,attributionContext,blocks:draft.blocks.map(block=>block.kind==='text'&&block.evidenceContext?{...block,
      evidenceContext:{...block.evidenceContext,attributionContext:this.withAnnotations(attributionContext,draft.id,draft.members.filter(member=>member.kind==='capture'&&block.memberIds.includes(member.id)).map(member=>member.ref.slice('capture:'.length)),false,true)}}:block)};
  }
  /** Host-owned projection for originals as well as formal evidence. */
  contextForEvidence(record:CaptureRecord):AttributionContext {
    return this.contextForEvidenceWithin(record);
  }
  /** Reuse current Material attribution only within one synchronous batch.
   * Each original keeps its own import lineage; the next read starts fresh. */
  contextsForEvidence(records:readonly CaptureRecord[]):AttributionContext[] {
    if(records.length<2)return records.map(record=>this.contextForEvidenceWithin(record));
    const ids=[...new Set(records.map(record=>record.id))];
    const db=this.store.db;
    const anchors=new Map(db.prepare("SELECT e.content_text AS id,e.item_id AS material_id FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'")
      .all(JSON.stringify(ids)).map(row=>[String(row.id),String(row.material_id)]));
    const inputs=new Map<string,EvidenceContextInput[]>();
    if(anchors.size){
      const rows=(this.contextDependenciesStatement??=db.prepare(`SELECT d.owner_id AS anchor_id,d.target_id AS evidence_id,f.item_id AS chunk_capture_id,
        EXISTS(SELECT 1 FROM items c WHERE c.id=d.target_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL) OR
        EXISTS(SELECT 1 FROM evidence_links l WHERE l.owner_type='file' AND l.target_type='item' AND l.target_id=d.target_id AND l.role='file_evidence') declaration_seed
        FROM json_each(?) wanted CROSS JOIN evidence_links d ON d.owner_type='${MATERIAL_ANCHOR_OWNER}' AND d.owner_id=wanted.value AND d.target_type='item' AND d.role='${MATERIAL_ANCHOR_ROLE}'
        LEFT JOIN item_chunks f ON f.id=d.target_id`)).all(JSON.stringify([...anchors.keys()])) as EvidenceContextInput[];
      for(const row of rows){
        const prior=inputs.get(row.anchor_id);
        if(prior)prior.push(row);else inputs.set(row.anchor_id,[row]);
      }
    }
    const unresolved=ids.filter(id=>!anchors.has(id));
    const chunks=new Map(this.contextChunkParents(unresolved).map(row=>[row.id,row.capture_id]));
    const contexts:EvidenceContexts={materials:new Map(),originals:new Map(),anchors,inputs,chunks};
    return records.map(record=>this.contextForEvidenceWithin(record,contexts));
  }
  private contextChunkParents(ids:readonly string[]):{id:string;capture_id:string}[] {
    if(!ids.length)return [];
    return (this.contextChunkStatement??=this.store.db.prepare('SELECT id,item_id AS capture_id FROM item_chunks WHERE id IN (SELECT value FROM json_each(?))'))
      .all(JSON.stringify(ids)) as {id:string;capture_id:string}[];
  }
  private contextForEvidenceWithin(record:CaptureRecord,contexts?:EvidenceContexts):AttributionContext {
    const id=contexts?contexts.anchors.get(record.id):(this.contextAnchorStatement??=this.store.db.prepare("SELECT item_id AS material_id FROM material_state WHERE id=? AND kind='material_evidence'")).get(materialEvidenceId(record.id))?.material_id as string|undefined;
    if(id!==undefined){
      if(contexts&&!contexts.materials.has(id))contexts.materials.set(id,this.get(id)?.attributionContext);
      const context=(contexts?contexts.materials.get(id):this.get(id)?.attributionContext)??unknownAttributionContext();
      if(!contexts){const inputs=this.store.db.prepare(`SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='${MATERIAL_ANCHOR_OWNER}' AND owner_id=? AND target_type='item' AND role='${MATERIAL_ANCHOR_ROLE}'`).all(record.id).map(row=>String(row.evidence_id));return this.withAnnotations(context,id,inputs,true,false);}
      const inputs=contexts.inputs.get(record.id)??[];
      // Sibling transcript anchors have different chunk IDs but the same exact
      // original declarations. Resolve those once in this synchronous read.
      // Keep declaration/link seeds separate from the chunk parents used by
      // capture-channel context; an unusual explicit link still gets its own key.
      const key=JSON.stringify([id,[...new Set(inputs.filter(row=>row.declaration_seed).map(row=>row.evidence_id))].sort(),[...new Set(inputs.flatMap(row=>row.chunk_capture_id?[row.chunk_capture_id]:[]))].sort()]);
      const cached=contexts.originals.get(key);if(cached)return cached;
      const scoped=this.withAnnotations(context,id,inputs.map(row=>row.evidence_id),true,false);
      contexts.originals.set(key,scoped);return scoped;
    }
    const capture=contexts?contexts.chunks.get(record.id):this.contextChunkParents([record.id])[0]?.capture_id;
    const captureId=capture??record.id;
    // Raw transcript chunks also share one exact original. Their lineage is
    // used by disclosure/assistant guards alongside formal anchors; resolving
    // the same parent's declarations per chunk makes those guards quadratic.
    const key=JSON.stringify(['original',captureId,record.provenance?.sourceId??null]),cached=contexts?.originals.get(key);
    if(cached)return cached;
    const remember=(value:AttributionContext)=>{contexts?.originals.set(key,value);return value;};
    // Keep the selected ancestor set outside the member join. Without CROSS
    // JOIN, SQLite may use only the kind prefix and scan every capture member
    // for each image fingerprint, delaying worker probes during bulk imports.
    const parents=this.store.db.prepare(`WITH RECURSIVE originals(id) AS (SELECT ? UNION SELECT l.owner_id FROM evidence_links l JOIN originals o ON l.owner_type='file' AND l.target_type='item' AND l.target_id=o.id AND l.role='file_evidence')
      SELECT DISTINCT h.item_id AS id,h.revision,json_extract(r.metadata_json,'$.manifest') AS manifest FROM originals o
      CROSS JOIN evidence_links m ON m.owner_type='${MATERIAL_REV_OWNER}' AND m.target_type='capture' AND m.target_id='capture:'||o.id
      JOIN material_state h ON h.id='mh:'||json_extract(m.metadata_json,'$.material_id') AND h.kind='material_head' AND h.revision=json_extract(m.metadata_json,'$.revision')
      JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
      WHERE h.current=1 AND CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)>=CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER) ORDER BY h.item_id`).iterate(captureId);
    let first:AttributionContext|undefined,firstJson:string|undefined,conflict=false,total=0;
    const digest=createHash('sha256'),items:NonNullable<AttributionContext['materialDeclarations']>['items']=[];
    const sourceContexts=new Map<string,SourceContextEntry>();
    for(const parent of parents){
      const parentId=String(parent.id);
      const context=this.withAnnotations(this.openContext(parentId,attributionContextSchema.parse(JSON.parse(String(parent.manifest)).attributionContext??unknownAttributionContext())),parentId,[captureId],true,false);
      for(const pin of sourceContextPins(context))sourceContexts.set(JSON.stringify([pin.sourceId,pin.version,pin.fingerprint]),pin);
      const contextJson=JSON.stringify(canonicalContext(context));
      if(firstJson===undefined){first=context;firstJson=contextJson;}else if(firstJson!==contextJson)conflict=true;
      total++;digest.update(JSON.stringify([parent.id,parent.revision,contextJson])+'\n');
      if(items.length<32)items.push({materialId:parentId,revision:String(parent.revision),ownerRelation:context.ownerRelation});
    }
    if(first)return remember(conflict?this.withAnnotations({...unknownAttributionContext(),materialDeclarations:{items,total,digest:digest.digest('hex')},...(sourceContexts.size?{sourceContexts:[...sourceContexts.values()]}:{})},undefined,[captureId],true,false):first);
    const imageSource=this.store.db.prepare("SELECT revision AS source_id FROM pipeline_work_queue WHERE id=? AND kind='image_input'").get(`img_in:${captureId}`);
    const sourceId=record.provenance?.sourceId??(imageSource?String(imageSource.source_id):undefined);
    return remember(this.withAnnotations(sourceId?this.resolveContext('',sourceId):unknownAttributionContext(),undefined,[captureId],true,true));
  }
  private hydrateSourceContexts(pins:readonly SourceContextEntry[],members:Map<string,string[]>,open:boolean):SourceContextEntry[]{
    return pins.map(pin=>{
      const base:SourceContextEntry={sourceId:pin.sourceId,version:pin.version,fingerprint:pin.fingerprint};
      if(!open)return base;
      const snapshot=this.sourceContexts.getAtVersion(pin.sourceId,pin.version,pin.fingerprint);
      const captureIds=isCaptureContextSourceId(pin.sourceId)?members.get(pin.sourceId):undefined;
      return {
        ...base,
        ...(snapshot&&snapshot.description.length?{description:snapshot.description}:{}),
        ...(captureIds?.length?{captureIds}:{}),
      };
    });
  }
  private withAnnotations(context:AttributionContext,targetMaterialId:string|undefined,captureIds:string[],open=false,liveCaptureChannels=true):AttributionContext {
    const {sourceContexts:_sc,itemAnnotations:_ia,...base}=context;
    const existingPins=sourceContextPins(context);
    // A pinned read only consults channel membership for existing channel pins.
    const channelMembers=liveCaptureChannels||existingPins.some(pin=>isCaptureContextSourceId(pin.sourceId))
      ?captureContextMembers(this.store,captureIds):new Map<string,string[]>();
    const pins=liveCaptureChannels
      ?[...existingPins.filter(pin=>!isCaptureContextSourceId(pin.sourceId)),...[...channelMembers.keys()].sort().flatMap(id=>{const pin=this.sourceContexts.identity(id);return pin?[pin]:[];})]
      :[...existingPins.filter(pin=>!isCaptureContextSourceId(pin.sourceId)||channelMembers.has(pin.sourceId))];
    const sourceContexts=this.hydrateSourceContexts(pins,channelMembers,open);
    const itemAnnotations=this.annotations.itemEntriesWithLineage(targetMaterialId||undefined,captureIds,open);
    return {
      ...base,
      ...(sourceContexts.length?{sourceContexts}:{}),
      ...(itemAnnotations.length?{itemAnnotations}:{}),
    };
  }
  private rangeContext(material:MaterialRecord,memberIds:string[]):AttributionContext {
    const context=contextMetadata(material.attributionContext??unknownAttributionContext());
    if(!context.itemAnnotations?.length&&!context.sourceContexts?.some(pin=>isCaptureContextSourceId(pin.sourceId)))return context;
    const captureIds=this.store.db.prepare(`SELECT target_id AS ref FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=? AND target_type='capture'
      AND json_extract(metadata_json,'$.id') IN (SELECT value FROM json_each(?))`).all(materialRevOwnerId(material.id,material.revision),JSON.stringify(memberIds)).map(row=>String(row.ref).slice('capture:'.length));
    return this.withAnnotations(context,material.id,captureIds,false,false);
  }
  private contextDraft(material:MaterialRecord):MaterialDraft {
    const {ref:_,revision:__,sequence:___,createdAt:____,updatedAt:_____,blockCount:______,memberCount:_______,textLength:________,assetCount:_________,indexing:__________,...manifest}=material;
    const members=this.store.db.prepare(`SELECT json_extract(metadata_json,'$.id') AS id,target_type AS kind,target_id AS ref,json_extract(metadata_json,'$.source_revision') AS source_revision,json_extract(metadata_json,'$.locator') AS locator FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=? ORDER BY CAST(json_extract(metadata_json,'$.idx') AS INTEGER)`).all(materialRevOwnerId(material.id,material.revision)).map(row=>({id:String(row.id),kind:String(row.kind),ref:String(row.ref),...(row.source_revision?{revision:String(row.source_revision)}:{}),...(row.locator?{locator:JSON.parse(String(row.locator))}:{})}));
    const coding=this.codingLayout(material.id,material.revision);
    const rows=this.store.db.prepare(`SELECT json_extract(b.metadata_json,'$.block_id') AS block_id,json_extract(b.metadata_json,'$.member_ids') AS member_ids,json_extract(b.metadata_json,'$.locator') AS locator,json_extract(b.metadata_json,'$.kind') AS kind,json_extract(b.metadata_json,'$.format') AS format,json_extract(b.metadata_json,'$.anchor_id') AS anchor_id,json_extract(b.metadata_json,'$.asset_hash') AS asset_hash,json_extract(b.metadata_json,'$.mime_type') AS mime_type,${BLOCK_TEXT} AS text,c.metadata_json evidence_context FROM material_state b ${BLOCK_TEXT_JOIN} LEFT JOIN material_state c ON c.id='mat_ec:'||json_extract(b.metadata_json,'$.anchor_id') AND c.kind='material_evidence_ctx' WHERE b.kind='${coding?'material_block_version':'material_block'}' AND b.item_id=? AND ${coding?BV_ACTIVE:'b.revision=?'} ORDER BY CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)`).all(material.id,...(coding?[material.sequence,material.sequence]:[material.revision]));
    const blocks=rows.map(row=>({id:String(row.block_id),memberIds:JSON.parse(String(row.member_ids)),...(row.locator?{locator:JSON.parse(String(row.locator))}:{}),
      ...(row.kind==='text'?{kind:'text' as const,format:String(row.format),text:String(row.text),...(row.evidence_context?{evidenceContext:JSON.parse(String(row.evidence_context))}:{}),
        evidenceIds:this.store.db.prepare(`SELECT d.target_id AS evidence_id FROM evidence_links d JOIN item_chunks c ON c.id=d.target_id WHERE d.owner_type='${MATERIAL_ANCHOR_OWNER}' AND d.owner_id=? AND d.target_type='item' AND d.role='${MATERIAL_ANCHOR_ROLE}'`).all(row.anchor_id).map(d=>String(d.evidence_id))}:
        {kind:'asset' as const,hash:String(row.asset_hash),mimeType:String(row.mime_type)})}));
    const retiredProducts=new Set(this.store.db.prepare("SELECT id FROM item_outputs WHERE kind='image_product' AND current=0 AND json_extract(metadata_json,'$.kind')!='ocr' AND id IN (SELECT value FROM json_each(?))").all(JSON.stringify(manifest.artifacts?.flatMap(artifact=>artifact.revision?[artifact.revision]:[])??[])).map(row=>String(row.id)));
    const retiredArtifacts=manifest.artifacts?.filter(artifact=>artifact.revision&&retiredProducts.has(artifact.revision))??[];
    const removedBlocks=new Set(retiredArtifacts.flatMap(artifact=>artifact.blockIds??[]));
    const artifacts=manifest.artifacts?.map(artifact=>retiredArtifacts.includes(artifact)?{key:artifact.key,state:'unavailable' as const,reason:'attribution_context_changed',blockIds:[]}:artifact);
    const codingRelations=coding?this.codingRelations(material.id,material.revision):undefined;
    return {...manifest,...(artifacts?{artifacts}:{}),...(codingRelations?{codingRelations}:{}),blocks:blocks.filter(block=>!removedBlocks.has(block.id)),members};
  }
  /** Republishes only immutable stored content; never runs a processor or grants paid work. */
  private republishContext(material:MaterialRecord,cause:'attribution'|'derived'='attribution'){
    if(cause==='attribution'){
      const captures=this.store.db.prepare(`SELECT target_id AS ref FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=? AND target_type='capture'`).all(materialRevOwnerId(material.id,material.revision)).map(member=>String(member.ref).slice('capture:'.length));
      this.invalidateCaptureSemantics(captures);
    }
    this.invalidation.onItemUpdated({materialId:material.id,cause,sourceId:material.origin.sourceId,revision:material.revision});
    const rawSnapshot=this.store.db.prepare("SELECT metadata_json FROM material_state WHERE id=? AND kind='material_coding_snapshot'").get(`mat_cs:${material.id}:${material.revision}`) as {metadata_json:string}|undefined;
    const snapshot=rawSnapshot?JSON.parse(rawSnapshot.metadata_json) as {archive_checkpoint:string|null;append_epoch:number|null;head_count:number|null}:undefined;
    const invalidatedBlocks=new Set(this.store.db.prepare("SELECT json_extract(e.metadata_json,'$.block_id') AS block_id FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence' WHERE e.current=0").all(JSON.stringify([...new Set(this.evidenceIds(material.ref))])).map(row=>String(row.block_id)));
    const result=this.publish(this.contextDraft(material),{expectedRevision:material.revision,...(snapshot?.archive_checkpoint!=null&&snapshot.append_epoch!=null&&snapshot.head_count!=null?{codingSnapshot:{checkpoint:String(snapshot.archive_checkpoint),appendEpoch:Number(snapshot.append_epoch),headCount:Number(snapshot.head_count)}}:{})});
    if(result.changed){
      if(invalidatedBlocks.size)for(const anchor of this.evidenceIds(result.ref)){const row=this.store.db.prepare("SELECT json_extract(metadata_json,'$.block_id') AS block_id FROM material_state WHERE id=? AND kind='material_evidence'").get(materialEvidenceId(anchor));if(row&&invalidatedBlocks.has(String(row.block_id)))this.store.invalidateMemoryEvidence(anchor);}
      this.store.db.prepare("UPDATE material_state SET metadata_json=json_set(metadata_json,'$.min_visible_sequence',?) WHERE id=? AND kind='material_head'").run(result.sequence,materialHeadId(material.id));
      onMaterialHeadUpdated(this.store.db,material.id,material.origin.sourceId,result.sequence,result.revision,0,result.sequence);
      bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);}
    if(cause==='attribution')this.refreshRetiredImageMaterials(material.id);
    return {...this.get(result.ref)!,changed:result.changed};
  }
  /** Shared originals can embed one interpretation in several Materials. Retiring
   * that product withdraws every such view without changing their owner declarations. */
  private refreshRetiredImageMaterials(changedId:string){
    const retiredProducts=(this.store.db.prepare(`SELECT DISTINCT p.id FROM material_state changed
      JOIN evidence_links m ON m.owner_type='${MATERIAL_REV_OWNER}' AND m.owner_id=changed.item_id||'@'||changed.revision AND m.target_type='capture' AND m.target_id LIKE 'capture:%'
      JOIN item_outputs p ON p.item_id=substr(m.target_id,9) AND p.kind='image_product' AND p.current=0
      WHERE changed.id=? AND changed.kind='material_head' AND json_extract(p.metadata_json,'$.kind')!='ocr'`).all(materialHeadId(changedId)) as {id:string}[]).map(r=>r.id);
    if(!retiredProducts.length)return;
    const ids=this.store.db.prepare(`SELECT DISTINCT h.item_id AS id FROM material_state h
      JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision'
      JOIN json_each(r.metadata_json,'$.manifest.artifacts') artifact
      WHERE h.kind='material_head' AND h.current=1 AND h.item_id!=? AND json_extract(artifact.value,'$.revision') IN (SELECT value FROM json_each(?))`).all(changedId,JSON.stringify(retiredProducts));
    for(const row of ids){const material=this.get(String(row.id));if(material)this.republishContext(material,'derived');}
  }
  correctContext(id:string,expectedRevision:string,ownerRelation:OwnerRelation|null):MaterialRecord {
    ownerRelation=ownerRelationSchema.nullable().parse(ownerRelation);
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const material=this.get(id);if(!material)throw new StoreError('Material not found',404);
      if(material.revision!==expectedRevision)throw new StoreError('Material revision changed; refresh and retry',409);
      const saved=this.annotations.set('item',id,{ownerRelation});
      if(!saved.changed&&(material.attributionContext?.correction?.ownerRelation??null)===ownerRelation){
        if(own)db.exec('COMMIT');return material;
      }
      const result=this.republishContext(material);if(own)db.exec('COMMIT');return result;
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  /** Owner-only exact replies, saved directly into unified `context_annotations`. */
  declareContext(id:string,expectedRevision:string,input:{id:string;question:string;answer:string}):MaterialRecord {
    const declaration=z.object({id:z.string().uuid(),question:z.string().trim().min(1).max(2000),answer:z.string().min(1).max(8000).refine(value=>Boolean(value.trim()))}).strict().parse(input);
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const material=this.get(id);if(!material)throw new StoreError('Material not found',404);
      if(material.revision!==expectedRevision)throw new StoreError('Material revision changed; refresh and retry',409);
      const saved=this.annotations.appendItemNote(id,declaration.answer);
      if(!saved.changed){if(own)db.exec('COMMIT');return material;}
      const result=this.republishContext(material);if(own)db.exec('COMMIT');return result;
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  /** Republish one active material after its item annotation changed. */
  refreshItemAnnotation(id:string):string|undefined {
    const material=this.get(id);
    if(!material)return undefined;
    return this.republishContext(material).ref;
  }
  /** Republish all active materials under a source when `reprocessExisting` is requested. */
  refreshSourceAnnotation(sourceId:string):string[] {
    const rows=this.store.db.prepare("SELECT item_id AS id FROM material_state WHERE kind='material_head' AND content_text=? AND current=1 ORDER BY item_id").all(sourceId) as {id:string}[];
    const refreshed:string[]=[];
    for(const row of rows){
      const material=this.get(String(row.id));
      if(!material)continue;
      this.republishContext(material);
      refreshed.push(String(row.id));
    }
    return refreshed;
  }
  /** Return active material IDs whose current revision references `capture:<captureId>`. */
  findMaterialIdsForCapture(captureId:string):string[] {
    const rows=this.store.db.prepare(`SELECT DISTINCT h.item_id AS id FROM evidence_links m
      JOIN material_state h ON h.id='mh:'||json_extract(m.metadata_json,'$.material_id') AND h.kind='material_head' AND h.revision=json_extract(m.metadata_json,'$.revision')
      WHERE h.current=1 AND m.owner_type='${MATERIAL_REV_OWNER}' AND m.target_type='capture' AND m.target_id=? ORDER BY h.item_id`).all(`capture:${captureId}`) as {id:string}[];
    return rows.map(row=>String(row.id));
  }
  private openContext(id:string,context:AttributionContext):AttributionContext {
    const members=(this.contextMembersStatement??=this.store.db.prepare(`SELECT m.target_id AS ref FROM material_state h JOIN evidence_links m ON m.owner_type='${MATERIAL_REV_OWNER}' AND m.owner_id=h.item_id||'@'||h.revision WHERE h.id=? AND h.kind='material_head' AND m.target_type='capture'`)).all(materialHeadId(id)).map(row=>String(row.ref).slice('capture:'.length));
    return this.withAnnotations(context,id,members,true,false);
  }
  /** Semantic dependencies follow original and excerpt lineage without revoking either original. */
  private invalidateCaptureSemantics(captureIds:string|readonly string[]){
    const pending=typeof captureIds==='string'?[captureIds]:[...captureIds];
    const visited=new Set<string>(),semanticIds=new Set<string>();
    const chunkStmt=this.store.db.prepare('SELECT id FROM item_chunks WHERE item_id=?');
    const excerptStmt=this.store.db.prepare("SELECT target_id AS capture_id FROM evidence_links WHERE owner_type='file' AND owner_id=? AND target_type='item' AND role='file_evidence'");
    while(pending.length){
      const id=pending.pop()!;if(visited.has(id))continue;visited.add(id);
      semanticIds.add(id);
      for(const chunk of chunkStmt.all(id))semanticIds.add(String(chunk.id));
      for(const excerpt of excerptStmt.all(id))pending.push(String(excerpt.capture_id));
    }
    if(!semanticIds.size)return;
    const batch=[...semanticIds];
    this.store.invalidateSemanticEvidence(batch);
    // Generic processing products interpret their inputs, including attribution.
    // Deletion cascades to downstream products; FileStore OCR/ASR remains intact.
    this.store.db.prepare("DELETE FROM item_outputs WHERE kind='ctx_artifact' AND EXISTS(SELECT 1 FROM json_each(metadata_json,'$._inputs') i WHERE json_extract(i.value,'$.id') IN (SELECT value FROM json_each(?)))").run(JSON.stringify(batch));
  }
  private codingLayout(id:string,revision:string):boolean {
    const key=`${id}:${revision}`;
    const cached=this.readScope?.codingLayout.get(key);
    if(cached!==undefined)return cached;
    const coding=Boolean(this.store.db.prepare("SELECT 1 FROM material_state WHERE id=? AND kind='material_coding_snapshot'").get(`mat_cs:${id}:${revision}`));
    this.readScope?.codingLayout.set(key,coding);
    return coding;
  }
  private anchor(id:string,revision:string,blockId:string):string {
    const value=hash(JSON.stringify([id,revision,blockId]));
    return `${value.slice(0,8)}-${value.slice(8,12)}-5${value.slice(13,16)}-a${value.slice(17,20)}-${value.slice(20,32)}`;
  }
  private blockDependencies(block:MaterialBlock,members:MaterialMember[]):string[] {
    const originals=new Set(members.filter(member=>block.memberIds.includes(member.id)&&member.kind==='capture').map(member=>member.ref.replace(/^capture:/,'')));
    const dependencies=new Set(originals);
    for(const input of block.evidenceIds??[]){
      const parent=originals.has(input)?input:this.store.db.prepare('SELECT item_id AS capture_id FROM item_chunks WHERE id=?').get(input)?.capture_id;
      if(typeof parent!=='string'||!originals.has(parent))throw new StoreError('Material block evidence is outside its original members',409);
      dependencies.add(input);
    }
    return [...dependencies];
  }
  /** A pinned, host-created base. The archive append epoch is authoritative;
   * no source item can create or edit this checkpoint. */
  codingBase(id:string):CodingAppendBase|undefined {
    const record=this.get(id);if(!record||record.kind!=='mote.coding-session')return;
    const rawSnap=this.store.db.prepare("SELECT metadata_json FROM material_state WHERE id=? AND kind='material_coding_snapshot'").get(`mat_cs:${id}:${record.revision}`) as {metadata_json:string}|undefined;
    const row=rawSnap?JSON.parse(rawSnap.metadata_json) as {archive_checkpoint:string|null;append_epoch:number|null;head_count:number|null}:undefined;
    if(!row||row.archive_checkpoint===null||row.append_epoch===null||row.head_count===null)return;
    const tail=record.blockCount?this.store.db.prepare(`SELECT json_extract(b.metadata_json,'$.block_id') AS block_id,json_extract(b.metadata_json,'$.format') AS format,json_extract(b.metadata_json,'$.locator') AS locator,${BLOCK_TEXT} AS text,c.metadata_json context_json FROM material_state b
      ${BLOCK_TEXT_JOIN} LEFT JOIN material_state c ON c.id='mat_ec:'||json_extract(b.metadata_json,'$.anchor_id') AND c.kind='material_evidence_ctx' WHERE b.kind='material_block_version' AND b.item_id=? AND CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)=?
      AND ${BV_ACTIVE}`).get(id,record.blockCount-1,record.sequence,record.sequence) as
      {block_id:string;format:string|null;locator:string|null;text:string;context_json:string|null}|undefined:undefined;
    if(record.blockCount&&!tail)return;
    return {record,codingRelations:this.codingRelations(id,record.revision),archiveCheckpoint:row.archive_checkpoint,appendEpoch:row.append_epoch,headCount:row.head_count,
      lastBlock:tail?{id:tail.block_id,text:tail.text,format:tail.format,
        ...(tail.locator?{locator:JSON.parse(tail.locator) as Record<string,unknown>}:{}),
        ...(tail.context_json?{evidenceContext:materialEvidenceContextSchema.parse(JSON.parse(tail.context_json))}:{})}:null};
  }

  private codingRelations(id:string,revision:string):CodingSessionRelation[]|undefined{
    const snapshot=this.version(id,revision);
    return snapshot?JSON.parse(snapshot.manifest).codingRelations:undefined;
  }

  private replaceCodingRelations(id:string,relations:readonly CodingSessionRelation[]|undefined,prior:readonly CodingSessionRelation[]|undefined){
    if(JSON.stringify(relations)===JSON.stringify(prior))return;
    this.store.db.prepare("DELETE FROM material_state WHERE kind='material_coding_relation' AND item_id=?").run(id);
    const nowIso=new Date().toISOString();
    const insert=this.store.db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_coding_relation',?,?,?,1,?,?)");
    for(const relation of relations??[]){const details=JSON.stringify(relation);insert.run(`mat_cr:${id}:${hash(JSON.stringify([relation.kind,relation.ref,details]))}`,id,relation.kind,relation.ref,details,nowIso,nowIso);}
  }

  hasCodingOriginals(ids:string[]){
    return Boolean(ids.length&&this.store.db.prepare(`SELECT 1 FROM json_each(?) proof CROSS JOIN material_state e ON e.id='me:'||proof.value AND e.kind='material_evidence'
      CROSS JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' WHERE json_extract(h.metadata_json,'$.kind')='mote.coding-session' LIMIT 1`).get(JSON.stringify(ids)));
  }

  isCodingChild(material:MaterialRecord){
    const {sourceId,provider,sessionId}=material.origin;
    if(material.kind!=='mote.coding-session'||!provider||!sessionId)return false;
    return Boolean(this.store.db.prepare(`SELECT 1 FROM material_state WHERE kind='material_coding_relation' AND item_id=? AND revision IN ('child','parent')
      UNION ALL SELECT 1 FROM material_state WHERE kind='material_coding_relation' AND revision='launch' AND content_text=? LIMIT 1`)
      .get(material.id,codingSessionRef(sourceId,provider,sessionId)));
  }

  private codingParentLink(child:MaterialRecord) {
    const {sourceId,provider,sessionId}=child.origin;
    if(child.kind!=='mote.coding-session'||!provider||!sessionId)return;
    const db=this.store.db,childRef=codingSessionRef(sourceId,provider,sessionId);
    const launches=db.prepare(`SELECT h.item_id AS id,m.metadata_json AS details FROM material_state m JOIN material_state h ON h.id='mh:'||m.item_id AND h.kind='material_head'
      WHERE m.kind='material_coding_relation' AND m.revision='launch' AND m.content_text=? AND h.content_text=? AND json_extract(h.metadata_json,'$.kind')='mote.coding-session' AND h.current=1 AND CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)>=CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER) AND h.item_id!=? LIMIT 2`)
      .all(childRef,sourceId,child.id);
    if(launches.length>1)return;
    const attachments=db.prepare(`SELECT h.item_id AS id,child.metadata_json AS details FROM material_state child JOIN material_state parent ON parent.kind='material_coding_relation' AND parent.revision='identity' AND parent.content_text=child.content_text
      JOIN material_state h ON h.id='mh:'||parent.item_id AND h.kind='material_head' WHERE child.kind='material_coding_relation' AND child.item_id=? AND child.revision='parent'
        AND h.content_text=? AND json_extract(h.metadata_json,'$.kind')='mote.coding-session' AND h.current=1 AND CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)>=CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER) AND h.item_id!=? LIMIT 2`)
      .all(child.id,sourceId,child.id);
    if(attachments.length>1||launches[0]&&attachments[0]&&launches[0].id!==attachments[0].id)return;
    const id=launches[0]?.id??attachments[0]?.id;
    const parent=typeof id==='string'?this.get(id):undefined;
    if(!parent||!this.derivedAllowed(parent)||parent.coverage.state!=='complete'||!parent.artifacts?.some(item=>item.key==='conversation'&&item.state==='ready'))return;
    const launch=launches[0]?JSON.parse(String(launches[0].details)) as Extract<CodingSessionRelation,{kind:'launch'}>:undefined;
    const attachment=attachments[0]?JSON.parse(String(attachments[0].details)) as Extract<CodingSessionRelation,{kind:'parent'}>:undefined;
    return {parent,launch,beforeEntry:attachment?.beforeEntry};
  }

  private codingParentRequests(parent:MaterialRecord,{turnId,beforeEntry,beforeAt}:{turnId?:string;beforeEntry?:number;beforeAt?:string}):CodingRequest[]{
    if(beforeEntry===undefined&&!beforeAt)return [];
    const rows=this.store.db.prepare(`SELECT json_extract(b.metadata_json,'$.anchor_id') id,${BLOCK_TEXT} AS text,j.value span FROM material_state b
      ${BLOCK_TEXT_JOIN} JOIN material_state e ON e.id='me:'||json_extract(b.metadata_json,'$.anchor_id') AND e.kind='material_evidence' AND e.current=1
      JOIN json_each(b.metadata_json,'$.locator.codingMessages') j
      WHERE b.kind='material_block_version' AND b.item_id=? AND ${BV_ACTIVE}
        AND json_extract(j.value,'$.speaker')='user'
        AND (? IS NULL OR json_extract(j.value,'$.turnId')=?)
        AND (? IS NULL OR json_extract(j.value,'$.entry')<?)
        AND (? IS NULL OR julianday(json_extract(j.value,'$.recordedAt'))<=julianday(?))
      ORDER BY CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER),CAST(j.key AS INTEGER) LIMIT 16`).all(parent.id,parent.sequence,parent.sequence,
        turnId??null,turnId??null,beforeEntry??null,beforeEntry??null,beforeAt??null,beforeAt??null);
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

  codingContext(child:MaterialRecord) {
    if(child.kind!=='mote.coding-session'||this.revisionForWrite(child.id)!==child.revision)return;
    const visited=new Set([child.id]);let next=child;
    let direct:ReturnType<MaterialStore['codingParentLink']>;
    for(let depth=0;depth<8;depth++){
      const link=this.codingParentLink(next);
      if(!link)break;
      if(visited.has(link.parent.id))return;
      visited.add(link.parent.id);direct??=link;
      if(!this.isCodingChild(link.parent)){
        const requests=this.codingParentRequests(link.parent,link.launch?{turnId:link.launch.turnId,beforeEntry:link.launch.entry}:
          link.beforeEntry===undefined?{beforeAt:next.origin.firstAt}:{beforeEntry:link.beforeEntry});
        return {ref:link.parent.ref,title:link.parent.title,requests};
      }
      next=link.parent;
    }
    if(direct)return {ref:direct.parent.ref,title:direct.parent.title,requests:[]};
  }

  bindIndexEngine(engine:ExecutionEngine){return this.index=materialIndexRuntime(this,engine);}
  /** Physical index cleanup is an independent, bounded projection sweep. The
   * durable outbox lets privacy deletion succeed when an FTS table is damaged. */
  pruneIndexes(_limit=200){}
  indexStatus(id:string):MaterialIndexStatus {
    const cached=this.readScope?.indexStatus.get(id);
    if(cached)return cached;
    const row=(this.indexStatusStatement??=this.store.db.prepare("SELECT revision,content_text AS state,json_extract(metadata_json,'$.error') AS error FROM pipeline_work_queue WHERE id=? AND kind='material_index_request'")).get(`mat_idx:${id}`);
    const status:MaterialIndexStatus=row?{revision:String(row.revision),state:row.state as MaterialIndexStatus['state'],...(row.error?{reason:String(row.error)}:{})}:{state:'disabled'};
    this.readScope?.indexStatus.set(id,status);
    return status;
  }
  /** Publication only records intent. Search authority is withdrawn immediately;
   * the independent execution step restores it after the whole index commits. */
  setSearchable(id:string,enabled:boolean){
    const db=this.store.db,row=db.prepare("SELECT revision FROM material_state WHERE id=? AND kind='material_head'").get(materialHeadId(id));if(!row)return;
    const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const prior=db.prepare("SELECT revision,current AS enabled,CAST(json_extract(metadata_json,'$.generation') AS INTEGER) AS generation FROM pipeline_work_queue WHERE id=? AND kind='material_index_request'").get(`mat_idx:${id}`);
      if(prior?.revision===row.revision&&Boolean(prior.enabled)===enabled){if(own)db.exec('COMMIT');return;}
      db.prepare("DELETE FROM material_state WHERE id=? AND kind='material_searchable'").run(`mat_srch:${id}`);
      const nowIso=new Date().toISOString();
      db.prepare(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_index_request',?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,current=excluded.current,content_text=excluded.content_text,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`)
        .run(`mat_idx:${id}`,id,row.revision,enabled?'pending':'disabled',JSON.stringify({generation:Number(prior?.generation??0)+1,error:null}),Number(enabled),nowIso,nowIso);
      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  evidenceIds(ref:string,blockIds?:readonly string[],maximum?:number){
    const material=this.get(ref);return material?this.evidenceAnchors(material,blockIds,maximum).map(row=>row.anchor_id):[];
  }
  private evidenceAnchors(material:MaterialRecord,blockIds?:readonly string[],maximum?:number,verifyCurrent=false){
    if(maximum!==undefined&&(!Number.isSafeInteger(maximum)||maximum<1||maximum>20000))throw new StoreError('Invalid material evidence limit');
    const limit=maximum===undefined?'':' LIMIT ?',limitArgs=maximum===undefined?[]:[maximum];
    const projection=verifyCurrent?"json_extract(b.metadata_json,'$.anchor_id') AS anchor_id,e.current IS 1 AS active":"json_extract(b.metadata_json,'$.anchor_id') AS anchor_id";
    const join=verifyCurrent?" LEFT JOIN material_state e ON e.id='me:'||json_extract(b.metadata_json,'$.anchor_id') AND e.kind='material_evidence' AND e.item_id=b.item_id":'';
    const selectedBlocks=blockIds?" AND json_extract(b.metadata_json,'$.block_id') IN (SELECT value FROM json_each(?))":'';
    const args=[...(blockIds?[JSON.stringify(blockIds)]:[]),...limitArgs];
    const rows=this.codingLayout(material.id,material.revision)?this.store.db.prepare(`SELECT ${projection} FROM material_state b${join}
      WHERE b.kind='material_block_version' AND b.item_id=? AND ${BV_ACTIVE} AND json_extract(b.metadata_json,'$.anchor_id') IS NOT NULL${selectedBlocks} ORDER BY CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)${limit}`)
      .all(material.id,material.sequence,material.sequence,...args):this.store.db.prepare(`SELECT ${projection} FROM material_state b${join}
      WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND json_extract(b.metadata_json,'$.anchor_id') IS NOT NULL${selectedBlocks} ORDER BY CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)${limit}`).all(material.id,material.revision,...args);
    return rows as {anchor_id:string;active?:number}[];
  }
  /** A listing card represents the item itself: its own body text first, then
   * processed text (for example a visual interpretation). The transport metadata
   * projection is the fallback for items without either, followed by attachment
   * content and navigation locators, which describe other evidence. */
  cardEvidenceIds(ref:string){const material=this.get(ref);if(!material)return [];
    const bid="json_extract(metadata_json,'$.block_id')";
    const order=`ORDER BY CASE
      WHEN ${bid} IN ('source-record','record') OR ${bid} LIKE 'chunk:%' THEN 0
      WHEN ${bid} IN ('source-metadata','record-metadata') THEN 2
      WHEN ${bid} LIKE 'attachment:%' OR ${bid} LIKE 'attachment/%' OR ${bid} LIKE 'record-attachment:%' THEN 3
      WHEN ${bid} LIKE '%:original' OR json_extract(metadata_json,'$.kind')='asset' THEN 4
      ELSE 1 END, CAST(json_extract(metadata_json,'$.idx') AS INTEGER)`;
    const rows=this.codingLayout(material.id,material.revision)?this.store.db.prepare(`SELECT json_extract(metadata_json,'$.anchor_id') AS anchor_id FROM material_state
      WHERE kind='material_block_version' AND item_id=? AND CAST(json_extract(metadata_json,'$.from_sequence') AS INTEGER)<=? AND (json_extract(metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(metadata_json,'$.until_sequence') AS INTEGER)>?) AND json_extract(metadata_json,'$.anchor_id') IS NOT NULL ${order}`)
      .all(material.id,material.sequence,material.sequence):this.store.db.prepare(`SELECT json_extract(metadata_json,'$.anchor_id') AS anchor_id FROM material_state
      WHERE kind='material_block' AND item_id=? AND revision=? AND json_extract(metadata_json,'$.anchor_id') IS NOT NULL ${order}`).all(material.id,material.revision);
    return (rows as {anchor_id:string}[]).map(row=>String(row.anchor_id));}
  /** An explicit owner selection pins the named outputs containing its current
   * anchors. Automatic source defaults cannot silently discard selected OCR or
   * other independently ready outputs. Unmapped legacy blocks stay conservative. */
  requirementsForEvidence(ref:string,ids:readonly string[]):string[] {
    const material=this.get(ref);
    if(!material||this.get(material.id)?.ref!==material.ref||!ids.length)throw new StoreError('Selected Material evidence is unavailable',409);
    const current=new Set(this.evidenceIds(ref)),active=this.currentEvidenceIds(ids);
    if(ids.some(id=>!current.has(id)||!active.has(id)))throw new StoreError('Selected Material evidence changed',409);
    const blocks=new Set(this.store.db.prepare("SELECT json_extract(metadata_json,'$.block_id') AS block_id FROM material_state WHERE kind='material_evidence' AND item_id=? AND id IN (SELECT 'me:'||value FROM json_each(?))")
      .all(material.id,JSON.stringify(ids)).map(row=>String(row.block_id)));
    const outputs=(material.artifacts??[]).filter(output=>output.state==='ready'&&output.blockIds?.some(id=>blocks.has(id)));
    const mapped=new Set(outputs.flatMap(output=>output.blockIds??[]));
    return outputs.length>0&&outputs.length<=64&&[...blocks].every(id=>mapped.has(id))?outputs.map(output=>output.key):['material'];
  }
  /** A named output pins its declared blocks, not unrelated processing state.
   * Older organizers without block mappings retain whole-revision semantics. */
  input(ref:string,rawRequired:readonly string[]):(MaterialInputPin&ReturnType<typeof materialDependencyStatus>)|undefined {
    return this.withReadMetadata(()=>{
      const required=materialRequirementsSchema.parse([...rawRequired]);
      const reqKey=JSON.stringify([ref,required]);
      if(this.readScope?.inputs.has(reqKey))return this.readScope.inputs.get(reqKey);
      const material=this.get(ref);
      if(!material||this.get(material.id)?.ref!==material.ref){this.readScope?.inputs.set(reqKey,undefined);return;}
      const canonicalKey=JSON.stringify([material.ref,required]);
      if(this.readScope?.inputs.has(canonicalKey)){
        const hit=this.readScope.inputs.get(canonicalKey);
        this.readScope.inputs.set(reqKey,hit);
        return hit;
      }
      const status=materialDependencyStatus(material,required),artifacts=required.map(key=>material.artifacts?.find(a=>a.key===key));
      const mapped=required.every((key,i)=>key!=='material'&&artifacts[i]?.blockIds!==undefined);
      // The current visible head already selects active snapshot or Coding blocks.
      // Check anchor invalidation in the ordered block read used for the pin.
      const anchors=this.evidenceAnchors(material,mapped?[...new Set(artifacts.flatMap(a=>a!.blockIds!))]:undefined,undefined,true);
      const evidenceIds=anchors.map(row=>row.anchor_id);
      const pin={...status,ready:status.ready&&anchors.length>0&&anchors.every(row=>row.active===1),materialId:material.id,required,evidenceIds,
        fingerprint:hash(JSON.stringify([material.id,material.attributionContext,required,mapped?artifacts.map(a=>[a!.key,a!.revision??null,a!.blockIds]):material.ref,evidenceIds]))};
      this.readScope?.inputs.set(canonicalKey,pin);
      this.readScope?.inputs.set(reqKey,pin);
      return pin;
    });
  }
  /** includeRetired is only for host archive proof validation; product readers
   * always use the default visibility and retirement fences. */
  evidence(ids:string[],includeRetired=false,metadataOnly=false):CaptureRecord[]{
    if(!ids.length)return [];
    const db=this.store.db;
    const anchors=(this.evidenceAnchorsStatement??=db.prepare("SELECT e.content_text AS id,e.item_id AS material_id,e.revision,json_extract(e.metadata_json,'$.block_id') AS block_id FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'"))
      .all(JSON.stringify([...new Set(ids)])) as EvidenceAnchorRow[];
    const materials=new Map<string,{material:MaterialRecord;coding:boolean}|undefined>();
    const selected=new Map<string,{anchor:EvidenceAnchorRow;material:MaterialRecord}>(),snapshotIds:string[]=[],codingIds:string[]=[];
    for(const anchor of anchors){
      const ref=formatMaterialRef(anchor.material_id,anchor.revision);
      if(!materials.has(ref)){
        let material=this.get(ref);
        if(!material&&includeRetired){const head=this.head(anchor.material_id),version=this.version(anchor.material_id,anchor.revision);if(head&&version)material=this.record(head,version);}
        materials.set(ref,material&&this.derivedAllowed(material)?{material,coding:this.codingLayout(material.id,material.revision)}:undefined);
      }
      const allowed=materials.get(ref);if(!allowed)continue;
      selected.set(anchor.id,{anchor,material:allowed.material});
      (allowed.coding?codingIds:snapshotIds).push(anchor.id);
    }
    // Read only the approved anchors. Each batch uses the same revision and
    // block identity as the individual reads, including retained Coding blocks.
    const snapshots=snapshotIds.length?(metadataOnly
      ?(this.snapshotEvidenceMetaStatement??=db.prepare(`SELECT e.content_text AS id,'' text,NULL locator,c.metadata_json evidence_context
        FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
        CROSS JOIN material_state b ON b.kind='material_block' AND b.item_id=e.item_id AND b.revision=e.revision AND json_extract(b.metadata_json,'$.block_id')=json_extract(e.metadata_json,'$.block_id')
        LEFT JOIN material_state c ON c.id='mat_ec:'||e.content_text AND c.kind='material_evidence_ctx'`))
      :(this.snapshotEvidenceStatement??=db.prepare(`SELECT e.content_text AS id,${BLOCK_TEXT} AS text,NULL locator,c.metadata_json evidence_context
        FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
        CROSS JOIN material_state b ON b.kind='material_block' AND b.item_id=e.item_id AND b.revision=e.revision AND json_extract(b.metadata_json,'$.block_id')=json_extract(e.metadata_json,'$.block_id')
        ${BLOCK_TEXT_JOIN} LEFT JOIN material_state c ON c.id='mat_ec:'||e.content_text AND c.kind='material_evidence_ctx'`))
    ).all(JSON.stringify(snapshotIds)) as EvidenceBlockRow[]:[];
    const codingRows=codingIds.length?(metadataOnly
      ?(this.codingEvidenceMetaStatement??=db.prepare(`SELECT e.content_text AS id,'' text,json_extract(b.metadata_json,'$.locator') AS locator,c.metadata_json evidence_context
        FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
        CROSS JOIN material_state b ON b.kind='material_block_version' AND b.item_id=e.item_id AND b.revision=e.revision AND json_extract(b.metadata_json,'$.block_id')=json_extract(e.metadata_json,'$.block_id') AND json_extract(b.metadata_json,'$.anchor_id')=+e.content_text
        LEFT JOIN material_state c ON c.id='mat_ec:'||e.content_text AND c.kind='material_evidence_ctx'`))
      :(this.codingEvidenceStatement??=db.prepare(`SELECT e.content_text AS id,${BLOCK_TEXT} AS text,json_extract(b.metadata_json,'$.locator') AS locator,c.metadata_json evidence_context
        FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence'
        CROSS JOIN material_state b ON b.kind='material_block_version' AND b.item_id=e.item_id AND b.revision=e.revision AND json_extract(b.metadata_json,'$.block_id')=json_extract(e.metadata_json,'$.block_id') AND json_extract(b.metadata_json,'$.anchor_id')=+e.content_text
        ${BLOCK_TEXT_JOIN} LEFT JOIN material_state c ON c.id='mat_ec:'||e.content_text AND c.kind='material_evidence_ctx'`))
    ).all(JSON.stringify(codingIds)) as EvidenceBlockRow[]:[];
    const blocks=new Map([...snapshots,...codingRows].map(row=>[row.id,row]));
    return ids.flatMap(id=>{
    const entry=selected.get(id),block=blocks.get(id);if(!entry||!block)return [];
    const {anchor,material}=entry;
    const context=block.evidence_context===null?undefined:materialEvidenceContextSchema.parse(JSON.parse(block.evidence_context));
    const coding=material.origin.provider&&material.origin.projectKey&&material.origin.sessionId;
    const at=context?.observedAt??material.createdAt;
    // A material's range is not a block's authored/recording/event time. Only
    // the organizer can declare that context; captured prose cannot supply it.
    const document=context?.document??{timeBasis:'unknown',contentRole:'other'};
    // Transcript timestamps participate in withinEvidenceScope even for a metadata read.
    const messages=coding&&block.locator?codingMessages(JSON.parse(block.locator)):[];
    return [{id,attributionContext:material.attributionContext??unknownAttributionContext(),deviceId:material.origin.deviceId??material.origin.sourceId,deviceName:'Material',platform:'import',capturedAt:at,receivedAt:material.createdAt,durationMs:0,source:'message',appId:'mote.material',appName:material.title,windowTitle:material.title,ocrText:metadataOnly?'':block.text,indexingStatus:'indexed',privacy:{excluded:false,redacted:false,mode:'none'},provenance:{sourceId:material.origin.sourceId,externalId:material.id,revision:material.revision,layer:'snapshot',deleted:false,uri:material.ref+'#'+anchor.block_id,document:{...document,...(messages.length?{codingMessages:messages}:{}),...(coding?{coding:{version:1,provider:material.origin.provider,projectKey:material.origin.projectKey,projectName:material.origin.projectName,projectIdentity:material.origin.projectIdentity,cwd:material.origin.cwd,repositoryKey:material.origin.repositoryKey,branch:material.origin.branch,sessionId:material.origin.sessionId,eventId:anchor.block_id,role:'transcript',part:0,parts:1}}:{})}}} as CaptureRecord];
  });}
  private currentEvidenceRow(id:string){return (this.currentEvidenceStatement??=this.store.db.prepare(currentEvidenceSelection+" WHERE e.id=? AND e.kind='material_evidence'")).get(materialEvidenceId(id)) as CurrentEvidenceRow|undefined;}
  isCurrentEvidence(id:string){return currentEvidenceAllowed(this.currentEvidenceRow(id));}
  retainedEvidenceDependencies(id:string):string[]{
    const anchor=this.currentEvidenceRow(id);
    if(!anchor||anchor.evidence_revision===anchor.revision||!currentEvidenceAllowed(anchor))return [];
    return this.store.db.prepare(`SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='${MATERIAL_ANCHOR_OWNER}' AND owner_id=? AND target_type='item' AND role='${MATERIAL_ANCHOR_ROLE}'`).all(id).map(row=>String(row.evidence_id));
  }
  /** The same current-anchor predicate as the single-ID resolver for arbitrary
   * evidence sets, including retained Coding prefixes. */
  currentEvidenceIds(ids:readonly string[]):Set<string> {
    if(!ids.length)return new Set();
    const rows=this.store.db.prepare(`${currentEvidenceColumns} FROM json_each(?) wanted CROSS JOIN material_state e ON e.id='me:'||wanted.value AND e.kind='material_evidence' CROSS JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'`).all(JSON.stringify([...new Set(ids)])) as CurrentEvidenceRow[];
    return new Set(rows.filter(currentEvidenceAllowed).map(row=>row.id));
  }
  private needsRebuild(id:string,revision:string,sequence:number):boolean {
    const key=`${id}:${revision}:${sequence}`;
    if(this.readScope?.rebuilding.has(key))return this.readScope.rebuilding.get(key)!;
    const result=Boolean((this.rebuildStatement??=this.store.db.prepare(`SELECT 1 FROM material_state e WHERE e.kind='material_evidence' AND e.current=0 AND e.item_id=? AND (
      EXISTS(SELECT 1 FROM material_state b WHERE b.kind='material_block' AND b.item_id=e.item_id AND b.revision=? AND json_extract(b.metadata_json,'$.anchor_id')=+e.content_text)
      OR EXISTS(SELECT 1 FROM material_state b WHERE b.kind='material_block_version' AND b.item_id=e.item_id AND json_extract(b.metadata_json,'$.anchor_id')=+e.content_text
        AND ${BV_ACTIVE})) LIMIT 1`)).get(id,revision,sequence,sequence));
    this.readScope?.rebuilding.set(key,result);
    return result;
  }
  private head(id:string):HeadRow|undefined{
    if(this.readScope?.heads.has(id))return this.readScope.heads.get(id);
    const row=(this.headStatement??=this.store.db.prepare(`SELECT ${HEAD_COLS} FROM material_state h WHERE h.id=? AND h.kind='material_head'`)).get(materialHeadId(id)) as HeadRow|undefined;
    this.readScope?.heads.set(id,row);
    return row;
  }
  private version(id:string,revision:string):RevisionRow|undefined{
    const key=`${id}:${revision}`;
    if(this.readScope?.versions.has(key))return this.readScope.versions.get(key);
    const row=(this.versionStatement??=this.store.db.prepare(`SELECT ${REV_COLS} FROM material_state r WHERE r.id=? AND r.kind='material_revision'`)).get(materialRevisionId(id,revision)) as RevisionRow|undefined;
    this.readScope?.versions.set(key,row);
    return row;
  }
  private record(head:HeadRow,row:RevisionRow,open=true):MaterialRecord {
    const {derivation:_,codingRelations:__,...manifest}=JSON.parse(row.manifest) as Omit<MaterialDraft,'blocks'|'members'>&{derivation?:MaterialDerivation};
    const rebuilding=head.revision===row.revision&&this.needsRebuild(head.id,row.revision,row.sequence);
    const invalidBlocks=rebuilding?new Set(this.store.db.prepare(`SELECT json_extract(b.metadata_json,'$.block_id') AS block_id FROM material_state b JOIN material_state e ON e.id='me:'||json_extract(b.metadata_json,'$.anchor_id') AND e.kind='material_evidence'
      WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND e.current=0 UNION SELECT json_extract(b.metadata_json,'$.block_id') AS block_id FROM material_state b JOIN material_state e ON e.id='me:'||json_extract(b.metadata_json,'$.anchor_id') AND e.kind='material_evidence'
      WHERE b.kind='material_block_version' AND b.item_id=? AND ${BV_ACTIVE} AND e.current=0`).all(head.id,row.revision,head.id,row.sequence,row.sequence).map(b=>String(b.block_id))):undefined;
    const context=manifest.attributionContext??unknownAttributionContext();
    return {...manifest,attributionContext:open?this.openContext(head.id,context):contextMetadata(context),...(rebuilding?{coverage:{state:'pending' as const,reason:'source_evidence_changed'},
      artifacts:manifest.artifacts?.map(artifact=>artifact.blockIds&&!artifact.blockIds.some(id=>invalidBlocks!.has(id))?artifact:{...artifact,state:'pending' as const,reason:'source_evidence_changed'})}:{}),
      ref:formatMaterialRef(head.id,row.revision),revision:row.revision,sequence:row.sequence,
      createdAt:head.created_at,updatedAt:row.version_created_at,blockCount:row.block_count,memberCount:row.member_count,
      textLength:row.text_length,assetCount:row.asset_count,indexing:this.indexStatus(head.id)};
  }
  private readScope?:{heads:Map<string,HeadRow|undefined>;versions:Map<string,RevisionRow|undefined>;records:Map<string,MaterialRecord|undefined>;authRecords:Map<string,MaterialRecord|undefined>;rebuilding:Map<string,boolean>;derivedAllowed:Map<string,boolean>;codingLayout:Map<string,boolean>;indexStatus:Map<string,MaterialIndexStatus>;inputs:Map<string,(MaterialInputPin&ReturnType<typeof materialDependencyStatus>)|undefined>};
  /** A synchronous host read shares formal metadata, never a later request or
   * publication fence. finally also clears it before any returned promise runs. */
  withReadMetadata<T>(read:()=>T):T {
    const prior=this.readScope;
    this.readScope??={heads:new Map(),versions:new Map(),records:new Map(),authRecords:new Map(),rebuilding:new Map(),derivedAllowed:new Map(),codingLayout:new Map(),indexStatus:new Map(),inputs:new Map()};
    try{return read();}finally{this.readScope=prior;}
  }
  get(ref:string):MaterialRecord|undefined {
    if(this.readScope?.records.has(ref))return this.readScope.records.get(ref);
    const {id,revision}=parseMaterialRef(ref),head=this.head(id);
    const row=head&&!head.retired?this.version(id,revision??head.revision):undefined;
    const result=head&&row&&row.sequence>=head.min_visible_sequence?this.record(head,row):undefined;
    if(result&&row?.revision===head?.revision){this.readScope?.records.set(id,result);this.readScope?.records.set(result.ref,result);}
    this.readScope?.records.set(ref,result);return result;
  }
  /** Private permission checks need current representation metadata, not owner
   * declarations or import statements decrypted for model context. */
  authorizationMetadata(ref:string):MaterialRecord|undefined {
    if(this.readScope?.authRecords.has(ref))return this.readScope.authRecords.get(ref);
    const {id,revision}=parseMaterialRef(ref),head=this.head(id);
    if(!head||head.retired){this.readScope?.authRecords.set(ref,undefined);return undefined;}
    const row=this.version(id,revision??head.revision);
    const result=row&&row.sequence>=head.min_visible_sequence?this.record(head,row,false):undefined;
    if(result&&row?.revision===head.revision){this.readScope?.authRecords.set(id,result);this.readScope?.authRecords.set(result.ref,result);}
    this.readScope?.authRecords.set(ref,result);
    return result;
  }
  /** A source tombstone makes the old head and all of its derived evidence
   * unavailable in the same receive transaction, before reconstruction starts. */
  redactUntilRebuilt(id:string,options:{ordinarySourceDeletion?:boolean}={}):void {
    const head=this.head(id);if(!head||head.retired)return;
    const evidence=this.evidenceIds(id);
    this.setSearchable(id,false);
    this.store.db.prepare("UPDATE material_state SET metadata_json=json_set(metadata_json,'$.min_visible_sequence',max(CAST(COALESCE(json_extract(metadata_json,'$.min_visible_sequence'),1) AS INTEGER),CAST(json_extract(metadata_json,'$.sequence') AS INTEGER)+1)) WHERE id=? AND kind='material_head'").run(materialHeadId(id));
    onMaterialHeadUpdated(this.store.db,id,head.source_id,head.sequence,head.revision,head.retired,Math.max(head.min_visible_sequence,head.sequence+1));
    for(const anchor of evidence)this.store.invalidateMemoryEvidence(anchor,true,options.ordinarySourceDeletion===true);
  }
  /** CAS identity used by the host even while a privacy tombstone hides reads. */
  revisionForWrite(id:string):string|null {return this.head(id)?.revision??null;}
  /** A full Coding rebuild can follow any number of append revisions. Compare
   * the actual projection, using stored payload hashes rather than loading the
   * historical transcript or relying on an append draft's partial hash. */
  private sameCodingProjection(head:HeadRow,prior:RevisionRow,draft:MaterialDraft):boolean {
    if(draft.kind!=='mote.coding-session'||!this.codingLayout(head.id,head.revision)||prior.block_count!==draft.blocks.length||prior.member_count!==draft.members.length)return false;
    const {blocks:_,members:__,...manifest}=draft,{members:___,...priorManifest}=JSON.parse(prior.manifest);
    if(JSON.stringify(manifest)!==JSON.stringify(priorManifest))return false;
    const members=this.store.db.prepare(`SELECT json_extract(metadata_json,'$.id') AS id,target_type AS kind,target_id AS ref,json_extract(metadata_json,'$.source_revision') AS source_revision,json_extract(metadata_json,'$.locator') AS locator FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=? ORDER BY CAST(json_extract(metadata_json,'$.idx') AS INTEGER)`).all(materialRevOwnerId(head.id,head.revision));
    if(members.length!==draft.members.length||members.some((row,index)=>{const member=draft.members[index]!;return row.id!==member.id||row.kind!==member.kind||row.ref!==member.ref||row.source_revision!==(member.revision??null)||row.locator!==(member.locator?JSON.stringify(member.locator):null);}))return false;
    const blocks=this.store.db.prepare(`SELECT json_extract(b.metadata_json,'$.block_id') AS block_id,json_extract(b.metadata_json,'$.kind') AS kind,json_extract(b.metadata_json,'$.format') AS format,b.content_text AS payload_hash,json_extract(b.metadata_json,'$.asset_hash') AS asset_hash,json_extract(b.metadata_json,'$.mime_type') AS mime_type,json_extract(b.metadata_json,'$.member_ids') AS member_ids,json_extract(b.metadata_json,'$.locator') AS locator,c.metadata_json context_json
      FROM material_state b LEFT JOIN material_state c ON c.id='mat_ec:'||json_extract(b.metadata_json,'$.anchor_id') AND c.kind='material_evidence_ctx'
      WHERE b.kind='material_block_version' AND b.item_id=? AND ${BV_ACTIVE} ORDER BY CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)`).all(head.id,head.sequence,head.sequence);
    return blocks.length===draft.blocks.length&&blocks.every((row,index)=>{
      const block=draft.blocks[index]!,display=block.kind==='text'?block.text:`[asset ${block.id} ${block.mimeType} ${block.hash}]`;
      // Explicit extra evidence must take the normal validation path.
      return !block.evidenceIds?.length&&row.block_id===block.id&&row.kind===block.kind&&row.payload_hash===hash(display)&&
        row.format===(block.kind==='text'?block.format:null)&&row.asset_hash===(block.kind==='asset'?block.hash:null)&&row.mime_type===(block.kind==='asset'?block.mimeType:null)&&
        row.member_ids===JSON.stringify(block.memberIds)&&row.locator===(block.locator?JSON.stringify(block.locator):null)&&
        row.context_json===(block.kind==='text'&&block.evidenceContext?JSON.stringify(block.evidenceContext):null);
    });
  }
  /** Processing may revisit a readiness state without restoring historical content. */
  private sameReadinessBody(head:HeadRow,draft:MaterialDraft):boolean {
    const current=this.get(formatMaterialRef(head.id,head.revision));if(!current)return false;
    const body=(value:MaterialDraft)=>{
      const {coverage:_,artifacts,blocks,attributionContext,...rest}=value;
      // Reads expand private declaration prose; publication pins only its
      // identities. Compare the same authority representation on both sides.
      return canonicalContext({...rest,...(attributionContext?{attributionContext:contextMetadata(attributionContext)}:{}),artifacts:artifacts?.map(({state:__,reason:___,...artifact})=>artifact),
        blocks:blocks.map(block=>{if(!block.evidenceIds?.length){const {evidenceIds:__,...plain}=block;return plain;}return block;})});
    };
    return JSON.stringify(body(this.contextDraft(current)))===JSON.stringify(body(draft));
  }
  /** A host event journal failure must not roll back the authoritative material
   * publication. Callers record their own delivery status separately. */
  private notifyPublished(event:MaterialPublicationEvent){
    bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,LIBRARY_REVISION);
    this.invalidation.onContentChanged({materialIds:[event.id]});
    try{this.onPublished?.(event);}catch{}
  }
  /** Same draft is idempotent. A changed head requires explicit compare-and-swap. */
  publish(raw:MaterialDraft|MaterialAppendDraft,options:{expectedRevision?:string|null;codingSnapshot?:CodingArchiveSnapshot;processingStateTransition?:boolean}={}):MaterialRecord & {changed:boolean} {
    if('mode' in raw)return this.publishAppend(raw,options);
    const draft=this.withContext(draftSchema.parse(raw)) as MaterialDraft&{derivation?:MaterialDerivation},{id}=draft;
    if(id!==materialId(draft.origin.sourceId,draft.origin.externalId))throw new StoreError('Material ID does not match source identity',409);
    if(draft.origin.firstAt&&draft.origin.lastAt&&draft.origin.firstAt>draft.origin.lastAt)throw new StoreError('Invalid material time range');
    if(new Set(draft.blocks.map(block=>block.id)).size!==draft.blocks.length||new Set(draft.members.map(member=>member.id)).size!==draft.members.length)throw new StoreError('Duplicate material block or member ID');
    assertArtifactBlocks(draft.artifacts,new Set(draft.blocks.map(b=>b.id)));
    const memberIds=new Set(draft.members.map(member=>member.id));
    if(draft.blocks.some(block=>block.memberIds.some(id=>!memberIds.has(id))))throw new StoreError('Material block has an unknown member');
    const totalCharacters=draft.blocks.reduce((n,block)=>n+(block.kind==='text'?block.text.length:0),0);
    if(!Number.isSafeInteger(totalCharacters))throw new StoreError('Material text size is invalid',413);
    const original=this.head(id),pending=this.pendingDerivation?.id===id?this.pendingDerivation.value:undefined,stored=original&&this.derivation(formatMaterialRef(id,original.revision));
    if(pending)draft.derivation=pending;
    else if(stored){
      // Owner attribution/context edits may republish the immutable body. A
      // metadata organizer or ordinary publisher cannot replace its contents.
      const body=(value:MaterialDraft)=>JSON.stringify({kind:value.kind,schemaVersion:value.schemaVersion,origin:value.origin,members:value.members,blocks:value.blocks.map(block=>{
        const {evidenceIds:_,...plain}=block;return plain.kind==='text'?{...plain,evidenceContext:plain.evidenceContext&&{observedAt:plain.evidenceContext.observedAt,document:plain.evidenceContext.document}}:plain;
      }),fidelity:value.fidelity,retention:value.retention});
      const previous=this.get(id);if(!previous||body(draft)!==body(this.contextDraft(previous)))throw new StoreError('Derived Material contents require their Host producer',403);draft.derivation=stored;
    }
    const draftHash=hash(JSON.stringify(draft));
    const rebuilding=original&&this.needsRebuild(id,original.revision,original.sequence);
    if(original&&!original.retired&&original.sequence>=original.min_visible_sequence&&!rebuilding){
      const prior=this.version(id,original.revision)!;
      if((prior.draft_hash??prior.revision)===draftHash||this.sameCodingProjection(original,prior,draft)){
        // A raw tool-only append advances archive progress without changing the
        // model-visible revision. Keep the next append based on that progress.
        if(options.codingSnapshot){
          if(options.expectedRevision!==original.revision)throw new StoreError('Material revision changed; refresh and retry',409);
          this.store.db.prepare("UPDATE material_state SET metadata_json=?,updated_at=? WHERE id=? AND kind='material_coding_snapshot'")
            .run(JSON.stringify({archive_checkpoint:options.codingSnapshot.checkpoint,append_epoch:options.codingSnapshot.appendEpoch,head_count:options.codingSnapshot.headCount}),new Date().toISOString(),`mat_cs:${id}:${original.revision}`);
        }
        return {...this.record(original,prior),changed:false};
      }
    }
    let revision=original&&(original.min_visible_sequence>original.sequence||rebuilding)?
      hash(JSON.stringify([draft,options.codingSnapshot?.checkpoint??null,original.min_visible_sequence,original.sequence+1])):draftHash;
    if(original&&!original.retired&&original.revision===revision)return {...this.record(original,this.version(id,revision)!),changed:false};
    if(original&&options.processingStateTransition&&this.version(id,revision)&&this.sameReadinessBody(original,draft))
      revision=hash(JSON.stringify([draft,'processing-state-transition',original.sequence+1]));
    const releases:(()=>void)[]=[];
    try{
      for(const assetHash of new Set(draft.blocks.flatMap(block=>block.kind==='asset'?[block.hash]:[]))){
        releases.push(this.store.assets.hold(assetHash));this.store.assets.get(assetHash);
      }
      const db=this.store.db,ownTransaction=!db.isTransaction;
      if(ownTransaction)db.exec('BEGIN IMMEDIATE');
      try{
        const head=this.head(id);
        if(head?.retired)throw new StoreError('Material is retired',410);
        if(head&&head.revision===revision){if(ownTransaction)db.exec('COMMIT');return {...this.record(head,this.version(id,revision)!),changed:false};}
        if(head&&(options.expectedRevision===undefined||options.expectedRevision!==head.revision))throw new StoreError('Material revision changed; refresh and retry',409);
        if(!head&&options.expectedRevision!==undefined&&options.expectedRevision!==null)throw new StoreError('Material does not exist at expected revision',409);
        if(head&&(head.source_id!==draft.origin.sourceId||head.external_id!==draft.origin.externalId))throw new StoreError('Material identity cannot change',409);
        if(this.version(id,revision))throw new StoreError('An older material revision cannot become the current head',409);
        for(const member of draft.members)if(member.kind==='capture'){
          if(!member.ref.startsWith('capture:'))throw new StoreError('Material capture members require a typed reference',400);
          const captureId=z.string().uuid().parse(member.ref.slice('capture:'.length));
          if(!db.prepare('SELECT 1 FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL').get(captureId))throw new StoreError('Material source capture is missing',409);
        }
        const now=new Date().toISOString(),sequence=(head?.sequence??0)+1;
        const {blocks:_,members:__,...manifest}=draft;
        const manifestJson=JSON.stringify(manifest);
        let offset=0,assetCount=0;
        if(!head)db.prepare(`INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
          VALUES(?,?,'material_head','',?,?,1,?,?)`).run(materialHeadId(id),id,draft.origin.sourceId,JSON.stringify({external_id:draft.origin.externalId,kind:draft.kind,sequence:0,device_id:draft.origin.deviceId??null,first_at:draft.origin.firstAt??null,last_at:draft.origin.lastAt??null,min_visible_sequence:1}),now,now);
        db.prepare(`INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
          VALUES(?,?,'material_revision',?,?,?,1,?,?)`).run(materialRevisionId(id,revision),id,revision,draftHash,JSON.stringify({sequence,manifest:JSON.parse(manifestJson),text_length:0,block_count:draft.blocks.length,member_count:draft.members.length,asset_count:draft.blocks.filter(b=>b.kind==='asset').length,draft_hash:draftHash}),now,now);
        const coding=draft.kind==='mote.coding-session';
        if(head&&this.codingLayout(id,head.revision))db.prepare("UPDATE material_state SET current=0,metadata_json=json_set(metadata_json,'$.until_sequence',?) WHERE kind='material_block_version' AND item_id=? AND json_extract(metadata_json,'$.until_sequence') IS NULL").run(sequence,id);
        if(coding)db.prepare("INSERT OR REPLACE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_coding_snapshot',?,'',?,1,?,?)")
          .run(`mat_cs:${id}:${revision}`,id,revision,JSON.stringify({archive_checkpoint:options.codingSnapshot?.checkpoint??null,append_epoch:options.codingSnapshot?.appendEpoch??null,head_count:options.codingSnapshot?.headCount??null}),now,now);
        const searchable=Boolean(db.prepare("SELECT 1 FROM pipeline_work_queue WHERE id=? AND kind='material_index_request' AND current=1").get(`mat_idx:${id}`));
        const lineageIds=new Set(draft.members.filter(member=>member.kind==='archive'||member.kind==='capture').map(member=>member.id));
        const findChunkText=db.prepare('SELECT text FROM item_chunks WHERE id=?');
        const insertPayload=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_payload','1',?,'{}',1,?,?)");
        const insertBlock=db.prepare("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_block',?,?,?,1,?,?)");
        const insertVersion=db.prepare("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_block_version',?,?,?,1,?,?)");
        const insertEvidence=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_evidence',?,?,?,1,?,?)");
        const insertContext=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_evidence_ctx','1','',?,1,?,?)");
        const insertDependency=db.prepare(`INSERT OR IGNORE INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('${MATERIAL_ANCHOR_OWNER}',?,'item',?,'${MATERIAL_ANCHOR_ROLE}','{}',?)`);
        const retained=new Set<string>();
        for(const [index,block] of draft.blocks.entries()){
          const display=block.kind==='text'?block.text:`[asset ${block.id} ${block.mimeType} ${block.hash}]`;
          const payloadHash=hash(display);
          let sourceChunkId:string|null=null;
          if(block.kind==='text'&&display.length>0&&typeof block.locator?.chunkId==='string'){
            const chunk=findChunkText.get(block.locator.chunkId) as {text?:string}|undefined;
            if(chunk?.text===display)sourceChunkId=block.locator.chunkId;
          }
          if(!sourceChunkId&&display.length>0)insertPayload.run(materialPayloadId(payloadHash),payloadHash,display,now,now);
          const end=offset+display.length+(block.kind==='text'&&block.format==='markdown-fragment'?0:1);
          const members=draft.members.filter(member=>block.memberIds.includes(member.id));
          const dependencies=[...new Set([...this.blockDependencies(block,members),...(draft.derivation?.groups.flatMap(group=>[...group.evidenceDependencies.ids,...group.originalEvidenceIds])??[])])];
          const identity=hash(JSON.stringify([draft.kind,draft.schemaVersion,draft.title,draft.origin,draft.attributionContext,draft.fidelity,draft.retention,block,members]));
          const prior=!coding&&head?db.prepare(`SELECT json_extract(b.metadata_json,'$.anchor_id') AS anchor_id FROM material_state b JOIN material_state e ON e.id='me:'||json_extract(b.metadata_json,'$.anchor_id') AND e.kind='material_evidence'
            WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND json_extract(b.metadata_json,'$.block_id')=? AND json_extract(b.metadata_json,'$.identity_hash')=? AND e.current=1`).get(id,head.revision,block.id,identity):undefined;
          const anchor=block.kind==='text'&&block.memberIds.some(memberId=>lineageIds.has(memberId))?String(prior?.anchor_id??this.anchor(id,revision,block.id)):null;
          if(coding){
            insertVersion.run(materialBlockVersionId(id,revision,index),id,revision,payloadHash,JSON.stringify({from_sequence:sequence,until_sequence:null,idx:index,block_id:block.id,kind:block.kind,format:block.kind==='text'?block.format:null,asset_hash:block.kind==='asset'?block.hash:null,mime_type:block.kind==='asset'?block.mimeType:null,member_ids:block.memberIds,locator:block.locator??null,start_offset:offset,end_offset:end,anchor_id:anchor,source_chunk_id:sourceChunkId}),now,now);
          }else insertBlock.run(materialBlockId(id,revision,index),id,revision,payloadHash,JSON.stringify({idx:index,block_id:block.id,kind:block.kind,format:block.kind==='text'?block.format:null,asset_hash:block.kind==='asset'?block.hash:null,mime_type:block.kind==='asset'?block.mimeType:null,member_ids:block.memberIds,locator:block.locator??null,start_offset:offset,end_offset:end,anchor_id:anchor,identity_hash:identity,source_chunk_id:sourceChunkId}),now,now);
          if(anchor){
            insertEvidence.run(materialEvidenceId(anchor),id,revision,anchor,JSON.stringify({block_id:block.id}),now,now);
            if(block.kind==='text'&&block.evidenceContext)insertContext.run(`mat_ec:${anchor}`,anchor,JSON.stringify(block.evidenceContext),now,now);
            retained.add(anchor);for(const input of dependencies)insertDependency.run(anchor,input,now);
          }
          offset=end;if(block.kind==='asset')assetCount++;
        }
        const revOwner=materialRevOwnerId(id,revision);
        const insertMember=db.prepare(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('${MATERIAL_REV_OWNER}',?,?,?,?,?,?)`);
        for(const [index,member] of draft.members.entries())insertMember.run(revOwner,member.kind,member.ref,`member:${member.id}`,JSON.stringify({material_id:id,revision,idx:index,id:member.id,kind:member.kind,ref:member.ref,source_revision:member.revision??null,locator:member.locator??null}),now);
        db.prepare("UPDATE material_state SET metadata_json=json_set(metadata_json,'$.text_length',?,'$.asset_count',?) WHERE id=? AND kind='material_revision'").run(offset,assetCount,materialRevisionId(id,revision));
        this.store.retireMaterialEvidenceRevisions(this.evidenceIds(id).filter(anchor=>!retained.has(anchor)));
        db.prepare("UPDATE material_state SET revision=?,current=1,metadata_json=json_set(metadata_json,'$.sequence',?,'$.kind',?,'$.device_id',?,'$.first_at',?,'$.last_at',?),updated_at=? WHERE id=? AND kind='material_head'").run(revision,sequence,draft.kind,draft.origin.deviceId??null,draft.origin.firstAt??null,draft.origin.lastAt??null,now,materialHeadId(id));
        if(!head||head.revision!==revision||head.retired!==0)onMaterialHeadUpdated(db,id,draft.origin.sourceId,sequence,revision,0,head?.min_visible_sequence??0);
        if(coding)this.replaceCodingRelations(id,draft.codingRelations,head?this.codingRelations(id,head.revision):undefined);
        this.setSearchable(id,searchable);
        this.notifyPublished({id,revision,kind:draft.kind,sourceId:draft.origin.sourceId,...(draft.origin.deviceId?{deviceId:draft.origin.deviceId}:{}),occurredAt:now});
        if(ownTransaction)db.exec('COMMIT');
        return {...this.get(formatMaterialRef(id,revision))!,changed:true};
      }catch(error){if(ownTransaction&&db.isTransaction)db.exec('ROLLBACK');throw error;}
    }finally{for(const release of releases)release();}
  }

  /** Coding's append path reuses immutable active prefix blocks and their
   * evidence anchors. Only the mutable tail obtains a new interval and FTS row. */
  private publishAppend(raw:MaterialAppendDraft,options:{expectedRevision?:string|null;codingSnapshot?:CodingArchiveSnapshot}):MaterialRecord & {changed:boolean} {
    const draft=this.withContext(appendDraftSchema.parse(raw)),snapshot=options.codingSnapshot;
    if(draft.kind!=='mote.coding-session'||!snapshot||draft.id!==materialId(draft.origin.sourceId,draft.origin.externalId))throw new StoreError('Invalid Coding append',409);
    if(new Set(draft.blocks.map(block=>block.id)).size!==draft.blocks.length||new Set(draft.members.map(member=>member.id)).size!==draft.members.length)
      throw new StoreError('Duplicate material block or member ID');
    if(draft.blocks.some(block=>block.kind!=='text'||block.format!=='markdown-fragment'||block.memberIds.some(id=>!draft.members.some(member=>member.id===id))))
      throw new StoreError('Invalid Coding append block',409);
    const db=this.store.db,ownTransaction=!db.isTransaction;if(ownTransaction)db.exec('BEGIN IMMEDIATE');
    try{
      const head=this.head(draft.id),base=head?this.version(draft.id,head.revision):undefined;
      if(!head||head.retired||!base||head.revision!==draft.baseRevision||options.expectedRevision!==head.revision||
        !this.codingLayout(draft.id,head.revision)||this.needsRebuild(draft.id,head.revision,head.sequence)||draft.reuseBlocks>base.block_count||draft.reuseBlocks<base.block_count-1)
        throw new StoreError('Coding append base changed',409);
      const rawPrior=this.store.db.prepare("SELECT metadata_json FROM material_state WHERE id=? AND kind='material_coding_snapshot'").get(`mat_cs:${draft.id}:${head.revision}`) as {metadata_json:string}|undefined;
      const prior=rawPrior?JSON.parse(rawPrior.metadata_json) as {append_epoch:number|null;head_count:number|null}:undefined;
      if(!prior||prior.append_epoch!==snapshot.appendEpoch||prior.head_count===null||snapshot.headCount<prior.head_count)
        throw new StoreError('Coding append archive changed',409);
      const prefixIds=draft.artifacts?.some(a=>a.blockIds)?db.prepare(`SELECT json_extract(metadata_json,'$.block_id') AS block_id FROM material_state WHERE kind='material_block_version' AND item_id=? AND CAST(json_extract(metadata_json,'$.idx') AS INTEGER)<?
        AND CAST(json_extract(metadata_json,'$.from_sequence') AS INTEGER)<=? AND (json_extract(metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(metadata_json,'$.until_sequence') AS INTEGER)>?)`).all(draft.id,draft.reuseBlocks,head.sequence,head.sequence).map(b=>String(b.block_id)):[];
      assertArtifactBlocks(draft.artifacts,new Set([...prefixIds,...draft.blocks.map(b=>b.id)]));
      const {mode:_,baseRevision:__,reuseBlocks:___,blocks:____,...manifest}=draft,manifestJson=JSON.stringify(manifest);
      // Full revisions keep members in their own table; appended revisions may
      // also carry them in the manifest. Compare the same body and the actual
      // ordered members before treating an empty append as a no-op.
      const {members:_nextMembers,...nextBody}=manifest,{members:_priorMembers,...priorBody}=JSON.parse(base.manifest);
      const sameMembers=()=>{
        const rows=db.prepare(`SELECT json_extract(metadata_json,'$.id') AS id,target_type AS kind,target_id AS ref,json_extract(metadata_json,'$.source_revision') AS source_revision,json_extract(metadata_json,'$.locator') AS locator FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=? ORDER BY CAST(json_extract(metadata_json,'$.idx') AS INTEGER)`).all(materialRevOwnerId(draft.id,head.revision));
        return rows.length===draft.members.length&&rows.every((row,index)=>{
          const member=draft.members[index];return row.id===member.id&&row.kind===member.kind&&row.ref===member.ref&&row.source_revision===(member.revision??null)&&row.locator===(member.locator?JSON.stringify(member.locator):null);
        });
      };
      if(draft.blocks.length===0&&draft.reuseBlocks===base.block_count&&JSON.stringify(nextBody)===JSON.stringify(priorBody)&&sameMembers()){
        db.prepare("UPDATE material_state SET metadata_json=json_set(metadata_json,'$.archive_checkpoint',?,'$.head_count',?),updated_at=? WHERE id=? AND kind='material_coding_snapshot'")
          .run(snapshot.checkpoint,snapshot.headCount,new Date().toISOString(),`mat_cs:${draft.id}:${head.revision}`);
        if(ownTransaction)db.exec('COMMIT');return {...this.record(head,base),changed:false};
      }
      if(draft.origin.firstAt&&draft.origin.lastAt&&draft.origin.firstAt>draft.origin.lastAt)throw new StoreError('Invalid material time range');
      const prefix=draft.reuseBlocks?db.prepare(`SELECT CAST(json_extract(metadata_json,'$.end_offset') AS INTEGER) AS end_offset FROM material_state WHERE kind='material_block_version' AND item_id=? AND CAST(json_extract(metadata_json,'$.idx') AS INTEGER)=?
        AND CAST(json_extract(metadata_json,'$.from_sequence') AS INTEGER)<=? AND (json_extract(metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(metadata_json,'$.until_sequence') AS INTEGER)>?)`).get(draft.id,draft.reuseBlocks-1,head.sequence,head.sequence) as
        {end_offset:number}|undefined:undefined;
      if(draft.reuseBlocks&&!prefix)throw new StoreError('Coding append prefix missing',409);
      const revision=hash(JSON.stringify(draft)),sequence=head.sequence+1,now=new Date().toISOString();
      if(this.version(draft.id,revision))throw new StoreError('An older material revision cannot become current',409);
      db.prepare(`INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
        VALUES(?,?,'material_revision',?,'',?,1,?,?)`).run(materialRevisionId(draft.id,revision),draft.id,revision,JSON.stringify({sequence,manifest:JSON.parse(manifestJson),text_length:0,block_count:draft.reuseBlocks+draft.blocks.length,member_count:draft.members.length,asset_count:0,draft_hash:null}),now,now);
      db.prepare("INSERT OR REPLACE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_coding_snapshot',?,'',?,1,?,?)")
        .run(`mat_cs:${draft.id}:${revision}`,draft.id,revision,JSON.stringify({archive_checkpoint:snapshot.checkpoint,append_epoch:snapshot.appendEpoch,head_count:snapshot.headCount}),now,now);
      const replaced=db.prepare(`SELECT json_extract(metadata_json,'$.anchor_id') AS anchor_id FROM material_state WHERE kind='material_block_version' AND item_id=? AND CAST(json_extract(metadata_json,'$.idx') AS INTEGER)>=? AND json_extract(metadata_json,'$.until_sequence') IS NULL
        AND json_extract(metadata_json,'$.anchor_id') IS NOT NULL`).all(draft.id,draft.reuseBlocks) as {anchor_id:string}[];
      db.prepare("UPDATE material_state SET current=0,metadata_json=json_set(metadata_json,'$.until_sequence',?) WHERE kind='material_block_version' AND item_id=? AND CAST(json_extract(metadata_json,'$.idx') AS INTEGER)>=? AND json_extract(metadata_json,'$.until_sequence') IS NULL")
        .run(sequence,draft.id,draft.reuseBlocks);
      for(const row of replaced)this.store.invalidateMemoryEvidence(row.anchor_id);
      const searchable=Boolean(db.prepare("SELECT 1 FROM pipeline_work_queue WHERE id=? AND kind='material_index_request' AND current=1").get(`mat_idx:${draft.id}`));
      const insertPayload=db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_payload','1',?,'{}',1,?,?)");
      const insertVersion=db.prepare("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_block_version',?,?,?,1,?,?)");
      const insertEvidence=db.prepare("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_evidence',?,?,?,1,?,?)");
      const insertContext=db.prepare("INSERT OR REPLACE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_evidence_ctx','1','',?,1,?,?)");
      const insertDependency=db.prepare(`INSERT OR IGNORE INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('${MATERIAL_ANCHOR_OWNER}',?,'item',?,'${MATERIAL_ANCHOR_ROLE}','{}',?)`);
      let offset=prefix?.end_offset??0;
      for(const [i,block] of draft.blocks.entries()){
        const idx=draft.reuseBlocks+i;if(block.id!==`section-${idx}`)throw new StoreError('Coding append block order changed',409);
        const text=(block as Extract<MaterialBlock,{kind:'text'}>).text,payloadHash=hash(text),anchor=this.anchor(draft.id,revision,block.id);
        if(text.length>0)insertPayload.run(materialPayloadId(payloadHash),payloadHash,text,now,now);
        const end=offset+text.length;
        insertVersion.run(materialBlockVersionId(draft.id,revision,idx),draft.id,revision,payloadHash,JSON.stringify({from_sequence:sequence,until_sequence:null,idx,block_id:block.id,kind:'text',format:'markdown-fragment',asset_hash:null,mime_type:null,member_ids:block.memberIds,locator:block.locator??null,start_offset:offset,end_offset:end,anchor_id:anchor,source_chunk_id:null}),now,now);
        insertEvidence.run(materialEvidenceId(anchor),draft.id,revision,anchor,JSON.stringify({block_id:block.id}),now,now);
        if(block.kind==='text'&&block.evidenceContext)insertContext.run(`mat_ec:${anchor}`,anchor,JSON.stringify(block.evidenceContext),now,now);
        for(const input of this.blockDependencies(block,draft.members))insertDependency.run(anchor,input,now);
        offset=end;
      }
      const revOwner=materialRevOwnerId(draft.id,revision);
      const insertMember=db.prepare(`INSERT INTO evidence_links(owner_type,owner_id,target_type,target_id,role,metadata_json,created_at) VALUES('${MATERIAL_REV_OWNER}',?,?,?,?,?,?)`);
      for(const [index,member] of draft.members.entries())insertMember.run(revOwner,member.kind,member.ref,`member:${member.id}`,JSON.stringify({material_id:draft.id,revision,idx:index,id:member.id,kind:member.kind,ref:member.ref,source_revision:member.revision??null,locator:member.locator??null}),now);
      db.prepare("UPDATE material_state SET metadata_json=json_set(metadata_json,'$.text_length',?) WHERE id=? AND kind='material_revision'").run(offset,materialRevisionId(draft.id,revision));
      db.prepare("UPDATE material_state SET revision=?,current=1,metadata_json=json_set(metadata_json,'$.sequence',?,'$.kind',?,'$.device_id',?,'$.first_at',?,'$.last_at',?),updated_at=? WHERE id=? AND kind='material_head'")
        .run(revision,sequence,draft.kind,draft.origin.deviceId??null,draft.origin.firstAt??null,draft.origin.lastAt??null,now,materialHeadId(draft.id));
      if(head.revision!==revision||head.retired!==0)onMaterialHeadUpdated(db,draft.id,draft.origin.sourceId,sequence,revision,0,head.min_visible_sequence);
      this.replaceCodingRelations(draft.id,draft.codingRelations,priorBody.codingRelations);
      this.setSearchable(draft.id,searchable);
      this.notifyPublished({id:draft.id,revision,kind:draft.kind,sourceId:draft.origin.sourceId,...(draft.origin.deviceId?{deviceId:draft.origin.deviceId}:{}),occurredAt:now});
      if(ownTransaction)db.exec('COMMIT');return {...this.get(formatMaterialRef(draft.id,revision))!,changed:true};
    }catch(error){if(ownTransaction&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }

  list(args:{id?:string;sourceIds?:readonly string[];sourceId?:string;kind?:string;type?:LibraryMaterialType;deviceId?:string;after?:string;before?:string;limit?:number;cursor?:string;query?:string;order?:'source'|'library'}={}):MaterialPage {
    const limit=args.limit??30;if(!Number.isInteger(limit)||limit<1||limit>100)throw new StoreError('Invalid material page size');
    const hSeq="CAST(json_extract(h.metadata_json,'$.sequence') AS INTEGER)";
    const clauses=["h.kind='material_head'",'h.current=1',`${hSeq}>=CAST(COALESCE(json_extract(h.metadata_json,'$.min_visible_sequence'),1) AS INTEGER)`],values:(string|number)[]=[];
    if(args.sourceIds!==undefined){clauses.push('h.content_text IN (SELECT value FROM json_each(?))');values.push(JSON.stringify(args.sourceIds));}
    if(args.query){const terms=args.query.trim().split(/\s+/).filter(Boolean);for(const term of terms){
      const codingBoundary=`EXISTS(SELECT 1 FROM material_state left_block
        JOIN material_state right_block ON right_block.kind='material_block_version' AND right_block.item_id=left_block.item_id AND CAST(json_extract(right_block.metadata_json,'$.idx') AS INTEGER)=CAST(json_extract(left_block.metadata_json,'$.idx') AS INTEGER)+1
        LEFT JOIN item_chunks lsc ON lsc.id=json_extract(left_block.metadata_json,'$.source_chunk_id')
        LEFT JOIN material_state left_payload ON left_payload.id='mp:'||left_block.content_text AND left_payload.kind='material_payload'
        LEFT JOIN item_chunks rsc ON rsc.id=json_extract(right_block.metadata_json,'$.source_chunk_id')
        LEFT JOIN material_state right_payload ON right_payload.id='mp:'||right_block.content_text AND right_payload.kind='material_payload'
        WHERE left_block.kind='material_block_version' AND left_block.item_id=h.item_id AND CAST(json_extract(left_block.metadata_json,'$.from_sequence') AS INTEGER)<=${hSeq}
          AND (json_extract(left_block.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(left_block.metadata_json,'$.until_sequence') AS INTEGER)>${hSeq})
          AND CAST(json_extract(right_block.metadata_json,'$.from_sequence') AS INTEGER)<=${hSeq} AND (json_extract(right_block.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(right_block.metadata_json,'$.until_sequence') AS INTEGER)>${hSeq})
          AND instr(substr(COALESCE(lsc.text,left_payload.content_text,''),-?)||substr(COALESCE(rsc.text,right_payload.content_text,''),1,?),?)>0)`;
      const longCoding=`instr((SELECT group_concat(text,'') FROM (SELECT ${BLOCK_TEXT} AS text FROM material_state b
        ${BLOCK_TEXT_JOIN} WHERE b.kind='material_block_version' AND b.item_id=h.item_id AND CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER)<=${hSeq}
        AND (json_extract(b.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER)>${hSeq}) ORDER BY CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER))),?)>0`;
      if([...term].length>=3){
        const match='"'+term.replaceAll('"','""')+'"';
        clauses.push(`EXISTS(SELECT 1 FROM material_state s WHERE s.id='mat_srch:'||h.item_id AND s.kind='material_searchable') AND (
          h.item_id IN (SELECT item_id FROM items_fts WHERE items_fts MATCH ? AND kind='material')
          OR EXISTS(SELECT 1 FROM items_fts JOIN material_state b ON b.kind='material_block_version' AND b.rowid=CAST(items_fts.item_id AS INTEGER)
            WHERE items_fts MATCH ? AND items_fts.kind='material_block' AND b.item_id=h.item_id AND CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER)<=${hSeq}
            AND (json_extract(b.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER)>${hSeq}))
          OR ${codingBoundary}${term.length>12000?` OR ${longCoding}`:''})`);
        values.push(match,match,term.length,term.length,term,...(term.length>12000?[term]:[]));
      }else{
        clauses.push(`EXISTS(SELECT 1 FROM material_state s WHERE s.id='mat_srch:'||h.item_id AND s.kind='material_searchable') AND (
          EXISTS(SELECT 1 FROM material_state b ${BLOCK_TEXT_JOIN}
            WHERE b.kind='material_block' AND b.item_id=h.item_id AND b.revision=h.revision AND instr(${BLOCK_TEXT},?)>0)
          OR EXISTS(SELECT 1 FROM material_state b ${BLOCK_TEXT_JOIN}
            WHERE b.kind='material_block_version' AND b.item_id=h.item_id AND CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER)<=${hSeq} AND (json_extract(b.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER)>${hSeq})
              AND instr(${BLOCK_TEXT},?)>0)
          OR ${codingBoundary})`);
        values.push(term,term,term.length,term.length,term);
      }
    }}
    for(const [key,column] of [['sourceId','h.content_text'],['kind',"json_extract(h.metadata_json,'$.kind')"],['deviceId',"json_extract(h.metadata_json,'$.device_id')"]] as const)if(args[key]){clauses.push(`${column}=?`);values.push(args[key]!);}
    if(args.id){clauses.push('h.id=?');values.push(materialHeadId(parseId(args.id)));}
    if(args.type){const predicate=materialTypePredicate(args.type);clauses.push(predicate.sql);values.push(...predicate.values);}
    const hLastAt="json_extract(h.metadata_json,'$.last_at')";
    const hFirstAt="json_extract(h.metadata_json,'$.first_at')";
    const librarySort=`COALESCE(${hLastAt},h.updated_at)`;
    if(args.after){const after=new Date(args.after).toISOString();clauses.push(args.order==='library'?`${librarySort}>=?`:args.order==='source'?`julianday(${hLastAt})>=julianday(?)`:`${hLastAt}>=?`);values.push(after);}
    if(args.before){const before=new Date(args.before).toISOString();clauses.push(args.order==='library'?`${librarySort}<?`:args.order==='source'?`julianday(${hFirstAt})<julianday(?)`:`${hFirstAt}<?`);values.push(before);}
    const sort=args.order==='library'?librarySort:args.order==='source'?`strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(${hLastAt},${hFirstAt},h.updated_at))`:'h.updated_at';
    if(args.cursor){
      let cursor:{u:string;id:string};try{cursor=JSON.parse(Buffer.from(args.cursor,'base64url').toString()) as typeof cursor;if(typeof cursor.u!=='string'||!materialIdSchema.safeParse(cursor.id).success)throw Error();}catch{throw new StoreError('Invalid material cursor');}
      clauses.push(`(${sort}<? OR (${sort}=? AND h.item_id<?))`);const seek=args.order==='source'?new Date(cursor.u).toISOString():cursor.u;values.push(seek,seek,cursor.id);
    }
    const rows=this.store.db.prepare(`SELECT ${HEAD_COLS},${sort} AS sort_at,${REV_COLS} FROM material_state h JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision' WHERE ${clauses.join(' AND ')} ORDER BY ${sort} DESC,h.item_id DESC LIMIT ?`).all(...values,limit+1) as (HeadRow&RevisionRow&{sort_at:string})[];
    const page=rows.slice(0,limit).map(row=>this.record(row,row,false)).filter(material=>!args.query||this.derivedAllowed(material));
    const last=rows.length>limit?rows[limit-1]:undefined;
    return {items:page,nextCursor:last?Buffer.from(JSON.stringify({u:last.sort_at,id:last.id})).toString('base64url'):null};
  }

  /** Batch-extract bounded list excerpts and file capture identities for a page of materials. */
  browsePreviews(items:readonly MaterialRecord[],extractFileExcerpt?:(blocks:readonly MaterialBrowseFileBlock[])=>string|undefined):Map<string,MaterialBrowsePreview> {
    const result=new Map<string,MaterialBrowsePreview>();
    if(!items.length)return result;
    const byId=new Map<string,MaterialRecord>();
    for(const item of items)byId.set(item.id,item);
    const ensure=(ref:string)=>{let entry=result.get(ref);if(!entry){entry={};result.set(ref,entry);}return entry;};

    // 1. Resolve first capture member (idx=0) for mote.file materials at their exact requested revision.
    const fileItems=items.filter(item=>item.kind==='mote.file');
    if(fileItems.length){
      const memberRows=this.store.db.prepare(`WITH req(id,rev) AS (SELECT json_extract(value,'$.id'),json_extract(value,'$.rev') FROM json_each(?))
        SELECT req.id AS material_id,req.rev AS revision,m.target_id AS ref
        FROM req JOIN evidence_links m ON m.owner_type='${MATERIAL_REV_OWNER}' AND m.owner_id=req.id||'@'||req.rev AND CAST(json_extract(m.metadata_json,'$.idx') AS INTEGER)=0 AND m.target_type='capture'`)
        .all(JSON.stringify(fileItems.map(item=>({id:item.id,rev:item.revision})))) as {material_id:string;revision:string;ref:string}[];
      for(const row of memberRows){
        const item=byId.get(row.material_id);
        if(!item||item.revision!==row.revision)continue;
        if(/^capture:[a-f0-9-]{36}$/i.test(row.ref))ensure(item.ref).captureId=row.ref.slice(8);
      }
    }

    const readable=items.filter(item=>item.textLength>0&&item.coverage.reason!=='source_evidence_changed'&&this.derivedAllowed(item));
    if(!readable.length)return result;

    const regularItems:MaterialRecord[]=[];
    const fileSourceItems:MaterialRecord[]=[];
    const codingItems:MaterialRecord[]=[];
    for(const item of readable){
      if(this.codingLayout(item.id,item.revision))codingItems.push(item);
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
      const rows=this.store.db.prepare(`WITH req(id,rev) AS (SELECT json_extract(value,'$.id'),json_extract(value,'$.rev') FROM json_each(?))
        SELECT b.item_id AS material_id,b.revision,CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER) AS idx,json_extract(b.metadata_json,'$.kind') AS kind,json_extract(b.metadata_json,'$.format') AS format,CAST(json_extract(b.metadata_json,'$.start_offset') AS INTEGER) AS start_offset,CAST(json_extract(b.metadata_json,'$.end_offset') AS INTEGER) AS end_offset,substr(${BLOCK_TEXT},1,256) payload
        FROM req
        JOIN material_state b ON b.kind='material_block' AND b.item_id=req.id AND b.revision=req.rev
        ${BLOCK_TEXT_JOIN}
        WHERE CAST(json_extract(b.metadata_json,'$.start_offset') AS INTEGER)<240 AND CAST(json_extract(b.metadata_json,'$.end_offset') AS INTEGER)>0
        ORDER BY b.item_id,CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)`).all(JSON.stringify(regularItems.map(item=>({id:item.id,rev:item.revision})))) as {material_id:string;revision:string;idx:number;kind:string;format:string|null;start_offset:number;end_offset:number;payload:string}[];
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
      const rows=this.store.db.prepare(`WITH req(id,rev) AS (SELECT json_extract(value,'$.id'),json_extract(value,'$.rev') FROM json_each(?)),
        ranked AS (
          SELECT b.item_id AS material_id,b.revision,CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER) AS idx,json_extract(b.metadata_json,'$.block_id') AS block_id,json_extract(b.metadata_json,'$.kind') AS kind,json_extract(b.metadata_json,'$.format') AS format,json_extract(b.metadata_json,'$.member_ids') AS member_ids,json_extract(b.metadata_json,'$.locator') AS locator,json_extract(b.metadata_json,'$.mime_type') AS mime_type,b.content_text AS payload_hash,json_extract(b.metadata_json,'$.source_chunk_id') AS source_chunk_id,
            ROW_NUMBER() OVER (PARTITION BY b.item_id ORDER BY CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)) AS rn
          FROM req
          JOIN material_state b ON b.kind='material_block' AND b.item_id=req.id AND b.revision=req.rev
          WHERE CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)<16 AND json_extract(b.metadata_json,'$.kind')='text'
        )
        SELECT r.material_id,r.revision,r.idx,r.block_id,r.kind,r.format,r.member_ids,r.locator,r.mime_type,r.rn,
          CASE
            WHEN r.format IN ('json','speech-text') THEN CASE WHEN length(COALESCE(sc.text,p.content_text,''))<=4096 THEN COALESCE(sc.text,p.content_text,'') ELSE NULL END
            ELSE substr(COALESCE(sc.text,p.content_text,''),1,256)
          END AS payload
        FROM ranked r
        LEFT JOIN item_chunks sc ON sc.id=r.source_chunk_id
        LEFT JOIN material_state p ON p.id='mp:'||r.payload_hash AND p.kind='material_payload'
        WHERE r.rn<=4
        ORDER BY r.material_id,r.idx`).all(JSON.stringify(fileSourceItems.map(item=>({id:item.id,rev:item.revision})))) as {material_id:string;revision:string;idx:number;block_id:string;kind:'text'|'asset';format:string|null;member_ids:string;locator:string|null;mime_type:string|null;rn:number;payload:string|null}[];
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
      const rows=this.store.db.prepare(`WITH req(id,seq) AS (SELECT json_extract(value,'$.id'),CAST(json_extract(value,'$.seq') AS INTEGER) FROM json_each(?))
        SELECT b.item_id AS material_id,CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER) AS from_sequence,CASE WHEN json_extract(b.metadata_json,'$.until_sequence') IS NULL THEN NULL ELSE CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER) END AS until_sequence,CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER) AS idx,json_extract(b.metadata_json,'$.kind') AS kind,json_extract(b.metadata_json,'$.format') AS format,CAST(json_extract(b.metadata_json,'$.start_offset') AS INTEGER) AS start_offset,CAST(json_extract(b.metadata_json,'$.end_offset') AS INTEGER) AS end_offset,substr(${BLOCK_TEXT},1,256) payload
        FROM req
        JOIN material_state b ON b.kind='material_block_version' AND b.item_id=req.id AND CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER)<=req.seq AND (json_extract(b.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER)>req.seq)
        ${BLOCK_TEXT_JOIN}
        WHERE CAST(json_extract(b.metadata_json,'$.start_offset') AS INTEGER)<240 AND CAST(json_extract(b.metadata_json,'$.end_offset') AS INTEGER)>0
        ORDER BY b.item_id,CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)`).all(JSON.stringify(codingItems.map(item=>({id:item.id,seq:item.sequence})))) as {material_id:string;from_sequence:number;until_sequence:number|null;idx:number;kind:string;format:string|null;start_offset:number;end_offset:number;payload:string}[];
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
  read(ref:string,args:{offset?:number;length?:number}={}):MaterialReadPage {
    const material=this.get(ref);if(!material)throw new StoreError('Material not found',404);
    this.assertDerivedRead(material);
    if(material.coverage.reason==='source_evidence_changed')throw new StoreError('Material source evidence changed; reconstruction is pending',409);
    const offset=args.offset??0,length=args.length??4000;
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<1||length>12000)throw new StoreError('Invalid material read range');
    const total=material.textLength;if(offset>total)throw new StoreError('Material read offset exceeds length',416);
    const end=Math.min(total,offset+length),{id,revision}=parseMaterialRef(material.ref);
    const readCols=`json_extract(b.metadata_json,'$.block_id') AS block_id,json_extract(b.metadata_json,'$.anchor_id') AS anchor_id,json_extract(b.metadata_json,'$.kind') AS kind,json_extract(b.metadata_json,'$.format') AS format,${BLOCK_TEXT} AS payload,json_extract(b.metadata_json,'$.asset_hash') AS asset_hash,json_extract(b.metadata_json,'$.mime_type') AS mime_type,json_extract(b.metadata_json,'$.member_ids') AS member_ids,json_extract(b.metadata_json,'$.locator') AS locator,CAST(json_extract(b.metadata_json,'$.start_offset') AS INTEGER) AS start_offset,CAST(json_extract(b.metadata_json,'$.end_offset') AS INTEGER) AS end_offset`;
    const rows=this.codingLayout(id,revision!)?this.store.db.prepare(`SELECT ${readCols}
      FROM material_state b ${BLOCK_TEXT_JOIN}
      WHERE b.kind='material_block_version' AND b.item_id=? AND ${BV_ACTIVE}
        AND CAST(json_extract(b.metadata_json,'$.end_offset') AS INTEGER)>? AND CAST(json_extract(b.metadata_json,'$.start_offset') AS INTEGER)<? ORDER BY CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER) LIMIT 65`).all(id,material.sequence,material.sequence,offset,end) as BlockRow[]:
      this.store.db.prepare(`SELECT ${readCols}
      FROM material_state b ${BLOCK_TEXT_JOIN}
      WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? AND CAST(json_extract(b.metadata_json,'$.end_offset') AS INTEGER)>? AND CAST(json_extract(b.metadata_json,'$.start_offset') AS INTEGER)<? ORDER BY CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER) LIMIT 65`).all(id,revision!,offset,end) as BlockRow[];
    const selected=rows.slice(0,64),pageEnd=rows.length>64?Math.min(end,selected.at(-1)!.end_offset):end;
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
      spans.push({attributionContext:this.rangeContext(material,memberIds),blockId:row.block_id,kind:row.kind,...(row.format?{format:row.format}:{}),
        ...(row.anchor_id?{evidenceId:row.anchor_id,evidenceOffset:start-row.start_offset}:{}),
        pageRange:{start:pageStart,end:text.length},materialRange:{start, end:stop},
        memberIds,...(row.locator?{locator:JSON.parse(row.locator) as Record<string,unknown>}:{}) ,
        ...(row.asset_hash?{asset:{hash:row.asset_hash,mimeType:row.mime_type!}}:{})});
    }
    const nextOffset=cursor<total?cursor:null;
    return {material,text,textRange:{offset,total,nextOffset},spans};
  }

  /** Named-product ranges are resolved by the content authority, not by a plugin reading SQL or paths. */
  product(ref:string,key:string,args:{offset?:number;length?:number}={}){
    const pin=this.input(ref,[key]);if(!pin?.ready)throw new StoreError('Material product is not ready',409);
    const material=this.get(ref)!,artifact=material.artifacts?.find(value=>value.key===key);
    const offset=args.offset??0,length=args.length??4000;
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(length)||length<1||length>12000)throw new StoreError('Invalid product range',400);
    if(!artifact?.blockIds){const page=this.read(ref,{offset,length});return {pin,pages:[page],ranges:[{ref,offset,length:page.text.length}]};}
    const coding=this.codingLayout(material.id,material.revision);
    const rows=this.store.db.prepare(coding?`SELECT CAST(json_extract(metadata_json,'$.start_offset') AS INTEGER) AS start_offset,CAST(json_extract(metadata_json,'$.end_offset') AS INTEGER) AS end_offset FROM material_state WHERE kind='material_block_version' AND item_id=? AND CAST(json_extract(metadata_json,'$.from_sequence') AS INTEGER)<=? AND (json_extract(metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(metadata_json,'$.until_sequence') AS INTEGER)>?) AND json_extract(metadata_json,'$.block_id') IN (SELECT value FROM json_each(?)) ORDER BY CAST(json_extract(metadata_json,'$.idx') AS INTEGER)`:
      `SELECT CAST(json_extract(metadata_json,'$.start_offset') AS INTEGER) AS start_offset,CAST(json_extract(metadata_json,'$.end_offset') AS INTEGER) AS end_offset FROM material_state WHERE kind='material_block' AND item_id=? AND revision=? AND json_extract(metadata_json,'$.block_id') IN (SELECT value FROM json_each(?)) ORDER BY CAST(json_extract(metadata_json,'$.idx') AS INTEGER)`)
      .all(material.id,...(coding?[material.sequence,material.sequence]:[material.revision]),JSON.stringify(artifact.blockIds)) as {start_offset:number;end_offset:number}[];
    const total=rows.reduce((n,row)=>n+row.end_offset-row.start_offset,0);if(offset>total)throw new StoreError('Product offset exceeds length',416);
    let remaining=length,skip=offset;const pages:MaterialReadPage[]=[],ranges:{ref:string;offset:number;length:number}[]=[];
    for(const row of rows){const size=row.end_offset-row.start_offset;if(skip>=size){skip-=size;continue;}
      const readLength=Math.min(remaining,size-skip),range={ref,offset:row.start_offset+skip,length:readLength};
      if(readLength>0){
        let page:MaterialReadPage;
        try{page=this.read(ref,range);}catch(error){if(pages.length&&error instanceof StoreError&&error.cause===MATERIAL_CHARACTER_WINDOW)break;throw error;}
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
  conversationInputs(ref:string,ranges:readonly {id:string;offset:number;length:number}[]){
    const material=this.get(ref);if(!material||material.kind!=='mote.coding-session'||material.schemaVersion<CODING_DIALOGUE_SCHEMA_VERSION)throw new StoreError('Clean conversation unavailable',409);
    const result=ranges.map(range=>{
      const row=this.store.db.prepare(`SELECT CAST(json_extract(b.metadata_json,'$.start_offset') AS INTEGER) AS start_offset,CAST(json_extract(b.metadata_json,'$.end_offset') AS INTEGER) AS end_offset,(CAST(json_extract(b.metadata_json,'$.end_offset') AS INTEGER)-CAST(json_extract(b.metadata_json,'$.start_offset') AS INTEGER)) characters FROM material_state b WHERE b.kind='material_block_version' AND b.item_id=? AND json_extract(b.metadata_json,'$.anchor_id')=?
        AND ${BV_ACTIVE}`).get(material.id,range.id,material.sequence,material.sequence);
      if(!row||range.offset<0||range.length<1||range.offset+range.length>Number(row.characters))throw new StoreError('Conversation original range changed',409);
      return {ref:material.ref,offset:Number(row.start_offset)+range.offset,length:range.length};
    }).sort((a,b)=>a.offset-b.offset);
    const pages:typeof result=[];
    for(const next of result){const prior=pages.at(-1);if(prior&&next.offset===prior.offset+prior.length&&prior.length+next.length<=12000)prior.length+=next.length;else pages.push(next);}
    return pages;
  }

  /** A presentation plugin can decode one bounded, immutable block without
   * assembling the whole material. Never exposed as a model tool. */
  block(ref:string,index:number):{material:MaterialRecord;block:MaterialStoredBlock}|undefined {
    const material=this.get(ref);if(!material)throw new StoreError('Material not found',404);
    this.assertDerivedRead(material);
    if(material.coverage.reason==='source_evidence_changed')throw new StoreError('Material source evidence changed; reconstruction is pending',409);
    if(!Number.isSafeInteger(index)||index<0||index>material.blockCount)throw new StoreError('Invalid material block index');
    if(index===material.blockCount)return;
    const columns=`json_extract(b.metadata_json,'$.block_id') AS block_id,json_extract(b.metadata_json,'$.kind') AS kind,json_extract(b.metadata_json,'$.format') AS format,${BLOCK_TEXT} AS payload,json_extract(b.metadata_json,'$.asset_hash') AS asset_hash,json_extract(b.metadata_json,'$.mime_type') AS mime_type,json_extract(b.metadata_json,'$.member_ids') AS member_ids,json_extract(b.metadata_json,'$.locator') AS locator`;
    const row=(this.codingLayout(material.id,material.revision)?this.store.db.prepare(`SELECT ${columns} FROM material_state b ${BLOCK_TEXT_JOIN} WHERE b.kind='material_block_version' AND b.item_id=? AND CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)=? AND ${BV_ACTIVE}`).get(material.id,index,material.sequence,material.sequence):this.store.db.prepare(`SELECT ${columns} FROM material_state b ${BLOCK_TEXT_JOIN} WHERE b.id=? AND b.kind='material_block'`).get(materialBlockId(material.id,material.revision,index))) as BlockRow|undefined;
    if(!row)throw new StoreError('Material block is unavailable',404);
    const memberIds=JSON.parse(row.member_ids) as string[];
    return {material,block:{attributionContext:this.rangeContext(material,memberIds),id:row.block_id,kind:row.kind,text:row.payload,...(row.format?{format:row.format}:{}),memberIds,...(row.locator?{locator:JSON.parse(row.locator)}:{}),...(row.asset_hash?{asset:{hash:row.asset_hash,mimeType:row.mime_type!}}:{})}};
  }

  members(ref:string,args:{offset?:number;limit?:number}={}):MaterialMemberPage {
    const material=this.get(ref);if(!material)throw new StoreError('Material not found',404);
    const offset=args.offset??0,limit=args.limit??100;
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>200)throw new StoreError('Invalid member range');
    const {id,revision}=parseMaterialRef(material.ref);
    const rows=this.store.db.prepare(`SELECT json_extract(metadata_json,'$.id') AS id,target_type AS kind,target_id AS ref,json_extract(metadata_json,'$.source_revision') AS source_revision,json_extract(metadata_json,'$.locator') AS locator FROM evidence_links WHERE owner_type='${MATERIAL_REV_OWNER}' AND owner_id=? AND CAST(json_extract(metadata_json,'$.idx') AS INTEGER)>=? ORDER BY CAST(json_extract(metadata_json,'$.idx') AS INTEGER) LIMIT ?`).all(materialRevOwnerId(id,revision!),offset,limit) as {id:string;kind:string;ref:string;source_revision:string|null;locator:string|null}[];
    return {items:rows.map(row=>({id:row.id,kind:row.kind,ref:row.ref,...(row.source_revision?{revision:row.source_revision}:{}),...(row.locator?{locator:JSON.parse(row.locator)}:{})})),
      nextOffset:offset+rows.length<material.memberCount?offset+rows.length:null,total:material.memberCount};
  }

  retire(id:string,options:{expectedRevision:string}):{id:string;revision:string;retired:true} {
    parseId(id);parseRevision(options.expectedRevision);
    const db=this.store.db,ownTransaction=!db.isTransaction;
    if(ownTransaction)db.exec('BEGIN IMMEDIATE');
    try{
      const head=this.head(id);if(!head)throw new StoreError('Material not found',404);
      if(head.retired){if(ownTransaction)db.exec('COMMIT');return {id,revision:head.revision,retired:true};}
      if(head.revision!==options.expectedRevision)throw new StoreError('Material revision changed; refresh and retry',409);
      this.setSearchable(id,false);
      // Generic retirement keeps its prior clearing contract. An organizer may
      // run after an ordinary original deletion already retired these exact
      // anchors; it must not relabel that proven ordinary mutation as privacy.
      const erase=this.store.db.prepare("SELECT content_text AS id FROM material_state WHERE kind='material_evidence' AND item_id=?").all(id).map(row=>String(row.id)).filter(anchor=>!retiredConversationRoot(this.store,anchor));
      if(erase.length)this.store.invalidateConversationAnswers(erase,true);
      for(const anchor of this.evidenceIds(id))this.store.invalidateMemoryEvidence(anchor);
      const now=new Date().toISOString(),revision=hash(JSON.stringify(['retire',id,head.revision])),sequence=head.sequence+1;
      db.prepare("INSERT INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_revision',?,'',?,1,?,?)").run(materialRevisionId(id,revision),id,revision,JSON.stringify({sequence,manifest:{id,kind:head.kind,retired:true},text_length:0,block_count:0,member_count:0,asset_count:0,draft_hash:null}),now,now);
      db.prepare("UPDATE material_state SET revision=?,current=0,metadata_json=json_set(metadata_json,'$.sequence',?),updated_at=? WHERE id=? AND kind='material_head'").run(revision,sequence,now,materialHeadId(id));
      onMaterialHeadUpdated(db,id,head.source_id,sequence,revision,1,head.min_visible_sequence);
      if(ownTransaction)db.exec('COMMIT');return {id,revision,retired:true};
    }catch(error){if(ownTransaction&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  /** Explicit privacy erasure removes all revisions, payloads unique to them and asset refs. */
  forget(id:string):boolean {
    parseId(id);
    const db=this.store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    let deleted=false;
    try{
      forgetRetiredConversationRoots(this.store,{materialId:id});
      this.store.revokeReleasedMemory({materialId:id});
      this.setSearchable(id,false);
      for(const anchor of db.prepare("SELECT content_text AS id FROM material_state WHERE kind='material_evidence' AND item_id=?").all(id))this.store.invalidateMemoryEvidence(String(anchor.id),true);
      const preparedMat=onMaterialsDeleted(db,[id],{removeQuestionLinks:true,removeExports:true});
      const removed=deleteMaterialsRows(db,[id]);
      finishMaterialsDeletion(db,preparedMat);
      this.pruneIndexes();
      deleted=removed.length>0;
      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
    if(deleted)this.invalidation.onItemsForgotten({materialIds:[id]});
    return deleted;
  }
}
