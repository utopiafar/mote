import {createHash} from 'node:crypto';
import {createParser} from 'eventsource-parser';
import {
  ProviderFailure,
  errorDiagnostics,
  providerHttpFailure,
  safeUpstreamRequestId,
  type FailureDiagnostics,
  type TokenUsage,
} from '@mote/shared';
import {DEFAULT_MODEL_MAX_TOKENS, DEFAULT_MODEL_REQUEST_TIMEOUT_MS, OPENCODE_GO_PROVIDER, type ModelProtocol} from '@mote/shared/models';
import type {RuntimeOutcome, RuntimeToolDefinition, RuntimeToolPayload} from '../runtime/contracts.js';
import {AgentProviderError, AgentResponseError, AgentTimeoutError, type AgentOptions, type AgentProgress} from '../types.js';
import {AgentYieldError} from '../host-controls.js';
import {ContextToolError} from '../tool-errors.js';
import {contextWatermarks, estimateSerializedTokens} from './context-budget.js';
import {openCodeRequestMeasurement, type ObserveOpenCodeUsage} from './opencode-usage.js';
import {modelConnection, resolveTaskBudget, type ModelTaskKind} from './provider-registry.js';
import {createRequestBudget, TOOL_IMAGE_FOLLOW_UP_PREFIX} from './request-budget.js';

const MAX_RESPONSE_BYTES = 16 * 1024 * 1024;
const MAX_TOOL_TURNS = 64;
const TOOL_TURN_WRAP_UP = 'The host tool turn budget for this run is exhausted. Stop calling tools now. Answer the original request from the evidence already delivered in this conversation, cite only those original IDs, and state plainly which parts remain unverified or unread. Do not claim a search was exhaustive.';
const COMPLETION_TOKEN_PROVIDERS = new Set(['openai', 'azure-openai', 'minimax']);
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504, 529]);
const DEFAULT_MAX_TURN_RETRIES = 2;
const DEFAULT_RETRY_BASE_DELAY_MS = 400;
const MAX_INLINE_RETRY_AFTER_MS = 5_000;
const DEFAULT_PROACTIVE_COMPACTION_MIN_CHARS = 4_000;
const SERIAL_ONLY_TOOLS = new Set([
  'read_image',
  'write_report_file',
  'edit_report_file',
  'capability_discover',
  'capability_execute',
  'bash',
  'write',
  '_image_delivery',
  '_ready',
]);

export interface HttpToolCall {
  readonly callId: string;
  readonly name: string;
  readonly arguments: Record<string, unknown>;
}

export interface HttpRunnerOptions extends Pick<
  AgentOptions,
  'protocol' | 'provider' | 'model' | 'baseUrl' | 'apiKey' | 'headers' | 'extraBody' | 'reasoningEffort' | 'maxTokens' | 'contextWindow' | 'requestTimeoutMs'
> {
  readonly taskKind?: ModelTaskKind | 'import';
  readonly outputReserve?: number;
  readonly systemPrompt: string;
  readonly tools: readonly RuntimeToolDefinition[];
  readonly sessionId?: string;
  readonly fetchImpl?: typeof fetch;
  readonly authorizeRequest?: (signal?: AbortSignal) => void | Promise<void>;
  readonly onUsage?: (usage: TokenUsage) => void;
  readonly onProgress?: (progress: AgentProgress) => void;
  readonly onAssistantTokens?: (tokens: number) => void;
  readonly onContextHeadroom?: (remainingTokens: number) => void;
  readonly onTextDelta?: (delta: string) => void;
  readonly onTextReset?: () => void;
  readonly onOpenCodeUsage?: ObserveOpenCodeUsage;
  readonly serialTools?: ReadonlySet<string>;
  readonly maxTurnRetries?: number;
  readonly retryBaseDelayMs?: number;
  readonly proactiveCompactionMinChars?: number;
  readonly executeTool: (call: HttpToolCall, signal: AbortSignal) => Promise<RuntimeToolPayload>;
}

interface ParsedTurn {
  text: string;
  reasoning?: string;
  reasoningBlocks?: Array<Record<string, unknown>>;
  reasoningDetails?: Array<Record<string, unknown>>;
  toolCalls: Array<{id: string; name: string; arguments: Record<string, unknown>; rawArguments: string; parseError?: boolean; thoughtSignature?: string}>;
  finishReason: 'stop' | 'tool_calls' | 'max_tokens';
  usage?: Partial<TokenUsage>;
}

/** Convert an already Host-projected tool result into RuntimeToolPayload. */
export function contextToolPayload(value: unknown): RuntimeToolPayload {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {text: JSON.stringify(value)};
  const {image, imageDelivery: _token, ...body} = value as Record<string, unknown>;
  if (!image) return {text: JSON.stringify(body)};
  if (typeof image !== 'object' || typeof (image as {mimeType?: unknown}).mimeType !== 'string' || typeof (image as {data?: unknown}).data !== 'string' || typeof _token !== 'string') {
    throw new AgentResponseError('The native context tools could not be verified or delivered.', 'tools_unverified');
  }
  const {mimeType, data} = image as {mimeType: string; data: string};
  return {
    text: JSON.stringify({...body, ...(body.imageView && typeof body.imageView === 'object' ? {imageView: {...body.imageView, delivery: 'prepared'}} : {})}),
    images: [{mimeType, data}],
  };
}

function mergeExtraBody(base: Record<string, unknown>, extra?: Record<string, unknown>): Record<string, unknown> {
  if (!extra) return base;
  const result = {...base};
  for (const [key, value] of Object.entries(extra)) {
    result[key] = value && typeof value === 'object' && !Array.isArray(value) && result[key] && typeof result[key] === 'object' && !Array.isArray(result[key])
      ? mergeExtraBody(result[key] as Record<string, unknown>, value as Record<string, unknown>)
      : value;
  }
  return result;
}

function upstreamFailure(response: Response): FailureDiagnostics {
  const upstreamRequestId = ['x-request-id', 'request-id', 'apim-request-id']
    .map(header => safeUpstreamRequestId(response.headers.get(header)))
    .find(Boolean);
  return {source: 'http', stage: 'model', httpStatus: response.status, ...(upstreamRequestId ? {upstreamRequestId} : {})};
}

function contextOverflowFailure(response: Response): AgentProviderError {
  return new AgentProviderError({category: 'permanent', code: 'processing_limit'}, {
    ...upstreamFailure(response), code: 'context_length_exceeded',
  });
}

// Inspect only provider error fields. Never persist the message or match
// arbitrary response content (which can contain quoted owner input).
function contextOverflowError(value: unknown): boolean {
  const matches = (text: unknown) => typeof text === 'string' &&
    /prompt (?:is )?too long|exceeds? (?:the )?maximum context|maximum context length|too many tokens|context (?:length|window) (?:limit )?exceeded/i.test(text);
  if (!value || typeof value !== 'object') return matches(value);
  const row = value as Record<string, unknown>;
  const nested = row.error && typeof row.error === 'object' ? row.error as Record<string, unknown> : undefined;
  return [row.code, row.type, row.stop_reason, nested?.code, nested?.type].some(code =>
    code === 'context_length_exceeded' || code === 'context_window_exceeded' || code === 'input_too_large' ||
    code === 'contextWindowExceeded' || code === 'model_context_window_exceeded'
  ) || matches(nested?.message) || matches(row.message) || matches(row.error);
}

async function isContextOverflow(response: Response): Promise<boolean> {
  if (response.status === 413) return true;
  if (response.status !== 400 && response.status !== 422) return false;
  try {
    const text = await readBoundedResponse(response);
    try { return contextOverflowError(JSON.parse(text)); }
    catch { return contextOverflowError(text.slice(0, 16384)); }
  } catch {
    return false;
  }
}

function parseToolArguments(raw: string): {arguments: Record<string, unknown>; parseError?: true} {
  if (!raw.trim()) return {arguments: {}};
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return {arguments: parsed as Record<string, unknown>};
    }
    return {arguments: {}, parseError: true};
  } catch {
    return {arguments: {}, parseError: true};
  }
}

function nonNegInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? Math.trunc(value) : undefined;
}

async function readBoundedResponse(
  response: Response,
  measurement?: ReturnType<typeof openCodeRequestMeasurement>,
  onSseEvent?: (eventName: string, data: string) => void,
  onLimitExceeded?: () => void,
): Promise<string> {
  if (!response.body) {
    await measurement?.finish();
    return '';
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const chunks: string[] = [];
  let received = 0;
  const parser = onSseEvent
    ? createParser({
        onEvent(event) {
          onSseEvent(event.event ?? '', event.data);
        },
      })
    : undefined;
  try {
    for (;;) {
      const {done, value} = await reader.read();
      if (done) break;
      received += value.byteLength;
      if (received > MAX_RESPONSE_BYTES) {
        onLimitExceeded?.();
        await reader.cancel().catch(() => undefined);
        throw new AgentProviderError({category: 'permanent', code: 'processing_limit'}, {source: 'http', stage: 'model', code: 'response_too_large'});
      }
      measurement?.read(value);
      const text = decoder.decode(value, {stream: true});
      if (parser) parser.feed(text);
      else chunks.push(text);
    }
    const tail = decoder.decode();
    if (tail) {
      if (parser) parser.feed(tail);
      else chunks.push(tail);
    }
    await measurement?.finish();
    return chunks.join('');
  } catch (error) {
    await reader.cancel().catch(() => undefined);
    await measurement?.finish();
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function parseAnthropicResponse(
  response: Response,
  measurement?: ReturnType<typeof openCodeRequestMeasurement>,
  onLimitExceeded?: () => void,
  onTextDelta?: (delta: string) => void,
): Promise<ParsedTurn> {
  const isSse = (response.headers.get('content-type') ?? '').includes('text/event-stream');
  if (!isSse) {
    const raw = await readBoundedResponse(response, measurement, undefined, onLimitExceeded);
    const data = JSON.parse(raw) as {
      content?: Array<Record<string, unknown>>;
      stop_reason?: string;
      usage?: Record<string, unknown>;
    };
    if (data.stop_reason === 'model_context_window_exceeded' || ('error' in data && contextOverflowError(data))) throw contextOverflowFailure(response);
    let text = '';
    const reasoningParts: string[] = [];
    const reasoningBlocks: Array<Record<string, unknown>> = [];
    const toolCalls: ParsedTurn['toolCalls'] = [];
    for (const block of data.content ?? []) {
      if (block.type === 'text' && typeof block.text === 'string') text += block.text;
      else if (block.type === 'thinking' && typeof block.thinking === 'string') {
        reasoningParts.push(block.thinking);
        reasoningBlocks.push(block);
      } else if (block.type === 'tool_use' && typeof block.id === 'string' && typeof block.name === 'string') {
        const validInput = block.input === undefined || (block.input !== null && typeof block.input === 'object' && !Array.isArray(block.input));
        const input = validInput && block.input ? block.input as Record<string, unknown> : {};
        toolCalls.push({id: block.id, name: block.name, arguments: input, rawArguments: JSON.stringify(block.input ?? {}), ...(validInput ? {} : {parseError: true})});
      }
    }
    const u = data.usage ?? {};
    const rawInput = nonNegInt(u.input_tokens);
    const outputTokens = nonNegInt(u.output_tokens);
    const cacheReadTokens = nonNegInt(u.cache_read_input_tokens);
    const cacheWriteTokens = nonNegInt(u.cache_creation_input_tokens);
    const inputTokens = rawInput !== undefined || cacheReadTokens !== undefined || cacheWriteTokens !== undefined
      ? (rawInput ?? 0) + (cacheReadTokens ?? 0) + (cacheWriteTokens ?? 0)
      : undefined;
    const finishReason = data.stop_reason === 'max_tokens' ? 'max_tokens' : toolCalls.length ? 'tool_calls' : 'stop';
    return {
      text,
      ...(reasoningParts.length ? {reasoning: reasoningParts.join(''), reasoningBlocks} : {}),
      toolCalls,
      finishReason,
      ...(inputTokens !== undefined || outputTokens !== undefined ? {usage: {inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens}} : {}),
    };
  }

  let text = '';
  let stopReason = '';
  const blocks = new Map<number, {type: string; id?: string; name?: string; text: string; thinking: string; signature?: string; inputJson: string}>();
  const usage: Partial<TokenUsage> = {};
  let rawInputTokens: number | undefined;
  await readBoundedResponse(response, measurement, (_event, payload) => {
    if (!payload || payload === '[DONE]') return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(payload) as Record<string, unknown>; } catch { return; }
    const type = msg.type;
    if (type === 'message_start') {
      const u = ((msg.message as Record<string, unknown> | undefined)?.usage ?? {}) as Record<string, unknown>;
      if (nonNegInt(u.input_tokens) !== undefined) rawInputTokens = nonNegInt(u.input_tokens);
      if (nonNegInt(u.cache_read_input_tokens) !== undefined) usage.cacheReadTokens = nonNegInt(u.cache_read_input_tokens);
      if (nonNegInt(u.cache_creation_input_tokens) !== undefined) usage.cacheWriteTokens = nonNegInt(u.cache_creation_input_tokens);
      if (nonNegInt(u.output_tokens) !== undefined) usage.outputTokens = nonNegInt(u.output_tokens);
    } else if (type === 'content_block_start') {
      const idx = Number(msg.index ?? 0);
      const block = (msg.content_block ?? {}) as Record<string, unknown>;
      blocks.set(idx, {
        type: String(block.type ?? ''),
        id: typeof block.id === 'string' ? block.id : undefined,
        name: typeof block.name === 'string' ? block.name : undefined,
        text: typeof block.text === 'string' ? block.text : '',
        thinking: typeof block.thinking === 'string' ? block.thinking : '',
        signature: typeof block.signature === 'string' ? block.signature : undefined,
        inputJson: block.input && typeof block.input === 'object' && Object.keys(block.input as object).length ? JSON.stringify(block.input) : '',
      });
    } else if (type === 'content_block_delta') {
      const idx = Number(msg.index ?? 0);
      const entry = blocks.get(idx);
      const delta = (msg.delta ?? {}) as Record<string, unknown>;
      if (!entry) return;
      if (delta.type === 'text_delta' && typeof delta.text === 'string') {
        entry.text += delta.text;
        if (delta.text) onTextDelta?.(delta.text);
      }
      else if (delta.type === 'thinking_delta' && typeof delta.thinking === 'string') entry.thinking += delta.thinking;
      else if (delta.type === 'signature_delta' && typeof delta.signature === 'string') entry.signature = (entry.signature ?? '') + delta.signature;
      else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') entry.inputJson += delta.partial_json;
    } else if (type === 'message_delta') {
      const delta = (msg.delta ?? {}) as Record<string, unknown>;
      if (typeof delta.stop_reason === 'string') stopReason = delta.stop_reason;
      const u = (msg.usage ?? {}) as Record<string, unknown>;
      if (nonNegInt(u.output_tokens) !== undefined) usage.outputTokens = nonNegInt(u.output_tokens);
      if (nonNegInt(u.input_tokens) !== undefined) rawInputTokens = nonNegInt(u.input_tokens);
      if (nonNegInt(u.cache_read_input_tokens) !== undefined) usage.cacheReadTokens = nonNegInt(u.cache_read_input_tokens);
      if (nonNegInt(u.cache_creation_input_tokens) !== undefined) usage.cacheWriteTokens = nonNegInt(u.cache_creation_input_tokens);
    } else if (type === 'error') {
      if (contextOverflowError(msg)) throw contextOverflowFailure(response);
      throw new AgentProviderError(undefined, {source: 'http', stage: 'model', code: String((msg.error as Record<string, unknown> | undefined)?.type ?? 'stream_error')});
    }
  }, onLimitExceeded);
  if (stopReason === 'model_context_window_exceeded') throw contextOverflowFailure(response);
  if (rawInputTokens !== undefined || usage.cacheReadTokens !== undefined || usage.cacheWriteTokens !== undefined) {
    usage.inputTokens = (rawInputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0);
  }

  const reasoningParts: string[] = [];
  const reasoningBlocks: Array<Record<string, unknown>> = [];
  const toolCalls: ParsedTurn['toolCalls'] = [];
  for (const [, block] of [...blocks.entries()].sort((a, b) => a[0] - b[0])) {
    if (block.type === 'text') text += block.text;
    else if (block.type === 'thinking') {
      reasoningParts.push(block.thinking);
      reasoningBlocks.push({type: 'thinking', thinking: block.thinking, ...(block.signature ? {signature: block.signature} : {})});
    } else if (block.type === 'tool_use' && block.id && block.name) {
      const rawArguments = block.inputJson || '{}';
      const parsed = parseToolArguments(rawArguments);
      toolCalls.push({id: block.id, name: block.name, arguments: parsed.arguments, rawArguments, ...(parsed.parseError ? {parseError: true} : {})});
    }
  }
  const finishReason = stopReason === 'max_tokens' ? 'max_tokens' : toolCalls.length ? 'tool_calls' : 'stop';
  return {
    text,
    ...(reasoningParts.length ? {reasoning: reasoningParts.join(''), reasoningBlocks} : {}),
    toolCalls,
    finishReason,
    ...(usage.inputTokens !== undefined || usage.outputTokens !== undefined ? {usage} : {}),
  };
}

async function parseOpenAiCompletionsResponse(
  response: Response,
  measurement?: ReturnType<typeof openCodeRequestMeasurement>,
  onLimitExceeded?: () => void,
  onTextDelta?: (delta: string) => void,
): Promise<ParsedTurn> {
  const isSse = (response.headers.get('content-type') ?? '').includes('text/event-stream');
  const extractUsage = (u: Record<string, unknown> | undefined): Partial<TokenUsage> | undefined => {
    if (!u) return undefined;
    const inputTokens = nonNegInt(u.prompt_tokens);
    const outputTokens = nonNegInt(u.completion_tokens);
    const cacheReadTokens = nonNegInt((u.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens ?? u.prompt_cache_hit_tokens);
    const reasoningTokens = nonNegInt((u.completion_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens);
    if (inputTokens === undefined && outputTokens === undefined) return undefined;
    return {inputTokens, outputTokens, cacheReadTokens, reasoningTokens};
  };

  if (!isSse) {
    const raw = await readBoundedResponse(response, measurement, undefined, onLimitExceeded);
    const data = JSON.parse(raw) as {choices?: Array<{message?: Record<string, unknown>; finish_reason?: string}>; usage?: Record<string, unknown>};
    if ('error' in data && contextOverflowError(data)) throw contextOverflowFailure(response);
    const choice = data.choices?.[0];
    const message = choice?.message ?? {};
    const text = typeof message.content === 'string' ? message.content : '';
    const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content : typeof message.reasoning === 'string' ? message.reasoning : undefined;
    const toolCalls: ParsedTurn['toolCalls'] = [];
    for (const tc of Array.isArray(message.tool_calls) ? message.tool_calls as Array<Record<string, unknown>> : []) {
      const fn = (tc.function ?? {}) as Record<string, unknown>;
      if (typeof tc.id === 'string' && typeof fn.name === 'string') {
        const rawArguments = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
        const parsed = parseToolArguments(rawArguments);
        toolCalls.push({id: tc.id, name: fn.name, arguments: parsed.arguments, rawArguments, ...(parsed.parseError ? {parseError: true} : {})});
      }
    }
    const finishReason = choice?.finish_reason === 'length' ? 'max_tokens' : toolCalls.length ? 'tool_calls' : 'stop';
    return {text, ...(reasoning ? {reasoning} : {}), toolCalls, finishReason, usage: extractUsage(data.usage)};
  }

  let text = '';
  let reasoning = '';
  let finish = '';
  const calls = new Map<number, {id: string; name: string; rawArguments: string}>();
  const detailMap = new Map<string, Record<string, unknown>>();
  let usage: Partial<TokenUsage> | undefined;
  await readBoundedResponse(response, measurement, (_event, payload) => {
    if (!payload || payload === '[DONE]') return;
    let chunk: Record<string, unknown>;
    try { chunk = JSON.parse(payload) as Record<string, unknown>; } catch { return; }
    if (chunk.error && contextOverflowError(chunk)) throw contextOverflowFailure(response);
    if (chunk.usage && typeof chunk.usage === 'object') usage = extractUsage(chunk.usage as Record<string, unknown>) ?? usage;
    const choice = Array.isArray(chunk.choices) ? chunk.choices[0] as Record<string, unknown> | undefined : undefined;
    if (!choice) return;
    if (typeof choice.finish_reason === 'string' && choice.finish_reason) finish = choice.finish_reason;
    const delta = (choice.delta ?? {}) as Record<string, unknown>;
    if (typeof delta.content === 'string') {
      text += delta.content;
      if (delta.content) onTextDelta?.(delta.content);
    }
    if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
    else if (typeof delta.reasoning === 'string') reasoning += delta.reasoning;
    if (Array.isArray(delta.reasoning_details)) {
      for (const detail of delta.reasoning_details as Array<Record<string, unknown>>) {
        const key = `${String(detail.type ?? '')}:${String(detail.index ?? detailMap.size)}`;
        const prev = detailMap.get(key);
        if (prev && detail.type === 'reasoning.text' && typeof detail.text === 'string') {
          prev.text = `${typeof prev.text === 'string' ? prev.text : ''}${detail.text}`;
          if (typeof detail.signature === 'string') prev.signature = detail.signature;
        } else {
          detailMap.set(key, {...detail});
        }
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tc of delta.tool_calls as Array<Record<string, unknown>>) {
        const idx = Number(tc.index ?? 0);
        const existing = calls.get(idx) ?? {id: '', name: '', rawArguments: ''};
        if (typeof tc.id === 'string' && tc.id) existing.id = tc.id;
        const fn = (tc.function ?? {}) as Record<string, unknown>;
        if (typeof fn.name === 'string' && fn.name) existing.name += fn.name;
        if (typeof fn.arguments === 'string') existing.rawArguments += fn.arguments;
        calls.set(idx, existing);
      }
    }
  }, onLimitExceeded);
  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .filter(([, entry]) => entry.id && entry.name)
    .map(([, entry]) => {
      const parsed = parseToolArguments(entry.rawArguments);
      return {id: entry.id, name: entry.name, arguments: parsed.arguments, rawArguments: entry.rawArguments || '{}', ...(parsed.parseError ? {parseError: true} : {})};
    });
  const finishReason = finish === 'length' ? 'max_tokens' : toolCalls.length ? 'tool_calls' : 'stop';
  const reasoningDetails = detailMap.size ? [...detailMap.values()] : undefined;
  return {text, ...(reasoning ? {reasoning} : {}), ...(reasoningDetails ? {reasoningDetails} : {}), toolCalls, finishReason, usage};
}

async function parseOpenAiResponsesResponse(
  response: Response,
  measurement?: ReturnType<typeof openCodeRequestMeasurement>,
  onTextDelta?: (delta: string) => void,
): Promise<ParsedTurn> {
  const isSse = (response.headers.get('content-type') ?? '').includes('text/event-stream');
  const parsePayload = (data: Record<string, unknown>): ParsedTurn => {
    if (data.error && contextOverflowError(data)) throw contextOverflowFailure(response);
    let text = '';
    const reasoningBlocks: Array<Record<string, unknown>> = [];
    const toolCalls: ParsedTurn['toolCalls'] = [];
    for (const item of Array.isArray(data.output) ? data.output as Array<Record<string, unknown>> : []) {
      if (item.type === 'reasoning') {
        reasoningBlocks.push(item);
      } else if (item.type === 'message' && Array.isArray(item.content)) {
        for (const part of item.content as Array<Record<string, unknown>>) {
          if ((part.type === 'output_text' || part.type === 'text') && typeof part.text === 'string') text += part.text;
        }
      } else if (item.type === 'function_call' && typeof item.call_id === 'string' && typeof item.name === 'string') {
        const rawArguments = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {});
        const parsed = parseToolArguments(rawArguments);
        toolCalls.push({id: item.call_id, name: item.name, arguments: parsed.arguments, rawArguments, ...(parsed.parseError ? {parseError: true} : {})});
      }
    }
    const u = (data.usage ?? {}) as Record<string, unknown>;
    const inputTokens = nonNegInt(u.input_tokens);
    const outputTokens = nonNegInt(u.output_tokens);
    const cacheReadTokens = nonNegInt((u.input_tokens_details as Record<string, unknown> | undefined)?.cached_tokens);
    const reasoningTokens = nonNegInt((u.output_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens);
    const incompleteReason = (data.incomplete_details as Record<string, unknown> | undefined)?.reason;
    const finishReason = data.status === 'incomplete' && incompleteReason === 'max_output_tokens' ? 'max_tokens' : toolCalls.length ? 'tool_calls' : 'stop';
    return {
      text,
      ...(reasoningBlocks.length ? {reasoningBlocks} : {}),
      toolCalls,
      finishReason,
      ...(inputTokens !== undefined || outputTokens !== undefined ? {usage: {inputTokens, outputTokens, cacheReadTokens, reasoningTokens}} : {}),
    };
  };

  if (!isSse) {
    const raw = await readBoundedResponse(response, measurement);
    return parsePayload(JSON.parse(raw) as Record<string, unknown>);
  }

  let completedResponse: Record<string, unknown> | undefined;
  let text = '';
  const calls = new Map<string, {id: string; name: string; rawArguments: string}>();
  await readBoundedResponse(response, measurement, (eventName, payload) => {
    if (!payload || payload === '[DONE]') return;
    let msg: Record<string, unknown>;
    try { msg = JSON.parse(payload) as Record<string, unknown>; } catch { return; }
    const type = String(msg.type ?? eventName);
    if ((type === 'error' && contextOverflowError(msg)) || (type === 'response.failed' && contextOverflowError(msg.response))) throw contextOverflowFailure(response);
    if (type === 'response.completed' || type === 'response.incomplete') {
      if (msg.response && typeof msg.response === 'object') completedResponse = msg.response as Record<string, unknown>;
    } else if (type === 'response.output_text.delta' && typeof msg.delta === 'string') {
      text += msg.delta;
      if (msg.delta) onTextDelta?.(msg.delta);
    } else if (type === 'response.output_item.added' || type === 'response.output_item.done') {
      const item = (msg.item ?? {}) as Record<string, unknown>;
      if (item.type === 'function_call' && typeof item.call_id === 'string' && typeof item.name === 'string') {
        const rawArguments = typeof item.arguments === 'string' ? item.arguments : '';
        calls.set(item.call_id, {id: item.call_id, name: item.name, rawArguments});
      }
    } else if (type === 'response.function_call_arguments.delta' && typeof msg.call_id === 'string' && typeof msg.delta === 'string') {
      const entry = calls.get(msg.call_id);
      if (entry) entry.rawArguments += msg.delta;
    }
  });
  if (completedResponse) return parsePayload(completedResponse);
  const toolCalls = [...calls.values()].map(entry => {
    const parsed = parseToolArguments(entry.rawArguments);
    return {
      id: entry.id, name: entry.name, arguments: parsed.arguments, rawArguments: entry.rawArguments || '{}', ...(parsed.parseError ? {parseError: true} : {}),
    };
  });
  return {text, toolCalls, finishReason: toolCalls.length ? 'tool_calls' : 'stop'};
}

async function parseGoogleResponse(
  response: Response,
  measurement?: ReturnType<typeof openCodeRequestMeasurement>,
  onTextDelta?: (delta: string) => void,
): Promise<ParsedTurn> {
  const isSse = (response.headers.get('content-type') ?? '').includes('text/event-stream');
  let text = '';
  let finish = '';
  const toolCalls: ParsedTurn['toolCalls'] = [];
  let usage: Partial<TokenUsage> | undefined;
  let seq = 0;

  const consumeChunk = (data: Record<string, unknown>) => {
    if (data.error && contextOverflowError(data)) throw contextOverflowFailure(response);
    const candidate = Array.isArray(data.candidates) ? data.candidates[0] as Record<string, unknown> | undefined : undefined;
    if (typeof candidate?.finishReason === 'string' && candidate.finishReason) finish = candidate.finishReason;
    const parts = (candidate?.content as Record<string, unknown> | undefined)?.parts;
    if (Array.isArray(parts)) {
      for (const part of parts as Array<Record<string, unknown>>) {
        if (typeof part.text === 'string' && !part.thought) {
          text += part.text;
          if (part.text) onTextDelta?.(part.text);
        }
        if (part.functionCall && typeof part.functionCall === 'object') {
          const fc = part.functionCall as Record<string, unknown>;
          if (typeof fc.name === 'string') {
            const validArgs = fc.args === undefined || (fc.args !== null && typeof fc.args === 'object' && !Array.isArray(fc.args));
            const args = validArgs && fc.args ? fc.args as Record<string, unknown> : {};
            toolCalls.push({
              id: typeof fc.id === 'string' ? fc.id : `call_${++seq}`,
              name: fc.name,
              arguments: args,
              rawArguments: JSON.stringify(fc.args ?? {}),
              ...(validArgs ? {} : {parseError: true}),
              ...(typeof part.thoughtSignature === 'string' ? {thoughtSignature: part.thoughtSignature} : {}),
            });
          }
        }
      }
    }
    const meta = data.usageMetadata as Record<string, unknown> | undefined;
    if (meta) {
      const inputTokens = nonNegInt(meta.promptTokenCount);
      const outputTokens = nonNegInt(meta.candidatesTokenCount);
      const cacheReadTokens = nonNegInt(meta.cachedContentTokenCount);
      const reasoningTokens = nonNegInt(meta.thoughtsTokenCount);
      if (inputTokens !== undefined || outputTokens !== undefined) {
        usage = {inputTokens, outputTokens, cacheReadTokens, reasoningTokens};
      }
    }
  };

  if (!isSse) {
    const raw = await readBoundedResponse(response, measurement);
    consumeChunk(JSON.parse(raw) as Record<string, unknown>);
  } else {
    await readBoundedResponse(response, measurement, (_event, payload) => {
      if (!payload || payload === '[DONE]') return;
      let data: Record<string, unknown>;
      try { data = JSON.parse(payload); } catch { return; /* ignore keepalive */ }
      if (data) consumeChunk(data);
    });
  }
  const finishReason = finish === 'MAX_TOKENS' ? 'max_tokens' : toolCalls.length ? 'tool_calls' : 'stop';
  return {text, toolCalls, finishReason, usage};
}

function buildEndpointAndHeaders(
  protocol: ModelProtocol,
  baseUrl: string,
  model: string,
  options: HttpRunnerOptions,
  openCodeGo: boolean,
): {url: string; headers: Record<string, string>} {
  const prefix = baseUrl.replace(/\/+$/, '');
  const headers: Record<string, string> = {'content-type': 'application/json', ...(options.headers ?? {})};
  const apiKey = options.apiKey || 'mote-local-no-auth';
  let url: string;
  if (protocol === 'deepseek' || protocol === 'anthropic-messages') {
    url = prefix + (prefix.endsWith('/v1') ? '/messages' : '/v1/messages');
    headers['x-api-key'] = apiKey;
    headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
  } else if (protocol === 'openai-completions') {
    url = prefix + '/chat/completions';
    if (options.provider === 'azure-openai') headers['api-key'] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;
  } else if (protocol === 'openai-responses') {
    url = prefix + '/responses';
    if (options.provider === 'azure-openai') headers['api-key'] = apiKey;
    else headers.authorization = `Bearer ${apiKey}`;
  } else {
    url = `${prefix}/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`;
    headers['x-goog-api-key'] = apiKey;
  }
  if (openCodeGo && options.sessionId) {
    headers['x-opencode-session'] = createHash('sha256').update('mote:opencode-go:').update(options.sessionId).digest('hex');
    headers['user-agent'] = 'Mote';
  }
  return {url, headers};
}

function waitAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) {
    signal.throwIfAborted();
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener('abort', onAbort, {once: true});
  });
}

function markAnthropicMessageCache(message: Record<string, unknown>): void {
  if (typeof message.content === 'string') {
    if (!message.content) return;
    message.content = [{type: 'text', text: message.content, cache_control: {type: 'ephemeral'}}];
    return;
  }
  if (Array.isArray(message.content) && message.content.length > 0) {
    const last = message.content[message.content.length - 1];
    if (last && typeof last === 'object' && !Array.isArray(last)) {
      (last as Record<string, unknown>).cache_control = {type: 'ephemeral'};
    }
  }
}

/** Direct in-process HTTP multi-turn conversation runner for all 5 HTTP LLM protocols.
 * Zero child processes, zero loopback servers, zero global fetch monkey-patching. */
export function createHttpConversation(options: HttpRunnerOptions) {
  const connection = modelConnection(options);
  const protocol = connection.protocol;
  const taskKind = options.taskKind ?? 'chat';
  const maxTokens = options.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS;
  const capacity = options.contextWindow !== undefined && options.outputReserve !== undefined
    ? {contextWindow: options.contextWindow, outputReserve: options.outputReserve}
    : resolveTaskBudget({...options, taskKind: taskKind === 'import' ? undefined : taskKind});
  const requestTimeoutMs = options.requestTimeoutMs === undefined ? DEFAULT_MODEL_REQUEST_TIMEOUT_MS : options.requestTimeoutMs;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
  const maxTurnRetries = Math.max(0, Math.trunc(options.maxTurnRetries ?? DEFAULT_MAX_TURN_RETRIES));
  const retryBaseDelayMs = Math.max(0, Math.trunc(options.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS));
  const proactiveCompactionMinChars = Math.max(0, Math.trunc(options.proactiveCompactionMinChars ?? DEFAULT_PROACTIVE_COMPACTION_MIN_CHARS));
  const budget = createRequestBudget(capacity.contextWindow, capacity.outputReserve, protocol);
  const openCodeGo = options.provider === OPENCODE_GO_PROVIDER.id && protocol === OPENCODE_GO_PROVIDER.protocol;
  const {url, headers} = buildEndpointAndHeaders(protocol, connection.baseUrl, options.model!, options, openCodeGo);

  // Protocol-native conversation history (preserved across repair() turns).
  const messages: Array<Record<string, unknown>> = [];
  const totalUsage: TokenUsage = {requests: 0, reportedRequests: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0};
  let activeOutputSchema: Readonly<Record<string, unknown>> | undefined;
  let calibrationFactor = 1;
  let calibrated = false;

  const isSerialTool = (name: string): boolean =>
    SERIAL_ONLY_TOOLS.has(name) || options.serialTools?.has(name) === true;

  const updateCalibration = (estimatedInputTokens: number, actualInputTokens?: number) => {
    if (actualInputTokens === undefined || actualInputTokens <= 0 || estimatedInputTokens < 200) return;
    const rawRatio = actualInputTokens / estimatedInputTokens;
    // Ignore obviously synthetic fixture usage outside plausible tokenizer ratios.
    if (rawRatio < 0.35 || rawRatio > 1.5) return;
    const clamped = Math.min(1.35, Math.max(0.45, rawRatio));
    calibrationFactor = calibrated ? 0.7 * clamped + 0.3 * calibrationFactor : clamped;
    calibrated = true;
  };

  const effectiveSystemPrompt = (): string => {
    if (!activeOutputSchema) return options.systemPrompt;
    return `${options.systemPrompt}\n\nReturn ONLY one valid JSON object matching this exact JSON Schema (with no surrounding Markdown fences or extra prose):\n${JSON.stringify(activeOutputSchema)}`;
  };

  const recordUsage = (sample?: Partial<TokenUsage>) => {
    totalUsage.requests += 1;
    if (sample && (sample.inputTokens !== undefined || sample.outputTokens !== undefined)) {
      totalUsage.reportedRequests += 1;
      totalUsage.inputTokens += sample.inputTokens ?? 0;
      totalUsage.outputTokens += sample.outputTokens ?? 0;
      totalUsage.totalTokens = totalUsage.inputTokens + totalUsage.outputTokens;
      if (sample.cacheReadTokens !== undefined) totalUsage.cacheReadTokens = (totalUsage.cacheReadTokens ?? 0) + sample.cacheReadTokens;
      if (sample.cacheWriteTokens !== undefined) totalUsage.cacheWriteTokens = (totalUsage.cacheWriteTokens ?? 0) + sample.cacheWriteTokens;
      if (sample.reasoningTokens !== undefined) totalUsage.reasoningTokens = (totalUsage.reasoningTokens ?? 0) + sample.reasoningTokens;
    } else {
      totalUsage.complete = false;
    }
    try { options.onUsage?.({...totalUsage}); } catch { /* Observer failure never aborts a run. */ }
  };

  const buildRequestBody = (): Record<string, unknown> => {
    const systemPrompt = effectiveSystemPrompt();
    let body: Record<string, unknown>;
    if (protocol === 'deepseek' || protocol === 'anthropic-messages') {
      const effort = connection.effort;
      const anthropicCache = protocol === 'anthropic-messages';
      const clonedMessages = structuredClone(messages);
      const toolDefs: Array<Record<string, unknown>> = options.tools.map(tool => ({
        name: tool.name,
        description: tool.description,
        input_schema: tool.inputSchema,
      }));
      if (anthropicCache) {
        if (toolDefs.length > 0) {
          toolDefs[toolDefs.length - 1]!.cache_control = {type: 'ephemeral'};
        }
        const userIndices: number[] = [];
        for (let i = 0; i < clonedMessages.length; i++) {
          if (clonedMessages[i]?.role === 'user') userIndices.push(i);
        }
        if (userIndices.length >= 2) {
          markAnthropicMessageCache(clonedMessages[userIndices[userIndices.length - 2]!]!);
          markAnthropicMessageCache(clonedMessages[userIndices[userIndices.length - 1]!]!);
        }
      }
      body = {
        model: options.model!,
        max_tokens: maxTokens,
        stream: true,
        ...(systemPrompt
          ? {system: anthropicCache ? [{type: 'text', text: systemPrompt, cache_control: {type: 'ephemeral'}}] : systemPrompt}
          : {}),
        ...(toolDefs.length ? {tools: toolDefs} : {}),
        messages: clonedMessages,
      };
      if (effort === 'low' || effort === 'high' || effort === 'max') {
        const budgetTokens = effort === 'low' ? Math.min(2048, Math.max(1024, maxTokens - 1)) : Math.min(8192, Math.max(1024, maxTokens - 1));
        if (protocol === 'anthropic-messages') body.thinking = {type: 'enabled', budget_tokens: budgetTokens};
        else {
          body.thinking = {type: 'enabled'};
          body.output_config = {effort};
        }
      } else if (effort === 'off') {
        body.thinking = {type: 'disabled'};
      }
    } else if (protocol === 'openai-completions') {
      const tokenField = COMPLETION_TOKEN_PROVIDERS.has(options.provider ?? '') ? 'max_completion_tokens' : 'max_tokens';
      body = {
        model: options.model!,
        [tokenField]: maxTokens,
        stream: true,
        stream_options: {include_usage: true},
        messages: [
          ...(systemPrompt ? [{role: 'system', content: systemPrompt}] : []),
          ...structuredClone(messages),
        ],
        ...(options.tools.length ? {tools: options.tools.map(tool => ({type: 'function', function: {name: tool.name, description: tool.description, parameters: tool.inputSchema}}))} : {}),
      };
      if (connection.effort !== 'auto' && connection.effort !== 'off') body.reasoning_effort = connection.effort;
      if (options.provider === 'minimax') body.reasoning_split = true;
    } else if (protocol === 'openai-responses') {
      body = {
        model: options.model!,
        max_output_tokens: maxTokens,
        store: false,
        stream: true,
        ...(systemPrompt ? {instructions: systemPrompt} : {}),
        input: structuredClone(messages),
        ...(options.tools.length ? {tools: options.tools.map(tool => ({type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema}))} : {}),
      };
      if (connection.effort !== 'auto' && connection.effort !== 'off') body.reasoning = {effort: connection.effort};
    } else {
      body = {
        ...(systemPrompt ? {systemInstruction: {parts: [{text: systemPrompt}]}} : {}),
        contents: structuredClone(messages),
        ...(options.tools.length ? {tools: [{functionDeclarations: options.tools.map(tool => ({name: tool.name, description: tool.description, parameters: tool.inputSchema}))}]} : {}),
        generationConfig: {
          maxOutputTokens: maxTokens,
          ...(connection.effort === 'off' ? {thinkingConfig: {thinkingBudget: 0}} : {}),
        },
      };
    }
    const merged = mergeExtraBody(body, options.extraBody);
    if (protocol === 'openai-responses') merged.store = false;
    return merged;
  };

  const pushUserText = (prompt: string) => {
    if (protocol === 'google-generative-ai') messages.push({role: 'user', parts: [{text: prompt}]});
    else if (protocol === 'openai-responses') messages.push({role: 'user', content: [{type: 'input_text', text: prompt}]});
    else messages.push({role: 'user', content: prompt});
  };

  const pushAssistantTurn = (turn: ParsedTurn) => {
    if (protocol === 'deepseek' || protocol === 'anthropic-messages') {
      const content: Array<Record<string, unknown>> = [];
      if (turn.reasoningBlocks?.length) content.push(...turn.reasoningBlocks);
      if (turn.text) content.push({type: 'text', text: turn.text});
      for (const tc of turn.toolCalls) content.push({type: 'tool_use', id: tc.id, name: tc.name, input: tc.arguments});
      if (content.length) messages.push({role: 'assistant', content});
    } else if (protocol === 'openai-completions') {
      messages.push({
        role: 'assistant',
        content: turn.text || null,
        ...(turn.reasoning !== undefined ? {reasoning_content: turn.reasoning} : {}),
        ...(turn.reasoningDetails?.length ? {reasoning_details: turn.reasoningDetails} : {}),
        ...(turn.toolCalls.length ? {tool_calls: turn.toolCalls.map(tc => ({id: tc.id, type: 'function', function: {name: tc.name, arguments: tc.rawArguments}}))} : {}),
      });
    } else if (protocol === 'openai-responses') {
      if (turn.reasoningBlocks?.length) messages.push(...turn.reasoningBlocks);
      if (turn.text) messages.push({type: 'message', role: 'assistant', content: [{type: 'output_text', text: turn.text}]});
      for (const tc of turn.toolCalls) messages.push({type: 'function_call', call_id: tc.id, name: tc.name, arguments: tc.rawArguments});
    } else {
      const parts: Array<Record<string, unknown>> = [];
      if (turn.text) parts.push({text: turn.text});
      for (const tc of turn.toolCalls) {
        parts.push({functionCall: {name: tc.name, args: tc.arguments}, ...(tc.thoughtSignature ? {thoughtSignature: tc.thoughtSignature} : {})});
      }
      if (parts.length) messages.push({role: 'model', parts});
    }
  };

  const pushToolResults = (results: Array<{id: string; name: string; payload: RuntimeToolPayload; isError?: boolean}>) => {
    if (protocol === 'deepseek' || protocol === 'anthropic-messages') {
      messages.push({
        role: 'user',
        content: results.map(r => ({
          type: 'tool_result',
          tool_use_id: r.id,
          ...(r.isError ? {is_error: true} : {}),
          content: r.payload.images?.length
            ? [{type: 'text', text: r.payload.text}, ...r.payload.images.map(img => ({type: 'image', source: {type: 'base64', media_type: img.mimeType, data: img.data}}))]
            : r.payload.text,
        })),
      });
    } else if (protocol === 'openai-completions') {
      const imageFollowUps: Array<{name: string; images: NonNullable<RuntimeToolPayload['images']>}> = [];
      for (const r of results) {
        messages.push({role: 'tool', tool_call_id: r.id, content: r.payload.text});
        if (r.payload.images?.length) imageFollowUps.push({name: r.name, images: r.payload.images});
      }
      if (imageFollowUps.length) {
        messages.push({
          role: 'user',
          content: [
            {type: 'text', text: TOOL_IMAGE_FOLLOW_UP_PREFIX},
            ...imageFollowUps.flatMap(entry => entry.images.map(img => ({type: 'image_url', image_url: {url: `data:${img.mimeType};base64,${img.data}`}}))),
          ],
        });
      }
    } else if (protocol === 'openai-responses') {
      for (const r of results) {
        messages.push({
          type: 'function_call_output',
          call_id: r.id,
          output: r.payload.images?.length
            ? [{type: 'input_text', text: r.payload.text}, ...r.payload.images.map(img => ({type: 'input_image', image_url: `data:${img.mimeType};base64,${img.data}`}))]
            : r.payload.text,
        });
      }
    } else {
      messages.push({
        role: 'user',
        parts: results.map(r => ({
          functionResponse: {
            name: r.name,
            response: {output: r.payload.text},
            ...(r.payload.images?.length ? {parts: r.payload.images.map(img => ({inlineData: {mimeType: img.mimeType, data: img.data}}))} : {}),
          },
        })),
      });
    }
  };

  const syncHeadroom = () => {
    if (!options.onContextHeadroom) return;
    const remaining = Math.max(0, capacity.contextWindow - budget.measure(buildRequestBody()) - 2048);
    try { options.onContextHeadroom(remaining); } catch { /* Observer failure never aborts a run. */ }
  };

  const maybeCompactProactively = () => {
    if (messages.length < 4) return;
    const {target: highWatermark, lowWatermark} = contextWatermarks(capacity.contextWindow, capacity.outputReserve);
    const bodyInputTokens = budget.measureInput(buildRequestBody());
    const messagesInputTokens = budget.measureInput(messages);
    const baseOverhead = Math.max(0, bodyInputTokens - messagesInputTokens);
    const calibratedActive = Math.round((baseOverhead + messagesInputTokens) * calibrationFactor);
    if (calibratedActive <= highWatermark) return;
    const compacted = budget.compactDelivered(messages, baseOverhead, lowWatermark, calibrationFactor, proactiveCompactionMinChars);
    if (compacted > 0) syncHeadroom();
  };

  const sendTurn = async (signal: AbortSignal): Promise<ParsedTurn> => {
    maybeCompactProactively();
    const body = buildRequestBody();
    if (!budget.fit(body) && taskKind !== 'chat') {
      throw new AgentProviderError({category: 'permanent', code: 'processing_limit', executionStarted: false}, {source: 'runtime', stage: 'model', code: 'input_too_large'});
    }

    const dispatch = async (payload: Record<string, unknown>): Promise<{response: Response; measurement?: ReturnType<typeof openCodeRequestMeasurement>; abortRequest: () => void}> => {
      signal.throwIfAborted();
      try {
        await options.authorizeRequest?.(signal);
      } catch (error) {
        if (error instanceof AgentProviderError) throw error;
        if (error instanceof ProviderFailure) throw new AgentProviderError(error.details, error.diagnostic);
        throw error;
      }
      signal.throwIfAborted();
      const requestAbort = new AbortController();
      const timeoutSignal = requestTimeoutMs === null ? undefined : AbortSignal.timeout(requestTimeoutMs);
      const combined = AbortSignal.any([signal, requestAbort.signal, ...(timeoutSignal ? [timeoutSignal] : [])]);
      const measurement = openCodeGo && options.onOpenCodeUsage ? openCodeRequestMeasurement(options.onOpenCodeUsage) : undefined;
      measurement?.begin();
      let response: Response;
      try {
        response = await fetchImpl(url, {method: 'POST', headers, body: JSON.stringify(payload), redirect: 'manual', signal: combined});
      } catch (error) {
        await measurement?.finish();
        if (signal.aborted) throw signal.reason ?? error;
        if (timeoutSignal?.aborted || (error instanceof Error && error.name === 'TimeoutError')) {
          throw new AgentTimeoutError({source: 'http', stage: 'model', code: 'request_timeout'});
        }
        throw new AgentProviderError({category: 'transient', code: 'provider_network'}, {...errorDiagnostics(error), source: 'transport', stage: 'model'});
      }
      measurement?.headers(response);
      if (!response.ok) await measurement?.finish();
      return {response, measurement, abortRequest: () => requestAbort.abort()};
    };

    const retryDelay = (attempt: number, retryAfterMs?: number): number =>
      retryAfterMs !== undefined ? retryAfterMs : Math.min(MAX_INLINE_RETRY_AFTER_MS, retryBaseDelayMs * (2 ** attempt));

    let overflowRecovered = false;
    const shrinkForRetry = () => {
      if (overflowRecovered) return false;
      const before = Buffer.byteLength(JSON.stringify(body));
      // The provider's effective limit may be below the declared window.
      // Retry once if the request actually shrank, regardless of the estimate.
      budget.fit(body, Math.floor(budget.measure(body) * 0.75));
      overflowRecovered = Buffer.byteLength(JSON.stringify(body)) < before;
      return overflowRecovered;
    };
    for (let attempt = 0; ;) {
      let response: Response;
      let measurement: ReturnType<typeof openCodeRequestMeasurement> | undefined;
      let abortRequest: () => void;
      try {
        ({response, measurement, abortRequest} = await dispatch(body));
      } catch (error) {
        const transientNetwork = error instanceof AgentProviderError && error.details.category === 'transient' && error.details.code === 'provider_network';
        if (transientNetwork && attempt < maxTurnRetries && !signal.aborted) {
          await waitAbortable(retryDelay(attempt++), signal);
          continue;
        }
        throw error;
      }

      if (!response.ok && await isContextOverflow(response)) {
        await response.body?.cancel().catch(() => undefined);
        if (shrinkForRetry()) continue;
        throw contextOverflowFailure(response);
      }

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        throw new AgentProviderError({category: 'permanent', code: 'provider_failed'}, upstreamFailure(response));
      }
      if (!response.ok) {
        const retryAfter = response.headers.get('retry-after') ?? undefined;
        const details = providerHttpFailure(response.status, retryAfter);
        const diag = upstreamFailure(response);
        await response.body?.cancel().catch(() => undefined);
        const canRetry =
          attempt < maxTurnRetries &&
          RETRYABLE_HTTP_STATUSES.has(response.status) &&
          (details.retryAfterMs === undefined || details.retryAfterMs <= MAX_INLINE_RETRY_AFTER_MS) &&
          !signal.aborted;
        if (canRetry) {
          await waitAbortable(retryDelay(attempt++, details.retryAfterMs), signal);
          continue;
        }
        throw new AgentProviderError(details, diag);
      }

      const estimatedInputTokens = budget.measureInput(body);
      let emittedDelta = false;
      const emitDelta = options.onTextDelta
        ? (delta: string) => {
          emittedDelta = true;
          try { options.onTextDelta!(delta); } catch { /* Observer failure never aborts a run. */ }
        }
        : undefined;
      try {
        let parsed: ParsedTurn;
        if (protocol === 'deepseek' || protocol === 'anthropic-messages') parsed = await parseAnthropicResponse(response, measurement, abortRequest, emitDelta);
        else if (protocol === 'openai-completions') parsed = await parseOpenAiCompletionsResponse(response, measurement, abortRequest, emitDelta);
        else if (protocol === 'openai-responses') parsed = await parseOpenAiResponsesResponse(response, measurement, emitDelta);
        else parsed = await parseGoogleResponse(response, measurement, emitDelta);
        budget.remember(body);
        updateCalibration(estimatedInputTokens, parsed.usage?.inputTokens);
        return parsed;
      } catch (error) {
        if (signal.aborted) throw signal.reason ?? error;
        if (error instanceof AgentProviderError && error.diagnostic?.code === 'context_length_exceeded') {
          if (emittedDelta) {
            try { options.onTextReset?.(); } catch { /* Observer failure never aborts a run. */ }
          }
          if (shrinkForRetry()) continue;
        }
        if (error instanceof ProviderFailure || error instanceof AgentProviderError || error instanceof AgentTimeoutError || error instanceof AgentResponseError) {
          throw error;
        }
        if (error instanceof Error && error.name === 'TimeoutError') throw new AgentTimeoutError({source: 'http', stage: 'model', code: 'request_timeout'});
        if (attempt < maxTurnRetries && !emittedDelta && !signal.aborted) {
          await waitAbortable(retryDelay(attempt++), signal);
          continue;
        }
        throw new AgentProviderError({category: 'transient', code: 'provider_network'}, {...errorDiagnostics(error), source: 'http', stage: 'model'});
      }
    }
  };

  type ExecutedToolResult = {id: string; name: string; payload: RuntimeToolPayload; isError?: boolean};

  const executeSingleToolCall = async (
    tc: ParsedTurn['toolCalls'][number],
    toolSignal: AbortSignal,
  ): Promise<ExecutedToolResult> => {
    toolSignal.throwIfAborted();
    if (tc.parseError) {
      return {
        id: tc.id,
        name: tc.name,
        payload: {
          text: JSON.stringify({
            toolError: {
              code: 'invalid_tool_arguments',
              message: 'Tool call arguments must be a valid JSON object.',
              recovery: 'correct_arguments',
              details: {},
            },
          }),
        },
        isError: true,
      };
    }
    try {
      const payload = await options.executeTool({callId: tc.id, name: tc.name, arguments: tc.arguments}, toolSignal);
      return {id: tc.id, name: tc.name, payload};
    } catch (error) {
      if (error instanceof AgentYieldError || error instanceof AgentResponseError) throw error;
      if (error instanceof ContextToolError) {
        if (error.recovery === 'stop') throw error;
        return {id: tc.id, name: tc.name, payload: {text: JSON.stringify({toolError: error.toJSON()})}, isError: true};
      }
      if (toolSignal.aborted) throw toolSignal.reason ?? error;
      return {
        id: tc.id,
        name: tc.name,
        payload: {text: JSON.stringify({toolError: {code: 'host_tool_rejected', message: 'The Host rejected this tool call.', recovery: 'stop', details: {}}})},
        isError: true,
      };
    }
  };

  const executeToolCalls = async (
    toolCalls: ParsedTurn['toolCalls'],
    signal: AbortSignal,
  ): Promise<ExecutedToolResult[]> => {
    const results: ExecutedToolResult[] = [];
    let index = 0;
    while (index < toolCalls.length) {
      signal.throwIfAborted();
      const first = toolCalls[index]!;
      if (isSerialTool(first.name)) {
        results.push(await executeSingleToolCall(first, signal));
        index++;
        continue;
      }
      const batch: ParsedTurn['toolCalls'] = [first];
      index++;
      while (index < toolCalls.length && !isSerialTool(toolCalls[index]!.name)) {
        batch.push(toolCalls[index]!);
        index++;
      }
      if (batch.length === 1) {
        results.push(await executeSingleToolCall(batch[0]!, signal));
        continue;
      }
      const batchAbort = new AbortController();
      const batchSignal = AbortSignal.any([signal, batchAbort.signal]);
      const settled = await Promise.allSettled(
        batch.map(async tc => {
          try {
            return await executeSingleToolCall(tc, batchSignal);
          } catch (error) {
            if (!batchAbort.signal.aborted) batchAbort.abort(error);
            throw error;
          }
        }),
      );
      for (const item of settled) {
        if (item.status === 'rejected') throw item.reason;
      }
      for (const item of settled) {
        if (item.status === 'fulfilled') results.push(item.value);
      }
    }
    return results;
  };

  const run = async (prompt: string, signal: AbortSignal, outputSchema?: Readonly<Record<string, unknown>>): Promise<RuntimeOutcome> => {
    if (outputSchema !== undefined) activeOutputSchema = outputSchema;
    if (messages.length > 0) {
      try { options.onTextReset?.(); } catch { /* Observer failure never aborts a run. */ }
    }
    pushUserText(prompt);
    for (let step = 0; step < MAX_TOOL_TURNS; step++) {
      signal.throwIfAborted();
      options.onProgress?.({stage: 'model', step: step + 1});
      const turn = await sendTurn(signal);
      recordUsage(turn.usage);
      if (turn.text || turn.reasoning) {
        options.onAssistantTokens?.(estimateSerializedTokens([turn.text, turn.reasoning ?? '']).tokens);
      }
      if (turn.finishReason === 'max_tokens') {
        // Never leave unexecuted tool_use/tool_calls/function_call items in
        // history when max_tokens interrupts a turn; repair() appends a user
        // turn next and providers reject orphaned tool calls with HTTP 400.
        const recordedTurn: ParsedTurn = turn.toolCalls.length > 0
          ? {...turn, text: turn.text || '[Output truncated before completing a tool call.]', toolCalls: []}
          : !turn.text && !turn.reasoningBlocks?.length
            ? {...turn, text: '[Output truncated at token limit.]'}
            : turn;
        pushAssistantTurn(recordedTurn);
        syncHeadroom();
        return {terminal: {kind: 'output_limit'}, candidate: {text: turn.text}};
      }
      pushAssistantTurn(turn);

      if (turn.toolCalls.length === 0) {
        syncHeadroom();
        return {terminal: {kind: 'completed'}, candidate: {text: turn.text}};
      }

      if (turn.text) {
        try { options.onTextReset?.(); } catch { /* Observer failure never aborts a run. */ }
      }
      syncHeadroom();
      const results = await executeToolCalls(turn.toolCalls, signal);
      pushToolResults(results);
      if (step === MAX_TOOL_TURNS - 2) pushUserText(TOOL_TURN_WRAP_UP);
    }
    // An exhausted turn budget is a convergence problem, not a transport
    // failure: ask once for an honest answer from the evidence already read.
    pushUserText(TOOL_TURN_WRAP_UP);
    const closing = await sendTurn(signal);
    recordUsage(closing.usage);
    pushAssistantTurn({...closing, toolCalls: []});
    syncHeadroom();
    if (closing.text) return {terminal: {kind: 'completed'}, candidate: {text: closing.text}};
    throw new AgentProviderError({category: 'permanent', code: 'processing_limit'}, {source: 'runtime', stage: 'model', code: 'max_tool_turns'});
  };

  return {run, getCalibrationFactor: () => calibrationFactor};
}
