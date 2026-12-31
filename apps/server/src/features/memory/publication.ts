import type {FastifyInstance,FastifyReply} from 'fastify';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import type {QueryInput} from '@mote/agent';
import type {QueryResult} from '@mote/shared';
import {scopeFields,validRange} from '../../query-scope.js';
import {modelProfileIdSchema,type ModelSettingsStore} from '../../model-settings.js';
import {attributionInstruction} from '../../memory-attribution.js';
import {MEMORY_CONTEXT_PRIORITY_CONTRACT} from '../../memory-strategy-contract.js';
import {MemoryOutputValidationError,MEMORY_EXTRACTION_PROMPT,memoryEvidenceFingerprint,type MemoryStore} from '../../memory.js';
import type {Memory} from '../../memory-schema.js';
import {memoryReviewReceipt,type MemoryDraftOrigin} from '../../memory-review.js';
import type {MemoryReviewStrategy} from '../../memory-strategy-contract.js';
import type {MemoryPipeline} from '../../memory-pipeline.js';
import type {MemoryInputSelection} from '../../evidence-read-ports.js';
import type {FileStore} from '../../files.js';
import {StoreError,type EvidenceStore as Store} from '../../evidence-store.js';
import type {ModelAuthorizationHost} from '../../model-authorization-host.js';
import type {ModelConnection} from '../../background-model-authorization.js';
import {EvidenceExposurePolicy} from '../../evidence-exposure.js';

export type MemoryOwnerDeletionResult={deleted:number};

/** Owner HTTP commands retain their existing authorization and response bodies. */
export interface MemoryOwnerPublication {
  withOwnerWork<T>(work:()=>Promise<T>):Promise<T>;
  publish(id:string,version?:number):Promise<Memory>;
  correct(id:string,input:unknown,assertCurrent?:()=>Promise<void>):Promise<Memory>;
  delete(id:string):Promise<MemoryOwnerDeletionResult>;
}

export function createLocalMemoryOwnerPublication(memories:Pick<MemoryStore,'publish'|'correct'|'delete'>):MemoryOwnerPublication {
  return Object.freeze({
    withOwnerWork:async<T>(work:()=>Promise<T>)=>await work(),
    publish:async(id:string,version?:number)=>await memories.publish(id,version),
    correct:async(id:string,input:unknown,assertCurrent?:()=>Promise<void>)=>await memories.correct(id,input,assertCurrent?{assertCurrent}:undefined),
    delete:async(id:string)=>await memories.delete(id),
  });
}

export interface MemoryOwnerRouteDependencies {
  readonly owner:Pick<MemoryOwnerPublication,'publish'|'correct'|'delete'|'withOwnerWork'>;
  readonly readable:()=>boolean;
  readonly writable:()=>boolean;
}

export interface MemoryExtractRouteDependencies {
  readonly owner:Pick<MemoryOwnerPublication,'withOwnerWork'>;
  readonly pipeline:()=>MemoryPipeline;
  readonly store:Store;
  readonly files:FileStore;
  readonly inputReader:MemoryInputSelection;
  readonly memories:MemoryStore;
  readonly modelSettings:ModelSettingsStore;
  readonly query:(input:QueryInput)=>Promise<QueryResult>;
  readonly reviewExtraction:(input:QueryInput,result:QueryResult,strategy?:MemoryReviewStrategy|null,draftOrigin?:MemoryDraftOrigin)=>Promise<QueryResult>;
  readonly modelAuthorizationHost:ModelAuthorizationHost;
  readonly availableModelConnections:()=>ModelConnection[];
  readonly readable:()=>boolean;
  readonly writable:()=>boolean;
}

const routeGuard=(readable:()=>boolean,writable:()=>boolean)=>async(request:{method:string},reply:FastifyReply)=>{
  const write=request.method!=='GET'&&request.method!=='HEAD';
  if(write?!writable():!readable())return reply.code(503).send({error:'feature_unavailable'});
};

/** Owner mutations for published Memory. */
export function registerMemoryOwnerRoutes(app:FastifyInstance,dependencies:MemoryOwnerRouteDependencies){
  app.register(async child=>{
    child.addHook('onRequest',routeGuard(dependencies.readable,dependencies.writable));
    child.post('/api/memories/:id/publish',async req=>{const body=z.object({version:z.number().int().positive().optional()}).strict().parse(req.body??{});return await dependencies.owner.withOwnerWork(async ()=>await dependencies.owner.publish((req.params as {id:string}).id,body.version));});
    child.post('/api/memories/:id/correct',async req=>await dependencies.owner.withOwnerWork(async ()=>await dependencies.owner.correct((req.params as {id:string}).id,req.body)));
    child.delete('/api/memories/:id',async req=>await dependencies.owner.delete((req.params as {id:string}).id));
  });
}

/** Manual extraction publishes host-validated memories directly by default;
 * callers can opt into an additional independent review with review: true. */
export function registerMemoryExtractRoute(app:FastifyInstance,dependencies:MemoryExtractRouteDependencies){
  app.register(async child=>{
    child.addHook('onRequest',routeGuard(dependencies.readable,dependencies.writable));
    child.post('/api/memories/extract',async req=>{
      const execute=async()=>{
        const pipeline=dependencies.pipeline();
        const {modelProfileId,review,...scope}=z.object({...scopeFields,modelProfileId:modelProfileIdSchema.optional(),review:z.boolean().optional()}).strict().refine(validRange).parse(req.body??{}),profile=dependencies.modelSettings.select('memory',modelProfileId);
        const selected=await dependencies.inputReader.memorySelection(scope,undefined,new EvidenceExposurePolicy());
        if(!selected.evidenceIds.length)throw new StoreError('No processed evidence in this range',409);
        const records=await dependencies.memories.readEvidence(selected.evidenceIds),expectedFingerprints=Object.fromEntries(records.map(record=>[record.id,memoryEvidenceFingerprint(record)]));
        const evidenceRanges=records.map(record=>({id:record.id,offset:0,length:record.ocrText.length}));
        const question=MEMORY_EXTRACTION_PROMPT+'\n'+MEMORY_CONTEXT_PRIORITY_CONTRACT+attributionInstruction+(review?'':'\nThis direct extraction publishes host-validated memories without an additional independent semantic review. Assess admission, attribution, and uncertainty in this call.');
        const input:QueryInput={...scope,evidenceRanges,evidenceIds:selected.evidenceIds,modelProfileId:profile.id,modelOverride:profile.settings.model,skill:'memory-extraction',responseMode:'memory-extraction',question};
        const validatedAnswers=new Set<string>();
        input.validateOutput=async result=>{
          const key=JSON.stringify([result.runId,result.answer,result.citations.map(c=>c.id)]);
          try{
            await pipeline.inputs.assert(result.citations.map(c=>c.id),profile.id);
            if(!validatedAnswers.has(key)){
              await dependencies.memories.extract(result,profile.settings.model,{validateOnly:true,expectedFingerprints,evidenceRanges});
              validatedAnswers.add(key);
            }
          }catch(error){if(!(error instanceof MemoryOutputValidationError))throw error;return error;}
        };
        const draft=await dependencies.query(input);
        await pipeline.inputs.assert(draft.citations.map(c=>c.id),profile.id);
        const result=await dependencies.reviewExtraction(input,draft,review?undefined:null,'mote');
        const options={expectedFingerprints,evidenceRanges,reviewRunId:memoryReviewReceipt(result)?.reviewRunId,reviewReceipt:memoryReviewReceipt(result)};
        await pipeline.inputs.assert(result.citations.map(c=>c.id),profile.id);
        return await pipeline.inputs.withCurrent(result.citations.map(c=>c.id),async ()=>await dependencies.memories.extract(result,profile.settings.model,options),profile.id);
      };
      return await dependencies.modelAuthorizationHost.manual('owner-extract:'+randomUUID(),dependencies.availableModelConnections(),async ()=>await dependencies.owner.withOwnerWork(execute));
    });
  });
}
