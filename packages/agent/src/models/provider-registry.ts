import {DEFAULT_MODEL_MAX_TOKENS,isLocalCliProtocol,MODEL_REASONING_EFFORTS,OPENCODE_GO_PROVIDER,type ModelProtocol} from '@mote/shared/models';
import {IMAGE_MAX_BYTES} from '@mote/shared';
import {AgentConfigurationError, type AgentOptions} from '../types.js';

const protocols: ModelProtocol[] = ['deepseek', 'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai', 'codex-app-server', 'cli-plugin'];
const defaults: Record<ModelProtocol, string> = {
  'codex-app-server': '',
  'cli-plugin': '',
  deepseek: 'https://api.deepseek.com/anthropic',
  'openai-completions': 'https://api.openai.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  'anthropic-messages': 'https://api.anthropic.com',
  'google-generative-ai': 'https://generativelanguage.googleapis.com/v1beta',
};
// These providers document the newer Chat Completions output limit field.
// MiniMax: https://platform.minimax.cn/docs/api-reference/text-chat-openai
// Select by explicit provider configuration, never by model-name guessing.
const completionTokenProviders = new Set(['openai', 'azure-openai', 'minimax']);
const forbiddenHeaders = new Set(['host', 'content-length', 'content-type', 'connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'accept-encoding']);
const forbiddenBody = new Set([
  'model', 'messages', 'input', 'prompt', 'instructions', 'system', 'systeminstruction', 'contents',
  'tools', 'toolchoice', 'toolconfig', 'functions', 'functioncall', 'stream', 'streamoptions',
  'maxtokens', 'maxcompletiontokens', 'maxoutputtokens', 'n', 'candidatecount',
  'store', 'background', 'previousresponseid', 'conversation', 'include', 'serviceaccount',
  'apikey', 'baseurl', 'url', 'headers', 'httpoptions', 'fetch',
  'dshsessionlog', 'dshpluginpackages',
]);
const normalizedKey = (key: string) => key.toLowerCase().replace(/[_-]/g, '');
type ConnectionOptions = Pick<AgentOptions, 'protocol' | 'provider' | 'model' | 'baseUrl' | 'reasoningEffort' | 'serviceTier' | 'pluginInstanceId' | 'maxTokens' | 'contextWindow' | 'headers' | 'extraBody' | 'requestTimeoutMs'>;

/** Minimum explicit, labeled fallback when no owner/provider context capacity
 * is available. This is not a claim about any model and must not be presented
 * as exact capacity; 128k is deliberately not assumed. The resolved fallback
 * grows when an explicit output limit would otherwise leave no input room. */
export const CONSERVATIVE_CONTEXT_WINDOW = 98_304;
/** The fallback must still leave room for input above an explicitly requested
 * output limit; it never turns maxTokens into the context window. */
const CONSERVATIVE_INPUT_RESERVE = 8_192;

export interface ModelCapabilities {
  /** Total input-plus-output window, separate from the output limit. */
  contextWindow: number;
  /** Output cap for one request, never used as the input window. */
  maxOutputTokens: number;
  /** `conservative-fallback` means the owner should supply real capacity. */
  contextWindowSource: 'configured' | 'conservative-fallback';
}

/** Resolve capacity separately from maxTokens. Explicit configuration wins;
 * an unrecognized model gets the named conservative fallback instead of a
 * silent 128k assumption. */
export function resolveModelCapabilities(options: Pick<ConnectionOptions, 'contextWindow' | 'maxTokens'>): ModelCapabilities {
  const maxOutputTokens = options.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS;
  if (!Number.isInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 128_000) throw new AgentConfigurationError('Model output limit must be between 1 and 128000 tokens.');
  if (options.contextWindow !== undefined && (!Number.isInteger(options.contextWindow) || options.contextWindow < 1)) throw new AgentConfigurationError('Model context window must be a positive integer.');
  const contextWindow = options.contextWindow ?? Math.max(CONSERVATIVE_CONTEXT_WINDOW, maxOutputTokens + CONSERVATIVE_INPUT_RESERVE);
  if (maxOutputTokens >= contextWindow) throw new AgentConfigurationError('Model output limit must be smaller than its context window.');
  return {contextWindow, maxOutputTokens, contextWindowSource: options.contextWindow === undefined ? 'conservative-fallback' : 'configured'};
}

/** Keep errors value-free: advanced fields can contain credentials. */
export function validateModelOptions(options: ConnectionOptions): void {
  const localCli = options.protocol !== undefined && isLocalCliProtocol(options.protocol);
  if(options.serviceTier!==undefined&&(options.protocol!=='codex-app-server'||!['default','fast'].includes(options.serviceTier)))throw new AgentConfigurationError('This service tier requires Codex App Server.');
  if(options.pluginInstanceId!==undefined&&options.protocol!=='cli-plugin')throw new AgentConfigurationError('Plugin instance selection requires the cli-plugin protocol.');
  if(localCli&&(options.baseUrl||Object.keys(options.headers??{}).length||Object.keys(options.extraBody??{}).length))throw new AgentConfigurationError('Local CLI runtimes use local login and do not accept HTTP endpoints or advanced request parameters.');
  if (options.protocol !== undefined && !protocols.includes(options.protocol)) throw new AgentConfigurationError('Unsupported model protocol.');
  if (options.provider === OPENCODE_GO_PROVIDER.id &&
    ((options.protocol !== undefined && options.protocol !== OPENCODE_GO_PROVIDER.protocol) ||
      (options.baseUrl && options.baseUrl.replace(/\/+$/, '') !== OPENCODE_GO_PROVIDER.baseUrl))) {
    throw new AgentConfigurationError('The OpenCode Go preset requires its Chat Completions endpoint.');
  }
  if (options.reasoningEffort !== undefined && !MODEL_REASONING_EFFORTS.includes(options.reasoningEffort)) throw new AgentConfigurationError('Unsupported reasoning effort.');
  if (!localCli && options.reasoningEffort !== undefined && ['minimal', 'medium', 'xhigh', 'ultra'].includes(options.reasoningEffort)) throw new AgentConfigurationError('This reasoning effort requires a local CLI runtime.');
  if (options.maxTokens !== undefined && (!Number.isInteger(options.maxTokens) || options.maxTokens < 1 || options.maxTokens > 128_000)) throw new AgentConfigurationError('Model output limit must be between 1 and 128000 tokens.');
  if (options.contextWindow !== undefined && (!Number.isInteger(options.contextWindow) || options.contextWindow < 1)) throw new AgentConfigurationError('Model context window must be a positive integer.');
  if (!localCli) resolveModelCapabilities({contextWindow: options.contextWindow, maxTokens: options.maxTokens});
  const requestTimeoutMs = options.requestTimeoutMs;
  if (requestTimeoutMs !== undefined && requestTimeoutMs !== null && (!Number.isInteger(requestTimeoutMs) || requestTimeoutMs < 5_000 || requestTimeoutMs > 600_000)) throw new AgentConfigurationError('Model request timeout must be between 5000 and 600000 milliseconds.');
  if (options.baseUrl) {
    let url: URL;
    try { url = new URL(options.baseUrl); } catch { throw new AgentConfigurationError('Model endpoint must be an absolute HTTP or HTTPS URL.'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new AgentConfigurationError('Model endpoint must use HTTP or HTTPS without credentials, query or fragment.');
    if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new AgentConfigurationError('Remote model endpoints must use HTTPS. HTTP is allowed only on loopback.');
  }
  if (options.headers !== undefined) {
    if (!options.headers || typeof options.headers !== 'object' || Array.isArray(options.headers) || Object.keys(options.headers).length > 32) throw new AgentConfigurationError('Custom headers must be a JSON object with at most 32 entries.');
    for (const [key, value] of Object.entries(options.headers)) {
      if (!/^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/.test(key) || forbiddenHeaders.has(key.toLowerCase()) || key.toLowerCase().startsWith('sec-') || key.toLowerCase().startsWith('proxy-') || typeof value !== 'string' || value.length > 8192 || /[^\x20-\x7e\x80-\xff]/.test(value)) throw new AgentConfigurationError('Custom headers contain an invalid or protected transport header.');
    }
    if (Buffer.byteLength(JSON.stringify(options.headers)) > 32_768) throw new AgentConfigurationError('Custom headers exceed 32 KiB.');
  }
  if (options.extraBody !== undefined) {
    if (!options.extraBody || typeof options.extraBody !== 'object' || Array.isArray(options.extraBody)) throw new AgentConfigurationError('Extra model parameters must be a JSON object.');
    let count = 0;
    const visit = (value: unknown, depth: number): void => {
      if (++count > 4096 || depth > 12) throw new AgentConfigurationError('Extra model parameters exceed the structure limit.');
      if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return;
      if (!value || typeof value !== 'object') throw new AgentConfigurationError('Extra model parameters must contain JSON values only.');
      if (Array.isArray(value)) { for (const item of value) visit(item, depth + 1); return; }
      if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) throw new AgentConfigurationError('Extra model parameters must contain JSON values only.');
      for (const [key, item] of Object.entries(value)) {
        if (['__proto__', 'prototype', 'constructor'].includes(key) || forbiddenBody.has(normalizedKey(key))) throw new AgentConfigurationError('Extra model parameters cannot replace agent input, tools, transport or response limits.');
        visit(item, depth + 1);
      }
    };
    visit(options.extraBody, 0);
    if (Buffer.byteLength(JSON.stringify(options.extraBody)) > 32_768) throw new AgentConfigurationError('Extra model parameters exceed 32 KiB.');
  }
}

export function modelConnection(options: ConnectionOptions) {
  validateModelOptions(options);
  const preset = options.provider === OPENCODE_GO_PROVIDER.id ? OPENCODE_GO_PROVIDER : undefined;
  const protocol = options.protocol ?? preset?.protocol ?? 'deepseek';
  const suppliedBaseUrl = (options.baseUrl || preset?.baseUrl || defaults[protocol]).replace(/\/+$/, '');
  const baseUrl = suppliedBaseUrl;
  const effort = options.reasoningEffort ?? (protocol === 'deepseek' ? 'high' : 'auto');
  const route = protocol === 'deepseek' ? 'deepseek-official' : protocol === 'google-generative-ai' ? 'google' : 'mote-model';
  return {protocol, baseUrl, effort, route};
}

/** Prevent upstream profile defaults from uploading additional host/session metadata. */
export function harnessPrivacyEntries(): unknown[] {
  return ['session-log-deepseek', 'plugin-package-inventory-deepseek'].map(id => ({id, disabled: true}));
}

/** Route selection is explicit protocol configuration, never semantic dispatch. */
export function modelRuntimeEntries(options: ConnectionOptions): unknown[] {
  if(options.protocol==='codex-app-server'||options.protocol==='cli-plugin')throw new AgentConfigurationError('Local CLI runtimes do not use the HTTP model runtime.');
  const {protocol, baseUrl, effort, route} = modelConnection(options);
  const capability = resolveModelCapabilities(options);
  const maxTokens = capability.maxOutputTokens;
  const requestTimeoutMs = options.requestTimeoutMs;
  const model = {id: options.model!, name: options.model!, contextWindow: capability.contextWindow, maxTokens};
  if (protocol === 'deepseek') return [{id: 'llm-deepseek', config: {
    ...(effort === 'auto' ? {thinking: 'disabled'} : {thinking: effort === 'off' ? 'disabled' : 'enabled', reasoningEffort: effort}),
    maxTokens, streamIdleTimeoutMs: Math.max(30_000, requestTimeoutMs ?? 30_000), baseURL: baseUrl,
    models: [{...model, inputModalities: ['text', 'image']}],
  }}];
  return [
    {id: 'llm-deepseek', disabled: true},
    {insert: [{id: 'mote-llm', name: import.meta.resolve('@deepseek-ai/dsh-llm-pi-ai'), config: {providers: {
      [route]: {
        ...(protocol === 'google-generative-ai' ? {} : {api: protocol}),
        apiKeyEnv: 'MOTE_MODEL_API_KEY', baseURL: baseUrl,
        requestImageMaxBytes: IMAGE_MAX_BYTES,
        models: [{...model, input: ['text','image'], reasoningEfforts: effort === 'auto' ? false : {off: null, low: 'low', high: 'high', max: 'max'}}],
        ...(effort === 'auto' ? {} : {reasoning: effort}),
        ...(protocol === 'openai-completions' ? {compat: {supportsStore: false, supportsDeveloperRole: false, supportsReasoningEffort: effort !== 'auto', maxTokensField: completionTokenProviders.has(options.provider ?? '') ? 'max_completion_tokens' : 'max_tokens'}} : {}),
        transport: 'sse', streamIdleTimeoutMs: Math.max(30_000, requestTimeoutMs ?? 30_000),
      },
    }}}]},
  ];
}
