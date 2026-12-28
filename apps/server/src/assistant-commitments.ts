import {unresolvedOwnerSpeech} from './memory-attribution-proof.js';
import {asyncEvery,asyncSome,asyncMap} from './async-collections.js';
import {createHmac,randomBytes,timingSafeEqual} from 'node:crypto';
import {z} from 'zod';
import {evidenceDependenciesSchema,ownerQuestionEvidenceSchema,parseEvidenceId,queryScopeSchema,sourceContextDeclarationSchema,type QueryScope,type Commitment} from '@mote/shared';
import {AssistantMatters} from './assistant-matters.js';
import {withinEvidenceScope,type EvidenceReader} from './evidence-reader.js';
import {parseStoredJson} from './private-storage.js';
import {canonicalRecipeJson} from './recipe-contract.js';
import {combineSourceContextDependencies,sourceContextDependenciesCurrent,assertSourceContextDependencies} from './source-context-lineage.js';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import {taskEvidenceIds,validateTaskDependencies} from './task-evidence.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,addEvidenceLinks,listEvidenceLinkTargets} from './evidence-links.js';
import type {AssertTaskCurrent} from './task-records.js';
import {lockEvidence} from './pg-evidence.js';
import {allocateSequence,type PgTransaction} from './pg-database.js';
import {ASSISTANT_REVISION,bumpProjectionRevision,readProjectionRevision} from './projection-revisions.js';
const utc=(column:string)=>`to_char(${column} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const headColumns=`seq,id,cursor_key,revision,${utc('created_at')} AS created_at,${utc('updated_at')} AS updated_at`;
const eventColumns=`seq,event_id,commitment_id,target_event_id,request_hash,stale,private_json::text,${utc('created_at')} AS created_at`;
import {TodoStore} from './todos.js';

const uuid=z.string().uuid();
const timestamp=z.string().datetime({offset:true});
const text=(max:number)=>z.string().min(1).max(max).refine(value=>value.trim().length>0,'Text cannot be blank');
const status=z.enum(['pending_confirmation','confirmed','completed','cancelled']);
const changes=z.object({
 title:text(500).optional(),status:status.optional(),
 deadline:z.object({text:text(500),at:timestamp.nullable()}).strict().nullable().optional(),
 matterId:uuid.nullable().optional(),personMemoryId:uuid.nullable().optional(),todoId:uuid.nullable().optional(),
}).strict();
const proof=ownerQuestionEvidenceSchema.extend({id:uuid,offset:z.number().int().nonnegative().safe()}).strict();
const common={commitmentId:uuid,eventId:uuid,occurredAt:timestamp.nullable(),summary:text(8000),
 evidence:z.array(proof).min(1).max(100),evidenceDependencies:evidenceDependenciesSchema,
 sourceContextDependencies:z.array(sourceContextDeclarationSchema).max(100).optional(),changes};
/** The model decides who made the promise. This is stored in the event body,
 * never as a column, so old commitments simply fall back to the owner. */
export const commitmentProposalSchema=z.object({...common,kind:z.enum(['commitment','progress','status','reminder']),
 direction:z.enum(['theirs','mine']).optional()}).strict().superRefine((value,ctx)=>{
 if(value.kind==='commitment'&&(!value.changes.title||value.changes.status==='completed'||value.changes.status==='cancelled'))
  ctx.addIssue({code:z.ZodIssueCode.custom,message:'A new commitment needs a title and cannot start completed or cancelled'});
 if(value.kind==='reminder'&&Object.keys(value.changes).length)
  ctx.addIssue({code:z.ZodIssueCode.custom,message:'A reminder cannot change commitment facts'});
 if(value.changes.status==='completed'&&value.kind!=='progress')
  ctx.addIssue({code:z.ZodIssueCode.custom,message:'Completion requires a progress event'});
});
export const commitmentCorrectionSchema=z.object({...common,targetEventId:uuid}).strict().refine(value=>Object.keys(value.changes).length>0,{message:'A correction needs a changed field'});
export type CommitmentProposal=z.infer<typeof commitmentProposalSchema>;
export type CommitmentCorrection=z.infer<typeof commitmentCorrectionSchema>;
// Match the timeline projection. A direction change can transfer an existing
// obligation without a status event. Omitting direction preserves its party.
export function establishesOwnerCommitment(event:Pick<CommitmentProposal,'direction'|'changes'>,prior?:Commitment){
 const direction=event.direction??prior?.direction??'mine';
 return direction==='mine'&&(!prior||prior.direction!==direction||event.changes.status==='confirmed');
}
type Body=((CommitmentProposal&{origin:'proposal'})|(CommitmentCorrection&{origin:'owner'}))&{historicalEvidenceIds?:string[]};
type Row={seq:number;id:string;cursor_key:string;revision:number;created_at:string;updated_at:string};
type EventRow={seq:number;event_id:string;commitment_id:string;target_event_id:string|null;request_hash:string;stale:boolean;private_json:string|null;created_at:string};

/** Evidence-backed timeline, with no semantic extraction or effects. The caller
 * supplies the model's constrained interpretation, stable IDs and a fresh
 * authorization check. Owner corrections target a particular assertion, so a
 * later, independently evidenced progress event can still advance the state. */
export class AssistantCommitments {
 private todos?:TodoStore;
 private matters?:AssistantMatters;
 constructor(private readonly store:Store,private readonly reader:EvidenceReader,private readonly now=()=>new Date().toISOString()){}
 private todoStore():TodoStore{
  if(!this.todos)this.todos=new TodoStore(this.store);
  return this.todos;
 }
 private matterStore():AssistantMatters{
  if(!this.matters)this.matters=new AssistantMatters(this.store);
  return this.matters;
 }
 private async transaction<T>(fn:(tx:PgTransaction)=>Promise<T>){
  return await this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['assistant:commitments']);
   return await fn(tx);
  });
 }
 private async read<T>(load:()=>Promise<T>){
  const fence=async()=>JSON.stringify([await readProjectionRevision(this.store.db,ASSISTANT_REVISION),
    this.reader.authorityEpoch(),await this.store.deletionRevision()]);
  const before=await fence(),value=await load();
  if(before!==await fence())throw new StoreError('Commitment evidence changed',409);
  return value;
 }
 private async row(id:string):Promise<Row>{
  const row=await this.store.db.get(`SELECT ${headColumns} FROM assistant_commitments WHERE id=$1`,[uuid.parse(id)]) as Row|undefined;
  if(!row)throw new StoreError('Commitment not found',404);return row;
 }
 private async event(id:string):Promise<EventRow|undefined>{return await this.store.db.get(`SELECT ${eventColumns} FROM assistant_commitment_events WHERE event_id=$1`,[id]) as EventRow|undefined;}
 private async ids(id:string){return await listEvidenceLinkTargets(this.store.db,EVIDENCE_LINK_OWNER.assistantCommitmentEvent,id,EVIDENCE_LINK_TARGET.item,EVIDENCE_LINK_ROLE.evidence);}
 private body(row:EventRow):Body{
  if(!row.private_json)throw new StoreError('Commitment event is unavailable',409);
  const raw=parseStoredJson<Body>(row.private_json);
  const {historicalEvidenceIds,...value}=raw,history=historicalEvidenceIds?{historicalEvidenceIds}:{};
  if(value.origin==='owner'){const {origin,...input}=value;return {...commitmentCorrectionSchema.parse(input),origin,...history};}
  if(value.origin==='proposal'){const {origin,...input}=value;return {...commitmentProposalSchema.parse(input),origin,...history};}
  throw new StoreError('Commitment event is unavailable',409);
 }
 private publicBody(row:EventRow){const {historicalEvidenceIds:_,...body}=this.body(row);return body;}
 private async selectionAllows(id:string,selected:Set<string>,seen=new Set<string>()):Promise<boolean>{
  if(selected.has(id))return true;
  if(seen.has(id))return false;seen.add(id);
  const db=this.store.db,parents:string[]=[];
   parents.push(...(await db.all("SELECT target_id AS evidence_id FROM evidence_links WHERE owner_type='material_anchor' AND owner_id=$1 AND target_type='item' AND role='evidence'",[id])).map(row=>String(row.evidence_id)));
  const chunk=await db.get('SELECT item_id AS capture_id FROM item_chunks WHERE id=$1',[id]);if(chunk)parents.push(String(chunk.capture_id));
  parents.push(...(await db.all("SELECT owner_id AS parent_id FROM evidence_links WHERE owner_type='file' AND target_type='item' AND target_id=$1 AND role='file_evidence'",[id])).map(row=>String(row.parent_id)));
  return parents.length>0&&await asyncEvery(parents,async parent=>await this.selectionAllows(parent,selected,new Set(seen)));
 }
 private async valid(ids:readonly string[],scope:QueryScope,historicalIds:readonly string[]=[]):Promise<boolean>{
  if(scope.kind==='selection'&&scope.sourceIds?.length===0||scope.evidenceIds?.length===0)return false;
  const historical=new Set(historicalIds);
  if(!ids.length||historicalIds.some(id=>!ids.includes(id))||!await this.reader.contextDependenciesAllowed(ids.filter(id=>!historical.has(id)))||
   historicalIds.length>0&&!await this.reader.contextDependenciesAllowed(historicalIds,undefined,true))return false;
  const records=await this.reader.memories.readEvidence([...ids]);if(!records.length)return false;
  const selected=scope.evidenceIds===undefined?undefined:new Set(scope.evidenceIds);
  for(const record of records){
   if(!historical.has(record.id)&&!await this.reader.memories.isCurrentEvidence(record.id)||record.privacy?.excluded||!withinEvidenceScope(record,scope))return false;
   if(scope.kind==='selection'&&scope.sourceIds!==undefined&&(!record.provenance?.sourceId||!scope.sourceIds.includes(record.provenance.sourceId)))return false;
   if(selected&&!await this.selectionAllows(record.id,selected))return false;
  }
  const memoryIds=await this.store.db.all(`SELECT json::text FROM memories WHERE id=ANY($1)`,[ids]);
  const at=Date.parse(this.now());
  for(const row of memoryIds){const memory=JSON.parse(String(row.json));
   if(memory.status!=='published'||memory.supersededBy||memory.validFrom&&Date.parse(memory.validFrom)>at||memory.validUntil&&Date.parse(memory.validUntil)<=at)return false;
  }
  return true;
 }
 private async assertValid(ids:readonly string[],scope:QueryScope,historicalIds:readonly string[]=[]){if(!await this.valid(ids,scope,historicalIds))throw new StoreError('Commitment evidence or scope changed',409);}
 private async referenceIds(value:z.infer<typeof changes>,scope:QueryScope,proposal=false):Promise<string[]>{
  const ids:string[]=[];
  if(value.personMemoryId){
   let memory:Awaited<ReturnType<EvidenceReader['memories']['get']>>;
   try{memory=await this.reader.memories.get(value.personMemoryId);}catch{throw new StoreError('Linked Memory is unavailable',409);}
   if(proposal&&memory.admission.attribution==='inferred')throw new StoreError('A tentative attribution cannot establish a commitment',409);
   await this.reader.assertMemoryReadable([memory]);
   ids.push(memory.id,...memory.evidenceIds);
  }
  if(value.todoId){
   let todo:Awaited<ReturnType<TodoStore['get']>>;
   try{todo=await this.todoStore().get(value.todoId);}catch{throw new StoreError('Linked Todo is unavailable',409);}
   if(!todo.evidenceIds.length&&(scope.kind==='selection'||scope.evidenceIds!==undefined||scope.deviceId!==undefined||scope.after!==undefined||scope.before!==undefined))
    throw new StoreError('Linked Todo is outside the selected scope',409);
   ids.push(...todo.evidenceIds);
  }
  return ids;
 }
 private async referencesCurrent(value:z.infer<typeof changes>,ids:readonly string[],scope:QueryScope,historicalIds:readonly string[]=[]){
  try{
   const required=await taskEvidenceIds(this.store,{version:1,complete:true,ids:await this.referenceIds(value,scope)});
   if(required.some(id=>!ids.includes(id)))return false;
   if(value.matterId){
    const matter=await this.matterStore().get(value.matterId);
    if(!await this.valid(ids,matter.scope,historicalIds))return false;
   }
   return true;
  }catch{return false;}
 }
 private async visible(row:EventRow,scope:QueryScope){
  if(row.stale||!row.private_json)return false;
  const body=this.body(row),ids=await this.ids(row.event_id),pins=body.sourceContextDependencies??[];
  return await this.valid(ids,scope,body.historicalEvidenceIds)&&await this.referencesCurrent(body.changes,ids,scope,body.historicalEvidenceIds)&&
   await sourceContextDependenciesCurrent(this.reader.sources.contexts,pins)&&await this.contextInScope(pins,ids,scope);
 }
 private async contextInScope(pins:NonNullable<Body['sourceContextDependencies']>,ids:readonly string[],scope:QueryScope){
  const constrained=scope.deviceId!==undefined||scope.after!==undefined||scope.before!==undefined||scope.evidenceIds!==undefined;
  const records=constrained?await this.reader.memories.readEvidence([...ids]):[];
  return pins.every(pin=>(scope.kind!=='selection'||scope.sourceIds===undefined||scope.sourceIds.includes(pin.sourceId))&&
   (!constrained||records.some(record=>record.provenance?.sourceId===pin.sourceId)));
 }
 private async assertProof(input:Pick<Body,'evidence'>){
  const originals=new Map((await this.reader.memories.readCurrentEvidence(input.evidence.map(item=>item.id))).map(item=>[item.id,item]));
  for(const item of input.evidence){
   const record=originals.get(item.id);
   const material=await this.store.db.get("SELECT metadata_json->>'block_id' AS block_id FROM material_state WHERE id='me:'||$1 AND kind='material_evidence'",[item.id]);
   if(!record||record.provenance?.layer==='reference'||record.provenance?.document?.contentRole==='summary'||
    material&&['source-metadata','record-metadata'].includes(String(material.block_id))||
    record.ocrText.slice(item.offset,item.offset+item.quote.length)!==item.quote)
    throw new StoreError('Commitment proof does not match current original',409);
  }
 }
 private async assertCorrectionsRead(id:string,changed:z.infer<typeof changes>,dependencies:readonly string[],pins:NonNullable<Body['sourceContextDependencies']>){
  const fields=new Set(Object.keys(changed));if(!fields.size)return;
  const provided=new Set(pins.map(pin=>canonicalRecipeJson(pin)));
  const rows=await this.store.db.all(`SELECT ${eventColumns} FROM assistant_commitment_events WHERE commitment_id=$1 AND target_event_id IS NOT NULL AND NOT stale AND private_json IS NOT NULL`,[id]) as EventRow[];
  for(const row of rows){
   const body=this.body(row);
   if(body.origin==='owner'&&Object.keys(body.changes).some(field=>fields.has(field))){
    const target=await this.event(body.targetEventId),targetPins=target?this.body(target).sourceContextDependencies:undefined;
    if((await this.ids(row.event_id)).some(evidence=>!dependencies.includes(evidence))||
      combineSourceContextDependencies([body.sourceContextDependencies,targetPins]).some(pin=>!provided.has(canonicalRecipeJson(pin))))
     throw new StoreError('Commitment proposal must include the current owner correction',409);
   }
  }
 }
 private async view(row:Row,scope:QueryScope):Promise<Commitment>{
  const rows=await this.store.db.all(`SELECT ${eventColumns} FROM assistant_commitment_events WHERE commitment_id=$1 AND NOT stale AND private_json IS NOT NULL ORDER BY seq`,[row.id]) as EventRow[];
  // An inaccessible correction can change the meaning of an earlier item. Do
  // not disclose a partial, misleading projection or the hidden item count.
  if(!rows.length||await asyncSome(rows,async item=>!await this.visible(item,scope)))throw new StoreError('Commitment not found',404);
  // The public dependency contract contains UUIDs; non-UUID artifact nodes
  // remain in the internal retirement index together with their UUID roots.
  const timeline=await asyncMap(rows,async item=>({...this.publicBody(item),evidenceDependencies:{version:1 as const,complete:true,ids:(await this.ids(item.event_id)).filter(id=>Boolean(parseEvidenceId(id)))},createdAt:item.created_at}));
  const current:{title?:string;status:z.infer<typeof status>;deadline:z.infer<typeof changes>['deadline'];matterId:string|null;personMemoryId:string|null;todoId:string|null}=
   {status:'pending_confirmation',deadline:null,matterId:null,personMemoryId:null,todoId:null};
  // Corrections are timeline assertions too. Apply every event at its own
  // sequence position so a newer owner correction is not overwritten by an
  // earlier proposal that happened to be published after its target.
  // Direction is body-only metadata. Read it from each saved proposal event
  // rather than the shared timeline projection, which is the browser contract.
  let direction:'theirs'|'mine'='mine';
  for(const item of timeline)Object.assign(current,item.changes);
  for(const row of rows){const body=this.body(row);if(body.origin==='proposal'&&body.direction)direction=body.direction;}
  if(!current.title)throw new StoreError('Commitment not found',404);
  const dueState=!current.deadline?'none':!current.deadline.at?'unknown':current.status==='completed'||current.status==='cancelled'?'closed':Date.parse(current.deadline.at)<=Date.parse(this.now())?'overdue':'upcoming';
  return {id:row.id,revision:row.revision,title:current.title,status:current.status,deadline:current.deadline,dueState,
   matterId:current.matterId,personMemoryId:current.personMemoryId,todoId:current.todoId,direction,timeline,
   evidenceDependencies:{version:1 as const,complete:true,ids:[...new Set(timeline.flatMap(item=>item.evidenceDependencies.ids))].sort()},
   sourceContextDependencies:combineSourceContextDependencies(timeline.map(item=>item.sourceContextDependencies)),
   createdAt:row.created_at,updatedAt:row.updated_at};
 }
 private async write(raw:unknown,origin:'proposal'|'owner',expectedRevision:number|undefined,rawScope:QueryScope,assertCurrent:AssertTaskCurrent,internalDependencies:readonly string[]=[],historicalDependencies:readonly string[]=[]){
  const input=origin==='proposal'?commitmentProposalSchema.parse(raw):commitmentCorrectionSchema.parse(raw);
  const scope=queryScopeSchema.parse(rawScope),publicDependencies=validateTaskDependencies(input.evidenceDependencies),pins=input.sourceContextDependencies??[];
  const extra=[...new Set(internalDependencies)].sort(),dependencies=validateTaskDependencies({...publicDependencies,ids:[...publicDependencies.ids,...extra]});
  if(input.evidence.some(item=>!dependencies.ids.includes(item.id)))throw new StoreError('Commitment proof is outside its disclosure dependencies',409);
  const historical=[...new Set(historicalDependencies)].sort();
  const hash=sha256(canonicalRecipeJson({origin,...input,evidenceDependencies:publicDependencies,...(extra.length?{internalDependencies:extra}:{}),...(historical.length?{historicalEvidenceIds:historical}:{})}));
  return await this.transaction(async tx=>{
   const prior=await this.event(input.eventId);
   if(prior){if(prior.commitment_id!==input.commitmentId||prior.request_hash!==hash||!await this.visible(prior,scope))throw new StoreError('Commitment event was reused or retired',409);return await this.view(await this.row(input.commitmentId),scope);}
   const existing=await this.store.db.get(`SELECT ${headColumns} FROM assistant_commitments WHERE id=$1`,[input.commitmentId]) as Row|undefined;
   let current:Commitment|undefined;
   if(existing){
    if(!Number.isSafeInteger(expectedRevision)||existing.revision!==expectedRevision)throw new StoreError('Commitment changed; reload before continuing',409);
    current=await this.view(existing,scope);
    if(origin==='proposal'&&(input as CommitmentProposal).kind==='commitment')throw new StoreError('Commitment already exists',409);
    if(origin==='proposal')await this.assertCorrectionsRead(input.commitmentId,input.changes,await taskEvidenceIds(this.store,dependencies),pins);
   }else if(expectedRevision!==undefined||origin!=='proposal'||(input as CommitmentProposal).kind!=='commitment')throw new StoreError('Commitment not found',404);
   let target:EventRow|undefined;
   if(origin==='owner'){
    target=await this.event((input as CommitmentCorrection).targetEventId);
    if(!target||target.commitment_id!==input.commitmentId||target.target_event_id||!await this.visible(target,scope))throw new StoreError('Correction target is unavailable',409);
    const original=this.body(target);
    historical.push(...(original.historicalEvidenceIds??[]).filter(id=>!historical.includes(id)));
    if(original.origin!=='proposal'||original.kind==='reminder'&&Object.keys(input.changes).length)throw new StoreError('A reminder cannot change commitment facts',409);
   }
   const ids=await taskEvidenceIds(this.store,{version:1,complete:true,ids:[...dependencies.ids,...await this.referenceIds(input.changes,scope,origin==='proposal'),...(target?await this.ids(target.event_id):[])]});
   await this.assertValid(ids,scope,historical);
   if(!await this.referencesCurrent(input.changes,ids,scope,historical))throw new StoreError('Commitment reference is unavailable',409);
   await assertSourceContextDependencies(this.reader.sources.contexts,pins);
   if(!await this.contextInScope(pins,ids,scope))throw new StoreError('Commitment context is outside the selected scope',409);
   await this.assertProof(input);
   if(origin==='proposal'&&establishesOwnerCommitment(input as CommitmentProposal,current)&&
     await unresolvedOwnerSpeech(this.reader.memories,input.evidence))
    throw new StoreError('Ambiguous speech cannot establish an owner commitment',409);
   if(typeof assertCurrent!=='function')throw new StoreError('Commitment publication requires current-state validation',409);
   await assertCurrent(ids.filter(id=>!historical.includes(id)));
   await this.assertValid(ids,scope,historical);await assertSourceContextDependencies(this.reader.sources.contexts,pins);await this.assertProof(input);
   if(!await this.contextInScope(pins,ids,scope)||!await this.referencesCurrent(input.changes,ids,scope,historical))throw new StoreError('Commitment reference or context changed',409);
   if(existing&&(await this.row(input.commitmentId)).revision!==expectedRevision)throw new StoreError('Commitment changed; reload before continuing',409);
   if(existing&&origin==='proposal')await this.assertCorrectionsRead(input.commitmentId,input.changes,await taskEvidenceIds(this.store,dependencies),pins);
   const at=this.now();
   if(existing)await this.store.db.run('UPDATE assistant_commitments SET revision=revision+1,updated_at=$1 WHERE id=$2',[at,input.commitmentId]);
   else await this.store.db.run('INSERT INTO assistant_commitments(seq,id,cursor_key,revision,created_at,updated_at) VALUES($5,$1,$2,1,$3,$4)',[input.commitmentId,randomBytes(32).toString('hex'),at,at,await allocateSequence(tx,'assistant_commitments')]);
   await this.store.db.run('INSERT INTO assistant_commitment_events(seq,event_id,commitment_id,target_event_id,request_hash,private_json,created_at) VALUES($7,$1,$2,$3,$4,$5,$6)',[input.eventId,input.commitmentId,target?.event_id??null,hash,JSON.stringify({...input,origin,...(historical.length?{historicalEvidenceIds:historical}:{})}),at,await allocateSequence(tx,'assistant_commitment_events')]);
   await addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.assistantCommitmentEvent,input.eventId,EVIDENCE_LINK_TARGET.item,ids,EVIDENCE_LINK_ROLE.evidence,{ignore:false,createdAt:at});
   await addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.assistantCommitmentEvent,input.eventId,EVIDENCE_LINK_TARGET.source,[...new Set(pins.map(pin=>pin.sourceId))],EVIDENCE_LINK_ROLE.context,{ignore:false,createdAt:at});
   await bumpProjectionRevision(this.store.db,ASSISTANT_REVISION);
   const saved=await this.view(await this.row(input.commitmentId),scope);
   await assertCurrent(ids.filter(id=>!historical.includes(id)));
   await assertSourceContextDependencies(this.reader.sources.contexts,pins);
   await this.assertValid(ids,scope,historical);
   return saved;
  });
 }
 async publish(input:CommitmentProposal,expectedRevision:number|undefined,scope:QueryScope,assertCurrent:AssertTaskCurrent,internalDependencies:readonly string[]=[],historicalDependencies:readonly string[]=[]){return await this.write(input,'proposal',expectedRevision,scope,assertCurrent,internalDependencies,historicalDependencies);}
 async correct(input:CommitmentCorrection,expectedRevision:number,scope:QueryScope,assertCurrent:AssertTaskCurrent){return await this.write(input,'owner',expectedRevision,scope,assertCurrent);}
 async get(id:string,scope:QueryScope){return await this.read(async()=>await this.view(await this.row(id),queryScopeSchema.parse(scope)));}
 private sign(row:Row,value:unknown){return createHmac('sha256',Buffer.from(row.cursor_key,'hex')).update(canonicalRecipeJson(value)).digest('hex');}
 async page(args:{scope:QueryScope;limit?:number;cursor?:string;matterId?:string;personMemoryId?:string}){
  const input=z.object({scope:queryScopeSchema,limit:z.number().int().min(1).max(100).default(30),cursor:z.string().max(1000).optional(),matterId:uuid.optional(),personMemoryId:uuid.optional()}).strict().parse(args);
  return await this.read(async()=>{
   const filter=sha256(canonicalRecipeJson({scope:input.scope,matterId:input.matterId??null,personMemoryId:input.personMemoryId??null}));let before=Number.MAX_SAFE_INTEGER;
   if(input.cursor)try{
    const cursor=z.object({id:uuid,filter:z.string().length(64),signature:z.string().regex(/^[a-f0-9]{64}$/)}).strict().parse(JSON.parse(Buffer.from(input.cursor,'base64url').toString()));
    const row=await this.row(cursor.id),value={id:cursor.id,filter:cursor.filter};
    if(cursor.filter!==filter||!timingSafeEqual(Buffer.from(this.sign(row,value),'hex'),Buffer.from(cursor.signature,'hex')))throw Error();
    before=row.seq;
   }catch{throw new StoreError('Invalid commitment cursor');}
   const found:Awaited<ReturnType<AssistantCommitments['view']>>[]=[],batch=Math.max(input.limit+1,30);
   for(;;){
    const rows=await this.store.db.all(`SELECT ${headColumns} FROM assistant_commitments WHERE seq<$1 ORDER BY seq DESC LIMIT $2`,[before,batch]) as Row[];
    if(!rows.length)break;
    for(const row of rows){before=row.seq;let item:Awaited<ReturnType<AssistantCommitments['view']>>;try{item=await this.view(row,input.scope);}catch(error){if(error instanceof StoreError&&error.statusCode===404)continue;throw error;}
     if(input.matterId&&item.matterId!==input.matterId||input.personMemoryId&&item.personMemoryId!==input.personMemoryId)continue;
     found.push(item);if(found.length>input.limit)break;
    }
    if(found.length>input.limit||rows.length<batch)break;
   }
   const items=found.slice(0,input.limit),last=items.at(-1);let nextCursor:string|null=null;
   if(found.length>input.limit&&last){const row=await this.row(last.id),value={id:last.id,filter};nextCursor=Buffer.from(JSON.stringify({...value,signature:this.sign(row,value)})).toString('base64url');}
   return {items,nextCursor};
  });
 }
}
