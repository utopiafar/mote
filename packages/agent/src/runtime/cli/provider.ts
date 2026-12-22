import {spawn, type ChildProcessWithoutNullStreams} from 'node:child_process';
import {randomUUID} from 'node:crypto';
import {mkdir, mkdtemp, realpath, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import type {Cancellation} from '@mote/shared/plugin-contracts';
import {errorDiagnostics, ProviderFailure, type FailureDiagnostics, type TokenUsage} from '@mote/shared';
import type {ModelReasoningEffort} from '@mote/shared/models';
import {ActiveExecutionBudget, DEFAULT_AGENT_EXECUTION_TIMEOUT_MS} from '../../active-budget.js';
import {AgentYieldError} from '../../host-controls.js';
import {createHostRunSession, type HostSessionAssembly} from '../../host/run-session.js';
import type {HostRunDependencies} from '../../host/run-contracts.js';
import {ContextToolError} from '../../tool-errors.js';
import {importSkillDescriptor} from '../../tasks/import.js';
import {
  AgentNotConfiguredError,
  AgentProviderError,
  AgentResponseError,
  AgentTimeoutError,
  MAX_OUTPUT_REPAIRS,
  type AgentOptions,
} from '../../types.js';
import {
  IMPORT_ANSWER_SCHEMA,
  importRepairPrompt,
  importRequestPayload,
  parseImportPreview,
  type ImportAgentInput,
  type ImportAgentObserver,
  type ImportAgentResult,
  type ImportCapability,
} from '../import-capability.js';
import {
  runtimeService,
  type HostRunPort,
  type ModelLease,
  type ResolvedRuntimeProfile,
  type RuntimeAttempt,
  type RuntimeHandle,
  type RuntimeOutcome,
  type RuntimeProvider,
  type RuntimeRepairRequest,
  type RuntimeRunRequest,
} from '../contracts.js';
import type {ResolvedRunSelection, RuntimeProfileConfiguration} from '../profile.js';
import {CONSERVATIVE_CONTEXT_WINDOW} from '../../models/provider-registry.js';
import {resolveCliPluginContextWindow} from './contracts.js';
import type {
  CliDriverErrorCode,
  CliFinishReason,
  CliInvocationRequest,
  CliPartialUsage,
  CliRuntimeBinding,
  CliRuntimeDriver,
  CliStreamEvent,
} from './contracts.js';
import {startEphemeralMcpToolBridge, type EphemeralMcpToolBridge} from './mcp-bridge.js';

export const CLI_RUNTIME_ID_PREFIX = 'mote.runtime.cli.';
export const CLI_CONSERVATIVE_CONTEXT_WINDOW = CONSERVATIVE_CONTEXT_WINDOW;
export const cliRuntimeId = (instanceId: string) => `${CLI_RUNTIME_ID_PREFIX}${instanceId}`;

const MAX_CLI_LINE_BYTES = 13 * 1024 * 1024;
const MAX_CLI_STREAM_BYTES = 32 * 1024 * 1024;
const MAX_STDERR_BYTES = 256 * 1024;

const SAFE_BASE_ENV_KEYS = [
  'PATH', 'HOME', 'USER', 'LOGNAME', 'TMPDIR', 'TEMP', 'TMP',
  'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'COLORTERM',
  'HTTPS_PROXY', 'HTTP_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'https_proxy', 'http_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS', 'SystemRoot',
] as const;

export type CliModelAdapter = Pick<
  AgentOptions,
  'model' | 'contextWindow' | 'maxTokens' | 'reasoningEffort' | 'agentTimeoutMs' | 'authorizeModelRequest' | 'pluginInstanceId'
>;

export class CliProfileError extends Error {
  constructor(readonly code: 'cli_profile_invalid') {
    super(code);
    this.name = 'CliProfileError';
  }
}

function invalidProfile(): never {
  throw new CliProfileError('cli_profile_invalid');
}

function cancellationCause(signal: AbortSignal, fallback: Cancellation['kind']): Cancellation['kind'] {
  const reason = signal.reason as {kind?: unknown; code?: unknown} | undefined;
  const kind = reason?.kind ?? reason?.code;
  return kind === 'cancelled' || kind === 'deadline_exceeded' || kind === 'revoked' || kind === 'scope_stopped' ? kind : fallback;
}

function buildSafeEnv(overrides?: Readonly<Record<string, string | undefined>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {CI: '1'};
  for (const key of SAFE_BASE_ENV_KEYS) {
    if (process.env[key] !== undefined) env[key] = process.env[key];
  }
  if (overrides) {
    for (const [key, value] of Object.entries(overrides)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }
  return env;
}

function mapDriverError(
  code: CliDriverErrorCode,
  modelId: string | undefined,
  retryAfterMs?: number,
  diagnostic: FailureDiagnostics = {source: 'runtime', stage: 'model'},
): Error {
  const diag: FailureDiagnostics = {...diagnostic, code, ...(modelId ? {modelId} : {})};
  if (code === 'auth_required') return new AgentNotConfiguredError();
  if (code === 'rate_limited' || code === 'quota_exhausted') {
    return new AgentProviderError(
      {category: 'transient', code: 'rate_limited', ...(retryAfterMs !== undefined ? {retryAfterMs} : {})},
      diag,
    );
  }
  if (code === 'context_limit') {
    return new AgentProviderError({category: 'permanent', code: 'processing_limit'}, {...diag, code: 'contextWindowExceeded'});
  }
  if (code === 'model_unavailable') {
    return new AgentProviderError({category: 'permanent', code: 'provider_failed', executionStarted: false}, diag);
  }
  return new AgentProviderError({category: 'transient', code: 'provider_failed'}, diag);
}

function terminateChild(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try { child.kill('SIGTERM'); } catch { /* already exited */ }
  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
    }
  }, 1500);
  timer.unref();
  child.once('close', () => clearTimeout(timer));
}

function normalizeCliUsage(raw: CliPartialUsage | undefined): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const nonNeg = (value: unknown): number | undefined =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const inputTokens = nonNeg(raw.inputTokens);
  const outputTokens = nonNeg(raw.outputTokens);
  const totalTokens = nonNeg(raw.totalTokens) ?? (inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined);
  if (inputTokens === undefined || outputTokens === undefined || totalTokens === undefined) return undefined;
  const requests = nonNeg(raw.requests) ?? 1;
  const reportedRequests = nonNeg(raw.reportedRequests) ?? requests;
  const cacheReadTokens = nonNeg(raw.cacheReadTokens);
  const cacheWriteTokens = nonNeg(raw.cacheWriteTokens);
  const reasoningTokens = nonNeg(raw.reasoningTokens);
  return {
    requests,
    reportedRequests,
    inputTokens,
    outputTokens,
    totalTokens,
    ...(cacheReadTokens !== undefined ? {cacheReadTokens} : {}),
    ...(cacheWriteTokens !== undefined ? {cacheWriteTokens} : {}),
    ...(reasoningTokens !== undefined ? {reasoningTokens} : {}),
    ...(raw.complete !== undefined ? {complete: Boolean(raw.complete)} : {}),
  };
}

function normalizeEvents(value: readonly CliStreamEvent[] | CliStreamEvent | undefined): readonly CliStreamEvent[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value as CliStreamEvent];
}

function mergeAttemptUsage(base: TokenUsage | undefined, current: TokenUsage): TokenUsage {
  if (!base) return current;
  return {
    requests: base.requests + current.requests,
    reportedRequests: base.reportedRequests + current.reportedRequests,
    inputTokens: base.inputTokens + current.inputTokens,
    outputTokens: base.outputTokens + current.outputTokens,
    totalTokens: base.totalTokens + current.totalTokens,
    ...(base.cacheReadTokens !== undefined && current.cacheReadTokens !== undefined ? {cacheReadTokens: base.cacheReadTokens + current.cacheReadTokens} : {}),
    ...(base.cacheWriteTokens !== undefined && current.cacheWriteTokens !== undefined ? {cacheWriteTokens: base.cacheWriteTokens + current.cacheWriteTokens} : {}),
    ...(base.reasoningTokens !== undefined && current.reasoningTokens !== undefined ? {reasoningTokens: base.reasoningTokens + current.reasoningTokens} : {}),
    ...(base.complete === false || current.complete === false ? {complete: false} : {}),
  };
}

interface CliInvocationExecutionResult {
  readonly text: string;
  readonly finishReason: CliFinishReason;
  readonly sessionId?: string;
}

async function executeCliInvocation(options: {
  readonly driver: CliRuntimeDriver;
  readonly configuration: Readonly<Record<string, string | number | boolean>>;
  readonly mode: 'query' | 'import';
  readonly model: string;
  readonly reasoningEffort?: ModelReasoningEffort;
  readonly maxTokens?: number;
  readonly contextWindow?: number;
  readonly systemPrompt: string;
  readonly prompt: string;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
  readonly workspace?: string;
  readonly mcp?: EphemeralMcpToolBridge;
  readonly sessionId?: string;
  readonly resumeSessionId?: string;
  readonly signal: AbortSignal;
  readonly budget: ActiveExecutionBudget;
  readonly authorizeModelRequest?: () => void | Promise<void>;
  readonly onUsage?: (usage: TokenUsage) => void;
  readonly onProgress?: (progress: {message?: string; phase?: string}) => void;
  readonly onTextDelta?: (delta: string) => void;
  readonly onTextReset?: () => void;
  readonly onSession?: (sessionId: string) => void;
  readonly hostFailure?: Promise<never>;
}): Promise<CliInvocationExecutionResult> {
  options.signal.throwIfAborted();
  await options.authorizeModelRequest?.();
  options.signal.throwIfAborted();

  const tempRoot = await mkdtemp(join(tmpdir(), 'mote-cli-'));
  const cwd = options.workspace ?? join(tempRoot, 'workspace');
  const configDir = join(tempRoot, 'config');
  let childExited = Promise.resolve();
  try {
    await mkdir(configDir, {mode: 0o700});
    if (!options.workspace) await mkdir(cwd, {mode: 0o700});
    const mcpTransport = options.driver.capabilities.mcpTransport ?? 'stdio';
    const mcpTarget = options.mcp
      ? {
        serverName: options.mcp.serverName,
        configPath: await options.mcp.writeMcpConfig(tempRoot, undefined, mcpTransport),
        toolNames: options.mcp.toolNames,
        transport: mcpTransport,
      }
      : undefined;

    const request: CliInvocationRequest = {
      mode: options.mode,
      model: options.model,
      ...(options.reasoningEffort ? {reasoningEffort: options.reasoningEffort} : {}),
      ...(options.maxTokens !== undefined ? {maxTokens: options.maxTokens} : {}),
      ...(options.contextWindow !== undefined ? {contextWindow: options.contextWindow} : {}),
      systemPrompt: options.systemPrompt,
      prompt: options.prompt,
      ...(options.outputSchema ? {outputSchema: options.outputSchema} : {}),
      cwd,
      tempRoot,
      configDir,
      ...(mcpTarget ? {mcp: mcpTarget} : {}),
      ...(options.sessionId ? {sessionId: options.sessionId} : {}),
      ...(options.resumeSessionId ? {resumeSessionId: options.resumeSessionId} : {}),
      configuration: options.configuration,
    };

    const spec = await options.driver.buildInvocation(request);
    options.signal.throwIfAborted();
    if (!spec || typeof spec.command !== 'string' || !spec.command.trim() || /[\0\r\n]/.test(spec.command)) {
      throw new AgentProviderError(
        {category: 'permanent', code: 'provider_failed', executionStarted: false},
        {source: 'runtime', stage: 'startup', code: 'invalid_cli_command', modelId: options.model},
      );
    }

    const invocationAbort = new AbortController();
    const effectiveSignal = AbortSignal.any([options.signal, invocationAbort.signal]);
    const runChild = new Promise<CliInvocationExecutionResult>((resolve, reject) => {
      let settled = false;
      let stdoutTotal = 0;
      let stdoutRaw = '';
      let stderrRaw = '';
      let lineBuffer = '';
      let candidateText = '';
      let finishReason: CliFinishReason = 'stop';
      let sessionId: string | undefined;
      let streamError: Extract<CliStreamEvent, {type: 'error'}> | undefined;

      if (effectiveSignal.aborted) {
        const cause = cancellationCause(effectiveSignal, 'cancelled');
        reject(cause === 'deadline_exceeded' ? new AgentTimeoutError() : new DOMException('CLI runtime cancelled', 'AbortError'));
        return;
      }

      const child = spawn(spec.command, [...spec.args], {
        cwd: spec.cwd ?? cwd,
        env: buildSafeEnv(spec.env),
        stdio: 'pipe',
      });
      let resolveExit!: () => void;
      childExited = new Promise<void>(done => { resolveExit = done; });
      const markExited = () => resolveExit();
      child.once('close', markExited);
      child.once('error', markExited);

      const cleanup = () => {
        effectiveSignal.removeEventListener('abort', onAbort);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        terminateChild(child);
        reject(error);
      };
      const succeed = (result: CliInvocationExecutionResult) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(result);
      };
      const onAbort = () => {
        const cause = cancellationCause(effectiveSignal, 'cancelled');
        fail(cause === 'deadline_exceeded' ? new AgentTimeoutError() : new DOMException('CLI runtime cancelled', 'AbortError'));
      };
      effectiveSignal.addEventListener('abort', onAbort, {once: true});
      if (effectiveSignal.aborted) {
        onAbort();
        return;
      }

      const applyEvent = (event: CliStreamEvent) => {
        if (event.type === 'session' && event.sessionId) {
          sessionId = event.sessionId;
          options.onSession?.(event.sessionId);
        } else if (event.type === 'progress') {
          options.onProgress?.({message: event.message, phase: event.phase});
        } else if (event.type === 'text') {
          if (event.mode === 'append') {
            candidateText += event.text;
            if (event.text) options.onTextDelta?.(event.text);
          } else {
            const delta = candidateText && event.text.startsWith(candidateText) ? event.text.slice(candidateText.length) : undefined;
            candidateText = event.text;
            if (delta !== undefined) {
              if (delta) options.onTextDelta?.(delta);
            } else {
              options.onTextReset?.();
              if (event.text) options.onTextDelta?.(event.text);
            }
          }
        } else if (event.type === 'usage') {
          const normalized = normalizeCliUsage(event.usage);
          if (normalized) options.onUsage?.(normalized);
        } else if (event.type === 'finish') {
          finishReason = event.reason;
        } else if (event.type === 'error') {
          streamError = event;
        }
      };

      const processLine = (line: string) => {
        if (!line.trim() || !options.driver.parseStdoutLine) return;
        let parsed: readonly CliStreamEvent[] | CliStreamEvent | undefined;
        try {
          parsed = options.driver.parseStdoutLine(line);
        } catch {
          // Malformed diagnostic lines should not crash final fallback parsing.
          return;
        }
        try {
          for (const event of normalizeEvents(parsed)) applyEvent(event);
        } catch (error) {
          fail(error instanceof Error ? error : new AgentProviderError(undefined, errorDiagnostics(error)));
        }
      };

      child.on('error', error => {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === 'ENOENT') {
          fail(new AgentNotConfiguredError());
          return;
        }
        fail(new AgentProviderError(undefined, {...errorDiagnostics(error), stage: 'startup', modelId: options.model}));
      });
      child.stdin.on('error', () => { /* child may close stdin early */ });
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');

      child.stdout.on('data', (chunk: string) => {
        if (settled) return;
        stdoutTotal += Buffer.byteLength(chunk);
        if (stdoutTotal > MAX_CLI_STREAM_BYTES) {
          fail(new AgentProviderError(
            {category: 'permanent', code: 'processing_limit'},
            {source: 'runtime', stage: 'model', code: 'stream_limit', modelId: options.model},
          ));
          return;
        }
        stdoutRaw += chunk;
        lineBuffer += chunk;
        let newline: number;
        while ((newline = lineBuffer.indexOf('\n')) >= 0) {
          const line = lineBuffer.slice(0, newline);
          lineBuffer = lineBuffer.slice(newline + 1);
          if (Buffer.byteLength(line) > MAX_CLI_LINE_BYTES) {
            fail(new AgentProviderError(
              {category: 'permanent', code: 'processing_limit'},
              {source: 'runtime', stage: 'model', code: 'frame_limit', modelId: options.model},
            ));
            return;
          }
          processLine(line);
        }
        if (Buffer.byteLength(lineBuffer) > MAX_CLI_LINE_BYTES) {
          fail(new AgentProviderError(
            {category: 'permanent', code: 'processing_limit'},
            {source: 'runtime', stage: 'model', code: 'frame_limit', modelId: options.model},
          ));
        }
      });

      child.stderr.on('data', (chunk: string) => {
        if (settled) return;
        if (Buffer.byteLength(stderrRaw) < MAX_STDERR_BYTES) {
          stderrRaw += chunk.slice(0, MAX_STDERR_BYTES - stderrRaw.length);
        }
      });

      child.once('close', (exitCode, signal) => {
        if (settled) return;
        if (lineBuffer.trim()) processLine(lineBuffer);
        if (settled) return;
        const final = options.driver.parseFinalOutput?.(stdoutRaw, stderrRaw, exitCode);
        if (final?.usage) {
          const normalized = normalizeCliUsage(final.usage);
          if (normalized) {
            try {
              options.onUsage?.(normalized);
            } catch (error) {
              fail(error instanceof Error ? error : new AgentProviderError(undefined, errorDiagnostics(error)));
              return;
            }
          }
        }
        if (final?.finishReason) finishReason = final.finishReason;
        const effectiveError = final?.error ?? streamError;
        if (effectiveError) {
          fail(mapDriverError(effectiveError.code, options.model, effectiveError.retryAfterMs, {
            source: 'process',
            stage: 'model',
            ...(exitCode !== null ? {exitCode} : {}),
            ...(signal ? {signal} : {}),
          }));
          return;
        }
        const text = final?.text ?? (candidateText || (!options.driver.parseStdoutLine ? stdoutRaw.trim() : ''));
        if (exitCode !== 0 && !text.trim()) {
          fail(new AgentProviderError(
            undefined,
            {
              source: 'process',
              stage: 'model',
              ...(exitCode !== null ? {exitCode} : {}),
              ...(signal ? {signal} : {}),
              modelId: options.model,
            },
          ));
          return;
        }
        succeed({text, finishReason, ...(sessionId ? {sessionId} : {})});
      });

      if (spec.stdin !== undefined) {
        child.stdin.write(spec.stdin);
      }
      child.stdin.end();
    });

    try {
      const raced = options.hostFailure ? Promise.race([runChild, options.hostFailure]) : runChild;
      return await options.budget.run(() => raced);
    } catch (error) {
      invocationAbort.abort(error instanceof AgentTimeoutError ? {kind: 'deadline_exceeded'} : {kind: 'cancelled'});
      await runChild.catch(() => {});
      await childExited;
      throw error;
    }
  } finally {
    await childExited;
    await rm(tempRoot, {recursive: true, force: true}).catch(() => {});
  }
}

const MAX_STATELESS_REPAIR_PREVIOUS_CHARS = 128_000;
const STATELESS_REPAIR_HEAD_CHARS = 96_000;
const STATELESS_REPAIR_TAIL_CHARS = 32_000;

function formatStatelessPreviousText(previousText: string): string {
  if (previousText.length <= MAX_STATELESS_REPAIR_PREVIOUS_CHARS) return previousText;
  const omitted = previousText.length - STATELESS_REPAIR_HEAD_CHARS - STATELESS_REPAIR_TAIL_CHARS;
  return `${previousText.slice(0, STATELESS_REPAIR_HEAD_CHARS)}\n...[omitted ${omitted} middle characters; head and tail preserved]...\n${previousText.slice(-STATELESS_REPAIR_TAIL_CHARS)}`;
}

function buildStatelessRepairPrompt(originalPrompt: string, previousText: string, repairPrompt: string): string {
  return [
    originalPrompt,
    '',
    '---',
    'Your previous response:',
    formatStatelessPreviousText(previousText),
    '---',
    'Validation feedback and correction instructions:',
    repairPrompt,
  ].join('\n');
}

function validatePreparation(
  expectedRuntimeId: string,
  profile: ResolvedRuntimeProfile<RuntimeProfileConfiguration>,
  model: ModelLease<CliModelAdapter>,
  host: HostRunPort,
): void {
  if (
    profile.runtimeId !== expectedRuntimeId ||
    profile.binding.service.id !== runtimeService.id ||
    profile.binding.service.apiVersion !== runtimeService.apiVersion ||
    host.identity.runtime.id !== profile.runtimeId ||
    host.identity.runtime.profileId !== profile.profileId ||
    host.identity.runtime.profileRevision !== profile.profileRevision ||
    host.identity.runtime.assemblyFingerprint !== profile.assemblyFingerprint ||
    profile.taskKind !== 'query' ||
    !isDeepStrictEqual(model.selection, host.identity.model) ||
    model.selection.transport !== 'cli-plugin' ||
    model.value.model !== model.selection.modelId ||
    !model.value.model?.trim() ||
    (model.value.authorizeModelRequest !== undefined && typeof model.value.authorizeModelRequest !== 'function') ||
    typeof host.systemPrompt !== 'string' ||
    !host.systemPrompt.trim()
  ) {
    invalidProfile();
  }
}

/** Generic RuntimeProvider wrapping any installed Coding Agent CLI driver.
 * Every tool call flows through an ephemeral per-run MCP bridge into HostToolPort.deliver. */
export function createCliRuntimeProvider(binding: CliRuntimeBinding) {
  const expectedRuntimeId = cliRuntimeId(binding.instanceId);
  let accepting = true;
  let stopped = false;
  const handles = new Set<RuntimeHandle>();
  const preparations = new Set<Promise<RuntimeHandle>>();
  const abortPreparations = new Set<() => void>();
  let closing: Promise<void> | undefined;

  const provider: RuntimeProvider<RuntimeProfileConfiguration, CliModelAdapter> = {
    capabilities: Object.freeze({
      modelTransports: ['cli-plugin'],
      taskKinds: ['query'],
      tools: binding.driver.capabilities.tools,
      images: binding.driver.capabilities.images,
      importWorkspace: false,
      hostDelegation: true,
      nativeDelegation: false,
      recovery: 'same-process',
      replacement: 'hot',
    }),
    prepare(profile, model, host) {
      if (!accepting || stopped) {
        return Promise.reject(new AgentProviderError({category: 'blocked', code: 'runtime_unavailable', executionStarted: false}));
      }
      const preparing = (async (): Promise<RuntimeHandle> => {
        host.assertCurrent();
        model.assertCurrent();
        binding.assertCurrent?.();
        validatePreparation(expectedRuntimeId, profile, model, host);

        let active: RuntimeAttempt | undefined;
        let task: Promise<RuntimeOutcome> | undefined;
        const activeInvocations = new Set<Promise<unknown>>();
        let released = false;
        let closed: Promise<void> | undefined;
        let cancellation: Cancellation | undefined;
        let lastPrompt = '';
        let lastCandidateText = '';
        let lastSessionId: string | undefined;
        let completedUsage: TokenUsage | undefined;
        let runTempRoot: string | undefined;
        let runWorkspace: string | undefined;
        const preassignedSessionId = binding.driver.capabilities.resumeRepair ? randomUUID() : undefined;
        const sessionIds = new Set<string>();
        const runAbort = new AbortController();
        const budget = new ActiveExecutionBudget(
          model.value.agentTimeoutMs === undefined ? DEFAULT_AGENT_EXECUTION_TIMEOUT_MS : model.value.agentTimeoutMs,
        );

        let rejectHostFailure!: (error: Error) => void;
        let hostFailure = new Promise<never>((_resolve, reject) => { rejectHostFailure = reject; });
        void hostFailure.catch(() => {});
        const resetHostFailure = () => {
          hostFailure = new Promise<never>((_resolve, reject) => { rejectHostFailure = reject; });
          void hostFailure.catch(() => {});
        };
        const reportHostFailure = (error: unknown) => {
          if (error instanceof AgentYieldError || error instanceof AgentResponseError || (error instanceof ContextToolError && error.recovery === 'stop')) {
            try { rejectHostFailure(error); } catch { /* already settled */ }
          }
        };

        let bridge: EphemeralMcpToolBridge | undefined;
        const abort = () => {
          cancellation ??= {kind: cancellationCause(host.signal, 'cancelled')};
          runAbort.abort(cancellation);
        };
        const onBindingAbort = () => {
          cancellation ??= {kind: 'revoked'};
          runAbort.abort(cancellation);
        };
        abortPreparations.add(abort);
        host.signal.addEventListener('abort', abort, {once: true});
        binding.signal?.addEventListener('abort', onBindingAbort, {once: true});
        if (host.signal.aborted) abort();
        if (binding.signal?.aborted) onBindingAbort();

        const closeResources = () => closed ??= (async () => {
          released = true;
          host.signal.removeEventListener('abort', abort);
          binding.signal?.removeEventListener('abort', onBindingAbort);
          abortPreparations.delete(abort);
          runAbort.abort({kind: 'scope_stopped'});
          await bridge?.close().catch(() => {});
          if (task) await Promise.allSettled([task]);
          // Outer Host budgets can reject host.runModel() before the underlying
          // CLI process exits. Drain active invocations (which await childExited)
          // before removing persisted session files or the run workspace.
          if (activeInvocations.size) await Promise.allSettled([...activeInvocations]);
          if (runWorkspace && binding.driver.cleanupSession) {
            for (const sessionId of sessionIds) {
              await Promise.resolve().then(() => binding.driver.cleanupSession!({
                sessionId,
                cwd: runWorkspace!,
                configuration: binding.configuration,
              })).catch(() => {});
            }
          }
          sessionIds.clear();
          if (runTempRoot) await rm(runTempRoot, {recursive: true, force: true}).catch(() => {});
        })();

        try {
          // Keep one canonical per-run workspace across the initial turn and all
          // repair turns so CLIs that key persisted sessions by cwd can --resume
          // and cleanupSession targets only this run's canonical project path.
          runTempRoot = await realpath(await mkdtemp(join(tmpdir(), 'mote-cli-run-')));
          runWorkspace = join(runTempRoot, 'workspace');
          await mkdir(runWorkspace, {mode: 0o700});
          if (host.tools.definitions.length > 0) {
            bridge = await startEphemeralMcpToolBridge({
              serverName: 'mote',
              definitions: host.tools.definitions,
              allowImages: binding.driver.capabilities.images,
              invoke: async (name, args, callId, send) => {
                const attempt = active;
                if (!attempt || released) throw new AgentProviderError();
                try {
                  await host.tools.deliver(attempt, {callId, name, arguments: args}, send);
                } catch (error) {
                  reportHostFailure(error);
                  throw error;
                }
              },
            });
          }
          host.assertCurrent();
          model.assertCurrent();
          binding.assertCurrent?.();
          if (stopped) throw new AgentProviderError();
          host.emit({
            type: 'tools.ready',
            tools: host.tools.definitions.map(({name, version, fingerprint}) => ({name, version, fingerprint})),
          }, null);

          const drive = (request: RuntimeRunRequest, isRepair: boolean): Promise<RuntimeOutcome> => {
            if (active || released || stopped) return Promise.reject(new AgentProviderError());
            host.assertCurrent();
            binding.assertCurrent?.();
            active = request.attempt;
            resetHostFailure();
            const combinedSignal = AbortSignal.any([
              host.signal,
              runAbort.signal,
              ...(binding.signal ? [binding.signal] : []),
            ]);
            task = (async (): Promise<RuntimeOutcome> => {
              let attemptUsage: TokenUsage | undefined;
              try {
                const useResume = Boolean(isRepair && binding.driver.capabilities.resumeRepair && lastSessionId);
                const initialSessionId = !isRepair && preassignedSessionId ? preassignedSessionId : undefined;
                if (initialSessionId) sessionIds.add(initialSessionId);
                const previousCandidate = isRepair
                  ? (request as RuntimeRepairRequest).previousCandidate ?? lastCandidateText
                  : '';
                const effectivePrompt = isRepair && !useResume
                  ? buildStatelessRepairPrompt(lastPrompt, previousCandidate, request.prompt)
                  : request.prompt;
                if (isRepair && active) {
                  try { host.emit({type: 'text.reset'}, active); } catch { /* settled attempt */ }
                }
                if (!isRepair) lastPrompt = request.prompt;

                const execution = await host.runModel(request.attempt, () => {
                  const invocation = executeCliInvocation({
                    driver: binding.driver,
                    configuration: binding.configuration,
                    mode: 'query',
                    model: model.value.model!,
                    reasoningEffort: model.value.reasoningEffort,
                    maxTokens: model.value.maxTokens,
                    contextWindow: model.value.contextWindow,
                    systemPrompt: host.systemPrompt,
                    prompt: effectivePrompt,
                    outputSchema: request.outputSchema,
                    workspace: runWorkspace,
                    mcp: bridge,
                    ...(initialSessionId ? {sessionId: initialSessionId} : {}),
                    ...(useResume ? {resumeSessionId: lastSessionId} : {}),
                    signal: combinedSignal,
                    budget,
                    authorizeModelRequest: model.value.authorizeModelRequest,
                    onUsage: usage => {
                      attemptUsage = usage;
                      if (active) host.emit({type: 'usage', usage: mergeAttemptUsage(completedUsage, usage)}, active);
                    },
                    onProgress: progress => {
                      if (active) host.emit({type: 'progress', progress: {stage: 'model', ...(progress.message ? {message: progress.message} : {})}}, active);
                    },
                    onTextDelta: delta => {
                      if (active && delta) host.emit({type: 'text.delta', delta}, active);
                    },
                    onTextReset: () => {
                      if (active) host.emit({type: 'text.reset'}, active);
                    },
                    onSession: sid => { sessionIds.add(sid); },
                    hostFailure,
                  });
                  activeInvocations.add(invocation);
                  void invocation.finally(() => activeInvocations.delete(invocation)).catch(() => {});
                  return invocation;
                });

                if (!isRepair || (request as RuntimeRepairRequest).previousCandidate === undefined) {
                  lastCandidateText = execution.text;
                }
                const effectiveSessionId = execution.sessionId ?? initialSessionId;
                if (effectiveSessionId) {
                  sessionIds.add(effectiveSessionId);
                  lastSessionId = effectiveSessionId;
                }
                return execution.finishReason === 'output_limit'
                  ? {terminal: {kind: 'output_limit'}, candidate: {text: execution.text}}
                  : {terminal: {kind: 'completed'}, candidate: {text: execution.text}};
              } catch (error) {
                if (cancellation || host.signal.aborted || binding.signal?.aborted) {
                  return {terminal: {kind: 'cancelled', cause: cancellation?.kind ?? cancellationCause(host.signal, 'cancelled')}};
                }
                if (error instanceof AgentYieldError) return {terminal: {kind: 'yielded'}};
                if (error instanceof AgentTimeoutError || error instanceof AgentNotConfiguredError) throw error;
                if (error instanceof AgentResponseError || (error instanceof ContextToolError && error.recovery === 'stop')) {
                  return {
                    terminal: {
                      kind: 'failed',
                      reason: error instanceof AgentResponseError && error.reason === 'tools_unverified' ? 'tools_unverified' : 'tool_failure',
                    },
                  };
                }
                if (error instanceof ProviderFailure) throw error;
                throw new AgentProviderError(undefined, errorDiagnostics(error));
              } finally {
                if (attemptUsage) completedUsage = mergeAttemptUsage(completedUsage, attemptUsage);
                active = undefined;
              }
            })();
            return task;
          };

          const handle: RuntimeHandle = {
            run: request => drive(request, false),
            repair: (request: RuntimeRepairRequest) => drive(request, true),
            async cancel(cause) {
              cancellation ??= cause;
              runAbort.abort(cause);
            },
            async close() {
              try { await closeResources(); } finally { handles.delete(handle); }
            },
          };
          handles.add(handle);
          return handle;
        } catch (error) {
          await closeResources().catch(() => {});
          if (
            error instanceof AgentNotConfiguredError ||
            error instanceof AgentTimeoutError ||
            error instanceof AgentResponseError ||
            error instanceof ProviderFailure ||
            error instanceof CliProfileError
          ) {
            throw error;
          }
          throw new AgentProviderError(undefined, errorDiagnostics(error));
        }
      })();
      preparations.add(preparing);
      void preparing.then(() => preparations.delete(preparing), () => preparations.delete(preparing));
      return preparing;
    },
  };

  return Object.assign(provider, {
    quiesce() { accepting = false; },
    close() {
      return closing ??= (async () => {
        accepting = false;
        stopped = true;
        for (const abort of abortPreparations) abort();
        await Promise.allSettled([...preparations]);
        const results = await Promise.allSettled([...handles].map(handle => handle.cancel({kind: 'scope_stopped'}).finally(() => handle.close())));
        if (results.some(result => result.status === 'rejected')) throw new AgentProviderError();
      })();
    },
  });
}

export function prepareCliRun(
  expectedRuntimeId: string,
  selection: ResolvedRunSelection,
  dependencies: Omit<HostRunDependencies, 'profile' | 'identity'> & {readonly runId: string},
  assembly: HostSessionAssembly,
) {
  if (selection.runtime.runtimeId !== expectedRuntimeId || !isDeepStrictEqual(selection.modelSelection, dependencies.model.selection)) {
    throw new CliProfileError('cli_profile_invalid');
  }
  const {runId, ...ports} = dependencies;
  const profile = selection.runtime;
  return createHostRunSession(
    {
      ...ports,
      profile,
      identity: {
        runId,
        runtime: {
          id: profile.runtimeId,
          revision: profile.binding.revision,
          profileId: profile.profileId,
          profileRevision: profile.profileRevision,
          assemblyFingerprint: profile.assemblyFingerprint,
        },
        model: selection.modelSelection,
      },
    },
    assembly,
  );
}

/** Generic writable ImportCapability backed by any Coding Agent CLI driver.
 * Never attaches archive MCP tools; only exposes the private import workspace. */
export function createCliImportAgent(
  options: Omit<AgentOptions, 'reader'>,
  binding: CliRuntimeBinding,
): ImportCapability {
  if (!binding.driver.capabilities.importWorkspace) {
    throw new AgentProviderError({category: 'blocked', code: 'runtime_unavailable', executionStarted: false});
  }
  let closed = false;
  const controllers = new Set<AbortController>();
  const pending = new Set<Promise<ImportAgentResult>>();

  async function execute(input: ImportAgentInput, onUsage?: (usage: TokenUsage) => void): Promise<ImportAgentResult> {
    if (closed) throw new AgentProviderError();
    if (!options.model?.trim()) throw new AgentNotConfiguredError();
    binding.assertCurrent?.();
    const controller = new AbortController();
    controllers.add(controller);
    const signal = binding.signal ? AbortSignal.any([controller.signal, binding.signal]) : controller.signal;
    const budget = new ActiveExecutionBudget(
      options.agentTimeoutMs === undefined ? DEFAULT_AGENT_EXECUTION_TIMEOUT_MS : options.agentTimeoutMs,
    );
    const initialPrompt = importRequestPayload(input);
    const importWorkspace = await realpath(input.workspace).catch(() => input.workspace);
    const preassignedSessionId = binding.driver.capabilities.resumeRepair ? randomUUID() : undefined;
    let currentPrompt = initialPrompt;
    let lastSessionId: string | undefined;
    let lastText = '';
    const sessionIds = new Set<string>();
    const activeInvocations = new Set<Promise<unknown>>();

    try {
      for (let repair = 0;; repair++) {
        const useResume = Boolean(repair > 0 && binding.driver.capabilities.resumeRepair && lastSessionId);
        const initialSessionId = repair === 0 && preassignedSessionId ? preassignedSessionId : undefined;
        if (initialSessionId) sessionIds.add(initialSessionId);
        const effectivePrompt = repair > 0 && !useResume
          ? buildStatelessRepairPrompt(initialPrompt, lastText, currentPrompt)
          : currentPrompt;

        const run = () => {
          const invocation = executeCliInvocation({
            driver: binding.driver,
            configuration: binding.configuration,
            mode: 'import',
            model: options.model!,
            reasoningEffort: options.reasoningEffort,
            maxTokens: options.maxTokens,
            contextWindow: options.contextWindow ?? resolveCliPluginContextWindow(binding),
            systemPrompt: importSkillDescriptor.content,
            prompt: effectivePrompt,
            outputSchema: IMPORT_ANSWER_SCHEMA,
            workspace: importWorkspace,
            ...(initialSessionId ? {sessionId: initialSessionId} : {}),
            ...(useResume ? {resumeSessionId: lastSessionId} : {}),
            signal,
            budget,
            authorizeModelRequest: options.authorizeModelRequest,
            onUsage,
            onSession: sid => { sessionIds.add(sid); },
          });
          activeInvocations.add(invocation);
          void invocation.finally(() => activeInvocations.delete(invocation)).catch(() => {});
          return invocation;
        };

        const execution = options.runModel ? await options.runModel(run, signal) : await run();
        lastText = execution.text;
        const effectiveSessionId = execution.sessionId ?? initialSessionId;
        if (effectiveSessionId) {
          sessionIds.add(effectiveSessionId);
          lastSessionId = effectiveSessionId;
        }
        try {
          return parseImportPreview(execution.text, input.workspace);
        } catch (error) {
          if (!(error instanceof AgentResponseError) || repair >= MAX_OUTPUT_REPAIRS) throw error;
          currentPrompt = importRepairPrompt(error.message);
        }
      }
    } finally {
      controller.abort({kind: 'cancelled'});
      if (activeInvocations.size) await Promise.allSettled([...activeInvocations]);
      if (binding.driver.cleanupSession) {
        for (const sessionId of sessionIds) {
          await Promise.resolve().then(() => binding.driver.cleanupSession!({
            sessionId,
            cwd: importWorkspace,
            configuration: binding.configuration,
          })).catch(() => {});
        }
      }
      sessionIds.clear();
      controllers.delete(controller);
    }
  }

  return {
    prepare(input: ImportAgentInput, _observer?: ImportAgentObserver, onUsage?: (usage: TokenUsage) => void) {
      const task = execute(input, onUsage);
      pending.add(task);
      void task.finally(() => pending.delete(task)).catch(() => {});
      return task;
    },
    async close() {
      closed = true;
      for (const controller of controllers) controller.abort({kind: 'scope_stopped'});
      await Promise.allSettled([...pending]);
    },
  };
}
