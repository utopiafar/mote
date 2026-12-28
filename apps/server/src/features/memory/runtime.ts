import type {FastifyInstance,FastifyRequest} from 'fastify';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {ProviderFailure,sourceContentTime,sourceIdSchema,type QueryResult} from '@mote/shared';
import type {QueryInput} from '@mote/agent';
import {MemoryIntegrationSelectionError,requestMemoryIntegration} from '../../memory-integration.js';
import {scopeFields,validRange} from '../../query-scope.js';
import {modelProfileIdSchema,type ModelSettingsStore} from '../../model-settings.js';
import {modelConfiguration} from '../../model-configuration.js';
import type {MemoryStore} from '../../memory.js';
import {memoryStrategyRefSchema} from '../../memory-strategy-contract.js';
import type {MemoryPipeline} from '../../memory-pipeline.js';
import type {MemoryLifecycle} from '../../memory-lifecycle.js';
import type {MemoryInputSelection} from '../../evidence-read-ports.js';
import type {FileStore} from '../../files.js';
import {StoreError,type EvidenceStore as Store} from '../../evidence-store.js';
import type {ModelAuthorizationHost} from '../../model-authorization-host.js';
import type {ModelConnection} from '../../background-model-authorization.js';
import {EvidenceExposurePolicy} from '../../evidence-exposure.js';
import type {ManualMemoryInputPlanRequest} from '../../memory-input-plans.js';
import {yieldTurn} from '../../event-loop-yield.js';

export interface MemoryRuntimeRouteDependencies {
  readonly pipeline:()=>MemoryPipeline;
  readonly assertOwner:(request:FastifyRequest)=>void;
  readonly lifecycle:()=>MemoryLifecycle;
  readonly store:Store;
  readonly files:FileStore;
  readonly inputReader:MemoryInputSelection;
  readonly memories:MemoryStore;
  readonly retryTopics:(operationId:string)=>Promise<void>;
  readonly modelSettings:ModelSettingsStore;
  readonly modelAuthorizationHost:ModelAuthorizationHost;
  readonly availableModelConnections:()=>ModelConnection[];
  readonly readable:()=>boolean;
  readonly writable:()=>boolean;
}

const jobId=(params:unknown)=>z.object({id:z.string().uuid()}).parse(params).id;

/** Memory runtime settings, durable jobs and owner integration windows. Every handler
 * resolves the current pipeline/lifecycle activation; a stopped owner answers
 * 503 without installing another route table. */
export function registerMemoryRuntimeRoutes(app:FastifyInstance,dependencies:MemoryRuntimeRouteDependencies){
  app.register(async child=>{
    child.addHook('onRequest',async(request,reply)=>{
      const write=request.method!=='GET'&&request.method!=='HEAD';
      if(write?!dependencies.writable():!dependencies.readable())return reply.code(503).send({error:'feature_unavailable'});
    });
    child.get('/api/memory-settings',async()=>await dependencies.lifecycle().view());
    child.put('/api/memory-settings',{bodyLimit:8192},async req=>await dependencies.lifecycle().save(req.body));
    child.post('/api/memory-settings/extraction/:id/retry',async(req,reply)=>{
      const id=jobId(req.params),lifecycle=dependencies.lifecycle(),pipeline=dependencies.pipeline(),extraction=(await lifecycle.view()).extensions.find(extension=>extension.id==='extraction');
      if(extraction?.status!=='failed'||extraction.active?.id!==id)throw new StoreError('Failed extraction window not found',409);
      const result=await lifecycle.retry('extraction',id,async window=>{
        if(!extraction.manualRetryRequired)return;
        if(window.checkpoint){
          const child=await pipeline.get(window.checkpoint);
          // Only this exact durable backlink authorizes restarting the failed
          // checkpoint; unrelated jobs retain their terminal receipts.
          if(child.status==='failed'&&child.importJobId==='lifecycle:'+window.id){const accepted=await pipeline.acceptRetry(child.id,true);void accepted.completion.catch(()=>{});}
        }
        const rows=await pipeline.engine.failedSemanticWork('workflow:lifecycle:'+window.id);
        if(!rows.length)return;
        const selected=dependencies.modelSettings.select('memory'),fingerprint=modelConfiguration(selected.id,selected.settings,dependencies.modelSettings.view().revision).fingerprint,inputs=new Set(window.ids);
        for(const {id,job} of rows){
          const artifactId=job.config?.artifactId,source=job.artifactInputs?.[0];
          if(job.processor!=='mote.segment-understanding'||!artifactId||!inputs.has(artifactId)||job.config?.modelFingerprint!==fingerprint||!source||source.id!==artifactId||await dependencies.store.archive.revision(source.id)!==source.revision)continue;
          await pipeline.engine.retry(id,true);
        }
      });
      void lifecycle.tick().catch(()=>{});return reply.code(202).send(result);
    });
    child.post('/api/memory-integrations',{bodyLimit:8192},async(req,reply)=>{
      try{const result=await requestMemoryIntegration(req.body,{lifecycle:dependencies.lifecycle(),memories:dependencies.memories,pipeline:dependencies.pipeline()});dependencies.modelAuthorizationHost.control.manual('owner-integration:'+result.id,'manual',[],dependencies.availableModelConnections());void dependencies.lifecycle().tick().catch(()=>{});return reply.code(202).send(result);}
      catch(error){if(error instanceof MemoryIntegrationSelectionError)return reply.code(error.statusCode).send({error:error.code,message:error.message,requestId:req.id});throw error;}
    });
    child.post('/api/memory-integrations/:id/cancel',async req=>await dependencies.lifecycle().cancel('consolidation',jobId(req.params)));
    child.post('/api/memory-integrations/:id/retry',async(req,reply)=>{const result=await dependencies.lifecycle().retry('consolidation',jobId(req.params));void dependencies.lifecycle().tick().catch(()=>{});return reply.code(202).send(result);});
    child.get('/api/memory-jobs',async req=>await dependencies.pipeline().page(z.object({
      limit:z.coerce.number().int().min(1).max(100).default(30),
      cursor:z.string().min(1).max(1000).optional(),
    }).strict().parse(req.query)));
    child.get('/api/memory-jobs/:id',async req=>await dependencies.pipeline().get(jobId(req.params)));
    child.post('/api/memory-jobs',async(req,reply)=>{
      const pipeline=dependencies.pipeline();
      const scope=z.object({...scopeFields,sourceId:sourceIdSchema.optional(),contextTime:z.string().datetime({offset:true}).optional(),recipes:z.array(memoryStrategyRefSchema).min(1).max(10).optional(),modelProfileId:modelProfileIdSchema.optional(),evidenceIds:z.array(z.string().uuid()).min(1).max(20000).optional()}).strict().refine(validRange,{message:'Invalid time range'}).parse(req.body??{});
      const profile=dependencies.modelSettings.select('memory',scope.modelProfileId);
      const policy=new EvidenceExposurePolicy();
      const bindings=scope.recipes?.map(ref=>{try{return pipeline.strategies.resolve(ref).binding;}catch{throw new StoreError('Memory recipe is unavailable',409);}});
      const create=async (ids:string[],manualPlans?:ManualMemoryInputPlanRequest[],selection?:unknown)=>await dependencies.modelAuthorizationHost.manual('owner-memory:'+randomUUID(),dependencies.availableModelConnections(),async()=>{
        const job=await pipeline.create({contextTime:scope.contextTime,recipes:scope.recipes,evidenceIds:ids,...(manualPlans?.length?{manualPlans}:{}),timeZone:scope.timeZone,batchCharacters:dependencies.lifecycle().settings().batchCharacters,modelProfileId:profile.id,modelOverride:scope.modelProfileId?undefined:dependencies.modelSettings.view().defaultModels?.memory});
        void pipeline.run(job.id).catch(()=>{});return reply.code(202).send({...job,...(selection?{selection}:{})});
      });
      if(bindings&&!scope.evidenceIds){
        const selected=await dependencies.inputReader.memoryPlanSelection(scope,bindings,policy);
        if(!selected.evidenceIds.length&&!selected.manualPlans.length)throw new StoreError('No evidence in this range',409);
        return await create(selected.evidenceIds,selected.manualPlans,{unavailable:selected.unavailable});
      }
      const requirements=bindings?.map(binding=>binding.requires);
      const selection=scope.evidenceIds?undefined:await dependencies.inputReader.memorySelection(scope,undefined,new EvidenceExposurePolicy(),requirements);
      let ids=scope.evidenceIds??selection!.evidenceIds;
      if(!ids.length)throw new StoreError('No evidence in this range',409);
      ids=[...new Set(ids)];
      for(let offset=0;offset<ids.length;offset+=200){
        const selected=ids.slice(offset,offset+200),records=await dependencies.memories.readEvidence(selected);
        if(selected.some(id=>!records.some(record=>record.id===id)))throw new StoreError('Selected evidence is missing',409);
        for(const record of records){
          const at=Date.parse(sourceContentTime(record));
          if((scope.sourceId&&record.provenance?.sourceId!==scope.sourceId)||(scope.deviceId&&record.deviceId!==scope.deviceId)||
             (scope.after&&at<Date.parse(scope.after))||(scope.before&&at>=Date.parse(scope.before)))throw new StoreError('Evidence is outside the selected range',409);
        }
      }
      // Typed originals have their text in separately archived transcript chunks.
      // Expand their preferred artifacts deterministically before creating batches.
      const expanded=new Set<string>();
      const heads=await dependencies.files.memoryFileHeads(ids);
      for(const id of ids){
        if(heads.has(id)){
          if(!heads.get(id))throw new StoreError('Selected file revision is superseded',409);
          for(let offset=0;;offset+=200){const chunks=await dependencies.files.chunks(id,offset,200);const current=await dependencies.files.currentEvidenceIds(chunks.map(chunk=>chunk.id));for(const chunk of chunks)if(current.has(chunk.id))expanded.add(chunk.id);if(expanded.size>20000)throw new StoreError('Choose a smaller range for memory extraction',413);if(chunks.length<200)break;}
        }else expanded.add(id);
        if(expanded.size>20000)throw new StoreError('Choose a smaller range for memory extraction',413);
      }
      ids=[...expanded];if(!ids.length)throw new StoreError('No processed evidence in this range',409);
      if(bindings){
        const selected=await dependencies.inputReader.memoryPlanSelection(scope,bindings,policy,ids);
        if(!selected.evidenceIds.length&&!selected.manualPlans.length)throw new StoreError('No allowed evidence in this range',409);
        return await create(selected.evidenceIds,selected.manualPlans,{unavailable:selected.unavailable});
      }
      return await create(ids,undefined,selection?{waiting:selection.waiting,unavailable:selection.unavailable}:undefined);
    });
    child.post('/api/memory-jobs/:id/pause',async req=>await dependencies.pipeline().pause(jobId(req.params)));
    child.post('/api/memory-jobs/:id/resume',async req=>await dependencies.pipeline().resume(jobId(req.params)));
    child.post('/api/memory-jobs/:id/cancel',async req=>await dependencies.pipeline().cancel(jobId(req.params)));
    const retryJob=async (
      pipeline:MemoryPipeline,
      job:Awaited<ReturnType<MemoryPipeline['get']>>,
      options:{modelProfileId?:string;selectedProvider?:string;quotaOnly:boolean;modelWaitOnly?:boolean},
    )=>{
      const id=job.id,operationId='memory:'+id,control=dependencies.modelAuthorizationHost.control;
      const batches=new Map(job.batches.map(batch=>[batch.id,batch]));
      return await control.manualCommand('owner-memory-retry:'+randomUUID(),[operationId],dependencies.availableModelConnections(),async ()=>{
        const steps=await pipeline.engine.retryableMemorySteps(operationId);
        // An exact retry clears the phase error before the parent can park.
        // Identify parked parents first so renewal is independent of row order.
        const parkedParents=new Set(steps.filter(step=>step.kind==='memory.batch'&&step.state==='waiting'&&
          step.error==='background_model_authorization_required').map(step=>step.id));
        for(const step of steps){
          const parent=step.kind==='memory.batch';
          const batch=batches.get(parent?step.id:String(step.input.batchId??''));
          const currentPhase=(step.kind==='memory.phase'||step.kind.startsWith('memory.phase.'))&&batch?.generationContract!==undefined&&step.input.generation===batch.generationContract;
          const selectingModel=(parent||currentPhase)&&batch&&options.selectedProvider!==undefined&&await pipeline.retrySelectsModel(job,batch,options.selectedProvider,options.quotaOnly);
          const waitingForModel=(parent||currentPhase)&&job.status==='waiting_for_model'&&
            ['configuration_changed','model_unconfigured'].includes(job.errorCode??'')&&step.state==='blocked';
          if(options.quotaOnly&&!selectingModel)continue;
          if(options.modelWaitOnly&&!waitingForModel)continue;
          if(!await control.stepAuthority(step.id)){await control.bindCurrentStep(step);continue;}
          const waitingForAuthority=batch?.status==='pending'&&batch.errorCode==='background_model_authorization_required'&&
            parkedParents.has(batch.id)&&(parent||currentPhase&&step.state==='waiting'&&(step.error===undefined||step.error===batch.errorCode));
          if(selectingModel||waitingForAuthority||waitingForModel)await control.renewOwnerRetryAuthority(step);
        }
        return await pipeline.acceptRetry(id,true,options.modelProfileId,{quotaOnly:options.quotaOnly});
      });
    };
    child.post('/api/memory-jobs/retry-failed',{bodyLimit:8192},async(req,reply)=>{
      const pipeline=dependencies.pipeline();
      const {errorCodes,limit}=z.object({
        errorCodes:z.array(z.string().min(1).max(120)).min(1).max(50).optional(),
        limit:z.number().int().min(1).max(500).default(200),
      }).strict().parse(req.body??{});
      const errorCodeSet=errorCodes?new Set(errorCodes):undefined;
      const includeModelWait=Boolean(errorCodeSet&&(errorCodeSet.has('configuration_changed')||errorCodeSet.has('model_unconfigured')));
      const candidates=await pipeline.retryCandidates(includeModelWait);
      const jobIds:string[]=[];
      const skippedReasons:Record<string,number>={};
      let skipped=0;
      const recordSkip=(reason:string)=>{skipped++;skippedReasons[reason]=(skippedReasons[reason]??0)+1;};
      for(const candidate of candidates){
        if(jobIds.length>=limit)break;
        // Yield between candidate inspections so bulk retries never starve HTTP requests.
        await yieldTurn();
        let job:Awaited<ReturnType<MemoryPipeline['get']>>;
        try{job=await pipeline.get(candidate.id);}catch(error){
          if(error instanceof StoreError&&error.statusCode===404)continue;
          throw error;
        }
        const failedBatches=job.batches.filter(batch=>batch.status==='failed');
        const retryableBatches=failedBatches.filter(batch=>batch.errorCode!=='memory_context_required');
        const hasRetryableInputPlan=candidate.hasInputPlan;
        const isRetryableModelWait=Boolean(
          includeModelWait&&job.status==='waiting_for_model'&&job.errorCode&&errorCodeSet!.has(job.errorCode)&&
          job.batches.some(batch=>batch.status==='pending'||batch.status==='failed'),
        );
        if(errorCodeSet){
          const jobCodes=new Set<string>([
            ...(job.errorCode?[job.errorCode]:[]),
            ...failedBatches.flatMap(batch=>batch.errorCode?[batch.errorCode]:[]),
          ]);
          const matchesFilter=[...jobCodes].some(code=>errorCodeSet.has(code));
          if(!matchesFilter)continue;
          const retryableMatches=isRetryableModelWait
            ||retryableBatches.some(batch=>batch.errorCode!==undefined&&errorCodeSet.has(batch.errorCode))
            ||Boolean(job.errorCode&&errorCodeSet.has(job.errorCode)&&(retryableBatches.length>0||hasRetryableInputPlan));
          if(!retryableMatches){
            if(failedBatches.some(batch=>batch.errorCode==='memory_context_required'&&errorCodeSet.has('memory_context_required'))){
              recordSkip('memory_context_required');
            }else{
              recordSkip('no_retryable_batches');
            }
            continue;
          }
        }
        if(['paused','pausing','cancelled','superseded'].includes(job.status)){recordSkip(job.status);continue;}
        if(job.status==='running'){recordSkip('already_running');continue;}
        if(!retryableBatches.length&&!hasRetryableInputPlan&&!isRetryableModelWait){
          if(failedBatches.length>0&&failedBatches.every(batch=>batch.errorCode==='memory_context_required')){
            recordSkip('memory_context_required');
          }else{
            recordSkip('no_retryable_batches');
          }
          continue;
        }
        try{
          // Retrying failed work preserves its authority. Only an explicit
          // model-wait selection can renew blocked steps through bulk retry.
          const accepted=isRetryableModelWait
            ?await retryJob(pipeline,job,{quotaOnly:false,modelWaitOnly:true})
            :await pipeline.acceptRetry(job.id,true);
          void accepted.completion.catch(()=>{});
          jobIds.push(job.id);
        }catch(error){
          if(error instanceof ProviderFailure){
            recordSkip(error.details.code||'retry_cooldown');
          }else if(error instanceof StoreError&&error.statusCode===409){
            const lower=error.message.toLowerCase();
            const reason=lower.includes('running')?'already_running'
              :lower.includes('cancelled')?'cancelled'
              :lower.includes('paused')?'paused'
              :lower.includes('model')?'model_unavailable'
              :'conflict';
            recordSkip(reason);
          }else{
            throw error;
          }
        }
      }
      return reply.code(202).send({retried:jobIds.length,skipped,jobIds,skippedReasons});
    });
    child.post('/api/memory-jobs/:id/retry',async(req,reply)=>{
      const pipeline=dependencies.pipeline(),id=jobId(req.params),operationId='memory:'+id;
      const {target}=z.object({target:z.enum(['topics','provider-quota','attribution']).optional()}).parse(req.query);
      if(target==='attribution'){
        dependencies.assertOwner(req);
        z.object({target:z.literal('attribution')}).strict().parse(req.query);
        const command=z.object({questionId:z.string().uuid(),expectedRevision:z.number().int().positive().safe(),requestId:z.string().uuid()}).strict().parse(req.body);
        const control=dependencies.modelAuthorizationHost.control;
        const accepted=await pipeline.retryAttribution(id,command,async(parents,child)=>{
          const authority=await control.stepAuthority(parents[0]);
          if(!authority)throw new StoreError('Original Memory authorization unavailable',409);
          for(const parent of parents.slice(1))if(await control.stepAuthority(parent)!==authority)
            throw new StoreError('Memory reassessment cannot combine different authorities',409);
          await control.inheritStep(parents[0],child);
        });
        return reply.code(202).send(accepted);
      }
      const {modelProfileId,batchId}=z.object({modelProfileId:modelProfileIdSchema.optional(),batchId:z.string().uuid().optional()}).parse(req.body??{});
      const quotaOnly=target==='provider-quota';
      if(batchId){
        dependencies.assertOwner(req);
        if(target!==undefined||modelProfileId!==undefined)throw new StoreError('A batch retry requires the current model profile',400);
      }
      if(quotaOnly&&modelProfileId===undefined)throw new StoreError('Select a replacement model profile for quota-waiting Memory work',400);
      const job=await pipeline.get(id);
      if(job.status==='superseded')throw new StoreError('Superseded memory job cannot be retried',409);
      if(target==='topics'||job.status==='completed'){
        if(batchId)throw new StoreError('Selected Memory batch is not available for retry',409);
        if(modelProfileId!==undefined)throw new StoreError('A model profile can only be selected for unfinished Memory extraction',409);
        if(['paused','pausing','cancelled'].includes(job.status))throw new StoreError('Memory job is paused or cancelled',409);
        await dependencies.retryTopics(operationId);
        return reply.code(202).send(job);
      }
      if(batchId){
        const step=await pipeline.engine.get(batchId);
        if(step?.kind!=='memory.batch'||step.operationId!==operationId||step.input.jobId!==id||step.input.batchId!==batchId)
          throw new StoreError('Selected Memory batch is not available for retry',409);
        // Resolve the original authority without renewing it. The executor
        // applies current exclusions and the switch to the batch and reset phases.
        if(!await dependencies.modelAuthorizationHost.control.stepAuthority(batchId))
          throw new StoreError('Original Memory authorization unavailable',409);
        const accepted=await pipeline.acceptRetry(id,true,undefined,{batchId});
        void accepted.completion.catch(()=>{});return reply.code(202).send(accepted.job);
      }
      const selectedProvider=modelProfileId===undefined?undefined:dependencies.modelSettings.select('memory',modelProfileId).settings.provider;
      const accepted=await retryJob(pipeline,job,{modelProfileId,selectedProvider,quotaOnly});
      void accepted.completion.catch(()=>{});return reply.code(202).send(accepted.job);
    });
  });
}
