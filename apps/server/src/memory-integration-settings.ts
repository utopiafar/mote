import {memoryEventWatermark} from './memory-lifecycle-events.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {EvidenceStore as Store,StoreError} from './evidence-store.js';
import type {MemoryStrategies} from './memory-strategies.js';
import {memoryIntegrationBindingSchema,memoryStrategyRefSchema} from './memory-strategy-contract.js';
import {lockEvidence} from './pg-evidence.js';
import {defaultMemoryIntegrationRecipe} from './memory-integration-policy.js';

export const memoryIntegrationSelectionSchema=z.object({activation:z.string().uuid(),afterSequence:z.number().int().min(0),binding:memoryIntegrationBindingSchema.nullable()}).strict();
export type MemoryIntegrationSelection=z.infer<typeof memoryIntegrationSelectionSchema>;
const settingKey='memory-integration-selection';

/** A selection applies to new memory events, never an implicit history replay. */
export class MemoryIntegrationSettings {
  onApplied?:(through:number)=>void|Promise<void>;
  constructor(private store:Store,private strategies:MemoryStrategies){}
  async initialize(){
    await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['memory:integration']);
      if(!await tx.get('SELECT 1 FROM runtime_state WHERE key=$1',[settingKey])){
        await this.save(await this.newSelection(this.strategies.resolveIntegration(defaultMemoryIntegrationRecipe).binding));
      }else{
        const saved=await this.selection();
        // A replaced journal can reuse old numbers. Repair only an impossible
        // cutoff, before a new episode is allowed to consume sequence one.
        if(saved.afterSequence>await memoryEventWatermark(this.store.db))await this.save({...saved,afterSequence:0});
      }
    });
  }
  private async newSelection(binding:MemoryIntegrationSelection['binding']):Promise<MemoryIntegrationSelection>{
    const row=await this.store.db.get("SELECT max(seq) AS n FROM memory_lifecycle_events WHERE kind='memory'");
    return {activation:randomUUID(),afterSequence:Number(row?.n??0),binding};
  }
  private async save(value:MemoryIntegrationSelection){
    await this.store.db.run('INSERT INTO runtime_state(key,value) VALUES($1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=now()',[settingKey,JSON.stringify(value)]);
  }
  async selection(){
    const row=await this.store.db.get<{value:string}>('SELECT value FROM runtime_state WHERE key=$1',[settingKey]);
    if(!row)throw new StoreError('Memory integration is unavailable',503);
    return memoryIntegrationSelectionSchema.parse(JSON.parse(row.value));
  }
  async view(){const selection=await this.selection();let available=false;if(selection.binding)try{this.strategies.resolvePinnedIntegration(selection.binding);available=true;}catch{}return {...selection,available};}
  async current(selection:MemoryIntegrationSelection){return JSON.stringify(await this.selection())===JSON.stringify(selection);}
  configure(raw:unknown){
    const input=z.object({recipe:memoryStrategyRefSchema.nullable()}).strict().parse(raw);
    let binding:MemoryIntegrationSelection['binding'];try{binding=input.recipe?this.strategies.resolveIntegration(input.recipe).binding:null;}catch{throw new StoreError('Memory integration recipe is unavailable',409);}
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['memory:integration']);
      const previous=await this.selection();
      if(JSON.stringify(previous.binding)===JSON.stringify(binding))return this.view();
      const next=await this.newSelection(binding);
      await this.save(next);
      await this.onApplied?.(next.afterSequence);
      return this.view();
    });
  }
  async eligible(ids:readonly string[],afterSequence:number,through:number){
    const allowed=new Set((await this.store.db.all(`SELECT DISTINCT memory_id FROM memory_lifecycle_events
      WHERE kind='memory' AND seq>$1 AND seq<=$2 AND memory_id=ANY($3::text[])`,[afterSequence,through,ids])).map(r=>r.memory_id));
    return ids.filter(id=>allowed.has(id));
  }
}

/** Consumer-facing integration selection surface. Epoch and pin checks stay
 * inside the owner; callers only read or replace the durable selection. */
export type MemoryIntegrationSettingsPort=Pick<MemoryIntegrationSettings,'onApplied'|'selection'|'view'|'current'|'configure'|'eligible'>;
