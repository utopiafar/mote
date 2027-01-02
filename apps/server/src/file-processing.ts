import {asyncMap,asyncFind,asyncSome,asyncFilter,asyncFlatMap} from './async-collections.js';
import {modelPrompt} from './model-prompt.js';
import {fileDiarizationOptionsSchema,queryScopeSchema,type FileDiarizationOptions,type FileRevision,type QueryScope} from '@mote/shared';
import {invalidateRetiredFileEvidence} from './evidence-dependencies.js';
import {fileSummaryInputFingerprint,fileSummaryTranscriptFingerprint,invalidateFileSummary} from './file-summary-lineage.js';
import {writeFileTranscriptChunks} from './file-transcript-chunks.js';
import {DOCUMENT_MIME_TYPES} from './document-decoder.js';
import type {ModelSettings} from '@mote/shared/models';
import type {ModelAgentIdentity} from './model-agent.js';
import {fileConfiguration,processorContract,processorSettingsFingerprint} from './file-configuration.js';
import {fileExtractionInput,readFileExtractionCache} from './file-extraction-cache.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {ExecutionEngine,ExecutionFailure,type ExecutionGrant,type ExecutionStep} from './execution-engine.js';
import {failureContext} from './execution-failures.js';
import {EXECUTION_POLICIES,type ExecutionPolicy} from './execution-policy.js';
import {ProcessorAdmission,PROCESSOR_BUSY_RECHECK_MS} from './processor-admission.js';
import { moteText } from './i18n.js';
import {ServerDiagnostics,type Operation,type EventFields} from './diagnostics.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {ProviderFailure,fileProcessingSchema,transcriptSchema,diarizationSchema,type AttributionContext,type CaptureRecord,type FileProcessingSettings,type Transcript,type Diarization,filePolicySchema,fileTypePattern,type FilePolicy,type ProcessingService} from '@mote/shared';
import type {ContextRecord,QueryInput} from '@mote/agent';
import type {Plugin} from '@deepseek-ai/cordis';
import type {HostScope} from './runtime-scope.js';
import {FileStore} from './files.js';
import {StoreError,sha256,type EvidenceStore} from './evidence-store.js';
import {FileProcessorRuntime,isLoopback,mediaModelConnection,type FileProcessor,type TranscriptionProvider,type ProcessorInput,type MediaRequestIdentity} from './file-processors.js';
import {MediaExecutionCalls,isMediaInterruption,readMediaExecutionFact,eraseMediaExecutionFact,type MediaExecutionCall,type MediaStage} from './plugins/media-execution-facts.js';
import {MEDIA_CATALOG,mediaModelIdentities,type MediaAssets} from './media-assets.js';
import type {MediaPreparation} from './media-preparation.js';
import {fileAttachmentAvailable} from './file-attachments.js';
import {visibleCaptureSql} from './file-access.js';
import {withinEvidenceScope} from './evidence-reader.js';
import {TaskRecords} from './task-records.js';
import {alignDialogue,applySemanticGroups,turnGroupingPrompt} from './file-dialogue.js';
import {defaultFileRecipe,defaultFileOutput,type FileRecipeContext,type FileDialogueCleanup} from './file-recipes.js';
import {FUNASR_PINS,funasrIdentitySchema,funasrTranscriptOutput,funasrDialogueOutput,parseFunasrResponse,parseFunasrArchive,projectFunasrDiarization,type FunasrAudioQuality,type FunasrDiarizationResult} from './funasr-contract.js';
import {FunasrWorkerFailure} from './funasr-client.js';
import {parseCallRecordingFilename} from '@mote/shared';
export {HttpTranscriptionProvider,type TranscriptionProvider} from './file-processors.js';

import type {ConfigService} from './config-service.js';
import {processingConfigDomain} from './config.js';
import {processingConfigurationSchema,defaultProcessingConfiguration,type ProcessingConfiguration} from './processing-configuration.js';
import {isDeepStrictEqual} from 'node:util';
import {extractTranscriptText,isCaptureShadowed,mapFileArtifactKindToOutputKind} from './ingest-adapters.js';
import {recordActionChunkChangesForArtifacts,writeChanges,lockEvidence} from './pg-evidence.js';
import type {PgDatabase} from './pg-database.js';
const recordUpsertChange=async (db:PgDatabase,id:string)=>await db.transaction(async tx=>await writeChanges(tx,[id],'upsert'));
import {IngestPipeline} from './ingest-pipeline.js';
import {fileJobId,fileVersionId} from './unified-storage.js';
import {effectiveProcessorParameters} from './file-processors.js';
import {mediaRuntimeSettings,type MediaRuntimeSettings} from './media-configuration.js';
import {BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS,type ModelConnection} from './background-model-authorization.js';
import type {ModelProcessingAuthority,ModelProcessingRequest} from './model-processing-authority.js';
import {agentModelConnection} from './model-authorization-host.js';

import {acceptsType,createDefaultFilePolicy,publicFilePolicy,parseFilePolicy,selectFilePolicy,effectiveFileSettings,type AppliedFilePolicy} from './file-policy.js';

type Saved={revision:string;settings:FileProcessingSettings;policy:FilePolicy};
type Job={capture_id:string;state:string;stage:string;attempts:number;summary_state:string;policy_json:string|null;reuse_allowed:number};
const FJ_COLS="item_id AS capture_id,revision AS state,(metadata_json#>>'{stage}') AS stage,CAST(COALESCE((metadata_json#>>'{attempts}'),'0') AS BIGINT) AS attempts,CAST(COALESCE((metadata_json#>>'{available_at}'),'0') AS BIGINT) AS available_at,(metadata_json#>>'{error}') AS error,(metadata_json#>>'{config_revision}') AS config_revision,content_text AS summary_state,(metadata_json#>>'{policy_json}') AS policy_json,current AS auto_eligible,CAST(COALESCE((metadata_json#>>'{reuse_allowed}'),'1') AS INTEGER) AS reuse_allowed";
type Step={fingerprint:string;state:string;artifact_id:string|null;attempts:number};
type InvokeProcessor=(processor:FileProcessor,input:ProcessorInput)=>Promise<unknown>;
type ProcessorTask<T>=(signal:AbortSignal,request:MediaRequestIdentity|undefined,invoke:InvokeProcessor)=>Promise<T>;
const invokeProcessor:InvokeProcessor=(processor,input)=>processor.process(input);
type MaintenanceAccess=(ids:readonly string[],scope:QueryScope)=>void|Promise<void>;
type MaintenancePreview={revision:string;expires:number;scope:QueryScope;items:{id:string;fingerprint:string;requiresOriginal:boolean}[]};
const transcriptCoverage=(transcript:Transcript)=>transcript.extraction
  ?transcript.extraction.status==='ready'?'full':transcript.segments.length?'partial':'none'
  :transcript.coverage??'full';
const parseSemanticGrouping=(transcript:Transcript,answer:string)=>applySemanticGroups(transcript,z.object({groups:z.array(z.array(z.number().int().nonnegative()).min(1)).max(200)}).strict().parse(JSON.parse(answer.trim().replace(/^```(?:json)?\s*\n?/,'').replace(/\n?```$/,''))).groups);
/** Files above this byte threshold (~5+ min compressed audio) are routed to the
 * long-audio lane so short recordings are never head-of-line blocked. */
export const AUDIO_FAST_LANE_MAX_BYTES=5*1024*1024;
export interface QueuedFileJobCandidate {
  readonly captureId:string;
  readonly state:string;
  readonly mimeType?:string;
  readonly sizeBytes:number;
}
export async function selectDualLaneFileJobs(db:EvidenceStore['db'],nowMs=Date.now()):Promise<QueuedFileJobCandidate[]>{
  const fastRows=await db.all(`SELECT capture_id,state,size_bytes,mime_type FROM (
    SELECT j.work_seq AS row_id,j.item_id AS capture_id,j.revision AS state,
      COALESCE(CAST((v.metadata_json#>>'{manifest,sizeBytes}') AS BIGINT),0) AS size_bytes,
      (v.metadata_json#>>'{manifest,item,mimeType}') AS mime_type
    FROM pipeline_work_queue j JOIN file_control_state v ON v.id='fv:'||j.item_id AND v.kind='file_version'
    WHERE j.kind='file_job' AND j.current=true AND j.revision='waiting' AND CAST(COALESCE((j.metadata_json#>>'{available_at}'),'0') AS BIGINT)<=$1
      AND NOT (COALESCE((v.metadata_json#>>'{manifest,item,mimeType}'),'') LIKE 'audio/%'
        AND COALESCE(CAST((v.metadata_json#>>'{manifest,sizeBytes}') AS BIGINT),0)>$2)
    UNION ALL
    SELECT j.work_seq AS row_id,j.item_id AS capture_id,j.revision AS state,
      COALESCE(CAST((v.metadata_json#>>'{manifest,sizeBytes}') AS BIGINT),0) AS size_bytes,
      (v.metadata_json#>>'{manifest,item,mimeType}') AS mime_type
    FROM pipeline_work_queue j JOIN file_control_state v ON v.id='fv:'||j.item_id AND v.kind='file_version'
    WHERE j.kind='file_job' AND j.current=true AND j.revision='succeeded' AND j.content_text='waiting' AND CAST(COALESCE((j.metadata_json#>>'{available_at}'),'0') AS BIGINT)<=$3
  ) ORDER BY row_id LIMIT 80`,[nowMs,AUDIO_FAST_LANE_MAX_BYTES,nowMs]) as {capture_id:string;state:string;size_bytes:number;mime_type:string|null}[];
  const longRows=await db.all(`SELECT j.item_id AS capture_id,j.revision AS state,
    COALESCE(CAST((v.metadata_json#>>'{manifest,sizeBytes}') AS BIGINT),0) AS size_bytes,
    (v.metadata_json#>>'{manifest,item,mimeType}') AS mime_type
    FROM pipeline_work_queue j JOIN file_control_state v ON v.id='fv:'||j.item_id AND v.kind='file_version'
    WHERE j.kind='file_job' AND j.current=true AND j.revision='waiting' AND CAST(COALESCE((j.metadata_json#>>'{available_at}'),'0') AS BIGINT)<=$1
      AND COALESCE((v.metadata_json#>>'{manifest,item,mimeType}'),'') LIKE 'audio/%'
      AND COALESCE(CAST((v.metadata_json#>>'{manifest,sizeBytes}') AS BIGINT),0)>$2
    ORDER BY j.work_seq LIMIT 20`,[nowMs,AUDIO_FAST_LANE_MAX_BYTES]) as {capture_id:string;state:string;size_bytes:number;mime_type:string|null}[];
  return [...fastRows,...longRows].map(job=>({
    captureId:String(job.capture_id),state:String(job.state),sizeBytes:Number(job.size_bytes??0),mimeType:job.mime_type??undefined,
  }));
}
/** Dual-lane job ordering: prioritizes non-audio & short audio (<=5 MB),
 * interleaving 1 long audio every `longLaneQuota` fast-lane jobs to prevent starvation. */
export function orderFileJobsDualLane<T extends QueuedFileJobCandidate>(
  jobs:readonly T[],
  options?:{longAudioBytes?:number;longLaneQuota?:number},
):T[] {
  const threshold=options?.longAudioBytes??AUDIO_FAST_LANE_MAX_BYTES;
  const quota=Math.max(1,options?.longLaneQuota??4);
  const fast:T[]=[],longAudio:T[]=[];
  for(const job of jobs){
    const isLongAudio=Boolean(job.mimeType?.startsWith('audio/')&&job.sizeBytes>threshold&&job.state!=='succeeded');
    if(isLongAudio)longAudio.push(job);
    else fast.push(job);
  }
  if(!longAudio.length)return fast;
  if(!fast.length)return longAudio;
  const ordered:T[]=[];
  let fi=0,li=0;
  while(fi<fast.length||li<longAudio.length){
    for(let count=0;count<quota&&fi<fast.length;count++)ordered.push(fast[fi++]);
    if(li<longAudio.length)ordered.push(longAudio[li++]);
  }
  return ordered;
}
export type FileRefinementOutput={transcript:Transcript;unrefinedTranscript:Transcript;edits:{segmentIndex:number;from:string;to:string;reason:string}[];gateDecision:string;auxiliaryEngine?:string;provenance?:Record<string,unknown>};
export type FileAnalysisOptions={responseMode?:QueryInput['responseMode'];structuredAnswer?:QueryInput['structuredAnswer'];reviewAuthority?:()=>void|Promise<void>};
export type FileAnalysis=(records:ContextRecord[],prompt:string,settings:FileProcessingSettings&{analysisModel?:ProcessingService;modelSnapshot?:ModelSettings;modelIdentity?:ModelAgentIdentity},signal?:AbortSignal,host?:{operationId:string;jobId:string;requestId:string},validateOutput?:QueryInput['validateOutput'],options?:FileAnalysisOptions)=>Promise<{answer:string;citations:{id:string}[]}>;
export type SummarizeFiles=(records:ContextRecord[],signal?:AbortSignal)=>Promise<{answer:string;citations:{id:string}[]}>;
export class FileProcessing {
  imageControl?:Pick<import('./image-processing.js').ImageProcessing,'owns'|'settings'|'prepare'|'tick'|'retry'|'cancel'|'cancellation'|'configurationChanged'|'mediaCallCurrent'>;
  onHotwordCaptured?:(entry:{term:string;alias?:string})=>void|Promise<void>;
  private saved:Saved;private readonly media:MediaRuntimeSettings;readonly engine:ExecutionEngine;private owned:boolean;
  private execution=new AsyncLocalStorage<{step:ExecutionStep;signal:AbortSignal;grant:ExecutionGrant;failedPublication?:string}>();
  private abort=new AbortController();private stopping=false;
  private activeProcessorCalls=new Set<string>();private manualCancellation=false;
  private processorWaitMap=new Map<string,{resource_key:string;capture_id:string;token:string;state:'running'|'unknown'}>();
  private readonly processorAdmission:ProcessorAdmission;
  readonly mediaCalls:MediaExecutionCalls;
  private mediaReconciliations=new Map<string,Promise<void>>();
  private mediaLastProbe=new Map<string,number>();
  private programRuns=new Map<string,number>();
  private closing?:Promise<void>;
  private physicalTasks=new Set<Promise<unknown>>();
  private retirement?:Promise<void>;
  private reconciledEpoch?:string;private reconciledMembershipKey?:string;private membershipVersion=0;private configurationEpoch?:string;private configurationCache=new Map<string,{fingerprint:string;receipt:Record<string,unknown>}>();
  readonly runtime:FileProcessorRuntime;
  private unregister:Array<()=>Promise<void>>=[];
  constructor(scope:HostScope,readonly files:FileStore,provider?:TranscriptionProvider,private summarize?:SummarizeFiles,private options:{modelAuthority?:ModelProcessingAuthority;executor?:ExecutionEngine;contextProcessors?:import('./processing-runtime.js').ContextProcessorRegistry;plugins?:Plugin[];modules?:string[];extraPorts?:Record<string,unknown>;builtinContributions?:boolean;dialogueCleanup?:FileDialogueCleanup;analyze?:FileAnalysis;analysisSnapshot?:(settings:Parameters<FileAnalysis>[2])=>{settings:ModelSettings;identity:ModelAgentIdentity};analysisRevision?:()=>number;diagnostics?:ServerDiagnostics;mediaAssets?:MediaAssets;mediaPreparation?:Pick<MediaPreparation,'preparing'>;media?:Partial<MediaRuntimeSettings>;configService?:ConfigService;configuration?:ProcessingConfiguration;contextForEvidence?:(record:CaptureRecord)=>AttributionContext|Promise<AttributionContext>;hotwordsForFile?:(file:{id:string;title:string;mimeType:string;sourceId:string})=>readonly string[]|Promise<readonly string[]>;onDiarizationCommitted?:(event:{captureId:string;artifactId:string;title:string;sourceId:string;diarization:FunasrDiarizationResult;dialogueArtifactId?:string})=>void|Promise<void>;refineTranscript?:(context:{captureId:string;artifactId:string;title:string;sourceId:string;transcript:Transcript;audioQuality?:FunasrAudioQuality;signal:AbortSignal;settings:FileProcessingSettings;analyze?:FileAnalysis;readOriginal:()=>AsyncIterable<Buffer>;mimeType:string;sizeBytes:number})=>Promise<FileRefinementOutput|null>}={}){
    this.media=mediaRuntimeSettings(options.media);
    this.processorAdmission=new ProcessorAdmission(files.store);
    this.mediaCalls=new MediaExecutionCalls(files.store);
    this.runtime=new FileProcessorRuntime(provider,options.plugins,options.modules,options.contextProcessors,scope,{builtinContributions:options.builtinContributions,dialogueCleanup:options.dialogueCleanup,extraPorts:options.extraPorts});
    const initial=options.configService?.current(processingConfigDomain)??processingConfigurationSchema.parse(options.configuration??defaultProcessingConfiguration(this.media));
    this.saved={revision:options.configService?String(options.configService.revision):'initial',...initial};
    this.engine=options.executor??new ExecutionEngine(files.store);this.owned=!options.executor;
    files.validateProcessingProfile=input=>{
      const mime=input.item.mimeType??'application/octet-stream';
      const {profile}=selectFilePolicy(this.saved.policy,input.sourceId,mime,this.saved.revision,input.processingProfileId);
      if(profile.processorId==='archive')return;
      const processor=this.runtime.registry.get(profile.processorId);
      if(processor.stage!=='extract'||!acceptsType(processor.mediaTypes,mime))throw new StoreError('File processing profile does not support this MIME type',400);
    };
    files.processingReceiptCurrent=async (input,phase)=>await this.validInput(input,phase);
    files.snapshotInputResupplied=async id=>{if(this.closing||this.stopping)return;const image=this.imageControl;if(image&&await image.owns(id))await image.prepare();else await this.enqueue(id,'pipeline');};
    options.configService?.setHandler(processingConfigDomain,async next=>{
      await this.runtime.ready;
      // Private YAML is a complete candidate, not a masked public form. Omission
      // removes credentials, and registry defaults must not mutate its effective value.
      const value={settings:next.settings,policy:parseFilePolicy(next.policy,this.saved.policy,this.runtime.registry,{preserveCredentials:false,applyParameterDefaults:false})};
      const previous=structuredClone(this.saved),before=await this.pendingFingerprints(),revision=String(options.configService!.revision+1);
      // A later plugin may await or fail in apply. Publish the runtime snapshot
      // at the shared commit barrier and persist its intake projection in complete.
      return {apply:()=>{},publish:()=>this.publishConfiguration(value,revision),rollback:()=>this.publishConfiguration(previous,previous.revision),complete:async ()=>await this.completeConfiguration(before)};
    });
    for(const phase of ['pipeline','summary'] as const)this.unregister.push(this.engine.register({kind:'files.'+phase,pool:'files.'+phase,concurrency:()=>1,policy:EXECUTION_POLICIES.orchestration,
      resourceKeys:async step=>{const hash=phase==='pipeline'&&(await files.store.db.get("SELECT NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id=$1 AND kind='file_version'",[fileVersionId(String(step.input.captureId))]))?.object_hash;return hash?['file-extraction:'+sha256(JSON.stringify([hash,step.input.revision]))]:[];},
      validate:async step=>await this.validStep(step,phase),
      admit:async step=>await this.admit(String(step.input.captureId),phase),
      execute:async (step,signal,grant)=>{const run=async ()=>{
        const id=String(step.input.captureId),{processorId,applied,effective}=await this.executionSettings(id,phase),processor=this.runtime.registry.get(processorId);
        const connection=phase==='pipeline'?this.mediaConnection(processor,applied,effective):undefined;
        const execute=async(authorizedSignal:AbortSignal):Promise<unknown>=>await this.execution.run({step,signal:authorizedSignal,grant},async ()=>phase==='pipeline'?await this.runFile(step,authorizedSignal):await this.runSummary(step,authorizedSignal));
        return phase==='summary'||connection?await this.runModelStage({operationId:step.operationId,captureId:id,stage:phase==='summary'?'file-summary':processorId==='image.http'?'ocr':'asr',connection,ownerIntentId:await this.modelIntent(id,phase)},signal,execute):await execute(signal);
      };return await this.trackPhysical(this.options.diagnostics?this.options.diagnostics.run(randomUUID(),run):run());},
      commit:async (step,result)=>{if(phase==='summary'){const id=String(step.input.captureId);await this.saveArtifact(id,'summary',result,String(step.input.revision));await this.invalidate(id);}},
      project:async step=>await this.project(step,phase),classify:error=>error instanceof StoreError&&error.statusCode===409?new ExecutionFailure('blocked','processor_not_configured'):error instanceof StoreError&&error.statusCode===422?new ExecutionFailure('permanent','unsupported_format'):error instanceof StoreError&&error.statusCode===413?new ExecutionFailure('permanent','processing_limit'):new ExecutionFailure('permanent','step_failed'),
    }));
  }
  /** Install the activation-owned file capabilities before configuration validation. */
  installContributions(contributions?:readonly import('./file-processors.js').FileProcessorContribution[],options?:{imageRecipes?:boolean;dialogueCleanup?:FileDialogueCleanup}){return this.runtime.installContributions(contributions,options);}
  uninstallContributions(){this.runtime.uninstallContributions();}
  installImageRecipes(){return this.runtime.installImageRecipes();}
  uninstallImageRecipes(){this.runtime.uninstallImageRecipes();}
  /** Validate installed-processor contracts before the application serves requests. */
  async initializeConfiguration(){
    await this.runtime.ready;
    await this.publishImagePolicy();
    parseFilePolicy(this.saved.policy,this.saved.policy,this.runtime.registry,{preserveCredentials:false,applyParameterDefaults:false});
    // The worker can outlive the host. Restore the wait before admitting a
    // new attempt, even if shutdown refunded the interrupted local frame.
    for(const call of await this.mediaCalls.pending()){
      if(call.state!=='issued'||this.hasProcessorWaitByToken(call.requestId))continue;
      const key=call.resourceKey??(call.stage==='ocr'?'image-product:'+String(call.input.fingerprint):call.requestId);
      this.processorWaitMap.set(call.requestId,{resource_key:key,capture_id:call.captureId,token:call.requestId,state:'unknown'});
    }
  }
  private log(event:string,id?:string,fields:EventFields={},level:'debug'|'info'|'warn'|'error'='info') {
    this.options.diagnostics?.record(event,{jobId:id,...fields},level);
  }
  view(){const {apiKey,localWorkerApiKey,...settings}=this.saved.settings;return {revision:this.options.configService?String(this.options.configService.revision):this.saved.revision,settings:{...settings,apiKeyConfigured:!!apiKey,localWorkerApiKeyConfigured:!!localWorkerApiKey},execution:'central',runtime:'cordis',policy:publicFilePolicy(this.policy()),policyConfigured:true,processors:this.runtime.registry.list(),capabilities:{intake:this.runtime.intake.list(),...this.runtime.recipes.list(),outputs:this.runtime.outputs.list()}};}
  /** Public hashes of currently selected host-managed transport identities. */
  modelConnections():ModelConnection[]{
    const policy=this.policy(),connections=new Map<string,ModelConnection>();
    for(const service of policy.services)for(const processor of this.runtime.registry.list()){
      if(service.kind!=='asr'&&service.kind!=='image'||processor.serviceKind!==service.kind&&!(processor.stage==='diarize'&&service.kind==='asr'))continue;
      const settings={...this.currentSettings(),endpoint:service.endpoint,imageEndpoint:service.endpoint,apiKey:service.apiKey};
      const connection=mediaModelConnection(processor,service,settings);if(connection)connections.set(connection.id,connection);
    }
    return [...connections.values()];
  }
  mediaConnection(processor:Pick<FileProcessor,'id'|'version'|'localOnly'>,applied:AppliedFilePolicy|undefined,settings:FileProcessingSettings){
    const service=applied?.services.find(s=>s.id===applied.profile.serviceId);return service?mediaModelConnection(processor,service,settings):undefined;
  }
  async modelIntent(id:string,phase:'pipeline'|'summary'|'image'):Promise<string|undefined>{
    const row=await this.files.store.db.get("SELECT content_text AS intent_id FROM file_control_state WHERE id=$1 AND kind='media_model_intent'",[`mmi:${id}:${phase}`]);
    return row?String(row.intent_id):phase==='summary'?await this.modelIntent(id,'pipeline'):undefined;
  }
  async rememberModelIntent(id:string,phase:'pipeline'|'summary'|'image',authority=this.options.modelAuthority,required=false){
    const intent=authority?.ownerIntent?.(id);if(required&&!intent)throw new StoreError('Explicit model processing intent is required',409);if(!intent||intent===await this.modelIntent(id,phase))return false;
    const nowIso=new Date().toISOString();
    await this.files.store.db.run("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'media_model_intent',$3,$4,'{}',true,$5,$6) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,updated_at=excluded.updated_at",[`mmi:${id}:${phase}`,id,phase,intent,nowIso,nowIso]);
    return true;
  }
  private assertOpen(){if(this.stopping||this.closing)throw new ExecutionFailure('waiting','interrupted');}
  private trackPhysical<T>(task:Promise<T>){this.physicalTasks.add(task);void task.finally(()=>this.physicalTasks.delete(task)).catch(()=>{});return task;}
  modelAuthorityEnabled(){return Boolean(this.options.modelAuthority);}
  ownerCanConfirmUnknown(id:string,authority=this.options.modelAuthority){return !authority||Boolean(authority.ownerIntent?.(id));}
  async runModelStage<T>(request:ModelProcessingRequest,signal:AbortSignal,task:(signal:AbortSignal,assertCurrent:()=>void|Promise<void>)=>Promise<T>,authority=this.options.modelAuthority):Promise<T>{
    const run=async(currentSignal:AbortSignal,assertCurrent:()=>void|Promise<void>)=>{currentSignal.throwIfAborted();await assertCurrent();const value=await task(currentSignal,assertCurrent);currentSignal.throwIfAborted();await assertCurrent();return value;};
    return authority?await authority(request,signal,run):await task(signal,()=>signal.throwIfAborted());
  }
  private snapshotAnalysisSettings(settings:FileProcessingSettings):Parameters<FileAnalysis>[2]{
    const selected=this.options.analysisSnapshot?.(settings);
    return {...settings,...(selected?{modelSnapshot:structuredClone(selected.settings),modelIdentity:structuredClone(selected.identity)}:{})};
  }
  private async modelGeneration(id:string,phase:'pipeline'|'summary',revision:string,inputFingerprint?:unknown){const intent=await this.modelIntent(id,phase);return intent?sha256(JSON.stringify([revision,inputFingerprint,intent])):inputFingerprint?sha256(JSON.stringify([revision,inputFingerprint])):revision;}
  private guardedOriginal(id:string,signal:AbortSignal,assertCurrent:()=>void|Promise<void>){
    const files=this.files;
    return {async *[Symbol.asyncIterator](){
      signal.throwIfAborted();await assertCurrent();
      for await(const chunk of files.processingBytes(id)){
        signal.throwIfAborted();await assertCurrent();yield chunk;
      }
    }};
  }
  private policy(){const policy=structuredClone(this.saved.policy);for(const service of policy.services)if((service.id==='asr-local'&&service.endpoint===this.media.asrEndpoint||service.kind==='image'&&service.endpoint===this.media.ocrEndpoint)&&!service.apiKey&&this.options.mediaAssets)service.apiKey=this.media.workerToken;return policy;}
  /** Shared image policy and service references; secrets never enter the receipt. */
  imageConfiguration(sourceId:string,mime:string,override?:string,prior?:AppliedFilePolicy){
    const policy=this.policy(),applied=prior??selectFilePolicy(policy,sourceId,mime,this.saved.revision,override);
    return {applied,settings:applied.profile.processorId==='archive'?{...this.currentSettings(),analysisModel:undefined}:effectiveFileSettings(applied,policy,this.saved.settings,this.runtime.registry)};
  }
  imageDefault(){return this.imageConfiguration('', 'image/png').applied;}
  imageDefaultDraft(input:{endpoint?:string;processorId?:string;profileId?:string}):ProcessingConfiguration{
    const view=this.view(),policy=structuredClone(this.saved.policy),id='central-image',serviceId='central-image-ocr';
    if(input.profileId){if(!policy.profiles.some(p=>p.id===input.profileId))throw new StoreError('Image profile is unavailable',409);}
    else {
      const endpoint=input.endpoint||this.media.ocrEndpoint;
      const existing=policy.services.find(s=>s.id===serviceId),service={id:serviceId,name:'Central OCR',kind:'image' as const,execution:isLoopback(endpoint)?'local' as const:'remote' as const,endpoint,model:'',...(existing?.endpoint===endpoint&&existing.apiKey?{apiKey:existing.apiKey}:{})};
      policy.services=policy.services.filter(s=>s.id!==serviceId);policy.services.push(service);
      policy.profiles=policy.profiles.filter(p=>p.id!==id);policy.profiles.push({id,name:'Central images',processorId:input.processorId??'image.http',serviceId,parameters:{},diarizationProcessor:'audio.diarize',summarize:false});
    }
    policy.rules=policy.rules.filter(r=>r.sourceId!==undefined||r.type!=='image/*');policy.rules.unshift({type:'image/*',profileId:input.profileId??id});
    return this.draft({revision:view.revision,settings:view.settings,policy});
  }
  async configureImageDefault(input:{endpoint?:string;processorId?:string;profileId?:string}){
    const next=this.imageDefaultDraft(input);await this.update({revision:this.view().revision,...next});return this.imageDefault();
  }
  async saveImageDefault(input:{endpoint?:string;processorId?:string;profileId?:string}){
    const next=this.imageDefaultDraft(input);await this.save({revision:this.view().revision,...next});return this.imageDefault();
  }
  localService(id?:string){if(!id)return {endpoint:this.saved.settings.localEndpoint,apiKey:this.saved.settings.localWorkerApiKey??(this.options.mediaAssets&&this.saved.settings.localEndpoint===this.media.asrEndpoint?this.media.workerToken:undefined)};const service=this.policy().services.find(s=>s.id===id);if(!service||service.kind!=='asr'||service.execution!=='local')throw new StoreError(moteText("需要选择已保存的本地录音服务"),400);return service;}
  currentSettings(){return structuredClone(this.saved.settings);}
  private async publishImagePolicy(){
    const policy={...this.saved.policy,services:this.saved.policy.services.map(({apiKey,...service})=>service)};
    await this.files.store.db.run("INSERT INTO runtime_state(key,value) VALUES('image-file-policy-effective',$1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",[JSON.stringify({revision:this.saved.revision,policy})]);
  }
  private async scopedPolicy(id:string,sourceId:string,mime:string,prior?:AppliedFilePolicy,revision=this.saved.revision){
    const row=await this.files.store.db.get(`SELECT (v.metadata_json#>>'{manifest,processingProfileId}') AS profile_id,d.metadata_json::text AS diarization
      FROM file_control_state v LEFT JOIN file_control_state d ON d.id='fdo:'||v.item_id AND d.kind='file_diarization_override'
      WHERE v.id=$1 AND v.kind='file_version'`,[fileVersionId(id)]);
    const override=typeof row?.profile_id==='string'?row.profile_id:undefined;
    // A pre-fix extraction can be pinned to a different profile. Never use
    // that pin to authorize a summary against an explicit archive declaration.
    const applied=prior&&(!override||prior.profile.id===override)?prior:selectFilePolicy(this.saved.policy,sourceId,mime,revision,override);
    if(!row?.diarization||applied.profile.processorId==='archive')return applied;
    const options=fileDiarizationOptionsSchema.parse(JSON.parse(String(row.diarization))),result=structuredClone(applied);
    result.profile.diarizationProcessor=options.processor;
    Object.assign(result.profile.parameters,{speakerCount:options.speakerCount,speakerMin:options.range?.min??null,speakerMax:options.range?.max??null});
    return result;
  }
  private modelVersion(processor:FileProcessor,settings:FileProcessingSettings){
    if(!processor.managedModel||!this.options.mediaAssets||settings.endpoint!==this.media.asrEndpoint)return '';
    return JSON.stringify([MEDIA_CATALOG[processor.managedModel].version,mediaModelIdentities(processor.managedModel)]);
  }
  /** A saved job is evidence of its selected implementation. Only explicit
   * transcription retry may discard these pins and select the current recipe. */
  private async retiredAudioVersion(id:string){
    const db=this.files.store.db,job=await db.get("SELECT (metadata_json#>>'{policy_json}') AS policy_json,(metadata_json#>>'{config_revision}') AS config_revision FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]);
    if(!job?.policy_json)return false;
    const applied=JSON.parse(String(job.policy_json)) as AppliedFilePolicy;
    if(applied.profile.processorId!=='audio.local-dialogue')return false;
    const row=job.config_revision?await db.get("SELECT metadata_json::text AS receipt FROM file_control_state WHERE id=$1 AND kind='file_config_snapshot'",[`fcs:${id}:${String(job.config_revision)}`]):undefined,receipt=row?JSON.parse(String(row.receipt)):undefined;
    const retired=(ref:{id:string;version:string})=>ref.id===FUNASR_PINS.extract.id&&ref.version!==FUNASR_PINS.extract.version||ref.id===FUNASR_PINS.diarize.id&&ref.version!==FUNASR_PINS.diarize.version;
    return Boolean(receipt?.processors?.some(retired))||
      Boolean(receipt?.recipe?.id===FUNASR_PINS.recipe.id&&receipt.recipe.version!==FUNASR_PINS.recipe.version)||
      (await db.all("SELECT (metadata_json#>>'{processor}') AS id,(metadata_json#>>'{version}') AS version FROM pipeline_work_queue WHERE kind='file_step' AND item_id=$1",[id])).some(row=>retired({id:String(row.id),version:String(row.version)}));
  }
  private async configuration(id:string,phase:'pipeline'|'summary'){
    const row=await this.files.store.db.get(`SELECT (v.metadata_json#>>'{source_id}') AS source_id,
      (v.metadata_json#>>'{manifest,item,mimeType}') AS mime,(v.metadata_json#>>'{manifest,processingProfileId}') AS profile_id,
      (j.metadata_json#>>'{policy_json}') AS policy_json FROM file_control_state v
      LEFT JOIN pipeline_work_queue j ON j.id='fj:'||v.item_id AND j.kind='file_job' WHERE v.id=$1 AND v.kind='file_version'`,[fileVersionId(id)]);
    if(!row)throw new StoreError('File not found',404);
    if(phase==='pipeline'&&await this.retiredAudioVersion(id)){
      const frozen=await this.files.store.db.get("SELECT s.revision AS fingerprint,s.metadata_json::text AS receipt FROM file_control_state s JOIN pipeline_work_queue j ON j.item_id=s.item_id AND j.kind='file_job' AND (j.metadata_json#>>'{config_revision}')=s.revision WHERE s.kind='file_config_snapshot' AND j.id=$1",[fileJobId(id)]);
      if(frozen)return {fingerprint:String(frozen.fingerprint),receipt:JSON.parse(String(frozen.receipt)) as Record<string,unknown>};
    }
    const epoch=JSON.stringify([this.saved.revision,this.options.analysisRevision?.(),this.runtime.registry.list().map(processorContract),this.runtime.recipes.list(),this.runtime.outputs.list()]);
    if(epoch!==this.configurationEpoch){this.configurationCache.clear();this.configurationEpoch=epoch;}
    const sourceId=String(row.source_id),mime=String(row.mime??'application/octet-stream');
    const profileId=typeof row.profile_id==='string'?row.profile_id:undefined;
    // Configuration edits may remove an admitted item's profile. Keep its
    // blocked job addressable so other files and later restoration still work.
    if(profileId&&!this.saved.policy.profiles.some(profile=>profile.id===profileId)){
      const receipt={owner:'file-processing',sourceId,mime,profileId,profileUnavailable:true};
      return {fingerprint:sha256(JSON.stringify(receipt)),receipt:receipt as Record<string,unknown>};
    }
    const selected=await this.scopedPolicy(id,sourceId,mime,phase==='summary'&&row.policy_json?JSON.parse(String(row.policy_json)):undefined);
    const key=JSON.stringify([sourceId,mime,profileId,selected,phase]);
    const cached=this.configurationCache.get(key);if(cached)return cached;
    const resolved=fileConfiguration(this.saved,sourceId,mime,this.runtime.registry,selected);
    const result:{fingerprint:string;receipt:Record<string,unknown>}={fingerprint:resolved.fingerprint,receipt:resolved.receipt};
    if(profileId){
      result.fingerprint=sha256(JSON.stringify([result.fingerprint,profileId]));
      result.receipt.profileId=profileId;
    }
    const descriptor=this.runtime.registry.list().find(p=>p.id===resolved.receipt.processorId);
    if(descriptor){
      try{const plan=this.runtime.recipes.resolve(defaultFileRecipe(descriptor),{semanticTurns:resolved.analysisSettings.semanticTurns,deduplicate:resolved.deduplicate});const output=defaultFileOutput(descriptor);this.runtime.outputs.get(output);result.fingerprint=sha256(JSON.stringify([result.fingerprint,plan.fingerprint,output]));result.receipt={...result.receipt,recipe:plan.recipe,stagePins:plan.pins,output};}
      catch{result.fingerprint=sha256(JSON.stringify([result.fingerprint,'file-capability-unavailable']));result.receipt={...result.receipt,capabilityUnavailable:true};}
    }
    if(resolved.managedModels.length&&this.options.mediaAssets&&resolved.analysisSettings.endpoint===this.media.asrEndpoint){
      const versions=Object.fromEntries(resolved.managedModels.map(role=>[role,MEDIA_CATALOG[role].version]));result.fingerprint=sha256(JSON.stringify([result.fingerprint,versions]));result.receipt={...result.receipt,mediaModelVersions:versions};
    }
    if(this.options.analysisSnapshot&&(phase==='summary'&&resolved.allowSummary&&resolved.analysisSettings.summarize||phase==='pipeline'&&resolved.dialogue&&resolved.analysisSettings.semanticTurns)){
      try{const model=this.options.analysisSnapshot(resolved.analysisSettings);result.fingerprint=sha256(JSON.stringify([result.fingerprint,model]));result.receipt={...result.receipt,analysis:{identity:model.identity,provider:model.settings.provider,model:model.settings.model,revision:this.options.analysisRevision?.()}};}
      catch{result.fingerprint=sha256(JSON.stringify([result.fingerprint,'analysis-unavailable']));}
    }
    if(this.configurationCache.size>=512)this.configurationCache.delete(this.configurationCache.keys().next().value!);
    this.configurationCache.set(key,result);return result;
  }
  private async requeueChanged(id:string,phase:'pipeline'|'summary'){
    if(phase==='pipeline'&&await this.retiredAudioVersion(id))return;
    const db=this.files.store.db;
    for(const row of await db.all("SELECT id,input::text input FROM jobs WHERE operation_id=$1 AND kind=$2 AND state NOT IN ('succeeded','cancelled','superseded')",['file:'+id,'files.'+phase])){
      const input=JSON.parse(String(row.input));if(!await this.exists(id,String(input.revision),phase))await this.engine.cancel(String(row.id));
    }
    if(phase==='pipeline'){
      if((await db.run("UPDATE pipeline_work_queue SET revision='waiting',metadata_json=metadata_json||jsonb_build_object('attempts',0,'available_at',0,'error',null),updated_at=$1 WHERE id=$2 AND kind='file_job' AND revision IN ('blocked','failed','running')",[new Date().toISOString(),fileJobId(id)])).changes)await recordUpsertChange(db,id);
      else await db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('attempts',0,'available_at',0,'error',null),updated_at=$1 WHERE id=$2 AND kind='file_job' AND revision='waiting'",[new Date().toISOString(),fileJobId(id)]);
      await db.run("UPDATE pipeline_work_queue SET content_text='waiting',metadata_json=metadata_json||jsonb_build_object('state','waiting') WHERE kind='file_step' AND item_id=$1 AND content_text IN ('failed','running')",[id]);
    }else await db.run("UPDATE pipeline_work_queue SET content_text='waiting',metadata_json=metadata_json||jsonb_build_object('available_at',0,'error',null),updated_at=$1 WHERE id=$2 AND kind='file_job' AND (content_text IN ('failed','running') OR revision!='succeeded' AND content_text='blocked')",[new Date().toISOString(),fileJobId(id)]);
    const job=await db.get("SELECT revision AS state,content_text AS summary_state,current AS auto_eligible FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]);
    if(job?.auto_eligible&&(phase==='pipeline'?job.state==='waiting':job.state==='succeeded'&&job.summary_state==='waiting'))await this.enqueue(id,phase);
  }
  private async reconcileConfigurations(){
    const epoch=JSON.stringify([this.saved.revision,this.options.analysisRevision?.(),this.runtime.registry.list().map(processorContract),this.runtime.recipes.list(),this.runtime.outputs.list()]);if(this.reconciledEpoch===epoch)return;
    const db=this.files.store.db;
    for(const row of await db.all("SELECT kind,input::text input FROM jobs WHERE kind IN ('files.pipeline','files.summary') AND state NOT IN ('succeeded','failed','cancelled','superseded')")){
      const input=JSON.parse(String(row.input)),phase=row.kind==='files.summary'?'summary':'pipeline';
      if(await db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_version'",[fileVersionId(input.captureId)])&&!await this.exists(input.captureId,String(input.revision),phase))await this.requeueChanged(input.captureId,phase);
    }
    this.reconciledEpoch=epoch;
  }
  private draft(raw:unknown):ProcessingConfiguration{
    const input=z.object({revision:z.string(),settings:z.record(z.unknown()),policy:z.unknown()}).strict().parse(raw);
    if(input.revision!==this.view().revision)throw new StoreError('Processing settings changed; refresh before saving',409);
    const next={...input.settings};delete next.apiKeyConfigured;delete next.localWorkerApiKeyConfigured;
    for(const [key,endpoint] of [['apiKey','endpoint'],['localWorkerApiKey','localEndpoint']] as const){
      if(next[key]===undefined){if(next[endpoint]!==this.saved.settings[endpoint]&&this.saved.settings[key])throw new StoreError('Changing provider requires clearing or replacing its key',409);next[key]=this.saved.settings[key];}
      if(next[key]===null||next[key]==='')delete next[key];
    }
    const settings=fileProcessingSchema.parse(next);
    const policy=parseFilePolicy(input.policy,this.saved.policy,this.runtime.registry);
    return {settings,policy};
  }
  /** Internal fixture control; production commands must use the file transaction. */
  async update(raw:unknown){
    if(this.options.configService)throw new StoreError('Use the configuration transaction to save processing settings',409);
    const next=this.draft(raw);
    if(!isDeepStrictEqual(next,this.configurationSnapshot())){const before=await this.pendingFingerprints();this.publishConfiguration(next,randomUUID());await this.completeConfiguration(before);}
    return this.view();
  }
  async save(raw:unknown){
    const next=this.draft(raw);
    if(!this.options.configService)return await this.update(raw);
    const revision=Number((raw as {revision:string}).revision);
    await this.options.configService.replace('processing',next,revision);
    return this.view();
  }
  /** Private snapshots are only for domain preparation and generated fixtures. */
  configurationSnapshot():ProcessingConfiguration{return structuredClone({settings:this.saved.settings,policy:this.saved.policy});}
  private publishConfiguration(next:ProcessingConfiguration,revision:string){
    this.saved={revision,...structuredClone(next)};
  }
  private async pendingFingerprints(){
    const before=new Map<string,string>();
    for(const row of await this.files.store.db.all("SELECT item_id AS capture_id,revision AS state,content_text AS summary_state FROM pipeline_work_queue WHERE kind='file_job' AND (revision IN ('waiting','blocked','failed','running') OR content_text IN ('waiting','failed','running'))"))for(const phase of ['pipeline','summary'] as const){
      const id=String(row.capture_id);if(phase==='pipeline'&&row.state==='succeeded'||phase==='summary'&&row.state==='succeeded'&&!['waiting','failed','running'].includes(String(row.summary_state)))continue;before.set(id+':'+phase,(await this.configuration(id,phase)).fingerprint);
    }
    return before;
  }
  private async completeConfiguration(before:Map<string,string>){
    await this.publishImagePolicy();
    for(const [key,fingerprint] of before){const phase=key.endsWith(':pipeline')?'pipeline':'summary',id=key.slice(0,-phase.length-1);if(fingerprint!==(await this.configuration(id,phase)).fingerprint)await this.requeueChanged(id,phase);}
    await this.imageControl?.configurationChanged();

    this.log('file.settings',undefined,{operation:'file_settings'});
  }
  private async workerKey(id:string,phase:'pipeline'|'summary'='pipeline'){
    const hash=(await this.files.store.db.get("SELECT NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id=$1 AND kind='file_version'",[fileVersionId(id)]))?.object_hash;
    return 'file-extraction:'+sha256(JSON.stringify([hash??id,(await this.configuration(id,phase)).fingerprint]));
  }
  private deleteProcessorWaitByToken(token:string){for(const [k,v] of this.processorWaitMap)if(v.token===token)this.processorWaitMap.delete(k);}
  private hasProcessorWaitByToken(token:string){for(const v of this.processorWaitMap.values())if(v.token===token)return true;return false;}
  imageProcessorWait(id:string,key?:string){const rows=[...this.processorWaitMap.values()].filter(r=>r.capture_id===id||(key!==undefined&&r.resource_key===key));return rows.some(r=>this.activeProcessorCalls.has(r.token))?'running' as const:rows.length?'unknown' as const:null;}
  async confirmImageProcessorWait(id:string){
    const waits=[...this.processorWaitMap.values()].filter(wait=>wait.capture_id===id);
    await this.acknowledgeProcessorWaits(waits);
  }
  private async acknowledgeProcessorWaits(waits:readonly {token:string}[]){
    const db=this.files.store.db;
    if(!db.inTransaction)throw Error('Media acknowledgement requires a retry transaction');
    for(const {token} of waits){
      const call=await this.mediaCalls.get(token);
      if(call?.state==='issued'){
        await this.mediaCalls.cleanup(token);
        if(call.supported===0)await this.mediaCalls.erased(token);
      }
    }
    db.afterCommit(()=>{for(const row of waits)this.deleteProcessorWaitByToken(row.token);});
  }
  private mediaAddress(stage:MediaStage,endpoint:string,apiKey:string){
    if(!apiKey||!isLoopback(endpoint))return;
    const expected=new URL(stage==='ocr'?this.media.ocrEndpoint:this.media.asrEndpoint);if(stage==='diarize')expected.pathname=expected.pathname.replace(/\/transcribe\/?$/,'/diarize');
    return new URL(endpoint).toString()===expected.toString()?{endpoint:expected.toString(),apiKey}:undefined;
  }
  private async requestForMedia(token:string,resourceKey:string,input:{step:ExecutionStep;generation:string;endpoint:string;apiKey:string;stage:MediaStage;assert:()=>void|Promise<void>}):Promise<MediaRequestIdentity|undefined>{
    const address=this.mediaAddress(input.stage,input.endpoint,input.apiKey);if(!address)return;
    return {requestId:token,requestScope:await this.mediaCalls.scope(input.step.id,input.generation,token),onRequest:async ()=>{
      this.assertOpen();await input.assert();await this.mediaCalls.begin({requestId:token,resourceKey,captureId:String(input.step.input.captureId),step:input.step,generation:input.generation,configuration:sha256(JSON.stringify(address)),stage:input.stage});
    },onExecutionFacts:async supported=>{if(!this.stopping&&!this.closing)await this.mediaCalls.support(token,supported);}};
  }
  /** Release the wait only with a durable outcome. A failed publication
   * requires proof that this exact physical request already returned. */
  async completeMediaStep(stepId:string,returned?:{token:string;attempt:number}){
    const calls=returned?[await this.mediaCalls.get(returned.token)]:await this.mediaCalls.pending();
    for(const call of calls){
      if(!call||call.stepId!==stepId||call.state!=='issued')continue;
      if(returned&&(call.requestId!==returned.token||call.issuedAttempt!==returned.attempt))continue;
      await this.mediaCalls.cleanup(call.requestId);
      this.files.store.db.afterCommit(()=>this.deleteProcessorWaitByToken(call.requestId));
    }
  }
  private currentMediaAddress(call:MediaExecutionCall){
    const stage=call.stage,settings=this.saved.settings;
    const candidates=[{endpoint:stage==='ocr'?settings.imageEndpoint:settings.endpoint,apiKey:settings.apiKey},
      {endpoint:stage==='ocr'?this.media.ocrEndpoint:this.media.asrEndpoint,apiKey:this.media.workerToken},
      ...this.policy().services.filter(service=>service.kind===(stage==='ocr'?'image':'asr')).map(service=>({endpoint:service.endpoint,apiKey:service.apiKey??''}))];
    for(const candidate of candidates){try{
      const url=new URL(candidate.endpoint);if(stage==='diarize')url.pathname=url.pathname.replace(/\/transcribe\/?$/,'/diarize');
      const address=this.mediaAddress(stage,url.toString(),candidate.apiKey??'');if(address&&sha256(JSON.stringify(address))===call.configuration)return address;
    }catch{/* Unavailable or changed configuration cannot authorize a probe. */}}
  }
  private async mediaCallCurrent(call:MediaExecutionCall){
    const step=await this.engine.get(call.stepId);if(!step||JSON.stringify(step.input)!==JSON.stringify(call.input))return false;
    const image=this.imageControl;
    if(image&&await image.owns(call.captureId))return await image.mediaCallCurrent(call);
    return await this.exists(call.captureId,call.generation);
  }
  /** Retiring an interrupted request and retrying its child are separate
   * decisions. Only the current generation can receive a retry. */
  private async recoverMediaCall(pending:MediaExecutionCall){
    const {requestId,captureId}=pending;
    if(pending.stage==='ocr'||pending.state!=='issued'||!pending.fact||this.stopping||this.closing||this.activeProcessorCalls.has(requestId))return;
    const db=this.files.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['file:retry:'+captureId,'media:receipt:'+requestId]);
      const call=await this.mediaCalls.lockIssued(requestId),fact=call?.fact;
      if(call?.state!=='issued'||call.requestId!==requestId||call.captureId!==captureId||call.stage!==pending.stage||
        !fact||fact.requestId!==requestId||(fact.stage!==undefined&&fact.stage!==call.stage)||
        call.stepId!==pending.stepId||call.issuedAttempt!==pending.issuedAttempt||!this.hasProcessorWaitByToken(requestId))return;
      const succeeded=fact.state==='succeeded',interrupted=isMediaInterruption(fact);
      if(call.processorOutcome==='returned'||!succeeded&&!interrupted)return;
      // Publication can already hold the child before it takes the receipt.
      // Skip busy rows and recheck the entire decision on the next pass.
      const job=await tx.get<{
        active:boolean;child_state:string;child_error:string|null;attempts:number;failed_at:string;
        pipeline:Record<string,unknown>;unknown_wait:boolean|null;state:string;error:string|null;
      }>(`
        SELECT s.active,s.state AS child_state,s.error AS child_error,s.attempts,s.updated_at::text AS failed_at,
          parent.input AS pipeline,
          parent.state='blocked' AND parent.error='processor_response_unknown' AS unknown_wait,
          p.revision AS state,p.metadata_json->>'error' AS error
        FROM jobs s JOIN pipeline_work_queue p ON p.item_id=s.input->>'captureId' AND p.id=$1 AND p.kind='file_job' AND p.current
        JOIN jobs parent ON parent.operation_id=s.operation_id AND parent.slot=s.slot AND parent.kind='files.pipeline'
          AND parent.active AND parent.input->>'captureId'=p.item_id
        WHERE s.id=$2 AND s.slot='file-pipeline' AND s.input=$3 AND s.state IN ('waiting','blocked','failed')
          AND ((s.active AND s.generation=parent.generation) OR (NOT s.active AND s.generation<>parent.generation))
        FOR UPDATE SKIP LOCKED`,[fileJobId(captureId),call.stepId,JSON.stringify(call.input)]);
      // Only an issued-call block may be released here. Configuration, model
      // authorization and capability waits keep their own explicit owners.
      const issuedCallError=job?.error===null||['processor_response_unknown','processor_still_running','processor_not_configured','interrupted'].includes(String(job?.error));
      if(!job||!issuedCallError||['succeeded','cancelled','superseded'].includes(job.state))return;
      // Shutdown refunds exactly one interrupted lease. Membership can change
      // later without changing which attempt issued the physical request.
      const refunded=job.child_state==='waiting'&&job.child_error==='interrupted'&&job.attempts===call.issuedAttempt-1;
      if(!refunded&&job.attempts!==call.issuedAttempt)return;
      const lost=job.child_state==='blocked'&&job.child_error==='processor_response_unknown';
      const timeout=job.child_state==='failed'&&job.child_error==='step_failed'&&call.processorOutcome==='timeout';
      if(!job.active||job.child_state==='failed'){
        if(!interrupted||!(refunded||lost||timeout)||!job.unknown_wait||job.state!=='blocked'||job.error!=='processor_response_unknown')return;
      }
      if((job.active&&job.pipeline.revision!==call.generation)||!await this.validInput(job.pipeline,'pipeline'))return;
      // Settlement never edits a child. Blocked/refunded work resumes through
      // normal admission. Pin a failed timeout to the failure, since settings
      // can still change before a current grant selects this exact child.
      await this.mediaCalls.settle(requestId,timeout?job.failed_at:undefined);
      if(!timeout){
        await this.mediaCalls.cleanup(requestId);
        if(interrupted)await this.mediaCalls.erased(requestId);
      }
      tx.afterCommit(()=>this.deleteProcessorWaitByToken(requestId));
      if(!job.active)return;
      const errFilter="((metadata_json#>>'{error}') IS NULL OR (metadata_json#>>'{error}') IN ('processor_response_unknown','processor_still_running','processor_not_configured','interrupted'))";
      if((await db.run(`UPDATE pipeline_work_queue SET revision='waiting',metadata_json=metadata_json||jsonb_build_object('available_at',0,'error',null),updated_at=$1 WHERE id=$2 AND kind='file_job' AND revision IN ('blocked','failed') AND ${errFilter}`,[new Date().toISOString(),fileJobId(call.captureId)])).changes)await recordUpsertChange(db,call.captureId);
      else await db.run(`UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0,'error',null),updated_at=$1 WHERE id=$2 AND kind='file_job' AND revision='waiting' AND ${errFilter}`,[new Date().toISOString(),fileJobId(call.captureId)]);

      this.log(succeeded?'file.recovered':'file.interrupted',call.captureId,{operation:'file_process',category:'interrupted'},'info');
      return call.captureId;
    });
  }
  private async recoverKnownMediaFacts(){
    if(this.stopping||this.closing)return;
    for(const call of await this.mediaCalls.pending()){
      const id=await this.recoverMediaCall(call);if(id)await this.enqueue(id,'pipeline');
    }
  }
  private async startMediaReconciliation(){
    if(this.stopping||this.closing)return;
    const calls=await this.mediaCalls.pending(),pending=new Set(calls.map(call=>call.requestId));
    for(const id of this.mediaLastProbe.keys())if(!pending.has(id))this.mediaLastProbe.delete(id);
    for(const call of calls.sort((a,b)=>(this.mediaLastProbe.get(a.requestId)??0)-(this.mediaLastProbe.get(b.requestId)??0))){
      if(this.mediaReconciliations.size>=4)break;
      if(this.mediaReconciliations.has(call.requestId)||this.activeProcessorCalls.has(call.requestId))continue;
      if(call.state==='issued'&&call.supported===0)continue;
      const address=this.currentMediaAddress(call);if(!address)continue;
      this.mediaLastProbe.set(call.requestId,Date.now());
      const task=this.reconcileMediaCall(call,address).catch(()=>{/* Missing facts retain the existing unknown guard. */}).finally(()=>this.mediaReconciliations.delete(call.requestId));
      this.mediaReconciliations.set(call.requestId,task);
    }
  }
  private async reconcileMediaCall(call:MediaExecutionCall,address:{endpoint:string;apiKey:string}){
    const transport={...address,scope:call.scope,requestId:call.requestId,signal:this.abort.signal};
    if(call.state==='cleanup'){
      this.deleteProcessorWaitByToken(call.requestId);
      if(call.supported===0){await this.mediaCalls.erased(call.requestId);return;}
      if(await eraseMediaExecutionFact(transport)){this.abort.signal.throwIfAborted();await this.mediaCalls.erased(call.requestId);}return;
    }
    const fact=await readMediaExecutionFact(transport);this.abort.signal.throwIfAborted();if(!fact||!await this.mediaCalls.observe(call.requestId,fact))return;
    const recovered=await this.recoverMediaCall({...call,fact});if(recovered){await this.enqueue(recovered,'pipeline');return;}
    if(!['failed','succeeded'].includes(fact.state))return;
    const db=this.files.store.db;
    return await db.transaction(async tx=>{
      await lockEvidence(tx,['media:receipt:'+call.requestId]);
      const current=await this.mediaCalls.get(call.requestId),wait=this.hasProcessorWaitByToken(call.requestId),step=await this.engine.get(call.stepId);
      if(!current||current.state!=='issued'){return;}
      // The image consumer detaches before file-service shutdown. Absence
      // of its adapter cannot prove that a completed OCR response was saved.
      // A successful publish, owner retry, cancellation or erasure owns
      // release of this durable receipt. A probe can never replace the body.
      if(call.stage==='ocr'&&fact.state==='succeeded'&&wait&&step?.state!=='cancelled'&&step?.state!=='succeeded')return;
      const terminal=step&&['succeeded','failed','cancelled','superseded'].includes(step.state);
      // A refund or a change of generation cannot turn a returned processor
      // result into an unanswered request, even on the terminal probe path.
      if(current.processorOutcome==='returned'&&wait&&!terminal)return;
      const valid=this.currentMediaAddress(call)&&await this.mediaCallCurrent(call);
      this.abort.signal.throwIfAborted();
      if(!wait||!valid||terminal){
        // Terminal physical proof can release only the owned wait/cleanup. It
        // cannot restore cancelled inputs or a missing body to publication.
        await this.mediaCalls.cleanup(call.requestId);tx.afterCommit(()=>this.deleteProcessorWaitByToken(call.requestId));
      }else if(fact.state==='failed'&&await this.engine.recoverAttemptCount(call.stepId,call.input,call.issuedAttempt)){
        await this.mediaCalls.settle(call.requestId);await this.mediaCalls.cleanup(call.requestId);
        tx.afterCommit(()=>this.deleteProcessorWaitByToken(call.requestId));
        if(fact.failureCode==='unsupported_input')await this.engine.fail(call.stepId,'unsupported_format');else await this.engine.retry(call.stepId,false);
      }
      // A successful worker fact without its committed artifact remains guarded.

    });
  }
  /** Reuse the durable issued-call ledger across all accepted image adapters. */
  async runImageProcessor<T>(id:string,key:string,signal:AbortSignal,execute:(request?:MediaRequestIdentity)=>Promise<T>,media?:{step:ExecutionStep;generation:string;endpoint:string;apiKey:string;assert:()=>void|Promise<void>}):Promise<T>{return await this.trackPhysical((async()=>{
    this.assertOpen();
    if(this.imageProcessorWait(id,key))throw new ExecutionFailure('blocked',this.imageProcessorWait(id,key)==='unknown'?'processor_response_unknown':'processor_still_running');
    const token=randomUUID();this.processorWaitMap.set(key,{resource_key:key,capture_id:id,token,state:'running'});this.activeProcessorCalls.add(token);
    const clear=()=>{const cur=this.processorWaitMap.get(key);if(!this.stopping&&cur?.token===token)this.processorWaitMap.delete(key);};
    const unknown=()=>{const cur=this.processorWaitMap.get(key);if(!this.stopping&&cur?.token===token)cur.state='unknown';};signal.addEventListener('abort',unknown,{once:true});
    const request=media?await this.requestForMedia(token,key,{...media,stage:'ocr'}):undefined;
    try{const result=await execute(request);this.assertOpen();if(!await this.mediaCalls.get(token))clear();return result;}
    catch(error){this.assertOpen();const tracked=await this.mediaCalls.get(token),notIssued=request&&!tracked,known=error instanceof z.ZodError||error instanceof StoreError&&[400,409,413,415,422].includes(error.statusCode)||error instanceof ProviderFailure&&(error.details.executionStarted===false||!['provider_timeout','provider_unavailable'].includes(error.details.code));if(notIssued||!tracked&&known&&!signal.aborted)clear();else if(error instanceof ProviderFailure&&error.details.executionStarted===false){this.deleteProcessorWaitByToken(token);await this.mediaCalls.cleanup(token);await this.mediaCalls.erased(token);}else unknown();if(tracked&&!(error instanceof ProviderFailure&&error.details.executionStarted===false)&&!signal.aborted)throw new ExecutionFailure('blocked','processor_response_unknown');throw error;}
    finally{signal.removeEventListener('abort',unknown);this.activeProcessorCalls.delete(token);}
  })());}
  private async processorWaits(id:string){let k1='',k2='';try{k1=await this.workerKey(id);k2=await this.workerKey(id,'summary');}catch{}return [...this.processorWaitMap.values()].filter(r=>r.capture_id===id||k1&&r.resource_key===k1||k2&&r.resource_key===k2);}
  async cancellation(id:string){
    const image=this.imageControl;
    if(image&&await image.owns(id))return image.cancellation(id);
    const job=await this.files.store.db.get("SELECT revision AS state,content_text AS summary_state FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]),waits=await this.processorWaits(id);
    const running=waits.some(row=>this.activeProcessorCalls.has(String(row.token))),wait=running?'running':waits.length?'unknown':null;
    let archiveBlocked=false;try{archiveBlocked=(await this.configuration(id,'pipeline')).receipt.processorId==='archive'&&job?.state==='blocked';}catch{}
    return {canCancel:!!job&&!archiveBlocked&&(['waiting','running','failed','blocked'].includes(String(job.state))||!await this.optionalSummary(id)&&['waiting','running','failed','blocked'].includes(String(job.summary_state))),wait};
  }
  async cancel(id:string){
    const image=this.imageControl;
    if(image&&await image.owns(id))return {...await image.cancel(id),...await image.cancellation(id)};
    await this.files.version(id);const db=this.files.store.db,job=await db.get("SELECT revision AS state,content_text AS summary_state FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]);if(!job)throw new StoreError('File job unavailable',404);
    if(!(await this.cancellation(id)).canCancel)return {state:job.state==='succeeded'&&job.summary_state!=='cancelled'?'completed':'cancelled',...await this.cancellation(id)};
    // Revoke all unfinished steps for this file; completed raw artifacts remain intact.
    this.manualCancellation=true;try{
    for(const row of await db.all("SELECT id FROM jobs WHERE operation_id=$1 AND state NOT IN ('succeeded','cancelled','superseded')",['file:'+id]))await this.engine.cancel(String(row.id));
    }finally{this.manualCancellation=false;}
    const prevCancelState=(await db.get("SELECT revision AS state FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]))?.state;
    await db.run("UPDATE pipeline_work_queue SET revision=CASE WHEN revision='succeeded' THEN revision ELSE 'cancelled' END,content_text=CASE WHEN content_text='succeeded' THEN content_text ELSE 'cancelled' END,metadata_json=metadata_json||jsonb_build_object('error','cancelled'),updated_at=$1 WHERE id=$2 AND kind='file_job'",[new Date().toISOString(),fileJobId(id)]);
    if(prevCancelState&&prevCancelState!=='succeeded'&&prevCancelState!=='cancelled')await recordUpsertChange(db,id);
    await this.files.releaseSnapshotInput(id);this.log('file.cancelled',id,{operation:'file_process'});return {state:'cancelled',...await this.cancellation(id)};
  }
  /** Publication is cancelled immediately; an issued processor may still finish remotely. */
  private async waitForProcessor<T>(id:string,execute:ProcessorTask<T>,preserveCancellation=false,timeoutMs:number|null=this.saved.settings.timeoutMs,media?:{step:ExecutionStep;generation:string;endpoint:string;apiKey:string;stage:MediaStage;assert:()=>void|Promise<void>;returned:(token:string)=>void}):Promise<T>{return await this.trackPhysical((async()=>{
    this.assertOpen();
    const active=this.execution.getStore();active?.signal.throwIfAborted();
    const phase=active?.step.kind==='files.summary'?'summary':'pipeline',key=await this.workerKey(id,phase);
    if((await this.processorWaits(id)).length)throw new ExecutionFailure('blocked',(await this.cancellation(id)).wait==='running'?'processor_still_running':'processor_response_unknown');
    const token=randomUUID();
    this.processorWaitMap.set(key,{resource_key:key,capture_id:id,token,state:'running'});this.activeProcessorCalls.add(token);
    // Manual cancellation only revokes publication. Keep the original deadline for the issued call.
    const revoked=new AbortController(),forward=()=>{if(preserveCancellation||!this.manualCancellation)revoked.abort(active?.signal.reason);};
    active?.signal.addEventListener('abort',forward,{once:true});
    // Model admission can wait indefinitely; the Agent budgets admitted model
    // work. Only concrete processor transports use the configured file timeout.
    const deadline=timeoutMs===null?undefined:AbortSignal.timeout(timeoutMs);
    const signal=AbortSignal.any([this.abort.signal,revoked.signal,...(deadline?[deadline]:[])]);
    const clear=()=>{const cur=this.processorWaitMap.get(key);if(!this.stopping&&cur?.token===token)this.processorWaitMap.delete(key);};
    const unknown=()=>{const cur=this.processorWaitMap.get(key);if(!this.stopping&&cur?.token===token)cur.state='unknown';};
    signal.addEventListener('abort',unknown,{once:true});
    if(signal.aborted)unknown();
    const request=media?await this.requestForMedia(token,key,media):undefined;
    let received=false;
    // A model grant is checked again after the processor resolves. A deadline
    // in that check can deny publication but cannot undo the physical return.
    const invoke:InvokeProcessor=async (processor,input)=>{
      if(!request||!media||media.stage==='ocr')return invokeProcessor(processor,input);
      let body:unknown;
      try{body=await invokeProcessor(processor,input);}
      catch(error){
        this.assertOpen();
        if(deadline?.aborted&&signal.reason===deadline.reason&&input.signal.reason===deadline.reason&&
          (error===deadline.reason||error instanceof Error&&error.name==='AbortError'))
          await this.mediaCalls.recordProcessorOutcome(token,'timeout');
        throw error;
      }
      this.assertOpen();
      received=true;
      media.returned(token);
      await this.mediaCalls.recordProcessorOutcome(token,'returned');
      return body;
    };
    try{
      const result=await execute(signal,request,invoke);this.assertOpen();
      if(request&&media?.stage==='ocr'&&!signal.aborted)media.returned(token);
      if(!await this.mediaCalls.get(token))clear();
      return result;
    }
    catch(error){
      this.assertOpen();
      if(received){
        // Some adapters can finish without issuing a tracked HTTP request.
        if(!await this.mediaCalls.get(token))clear();
        throw error;
      }
      if(error instanceof FunasrWorkerFailure&&error.response.execution!=='unknown'){
        clear();if(await this.mediaCalls.get(token)){await this.mediaCalls.cleanup(token);if(error.response.execution==='not_started')await this.mediaCalls.erased(token);}
        throw error;
      }
      // Explicit rejection / local validation is distinguishable from a lost response.
      const known=error instanceof ExecutionFailure&&error.category==='waiting'||error instanceof ProviderFailure&&(error.details.executionStarted===false||!['provider_timeout','provider_unavailable'].includes(error.details.code))||error instanceof StoreError&&[400,409,413,415,422].includes(error.statusCode)||error instanceof z.ZodError;
      if(request&&!await this.mediaCalls.get(token)||!await this.mediaCalls.get(token)&&known&&!signal.aborted)clear();
      else if(error instanceof ProviderFailure&&error.details.executionStarted===false){clear();await this.mediaCalls.cleanup(token);await this.mediaCalls.erased(token);}
      else unknown();if(await this.mediaCalls.get(token)&&!signal.aborted)throw new ExecutionFailure('blocked','processor_response_unknown');throw error;
    }finally{signal.removeEventListener('abort',unknown);active?.signal.removeEventListener('abort',forward);this.activeProcessorCalls.delete(token);}
  })());}
  /** Publish the current definition after an already-authorized evidence edit;
   * enrollment does not execute a model or lift a semantic withdrawal. */
  async refreshSummaryReceipt(id:string){
    const job=await this.files.store.db.get("SELECT revision AS state,content_text AS summary_state,current AS auto_eligible FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]);
    if(!this.closing&&!this.stopping&&job?.auto_eligible&&job.state==='succeeded'&&job.summary_state==='waiting'&&!await this.files.store.db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_semantic_withdrawal'",[`fsw:${id}`]))await this.enqueue(id,'summary');
  }
  private async semanticCallStarted(id:string){
    const nowIso=new Date().toISOString();
    await this.files.store.db.run("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_semantic_call','1','','{}',true,$3,$4) ON CONFLICT DO NOTHING",[`fsc:${id}`,id,nowIso,nowIso]);
  }
  private async withAttribution(records:CaptureRecord[]):Promise<ContextRecord[]>{
    return await asyncMap(records,async record=>{const pin=record.provenance?.sourceId?await this.files.sources.contexts.identity(record.provenance.sourceId):undefined;
      const opened=pin?await this.files.sources.contexts.open([pin]):[];
      const attributionContext=await this.options.contextForEvidence?.(record)??{version:1 as const,ownerRelation:'unknown' as const,basis:'default' as const,...(pin?{sourceContexts:opened.length?opened:[pin]}:{})};
      return {...record,attributionContext};
    });
  }
  private async semanticContextFingerprint(id:string){const sourceId=(await this.files.version(id)).source_id,pin=await this.files.sources.contexts.identity(sourceId);return pin?sha256(JSON.stringify(pin)):undefined;}
  async retry(id:string,stage:'transcribe'|'diarize'|'summary'='transcribe',reuseMatchingSteps=false,confirmUnknown=false,override?:{artifactId:string;options:FileDiarizationOptions|null},waitForInput=false){
    this.assertOpen();
    const image=this.imageControl;
    if(image&&await image.owns(id))return image.retry(id,!reuseMatchingSteps,confirmUnknown);
    await this.files.version(id);const db=this.files.store.db,waits=await this.processorWaits(id);
    const retired=await this.retiredAudioVersion(id);
    if(retired&&stage!=='transcribe')throw new StoreError('The pinned audio implementation is unavailable; explicitly retry transcription with the current recipe',409);
    if(waits.some(row=>this.activeProcessorCalls.has(String(row.token))))throw new StoreError(moteText("当前处理尚未结束，稍后再试。"),409);
    if(waits.length&&(!confirmUnknown||!this.ownerCanConfirmUnknown(id)))throw new StoreError(moteText("上次处理是否结束未知，重试可能重复执行。确认后继续。"),409);
    if(await db.get("SELECT 1 FROM pipeline_work_queue WHERE id=$1 AND kind='file_job' AND (revision='running' OR content_text='running')",[fileJobId(id)]))throw new StoreError('File processing is active',409);
    try{await db.transaction(async tx=>{
    await lockEvidence(tx,['file:retry:'+id]);
    const intentChanged=await this.rememberModelIntent(id,stage==='summary'?'summary':'pipeline');if(intentChanged&&stage!=='summary')await db.run("DELETE FROM file_control_state WHERE id=$1 AND kind='media_model_intent'",[`mmi:${id}:summary`]);
    if(override){
      if(stage!=='diarize'||!await db.get("SELECT 1 FROM item_outputs WHERE id=$1 AND item_id=$2 AND kind='file_artifact' AND revision='transcript' AND current=true",[override.artifactId,id]))throw new StoreError('Current raw transcript required for scoped diarization',409);
      if(override.options){const options=fileDiarizationOptionsSchema.parse(override.options);if(options.processor!=='audio.diarize')throw new StoreError('The selected diarization processor is unavailable',409);const nowIso=new Date().toISOString();await db.run("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_diarization_override','1','',$3,true,$4,$5) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at",[`fdo:${id}`,id,JSON.stringify(options),nowIso,nowIso]);}
      else await db.run("DELETE FROM file_control_state WHERE id=$1 AND kind='file_diarization_override'",[`fdo:${id}`]);
      this.configurationCache.clear();
    }
    if(confirmUnknown&&waits.length){
      // A restored wait is keyed by request ID, a live one by resource.
      // Consume the acknowledged receipts atomically with the replacement job.
      await this.acknowledgeProcessorWaits(waits);
    }
    await db.run("DELETE FROM file_control_state WHERE id=$1 AND kind='file_semantic_withdrawal'",[`fsw:${id}`]);
    if(stage==='summary'){
      await db.run("UPDATE pipeline_work_queue SET content_text='waiting',metadata_json=metadata_json||jsonb_build_object('available_at',0,'error',null),updated_at=$1 WHERE id=$2 AND kind='file_job'",[new Date().toISOString(),fileJobId(id)]);
      if(!reuseMatchingSteps){await db.run("DELETE FROM item_outputs WHERE kind='file_summary_page' AND item_id=$1",[id]);if(!intentChanged)for(const row of await db.all("SELECT id FROM jobs WHERE operation_id=$1 AND slot='file-summary' AND active=true AND kind LIKE 'file-step.%'",['file:'+id]))await this.engine.retry(String(row.id),true);}
    }
    else {const nowIso=new Date().toISOString();if(stage==='transcribe')await db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('policy_json',null,'config_revision',null,'reuse_allowed',$1::int),updated_at=$2 WHERE id=$3 AND kind='file_job'",[Number(reuseMatchingSteps&&!retired),nowIso,fileJobId(id)]);this.membershipVersion++;const prevRetryState=(await db.get("SELECT revision AS state FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]))?.state;await db.run("UPDATE pipeline_work_queue SET revision='waiting',current=true,metadata_json=metadata_json||jsonb_build_object('attempts',0,'available_at',0,'error',null),updated_at=$1 WHERE id=$2 AND kind='file_job'",[nowIso,fileJobId(id)]);if(prevRetryState&&prevRetryState!=='waiting')await recordUpsertChange(db,id);if(!reuseMatchingSteps||retired)await db.run("DELETE FROM pipeline_work_queue WHERE kind='file_step' AND item_id=$1 AND ($2 OR revision!='extract')",[id,stage==='transcribe']);}
    // A scoped owner reprocess seeds fresh jobs from the step projection.
    // Reuse the checkpoints, but don't seed a new job with a failed job's
    // spent budget. Automatic recovery and old job receipts are unchanged.
    if(intentChanged&&stage==='transcribe'&&reuseMatchingSteps&&!retired)
      await db.run(`UPDATE pipeline_work_queue SET metadata_json=metadata_json||'{"attempts":0}'::jsonb
        WHERE kind='file_step' AND item_id=$1 AND content_text='failed'`,[id]);
    // Maintenance may need the original snapshot again. Only resupply can
    // wake its pipeline, otherwise a live retry overwrites the blocked state.
    if(waitForInput)return;
    // An explicit retry also clears an unfinished child's provider backoff.
    if(!intentChanged&&stage!=='summary')for(const row of await db.all("SELECT id FROM jobs WHERE operation_id=$1 AND slot='file-pipeline' AND active=true AND generation=$2 AND kind LIKE 'file-step.%' AND state NOT IN ('succeeded','running') AND ($3=0 OR (input#>>'{name}')!='extract')",['file:'+id,(await this.configuration(id,'pipeline')).fingerprint,Number(stage==='diarize')]))await this.engine.retry(String(row.id),true);
    const prior=await asyncFind((await this.engine.list({operationId:'file:'+id,kind:stage==='summary'?'files.summary':'files.pipeline',limit:100})).items,async step=>await this.validStep(step,stage==='summary'?'summary':'pipeline'));if(prior&&!intentChanged)await this.engine.retry(prior.id,true);
    if(intentChanged)await this.enqueue(id,stage==='summary'?'summary':'pipeline');

    });}catch(error){this.configurationCache.clear();throw error;}
    this.log('file.retry',id,{operation:stage==='transcribe'?'extract':stage});
    return {queued:true};
  }
  async explain(id:string,summary?:{sourceId:string;mimeType?:string;hasOriginal:boolean}){
    let sourceId:string,mimeType:string|undefined,hasOriginal:boolean;
    if(summary){({sourceId,mimeType,hasOriginal}=summary);}
    else{const v=await this.files.version(id),manifest=JSON.parse(v.manifest) as FileRevision;sourceId=v.source_id;mimeType=manifest.item.mimeType;hasOriginal=!!v.object_hash;}
    const job=await this.files.store.db.get("SELECT (metadata_json#>>'{policy_json}') AS policy_json,(metadata_json#>>'{config_revision}') AS config_revision FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]);
    const applied=job?.policy_json?JSON.parse(String(job.policy_json)) as AppliedFilePolicy:null,current=await this.scopedPolicy(id,sourceId,mimeType??'application/octet-stream');
    const processor=this.runtime.registry.list().find(p=>p.id===(applied??current).profile.processorId);
    return {hasOriginal,capabilities:{dialogue:processor?.dialogue===true,summary:!!processor&&processor.allowSummary!==false},snapshots:(await this.files.store.db.all("SELECT revision AS fingerprint,metadata_json::text AS receipt FROM file_control_state WHERE kind='file_config_snapshot' AND item_id=$1 ORDER BY control_seq DESC LIMIT 100",[id])).map(row=>({fingerprint:row.fingerprint,...JSON.parse(String(row.receipt))})),applied,
      executionFingerprint:job?.config_revision??null,current};
  }
  match(raw:unknown){const q=z.object({sourceId:z.string().min(1).max(128),mimeType:z.string().regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/)}).strict().parse(raw);return selectFilePolicy(this.policy(),q.sourceId,q.mimeType,this.saved.revision);}
  private previews=new Map<string,MaintenancePreview>();
  /** A scope selects data; current source and evidence authority is checked separately. */
  private async assertMaintenanceCurrent(ids:readonly string[],scope:QueryScope,access?:MaintenanceAccess){
    for(const id of ids){
      const v=await this.files.version(id),source=await this.files.sources.getSource(v.source_id),manifest=JSON.parse(v.manifest),record=(await this.files.store.evidenceMetadata([id]))[0];
      const head=await this.files.store.db.get("SELECT CASE WHEN current=false THEN 1 ELSE 0 END AS origin_missing FROM file_control_state WHERE item_id=$1 AND kind='file_head'",[id]);
      if(!head||!record||record.privacy.excluded||!await this.files.store.isCurrentEvidence(id)||!await fileAttachmentAvailable(this.files.store,id,true)||
        !source.enabled||source.retention==='reference'||manifest.item.layer==='reference'||
        manifest.item.layer==='snapshot'&&(source.retention!=='snapshot'||Boolean(head.origin_missing))||
        scope.kind==='selection'&&scope.sourceIds!==undefined&&!scope.sourceIds.includes(v.source_id)||
        scope.evidenceIds!==undefined&&!scope.evidenceIds.includes(id)||!withinEvidenceScope(record,scope))
        throw new StoreError('Selected file is unavailable or outside the permitted scope',409);
      const temporary=manifest.item.layer==='snapshot'?await this.files.store.db.get("SELECT content_text AS object_hash FROM file_control_state WHERE id=$1 AND kind='file_snapshot_input'",[`fsi:${id}`]):undefined;
      const hash=v.object_hash??(temporary?String(temporary.object_hash):undefined);
      if(hash){
        try{if(hash!==manifest.sha256||(await this.files.store.assets.get(hash)).bytes!==manifest.sizeBytes||!await this.files.store.assets.retained(hash))throw Error();}
        catch{throw new StoreError('Selected file original is unavailable',409);}
      }else if(manifest.item.layer!=='snapshot')throw new StoreError('Selected file original is unavailable',409);
    }
    await access?.(ids,scope);
  }
  private async requiresOriginal(id:string){
    return (await this.files.detail(id,false)).item.layer==='snapshot'&&!await this.files.store.db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_snapshot_input'",[`fsi:${id}`]);
  }
  private async assertMaintenanceDependencies(ids:readonly string[],access?:MaintenanceAccess){
    const records=await this.files.store.evidenceMetadata(ids),byId=new Map(records.map(record=>[record.id,record]));
    if(await asyncSome(ids,async id=>!byId.has(id)||byId.get(id)!.privacy.excluded||!await this.files.store.isCurrentEvidence(id)))throw new StoreError('Maintenance evidence is unavailable',409);
    await access?.(ids,{kind:'all'});
  }
  async preview(raw:unknown,access?:MaintenanceAccess,authorizeSource?:(id:string)=>void|Promise<void>){
    const q=z.object({revision:z.string(),scope:queryScopeSchema,type:fileTypePattern.default('*/*'),profileId:z.string().max(100).optional()}).strict().parse(raw);
    if(q.revision!==this.view().revision)throw new StoreError(moteText("设置已改变，刷新后重新预览"),409);
    if((q.scope.kind==='selection'&&q.scope.sourceIds&&q.scope.sourceIds.length>1000)||(q.scope.evidenceIds&&q.scope.evidenceIds.length>1000))throw new StoreError('Selection is too large',413);
    const empty=q.scope.kind==='selection'&&q.scope.sourceIds?.length===0||q.scope.evidenceIds?.length===0;
    if(!empty){
      if(q.scope.kind==='selection')for(const id of q.scope.sourceIds??[]){const source=await this.files.sources.getSource(id);await authorizeSource?.(id);if(!source.enabled||source.retention==='reference')throw new StoreError('Selected source is unavailable for file processing',409);}
      if(q.scope.evidenceIds?.length)await this.assertMaintenanceCurrent(q.scope.evidenceIds,q.scope,access);
    }
    const now=Date.now();for(const [key,p] of this.previews)if(p.expires<now)this.previews.delete(key);
    if(this.previews.size>=20)this.previews.delete(this.previews.keys().next().value!);
    const mime=q.type==='*/*'?'%':q.type.replace('*','%');
    const sourceIds=q.scope.kind==='selection'?q.scope.sourceIds:undefined,evidenceIds=q.scope.evidenceIds;
    const select=`SELECT v.control_seq,v.item_id AS capture_id FROM file_control_state h
      JOIN file_control_state v ON v.id='fv:'||h.item_id AND v.kind='file_version'
      JOIN pipeline_work_queue j ON j.id='fj:'||v.item_id AND j.kind='file_job'
      JOIN items c ON c.id=v.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
      WHERE h.kind='file_head' AND h.current AND v.control_seq>$1 AND v.metadata_json#>>'{manifest,item,mimeType}' LIKE $2
       AND ($3::text[] IS NULL OR v.metadata_json->>'source_id'=ANY($3))
       AND ($4::text[] IS NULL OR v.item_id=ANY($4)) AND ($5::text IS NULL OR c.device_id=$5)
       AND ($6::timestamptz IS NULL OR c.context_at>=$6) AND ($7::timestamptz IS NULL OR c.context_at<$7)
      ORDER BY v.control_seq LIMIT 256`;
    const items:{id:string;title:string;profileName:string;rule:AppliedFilePolicy['rule'];services:{name:string;execution:string}[];summarize:boolean;understandingEnabled:boolean;requiresOriginal:boolean;fingerprint:string}[]=[];let skipped=0;
    let cursor=0,bounded=false;
    for(;;){
     const rows=await this.files.store.db.all(select,[cursor,mime,sourceIds??null,evidenceIds??null,q.scope.deviceId??null,q.scope.after??null,q.scope.before??null]);
     if(!rows.length)break;
     for(const row of rows){cursor=Number(row.control_seq);const id=String(row.capture_id);
      try{await this.assertMaintenanceCurrent([id],q.scope,access);}catch(error){if(q.scope.kind==='selection'||q.scope.evidenceIds!==undefined)throw error;continue;}
      const file=await this.files.detail(id,false),selected=(await this.explain(id)).current;
      if(q.profileId&&selected.profile.id!==q.profileId)continue;
      if(selected.profile.processorId==='archive'||file.job?.state==='running'||file.job?.summary_state==='running'||file.job?.state==='cancelled'||file.job?.summary_state==='cancelled'||file.job?.state==='skipped'){skipped++;continue;}
      if(items.length===100){bounded=true;break;}
      items.push({id,title:file.item.title,profileName:selected.profile.name,rule:selected.rule,services:selected.services.map(({name,execution})=>({name,execution})),summarize:selected.profile.summarize,understandingEnabled:Boolean(await this.imageControl?.owns(id)&&this.imageControl?.settings().understandingEnabled),requiresOriginal:Boolean(await this.requiresOriginal(id)),fingerprint:await this.jobFingerprint(id)});
     }
     if(bounded||rows.length<256)break;
    }
    const token=randomUUID();this.previews.set(token,{revision:this.saved.revision,expires:now+600000,scope:q.scope,items:items.map(({id,fingerprint,requiresOriginal})=>({id,fingerprint,requiresOriginal}))});
    return {token,revision:this.view().revision,count:items.length,skipped,bounded,items:items.map(({fingerprint,...item})=>item)};
  }
  private async jobFingerprint(id:string){return sha256(JSON.stringify([await this.files.store.db.get(`SELECT ${FJ_COLS} FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'`,[fileJobId(id)]),this.options.analysisRevision?.(),await this.imageControl?.owns(id)?this.imageControl?.settings():null]));}
  private async reprocessPreview(raw:unknown,access?:MaintenanceAccess){
    const q=z.object({token:z.string().uuid()}).strict().parse(raw),preview=this.previews.get(q.token);
    if(!preview||preview.expires<Date.now()||preview.revision!==this.saved.revision)throw new StoreError(moteText("预览已过期或设置已改变，重新预览"),409);
    await this.assertMaintenanceCurrent(preview.items.map(item=>item.id),preview.scope,access);
    for(const item of preview.items)if(await this.jobFingerprint(item.id)!==item.fingerprint||Boolean(await this.requiresOriginal(item.id))!==item.requiresOriginal)throw new StoreError(moteText("文件状态已改变，重新预览"),409);
    return {token:q.token,preview};
  }
  private async completedReprocess(raw:unknown,access?:MaintenanceAccess){
    const {token}=z.object({token:z.string().uuid()}).strict().parse(raw),row=await this.files.store.db.get("SELECT id,operation_id,revision,state FROM task_records WHERE request_id=$1 AND kind='file-reprocess'",['file-reprocess:'+token]);
    if(!row)return;
    if(row.state==='stale'){
      // Publishing new extraction results invalidates the task's private input and
      // result along with other dependent products. The non-content receipt is
      // still a deduplication fact, provided every original remains readable.
      const ids=(await this.files.store.db.all("SELECT target_id FROM evidence_links WHERE owner_type='task' AND target_type IN ('item','capture') AND role='evidence' AND owner_id=$1",[row.id])).map(value=>String(value.target_id));
      await this.assertMaintenanceDependencies(ids,access);
      for(const id of ids)if(await this.files.store.db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_version'",[fileVersionId(id)]))await this.assertMaintenanceCurrent([id],{kind:'all'},access);
      const count=/^file-reprocess:[0-9a-f-]{36}:(\d{1,3})$/.exec(String(row.operation_id));
      if(!count||Number(count[1])>100)throw new StoreError('Maintenance command is no longer available',409);
      return {queued:Number(count[1])};
    }
    if(row.state!=='succeeded')throw new StoreError('Maintenance command is no longer available',409);
    const tasks=new TaskRecords(this.files.store),id=String(row.id),revision=Number(row.revision);
    const current=async (ids:readonly string[])=>await this.assertMaintenanceDependencies(ids,access);
    const input=await tasks.input<{scope:QueryScope;ids:string[]}>(id,revision,current);
    await this.assertMaintenanceCurrent(input.ids,input.scope,access);
    return (await tasks.result<{queued:number}>(id,revision,current))!;
  }
  async cancelPreview(token:string){
    z.string().uuid().parse(token);
    if(await this.files.store.db.get("SELECT 1 FROM task_records WHERE request_id=$1",['file-reprocess:'+token]))throw new StoreError('Maintenance command has already started',409);
    if(!this.previews.delete(token))throw new StoreError('Maintenance preview is unavailable',409);
    return {cancelled:true};
  }
  /** The preview freezes the targets; the caller still has to supply owner authority. */
  async reprocessTargets(raw:unknown,access?:MaintenanceAccess):Promise<readonly string[]>{return await this.completedReprocess(raw,access)?[]:(await this.reprocessPreview(raw,access)).preview.items.map(item=>item.id);}
  async reprocess(raw:unknown,access?:MaintenanceAccess){
    const completed=await this.completedReprocess(raw,access);if(completed)return completed;
    const {token,preview}=await this.reprocessPreview(raw,access),db=this.files.store.db;
    await db.transaction(async tx=>{
      await lockEvidence(tx,['file:reprocess:'+token]);
      const ids=preview.items.map(item=>item.id),tasks=new TaskRecords(this.files.store),dependencies={version:1 as const,complete:true as const,ids};
      const current=async (evidence:readonly string[])=>{await this.assertMaintenanceDependencies(evidence,access);await this.assertMaintenanceCurrent(ids,preview.scope,access);};
      const task=await tasks.create({operationId:'file-reprocess:'+token+':'+ids.length,kind:'file-reprocess',requestId:'file-reprocess:'+token,input:{scope:preview.scope,ids,revision:preview.revision},evidenceDependencies:dependencies},current);
      for(const item of preview.items){
        if(this.options.modelAuthority&&!this.options.modelAuthority.ownerIntent?.(item.id))throw new StoreError('Explicit model processing intent is required',409);
        const queued=await this.retry(item.id,'transcribe',!await this.imageControl?.owns(item.id),false,undefined,item.requiresOriginal);
        if(!queued.queued)throw new StoreError('Selected file cannot be processed',409);
        if(item.requiresOriginal&&(await db.run("UPDATE pipeline_work_queue SET revision='blocked',metadata_json=metadata_json||jsonb_build_object('error','snapshot_input_expired'),updated_at=$1 WHERE id=$2 AND kind='file_job'",[new Date().toISOString(),fileJobId(item.id)])).changes)await recordUpsertChange(db,item.id);
      }
      await tasks.saveResult(task.id,task.revision,{queued:ids.length},dependencies,current);

    });
    return {queued:preview.items.length};
  }
  private async project(step:ExecutionStep,phase:'pipeline'|'summary'){
    const id=String(step.input.captureId),state=step.state,db=this.files.store.db;
    if(!await this.validStep(step,phase)){
      this.programRuns.delete(step.id);
      // A replacement original deliberately invalidates the worker's read
      // grant. Publish only the terminal state of the displaced execution,
      // never its result or a status for a newer generation.
      if(phase==='pipeline'&&state==='superseded'&&step.error==='input_changed'){
        const changed=await db.run(`UPDATE pipeline_work_queue w SET revision='superseded',
          content_text='superseded',metadata_json=w.metadata_json||'{"error":"input_changed"}'::jsonb,updated_at=now()
          FROM files f JOIN file_control_state h ON h.kind='file_head' AND h.revision=f.source_id AND h.content_text=f.external_id
          WHERE w.id=$1 AND w.kind='file_job' AND w.item_id=f.id AND w.revision IN ('waiting','running')
            AND h.current AND h.item_id<>f.id AND EXISTS(SELECT FROM jobs WHERE id=$2 AND active AND state='superseded')`,
          [fileJobId(id),step.id]);
        if(changed.changes)await recordUpsertChange(db,id);
      }
      return;
    }
    {
      if(state==='running'){if(!this.programRuns.has(step.id))this.programRuns.set(step.id,performance.now());}
      else if(this.programRuns.has(step.id)){
        const started=this.programRuns.get(step.id)!;this.programRuns.delete(step.id);
        if(state!=='succeeded')this.log(state==='waiting'?'file.waiting':state==='blocked'?'file.blocked':state==='cancelled'||state==='superseded'?'file.cancelled':'file.failed',id,{operation:phase==='summary'?'summary':'file_process',attempt:step.attempts,category:step.error??state,durationMs:performance.now()-started,...(state==='waiting'?{retryAfterMs:Math.max(0,step.availableAt-Date.now())}:{})},state==='failed'?'error':'info');
      }
    }
    if(['succeeded','failed','cancelled','superseded'].includes(state)){
      const slot=phase==='summary'?'file-summary':'file-pipeline';
      const orphanIds=(await db.all("SELECT id FROM jobs WHERE operation_id=$1 AND active=true AND slot=$2 AND kind LIKE 'file-step.%' AND state='waiting'",['file:'+id,slot]) as {id:string}[]).map(r=>r.id);
      if(orphanIds.length)await this.engine.retireWaitingSteps(orphanIds,'superseded');
    }
    const nowIso=new Date().toISOString();
    if(phase==='summary'){await db.run("UPDATE pipeline_work_queue SET content_text=$1,metadata_json=metadata_json||jsonb_build_object('error',$2::text),updated_at=$3 WHERE id=$4 AND kind='file_job'",[state,['running','succeeded','blocked'].includes(state)&&step.error!=='processor_still_running'?null:step.error??null,nowIso,fileJobId(id)]);return;}
    const previous=(await db.get("SELECT revision AS state FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]))?.state;
    await db.run("UPDATE pipeline_work_queue SET revision=$1,metadata_json=metadata_json||jsonb_build_object('attempts',$2::int,'available_at',$3::bigint,'error',$4::text),updated_at=$5 WHERE id=$6 AND kind='file_job'",[state,step.attempts,step.availableAt,step.error??null,nowIso,fileJobId(id)]);
    if(previous!==undefined&&previous!==state)await recordUpsertChange(db,id);
    if(['failed','cancelled','superseded'].includes(state)&&['unsupported_format','processing_limit','cancelled','input_changed'].includes(step.error??''))await this.files.releaseSnapshotInput(id);
    if(state==='succeeded'){const withdrawn=await db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_semantic_withdrawal'",[`fsw:${id}`]);await db.run("UPDATE pipeline_work_queue SET content_text=$1,metadata_json=metadata_json||jsonb_build_object('stage','indexed'),updated_at=$2 WHERE id=$3 AND kind='file_job'",[withdrawn?'cancelled':'waiting',nowIso,fileJobId(id)]);if(previous!=='succeeded')await this.invalidate(id);if(!withdrawn)await this.enqueue(id,'summary',step.id);}
  }
  private async optionalSummary(id:string){
    try{
      const row=await this.files.store.db.get("SELECT (metadata_json#>>'{policy_json}') AS policy_json FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]),file=await this.files.version(id),manifest=JSON.parse(file.manifest);
      const applied:AppliedFilePolicy=await this.scopedPolicy(id,file.source_id,manifest.item.mimeType??'application/octet-stream',row?.policy_json?JSON.parse(String(row.policy_json)):undefined);
      if(applied.profile.processorId==='archive')return true;
      const settings=effectiveFileSettings(applied,this.policy(),this.saved.settings,this.runtime.registry);
      if(this.runtime.registry.get(applied.profile.processorId).allowSummary===false||!settings.summarize)return true;
      const transcriptRow=await this.files.store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND current=true AND revision IN ('transcript','dialogue') ORDER BY output_seq DESC LIMIT 1",[id]) as {json:string}|undefined;
      if(transcriptRow){
        const parsed=JSON.parse(transcriptRow.json) as {audioQuality?:FunasrAudioQuality;segments?:number;transcript?:{segments?:unknown[]}};
        const count=parsed.transcript?.segments?.length??parsed.segments;
        if(count===0&&(parsed.audioQuality?.classification==='digital_silence'||parsed.audioQuality?.classification==='no_valid_speech'))return true;
      }
      return false;
    }catch{return false;}
  }
  /** Correct current membership only; never reset attempts or execute old work. */
  private async reconcileSummaryMembership(){
    const db=this.files.store.db;
    const artifacts=await db.get("SELECT COUNT(*) c,COALESCE(MAX(output_seq),0) m FROM item_outputs WHERE kind='file_artifact' AND current=true AND revision IN ('transcript','dialogue')") as {c:number;m:number};
    const jobs=await db.get("SELECT COUNT(*) c,COALESCE(MAX(queue_seq),0) m FROM jobs WHERE active=true AND kind IN ('files.summary','files.pipeline')") as {c:number;m:number};
    const fileJobs=await db.get("SELECT COUNT(*) c,COALESCE(SUM(length(coalesce((metadata_json#>>'{policy_json}'),''))),0) p,COALESCE(count(*) FILTER (WHERE revision='succeeded'),0) s FROM pipeline_work_queue WHERE kind='file_job'") as {c:number;p:number;s:number};
    const key=JSON.stringify([this.reconciledEpoch,this.membershipVersion,artifacts.c,artifacts.m,jobs.c,jobs.m,fileJobs.c,fileJobs.p,fileJobs.s]);
    if(this.reconciledMembershipKey===key)return;
    await this.engine.reconcileActiveMembership(['files.summary','files.pipeline'],async step=>{
      const id=String(step.input.captureId);
      if(!await db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_version'",[fileVersionId(id)]))return;
      return step.kind==='files.summary'?await this.optionalSummary(id):(await this.configuration(id,'pipeline')).receipt.processorId==='archive';
    });
    this.reconciledMembershipKey=key;
  }
  private async enqueue(id:string,phase:'pipeline'|'summary',parentId?:string){
    const job=await this.files.store.db.get(`SELECT ${FJ_COLS} FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'`,[fileJobId(id)]);if(!job)return;
    const configuration=await this.configuration(id,phase),revision=configuration.fingerprint;
    if(!await this.files.store.db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_config_snapshot'",[`fcs:${id}:${revision}`])){const receipt=JSON.stringify(configuration.receipt),nowIso=new Date().toISOString();await this.files.store.db.run("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_config_snapshot',$3,'',$4,true,$5,$6) ON CONFLICT DO NOTHING",[`fcs:${id}:${revision}`,id,revision,receipt,nowIso,nowIso]);}
    if(phase==='summary'&&!parentId)parentId=(await this.engine.list({operationId:'file:'+id,kind:'files.pipeline',limit:100})).items.find(step=>step.state==='succeeded')?.id;
    const inputFingerprint=phase==='summary'?await fileSummaryInputFingerprint(this.files,id):undefined,ownerIntentId=await this.modelIntent(id,phase);
    const existing=await asyncFind((await this.engine.list({operationId:'file:'+id,kind:'files.'+phase,limit:100})).items,async step=>await this.validStep(step,phase));
    const stepId=await this.engine.enqueue('file:'+id,'files.'+phase,existing?.input??{captureId:id,revision,...(ownerIntentId?{ownerIntentId}:{}),...(inputFingerprint?{inputFingerprint}:{})},{id:existing?.id,generation:{slot:phase==='summary'?'file-summary':'file-pipeline',version:await this.modelGeneration(id,phase,revision,inputFingerprint)},optional:phase==='summary'?await this.optionalSummary(id):(await this.configuration(id,'pipeline')).receipt.processorId==='archive',dependencies:parentId?[parentId]:[],initial:{state:(phase==='pipeline'?job.state:job.summary_state)==='failed'?'waiting':(phase==='pipeline'?job.state:job.summary_state) as import('./execution-engine.js').ExecutionState,attempts:phase==='pipeline'?Number(job.attempts):0,availableAt:Number(job.available_at)}});
    if((phase==='pipeline'?job.state:job.summary_state)==='waiting'&&['succeeded','failed','cancelled','blocked','superseded'].includes((await this.engine.get(stepId))!.state))await this.engine.retry(stepId);
    return stepId;
  }
  private summaryDriftWatermark?:string;
  private async readSummaryDriftWatermark():Promise<string>{
    const db=this.files.store.db;
    const summaryRow=await db.get("SELECT COUNT(*) n,COALESCE(SUM(output_seq),0) s FROM item_outputs WHERE kind='file_artifact' AND revision='summary' AND current=true") as {n:number;s:number};
    const transcriptRow=await db.get("SELECT COUNT(*) n,COALESCE(SUM(output_seq),0) s FROM item_outputs WHERE kind='file_artifact' AND revision IN ('transcript','dialogue','refined-dialogue','corrected-dialogue','text','image-text') AND current=true") as {n:number;s:number};
    const chunkRow=await db.get("SELECT COUNT(*) n,COALESCE(MAX(chunk_seq),0) m FROM item_chunks WHERE (metadata_json#>>'{artifact_id}') IS NOT NULL") as {n:number;m:number};
    const overrideRow=await db.get("SELECT COUNT(*) n,COALESCE(MAX(updated_at)::text,'') u FROM file_control_state WHERE kind IN ('file_semantic_withdrawal','file_diarization_override')") as {n:number;u:string};
    return `${summaryRow.n}:${summaryRow.s}|${transcriptRow.n}:${transcriptRow.s}|${chunkRow.n}:${chunkRow.m}|${overrideRow.n}:${overrideRow.u}`;
  }
  private repairedTranscriptEpoch?:number;
  private async recoverShadowedTranscripts(){
    const epoch=this.files.sources.authorityEpoch();
    if(this.repairedTranscriptEpoch===epoch)return;
    // Older duplicate suppression marked both stages superseded. Only repair
    // a current provider extraction with its own intact, complete artifact.
    const restored=await this.files.store.db.transaction(async tx=>{
      const rows=await tx.all<{item_id:string}>(`WITH candidates AS (
        SELECT j.id FROM pipeline_work_queue j JOIN items i ON i.id=j.item_id
        WHERE j.kind='file_job' AND j.current AND j.revision='superseded' AND j.content_text='superseded'
          AND j.metadata_json @> '{"stage":"complete","error":"shadowed_duplicate"}'
          AND i.fingerprint IS NOT NULL AND i.deleted_at IS NULL AND NOT i.privacy_excluded AND i.canonical_item_id IS NULL
          AND ${visibleCaptureSql(this.files.store.db,'i',true)}
          AND EXISTS(SELECT FROM file_control_state h WHERE h.kind='file_head' AND h.current AND h.item_id=j.item_id)
          AND EXISTS(SELECT FROM item_outputs a WHERE a.item_id=j.item_id AND a.kind='file_artifact' AND a.current
            AND a.revision='transcript' AND a.metadata_json @> '{"providerSupplied":true,"complete":true,"coverage":"full"}')
        ORDER BY j.id LIMIT 8 FOR UPDATE OF j
      ) UPDATE pipeline_work_queue SET revision='succeeded',updated_at=now()
        WHERE id IN (SELECT id FROM candidates) RETURNING item_id`);
      if(rows.length)await writeChanges(tx,rows.map(row=>row.item_id),'upsert');
      return rows.length;
    });
    // A previously paused provider can become readable without a restart.
    if(restored<8)this.repairedTranscriptEpoch=epoch;
  }
  /** Intake discovery only; all claims, retry waits and provider execution live in the engine. */
  async prepare(){
    if(this.closing||this.stopping||this.engine.closed)return [];
    await this.recoverShadowedTranscripts();
    await this.recoverKnownMediaFacts();
    await this.startMediaReconciliation();
    await this.imageControl?.prepare();
    for(const row of await this.files.store.db.all("SELECT item_id AS capture_id FROM pipeline_work_queue WHERE kind='file_job' AND current=true AND revision NOT IN ('succeeded','cancelled','skipped') AND ((metadata_json#>>'{error}') IS NULL OR (metadata_json#>>'{error}')!='file_processor_version_unavailable') AND (metadata_json#>>'{policy_json}') IS NOT NULL")){
      if(await this.retiredAudioVersion(String(row.capture_id))){const fid=fileJobId(String(row.capture_id)),ts=new Date().toISOString();const changed=(await this.files.store.db.run("UPDATE pipeline_work_queue SET revision='waiting',metadata_json=metadata_json||jsonb_build_object('available_at',0,'error',null),updated_at=$1 WHERE id=$2 AND kind='file_job' AND revision IS DISTINCT FROM 'waiting'",[ts,fid])).changes;if(changed)await recordUpsertChange(this.files.store.db,String(row.capture_id));else await this.files.store.db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('available_at',0,'error',null),updated_at=$1 WHERE id=$2 AND kind='file_job'",[ts,fid]);}
    }
    const driftWatermark=await this.readSummaryDriftWatermark();
    if(driftWatermark!==this.summaryDriftWatermark){
      for(const row of await this.files.store.db.all("SELECT item_id AS capture_id,metadata_json::text AS json FROM item_outputs WHERE kind='file_artifact' AND revision='summary' AND current=true")){
        const id=String(row.capture_id),parsed=JSON.parse(String(row.json)) as {inputFingerprint?:unknown;transcriptFingerprint?:unknown};
        const transcriptChanged=typeof parsed.inputFingerprint!=='string'||typeof parsed.transcriptFingerprint!=='string'||parsed.transcriptFingerprint!==await fileSummaryTranscriptFingerprint(this.files,id);
        if(transcriptChanged){
          if(await this.files.store.db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_semantic_withdrawal'",[`fsw:${id}`])){if((await this.files.store.db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='file_artifact' AND revision='summary' AND current=true",[id])).changes)await recordUpsertChange(this.files.store.db,id);}
          else await invalidateFileSummary(this.files.store,id);
        }
      }
      this.summaryDriftWatermark=await this.readSummaryDriftWatermark();
    }
    if(this.options.mediaAssets)for(const row of await this.files.store.db.all("SELECT item_id AS capture_id FROM pipeline_work_queue WHERE kind='file_job' AND current=true AND revision='blocked' AND (metadata_json#>>'{error}')='model_missing'")){
      const id=String(row.capture_id);if(await this.imageControl?.owns(id)||(await this.configuration(id,'pipeline')).receipt.profileUnavailable)continue;
      const file=await this.files.detail(id,false),applied=await this.scopedPolicy(id,file.sourceId,file.item.mimeType??'application/octet-stream');
      const resolved=fileConfiguration(this.saved,file.sourceId,file.item.mimeType??'application/octet-stream',this.runtime.registry,applied);
      if(resolved.managedModels.length&&resolved.managedModels.every(role=>this.options.mediaAssets!.ready(role))&&(await this.files.store.db.run("UPDATE pipeline_work_queue SET revision='waiting',metadata_json=metadata_json||jsonb_build_object('available_at',0,'error',null),updated_at=$1 WHERE id=$2 AND kind='file_job'",[new Date().toISOString(),fileJobId(id)])).changes)await recordUpsertChange(this.files.store.db,id);
    }
    await this.reconcileConfigurations();await this.reconcileSummaryMembership();
    for(const row of await this.files.store.db.all("SELECT DISTINCT p.id FROM jobs p JOIN jobs child ON child.operation_id=p.operation_id AND child.active=true WHERE p.active=true AND p.kind='files.pipeline' AND p.state='waiting' AND child.kind LIKE 'file-step.%' AND child.state='failed' AND child.error='recovery_window_exhausted'")){
      const parent=await this.engine.get(String(row.id));if(parent&&await this.validStep(parent,'pipeline'))await this.engine.fail(parent.id,'recovery_window_exhausted');
    }
    // A settled request can release a newer configuration. Recheck the
    // observed block after looking up waits so a new owner decision wins.
    for(const row of await this.files.store.db.all(`SELECT item_id AS capture_id,revision AS state,content_text AS summary_state,metadata_json->>'error' AS error
      FROM pipeline_work_queue WHERE kind='file_job' AND metadata_json->>'error' IN ('processor_still_running','processor_response_unknown')
        AND (revision='blocked' OR content_text='blocked')`)){
      const id=String(row.capture_id);
      if((await this.processorWaits(id)).length)continue;
      const released=await this.files.store.db.run(`UPDATE pipeline_work_queue SET revision=CASE WHEN revision='blocked' THEN 'waiting' ELSE revision END,
        content_text=CASE WHEN content_text='blocked' THEN 'waiting' ELSE content_text END,
        metadata_json=metadata_json||jsonb_build_object('available_at',0,'error',null),updated_at=$1
        WHERE id=$2 AND kind='file_job' AND revision=$3 AND content_text=$4 AND metadata_json->>'error'=$5`,
        [new Date().toISOString(),fileJobId(id),row.state,row.summary_state,row.error]);
      if(released.changes&&row.state==='blocked')await recordUpsertChange(this.files.store.db,id);
    }
    const ordered=orderFileJobsDualLane(await asyncFilter((await selectDualLaneFileJobs(this.files.store.db,Date.now())),async job=>{
      if(await this.imageControl?.owns(job.captureId))return false;
      if(await isCaptureShadowed(this.files.store,job.captureId)){
        // A provider transcript can already be complete when the summary
        // reaches discovery. Suppression must not withdraw that extraction.
        await this.files.store.db.transaction(async tx=>{
          const changed=await tx.run(`UPDATE pipeline_work_queue SET
            revision=CASE WHEN revision='waiting' THEN 'superseded' ELSE revision END,
            content_text='superseded',metadata_json=metadata_json||'{"error":"shadowed_duplicate"}',updated_at=now()
            WHERE id=$1 AND kind='file_job' AND current AND revision=$2 AND content_text='waiting'`,
            [fileJobId(job.captureId),job.state]);
          if(changed.changes)await writeChanges(tx,[job.captureId],'upsert');
        });
        return false;
      }
      return true;
    }));
    return (await asyncMap(ordered,async job=>await this.enqueue(job.captureId,job.state==='succeeded'?'summary':'pipeline'))).filter((id):id is string=>Boolean(id));
  }
  async tick(){
    await this.runtime.ready;
    if(this.stopping||this.closing)return;
    const revision=this.saved.revision,first=await this.prepare();
    await this.imageControl?.tick();
    if(this.stopping||this.closing||revision!==this.saved.revision)return;
    // Admission can claim a file between the two candidate reads. Include
    // work already in flight, which no longer has a waiting file projection.
    const pending=await this.prepare();
    const active=await this.files.store.db.all<{id:string}>(`SELECT id FROM jobs
      WHERE active AND state='running' AND kind IN ('files.pipeline','files.summary')`);
    const ids=[...new Set([...first,...pending,...active.map(row=>row.id)])];
    await this.engine.drain(ids);
    if(this.stopping||this.closing||revision!==this.saved.revision)return;
    const summaries=await asyncFlatMap(ids,async id=>{
      const step=await this.engine.get(id);
      return step?(await this.engine.list({operationId:step.operationId,kind:'files.summary',limit:100})).items.map(s=>s.id):[];
    });
    await this.engine.drain([...await this.prepare(),...summaries]);
  }
  private async exists(id:string,revision:string,phase:'pipeline'|'summary'='pipeline'){
    if(this.stopping||!await this.files.readableFile(id)||!await fileAttachmentAvailable(this.files.store,id))return false;
    const version=await this.files.version(id),file=JSON.parse(version.manifest);if(file.item.layer==='snapshot'&&((!(await this.files.sources.getSource(file.sourceId)).enabled||(await this.files.sources.getSource(file.sourceId)).retention==='reference')||(await this.files.sources.getItem(file.sourceId,file.item.externalId))?.revision!==file.item.revision))return false;
    return revision===(await this.configuration(id,phase)).fingerprint&&Boolean(await this.files.readableFile(id));
  }
  private async validInput(input:Record<string,unknown>,phase:'pipeline'|'summary'){
    const id=String(input.captureId);
    return input.ownerIntentId===await this.modelIntent(id,phase)&&await this.exists(id,String(input.revision),phase)&&(phase!=='summary'||!await this.files.store.db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_semantic_withdrawal'",[`fsw:${id}`])&&input.inputFingerprint===await fileSummaryInputFingerprint(this.files,id));
  }
  private async validStep(step:ExecutionStep,phase:'pipeline'|'summary'){return await this.validInput(step.input,phase);}
  async artifact(id:string){
    const row=await this.files.store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE id=$1 AND kind='file_artifact'",[id]) as {json:string}|undefined;
    if(!row)throw new StoreError('Processing input artifact is missing',409);
    const parsed=JSON.parse(row.json);
    const payload=parsed?.output?.payload;
    if(payload&&typeof payload==='object'&&payload.operation==='diarize'&&!('checkpoint' in payload)&&typeof payload.checkpointSha256==='string'&&Array.isArray(parsed.inputArtifacts)&&typeof parsed.inputArtifacts[0]==='string'){
      const sourceRow=await this.files.store.db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE id=$1 AND kind='file_artifact'",[parsed.inputArtifacts[0]]) as {json:string}|undefined;
      if(sourceRow){
        const recognition=JSON.parse(sourceRow.json)?.output?.payload;
        if(recognition?.checkpoint?.sha256===payload.checkpointSha256){
          const {checkpointSha256:_sha,...rest}=payload;
          parsed.output={...parsed.output,payload:{...rest,checkpoint:recognition.checkpoint}};
        }
      }
    }
    return parsed;
  }
  private async transcript(id:string):Promise<Transcript>{return transcriptSchema.parse((await this.artifact(id)).transcript);}
  private async saveArtifact(id:string,kind:string,payload:unknown,revision:string,transcript?:Transcript){
    const db=this.files.store.db,artifactId=randomUUID(),json=JSON.stringify(payload),nowIso=new Date().toISOString();
    const retired=(await db.all("SELECT id FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND revision=$2 AND current=true",[id,kind]) as {id:string}[]).map(r=>r.id);
    await db.run("UPDATE item_outputs SET current=false,updated_at=$1 WHERE item_id=$2 AND kind='file_artifact' AND revision=$3",[nowIso,id,kind]);
    if(retired.length)await db.transaction(async tx=>await recordActionChunkChangesForArtifacts(tx,retired));
    await db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact',$3,$4,$5,true,$6,$7)",[artifactId,id,kind,revision,json,nowIso,nowIso]);
    await recordUpsertChange(db,id);
    if(transcript){
      await writeFileTranscriptChunks(this.files.store,id,artifactId,transcript,{kind});
      // This is a projection over the current head. It never claims semantic
      // coverage and does not change a superseded file's directory entry.
      if(['text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue'].includes(kind)){
        const coverage=!transcript.segments.length?'catalog':transcript.extraction?transcript.extraction.status==='ready'?'full':'lightweight':transcript.coverage&&transcript.coverage!=='full'?'lightweight':'full';
        const now=new Date().toISOString();
        await db.run(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
          VALUES($1,'','file_coverage','1',$2,'{}',true,$3,$4) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,updated_at=excluded.updated_at`,[`file_coverage:${id}`,coverage,now,now]);
      }
    }
    const outputKind=mapFileArtifactKindToOutputKind(kind);
    if(outputKind&&await db.get('SELECT 1 FROM items WHERE id=$1',[id])){
      const text=extractTranscriptText(transcript,payload);
      if(text){
        await new IngestPipeline(db).recordOutput({itemId:id,kind:outputKind,revision,contentText:text,metadata:{sourceArtifactKind:kind,artifactId}});
      }
    }
    return artifactId;
  }
  private async step(id:string,name:string,processor:string,version:string,key:unknown,revision:string,execute:ProcessorTask<unknown>,save:(value:unknown)=>Promise<string>,reuseByContent=false,issuedCall=true,callPolicy:ExecutionPolicy=EXECUTION_POLICIES.localProcessing){
    this.assertOpen();
    const installationEpoch=this.runtime.registry.epochs.get(processor),stageKey=processor+'@'+version,stageEpoch=this.runtime.recipes.epochs.get(stageKey);
    const db=this.files.store.db,fingerprint=sha256(JSON.stringify(key)),rawOld=await db.get("SELECT content_text AS state,metadata_json::text metadata_json FROM pipeline_work_queue WHERE id=$1 AND kind='file_step'",[`fstp:${id}:${name}`]) as {state:string;metadata_json:string}|undefined;
    const oldMeta=rawOld?JSON.parse(rawOld.metadata_json) as {fingerprint:string;artifact_id:string|null;attempts:number}:undefined;
    const old:Step|undefined=rawOld?{fingerprint:oldMeta!.fingerprint,state:rawOld.state,artifact_id:oldMeta!.artifact_id,attempts:oldMeta!.attempts}:undefined;
    const descriptor=this.runtime.registry.list().find(p=>p.id===processor);
    const validCachedArtifact=async (artifactId:string|null|undefined):Promise<string|undefined>=>{
      if(!artifactId||!await db.get("SELECT 1 FROM item_outputs WHERE id=$1 AND kind='file_artifact'",[artifactId]))return undefined;
      if(name==='extract'){
        // Legacy FunASR checkpoints (e.g. containing retired sdkWheelSha256 or
        // superseded model manifest digests) stay readable, but cannot be
        // re-diarized by the current worker; miss cache so explicit retry refreshes extract.
        const payload=(await this.artifact(artifactId)).output;
        if(payload?.type?.id===funasrTranscriptOutput.id){
          try{
            const parsed=parseFunasrResponse(payload.payload);
            if(parsed.status!=='succeeded'||parsed.operation!=='recognize')return undefined;
            const checked=funasrIdentitySchema.safeParse(parseFunasrArchive(parsed.checkpoint).identity);
            if(!checked.success)return undefined;
            if(descriptor?.managedModel==='dialogue'&&!isDeepStrictEqual(checked.data.models,mediaModelIdentities('dialogue')))return undefined;
          }catch{return undefined;}
        }
      }
      return artifactId;
    };
    const cached=Boolean(old?.state==='succeeded'&&old.fingerprint===fingerprint&&await validCachedArtifact(old.artifact_id));
    if(cached)this.log('file.cached',id,{operation:name as Operation},'debug');
    const active=this.execution.getStore();if(!active)throw new StoreError('File step needs an execution grant',409);
    const settings=(await this.executionSettings(id,'pipeline')).effective;
    const extractionInput=name==='extract'?await fileExtractionInput(this.files,id):undefined;
    const extractionCurrent=async ()=>name!=='extract'||Boolean(extractionInput)&&isDeepStrictEqual(extractionInput,await fileExtractionInput(this.files,id));
    const stage:MediaStage=descriptor?.stage==='diarize'?'diarize':descriptor?.serviceKind==='image'?'ocr':'transcribe';
    const managed=descriptor?.managedModel==='dialogue'||['audio.http','audio.local-dialogue','audio.diarize','image.http'].includes(processor);
    let reused=false,returned:{token:string;attempt:number}|undefined;
    const endpoint=descriptor&&(descriptor.serviceKind==='asr'||descriptor.stage==='diarize')&&isLoopback(settings.endpoint)?settings.endpoint:undefined;
    const stepId=sha256(JSON.stringify(['file-step',id,name,fingerprint,...(await this.modelIntent(id,'pipeline')?[await this.modelIntent(id,'pipeline')]:[])])),started=performance.now(),requestId=this.options.diagnostics?.requestId()??randomUUID(),timeoutMs=callPolicy===EXECUTION_POLICIES.modelCall?null:this.saved.settings.timeoutMs;
    const nowIso=new Date().toISOString(),retainedArtifactId=old&&old.fingerprint===fingerprint&&cached?old.artifact_id:null;
    await db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_step',$3,'waiting',$4,true,$5,$6)
      ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`,[`fstp:${id}:${name}`,id,name,JSON.stringify({processor,version,fingerprint,state:old?.state??'waiting',attempts:old?.attempts??0,artifact_id:retainedArtifactId,error:null,updated_at:nowIso}),nowIso,nowIso]);
    return await this.engine.runStep({id:stepId,operationId:'file:'+id,kind:'file-step',pool:'file-work',input:{captureId:id,name,fingerprint,...(await this.modelIntent(id,'pipeline')?{ownerIntentId:await this.modelIntent(id,'pipeline')}:{})},generation:{slot:'file-pipeline',version:await this.modelGeneration(id,'pipeline',revision)},signal:active.signal,policy:issuedCall?callPolicy:EXECUTION_POLICIES.deterministic,...(endpoint?{resourceKeys:[this.processorAdmission.resourceKey(endpoint)],admit:()=>{const preparing=this.preparationWait(descriptor!,endpoint);if(preparing)return preparing;try{this.processorAdmission.check(endpoint);}catch(error){if(error instanceof ProviderFailure)return new ExecutionFailure('waiting',error.details.code,error.details.retryAfterMs);throw error;}}}:{}),classify:error=>error instanceof StoreError&&error.statusCode===409?new ExecutionFailure('blocked','processor_not_configured'):error instanceof StoreError&&error.statusCode===413?new ExecutionFailure('permanent','processing_limit'):error instanceof StoreError&&error.statusCode===422?new ExecutionFailure('permanent','unsupported_format'):new ExecutionFailure('permanent','step_failed'),timeoutMs,cached:Boolean(cached),initialAttempts:old?.fingerprint===fingerprint?old.attempts:0,validate:async ()=>await this.exists(id,revision)&&await extractionCurrent(),
      onFailedReplay:async child=>{
        if(!managed||stage==='ocr'||child.error!=='step_failed')return;
        // The parent grant pins its own row, authorization and inputs. Lock
        // the rebound child next, then consume the settlement with the retry.
        await active.grant.commit(async ()=>{
          active.signal.throwIfAborted();
          db.assertAtCommit(()=>active.signal.throwIfAborted());
          const target=await db.get<{failed_at:string}>(`
            SELECT s.updated_at::text AS failed_at FROM jobs s
            JOIN jobs parent ON parent.operation_id=s.operation_id AND parent.slot=s.slot AND parent.generation=s.generation
            WHERE parent.id=$1 AND parent.active AND parent.state='running' AND parent.kind='files.pipeline'
              AND s.id=$2 AND s.active AND s.slot='file-pipeline' AND s.input=$3
              AND s.state='failed' AND s.error='step_failed' AND s.attempts=$4
            FOR UPDATE OF s`,[active.step.id,child.id,JSON.stringify(child.input),child.attempts]);
          if(target&&await extractionCurrent()&&await this.mediaCalls.consumeTimeout(child,stage,target.failed_at))
            await this.engine.retry(child.id,false);
        });
      },
      // A queued stage can be dispatched by another job's completion. Retain
      // this file program's scope, including its own cancellation signal.
      execute:async signal=>await this.execution.run(active,async()=>{
        returned=undefined;
        // Lookup stays inside the existing authorized execution. The engine
        // validates again before publishing the new origin's own artifact.
        const cachedOutput=reuseByContent&&name==='extract'?await readFileExtractionCache(this.files,id,fingerprint,processor,version,defaultFileOutput(descriptor!),this.runtime.outputs,Boolean(descriptor?.output)):undefined;
        reused=Boolean(cachedOutput);this.log(reused?'file.cached':'file.step.started',id,{operation:name as Operation,requestId},'debug');if(cachedOutput)return cachedOutput.value;
        const current=(await this.engine.get(stepId))!,fence=this.engine.executionFence(stepId);
        const url=managed?new URL(stage==='ocr'?settings.imageEndpoint||this.media.ocrEndpoint:settings.endpoint||this.media.asrEndpoint):undefined;if(stage==='diarize'&&url)url.pathname=url.pathname.replace(/\/transcribe\/?$/,'/diarize');
        const media=url?{step:current,generation:revision,endpoint:url.toString(),apiKey:settings.apiKey??'',stage,
          returned:(token:string)=>{if(stage!=='ocr'||!signal.aborted)returned={token,attempt:current.attempts};},
          assert:async ()=>{signal.throwIfAborted();if(!await this.exists(id,revision)||!await this.engine.isCurrentGrant(stepId,fence))throw new ExecutionFailure('stale','input_changed');}}:undefined;
        const run=async ()=>issuedCall
          ?this.waitForProcessor(id,execute,descriptor?.awaitResponseOnCancel!==true,timeoutMs,media)
          :this.trackPhysical(execute(signal,undefined,invokeProcessor));
        return endpoint?await this.processorAdmission.run(endpoint,run):await run();
      }),
      commit:async value=>{
        if(!await extractionCurrent())throw new ExecutionFailure('stale','input_changed');
        if(stageEpoch&&!this.runtime.recipes.epochs.matches(stageKey,stageEpoch))throw new ExecutionFailure('blocked','processor_instance_unavailable');
        if(installationEpoch&&!this.runtime.registry.epochs.matches(processor,installationEpoch))throw new ExecutionFailure('blocked','processor_instance_unavailable');
        const artifactId=await save(value);
        if(!await extractionCurrent()||!await this.exists(id,revision))throw new ExecutionFailure('stale','input_changed');
        if(stageEpoch&&!this.runtime.recipes.epochs.matches(stageKey,stageEpoch)||installationEpoch&&!this.runtime.registry.epochs.matches(processor,installationEpoch))throw new ExecutionFailure('blocked','processor_instance_unavailable');
        if(reused){await db.run("UPDATE item_outputs SET metadata_json=metadata_json||jsonb_build_object('reuse',$1::jsonb),updated_at=$2 WHERE id=$3 AND kind='file_artifact'",[JSON.stringify({kind:'same-original-extraction',processor,version,fingerprint}),new Date().toISOString(),artifactId]);await recordUpsertChange(db,id);}
        await db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('artifact_id',$1::text) WHERE id=$2 AND kind='file_step'",[artifactId,`fstp:${id}:${name}`]);await this.completeMediaStep(stepId);await this.invalidate(id);
        this.log('file.step.completed',id,{operation:name as Operation,requestId,durationMs:performance.now()-started});
      },
      read:async ()=>{if(!await extractionCurrent())return;const row=await db.get("SELECT (metadata_json#>>'{artifact_id}') AS artifact_id FROM pipeline_work_queue WHERE id=$1 AND kind='file_step' AND (metadata_json#>>'{fingerprint}')=$2",[`fstp:${id}:${name}`,fingerprint]);return await validCachedArtifact(row?.artifact_id?String(row.artifact_id):undefined);},
      project:async step=>{
        if(!await this.exists(id,revision))return;
        const ts=new Date().toISOString();
        await db.run("UPDATE pipeline_work_queue SET content_text=$1,metadata_json=metadata_json||jsonb_build_object('state',$2::text,'attempts',$3::int,'error',$4::text,'updated_at',$5::text),updated_at=$6 WHERE id=$7 AND kind='file_step' AND (metadata_json#>>'{fingerprint}')=$8",[step.state,step.state,step.attempts,step.error??null,ts,ts,`fstp:${id}:${name}`,fingerprint]);
        if(step.state==='running')await db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('stage',$1::text),updated_at=$2 WHERE id=$3 AND kind='file_job'",[name,ts,fileJobId(id)]);
        if(step.state==='failed'){
          const response=returned;
          if(response&&response.attempt===step.attempts){
            // The same cleanup write may have aborted artifact publication.
            // Roll back only cleanup and its wait-release hook on failure.
            try{await db.transaction(()=>this.completeMediaStep(step.id,response));}
            catch{db.afterCommit(()=>{active.failedPublication=step.id;});}
          }
          this.log('file.step.failed',id,{operation:name as Operation,requestId,category:step.error??'step_failed',durationMs:performance.now()-started},'error');
        }
      },
    });
  }
  private async executionSettings(id:string,phase:'pipeline'|'summary'){
    if(phase==='pipeline'&&await this.retiredAudioVersion(id))throw new ExecutionFailure('blocked','file_processor_version_unavailable');
    const db=this.files.store.db,base=structuredClone(this.saved.settings),configuration=await this.configuration(id,phase),revision=configuration.fingerprint;
    if(configuration.receipt.profileUnavailable)throw new ExecutionFailure('blocked','processor_not_configured');
    const stored=await db.get(`SELECT ${FJ_COLS} FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'`,[fileJobId(id)]) as Job|undefined;if(!stored)throw new StoreError('File job unavailable',404);
    const job={...stored,state:phase==='summary'?'succeeded':'waiting',attempts:Math.max(0,(this.execution.getStore()?.step.attempts??stored.attempts)-1)},file=await this.files.detail(id),mime=file.item.mimeType??'application/octet-stream';
      if(!base.enabled)throw new ExecutionFailure('blocked','not_configured');
      let applied:AppliedFilePolicy,settings=base,parameters:Record<string,string|number|boolean|null>={};
      let processorId:string|undefined,effective=base;
      try{
        applied=await this.scopedPolicy(id,file.sourceId,mime,job.state==='succeeded'&&job.policy_json?JSON.parse(job.policy_json):undefined,revision);
        processorId=applied!.profile.processorId;parameters=processorId==='archive'?applied!.profile.parameters:effectiveProcessorParameters(this.runtime.registry.get(processorId),applied!.profile.parameters);
        if(processorId!=='archive')settings=effectiveFileSettings(applied!,this.policy(),base,this.runtime.registry);
        if(!processorId||processorId==='archive'){this.log('file.blocked',id,{category:processorId==='archive'?'archive_only':'unsupported_format'},processorId==='archive'?'info':'warn');await db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('policy_json',$1::text),updated_at=$2 WHERE id=$3 AND kind='file_job'",[applied?JSON.stringify(applied):null,new Date().toISOString(),fileJobId(id)]);this.membershipVersion++;throw new ExecutionFailure('blocked',processorId==='archive'?'archive_only':'unsupported_format');}
        const processor=this.runtime.registry.get(processorId);
        effective={...settings,audioProcessor:processorId,...(processor.localOnly&&processor.serviceKind==='asr'&&!applied?{endpoint:settings.localEndpoint,apiKey:settings.localWorkerApiKey??(this.options.mediaAssets&&settings.localEndpoint===this.media.asrEndpoint?this.media.workerToken:undefined)}:{})};
        if(processor.localOnly&&processor.serviceKind&&!processor.optionalService&&!isLoopback(effective.endpoint))throw new StoreError('Local processing requires a loopback service',409);
      }catch(error){if(error instanceof ExecutionFailure)throw error;this.log('file.blocked',id,{category:'not_configured'},'warn');throw new ExecutionFailure('blocked','processor_not_configured');}
    return {db,base,revision,job,file,mime,applied,settings,parameters,processorId:processorId!,effective};
  }
  private preparationWait(processor:Pick<FileProcessor,'managedModel'>,endpoint:string){
    if(processor.managedModel&&this.options.mediaPreparation?.preparing(processor.managedModel,endpoint))return new ExecutionFailure('waiting','worker_not_ready',PROCESSOR_BUSY_RECHECK_MS);
  }
  private async admit(id:string,phase:'pipeline'|'summary'){
    if((await this.processorWaits(id)).length)return new ExecutionFailure('blocked',(await this.cancellation(id)).wait==='running'?'processor_still_running':'processor_response_unknown');
    // A prior model-bound execution already established the reason for this
    // wait. This original cannot be processed automatically right now (switch
    // off, excluded source or ineligible receipt); avoid claiming and
    // reprojecting it on every timer while preserving explicit owner retry.
    if(phase==='pipeline'&&(await this.files.store.db.get("SELECT (metadata_json#>>'{error}') AS error FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]))?.error==='background_model_authorization_required'&&
      !await this.modelIntent(id,phase)&&await this.options.modelAuthority?.deniedOriginal?.(id))
      return new ExecutionFailure('waiting','background_model_authorization_required',BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS);
    try{
      const {db,mime,settings,processorId,effective}=await this.executionSettings(id,phase);
      if(phase==='summary'){
        if(this.runtime.registry.get(processorId).allowSummary===false||!settings.summarize||(!this.summarize&&!this.options.analyze)){
          const category='summary_disabled';this.log('file.blocked',id,{operation:'summary',category});return new ExecutionFailure('blocked',category);
        }
      }else{
        if((await this.files.detail(id,false)).item.layer==='snapshot'&&!await this.files.store.db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_snapshot_input'",[`fsi:${id}`])&&((await db.get("SELECT (metadata_json#>>'{error}') AS error FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]))?.error==='snapshot_input_expired'||!await this.files.store.db.get("SELECT 1 FROM pipeline_work_queue s JOIN item_outputs a ON a.id=(s.metadata_json#>>'{artifact_id}') AND a.kind='file_artifact' WHERE s.id=$1 AND s.kind='file_step' AND s.content_text='succeeded' AND a.content_text=$2 AND a.metadata_json->>'snapshot'='true'",[`fstp:${id}:extract`,(await this.configuration(id,'pipeline')).fingerprint])))return new ExecutionFailure('blocked','snapshot_input_expired');
        const processor=this.runtime.registry.get(processorId);
        try{this.runtime.recipes.resolve(defaultFileRecipe(processor),{semanticTurns:settings.semanticTurns,deduplicate:(await this.executionSettings(id,'pipeline')).parameters.deduplicate!==false});this.runtime.outputs.get(defaultFileOutput(processor));}catch{return new ExecutionFailure('blocked','file_capability_unavailable');}
        if(processor.stage!=='extract'||!processor.mediaTypes.some(t=>t.endsWith('/')?mime.startsWith(t):t===mime||t.endsWith('/*')&&mime.startsWith(t.slice(0,-1))))return new ExecutionFailure('blocked','unsupported_format');
        const stages=[processor,...(processor.dialogue?[this.runtime.registry.get(settings.diarizationProcessor)]:[])];
        for(const stage of stages){const preparing=this.preparationWait(stage,effective.endpoint);if(preparing)return preparing;}
        if(stages.some(stage=>stage.managedModel&&effective.endpoint===this.media.asrEndpoint&&this.options.mediaAssets&&!this.options.mediaAssets.ready(stage.managedModel)))return new ExecutionFailure('blocked','model_missing');
      }
    }catch(error){return error instanceof ExecutionFailure?error:new ExecutionFailure('blocked','processor_not_configured');}
  }
  private async runFile(step:ExecutionStep,executionSignal:AbortSignal){
    const id=String(step.input.captureId),{db,revision,job,file,mime,applied,settings,parameters,processorId,effective}=await this.executionSettings(id,'pipeline');
    const budget=settings.maxAudioMinutes*60000,signal=AbortSignal.any([executionSignal,this.abort.signal]),processor=this.runtime.registry.get(processorId);
    await db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('config_revision',$1::text),updated_at=$2 WHERE id=$3 AND kind='file_job'",[revision,new Date().toISOString(),fileJobId(id)]);
    if(applied){await db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('policy_json',$1::text),updated_at=$2 WHERE id=$3 AND kind='file_job'",[JSON.stringify(applied),new Date().toISOString(),fileJobId(id)]);this.membershipVersion++;}
    const outputType=this.runtime.outputs.get(defaultFileOutput(processor));
    const decodeOutput=(value:unknown)=>{const payload=outputType.parse(value);return {payload,transcript:transcriptSchema.parse(outputType.project(payload)),kind:outputType.kind};};
    const hotwords=mime.startsWith('audio/')?await this.options.hotwordsForFile?.({id,title:file.item.title,mimeType:mime,sourceId:file.sourceId}):undefined;
    const callMetadata=mime.startsWith('audio/')?parseCallRecordingFilename(file.item.title):undefined;
    const input:ProcessorInput={parameters,file:{id,title:file.item.title,mimeType:mime,sizeBytes:file.sizeBytes,sha256:file.sha256},settingsFingerprint:processorSettingsFingerprint(processor,effective,parameters),settings:effective,signal,maxAudioMs:Math.max(1,budget),...(hotwords?.length?{hotwords}:{}),readOriginal:()=>this.guardedOriginal(id,signal,()=>this.assertOpen())};
    const started=performance.now();this.log('file.started',id,{operation:'file_process',attempt:job.attempts+1,bytes:file.sizeBytes});
    try{
      const outputArtifact=await this.runtime.recipes.run(defaultFileRecipe(processor),{semanticTurns:settings.semanticTurns,deduplicate:parameters.deduplicate!==false},(stage,dependencies)=>{
        this.assertOpen();signal.throwIfAborted();
        const read=(name:string)=>{const artifactId=dependencies[name];if(!artifactId)throw new StoreError('File stage input is missing',409);return artifactId;};
        const allowedArtifact=async (artifactId:string)=>{
          const direct=Object.values(dependencies);
          if(direct.includes(artifactId))return true;
          for(const depId of direct){
            const inputs=(await this.artifact(depId) as {inputArtifacts?:unknown}).inputArtifacts;
            if(Array.isArray(inputs)&&inputs.includes(artifactId))return true;
          }
          return false;
        };
        const context:FileRecipeContext={input,dependencies,readArtifact:async artifactId=>{this.assertOpen();signal.throwIfAborted();if(!await allowedArtifact(artifactId))throw new StoreError('Artifact is outside stage inputs',409);return await this.artifact(artifactId);},
          transform:async (type,execute,options)=>await this.step(id,stage.name,stage.stage.id,stage.stage.version,[file.sha256,dependencies,type,revision],revision,execute,async value=>{
            const decoded=this.runtime.outputs.decode(type,value),coverage=transcriptCoverage(decoded.transcript);return await this.saveArtifact(id,decoded.kind,{transcript:decoded.transcript,output:{type,payload:decoded.payload},...(decoded.kind==='dialogue'?{uncorrected:true,semanticGrouping:false}:{}),complete:coverage==='full',coverage,inputArtifacts:Object.values(dependencies),snapshot:file.item.layer==='snapshot'},revision,decoded.transcript);
          },false,!options?.deterministic),
          builtin:async operation=>{
            this.assertOpen();signal.throwIfAborted();
            if(operation==='extract')return await this.step(id,stage.name,processor.id,processor.version,[await fileExtractionInput(this.files,id),processor.id,processor.version,stage.stage,defaultFileOutput(processor),processorSettingsFingerprint(processor,effective,parameters),this.modelVersion(processor,effective),...(mime.startsWith('audio/')?[budget]:[])],revision,
              async (processorSignal,request,callProcessor)=>{
                const connection=this.mediaConnection(processor,applied,effective),invoke=async (authorizedSignal:AbortSignal,assertCurrent:()=>void|Promise<void>)=>await callProcessor(processor,{...input,signal:authorizedSignal,request,authorizeModel:assertCurrent,readOriginal:()=>this.guardedOriginal(id,authorizedSignal,assertCurrent)});
                const raw=await(connection?await this.runModelStage({operationId:step.operationId,captureId:id,stage:processor.id==='image.http'?'ocr':'asr',connection,ownerIntentId:await this.modelIntent(id,'pipeline')},processorSignal,invoke):await callProcessor(processor,{...input,signal:processorSignal,request})),decoded=decodeOutput(raw);
                if(mime.startsWith('audio/')&&decoded.transcript.durationMs>budget)throw new StoreError('Audio budget exceeded',413);
                return processor.output?raw:decoded.transcript;
              },async value=>{
                const decoded=decodeOutput(value),transcript=decoded.transcript,coverage=transcriptCoverage(transcript);
                if(mime.startsWith('audio/')&&transcript.durationMs>budget)throw new StoreError('Audio budget exceeded',413);
                const retiredAll=(await db.all("SELECT id FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND current=true",[id]) as {id:string}[]).map(r=>r.id);
                await db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='file_artifact'",[id]);
                if(retiredAll.length){await db.transaction(async tx=>await recordActionChunkChangesForArtifacts(tx,retiredAll));await recordUpsertChange(db,id);}
                await db.run("UPDATE item_outputs SET content_text='stale' WHERE kind='file_review' AND item_id=$1",[id]);
                let audioQuality:FunasrAudioQuality|undefined;
                if(processor.output?.id===funasrTranscriptOutput.id){
                  try{
                    const parsed=parseFunasrResponse(value);
                    if(parsed.status==='succeeded'&&parsed.operation==='recognize')audioQuality=parseFunasrArchive(parsed.checkpoint).audioQuality;
                  }catch{/* Optional audioQuality metadata never blocks saving a valid checkpoint. */}
                }
                return await this.saveArtifact(id,processor.output?decoded.kind:mime.startsWith('audio/')?'transcript':mime.startsWith('image/')?'image-text':'text',
                  {transcript,output:{type:defaultFileOutput(processor),...(processor.output?{payload:decoded.payload}:{})},durationMs:transcript.durationMs,segments:transcript.segments.length,complete:coverage==='full',coverage,processor:processor.id,processorVersion:processor.version,uncorrected:true,snapshot:file.item.layer==='snapshot',...(audioQuality?{audioQuality}:{}),...(callMetadata?.isCallRecording?{callMetadata}:{})},revision,transcript);
              },processor.reuseByContent===true&&job.reuse_allowed!==0);
            if(operation==='diarize'){
              const extractId=read('extract'),raw=await this.transcript(extractId),diarizer=this.runtime.registry.get(settings.diarizationProcessor);
              if(diarizer.stage!=='diarize'||diarizer.localOnly&&!isLoopback(effective.endpoint))throw new StoreError('Dialogue requires a compatible diarization plugin and service',409);
              const native=processor.output?.id===funasrTranscriptOutput.id;
              const recognition=native?parseFunasrResponse((await this.artifact(extractId)).output?.payload):undefined;
              if(recognition&&(recognition.status!=='succeeded'||recognition.operation!=='recognize'))throw new StoreError('Complete recognition checkpoint required',409);
              const checkpoint=recognition?.status==='succeeded'?recognition.checkpoint:undefined;
              return await this.step(id,stage.name,diarizer.id,diarizer.version,[file.sha256,diarizer.id,diarizer.version,stage.stage,processorSettingsFingerprint(diarizer,effective,{speakerCount:settings.speakerCount,speakerMin:settings.speakerMin,speakerMax:settings.speakerMax}),this.modelVersion(diarizer,effective),...(checkpoint?[extractId,checkpoint.sha256]:[])],revision,
                async (processorSignal,request,callProcessor)=>await this.runModelStage({operationId:step.operationId,captureId:id,stage:'diarization',connection:this.mediaConnection(diarizer,applied,effective),ownerIntentId:await this.modelIntent(id,'pipeline')},processorSignal,async (authorizedSignal,assertCurrent)=>await callProcessor(diarizer,{...input,recognition:checkpoint,signal:authorizedSignal,request,authorizeModel:assertCurrent,readOriginal:()=>this.guardedOriginal(id,authorizedSignal,assertCurrent),maxAudioMs:Math.min(budget,Math.ceil(raw.durationMs)+1000)})),async value=>{
                  const response=native?parseFunasrResponse(value):undefined;
                  if(response&&(response.status!=='succeeded'||response.operation!=='diarize'||response.checkpoint.sha256!==checkpoint?.sha256))throw new StoreError('Diarization changed its persisted recognition checkpoint',502);
                  const data=response?.status==='succeeded'&&response.operation==='diarize'?projectFunasrDiarization(parseFunasrArchive(response.checkpoint),response.diarization):diarizationSchema.parse(value);
                  if(Math.abs(data.durationMs-raw.durationMs)>2000)throw new StoreError('Diarization duration does not match the original',502);
                  if(data.expectedSpeakers!==settings.speakerCount)throw new StoreError('Diarization speaker-count constraint was ignored',502);
                  if(settings.speakerMin!==null&&(data.declaredRange?.min!==settings.speakerMin||data.declaredRange?.max!==settings.speakerMax))throw new StoreError('Diarization range was ignored',502);
                  const retiredDownstream=(await db.all("SELECT id FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND current=true AND revision IN ('dialogue','refined-dialogue','corrected-dialogue','summary','speaker-names','calendar-link')",[id]) as {id:string}[]).map(r=>r.id);
                  await db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='file_artifact' AND revision IN ('dialogue','refined-dialogue','corrected-dialogue','summary','speaker-names','calendar-link')",[id]);
                  if(retiredDownstream.length){await db.transaction(async tx=>await recordActionChunkChangesForArtifacts(tx,retiredDownstream));await recordUpsertChange(db,id);}
                  await db.run("UPDATE item_outputs SET content_text='stale' WHERE kind='file_review' AND item_id=$1 AND content_text='proposed'",[id]);
                  const slimDiarizePayload=response?{protocol:response.protocol,operation:response.operation,status:response.status,checkpointSha256:response.checkpoint.sha256,diarization:{...response.diarization,samples:[]}}:undefined;
                  const artifactId=await this.saveArtifact(id,'diarization',{...data,samples:data.samples.map(({wavBase64,...sample})=>sample),complete:true,...(slimDiarizePayload?{output:{type:{id:funasrDialogueOutput.id,version:funasrDialogueOutput.version},payload:slimDiarizePayload},inputArtifacts:[extractId]}:{})},revision);
                  for(const sample of data.samples){const bytes=Buffer.from(sample.wavBase64,'base64');if(bytes.length>768*1024||bytes.subarray(0,4).toString()!=='RIFF'||bytes.subarray(8,12).toString()!=='WAVE')throw new StoreError('Invalid speaker sample',502);await this.files.saveAsset(artifactId,`speaker_samples/${sample.speaker}.wav`,'audio/wav',bytes);}
                  if(response?.status==='succeeded'&&response.operation==='diarize'&&this.options.onDiarizationCommitted){
                    try{await this.options.onDiarizationCommitted({captureId:id,artifactId,title:file.item.title,sourceId:file.sourceId,diarization:response.diarization});}catch{/* Optional voiceprint hook never blocks core diarization. */}
                  }
                  return artifactId;
                });
            }
            if(operation==='align'){
              const extractId=read('extract'),diarizeId=read('diarize'),{complete:_,...diarization}=await this.artifact(diarizeId);
              if(stage.stage.id===FUNASR_PINS.align.id){
                const response=parseFunasrResponse(diarization.output?.payload),recognition=parseFunasrResponse((await this.artifact(extractId)).output?.payload);
                if(response.status!=='succeeded'||response.operation!=='diarize'||recognition.status!=='succeeded'||recognition.operation!=='recognize'||response.checkpoint.sha256!==recognition.checkpoint.sha256)throw new StoreError('FunASR alignment requires the same recognition checkpoint',409);
                const aligned=this.runtime.outputs.decode(funasrDialogueOutput,response);
                return await this.step(id,stage.name,stage.stage.id,stage.stage.version,[extractId,diarizeId,response.checkpoint.sha256,stage.stage],revision,async()=>aligned.transcript,async value=>{const result=transcriptSchema.parse(value);return this.saveArtifact(id,'dialogue',{transcript:result,complete:true,uncorrected:true,semanticGrouping:false,inputArtifacts:[extractId,diarizeId],snapshot:file.item.layer==='snapshot'},revision,result);},false,false);
              }
              const aligned=alignDialogue(await this.transcript(extractId),diarizationSchema.parse({...diarization,samples:[]}));
              return await this.step(id,stage.name,stage.stage.id,stage.stage.version,[extractId,diarizeId,stage.stage],revision,async()=>aligned,async value=>{const result=transcriptSchema.parse(value);return this.saveArtifact(id,'dialogue',{transcript:result,complete:true,uncorrected:true,semanticGrouping:false,inputArtifacts:[extractId,diarizeId],snapshot:file.item.layer==='snapshot'},revision,result);},false,false);
            }
            if(await db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_semantic_withdrawal'",[`fsw:${id}`]))throw new ExecutionFailure('blocked','attribution_context_changed');
            const alignId=dependencies.cleanup??read('align'),aligned=await this.transcript(alignId),contextFingerprint=await this.semanticContextFingerprint(id);
            return await this.step(id,stage.name,stage.stage.id,stage.stage.version,[alignId,stage.stage,revision,...(contextFingerprint?[contextFingerprint]:[])],revision,async processorSignal=>{
              if(!this.options.analyze)throw new StoreError('A compatible language model is required for semantic turn grouping',409);
              const ids=(await db.all("SELECT id FROM item_chunks WHERE (metadata_json#>>'{artifact_id}')=$1 ORDER BY start_offset,seq,id LIMIT 200",[alignId])).map(row=>String(row.id)),records=await this.files.evidence(ids);
              if(records.length!==aligned.segments.length)throw new StoreError('Semantic grouping currently supports up to 200 turns per file',413);
              await this.semanticCallStarted(id);
              const validateOutput:NonNullable<QueryInput['validateOutput']>=result=>{try{parseSemanticGrouping(aligned,result.answer);return undefined;}catch{return {code:'invalid_semantic_grouping',feedback:'Return ONLY {"groups":[[0,1],...]} directly as one JSON object. Include every supplied turn exactly once in its original order. Merge only adjacent turns with identical speaker, overlap and uncertain values; preserve all original text and attribution.'};}};
              const response=await this.runModelStage({operationId:step.operationId,captureId:id,stage:'semantic-turns',ownerIntentId:await this.modelIntent(id,'pipeline')},processorSignal,async authorizedSignal=>await this.options.analyze!((await this.withAttribution(records)).map((r,i)=>({...r,ocrText:JSON.stringify({turnIndex:i,...aligned.segments[i]})})),turnGroupingPrompt(),this.snapshotAnalysisSettings(effective),authorizedSignal,this.analysisHost(id),validateOutput,{responseMode:'other',structuredAnswer:{allowBare:true,instructions:'Return ONLY {"groups":[[0,1],[2]]} directly as one JSON object.'}}));
              return parseSemanticGrouping(aligned,response.answer);
            },async value=>{const result=transcriptSchema.parse(value);if(contextFingerprint!==await this.semanticContextFingerprint(id)||await db.get("SELECT 1 FROM file_control_state WHERE id=$1 AND kind='file_semantic_withdrawal'",[`fsw:${id}`]))throw new ExecutionFailure('stale','attribution_context_changed');return await this.saveArtifact(id,'dialogue',{transcript:result,complete:true,uncorrected:true,semanticGrouping:true,inputArtifacts:[alignId],sourceContextFingerprint:contextFingerprint,snapshot:file.item.layer==='snapshot'},revision,result);},false,true,EXECUTION_POLICIES.modelCall);
          },
        };return context;
      },async artifactId=>{this.assertOpen();signal.throwIfAborted();if(!await db.get("SELECT 1 FROM item_outputs WHERE id=$1 AND item_id=$2 AND kind='file_artifact'",[artifactId,id]))throw new StoreError('File stage returned an unpublished artifact',422);if(!await this.exists(id,revision))throw new ExecutionFailure('stale','input_changed');});
      this.assertOpen();signal.throwIfAborted();
      if(!await this.exists(id,revision))throw new ExecutionFailure('stale','input_changed');
      // A disabled transform can return an earlier, cached dialogue. Publish
      // that exact retained artifact; never reconstruct raw text from cleanup.
      if(await db.get("SELECT 1 FROM item_outputs WHERE id=$1 AND item_id=$2 AND kind='file_artifact' AND revision='dialogue' AND current=false",[outputArtifact,id])){
        await db.transaction(async tx=>{
          await lockEvidence(tx,['file:dialogue:'+id]);
          signal.throwIfAborted();if(!await this.exists(id,revision))throw new ExecutionFailure('stale','input_changed');
          const transcript=await this.transcript(outputArtifact);
          const flipped=(await db.all("SELECT id FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND revision='dialogue' AND (id=$2 OR current=true)",[id,outputArtifact]) as {id:string}[]).map(r=>r.id);
          await db.run("UPDATE item_outputs SET current=CASE WHEN id=$1 THEN true ELSE false END WHERE item_id=$2 AND kind='file_artifact' AND revision='dialogue'",[outputArtifact,id]);
          // The writer locks and checks the current container. Activate the
          // retained revision first so both changes commit or roll back together.
          await writeFileTranscriptChunks(this.files.store,id,outputArtifact,transcript,{kind:'dialogue'});
          if(flipped.length)await recordActionChunkChangesForArtifacts(tx,flipped);
          await recordUpsertChange(db,id);await this.invalidate(id);

        });
      }
      // Optional post-dialogue automatic refinement (mote.refined-dialogue@1).
      // Never overwrites raw ASR or existing user manual edits (`corrected-dialogue`).
      if(mime.startsWith('audio/')&&this.options.refineTranscript&&!await db.get("SELECT 1 FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND revision='corrected-dialogue' AND current=true",[id])){
        const currentArtifact=await this.artifact(outputArtifact) as {transcript?:Transcript;audioQuality?:FunasrAudioQuality};
        if(currentArtifact.transcript?.segments.length){
          const extractQuality=(await db.get("SELECT (metadata_json#>>'{audioQuality}') AS q FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND revision='transcript' AND current=true ORDER BY output_seq DESC LIMIT 1",[id]) as {q:string|null}|undefined)?.q;
          const audioQuality=extractQuality?JSON.parse(extractQuality) as FunasrAudioQuality:undefined;
          try{
            const refined=await this.options.refineTranscript({
              captureId:id,artifactId:outputArtifact,title:file.item.title,sourceId:file.sourceId,
              transcript:currentArtifact.transcript,audioQuality,signal,settings:effective,
              analyze:this.options.analyze,readOriginal:()=>this.guardedOriginal(id,signal,()=>this.assertOpen()),
              mimeType:mime,sizeBytes:file.sizeBytes,
            });
            if(refined&&await this.exists(id,revision)&&!await db.get("SELECT 1 FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND revision='corrected-dialogue' AND current=true",[id])){
              await this.saveArtifact(id,'refined-dialogue',{
                transcript:refined.transcript,unrefinedTranscript:refined.unrefinedTranscript,
                edits:refined.edits,gateDecision:refined.gateDecision,
                ...(refined.auxiliaryEngine?{auxiliaryEngine:refined.auxiliaryEngine}:{}),
                ...(refined.provenance?{provenance:refined.provenance}:{}),
                output:{type:{id:'mote.refined-dialogue',version:'1'},payload:refined},
                complete:true,inputArtifacts:[outputArtifact],snapshot:file.item.layer==='snapshot',
              },revision,refined.transcript);
            }
          }catch(refineError){
            if(signal.aborted)throw refineError;
            // Auto-refinement failures degrade silently to unrefined dialogue.
            this.log('file.step.failed',id,{operation:'refine' as Operation,category:'refinement_skipped'},'warn');
          }
        }
      }
      if(file.item.layer==='snapshot'){
        const transcript=await this.transcript(outputArtifact);
        // Document chunks already retain their own paragraph/row separators.
        // PDF offsets are page-relative, so add only the actual page boundaries.
        let page=1;const text=transcript.segments.every(segment=>segment.documentLocation)?transcript.segments.map(segment=>{
          const next=segment.documentLocation?.pageNumber,separator=next&&next>page?'\n'.repeat(next-page):'';if(next)page=next;
          return separator+segment.text;
        }).join(''):transcript.segments.map(segment=>segment.text).join('\n');
        if(text.length>10000000)throw new StoreError('Snapshot text exceeds limit',413);
        // Central processing limits and the configured stages determine coverage.
        // A client preview cap must never silently discard evidence.
        await this.files.saveSnapshotText(id,text);
        await this.files.publishSnapshotIndex(id,text.length,text.length,processor.id,transcriptCoverage(transcript)!=='full',transcript.warnings);
        await this.files.releaseSnapshotInput(id);
      }
      this.log('file.completed',id,{operation:'file_process',durationMs:performance.now()-started,attempt:job.attempts+1});
    }catch(error){
      this.assertOpen();
      // An outstanding cleanup still gates retry, but the parent can report
      // the confirmed child failure without misclassifying a lost response.
      const cancelled=!await this.exists(id,revision);
      const failed=this.execution.getStore()?.failedPublication;
      if((await this.cancellation(id)).wait==='unknown'&&!cancelled&&(!failed||failureContext(error).causeStepId!==failed))
        throw new ExecutionFailure('blocked','processor_response_unknown');
      throw error;
    }
  }
  private async runSummary(step:ExecutionStep,signal:AbortSignal){
    const id=String(step.input.captureId),{revision,settings,effective,processorId}=await this.executionSettings(id,'summary');
      if(this.runtime.registry.get(processorId).allowSummary===false||!settings.summarize||(!this.summarize&&!this.options.analyze)){this.log('file.blocked',id,{operation:'summary',category:'summary_disabled'});throw new ExecutionFailure('blocked','summary_disabled');}

    const analysisSettings=this.snapshotAnalysisSettings(effective);
      const summaryStarted=performance.now();this.log('file.step.started',id,{operation:'summary'},'debug');
      try{
        const summaries:{answer:string;citationIds:string[]}[]=[];
        for(let offset=0;;offset+=20){
          signal.throwIfAborted();if(!await this.validStep(step,'summary'))throw new ExecutionFailure('stale','input_changed');
          const records=await this.withAttribution(await this.files.chunks(id,offset,20));if(!records.length)break;
          const fingerprint=sha256(JSON.stringify([revision,step.input.inputFingerprint,offset,records.map(record=>record.id)])),pageId=sha256(JSON.stringify(['file-summary-page',id,fingerprint,...(await this.modelIntent(id,'summary')?[await this.modelIntent(id,'summary')]:[])])),db=this.files.store.db;
          const read=async ()=>{const row=await db.get("SELECT metadata_json::text AS json FROM item_outputs WHERE id=$1 AND kind='file_summary_page'",[`fsp:${id}:${fingerprint}`]);return row?JSON.parse(String(row.json)) as {answer:string;citationIds:string[]}:undefined;};
          const page=await this.engine.runStep({id:pageId,operationId:step.operationId,kind:'file-step',pool:'file-work',policy:EXECUTION_POLICIES.modelCall,timeoutMs:null,
            input:{captureId:id,name:'summary',offset,fingerprint,...(await this.modelIntent(id,'summary')?{ownerIntentId:await this.modelIntent(id,'summary')}:{})},generation:{slot:'file-summary',version:await this.modelGeneration(id,'summary',revision,step.input.inputFingerprint)},signal,validate:async ()=>await this.validStep(step,'summary'),cached:Boolean(await read()),
            execute:async()=>{
              const allowed=new Set(records.map(record=>record.id));
              const validateOutput:NonNullable<QueryInput['validateOutput']>=result=>!result.citations.length||result.citations.some(citation=>!allowed.has(citation.id))?{code:'invalid_summary_citations',feedback:'The summary must cite at least one exact evidence ID from this supplied page. Cite only the supplied page records and remove unsupported claims.'}:undefined;
              await this.semanticCallStarted(id);const result=await this.waitForProcessor(id,async processorSignal=>await this.runModelStage({operationId:step.operationId,captureId:id,stage:'file-summary',ownerIntentId:await this.modelIntent(id,'summary')},processorSignal,async authorizedSignal=>this.options.analyze?await this.options.analyze(records,modelPrompt('fileSummary'),analysisSettings,authorizedSignal,this.analysisHost(id),validateOutput):await this.summarize!(records,authorizedSignal)),true,null);
              if(!result.citations.length||result.citations.some(citation=>!allowed.has(citation.id)))throw new Error('Invalid summary citations');
              return {answer:result.answer,citationIds:result.citations.map(citation=>citation.id)};
            },
            commit:async result=>{const json=JSON.stringify(result),nowIso=new Date().toISOString();await db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_summary_page',$3,'',$4,true,$5,$6) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at",[`fsp:${id}:${fingerprint}`,id,fingerprint,json,nowIso,nowIso]);},read,project:()=>{},
          });
          if(!await this.validStep(step,'summary'))throw new ExecutionFailure('stale','input_changed');summaries.push(page);
        }
        signal.throwIfAborted();if(!await this.validStep(step,'summary'))throw new ExecutionFailure('stale','input_changed');this.log('file.step.completed',id,{operation:'summary',durationMs:performance.now()-summaryStarted});return {sections:summaries,complete:true,inputFingerprint:step.input.inputFingerprint,transcriptFingerprint:await fileSummaryTranscriptFingerprint(this.files,id)};
      }catch(error){this.assertOpen();if((await this.cancellation(id)).wait==='unknown')throw new ExecutionFailure('blocked','processor_response_unknown');throw error;}  }
  private async invalidate(id:string){const db=this.files.store.db;await invalidateRetiredFileEvidence(this.files.store,id);await this.files.store.invalidateConversationAnswers([id]);await db.transaction(tx=>writeChanges(tx,[id],'supersede'));}
  private analysisHost(id:string){const step=this.execution.getStore()?.step;return {operationId:step?.operationId??'file:'+id,jobId:id,requestId:randomUUID()};}
  async analyze(id:string,records:ContextRecord[],prompt:string,options?:{validateOutput?:QueryInput['validateOutput'];responseMode?:QueryInput['responseMode'];evidenceIds?:readonly string[]}){
    this.assertOpen();
    const analyze=this.options.analyze,ownerIntentId=this.options.modelAuthority?.ownerIntent?.(id);
    if(!analyze)throw new StoreError('Analysis model is unavailable',409);
    if(this.options.modelAuthority&&!ownerIntentId)throw new StoreError('Owner authorization required for file review',403);
    const job=await this.files.store.db.get("SELECT (metadata_json#>>'{policy_json}') AS policy_json FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",[fileJobId(id)]);
    const revision=this.saved.revision,modelRevision=this.options.analysisRevision?.(),host=this.analysisHost(id);
    const settings=this.snapshotAnalysisSettings(job?.policy_json?effectiveFileSettings(JSON.parse(String(job.policy_json)),this.policy(),this.saved.settings,this.runtime.registry):this.currentSettings());
    const connection=settings.modelIdentity&&settings.modelSnapshot?agentModelConnection(settings.modelIdentity,settings.modelSnapshot):undefined;
    try{
      const result=await this.runModelStage({operationId:host.operationId,captureId:id,stage:'file-review',ownerIntentId,connection,reviewEvidenceIds:options?.evidenceIds},
        AbortSignal.timeout(settings.timeoutMs),async (signal,assertCurrent)=>await analyze(records,prompt,settings,signal,host,options?.validateOutput,{responseMode:options?.responseMode,reviewAuthority:assertCurrent}));
      this.assertOpen();
      if(revision!==this.saved.revision||modelRevision!==this.options.analysisRevision?.())throw new StoreError('Review model configuration changed',409);
      return result;
    }catch(error){
      if(error instanceof ProviderFailure&&error.details.code==='background_model_authorization_required')throw new StoreError('File review authorization changed',409);
      throw error;
    }
  }
  close(){return this.closing??=(async()=>{
    if(this.owned)await this.engine.close();
    // Unregister stops this module's claims and interrupts its local work while
    // keeping queued tasks, admission blocks and completed substeps durable.
    await Promise.all(this.unregister.splice(0).map(async stop=>await stop()));
    this.stopping=true;this.abort.abort();await Promise.allSettled(this.mediaReconciliations.values());
    // Restart may proceed while an issued provider is still returning. Keep its
    // plugins alive; closed callbacks cannot read or mutate the old Store.
    const pending=this.physicalTasks.size>0;
    this.retirement=(async()=>{while(this.physicalTasks.size)await Promise.allSettled([...this.physicalTasks]);await this.runtime.close();})();
    void this.retirement.catch(()=>this.log('file.step.failed','shutdown',{category:'plugin_cleanup_failed'},'error'));
    if(!pending)await this.retirement;
  })();}
  /** Final host shutdown joins physical calls before disposing the shared root. */
  async settle(){await this.close();await this.retirement;}
}
