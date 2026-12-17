import {operationStepStateSchema,operationStateSchema,type OperationSummary,type OperationState,type OperationStateCounts,type OperationPage,type OperationDetail,type OperationChanges} from '@mote/shared';
import {z} from 'zod';
import type {FastifyInstance,FastifyRequest} from 'fastify';
import {StoreError,type EvidenceStore as Store} from './evidence-store.js';
import {OPERATION_MEMBERSHIP_CTE_SQL,OPERATION_PROGRESS_SELECT_SQL,OPERATION_STATE_CASE_SQL,currentOperationChangeCursor,readOperationChanges,readOperationProgress} from './operation-projection.js';

const states=operationStepStateSchema.options;
const waitingReason=(idExpr:string)=>`CASE WHEN state IN ('blocked','waiting','failed') THEN (SELECT CASE e.error WHEN 'processor_still_running' THEN 'processor_response_unknown' ELSE e.error END FROM (
  SELECT e.error,e.updated_at FROM jobs e WHERE e.operation_id=${idExpr} AND e.active=1 AND e.state='blocked' AND e.error IN ('awaiting_confirmation','processor_response_unknown')
  UNION ALL
  SELECT e.error,e.updated_at FROM jobs e WHERE e.ancestors_json!='[]' AND instr(e.ancestors_json,${idExpr})>0 AND e.active=1 AND e.state='blocked' AND e.error IN ('awaiting_confirmation','processor_response_unknown') AND EXISTS(SELECT 1 FROM json_each(e.ancestors_json) a WHERE json_extract(a.value,'$.op')=${idExpr})
) e ORDER BY e.updated_at DESC LIMIT 1) END AS waiting_reason`;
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
 private hasTable(name:string){return Boolean(this.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));}
 private resolveTitle(id:string,kind:string):string|undefined{
  const sep=id.indexOf(':'),rawId=sep>=0?id.slice(sep+1):id;
  if(!rawId)return undefined;
  let value:unknown;
  if(kind==='import'&&this.hasTable('runtime_state')){
   value=(this.store.db.prepare("SELECT json_extract(value,'$.name') title FROM runtime_state WHERE key='import_job:'||?").get(rawId) as {title?:unknown}|undefined)?.title;
  }else if(kind==='file'&&this.hasTable('file_control_state')){
   value=(this.store.db.prepare("SELECT COALESCE(NULLIF(json_extract(metadata_json,'$.manifest.item.title'),''),NULLIF(json_extract(metadata_json,'$.manifest.relativePath'),'')) title FROM file_control_state WHERE id='fv:'||? AND kind='file_version'").get(rawId) as {title?:unknown}|undefined)?.title;
  }else if(kind==='material-index'&&this.hasTable('material_state')){
   value=(this.store.db.prepare("SELECT json_extract(r.metadata_json,'$.manifest.title') title FROM material_state h JOIN material_state r ON r.id='mr:'||h.item_id||'@'||h.revision AND r.kind='material_revision' WHERE h.id='mh:'||? AND h.kind='material_head'").get(rawId) as {title?:unknown}|undefined)?.title;
  }else if((kind==='recording-sync'||kind==='material-organizer')&&this.hasTable('sources')){
   const candidate=rawId.split(':')[0]??rawId;
   value=(this.store.db.prepare("SELECT json_extract(config_json,'$.name') title FROM sources WHERE id IN (?,?) AND json_extract(config_json,'$.id') IS NOT NULL LIMIT 1").get(rawId,candidate) as {title?:unknown}|undefined)?.title;
  }else if(kind==='query'&&this.hasTable('query_runs')&&this.hasTable('conversation_turns')){
   value=(this.store.db.prepare("SELECT CASE WHEN COALESCE(json_extract(t.json,'$.evidenceDeleted'),0)=0 THEN json_extract(t.json,'$.question') END title FROM query_runs q JOIN conversation_turns t ON t.id=json_extract(q.json,'$.turnId') WHERE q.id=?").get(rawId) as {title?:unknown}|undefined)?.title;
  }
  if(typeof value!=='string')return undefined;
  const trimmed=value.trim();
  return trimmed?trimmed.slice(0,120):undefined;
 }
 page(args:{state?:OperationState;group?:'active'|'attention'|'completed';kind?:string;cursor?:number;limit?:number}={}):OperationPage{
  const innerClauses:string[]=[],outerClauses:string[]=[],innerValues:(string|number)[]=[],outerValues:(string|number)[]=[];
  if(args.kind){innerClauses.push('m.operation_id>=? AND m.operation_id<?');innerValues.push(args.kind+':',args.kind+';');}
  if(args.state){outerClauses.push('state=?');outerValues.push(args.state);}
  else if(args.group){const clause=groupClause(args.group);if(clause)outerClauses.push(clause);}
  if(args.cursor){outerClauses.push('op_rowid<?');outerValues.push(args.cursor);}
  const limit=Math.max(1,Math.min(args.limit??20,100));
  const baseCte=`WITH m AS (${OPERATION_MEMBERSHIP_CTE_SQL}), grouped AS (
    SELECT ${OPERATION_PROGRESS_SELECT_SQL}
    FROM m
    ${innerClauses.length?'WHERE '+innerClauses.join(' AND '):''}
    GROUP BY m.operation_id
   ), projected AS (
    SELECT *,${OPERATION_STATE_CASE_SQL} AS state,substr(id,1,instr(id,':')-1) AS kind FROM grouped
   )`;
  const countRow=this.store.db.prepare(`${baseCte}
   SELECT
    COALESCE(SUM(CASE WHEN state='running' THEN 1 ELSE 0 END),0) AS running,
    COALESCE(SUM(CASE WHEN state='waiting' THEN 1 ELSE 0 END),0) AS waiting,
    COALESCE(SUM(CASE WHEN state IN ('blocked','failed') THEN 1 ELSE 0 END),0) AS attention,
    COALESCE(SUM(CASE WHEN state IN ('succeeded','cancelled','skipped','superseded') THEN 1 ELSE 0 END),0) AS completed
   FROM projected`).get(...innerValues) as Record<string,unknown>|undefined;
  const counts:OperationStateCounts={running:Number(countRow?.running??0),waiting:Number(countRow?.waiting??0),attention:Number(countRow?.attention??0),completed:Number(countRow?.completed??0)};
  const rows=this.store.db.prepare(`${baseCte}
   SELECT *,${waitingReason('projected.id')} FROM projected${outerClauses.length?' WHERE '+outerClauses.join(' AND '):''} ORDER BY op_rowid DESC LIMIT ?`).all(...innerValues,...outerValues,limit+1);
  return {items:rows.slice(0,limit).map(row=>summary(row,this.resolveTitle(String(row.id),String(row.kind)||'processing'))),nextCursor:rows.length>limit?Number(rows[limit-1].op_rowid):null,changeCursor:currentOperationChangeCursor(this.store),counts};
 }
 summaryFromRow(row:Record<string,unknown>):OperationSummary{
  const id=String(row.id),kind=String(row.kind)||'processing',state=String(row.state);
  const waitingRow=state==='blocked'||state==='waiting'||state==='failed'
   ?this.store.db.prepare(`SELECT ${waitingReason('target.id')} FROM (SELECT ? AS id, ? AS state) target`).get(id,state)
   :undefined;
  return summary({...row,waiting_reason:waitingRow?.waiting_reason??null},this.resolveTitle(id,kind));
 }
 detail(id:string,cursor=0,limit=50):OperationDetail{
  const base=readOperationProgress(this.store,id);if(!base)throw new StoreError('Operation not found',404);
  const waitingRow=this.store.db.prepare(`SELECT ${waitingReason('target.id')} FROM (SELECT ? AS id, ? AS state) target`).get(id,base.state);
  const row={...base,waiting_reason:waitingRow?.waiting_reason??null};
  const rows=this.store.db.prepare(`SELECT rowid,id,kind,CASE WHEN kind LIKE 'memory.phase.%' THEN json_extract(input,'$.phase') END AS phase,state,attempts,available_at,error,updated_at,active,optional,depends_on FROM (
    SELECT rowid,id,kind,input,state,attempts,available_at,error,updated_at,active,optional,depends_on FROM jobs WHERE operation_id=? AND rowid>?
    UNION ALL
    SELECT rowid,id,kind,input,state,attempts,available_at,error,updated_at,active,optional,depends_on FROM jobs WHERE rowid IN (SELECT rowid FROM jobs WHERE ancestors_json!='[]' AND instr(ancestors_json,?)>0) AND rowid>? AND operation_id!=? AND EXISTS(SELECT 1 FROM json_each(ancestors_json) a WHERE json_extract(a.value,'$.op')=?)
  ) ORDER BY rowid LIMIT ?`).all(id,cursor,id,cursor,id,id,limit+1);
  const page=rows.slice(0,limit);
  return {
   operation:summary(row,this.resolveTitle(id,String(row.kind)||'processing')),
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
 app.get('/api/operations',async req=>{owner(req);return operations.page(z.object({state:operationStateSchema.optional(),group:z.enum(['active','attention','completed']).optional(),kind:z.enum(['image','capture','file','workflow','memory','import','query','insight','embedding','material-index','recording-sync','material-organizer']).optional(),cursor:z.coerce.number().int().max(Number.MAX_SAFE_INTEGER).positive().optional(),limit:z.coerce.number().int().min(1).max(100).optional()}).strict().parse(req.query));});
 app.get('/api/operations/changes',async req=>{owner(req);return operations.changes(z.object({since:z.coerce.number().int().max(Number.MAX_SAFE_INTEGER).nonnegative().default(0)}).strict().parse(req.query).since);});
 app.get('/api/operations/:id',async req=>{owner(req);const {cursor,limit}=z.object({cursor:z.coerce.number().int().max(Number.MAX_SAFE_INTEGER).nonnegative().default(0),limit:z.coerce.number().int().min(1).max(100).default(50)}).strict().parse(req.query);return operations.detail(z.object({id:z.string().min(1).max(256)}).parse(req.params).id,cursor,limit);});
}
