import {asyncEvery,asyncMap,asyncSome,asyncFlatMap} from './async-collections.js';
import {z} from 'zod';
import {yieldTurn} from './event-loop-yield.js';
import {sha256,StoreError,type EvidenceStore as Store} from './evidence-store.js';
import type {MaterialStore} from './materials.js';
import {materialRequirementsSchema} from './material-readiness.js';
import {DEFAULT_MEMORY_INPUT_SCOPE,MemoryInputAuthorization,type AutomaticMemoryGrant} from './memory-input-authorization.js';
import {memoryWorkPackageSchema,type MemoryWorkPackage} from './memory-work-contract.js';
import type {MemoryRecipeSettings} from './memory-recipe-settings.js';
import {memoryRecipeBindingSchema,type MemoryStrategyRef} from './memory-strategy-contract.js';
import type {MemoryInputSelection} from './evidence-read-ports.js';
import {findShadowedMaterialDuplicate} from './cross-source-dedup.js';
import {browserMemoryEligible} from './browser-evidence-storage.js';
import {lockEvidence,PgParams} from './pg-evidence.js';
import {materialMemoryRequestId} from './unified-storage.js';

const requiredSchema=materialRequirementsSchema;
type WorkRow={material_id:string;scope:string;revision:string;required_json:string;source_required_json:string;input_fingerprint:string|null;ready_at:number;job_id:string|null;error:string|null;input_key:string;auto_authorized:number;binding_json:string|null;context_time:string|null};
const parseMmr=(raw:unknown):WorkRow=>raw as WorkRow;
const TERMINAL_AT=Number.MAX_SAFE_INTEGER,RESUME_DELAY_MS=5000,ACTIVE_POLL_DELAY_MS=60000,RETRY_DELAY_MS=60000;
type RunnerState={status:string;waitReason?:string;errorCode?:string;availableAt?:number};
type Awaitable<T>=T|Promise<T>;
export type MaterialMemoryRunner={
  create:(input:{evidenceIds:string[];originKey:string;contextTime?:string;recipes?:MemoryStrategyRef[];automaticGrant?:AutomaticMemoryGrant;automaticGrants?:AutomaticMemoryGrant[];workPackage?:MemoryWorkPackage})=>Awaitable<{id:string}>;
  state:(id:string)=>Awaitable<RunnerState>;configurationStillChanged?:(id:string)=>Awaitable<boolean>;run:(id:string)=>Promise<unknown>;cancel:(id:string,options?:{cause:'authority'})=>unknown;
};
const isConfigurationWait=(job:{status:string;errorCode?:string})=>job.status==='waiting_for_model'&&job.errorCode==='configuration_changed';
const isParkedInputWait=(job:{status:string;errorCode?:string})=>job.status==='waiting_for_input'&&['memory_owner_input_required','memory_context_required','memory_owner_material_required','image_disclosure_disabled'].includes(job.errorCode??'');
const configurationStillChanged=async(runner:MaterialMemoryRunner,id:string)=>{try{return await runner.configurationStillChanged?.(id)??true;}catch{return true;}};
export type MemoryWorkCandidate={key:string;materialId:string;ref:string;title:string;sourceId:string;inputKey:string;scope:string;contextTime:string;fingerprint:string;characters:number;evidenceCount:number;evidenceIds:string[];recipe?:MemoryStrategyRef};
export type MaterialMemoryObservation={inputKey:string;change:'source'|'rebuild';automatic?:boolean;recipeIds?:readonly string[];excludeRecipeIds?:readonly string[]};

/** One common durable queue, independently scoped by selected product recipe.
 * Readiness is separate from the raw receipt's permission to run paid work. */
export class MaterialMemoryWork {
  private readonly active=new Set<string>();
  private planning=false;
  private dormantCursor:[string,string]=['',''];
  private readonly unsubscribeContext:()=>void;
  private memorySelection?:MemoryInputSelection;
  private disposed=false;
  readonly inputs:MemoryInputAuthorization;
  constructor(private readonly store:Store,private readonly materials:MaterialStore,private readonly now=Date.now,private readonly automaticEnabled:()=>Awaitable<boolean>=()=>true,private readonly recipes?:MemoryRecipeSettings,private readonly newInputAdmission=automaticEnabled){
    this.inputs=new MemoryInputAuthorization(store,newInputAdmission,now,recipes);
    this.unsubscribeContext=materials.invalidation.subscribe('itemUpdated',async event=>{
      if(event.materialId)await this.withdraw(event.materialId);
    });
  }
  /** The domain plugin publishes the reader-backed selection through this owner. */
  bindSelection(selection:MemoryInputSelection){if(this.disposed)throw new StoreError('Memory input selection is unavailable',503);this.memorySelection=selection;}
  inputSelection():MemoryInputSelection{
    if(this.disposed||!this.memorySelection)throw new StoreError('Memory input selection is unavailable',503);
    return this.memorySelection;
  }
  dispose(){
    if(this.disposed)return;
    this.disposed=true;
    this.unsubscribeContext();
  }
  private async rows(id:string){return (await this.store.db.all("SELECT metadata_json FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1",[id])).map(r=>parseMmr(r.metadata_json));}
  private async transaction<T>(run:()=>Promise<T>,ids:readonly string[]=[]):Promise<T>{
    return await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,ids.map(id=>'material:'+id));
      return await run();
    });
  }
  private async patch(row:WorkRow,changes:Partial<WorkRow>){
    const id=materialMemoryRequestId(row.material_id,row.scope);
    // A delayed poll or a losing planner cannot resurrect a withdrawn grant
    // or overwrite the claim on another revision.
    return await this.store.db.run(`UPDATE pipeline_work_queue SET
        content_text=coalesce($2,content_text),current=coalesce($3,current),
        metadata_json=metadata_json||$4::jsonb,updated_at=now()
      WHERE id=$1 AND kind='material_memory_request' AND metadata_json->>'revision'=$5
        AND content_text=$6 AND metadata_json->>'job_id' IS NOT DISTINCT FROM $7::text`,
      [id,changes.input_key??null,changes.auto_authorized===undefined?null:Boolean(changes.auto_authorized),
        JSON.stringify(changes),row.revision,row.input_key,row.job_id]);
  }
  private async failedEnqueue(row:WorkRow,error:unknown){
    const tooLarge=error instanceof StoreError&&error.statusCode===413;
    await this.patch(row,{error:tooLarge?'memory_input_too_large':'memory_enqueue_failed',ready_at:tooLarge?TERMINAL_AT:this.now()+RETRY_DELAY_MS});
  }
  private async revoke(row:WorkRow){if(row.job_id){const nowIso=new Date().toISOString();await this.store.db.run("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_mem_revocation',$3,$4,'{}',true,$5,$6) ON CONFLICT DO NOTHING",[`mat_mr:${row.job_id}`,row.material_id,row.revision,row.job_id,nowIso,nowIso]);}}
  private async available(row:WorkRow,sourceId:string,jobId?:string){
    if(row.binding_json){const binding=memoryRecipeBindingSchema.parse(JSON.parse(row.binding_json));if(!await this.recipes?.enabled(sourceId,binding))return false;}
    else if(this.recipes)return false;
    return await this.inputs.available(sourceId,row.input_key,jobId,row.scope);
  }
  /** Publication can continue an unused grant, never mint a new scope or renew
   * a completed raw input after deterministic reprocessing. */
  async observe(materialId:string,required:readonly string[],observation:MaterialMemoryObservation,settleMs=0){
    const keys=requiredSchema.parse([...required]),inputKey=z.string().min(1).max(256).parse(observation.inputKey);
    if(!Number.isSafeInteger(settleMs)||settleMs<0||settleMs>7*86400000)throw Error('Invalid material Memory settle delay');
    return await this.transaction(async()=>{
      const material=await this.materials.get(materialId);if(!material){await this.withdraw(materialId);return;}
      const sourceRequiredJson=JSON.stringify(keys),readyAt=this.now()+settleMs;
      const previous=await this.rows(materialId),grants=(await this.inputs.list(material.origin.sourceId,inputKey)).filter(grant=>
        (!observation.recipeIds||Boolean(grant.binding&&observation.recipeIds.includes(grant.binding.recipe.id)))&&
        (!grant.binding||!observation.excludeRecipeIds?.includes(grant.binding.recipe.id)));
      if(!grants.length&&observation.recipeIds){await this.withdraw(materialId);return;}
      if(!grants.length)grants.push({scope:DEFAULT_MEMORY_INPUT_SCOPE,authorized:false,contextTime:new Date(this.now()).toISOString()});
      for(const row of previous)if(!grants.some(g=>g.scope===row.scope)){await this.revoke(row);await this.store.db.run("DELETE FROM pipeline_work_queue WHERE id=$1 AND kind='material_memory_request'",[materialMemoryRequestId(materialId,row.scope)]);}
      for(const grant of grants){
        const prior=previous.find(r=>r.scope===grant.scope),bindingJson=grant.binding?JSON.stringify(grant.binding):null;
        const required=grant.binding?.requires??keys,requiredJson=JSON.stringify(required),selection=await this.materials.input(material.ref,required);
        const fingerprint=selection?.ready?selection.fingerprint:null;
        const current:WorkRow={material_id:materialId,scope:grant.scope,revision:material.revision,required_json:requiredJson,source_required_json:sourceRequiredJson,input_fingerprint:fingerprint,ready_at:readyAt,job_id:null,error:null,input_key:inputKey,auto_authorized:0,binding_json:bindingJson,context_time:grant.contextTime};
        const automatic=await this.automaticEnabled()&&observation.automatic!==false&&grant.authorized&&await this.available(current,material.origin.sourceId,prior?.job_id??undefined);
        const authorized=automatic&&(prior?.input_key===inputKey?Boolean(prior.auto_authorized&&!prior.job_id):observation.change==='source');
        const sameInput=prior?.input_key===inputKey&&prior.required_json===requiredJson&&
          (prior.revision===material.revision||Boolean(prior.input_fingerprint&&prior.input_fingerprint===fingerprint));
        if(sameInput){
          const revoked=!automatic&&prior.auto_authorized;
          if(revoked)await this.revoke(prior);
          await this.patch(prior,{input_key:inputKey,job_id:revoked?null:prior.job_id,
            auto_authorized:revoked?0:prior.job_id?prior.auto_authorized:Number(authorized),
            source_required_json:sourceRequiredJson,input_fingerprint:fingerprint,revision:material.revision});
          continue;
        }
        if(prior)await this.revoke(prior);
        const nowIso=new Date().toISOString();
        const saved:WorkRow={material_id:materialId,scope:grant.scope,revision:material.revision,required_json:requiredJson,ready_at:readyAt,job_id:null,error:null,input_key:inputKey,auto_authorized:Number(authorized),binding_json:bindingJson,context_time:grant.contextTime,source_required_json:sourceRequiredJson,input_fingerprint:fingerprint};
        await this.store.db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'material_memory_request',$3,$4,$5,$6,$7,$8)
          ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,metadata_json=excluded.metadata_json,current=excluded.current,updated_at=excluded.updated_at`,[materialMemoryRequestId(materialId,grant.scope),materialId,grant.scope,inputKey,JSON.stringify(saved),authorized,nowIso,nowIso]);
      }
    },[materialId]);
  }
  /** Refresh output readiness without authorizing a new raw tool-only input. */
  async observeUnchanged(materialId:string,required:readonly string[],observation:MaterialMemoryObservation,settleMs=0){
    const prior=(await this.rows(materialId))[0];
    await this.observe(materialId,required,{...observation,inputKey:prior?.input_key||observation.inputKey,change:'rebuild'},settleMs);
  }
  async withdraw(materialId:string){await this.transaction(async()=>{for(const row of await this.rows(materialId))await this.revoke(row);await this.store.db.run("DELETE FROM pipeline_work_queue WHERE kind='material_memory_request' AND item_id=$1",[materialId]);},[materialId]);}
  private async selection(row:WorkRow){return await this.materials.input(row.material_id,requiredSchema.parse(JSON.parse(row.required_json)));}
  async planningEvidence(materialId:string,scope:string):Promise<string[]>{const row=(await this.rows(materialId)).find(row=>row.scope===scope);return row?(await this.selection(row))?.evidenceIds??[]:[];}
  /** A sample uses the candidate's independently pinned recipe selection. */
  async planningInput(candidate:MemoryWorkCandidate,jobId?:string){const row=(await this.rows(candidate.materialId)).find(row=>row.scope===candidate.scope),material=await this.materials.get(candidate.materialId),selection=row&&await this.selection(row);
    if(!row?.auto_authorized||!material||material.origin.sourceId!==candidate.sourceId||row.input_key!==candidate.inputKey||!selection?.ready||selection.fingerprint!==candidate.fingerprint||!await this.available(row,candidate.sourceId,jobId)||jobId&&row.job_id!==jobId)throw new StoreError('Memory sample authorization changed',409);
    return selection;
  }
  async sourceRequirements(ref:string):Promise<string[]|undefined> {const material=await this.materials.get(ref),row=material&&(await this.rows(material.id))[0];return row?requiredSchema.parse(JSON.parse(row.source_required_json)):undefined;}
  async readyForMemory(ref:string,scope?:string):Promise<boolean>{
    try{const pinned=await this.materials.get(ref);if(!pinned)return false;const current=await this.materials.get(pinned.id);if(current?.revision!==pinned.revision)return false;
      const row=(await this.rows(pinned.id)).find(r=>r.revision===pinned.revision&&(scope===undefined||r.scope===scope));if(!row)return false;
      return Boolean((await this.materials.input(current.ref,requiredSchema.parse(JSON.parse(scope===undefined?row.source_required_json:row.required_json))))?.ready);
    }catch{return false;}
  }
  /** Execution and commit both check this, including a retry of an old auto job. */
  async authorized(job:{id:string;automaticGrant?:AutomaticMemoryGrant;automaticGrants?:AutomaticMemoryGrant[]}):Promise<boolean>{
    const grants=job.automaticGrants??(job.automaticGrant?[job.automaticGrant]:[]);
    return await asyncEvery(grants,async grant=>await this.authorizedGrant(job.id,grant));
  }
  private async authorizedGrant(jobId:string,authorization:AutomaticMemoryGrant):Promise<boolean>{
    const {sourceId,inputKey,scope}=authorization;
    if(!await this.automaticEnabled()||!await this.inputs.available(sourceId,inputKey,jobId,scope))return false;
    const grant=(await this.inputs.list(sourceId,inputKey)).find(g=>g.scope===scope);
    const rawRow=await this.store.db.get("SELECT r.metadata_json FROM pipeline_work_queue r JOIN material_state m ON m.id='mh:'||r.item_id AND m.kind='material_head' WHERE r.kind='material_memory_request' AND r.revision=$1 AND r.content_text=$2 AND (r.metadata_json->>'job_id')=$3 AND m.content_text=$4",[scope,inputKey,jobId,sourceId]);
    const row=rawRow?parseMmr(rawRow.metadata_json):undefined;
    const selection=row&&await this.selection(row);
    return Boolean(grant&&row?.auto_authorized&&selection?.ready&&selection.fingerprint===row.input_fingerprint&&(!this.recipes||grant.binding&&await this.recipes.enabled(sourceId,grant.binding)));
  }
  /** Selection changes revoke work, without creating receipts or deleting products. */
  async reconcile(runner:MaterialMemoryRunner){
    await this.inputs.revokeDisabled();
    await this.materials.withReadMetadata(async()=>{
      for(const rawRow of await this.store.db.all("SELECT metadata_json FROM pipeline_work_queue WHERE kind='material_memory_request' AND current")){
        const row=parseMmr(rawRow.metadata_json);
        const material=await this.materials.get(row.material_id);
        if(material&&await this.available(row,material.origin.sourceId,row.job_id??undefined))continue;
        await this.revoke(row);await this.patch(row,{auto_authorized:0});
      }
    });
    await this.cancelRevocations(runner,Number.MAX_SAFE_INTEGER);
  }
  private async cancelRevocations(runner:MaterialMemoryRunner,limit:number){for(const row of await this.store.db.all("SELECT content_text AS job_id FROM pipeline_work_queue WHERE kind='material_mem_revocation' ORDER BY created_at,id LIMIT $1",[limit])){
    try{await runner.cancel(String(row.job_id),{cause:'authority'});}catch(error){if(!(error instanceof StoreError&&error.statusCode===404))return false;}
    await this.store.db.run("DELETE FROM pipeline_work_queue WHERE id=$1 AND kind='material_mem_revocation'",[`mat_mr:${String(row.job_id)}`]);
  }return true;}
  // Resolve admission before moving to another row of a packed job.
  // The runner itself remains asynchronous and never holds a database lock.
  private async launch(runner:MaterialMemoryRunner,row:WorkRow,allowed:(id:string)=>Awaitable<boolean>):Promise<boolean>{
    const id=row.job_id!;
    if(this.disposed||this.active.has(id))return false;
    if(this.store.db.inTransaction){
      this.store.db.afterCommit(async()=>{await this.launch(runner,row,allowed);});
      return true;
    }
    this.active.add(id);
    let started=false;
    try{
      if(!await this.automaticEnabled()||!await allowed(row.material_id))return false;
      const material=await this.materials.get(row.material_id);
      if(material?.revision!==row.revision||!await this.readyForMemory(material.ref,row.scope)||!await this.available(row,material.origin.sourceId,id))return false;
      // A withdrawal can commit during any of the preceding awaits.
      const current=(await this.rows(row.material_id)).find(r=>r.scope===row.scope);
      if(this.disposed||!current?.auto_authorized||current.job_id!==id||current.revision!==row.revision||
         current.input_key!==row.input_key||current.input_fingerprint!==row.input_fingerprint)return false;
      started=true;
      void this.runClaimed(runner,row).finally(()=>this.active.delete(id));
      return true;
    }finally{if(!started)this.active.delete(id);}
  }
  private async runClaimed(runner:MaterialMemoryRunner,row:WorkRow){
    const id=row.job_id!;
    try{await runner.run(id);}
    catch{if(!this.disposed)try{await this.patch(row,{error:'memory_run_failed'});}catch{/* db closed */}}
    if(this.disposed)return;
    try{
      let settled=false;
      try{settled=!['queued','running'].includes((await runner.state(id)).status);}catch{settled=true;}
      await this.store.db.run("UPDATE pipeline_work_queue SET metadata_json=jsonb_set(metadata_json,'{ready_at}',to_jsonb(least((metadata_json->>'ready_at')::bigint,$1::bigint))),updated_at=$2 WHERE kind='material_memory_request' AND (metadata_json->>'job_id')=$3 AND (metadata_json->>'ready_at')::bigint<$4",[settled?this.now():this.now()+RESUME_DELAY_MS,new Date().toISOString(),id,TERMINAL_AT]);
    }catch{/* db closed */}
  }
  /** A product resume/retry has already changed its job state. Rejoin that
   * existing claimed queue entry after a previous pause/failure parked it;
   * never retry a terminal product or renew its raw-input authority. */
  private async rejoinResumed(runner:MaterialMemoryRunner,limit:number){
    const rows=(await this.store.db.all("SELECT metadata_json FROM pipeline_work_queue WHERE kind='material_memory_request' AND current AND (metadata_json->>'job_id') IS NOT NULL AND (metadata_json->>'ready_at')::bigint=$1 AND (metadata_json->>'error') IS NOT NULL AND (item_id,revision)>($2,$3) ORDER BY item_id,revision LIMIT $4",[TERMINAL_AT,...this.dormantCursor,limit])).map(r=>parseMmr(r.metadata_json));
    this.dormantCursor=rows.length===limit?[rows.at(-1)!.material_id,rows.at(-1)!.scope]:['',''];
    if(!rows.length)return;
    const states=new Map<string,{status:string;waitReason?:string;errorCode?:string;availableAt?:number}|null>();
    const readState=async (id:string)=>{
      if(states.has(id))return states.get(id);
      try{const job=await runner.state(id);states.set(id,job);return job;}catch{states.set(id,null);return null;}
    };
    const pendingUpdates:{row:WorkRow;changes:Partial<WorkRow>}[]=[];
    for(const row of rows){
      let changed:boolean|undefined;
      if(row.error==='memory_job_configuration_changed'&&runner.configurationStillChanged){changed=await configurationStillChanged(runner,row.job_id!);if(changed)continue;}
      const job=await readState(row.job_id!);if(!job)continue;
      if(job.status==='completed'){pendingUpdates.push({row,changes:{error:null}});continue;}
      if(job.status==='superseded'){if(row.error!=='memory_job_superseded')pendingUpdates.push({row,changes:{error:'memory_job_superseded'}});continue;}
      if(isParkedInputWait(job))continue;
      if((!isConfigurationWait(job)||changed===false)&&['queued','running','waiting_for_model','waiting_for_input'].includes(job.status))pendingUpdates.push({row,changes:{ready_at:this.now(),error:null}});
    }
    if(!pendingUpdates.length)return;
    await this.transaction(async()=>{
      for(const u of pendingUpdates)await this.patch(u.row,u.changes);
    });
  }
  /** A metadata catalog supports model planning without another full-corpus read. */
  async catalog(limit=64,allowed:(materialId:string)=>Awaitable<boolean>=()=>true,allowCandidate:(candidate:MemoryWorkCandidate)=>Awaitable<boolean>=()=>true):Promise<MemoryWorkCandidate[]>{
    if(!Number.isSafeInteger(limit)||limit<1||limit>64)throw Error('Invalid Memory planning catalog limit');
    return await this.materials.withReadMetadata(async()=>{
      const catalog:MemoryWorkCandidate[]=[];
      const p=new PgParams(),now=p.bind(this.now()),count=p.bind(limit),eligible=await browserMemoryEligible(this.store.db,p);
      // Interleave source queues before applying the metadata bound. This is
      // admission fairness, not a decision about which inputs belong together.
      for(const rawRow of await this.store.db.all(`SELECT r.metadata_json FROM pipeline_work_queue r JOIN material_state m ON m.id='mh:'||r.item_id AND m.kind='material_head'
        WHERE r.kind='material_memory_request' AND r.current AND (r.metadata_json->>'job_id') IS NULL AND (r.metadata_json->>'ready_at')::bigint<=${now} AND ${eligible}
        ORDER BY row_number() OVER (PARTITION BY m.content_text ORDER BY (r.metadata_json->>'ready_at')::bigint,r.item_id,r.revision),(r.metadata_json->>'ready_at')::bigint,r.item_id,r.revision LIMIT ${count}`,p.values)){
        const row=parseMmr(rawRow.metadata_json);
        const material=await this.materials.get(row.material_id),selection=await this.selection(row);
        if(!material||material.revision!==row.revision||!selection?.ready||selection.fingerprint!==row.input_fingerprint||!await allowed(material.id)||!await this.available(row,material.origin.sourceId)){await this.patch(row,{ready_at:this.now()+RETRY_DELAY_MS});continue;}
        if(selection.evidenceIds.length&&await findShadowedMaterialDuplicate(this.store,selection.evidenceIds)){await this.patch(row,{ready_at:TERMINAL_AT,auto_authorized:0,error:'shadowed_duplicate'});continue;}
        const binding=row.binding_json?memoryRecipeBindingSchema.parse(JSON.parse(row.binding_json)):undefined;
        const candidate:MemoryWorkCandidate={key:sha256(JSON.stringify([material.ref,row.scope,row.input_key,selection.fingerprint])),materialId:material.id,ref:material.ref,title:material.title.slice(0,200),sourceId:material.origin.sourceId,inputKey:row.input_key,scope:row.scope,contextTime:row.context_time??new Date(this.now()).toISOString(),fingerprint:selection.fingerprint,characters:material.textLength,evidenceCount:selection.evidenceIds.length,evidenceIds:selection.evidenceIds.slice(0,8),recipe:binding?{id:binding.recipe.id,version:binding.recipe.version}:undefined};
        if(!await allowCandidate(candidate)){await this.patch(row,{ready_at:this.now()+RETRY_DELAY_MS});continue;}catalog.push(candidate);
      }
      return catalog;
    });
  }
  /** Ready receipt inputs are independent tasks. Packing is transport capacity,
   * never a claim that their topics or evaluation times are interchangeable. */
  async drainBounded(runner:MaterialMemoryRunner,enabled:boolean,limit=64,allowed:(materialId:string)=>Awaitable<boolean>=()=>true,allowCandidate:(candidate:MemoryWorkCandidate)=>Awaitable<boolean>=()=>true):Promise<number>{
    if(this.disposed||this.planning)return 0;
    this.planning=true;
    try{
      if(!await this.cancelRevocations(runner,limit)||!enabled)return 0;
      await this.rejoinResumed(runner,limit);
      // Keep the dormant rotation and intake pages large, but bound recovery
      // separately. Each resumed job rechecks its live inputs and may enqueue
      // several transport children before it reaches a model slot.
      const dueRows=(await this.store.db.all("SELECT metadata_json FROM pipeline_work_queue WHERE kind='material_memory_request' AND current AND (metadata_json->>'job_id') IS NOT NULL AND (metadata_json->>'ready_at')::bigint<=$1 ORDER BY (metadata_json->>'ready_at')::bigint LIMIT $2",[this.now(),Math.min(limit,8)])).map(r=>parseMmr(r.metadata_json));
      const toLaunch:WorkRow[]=[];
      if(dueRows.length){
        const states=new Map<string,{status:string;waitReason?:string;errorCode?:string;availableAt?:number}|null>();
        const configChanged=new Map<string,boolean>();
        const readState=async (id:string)=>{
          if(states.has(id))return states.get(id);
          try{const job=await runner.state(id);states.set(id,job);return job;}catch{states.set(id,null);return null;}
        };
        const isConfigChanged=async (id:string)=>{
          if(!configChanged.has(id))configChanged.set(id,await configurationStillChanged(runner,id));
          return configChanged.get(id)!;
        };
        const now=this.now();
        await this.transaction(async()=>{
          for(const row of dueRows){
            const jobId=row.job_id!,job=await readState(jobId);
            if(!job){await this.patch(row,{ready_at:TERMINAL_AT,error:'memory_job_unavailable'});continue;}
            if(job.status==='completed')await this.patch(row,{ready_at:TERMINAL_AT,error:null});
            else if(isConfigurationWait(job)&&await isConfigChanged(jobId))await this.patch(row,{ready_at:TERMINAL_AT,error:'memory_job_configuration_changed'});
            else if(isParkedInputWait(job))await this.patch(row,{ready_at:TERMINAL_AT,error:'memory_job_'+job.errorCode});
            else if(['queued','running','waiting_for_model','waiting_for_input'].includes(job.status)){
              const deferredInput=job.status==='waiting_for_input'&&typeof job.availableAt==='number'&&job.availableAt>now;
              const alreadyActive=this.active.has(jobId);
              const nextAt=deferredInput?Math.max(now+RESUME_DELAY_MS,job.availableAt!):now+(alreadyActive?ACTIVE_POLL_DELAY_MS:RESUME_DELAY_MS);
              await this.patch(row,{ready_at:nextAt});
              if(!deferredInput&&!alreadyActive)toLaunch.push(row);
            }
            else if(job.status==='superseded')await this.patch(row,{ready_at:TERMINAL_AT,error:'memory_job_superseded'});
            else await this.patch(row,{ready_at:TERMINAL_AT,error:'memory_job_'+job.status});
          }
        });
      }
      const launched=new Set<string>();
      for(const row of toLaunch){
        if(this.disposed)return 0;
        if(!launched.has(row.job_id!)&&await this.launch(runner,row,allowed)){
          launched.add(row.job_id!);
          await yieldTurn();
        }
      }
      if(this.disposed)return 0;
      const catalog=await this.catalog(limit,allowed,allowCandidate);if(!catalog.length)return 0;
      const groups:MemoryWorkCandidate[][]=[];
      for(const member of catalog){
        const group=groups.find(group=>group.length<8&&JSON.stringify(group[0].recipe)===JSON.stringify(member.recipe)&&group.reduce((sum,item)=>sum+item.characters,0)+member.characters<=12000);
        if(group)group.push(member);else groups.push([member]);
      }
      let started=0;
      const goal='Independently inspect each authorized original range';
      const instruction='These members share a transport batch only. Interpret each member using its own contextTime and attributionContext. Preserve every source and its supported time. Do not infer shared authorship, chronology, topic or evaluation time from this batch.';
      for(const members of groups){
        if(this.disposed)return started;
        const keys=members.map(member=>member.key);
        let created:{id:string}|undefined,rows:WorkRow[]=[];
        try{await this.transaction(async()=>{
          created=undefined;
          rows=await asyncMap(members,async member=>(await this.rows(member.materialId)).find(row=>row.scope===member.scope)!);
          if(await asyncSome(rows,async (row,index)=>{const member=members[index];return !row||row.job_id||!row.auto_authorized||row.revision!==(await this.materials.get(member.materialId))?.revision||(await this.selection(row))?.fingerprint!==member.fingerprint||row.input_key!==member.inputKey||!await this.available(row,member.sourceId)||!await allowed(member.materialId)||!await allowCandidate(member);}))return;
          const grants=members.map(member=>({sourceId:member.sourceId,inputKey:member.inputKey,scope:member.scope})),evidenceIds=[...new Set(await asyncFlatMap(rows,async row=>(await this.selection(row))!.evidenceIds))];
          if(!evidenceIds.length)return;
          const binding=rows[0].binding_json?memoryRecipeBindingSchema.parse(JSON.parse(rows[0].binding_json)):undefined;
          const packageId=sha256(JSON.stringify(keys));
          created=await runner.create({evidenceIds,originKey:'memory-package:'+packageId,contextTime:members[0].contextTime,recipes:binding?[{id:binding.recipe.id,version:binding.recipe.version}]:undefined,automaticGrants:grants,workPackage:memoryWorkPackageSchema.parse({id:packageId,goal,instruction,inputs:members.map(({materialId,ref,sourceId,inputKey,scope,contextTime,fingerprint})=>({materialId,ref,sourceId,inputKey,scope,contextTime,fingerprint}))})});
          if(!await this.inputs.claimMany(grants,created.id))throw new StoreError('Memory package authorization changed',409);
          for(const row of rows)if(!(await this.patch(row,{job_id:created.id,error:null})).changes)throw new StoreError('Memory package input changed',409);
        },members.map(member=>member.materialId));}catch(error){
          for(const row of rows)if(row)await this.failedEnqueue(row,rows.length===1?error:undefined);
          continue;
        }
        if(created){
          const jobId=created.id;
          await this.launch(runner,{...rows[0],job_id:jobId},allowed);
          started++;
        }
        await yieldTurn();
      }
      return started;
    }finally{this.planning=false;}
  }
  async drain(runner:MaterialMemoryRunner,enabled:boolean,limit=10,allowed:(materialId:string)=>Awaitable<boolean>=()=>true):Promise<number>{
    if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('Invalid material Memory drain limit');
    if(!await this.cancelRevocations(runner,limit)||!enabled)return 0;
    await this.rejoinResumed(runner,limit);
    let started=0;
    const due=async(existing:boolean)=>{
      const p=new PgParams(),now=p.bind(this.now()),count=p.bind(limit);
      const eligible=existing?'TRUE':await browserMemoryEligible(this.store.db,p);
      return this.store.db.all(`SELECT r.metadata_json FROM pipeline_work_queue r WHERE r.kind='material_memory_request'
        AND r.current AND (r.metadata_json->>'job_id') IS ${existing?'NOT ':''}NULL
        AND (r.metadata_json->>'ready_at')::bigint<=${now} AND ${eligible}
        ORDER BY (r.metadata_json->>'ready_at')::bigint,r.item_id,r.revision LIMIT ${count}`,p.values);
    };
    for(const existing of [true,false])for(const rawRow of await due(existing)){
      const row=parseMmr(rawRow.metadata_json);
      if(!await allowed(row.material_id)){await this.patch(row,{ready_at:this.now()+RETRY_DELAY_MS});continue;}
      const material=await this.materials.get(row.material_id);if(!material){await this.withdraw(row.material_id);continue;}
      if(!await this.available(row,material.origin.sourceId,row.job_id??undefined)){await this.revoke(row);await this.patch(row,{auto_authorized:0});continue;}
      if(material.revision!==row.revision){await this.observe(row.material_id,requiredSchema.parse(JSON.parse(row.source_required_json)),{inputKey:row.input_key||'unknown',change:'rebuild'});continue;}
      if(!await this.readyForMemory(material.ref,row.scope)){
        if(existing){await this.revoke(row);await this.patch(row,{auto_authorized:0});}else await this.patch(row,{ready_at:this.now()+RETRY_DELAY_MS});continue;
      }
      if(!existing){
        const selection=await this.selection(row),evidenceIds=selection?.evidenceIds??[];if(!selection?.ready||!evidenceIds.length){await this.patch(row,{ready_at:this.now()+RETRY_DELAY_MS});continue;}
        if(await findShadowedMaterialDuplicate(this.store,evidenceIds)){await this.patch(row,{ready_at:TERMINAL_AT,auto_authorized:0,error:'shadowed_duplicate'});continue;}
        try{
          const binding=row.binding_json?memoryRecipeBindingSchema.parse(JSON.parse(row.binding_json)):undefined;
          if(binding&&!this.recipes?.available(binding))throw Error('recipe unavailable');
          const claimed=await this.transaction(async()=>{
            const current=(await this.rows(row.material_id)).find(r=>r.scope===row.scope);
            if(!current?.auto_authorized||current.revision!==row.revision||current.input_key!==row.input_key||current.job_id||
              (await this.selection(current))?.fingerprint!==selection.fingerprint||!await this.readyForMemory(material.ref,row.scope)||
              !await this.available(current,material.origin.sourceId)||!await allowed(row.material_id))return;
            const job=await runner.create({evidenceIds,originKey:binding?'material:'+sha256(JSON.stringify([material.ref,row.scope,row.input_key])):material.ref,...(binding?{contextTime:row.context_time!,recipes:[{id:binding.recipe.id,version:binding.recipe.version}],automaticGrant:{sourceId:material.origin.sourceId,inputKey:row.input_key,scope:row.scope}}:{})});
            if(!await this.inputs.claim(material.origin.sourceId,row.input_key,job.id,row.scope)||
               !(await this.patch(row,{job_id:job.id,input_fingerprint:selection.fingerprint,error:null})).changes)
              throw new StoreError('Memory input authorization changed',409);
            return job.id;
          },[row.material_id]);
          if(!claimed)continue;
          row.job_id=claimed;
        }catch(error){await this.failedEnqueue(row,error);continue;}
      }
      let job:{status:string;waitReason?:string;errorCode?:string};
      try{job=await runner.state(row.job_id!);}catch{await this.patch(row,{error:'memory_job_unavailable',ready_at:TERMINAL_AT});continue;}
      if(job.status==='completed')await this.patch(row,{ready_at:TERMINAL_AT,error:null});
      else if(isConfigurationWait(job)&&await configurationStillChanged(runner,row.job_id!))await this.patch(row,{ready_at:TERMINAL_AT,error:'memory_job_configuration_changed'});
      else if(['queued','running','waiting_for_model'].includes(job.status)){if(existing)await this.patch(row,{ready_at:this.now()+RESUME_DELAY_MS});await this.launch(runner,row,allowed);started++;}
      else if(job.status==='superseded')await this.patch(row,{ready_at:TERMINAL_AT,error:'memory_job_superseded'});
      else await this.patch(row,{ready_at:TERMINAL_AT,error:['failed','cancelled','paused','pausing'].includes(job.status)?`memory_job_${job.status}`:'memory_job_unavailable'});
    }
    return started;
  }
}
