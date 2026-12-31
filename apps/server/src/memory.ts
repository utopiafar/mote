import {overstatesAttribution,personalProofIssue} from './memory-attribution-proof.js';
import {asyncEvery,asyncFilter,asyncFlatMap,asyncMap,asyncSome} from './async-collections.js';
import {memoryRangeEvaluationCoverageSchema,assertMemoryWorkAnswerSize} from './memory-work-contract.js';
import type {MemoryWorkContract} from './memory-strategy-contract.js';
import {openMemoryDeletions,type MemoryDeletions} from './plugins/memory-deletions.js';
import {PERSONAL_CONTEXT_POLICY} from './memory-policy.js';
import {codingProjectIdentity} from './coding-project.js';
import {randomUUID} from 'node:crypto';
import {PgParams,lockEvidence,substringPattern} from './pg-evidence.js';
import {z} from 'zod';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,bumpProjectionRevision,changedMemoryRows} from './projection-revisions.js';
import {validateInlineCitations,SOURCE_TIME_INSTRUCTIONS,skillCatalog,type QueryInput} from '@mote/agent';
import {MAX_MEMORY_EVIDENCE_REFERENCES,attributionContextSchema,fileEvidenceSchema,sourceContentTime,noteCapture,ProviderFailure,type CaptureRecord,type QueryResult} from '@mote/shared';
import {hasMeaningfulAttribution} from '@mote/shared/fingerprints';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {prepareMaterialEvidenceUriLookup,type MaterialStore} from './materials.js';
import type {FileStore} from './files.js';
import {insertMemoryRow,updateMemoryRowJson} from './memory-storage-schema.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,addEvidenceLinks,insertEvidenceLink} from './evidence-links.js';
import {invalidateMemoryDescendants,retireMemoryProducts} from './memory-evidence-revocation.js';
import {CODING_MEMORY_CONTRACT,codingMemorySchema,memoryEvidenceIdsSchema,memorySchema,memoryAdmissionSchema,memoryRelationSchema,memoryReviewReceiptSchema,type Memory,type MemoryEvidence,type EvidenceRange,type MemoryReviewReceipt} from './memory-schema.js';
import {memoryImageReadReceipts,memoryImageSelectorSchema} from './memory-image-proof.js';
import {memoryImageInterpretation,memoryImageLocator} from './memory-image-grants.js';
export type {Memory,MemoryEvidence,EvidenceRange} from './memory-schema.js';

const optionalNullish=<T extends z.ZodTypeAny>(schema:T)=>z.preprocess(value=>value===null?undefined:value,schema.optional());
const spanObject=z.object({id:z.string().uuid(),offset:optionalNullish(z.number().int().min(0).safe()),length:optionalNullish(z.number().int().min(1).max(12000)),quote:optionalNullish(z.string().min(1)),image:optionalNullish(memoryImageSelectorSchema)});
const spanSchema=withAuthorityKeyGuard(spanObject).superRefine((value,context)=>{
  if(value.image?value.quote!==undefined||value.offset!==undefined||value.length!==undefined:!value.quote)context.addIssue({code:'custom',message:'Evidence requires either an exact text quote or a delivered image view'});
});
const nullToEmptyString=<T extends z.ZodTypeAny>(schema:T)=>z.preprocess(value=>value===null?'':value,schema);
const claimObject=z.object({domain:optionalNullish(z.enum(['personal','coding'])),relations:optionalNullish(z.array(memoryRelationSchema).max(20)),admission:optionalNullish(withAuthorityKeyGuard(memoryAdmissionSchema)),contextPriority:optionalNullish(z.literal('standing')),relatedMemoryIds:optionalNullish(z.array(z.string().uuid()).max(50)),coding:optionalNullish(withAuthorityKeyGuard(codingMemorySchema)),kind:optionalNullish(z.enum(['episodic','semantic','procedural'])),eventTime:tolerantModelEventTimeSchema(),validFrom:tolerantModelDatetimeSchema(),validUntil:tolerantModelDatetimeSchema(),title:z.string().trim().min(1),statement:z.string().trim().min(1),uncertainty:nullToEmptyString(z.string().default('')),evidenceIds:optionalNullish(memoryEvidenceIdsSchema),evidence:optionalNullish(z.array(spanSchema).min(1).max(MAX_MEMORY_EVIDENCE_REFERENCES))});
export const claimSchema=withAuthorityKeyGuard(claimObject,['applicability']);
const claimProof=claimObject.pick({evidence:true,evidenceIds:true});
export {type MemoryOutputValidationCode,type MemoryValidationDetails} from './memory-validation.js';
import {candidateSchemaRules,locateMemoryQuote,memoryValidationInstruction,memoryIssueLocations,memoryFieldRepair,memoryRepairScope,normalizeModelDatetime,normalizeModelEventTime,tolerantModelDatetimeSchema,tolerantModelEventTimeSchema,validationLocation,validationProblem,withAuthorityKeyGuard,type MemoryOutputValidationCode,type MemoryQuoteIssue,type MemorySchemaIssue,type MemoryValidationDetails} from './memory-validation.js';
/** Feedback contains only host-owned instructions and numeric locations, never model text. */
export class MemoryOutputValidationError extends StoreError {
  constructor(public code:MemoryOutputValidationCode,message:string,public details:MemoryValidationDetails={},options?:ErrorOptions){super(message,502,options);this.name='MemoryOutputValidationError';}
  get repairInstruction(){return memoryValidationInstruction(this.code,this.details);}
  get feedback(){return this.repairInstruction;}
  get memoryRepair(){return memoryRepairScope(this.code,this.details);}
  // Full edit locations stay local to the validator. Neither diagnostics
  // nor model feedback should grow with the number of rejected siblings.
  #overflow:{path:string;problem:string}[]=[];
  withRepairLocations(locations:{path:string;problem:string}[]){this.#overflow=locations;return this;}
  get fieldRepair(){return memoryFieldRepair(this.code,this.details,this.#overflow);}
}

/** If the runtime cannot fit its in-session correction, preserve the host
 * feedback for Memory's existing fresh attempt and retain the capacity cause. */
export async function queryWithMemoryValidationFeedback<T extends QueryInput>(input:T,query:(input:T)=>Promise<QueryResult>):Promise<QueryResult> {
  const validate=input.validateOutput;
  if(!validate)return await query(input);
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
type EvidenceReadOptions={metadataOnly?:boolean;historical?:boolean;collect?:(parts:EvidenceParts)=>void};
export function memoryEvidenceFingerprint(record:MemoryRecord):string {
  // A processing container can change while the exact versioned chunk remains identical.
  // Dynamic read-time ambient context lives outside AttributionContext and never enters fingerprints.
  const file=record.fileEvidence&&typeof record.fileEvidence==='object'?Object.fromEntries(Object.entries(record.fileEvidence).filter(([key])=>key!=='artifactId')):record.fileEvidence;
  // JSONB key order differs from the recorded proof. Hash the same attribution schema on both paths.
  return sha256(JSON.stringify([record.id,record.ocrText,record.capturedAt,record.provenance??null,record.metadata??null,...(file?[file]:[]),...(record.attributionContext&&hasMeaningfulAttribution(record.attributionContext)?[attributionContextSchema.parse(record.attributionContext)]:[])]));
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
const memoryScopeAtSql=`(CASE e.value->>'timeBasis' WHEN 'occurred'
  THEN coalesce(e.value->>'occurredAt',e.value->>'recordedAt',e.value->>'inferredAt',e.value->>'capturedAt')
  ELSE coalesce(e.value->>'recordedAt',e.value->>'inferredAt',e.value->>'capturedAt') END)::timestamptz`;
const memoryOverviewProjectionSql=`jsonb_build_object('id',id,'revision',fingerprint,'eventTimeBasis',event_time_basis,
  'evidenceCount',jsonb_array_length(json->'evidenceIds'),
  'title',json->'title',
  'admission',json->'admission',
  'reviewRunId',json->'reviewRunId',
  'domain',json->'domain',
  'coding',json->'coding',
  'scopeRefs',json->'scopeRefs',
  'tier',json->'tier',
  'kind',json->'kind',
  'status',json->'status',
  'version',json->'version',
  'relations',json->'relations',
  'supersededBy',json->'supersededBy',
  'supersededAt',json->'supersededAt',
  'eventTime',json->'eventTime',
  'validFrom',json->'validFrom',
  'validUntil',json->'validUntil',
  'correction',json->'correction') ||
  CASE WHEN json#>>'{admission,attribution}'='inferred' AND json#>>'{admission,layer}'='observation'
    THEN jsonb_build_object('uncertainty',json->'uncertainty') ELSE '{}'::jsonb END`;
type OverviewRow={id:string;created_at:Date;sort_at:number;json:Pick<Memory,'id'|'title'|'admission'|'domain'|'status'|'version'|'tier'|'kind'|'coding'|'scopeRefs'|'supersededBy'>&{revision:string;evidenceCount:number};context_priority:Memory['contextPriority']};
function memorySearchConditions(query:string|undefined,p:PgParams){
  return query?.trim()?query.trim().split(/\s+/u).slice(0,12).map(term=>'search_text ILIKE '+p.bind(substringPattern(term))):[];
}
const memoryCursorSchema=z.object({sortAt:z.number().int(),at:z.string().datetime({offset:true}),id:z.string().uuid()}).strict();
function encodeMemoryCursor(row:Pick<OverviewRow,'id'|'created_at'|'sort_at'>,order:'created'|'event'='event'){
  return Buffer.from(JSON.stringify({...(order==='created'?{}:{sortAt:row.sort_at}),at:row.created_at.toISOString(),id:row.id})).toString('base64url');
}

export type MemoryExtractOptions={
  /** Host selection over the complete, unchanged reviewed answer. */
  unassessedRanges?:readonly EvidenceRange[];
  replayMemoryIds?:string[];workContract?:MemoryWorkContract;timeZone?:string;at?:string;integration?:Memory['integration'];strategy?:Memory['strategy'];reviewRunId?:string;reviewReceipt?:MemoryReviewReceipt;validateOnly?:boolean;profile?:'personal'|'coding';tier?:Memory['tier'];relatedMemoryIds?:string[];skillVersion?:string;evidenceRanges?:EvidenceRange[];expectedFingerprints?:Record<string,string>;onSaved?:(items:Memory[],candidateIndexes:number[])=>void|Promise<void>};
export interface MemoryPageOptions {
  includeHistory?:boolean;asOf?:string;sourceId?:string;sourceIds?:readonly string[];evidenceIds?:readonly string[];
  projectKey?:string;repositoryKey?:string;provider?:string;sessionId?:string;
  id?:string;query?:string;contextPriority?:'standing';excludeCodingScoped?:boolean;excludeStanding?:boolean;
  tier?:Memory['tier'];kind?:Memory['kind'];status?:Memory['status'];layer?:'observation'|'memory'|'all';
  order?:'created'|'event';cursor?:string;offset?:number;excludeWithdrawn?:boolean;includeTotal?:boolean;
  level?:'overview'|'detail';limit?:number;includeStale?:boolean;deviceId?:string;after?:string;before?:string;eventAfter?:string;eventBefore?:string;
}
type CorrectionStage=(records:Memory[],assert:()=>Promise<void>)=>Promise<void>;
type CorrectionOptions={stage?:CorrectionStage;assertCurrent?:()=>Promise<void>};
export class MemoryStore {
  readonly deletions:MemoryDeletions;
  private findMaterialEvidenceUris?:ReturnType<typeof prepareMaterialEvidenceUriLookup>;
  constructor(public store:Store,public readEvidence:(ids:string[],options?:EvidenceReadOptions)=>Promise<MemoryRecord[]>=async (ids,options)=>options?.historical?store.historicalEvidence(ids,options.metadataOnly):store.evidence(ids),
    private currentEvidence:(id:string)=>Promise<boolean>=async id=>await store.isCurrentEvidence(id),
    private currentEvidenceBatch?:(ids:readonly string[])=>Promise<ReadonlySet<string>>){
    this.deletions=openMemoryDeletions(store,{records:{read:async ids=>await this.readEvidence([...ids])}});
  }
  /** Native card inventory, including stale cards retained in the owner archive. */
  async count(){return Number((await this.store.db.get('SELECT COUNT(*) AS n FROM memories'))!.n);}
  async isCurrentEvidence(id:string):Promise<boolean> {
    const record=(await this.readEvidence([id]))[0];
    return Boolean(record&&await this.recordIsCurrent(record,undefined,await this.materialEvidenceUris([record])));
  }
  /** Read canonical originals once for this synchronous guard. Callers provide
   * only IDs; they cannot substitute their own records for current authority. */
  async readCurrentEvidence(ids:readonly string[]):Promise<MemoryRecord[]> {
    return this.currentRecords(ids,false);
  }
  /** Use the canonical identity and file proof without loading display context. */
  async currentEvidenceIds(ids:readonly string[]):Promise<Set<string>> {
    return new Set((await this.currentRecords(ids,true)).map(record=>record.id));
  }
  private async currentRecords(ids:readonly string[],metadataOnly:boolean){
    if(!ids.length)return [];
    const seen=new Set<string>(),records=await this.readEvidence([...new Set(ids)],{metadataOnly});
    const current=await this.currentEvidenceBatch?.(records.map(record=>record.id)),materialUris=await this.materialEvidenceUris(records);
    return await asyncFilter(records,async record=>{
      if(seen.has(record.id))return false;seen.add(record.id);
      return await this.recordIsCurrent(record,current,materialUris);
    });
  }
  /** Preserve the resolver's missing-ID behavior, but reject any returned
   * original that is no longer current. Validate the same canonical read. */
  async readEvidenceIfCurrent(ids:readonly string[]):Promise<MemoryRecord[]|undefined> {
    const records=await this.readEvidence([...ids]);
    const current=await this.currentEvidenceBatch?.(records.map(record=>record.id)),materialUris=await this.materialEvidenceUris(records);
    return await asyncEvery(records,async record=>await this.recordIsCurrent(record,current,materialUris))?records:undefined;
  }
  /** Resolve independent proofs in one synchronous read. Only the cited anchors
   * need bodies and attribution. Ancestors carry revocation, never a body grant. */
  async lineageEvidence(anchorIds:readonly string[],dependencyIds:readonly string[]){
    const wanted=new Set(anchorIds);
    const parts:EvidenceParts={materials:[],files:[]};
    const collect=(rows:EvidenceParts)=>{
      for(const record of rows.materials)parts.materials.push(record);
      for(const record of rows.files)parts.files.push(record);
    };
    const anchors=await this.readEvidence([...wanted],{collect});
    const others=[...new Set(dependencyIds)].filter(id=>!wanted.has(id));
    const records=others.length?[...anchors,...await this.readEvidence(others,{metadataOnly:true,collect})]:anchors;
    const live=await this.currentEvidenceBatch?.(records.map(record=>record.id)),uris=await this.materialEvidenceUris(records);
    const current=new Map<string,boolean>(),byId=new Map<string,MemoryRecord>(),ambiguous=new Set<string>();
    for(const record of records){
      // isCurrentEvidence uses the first record. On overlapping identities
      // keep readEvidenceIfCurrent's stricter all-representations check.
      if(current.has(record.id)){ambiguous.add(record.id);continue;}
      const ok=await this.recordIsCurrent(record,live,uris);
      current.set(record.id,ok);
      if(ok&&wanted.has(record.id))byId.set(record.id,record);
    }
    for(const id of others)if(!current.has(id))current.set(id,false);
    const formal=anchors.filter(record=>formalMaterialUri(record)!==undefined);
    const ancestors=await this.evidenceParents(formal.map(record=>record.id),anchors);
    return {byId,ambiguous,current,ancestors,parts};
  }
  private async materialEvidenceUris(records:readonly MemoryRecord[]):Promise<ReadonlyMap<string,string>> {
    const ids=records.filter(record=>formalMaterialUri(record)!==undefined).map(record=>record.id);
    if(!ids.length)return new Map();
    return await (this.findMaterialEvidenceUris??=prepareMaterialEvidenceUriLookup(this.store.db))(ids);
  }
  private async recordIsCurrent(record:MemoryRecord,current:ReadonlySet<string>|undefined,materialUris:ReadonlyMap<string,string>):Promise<boolean> {
    const id=record.id;
    if(!(current?current.has(id):await this.currentEvidence(id)))return false;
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
  async dependencyIds(id:string):Promise<string[]>{return (await this.dependenciesByEvidence([id])).get(id)!;}
  async dependenciesByEvidence(ids:readonly string[]):Promise<Map<string,string[]>> {
    const selected=[...new Set(ids)];
    return selected.length?await this.evidenceParents(selected,await this.readEvidence(selected,{metadataOnly:true})):new Map();
  }
  private async evidenceParents(selected:string[],records:MemoryRecord[]){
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
    const rows=await this.store.db.all<{anchor_id:string;evidence_id:string}>(`SELECT owner_id AS anchor_id,target_id AS evidence_id FROM evidence_links
      WHERE owner_type='material_anchor' AND target_type='item' AND role='evidence' AND owner_id=ANY($1) ORDER BY owner_id,target_id`,[selected]);
    for(const row of rows)parents.get(row.anchor_id)?.add(row.evidence_id);
    return new Map([...parents].map(([id,values])=>[id,[...values]]));
  }
  /** Match only an inference that this answer was actually shown. Never
   * supply the card text to the model as part of validation feedback. */
  async answerNeedsQualification(ids:readonly string[],answer:string,question:string){
    if(!ids.length)return false;
    const cards=await this.store.db.all<Pick<Memory,'statement'|'admission'|'evidence'>>(`SELECT
      json->>'statement' statement,json->'admission' admission,json->'evidence' evidence
      FROM memories WHERE id=ANY($1) AND json#>>'{admission,layer}'='observation'
      AND json#>>'{admission,attribution}'='inferred'`,[ids]);
    return cards.some(card=>overstatesAttribution(card,answer,question));
  }
  async cursorFor(id:string,order:'created'|'event'='event'){
    const row=await this.store.db.get<Pick<OverviewRow,'id'|'created_at'|'sort_at'>>('SELECT id,created_at,sort_at FROM memories WHERE id=$1',[id]);
    return row?encodeMemoryCursor(row,order):null;
  }
  async changesOutsideSearch(from:string,to:string,query?:string,deviceId?:string){
    const ids=changedMemoryRows(this.store.db,from,to);
    if(!ids)return false;
    // Only these catalog predicates are stable across the recorded writes.
    // A stale or superseded row could still have matched before the change.
    const {conditions,p}=this.buildPageQuery({query,deviceId,includeStale:true,includeHistory:true});
    if(!conditions.length)return false;
    const row=await this.store.db.get<{n:number}>(`SELECT count(*) AS n FROM memories
      WHERE id=ANY(${p.bind(ids)}::text[]) AND NOT (${conditions.join(' AND ')})`,p.values);
    return row?.n===ids.length;
  }
  private buildPageQuery(args:MemoryPageOptions){
    const p=new PgParams(),conditions:string[]=[];
    if(!args.includeStale)conditions.push("status<>'stale'");
    const links="d.owner_type='memory' AND d.target_type IN ('item','capture') AND d.role='evidence' AND d.owner_id=memories.id";
    if(args.excludeWithdrawn)conditions.push(`NOT EXISTS(SELECT 1 FROM evidence_links d JOIN memory_provider_evidence_revocations r ON r.id=d.target_id
      WHERE ${links} AND r.json#>>ARRAY['releasedOriginal','memoryFingerprints',memories.id]=memories.fingerprint)`);
    if(!args.includeHistory){
      const at=p.bind(args.asOf??new Date().toISOString());
      conditions.push(`(superseded_by IS NULL OR superseded_at>${at}) AND (valid_from IS NULL OR valid_from<=${at}) AND (valid_until IS NULL OR valid_until>${at})`);
    }
    for(const key of ['tier','kind','status','id'] as const)if(args[key])conditions.push(key+'='+p.bind(args[key]));
    if(args.layer&&args.layer!=='all')conditions.push("json#>>'{admission,layer}'="+p.bind(args.layer));
    if(args.contextPriority)conditions.push("json->>'contextPriority'="+p.bind(args.contextPriority));
    if(args.excludeCodingScoped)conditions.push("domain<>'coding' AND CASE WHEN jsonb_typeof(json->'scopeRefs')='array' THEN jsonb_array_length(json->'scopeRefs')=0 ELSE true END");
    if(args.excludeStanding)conditions.push("json->>'contextPriority' IS DISTINCT FROM 'standing'");
    if(args.evidenceIds!==undefined||args.sourceId||args.sourceIds!==undefined){
      conditions.push(`EXISTS(SELECT 1 FROM evidence_links d WHERE ${links})`);
      if(args.evidenceIds!==undefined)conditions.push(`NOT EXISTS(SELECT 1 FROM evidence_links d WHERE ${links} AND d.target_id<>ALL(${p.bind(args.evidenceIds)}))`);
      const source="coalesce(c.provenance_source_id,parent.provenance_source_id,h.content_text,released.json#>>'{releasedOriginal,record,provenance,sourceId}','')";
      for(const sources of [args.sourceIds,args.sourceId?[args.sourceId]:undefined])if(sources){
        conditions.push(`NOT EXISTS(SELECT 1 FROM evidence_links d
          LEFT JOIN items c ON c.id=d.target_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
          LEFT JOIN item_chunks chunk ON chunk.id=d.target_id
          LEFT JOIN items parent ON parent.id=chunk.item_id AND parent.fingerprint IS NOT NULL AND parent.deleted_at IS NULL
          LEFT JOIN material_state e ON e.id='me:'||d.target_id AND e.kind='material_evidence'
          LEFT JOIN material_state h ON h.id='mh:'||e.item_id AND h.kind='material_head'
          LEFT JOIN memory_provider_evidence_revocations released ON released.id=d.target_id
          WHERE ${links} AND ${source}<>ALL(${p.bind(sources)}::text[]))`);
      }
    }
    conditions.push(...memorySearchConditions(args.query,p));
    if(args.deviceId||args.after||args.before){
      const mismatch:string[]=[];
      if(args.deviceId)mismatch.push("coalesce(e.value->>'deviceId','')<>"+p.bind(args.deviceId));
      if(args.after)mismatch.push(memoryScopeAtSql+'<'+p.bind(args.after));
      if(args.before)mismatch.push(memoryScopeAtSql+'>='+p.bind(args.before));
      conditions.push(`jsonb_array_length(json->'evidence')>0 AND NOT EXISTS(SELECT 1 FROM jsonb_array_elements(json->'evidence') e WHERE ${mismatch.join(' OR ')})`);
    }
    if(args.eventAfter)conditions.push('coalesce(event_end,event_start)>='+p.bind(args.eventAfter));
    if(args.eventBefore)conditions.push('event_start<'+p.bind(args.eventBefore));
    const codingFilters=(['projectKey','repositoryKey','provider','sessionId'] as const).filter(key=>args[key]);
    if(codingFilters.length){
      conditions.push("jsonb_array_length(json->'scopeRefs')>0");
      conditions.push(`NOT EXISTS(SELECT 1 FROM jsonb_array_elements(json->'scopeRefs') scope WHERE ${codingFilters.map(key=>`coalesce(scope.value->>'${key}','')<>${p.bind(args[key])}`).join(' OR ')})`);
    }
    const byCreated=args.order==='created',pageConditions=[...conditions],values=[...p.values];
    if(args.cursor){
      try{
        const raw=JSON.parse(Buffer.from(args.cursor,'base64url').toString());
        if(byCreated){
          const position=memoryCursorSchema.omit({sortAt:true}).parse(raw);
          pageConditions.push(`(created_at,id)<(${p.bind(position.at)},${p.bind(position.id)})`);
        }else{
          const position=memoryCursorSchema.parse(raw);
          pageConditions.push(`(sort_at,created_at,id)<(${p.bind(position.sortAt)},${p.bind(position.at)},${p.bind(position.id)})`);
        }
      }catch{throw new StoreError('Invalid memory cursor');}
    }
    const order=byCreated?'created_at DESC,id DESC':'sort_at DESC,created_at DESC,id DESC';
    const where=(terms:string[])=>terms.length?' WHERE '+terms.join(' AND '):'';
    return {conditions,where:where(conditions),values,pageWhere:where(pageConditions),p,byCreated,order};
  }
  private projectOverviewRow(row:OverviewRow){
    return {...row.json,createdAt:row.created_at.toISOString(),eventAt:new Date(row.sort_at).toISOString(),
      ...(row.context_priority?{contextPriority:row.context_priority}:{}),
      disclosure:{detail:'/api/memories/'+row.id,evidence:'/api/memories/'+row.id+'/evidence',text:'/api/memories/'+row.id+'/text'}};
  }
  private async pageRows(args:MemoryPageOptions,limit:number,offset=0){
    const {pageWhere,p,order}=this.buildPageQuery(args);
    const projection=args.level==='detail'?'json':memoryOverviewProjectionSql;
    return await this.store.db.all<OverviewRow>(`SELECT id,created_at,${projection} AS json,sort_at,json->>'contextPriority' AS context_priority
      FROM memories ${pageWhere} ORDER BY ${order} LIMIT ${p.bind(limit)} OFFSET ${p.bind(offset)}`,p.values);
  }
  async *iterateOverview(args:MemoryPageOptions={},batchSize=200){
    let cursor=args.cursor;
    for(;;){
      const rows=await this.pageRows({...args,level:'overview',cursor},batchSize);
      if(!rows.length)return;
      const chunk=rows.map(row=>({item:this.projectOverviewRow(row),cursor:encodeMemoryCursor(row,args.order)}));
      yield chunk;
      if(rows.length<batchSize)return;
      cursor=chunk[chunk.length-1].cursor;
    }
  }
  async *iterateVisibilityMeta(args:MemoryPageOptions={},batchSize=500){
    const {where,values}=this.buildPageQuery({...args,cursor:undefined});
    let after='';
    for(;;){
      const rows=await this.store.db.all<{id:string;evidence:string;evidenceIds:string|null;status:string;contextPriority:string|null;domain:string;codingKind:string|null}>(`
        SELECT id,json->>'evidence' evidence,json->>'evidenceIds' "evidenceIds",status,
          json->>'contextPriority' "contextPriority",domain,json#>>'{coding,kind}' "codingKind" FROM memories
        ${where} ${where?'AND':'WHERE'} id>$${values.length+1} ORDER BY id LIMIT $${values.length+2}`,[...values,after,batchSize]);
      if(!rows.length)return;
      yield rows;
      if(rows.length<batchSize)return;
      after=rows[rows.length-1].id;
    }
  }
  async nextTimedVisibilityBoundary(nowIso:string,scope?:MemoryPageOptions){
    // The global boundary covers all statuses. Keep one indexed minimum per timestamp.
    if(scope===undefined){
      const row=await this.store.db.get<{at:Date|null}>(`SELECT least(
        (SELECT min(valid_from) FROM memories WHERE valid_from>$1),
        (SELECT min(valid_until) FROM memories WHERE valid_until>$1),
        (SELECT min(superseded_at) FROM memories WHERE superseded_by IS NOT NULL AND superseded_at>$1)
      ) AS at`,[nowIso]);
      return row?.at?.getTime()??Infinity;
    }
    // Use the same catalog membership, including every evidence link. A
    // future start is absent from a current page but can change its order.
    const {pageWhere,p}=this.buildPageQuery({...scope,status:'published',includeHistory:true});
    const now=p.bind(nowIso);
    const eligible=`${pageWhere} AND (valid_until IS NULL OR valid_until>${now})
      AND (superseded_by IS NULL OR superseded_at>${now})`;
    const row=await this.store.db.get<{at:Date|null}>(`SELECT least(
      (SELECT valid_from FROM memories ${eligible} AND valid_from>${now} ORDER BY valid_from LIMIT 1),
      (SELECT valid_until FROM memories ${eligible} AND valid_until>${now} ORDER BY valid_until LIMIT 1),
      (SELECT superseded_at FROM memories ${eligible} AND superseded_by IS NOT NULL AND superseded_at>${now} ORDER BY superseded_at LIMIT 1)
    ) AS at`,p.values);
    return row?.at?.getTime()??Infinity;
  }
  async page(args:MemoryPageOptions={}){
    if(args.cursor&&args.offset!==undefined)throw new StoreError('Cannot combine memory cursor and offset',400);
    const limit=Math.max(1,Math.min(args.limit??30,200)),offset=Math.max(0,Math.trunc(args.offset??0));
    const {where,values}=this.buildPageQuery(args);
    const total=args.includeTotal?(await this.store.db.get<{n:number}>('SELECT count(*) n FROM memories'+where,values))!.n:undefined;
    const rows=await this.pageRows(args,limit+1,offset);
    const items=rows.slice(0,limit).map(row=>args.level==='detail'?memorySchema.parse(row.json):this.projectOverviewRow(row));
    return {items,nextCursor:rows.length>limit?encodeMemoryCursor(rows[limit-1],args.order):null,...(total===undefined?{}:{total})};
  }
  async list(args:Parameters<MemoryStore['page']>[0]={}){return (await this.page(args)).items;}
  async text(id:string){const m=await this.get(id);return `# ${m.title}\n\n${m.statement}\n\n## Uncertainty\n\n${m.uncertainty}\n\n## Provenance\n\nStatus: ${m.status}\nTier: ${m.tier??'episode'}\nKind: ${m.kind??'episodic'}\nModel: ${m.model}\nSkill: ${m.skillVersion??'unknown'}\n\n${(m.evidence??[]).map(e=>`- ${e.id} (${e.occurredAt??e.recordedAt??e.capturedAt})${e.quote?'\n  '+e.quote.replaceAll('\n','\n  '):''}`).join('\n')}\n`;}
  async getMany(ids:readonly string[],filter?:MemoryPageOptions){
    const cards=new Map<string,Memory>();
    if(!ids.length)return cards;
    const {where,values}=this.buildPageQuery({...filter,cursor:undefined});
    const rows=await this.store.db.all<{id:string;json:unknown}>(`SELECT id,json FROM memories ${where} ${where?'AND':'WHERE'} id=ANY($${values.length+1})`,[...values,ids]);
    for(const row of rows){
      const card=memorySchema.parse(row.json);
      if(card.id===row.id)cards.set(card.id,card);
    }
    return cards;
  }
  async get(id:string):Promise<Memory>{
    const row=await this.store.db.get('SELECT json FROM memories WHERE id=$1',[id]);
    if(!row)throw new StoreError('Memory not found',404);
    return memorySchema.parse(row.json);
  }
  private async invalidateInterpretation(id:string,deleted=false){
    const db=this.store.db;
    const rows=[id,...await invalidateMemoryDescendants(db,id,deleted?'memory_deleted':'evidence_changed')];
    await this.store.invalidateConversationAnswers(rows,deleted);
    if(deleted)await db.run(`DELETE FROM insights WHERE
      EXISTS(SELECT 1 FROM jsonb_array_elements(json->'citations') c WHERE c.value->>'id'=ANY($1))
      OR json#>'{evidenceDependencies,ids}' ?| $1 OR json#>'{originalEvidenceDependencies,ids}' ?| $1`,[rows]);
  }
  async extract(result:QueryResult,model:string,options:MemoryExtractOptions={}) {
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
    const overflow:{path:string;problem:string}[]=[];
    let invalidStructure:MemoryOutputValidationError|undefined;
    if(!parsed.success){
      const codingIssue=parsed.error.issues.find(issue=>issue.path[2]==='coding'||issue.code==='unrecognized_keys'&&issue.keys.includes('applicability'));
      const issue=codingIssue??parsed.error.issues[0],candidateIndex=issue.path[0]==='memories'?issue.path[1]:undefined;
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
          else {omittedSchemaIssues++;overflow.push({path:fieldPath,problem});}
        }
      }
      invalidStructure=new MemoryOutputValidationError(codingIssue?'coding_contract':'schema','Model returned an invalid memory structure; no memories were saved',{
        fieldPath:validationLocation(issue.path),problem:validationProblem(issue),workContract:options.workContract,
        ...(typeof candidateIndex==='number'?{candidateIndex}:{}),...(maxItems===undefined?{}:{maxItems}),
        ...(schemaIssues.length>1?{schemaIssues,...(omittedSchemaIssues?{omittedSchemaIssues}:{})}:{}),
      });
    }
    const allowed=new Set(result.citations.map(c=>c.id)),now=options.at??new Date().toISOString(),items:Memory[]=[];
    // A failed envelope can never be committed. During validation, check
    // independently parseable siblings against the same originals, retaining
    // their original indexes for a single bounded correction request.
    const raw=(input as {memories?:unknown})?.memories;
    if(invalidStructure&&(!options.validateOnly||!Array.isArray(raw)||maxCandidates!==undefined&&raw.length>maxCandidates))throw invalidStructure;
    const rows=parsed.success?parsed.data.memories:(raw as unknown[]).map(row=>claimSchema.safeParse(row).data);
    if(parsed.success&&parsed.data.citationIds){const repeated=new Set(parsed.data.citationIds);if(repeated.size!==allowed.size||[...repeated].some(id=>!allowed.has(id)))throw new MemoryOutputValidationError('citations','Repeated memory citation envelope does not match verified evidence');}

    return await this.store.db.transaction(async tx=>{
      const evidenceIds=[...new Set([...Object.keys(options.expectedFingerprints??{}),...result.citations.map(c=>c.id)])];
      if(!options.validateOnly)await lockEvidence(tx,['memory:ledger',...evidenceIds]);
      const evidence=await this.readEvidence(evidenceIds),evidenceById=new Map(evidence.map(record=>[record.id,record])),current=new Map<string,boolean>();
      // Reuse this canonical read while checking the
      // whole set against the live resolver. Later validation/commit calls read afresh.
      const materialUris=await this.materialEvidenceUris(evidence),currentIds=await this.currentEvidenceBatch?.([...evidenceById.keys()]);
      for(const record of evidence)if(!current.has(record.id))current.set(record.id,await this.recordIsCurrent(record,currentIds,materialUris));
      let imageReads:ReturnType<typeof memoryImageReadReceipts>;
      try{imageReads=memoryImageReadReceipts(result);}catch{throw new MemoryOutputValidationError('image_evidence','Invalid host image read proof');}
      // Validate all batch inputs after model completion, including zero-candidate batches.
      for(const [id,expected] of Object.entries(options.expectedFingerprints??{})){
        const record=evidenceById.get(id);
        if(!record||!current.get(id)||memoryEvidenceFingerprint(record)!==expected)throw new StoreError('Memory evidence changed during extraction',409);
      }
      const quoteIssues:MemoryQuoteIssue[]=[];
      let omittedQuoteIssues=0;
      const quoteFailures:{first?:MemoryOutputValidationError}={};
      const checkTextSpan=(record:MemoryRecord|undefined,span:z.infer<typeof spanSchema>,candidateIndex:number,spanIndex:number)=>{
        const quote=span.quote!,length=span.length??quote.length;
        const details:MemoryValidationDetails={candidateIndex,spanIndex,evidenceId:span.id,declaredOffset:span.offset,declaredLength:span.length,quoteLength:quote.length,sourceLength:record?.ocrText.length};
        if(!record)throw new MemoryOutputValidationError('quote_evidence_undeclared','Memory quote references evidence not declared by this candidate',details);
        const ranges=options.evidenceRanges?.filter(range=>range.id===span.id)??[{offset:0,length:record.ocrText.length}];
        const match=locateMemoryQuote(record.ocrText,quote,span.offset,length,ranges);
        if('code' in match){
          if(match.authorizedMatches!==undefined)details.authorizedMatches=match.authorizedMatches;
          quoteFailures.first??=new MemoryOutputValidationError(match.code,match.message,details);
          if(quoteIssues.length<32)quoteIssues.push({candidateIndex,spanIndex,code:match.code});
          else {omittedQuoteIssues++;overflow.push({path:`memories[${candidateIndex}].evidence[${spanIndex}]`,problem:match.code});}
          return;
        }
        return reference(record,{offset:match.offset,length:match.length,quote:match.quote});
      };
      const claimSchemaIssues:MemorySchemaIssue[]=[];
      let omittedClaimSchemaIssues=0;
      let firstClaimSchemaProblem:keyof typeof candidateSchemaRules|undefined;
      const recordClaimSchema=(candidateIndex:number,field:string,problem:keyof typeof candidateSchemaRules)=>{
        firstClaimSchemaProblem??=problem;
        if(claimSchemaIssues.length<32)claimSchemaIssues.push({fieldPath:`memories[${candidateIndex}].${field}`,problem,candidateIndex});
        else {omittedClaimSchemaIssues++;overflow.push({path:`memories[${candidateIndex}].${field}`,problem});}
      };
      for(const [candidateIndex,m] of rows.entries()){
        if(!m)continue;
        if(!m.admission||!m.evidence){recordClaimSchema(candidateIndex,!m.admission?'admission':'evidence','missing_admission_or_evidence');continue;}
        if(m.contextPriority&&m.admission.layer!=='memory')recordClaimSchema(candidateIndex,'contextPriority','standing_observation');
        if(options.tier!=='consolidated'&&m.relatedMemoryIds?.length)recordClaimSchema(candidateIndex,'relatedMemoryIds','episode_lineage');
        if(m.validFrom&&m.validUntil&&Date.parse(m.validFrom)>=Date.parse(m.validUntil))recordClaimSchema(candidateIndex,'validUntil','reversed_validity');
        const derivedIds=[...new Set(m.evidence.map(span=>span.id))];
        const ids=m.evidenceIds?.length?[...new Set(m.evidenceIds)]:derivedIds;
        if(!ids.length)recordClaimSchema(candidateIndex,'evidenceIds','missing_admission_or_evidence');
        if(m.coding?.scope==='shared'&&!['principle','preference'].includes(m.coding.kind))recordClaimSchema(candidateIndex,'coding.scope','invalid_shared_kind');
      }
      let invalidClaim:MemoryOutputValidationError|undefined;
      if(claimSchemaIssues.length){
        const first=claimSchemaIssues[0];
        invalidClaim=new MemoryOutputValidationError('schema',candidateSchemaRules[firstClaimSchemaProblem!],{
          candidateIndex:first.candidateIndex,fieldPath:first.fieldPath,problem:first.problem,workContract:options.workContract,
          ...(claimSchemaIssues.length>1?{schemaIssues:claimSchemaIssues,...(omittedClaimSchemaIssues?{omittedSchemaIssues:omittedClaimSchemaIssues}:{})}:{}),
        });
      }
      const validateClaim=async (m:z.infer<typeof claimSchema>,candidateIndex:number)=>{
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
              const selector=span.image,locator=await memoryImageLocator(this.store,span.id);
              const image=imageReads.find(receipt=>receipt.id===span.id&&receipt.imageView.original.sha256===selector.originalSha256&&receipt.imageView.viewId===selector.viewId)?.imageView;
              if(!record||!locator||locator.sha256!==selector.originalSha256||!image)throw new MemoryOutputValidationError('image_evidence','Visual evidence requires this run\'s delivered current original image',{candidateIndex,spanIndex,evidenceId:span.id});
              evidence.push(reference(record,{image}));continue;
            }
            if(await memoryImageLocator(this.store,span.id)||await memoryImageInterpretation(this.store,span.id))throw new MemoryOutputValidationError('image_evidence','Image locators and model interpretations are navigation, not verbatim original text',{candidateIndex,spanIndex,evidenceId:span.id});
            const proof=checkTextSpan(record,span,candidateIndex,spanIndex);
            if(proof)evidence.push(proof);
          }
          const missingId=ids.find(id=>!spans.some(span=>span.id===id));
          if(missingId)throw new MemoryOutputValidationError('missing_quote','Every memory evidence ID needs a matching quote',{candidateIndex,evidenceId:missingId});
        }else for(const id of ids){const ranges=options.evidenceRanges?.filter(range=>range.id===id);if(ranges?.length)for(const range of ranges)evidence.push(reference(records.get(id)!,{offset:range.offset,length:range.length}));else evidence.push(reference(records.get(id)!));}
        if(domain==='personal'&&evidence.length===spans.length){
          const issue=await personalProofIssue(this,{...m,admission:m.admission,evidence},records,options.evidenceRanges);
          if(issue)throw new MemoryOutputValidationError('scope',issue,{candidateIndex,problem:'ambiguous_attribution'});
        }
        for(const relation of m.relations??[]){
          const target=await this.get(relation.memoryId);
          if(target.status==='stale'||target.supersededBy||target.fingerprint!==relation.fingerprint||target.version!==relation.version||await asyncSome(target.evidenceIds,async id=>!await this.isCurrentEvidence(id)))throw new StoreError('Related memory changed during extraction',409);
          if(!target.evidenceIds.some(id=>ids.includes(id)))throw new MemoryOutputValidationError('scope','A memory relationship requires retrieved original evidence from its target');
          if(target.domain!==domain)throw new MemoryOutputValidationError('scope','Memory relationship cannot cross domains');
          if(domain==='coding'&&target.coding?.scope!=='shared'&&m.coding?.scope==='shared')throw new MemoryOutputValidationError('scope','A project memory cannot be automatically replaced by global advice');
          if(domain==='coding'&&((target.coding?.scope==='session'&&m.coding?.scope!=='session')||target.scopeRefs?.some(old=>!scopeRefs.some(next=>next.projectKey===old.projectKey&&next.repositoryKey===old.repositoryKey))||scopeRefs.some(next=>!target.scopeRefs?.some(old=>next.projectKey===old.projectKey&&next.repositoryKey===old.repositoryKey&&(target.coding?.scope!=='session'||next.sessionId===old.sessionId&&next.provider===old.provider)))))throw new MemoryOutputValidationError('scope','Memory relationship cannot broaden project scope');
        }
        return {...m,admission:m.admission!,evidenceIds:ids,evidence,domain,...(scopeRefs.length?{scopeRefs}:{})};
      };
      const failures:MemoryOutputValidationError[]=[];
      let omitted=0;
      const claims:Awaited<ReturnType<typeof validateClaim>>[]=[];
      for(const [index,row] of rows.entries()){
        if(!row){
          // A bad title need not hide an independent quote failure in that
          // row. Inspect only well-formed proof with existing read authority.
          const fragment=claimProof.safeParse((raw as unknown[])[index]);
          if(fragment.success)for(const [i,span] of (fragment.data.evidence??[]).entries()){
            if(span.image||!allowed.has(span.id)||!current.get(span.id)||
              fragment.data.evidenceIds?.length&&!fragment.data.evidenceIds.includes(span.id)||
              options.evidenceRanges&&!options.evidenceRanges.some(r=>r.id===span.id))continue;
            if(!await memoryImageLocator(this.store,span.id)&&!await memoryImageInterpretation(this.store,span.id))
              checkTextSpan(evidenceById.get(span.id),span,index,i);
          }
          continue;
        }
        try{claims.push(await validateClaim(row,index));}
        catch(error){
          if(!(error instanceof MemoryOutputValidationError))throw error;
          if(error.code==='schema'&&claimSchemaIssues.some(i=>i.fieldPath===error.details.fieldPath))continue;
          if(failures.length<32)failures.push(error);
          else {omitted++;overflow.push(...memoryIssueLocations(error.code,error.details));}
        }
      }
      const firstQuoteFailure=quoteFailures.first;
      if(firstQuoteFailure){
        if(quoteIssues.length>1)firstQuoteFailure.details.quoteIssues=quoteIssues;
        if(omittedQuoteIssues)firstQuoteFailure.details.omittedQuoteIssues=omittedQuoteIssues;
      }
      const problems=[invalidStructure,invalidClaim,firstQuoteFailure,...failures].filter((v):v is MemoryOutputValidationError=>!!v);
      if(problems.length){
        const [primary,...rest]=problems;
        if(rest.length){
          const additional=rest.flatMap(e=>memoryIssueLocations(e.code,e.details));
          primary.details.additionalIssues=additional.slice(0,32);
          overflow.push(...additional.slice(32));
          omitted+=Math.max(0,additional.length-32)+rest.reduce((n,e)=>n+(e.details.omittedSchemaIssues??0)+(e.details.omittedQuoteIssues??0),0);
        }
        if(omitted)primary.details.omittedAdditionalIssues=omitted;
        throw primary.withRepairLocations(overflow);
      }
      // Preflight the same card we will write, including host-derived references
      // and scopes. Keep model text and private provenance out of diagnostics.
      const cards=claims.map((m,candidateIndex)=>{
        const fingerprint=sha256(JSON.stringify([...(options.integration?[options.integration]:[]),...(options.strategy?[options.strategy]:[]),options.tier??'episode',m.admission??null,...(m.contextPriority?[m.contextPriority]:[]),m.coding??null,...(m.eventTime?[m.eventTime]:[]),...(m.relations?.length||m.validFrom||m.validUntil?[m.relations??null,m.validFrom??null,m.validUntil??null]:[]),m.statement,[...m.evidenceIds].sort(),m.evidence.map(e=>[e.id,e.contentHash,e.offset,e.length,...(e.image?[e.image]:[])])]));
        const value:Memory={...m,integration:options.integration,strategy:options.strategy,version:1,id:randomUUID(),tier:options.tier??'episode',kind:m.kind??'episodic',relatedMemoryIds:m.relatedMemoryIds,reviewRunId:options.reviewRunId,reviewReceipt:options.reviewReceipt,createdAt:now,status:'proposed',model:options.reviewReceipt?.model??result.usage?.model??model,runId:result.runId,skillVersion:options.skillVersion??MEMORY_SKILL_VERSION,fingerprint};
        const checked=memorySchema.safeParse(value);
        if(!checked.success){
          const issue=checked.error.issues[0];
          throw new MemoryOutputValidationError('schema','Memory does not satisfy the persisted card schema',{
            candidateIndex,workContract:options.workContract,fieldPath:validationLocation(['memories',candidateIndex,...issue.path]),
            problem:validationProblem(issue),...(issue.code==='too_big'&&issue.type==='array'&&typeof issue.maximum==='number'?{maxItems:issue.maximum}:{}),
          });
        }
        return checked.data;
      });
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
      if(!options.validateOnly&&await this.deletions.snapshot()!==(receipt?.deletionSnapshot??await this.deletions.snapshot()) )throw new StoreError('Memory deletion policy changed before commit',409);
      if(!options.validateOnly&&await this.store.db.get('SELECT 1 FROM memory_deletions LIMIT 1')&&!receipt?.deletionSnapshot)throw new StoreError('Memory requires current deletion review before commit',409);
      const linked=options.replayMemoryIds?.length?[...(await this.getMany(options.replayMemoryIds,{includeHistory:true,status:'published'})).values()]:[];
      const proofKey=(spans:MemoryEvidence[])=>JSON.stringify(spans.map(e=>[e.id,e.contentHash,e.offset,e.length]).sort());
      if(await this.deletions.correctedClaims(claims).then(matches=>matches.size))
        throw new StoreError('Owner correction changed the reviewed claims',409);
      // Use resolved offsets, including for quotes with no model-supplied offset.
      // Withhold the entire claim if any span touches an unassessed window.
      const candidateIndexes:number[]=[],gaps=options.unassessedRanges;
      for(const [index,value] of cards.entries()){
        if(gaps&&value.evidence.some(span=>gaps.some(range=>span.id===range.id&&(
          span.offset===undefined||span.length===undefined||
          span.offset<range.offset+range.length&&range.offset<span.offset+span.length))))continue;
        candidateIndexes.push(index);
        const m=claims[index];
        // Replay is additive. A revised explanation of the same statement
        // on the same proof must reuse the linked publication in this slot.
        if(options.replayMemoryIds){
          const previous=[...linked,...items].find(card=>card.domain===m.domain&&card.statement===m.statement&&
            card.admission.layer===m.admission.layer&&card.admission.attribution===m.admission.attribution&&
            proofKey(card.evidence)===proofKey(m.evidence));
          if(previous){items.push(previous);continue;}
        }
        const parents=m.relatedMemoryIds??[];
        if(options.tier==='consolidated'){
          for(const id of parents){const parent=await this.get(id);if(parent.status==='stale'||parent.supersededBy||parent.domain!==m.domain||!parent.evidenceIds.some(e=>m.evidenceIds.includes(e)))throw new MemoryOutputValidationError('scope','Each current parent must contribute original evidence');}
          if(await asyncSome(parents,async id=>(await this.get(id)).statement===m.statement))throw new MemoryOutputValidationError('schema','Consolidation must add value, not copy an input');
        }
        const duplicate=await this.store.db.get("SELECT json FROM memories WHERE fingerprint=$1 AND status<>'stale' FOR UPDATE",[value.fingerprint]);
        if(duplicate){const existing=memorySchema.parse(duplicate.json);if(existing.status==='proposed'&&publish){existing.reviewReceipt=receipt;existing.reviewRunId=receipt!.reviewRunId;const upd=await updateMemoryRowJson(this.store.db,existing.id,existing,existing.createdAt);if(upd.changes>0)await retireMemoryProducts(this.store.db,[existing.id]);items.push(await this.publish(existing.id,existing.version,now));}else items.push(existing);continue;}
        await insertMemoryRow(this.store.db,value.id,now,value);
        await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
        await addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.memory,value.id,EVIDENCE_LINK_TARGET.item,[...new Set(await asyncFlatMap(value.evidenceIds,async id=>await this.dependencyIds(id)))],EVIDENCE_LINK_ROLE.evidence,{ignore:true,createdAt:now});
        items.push(publish?await this.publish(value.id,value.version,now):value);
      }
      await options.onSaved?.(items,candidateIndexes);
      return {items,runId:result.runId};
    });
  }
  async publish(id:string,version?:number,at=new Date().toISOString()){
    return await this.store.db.transaction(async tx=>{
    await lockEvidence(tx,['memory:ledger']);
    await tx.get('SELECT id FROM memories WHERE id=$1 FOR UPDATE',[id]);
    const m=await this.get(id);if(version!==undefined&&version!==m.version)throw new StoreError('Memory changed; refresh before activation',409);
    if(m.status==='stale'||m.supersededBy||await asyncSome(m.evidenceIds,async e=>!await this.isCurrentEvidence(e)))throw new StoreError('Evidence has changed; extract again before publishing',409);
    if(m.status==='published')return m;
    if(m.domain==='personal'){
      if((await this.deletions.correctedClaims([m])).size)throw new StoreError('An owner correction supersedes this proof',409);
      const records=new Map((await this.readCurrentEvidence(m.evidenceIds)).map(record=>[record.id,record]));
      const issue=await personalProofIssue(this,m,records);
      if(issue)throw new StoreError(issue,409);
    }
    if(await this.store.db.get('SELECT 1 FROM memory_deletions LIMIT 1')&&m.reviewReceipt?.deletionSnapshot!==await this.deletions.snapshot())throw new StoreError('Memory requires current deletion review before activation',409);
    if(m.relations?.length&&version===undefined)throw new StoreError('A reviewed memory version is required before applying relationships',409);

      for(const relation of m.relations??[]){const target=await this.get(relation.memoryId);if(target.status==='stale'||target.supersededBy||target.fingerprint!==relation.fingerprint||target.version!==relation.version||await asyncSome(target.evidenceIds,async id=>!await this.isCurrentEvidence(id)))throw new StoreError('Related memory changed; review the relationship again',409);
        if(relation.kind==='supersedes'){target.supersededBy=m.id;target.supersededAt=m.validFrom??m.reviewReceipt?.contextTime??at;target.version=target.version+1;target.updatedAt=at;const upd=await updateMemoryRowJson(this.store.db,target.id,target,target.createdAt);if(upd.changes>0)await retireMemoryProducts(this.store.db,[target.id]);await this.invalidateInterpretation(target.id);}
      }
      m.status='published';m.version=m.version+1;m.updatedAt=at;const upd=await updateMemoryRowJson(this.store.db,id,m,m.createdAt);if(upd.changes>0)await retireMemoryProducts(this.store.db,[id]);await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
      await this.store.invalidation.onContentChanged({occurredAt:[m.eventTime?.start??m.validFrom??m.createdAt]});return m;
    });
  }
  /** An explicit owner correction is original user evidence, never an automatic model overwrite. */
  async correct(id:string,raw:unknown,options:CorrectionStage|CorrectionOptions={},identity?:{noteId:string;memoryId:string;at:string},committed?:()=>void){
    const {stage,assertCurrent}:CorrectionOptions=typeof options==='function'?{stage:options}:options;
    const input=z.object({contextPriority:z.literal('standing').nullable().optional(),version:z.number().int().positive(),title:z.string().trim().min(1),statement:z.string().trim().min(1),uncertainty:z.string().default(''),validFrom:z.string().datetime({offset:true}).optional(),validUntil:z.string().datetime({offset:true}).optional()}).strict().parse(raw);
    const original=await this.get(id);if(input.contextPriority==='standing'&&original.admission.layer!=='memory')throw new StoreError('Standing context requires selected memory',400);if(original.version!==input.version||original.supersededBy)throw new StoreError('Memory changed; refresh before correcting',409);
    if(input.validUntil&&Date.parse(input.validFrom??new Date().toISOString())>=Date.parse(input.validUntil))throw new StoreError('Correction validity dates are reversed',400);
    const noteId=identity?.noteId??randomUUID(),memoryId=identity?.memoryId??randomUUID(),now=identity?.at??new Date().toISOString();
    const text=input.statement;const capture=noteCapture({client:'web',id:noteId,deviceId:'mote-owner-review',deviceName:'Mote owner review',platform:'import',capturedAt:now,text,metadata:{version:1,observedAt:now,collector:{method:'manual'},memoryCorrection:{memoryId:id,domain:original.domain,scopeRefs:original.scopeRefs??[],...(original.coding?{coding:{...original.coding,validation:'user_confirmed'}}:{})}}});
    let saved:Memory|undefined;
    const apply=async (persist=true)=>{
      if(persist){
        await this.store.db.transaction(tx=>lockEvidence(tx,['memory:ledger']));
        await this.store.db.get('SELECT id FROM memories WHERE id=$1 FOR UPDATE',[id]);
      }
      const current=await this.get(id);if(current.version!==input.version||current.supersededBy)throw new StoreError('Memory changed while saving correction',409);
      const evidence=(await this.readEvidence([noteId]))[0];if(!evidence)throw new StoreError('Correction evidence unavailable',409);
      saved={id:memoryId,version:1,contextPriority:input.contextPriority===undefined?original.contextPriority:input.contextPriority??undefined,domain:original.domain,scopeRefs:original.scopeRefs,coding:original.coding?{...original.coding,validation:'user_confirmed'}:undefined,tier:original.tier,kind:original.kind,eventTime:original.eventTime,title:input.title,statement:input.statement+' ['+noteId+']',uncertainty:input.uncertainty,validFrom:input.validFrom??now,validUntil:input.validUntil,evidenceIds:[noteId],evidence:[reference(evidence,{offset:0,length:text.length,quote:text})],createdAt:now,status:'published',model:'owner',runId:'owner-correction:'+noteId,skillVersion:'owner-correction@1',admission:{layer:original.admission.layer,reason:'Explicit owner correction',scope:original.admission.scope,attribution:'user'},fingerprint:sha256(JSON.stringify([id,current.fingerprint,input,noteId])),relations:[{kind:'supersedes',memoryId:id,fingerprint:current.fingerprint,version:current.version}],correction:{memoryId:id,fingerprint:current.fingerprint,noteId}};
      current.supersededBy=memoryId;current.supersededAt=saved.validFrom;current.version=current.version+1;current.updatedAt=now;
      if(persist){
        // Recheck the workbench scope under the ledger and card locks. A
        // denial rolls back the correction note in the same transaction.
        if(assertCurrent)await assertCurrent();
        await insertMemoryRow(this.store.db,memoryId,now,memorySchema.parse(saved));
        await insertEvidenceLink(this.store.db,EVIDENCE_LINK_OWNER.memory,memoryId,EVIDENCE_LINK_TARGET.item,noteId,EVIDENCE_LINK_ROLE.evidence,'{}',now,{ignore:true});
        const upd=await updateMemoryRowJson(this.store.db,id,current,current.createdAt);
        if(upd.changes>0)await retireMemoryProducts(this.store.db,[id]);
        await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION);
        await this.invalidateInterpretation(id);
        if(committed)this.store.db.afterCommit(committed);
      }return [saved!,current];
    };
    if(!stage)await this.store.ingest(capture,async()=>{await apply();});
    else{
      await this.store.ingest(capture);const records=await apply(false),assert=async ()=>{const current=await this.get(id);if(current.version!==input.version||current.supersededBy||!await this.isCurrentEvidence(noteId))throw new StoreError('Correction evidence or selected Memory changed',409);};
      await stage(records,assert);
      await this.store.db.transaction(async()=>{await assert();await apply();});
    }return saved!;
  }
  async delete(id:string){
    const db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['memory:ledger']);
      const row=await tx.get('SELECT json FROM memories WHERE id=$1 FOR UPDATE',[id]);
      if(!row)return {deleted:0};
      await this.deletions.remember(memorySchema.parse(row.json));
      await this.invalidateInterpretation(id,true);
      const deleted=await this.deletions.revoke(id);
      return {deleted};
    });
  }
}

export function openMemoryRecords(store:Store,readEvidence?:ConstructorParameters<typeof MemoryStore>[1],
 currentEvidence?:ConstructorParameters<typeof MemoryStore>[2],currentEvidenceBatch?:ConstructorParameters<typeof MemoryStore>[3]){
  return new MemoryStore(store,readEvidence,currentEvidence,currentEvidenceBatch);
}

/** Durable Memory dependencies use canonical Material anchors. Display
 * projections can attach context, but do not replace an anchor's identity. */
export function openEvidenceMemoryRecords(store:Store,materials?:MaterialStore,files?:FileStore){
  const currentCapture=async (id:string)=>await files?.readableFile(id)===id||await store.isCurrentEvidence(id);
  return openMemoryRecords(store,async (ids,{metadataOnly=false,historical=false,collect}={})=>{
    const read=async ()=>{
      const formal=await materials?.evidence(ids,false,metadataOnly)??[];
      let captureIds=ids,chunkIds=ids;
      if(files&&formal.length){
        // An anchor can overlap another representation. Probe both primary
        // keys together, then open bodies and evaluate policy only for hits.
        const candidates=await store.db.all<{id:string;capture:boolean;chunk:boolean}>(`
          SELECT w.id,EXISTS(SELECT FROM items i WHERE i.id=w.id) AS capture,
            EXISTS(SELECT FROM item_chunks c WHERE c.id=w.id) AS chunk FROM unnest($1::text[]) w(id)`,[[...new Set(ids)]]);
        const captures=new Set(candidates.filter(c=>c.capture).map(c=>c.id)),chunks=new Set(candidates.filter(c=>c.chunk).map(c=>c.id));
        captureIds=ids.filter(id=>captures.has(id));
        chunkIds=ids.filter(id=>chunks.has(id));
      }
      const captures=historical?await store.historicalEvidence(captureIds,metadataOnly):metadataOnly?await store.evidenceMetadata(captureIds):await store.evidence(captureIds);
      const chunks=chunkIds.length?await files?.evidence(chunkIds,metadataOnly)??[]:[];
      collect?.({materials:formal,files:chunks});
      const records=[...captures,...formal,...chunks];
      if(metadataOnly)return records;
      const contexts=await materials?.contextsForEvidence(records);
      return records.map((record,index)=>({...record,...(contexts?{attributionContext:contexts[index]}:{})}));
    };
    return materials?await materials.withReadMetadata(read):await read();
  },async id=>Boolean(await materials?.isCurrentEvidence(id)||await files?.isCurrentEvidence(id)||await currentCapture(id)),async ids=>{
    const selected=[...new Set(ids)],current=await materials?.currentEvidenceIds(selected)??new Set<string>();
    const remaining=selected.filter(id=>!current.has(id));
    if(!remaining.length)return current;
    const chunks=await files?.currentEvidenceIds(remaining);
    const captures=await store.currentEvidenceIds(remaining);
    for(const id of remaining)if(chunks?.has(id)||captures.has(id))current.add(id);
    const unresolved=remaining.filter(id=>!current.has(id));
    if(files&&unresolved.length){
      for(const [id,parent] of await files.fileAccessForEvidence(unresolved))if(parent===id)current.add(id);
    }
    return current;
  });
}
