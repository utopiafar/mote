import {z} from 'zod';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import type {MemoryStrategies} from './memory-strategies.js';
import {memoryRecipeBindingSchema,memoryStrategyRefSchema,type MemoryRecipeBinding} from './memory-strategy-contract.js';
import {isCaptureMemorySource} from './capture-memory-source.js';
import {DAILY_EVENT_RECIPE_IDS,SINGLE_PASS_PERSONAL_RECIPE,SINGLE_PASS_DAILY_RECIPE} from './memory-range-selection-policy.js';
import {lockEvidence} from './pg-evidence.js';

export const memoryRecipeScope=(binding:MemoryRecipeBinding)=>'recipe/'+sha256(JSON.stringify(binding));
const bindingsSchema=z.array(memoryRecipeBindingSchema).min(1).max(10);
const selectionSchema=z.array(memoryStrategyRefSchema).min(1).max(10).refine(values=>new Set(values.map(v=>v.id+'@'+v.version)).size===values.length,'Duplicate Memory recipe');
export type MemoryRecipeDefaultScope='capture'|'lark-docs';
const defaultScopeSchema=z.enum(['capture','lark-docs']);
export const memoryRecipeSettingsQuery=z.object({sourceId:z.string().min(1).max(256).optional(),scope:defaultScopeSchema.optional()}).strict().refine(value=>!(value.sourceId&&value.scope),'Choose source or category defaults');

/** Owner strategy selection is separate from installation. Persist exact selected
 * definitions; installed versions never change a saved selection. */
export class MemoryRecipeSettings {
  onChange?:()=>void|Promise<void>;
  onApplied?:()=>void;
  constructor(private store:Store,private strategies:MemoryStrategies){
  }
  async initialize(){
    await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['memory:recipe-settings']);
      await this.initializeDefaults();
    });
  }
  private async stored(id:string){return await this.store.db.get("SELECT metadata_json::text AS json FROM memory_control_state WHERE id=$1 AND kind='memory_recipe_setting'",['mrs:'+id]);}
  private async insert(id:string,selection:MemoryRecipeBinding[]){
    const json=JSON.stringify(selection),now=new Date().toISOString();
    await this.store.db.run("INSERT INTO memory_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,'','memory_recipe_setting','1','',$2,true,$3,$4)",['mrs:'+id,json,now,now]);
  }
  private async initializeDefaults():Promise<void>{
    const fresh=!await this.stored('default'),current=this.strategies.resolve(SINGLE_PASS_PERSONAL_RECIPE).binding,
      daily=this.strategies.resolve(SINGLE_PASS_DAILY_RECIPE).binding;
    // A new vault starts from the current single-pass defaults directly. An
    // existing vault keeps its saved general/category selections intact.
    if(fresh)await this.insert('default',[current]);
    const base=fresh?[current]:await this.selection();
    for(const id of ['capture-default','lark-docs-default'])if(!await this.stored(id))await this.insert(id,base.some(binding=>(DAILY_EVENT_RECIPE_IDS as readonly string[]).includes(binding.recipe.id))?base:[...base,daily]);
  }
  private key(sourceId?:string,scope?:MemoryRecipeDefaultScope){return sourceId===undefined?scope?scope+'-default':'default':'source:'+sourceId;}
  private async sourceDefault(sourceId:string){
    const source=await this.store.db.get("SELECT config_json::text AS json FROM sources WHERE id=$1 AND config_json->>'id' IS NOT NULL",[sourceId]);
    if(!source)return 'default';
    const value=JSON.parse(String(source.json));
    return isCaptureMemorySource(sourceId,value.deviceId)?'capture-default':value.kind==='lark-docs'?'lark-docs-default':'default';
  }
  private async source(sourceId?:string){if(sourceId!==undefined&&!await this.store.db.get("SELECT 1 FROM sources WHERE id=$1 AND config_json->>'id' IS NOT NULL",[sourceId]))throw new StoreError('Source not found',404);}
  async selection(sourceId?:string,scope?:MemoryRecipeDefaultScope):Promise<MemoryRecipeBinding[]>{
    const own=sourceId===undefined?undefined:await this.stored(this.key(sourceId));
    if(own)return bindingsSchema.parse(JSON.parse(String(own.json)));
    const setting=sourceId===undefined?this.key(undefined,scope):await this.sourceDefault(sourceId);
    let value=await this.stored(setting);
    if(!value){await this.initialize();value=await this.stored(setting);}
    return bindingsSchema.parse(JSON.parse(String(value!.json)));
  }
  async enabled(sourceId:string,binding:MemoryRecipeBinding){
    const scope=memoryRecipeScope(binding);return (await this.selection(sourceId)).some(selected=>memoryRecipeScope(selected)===scope);
  }
  available(binding:MemoryRecipeBinding){try{this.strategies.resolvePinned(binding);return true;}catch{return false;}}
  async view(sourceId?:string,scope?:MemoryRecipeDefaultScope){await this.source(sourceId);const own=sourceId===undefined?undefined:await this.stored(this.key(sourceId));return {sourceId:sourceId??null,...(scope?{scope}:{}),inherited:sourceId!==undefined&&!own,items:(await this.selection(sourceId,scope)).map(binding=>({binding,available:this.available(binding)}))};}
  async configure(raw:unknown){
    const input=z.object({sourceId:z.string().min(1).max(256).optional(),scope:defaultScopeSchema.optional(),recipes:selectionSchema.nullable()}).strict().refine(value=>!(value.sourceId&&value.scope),'Choose source or category defaults').refine(value=>value.sourceId!==undefined||value.scope!==undefined||value.recipes===null||value.recipes.length<=9,'General defaults allow at most nine recipes').parse(raw);await this.source(input.sourceId);
    const db=this.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['memory:recipe-settings']);
    if(input.recipes===null){if(input.sourceId===undefined)throw new StoreError('Only a source override can inherit defaults',400);await this.store.db.run("DELETE FROM memory_control_state WHERE id=$1 AND kind='memory_recipe_setting'",['mrs:'+this.key(input.sourceId)]);}
    else{
      let selected:MemoryRecipeBinding[];
      try{selected=input.recipes.map(ref=>this.strategies.resolve(ref).binding);}catch{throw new StoreError('Memory recipe is unavailable',409);}
      const json=JSON.stringify(selected),now=new Date().toISOString();
      await this.store.db.run("INSERT INTO memory_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'memory_recipe_setting','1','',$3,true,$4,$5) ON CONFLICT(id) DO UPDATE SET item_id=excluded.item_id,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at",['mrs:'+this.key(input.sourceId,input.scope),input.sourceId??'',json,now,now]);
    }
      // Revocation is committed with enablement, so a crash between saving the
      // selection and cancelling a provider cannot resurrect old permission.
      await this.onChange?.();
      tx.afterCommit(()=>this.onApplied?.());
      return await this.view(input.sourceId,input.scope);
    });
  }
}

/** Consumer-facing selection surface. The owner installs cross-domain change
 * callbacks; consumers only read or configure the durable selection. */
export type MemoryRecipeSettingsPort=Pick<MemoryRecipeSettings,'onChange'|'onApplied'|'selection'|'enabled'|'available'|'view'|'configure'>;
