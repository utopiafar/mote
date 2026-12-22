import type {TokenUsage} from '@mote/shared';
import {MODEL_CONTEXT_WINDOW_LIMITS, type ModelReasoningEffort} from '@mote/shared/models';

export const CLI_RUNTIME_DRIVER_API_VERSION = 1 as const;

export interface CliCatalogModel {
  readonly id: string;
  readonly name: string;
  readonly description?: string;
  readonly reasoningEfforts?: readonly string[];
  readonly defaultReasoningEffort?: string;
}

export interface CliProbeResult {
  readonly ok: boolean;
  readonly version?: string;
  readonly loggedIn?: boolean;
  readonly reason?: string;
}

export type CliMcpTransport = 'stdio' | 'http';

export interface CliMcpBridgeTarget {
  readonly serverName: string;
  readonly configPath: string;
  readonly toolNames: readonly string[];
  readonly transport?: CliMcpTransport;
}

export interface CliInvocationRequest {
  readonly mode: 'query' | 'import';
  readonly model: string;
  readonly reasoningEffort?: ModelReasoningEffort;
  readonly maxTokens?: number;
  readonly contextWindow?: number;
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly cwd: string;
  readonly tempRoot: string;
  readonly configDir: string;
  /** Present in query mode; omitted in import mode (import writes only to workspace). */
  readonly mcp?: CliMcpBridgeTarget;
  /** Optional Host-assigned session ID for the initial turn when resumeRepair is supported. */
  readonly sessionId?: string;
  /** Present on repair turns when the driver supports same-session resume. */
  readonly resumeSessionId?: string;
  readonly configuration: Readonly<Record<string, string | number | boolean>>;
}

export interface CliInvocationSpec {
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly stdin?: string;
}

export type CliDriverErrorCode =
  | 'auth_required'
  | 'rate_limited'
  | 'quota_exhausted'
  | 'context_limit'
  | 'model_unavailable'
  | 'provider_failed';

export type CliPartialUsage = Partial<TokenUsage>;

export type CliFinishReason = 'stop' | 'output_limit';

export type CliStreamEvent =
  | {readonly type: 'session'; readonly sessionId: string}
  | {readonly type: 'progress'; readonly message?: string; readonly phase?: string}
  | {readonly type: 'text'; readonly text: string; readonly mode?: 'replace' | 'append'}
  | {readonly type: 'usage'; readonly usage: CliPartialUsage}
  | {readonly type: 'finish'; readonly reason: CliFinishReason}
  | {readonly type: 'error'; readonly code: CliDriverErrorCode; readonly retryAfterMs?: number; readonly message?: string};

export interface CliFinalOutput {
  readonly text?: string;
  readonly usage?: CliPartialUsage;
  readonly finishReason?: CliFinishReason;
  readonly error?: Extract<CliStreamEvent, {type: 'error'}>;
}

export interface CliSessionCleanupContext {
  readonly sessionId: string;
  readonly cwd: string;
  readonly configuration: Readonly<Record<string, string | number | boolean>>;
}

export interface CliRuntimeDriverCapabilities {
  readonly tools: boolean;
  readonly images: boolean;
  readonly importWorkspace: boolean;
  readonly resumeRepair?: boolean;
  readonly contextWindow?: number;
  readonly reasoningEfforts?: readonly ModelReasoningEffort[];
  /** MCP bridge transport preferred by this CLI driver. Defaults to 'stdio' relay;
   * set 'http' for CLIs that natively speak Streamable HTTP MCP with Bearer headers. */
  readonly mcpTransport?: CliMcpTransport;
}

/** Thin driver contract implemented by installed Coding Agent CLI plugins.
 * Process isolation, ephemeral MCP tool bridging, evidence receipts, cancellation,
 * timeouts and output validation stay in the Mote Host. */
export interface CliRuntimeDriver {
  readonly apiVersion: typeof CLI_RUNTIME_DRIVER_API_VERSION;
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly docsUrl?: string;
  readonly defaultModel?: string;
  readonly capabilities: CliRuntimeDriverCapabilities;
  probe(configuration: Readonly<Record<string, string | number | boolean>>, signal: AbortSignal): Promise<CliProbeResult>;
  listModels?(configuration: Readonly<Record<string, string | number | boolean>>, signal: AbortSignal): Promise<readonly CliCatalogModel[]>;
  buildInvocation(request: CliInvocationRequest): CliInvocationSpec | Promise<CliInvocationSpec>;
  parseStdoutLine?(line: string): readonly CliStreamEvent[] | CliStreamEvent | undefined;
  parseFinalOutput?(stdout: string, stderr: string, exitCode: number | null): CliFinalOutput | undefined;
  /** Optional cleanup hook invoked when a run closes so persisted repair sessions do not linger on disk. */
  cleanupSession?(context: CliSessionCleanupContext): void | Promise<void>;
}

/** Host-owned live activation of one installed CLI runtime plugin instance. */
export interface CliRuntimeBinding {
  readonly instanceId: string;
  readonly packageId: string;
  readonly driver: CliRuntimeDriver;
  readonly configuration: Readonly<Record<string, string | number | boolean>>;
  readonly assertCurrent?: () => void;
  readonly signal?: AbortSignal;
}

/** The instance can override its driver's declared window without changing
 * other instances of the same plugin. Blank or invalid values use the driver. */
export function resolveCliPluginContextWindow(binding?: CliRuntimeBinding): number | undefined {
  const configured = binding?.configuration.contextWindow;
  return typeof configured === 'number' && Number.isSafeInteger(configured) && configured >= MODEL_CONTEXT_WINDOW_LIMITS.min && configured <= MODEL_CONTEXT_WINDOW_LIMITS.max
    ? configured
    : binding?.driver.capabilities.contextWindow;
}

const idPattern = /^[a-z][a-z0-9.-]{2,127}$/;

export function validateCliRuntimeDriver(input: unknown): CliRuntimeDriver {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('CLI runtime driver must be an object');
  const value = input as Partial<CliRuntimeDriver>;
  if (value.apiVersion !== CLI_RUNTIME_DRIVER_API_VERSION) throw new Error('CLI runtime driver requires apiVersion 1');
  if (typeof value.id !== 'string' || !idPattern.test(value.id)) throw new Error('CLI runtime driver has an invalid id');
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 120) throw new Error('CLI runtime driver has an invalid name');
  if (typeof value.description !== 'string' || !value.description.trim() || value.description.length > 500) throw new Error('CLI runtime driver has an invalid description');
  if (value.docsUrl !== undefined && (typeof value.docsUrl !== 'string' || value.docsUrl.length > 512)) throw new Error('CLI runtime driver has an invalid docsUrl');
  if (value.defaultModel !== undefined && (typeof value.defaultModel !== 'string' || value.defaultModel.length > 512)) throw new Error('CLI runtime driver has an invalid defaultModel');
  const caps = value.capabilities;
  if (!caps || typeof caps !== 'object' || typeof caps.tools !== 'boolean' || typeof caps.images !== 'boolean' || typeof caps.importWorkspace !== 'boolean') {
    throw new Error('CLI runtime driver requires boolean tools, images and importWorkspace capabilities');
  }
  if (caps.contextWindow !== undefined && (typeof caps.contextWindow !== 'number' || !Number.isSafeInteger(caps.contextWindow) || caps.contextWindow < 1)) {
    throw new Error('CLI runtime driver contextWindow must be a positive integer');
  }
  if (caps.mcpTransport !== undefined && caps.mcpTransport !== 'stdio' && caps.mcpTransport !== 'http') {
    throw new Error('CLI runtime driver mcpTransport must be "stdio" or "http"');
  }
  if (typeof value.probe !== 'function' || typeof value.buildInvocation !== 'function') {
    throw new Error('CLI runtime driver requires probe and buildInvocation methods');
  }
  if (value.listModels !== undefined && typeof value.listModels !== 'function') throw new Error('CLI runtime driver listModels must be a function');
  if (value.parseStdoutLine !== undefined && typeof value.parseStdoutLine !== 'function') throw new Error('CLI runtime driver parseStdoutLine must be a function');
  if (value.parseFinalOutput !== undefined && typeof value.parseFinalOutput !== 'function') throw new Error('CLI runtime driver parseFinalOutput must be a function');
  if (value.cleanupSession !== undefined && typeof value.cleanupSession !== 'function') throw new Error('CLI runtime driver cleanupSession must be a function');
  return value as CliRuntimeDriver;
}
