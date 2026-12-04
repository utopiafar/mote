/** Fixed transport facts only. Never copy an exception message, stderr, URL or
 * provider body into a durable task or ordinary diagnostic event. */
export interface FailureDiagnostics {
  source: 'http' | 'codex' | 'process' | 'transport' | 'runtime' | 'unknown';
  errorType?: string;
  modelId?: string;
  lastTool?: string;
  code?: string;
  httpStatus?: number;
  upstreamRequestId?: string;
  sdkTerminal?: 'completed' | 'aborted' | 'blocked' | 'error' | 'max-tokens' | 'interrupted' | 'forked';
  sdkErrorCode?: string;
  rpcCode?: number;
  exitCode?: number;
  signal?: string;
  stage?: 'startup' | 'model' | 'tool' | 'validation' | 'cleanup';
}
const codes = new Set(['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'ETIMEDOUT', 'EPIPE', 'ENOENT', 'EACCES', 'EPERM', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'ERR_TLS_CERT_ALTNAME_INVALID', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'unauthorized', 'usageLimitExceeded', 'sessionBudgetExceeded', 'rateLimitExceeded', 'serverOverloaded', 'internalServerError', 'contextWindowExceeded', 'badRequest', 'cyberPolicy', 'misalignmentPolicyViolation', 'httpConnectionFailed', 'responseStreamConnectionFailed', 'responseStreamDisconnected', 'responseTooManyFailedAttempts', 'input_too_large', 'native_budget_unavailable', 'frame_limit', 'stream_limit', 'unexpected_native_tool', 'invalid_rpc', 'config_warning', 'model_mismatch', 'service_tier_mismatch', 'runtime_policy_mismatch', 'deadline_exceeded', 'request_timeout', 'sdk_end_missing', 'sdk_end_unrecognized', 'unknown']);
const types = new Set(['Error', 'TypeError', 'RangeError', 'SyntaxError', 'AbortError', 'TimeoutError', 'AgentProviderError', 'AgentResponseError', 'AgentTimeoutError', 'RequestTimeoutError', 'ProviderFailure', 'JsonRpcResponseError', 'SdkProtocolError', 'TransportClosedError', 'unknown']);
const sdkTerminals = ['completed', 'aborted', 'blocked', 'error', 'max-tokens', 'interrupted', 'forked'] as const;
// These are provider-neutral SDK codes. Provider bodies and arbitrary extension codes are excluded.
const sdkCodes = new Set(['UNKNOWN', 'AUTH', 'RATE_LIMIT', 'SERVER', 'CLIENT', 'TIMEOUT', 'TRANSPORT', 'NO_ADAPTER',
  'CONTEXT_WINDOW_EXCEEDED', 'QUOTA', 'ACCOUNT_QUOTA', 'EMPTY_RESPONSE', 'INVALID_CREDENTIAL',
  'MISSING_CREDENTIAL', 'IMAGE_OFFLOAD_REQUIRED', 'BAD_REQUEST', 'INVALID_ARGS', 'INVARIANT',
  'PI_AI_ERROR', 'STREAM_CLOSED']);

export function safeUpstreamRequestId(value: unknown): string | undefined {
  if (typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(value)
      && !/^(?:sk[-_]|oc[-_]sk[-_]|bearer[_.:-])/i.test(value)) return value;
}

export function sanitizeFailureDiagnostics(value: unknown): FailureDiagnostics {
  const v = value && typeof value === 'object' ? value as Record<string, unknown> : {};
  const out: FailureDiagnostics = {
    source: ['http', 'codex', 'process', 'transport', 'runtime'].includes(String(v.source)) ? v.source as FailureDiagnostics['source'] : 'unknown'
  };
  if (typeof v.modelId === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,199}$/.test(v.modelId)) out.modelId = v.modelId;
  if (['memories', 'material_catalog', 'material_read', 'timeline', 'search_context', 'evidence', 'activity', 'media_activity', 'devices', 'sources', 'source_items', 'source_history', 'file_chunks', 'attribution_context', 'read_image'].includes(String(v.lastTool))) out.lastTool = String(v.lastTool);
  if (types.has(String(v.errorType))) out.errorType = String(v.errorType);
  if (codes.has(String(v.code))) out.code = String(v.code);
  const sdkTerminal = sdkTerminals.find(kind => kind === v.sdkTerminal);
  if (sdkTerminal) out.sdkTerminal = sdkTerminal;
  if (typeof v.sdkErrorCode === 'string' && sdkCodes.has(v.sdkErrorCode)) out.sdkErrorCode = v.sdkErrorCode;
  const requestId = safeUpstreamRequestId(v.upstreamRequestId);
  if (requestId) out.upstreamRequestId = requestId;
  for (const key of ['httpStatus', 'rpcCode', 'exitCode'] as const) {
    const n = v[key];
    if (typeof n === 'number' && Number.isInteger(n) && (key === 'httpStatus' ? n >= 100 && n <= 599 : key === 'exitCode' ? n >= -1 && n <= 255 : n >= -32768 && n <= 32767)) out[key] = n;
  }
  if (['SIGTERM', 'SIGKILL', 'SIGINT', 'SIGABRT', 'SIGSEGV', 'SIGBUS', 'SIGHUP', 'SIGPIPE'].includes(String(v.signal))) out.signal = String(v.signal);
  if (['startup', 'model', 'tool', 'validation', 'cleanup'].includes(String(v.stage))) out.stage = v.stage as FailureDiagnostics['stage'];
  return out;
}
export function errorDiagnostics(error: unknown): FailureDiagnostics {
  const e = error && typeof error === 'object' ? error as {
    diagnostic?: unknown;
    name?: unknown;
    code?: unknown;
    cause?: unknown;
  } : {};
  if (e.diagnostic) return sanitizeFailureDiagnostics({
    ...(e.diagnostic as object),
    errorType: (e.diagnostic as FailureDiagnostics).errorType ?? e.name
  });
  const cause = e.cause && typeof e.cause === 'object' ? e.cause as {
    code?: unknown;
  } : {};
  const code = codes.has(String(e.code)) ? String(e.code) : codes.has(String(cause.code)) ? String(cause.code) : undefined;
  return sanitizeFailureDiagnostics({
    source: code ? 'transport' : 'unknown',
    errorType: types.has(String(e.name)) ? e.name : 'unknown',
    code
  });
}

/** Transport facts only. Never classify free-form provider messages or evidence. */
export type ProviderFailureDetails={category:'transient'|'permanent'|'blocked';code:string;retryAfterMs?:number;executionStarted?:false;admissionWaiting?:true};
export class ProviderFailure extends Error {
 readonly statusCode=502;
 readonly details:ProviderFailureDetails;
 readonly diagnostic?:FailureDiagnostics;
 constructor(details:ProviderFailureDetails,message='The configured processing service did not complete the request.',diagnostic?:FailureDiagnostics){
  super(message);
  this.name='ProviderFailure';
  this.details=details;
  this.diagnostic=diagnostic;
 }
}
export function retryAfterMilliseconds(value:string|null|undefined,now=Date.now()):number|undefined{
 if(!value||value.length>128)return;
 const text=value.trim(),ms=/^\d+$/.test(text)?Number(text)*1000:/^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/.test(text)?Date.parse(text)-now:NaN;
 if(!Number.isFinite(ms))return;return Math.min(7*86400000,Math.max(0,Math.ceil(ms)));
}
export function providerHttpFailure(status:number,retryAfter?:string|null,now=Date.now()):ProviderFailureDetails{
 const delay=retryAfterMilliseconds(retryAfter,now),retry=delay===undefined?{}:{retryAfterMs:delay};
 if(status===401||status===403)return {category:'blocked',code:'provider_authentication'};
 if(status===404)return {category:'blocked',code:'provider_endpoint'};
 if(status>=300&&status<400)return {category:'blocked',code:'provider_redirect'};
 if(status===429)return {category:'transient',code:'rate_limited',...retry};
 if(status===408||status===504)return {category:'transient',code:'provider_timeout',...retry};
 if(status===425||status>=500)return {category:'transient',code:'provider_unavailable',...retry};
 return {category:'permanent',code:status===413?'processing_limit':status===415?'unsupported_format':'provider_request_invalid'};
}
