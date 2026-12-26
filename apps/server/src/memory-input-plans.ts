import {z} from 'zod';
import type {EvidenceStore as Store} from './evidence-store.js';
import {memoryRecipeBindingSchema,type MemoryStrategyRef} from './memory-strategy-contract.js';
import {materialRequirementsSchema,type MaterialInputPin} from './material-readiness.js';
import {materialSourcePinSchema} from './material-source-pin.js';

/** Host-created selection metadata. Execution state belongs to ExecutionEngine. */
export const manualMemoryInputPlanSchema=z.object({materialId:z.string().regex(/^mat_[a-f0-9]{64}$/),selectedRef:z.string().max(256),sourcePin:materialSourcePinSchema,strategy:memoryRecipeBindingSchema,required:materialRequirementsSchema,evidenceAllowList:z.array(z.string().uuid()).max(20000).optional()}).strict();
export type ManualMemoryInputPlanRequest=z.infer<typeof manualMemoryInputPlanSchema>;
export type ManualMemoryInputPlan=ManualMemoryInputPlanRequest&{id:string;jobId:string;resolvedInput?:MaterialInputPin;batchIds?:string[];coveredByBatchId?:string};
export type MemoryPlanSummary={total:number;waiting:number;blocked:number;stale:number;completed:number};
export type MemoryRecipeProgress={recipe:MemoryStrategyRef;inputs:MemoryPlanSummary;completedBatches:number;failedBatches:number;supersededBatches?:number;reasons:{code:string;required?:string[];materialRef?:string}[]};
export class MemoryInputPlans {
 constructor(private store:Store){}
 async list(jobId:string){
  const rows=await this.store.db.all<{json:ManualMemoryInputPlan}>('SELECT json FROM memory_input_plans WHERE job_id=$1 ORDER BY plan_seq',[jobId]);
  return rows.map(row=>row.json);
 }
 async byIds(ids:readonly string[]){
  if(!ids.length)return new Map<string,ManualMemoryInputPlan>();
  const rows=await this.store.db.all<{id:string;json:ManualMemoryInputPlan}>('SELECT id,json FROM memory_input_plans WHERE id=ANY($1)',[ids]);
  return new Map(rows.map(row=>[row.id,row.json]));
 }
 async get(id:string){
  return (await this.store.db.get<{json:ManualMemoryInputPlan}>('SELECT json FROM memory_input_plans WHERE id=$1',[id]))?.json;
 }
 async put(plan:ManualMemoryInputPlan){
  await this.store.db.run(`INSERT INTO memory_input_plans(id,job_id,material_id,json) VALUES($1,$2,$3,$4)
    ON CONFLICT(id) DO UPDATE SET json=excluded.json`,[plan.id,plan.jobId,plan.materialId,plan]);
 }
}
