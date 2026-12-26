import {discardImportPreview} from './import-recovery.js';
import {asyncMap,asyncEvery} from './async-collections.js';
import {lockEvidence} from './pg-evidence.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import { moteText } from './i18n.js';
import {randomUUID} from 'node:crypto';
import {rm,readdir,lstat,writeFile,realpath,rename,open} from 'node:fs/promises';
import {constants,existsSync,realpathSync} from 'node:fs';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {formatWork} from './format-work.js';
import {createInterface} from 'node:readline';
import {importRecordSchema,type PreparedRecord} from './import-record.js';
export {importRecordSchema} from './import-record.js';
import {pipeline} from 'node:stream/promises';
import {yieldTurn} from './event-loop-yield.js';
import {z} from 'zod';
import {FILE_PART_BYTES,ProviderFailure,importRequestSchema,importReviewDecisionSchema,sourceItemSchema,type ArchivedFile,type ImportDispositions,type ImportHostMedia,type ImportJob,type ImportRequest,type ImportReviewDecision,type ImportReviewGate,type SourceItem} from '@mote/shared';
import {ArchivedFileStore,MAX_FILE_BYTES,archiveRelativePath} from './archived-files.js';
import {privateDirectory,privateFile} from './private-storage.js';
import {SourceStore} from './sources.js';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {importJobKey} from './unified-storage.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionGrant,type ExecutionStep} from './execution-engine.js';
import {executionEnvelope} from '@mote/shared/execution';
import {linkOperationParent,publishOperationChange,publishStepOperationChanges,readOperationProgress,removeOperationMembership} from './operation-projection.js';
import {validBase64} from './base64.js';
import {ImportIntakeRegistry,installImportIntake} from './import-intake.js';
import {FileStore} from './files.js';
import {materialId} from './materials.js';
import {withExecutionCancellation} from './execution-cancellation.js';
import {importMemoryProgress} from './import-memory-progress.js';
import {ContextAnnotationStore} from './context-annotations.js';

const MAX_INPUT_BYTES=256*1024*1024,MAX_EXPANDED_BYTES=512*1024*1024,MAX_FILES=4000;
export class ImportInputError extends StoreError {
  constructor(public code:'import_directory_missing'|'import_directory_unreadable'|'import_directory_required',message:string){super(message,422);}
}
export type ImportPreparation={operationId?:string;signal?:AbortSignal;workspace:string;inputPaths:string[];hostMedia?:ImportHostMedia[];instruction:string;previous?:{summary:string;error?:string}};
export type ImportPreparationResult={summary:string;recordsPath?:string;warnings?:string[];reviewDecision?:ImportReviewDecision};
export type ImportRuntime={executor?:ExecutionEngine;intake?:ImportIntakeRegistry;fileStore?:FileStore;bindPhaseAuthority?:(step:ExecutionStep,ownerRetry:boolean)=>void|Promise<void>;prepare?:(input:ImportPreparation)=>Promise<ImportPreparationResult>;sourcePacks?:ReadonlyMap<string,{revision:string;prepare:(input:ImportPreparation)=>Promise<ImportPreparationResult>}>;onImported?:(captureIds:string[],importJobId:string)=>Promise<{memoryJobId?:string}>};
export type InternalJob=ImportJob&{resourceWait?:'prepare'|'commit';excludedFiles?:{fileId:string;reason:string}[];containerIds?:string[];recordsProcessed:number;processing:'automatic'|'preview';sourcePackRevision?:string;archiveWarnings?:string[];createFingerprint?:string;preparationRevision:number;originalsPending?:boolean;expansion?:{originalIds:string[];completedIds:string[];pins?:Record<string,{id:string;version:string}>};parserMode?:'plain';workspace:string;inputs:{path:string;fileId:string}[];manifestHash?:string;failurePhase?:'prepare'|'import';memoryNotified?:boolean;blockedArchive?:boolean};
const responseSchema=z.object({summary:z.string().max(20000),recordsPath:z.string().max(4000).optional(),warnings:z.array(z.string().max(2000)).max(200).optional(),reviewDecision:importReviewDecisionSchema.optional()}).strict();
const message=(error:unknown)=>error instanceof Error?error.message.slice(0,2000):'Import failed';
const inside=(root:string,path:string)=>{const rel=relative(root,path);return rel===''||(!rel.startsWith(`..${sep}`)&&rel!=='..'&&!isAbsolute(rel));};
function reviewGate(job:InternalJob,decision:ImportReviewDecision|undefined):ImportReviewGate {
  if(job.processing!=='automatic')return {decision:'confirmation',reason:'This import was requested for manual preview.'};
  if(!decision)return {decision:'confirmation',reason:'The parser did not provide a confirmation assessment.'};
  if(!decision.reason?.trim())return {decision:'confirmation',reason:'The parser did not explain its confirmation assessment.'};
  if(decision.requiresConfirmation)return {decision:'confirmation',reason:decision.reason};
  if(!job.dispositions||job.dispositions.items.length!==job.files.length)return {decision:'confirmation',reason:'The parser did not account for every original file.'};
  if(job.dispositions.counts.unsupported||(!job.dispositions.counts.parsed&&!job.dispositions.counts.processing))return {decision:'confirmation',reason:'Some originals were not parsed as evidence.'};
  return {decision:'automatic',reason:decision.reason};
}

/** Deterministic formats decode locally; models map unfamiliar structures into reviewed records. */
export class ImportStore {
  private running=new Set<string>();
  // Before the job lock is acquired, a later caller on this owner can get a
  // connection first. Reserve only that admission interval. Durable steps and
  // running workers continue to protect the workspace after handoff.
  private readonly admitting=new Map<string,Promise<unknown>>();
  readonly intake:ImportIntakeRegistry;
  /** Cancellation settles the execution lease before an uncooperative worker exits. */
  hasActiveWorker(id:string):boolean{return this.running.has(id);}
  async confirmationIdentity(id:string):Promise<string>{await this.ready;return this.phaseId(await this.load(id),'commit');}
  private creating=new Map<string,{fingerprint:string;promise:Promise<ImportJob>}>();
  private executor:ExecutionEngine;
  private readonly ownsExecutor:boolean;
  private closed=false;
  private closing?:Promise<void>;
  private lifetime=new AbortController();
  private readonly expanding=new Map<string,AbortController>();
  private creationJobs=new Set<Promise<ImportJob>>();
  private unregister:Array<()=>void|Promise<void>>=[];
  private phaseWaiters=new Map<string,Set<()=>void>>();
  private async isScheduled(id:string){return Boolean(await this.store.db.get("SELECT 1 FROM jobs WHERE kind IN ('imports.prepare','imports.commit') AND (input->>'jobId')=$1 AND state IN ('waiting','running') LIMIT 1",[id]));}
  readonly directory:string;
  private readonly annotations:ContextAnnotationStore;
  constructor(public store:Store,public files:ArchivedFileStore,public sources:SourceStore,private runtime:ImportRuntime={}) {
    this.annotations=new ContextAnnotationStore(store);
    this.intake=runtime.intake??new ImportIntakeRegistry();if(!runtime.intake)installImportIntake(this.intake);
    const directory=join(store.directory,'imports');privateDirectory(directory);this.directory=realpathSync(directory);
    this.ownsExecutor=!runtime.executor;this.executor=runtime.executor??new ExecutionEngine(store);
    this.registerHandlers();
    this.ready=this.restore();
    void this.ready.catch(()=>{});
  }
  readonly ready:Promise<void>;
  private registerHandlers(){
    for(const phase of ['prepare','commit'] as const)this.unregister.push(this.executor.register({kind:`imports.${phase}`,pool:`imports.${phase}`,concurrency:()=>1,policy:EXECUTION_POLICIES.orchestration,maxAttempts:1,validate:async step=>{
      const row=await this.store.db.get('SELECT value AS json FROM runtime_state WHERE key=$1',[importJobKey(String(step.input.jobId))]) as {json:string}|undefined;
      if(this.closed||!row||step.input.phase!==phase)return false;
      const job=JSON.parse(row.json) as InternalJob;
      // The shared executor can poll while restore rebases a copied job.
      // A phase from the old directory must never reopen that workspace.
      return job.workspace===join(this.directory,job.id)&&step.id===this.phaseId(job,phase);
    },execute:async(step,signal,grant)=>{
      const result=phase==='prepare'?await this.prepareNow(String(step.input.jobId),grant,signal):await this.confirmNow(String(step.input.jobId),grant,signal);
      if(['failed','unsupported','needs_configuration'].includes(result.status))throw new ExecutionFailure(result.status==='needs_configuration'?'blocked':'permanent',result.status==='needs_configuration'?'model_unconfigured':result.status==='unsupported'?'unsupported_format':'import_failed');return result;
    },commit:async (_step,result)=>{const job=await this.load((result as ImportJob).id);if(phase==='prepare'&&job.status==='awaiting_confirmation')await this.admitPhase(job,'commit','blocked','awaiting_confirmation');},project:async step=>await this.projectPhase(step),classify:()=>new ExecutionFailure('permanent','import_failed')}));
  }
  async resume(){
    if(!this.closing)return;
    await this.closing;
    if(this.ownsExecutor)this.executor=new ExecutionEngine(this.store);
    if(this.executor.closed)throw new StoreError('Import execution unavailable',503);
    this.lifetime=new AbortController();
    this.closing=undefined;
    this.closed=false;
    this.registerHandlers();
  }
  private async restore(){
    const {store,files}=this;
    // Paths are derived from this vault, never from a backed-up absolute workspace.
    for(const row of await store.db.all("SELECT substr(key,12) AS id,value AS json FROM runtime_state WHERE starts_with(key,'import_job:')") as {id:string;json:string}[]){
      const job=JSON.parse(row.json) as InternalJob;
      if(!z.string().uuid().safeParse(row.id).success||job.id!==row.id)throw new StoreError('Invalid import job identity in the database',500);
      const workspace=join(this.directory,row.id),relocated=job.workspace!==workspace;job.workspace=workspace;
      // Other workers can own a valid lease even if this engine just started.
      if(!relocated&&await store.db.get("SELECT 1 FROM jobs WHERE kind IN ('imports.prepare','imports.commit') AND input->>'jobId'=$1 AND state='running' AND lease_until>$2",[job.id,Date.now()]))continue;
      let missingOriginals=false;
      try{job.inputs=await asyncMap(job.files,async file=>{const original=await files.get(file.id);return {fileId:original.id,path:join(workspace,'inputs',archiveRelativePath(original.relativePath))};});}
      catch(error){if(!(error instanceof StoreError&&error.statusCode===404))throw error;missingOriginals=true;job.inputs=[];job.blockedArchive=true;const warning='Some archived originals are missing from this restored vault. Upload the original files again to analyze them.';if(!job.warnings.includes(warning))job.warnings=[...job.warnings,warning].slice(-200);}
      const missingPreview=(job.status==='awaiting_confirmation'||job.status==='importing'||job.failurePhase==='import')&&!existsSync(join(workspace,'prepared.jsonl'));
      const resetPreview=job.status!=='completed'&&(relocated||missingPreview);
      if(resetPreview){
        // The saved workspace/preview is intentionally absent from a backup.
        // Retire its runnable phases before admitting a new reviewed generation.
        job.preparationRevision++;
        discardImportPreview(job);
        if(missingOriginals)job.error='This backup is missing original files. Upload them again to continue.';
        else if(!job.blockedArchive)job.error='Restored backup: original files are retained. Analyze this import again and review a new preview before continuing.';
      }else if((job.status==='preparing'||job.status==='importing')&&!job.resourceWait){
        job.failurePhase=job.status==='importing'?'import':'prepare';job.status='failed';job.processingStatus='blocked';job.error='The server stopped during processing. Retry to resume.';
      }
      if(job.originalsPending&&job.status!=='cancelled'){job.status='failed';job.processingStatus='blocked';job.blockedArchive=true;job.error='The server stopped before all originals were archived. Retained originals are safe; upload the complete input again.';}
      await store.db.transaction(async tx=>{
        await lockEvidence(tx,['import:'+job.id]);
        const live=await tx.get<{value:string}>('SELECT value FROM runtime_state WHERE key=$1 FOR UPDATE',[importJobKey(job.id)]);
        if(live?.value!==row.json)return;
        if(resetPreview){
          for(const row of await store.db.all("UPDATE jobs SET state='superseded',error='restored_preview_required',fence=NULL,lease_until=0,updated_at=$1 WHERE kind IN ('imports.prepare','imports.commit') AND (input->>'jobId')=$2 AND state IN ('waiting','running','blocked') RETURNING id",[Date.now(),job.id]))await publishStepOperationChanges(store.db,String(row.id));
        }
        if(JSON.stringify(job)!==row.json)await this.save(job);
        await this.restoreOperation(job);
      });
    }
  }
  private async load(id:string):Promise<InternalJob>{const row=await this.store.db.get('SELECT value AS json FROM runtime_state WHERE key=$1',[importJobKey(id)]) as {json:string}|undefined;if(!row)throw new StoreError('Import job not found',404);return JSON.parse(row.json);}
  private async public(job:InternalJob):Promise<ImportJob>{job.operationId=`import:${job.id}`;const operation=await readOperationProgress(this.store,job.operationId);if(operation&&!job.resourceWait)job.execution=executionEnvelope({status:operation.state==='waiting'?'queued':operation.state,attempts:job.execution?.attempts??0,errorCode:job.status==='awaiting_confirmation'?'awaiting_confirmation':job.execution?.failure?.code});const {resourceWait,excludedFiles,containerIds,recordsProcessed,processing,sourcePackRevision,archiveWarnings,createFingerprint,preparationRevision,originalsPending,expansion,parserMode,workspace,inputs,manifestHash,failurePhase,memoryNotified,blockedArchive,...value}=job;if(value.media)value.media=await asyncMap(value.media,async item=>await this.mediaProgress(job,item));value.memoryProgress=await importMemoryProgress(this.store,value.captureIds);return value;}
  private async save(job:InternalJob){
    job.updatedAt=new Date().toISOString();
    await this.store.db.run('INSERT INTO runtime_state(key,value,updated_at) VALUES($1,$2,$3) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at',[importJobKey(job.id),JSON.stringify(job),job.updatedAt]);
  }
  private async mediaProgress(job:InternalJob,item:NonNullable<ImportJob['media']>[number]){
    if(!item.captureId||!this.runtime.fileStore)return item;
    const row=await this.store.db.get("SELECT revision AS state,metadata_json->>'stage' AS stage,metadata_json->>'error' AS error FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",['fj:'+item.captureId]);
    if(!row)return {...item,processing:{state:'blocked',stage:'intake',error:'original_missing'},searchable:false};
    const searchable=Boolean(await this.store.db.get("SELECT 1 FROM item_chunks c JOIN item_outputs a ON a.id=c.artifact_id AND a.kind='file_artifact' WHERE c.item_id=$1 AND a.current LIMIT 1",[item.captureId]));
    let memory:NonNullable<ImportJob['media']>[number]['memory'];
    {
      const externalId=(await this.runtime.fileStore.version(item.captureId)).external_id;
      const requests=await this.store.db.all("SELECT r.current AS auto_authorized,(r.metadata_json->>'job_id') AS job_id,r.metadata_json->>'error' AS error,j.json::text FROM pipeline_work_queue r LEFT JOIN memory_jobs j ON j.id=(r.metadata_json->>'job_id') WHERE r.kind='material_memory_request' AND r.item_id=$1",[materialId(job.sourceId,externalId)]);
      const states=requests.map(r=>{if(r.json)return String(JSON.parse(String(r.json)).status);return r.error==='memory_job_superseded'||r.error==='shadowed_duplicate'?'superseded':r.error?'failed':r.auto_authorized?'waiting':'disabled';});
      const state=states.includes('failed')?'failed':states.includes('waiting_for_model')?'waiting_for_model':states.some(state=>['running','pausing'].includes(state))?'running':states.some(state=>['waiting','queued','waiting_for_input'].includes(state))?'waiting':states.includes('paused')?'paused':states.includes('cancelled')?'cancelled':states.includes('completed')?'completed':states.includes('superseded')?'superseded':requests.length?'disabled':'waiting';
      memory={state,jobIds:requests.flatMap(r=>r.job_id?[String(r.job_id)]:[])};
    }
    return {...item,processing:{state:String(row.state),stage:String(row.stage),...(row.error?{error:String(row.error)}:{})},searchable,memory};
  }
  private async prefix(fileId:string){for await(const part of this.files.bytesAsync(fileId))return part.subarray(0,4096);return Buffer.alloc(0);}
  private analysisInputs(job:InternalJob){const skipped=new Set([...(job.excludedFiles??[]).map(item=>item.fileId),...(job.containerIds??[]),...(job.media??[]).map(item=>item.fileId)]);return job.inputs.filter(input=>!skipped.has(input.fileId));}
  private async dispositions(job:InternalJob,parsed?:ImportDispositions):Promise<ImportDispositions|undefined>{
    if(!job.media?.length&&!job.containerIds?.length&&!job.excludedFiles?.length)return parsed;
    if(!parsed&&!job.media?.length&&!job.excludedFiles?.length)return;
    const items=[...(parsed?.items??[]),...await asyncMap((job.excludedFiles??[]),async item=>({fileId:item.fileId,path:(await this.files.get(item.fileId)).relativePath,status:'excluded' as const,reason:item.reason})),...await asyncMap((job.media??[]),async item=>({fileId:item.fileId,path:(await this.files.get(item.fileId)).relativePath,status:'processing' as const,reason:item.format.reason})),...await asyncMap((job.containerIds??[]),async fileId=>({fileId,path:(await this.files.get(fileId)).relativePath,status:'container' as const,reason:'Container originals retained; members are accounted separately'}))];
    const counts:ImportDispositions['counts']={parsed:0,attachment:0,container:0,excluded:0,unsupported:0,processing:0};
    for(const item of items)counts[item.status]=(counts[item.status]??0)+1;
    return {items,counts};
  }
  async get(id:string):Promise<ImportJob>{await this.ready;return await this.public(await this.load(id));}
  async queuedIds(){
    await this.ready;
    const queued=await this.store.db.all<{id:string}>(`SELECT substr(key,12) AS id FROM runtime_state
      WHERE starts_with(key,'import_job:') AND value::jsonb->>'status'='queued'`);
    return queued.map(row=>row.id);
  }
  async list():Promise<ImportJob[]>{await this.ready;return await asyncMap((await this.store.db.all("SELECT value AS json FROM runtime_state WHERE starts_with(key,'import_job:') ORDER BY value::jsonb->>'createdAt' DESC LIMIT 100") as {json:string}[]),async r=>await this.public(JSON.parse(r.json)));}
  private async createdRequest(requestId:string,fingerprint:string):Promise<ImportJob|undefined> {
    const receipt=await this.store.db.get('SELECT fingerprint,job_id FROM import_create_requests WHERE request_id=$1',[requestId]) as {fingerprint:string;job_id:string}|undefined;
    const row=await this.store.db.get('SELECT value AS json FROM runtime_state WHERE key=$1',[importJobKey(receipt?.job_id??requestId)]) as {json:string}|undefined;
    const job=row?JSON.parse(row.json) as InternalJob:undefined;
    if((receipt||job)&&(receipt?.fingerprint??job?.createFingerprint)!==fingerprint)throw new StoreError('Import request ID already belongs to a different request',409);
    if(receipt&&!job)throw new StoreError('This import request was deleted; start a new import',410);
    return job?await this.public(job):undefined;
  }
  async create(raw:unknown,admitInlineUpload?:()=>void,requestSignal?:AbortSignal):Promise<ImportJob> {
    await this.ready;
    if(this.closed)throw new StoreError('Import feature is closed',503);
    const request=importRequestSchema.parse(raw);
    if(!request.requestId)return this.trackCreation(this.createRequest(request,undefined,admitInlineUpload,requestSignal));
    const fingerprint=sha256(JSON.stringify(request)),pending=this.creating.get(request.requestId);
    if(pending){if(pending.fingerprint!==fingerprint)throw new StoreError('Import request ID already belongs to a different request',409);return pending.promise;}
    const promise=this.trackCreation(this.createOnce(request,request.requestId,fingerprint,admitInlineUpload,requestSignal));this.creating.set(request.requestId,{fingerprint,promise});
    try{return await promise;}finally{if(this.creating.get(request.requestId)?.promise===promise)this.creating.delete(request.requestId);}
  }
  private async createOnce(request:ImportRequest,id:string,fingerprint:string,admitInlineUpload?:()=>void,requestSignal?:AbortSignal){
    const prior=await this.createdRequest(id,fingerprint);
    return prior??await this.createRequest(request,fingerprint,admitInlineUpload,requestSignal);
  }
  private trackCreation(work:Promise<ImportJob>){this.creationJobs.add(work);void work.finally(()=>this.creationJobs.delete(work)).catch(()=>{});return work;}
  private async createRequest(request:ImportRequest,createFingerprint?:string,admitInlineUpload?:()=>void,requestSignal?:AbortSignal):Promise<ImportJob> {
    const access=requestSignal?AbortSignal.any([this.lifetime.signal,requestSignal]):this.lifetime.signal;
    access.throwIfAborted();
    const configuredPack=request.sourcePackId?this.runtime.sourcePacks?.get(request.sourcePackId):undefined;
    if(request.sourcePackId&&!configuredPack)throw new StoreError('Requested Python Source Pack is not installed on this node',409);
    const entries:{name:string;mimeType?:string;bytes?:Buffer;fileId?:string;path?:string;sizeBytes?:number;identity?:string}[]=[];let total=0;
    const add=(name:string,bytes:Buffer,mimeType?:string)=>{archiveRelativePath(name);total+=bytes.length;if(bytes.length>MAX_FILE_BYTES||total>MAX_INPUT_BYTES||entries.length>=MAX_FILES)throw new StoreError('Import exceeds file count or size limits (64 MiB per file, 256 MiB total)',413);entries.push({name,bytes,mimeType});};
    if(request.archivedFileIds){
      for(const id of request.archivedFileIds){const file=await this.files.get(id);total+=file.sizeBytes;if(total>MAX_INPUT_BYTES)throw new StoreError('Import exceeds 256 MiB',413);entries.push({name:file.relativePath,mimeType:file.mimeType,fileId:id});}
    }else if(request.files){
      let inlineBytes=0;
      for(const file of request.files){
        if(!validBase64(file.dataBase64))throw new StoreError('Invalid file base64');archiveRelativePath(file.name);
        const bytes=Buffer.byteLength(file.dataBase64,'base64');inlineBytes+=bytes;
        if(bytes>MAX_FILE_BYTES||inlineBytes>MAX_INPUT_BYTES)throw new StoreError('Import exceeds file count or size limits (64 MiB per file, 256 MiB total)',413);
      }
      if(inlineBytes>FILE_PART_BYTES)admitInlineUpload?.();
      for(const file of request.files)add(file.name,Buffer.from(file.dataBase64,'base64'),file.mimeType);
    }else{
      try{
      const source=await realpath(resolve(request.directory!)),vault=await realpath(this.store.directory);
      if(inside(source,vault)||inside(vault,source))throw new StoreError('Choose a directory outside the Mote data directory');
      if(!(await lstat(source)).isDirectory())throw new ImportInputError('import_directory_required',moteText('该路径不是目录。填写中央所在机器上可读取的目录'));
      const walk=async(directory:string,depth:number):Promise<void>=>{access.throwIfAborted();if(depth>30)throw new StoreError('Directory nesting exceeds 30 levels',413);for(const name of (await readdir(directory)).sort()){
        access.throwIfAborted();
        if(name.startsWith('.'))continue;
        const path=join(directory,name),info=await lstat(path,{bigint:true});if(info.isSymbolicLink())throw new StoreError('Directory imports cannot follow symbolic links');
        if(info.isDirectory())await walk(path,depth+1);else if(info.isFile()){
          const size=Number(info.size);if(size>MAX_FILE_BYTES||total+size>MAX_INPUT_BYTES||entries.length>=MAX_FILES)throw new StoreError('Directory exceeds import size limits',413);
          const name=archiveRelativePath(relative(source,path).split(sep).join('/'));entries.push({name,path,sizeBytes:size,identity:fileIdentity(info)});total+=size;
        }
      }};await walk(source,0);
      }catch(error){
        const code=(error as NodeJS.ErrnoException).code;
        if(code==='ENOENT'||code==='ENOTDIR')throw new ImportInputError('import_directory_missing',moteText('中央目录不存在或文件已移动。核对路径后重新提交。'));
        if(code==='EACCES'||code==='EPERM')throw new ImportInputError('import_directory_unreadable',moteText('中央无法读取该目录。检查访问权限后重新提交'));
        throw error;
      }
    }
    access.throwIfAborted();
    if(!entries.length)throw new StoreError('No files were supplied');
    if(new Set(entries.map(e=>e.name)).size!==entries.length)throw new StoreError('File paths must be unique within an import');
    // Directory enumeration yields; another host may have accepted this request meanwhile.
    if(request.requestId){const existing=await this.createdRequest(request.requestId,createFingerprint!);if(existing)return existing;}
    const now=new Date().toISOString(),id=request.requestId??randomUUID(),workspace=join(this.directory,id);privateDirectory(workspace);privateDirectory(join(workspace,'inputs'));
    const job:InternalJob={preparationRevision:0,recordsProcessed:0,...(createFingerprint?{createFingerprint}:{}),...(request.sourcePackId?{sourcePackId:request.sourcePackId,sourcePackRevision:configuredPack!.revision}:{}),...(request.processing==='automatic'&&!request.sourcePackId&&!request.instruction.trim()&&entries.every(entry=>/\.(txt|md|markdown|csv|tsv|json|jsonl|ndjson|yaml|yml|log|ics|pdf|docx|xlsx)$/i.test(entry.name))?{parserMode:'plain' as const}:{}),processing:request.processing,...(request.imageProfileId?{imageProfileId:request.imageProfileId}:{}),id,name:request.name??(entries.length===1?basename(entries[0].name):moteText("导入 {0} 个文件", entries.length)),instruction:request.instruction,sourceId:'',status:'queued',processingStatus:'archived',createdAt:now,updatedAt:now,files:[],summary:'',warnings:[],archive:{files:0,bytes:0,expandedFiles:0},progress:{total:0,processed:0,imported:0,duplicates:0},captureIds:[],workspace,inputs:[]};
    const controller=new AbortController(),signal=AbortSignal.any([access,controller.signal]);
    const stage=async (entry:{name:string;bytes?:Buffer;fileId?:string;mimeType?:string;path?:string;sizeBytes?:number;identity?:string})=>{
      signal.throwIfAborted();
      if(job.inputs.length>=MAX_FILES)throw new StoreError('Expanded archive exceeds 4000 files',413);
      const path=join(workspace,'inputs',archiveRelativePath(entry.name));if(job.inputs.some(i=>i.path===path))throw new StoreError('Archive contains duplicate file paths');
      const description={name:entry.name,relativePath:entry.name,mimeType:entry.mimeType};
      const register=async(file:ArchivedFile)=>{
        this.store.db.assertAtCommit(access);
        job.files.push(file);job.inputs.push({path,fileId:file.id});job.archive.files++;job.archive.bytes+=file.sizeBytes;
        if(job.files.length===entries.length){
          delete job.originalsPending;job.blockedArchive=false;
          job.sourceId=`import.${sha256(JSON.stringify(job.files.map(f=>[f.relativePath,f.hash]).sort())).slice(0,32)}`;
          if(await this.store.db.get("SELECT 1 FROM connector_sync_state v LEFT JOIN items c ON c.id=v.content_text AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE v.kind='source_version' AND v.item_id=$1 AND c.id IS NULL LIMIT 1",[job.sourceId]))job.sourceId+=`.${id.slice(0,8)}`;
          job.expansion={originalIds:job.files.map(file=>file.id),completedIds:[]};
        }
        await this.saveCreation(job,true);
      };
      if(entry.fileId)await this.files.registerExisting(entry.fileId,register);
      else if(entry.path)await this.files.putParts(description,readParts(entry.path,entry.identity),entry.sizeBytes!,undefined,register);
      else await this.files.put({...description,bytes:entry.bytes!},register);
    };
    // The receipt and its initial state must become visible together. Recheck
    // after directory traversal because another connection may have won.
    if(createFingerprint){
      const prior=await this.store.db.transaction(async tx=>{
        await lockEvidence(tx,['import:'+id]);
        tx.assertAtCommit(access);
        const existing=await this.createdRequest(id,createFingerprint);
        if(existing)return existing;
        await tx.run('INSERT INTO import_create_requests(request_id,fingerprint,job_id) VALUES($1,$2,$1)',[id,createFingerprint]);
        job.originalsPending=true;
        job.blockedArchive=true;
        await this.save(job);
      });
      if(prior)return prior;
    }
    if(!createFingerprint){
      job.originalsPending=true;job.blockedArchive=true;
      await this.store.db.transaction(async tx=>{tx.assertAtCommit(access);await this.save(job);});
    }
    this.running.add(id);this.expanding.set(id,controller);
    try{
      for(const entry of entries){
        await stage(entry);
        if(job.status==='cancelled')return this.get(id);
        if(job.originalsPending)await yieldTurn();
      }
      await this.expand(job,undefined,signal);
      access.throwIfAborted();
      await this.store.db.transaction(async tx=>{
        tx.assertAtCommit(access);
        await lockEvidence(tx,['import:'+id]);
        const current=await this.load(id);
        if(current.status!=='cancelled'&&current.preparationRevision===job.preparationRevision)await this.restoreOperation(current);
      });
    }catch(error){
      if(error instanceof ExecutionFailure&&error.category==='stale')return this.get(id);
      // An archive callback may have mutated this copy before rollback.
      const persisted=await this.load(id);
      if(persisted.status==='cancelled'){access.throwIfAborted();return this.get(id);}
      if(persisted.originalsPending){
        const job=persisted;
        job.status=this.closed?'cancelled':'failed';job.processingStatus='blocked';
        job.error=this.closed?undefined:'Original archiving stopped: '+message(error);
        try{await this.saveCreation(job);}catch(failure){if(failure instanceof ExecutionFailure&&failure.category==='stale')return this.get(id);throw failure;}
      }
      throw error;
    }finally{this.expanding.delete(id);this.running.delete(id);}
    return this.get(id);
  }
  // Initial archiving and expansion precede the executor lease. Serialize
  // each publication with cancellation, including from another Central.
  private async saveCreation(job:InternalJob,upload=false){
    const current=await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['import:'+job.id]);
      const saved=await this.load(job.id);
      if(saved.preparationRevision!==job.preparationRevision)return false;
      if(saved.status==='cancelled'){
        // Retain the in-flight original for inspection and explicit retry.
        if(upload&&saved.originalsPending){
          job.status='cancelled';job.processingStatus='blocked';job.error=undefined;
          job.execution=saved.execution;
          await this.save(job);
          return true;
        }
        return false;
      }
      if(saved.status!=='queued')return false;
      await this.save(job);
      return true;
    });
    if(!current)throw new ExecutionFailure('stale','import_creation_cancelled');
  }
  private async expand(job:InternalJob,grant?:ExecutionGrant,signal?:AbortSignal){
    if(!job.expansion)return;this.running.add(job.id);
    signal??=this.lifetime.signal;
    const save=async ()=>grant?await grant.commit(async ()=>await this.save(job)):await this.saveCreation(job);
    try{
      for(const originalId of job.expansion.originalIds){
        signal?.throwIfAborted();await grant?.assert();
        if(job.expansion.completedIds.includes(originalId))continue;
        const original=await this.files.get(originalId);let first:Buffer|undefined;for await(const part of this.files.bytesAsync(original.id)){first=part;break;}
        const container=this.intake.container({file:original,prefix:first?.subarray(0,4096)??Buffer.alloc(0)});
        const pinned=job.expansion.pins?.[originalId];
        if(pinned&&(!container||container.id!==pinned.id||container.version!==pinned.version))throw new StoreError('Pinned import container is unavailable or changed',409);
        if(!container)continue;
        (job.expansion.pins??={})[originalId]={id:container.id,version:container.version};await save();
        const prefix=original.relativePath+'.contents/',source=job.inputs.find(i=>i.fileId===original.id)!;await this.materialize(source,signal);
        const output=join(job.workspace,'expanded',randomUUID());
        try{
          const other=job.files.filter(file=>!job.expansion!.originalIds.includes(file.id)&&!file.relativePath.startsWith(prefix));
          const maxBytes=MAX_EXPANDED_BYTES-other.reduce((sum,file)=>sum+file.sizeBytes,0),maxFiles=MAX_FILES-job.expansion.originalIds.length-other.length;
          const expansion=container.expand({path:source.path,output,maxBytes,maxFiles,signal});
          // An uncooperative container cannot keep disposal open or publish a
          // late result. Remove any late temporary output when it settles too.
          void expansion.finally(async()=>{if(signal!.aborted)await rm(output,{recursive:true,force:true});}).catch(()=>{});
          const expanded=await withExecutionCancellation(signal,()=>expansion);signal.throwIfAborted();
          if(expanded.files.length>maxFiles||expanded.files.some(entry=>!Number.isSafeInteger(entry.bytes)||entry.bytes<0||entry.bytes>MAX_FILE_BYTES)||expanded.files.reduce((sum,entry)=>sum+entry.bytes,0)>maxBytes)throw new StoreError('Expanded container exceeds import limits',413);
          for(const entry of expanded.files){
            const append=async ()=>{
              const check=async()=>{signal!.throwIfAborted();await grant?.assert();};
              await check();
              const relativePath=archiveRelativePath(prefix+entry.name),prior=job.files.find(file=>file.relativePath===relativePath);
              await this.files.putParts({name:relativePath,relativePath,...(entry.mimeType?{mimeType:entry.mimeType}:{})},readParts(entry.path),entry.bytes,check,async file=>{
                if(prior){if(prior.hash!==file.hash||prior.id!==file.id)throw new StoreError('Expanded original changed during recovery',409);}
                else{job.files.push(file);job.inputs.push({path:join(job.workspace,'inputs',relativePath),fileId:file.id});job.archive.files++;job.archive.bytes+=file.sizeBytes;job.archive.expandedFiles++;}
                // Same transaction as insert or dedup. Never leave an unowned
                // member between a cancelled expansion and job deletion.
                if(grant)await this.save(job);else await this.saveCreation(job);
              },{signal});
            };
            if(grant)await grant.commit(append);else await append();
            await yieldTurn();
          }
          job.expansion.completedIds.push(originalId);await save();
        }finally{await rm(output,{recursive:true,force:true});}
      }
      signal.throwIfAborted();delete job.expansion;job.status='queued';job.processingStatus='archived';job.blockedArchive=false;job.error=undefined;await save();
    }catch(error){
      if(grant)await this.store.assets.sweep();
      if(error instanceof ExecutionFailure&&error.category==='stale')return;
      job=await this.load(job.id);
      if(job.status==='cancelled')return;
      if(signal.aborted){if(!grant){job.status='cancelled';job.processingStatus='blocked';job.error=undefined;await save();}return;}
      job.status='failed';job.processingStatus='blocked';job.failurePhase='prepare';job.blockedArchive=error instanceof StoreError&&error.statusCode===422;job.error=`Original files were saved, but archive expansion failed: ${message(error)}`;job.warnings=[...job.warnings,job.error].slice(-200);
      try{await save();}catch(failure){if(!(failure instanceof ExecutionFailure&&failure.category==='stale'))throw failure;}
    }
    finally{await rm(join(job.workspace,'inputs'),{recursive:true,force:true});this.running.delete(job.id);}
  }
  async updateInstruction(id:string,instruction:string):Promise<ImportJob> {
    await this.ready;
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['import:'+id]);
      return this.editJob(id,instruction);
    });
  }
  private async editJob(id:string,instruction:string):Promise<ImportJob> {
    z.string().max(12000).parse(instruction);const job=await this.load(id);
    if(job.originalsPending||this.admitting.has(id)||this.hasActiveWorker(id)||await this.isScheduled(id)||job.progress.processed>0||job.status==='completed')throw new StoreError('This import can no longer be reanalyzed',409);
    job.preparationRevision=job.preparationRevision+1;job.instruction=instruction;if(instruction.trim())delete job.parserMode;job.status='queued';job.processingStatus='archived';job.failurePhase='prepare';job.preview=undefined;job.dispositions=undefined;job.reviewDecision=undefined;job.reviewGate=undefined;job.manifestHash=undefined;job.progress.total=0;job.error=undefined;await this.save(job);return await this.public(job);
  }
  private async materialize(input:{path:string;fileId:string},signal=this.lifetime.signal){
    privateDirectory(dirname(input.path));privateFile(input.path,true);
    const file=await open(input.path,constants.O_WRONLY|constants.O_TRUNC|constants.O_NOFOLLOW);
    try{await pipeline(this.files.stream(input.fileId,signal),file.createWriteStream());}finally{await file.close();}
  }
  private async hostMedia(job:InternalJob):Promise<ImportHostMedia[]>{
    const media=new Map((job.media??[]).map(item=>[item.fileId,item]));
    return await asyncMap(job.inputs.filter(input=>media.has(input.fileId)),async input=>({path:input.path,relativePath:(await this.files.get(input.fileId)).relativePath,mimeType:media.get(input.fileId)!.format.mimeType,contentAvailable:false,processing:'after_confirmation'}));
  }
  private async validateManifest(job:InternalJob,path:string,output:string,signal?:AbortSignal,expectedHash?:string,dispositions=false){return formatWork({kind:'manifest',workspace:job.workspace,path,output,inputs:await asyncMap(job.inputs,async input=>({...input,file:await this.files.get(input.fileId)})),hostAttachmentPaths:(await this.hostMedia(job)).map(item=>item.path),expectedHash,dispositions},signal);}
  private attempt(job:InternalJob,includeMedia=false):InternalJob {
    const parent=join(job.workspace,'attempts');privateDirectory(parent);
    const workspace=join(parent,randomUUID());privateDirectory(workspace);privateDirectory(join(workspace,'inputs'));
    const selected=new Set([...this.analysisInputs(job).map(item=>item.fileId),...(includeMedia?(job.media??[]).map(item=>item.fileId):[])]);
    return {...job,workspace,inputs:job.inputs.filter(input=>selected.has(input.fileId)).map(input=>({fileId:input.fileId,
      path:join(workspace,'inputs',archiveRelativePath(relative(join(job.workspace,'inputs'),input.path))) }))};
  }
  /** Parser output stays private to one worker until a fenced preview is published. */
  private async stagePrepared(job:InternalJob,attempt:InternalJob,path:string,signal?:AbortSignal){
    const mapping=new Map(attempt.inputs.map(input=>[input.path,job.inputs.find(original=>original.fileId===input.fileId)!.path]));
    const lines:string[]=[];
    for await(const record of this.validatedRecords(path,signal)){
      const canonical=(paths:string[])=>paths.map(value=>{const mapped=mapping.get(value);if(!mapped)throw new StoreError('Prepared record references an unknown input path',409);return mapped;});
      lines.push(JSON.stringify({...record,evidencePaths:canonical(record.evidencePaths),attachments:canonical(record.attachments)}));
    }
    const data=Buffer.from(lines.map(line=>line+'\n').join(''));
    if(data.length>32*1024*1024)throw new StoreError('Prepared manifest exceeds 32 MiB',413);
    const staged=join(job.workspace,`prepared-${randomUUID()}.tmp`);
    await writeFile(staged,data,{flag:'wx',mode:0o600});
    return {staged,hash:sha256(data)};
  }
  private async publishPrepared(job:InternalJob,grant:ExecutionGrant,staged:string){
    const path=join(job.workspace,'prepared.jsonl'),backup=join(job.workspace,`prepared-${randomUUID()}.bak`);
    let prior=false,published=false;
    try{await grant.commit(async ()=>{
      if(existsSync(path)){await rename(path,backup);prior=true;}
      await rename(staged,path);published=true;await this.save(job);
    });}
    catch(error){
      if(published)await rm(path,{force:true});
      if(prior)await rename(backup,path);
      throw error;
    }finally{await rm(staged,{force:true});if(!prior||published)await rm(backup,{force:true});}
  }
  private async phaseFailure(id:string,phase:'prepare'|'import',grant:ExecutionGrant,signal:AbortSignal|undefined,error:unknown):Promise<ImportJob> {
    if(signal?.aborted||error instanceof ExecutionFailure&&error.category==='stale')return await this.public(await this.load(id));
    if(error instanceof ProviderFailure&&error.details.category==='transient'&&(error.details.admissionWaiting===true||error.details.executionStarted===false&&error.details.code==='rate_limited')){
      await grant.commit(async ()=>{const job=await this.load(id);job.resourceWait=phase==='prepare'?'prepare':'commit';job.status=phase==='prepare'?'queued':'importing';job.processingStatus=phase==='prepare'?'archived':'saving';job.failurePhase=phase;job.error=undefined;await this.save(job);});
      throw error;
    }
    try{return await grant.commit(async ()=>{
      const job=await this.load(id);delete job.resourceWait;job.status=phase==='prepare'&&error instanceof Error&&error.name==='AgentNotConfiguredError'?'needs_configuration':'failed';
      job.processingStatus='blocked';job.failurePhase=phase;job.error=message(error);await this.save(job);return await this.public(job);
    });}catch(failure){if(failure instanceof ExecutionFailure&&failure.category==='stale')return await this.public(await this.load(id));throw failure;}
  }
  private async *validatedRecords(path:string,signal?:AbortSignal):AsyncGenerator<PreparedRecord>{
    const stream=(await open(path,constants.O_RDONLY|constants.O_NOFOLLOW)).createReadStream({autoClose:true,encoding:'utf8',highWaterMark:65536}),lines=createInterface({input:stream,crlfDelay:Infinity});
    try{for await(const line of lines){signal?.throwIfAborted();if(line.trim())yield JSON.parse(line) as PreparedRecord;}}finally{lines.close();stream.destroy();}
  }
  /** Format decoding only. No author, event time, intent or personal fact is inferred. */
  private async preparePlain(job:InternalJob,grant:ExecutionGrant,signal?:AbortSignal):Promise<ImportJob>{
    this.running.add(job.id);let attempt:InternalJob|undefined;
    try{
      await grant.commit(async ()=>{delete job.resourceWait;job.status='preparing';job.processingStatus='analyzing';job.failurePhase='prepare';job.error=undefined;job.preview=undefined;job.dispositions=undefined;job.reviewDecision=undefined;job.reviewGate=undefined;job.manifestHash=undefined;await this.save(job);});
      attempt=this.attempt(job);
      for(const input of attempt.inputs)await this.materialize(input,signal);
      const decoded=await formatWork({kind:'plain',inputs:await asyncMap(attempt.inputs,async input=>({path:input.path,file:await this.files.get(input.fileId)})),createdAt:job.createdAt,manifest:join(attempt.workspace,'prepared.jsonl')},signal);
      signal?.throwIfAborted();await grant.assert();
      const prepared=await this.stagePrepared(job,attempt,join(attempt.workspace,'prepared.jsonl'),signal);
      job.manifestHash=prepared.hash;job.summary='Source document text archived directly; author and original dates remain unspecified.';job.warnings=decoded.warnings;
      job.preview={count:decoded.count+(job.media?.length??0),samples:decoded.samples};job.progress.total=job.preview.count;job.status='awaiting_confirmation';job.processingStatus='preview_ready';
      job.dispositions=await this.dispositions(job,{counts:{parsed:attempt.inputs.length,attachment:0,container:0,excluded:0,unsupported:0},items:(await asyncMap(attempt.inputs,async input=>await this.files.get(input.fileId))).map(file=>({fileId:file.id,path:file.relativePath,status:'parsed',reason:'Deterministic document decoder; no attribution or original date inferred'}))});
      if(!job.preview.count){
        job.status='unsupported';job.processingStatus='blocked';job.summary=job.error='Original files are archived; no searchable text or media work was produced.';
        await this.publishPrepared(job,grant,prepared.staged);return await this.public(job);
      }
      job.reviewDecision=decoded.partial?
        {confidence:'low',ambiguous:false,requiresConfirmation:true,reason:'Document decoding reported incomplete coverage; review the available text before publishing.'}:
        {confidence:'high',ambiguous:false,requiresConfirmation:false,reason:'Deterministic document decoding preserved original text without inferred attribution or dates.'};
      if(job.media?.length)job.summary=moteText('已保留 {0} 个媒体原件，确认接入后按文件处理设置提取内容；当前尚未转写。',job.media.length)+' '+job.summary;
      // Full-coverage document decoders also report known fidelity limits (for
      // example DOCX page layout or unrecalculated XLSX formulas). Keep those
      // visible, but they do not make the extracted text ambiguous.
      job.reviewGate=reviewGate(job,job.reviewDecision);
      await this.publishPrepared(job,grant,prepared.staged);return await this.public(job);
    }catch(error){return await this.phaseFailure(job.id,'prepare',grant,signal,error);}
    finally{if(attempt)await rm(attempt.workspace,{recursive:true,force:true});this.running.delete(job.id);}
  }
  private async prepareNow(id:string,grant:ExecutionGrant,signal?:AbortSignal):Promise<ImportJob>{
    let job=await this.load(id);if(this.running.has(id))throw new StoreError('Import is already processing',409);
    if(job.expansion&&!job.blockedArchive){await grant.assert();await this.expand(job,grant,signal);job=await this.load(id);if(job.expansion)return await this.public(job);}
    if(job.blockedArchive)return await this.public(job);
    if(job.progress.processed>0||job.status==='completed')throw new StoreError('Saved records cannot be reanalyzed in the same job',409);
    if(this.runtime.fileStore&&!job.sourcePackId){
      await grant.commit(async ()=>{job.media=[];job.containerIds=[];job.excludedFiles=[];for(const file of job.files){const input={file,prefix:await this.prefix(file.id)};if(this.intake.container(input))job.containerIds.push(file.id);else{const format=this.intake.format(input);if(format?.excluded)job.excludedFiles.push({fileId:file.id,reason:format.reason});else if(format)job.media.push({fileId:file.id,format});}}await this.save(job);});
      const inputs=this.analysisInputs(job);
      if((!inputs.length&&(job.media?.length||job.excludedFiles?.length))||(job.processing==='automatic'&&!job.instruction.trim()&&await asyncEvery(inputs,async input=>/\.(txt|md|markdown|csv|tsv|json|jsonl|ndjson|yaml|yml|log|ics|pdf|docx|xlsx)$/i.test((await this.files.get(input.fileId)).name))))job.parserMode='plain';
    }
    if(job.parserMode==='plain')return await this.preparePlain(job,grant,signal);
    const pack=job.sourcePackId?this.runtime.sourcePacks?.get(job.sourcePackId):undefined;
    if(job.sourcePackId&&(!pack||pack.revision!==job.sourcePackRevision))return await grant.commit(async ()=>{job.status='needs_configuration';job.processingStatus='blocked';job.error='The pinned Python Source Pack is unavailable or has changed. Start a new import with the installed pack.';await this.save(job);return await this.public(job);});
    const prepare=pack?.prepare??this.runtime.prepare;
    if(!prepare)return await grant.commit(async ()=>{job.status='needs_configuration';job.processingStatus='blocked';job.error='Configure a model or trusted Python Source Pack to analyze the archived files.';await this.save(job);return await this.public(job);});
    this.running.add(id);const previous=job.summary||job.error?{summary:job.summary,error:job.error}:undefined;
    let attempt:InternalJob|undefined;
    try{
      await grant.commit(async ()=>{
        // Preserve archive warnings across attempts, while dropping parser warnings.
        job.archiveWarnings??=[...job.warnings];job.warnings=[...job.archiveWarnings];
        delete job.resourceWait;job.status='preparing';job.processingStatus='analyzing';job.error=undefined;job.preview=undefined;job.dispositions=undefined;job.reviewDecision=undefined;job.reviewGate=undefined;job.manifestHash=undefined;job.failurePhase='prepare';await this.save(job);
      });
      attempt=this.attempt(job,true);
      // Media paths identify retained attachments; only parser inputs receive readable copies.
      const analysisInputs=this.analysisInputs(attempt);
      for(const input of analysisInputs)await this.materialize(input,signal);
      // Fixed packs keep their parser contract. The owner's freeform note is
      // retained separately as capture-scoped context, not a parser override.
      const result=responseSchema.parse(await prepare({operationId:`import:${id}`,signal,workspace:attempt.workspace,inputPaths:analysisInputs.map(i=>i.path),hostMedia:await this.hostMedia(attempt),instruction:pack?'':job.instruction,previous}));
      signal?.throwIfAborted();await grant.assert();job.summary=result.summary;job.warnings=[...job.warnings,...(result.warnings??[])].slice(-200);
      const path=result.recordsPath??join(attempt.workspace,'records.jsonl');
      if(!existsSync(resolve(attempt.workspace,path)))return await grant.commit(async ()=>{job.status='unsupported';job.processingStatus='blocked';job.error='Original files are archived. No validated records were produced; revise the instructions or retry with a suitable parser.';await this.save(job);return await this.public(job);});
      const prepared=await this.validateManifest(attempt,path,join(attempt.workspace,'prepared.jsonl'),signal,undefined,true);signal?.throwIfAborted();await grant.assert();
      job.dispositions=await this.dispositions(job,prepared.dispositions);job.warnings=[...job.warnings,...prepared.warnings].slice(-200);
      job.preview={count:prepared.count+(job.media?.length??0),samples:prepared.samples};job.progress.total=job.preview.count;
      if(!prepared.count&&!job.media?.length)return await grant.commit(async ()=>{job.status='unsupported';job.processingStatus='blocked';job.error='Original files are archived. No validated records were produced; revise the instructions or retry with a suitable parser.';await this.save(job);return await this.public(job);});
      const canonical=await this.stagePrepared(job,attempt,join(attempt.workspace,'prepared.jsonl'),signal);
      job.manifestHash=canonical.hash;job.status='awaiting_confirmation';job.processingStatus='preview_ready';job.reviewDecision=result.reviewDecision;job.reviewGate=reviewGate(job,result.reviewDecision);
      await this.publishPrepared(job,grant,canonical.staged);return await this.public(job);
    }catch(error){return await this.phaseFailure(id,'prepare',grant,signal,error);}
    finally{if(attempt)await rm(attempt.workspace,{recursive:true,force:true});this.running.delete(id);}
  }
  private async confirmNow(id:string,grant:ExecutionGrant,signal?:AbortSignal):Promise<ImportJob>{
    const job=await this.load(id);if(this.running.has(id))throw new StoreError('Import is already processing',409);
    if(job.status==='completed')return await this.public(job);
    // Only the validated canonical commit handler calls this private entry.
    // Its durable confirmation survives an expired lease; recordsProcessed and
    // the same manifest retain the exact publication checkpoint. The public
    // confirm entry still requires a reviewed preview or its existing retry.
    if(job.status!=='awaiting_confirmation'&&!(['failed','cancelled','importing'].includes(job.status)&&job.failurePhase==='import'))throw new StoreError('Analyze and review a preview before confirming the import',409);
    this.running.add(id);
    const validated=join(job.workspace,'validated-'+randomUUID()+'.jsonl');
    try{
      await grant.commit(async ()=>{delete job.resourceWait;job.status='importing';job.processingStatus='saving';job.failurePhase='import';job.error=undefined;await this.save(job);});
      const path=join(job.workspace,'prepared.jsonl');if(!job.manifestHash)throw new StoreError('The preview changed; analyze the files again before importing',409);
      await this.validateManifest(job,path,validated,signal,job.manifestHash);signal?.throwIfAborted();await grant.assert();
      await grant.commit(async ()=>{
        await this.sources.register({id:job.sourceId,name:job.name,kind:'upload',deviceId:'mote-import',platform:'import',retention:'archive',enabled:true});
      });
      for(const media of job.media??[]){
        if(media.captureId)continue;
        signal?.throwIfAborted();await grant.assert();
        if(!this.intake.available(media.format)||!this.runtime.fileStore)throw new StoreError('The pinned media intake plugin is unavailable; restore it before retrying',409);
        const file=await this.files.get(media.fileId);
        const record=async (captureId:string,duplicate:boolean)=>{
          await grant.assert();await this.files.attach(captureId,[file.id]);media.captureId=captureId;
          await linkOperationParent(this.store,`import:${id}`,`file:${captureId}`);
          if(duplicate)job.progress.duplicates++;else{await this.annotations.setImportNote(captureId,job.instruction);job.progress.imported++;job.captureIds.push(captureId);}
          job.progress.processed++;await this.save(job);
        };
        const fileStore=this.runtime.fileStore;
        await grant.commit(async()=>{
          const ack=await fileStore.archivedRevision(file,job.sourceId,media.format.mimeType,job.createdAt,()=>grant.assert(),captureId=>record(captureId,false),media.format.mimeType.startsWith('image/')?job.imageProfileId:undefined);
          if(ack.duplicate)await record(ack.id,true);
        });
      }
      let index=-1;for await(const record of this.validatedRecords(validated,signal)){
        index++;if(index<(job.recordsProcessed))continue;signal?.throwIfAborted();await grant.assert();const fileIds=[...record.evidencePaths,...record.attachments].map(path=>job.inputs.find(input=>input.path===path)!.fileId);
        await grant.commit(()=>this.sources.upsert(job.sourceId,record.item,()=>grant.assert(),async result=>{
          await grant.assert();if(!result.duplicate&&job.imageProfileId){const nowIso=new Date().toISOString();await this.store.db.run("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'image_intake_override','1',$3,'{}',true,$4,$5) ON CONFLICT DO NOTHING",[`img_ovr:${result.id}`,result.id,job.imageProfileId,nowIso,nowIso]);}await this.files.attach(result.id,fileIds);
          await linkOperationParent(this.store,`import:${id}`,`capture:${result.id}`);await linkOperationParent(this.store,`import:${id}`,`file:${result.id}`);
          if(result.duplicate)job.progress.duplicates++;else{await this.annotations.setImportNote(result.id,job.instruction);job.progress.imported++;job.captureIds.push(result.id);}
          job.recordsProcessed=index+1;job.progress.processed=job.recordsProcessed+(job.media?.filter(item=>item.captureId).length??0);await this.save(job);
        }));
      }
      if(this.runtime.onImported&&job.captureIds.length&&!job.memoryNotified){
        await grant.assert();const result=await this.runtime.onImported([...job.captureIds],job.id);
        await grant.commit(async ()=>{job.memoryJobId=result.memoryJobId;if(result.memoryJobId)await linkOperationParent(this.store,`import:${id}`,`memory:${result.memoryJobId}`);job.memoryNotified=true;await this.save(job);});
      }
      return await grant.commit(async ()=>{job.status='completed';job.processingStatus='saved';await this.save(job);return await this.public(job);});
    }catch(error){return await this.phaseFailure(id,'import',grant,signal,error);}
    finally{await rm(validated,{force:true});this.running.delete(id);}
  }
  private phaseId(job:InternalJob,phase:'prepare'|'commit'){
    // Expansion may append files while a prepare lease is active. Its source ID and
    // preparation revision stay fixed; a new reviewed preview always changes the commit ID.
    // Decoder selection is derived during preparation and cannot change the
    // generation of its own active lease. User edits increment preparationRevision.
    return sha256(JSON.stringify([`import:${job.id}`,phase,phase==='prepare'?[job.preparationRevision,job.sourceId,job.instruction,job.sourcePackId,job.sourcePackRevision]:[job.preparationRevision,job.manifestHash]]));
  }
  private async admitPhase(job:InternalJob,phase:'prepare'|'commit',state:ExecutionStep['state']='waiting',error?:string){
    const id=this.phaseId(job,phase);return await this.executor.enqueue(`import:${job.id}`,`imports.${phase}`,{jobId:job.id,phase},{id,generation:{slot:phase,version:id},initial:{state,attempts:['running','succeeded','failed'].includes(state)?1:0,availableAt:0,error},...(phase==='commit'?{dependencies:[this.phaseId(job,'prepare')]}:{})});
  }
  private async restoreOperation(job:InternalJob){
    for(const row of await this.store.db.all<{id:string}>("SELECT id FROM jobs WHERE kind IN ('imports.prepare','imports.commit') AND (input->>'jobId')=$1 AND state='running'",[job.id]))if(!this.executor.isActiveStep(String(row.id)))await this.executor.fail(String(row.id),'interrupted');
    const state=job.status==='awaiting_confirmation'||job.status==='completed'||job.failurePhase==='import'?'succeeded':job.status==='cancelled'?'cancelled':job.status==='failed'?'failed':'blocked';
    await this.admitPhase(job,'prepare',state,state==='blocked'?(job.status==='needs_configuration'?'model_unconfigured':job.status==='unsupported'?'unsupported_format':'awaiting_activation'):state==='failed'?'import_failed':undefined);
    if(job.status==='awaiting_confirmation'||job.status==='completed'||job.failurePhase==='import')await this.admitPhase(job,'commit',job.status==='completed'?'succeeded':job.status==='cancelled'?'cancelled':job.status==='failed'?'failed':'blocked',job.status==='failed'?'import_failed':job.status==='completed'?undefined:'awaiting_confirmation');
    for(const id of job.captureIds){await linkOperationParent(this.store,`import:${job.id}`,`capture:${id}`);await linkOperationParent(this.store,`import:${job.id}`,`file:${id}`);}
    for(const item of job.media??[])if(item.captureId)await linkOperationParent(this.store,`import:${job.id}`,`file:${item.captureId}`);
    if(job.memoryJobId)await linkOperationParent(this.store,`import:${job.id}`,`memory:${job.memoryJobId}`);
  }
  private notifySettled(step:ExecutionStep){
    if(['waiting','running'].includes(step.state))return;
    this.store.db.afterCommit(()=>{
      const waiters=this.phaseWaiters.get(step.id);
      this.phaseWaiters.delete(step.id);
      for(const resolve of waiters??[])resolve();
    });
  }
  private async projectPhase(step:ExecutionStep){
    const id=String(step.input.jobId),job=await this.load(id);job.operationId=`import:${id}`;
    if(job.workspace!==join(this.directory,id)||step.id!==this.phaseId(job,step.input.phase as 'prepare'|'commit')){
      // A late projection from an obsolete preview cannot overwrite its successor.
      this.notifySettled(step);
      return;
    }
    const status=step.state==='waiting'?(step.error&&step.availableAt>Date.now()?'retry_wait':'queued'):step.state==='succeeded'?'completed':step.state==='superseded'?'superseded':step.state;
    job.execution=executionEnvelope({status,attempts:step.attempts,errorCode:step.error,availableAt:step.availableAt});
    if(this.executor.closed&&step.state==='waiting'&&!job.resourceWait){await this.executor.fail(step.id,'interrupted');return;}
    if(step.state==='cancelled'||(['failed','stale'].includes(step.state)&&!['failed','unsupported','needs_configuration'].includes(job.status))){job.status=step.state==='cancelled'?'cancelled':'failed';job.processingStatus='blocked';job.error=step.state==='cancelled'?undefined:step.error==='interrupted'?'The server stopped during processing. Retry to resume.':'Import processing did not complete. Retry to resume.';}
    if(!['waiting','running'].includes(step.state)&&job.resourceWait===step.input.phase)delete job.resourceWait;
    await this.save(job);
    this.notifySettled(step);
  }
  private async runPhase(id:string,request:'prepare'|'commit'|'retry',ownerRetry=false):Promise<ImportJob>{
    if(this.closed)throw new StoreError('Import feature is closed',503);
    if(this.admitting.has(id))throw new StoreError('Import is already processing',409);
    const admission=this.ready.then(()=>this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['import:'+id]);
      const assertOpen=()=>{if(this.closed)throw new StoreError('Import feature is closed',503);};
      assertOpen();
      tx.assertAtCommit(assertOpen);
      const job=await this.load(id);
      const phase:'prepare'|'commit'=request==='retry'?(job.failurePhase==='import'?'commit':'prepare'):request;
      if(job.status==='cancelled'&&!ownerRetry||phase==='commit'&&job.status==='completed')return;
      const scheduled=await this.isScheduled(id);
      if(job.resourceWait===phase&&scheduled)return;
      if(this.running.has(id)||scheduled)throw new StoreError('Import is already processing',409);
      if(job.originalsPending)throw new StoreError(job.status==='cancelled'
        ?'Archiving stopped before all originals were saved. Upload the complete input again.'
        :'Originals are still being archived',409);
      if(phase==='prepare'){
        if(job.progress.processed>0||job.status==='completed')throw new StoreError('Saved records cannot be reanalyzed in the same job',409);
      }else if(job.status!=='awaiting_confirmation'&&!(['failed','cancelled'].includes(job.status)&&job.failurePhase==='import')&&!(job.status==='importing'&&job.resourceWait==='commit')){
        throw new StoreError('Analyze and review a preview before confirming the import',409);
      }
      const stepId=await this.admitPhase(job,phase),step=(await this.executor.get(stepId))!;
      if(step.state==='succeeded')return;
      // Creation/restoration can establish a blocked step before the owner starts
      // it. Bind that exact step before making it runnable, so the shared executor
      // restores the owner's authority instead of inheriting a scheduler context.
      await this.runtime.bindPhaseAuthority?.(step,ownerRetry);
      if(ownerRetry){
        const current=await this.load(id);
        if(['failed','cancelled','unsupported','needs_configuration'].includes(current.status)){
          current.status=phase==='prepare'?'queued':'importing';current.processingStatus=phase==='prepare'?'archived':'saving';current.error=undefined;await this.save(current);
        }
      }
      if(step.state!=='running')await this.executor.retry(stepId,ownerRetry);
      return {stepId,phase};
    }));
    this.admitting.set(id,admission);
    let admitted:Awaited<typeof admission>;
    try{admitted=await admission;}
    finally{this.admitting.delete(id);}
    const result=admitted?await this.awaitPhase(id,admitted.stepId):await this.get(id);
    if((admitted?.phase??request)!=='commit'&&result.status==='awaiting_confirmation'&&result.reviewGate?.decision==='automatic')return this.confirm(id);
    return result;
  }
  private async awaitPhase(id:string,stepId:string){
    let resolveDone!:()=>void;
    const done=new Promise<void>(resolve=>{resolveDone=resolve;let waiters=this.phaseWaiters.get(stepId);if(!waiters){waiters=new Set();this.phaseWaiters.set(stepId,waiters);}waiters.add(resolve);});
    try{
      // A concurrent worker may have settled between admission and registration.
      const current=await this.executor.get(stepId);
      if(!current||!['running','waiting'].includes(current.state))return this.get(id);
      // Observe failure persistence too: a second error must reject this caller,
      // not become an unhandled rejection while its phase waiter hangs forever.
      const scheduled=this.executor.tick().then(()=>done,async ()=>{await this.executor.fail(stepId,'import_failed');return done;});
      await Promise.race([done,scheduled]);await this.executor.drain([stepId]);return await this.public(await this.load(id));
    }finally{const waiters=this.phaseWaiters.get(stepId);waiters?.delete(resolveDone);if(!waiters?.size)this.phaseWaiters.delete(stepId);}
  }
  prepare(id:string,resumeCancelled=false){return this.runPhase(id,'prepare',resumeCancelled);}
  confirm(id:string,resumeCancelled=false){return this.runPhase(id,'commit',resumeCancelled);}
  async cancel(id:string):Promise<ImportJob> {
    await this.ready;
    return this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['import:'+id]);
      const cancelled=await this.cancelJob(id);
      const controller=this.expanding.get(id);
      if(controller&&cancelled.status==='cancelled')tx.afterCommit(()=>controller.abort());
      return cancelled;
    });
  }
  private async cancelJob(id:string):Promise<ImportJob> {
    const job=await this.load(id);
    // Completed records are durable; a late cancel must not undo their commit.
    if(job.status==='completed'||job.status==='cancelled')return await this.public(job);
    if(!['queued','preparing','importing'].includes(job.status))throw new StoreError('Only an active import can be cancelled',409);
    const steps=await this.store.db.all<{id:string}>("SELECT id FROM jobs WHERE kind IN ('imports.prepare','imports.commit') AND (input->>'jobId')=$1 AND state IN ('waiting','running','blocked')",[id]);
    if(!steps.length){const phase=job.failurePhase==='import'?'commit':'prepare';steps.push({id:await this.admitPhase(job,phase,'blocked','awaiting_activation')});}
    for(const step of steps)await this.executor.cancel(String(step.id));
    const current=await this.load(id);if(current.status==='completed')return this.public(current);current.status='cancelled';current.processingStatus='blocked';current.error=undefined;await this.save(current);
    return await this.public(current);
  }
  async needsReupload(id:string){
    await this.ready;
    return Boolean((await this.load(id)).originalsPending);
  }
  retry(id:string){return this.runPhase(id,'retry',true);}
  stop(){
    if(this.closing)return this.closing;this.closed=true;this.lifetime.abort();
    this.closing=this.finishStop();return this.closing;
  }
  private async finishStop(){
    await this.ready;
    // Admission can be in the middle of COMMIT when the owner stops. Discover
    // durable work only after every submission has committed or rolled back.
    await Promise.allSettled(this.admitting.values());
    // A blocked preview awaits the owner. Shutting down its worker is not an
    // owner cancellation, and must not change the durable import decision.
    const ids=(await this.store.db.all("SELECT e.id FROM jobs e JOIN runtime_state j ON j.key='import_job:'||(e.input->>'jobId') WHERE e.kind IN ('imports.prepare','imports.commit') AND e.state IN ('waiting','running')")).map(row=>String(row.id));
    for(const id of ids){const step=(await this.executor.get(id))!,job=await this.load(String(step.input.jobId));if(this.executor.closed&&step.state==='waiting'&&job.resourceWait){const waiters=this.phaseWaiters.get(id);this.phaseWaiters.delete(id);for(const resolve of waiters??[])resolve();continue;}if(this.executor.closed){if(['waiting','running'].includes(step.state))await this.executor.fail(id,'interrupted');}else await this.executor.cancel(id);}
    try{await Promise.all(this.unregister.splice(0).map(unregister=>unregister()));await this.executor.drain(ids);await Promise.allSettled([...this.creationJobs]);}finally{if(this.ownsExecutor)await this.executor.close();}
  }
  async delete(id:string){
    await this.ready;
    return await this.store.db.transaction(async tx=>{
      await lockEvidence(tx,['import:'+id,'import:deletion']);
      return await this.deleteJob(id);
    });
  }
  private async deleteJob(id:string){
    const job=await this.load(id);if(job.originalsPending&&!['failed','cancelled'].includes(job.status)||this.admitting.has(id)||this.hasActiveWorker(id)||await this.isScheduled(id)||job.status==='preparing'||job.status==='importing')throw new StoreError('Wait for this import to stop before deleting it',409);
    const retainedSharedSource=Boolean(await this.store.db.get(`SELECT FROM runtime_state
      WHERE starts_with(key,'import_job:') AND key!=$1 AND value::jsonb->>'sourceId'=$2 LIMIT 1`,[importJobKey(id),job.sourceId]));
    let captures=0;
    if(!retainedSharedSource){
      const records=await this.store.db.all("SELECT content_text AS capture_id FROM connector_sync_state WHERE kind='source_version' AND item_id=$1",[job.sourceId]) as {capture_id:string}[];
      for(const record of records)captures+=(await this.store.delete(record.capture_id)).deleted;
      await this.store.db.transaction(async db=>{
        await this.store.revokeReleasedMemory({sourceId:job.sourceId});
        await db.run("DELETE FROM connector_sync_state WHERE kind='source_head' AND item_id=$1",[job.sourceId]);
        await this.sources.deleteSource(job.sourceId);
        await db.run("DELETE FROM evidence_links WHERE target_type='source' AND target_id=$1",[job.sourceId]);
      });
    }
    await removeOperationMembership(this.store,`import:${id}`);
    await this.store.db.run('DELETE FROM runtime_state WHERE key=$1',[importJobKey(id)]);this.store.db.afterCommit(()=>rm(job.workspace,{recursive:true,force:true}));
    const removed=await this.files.removeUnreferenced(job.files.map(file=>file.id));
    return {deleted:true,captures,files:removed.files,bytes:removed.bytes,retainedSharedSource};
  }
}

const fileIdentity=(info:import('node:fs').BigIntStats)=>[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].join(':');
async function* readParts(path:string,expected?:string){
 const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
 const check=async()=>{
   const info=await file.stat({bigint:true});
   if(!info.isFile()||expected&&(fileIdentity(info)!==expected||await realpath(path)!==path))throw new StoreError('Original file changed during import',409);
 };
 try{
   await check();
   for await(const chunk of file.createReadStream({autoClose:false,highWaterMark:4*1024*1024}))yield chunk;
   await check();
 }finally{await file.close();}
}
