import {operationStepStateSchema,operationStateSchema,type OperationSummary,type OperationState,type OperationPage,type OperationDetail,type OperationChanges} from '@mote/shared';
import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {OPERATION_MEMBERSHIP_CTE_SQL,OPERATION_PROGRESS_SELECT_SQL,OPERATION_STATE_CASE_SQL,currentOperationChangeCursor,readOperationChanges,readOperationProgress} from './operation-projection.js';

const states=operationStepStateSchema.options;
const waitingReason=(idExpr:string)=>`CASE WHEN state IN ('blocked','waiting','failed') THEN (SELECT CASE e.error WHEN 'processor_still_running' THEN 'processor_response_unknown' ELSE e.error END FROM jobs e WHERE (e.operation_id=${idExpr} OR (e.ancestors_json!='[]' AND EXISTS(SELECT 1 FROM json_each(e.ancestors_json) a WHERE json_extract(a.value,'$.op')=${idExpr}))) AND e.active=1 AND e.state='blocked' AND e.error IN ('awaiting_confirmation','processor_response_unknown') ORDER BY e.updated_at DESC LIMIT 1) END AS waiting_reason`;
const summary=(row:Record<string,unknown>):OperationSummary=>({id:String(row.id),kind:String(row.kind)||'processing',state:row.state as OperationState,total:Number(row.total),notScheduled:Number(row.not_scheduled),optionalIssues:Number(row.total)-Number(row.not_scheduled)-states.reduce((sum,state)=>sum+Number(row[state]),0),counts:Object.fromEntries(states.map(state=>[state,Number(row[state])])) as OperationSummary['counts'],createdAt:Number(row.created_at),updatedAt:Number(row.updated_at),...(row.waiting_reason?{waitingReason:row.waiting_reason as OperationSummary['waitingReason']}:{})});

/** Computes operation progress directly from the unified `jobs` table. */
export class Operations {
 constructor(private store:Store){}
 page(args:{state?:OperationState;kind?:string;cursor?:number;limit?:number}={}):OperationPage{
  const innerClauses:string[]=[],outerClauses:string[]=[],values:(string|number)[]=[];
  if(args.kind){innerClauses.push('m.operation_id>=? AND m.operation_id<?');values.push(args.kind+':',args.kind+';');}
  if(args.state){outerClauses.push('state=?');values.push(args.state);}
  if(args.cursor){outerClauses.push('op_rowid<?');values.push(args.cursor);}
  const limit=Math.max(1,Math.min(args.limit??20,100));
  const rows=this.store.db.prepare(`WITH m AS (${OPERATION_MEMBERSHIP_CTE_SQL}), grouped AS (
    SELECT ${OPERATION_PROGRESS_SELECT_SQL}
    FROM m
    ${innerClauses.length?'WHERE '+innerClauses.join(' AND '):''}
    GROUP BY m.operation_id
   ), projected AS (
    SELECT *,${OPERATION_STATE_CASE_SQL} AS state,substr(id,1,instr(id,':')-1) AS kind FROM grouped
   )
   SELECT *,${waitingReason('projected.id')} FROM projected${outerClauses.length?' WHERE '+outerClauses.join(' AND '):''} ORDER BY op_rowid DESC LIMIT ?`).all(...values,limit+1);
  return {items:rows.slice(0,limit).map(summary),nextCursor:rows.length>limit?Number(rows[limit-1].op_rowid):null,changeCursor:currentOperationChangeCursor(this.store)};
 }
 detail(id:string,cursor=0,limit=50):OperationDetail{
  const base=readOperationProgress(this.store,id);if(!base)throw new StoreError('Operation not found',404);
  const waitingRow=this.store.db.prepare(`SELECT ${waitingReason('target.id')} FROM (SELECT ? AS id, ? AS state) target`).get(id,base.state);
  const row={...base,waiting_reason:waitingRow?.waiting_reason??null};
  const rows=this.store.db.prepare("SELECT rowid,id,kind,CASE WHEN kind LIKE 'memory.phase.%' THEN json_extract(input,'$.phase') END AS phase,state,attempts,available_at,error,updated_at,active,optional,depends_on FROM jobs WHERE (operation_id=? OR (ancestors_json!='[]' AND EXISTS(SELECT 1 FROM json_each(ancestors_json) a WHERE json_extract(a.value,'$.op')=?))) AND rowid>? ORDER BY rowid LIMIT ?").all(id,id,cursor,limit+1);
  const page=rows.slice(0,limit);
  return {
   operation:summary(row),
   steps:page.map(step=>{
    const deps=(JSON.parse(String(step.depends_on||'[]')) as string[]).sort().slice(0,100);
    return {id:String(step.id),kind:String(step.kind).startsWith('memory.phase.')&&step.phase==='extract'?'memory.extract':String(step.kind).startsWith('memory.phase.')&&step.phase==='review'?'memory.review':String(step.kind).startsWith('file-step.')?'file-step':String(step.kind).startsWith('query.run.')?'query.run':String(step.kind).startsWith('insight.run.')?'insight.run':String(step.kind).startsWith('lifecycle-window.')?'lifecycle-window':String(step.kind).startsWith('embedding.query.')?'embedding.query':String(step.kind),state:step.state as OperationState,attempts:Number(step.attempts),current:Boolean(step.active),...(step.optional?{optional:true}:{}),notScheduled:Boolean(step.optional)&&step.state==='blocked'&&['archive_only','summary_disabled','appledouble_metadata'].includes(String(step.error)),availableAt:Number(step.available_at),updatedAt:Number(step.updated_at),...(step.error?{reason:/^[a-z][a-z0-9_]{0,80}$/.test(String(step.error))?String(step.error):'processing_failed'}:{}),dependencies:deps};
   }),
   nextCursor:rows.length>limit?Number(rows[limit-1].rowid):null,
  };
 }
 changes(since:number):OperationChanges{
  return readOperationChanges(this.store,since);
 }
}
export function registerOperations(app:FastifyInstance,operations:Operations,isCollector:(request:FastifyRequest)=>boolean){
 const owner=(req:FastifyRequest)=>{if(isCollector(req))throw new StoreError('Owner access required',403);};
 app.get('/api/operations',async req=>{owner(req);return operations.page(z.object({state:operationStateSchema.optional(),kind:z.enum(['image','capture','file','workflow','memory','import','query','insight','embedding','material-index','recording-sync','material-organizer']).optional(),cursor:z.coerce.number().int().max(Number.MAX_SAFE_INTEGER).positive().optional(),limit:z.coerce.number().int().min(1).max(100).optional()}).strict().parse(req.query));});
 app.get('/api/operations/changes',async req=>{owner(req);return operations.changes(z.object({since:z.coerce.number().int().max(Number.MAX_SAFE_INTEGER).nonnegative().default(0)}).strict().parse(req.query).since);});
 app.get('/api/operations/:id',async req=>{owner(req);const {cursor,limit}=z.object({cursor:z.coerce.number().int().max(Number.MAX_SAFE_INTEGER).nonnegative().default(0),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().parse(req.query);return operations.detail(z.object({id:z.string().min(1).max(256)}).parse(req.params).id,cursor,limit);});
}
