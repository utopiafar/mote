import {lockEvidence} from './pg-evidence.js';
import {asyncMap,asyncFlatMap} from './async-collections.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {MaterialConsumerRegistry} from './material-consumers.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep,type ExecutionState} from './execution-engine.js';
import type {ProcessingJobView} from '@mote/shared';
import {hasMeaningfulAttribution} from '@mote/shared/fingerprints';
import {createHash} from 'node:crypto';
import type {Context,Plugin} from '@deepseek-ai/cordis';
import {z} from 'zod';
import {artifactOutput,type ArtifactOutput} from './evidence-archive.js';
import {parseMaterialRef,type MaterialReadPage,type MaterialStore} from './materials.js';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {PluginResourceScope,PluginEpochs,type HostScope} from './runtime-scope.js';
import type {ConfigService} from './config-service.js';
import {workflowConfigDomain} from './config.js';
import {workflowConfigurationSchema,defaultWorkflowConfiguration,WORKFLOW_LANES,type WorkflowConfiguration} from './workflow-configuration.js';

const fingerprint=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)??'null').digest('hex');
const canonical=(value:unknown):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==='object'?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([k,v])=>[k,canonical(v)])):value;
export type ProcessingLane='extract'|'aggregate'|'semantic'|'memory';
export type ProcessingInput={id:string;fingerprint:string};
export type ProcessingMaterialInput={ref:string;offset:number;length:number};
export interface ContextProcessor {
  id:string;version:string;lane:ProcessingLane;
  deterministic?:boolean;
  produces?:{key:string;kind:string}[];
  /** All inputs are untrusted evidence. No Store or mutation capability is passed. */
  process(input:{observations:Awaited<ReturnType<Store['evidence']>>;materials:MaterialReadPage[];artifacts:{id:string;outputs:NonNullable<Awaited<ReturnType<Store['archive']['get']>>>[]}[];config:Record<string,unknown>;signal:AbortSignal;execution?:{operationId:string;jobId:string;stepId:string}}):Promise<ArtifactOutput[]>;
}
export class ContextProcessorRegistry {
  private processors=new Map<string,ContextProcessor>();
  readonly epochs:PluginEpochs;
  constructor(scope?:HostScope){this.epochs=new PluginEpochs(scope);}
  register(processor:ContextProcessor){
    if(!/^[a-zA-Z0-9_.-]{1,100}$/.test(processor.id)||typeof processor.version!=='string'||!processor.version||typeof processor.process!=='function'||!['extract','aggregate','semantic','memory'].includes(processor.lane)||processor.deterministic!==undefined&&typeof processor.deterministic!=='boolean'||this.processors.has(processor.id))throw Error('Invalid or duplicate context processor');
    if(processor.produces&&(processor.produces.length>16||new Set(processor.produces.map(v=>v.key)).size!==processor.produces.length||processor.produces.some(v=>!(/^[a-z0-9][a-z0-9._/-]{0,127}$/.test(v.key))||!v.kind)))throw Error('Invalid processor product declaration');
    const revoke=this.epochs.install(processor.id);this.processors.set(processor.id,processor);return ()=>{revoke();if(this.processors.get(processor.id)===processor)this.processors.delete(processor.id);};
  }
  get(id:string){return this.processors.get(id);}
  list(){return [...this.processors.values()].map(({process,...metadata})=>metadata);}
}
declare module '@deepseek-ai/cordis' {interface Context {moteContextProcessors:ContextProcessorRegistry;}}
export class ProcessingFailure extends Error {constructor(readonly category:'transient'|'permanent'|'blocked',readonly code:string=category){super(code);}}
const materialInputSchema=z.object({ref:z.string().regex(/^material:mat_[a-f0-9]{64}@[a-f0-9]{64}$/),offset:z.number().int().min(0).default(0),length:z.number().int().min(1).max(12000).default(4000)}).strict();
const productInputSchema=z.discriminatedUnion('authority',[
  z.object({authority:z.literal('material'),ref:materialInputSchema.shape.ref,key:z.string().regex(/^[a-z0-9][a-z0-9._/-]{0,127}$/),offset:z.number().int().nonnegative().default(0),length:z.number().int().min(1).max(12000).default(4000)}).strict(),
  z.object({authority:z.literal('artifact'),id:z.string().regex(/^[a-f0-9]{64}$/),revision:z.string().regex(/^[a-f0-9]{64}$/)}).strict(),
]);
const stepSchema=z.object({name:z.string().regex(/^[\w.-]{1,80}$/),processor:z.string().max(100),inputs:z.array(z.string().uuid()).max(100).default([]),materialInputs:z.array(materialInputSchema).max(32).default([]),productInputs:z.array(productInputSchema).max(32).default([]),dependsOn:z.array(z.string().max(80)).max(32).default([]),artifactInputs:z.array(z.object({id:z.string().length(64),revision:z.string().length(64)}).strict()).max(32).default([]),config:z.record(z.unknown()).default({})}).strict();
export type ProcessingStep=z.input<typeof stepSchema>;
type ParentGrant={stepId:string;fence:string};
type ConsumerGrant={sourceId:string;bindingId:string;version:string;bindingFingerprint:string};
type Job={contextInputs?:ProcessingInput[];productInputs?:z.output<typeof productInputSchema>[];products?:Record<string,string>;consumerGrant?:ConsumerGrant;parentGrant?:ParentGrant;id:string;processor:string;version:string;lane:ProcessingLane;inputs:ProcessingInput[];materialInputs:ProcessingMaterialInput[];config:Record<string,unknown>;dependencies:string[];artifactInputs:{id:string;revision:string}[];outputs:string[]};
const lanes=WORKFLOW_LANES;
/** Durable DAG with fenced commits and per-lane admission. Cordis owns plugin life;
 * this host owns retries, lineage, cancellation and transaction boundaries. */
export class ProcessingRuntime {
  readonly registry:ContextProcessorRegistry;readonly consumers:MaterialConsumerRegistry;
  consumerAllowed:(sourceId:string,bindingId:string)=>boolean|Promise<boolean>=()=>false;readonly context:Context;private readonly resources:PluginResourceScope;
  readonly ready:Promise<void>;readonly engine:ExecutionEngine;private owned:boolean;private stopping=false;private accepting=true;private closing?:Promise<void>;
  // Logical execution cancellation can finish before an async plugin returns.
  private tasks=new Set<Promise<unknown>>();
  private unregister:Array<()=>Promise<void>>=[];private policy:WorkflowConfiguration;private policyEpoch=Object.fromEntries(WORKFLOW_LANES.map(lane=>[lane,0])) as Record<ProcessingLane,number>;
  constructor(readonly store:Store,plugins:Plugin[]=[],private limits:Partial<Record<ProcessingLane,{concurrency:number;enabled?:boolean}>>={},private now=Date.now,engine:ExecutionEngine|undefined,private materials:MaterialStore|undefined,scope:HostScope,private configService?:ConfigService){
    scope.assertCurrent();
    this.policy=configService?.current(workflowConfigDomain)??defaultWorkflowConfiguration(limits);
    this.resources=new PluginResourceScope(undefined,'Processing runtime plugin scope disposal failed');
    this.registry=new ContextProcessorRegistry(scope);this.consumers=new MaterialConsumerRegistry(scope);
    // Publish runtime bindings only after the storage transaction succeeds.
    configService?.setHandler(workflowConfigDomain,next=>{const previous=this.settings();return {apply:()=>{},publish:()=>{this.policy=structuredClone(next);},rollback:()=>{this.policy=structuredClone(previous);},complete:()=>this.completePolicy(next,previous)};});
    scope.defer(()=>this.resources.close());
    const services=scope.cordis.plugin((context:Context)=>{
      context.provide('moteContextProcessors',this.registry);
    });
    this.context=services.ctx;
    this.resources.retire(()=>services.dispose());
    this.engine=engine??new ExecutionEngine(store,now);this.owned=!engine;
    for(const lane of lanes)this.unregister.push(this.engine.register({kind:'context-dag.'+lane,pool:lane,concurrency:()=>this.settings()[lane].concurrency,
      policy:lane==='semantic'?EXECUTION_POLICIES.modelCall:EXECUTION_POLICIES.deterministic,timeoutMs:lane==='semantic'?null:900000,validate:async step=>await this.valid(await this.job(step.id)),admit:async step=>this.admit(await this.job(step.id)),execute:(step,signal)=>{const task=this.process(step,signal);this.tasks.add(task);void task.finally(()=>this.tasks.delete(task)).catch(()=>{});return task;},commit:async (step,result)=>await this.commit(await this.job(step.id),result),project:async step=>await this.project(step),
      classify:error=>{const category=error instanceof ProcessingFailure?error.category:error instanceof z.ZodError?'permanent':error instanceof StoreError?(error.statusCode===409?'blocked':'permanent'):'permanent';return new ExecutionFailure(category,error instanceof ProcessingFailure?(/^[a-z][a-z0-9_.:-]{0,99}$/.test(error.code)?error.code:'processor_failed'):category);},
    }));
    this.unregister.push(this.engine.register({kind:'material-consumer.plan',pool:'material-consumer.plan',concurrency:()=>2,policy:EXECUTION_POLICIES.deterministic,timeoutMs:300000,
      validate:async step=>{const material=await this.materials?.get(String(step.input.ref));return Boolean(material&&(await this.materials?.get(material.id))?.ref===material.ref&&await this.consumerAllowed(material.origin.sourceId,String(step.input.bindingId)));},
      admit:async step=>{
        const binding=this.consumers.get(String(step.input.bindingId));
        if(!binding||fingerprint(binding)!==step.input.bindingFingerprint)return new ExecutionFailure('blocked','consumer_binding_unavailable');
        const processor=this.registry.get(binding.processor);
        if(!processor||processor.version!==binding.processorVersion)return new ExecutionFailure('blocked','processor_version_unavailable');
        // Installing a binding is never permission to create a paid semantic task.
        if(!processor.deterministic||!['extract','aggregate'].includes(processor.lane))return new ExecutionFailure('blocked','consumer_authorization_required');
        const material=await this.materials?.get(String(step.input.ref));
        if(!material||material.kind!==binding.accepts.kind||material.schemaVersion!==binding.accepts.schemaVersion)return new ExecutionFailure('blocked','consumer_input_contract_mismatch');
        const pin=await this.materials?.input(material.ref,[binding.accepts.key]);
        if(!pin?.ready)return new ExecutionFailure(pin?.dependencies.some(dep=>dep.state==='pending')?'waiting':'blocked','consumer_product_unavailable',5000);
      },
      execute:async step=>({installationEpoch:this.consumers.epochs.get(String(step.input.bindingId))}),
      commit:async (step,result)=>{
        const binding=this.consumers.get(String(step.input.bindingId));
        if(!binding||fingerprint(binding)!==step.input.bindingFingerprint||!this.consumers.epochs.matches(binding.id,(result as {installationEpoch:string}).installationEpoch))throw new ExecutionFailure('blocked','consumer_instance_unavailable');
        const material=(await this.materials!.get(String(step.input.ref)))!,processor=this.registry.get(binding.processor);
        if(!processor||processor.version!==binding.processorVersion||!processor.deterministic||!['extract','aggregate'].includes(processor.lane))throw new ExecutionFailure('blocked','consumer_authorization_required');
        await this.enqueue([{name:'consume',processor:binding.processor,productInputs:[{authority:'material',ref:material.ref,key:binding.accepts.key}],config:binding.config}],undefined,{sourceId:material.origin.sourceId,bindingId:binding.id,version:binding.version,bindingFingerprint:fingerprint(binding)});
      },
    }));
    const install=async(plugin:Plugin)=>{
      const fiber=this.context.plugin(plugin);
      this.resources.defer(()=>fiber.dispose());
      await this.resources.join((async()=>{try{await fiber;}catch(error){try{await fiber.dispose();}catch(cleanup){throw new AggregateError([error,cleanup],'Processing plugin initialization and disposal failed',{cause:error});}throw error;}})());
    };
    this.ready=(async()=>{await services;for(const plugin of plugins)await install(plugin);})();void this.ready.catch(()=>{});
  }
  async enqueue(raw:ProcessingStep[],parentGrant?:ParentGrant,consumerGrant?:ConsumerGrant){
    this.assertAccepting();
    const steps=z.array(stepSchema).min(1).max(32).parse(raw),names=new Set(steps.map(s=>s.name));
    if(names.size!==steps.length)throw new StoreError('Duplicate workflow step',409);
    const visiting=new Set<string>(),visited=new Set<string>(),ordered:typeof steps=[];
    const visit=(name:string)=>{if(visited.has(name))return;if(visiting.has(name))throw new StoreError('Workflow dependency cycle',409);const step=steps.find(s=>s.name===name);if(!step)throw new StoreError('Missing workflow dependency',409);visiting.add(name);step.dependsOn.forEach(visit);visiting.delete(name);visited.add(name);ordered.push(step);};steps.forEach(s=>visit(s.name));
    const ids=new Map<string,string>(),jobs:Job[]=[];
    for(const step of ordered){
      const processor=this.registry.get(step.processor);if(!processor)throw new StoreError('Processor unavailable',409);
      if(JSON.stringify(step.config).length>16000)throw new StoreError('Processor configuration too large',413);
      for(const ref of step.artifactInputs)if(await this.store.archive.revision(ref.id)!==ref.revision)throw new StoreError('Input artifact changed',409);
      for(const product of step.productInputs){if(product.authority==='artifact'){if(await this.store.archive.revision(product.id)!==product.revision)throw new StoreError('Input product changed',409);}else if(!this.materials)throw new StoreError('Material products unavailable',409);else await this.materials.product(product.ref,product.key,product);}
      if(step.materialInputs.length&&!this.materials)throw new StoreError('Material processor is unavailable',409);
      for(const ref of step.materialInputs){const {id,revision}=parseMaterialRef(ref.ref);if((await this.materials?.get(id))?.revision!==revision)throw new StoreError('Input material changed',409);await this.materials!.read(ref.ref,{offset:ref.offset,length:ref.length});}
      if(!step.inputs.length&&!step.materialInputs.length&&!step.artifactInputs.length&&!step.dependsOn.length&&!step.productInputs.length)throw new StoreError('Workflow needs execution inputs',400);
      const evidenceIds=[...new Set(step.inputs)].sort();
      const versions=await this.store.archive.fingerprints(evidenceIds);
      const inputs=evidenceIds.map(id=>{
        const version=versions.get(id);
        if(!version)throw new StoreError('Workflow evidence unavailable',409);
        return {id,fingerprint:version};
      });
      const contextInputs=this.materials?await this.attributionFingerprints(evidenceIds):undefined;
      const contextIdentity=contextInputs?.some(input=>input.fingerprint!==fingerprint(null))?contextInputs:undefined;
      const config=canonical(step.config) as Record<string,unknown>,dependencies=step.dependsOn.map(n=>ids.get(n)!).sort();
      const id=fingerprint([processor.id,processor.version,inputs,step.materialInputs,config,dependencies,step.artifactInputs,...(step.productInputs.length?[step.productInputs]:[]),...(contextIdentity?[contextIdentity]:[])]);ids.set(step.name,id);
      jobs.push({...(contextInputs?{contextInputs}:{}),...(consumerGrant?{consumerGrant}:{}),...(step.productInputs.length?{productInputs:step.productInputs}:{}),...(parentGrant?{parentGrant}:{}),id,processor:processor.id,version:processor.version,lane:processor.lane,inputs,materialInputs:step.materialInputs,config,dependencies,artifactInputs:step.artifactInputs,outputs:[]});
    }
    return this.store.db.transaction(async db=>{
      this.assertAccepting();
      await lockEvidence(db,jobs.map(job=>'job:'+job.id));
      const operationId='workflow:'+fingerprint(jobs.map(j=>j.id).sort());
      for(const job of jobs){
        const state=(await db.get<{state:ExecutionState}>('SELECT state FROM jobs WHERE id=$1 FOR UPDATE',[job.id]))?.state;
        const json=JSON.stringify(job);
        await this.engine.enqueue(operationId,'context-dag.'+job.lane,{jobId:job.id},{id:job.id,dependencies:job.dependencies,...(!state?{payloadJson:json}:{})});
        if(parentGrant&&state&&state!=='running'&&state!=='succeeded'&&state!=='failed'){
          await db.run('UPDATE jobs SET payload_json=$1 WHERE id=$2',[json,job.id]);
          if(['superseded','cancelled','blocked'].includes(state))await this.engine.retry(job.id);
        }
      }
      return Object.fromEntries(ids);
    });
  }
  /** Only a configured source publication creates these durable, independently recoverable requests. */
  async observeProducts(ref:string,bindingIds:readonly string[]){
    const material=await this.materials?.get(ref);if(!material)throw new StoreError('Material unavailable',409);
    for(const bindingId of bindingIds){
      const binding=this.consumers.get(bindingId),bindingFingerprint=binding?fingerprint(binding):'unavailable';
      await this.engine.enqueue('workflow:material:'+material.id,'material-consumer.plan',{ref,bindingId,bindingFingerprint},{id:fingerprint(['material-consumer.plan',ref,bindingId,bindingFingerprint]),generation:{slot:'consumer:'+bindingId,version:material.revision}});
    }
  }
  settings(){return structuredClone(this.policy);}
  /** Stop admitting new jobs without fencing already accepted commits. */
  quiesce(){this.accepting=false;}
  /** Re-open admission after a stopped activation over the same durable rows. */
  resume(){if(this.stopping||this.closing)throw new StoreError('Processing runtime is closed',503);this.accepting=true;}
  private assertAccepting(){if(this.stopping||this.closing||!this.accepting)throw new StoreError('Processing runtime is unavailable',503);}
  /** Standalone generated fixtures have explicit in-memory policy only. */
  async configure(input:unknown){
    if(this.configService)throw new StoreError('Use the configuration transaction to save workflow settings',409);
    const value=workflowConfigurationSchema.parse(input),previous=this.settings();this.policy=value;await this.completePolicy(value,previous);return this.settings();
  }
  async save(input:unknown){
    this.assertAccepting();
    const parsed=z.object({revision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),settings:workflowConfigurationSchema}).strict().parse(input);
    if(this.configService)await this.configService.replace(workflowConfigDomain.id,parsed.settings,parsed.revision);
    else {const previous=this.settings();this.policy=parsed.settings;await this.completePolicy(parsed.settings,previous);}
    return {revision:this.configService?.revision??0,settings:this.settings()};
  }
  private completePolicy(policy:WorkflowConfiguration,previous:WorkflowConfiguration){
    for(const lane of lanes)if(previous[lane].enabled&&!policy[lane].enabled)this.policyEpoch[lane]++;
    return this.store.db.transaction(async db=>{
      for(const row of await db.all<{id:string;lane:ProcessingLane}>("SELECT id,pool AS lane FROM jobs WHERE kind LIKE 'context-dag.%' AND state='blocked' AND error='processing_disabled'"))
        if(policy[row.lane].enabled)await this.engine.retry(row.id,false);
    });
  }
  async view(args:{state?:string;cursor?:number;limit?:number}={}){
    const limit=Math.max(1,Math.min(args.limit??100,100)),clauses=["kind LIKE 'context-dag.%'","payload_json IS NOT NULL"],values:(string|number)[]=[];
    if(args.state){values.push(args.state);clauses.push('state=$'+values.length);}
    if(args.cursor!==undefined){values.push(args.cursor);clauses.push('queue_seq<$'+values.length);}
    values.push(limit+1);
    const rows=await this.store.db.all<{queue_seq:number;id:string;lane:string;state:string;attempts:number;available_at:number;error:string|null;json:Job}>(
      `SELECT queue_seq,id,pool AS lane,state,attempts,available_at,error,payload_json AS json FROM jobs WHERE ${clauses.join(' AND ')} ORDER BY queue_seq DESC LIMIT $${values.length}`,values);
    const jobs = rows.slice(0,limit).map((row):ProcessingJobView => {
      const job=row.json;
      const state=String(row.state);
      return {id:String(row.id),engine:'context-dag' as const,title:job.processor,state,attempts:Number(row.attempts),lane:String(row.lane),reason:row.error?String(row.error):undefined,availableAt:Number(row.available_at),dependencies:job.dependencies,outputs:job.outputs,products:job.products,
        allowedActions:[...(['failed','blocked','cancelled'].includes(state)?['retry-step' as const]:[]),...(!['succeeded','cancelled'].includes(state)?['cancel' as const]:[])]};
    });
    return {...(this.configService?{revision:this.configService.revision}:{}),jobs,limit,nextCursor:rows.length>limit?Number(rows[limit-1].queue_seq):null,settings:this.settings(),processors:this.registry.list(),consumers:this.consumers.list(),queues:await this.store.db.all<{lane:string;state:string;count:number}>("SELECT pool AS lane,state,COUNT(*)::int AS count FROM jobs WHERE kind LIKE 'context-dag.%' AND payload_json IS NOT NULL GROUP BY pool,state"),delivery:'at_least_once; output commit is fenced; provider retries may incur additional cost'};}
  async retry(id:string){this.assertAccepting();await this.job(id);const state=(await this.engine.get(id))?.state;if(!state||!['failed','blocked','cancelled'].includes(state))throw new StoreError('Workflow step cannot be retried in its current state',409);await this.engine.retry(id,true);}
  async cancel(id:string){await this.job(id);const state=(await this.engine.get(id))?.state;if(!state||state==='succeeded'||state==='cancelled')throw new StoreError('Workflow step cannot be cancelled in its current state',409);await this.engine.cancel(id);}
  private async job(id:string):Promise<Job>{
    const row=await this.store.db.get<{payload_json:Job}>("SELECT payload_json FROM jobs WHERE id=$1 AND kind LIKE 'context-dag.%' AND payload_json IS NOT NULL",[id]);
    if(!row)throw new StoreError('Workflow step unavailable',404);
    return row.payload_json;
  }
  /** Recheck the durable receipt and exact output versions before a downstream handoff. */
  async completedOutputs(id:string){
    const job=await this.job(id);
    if((await this.engine.get(id))?.state!=='succeeded'||!job.outputs.length||!await this.valid(job))
      throw new ExecutionFailure('stale','evidence_changed');
    return asyncMap(job.outputs,async output=>{
      const revision=await this.store.archive.revision(output);
      if(!revision||revision!==job.id)throw new ExecutionFailure('stale','evidence_changed');
      return {id:output,revision};
    });
  }
  private async project(step:ExecutionStep){
    if(!['succeeded','failed','blocked','cancelled','superseded'].includes(step.state))return;
    const row=await this.store.db.get<{parent_id:string|null}>("SELECT payload_json #>> '{parentGrant,stepId}' AS parent_id FROM jobs WHERE id=$1",[step.id]);
    if(typeof row?.parent_id==='string'&&row.parent_id){
      await this.engine.wakeWaitingStep(row.parent_id,['semantic_processing_pending','background_model_authorization_required','interrupted']);
    }
  }
  /** All execution ownership is in the shared engine, including dependency admission. */
  async tick(){if(this.stopping||!this.accepting)return;await this.ready;const ids=(await this.store.db.all<{id:string;state:string}>("SELECT id,state FROM jobs WHERE (kind LIKE 'context-dag.%' OR kind='material-consumer.plan') AND state IN ('waiting','running') ORDER BY queue_seq LIMIT 1000")).filter(row=>row.state==='waiting'||!this.engine.isActiveStep(String(row.id))).map(row=>String(row.id));await this.engine.drain(ids);}
  private async attributionFingerprints(ids:readonly string[]){
    const records=await this.store.evidence(ids);
    const contexts=await this.materials!.contextsForEvidence(records);
    const byId=new Map(records.map((record,i)=>[record.id,contexts[i]]));
    return ids.map(id=>{
      const context=byId.get(id);
      return {id,fingerprint:fingerprint(context&&hasMeaningfulAttribution(context)?context:null)};
    });
  }
  private async valid(job:Job){
    if(this.stopping)return false;
    if(this.materials){
      const context=job.contextInputs??job.inputs.map(input=>({id:input.id,fingerprint:fingerprint(null)}));
      const current=await this.attributionFingerprints(context.map(input=>input.id));
      if(context.some((input,i)=>input.fingerprint!==current[i].fingerprint))return false;
    }
    const grant=job.consumerGrant;
    if(grant&&(!await this.consumerAllowed(grant.sourceId,grant.bindingId)||fingerprint(this.consumers.get(grant.bindingId))!==grant.bindingFingerprint))return false;
    for(const product of job.productInputs??[]){
      if(product.authority==='artifact'){
        if(await this.store.archive.revision(product.id)!==product.revision)return false;
      }else try{
        if(!await this.materials?.product(product.ref,product.key,product))return false;
      }catch(error){
        if(error instanceof StoreError)return false;
        throw error;
      }
    }
    if(job.parentGrant&&!job.outputs.length&&!await this.engine.isCurrentInputAuthority(job.parentGrant.stepId))return false;
    for(const ref of job.artifactInputs??[])if(await this.store.archive.revision(ref.id)!==ref.revision)return false;
    for(const ref of job.materialInputs??[]){
      const {id,revision}=parseMaterialRef(ref.ref);
      if((await this.materials?.get(id))?.revision!==revision)return false;
    }
    const fingerprints=await this.store.archive.fingerprints(job.inputs.map(input=>input.id));
    if(job.inputs.some(input=>fingerprints.get(input.id)!==input.fingerprint))return false;
    for(const dep of job.dependencies){
      if((await this.engine.get(dep))?.state!=='succeeded')continue;
      for(const output of (await this.job(dep)).outputs)if(!await this.store.archive.get(output))return false;
    }
    return !this.stopping;
  }
  private async inputs(job:Job){
    const productArtifacts=(job.productInputs??[]).filter((p):p is Extract<z.output<typeof productInputSchema>,{authority:'artifact'}>=>p.authority==='artifact');
    const output=async (id:string)=>{
      const artifact=await this.store.archive.get(id);
      if(!artifact)throw new ExecutionFailure('stale','evidence_changed');
      return artifact;
    };
    const artifacts=await asyncMap(job.dependencies,async dep=>{
      const parent=await this.job(dep);
      return {id:parent.id,outputs:await asyncMap(parent.outputs,output)};
    });
    for(const ref of [...job.artifactInputs??[],...productArtifacts])artifacts.push({id:ref.id,outputs:[await output(ref.id)]});
    const materials=await asyncMap(job.materialInputs??[],ref=>this.materials!.read(ref.ref,{offset:ref.offset,length:ref.length}));
    for(const product of job.productInputs??[])if(product.authority==='material')
      materials.push(...(await this.materials!.product(product.ref,product.key,product)).pages);
    const records=await this.store.evidence(job.inputs.map(i=>i.id));
    const observations=await asyncMap(records,async record=>({...record,...(this.materials?{attributionContext:await this.materials.contextForEvidence(record)}:{})}));
    return {observations,materials,artifacts};
  }
  private admit(job:Job){
    const processor=this.registry.get(job.processor);
    if(!processor||processor.version!==job.version)return new ExecutionFailure('blocked','processor_version_unavailable');
    if(job.consumerGrant&&(!processor.deterministic||processor.lane!==job.lane||!['extract','aggregate'].includes(processor.lane)))return new ExecutionFailure('blocked','consumer_authorization_required');
    if(!this.settings()[job.lane].enabled)return new ExecutionFailure('blocked','processing_disabled');
  }
  private async process(step:ExecutionStep,signal:AbortSignal){
    const job=await this.job(step.id);
    const installationEpoch=this.registry.epochs.get(job.processor),policyEpoch=this.policyEpoch[job.lane];
    const inputs=await this.inputs(job);
    if(signal.aborted||!await this.valid(job)||inputs.observations.length!==job.inputs.length)
      throw new ExecutionFailure('stale','evidence_changed');
    const processor=this.registry.get(job.processor);
    if(!processor||!this.registry.epochs.matches(job.processor,installationEpoch)||processor.version!==job.version)
      throw new ExecutionFailure('blocked','processor_instance_unavailable');
    if(!this.settings()[job.lane].enabled||this.policyEpoch[job.lane]!==policyEpoch)throw new ExecutionFailure('blocked','processing_disabled');
    signal.throwIfAborted();
    const outputs=await processor.process({...inputs,config:job.config,signal,execution:{operationId:step.operationId,jobId:job.id,stepId:step.id}});
    return {installationEpoch,policyEpoch,outputs};
  }
  private async commit(job:Job,result:unknown){
    if(!this.settings()[job.lane].enabled)throw new ExecutionFailure('blocked','processing_disabled');
    if(!await this.valid(job))throw new ExecutionFailure('stale','evidence_changed');
    const prepared=result as {installationEpoch?:string;policyEpoch?:number;outputs:unknown};
    if(prepared.policyEpoch!==this.policyEpoch[job.lane])throw new ExecutionFailure('blocked','processing_disabled');
    if(!this.registry.epochs.matches(job.processor,prepared.installationEpoch))throw new ExecutionFailure('blocked','processor_instance_unavailable');
    if(this.registry.get(job.processor)?.version!==job.version)throw new ExecutionFailure('blocked','processor_version_unavailable');
    const outputs=z.array(artifactOutput).min(1).max(16).parse(prepared.outputs);if(JSON.stringify(outputs).length>200000)throw new ProcessingFailure('permanent','output_limit');
    const {artifacts}=await this.inputs(job);
    const declarations=this.registry.get(job.processor)?.produces;
    if(declarations&&outputs.some(output=>!declarations.some(d=>d.key===output.metadata.productKey&&d.kind===output.kind))||declarations&&new Set(outputs.map(output=>output.metadata.productKey)).size!==outputs.length)throw new ProcessingFailure('permanent','product_contract_mismatch');
    const productRanges=await asyncFlatMap((job.productInputs??[]),async product=>product.authority==='material'?(await this.materials!.product(product.ref,product.key,product)).ranges:[]);
    job.outputs=await asyncMap(outputs,async (output,index)=>{const artifactId=fingerprint([job.id,index]);await this.store.archive.save(artifactId,job.id,job.id,output,job.inputs,job.processor,job.version,fingerprint(job.config),job.inputs.map(i=>i.id),artifacts.flatMap(a=>a.outputs.map(o=>({id:o.id,revision:o.revision}))),[...job.materialInputs??[],...productRanges]);return artifactId;});
    if(declarations)job.products=Object.fromEntries(outputs.map((output,index)=>[String(output.metadata.productKey),job.outputs[index]]));
    await this.store.db.run('UPDATE jobs SET payload_json=$1 WHERE id=$2',[JSON.stringify(job),job.id]);
    if(!this.registry.epochs.matches(job.processor,prepared.installationEpoch))throw new ExecutionFailure('blocked','processor_instance_unavailable');
    if(prepared.policyEpoch!==this.policyEpoch[job.lane])throw new ExecutionFailure('blocked','processing_disabled');
  }
  close(){return this.closing??=(async()=>{
    this.stopping=true;await this.ready.catch(()=>{});
    const stopped=await Promise.allSettled(this.unregister.splice(0).map(stop=>stop()));
    const errors=stopped.flatMap(result=>result.status==='rejected'?[result.reason]:[]);
    await Promise.allSettled([...this.tasks]);
    try{if(this.owned)await this.engine.close();}catch(error){errors.push(error);}
    try{await this.resources.close();}catch(error){errors.push(error);}
    if(errors.length)throw new AggregateError(errors,'Processing runtime disposal failed');
  })();}
}
