import {lockEvidence} from './pg-evidence.js';
import {z} from 'zod';
import {IDEAS_BASE_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import type {EvidenceStore as Store} from './evidence-store.js';
import {memoryRecipeScope,type MemoryRecipeSettings} from './memory-recipe-settings.js';
import {memoryRecipeBindingSchema,type MemoryRecipeBinding} from './memory-strategy-contract.js';

export const DEFAULT_MEMORY_INPUT_SCOPE='memory.default';
const scope=z.string().min(1).max(128).regex(/^[a-z0-9][a-z0-9._/@-]*$/);
const identity=z.object({sourceId:z.string().min(1).max(256),inputKey:z.string().min(1).max(256),captureId:z.string().uuid().optional(),scope:scope.default(DEFAULT_MEMORY_INPUT_SCOPE)}).strict();
type Identity=z.input<typeof identity>;
export const automaticMemoryGrantSchema=z.object({sourceId:z.string().min(1).max(256),inputKey:z.string().min(1).max(256),scope}).strict();
export type AutomaticMemoryGrant=z.infer<typeof automaticMemoryGrantSchema>;
export type MemoryInputGrant={scope:string;binding?:MemoryRecipeBinding;contextTime:string;authorized:boolean};

/** A host receipt authorizes one automatic job per explicitly enabled scope.
 * No source timestamp, derived revision or retry can issue or renew this grant. */
export class MemoryInputAuthorization {
  private readonly invalidated=new Set<()=>void>();
  private queued=false;
  private notifyInvalidated(){if(this.queued)return;this.queued=true;queueMicrotask(()=>{this.queued=false;for(const listener of this.invalidated)listener();});}
  onInvalidated(listener:()=>void){this.invalidated.add(listener);return ()=>{this.invalidated.delete(listener);};}
  onOriginalInput?: (input:Identity,automatic:boolean)=>void|Promise<void>;
  constructor(private readonly store:Store,private readonly enabled:()=>boolean|Promise<boolean>=()=>false,private readonly now=Date.now,private readonly recipes?:MemoryRecipeSettings){
  }
  /** Only a newly accepted raw revision calls this, inside its receive transaction.
   * Persist denied receipts too: a duplicate ACK must not acquire a later grant. */
  async receive(raw:Identity,automatic=true) {
    if(!this.store.db.inTransaction)throw Error('Memory input authorization requires the receive transaction');
    return await this.store.db.transaction(async tx=>{
    await lockEvidence(tx,['memory:grant:'+JSON.stringify([raw.sourceId,raw.inputKey]),'memory:recipe-settings']);
    await this.onOriginalInput?.(identity.parse(raw),automatic);
    if(raw.scope===undefined&&this.recipes){
      // New scopes can only be minted by this original receipt, never duplicate
      // delivery, publication, activation or an installed plugin version.
      if(await this.store.db.get('SELECT 1 FROM memory_input_authorizations WHERE source_id=$1 AND input_key=$2 LIMIT 1',[raw.sourceId,raw.inputKey]))return;
      const selected=await this.recipes.selection(raw.sourceId),receivedAt=this.now();
      if(!selected.length)await this.insert({...raw,scope:DEFAULT_MEMORY_INPUT_SCOPE},false,receivedAt);
      for(const binding of selected)await this.insert({...raw,scope:memoryRecipeScope(binding)},automatic,receivedAt,binding);
      return;
    }
    await this.insert(raw,automatic,this.now());
    });
  }
  private async insert(raw:Identity,automatic:boolean,receivedAt:number,binding?:MemoryRecipeBinding){
    const value=identity.parse(raw);
    if(await this.store.db.get('SELECT 1 FROM memory_input_authorizations WHERE source_id=$1 AND input_key=$2 AND scope=$3',[value.sourceId,value.inputKey,value.scope]))return;
    const json=binding?JSON.stringify(binding):null;
    const inserted=await this.store.db.run('INSERT INTO memory_input_authorizations(source_id,input_key,scope,capture_id,authorized,received_at,job_id,binding_json) VALUES($1,$2,$3,$4,$5,$6,NULL,$7) ON CONFLICT DO NOTHING',[value.sourceId,value.inputKey,value.scope,value.captureId??null,automatic&&await this.enabled(),new Date(receivedAt),json]);
    // A capture receipt already advances ideas-content. Only standalone
    // grants need independent invalidation before claiming a job.
    if(inserted.changes&&!value.captureId)await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION);
  }
  async list(sourceId:string,inputKey:string):Promise<MemoryInputGrant[]>{return (await this.store.db.all('SELECT scope,binding_json,received_at,authorized,revoked_at FROM memory_input_authorizations WHERE source_id=$1 AND input_key=$2 ORDER BY received_at,scope',[sourceId,inputKey])).map(row=>({scope:String(row.scope),binding:row.binding_json?memoryRecipeBindingSchema.parse(row.binding_json):undefined,contextTime:new Date(Number(row.received_at)).toISOString(),authorized:Boolean(row.authorized&&row.revoked_at===null)}));}
  async revokeDisabled(){if(!this.recipes)return;this.store.db.afterCommit(()=>this.notifyInvalidated());let changed=false;for(const row of await this.store.db.all('SELECT source_id,input_key,scope,binding_json FROM memory_input_authorizations WHERE authorized AND revoked_at IS NULL')){
    if(!row.binding_json||!await this.recipes.enabled(String(row.source_id),memoryRecipeBindingSchema.parse(row.binding_json))){await this.store.db.run('UPDATE memory_input_authorizations SET revoked_at=$1 WHERE source_id=$2 AND input_key=$3 AND scope=$4',[new Date(this.now()),row.source_id,row.input_key,row.scope]);changed=true;}
  }if(changed)await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION);}
  async available(sourceId:string,inputKey:string,jobId?:string,scopeId=DEFAULT_MEMORY_INPUT_SCOPE):Promise<boolean> {
    const row=await this.store.db.get('SELECT authorized,job_id,revoked_at FROM memory_input_authorizations WHERE source_id=$1 AND input_key=$2 AND scope=$3',[sourceId,inputKey,scopeId]) as {authorized:boolean;job_id:string|null;revoked_at:Date|null}|undefined;
    return Boolean(row?.authorized&&row.revoked_at===null&&(!row.job_id||jobId!==undefined&&row.job_id===jobId));
  }
  /** Claim atomically with the queue receipt. Recovery may reclaim only its own job. */
  async claim(sourceId:string,inputKey:string,jobId:string,scopeId=DEFAULT_MEMORY_INPUT_SCOPE):Promise<boolean> {
    if(!this.store.db.inTransaction)throw Error('Memory authorization claim requires a queue transaction');
    z.string().min(1).max(128).parse(jobId);
    const ok=Boolean((await this.store.db.run(`UPDATE memory_input_authorizations SET job_id=$1 WHERE source_id=$2 AND input_key=$3 AND scope=$4
      AND authorized AND revoked_at IS NULL AND (job_id IS NULL OR job_id=$5)`,[jobId,sourceId,inputKey,scopeId,jobId])).changes);
    if(ok)await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION);
    return ok;
  }
  /** Every member retains its own receipt. A failed claim cannot consume a prefix. */
  async claimMany(grants:readonly AutomaticMemoryGrant[],jobId:string):Promise<boolean> {
    if(!this.store.db.inTransaction)throw Error('Memory package authorization requires a queue transaction');
    const selected=grants.map(grant=>automaticMemoryGrantSchema.parse(grant)),keys=selected.map(grant=>JSON.stringify(grant));
    if(!selected.length||new Set(keys).size!==keys.length)throw Error('Invalid Memory package grants');
    const unavailable=new Error('Grant unavailable');
    try{
      return await this.store.db.transaction(async()=>{
        for(const grant of selected.sort((a,b)=>JSON.stringify(a).localeCompare(JSON.stringify(b)))){
          if(!await this.claim(grant.sourceId,grant.inputKey,jobId,grant.scope))throw unavailable;
        }
        return true;
      });
    }catch(error){if(error===unavailable)return false;throw error;}
  }
  /** Revalidation requires an actual durable claim by this exact job, not a caller-supplied tuple alone. */
  async assertClaimed(raw:AutomaticMemoryGrant,jobId:string):Promise<void> {
    const grant=automaticMemoryGrantSchema.parse(raw);z.string().min(1).max(128).parse(jobId);
    const row=await this.store.db.get('SELECT authorized,revoked_at,job_id FROM memory_input_authorizations WHERE source_id=$1 AND input_key=$2 AND scope=$3',[grant.sourceId,grant.inputKey,grant.scope]);
    if(!row?.authorized||row.revoked_at!==null||row.job_id!==jobId)throw Error('Memory input authorization is unavailable');
  }
  async forgetSource(sourceId:string):Promise<void> {const res=await this.store.db.run('DELETE FROM memory_input_authorizations WHERE source_id=$1',[sourceId]);if(res.changes)await bumpProjectionRevision(this.store.db,IDEAS_BASE_REVISION);this.store.db.afterCommit(()=>this.notifyInvalidated());}
}
