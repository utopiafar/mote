import {isDeepStrictEqual} from 'node:util';
import type {Cancellation} from '@mote/shared/plugin-contracts';
import {OPENCODE_GO_PROVIDER} from '@mote/shared/models';
import {ProviderFailure, errorDiagnostics} from '@mote/shared';
import {AgentNotConfiguredError, AgentProviderError, AgentResponseError, AgentTimeoutError, type AgentOptions} from '../../types.js';
import {createHttpConversation, type HttpRunnerOptions} from '../../models/http-runner.js';
import {validateModelOptions} from '../../models/provider-registry.js';
import type {RuntimeProvider, RuntimeHandle, RuntimeRunRequest, RuntimeOutcome, RuntimeAttempt, RuntimeToolPayload} from '../contracts.js';
import type {ResolvedRunSelection, RuntimeProfileConfiguration} from '../profile.js';
import {createHostRunSession, type HostSessionAssembly} from '../../host/run-session.js';
import type {HostRunDependencies} from '../../host/run-contracts.js';
import {AgentYieldError} from '../../host-controls.js';
import {ContextToolError} from '../../tool-errors.js';

export const HTTP_RUNTIME_ID = 'mote.runtime.http';
export const LEGACY_DSH_RUNTIME_ID = 'mote.runtime.dsh';

export function isHttpRuntimeId(id: string): boolean {
  return id === HTTP_RUNTIME_ID || id === LEGACY_DSH_RUNTIME_ID;
}

export class HttpProfileError extends Error {
  constructor(readonly code: 'http_profile_invalid') {
    super(code);
    this.name = 'HttpProfileError';
  }
}

export type HttpModelAdapter = Omit<AgentOptions, 'reader' | 'codex' | 'runModel' | 'contextToolMode'> & Pick<HttpRunnerOptions, 'taskKind' | 'outputReserve'>;

export function httpModelConfigured(options: HttpModelAdapter): boolean {
  const local = options.allowUnauthenticatedLocal && options.baseUrl && ['localhost', '127.0.0.1', '[::1]'].includes(new URL(options.baseUrl).hostname);
  return Boolean(options.model?.trim() && (options.apiKey?.trim() || local));
}

export interface HttpProviderOptions {
  readonly fetchImpl?: typeof fetch;
}

export function prepareHttpRun(
  selection: ResolvedRunSelection,
  dependencies: Omit<HostRunDependencies, 'profile' | 'identity'> & {readonly runId: string},
  assembly: HostSessionAssembly,
) {
  if (!isHttpRuntimeId(selection.runtime.runtimeId) || !isDeepStrictEqual(selection.modelSelection, dependencies.model.selection)) {
    throw new HttpProfileError('http_profile_invalid');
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

/** Direct in-process HTTP runtime provider using a fetch tool-calling loop. */
export function createHttpRuntimeProvider(options: HttpProviderOptions = {}) {
  let accepting = true;
  let stopped = false;
  const handles = new Set<RuntimeHandle>();
  let closing: Promise<void> | undefined;

  const provider: RuntimeProvider<RuntimeProfileConfiguration, HttpModelAdapter> = {
    capabilities: Object.freeze({
      modelTransports: ['deepseek', 'openai-completions', 'openai-responses', 'anthropic-messages', 'google-generative-ai'],
      taskKinds: ['query'],
      tools: true,
      images: true,
      importWorkspace: false,
      hostDelegation: true,
      nativeDelegation: false,
      recovery: 'same-process',
      replacement: 'restart',
    }),
    async prepare(profile, model, host) {
      if (!accepting || stopped) {
        throw new AgentProviderError({category: 'blocked', code: 'runtime_unavailable', executionStarted: false});
      }
      if (typeof host.systemPrompt !== 'string' || !host.systemPrompt.trim()) {
        throw new HttpProfileError('http_profile_invalid');
      }
      host.assertCurrent();
      model.assertCurrent();
      const adapter = structuredClone({...model.value, authorizeModelRequest: undefined});
      const authorize = model.value.authorizeModelRequest;
      validateModelOptions(adapter);
      if (!httpModelConfigured(adapter)) throw new AgentNotConfiguredError();
      if (
        adapter.model !== model.selection.modelId ||
        (adapter.protocol ?? 'deepseek') !== model.selection.transport ||
        !isDeepStrictEqual(model.selection, host.identity.model) ||
        host.identity.runtime.id !== profile.runtimeId ||
        host.identity.runtime.profileId !== profile.profileId ||
        host.identity.runtime.profileRevision !== profile.profileRevision ||
        host.identity.runtime.assemblyFingerprint !== profile.assemblyFingerprint ||
        !provider.capabilities.taskKinds.includes(profile.taskKind)
      ) {
        throw new HttpProfileError('http_profile_invalid');
      }

      let active: RuntimeAttempt | undefined;
      let cancellation: Cancellation | undefined;
      let released = false;
      const runAbort = new AbortController();

      host.emit(
        {type: 'tools.ready', tools: host.tools.definitions.map(({name, version, fingerprint}) => ({name, version, fingerprint}))},
        null,
      );

      const conversation = createHttpConversation({
        ...adapter,
        systemPrompt: host.systemPrompt,
        tools: host.tools.definitions,
        sessionId: host.modelSessionId ?? host.identity.runId,
        fetchImpl: options.fetchImpl,
        authorizeRequest: async () => {
          host.assertCurrent();
          model.assertCurrent();
          await authorize?.();
          host.assertCurrent();
          model.assertCurrent();
        },
        onUsage: usage => {
          if (active) host.emit({type: 'usage', usage}, active);
        },
        onProgress: progress => {
          if (active) host.emit({type: 'progress', progress}, active);
        },
        onAssistantTokens: tokens => {
          if (active) {
            try { host.reserveAssistantContext?.(active, tokens); } catch { /* settled attempt */ }
          }
        },
        onContextHeadroom: remainingTokens => {
          if (active) {
            try { host.syncContextHeadroom?.(active, remainingTokens); } catch { /* settled attempt */ }
          }
        },
        onTextDelta: delta => {
          if (active && delta) {
            try { host.emit({type: 'text.delta', delta}, active); } catch { /* settled attempt */ }
          }
        },
        onTextReset: () => {
          if (active) {
            try { host.emit({type: 'text.reset'}, active); } catch { /* settled attempt */ }
          }
        },
        onOpenCodeUsage: adapter.provider === OPENCODE_GO_PROVIDER.id
          ? usage => { if (active) host.emit({type: 'opencode.request_usage', usage}, active); }
          : undefined,
        executeTool: async (call, toolSignal) => {
          toolSignal.throwIfAborted();
          const attempt = active;
          if (!attempt) throw new AgentProviderError();
          let delivered: RuntimeToolPayload | undefined;
          await host.tools.deliver(attempt, {callId: call.callId, name: call.name, arguments: call.arguments}, async payload => {
            delivered = payload;
          });
          if (!delivered) throw new AgentResponseError('Tool delivery did not produce a payload.', 'tool_failure');
          return delivered;
        },
      });

      const drive = async (request: RuntimeRunRequest): Promise<RuntimeOutcome> => {
        if (active || released || stopped) throw new AgentProviderError();
        host.assertCurrent();
        active = request.attempt;
        const signal = AbortSignal.any([host.signal, runAbort.signal]);
        try {
          return await host.runModel(request.attempt, () => conversation.run(request.prompt, signal, request.outputSchema));
        } catch (error) {
          if (cancellation || host.signal.aborted || runAbort.signal.aborted) {
            return {terminal: {kind: 'cancelled', cause: cancellation?.kind ?? 'cancelled'}};
          }
          if (error instanceof AgentYieldError) return {terminal: {kind: 'yielded'}};
          if (error instanceof ContextToolError && error.recovery === 'stop') {
            return {terminal: {kind: 'failed', reason: 'tool_failure'}};
          }
          if (error instanceof ProviderFailure || error instanceof AgentResponseError || error instanceof AgentTimeoutError || error instanceof AgentProviderError) {
            throw error;
          }
          throw new AgentProviderError(undefined, {...errorDiagnostics(error), stage: 'model'});
        } finally {
          active = undefined;
        }
      };

      const handle: RuntimeHandle = {
        run: drive,
        repair: drive,
        async cancel(cause) {
          cancellation ??= cause;
          if (!runAbort.signal.aborted) runAbort.abort(cause);
        },
        async close() {
          released = true;
          if (!runAbort.signal.aborted) runAbort.abort({kind: 'scope_stopped'});
          handles.delete(handle);
        },
      };
      handles.add(handle);
      return handle;
    },
  };

  return Object.assign(provider, {
    quiesce() { accepting = false; },
    close() {
      return closing ??= (async () => {
        accepting = false;
        stopped = true;
        await Promise.allSettled([...handles].map(handle => handle.cancel({kind: 'scope_stopped'}).finally(() => handle.close())));
      })();
    },
  });
}
