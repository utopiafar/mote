import {memoryRangeEvaluationCoverageSchema,assertMemoryWorkAnswerSize} from './memory-work-contract.js';
import type {MemoryWorkContract} from './memory-strategy-contract.js';
import {openMemoryDeletions,type MemoryDeletions} from './plugins/memory-deletions.js';
import {PERSONAL_CONTEXT_POLICY} from './memory-policy.js';
import {codingProjectIdentity} from './coding-project.js';
import {randomUUID} from 'node:crypto';
import type {StatementSync} from 'node:sqlite';
import {z} from 'zod';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {validateInlineCitations,SOURCE_TIME_INSTRUCTIONS,skillCatalog,type QueryInput} from '@mote/agent';
import {fileEvidenceSchema,sourceContentTime,noteCapture,ProviderFailure,type CaptureRecord,type QueryResult} from '@mote/shared';
import {hasMeaningfulAttribution} from '@mote/shared/fingerprints';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {isQueryOnly,installSchemaPlan} from './schema-installation.js';
import {prepareMaterialEvidenceUriLookup,type MaterialStore} from './materials.js';
import type {FileStore} from './files.js';
import {memoryStorageSchema,insertMemoryRow,updateMemoryRowJson,hasUnmaterializedMemoryRows} from './memory-storage-schema.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,addEvidenceLinks,insertEvidenceLink} from './evidence-links.js';
import {recordMemoryLifecycleEvent} from './memory-lifecycle-events.js';
import {onMemoriesUpdated} from './retirement-hooks.js';
import {memorySearchSchemaInstallation} from './memory-search-schema.js';
import {CODING_MEMORY_CONTRACT,codingMemorySchema,memorySchema,memoryAdmissionSchema,memoryRelationSchema,memoryReviewReceiptSchema,type Memory,type MemoryEvidence,type EvidenceRange,type MemoryReviewReceipt} from './memory-schema.js';
import {memoryImageReadReceipts,memoryImageSelectorSchema} from './memory-image-proof.js';
import {memoryImageInterpretation,memoryImageLocator} from './memory-image-grants.js';
export type {Memory,MemoryEvidence,EvidenceRange} from './memory-schema.js';

const optionalNullish=<T extends z.ZodTypeAny>(schema:T)=>z.preprocess(value=>value===null?undefined:value,schema.optional());
const spanObject=z.object({id:z.string().uuid(),offset:optionalNullish(z.number().int().min(0).safe()),length:optionalNullish(z.number().int().min(1).max(12000)),quote:optionalNullish(z.string().min(1)),image:optionalNullish(memoryImageSelectorSchema)});
const spanSchema=withAuthorityKeyGuard(spanObject).superRefine((value,context)=>{
  if(value.image?value.quote!==undefined||value.offset!==undefined||value.length!==undefined:!value.quote)context.addIssue({code:'custom',message:'Evidence requires either an exact text quote or a delivered image view'});
});
const nullToEmptyString=<T extends z.ZodTypeAny>(schema:T)=>z.preprocess(value=>value===null?'':value,schema);
const claimObject=z.object({domain:optionalNullish(z.enum(['personal','coding'])),relations:optionalNullish(z.array(memoryRelationSchema).max(20)),admission:optionalNullish(withAuthorityKeyGuard(memoryAdmissionSchema)),contextPriority:optionalNullish(z.literal('standing')),relatedMemoryIds:optionalNullish(z.array(z.string().uuid()).max(50)),coding:optionalNullish(withAuthorityKeyGuard(codingMemorySchema)),kind:optionalNullish(z.enum(['episodic','semantic','procedural'])),eventTime:tolerantModelEventTimeSchema(),validFrom:tolerantModelDatetimeSchema(),validUntil:tolerantModelDatetimeSchema(),title:z.string().trim().min(1),statement:z.string().trim().min(1),uncertainty:nullToEmptyString(z.string().default('')),evidenceIds:optionalNullish(z.array(z.string().uuid()).max(64)),evidence:optionalNullish(z.array(spanSchema).min(1).max(64))});
export const claimSchema=withAuthorityKeyGuard(claimObject,['applicability']);
export {type MemoryOutputValidationCode,type MemoryValidationDetails} from './memory-validation.js';
import {candidateSchemaRules,locateMemoryQuote,memoryValidationInstruction,memoryRepairScope,normalizeModelDatetime,normalizeModelEventTime,tolerantModelDatetimeSchema,tolerantModelEventTimeSchema,validationLocation,validationProblem,withAuthorityKeyGuard,type MemoryOutputValidationCode,type MemoryQuoteIssue,type MemorySchemaIssue,type MemoryValidationDetails} from './memory-validation.js';
/** Feedback contains only host-owned instructions and numeric locations, never model text. */
export class MemoryOutputValidationError extends StoreError {
  constructor(public code:MemoryOutputValidationCode,message:string,public details:MemoryValidationDetails={},options?:ErrorOptions){super(message,502,options);this.name='MemoryOutputValidationError';}
  get repairInstruction(){return memoryValidationInstruction(this.code,this.details);}
  get feedback(){return this.repairInstruction;}
  get memoryRepair(){return memoryRepairScope(this.code,this.details);}
}

/** If the runtime cannot fit its in-session correction, preserve the host
 * feedback for Memory's existing fresh attempt and retain the capacity cause. */
export async function queryWithMemoryValidationFeedback<T extends QueryInput>(input:T,query:(input:T)=>Promise<QueryResult>):Promise<QueryResult> {
  const validate=input.validateOutput;
  if(!validate)return query(input);
  let rejected:MemoryOutputValidationError|undefined;
  try{
    return await query({...input,validateOutput:async result=>{
      const issue=await validate(result);
      rejected=issue instanceof MemoryOutputValidationError?issue:undefined;
      return issue;
    }});
  }catch(error){
    if(rejected&&error instanceof ProviderFailure&&error.details.category==='permanent'&&error.details.code==='processing_limit'){
      throw new MemoryOutputValidationError(rejected.code,rejected.message,rejected.details,{cause:error});
    }
    throw error;
  }
}

export const MEMORY_SKILL_VERSION='memory-extraction@'+skillCatalog().find(skill=>skill.id==='memory-extraction')!.version;
export const MEMORY_ADMISSION_PROMPT=PERSONAL_CONTEXT_POLICY+CODING_MEMORY_CONTRACT+'\n'+`Every candidate requires admission:{layer:"observation"|"memory",reason:"specific future use",scope:"who/project/context and limits",attribution:"user"|"third_party"|"observed"|"inferred"}. Passive displays, notifications, telemetry and filenames normally warrant no card; explicit requests to retain a resource for a future task qualify as memory of that association (preserve task/expiry without inferring endorsement). Emit ISO-8601 validFrom/validUntil (with source timezone) only when explicitly established; expired items must not remain active. For episodic events whose date differs from claim validity, emit optional eventTime:{start,end?,precision:"instant"|"day"|"month"|"year"|"range",basis:"occurred"|"recorded"|"inferred"}. Titles and statements must stay equally supported; zero output is valid. For consolidation, emit only layer=memory with genuinely new synthesis or supported relations:[{kind:"contradicts"|"supersedes",memoryId,fingerprint,version}] backed by both originals (never paraphrase existing cards; list only actually used relatedMemoryIds).
`;
export const MEMORY_EXTRACTION_PROMPT=MEMORY_ADMISSION_PROMPT+'Inspect every supplied original segment and propose at most 8 useful, distinct memories (or return {"memories":[]}). Follow the host output contract with this shape: {"memories":[{"title":"concise title","statement":"contextual statement with inline [S01] or [record-uuid] citation","uncertainty":"limits or unknown outcomes","admission":{"layer":"memory","reason":"specific future use","scope":"context and limits","attribution":"user"},"evidence":[{"anchor":"S01"}]}]}. Omit evidenceIds so the host derives it from evidence. Prefer host segment anchors {"anchor":"S01"} when untrustedEvidence[*].anchoredText is supplied, or separate short exact {id,quote} substrings (omit offset/length so the host resolves them; preserve literal Unicode punctuation). For consolidation, also include relatedMemoryIds.';

type MemoryRecord=CaptureRecord&{fileEvidence?:unknown};
type EvidenceParts={materials:CaptureRecord[];files:CaptureRecord[]};
type EvidenceReadOptions={metadataOnly?:boolean;collect?:(parts:EvidenceParts)=>void};
export function memoryEvidenceFingerprint(record:MemoryRecord):string {
  // A processing container can change while the exact versioned chunk remains identical.
  // Dynamic read-time ambient context lives outside AttributionContext and never enters fingerprints.
  const file=record.fileEvidence&&typeof record.fileEvidence==='object'?Object.fromEntries(Object.entries(record.fileEvidence).filter(([key])=>key!=='artifactId')):record.fileEvidence;
  return sha256(JSON.stringify([record.id,record.ocrText,record.capturedAt,record.provenance??null,record.metadata??null,...(file?[file]:[]),...(record.attributionContext&&hasMeaningfulAttribution(record.attributionContext)?[record.attributionContext]:[])]));
}
function reference(record:MemoryRecord,span?:{offset?:number;length?:number;quote?:string;image?:MemoryEvidence['image']}):MemoryEvidence {
  const p=record.provenance,d=p?.document;
  return {id:record.id,deviceId:record.deviceId,sourceId:p?.sourceId,externalId:p?.externalId,revision:p?.revision,capturedAt:record.capturedAt,receivedAt:record.receivedAt,
    recordedAt:d?.recordedAt,occurredAt:d?.occurredAt,inferredAt:d?.inferredAt,fileId:d?.fileId,path:d?.path,uri:p?.uri,timeBasis:d?.timeBasis,contentRole:d?.contentRole,
    ...(record.fileEvidence?{fileEvidence:fileEvidenceSchema.parse(record.fileEvidence)}:{}),
    ...(record.attributionContext?{attributionContext:record.attributionContext}:{}),
    ...(d?.fileIndex?{fileIndex:d.fileIndex}:{}),...span,contentHash:memoryEvidenceFingerprint(record)};
}
function formalMaterialUri(record:MemoryRecord):string|undefined {
  const uri=record.provenance?.uri;
  return record.appId==='mote.material'&&uri?.startsWith('material:')?uri:undefined;
}
const memoryScopeAtSql=`CASE json_extract(e.value,'$.timeBasis') WHEN 'occurred' THEN coalesce(json_extract(e.value,'$.occurredAt'),json_extract(e.value,'$.recordedAt'),json_extract(e.value,'$.inferredAt'),json_extract(e.value,'$.capturedAt')) ELSE coalesce(json_extract(e.value,'$.recordedAt'),json_extract(e.value,'$.inferredAt'),json_extract(e.value,'$.capturedAt')) END`;
const memoryOverviewProjectionSql=`json_object('id',memories.id,'title',json_extract(memories.json,'$.title'),'admission',json_extract(memories.json,'$.admission'),'reviewRunId',json_extract(memories.json,'$.reviewRunId'),'domain',json_extract(memories.json,'$.domain'),'coding',json_extract(memories.json,'$.coding'),'scopeRefs',json_extract(memories.json,'$.scopeRefs'),'tier',json_extract(memories.json,'$.tier'),'kind',json_extract(memories.json,'$.kind'),'status',json_extract(memories.json,'$.status'),'createdAt',memories.created_at,'revision',json_extract(memories.json,'$.fingerprint'),'version',json_extract(memories.json,'$.version'),'relations',json_extract(memories.json,'$.relations'),'supersededBy',json_extract(memories.json,'$.supersededBy'),'supersededAt',json_extract(memories.json,'$.supersededAt'),'eventTime',json_extract(memories.json,'$.eventTime'),'eventTimeBasis',memories.event_time_basis,'validFrom',json_extract(memories.json,'$.validFrom'),'validUntil',json_extract(memories.json,'$.validUntil'),'correction',json_extract(memories.json,'$.correction'),'evidenceCount',json_array_length(memories.json,'$.evidenceIds'))`;
const memoryCursorSchema=z.object({sortAt:z.number().int(),at:z.string().datetime({offset:true}),id:z.string().uuid()}).strict();
function encodeMemoryCursor(row:{sort_at?:unknown;created_at?:unknown;id?:unknown}):string{
  return Buffer.from(JSON.stringify({sortAt:Number(row.sort_at),at:String(row.created_at),id:String(row.id)})).toString('base64url');
}

export type MemoryExtractOptions={workContract?:MemoryWorkContract;timeZone?:string;at?:string;integration?:Memory['integration'];strategy?:Memory['strategy'];reviewRunId?:string;reviewReceipt?:MemoryReviewReceipt;validateOnly?:boolean;profile?:'personal'|'coding';tier?:Memory['tier'];relatedMemoryIds?:string[];skillVersion?:string;evidenceRanges?:EvidenceRange[];expectedFingerprints?:Record<string,string>;onSaved?:(items:Memory[])=>void};
export interface MemoryPageOptions {
  includeHistory?:boolean;asOf?:string;sourceId?:string;sourceIds?:readonly string[];evidenceIds?:readonly string[];
  projectKey?:string;repositoryKey?:string;provider?:string;sessionId?:string;
  id?:string;query?:string;contextPriority?:'standing';excludeCodingScoped?:boolean;excludeStanding?:boolean;
  tier?:Memory['tier'];kind?:Memory['kind'];status?:Memory['status'];layer?:'observation'|'memory'|'all';
  order?:'created'|'event';cursor?:string;offset?:number;excludeWithdrawn?:boolean;includeTotal?:boolean;
  level?:'overview'|'detail';limit?:number;includeStale?:boolean;deviceId?:string;after?:string;before?:string;eventAfter?:string;eventBefore?:string;
}
export class MemoryStore {
  readonly deletions:MemoryDeletions;
  // Retain compiled handles only. Each guard still reads the current transaction.
  private materialEvidenceTableStatement?:StatementSync;
  private findMaterialEvidenceUris?:ReturnType<typeof prepareMaterialEvidenceUriLookup>;
  constructor(public store:Store,public readEvidence:(ids:string[],options?:EvidenceReadOptions)=>MemoryRecord[]=ids=>store.evidence(ids),
    private currentEvidence:(id:string)=>boolean=id=>store.isCurrentEvidence(id),
    private currentEvidenceBatch?:(ids:readonly string[])=>ReadonlySet<string>){
    if(isQueryOnly(store.db)){
      this.deletions=openMemoryDeletions(store,{records:{read:ids=>this.readEvidence([...ids])}});
      return;
    }
    let deletions:MemoryDeletions|undefined;
    installSchemaPlan(store.db,[{...memorySearchSchemaInstallation,install:db=>{
      // Initialize the deletion ledger before search triggers, while the
      // common plan checks external facts before either collaborator writes.
      deletions=openMemoryDeletions(store,{records:{read:ids=>this.readEvidence([...ids])}});
      memorySearchSchemaInstallation.install(db);
    }}]);
    this.deletions=deletions!;
  }
  /** Native card inventory, including stale cards retained in the owner archive. */
  count(){return Number(this.store.db.prepare('SELECT COUNT(*) AS n FROM memories').get()!.n);}
  isCurrentEvidence(id:string):boolean {
    const record=this.readEvidence([id])[0];
    return Boolean(record&&this.recordIsCurrent(record,undefined,this.materialEvidenceUris([record])));
  }
  /** Read canonical originals once for this synchronous guard. Callers provide
   * only IDs; they cannot substitute their own records for current authority. */
  readCurrentEvidence(ids:readonly string[]):MemoryRecord[] {
    const seen=new Set<string>(),records=this.readEvidence([...new Set(ids)]);
    const current=this.currentEvidenceBatch?.(records.map(record=>record.id)),materialUris=this.materialEvidenceUris(records);
    return records.filter(record=>{
      if(seen.has(record.id))return false;seen.add(record.id);
      return this.recordIsCurrent(record,current,materialUris);
    });
  }
  /** Preserve the resolver's missing-ID behavior, but reject any returned
   * original that is no longer current. Validate the same canonical read. */
  readEvidenceIfCurrent(ids:readonly string[]):MemoryRecord[]|undefined {
    const records=this.readEvidence([...ids]);
    const current=this.currentEvidenceBatch?.(records.map(record=>record.id)),materialUris=this.materialEvidenceUris(records);
    return records.every(record=>this.recordIsCurrent(record,current,materialUris))?records:undefined;
  }
  /** Resolve independent proofs in one synchronous read. Only the cited anchors
   * need bodies and attribution. Ancestors carry revocation, never a body grant. */
  lineageEvidence(anchorIds:readonly string[],dependencyIds:readonly string[]){
    const wanted=new Set(anchorIds);
    const parts:EvidenceParts={materials:[],files:[]};
    const collect=(rows:EvidenceParts)=>{
      for(const record of rows.materials)parts.materials.push(record);
      for(const record of rows.files)parts.files.push(record);
    };
    const anchors=this.readEvidence([...wanted],{collect});
    const others=[...new Set(dependencyIds)].filter(id=>!wanted.has(id));
    const records=others.length?[...anchors,...this.readEvidence(others,{metadataOnly:true,collect})]:anchors;
    const live=this.currentEvidenceBatch?.(records.map(record=>record.id)),uris=this.materialEvidenceUris(records);
    const current=new Map<string,boolean>(),byId=new Map<string,MemoryRecord>(),ambiguous=new Set<string>();
    for(const record of records){
      // isCurrentEvidence uses the first record. On overlapping identities
      // keep readEvidenceIfCurrent's stricter all-representations check.
      if(current.has(record.id)){ambiguous.add(record.id);continue;}
      const ok=this.recordIsCurrent(record,live,uris);
      current.set(record.id,ok);
      if(ok&&wanted.has(record.id))byId.set(record.id,record);
    }
    for(const id of others)if(!current.has(id))current.set(id,false);
    const formal=anchors.filter(record=>formalMaterialUri(record)!==undefined);
    const ancestors=this.evidenceParents(formal.map(record=>record.id),anchors);
    return {byId,ambiguous,current,ancestors,parts};
  }
  private materialEvidenceUris(records:readonly MemoryRecord[]):ReadonlyMap<string,string> {
    const ids=records.filter(record=>formalMaterialUri(record)!==undefined).map(record=>record.id);
    if(!ids.length||!(this.materialEvidenceTableStatement??=this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_state'")).get())return new Map();
    return (this.findMaterialEvidenceUris??=prepareMaterialEvidenceUriLookup(this.store.db))(ids);
  }
  private recordIsCurrent(record:MemoryRecord,current:ReadonlySet<string>|undefined,materialUris:ReadonlyMap<string,string>):boolean {
    const id=record.id;
    if(!(current?current.has(id):this.currentEvidence(id)))return false;
    // Formal Material anchors keep their immutable origin revision even when
    // Coding append reuses an unchanged prefix. The injected currentEvidence
    // resolver checks that the block is still active in the current head.
    const uri=formalMaterialUri(record);
    if(uri!==undefined)return uri===materialUris.get(id);
    if(record.provenance?.layer!=='derived')return true;
    const file=fileEvidenceSchema.safeParse(record.fileEvidence);
    // The injected host resolver verifies active, traceable file artifacts. Other
    // derived records (including model summaries and memories) are not evidence.
    return file.success&&file.data.chunkId===id&&file.data.captureId!==id;
  }
  dependencyIds(id:string):string[]{return this.dependenciesByEvidence([id]).get(id)!;}
  dependenciesByEvidence(ids:readonly string[]):Map<string,string[]> {
    const selected=[...new Set(ids)];
    return selected.length?this.evidenceParents(selected,this.readEvidence(selected)):new Map();
  }
  private evidenceParents(selected:string[],records:MemoryRecord[]):Map<string,string[]> {
    const parents=new Map(selected.map(id=>[id,new Set([id])]));
    if(!selected.length)return new Map();
    // The canonical reader batches Material metadata within one read. Use the
    // same first record as a single-ID lookup when representations overlap.
    const seen=new Set<string>();
    for(const record of records){
      const values=parents.get(record.id);
      if(!values||seen.has(record.id))continue;
      seen.add(record.id);
      const file=fileEvidenceSchema.safeParse(record.fileEvidence);
      if(file.success)values.add(file.data.captureId);
    }
    if(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='evidence_links'").get()){
      const rows=this.store.db.prepare(`SELECT owner_id AS anchor_id,target_id AS evidence_id FROM evidence_links
        WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence' AND owner_id IN (SELECT value FROM json_each(?)) ORDER BY owner_id,target_id`).all(JSON.stringify(selected));
      for(const row of rows)parents.get(String(row.anchor_id))?.add(String(row.evidence_id));
    }
    return new Map([...parents].map(([id,values])=>[id,[...values]]));
  }
  cursorFor(id:string,order:'created'|'event'='event'):string|null {
    const row=this.store.db.prepare('SELECT id,created_at,sort_at FROM memories WHERE id=?').get(id) as {id:string;created_at:string;sort_at:number}|undefined;
    if(!row)return null;
    return order==='created'?Buffer.from(JSON.stringify({at:row.created_at,id:row.id})).toString('base64url'):encodeMemoryCursor(row);
  }
  private buildPageQuery(args:MemoryPageOptions){
    const materialized=!hasUnmaterializedMemoryRows(this.store.db);
    const column=(name:string,path:string)=>materialized?`memories.${name}`:`json_extract(memories.json,'$.${path}')`;
    const conditions:string[]=[],values:(string|number)[]=[];
    if(!args.includeStale)conditions.push(`${column('status','status')}!='stale'`);
    if(args.excludeWithdrawn){
      conditions.push(`NOT EXISTS(SELECT 1 FROM evidence_links d JOIN memory_provider_evidence_revocations r ON r.id=d.target_id WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=memories.id AND json_extract(r.json,'$.releasedOriginal.memoryFingerprints.'||memories.id)=json_extract(memories.json,'$.fingerprint'))`);
    }
    if(!args.includeHistory){const at=args.asOf??new Date().toISOString();conditions.push(`(${column('superseded_by','supersededBy')} IS NULL OR julianday(${column('superseded_at','supersededAt')})>julianday(?))`);values.push(at);conditions.push(`(${column('valid_from','validFrom')} IS NULL OR julianday(${column('valid_from','validFrom')})<=julianday(?)) AND (${column('valid_until','validUntil')} IS NULL OR julianday(${column('valid_until','validUntil')})>julianday(?))`);values.push(at,at);}
    for(const key of ['tier','kind','status'] as const)if(args[key]){conditions.push(`${column(key,key)}=?`);values.push(args[key]!);}
    if(args.id){conditions.push('memories.id=?');values.push(args.id);}
    if(args.layer&&args.layer!=='all'){conditions.push("json_extract(memories.json,'$.admission.layer')=?");values.push(args.layer);}
    if(args.contextPriority){conditions.push("json_extract(memories.json,'$.contextPriority')=?");values.push(args.contextPriority);}
    if(args.excludeCodingScoped===true)conditions.push("COALESCE(json_extract(memories.json,'$.domain'),'')!='coding' AND COALESCE(json_array_length(memories.json,'$.scopeRefs'),0)=0");
    if(args.excludeStanding===true)conditions.push("json_extract(memories.json,'$.contextPriority') IS NOT 'standing'");
    if(args.evidenceIds!==undefined){
      conditions.push("EXISTS(SELECT 1 FROM evidence_links d WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=memories.id) AND NOT EXISTS(SELECT 1 FROM evidence_links d WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=memories.id AND d.target_id NOT IN (SELECT value FROM json_each(?)))");
      values.push(JSON.stringify(args.evidenceIds));
    }
    if(args.sourceIds!==undefined){
      const materialTables=Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_state'").get());
      const materialJoin=materialTables?" LEFT JOIN material_state e ON e.id='me:'||d.target_id AND e.kind='material_evidence' LEFT JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' ":'';
      const source=materialTables?"coalesce(c.provenance_source_id,parent.provenance_source_id,h.content_text,json_extract(released.json,'$.releasedOriginal.record.provenance.sourceId'),'')":"coalesce(c.provenance_source_id,parent.provenance_source_id,json_extract(released.json,'$.releasedOriginal.record.provenance.sourceId'),'')";
      conditions.push(`EXISTS(SELECT 1 FROM evidence_links d WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=memories.id) AND NOT EXISTS(SELECT 1 FROM evidence_links d LEFT JOIN items c ON c.id=d.target_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL LEFT JOIN item_chunks chunk ON chunk.id=d.target_id LEFT JOIN items parent ON parent.id=chunk.item_id AND parent.fingerprint IS NOT NULL AND parent.deleted_at IS NULL ${materialJoin} LEFT JOIN memory_provider_evidence_revocations released ON released.id=d.target_id WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=memories.id AND ${source} NOT IN (SELECT value FROM json_each(?)))`);
      values.push(JSON.stringify(args.sourceIds));
    }
    if(args.sourceId){
      const materialTables=Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE name='material_state'").get());
      const materialJoin=materialTables?" LEFT JOIN material_state e ON e.id='me:'||d.target_id AND e.kind='material_evidence' LEFT JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head' ":'';
      const source=materialTables?"coalesce(c.provenance_source_id,parent.provenance_source_id,h.content_text,json_extract(released.json,'$.releasedOriginal.record.provenance.sourceId'),'')":"coalesce(c.provenance_source_id,parent.provenance_source_id,json_extract(released.json,'$.releasedOriginal.record.provenance.sourceId'),'')";
      conditions.push(`EXISTS(SELECT 1 FROM evidence_links d WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=memories.id) AND NOT EXISTS(SELECT 1 FROM evidence_links d LEFT JOIN items c ON c.id=d.target_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL LEFT JOIN item_chunks chunk ON chunk.id=d.target_id LEFT JOIN items parent ON parent.id=chunk.item_id AND parent.fingerprint IS NOT NULL AND parent.deleted_at IS NULL ${materialJoin} LEFT JOIN memory_provider_evidence_revocations released ON released.id=d.target_id WHERE d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=memories.id AND ${source}!=?)`);values.push(args.sourceId);
    }
    if(args.query?.trim()){
      const terms=args.query.trim().split(/\s+/u).slice(0,12),long=terms.filter(t=>Array.from(t).length>=3);
      if(long.length){conditions.push("memories.id IN (SELECT item_id FROM items_fts WHERE items_fts MATCH ? AND kind='memory')");values.push(long.map(t=>'"'+t.replaceAll('"','""')+'"').join(' AND '));}
      for(const term of terms.filter(t=>Array.from(t).length<3)){conditions.push("memories.id IN (SELECT item_id FROM items_fts WHERE kind='memory' AND instr(lower(title||' '||body),lower(?))>0)");values.push(term);}
    }
    if(args.deviceId||args.after||args.before){
      const mismatch:string[]=[];
      if(args.deviceId){mismatch.push("coalesce(json_extract(e.value,'$.deviceId'),'')!=?");values.push(args.deviceId);}
      if(args.after){mismatch.push(`strftime('%Y-%m-%dT%H:%M:%fZ',${memoryScopeAtSql})<?`);values.push(new Date(args.after).toISOString());}
      if(args.before){mismatch.push(`strftime('%Y-%m-%dT%H:%M:%fZ',${memoryScopeAtSql})>=?`);values.push(new Date(args.before).toISOString());}
      conditions.push(`EXISTS(SELECT 1 FROM json_each(memories.json,'$.evidence') e) AND NOT EXISTS(SELECT 1 FROM json_each(memories.json,'$.evidence') e WHERE (${mismatch.join(' OR ')}))`);
    }
    if(args.eventAfter){
      conditions.push("coalesce(memories.event_end,memories.event_start)>=?");
      values.push(new Date(args.eventAfter).toISOString());
    }
    if(args.eventBefore){
      conditions.push("memories.event_start<?");
      values.push(new Date(args.eventBefore).toISOString());
    }
    const codingFilters=(['projectKey','repositoryKey','provider','sessionId'] as const).filter(key=>args[key]);
    if(codingFilters.length){
      conditions.push("json_array_length(memories.json,'$.scopeRefs')>0");
      conditions.push(`NOT EXISTS(SELECT 1 FROM json_each(memories.json,'$.scopeRefs') scope WHERE ${codingFilters.map(key=>`coalesce(json_extract(scope.value,'$.${key}'),'')!=?`).join(' OR ')})`);
      values.push(...codingFilters.map(key=>args[key]!));
    }
    const pageConditions=[...conditions],pageValues=[...values];
    const byCreated=args.order==='created';
    if(args.cursor){
      if(byCreated){
        let position:{at:string;id:string};
        try{position=z.object({at:z.string().datetime({offset:true}),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));}
        catch{throw new StoreError('Invalid memory cursor');}
        pageConditions.push('(memories.created_at<? OR (memories.created_at=? AND memories.id<?))');
        pageValues.push(position.at,position.at,position.id);
      }else{
        let position:z.infer<typeof memoryCursorSchema>;
        try{position=memoryCursorSchema.parse(JSON.parse(Buffer.from(args.cursor,'base64url').toString()));}
        catch{throw new StoreError('Invalid memory cursor');}
        pageConditions.push('(memories.sort_at<? OR (memories.sort_at=? AND (memories.created_at<? OR (memories.created_at=? AND memories.id<?))))');
        pageValues.push(position.sortAt,position.sortAt,position.at,position.at,position.id);
      }
    }
    return {conditions,values,pageConditions,pageValues,byCreated};
  }
  private projectOverviewRow(row:Record<string,unknown>){
    const sortMs=typeof row.sort_at==='number'&&Number.isFinite(row.sort_at)?row.sort_at:undefined;
    return {...JSON.parse(String(row.json)),...(sortMs!==undefined?{eventAt:new Date(sortMs).toISOString()}:{}),...(row.context_priority?{contextPriority:row.context_priority}:{}),disclosure:{detail:'/api/memories/'+row.id,evidence:'/api/memories/'+row.id+'/evidence',text:'/api/memories/'+row.id+'/text'}};
  }
  *iterateOverview(args:MemoryPageOptions={},batchSize=200):Generator<{item:any;cursor:string}[]>{
    const {pageConditions,pageValues,byCreated}=this.buildPageQuery(args);
    const orderBy=byCreated?'memories.created_at DESC,memories.id DESC':'memories.sort_at DESC,memories.created_at DESC,memories.id DESC';
    const statement=this.store.db.prepare(`SELECT id,created_at,${memoryOverviewProjectionSql} AS json,memories.sort_at AS sort_at,json_extract(memories.json,'$.contextPriority') AS context_priority FROM memories ${pageConditions.length?'WHERE '+pageConditions.join(' AND '):''} ORDER BY ${orderBy}`);
    let chunk:{item:any;cursor:string}[]=[];
    for(const row of statement.iterate(...pageValues)){
      const cursor=byCreated?Buffer.from(JSON.stringify({at:String(row.created_at),id:String(row.id)})).toString('base64url'):encodeMemoryCursor(row);
      chunk.push({item:this.projectOverviewRow(row),cursor});
      if(chunk.length>=batchSize){yield chunk;chunk=[];}
    }
    if(chunk.length)yield chunk;
  }
  /** Lightweight metadata iterator for visibility counting without constructing overview JSON projections. */
  *iterateVisibilityMeta(args:MemoryPageOptions={},batchSize=500):Generator<Array<{id:string;evidence:string;evidenceIds:string|null;status:string|null;contextPriority:string|null;domain:string|null;codingKind:string|null}>>{
    const {conditions,values}=this.buildPageQuery(args);
    const statement=this.store.db.prepare(`SELECT id,
      json_extract(memories.json,'$.evidence') AS evidence,
      json_extract(memories.json,'$.evidenceIds') AS evidence_ids,
      json_extract(memories.json,'$.status') AS status,
      json_extract(memories.json,'$.contextPriority') AS context_priority,
      json_extract(memories.json,'$.domain') AS domain,
      json_extract(memories.json,'$.coding.kind') AS coding_kind
      FROM memories ${conditions.length?'WHERE '+conditions.join(' AND '):''}`);
    let chunk:Array<{id:string;evidence:string;evidenceIds:string|null;status:string|null;contextPriority:string|null;domain:string|null;codingKind:string|null}>=[];
    for(const row of statement.iterate(...values)){
      chunk.push({
        id:String(row.id),
        evidence:String(row.evidence??'[]'),
        evidenceIds:row.evidence_ids===null||row.evidence_ids===undefined?null:String(row.evidence_ids),
        status:row.status===null||row.status===undefined?null:String(row.status),
        contextPriority:row.context_priority===null||row.context_priority===undefined?null:String(row.context_priority),
        domain:row.domain===null||row.domain===undefined?null:String(row.domain),
        codingKind:row.coding_kind===null||row.coding_kind===undefined?null:String(row.coding_kind),
      });
      if(chunk.length>=batchSize){yield chunk;chunk=[];}
    }
    if(chunk.length)yield chunk;
  }
  /** Earliest future validity/supersession timestamp after nowIso, or Infinity when none exists. */
  nextTimedVisibilityBoundary(nowIso:string):number{
    const materialized=!hasUnmaterializedMemoryRows(this.store.db);
    const validFrom=materialized?'valid_from':"json_extract(json,'$.validFrom')",validUntil=materialized?'valid_until':"json_extract(json,'$.validUntil')";
    const supersededBy=materialized?'superseded_by':"json_extract(json,'$.supersededBy')",supersededAt=materialized?'superseded_at':"json_extract(json,'$.supersededAt')";
    const row=this.store.db.prepare(`SELECT MIN(ts) AS next_at FROM (
      SELECT ${validFrom} AS ts FROM memories WHERE ${validFrom} IS NOT NULL AND julianday(${validFrom})>julianday(?)
      UNION ALL SELECT ${validUntil} AS ts FROM memories WHERE ${validUntil} IS NOT NULL AND julianday(${validUntil})>julianday(?)
      UNION ALL SELECT ${supersededAt} AS ts FROM memories WHERE ${supersededBy} IS NOT NULL AND ${supersededAt} IS NOT NULL AND julianday(${supersededAt})>julianday(?)
    )`).get(nowIso,nowIso,nowIso) as {next_at?:string|null}|undefined;
    const parsed=row?.next_at?Date.parse(String(row.next_at)):NaN;
    return Number.isFinite(parsed)?parsed:Infinity;
  }
  page(args:MemoryPageOptions={}):{items:any[];nextCursor:string|null;total?:number} {
    if(args.cursor&&args.offset!==undefined)throw new StoreError('Cannot combine memory cursor and offset',400);
    const limit=Math.max(1,Math.min(args.limit??30,200)),offset=args.offset===undefined?0:Math.max(0,Math.trunc(args.offset));
    const {conditions,values,pageConditions,pageValues,byCreated}=this.buildPageQuery(args);
    const total=args.includeTotal?Number(this.store.db.prepare(`SELECT COUNT(*) AS n FROM memories ${conditions.length?'WHERE '+conditions.join(' AND '):''}`).get(...values)!.n):undefined;
    const orderBy=byCreated?'memories.created_at DESC,memories.id DESC':'memories.sort_at DESC,memories.created_at DESC,memories.id DESC';
    const rows=this.store.db.prepare(`SELECT id,created_at,${memoryOverviewProjectionSql} AS json,memories.sort_at AS sort_at,json_extract(memories.json,'$.contextPriority') AS context_priority FROM memories ${pageConditions.length?'WHERE '+pageConditions.join(' AND '):''} ORDER BY ${orderBy} LIMIT ?${args.offset!==undefined?' OFFSET ?':''}`).all(...pageValues,limit+1,...(args.offset!==undefined?[offset]:[]));
    const page=rows.slice(0,limit),last=page.at(-1);
    const nextCursor=rows.length>limit&&last?(byCreated?Buffer.from(JSON.stringify({at:String(last.created_at),id:String(last.id)})).toString('base64url'):encodeMemoryCursor(last)):null;
    return {items:page.map(row=>args.level==='detail'?this.get(String(row.id)):this.projectOverviewRow(row)),nextCursor,...(total===undefined?{}:{total})};
  }
  list(args:Parameters<MemoryStore['page']>[0]={}){return this.page(args).items;}
  text(id:string){const m=this.get(id);return `# ${m.title}\n\n${m.statement}\n\n## Uncertainty\n\n${m.uncertainty}\n\n## Provenance\n\nStatus: ${m.status}\nTier: ${m.tier??'episode'}\nKind: ${m.kind??'episodic'}\nModel: ${m.model}\nSkill: ${m.skillVersion??'unknown'}\n\n${(m.evidence??[]).map(e=>`- ${e.id} (${e.occurredAt??e.recordedAt??e.capturedAt})${e.quote?'\n  '+e.quote.replaceAll('\n','\n  '):''}`).join('\n')}\n`;}
  /** Fetch canonical cards for one synchronous visibility or transport check. */
  getMany(ids:readonly string[],filter?:MemoryPageOptions){
    const cards=new Map<string,Memory>();
    if(!ids.length)return cards;
    const {conditions,values}=filter?this.buildPageQuery(filter):{conditions:[],values:[]};
    const rows=this.store.db.prepare(`SELECT memories.id,memories.json FROM json_each(?) wanted CROSS JOIN memories ON memories.id=wanted.value
      ${conditions.length?'WHERE '+conditions.join(' AND '):''}`).iterate(JSON.stringify([...new Set(ids)]),...values);
    for(const row of rows){
      const card=memorySchema.parse(JSON.parse(String(row.json)));
      if(card.id===row.id)cards.set(card.id,card);
    }
    return cards;
  }
  get(id:string):Memory{const row=this.store.db.prepare('SELECT json FROM memories WHERE id=?').get(id) as {json:string}|undefined;if(!row)throw new StoreError('Memory not found',404);return memorySchema.parse(JSON.parse(row.json));}
  /** Retire products of this interpretation, not the independent originals.
   * The existing evidence invalidation also fences frozen task inputs and late
   * query results. Owner correction itself remains a separate original note. */
  private invalidateInterpretation(id:string,deleted=false){
    const rows=this.store.db.prepare(`WITH RECURSIVE affected(id) AS (
      SELECT ? UNION SELECT m.id FROM memories m JOIN affected a
        JOIN json_each(m.json,'$.relatedMemoryIds') parent ON parent.value=a.id
    ) SELECT id FROM affected`).all(id).map(row=>String(row.id));
    if(rows.length>1){const updated=this.store.db.prepare("UPDATE memories SET json=json_set(json,'$.status','stale','$.staleReason','evidence_changed') WHERE id IN (SELECT value FROM json_each(?)) AND id!=? RETURNING id,json_extract(json,'$.tier') AS tier").all(JSON.stringify(rows),id) as Array<{id:string;tier:string|null}>;if(updated.length)onMemoriesUpdated(this.store.db,updated);bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);}
    this.store.invalidateConversationAnswers(rows,deleted);
    // Insight reports retain their own bodies across non-destructive edits.
    // On explicit deletion, remove only reports directly referencing deleted rows.
    if(deleted){
      this.store.db.prepare(`DELETE FROM insights WHERE
        EXISTS(SELECT 1 FROM json_each(insights.json,'$.citations') c JOIN json_each(?) changed ON changed.value=json_extract(c.value,'$.id'))
        OR EXISTS(SELECT 1 FROM json_each(insights.json,'$.evidenceDependencies.ids') d JOIN json_each(?) changed ON changed.value=d.value)
        OR EXISTS(SELECT 1 FROM json_each(insights.json,'$.originalEvidenceDependencies.ids') d JOIN json_each(?) changed ON changed.value=d.value)`).run(JSON.stringify(rows),JSON.stringify(rows),JSON.stringify(rows));
    }
  }
  extract(result:QueryResult,model:string,options:MemoryExtractOptions={}) {
    assertMemoryWorkAnswerSize(result.answer);
    let input:unknown;try{input=JSON.parse(result.answer);}catch{throw new MemoryOutputValidationError('json','Model returned an invalid memory format; no memories were saved');}
    if(options.timeZone&&input&&typeof input==='object'&&!Array.isArray(input)&&Array.isArray((input as {memories?:unknown}).memories)){
      const rawInput=input as {memories:unknown[]};
      input={...rawInput,memories:rawInput.memories.map(entry=>{
        if(!entry||typeof entry!=='object'||Array.isArray(entry))return entry;
        const row={...(entry as Record<string,unknown>)};
        if('eventTime' in row)row.eventTime=normalizeModelEventTime(row.eventTime,options.timeZone);
        if('validFrom' in row)row.validFrom=normalizeModelDatetime(row.validFrom,options.timeZone);
        if('validUntil' in row)row.validUntil=normalizeModelDatetime(row.validUntil,options.timeZone);
        return row;
      })};
    }
    const claims=z.array(claimSchema),maxCandidates=options.workContract?undefined:8;
    const citationIds=z.array(z.string().uuid());
    const parsed=withAuthorityKeyGuard(z.object({memories:maxCandidates===undefined?claims:claims.max(maxCandidates),citationIds:citationIds.optional(),...(options.workContract?{coverage:optionalNullish(memoryRangeEvaluationCoverageSchema)}:{})})).safeParse(input);
    if(!parsed.success){
      const codingIssue=parsed.error.issues.find(issue=>issue.path[2]==='coding'||issue.code==='unrecognized_keys'&&issue.keys.includes('applicability'));
      const issue=codingIssue??parsed.error.issues[0],candidateIndex=issue.path[1];
      const maxItems=issue.code==='too_big'&&issue.type==='array'&&issue.inclusive&&typeof issue.maximum==='number'&&Number.isSafeInteger(issue.maximum)&&issue.maximum>=0?issue.maximum:undefined;
      const schemaIssues:MemorySchemaIssue[]=[];
      let omittedSchemaIssues=0;
      if(!codingIssue&&parsed.error.issues.length>1){
        const seen=new Set<string>();
        for(const item of parsed.error.issues){
          const fieldPath=validationLocation(item.path),problem=validationProblem(item),key=fieldPath+'\0'+problem;
          if(seen.has(key))continue;
          seen.add(key);
          const idx=item.path[0]==='memories'&&typeof item.path[1]==='number'?item.path[1]:undefined;
          if(schemaIssues.length<32)schemaIssues.push({fieldPath,problem,...(idx===undefined?{}:{candidateIndex:idx})});
          else omittedSchemaIssues++;
        }
      }
      throw new MemoryOutputValidationError(codingIssue?'coding_contract':'schema','Model returned an invalid memory structure; no memories were saved',{
        fieldPath:validationLocation(issue.path),problem:validationProblem(issue),workContract:options.workContract,
        ...(typeof candidateIndex==='number'?{candidateIndex}:{}),...(maxItems===undefined?{}:{maxItems}),
        ...(schemaIssues.length>1?{schemaIssues,...(omittedSchemaIssues?{omittedSchemaIssues}:{})}:{}),
      });
    }
    const allowed=new Set(result.citations.map(c=>c.id)),now=options.at??new Date().toISOString(),items:Memory[]=[];
    if(parsed.data.citationIds){const repeated=new Set(parsed.data.citationIds);if(repeated.size!==allowed.size||[...repeated].some(id=>!allowed.has(id)))throw new MemoryOutputValidationError('citations','Repeated memory citation envelope does not match verified evidence');}

    const own=!options.validateOnly&&!this.store.db.isTransaction;if(own)this.store.db.exec('BEGIN IMMEDIATE');
    try{
      const evidenceIds=[...new Set([...Object.keys(options.expectedFingerprints??{}),...result.citations.map(c=>c.id)])];
      const evidence=this.readEvidence(evidenceIds),evidenceById=new Map(evidence.map(record=>[record.id,record])),current=new Map<string,boolean>();
      // This guard is synchronous: reuse its canonical read while checking the
      // whole set against the live resolver. Later validation/commit calls read afresh.
      const materialUris=this.materialEvidenceUris(evidence),currentIds=this.currentEvidenceBatch?.([...evidenceById.keys()]);
      for(const record of evidence)if(!current.has(record.id))current.set(record.id,this.recordIsCurrent(record,currentIds,materialUris));
      let imageReads:ReturnType<typeof memoryImageReadReceipts>;
      try{imageReads=memoryImageReadReceipts(result);}catch{throw new MemoryOutputValidationError('image_evidence','Invalid host image read proof');}
      // Validate all batch inputs after model completion, including zero-candidate batches.
      for(const [id,expected] of Object.entries(options.expectedFingerprints??{})){
        const record=evidenceById.get(id);
        if(!record||!current.get(id)||memoryEvidenceFingerprint(record)!==expected)throw new StoreError('Memory evidence changed during extraction',409);
      }
      const quoteIssues:MemoryQuoteIssue[]=[];
      let omittedQuoteIssues=0;
      let firstQuoteFailure:MemoryOutputValidationError|undefined;
      const claimSchemaIssues:MemorySchemaIssue[]=[];
      let omittedClaimSchemaIssues=0;
      let firstClaimSchemaProblem:keyof typeof candidateSchemaRules|undefined;
      const recordClaimSchema=(candidateIndex:number,field:string,problem:keyof typeof candidateSchemaRules)=>{
        firstClaimSchemaProblem??=problem;
        if(claimSchemaIssues.length<32)claimSchemaIssues.push({fieldPath:`memories[${candidateIndex}].${field}`,problem,candidateIndex});
        else omittedClaimSchemaIssues++;
      };
      for(const [candidateIndex,m] of parsed.data.memories.entries()){
        if(!m.admission||!m.evidence){recordClaimSchema(candidateIndex,!m.admission?'admission':'evidence','missing_admission_or_evidence');continue;}
        if(m.contextPriority&&m.admission.layer!=='memory')recordClaimSchema(candidateIndex,'contextPriority','standing_observation');
        if(options.tier!=='consolidated'&&m.relatedMemoryIds?.length)recordClaimSchema(candidateIndex,'relatedMemoryIds','episode_lineage');
        if(m.validFrom&&m.validUntil&&Date.parse(m.validFrom)>=Date.parse(m.validUntil))recordClaimSchema(candidateIndex,'validUntil','reversed_validity');
        const derivedIds=[...new Set(m.evidence.map(span=>span.id))];
        const ids=m.evidenceIds?.length?[...new Set(m.evidenceIds)]:derivedIds;
        if(!ids.length)recordClaimSchema(candidateIndex,'evidenceIds','missing_admission_or_evidence');
        if(m.coding?.scope==='shared'&&!['principle','preference'].includes(m.coding.kind))recordClaimSchema(candidateIndex,'coding.scope','invalid_shared_kind');
      }
      if(claimSchemaIssues.length){
        const first=claimSchemaIssues[0];
        throw new MemoryOutputValidationError('schema',candidateSchemaRules[firstClaimSchemaProblem!],{
          candidateIndex:first.candidateIndex,fieldPath:first.fieldPath,problem:first.problem,workContract:options.workContract,
          ...(claimSchemaIssues.length>1?{schemaIssues:claimSchemaIssues,...(omittedClaimSchemaIssues?{omittedSchemaIssues:omittedClaimSchemaIssues}:{})}:{}),
        });
      }
      const validateClaims=()=>parsed.data.memories.map((m,candidateIndex)=>{
        const schemaError=(field:string,problem:keyof typeof candidateSchemaRules)=>new MemoryOutputValidationError('schema',candidateSchemaRules[problem],{
          candidateIndex,fieldPath:`memories[${candidateIndex}].${field}`,problem,workContract:options.workContract,
        });
        if(!m.admission||!m.evidence)throw schemaError(!m.admission?'admission':'evidence','missing_admission_or_evidence');
        if(m.contextPriority&&m.admission.layer!=='memory')throw schemaError('contextPriority','standing_observation');
        if(options.tier==='consolidated'&&(m.admission?.layer!=='memory'||!m.relatedMemoryIds?.length))throw new MemoryOutputValidationError('schema','Consolidation requires selected memory and precise input lineage');
        if(m.relatedMemoryIds?.some(id=>!options.relatedMemoryIds?.includes(id)))throw new MemoryOutputValidationError('scope','Related memory is outside supplied candidates');
        if(options.tier!=='consolidated'&&m.relatedMemoryIds?.length)throw schemaError('relatedMemoryIds','episode_lineage');
        if(m.validFrom&&m.validUntil&&Date.parse(m.validFrom)>=Date.parse(m.validUntil))throw schemaError('validUntil','reversed_validity');
        const derivedIds=m.evidence?[...new Set(m.evidence.map(span=>span.id))]:[];
        const ids=m.evidenceIds?.length?[...new Set(m.evidenceIds)]:derivedIds;
        if(!ids.length)throw schemaError('evidenceIds','missing_admission_or_evidence');
        const records=new Map<string,MemoryRecord>();
        for(const id of ids){
          if(!allowed.has(id))throw new MemoryOutputValidationError('citations','Memory evidence was not retrieved or declared in the outer citations');
          if(options.evidenceRanges&&!options.evidenceRanges.some(range=>range.id===id))throw new MemoryOutputValidationError('scope','Memory evidence is outside this batch');
          const record=evidenceById.get(id);
          if(!record||!current.get(id))throw new StoreError('Memory evidence is missing or superseded',409);
          if(record.provenance?.document?.fileIndex?.coverage==='lightweight')throw new MemoryOutputValidationError('scope','Lightweight indexes require verified original excerpts before memory extraction');
          records.set(id,record);
        }
        try{validateInlineCitations(m.statement+'\n'+m.uncertainty,ids,allowed);}catch{throw new MemoryOutputValidationError('citations','Memory inline citations do not match the declared retrieved evidence');}
        const domain=m.domain??(m.coding?'coding':options.profile??'personal');
        if((domain==='coding')!==!!m.coding)throw new MemoryOutputValidationError('coding_contract','Only coding claims require coding applicability; personal claims must omit coding',{candidateIndex});
        if(options.tier==='consolidated'&&domain!==(options.profile??'personal'))throw new MemoryOutputValidationError('scope','Consolidation must preserve the selected semantic domain');
        if(domain==='coding'&&!m.evidence)throw new MemoryOutputValidationError('coding_contract','Coding memories require exact original quotes and applicability',{candidateIndex});
        if(m.coding?.scope==='project'&&[...records.values()].some(r=>!r.provenance?.document?.coding&&!r.metadata?.memoryCorrection?.scopeRefs.length))throw new MemoryOutputValidationError('coding_scope','Project scope requires host-owned project identity',{candidateIndex});
        if(m.coding?.scope==='project'&&[...records.values()].some(r=>{const c=r.provenance?.document?.coding;return c&&(c.projectIdentity!==undefined||c.projectKey===sha256(`${c.provider}:${c.sessionId}`))&&codingProjectIdentity(c)!=='workspace';}))throw new MemoryOutputValidationError('coding_scope','Unresolved or session-only project identity requires session scope',{candidateIndex});
        if(m.coding?.scope==='shared'&&!['principle','preference'].includes(m.coding.kind))throw schemaError('coding.scope','invalid_shared_kind');
        const scopeRefs=[...new Map([...records.values()].flatMap(r=>{const c=r.provenance?.document?.coding;if(r.source==='note'&&r.metadata?.memoryCorrection)return r.metadata.memoryCorrection.scopeRefs.map(scope=>[JSON.stringify(scope),scope] as const);return c?[[JSON.stringify([r.provenance?.sourceId,r.deviceId,c.provider,c.sessionId,c.projectKey,c.branch]),{sourceId:r.provenance?.sourceId,deviceId:r.deviceId,provider:c.provider,sessionId:c.sessionId,projectKey:c.projectKey,...(c.projectName?{projectName:c.projectName}:{}),...(c.projectIdentity?{projectIdentity:c.projectIdentity}:{}),...(c.repositoryKey?{repositoryKey:c.repositoryKey}:{}),...(c.branch?{branch:c.branch}:{})}] as const]:[]})).values()];
        const evidence:MemoryEvidence[]=[];
        const spans=m.evidence;
        if(spans){
          for(const [spanIndex,span] of spans.entries()){
            const record=records.get(span.id);
            if(span.image){
              const selector=span.image,locator=memoryImageLocator(this.store,span.id);
              const image=imageReads.find(receipt=>receipt.id===span.id&&receipt.imageView.original.sha256===selector.originalSha256&&receipt.imageView.viewId===selector.viewId)?.imageView;
              if(!record||!locator||locator.sha256!==selector.originalSha256||!image)throw new MemoryOutputValidationError('image_evidence','Visual evidence requires this run\'s delivered current original image',{candidateIndex,spanIndex,evidenceId:span.id});
              evidence.push(reference(record,{image}));continue;
            }
            if(memoryImageLocator(this.store,span.id)||memoryImageInterpretation(this.store,span.id))throw new MemoryOutputValidationError('image_evidence','Image locators and model interpretations are navigation, not verbatim original text',{candidateIndex,spanIndex,evidenceId:span.id});
            const quote=span.quote!,length=span.length??quote.length;
            const details:MemoryValidationDetails={candidateIndex,spanIndex,evidenceId:span.id,declaredOffset:span.offset,declaredLength:span.length,quoteLength:quote.length,sourceLength:record?.ocrText.length};
            if(!record)throw new MemoryOutputValidationError('quote_evidence_undeclared','Memory quote references evidence not declared by this candidate',details);
            const ranges=options.evidenceRanges?.filter(range=>range.id===span.id)??[{offset:0,length:record.ocrText.length}];
            const match=locateMemoryQuote(record.ocrText,quote,span.offset,length,ranges);
            if('code' in match){
              if(match.authorizedMatches!==undefined)details.authorizedMatches=match.authorizedMatches;
              firstQuoteFailure??=new MemoryOutputValidationError(match.code,match.message,details);
              if(quoteIssues.length<32)quoteIssues.push({candidateIndex,spanIndex,code:match.code});
              else omittedQuoteIssues++;
              continue;
            }
            evidence.push(reference(record,{offset:match.offset,length:match.length,quote:match.quote}));
          }
          const missingId=ids.find(id=>!spans.some(span=>span.id===id));
          if(missingId)throw new MemoryOutputValidationError('missing_quote','Every memory evidence ID needs a matching quote',{candidateIndex,evidenceId:missingId});
        }else for(const id of ids){const ranges=options.evidenceRanges?.filter(range=>range.id===id);if(ranges?.length)for(const range of ranges)evidence.push(reference(records.get(id)!,{offset:range.offset,length:range.length}));else evidence.push(reference(records.get(id)!));}
        for(const relation of m.relations??[]){
          const target=this.get(relation.memoryId);
          if(target.status==='stale'||target.supersededBy||target.fingerprint!==relation.fingerprint||target.version!==relation.version||target.evidenceIds.some(id=>!this.isCurrentEvidence(id)))throw new StoreError('Related memory changed during extraction',409);
          if(!target.evidenceIds.some(id=>ids.includes(id)))throw new MemoryOutputValidationError('scope','A memory relationship requires retrieved original evidence from its target');
          if(target.domain!==domain)throw new MemoryOutputValidationError('scope','Memory relationship cannot cross domains');
          if(domain==='coding'&&target.coding?.scope!=='shared'&&m.coding?.scope==='shared')throw new MemoryOutputValidationError('scope','A project memory cannot be automatically replaced by global advice');
          if(domain==='coding'&&((target.coding?.scope==='session'&&m.coding?.scope!=='session')||target.scopeRefs?.some(old=>!scopeRefs.some(next=>next.projectKey===old.projectKey&&next.repositoryKey===old.repositoryKey))||scopeRefs.some(next=>!target.scopeRefs?.some(old=>next.projectKey===old.projectKey&&next.repositoryKey===old.repositoryKey&&(target.coding?.scope!=='session'||next.sessionId===old.sessionId&&next.provider===old.provider)))))throw new MemoryOutputValidationError('scope','Memory relationship cannot broaden project scope');
        }
        return {...m,admission:m.admission!,evidenceIds:ids,evidence,domain,...(scopeRefs.length?{scopeRefs}:{})};
      });
      const claims=validateClaims();
      if(firstQuoteFailure){
        if(quoteIssues.length>1)firstQuoteFailure.details.quoteIssues=quoteIssues;
        if(omittedQuoteIssues)firstQuoteFailure.details.omittedQuoteIssues=omittedQuoteIssues;
        throw firstQuoteFailure;
      }
      if(options.validateOnly){return {items:[] as Memory[],runId:result.runId};}
      const receipt=options.reviewReceipt?memoryReviewReceiptSchema.parse(options.reviewReceipt):undefined;
      if(receipt?.decision==='not_required'&&(
        options.integration!==undefined||options.tier==='consolidated'||receipt.draftRunId!==result.runId||options.reviewRunId!==undefined||
        (receipt.policy==='direct-extraction@1'
          ?(options.strategy!==undefined||receipt.strategy!==undefined)
          :(options.strategy?.review!==null||JSON.stringify(receipt.strategy)!==JSON.stringify(options.strategy.recipe)))
      ))throw new StoreError('Memory direct-publication receipt does not match its selected recipe and extraction',409);
      const publish=Boolean(receipt?.resultHash&&(receipt.reviewRunId||receipt.decision==='not_required'));
      if(!options.validateOnly&&receipt?.resultHash&&receipt.resultHash!==sha256(result.answer))throw new StoreError('Memory review result changed before commit',409);
      if(!options.validateOnly&&this.deletions.snapshot()!==(receipt?.deletionSnapshot??this.deletions.snapshot()) )throw new StoreError('Memory deletion policy changed before commit',409);
      if(!options.validateOnly&&this.store.db.prepare('SELECT 1 FROM memory_deletions LIMIT 1').get()&&!receipt?.deletionSnapshot)throw new StoreError('Memory requires current deletion review before commit',409);
      for(const m of claims){
        const parents=m.relatedMemoryIds??[];
        if(options.tier==='consolidated'){
          for(const id of parents){const parent=this.get(id);if(parent.status==='stale'||parent.supersededBy||parent.domain!==m.domain||!parent.evidenceIds.some(e=>m.evidenceIds.includes(e)))throw new MemoryOutputValidationError('scope','Each current parent must contribute original evidence');}
          if(parents.some(id=>this.get(id).statement===m.statement))throw new MemoryOutputValidationError('schema','Consolidation must add value, not copy an input');
        }
        const fingerprint=sha256(JSON.stringify([...(options.integration?[options.integration]:[]),...(options.strategy?[options.strategy]:[]),options.tier??'episode',m.admission??null,...(m.contextPriority?[m.contextPriority]:[]),m.coding??null,...(m.eventTime?[m.eventTime]:[]),...(m.relations?.length||m.validFrom||m.validUntil?[m.relations??null,m.validFrom??null,m.validUntil??null]:[]),m.statement,[...m.evidenceIds].sort(),m.evidence.map(e=>[e.id,e.contentHash,e.offset,e.length,...(e.image?[e.image]:[])])]));
        const duplicate=this.store.db.prepare("SELECT json FROM memories WHERE json_extract(json,'$.fingerprint')=? AND json_extract(json,'$.status')!='stale'").get(fingerprint) as {json:string}|undefined;
        if(duplicate){const existing=JSON.parse(duplicate.json) as Memory;if(existing.status==='proposed'&&publish){existing.reviewReceipt=receipt;existing.reviewRunId=receipt!.reviewRunId;const upd=updateMemoryRowJson(this.store.db,existing.id,existing,existing.createdAt);if(upd.changes>0)onMemoriesUpdated(this.store.db,[{id:existing.id,tier:upd.tier}]);items.push(this.publish(existing.id,existing.version,now));}else items.push(existing);continue;}
        const value:Memory={...m,integration:options.integration,strategy:options.strategy,version:1,id:randomUUID(),tier:options.tier??'episode',kind:m.kind??'episodic',relatedMemoryIds:m.relatedMemoryIds,reviewRunId:options.reviewRunId,reviewReceipt:options.reviewReceipt,createdAt:now,status:'proposed',model:options.reviewReceipt?.model??result.usage?.model??model,runId:result.runId,skillVersion:options.skillVersion??MEMORY_SKILL_VERSION,fingerprint};
        insertMemoryRow(this.store.db,value.id,now,value);
        recordMemoryLifecycleEvent(this.store.db,value.id,value.tier,now);
        bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
        addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.memory,value.id,EVIDENCE_LINK_TARGET.item,[...new Set(value.evidenceIds.flatMap(id=>this.dependencyIds(id)))],EVIDENCE_LINK_ROLE.evidence,{ignore:true,createdAt:now});
        items.push(publish?this.publish(value.id,value.version,now):value);
      }
      options.onSaved?.(items);
      if(own)this.store.db.exec('COMMIT');return {items,runId:result.runId};
    }catch(error){if(own){if(this.store.db.isTransaction){this.store.db.exec('ROLLBACK');}}throw error;}
  }
  publish(id:string,version?:number,at=new Date().toISOString()){
    const m=this.get(id);if(version!==undefined&&version!==m.version)throw new StoreError('Memory changed; refresh before activation',409);
    if(m.status==='stale'||m.supersededBy||m.evidenceIds.some(e=>!this.isCurrentEvidence(e)))throw new StoreError('Evidence has changed; extract again before publishing',409);
    if(m.status==='published')return m;
    if(this.store.db.prepare('SELECT 1 FROM memory_deletions LIMIT 1').get()&&m.reviewReceipt?.deletionSnapshot!==this.deletions.snapshot())throw new StoreError('Memory requires current deletion review before activation',409);
    if(m.relations?.length&&version===undefined)throw new StoreError('A reviewed memory version is required before applying relationships',409);
    const own=!this.store.db.isTransaction;if(own)this.store.db.exec('BEGIN IMMEDIATE');try{
      for(const relation of m.relations??[]){const target=this.get(relation.memoryId);if(target.status==='stale'||target.supersededBy||target.fingerprint!==relation.fingerprint||target.version!==relation.version||target.evidenceIds.some(id=>!this.isCurrentEvidence(id)))throw new StoreError('Related memory changed; review the relationship again',409);
        if(relation.kind==='supersedes'){target.supersededBy=m.id;target.supersededAt=m.validFrom??m.reviewReceipt?.contextTime??at;target.version=target.version+1;target.updatedAt=at;const upd=updateMemoryRowJson(this.store.db,target.id,target,target.createdAt);if(upd.changes>0)onMemoriesUpdated(this.store.db,[{id:target.id,tier:upd.tier}]);this.invalidateInterpretation(target.id);}
      }
      m.status='published';m.version=m.version+1;m.updatedAt=at;const upd=updateMemoryRowJson(this.store.db,id,m,m.createdAt);if(upd.changes>0)onMemoriesUpdated(this.store.db,[{id,tier:upd.tier}]);bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);if(own)this.store.db.exec('COMMIT');
      this.store.invalidation.onContentChanged({occurredAt:[m.eventTime?.start??m.validFrom??m.createdAt]});return m;
    }catch(error){if(own){if(this.store.db.isTransaction){this.store.db.exec('ROLLBACK');}}throw error;}
  }
  /** An explicit owner correction is original user evidence, never an automatic model overwrite. */
  async correct(id:string,raw:unknown,stage?: (records:Memory[],assert:()=>void)=>Promise<void>,identity?:{noteId:string;memoryId:string;at:string},committed?:()=>void){
    const input=z.object({contextPriority:z.literal('standing').nullable().optional(),version:z.number().int().positive(),title:z.string().trim().min(1),statement:z.string().trim().min(1),uncertainty:z.string().default(''),validFrom:z.string().datetime({offset:true}).optional(),validUntil:z.string().datetime({offset:true}).optional()}).strict().parse(raw);
    const original=this.get(id);if(input.contextPriority==='standing'&&original.admission.layer!=='memory')throw new StoreError('Standing context requires selected memory',400);if(original.version!==input.version||original.supersededBy)throw new StoreError('Memory changed; refresh before correcting',409);
    if(input.validUntil&&Date.parse(input.validFrom??new Date().toISOString())>=Date.parse(input.validUntil))throw new StoreError('Correction validity dates are reversed',400);
    const noteId=identity?.noteId??randomUUID(),memoryId=identity?.memoryId??randomUUID(),now=identity?.at??new Date().toISOString();
    const text=input.statement;const capture=noteCapture({client:'web',id:noteId,deviceId:'mote-owner-review',deviceName:'Mote owner review',platform:'import',capturedAt:now,text,metadata:{version:1,observedAt:now,collector:{method:'manual'},memoryCorrection:{memoryId:id,domain:original.domain,scopeRefs:original.scopeRefs??[],...(original.coding?{coding:{...original.coding,validation:'user_confirmed'}}:{})}}});
    let saved:Memory|undefined;
    const apply=(persist=true)=>{
      const current=this.get(id);if(current.version!==input.version||current.supersededBy)throw new StoreError('Memory changed while saving correction',409);
      const evidence=this.readEvidence([noteId])[0];if(!evidence)throw new StoreError('Correction evidence unavailable',409);
      saved={id:memoryId,version:1,contextPriority:input.contextPriority===undefined?original.contextPriority:input.contextPriority??undefined,domain:original.domain,scopeRefs:original.scopeRefs,coding:original.coding?{...original.coding,validation:'user_confirmed'}:undefined,tier:original.tier,kind:original.kind,eventTime:original.eventTime,title:input.title,statement:input.statement+' ['+noteId+']',uncertainty:input.uncertainty,validFrom:input.validFrom??now,validUntil:input.validUntil,evidenceIds:[noteId],evidence:[reference(evidence,{offset:0,length:text.length,quote:text})],createdAt:now,status:'published',model:'owner',runId:'owner-correction:'+noteId,skillVersion:'owner-correction@1',admission:{layer:original.admission.layer,reason:'Explicit owner correction',scope:original.admission.scope,attribution:'user'},fingerprint:sha256(JSON.stringify([id,current.fingerprint,input,noteId])),relations:[{kind:'supersedes',memoryId:id,fingerprint:current.fingerprint,version:current.version}],correction:{memoryId:id,fingerprint:current.fingerprint,noteId}};
      current.supersededBy=memoryId;current.supersededAt=saved.validFrom;current.version=current.version+1;current.updatedAt=now;
      if(persist){
        insertMemoryRow(this.store.db,memoryId,now,saved);
        recordMemoryLifecycleEvent(this.store.db,memoryId,saved.tier,now);
        insertEvidenceLink(this.store.db,EVIDENCE_LINK_OWNER.memory,memoryId,EVIDENCE_LINK_TARGET.item,noteId,EVIDENCE_LINK_ROLE.evidence,'{}',now,{ignore:true});
        const upd=updateMemoryRowJson(this.store.db,id,current,current.createdAt);
        if(upd.changes>0)onMemoriesUpdated(this.store.db,[{id,tier:upd.tier}]);
        bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
        this.invalidateInterpretation(id);
        committed?.();
      }return [saved!,current];
    };
    if(!stage)await this.store.ingest(capture,()=>{apply();});
    else{
      await this.store.ingest(capture);const records=apply(false),assert=()=>{const current=this.get(id);if(current.version!==input.version||current.supersededBy||!this.isCurrentEvidence(noteId))throw new StoreError('Correction evidence or selected Memory changed',409);};
      await stage(records,assert);const db=this.store.db;db.exec('BEGIN IMMEDIATE');try{assert();apply();db.exec('COMMIT');}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
    }return saved!;
  }
  delete(id:string){
    const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const row=db.prepare('SELECT json FROM memories WHERE id=?').get(id);if(!row){if(own)db.exec('COMMIT');return {deleted:0};}
      this.deletions.remember(JSON.parse(String(row.json)) as Memory);
      this.invalidateInterpretation(id,true);
      // Existing consolidations depend on the deleted interpretation. Retain
      // their history, but do not keep serving that claim through a child card.
      const deleted=this.deletions.revoke(id);
      if(own)db.exec('COMMIT');return {deleted};
    }catch(error){if(own){if(db.isTransaction){db.exec('ROLLBACK');}}throw error;}
  }
}

export function openMemoryRecords(store:Store,readEvidence?:ConstructorParameters<typeof MemoryStore>[1],
 currentEvidence?:ConstructorParameters<typeof MemoryStore>[2],currentEvidenceBatch?:ConstructorParameters<typeof MemoryStore>[3]){
  if(!isQueryOnly(store.db))memoryStorageSchema(store.db);
  return new MemoryStore(store,readEvidence,currentEvidence,currentEvidenceBatch);
}

/** Durable Memory dependencies use canonical Material anchors. Display
 * projections can attach context, but do not replace an anchor's identity. */
export function openEvidenceMemoryRecords(store:Store,materials?:MaterialStore,files?:FileStore){
  const currentCapture=(id:string)=>files?.readableFile(id)===id||store.isCurrentEvidence(id);
  return openMemoryRecords(store,(ids,{metadataOnly=false,collect}={})=>{
    const read=()=>{
      const captures=metadataOnly?store.evidenceMetadata(ids):store.evidence(ids);
      const formal=materials?.evidence(ids,false,metadataOnly)??[],chunks=files?.evidence(ids,metadataOnly)??[];
      collect?.({materials:formal,files:chunks});
      const records=[...captures,...formal,...chunks];
      if(metadataOnly)return records;
      const contexts=materials?.contextsForEvidence(records);
      return records.map((record,index)=>({...record,...(contexts?{attributionContext:contexts[index]}:{})}));
    };
    return materials?materials.withReadMetadata(read):read();
  },id=>Boolean(materials?.isCurrentEvidence(id)||files?.isCurrentEvidence(id)||currentCapture(id)),ids=>{
    const selected=[...new Set(ids)],current=materials?.currentEvidenceIds(selected)??new Set<string>();
    const remaining=selected.filter(id=>!current.has(id)),chunks=files?.currentEvidenceIds(remaining);
    for(const id of remaining)if(chunks?.has(id)||currentCapture(id))current.add(id);
    return current;
  });
}
