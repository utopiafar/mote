import {EXECUTION_POLICIES} from './execution-policy.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
import {StoreError} from './evidence-store.js';
import type {MaterialStore} from './materials.js';
import {deleteItemFts,insertItemFts,materialHeadId} from './unified-storage.js';

export type MaterialIndexStatus={state:'disabled'|'pending'|'running'|'indexed'|'failed';revision?:string;reason?:string};
type Request={material_id:string;revision:string;enabled:number;generation:number;state:MaterialIndexStatus['state'];error:string|null};
type Input={materialId:string;revision:string;generation:number};
type Projection={rowid:number;coding:boolean;blocks:{id:number;text:string}[];text?:string};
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
      validate:step=>this.valid(step),execute:async(step,signal)=>{signal.throwIfAborted();return this.projection(step);},
      commit:(step,result)=>this.commit(step,result as Projection),project:step=>this.project(step),
      classify:error=>new ExecutionFailure('permanent',error instanceof StoreError&&error.statusCode===507?'storage_full':'material_index_failed'),maxAttempts:1});
  }
  private request(id:string){
    const raw=this.materials.store.db.prepare("SELECT item_id AS material_id,revision,current AS enabled,content_text AS state,metadata_json FROM pipeline_work_queue WHERE id=? AND kind='material_index_request'").get(`mat_idx:${id}`) as {material_id:string;revision:string;enabled:number;state:MaterialIndexStatus['state'];metadata_json:string}|undefined;
    if(!raw)return undefined;
    const meta=JSON.parse(raw.metadata_json) as {generation:number;error:string|null};
    return {material_id:raw.material_id,revision:raw.revision,enabled:raw.enabled,generation:meta.generation,state:raw.state,error:meta.error};
  }
  private valid(step:ExecutionStep){
    const input=step.input as Input,row=this.request(input.materialId),head=this.materials.get(input.materialId);
    return Boolean(!this.closed&&row?.enabled&&row.revision===input.revision&&row.generation===input.generation&&head?.revision===input.revision);
  }
  private projection(step:ExecutionStep):Projection {
    if(!this.valid(step))throw new ExecutionFailure('stale','input_changed');
    const input=step.input as Input,db=this.materials.store.db,head=this.materials.get(input.materialId)!;
    const rowid=Number(db.prepare("SELECT rowid FROM material_state WHERE id=? AND kind='material_head'").get(materialHeadId(input.materialId))!.rowid);
    const coding=Boolean(db.prepare("SELECT 1 FROM material_state WHERE id=? AND kind='material_coding_snapshot'").get(`mat_cs:${input.materialId}:${input.revision}`));
    if(coding){
      // Reused Coding prefix blocks retain their index rows. Only the new tail
      // is read, while query joins continue to filter old closed intervals.
      const blocks=db.prepare(`SELECT b.rowid AS id,COALESCE(sc.text,p.content_text,'') AS text FROM material_state b
        LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
        LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
        WHERE b.kind='material_block_version' AND b.item_id=? AND json_extract(b.metadata_json,'$.kind')='text'
        AND CAST(json_extract(b.metadata_json,'$.from_sequence') AS INTEGER)<=? AND (json_extract(b.metadata_json,'$.until_sequence') IS NULL OR CAST(json_extract(b.metadata_json,'$.until_sequence') AS INTEGER)>?)
        AND NOT EXISTS(SELECT 1 FROM items_fts_keys f WHERE f.kind='material_block' AND f.item_id=CAST(b.rowid AS TEXT))`).all(input.materialId,head.sequence,head.sequence) as {id:number;text:string}[];
      return {rowid,coding,blocks};
    }
    const text=db.prepare(`SELECT COALESCE(sc.text,p.content_text,'') AS text,json_extract(b.metadata_json,'$.format') AS format FROM material_state b
      LEFT JOIN item_chunks sc ON sc.id=json_extract(b.metadata_json,'$.source_chunk_id')
      LEFT JOIN material_state p ON p.id='mp:'||b.content_text AND p.kind='material_payload'
      WHERE b.kind='material_block' AND b.item_id=? AND b.revision=? ORDER BY CAST(json_extract(b.metadata_json,'$.idx') AS INTEGER)`).all(input.materialId,input.revision)
      .map(row=>String(row.text)+(row.format==='markdown-fragment'?'':'\n')).join('');
    return {rowid,coding,blocks:[],text};
  }
  private commit(step:ExecutionStep,result:Projection){
    if(!this.valid(step))throw new ExecutionFailure('stale','input_changed');
    const input=step.input as Input,db=this.materials.store.db,nowIso=new Date().toISOString();
    // All FTS writes and restored search authority commit together, separately
    // from the organizer/publication transaction.
    deleteItemFts(db,input.materialId,'material');
    if(result.coding){
      const removeFts=db.prepare("DELETE FROM items_fts WHERE rowid IN (SELECT fts_rowid FROM items_fts_keys WHERE kind='material_block' AND item_id=?)");
      const removeKey=db.prepare("DELETE FROM items_fts_keys WHERE kind='material_block' AND item_id=?");
      const insertFts=db.prepare("INSERT INTO items_fts(item_id,kind,title,body) VALUES(?,'material_block','',?)");
      const insertKey=db.prepare("INSERT OR IGNORE INTO items_fts_keys(kind,item_id,fts_rowid) VALUES('material_block',?,?)");
      for(const block of result.blocks){
        const key=String(block.id);
        removeFts.run(key);
        removeKey.run(key);
        const inserted=insertFts.run(key,block.text);
        insertKey.run(key,Number(inserted.lastInsertRowid));
      }
    }
    else insertItemFts(db,input.materialId,'material','',result.text!);
    db.prepare("INSERT OR IGNORE INTO material_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'material_searchable','1','','{}',1,?,?)").run(`mat_srch:${input.materialId}`,input.materialId,nowIso,nowIso);
  }
  private project(step:ExecutionStep){
    const input=step.input as Input,state:MaterialIndexStatus['state']=step.state==='succeeded'?'indexed':
      step.state==='running'?'running':step.state==='waiting'?'pending':'failed';
    this.materials.store.db.prepare(`UPDATE pipeline_work_queue SET content_text=?,metadata_json=json_set(metadata_json,'$.error',?),updated_at=?
      WHERE id=? AND kind='material_index_request' AND revision=? AND CAST(json_extract(metadata_json,'$.generation') AS INTEGER)=? AND current=1`)
      .run(state,step.error??null,new Date().toISOString(),`mat_idx:${input.materialId}`,input.revision,input.generation);
  }
  private enqueue(row:Request){return this.engine.enqueue(operation(row.material_id),KIND,
    {materialId:row.material_id,revision:row.revision,generation:row.generation},
    {id:stepId(row),generation:{slot:'index',version:String(row.generation)}});}
  async tick(limit=200){
    if(this.closed)return;
    this.materials.pruneIndexes();
    const rawRows=this.materials.store.db.prepare("SELECT item_id AS material_id,revision,current AS enabled,content_text AS state,metadata_json FROM pipeline_work_queue WHERE kind='material_index_request' AND current=1 AND content_text IN ('pending','running') LIMIT ?").all(limit) as {material_id:string;revision:string;enabled:number;state:MaterialIndexStatus['state'];metadata_json:string}[];
    const rows:Request[]=rawRows.map(r=>{const meta=JSON.parse(r.metadata_json) as {generation:number;error:string|null};return {material_id:r.material_id,revision:r.revision,enabled:r.enabled,generation:meta.generation,state:r.state,error:meta.error};});
    const ids:string[]=[];
    for(const row of rows){
      try{ids.push(this.enqueue(row));}
      catch(error){this.materials.store.db.prepare("UPDATE pipeline_work_queue SET content_text='failed',metadata_json=json_set(metadata_json,'$.error',?) WHERE id=? AND kind='material_index_request' AND CAST(json_extract(metadata_json,'$.generation') AS INTEGER)=?")
        .run(error instanceof StoreError&&error.statusCode===507?'storage_full':'material_index_unavailable',`mat_idx:${row.material_id}`,row.generation);}
    }
    // The engine classifies index failures into the durable independent state.
    await this.engine.drain(ids);
  }
  retry(id:string){
    if(this.closed)throw new StoreError('Material indexing is closed',503);
    const row=this.request(id);if(!row||!this.materials.get(id))throw new StoreError('Material not found',404);
    if(!row.enabled)throw new StoreError('Material indexing is disabled',409);
    const step=this.enqueue(row);if(this.engine.get(step)?.state!=='running')this.engine.retry(step,true);
    return this.materials.indexStatus(id);
  }
  close(){return this.closing??=(async()=>{this.closed=true;await this.unregister();})();}
}
