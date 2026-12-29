import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {ownerQuestionProviderRefSchema,ownerQuestionReplySchema,ownerQuestionSchema,ownerQuestionStateSchema,type OwnerQuestion,type OwnerQuestionPage,type OwnerQuestionProviderRef,type OwnerQuestionReply,type OwnerQuestionResolution} from '@mote/shared';
import type {ModelConnection} from './background-model-authorization.js';
import type {ModelAuthorizationHost} from './model-authorization-host.js';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import {lockEvidence} from './pg-evidence.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,addEvidenceLinks} from './evidence-links.js';
import {parseStoredJson} from './private-storage.js';
import {moteText} from './i18n.js';
import {ownerQuestionAnswerSchema,ownerQuestionCreateSchema,ownerQuestionProviderInstallationSchema,type OwnerQuestionAccess,type OwnerQuestionAnswer,type OwnerQuestionCreate,type OwnerQuestionProvider,type OwnerQuestionRecord,type ResolvedOwnerQuestionReply} from './owner-question-contract.js';
import {InvalidationCoordinator} from './invalidation-coordinator.js';
import {ASSISTANT_REVISION,IDEAS_BASE_REVISION,OWNER_QUESTIONS_REVISION,bumpProjectionRevision} from './projection-revisions.js';

type PrivatePayload={title:string;prompt:string;reason?:string;evidence:OwnerQuestion['evidence'];choices:OwnerQuestion['choices'];messages:OwnerQuestion['messages'];outcome?:string;context?:unknown};
type StoredQuestion=Omit<OwnerQuestion,'title'|'prompt'|'reason'|'evidence'|'choices'|'messages'|'outcome'>&{installationEpoch:string;private?:string};
type Row={id:string;identity:string;json:string;updated_at:Date};
/** Private provider decision. The exact reply and evidence already live in
 * this question. A selection must still match its original stored answer. */
export type PassageAuthorship={choiceId?:string}&(
  {meaning:'affirmed';offset:number}|{meaning:'denied'|'unresolved'}
);
export function questionPassageOffset(member:{offset:number;length:number},span:OwnerQuestion['evidence'][number],text:string){
  const {offset,length}=member,end=offset+length;
  if(offset<0||end>text.length||!span.quote.length)return;
  if(span.offset!==undefined){
    if(span.offset>=offset&&span.offset+span.quote.length<=end&&text.startsWith(span.quote,span.offset))return span.offset;
    return;
  }
  const range=text.slice(offset,end),at=range.indexOf(span.quote);
  if(at>=0&&at===range.lastIndexOf(span.quote))return offset+at;
}
/** Only the provider can attest affirmative authorship at reply time. Older
 * answers without this attestation remain useful annotations. Resolve omitted
 * offsets within the original question's authorized range, never by first hit. */
export async function hasConfirmedPassage(store:Store,provider:OwnerQuestionProviderRef,materialRef:string,
  note:string,passage:{id:string;quote:string;offset:number},text:string){
  const rows=await store.db.all<{payload:string}>(`SELECT json->>'private' payload FROM owner_questions
    WHERE state='answered' AND json->>'materialRef'=$1 AND json#>>'{provider,id}'=$2
    AND json#>>'{provider,version}'=$3 AND json->>'continuationId' IS NOT NULL`,[materialRef,provider.id,provider.version]);
  return rows.some(({payload})=>{
    if(!payload)return false;
    const {messages,evidence,choices,context}=parseStoredJson<PrivatePayload>(payload),reply=messages.at(-1);
    const scope=context as {ownerAuthorship?:PassageAuthorship;member?:{offset:number;length:number};currentRef?:string;currentEvidenceIds?:string[]}|undefined;
    const proof=scope?.ownerAuthorship;
    if(proof?.meaning!=='affirmed'||proof.offset!==passage.offset||!scope?.member||
      scope.currentRef!==materialRef||!scope.currentEvidenceIds?.includes(passage.id)||
      reply?.role!=='user'||!reply.text.trim()||
      proof.choiceId!==undefined&&!choices.some(choice=>choice.id===proof.choiceId&&choice.answer===reply.text)||
      !('\n\n'+note+'\n\n').includes('\n\n'+reply.text+'\n\n'))return false;
    const [span]=evidence;
    return evidence.length===1&&span.id===passage.id&&span.ref===materialRef&&span.quote===passage.quote&&
      questionPassageOffset(scope.member,span,text)===passage.offset;
  });
}
const providerKey=(ref:OwnerQuestionProviderRef)=>JSON.stringify([ref.id,ref.version]);
/** In-memory superseded projection for strictly read-only GET/page inspection.
 * Never mutates the database or triggers retirement of stored declarations on read. */
function projectSupersededQuestion(question:OwnerQuestion):OwnerQuestion {
 const {reason:_reason,outcome:_outcome,continuationId:_continuationId,...rest}=question;
 return {...rest,state:'superseded',title:'',prompt:'',evidence:[],choices:[],messages:[]};
}

const RESOLVED_STATES=new Set<OwnerQuestion['state']>(['answered','ignored','auto_resolved_by_identity','superseded']);

/** Durable owner questions never occupy an executor/model slot while awaiting a reply.
 * Semantic decisions and continuation writes belong to exact installed providers. */
export class OwnerQuestions {
 private providers=new Map<string,OwnerQuestionProvider>();
 private pending=new Map<string,{hash:string;work:Promise<OwnerQuestion>}>();
 private readonly surfaces=new Map<number,Map<string,number>>();
 private readonly surfaceViews=new Map<string,Map<string,number>>();
 readonly invalidation:InvalidationCoordinator;
 constructor(private store:Store,private now=()=>new Date().toISOString(),invalidation?:InvalidationCoordinator){
  this.invalidation=invalidation??new InvalidationCoordinator(store.db);
 }
 async register(provider:OwnerQuestionProvider){
  ownerQuestionProviderInstallationSchema.parse({id:provider.id,version:provider.version,installationEpoch:provider.installationEpoch});
  if(typeof provider.validate!=='function'||typeof provider.answer!=='function'||provider.commit!==undefined&&typeof provider.commit!=='function')throw new StoreError('Invalid owner question provider');
  const key=providerKey(provider);if(this.providers.has(key))throw new StoreError('Owner question provider already installed',409);
  this.providers.set(key,provider);
  try{await this.invalidation.bumpAuthority('owner-questions',OWNER_QUESTIONS_REVISION);}
  catch(error){this.providers.delete(key);throw error;}
  return async()=>{
   if(this.providers.get(key)!==provider)return;
   this.providers.delete(key);
   await this.invalidation.bumpAuthority('owner-questions',OWNER_QUESTIONS_REVISION);
  };
 }
 private async transaction<T>(run:()=>Promise<T>):Promise<T>{
  return await this.store.db.transaction(async tx=>{
   await lockEvidence(tx,['owner:questions']);
   return await run();
  },{maxRetries:0});
 }
 private async row(id:string):Promise<Row>{const row=await this.store.db.get('SELECT id,identity,json::text AS json,updated_at FROM owner_questions WHERE id=$1',[id]) as Row|undefined;if(!row)throw new StoreError('Owner question not found',404);return row;}
 private decode(row:Row):{record:OwnerQuestionRecord;stored:StoredQuestion}{
  const raw=JSON.parse(row.json) as StoredQuestion;
  const {private:encoded,installationEpoch:_epoch,...metadata}=raw;
  const payload=encoded?parseStoredJson<PrivatePayload>(encoded):undefined;
  const question=ownerQuestionSchema.parse({...metadata,title:payload?.title??'',prompt:payload?.prompt??'',evidence:payload?.evidence??[],choices:payload?.choices??[],messages:payload?.messages??[],...(payload?.reason!==undefined?{reason:payload.reason}:{}),...(payload?.outcome!==undefined?{outcome:payload.outcome}:{}),updatedAt:metadata.state==='superseded'?row.updated_at.toISOString():metadata.updatedAt});
  return {record:{question,context:payload?.context},stored:raw};
 }
 private encode(record:OwnerQuestionRecord,installationEpoch:string):string{
  const {title,prompt,reason,evidence,choices,messages,outcome,...metadata}=ownerQuestionSchema.parse(record.question);
  return JSON.stringify({...metadata,installationEpoch,...(metadata.state==='superseded'?{}:{private:JSON.stringify({title,prompt,reason,evidence,choices,messages,outcome,context:record.context})})});
 }
 private async save(record:OwnerQuestionRecord,installationEpoch:string){
  const json=this.encode(record,installationEpoch);
  const changed=await this.store.db.run(`UPDATE owner_questions SET json=$1,updated_at=$2
   WHERE id=$3 AND state<>'superseded' AND (json->>'revision')::bigint=$4`,
   [json,record.question.updatedAt,record.question.id,record.question.revision-1]);
  if(!changed.changes)throw new StoreError('Owner question changed',409);
  await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION,OWNER_QUESTIONS_REVISION);
 }
 /** Strictly read-only inspection: never writes `superseded` to the database or fires
  * declaration-retirement triggers. Callers mutating state use `currentForWrite`. */
 private async inspect(id:string,access:OwnerQuestionAccess='read'):Promise<{record:OwnerQuestionRecord;stored:StoredQuestion;provider?:OwnerQuestionProvider}>{
  const value=this.decode(await this.row(id)),provider=this.providers.get(providerKey(value.record.question.provider));
  if(value.record.question.state==='superseded')return {...value};
  // An absent plugin is temporarily unavailable. A replaced install cannot accept old questions.
  if(provider&&(provider.installationEpoch!==value.stored.installationEpoch||!await provider.validate(value.record,access)||this.providers.get(providerKey(value.record.question.provider))!==provider)){
   return {record:{question:projectSupersededQuestion(value.record.question),context:undefined},stored:value.stored};
  }
  if(this.decode(await this.row(id)).record.question.revision!==value.record.question.revision)throw new StoreError('Owner question changed',409);
  return {...value,provider};
 }
 /** Write-path validation used by `reply()` and `ignore()`. Persists `superseded` when invalid. */
 private async currentForWrite(id:string):Promise<{record:OwnerQuestionRecord;stored:StoredQuestion;provider?:OwnerQuestionProvider}>{
  const value=this.decode(await this.row(id)),provider=this.providers.get(providerKey(value.record.question.provider));
  if(value.record.question.state==='superseded')return {...value};
  if(provider&&(provider.installationEpoch!==value.stored.installationEpoch||!await provider.validate(value.record)||this.providers.get(providerKey(value.record.question.provider))!==provider)){await this.supersede(id);return await this.inspect(id);}
  return {...value,provider};
 }
 async create(ref:OwnerQuestionProviderRef,input:OwnerQuestionCreate):Promise<OwnerQuestion> {
  ref=ownerQuestionProviderRefSchema.parse({id:ref.id,version:ref.version});const provider=this.providers.get(providerKey(ref));if(!provider)throw new StoreError('Owner question provider unavailable',409);
  const parsed=ownerQuestionCreateSchema.parse(input),dependencies=[...new Set(parsed.dependencyIds)].sort();
  if(new Set(parsed.choices.map(choice=>choice.id)).size!==parsed.choices.length)throw new StoreError('Duplicate owner question choices');
  const identity=sha256(JSON.stringify([ref,provider.installationEpoch,parsed.operationId,parsed.workId,parsed.key,parsed.materialRef??null,dependencies]));
  return await this.transaction(async()=>{
   const prior=await this.store.db.get('SELECT id FROM owner_questions WHERE identity=$1',[identity]);if(prior)return await this.get(String(prior.id));
   const {key:_key,dependencyIds:_dependencies,context,...publicInput}=parsed,at=this.now();
   const question=ownerQuestionSchema.parse({...publicInput,id:randomUUID(),provider:ref,state:'open',revision:1,createdAt:at,updatedAt:at,messages:[{role:'assistant',text:parsed.prompt,createdAt:at}]});
   const record={question,context};if(!await provider.validate(record)||this.providers.get(providerKey(ref))!==provider)throw new StoreError('Owner question evidence or work changed',409);
   const json=this.encode(record,provider.installationEpoch);
   await this.store.db.run('INSERT INTO owner_questions(id,identity,created_at,updated_at,json) VALUES($1,$2,$3,$4,$5)',[question.id,identity,at,at,json]);
   await addEvidenceLinks(this.store.db,EVIDENCE_LINK_OWNER.ownerQuestion,question.id,EVIDENCE_LINK_TARGET.item,dependencies,EVIDENCE_LINK_ROLE.evidence,{ignore:false,createdAt:at});
   await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION,ASSISTANT_REVISION,OWNER_QUESTIONS_REVISION);
   return question;
  });
 }
 async get(id:string,access:OwnerQuestionAccess='read'):Promise<OwnerQuestion> {return structuredClone((await this.inspect(id,access)).record.question);}
 /** The installed provider alone can recover its own private provenance.
  * Use the same read-only validation and revision fence as public inspection. */
 async getForReassessment(id:string,installed:OwnerQuestionProvider):Promise<OwnerQuestionRecord>{
  const {record,provider}=await this.inspect(id,'reassessment');
  if(!provider||provider!==installed||record.question.state!=='open')throw new StoreError('Owner question changed',409);
  return structuredClone(record);
 }
 async page(args:{state?:OwnerQuestion['state']|OwnerQuestion['state'][];operationId?:string;operationIds?:string[];workId?:string;materialId?:string;limit?:number;cursor?:string}={},access:OwnerQuestionAccess='read'):Promise<OwnerQuestionPage> {
  const selected=z.object({state:z.union([ownerQuestionStateSchema,z.array(ownerQuestionStateSchema).min(1).max(7)]).optional(),operationId:z.string().max(512).optional(),operationIds:z.array(z.string().min(1).max(512)).min(1).max(100).optional(),workId:z.string().max(512).optional(),materialId:z.string().max(256).optional(),limit:z.number().int().min(1).max(100).default(30),cursor:z.string().max(1000).optional()}).strict().parse(args);
  const conditions:string[]=[],parameters:Array<string|readonly string[]>=[];
  if(selected.state!==undefined)conditions.push(`state=ANY($${parameters.push([selected.state].flat())}::text[])`);
  const columns={operationId:'operation_id',workId:'work_id',materialId:'material_id'};
  for(const field of ['operationId','workId','materialId'] as const)if(selected[field]!==undefined)
   conditions.push(`${columns[field]}=$${parameters.push(selected[field])}`);
  if(selected.operationIds)conditions.push(`operation_id=ANY($${parameters.push(selected.operationIds)}::text[])`);
  let cursor:{at:string;id:string}|undefined;
  if(selected.cursor)try{cursor=z.object({at:z.string().datetime({offset:true}),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(selected.cursor,'base64url').toString()));}catch{throw new StoreError('Invalid owner question cursor');}
  const checked=new Map<string,OwnerQuestionProvider|undefined>();
  const found:Array<{question:OwnerQuestion;cursor:{at:string;id:string}}>=[],states=selected.state===undefined?undefined:[selected.state].flat();
  // Validation can retire a candidate. Keep scanning its original order until
  // the requested page contains current matches, rather than reporting no pending work.
  while(found.length<=selected.limit){
   const where=[...conditions],args=[...parameters];
   if(cursor)where.push(`(updated_at,id)<($${args.push(cursor.at)},$${args.push(cursor.id)})`);
   const fetchSize=Math.max(30,selected.limit+1);
   const rows=await this.store.db.all<Row>(`SELECT id,identity,json::text AS json,updated_at FROM owner_questions
    ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY updated_at DESC,id DESC LIMIT $${args.length+1}`,[...args,fetchSize]);
   if(!rows.length)break;
   for(let offset=0;offset<rows.length&&found.length<=selected.limit;){
    const slice=rows.slice(offset,offset+(selected.limit+1-found.length));
    offset+=slice.length;
    const entries=slice.map(row=>{
     const decoded=this.decode(row);
     const provider=decoded.record.question.state==='superseded'?undefined:this.providers.get(providerKey(decoded.record.question.provider));
     return {row,decoded,provider,valid:true};
    });
    const groups=new Map<OwnerQuestionProvider,typeof entries>();
    for(const entry of entries){
     if(!entry.provider)continue;
     if(entry.provider.installationEpoch!==entry.decoded.stored.installationEpoch){entry.valid=false;continue;}
     if(entry.provider.validateMany){
      let list=groups.get(entry.provider);
      if(!list){list=[];groups.set(entry.provider,list);}
      list.push(entry);
     }
    }
    for(const [provider,list] of groups){
     const results=await provider.validateMany!(list.map(entry=>entry.decoded.record),access);
     for(let i=0;i<list.length;i++)list[i]!.valid=Boolean(results[i]);
    }
    for(const entry of entries){
     cursor={at:entry.row.updated_at.toISOString(),id:String(entry.row.id)};
     let question:OwnerQuestion;
     if(entry.provider){
      const ok=entry.provider.validateMany?entry.valid:(entry.valid&&await entry.provider.validate(entry.decoded.record,access));
      // Read paths must stay strictly read-only: project invalid questions as
      // superseded in memory without calling `this.supersede(id)` or retiring
      // associated declarations in the database.
      question=ok?structuredClone(entry.decoded.record.question):projectSupersededQuestion(entry.decoded.record.question);
     }else{
      question=structuredClone(entry.decoded.record.question);
     }
     checked.set(question.id,entry.provider);
     if(!states||states.includes(question.state))found.push({question,cursor});
     if(found.length>selected.limit)break;
    }
   }
   if(found.length>selected.limit||rows.length<fetchSize)break;
  }
  // Validation may have yielded to another transaction retiring linked evidence.
  const revisions=new Map((await this.store.db.all<{id:string;revision:number}>(
   "SELECT id,(json->>'revision')::bigint AS revision FROM owner_questions WHERE id=ANY($1::text[])",[found.map(f=>f.question.id)])).map(r=>[r.id,r.revision]));
  const visible=found.filter(({question})=>revisions.get(question.id)===question.revision&&
   (question.state==='superseded'||checked.get(question.id)===this.providers.get(providerKey(question.provider))));
  const page=visible.slice(0,selected.limit),last=page.at(-1);
  return {items:page.map(item=>item.question),nextCursor:visible.length>selected.limit&&last?Buffer.from(JSON.stringify(last.cursor)).toString('base64url'):null};
 }
 /** Remember which questions an unfiltered Ideas view actually contained, so a
  * later bulk dismissal cannot include a question created after that read even
  * when both share the same millisecond. Each read also records its exact set
  * under its view revision, so a dismissal from that view hides only that set.
  * Independent reads can share one millisecond watermark; the watermark-wide
  * fallback keeps only what every read displayed, so a later read cannot widen
  * the set a dismissal from a caller that cannot name its read may hide. */
 markSurfaced(watermark:number,viewRevision:string,items:ReadonlyArray<{id:string;revision:number}>):void{
  if(watermark<=0||!items.length)return;
  const exact=new Map(items.map(item=>[item.id,item.revision] as const));
  const prior=this.surfaces.get(watermark);
  const next=prior?new Map([...exact].flatMap(([id,revision])=>{
   const seen=prior.get(id);
   return seen===undefined?[]:[[id,Math.min(seen,revision)] as const];
  })):new Map(exact);
  this.surfaces.set(watermark,next);
  if(this.surfaces.size>64){
   let oldest=Infinity;
   for(const key of this.surfaces.keys())if(key<oldest)oldest=key;
   this.surfaces.delete(oldest);
  }
  this.surfaceViews.delete(viewRevision);
  this.surfaceViews.set(viewRevision,exact);
  if(this.surfaceViews.size>64){
   const oldest=this.surfaceViews.keys().next().value;
   if(oldest!==undefined)this.surfaceViews.delete(oldest);
  }
 }
 /** Ignore a single pending question and synchronously notify subscribers so
  * any waiting task can continue as an objective observation and settle. */
 async ignore(id:string,expectedRevision?:number):Promise<OwnerQuestion>{
  let resolved:{question:OwnerQuestion;providerContext?:unknown}|undefined;
  const result=await this.transaction(async()=>{
   const current=await this.currentForWrite(id);
   const q=current.record.question;
   if(q.state==='superseded')throw new StoreError('Owner question is superseded',409);
   if(expectedRevision!==undefined&&q.revision!==expectedRevision)throw new StoreError('Owner question changed; reload before ignoring',409);
   if(q.state==='ignored')return structuredClone(q);
   if(RESOLVED_STATES.has(q.state))throw new StoreError('Owner question is already resolved',409);
   const at=this.now();
   const value=structuredClone(current.record);
   value.question.state='ignored';
   value.question.revision++;
   value.question.updatedAt=at;
   delete value.question.continuationId;
   await this.save(value,current.stored.installationEpoch);
   resolved={question:structuredClone(value.question),providerContext:value.context};
   return resolved.question;
  });
  if(resolved)await this.invalidation.onQuestionResolved({question:resolved.question,resolution:'ignored',providerContext:resolved.providerContext});
  return result;
 }
 /** Resolve the pending questions a surface actually read as `ignored` and
  * synchronously wake their waiting tasks. A newer update or a question created
  * after that read stays pending. */
 async ignoreAll(upTo:number):Promise<number>{
  const resolved=await this.transaction(async()=>{
   const seen=this.surfaces.get(upTo);
   return seen?await this.resolveSeen(seen):[];
  });
  for(const item of resolved)await this.invalidation.onQuestionResolved({question:item.question,resolution:'ignored',providerContext:item.providerContext});
  return resolved.length;
 }
 /** Resolve exactly the questions one recorded view displayed as `ignored`. */
 async ignoreView(viewRevision:string):Promise<number>{
  const resolved=await this.transaction(async()=>{
   const seen=this.surfaceViews.get(viewRevision);
   return seen?await this.resolveSeen(seen):[];
  });
  for(const item of resolved)await this.invalidation.onQuestionResolved({question:item.question,resolution:'ignored',providerContext:item.providerContext});
  return resolved.length;
 }
 /** Resolve pending questions matching a deterministic predicate (for example,
  * identity questions auto-resolved after confirming OwnerIdentity or shadowed
  * cross-source duplicates), then synchronously emit resolution events. */
 async resolveWhere(predicate:(question:OwnerQuestion)=>boolean|Promise<boolean>,resolution:Exclude<OwnerQuestionResolution,'answered'>='ignored'):Promise<number>{
  const resolved=await this.transaction(async()=>{
   const at=this.now();
   const items:Array<{question:OwnerQuestion;providerContext?:unknown}>=[];
   let cursor:string|undefined;
   do{
    const page=await this.page({state:['open','deferred'],limit:100,cursor},'write');
    for(const question of page.items){
     if(!await predicate(question))continue;
     const value=this.decode(await this.row(question.id));
     if(!['open','deferred'].includes(value.record.question.state))continue;
     const providerContext=value.record.context;
     value.record.question.state=resolution;
     value.record.question.revision++;
     value.record.question.updatedAt=at;
     delete value.record.question.continuationId;
     await this.save(value.record,value.stored.installationEpoch);
     items.push({question:structuredClone(value.record.question),providerContext});
    }
    cursor=page.nextCursor??undefined;
   }while(cursor);
   return items;
  });
  for(const item of resolved)await this.invalidation.onQuestionResolved({question:item.question,resolution,providerContext:item.providerContext});
  return resolved.length;
 }
 private async resolveSeen(seen:ReadonlyMap<string,number>):Promise<Array<{question:OwnerQuestion;providerContext?:unknown}>>{
  const at=this.now();
  const items:Array<{question:OwnerQuestion;providerContext?:unknown}>=[];
  let cursor:string|undefined;
  do{
   const page=await this.page({state:['open','deferred'],limit:100,cursor},'write');
   for(const question of page.items){
    const revision=seen.get(question.id);
    if(revision===undefined||question.revision>revision)continue;
    const value=this.decode(await this.row(question.id));
    if(!['open','deferred'].includes(value.record.question.state)||value.record.question.revision>revision)continue;
    value.record.question.state='ignored';
    value.record.question.revision++;
    value.record.question.updatedAt=at;
    delete value.record.question.continuationId;
    await this.save(value.record,value.stored.installationEpoch);
    items.push({question:structuredClone(value.record.question),providerContext:value.record.context});
   }
   cursor=page.nextCursor??undefined;
  }while(cursor);
  return items;
 }
 /** Retire private prose in the same transaction as a dependency/work withdrawal. */
 async supersede(id:string,guard?:{provider:OwnerQuestionProviderRef;operationId:string;expectedRevision:number}){
  let resolved:{question:OwnerQuestion;providerContext?:unknown}|undefined;
  await this.transaction(async()=>{
   const value=this.decode(await this.row(id));
   if(guard){
    const q=value.record.question,provider=this.providers.get(providerKey(guard.provider));
    if(!provider||providerKey(q.provider)!==providerKey(guard.provider)||provider.installationEpoch!==value.stored.installationEpoch||
      q.state!=='open'||q.revision!==guard.expectedRevision||q.operationId!==guard.operationId||q.continuationId||
      q.messages.some(message=>message.role==='user')||!await provider.validate(value.record,'reassessment')||this.providers.get(providerKey(guard.provider))!==provider)
     throw new StoreError('Owner question changed during reassessment',409);
   }
   if(value.record.question.state==='superseded')return;
   const providerContext=value.record.context;
   value.record.question.state='superseded';
   value.record.question.revision++;
   value.record.question.updatedAt=this.now();
   delete value.record.question.continuationId;
   await this.save(value.record,value.stored.installationEpoch);
   resolved={question:structuredClone(value.record.question),providerContext};
  });
  if(resolved)await this.invalidation.onQuestionResolved({question:resolved.question,resolution:'superseded',providerContext:resolved.providerContext});
 }
 private async receipt(id:string,reply:OwnerQuestionReply,hash:string){const prior=await this.store.db.get('SELECT request_hash FROM owner_question_replies WHERE question_id=$1 AND request_id=$2',[id,reply.requestId]);if(prior&&prior.request_hash!==hash)throw new StoreError('Owner reply request ID was reused with different content',409);return Boolean(prior);}
 reply(id:string,raw:OwnerQuestionReply):Promise<OwnerQuestion>{
  const reply=ownerQuestionReplySchema.parse(raw),hash=sha256(JSON.stringify(reply)),key=JSON.stringify([id,reply.requestId]);
  const active=this.pending.get(key);if(active){if(active.hash!==hash)return Promise.reject(new StoreError('Owner reply request ID was reused with different content',409));return active.work;}
  const work=this.performReply(id,reply,hash);this.pending.set(key,{hash,work});void work.finally(()=>this.pending.delete(key)).catch(()=>{});return work;
 }
 private async performReply(id:string,reply:OwnerQuestionReply,hash:string):Promise<OwnerQuestion>{
  if(await this.receipt(id,reply,hash))return await this.get(id);
  const initial=await this.currentForWrite(id),record=structuredClone(initial.record),provider=initial.provider;
  if(record.question.state==='superseded')throw new StoreError('Owner question is superseded',409);
  if(!provider)throw new StoreError('Owner question provider unavailable',409);
  if(RESOLVED_STATES.has(record.question.state)||record.question.revision!==reply.expectedRevision)throw new StoreError('Owner question changed; reload before answering',409);
  const resolved:ResolvedOwnerQuestionReply={...reply};
  if(reply.choiceId){const choice=record.question.choices.find(choice=>choice.id===reply.choiceId);if(!choice)throw new StoreError('Owner question choice is no longer available',409);resolved.answer=choice.answer;}
  const prepared:OwnerQuestionAnswer|undefined=reply.action==='defer'?undefined:ownerQuestionAnswerSchema.parse(await provider.answer(record,resolved));
  // Preparation may await a model; recheck before entering the transaction and again before writes.
  await this.currentForWrite(id);
  let emitted:{question:OwnerQuestion;resolution:OwnerQuestionResolution;continuationId?:string;providerContext?:unknown}|undefined;
  const saved=await this.transaction(async()=>{
   if(await this.receipt(id,reply,hash))return await this.get(id);
   const current=await this.currentForWrite(id);
   if(current.record.question.state==='superseded'||current.record.question.revision!==reply.expectedRevision||current.provider!==provider||current.stored.installationEpoch!==provider.installationEpoch)throw new StoreError('Owner question changed while interpreting the answer',409);
   const value=structuredClone(current.record),question=value.question,at=this.now();
   let outcome=prepared;
   if(prepared){const committed=await provider.commit?.(value,resolved,prepared);if(committed!==undefined)outcome=ownerQuestionAnswerSchema.parse(committed);}
   question.updatedAt=at;question.revision++;
   if(reply.action==='defer'){question.state='deferred';question.messages.push({role:'user',text:moteText('稍后再说'),createdAt:at});}
   else {
    if(resolved.answer!==undefined)question.messages.push({role:'user',text:resolved.answer,createdAt:at});
    else if(reply.action==='unknown')question.messages.push({role:'user',text:moteText('我也不知道，结束这次追问'),createdAt:at});
    if(outcome!.kind==='followup'){question.state='open';question.prompt=outcome!.prompt;if(outcome!.choices!==undefined)question.choices=outcome!.choices;question.messages.push({role:'assistant',text:outcome!.prompt,createdAt:at});delete question.outcome;delete question.continuationId;}
    else if(outcome!.kind==='continued'){question.state='answered';question.continuationId=outcome!.continuationId;question.outcome=outcome!.outcome;}
    else {question.state='closed';question.outcome=outcome!.outcome;delete question.continuationId;}
   }
   const afterEffect=this.decode(await this.row(id));
   if(afterEffect.record.question.state==='superseded'||afterEffect.record.question.revision!==reply.expectedRevision)throw new StoreError('Owner question evidence changed during continuation',409);
   if(!await provider.validate(value)||this.providers.get(providerKey(value.question.provider))!==provider)throw new StoreError('Owner question continuation failed current validation',409);
   await this.save(value,current.stored.installationEpoch);
   await this.store.db.run('INSERT INTO owner_question_replies VALUES($1,$2,$3)',[id,reply.requestId,hash]);
   if(this.providers.get(providerKey(question.provider))!==provider)throw new StoreError('Owner question provider changed',409);
   const snapshot=structuredClone(question);
   if(snapshot.state==='answered'||snapshot.state==='closed'){
    emitted={question:snapshot,resolution:snapshot.state==='answered'?'answered':'ignored',continuationId:snapshot.continuationId,providerContext:value.context};
   }
   return snapshot;
  });
  if(emitted)await this.invalidation.onQuestionResolved(emitted);
  return saved;
 }
}

export interface OwnerQuestionRouteDependencies {
  readonly credential:(request:FastifyRequest)=>unknown;
  readonly modelAuthorization:Pick<ModelAuthorizationHost,'manual'>;
  readonly availableModelConnections:()=>ModelConnection[];
  readonly runWrite?:<T>(task:()=>Promise<T>)=>Promise<T>;
}

/** The owner-only list, detail and reply transport. Collector credentials and
 * ordinary device connections cannot read or answer. */
export function registerOwnerQuestionRoutes(app:FastifyInstance,questions:OwnerQuestions,dependencies:OwnerQuestionRouteDependencies){
  const owner=(request:FastifyRequest)=>{if(dependencies.credential(request))throw new StoreError('Owner access required',403);};
  const id=(params:unknown)=>z.object({id:z.string().uuid()}).parse(params).id;
  app.get('/api/owner-questions',async request=>{owner(request);return await questions.page(z.object({state:z.string().transform(value=>value.split(',')).pipe(z.array(ownerQuestionStateSchema).min(1).max(7)).optional(),operationId:z.string().max(512).optional(),operationIds:z.string().transform((value,ctx)=>{try{return JSON.parse(value);}catch{ctx.addIssue({code:z.ZodIssueCode.custom,message:'Invalid operation IDs'});return z.NEVER;}}).pipe(z.array(z.string().min(1).max(512)).min(1).max(100)).optional(),workId:z.string().max(512).optional(),materialId:z.string().max(256).optional(),limit:z.coerce.number().int().min(1).max(100).optional(),cursor:z.string().max(1000).optional()}).strict().parse(request.query));});
  app.get('/api/owner-questions/:id',async request=>{owner(request);return await questions.get(id(request.params));});
  app.post('/api/owner-questions/:id/ignore',{bodyLimit:1024},async request=>{
    owner(request);
    const questionId=id(request.params);
    const body=request.body&&typeof request.body==='object'?z.object({expectedRevision:z.number().int().positive().optional()}).strict().parse(request.body):{};
    const run=async()=>await questions.ignore(questionId,body.expectedRevision);
    return dependencies.runWrite?await dependencies.runWrite(run):await run();
  });
  app.post('/api/owner-questions/:id/reply',{bodyLimit:16384},async request=>{
    owner(request);
    const questionId=id(request.params),reply=ownerQuestionReplySchema.parse(request.body);
    const answer=async()=>reply.action==='defer'||reply.action==='unknown'?await questions.reply(questionId,reply):dependencies.modelAuthorization.manual('owner-reply:'+questionId+':'+reply.requestId,dependencies.availableModelConnections(),async ()=>await questions.reply(questionId,reply));
    return dependencies.runWrite?await dependencies.runWrite(answer):await answer();
  });
}
