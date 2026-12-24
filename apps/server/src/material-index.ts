import {EXECUTION_POLICIES} from './execution-policy.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
import {StoreError} from './evidence-store.js';
import type {MaterialStore} from './materials.js';
import {lockEvidence} from './pg-evidence.js';

export type MaterialIndexStatus={state:'disabled'|'pending'|'running'|'indexed'|'failed';revision?:string;reason?:string};
type Request={material_id:string;revision:string;enabled:boolean;generation:number;state:MaterialIndexStatus['state'];error:string|null};
type Input={materialId:string;revision:string;generation:number};
type Projection={text:string};
const requestColumns=`item_id AS material_id,revision,current AS enabled,content_text AS state,
   (metadata_json->>'generation')::int AS generation,metadata_json->>'error' AS error`;
const KIND='material.index';
const operation=(id:string)=>`material-index:${id}`;
const stepId=(row:Request)=>`${operation(row.material_id)}:${row.generation}`;
const runtimes=new WeakMap<ExecutionEngine,MaterialIndexRuntime>();

/** One handler on the host's shared engine. Index failures and retries have
 * their own operation and never invalidate an already published revision. */
export function materialIndexRuntime(materials:MaterialStore,engine:ExecutionEngine){
  let runtime=runtimes.get(engine);
  // A closed runtime is fenced by its own flag; rebinding after the owner's
  // stop creates a fresh registration instead of reviving stale admission.
  if(!runtime||runtime.closed){runtime=new MaterialIndexRuntime(materials,engine);runtimes.set(engine,runtime);}
  return runtime;
}
export class MaterialIndexRuntime {
  closed=false;
  private closing?:Promise<void>;
  private unregister:()=>Promise<void>;
  constructor(readonly materials:MaterialStore,readonly engine:ExecutionEngine){
    this.unregister=engine.register({kind:KIND,pool:'material.index',concurrency:()=>2,policy:EXECUTION_POLICIES.deterministic,timeoutMs:300000,
      resourceKeys:step=>[`material:${(step.input as Input).materialId}`],
      validate:async step=>await this.valid(step),execute:async(step,signal)=>{signal.throwIfAborted();return await this.projection(step);},
      commit:async (step,result)=>await this.commit(step,result as Projection),project:async step=>await this.project(step),
      classify:error=>new ExecutionFailure('permanent',error instanceof StoreError&&error.statusCode===507?'storage_full':'material_index_failed'),maxAttempts:1});
  }
  private request(id:string){
    return this.materials.store.db.get<Request>(`SELECT ${requestColumns} FROM pipeline_work_queue
      WHERE id=$1 AND kind='material_index_request'`,['mat_idx:'+id]);
  }
  private async valid(step:ExecutionStep){
    const input=step.input as Input,row=await this.request(input.materialId),head=await this.materials.get(input.materialId);
    return Boolean(!this.closed&&row?.enabled&&row.revision===input.revision&&row.generation===input.generation&&head?.revision===input.revision);
  }
  private async projection(step:ExecutionStep):Promise<Projection>{
    // The execution grant validates the request immediately before execute.
    // Recheck the actual head here and the complete request under the commit lock.
    const input=step.input as Input,db=this.materials.store.db,head=await this.materials.get(input.materialId);
    if(!head||head.revision!==input.revision)throw new ExecutionFailure('stale','input_changed');
    // Keep the original separator rules across block boundaries and index only
    // the open Coding intervals belonging to this authorized generation.
    const rows=await db.all<{text:string;format:string}>(`SELECT coalesce(sc.content_text,p.content_text,'') AS text,
        b.metadata_json->>'format' AS format FROM material_state b
        LEFT JOIN item_chunks sc ON sc.id=b.metadata_json->>'source_chunk_id'
        LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
        WHERE b.item_id=$1 AND ((b.kind='material_block' AND b.revision=$2)
          OR (b.kind='material_block_version' AND (b.metadata_json->>'from_sequence')::int<=$3
            AND coalesce((b.metadata_json->>'until_sequence')::int,2147483647)>$3))
        ORDER BY (b.metadata_json->>'idx')::int`,[input.materialId,input.revision,head.sequence]);
    return {text:rows.map(row=>row.text+(row.format==='markdown-fragment'?'':'\n')).join('')};
  }
  private async commit(step:ExecutionStep,result:Projection){
    const input=step.input as Input,db=this.materials.store.db;
    await db.transaction(async tx=>{
      await lockEvidence(tx,['material:'+input.materialId]);
      if(!await this.valid(step))throw new ExecutionFailure('stale','input_changed');
      await tx.run(`INSERT INTO material_state(id,item_id,kind,revision,content_text)
        VALUES($1,$2,'material_searchable',$3,$4) ON CONFLICT(id) DO UPDATE
        SET revision=excluded.revision,content_text=excluded.content_text,current=true,updated_at=now()`,
        ['mat_srch:'+input.materialId,input.materialId,input.revision,result.text]);
    });
  }
  private async project(step:ExecutionStep){
    const input=step.input as Input,state:MaterialIndexStatus['state']=step.state==='succeeded'?'indexed':
      step.state==='running'?'running':step.state==='waiting'?'pending':'failed';
    await this.materials.store.db.run(`UPDATE pipeline_work_queue SET content_text=$1,
      metadata_json=metadata_json || jsonb_build_object('error',$2::text),updated_at=now()
      WHERE id=$3 AND kind='material_index_request' AND revision=$4 AND (metadata_json->>'generation')::int=$5 AND current`,
      [state,step.error??null,'mat_idx:'+input.materialId,input.revision,input.generation]);
  }
  private enqueue(row:Request){return this.engine.enqueue(operation(row.material_id),KIND,
    {materialId:row.material_id,revision:row.revision,generation:row.generation},
    {id:stepId(row),generation:{slot:'index',version:String(row.generation)}});}
  async tick(limit=200){
    if(this.closed)return;
    const rows=await this.materials.store.db.all<Request>(`SELECT ${requestColumns} FROM pipeline_work_queue
      WHERE kind='material_index_request' AND current AND content_text IN ('pending','running') ORDER BY updated_at,id LIMIT $1`,[limit]);
    const ids:string[]=[];
    for(const row of rows){
      try{ids.push(await this.enqueue(row));}
      catch(error){
        await this.materials.store.db.run(`UPDATE pipeline_work_queue SET content_text='failed',
          metadata_json=metadata_json || jsonb_build_object('error',$1::text) WHERE id=$2 AND kind='material_index_request'
          AND (metadata_json->>'generation')::int=$3 AND current`,
          [error instanceof StoreError&&error.statusCode===507?'storage_full':'material_index_unavailable','mat_idx:'+row.material_id,row.generation]);
      }
    }
    // The engine classifies index failures into the durable independent state.
    await this.engine.drain(ids);
  }
  async retry(id:string){
    if(this.closed)throw new StoreError('Material indexing is closed',503);
    const row=await this.request(id);if(!row||!await this.materials.get(id))throw new StoreError('Material not found',404);
    if(!row.enabled)throw new StoreError('Material indexing is disabled',409);
    const step=await this.enqueue(row);if((await this.engine.get(step))?.state!=='running')await this.engine.retry(step,true);
    return await this.materials.indexStatus(id);
  }
  close(){return this.closing??=(async()=>{this.closed=true;await this.unregister();})();}
}
