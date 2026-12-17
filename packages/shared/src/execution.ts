import {z} from 'zod';

/**
 * The durable execution vocabulary shared by the server and all clients.
 *
 * Domain-specific `status`/`state` fields describe each workflow phase.
 * `execution` projects those current states into the shared scheduling vocabulary;
 * unsupported states are rejected.
 */
export const runStatusSchema=z.enum(['waiting','queued','running','retry_wait','succeeded','failed','cancelled','skipped','superseded']);
export type RunStatus=z.infer<typeof runStatusSchema>;
export const taskStateSchema=z.enum(['queued','running','waiting','superseded','succeeded','failed']);
export type TaskState=z.infer<typeof taskStateSchema>;
export const taskWaitReasonSchema=z.enum(['owner_question','model_config','dependency','paused_auth']);
export type TaskWaitReason=z.infer<typeof taskWaitReasonSchema>;
export const failureRecoverySchema=z.enum(['auto_retry','needs_action','permanent']);
export type FailureRecovery=z.infer<typeof failureRecoverySchema>;
export const failureScopeSchema=z.enum(['item','provider','system']);
export type FailureScope=z.infer<typeof failureScopeSchema>;
export const waitReasonSchema=z.enum(['owner_question','model_config','dependency','paused_auth','provider_unavailable','user_confirmation','resource_limit','worker_offline','configuration','outcome_unknown']);
export type WaitReason=z.infer<typeof waitReasonSchema>;
export const executionActionSchema=z.enum(['continue','retry','reprocess','cancel']);
export type ExecutionAction=z.infer<typeof executionActionSchema>;

export const taskFailureSchema=z.object({
  code:z.string().min(1).max(100),
  recovery:failureRecoverySchema,
  scope:failureScopeSchema,
  retryAfterMs:z.number().int().nonnegative().max(7*24*60*60*1000).optional(),
  safeMessage:z.string().min(1).max(1000),
}).strict();
export type TaskFailure=z.infer<typeof taskFailureSchema>;

export const waitConditionSchema=z.object({
  reason:waitReasonSchema,
  resource:z.string().max(200).optional(),
  requiredAction:z.string().max(200).optional(),
  retryAfterMs:z.number().int().nonnegative().max(7*24*60*60*1000).optional(),
}).strict();
export type WaitCondition=z.infer<typeof waitConditionSchema>;

export const retryPolicySchema=z.object({
  maxAttempts:z.number().int().min(1).max(100),
  maxDurationMs:z.number().int().positive().max(7*24*60*60*1000),
  maxRecoveryWindowMs:z.number().int().positive().max(30*24*60*60*1000),
  baseDelayMs:z.number().int().nonnegative().max(24*60*60*1000),
  maxDelayMs:z.number().int().nonnegative().max(7*24*60*60*1000),
  jitterRatio:z.number().min(0).max(1),
}).strict();
export type RetryPolicy=z.infer<typeof retryPolicySchema>;

export const executionEnvelopeSchema=z.object({
  status:runStatusSchema,
  attempts:z.number().int().nonnegative(),
  maxAttempts:z.number().int().positive().optional(),
  failure:taskFailureSchema.optional(),
  waiting:waitConditionSchema.optional(),
  allowedActions:z.array(executionActionSchema),
  inputVersion:z.string().max(200).optional(),
  definitionVersion:z.string().max(200).optional(),
  updatedAt:z.string().max(64).optional(),
}).strict();
export type ExecutionEnvelope=z.infer<typeof executionEnvelopeSchema>;

export type DomainExecutionInput={
  status?:unknown;
  state?:unknown;
  attempts?:unknown;
  maxAttempts?:unknown;
  errorCode?:unknown;
  error?:unknown;
  availableAt?:unknown;
  waitReason?:unknown;
  inputVersion?:unknown;
  definitionVersion?:unknown;
  updatedAt?:unknown;
};

const stringValue=(value:unknown)=>typeof value==='string'&&value.length<=100?value:undefined;
const numberValue=(value:unknown)=>typeof value==='number'&&Number.isSafeInteger(value)&&value>=0?value:undefined;

/** Project explicitly supported current domain states into the execution API. */
export function canonicalRunStatus(input:DomainExecutionInput):RunStatus {
  const value=stringValue(input.status??input.state);
  switch(value){
    case 'waiting_for_model': case 'waiting_for_input': case 'waiting_for_confirmation': case 'blocked': case 'waiting': case 'paused': return 'waiting';
    case 'pending': case 'queued': return 'queued';
    case 'running': case 'pausing': return 'running';
    case 'retry_wait': return 'retry_wait';
    case 'completed': case 'succeeded': return 'succeeded';
    case 'cancelled': return 'cancelled';
    case 'skipped': return 'skipped';
    case 'superseded': case 'invalidated': case 'stale': return 'superseded';
    case 'failed': return 'failed';
    case 'interrupted': return 'queued';
    default: throw new Error('Unsupported domain execution state');
  }
}

function failureFor(input:DomainExecutionInput,status:RunStatus):TaskFailure|undefined {
  if(status==='superseded')return undefined;
  const code=stringValue(input.errorCode)??(typeof input.error==='object'&&input.error&&'code' in input.error?stringValue((input.error as {code?:unknown}).code):undefined);
  if(!code)return undefined;
  const retryable=new Set(['provider_failed','model_failed','agent_response','timeout','network','rate_limited','worker_interrupted','provider_unavailable','provider_timeout','provider_network']);
  const waiting=new Set(['provider_quota','recovery_window_exhausted','configuration_changed','model_unconfigured','provider_authentication','provider_endpoint','provider_redirect','worker_offline','awaiting_confirmation','processor_response_unknown','processor_not_configured','not_configured']);
  const recovery:FailureRecovery=code==='interrupted'?(status==='failed'?'needs_action':'auto_retry'):code==='processing_disabled'||waiting.has(code)?'needs_action':retryable.has(code)?(status==='failed'?'needs_action':'auto_retry'):'permanent';
  const scope:FailureScope=code==='interrupted'?'system':waiting.has(code)||['rate_limited','processor_capacity','processor_still_running','provider_unavailable','provider_timeout','provider_network'].includes(code)?'provider':code==='worker_offline'?'system':'item';
  const safeMessage=code==='recovery_window_exhausted'?'The automatic recovery window ended. Retry explicitly to start a new window.':code==='provider_quota'?'The provider quota is exhausted. Restore the account quota before continuing.':code==='configuration_changed'?'The relevant model configuration changed. Retry to use the current configuration; completed batches are preserved.':code==='model_unconfigured'?'Model configuration is required before this step can continue.':
    code==='interrupted'?(status==='failed'?'The server stopped during processing. Retry explicitly to resume.':'The server stopped during processing. The retained task can resume.'):
    code==='processor_response_unknown'?'The previous processing outcome is unknown. Acknowledge possible duplicate execution before retrying.':
    code==='processing_disabled'?'The processing lane is disabled. Enable it to continue.':
    code==='rate_limited'||code==='processor_capacity'?'The processing resource is busy. The task will resume when capacity is available.':
    code==='processor_still_running'?'The previous processing call is still running.':
    code==='provider_unavailable'?'The configured provider is unavailable.':
    code==='worker_offline'?'The required worker is offline.':
    code==='evidence_changed'?'The input version changed before this result could be published.':
    'The step did not complete.';
  return taskFailureSchema.parse({code,recovery,scope,...(numberValue(input.availableAt)?{retryAfterMs:Math.max(0,numberValue(input.availableAt)!-Date.now())}:{}),safeMessage});
}

function waitFor(input:DomainExecutionInput,status:RunStatus,failure?:TaskFailure):WaitCondition|undefined {
  if(status!=='waiting')return undefined;
  const code=failure?.code??stringValue(input.errorCode);
  const explicit=waitReasonSchema.safeParse(input.waitReason);
  const reason:WaitReason=explicit.success?explicit.data:
    ['memory_owner_input_required','owner_question'].includes(code??'')?'owner_question':
    ['configuration_changed','model_config'].includes(code??'')?'model_config':
    ['paused','pausing','awaiting_activation','background_model_authorization_required','paused_auth'].includes(code??'')?'paused_auth':
    ['rate_limited','processor_capacity','processor_still_running'].includes(code??'')?'resource_limit':
    ['model_unconfigured','provider_unavailable','provider_authentication','provider_endpoint','provider_redirect'].includes(code??'')?'provider_unavailable':
    code==='processor_response_unknown'?'outcome_unknown':
    ['not_configured','processor_not_configured'].includes(code??'')?'configuration':
    code==='awaiting_confirmation'?'user_confirmation':
    code==='worker_offline'?'worker_offline':
    code==='dependency'?'dependency':
    code==='configuration'?'configuration':'dependency';
  return {reason,...(failure?.scope==='provider'?{resource:'configured-provider'}:{}),...(failure?.retryAfterMs!==undefined?{retryAfterMs:failure.retryAfterMs}:{}),...(reason==='outcome_unknown'?{requiredAction:'acknowledge_unknown_execution'}:{}),...(['model_unconfigured','provider_authentication','provider_endpoint','provider_redirect','configuration_changed'].includes(code??'')?{requiredAction:'update_configuration'}:{})};
}

function actions(status:RunStatus, failure?:TaskFailure):ExecutionAction[] {
  if(status==='running'||status==='queued'||status==='retry_wait')return ['cancel'];
  if(status==='waiting')return ['continue','cancel'];
  if(status==='failed')return failure?.recovery==='permanent'?['reprocess']:['retry','reprocess'];
  return [];
}

/** Current domain projection; unknown or absent states are rejected. */
export function executionEnvelope(input:DomainExecutionInput):ExecutionEnvelope {
  const status=canonicalRunStatus(input),failure=failureFor(input,status),waiting=waitFor(input,status,failure);
  const attempts=numberValue(input.attempts)??0,maxAttempts=numberValue(input.maxAttempts);
  return executionEnvelopeSchema.parse({status,attempts,...(maxAttempts===undefined?{}:{maxAttempts}),...(failure?{failure}:{}),...(waiting?{waiting}:{}),allowedActions:actions(status,failure),...(stringValue(input.inputVersion)?{inputVersion:stringValue(input.inputVersion)}:{}),...(stringValue(input.definitionVersion)?{definitionVersion:stringValue(input.definitionVersion)}:{}),...(stringValue(input.updatedAt)?{updatedAt:stringValue(input.updatedAt)}:{})});
}

/** Exponential backoff with injected randomness for deterministic tests. */
export function retryDelay(policy:RetryPolicy,attempt:number,random=Math.random):number {
  const p=retryPolicySchema.parse(policy),n=Math.max(1,Math.min(attempt,31)),base=Math.min(p.maxDelayMs,p.baseDelayMs*2**(n-1));
  const spread=base*p.jitterRatio;
  return Math.max(0,Math.round(Math.min(p.maxDelayMs,base-spread+spread*2*Math.min(1,Math.max(0,random())))));
}

/** Project any supported domain status into the canonical 6-state orthogonal task vocabulary. */
export function canonicalTaskState(input:DomainExecutionInput):TaskState {
  const status=canonicalRunStatus(input);
  if(status==='retry_wait')return 'waiting';
  if(status==='cancelled'||status==='skipped')return 'superseded';
  return status;
}

export function isSupersededStatus(value:unknown):boolean {return value==='superseded';}

export function isTerminal(status:RunStatus):boolean {return status==='succeeded'||status==='failed'||status==='cancelled'||status==='skipped'||status==='superseded';}
