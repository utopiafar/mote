import {modelPrompt} from './model-prompt.js';
import {fileDiarizationOptionsSchema,queryScopeSchema,type FileDiarizationOptions,type FileRevision,type QueryScope} from '@mote/shared';
import {installEvidenceDependencies,invalidateRetiredFileEvidence} from './evidence-dependencies.js';
import {fileSummaryInputFingerprint,fileSummaryInputFingerprintCurrent,fileSummaryTranscriptFingerprint,invalidateFileSummary} from './file-summary-lineage.js';
import {writeFileTranscriptChunks} from './file-transcript-chunks.js';
import {DOCUMENT_MIME_TYPES} from './document-decoder.js';
import type {ModelSettings} from '@mote/shared/models';
import type {ModelAgentIdentity} from './model-agent.js';
import {fileConfiguration,processorContract,processorSettingsFingerprint} from './file-configuration.js';
import {fileExtractionInput,readFileExtractionCache} from './file-extraction-cache.js';
import {AsyncLocalStorage} from 'node:async_hooks';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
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
import {installSchemaPlan} from './schema-installation.js';
import {fileProcessingMediaIntentsSchemaInstallation,fileDiarizationOverridesSchemaInstallation,fileConfigurationSnapshotsSchemaInstallation,fileSummaryPagesSchemaInstallation,fileSemanticWithdrawalsSchemaInstallation} from './file-processing-schema.js';
import {FileProcessorRuntime,isLoopback,mediaModelConnection,type FileProcessor,type TranscriptionProvider,type ProcessorInput,type MediaRequestIdentity} from './file-processors.js';
import {MediaExecutionCalls,readMediaExecutionFact,eraseMediaExecutionFact,type MediaExecutionCall,type MediaStage} from './plugins/media-execution-facts.js';
import {MEDIA_CATALOG,mediaModelIdentities,type MediaAssets} from './media-assets.js';
import type {MediaPreparation} from './media-preparation.js';
import {fileAttachmentAvailable} from './file-attachments.js';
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
import {recordActionChunkChangesForArtifacts,recordSupersedeChange,recordUpsertChange} from './retirement-hooks.js';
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
const FJ_COLS="item_id AS capture_id,revision AS state,json_extract(metadata_json,'$.stage') AS stage,CAST(COALESCE(json_extract(metadata_json,'$.attempts'),0) AS INTEGER) AS attempts,CAST(COALESCE(json_extract(metadata_json,'$.available_at'),0) AS INTEGER) AS available_at,json_extract(metadata_json,'$.error') AS error,json_extract(metadata_json,'$.config_revision') AS config_revision,content_text AS summary_state,json_extract(metadata_json,'$.policy_json') AS policy_json,current AS auto_eligible,CAST(COALESCE(json_extract(metadata_json,'$.reuse_allowed'),1) AS INTEGER) AS reuse_allowed";
type Step={fingerprint:string;state:string;artifact_id:string|null;attempts:number};
type MaintenanceAccess=(ids:readonly string[],scope:QueryScope)=>void;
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
export function selectDualLaneFileJobs(db:EvidenceStore['db'],nowMs=Date.now()):QueuedFileJobCandidate[]{
  const fastRows=db.prepare(`SELECT capture_id,state,size_bytes,mime_type FROM (
    SELECT j.rowid AS row_id,j.item_id AS capture_id,j.revision AS state,
      COALESCE(CAST(json_extract(v.metadata_json,'$.manifest.sizeBytes') AS INTEGER),0) AS size_bytes,
      json_extract(v.metadata_json,'$.manifest.item.mimeType') AS mime_type
    FROM pipeline_work_queue j JOIN file_control_state v ON v.id='fv:'||j.item_id AND v.kind='file_version'
    WHERE j.kind='file_job' AND j.current=1 AND j.revision='waiting' AND CAST(COALESCE(json_extract(j.metadata_json,'$.available_at'),0) AS INTEGER)<=?
      AND NOT (COALESCE(json_extract(v.metadata_json,'$.manifest.item.mimeType'),'') LIKE 'audio/%'
        AND COALESCE(CAST(json_extract(v.metadata_json,'$.manifest.sizeBytes') AS INTEGER),0)>?)
    UNION ALL
    SELECT j.rowid AS row_id,j.item_id AS capture_id,j.revision AS state,
      COALESCE(CAST(json_extract(v.metadata_json,'$.manifest.sizeBytes') AS INTEGER),0) AS size_bytes,
      json_extract(v.metadata_json,'$.manifest.item.mimeType') AS mime_type
    FROM pipeline_work_queue j JOIN file_control_state v ON v.id='fv:'||j.item_id AND v.kind='file_version'
    WHERE j.kind='file_job' AND j.current=1 AND j.revision='succeeded' AND j.content_text='waiting' AND CAST(COALESCE(json_extract(j.metadata_json,'$.available_at'),0) AS INTEGER)<=?
  ) ORDER BY row_id LIMIT 80`).all(nowMs,AUDIO_FAST_LANE_MAX_BYTES,nowMs) as {capture_id:string;state:string;size_bytes:number;mime_type:string|null}[];
  const longRows=db.prepare(`SELECT j.item_id AS capture_id,j.revision AS state,
    COALESCE(CAST(json_extract(v.metadata_json,'$.manifest.sizeBytes') AS INTEGER),0) AS size_bytes,
    json_extract(v.metadata_json,'$.manifest.item.mimeType') AS mime_type
    FROM pipeline_work_queue j JOIN file_control_state v ON v.id='fv:'||j.item_id AND v.kind='file_version'
    WHERE j.kind='file_job' AND j.current=1 AND j.revision='waiting' AND CAST(COALESCE(json_extract(j.metadata_json,'$.available_at'),0) AS INTEGER)<=?
      AND COALESCE(json_extract(v.metadata_json,'$.manifest.item.mimeType'),'') LIKE 'audio/%'
      AND COALESCE(CAST(json_extract(v.metadata_json,'$.manifest.sizeBytes') AS INTEGER),0)>?
    ORDER BY j.rowid LIMIT 20`).all(nowMs,AUDIO_FAST_LANE_MAX_BYTES) as {capture_id:string;state:string;size_bytes:number;mime_type:string|null}[];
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
export type FileAnalysisOptions={responseMode?:QueryInput['responseMode'];structuredAnswer?:QueryInput['structuredAnswer'];reviewAuthority?:()=>void};
export type FileAnalysis=(records:ContextRecord[],prompt:string,settings:FileProcessingSettings&{analysisModel?:ProcessingService;modelSnapshot?:ModelSettings;modelIdentity?:ModelAgentIdentity},signal?:AbortSignal,host?:{operationId:string;jobId:string;requestId:string},validateOutput?:QueryInput['validateOutput'],options?:FileAnalysisOptions)=>Promise<{answer:string;citations:{id:string}[]}>;
export type SummarizeFiles=(records:ContextRecord[],signal?:AbortSignal)=>Promise<{answer:string;citations:{id:string}[]}>;
export class FileProcessing {
  imageControl?:{owns(id:string):boolean;settings():import('./image-processing.js').ImageSettings;prepare():string[];tick():Promise<void>;retry(id:string,recompute?:boolean,confirmUnknown?:boolean):{queued:boolean};cancel(id:string):{state:string};cancellation(id:string):{canCancel:boolean;wait:'running'|'unknown'|null};configurationChanged?():void;mediaCallCurrent?:(call:MediaExecutionCall)=>boolean};
  onHotwordCaptured?:(entry:{term:string;alias?:string})=>void;
  private saved:Saved;private readonly media:MediaRuntimeSettings;readonly engine:ExecutionEngine;private owned:boolean;private execution=new AsyncLocalStorage<{step:ExecutionStep;signal:AbortSignal}>();private abort=new AbortController();private stopping=false;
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
  constructor(scope:HostScope,readonly files:FileStore,provider?:TranscriptionProvider,private summarize?:SummarizeFiles,private options:{modelAuthority?:ModelProcessingAuthority;executor?:ExecutionEngine;contextProcessors?:import('./processing-runtime.js').ContextProcessorRegistry;plugins?:Plugin[];modules?:string[];extraPorts?:Record<string,unknown>;builtinContributions?:boolean;dialogueCleanup?:FileDialogueCleanup;analyze?:FileAnalysis;analysisSnapshot?:(settings:Parameters<FileAnalysis>[2])=>{settings:ModelSettings;identity:ModelAgentIdentity};analysisRevision?:()=>number;diagnostics?:ServerDiagnostics;mediaAssets?:MediaAssets;mediaPreparation?:Pick<MediaPreparation,'preparing'>;media?:Partial<MediaRuntimeSettings>;configService?:ConfigService;configuration?:ProcessingConfiguration;contextForEvidence?:(record:CaptureRecord)=>AttributionContext;hotwordsForFile?:(file:{id:string;title:string;mimeType:string;sourceId:string})=>readonly string[];onDiarizationCommitted?:(event:{captureId:string;artifactId:string;title:string;sourceId:string;diarization:FunasrDiarizationResult;dialogueArtifactId?:string})=>void;refineTranscript?:(context:{captureId:string;artifactId:string;title:string;sourceId:string;transcript:Transcript;audioQuality?:FunasrAudioQuality;signal:AbortSignal;settings:FileProcessingSettings;analyze?:FileAnalysis;readOriginal:()=>AsyncIterable<Buffer>;mimeType:string;sizeBytes:number})=>Promise<FileRefinementOutput|null>}={}){
    this.media=mediaRuntimeSettings(options.media);
    installSchemaPlan(files.store.db,[fileProcessingMediaIntentsSchemaInstallation]);
    this.processorAdmission=new ProcessorAdmission(files.store);
    this.mediaCalls=new MediaExecutionCalls(files.store);
    installEvidenceDependencies(files.store);
    installSchemaPlan(files.store.db,[fileDiarizationOverridesSchemaInstallation]);
    this.runtime=new FileProcessorRuntime(provider,options.plugins,options.modules,options.contextProcessors,scope,{builtinContributions:options.builtinContributions,dialogueCleanup:options.dialogueCleanup,extraPorts:options.extraPorts});
    const initial=options.configService?.current(processingConfigDomain)??processingConfigurationSchema.parse(options.configuration??defaultProcessingConfiguration(this.media));
    this.saved={revision:options.configService?String(options.configService.revision):'initial',...initial};
    this.publishImagePolicy();
    installSchemaPlan(files.store.db,[fileConfigurationSnapshotsSchemaInstallation]);
    installSchemaPlan(files.store.db,[fileSummaryPagesSchemaInstallation]);
    installSchemaPlan(files.store.db,[fileSemanticWithdrawalsSchemaInstallation]);
    slimFunasrFileArtifacts(files.store.db);
    this.engine=options.executor??new ExecutionEngine(files.store);this.owned=!options.executor;
    files.validateProcessingProfile=input=>{
      const mime=input.item.mimeType??'application/octet-stream';
      const {profile}=selectFilePolicy(this.saved.policy,input.sourceId,mime,this.saved.revision,input.processingProfileId);
      if(profile.processorId==='archive')return;
      const processor=this.runtime.registry.get(profile.processorId);
      if(processor.stage!=='extract'||!acceptsType(processor.mediaTypes,mime))throw new StoreError('File processing profile does not support this MIME type',400);
    };
    files.processingReceiptCurrent=(input,phase)=>this.validInput(input,phase);
    files.snapshotInputResupplied=id=>{if(this.closing||this.stopping)return;if(this.imageControl?.owns(id))this.imageControl.prepare();else this.enqueue(id,'pipeline');};
    options.configService?.setHandler(processingConfigDomain,async next=>{
      await this.runtime.ready;
      // Private YAML is a complete candidate, not a masked public form. Omission
      // removes credentials, and registry defaults must not mutate its effective value.
      const value={settings:next.settings,policy:parseFilePolicy(next.policy,this.saved.policy,this.runtime.registry,{preserveCredentials:false,applyParameterDefaults:false})};
      const previous=structuredClone(this.saved),before=this.pendingFingerprints(),revision=String(options.configService!.revision+1);
      // A later plugin may await or fail in apply. Publish the runtime snapshot
      // and its intake projection only at the shared synchronous commit barrier.
      return {apply:()=>{},publish:()=>this.publishConfiguration(value,revision),rollback:()=>this.publishConfiguration(previous,previous.revision),complete:()=>this.completeConfiguration(before)};
    });
    for(const phase of ['pipeline','summary'] as const)this.unregister.push(this.engine.register({kind:'files.'+phase,pool:'files.'+phase,concurrency:()=>1,policy:EXECUTION_POLICIES.orchestration,
      resourceKeys:step=>{const hash=phase==='pipeline'&&files.store.db.prepare("SELECT NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id=? AND kind='file_version'").get(fileVersionId(String(step.input.captureId)))?.object_hash;return hash?['file-extraction:'+sha256(JSON.stringify([hash,step.input.revision]))]:[];},
      validate:step=>this.validStep(step,phase),
      admit:step=>this.admit(String(step.input.captureId),phase),
      execute:(step,signal)=>{const run=()=>{
        const id=String(step.input.captureId),{processorId,applied,effective}=this.executionSettings(id,phase),processor=this.runtime.registry.get(processorId);
        const connection=phase==='pipeline'?this.mediaConnection(processor,applied,effective):undefined;
        const execute=async(authorizedSignal:AbortSignal):Promise<unknown>=>this.execution.run({step,signal:authorizedSignal},()=>phase==='pipeline'?this.runFile(step,authorizedSignal):this.runSummary(step,authorizedSignal));
        return phase==='summary'||connection?this.runModelStage({operationId:step.operationId,captureId:id,stage:phase==='summary'?'file-summary':processorId==='image.http'?'ocr':'asr',connection,ownerIntentId:this.modelIntent(id,phase)},signal,execute):execute(signal);
      };return this.trackPhysical(this.options.diagnostics?this.options.diagnostics.run(randomUUID(),run):run());},
      commit:(step,result)=>{if(phase==='summary'){const id=String(step.input.captureId);this.saveArtifact(id,'summary',result,String(step.input.revision));this.invalidate(id);}},
      project:step=>this.project(step,phase),classify:error=>error instanceof StoreError&&error.statusCode===409?new ExecutionFailure('blocked','processor_not_configured'):error instanceof StoreError&&error.statusCode===422?new ExecutionFailure('permanent','unsupported_format'):error instanceof StoreError&&error.statusCode===413?new ExecutionFailure('permanent','processing_limit'):new ExecutionFailure('permanent','step_failed'),
    }));
  }
  /** Install the activation-owned file capabilities before configuration validation. */
  installContributions(contributions?:readonly import('./file-processors.js').FileProcessorContribution[],options?:{imageRecipes?:boolean;dialogueCleanup?:FileDialogueCleanup}){return this.runtime.installContributions(contributions,options);}
  uninstallContributions(){this.runtime.uninstallContributions();}
  installImageRecipes(){return this.runtime.installImageRecipes();}
  uninstallImageRecipes(){this.runtime.uninstallImageRecipes();}
  /** Validate installed-processor contracts before the application serves requests. */
  async initializeConfiguration(){await this.runtime.ready;parseFilePolicy(this.saved.policy,this.saved.policy,this.runtime.registry,{preserveCredentials:false,applyParameterDefaults:false});}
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
  modelIntent(id:string,phase:'pipeline'|'summary'|'image'):string|undefined{
    const row=this.files.store.db.prepare("SELECT content_text AS intent_id FROM file_control_state WHERE id=? AND kind='media_model_intent'").get(`mmi:${id}:${phase}`);
    return row?String(row.intent_id):phase==='summary'?this.modelIntent(id,'pipeline'):undefined;
  }
  rememberModelIntent(id:string,phase:'pipeline'|'summary'|'image',authority=this.options.modelAuthority,required=false){
    const intent=authority?.ownerIntent?.(id);if(required&&!intent)throw new StoreError('Explicit model processing intent is required',409);if(!intent||intent===this.modelIntent(id,phase))return false;
    const nowIso=new Date().toISOString();
    this.files.store.db.prepare("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'media_model_intent',?,?,'{}',1,?,?) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,updated_at=excluded.updated_at").run(`mmi:${id}:${phase}`,id,phase,intent,nowIso,nowIso);
    return true;
  }
  private assertOpen(){if(this.stopping||this.closing)throw new ExecutionFailure('waiting','interrupted');}
  private trackPhysical<T>(task:Promise<T>){this.physicalTasks.add(task);void task.finally(()=>this.physicalTasks.delete(task)).catch(()=>{});return task;}
  modelAuthorityEnabled(){return Boolean(this.options.modelAuthority);}
  ownerCanConfirmUnknown(id:string,authority=this.options.modelAuthority){return !authority||Boolean(authority.ownerIntent?.(id));}
  async runModelStage<T>(request:ModelProcessingRequest,signal:AbortSignal,task:(signal:AbortSignal,assertCurrent:()=>void)=>Promise<T>,authority=this.options.modelAuthority):Promise<T>{
    const run=async(currentSignal:AbortSignal,assertCurrent:()=>void)=>{currentSignal.throwIfAborted();assertCurrent();const value=await task(currentSignal,assertCurrent);currentSignal.throwIfAborted();assertCurrent();return value;};
    return authority?authority(request,signal,run):task(signal,()=>signal.throwIfAborted());
  }
  private snapshotAnalysisSettings(settings:FileProcessingSettings):Parameters<FileAnalysis>[2]{
    const selected=this.options.analysisSnapshot?.(settings);
    return {...settings,...(selected?{modelSnapshot:structuredClone(selected.settings),modelIdentity:structuredClone(selected.identity)}:{})};
  }
  private modelGeneration(id:string,phase:'pipeline'|'summary',revision:string,inputFingerprint?:unknown){const intent=this.modelIntent(id,phase);return intent?sha256(JSON.stringify([revision,inputFingerprint,intent])):inputFingerprint?sha256(JSON.stringify([revision,inputFingerprint])):revision;}
  private guardedOriginal(id:string,signal:AbortSignal,assertCurrent:()=>void){
    const files=this.files;return {async *[Symbol.asyncIterator](){const iterator=files.processingBytes(id)[Symbol.iterator]();try{for(;;){signal.throwIfAborted();assertCurrent();const next=iterator.next();if(next.done)return;yield next.value;}}finally{iterator.return?.();}}};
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
  configureImageDefault(input:{endpoint?:string;processorId?:string;profileId?:string}){
    const next=this.imageDefaultDraft(input);this.update({revision:this.view().revision,...next});return this.imageDefault();
  }
  async saveImageDefault(input:{endpoint?:string;processorId?:string;profileId?:string}){
    const next=this.imageDefaultDraft(input);await this.save({revision:this.view().revision,...next});return this.imageDefault();
  }
  localService(id?:string){if(!id)return {endpoint:this.saved.settings.localEndpoint,apiKey:this.saved.settings.localWorkerApiKey??(this.options.mediaAssets&&this.saved.settings.localEndpoint===this.media.asrEndpoint?this.media.workerToken:undefined)};const service=this.policy().services.find(s=>s.id===id);if(!service||service.kind!=='asr'||service.execution!=='local')throw new StoreError(moteText("需要选择已保存的本地录音服务"),400);return service;}
  currentSettings(){return structuredClone(this.saved.settings);}
  private publishImagePolicy(){
    const policy={...this.saved.policy,services:this.saved.policy.services.map(({apiKey,...service})=>service)};
    this.files.store.db.prepare("INSERT INTO runtime_state(key,value) VALUES('image-file-policy-effective',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify({revision:this.saved.revision,policy}));
  }
  private scopedPolicy(id:string,sourceId:string,mime:string,prior?:AppliedFilePolicy,revision=this.saved.revision){
    const row=this.files.store.db.prepare(`SELECT json_extract(v.metadata_json,'$.manifest.processingProfileId') AS profile_id,d.metadata_json AS diarization
      FROM file_control_state v LEFT JOIN file_control_state d ON d.id='fdo:'||v.item_id AND d.kind='file_diarization_override'
      WHERE v.id=? AND v.kind='file_version'`).get(fileVersionId(id));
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
  private retiredAudioVersion(id:string){
    const db=this.files.store.db,job=db.prepare("SELECT json_extract(metadata_json,'$.policy_json') AS policy_json,json_extract(metadata_json,'$.config_revision') AS config_revision FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id));
    if(!job?.policy_json)return false;
    const applied=JSON.parse(String(job.policy_json)) as AppliedFilePolicy;
    if(applied.profile.processorId!=='audio.local-dialogue')return false;
    const row=job.config_revision?db.prepare("SELECT metadata_json AS receipt FROM file_control_state WHERE id=? AND kind='file_config_snapshot'").get(`fcs:${id}:${String(job.config_revision)}`):undefined,receipt=row?JSON.parse(String(row.receipt)):undefined;
    const retired=(ref:{id:string;version:string})=>ref.id===FUNASR_PINS.extract.id&&ref.version!==FUNASR_PINS.extract.version||ref.id===FUNASR_PINS.diarize.id&&ref.version!==FUNASR_PINS.diarize.version||ref.id==='audio.diarize-wespeaker';
    return applied.profile.diarizationProcessor==='audio.diarize-wespeaker'||
      Boolean(receipt?.processors?.some(retired))||
      Boolean(receipt?.recipe?.id===FUNASR_PINS.recipe.id&&receipt.recipe.version!==FUNASR_PINS.recipe.version)||
      db.prepare("SELECT json_extract(metadata_json,'$.processor') AS id,json_extract(metadata_json,'$.version') AS version FROM pipeline_work_queue WHERE kind='file_step' AND item_id=?").all(id).some(row=>retired({id:String(row.id),version:String(row.version)}));
  }
  private configuration(id:string,phase:'pipeline'|'summary'){
    const row=this.files.store.db.prepare(`SELECT json_extract(v.metadata_json,'$.source_id') AS source_id,
      json_extract(v.metadata_json,'$.manifest.item.mimeType') AS mime,json_extract(v.metadata_json,'$.manifest.processingProfileId') AS profile_id,
      json_extract(j.metadata_json,'$.policy_json') AS policy_json FROM file_control_state v
      LEFT JOIN pipeline_work_queue j ON j.id='fj:'||v.item_id AND j.kind='file_job' WHERE v.id=? AND v.kind='file_version'`).get(fileVersionId(id));
    if(!row)throw new StoreError('File not found',404);
    if(phase==='pipeline'&&this.retiredAudioVersion(id)){
      const frozen=this.files.store.db.prepare("SELECT s.revision AS fingerprint,s.metadata_json AS receipt FROM file_control_state s JOIN pipeline_work_queue j ON j.item_id=s.item_id AND j.kind='file_job' AND json_extract(j.metadata_json,'$.config_revision')=s.revision WHERE s.kind='file_config_snapshot' AND j.id=?").get(fileJobId(id));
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
    const selected=this.scopedPolicy(id,sourceId,mime,phase==='summary'&&row.policy_json?JSON.parse(String(row.policy_json)):undefined);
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
  private requeueChanged(id:string,phase:'pipeline'|'summary'){
    if(phase==='pipeline'&&this.retiredAudioVersion(id))return;
    const db=this.files.store.db;
    for(const row of db.prepare("SELECT id,input FROM jobs WHERE operation_id=? AND kind=? AND state NOT IN ('succeeded','cancelled','superseded')").all('file:'+id,'files.'+phase)){
      const input=JSON.parse(String(row.input));if(!this.exists(id,String(input.revision),phase))this.engine.cancel(String(row.id));
    }
    if(phase==='pipeline'){
      if(db.prepare("UPDATE pipeline_work_queue SET revision='waiting',metadata_json=json_set(metadata_json,'$.attempts',0,'$.available_at',0,'$.error',null),updated_at=? WHERE id=? AND kind='file_job' AND revision IN ('blocked','failed','running')").run(new Date().toISOString(),fileJobId(id)).changes)recordUpsertChange(db,id);
      else db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.attempts',0,'$.available_at',0,'$.error',null),updated_at=? WHERE id=? AND kind='file_job' AND revision='waiting'").run(new Date().toISOString(),fileJobId(id));
      db.prepare("UPDATE pipeline_work_queue SET content_text='waiting',metadata_json=json_set(metadata_json,'$.state','waiting') WHERE kind='file_step' AND item_id=? AND content_text IN ('failed','running')").run(id);
    }else db.prepare("UPDATE pipeline_work_queue SET content_text='waiting',metadata_json=json_set(metadata_json,'$.available_at',0,'$.error',null),updated_at=? WHERE id=? AND kind='file_job' AND (content_text IN ('failed','running') OR revision!='succeeded' AND content_text='blocked')").run(new Date().toISOString(),fileJobId(id));
    const job=db.prepare("SELECT revision AS state,content_text AS summary_state,current AS auto_eligible FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id));
    if(job?.auto_eligible&&(phase==='pipeline'?job.state==='waiting':job.state==='succeeded'&&job.summary_state==='waiting'))this.enqueue(id,phase);
  }
  private reconcileConfigurations(){
    const epoch=JSON.stringify([this.saved.revision,this.options.analysisRevision?.(),this.runtime.registry.list().map(processorContract),this.runtime.recipes.list(),this.runtime.outputs.list()]);if(this.reconciledEpoch===epoch)return;
    const db=this.files.store.db;
    for(const row of db.prepare("SELECT kind,input FROM jobs WHERE kind IN ('files.pipeline','files.summary') AND state NOT IN ('succeeded','failed','cancelled','superseded')").all()){
      const input=JSON.parse(String(row.input)),phase=row.kind==='files.summary'?'summary':'pipeline';
      if(db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_version'").get(fileVersionId(input.captureId))&&!this.exists(input.captureId,String(input.revision),phase))this.requeueChanged(input.captureId,phase);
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
  update(raw:unknown){
    if(this.options.configService)throw new StoreError('Use the configuration transaction to save processing settings',409);
    const next=this.draft(raw);
    if(!isDeepStrictEqual(next,this.configurationSnapshot())){const before=this.pendingFingerprints();this.publishConfiguration(next,randomUUID());this.completeConfiguration(before);}
    return this.view();
  }
  async save(raw:unknown){
    const next=this.draft(raw);
    if(!this.options.configService)return this.update(raw);
    const revision=Number((raw as {revision:string}).revision);
    await this.options.configService.replace('processing',next,revision);
    return this.view();
  }
  /** Private snapshots are only for domain preparation and generated fixtures. */
  configurationSnapshot():ProcessingConfiguration{return structuredClone({settings:this.saved.settings,policy:this.saved.policy});}
  private publishConfiguration(next:ProcessingConfiguration,revision:string){
    this.saved={revision,...structuredClone(next)};this.publishImagePolicy();
  }
  private pendingFingerprints(){
    const before=new Map<string,string>();
    for(const row of this.files.store.db.prepare("SELECT item_id AS capture_id,revision AS state,content_text AS summary_state FROM pipeline_work_queue WHERE kind='file_job' AND (revision IN ('waiting','blocked','failed','running') OR content_text IN ('waiting','failed','running'))").all())for(const phase of ['pipeline','summary'] as const){
      const id=String(row.capture_id);if(phase==='pipeline'&&row.state==='succeeded'||phase==='summary'&&row.state==='succeeded'&&!['waiting','failed','running'].includes(String(row.summary_state)))continue;before.set(id+':'+phase,this.configuration(id,phase).fingerprint);
    }
    return before;
  }
  private completeConfiguration(before:Map<string,string>){
    for(const [key,fingerprint] of before){const phase=key.endsWith(':pipeline')?'pipeline':'summary',id=key.slice(0,-phase.length-1);if(fingerprint!==this.configuration(id,phase).fingerprint)this.requeueChanged(id,phase);}
    this.imageControl?.configurationChanged?.();

    this.log('file.settings',undefined,{operation:'file_settings'});
  }
  private workerKey(id:string,phase:'pipeline'|'summary'='pipeline'){
    const hash=this.files.store.db.prepare("SELECT NULLIF(content_text,'') AS object_hash FROM file_control_state WHERE id=? AND kind='file_version'").get(fileVersionId(id))?.object_hash;
    return 'file-extraction:'+sha256(JSON.stringify([hash??id,this.configuration(id,phase).fingerprint]));
  }
  private deleteProcessorWaitByToken(token:string){for(const [k,v] of this.processorWaitMap)if(v.token===token)this.processorWaitMap.delete(k);}
  private hasProcessorWaitByToken(token:string){for(const v of this.processorWaitMap.values())if(v.token===token)return true;return false;}
  imageProcessorWait(id:string,key?:string){const rows=[...this.processorWaitMap.values()].filter(r=>r.capture_id===id||(key!==undefined&&r.resource_key===key));return rows.some(r=>this.activeProcessorCalls.has(r.token))?'running' as const:rows.length?'unknown' as const:null;}
  clearImageProcessorWait(id:string){for(const [k,v] of this.processorWaitMap)if(v.capture_id===id)this.processorWaitMap.delete(k);}
  private mediaAddress(stage:MediaStage,endpoint:string,apiKey:string){
    if(!apiKey||!isLoopback(endpoint))return;
    const expected=new URL(stage==='ocr'?this.media.ocrEndpoint:this.media.asrEndpoint);if(stage==='diarize')expected.pathname=expected.pathname.replace(/\/transcribe\/?$/,'/diarize');
    return new URL(endpoint).toString()===expected.toString()?{endpoint:expected.toString(),apiKey}:undefined;
  }
  private requestForMedia(token:string,input:{step:ExecutionStep;generation:string;endpoint:string;apiKey:string;stage:MediaStage;assert:()=>void}):MediaRequestIdentity|undefined{
    const address=this.mediaAddress(input.stage,input.endpoint,input.apiKey);if(!address)return;
    return {requestId:token,requestScope:this.mediaCalls.scope(input.step.id,input.generation,token),onRequest:()=>{
      this.assertOpen();input.assert();this.mediaCalls.begin({requestId:token,captureId:String(input.step.input.captureId),step:input.step,generation:input.generation,configuration:sha256(JSON.stringify(address)),stage:input.stage});
    },onExecutionFacts:supported=>{if(!this.stopping&&!this.closing)this.mediaCalls.support(token,supported);}};
  }
  /** Called only inside the engine's successful artifact transaction. */
  completeMediaStep(stepId:string){
    for(const call of this.mediaCalls.pending().filter(call=>call.stepId===stepId&&call.state==='issued')){
      this.deleteProcessorWaitByToken(call.requestId);this.mediaCalls.cleanup(call.requestId);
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
  private mediaCallCurrent(call:MediaExecutionCall){
    const step=this.engine.get(call.stepId);if(!step||JSON.stringify(step.input)!==JSON.stringify(call.input))return false;
    if(this.imageControl?.owns(call.captureId))return this.imageControl.mediaCallCurrent?.(call)??false;
    return this.exists(call.captureId,call.generation);
  }
  /** A local media worker restart proves the prior recognizer is gone. Its
   * retained fact is enough to safely replay the same input, unlike a merely
   * lost response whose old process may still be running. */
  private recoverMediaCall(call:MediaExecutionCall){
    if(call.stage==='ocr'||this.stopping||this.closing||this.activeProcessorCalls.has(call.requestId))return;
    const current=this.mediaCalls.get(call.requestId),fact=current?.fact;
    if(!current||!fact)return;
    const succeeded=fact.state==='succeeded',interrupted=fact.state==='unknown'&&['worker_restarted','receipt_unavailable'].includes(fact.outcome??'');
    if(!succeeded&&!interrupted)return;
    const db=this.files.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const wait=this.hasProcessorWaitByToken(call.requestId),step=this.engine.get(call.stepId),job=db.prepare("SELECT revision AS state,json_extract(metadata_json,'$.error') AS error FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(call.captureId)) as {state:string;error:string|null}|undefined;
      // Only an issued-call block may be released here. Configuration, model
      // authorization and capability waits keep their own explicit owners.
      const issuedCallError=job?.error===null||['processor_response_unknown','processor_still_running','processor_not_configured','interrupted'].includes(String(job?.error));
      if(!wait||!step||!job||!issuedCallError||['running','succeeded','cancelled','superseded'].includes(step.state)||['succeeded','cancelled','superseded'].includes(String(job.state))){if(own)db.exec('COMMIT');return;}
      this.deleteProcessorWaitByToken(call.requestId);
      this.mediaCalls.settle(call.requestId);this.mediaCalls.cleanup(call.requestId);
      // An unknown worker fact cannot be erased remotely. Drop the local
      // ledger row so it is not probed forever; the consumed request ID stays
      // reserved by the worker and is never reused.
      if(interrupted)this.mediaCalls.erased(call.requestId);
      this.engine.retry(call.stepId,false);
      const errFilter="(json_extract(metadata_json,'$.error') IS NULL OR json_extract(metadata_json,'$.error') IN ('processor_response_unknown','processor_still_running','processor_not_configured','interrupted'))";
      if(db.prepare(`UPDATE pipeline_work_queue SET revision='waiting',metadata_json=json_set(metadata_json,'$.available_at',0,'$.error',null),updated_at=? WHERE id=? AND kind='file_job' AND revision IN ('blocked','failed') AND ${errFilter}`).run(new Date().toISOString(),fileJobId(call.captureId)).changes)recordUpsertChange(db,call.captureId);
      else db.prepare(`UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.available_at',0,'$.error',null),updated_at=? WHERE id=? AND kind='file_job' AND revision='waiting' AND ${errFilter}`).run(new Date().toISOString(),fileJobId(call.captureId));
      if(own)db.exec('COMMIT');
      this.log(succeeded?'file.recovered':'file.interrupted',call.captureId,{operation:'file_process',category:'interrupted'},'info');
      return call.captureId;
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  private recoverKnownMediaFacts(){
    if(this.stopping||this.closing)return;
    for(const call of this.mediaCalls.pending()){
      const id=this.recoverMediaCall(call);if(id)this.enqueue(id,'pipeline');
    }
  }
  private startMediaReconciliation(){
    if(this.stopping||this.closing)return;
    const calls=this.mediaCalls.pending(),pending=new Set(calls.map(call=>call.requestId));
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
      if(call.supported===0){this.mediaCalls.erased(call.requestId);return;}
      if(await eraseMediaExecutionFact(transport)){this.abort.signal.throwIfAborted();this.mediaCalls.erased(call.requestId);}return;
    }
    const fact=await readMediaExecutionFact(transport);this.abort.signal.throwIfAborted();if(!fact||!this.mediaCalls.observe(call.requestId,fact))return;
    // Audio execution has no side effect beyond the derived artifact, so a
    // worker restart or an already-successful fact safely releases the same
    // input for a fresh request instead of leaving an unknown wait forever.
    const recovered=this.recoverMediaCall(this.mediaCalls.get(call.requestId)!);if(recovered){this.enqueue(recovered,'pipeline');return;}
    if(!['failed','succeeded'].includes(fact.state))return;
    const db=this.files.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const current=this.mediaCalls.get(call.requestId),wait=this.hasProcessorWaitByToken(call.requestId),step=this.engine.get(call.stepId);
      if(!current||current.state!=='issued'){if(own)db.exec('COMMIT');return;}
      const valid=this.currentMediaAddress(call)&&this.mediaCallCurrent(call);
      if(!wait||!valid||step&&['succeeded','failed','cancelled','superseded'].includes(step.state)){
        // Terminal physical proof can release only the owned wait/cleanup. It
        // cannot restore cancelled inputs or a missing body to publication.
        this.deleteProcessorWaitByToken(call.requestId);this.mediaCalls.cleanup(call.requestId);
      }else if(fact.state==='failed'&&this.engine.recoverAttemptCount(call.stepId,call.input,call.issuedAttempt)){
        this.deleteProcessorWaitByToken(call.requestId);this.mediaCalls.settle(call.requestId);this.mediaCalls.cleanup(call.requestId);
        if(fact.failureCode==='unsupported_input')this.engine.fail(call.stepId,'unsupported_format');else this.engine.retry(call.stepId,false);
      }
      // A successful worker fact without its committed artifact remains guarded.
      if(own)db.exec('COMMIT');
    }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  }
  /** Reuse the durable issued-call ledger across all accepted image adapters. */
  runImageProcessor<T>(id:string,key:string,signal:AbortSignal,execute:(request?:MediaRequestIdentity)=>Promise<T>,media?:{step:ExecutionStep;generation:string;endpoint:string;apiKey:string;assert:()=>void}):Promise<T>{return this.trackPhysical((async()=>{
    this.assertOpen();
    if(this.imageProcessorWait(id,key))throw new ExecutionFailure('blocked',this.imageProcessorWait(id,key)==='unknown'?'processor_response_unknown':'processor_still_running');
    const token=randomUUID();this.processorWaitMap.set(key,{resource_key:key,capture_id:id,token,state:'running'});this.activeProcessorCalls.add(token);
    const clear=()=>{const cur=this.processorWaitMap.get(key);if(!this.stopping&&cur?.token===token)this.processorWaitMap.delete(key);};
    const unknown=()=>{const cur=this.processorWaitMap.get(key);if(!this.stopping&&cur?.token===token)cur.state='unknown';};signal.addEventListener('abort',unknown,{once:true});
    const request=media?this.requestForMedia(token,{...media,stage:'ocr'}):undefined;
    try{const result=await execute(request);this.assertOpen();if(!this.mediaCalls.get(token))clear();return result;}
    catch(error){this.assertOpen();const tracked=this.mediaCalls.get(token),notIssued=request&&!tracked,known=error instanceof z.ZodError||error instanceof StoreError&&[400,409,413,415,422].includes(error.statusCode)||error instanceof ProviderFailure&&(error.details.executionStarted===false||!['provider_timeout','provider_unavailable'].includes(error.details.code));if(notIssued||!tracked&&known&&!signal.aborted)clear();else if(error instanceof ProviderFailure&&error.details.executionStarted===false){this.deleteProcessorWaitByToken(token);this.mediaCalls.cleanup(token);this.mediaCalls.erased(token);}else unknown();if(tracked&&!(error instanceof ProviderFailure&&error.details.executionStarted===false)&&!signal.aborted)throw new ExecutionFailure('blocked','processor_response_unknown');throw error;}
    finally{signal.removeEventListener('abort',unknown);this.activeProcessorCalls.delete(token);}
  })());}
  private processorWaits(id:string){let k1='',k2='';try{k1=this.workerKey(id);k2=this.workerKey(id,'summary');}catch{}return [...this.processorWaitMap.values()].filter(r=>r.capture_id===id||k1&&r.resource_key===k1||k2&&r.resource_key===k2);}
  cancellation(id:string){
    if(this.imageControl?.owns(id))return this.imageControl.cancellation(id);
    const job=this.files.store.db.prepare("SELECT revision AS state,content_text AS summary_state FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id)),waits=this.processorWaits(id);
    const running=waits.some(row=>this.activeProcessorCalls.has(String(row.token))),wait=running?'running':waits.length?'unknown':null;
    let archiveBlocked=false;try{archiveBlocked=this.configuration(id,'pipeline').receipt.processorId==='archive'&&job?.state==='blocked';}catch{}
    return {canCancel:!!job&&!archiveBlocked&&(['waiting','running','failed','blocked'].includes(String(job.state))||!this.optionalSummary(id)&&['waiting','running','failed','blocked'].includes(String(job.summary_state))),wait};
  }
  cancel(id:string){
    if(this.imageControl?.owns(id))return {...this.imageControl.cancel(id),...this.imageControl.cancellation(id)};
    this.files.version(id);const db=this.files.store.db,job=db.prepare("SELECT revision AS state,content_text AS summary_state FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id));if(!job)throw new StoreError('File job unavailable',404);
    if(!this.cancellation(id).canCancel)return {state:job.state==='succeeded'&&job.summary_state!=='cancelled'?'completed':'cancelled',...this.cancellation(id)};
    // Revoke all unfinished steps for this file; completed raw artifacts remain intact.
    this.manualCancellation=true;try{
    for(const row of db.prepare("SELECT id FROM jobs WHERE operation_id=? AND state NOT IN ('succeeded','cancelled','superseded')").all('file:'+id))this.engine.cancel(String(row.id));
    }finally{this.manualCancellation=false;}
    const prevCancelState=db.prepare("SELECT revision AS state FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id))?.state;
    db.prepare("UPDATE pipeline_work_queue SET revision=CASE WHEN revision='succeeded' THEN revision ELSE 'cancelled' END,content_text=CASE WHEN content_text='succeeded' THEN content_text ELSE 'cancelled' END,metadata_json=json_set(metadata_json,'$.error','cancelled'),updated_at=? WHERE id=? AND kind='file_job'").run(new Date().toISOString(),fileJobId(id));
    if(prevCancelState&&prevCancelState!=='succeeded'&&prevCancelState!=='cancelled')recordUpsertChange(db,id);
    this.files.releaseSnapshotInput(id);this.log('file.cancelled',id,{operation:'file_process'});return {state:'cancelled',...this.cancellation(id)};
  }
  /** Publication is cancelled immediately; an issued processor may still finish remotely. */
  private waitForProcessor<T>(id:string,execute:(signal:AbortSignal,request?:MediaRequestIdentity)=>Promise<T>,preserveCancellation=false,timeoutMs:number|null=this.saved.settings.timeoutMs,media?:{step:ExecutionStep;generation:string;endpoint:string;apiKey:string;stage:MediaStage;assert:()=>void}):Promise<T>{return this.trackPhysical((async()=>{
    this.assertOpen();
    const active=this.execution.getStore();active?.signal.throwIfAborted();
    const phase=active?.step.kind==='files.summary'?'summary':'pipeline',key=this.workerKey(id,phase);
    if(this.processorWaits(id).length)throw new ExecutionFailure('blocked',this.cancellation(id).wait==='running'?'processor_still_running':'processor_response_unknown');
    const token=randomUUID();
    this.processorWaitMap.set(key,{resource_key:key,capture_id:id,token,state:'running'});this.activeProcessorCalls.add(token);
    // Manual cancellation only revokes publication. Keep the original deadline for the issued call.
    const revoked=new AbortController(),forward=()=>{if(preserveCancellation||!this.manualCancellation)revoked.abort(active?.signal.reason);};
    active?.signal.addEventListener('abort',forward,{once:true});
    // Model admission can wait indefinitely; the Agent budgets admitted model
    // work. Only concrete processor transports use the configured file timeout.
    const signal=AbortSignal.any([this.abort.signal,revoked.signal,...(timeoutMs===null?[]:[AbortSignal.timeout(timeoutMs)])]);
    const clear=()=>{const cur=this.processorWaitMap.get(key);if(!this.stopping&&cur?.token===token)this.processorWaitMap.delete(key);};
    const unknown=()=>{const cur=this.processorWaitMap.get(key);if(!this.stopping&&cur?.token===token)cur.state='unknown';};
    signal.addEventListener('abort',unknown,{once:true});
    if(signal.aborted)unknown();
    const request=media?this.requestForMedia(token,media):undefined;
    try{const result=await execute(signal,request);this.assertOpen();if(!this.mediaCalls.get(token))clear();return result;}
    catch(error){
      this.assertOpen();
      if(error instanceof FunasrWorkerFailure&&error.response.execution!=='unknown'){
        clear();if(this.mediaCalls.get(token)){this.mediaCalls.cleanup(token);if(error.response.execution==='not_started')this.mediaCalls.erased(token);}
        throw error;
      }
      // Explicit rejection / local validation is distinguishable from a lost response.
      const known=error instanceof ExecutionFailure&&error.category==='waiting'||error instanceof ProviderFailure&&(error.details.executionStarted===false||!['provider_timeout','provider_unavailable'].includes(error.details.code))||error instanceof StoreError&&[400,409,413,415,422].includes(error.statusCode)||error instanceof z.ZodError;
      if(request&&!this.mediaCalls.get(token)||!this.mediaCalls.get(token)&&known&&!signal.aborted)clear();
      else if(error instanceof ProviderFailure&&error.details.executionStarted===false){clear();this.mediaCalls.cleanup(token);this.mediaCalls.erased(token);}
      else unknown();if(this.mediaCalls.get(token)&&!signal.aborted)throw new ExecutionFailure('blocked','processor_response_unknown');throw error;
    }finally{signal.removeEventListener('abort',unknown);active?.signal.removeEventListener('abort',forward);this.activeProcessorCalls.delete(token);}
  })());}
  /** Publish the current definition after an already-authorized evidence edit;
   * enrollment does not execute a model or lift a semantic withdrawal. */
  refreshSummaryReceipt(id:string){
    const job=this.files.store.db.prepare("SELECT revision AS state,content_text AS summary_state,current AS auto_eligible FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id));
    if(!this.closing&&!this.stopping&&job?.auto_eligible&&job.state==='succeeded'&&job.summary_state==='waiting'&&!this.files.store.db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_semantic_withdrawal'").get(`fsw:${id}`))this.enqueue(id,'summary');
  }
  private semanticCallStarted(id:string){
    const nowIso=new Date().toISOString();
    this.files.store.db.prepare("INSERT OR IGNORE INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_semantic_call','1','','{}',1,?,?)").run(`fsc:${id}`,id,nowIso,nowIso);
  }
  private withAttribution(records:CaptureRecord[]):ContextRecord[]{
    return records.map(record=>{const pin=record.provenance?.sourceId?this.files.sources.contexts.identity(record.provenance.sourceId):undefined;
      const opened=pin?this.files.sources.contexts.open([pin]):[];
      const attributionContext=this.options.contextForEvidence?.(record)??{version:1 as const,ownerRelation:'unknown' as const,basis:'default' as const,...(pin?{sourceContexts:opened.length?opened:[pin]}:{})};
      return {...record,attributionContext};
    });
  }
  private semanticContextFingerprint(id:string){const sourceId=this.files.version(id).source_id,pin=this.files.sources.contexts.identity(sourceId);return pin?sha256(JSON.stringify(pin)):undefined;}
  retry(id:string,stage:'transcribe'|'diarize'|'summary'='transcribe',reuseMatchingSteps=false,confirmUnknown=false,override?:{artifactId:string;options:FileDiarizationOptions|null}){
    this.assertOpen();
    if(this.imageControl?.owns(id))return this.imageControl.retry(id,!reuseMatchingSteps,confirmUnknown);
    this.files.version(id);const db=this.files.store.db,waits=this.processorWaits(id);
    const retired=this.retiredAudioVersion(id);
    if(retired&&stage!=='transcribe')throw new StoreError('The pinned audio implementation is unavailable; explicitly retry transcription with the current recipe',409);
    if(waits.some(row=>this.activeProcessorCalls.has(String(row.token))))throw new StoreError(moteText("当前处理尚未结束，稍后再试。"),409);
    if(waits.length&&(!confirmUnknown||!this.ownerCanConfirmUnknown(id)))throw new StoreError(moteText("上次处理是否结束未知，重试可能重复执行。确认后继续。"),409);
    if(db.prepare("SELECT 1 FROM pipeline_work_queue WHERE id=? AND kind='file_job' AND (revision='running' OR content_text='running')").get(fileJobId(id)))throw new StoreError('File processing is active',409);
    const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
    try{
    const intentChanged=this.rememberModelIntent(id,stage==='summary'?'summary':'pipeline');if(intentChanged&&stage!=='summary')db.prepare("DELETE FROM file_control_state WHERE id=? AND kind='media_model_intent'").run(`mmi:${id}:summary`);
    if(override){
      if(stage!=='diarize'||!db.prepare("SELECT 1 FROM item_outputs WHERE id=? AND item_id=? AND kind='file_artifact' AND revision='transcript' AND current=1").get(override.artifactId,id))throw new StoreError('Current raw transcript required for scoped diarization',409);
      if(override.options){const options=fileDiarizationOptionsSchema.parse(override.options);if(options.processor!=='audio.diarize')throw new StoreError('The selected diarization processor is unavailable',409);const nowIso=new Date().toISOString();db.prepare("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_diarization_override','1','',?,1,?,?) ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at").run(`fdo:${id}`,id,JSON.stringify(options),nowIso,nowIso);}
      else db.prepare("DELETE FROM file_control_state WHERE id=? AND kind='file_diarization_override'").run(`fdo:${id}`);
      this.configurationCache.clear();
    }
    if(confirmUnknown)for(const row of waits){const cur=this.processorWaitMap.get(row.resource_key);if(cur?.token===row.token)this.processorWaitMap.delete(row.resource_key);}
    db.prepare("DELETE FROM file_control_state WHERE id=? AND kind='file_semantic_withdrawal'").run(`fsw:${id}`);
    if(stage==='summary'){
      db.prepare("UPDATE pipeline_work_queue SET content_text='waiting',metadata_json=json_set(metadata_json,'$.available_at',0,'$.error',null),updated_at=? WHERE id=? AND kind='file_job'").run(new Date().toISOString(),fileJobId(id));
      if(!reuseMatchingSteps){db.prepare("DELETE FROM item_outputs WHERE kind='file_summary_page' AND item_id=?").run(id);if(!intentChanged)for(const row of db.prepare("SELECT id FROM jobs WHERE operation_id=? AND slot='file-summary' AND active=1 AND kind LIKE 'file-step.%'").all('file:'+id))this.engine.retry(String(row.id),true);}
    }
    else {const nowIso=new Date().toISOString();if(stage==='transcribe')db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.policy_json',null,'$.config_revision',null,'$.reuse_allowed',?),updated_at=? WHERE id=? AND kind='file_job'").run(Number(reuseMatchingSteps&&!retired),nowIso,fileJobId(id));this.membershipVersion++;const prevRetryState=db.prepare("SELECT revision AS state FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id))?.state;db.prepare("UPDATE pipeline_work_queue SET revision='waiting',current=1,metadata_json=json_set(metadata_json,'$.attempts',0,'$.available_at',0,'$.error',null),updated_at=? WHERE id=? AND kind='file_job'").run(nowIso,fileJobId(id));if(prevRetryState&&prevRetryState!=='waiting')recordUpsertChange(db,id);if(!reuseMatchingSteps||retired)db.prepare(stage==='transcribe'?"DELETE FROM pipeline_work_queue WHERE kind='file_step' AND item_id=?":"DELETE FROM pipeline_work_queue WHERE kind='file_step' AND item_id=? AND revision!='extract'").run(id);}
    // An explicit retry also clears an unfinished child's provider backoff.
    if(!intentChanged&&stage!=='summary')for(const row of db.prepare("SELECT id FROM jobs WHERE operation_id=? AND slot='file-pipeline' AND active=1 AND generation=? AND kind LIKE 'file-step.%' AND state NOT IN ('succeeded','running') AND (?=0 OR json_extract(input,'$.name')!='extract')").all('file:'+id,this.configuration(id,'pipeline').fingerprint,Number(stage==='diarize')))this.engine.retry(String(row.id),true);
    const prior=this.engine.list({operationId:'file:'+id,kind:stage==='summary'?'files.summary':'files.pipeline',limit:100}).items.find(step=>this.validStep(step,stage==='summary'?'summary':'pipeline'));if(prior&&!intentChanged)this.engine.retry(prior.id,true);
    if(intentChanged)this.enqueue(id,stage==='summary'?'summary':'pipeline');
    if(own)db.exec('COMMIT');
    }catch(error){if(own){if(db.isTransaction){db.exec('ROLLBACK');}}this.configurationCache.clear();throw error;}
    this.log('file.retry',id,{operation:stage==='transcribe'?'extract':stage});
    return {queued:true};
  }
  explain(id:string,summary?:{sourceId:string;mimeType?:string;hasOriginal:boolean}){
    let sourceId:string,mimeType:string|undefined,hasOriginal:boolean;
    if(summary){({sourceId,mimeType,hasOriginal}=summary);}
    else{const v=this.files.version(id),manifest=JSON.parse(v.manifest) as FileRevision;sourceId=v.source_id;mimeType=manifest.item.mimeType;hasOriginal=!!v.object_hash;}
    const job=this.files.store.db.prepare("SELECT json_extract(metadata_json,'$.policy_json') AS policy_json,json_extract(metadata_json,'$.config_revision') AS config_revision FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id));
    const applied=job?.policy_json?JSON.parse(String(job.policy_json)) as AppliedFilePolicy:null,current=this.scopedPolicy(id,sourceId,mimeType??'application/octet-stream');
    const processor=this.runtime.registry.list().find(p=>p.id===(applied??current).profile.processorId);
    return {hasOriginal,capabilities:{dialogue:processor?.dialogue===true,summary:!!processor&&processor.allowSummary!==false},snapshots:this.files.store.db.prepare("SELECT revision AS fingerprint,metadata_json AS receipt FROM file_control_state WHERE kind='file_config_snapshot' AND item_id=? ORDER BY rowid DESC LIMIT 100").all(id).map(row=>({fingerprint:row.fingerprint,...JSON.parse(String(row.receipt))})),applied,
      executionFingerprint:job?.config_revision??null,current};
  }
  match(raw:unknown){const q=z.object({sourceId:z.string().min(1).max(128),mimeType:z.string().regex(/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/)}).strict().parse(raw);return selectFilePolicy(this.policy(),q.sourceId,q.mimeType,this.saved.revision);}
  private previews=new Map<string,MaintenancePreview>();
  /** A scope selects data; current source and evidence authority is checked separately. */
  private assertMaintenanceCurrent(ids:readonly string[],scope:QueryScope,access?:MaintenanceAccess){
    for(const id of ids){
      const v=this.files.version(id),source=this.files.sources.getSource(v.source_id),manifest=JSON.parse(v.manifest),record=this.files.store.evidenceMetadata([id])[0];
      const head=this.files.store.db.prepare("SELECT CASE WHEN current=0 THEN 1 ELSE 0 END AS origin_missing FROM file_control_state WHERE item_id=? AND kind='file_head'").get(id);
      if(!head||!record||record.privacy.excluded||!this.files.store.isCurrentEvidence(id)||!fileAttachmentAvailable(this.files.store,id,true)||
        !source.enabled||source.retention==='reference'||manifest.item.layer==='reference'||
        manifest.item.layer==='snapshot'&&(source.retention!=='snapshot'||Boolean(head.origin_missing))||
        scope.kind==='selection'&&scope.sourceIds!==undefined&&!scope.sourceIds.includes(v.source_id)||
        scope.evidenceIds!==undefined&&!scope.evidenceIds.includes(id)||!withinEvidenceScope(record,scope))
        throw new StoreError('Selected file is unavailable or outside the permitted scope',409);
      const temporary=manifest.item.layer==='snapshot'?this.files.store.db.prepare("SELECT content_text AS object_hash FROM file_control_state WHERE id=? AND kind='file_snapshot_input'").get(`fsi:${id}`):undefined;
      const hash=v.object_hash??(temporary?String(temporary.object_hash):undefined);
      if(hash){
        try{if(hash!==manifest.sha256||this.files.store.assets.get(hash).bytes!==manifest.sizeBytes||!this.files.store.assets.retained(hash))throw Error();}
        catch{throw new StoreError('Selected file original is unavailable',409);}
      }else if(manifest.item.layer!=='snapshot')throw new StoreError('Selected file original is unavailable',409);
    }
    access?.(ids,scope);
  }
  private requiresOriginal(id:string){
    return this.files.detail(id,false).item.layer==='snapshot'&&!this.files.store.db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_snapshot_input'").get(`fsi:${id}`);
  }
  private assertMaintenanceDependencies(ids:readonly string[],access?:MaintenanceAccess){
    const records=this.files.store.evidenceMetadata(ids),byId=new Map(records.map(record=>[record.id,record]));
    if(ids.some(id=>!byId.has(id)||byId.get(id)!.privacy.excluded||!this.files.store.isCurrentEvidence(id)))throw new StoreError('Maintenance evidence is unavailable',409);
    access?.(ids,{kind:'all'});
  }
  preview(raw:unknown,access?:MaintenanceAccess,authorizeSource?:(id:string)=>void){
    const q=z.object({revision:z.string(),scope:queryScopeSchema,type:fileTypePattern.default('*/*'),profileId:z.string().max(100).optional()}).strict().parse(raw);
    if(q.revision!==this.view().revision)throw new StoreError(moteText("设置已改变，刷新后重新预览"),409);
    if((q.scope.kind==='selection'&&q.scope.sourceIds&&q.scope.sourceIds.length>1000)||(q.scope.evidenceIds&&q.scope.evidenceIds.length>1000))throw new StoreError('Selection is too large',413);
    const empty=q.scope.kind==='selection'&&q.scope.sourceIds?.length===0||q.scope.evidenceIds?.length===0;
    if(!empty){
      if(q.scope.kind==='selection')for(const id of q.scope.sourceIds??[]){const source=this.files.sources.getSource(id);authorizeSource?.(id);if(!source.enabled||source.retention==='reference')throw new StoreError('Selected source is unavailable for file processing',409);}
      if(q.scope.evidenceIds?.length)this.assertMaintenanceCurrent(q.scope.evidenceIds,q.scope,access);
    }
    const now=Date.now();for(const [key,p] of this.previews)if(p.expires<now)this.previews.delete(key);
    if(this.previews.size>=20)this.previews.delete(this.previews.keys().next().value!);
    const mime=q.type==='*/*'?'%':q.type.replace('*','%');
    const sourceIds=q.scope.kind==='selection'?q.scope.sourceIds:undefined,evidenceIds=q.scope.evidenceIds;
    const select=this.files.store.db.prepare("SELECT v.rowid AS rowid,v.item_id AS capture_id FROM file_control_state h JOIN file_control_state v ON v.id='fv:'||h.item_id AND v.kind='file_version' JOIN pipeline_work_queue j ON j.id='fj:'||v.item_id AND j.kind='file_job' JOIN items c ON c.id=v.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE h.kind='file_head' AND v.rowid>? AND json_extract(v.metadata_json,'$.manifest.item.mimeType') LIKE ? AND (? IS NULL OR json_extract(v.metadata_json,'$.source_id') IN (SELECT value FROM json_each(?))) AND (? IS NULL OR v.item_id IN (SELECT value FROM json_each(?))) AND (? IS NULL OR c.device_id=?) AND (? IS NULL OR c.context_at>=?) AND (? IS NULL OR c.context_at<?) ORDER BY v.rowid LIMIT 256");
    const items:{id:string;title:string;profileName:string;rule:AppliedFilePolicy['rule'];services:{name:string;execution:string}[];summarize:boolean;understandingEnabled:boolean;requiresOriginal:boolean;fingerprint:string}[]=[];let skipped=0;
    let cursor=0,bounded=false;
    for(;;){
     const rows=select.all(cursor,mime,sourceIds===undefined?null:JSON.stringify(sourceIds),JSON.stringify(sourceIds??[]),evidenceIds===undefined?null:JSON.stringify(evidenceIds),JSON.stringify(evidenceIds??[]),q.scope.deviceId??null,q.scope.deviceId??null,q.scope.after??null,q.scope.after?new Date(q.scope.after).toISOString():null,q.scope.before??null,q.scope.before?new Date(q.scope.before).toISOString():null);
     if(!rows.length)break;
     for(const row of rows){cursor=Number(row.rowid);const id=String(row.capture_id);
      try{this.assertMaintenanceCurrent([id],q.scope,access);}catch(error){if(q.scope.kind==='selection'||q.scope.evidenceIds!==undefined)throw error;continue;}
      const file=this.files.detail(id,false),selected=this.explain(id).current;
      if(q.profileId&&selected.profile.id!==q.profileId)continue;
      if(selected.profile.processorId==='archive'||file.job?.state==='running'||file.job?.summary_state==='running'||file.job?.state==='cancelled'||file.job?.summary_state==='cancelled'||file.job?.state==='skipped'){skipped++;continue;}
      if(items.length===100){bounded=true;break;}
      items.push({id,title:file.item.title,profileName:selected.profile.name,rule:selected.rule,services:selected.services.map(({name,execution})=>({name,execution})),summarize:selected.profile.summarize,understandingEnabled:Boolean(this.imageControl?.owns(id)&&this.imageControl.settings().understandingEnabled),requiresOriginal:Boolean(this.requiresOriginal(id)),fingerprint:this.jobFingerprint(id)});
     }
     if(bounded||rows.length<256)break;
    }
    const token=randomUUID();this.previews.set(token,{revision:this.saved.revision,expires:now+600000,scope:q.scope,items:items.map(({id,fingerprint,requiresOriginal})=>({id,fingerprint,requiresOriginal}))});
    return {token,revision:this.view().revision,count:items.length,skipped,bounded,items:items.map(({fingerprint,...item})=>item)};
  }
  private jobFingerprint(id:string){return sha256(JSON.stringify([this.files.store.db.prepare(`SELECT ${FJ_COLS} FROM pipeline_work_queue WHERE id=? AND kind='file_job'`).get(fileJobId(id)),this.options.analysisRevision?.(),this.imageControl?.owns(id)?this.imageControl.settings():null]));}
  private reprocessPreview(raw:unknown,access?:MaintenanceAccess){
    const q=z.object({token:z.string().uuid()}).strict().parse(raw),preview=this.previews.get(q.token);
    if(!preview||preview.expires<Date.now()||preview.revision!==this.saved.revision)throw new StoreError(moteText("预览已过期或设置已改变，重新预览"),409);
    this.assertMaintenanceCurrent(preview.items.map(item=>item.id),preview.scope,access);
    for(const item of preview.items)if(this.jobFingerprint(item.id)!==item.fingerprint||Boolean(this.requiresOriginal(item.id))!==item.requiresOriginal)throw new StoreError(moteText("文件状态已改变，重新预览"),409);
    return {token:q.token,preview};
  }
  private completedReprocess(raw:unknown,access?:MaintenanceAccess){
    const {token}=z.object({token:z.string().uuid()}).strict().parse(raw),row=this.files.store.db.prepare("SELECT id,operation_id,revision,state FROM task_records WHERE request_id=? AND kind='file-reprocess'").get('file-reprocess:'+token);
    if(!row)return;
    if(row.state==='stale'){
      // Publishing new extraction results invalidates the task's private input and
      // result along with other dependent products. The non-content receipt is
      // still a deduplication fact, provided every original remains readable.
      const ids=this.files.store.db.prepare("SELECT target_id FROM evidence_links WHERE owner_type='task' AND target_type IN ('item','capture') AND role='evidence' AND owner_id=?").all(row.id).map(value=>String(value.target_id));
      this.assertMaintenanceDependencies(ids,access);
      for(const id of ids)if(this.files.store.db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_version'").get(fileVersionId(id)))this.assertMaintenanceCurrent([id],{kind:'all'},access);
      const count=/^file-reprocess:[0-9a-f-]{36}:(\d{1,3})$/.exec(String(row.operation_id));
      if(!count||Number(count[1])>100)throw new StoreError('Maintenance command is no longer available',409);
      return {queued:Number(count[1])};
    }
    if(row.state!=='succeeded')throw new StoreError('Maintenance command is no longer available',409);
    const tasks=new TaskRecords(this.files.store),id=String(row.id),revision=Number(row.revision);
    const current=(ids:readonly string[])=>this.assertMaintenanceDependencies(ids,access);
    const input=tasks.input<{scope:QueryScope;ids:string[]}>(id,revision,current);
    this.assertMaintenanceCurrent(input.ids,input.scope,access);
    return tasks.result<{queued:number}>(id,revision,current)!;
  }
  cancelPreview(token:string){
    z.string().uuid().parse(token);
    if(this.files.store.db.prepare("SELECT 1 FROM task_records WHERE request_id=?").get('file-reprocess:'+token))throw new StoreError('Maintenance command has already started',409);
    if(!this.previews.delete(token))throw new StoreError('Maintenance preview is unavailable',409);
    return {cancelled:true};
  }
  /** The preview freezes the targets; the caller still has to supply owner authority. */
  reprocessTargets(raw:unknown,access?:MaintenanceAccess):readonly string[]{return this.completedReprocess(raw,access)?[]:this.reprocessPreview(raw,access).preview.items.map(item=>item.id);}
  reprocess(raw:unknown,access?:MaintenanceAccess){
    const completed=this.completedReprocess(raw,access);if(completed)return completed;
    const {token,preview}=this.reprocessPreview(raw,access),db=this.files.store.db,own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      const ids=preview.items.map(item=>item.id),tasks=new TaskRecords(this.files.store),dependencies={version:1 as const,complete:true as const,ids};
      const current=(evidence:readonly string[])=>{this.assertMaintenanceDependencies(evidence,access);this.assertMaintenanceCurrent(ids,preview.scope,access);};
      const task=tasks.create({operationId:'file-reprocess:'+token+':'+ids.length,kind:'file-reprocess',requestId:'file-reprocess:'+token,input:{scope:preview.scope,ids,revision:preview.revision},evidenceDependencies:dependencies},current);
      for(const item of preview.items){
        if(this.options.modelAuthority&&!this.options.modelAuthority.ownerIntent?.(item.id))throw new StoreError('Explicit model processing intent is required',409);
        const queued=this.retry(item.id,'transcribe',!this.imageControl?.owns(item.id));
        if(!queued.queued)throw new StoreError('Selected file cannot be processed',409);
        if(item.requiresOriginal&&db.prepare("UPDATE pipeline_work_queue SET revision='blocked',metadata_json=json_set(metadata_json,'$.error','snapshot_input_expired'),updated_at=? WHERE id=? AND kind='file_job'").run(new Date().toISOString(),fileJobId(item.id)).changes)recordUpsertChange(db,item.id);
      }
      tasks.saveResult(task.id,task.revision,{queued:ids.length},dependencies,current);
      if(own)db.exec('COMMIT');
    }catch(e){if(own&&db.isTransaction)db.exec('ROLLBACK');throw e;}
    return {queued:preview.items.length};
  }
  private project(step:ExecutionStep,phase:'pipeline'|'summary'){
    const id=String(step.input.captureId);if(!this.validStep(step,phase)){this.programRuns.delete(step.id);return;}
    const state=step.state,db=this.files.store.db;
    {
      if(state==='running'){if(!this.programRuns.has(step.id))this.programRuns.set(step.id,performance.now());}
      else if(this.programRuns.has(step.id)){
        const started=this.programRuns.get(step.id)!;this.programRuns.delete(step.id);
        if(state!=='succeeded')this.log(state==='waiting'?'file.waiting':state==='blocked'?'file.blocked':state==='cancelled'||state==='superseded'?'file.cancelled':'file.failed',id,{operation:phase==='summary'?'summary':'file_process',attempt:step.attempts,category:step.error??state,durationMs:performance.now()-started,...(state==='waiting'?{retryAfterMs:Math.max(0,step.availableAt-Date.now())}:{})},state==='failed'?'error':'info');
      }
    }
    if(['succeeded','failed','cancelled','superseded'].includes(state)){
      const slot=phase==='summary'?'file-summary':'file-pipeline';
      const orphanIds=(db.prepare("SELECT id FROM jobs WHERE operation_id=? AND active=1 AND slot=? AND kind LIKE 'file-step.%' AND state='waiting'").all('file:'+id,slot) as {id:string}[]).map(r=>r.id);
      if(orphanIds.length)this.engine.retireWaitingSteps(orphanIds,'superseded');
    }
    const nowIso=new Date().toISOString();
    if(phase==='summary'){db.prepare("UPDATE pipeline_work_queue SET content_text=?,metadata_json=json_set(metadata_json,'$.error',?),updated_at=? WHERE id=? AND kind='file_job'").run(state,['running','succeeded','blocked'].includes(state)&&step.error!=='processor_still_running'?null:step.error??null,nowIso,fileJobId(id));return;}
    const previous=db.prepare("SELECT revision AS state FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id))?.state;
    db.prepare("UPDATE pipeline_work_queue SET revision=?,metadata_json=json_set(metadata_json,'$.attempts',?,'$.available_at',?,'$.error',?),updated_at=? WHERE id=? AND kind='file_job'").run(state,step.attempts,step.availableAt,step.error??null,nowIso,fileJobId(id));
    if(previous!==undefined&&previous!==state)recordUpsertChange(db,id);
    if(['failed','cancelled','superseded'].includes(state)&&['unsupported_format','processing_limit','cancelled','input_changed'].includes(step.error??''))this.files.releaseSnapshotInput(id);
    if(state==='succeeded'){const withdrawn=db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_semantic_withdrawal'").get(`fsw:${id}`);db.prepare("UPDATE pipeline_work_queue SET content_text=?,metadata_json=json_set(metadata_json,'$.stage','indexed'),updated_at=? WHERE id=? AND kind='file_job'").run(withdrawn?'cancelled':'waiting',nowIso,fileJobId(id));if(previous!=='succeeded')this.invalidate(id);if(!withdrawn)this.enqueue(id,'summary',step.id);}
  }
  private optionalSummary(id:string){
    try{
      const row=this.files.store.db.prepare("SELECT json_extract(metadata_json,'$.policy_json') AS policy_json FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id)),file=this.files.version(id),manifest=JSON.parse(file.manifest);
      const applied:AppliedFilePolicy=this.scopedPolicy(id,file.source_id,manifest.item.mimeType??'application/octet-stream',row?.policy_json?JSON.parse(String(row.policy_json)):undefined);
      if(applied.profile.processorId==='archive')return true;
      const settings=effectiveFileSettings(applied,this.policy(),this.saved.settings,this.runtime.registry);
      if(this.runtime.registry.get(applied.profile.processorId).allowSummary===false||!settings.summarize)return true;
      const transcriptRow=this.files.store.db.prepare("SELECT metadata_json AS json FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND current=1 AND revision IN ('transcript','dialogue') ORDER BY rowid DESC LIMIT 1").get(id) as {json:string}|undefined;
      if(transcriptRow){
        const parsed=JSON.parse(transcriptRow.json) as {audioQuality?:FunasrAudioQuality;segments?:number;transcript?:{segments?:unknown[]}};
        const count=parsed.transcript?.segments?.length??parsed.segments;
        if(count===0&&(parsed.audioQuality?.classification==='digital_silence'||parsed.audioQuality?.classification==='no_valid_speech'))return true;
      }
      return false;
    }catch{return false;}
  }
  /** Correct current membership only; never reset attempts or execute old work. */
  private reconcileSummaryMembership(){
    const db=this.files.store.db;
    const artifacts=db.prepare("SELECT COUNT(*) c,COALESCE(MAX(rowid),0) m FROM item_outputs WHERE kind='file_artifact' AND current=1 AND revision IN ('transcript','dialogue')").get() as {c:number;m:number};
    const jobs=db.prepare("SELECT COUNT(*) c,COALESCE(MAX(rowid),0) m FROM jobs WHERE active=1 AND kind IN ('files.summary','files.pipeline')").get() as {c:number;m:number};
    const fileJobs=db.prepare("SELECT COUNT(*) c,COALESCE(SUM(length(coalesce(json_extract(metadata_json,'$.policy_json'),''))),0) p,COALESCE(SUM(revision='succeeded'),0) s FROM pipeline_work_queue WHERE kind='file_job'").get() as {c:number;p:number;s:number};
    const key=JSON.stringify([this.reconciledEpoch,this.membershipVersion,artifacts.c,artifacts.m,jobs.c,jobs.m,fileJobs.c,fileJobs.p,fileJobs.s]);
    if(this.reconciledMembershipKey===key)return;
    this.engine.reconcileActiveMembership(['files.summary','files.pipeline'],step=>{
      const id=String(step.input.captureId);
      if(!db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_version'").get(fileVersionId(id)))return;
      return step.kind==='files.summary'?this.optionalSummary(id):this.configuration(id,'pipeline').receipt.processorId==='archive';
    });
    this.reconciledMembershipKey=key;
  }
  private enqueue(id:string,phase:'pipeline'|'summary',parentId?:string){
    const job=this.files.store.db.prepare(`SELECT ${FJ_COLS} FROM pipeline_work_queue WHERE id=? AND kind='file_job'`).get(fileJobId(id));if(!job)return;
    const configuration=this.configuration(id,phase),revision=configuration.fingerprint;
    if(!this.files.store.db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_config_snapshot'").get(`fcs:${id}:${revision}`)){const receipt=JSON.stringify(configuration.receipt),nowIso=new Date().toISOString();this.files.store.db.prepare("INSERT OR IGNORE INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_config_snapshot',?,'',?,1,?,?)").run(`fcs:${id}:${revision}`,id,revision,receipt,nowIso,nowIso);}
    if(phase==='summary'&&!parentId)parentId=this.engine.list({operationId:'file:'+id,kind:'files.pipeline',limit:100}).items.find(step=>step.state==='succeeded')?.id;
    const inputFingerprint=phase==='summary'?fileSummaryInputFingerprint(this.files,id):undefined,ownerIntentId=this.modelIntent(id,phase);
    const existing=this.engine.list({operationId:'file:'+id,kind:'files.'+phase,limit:100}).items.find(step=>this.validStep(step,phase));
    const stepId=this.engine.enqueue('file:'+id,'files.'+phase,existing?.input??{captureId:id,revision,...(ownerIntentId?{ownerIntentId}:{}),...(inputFingerprint?{inputFingerprint}:{})},{id:existing?.id,generation:{slot:phase==='summary'?'file-summary':'file-pipeline',version:this.modelGeneration(id,phase,revision,inputFingerprint)},optional:phase==='summary'?this.optionalSummary(id):this.configuration(id,'pipeline').receipt.processorId==='archive',dependencies:parentId?[parentId]:[],initial:{state:(phase==='pipeline'?job.state:job.summary_state)==='failed'?'waiting':(phase==='pipeline'?job.state:job.summary_state) as import('./execution-engine.js').ExecutionState,attempts:phase==='pipeline'?Number(job.attempts):0,availableAt:Number(job.available_at)}});
    if((phase==='pipeline'?job.state:job.summary_state)==='waiting'&&['succeeded','failed','cancelled','blocked','superseded'].includes(this.engine.get(stepId)!.state))this.engine.retry(stepId);
    return stepId;
  }
  private summaryDriftWatermark?:string;
  private readSummaryDriftWatermark():string{
    const db=this.files.store.db;
    const summaryRow=db.prepare("SELECT COUNT(*) n,COALESCE(SUM(rowid),0) s FROM item_outputs WHERE kind='file_artifact' AND revision='summary' AND current=1").get() as {n:number;s:number};
    const transcriptRow=db.prepare("SELECT COUNT(*) n,COALESCE(SUM(rowid),0) s FROM item_outputs WHERE kind='file_artifact' AND revision IN ('transcript','dialogue','refined-dialogue','corrected-dialogue','text','image-text') AND current=1").get() as {n:number;s:number};
    const chunkRow=db.prepare("SELECT COUNT(*) n,COALESCE(MAX(rowid),0) m FROM item_chunks WHERE json_extract(metadata_json,'$.artifact_id') IS NOT NULL").get() as {n:number;m:number};
    const overrideRow=db.prepare("SELECT COUNT(*) n,COALESCE(MAX(updated_at),'') u FROM file_control_state WHERE kind IN ('file_semantic_withdrawal','file_diarization_override')").get() as {n:number;u:string};
    return `${summaryRow.n}:${summaryRow.s}|${transcriptRow.n}:${transcriptRow.s}|${chunkRow.n}:${chunkRow.m}|${overrideRow.n}:${overrideRow.u}`;
  }
  /** Intake discovery only; all claims, retry waits and provider execution live in the engine. */
  prepare(){
    if(this.closing||this.stopping||this.engine.closed)return [];
    this.recoverKnownMediaFacts();
    this.startMediaReconciliation();
    this.imageControl?.prepare();
    for(const row of this.files.store.db.prepare("SELECT item_id AS capture_id FROM pipeline_work_queue WHERE kind='file_job' AND current=1 AND revision NOT IN ('succeeded','cancelled','skipped') AND (json_extract(metadata_json,'$.error') IS NULL OR json_extract(metadata_json,'$.error')!='file_processor_version_unavailable') AND json_extract(metadata_json,'$.policy_json') IS NOT NULL").all()){
      if(this.retiredAudioVersion(String(row.capture_id))){const fid=fileJobId(String(row.capture_id)),ts=new Date().toISOString();const changed=this.files.store.db.prepare("UPDATE pipeline_work_queue SET revision='waiting',metadata_json=json_set(metadata_json,'$.error',null,'$.available_at',0),updated_at=? WHERE id=? AND kind='file_job' AND revision IS NOT 'waiting'").run(ts,fid).changes;if(changed)recordUpsertChange(this.files.store.db,String(row.capture_id));else this.files.store.db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.error',null,'$.available_at',0),updated_at=? WHERE id=? AND kind='file_job'").run(ts,fid);}
    }
    const driftWatermark=this.readSummaryDriftWatermark();
    if(driftWatermark!==this.summaryDriftWatermark){
      for(const row of this.files.store.db.prepare("SELECT item_id AS capture_id,metadata_json AS json FROM item_outputs WHERE kind='file_artifact' AND revision='summary' AND current=1").all()){
        const id=String(row.capture_id),parsed=JSON.parse(String(row.json)) as {inputFingerprint?:unknown;transcriptFingerprint?:unknown};
        const transcriptChanged=typeof parsed.inputFingerprint!=='string'||(typeof parsed.transcriptFingerprint==='string'
          ?parsed.transcriptFingerprint!==fileSummaryTranscriptFingerprint(this.files,id)
          :!fileSummaryInputFingerprintCurrent(this.files,id,parsed.inputFingerprint));
        if(transcriptChanged){
          if(this.files.store.db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_semantic_withdrawal'").get(`fsw:${id}`)){if(this.files.store.db.prepare("UPDATE item_outputs SET current=0 WHERE item_id=? AND kind='file_artifact' AND revision='summary' AND current=1").run(id).changes)recordUpsertChange(this.files.store.db,id);}
          else invalidateFileSummary(this.files.store,id);
        }
      }
      this.summaryDriftWatermark=this.readSummaryDriftWatermark();
    }
    if(this.options.mediaAssets)for(const row of this.files.store.db.prepare("SELECT item_id AS capture_id FROM pipeline_work_queue WHERE kind='file_job' AND current=1 AND revision='blocked' AND json_extract(metadata_json,'$.error')='model_missing'").all()){
      const id=String(row.capture_id);if(this.imageControl?.owns(id)||this.configuration(id,'pipeline').receipt.profileUnavailable)continue;
      const file=this.files.detail(id,false),applied=this.scopedPolicy(id,file.sourceId,file.item.mimeType??'application/octet-stream');
      const resolved=fileConfiguration(this.saved,file.sourceId,file.item.mimeType??'application/octet-stream',this.runtime.registry,applied);
      if(resolved.managedModels.length&&resolved.managedModels.every(role=>this.options.mediaAssets!.ready(role))&&this.files.store.db.prepare("UPDATE pipeline_work_queue SET revision='waiting',metadata_json=json_set(metadata_json,'$.error',null,'$.available_at',0),updated_at=? WHERE id=? AND kind='file_job'").run(new Date().toISOString(),fileJobId(id)).changes)recordUpsertChange(this.files.store.db,id);
    }
    this.reconcileConfigurations();this.reconcileSummaryMembership();
    for(const row of this.files.store.db.prepare("SELECT DISTINCT p.id FROM jobs p JOIN jobs child ON child.operation_id=p.operation_id AND child.active=1 WHERE p.active=1 AND p.kind='files.pipeline' AND p.state='waiting' AND child.kind LIKE 'file-step.%' AND child.state='failed' AND child.error='recovery_window_exhausted'").all()){
      const parent=this.engine.get(String(row.id));if(parent&&this.validStep(parent,'pipeline'))this.engine.fail(parent.id,'recovery_window_exhausted');
    }
    // A confirmed response can release a newer configuration that waited behind it.
    // Unknown calls retain their row, and user-cancelled jobs never match this transition.
    for(const row of this.files.store.db.prepare("SELECT item_id AS capture_id,revision AS state FROM pipeline_work_queue WHERE kind='file_job' AND json_extract(metadata_json,'$.error') IN ('processor_still_running','processor_response_unknown') AND (revision='blocked' OR content_text='blocked')").all())if(!this.processorWaits(String(row.capture_id)).length){this.files.store.db.prepare("UPDATE pipeline_work_queue SET revision=CASE WHEN revision='blocked' THEN 'waiting' ELSE revision END,content_text=CASE WHEN content_text='blocked' THEN 'waiting' ELSE content_text END,metadata_json=json_set(metadata_json,'$.error',null,'$.available_at',0),updated_at=? WHERE id=? AND kind='file_job'").run(new Date().toISOString(),fileJobId(String(row.capture_id)));if(row.state==='blocked')recordUpsertChange(this.files.store.db,String(row.capture_id));}
    const ordered=orderFileJobsDualLane(selectDualLaneFileJobs(this.files.store.db,Date.now()).filter(job=>{
      if(this.imageControl?.owns(job.captureId))return false;
      if(isCaptureShadowed(this.files.store,job.captureId)){
        this.files.store.db.prepare("UPDATE pipeline_work_queue SET revision='superseded',content_text='superseded',metadata_json=json_set(metadata_json,'$.error','shadowed_duplicate'),updated_at=? WHERE id=? AND kind='file_job'").run(new Date().toISOString(),fileJobId(job.captureId));
        if(job.state!=='superseded')recordUpsertChange(this.files.store.db,job.captureId);
        return false;
      }
      return true;
    }));
    return ordered.map(job=>this.enqueue(job.captureId,job.state==='succeeded'?'summary':'pipeline')).filter((id):id is string=>Boolean(id));
  }
  async tick(){await this.runtime.ready;if(this.stopping||this.closing)return;const revision=this.saved.revision,first=this.prepare();await this.imageControl?.tick();if(this.stopping||this.closing||revision!==this.saved.revision)return;await this.engine.drain([...new Set([...first,...this.prepare()])]);if(this.stopping||this.closing||revision!==this.saved.revision)return;const summaries=first.flatMap(id=>{const step=this.engine.get(id);return step?this.engine.list({operationId:step.operationId,kind:'files.summary',limit:100}).items.map(s=>s.id):[];});await this.engine.drain([...this.prepare(),...summaries]);}
  private exists(id:string,revision:string,phase:'pipeline'|'summary'='pipeline'){
    if(this.stopping||!this.files.store.db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_version'").get(fileVersionId(id))||!fileAttachmentAvailable(this.files.store,id))return false;
    const version=this.files.version(id),file=JSON.parse(version.manifest);if(file.item.layer==='snapshot'&&((!this.files.sources.getSource(file.sourceId).enabled||this.files.sources.getSource(file.sourceId).retention==='reference')||this.files.sources.getItem(file.sourceId,file.item.externalId)?.revision!==file.item.revision))return false;
    const expected=revision;
    return expected===this.configuration(id,phase).fingerprint;
  }
  private validInput(input:Record<string,unknown>,phase:'pipeline'|'summary'){
    const id=String(input.captureId);
    return input.ownerIntentId===this.modelIntent(id,phase)&&this.exists(id,String(input.revision),phase)&&(phase!=='summary'||!this.files.store.db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_semantic_withdrawal'").get(`fsw:${id}`)&&input.inputFingerprint===fileSummaryInputFingerprint(this.files,id));
  }
  private validStep(step:ExecutionStep,phase:'pipeline'|'summary'){return this.validInput(step.input,phase);}
  artifact(id:string){
    const row=this.files.store.db.prepare("SELECT metadata_json AS json FROM item_outputs WHERE id=? AND kind='file_artifact'").get(id) as {json:string}|undefined;
    if(!row)throw new StoreError('Processing input artifact is missing',409);
    const parsed=JSON.parse(row.json);
    const payload=parsed?.output?.payload;
    if(payload&&typeof payload==='object'&&payload.operation==='diarize'&&!('checkpoint' in payload)&&typeof payload.checkpointSha256==='string'&&Array.isArray(parsed.inputArtifacts)&&typeof parsed.inputArtifacts[0]==='string'){
      const sourceRow=this.files.store.db.prepare("SELECT metadata_json AS json FROM item_outputs WHERE id=? AND kind='file_artifact'").get(parsed.inputArtifacts[0]) as {json:string}|undefined;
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
  private transcript(id:string):Transcript{return transcriptSchema.parse(this.artifact(id).transcript);}
  private saveArtifact(id:string,kind:string,payload:unknown,revision:string,transcript?:Transcript){
    const db=this.files.store.db,artifactId=randomUUID(),json=JSON.stringify(payload),nowIso=new Date().toISOString();
    const retired=(db.prepare("SELECT id FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND revision=? AND current=1").all(id,kind) as {id:string}[]).map(r=>r.id);
    db.prepare("UPDATE item_outputs SET current=0,updated_at=? WHERE item_id=? AND kind='file_artifact' AND revision=?").run(nowIso,id,kind);
    if(retired.length)recordActionChunkChangesForArtifacts(db,retired);
    db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_artifact',?,?,?,1,?,?)").run(artifactId,id,kind,revision,json,nowIso,nowIso);
    recordUpsertChange(db,id);
    if(transcript){
      writeFileTranscriptChunks(this.files.store,id,artifactId,transcript,{kind});
      // This is a projection over the current head. It never claims semantic
      // coverage and does not change a superseded file's directory entry.
      if(['text','image-text','transcript','dialogue','refined-dialogue','corrected-dialogue'].includes(kind)){
        const coverage=!transcript.segments.length?'catalog':transcript.extraction?transcript.extraction.status==='ready'?'full':'lightweight':transcript.coverage&&transcript.coverage!=='full'?'lightweight':'full';
        const now=new Date().toISOString();
        db.prepare(`INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
          VALUES(?,'','file_coverage','1',?,'{}',1,?,?) ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,updated_at=excluded.updated_at`)
          .run(`file_coverage:${id}`,coverage,now,now);
      }
    }
    const outputKind=mapFileArtifactKindToOutputKind(kind);
    if(outputKind&&db.prepare('SELECT 1 FROM items WHERE id=?').get(id)){
      const text=extractTranscriptText(transcript,payload);
      if(text){
        try{new IngestPipeline(db,{skipOverlay:true}).recordOutput({itemId:id,kind:outputKind,revision,contentText:text,metadata:{sourceArtifactKind:kind,artifactId}});}catch{/* keep legacy artifact commit intact */}
      }
    }
    return artifactId;
  }
  private async step(id:string,name:string,processor:string,version:string,key:unknown,revision:string,execute:(signal:AbortSignal,request?:MediaRequestIdentity)=>Promise<unknown>,save:(value:any)=>string,reuseByContent=false,issuedCall=true,callPolicy:ExecutionPolicy=EXECUTION_POLICIES.localProcessing){
    this.assertOpen();
    const installationEpoch=this.runtime.registry.epochs.get(processor),stageKey=processor+'@'+version,stageEpoch=this.runtime.recipes.epochs.get(stageKey);
    const db=this.files.store.db,fingerprint=sha256(JSON.stringify(key)),rawOld=db.prepare("SELECT content_text AS state,metadata_json FROM pipeline_work_queue WHERE id=? AND kind='file_step'").get(`fstp:${id}:${name}`) as {state:string;metadata_json:string}|undefined;
    const oldMeta=rawOld?JSON.parse(rawOld.metadata_json) as {fingerprint:string;artifact_id:string|null;attempts:number}:undefined;
    const old:Step|undefined=rawOld?{fingerprint:oldMeta!.fingerprint,state:rawOld.state,artifact_id:oldMeta!.artifact_id,attempts:oldMeta!.attempts}:undefined;
    const descriptor=this.runtime.registry.list().find(p=>p.id===processor);
    const validCachedArtifact=(artifactId:string|null|undefined):string|undefined=>{
      if(!artifactId||!db.prepare("SELECT 1 FROM item_outputs WHERE id=? AND kind='file_artifact'").get(artifactId))return undefined;
      if(name==='extract'){
        // Legacy FunASR checkpoints (e.g. containing retired sdkWheelSha256 or
        // superseded model manifest digests) stay readable, but cannot be
        // re-diarized by the current worker; miss cache so explicit retry refreshes extract.
        const payload=this.artifact(artifactId).output;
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
    const cached=Boolean(old?.state==='succeeded'&&old.fingerprint===fingerprint&&validCachedArtifact(old.artifact_id));
    if(cached)this.log('file.cached',id,{operation:name as Operation},'debug');
    const active=this.execution.getStore();if(!active)throw new StoreError('File step needs an execution grant',409);
    const settings=this.executionSettings(id,'pipeline').effective;
    const extractionInput=name==='extract'?fileExtractionInput(this.files,id):undefined;
    const extractionCurrent=()=>name!=='extract'||Boolean(extractionInput)&&isDeepStrictEqual(extractionInput,fileExtractionInput(this.files,id));
    let reused=false;
    const endpoint=descriptor&&(descriptor.serviceKind==='asr'||descriptor.stage==='diarize')&&isLoopback(settings.endpoint)?settings.endpoint:undefined;
    const stepId=sha256(JSON.stringify(['file-step',id,name,fingerprint,...(this.modelIntent(id,'pipeline')?[this.modelIntent(id,'pipeline')]:[])])),started=performance.now(),requestId=this.options.diagnostics?.requestId()??randomUUID(),timeoutMs=callPolicy===EXECUTION_POLICIES.modelCall?null:this.saved.settings.timeoutMs;
    const nowIso=new Date().toISOString(),retainedArtifactId=old&&old.fingerprint===fingerprint&&cached?old.artifact_id:null;
    db.prepare(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_step',?,'waiting',?,1,?,?)
      ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`)
      .run(`fstp:${id}:${name}`,id,name,JSON.stringify({processor,version,fingerprint,state:old?.state??'waiting',attempts:old?.attempts??0,artifact_id:retainedArtifactId,error:null,updated_at:nowIso}),nowIso,nowIso);
    return this.engine.runStep({id:stepId,operationId:'file:'+id,kind:'file-step',pool:'file-work',input:{captureId:id,name,fingerprint,...(this.modelIntent(id,'pipeline')?{ownerIntentId:this.modelIntent(id,'pipeline')}:{})},generation:{slot:'file-pipeline',version:this.modelGeneration(id,'pipeline',revision)},signal:active.signal,policy:issuedCall?callPolicy:EXECUTION_POLICIES.deterministic,...(endpoint?{resourceKeys:[this.processorAdmission.resourceKey(endpoint)],admit:()=>{const preparing=this.preparationWait(descriptor!,endpoint);if(preparing)return preparing;try{this.processorAdmission.check(endpoint);}catch(error){if(error instanceof ProviderFailure)return new ExecutionFailure('waiting',error.details.code,error.details.retryAfterMs);throw error;}}}:{}),classify:error=>error instanceof StoreError&&error.statusCode===409?new ExecutionFailure('blocked','processor_not_configured'):error instanceof StoreError&&error.statusCode===413?new ExecutionFailure('permanent','processing_limit'):error instanceof StoreError&&error.statusCode===422?new ExecutionFailure('permanent','unsupported_format'):new ExecutionFailure('permanent','step_failed'),timeoutMs,cached:Boolean(cached),initialAttempts:old?.fingerprint===fingerprint?old.attempts:0,validate:()=>this.exists(id,revision)&&extractionCurrent(),
      // A queued stage can be dispatched by another job's completion. Retain
      // this file program's scope, including its own cancellation signal.
      execute:async signal=>this.execution.run(active,async()=>{
        // Lookup stays inside the existing authorized execution. The engine
        // validates again before publishing the new origin's own artifact.
        const cachedOutput=reuseByContent&&name==='extract'?readFileExtractionCache(this.files,id,fingerprint,processor,version,defaultFileOutput(descriptor!),this.runtime.outputs,Boolean(descriptor?.output)):undefined;
        reused=Boolean(cachedOutput);this.log(reused?'file.cached':'file.step.started',id,{operation:name as Operation,requestId},'debug');if(cachedOutput)return cachedOutput.value;
        const current=this.engine.get(stepId)!,fence=String(db.prepare('SELECT fence FROM jobs WHERE id=?').get(stepId)?.fence??'');
        const stage:MediaStage=descriptor?.stage==='diarize'?'diarize':descriptor?.serviceKind==='image'?'ocr':'transcribe';
        const managed=descriptor?.managedModel==='dialogue'||['audio.http','audio.local-dialogue','audio.diarize','image.http'].includes(processor);
        const url=managed?new URL(stage==='ocr'?settings.imageEndpoint||this.media.ocrEndpoint:settings.endpoint||this.media.asrEndpoint):undefined;if(stage==='diarize'&&url)url.pathname=url.pathname.replace(/\/transcribe\/?$/,'/diarize');
        const media=url?{step:current,generation:revision,endpoint:url.toString(),apiKey:settings.apiKey??'',stage,assert:()=>{signal.throwIfAborted();if(!this.exists(id,revision)||!this.engine.isCurrentGrant(stepId,fence))throw new ExecutionFailure('stale','input_changed');}}:undefined;
        const run=()=>issuedCall?this.waitForProcessor(id,execute,descriptor?.awaitResponseOnCancel!==true,timeoutMs,media):this.trackPhysical(execute(signal));return endpoint?this.processorAdmission.run(endpoint,run):run();
      }),
      commit:value=>{
        if(!extractionCurrent())throw new ExecutionFailure('stale','input_changed');
        if(stageEpoch&&!this.runtime.recipes.epochs.matches(stageKey,stageEpoch))throw new ExecutionFailure('blocked','processor_instance_unavailable');
        if(installationEpoch&&!this.runtime.registry.epochs.matches(processor,installationEpoch))throw new ExecutionFailure('blocked','processor_instance_unavailable');
        const artifactId=save(value);
        if(reused){db.prepare("UPDATE item_outputs SET metadata_json=json_set(metadata_json,'$.reuse',json(?)),updated_at=? WHERE id=? AND kind='file_artifact'").run(JSON.stringify({kind:'same-original-extraction',processor,version,fingerprint}),new Date().toISOString(),artifactId);recordUpsertChange(db,id);}
        db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.artifact_id',?) WHERE id=? AND kind='file_step'").run(artifactId,`fstp:${id}:${name}`);this.completeMediaStep(stepId);this.invalidate(id);
        this.log('file.step.completed',id,{operation:name as Operation,requestId,durationMs:performance.now()-started});
      },
      read:()=>{if(!extractionCurrent())return;const row=db.prepare("SELECT json_extract(metadata_json,'$.artifact_id') AS artifact_id FROM pipeline_work_queue WHERE id=? AND kind='file_step' AND json_extract(metadata_json,'$.fingerprint')=?").get(`fstp:${id}:${name}`,fingerprint);return validCachedArtifact(row?.artifact_id?String(row.artifact_id):undefined);},
      project:step=>{if(!this.exists(id,revision))return;const ts=new Date().toISOString();db.prepare("UPDATE pipeline_work_queue SET content_text=?,metadata_json=json_set(metadata_json,'$.state',?,'$.attempts',?,'$.error',?,'$.updated_at',?),updated_at=? WHERE id=? AND kind='file_step' AND json_extract(metadata_json,'$.fingerprint')=?").run(step.state,step.state,step.attempts,step.error??null,ts,ts,`fstp:${id}:${name}`,fingerprint);if(step.state==='running')db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.stage',?),updated_at=? WHERE id=? AND kind='file_job'").run(name,ts,fileJobId(id));if(step.state==='failed')this.log('file.step.failed',id,{operation:name as Operation,requestId,category:step.error??'step_failed',durationMs:performance.now()-started},'error');},
    });
  }
  private executionSettings(id:string,phase:'pipeline'|'summary'){
    if(phase==='pipeline'&&this.retiredAudioVersion(id))throw new ExecutionFailure('blocked','file_processor_version_unavailable');
    const db=this.files.store.db,base=structuredClone(this.saved.settings),configuration=this.configuration(id,phase),revision=configuration.fingerprint;
    if(configuration.receipt.profileUnavailable)throw new ExecutionFailure('blocked','processor_not_configured');
    const stored=db.prepare(`SELECT ${FJ_COLS} FROM pipeline_work_queue WHERE id=? AND kind='file_job'`).get(fileJobId(id)) as Job|undefined;if(!stored)throw new StoreError('File job unavailable',404);
    const job={...stored,state:phase==='summary'?'succeeded':'waiting',attempts:Math.max(0,(this.execution.getStore()?.step.attempts??stored.attempts)-1)},file=this.files.detail(id),mime=file.item.mimeType??'application/octet-stream';
      if(!base.enabled)throw new ExecutionFailure('blocked','not_configured');
      let applied:AppliedFilePolicy,settings=base,parameters:Record<string,string|number|boolean|null>={};
      let processorId:string|undefined,effective=base;
      try{
        applied=this.scopedPolicy(id,file.sourceId,mime,job.state==='succeeded'&&job.policy_json?JSON.parse(job.policy_json):undefined,revision);
        processorId=applied!.profile.processorId;parameters=processorId==='archive'?applied!.profile.parameters:effectiveProcessorParameters(this.runtime.registry.get(processorId),applied!.profile.parameters);
        if(processorId!=='archive')settings=effectiveFileSettings(applied!,this.policy(),base,this.runtime.registry);
        if(!processorId||processorId==='archive'){this.log('file.blocked',id,{category:processorId==='archive'?'archive_only':'unsupported_format'},processorId==='archive'?'info':'warn');db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.policy_json',?),updated_at=? WHERE id=? AND kind='file_job'").run(applied?JSON.stringify(applied):null,new Date().toISOString(),fileJobId(id));this.membershipVersion++;throw new ExecutionFailure('blocked',processorId==='archive'?'archive_only':'unsupported_format');}
        const processor=this.runtime.registry.get(processorId);
        effective={...settings,audioProcessor:processorId,...(processor.localOnly&&processor.serviceKind==='asr'&&!applied?{endpoint:settings.localEndpoint,apiKey:settings.localWorkerApiKey??(this.options.mediaAssets&&settings.localEndpoint===this.media.asrEndpoint?this.media.workerToken:undefined)}:{})};
        if(processor.localOnly&&processor.serviceKind&&!processor.optionalService&&!isLoopback(effective.endpoint))throw new StoreError('Local processing requires a loopback service',409);
      }catch(error){if(error instanceof ExecutionFailure)throw error;this.log('file.blocked',id,{category:'not_configured'},'warn');throw new ExecutionFailure('blocked','processor_not_configured');}
    return {db,base,revision,job,file,mime,applied,settings,parameters,processorId:processorId!,effective};
  }
  private preparationWait(processor:Pick<FileProcessor,'managedModel'>,endpoint:string){
    if(processor.managedModel&&this.options.mediaPreparation?.preparing(processor.managedModel,endpoint))return new ExecutionFailure('waiting','worker_not_ready',PROCESSOR_BUSY_RECHECK_MS);
  }
  private admit(id:string,phase:'pipeline'|'summary'){
    if(this.processorWaits(id).length)return new ExecutionFailure('blocked',this.cancellation(id).wait==='running'?'processor_still_running':'processor_response_unknown');
    // A prior model-bound execution already established the reason for this
    // wait. This original cannot be processed automatically right now (switch
    // off, excluded source or ineligible receipt); avoid claiming and
    // reprojecting it on every timer while preserving explicit owner retry.
    if(phase==='pipeline'&&this.files.store.db.prepare("SELECT json_extract(metadata_json,'$.error') AS error FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id))?.error==='background_model_authorization_required'&&
      !this.modelIntent(id,phase)&&this.options.modelAuthority?.deniedOriginal?.(id))
      return new ExecutionFailure('waiting','background_model_authorization_required',BACKGROUND_MODEL_AUTHORIZATION_RECHECK_MS);
    try{
      const {db,mime,settings,processorId,effective}=this.executionSettings(id,phase);
      if(phase==='summary'){
        if(this.runtime.registry.get(processorId).allowSummary===false||!settings.summarize||(!this.summarize&&!this.options.analyze)){
          const category='summary_disabled';this.log('file.blocked',id,{operation:'summary',category});return new ExecutionFailure('blocked',category);
        }
      }else{
        if(this.files.detail(id,false).item.layer==='snapshot'&&!this.files.store.db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_snapshot_input'").get(`fsi:${id}`)&&(db.prepare("SELECT json_extract(metadata_json,'$.error') AS error FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id))?.error==='snapshot_input_expired'||!this.files.store.db.prepare("SELECT 1 FROM pipeline_work_queue s JOIN item_outputs a ON a.id=json_extract(s.metadata_json,'$.artifact_id') AND a.kind='file_artifact' WHERE s.id=? AND s.kind='file_step' AND s.content_text='succeeded' AND a.content_text=? AND json_extract(a.metadata_json,'$.snapshot')=1").get(`fstp:${id}:extract`,this.configuration(id,'pipeline').fingerprint)))return new ExecutionFailure('blocked','snapshot_input_expired');
        const processor=this.runtime.registry.get(processorId);
        try{this.runtime.recipes.resolve(defaultFileRecipe(processor),{semanticTurns:settings.semanticTurns,deduplicate:this.executionSettings(id,'pipeline').parameters.deduplicate!==false});this.runtime.outputs.get(defaultFileOutput(processor));}catch{return new ExecutionFailure('blocked','file_capability_unavailable');}
        if(processor.stage!=='extract'||!processor.mediaTypes.some(t=>t.endsWith('/')?mime.startsWith(t):t===mime||t.endsWith('/*')&&mime.startsWith(t.slice(0,-1))))return new ExecutionFailure('blocked','unsupported_format');
        const stages=[processor,...(processor.dialogue?[this.runtime.registry.get(settings.diarizationProcessor)]:[])];
        for(const stage of stages){const preparing=this.preparationWait(stage,effective.endpoint);if(preparing)return preparing;}
        if(stages.some(stage=>stage.managedModel&&effective.endpoint===this.media.asrEndpoint&&this.options.mediaAssets&&!this.options.mediaAssets.ready(stage.managedModel)))return new ExecutionFailure('blocked','model_missing');
      }
    }catch(error){return error instanceof ExecutionFailure?error:new ExecutionFailure('blocked','processor_not_configured');}
  }
  private async runFile(step:ExecutionStep,executionSignal:AbortSignal){
    const id=String(step.input.captureId),{db,revision,job,file,mime,applied,settings,parameters,processorId,effective}=this.executionSettings(id,'pipeline');
    const budget=settings.maxAudioMinutes*60000,signal=AbortSignal.any([executionSignal,this.abort.signal]),processor=this.runtime.registry.get(processorId);
    db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.config_revision',?),updated_at=? WHERE id=? AND kind='file_job'").run(revision,new Date().toISOString(),fileJobId(id));
    if(applied){db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.policy_json',?),updated_at=? WHERE id=? AND kind='file_job'").run(JSON.stringify(applied),new Date().toISOString(),fileJobId(id));this.membershipVersion++;}
    const outputType=this.runtime.outputs.get(defaultFileOutput(processor));
    const decodeOutput=(value:unknown)=>{const payload=outputType.parse(value);return {payload,transcript:transcriptSchema.parse(outputType.project(payload)),kind:outputType.kind};};
    const hotwords=mime.startsWith('audio/')?this.options.hotwordsForFile?.({id,title:file.item.title,mimeType:mime,sourceId:file.sourceId}):undefined;
    const callMetadata=mime.startsWith('audio/')?parseCallRecordingFilename(file.item.title):undefined;
    const input:ProcessorInput={parameters,file:{id,title:file.item.title,mimeType:mime,sizeBytes:file.sizeBytes,sha256:file.sha256},settingsFingerprint:processorSettingsFingerprint(processor,effective,parameters),settings:effective,signal,maxAudioMs:Math.max(1,budget),...(hotwords?.length?{hotwords}:{}),readOriginal:()=>this.guardedOriginal(id,signal,()=>this.assertOpen())};
    const started=performance.now();this.log('file.started',id,{operation:'file_process',attempt:job.attempts+1,bytes:file.sizeBytes});
    try{
      const outputArtifact=await this.runtime.recipes.run(defaultFileRecipe(processor),{semanticTurns:settings.semanticTurns,deduplicate:parameters.deduplicate!==false},(stage,dependencies)=>{
        this.assertOpen();signal.throwIfAborted();
        const read=(name:string)=>{const artifactId=dependencies[name];if(!artifactId)throw new StoreError('File stage input is missing',409);return artifactId;};
        const allowedArtifact=(artifactId:string)=>{
          const direct=Object.values(dependencies);
          if(direct.includes(artifactId))return true;
          for(const depId of direct){
            const inputs=(this.artifact(depId) as {inputArtifacts?:unknown}).inputArtifacts;
            if(Array.isArray(inputs)&&inputs.includes(artifactId))return true;
          }
          return false;
        };
        const context:FileRecipeContext={input,dependencies,readArtifact:artifactId=>{this.assertOpen();signal.throwIfAborted();if(!allowedArtifact(artifactId))throw new StoreError('Artifact is outside stage inputs',409);return this.artifact(artifactId);},
          transform:(type,execute,options)=>this.step(id,stage.name,stage.stage.id,stage.stage.version,[file.sha256,dependencies,type,revision],revision,execute,value=>{
            const decoded=this.runtime.outputs.decode(type,value),coverage=transcriptCoverage(decoded.transcript);return this.saveArtifact(id,decoded.kind,{transcript:decoded.transcript,output:{type,payload:decoded.payload},...(decoded.kind==='dialogue'?{uncorrected:true,semanticGrouping:false}:{}),complete:coverage==='full',coverage,inputArtifacts:Object.values(dependencies),snapshot:file.item.layer==='snapshot'},revision,decoded.transcript);
          },false,!options?.deterministic),
          builtin:async operation=>{
            this.assertOpen();signal.throwIfAborted();
            if(operation==='extract')return this.step(id,stage.name,processor.id,processor.version,[fileExtractionInput(this.files,id),processor.id,processor.version,stage.stage,defaultFileOutput(processor),processorSettingsFingerprint(processor,effective,parameters),this.modelVersion(processor,effective),...(mime.startsWith('audio/')?[budget]:[])],revision,
              async (processorSignal,request)=>{
                const connection=this.mediaConnection(processor,applied,effective),invoke=(authorizedSignal:AbortSignal,assertCurrent:()=>void)=>processor.process({...input,signal:authorizedSignal,request,authorizeModel:assertCurrent,readOriginal:()=>this.guardedOriginal(id,authorizedSignal,assertCurrent)});
                const raw=await(connection?this.runModelStage({operationId:step.operationId,captureId:id,stage:processor.id==='image.http'?'ocr':'asr',connection,ownerIntentId:this.modelIntent(id,'pipeline')},processorSignal,invoke):processor.process({...input,signal:processorSignal,request})),decoded=decodeOutput(raw);
                if(mime.startsWith('audio/')&&decoded.transcript.durationMs>budget)throw new StoreError('Audio budget exceeded',413);
                return processor.output?raw:decoded.transcript;
              },value=>{
                const decoded=decodeOutput(value),transcript=decoded.transcript,coverage=transcriptCoverage(transcript);
                if(mime.startsWith('audio/')&&transcript.durationMs>budget)throw new StoreError('Audio budget exceeded',413);
                const retiredAll=(db.prepare("SELECT id FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND current=1").all(id) as {id:string}[]).map(r=>r.id);
                db.prepare("UPDATE item_outputs SET current=0 WHERE item_id=? AND kind='file_artifact'").run(id);
                if(retiredAll.length){recordActionChunkChangesForArtifacts(db,retiredAll);recordUpsertChange(db,id);}
                db.prepare("UPDATE item_outputs SET content_text='stale' WHERE kind='file_review' AND item_id=?").run(id);
                let audioQuality:FunasrAudioQuality|undefined;
                if(processor.output?.id===funasrTranscriptOutput.id){
                  try{
                    const parsed=parseFunasrResponse(value);
                    if(parsed.status==='succeeded'&&parsed.operation==='recognize')audioQuality=parseFunasrArchive(parsed.checkpoint).audioQuality;
                  }catch{/* Optional audioQuality metadata never blocks saving a valid checkpoint. */}
                }
                return this.saveArtifact(id,processor.output?decoded.kind:mime.startsWith('audio/')?'transcript':mime.startsWith('image/')?'image-text':'text',
                  {transcript,output:{type:defaultFileOutput(processor),...(processor.output?{payload:decoded.payload}:{})},durationMs:transcript.durationMs,segments:transcript.segments.length,complete:coverage==='full',coverage,processor:processor.id,processorVersion:processor.version,uncorrected:true,snapshot:file.item.layer==='snapshot',...(audioQuality?{audioQuality}:{}),...(callMetadata?.isCallRecording?{callMetadata}:{})},revision,transcript);
              },processor.reuseByContent===true&&job.reuse_allowed!==0);
            if(operation==='diarize'){
              const extractId=read('extract'),raw=this.transcript(extractId),diarizer=this.runtime.registry.get(settings.diarizationProcessor);
              if(diarizer.stage!=='diarize'||diarizer.localOnly&&!isLoopback(effective.endpoint))throw new StoreError('Dialogue requires a compatible diarization plugin and service',409);
              const native=processor.output?.id===funasrTranscriptOutput.id;
              const recognition=native?parseFunasrResponse(this.artifact(extractId).output?.payload):undefined;
              if(recognition&&(recognition.status!=='succeeded'||recognition.operation!=='recognize'))throw new StoreError('Complete recognition checkpoint required',409);
              const checkpoint=recognition?.status==='succeeded'?recognition.checkpoint:undefined;
              return this.step(id,stage.name,diarizer.id,diarizer.version,[file.sha256,diarizer.id,diarizer.version,stage.stage,processorSettingsFingerprint(diarizer,effective,{speakerCount:settings.speakerCount,speakerMin:settings.speakerMin,speakerMax:settings.speakerMax}),this.modelVersion(diarizer,effective),...(checkpoint?[extractId,checkpoint.sha256]:[])],revision,
                (processorSignal,request)=>this.runModelStage({operationId:step.operationId,captureId:id,stage:'diarization',connection:this.mediaConnection(diarizer,applied,effective),ownerIntentId:this.modelIntent(id,'pipeline')},processorSignal,(authorizedSignal,assertCurrent)=>diarizer.process({...input,recognition:checkpoint,signal:authorizedSignal,request,authorizeModel:assertCurrent,readOriginal:()=>this.guardedOriginal(id,authorizedSignal,assertCurrent),maxAudioMs:Math.min(budget,Math.ceil(raw.durationMs)+1000)})),value=>{
                  const response=native?parseFunasrResponse(value):undefined;
                  if(response&&(response.status!=='succeeded'||response.operation!=='diarize'||response.checkpoint.sha256!==checkpoint?.sha256))throw new StoreError('Diarization changed its persisted recognition checkpoint',502);
                  const data=response?.status==='succeeded'&&response.operation==='diarize'?projectFunasrDiarization(parseFunasrArchive(response.checkpoint),response.diarization):diarizationSchema.parse(value);
                  if(Math.abs(data.durationMs-raw.durationMs)>2000)throw new StoreError('Diarization duration does not match the original',502);
                  if(data.expectedSpeakers!==settings.speakerCount)throw new StoreError('Diarization speaker-count constraint was ignored',502);
                  if(settings.speakerMin!==null&&(data.declaredRange?.min!==settings.speakerMin||data.declaredRange?.max!==settings.speakerMax))throw new StoreError('Diarization range was ignored',502);
                  const retiredDownstream=(db.prepare("SELECT id FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND current=1 AND revision IN ('dialogue','refined-dialogue','corrected-dialogue','summary','speaker-names','calendar-link')").all(id) as {id:string}[]).map(r=>r.id);
                  db.prepare("UPDATE item_outputs SET current=0 WHERE item_id=? AND kind='file_artifact' AND revision IN ('dialogue','refined-dialogue','corrected-dialogue','summary','speaker-names','calendar-link')").run(id);
                  if(retiredDownstream.length){recordActionChunkChangesForArtifacts(db,retiredDownstream);recordUpsertChange(db,id);}
                  db.prepare("UPDATE item_outputs SET content_text='stale' WHERE kind='file_review' AND item_id=? AND content_text='proposed'").run(id);
                  const slimDiarizePayload=response?{protocol:response.protocol,operation:response.operation,status:response.status,checkpointSha256:response.checkpoint.sha256,diarization:{...response.diarization,samples:[]}}:undefined;
                  const artifactId=this.saveArtifact(id,'diarization',{...data,samples:data.samples.map(({wavBase64,...sample})=>sample),complete:true,...(slimDiarizePayload?{output:{type:{id:funasrDialogueOutput.id,version:funasrDialogueOutput.version},payload:slimDiarizePayload},inputArtifacts:[extractId]}:{})},revision);
                  for(const sample of data.samples){const bytes=Buffer.from(sample.wavBase64,'base64');if(bytes.length>768*1024||bytes.subarray(0,4).toString()!=='RIFF'||bytes.subarray(8,12).toString()!=='WAVE')throw new StoreError('Invalid speaker sample',502);this.files.saveAsset(artifactId,`speaker_samples/${sample.speaker}.wav`,'audio/wav',bytes);}
                  if(response?.status==='succeeded'&&response.operation==='diarize'&&this.options.onDiarizationCommitted){
                    try{this.options.onDiarizationCommitted({captureId:id,artifactId,title:file.item.title,sourceId:file.sourceId,diarization:response.diarization});}catch{/* Optional voiceprint hook never blocks core diarization. */}
                  }
                  return artifactId;
                });
            }
            if(operation==='align'){
              const extractId=read('extract'),diarizeId=read('diarize'),{complete:_,...diarization}=this.artifact(diarizeId);
              if(stage.stage.id===FUNASR_PINS.align.id){
                const response=parseFunasrResponse(diarization.output?.payload),recognition=parseFunasrResponse(this.artifact(extractId).output?.payload);
                if(response.status!=='succeeded'||response.operation!=='diarize'||recognition.status!=='succeeded'||recognition.operation!=='recognize'||response.checkpoint.sha256!==recognition.checkpoint.sha256)throw new StoreError('FunASR alignment requires the same recognition checkpoint',409);
                const aligned=this.runtime.outputs.decode(funasrDialogueOutput,response);
                return this.step(id,stage.name,stage.stage.id,stage.stage.version,[extractId,diarizeId,response.checkpoint.sha256,stage.stage],revision,async()=>aligned.transcript,result=>this.saveArtifact(id,'dialogue',{transcript:result,complete:true,uncorrected:true,semanticGrouping:false,inputArtifacts:[extractId,diarizeId],snapshot:file.item.layer==='snapshot'},revision,result),false,false);
              }
              const aligned=alignDialogue(this.transcript(extractId),diarizationSchema.parse({...diarization,samples:[]}));
              return this.step(id,stage.name,stage.stage.id,stage.stage.version,[extractId,diarizeId,stage.stage],revision,async()=>aligned,result=>this.saveArtifact(id,'dialogue',{transcript:result,complete:true,uncorrected:true,semanticGrouping:false,inputArtifacts:[extractId,diarizeId],snapshot:file.item.layer==='snapshot'},revision,result),false,false);
            }
            if(db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_semantic_withdrawal'").get(`fsw:${id}`))throw new ExecutionFailure('blocked','attribution_context_changed');
            const alignId=dependencies.cleanup??read('align'),aligned=this.transcript(alignId),contextFingerprint=this.semanticContextFingerprint(id);
            return this.step(id,stage.name,stage.stage.id,stage.stage.version,[alignId,stage.stage,revision,...(contextFingerprint?[contextFingerprint]:[])],revision,async processorSignal=>{
              if(!this.options.analyze)throw new StoreError('A compatible language model is required for semantic turn grouping',409);
              const ids=db.prepare("SELECT id FROM item_chunks WHERE json_extract(metadata_json,'$.artifact_id')=? ORDER BY start_offset,seq,rowid LIMIT 200").all(alignId).map(row=>String(row.id)),records=this.files.evidence(ids);
              if(records.length!==aligned.segments.length)throw new StoreError('Semantic grouping currently supports up to 200 turns per file',413);
              this.semanticCallStarted(id);
              const validateOutput:NonNullable<QueryInput['validateOutput']>=result=>{try{parseSemanticGrouping(aligned,result.answer);return undefined;}catch{return {code:'invalid_semantic_grouping',feedback:'Return ONLY {"groups":[[0,1],...]} directly as one JSON object. Include every supplied turn exactly once in its original order. Merge only adjacent turns with identical speaker, overlap and uncertain values; preserve all original text and attribution.'};}};
              const response=await this.runModelStage({operationId:step.operationId,captureId:id,stage:'semantic-turns',ownerIntentId:this.modelIntent(id,'pipeline')},processorSignal,authorizedSignal=>this.options.analyze!(this.withAttribution(records).map((r,i)=>({...r,ocrText:JSON.stringify({turnIndex:i,...aligned.segments[i]})})),turnGroupingPrompt(),this.snapshotAnalysisSettings(effective),authorizedSignal,this.analysisHost(id),validateOutput,{responseMode:'other',structuredAnswer:{allowBare:true,instructions:'Return ONLY {"groups":[[0,1],[2]]} directly as one JSON object.'}}));
              return parseSemanticGrouping(aligned,response.answer);
            },result=>{if(contextFingerprint!==this.semanticContextFingerprint(id)||db.prepare("SELECT 1 FROM file_control_state WHERE id=? AND kind='file_semantic_withdrawal'").get(`fsw:${id}`))throw new ExecutionFailure('stale','attribution_context_changed');return this.saveArtifact(id,'dialogue',{transcript:result,complete:true,uncorrected:true,semanticGrouping:true,inputArtifacts:[alignId],sourceContextFingerprint:contextFingerprint,snapshot:file.item.layer==='snapshot'},revision,result);},false,true,EXECUTION_POLICIES.modelCall);
          },
        };return context;
      },artifactId=>{this.assertOpen();signal.throwIfAborted();if(!db.prepare("SELECT 1 FROM item_outputs WHERE id=? AND item_id=? AND kind='file_artifact'").get(artifactId,id))throw new StoreError('File stage returned an unpublished artifact',422);if(!this.exists(id,revision))throw new ExecutionFailure('stale','input_changed');});
      this.assertOpen();signal.throwIfAborted();
      if(!this.exists(id,revision))throw new ExecutionFailure('stale','input_changed');
      // A disabled transform can return an earlier, cached dialogue. Publish
      // that exact retained artifact; never reconstruct raw text from cleanup.
      if(db.prepare("SELECT 1 FROM item_outputs WHERE id=? AND item_id=? AND kind='file_artifact' AND revision='dialogue' AND current=0").get(outputArtifact,id)){
        const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
        try{
          signal.throwIfAborted();if(!this.exists(id,revision))throw new ExecutionFailure('stale','input_changed');
          const transcript=this.transcript(outputArtifact);
          writeFileTranscriptChunks(this.files.store,id,outputArtifact,transcript,{kind:'dialogue'});
          const flipped=(db.prepare("SELECT id FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND revision='dialogue' AND (id=? OR current=1)").all(id,outputArtifact) as {id:string}[]).map(r=>r.id);
          db.prepare("UPDATE item_outputs SET current=CASE WHEN id=? THEN 1 ELSE 0 END WHERE item_id=? AND kind='file_artifact' AND revision='dialogue'").run(outputArtifact,id);
          if(flipped.length)recordActionChunkChangesForArtifacts(db,flipped);
          recordUpsertChange(db,id);this.invalidate(id);
          if(own)db.exec('COMMIT');
        }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
      }
      // Optional post-dialogue automatic refinement (mote.refined-dialogue@1).
      // Never overwrites raw ASR or existing user manual edits (`corrected-dialogue`).
      if(mime.startsWith('audio/')&&this.options.refineTranscript&&!db.prepare("SELECT 1 FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND revision='corrected-dialogue' AND current=1").get(id)){
        const currentArtifact=this.artifact(outputArtifact) as {transcript?:Transcript;audioQuality?:FunasrAudioQuality};
        if(currentArtifact.transcript?.segments.length){
          const extractQuality=(db.prepare("SELECT json_extract(metadata_json,'$.audioQuality') AS q FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND revision='transcript' AND current=1 ORDER BY rowid DESC LIMIT 1").get(id) as {q:string|null}|undefined)?.q;
          const audioQuality=extractQuality?JSON.parse(extractQuality) as FunasrAudioQuality:undefined;
          try{
            const refined=await this.options.refineTranscript({
              captureId:id,artifactId:outputArtifact,title:file.item.title,sourceId:file.sourceId,
              transcript:currentArtifact.transcript,audioQuality,signal,settings:effective,
              analyze:this.options.analyze,readOriginal:()=>this.guardedOriginal(id,signal,()=>this.assertOpen()),
              mimeType:mime,sizeBytes:file.sizeBytes,
            });
            if(refined&&this.exists(id,revision)&&!db.prepare("SELECT 1 FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND revision='corrected-dialogue' AND current=1").get(id)){
              this.saveArtifact(id,'refined-dialogue',{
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
        const transcript=this.transcript(outputArtifact);
        // Document chunks already retain their own paragraph/row separators.
        // PDF offsets are page-relative, so add only the actual page boundaries.
        let page=1;const text=transcript.segments.every(segment=>segment.documentLocation)?transcript.segments.map(segment=>{
          const next=segment.documentLocation?.pageNumber,separator=next&&next>page?'\n'.repeat(next-page):'';if(next)page=next;
          return separator+segment.text;
        }).join(''):transcript.segments.map(segment=>segment.text).join('\n');
        if(text.length>10000000)throw new StoreError('Snapshot text exceeds limit',413);
        // Central processing limits and the configured stages determine coverage.
        // A client preview cap must never silently discard evidence.
        this.files.saveSnapshotText(id,text);
        this.files.publishSnapshotIndex(id,text.length,text.length,processor.id,transcriptCoverage(transcript)!=='full',transcript.warnings);
        this.files.releaseSnapshotInput(id);
      }
      this.log('file.completed',id,{operation:'file_process',durationMs:performance.now()-started,attempt:job.attempts+1});
    }catch(error){this.assertOpen();const cancelled=!this.exists(id,revision);if(this.cancellation(id).wait==='unknown'&&!cancelled)throw new ExecutionFailure('blocked','processor_response_unknown');throw error;}
  }
  private async runSummary(step:ExecutionStep,signal:AbortSignal){
    const id=String(step.input.captureId),{revision,settings,effective,processorId}=this.executionSettings(id,'summary');
      if(this.runtime.registry.get(processorId).allowSummary===false||!settings.summarize||(!this.summarize&&!this.options.analyze)){this.log('file.blocked',id,{operation:'summary',category:'summary_disabled'});throw new ExecutionFailure('blocked','summary_disabled');}

    const analysisSettings=this.snapshotAnalysisSettings(effective);
      const summaryStarted=performance.now();this.log('file.step.started',id,{operation:'summary'},'debug');
      try{
        const summaries:{answer:string;citationIds:string[]}[]=[];
        for(let offset=0;;offset+=20){
          signal.throwIfAborted();if(!this.validStep(step,'summary'))throw new ExecutionFailure('stale','input_changed');
          const records=this.withAttribution(this.files.chunks(id,offset,20));if(!records.length)break;
          const fingerprint=sha256(JSON.stringify([revision,step.input.inputFingerprint,offset,records.map(record=>record.id)])),pageId=sha256(JSON.stringify(['file-summary-page',id,fingerprint,...(this.modelIntent(id,'summary')?[this.modelIntent(id,'summary')]:[])])),db=this.files.store.db;
          const read=()=>{const row=db.prepare("SELECT metadata_json AS json FROM item_outputs WHERE id=? AND kind='file_summary_page'").get(`fsp:${id}:${fingerprint}`);return row?JSON.parse(String(row.json)) as {answer:string;citationIds:string[]}:undefined;};
          const page=await this.engine.runStep({id:pageId,operationId:step.operationId,kind:'file-step',pool:'file-work',policy:EXECUTION_POLICIES.modelCall,timeoutMs:null,
            input:{captureId:id,name:'summary',offset,fingerprint,...(this.modelIntent(id,'summary')?{ownerIntentId:this.modelIntent(id,'summary')}:{})},generation:{slot:'file-summary',version:this.modelGeneration(id,'summary',revision,step.input.inputFingerprint)},signal,validate:()=>this.validStep(step,'summary'),cached:Boolean(read()),
            execute:async()=>{
              const allowed=new Set(records.map(record=>record.id));
              const validateOutput:NonNullable<QueryInput['validateOutput']>=result=>!result.citations.length||result.citations.some(citation=>!allowed.has(citation.id))?{code:'invalid_summary_citations',feedback:'The summary must cite at least one exact evidence ID from this supplied page. Cite only the supplied page records and remove unsupported claims.'}:undefined;
              this.semanticCallStarted(id);const result=await this.waitForProcessor(id,processorSignal=>this.runModelStage({operationId:step.operationId,captureId:id,stage:'file-summary',ownerIntentId:this.modelIntent(id,'summary')},processorSignal,authorizedSignal=>this.options.analyze?this.options.analyze(records,modelPrompt('fileSummary'),analysisSettings,authorizedSignal,this.analysisHost(id),validateOutput):this.summarize!(records,authorizedSignal)),true,null);
              if(!result.citations.length||result.citations.some(citation=>!allowed.has(citation.id)))throw new Error('Invalid summary citations');
              return {answer:result.answer,citationIds:result.citations.map(citation=>citation.id)};
            },
            commit:result=>{const json=JSON.stringify(result),nowIso=new Date().toISOString();db.prepare("INSERT OR REPLACE INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_summary_page',?,'',?,1,?,?)").run(`fsp:${id}:${fingerprint}`,id,fingerprint,json,nowIso,nowIso);},read,project:()=>{},
          });
          if(!this.validStep(step,'summary'))throw new ExecutionFailure('stale','input_changed');summaries.push(page);
        }
        signal.throwIfAborted();if(!this.validStep(step,'summary'))throw new ExecutionFailure('stale','input_changed');this.log('file.step.completed',id,{operation:'summary',durationMs:performance.now()-summaryStarted});return {sections:summaries,complete:true,inputFingerprint:step.input.inputFingerprint,transcriptFingerprint:fileSummaryTranscriptFingerprint(this.files,id)};
      }catch(error){this.assertOpen();if(this.cancellation(id).wait==='unknown')throw new ExecutionFailure('blocked','processor_response_unknown');throw error;}  }
  private invalidate(id:string){const db=this.files.store.db;invalidateRetiredFileEvidence(this.files.store,id);this.files.store.invalidateConversationAnswers([id]);recordSupersedeChange(db,id);}
  private analysisHost(id:string){const step=this.execution.getStore()?.step;return {operationId:step?.operationId??'file:'+id,jobId:id,requestId:randomUUID()};}
  async analyze(id:string,records:ContextRecord[],prompt:string,options?:{validateOutput?:QueryInput['validateOutput'];responseMode?:QueryInput['responseMode'];evidenceIds?:readonly string[]}){
    this.assertOpen();
    const analyze=this.options.analyze,ownerIntentId=this.options.modelAuthority?.ownerIntent?.(id);
    if(!analyze)throw new StoreError('Analysis model is unavailable',409);
    if(this.options.modelAuthority&&!ownerIntentId)throw new StoreError('Owner authorization required for file review',403);
    const job=this.files.store.db.prepare("SELECT json_extract(metadata_json,'$.policy_json') AS policy_json FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get(fileJobId(id));
    const revision=this.saved.revision,modelRevision=this.options.analysisRevision?.(),host=this.analysisHost(id);
    const settings=this.snapshotAnalysisSettings(job?.policy_json?effectiveFileSettings(JSON.parse(String(job.policy_json)),this.policy(),this.saved.settings,this.runtime.registry):this.currentSettings());
    const connection=settings.modelIdentity&&settings.modelSnapshot?agentModelConnection(settings.modelIdentity,settings.modelSnapshot):undefined;
    try{
      const result=await this.runModelStage({operationId:host.operationId,captureId:id,stage:'file-review',ownerIntentId,connection,reviewEvidenceIds:options?.evidenceIds},
        AbortSignal.timeout(settings.timeoutMs),(signal,assertCurrent)=>analyze(records,prompt,settings,signal,host,options?.validateOutput,{responseMode:options?.responseMode,reviewAuthority:assertCurrent}));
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
    await Promise.all(this.unregister.splice(0).map(stop=>stop()));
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

const FUNASR_SLIM_KEY='file-artifacts-funasr-slim-v1';

/** Idempotently strip duplicate FunASR checkpoint / WAV sample copies from
 * persisted diarization and align dialogue rows. The canonical checkpoint stays
 * on the extract transcript artifact and WAV previews stay in assets. */
export function slimFunasrFileArtifacts(db:FileStore['store']['db']):number{
  if(!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='item_outputs'").get())return 0;
  const hasSettings=Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='runtime_state'").get());
  if(hasSettings&&db.prepare('SELECT 1 FROM runtime_state WHERE key=?').get(FUNASR_SLIM_KEY))return 0;
  const ids=(db.prepare("SELECT id,revision AS kind FROM item_outputs WHERE kind='file_artifact' AND revision IN ('diarization','dialogue') AND json_extract(metadata_json,'$.output.type.id')=?").all(funasrDialogueOutput.id) as {id:string;kind:string}[]);
  let updated=0;
  const readRow=db.prepare("SELECT metadata_json AS json FROM item_outputs WHERE id=? AND kind='file_artifact'");
  const writeRow=db.prepare("UPDATE item_outputs SET metadata_json=? WHERE id=? AND kind='file_artifact'");
  const extractSha=(artifactId:string):string|undefined=>{
    const row=readRow.get(artifactId) as {json:string}|undefined;
    if(!row)return;
    try{const sha=JSON.parse(row.json)?.output?.payload?.checkpoint?.sha256;return typeof sha==='string'?sha:undefined;}catch{return;}
  };
  const batchSize=25;
  for(let i=0;i<ids.length;i+=batchSize){
    const slice=ids.slice(i,i+batchSize);
    const own=!db.isTransaction;
    if(own)db.exec('BEGIN IMMEDIATE');
    try{
      for(const {id,kind} of slice){
        const row=readRow.get(id) as {json:string}|undefined;
        if(!row)continue;
        let parsed:Record<string,any>;
        try{parsed=JSON.parse(row.json);}catch{continue;}
        let changed=false;
        if(kind==='diarization'&&parsed.output?.payload?.operation==='diarize'){
          const payload=parsed.output.payload as Record<string,any>;
          const nextPayload:Record<string,any>={...payload};
          if(Array.isArray(payload.diarization?.samples)&&payload.diarization.samples.length>0){
            nextPayload.diarization={...payload.diarization,samples:[]};
            changed=true;
          }
          const cpSha=typeof payload.checkpoint?.sha256==='string'?payload.checkpoint.sha256:undefined;
          const extractId=Array.isArray(parsed.inputArtifacts)&&typeof parsed.inputArtifacts[0]==='string'?parsed.inputArtifacts[0]:undefined;
          if(cpSha&&extractId&&extractSha(extractId)===cpSha){
            delete nextPayload.checkpoint;
            nextPayload.checkpointSha256=cpSha;
            changed=true;
          }
          if(changed)parsed.output={...parsed.output,payload:nextPayload};
        }else if(kind==='dialogue'&&parsed.transcript&&parsed.output?.type?.id===funasrDialogueOutput.id){
          const extractId=Array.isArray(parsed.inputArtifacts)&&typeof parsed.inputArtifacts[0]==='string'?parsed.inputArtifacts[0]:undefined;
          if(extractId&&parsed.inputArtifacts.length>=2&&extractSha(extractId)){
            delete parsed.output;
            changed=true;
          }
        }
        if(changed){
          writeRow.run(JSON.stringify(parsed),id);
          updated++;
        }
      }
      if(own)db.exec('COMMIT');
    }catch(error){
      if(own&&db.isTransaction)db.exec('ROLLBACK');
      throw error;
    }
  }
  if(hasSettings)db.prepare('INSERT OR REPLACE INTO runtime_state(key,value) VALUES(?,?)').run(FUNASR_SLIM_KEY,'1');
  return updated;
}
