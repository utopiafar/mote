import {asyncSome,asyncFilter} from './async-collections.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {moteConversationSourceId,ProviderFailure} from '@mote/shared';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {IDEAS_BASE_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import type {ExecutionStep} from './execution-engine.js';
import {lockEvidence} from './pg-evidence.js';

/** Host identities only. None of these values grants access to an original;
 * every consumer must also enforce its existing source and privacy authority. */
export type ModelConnection={id:string;fingerprint:string};
export type ModelDisclosure={sourceId:string};
/** The owner switch. `excludedSourceIds` is the only remaining scope: new
 * sources participate by default, and an excluded source can be re-included. */
export type ModelAuthorityView={revision:number;state:'off'|'on';excludedSourceIds:string[]};
type State=ModelAuthorityView&{lastStopRevision?:number;lastOperation?:string;lastCommand?:string;manualMemoryJobIds?:string[]};
export type AutomaticModelPurpose=`memory:${string}`|'memory'|'working'|'insight'|'activity'|'actions'|'image'|'file'|'embedding'|'semantic'|'integration'|'assistant';
type AutomaticWork={id:string;kind:'automatic';purpose:AutomaticModelPurpose;roots:string[];sourceIds:Set<string>;scopePending?:boolean};
type ManualWork={id:string;kind:'manual'|'probe';roots:string[];connections:ModelConnection[]};
type Work=AutomaticWork|ManualWork;
type StepIdentity=Pick<ExecutionStep,'id'|'operationId'|'kind'|'input'>;
type Authority={work:Work;admission?:State;controller:AbortController;disclosures:(readonly ModelDisclosure[]|(()=>readonly ModelDisclosure[]|Promise<readonly ModelDisclosure[]>))[]};
type Receipt={sourceId:string;eligible:boolean};
export type ReceiveListener=(identity:string,disclosure:ModelDisclosure,eligible:boolean)=>void|Promise<void>;

const MAX_IN_MEMORY=8192;
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isMemoryStepKind=(kind:string)=>kind==='memory.batch'||kind==='memory.input'||kind==='memory.topics'||kind==='memory.phase'||kind.startsWith('memory.phase.');
const isBatchStepKind=(kind:string)=>kind==='batch.item'||kind==='batch.reduce';
const sourceIdsSchema=z.array(z.string().min(1).max(256)).max(1000);
const command=z.object({
  revision:z.number().int().nonnegative(),
  operationId:z.string().uuid(),
  action:z.enum(['on','off','stop','exclude']),
  excludedSourceIds:sourceIdsSchema.optional(),
}).strict().superRefine((value,ctx)=>{
  if(value.action==='exclude'){if(value.excludedSourceIds===undefined)ctx.addIssue({code:z.ZodIssueCode.custom,path:['excludedSourceIds'],message:'An exclusion command requires the excluded source list'});}
  else if(value.excludedSourceIds!==undefined)ctx.addIssue({code:z.ZodIssueCode.custom,path:['excludedSourceIds'],message:'Excluded sources are only accepted with the exclusion command'});
});
const same=(a:unknown,b:unknown)=>JSON.stringify(a)===JSON.stringify(b);
export const BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS=60000;
const pending=()=>new ProviderFailure({category:'blocked',code:'background_model_authorization_required',executionStarted:false,admissionWaiting:true,retryAfterMs:BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS},'Background model processing needs owner authorization');

function putBounded<K,V>(map:Map<K,V>,key:K,value:V,max=MAX_IN_MEMORY){
  if(!map.has(key)&&map.size>=max){const oldest=map.keys().next().value;if(oldest!==undefined)map.delete(oldest);}
  map.set(key,value);
}

/** One durable owner switch (`background_model_authorization`) plus lightweight
 * in-memory active-work fencing. No receipt/lineage/work/step ledger tables. */
export class BackgroundModelAuthorization {
  private readonly context=new AsyncLocalStorage<Authority|undefined>();
  private readonly stepContext=new AsyncLocalStorage<{id:string;active:boolean;authority?:Authority}>();
  private readonly active=new Set<Authority>();
  private readonly works=new Map<string,Work>();
  private readonly stepWorks=new Map<string,string>();
  private readonly receipts=new Map<string,Receipt>();
  private readonly lineage=new Map<string,string[]>();
  private readonly claims=new Map<string,string>();
  private readonly receiveListeners=new Map<string,ReceiveListener>();
  private closed=false;
  private stopBatches?:()=>void|Promise<void>;

  bindBatchStop(stop:()=>void|Promise<void>){
    if(this.stopBatches)throw Error('Batch stop is already installed');
    this.stopBatches=stop;
    return ()=>{if(this.stopBatches===stop)this.stopBatches=undefined;};
  }
  onReceive(key:string,listener:ReceiveListener){
    this.receiveListeners.set(key,listener);
    return ()=>{if(this.receiveListeners.get(key)===listener)this.receiveListeners.delete(key);};
  }
  constructor(private readonly store:Store,private readonly available:()=>ModelConnection[]){
  }
  private async state(lock:boolean|'share'=false):Promise<State>{
    if(this.closed)throw pending();
    const initial:State={revision:0,state:'on',excludedSourceIds:[]};
    const read=()=>this.store.db.get<{value:string}>("SELECT value FROM runtime_state WHERE key='background-model-authorization'"+(lock==='share'?' FOR SHARE':lock?' FOR UPDATE':''));
    let row=await read();
    if(lock&&!row){
      await this.store.db.run("INSERT INTO runtime_state(key,value) VALUES ('background-model-authorization',$1) ON CONFLICT DO NOTHING",[JSON.stringify(initial)]);
      row=await read();
    }
    if(this.closed||lock&&!row)throw pending();
    return row?JSON.parse(row.value):initial;
  }
  async view():Promise<ModelAuthorityView>{
    const {revision,state,excludedSourceIds}=await this.state();
    return {revision,state,excludedSourceIds};
  }
  /** A completed batch may still have an unpublished automatic review. Off
   * drains it. Stop invalidates the admission, even if the switch reopened. */
  async reviewAuthority(revision:number|undefined,batchId?:string){
    if(!this.store.db.inTransaction)throw Error('Review publication requires a transaction');
    const state=await this.state('share'),excluded=new Set(state.excludedSourceIds);
    const withdrawn=!!batchId&&excluded.size>0&&[...await this.batchSourceIds(batchId)].some(id=>excluded.has(id));
    return {stopped:(state.lastStopRevision??0)>(revision??0),excluded,withdrawn,current:state.state==='on'&&revision===state.revision};
  }
  private put<V>(cache:Map<string,V>,key:string,value:V){
    this.store.db.stage(cache,key,value,()=>putBounded(cache,key,value));
  }
  private remove<V>(cache:Map<string,V>,key:string){
    this.store.db.stage(cache,key,undefined,()=>{cache.delete(key);});
  }
  async command(raw:unknown){
    const input=command.parse(raw),encoded=JSON.stringify(input);
    await this.store.db.transaction(async tx=>{
      const state=await this.state(true);
      if(state.lastOperation===input.operationId){if(state.lastCommand!==encoded)throw new StoreError('Authorization operation was already used for a different request',409);return state;}
      if(state.revision!==input.revision)throw new StoreError('Model authorization changed; reload before continuing',409);
      const reopening=input.action==='on'&&state.state!=='on';
      if(input.action==='on')state.state='on';
      else if(input.action==='off'||input.action==='stop')state.state='off';
      else state.excludedSourceIds=[...input.excludedSourceIds!];
      state.revision++;
      // Off drains admitted work. Stop also invalidates publications already
      // in flight, even across a subsequent on command.
      if(input.action==='stop')state.lastStopRevision=state.revision;
      state.lastOperation=input.operationId;state.lastCommand=encoded;
      const json=JSON.stringify(state);
      await this.store.db.run("UPDATE runtime_state SET value=$1,updated_at=now() WHERE key='background-model-authorization'",[json]);
      await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION);
      if(input.action==='stop')await this.stopBatches?.();
      tx.afterCommit(async()=>{
        // Wake deferred admissions after releasing the policy lock. The
        // executor rechecks source eligibility before any dispatch.
        if(reopening)await this.wakeAdmissions();
        if(input.action==='stop')for(const authority of this.active)if(authority.work.kind==='automatic')authority.controller.abort(pending());
        if(input.action==='exclude')await this.revalidateActive();
      });
      return state;
    });
    return await this.view();
  }
  /** Original intake notification inside the receive transaction. Notifies
   * in-process listeners (e.g. AssistantChangeFeed) without persisting a
   * formal receipt ledger table. */
  async receive(identity:string,disclosure:ModelDisclosure,eligible=true){
    if(!this.store.db.inTransaction)throw Error('Model receipt requires the original receive transaction');
    if(!identity||identity.length>2048)throw Error('Invalid original receipt identity');
    if(!this.store.db.cached(this.receipts,identity))this.put(this.receipts,identity,{sourceId:disclosure.sourceId,eligible});
    for(const listener of this.receiveListeners.values())await listener(identity,disclosure,eligible);
  }
  /** Validates a due routine occurrence against `assistant_routines` and the
   * owner switch without writing a formal receipt table. */
  async receiveRoutineOccurrence(ruleId:string,revision:number,scheduledAt:string){
    if(!this.store.db.inTransaction)throw Error('Routine receipt requires the occurrence transaction');
    const row=await this.store.db.get(`SELECT 1 FROM assistant_routines r JOIN assistant_routine_occurrences o
      ON o.rule_id=r.id AND o.revision=r.revision AND o.scheduled_at=r.next_due
      WHERE r.id=$1 AND r.revision=$2 AND r.enabled AND r.next_due=$3 AND o.task_id IS NULL
       AND (r.json->>'delivery') IS DISTINCT FROM 'reminder'`,[ruleId,revision,scheduledAt]);
    if(!row||!Number.isFinite(Date.parse(scheduledAt))||Date.parse(scheduledAt)>Date.now()||(await this.state()).state!=='on')throw pending();
    const identity=routineModelIdentity(ruleId,revision,scheduledAt);
    await this.receive(identity,{sourceId:'mote.routines'});
    return identity;
  }
  /** Lightweight in-memory lineage hint for derived projections within the
   * current process. Published only on commit. */
  derive(identity:string,originals:readonly string[]){
    if(this.closed)throw pending();
    if(!this.store.db.inTransaction)throw Error('Model lineage requires the publication transaction');
    const roots=[...new Set(originals.flatMap(original=>this.roots(original)))].sort();
    if(!roots.length)return;
    const prior=this.store.db.cached(this.lineage,identity);
    if(prior){if(!same(prior,roots))throw new StoreError('Published model authorization lineage changed',409);return;}
    this.put(this.lineage,identity,roots);
  }
  roots(identity:string):string[]{
    if(this.closed)throw pending();
    const derived=this.store.db.cached(this.lineage,identity);
    if(derived?.length)return [...derived];
    return identity?[identity]:[];
  }
  /** Resolve just this decision's unreceipted captures in one snapshot.
   * A subsequent admission or publication always consults the live policy. */
  private async inspectRoots(roots:readonly string[],state?:State,collect=false){
    const sources=new Set<string>(),denied=new Set<string>(),excluded=new Set(state?.excludedSourceIds);
    const captures=new Map<string,string[]>(),routines:string[]=[];
    const bind=(root:string,sourceId?:string)=>{
      if(!sourceId)return;
      sources.add(sourceId);
      if(excluded.has(sourceId))denied.add(root);
    };
    for(const root of roots){
      const receipt=this.store.db.cached(this.receipts,root);
      if(receipt&&!receipt.eligible)denied.add(root);
      if(root.startsWith('routine:')&&state)routines.push(root);
      if(!collect&&!excluded.size)continue;
      if(receipt){bind(root,receipt.sourceId);continue;}
      if(root.startsWith('source:')){
        try{const parsed=JSON.parse(root.slice(7));if(Array.isArray(parsed)&&typeof parsed[0]==='string')bind(root,parsed[0]);}catch{}
      }else if(root.startsWith('conversation-turn:'))bind(root,moteConversationSourceId);
      else if(root.startsWith('routine:'))bind(root,'mote.routines');
      else{
        const id=root.startsWith('capture:')?root.slice(8):UUID_RE.test(root)?root:undefined;
        if(id){const list=captures.get(id)??[];list.push(root);captures.set(id,list);}
      }
    }
    if(captures.size){
      const rows=await this.store.db.all<{id:string;source_id:string}>(`SELECT id,coalesce(source_id,'device:'||device_id) AS source_id
        FROM items WHERE id=ANY($1) AND fingerprint IS NOT NULL AND deleted_at IS NULL`,[[...captures.keys()]]);
      for(const row of rows)for(const root of captures.get(row.id)!)bind(root,row.source_id);
    }
    if(routines.length){
      const rows=await this.store.db.all<{receipt:string}>(`SELECT o.receipt FROM assistant_routine_occurrences o
        JOIN assistant_routines r ON r.id=o.rule_id AND r.revision=o.revision AND r.enabled WHERE o.receipt=ANY($1)`,[routines]);
      const live=new Set(rows.map(row=>row.receipt));
      for(const root of routines)if(!live.has(root))denied.add(root);
    }
    return {sources,denied};
  }
  async deniedOriginal(identity:string):Promise<boolean>{
    const state=await this.state(),roots=this.roots(identity);
    return state.state!=='on'||!roots.length||(await this.inspectRoots(roots,state)).denied.size>0;
  }
  private async claimAlive(workId:string):Promise<boolean>{
    if(workId.startsWith('batch:')){
      return Boolean(await this.store.db.get("SELECT 1 FROM jobs WHERE kind IN ('batch.item','batch.reduce') AND (input->>'batchId')=$1 LIMIT 1",[workId.slice('batch:'.length)]));
    }
    if(workId.startsWith('automatic-memory:')){
      return Boolean(await this.store.db.get('SELECT 1 FROM memory_jobs WHERE id=$1',[workId.slice('automatic-memory:'.length)]));
    }
    return true;
  }
  private async hasActiveClaim(purpose:AutomaticModelPurpose,root:string):Promise<boolean>{
    const key=purpose+'\0'+root,workId=this.store.db.cached(this.claims,key);
    if(!workId)return false;
    if(await this.claimAlive(workId))return true;
    this.remove(this.claims,key);
    this.remove(this.works,workId);
    return false;
  }
  async freshTriggers(identities:readonly string[],purpose:AutomaticModelPurpose):Promise<string[]>{
    const state=await this.state();if(state.state!=='on')return [];
    const roots=[...new Set(identities.flatMap(identity=>this.roots(identity)))];
    const {denied}=await this.inspectRoots(roots,state);
    return (await asyncFilter(roots,async root=>!denied.has(root)&&!await this.hasActiveClaim(purpose,root))).sort();
  }
  automaticTriggers(id:string,purpose:AutomaticModelPurpose):readonly string[]|undefined{
    const work=this.store.db.cached(this.works,id);if(!work)return;
    if(work.kind!=='automatic'||work.purpose!==purpose)throw new StoreError('Model operation has a different purpose',409);
    return [...work.roots];
  }
  private async batchSourceIds(batchId:string):Promise<Set<string>>{
    const sources=new Set<string>();
    if(!batchId)return sources;
    const rows=await this.store.db.all(`SELECT DISTINCT coalesce(c.source_id,'device:'||c.device_id) AS source_id
      FROM evidence_links t JOIN items c ON c.id=t.target_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE t.owner_type='task' AND t.target_type IN ('item','capture') AND t.role='evidence' AND t.owner_id=$1`,[batchId]);
    for(const row of rows)if(row.source_id)sources.add(String(row.source_id));
    return sources;
  }
  private async persistedStepWork(step:StepIdentity):Promise<Work|undefined>{
    const input=step.input as Record<string,unknown>;
    if(isBatchStepKind(step.kind)){
      const rootRow=await this.store.db.get("SELECT (input->>'batchId') AS batch_id FROM jobs WHERE operation_id=$1 AND kind IN ('batch.item','batch.reduce') ORDER BY created_at,queue_seq LIMIT 1",[step.operationId]);
      const batchId=String(rootRow?.batch_id??input.batchId??'');
      const workId='batch:'+batchId;
      if(input.automatic===true)return {id:workId,kind:'automatic',purpose:'assistant',roots:[],sourceIds:await this.batchSourceIds(batchId)};
      if(input.automatic===false)return {id:workId,kind:'manual',roots:[],connections:this.available()};
      return undefined;
    }
    if(isMemoryStepKind(step.kind)&&step.operationId.startsWith('memory:')){
      const jobId=step.operationId.slice('memory:'.length);
      const row=await this.store.db.get('SELECT json::text FROM memory_jobs WHERE id=$1',[jobId]);
      if(!row)return undefined;
      if((await this.state()).manualMemoryJobIds?.includes(jobId))return {id:'owner-memory:'+jobId,kind:'manual',roots:[step.operationId],connections:this.available()};
      try{
        const job=JSON.parse(String(row.json)) as {automatic?:boolean;automaticGrant?:{sourceId:string};automaticGrants?:{sourceId:string}[];evidenceIds?:string[];originKey?:string;importJobId?:string};
        const grants=[...(job.automaticGrants??[]),...(job.automaticGrant?[job.automaticGrant]:[])];
        if(grants.length||job.automatic===true||job.importJobId?.startsWith('lifecycle:')){
          const sourceIds=new Set<string>(grants.map(grant=>grant.sourceId));
          if(job.originKey?.startsWith('mote-chat:'))sourceIds.add(moteConversationSourceId);
          for(const sourceId of (await this.inspectRoots(job.evidenceIds??[],undefined,true)).sources)sourceIds.add(sourceId);
          return {id:'automatic-memory:'+jobId,kind:'automatic',purpose:'memory',roots:[],sourceIds};
        }
        return {id:'owner-memory:'+jobId,kind:'manual',roots:[step.operationId],connections:this.available()};
      }catch{return undefined;}
    }
    if(step.operationId.startsWith('query:')){
      return {id:'owner-query:'+step.operationId.slice('query:'.length),kind:'manual',roots:[step.operationId],connections:this.available()};
    }
    if(step.kind==='imports.prepare'||step.kind==='imports.commit'){
      // An import row is created before the owner starts the phase. Only
      // recover a grant recorded for this exact operation and generation.
      if(typeof input.jobId!=='string'||step.operationId!=='import:'+input.jobId||step.kind!=='imports.'+input.phase)return;
      const grant=await this.store.db.get(`SELECT FROM jobs WHERE id=$1 AND operation_id=$2 AND kind=$3 AND active
        AND payload_json->>'ownerOperationId'=operation_id`,[step.id,step.operationId,step.kind]);
      if(grant)return {id:'owner-step:'+step.operationId,kind:'manual',roots:[step.operationId],connections:this.available()};
      return;
    }
    const binding=await this.store.db.get<{automatic_model_sources:string[]|null;automatic_model_scope_pending:boolean|null}>(
      'SELECT automatic_model_sources,automatic_model_scope_pending FROM jobs WHERE id=$1 AND operation_id=$2 AND kind=$3',[step.id,step.operationId,step.kind]);
    if(binding?.automatic_model_sources){
      return {id:'automatic-step:'+step.id,kind:'automatic',purpose:'working',roots:[],sourceIds:new Set(binding.automatic_model_sources),scopePending:binding.automatic_model_scope_pending===true};
    }
    return undefined;
  }
  private async hasPersistedOwnerIntent(id:string,identity?:string):Promise<boolean>{

    if(identity!==undefined){
      const captureId=identity.startsWith('capture:')?identity.slice(8):identity;
      return Boolean(await this.store.db.get("SELECT 1 FROM file_control_state WHERE kind='media_model_intent' AND content_text=$1 AND item_id=$2",[id,captureId]));
    }
    return Boolean(await this.store.db.get("SELECT 1 FROM file_control_state WHERE kind='media_model_intent' AND content_text=$1",[id]));
  }
  async workState(id:string):Promise<'missing'|'current'|'revoked'>{
    if(this.closed)return 'revoked';
    const work=this.store.db.cached(this.works,id);
    if(work){try{await this.assert(work);return 'current';}catch{return 'revoked';}}
    if(id.startsWith('owner-')||id.startsWith('onboarding:')||id.startsWith('model-probe:')||id.startsWith('generated-manual:')||await this.hasPersistedOwnerIntent(id))return 'current';
    if(id.startsWith('batch:')){
      const batchId=id.slice('batch:'.length);
      const row=await this.store.db.get("SELECT (input->'automatic') AS automatic,state FROM jobs WHERE kind IN ('batch.item','batch.reduce') AND (input->>'batchId')=$1 LIMIT 1",[batchId]);
      if(!row)return 'missing';
      if(Number(row.automatic)===1){
        if(row.state==='cancelled')return 'revoked';
        const excluded=new Set((await this.state()).excludedSourceIds);
        if([...await this.batchSourceIds(batchId)].some(sourceId=>excluded.has(sourceId)))return 'revoked';
      }
      return 'current';
    }
    return 'missing';
  }
  private save(work:Work){this.put(this.works,work.id,work);return work;}
  private async saved(id:string):Promise<Work|undefined>{
    if(this.closed)throw pending();
    const existing=this.store.db.cached(this.works,id);
    if(existing)return existing;
    if(id.startsWith('owner-')||id.startsWith('onboarding:')||id.startsWith('model-probe:')||id.startsWith('generated-manual:')||await this.hasPersistedOwnerIntent(id)){
      return this.save({id,kind:'manual',roots:[],connections:this.available()});
    }
    return undefined;
  }
  private async assert(work:Work,locked?:State):Promise<State|undefined>{
    if(this.closed)throw pending();
    if(work.kind==='automatic'){
      if(work.scopePending)throw pending();
      const state=locked??await this.state();
      const excluded=new Set(state.excludedSourceIds);
      if([...work.sourceIds].some(sourceId=>excluded.has(sourceId)))throw pending();
      if((await this.inspectRoots(work.roots,state)).denied.size)throw pending();
      return state;
    }
  }
  private async admit(work:Work){
    const state=work.kind==='automatic'?await this.state():undefined;
    if(state&&state.state!=='on')throw pending();
    await this.assert(work,state);
  }
  async automatic(id:string,identities:readonly string[],purpose:AutomaticModelPurpose='memory'){
    return await this.store.db.transaction(async tx=>{
      const roots=identities.flatMap(identity=>this.roots(identity));
      await lockEvidence(tx,['model-work:'+id,...roots.map(root=>'model-root:'+purpose+':'+root)]);
      return await this.claim(id,identities,purpose);
    });
  }
  private async claim(id:string,identities:readonly string[],purpose:AutomaticModelPurpose){
    const roots=[...new Set(identities.flatMap(identity=>this.roots(identity)))].sort();
    if(!identities.length||identities.some(identity=>!this.roots(identity).length))throw pending();
    let prior=this.store.db.cached(this.works,id);
    if(prior&&!await this.claimAlive(id)){this.remove(this.works,id);prior=undefined;}
    if(prior){
      if(prior.kind!=='automatic'||prior.purpose!==purpose||!same(prior.roots,roots))throw new StoreError('Model work authorization scope changed',409);
      await this.admit(prior);return id;
    }
    const state=await this.state();if(state.state!=='on')throw pending();
    const {sources,denied}=await this.inspectRoots(roots,state,true);
    if(denied.size)throw pending();
    if(await asyncSome(roots,async root=>await this.hasActiveClaim(purpose,root)))throw pending();
    const work:AutomaticWork={id,kind:'automatic',purpose,roots,sourceIds:sources};
    await this.assert(work);
    this.save(work);
    for(const root of roots)this.put(this.claims,purpose+'\0'+root,id);
    return id;
  }
  isAutomaticWorkActive(id:string):boolean{
    for(const authority of this.active)if(authority.work.id===id)return true;
    return false;
  }
  /** Release an inactive automatic work claim (for example when a failed
   * multi-item batch is split into single-item retries). Active in-flight
   * work is never released, and eligibility/exclusion rules still apply. */
  releaseAutomaticClaim(id:string):boolean{
    if(this.isAutomaticWorkActive(id))return false;
    const work=this.store.db.cached(this.works,id);
    if(work&&work.kind!=='automatic')return false;
    if(work)this.remove(this.works,id);
    for(const [key,owner] of this.claims)if(owner===id)this.remove(this.claims,key);
    return true;
  }
  async automaticCommand<T>(id:string,identities:readonly string[],purpose:AutomaticModelPurpose,task:()=>T|Promise<T>):Promise<T>{
    return await this.store.db.transaction(async()=>{
      await this.automatic(id,identities,purpose);
      return await this.authorizedCommand(id,task);
    },{maxRetries:0});
  }
  manual(id:string,kind:'manual'|'probe',identities:readonly string[]=[],connections=this.available()){
    const roots=[...new Set(identities)].sort(),prior=this.store.db.cached(this.works,id);
    if(prior){if(prior.kind!==kind||!same(prior.roots,roots))throw new StoreError('Manual model scope changed',409);return id;}
    this.save({id,kind,roots,connections:structuredClone(connections)});return id;
  }
  async manualCommand<T>(id:string,identities:readonly string[],connections:ModelConnection[],task:()=>T|Promise<T>):Promise<T>{
    return await this.store.db.transaction(async()=>{
      this.manual(id,'manual',identities,connections);
      return await this.authorizedCommand(id,task);
    },{maxRetries:0});
  }
  private async authorizedCommand<T>(id:string,task:()=>T|Promise<T>):Promise<T>{
    const work=this.store.db.cached(this.works,id);
    if(!work)throw pending();
    const authority:Authority={work,controller:new AbortController(),disclosures:[]};
    this.active.add(authority);
    try{
      return await this.context.run(authority,async()=>{
        await this.assert(work);
        const result=await task();
        authority.controller.signal.throwIfAborted();
        await this.assert(work);
        return result;
      });
    }finally{this.active.delete(authority);}
  }
  async run<T>(id:string,task:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal):Promise<T>{
    return await this.runAuthorized(id,task,signal,false);
  }
  private async runAuthorized<T>(id:string,task:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal|undefined,admitted:boolean,fallbackWork?:Work):Promise<T>{
    const work=await this.saved(id)??fallbackWork;if(!work)throw pending();
    const admission=await this.assert(work);
    if(admission&&admission.state!=='on'&&!admitted&&this.context.getStore()?.work.id!==id)throw pending();
    const step=this.stepContext.getStore();
    if(step&&!step.active)throw pending();
    if(step)this.bindStep(step.id,id);
    // Some deterministic handlers first acquire model work inside execute.
    // Its lifetime then belongs to the entire attempt, including grant.commit.
    const authority:Authority=step?.authority??{work,admission,controller:new AbortController(),disclosures:[]};
    if(authority.work!==work)throw pending();
    if(step)step.authority=authority;
    this.active.add(authority);
    const combined=AbortSignal.any([authority.controller.signal,...(signal?[signal]:[])]);
    try{return await this.context.run(authority,async()=>{
      combined.throwIfAborted();
      const value=await task(combined);
      // The executor has already committed under protectPublication. A
      // subsequent stop must not turn that receipt into a failed attempt.
      if(!fallbackWork){combined.throwIfAborted();await this.assertConnection(authority);}
      return value;
    });}
    finally{if(!step)this.active.delete(authority);}
  }
  private async assertConnection(authority:Authority,connection?:ModelConnection){
    if(authority.controller.signal.aborted)throw pending();
    const state=await this.assert(authority.work);
    if(authority.admission&&(state?.lastStopRevision??0)>authority.admission.revision)throw pending();
    if(authority.controller.signal.aborted)throw pending();
    if(authority.work.kind!=='automatic'&&connection&&authority.work.connections.length&&!authority.work.connections.some(c=>same(c,connection)))throw pending();
    return state;
  }
  async assertCurrent(connection?:ModelConnection){const authority=this.context.getStore();if(!authority)throw pending();await this.assertConnection(authority,connection);}
  async assertIntegrationAuthority(){
    const authority=this.context.getStore();if(!authority)throw pending();
    this.protectPublication(authority,await this.assertConnection(authority));
  }
  private protectPublication(authority:Authority,admission:State|undefined){
    const db=this.store.db;
    if(!db.inTransaction)return;
    db.assertAtCommit(()=>{if(this.closed||authority.controller.signal.aborted)throw pending();});
    if(authority.work.kind!=='automatic')return;
    // Read again after the writes. An exclude that won the race invalidates
    // the publication, otherwise the switch row stays locked through COMMIT.
    db.beforeCommit(async()=>{
      const latest=await this.state('share');
      if(!admission||(latest.lastStopRevision??0)>(authority.admission??admission).revision)throw pending();
      await this.assert(authority.work,latest);
      if(latest.excludedSourceIds.length)await this.assertDisclosures(authority,new Set(latest.excludedSourceIds));
    });
  }
  get currentId(){return this.context.getStore()?.work.id;}
  get currentKind(){return this.context.getStore()?.work.kind;}
  ownerIntent(identity:string):string|undefined{const work=this.context.getStore()?.work;return work?.kind==='manual'&&work.roots.includes(identity)?work.id:undefined;}
  async assertOwnerIntent(id:string,identity:string){
    const work=this.store.db.cached(this.works,id);
    if(work){
      if(work.kind!=='manual')throw pending();
      if(!work.roots.includes(identity)){
        if(!this.closed&&await this.hasPersistedOwnerIntent(id,identity))this.save({...work,roots:[...work.roots,identity]});
        else throw pending();
      }
      await this.assert(work);return;
    }
    if(!this.closed&&await this.hasPersistedOwnerIntent(id,identity)){
      this.save({id,kind:'manual',roots:[identity],connections:this.available()});
      return;
    }
    throw pending();
  }
  capture(connection?:ModelConnection){const authority=this.context.getStore();if(!authority)throw pending();return async ()=>await this.assertConnection(authority,connection);}
  private bindStep(stepId:string,id:string){
    const prior=this.store.db.cached(this.stepWorks,stepId);
    if(prior&&prior!==id)throw new StoreError('Execution step already has a different model authority',409);
    if(!prior){this.put(this.stepWorks,stepId,id);}
  }
  async stepAuthority(stepId:string){
    const existing=this.store.db.cached(this.stepWorks,stepId);
    if(existing&&this.store.db.cached(this.works,existing))return existing;

    const row=await this.store.db.get<{id:string;operation_id:string;kind:string;input:Record<string,unknown>}>('SELECT id,operation_id,kind,input FROM jobs WHERE id=$1',[stepId]);
    if(!row)return undefined;
    return (await this.resolveStepWork({id:row.id,operationId:row.operation_id,kind:row.kind,input:row.input}))?.work.id;
  }
  async inheritStep(parentId:string,childId:string){
    if(!this.store.db.inTransaction)throw Error('Dependent authority requires the publication transaction');
    const id=await this.stepAuthority(parentId),work=id?this.store.db.cached(this.works,id):undefined;
    if(!id||!work)throw pending();
    await this.assert(work);this.bindStep(childId,id);
  }
  async bindImportPhase(step:ExecutionStep,ownerRetry:boolean){
    if(!this.ownerIntent(step.operationId))return;
    if(!['imports.prepare','imports.commit'].includes(step.kind)||step.kind!=='imports.'+step.input.phase||
       step.operationId!=='import:'+step.input.jobId)throw new StoreError('Invalid import authority',409);
    await this.store.db.transaction(async tx=>{
      if(!await this.stepAuthority(step.id))await this.bindCurrentStep(step);
      else if(ownerRetry)await this.renewOwnerRetryAuthority(step);
      const result=await tx.run(`UPDATE jobs SET payload_json=coalesce(payload_json,'{}'::jsonb)
        ||jsonb_build_object('ownerOperationId',operation_id) WHERE id=$1 AND operation_id=$2 AND kind=$3`,
        [step.id,step.operationId,step.kind]);
      if(result.changes!==1)throw new StoreError('Import phase is no longer available',409);
    });
  }
  async bindCurrentStep(step:ExecutionStep){return await this.store.db.transaction(async ()=>await this.captureStep(step));}
  private async markMemoryOwnerRetry(operationId:string){
    if(!operationId.startsWith('memory:'))return;
    const jobId=operationId.slice('memory:'.length);
    const row=await this.store.db.get('SELECT json::text FROM memory_jobs WHERE id=$1',[jobId]);
    if(!row)return;
    let isAuto=false;
    try{
      const job=JSON.parse(String(row.json)) as {automatic?:boolean;automaticGrant?:unknown;automaticGrants?:unknown[];importJobId?:string};
      isAuto=Boolean(job.automatic===true||job.automaticGrant||job.automaticGrants?.length||job.importJobId?.startsWith('lifecycle:'));
    }catch{return;}
    if(!isAuto)return;
    const state=await this.state(true),list=state.manualMemoryJobIds??[];
    if(list.includes(jobId))return;
    state.manualMemoryJobIds=[...list.slice(-255),jobId];
    await this.store.db.run("UPDATE runtime_state SET value=$1,updated_at=now() WHERE key='background-model-authorization'",[JSON.stringify(state)]);
  }
  async renewOwnerRetryAuthority(step:ExecutionStep){
    const current=this.context.getStore()?.work;
    const memory=step.operationId.startsWith('memory:')&&(step.kind==='memory.batch'||step.kind==='memory.phase'||step.kind.startsWith('memory.phase.'));
    const importPhase=typeof step.input.jobId==='string'&&step.operationId==='import:'+step.input.jobId&&
      (step.input.phase==='prepare'||step.input.phase==='commit')&&step.kind==='imports.'+step.input.phase;
    const retryable=memory?['failed','blocked','waiting'].includes(step.state):
      importPhase&&['failed','blocked','waiting','cancelled','superseded'].includes(step.state);
    if(!this.store.db.inTransaction||current?.kind!=='manual'||!same(current.roots,[step.operationId])||!retryable)throw new StoreError('Owner retry authority is unavailable',409);
    const priorId=this.store.db.cached(this.stepWorks,step.id),prior=priorId?this.store.db.cached(this.works,priorId):undefined;
    if(prior?.kind==='manual'&&prior.id===current.id){if(memory)await this.markMemoryOwnerRetry(step.operationId);return;}
    if(prior?.kind==='manual'&&!same(prior.roots,current.roots)&&!(memory&&prior.roots.length===0))return;
    this.put(this.stepWorks,step.id,current.id);
    if(memory)await this.markMemoryOwnerRetry(step.operationId);
  }
  async captureStep(step:ExecutionStep,replay=false){
    const id=this.currentId;
    if(!id)return;
    if((step.kind==='imports.prepare'||step.kind==='imports.commit')&&!this.ownerIntent(step.operationId))return;
    const work=this.store.db.cached(this.works,id);
    const generic=work?.kind==='automatic'&&!isBatchStepKind(step.kind)&&!isMemoryStepKind(step.kind)&&!step.operationId.startsWith('query:')&&!step.operationId.startsWith('import:');
    if(!replay)this.bindStep(step.id,id);
    if(this.store.db.inTransaction&&generic){
      // Enqueue owns this row before linking the operation. Updating the
      // switch here would invert the tree -> switch lock order of publication.
      // NULL means no generic grant. Even an empty scope is still automatic.
      const saved=await this.store.db.run(`UPDATE jobs SET automatic_model_sources=$4,automatic_model_scope_pending=false
        WHERE id=$1 AND operation_id=$2 AND kind=$3 AND
          (automatic_model_sources IS NULL OR (automatic_model_scope_pending IS NOT TRUE AND automatic_model_sources=$4)
           OR (automatic_model_scope_pending AND cardinality($4::text[])>0 AND automatic_model_sources <@ $4))`,
        [step.id,step.operationId,step.kind,[...work.sourceIds].sort()]);
      if(saved.changes!==1)throw pending();
      if(replay)this.put(this.stepWorks,step.id,id);
    }
  }
  private async resolveStepWork(step:StepIdentity):Promise<{work:Work;inMemory:boolean}|undefined>{
    const id=this.store.db.cached(this.stepWorks,step.id);
    if(id){const work=this.store.db.cached(this.works,id);if(work)return {work,inMemory:true};}
    const persisted=await this.persistedStepWork(step);
    if(!persisted)return undefined;
    const saved=this.store.db.cached(this.works,persisted.id)??this.save(persisted);
    this.put(this.stepWorks,step.id,saved.id);
    return {work:saved,inMemory:false};
  }
  // A stopped provider and an unstarted child can report the same error.
  // Check the current attempt's marker in the write, even for a single wake.
  private async wakeAdmissions(id?:string){
    const result=await this.store.db.run(`UPDATE jobs SET available_at=0,model_admission_wait=false
      WHERE active AND state='waiting' AND model_admission_wait AND available_at>0
        AND error='background_model_authorization_required' AND ($1::text IS NULL OR id=$1)`,[id??null]);
    return result.changes>0;
  }
  async wakeAfterDeferral(step:ExecutionStep){
    const resolved=await this.resolveStepWork(step);
    if(resolved?.work.kind!=='automatic')return false;
    try{await this.admit(resolved.work);return this.wakeAdmissions(step.id);}
    catch(error){if(error instanceof ProviderFailure)return false;throw error;}
  }
  async assertStep(step:ExecutionStep){
    const resolved=await this.resolveStepWork(step);
    if(resolved)await this.assert(resolved.work);
  }
  async commitStep<T>(step:ExecutionStep,task:()=>T|Promise<T>):Promise<T>{
    const attempt=this.stepContext.getStore();
    if(!attempt?.active||attempt.id!==step.id)throw pending();
    const authority=attempt.authority;
    if(!authority){
      if(await this.resolveStepWork(step))throw pending();
      return this.context.run(undefined,task);
    }
    return this.context.run(authority,async()=>{
      const admission=await this.assertConnection(authority);
      const result=await task();
      if(this.store.db.inTransaction)this.protectPublication(authority,admission);
      else await this.assertConnection(authority);
      return result;
    });
  }
  async runStep<T>(step:ExecutionStep,task:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal):Promise<T>{
    const resolved=await this.resolveStepWork(step);
    const attempt:{id:string;active:boolean;authority?:Authority}={id:step.id,active:true};
    try{
      return await this.stepContext.run(attempt,async ()=>resolved
        ?await this.runAuthorized(resolved.work.id,task,signal,isBatchStepKind(step.kind),resolved.work)
        :this.context.run(undefined,async ()=>await task(signal)));
    }finally{attempt.active=false;if(attempt.authority)this.active.delete(attempt.authority);}
  }
  /** Automatic disclosure forbids currently excluded sources without doing
   * source lookups when no sources are excluded, while recording lazy checks
   * so a live exclude command can abort in-flight work touching that source. */
  async assertDisclosure(disclosures:readonly ModelDisclosure[]|(()=>readonly ModelDisclosure[]|Promise<readonly ModelDisclosure[]>)){
    const authority=this.context.getStore();if(!authority)throw pending();await this.assert(authority.work);
    if(authority.work.kind!=='automatic')return;
    const excluded=new Set((await this.state()).excludedSourceIds);
    if(excluded.size){
      const sources=typeof disclosures==='function'?await disclosures():disclosures;
      const latest=new Set((await this.state()).excludedSourceIds);
      if(sources.some(disclosure=>excluded.has(disclosure.sourceId)||latest.has(disclosure.sourceId)))throw pending();
      for(const disclosure of sources)authority.work.sourceIds.add(disclosure.sourceId);
      return;
    }
    if(authority.disclosures.length<64){
      authority.disclosures.push(disclosures);
      return;
    }
    // Fold checks beyond the deferred buffer directly into work.sourceIds
    // (bounded by distinct source count) so revalidateActive() never drops a source.
    const sources=typeof disclosures==='function'?await disclosures():disclosures;
    for(const disclosure of sources)authority.work.sourceIds.add(disclosure.sourceId);
  }
  async allowsDisclosure(disclosure:ModelDisclosure){try{await this.assertDisclosure([disclosure]);return true;}catch{return false;}}
  private async assertDisclosures(authority:Authority,excluded:Set<string>){
    if(authority.work.kind!=='automatic'||!excluded.size)return;
    // Keep deferred reads visible to a concurrent revalidation until they
    // have been resolved into the work's permanent source set.
    const checks=authority.disclosures.slice();
    for(const check of checks){
      const sources=typeof check==='function'?await check():check;
      for(const disclosure of sources){
        authority.work.sourceIds.add(disclosure.sourceId);
        if(excluded.has(disclosure.sourceId))throw pending();
      }
    }
    authority.disclosures=authority.disclosures.filter(check=>!checks.includes(check));
  }
  async revalidateActive(){
    const state=await this.state(),excluded=new Set(state.excludedSourceIds);
    for(const authority of this.active)try{
      await this.assert(authority.work,state);
      await this.assertDisclosures(authority,excluded);
    }catch(error){authority.controller.abort(error);}
  }
  close(){this.closed=true;for(const authority of this.active)authority.controller.abort();this.receiveListeners.clear();this.context.disable();this.stepContext.disable();}
}

/** Includes credential/header identity as a hash, never as persisted cleartext. */
export const modelConnection=(id:string,settings:unknown):ModelConnection=>({id,fingerprint:sha256(JSON.stringify(settings))});
export const manualModelOperation=()=>`manual-model:${randomUUID()}`;
export const routineModelIdentity=(ruleId:string,revision:number,scheduledAt:string)=>'routine:'+JSON.stringify([ruleId,revision,scheduledAt]);
