import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {EvidenceStore as Store,StoreError} from './evidence-store.js';
import type {MemoryStrategies} from './memory-strategies.js';
import {memoryIntegrationBindingSchema,memoryStrategyRefSchema} from './memory-strategy-contract.js';
import {memoryEventWatermark} from './memory-lifecycle-events.js';
import {defaultMemoryIntegrationRecipe} from './memory-integration-policy.js';

export const memoryIntegrationSelectionSchema=z.object({activation:z.string().uuid(),afterSequence:z.number().int().min(0),binding:memoryIntegrationBindingSchema.nullable()}).strict();
export type MemoryIntegrationSelection=z.infer<typeof memoryIntegrationSelectionSchema>;
const settingKey='memory-integration-selection';

/** A selection applies to new memory events, never an implicit history replay. */
export class MemoryIntegrationSettings {
  onApplied?:(through:number)=>void;
  constructor(private store:Store,private strategies:MemoryStrategies){
    if(!store.db.prepare('SELECT 1 FROM runtime_state WHERE key=?').get(settingKey))this.save(this.newSelection(strategies.resolveIntegration(defaultMemoryIntegrationRecipe).binding));
    else this.selection(); // Recover before a first post-restart append can reuse the old cutoff.
  }
  private latest(){
    if(!this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='memory_events'").get())return 0;
    return Number(this.store.db.prepare("SELECT coalesce(max(rowid),0) n FROM memory_events WHERE kind='memory_event' AND revision='memory'").get()!.n);
  }
  private newSelection(binding:MemoryIntegrationSelection['binding']):MemoryIntegrationSelection{return {activation:randomUUID(),afterSequence:this.latest(),binding};}
  private save(value:MemoryIntegrationSelection){const json=JSON.stringify(value);this.store.db.prepare('INSERT INTO runtime_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(settingKey,json);}
  selection(){
    const value=memoryIntegrationSelectionSchema.parse(JSON.parse(String(this.store.db.prepare('SELECT value FROM runtime_state WHERE key=?').get(settingKey)!.value)));
    // Preserve the activation and recipe pin. Only a cutoff beyond the entire
    // append-only journal proves that the old rowid sequence was lost.
    if(value.afterSequence>0){
      const high=memoryEventWatermark(this.store.db);
      if(high!==undefined&&value.afterSequence>high){
        value.afterSequence=0;
        this.save(value);
      }
    }
    return value;
  }
  view(){const selection=this.selection();let available=false;if(selection.binding)try{this.strategies.resolvePinnedIntegration(selection.binding);available=true;}catch{}return {...selection,available};}
  current(selection:MemoryIntegrationSelection){return JSON.stringify(this.selection())===JSON.stringify(selection);}
  configure(raw:unknown){
    const input=z.object({recipe:memoryStrategyRefSchema.nullable()}).strict().parse(raw);
    let binding:MemoryIntegrationSelection['binding'];try{binding=input.recipe?this.strategies.resolveIntegration(input.recipe).binding:null;}catch{throw new StoreError('Memory integration recipe is unavailable',409);}
    const db=this.store.db;db.exec('BEGIN IMMEDIATE');let next:MemoryIntegrationSelection;
    try{
      const previous=this.selection();if(JSON.stringify(previous.binding)===JSON.stringify(binding)){db.exec('COMMIT');return this.view();}
      next=this.newSelection(binding);this.save(next);db.exec('COMMIT');
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
    this.onApplied?.(next.afterSequence);return this.view();
  }
  eligible(ids:readonly string[],afterSequence:number,through:number){const allowed=new Set(this.store.db.prepare("SELECT DISTINCT item_id AS entity FROM memory_events WHERE kind='memory_event' AND revision='memory' AND rowid>? AND rowid<=? AND item_id IN (SELECT value FROM json_each(?))").all(afterSequence,through,JSON.stringify(ids)).map(r=>String(r.entity)));return ids.filter(id=>allowed.has(id));}
}

/** Consumer-facing integration selection surface. Epoch and pin checks stay
 * inside the owner; callers only read or replace the durable selection. */
export type MemoryIntegrationSettingsPort=Pick<MemoryIntegrationSettings,'onApplied'|'selection'|'view'|'current'|'configure'|'eligible'>;
