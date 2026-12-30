import {ProviderFailure,errorDiagnostics,sanitizeFailureDiagnostics,normalizeOpenCodeRequestUsage,type FailureDiagnostics,type OpenCodeRequestUsage} from '@mote/shared';
import {AgentYieldError} from '@mote/agent';
import {validationFeedback,validationLocation} from './memory-validation.js';
import { moteText } from './i18n.js';
import { MAX_LOG_FILE_BYTES,MAX_TRACE_EVENT_BYTES,type LogRetention,defaultLogMaxBytes } from './log-retention-config.mjs';
import {DiagnosticLogStore,type CleanupPlan} from './diagnostic-log-store.mjs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID,createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, stat, unlink,type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import type {PreparedConfigChange} from './config-service.js';

export type LogLevel = 'debug'|'info'|'warn'|'error'|'silent';
export type Stage = 'ingest'|'index'|'agent'|'source'|'maintenance'|'file';
export type DiagnosticStage = Stage|'request'|'system'|'unknown';
export const diagnosticStageFilters=['all','system','request','ingest','index','agent','source','maintenance','file','unknown'] as const;
export type DiagnosticStageFilter=typeof diagnosticStageFilters[number];
type RecordingOperation='recording_metadata'|'recording_discover'|'recording_transcript'|'recording_media'|'recording_decode'|'recording_publish';
export type Operation = RecordingOperation|'capture'|'note'|'import'|'embedding'|'search'|'timeline'|'evidence'|'activity'|'facts'|'devices'|'query'|'insight'|'retention'|'extract'|'diarize'|'align'|'turns'|'summary'|'file_upload'|'file_part'|'file_commit'|'file_revision'|'file_process'|'file_settings'|'file_retry'|'sync'|'sync_blob';
export interface AgentTraceContext {
  operationId?: string;
  taskKey?: string;
  traceId?: string; requestId?: string; jobId?: string; batchId?: string; batchIndex?: number; attempt?: number;
  phase?: string; operation?: string; moduleId?: string; profileId?: string; provider?: string; protocol?: string; model?: string;
}
export interface AgentTraceInput {
  type: string; at?: string; runId?: string; stage?: string; phase?: string; step?: number; tool?: string;
  durationMs?: number; status?: string; payload?: unknown;
}
const levels = ['debug','info','warn','error','silent'] as const;
const operations:Operation[] = ['recording_metadata','recording_discover','recording_transcript','recording_media','recording_decode','recording_publish','capture','note','import','embedding','search','timeline','evidence','activity','facts','devices','query','insight','retention','extract','diarize','align','turns','summary','file_upload','file_part','file_commit','file_revision','file_process','file_settings','file_retry'];
const queryBudgetSizes=new Set([
  'contextWindow','maxTokens','outputReserve','systemTokens','toolSchemaTokens','currentInputTokens',
  'toolReserveTokens','historyTokens','totalTokens','inputBudget','overflow','standingLeadCount','ordinaryLeadCount',
  'leadsTokens','standingIndexCount','standingIndexTokens',
]);
const events = new Set(['server.started','server.stopping','server.listening','server.stopped','server.stop_failed','server.start_failed','process.exited','process.spawn_failed','process.stderr','process.output_suppressed','process.output_dropped','config.shutdown_drain_failed','request.started','request.completed','request.failed','request.event_loop_stall','queue.snapshot','support.exported','agent.trace','agent.chatgpt_cleanup_failed','agent.runtime_attempt_terminal','agent.runtime_run_terminal','agent.runtime_event_rejected','agent.opencode_request_usage','agent.fragment_timing','agent.harness_timing','agent.tool_rejected','agent.research_failed','agent.memory_validation_failed','agent.output_validation_failed','agent.followup_budget','agent.query_budget','agent.followup_rejected','agent.followup_retry','agent.followup_lifecycle','agent.waiting','agent.yielded','agent.heartbeat','file.waiting','file.blocked','file.retry','file.cached','file.cancelled','file.settings','file.step.started','file.step.completed','file.step.failed',...['ingest','index','agent','source','maintenance','file'].flatMap(s=>[`${s}.started`,`${s}.completed`,`${s}.failed`])]);
const routes = new Set(['files','file-sync','file-processing','conversations','configuration','sources','memories','layers','connectors','health','status','captures','notes','image','devices','connections','updates','activity','query','insights','index','export','import','diagnostics','support','web','unknown']);
const routeSegment = String.raw`(?:[a-z]+(?:-[a-z]+)*|v[0-9]+|:[A-Za-z][A-Za-z0-9_]*|\.well-known)`;
const routeTemplatePattern = new RegExp(`^(?:/${routeSegment})*(?:/\\*|/)?$`);
const isDiagnosticRouteTemplate = (value: unknown): value is string => typeof value === 'string' && value.length <= 200 && value.startsWith('/') && routeTemplatePattern.test(value);
const categories = new Set(['configuration','port_in_use','data_directory_in_use','permission','startup','shutdown','validation','unauthorized','forbidden','not_found','conflict','source_context_changed','deleted','too_large','rate_limited','processor_response_unknown','processor_still_running','step_failed','step_pending','provider_timeout','provider_unavailable','provider_network','interrupted','input_changed','grant_revoked','model_not_configured','agent_response','embedding_http','embedding_invalid','embedding_transport','timeout','unavailable','storage_full','internal','not_configured','archive_only','unsupported_format','summary_disabled','cancelled']);
const numberKeys = ['durationMs','queueWaitMs','cliGateWaitMs','statusCode','count','bytes','pending','failed','queueDepth','activeQueries','toolCalls','citations','httpStatus','deleted','attempt','retryAfterMs','part','batchIndex','candidateIndex','spanIndex','declaredOffset','declaredLength','quoteLength','sourceLength','authorizedMatches','maxCandidates','maxItems','idleMs','elapsedMs','remainingCalls','remainingCharacters','repeatCount','clockForwardMs','clockBackwardMs','leaseRemainingMs','leaseOverdueMs','succeeded','skipped','dropped','intervalMs','delayMs'] as const;
const responseReasons:Record<string,string>={
  provider_quota:moteText("模型服务额度不足，恢复账户额度后再继续。"),
  provider_policy:moteText("模型服务拒绝了本次请求，调整内容或处理范围。"),
  recovery_window_exhausted:moteText("自动恢复时间已用完，可手动重试开启新的恢复周期。"),
  configuration_changed:moteText("相关模型配置已改变，重试以使用新配置。已完成批次会保留。"),
  provider_authentication:moteText("处理服务拒绝了凭据，检查服务权限与密钥。"),
  provider_endpoint:moteText("处理服务地址不可用，检查端点配置。"),
  provider_redirect:moteText("处理服务返回了重定向，配置最终服务地址。"),
  rate_limited:moteText("处理服务正在限流，到允许重试时再试。"),
  provider_unavailable:moteText("处理服务暂时不可用，稍后重试。"),
  provider_timeout:moteText("处理服务报告请求超时，稍后重试。"),
  provider_network:moteText("无法连接处理服务，检查网络与服务地址。"),
  processing_limit:moteText("处理服务拒绝了内容大小，缩小本次处理范围。"),
  unsupported_format:moteText("处理服务不支持此内容格式。"),
  provider_request_invalid:moteText("处理服务拒绝了请求参数，检查处理配置。"),

  invalid_response:moteText("模型未返回可验证的回答，重试或检查模型配置。"),
  tool_failure:moteText("工具调用修复次数已耗尽，本次任务已停止。"),
  image_disclosure_disabled:moteText("问答读取原图尚未开启。在中央感知设置中允许查询模型按需读取原图，再重新提问。"),
  host_validation:moteText("模型输出未通过业务校验，当前对话内修复后仍不合规。"),
  invalid_json:moteText("模型返回的回答格式不完整或无效，重试。"),
  invalid_shape:moteText("模型返回的回答或引用列表格式无效，重试。"),
  response_too_large:moteText("模型回答超过大小限制，缩小问题范围后重试。"),
  unretrieved_citation:moteText("模型引用了本次未检索到的资料，回答未保存，重试。"),
  truncated_citation:moteText("模型未使用完整的资料引用编号，回答未保存，重试。"),
  undeclared_citation:moteText("模型正文与引用列表不一致，回答未保存，重试。"),
  output_limit:moteText("回答被截断。缩小问题或在模型设置调高预算后重试。"),
  tools_unverified:moteText("只读检索工具初始化失败，重试或检查节点环境。"),
};
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const bounded=(n:number|undefined,fallback:number,min:number,max:number)=>Math.min(max,Math.max(min,Math.floor(typeof n==='number'&&Number.isFinite(n)?n:fallback)));
const logDay=(at:string)=>at.slice(0,10);
const maxEventBytes=20*1024;
const requiredEventFields=new Set(['seq','at','instanceId','event','level','stage']);
const serializedBytes=(value:unknown)=>Buffer.byteLength(JSON.stringify(value));
const truncateUtf8=(value:string,maxBytes:number)=>Buffer.byteLength(value)<=maxBytes?value:Buffer.from(value).subarray(0,Math.max(0,maxBytes)).toString('utf8');
const eventStage=(event:string):DiagnosticStage=>{
  const prefix=event.split('.',1)[0];
  if(prefix==='request')return 'request';
  if(prefix==='ingest'||prefix==='index'||prefix==='agent'||prefix==='source'||prefix==='maintenance'||prefix==='file')return prefix;
  if(prefix==='memory')return 'agent';
  if(prefix==='server'||prefix==='queue'||prefix==='support')return 'system';
  return 'unknown';
};
const validStage=(value:unknown):value is DiagnosticStage=>typeof value==='string'&&value!=='all'&&diagnosticStageFilters.includes(value as DiagnosticStageFilter);
const processStartedAt=Date.now()-process.uptime()*1000;
type Metrics = Partial<Record<typeof numberKeys[number],number>>;
type ExecutionCorrelation = {operationId?:string;taskKey?:string;attempt?:number};
type QueuedLine = {line:string;at:string;eventKey?:string;channel:'debug'|'info'|'warn'|'error'|'trace';writeNumber:number};
type LogLineRange={position:number;length:number;terminated:boolean;chunk?:Buffer;offset?:number};

/** Scan byte offsets so readers do not split or retain an entire diagnostic file. */
async function* logLineRanges(file:FileHandle,size:number):AsyncGenerator<LogLineRange> {
  const buffer=Buffer.allocUnsafe(Math.min(size,64*1024));let position=0,start=0;
  while(position<size) {
    const {bytesRead}=await file.read(buffer,0,Math.min(buffer.length,size-position),position);
    if(!bytesRead)break;
    let offset=0;
    while(offset<bytesRead) {
      const end=buffer.indexOf(10,offset);if(end<0||end>=bytesRead)break;
      yield {position:start,length:position+end-start,terminated:true,...(start>=position?{chunk:buffer,offset:start-position}:{})};start=position+end+1;offset=end+1;
    }
    position+=bytesRead;
  }
  if(start<position)yield {position:start,length:position-start,terminated:false};
}
async function readLogText(file:FileHandle,position:number,length:number):Promise<string> {
  const buffer=Buffer.allocUnsafe(length);let read=0;
  while(read<length) {
    const {bytesRead}=await file.read(buffer,read,length-read,position+read);if(!bytesRead)break;read+=bytesRead;
  }
  return buffer.subarray(0,read).toString('utf8');
}
async function readLogLine(file:FileHandle,range:LogLineRange):Promise<string> {
  // The scanner's chunk is valid until its next iteration; ordinary short lines need no extra I/O.
  return range.chunk?range.chunk.toString('utf8',range.offset!,range.offset!+range.length):readLogText(file,range.position,range.length);
}
/** Host-authored reason codes for an Automatic follow-up whose saved answer was not published. */
export const followupRejectReasons=['memory_changed','cards_changed','commitments_changed','matter_changed','understanding_changed','evidence_not_permitted',
  'evidence_changed','source_context_changed','task_changed','card_publish_conflict','quotation_mismatch','activity_evidence','recording_item','card_identity','unavailable_reference','product_reference','observation_changed',
  'owner_question_changed','automatic_stopped','batch_context_changed','consumer_closed','not_complete','output_invalid','batch_failed','unclassified'] as const;
export const followupRejectPhases=['prepare','parse','activity_check','memory_check','snapshot_check','cards','recording_items','activities','commitments','save'] as const;
export type EventFields = Metrics & ExecutionCorrelation & Partial<OpenCodeRequestUsage> & {sizes?:Record<string,number>;rejectReason?:typeof followupRejectReasons[number];rejectPhase?:typeof followupRejectPhases[number];memoryPhase?:string; researchStage?:'prepare'|'query'|'receipt';lane?:'background'|'interactive';unit?:'agent_fragment'|'harness_session';status?:'completed'|'failed'|'yielded';taskId?:string;attemptId?:string;requestId?:string;jobId?:string;batchId?:string;runId?:string;evidenceId?:string;itemId?:string;validationCode?:string;origin?:string;repairAttempt?:number;repairLimit?:number;terminal?:boolean;toolErrorCode?:string;validationPhase?:'extract'|'review'|'followup'|'conversation';fieldPath?:string;problem?:string;method?:'GET'|'POST'|'PUT'|'PATCH'|'DELETE'|'HEAD'|'OPTIONS';operation?:Operation;route?:string;routeTemplate?:string;category?:string;reason?:string;diagnostic?:FailureDiagnostics };
export interface DiagnosticEvent extends EventFields { seq:number;at:string;instanceId:string;event:string;level:Exclude<LogLevel,'silent'>;stage?:DiagnosticStage;truncated?:boolean;trace?:Record<string,unknown> }
export interface ServerDiagnosticsOptions { enabled?:boolean;debug?:boolean;level?:LogLevel;directory:string;maxBytes?:number;maxTotalBytes?:number;retention?:LogRetention;maxEntries?:number;traceExpiresAt?:number;now?:()=>Date;traceEnabled?:boolean }

export function serializeDiagnosticEvent(entry:DiagnosticEvent,maxBytes=maxEventBytes):string {
  const original=JSON.stringify(entry)+'\n';
  if(Buffer.byteLength(original)<=maxBytes)return original;
  const candidate:Record<string,unknown>={...entry,truncated:true};
  const stringFields=Object.keys(candidate).filter(key=>!requiredEventFields.has(key)&&typeof candidate[key]==='string').sort((a,b)=>Buffer.byteLength(String(candidate[b]))-Buffer.byteLength(String(candidate[a])));
  for(const key of stringFields) {
    const value=String(candidate[key]);let low=0,high=value.length,best='';
    while(low<=high) {const middle=Math.floor((low+high)/2),part=truncateUtf8(value,middle);candidate[key]=part;if(serializedBytes(candidate)+1<=maxBytes){best=part;low=middle+1;}else high=middle-1;}
    candidate[key]=best;
  }
  if(serializedBytes(candidate)+1>maxBytes)for(const key of Object.keys(candidate))if(!requiredEventFields.has(key)&&key!=='truncated')delete candidate[key];
  return JSON.stringify(candidate)+'\n';
}

/** Normal diagnostic events never carry error text, stacks, headers, provider bodies or arbitrary codes. */
export function safeError(error:unknown,{includeUpstreamRequestId=false}={}):{status:number;category:string;message:string;reason?:string;diagnostic?:FailureDiagnostics} {
  try {
    const diagnostic=errorDiagnostics(error);
    if(!includeUpstreamRequestId)delete diagnostic.upstreamRequestId;
    return {...describeError(error),diagnostic};
  } catch {
    return {status:500,category:'internal',message:moteText("请求未完成，用请求编号查看诊断记录。")};
  }
}
function describeError(error:unknown):{status:number;category:string;message:string;reason?:string;diagnostic?:FailureDiagnostics} {
  const e=error&&typeof error==='object'?error as {name?:unknown;code?:unknown;statusCode?:unknown;reason?:unknown;errcode?:unknown}:{};
  if(e.name==='ZodError')return {status:400,category:'validation',message:moteText("输入格式无效，检查必填项和取值范围。")};
  if(e.name==='AgentNotConfiguredError')return {status:503,category:'model_not_configured',message:moteText("Agent 未配置。在中央配置模型后重试。")};
  if(e.name==='AgentTimeoutError')return {status:504,category:'timeout',message:moteText("Agent 请求已超时，稍后重试或缩小查询范围。")};
  if(e.code==='context_lineage_incomplete')return {status:409,category:'context_lineage_incomplete',message:moteText("这段历史的证据范围不完整，无法安全发送给远程模型。新建对话，或改用本地模型并重新提供证据。")};
  if(e.code==='source_context_changed')return {status:409,category:'source_context_changed',message:moteText("资料状态已变化或当前配置不支持此操作，刷新后重试。")};
  if(e.code==='context_evidence_restricted'&&e.reason==='ask_evidence_changed')return {status:409,category:'context_evidence_restricted',reason:e.reason,message:moteText('查询所用资料已变化，重新核对证据后发起查询。')};
  if(e.code==='context_evidence_restricted')return {status:409,category:'context_evidence_restricted',message:moteText("这段历史包含当前不可向所选模型披露的资料。改用本地模型，或新建对话并重新选择可用证据。")};
  if(error instanceof ProviderFailure&&Object.hasOwn(responseReasons,error.details.code)){const reason=error.details.code;return {status:502,category:error.details.category==='blocked'?'model_not_configured':error.details.category==='permanent'?'validation':reason==='rate_limited'?'rate_limited':'unavailable',reason,message:moteText(responseReasons[reason])};}
  if(e.name==='AgentProviderError')return {status:502,category:'agent_response',message:moteText("模型服务请求未完成，检查地址、凭据和模型配置。")};
  if(e.name==='AgentResponseError') {const reason=typeof e.reason==='string'&&Object.hasOwn(responseReasons,e.reason)?e.reason:'invalid_response';return {status:502,category:'agent_response',reason,message:moteText(responseReasons[reason])};}
  if(e.name==='AbortError'||e.name==='TimeoutError')return {status:504,category:'timeout',message:moteText("操作已取消或超时，稍后重试。")};
  if(typeof e.code==='string'&&['embedding_http','embedding_invalid','embedding_transport'].includes(e.code))return {status:502,category:e.code,message:moteText("索引模型请求未完成，检查模型配置或稍后重试。")};
  const full=['ENOSPC','EDQUOT'].includes(String(e.code))||typeof e.errcode==='number'&&(e.errcode&255)===13;
  const status=full?507:typeof e.statusCode==='number'&&Number.isInteger(e.statusCode)&&e.statusCode>=400&&e.statusCode<=599?e.statusCode:500;
  const fixed:Record<number,[string,string]>={400:['validation',moteText("输入格式无效，检查必填项和取值范围。")],401:['unauthorized',moteText("访问凭据无效或已失效，重新验证身份。")],403:['forbidden',moteText("此操作不可用。")],404:['not_found',moteText("未找到所请求的资料。")],409:['conflict',moteText("资料状态已变化或当前配置不支持此操作，刷新后重试。")],410:['deleted',moteText("该条目已删除，排队重试不能恢复它。")],413:['too_large',moteText("内容超过大小限制，分批处理。")],429:['rate_limited',moteText("处理服务正在限流，到允许重试时再试。")],503:['unavailable',moteText("服务暂不可用，检查节点状态与模型配置。")],507:['storage_full',moteText("存储设备无法继续写入。检查可用空间后重试；已有资料和待传内容不会因此自动删除。")]};
  const [category,message]=fixed[status]??['internal',moteText("请求未完成，用请求编号查看诊断记录。")];
  return {status,category,message};
}
function fields(raw:unknown,event?:string):EventFields {
  if(!raw||typeof raw!=='object')return {};
  const value=raw as Record<string,unknown>,out:EventFields={};
  if(value.diagnostic)out.diagnostic=sanitizeFailureDiagnostics(value.diagnostic);
  if(value.lane==='background'||value.lane==='interactive')out.lane=value.lane;
  if(value.unit==='agent_fragment'||value.unit==='harness_session')out.unit=value.unit;
  if(value.status==='completed'||value.status==='failed'||value.status==='yielded')out.status=value.status;
  for(const key of numberKeys){const n=value[key];if(typeof n==='number'&&Number.isFinite(n)&&n>=0&&n<=Number.MAX_SAFE_INTEGER)out[key]=Math.round(n*1000)/1000;}
  if(typeof value.taskKey==='string'&&/^[a-f0-9]{64}$/.test(value.taskKey))out.taskKey=value.taskKey;
  if(typeof value.operationId==='string'&&value.operationId.startsWith('query:')&&uuid.test(value.operationId.slice(6)))out.operationId=value.operationId;
  if(event==='agent.research_failed'&&(value.researchStage==='prepare'||value.researchStage==='query'||value.researchStage==='receipt'))out.researchStage=value.researchStage;
  for(const key of ['taskId','attemptId'] as const)if(typeof value[key]==='string'&&uuid.test(value[key]))out[key]=value[key];
  if(typeof value.requestId==='string'&&uuid.test(value.requestId))out.requestId=value.requestId;
  if(typeof value.itemId==='string'&&value.itemId.length>0&&value.itemId.length<=1000)out.itemId=value.itemId;
  if(typeof value.jobId==='string'&&uuid.test(value.jobId))out.jobId=value.jobId;
  for(const key of ['batchId','runId','evidenceId'] as const)if(typeof value[key]==='string'&&uuid.test(value[key]))out[key]=value[key];
  if(event==='agent.memory_validation_failed'||event==='agent.output_validation_failed'){
    if(typeof value.origin==='string'&&['parser','memory','repair','attribution'].includes(value.origin))out.origin=value.origin;
    for(const key of ['repairAttempt','repairLimit'] as const){
      const n=value[key];if(typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<=3)out[key]=n;
    }
    if(typeof value.terminal==='boolean')out.terminal=value.terminal;
  }
  if(typeof value.validationCode==='string'&&(Object.hasOwn(validationFeedback,value.validationCode)||Object.hasOwn(responseReasons,value.validationCode)||['semantic_products','assistant_output_schema','assistant_card_quote','assistant_card_identity','assistant_activity','assistant_recording_item','assistant_commitment','conversation_products','unsupported_source_time','missing_citation'].includes(value.validationCode)))out.validationCode=value.validationCode;
  if(typeof value.toolErrorCode==='string'&&['evidence_changed','invalid_tool_arguments','evidence_budget_exceeded','tool_budget_exceeded','evidence_scope_denied','invalid_evidence_range','evidence_range_exceeded','invalid_changes_view','context_tool_failed','repeated_tool_failure','image_disclosure_disabled'].includes(value.toolErrorCode))out.toolErrorCode=value.toolErrorCode;
  if(value.validationPhase==='extract'||value.validationPhase==='review'||value.validationPhase==='followup'||value.validationPhase==='conversation')out.validationPhase=value.validationPhase;
  if(typeof value.fieldPath==='string'&&value.fieldPath.length<=200&&/^[a-zA-Z_][a-zA-Z0-9_.\[\]]*$/.test(value.fieldPath)){const path=value.fieldPath.replace(/\[(\d+)\]/g,'.$1').split('.').map(key=>/^\d+$/.test(key)?Number(key):key);if(validationLocation(path)===value.fieldPath)out.fieldPath=value.fieldPath;}
  if(typeof value.problem==='string'&&[
    'invalid_uuid','invalid_datetime','invalid_pattern','missing_required_field','invalid_type','invalid_string','invalid_enum_value',
    'unrecognized_keys','too_big','too_small','custom',
    'invalid_union','invalid_union_discriminator','invalid_literal','invalid_date','invalid_json',
    'invalid_declaration','ambiguous_attribution','missing_assessment','assessment_conflict','invalid_anchor','invalid_patch',
    'quote_ambiguous','quote_not_found','quote_offset_mismatch','quote_length_mismatch','quote_range','quote_evidence_undeclared',
    'invalid_response','invalid_shape','unretrieved_citation','undeclared_citation','truncated_citation','response_too_large',
    'host_validation','output_limit','missing_target_support','missing_admission_or_evidence','standing_observation','episode_lineage','reversed_validity','invalid_shared_kind',
    'unsupported_source_time','unexpected_capacity','missing_citation','quote_mismatch','card_identity','activity_evidence','recording_evidence','commitment_evidence',
    'unsupported_candidate_for_target','missing_candidate_for_supporting_target','unknown_target_key','duplicate_target_key',
  ].includes(value.problem))out.problem=value.problem;
  if(typeof value.method==='string'&&['GET','POST','PUT','PATCH','DELETE','HEAD','OPTIONS'].includes(value.method))out.method=value.method as EventFields['method'];
  if(operations.includes(value.operation as Operation))out.operation=value.operation as Operation;
  if(typeof value.route==='string'&&routes.has(value.route))out.route=value.route;
  if((event==='request.completed'||event==='request.event_loop_stall')&&isDiagnosticRouteTemplate(value.routeTemplate))out.routeTemplate=value.routeTemplate;
  if(typeof value.category==='string'&&categories.has(value.category))out.category=value.category;
  if(typeof value.reason==='string'&&Object.hasOwn(responseReasons,value.reason))out.reason=value.reason;
  if(event==='agent.followup_rejected'||event==='agent.followup_budget'||event==='agent.failed'){
    if(typeof value.rejectReason==='string'&&(followupRejectReasons as readonly string[]).includes(value.rejectReason))out.rejectReason=value.rejectReason as EventFields['rejectReason'];
    if(typeof value.rejectPhase==='string'&&(followupRejectPhases as readonly string[]).includes(value.rejectPhase))out.rejectPhase=value.rejectPhase as EventFields['rejectPhase'];
  }
  if((event==='agent.query_budget'||event==='agent.followup_budget'||event==='agent.followup_rejected'||event==='agent.followup_retry'||event==='agent.followup_lifecycle')&&value.sizes&&typeof value.sizes==='object'&&!Array.isArray(value.sizes)){
    // Structure names and counts only: keys are host identifiers, values are finite numbers.
    const sizes:Record<string,number>={};
    for(const [key,n] of Object.entries(value.sizes as Record<string,unknown>).slice(0,96)){
      if(typeof n!=='number'||!Number.isFinite(n)||n<0||n>Number.MAX_SAFE_INTEGER)continue;
      if(event==='agent.query_budget'){
        if(queryBudgetSizes.has(key)&&Number.isSafeInteger(n))sizes[key]=n;
      }else if(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(key))sizes[key]=Math.round(n*1000)/1000;
    }
    if(Object.keys(sizes).length)out.sizes=sizes;
  }
  if(event==='agent.opencode_request_usage'){
    const usage=normalizeOpenCodeRequestUsage(value);
    if(usage)Object.assign(out,usage);
    if(typeof value.memoryPhase==='string'&&/^[a-z][a-z-]{0,39}$/.test(value.memoryPhase))out.memoryPhase=value.memoryPhase;
    if(typeof value.operationId==='string'&&/^(memory|import):/.test(value.operationId)&&uuid.test(value.operationId.split(':')[1]??'')&&value.operationId.split(':').length===2)out.operationId=value.operationId;
  }
  return out;
}
function cleanEvent(value:unknown):DiagnosticEvent|undefined {
  if(!value||typeof value!=='object')return;
  const v=value as Record<string,unknown>;
  if(typeof v.event!=='string'||!events.has(v.event)||!levels.slice(0,4).includes(v.level as 'info')||typeof v.seq!=='number'||!Number.isSafeInteger(v.seq)||v.seq<1||typeof v.at!=='string'||!/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(v.at)||!Number.isFinite(Date.parse(v.at))||typeof v.instanceId!=='string'||!uuid.test(v.instanceId))return;
  const trace=v.event==='agent.trace'&&v.trace&&typeof v.trace==='object'&&!Array.isArray(v.trace)?v.trace as Record<string,unknown>:undefined;
  if(v.event==='agent.trace'&&typeof trace?.type!=='string')return;
  return {seq:v.seq,at:v.at,instanceId:v.instanceId,event:v.event,level:v.level as DiagnosticEvent['level'],stage:validStage(v.stage)?v.stage:eventStage(v.event),...fields(v,v.event),...(v.truncated===true?{truncated:true}: {}),...(trace?{trace}: {})};
}

const traceStringLimit=1_000_000,traceArrayLimit=500,traceObjectLimit=250,traceDepthLimit=8;
function compactTraceValue(value:unknown,depth=0):{value:unknown;truncated:boolean} {
  if(value===undefined)return {value:undefined,truncated:false};
  if(typeof value==='string')return value.length>traceStringLimit?{value:value.slice(0,traceStringLimit),truncated:true}:{value,truncated:false};
  if(value===null||typeof value==='number'||typeof value==='boolean')return {value,truncated:false};
  if(depth>=traceDepthLimit)return {value:'[trace depth limit]',truncated:true};
  if(Array.isArray(value)){
    let truncated=value.length>traceArrayLimit;const output=[];
    for(const item of value.slice(0,traceArrayLimit)){const result=compactTraceValue(item,depth+1);output.push(result.value);truncated ||= result.truncated;}
    return {value:output,truncated};
  }
  if(typeof value==='object'){
    const output:Record<string,unknown>={};let truncated=false;
    for(const [key,item] of Object.entries(value as Record<string,unknown>).slice(0,traceObjectLimit)){const result=compactTraceValue(item,depth+1);output[key]=result.value;truncated ||= result.truncated;}
    if(Object.keys(value as object).length>traceObjectLimit)truncated=true;
    return {value:output,truncated};
  }
  return {value:String(value),truncated:true};
}

/** Normal events are bounded numeric events; detailed Agent payloads use the explicit trace opt-in. */
export class ServerDiagnostics {
  readonly instanceId=randomUUID();
  private readonly context=new AsyncLocalStorage<string>();
  private enabled:boolean;
  private level:LogLevel;
  private readonly maxBytes:number;
  private disk:DiagnosticLogStore;
  private maintenance?:ReturnType<typeof setInterval>;
  private traceExpiresAt:number;
  private readonly maxEntries:number;
  private readonly now:()=>Date;
  private traceEnabled:boolean;
  private entries:DiagnosticEvent[]=[];
  private entryFiles=new Map<string,string>();
  private queue:QueuedLine[]=[];
  private acceptedWrites=0;
  private settledWrites=0;
  private flushWaiters:{through:number;resolve:()=>void}[]=[];
  private seq=0;
  private pending?:Promise<void>;
  private initialization?:Promise<void>;
  private closingPromise?:Promise<void>;
  private writingCount=0;
  private lock?:FileHandle;
  private writable=false;
  private closed=false;
  private dropped=0;
  private writeFailures=0;
  private readFailures=0;
  private nextAttempt=0;
  private traceEvents=0;
  private static eventRank(entry:DiagnosticEvent):number {
    if(entry.event==='agent.trace')return 0;
    switch(entry.level){case 'debug':return 1;case 'info':return 2;case 'warn':return 3;case 'error':return 4;default:return 1;}
  }
  private retain(entry:DiagnosticEvent) {
    this.entries.push(entry);
    if(entry.event==='agent.trace')this.traceEvents++;
    if(this.entries.length>this.maxEntries){
      let index=0,minRank=ServerDiagnostics.eventRank(this.entries[0]!);
      if(minRank>0){
        for(let i=1;i<this.entries.length;i++){
          const r=ServerDiagnostics.eventRank(this.entries[i]!);
          if(r<minRank){minRank=r;index=i;if(minRank===0)break;}
        }
      }
      const [removed]=this.entries.splice(index,1);
      if(removed){this.entryFiles.delete(removed.instanceId+':'+removed.seq);if(removed.event==='agent.trace')this.traceEvents--;}
    }
  }
  constructor(private readonly options:ServerDiagnosticsOptions) {
    this.enabled=options.enabled??true;this.level=options.level==='silent'?'silent':options.debug?'debug':levels.includes(options.level as LogLevel)?options.level!:'info';
    this.maxBytes=bounded(options.maxBytes,defaultLogMaxBytes(),1024,MAX_LOG_FILE_BYTES);
    this.disk=new DiagnosticLogStore(options.directory,{maxBytes:this.maxBytes,maxTotalBytes:options.maxTotalBytes,retention:options.retention,now:options.now});
    this.maxEntries=bounded(options.maxEntries,2000,1,5000);
    this.now=options.now??(()=>new Date());
    this.traceEnabled=Boolean(options.traceEnabled)&&this.enabled&&this.level!=='silent';
    this.traceExpiresAt=options.traceExpiresAt??(this.traceEnabled?this.now().getTime()+86400000:0);
  }
  private async acquireLock() {
    const path=join(this.options.directory,'central.lock');
    for(let attempt=0;attempt<2;attempt++) {
      try{this.lock=await open(path,'wx',0o600);await this.lock.writeFile(JSON.stringify({pid:process.pid,startedAt:processStartedAt,instanceId:this.instanceId}));return;}
      catch(error){if((error as NodeJS.ErrnoException).code!=='EEXIST')throw error;}
      const prior=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);let raw:string,identity;
      try{identity=await prior.stat();if(identity.size>256)throw new Error('Invalid diagnostic lock');raw=await prior.readFile('utf8');}finally{await prior.close();}
      const owner=JSON.parse(raw) as {pid?:unknown;startedAt?:unknown};
      if(typeof owner.pid!=='number'||!Number.isSafeInteger(owner.pid)||owner.pid<1||typeof owner.startedAt!=='number'||!Number.isFinite(owner.startedAt))throw new Error('Invalid diagnostic lock');
      let stale=owner.pid===process.pid&&owner.startedAt!==processStartedAt;
      if(!stale){try{process.kill(owner.pid,0);}catch(error){if((error as NodeJS.ErrnoException).code==='ESRCH')stale=true;}}
      if(!stale)throw new Error('Diagnostic directory already has a writer');
      const current=await stat(path);if(current.ino!==identity.ino||current.dev!==identity.dev)throw new Error('Diagnostic lock changed');
      await unlink(path);
    }
    throw new Error('Diagnostic directory lock unavailable');
  }
  init():Promise<void> {if(this.initialization)return this.initialization;if(this.closed)return Promise.resolve();this.initialization=this.load();return this.initialization;}
  private async load() {
    if(!this.enabled||this.level==='silent')return;
    try {
      await mkdir(this.options.directory,{recursive:true,mode:0o700});
      await this.acquireLock();this.writable=true;
      await this.disk.init();
      const buckets:Array<Array<{event:DiagnosticEvent;file:string}>>=[[],[],[],[],[]];
      const trimThreshold=this.maxEntries*2;
      for(const info of [...this.disk.files].reverse()){
        await this.disk.read(info.name,async(file,size)=>{for await(const range of logLineRanges(file,size)){
          if(!range.terminated){this.readFailures++;continue;}
          if(!range.length)continue;
          try{
            const event=cleanEvent(JSON.parse(await readLogLine(file,range)));
            if(event){
              this.seq=Math.max(this.seq,event.seq);
              const bucket=buckets[ServerDiagnostics.eventRank(event)]!;
              bucket.push({event,file:info.name});
              if(bucket.length>trimThreshold)bucket.splice(0,bucket.length-this.maxEntries);
            }
          }catch{this.readFailures++;}
        }},()=>undefined);
      }
      const selected:Array<{event:DiagnosticEvent;file:string}>=[];
      for(let rank=buckets.length-1;rank>=0&&selected.length<this.maxEntries;rank--){
        const bucket=buckets[rank]!;
        if(!bucket.length)continue;
        const remaining=this.maxEntries-selected.length;
        const take=bucket.length>remaining?bucket.slice(-remaining):bucket;
        for(const item of take)selected.push(item);
      }
      for(const {event,file} of selected){
        this.entries.push(event);
        this.entryFiles.set(event.instanceId+':'+event.seq,file);
        if(event.event==='agent.trace')this.traceEvents++;
      }
      this.entries.sort((a,b)=>a.at.localeCompare(b.at)||a.seq-b.seq);
      this.maintenance=setInterval(()=>void this.disk.refresh().then(()=>this.refreshRetainedMemory()).catch(()=>{this.writeFailures++;}),60000);this.maintenance.unref();
    }catch{this.writeFailures++;this.nextAttempt=Date.now()+30000;}
  }
  private configurationQueue:Promise<unknown>=Promise.resolve();
  configure(value:{enabled:boolean;debug:boolean;traceEnabled:boolean;level:LogLevel;traceExpiresAt?:number}){if(this.closed)return Promise.reject(new Error('Diagnostics are closed'));const task=this.configurationQueue.then(async()=>{
    const candidate=await this.prepareConfiguration(value);
    try{await candidate.apply();candidate.publish?.();await candidate.complete?.();return this.snapshot();}
    catch(error){await candidate.rollback?.();await candidate.dispose?.();throw error;}
  });this.configurationQueue=task.catch(()=>{});return task;}
  /** Prepare file ownership without enabling detailed traces before the transaction publishes. */
  async prepareConfiguration(value:{enabled:boolean;debug:boolean;traceEnabled:boolean;level:LogLevel;traceExpiresAt?:number}):Promise<PreparedConfigChange>{
    if(this.closed)throw new Error('Diagnostics are closed');
    // Queued lines already contain their admitted channel and serialized data.
    // Publishing capture flags does not require those bytes to reach disk.
    await this.init();
    if(this.closed)throw new Error('Diagnostics are closed');
    const level=value.level==='silent'?'silent':value.debug?'debug':value.level;
    // An isolated writer can read history and acquire the directory lock while
    // every request continues to see this logger's committed flags and entries.
    const writer=value.enabled&&level!=='silent'&&!this.lock?new ServerDiagnostics({...this.options,enabled:true,debug:value.debug,level,traceEnabled:false}):undefined;
    await writer?.init();
    if(this.closed){await writer?.close();throw new Error('Diagnostics are closed');}
    let published=false,rolledBack=false;
    let previous:{enabled:boolean;level:LogLevel;traceEnabled:boolean;lock?:FileHandle;writable:boolean;entries:DiagnosticEvent[];seq:number;traceEvents:number;disk:DiagnosticLogStore;traceExpiresAt:number;entryFiles:Map<string,string>}|undefined;
    return {
      apply:()=>{},
      publish:()=>{
        previous={enabled:this.enabled,level:this.level,traceEnabled:this.traceEnabled,traceExpiresAt:this.traceExpiresAt,lock:this.lock,writable:this.writable,entries:this.entries,seq:this.seq,traceEvents:this.traceEvents,disk:this.disk,entryFiles:this.entryFiles};
        published=true;
        if(writer){
          const entries=new Map([...writer.entries,...this.entries].map(entry=>[`${entry.instanceId}:${entry.seq}`,entry]));
          this.entries=[...entries.values()].sort((a,b)=>a.at.localeCompare(b.at)||a.seq-b.seq).slice(-this.maxEntries);
          this.traceEvents=this.entries.filter(entry=>entry.event==='agent.trace').length;
          this.seq=Math.max(this.seq,writer.seq);this.disk=writer.disk;this.entryFiles=writer.entryFiles;
          this.lock=writer.lock;writer.lock=undefined;this.writable=writer.writable;writer.writable=false;
          this.writeFailures+=writer.writeFailures;this.readFailures+=writer.readFailures;this.nextAttempt=Math.max(this.nextAttempt,writer.nextAttempt);
        }
        this.enabled=value.enabled;this.level=level;this.traceEnabled=value.traceEnabled&&value.enabled&&level!=='silent';this.traceExpiresAt=value.traceExpiresAt??(this.traceEnabled?this.now().getTime()+86400000:0);
      },
      rollback:()=>{
        if(!published||!previous)return;
        rolledBack=true;
        if(writer){writer.lock=this.lock;this.lock=previous.lock;this.writable=previous.writable;this.entries=previous.entries;this.seq=previous.seq;this.traceEvents=previous.traceEvents;this.disk=previous.disk;this.entryFiles=previous.entryFiles;}
        this.enabled=previous.enabled;this.level=previous.level;this.traceEnabled=previous.traceEnabled;this.traceExpiresAt=previous.traceExpiresAt;
      },
      dispose:async()=>{if(writer&&(!published||rolledBack))await writer.close();},
      complete:()=>{if(writer){writer.closed=true;writer.writable=false;if(writer.maintenance)clearInterval(writer.maintenance);if(!this.maintenance){this.maintenance=setInterval(()=>void this.disk.refresh().then(()=>this.refreshRetainedMemory()).catch(()=>{this.writeFailures++;}),60000);this.maintenance.unref();}}},
    };
  }
  run<T>(requestId:string,task:()=>T):T {return this.context.run(uuid.test(requestId)?requestId:randomUUID(),task);}
  requestId():string|undefined {return this.context.getStore();}
  /** Admission is read-only; an observer never enables diagnostics or trace payloads. */
  accepts(level:DiagnosticEvent['level']){return !this.closed&&this.enabled&&this.level!=='silent'&&['debug','info','warn','error'].includes(level)&&levels.indexOf(level)>=levels.indexOf(this.level);}
  private enqueue(item:Omit<QueuedLine,'writeNumber'>){
    const limit=Math.min(this.maxEntries,1024);
    if(!this.writable||Date.now()<this.nextAttempt){this.dropped++;return;}
    if(this.queue.length>=limit){const rank=(channel:QueuedLine['channel'])=>channel==='trace'?-1:levels.indexOf(channel);const index=this.queue.findIndex(queued=>rank(queued.channel)<rank(item.channel));if(index<0){this.dropped++;return;}this.queue.splice(index,1);this.dropped++;}
    this.queue.push({...item,writeNumber:++this.acceptedWrites});this.startWrite();
  }
  record(event:string,value:EventFields={},level:DiagnosticEvent['level']='info') {
    if(event==='agent.trace'||this.closed||!this.enabled||this.level==='silent'||!events.has(event)||!['debug','info','warn','error'].includes(level)||levels.indexOf(level)<levels.indexOf(this.level))return;
    const at=this.now().toISOString();
    const entry:DiagnosticEvent={seq:++this.seq,at,instanceId:this.instanceId,event,level,stage:eventStage(event),...fields({requestId:this.context.getStore(),...value},event)};
    const line=serializeDiagnosticEvent(entry,Math.min(maxEventBytes,this.maxBytes));
    this.retain(entry);
    this.enqueue({line,at,eventKey:entry.instanceId+':'+entry.seq,channel:entry.level});
  }
  /** Opt-in detailed Agent events share the ordinary central log for one-place troubleshooting. */
  agentTrace(event:AgentTraceInput,context:AgentTraceContext={}) {
    if(this.closed||!this.traceEnabled||this.now().getTime()>=this.traceExpiresAt||!event||typeof event.type!=='string'||!event.type.trim())return;
    const repeated=(value:unknown,depth=0):unknown=>{if(typeof value==='string'&&value.length>4096)return {characters:value.length,sha256:createHash('sha256').update(value).digest('hex')};if(depth>=8)return undefined;if(Array.isArray(value))return value.slice(0,500).map(v=>repeated(v,depth+1));if(value&&typeof value==='object')return Object.fromEntries(Object.entries(value).slice(0,250).map(([k,v])=>[k,repeated(v,depth+1)]));return value;};
    const payload=compactTraceValue(['model.started','query.started'].includes(event.type)?repeated(event.payload):event.payload);
    const traceId=typeof context.traceId==='string'&&uuid.test(context.traceId)?context.traceId:randomUUID();
    const trace:Record<string,unknown>={
      type:event.type.slice(0,120),traceId,...(context.operationId&&/^[a-z]+:[a-zA-Z0-9:-]{1,200}$/.test(context.operationId)?{operationId:context.operationId}:{}),
      ...(typeof context.taskKey==='string'&&/^[a-f0-9]{64}$/.test(context.taskKey)?{taskKey:context.taskKey}:{}),
      ...(typeof event.runId==='string'?{runId:event.runId.slice(0,200)}:{}),
      ...(typeof event.stage==='string'?{stage:event.stage.slice(0,80)}:{}),
      ...(typeof event.phase==='string'?{phase:event.phase.slice(0,80)}:{}),
      ...(typeof event.step==='number'&&Number.isSafeInteger(event.step)&&event.step>=0?{step:event.step}:{}),
      ...(typeof event.tool==='string'?{tool:event.tool.slice(0,120)}:{}),
      ...(typeof event.durationMs==='number'&&Number.isFinite(event.durationMs)&&event.durationMs>=0?{durationMs:Math.round(event.durationMs*1000)/1000}:{}),
      ...(typeof event.status==='string'?{status:event.status.slice(0,80)}:{}),
      ...(typeof event.at==='string'&&Number.isFinite(Date.parse(event.at))?{eventAt:event.at}:{}),
      ...(typeof context.batchId==='string'&&uuid.test(context.batchId)?{batchId:context.batchId}:{}),
      ...(typeof context.batchIndex==='number'&&Number.isSafeInteger(context.batchIndex)&&context.batchIndex>=0?{batchIndex:context.batchIndex}:{}),
      ...(typeof context.attempt==='number'&&Number.isSafeInteger(context.attempt)&&context.attempt>=0?{attempt:context.attempt}:{}),
      ...(typeof context.phase==='string'?{tracePhase:context.phase.slice(0,80)}:{}),
      ...(typeof context.operation==='string'?{operation:context.operation.slice(0,80)}:{}),
      ...(typeof context.moduleId==='string'?{moduleId:context.moduleId.slice(0,120)}:{}),
      ...(typeof context.profileId==='string'?{profileId:context.profileId.slice(0,120)}:{}),
      ...(typeof context.provider==='string'?{provider:context.provider.slice(0,120)}:{}),
      ...(typeof context.protocol==='string'?{protocol:context.protocol.slice(0,120)}:{}),
      ...(typeof context.model==='string'?{model:context.model.slice(0,300)}:{}),
      ...(payload.value!==undefined?{payload:payload.value}:{}),...(payload.truncated?{truncated:true}:{}),
    };
    const at=this.now().toISOString();
    const entry:DiagnosticEvent={seq:++this.seq,at,instanceId:this.instanceId,event:'agent.trace',level:'debug',stage:'agent',...fields({requestId:context.requestId??this.context.getStore(),jobId:context.jobId}),trace};
    let line=JSON.stringify(entry)+'\n';
    const traceLimit=Math.min(this.maxBytes,MAX_TRACE_EVENT_BYTES);
    if(Buffer.byteLength(line)>traceLimit){entry.trace={type:trace.type,traceId,runId:trace.runId,operationId:trace.operationId,taskKey:trace.taskKey,attempt:trace.attempt,truncated:true,payload:'trace payload exceeded the diagnostic event limit'};line=JSON.stringify(entry)+'\n';}
    if(Buffer.byteLength(line)>traceLimit){this.dropped++;return;}
    this.retain(entry);
    this.enqueue({line,at,eventKey:entry.instanceId+':'+entry.seq,channel:'trace'});
  }
  async measure<T>(stage:Stage,operation:Operation,task:()=>Promise<T>|T,metrics?:(result:T)=>Metrics,correlation:ExecutionCorrelation={}):Promise<T> {
    const start=performance.now();this.record(`${stage}.started`,{operation,...correlation},'debug');
    try {const result=await task();let extra:Metrics={};try{extra=metrics?.(result)??{};}catch{}this.record(`${stage}.completed`,{operation,durationMs:performance.now()-start,...correlation,...extra});return result;}
    catch(error){if(stage==='agent'&&error instanceof AgentYieldError){this.record('agent.yielded',{operation,durationMs:performance.now()-start},'debug');throw error;}const failure=safeError(error,{includeUpstreamRequestId:true});this.record(`${stage}.failed`,{operation,...correlation,durationMs:performance.now()-start,category:failure.category,reason:failure.reason,diagnostic:failure.diagnostic},failure.status>=500?'error':'warn');throw error;}
  }
  private startWrite() {
    if(this.pending)return;
    // close stops admission, but an accepted suffix can arrive between drain's
    // last batch and this continuation and must still be persisted.
    this.pending=this.drain().finally(()=>{this.pending=undefined;if(this.queue.length)this.startWrite();});
  }
  private settleWrites(through:number) {
    this.settledWrites=through;
    while(this.flushWaiters.length&&this.flushWaiters[0].through<=through)this.flushWaiters.shift()!.resolve();
  }
  private async drain(){
    try{
      while(this.queue.length){
        // Do not combine a waiting prefix with records admitted after it.
        // Priority eviction may already have removed the prefix's last record.
        const through=this.flushWaiters[0]?.through??Infinity;let count=0;
        while(count<64&&count<this.queue.length&&this.queue[count].writeNumber<=through)count++;
        if(!count){this.settleWrites(this.queue[0].writeNumber-1);continue;}
        const lines=this.queue.splice(0,count);this.writingCount=lines.length;
        const deletedBefore=this.disk.deletedFiles;
        const files=await this.disk.append(lines);
        for(let i=0;i<lines.length;i++)if(files[i]&&lines[i].eventKey)this.entryFiles.set(lines[i].eventKey!,files[i]!);
        if(this.disk.deletedFiles!==deletedBefore)this.refreshRetainedMemory();
        this.writingCount=0;this.settleWrites(lines.at(-1)!.writeNumber);
      }
      this.settleWrites(this.acceptedWrites);
    }
    catch{this.writeFailures++;this.dropped+=this.queue.length+this.writingCount;this.writingCount=0;this.queue=[];this.nextAttempt=Date.now()+30000;this.settleWrites(this.acceptedWrites);}
  }
  private refreshRetainedMemory(){const retained=this.disk.snapshot(),ids=new Set(retained.files.map(f=>f.name)),now=this.now().getTime();this.entries=this.entries.filter(event=>{const key=event.instanceId+':'+event.seq,file=this.entryFiles.get(key),channel=event.event==='agent.trace'?'trace':event.level,days=retained.channels.find(c=>c.channel===channel)!.days;const keep=Date.parse(event.at)>now-days*86400000&&(!file||ids.has(file));if(!keep)this.entryFiles.delete(key);return keep;});this.traceEvents=this.entries.filter(event=>event.event==='agent.trace').length;const keys=new Set(this.entries.map(e=>e.instanceId+':'+e.seq));for(const key of this.entryFiles.keys())if(!keys.has(key))this.entryFiles.delete(key);}
  /** Refresh persisted-file accounting independently of the admitted backlog;
   * the status snapshot reports queued records separately as pendingWrites. */
  async retention(){try{await stat(this.options.directory);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return this.disk.snapshot();throw e;}await this.disk.refresh();this.refreshRetainedMemory();return this.disk.snapshot();}
  async cleanupPreview(kind:'trace'|'all'){await this.flush();return this.disk.preview(kind);}
  async cleanup(plan:CleanupPlan){await this.flush();const before=this.seq,result=await this.disk.clear(plan);this.refreshRetainedMemory();this.entries=this.entries.filter(e=>this.entryFiles.has(e.instanceId+':'+e.seq)||e.seq>before||plan.kind==='trace'&&e.event!=='agent.trace');this.traceEvents=this.entries.filter(e=>e.event==='agent.trace').length;return result;}
  snapshot() {this.refreshRetainedMemory();return {enabled:!this.closed&&this.enabled&&this.level!=='silent',level:this.level,instanceId:this.instanceId,retainedEvents:this.entries.length,lastSeq:this.seq,pendingWrites:this.queue.length+this.writingCount,droppedEvents:this.dropped+this.disk.snapshot().droppedEvents,writeFailures:this.writeFailures,readFailures:this.readFailures,agentTrace:{enabled:!this.closed&&this.traceEnabled&&this.now().getTime()<this.traceExpiresAt,expiresAt:this.traceExpiresAt,retainedEvents:this.traceEvents},retention:this.disk.snapshot(),limits:{maxFileBytes:this.maxBytes,maxEvents:this.maxEntries},runtime:{uptimeMs:Math.round(process.uptime()*1000),rssBytes:process.memoryUsage().rss,cpuUserMicros:process.cpuUsage().user,cpuSystemMicros:process.cpuUsage().system}};}
  events(afterSeq=0,limit=500) {this.refreshRetainedMemory();const items=this.entries.filter(e=>e.seq>afterSeq).slice(0,Math.min(500,Math.max(1,limit))).map(e=>structuredClone(e));return {items,nextSeq:items.at(-1)?.seq??afterSeq,oldestSeq:this.entries[0]?.seq??null};}
  recent(limit=500) {this.refreshRetainedMemory();return this.entries.slice(-Math.min(500,Math.max(1,limit))).map(e=>structuredClone(e));}
  /** Return the current file verbatim, including incomplete/malformed text for troubleshooting. */
  async readRaw(index:number|string=0):Promise<string> {
    return this.readLog(index,()=>'',(file,size)=>readLogText(file,0,size));
  }
  private async readLog<T>(index:number|string,missing:()=>T,read:(file:FileHandle,size:number)=>Promise<T>):Promise<T> {
    await this.flush();
    try{try{await stat(this.options.directory);}catch(e){if((e as NodeJS.ErrnoException).code==='ENOENT')return missing();throw e;}return await this.disk.read(index,read,missing);}catch(error){this.readFailures++;throw error;}
  }

  async readPage(index:number|string=0,page=1,pageSize=100,stage:DiagnosticStageFilter='all') {
    if(!Number.isInteger(page)||page<1)throw Object.assign(new Error('Invalid log page'),{statusCode:400});
    if(!Number.isInteger(pageSize)||pageSize<1||pageSize>500)throw Object.assign(new Error('Invalid log page size'),{statusCode:400});
    if(!diagnosticStageFilters.includes(stage))throw Object.assign(new Error('Invalid log stage'),{statusCode:400});
    return this.readLog(index,()=>({items:[] as string[],page:1,pageSize,totalLines:0,totalPages:1,hasPrevious:false,hasNext:false}),async(file,size)=>{
      const matches=async(range:LogLineRange)=>range.length>0&&(stage==='all'||this.lineStage(await readLogLine(file,range))===stage);
      let totalLines=0;for await(const range of logLineRanges(file,size))if(await matches(range))totalLines++;
      const totalPages=Math.max(1,Math.ceil(totalLines/pageSize)),currentPage=Math.min(page,totalPages);
      const end=totalLines-(currentPage-1)*pageSize,start=Math.max(0,end-pageSize),items:string[]=[];let current=0;
      for await(const range of logLineRanges(file,size)) {
        if(!await matches(range))continue;
        if(current>=start&&current<end)items.push(await readLogLine(file,range));
        if(++current>=end)break;
      }
      return {items,page:currentPage,pageSize,totalLines,totalPages,hasPrevious:currentPage<totalPages,hasNext:currentPage>1};
    });
  }
  private lineStage(line:string):DiagnosticStage {
    try {const value=JSON.parse(line) as Record<string,unknown>;return validStage(value.stage)?value.stage:typeof value.event==='string'?eventStage(value.event):'unknown';}catch{return 'unknown';}
  }
  async exportRange(after:string,before:string) {
    await this.flush();
    const records:DiagnosticEvent[]=[];const seen=new Set<string>(),retained:{oldestAt:string|null}={oldestAt:null};let invalidLines=0;
    await this.retention();
    for(const file of [...this.disk.files].reverse())await this.readLog(file.name,()=>undefined,async(file,size)=>{
      for await(const range of logLineRanges(file,size)) {
        if(!range.length)continue;const line=await readLogLine(file,range);if(!line.trim())continue;
        let record:DiagnosticEvent|undefined;try {record=cleanEvent(JSON.parse(line));}catch {}
        if(!record){invalidLines++;continue;}
        const key=record.instanceId+':'+record.seq;if(seen.has(key))continue;seen.add(key);
        if(retained.oldestAt===null||record.at<retained.oldestAt)retained.oldestAt=record.at;
        if(record.event!=='agent.trace'&&record.at>=after&&record.at<before){
          if(record.diagnostic)delete record.diagnostic.upstreamRequestId;
          records.push(record);
        }
      }
    });
    records.sort((a,b)=>a.at.localeCompare(b.at)||a.seq-b.seq);
    return {after,before,oldestRetainedAt:retained.oldestAt,retentionLimited:retained.oldestAt===null||retained.oldestAt>after,invalidLines,events:records};
  }
  /** Wait for the accepted prefix, including existing eviction/failure handling;
   * later producers must not postpone a read or configuration transaction. */
  flush():Promise<void> {
    const through=this.acceptedWrites;
    if(this.settledWrites>=through)return Promise.resolve();
    return new Promise(resolve=>{this.flushWaiters.push({through,resolve});});
  }
  close():Promise<void> {if(this.closingPromise)return this.closingPromise;this.closed=true;this.closingPromise=this.finishClose();return this.closingPromise;}
  private async finishClose() {
    await this.initialization;if(this.maintenance)clearInterval(this.maintenance);
    await this.configurationQueue;await this.flush();await this.disk.settled();
    const lock=this.lock;this.lock=undefined;this.writable=false;
    if(lock){try{const identity=await lock.stat(),path=join(this.options.directory,'central.lock'),current=await stat(path);if(identity.ino===current.ino&&identity.dev===current.dev)await unlink(path);}catch{this.writeFailures++;}finally{await lock.close();}}
  }
}
