import {randomUUID} from 'node:crypto';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {z} from 'zod';
import {ownerQuestionProviderRefSchema,ownerQuestionReplySchema,ownerQuestionSchema,ownerQuestionStateSchema,type OwnerQuestion,type OwnerQuestionPage,type OwnerQuestionProviderRef,type OwnerQuestionReply} from '@mote/shared';
import type {ModelConnection} from './background-model-authorization.js';
import type {ModelAuthorizationHost} from './model-authorization-host.js';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import {installSchemaPlan} from './schema-installation.js';
import {ownerQuestionsSchemaInstallation} from './owner-questions-schema.js';
import {decodeMemoryPrivate,encodeMemoryPrivate} from './plugins/memory-private-storage.js';
import {moteText} from './i18n.js';
import {ownerQuestionAnswerSchema,ownerQuestionCreateSchema,ownerQuestionProviderInstallationSchema,type OwnerQuestionAnswer,type OwnerQuestionCreate,type OwnerQuestionProvider,type OwnerQuestionRecord,type ResolvedOwnerQuestionReply} from './owner-question-contract.js';

type PrivatePayload={title:string;prompt:string;reason?:string;evidence:OwnerQuestion['evidence'];choices:OwnerQuestion['choices'];messages:OwnerQuestion['messages'];outcome?:string;context?:unknown};
type StoredQuestion=Omit<OwnerQuestion,'title'|'prompt'|'reason'|'evidence'|'choices'|'messages'|'outcome'>&{installationEpoch:string;private?:string};
type Row={id:string;identity:string;json:string;updated_at?:string};
const providerKey=(ref:OwnerQuestionProviderRef)=>JSON.stringify([ref.id,ref.version]);
/** In-memory obsolete projection for strictly read-only GET/page inspection.
 * Never mutates SQLite or triggers retirement of stored declarations on read. */
function projectObsoleteQuestion(question:OwnerQuestion):OwnerQuestion {
 const {reason:_reason,outcome:_outcome,continuationId:_continuationId,...rest}=question;
 return {...rest,state:'obsolete',title:'',prompt:'',evidence:[],choices:[],messages:[]};
}

/** Durable owner questions never occupy an executor/model slot while awaiting a reply.
 * Semantic decisions and continuation writes belong to exact installed providers. */
export class OwnerQuestions {
 private providers=new Map<string,OwnerQuestionProvider>();
 private providerEpoch=0;
 private pending=new Map<string,{hash:string;work:Promise<OwnerQuestion>}>();
 private readonly surfaces=new Map<number,Map<string,number>>();
 private readonly surfaceViews=new Map<string,Map<string,number>>();
 constructor(private store:Store,private now=()=>new Date().toISOString()){
  const db=store.db;
  installSchemaPlan(db,[ownerQuestionsSchemaInstallation]);
  retireLegacyOwnerQuestionSurfaces(store);
  const retire=(id:string,pendingOnly=false)=>`UPDATE owner_questions SET json=json_set(json_remove(json,'$.private','$.continuationId'),'$.state','obsolete','$.revision',json_extract(json,'$.revision')+1),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE ${pendingOnly?"json_extract(json,'$.state') IN ('open','deferred')":"json_extract(json,'$.state')!='obsolete'"} AND id IN (SELECT question_id FROM owner_question_dependencies WHERE evidence_id=${id});`;
  db.exec(`CREATE TRIGGER IF NOT EXISTS owner_question_original_deleted BEFORE DELETE ON captures BEGIN ${retire('old.id')} END;`);
  for(const [table,event,condition] of [['file_chunks','BEFORE DELETE',''],['material_evidence','AFTER UPDATE OF invalidated',' WHEN new.invalidated=1']] as const){
   if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table))db.exec(`DROP TRIGGER IF EXISTS owner_question_${table}_retired; CREATE TRIGGER owner_question_${table}_retired ${event} ON ${table}${condition} BEGIN ${retire(table==='material_evidence'?'new.id':'old.id',table==='material_evidence')} END;`);
  }
  if(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='material_heads'").get())db.exec(`CREATE TRIGGER IF NOT EXISTS owner_question_material_deleted BEFORE DELETE ON material_heads BEGIN
   UPDATE owner_questions SET json=json_set(json_remove(json,'$.private','$.continuationId'),'$.state','obsolete','$.revision',json_extract(json,'$.revision')+1),updated_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE json_extract(json,'$.state')!='obsolete' AND json_extract(json,'$.materialId')=old.id;
  END;`);
 }
 authorityEpoch():number{return this.providerEpoch;}
 register(provider:OwnerQuestionProvider){
  ownerQuestionProviderInstallationSchema.parse({id:provider.id,version:provider.version,installationEpoch:provider.installationEpoch});
  if(typeof provider.validate!=='function'||typeof provider.answer!=='function'||provider.commit!==undefined&&typeof provider.commit!=='function')throw new StoreError('Invalid owner question provider');
  const key=providerKey(provider);if(this.providers.has(key))throw new StoreError('Owner question provider already installed',409);
  this.providers.set(key,provider);this.providerEpoch++;return()=>{if(this.providers.get(key)===provider){this.providers.delete(key);this.providerEpoch++;}};
 }
 private transaction<T>(run:()=>T):T{const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');try{const result=run();if(own)db.exec('COMMIT');return result;}catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}}
 private row(id:string):Row{const row=this.store.db.prepare('SELECT id,identity,json FROM owner_questions WHERE id=?').get(id) as Row|undefined;if(!row)throw new StoreError('Owner question not found',404);return row;}
 private decode(row:Row):{record:OwnerQuestionRecord;stored:StoredQuestion}{
  const stored=JSON.parse(row.json) as StoredQuestion,{private:encoded,installationEpoch:_epoch,...metadata}=stored;
  const payload=encoded?decodeMemoryPrivate<PrivatePayload>(this.store,encoded):undefined;
  const question=ownerQuestionSchema.parse({...metadata,title:payload?.title??'',prompt:payload?.prompt??'',evidence:payload?.evidence??[],choices:payload?.choices??[],messages:payload?.messages??[],...(payload?.reason!==undefined?{reason:payload.reason}:{}),...(payload?.outcome!==undefined?{outcome:payload.outcome}:{}),updatedAt:stored.state==='obsolete'?(row.updated_at??String(this.store.db.prepare('SELECT updated_at FROM owner_questions WHERE id=?').get(row.id)!.updated_at)):metadata.updatedAt});
  return {record:{question,context:payload?.context},stored};
 }
 private encode(record:OwnerQuestionRecord,installationEpoch:string):string{
  const {title,prompt,reason,evidence,choices,messages,outcome,...metadata}=ownerQuestionSchema.parse(record.question);
  return JSON.stringify({...metadata,installationEpoch,...(metadata.state==='obsolete'?{}:{private:encodeMemoryPrivate(this.store,{title,prompt,reason,evidence,choices,messages,outcome,context:record.context})})});
 }
 private save(record:OwnerQuestionRecord,installationEpoch:string){
  const json=this.encode(record,installationEpoch);
  this.store.db.prepare('UPDATE owner_questions SET json=?,updated_at=? WHERE id=?').run(json,record.question.updatedAt,record.question.id);
 }
 /** Strictly read-only inspection: never writes `obsolete` to SQLite or fires
  * declaration-retirement triggers. Callers mutating state use `currentForWrite`. */
 private inspect(id:string):{record:OwnerQuestionRecord;stored:StoredQuestion;provider?:OwnerQuestionProvider}{
  const value=this.decode(this.row(id)),provider=this.providers.get(providerKey(value.record.question.provider));
  if(value.record.question.state==='obsolete')return {...value};
  // An absent plugin is temporarily unavailable. A replaced install cannot accept old questions.
  if(provider&&(provider.installationEpoch!==value.stored.installationEpoch||!provider.validate(value.record))){
   return {record:{question:projectObsoleteQuestion(value.record.question),context:undefined},stored:value.stored};
  }
  return {...value,provider};
 }
 /** Write-path validation used by `reply()`. Persists `obsolete` when invalid. */
 private currentForWrite(id:string):{record:OwnerQuestionRecord;stored:StoredQuestion;provider?:OwnerQuestionProvider}{
  const value=this.decode(this.row(id)),provider=this.providers.get(providerKey(value.record.question.provider));
  if(value.record.question.state==='obsolete')return {...value};
  if(provider&&(provider.installationEpoch!==value.stored.installationEpoch||!provider.validate(value.record))){this.obsolete(id);return this.inspect(id);}
  return {...value,provider};
 }
 create(ref:OwnerQuestionProviderRef,input:OwnerQuestionCreate):OwnerQuestion {
  ref=ownerQuestionProviderRefSchema.parse({id:ref.id,version:ref.version});const provider=this.providers.get(providerKey(ref));if(!provider)throw new StoreError('Owner question provider unavailable',409);
  const parsed=ownerQuestionCreateSchema.parse(input),dependencies=[...new Set(parsed.dependencyIds)].sort();
  if(new Set(parsed.choices.map(choice=>choice.id)).size!==parsed.choices.length)throw new StoreError('Duplicate owner question choices');
  const identity=sha256(JSON.stringify([ref,provider.installationEpoch,parsed.operationId,parsed.workId,parsed.key,parsed.materialRef??null,dependencies]));
  return this.transaction(()=>{
   const prior=this.store.db.prepare('SELECT id FROM owner_questions WHERE identity=?').get(identity);if(prior)return this.get(String(prior.id));
   const {key:_key,dependencyIds:_dependencies,context,...publicInput}=parsed,at=this.now();
   const question=ownerQuestionSchema.parse({...publicInput,id:randomUUID(),provider:ref,state:'open',revision:1,createdAt:at,updatedAt:at,messages:[{role:'assistant',text:parsed.prompt,createdAt:at}]});
   const record={question,context};if(!provider.validate(record))throw new StoreError('Owner question evidence or work changed',409);
   const json=this.encode(record,provider.installationEpoch);
   this.store.db.prepare('INSERT INTO owner_questions VALUES(?,?,?,?,?)').run(question.id,identity,at,at,json);
   for(const dependency of dependencies)this.store.db.prepare('INSERT INTO owner_question_dependencies VALUES(?,?)').run(question.id,dependency);
   return question;
  });
 }
 get(id:string):OwnerQuestion {return structuredClone(this.inspect(id).record.question);}
 page(args:{state?:OwnerQuestion['state']|OwnerQuestion['state'][];operationId?:string;operationIds?:string[];workId?:string;materialId?:string;limit?:number;cursor?:string}={}):OwnerQuestionPage {
  const selected=z.object({state:z.union([ownerQuestionStateSchema,z.array(ownerQuestionStateSchema).min(1).max(5)]).optional(),operationId:z.string().max(512).optional(),operationIds:z.array(z.string().min(1).max(512)).min(1).max(100).optional(),workId:z.string().max(512).optional(),materialId:z.string().max(256).optional(),limit:z.number().int().min(1).max(100).default(30),cursor:z.string().max(1000).optional()}).strict().parse(args);
  const conditions:string[]=[],parameters:(string|number)[]=[];
  if(selected.state!==undefined){const states=[selected.state].flat();conditions.push(`json_extract(json,'$.state') IN (${states.map(()=>'?').join(',')})`);parameters.push(...states);}
  for(const field of ['operationId','workId','materialId'] as const)if(selected[field]!==undefined){conditions.push(`json_extract(json,'$.${field}')=?`);parameters.push(selected[field]!);}
  if(selected.operationIds){conditions.push("json_extract(json,'$.operationId') IN (SELECT value FROM json_each(?))");parameters.push(JSON.stringify([...new Set(selected.operationIds)]));}
  let cursor:{at:string;id:string}|undefined;
  if(selected.cursor)try{cursor=z.object({at:z.string().datetime({offset:true}),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(selected.cursor,'base64url').toString()));}catch{throw new StoreError('Invalid owner question cursor');}
  const found:Array<{question:OwnerQuestion;cursor:{at:string;id:string}}>=[],states=selected.state===undefined?undefined:[selected.state].flat();
  // Validation can retire a candidate. Keep scanning its original order until
  // the requested page contains current matches, rather than reporting no pending work.
  while(found.length<=selected.limit){
   const where=[...conditions,...cursor?['(updated_at<? OR (updated_at=? AND id<?))']:[]];
   const fetchSize=Math.max(30,selected.limit+1);
   const rows=this.store.db.prepare(`SELECT id,identity,json,updated_at FROM owner_questions ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY updated_at DESC,id DESC LIMIT ?`).all(...parameters,...cursor?[cursor.at,cursor.at,cursor.id]:[],fetchSize) as (Row&{updated_at:string})[];
   if(!rows.length)break;
   for(let offset=0;offset<rows.length&&found.length<=selected.limit;){
    const slice=rows.slice(offset,offset+(selected.limit+1-found.length));
    offset+=slice.length;
    const entries=slice.map(row=>{
     const decoded=this.decode(row);
     const provider=decoded.record.question.state==='obsolete'?undefined:this.providers.get(providerKey(decoded.record.question.provider));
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
     const results=provider.validateMany!(list.map(entry=>entry.decoded.record));
     for(let i=0;i<list.length;i++)list[i]!.valid=Boolean(results[i]);
    }
    for(const entry of entries){
     cursor={at:String(entry.row.updated_at),id:String(entry.row.id)};
     let question:OwnerQuestion;
     if(entry.provider){
      const ok=entry.provider.validateMany?entry.valid:(entry.valid&&entry.provider.validate(entry.decoded.record));
      // Read paths must stay strictly read-only: project invalid questions as
      // obsolete in memory without calling `this.obsolete(id)` or retiring
      // associated declarations in SQLite.
      question=ok?structuredClone(entry.decoded.record.question):projectObsoleteQuestion(entry.decoded.record.question);
     }else{
      question=structuredClone(entry.decoded.record.question);
     }
     if(!states||states.includes(question.state))found.push({question,cursor});
     if(found.length>selected.limit)break;
    }
   }
   if(found.length>selected.limit||rows.length<fetchSize)break;
  }
  const page=found.slice(0,selected.limit),last=page.at(-1);
  return {items:page.map(item=>item.question),nextCursor:found.length>selected.limit&&last?Buffer.from(JSON.stringify(last.cursor)).toString('base64url'):null};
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
 /** Hide the pending questions a surface actually read without answering them,
  * so their work still waits for an answer in its own context. A newer update
  * or a question created after that read stays. */
 ignoreAll(upTo:number):number{
  return this.transaction(()=>{
   const seen=this.surfaces.get(upTo);
   return seen?this.ignoreSeen(seen):0;
  });
 }
 /** Hide exactly the questions one recorded view displayed. */
 ignoreView(viewRevision:string):number{
  return this.transaction(()=>{
   const seen=this.surfaceViews.get(viewRevision);
   return seen?this.ignoreSeen(seen):0;
  });
 }
 /** Hide pending questions that match a deterministic predicate (for example,
  * identity questions resolved after confirming Central OwnerIdentity or
  * shadowed cross-source duplicates). Keeps original work intact and auditable. */
 ignoreWhere(predicate:(question:OwnerQuestion)=>boolean):number{
  return this.transaction(()=>{
   const at=this.now();
   let ignored=0,cursor:string|undefined;
   do{
    const page=this.page({state:['open','deferred'],limit:100,cursor});
    for(const question of page.items){
     if(question.ignoredAt||!predicate(question))continue;
     const value=this.decode(this.row(question.id));
     if(value.record.question.ignoredAt)continue;
     value.record.question.ignoredAt=at;
     value.record.question.revision++;
     value.record.question.updatedAt=at;
     this.save(value.record,value.stored.installationEpoch);
     ignored++;
    }
    cursor=page.nextCursor??undefined;
   }while(cursor);
   return ignored;
  });
 }
 private ignoreSeen(seen:ReadonlyMap<string,number>):number{
  const at=this.now();
  let ignored=0,cursor:string|undefined;
  do{
   const page=this.page({state:['open','deferred'],limit:100,cursor});
   for(const question of page.items){
    if(question.ignoredAt)continue;
    const revision=seen.get(question.id);
    if(revision===undefined||question.revision>revision)continue;
    const value=this.decode(this.row(question.id));
    if(value.record.question.ignoredAt||value.record.question.revision>revision)continue;
    value.record.question.ignoredAt=at;
    value.record.question.revision++;
    value.record.question.updatedAt=at;
    this.save(value.record,value.stored.installationEpoch);
    ignored++;
   }
   cursor=page.nextCursor??undefined;
  }while(cursor);
  return ignored;
 }
 /** Retire private prose in the same transaction as a dependency/work withdrawal. */
 obsolete(id:string){return this.transaction(()=>{const value=this.decode(this.row(id));if(value.record.question.state==='obsolete')return;value.record.question.state='obsolete';value.record.question.revision++;value.record.question.updatedAt=this.now();delete value.record.question.continuationId;this.save(value.record,value.stored.installationEpoch);});}
 private receipt(id:string,reply:OwnerQuestionReply,hash:string){const prior=this.store.db.prepare('SELECT request_hash FROM owner_question_replies WHERE question_id=? AND request_id=?').get(id,reply.requestId);if(prior&&prior.request_hash!==hash)throw new StoreError('Owner reply request ID was reused with different content',409);return Boolean(prior);}
 reply(id:string,raw:OwnerQuestionReply):Promise<OwnerQuestion>{
  const reply=ownerQuestionReplySchema.parse(raw),hash=sha256(JSON.stringify(reply)),key=JSON.stringify([id,reply.requestId]);
  const active=this.pending.get(key);if(active){if(active.hash!==hash)return Promise.reject(new StoreError('Owner reply request ID was reused with different content',409));return active.work;}
  const work=this.performReply(id,reply,hash);this.pending.set(key,{hash,work});void work.finally(()=>this.pending.delete(key)).catch(()=>{});return work;
 }
 private async performReply(id:string,reply:OwnerQuestionReply,hash:string):Promise<OwnerQuestion>{
  if(this.receipt(id,reply,hash))return this.get(id);
  const initial=this.currentForWrite(id),record=structuredClone(initial.record),provider=initial.provider;
  if(record.question.state==='obsolete')throw new StoreError('Owner question is obsolete',409);
  if(!provider)throw new StoreError('Owner question provider unavailable',409);
  if(record.question.state==='answered'||record.question.revision!==reply.expectedRevision)throw new StoreError('Owner question changed; reload before answering',409);
  const resolved:ResolvedOwnerQuestionReply={...reply};
  if(reply.choiceId){const choice=record.question.choices.find(choice=>choice.id===reply.choiceId);if(!choice)throw new StoreError('Owner question choice is no longer available',409);resolved.answer=choice.answer;}
  const prepared:OwnerQuestionAnswer|undefined=reply.action==='defer'?undefined:ownerQuestionAnswerSchema.parse(await provider.answer(record,resolved));
  // Preparation may await a model; recheck before entering the transaction and again before writes.
  this.currentForWrite(id);
  return this.transaction(()=>{
   if(this.receipt(id,reply,hash))return this.get(id);
   const current=this.currentForWrite(id);
   if(current.record.question.state==='obsolete'||current.record.question.revision!==reply.expectedRevision||current.provider!==provider||current.stored.installationEpoch!==provider.installationEpoch)throw new StoreError('Owner question changed while interpreting the answer',409);
   const value=structuredClone(current.record),question=value.question,at=this.now();
   let outcome=prepared;
   if(prepared){const committed=provider.commit?.(value,resolved,prepared);if(committed!==undefined)outcome=ownerQuestionAnswerSchema.parse(committed);}
   question.updatedAt=at;question.revision++;
   if(reply.action==='defer'){question.state='deferred';question.messages.push({role:'user',text:moteText('稍后再说'),createdAt:at});}
   else {
    if(resolved.answer!==undefined)question.messages.push({role:'user',text:resolved.answer,createdAt:at});
    else if(reply.action==='unknown')question.messages.push({role:'user',text:moteText('我也不知道，结束这次追问'),createdAt:at});
    if(outcome!.kind==='followup'){question.state='open';question.prompt=outcome!.prompt;if(outcome!.choices!==undefined)question.choices=outcome!.choices;question.messages.push({role:'assistant',text:outcome!.prompt,createdAt:at});delete question.outcome;delete question.continuationId;}
    else if(outcome!.kind==='continued'){question.state='answered';question.continuationId=outcome!.continuationId;question.outcome=outcome!.outcome;}
    else {question.state='closed';question.outcome=outcome!.outcome;delete question.continuationId;}
   }
   const afterEffect=this.decode(this.row(id));
   if(afterEffect.record.question.state==='obsolete'||afterEffect.record.question.revision!==reply.expectedRevision)throw new StoreError('Owner question evidence changed during continuation',409);
   if(!provider.validate(value))throw new StoreError('Owner question continuation failed current validation',409);
   this.save(value,current.stored.installationEpoch);
   this.store.db.prepare('INSERT INTO owner_question_replies VALUES(?,?,?)').run(id,reply.requestId,hash);
   return structuredClone(question);
  });
 }
}

const LEGACY_OWNER_QUESTION_SURFACE_TABLES=['owner_question_surface_views','owner_question_surfaces'] as const;

/** Idempotently drop retired Ideas surface-cache tables on vault upgrade. */
export function retireLegacyOwnerQuestionSurfaces(store:Store){
 const db=store.db;
 const names=JSON.stringify(LEGACY_OWNER_QUESTION_SURFACE_TABLES);
 const inspect=()=>({
  existing:new Set(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN (SELECT value FROM json_each(?))").all(names).map(row=>String(row.name))),
  hasMeters:Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='storage_ledger_meters'").get())
   &&Boolean(db.prepare('SELECT 1 FROM storage_ledger_meters WHERE name IN (SELECT value FROM json_each(?)) LIMIT 1').get(names)),
 });
 const initial=inspect();
 if(!initial.existing.size&&!initial.hasMeters)return;
 const own=!db.isTransaction,needSecureDelete=initial.existing.size>0&&own;
 const previousSecureDelete=needSecureDelete?Number((db.prepare('PRAGMA secure_delete').get() as {secure_delete?:number}|undefined)?.secure_delete??0):1;
 try{
  if(needSecureDelete&&!previousSecureDelete)db.exec('PRAGMA secure_delete=ON');
  if(own)db.exec('BEGIN IMMEDIATE');
  // Re-check under the writer lock so concurrent vault opens remain idempotent.
  const live=inspect();
  for(const table of LEGACY_OWNER_QUESTION_SURFACE_TABLES){
   if(!live.existing.has(table))continue;
   db.exec(`DELETE FROM ${table}`);
   db.exec(`DROP TABLE IF EXISTS ${table}`);
  }
  if(live.hasMeters)db.prepare('DELETE FROM storage_ledger_meters WHERE name IN (SELECT value FROM json_each(?))').run(names);
  if(own)db.exec('COMMIT');
 }catch(error){
  if(own&&db.isTransaction)db.exec('ROLLBACK');
  throw error;
 }finally{
  if(needSecureDelete&&!previousSecureDelete)db.exec('PRAGMA secure_delete=OFF');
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
  app.get('/api/owner-questions',async request=>{owner(request);return questions.page(z.object({state:z.string().transform(value=>value.split(',')).pipe(z.array(ownerQuestionStateSchema).min(1).max(5)).optional(),operationId:z.string().max(512).optional(),operationIds:z.string().transform((value,ctx)=>{try{return JSON.parse(value);}catch{ctx.addIssue({code:z.ZodIssueCode.custom,message:'Invalid operation IDs'});return z.NEVER;}}).pipe(z.array(z.string().min(1).max(512)).min(1).max(100)).optional(),workId:z.string().max(512).optional(),materialId:z.string().max(256).optional(),limit:z.coerce.number().int().min(1).max(100).optional(),cursor:z.string().max(1000).optional()}).strict().parse(request.query));});
  app.get('/api/owner-questions/:id',async request=>{owner(request);return questions.get(id(request.params));});
  app.post('/api/owner-questions/:id/reply',{bodyLimit:16384},async request=>{
    owner(request);
    const questionId=id(request.params),reply=ownerQuestionReplySchema.parse(request.body);
    const answer=async()=>reply.action==='defer'||reply.action==='unknown'?questions.reply(questionId,reply):dependencies.modelAuthorization.manual('owner-reply:'+questionId+':'+reply.requestId,dependencies.availableModelConnections(),()=>questions.reply(questionId,reply));
    return dependencies.runWrite?dependencies.runWrite(answer):answer();
  });
}
