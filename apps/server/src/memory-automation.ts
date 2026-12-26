import type {PgDatabase} from './pg-database.js';
import {lockEvidence} from './pg-evidence.js';
import {z} from 'zod';
import {sha256,StoreError} from './evidence-store.js';

export interface MemoryAutomationStore {readonly db:PgDatabase}
type Awaitable<T>=T|Promise<T>;
const initialState:MemoryAutomationState={revision:1,generation:1,desired:true};

export const memoryControlCommandSchema=z.object({expectedRevision:z.number().int().positive(),operationId:z.string().uuid()}).strict();
export type MemoryAutomationState={revision:number;generation:number;desired:boolean;cutoff?:number;stopRequested?:boolean};
export type MemoryAutomaticWorkCounts={queued:number;running:number;checkpointed:number;resultUnknown:number};

/** New-input admission and existing-operation authority are intentionally
 * separate. A normal pause never invalidates an already persisted receipt. */
export class MemoryAutomation {
  onResume?:()=>Awaitable<void>;
  onStop?:()=>Awaitable<void|(()=>void)>;
  counts:()=>Awaitable<MemoryAutomaticWorkCounts>=()=>({queued:0,running:0,checkpointed:0,resultUnknown:0});
  constructor(readonly store:MemoryAutomationStore,private readonly now=Date.now){}
  async initialize(){
    await this.store.db.run("INSERT INTO runtime_state(key,value) VALUES('memory-automation',$1) ON CONFLICT DO NOTHING",[JSON.stringify(initialState)]);
  }
  async state():Promise<MemoryAutomationState>{
    const row=await this.store.db.get<{value:string}>("SELECT value FROM runtime_state WHERE key='memory-automation'");
    if(!row)throw new StoreError('Memory automation is unavailable',503);
    return JSON.parse(row.value);
  }
  private write<T>(fn:()=>Promise<T>){
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['memory:automation']);
      return fn();
    });
  }
  async accepting(){
    // Serialize a newly accepted input with owner stop, including the receipt insert.
    if(this.store.db.inTransaction)await this.store.db.transaction(tx=>lockEvidence(tx,['memory:automation']));
    const state=await this.state();
    return state.desired;
  }
  async view(){const state=await this.state(),counts=await this.counts(),pending=counts.queued+counts.running+counts.checkpointed+counts.resultUnknown;
    return {...state,...counts,state:state.desired?'enabled' as const:pending?(state.stopRequested?'stopping' as const:'draining' as const):'paused' as const};
  }
  private async save(state:MemoryAutomationState){
    await this.store.db.run("UPDATE runtime_state SET value=$1,updated_at=now() WHERE key='memory-automation'",[JSON.stringify(state)]);
  }
  async command(kind:'pause'|'resume'|'stop',raw:unknown){
    const input=memoryControlCommandSchema.parse(raw),fingerprint=sha256(JSON.stringify({kind,...input})),db=this.store.db;
    return this.write(async()=>{
      const id='mcc:'+input.operationId;
      const prior=await db.get("SELECT content_text AS fingerprint FROM memory_control_state WHERE id=$1 AND kind='mem_ctrl_cmd'",[id]);
      if(prior){
        if(prior.fingerprint!==fingerprint)throw new StoreError('Memory command identity conflict',409);
        return this.view();
      }
      const state=await this.state();
      if(state.revision!==input.expectedRevision)throw new StoreError('Memory settings changed; refresh before applying',409);
      if(kind==='resume'){
        if(!state.desired){await this.onResume?.();state.desired=true;state.generation++;}
        delete state.stopRequested;
      }else{
        if(state.desired){state.desired=false;state.cutoff=this.now();}
        if(kind==='stop'){
          const cleanup=await this.onStop?.();
          if(cleanup)db.afterCommit(cleanup);
          state.stopRequested=true;
        }
      }
      state.revision++;await this.save(state);
      await db.run(`INSERT INTO memory_control_state(id,item_id,kind,content_text,created_at,updated_at)
        VALUES($1,$2,'mem_ctrl_cmd',$3,$4,$4)`,[id,input.operationId,fingerprint,new Date(this.now())]);
      return this.view();
    });
  }
  touch(){return this.write(async()=>{const state=await this.state();state.revision++;await this.save(state);});}
}
