import {AsyncLocalStorage} from 'node:async_hooks';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {moteConversationSourceId,ProviderFailure} from '@mote/shared';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import type {ExecutionStep} from './execution-engine.js';
import {installSchemaPlan} from './schema-installation.js';
import {backgroundModelAuthorizationSchemaInstallation} from './background-model-authorization-schema.js';

/** Host identities only. None of these values grants access to an original;
 * every consumer must also enforce its existing source and privacy authority. */
export type ModelConnection={id:string;fingerprint:string};
export type ModelDisclosure={sourceId:string};
/** The owner switch. `excludedSourceIds` is the only remaining scope: new
 * sources participate by default, and an excluded source can be re-included. */
export type ModelAuthorityView={revision:number;state:'off'|'on';excludedSourceIds:string[]};
type State=ModelAuthorityView&{lastOperation?:string;lastCommand?:string};
export type AutomaticModelPurpose=`memory:${string}`|'memory'|'working'|'insight'|'activity'|'actions'|'image'|'file'|'embedding'|'semantic'|'integration'|'assistant';
type AutomaticWork={id:string;kind:'automatic';purpose:AutomaticModelPurpose;roots:string[];sourceIds:Set<string>};
type ManualWork={id:string;kind:'manual'|'probe';roots:string[];connections:ModelConnection[]};
type Work=AutomaticWork|ManualWork;
type Authority={work:Work;controller:AbortController;disclosures:(readonly ModelDisclosure[]|(()=>readonly ModelDisclosure[]))[]};
type Receipt={sourceId:string;eligible:boolean};
export type ReceiveListener=(identity:string,disclosure:ModelDisclosure,eligible:boolean)=>void;

const MAX_IN_MEMORY=8192;
const UUID_RE=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STEP_OVERRIDES_KEY='background_model_step_overrides';
const isMemoryStepKind=(kind:string)=>kind==='memory.batch'||kind==='memory.input'||kind==='memory.topics'||kind.startsWith('memory.phase.');
const isBatchStepKind=(kind:string)=>kind==='batch.item'||kind==='batch.reduce';
const isBuiltinManualStep=(step:{kind:string;operationId:string})=>step.operationId.startsWith('query:');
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
  private readonly stepContext=new AsyncLocalStorage<string>();
  private readonly active=new Set<Authority>();
  private readonly works=new Map<string,Work>();
  private readonly stepWorks=new Map<string,string>();
  private readonly receipts=new Map<string,Receipt>();
  private readonly lineage=new Map<string,string[]>();
  private readonly claims=new Map<string,string>();
  private readonly receiveListeners=new Map<string,ReceiveListener>();
  private closed=false;
  private stopBatches?:()=>void;

  bindBatchStop(stop:()=>void){
    if(this.stopBatches)throw Error('Batch stop is already installed');
    this.stopBatches=stop;
    return ()=>{if(this.stopBatches===stop)this.stopBatches=undefined;};
  }
  onReceive(key:string,listener:ReceiveListener){
    this.receiveListeners.set(key,listener);
    return ()=>{if(this.receiveListeners.get(key)===listener)this.receiveListeners.delete(key);};
  }
  constructor(private readonly store:Store,private readonly available:()=>ModelConnection[]){
    installSchemaPlan(store.db,[backgroundModelAuthorizationSchemaInstallation]);
  }
  private hasTable(name:string){
    return Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
  }
  private state():State{if(this.closed)throw pending();return JSON.parse(String(this.store.db.prepare('SELECT json FROM background_model_authorization WHERE id=1').get()!.json));}
  view():ModelAuthorityView{const {lastOperation:_,lastCommand:__,...view}=this.state();return view;}
  private transaction<T>(write:()=>T):T{const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');try{const result=write();if(own)db.exec('COMMIT');return result;}catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}}
  command(raw:unknown){
    const input=command.parse(raw),encoded=JSON.stringify(input);
    this.transaction(()=>{
      const state=this.state();
      if(state.lastOperation===input.operationId){if(state.lastCommand!==encoded)throw new StoreError('Authorization operation was already used for a different request',409);return state;}
      if(state.revision!==input.revision)throw new StoreError('Model authorization changed; reload before continuing',409);
      if(input.action==='on')state.state='on';
      else if(input.action==='off'||input.action==='stop')state.state='off';
      else state.excludedSourceIds=[...input.excludedSourceIds!];
      state.revision++;state.lastOperation=input.operationId;state.lastCommand=encoded;
      const json=JSON.stringify(state);
      this.store.db.prepare('UPDATE background_model_authorization SET json=? WHERE id=1').run(json);
      if(input.action==='stop')this.stopBatches?.();
      return state;
    });
    if(input.action==='stop')for(const authority of this.active)if(authority.work.kind==='automatic')authority.controller.abort(pending());
    if(input.action==='exclude')this.revalidateActive();
    return this.view();
  }
  /** Original intake notification inside the receive transaction. Notifies
   * in-process listeners (e.g. AssistantChangeFeed) without persisting a
   * formal receipt ledger table. */
  receive(identity:string,disclosure:ModelDisclosure,eligible=true){
    if(!this.store.db.isTransaction)throw Error('Model receipt requires the original receive transaction');
    if(!identity||identity.length>2048)throw Error('Invalid original receipt identity');
    if(!this.receipts.has(identity))putBounded(this.receipts,identity,{sourceId:disclosure.sourceId,eligible});
    for(const listener of this.receiveListeners.values())listener(identity,disclosure,eligible);
  }
  /** Validates a due routine occurrence against `assistant_routines` and the
   * owner switch without writing a formal receipt table. */
  receiveRoutineOccurrence(ruleId:string,revision:number,scheduledAt:string){
    if(!this.store.db.isTransaction)throw Error('Routine receipt requires the occurrence transaction');
    const row=this.store.db.prepare(`SELECT 1 FROM assistant_routines r JOIN assistant_routine_occurrences o
      ON o.rule_id=r.id AND o.revision=r.revision AND o.scheduled_at=r.next_due
      WHERE r.id=? AND r.revision=? AND r.enabled=1 AND r.next_due=? AND o.task_id IS NULL`).get(ruleId,revision,scheduledAt);
    if(!row||!Number.isFinite(Date.parse(scheduledAt))||Date.parse(scheduledAt)>Date.now()||this.state().state!=='on')throw pending();
    const identity=routineModelIdentity(ruleId,revision,scheduledAt);
    this.receive(identity,{sourceId:'mote.routines'});
    return identity;
  }
  /** Lightweight in-memory lineage hint for derived projections within the
   * current process. Never persisted to SQLite. */
  derive(identity:string,originals:readonly string[]){
    if(this.closed)throw pending();
    if(!this.store.db.isTransaction)throw Error('Model lineage requires the publication transaction');
    const roots=[...new Set(originals.flatMap(original=>this.roots(original)))].sort();
    if(!roots.length)return;
    const prior=this.lineage.get(identity);
    if(prior){if(!same(prior,roots))throw new StoreError('Published model authorization lineage changed',409);return;}
    putBounded(this.lineage,identity,roots);
  }
  roots(identity:string):string[]{
    if(this.closed)throw pending();
    const derived=this.lineage.get(identity);
    if(derived?.length)return [...derived];
    return identity?[identity]:[];
  }
  private sourceIdForRoot(root:string):string|undefined{
    const receipt=this.receipts.get(root);
    if(receipt)return receipt.sourceId;
    if(root.startsWith('source:')){
      try{const parsed=JSON.parse(root.slice(7));if(Array.isArray(parsed)&&typeof parsed[0]==='string')return parsed[0];}catch{}
      return undefined;
    }
    if(root.startsWith('conversation-turn:'))return moteConversationSourceId;
    if(root.startsWith('routine:'))return 'mote.routines';
    const captureId=root.startsWith('capture:')?root.slice(8):UUID_RE.test(root)?root:undefined;
    if(captureId&&this.hasTable('captures')){
      const row=this.store.db.prepare("SELECT coalesce(json_extract(json,'$.provenance.sourceId'),'device:'||device_id) AS source_id FROM captures WHERE id=?").get(captureId);
      if(row?.source_id)return String(row.source_id);
    }
    return undefined;
  }
  private resolveSourceIds(roots:readonly string[]):Set<string>{
    const sources=new Set<string>();
    for(const root of roots){
      const sourceId=this.sourceIdForRoot(root);
      if(sourceId)sources.add(sourceId);
    }
    return sources;
  }
  private eligible(identity:string,state=this.state()):boolean{
    const receipt=this.receipts.get(identity);
    if(receipt&&!receipt.eligible)return false;
    if(identity.startsWith('routine:')){
      if(!this.hasTable('assistant_routine_occurrences'))return false;
      return Boolean(this.store.db.prepare(`SELECT 1 FROM assistant_routine_occurrences o
        JOIN assistant_routines r ON r.id=o.rule_id AND r.revision=o.revision AND r.enabled=1 WHERE o.receipt=?`).get(identity));
    }
    const sourceId=this.sourceIdForRoot(identity);
    if(sourceId&&state.excludedSourceIds.includes(sourceId))return false;
    return true;
  }
  deniedOriginal(identity:string):boolean{
    const state=this.state(),roots=this.roots(identity);
    return state.state!=='on'||!roots.length||roots.some(root=>!this.eligible(root,state));
  }
  private claimAlive(workId:string):boolean{
    if(workId.startsWith('batch:')&&this.hasTable('execution_steps')){
      return Boolean(this.store.db.prepare("SELECT 1 FROM execution_steps WHERE kind IN ('batch.item','batch.reduce') AND json_extract(input,'$.batchId')=? LIMIT 1").get(workId.slice('batch:'.length)));
    }
    if(workId.startsWith('automatic-memory:')&&this.hasTable('memory_jobs')){
      return Boolean(this.store.db.prepare('SELECT 1 FROM memory_jobs WHERE id=?').get(workId.slice('automatic-memory:'.length)));
    }
    return true;
  }
  private hasActiveClaim(purpose:AutomaticModelPurpose,root:string):boolean{
    const key=purpose+'\0'+root,workId=this.claims.get(key);
    if(!workId)return false;
    if(this.claimAlive(workId))return true;
    this.claims.delete(key);
    this.works.delete(workId);
    return false;
  }
  freshTriggers(identities:readonly string[],purpose:AutomaticModelPurpose):string[]{
    const state=this.state();if(state.state!=='on')return [];
    return [...new Set(identities.flatMap(identity=>this.roots(identity)))].filter(root=>this.eligible(root,state)&&!this.hasActiveClaim(purpose,root)).sort();
  }
  automaticTriggers(id:string,purpose:AutomaticModelPurpose):readonly string[]|undefined{
    const work=this.works.get(id);if(!work)return;
    if(work.kind!=='automatic'||work.purpose!==purpose)throw new StoreError('Model operation has a different purpose',409);
    return [...work.roots];
  }
  private batchSourceIds(batchId:string):Set<string>{
    const sources=new Set<string>();
    if(!batchId||!this.hasTable('task_evidence')||!this.hasTable('captures'))return sources;
    const rows=this.store.db.prepare(`SELECT DISTINCT coalesce(json_extract(c.json,'$.provenance.sourceId'),'device:'||c.device_id) AS source_id
      FROM task_evidence t JOIN captures c ON c.id=t.evidence_id WHERE t.task_id=?`).all(batchId);
    for(const row of rows)if(row.source_id)sources.add(String(row.source_id));
    return sources;
  }
  private readStepOverrides():Record<string,string>{
    if(!this.hasTable('settings'))return {};
    const raw=this.store.db.prepare('SELECT value FROM settings WHERE key=?').get(STEP_OVERRIDES_KEY)?.value;
    if(typeof raw!=='string')return {};
    try{const parsed=JSON.parse(raw);return parsed&&typeof parsed==='object'&&!Array.isArray(parsed)?parsed:{};}catch{return {};}
  }
  private stepOverride(stepId:string):string|undefined{
    const value=this.readStepOverrides()[stepId];
    return value==='manual'||value==='automatic'||typeof value==='string'&&value.startsWith('batch:')?value:undefined;
  }
  private saveStepOverride(stepId:string,value:string){
    if(!this.hasTable('settings'))return;
    const overrides=this.readStepOverrides();
    if(this.hasTable('execution_steps')){
      const active=new Set(this.store.db.prepare("SELECT id FROM execution_steps WHERE state IN ('waiting','running','blocked','failed')").all().map(row=>String(row.id)));
      const exists=new Set(this.store.db.prepare('SELECT id FROM execution_steps').all().map(row=>String(row.id)));
      for(const [id,entry] of Object.entries(overrides)){
        if(id===stepId)continue;
        if(entry.startsWith('batch:')){if(!exists.has(id))delete overrides[id];}
        else if(!active.has(id))delete overrides[id];
      }
    }
    if(overrides[stepId]===value)return;
    overrides[stepId]=value;
    this.store.db.prepare('INSERT OR REPLACE INTO settings(key,value) VALUES(?,?)').run(STEP_OVERRIDES_KEY,JSON.stringify(overrides));
  }
  private isAutomaticMemoryJob(jobId:string):boolean{
    if(!this.hasTable('memory_jobs'))return false;
    const row=this.store.db.prepare('SELECT json FROM memory_jobs WHERE id=?').get(jobId);
    if(!row)return false;
    try{
      const job=JSON.parse(String(row.json)) as {automatic?:boolean;automaticGrant?:unknown;automaticGrants?:unknown[];importJobId?:string};
      return Boolean(job.automatic===true||job.automaticGrant||job.automaticGrants?.length||job.importJobId?.startsWith('lifecycle:'));
    }catch{return false;}
  }
  private persistedStepWork(step:ExecutionStep):Work|undefined{
    const input=step.input as Record<string,unknown>;
    const override=this.stepOverride(step.id);
    if(isBatchStepKind(step.kind)){
      const batchId=String(input.batchId??'');
      const workId=override?.startsWith('batch:')?override:'batch:'+batchId;
      const sourceBatchId=workId.slice('batch:'.length);
      if(input.automatic===true)return {id:workId,kind:'automatic',purpose:'assistant',roots:[],sourceIds:this.batchSourceIds(sourceBatchId)};
      if(input.automatic===false)return {id:workId,kind:'manual',roots:[],connections:this.available()};
      return undefined;
    }
    if(isMemoryStepKind(step.kind)&&step.operationId.startsWith('memory:')&&this.hasTable('memory_jobs')){
      const jobId=step.operationId.slice('memory:'.length);
      const row=this.store.db.prepare('SELECT json FROM memory_jobs WHERE id=?').get(jobId);
      if(!row)return undefined;
      if(override==='manual')return {id:'owner-memory:'+jobId,kind:'manual',roots:[step.operationId],connections:this.available()};
      try{
        const job=JSON.parse(String(row.json)) as {automatic?:boolean;automaticGrant?:{sourceId:string};automaticGrants?:{sourceId:string}[];evidenceIds?:string[];originKey?:string;importJobId?:string};
        const grants=[...(job.automaticGrants??[]),...(job.automaticGrant?[job.automaticGrant]:[])];
        if(grants.length||job.automatic===true||job.importJobId?.startsWith('lifecycle:')){
          const sourceIds=new Set<string>(grants.map(grant=>grant.sourceId));
          if(job.originKey?.startsWith('mote-chat:'))sourceIds.add(moteConversationSourceId);
          for(const sourceId of this.resolveSourceIds(job.evidenceIds??[]))sourceIds.add(sourceId);
          return {id:'automatic-memory:'+jobId,kind:'automatic',purpose:'memory',roots:[],sourceIds};
        }
        return {id:'owner-memory:'+jobId,kind:'manual',roots:[step.operationId],connections:this.available()};
      }catch{return undefined;}
    }
    if(step.operationId.startsWith('query:')){
      return {id:'owner-query:'+step.operationId.slice('query:'.length),kind:'manual',roots:[step.operationId],connections:this.available()};
    }
    if((step.kind==='imports.prepare'||step.kind==='imports.commit')&&override==='manual'){
      return {id:'owner-step:'+step.operationId,kind:'manual',roots:[step.operationId],connections:this.available()};
    }
    if(override==='automatic')return {id:'automatic-step:'+step.id,kind:'automatic',purpose:'working',roots:[],sourceIds:new Set()};
    if(override==='manual')return {id:'owner-step:'+step.id,kind:'manual',roots:[step.operationId],connections:this.available()};
    return undefined;
  }
  private hasPersistedOwnerIntent(id:string,identity?:string):boolean{
    if(!this.hasTable('media_model_intents'))return false;
    if(identity!==undefined){
      const captureId=identity.startsWith('capture:')?identity.slice(8):identity;
      return Boolean(this.store.db.prepare('SELECT 1 FROM media_model_intents WHERE intent_id=? AND capture_id=?').get(id,captureId));
    }
    return Boolean(this.store.db.prepare('SELECT 1 FROM media_model_intents WHERE intent_id=?').get(id));
  }
  workState(id:string):'missing'|'current'|'revoked'{
    if(this.closed)return 'revoked';
    const work=this.works.get(id);
    if(work){try{this.assert(work);return 'current';}catch{return 'revoked';}}
    if(id.startsWith('owner-')||id.startsWith('onboarding:')||id.startsWith('model-probe:')||id.startsWith('generated-manual:')||this.hasPersistedOwnerIntent(id))return 'current';
    if(id.startsWith('batch:')&&this.hasTable('execution_steps')){
      const batchId=id.slice('batch:'.length);
      const row=this.store.db.prepare("SELECT json_extract(input,'$.automatic') AS automatic,state FROM execution_steps WHERE kind IN ('batch.item','batch.reduce') AND json_extract(input,'$.batchId')=? LIMIT 1").get(batchId);
      if(!row)return 'missing';
      if(Number(row.automatic)===1){
        if(row.state==='cancelled')return 'revoked';
        const excluded=new Set(this.state().excludedSourceIds);
        if([...this.batchSourceIds(batchId)].some(sourceId=>excluded.has(sourceId)))return 'revoked';
      }
      return 'current';
    }
    return 'missing';
  }
  private save(work:Work){putBounded(this.works,work.id,work);return work;}
  private saved(id:string):Work|undefined{
    if(this.closed)throw pending();
    const existing=this.works.get(id);
    if(existing)return existing;
    if(id.startsWith('owner-')||id.startsWith('onboarding:')||id.startsWith('model-probe:')||id.startsWith('generated-manual:')||this.hasPersistedOwnerIntent(id)){
      return this.save({id,kind:'manual',roots:[],connections:this.available()});
    }
    return undefined;
  }
  private assert(work:Work){
    if(this.closed)throw pending();
    if(work.kind==='automatic'){
      const state=this.state();
      const excluded=new Set(state.excludedSourceIds);
      if([...work.sourceIds].some(sourceId=>excluded.has(sourceId)))throw pending();
      if(work.roots.some(root=>!this.eligible(root,state)))throw pending();
    }
  }
  private admit(work:Work){
    if(work.kind==='automatic'&&this.state().state!=='on')throw pending();
    this.assert(work);
  }
  automatic(id:string,identities:readonly string[],purpose:AutomaticModelPurpose='memory'){
    const roots=[...new Set(identities.flatMap(identity=>this.roots(identity)))].sort();
    if(!identities.length||identities.some(identity=>!this.roots(identity).length))throw pending();
    let prior=this.works.get(id);
    if(prior&&!this.claimAlive(id)){this.works.delete(id);prior=undefined;}
    if(prior){
      if(prior.kind!=='automatic'||prior.purpose!==purpose||!same(prior.roots,roots))throw new StoreError('Model work authorization scope changed',409);
      this.admit(prior);return id;
    }
    const state=this.state();if(state.state!=='on')throw pending();
    if(roots.some(root=>!this.eligible(root,state)))throw pending();
    if(roots.some(root=>this.hasActiveClaim(purpose,root)))throw pending();
    const work:AutomaticWork={id,kind:'automatic',purpose,roots,sourceIds:this.resolveSourceIds(roots)};
    this.assert(work);
    this.save(work);
    for(const root of roots)putBounded(this.claims,purpose+'\0'+root,id);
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
    const work=this.works.get(id);
    if(work&&work.kind!=='automatic')return false;
    if(work)this.works.delete(id);
    for(const [key,owner] of this.claims)if(owner===id)this.claims.delete(key);
    return true;
  }
  automaticCommand<T>(id:string,identities:readonly string[],purpose:AutomaticModelPurpose,task:()=>T):T{
    return this.transaction(()=>{
      const existed=this.works.has(id);
      this.automatic(id,identities,purpose);
      const work=this.works.get(id) as AutomaticWork;this.assert(work);
      const authority:Authority={work,controller:new AbortController(),disclosures:[]};this.active.add(authority);
      const boundSteps:string[]=[];
      const prevStepBound=this.onStepBound;
      this.onStepBound=stepId=>{boundSteps.push(stepId);prevStepBound?.(stepId);};
      try{
        return this.context.run(authority,()=>{
          const result=task();
          if(result&&typeof (result as {then?:unknown}).then==='function')throw Error('Automatic command must be synchronous');
          this.assert(work);return result;
        });
      }catch(error){
        for(const stepId of boundSteps)this.stepWorks.delete(stepId);
        if(!existed){
          this.works.delete(id);
          for(const root of work.roots)if(this.claims.get(purpose+'\0'+root)===id)this.claims.delete(purpose+'\0'+root);
        }
        throw error;
      }finally{
        this.onStepBound=prevStepBound;
        this.active.delete(authority);
      }
    });
  }
  manual(id:string,kind:'manual'|'probe',identities:readonly string[]=[],connections=this.available()){
    const roots=[...new Set(identities)].sort(),prior=this.works.get(id);
    if(prior){if(prior.kind!==kind||!same(prior.roots,roots))throw new StoreError('Manual model scope changed',409);return id;}
    this.save({id,kind,roots,connections:structuredClone(connections)});return id;
  }
  manualCommand<T>(id:string,identities:readonly string[],connections:ModelConnection[],task:()=>T):T{
    return this.transaction(()=>{
      const existed=this.works.has(id);
      this.manual(id,'manual',identities,connections);
      const work=this.works.get(id)!;this.assert(work);
      const authority:Authority={work,controller:new AbortController(),disclosures:[]};this.active.add(authority);
      const boundSteps:string[]=[];
      const prevStepBound=this.onStepBound;
      this.onStepBound=stepId=>{boundSteps.push(stepId);prevStepBound?.(stepId);};
      try{
        return this.context.run(authority,()=>{
          const result=task();
          if(result&&typeof (result as {then?:unknown}).then==='function')throw Error('Owner command must be synchronous');
          this.assert(work);return result;
        });
      }catch(error){
        for(const stepId of boundSteps)this.stepWorks.delete(stepId);
        if(!existed)this.works.delete(id);
        throw error;
      }finally{
        this.onStepBound=prevStepBound;
        this.active.delete(authority);
      }
    });
  }
  private onStepBound?:(stepId:string)=>void;
  async run<T>(id:string,task:(signal:AbortSignal)=>Promise<T>,signal?:AbortSignal):Promise<T>{
    return this.runAuthorized(id,task,signal,false);
  }
  private async runAuthorized<T>(id:string,task:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal|undefined,admitted:boolean,fallbackWork?:Work):Promise<T>{
    const work=this.saved(id)??fallbackWork;if(!work)throw pending();
    if(work.kind==='automatic'&&this.state().state!=='on'&&!admitted&&this.context.getStore()?.work.id!==id)throw pending();
    this.assert(work);
    const stepId=this.stepContext.getStore();if(stepId)this.bindStep(stepId,id);
    const authority:Authority={work,controller:new AbortController(),disclosures:[]};this.active.add(authority);
    const combined=AbortSignal.any([authority.controller.signal,...(signal?[signal]:[])]);
    try{return await this.context.run(authority,async()=>{combined.throwIfAborted();const value=await task(combined);combined.throwIfAborted();this.assert(work);return value;});}
    finally{this.active.delete(authority);}
  }
  private assertConnection(authority:Authority,connection?:ModelConnection){
    if(authority.controller.signal.aborted)throw pending();
    this.assert(authority.work);
    if(authority.work.kind!=='automatic'&&connection&&authority.work.connections.length&&!authority.work.connections.some(c=>same(c,connection)))throw pending();
  }
  assertCurrent(connection?:ModelConnection){const authority=this.context.getStore();if(!authority)throw pending();this.assertConnection(authority,connection);}
  get currentId(){return this.context.getStore()?.work.id;}
  get currentKind(){return this.context.getStore()?.work.kind;}
  ownerIntent(identity:string):string|undefined{const work=this.context.getStore()?.work;return work?.kind==='manual'&&work.roots.includes(identity)?work.id:undefined;}
  assertOwnerIntent(id:string,identity:string){
    const work=this.works.get(id);
    if(work){
      if(work.kind!=='manual')throw pending();
      if(!work.roots.includes(identity)){
        if(!this.closed&&this.hasPersistedOwnerIntent(id,identity))work.roots.push(identity);
        else throw pending();
      }
      this.assert(work);return;
    }
    if(!this.closed&&this.hasPersistedOwnerIntent(id,identity)){
      this.save({id,kind:'manual',roots:[identity],connections:this.available()});
      return;
    }
    throw pending();
  }
  capture(connection?:ModelConnection){const authority=this.context.getStore();if(!authority)throw pending();return ()=>this.assertConnection(authority,connection);}
  private persistBoundStepOverride(stepId:string,workId:string,step?:Pick<ExecutionStep,'kind'|'operationId'>){
    if(!this.store.db.isTransaction)return;
    const work=this.works.get(workId);if(!work)return;
    let info=step;
    if(!info&&this.hasTable('execution_steps')){
      const row=this.store.db.prepare('SELECT kind,operation_id FROM execution_steps WHERE id=?').get(stepId);
      if(row)info={kind:String(row.kind),operationId:String(row.operation_id)};
    }
    if(!info||isBatchStepKind(info.kind)||isBuiltinManualStep(info))return;
    if(isMemoryStepKind(info.kind)){
      if(work.kind==='manual'&&info.operationId.startsWith('memory:')&&this.isAutomaticMemoryJob(info.operationId.slice('memory:'.length))){
        this.saveStepOverride(stepId,'manual');
      }
      return;
    }
    if(work.kind==='manual'&&(info.kind==='imports.prepare'||info.kind==='imports.commit'))this.saveStepOverride(stepId,'manual');
    else if(work.kind==='automatic')this.saveStepOverride(stepId,'automatic');
  }
  private bindStep(stepId:string,id:string,step?:Pick<ExecutionStep,'kind'|'operationId'>){
    const prior=this.stepWorks.get(stepId);
    if(prior&&prior!==id)throw new StoreError('Execution step already has a different model authority',409);
    if(!prior){putBounded(this.stepWorks,stepId,id);this.onStepBound?.(stepId);}
    this.persistBoundStepOverride(stepId,id,step);
  }
  stepAuthority(stepId:string){
    const existing=this.stepWorks.get(stepId);
    if(existing&&this.works.has(existing))return existing;
    if(!this.hasTable('execution_steps'))return undefined;
    const row=this.store.db.prepare('SELECT id,operation_id,kind,input FROM execution_steps WHERE id=?').get(stepId);
    if(!row)return undefined;
    let input:Record<string,unknown>={};
    try{input=JSON.parse(String(row.input));}catch{}
    return this.resolveStepWork({id:String(row.id),operationId:String(row.operation_id),kind:String(row.kind),input} as ExecutionStep)?.work.id;
  }
  inheritStep(parentId:string,childId:string){
    if(!this.store.db.isTransaction)throw Error('Dependent authority requires the publication transaction');
    const id=this.stepAuthority(parentId),work=id?this.works.get(id):undefined;
    if(!id||!work)throw pending();
    this.assert(work);this.bindStep(childId,id);
    if(id.startsWith('batch:'))this.saveStepOverride(childId,id);
  }
  bindCurrentStep(step:ExecutionStep){return this.transaction(()=>this.captureStep(step));}
  renewOwnerRetryAuthority(step:ExecutionStep){
    const current=this.context.getStore()?.work;
    const memory=step.operationId.startsWith('memory:')&&(step.kind==='memory.batch'||step.kind.startsWith('memory.phase.'));
    const importPhase=typeof step.input.jobId==='string'&&step.operationId==='import:'+step.input.jobId&&
      (step.input.phase==='prepare'||step.input.phase==='commit')&&step.kind==='imports.'+step.input.phase;
    const retryable=memory?['failed','blocked','waiting'].includes(step.state):
      importPhase&&['failed','blocked','waiting','cancelled','stale'].includes(step.state);
    if(!this.store.db.isTransaction||current?.kind!=='manual'||!same(current.roots,[step.operationId])||!retryable)throw new StoreError('Owner retry authority is unavailable',409);
    const priorId=this.stepWorks.get(step.id),prior=priorId?this.works.get(priorId):undefined;
    if(prior?.kind==='manual'&&prior.id===current.id){if(memory||importPhase)this.saveStepOverride(step.id,'manual');return;}
    if(prior?.kind==='manual'&&!same(prior.roots,current.roots)&&!(memory&&prior.roots.length===0))return;
    putBounded(this.stepWorks,step.id,current.id);
    if(memory||importPhase)this.saveStepOverride(step.id,'manual');
  }
  captureStep(step:ExecutionStep){const id=this.currentId;if(id)this.bindStep(step.id,id,step);}
  private resolveStepWork(step:ExecutionStep):{work:Work;inMemory:boolean}|undefined{
    const id=this.stepWorks.get(step.id);
    if(id){const work=this.works.get(id);if(work)return {work,inMemory:true};}
    const persisted=this.persistedStepWork(step);
    if(!persisted)return undefined;
    const saved=this.works.get(persisted.id)??this.save(persisted);
    putBounded(this.stepWorks,step.id,saved.id);
    return {work:saved,inMemory:false};
  }
  assertStep(step:ExecutionStep){
    const resolved=this.resolveStepWork(step);
    if(resolved)this.assert(resolved.work);
  }
  commitStep<T>(step:ExecutionStep,task:()=>T):T{
    this.assertStep(step);
    const resolved=this.resolveStepWork(step);
    if(!resolved)return this.context.run(undefined,task);
    const authority:Authority={work:resolved.work,controller:new AbortController(),disclosures:[]};
    return this.context.run(authority,()=>{this.assert(resolved.work);const result=task();this.assert(resolved.work);return result;});
  }
  async runStep<T>(step:ExecutionStep,task:(signal:AbortSignal)=>Promise<T>,signal:AbortSignal):Promise<T>{
    this.assertStep(step);
    const resolved=this.resolveStepWork(step);
    return this.stepContext.run(step.id,()=>resolved
      ?this.runAuthorized(resolved.work.id,task,signal,step.kind==='batch.item'||step.kind==='batch.reduce',resolved.work)
      :this.context.run(undefined,()=>task(signal)));
  }
  /** Automatic disclosure forbids currently excluded sources without doing
   * source lookups when no sources are excluded, while recording lazy checks
   * so a live exclude command can abort in-flight work touching that source. */
  assertDisclosure(disclosures:readonly ModelDisclosure[]|(()=>readonly ModelDisclosure[])){
    const authority=this.context.getStore();if(!authority)throw pending();this.assert(authority.work);
    if(authority.work.kind!=='automatic')return;
    const excluded=new Set(this.state().excludedSourceIds);
    if(excluded.size){
      const sources=typeof disclosures==='function'?disclosures():disclosures;
      if(sources.some(disclosure=>excluded.has(disclosure.sourceId)))throw pending();
      for(const disclosure of sources)authority.work.sourceIds.add(disclosure.sourceId);
      return;
    }
    if(authority.disclosures.length<64){
      authority.disclosures.push(disclosures);
      return;
    }
    // Fold checks beyond the deferred buffer directly into work.sourceIds
    // (bounded by distinct source count) so revalidateActive() never drops a source.
    const sources=typeof disclosures==='function'?disclosures():disclosures;
    for(const disclosure of sources)authority.work.sourceIds.add(disclosure.sourceId);
  }
  allowsDisclosure(disclosure:ModelDisclosure){try{this.assertDisclosure([disclosure]);return true;}catch{return false;}}
  revalidateActive(){
    const excluded=new Set(this.state().excludedSourceIds);
    for(const authority of this.active)try{
      this.assert(authority.work);
      if(authority.work.kind==='automatic'&&excluded.size){
        const pendingChecks=authority.disclosures.splice(0);
        for(const check of pendingChecks){
          const sources=typeof check==='function'?check():check;
          for(const disclosure of sources){
            authority.work.sourceIds.add(disclosure.sourceId);
            if(excluded.has(disclosure.sourceId))throw pending();
          }
        }
      }
    }catch(error){authority.controller.abort(error);}
  }
  close(){this.closed=true;for(const authority of this.active)authority.controller.abort();this.receiveListeners.clear();this.context.disable();this.stepContext.disable();}
}

/** Includes credential/header identity as a hash, never as persisted cleartext. */
export const modelConnection=(id:string,settings:unknown):ModelConnection=>({id,fingerprint:sha256(JSON.stringify(settings))});
export const manualModelOperation=()=>`manual-model:${randomUUID()}`;
export const routineModelIdentity=(ruleId:string,revision:number,scheduledAt:string)=>'routine:'+JSON.stringify([ruleId,revision,scheduledAt]);
