import {asyncEvery,asyncFlatMap,asyncMap,asyncSome} from './async-collections.js';
import {EXECUTION_POLICIES} from './execution-policy.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {AgentNotConfiguredError,AgentResponseError,AgentTimeoutError} from '@mote/agent';
import {ProviderFailure,captureOcrState,capturePolicySchema,defaultCapturePolicy,fileProcessingSchema,resolveScreenImageProcessing,sourceContextPins,transcriptSchema,unknownAttributionContext,type CaptureInput,type CapturePolicy,type CaptureRecord,type SourceContextDeclaration,type Transcript,type ProcessingService} from '@mote/shared';
import {hasMeaningfulAttribution} from '@mote/shared/fingerprints';
import {liveSourceContextPins} from './source-context-lineage.js';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
import {FileProcessing} from './file-processing.js';
import {processorSettingsFingerprint,processorContract} from './file-configuration.js';
import {fileExtractionPrivacy} from './file-extraction-cache.js';
import type {AppliedFilePolicy} from './file-policy.js';
import {ImageInputRegistry,ImageAttachmentIntake,installImageInputs,type ImageInputRow,type ImageOriginal} from './image-inputs.js';
import {DEFAULT_IMAGE_RECIPE,ImageInterpretationError,ImagePixelsNotInspectedError,ImageRegionOutOfBoundsError,imageInterpretationSchema,type ImageInterpretation} from './image-recipes.js';
import {retainErrorIdentity} from './execution-failures.js';
import {linkOperationParent} from './operation-projection.js';
import {imageOutput} from './evidence-image.js';
import {writeFileTranscriptChunks} from './file-transcript-chunks.js';
import {invalidateRetiredFileEvidence} from './evidence-dependencies.js';
import {writeChanges,recordActionChunkChangesForArtifacts,lockEvidence} from './pg-evidence.js';
import type {PgDatabase} from './pg-database.js';
import {visibleCaptureSql} from './file-access.js';
import {imageSettingsSchema,perceptionConfigurationSchema,defaultPerceptionConfiguration,type PerceptionConfiguration} from './perception-configuration.js';
import type {ConfigService} from './config-service.js';
import {perceptionConfigDomain,capturePolicyConfigDomain} from './config.js';
import {effectiveProcessorParameters} from './file-processors.js';
import {MEDIA_CATALOG,type MediaAssets} from './media-assets.js';
import {requestLocalJson,isLoopback} from './local-http.js';
import type {MediaExecutionCall} from './plugins/media-execution-facts.js';
import {ProcessorAdmission} from './processor-admission.js';
import type {ModelProcessingAuthority} from './model-processing-authority.js';
import type {MaterialStore} from './materials.js';
import {APPLEDOUBLE_REASON,isAppleDouble} from './appledouble.js';
import type {ModelConnection} from './background-model-authorization.js';
import {captureLayoutInput,defaultAppLayoutParserRegistry} from './mobile-layout-parsers/registry.js';
import {hydrateRawUiTree} from './cold-payloads.js';
import {MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD,publishMobileLayoutOutputs} from './mobile-layout-parsers/outputs.js';
import {evaluateScreenshotOcrPolicy,findScreenshotTextCompanion,type ScreenshotOcrPolicyDecision} from './screenshot-ocr-policy.js';

const SCREENSHOT_OCR_COLD_STORE='screenshot_ocr_cold_store';

const recordUpsertChange=async (db:PgDatabase,id:string)=>await db.transaction(async tx=>await writeChanges(tx,[id],'upsert'));
const retireProduct=async (db:PgDatabase,id:string)=>await db.transaction(async tx=>await writeChanges(tx,[id],'supersede'));
const settingsSchema=imageSettingsSchema;
export type ImageSettings=z.infer<typeof settingsSchema>;
export type ImageUnderstandingSelection={fingerprint:string;configured:boolean;receipt:Record<string,unknown>;connection?:ModelConnection};
export type ImageUnderstanding={
 selection(service?:ProcessingService):ImageUnderstandingSelection;
 run(input:{record:CaptureRecord;original:ImageOriginal;ocr?:Transcript;signal:AbortSignal;readImage(input:import('@mote/shared').ImageReadInput):Promise<import('@mote/shared').ImageReadResult>;operationId:string;service?:ProcessingService;selectionFingerprint?:string;sourceContextDependencies?:SourceContextDeclaration[];onReceipt?:(receipt:Record<string,unknown>)=>void;assertContextAuthority?:()=>void|Promise<void>}):Promise<ImageInterpretation>;
};
type PlanStep={name:string;kind:string;stage:{id:string;version:string};dependsOn:string[]};
type JobRow={capture_id:string;kind:string;state:string;error:string|null;attempts:number;available_at:number;auto_eligible:number};
const historicalSchema=z.object({after:z.string().datetime({offset:true}).optional(),before:z.string().datetime({offset:true}).optional(),sourceId:z.string().max(128).optional(),mode:z.enum(['complete','recompute']).default('complete')}).strict();
import {mediaRuntimeSettings,type MediaRuntimeSettings} from './media-configuration.js';
/** Image work keeps its own operator-visible outcome table. The bare fallback
 * remains only for an unexpected error from a trusted stage; typed host,
 * provider and pixel-contract failures always retain their own code. */
function classifyImageFailure(error:unknown):ExecutionFailure {
 retainErrorIdentity(error);
 // Missing pixels are recoverable: a fresh understanding attempt still has a
 // tool-using repair available. The model-call attempt budget ends it as failed
 // only after that recovery is truly exhausted.
 if(error instanceof ImagePixelsNotInspectedError)return new ExecutionFailure('transient','pixels_not_inspected');
 if(error instanceof ImageRegionOutOfBoundsError)return new ExecutionFailure('permanent','invalid_image_region');
 if(error instanceof StoreError&&error.statusCode===507)return new ExecutionFailure('blocked','storage_full');
 if(error instanceof z.ZodError||error instanceof ImageInterpretationError)return new ExecutionFailure('permanent','invalid_image_product');
 if(error instanceof AgentResponseError){
  if(['invalid_json','invalid_shape','unretrieved_citation','undeclared_citation','truncated_citation','output_limit','host_validation','response_too_large'].includes(error.reason))return new ExecutionFailure('permanent','invalid_image_product');
  if(error.reason==='tool_failure')return new ExecutionFailure('transient','image_tool_failure');
  if(error.reason==='tools_unverified')return new ExecutionFailure('permanent','image_tools_unverified');
  if(error.reason==='image_disclosure_disabled')return new ExecutionFailure('blocked','image_disclosure_disabled');
  return new ExecutionFailure('permanent','invalid_model_output');
 }
 if(error instanceof AgentTimeoutError)return new ExecutionFailure('permanent','provider_timeout');
 if(error instanceof AgentNotConfiguredError)return new ExecutionFailure('blocked','model_unconfigured');
 if(error instanceof ProviderFailure)return new ExecutionFailure(error.details.category,error.details.code,error.details.retryAfterMs);
 if(error instanceof StoreError&&[400,413,415,422].includes(error.statusCode))return new ExecutionFailure('permanent','unsupported_image');
 return new ExecutionFailure('permanent','image_processing_failed');
}
/** One intake ledger and one executor for all accepted image originals. The
 * adapters only retain source-specific publication/retention semantics. */
export class ImageProcessing {
 readonly engine:ExecutionEngine;readonly inputs:ImageInputRegistry;
 private unregister:Array<()=>Promise<void>>=[];private disposeInputs:()=>void;
 private attachments:ImageAttachmentIntake;private closed=false;private quiescing=false;private closing?:Promise<void>;private workerReady=false;private checkedAt=0;private probe?:Promise<void>;
 private readonly processorAdmission:ProcessorAdmission;
 private prepareCursor=0;private readonly media:MediaRuntimeSettings;private savedSettings:PerceptionConfiguration;private savedCapturePolicy:CapturePolicy;
 private previews=new Map<string,{expires:number;watermark:number;query:z.infer<typeof historicalSchema>;captureIds?:string[]}>();
 constructor(private store:Store,private processing:FileProcessing,engine:ExecutionEngine,private options:{modelAuthority?:ModelProcessingAuthority;understanding?:ImageUnderstanding;mediaAssets?:MediaAssets;media?:Partial<MediaRuntimeSettings>;configService?:ConfigService;configuration?:PerceptionConfiguration;capturePolicy?:CapturePolicy;materials?:MaterialStore;probeOcr?:()=>Promise<boolean>}={}){
  this.media=mediaRuntimeSettings(options.media);this.processorAdmission=new ProcessorAdmission(store);
  this.savedSettings=options.configService?.current(perceptionConfigDomain)??perceptionConfigurationSchema.parse(options.configuration??defaultPerceptionConfiguration());
  const hasCapturePolicyDomain=Boolean(options.configService?.view().domains.some(domain=>domain.id===capturePolicyConfigDomain.id));
  this.savedCapturePolicy=(hasCapturePolicyDomain?options.configService?.current(capturePolicyConfigDomain):undefined)??capturePolicySchema.parse(options.capturePolicy??defaultCapturePolicy());
  options.configService?.setHandler(perceptionConfigDomain,next=>{
   const value=next,previous=structuredClone(this.savedSettings);
   // Permissions must remain old while any domain awaits resource preparation.
   return {apply:()=>{},publish:()=>this.publishConfiguration(value),rollback:()=>this.publishConfiguration(previous),complete:async ()=>await this.completeSettings(value)};
  });
  if(hasCapturePolicyDomain)options.configService?.setHandler(capturePolicyConfigDomain,next=>{
   const value=next,previous=structuredClone(this.savedCapturePolicy);
   return {apply:()=>{},publish:()=>{this.savedCapturePolicy=structuredClone(value);},rollback:()=>{this.savedCapturePolicy=previous;},complete:async ()=>await this.publishCapturePolicy(value)};
  });
  this.engine=engine;this.inputs=processing.runtime.imageInputs;
  this.disposeInputs=installImageInputs(store,processing.files,this.inputs);
  this.attachments=new ImageAttachmentIntake(store,processing.files);
  this.unregister.push(engine.register({kind:'images.excluded',pool:'images.excluded',concurrency:()=>1,policy:EXECUTION_POLICIES.deterministic,timeoutMs:300000,
   validate:async step=>await this.exclusion(String(step.input.captureId))===step.input.reason,
   admit:()=>new ExecutionFailure('blocked',APPLEDOUBLE_REASON),execute:async()=>{throw new ExecutionFailure('blocked',APPLEDOUBLE_REASON);},commit:()=>{},
  }));
  processing.imageControl=this;
  const materials=this.materials();if(materials){
   const withdraw=(id:string)=>this.invalidateAttribution(id);
   materials.onAttributionChanging=withdraw;
   this.unregister.push(async()=>{if(materials.onAttributionChanging===withdraw)materials.onAttributionChanging=undefined;});
  }
  for(const kind of ['ocr','understanding','derived'])this.unregister.push(engine.register({kind:'images.'+kind,pool:'images.'+kind,concurrency:()=>this.settings().concurrency,policy:kind==='ocr'?EXECUTION_POLICIES.localProcessing:kind==='understanding'?EXECUTION_POLICIES.modelCall:EXECUTION_POLICIES.deterministic,timeoutMs:()=>kind==='ocr'?this.processing.currentSettings().timeoutMs:kind==='derived'?900000:null,
   resourceKeys:async step=>{const endpoint=await this.processorEndpoint(step);return ['image-product:'+String(step.input.fingerprint),...(endpoint&&this.processorAdmission.resourceKey(endpoint)===this.processorAdmission.resourceKey(this.media.ocrEndpoint)?[this.processorAdmission.resourceKey(endpoint)]:[])];},validate:async step=>await this.valid(step),
   admit:async step=>await this.admit(step),execute:async (step,signal)=>await this.execute(step,signal),commit:async (step,result)=>await this.commit(step,result),project:async step=>await this.project(step),
   classify:classifyImageFailure,
  }));
 }
 async initialize(){
  await this.store.db.transaction(async()=>{
   await this.publishSettings();
   await this.publishCapturePolicy(this.savedCapturePolicy);
  });
 }
 async owns(id:string){return Boolean(await this.store.db.get("SELECT 1 FROM pipeline_work_queue WHERE id=$1 AND kind='image_input'",[`img_in:${id}`]));}
 async mediaCallCurrent(call:MediaExecutionCall){const step=await this.engine.get(call.stepId);return Boolean(step&&String(step.input.fingerprint)===call.generation&&await this.valid(step));}
 modelConnections(){const connection=this.options.understanding?.selection().connection;return [...this.processing.modelConnections().filter(connection=>connection.id.endsWith(':image.http')),...(connection?[connection]:[])];}
 private async row(id:string){
  const raw=await this.store.db.get("SELECT metadata_json::text FROM pipeline_work_queue WHERE id=$1 AND kind='image_input'",[`img_in:${id}`]) as {metadata_json:string}|undefined;
  return raw?JSON.parse(raw.metadata_json) as ImageInputRow:undefined;
 }
 private async updateInput(id:string,patch:Partial<ImageInputRow>){
  await this.store.db.run("UPDATE pipeline_work_queue SET current=COALESCE($1::boolean,current),metadata_json=metadata_json||$2::jsonb,updated_at=$3 WHERE id=$4 AND kind='image_input'",[patch.auto_eligible===undefined?null:Boolean(patch.auto_eligible),JSON.stringify(patch),new Date().toISOString(),`img_in:${id}`]);
 }
 private async upsertJob(captureId:string,jobKind:string,state:string,error:string|null=null,createdAt=Date.now(),autoEligible=1,ignoreConflict=false){
  const nowIso=new Date().toISOString(),ts=new Date(createdAt).toISOString(),id=`pjob:${captureId}:${jobKind}`;
  if(ignoreConflict){
   await this.store.db.run("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'perception_job',$3,$4,$5,true,$6,$7) ON CONFLICT DO NOTHING",[id,captureId,jobKind,state,JSON.stringify({error,attempts:0,available_at:0,requested:0,auto_eligible:autoEligible,created_at:createdAt}),ts,nowIso]);
   return;
  }
  await this.store.db.run(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
   VALUES($1,$2,'perception_job',$3,$4,$5,true,$6,$7)
   ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,metadata_json=pipeline_work_queue.metadata_json||jsonb_build_object('error',excluded.metadata_json->'error'),updated_at=excluded.updated_at`,[id,captureId,jobKind,state,JSON.stringify({error,attempts:0,available_at:0,requested:0,auto_eligible:autoEligible,created_at:createdAt}),ts,nowIso]);
 }
 private async getJob(captureId:string,jobKind:string):Promise<JobRow|undefined>{
  const row=await this.store.db.get("SELECT item_id AS capture_id,revision AS kind,content_text AS state,metadata_json::text FROM pipeline_work_queue WHERE id=$1 AND kind='perception_job'",[`pjob:${captureId}:${jobKind}`]) as {capture_id:string;kind:string;state:string;metadata_json:string}|undefined;
  if(!row)return undefined;
  const meta=JSON.parse(row.metadata_json) as {error?:string|null;attempts?:number;available_at?:number;auto_eligible?:number};
  return {capture_id:row.capture_id,kind:row.kind,state:row.state,error:meta.error??null,attempts:meta.attempts??0,available_at:meta.available_at??0,auto_eligible:meta.auto_eligible??1};
 }
 private async exclusion(id:string,known?:ImageInputRow){
  const input=known??await this.row(id);if(!input?.hash)return undefined;
  const row=await this.store.db.get("SELECT content_text AS reason FROM file_control_state WHERE id=$1 AND kind='image_exclusion' AND revision=$2",[`img_excl:${id}`,input.hash]) as {reason:string}|undefined;
  return row?.reason;
 }
 /** Old imports and new synchronized files share this byte-format admission gate. */
 private async excludeMetadata(row:ImageInputRow){
  if(await this.exclusion(row.capture_id))return true;
  if(row.adapter!=='mote.file-image'||!row.hash)return false;
  const hash=row.hash,original=await this.original(row);if(!original)return false;
  let prefix:Buffer=Buffer.alloc(0);
  for await(const part of this.processing.files.processingBytes(row.capture_id)){prefix=part.subarray(0,4096);break;}
  if(!isAppleDouble(prefix,original.sizeBytes))return false;
  const db=this.store.db;
  return await db.transaction(async tx=>{
   await lockEvidence(tx,['image:'+row.capture_id]);
   const nowIso=new Date().toISOString();
   await db.run("INSERT INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'image_exclusion',$3,$4,'{}',true,$5,$6) ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,updated_at=excluded.updated_at",[`img_excl:${row.capture_id}`,row.capture_id,row.hash,APPLEDOUBLE_REASON,nowIso,nowIso]);
   // Retain failed attempts. Revoke unfinished leases before recording the
   // terminal exclusion as the only current operation membership.
   for(const step of (await this.engine.list({operationId:'image:'+row.capture_id,limit:100})).items)if(['waiting','running','blocked'].includes(step.state))await this.engine.cancel(step.id,false);
   await db.run('UPDATE jobs SET active=false WHERE operation_id=$1 AND active=true',['image:'+row.capture_id]);
   await linkOperationParent(this.store,'file:'+row.capture_id,'image:'+row.capture_id);
   await this.engine.enqueue('image:'+row.capture_id,'images.excluded',{captureId:row.capture_id,hash:row.hash,reason:APPLEDOUBLE_REASON},{optional:true,generation:{slot:'exclusion',version:hash},initial:{state:'blocked',attempts:0,availableAt:0,error:APPLEDOUBLE_REASON}});
   await this.updateInput(row.capture_id,{auto_eligible:0,understanding_enabled:0});
   await this.upsertJob(row.capture_id,'ocr','skipped',APPLEDOUBLE_REASON);
   await db.run("UPDATE pipeline_work_queue SET content_text='skipped',metadata_json=metadata_json||jsonb_build_object('error',$1::text) WHERE item_id=$2 AND kind='perception_job'",[APPLEDOUBLE_REASON,row.capture_id]);
   if((await db.run("UPDATE pipeline_work_queue SET revision='skipped',content_text='skipped',current=false,metadata_json=metadata_json||jsonb_build_object('stage','archive','error',$1::text),updated_at=$2 WHERE id=$3 AND kind='file_job' AND revision <> 'skipped'",[APPLEDOUBLE_REASON,nowIso,'fj:'+row.capture_id])).changes)await recordUpsertChange(db,row.capture_id);
   return true;
  });
 }
 private async original(row:ImageInputRow){return await this.inputs.get(row.adapter)?.resolve(row);}
 private binding(row:ImageInputRow){return this.processing.imageConfiguration(row.source_id,row.mime,row.override_id??undefined,row.policy_json?JSON.parse(row.policy_json):undefined);}
 private recipe(row:ImageInputRow){const binding=this.binding(row);return {...this.processing.runtime.imageRecipes.resolve(binding.applied.profile.imageRecipe??DEFAULT_IMAGE_RECIPE,Boolean(row.understanding_enabled&&this.settings().understandingEnabled)),binding};}
 settings():ImageSettings{
  const saved=this.savedSettings,applied=this.processing.imageDefault();
  const service=applied.services.find(s=>s.id===applied.profile.serviceId);
  return {...saved,ocrEndpoint:service?.endpoint??'',ocrProcessorId:applied.profile.processorId,profileId:applied.profile.id};
 }
 async view(){return {...(this.options.configService?{revision:this.options.configService.revision}:{}),settings:this.settings(),recent:await this.store.db.all("SELECT j.item_id AS id,j.revision AS kind,j.content_text AS state,(j.metadata_json->>'error') AS error,i.current::int AS \"autoEligible\" FROM pipeline_work_queue j JOIN pipeline_work_queue i ON i.id='img_in:'||j.item_id AND i.kind='image_input' WHERE j.kind='perception_job' ORDER BY j.created_at DESC LIMIT 40"),jobs:await this.store.db.all("SELECT j.revision AS kind,j.content_text AS state,i.current::int AS \"autoEligible\",count(*) AS count FROM pipeline_work_queue j JOIN pipeline_work_queue i ON i.id='img_in:'||j.item_id AND i.kind='image_input' WHERE j.kind='perception_job' GROUP BY j.revision,j.content_text,i.current"),inputs:this.inputs.list(),recipes:this.processing.runtime.imageRecipes.list(),backfills:await this.store.db.all("SELECT item_id AS id,revision AS state,CAST((metadata_json->>'queued') AS INTEGER) AS queued,CAST((metadata_json->>'cursor') AS INTEGER) AS cursor,CAST((metadata_json->>'watermark') AS INTEGER) AS watermark FROM pipeline_work_queue WHERE kind='image_backfill' ORDER BY work_seq DESC LIMIT 20"),model:this.options.understanding?.selection(this.processing.imageConfiguration('', 'image/png').settings.analysisModel).receipt??null};}
 async detail(id:string){
  const row=await this.row(id);if(!row||!await this.store.isCurrentEvidence(id))throw new StoreError('Image not found',404);
  const products=(await this.store.db.all("SELECT id,revision AS name,(metadata_json->>'kind') AS kind,metadata_json::text AS json FROM item_outputs WHERE item_id=$1 AND kind='image_product' AND current=true",[id])).map(p=>{const value=JSON.parse(String(p.json));return {id:String(p.id),name:String(p.name),kind:String(p.kind),text:p.kind==='ocr'?transcriptSchema.parse(value.payload).segments.map(s=>s.text).join('\n'):String(value.payload.text),generatedAt:value.generatedAt,evidence:value.evidence,regions:value.payload.regions};});
  const jobs=await this.store.db.all("SELECT revision AS name,content_text AS state,(metadata_json->>'error') AS error,CAST((metadata_json->>'attempts') AS INTEGER) AS attempts FROM pipeline_work_queue WHERE item_id=$1 AND kind='perception_job'",[id]);
  const materials=await this.store.db.all(`SELECT DISTINCT h.item_id AS id,r.content_text AS state FROM evidence_links m JOIN material_state h ON h.id='mh:'||(m.metadata_json->>'material_id') AND h.kind='material_head' AND h.revision=(m.metadata_json->>'revision') LEFT JOIN pipeline_work_queue r ON r.id='mat_idx:'||h.item_id AND r.kind='material_index_request' WHERE m.owner_type='material_rev' AND m.target_type='capture' AND m.target_id=$1 AND h.current=true`,['capture:'+id]);
  const memory=await asyncFlatMap(materials,async m=>(await this.store.db.all("SELECT w.current AS auto_authorized,(w.metadata_json->>'job_id') AS job_id,(w.metadata_json->>'error') AS error,j.json::text FROM pipeline_work_queue w LEFT JOIN memory_jobs j ON j.id=(w.metadata_json->>'job_id') WHERE w.kind='material_memory_request' AND w.item_id=$1",[m.id])).map(w=>{const job=w.json?JSON.parse(String(w.json)):undefined;const superseded=job?.status==='superseded'||w.error==='memory_job_superseded'||w.error==='shadowed_duplicate';return {state:superseded?'superseded':job?.status??(w.auto_authorized?'waiting':'not_scheduled'),count:job?.memoryCount??job?.memoryIds?.length??0,error:superseded?null:w.error};}));
  let policy;try{policy=this.binding(row).applied;}catch{policy=row.policy_json?JSON.parse(row.policy_json):null;}
  const detail={id,exclusion:await this.exclusion(id),wait:this.processing.imageProcessorWait(id),original:{state:await this.original(row)?'ready':'unavailable',hash:row.hash,mimeType:row.mime},policy,automatic:Boolean(row.auto_eligible),understandingEnabled:Boolean(row.understanding_enabled&&this.settings().understandingEnabled),products,jobs,materials:materials.map(m=>({id:m.id,state:m.state??'pending'})),memory};
  if(!await this.store.isCurrentEvidence(id)||!await this.owns(id))throw new StoreError('Image not found',404);
  return detail;
 }
 private async publishSettings(){await this.store.db.run("INSERT INTO runtime_state(key,value,updated_at) VALUES('perception-effective',$1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",[JSON.stringify(this.savedSettings),new Date().toISOString()]);}
 private async publishCapturePolicy(next:CapturePolicy){
  this.savedCapturePolicy=structuredClone(next);
  await this.store.db.run("INSERT INTO runtime_state(key,value,updated_at) VALUES('capture-policy-effective',$1,$2) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",[JSON.stringify(this.savedCapturePolicy),new Date().toISOString()]);
 }
 private publishConfiguration(next:PerceptionConfiguration){
  this.savedSettings=structuredClone(next);
 }
 private async completeSettings(next:PerceptionConfiguration){
  await this.publishSettings();
  for(const row of await this.store.db.all("SELECT id FROM jobs WHERE kind LIKE 'images.%' AND state IN ('waiting','running','blocked','failed')")){
   const step=await this.engine.get(String(row.id));if(!step||step.kind==='images.excluded')continue;
   let external=false;
   if(step.kind==='images.ocr')try{const image=await this.row(String(step.input.captureId));const endpoint=image&&this.binding(image).settings.imageEndpoint;external=Boolean(endpoint&&!['localhost','127.0.0.1','[::1]'].includes(new URL(endpoint).hostname));}catch{external=true;}
   if(!next.enabled||!next.allowExternalProcessing&&external||!await this.valid(step))await this.engine.cancel(step.id);
  }
 }
 async configurationChanged(){await this.completeSettings(this.savedSettings);}
 /** Freeze the intake model with the first admitted stage, including while OCR
  * is unfinished. Only a host-controlled explicit retry selects a new plan. */
 private async pinnedUnderstanding(row:ImageInputRow):Promise<string|undefined> {
  const pin=await this.store.db.get(`SELECT (input->>'understandingFingerprint') fingerprint FROM jobs
   WHERE operation_id=$1 AND active=true
   AND (input->>'generation')=$2 AND (input->>'understandingFingerprint') IS NOT NULL ORDER BY queue_seq LIMIT 1`,['image:'+row.capture_id,row.generation]);
  return pin?String(pin.fingerprint):undefined;
 }
 async configure(raw:unknown){
  if(this.options.configService)throw new StoreError('Use the configuration transaction to save image settings',409);
  const previous=this.settings(),next=settingsSchema.parse(raw);
  if(next.profileId!==previous.profileId&&next.profileId)await this.processing.configureImageDefault({profileId:next.profileId});
  else if(next.ocrEndpoint!==previous.ocrEndpoint||next.ocrProcessorId!==previous.ocrProcessorId)await this.processing.configureImageDefault({endpoint:next.ocrEndpoint,processorId:next.ocrProcessorId});
  const {ocrEndpoint,ocrProcessorId,profileId,...saved}=next;this.publishConfiguration(saved);await this.completeSettings(saved);return await this.view();
 }
 async save(raw:unknown){
  if(!this.options.configService)return await this.configure(raw);
  const input=z.object({revision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),settings:settingsSchema}).strict().parse(raw),next=input.settings,previous=this.settings();
  const {ocrEndpoint,ocrProcessorId,profileId,...saved}=next;
  const patches:Record<string,unknown>={perception:saved};
  if(next.profileId!==previous.profileId&&next.profileId)patches.processing=this.processing.imageDefaultDraft({profileId:next.profileId});
  else if(next.ocrEndpoint!==previous.ocrEndpoint||next.ocrProcessorId!==previous.ocrProcessorId)patches.processing=this.processing.imageDefaultDraft({endpoint:next.ocrEndpoint,processorId:next.ocrProcessorId});
  // Each candidate is complete. Replacement preserves explicit credential
  // deletion in the processing policy while committing both domains together.
  await this.options.configService.updateMany(patches,input.revision,true);return await this.view();
 }
 private async fingerprint(row:ImageInputRow,step:PlanStep,products?:unknown[]){
  const dependencyProducts=products??await asyncMap(step.dependsOn,async name=>(await this.product(row.capture_id,name))?.fingerprint??null);
  const {binding,fingerprint:recipe}=this.recipe(row),settings=this.settings(),processor=this.processing.runtime.registry.get(binding.applied.profile.processorId);
  const model=step.kind==='ocr'?null:this.options.understanding?.selection(binding.settings.analysisModel).fingerprint??'unconfigured';
  const record=(await this.store.evidence([row.capture_id]))[0];
  if(!record)throw new ExecutionFailure('stale','input_changed');
  const attribution=step.kind==='ocr'?undefined:await this.materials()?.contextForEvidence(record);
  const meaningful=hasMeaningfulAttribution(attribution);
  // Truly unknown/default context retains the pre-attribution cache identity.
  // Declaration and correction versions (including cleared values) fence ABA.
  const privacy=await this.inputPrivacy(row);
  if(!privacy)throw new ExecutionFailure('stale','input_changed');
  const context=step.kind==='ocr'&&privacy?.reusable&&processor.reuseByContent===true&&this.processing.runtime.imageRecipes.get(step.stage).reuseByContent===true?null:{...this.context(record),...(meaningful?{attributionContext:attribution}:{})};
  return sha256(JSON.stringify([row.hash,row.mime,processorContract(processor),processor.output?this.processing.runtime.outputs.list():null,processorSettingsFingerprint(processor,binding.settings,binding.applied.profile.parameters),settings.providerRevision,
   binding.settings.imageEndpoint===this.media.ocrEndpoint?MEDIA_CATALOG.ocr.version:'',step.stage,step.kind==='ocr'?null:recipe,dependencyProducts,model,context,...(step.kind==='ocr'?[privacy?.fingerprint]:[])]));
 }
 private materials(){return this.options.materials??this.processing.files.sources.pipelines?.materials;}
 /** Context correction retires interpretations, keeps reusable OCR, and waits
  * for an explicit historical retry instead of billing on a changed context. */
 private async invalidateAttribution(materialId:string){
  const members=await this.store.db.all("SELECT DISTINCT m.target_id AS ref FROM material_state h JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision WHERE h.id=$1 AND h.kind='material_head'",['mh:'+materialId]);
  for(const member of members){const ref=String(member.ref);if(ref.startsWith('capture:'))await this.invalidateImageAttribution(ref.slice(8));}
 }
 private async invalidateImageAttribution(id:string){
  if(!await this.owns(id))return;
  const db=this.store.db,row=(await this.row(id))!,semanticNames=new Set<string>(),ocrNames=new Set<string>();
  // This durable authority does not depend on installed recipe capabilities.
  // Reinstalling a missing stage cannot grant historical model work.
  await this.updateInput(id,{semantic_withdrawn:1});
  try{for(const stage of this.recipe(row).steps){
   if(stage.kind!=='ocr')semanticNames.add(stage.name);else ocrNames.add(stage.name);
   await this.upsertJob(id,stage.name,stage.kind==='ocr'?'waiting':'cancelled',stage.kind==='ocr'?null:'attribution_context_changed',Date.now(),1,true);
  }}catch{/* Missing recipes remain unavailable; durable metadata still revokes known semantic steps. */}
  for(const product of await db.all("SELECT revision AS name FROM item_outputs WHERE item_id=$1 AND kind='image_product' AND (metadata_json->>'kind')!='ocr' AND current=true",[id]))semanticNames.add(String(product.name));
  for(const raw of await db.all("SELECT id FROM jobs WHERE operation_id=$1 AND kind IN ('images.understanding','images.derived')",['image:'+id])){
   const step=(await this.engine.get(String(raw.id)))!;semanticNames.add(String(step.input.name));
   if(!['succeeded','cancelled','superseded'].includes(step.state)){
    // Cancellation is part of the correction transaction. Immediate local abort
    // would survive rollback and turn a failed correction into another paid retry.
    await this.engine.cancel(step.id,false);
   }
  }
  if((await db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='image_product' AND (metadata_json->>'kind')!='ocr' AND current=true",[id])).changes)await retireProduct(db,id);
  for(const name of semanticNames)if(!ocrNames.has(name))await db.run("UPDATE pipeline_work_queue SET content_text='cancelled',metadata_json=metadata_json||jsonb_build_object('error','attribution_context_changed') WHERE id=$1 AND kind='perception_job'",[`pjob:${id}:${name}`]);
  await this.projectFile(row);
 }
 private context(record:CaptureRecord){return {id:record.id,source:record.source,capturedAt:record.capturedAt,appName:record.appName,title:record.windowTitle,sourceVersion:record.provenance?{sourceId:record.provenance.sourceId,revision:record.provenance.revision,document:{contentRole:record.provenance.document?.contentRole,timeBasis:record.provenance.document?.timeBasis,recordedAt:record.provenance.document?.recordedAt,attachmentOf:record.provenance.document?.attachmentOf}}:undefined};}
 private async product(id:string,name:string){return await this.store.db.get("SELECT id,item_id AS capture_id,revision AS name,(metadata_json->>'kind') AS kind,content_text AS fingerprint,metadata_json::text AS json,current FROM item_outputs WHERE item_id=$1 AND kind='image_product' AND revision=$2 AND current=true ORDER BY output_seq DESC LIMIT 1",[id,name]);}
 private async inputPrivacy(row:ImageInputRow){
  if(!await this.store.isCurrentEvidence(row.capture_id)||row.adapter==='mote.file-image'&&await this.processing.files.readableFile(row.capture_id)!==row.capture_id)return;
  return await fileExtractionPrivacy(this.processing.files,row.capture_id);
 }
 private async semanticWithdrawn(id:string){return Boolean((await this.row(id))?.semantic_withdrawn);}
 /** Automatic screen OCR routing: system/sensitive surfaces, client OCR and
 * dense accessibility text already covering the page keep the image cold. */
 private async screenshotOcrPolicy(row:ImageInputRow,original:CaptureInput):Promise<ScreenshotOcrPolicyDecision>{
  const payload=await hydrateRawUiTree(this.store.db,original);
  const companion=await findScreenshotTextCompanion(this.store.db,{deviceId:payload.deviceId,appId:row.app_id||payload.appId,capturedAt:payload.capturedAt,excludeId:row.capture_id});
  const {activityName,rawUiTree,screenWidth,screenHeight}=payload.metadata??{};
  return evaluateScreenshotOcrPolicy({platform:row.platform||payload.platform,appId:row.app_id||payload.appId,appName:payload.appName,windowTitle:payload.windowTitle,
   activityName,rawUiTree,screenWidth,screenHeight,clientOcrText:payload.ocrText,companion});
 }
 private async valid(step:ExecutionStep){
  if(this.closed)return false;
  const id=String(step.input.captureId),row=await this.row(id);
  if(!row||row.hash!==step.input.hash||row.generation!==step.input.generation||
     step.kind!=='images.ocr'&&row.semantic_withdrawn||await this.exclusion(id,row)||
     step.input.ownerIntentId!==await this.processing.modelIntent(id,'image'))return false;
  // fingerprint rechecks original visibility, attachment lineage and
  // extraction privacy after reading dependencies. Never reuse it across grants.
  let stage:PlanStep|undefined;
  try{stage=this.recipe(row).steps.find(candidate=>candidate.name===step.input.name);}
  catch{return false;}
  if(!stage)return false;
  try{
   return await this.fingerprint(row,stage)===step.input.fingerprint&&this.inputs.get(row.adapter)?.version===step.input.adapterVersion;
  }catch(error){
   if(error instanceof ExecutionFailure&&error.category==='stale')return false;
   if(error instanceof StoreError&&[403,404,410].includes(error.statusCode))return false;
   throw error;
  }
 }
 private async processorEndpoint(step:ExecutionStep){
  if(step.kind!=='images.ocr')return;const row=await this.row(String(step.input.captureId));if(!row)return;const plan=this.recipe(row),processor=this.processing.runtime.registry.get(plan.binding.applied.profile.processorId),endpoint=plan.binding.settings.imageEndpoint;
  return processor.serviceKind==='image'&&isLoopback(endpoint)?endpoint:undefined;
 }
 private async admit(step:ExecutionStep){
  const row=(await this.row(String(step.input.captureId)))!,settings=this.settings();
  if(!settings.enabled||!this.binding(row).settings.enabled)return new ExecutionFailure('blocked','processing_disabled');
  if(!await this.original(row))return new ExecutionFailure('blocked',row.adapter==='mote.file-image'&&(await this.processing.files.detail(row.capture_id,false)).item.layer==='snapshot'?'snapshot_input_expired':'original_missing');
  const plan=this.recipe(row),stage=plan.steps.find(s=>s.name===step.input.name)!;
  if(stage.kind==='ocr'){
   const url=plan.binding.settings.imageEndpoint;
   const processor=this.processing.runtime.registry.get(plan.binding.applied.profile.processorId);
   if(this.processing.imageProcessorWait(row.capture_id,'image-product:'+String(step.input.fingerprint)))return new ExecutionFailure('blocked','processor_still_running');
   if(processor.stage!=='extract'||!processor.mediaTypes.some(t=>t.endsWith('/')?row.mime.startsWith(t):t===row.mime||t.endsWith('/*')&&row.mime.startsWith(t.slice(0,-1))))return new ExecutionFailure('blocked','unsupported_format');
   if(processor.serviceKind&&!url)return new ExecutionFailure('blocked','provider_not_configured');
   if(url&&!settings.allowExternalProcessing&&!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname))return new ExecutionFailure('blocked','external_processing_disabled');
   const endpoint=await this.processorEndpoint(step);if(endpoint)try{this.processorAdmission.check(endpoint);}catch(error){if(error instanceof ProviderFailure)return new ExecutionFailure('waiting',error.details.code,error.details.retryAfterMs);throw error;}
   if(url===this.media.ocrEndpoint&&this.options.mediaAssets){if(!this.options.mediaAssets.ready('ocr'))return new ExecutionFailure('blocked','model_missing');if(!this.workerReady)return new ExecutionFailure('waiting','ocr_worker_unavailable',5000);}
  }else if(stage.kind==='understanding'&&!this.options.understanding?.selection(plan.binding.settings.analysisModel).configured)return new ExecutionFailure('blocked','model_unconfigured');
 }
 private async project(step:ExecutionStep){
  const row=await this.row(String(step.input.captureId));if(!row||row.generation!==step.input.generation)return;
  const state=step.state==='waiting'&&step.error==='image_processing_failed'?'failed':step.state;
  await this.store.db.run("UPDATE pipeline_work_queue SET content_text=$1,metadata_json=metadata_json||jsonb_build_object('attempts',$2::int,'available_at',$3::bigint,'error',$4::text) WHERE id=$5 AND kind='perception_job'",[state,step.attempts,step.availableAt,step.error??null,`pjob:${row.capture_id}:${String(step.input.name)}`]);
  await this.projectFile(row);
 }
 private async projectFile(row:ImageInputRow){
  if(row.adapter!=='mote.file-image'||await this.exclusion(row.capture_id))return;
  const jobs=await this.store.db.all("SELECT revision AS kind,content_text AS state,(metadata_json->>'error') AS error FROM pipeline_work_queue WHERE item_id=$1 AND kind='perception_job'",[row.capture_id]),ocr=jobs.find(j=>j.kind==='ocr');
  const state=jobs.some(j=>j.state==='running')?'running':jobs.some(j=>j.state==='failed')?'failed':jobs.some(j=>j.state==='blocked')?'blocked':jobs.some(j=>j.state==='waiting')?'waiting':jobs.length&&jobs.every(j=>['succeeded','cancelled'].includes(String(j.state)))?(jobs.some(j=>j.error==='cancelled')?'cancelled':'succeeded'):'waiting';
  const error=jobs.find(j=>j.error)?.error??null;
  const priorState=(await this.store.db.get("SELECT revision AS state FROM pipeline_work_queue WHERE id=$1 AND kind='file_job'",['fj:'+row.capture_id]))?.state;
  await this.store.db.run("UPDATE pipeline_work_queue SET revision=$1,content_text='blocked',metadata_json=metadata_json||jsonb_build_object('stage',$2::text,'error',$3::text),updated_at=$4 WHERE id=$5 AND kind='file_job'",[state,ocr?.state==='succeeded'?'understanding':'ocr',error,new Date().toISOString(),'fj:'+row.capture_id]);
  if(priorState!==undefined&&priorState!==state)await recordUpsertChange(this.store.db,row.capture_id);
  // Physical asset removal cannot roll back with a correction or executor
  // transaction. The next prepare pass releases committed terminal inputs.
  if(state==='succeeded'&&!this.store.db.inTransaction)await this.processing.files.releaseSnapshotInput(row.capture_id);
 }
 private async releaseCompletedSnapshotInputs(){
  if(this.store.db.inTransaction)return;
  const rows=await this.store.db.all("SELECT s.item_id AS capture_id FROM file_control_state s JOIN pipeline_work_queue i ON i.id='img_in:'||s.item_id AND i.kind='image_input' JOIN pipeline_work_queue j ON j.id='fj:'||s.item_id AND j.kind='file_job' WHERE s.kind='file_snapshot_input' AND j.revision='succeeded'");
  for(const row of rows)await this.processing.files.releaseSnapshotInput(String(row.capture_id));
 }
 private async refreshWorker(){
  if(this.probe)return this.probe;
  this.probe=(async()=>{
   const token=this.media.workerToken;
   const check=async()=>{if(!token)return false;const url=new URL(this.media.ocrEndpoint);url.pathname='/health';try{const value=await requestLocalJson(url,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(1200),limit:4096,requireOfflineExecution:false}) as {ocr?:boolean};return value.ocr===true;}catch{return false;}};
   this.workerReady=await (this.options.probeOcr??check)().catch(()=>false);this.checkedAt=Date.now();
   if(this.workerReady&&!this.closed)for(const job of await this.store.db.all("SELECT id FROM jobs WHERE kind='images.ocr' AND error='ocr_worker_unavailable' AND state='waiting'"))await this.engine.retry(String(job.id),false);
  })().finally(()=>{this.probe=undefined;});return this.probe;
 }
 private async hasOcrProbeWork(){
  const db=this.store.db;
  if(await db.get("SELECT 1 FROM jobs WHERE kind='images.ocr' AND error='ocr_worker_unavailable' AND state='waiting' LIMIT 1"))return true;
  return Boolean(await db.get(`SELECT 1 FROM pipeline_work_queue i WHERE i.kind='image_input' AND i.current=true AND (
    NOT EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job')
    OR EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job' AND j.content_text IN ('waiting','blocked','failed','superseded') AND coalesce(CAST((j.metadata_json->>'attempts') AS INTEGER),0)<4)) LIMIT 1`));
 }
 /** Stop admitting newly discovered image work; accepted steps may still drain. */
 quiesce(){this.quiescing=true;}
 async prepare(){
  if(this.closed||this.quiescing)return [];
  await this.releaseCompletedSnapshotInputs();
  if(Date.now()-this.checkedAt>=5000&&await this.hasOcrProbeWork())void this.refreshWorker();
  await this.attachments.prepare();await this.backfillBatch();
  const ids:string[]=[],db=this.store.db;
  const candidates=async (now:number,cursor:number)=>await db.all(`SELECT i.work_seq position,i.metadata_json::text FROM pipeline_work_queue i WHERE i.kind='image_input' AND i.current=true AND (
    NOT EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job')
    OR EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job' AND j.content_text IN ('waiting','blocked','failed','superseded') AND coalesce(CAST((j.metadata_json->>'attempts') AS INTEGER),0)<4 AND coalesce(CAST((j.metadata_json->>'available_at') AS BIGINT),0)<=$1)) AND i.work_seq>$2 ORDER BY i.work_seq LIMIT 200`,[now,cursor]);
  let rows=await candidates(Date.now(),this.prepareCursor);
  if(!rows.length&&this.prepareCursor){this.prepareCursor=0;rows=await candidates(Date.now(),0);}
  for(const raw of rows){
   this.prepareCursor=Number(raw.position);
   let row=JSON.parse(String(raw.metadata_json)) as ImageInputRow;
   if(!await this.inputPrivacy(row))continue;
   try{
    if(await this.excludeMetadata(row))continue;
    if(!row.policy_json){const selected=this.binding(row).applied;await this.updateInput(row.capture_id,{policy_json:JSON.stringify(selected)});row={...row,policy_json:JSON.stringify(selected)};}
    if(row.adapter==='mote.capture-image'&&row.screen_mode==='archive'){
     await this.upsertJob(row.capture_id,'ocr','cancelled','policy_archive_only');
     continue;
    }
    const binding=this.binding(row);
    if(binding.applied.profile.processorId==='archive'){
     await this.upsertJob(row.capture_id,'ocr','succeeded',null);
     const nowIso=new Date().toISOString();
     if((await db.run("UPDATE pipeline_work_queue SET revision='succeeded',content_text='blocked',metadata_json=metadata_json||jsonb_build_object('stage','archive','error',NULL,'policy_json',$1::text),updated_at=$2 WHERE id=$3 AND kind='file_job' AND revision <> 'succeeded'",[row.policy_json,nowIso,'fj:'+row.capture_id])).changes)await recordUpsertChange(db,row.capture_id);
     else await db.run("UPDATE pipeline_work_queue SET content_text='blocked',metadata_json=metadata_json||jsonb_build_object('stage','archive','error',NULL,'policy_json',$1::text),updated_at=$2 WHERE id=$3 AND kind='file_job'",[row.policy_json,nowIso,'fj:'+row.capture_id]);continue;
    }
    const plan=this.recipe(row);
    const currentUnderstanding=this.options.understanding?.selection(binding.settings.analysisModel).fingerprint??'unconfigured';
    const understandingFingerprint=await this.pinnedUnderstanding(row)??currentUnderstanding;
    for(const obsolete of await db.all("SELECT revision AS kind FROM pipeline_work_queue WHERE item_id=$1 AND kind='perception_job'",[row.capture_id]))if(!plan.steps.some(s=>s.name===obsolete.kind))await db.run("UPDATE pipeline_work_queue SET content_text='cancelled',metadata_json=metadata_json||jsonb_build_object('error','not_scheduled') WHERE id=$1 AND kind='perception_job'",[`pjob:${row.capture_id}:${String(obsolete.kind)}`]);
    for(const stage of plan.steps){
     if(stage.kind==='ocr'&&row.adapter==='mote.capture-image'&&row.generation===0){
      const captureRow=await db.get('SELECT payload_json::text AS json FROM items WHERE id=$1 AND fingerprint IS NOT NULL AND deleted_at IS NULL AND privacy_excluded=false',[row.capture_id]);
      if(!captureRow)continue;
      const captureJson=JSON.parse(String(captureRow.json)) as CaptureInput;
      if(captureOcrState(captureJson).status==='completed'){
       const rawText=typeof captureJson.ocrText==='string'?captureJson.ocrText.trim().slice(0,100000):'';
       const segments:Transcript['segments']=[];
       if(rawText){
        const maxSeg=8000;
        let offset=0;
        while(offset<rawText.length){
         let end=Math.min(offset+maxSeg,rawText.length);
         if(end<rawText.length){
          const nl=rawText.lastIndexOf('\n',end);
          if(nl>offset)end=nl;
         }
         const chunk=rawText.slice(offset,end).trim();
         if(chunk)segments.push({startMs:0,endMs:0,text:chunk});
         offset=end;
         while(offset<rawText.length&&(rawText[offset]==='\n'||rawText[offset]==='\r'))offset++;
        }
       }
       const transcript=transcriptSchema.parse({durationMs:0,coverage:'full',segments});
       const canonicalText=transcript.segments.map(s=>s.text).join('\n');
       const clientFingerprint=sha256(JSON.stringify(['client-ocr',row.hash,row.mime,row.revision,stage.name,canonicalText]));
       const existing=await this.product(row.capture_id,stage.name);
       const existingInput=existing?(()=>{try{return JSON.parse(String(existing.json)).input;}catch{return undefined;}})():undefined;
       const productCurrent=Boolean(existing&&existing.fingerprint===clientFingerprint&&existingInput?.captureId===row.capture_id&&existingInput?.hash===row.hash&&existingInput?.revision===row.revision&&existingInput?.mimeType===row.mime);
       if(!productCurrent){
        const productId=randomUUID(),generatedAt=captureJson.ocr?.updatedAt??new Date().toISOString();
        const json=JSON.stringify({payload:transcript,kind:'ocr',source:'client',generatedAt,input:{captureId:row.capture_id,hash:row.hash,mimeType:row.mime,revision:row.revision}});
        await db.transaction(async tx=>{
         await lockEvidence(tx,['image:'+row.capture_id]);
         const current=await this.row(row.capture_id);
         if(!current||current.generation!==row.generation||!await this.inputPrivacy(current))throw new StoreError('Image changed',409);
         if((await this.product(row.capture_id,stage.name))?.fingerprint===clientFingerprint)return;
         const nowIso=new Date().toISOString();
         if((await db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='image_product' AND revision=$2 AND current=true",[row.capture_id,stage.name])).changes)await retireProduct(db,row.capture_id);
         await db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'image_product',$3,$4,$5,true,$6,$7)",[productId,row.capture_id,stage.name,clientFingerprint,json,nowIso,nowIso]);
         await recordUpsertChange(db,row.capture_id);
         await this.store.savePerception(row.capture_id,'ocr',{id:randomUUID(),fingerprint:clientFingerprint,text:canonicalText,transcript,inputHash:row.hash,engine:'client',engineVersion:'2',configRevision:this.settings().providerRevision,generatedAt},false);
         await this.store.invalidateConversationAnswers([row.capture_id]);
         await this.upsertJob(row.capture_id,stage.name,'succeeded',null);
        });
       }else{
        await this.upsertJob(row.capture_id,stage.name,'succeeded',null);
       }
       continue;
      }
      if(stage.kind==='ocr'&&row.adapter==='mote.capture-image'&&row.screen_mode!=='ocr_and_vlm'&&row.ocr_policy!=='explicit'){
       const decision=row.ocr_policy?null:await this.screenshotOcrPolicy(row,captureJson);
       if(decision)await this.updateInput(row.capture_id,{ocr_policy:decision.priority});
       if(row.ocr_policy==='cold_store'||decision?.shouldRunOcr===false){
        for(const planned of plan.steps)await this.upsertJob(row.capture_id,planned.name,'cancelled',SCREENSHOT_OCR_COLD_STORE);
        break;
       }
      }
     }
     if(stage.kind!=='ocr'&&await this.semanticWithdrawn(row.capture_id)){await this.upsertJob(row.capture_id,stage.name,'cancelled','attribution_context_changed');continue;}
     await this.upsertJob(row.capture_id,stage.name,'waiting',null,Date.now(),1,true);
     const job=(await this.getJob(row.capture_id,stage.name))!;
     if(['succeeded','cancelled'].includes(job.state)||job.attempts>=4||job.available_at>Date.now())continue;
     // An intake blocked by its local model must not silently switch to
     // configured inference (or retry a prior upload) on a later intake.
     // Explicit retry reopens the job in the waiting state.
     if(stage.kind==='understanding'&&job.state==='blocked'&&
       (job.error==='image_worker_unavailable'||job.error==='model_missing'))continue;
     if(stage.kind!=='ocr'&&understandingFingerprint!==currentUnderstanding){
      for(const prior of (await this.engine.list({operationId:'image:'+row.capture_id,limit:100})).items)if(prior.kind!=='images.ocr'&&prior.input.generation===row.generation&&!['succeeded','cancelled','superseded'].includes(prior.state))await this.engine.cancel(prior.id,true,'input_changed');
      await db.run("UPDATE pipeline_work_queue SET content_text='cancelled',metadata_json=metadata_json||jsonb_build_object('error','input_changed') WHERE id=$1 AND kind='perception_job'",[`pjob:${row.capture_id}:${stage.name}`]);continue;
     }
     if(!settingsSchema.parse(this.settings()).enabled){await db.run("UPDATE pipeline_work_queue SET content_text='blocked',metadata_json=metadata_json||jsonb_build_object('error','processing_disabled') WHERE id=$1 AND kind='perception_job'",[`pjob:${row.capture_id}:${stage.name}`]);continue;}
     if(!await asyncEvery(stage.dependsOn,async name=>{const dependency=await this.getJob(row.capture_id,name);return dependency?.state==='succeeded'||stage.optionalDependencies?.includes(name)&&['blocked','failed','cancelled'].includes(String(dependency?.state));})){await db.run("UPDATE pipeline_work_queue SET content_text='blocked',metadata_json=metadata_json||jsonb_build_object('error','dependency_failed') WHERE id=$1 AND kind='perception_job'",[`pjob:${row.capture_id}:${stage.name}`]);continue;}
     const fingerprint=await this.fingerprint(row,stage),ownerIntentId=await this.processing.modelIntent(row.capture_id,'image'),input={captureId:row.capture_id,...(ownerIntentId?{ownerIntentId}:{}),hash:row.hash,name:stage.name,generation:row.generation,fingerprint,understandingFingerprint,adapterVersion:this.inputs.get(row.adapter)?.version??'',stage:stage.stage};
     // Existing admitted tasks also retain their original full input fingerprint.
     // A changed configuration is not permission to enqueue replacement work.
     const prior=(await this.engine.list({operationId:'image:'+row.capture_id,limit:100})).items.find(s=>s.input.name===stage.name&&s.input.generation===row.generation);
     // An optional OCR dependency can become available after transport recovery.
     // That completes the same fixed plan; it does not select another model.
     if(stage.kind!=='ocr'&&prior&&prior.input.fingerprint!==fingerprint&&prior.input.fingerprint!==await this.fingerprint(row,stage,stage.dependsOn.map(()=>null))){await this.engine.cancel(prior.id,true,'input_changed');continue;}
     await linkOperationParent(this.store,(row.adapter==='mote.file-image'?'file:':'capture:')+row.capture_id,'image:'+row.capture_id);
     const stepId=await this.engine.enqueue('image:'+row.capture_id,'images.'+stage.kind,input,{generation:{slot:stage.name,version:sha256(JSON.stringify([row.generation,fingerprint]))}}),step=(await this.engine.get(stepId))!;
     if(['blocked','superseded','cancelled'].includes(step.state)&&await this.valid(step)&&!await this.admit(step))await this.engine.retry(stepId,false);
     ids.push(stepId);
    }
    await this.projectFile(row);
   }catch{await this.upsertJob(row.capture_id,'ocr','blocked','processor_unavailable');await this.projectFile(row);}
  }
  return ids;
 }
 async tick(){
  await this.attachments.prepare();
  if(await this.hasOcrProbeWork())await this.refreshWorker();
  for(let i=0;i<32;i++){
   const prepared=await this.prepare();
   // A concurrent pump can claim a stage before prepare reads its input.
   // Running steps leave the candidate query but still belong to this drain.
   const running=await this.store.db.all<{id:string}>(`SELECT id FROM jobs
     WHERE active AND state='running' AND kind IN ('images.ocr','images.understanding','images.derived','images.excluded')`);
   const ids=[...new Set([...prepared,...running.map(row=>row.id)])];
   if(!ids.length)break;
   const before=await this.engine.stepStates(ids);
   await this.engine.drain(ids);
   const after=await this.engine.stepStates(ids);
   if(ids.every(id=>before.get(id)===after.get(id)))break;
  }
 }
 private async execute(step:ExecutionStep,signal:AbortSignal){
  const row=(await this.row(String(step.input.captureId)))!,plan=this.recipe(row),stage=plan.steps.find(s=>s.name===step.input.name)!;
  if(stage.kind!=='ocr'&&stage.kind!=='understanding')return await this.executeAuthorized(step,signal,()=>signal.throwIfAborted());
  const processor=this.processing.runtime.registry.get(plan.binding.applied.profile.processorId),connection=stage.kind==='ocr'?this.processing.mediaConnection(processor,plan.binding.applied,plan.binding.settings):this.options.understanding?.selection(plan.binding.settings.analysisModel).connection;
  return await this.processing.runModelStage({operationId:step.operationId,captureId:row.capture_id,stage:stage.kind==='ocr'?'ocr':'image-understanding',connection,ownerIntentId:await this.processing.modelIntent(row.capture_id,'image')},signal,async (authorizedSignal,assertCurrent)=>await this.executeAuthorized(step,authorizedSignal,assertCurrent),this.options.modelAuthority);
 }
 private async cachedOutput(step:ExecutionStep,row:ImageInputRow){
  if(!row.reuse_allowed)return;
  const target=await this.inputPrivacy(row);if(!target)return;
  const candidates=await this.store.db.all(`SELECT p.item_id AS capture_id,p.metadata_json::text AS json,(p.metadata_json->>'kind') AS kind FROM item_outputs p
   JOIN pipeline_work_queue j ON j.id='pjob:'||p.item_id||':'||p.revision AND j.kind='perception_job' AND j.content_text='succeeded'
   WHERE p.kind='image_product' AND p.content_text=$1 AND p.current=true AND ((p.metadata_json->>'kind')='ocr' OR p.item_id=$2)`,[String(step.input.fingerprint),row.capture_id]);
  for(const cached of candidates){
   const origin=await this.row(String(cached.capture_id));if(!origin)continue;
   const privacy=await this.inputPrivacy(origin);if(!privacy||privacy.fingerprint!==target.fingerprint||cached.capture_id!==row.capture_id&&(!privacy.reusable||!target.reusable))continue;
   try{
    const result=JSON.parse(String(cached.json));
    if(cached.kind!=='ocr'){imageInterpretationSchema.parse(result.payload);return result;}
    const payload=transcriptSchema.parse(result.payload);
    if(result.kind!=='ocr'||payload.durationMs!==0||payload.segments.map(s=>s.text).join('\n').length>100000||
      (payload.extraction?payload.extraction.status!=='ready':payload.coverage&&payload.coverage!=='full'))continue;
    return {payload,kind:'ocr',reuse:{kind:'same-original-extraction',fingerprint:String(step.input.fingerprint)}};
   }catch{/* A corrupt or incomplete cache falls back to the selected stage. */}
  }
 }
 private async executeAuthorized(step:ExecutionStep,signal:AbortSignal,assertCurrent:()=>void|Promise<void>){
  const fence=String((await this.store.db.get('SELECT fence FROM jobs WHERE id=$1',[step.id]))?.fence??'');
  const row=(await this.row(String(step.input.captureId)))!,original=(await this.original(row))!;
  signal.throwIfAborted();await assertCurrent();const cached=await this.cachedOutput(step,row);if(cached)return cached;
  const plan=this.recipe(row),stage=this.processing.runtime.imageRecipes.get(step.input.stage as {id:string;version:string}),rawRecord=(await this.store.evidence([row.capture_id]))[0];
  const record={...rawRecord,attributionContext:await this.materials()?.contextForEvidence(rawRecord)??unknownAttributionContext()};
  const dependencies=Object.fromEntries(await asyncMap(plan.steps.find(s=>s.name===step.input.name)!.dependsOn,async name=>{
   const product=await this.product(row.capture_id,name);
   if(product)return [name,JSON.parse(String(product.json)).payload];
   if(name==='ocr'&&rawRecord?.ocr?.status==='completed'){
    const text=rawRecord.ocrText?.trim()??'';
    return [name,{durationMs:0,coverage:'full',segments:text?[{startMs:0,endMs:0,text}]:[]} satisfies Transcript];
   }
   return [name,undefined];
  }));
  let model:Record<string,unknown>|undefined;
  const guardedOriginal=()=>({async *[Symbol.asyncIterator](){const iterator=original.read()[Symbol.asyncIterator]();try{for(;;){signal.throwIfAborted();await assertCurrent();const next=await iterator.next();if(next.done)return;signal.throwIfAborted();await assertCurrent();yield next.value;}}finally{await iterator.return?.();}}});
  const readImage=async(input:Omit<import('@mote/shared').ImageReadInput,'id'>)=>{signal.throwIfAborted();await assertCurrent();const bytes:Buffer[]=[];for await(const part of guardedOriginal())bytes.push(part);return await imageOutput(Buffer.concat(bytes),original.mimeType,{...input,id:row.capture_id},async ()=>await this.valid(step));};
  const payload=await stage.run({record,hash:original.hash,mimeType:original.mimeType,dependencies,signal,readImage,
   ocr:async()=>{const processor=this.processing.runtime.registry.get(plan.binding.applied.profile.processorId),endpoint=await this.processorEndpoint(step),run=async ()=>await this.processing.runImageProcessor(row.capture_id,'image-product:'+String(step.input.fingerprint),signal,async request=>await processor.process({file:{id:record.id,title:record.windowTitle||record.appName||'Image',mimeType:original.mimeType,sizeBytes:original.sizeBytes},parameters:effectiveProcessorParameters(processor,plan.binding.applied.profile.parameters),settings:plan.binding.settings,maxAudioMs:0,signal,request,authorizeModel:assertCurrent,readOriginal:guardedOriginal}),processor.id==='image.http'?{step,generation:String(step.input.fingerprint),endpoint:plan.binding.settings.imageEndpoint,apiKey:plan.binding.settings.apiKey??'',assert:async ()=>{signal.throwIfAborted();if(!await this.valid(step)||!await this.engine.isCurrentGrant(step.id,fence))throw new ExecutionFailure('stale','input_changed');}}:undefined);const raw=await(endpoint?await this.processorAdmission.run(endpoint,run):await run());return processor.output?this.processing.runtime.outputs.decode(processor.output,raw).transcript:transcriptSchema.parse(raw);},
   understand:async()=>{if(!this.options.understanding)throw new ExecutionFailure('blocked','model_unconfigured');const sourceContextDependencies=await liveSourceContextPins(this.processing.files.sources.contexts,sourceContextPins(record.attributionContext));return await this.options.understanding.run({record,original,ocr:dependencies.ocr as Transcript|undefined,signal,readImage:async input=>await readImage(input),selectionFingerprint:typeof step.input.understandingFingerprint==='string'?step.input.understandingFingerprint:undefined,sourceContextDependencies,onReceipt:receipt=>{model=receipt;},assertContextAuthority:async()=>{signal.throwIfAborted();await assertCurrent();if(!await this.valid(step)||!await this.engine.isCurrentGrant(step.id,fence))throw new ProviderFailure({category:'permanent',code:'context_evidence_restricted'});},operationId:step.operationId,service:plan.binding.settings.analysisModel});},
  });
  signal.throwIfAborted();await assertCurrent();
  if(stage.kind==='ocr'){const transcript=transcriptSchema.parse(payload);if(transcript.durationMs!==0||transcript.segments.map(s=>s.text).join('\n').length>100000)throw new StoreError('Invalid image OCR output',422);return {payload:transcript,kind:'ocr'};}
  const interpretation=imageInterpretationSchema.parse(payload),metadata=await readImage({view:'metadata'}),imageView=metadata.imageView!;
  if(interpretation.regions.some(r=>r.x+r.width>imageView.original.width||r.y+r.height>imageView.original.height))throw new ImageRegionOutOfBoundsError();
  return {payload:interpretation,kind:stage.kind,evidence:{ref:'capture:'+row.capture_id,revision:row.revision,original:imageView.original,coordinateSpace:imageView.coordinateSpace},model:stage.kind==='understanding'?model??this.options.understanding?.selection(plan.binding.settings.analysisModel).receipt:undefined};
 }
 private async commit(step:ExecutionStep,raw:unknown){
  if(!await this.valid(step))throw new ExecutionFailure('stale','input_changed');
  const row=(await this.row(String(step.input.captureId)))!,result=raw as {payload:unknown;kind:string;[key:string]:unknown},db=this.store.db,id=randomUUID();
  // Reused products retain the computation receipt but bind to this independent
  // source observation. No context-sensitive product is shared by bytes alone.
  const nowIso=new Date().toISOString();
  const json=JSON.stringify({...result,generatedAt:nowIso,input:{captureId:row.capture_id,hash:row.hash,mimeType:row.mime,revision:row.revision}});
  if((await db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='image_product' AND revision=$2 AND current=true",[row.capture_id,String(step.input.name)])).changes)await retireProduct(db,row.capture_id);
  await db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'image_product',$3,$4,$5,true,$6,$7)",[id,row.capture_id,String(step.input.name),String(step.input.fingerprint),json,nowIso,nowIso]);
  await recordUpsertChange(db,row.capture_id);
  await this.processing.completeMediaStep(step.id);
  if(result.kind==='ocr'){
   const transcript=transcriptSchema.parse(result.payload),rawText=transcript.segments.map(s=>s.text).join('\n');
   const original=row.adapter==='mote.capture-image'?await this.store.layoutCapture(row.capture_id):(await this.store.evidence([row.capture_id]))[0];
   const layoutInput=original?captureLayoutInput(original,transcript):undefined;
   const layoutResult=layoutInput?defaultAppLayoutParserRegistry.parse(layoutInput):undefined;
   const layout=layoutInput&&layoutResult?await publishMobileLayoutOutputs(db,row.capture_id,layoutInput,layoutResult,nowIso,row.adapter==='mote.capture-image'):undefined;
   const text=layoutResult&&layoutResult.confidence>=MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD&&layout?.structuredText?[rawText,layout.structuredText].filter(Boolean).join('\n'):rawText;
   if(row.adapter==='mote.capture-image')await this.store.savePerception(row.capture_id,'ocr',{id:randomUUID(),fingerprint:String(step.input.fingerprint),text,transcript,inputHash:row.hash,engine:this.binding(row).applied.profile.processorId,engineVersion:this.processing.runtime.registry.get(this.binding(row).applied.profile.processorId).version,configRevision:this.settings().providerRevision,generatedAt:new Date().toISOString()},false);
   else if(row.adapter==='mote.file-image'){
    const retiredArtifacts=(await db.all("SELECT id FROM item_outputs WHERE item_id=$1 AND kind='file_artifact' AND revision='image-text' AND current=true",[row.capture_id]) as {id:string}[]).map(r=>r.id);
    await db.run("UPDATE item_outputs SET current=false WHERE item_id=$1 AND kind='file_artifact' AND revision='image-text'",[row.capture_id]);
    if(retiredArtifacts.length)await db.transaction(async tx=>await recordActionChunkChangesForArtifacts(tx,retiredArtifacts));
    const artifactId=randomUUID();await db.run("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'file_artifact','image-text',$3,$4,true,$5,$6)",[artifactId,row.capture_id,String(step.input.fingerprint),JSON.stringify({transcript,complete:transcript.coverage!=='partial',coverage:transcript.coverage??'full',imageProductId:id,reuse:result.reuse,empty:transcript.segments.length===0}),nowIso,nowIso]);
    await recordUpsertChange(db,row.capture_id);
    await writeFileTranscriptChunks(this.store,row.capture_id,artifactId,transcript,{kind:'image-text'});await invalidateRetiredFileEvidence(this.store,row.capture_id);
    await db.run("UPDATE pipeline_work_queue SET metadata_json=metadata_json||jsonb_build_object('policy_json',$1::text,'config_revision',$2::text),updated_at=$3 WHERE id=$4 AND kind='file_job'",[row.policy_json,String(step.input.fingerprint),nowIso,'fj:'+row.capture_id]);
    if((await this.processing.files.detail(row.capture_id,false)).item.layer==='snapshot'){await this.processing.files.saveSnapshotText(row.capture_id,rawText);await this.processing.files.publishSnapshotIndex(row.capture_id,rawText.length,rawText.length,this.binding(row).applied.profile.processorId,transcript.coverage==='partial',transcript.warnings);}
   }
  }
  await this.store.invalidateConversationAnswers([row.capture_id]);
  if(!await this.valid(step))throw new ExecutionFailure('stale','input_changed');
 }
 async cancellation(id:string){return {canCancel:Boolean(await this.store.db.get("SELECT 1 FROM pipeline_work_queue WHERE item_id=$1 AND kind='perception_job' AND content_text IN ('waiting','running','blocked','failed')",[id])),wait:this.processing.imageProcessorWait(id)};}
 async cancel(id:string,releaseInput=true){if(!await this.owns(id))throw new StoreError('Image not found',404);if(await this.exclusion(id))return {state:'skipped'};for(const step of (await this.engine.list({operationId:'image:'+id,limit:100})).items)if(!['succeeded','superseded','cancelled'].includes(step.state))await this.engine.cancel(step.id);await this.store.db.run("UPDATE pipeline_work_queue SET content_text='cancelled',metadata_json=metadata_json||jsonb_build_object('error','cancelled') WHERE item_id=$1 AND kind='perception_job' AND content_text!='succeeded'",[id]);await this.projectFile((await this.row(id))!);if(releaseInput&&(await this.row(id))!.adapter==='mote.file-image')await this.processing.files.releaseSnapshotInput(id);return {state:'cancelled'};}
 async retry(id:string,recompute=true,confirmUnknown=false){
  return this.store.db.transaction(()=>this.retryImage(id,recompute,confirmUnknown,true));
 }
 private async retryImage(id:string,recompute:boolean,confirmUnknown:boolean,rememberIntent:boolean){
  const row=await this.row(id);if(!row||!await this.store.isCurrentEvidence(id))throw new StoreError('Image not found',404);
  if(await this.excludeMetadata(row))return {queued:false};
  const wait=this.processing.imageProcessorWait(id);if(wait==='running'||wait==='unknown'&&(!confirmUnknown||!this.processing.ownerCanConfirmUnknown(id,this.options.modelAuthority)))throw new StoreError('Previous image processing has not finished or its completion is unknown',409);if(confirmUnknown)await this.processing.confirmImageProcessorWait(id);
  const intentChanged=rememberIntent?await this.processing.rememberModelIntent(id,'image',this.options.modelAuthority):Boolean(await this.processing.modelIntent(id,'image'));
  const pinned=await this.pinnedUnderstanding(row);
  const nextScreenMode=row.adapter==='mote.capture-image'?resolveScreenImageProcessing(this.savedCapturePolicy,{platform:row.platform,appId:row.app_id}):null;
  const nextUnderstanding=row.adapter==='mote.capture-image'?Number(nextScreenMode==='ocr_and_vlm'&&this.settings().understandingEnabled):Number(this.settings().understandingEnabled);
  const currentRow={...row,policy_json:null,screen_mode:nextScreenMode,understanding_enabled:nextUnderstanding};let changed=false;const changedStages:string[]=[];
  try{
   const plan=this.recipe(currentRow),prior=(await this.engine.list({operationId:'image:'+id,limit:100})).items;
   const modelChanged=pinned!==undefined&&pinned!==(this.options.understanding?.selection(plan.binding.settings.analysisModel).fingerprint??'unconfigured');
   for(const stage of plan.steps){
    if(stage.kind==='ocr')continue;
    if(modelChanged||await asyncSome(prior,async step=>step.input.name===stage.name&&step.input.generation===row.generation&&step.input.fingerprint!==await this.fingerprint(currentRow,stage)))changedStages.push(stage.name);
   }
   changed=modelChanged||changedStages.length>0;
  }catch{changed=true;/* Retry may adopt a new policy even when the old service or recipe is unavailable. */}
  if(intentChanged){for(const step of (await this.engine.list({operationId:'image:'+id,limit:100})).items)if(['waiting','running','blocked'].includes(step.state))await this.engine.cancel(step.id);}else await this.cancel(id,false);
  await this.updateInput(id,{semantic_withdrawn:0,auto_eligible:1,generation:row.generation+Number(recompute||intentChanged||changed),reuse_allowed:Number(!recompute),policy_json:null,screen_mode:nextScreenMode,understanding_enabled:nextUnderstanding,ocr_policy:'explicit'});
  // Explicit completion grants a fresh budget to the unfinished current plan.
  // Successful OCR and superseded generations keep their existing receipts.
  if(!recompute&&!intentChanged&&!changed)for(const pending of await this.store.db.all("SELECT id FROM jobs WHERE operation_id=$1 AND active=true AND (input->>'generation')=$2 AND state='cancelled'",['image:'+id,row.generation]))await this.engine.retry(String(pending.id),true);
  await this.store.db.run("UPDATE pipeline_work_queue SET content_text='waiting',metadata_json=metadata_json||jsonb_build_object('attempts',0,'available_at',0,'error',NULL,'auto_eligible',1) WHERE item_id=$1 AND kind='perception_job' AND ($2=1 OR content_text!='succeeded' OR revision IN (SELECT jsonb_array_elements_text($3::jsonb)))",[id,Number(recompute),JSON.stringify(changedStages)]);return {queued:true};
 }
 async previewHistoricalOcr(raw:unknown={}){
  const query=historicalSchema.parse(raw),now=Date.now();for(const [token,entry] of this.previews)if(entry.expires<now)this.previews.delete(token);if(this.previews.size>=20)this.previews.delete(this.previews.keys().next().value!);
  const watermark=Number((await this.store.db.get("SELECT coalesce(max(work_seq),0) n FROM pipeline_work_queue WHERE kind='image_input'"))!.n),filter=this.historicalFilter(query),count=Number((await this.store.db.get(`SELECT count(*) n FROM pipeline_work_queue i JOIN items c ON c.id=i.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE i.kind='image_input' AND i.work_seq<=$1 ${filter.sql}`,[watermark,...filter.values]))!.n),token=randomUUID();
  this.previews.set(token,{query,watermark,expires:now+600000});return {token,count,bounded:false,mode:query.mode};
 }
 private historicalFilter(query:z.infer<typeof historicalSchema>){const values:(string|number)[]=[],clauses:string[]=['NOT c.privacy_excluded',visibleCaptureSql(this.store.db,'c')];if(query.after){clauses.push('c.occurred_at>=$'+(values.length+2));values.push(query.after);}if(query.before){clauses.push('c.occurred_at<$'+(values.length+2));values.push(query.before);}if(query.sourceId){clauses.push('i.revision=$'+(values.length+2));values.push(query.sourceId);}if(query.mode==='complete')clauses.push("(i.current=false OR NOT EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job') OR EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job' AND j.content_text!='succeeded'))");return {sql:clauses.length?'AND '+clauses.join(' AND '):'',values};}
 /** Freeze the confirmation's targets before the host opens its manual scope.
  * This returns IDs, never authority; background work cannot call it to grant work. */
 async historicalOcrTargets(raw:unknown):Promise<readonly string[]>{
  const {token}=z.object({token:z.string().uuid()}).strict().parse(raw),preview=this.previews.get(token);
  if(!preview||preview.expires<Date.now())throw new StoreError('Image preview expired; refresh before processing',409);
  if(!preview.captureIds){const filter=this.historicalFilter(preview.query);preview.captureIds=(await this.store.db.all(`SELECT i.item_id AS capture_id FROM pipeline_work_queue i JOIN items c ON c.id=i.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE i.kind='image_input' AND i.work_seq<=$1 ${filter.sql} ORDER BY i.work_seq`,[preview.watermark,...filter.values])).map(row=>String(row.capture_id));}
  return [...preview.captureIds];
 }
 async processHistoricalOcr(raw:unknown){
  const captureIds=await this.historicalOcrTargets(raw),{token}=z.object({token:z.string().uuid()}).strict().parse(raw),preview=this.previews.get(token),id=randomUUID(),db=this.store.db;
  await db.transaction(async tx=>{
   await lockEvidence(tx,['image:backfill:'+token]);
   if(!preview||this.previews.get(token)!==preview||preview.expires<Date.now())throw new StoreError('Image preview expired',409);
   if(await tx.get("SELECT 1 FROM pipeline_work_queue WHERE kind='image_backfill' AND content_text=$1",[token]))throw new StoreError('Image preview already applied',409);
   const items:{position:number;capture_id:string;intent_id:string|null}[]=[];
   for(const [position,captureId] of captureIds.entries()){
    if(!await this.store.isCurrentEvidence(captureId))continue;
    await this.processing.rememberModelIntent(captureId,'image',this.options.modelAuthority,Boolean(this.options.modelAuthority||this.processing.modelAuthorityEnabled()));
    const intent=await this.processing.modelIntent(captureId,'image');
    items.push({position:position+1,capture_id:captureId,intent_id:intent??null});
   }
   const nowIso=new Date().toISOString();
   await db.run("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES($1,$2,'image_backfill','waiting',$6,$3,true,$4,$5)",[`img_bf:${id}`,id,JSON.stringify({id,query:preview.query,watermark:captureIds.length,cursor:0,queued:0,state:'waiting',items}),nowIso,nowIso,token]);
   tx.afterCommit(()=>{this.previews.delete(token);});
  });
  return {queued:true,jobId:id};
 }
 private async backfillBatch(){
  return await this.store.db.transaction(async()=>{
  for(const rawBatch of await this.store.db.all("SELECT id,metadata_json::text FROM pipeline_work_queue WHERE kind='image_backfill' AND revision='waiting' ORDER BY work_seq LIMIT 1 FOR UPDATE SKIP LOCKED") as {id:string;metadata_json:string}[]){
   const batch=JSON.parse(rawBatch.metadata_json) as {id:string;query:unknown;watermark:number;cursor:number;queued:number;state:string;items:{position:number;capture_id:string;intent_id:string|null}[]};
   const query=historicalSchema.parse(batch.query),rows=batch.items.filter(item=>item.position>batch.cursor).slice(0,200),db=this.store.db;
   let queued=0;for(const item of rows){
    const id=String(item.capture_id);if(!await this.store.isCurrentEvidence(id)||await this.processing.modelIntent(id,'image')!==(item.intent_id===null?undefined:String(item.intent_id)))continue;
    try{if((await db.transaction(()=>this.retryImage(id,query.mode==='recompute',false,false))).queued)queued++;}catch(error){if(!(error instanceof StoreError&&error.statusCode===409))throw error;}
   }
   const nextState=rows.length<200?'succeeded':'waiting',nextBatch={...batch,cursor:rows.at(-1)?.position??batch.watermark,queued:batch.queued+queued,state:nextState};
   await db.run("UPDATE pipeline_work_queue SET revision=$1,metadata_json=$2,updated_at=$3 WHERE id=$4",[nextState,JSON.stringify(nextBatch),new Date().toISOString(),rawBatch.id]);
  }
  });
 }
 close(){return this.closing??=(async()=>{this.closed=true;this.processing.imageControl=undefined;await this.attachments.close();await Promise.all(this.unregister.splice(0).map(async dispose=>await dispose()));this.disposeInputs();await this.probe;})();}
}
