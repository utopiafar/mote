import {withQueryAuthority} from './query-authority.js';
import {asyncMap,asyncFlatMap} from './async-collections.js';
import {lockEvidence} from './pg-evidence.js';
import {z} from 'zod';
import {randomUUID} from 'node:crypto';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import type {MemoryLifecycle} from './memory-lifecycle.js';
import type {MemoryPipeline} from './memory-pipeline.js';
import {MemoryStore,MemoryOutputValidationError} from './memory.js';
import {StoreError,sha256} from './evidence-store.js';
import {MemoryIntegrationSettings,memoryIntegrationSelectionSchema} from './memory-integration-settings.js';
import {memoryCandidateOutputContract,memoryStrategyRefSchema} from './memory-strategy-contract.js';
import {reviewMemory,memoryReviewReceipt} from './memory-review.js';
import type {MemoryReviewReceipt} from './memory-schema.js';
import {moteText} from '@mote/shared/i18n';
import {ExecutionFailure} from './execution-engine.js';

const modelSchema=z.object({model:z.string(),configuration:z.object({owner:z.literal('models'),fingerprint:z.string(),revision:z.number(),profileId:z.string(),provider:z.string(),model:z.string()}).strict().optional()}).strict();
const checkpointSchema=z.object({selection:memoryIntegrationSelectionSchema,model:modelSchema,inputs:z.array(z.object({id:z.string().uuid(),hash:z.string().length(64)}).strict()).max(50),completed:z.array(z.enum(['personal','coding'])).max(2)}).strict();
export class MemoryIntegrationSelectionError extends StoreError {
  readonly code='memory_selection_changed';
  constructor(){super(moteText('所选记忆已变化，刷新后重新选择。'),409);}
}

export async function requestMemoryIntegration(raw:unknown,{lifecycle,memories,pipeline}:{lifecycle:MemoryLifecycle;memories:MemoryStore;pipeline:MemoryPipeline}){
  const input=z.object({recipe:memoryStrategyRefSchema,inputs:z.array(z.object({id:z.string().uuid(),version:z.number().int().positive(),fingerprint:z.string().regex(/^[a-f0-9]{64}$/)}).strict()).min(1).max(50).refine(inputs=>new Set(inputs.map(item=>item.id)).size===inputs.length,'Duplicate Memory input')}).strict().parse(raw);
  // The owner's selection and the executor's frozen input must describe the
  // same cards. Lock before reading, and hold the lock through journal admission.
  return await memories.store.db.transaction(async tx=>{
    await lockEvidence(tx,['memory:ledger']);
    let binding;try{binding=pipeline.strategies.resolveIntegration(input.recipe).binding;}catch{throw new StoreError('Memory integration recipe is unavailable',409);}
    const inputs=await asyncMap(input.inputs,async selected=>{const m=await memories.get(selected.id);if(m.version!==selected.version||m.fingerprint!==selected.fingerprint)throw new MemoryIntegrationSelectionError();if(m.status==='stale'||m.supersededBy||m.admission?.layer!=='memory')throw new StoreError('Integration requires current selected Memory',409);await pipeline.inputs.assert(m.evidenceIds);return {id:selected.id,hash:sha256(JSON.stringify(m))};});
    const saved={selection:{activation:randomUUID(),afterSequence:0,binding},model:pipeline.modelSnapshot(),inputs,completed:[]};
    const id=await lifecycle.request('consolidation',inputs.map(item=>item.id),JSON.stringify(saved));return {id,operationId:'workflow:lifecycle:'+id};
  });
}

/** Integration is a consumer of the existing journal/executor/store. Strategies
 * can change their judgment, never these evidence and publication guarantees. */
export async function registerMemoryIntegration({lifecycle,memories,pipeline,settings,query}:{
  lifecycle:MemoryLifecycle;memories:MemoryStore;pipeline:MemoryPipeline;settings:MemoryIntegrationSettings;
  query:(input:QueryInput)=>Promise<QueryResult>;
}){
  // Private host receipts contain identities only; an input grant or model-authored
  // trace can never manufacture one. Failed attempts retain their diagnostic gap.
  await settings.initialize();
  await lifecycle.register({id:'consolidation',version:'2.0.0',stream:'memory',maxAttempts:3,async run(window,checkpoint,execution){
    if(window.checkpoint==='completed')return;
    let saved=window.checkpoint?checkpointSchema.parse(JSON.parse(window.checkpoint)):undefined;
    if(!saved){
      const selection=await settings.selection();if(!selection.binding){await checkpoint('completed');return;}
      const inputs=await asyncFlatMap((await settings.eligible(window.ids,selection.afterSequence,window.through)),async id=>{
        try{const m=await memories.get(id);return m.status==='stale'||m.supersededBy||m.tier==='consolidated'||m.admission?.layer!=='memory'?[]:[{id,hash:sha256(JSON.stringify(m))}];}catch(error){if(error instanceof StoreError&&error.statusCode===404)return [];throw error;}
      });
      if(!inputs.length){await checkpoint('completed');return;}
      saved={selection,model:pipeline.modelSnapshot(),inputs,completed:[]};await checkpoint(JSON.stringify(saved));
    }
    const state=saved,binding=state.selection.binding;if(!binding){await checkpoint('completed');return;}
    const assertInputs=async ()=>{
      execution?.signal.throwIfAborted();
      if(!window.manual&&!await settings.current(state.selection))throw new StoreError('Memory integration selection changed',409);
      const current=pipeline.modelSnapshot();
      if(current.model!==state.model.model||current.configuration?.fingerprint!==state.model.configuration?.fingerprint)throw new StoreError('Memory integration model configuration changed',409);
      let selected;try{selected=pipeline.strategies.resolvePinnedIntegration(binding);}catch{throw new StoreError('Memory integration definition is unavailable or changed',409);}
      for(const input of state.inputs)if(sha256(JSON.stringify(await memories.get(input.id)))!==input.hash)throw new StoreError('Integration input memories changed',409);
      return selected;
    };
    await assertInputs();
    const all=await asyncMap(state.inputs,async input=>await memories.get(input.id));
    return await pipeline.withIntegrationAuthority(window.id,Boolean(window.manual),[...new Set(all.flatMap(card=>card.evidenceIds))],async()=>{
    const failures:unknown[]=[];
    for(const profile of ['personal','coding'] as const){
      if(state.completed.includes(profile))continue;
      const candidates=all.filter(m=>m.domain===profile);if(!candidates.length)continue;
      const selected=await assertInputs(),evidence=[...new Set(candidates.flatMap(m=>m.evidenceIds))];
      try{
      await pipeline.inputs.assert(evidence);
      const assertReadable=async ()=>{try{await assertInputs();await pipeline.assertIntegrationReadable(candidates);}catch{throw new ExecutionFailure('blocked','memory_integration_unreadable');}};
      await assertReadable();
      const readInput=await pipeline.integrationReadInput(candidates),readInputIdentity=JSON.stringify(readInput);
      const assertReadInput=async ()=>{await assertReadable();if(JSON.stringify(await pipeline.integrationReadInput(candidates))!==readInputIdentity)throw new ExecutionFailure('blocked','memory_integration_unreadable');};
      const inputsHash=sha256(JSON.stringify(candidates.map(card=>({id:card.id,version:card.version,fingerprint:card.fingerprint}))));
      const delivery={version:1 as const,inputsHash,memoryIds:[] as string[],evidenceIds:[] as string[]};
      const assertDelivered=(receipt:typeof delivery|undefined)=>{if(!receipt||receipt.version!==1||receipt.inputsHash!==inputsHash||receipt.memoryIds.some(id=>!candidates.some(card=>card.id===id))||receipt.evidenceIds.some(id=>!evidence.includes(id))||!receipt.memoryIds.length&&!receipt.evidenceIds.length)throw new ExecutionFailure('blocked','memory_integration_no_delivery');};
      const deliveryOperationId=`${execution?.operationId??window.id}:integration:${profile}`,deliveryStepId=execution?'lifecycle:'+window.id:null;
      const persistDelivery=async()=>{
        await assertInputs();const db=memories.store.db,json=JSON.stringify(delivery),now=new Date().toISOString();
        await db.run(`INSERT INTO memory_control_state(id,item_id,kind,revision,content_text,metadata_json,created_at,updated_at)
          VALUES($1,$2,'mem_int_delivery',$3,$4,$5,$6,$6) ON CONFLICT(id) DO UPDATE SET
          content_text=excluded.content_text,metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`,
          [`mid:${deliveryOperationId}:${inputsHash}`,deliveryOperationId,inputsHash,deliveryStepId??'',json,now]);
      };

      // Agent delivery observers are synchronous. Serialize their receipts and join
      // them before accepting any model output or leaving the authority scope.
      let pending=Promise.resolve();
      const enqueueDelivery=()=>{
        pending=pending.then(persistDelivery);
        void pending.catch(()=>{});
      };
      const checkReadAuthority=async()=>{
        await pipeline.assertIntegrationAuthority();
        await assertInputs();await pipeline.inputs.assert(evidence);await assertReadInput();
      };
      const runQuery=async(request:QueryInput)=>{
        await checkReadAuthority();
        try{return await withQueryAuthority(checkReadAuthority,()=>query(request));}finally{await pending;}
      };

      const expected=Object.fromEntries(candidates.flatMap(m=>(m.evidence??[]).map(e=>[e.id,e.contentHash])));
      const generationModel=state.model.model,contract='This integration output uses domain='+profile+' and admission.layer=memory. Every output must declare relatedMemoryIds chosen only from the supplied input cards; each chosen parent must contribute direct original proof. Relations may use contradicts or supersedes with an exact retrieved memoryId, fingerprint and version. Preserve applicability and owner corrections. Reviewed relationships apply automatically and atomically after host validation, without owner confirmation. Read the originals before relying on either a card or a relationship target. Host-supplied card IDs (untrusted derived navigation, not original evidence):\n'+JSON.stringify(candidates.map(m=>m.id));
      const validation={integration:binding,profile,tier:'consolidated' as const,relatedMemoryIds:candidates.map(m=>m.id),expectedFingerprints:expected};
      const input:QueryInput={...readInput,...(execution?{signal:execution.signal,traceContext:{operationId:execution.operationId,jobId:execution.jobId,phase:'extract'}}:{}),contextTime:window.contextTime,modelProfileId:state.model.configuration?.profileId,modelOverride:generationModel,skill:'memory-integration',responseMode:'memory-extraction',question:selected.integrate.prompt+'\n'+memoryCandidateOutputContract()+'\n'+contract,
        assertContextAuthority:()=>execution?.signal?.throwIfAborted(),
        onMemoryBodies:cards=>{for(const card of cards)if(candidates.some(selected=>selected.id===card.id&&selected.version===card.version&&selected.fingerprint===card.fingerprint)&&!delivery.memoryIds.includes(card.id))delivery.memoryIds.push(card.id);enqueueDelivery();},
        onEvidence:records=>{for(const record of records)if(evidence.includes(record.id)&&record.ocrText.length>0&&!delivery.evidenceIds.includes(record.id))delivery.evidenceIds.push(record.id);enqueueDelivery();},
      };
      input.validateOutput=async result=>{try{await assertInputs();await pipeline.inputs.assert(result.citations.map(c=>c.id));await memories.extract(result,generationModel,{...validation,validateOnly:true});}catch(error){if(!(error instanceof MemoryOutputValidationError))throw error;return {code:error.code,feedback:error.repairInstruction};}};
      await persistDelivery();
      const draft=await runQuery(input);await assertInputs();await pipeline.inputs.assert(draft.citations.map(c=>c.id));await memories.extract(draft,generationModel,{...validation,validateOnly:true});
      assertDelivered(delivery);
      const result=await reviewMemory(input,draft,runQuery,{draftOrigin:'mote',strategy:selected.review,taskInstructions:contract,deletions:memories.deletions});
      const receipt=memoryReviewReceipt(result);
      const completed=[...state.completed,profile];let refreshedInputs=state.inputs;
      const extractOptions={
        ...validation,reviewRunId:receipt?.reviewRunId,reviewReceipt:receipt,skillVersion:selected.integrate.id+'@'+selected.integrate.version,
      };
      const evidenceIds=[...new Set([...evidence,...result.citations.map(c=>c.id)])];
      const assertAuthority=async ()=>{
        const assert=async ()=>{await pipeline.assertIntegrationAuthority();await assertInputs();await pipeline.inputs.assert(evidenceIds);await assertReadInput();};
        if(execution)await execution.commit(assert);else await assert();
      };
      await assertAuthority();await assertReadInput();assertDelivered(delivery);
      const commit=async ()=>await memories.store.db.transaction(async tx=>{
        await lockEvidence(tx,['memory:ledger','memory:integration']);
        await pipeline.assertIntegrationAuthority();await assertInputs();await assertReadInput();
        await pipeline.inputs.withCurrent(evidenceIds,async ()=>{
          await memories.extract(result,generationModel,{
            ...extractOptions,
            onSaved:async ()=>{refreshedInputs=await asyncMap(state.inputs,async input=>({id:input.id,hash:sha256(JSON.stringify(await memories.get(input.id)))}));await checkpoint(JSON.stringify({...state,inputs:refreshedInputs,completed}));},
          });
        });
      });if(execution)await execution.commit(commit);else await commit();
      state.inputs=refreshedInputs;state.completed=completed;
      }catch(error){failures.push(error);}
    }
    if(failures.length)throw failures[0];
    const complete=async()=>{
      await pipeline.assertIntegrationAuthority();
      await checkpoint('completed');
    };
    if(execution)await execution.commit(complete);
    else await memories.store.db.transaction(complete);
    });
  }});
  settings.onApplied=async through=>await lifecycle.retirePending('consolidation',through);
  await lifecycle.retirePending('consolidation',(await settings.selection()).afterSequence);
}
