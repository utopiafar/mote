import {asyncMap} from './async-collections.js';
import {PgParams} from './pg-evidence.js';
import {operationStepStateSchema,operationStateSchema,type OperationSummary,type OperationState,type OperationStateCounts,type OperationPage,type OperationDetail,type OperationChanges} from '@mote/shared';
import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {OPERATION_MEMBERSHIP_CTE_SQL,OPERATION_PROGRESS_SELECT_SQL,OPERATION_STATE_CASE_SQL,currentOperationChangeCursor,readOperationChanges,readOperationProgress} from './operation-projection.js';

const states=operationStepStateSchema.options;
const waitingReason=(idExpr:string)=>`CASE WHEN state IN ('blocked','waiting','failed') THEN (
  SELECT e.error FROM jobs e WHERE e.active AND e.state='blocked'
    AND e.error IN ('awaiting_confirmation','processor_response_unknown') AND
    (e.operation_id=${idExpr} OR e.ancestors_json @> jsonb_build_array(jsonb_build_object('op',${idExpr})))
    ORDER BY e.updated_at DESC,e.queue_seq DESC LIMIT 1) END AS waiting_reason`;
const summary=(row:Record<string,unknown>,title?:string):OperationSummary=>({id:String(row.id),kind:String(row.kind)||'processing',...(title?{title}:{}),state:row.state as OperationState,total:Number(row.total),notScheduled:Number(row.not_scheduled),optionalIssues:Number(row.total)-Number(row.not_scheduled)-states.reduce((sum,state)=>sum+Number(row[state]),0),counts:Object.fromEntries(states.map(state=>[state,Number(row[state])])) as OperationSummary['counts'],createdAt:Number(row.created_at),updatedAt:Number(row.updated_at),...(row.waiting_reason?{waitingReason:row.waiting_reason as OperationSummary['waitingReason']}:{})});

function groupClause(group?:'active'|'attention'|'completed'){
 if(group==='active')return "state IN ('running','waiting')";
 if(group==='attention')return "state IN ('blocked','failed')";
 if(group==='completed')return "state IN ('succeeded','cancelled','skipped','superseded')";
 return '';
}

/** Computes operation progress directly from the unified `jobs` table. */
export class Operations {
 constructor(private store:Store){}
 private async resolveTitle(id:string,kind:string):Promise<string|undefined>{
  const sep=id.indexOf(':'),rawId=sep>=0?id.slice(sep+1):id;
  if(!rawId)return undefined;
  let value:unknown;
  if(kind==='import'){
   value=(await this.store.db.get("SELECT value::jsonb->>'name' title FROM runtime_state WHERE key='import_job:'||$1",[rawId]) as {title?:unknown}|undefined)?.title;
  }else if(kind==='file'){
   value=(await this.store.db.get("SELECT COALESCE(NULLIF(metadata_json#>>'{manifest,item,title}',''),NULLIF(metadata_json#>>'{manifest,relativePath}','')) title FROM file_control_state WHERE id='fv:'||$1 AND kind='file_version'",[rawId]) as {title?:unknown}|undefined)?.title;
  }else if(kind==='material-index'){
   value=(await this.store.db.get("SELECT r.metadata_json#>>'{manifest,title}' title FROM material_state h JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision' WHERE h.id='mh:'||$1 AND h.kind='material_head'",[rawId]) as {title?:unknown}|undefined)?.title;
  }else if((kind==='recording-sync'||kind==='material-organizer')){
   const candidate=rawId.split(':')[0]??rawId;
   value=(await this.store.db.get("SELECT name title FROM sources WHERE id IN ($1,$2) ORDER BY (id=$1) DESC LIMIT 1",[rawId,candidate]) as {title?:unknown}|undefined)?.title;
  }else if(kind==='query'){
   value=(await this.store.db.get("SELECT CASE WHEN t.json->>'evidenceDeleted' IS DISTINCT FROM 'true' THEN t.json->>'question' END title FROM query_runs q JOIN conversation_turns t ON t.id=q.json->>'turnId' WHERE q.id=$1",[rawId]) as {title?:unknown}|undefined)?.title;
  }
  if(typeof value!=='string')return undefined;
  const trimmed=value.trim();
  return trimmed?trimmed.slice(0,120):undefined;
 }
 async page(args:{state?:OperationState;group?:'active'|'attention'|'completed';kind?:string;cursor?:number;limit?:number}={}):Promise<OperationPage>{
  return await this.store.db.transaction(async()=>{
    const params=new PgParams(),outerClauses:string[]=[];
    const kind=args.kind?"WHERE split_part(m.operation_id,':',1)="+params.bind(args.kind):'';
    const innerValues=params.values.slice();
    if(args.state)outerClauses.push('state='+params.bind(args.state));
    else if(args.group){const clause=groupClause(args.group);if(clause)outerClauses.push(clause);}
    if(args.cursor){outerClauses.push('position<'+params.bind(args.cursor));}
    const limit=Math.max(1,Math.min(args.limit??20,100));
    // A parent can share its first job with multiple children. Order by the
    // identity sequence plus operation ID so a numeric cursor includes ties.
    const baseCte=`WITH m AS (${OPERATION_MEMBERSHIP_CTE_SQL}), grouped AS (
      SELECT ${OPERATION_PROGRESS_SELECT_SQL}
      FROM m
      ${kind}
      GROUP BY m.operation_id
     ), projected AS (
      SELECT *,${OPERATION_STATE_CASE_SQL} AS state,split_part(id,':',1) AS kind,
        row_number() OVER (ORDER BY op_rowid,id) AS position FROM grouped
     )`;
    const countRow=await this.store.db.get(`${baseCte}
     SELECT
      COALESCE(SUM(CASE WHEN state='running' THEN 1 ELSE 0 END),0) AS running,
      COALESCE(SUM(CASE WHEN state='waiting' THEN 1 ELSE 0 END),0) AS waiting,
      COALESCE(SUM(CASE WHEN state IN ('blocked','failed') THEN 1 ELSE 0 END),0) AS attention,
      COALESCE(SUM(CASE WHEN state IN ('succeeded','cancelled','skipped','superseded') THEN 1 ELSE 0 END),0) AS completed
     FROM projected`,innerValues);
    const counts:OperationStateCounts={running:Number(countRow?.running??0),waiting:Number(countRow?.waiting??0),attention:Number(countRow?.attention??0),completed:Number(countRow?.completed??0)};
    const rows=await this.store.db.all(`${baseCte}
     SELECT *,${waitingReason('projected.id')} FROM projected${outerClauses.length?' WHERE '+outerClauses.join(' AND '):''} ORDER BY position DESC LIMIT ${params.bind(limit+1)}`,params.values);
    return {items:await asyncMap(rows.slice(0,limit),async row=>summary(row,await this.resolveTitle(String(row.id),String(row.kind)||'processing'))),nextCursor:rows.length>limit?Number(rows[limit-1].position):null,changeCursor:await currentOperationChangeCursor(this.store),counts};
  },{isolation:'repeatable read'});
 }
 async summaryFromRow(row:Record<string,unknown>):Promise<OperationSummary>{
  const id=String(row.id),kind=String(row.kind)||'processing',state=String(row.state);
  const waitingRow=state==='blocked'||state==='waiting'||state==='failed'
   ?await this.store.db.get(`SELECT ${waitingReason('target.id')} FROM (SELECT $1::text AS id, $2::text AS state) target`,[id,state])
   :undefined;
  return summary({...row,waiting_reason:waitingRow?.waiting_reason??null},await this.resolveTitle(id,kind));
 }
 async detail(id:string,cursor=0,limit=50):Promise<OperationDetail>{
  return await this.store.db.transaction(async()=>{
    const base=await readOperationProgress(this.store,id);if(!base)throw new StoreError('Operation not found',404);
    const waitingRow=await this.store.db.get(`SELECT ${waitingReason('target.id')} FROM (SELECT $1::text AS id, $2::text AS state) target`,[id,base.state]);
    const row={...base,waiting_reason:waitingRow?.waiting_reason??null};
    const rows=await this.store.db.all(`SELECT queue_seq,id,kind,CASE WHEN kind LIKE 'memory.phase.%' THEN input->>'phase' END AS phase,
      state,attempts,available_at,error,updated_at,active,optional,depends_on FROM jobs WHERE queue_seq>$2
      AND (operation_id=$1 OR ancestors_json @> jsonb_build_array(jsonb_build_object('op',$1::text)))
      ORDER BY queue_seq LIMIT $3`,[id,cursor,limit+1]);
    const page=rows.slice(0,limit);
    return {
     operation:summary(row,await this.resolveTitle(id,String(row.kind)||'processing')),
     steps:page.map(step=>{
      const deps=(step.depends_on as string[]).sort().slice(0,100);
      return {id:String(step.id),kind:String(step.kind).startsWith('memory.phase.')&&step.phase==='extract'?'memory.extract':String(step.kind).startsWith('memory.phase.')&&step.phase==='review'?'memory.review':String(step.kind).startsWith('file-step.')?'file-step':String(step.kind).startsWith('query.run.')?'query.run':String(step.kind).startsWith('insight.run.')?'insight.run':String(step.kind).startsWith('lifecycle-window.')?'lifecycle-window':String(step.kind).startsWith('embedding.query.')?'embedding.query':String(step.kind),state:step.state as OperationState,attempts:Number(step.attempts),current:Boolean(step.active),...(step.optional?{optional:true}:{}),notScheduled:Boolean(step.optional)&&step.state==='blocked'&&['archive_only','summary_disabled','appledouble_metadata'].includes(String(step.error)),availableAt:Number(step.available_at),updatedAt:Number(step.updated_at),...(step.error?{reason:/^[a-z][a-z0-9_]{0,80}$/.test(String(step.error))?String(step.error):'processing_failed'}:{}),dependencies:deps};
     }),
     nextCursor:rows.length>limit?Number(rows[limit-1].queue_seq):null,
    };
  },{isolation:'repeatable read'});
 }
 async changes(since:number):Promise<OperationChanges>{
  return await readOperationChanges(this.store,since);
 }
}
export function registerOperations(app:FastifyInstance,operations:Operations,isCollector:(request:FastifyRequest)=>boolean){
 const owner=(req:FastifyRequest)=>{if(isCollector(req))throw new StoreError('Owner access required',403);};
 app.get('/api/operations',async req=>{owner(req);return await operations.page(z.object({state:operationStateSchema.optional(),group:z.enum(['active','attention','completed']).optional(),kind:z.enum(['image','capture','file','workflow','memory','import','query','insight','embedding','material-index','recording-sync','material-organizer']).optional(),cursor:z.coerce.number().int().max(Number.MAX_SAFE_INTEGER).positive().optional(),limit:z.coerce.number().int().min(1).max(100).optional()}).strict().parse(req.query));});
 app.get('/api/operations/changes',async req=>{owner(req);return await operations.changes(z.object({since:z.coerce.number().int().max(Number.MAX_SAFE_INTEGER).nonnegative().default(0)}).strict().parse(req.query).since);});
 app.get('/api/operations/:id',async req=>{owner(req);const {cursor,limit}=z.object({cursor:z.coerce.number().int().max(Number.MAX_SAFE_INTEGER).nonnegative().default(0),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().parse(req.query);return await operations.detail(z.object({id:z.string().min(1).max(256)}).parse(req.params).id,cursor,limit);});
}
