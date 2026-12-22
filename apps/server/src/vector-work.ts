import {DatabaseSync} from 'node:sqlite';
import {captureOcrState} from '@mote/shared';
import {isBackgroundWorkerEnabled,isDiskSqlitePath} from './background-worker-protocol.js';
import {BackgroundWorkerRunner,type BackgroundWorkerStats} from './background-worker-runner.js';
import {yieldTurn} from './event-loop-yield.js';
import {decodeVector,vectorDigest} from './vector-codec.js';

export type VectorQuery={sql:string;values:(string|number)[]};
export type VectorTask={path:string;queries:VectorQuery[];vector:number[];limit:number};
export type VectorCandidate={id:string;score:number;embeddingHash:string};
export type VectorScan={candidates:VectorCandidate[];coverage:{candidateLimit:null;scanned:number;invalid:number;bounded:false;selection:string}};

const YIELD_ROWS=512;
const YIELD_MS=8;
const MAX_CONCURRENT_SCANS=2;
let active=0;
let lastWorkerThreadId:number|null=null;
let workerPool:BackgroundWorkerRunner|undefined;

function getWorkerPool():BackgroundWorkerRunner{
  if(!workerPool||workerPool.isClosed){
    workerPool=new BackgroundWorkerRunner({
      name:'mote-vector-worker',
      maxWorkers:MAX_CONCURRENT_SCANS,
      idleTimeoutMs:60_000,
      defaultTimeoutMs:30_000,
      terminateOnAbort:true,
    });
  }
  return workerPool;
}

export async function shutdownVectorWorkerPool():Promise<void>{
  const pool=workerPool;
  workerPool=undefined;
  if(pool)await pool.close();
}

export function getVectorWorkerDiagnostics():{
  readonly active:number;
  readonly lastThreadId:number|null;
  readonly enabled:boolean;
  readonly stats:BackgroundWorkerStats|null;
}{
  return {
    active,
    lastThreadId:lastWorkerThreadId,
    enabled:isBackgroundWorkerEnabled(),
    stats:workerPool?workerPool.stats():null,
  };
}

function yieldSlice(signal:AbortSignal):Promise<void>{
  return yieldTurn(undefined,{signal,budgetMs:YIELD_MS});
}

async function scanVectorsInline(task:VectorTask,signal:AbortSignal):Promise<VectorScan[]>{
  let db:DatabaseSync|undefined;
  try{
    db=new DatabaseSync(task.path,{readOnly:true});
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=10000; PRAGMA cache_size=-16000;');
    db.function('mote_ocr_status',(json)=>captureOcrState(JSON.parse(String(json))).status);
    const norm=Math.hypot(...task.vector),scans:VectorScan[]=[];
    db.exec('BEGIN');
    let sliceStart=performance.now();
    for(const query of task.queries){
      signal.throwIfAborted();
      const best:{id:string;score:number;embedding:unknown}[]=[];
      let scanned=0,invalid=0,rowsInSlice=0;
      const iterator=db.prepare(query.sql).iterate(...query.values);
      try{
        for(const row of iterator){
          if(++rowsInSlice>=YIELD_ROWS||((rowsInSlice&63)===0&&performance.now()-sliceStart>=YIELD_MS)){
            await yieldSlice(signal);
            rowsInSlice=0;
            sliceStart=performance.now();
          }
          scanned++;
          const vector=decodeVector(row.embedding);
          if(!vector||vector.length!==task.vector.length){invalid++;continue;}
          let product=0,squared=0,finite=true;
          for(let i=0;i<vector.length;i++){
            const value=vector[i]!;
            if(!Number.isFinite(value)){finite=false;break;}
            product+=value*task.vector[i]!;squared+=value*value;
          }
          if(!finite||!norm||!squared){invalid++;continue;}
          const score=product/(Math.sqrt(squared)*norm);
          if(!Number.isFinite(score)){invalid++;continue;}
          const item={id:String(row.id),score,embedding:row.embedding};
          const last=best.at(-1);
          if(best.length>=task.limit&&last&&(item.score<last.score||item.score===last.score&&item.id.localeCompare(last.id)>=0))continue;
          best.push(item);
          best.sort((a,b)=>b.score-a.score||a.id.localeCompare(b.id));
          if(best.length>task.limit)best.pop();
        }
      }finally{
        iterator.return?.();
      }
      scans.push({
        candidates:best.map(({id,score,embedding})=>({id,score,embeddingHash:vectorDigest(embedding)})),
        coverage:{candidateLimit:null,scanned,invalid,bounded:false,selection:'all_indexed_within_scope'},
      });
    }
    db.exec('COMMIT');
    return scans;
  }finally{
    if(db){
      try{if(db.isTransaction)db.exec('ROLLBACK');}catch{}
      try{db.close();}catch{}
    }
  }
}

/** No unbounded queue of expensive searches. Lexical results remain available.
 * Runs inside an isolated `worker_threads` pool over a separate read-only SQLite
 * WAL snapshot (`busy_timeout=10000`) when enabled on a disk SQLite path, and
 * smoothly falls back to cooperative in-process scanning when `MOTE_BG_WORKER=0`
 * or when scanning an in-memory database. */
export async function scanVectors(task:VectorTask,signal:AbortSignal):Promise<VectorScan[]>{
  signal.throwIfAborted();
  if(active>=MAX_CONCURRENT_SCANS)throw new Error('vector_capacity');
  active++;
  try{
    if(isBackgroundWorkerEnabled()&&isDiskSqlitePath(task.path)){
      const res=await getWorkerPool().run(
        {
          type:'vector.scan',
          dbPath:task.path,
          queries:task.queries,
          vector:task.vector,
          limit:task.limit,
        },
        {signal,terminateOnAbort:true},
      );
      lastWorkerThreadId=res.threadId;
      return res.scans;
    }
    lastWorkerThreadId=0;
    return await scanVectorsInline(task,signal);
  }catch(error){
    if(signal.aborted&&error===signal.reason)throw error;
    throw new Error('vector_scan_failed',{cause:error});
  }finally{
    active--;
  }
}
