import {EXECUTION_POLICIES} from './execution-policy.js';
import {randomUUID} from 'node:crypto';
import {z} from 'zod';
import {AgentNotConfiguredError,AgentResponseError,AgentTimeoutError} from '@mote/agent';
import {ProviderFailure,captureOcrState,capturePolicySchema,defaultCapturePolicy,fileProcessingSchema,resolveScreenImageProcessing,sourceContextPins,transcriptSchema,unknownAttributionContext,type CapturePolicy,type CaptureRecord,type SourceContextDeclaration,type Transcript,type ProcessingService} from '@mote/shared';
import {hasMeaningfulAttribution} from '@mote/shared/fingerprints';
import {liveSourceContextPins} from './source-context-lineage.js';
import {EvidenceStore as Store,StoreError,sha256} from './evidence-store.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep} from './execution-engine.js';
import {FileProcessing} from './file-processing.js';
import {processorSettingsFingerprint,processorContract} from './file-configuration.js';
import {fileExtractionPrivacy} from './file-extraction-cache.js';
import type {AppliedFilePolicy} from './file-policy.js';
import {ImageInputRegistry,ImageAttachmentIntake,installImageInputs,installImageSchema,type ImageInputRow,type ImageOriginal} from './image-inputs.js';
import {DEFAULT_IMAGE_RECIPE,ImageInterpretationError,ImagePixelsNotInspectedError,ImageRegionOutOfBoundsError,imageInterpretationSchema,type ImageInterpretation} from './image-recipes.js';
import {retainErrorIdentity} from './execution-failures.js';
import {linkOperationParent} from './operation-projection.js';
import {imageOutput} from './evidence-image.js';
import {writeFileTranscriptChunks} from './file-transcript-chunks.js';
import {invalidateRetiredFileEvidence} from './evidence-dependencies.js';
import {onImageProductPublished,onImageProductRetired,recordActionChunkChangesForArtifacts,recordUpsertChange} from './retirement-hooks.js';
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
import {MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD,publishMobileLayoutOutputs} from './mobile-layout-parsers/outputs.js';
import {evaluateScreenshotOcrPolicy,findScreenshotTextCompanion,type ScreenshotOcrPolicyDecision} from './screenshot-ocr-policy.js';

const SCREENSHOT_OCR_COLD_STORE='screenshot_ocr_cold_store';

const settingsSchema=imageSettingsSchema;
export type ImageSettings=z.infer<typeof settingsSchema>;
export type ImageUnderstandingSelection={fingerprint:string;configured:boolean;receipt:Record<string,unknown>;connection?:ModelConnection};
export type ImageUnderstanding={
 selection(service?:ProcessingService):ImageUnderstandingSelection;
 run(input:{record:CaptureRecord;original:ImageOriginal;ocr?:Transcript;signal:AbortSignal;readImage(input:import('@mote/shared').ImageReadInput):Promise<import('@mote/shared').ImageReadResult>;operationId:string;service?:ProcessingService;selectionFingerprint?:string;sourceContextDependencies?:SourceContextDeclaration[];onReceipt?:(receipt:Record<string,unknown>)=>void;assertContextAuthority?:()=>void}):Promise<ImageInterpretation>;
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
  this.publishSettings();
  this.publishCapturePolicy(this.savedCapturePolicy);
  options.configService?.setHandler(perceptionConfigDomain,next=>{
   const value=next,previous=structuredClone(this.savedSettings);
   // Permissions must remain old while any domain awaits resource preparation.
   return {apply:()=>{},publish:()=>this.publishConfiguration(value),rollback:()=>this.publishConfiguration(previous),complete:()=>this.completeSettings(value)};
  });
  if(hasCapturePolicyDomain)options.configService?.setHandler(capturePolicyConfigDomain,next=>{
   const value=next,previous=structuredClone(this.savedCapturePolicy);
   return {apply:()=>{},publish:()=>this.publishCapturePolicy(value),rollback:()=>this.publishCapturePolicy(previous)};
  });
  this.engine=engine;this.inputs=processing.runtime.imageInputs;installImageSchema(store);
  this.disposeInputs=installImageInputs(store,processing.files,this.inputs);
  this.attachments=new ImageAttachmentIntake(store,processing.files);
  this.unregister.push(engine.register({kind:'images.excluded',pool:'images.excluded',concurrency:()=>1,policy:EXECUTION_POLICIES.deterministic,timeoutMs:300000,
   validate:step=>this.exclusion(String(step.input.captureId))===step.input.reason,
   admit:()=>new ExecutionFailure('blocked',APPLEDOUBLE_REASON),execute:async()=>{throw new ExecutionFailure('blocked',APPLEDOUBLE_REASON);},commit:()=>{},
  }));
  processing.imageControl=this;
  const materials=this.materials();if(materials){
   const unsubscribe=materials.invalidation.subscribe('itemUpdated',event=>{if(event.materialId&&event.cause!=='derived')this.invalidateAttribution(event.materialId);});
   this.unregister.push(async()=>{unsubscribe();});
  }
  for(const kind of ['ocr','understanding','derived'])this.unregister.push(engine.register({kind:'images.'+kind,pool:'images.'+kind,concurrency:()=>this.settings().concurrency,policy:kind==='ocr'?EXECUTION_POLICIES.localProcessing:kind==='understanding'?EXECUTION_POLICIES.modelCall:EXECUTION_POLICIES.deterministic,timeoutMs:()=>kind==='ocr'?this.processing.currentSettings().timeoutMs:kind==='derived'?900000:null,
   resourceKeys:step=>{const endpoint=this.processorEndpoint(step);return ['image-product:'+String(step.input.fingerprint),...(endpoint&&this.processorAdmission.resourceKey(endpoint)===this.processorAdmission.resourceKey(this.media.ocrEndpoint)?[this.processorAdmission.resourceKey(endpoint)]:[])];},validate:step=>this.valid(step),
   admit:step=>this.admit(step),execute:(step,signal)=>this.execute(step,signal),commit:(step,result)=>this.commit(step,result),project:step=>this.project(step),
   classify:classifyImageFailure,
  }));
 }
 owns(id:string){return Boolean(this.store.db.prepare("SELECT 1 FROM pipeline_work_queue WHERE id=? AND kind='image_input'").get(`img_in:${id}`));}
 mediaCallCurrent(call:MediaExecutionCall){const step=this.engine.get(call.stepId);return Boolean(step&&String(step.input.fingerprint)===call.generation&&this.valid(step));}
 modelConnections(){const connection=this.options.understanding?.selection().connection;return [...this.processing.modelConnections().filter(connection=>connection.id.endsWith(':image.http')),...(connection?[connection]:[])];}
 private row(id:string){
  const raw=this.store.db.prepare("SELECT metadata_json FROM pipeline_work_queue WHERE id=? AND kind='image_input'").get(`img_in:${id}`) as {metadata_json:string}|undefined;
  return raw?JSON.parse(raw.metadata_json) as ImageInputRow:undefined;
 }
 private updateInput(id:string,patch:Partial<ImageInputRow>){
  const current=this.row(id);if(!current)return;
  const next={...current,...patch};
  this.store.db.prepare("UPDATE pipeline_work_queue SET current=?,metadata_json=?,updated_at=? WHERE id=? AND kind='image_input'").run(next.auto_eligible,JSON.stringify(next),new Date().toISOString(),`img_in:${id}`);
 }
 private upsertJob(captureId:string,jobKind:string,state:string,error:string|null=null,createdAt=Date.now(),autoEligible=1,ignoreConflict=false){
  const nowIso=new Date().toISOString(),ts=String(createdAt).padStart(16,'0'),id=`pjob:${captureId}:${jobKind}`;
  if(ignoreConflict){
   this.store.db.prepare("INSERT OR IGNORE INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'perception_job',?,?,?,1,?,?)")
    .run(id,captureId,jobKind,state,JSON.stringify({error,attempts:0,available_at:0,requested:0,auto_eligible:autoEligible,created_at:createdAt}),ts,nowIso);
   return;
  }
  this.store.db.prepare(`INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
   VALUES(?,?,'perception_job',?,?,?,1,?,?)
   ON CONFLICT(id) DO UPDATE SET content_text=excluded.content_text,metadata_json=json_set(metadata_json,'$.error',json_extract(excluded.metadata_json,'$.error')),updated_at=excluded.updated_at`)
   .run(id,captureId,jobKind,state,JSON.stringify({error,attempts:0,available_at:0,requested:0,auto_eligible:autoEligible,created_at:createdAt}),ts,nowIso);
 }
 private getJob(captureId:string,jobKind:string):JobRow|undefined{
  const row=this.store.db.prepare("SELECT item_id AS capture_id,revision AS kind,content_text AS state,metadata_json FROM pipeline_work_queue WHERE id=? AND kind='perception_job'").get(`pjob:${captureId}:${jobKind}`) as {capture_id:string;kind:string;state:string;metadata_json:string}|undefined;
  if(!row)return undefined;
  const meta=JSON.parse(row.metadata_json) as {error?:string|null;attempts?:number;available_at?:number;auto_eligible?:number};
  return {capture_id:row.capture_id,kind:row.kind,state:row.state,error:meta.error??null,attempts:meta.attempts??0,available_at:meta.available_at??0,auto_eligible:meta.auto_eligible??1};
 }
 private exclusion(id:string){
  const input=this.row(id);if(!input?.hash)return undefined;
  const row=this.store.db.prepare("SELECT content_text AS reason FROM file_control_state WHERE id=? AND kind='image_exclusion' AND revision=?").get(`img_excl:${id}`,input.hash) as {reason:string}|undefined;
  return row?.reason;
 }
 /** Old imports and new synchronized files share this byte-format admission gate. */
 private excludeMetadata(row:ImageInputRow){
  if(this.exclusion(row.capture_id))return true;
  if(row.adapter!=='mote.file-image'||!row.hash)return false;
  const original=this.original(row);if(!original)return false;
  let prefix:Buffer=Buffer.alloc(0);
  for(const part of this.processing.files.processingBytes(row.capture_id)){prefix=part.subarray(0,4096);break;}
  if(!isAppleDouble(prefix,original.sizeBytes))return false;
  const db=this.store.db,own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
  try{
   const nowIso=new Date().toISOString();
   db.prepare("INSERT OR REPLACE INTO file_control_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'image_exclusion',?,?,'{}',1,?,?)").run(`img_excl:${row.capture_id}`,row.capture_id,row.hash,APPLEDOUBLE_REASON,nowIso,nowIso);
   // Retain failed attempts. Revoke unfinished leases before recording the
   // terminal exclusion as the only current operation membership.
   for(const step of this.engine.list({operationId:'image:'+row.capture_id,limit:100}).items)if(['waiting','running','blocked'].includes(step.state))this.engine.cancel(step.id,false);
   db.prepare('UPDATE jobs SET active=0 WHERE operation_id=? AND active=1').run('image:'+row.capture_id);
   linkOperationParent(this.store,'file:'+row.capture_id,'image:'+row.capture_id);
   this.engine.enqueue('image:'+row.capture_id,'images.excluded',{captureId:row.capture_id,hash:row.hash,reason:APPLEDOUBLE_REASON},{optional:true,generation:{slot:'exclusion',version:row.hash},initial:{state:'blocked',attempts:0,availableAt:0,error:APPLEDOUBLE_REASON}});
   this.updateInput(row.capture_id,{auto_eligible:0,understanding_enabled:0});
   this.upsertJob(row.capture_id,'ocr','skipped',APPLEDOUBLE_REASON);
   db.prepare("UPDATE pipeline_work_queue SET content_text='skipped',metadata_json=json_set(metadata_json,'$.error',?) WHERE item_id=? AND kind='perception_job'").run(APPLEDOUBLE_REASON,row.capture_id);
   if(db.prepare("UPDATE pipeline_work_queue SET revision='skipped',content_text='skipped',current=0,metadata_json=json_set(metadata_json,'$.stage','archive','$.error',?),updated_at=? WHERE id=? AND kind='file_job' AND revision IS NOT 'skipped'").run(APPLEDOUBLE_REASON,nowIso,'fj:'+row.capture_id).changes)recordUpsertChange(db,row.capture_id,nowIso);
   if(own)db.exec('COMMIT');return true;
  }catch(error){if(own){if(db.isTransaction){db.exec('ROLLBACK');}}throw error;}
 }
 private original(row:ImageInputRow){return this.inputs.get(row.adapter)?.resolve(row);}
 private binding(row:ImageInputRow){return this.processing.imageConfiguration(row.source_id,row.mime,row.override_id??undefined,row.policy_json?JSON.parse(row.policy_json):undefined);}
 private recipe(row:ImageInputRow){const binding=this.binding(row);return {...this.processing.runtime.imageRecipes.resolve(binding.applied.profile.imageRecipe??DEFAULT_IMAGE_RECIPE,Boolean(row.understanding_enabled&&this.settings().understandingEnabled)),binding};}
 settings():ImageSettings{
  const saved=this.savedSettings,applied=this.processing.imageDefault();
  const service=applied.services.find(s=>s.id===applied.profile.serviceId);
  return {...saved,ocrEndpoint:service?.endpoint??'',ocrProcessorId:applied.profile.processorId,profileId:applied.profile.id};
 }
 view(){return {...(this.options.configService?{revision:this.options.configService.revision}:{}),settings:this.settings(),recent:this.store.db.prepare("SELECT j.item_id AS id,j.revision AS kind,j.content_text AS state,json_extract(j.metadata_json,'$.error') AS error,i.current AS autoEligible FROM pipeline_work_queue j JOIN pipeline_work_queue i ON i.id='img_in:'||j.item_id AND i.kind='image_input' WHERE j.kind='perception_job' ORDER BY j.created_at DESC LIMIT 40").all(),jobs:this.store.db.prepare("SELECT j.revision AS kind,j.content_text AS state,i.current AS autoEligible,count(*) AS count FROM pipeline_work_queue j JOIN pipeline_work_queue i ON i.id='img_in:'||j.item_id AND i.kind='image_input' WHERE j.kind='perception_job' GROUP BY j.revision,j.content_text,i.current").all(),inputs:this.inputs.list(),recipes:this.processing.runtime.imageRecipes.list(),backfills:this.store.db.prepare("SELECT item_id AS id,revision AS state,CAST(json_extract(metadata_json,'$.queued') AS INTEGER) AS queued,CAST(json_extract(metadata_json,'$.cursor') AS INTEGER) AS cursor,CAST(json_extract(metadata_json,'$.watermark') AS INTEGER) AS watermark FROM pipeline_work_queue WHERE kind='image_backfill' ORDER BY rowid DESC LIMIT 20").all(),model:this.options.understanding?.selection(this.processing.imageConfiguration('', 'image/png').settings.analysisModel).receipt??null};}
 detail(id:string){
  const row=this.row(id);if(!row||!this.store.isCurrentEvidence(id))throw new StoreError('Image not found',404);
  const exists=(name:string)=>Boolean(this.store.db.prepare('SELECT 1 FROM sqlite_master WHERE name=?').get(name));
  const products=this.store.db.prepare("SELECT id,revision AS name,json_extract(metadata_json,'$.kind') AS kind,metadata_json AS json FROM item_outputs WHERE item_id=? AND kind='image_product' AND current=1").all(id).map(p=>{const value=JSON.parse(String(p.json));return {id:String(p.id),name:String(p.name),kind:String(p.kind),text:p.kind==='ocr'?transcriptSchema.parse(value.payload).segments.map(s=>s.text).join('\n'):String(value.payload.text),generatedAt:value.generatedAt,evidence:value.evidence,regions:value.payload.regions};});
  const jobs=this.store.db.prepare("SELECT revision AS name,content_text AS state,json_extract(metadata_json,'$.error') AS error,CAST(json_extract(metadata_json,'$.attempts') AS INTEGER) AS attempts FROM pipeline_work_queue WHERE item_id=? AND kind='perception_job'").all(id);
  const materials=exists('evidence_links')&&exists('material_state')?this.store.db.prepare(`SELECT DISTINCT h.item_id AS id,r.content_text AS state FROM evidence_links m JOIN material_state h ON h.id='mh:'||json_extract(m.metadata_json,'$.material_id') AND h.kind='material_head' AND h.revision=json_extract(m.metadata_json,'$.revision') LEFT JOIN pipeline_work_queue r ON r.id='mat_idx:'||h.item_id AND r.kind='material_index_request' WHERE m.owner_type='material_rev' AND m.target_type='capture' AND m.target_id=? AND h.current=1`).all('capture:'+id):[];
  const memory=exists('pipeline_work_queue')&&exists('memory_jobs')?materials.flatMap(m=>this.store.db.prepare("SELECT w.current AS auto_authorized,json_extract(w.metadata_json,'$.job_id') AS job_id,json_extract(w.metadata_json,'$.error') AS error,j.json FROM pipeline_work_queue w LEFT JOIN memory_jobs j ON j.id=json_extract(w.metadata_json,'$.job_id') WHERE w.kind='material_memory_request' AND w.item_id=?").all(m.id).map(w=>{const job=w.json?JSON.parse(String(w.json)):undefined;const superseded=job?.status==='superseded'||w.error==='memory_job_superseded'||w.error==='shadowed_duplicate';return {state:superseded?'superseded':job?.status??(w.auto_authorized?'waiting':'not_scheduled'),count:job?.memoryCount??job?.memoryIds?.length??0,error:superseded?null:w.error};})):[];
  let policy;try{policy=this.binding(row).applied;}catch{policy=row.policy_json?JSON.parse(row.policy_json):null;}
  return {id,exclusion:this.exclusion(id),wait:this.processing.imageProcessorWait(id),original:{state:this.original(row)?'ready':'unavailable',hash:row.hash,mimeType:row.mime},policy,automatic:Boolean(row.auto_eligible),understandingEnabled:Boolean(row.understanding_enabled&&this.settings().understandingEnabled),products,jobs,materials:materials.map(m=>({id:m.id,state:m.state??'pending'})),memory};
 }
 private publishSettings(){this.store.db.prepare("INSERT INTO runtime_state(key,value,updated_at) VALUES('perception-effective',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(JSON.stringify(this.savedSettings),new Date().toISOString());}
 private publishCapturePolicy(next:CapturePolicy){
  this.savedCapturePolicy=structuredClone(next);
  this.store.db.prepare("INSERT INTO runtime_state(key,value,updated_at) VALUES('capture-policy-effective',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at").run(JSON.stringify(this.savedCapturePolicy),new Date().toISOString());
 }
 private publishConfiguration(next:PerceptionConfiguration){
  this.savedSettings=structuredClone(next);this.publishSettings();
 }
 private completeSettings(next:PerceptionConfiguration){
  for(const row of this.store.db.prepare("SELECT id FROM jobs WHERE kind LIKE 'images.%' AND state IN ('waiting','running','blocked','failed')").all()){
   const step=this.engine.get(String(row.id));if(!step||step.kind==='images.excluded')continue;
   let external=false;
   if(step.kind==='images.ocr')try{const image=this.row(String(step.input.captureId));const endpoint=image&&this.binding(image).settings.imageEndpoint;external=Boolean(endpoint&&!['localhost','127.0.0.1','[::1]'].includes(new URL(endpoint).hostname));}catch{external=true;}
   if(!next.enabled||!next.allowExternalProcessing&&external||!this.valid(step))this.engine.cancel(step.id);
  }
 }
 configurationChanged(){this.completeSettings(this.savedSettings);}
 /** Freeze the intake model with the first admitted stage, including while OCR
  * is unfinished. Only a host-controlled explicit retry selects a new plan. */
 private pinnedUnderstanding(row:ImageInputRow):string|undefined {
  const pin=this.store.db.prepare(`SELECT json_extract(input,'$.understandingFingerprint') fingerprint FROM jobs
   WHERE operation_id=? AND active=1
   AND json_extract(input,'$.generation')=? AND json_extract(input,'$.understandingFingerprint') IS NOT NULL ORDER BY rowid LIMIT 1`).get('image:'+row.capture_id,row.generation);
  return pin?String(pin.fingerprint):undefined;
 }
 configure(raw:unknown){
  if(this.options.configService)throw new StoreError('Use the configuration transaction to save image settings',409);
  const previous=this.settings(),next=settingsSchema.parse(raw);
  if(next.profileId!==previous.profileId&&next.profileId)this.processing.configureImageDefault({profileId:next.profileId});
  else if(next.ocrEndpoint!==previous.ocrEndpoint||next.ocrProcessorId!==previous.ocrProcessorId)this.processing.configureImageDefault({endpoint:next.ocrEndpoint,processorId:next.ocrProcessorId});
  const {ocrEndpoint,ocrProcessorId,profileId,...saved}=next;this.publishConfiguration(saved);this.completeSettings(saved);return this.view();
 }
 async save(raw:unknown){
  if(!this.options.configService)return this.configure(raw);
  const input=z.object({revision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),settings:settingsSchema}).strict().parse(raw),next=input.settings,previous=this.settings();
  const {ocrEndpoint,ocrProcessorId,profileId,...saved}=next;
  const patches:Record<string,unknown>={perception:saved};
  if(next.profileId!==previous.profileId&&next.profileId)patches.processing=this.processing.imageDefaultDraft({profileId:next.profileId});
  else if(next.ocrEndpoint!==previous.ocrEndpoint||next.ocrProcessorId!==previous.ocrProcessorId)patches.processing=this.processing.imageDefaultDraft({endpoint:next.ocrEndpoint,processorId:next.ocrProcessorId});
  // Each candidate is complete. Replacement preserves explicit credential
  // deletion in the processing policy while committing both domains together.
  await this.options.configService.updateMany(patches,input.revision,true);return this.view();
 }
 private fingerprint(row:ImageInputRow,step:PlanStep,dependencyProducts=step.dependsOn.map(name=>this.product(row.capture_id,name)?.fingerprint??null)){
  const {binding,fingerprint:recipe}=this.recipe(row),settings=this.settings(),processor=this.processing.runtime.registry.get(binding.applied.profile.processorId);
  const model=step.kind==='ocr'?null:this.options.understanding?.selection(binding.settings.analysisModel).fingerprint??'unconfigured';
  const record=this.store.evidence([row.capture_id])[0];
  const attribution=step.kind==='ocr'?undefined:this.materials()?.contextForEvidence(record);
  const meaningful=hasMeaningfulAttribution(attribution);
  // Truly unknown/default context retains the pre-attribution cache identity.
  // Declaration and correction versions (including cleared values) fence ABA.
  const privacy=this.inputPrivacy(row);
  const context=step.kind==='ocr'&&privacy?.reusable&&processor.reuseByContent===true&&this.processing.runtime.imageRecipes.get(step.stage).reuseByContent===true?null:{...this.context(record),...(meaningful?{attributionContext:attribution}:{})};
  return sha256(JSON.stringify([row.hash,row.mime,processorContract(processor),processor.output?this.processing.runtime.outputs.list():null,processorSettingsFingerprint(processor,binding.settings,binding.applied.profile.parameters),settings.providerRevision,
   binding.settings.imageEndpoint===this.media.ocrEndpoint?MEDIA_CATALOG.ocr.version:'',step.stage,step.kind==='ocr'?null:recipe,dependencyProducts,model,context,...(step.kind==='ocr'?[privacy?.fingerprint]:[])]));
 }
 private materials(){return this.options.materials??this.processing.files.sources.pipelines?.materials;}
 /** Context correction retires interpretations, keeps reusable OCR, and waits
  * for an explicit historical retry instead of billing on a changed context. */
 private invalidateAttribution(materialId:string){
  const members=this.store.db.prepare("SELECT DISTINCT m.target_id AS ref FROM material_state h JOIN evidence_links m ON m.owner_type='material_rev' AND m.owner_id=h.item_id||'@'||h.revision WHERE h.id=? AND h.kind='material_head'").all('mh:'+materialId);
  for(const member of members){const ref=String(member.ref);if(ref.startsWith('capture:'))this.invalidateImageAttribution(ref.slice(8));}
 }
 private invalidateImageAttribution(id:string){
  if(!this.owns(id))return;
  const db=this.store.db,row=this.row(id)!,semanticNames=new Set<string>(),ocrNames=new Set<string>();
  // This durable authority does not depend on installed recipe capabilities.
  // Reinstalling a missing stage cannot grant historical model work.
  this.updateInput(id,{semantic_withdrawn:1});
  try{for(const stage of this.recipe(row).steps){
   if(stage.kind!=='ocr')semanticNames.add(stage.name);else ocrNames.add(stage.name);
   this.upsertJob(id,stage.name,stage.kind==='ocr'?'waiting':'cancelled',stage.kind==='ocr'?null:'attribution_context_changed',Date.now(),1,true);
  }}catch{/* Missing recipes remain unavailable; durable metadata still revokes known semantic steps. */}
  for(const product of db.prepare("SELECT revision AS name FROM item_outputs WHERE item_id=? AND kind='image_product' AND json_extract(metadata_json,'$.kind')!='ocr' AND current=1").all(id))semanticNames.add(String(product.name));
  for(const raw of db.prepare("SELECT id FROM jobs WHERE operation_id=? AND kind IN ('images.understanding','images.derived')").all('image:'+id)){
   const step=this.engine.get(String(raw.id))!;semanticNames.add(String(step.input.name));
   if(!['succeeded','cancelled','superseded'].includes(step.state)){
    // Cancellation is part of the correction transaction. Immediate local abort
    // would survive rollback and turn a failed correction into another paid retry.
    this.engine.cancel(step.id,false);
   }
  }
  if(db.prepare("UPDATE item_outputs SET current=0 WHERE item_id=? AND kind='image_product' AND json_extract(metadata_json,'$.kind')!='ocr' AND current=1").run(id).changes)onImageProductRetired(db,id);
  for(const name of semanticNames)if(!ocrNames.has(name))db.prepare("UPDATE pipeline_work_queue SET content_text='cancelled',metadata_json=json_set(metadata_json,'$.error','attribution_context_changed') WHERE id=? AND kind='perception_job'").run(`pjob:${id}:${name}`);
  this.projectFile(row);
 }
 private context(record:CaptureRecord){return {id:record.id,source:record.source,capturedAt:record.capturedAt,appName:record.appName,title:record.windowTitle,sourceVersion:record.provenance?{sourceId:record.provenance.sourceId,revision:record.provenance.revision,document:{contentRole:record.provenance.document?.contentRole,timeBasis:record.provenance.document?.timeBasis,recordedAt:record.provenance.document?.recordedAt,attachmentOf:record.provenance.document?.attachmentOf}}:undefined};}
 private product(id:string,name:string){return this.store.db.prepare("SELECT id,item_id AS capture_id,revision AS name,json_extract(metadata_json,'$.kind') AS kind,content_text AS fingerprint,metadata_json AS json,current FROM item_outputs WHERE item_id=? AND kind='image_product' AND revision=? AND current=1 ORDER BY rowid DESC LIMIT 1").get(id,name);}
 private inputPrivacy(row:ImageInputRow){
  if(!this.store.isCurrentEvidence(row.capture_id)||row.adapter==='mote.file-image'&&this.processing.files.readableFile(row.capture_id)!==row.capture_id)return;
  return fileExtractionPrivacy(this.processing.files,row.capture_id);
 }
 private semanticWithdrawn(id:string){return Boolean(this.row(id)?.semantic_withdrawn);}
 /** Automatic screen OCR routing: system/sensitive surfaces, client OCR and
 * dense accessibility text already covering the page keep the image cold. */
 private screenshotOcrPolicy(row:ImageInputRow):ScreenshotOcrPolicyDecision{
  const capture=this.store.db.prepare('SELECT device_id,occurred_at,payload_json FROM items WHERE id=?').get(row.capture_id) as {device_id:string|null;occurred_at:string;payload_json:string}|undefined;
  let payload:{platform?:string;appId?:string;appName?:string;windowTitle?:string;ocrText?:string;metadata?:{activityName?:string}}={};
  try{payload=capture?JSON.parse(capture.payload_json):{};}catch{/* An unreadable payload keeps the default OCR path. */}
  const companion=capture?.device_id?findScreenshotTextCompanion(this.store.db,{deviceId:capture.device_id,appId:row.app_id||payload.appId||'',capturedAt:capture.occurred_at,excludeId:row.capture_id}):null;
  return evaluateScreenshotOcrPolicy({platform:row.platform||payload.platform,appId:row.app_id||payload.appId,appName:payload.appName,windowTitle:payload.windowTitle,activityName:payload.metadata?.activityName,clientOcrText:payload.ocrText,companion});
 }
 private valid(step:ExecutionStep){
  if(this.closed||this.exclusion(String(step.input.captureId)))return false;if(step.kind!=='images.ocr'&&this.semanticWithdrawn(String(step.input.captureId)))return false;const row=this.row(String(step.input.captureId));if(!row||row.hash!==step.input.hash||row.generation!==step.input.generation||step.input.ownerIntentId!==this.processing.modelIntent(row.capture_id,'image')||!this.store.isCurrentEvidence(row.capture_id))return false;
  try{const plan=this.recipe(row),stage=plan.steps.find(s=>s.name===step.input.name);return Boolean(this.inputPrivacy(row)&&stage&&this.fingerprint(row,stage)===step.input.fingerprint&&this.inputs.get(row.adapter)?.version===step.input.adapterVersion);}catch{return false;}
 }
 private processorEndpoint(step:ExecutionStep){
  if(step.kind!=='images.ocr')return;const row=this.row(String(step.input.captureId));if(!row)return;const plan=this.recipe(row),processor=this.processing.runtime.registry.get(plan.binding.applied.profile.processorId),endpoint=plan.binding.settings.imageEndpoint;
  return processor.serviceKind==='image'&&isLoopback(endpoint)?endpoint:undefined;
 }
 private admit(step:ExecutionStep){
  const row=this.row(String(step.input.captureId))!,settings=this.settings();
  if(!settings.enabled||!this.binding(row).settings.enabled)return new ExecutionFailure('blocked','processing_disabled');
  if(!this.original(row))return new ExecutionFailure('blocked',row.adapter==='mote.file-image'&&this.processing.files.detail(row.capture_id,false).item.layer==='snapshot'?'snapshot_input_expired':'original_missing');
  const plan=this.recipe(row),stage=plan.steps.find(s=>s.name===step.input.name)!;
  if(stage.kind==='ocr'){
   const url=plan.binding.settings.imageEndpoint;
   const processor=this.processing.runtime.registry.get(plan.binding.applied.profile.processorId);
   if(this.processing.imageProcessorWait(row.capture_id,'image-product:'+String(step.input.fingerprint)))return new ExecutionFailure('blocked','processor_still_running');
   if(processor.stage!=='extract'||!processor.mediaTypes.some(t=>t.endsWith('/')?row.mime.startsWith(t):t===row.mime||t.endsWith('/*')&&row.mime.startsWith(t.slice(0,-1))))return new ExecutionFailure('blocked','unsupported_format');
   if(processor.serviceKind&&!url)return new ExecutionFailure('blocked','provider_not_configured');
   if(url&&!settings.allowExternalProcessing&&!['localhost','127.0.0.1','[::1]'].includes(new URL(url).hostname))return new ExecutionFailure('blocked','external_processing_disabled');
   const endpoint=this.processorEndpoint(step);if(endpoint)try{this.processorAdmission.check(endpoint);}catch(error){if(error instanceof ProviderFailure)return new ExecutionFailure('waiting',error.details.code,error.details.retryAfterMs);throw error;}
   if(url===this.media.ocrEndpoint&&this.options.mediaAssets){if(!this.options.mediaAssets.ready('ocr'))return new ExecutionFailure('blocked','model_missing');if(!this.workerReady)return new ExecutionFailure('waiting','ocr_worker_unavailable',5000);}
  }else if(stage.kind==='understanding'&&!this.options.understanding?.selection(plan.binding.settings.analysisModel).configured)return new ExecutionFailure('blocked','model_unconfigured');
 }
 private project(step:ExecutionStep){
  const row=this.row(String(step.input.captureId));if(!row||row.generation!==step.input.generation)return;
  const state=step.state==='waiting'&&step.error==='image_processing_failed'?'failed':step.state;
  this.store.db.prepare("UPDATE pipeline_work_queue SET content_text=?,metadata_json=json_set(metadata_json,'$.attempts',?,'$.available_at',?,'$.error',?) WHERE id=? AND kind='perception_job'").run(state,step.attempts,step.availableAt,step.error??null,`pjob:${row.capture_id}:${String(step.input.name)}`);
  this.projectFile(row);
 }
 private projectFile(row:ImageInputRow){
  if(row.adapter!=='mote.file-image'||this.exclusion(row.capture_id))return;
  const jobs=this.store.db.prepare("SELECT revision AS kind,content_text AS state,json_extract(metadata_json,'$.error') AS error FROM pipeline_work_queue WHERE item_id=? AND kind='perception_job'").all(row.capture_id),ocr=jobs.find(j=>j.kind==='ocr');
  const state=jobs.some(j=>j.state==='running')?'running':jobs.some(j=>j.state==='failed')?'failed':jobs.some(j=>j.state==='blocked')?'blocked':jobs.some(j=>j.state==='waiting')?'waiting':jobs.length&&jobs.every(j=>['succeeded','cancelled'].includes(String(j.state)))?(jobs.some(j=>j.error==='cancelled')?'cancelled':'succeeded'):'waiting';
  const error=jobs.find(j=>j.error)?.error??null;
  const priorState=this.store.db.prepare("SELECT revision AS state FROM pipeline_work_queue WHERE id=? AND kind='file_job'").get('fj:'+row.capture_id)?.state;
  this.store.db.prepare("UPDATE pipeline_work_queue SET revision=?,content_text='blocked',metadata_json=json_set(metadata_json,'$.stage',?,'$.error',?),updated_at=? WHERE id=? AND kind='file_job'").run(state,ocr?.state==='succeeded'?'understanding':'ocr',error,new Date().toISOString(),'fj:'+row.capture_id);
  if(priorState!==undefined&&priorState!==state)recordUpsertChange(this.store.db,row.capture_id);
  // Physical asset removal cannot roll back with a correction or executor
  // transaction. The next prepare pass releases committed terminal inputs.
  if(state==='succeeded'&&!this.store.db.isTransaction)this.processing.files.releaseSnapshotInput(row.capture_id);
 }
 private releaseCompletedSnapshotInputs(){
  if(this.store.db.isTransaction)return;
  const rows=this.store.db.prepare("SELECT s.item_id AS capture_id FROM file_control_state s JOIN pipeline_work_queue i ON i.id='img_in:'||s.item_id AND i.kind='image_input' JOIN pipeline_work_queue j ON j.id='fj:'||s.item_id AND j.kind='file_job' WHERE s.kind='file_snapshot_input' AND j.revision='succeeded'").all();
  for(const row of rows)this.processing.files.releaseSnapshotInput(String(row.capture_id));
 }
 private async refreshWorker(){
  if(this.probe)return this.probe;
  this.probe=(async()=>{
   const token=this.media.workerToken;
   const check=async()=>{if(!token)return false;const url=new URL(this.media.ocrEndpoint);url.pathname='/health';try{const value=await requestLocalJson(url,{headers:{Authorization:`Bearer ${token}`},signal:AbortSignal.timeout(1200),limit:4096,requireOfflineExecution:false}) as {ocr?:boolean};return value.ocr===true;}catch{return false;}};
   this.workerReady=await (this.options.probeOcr??check)().catch(()=>false);this.checkedAt=Date.now();
   if(this.workerReady&&!this.closed)for(const job of this.store.db.prepare("SELECT id FROM jobs WHERE kind='images.ocr' AND error='ocr_worker_unavailable' AND state='waiting'").all())this.engine.retry(String(job.id),false);
  })().finally(()=>{this.probe=undefined;});return this.probe;
 }
 private hasOcrProbeWork(){
  const db=this.store.db;
  if(db.prepare("SELECT 1 FROM jobs WHERE kind='images.ocr' AND error='ocr_worker_unavailable' AND state='waiting' LIMIT 1").get())return true;
  return Boolean(db.prepare(`SELECT 1 FROM pipeline_work_queue i WHERE i.kind='image_input' AND i.current=1 AND (
    NOT EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job')
    OR EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job' AND j.content_text IN ('waiting','blocked','failed','superseded') AND coalesce(CAST(json_extract(j.metadata_json,'$.attempts') AS INTEGER),0)<4)) LIMIT 1`).get());
 }
 /** Stop admitting newly discovered image work; accepted steps may still drain. */
 quiesce(){this.quiescing=true;}
 prepare(){
  if(this.closed||this.quiescing)return [];
  this.releaseCompletedSnapshotInputs();
  if(Date.now()-this.checkedAt>=5000&&this.hasOcrProbeWork())void this.refreshWorker();
  void this.attachments.prepare();this.backfillBatch();
  const ids:string[]=[],db=this.store.db;
  const candidates=db.prepare(`SELECT i.rowid position,i.metadata_json FROM pipeline_work_queue i WHERE i.kind='image_input' AND i.current=1 AND (
    NOT EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job')
    OR EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job' AND j.content_text IN ('waiting','blocked','failed','superseded') AND coalesce(CAST(json_extract(j.metadata_json,'$.attempts') AS INTEGER),0)<4 AND coalesce(CAST(json_extract(j.metadata_json,'$.available_at') AS INTEGER),0)<=?)) AND i.rowid>? ORDER BY i.rowid LIMIT 200`);
  let rows=candidates.all(Date.now(),this.prepareCursor);
  if(!rows.length&&this.prepareCursor){this.prepareCursor=0;rows=candidates.all(Date.now(),0);}
  for(const raw of rows){
   this.prepareCursor=Number(raw.position);
   let row=JSON.parse(String(raw.metadata_json)) as ImageInputRow;
   if(!this.inputPrivacy(row))continue;
   try{
    if(this.excludeMetadata(row))continue;
    if(!row.policy_json){const selected=this.binding(row).applied;this.updateInput(row.capture_id,{policy_json:JSON.stringify(selected)});row={...row,policy_json:JSON.stringify(selected)};}
    if(row.adapter==='mote.capture-image'&&row.screen_mode==='archive'){
     this.upsertJob(row.capture_id,'ocr','cancelled','policy_archive_only');
     continue;
    }
    const binding=this.binding(row);
    if(binding.applied.profile.processorId==='archive'){
     this.upsertJob(row.capture_id,'ocr','succeeded',null);
     const nowIso=new Date().toISOString();
     if(db.prepare("UPDATE pipeline_work_queue SET revision='succeeded',content_text='blocked',metadata_json=json_set(metadata_json,'$.stage','archive','$.error',NULL,'$.policy_json',?),updated_at=? WHERE id=? AND kind='file_job' AND revision IS NOT 'succeeded'").run(row.policy_json,nowIso,'fj:'+row.capture_id).changes)recordUpsertChange(db,row.capture_id);
     else db.prepare("UPDATE pipeline_work_queue SET content_text='blocked',metadata_json=json_set(metadata_json,'$.stage','archive','$.error',NULL,'$.policy_json',?),updated_at=? WHERE id=? AND kind='file_job'").run(row.policy_json,nowIso,'fj:'+row.capture_id);continue;
    }
    const plan=this.recipe(row);
    const currentUnderstanding=this.options.understanding?.selection(binding.settings.analysisModel).fingerprint??'unconfigured';
    const understandingFingerprint=this.pinnedUnderstanding(row)??currentUnderstanding;
    for(const obsolete of db.prepare("SELECT revision AS kind FROM pipeline_work_queue WHERE item_id=? AND kind='perception_job'").all(row.capture_id))if(!plan.steps.some(s=>s.name===obsolete.kind))db.prepare("UPDATE pipeline_work_queue SET content_text='cancelled',metadata_json=json_set(metadata_json,'$.error','not_scheduled') WHERE id=? AND kind='perception_job'").run(`pjob:${row.capture_id}:${String(obsolete.kind)}`);
    for(const stage of plan.steps){
     if(stage.kind==='ocr'&&row.adapter==='mote.capture-image'&&row.generation===0){
      const captureRow=db.prepare('SELECT payload_json AS json FROM items WHERE id=? AND fingerprint IS NOT NULL AND deleted_at IS NULL').get(row.capture_id);
      const captureJson=captureRow?JSON.parse(String(captureRow.json)):undefined;
      if(captureJson&&captureOcrState(captureJson).status==='completed'){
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
       const existing=this.product(row.capture_id,stage.name);
       const existingInput=existing?(()=>{try{return JSON.parse(String(existing.json)).input;}catch{return undefined;}})():undefined;
       const productCurrent=Boolean(existing&&existing.fingerprint===clientFingerprint&&existingInput?.captureId===row.capture_id&&existingInput?.hash===row.hash&&existingInput?.revision===row.revision&&existingInput?.mimeType===row.mime);
       if(!productCurrent){
        const productId=randomUUID(),generatedAt=captureJson.ocr?.updatedAt??new Date().toISOString();
        const json=JSON.stringify({payload:transcript,kind:'ocr',source:'client',generatedAt,input:{captureId:row.capture_id,hash:row.hash,mimeType:row.mime,revision:row.revision}});
        const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
        try{
         const nowIso=new Date().toISOString();
         if(db.prepare("UPDATE item_outputs SET current=0 WHERE item_id=? AND kind='image_product' AND revision=? AND current=1").run(row.capture_id,stage.name).changes)onImageProductRetired(db,row.capture_id,nowIso);
         db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'image_product',?,?,?,1,?,?)").run(productId,row.capture_id,stage.name,clientFingerprint,json,nowIso,nowIso);
         onImageProductPublished(db,row.capture_id,nowIso);
         this.store.savePerception(row.capture_id,'ocr',{id:randomUUID(),fingerprint:clientFingerprint,text:canonicalText,transcript,inputHash:row.hash,engine:'client',engineVersion:'2',configRevision:this.settings().providerRevision,generatedAt},false);
         this.store.invalidateConversationAnswers([row.capture_id]);
         this.upsertJob(row.capture_id,stage.name,'succeeded',null);
         db.prepare('INSERT INTO changes(id,operation,changed_at) VALUES(?,?,?)').run(row.capture_id,'upsert',new Date().toISOString());
         if(own)db.exec('COMMIT');
        }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
       }else{
        this.upsertJob(row.capture_id,stage.name,'succeeded',null);
       }
       continue;
      }
      if(stage.kind==='ocr'&&row.adapter==='mote.capture-image'&&row.screen_mode!=='ocr_and_vlm'&&row.ocr_policy!=='explicit'){
       const decision=row.ocr_policy?null:this.screenshotOcrPolicy(row);
       if(decision)this.updateInput(row.capture_id,{ocr_policy:decision.priority});
       if(row.ocr_policy==='cold_store'||decision?.shouldRunOcr===false){
        for(const planned of plan.steps)this.upsertJob(row.capture_id,planned.name,'cancelled',SCREENSHOT_OCR_COLD_STORE);
        break;
       }
      }
     }
     if(stage.kind!=='ocr'&&this.semanticWithdrawn(row.capture_id)){this.upsertJob(row.capture_id,stage.name,'cancelled','attribution_context_changed');continue;}
     this.upsertJob(row.capture_id,stage.name,'waiting',null,Date.now(),1,true);
     const job=this.getJob(row.capture_id,stage.name)!;
     if(['succeeded','cancelled'].includes(job.state)||job.attempts>=4||job.available_at>Date.now())continue;
     if(stage.kind!=='ocr'&&understandingFingerprint!==currentUnderstanding){
      for(const prior of this.engine.list({operationId:'image:'+row.capture_id,limit:100}).items)if(prior.kind!=='images.ocr'&&prior.input.generation===row.generation&&!['succeeded','cancelled','superseded'].includes(prior.state))this.engine.cancel(prior.id,true,'input_changed');
      db.prepare("UPDATE pipeline_work_queue SET content_text='cancelled',metadata_json=json_set(metadata_json,'$.error','input_changed') WHERE id=? AND kind='perception_job'").run(`pjob:${row.capture_id}:${stage.name}`);continue;
     }
     if(!settingsSchema.parse(this.settings()).enabled){db.prepare("UPDATE pipeline_work_queue SET content_text='blocked',metadata_json=json_set(metadata_json,'$.error','processing_disabled') WHERE id=? AND kind='perception_job'").run(`pjob:${row.capture_id}:${stage.name}`);continue;}
     if(!stage.dependsOn.every(name=>{const dependency=this.getJob(row.capture_id,name);return dependency?.state==='succeeded'||stage.optionalDependencies?.includes(name)&&['blocked','failed','cancelled'].includes(String(dependency?.state));})){db.prepare("UPDATE pipeline_work_queue SET content_text='blocked',metadata_json=json_set(metadata_json,'$.error','dependency_failed') WHERE id=? AND kind='perception_job'").run(`pjob:${row.capture_id}:${stage.name}`);continue;}
     const fingerprint=this.fingerprint(row,stage),ownerIntentId=this.processing.modelIntent(row.capture_id,'image'),input={captureId:row.capture_id,...(ownerIntentId?{ownerIntentId}:{}),hash:row.hash,name:stage.name,generation:row.generation,fingerprint,understandingFingerprint,adapterVersion:this.inputs.get(row.adapter)?.version??'',stage:stage.stage};
     // Existing admitted tasks also retain their original full input fingerprint.
     // A changed configuration is not permission to enqueue replacement work.
     const prior=this.engine.list({operationId:'image:'+row.capture_id,limit:100}).items.find(s=>s.input.name===stage.name&&s.input.generation===row.generation);
     // An optional OCR dependency can become available after transport recovery.
     // That completes the same fixed plan; it does not select another model.
     if(stage.kind!=='ocr'&&prior&&prior.input.fingerprint!==fingerprint&&prior.input.fingerprint!==this.fingerprint(row,stage,stage.dependsOn.map(()=>null))){this.engine.cancel(prior.id,true,'input_changed');continue;}
     linkOperationParent(this.store,(row.adapter==='mote.file-image'?'file:':'capture:')+row.capture_id,'image:'+row.capture_id);
     const stepId=this.engine.enqueue('image:'+row.capture_id,'images.'+stage.kind,input,{generation:{slot:stage.name,version:sha256(JSON.stringify([row.generation,fingerprint]))}}),step=this.engine.get(stepId)!;
     if(['blocked','superseded','cancelled'].includes(step.state)&&this.valid(step)&&!this.admit(step))this.engine.retry(stepId,false);
     ids.push(stepId);
    }
    this.projectFile(row);
   }catch{this.upsertJob(row.capture_id,'ocr','blocked','processor_unavailable');this.projectFile(row);}
  }
  return ids;
 }
 async tick(){await this.attachments.prepare();if(this.hasOcrProbeWork())await this.refreshWorker();for(let i=0;i<32;i++){const ids=this.prepare();if(!ids.length)break;const before=ids.map(id=>this.engine.get(id)?.state);await this.engine.drain(ids);if(ids.every((id,index)=>this.engine.get(id)?.state===before[index]))break;}}
 private async execute(step:ExecutionStep,signal:AbortSignal){
  const row=this.row(String(step.input.captureId))!,plan=this.recipe(row),stage=plan.steps.find(s=>s.name===step.input.name)!;
  if(stage.kind!=='ocr'&&stage.kind!=='understanding')return this.executeAuthorized(step,signal,()=>signal.throwIfAborted());
  const processor=this.processing.runtime.registry.get(plan.binding.applied.profile.processorId),connection=stage.kind==='ocr'?this.processing.mediaConnection(processor,plan.binding.applied,plan.binding.settings):this.options.understanding?.selection(plan.binding.settings.analysisModel).connection;
  return this.processing.runModelStage({operationId:step.operationId,captureId:row.capture_id,stage:stage.kind==='ocr'?'ocr':'image-understanding',connection,ownerIntentId:this.processing.modelIntent(row.capture_id,'image')},signal,(authorizedSignal,assertCurrent)=>this.executeAuthorized(step,authorizedSignal,assertCurrent),this.options.modelAuthority);
 }
 private cachedOutput(step:ExecutionStep,row:ImageInputRow){
  if(!row.reuse_allowed)return;
  const target=this.inputPrivacy(row);if(!target)return;
  const candidates=this.store.db.prepare(`SELECT p.item_id AS capture_id,p.metadata_json AS json,json_extract(p.metadata_json,'$.kind') AS kind FROM item_outputs p
   JOIN pipeline_work_queue j ON j.id='pjob:'||p.item_id||':'||p.revision AND j.kind='perception_job' AND j.content_text='succeeded'
   WHERE p.kind='image_product' AND p.content_text=? AND p.current=1 AND (json_extract(p.metadata_json,'$.kind')='ocr' OR p.item_id=?)`).iterate(String(step.input.fingerprint),row.capture_id);
  for(const cached of candidates){
   const origin=this.row(String(cached.capture_id));if(!origin)continue;
   const privacy=this.inputPrivacy(origin);if(!privacy||privacy.fingerprint!==target.fingerprint||cached.capture_id!==row.capture_id&&(!privacy.reusable||!target.reusable))continue;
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
 private async executeAuthorized(step:ExecutionStep,signal:AbortSignal,assertCurrent:()=>void){
  const fence=String(this.store.db.prepare('SELECT fence FROM jobs WHERE id=?').get(step.id)?.fence??'');
  const row=this.row(String(step.input.captureId))!,original=this.original(row)!;
  signal.throwIfAborted();assertCurrent();const cached=this.cachedOutput(step,row);if(cached)return cached;
  const plan=this.recipe(row),stage=this.processing.runtime.imageRecipes.get(step.input.stage as {id:string;version:string}),rawRecord=this.store.evidence([row.capture_id])[0];
  const record={...rawRecord,attributionContext:this.materials()?.contextForEvidence(rawRecord)??unknownAttributionContext()};
  const dependencies=Object.fromEntries(plan.steps.find(s=>s.name===step.input.name)!.dependsOn.map(name=>{
   const product=this.product(row.capture_id,name);
   if(product)return [name,JSON.parse(String(product.json)).payload];
   if(name==='ocr'&&rawRecord?.ocr?.status==='completed'){
    const text=rawRecord.ocrText?.trim()??'';
    return [name,{durationMs:0,coverage:'full',segments:text?[{startMs:0,endMs:0,text}]:[]} satisfies Transcript];
   }
   return [name,undefined];
  }));
  let model:Record<string,unknown>|undefined;
  const guardedOriginal=()=>({async *[Symbol.asyncIterator](){const iterator=original.read()[Symbol.asyncIterator]();try{for(;;){signal.throwIfAborted();assertCurrent();const next=await iterator.next();if(next.done)return;signal.throwIfAborted();assertCurrent();yield next.value;}}finally{await iterator.return?.();}}});
  const readImage=async(input:Omit<import('@mote/shared').ImageReadInput,'id'>)=>{signal.throwIfAborted();assertCurrent();const bytes:Buffer[]=[];for await(const part of guardedOriginal())bytes.push(part);return imageOutput(Buffer.concat(bytes),original.mimeType,{...input,id:row.capture_id},()=>this.valid(step));};
  const payload=await stage.run({record,hash:original.hash,mimeType:original.mimeType,dependencies,signal,readImage,
   ocr:async()=>{const processor=this.processing.runtime.registry.get(plan.binding.applied.profile.processorId),endpoint=this.processorEndpoint(step),run=()=>this.processing.runImageProcessor(row.capture_id,'image-product:'+String(step.input.fingerprint),signal,request=>processor.process({file:{id:record.id,title:record.windowTitle||record.appName||'Image',mimeType:original.mimeType,sizeBytes:original.sizeBytes},parameters:effectiveProcessorParameters(processor,plan.binding.applied.profile.parameters),settings:plan.binding.settings,maxAudioMs:0,signal,request,authorizeModel:assertCurrent,readOriginal:guardedOriginal}),processor.id==='image.http'?{step,generation:String(step.input.fingerprint),endpoint:plan.binding.settings.imageEndpoint,apiKey:plan.binding.settings.apiKey??'',assert:()=>{signal.throwIfAborted();if(!this.valid(step)||!this.engine.isCurrentGrant(step.id,fence))throw new ExecutionFailure('stale','input_changed');}}:undefined);const raw=await(endpoint?this.processorAdmission.run(endpoint,run):run());return processor.output?this.processing.runtime.outputs.decode(processor.output,raw).transcript:transcriptSchema.parse(raw);},
   understand:async()=>{if(!this.options.understanding)throw new ExecutionFailure('blocked','model_unconfigured');const sourceContextDependencies=liveSourceContextPins(this.processing.files.sources.contexts,sourceContextPins(record.attributionContext));return this.options.understanding.run({record,original,ocr:dependencies.ocr as Transcript|undefined,signal,readImage:input=>readImage(input),selectionFingerprint:typeof step.input.understandingFingerprint==='string'?step.input.understandingFingerprint:undefined,sourceContextDependencies,onReceipt:receipt=>{model=receipt;},assertContextAuthority:()=>{signal.throwIfAborted();assertCurrent();if(!this.valid(step)||!this.engine.isCurrentGrant(step.id,fence))throw new ProviderFailure({category:'permanent',code:'context_evidence_restricted'});},operationId:step.operationId,service:plan.binding.settings.analysisModel});},
  });
  signal.throwIfAborted();assertCurrent();
  if(stage.kind==='ocr'){const transcript=transcriptSchema.parse(payload);if(transcript.durationMs!==0||transcript.segments.map(s=>s.text).join('\n').length>100000)throw new StoreError('Invalid image OCR output',422);return {payload:transcript,kind:'ocr'};}
  const interpretation=imageInterpretationSchema.parse(payload),metadata=await readImage({view:'metadata'}),imageView=metadata.imageView!;
  if(interpretation.regions.some(r=>r.x+r.width>imageView.original.width||r.y+r.height>imageView.original.height))throw new ImageRegionOutOfBoundsError();
  return {payload:interpretation,kind:stage.kind,evidence:{ref:'capture:'+row.capture_id,revision:row.revision,original:imageView.original,coordinateSpace:imageView.coordinateSpace},model:stage.kind==='understanding'?model??this.options.understanding?.selection(plan.binding.settings.analysisModel).receipt:undefined};
 }
 private commit(step:ExecutionStep,raw:unknown){
  const row=this.row(String(step.input.captureId))!,result=raw as {payload:unknown;kind:string;[key:string]:unknown},db=this.store.db,id=randomUUID();
  // Reused products retain the computation receipt but bind to this independent
  // source observation. No context-sensitive product is shared by bytes alone.
  const nowIso=new Date().toISOString();
  const json=JSON.stringify({...result,generatedAt:nowIso,input:{captureId:row.capture_id,hash:row.hash,mimeType:row.mime,revision:row.revision}});
  if(db.prepare("UPDATE item_outputs SET current=0 WHERE item_id=? AND kind='image_product' AND revision=? AND current=1").run(row.capture_id,String(step.input.name)).changes)onImageProductRetired(db,row.capture_id,nowIso);
  db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'image_product',?,?,?,1,?,?)").run(id,row.capture_id,String(step.input.name),String(step.input.fingerprint),json,nowIso,nowIso);
  onImageProductPublished(db,row.capture_id,nowIso);
  this.processing.completeMediaStep(step.id);
  if(result.kind==='ocr'){
   const transcript=transcriptSchema.parse(result.payload),rawText=transcript.segments.map(s=>s.text).join('\n');
   const record=this.store.evidence([row.capture_id])[0],layoutInput=record?captureLayoutInput(record,transcript):undefined;
   const layoutResult=layoutInput?defaultAppLayoutParserRegistry.parse(layoutInput):undefined;
   const layout=layoutInput&&layoutResult?publishMobileLayoutOutputs(db,row.capture_id,layoutInput,layoutResult,nowIso,row.adapter==='mote.capture-image'):undefined;
   const text=layoutResult&&layoutResult.confidence>=MOBILE_STRUCTURED_CONFIDENCE_THRESHOLD&&layout?.structuredText?[rawText,layout.structuredText].filter(Boolean).join('\n'):rawText;
   if(row.adapter==='mote.capture-image')this.store.savePerception(row.capture_id,'ocr',{id:randomUUID(),fingerprint:String(step.input.fingerprint),text,transcript,inputHash:row.hash,engine:this.binding(row).applied.profile.processorId,engineVersion:this.processing.runtime.registry.get(this.binding(row).applied.profile.processorId).version,configRevision:this.settings().providerRevision,generatedAt:new Date().toISOString()},false);
   else if(row.adapter==='mote.file-image'){
    const retiredArtifacts=(db.prepare("SELECT id FROM item_outputs WHERE item_id=? AND kind='file_artifact' AND revision='image-text' AND current=1").all(row.capture_id) as {id:string}[]).map(r=>r.id);
    db.prepare("UPDATE item_outputs SET current=0 WHERE item_id=? AND kind='file_artifact' AND revision='image-text'").run(row.capture_id);
    if(retiredArtifacts.length)recordActionChunkChangesForArtifacts(db,retiredArtifacts);
    const artifactId=randomUUID();db.prepare("INSERT INTO item_outputs(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'file_artifact','image-text',?,?,1,?,?)").run(artifactId,row.capture_id,String(step.input.fingerprint),JSON.stringify({transcript,complete:transcript.coverage!=='partial',coverage:transcript.coverage??'full',imageProductId:id,reuse:result.reuse,empty:transcript.segments.length===0}),nowIso,nowIso);
    recordUpsertChange(db,row.capture_id,nowIso);
    writeFileTranscriptChunks(this.store,row.capture_id,artifactId,transcript,{kind:'image-text'});invalidateRetiredFileEvidence(this.store,row.capture_id);
    db.prepare("UPDATE pipeline_work_queue SET metadata_json=json_set(metadata_json,'$.policy_json',?,'$.config_revision',?),updated_at=? WHERE id=? AND kind='file_job'").run(row.policy_json,String(step.input.fingerprint),nowIso,'fj:'+row.capture_id);
    if(this.processing.files.detail(row.capture_id,false).item.layer==='snapshot'){this.processing.files.saveSnapshotText(row.capture_id,rawText);this.processing.files.publishSnapshotIndex(row.capture_id,rawText.length,rawText.length,this.binding(row).applied.profile.processorId,transcript.coverage==='partial',transcript.warnings);}
   }
  }
  this.store.invalidateConversationAnswers([row.capture_id]);
 }
 cancellation(id:string){return {canCancel:Boolean(this.store.db.prepare("SELECT 1 FROM pipeline_work_queue WHERE item_id=? AND kind='perception_job' AND content_text IN ('waiting','running','blocked','failed')").get(id)),wait:this.processing.imageProcessorWait(id)};}
 cancel(id:string,releaseInput=true){if(!this.owns(id))throw new StoreError('Image not found',404);if(this.exclusion(id))return {state:'skipped'};for(const step of this.engine.list({operationId:'image:'+id,limit:100}).items)if(!['succeeded','superseded','cancelled'].includes(step.state))this.engine.cancel(step.id);this.store.db.prepare("UPDATE pipeline_work_queue SET content_text='cancelled',metadata_json=json_set(metadata_json,'$.error','cancelled') WHERE item_id=? AND kind='perception_job' AND content_text!='succeeded'").run(id);this.projectFile(this.row(id)!);if(releaseInput&&this.row(id)!.adapter==='mote.file-image')this.processing.files.releaseSnapshotInput(id);return {state:'cancelled'};}
 retry(id:string,recompute=true,confirmUnknown=false){return this.retryImage(id,recompute,confirmUnknown,true);}
 private retryImage(id:string,recompute:boolean,confirmUnknown:boolean,rememberIntent:boolean){
  const row=this.row(id);if(!row||!this.store.isCurrentEvidence(id))throw new StoreError('Image not found',404);
  if(this.excludeMetadata(row))return {queued:false};
  const wait=this.processing.imageProcessorWait(id);if(wait==='running'||wait==='unknown'&&(!confirmUnknown||!this.processing.ownerCanConfirmUnknown(id,this.options.modelAuthority)))throw new StoreError('Previous image processing has not finished or its completion is unknown',409);if(confirmUnknown)this.processing.clearImageProcessorWait(id);
  const intentChanged=rememberIntent?this.processing.rememberModelIntent(id,'image',this.options.modelAuthority):Boolean(this.processing.modelIntent(id,'image'));
  const pinned=this.pinnedUnderstanding(row);
  const nextScreenMode=row.adapter==='mote.capture-image'?resolveScreenImageProcessing(this.savedCapturePolicy,{platform:row.platform,appId:row.app_id}):null;
  const nextUnderstanding=row.adapter==='mote.capture-image'?Number(nextScreenMode==='ocr_and_vlm'&&this.settings().understandingEnabled):Number(this.settings().understandingEnabled);
  const currentRow={...row,policy_json:null,screen_mode:nextScreenMode,understanding_enabled:nextUnderstanding};let changed=false;const changedStages:string[]=[];
  try{
   const plan=this.recipe(currentRow),prior=this.engine.list({operationId:'image:'+id,limit:100}).items;
   const modelChanged=pinned!==undefined&&pinned!==(this.options.understanding?.selection(plan.binding.settings.analysisModel).fingerprint??'unconfigured');
   for(const stage of plan.steps){
    if(stage.kind==='ocr')continue;
    if(modelChanged||prior.some(step=>step.input.name===stage.name&&step.input.generation===row.generation&&step.input.fingerprint!==this.fingerprint(currentRow,stage)))changedStages.push(stage.name);
   }
   changed=modelChanged||changedStages.length>0;
  }catch{changed=true;/* Retry may adopt a new policy even when the old service or recipe is unavailable. */}
  if(intentChanged){for(const step of this.engine.list({operationId:'image:'+id,limit:100}).items)if(['waiting','running','blocked'].includes(step.state))this.engine.cancel(step.id);}else this.cancel(id,false);
  this.updateInput(id,{semantic_withdrawn:0,auto_eligible:1,generation:row.generation+Number(recompute||intentChanged||changed),reuse_allowed:Number(!recompute),policy_json:null,screen_mode:nextScreenMode,understanding_enabled:nextUnderstanding,ocr_policy:'explicit'});
  // Explicit completion grants a fresh budget to the unfinished current plan.
  // Successful OCR and superseded generations keep their existing receipts.
  if(!recompute&&!intentChanged&&!changed)for(const pending of this.store.db.prepare("SELECT id FROM jobs WHERE operation_id=? AND active=1 AND json_extract(input,'$.generation')=? AND state='cancelled'").all('image:'+id,row.generation))this.engine.retry(String(pending.id),true);
  this.store.db.prepare("UPDATE pipeline_work_queue SET content_text='waiting',metadata_json=json_set(metadata_json,'$.attempts',0,'$.available_at',0,'$.error',NULL,'$.auto_eligible',1) WHERE item_id=? AND kind='perception_job' AND (?=1 OR content_text!='succeeded' OR revision IN (SELECT value FROM json_each(?)))").run(id,Number(recompute),JSON.stringify(changedStages));return {queued:true};
 }
 previewHistoricalOcr(raw:unknown={}){
  const query=historicalSchema.parse(raw),now=Date.now();for(const [token,entry] of this.previews)if(entry.expires<now)this.previews.delete(token);if(this.previews.size>=20)this.previews.delete(this.previews.keys().next().value!);
  const watermark=Number(this.store.db.prepare("SELECT coalesce(max(rowid),0) n FROM pipeline_work_queue WHERE kind='image_input'").get()!.n),filter=this.historicalFilter(query),count=Number(this.store.db.prepare(`SELECT count(*) n FROM pipeline_work_queue i JOIN items c ON c.id=i.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE i.kind='image_input' AND i.rowid<=? ${filter.sql}`).get(watermark,...filter.values)!.n),token=randomUUID();
  this.previews.set(token,{query,watermark,expires:now+600000});return {token,count,bounded:false,mode:query.mode};
 }
 private historicalFilter(query:z.infer<typeof historicalSchema>){const values:(string|number)[]=[],clauses:string[]=[];if(query.after){clauses.push('c.occurred_at>=?');values.push(query.after);}if(query.before){clauses.push('c.occurred_at<?');values.push(query.before);}if(query.sourceId){clauses.push('i.revision=?');values.push(query.sourceId);}if(query.mode==='complete')clauses.push("(i.current=0 OR NOT EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job') OR EXISTS(SELECT 1 FROM pipeline_work_queue j WHERE j.item_id=i.item_id AND j.kind='perception_job' AND j.content_text!='succeeded'))");return {sql:clauses.length?'AND '+clauses.join(' AND '):'',values};}
 /** Freeze the confirmation's targets before the host opens its manual scope.
  * This returns IDs, never authority; background work cannot call it to grant work. */
 historicalOcrTargets(raw:unknown):readonly string[]{
  const {token}=z.object({token:z.string().uuid()}).strict().parse(raw),preview=this.previews.get(token);
  if(!preview||preview.expires<Date.now())throw new StoreError('Image preview expired; refresh before processing',409);
  if(!preview.captureIds){const filter=this.historicalFilter(preview.query);preview.captureIds=this.store.db.prepare(`SELECT i.item_id AS capture_id FROM pipeline_work_queue i JOIN items c ON c.id=i.item_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL WHERE i.kind='image_input' AND i.rowid<=? ${filter.sql} ORDER BY i.rowid`).all(preview.watermark,...filter.values).map(row=>String(row.capture_id));}
  return [...preview.captureIds];
 }
 processHistoricalOcr(raw:unknown){
  const captureIds=this.historicalOcrTargets(raw),{token}=z.object({token:z.string().uuid()}).strict().parse(raw),preview=this.previews.get(token)!,id=randomUUID(),db=this.store.db;
  const own=!db.isTransaction;if(own)db.exec('BEGIN IMMEDIATE');
  try{
   const items:{position:number;capture_id:string;intent_id:string|null}[]=[];
   for(const [position,captureId] of captureIds.entries()){
    if(!this.store.isCurrentEvidence(captureId))continue;
    this.processing.rememberModelIntent(captureId,'image',this.options.modelAuthority,Boolean(this.options.modelAuthority||this.processing.modelAuthorityEnabled()));
    const intent=this.processing.modelIntent(captureId,'image');
    items.push({position:position+1,capture_id:captureId,intent_id:intent??null});
   }
   const nowIso=new Date().toISOString();
   db.prepare("INSERT INTO pipeline_work_queue(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at) VALUES(?,?,'image_backfill','waiting','',?,1,?,?)")
    .run(`img_bf:${id}`,id,JSON.stringify({id,query:preview.query,watermark:captureIds.length,cursor:0,queued:0,state:'waiting',items}),nowIso,nowIso);
   if(own)db.exec('COMMIT');
  }catch(error){if(own&&db.isTransaction)db.exec('ROLLBACK');throw error;}
  this.previews.delete(token);return {queued:true,jobId:id};
 }
 private backfillBatch(){
  for(const rawBatch of this.store.db.prepare("SELECT id,metadata_json FROM pipeline_work_queue WHERE kind='image_backfill' AND revision='waiting' ORDER BY rowid LIMIT 1").all() as {id:string;metadata_json:string}[]){
   const batch=JSON.parse(rawBatch.metadata_json) as {id:string;query:unknown;watermark:number;cursor:number;queued:number;state:string;items:{position:number;capture_id:string;intent_id:string|null}[]};
   const query=historicalSchema.parse(batch.query),rows=batch.items.filter(item=>item.position>batch.cursor).slice(0,200),db=this.store.db;
   db.exec('BEGIN IMMEDIATE');try{let queued=0;for(const item of rows){
    const id=String(item.capture_id);if(!this.store.isCurrentEvidence(id)||this.processing.modelIntent(id,'image')!==(item.intent_id===null?undefined:String(item.intent_id)))continue;
    try{if(this.retryImage(id,query.mode==='recompute',false,false).queued)queued++;}catch(error){if(!(error instanceof StoreError&&error.statusCode===409))throw error;}
   }
   const nextState=rows.length<200?'succeeded':'waiting',nextBatch={...batch,cursor:rows.at(-1)?.position??batch.watermark,queued:batch.queued+queued,state:nextState};
   db.prepare("UPDATE pipeline_work_queue SET revision=?,metadata_json=?,updated_at=? WHERE id=?").run(nextState,JSON.stringify(nextBatch),new Date().toISOString(),rawBatch.id);db.exec('COMMIT');}catch(error){if(db.isTransaction){db.exec('ROLLBACK');}throw error;}
  }
 }
 close(){return this.closing??=(async()=>{this.closed=true;this.processing.imageControl=undefined;await this.attachments.close();await Promise.all(this.unregister.splice(0).map(dispose=>dispose()));this.disposeInputs();await this.probe;})();}
}
