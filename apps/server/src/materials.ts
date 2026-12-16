import {forgetRetiredConversationRoots,retiredConversationRoot} from './conversation-retention.js';
import type {StatementSync} from 'node:sqlite';
import {MaterialCatalog} from './material-catalog.js';
import {installSchemaPlan} from './schema-installation.js';
import {materialSchemaInstallation} from './material-schema.js';
import {CODING_DIALOGUE_SCHEMA_VERSION,documentSchema,attributionContextSchema,ownerRelationSchema,sourceOwnerAccountSchema,unknownAttributionContext,type AttributionContext,type OwnerRelation,type CaptureRecord} from '@mote/shared';
import {encodeMemoryPrivate,decodeMemoryPrivate} from './plugins/memory-private-storage.js';
import {parseCallRecordingFilename} from './call-recording-metadata.js';
import type {OwnerIdentityService} from './owner-identity.js';
import type {VoiceprintService} from './voiceprints.js';
import {createHash} from 'node:crypto';
import {z} from 'zod';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {installEvidenceDependencies} from './evidence-dependencies.js';
import {materialDependencyStatus,materialRequirementsSchema,type MaterialInputPin} from './material-readiness.js';
import {materialIndexRuntime,type MaterialIndexRuntime,type MaterialIndexStatus} from './material-index.js';
import type {ExecutionEngine} from './execution-engine.js';
import {ImportAttributionStore} from './import-attribution.js';
import {RecordContextStore} from './record-context.js';
import {SourceContextStore} from './source-context.js';
import {captureContextMembers,isCaptureContextSourceId} from './capture-context.js';
import type {LibraryMaterialType} from '@mote/shared';
import {materialTypePredicate} from './material-type-filter.js';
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
const currentEvidenceSelection=`SELECT e.id,h.source_id,h.sequence,h.min_visible_sequence,h.retired,h.revision,e.revision evidence_revision,e.invalidated,
    EXISTS(SELECT 1 FROM material_blocks b WHERE b.material_id=h.id AND b.revision=h.revision AND b.anchor_id=e.id) snapshot_active,
    EXISTS(SELECT 1 FROM material_block_versions b WHERE b.anchor_id=e.id AND b.material_id=h.id AND b.from_sequence<=h.sequence
      AND (b.until_sequence IS NULL OR b.until_sequence>h.sequence)) coding_active
    FROM material_evidence e JOIN material_heads h ON h.id=e.material_id`;
const currentEvidenceAllowed=(row:CurrentEvidenceRow|undefined)=>Boolean(row&&!row.retired&&!row.invalidated&&row.sequence>=row.min_visible_sequence&&(row.snapshot_active||row.coding_active));

/** Load immutable original coordinates by the requested anchor IDs. */
export function prepareMaterialEvidenceUriLookup(db:Store['db']){
  // A head-first join can scan all retained evidence for a single requested ID.
  const anchors=db.prepare(`SELECT e.id,e.material_id,e.revision,e.block_id FROM json_each(?) wanted
    CROSS JOIN material_evidence e ON e.id=wanted.value
    CROSS JOIN material_heads h ON h.id=e.material_id WHERE h.retired=0`);
  return (ids:readonly string[]):ReadonlyMap<string,string>=>{
    const rows=anchors.all(JSON.stringify([...new Set(ids)])) as {id:string;material_id:string;revision:string;block_id:string}[];
    return new Map(rows.map(anchor=>[anchor.id,`material:${anchor.material_id}@${anchor.revision}#${anchor.block_id}`]));
  };
}
type BlockRow={block_id:string;anchor_id?:string|null;kind:'text'|'asset';format:string|null;payload:string;asset_hash:string|null;mime_type:string|null;member_ids:string;locator:string|null;start_offset:number;end_offset:number};
const canonicalContext=(value:unknown):unknown=>Array.isArray(value)?value.map(canonicalContext):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonicalContext(item)])):value;
/** Catalogs and range descriptors carry authority identities, never declaration prose. */
const contextMetadata=(context:AttributionContext):AttributionContext=>{const {ownerStatements:_,importStatements:__,sourceContextStatements:___,recordContextStatements:____,ownerIdentity:_oi,voiceprintSpeakers:_vp,callParticipantContext:_cp,...metadata}=context;return metadata;};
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
  onContextChanged?:(materialId:string,cause?:'attribution'|'derived')=>void;
  /** Trusted host event journal hook. It runs inside the publication
   * transaction and must never perform network I/O. */
  onPublished?:(event:MaterialPublicationEvent)=>void;
  private pendingDerivation?:{id:string;value:MaterialDerivation};
  private derivedRead?:(material:MaterialRecord,derivation:MaterialDerivation)=>boolean;
  readonly catalog=new MaterialCatalog(this);
  private readonly importAttribution:ImportAttributionStore;
  private readonly sourceContexts:SourceContextStore;
  private readonly recordContexts:RecordContextStore;
  private ownerIdentity?:Pick<OwnerIdentityService,'attributionSnapshot'|'resolveCallContext'>;
  private voiceprints?:Pick<VoiceprintService,'getCallAttributions'>;
  private captureTitleStatement?:StatementSync;
  constructor(readonly store:Store){
    this.importAttribution=new ImportAttributionStore(store);
    this.sourceContexts=new SourceContextStore(store);
    this.recordContexts=new RecordContextStore(store);
    installSchemaPlan(store.db,[materialSchemaInstallation]);
    installEvidenceDependencies(store);
  }

  /** Bind Central owner-identity and voiceprint services so every authorized
   * open read automatically carries structured identity, voiceprint, and
   * call-participant metadata without altering persisted Material manifests. */
  bindIdentityServices(services:{ownerIdentity?:Pick<OwnerIdentityService,'attributionSnapshot'|'resolveCallContext'>;voiceprints?:Pick<VoiceprintService,'getCallAttributions'>}){
    if(services.ownerIdentity!==undefined)this.ownerIdentity=services.ownerIdentity;
    if(services.voiceprints!==undefined)this.voiceprints=services.voiceprints;
  }

  private enrichOpenAttribution(context:AttributionContext,captureIds:readonly string[]):AttributionContext {
    const ownerIdentity=this.ownerIdentity?.attributionSnapshot();
    let voiceprintSpeakers:AttributionContext['voiceprintSpeakers'];
    let callParticipantContext:AttributionContext['callParticipantContext'];

    if(captureIds.length){
      const uniqueIds=[...new Set(captureIds)].slice(0,16);
      if(this.voiceprints){
        const byLabel=new Map<string,NonNullable<AttributionContext['voiceprintSpeakers']>[number]>();
        for(const captureId of uniqueIds){
          for(const attr of this.voiceprints.getCallAttributions(captureId)){
            const existing=byLabel.get(attr.speakerLabel);
            if(!existing||attr.confidence>existing.confidence){
              byLabel.set(attr.speakerLabel,{
                speakerLabel:attr.speakerLabel,
                name:attr.name,
                role:attr.role,
                confidence:attr.confidence,
                matchBasis:attr.matchBasis,
              });
            }
          }
        }
        if(byLabel.size)voiceprintSpeakers=[...byLabel.values()].slice(0,32);
      }
      const titleStmt=(this.captureTitleStatement??=this.store.db.prepare("SELECT json_extract(json,'$.windowTitle') AS title FROM captures WHERE id=?"));
      for(const captureId of uniqueIds){
        const row=titleStmt.get(captureId) as {title?:string|null}|undefined;
        const title=typeof row?.title==='string'?row.title:'';
        if(!title)continue;
        const resolved=this.ownerIdentity
          ?this.ownerIdentity.resolveCallContext(title)
          :(()=>{
            const meta=parseCallRecordingFilename(title);
            return meta.isCallRecording?{isCallRecording:true as const,...(meta.contactName?{contactName:meta.contactName}:{}),...(meta.phoneNumber?{phoneNumber:meta.phoneNumber}:{}),isServiceNumber:meta.isServiceNumber,ownerAlwaysPresent:false}:undefined;
          })();
        if(resolved){callParticipantContext=resolved;break;}
      }
    }

    return {
      ...context,
      ...(ownerIdentity?{ownerIdentity}:{}),
      ...(voiceprintSpeakers?.length?{voiceprintSpeakers}:{}),
      ...(callParticipantContext?{callParticipantContext}:{}),
    };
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

  /** The current manifest owns overrides; source prose never enters this resolver. */
  private resolveContext(id:string,sourceId:string,correction?:AttributionContext['correction']):AttributionContext {
    const row=this.store.db.prepare('SELECT json FROM source_connections WHERE id=?').get(sourceId);
    const source=row?JSON.parse(String(row.json)):undefined;
    const declaration=source&&(source.ownerRelation!==undefined||source.ownerRelationVersion)?{sourceId,version:source.ownerRelationVersion??1,ownerRelation:source.ownerRelation===undefined?null:ownerRelationSchema.parse(source.ownerRelation)}:undefined;
    const ownerAccount=source?.ownerAccount!==undefined?sourceOwnerAccountSchema.parse(source.ownerAccount):undefined;
    const previous=this.head(id),manifest=previous&&this.version(id,previous.revision);
    const savedContext=manifest?JSON.parse(manifest.manifest).attributionContext:undefined;
    const saved=savedContext?.correction;
    const effectiveCorrection=correction??(this.pendingCorrection?.id===id?this.pendingCorrection.correction:undefined)??saved;
    const sourceContext=source?this.sourceContexts.identity(sourceId):undefined;
    return attributionContextSchema.parse({version:1,ownerRelation:effectiveCorrection?.ownerRelation??declaration?.ownerRelation??'unknown',
      basis:effectiveCorrection?.ownerRelation!=null?'owner_material':declaration?.ownerRelation!=null?'owner_source':'default',
      ...(ownerAccount?{ownerAccount}:{}),
      ...(declaration?{sourceDeclaration:declaration}:{}),...(effectiveCorrection?{correction:effectiveCorrection}:{}),
      ...(sourceContext?{sourceContextDeclarations:[sourceContext]}:{}),
      ...((this.pendingDeclarations?.id===id?this.pendingDeclarations.values:savedContext?.declarations)?.length?{declarations:this.pendingDeclarations?.id===id?this.pendingDeclarations.values:savedContext.declarations}:{})});
  }
  private withContext<T extends MaterialDraft|MaterialAppendDraft>(draft:T):T {
    const attributionContext=this.withImportContext(this.resolveContext(draft.id,draft.origin.sourceId),draft.members.filter(member=>member.kind==='capture'&&member.ref.startsWith('capture:')).map(member=>member.ref.slice('capture:'.length)));
    // A reply to an old dialogue is not an identity grant for replacement text.
    if(attributionContext.declarations?.length&&this.pendingDeclarations?.id!==draft.id){
      const prior=this.get(draft.id);
      const basis=(value:MaterialDraft|MaterialAppendDraft)=>JSON.stringify(value.blocks.map(block=>block.kind==='text'?[block.id,block.text]:[block.id,block.hash]));
      if(!prior||basis(this.contextDraft(prior))!==basis(draft))delete attributionContext.declarations;
    }
    return {...draft,attributionContext,blocks:draft.blocks.map(block=>block.kind==='text'&&block.evidenceContext?{...block,
      evidenceContext:{...block.evidenceContext,attributionContext:this.withImportContext(attributionContext,draft.members.filter(member=>member.kind==='capture'&&block.memberIds.includes(member.id)).map(member=>member.ref.slice('capture:'.length)))}}:block)};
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
    const anchors=new Map(db.prepare('SELECT id,material_id FROM material_evidence WHERE id IN (SELECT value FROM json_each(?))')
      .all(JSON.stringify(ids)).map(row=>[String(row.id),String(row.material_id)]));
    const inputs=new Map<string,EvidenceContextInput[]>();
    if(anchors.size){
      const rows=(this.contextDependenciesStatement??=db.prepare(`SELECT d.anchor_id,d.evidence_id,f.capture_id chunk_capture_id,
        EXISTS(SELECT 1 FROM captures c WHERE c.id=d.evidence_id) OR
        EXISTS(SELECT 1 FROM file_evidence_links l WHERE l.capture_id=d.evidence_id) declaration_seed
        FROM material_evidence_dependencies d JOIN json_each(?) wanted ON wanted.value=d.anchor_id
        LEFT JOIN file_chunks f ON f.id=d.evidence_id`)).all(JSON.stringify([...anchors.keys()])) as EvidenceContextInput[];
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
    return (this.contextChunkStatement??=this.store.db.prepare('SELECT id,capture_id FROM file_chunks WHERE id IN (SELECT value FROM json_each(?))'))
      .all(JSON.stringify(ids)) as {id:string;capture_id:string}[];
  }
  private contextForEvidenceWithin(record:CaptureRecord,contexts?:EvidenceContexts):AttributionContext {
    const id=contexts?contexts.anchors.get(record.id):(this.contextAnchorStatement??=this.store.db.prepare('SELECT material_id FROM material_evidence WHERE id=?')).get(record.id)?.material_id as string|undefined;
    if(id!==undefined){
      if(contexts&&!contexts.materials.has(id))contexts.materials.set(id,this.get(id)?.attributionContext);
      const context=(contexts?contexts.materials.get(id):this.get(id)?.attributionContext)??unknownAttributionContext();
      if(!contexts){const inputs=this.store.db.prepare('SELECT evidence_id FROM material_evidence_dependencies WHERE anchor_id=?').all(record.id).map(row=>String(row.evidence_id));return this.withImportContext(context,inputs,true,false);}
      const inputs=contexts.inputs.get(record.id)??[];
      // Sibling transcript anchors have different chunk IDs but the same exact
      // original declarations. Resolve those once in this synchronous read.
      // Keep declaration/link seeds separate from the chunk parents used by
      // capture-channel context; an unusual explicit link still gets its own key.
      const key=JSON.stringify([id,[...new Set(inputs.filter(row=>row.declaration_seed).map(row=>row.evidence_id))].sort(),[...new Set(inputs.flatMap(row=>row.chunk_capture_id?[row.chunk_capture_id]:[]))].sort()]);
      const cached=contexts.originals.get(key);if(cached)return cached;
      const scoped=this.withImportContext(context,inputs.map(row=>row.evidence_id),true,false);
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
    const parents=this.store.db.prepare(`WITH RECURSIVE originals(id) AS (SELECT ? UNION SELECT l.parent_id FROM file_evidence_links l JOIN originals o ON l.capture_id=o.id)
      SELECT DISTINCT h.id,h.revision,r.manifest FROM originals o
      CROSS JOIN material_members m ON m.kind='capture' AND m.ref='capture:'||o.id
      JOIN material_heads h ON h.id=m.material_id AND h.revision=m.revision
      JOIN material_revisions r ON r.material_id=h.id AND r.revision=h.revision
      WHERE h.retired=0 AND h.sequence>=h.min_visible_sequence ORDER BY h.id`).iterate(captureId);
    let first:AttributionContext|undefined,firstJson:string|undefined,conflict=false,total=0;
    const digest=createHash('sha256'),items:NonNullable<AttributionContext['materialDeclarations']>['items']=[];
    const sourceContexts=new Map<string,NonNullable<AttributionContext['sourceContextDeclarations']>[number]>();
    for(const parent of parents){
      const context=this.withImportContext(this.openContext(String(parent.id),attributionContextSchema.parse(JSON.parse(String(parent.manifest)).attributionContext??unknownAttributionContext())),[captureId],true,false);
      for(const pin of context.sourceContextDeclarations??[])sourceContexts.set(JSON.stringify([pin.sourceId,pin.version,pin.fingerprint]),pin);
      const contextJson=JSON.stringify(canonicalContext(context));
      if(firstJson===undefined){first=context;firstJson=contextJson;}else if(firstJson!==contextJson)conflict=true;
      total++;digest.update(JSON.stringify([parent.id,parent.revision,contextJson])+'\n');
      if(items.length<32)items.push({materialId:String(parent.id),revision:String(parent.revision),ownerRelation:context.ownerRelation});
    }
    if(first)return remember(conflict?this.withImportContext({...unknownAttributionContext(),materialDeclarations:{items,total,digest:digest.digest('hex')},...(sourceContexts.size?{sourceContextDeclarations:[...sourceContexts.values()]}:{})},[captureId],true,false):first);
    const imageSource=this.store.db.prepare("SELECT revision AS source_id FROM item_artifacts WHERE id=? AND kind='image_input'").get(`img_in:${captureId}`);
    const sourceId=record.provenance?.sourceId??(imageSource?String(imageSource.source_id):undefined);
    return remember(this.withImportContext(sourceId?this.resolveContext('',sourceId):unknownAttributionContext(),[captureId],true));
  }
  private withImportContext(context:AttributionContext,captureIds:string[],open=false,liveCaptureChannels=true):AttributionContext {
    const {importDeclarations:_,importStatements:__,sourceContextStatements:___,recordContextDeclarations:____,recordContextStatements:_____,sourceContextDeclarations:______,...base}=context,importDeclarations=this.importAttribution.identities(captureIds);
    const recordContextDeclarations=this.recordContexts.identities(captureIds),recordContextStatements=open?this.recordContexts.open(recordContextDeclarations):[];
    const channelMembers=captureContextMembers(this.store,captureIds);
    const sourceContextDeclarations=liveCaptureChannels
      ?[...(context.sourceContextDeclarations??[]).filter(pin=>!isCaptureContextSourceId(pin.sourceId)),...[...channelMembers.keys()].sort().flatMap(id=>{const pin=this.sourceContexts.identity(id);return pin?[pin]:[];})]
      :[...(context.sourceContextDeclarations??[]).filter(pin=>!isCaptureContextSourceId(pin.sourceId)||channelMembers.has(pin.sourceId))];
    const importStatements=open?this.importAttribution.open(importDeclarations):[];
    const sourceContextStatements=open?this.scopedSourceStatements(sourceContextDeclarations,channelMembers):[];
    const assembled:AttributionContext={...base,...(sourceContextDeclarations.length?{sourceContextDeclarations}:{}),...(recordContextDeclarations.length?{recordContextDeclarations}:{}),...(recordContextStatements.length?{recordContextStatements}:{}),...(importDeclarations.length?{importDeclarations}:{}),...(importStatements.length?{importStatements}:{}),...(sourceContextStatements.length?{sourceContextStatements}:{})};
    return open?this.enrichOpenAttribution(assembled,captureIds):assembled;
  }
  private scopedSourceStatements(pins:NonNullable<AttributionContext['sourceContextDeclarations']>,members:Map<string,string[]>):NonNullable<AttributionContext['sourceContextStatements']>{
    return this.sourceContexts.open(pins).flatMap(value=>{
      if(!isCaptureContextSourceId(value.sourceId))return [value];
      const captureIds=members.get(value.sourceId);return captureIds?.length?[{...value,captureIds}]:[];
    });
  }
  private rangeContext(material:MaterialRecord,memberIds:string[]):AttributionContext {
    const context=contextMetadata(material.attributionContext??unknownAttributionContext());if(!context.importDeclarations?.length&&!context.recordContextDeclarations?.length&&!context.sourceContextDeclarations?.some(pin=>isCaptureContextSourceId(pin.sourceId)))return context;
    const captureIds=this.store.db.prepare(`SELECT ref FROM material_members WHERE material_id=? AND revision=? AND kind='capture'
      AND id IN (SELECT value FROM json_each(?))`).all(material.id,material.revision,JSON.stringify(memberIds)).map(row=>String(row.ref).slice('capture:'.length));
    return this.withImportContext(context,captureIds,false,false);
  }
  private contextDraft(material:MaterialRecord):MaterialDraft {
    const {ref:_,revision:__,sequence:___,createdAt:____,updatedAt:_____,blockCount:______,memberCount:_______,textLength:________,assetCount:_________,indexing:__________,...manifest}=material;
    const members=this.store.db.prepare('SELECT id,kind,ref,source_revision,locator FROM material_members WHERE material_id=? AND revision=? ORDER BY idx').all(material.id,material.revision).map(row=>({id:String(row.id),kind:String(row.kind),ref:String(row.ref),...(row.source_revision?{revision:String(row.source_revision)}:{}),...(row.locator?{locator:JSON.parse(String(row.locator))}:{})}));
    const coding=this.codingLayout(material.id,material.revision);
    const rows=this.store.db.prepare(`SELECT b.*,p.text,c.metadata_json evidence_context FROM ${coding?'material_block_versions':'material_blocks'} b JOIN material_block_payloads p ON p.hash=b.payload_hash LEFT JOIN item_artifacts c ON c.id='mat_ec:'||b.anchor_id AND c.kind='material_evidence_ctx' WHERE b.material_id=? AND ${coding?'b.from_sequence<=? AND (b.until_sequence IS NULL OR b.until_sequence>?)':'b.revision=?'} ORDER BY idx`).all(material.id,...(coding?[material.sequence,material.sequence]:[material.revision]));
    const blocks=rows.map(row=>({id:String(row.block_id),memberIds:JSON.parse(String(row.member_ids)),...(row.locator?{locator:JSON.parse(String(row.locator))}:{}),
      ...(row.kind==='text'?{kind:'text' as const,format:String(row.format),text:String(row.text),...(row.evidence_context?{evidenceContext:JSON.parse(String(row.evidence_context))}:{}),
        evidenceIds:this.store.db.prepare('SELECT d.evidence_id FROM material_evidence_dependencies d JOIN file_chunks c ON c.id=d.evidence_id WHERE d.anchor_id=?').all(row.anchor_id).map(d=>String(d.evidence_id))}:
        {kind:'asset' as const,hash:String(row.asset_hash),mimeType:String(row.mime_type)})}));
    const retiredProducts=new Set(this.store.db.prepare("SELECT id FROM item_artifacts WHERE kind='image_product' AND current=0 AND json_extract(metadata_json,'$.kind')!='ocr' AND id IN (SELECT value FROM json_each(?))").all(JSON.stringify(manifest.artifacts?.flatMap(artifact=>artifact.revision?[artifact.revision]:[])??[])).map(row=>String(row.id)));
    const retiredArtifacts=manifest.artifacts?.filter(artifact=>artifact.revision&&retiredProducts.has(artifact.revision))??[];
    const removedBlocks=new Set(retiredArtifacts.flatMap(artifact=>artifact.blockIds??[]));
    const artifacts=manifest.artifacts?.map(artifact=>retiredArtifacts.includes(artifact)?{key:artifact.key,state:'unavailable' as const,reason:'attribution_context_changed',blockIds:[]}:artifact);
    const codingRelations=coding?this.codingRelations(material.id,material.revision):undefined;
    return {...manifest,...(artifacts?{artifacts}:{}),...(codingRelations?{codingRelations}:{}),blocks:blocks.filter(block=>!removedBlocks.has(block.id)),members};
  }
  /** Republishes only immutable stored content; never runs a processor or grants paid work. */
  private republishContext(material:MaterialRecord,cause:'attribution'|'derived'='attribution'){
    if(cause==='attribution'){
      const captures=this.store.db.prepare("SELECT ref FROM material_members WHERE material_id=? AND revision=? AND kind='capture'").all(material.id,material.revision).map(member=>String(member.ref).slice('capture:'.length));
      this.invalidateCaptureSemantics(captures);
    }
    this.onContextChanged?.(material.id,cause);
    const rawSnapshot=this.store.db.prepare("SELECT metadata_json FROM item_artifacts WHERE id=? AND kind='material_coding_snapshot'").get(`mat_cs:${material.id}:${material.revision}`) as {metadata_json:string}|undefined;
    const snapshot=rawSnapshot?JSON.parse(rawSnapshot.metadata_json) as {archive_checkpoint:string|null;append_epoch:number|null;head_count:number|null}:undefined;
    const invalidatedBlocks=new Set(this.store.db.prepare('SELECT block_id FROM material_evidence WHERE id IN (SELECT value FROM json_each(?)) AND invalidated=1').all(JSON.stringify(this.evidenceIds(material.ref))).map(row=>String(row.block_id)));
    const result=this.publish(this.contextDraft(material),{expectedRevision:material.revision,...(snapshot?.archive_checkpoint!=null&&snapshot.append_epoch!=null&&snapshot.head_count!=null?{codingSnapshot:{checkpoint:String(snapshot.archive_checkpoint),appendEpoch:Number(snapshot.append_epoch),headCount:Number(snapshot.head_count)}}:{})});
    if(result.changed){
      if(invalidatedBlocks.size)for(const anchor of this.evidenceIds(result.ref)){const row=this.store.db.prepare('SELECT block_id FROM material_evidence WHERE id=?').get(anchor);if(row&&invalidatedBlocks.has(String(row.block_id)))this.store.invalidateMemoryEvidence(anchor);}
      this.store.db.prepare('UPDATE material_heads SET min_visible_sequence=? WHERE id=?').run(result.sequence,material.id);}
    if(cause==='attribution')this.refreshRetiredImageMaterials(material.id);
    return {...this.get(result.ref)!,changed:result.changed};
  }
  /** Shared originals can embed one interpretation in several Materials. Retiring
   * that product withdraws every such view without changing their owner declarations. */
  private refreshRetiredImageMaterials(changedId:string){
    const retiredProducts=(this.store.db.prepare(`SELECT DISTINCT p.id FROM material_heads changed
      JOIN material_members m ON m.material_id=changed.id AND m.revision=changed.revision AND m.kind='capture' AND m.ref LIKE 'capture:%'
      JOIN item_artifacts p ON p.item_id=substr(m.ref,9) AND p.kind='image_product' AND p.current=0
      WHERE changed.id=? AND json_extract(p.metadata_json,'$.kind')!='ocr'`).all(changedId) as {id:string}[]).map(r=>r.id);
    if(!retiredProducts.length)return;
    const ids=this.store.db.prepare(`SELECT DISTINCT h.id FROM material_heads h
      JOIN material_revisions r ON r.material_id=h.id AND r.revision=h.revision
      JOIN json_each(r.manifest,'$.artifacts') artifact
      WHERE h.retired=0 AND h.id!=? AND json_extract(artifact.value,'$.revision') IN (SELECT value FROM json_each(?))`).all(changedId,JSON.stringify(retiredProducts));
    for(const row of ids){const material=this.get(String(row.id));if(material)this.republishContext(material,'derived');}
  }
  correctContext(id:string,expectedRevision:string,ownerRelation:OwnerRelation|null):MaterialRecord {
    ownerRelation=ownerRelationSchema.nullable().parse(ownerRelation);
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const material=this.get(id);if(!material)throw new StoreError('Material not found',404);
      if(material.revision!==expectedRevision)throw new StoreError('Material revision changed; refresh and retry',409);
      if(material.attributionContext?.correction?.ownerRelation===ownerRelation){if(own)db.exec('COMMIT');return material;}
      const correction={version:(material.attributionContext?.correction?.version??0)+1,ownerRelation};
      // A temporary host resolver override is local to this synchronous transaction.
      this.pendingCorrection={id,correction};
      const result=this.republishContext(material);if(own)db.exec('COMMIT');return result;
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}finally{this.pendingCorrection=undefined;}
  }
  private pendingCorrection?:{id:string;correction:NonNullable<AttributionContext['correction']>};
  private pendingDeclarations?:{id:string;values:NonNullable<AttributionContext['declarations']>};
  /** Owner-only exact replies, scoped to one material. No historic model grant is issued here. */
  declareContext(id:string,expectedRevision:string,input:{id:string;question:string;answer:string}):MaterialRecord {
    const declaration=z.object({id:z.string().uuid(),question:z.string().trim().min(1).max(2000),answer:z.string().min(1).max(8000).refine(value=>Boolean(value.trim()))}).strict().parse(input);
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const material=this.get(id);if(!material)throw new StoreError('Material not found',404);
      if(material.revision!==expectedRevision)throw new StoreError('Material revision changed; refresh and retry',409);
      const values=material.attributionContext?.declarations??[],prior=values.find(value=>value.id===declaration.id),fingerprint=hash(JSON.stringify(declaration));
      if(prior?.fingerprint===fingerprint){if(own)db.exec('COMMIT');return material;}
      const version=(prior?.version??0)+1,json=JSON.stringify({private:encodeMemoryPrivate(this.store,{question:declaration.question,answer:declaration.answer})});
      const nowIso=new Date().toISOString();
      db.prepare("INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_owner_decl',?,?,?,1,?,?)").run(`mat_od:${id}:${declaration.id}:${version}`,id,declaration.id,String(version),json,nowIso,nowIso);
      this.pendingDeclarations={id,values:[...values.filter(value=>value.id!==declaration.id),{id:declaration.id,version,fingerprint}]};
      const result=this.republishContext(material);if(own)db.exec('COMMIT');return result;
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}finally{this.pendingDeclarations=undefined;}
  }
  private openContext(id:string,context:AttributionContext):AttributionContext {
    const ownerStatements=(context.declarations??[]).flatMap(value=>{const row=this.store.db.prepare("SELECT metadata_json AS json FROM item_artifacts WHERE id=? AND kind='material_owner_decl'").get(`mat_od:${id}:${value.id}:${value.version}`);if(!row)return [];const body=decodeMemoryPrivate<{question:string;answer:string}>(this.store,JSON.parse(String(row.json)).private);return [{id:value.id,...body}];});
    const members=(this.contextMembersStatement??=this.store.db.prepare("SELECT m.ref FROM material_members m JOIN material_heads h ON h.id=m.material_id AND h.revision=m.revision WHERE h.id=? AND m.kind='capture'")).all(id).map(row=>String(row.ref).slice('capture:'.length));
    const {importStatements:_,sourceContextStatements:__,recordContextStatements:___,ownerIdentity:_oi,voiceprintSpeakers:_vp,callParticipantContext:_cp,...base}=context,recordContextStatements=this.recordContexts.open(context.recordContextDeclarations??[]),importStatements=this.importAttribution.open(context.importDeclarations??[]),sourceContextStatements=this.scopedSourceStatements(context.sourceContextDeclarations??[],captureContextMembers(this.store,members));
    return this.enrichOpenAttribution({...base,...(recordContextStatements.length?{recordContextStatements}:{}),...(ownerStatements.length?{ownerStatements}:{}),...(importStatements.length?{importStatements}:{}),...(sourceContextStatements.length?{sourceContextStatements}:{})},members);
  }
  /** Semantic dependencies follow original and excerpt lineage without revoking either original. */
  private invalidateCaptureSemantics(captureIds:string|readonly string[]){
    const pending=typeof captureIds==='string'?[captureIds]:[...captureIds];
    const visited=new Set<string>(),semanticIds=new Set<string>();
    const chunkStmt=this.store.db.prepare('SELECT id FROM file_chunks WHERE capture_id=?');
    const excerptStmt=this.store.db.prepare('SELECT capture_id FROM file_evidence_links WHERE parent_id=?');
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
    this.store.db.prepare("DELETE FROM item_artifacts WHERE kind='ctx_artifact' AND EXISTS(SELECT 1 FROM json_each(metadata_json,'$._inputs') i WHERE json_extract(i.value,'$.id') IN (SELECT value FROM json_each(?)))").run(JSON.stringify(batch));
  }
  private codingLayout(id:string,revision:string):boolean {
    const key=`${id}:${revision}`;
    const cached=this.readScope?.codingLayout.get(key);
    if(cached!==undefined)return cached;
    const coding=Boolean(this.store.db.prepare("SELECT 1 FROM item_artifacts WHERE id=? AND kind='material_coding_snapshot'").get(`mat_cs:${id}:${revision}`));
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
      const parent=originals.has(input)?input:this.store.db.prepare('SELECT capture_id FROM file_chunks WHERE id=?').get(input)?.capture_id;
      if(typeof parent!=='string'||!originals.has(parent))throw new StoreError('Material block evidence is outside its original members',409);
      dependencies.add(input);
    }
    return [...dependencies];
  }
  /** A pinned, host-created base. The archive append epoch is authoritative;
   * no source item can create or edit this checkpoint. */
  codingBase(id:string):CodingAppendBase|undefined {
    const record=this.get(id);if(!record||record.kind!=='mote.coding-session')return;
    const rawSnap=this.store.db.prepare("SELECT metadata_json FROM item_artifacts WHERE id=? AND kind='material_coding_snapshot'").get(`mat_cs:${id}:${record.revision}`) as {metadata_json:string}|undefined;
    const row=rawSnap?JSON.parse(rawSnap.metadata_json) as {archive_checkpoint:string|null;append_epoch:number|null;head_count:number|null}:undefined;
    if(!row||row.archive_checkpoint===null||row.append_epoch===null||row.head_count===null)return;
    const tail=record.blockCount?this.store.db.prepare(`SELECT b.block_id,b.format,b.locator,p.text,c.metadata_json context_json FROM material_block_versions b
      JOIN material_block_payloads p ON p.hash=b.payload_hash LEFT JOIN item_artifacts c ON c.id='mat_ec:'||b.anchor_id AND c.kind='material_evidence_ctx' WHERE b.material_id=? AND b.idx=?
      AND b.from_sequence<=? AND (b.until_sequence IS NULL OR b.until_sequence>?)`).get(id,record.blockCount-1,record.sequence,record.sequence) as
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
    this.store.db.prepare("DELETE FROM item_artifacts WHERE kind='material_coding_relation' AND item_id=?").run(id);
    const nowIso=new Date().toISOString();
    const insert=this.store.db.prepare("INSERT OR IGNORE INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_coding_relation',?,?,?,1,?,?)");
    for(const relation of relations??[]){const details=JSON.stringify(relation);insert.run(`mat_cr:${id}:${hash(JSON.stringify([relation.kind,relation.ref,details]))}`,id,relation.kind,relation.ref,details,nowIso,nowIso);}
  }

  hasCodingOriginals(ids:string[]){
    return Boolean(ids.length&&this.store.db.prepare(`SELECT 1 FROM json_each(?) proof JOIN material_evidence e ON e.id=proof.value
      JOIN material_heads h ON h.id=e.material_id WHERE h.kind='mote.coding-session' LIMIT 1`).get(JSON.stringify(ids)));
  }

  isCodingChild(material:MaterialRecord){
    const {sourceId,provider,sessionId}=material.origin;
    if(material.kind!=='mote.coding-session'||!provider||!sessionId)return false;
    return Boolean(this.store.db.prepare(`SELECT 1 FROM item_artifacts WHERE kind='material_coding_relation' AND item_id=? AND revision IN ('child','parent')
      UNION ALL SELECT 1 FROM item_artifacts WHERE kind='material_coding_relation' AND revision='launch' AND content_text=? LIMIT 1`)
      .get(material.id,codingSessionRef(sourceId,provider,sessionId)));
  }

  private codingParentLink(child:MaterialRecord) {
    const {sourceId,provider,sessionId}=child.origin;
    if(child.kind!=='mote.coding-session'||!provider||!sessionId)return;
    const db=this.store.db,childRef=codingSessionRef(sourceId,provider,sessionId);
    const launches=db.prepare(`SELECT h.id,m.metadata_json AS details FROM item_artifacts m JOIN material_heads h ON h.id=m.item_id
      WHERE m.kind='material_coding_relation' AND m.revision='launch' AND m.content_text=? AND h.source_id=? AND h.kind='mote.coding-session' AND h.retired=0 AND h.sequence>=h.min_visible_sequence AND h.id!=? LIMIT 2`)
      .all(childRef,sourceId,child.id);
    if(launches.length>1)return;
    const attachments=db.prepare(`SELECT h.id,child.metadata_json AS details FROM item_artifacts child JOIN item_artifacts parent ON parent.kind='material_coding_relation' AND parent.revision='identity' AND parent.content_text=child.content_text
      JOIN material_heads h ON h.id=parent.item_id WHERE child.kind='material_coding_relation' AND child.item_id=? AND child.revision='parent'
        AND h.source_id=? AND h.kind='mote.coding-session' AND h.retired=0 AND h.sequence>=h.min_visible_sequence AND h.id!=? LIMIT 2`)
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
    const rows=this.store.db.prepare(`SELECT b.anchor_id id,p.text,j.value span FROM material_block_versions b
      JOIN material_block_payloads p ON p.hash=b.payload_hash JOIN material_evidence e ON e.id=b.anchor_id AND e.invalidated=0
      JOIN json_each(b.locator,'$.codingMessages') j
      WHERE b.material_id=? AND b.from_sequence<=? AND (b.until_sequence IS NULL OR b.until_sequence>?)
        AND json_extract(j.value,'$.speaker')='user'
        AND (? IS NULL OR json_extract(j.value,'$.turnId')=?)
        AND (? IS NULL OR json_extract(j.value,'$.entry')<?)
        AND (? IS NULL OR julianday(json_extract(j.value,'$.recordedAt'))<=julianday(?))
      ORDER BY b.idx,CAST(j.key AS INTEGER) LIMIT 16`).all(parent.id,parent.sequence,parent.sequence,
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
    const row=(this.indexStatusStatement??=this.store.db.prepare("SELECT revision,content_text AS state,json_extract(metadata_json,'$.error') AS error FROM item_artifacts WHERE id=? AND kind='material_index_request'")).get(`mat_idx:${id}`);
    const status:MaterialIndexStatus=row?{revision:String(row.revision),state:row.state as MaterialIndexStatus['state'],...(row.error?{reason:String(row.error)}:{})}:{state:'disabled'};
    this.readScope?.indexStatus.set(id,status);
    return status;
  }
  /** Publication only records intent. Search authority is withdrawn immediately;
   * the independent execution step restores it after the whole index commits. */
  setSearchable(id:string,enabled:boolean){
    const db=this.store.db,row=db.prepare('SELECT revision FROM material_heads WHERE id=?').get(id);if(!row)return;
    const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const prior=db.prepare("SELECT revision,current AS enabled,CAST(json_extract(metadata_json,'$.generation') AS INTEGER) AS generation FROM item_artifacts WHERE id=? AND kind='material_index_request'").get(`mat_idx:${id}`);
      if(prior?.revision===row.revision&&Boolean(prior.enabled)===enabled){if(own)db.exec('COMMIT');return;}
      db.prepare("DELETE FROM item_artifacts WHERE id=? AND kind='material_searchable'").run(`mat_srch:${id}`);
      const nowIso=new Date().toISOString();
      db.prepare(`INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_index_request',?,?,?,?,?,?)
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
    const projection=verifyCurrent?'b.anchor_id,e.invalidated IS 0 AS active':'b.anchor_id';
    const join=verifyCurrent?' LEFT JOIN material_evidence e ON e.id=b.anchor_id AND e.material_id=b.material_id':'';
    const selectedBlocks=blockIds?' AND b.block_id IN (SELECT value FROM json_each(?))':'';
    const args=[...(blockIds?[JSON.stringify(blockIds)]:[]),...limitArgs];
    const rows=this.codingLayout(material.id,material.revision)?this.store.db.prepare(`SELECT ${projection} FROM material_block_versions b${join}
      WHERE b.material_id=? AND b.from_sequence<=? AND (b.until_sequence IS NULL OR b.until_sequence>?) AND b.anchor_id IS NOT NULL${selectedBlocks} ORDER BY b.idx${limit}`)
      .all(material.id,material.sequence,material.sequence,...args):this.store.db.prepare(`SELECT ${projection} FROM material_blocks b${join}
      WHERE b.material_id=? AND b.revision=? AND b.anchor_id IS NOT NULL${selectedBlocks} ORDER BY b.idx${limit}`).all(material.id,material.revision,...args);
    return rows as {anchor_id:string;active?:number}[];
  }
  /** A listing card represents the item itself: its own body text first, then
   * processed text (for example a visual interpretation). The transport metadata
   * projection is the fallback for items without either, followed by attachment
   * content and navigation locators, which describe other evidence. */
  cardEvidenceIds(ref:string){const material=this.get(ref);if(!material)return [];
    const order=`ORDER BY CASE
      WHEN block_id IN ('source-record','record') OR block_id LIKE 'chunk:%' THEN 0
      WHEN block_id IN ('source-metadata','record-metadata') THEN 2
      WHEN block_id LIKE 'attachment:%' OR block_id LIKE 'attachment/%' OR block_id LIKE 'record-attachment:%' THEN 3
      WHEN block_id LIKE '%:original' OR kind='asset' THEN 4
      ELSE 1 END, idx`;
    const rows=this.codingLayout(material.id,material.revision)?this.store.db.prepare(`SELECT anchor_id FROM material_block_versions
      WHERE material_id=? AND from_sequence<=? AND (until_sequence IS NULL OR until_sequence>?) AND anchor_id IS NOT NULL ${order}`)
      .all(material.id,material.sequence,material.sequence):this.store.db.prepare(`SELECT anchor_id FROM material_blocks
      WHERE material_id=? AND revision=? AND anchor_id IS NOT NULL ${order}`).all(material.id,material.revision);
    return (rows as {anchor_id:string}[]).map(row=>String(row.anchor_id));}
  /** An explicit owner selection pins the named outputs containing its current
   * anchors. Automatic source defaults cannot silently discard selected OCR or
   * other independently ready outputs. Unmapped legacy blocks stay conservative. */
  requirementsForEvidence(ref:string,ids:readonly string[]):string[] {
    const material=this.get(ref);
    if(!material||this.get(material.id)?.ref!==material.ref||!ids.length)throw new StoreError('Selected Material evidence is unavailable',409);
    const current=new Set(this.evidenceIds(ref)),active=this.currentEvidenceIds(ids);
    if(ids.some(id=>!current.has(id)||!active.has(id)))throw new StoreError('Selected Material evidence changed',409);
    const blocks=new Set(this.store.db.prepare('SELECT block_id FROM material_evidence WHERE material_id=? AND id IN (SELECT value FROM json_each(?))')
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
    const anchors=(this.evidenceAnchorsStatement??=db.prepare('SELECT id,material_id,revision,block_id FROM material_evidence WHERE id IN (SELECT value FROM json_each(?))'))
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
      ?(this.snapshotEvidenceMetaStatement??=db.prepare(`SELECT e.id,'' text,NULL locator,c.metadata_json evidence_context
        FROM json_each(?) wanted CROSS JOIN material_evidence e ON e.id=wanted.value
        CROSS JOIN material_blocks b ON b.material_id=e.material_id AND b.revision=e.revision AND b.block_id=e.block_id
        LEFT JOIN item_artifacts c ON c.id='mat_ec:'||e.id AND c.kind='material_evidence_ctx'`))
      :(this.snapshotEvidenceStatement??=db.prepare(`SELECT e.id,p.text,NULL locator,c.metadata_json evidence_context
        FROM json_each(?) wanted CROSS JOIN material_evidence e ON e.id=wanted.value
        CROSS JOIN material_blocks b ON b.material_id=e.material_id AND b.revision=e.revision AND b.block_id=e.block_id
        JOIN material_block_payloads p ON p.hash=b.payload_hash LEFT JOIN item_artifacts c ON c.id='mat_ec:'||e.id AND c.kind='material_evidence_ctx'`))
    ).all(JSON.stringify(snapshotIds)) as EvidenceBlockRow[]:[];
    const codingRows=codingIds.length?(metadataOnly
      ?(this.codingEvidenceMetaStatement??=db.prepare(`SELECT e.id,'' text,NULL locator,c.metadata_json evidence_context
        FROM json_each(?) wanted CROSS JOIN material_evidence e ON e.id=wanted.value
        CROSS JOIN material_block_versions b ON b.material_id=e.material_id AND b.from_revision=e.revision AND b.block_id=e.block_id AND b.anchor_id=e.id
        LEFT JOIN item_artifacts c ON c.id='mat_ec:'||e.id AND c.kind='material_evidence_ctx'`))
      :(this.codingEvidenceStatement??=db.prepare(`SELECT e.id,p.text,b.locator,c.metadata_json evidence_context
        FROM json_each(?) wanted CROSS JOIN material_evidence e ON e.id=wanted.value
        CROSS JOIN material_block_versions b ON b.material_id=e.material_id AND b.from_revision=e.revision AND b.block_id=e.block_id AND b.anchor_id=e.id
        JOIN material_block_payloads p ON p.hash=b.payload_hash LEFT JOIN item_artifacts c ON c.id='mat_ec:'||e.id AND c.kind='material_evidence_ctx'`))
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
    const messages=!metadataOnly&&coding&&block.locator?codingMessages(JSON.parse(block.locator)):[];
    return [{id,attributionContext:material.attributionContext??unknownAttributionContext(),deviceId:material.origin.deviceId??material.origin.sourceId,deviceName:'Material',platform:'import',capturedAt:at,receivedAt:material.createdAt,durationMs:0,source:'message',appId:'mote.material',appName:material.title,windowTitle:material.title,ocrText:metadataOnly?'':block.text,indexingStatus:'indexed',privacy:{excluded:false,redacted:false,mode:'none'},provenance:{sourceId:material.origin.sourceId,externalId:material.id,revision:material.revision,layer:'snapshot',deleted:false,uri:material.ref+'#'+anchor.block_id,document:{...document,...(messages.length?{codingMessages:messages}:{}),...(coding?{coding:{version:1,provider:material.origin.provider,projectKey:material.origin.projectKey,projectName:material.origin.projectName,projectIdentity:material.origin.projectIdentity,cwd:material.origin.cwd,repositoryKey:material.origin.repositoryKey,branch:material.origin.branch,sessionId:material.origin.sessionId,eventId:anchor.block_id,role:'transcript',part:0,parts:1}}:{})}}} as CaptureRecord];
  });}
  private currentEvidenceRow(id:string){return (this.currentEvidenceStatement??=this.store.db.prepare(currentEvidenceSelection+' WHERE e.id=?')).get(id) as CurrentEvidenceRow|undefined;}
  isCurrentEvidence(id:string){return currentEvidenceAllowed(this.currentEvidenceRow(id));}
  retainedEvidenceDependencies(id:string):string[]{
    const anchor=this.currentEvidenceRow(id);
    if(!anchor||anchor.evidence_revision===anchor.revision||!currentEvidenceAllowed(anchor))return [];
    return this.store.db.prepare('SELECT evidence_id FROM material_evidence_dependencies WHERE anchor_id=?').all(id).map(row=>String(row.evidence_id));
  }
  /** The same current-anchor predicate as the single-ID resolver for arbitrary
   * evidence sets, including retained Coding prefixes. */
  currentEvidenceIds(ids:readonly string[]):Set<string> {
    if(!ids.length)return new Set();
    const rows=this.store.db.prepare(currentEvidenceSelection+' WHERE e.id IN (SELECT value FROM json_each(?))').all(JSON.stringify(ids)) as CurrentEvidenceRow[];
    return new Set(rows.filter(currentEvidenceAllowed).map(row=>row.id));
  }
  private needsRebuild(id:string,revision:string,sequence:number):boolean {
    return Boolean((this.rebuildStatement??=this.store.db.prepare(`SELECT 1 FROM material_evidence e WHERE e.invalidated=1 AND e.material_id=? AND (
      EXISTS(SELECT 1 FROM material_blocks b WHERE b.material_id=e.material_id AND b.revision=? AND b.anchor_id=e.id)
      OR EXISTS(SELECT 1 FROM material_block_versions b WHERE b.material_id=e.material_id AND b.anchor_id=e.id
        AND b.from_sequence<=? AND (b.until_sequence IS NULL OR b.until_sequence>?))) LIMIT 1`)).get(id,revision,sequence,sequence));
  }
  private head(id:string):HeadRow|undefined{
    if(this.readScope?.heads.has(id))return this.readScope.heads.get(id);
    const row=(this.headStatement??=this.store.db.prepare('SELECT * FROM material_heads WHERE id=?')).get(id) as HeadRow|undefined;
    this.readScope?.heads.set(id,row);
    return row;
  }
  private version(id:string,revision:string):RevisionRow|undefined{
    const key=`${id}:${revision}`;
    if(this.readScope?.versions.has(key))return this.readScope.versions.get(key);
    const row=(this.versionStatement??=this.store.db.prepare('SELECT revision,sequence,manifest,created_at AS version_created_at,text_length,block_count,member_count,asset_count,draft_hash FROM material_revisions WHERE material_id=? AND revision=?')).get(id,revision) as RevisionRow|undefined;
    this.readScope?.versions.set(key,row);
    return row;
  }
  private record(head:HeadRow,row:RevisionRow,open=true):MaterialRecord {
    const {derivation:_,codingRelations:__,...manifest}=JSON.parse(row.manifest) as Omit<MaterialDraft,'blocks'|'members'>&{derivation?:MaterialDerivation};
    const rebuilding=head.revision===row.revision&&this.needsRebuild(head.id,row.revision,row.sequence);
    const invalidBlocks=rebuilding?new Set(this.store.db.prepare(`SELECT b.block_id FROM material_blocks b JOIN material_evidence e ON e.id=b.anchor_id
      WHERE b.material_id=? AND b.revision=? AND e.invalidated=1 UNION SELECT b.block_id FROM material_block_versions b JOIN material_evidence e ON e.id=b.anchor_id
      WHERE b.material_id=? AND b.from_sequence<=? AND (b.until_sequence IS NULL OR b.until_sequence>?) AND e.invalidated=1`).all(head.id,row.revision,head.id,row.sequence,row.sequence).map(b=>String(b.block_id))):undefined;
    const context=manifest.attributionContext??unknownAttributionContext();
    return {...manifest,attributionContext:open?this.openContext(head.id,context):contextMetadata(context),...(rebuilding?{coverage:{state:'pending' as const,reason:'source_evidence_changed'},
      artifacts:manifest.artifacts?.map(artifact=>artifact.blockIds&&!artifact.blockIds.some(id=>invalidBlocks!.has(id))?artifact:{...artifact,state:'pending' as const,reason:'source_evidence_changed'})}:{}),
      ref:formatMaterialRef(head.id,row.revision),revision:row.revision,sequence:row.sequence,
      createdAt:head.created_at,updatedAt:row.version_created_at,blockCount:row.block_count,memberCount:row.member_count,
      textLength:row.text_length,assetCount:row.asset_count,indexing:this.indexStatus(head.id)};
  }
  private readScope?:{heads:Map<string,HeadRow|undefined>;versions:Map<string,RevisionRow|undefined>;records:Map<string,MaterialRecord|undefined>;authRecords:Map<string,MaterialRecord|undefined>;derivedAllowed:Map<string,boolean>;codingLayout:Map<string,boolean>;indexStatus:Map<string,MaterialIndexStatus>;inputs:Map<string,(MaterialInputPin&ReturnType<typeof materialDependencyStatus>)|undefined>};
  /** A synchronous host read shares formal metadata, never a later request or
   * publication fence. finally also clears it before any returned promise runs. */
  withReadMetadata<T>(read:()=>T):T {
    const prior=this.readScope;
    this.readScope??={heads:new Map(),versions:new Map(),records:new Map(),authRecords:new Map(),derivedAllowed:new Map(),codingLayout:new Map(),indexStatus:new Map(),inputs:new Map()};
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
    this.store.db.prepare('UPDATE material_heads SET min_visible_sequence=max(min_visible_sequence,sequence+1) WHERE id=?').run(id);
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
    const members=this.store.db.prepare('SELECT id,kind,ref,source_revision,locator FROM material_members WHERE material_id=? AND revision=? ORDER BY idx').all(head.id,head.revision);
    if(members.length!==draft.members.length||members.some((row,index)=>{const member=draft.members[index]!;return row.id!==member.id||row.kind!==member.kind||row.ref!==member.ref||row.source_revision!==(member.revision??null)||row.locator!==(member.locator?JSON.stringify(member.locator):null);}))return false;
    const blocks=this.store.db.prepare(`SELECT b.block_id,b.kind,b.format,b.payload_hash,b.asset_hash,b.mime_type,b.member_ids,b.locator,c.metadata_json context_json
      FROM material_block_versions b LEFT JOIN item_artifacts c ON c.id='mat_ec:'||b.anchor_id AND c.kind='material_evidence_ctx'
      WHERE b.material_id=? AND b.from_sequence<=? AND (b.until_sequence IS NULL OR b.until_sequence>?) ORDER BY b.idx`).all(head.id,head.sequence,head.sequence);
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
          this.store.db.prepare("UPDATE item_artifacts SET metadata_json=?,updated_at=? WHERE id=? AND kind='material_coding_snapshot'")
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
          if(!db.prepare('SELECT 1 FROM captures WHERE id=?').get(captureId))throw new StoreError('Material source capture is missing',409);
        }
        const now=new Date().toISOString(),sequence=(head?.sequence??0)+1;
        const {blocks:_,members:__,...manifest}=draft;
        const manifestJson=JSON.stringify(manifest);
        let offset=0,assetCount=0;
        if(!head)db.prepare(`INSERT INTO material_heads(id,source_id,external_id,kind,revision,sequence,retired,device_id,first_at,last_at,created_at,updated_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`).run(id,draft.origin.sourceId,draft.origin.externalId,draft.kind,'',0,0,draft.origin.deviceId??null,draft.origin.firstAt??null,draft.origin.lastAt??null,now,now);
        db.prepare('INSERT INTO material_revisions VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,revision,sequence,manifestJson,now,0,draft.blocks.length,draft.members.length,draft.blocks.filter(b=>b.kind==='asset').length,draftHash);
        const coding=draft.kind==='mote.coding-session';
        if(head&&this.codingLayout(id,head.revision))db.prepare('UPDATE material_block_versions SET until_sequence=? WHERE material_id=? AND until_sequence IS NULL').run(sequence,id);
        if(coding)db.prepare("INSERT OR REPLACE INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_coding_snapshot',?,'',?,1,?,?)")
          .run(`mat_cs:${id}:${revision}`,id,revision,JSON.stringify({archive_checkpoint:options.codingSnapshot?.checkpoint??null,append_epoch:options.codingSnapshot?.appendEpoch??null,head_count:options.codingSnapshot?.headCount??null}),now,now);
        const searchable=Boolean(db.prepare("SELECT 1 FROM item_artifacts WHERE id=? AND kind='material_index_request' AND current=1").get(`mat_idx:${id}`));
        const lineageIds=new Set(draft.members.filter(member=>member.kind==='archive'||member.kind==='capture').map(member=>member.id));
        const insertPayload=db.prepare('INSERT OR IGNORE INTO material_block_payloads VALUES(?,?)');
        const insertBlock=db.prepare('INSERT INTO material_blocks VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)');
        const insertVersion=db.prepare(`INSERT INTO material_block_versions(material_id,from_revision,from_sequence,until_sequence,idx,block_id,kind,format,
          payload_hash,asset_hash,mime_type,member_ids,locator,start_offset,end_offset,anchor_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
        const insertEvidence=db.prepare('INSERT OR IGNORE INTO material_evidence(id,material_id,revision,block_id) VALUES(?,?,?,?)');
        const insertContext=db.prepare("INSERT OR IGNORE INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_evidence_ctx','1','',?,1,?,?)");
        const insertDependency=db.prepare('INSERT OR IGNORE INTO material_evidence_dependencies VALUES(?,?)');
        const retained=new Set<string>();
        for(const [index,block] of draft.blocks.entries()){
          const display=block.kind==='text'?block.text:`[asset ${block.id} ${block.mimeType} ${block.hash}]`;
          const payloadHash=hash(display);insertPayload.run(payloadHash,display);
          const end=offset+display.length+(block.kind==='text'&&block.format==='markdown-fragment'?0:1);
          const members=draft.members.filter(member=>block.memberIds.includes(member.id));
          const dependencies=[...new Set([...this.blockDependencies(block,members),...(draft.derivation?.groups.flatMap(group=>[...group.evidenceDependencies.ids,...group.originalEvidenceIds])??[])])];
          const identity=hash(JSON.stringify([draft.kind,draft.schemaVersion,draft.title,draft.origin,draft.attributionContext,draft.fidelity,draft.retention,block,members]));
          const prior=!coding&&head?db.prepare(`SELECT b.anchor_id FROM material_blocks b JOIN material_evidence e ON e.id=b.anchor_id
            WHERE b.material_id=? AND b.revision=? AND b.block_id=? AND b.identity_hash=? AND e.invalidated=0`).get(id,head.revision,block.id,identity):undefined;
          const anchor=block.kind==='text'&&block.memberIds.some(memberId=>lineageIds.has(memberId))?String(prior?.anchor_id??this.anchor(id,revision,block.id)):null;
          if(coding){
            insertVersion.run(id,revision,sequence,null,index,block.id,block.kind,block.kind==='text'?block.format:null,payloadHash,
              block.kind==='asset'?block.hash:null,block.kind==='asset'?block.mimeType:null,JSON.stringify(block.memberIds),
              block.locator?JSON.stringify(block.locator):null,offset,end,anchor);
          }else insertBlock.run(id,revision,index,block.id,block.kind,block.kind==='text'?block.format:null,payloadHash,
            block.kind==='asset'?block.hash:null,block.kind==='asset'?block.mimeType:null,
            JSON.stringify(block.memberIds),block.locator?JSON.stringify(block.locator):null,offset,end,anchor,identity);
          if(anchor){
            insertEvidence.run(anchor,id,revision,block.id);
            if(block.kind==='text'&&block.evidenceContext)insertContext.run(`mat_ec:${anchor}`,anchor,JSON.stringify(block.evidenceContext),now,now);
            retained.add(anchor);for(const input of dependencies)insertDependency.run(anchor,input);
          }
          offset=end;if(block.kind==='asset')assetCount++;
        }
        const insertMember=db.prepare('INSERT INTO material_members VALUES(?,?,?,?,?,?,?,?)');
        for(const [index,member] of draft.members.entries())insertMember.run(id,revision,index,member.id,member.kind,member.ref,member.revision??null,member.locator?JSON.stringify(member.locator):null);
        db.prepare('UPDATE material_revisions SET text_length=?,asset_count=? WHERE material_id=? AND revision=?').run(offset,assetCount,id,revision);
        this.store.retireMaterialEvidenceRevisions(this.evidenceIds(id).filter(anchor=>!retained.has(anchor)));
        db.prepare('UPDATE material_heads SET revision=?,sequence=?,kind=?,retired=0,device_id=?,first_at=?,last_at=?,updated_at=? WHERE id=?').run(revision,sequence,draft.kind,draft.origin.deviceId??null,draft.origin.firstAt??null,draft.origin.lastAt??null,now,id);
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
      const rawPrior=this.store.db.prepare("SELECT metadata_json FROM item_artifacts WHERE id=? AND kind='material_coding_snapshot'").get(`mat_cs:${draft.id}:${head.revision}`) as {metadata_json:string}|undefined;
      const prior=rawPrior?JSON.parse(rawPrior.metadata_json) as {append_epoch:number|null;head_count:number|null}:undefined;
      if(!prior||prior.append_epoch!==snapshot.appendEpoch||prior.head_count===null||snapshot.headCount<prior.head_count)
        throw new StoreError('Coding append archive changed',409);
      const prefixIds=draft.artifacts?.some(a=>a.blockIds)?db.prepare(`SELECT block_id FROM material_block_versions WHERE material_id=? AND idx<?
        AND from_sequence<=? AND (until_sequence IS NULL OR until_sequence>?)`).all(draft.id,draft.reuseBlocks,head.sequence,head.sequence).map(b=>String(b.block_id)):[];
      assertArtifactBlocks(draft.artifacts,new Set([...prefixIds,...draft.blocks.map(b=>b.id)]));
      const {mode:_,baseRevision:__,reuseBlocks:___,blocks:____,...manifest}=draft,manifestJson=JSON.stringify(manifest);
      // Full revisions keep members in their own table; appended revisions may
      // also carry them in the manifest. Compare the same body and the actual
      // ordered members before treating an empty append as a no-op.
      const {members:_nextMembers,...nextBody}=manifest,{members:_priorMembers,...priorBody}=JSON.parse(base.manifest);
      const sameMembers=()=>{
        const rows=db.prepare('SELECT id,kind,ref,source_revision,locator FROM material_members WHERE material_id=? AND revision=? ORDER BY idx').all(draft.id,head.revision);
        return rows.length===draft.members.length&&rows.every((row,index)=>{
          const member=draft.members[index];return row.id===member.id&&row.kind===member.kind&&row.ref===member.ref&&row.source_revision===(member.revision??null)&&row.locator===(member.locator?JSON.stringify(member.locator):null);
        });
      };
      if(draft.blocks.length===0&&draft.reuseBlocks===base.block_count&&JSON.stringify(nextBody)===JSON.stringify(priorBody)&&sameMembers()){
        db.prepare("UPDATE item_artifacts SET metadata_json=json_set(metadata_json,'$.archive_checkpoint',?,'$.head_count',?),updated_at=? WHERE id=? AND kind='material_coding_snapshot'")
          .run(snapshot.checkpoint,snapshot.headCount,new Date().toISOString(),`mat_cs:${draft.id}:${head.revision}`);
        if(ownTransaction)db.exec('COMMIT');return {...this.record(head,base),changed:false};
      }
      if(draft.origin.firstAt&&draft.origin.lastAt&&draft.origin.firstAt>draft.origin.lastAt)throw new StoreError('Invalid material time range');
      const prefix=draft.reuseBlocks?db.prepare(`SELECT end_offset FROM material_block_versions WHERE material_id=? AND idx=?
        AND from_sequence<=? AND (until_sequence IS NULL OR until_sequence>?)`).get(draft.id,draft.reuseBlocks-1,head.sequence,head.sequence) as
        {end_offset:number}|undefined:undefined;
      if(draft.reuseBlocks&&!prefix)throw new StoreError('Coding append prefix missing',409);
      const revision=hash(JSON.stringify(draft)),sequence=head.sequence+1,now=new Date().toISOString();
      if(this.version(draft.id,revision))throw new StoreError('An older material revision cannot become current',409);
      db.prepare('INSERT INTO material_revisions VALUES(?,?,?,?,?,?,?,?,?,?)').run(draft.id,revision,sequence,manifestJson,now,0,
        draft.reuseBlocks+draft.blocks.length,draft.members.length,0,null);
      db.prepare("INSERT OR REPLACE INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_coding_snapshot',?,'',?,1,?,?)")
        .run(`mat_cs:${draft.id}:${revision}`,draft.id,revision,JSON.stringify({archive_checkpoint:snapshot.checkpoint,append_epoch:snapshot.appendEpoch,head_count:snapshot.headCount}),now,now);
      const replaced=db.prepare(`SELECT anchor_id FROM material_block_versions WHERE material_id=? AND idx>=? AND until_sequence IS NULL
        AND anchor_id IS NOT NULL`).all(draft.id,draft.reuseBlocks) as {anchor_id:string}[];
      db.prepare('UPDATE material_block_versions SET until_sequence=? WHERE material_id=? AND idx>=? AND until_sequence IS NULL')
        .run(sequence,draft.id,draft.reuseBlocks);
      for(const row of replaced)this.store.invalidateMemoryEvidence(row.anchor_id);
      const searchable=Boolean(db.prepare("SELECT 1 FROM item_artifacts WHERE id=? AND kind='material_index_request' AND current=1").get(`mat_idx:${draft.id}`));
      const insertPayload=db.prepare('INSERT OR IGNORE INTO material_block_payloads VALUES(?,?)');
      const insertVersion=db.prepare(`INSERT INTO material_block_versions(material_id,from_revision,from_sequence,until_sequence,idx,block_id,kind,format,
        payload_hash,asset_hash,mime_type,member_ids,locator,start_offset,end_offset,anchor_id) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`);
      const insertEvidence=db.prepare('INSERT INTO material_evidence(id,material_id,revision,block_id) VALUES(?,?,?,?)');
      const insertContext=db.prepare("INSERT OR REPLACE INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_evidence_ctx','1','',?,1,?,?)");
      const insertDependency=db.prepare('INSERT OR IGNORE INTO material_evidence_dependencies VALUES(?,?)');
      let offset=prefix?.end_offset??0;
      for(const [i,block] of draft.blocks.entries()){
        const idx=draft.reuseBlocks+i;if(block.id!==`section-${idx}`)throw new StoreError('Coding append block order changed',409);
        const text=(block as Extract<MaterialBlock,{kind:'text'}>).text,payloadHash=hash(text),anchor=this.anchor(draft.id,revision,block.id);
        insertPayload.run(payloadHash,text);
        const end=offset+text.length;insertVersion.run(draft.id,revision,sequence,null,idx,block.id,'text','markdown-fragment',
          payloadHash,null,null,JSON.stringify(block.memberIds),block.locator?JSON.stringify(block.locator):null,offset,end,anchor);
        insertEvidence.run(anchor,draft.id,revision,block.id);
        if(block.kind==='text'&&block.evidenceContext)insertContext.run(`mat_ec:${anchor}`,anchor,JSON.stringify(block.evidenceContext),now,now);
        for(const input of this.blockDependencies(block,draft.members))insertDependency.run(anchor,input);
        offset=end;
      }
      const insertMember=db.prepare('INSERT INTO material_members VALUES(?,?,?,?,?,?,?,?)');
      for(const [index,member] of draft.members.entries())insertMember.run(draft.id,revision,index,member.id,member.kind,member.ref,member.revision??null,
        member.locator?JSON.stringify(member.locator):null);
      db.prepare('UPDATE material_revisions SET text_length=? WHERE material_id=? AND revision=?').run(offset,draft.id,revision);
      db.prepare('UPDATE material_heads SET revision=?,sequence=?,kind=?,retired=0,device_id=?,first_at=?,last_at=?,updated_at=? WHERE id=?')
        .run(revision,sequence,draft.kind,draft.origin.deviceId??null,draft.origin.firstAt??null,draft.origin.lastAt??null,now,draft.id);
      this.replaceCodingRelations(draft.id,draft.codingRelations,priorBody.codingRelations);
      this.setSearchable(draft.id,searchable);
      this.notifyPublished({id:draft.id,revision,kind:draft.kind,sourceId:draft.origin.sourceId,...(draft.origin.deviceId?{deviceId:draft.origin.deviceId}:{}),occurredAt:now});
      if(ownTransaction)db.exec('COMMIT');return {...this.get(formatMaterialRef(draft.id,revision))!,changed:true};
    }catch(error){if(ownTransaction&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }

  list(args:{id?:string;sourceIds?:readonly string[];sourceId?:string;kind?:string;type?:LibraryMaterialType;deviceId?:string;after?:string;before?:string;limit?:number;cursor?:string;query?:string;order?:'source'|'library'}={}):MaterialPage {
    const limit=args.limit??30;if(!Number.isInteger(limit)||limit<1||limit>100)throw new StoreError('Invalid material page size');
    const clauses=[`h.retired=0`,`h.sequence>=h.min_visible_sequence`],values:(string|number)[]=[];
    if(args.sourceIds!==undefined){clauses.push('h.source_id IN (SELECT value FROM json_each(?))');values.push(JSON.stringify(args.sourceIds));}
    if(args.query){const terms=args.query.trim().split(/\s+/).filter(Boolean);for(const term of terms){
      const codingBoundary=`EXISTS(SELECT 1 FROM material_block_versions left_block
        JOIN material_block_versions right_block ON right_block.material_id=left_block.material_id AND right_block.idx=left_block.idx+1
        JOIN material_block_payloads left_payload ON left_payload.hash=left_block.payload_hash
        JOIN material_block_payloads right_payload ON right_payload.hash=right_block.payload_hash
        WHERE left_block.material_id=h.id AND left_block.from_sequence<=h.sequence
          AND (left_block.until_sequence IS NULL OR left_block.until_sequence>h.sequence)
          AND right_block.from_sequence<=h.sequence AND (right_block.until_sequence IS NULL OR right_block.until_sequence>h.sequence)
          AND instr(substr(left_payload.text,-?)||substr(right_payload.text,1,?),?)>0)`;
      const longCoding=`instr((SELECT group_concat(text,'') FROM (SELECT p.text FROM material_block_versions b
        JOIN material_block_payloads p ON p.hash=b.payload_hash WHERE b.material_id=h.id AND b.from_sequence<=h.sequence
        AND (b.until_sequence IS NULL OR b.until_sequence>h.sequence) ORDER BY b.idx)),?)>0`;
      if([...term].length>=3){
        const match='"'+term.replaceAll('"','""')+'"';
        clauses.push(`EXISTS(SELECT 1 FROM item_artifacts s WHERE s.id='mat_srch:'||h.id AND s.kind='material_searchable') AND (
          h.id IN (SELECT item_id FROM items_fts WHERE items_fts MATCH ? AND kind='material')
          OR EXISTS(SELECT 1 FROM items_fts JOIN material_block_versions b ON b.id=CAST(items_fts.item_id AS INTEGER)
            WHERE items_fts MATCH ? AND items_fts.kind='material_block' AND b.material_id=h.id AND b.from_sequence<=h.sequence
            AND (b.until_sequence IS NULL OR b.until_sequence>h.sequence))
          OR ${codingBoundary}${term.length>12000?` OR ${longCoding}`:''})`);
        values.push(match,match,term.length,term.length,term,...(term.length>12000?[term]:[]));
      }else{
        clauses.push(`EXISTS(SELECT 1 FROM item_artifacts s WHERE s.id='mat_srch:'||h.id AND s.kind='material_searchable') AND (
          EXISTS(SELECT 1 FROM material_blocks b JOIN material_block_payloads p ON p.hash=b.payload_hash
            WHERE b.material_id=h.id AND b.revision=h.revision AND instr(p.text,?)>0)
          OR EXISTS(SELECT 1 FROM material_block_versions b JOIN material_block_payloads p ON p.hash=b.payload_hash
            WHERE b.material_id=h.id AND b.from_sequence<=h.sequence AND (b.until_sequence IS NULL OR b.until_sequence>h.sequence)
              AND instr(p.text,?)>0)
          OR ${codingBoundary})`);
        values.push(term,term,term.length,term.length,term);
      }
    }}
    for(const [key,column] of [['sourceId','source_id'],['kind','kind'],['deviceId','device_id']] as const)if(args[key]){clauses.push(`h.${column}=?`);values.push(args[key]!);}
    if(args.id){clauses.push('h.id=?');values.push(parseId(args.id));}
    if(args.type){const predicate=materialTypePredicate(args.type);clauses.push(predicate.sql);values.push(...predicate.values);}
    const librarySort='COALESCE(h.last_at,h.updated_at)';
    if(args.after){const after=new Date(args.after).toISOString();clauses.push(args.order==='library'?`${librarySort}>=?`:args.order==='source'?'julianday(h.last_at)>=julianday(?)':'h.last_at>=?');values.push(after);}
    if(args.before){const before=new Date(args.before).toISOString();clauses.push(args.order==='library'?`${librarySort}<?`:args.order==='source'?'julianday(h.first_at)<julianday(?)':'h.first_at<?');values.push(before);}
    const sort=args.order==='library'?librarySort:args.order==='source'?"strftime('%Y-%m-%dT%H:%M:%fZ',COALESCE(h.last_at,h.first_at,h.updated_at))":'h.updated_at';
    if(args.cursor){
      let cursor:{u:string;id:string};try{cursor=JSON.parse(Buffer.from(args.cursor,'base64url').toString()) as typeof cursor;if(typeof cursor.u!=='string'||!materialIdSchema.safeParse(cursor.id).success)throw Error();}catch{throw new StoreError('Invalid material cursor');}
      clauses.push(`(${sort}<? OR (${sort}=? AND h.id<?))`);const seek=args.order==='source'?new Date(cursor.u).toISOString():cursor.u;values.push(seek,seek,cursor.id);
    }
    const rows=this.store.db.prepare(`SELECT h.*,${sort} AS sort_at,r.manifest,r.text_length,r.block_count,r.member_count,r.asset_count,r.created_at AS version_created_at FROM material_heads h JOIN material_revisions r ON r.material_id=h.id AND r.revision=h.revision WHERE ${clauses.join(' AND ')} ORDER BY ${sort} DESC,h.id DESC LIMIT ?`).all(...values,limit+1) as (HeadRow&RevisionRow&{sort_at:string})[];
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
        SELECT m.material_id,m.revision,m.ref
        FROM req JOIN material_members m ON m.material_id=req.id AND m.revision=req.rev AND m.idx=0 AND m.kind='capture'`)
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
        SELECT b.material_id,b.revision,b.idx,b.kind,b.format,b.start_offset,b.end_offset,substr(p.text,1,256) payload
        FROM req
        JOIN material_blocks b ON b.material_id=req.id AND b.revision=req.rev
        JOIN material_block_payloads p ON p.hash=b.payload_hash
        WHERE b.start_offset<240 AND b.end_offset>0
        ORDER BY b.material_id,b.idx`).all(JSON.stringify(regularItems.map(item=>({id:item.id,rev:item.revision})))) as {material_id:string;revision:string;idx:number;kind:string;format:string|null;start_offset:number;end_offset:number;payload:string}[];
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
          SELECT b.material_id,b.revision,b.idx,b.block_id,b.kind,b.format,b.member_ids,b.locator,b.mime_type,b.payload_hash,
            ROW_NUMBER() OVER (PARTITION BY b.material_id ORDER BY b.idx) AS rn
          FROM req
          JOIN material_blocks b ON b.material_id=req.id AND b.revision=req.rev
          WHERE b.idx<16 AND b.kind='text'
        )
        SELECT r.material_id,r.revision,r.idx,r.block_id,r.kind,r.format,r.member_ids,r.locator,r.mime_type,r.rn,
          CASE
            WHEN r.format IN ('json','speech-text') THEN CASE WHEN length(p.text)<=4096 THEN p.text ELSE NULL END
            ELSE substr(p.text,1,256)
          END AS payload
        FROM ranked r
        JOIN material_block_payloads p ON p.hash=r.payload_hash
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
        SELECT b.material_id,b.from_sequence,b.until_sequence,b.idx,b.kind,b.format,b.start_offset,b.end_offset,substr(p.text,1,256) payload
        FROM req
        JOIN material_block_versions b ON b.material_id=req.id AND b.from_sequence<=req.seq AND (b.until_sequence IS NULL OR b.until_sequence>req.seq)
        JOIN material_block_payloads p ON p.hash=b.payload_hash
        WHERE b.start_offset<240 AND b.end_offset>0
        ORDER BY b.material_id,b.idx`).all(JSON.stringify(codingItems.map(item=>({id:item.id,seq:item.sequence})))) as {material_id:string;from_sequence:number;until_sequence:number|null;idx:number;kind:string;format:string|null;start_offset:number;end_offset:number;payload:string}[];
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
    const rows=this.codingLayout(id,revision!)?this.store.db.prepare(`SELECT b.block_id,b.anchor_id,b.kind,b.format,p.text payload,b.asset_hash,b.mime_type,b.member_ids,b.locator,b.start_offset,b.end_offset
      FROM material_block_versions b JOIN material_block_payloads p ON p.hash=b.payload_hash
      WHERE b.material_id=? AND b.from_sequence<=? AND (b.until_sequence IS NULL OR b.until_sequence>?)
        AND b.end_offset>? AND b.start_offset<? ORDER BY b.idx LIMIT 65`).all(id,material.sequence,material.sequence,offset,end) as BlockRow[]:
      this.store.db.prepare(`SELECT b.block_id,b.anchor_id,b.kind,b.format,p.text payload,b.asset_hash,b.mime_type,b.member_ids,b.locator,b.start_offset,b.end_offset
      FROM material_blocks b JOIN material_block_payloads p ON p.hash=b.payload_hash
      WHERE b.material_id=? AND b.revision=? AND b.end_offset>? AND b.start_offset<? ORDER BY b.idx LIMIT 65`).all(id,revision!,offset,end) as BlockRow[];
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
    const rows=this.store.db.prepare(coding?`SELECT start_offset,end_offset FROM material_block_versions WHERE material_id=? AND from_sequence<=? AND (until_sequence IS NULL OR until_sequence>?) AND block_id IN (SELECT value FROM json_each(?)) ORDER BY idx`:
      `SELECT start_offset,end_offset FROM material_blocks WHERE material_id=? AND revision=? AND block_id IN (SELECT value FROM json_each(?)) ORDER BY idx`)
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
      const row=this.store.db.prepare(`SELECT b.start_offset,b.end_offset,(b.end_offset-b.start_offset) characters FROM material_block_versions b WHERE b.material_id=? AND b.anchor_id=?
        AND b.from_sequence<=? AND (b.until_sequence IS NULL OR b.until_sequence>?)`).get(material.id,range.id,material.sequence,material.sequence);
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
    const columns='b.block_id,b.kind,b.format,p.text payload,b.asset_hash,b.mime_type,b.member_ids,b.locator';
    const row=(this.codingLayout(material.id,material.revision)?this.store.db.prepare(`SELECT ${columns} FROM material_block_versions b JOIN material_block_payloads p ON p.hash=b.payload_hash WHERE b.material_id=? AND b.idx=? AND b.from_sequence<=? AND (b.until_sequence IS NULL OR b.until_sequence>?)`).get(material.id,index,material.sequence,material.sequence):this.store.db.prepare(`SELECT ${columns} FROM material_blocks b JOIN material_block_payloads p ON p.hash=b.payload_hash WHERE b.material_id=? AND b.revision=? AND b.idx=?`).get(material.id,material.revision,index)) as BlockRow|undefined;
    if(!row)throw new StoreError('Material block is unavailable',404);
    const memberIds=JSON.parse(row.member_ids) as string[];
    return {material,block:{attributionContext:this.rangeContext(material,memberIds),id:row.block_id,kind:row.kind,text:row.payload,...(row.format?{format:row.format}:{}),memberIds,...(row.locator?{locator:JSON.parse(row.locator)}:{}),...(row.asset_hash?{asset:{hash:row.asset_hash,mimeType:row.mime_type!}}:{})}};
  }

  members(ref:string,args:{offset?:number;limit?:number}={}):MaterialMemberPage {
    const material=this.get(ref);if(!material)throw new StoreError('Material not found',404);
    const offset=args.offset??0,limit=args.limit??100;
    if(!Number.isSafeInteger(offset)||offset<0||!Number.isSafeInteger(limit)||limit<1||limit>200)throw new StoreError('Invalid member range');
    const {id,revision}=parseMaterialRef(material.ref);
    const rows=this.store.db.prepare('SELECT id,kind,ref,source_revision,locator FROM material_members WHERE material_id=? AND revision=? AND idx>=? ORDER BY idx LIMIT ?').all(id,revision!,offset,limit) as {id:string;kind:string;ref:string;source_revision:string|null;locator:string|null}[];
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
      const erase=this.store.db.prepare('SELECT id FROM material_evidence WHERE material_id=?').all(id).map(row=>String(row.id)).filter(anchor=>!retiredConversationRoot(this.store,anchor));
      if(erase.length)this.store.invalidateConversationAnswers(erase,true);
      for(const anchor of this.evidenceIds(id))this.store.invalidateMemoryEvidence(anchor);
      const now=new Date().toISOString(),revision=hash(JSON.stringify(['retire',id,head.revision])),sequence=head.sequence+1;
      db.prepare('INSERT INTO material_revisions VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,revision,sequence,JSON.stringify({id,kind:head.kind,retired:true}),now,0,0,0,0,null);
      db.prepare('UPDATE material_heads SET revision=?,sequence=?,retired=1,updated_at=? WHERE id=?').run(revision,sequence,now,id);
      if(ownTransaction)db.exec('COMMIT');return {id,revision,retired:true};
    }catch(error){if(ownTransaction&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  /** Explicit privacy erasure removes all revisions, payloads unique to them and asset refs. */
  forget(id:string):boolean {parseId(id);forgetRetiredConversationRoots(this.store,{materialId:id});this.store.revokeReleasedMemory({materialId:id});this.setSearchable(id,false);for(const anchor of this.store.db.prepare('SELECT id FROM material_evidence WHERE material_id=?').all(id))this.store.invalidateMemoryEvidence(String(anchor.id),true);const result=this.store.db.prepare('DELETE FROM material_heads WHERE id=?').run(id);this.pruneIndexes();return result.changes>0;}
}
