import {EXECUTION_POLICIES} from './execution-policy.js';
import {ProviderFailure,providerHttpFailure,type TokenUsage} from '@mote/shared';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
import {withExecutionCancellation} from './execution-cancellation.js';
import {notificationEmbeddingText,sha256} from './evidence-store.js';
import type {FileStore} from './files.js';
import type {ModelDomain} from './model-settings.js';
import type { EvidenceStore as Store, Range } from './evidence-store.js';
import type { ServerDiagnostics } from './diagnostics.js';
import { randomUUID } from 'node:crypto';
import {join} from 'node:path';
import {scanVectors,type VectorQuery,type VectorScan} from './vector-work.js';

const EMBEDDING_INPUT_CODE_UNITS=20000;

class EmbeddingError extends ProviderFailure {
  constructor(readonly code:'embedding_http'|'embedding_invalid'|'embedding_transport',readonly httpStatus?:number,retryAfter?:string|null) {
    super(code==='embedding_http'?providerHttpFailure(httpStatus!,retryAfter):{category:code==='embedding_invalid'?'permanent':'transient',code},code==='embedding_http'?`Embedding provider returned HTTP ${httpStatus}`:code==='embedding_invalid'?'Embedding provider returned an invalid vector':'Embedding transport failed',code==='embedding_http'?{source:'http',httpStatus}:{source:code==='embedding_transport'?'transport':'runtime',code:'unknown'});
  }
}

export class Indexer {
  private current?:Promise<void>;
  private closing=false;
  private abort=new AbortController();
  private readonly fileEmbeddingConfiguration=()=>({configured:this.configured,model:this.embedding.model});
  readonly engine:ExecutionEngine;private owned:boolean;private unregister:(()=>Promise<void>)[]=[];private closePromise?:Promise<void>;private requests=new Set<Promise<unknown>>();
  constructor(private store:Store,private embedding:Readonly<ModelDomain['embedding']>,private diagnostics?:ServerDiagnostics,private files?:FileStore,private admission?:(input:{bytes:number;operationId?:string})=>{finish:(usage?:TokenUsage,failed?:boolean)=>void},private options:{executor?:ExecutionEngine;operationId?:()=>string|undefined;authorize?:<T>(evidenceId:string,signal:AbortSignal,task:(signal:AbortSignal)=>Promise<T>)=>Promise<T>;assertModel?:()=>void}={}) {
    this.engine=options.executor??new ExecutionEngine(store);this.owned=!options.executor;
    if(files)files.embeddingConfiguration=this.fileEmbeddingConfiguration;
    for(const kind of ['capture','file'] as const)this.unregister.push(this.engine.register({kind:'embedding.'+kind,pool:'embedding',concurrency:()=>2,policy:EXECUTION_POLICIES.modelCall,timeoutMs:300000,
      validate:step=>this.valid(step),admit:()=>this.closing?new ExecutionFailure('blocked','indexer_closed'):!this.configured?new ExecutionFailure('blocked','embedding_not_configured'):undefined,
      execute:async(step,signal)=>{const combined=AbortSignal.any([signal,this.abort.signal]),task=(authorizedSignal:AbortSignal)=>withExecutionCancellation(authorizedSignal,async()=>{const text=this.inputText(step);return this.performEmbedding(text,45000,authorizedSignal,step.operationId);});return this.options.authorize?this.options.authorize(String(step.input.evidenceId),combined,task):task(combined);},
      commit:(step,result)=>{const id=String(step.input.evidenceId);if(kind==='capture')this.store.indexed(id,result as number[],this.embedding.model);else this.files!.indexed(id,result as number[],this.embedding.model);},
      project:step=>this.project(step),classify:error=>this.closing?new ExecutionFailure('waiting','interrupted'):new ExecutionFailure('permanent','embedding_invalid'),
    }));
  }
  private modelFingerprint(){return sha256(JSON.stringify([this.embedding.model,this.embedding.baseUrl,this.embedding.apiKey]));}
  private fileInput(id:string){if(!this.files?.isCurrentEvidence(id))return;const row=this.store.db.prepare("SELECT c.id,c.item_id AS capture_id,c.text,COALESCE(json_extract(c.metadata_json,'$.metadata'),'{}') AS metadata,c.start_offset AS start_ms,c.end_offset AS end_ms,v.revision FROM item_chunks c JOIN file_control_state v ON v.id='fv:'||c.item_id AND v.kind='file_version' JOIN pipeline_work_queue j ON j.id='fj:'||c.item_id AND j.kind='file_job' WHERE c.id=? AND json_extract(c.metadata_json,'$.artifact_id') IS NOT NULL").get(id);if(!row)return;return {id,captureId:String(row.capture_id),text:String(row.text),fingerprint:sha256(JSON.stringify([row.capture_id,row.text,row.metadata,row.start_ms,row.end_ms,row.revision]))};}
  private valid(step:ExecutionStep){if(step.input.modelFingerprint!==this.modelFingerprint())return false;const id=String(step.input.evidenceId);return step.kind==='embedding.file'?this.fileInput(id)?.fingerprint===step.input.fingerprint:this.store.archive.fingerprint(id)===step.input.fingerprint;}
  private inputText(step:ExecutionStep){const id=String(step.input.evidenceId);if(step.kind==='embedding.file')return this.fileInput(id)!.text;const item=this.store.evidence([id])[0];if(item.source==='notification')return [item.appName,notificationEmbeddingText(item)].filter(Boolean).join('\n');return [item.appName,item.windowTitle,item.ocrText,...(item.mood===undefined?[]:[`User-provided mood: ${item.mood}`])].join('\n');}
  private project(step:ExecutionStep){
    if(!this.valid(step))return;
    const id=String(step.input.evidenceId),retry=step.state==='waiting',failed=['failed','blocked','cancelled'].includes(step.state)||retry&&!!step.error&&step.error!=='interrupted';
    if(step.kind==='embedding.capture'){
      if(failed)this.store.db.prepare("UPDATE items SET index_status='failed',index_error=?,attempts=? WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL").run(step.error??'embedding_failed',step.attempts,id);
      else if(retry)this.store.db.prepare("UPDATE items SET index_status='pending',index_error=NULL WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL").run(id);
    }else if(failed)this.store.db.prepare("UPDATE item_chunks SET metadata_json=json_set(metadata_json,'$.index_error',?) WHERE id=? AND json_extract(metadata_json,'$.artifact_id') IS NOT NULL").run(step.error??'embedding_failed',id);
  }
  private enqueue(kind:'capture'|'file',id:string,captureId:string,fingerprint:string){
    const input={evidenceId:id,fingerprint,modelFingerprint:this.modelFingerprint()},stepId='embedding:'+sha256(JSON.stringify([kind,input]));
    this.engine.enqueue((kind==='file'?'file:':'capture:')+captureId,'embedding.'+kind,input,{id:stepId,generation:{slot:'embedding:'+id,version:stepId}});
    return stepId;
  }

  retry(){const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');try{const result=this.store.retryIndex();for(const row of db.prepare("SELECT id FROM jobs WHERE kind IN ('embedding.capture','embedding.file') AND state!='running'").all())this.engine.retry(String(row.id),true);if(own)db.exec('COMMIT');return result;}catch(error){if(own)db.exec('ROLLBACK');throw error;}}
  get configured() {return Boolean(this.embedding.model&&this.embedding.baseUrl);}
  private queryCache=new Map<string,{at:number;vector:number[]}>();
  embed(text:string,timeoutMs=45000,signal?:AbortSignal,operationId?:string):Promise<number[]> {
    if(this.closing)return Promise.reject(new Error('Indexer is closed'));
    const task=this.embedRequest(text,timeoutMs,signal,operationId);this.requests.add(task);
    void task.finally(()=>this.requests.delete(task)).catch(()=>{});return task;
  }
  private async embedRequest(text:string,timeoutMs:number,signal?:AbortSignal,operationId?:string):Promise<number[]> {
    const id='embedding-query:'+randomUUID(),selectedParent=operationId??this.options.operationId?.(),parent=selectedParent??'embedding:'+randomUUID(),external=AbortSignal.any([this.abort.signal,...(signal?[signal]:[])]);let value:number[]|undefined,deadline:AbortSignal|undefined;
    try{return await this.engine.runStep({id,operationId:parent,kind:'embedding.query',pool:'embedding.query',optional:!!selectedParent,input:{requestHash:sha256(text),modelFingerprint:this.modelFingerprint()},signal:external,policy:EXECUTION_POLICIES.modelCall,maxAttempts:1,timeoutMs,
      validate:()=>!this.closing&&!external.aborted,
      execute:async requestSignal=>{const callDeadline=AbortSignal.timeout(timeoutMs);deadline=callDeadline;try{return await withExecutionCancellation(AbortSignal.any([requestSignal,callDeadline]),()=>this.performEmbedding(text,timeoutMs,AbortSignal.any([requestSignal,callDeadline]),parent));}catch(error){if(callDeadline.aborted&&!external.aborted)throw new ProviderFailure({category:'permanent',code:'embedding_timeout'});throw error;}},commit:result=>{value=result as number[];},read:()=>value,project:()=>{},classify:error=>new ExecutionFailure('permanent',error instanceof DOMException&&error.name==='TimeoutError'?'embedding_timeout':'embedding_invalid'),
    });}catch(error){
      const step=this.engine.get(id);
      // Query vectors are single attempts: retain the observed cause, never leave
      // an in-memory question queued for replay after lexical fallback.
      if(step&&['waiting','running'].includes(step.state)){
        if(external.aborted)this.engine.cancel(id);
        else this.engine.fail(id,error instanceof ProviderFailure?error.details.code:error instanceof ExecutionFailure&&error.code!=='step_pending'?error.code:deadline?.aborted?'embedding_timeout':'embedding_capacity');
      }
      throw error;
    }
  }
  private async performEmbedding(text:string,timeoutMs:number,signal:AbortSignal,operationId:string):Promise<number[]>{
    const task=async()=>{
    this.options.assertModel?.();
    const receipt=this.admission?.({bytes:Buffer.byteLength(text.slice(0,EMBEDDING_INPUT_CODE_UNITS)),operationId});
    try{const result=await this.requestEmbedding(text,timeoutMs,signal);this.options.assertModel?.();receipt?.finish(result.usage);return result.vector;}catch(error){receipt?.finish(undefined,true);throw error;}
    };
    return this.diagnostics?this.diagnostics.measure('index','embedding',task,()=>({count:1})):task();
  }
  private async requestEmbedding(text:string,timeoutMs:number,signal?:AbortSignal) {
    const url=this.embedding.baseUrl.replace(/\/$/,'')+'/embeddings';
    let response:Response;
    try{response=await fetch(url,{method:'POST',headers:{'Content-Type':'application/json',...(this.embedding.apiKey?{Authorization:`Bearer ${this.embedding.apiKey}`}:{})},body:JSON.stringify({model:this.embedding.model,input:text.slice(0,EMBEDDING_INPUT_CODE_UNITS)}),signal:AbortSignal.any([this.abort.signal,AbortSignal.timeout(timeoutMs),...(signal?[signal]:[])]),redirect:'error'});}catch{throw new EmbeddingError('embedding_transport');}
    if(!response.ok){await response.body?.cancel();throw new EmbeddingError('embedding_http',response.status,response.headers.get('retry-after'));}
    let data:{data?:{embedding?:number[]}[];usage?:{prompt_tokens?:number;total_tokens?:number}};
    try {
      // A provider controls the complete body, including ignored JSON fields and decompressed bytes.
      const limit=2*1024*1024,reader=response.body?.getReader(),bytes=Buffer.allocUnsafe(limit);let size=0;
      if(!reader)throw new Error('Missing embedding response body');
      try {
        if(Number(response.headers.get('content-length'))>limit)throw new Error('Embedding response too large');
        for(;;){const {value,done}=await reader.read();if(done)break;if(size+value.byteLength>limit)throw new Error('Embedding response too large');bytes.set(value,size);size+=value.byteLength;}
        data=JSON.parse(bytes.subarray(0,size).toString('utf8')) as typeof data;
      }catch(error){await reader.cancel().catch(()=>{});throw error;}
      finally{reader.releaseLock();}
    }catch{throw new EmbeddingError('embedding_invalid');}
    const vector=data?.data?.[0]?.embedding;
    if(!Array.isArray(vector)||!vector.length||vector.length>16384||!vector.every(n=>Number.isFinite(n)))throw new EmbeddingError('embedding_invalid');
    const count=data.usage?.prompt_tokens,total=data.usage?.total_tokens;
    const usage:TokenUsage|undefined=Number.isSafeInteger(count)&&count!>=0&&total===count?{requests:1,reportedRequests:1,inputTokens:count!,outputTokens:0,totalTokens:count!,cacheReadTokens:0,cacheWriteTokens:0}:undefined;
    return {vector,usage};
  }
  tick():Promise<void> {
    if(this.current)return this.current;
    if(this.closing||!this.configured)return Promise.resolve();
    this.current=(this.diagnostics?this.diagnostics.run(randomUUID(),()=>this.run()):this.run()).finally(()=>{this.current=undefined;});return this.current;
  }
  private lastSnapshotKey?:string;
  private async run() {
    for(const item of this.store.pending(8)){const fingerprint=this.store.archive.fingerprint(item.id);if(fingerprint)this.enqueue('capture',item.id,item.id,fingerprint);}
    for(const item of this.files?.pendingIndex(this.embedding.model)??[]){const current=this.fileInput(item.id);if(current)this.enqueue('file',item.id,current.captureId,current.fingerprint);}
    const ids=this.store.db.prepare("SELECT id FROM jobs WHERE kind IN ('embedding.capture','embedding.file') AND (state='running' OR (state='waiting' AND available_at<=?)) ORDER BY rowid LIMIT 200").all(this.engine.clock()).map(row=>String(row.id));
    if(ids.length){await this.engine.drain(ids);for(const id of ids)this.engine.project(id);}
    const counts=this.store.indexCounts(),snapshotKey=`${counts.pending}:${counts.failed}`;
    if(ids.length||snapshotKey!==this.lastSnapshotKey){this.lastSnapshotKey=snapshotKey;this.diagnostics?.record('queue.snapshot',{pending:counts.pending,failed:counts.failed});}
  }
  close() {return this.closePromise??=(async()=>{this.closing=true;if(this.files?.embeddingConfiguration===this.fileEmbeddingConfiguration)this.files.embeddingConfiguration=undefined;this.abort.abort();const results=await Promise.allSettled(this.unregister.splice(0).map(stop=>stop()));if(this.owned)await this.engine.close();await Promise.allSettled([this.current,...this.requests]);const errors=results.flatMap(result=>result.status==='rejected'?[result.reason]:[]);if(errors.length)throw new AggregateError(errors,'Indexer disposal failed');})();}
  async search(args:Range&{query?:string;signal?:AbortSignal}) {
    args.signal?.throwIfAborted();
    // A completed vector scan is not full-text semantic coverage. Preserve this
    // distinction in the tool envelope, including empty and degraded results.
    const embeddingInput=this.configured?{maxUtf16CodeUnits:EMBEDDING_INPUT_CODE_UNITS,evidencePolicy:'prefix_per_capture_or_file_chunk',queryTruncated:(args.query?.length??0)>EMBEDDING_INPUT_CODE_UNITS,fullTextFallback:'lexical'}:undefined;
    const readLexical=()=>[this.store.search(args),this.files?.search(args)??[],this.files?.searchMetadata?.(args)??[]];
    const lexical=readLexical();
    let channels=lexical,degraded=Boolean(args.query&&!this.configured);let vectorCoverage:unknown,reason:string|undefined=degraded?'embedding_not_configured':undefined;
    if(this.configured&&args.query&&args.source!=='activity'&&args.source!=='media'&&args.collection!=='activity'){
      const controller=new AbortController(),deadline=setTimeout(()=>controller.abort(new Error('vector_timeout')),1200);deadline.unref();
      const signal=AbortSignal.any([controller.signal,this.abort.signal,...(args.signal?[args.signal]:[])]);
      let scanning=false;
      try{
        const key=sha256(JSON.stringify([this.embedding.model,this.embedding.baseUrl,this.embedding.apiKey]))+"\n"+args.query,cached=this.queryCache.get(key);
        const vector=cached&&Date.now()-cached.at<60000?cached.vector:await this.embed(args.query,1200,signal);
        if(!cached||cached.vector!==vector){if(this.queryCache.size>=128)this.queryCache.delete(this.queryCache.keys().next().value!);this.queryCache.set(key,{at:Date.now(),vector});}
        const captureQuery=this.store.vectorQuery(this.embedding.model,args),fileQuery=this.files?.vectorQuery(this.embedding.model,args);
        scanning=true;
        const scans=await scanVectors({path:join(this.store.directory,'mote.sqlite'),queries:[captureQuery,...(fileQuery?[fileQuery]:[])],vector,limit:Math.max(1,Math.min(args.limit??50,200))},signal);
        signal.throwIfAborted();
        // The worker snapshot may predate a delete, revision or scope change.
        // Recheck only the bounded Top-K against the same host query before disclosure.
        const current=(query:VectorQuery,scan:VectorScan)=>{const expected=new Map(scan.candidates.map(c=>[c.id,c.embeddingHash]));const rows=this.store.db.prepare(`SELECT * FROM (${query.sql}) WHERE id IN (SELECT value FROM json_each(?))`).all(...query.values,JSON.stringify([...expected.keys()]));const valid=new Set(rows.filter(row=>expected.get(String(row.id))===sha256(String(row.embedding))).map(row=>String(row.id)));return scan.candidates.filter(c=>valid.has(c.id)).map(c=>c.id);};
        const captures=this.store.evidence(current(captureQuery,scans[0])),files=fileQuery&&scans[1]?this.files!.evidence(current(fileQuery,scans[1])):[];
        vectorCoverage={captures:scans[0].coverage,files:scans[1]?.coverage??null};channels=[...lexical,captures,files];
      }catch(error){if(this.closing||args.signal?.aborted)throw error;degraded=true;reason=controller.signal.aborted?'retrieval_timeout':scanning?'vector_unavailable':'embedding_unavailable';vectorCoverage={complete:false,reason};}finally{clearTimeout(deadline);}
    }
    // An asynchronous provider/worker may overlap deletion or source replacement.
    // Refresh bounded lexical results as well before exposing this response.
    if(this.configured&&args.query){const current=readLexical();for(let index=0;index<current.length;index++){lexical[index]=current[index];if(channels!==lexical)channels[index]=current[index];}}
    // Reciprocal rank fusion across independent channels; no file-table priority.
    const ranked=new Map<string,{record:(typeof lexical)[number][number];score:number}>();
    for(const channel of channels){const seen=new Set<string>();channel.forEach((record,index)=>{
      if(seen.has(record.id))return;seen.add(record.id);
      const previous=ranked.get(record.id);
      ranked.set(record.id,{record:previous?.record??record,score:(previous?.score??0)+1/(60+index+1)});
    });}
    const retrieval={mode:channels===lexical?'lexical':'hybrid',degraded,...(embeddingInput?{embeddingInput}:{}),...(vectorCoverage?{vectorCoverage}:{}),...(degraded?{reason}:{})};
    const result=[...ranked.values()].sort((a,b)=>b.score-a.score||a.record.id.localeCompare(b.record.id)).slice(0,args.limit??50).map(({record})=>({...record,retrieval}));
    // Preserve degradation even for an empty result, without changing the public array API.
    return Object.assign(result,{retrieval});
  }
}
