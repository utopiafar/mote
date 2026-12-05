import {DatabaseSync} from 'node:sqlite';
import {createHash} from 'node:crypto';
import {captureOcrState} from '@mote/shared';

export type VectorQuery={sql:string;values:(string|number)[]};
export type VectorTask={path:string;queries:VectorQuery[];vector:number[];limit:number};
export type VectorScan={candidates:{id:string;embeddingHash:string}[];coverage:{candidateLimit:null;scanned:number;invalid:number;bounded:false;selection:string}};

const YIELD_ROWS=512;
const YIELD_MS=8;
let active=0;

function yieldSlice(signal:AbortSignal):Promise<void>{
  return new Promise((resolve,reject)=>{
    if(signal.aborted){reject(signal.reason);return;}
    let settled=false;
    const onAbort=()=>{
      if(settled)return;
      settled=true;
      clearImmediate(handle);
      reject(signal.reason);
    };
    const handle=setImmediate(()=>{
      if(settled)return;
      settled=true;
      signal.removeEventListener('abort',onAbort);
      if(signal.aborted)reject(signal.reason);
      else resolve();
    });
    signal.addEventListener('abort',onAbort,{once:true});
  });
}

/** No unbounded queue of expensive searches. Lexical results remain available.
 * Scans run in-process over a separate read-only SQLite snapshot and yield
 * cooperatively between row slices so API requests and AbortSignal stay responsive. */
export async function scanVectors(task:VectorTask,signal:AbortSignal):Promise<VectorScan[]>{
  signal.throwIfAborted();
  if(active>=2)throw new Error('vector_capacity');
  active++;
  let db:DatabaseSync|undefined;
  try{
    db=new DatabaseSync(task.path,{readOnly:true});
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=250;');
    db.function('mote_ocr_status',(json)=>captureOcrState(JSON.parse(String(json))).status);
    const norm=Math.hypot(...task.vector),scans:VectorScan[]=[];
    db.exec('BEGIN');
    let sliceStart=performance.now();
    for(const query of task.queries){
      signal.throwIfAborted();
      const best:{id:string;score:number;embedding:string}[]=[];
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
          let vector:unknown;
          try{vector=JSON.parse(String(row.embedding));}catch{invalid++;continue;}
          if(!Array.isArray(vector)||vector.length!==task.vector.length||!vector.every(Number.isFinite)){invalid++;continue;}
          let product=0,squared=0;
          for(let i=0;i<vector.length;i++){product+=vector[i]*task.vector[i];squared+=vector[i]*vector[i];}
          if(!norm||!squared){invalid++;continue;}
          const score=product/(Math.sqrt(squared)*norm);
          if(!Number.isFinite(score)){invalid++;continue;}
          const item={id:String(row.id),score,embedding:String(row.embedding)};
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
        candidates:best.map(({id,embedding})=>({id,embeddingHash:createHash('sha256').update(embedding).digest('hex')})),
        coverage:{candidateLimit:null,scanned,invalid,bounded:false,selection:'all_indexed_within_scope'},
      });
    }
    db.exec('COMMIT');
    return scans;
  }catch(error){
    if(signal.aborted&&error===signal.reason)throw error;
    throw new Error('vector_scan_failed',{cause:error});
  }finally{
    if(db){
      try{if(db.isTransaction)db.exec('ROLLBACK');}catch{}
      try{db.close();}catch{}
    }
    active--;
  }
}
