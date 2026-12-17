import {z} from 'zod';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import type {MemoryStrategies} from './memory-strategies.js';
import {memoryRecipeBindingSchema,memoryStrategyRefSchema,type MemoryRecipeBinding} from './memory-strategy-contract.js';
import {isCaptureMemorySource} from './capture-memory-source.js';
import {DAILY_EVENT_RECIPE_IDS,SINGLE_PASS_PERSONAL_RECIPE,SINGLE_PASS_DAILY_RECIPE} from './memory-range-selection-policy.js';
import {installSchemaPlan} from './schema-installation.js';
import {memoryRecipeSettingsSchemaInstallation} from './memory-settings-schema.js';

export const memoryRecipeScope=(binding:MemoryRecipeBinding)=>'recipe/'+sha256(JSON.stringify(binding));
const bindingsSchema=z.array(memoryRecipeBindingSchema).min(1).max(10);
const selectionSchema=z.array(memoryStrategyRefSchema).min(1).max(10).refine(values=>new Set(values.map(v=>v.id+'@'+v.version)).size===values.length,'Duplicate Memory recipe');
export type MemoryRecipeDefaultScope='capture'|'lark-docs';
const defaultScopeSchema=z.enum(['capture','lark-docs']);
export const memoryRecipeSettingsQuery=z.object({sourceId:z.string().min(1).max(256).optional(),scope:defaultScopeSchema.optional()}).strict().refine(value=>!(value.sourceId&&value.scope),'Choose source or category defaults');

/** Owner strategy selection is separate from installation. Persist exact selected
 * definitions; installed versions never change a saved selection. */
export class MemoryRecipeSettings {
  onChange?:()=>void;
  onApplied?:()=>void;
  constructor(private store:Store,private strategies:MemoryStrategies){
    installSchemaPlan(store.db,[memoryRecipeSettingsSchemaInstallation]);
    this.initializeDefaults();
  }
  private stored(id:string){return this.store.db.prepare("SELECT metadata_json AS json FROM memory_control_state WHERE id=? AND kind='memory_recipe_setting'").get('mrs:'+id);}
  private insert(id:string,selection:MemoryRecipeBinding[]){
    const json=JSON.stringify(selection),now=new Date().toISOString();
    this.store.db.prepare("INSERT INTO memory_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,'','memory_recipe_setting','1','',?,1,?,?)").run('mrs:'+id,json,now,now);
  }
  private initializeDefaults(){
    const fresh=!this.stored('default'),current=this.strategies.resolve(SINGLE_PASS_PERSONAL_RECIPE).binding,
      daily=this.strategies.resolve(SINGLE_PASS_DAILY_RECIPE).binding;
    // A new vault starts from the current single-pass defaults directly. An
    // existing vault keeps its saved general/category selections intact.
    if(fresh)this.insert('default',[current]);
    const base=fresh?[current]:this.selection();
    for(const id of ['capture-default','lark-docs-default'])if(!this.stored(id))this.insert(id,base.some(binding=>(DAILY_EVENT_RECIPE_IDS as readonly string[]).includes(binding.recipe.id))?base:[...base,daily]);
  }
  private key(sourceId?:string,scope?:MemoryRecipeDefaultScope){return sourceId===undefined?scope?scope+'-default':'default':'source:'+sourceId;}
  private sourceDefault(sourceId:string){
    const source=this.store.db.prepare("SELECT config_json AS json FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(sourceId);
    if(!source)return 'default';
    const value=JSON.parse(String(source.json));
    return isCaptureMemorySource(sourceId,value.deviceId)?'capture-default':value.kind==='lark-docs'?'lark-docs-default':'default';
  }
  private source(sourceId?:string){if(sourceId!==undefined&&!this.store.db.prepare("SELECT 1 FROM sources WHERE id=? AND json_extract(config_json,'$.id') IS NOT NULL").get(sourceId))throw new StoreError('Source not found',404);}
  selection(sourceId?:string,scope?:MemoryRecipeDefaultScope):MemoryRecipeBinding[]{
    const own=sourceId===undefined?undefined:this.stored(this.key(sourceId));
    if(own)return bindingsSchema.parse(JSON.parse(String(own.json)));
    const setting=sourceId===undefined?this.key(undefined,scope):this.sourceDefault(sourceId);
    return bindingsSchema.parse(JSON.parse(String(this.stored(setting)!.json)));
  }
  enabled(sourceId:string,binding:MemoryRecipeBinding){
    const scope=memoryRecipeScope(binding);return this.selection(sourceId).some(selected=>memoryRecipeScope(selected)===scope);
  }
  available(binding:MemoryRecipeBinding){try{this.strategies.resolvePinned(binding);return true;}catch{return false;}}
  view(sourceId?:string,scope?:MemoryRecipeDefaultScope){this.source(sourceId);const own=sourceId===undefined?undefined:this.stored(this.key(sourceId));return {sourceId:sourceId??null,...(scope?{scope}:{}),inherited:sourceId!==undefined&&!own,items:this.selection(sourceId,scope).map(binding=>({binding,available:this.available(binding)}))};}
  configure(raw:unknown){
    const input=z.object({sourceId:z.string().min(1).max(256).optional(),scope:defaultScopeSchema.optional(),recipes:selectionSchema.nullable()}).strict().refine(value=>!(value.sourceId&&value.scope),'Choose source or category defaults').refine(value=>value.sourceId!==undefined||value.scope!==undefined||value.recipes===null||value.recipes.length<=9,'General defaults allow at most nine recipes').parse(raw);this.source(input.sourceId);
    const db=this.store.db;db.exec('BEGIN IMMEDIATE');
    try{
    if(input.recipes===null){if(input.sourceId===undefined)throw new StoreError('Only a source override can inherit defaults',400);this.store.db.prepare("DELETE FROM memory_control_state WHERE id=? AND kind='memory_recipe_setting'").run('mrs:'+this.key(input.sourceId));}
    else{
      let selected:MemoryRecipeBinding[];
      try{selected=input.recipes.map(ref=>this.strategies.resolve(ref).binding);}catch{throw new StoreError('Memory recipe is unavailable',409);}
      const json=JSON.stringify(selected),now=new Date().toISOString();
      this.store.db.prepare("INSERT INTO memory_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'memory_recipe_setting','1','',?,1,?,?) ON CONFLICT(id) DO UPDATE SET item_id=excluded.item_id,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at").run('mrs:'+this.key(input.sourceId,input.scope),input.sourceId??'',json,now,now);
    }
      // Revocation is committed with enablement, so a crash between saving the
      // selection and cancelling a provider cannot resurrect old permission.
      this.onChange?.();db.exec('COMMIT');
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
    this.onApplied?.();return this.view(input.sourceId,input.scope);
  }
}

/** Consumer-facing selection surface. The owner installs cross-domain change
 * callbacks; consumers only read or configure the durable selection. */
export type MemoryRecipeSettingsPort=Pick<MemoryRecipeSettings,'onChange'|'onApplied'|'selection'|'enabled'|'available'|'view'|'configure'>;
