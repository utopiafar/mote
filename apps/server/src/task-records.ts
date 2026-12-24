import {randomUUID} from 'node:crypto';
import {operationStateSchema,type OperationState,type EvidenceDependencies} from '@mote/shared';
import {z} from 'zod';
import {StoreError,sha256,type EvidenceStore as Store} from './evidence-store.js';
import {parseStoredJson} from './private-storage.js';
import {ASSISTANT_REVISION,IDEAS_STARTED_REVISION,bumpProjectionRevision} from './projection-revisions.js';
import {canonicalRecipeJson} from './recipe-contract.js';
import {addTaskEvidence,deleteTaskEvidence,onTaskRecordsRetired,retireTaskRecordsByIds,taskEvidenceIds,validateTaskDependencies} from './task-evidence.js';
import {EVIDENCE_LINK_OWNER,EVIDENCE_LINK_ROLE,EVIDENCE_LINK_TARGET,listEvidenceLinkTargets} from './evidence-links.js';
import type {PgTransaction} from './pg-database.js';
import {lockEvidence,PgParams} from './pg-evidence.js';

/** Server-local task metadata, not a second assistant DTO or execution engine.
 * Scope, origin, model choice and domain input stay in the caller's existing
 * typed input. Public wire definitions belong to the shared contract. */
export type TaskRecord={id:string;operationId:string;kind:string;state:OperationState;revision:number;createdAt:string;updatedAt:string};
type Row={id:string;operation_id:string;kind:string;state:OperationState;revision:number;request_hash:string;input_json:string|null;result_json:string|null;created_at:Date;updated_at:Date};
/** Scope/domain owners check current permissions and pinned versions here,
 * inside the same transaction as the read/write. A receipt is no authorization. */
export type AssertTaskCurrent=(evidenceIds:readonly string[])=>void|Promise<void>;
const identity=z.string().min(1).max(512);
const defaultPayloadMaxBytes=2_000_000;
const metadata=(row:Row):TaskRecord=>({id:row.id,operationId:row.operation_id,kind:row.kind,state:row.state,revision:row.revision,createdAt:row.created_at.toISOString(),updatedAt:row.updated_at.toISOString()});
const terminal=(state:OperationState)=>['succeeded','cancelled','stale','skipped'].includes(state);
async function checkCurrent(assertCurrent:AssertTaskCurrent,ids:readonly string[]){
  await assertCurrent(ids);
}

export class TaskRevisionConflict extends StoreError {
  constructor(){super('Task record changed; reload before continuing',409);}
}

/** Owner-only durable requests/products. No logging, indexing, original-evidence
 * export, authorization minting, queue, retry policy or automatic model call. */
export class TaskRecords {
  constructor(private readonly store:Store,private readonly now=()=>new Date().toISOString()){}

  private transaction<T>(run:(tx:PgTransaction)=>Promise<T>){
    return this.store.db.transaction(run);
  }
  private async row(id:string,lock=false):Promise<Row>{
    const row=await this.store.db.get<Row>(`SELECT id,operation_id,kind,state,revision,request_hash,input_json::text,result_json::text,created_at,updated_at
      FROM task_records WHERE id=$1 ${lock?'FOR UPDATE':''}`,[id]);
    if(!row)throw new StoreError('Task record not found',404);return row;
  }
  private async current(id:string,expectedRevision:number,lock=false){
    const row=await this.row(id,lock);
    if(!Number.isSafeInteger(expectedRevision)||row.revision!==expectedRevision||row.state==='stale'||row.state==='cancelled')
      throw new TaskRevisionConflict();
    return row;
  }
  private normalize(value:unknown,maxBytes=defaultPayloadMaxBytes){
    // JSON round-trip strips undefined consistently before hashing or storage.
    // Validation errors never include the private value or a parser excerpt.
    let plain:string;
    try{plain=JSON.stringify(value);if(plain===undefined)throw Error();JSON.parse(plain);}
    catch{throw new StoreError('Task payload must be JSON');}
    if(Buffer.byteLength(plain)>maxBytes)throw new StoreError('Task payload is too large',413);
    return JSON.parse(plain) as unknown;
  }
  private async dependencies(id:string){return await listEvidenceLinkTargets(this.store.db,EVIDENCE_LINK_OWNER.task,id,EVIDENCE_LINK_TARGET.item,EVIDENCE_LINK_ROLE.evidence);}

  async create(input:{operationId:string;kind:string;requestId:string;input:unknown;evidenceDependencies:EvidenceDependencies},assertCurrent:AssertTaskCurrent,
    {maxInputBytes=defaultPayloadMaxBytes}:{maxInputBytes?:number}={}):Promise<TaskRecord>{
    const operationId=identity.parse(input.operationId),kind=identity.parse(input.kind),requestId=identity.parse(input.requestId);
    return await this.transaction(async tx=>{
      const payload=this.normalize(input.input,maxInputBytes),dependencies=validateTaskDependencies(input.evidenceDependencies);
      const hash=sha256(canonicalRecipeJson({operationId,kind,input:payload,evidenceDependencies:dependencies}));
      await lockEvidence(tx,['task:request:'+requestId]);
      const prior=await this.store.db.get<Row>('SELECT id,operation_id,kind,state,revision,request_hash,input_json::text,result_json::text,created_at,updated_at FROM task_records WHERE request_id=$1',[requestId]);
      if(prior){if(prior.request_hash!==hash)throw new StoreError('Task request ID was reused with different content',409);return metadata(prior);}
      const ids=await taskEvidenceIds(this.store,dependencies);await checkCurrent(assertCurrent,ids);
      const encoded=JSON.stringify(payload);
      const id=randomUUID(),now=this.now();
      await this.store.db.run(`INSERT INTO task_records VALUES($1,$2,$3,'waiting',1,$4,$5,$6,NULL,$7,$8)`,[id,operationId,kind,requestId,hash,encoded,now,now]);
      await addTaskEvidence(this.store,id,ids);
      await bumpProjectionRevision(this.store.db,IDEAS_STARTED_REVISION,ASSISTANT_REVISION);
      return metadata(await this.row(id));
    });
  }
  async get(id:string):Promise<TaskRecord>{return metadata(await this.row(id));}

  /** A not-yet-started input may gain a deterministic readiness projection.
   * Its identity is unchanged; current dependencies and private bytes are
   * replaced atomically. Running or completed inputs remain immutable. */
  async replaceWaitingInput(id:string,expectedRevision:number,input:unknown,rawDependencies:EvidenceDependencies,assertCurrent:AssertTaskCurrent):Promise<TaskRecord>{
    return await this.transaction(async()=>{
      const row=await this.current(id,expectedRevision);if(row.kind!=='assistant.change'||row.state!=='waiting')throw new StoreError('Task input cannot be refreshed',409);
      const payload=this.normalize(input),dependencies=validateTaskDependencies(rawDependencies),ids=await taskEvidenceIds(this.store,dependencies);
      await checkCurrent(assertCurrent,ids);await this.current(id,expectedRevision,true);
      const encoded=JSON.stringify(payload),hash=sha256(canonicalRecipeJson({operationId:row.operation_id,kind:row.kind,input:payload,evidenceDependencies:dependencies}));
      await this.store.db.run('UPDATE task_records SET input_json=$1,request_hash=$2,revision=revision+1,updated_at=$3 WHERE id=$4',[encoded,hash,this.now(),id]);
      await deleteTaskEvidence(this.store.db,[id]);await addTaskEvidence(this.store,id,ids);
      await bumpProjectionRevision(this.store.db,IDEAS_STARTED_REVISION,ASSISTANT_REVISION);
      return await this.get(id);
    });
  }

  /** Stable creation ordering: status changes do not move records across pages. */
  async page(args:{operationId?:string;state?:OperationState;limit?:number;cursor?:string}={}){
    const selected=z.object({operationId:identity.optional(),state:operationStateSchema.optional(),limit:z.number().int().min(1).max(100).default(30),cursor:z.string().max(1000).optional()}).strict().parse(args);
    const where:string[]=[],params=new PgParams();
    if(selected.operationId!==undefined){where.push('operation_id='+params.bind(selected.operationId));}
    if(selected.state!==undefined){where.push('state='+params.bind(selected.state));}
    if(selected.cursor){
      let cursor:{at:string;id:string};
      try{cursor=z.object({at:z.string().datetime({offset:true}),id:z.string().uuid()}).strict().parse(JSON.parse(Buffer.from(selected.cursor,'base64url').toString()));}
      catch{throw new StoreError('Invalid task record cursor');}
      where.push(`(created_at,id)<(${params.bind(cursor.at)},${params.bind(cursor.id)})`);
    }
    const rows=await this.store.db.all<Row>(`SELECT id,operation_id,kind,state,revision,created_at,updated_at FROM task_records ${where.length?'WHERE '+where.join(' AND '):''} ORDER BY created_at DESC,id DESC LIMIT ${params.bind(selected.limit+1)}`,params.values);
    const page=rows.slice(0,selected.limit),last=page.at(-1);
    return {items:page.map(metadata),nextCursor:rows.length>selected.limit&&last?Buffer.from(JSON.stringify({at:last.created_at,id:last.id})).toString('base64url'):null};
  }
  async byEvidence(id:string):Promise<TaskRecord[]>{
    return (await this.store.db.all("SELECT t.* FROM task_records t JOIN evidence_links e ON e.owner_type='task' AND e.owner_id=t.id AND e.target_type IN ('item','capture') AND e.role='evidence' WHERE e.target_id=$1 ORDER BY t.created_at DESC,t.id DESC",[id]) as Row[]).map(metadata);
  }
  /** Carry the original disclosure lineage into a later aggregate; a task ID
   * itself is never a new original or a permission grant. */
  async evidenceDependencies(id:string,expectedRevision:number,assertCurrent:AssertTaskCurrent):Promise<EvidenceDependencies>{
    return await this.transaction(async()=>{
      await this.current(id,expectedRevision);const ids=await this.dependencies(id);await checkCurrent(assertCurrent,ids);await this.current(id,expectedRevision);
      return {version:1 as const,complete:true,ids};
    });
  }
  async input<T>(id:string,expectedRevision:number,assertCurrent:AssertTaskCurrent):Promise<T>{
    return await this.transaction(async()=>{
      const row=await this.current(id,expectedRevision);await checkCurrent(assertCurrent,await this.dependencies(id));await this.current(id,expectedRevision);
      if(row.input_json===null)throw new StoreError('Task input is no longer available',409);
      return parseStoredJson<T>(row.input_json);
    });
  }
  async result<T>(id:string,expectedRevision:number,assertCurrent:AssertTaskCurrent):Promise<T|undefined>{
    return await this.transaction(async()=>{
      const row=await this.current(id,expectedRevision);await checkCurrent(assertCurrent,await this.dependencies(id));await this.current(id,expectedRevision);
      return row.result_json===null?undefined:parseStoredJson<T>(row.result_json);
    });
  }
  async setState(id:string,expectedRevision:number,state:OperationState):Promise<TaskRecord>{
    operationStateSchema.parse(state);
    return await this.transaction(async()=>{
      const row=await this.current(id,expectedRevision,true);
      if(terminal(row.state))throw new StoreError('Task record is already finished',409);
      if(state==='succeeded')throw new StoreError('Write a task result before marking success',409);
      if(state==='stale')await retireTaskRecordsByIds(this.store.db,[id]);
      else{
        await this.store.db.run('UPDATE task_records SET state=$1,revision=revision+1,updated_at=$2 WHERE id=$3',[state,this.now(),id]);
        if(state==='cancelled'&&row.state!=='cancelled')await onTaskRecordsRetired(this.store.db,[{id,kind:row.kind,operation_id:row.operation_id,state:'cancelled'}]);
      }
      await bumpProjectionRevision(this.store.db,IDEAS_STARTED_REVISION,ASSISTANT_REVISION);
      return await this.get(id);
    });
  }
  async saveResult(id:string,expectedRevision:number,result:unknown,dependencies:EvidenceDependencies,assertCurrent:AssertTaskCurrent):Promise<TaskRecord>{
    return await this.transaction(async()=>{
      const row=await this.current(id,expectedRevision);
      if(terminal(row.state))throw new StoreError('Task record is already finished',409);
      const ids=[...new Set([...await this.dependencies(id),...await taskEvidenceIds(this.store,dependencies)])].sort();
      await checkCurrent(assertCurrent,ids);await this.current(id,expectedRevision,true);
      const encoded=JSON.stringify(this.normalize(result));
      await this.store.db.run("UPDATE task_records SET result_json=$1,state='succeeded',revision=revision+1,updated_at=$2 WHERE id=$3",[encoded,this.now(),id]);
      await addTaskEvidence(this.store,id,ids);
      await bumpProjectionRevision(this.store.db,IDEAS_STARTED_REVISION,ASSISTANT_REVISION);
      return await this.get(id);
    });
  }
}
