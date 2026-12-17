import {installSchemaPlan} from './schema-installation.js';
import {sourcePipelineSchemaInstallation} from './source-state-schema.js';
import {forgetRetiredConversationRoots} from './conversation-retention.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {z} from 'zod';
import {MaterialMemoryWork,type MaterialMemoryRunner,type MemoryWorkCandidate} from './material-memory-work.js';
import type {Context,Plugin} from '@deepseek-ai/cordis';
import {PluginResourceScope,PluginEpochs,type HostScope} from './runtime-scope.js';
import type {SourceConnection,SourceItem} from '@mote/shared';
import {materialId,type CodingArchiveSnapshot,type MaterialAppendDraft,type MaterialDraft,type MaterialStore} from './materials.js';
import {SourceArchive,archiveHash} from './source-archive.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {SourceRecipeExecutor,type RecipeSnapshot} from './source-recipe-executor.js';
import {recipeFingerprint} from './recipe-contract.js';
import type {InstalledRecipe} from './recipe-registry.js';
import {SourceArchiveRawReader} from './source-archive-reader.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
import {publishStepOperationChanges} from './operation-projection.js';

type WorkRow={id:string;source_id:string;pipeline_id:string;version:string;group_key:string;state:string;error:string|null;updated_at:number;material_ref:string|null;generation:number;archive_checkpoint:string|null;memory_trigger:'source'|'rebuild';
  recipe_id:string|null;recipe_version:string|null;recipe_definition_fingerprint:string|null;recipe_config_fingerprint:string|null;recipe_component_pins:string|null};
type GroupInput={workId:string;sourceId:string;pipelineId:string;version:string;group:string;generation:number;checkpoint:string|null;memoryTrigger:'source'|'rebuild';
  recipeId:string|null;recipeVersion:string|null;recipeDefinitionFingerprint:string|null;recipeConfigFingerprint:string|null;recipeComponentPins:string|null;
  sourceFingerprint:string;configFingerprint:string;policyFingerprint:string;reprocess:'deterministic'|'manual'};
type PreparedGroup={installationEpoch:string|undefined;componentEpochs:string|undefined;draft:MaterialDraft|MaterialAppendDraft|undefined;pipeline:SourcePipeline;recipe:InstalledRecipe|undefined;sourceJson:string;configJson:string|null;checkpoint:string;policyFingerprint:string;
  priorRevision:string|null;codingSnapshot?:CodingArchiveSnapshot;
  options:z.infer<typeof configuration>};
const STEP_KIND='source.archive-group';
const stepId=(id:string,generation:number)=>`source.archive-group:${id}:${generation}`;

export interface SourcePipeline {
  id:string;version:string;priority?:number;featureId?:string;
  /** Explicit protocol/source kinds only, never semantic classification. */
  sourceKinds:string[];
  storage:'records'|'archive';
  index:'none'|'material';
  modelInput:'material';
  /** Default named outputs for Memory recipes without their own requirements. */
  memoryDependencies?:string[];
  /** A declarative recipe pins trusted implementations used by this pipeline. */
  recipe?:{id:string;version:string};
  /** Historical model work requires an explicit user request; only declared deterministic recipes replay automatically. */
  reprocess?:'deterministic'|'manual';
}
export class SourcePipelineRegistry {
  private entries=new Map<string,SourcePipeline>();
  private admissions=new Map<string,boolean>();
  private revision=0;
  readonly epochs:PluginEpochs;
  private declaredKinds=new Set<string>();
  constructor(scope?:HostScope){this.epochs=new PluginEpochs(scope);}
  authorityEpoch():number{return this.revision;}
  register(pipeline:SourcePipeline){
    if(!/^[a-z0-9.-]+$/.test(pipeline.id)||!pipeline.version||this.entries.has(pipeline.id)||!pipeline.sourceKinds.length||pipeline.modelInput!=='material'||!['records','archive'].includes(pipeline.storage)||!['none','material'].includes(pipeline.index)||pipeline.storage==='archive'&&!pipeline.recipe)throw Error('Invalid source pipeline');
    if([...this.entries.values()].some(p=>(p.priority??0)===(pipeline.priority??0)&&p.sourceKinds.some(kind=>pipeline.sourceKinds.includes(kind))))throw Error('Ambiguous source pipeline');
    pipeline.sourceKinds.forEach(kind=>this.declaredKinds.add(kind));
    const revoke=this.epochs.install(pipeline.id);this.entries.set(pipeline.id,pipeline);this.admissions.set(pipeline.id,true);this.revision++;return ()=>{revoke();if(this.entries.get(pipeline.id)===pipeline){this.entries.delete(pipeline.id);this.admissions.delete(pipeline.id);this.revision++;}};
  }
  start(id:string){if(this.entries.has(id)){this.admissions.set(id,true);this.revision++;}}
  quiesce(id:string){if(this.entries.has(id)){this.admissions.set(id,false);this.revision++;}}
  accepting(id:string){return this.admissions.get(id)===true;}
  declared(kind:string){return this.declaredKinds.has(kind);}
  get(id:string){return this.entries.get(id);}
  forKind(kind:string){return [...this.entries.values()].filter(p=>p.sourceKinds.includes(kind)).sort((a,b)=>(b.priority??0)-(a.priority??0))[0];}
  list(){return [...this.entries.values()].map(policy=>({...policy}));}
}
declare module '@deepseek-ai/cordis' {interface Context {moteSourcePipelines:SourcePipelineRegistry;}}
/** Cordis owns installation; host owns receipts, durable work and atomic publication.
 * There is one work row per logical group, never one SQL row per raw event. */
export class SourcePipelineRuntime {
  readonly registry:SourcePipelineRegistry;readonly recipes:SourceRecipeExecutor;readonly context:Context;readonly archive:SourceArchive;
  private readonly resources:PluginResourceScope;
  readonly engine:ExecutionEngine;private readonly ownsEngine:boolean;private readonly unregisterHandler:()=>Promise<void>;private closing?:Promise<void>;private stopped=false;private accepting=true;private initializing=true;
  // Engine cancellation fences publication before an uncooperative plugin exits.
  private tasks=new Set<Promise<unknown>>();
  readonly memoryWork:MaterialMemoryWork;
  readonly ready:Promise<void>;
  private productConsumer?:{observeProducts:(ref:string,bindingIds:readonly string[])=>void};
  setProductConsumer(consumer:{observeProducts:(ref:string,bindingIds:readonly string[])=>void}){this.productConsumer=consumer;}
  constructor(readonly store:Store,readonly materials:MaterialStore,plugins:Plugin[]=[],scope:HostScope,executor?:ExecutionEngine,memoryWork?:MaterialMemoryWork,handlers?:Pick<ExecutionEngine,'register'>){
    scope.assertCurrent();
    this.resources=new PluginResourceScope(undefined,'Source pipeline plugin scope disposal failed');
    this.registry=new SourcePipelineRegistry(scope);this.recipes=new SourceRecipeExecutor(scope);
    scope.defer(()=>this.resources.close());
    this.engine=executor??new ExecutionEngine(store);this.ownsEngine=!executor;
    materials.bindIndexEngine(this.engine);
    this.archive=new SourceArchive(store);
    // Ready children publish ports while the owning domain is still preparing.
    const services=scope.cordis.plugin((context:Context)=>{
      context.provide('moteSourcePipelines',this.registry);context.provide('moteSourceRecipes',this.recipes);
    });
    this.context=services.ctx;
    this.resources.retire(()=>services.dispose());
    installSchemaPlan(store.db,[sourcePipelineSchemaInstallation]);
    this.memoryWork=memoryWork??new MaterialMemoryWork(store,materials);
    this.unregisterHandler=(handlers??this.engine).register({kind:STEP_KIND,pool:'source.archive',concurrency:()=>2,policy:EXECUTION_POLICIES.orchestration,
      resourceKeys:step=>[`source.archive:${(step.input as unknown as GroupInput).workId}`],
      validate:step=>this.validWork(step),admit:step=>this.admitWork(step),
      execute:(step,signal)=>{const task=this.organizeGroup(step,signal);this.tasks.add(task);void task.finally(()=>this.tasks.delete(task)).catch(()=>{});return task;},commit:(step,result)=>this.publishGroup(step,result as PreparedGroup),
      project:step=>this.projectWork(step),classify:()=>new ExecutionFailure('permanent','organization_failed')});
    const install=async(plugin:Plugin)=>{
      const raw=plugin as {name?:string;inject?:unknown;apply?:Function};
      const applyFn=typeof plugin==='function'?plugin:raw.apply!;
      const wrapped={...(typeof plugin==='object'&&plugin?raw:{}),inject:Array.isArray(raw.inject)?raw.inject.filter(k=>k!=='moteMaterialCatalog'):raw.inject,apply:(c:Context,cfg:unknown)=>Reflect.apply(applyFn,plugin,[Object.create(c,{moteMaterialCatalog:{value:materials.catalog.registry,enumerable:true}}),cfg])} as Plugin;
      const fiber=this.context.plugin(wrapped);
      this.resources.defer(()=>fiber.dispose());
      await this.resources.join((async()=>{try{await fiber;}catch(error){try{await fiber.dispose();}catch(cleanup){throw new AggregateError([error,cleanup],'Source pipeline plugin initialization and disposal failed',{cause:error});}throw error;}})());
    };
    this.ready=(async()=>{try{await services;for(const plugin of plugins)await install(plugin);}finally{this.initializing=false;}})();
  }
  private assertAccepting(){if(!this.accepting||this.stopped||this.initializing)throw new StoreError('Source pipeline unavailable',409);}
  authorityEpoch():string{return `${this.registry.authorityEpoch()}:${Number(this.accepting)}:${Number(this.stopped)}:${Number(this.initializing)}`;}
  start(){if(this.stopped)throw new StoreError('Source pipeline unavailable',409);this.accepting=true;}
  quiesce(){this.accepting=false;}
  private recipeFor(pipeline:SourcePipeline,source:SourceConnection):InstalledRecipe|undefined {
    if(!pipeline.recipe){if(pipeline.storage==='records')return undefined;throw new StoreError('Source archive pipelines require a recipe',409);}
    let recipe:InstalledRecipe;
    try{recipe=this.recipes.resolve(pipeline.recipe.id,pipeline.recipe.version);}catch{throw new StoreError('Source recipe or component unavailable',409);}
    if(recipe.definition.accepts.sourceKind!==source.kind)throw new StoreError('Source recipe kind mismatch',409);
    return recipe;
  }
  private recipeMetadata(recipe:InstalledRecipe,sourceId:string,options=this.storedOptions(sourceId)){
    return {
      id:recipe.definition.id,version:recipe.definition.version,
      definitionFingerprint:recipe.definitionFingerprint,
      configFingerprint:recipeFingerprint({recipe:recipe.configFingerprint,sourceConfig:organizationOptions(options)}),
      componentPins:JSON.stringify(recipe.componentPins),
    };
  }
  private policyFingerprint(pipeline:SourcePipeline){return archiveHash({id:pipeline.id,version:pipeline.version,storage:pipeline.storage,index:pipeline.index,
    memoryDependencies:pipeline.memoryDependencies??['material'],recipe:pipeline.recipe??null,reprocess:pipeline.reprocess??'manual'});}
  private sourceFingerprint(json:string){if(!json)return archiveHash('');const source=JSON.parse(json) as SourceConnection;
    // Availability and intake retention govern future receipts. Neither may
    // reinterpret raw input already accepted for this immutable source identity.
    return archiveHash({id:source.id,kind:source.kind,deviceId:source.deviceId,platform:source.platform});}
  private input(step:ExecutionStep){return step.input as unknown as GroupInput;}
  private row(id:string){
    const raw=this.store.db.prepare("SELECT metadata_json FROM item_artifacts WHERE id=? AND kind='source_pipeline_work'").get(`sp_work:${id}`) as {metadata_json:string}|undefined;
    return raw?JSON.parse(raw.metadata_json) as WorkRow:undefined;
  }
  private saveWork(row:WorkRow){
    const ts=String(row.updated_at).padStart(16,'0');
    this.store.db.prepare(`INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      VALUES(?,?,'source_pipeline_work',?,?,?,1,?,?)
      ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`)
      .run(`sp_work:${row.id}`,row.source_id,row.state,row.material_ref??'',JSON.stringify(row),ts,ts);
  }
  private configJson(sourceId:string):string|null{
    return (this.store.db.prepare("SELECT metadata_json AS json FROM item_artifacts WHERE id=? AND kind='source_pipeline_config'").get(`sp_cfg:${sourceId}`) as {json:string}|undefined)?.json??null;
  }
  private binding(sourceId:string):{pipeline_id:string;storage:string|null}|undefined{
    const row=this.store.db.prepare("SELECT revision AS pipeline_id,content_text AS storage FROM item_artifacts WHERE id=? AND kind='source_pipeline_binding'").get(`sp_bind:${sourceId}`) as {pipeline_id:string;storage:string}|undefined;
    return row?{pipeline_id:row.pipeline_id,storage:row.storage||null}:undefined;
  }
  private enqueueWork(row:WorkRow){
    const db=this.store.db,sourceJson=String((db.prepare('SELECT json FROM source_connections WHERE id=?').get(row.source_id) as {json:string}|undefined)?.json??''),
      configJson=this.configJson(row.source_id);
    if(row.archive_checkpoint===null)throw new StoreError('Source work requires an immutable archive checkpoint',409);
    const pipeline=this.registry.get(row.pipeline_id);
    const input:GroupInput={workId:row.id,sourceId:row.source_id,pipelineId:row.pipeline_id,version:row.version,group:row.group_key,
      generation:row.generation,checkpoint:row.archive_checkpoint,memoryTrigger:row.memory_trigger,recipeId:row.recipe_id,recipeVersion:row.recipe_version,
      recipeDefinitionFingerprint:row.recipe_definition_fingerprint,recipeConfigFingerprint:row.recipe_config_fingerprint,
      recipeComponentPins:row.recipe_component_pins,sourceFingerprint:this.sourceFingerprint(sourceJson),configFingerprint:archiveHash(configJson),
      policyFingerprint:pipeline?this.policyFingerprint(pipeline):'',reprocess:pipeline?.reprocess??'manual'};
    return this.engine.enqueue(`source:${row.source_id}:${row.id}`,STEP_KIND,input as unknown as Record<string,unknown>,
      {id:stepId(row.id,row.generation),generation:{slot:'archive-group',version:String(row.generation)}});
  }
  private revoke(id:string){
    if(this.store.db.prepare("UPDATE jobs SET state='stale',fence=NULL,error='superseded',updated_at=? WHERE id=? AND state IN ('waiting','running')").run(Date.now(),id).changes)publishStepOperationChanges(this.store.db,id);
  }
  private validWork(step:ExecutionStep){
    try{
      const input=this.input(step),row=this.row(input.workId);if(!row||row.generation!==input.generation||row.source_id!==input.sourceId||row.pipeline_id!==input.pipelineId||row.version!==input.version||row.group_key!==input.group||row.archive_checkpoint!==input.checkpoint||row.memory_trigger!==input.memoryTrigger)return false;
      if(row.recipe_id!==input.recipeId||row.recipe_version!==input.recipeVersion||row.recipe_definition_fingerprint!==input.recipeDefinitionFingerprint||row.recipe_config_fingerprint!==input.recipeConfigFingerprint||row.recipe_component_pins!==input.recipeComponentPins)return false;
      const db=this.store.db,sourceJson=(db.prepare('SELECT json FROM source_connections WHERE id=?').get(row.source_id) as {json:string}|undefined)?.json??'',
        configJson=this.configJson(row.source_id);
      if(this.sourceFingerprint(sourceJson)!==input.sourceFingerprint||archiveHash(configJson)!==input.configFingerprint)return false;
      // Pausing a source stops new receipts at SourceStore. A receipt already
      // accepted into the archive still owns its pinned organization work.
      if(!sourceJson||!input.checkpoint)return false;
      return this.archive.groupCheckpoint(input.sourceId,input.group)===input.checkpoint;
    }catch{return false;}
  }
  private admitWork(step:ExecutionStep){
    if(!this.accepting||this.stopped||this.initializing)return new ExecutionFailure('waiting','source_pipeline_unavailable',1000);
    try{
      const input=this.input(step),pipeline=this.registry.get(input.pipelineId);
      if(!pipeline||pipeline.version!==input.version||pipeline.storage!=='archive'||this.policyFingerprint(pipeline)!==input.policyFingerprint)throw Error('pipeline_unavailable');
      const source=JSON.parse(String((this.store.db.prepare('SELECT json FROM source_connections WHERE id=?').get(input.sourceId) as {json:string}).json)) as SourceConnection;
      if(this.selected(source)!==pipeline)throw Error('pipeline_unavailable');
      const recipe=this.recipeFor(pipeline,source),options=this.storedOptions(input.sourceId);
      if(recipe){const metadata=this.recipeMetadata(recipe,input.sourceId,options);
        if(input.recipeId!==metadata.id||input.recipeVersion!==metadata.version||input.recipeDefinitionFingerprint!==metadata.definitionFingerprint||input.recipeConfigFingerprint!==metadata.configFingerprint||input.recipeComponentPins!==metadata.componentPins)throw Error('recipe_unavailable');
      }else throw Error('recipe_unavailable');
    }catch(error){return new ExecutionFailure('blocked',error instanceof Error&&error.message==='pipeline_unavailable'?'pipeline_unavailable':'recipe_unavailable');}
  }
  private async organizeGroup(step:ExecutionStep,signal:AbortSignal):Promise<PreparedGroup>{
    signal.throwIfAborted();if(!this.validWork(step))throw new ExecutionFailure('stale','input_changed');
    const input=this.input(step),db=this.store.db,pipeline=this.registry.get(input.pipelineId)!;
    const sourceJson=(db.prepare('SELECT json FROM source_connections WHERE id=?').get(input.sourceId) as {json:string}).json,
      configJson=this.configJson(input.sourceId),
      source=JSON.parse(sourceJson) as SourceConnection,options=configuration.parse(configJson?JSON.parse(configJson):{}),recipe=this.recipeFor(pipeline,source);
    const installationEpoch=this.registry.epochs.get(pipeline.id),componentEpochs=recipe?this.recipes.executionIdentity(recipe):undefined;
    // The reader and organizer run outside the engine transaction. This stage
    // may become asynchronous without changing its fenced host commit.
    const base=recipe?this.materials.codingBase(materialId(input.sourceId,input.group)):undefined;
    const scopedReader=recipe?new SourceArchiveRawReader(this.store,this.archive,{
      mayReadSource:id=>id===input.sourceId&&!signal.aborted&&this.validWork(step),
      mayReadGroup:(id,group)=>id===input.sourceId&&group===input.group&&!signal.aborted&&this.validWork(step),
    }):undefined;
    const snapshot=recipe?await this.recipes.snapshot(recipe,scopedReader!,source,input.group,signal,base):this.archive.currentSnapshot(input.sourceId,input.group);
    if(snapshot.checkpoint!==input.checkpoint)throw new ExecutionFailure('stale','archive_changed');
    signal.throwIfAborted();
    const draft=this.recipes.organize(recipe!,source,input.group,snapshot);
    signal.throwIfAborted();
    const priorRevision=draft?this.materials.revisionForWrite(draft.id):null;
    if(draft&&'mode' in draft&&base?.record.revision!==priorRevision)throw new ExecutionFailure('stale','material_changed');
    const pinned=recipe?snapshot as RecipeSnapshot:undefined;
    const codingSnapshot=pinned&&typeof pinned.headCount==='number'&&typeof pinned.appendEpoch==='number'?
      {checkpoint:pinned.checkpoint,headCount:pinned.headCount,appendEpoch:pinned.appendEpoch}:undefined;
    return {installationEpoch,componentEpochs,draft,pipeline,recipe,sourceJson,configJson,checkpoint:snapshot.checkpoint,policyFingerprint:this.policyFingerprint(pipeline),options,
      priorRevision,codingSnapshot};
  }
  private publishGroup(step:ExecutionStep,result:PreparedGroup){
    const input=this.input(step),db=this.store.db;
    if(!this.validWork(step))throw new ExecutionFailure('stale','input_changed');
    const pipeline=this.registry.get(input.pipelineId);
    if(!this.registry.epochs.matches(input.pipelineId,result.installationEpoch)||result.recipe&&this.recipes.executionIdentity(result.recipe)!==result.componentEpochs)throw new ExecutionFailure('blocked','pipeline_instance_unavailable');
    if(pipeline!==result.pipeline||!pipeline||pipeline.version!==input.version||this.policyFingerprint(pipeline)!==result.policyFingerprint)throw new ExecutionFailure('blocked','pipeline_unavailable');
    const sourceJson=(db.prepare('SELECT json FROM source_connections WHERE id=?').get(input.sourceId) as {json:string}|undefined)?.json,
      configJson=this.configJson(input.sourceId);
    if(!sourceJson||this.sourceFingerprint(sourceJson)!==this.sourceFingerprint(result.sourceJson)||JSON.stringify(organizationOptions(configuration.parse(configJson?JSON.parse(configJson):{})))!==JSON.stringify(organizationOptions(configuration.parse(result.configJson?JSON.parse(result.configJson):{})))||this.archive.groupCheckpoint(input.sourceId,input.group)!==result.checkpoint)throw new ExecutionFailure('stale','input_changed');
    const source=JSON.parse(sourceJson!) as SourceConnection;
    try{if(this.selected(source)!==pipeline||result.recipe&&this.recipeFor(pipeline,source)!==result.recipe)throw Error('Component changed');}
    catch{throw new ExecutionFailure('blocked','recipe_unavailable');}
    if(result.recipe){const metadata=this.recipeMetadata(result.recipe,input.sourceId,result.options);
      if(metadata.id!==input.recipeId||metadata.version!==input.recipeVersion||metadata.definitionFingerprint!==input.recipeDefinitionFingerprint||metadata.configFingerprint!==input.recipeConfigFingerprint||metadata.componentPins!==input.recipeComponentPins)throw new ExecutionFailure('blocked','recipe_unavailable');}
    let ref:string|null=null;
    if(result.draft){if(this.materials.revisionForWrite(result.draft.id)!==result.priorRevision)throw new ExecutionFailure('stale','material_changed');
      const published=this.materials.publish(result.draft,{expectedRevision:result.priorRevision,codingSnapshot:result.codingSnapshot});ref=published.ref;
      this.materials.setSearchable(published.id,result.options.index??pipeline.index==='material');
      const required=result.options.memoryDependencies??pipeline.memoryDependencies??['material'];
      const observe=published.changed?this.memoryWork.observe.bind(this.memoryWork):this.memoryWork.observeUnchanged.bind(this.memoryWork);
      observe(published.id,required,{inputKey:result.checkpoint,change:input.memoryTrigger,
        automatic:true},result.options.settleSeconds*1000);
      const consumers=this.options(input.sourceId).consumers;if(consumers.length)this.productConsumer?.observeProducts(published.ref,consumers);}
    const current=this.row(input.workId);
    if(!current||current.generation!==input.generation)throw new ExecutionFailure('stale','input_changed');
    this.saveWork({...current,state:'complete',error:null,material_ref:ref});
  }
  private projectWork(step:ExecutionStep){
    const input=this.input(step),state=step.state==='waiting'||step.state==='running'?'pending':step.state==='succeeded'?'complete':step.state==='stale'||step.state==='cancelled'?'blocked':step.state;
    const current=this.row(input.workId);
    if(current&&current.generation===input.generation&&current.state!=='complete')this.saveWork({...current,state,error:step.error??null,updated_at:Date.now()});
  }
  select(source:SourceConnection){
    this.assertAccepting();const pipeline=this.selected(source);
    if(pipeline&&!this.registry.accepting(pipeline.id))throw new StoreError('Source pipeline unavailable',409);
    return pipeline;
  }
  /** Resolve existing policy for ongoing readers; this does not admit intake. */
  selectionForRead(source:SourceConnection){return this.selected(source);}
  private selected(source:SourceConnection){
    if(this.stopped)throw new StoreError('Source pipeline unavailable',409);
    const binding=this.binding(source.id);
    const pipeline=binding?this.registry.get(String(binding.pipeline_id)):this.registry.forKind(source.kind);
    if(binding&&!pipeline)throw new StoreError('Source pipeline unavailable',409);
    if(pipeline&&!pipeline.sourceKinds.includes(source.kind))throw new StoreError('Source pipeline kind mismatch',409);
    if(pipeline){if(binding&&!binding.storage)throw new StoreError('Source binding requires storage semantics',409);if(binding&&binding.storage!==pipeline.storage)throw new StoreError('Changing physical storage requires a fresh source identity',409);this.recipeFor(pipeline,source);}
    // Ordinary sources retain the record-store path. A declared plugin kind
    // may never silently fall through after uninstall.
    if(!pipeline&&this.registry.declared(source.kind))throw new StoreError('Source pipeline unavailable',409);
    return pipeline;
  }
  async receiveAsync(source:SourceConnection,items:SourceItem[],validate:()=>void){
    const pipeline=this.select(source);if(!pipeline||pipeline.storage==='records')return undefined;
    validate();
    await this.archive.stageBatch(source.id,items);
    return this.receive(source,items,validate);
  }
  receive(source:SourceConnection,items:SourceItem[],validate:()=>void){
    const pipeline=this.select(source);if(!pipeline||pipeline.storage==='records')return undefined;
    const recipe=this.recipeFor(pipeline,source),metadata=recipe?this.recipeMetadata(recipe,source.id):undefined;
    const groups=items.map(item=>this.recipes.group(recipe!,item));
    const db=this.store.db;db.exec('BEGIN IMMEDIATE');
    try{
      validate();if(this.select(source)!==pipeline)throw new StoreError('Source pipeline changed',409);
      if(recipe&&(this.recipeFor(pipeline,source)!==recipe||this.recipeMetadata(recipe,source.id).configFingerprint!==metadata!.configFingerprint))throw new StoreError('Source recipe configuration changed',409);
      const archived=recipe?this.recipes.receive(recipe,this.archive,source,items,groups):this.archive.receive(source.id,items,groups);
      if(recipe&&(this.recipeFor(pipeline,source)!==recipe||this.recipeMetadata(recipe,source.id).configFingerprint!==metadata!.configFingerprint))throw new StoreError('Source recipe configuration changed',409);
      for(const group of archived.changedGroups)this.memoryWork.inputs.receive({sourceId:source.id,inputKey:archived.groupCheckpoints[group]});
      // A repeated tombstone has already revoked its old projection. Hiding
      // its unchanged current Material again would require a rebuild that an
      // immutable replay must not enqueue. Only groups with an actual new
      // tombstone acquire ordinary-deletion proof, including a prior moved
      // group; unrelated updates in the same batch remain ordinary revisions.
      for(const group of archived.deletedGroups)this.materials.redactUntilRebuilt(materialId(source.id,group),{ordinarySourceDeletion:true});
      const nowIso=new Date().toISOString();
      db.prepare("INSERT OR IGNORE INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'source_pipeline_binding',?,?,'{}',1,?,?)").run(`sp_bind:${source.id}`,source.id,pipeline.id,pipeline.storage,nowIso,nowIso);
      const superseded:string[]=[];
      for(const group of archived.groups){
        const id=archiveHash([source.id,group]);
        const prior=this.row(id),step=prior?this.engine.get(stepId(id,prior.generation)):undefined;
        // An immutable receipt replay does not replace a valid queued/running
        // worker, reset its failure, or rebuild an already published Material.
        // Missing work and changed source/recipe/config pins still use the
        // normal recovery/reprocessing path below.
        if(prior?.archive_checkpoint===archived.groupCheckpoints[group]&&step&&this.validWork(step)&&!this.admitWork(step))continue;
        const nextRow:WorkRow={
          id,source_id:source.id,pipeline_id:pipeline.id,version:pipeline.version,group_key:group,state:'pending',error:null,updated_at:Date.now(),
          material_ref:prior?.material_ref??null,generation:prior?prior.generation+1:0,archive_checkpoint:archived.groupCheckpoints[group],memory_trigger:'source',
          recipe_id:metadata?.id??null,recipe_version:metadata?.version??null,recipe_definition_fingerprint:metadata?.definitionFingerprint??null,
          recipe_config_fingerprint:metadata?.configFingerprint??null,recipe_component_pins:metadata?.componentPins??null,
        };
        this.saveWork(nextRow);
        if(prior){const old=stepId(id,prior.generation);this.revoke(old);superseded.push(old);}
        this.enqueueWork(nextRow);
      }
      db.exec('COMMIT');for(const id of superseded)this.engine.abortLocal(id);
      return {receipts:archived.receipts};
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  private lastPolicyCheckKey?:string;
  async tick(limit=10){
    if(this.stopped||!this.accepting||this.initializing)return 0;
    const db=this.store.db,superseded:string[]=[];
    const policies=this.registry.list();
    const readPolicyCheckKey=()=>{
      const stat=db.prepare("SELECT COUNT(*) n,COALESCE(MAX(updated_at),'') u FROM item_artifacts WHERE kind='source_pipeline_work'").get() as {n:number;u:string};
      return `${stat.n}:${stat.u}|${policies.map(p=>`${p.id}:${p.version}:${p.recipe?.version??''}`).join(',')}`;
    };
    const policyCheckKey=readPolicyCheckKey();
    const needsPolicyCheck=policyCheckKey!==this.lastPolicyCheckKey;
    const hasActiveWork=Boolean(db.prepare("SELECT 1 FROM item_artifacts WHERE kind='source_pipeline_work' AND revision IN ('pending','blocked','failed') LIMIT 1").get());
    if(!needsPolicyCheck&&!hasActiveWork){
      await this.materials.index?.tick();
      return 0;
    }
    db.exec('BEGIN IMMEDIATE');
    let rows:WorkRow[]=[];
    try{
      if(needsPolicyCheck){
        const allWork=(db.prepare("SELECT metadata_json FROM item_artifacts WHERE kind='source_pipeline_work' ORDER BY updated_at").all() as {metadata_json:string}[]).map(r=>JSON.parse(r.metadata_json) as WorkRow);
        const byPipeline=new Map<string,WorkRow[]>();
        for(const r of allWork){const list=byPipeline.get(r.pipeline_id)??[];list.push(r);byPipeline.set(r.pipeline_id,list);}
        for(const policy of policies){
          const changed=(byPipeline.get(policy.id)??[]).filter(r=>r.version!==policy.version||(r.recipe_id!==null&&r.recipe_version!==(policy.recipe?.version??'')));
          for(const row of changed){
            const old=stepId(row.id,row.generation),block=(reason:string)=>{
              this.saveWork({...row,state:'blocked',error:reason,updated_at:Date.now()});
              this.revoke(old);superseded.push(old);
            };
            if(policy.recipe&&policy.reprocess==='deterministic'&&row.recipe_id===policy.recipe.id){
              const prior=this.engine.get(old),input=prior?.input as unknown as GroupInput|undefined;
              const sourceJson=(db.prepare('SELECT json FROM source_connections WHERE id=?').get(row.source_id) as {json:string}|undefined)?.json??'',
                configJson=this.configJson(row.source_id);
              if(!input||input.generation!==row.generation||input.checkpoint!==row.archive_checkpoint||input.reprocess!=='deterministic'){block('recipe_upgrade_unpinned');continue;}
              if(archiveHash(configJson)!==input.configFingerprint){block('recipe_config_changed');continue;}
              if(this.sourceFingerprint(sourceJson)!==input.sourceFingerprint||!sourceJson){block('source_unavailable');continue;}
              if(this.archive.groupCheckpoint(row.source_id,row.group_key)!==row.archive_checkpoint){block('archive_changed');continue;}
              let metadata:ReturnType<typeof this.recipeMetadata>;
              try{const source=JSON.parse(sourceJson) as SourceConnection;
                if(this.select(source)!==this.registry.get(policy.id))throw Error('Source binding changed');
                metadata=this.recipeMetadata(this.recipeFor(this.registry.get(policy.id)!,source)!,row.source_id,configuration.parse(configJson?JSON.parse(configJson):{}));
              }catch{block('recipe_unavailable');continue;}
              this.saveWork({...row,memory_trigger:row.state==='complete'?'rebuild':row.memory_trigger,state:'pending',error:null,version:policy.version,generation:row.generation+1,updated_at:Date.now(),
                recipe_id:metadata.id,recipe_version:metadata.version,recipe_definition_fingerprint:metadata.definitionFingerprint,recipe_config_fingerprint:metadata.configFingerprint,recipe_component_pins:metadata.componentPins});
            }else{block('recipe_unavailable');continue;}
            this.revoke(old);superseded.push(old);
            this.enqueueWork(this.row(row.id)!);
          }
        }
      }
      rows=(db.prepare("SELECT a.metadata_json FROM item_artifacts a LEFT JOIN jobs j ON j.id='source.archive-group:'||json_extract(a.metadata_json,'$.id')||':'||json_extract(a.metadata_json,'$.generation') WHERE a.kind='source_pipeline_work' AND a.revision IN ('pending','blocked','failed') ORDER BY CASE WHEN j.state='running' THEN 0 ELSE 1 END, a.updated_at, a.rowid LIMIT ?").all(limit) as {metadata_json:string}[]).map(r=>JSON.parse(r.metadata_json) as WorkRow);
      for(const row of rows){
        const id=stepId(row.id,row.generation),step=this.engine.get(id);
        if(!step)this.enqueueWork(row);
        else if(step.state==='stale'&&this.validWork(step)&&!this.admitWork(step))this.engine.retry(id);
      }
      db.exec('COMMIT');
      if(needsPolicyCheck)this.lastPolicyCheckKey=readPolicyCheckKey();
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
    for(const id of superseded)this.engine.abortLocal(id);
    // Drain only the selected source groups. A shared engine may also have a
    // long model request in another pool; it must not hold this tick open.
    const ids=rows.map(row=>stepId(row.id,row.generation));
    for(let pass=0;pass<ids.length+1;pass++){
      const actionable=ids.map(id=>this.engine.get(id)).filter(step=>step&&(step.state==='running'||step.state==='waiting'&&step.availableAt<=Date.now()));
      if(!actionable.length)break;
      const before=actionable.map(step=>[step!.id,step!.state,step!.attempts,step!.availableAt].join(':')).join('|');
      await this.engine.drain(ids);
      const after=ids.map(id=>this.engine.get(id)).filter(step=>step&&(step.state==='running'||step.state==='waiting'&&step.availableAt<=Date.now()))
        .map(step=>[step!.id,step!.state,step!.attempts,step!.availableAt].join(':')).join('|');
      if(before===after)break;
    }
    await this.materials.index?.tick();
    return rows.length;
  }
  async drainPipeline(id:string){
    if(this.stopped||!this.accepting)return;
    const rows=(this.store.db.prepare("SELECT metadata_json FROM item_artifacts WHERE kind='source_pipeline_work' AND json_extract(metadata_json,'$.pipeline_id')=?").all(id) as {metadata_json:string}[]).map(r=>JSON.parse(r.metadata_json) as WorkRow);
    await this.engine.drain(rows.map(row=>stepId(row.id,row.generation)));
  }
  // Preserve organization pins without letting Memory recipe selection
  // govern receipt authorization or current execution.
  private storedOptions(sourceId:string){const json=this.configJson(sourceId);return configuration.parse(json?JSON.parse(json):{});}
  options(sourceId:string){return this.storedOptions(sourceId);}
  configure(sourceId:string,input:unknown){this.assertAccepting();const value=configuration.parse(input),priorOptions=this.storedOptions(sourceId);const db=this.store.db,superseded:string[]=[],nowIso=new Date().toISOString();db.exec('BEGIN IMMEDIATE');try{
    const sourceRow=db.prepare('SELECT json FROM source_connections WHERE id=?').get(sourceId);
    const source=sourceRow?JSON.parse(String(sourceRow.json)) as SourceConnection:undefined;
    let selected:SourcePipeline|undefined;
    if(value.pipelineId){if(!source)throw new StoreError('Source not found',404);
      selected=this.registry.get(value.pipelineId);if(!selected||!selected.sourceKinds.includes(source.kind))throw new StoreError('Pipeline unavailable for source kind',409);
      const binding=this.binding(sourceId);
      const storage=binding?.storage??(binding?this.registry.get(String(binding.pipeline_id))?.storage:this.registry.forKind(source.kind)?.storage);
      if(binding&&!storage)throw new StoreError('Previous storage contract is unavailable; reconnect this source',409);
      if(storage&&storage!==selected.storage)throw new StoreError('Changing physical storage requires a fresh source identity',409);
      this.recipeFor(selected,source);
      db.prepare(`INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
        VALUES(?,?,'source_pipeline_binding',?,?,'{}',1,?,?)
        ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,updated_at=excluded.updated_at`).run(`sp_bind:${sourceId}`,sourceId,selected.id,selected.storage,nowIso,nowIso);
    }else if(source)selected=this.select(source);
    if(value.pipelineId&&selected&&!this.registry.accepting(selected.id))throw new StoreError('Source pipeline unavailable',409);
    const recipe=selected&&source?this.recipeFor(selected,source):undefined;
    const metadata=recipe?this.recipeMetadata(recipe,sourceId,value):undefined;
    const previous=(db.prepare("SELECT metadata_json FROM item_artifacts WHERE kind='source_pipeline_work' AND item_id=?").all(sourceId) as {metadata_json:string}[]).map(r=>JSON.parse(r.metadata_json) as WorkRow);
    db.prepare(`INSERT INTO item_artifacts(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
      VALUES(?,?,'source_pipeline_config','1','',?,1,?,?)
      ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`).run(`sp_cfg:${sourceId}`,sourceId,JSON.stringify(value),nowIso,nowIso);
    // Consumer authorization alone does not re-organize historical source groups.
    if(JSON.stringify(priorOptions.consumers)!==JSON.stringify(value.consumers)&&JSON.stringify(organizationOptions(priorOptions))===JSON.stringify(organizationOptions(value))){db.exec('COMMIT');return this.options(sourceId);}
    for(const prior of previous){
      const next:WorkRow={...prior,memory_trigger:prior.state==='complete'?'rebuild':prior.memory_trigger,state:'pending',error:null,generation:prior.generation+1,updated_at:Date.now(),
        pipeline_id:selected?.id??prior.pipeline_id,version:selected?.version??prior.version,
        recipe_id:metadata?.id??null,recipe_version:metadata?.version??null,recipe_definition_fingerprint:metadata?.definitionFingerprint??null,
        recipe_config_fingerprint:metadata?.configFingerprint??null,recipe_component_pins:metadata?.componentPins??null};
      this.saveWork(next);
      const old=stepId(prior.id,prior.generation);this.revoke(old);superseded.push(old);this.enqueueWork(next);
    }
    db.exec('COMMIT');for(const id of superseded)this.engine.abortLocal(id);return this.options(sourceId);}catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}}
  /** Ongoing Memory authority, including publication of an already claimed job.
   * Quiesce fences fresh admission in drainMemory without revoking its grants. */
  memoryAllowed(sourceId:string):boolean {
    if(this.stopped||this.initializing)return false;
    try{const binding=this.binding(sourceId);
      if(!binding||binding.storage!=='archive')return true;
      const row=this.store.db.prepare('SELECT json FROM source_connections WHERE id=?').get(sourceId);
      return Boolean(row&&this.selected(JSON.parse(String(row.json)) as SourceConnection)?.storage==='archive');
    }catch{return false;}
  }
  private memoryCandidateAllowed?:((candidate:MemoryWorkCandidate)=>boolean);
  setMemoryCandidateAllowed(allowCandidate?:(candidate:MemoryWorkCandidate)=>boolean){this.memoryCandidateAllowed=allowCandidate;}
  drainMemory(pipeline:MaterialMemoryRunner,enabled:boolean,_limit=64){
    if(!this.accepting||this.stopped||this.initializing)return Promise.resolve(0);
    return this.memoryWork.drainBounded(pipeline,enabled,64,materialId=>{
      const material=this.materials.get(materialId);return Boolean(this.accepting&&!this.stopped&&!this.initializing&&material&&this.memoryAllowed(material.origin.sourceId));
    },this.memoryCandidateAllowed);
  }

  forget(sourceId:string){
    if(this.stopped)throw new StoreError('Source pipeline unavailable',409);
    if(!this.binding(sourceId))throw new StoreError('Source has no archive pipeline',409);
    const db=this.store.db,superseded:string[]=[];db.exec('BEGIN IMMEDIATE');try{
      db.prepare("UPDATE source_connections SET json=json_set(json,'$.enabled',json('false')) WHERE id=?").run(sourceId);
      forgetRetiredConversationRoots(this.store,{sourceId});
      this.store.revokeReleasedMemory({sourceId});
      // Explicit source forgetting erases entire derived owner rules, including
      // mixed-source conclusions. Ordinary retention uses partial cleanup instead.
      if(db.prepare("SELECT 1 FROM sqlite_master WHERE name='memory_deletion_dependencies'").get())db.prepare(`DELETE FROM memory_deletions WHERE id IN (
        SELECT d.deletion_id FROM memory_deletion_dependencies d
        LEFT JOIN captures c ON c.id=d.evidence_id
        LEFT JOIN material_evidence e ON e.id=d.evidence_id
        LEFT JOIN material_heads m ON m.id=e.material_id
        WHERE json_extract(c.json,'$.provenance.sourceId')=? OR m.source_id=?)
        OR EXISTS (SELECT 1 FROM json_each(memory_deletions.json,'$.derivationSourceIds') s WHERE s.value=?)`).run(sourceId,sourceId,sourceId);
      for(const row of db.prepare('SELECT id FROM material_heads WHERE source_id=?').all(sourceId)){this.memoryWork.withdraw(String(row.id));this.materials.forget(String(row.id));}
      this.memoryWork.inputs.forgetSource(sourceId);
      for(const raw of db.prepare("SELECT metadata_json FROM item_artifacts WHERE kind='source_pipeline_work' AND item_id=?").all(sourceId) as {metadata_json:string}[]){const row=JSON.parse(raw.metadata_json) as WorkRow;const id=stepId(row.id,row.generation);this.revoke(id);superseded.push(id);}
      db.prepare("DELETE FROM item_artifacts WHERE kind='source_pipeline_work' AND item_id=?").run(sourceId);
      db.exec('COMMIT');
    }catch(error){if(db.isTransaction)db.exec('ROLLBACK');throw error;}
    for(const id of superseded)this.engine.abortLocal(id);
    this.archive.forget(sourceId);return {erased:true,sourcePaused:true};
  }
  status(){return {pipelines:this.registry.list(),work:this.store.db.prepare("SELECT revision AS state,count(*) count FROM item_artifacts WHERE kind='source_pipeline_work' GROUP BY revision").all()};}
  close(){
    if(this.closing)return this.closing;this.stopped=true;this.accepting=false;
    let resolve!:()=>void,reject!:(error:unknown)=>void;
    this.closing=new Promise<void>((done,failed)=>{resolve=done;reject=failed;});
    // Remove receipt/model admission and the local execution lease before waiting
    // for readers or plugin startup. Publish close before invoking either resource.
    // Retain all archive checkpoints and jobs, and keep later cleanup failures
    // from replacing the first failure or escaping as unhandled rejections.
    let unregister:Promise<void>,resources:Promise<void>|undefined;
    try{unregister=Promise.resolve(this.unregisterHandler());}catch(error){unregister=Promise.reject(error);}
    if(this.initializing)try{resources=Promise.resolve(this.resources.close());}catch(error){resources=Promise.reject(error);}
    void unregister.catch(()=>{});
    void resources?.catch(()=>{});
    void (async()=>{
      const errors:unknown[]=[];await this.ready.catch(()=>{});
      try{await unregister;}catch(error){errors.push(error);}
      await Promise.allSettled([...this.tasks]);
      try{if(this.ownsEngine)await this.engine.close();}catch(error){errors.push(error);}
      try{await (resources??this.resources.close());}catch(error){errors.push(error);}
      if(errors.length===1)throw errors[0];
      if(errors.length)throw new AggregateError(errors,'Source pipeline disposal failed',{cause:errors[0]});
    })().then(resolve,reject);
    return this.closing;
  }
}

const configuration=z.object({pipelineId:z.string().regex(/^[a-z0-9.-]+$/).optional(),index:z.boolean().optional(),memoryDependencies:z.array(z.string().regex(/^[a-z0-9][a-z0-9._/-]*$/).max(128)).min(1).max(16).optional(),consumers:z.array(z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/)).max(32).refine(values=>new Set(values).size===values.length).default([]),settleSeconds:z.number().int().min(0).max(86400).default(300)}).strict();

function organizationOptions(options:z.infer<typeof configuration>){const {consumers:_,...organization}=options;return organization;}
