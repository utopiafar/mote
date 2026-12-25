import {isAbsentSource} from '../sources.js';
import {asyncMap} from '../async-collections.js';
import {scheduler} from '../scheduler.js';
import {EXECUTION_POLICIES} from '../execution-policy.js';
import {recordingResources,type RecordingContext} from './recording-context.js';
import {z} from 'zod';
import {StoreError} from '../evidence-store.js';
import {createHash,randomUUID} from 'node:crypto';
import type {Transcript} from '@mote/shared';
import {recordingSelectionSchema,type RecordingSelection,type RecordingStatus} from './recording-contract.js';
import {ExecutionEngine,ExecutionFailure,type ExecutionStep,type ExecutionGrant} from '../execution-engine.js';
import {PrivateFile} from './private-file.js';
import {ConnectorError,type ConnectorContext} from './types.js';
import type {RecordingAuthorizationPort} from '../plugins/recording-authorization.js';

const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
export interface RecordingAccount {id:string;name?:string;profile?:string}
export interface RecordingMetadata {id:string;title:string;createdAt?:string;recordedAt?:string;durationMs:number;uri?:string}
export interface RecordingProvider {
 id:string;version:string;authorization?:RecordingAuthorizationPort;
 account(signal?:AbortSignal):Promise<RecordingAccount>;
 discover(account:RecordingAccount,range:{start:string;end:string;cursor?:string},signal:AbortSignal):Promise<{ids:string[];next?:string}>;
 metadata(account:RecordingAccount,id:string,signal:AbortSignal):Promise<RecordingMetadata>;
 transcript(account:RecordingAccount,metadata:RecordingMetadata,signal:AbortSignal):Promise<{rawText:string;transcript:Transcript|null;formatError?:'recording_transcript_format_unsupported'|'recording_timeline_invalid'}>;
 media(account:RecordingAccount,metadata:RecordingMetadata,signal:AbortSignal):Promise<{mimeType:string;bytes:Buffer}>;
 close?():Promise<void>;
}
export type RecordingBindingGrant={signal:AbortSignal;assertCurrent:()=>void};
type Saved={version:1;account?:RecordingAccount;selection:RecordingSelection;epoch:string};
const savedSchema=z.object({version:z.literal(1),account:z.object({id:z.string().min(1).max(1000),name:z.string().max(500).optional(),profile:z.string().max(300).optional()}).strict().optional(),selection:recordingSelectionSchema,epoch:z.string().uuid()}).strict();
const defaults=():RecordingSelection=>({enabled:false,start:new Date(Date.now()-30*86400000).toISOString(),autoSync:true,backupAudio:true});
const phases=['discover','metadata','transcript','media'] as const;
type Phase=typeof phases[number];
const recordingMetadata=z.object({
 id:z.string(),title:z.string(),durationMs:z.number().nonnegative(),
 createdAt:z.string().optional(),recordedAt:z.string().optional(),uri:z.string().optional(),
});
const transcriptReceipt=z.union([
 z.object({id:z.string(),empty:z.literal(true),fileId:z.string(),metadata:recordingMetadata,observedAt:z.string()}),
 z.object({id:z.string(),captureId:z.string()}),
]);

/** Shared durable synchronization. Providers supply transport and decoding;
 * receipts, publication, recovery and cancellation remain host services. */
class RecordingRuntime {
 private saved:Saved={version:1,selection:defaults(),epoch:randomUUID()};
 private readonly file:PrivateFile<Saved>;
 private readonly execution:RecordingContext['engine'];
 private disposers:(()=>Promise<void>)[]=[];
 private timer?:()=>void;
 private initialized=false;private syncIntervalMs?:number;
 private closed=false;private closePromise?:Promise<void>;private tasks=new Set<Promise<unknown>>();
 private error?:string;private bindingRevision=0;private bindingController=new AbortController();private bindingMutations:Promise<unknown>=Promise.resolve();
 constructor(private ctx:RecordingContext,readonly provider:RecordingProvider){
  this.file=new PrivateFile(ctx.directory,`${provider.id}-recordings.json`);
  this.execution=ctx.engine;
 }
 private sourceId(){return this.saved.account?`${this.provider.id}-recordings-${hash(this.saved.account.id).slice(0,24)}`:undefined;}
 private kind(phase:Phase){return `recording.${this.provider.id}.${phase}`;}
 private async valid(step:ExecutionStep){
  const bound=this.saved,id=this.sourceId();
  if(this.closed||!id||!bound.selection.enabled||step.input.epoch!==bound.epoch||
     step.input.providerVersion!==this.provider.version||step.input.account!==hash(bound.account?.id))return false;
  const source=await this.ctx.sources.getSource(id);
  return source.enabled&&!this.closed&&this.saved===bound;
 }
 private async authorize(step:ExecutionStep,grant:ExecutionGrant){if(this.closed)throw new ExecutionFailure('stale','recording_binding_changed');await grant.assert();if(!await this.valid(step))throw new ExecutionFailure('stale','recording_binding_changed');}
 async init(){
  if(this.closed)throw new ConnectorError('connector_closed',503);
  const value=await this.file.read();if(this.closed)throw new ConnectorError('connector_closed',503);if(value)this.saved=savedSchema.parse(value);
  if(this.saved.account)await this.registerSource();
  for(const phase of phases)this.disposers.push(this.execution.register({kind:this.kind(phase),pool:`recording.${phase}`,concurrency:()=>phase==='media'?1:2,
   policy:EXECUTION_POLICIES.networkAcquisition,timeoutMs:null,
   validate:async step=>await this.valid(step),resourceKeys:step=>[`recording:${this.provider.id}:${step.input.account}:${step.input.id??'discovery'}:${phase}`],
   execute:(step,signal,grant)=>{
    const task=(async()=>{
     const started=Date.now();this.observe(phase,'started',step);
     try{signal.throwIfAborted();await this.authorize(step,grant);const current=await this.provider.account(signal);signal.throwIfAborted();await this.authorize(step,grant);if(current.id!==this.saved.account!.id)throw new ExecutionFailure('blocked','recording_account_changed');
      const result=await this.execute(phase,step,signal,grant);this.observe(phase,'completed',step,{durationMs:Date.now()-started});return result;
     }catch(e){this.observe(phase,'failed',step,{durationMs:Date.now()-started});throw e;}
    })();
    this.tasks.add(task);void task.finally(()=>this.tasks.delete(task)).catch(()=>{});return task;
   },commit:async (step,result)=>await this.commit(phase,step,result),
   // Vendor throttling uses the existing finite acquisition budget. Keep its
   // code distinct from the engine's unbounded capacity-admission waits.
   classify:error=>error instanceof ExecutionFailure?error:error instanceof z.ZodError?new ExecutionFailure('permanent','recording_contract_invalid'):error instanceof StoreError&&[400,409,410,413].includes(error.statusCode)?new ExecutionFailure('blocked','recording_archive_rejected'):error instanceof ConnectorError&&error.code==='lark_rate_limited'?new ExecutionFailure('transient','recording_rate_limited',60000):error instanceof ConnectorError&&['lark_operation_timeout','dingtalk_operation_timeout'].includes(error.code)?new ExecutionFailure('transient','provider_timeout'):error instanceof ConnectorError&&error.code==='recording_transcript_not_ready'?new ExecutionFailure('transient','recording_transcript_not_ready'):error instanceof ConnectorError&&['lark_permission_required','lark_not_connected','lark_not_configured','lark_cli_missing','dingtalk_cli_missing','dingtalk_not_connected','dingtalk_permission_required'].includes(error.code)?new ExecutionFailure('blocked','recording_authorization_required'):
    new ExecutionFailure('permanent','recording_provider_failed'),
  }));
  this.initialized=true;this.configureSyncInterval(this.ctx.syncIntervalMs??300000);
  void this.execution.tick();
 }
 configureSyncInterval(intervalMs:number){
  // This wake also drives durable retries; retain the existing five-minute ceiling.
  const interval=Math.max(1000,Math.min(intervalMs,300000));
  if(this.timer&&this.syncIntervalMs===interval)return;
  this.timer?.();this.timer=undefined;this.syncIntervalMs=interval;
  if(!this.initialized||this.closed)return;
  this.timer=scheduler.register(`connector.recordings.${this.provider.id}`,interval,()=>{return this.tick().catch(()=>{this.error='recording_sync_failed';});});
 }
 private observe(phase:Phase|'decode'|'publish',state:'started'|'completed'|'failed',step:ExecutionStep,extra:{count?:number;bytes?:number;durationMs?:number}={}){
  this.ctx.diagnostics?.record(`source.${state}`,{operation:`recording_${phase}`,attempt:step.attempts,...extra},state==='failed'?'warn':'info');
 }
 private async registerSource(enable?:boolean){const id=this.sourceId()!;await this.ctx.sources.register({id,name:`${this.provider.id} recordings`,kind:`${this.provider.id}.recordings`,deviceId:id,platform:'import',retention:'archive',enabled:enable??this.saved.selection.enabled});const accountName=this.saved.account?.name?.trim().slice(0,200).trim();await this.ctx.sources.updateOwnerAccount(id,accountName?{provider:this.provider.id,name:accountName}:undefined);if(enable!==undefined)await this.ctx.sources.update(id,{enabled:enable});await this.ctx.configureDefaults(id,enable);}

 private serialBinding<T>(work:()=>Promise<T>):Promise<T>{const pending=this.bindingMutations.catch(()=>{}).then(work);this.bindingMutations=pending;return pending;}
 private bindingGrant(external?:RecordingBindingGrant){const revision=this.bindingRevision;return ()=>{if(this.closed||revision!==this.bindingRevision)throw new ConnectorError('recording_binding_changed',409);external?.signal.throwIfAborted();external?.assertCurrent();};}
 private async saveBinding(next:Saved,assertCurrent:()=>void){
  const prior=this.saved,revision=this.bindingRevision;assertCurrent();
  try{await this.file.write(next);assertCurrent();const priorSource=this.sourceId();if(priorSource)await this.ctx.sources.update(priorSource,{enabled:false});assertCurrent();this.saved=next;if(next.account)await this.registerSource(next.selection.enabled);assertCurrent();}
  catch(error){
   const failedSource=this.sourceId();this.saved=prior;
   const priorSource=this.sourceId(),errors:unknown[]=[];
   // Registration can fail before a source exists. A failed pause on a real
   // source must be reported even if restoring the private binding succeeds.
   for(const id of new Set([failedSource,priorSource]))if(id){
    try{await this.ctx.sources.update(id,{enabled:false});}
    catch(cause){if(!isAbsentSource(cause))errors.push(cause);}
   }
   const restored=errors.length?{...prior,selection:{...prior.selection,enabled:false}}:prior;
   this.saved=restored;
   try{await this.file.write(restored);}catch{this.closed=true;this.bindingController.abort();await this.cancel();await this.file.clear();throw new ConnectorError('recording_binding_write_failed',503);}
   if(errors.length)throw new AggregateError([error,...errors],'Recording binding rollback failed');
   if(!this.closed&&revision===this.bindingRevision&&priorSource)await this.ctx.sources.update(priorSource,{enabled:prior.selection.enabled});
   throw error;
  }
 }

 connect(grant?:RecordingBindingGrant){const assertCurrent=this.bindingGrant(grant),signal=grant?AbortSignal.any([grant.signal,this.bindingController.signal]):this.bindingController.signal;return this.serialBinding(async()=>{assertCurrent();const account=await this.provider.account(signal);assertCurrent();
  await this.cancel();const changed=this.saved.account?.id!==account.id;
  await this.saveBinding({...this.saved,account,selection:{...this.saved.selection,...(changed?{enabled:false}:{})},epoch:randomUUID()},assertCurrent);assertCurrent();this.error=undefined;return await this.status();});}
 select(raw:unknown){const selection=recordingSelectionSchema.parse(raw),assertCurrent=this.bindingGrant();return this.serialBinding(async()=>{assertCurrent();if(!this.saved.account)throw new ConnectorError('recording_not_connected');
  if(Math.ceil((Date.parse(selection.end??new Date().toISOString())-Date.parse(selection.start))/(27*86400000))>240)throw new ConnectorError('recording_range_limit');
  await this.cancel();await this.saveBinding({...this.saved,selection,epoch:randomUUID()},assertCurrent);if(selection.enabled)await this.sync();return await this.status();});}
 private async cancel(){for(const phase of phases)await this.execution.cancelKind(this.kind(phase));}
 async retireAuthorization(grant:RecordingBindingGrant){this.bindingRevision++;this.bindingController.abort();this.bindingController=new AbortController();const assertCurrent=this.bindingGrant(grant);return this.serialBinding(async()=>{await this.cancel();assertCurrent();await this.saveBinding({...this.saved,selection:{...this.saved.selection,enabled:false},epoch:randomUUID()},assertCurrent);});}
 async disconnect(){this.bindingRevision++;this.bindingController.abort();this.bindingController=new AbortController();const assertCurrent=this.bindingGrant();return this.serialBinding(async()=>{await this.cancel();assertCurrent();await this.saveBinding({...this.saved,account:undefined,selection:{...this.saved.selection,enabled:false},epoch:randomUUID()},assertCurrent);return await this.status();});}
 private async enqueue(phase:Phase,operationId:string,input:Record<string,unknown>){const bound={...input,epoch:this.saved.epoch,account:hash(this.saved.account!.id),providerVersion:this.provider.version};
  // A failed media backup is one durable work item across discovery rounds.
  // Do not multiply blocked downloads or reset their retry budget every poll.
  if(phase==='media'){
   // Reuse earlier transcript-dependent receipts too; upgrading must not multiply failed backups.
   const prior=await this.ctx.work.mediaAttempt(this.kind(phase),bound.epoch,bound.account,bound.providerVersion,String(input.id));
   if(prior)return await this.execution.get(prior);
  }
  if(phase==='transcript'){
   const prior=await this.ctx.work.transcriptAttempt(this.kind(phase),bound.epoch,String(input.id));
   if(prior)return await this.execution.get(prior);
  }
  return await this.execution.enqueue(operationId,this.kind(phase),bound,phase==='media'?{id:hash([this.kind(phase),bound])}:{});}
 async sync(full=true){if(this.closed)throw new ConnectorError('connector_closed',503);if(!this.saved.account||!this.saved.selection.enabled)throw new ConnectorError('recording_not_connected');
  const existing=await this.ctx.work.activeDiscovery(this.kind('discover'),this.saved.epoch);if(existing)return await this.status();
  // A settled discover failure must not retire autoSync. Resume that same
  // window on the next wake; a fresh poll would multiply full-range work.
  let resumed=false;for(const id of await this.ctx.work.failedDiscoveries(this.kind('discover'),this.saved.epoch)){const step=await this.execution.get(id);if(step&&await this.valid(step)){await this.execution.retry(id,true);resumed=true;}}
  if(resumed){void this.execution.tick();return await this.status();}
  const end=this.saved.selection.end??new Date().toISOString();const cursor=await this.ctx.state.cursor(this.sourceId()!,this.saved.epoch);
  const isFull=full||!cursor||Date.now()-Number(cursor.full_at)>86400000;
  const start=isFull?this.saved.selection.start:new Date(Math.max(Date.parse(this.saved.selection.start),Date.parse(String(cursor!.scanned_until))-7*86400000)).toISOString();
  if(Math.max(1,Math.ceil((Date.parse(end)-Date.parse(start))/(27*86400000)))>240)throw new ConnectorError('recording_range_limit');
  const operation='recording-sync:'+randomUUID();
  // Search APIs have bounded windows. Persist every window before starting IO.
  let from=Date.parse(start);const until=Date.parse(end);let windows=0;
  while(from<=until){if(++windows>240)throw new ConnectorError('recording_range_limit');const to=Math.min(until,from+27*86400000);
   await this.enqueue('discover',operation,{start:new Date(from).toISOString(),end:new Date(to).toISOString(),page:0,runEnd:end,runFull:isFull});if(to===until)break;from=to;}
  void this.execution.tick();return await this.status();
 }
 async tick(){if(this.closed)return;if(this.saved.account&&this.saved.selection.enabled&&this.saved.selection.autoSync){try{await this.sync(false);}catch{this.error='recording_sync_failed';}}await this.execution.tick();}
 async drain(){for(let n=0;n<100;n++){if(this.closed)return;const steps=await this.ctx.work.dueSteps(phases.map(p=>this.kind(p)),Date.now());if(!steps.length)return;await this.execution.drain(steps);}}
 private async execute(phase:Phase,step:ExecutionStep,signal:AbortSignal,grant:ExecutionGrant):Promise<unknown>{
  const account=this.saved.account!,input=step.input,sourceId=this.sourceId()!,authorize=async ()=>{signal.throwIfAborted();await this.authorize(step,grant);};
  if(phase==='discover'){const page=await this.provider.discover(account,{start:String(input.start),end:String(input.end),...(input.cursor?{cursor:String(input.cursor)}:{})},signal);await authorize();
   if(page.ids.length>100||Number(input.page)>10000||page.next&&(page.next===input.cursor||await this.ctx.work.hasPage(step.operationId,this.kind('discover'),String(input.start),page.next)))throw new ExecutionFailure('permanent','recording_pagination_invalid');
   this.observe(phase,'completed',step,{count:page.ids.length});return page;}
  const id=String(input.id);
  if(phase==='metadata'){const metadata=await this.provider.metadata(account,id,signal);await authorize();if(metadata.id!==id||!Number.isFinite(metadata.durationMs)||metadata.durationMs<0)throw new ExecutionFailure('permanent','recording_identity_invalid');return metadata;}
  const metadata=recordingMetadata.parse(input.metadata);
  if(phase==='transcript'){
   const result=await this.provider.transcript(account,metadata,signal);await authorize();if((await this.provider.account(signal)).id!==account.id)throw new ExecutionFailure('blocked','recording_account_changed');await authorize();this.observe('decode','completed',step,{count:result.transcript?.segments.length??0});
   if(await this.ctx.state.forgotten(sourceId,id))throw new ExecutionFailure('stale','recording_evidence_changed');
   if(!result.transcript||result.formatError){
    const requireAllowed=async ()=>{await authorize();if(await this.ctx.state.forgotten(sourceId,id))throw new ExecutionFailure('stale','recording_evidence_changed');};
    // Preserve the export without creating full-text evidence or a Memory input.
    const bytes=Buffer.from(result.rawText),file=await this.ctx.archives.putParts({name:`recording-export-${hash([sourceId,id])}.txt`,mimeType:'text/plain'},[bytes],bytes.length,requireAllowed);
    if(result.formatError){await grant.commit(async ()=>await this.ctx.state.exportReceipt(sourceId,id,file.id,metadata,new Date().toISOString(),'unsupported'));throw new ExecutionFailure('permanent',result.formatError);}
    return {id,empty:true,fileId:file.id,metadata,observedAt:new Date().toISOString()};
   }
   if(!this.ctx.files)throw new ExecutionFailure('blocked','recording_storage_unavailable');
   // The owner's corpus-date policy accepts source creation time as an authored
   // time anchor. It does not assign the described events an occurrence date.
   const corpusTime=metadata.recordedAt??metadata.createdAt;
   const originalMetadata={
    ...(metadata.createdAt?{createdAt:metadata.createdAt}:{}),
    ...(metadata.recordedAt?{recordedAt:metadata.recordedAt}:{}),
    durationMs:metadata.durationMs,
    corpusTimeSource:metadata.recordedAt?'recordedAt':metadata.createdAt?'createdAt':'unknown',
   };
   const ack=await this.ctx.files.transcriptRevision(sourceId,{externalId:id,kind:'file',title:metadata.title,observedAt:new Date().toISOString(),deleted:false,
    ...(metadata.uri?{uri:metadata.uri}:{}),document:{contentRole:'transcript',originalMetadata,
     ...(corpusTime?{recordedAt:corpusTime,timeBasis:'recorded'}:{timeBasis:'unknown'})}},result.rawText,result.transcript,authorize);await authorize();
   this.observe('publish','completed',step,{count:ack.duplicate?0:1});
   const prior=await this.ctx.state.media(sourceId,id);
   if(prior)await grant.commit(async ()=>await this.ctx.archives.attach(ack.id,[prior]));
   return {captureId:ack.id,id};
  }
  // Media owns its durable receipt before any transcript exists. Both paths recheck deletion and grants.
  const requireAllowed=async ()=>{await authorize();if(await this.ctx.state.forgotten(sourceId,id))throw new ExecutionFailure('stale','recording_evidence_changed');};
  await requireAllowed();
  const existing=await this.ctx.state.media(sourceId,id);
  if(existing)return {fileId:existing,id};
  const media=await this.provider.media(account,metadata,signal);await authorize();if((await this.provider.account(signal)).id!==account.id)throw new ExecutionFailure('blocked','recording_account_changed');await authorize();
  const file=await this.ctx.archives.putRecordingMedia({name:`recording-${hash([sourceId,id])}.${({'audio/wav':'wav','audio/mp4':'m4a','audio/mpeg':'mp3','audio/flac':'flac','audio/ogg':'ogg'} as Record<string,string>)[media.mimeType]??'audio'}`,mimeType:media.mimeType,bytes:media.bytes},requireAllowed);
  this.observe(phase,'completed',step,{bytes:media.bytes.length});return {fileId:file.id,id};
 }
 private async commit(phase:Phase,step:ExecutionStep,result:unknown){
  if(phase==='transcript'){
   const value=transcriptReceipt.parse(result);
   if(await this.ctx.state.forgotten(this.sourceId()!,value.id))throw new ExecutionFailure('stale','recording_evidence_changed');
   if('empty' in value)await this.ctx.state.exportReceipt(this.sourceId()!,value.id,value.fileId,value.metadata,value.observedAt,'empty');
   else await this.ctx.state.dropExport(this.sourceId()!,value.id);
  }else if(phase==='discover'){
   const value=z.object({ids:z.array(z.string()).max(100),next:z.string().optional()}).parse(result);
   const sourceId=this.sourceId()!;
   for(const id of new Set<string>(value.ids)){
    if(!step.input.runFull&&await this.ctx.state.synced(sourceId,id,this.saved.selection.backupAudio))continue;
    await this.enqueue('metadata',step.operationId,{id,discovery:step.id});
   }
   if(value.next)await this.enqueue('discover',step.operationId,{start:step.input.start,end:step.input.end,cursor:value.next,page:Number(step.input.page)+1,runEnd:step.input.runEnd,runFull:step.input.runFull});
   else {const others=await this.ctx.work.remainingDiscovery(step.operationId,this.kind('discover'),step.id);if(others===0)await this.ctx.state.advanceCursor(this.sourceId()!,this.saved.epoch,String(step.input.runEnd),step.input.runFull?Date.now():0);}
  }else if(phase==='metadata'){
   const value=recordingMetadata.parse(result);
   const at=value.createdAt??value.recordedAt;if(at&&(Date.parse(at)<Date.parse(this.saved.selection.start)||this.saved.selection.end&&Date.parse(at)>Date.parse(this.saved.selection.end)))return;
   await this.enqueue('transcript',step.operationId,{id:step.input.id,metadata:value,discovery:step.input.discovery});
   if(this.saved.selection.backupAudio)await this.enqueue('media',step.operationId,{id:step.input.id,metadata:value});
  }else if(phase==='media'){
   const value=z.object({fileId:z.string(),id:z.string()}).parse(result);
   if(await this.ctx.state.forgotten(this.sourceId()!,value.id))throw new ExecutionFailure('stale','recording_evidence_changed');
   await this.ctx.state.publishMedia(this.sourceId()!,value.id,value.fileId);
  }
 }
 async status():Promise<RecordingStatus> {
  const sourceId=this.sourceId(),all=(await this.steps({limit:100,problemsFirst:true})).items;
  const counts=sourceId?await this.ctx.state.counts(sourceId):{transcripts:0,audio:0,empty:0};
  let ownerRelation:RecordingStatus['ownerRelation'];
  if(sourceId)try{ownerRelation=(await this.ctx.sources.getSource(sourceId)).ownerRelation;}catch(error){if(!isAbsentSource(error))throw error;}
  return {provider:this.provider.id,connected:Boolean(this.saved.account),accountName:this.saved.account?.name,sourceId,...(ownerRelation?{ownerRelation}:{}),selection:this.saved.selection,
   steps:all,stepsTotal:await this.count(['waiting','running','succeeded','failed','blocked','cancelled','superseded']),
   counts:{...counts,pending:await this.count(['running','waiting']),failed:await this.count(['failed','blocked'])},...(this.error?{error:this.error}:{})};
 }
 async steps(args:{cursor?:number;limit?:number;problemsFirst?:boolean}={}){
  const limit=Math.max(1,Math.min(args.limit??50,100));
  const rows=await this.ctx.work.steps(phases.map(p=>this.kind(p)),this.saved.epoch,{...args,limit});
  return {items:await asyncMap(rows.slice(0,limit),async row=>{const s=(await this.execution.get(String(row.id)))!;return {id:s.id,phase:s.kind.split('.').at(-1)!,state:s.state,attempts:s.attempts,availableAt:s.availableAt,...(s.input.metadata?{title:recordingMetadata.parse(s.input.metadata).title}:{}),...(s.error?{error:s.error}:{})};}),nextCursor:rows.length>limit?Number(rows[limit-1]!.rowid):null};
 }
 async items(includeExports=false){
  const sourceId=this.sourceId(),binding=this.saved;if(!sourceId||this.closed)return {items:[]};
  const archived=this.ctx.archives;
  const rows=await this.ctx.state.transcripts(sourceId);
  const full=await asyncMap(rows,async row=>{const item=(await this.ctx.sources.getItem(sourceId,row.external_id))!;return {id:row.external_id,captureId:row.capture_id,title:item.title,observedAt:item.observedAt,recordedAt:item.document?.recordedAt,...(row.file_id?{audio:await archived.get(row.file_id)}:{})};});
  if(!includeExports)return {items:binding===this.saved&&!this.closed?full:[]};
  const empty=await asyncMap((await this.ctx.state.exports(sourceId)),async row=>{const metadata=JSON.parse(String(row.metadata)) as RecordingMetadata;return {id:String(row.external_id),title:metadata.title,observedAt:String(row.observed_at),recordedAt:metadata.recordedAt,empty:row.state==='empty',unsupported:row.state==='unsupported',export:await archived.get(String(row.file_id)),...(row.audio_id?{audio:await archived.get(String(row.audio_id))}:{})};});
  if(this.saved!==binding||this.closed)return {items:[]};
  return {items:[...empty,...full.filter(item=>!empty.some(receipt=>receipt.id===item.id))].sort((a,b)=>b.observedAt.localeCompare(a.observedAt)).slice(0,30)};
 }
 private async count(states:string[]){return await this.ctx.work.count(phases.map(p=>this.kind(p)),states,this.saved.epoch);}
 async retry(){if(this.closed)throw new ConnectorError('connector_closed',503);const ids=await this.ctx.work.retryableSteps(phases.map(p=>this.kind(p)),this.saved.epoch);for(const id of ids)if(await this.valid((await this.execution.get(id))!))await this.execution.retry(id,true);void this.execution.tick();return await this.status();}
 close(){
  if(this.closePromise)return this.closePromise;
  this.closed=true;this.closePromise=Promise.resolve().then(()=>this.finishClose());
  this.bindingRevision++;this.bindingController.abort();this.timer?.();this.timer=undefined;
  return this.closePromise;
 }
 private async finishClose(){
  const errors:unknown[]=[];
  await this.bindingMutations.catch(()=>{});
  const retired=await Promise.allSettled(this.disposers.map(dispose=>Promise.resolve().then(dispose)));
  for(const result of retired)if(result.status==='rejected')errors.push(result.reason);
  // Unregister interrupts logical engine work. Provider resources remain live
  // until the actual issued calls and their callbacks have physically settled.
  await Promise.allSettled([...this.tasks]);
  for(const dispose of [async ()=>await this.ctx.closeEngine(),()=>this.provider.close?.(),()=>this.file.flush()])try{await dispose();}catch(error){errors.push(error);}
  if(errors.length)throw new AggregateError(errors,'Recording connector cleanup failed');
 }
}

/** The trusted extension composition entry keeps its established constructor
 * and engine API. Processing uses only the projected runtime capabilities. */
export class RecordingConnector extends RecordingRuntime {
 readonly engine:ExecutionEngine;
 constructor(context:ConnectorContext,provider:RecordingProvider){
  const resources=recordingResources(context);
  super(resources.context,provider);
  this.engine=resources.engine;
 }
}
