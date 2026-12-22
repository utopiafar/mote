import {createHash, randomUUID} from 'node:crypto';
import {setImmediate as yieldTurn} from 'node:timers/promises';
import {Context, Service, type Plugin} from '@deepseek-ai/cordis';
import type {ScopeIdentity, ServiceContract} from '@mote/shared/plugin-contracts';
import {DEFAULT_MODEL_MAX_TOKENS, type ModelProfile} from '@mote/shared/models';
import type {RuntimeHostCapability} from '@mote/shared/agent-runtimes';
import {ActiveExecutionBudget, DEFAULT_AGENT_EXECUTION_TIMEOUT_MS} from './active-budget.js';
import {AgentYieldError} from './host-controls.js';
import {createHostOutputProvider} from './host/output.js';
import {REPORT_FILE_TOOL_NAMES} from './host/report-files.js';
import {hostOutputService, type HostRunEvent, type HostRunSession} from './host/run-contracts.js';
import {assembleHostContext, settleHostCleanup} from './host/run-session.js';
import {createContextToolSession} from './context-tool-session.js';
import {httpImportCapabilityDescriptor} from './import-agent.js';
import {codexImportCapabilityDescriptor} from './codex-import.js';
import {estimateSerializedTokens} from './models/context-budget.js';
import {contextToolPayload} from './models/http-runner.js';
import {estimateToolPayloadTokens} from './models/image-budget.js';
import {resolveTaskBudget, validateModelOptions, type ModelTaskKind} from './models/provider-registry.js';
import type {CliRuntimeBinding} from './runtime/cli/contracts.js';
import {CLI_RUNTIME_ID_PREFIX, cliRuntimeId, createCliImportAgent, createCliRuntimeProvider, prepareCliRun, type CliModelAdapter} from './runtime/cli/provider.js';
import {CODEX_CONSERVATIVE_CONTEXT_WINDOW, codexContextCapacity} from './runtime/codex/launch.js';
import {CODEX_RUNTIME_ID, createCodexRuntimeProvider, prepareCodexRun, type CodexModelAdapter} from './runtime/codex/provider.js';
import {runtimeService, type RuntimeCapabilities, type RuntimeProvider, type RuntimeToolCall, type RuntimeToolDefinition} from './runtime/contracts.js';
import {createDirectBinding, createDirectLease, createDirectScope, type DirectScope} from './runtime/direct-scope.js';
import {HTTP_RUNTIME_ID, createHttpRuntimeProvider, httpModelConfigured, prepareHttpRun, type HttpModelAdapter} from './runtime/http/provider.js';
import {ImportCapabilityRegistry, type ImportAgentLaunch, type ImportCapability, type ImportCapabilityDescriptor} from './runtime/import-capability.js';
import {resolveRunSelection, type ResolvedRunSelection, type TrustedRuntimeLaunch} from './runtime/profile.js';
import {bundledSkills, SKILL_VERSION} from './skills.js';
import {taskTools} from './task-context.js';
import type {SkillDescriptor} from './tasks/descriptor.js';
import {displayTime} from './time.js';
import {contextToolDefinitions, contextToolSnapshot, pinContextTools, readPackFacts, releaseContextTools} from './tool-contributions.js';
import {ContextToolError} from './tool-errors.js';
import {defineToolDescriptor, type ToolDescriptor} from './tools/descriptor.js';
import {codexImageMetadata, type ImagePayload} from './tools/image-result.js';
import {createRegisteredReadPacks, type ReadPackRegistration} from './tools/registry.js';
import {toRuntimeToolDefinition, toolInputSchema} from './tools/runtime-schema.js';
import {
  AgentInputError,
  AgentNotConfiguredError,
  AgentProviderError,
  AgentResponseError,
  reportProgress,
  reportTrace,
  type AgentAnswer,
  type AgentOptions,
  type QueryInput,
  type QueryRunLease,
} from './types.js';

export interface AgentRunStartEvent {
  readonly runId: string;
  readonly runtimeId: string;
  readonly protocol: string;
  readonly model?: string;
  readonly skill?: string;
  readonly responseMode: string;
}

export interface AgentToolCallEvent {
  readonly runId: string;
  readonly tool: string;
  readonly arguments: unknown;
}

export interface AgentToolResultEvent {
  readonly runId: string;
  readonly tool: string;
  readonly ok: boolean;
  readonly errorName?: string;
}

export interface AgentTextDeltaEvent {
  readonly runId: string;
  readonly delta: string;
}

export interface AgentRunCompleteEvent {
  readonly runId: string;
  readonly runtimeId: string;
  readonly citations: readonly string[];
  readonly toolCalls: number;
}

export interface AgentRunErrorEvent {
  readonly runId: string;
  readonly runtimeId: string;
  readonly errorName: string;
  readonly yielded?: boolean;
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    moteAgent: MoteAgentService;
  }
  interface Events {
    'mote/agent/run-start'(event: AgentRunStartEvent): void;
    'mote/agent/tool-call'(event: AgentToolCallEvent): void;
    'mote/agent/tool-result'(event: AgentToolResultEvent): void;
    'mote/agent/text-delta'(event: AgentTextDeltaEvent): void;
    'mote/agent/run-complete'(event: AgentRunCompleteEvent): void;
    'mote/agent/run-error'(event: AgentRunErrorEvent): void;
  }
}

type RuntimeDependencies = Parameters<typeof prepareHttpRun>[1];
type RuntimeAssembly = Parameters<typeof prepareHttpRun>[2];

export type ManagedRuntimeProvider = RuntimeProvider<any, any> & {
  quiesce(): void;
  close(): Promise<void>;
};

/** One Cordis-registered Agent runtime (HTTP, Codex, or a CLI runtime plugin). */
export interface AgentRuntimeDescriptor {
  readonly id: string;
  readonly version: string;
  readonly profile: {readonly id: string; readonly name: string};
  readonly capabilities: RuntimeCapabilities;
  readonly configured: (options: AgentOptions) => boolean;
  readonly modelAdapter: (options: AgentOptions) => HttpModelAdapter | CodexModelAdapter | CliModelAdapter;
  readonly modelSettings: (options: AgentOptions) => ModelProfile['settings'];
  readonly launch: (options: AgentOptions) => TrustedRuntimeLaunch | undefined;
  readonly emitHostToolTrace: boolean;
  readonly createProvider: () => ManagedRuntimeProvider;
  readonly prepare: (selection: ResolvedRunSelection, dependencies: RuntimeDependencies, assembly: RuntimeAssembly) => Promise<HostRunSession>;
  /** Optional match predicate for multi-instance transports such as cli-plugin. */
  readonly matches?: (options: AgentOptions) => boolean;
}

export class AgentRuntimeUnavailableError extends Error {
  readonly statusCode = 503;
  readonly code = 'runtime_unavailable' as const;
  constructor(readonly protocol: string, message = `No registered runtime supports model transport "${protocol}".`) {
    super(message);
    this.name = 'AgentRuntimeUnavailableError';
  }
}

class AgentClosedError extends Error {
  constructor() { super('Agent is closed'); }
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fixedModelService: ServiceContract<HttpModelAdapter | CodexModelAdapter | CliModelAdapter> = {id: 'mote.agent.fixed-model', apiVersion: '1'};

function httpAdapter(options: AgentOptions): HttpModelAdapter {
  const {ctx: _ctx, reader: _reader, runModel: _runModel, contextToolMode: _contextToolMode, codex: _codex, ...adapter} = options;
  return adapter;
}

function codexAdapter(options: AgentOptions): CodexModelAdapter {
  return {
    model: options.model,
    contextWindow: options.contextWindow,
    reasoningEffort: options.reasoningEffort,
    serviceTier: options.serviceTier,
    ...(options.authorizeModelRequest ? {authorizeModelRequest: options.authorizeModelRequest} : {}),
  };
}

function codexLaunch(options: AgentOptions): TrustedRuntimeLaunch | undefined {
  const launch = Object.fromEntries(Object.entries({executable: options.codex?.executable, home: options.codex?.home}).filter(([, value]) => value !== undefined));
  return Object.keys(launch).length ? launch as TrustedRuntimeLaunch : undefined;
}

function cliAdapter(options: AgentOptions): CliModelAdapter {
  return {
    model: options.model,
    contextWindow: options.contextWindow,
    maxTokens: options.maxTokens,
    reasoningEffort: options.reasoningEffort,
    agentTimeoutMs: options.agentTimeoutMs,
    pluginInstanceId: options.pluginInstanceId,
    ...(options.authorizeModelRequest ? {authorizeModelRequest: options.authorizeModelRequest} : {}),
  };
}

export function createCliRuntimeDescriptor(binding: CliRuntimeBinding): AgentRuntimeDescriptor {
  const id = cliRuntimeId(binding.instanceId);
  return Object.freeze<AgentRuntimeDescriptor>({
    id,
    version: '1.0.0',
    profile: {id: `cli-plugin-${binding.instanceId}`, name: binding.driver.name},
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
    matches: options => {
      if (options.protocol !== 'cli-plugin') return false;
      if (options.pluginInstanceId) return options.pluginInstanceId === binding.instanceId;
      return options.cliRuntime?.instanceId === binding.instanceId;
    },
    configured: options => Boolean(options.model?.trim() && binding && !binding.signal?.aborted),
    modelAdapter: cliAdapter,
    modelSettings: options => ({
      provider: options.provider ?? 'cli-plugin',
      protocol: 'cli-plugin',
      baseUrl: '',
      model: options.model!,
      pluginInstanceId: binding.instanceId,
      apiKey: '',
      headers: {},
      extraBody: {},
      allowUnauthenticatedLocal: false,
      reasoningEffort: options.reasoningEffort ?? 'auto',
      maxTokens: options.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
      modelRequestTimeoutMs: null,
      agentTimeoutMs: options.agentTimeoutMs ?? null,
    }),
    launch: () => undefined,
    emitHostToolTrace: true,
    createProvider: () => createCliRuntimeProvider(binding),
    prepare: (selection, dependencies, assembly) => prepareCliRun(id, selection, dependencies, assembly),
  });
}

export const HTTP_RUNTIME_DESCRIPTOR: AgentRuntimeDescriptor = Object.freeze<AgentRuntimeDescriptor>({
  id: HTTP_RUNTIME_ID,
  version: '1.0.0',
  profile: {id: 'fixed-http', name: 'HTTP'},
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
  configured: options => httpModelConfigured(httpAdapter(options)),
  modelAdapter: httpAdapter,
  modelSettings: options => ({
    provider: options.provider ?? 'custom',
    protocol: options.protocol ?? 'deepseek',
    baseUrl: options.baseUrl ?? '',
    model: options.model!,
    apiKey: options.apiKey ?? '',
    headers: options.headers ?? {},
    extraBody: options.extraBody ?? {},
    allowUnauthenticatedLocal: options.allowUnauthenticatedLocal ?? false,
    reasoningEffort: options.reasoningEffort ?? 'auto',
    maxTokens: options.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
    modelRequestTimeoutMs: options.requestTimeoutMs ?? null,
    agentTimeoutMs: options.agentTimeoutMs ?? null,
  }),
  launch: () => undefined,
  emitHostToolTrace: true,
  createProvider: () => createHttpRuntimeProvider(),
  prepare: (selection, dependencies, assembly) => prepareHttpRun(selection, dependencies, assembly),
});

export const CODEX_RUNTIME_DESCRIPTOR: AgentRuntimeDescriptor = Object.freeze<AgentRuntimeDescriptor>({
  id: CODEX_RUNTIME_ID,
  version: '1.0.0',
  profile: {id: 'fixed-codex', name: 'Codex'},
  capabilities: Object.freeze({
    modelTransports: ['codex-app-server'],
    taskKinds: ['query'],
    tools: true,
    images: true,
    importWorkspace: false,
    hostDelegation: true,
    nativeDelegation: false,
    recovery: 'same-process',
    replacement: 'restart',
  }),
  configured: options => Boolean(options.model?.trim()),
  modelAdapter: codexAdapter,
  modelSettings: options => ({
    provider: options.provider ?? 'codex',
    protocol: options.protocol ?? 'codex-app-server',
    baseUrl: options.baseUrl ?? '',
    model: options.model!,
    apiKey: options.apiKey ?? '',
    headers: options.headers ?? {},
    extraBody: options.extraBody ?? {},
    allowUnauthenticatedLocal: false,
    reasoningEffort: options.reasoningEffort ?? 'auto',
    ...(options.serviceTier ? {serviceTier: options.serviceTier} : {}),
    maxTokens: options.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
    modelRequestTimeoutMs: null,
    agentTimeoutMs: options.agentTimeoutMs ?? null,
  }),
  launch: codexLaunch,
  emitHostToolTrace: true,
  createProvider: () => createCodexRuntimeProvider(),
  prepare: (selection, dependencies, assembly) => prepareCodexRun(selection, dependencies, assembly),
});

interface RegisteredToolEntry {
  readonly descriptor: ToolDescriptor;
  readonly controller: AbortController;
}

export interface AgentHandle {
  readonly configured: boolean;
  query(input: QueryInput, lease?: QueryRunLease): Promise<AgentAnswer>;
  close(): Promise<void>;
}

/** Cordis-native Agent plugin service. Owns runtime providers, plugin read tools,
 * skills, and import capabilities; every registration binds to the calling
 * plugin's Cordis fiber via `ctx.effect` and automatically cleans up on unload. */
export class MoteAgentService extends Service {
  private readonly runtimes = new Map<string, AgentRuntimeDescriptor>();
  private readonly cliBindings = new Map<string, CliRuntimeBinding>();
  private readonly tools = new Map<string, RegisteredToolEntry>();
  private readonly skills = new Map<string, SkillDescriptor>();
  private readonly importCapabilities = new Map<string, ImportCapabilityDescriptor>();

  constructor(ctx: Context) {
    super(ctx, 'moteAgent');
  }

  /** Register a query runtime plugin. Automatically removed when the caller plugin unloads. */
  registerRuntime(descriptor: AgentRuntimeDescriptor): () => void {
    return this.ctx.effect(() => {
      if (this.runtimes.has(descriptor.id)) {
        throw new Error(`Agent runtime "${descriptor.id}" is already registered.`);
      }
      this.runtimes.set(descriptor.id, descriptor);
      return () => {
        if (this.runtimes.get(descriptor.id) === descriptor) {
          this.runtimes.delete(descriptor.id);
        }
      };
    });
  }

  /** Register an external CLI runtime plugin (e.g. qoder-cli). Automatically removed on unload. */
  registerCliRuntime(binding: CliRuntimeBinding): () => void {
    const descriptor = createCliRuntimeDescriptor(binding);
    return this.ctx.effect(() => {
      this.cliBindings.set(binding.instanceId, binding);
      if (this.runtimes.has(descriptor.id)) {
        throw new Error(`CLI runtime "${descriptor.id}" is already registered.`);
      }
      this.runtimes.set(descriptor.id, descriptor);
      return () => {
        if (this.runtimes.get(descriptor.id) === descriptor) this.runtimes.delete(descriptor.id);
        if (this.cliBindings.get(binding.instanceId) === binding) this.cliBindings.delete(binding.instanceId);
      };
    });
  }

  /** Register a read-only tool plugin. Unloading the plugin immediately aborts in-flight calls and removes the tool. */
  registerTool(input: ToolDescriptor): () => void {
    const descriptor = defineToolDescriptor(input);
    return this.ctx.effect(() => {
      if (this.tools.has(descriptor.name)) {
        throw new ContextToolError('duplicate_tool', `Agent tool "${descriptor.name}" is already registered.`, 'stop', {name: descriptor.name});
      }
      const controller = new AbortController();
      const entry: RegisteredToolEntry = {descriptor, controller};
      this.tools.set(descriptor.name, entry);
      return () => {
        if (this.tools.get(descriptor.name) === entry) this.tools.delete(descriptor.name);
        if (!controller.signal.aborted) {
          controller.abort(new ContextToolError('stale_tool_pin', `Agent tool "${descriptor.name}" was unloaded.`, 'stop', {name: descriptor.name}));
        }
      };
    });
  }

  /** Register a batch of read-only tool plugins under the caller's Cordis scope. */
  registerTools(descriptors: readonly ToolDescriptor[]): () => void {
    const validated = descriptors.map(defineToolDescriptor);
    return this.ctx.effect(() => {
      const cleanups: Array<() => void> = [];
      try {
        for (const descriptor of validated) {
          if (this.tools.has(descriptor.name)) {
            throw new ContextToolError('duplicate_tool', `Agent tool "${descriptor.name}" is already registered.`, 'stop', {name: descriptor.name});
          }
          const controller = new AbortController();
          const entry: RegisteredToolEntry = {descriptor, controller};
          this.tools.set(descriptor.name, entry);
          cleanups.push(() => {
            if (this.tools.get(descriptor.name) === entry) this.tools.delete(descriptor.name);
            if (!controller.signal.aborted) {
              controller.abort(new ContextToolError('stale_tool_pin', `Agent tool "${descriptor.name}" was unloaded.`, 'stop', {name: descriptor.name}));
            }
          });
        }
      } catch (error) {
        for (const dispose of cleanups.reverse()) dispose();
        throw error;
      }
      return () => {
        for (const dispose of cleanups.reverse()) dispose();
      };
    });
  }

  /** Register a bundled or plugin-supplied skill. Automatically removed on unload. */
  registerSkill(skill: SkillDescriptor): () => void {
    return this.ctx.effect(() => {
      this.skills.set(skill.name, skill);
      return () => {
        if (this.skills.get(skill.name) === skill) this.skills.delete(skill.name);
      };
    });
  }

  /** Register an import runtime capability (HTTP, Codex, or CLI). Automatically removed on unload. */
  registerImportRuntime(descriptor: ImportCapabilityDescriptor): () => void {
    return this.ctx.effect(() => {
      this.importCapabilities.set(descriptor.id, descriptor);
      return () => {
        if (this.importCapabilities.get(descriptor.id) === descriptor) this.importCapabilities.delete(descriptor.id);
      };
    });
  }

  listRuntimes(): readonly AgentRuntimeDescriptor[] {
    return Object.freeze([...this.runtimes.values()]);
  }

  listTools(): readonly ToolDescriptor[] {
    return Object.freeze([...this.tools.values()].map(entry => entry.descriptor));
  }

  listSkills(): readonly SkillDescriptor[] {
    return Object.freeze([...this.skills.values()]);
  }

  /** Live Cordis-managed read tool registrations ready for `pinContextTools`. */
  toolRegistrations(): readonly ReadPackRegistration[] {
    const batches: ReadPackRegistration[] = [];
    for (const entry of this.tools.values()) {
      const {descriptor, controller} = entry;
      batches.push({
        descriptors: [descriptor],
        lifecycle: {
          signal: controller.signal,
          assertCurrent: () => {
            controller.signal.throwIfAborted();
            if (this.tools.get(descriptor.name) !== entry) {
              throw new ContextToolError('stale_tool_pin', `Agent tool "${descriptor.name}" was unloaded.`, 'stop', {name: descriptor.name});
            }
          },
        },
      });
    }
    return Object.freeze(batches);
  }

  /** Select the registered runtime plugin matching the requested model transport. */
  resolveRuntime(options: AgentOptions): AgentRuntimeDescriptor | undefined {
    const protocol = options.protocol ?? 'deepseek';
    if (protocol === 'cli-plugin') {
      const registered = [...this.runtimes.values()].filter(runtime =>
        runtime.capabilities.modelTransports.includes('cli-plugin') &&
        runtime.capabilities.taskKinds.includes('query') &&
        (runtime.matches ? runtime.matches(options) : true),
      );
      if (registered.length === 1) return registered[0]!;
      if (registered.length > 1) {
        throw new AgentRuntimeUnavailableError(protocol, 'Multiple CLI runtime plugins matched the requested model configuration.');
      }
      if (options.cliRuntime) return createCliRuntimeDescriptor(options.cliRuntime);
      return undefined;
    }
    const matches = [...this.runtimes.values()].filter(runtime =>
      runtime.capabilities.modelTransports.includes(protocol) &&
      runtime.capabilities.taskKinds.includes('query') &&
      (!runtime.matches || runtime.matches(options)),
    );
    if (matches.length === 1) return matches[0]!;
    if (matches.length > 1) {
      throw new AgentRuntimeUnavailableError(protocol, `Multiple runtimes matched model transport "${protocol}".`);
    }
    throw new AgentRuntimeUnavailableError(protocol);
  }

  /** Create a query Agent bound to this Cordis Context (sharing its live runtimes, tools, skills, and events). */
  createAgent(original: AgentOptions, ownedContext?: Context): AgentHandle {
    validateModelOptions(original);
    const options = {
      ...original,
      headers: original.headers && {...original.headers},
      extraBody: original.extraBody && structuredClone(original.extraBody),
    };
    const selectedRuntime = this.resolveRuntime(options);
    if (!selectedRuntime) {
      return {
        configured: false,
        async query() { throw new AgentNotConfiguredError(); },
        async close() { if (ownedContext) await ownedContext.fiber.dispose(); },
      };
    }
    const modelAdapter = selectedRuntime.modelAdapter(options);
    const configured = selectedRuntime.configured(options);
    const hostIdentity = {kind: 'central' as const, id: randomUUID()};
    const scopeIdentity = (id: string): ScopeIdentity => ({packageId: id, installationId: hostIdentity.id, instanceId: id, activationId: randomUUID(), host: hostIdentity});
    const selectedIdentity = scopeIdentity(selectedRuntime.id);
    const foundationIdentity = scopeIdentity('mote.agent.foundation');
    const runtimeBinding = createDirectBinding(runtimeService, selectedIdentity);
    const modelBinding = createDirectBinding(fixedModelService, foundationIdentity);
    const outputBinding = createDirectBinding(hostOutputService, foundationIdentity);
    const hostOutput = createHostOutputProvider();
    const allowedHostCapabilities: RuntimeHostCapability[] = [
      'tools',
      ...(selectedRuntime.capabilities.images ? ['images' as const] : []),
      ...(selectedRuntime.capabilities.hostDelegation ? ['hostDelegation' as const] : []),
    ];
    const launch = selectedRuntime.launch(options);
    const agentAbort = new AbortController();
    let closed = false;
    let closing: Promise<void> | undefined;
    let runtimeProvider: ManagedRuntimeProvider | undefined;
    let cachedSelection: ResolvedRunSelection | undefined;
    const pending = new Set<Promise<AgentAnswer>>();
    const scopes = new Set<DirectScope>();

    const ensureInitialized = () => {
      if (closed) throw new AgentClosedError();
      const provider = runtimeProvider ??= selectedRuntime.createProvider();
      const selection = cachedSelection ??= resolveRunSelection({
        revision: 0,
        profile: {
          id: selectedRuntime.profile.id,
          name: selectedRuntime.profile.name,
          revision: 0,
          runtimeProviderId: selectedRuntime.id,
          providerRef: {
            service: runtimeBinding.service,
            revision: runtimeBinding.revision,
            provider: {
              instance: {
                packageId: selectedIdentity.packageId,
                installationId: selectedIdentity.installationId,
                instanceId: selectedIdentity.instanceId,
              },
              contributionId: runtimeBinding.provider.contributionId,
            },
          },
          assembly: {packages: [], hooks: []},
          allowedHostCapabilities,
        },
        providers: [{id: selectedRuntime.id, binding: runtimeBinding, capabilities: provider.capabilities, availability: {state: 'active' as const}}],
        installedModules: [],
        model: {
          profile: {id: 'fixed-model', name: 'Fixed model', settings: selectedRuntime.modelSettings(options)},
          profileRevision: 0,
          modelRevision: 0,
          connectionFingerprint: hash(modelAdapter),
          capabilities: {tools: true, images: true},
        },
        requirements: {taskKind: 'query', capabilities: ['tools']},
        ...(launch ? {launch} : {}),
      });
      return {provider, selection};
    };

    const emitEvent = <K extends keyof import('@deepseek-ai/cordis').Events>(name: K, payload: Parameters<import('@deepseek-ai/cordis').Events[K]>[0]) => {
      try { (this.ctx.emit as (event: string, data: unknown) => void)(name as string, payload); } catch { /* Observer errors never break runs. */ }
    };

    const buildToolPacks = (rawInput: QueryInput): readonly ReadPackRegistration[] | undefined => {
      const cordisTools = this.toolRegistrations();
      if (!cordisTools.length) return rawInput.toolContributions;
      const basePacks: readonly ReadPackRegistration[] =
        rawInput.toolContributions ??
        options.reader.contextTools?.(readPackFacts(rawInput)) ??
        [{
          descriptors: createRegisteredReadPacks(readPackFacts(rawInput)).filter(descriptor =>
            descriptor.exposure === 'native' ||
            descriptor.requires.every(permission =>
              permission === 'progress' ||
              permission === 'contextEvidenceCatalog' ||
              (permission === 'actionCatalog' ? Boolean(rawInput.actionCatalog) : typeof options.reader[permission] === 'function'),
            ),
          ),
          lifecycle: {
            signal: rawInput.signal ?? new AbortController().signal,
            assertCurrent() {
              rawInput.signal?.throwIfAborted();
              rawInput.assertContextAuthority?.();
            },
          },
        }];
      const existingNames = new Set(basePacks.flatMap(pack => pack.descriptors.map(tool => tool.name)));
      const extra = cordisTools.filter(pack => pack.descriptors.every(tool => !existingNames.has(tool.name)));
      return extra.length ? Object.freeze([...basePacks, ...extra]) : basePacks;
    };

    const execute = async (raw: QueryInput): Promise<AgentAnswer> => {
      let preparationTurn = performance.now();
      const mergedToolContributions = buildToolPacks(raw);
      const input = pinContextTools({
        ...raw,
        ...(mergedToolContributions ? {toolContributions: mergedToolContributions} : {}),
        ...(raw.evidenceReadRanges ? {evidenceReadRanges: Object.freeze(raw.evidenceReadRanges.map(range => Object.freeze({...range})))} : {}),
        ...(options.contextToolMode ? {hostContextToolMode: options.contextToolMode} : {}),
      }, options.reader);
      input.signal?.throwIfAborted();
      if (closed) throw new AgentClosedError();
      if (!configured) throw new AgentNotConfiguredError();
      if (typeof input.question !== 'string' || !input.question.trim()) throw new AgentInputError();
      if (input.structuredAnswer?.allowBare && !input.validateOutput) throw new AgentInputError('allowBare structured answers require a Host validateOutput validator.');
      displayTime(new Date().toISOString(), input.timeZone);

      const querySkills = Object.freeze(
        (this.skills.size ? [...this.skills.values()] : [...bundledSkills])
          .filter(skill => skill.availability !== 'import')
          .map(skill => Object.freeze({...skill})),
      );
      const skillTool = Object.freeze({
        name: 'skill',
        version: SKILL_VERSION,
        fingerprint: hash(querySkills),
        description: 'Load the full instructions for a Host-granted bundled skill. Available skills:\n' + querySkills.map(skill => `${skill.name}: ${skill.description}`).join('\n'),
        inputSchema: {type: 'object', properties: {name: {type: 'string', enum: querySkills.map(skill => skill.name)}}, required: ['name'], additionalProperties: false},
      });

      const runId = randomUUID();
      const scope = createDirectScope(scopeIdentity('mote.agent.query'));
      scopes.add(scope);
      scope.defer(() => releaseContextTools(input));
      const signal = AbortSignal.any([scope.signal, ...(input.signal ? [input.signal] : [])]);
      const assertCurrent = () => {
        input.signal?.throwIfAborted();
        if (closed) throw new AgentClosedError();
        signal.throwIfAborted();
        input.assertContextAuthority?.();
      };
      const yieldPreparation = async () => {
        if (performance.now() - preparationTurn >= 50) {
          await yieldTurn();
          preparationTurn = performance.now();
        }
      };
      const trace = (event: Parameters<typeof reportTrace>[1]) => reportTrace(input, {...event, runId});

      let session: HostRunSession | undefined;
      let bridge: (Awaited<ReturnType<typeof createContextToolSession>>['session'] & {close(): Promise<void>}) | undefined;
      let releaseControl: (() => void) | void;
      let bridgeClosing: Promise<void> | undefined;
      const closeBridge = () => bridge ? bridgeClosing ??= bridge.close() : Promise.resolve();
      let primary = false;

      try {
        await yieldPreparation();
        assertCurrent();
        reportProgress(input, {stage: 'starting'});
        emitEvent('mote/agent/run-start', {
          runId,
          runtimeId: selectedRuntime.id,
          protocol: options.protocol ?? 'deepseek',
          model: options.model,
          skill: input.skill,
          responseMode: input.responseMode ?? 'answer',
        });
        trace({
          type: 'run.started',
          stage: 'starting',
          payload: {model: options.model, provider: options.provider, protocol: options.protocol, skill: input.skill ?? null, responseMode: input.responseMode ?? 'answer', question: input.question, traceContext: input.traceContext ?? null},
        });
        const {provider, selection} = ensureInitialized();
        await yieldPreparation();
        assertCurrent();
        const output = createDirectLease(hostOutput, outputBinding, agentAbort.signal);
        scope.defer(() => output.release());
        const runtime = createDirectLease<RuntimeProvider>(provider, runtimeBinding, agentAbort.signal);
        scope.defer(() => runtime.release());
        const modelPort = createDirectLease(modelAdapter, modelBinding, agentAbort.signal);
        scope.defer(() => modelPort.release());

        const openedSession = await createContextToolSession(options.reader, {...input, signal, onTrace: trace}, input.maxToolCalls ?? options.maxToolCalls);
        bridge = Object.assign(openedSession.session, {async close() { openedSession.close(); }});
        await yieldPreparation();
        assertCurrent();

        const toolSnapshot = contextToolSnapshot(input);
        const assertToolPins = () => {
          assertCurrent();
          try { toolSnapshot.assertAllActive(); }
          catch { throw new ContextToolError('stale_tool_pin', 'The registered tool was revoked or replaced.', 'stop'); }
        };
        const allowedTools = new Set(taskTools(input));
        const seeds = bridge.seedEvidence;
        const seedCompleteInline = (record: (typeof seeds)[number]) => {
          const range = record.textRange as {nextOffset?: number | null} | undefined;
          if (!range) return true;
          if (input.evidenceRanges?.length) return true;
          return range.nextOffset === null;
        };
        const allSeedsCompleteInline =
          (input.executionLane === 'background' || input.evidenceAnchors === true) &&
          input.evidenceIds !== undefined &&
          !input.evidenceReadRanges?.length &&
          input.skill !== 'calendar-extraction' &&
          seeds.length > 0 &&
          seeds.every(seedCompleteInline) &&
          input.evidenceIds.every(id => seeds.some(record => record.id === id));
        if (allSeedsCompleteInline) allowedTools.delete('evidence');

        const definitions: RuntimeToolDefinition[] = contextToolDefinitions(input)
          .filter(([name]) => allowedTools.has(name) && (selectedRuntime.capabilities.images || name !== 'read_image'))
          .map(([name, description, fields]) => {
            const pin = toolSnapshot.entries.find(tool => tool.name === name);
            return pin ? toRuntimeToolDefinition(pin) : {name, description, inputSchema: toolInputSchema(fields), version: '1', fingerprint: hash([description, fields])};
          });
        if (input.hostToolSelection === undefined && !input.skill && input.executionLane !== 'background' && querySkills.length > 0) {
          definitions.push(skillTool);
        }

        const {system, prompt, metrics, outputSchema} = assembleHostContext(input, bridge.seedEvidence, options.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS, input.maxToolCalls ?? options.maxToolCalls, definitions);
        trace({type: 'instructions.assembled', stage: 'starting', payload: {system, tools: definitions}});
        trace({type: 'context.assembled', stage: 'starting', payload: {prompt, metrics, seedEvidence: bridge.seedEvidence}});

        const traceTool = (event: Parameters<typeof reportTrace>[1]) => { if (selectedRuntime.emitHostToolTrace) trace(event); };
        const liveCliBinding = options.cliRuntime ?? (options.pluginInstanceId ? this.cliBindings.get(options.pluginInstanceId) : undefined);
        const taskKind: ModelTaskKind = input.responseMode === 'memory-extraction' || input.skill === 'memory-extraction' || input.skill === 'memory-strategy' || input.skill === 'coding-memory'
          ? 'memory'
          : input.skill === 'personal-insight'
            ? 'insight'
            : 'chat';
        const configuredWindow = input.modelBudget?.contextWindowSource === 'configured'
          ? input.modelBudget.contextWindow
          : options.contextWindow;
        const resolvedBudget = resolveTaskBudget({
          protocol: selectedRuntime.id === CODEX_RUNTIME_ID ? 'codex-app-server' : selectedRuntime.id.startsWith(CLI_RUNTIME_ID_PREFIX) ? 'cli-plugin' : options.protocol,
          contextWindow: configuredWindow,
          maxTokens: input.modelBudget?.maxTokens ?? options.maxTokens,
          declaredContextWindow: selectedRuntime.id.startsWith(CLI_RUNTIME_ID_PREFIX)
            ? liveCliBinding?.driver.capabilities.contextWindow
            : input.modelBudget?.contextWindowSource === 'known'
              ? input.modelBudget.contextWindow
              : undefined,
          codexCapacity: selectedRuntime.id === CODEX_RUNTIME_ID
            ? (codexContextCapacity(options.model ?? '', configuredWindow) ?? {
                contextWindow: configuredWindow ?? CODEX_CONSERVATIVE_CONTEXT_WINDOW,
                maxOutputTokens: input.modelBudget?.maxTokens ?? options.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
              })
            : undefined,
          taskKind,
        });
        const window = resolvedBudget.contextWindow;
        const outputReserve = resolvedBudget.outputReserve;
        const initialEstimate = estimateSerializedTokens({system, tools: definitions, prompt, outputSchema}).tokens;
        if ((selectedRuntime.id === CODEX_RUNTIME_ID || selectedRuntime.id.startsWith(CLI_RUNTIME_ID_PREFIX)) && initialEstimate + outputReserve > window) {
          throw new AgentProviderError({category: 'permanent', code: 'processing_limit', executionStarted: false}, {source: 'runtime', stage: 'startup', code: 'contextWindowExceeded', modelId: options.model});
        }

        let toolRemaining = Math.max(0, window - outputReserve - initialEstimate - 2048);
        const controlled = new Set([...(input.hostControlChannel?.definitions ?? []).map(tool => tool.name), ...(input.reportFiles ? REPORT_FILE_TOOL_NAMES : [])]);
        const paged = new Set(['evidence', 'context_evidence', 'context_evidence_catalog', 'material_read', 'attribution_context']);
        const omitted = () => ({text: JSON.stringify({budgetCoverage: {truncated: true, delivered: false, reason: 'The tool result did not fit the remaining model context. No result content was delivered. Request a smaller page or use already delivered evidence.'}})});

        const readHostTool = async (call: RuntimeToolCall, toolSignal: AbortSignal) => {
          emitEvent('mote/agent/tool-call', {runId, tool: call.name, arguments: call.arguments});
          traceTool({type: 'tool.started', stage: 'tool', phase: 'started', tool: call.name, payload: {arguments: call.arguments}});
          try {
            if (!call.arguments || typeof call.arguments !== 'object' || Array.isArray(call.arguments)) {
              throw new ContextToolError('invalid_tool_arguments', 'Expected object arguments.', 'correct_arguments');
            }
            toolRemaining = Math.max(0, toolRemaining - estimateSerializedTokens({name: call.name, arguments: call.arguments}).tokens - 128);
            if (call.name === skillTool.name) {
              const args = call.arguments as Record<string, unknown>;
              const skill = querySkills.find(item => item.name === args.name);
              if (Object.keys(args).some(key => key !== 'name') || !skill) {
                throw new ContextToolError('invalid_tool_arguments', 'Use an exact Host-granted skill name.', 'correct_arguments');
              }
              const result = {name: skill.name, content: skill.content};
              emitEvent('mote/agent/tool-result', {runId, tool: call.name, ok: true});
              traceTool({type: 'tool.completed', stage: 'tool', phase: 'completed', tool: call.name, status: 'succeeded', payload: {result}});
              const payload = {text: JSON.stringify(result)};
              const tokens = estimateSerializedTokens(payload).tokens;
              if (tokens > toolRemaining) return {payload: omitted(), confirm() {}, discard() {}};
              return {payload, confirm() { toolRemaining -= tokens; }, discard() {}};
            }
            const originalArgs = call.arguments as Record<string, unknown>;
            let args = originalArgs;
            let truncated = false;
            let staged = await bridge!.prepareDelivery(call.name, args, toolSignal);
            try {
              let payload = contextToolPayload(staged.value);
              for (let attempt = 0; attempt < 3 && paged.has(call.name) && estimateSerializedTokens(payload).tokens > toolRemaining; attempt++) {
                const prior = typeof args.length === 'number' ? args.length : (call.name === 'attribution_context' ? 8000 : call.name === 'evidence' ? 2000 : 4000);
                const measured = estimateSerializedTokens(payload).tokens;
                const length = Math.max(1, Math.min(prior - 1, Math.floor(prior * Math.max(0, toolRemaining - 256) / Math.max(1, measured) * 0.75)));
                if (prior <= 1) break;
                staged.discard();
                args = {...originalArgs, length};
                truncated = true;
                staged = await bridge!.prepareDelivery(call.name, args, toolSignal, {replay: true});
                payload = contextToolPayload(staged.value);
              }
              if (truncated) {
                const value = JSON.parse(payload.text) as Record<string, unknown>;
                payload = {
                  ...payload,
                  text: JSON.stringify({
                    ...value,
                    budgetCoverage: {
                      truncated: true,
                      requestedLength: originalArgs.length ?? null,
                      deliveredLength: args.length,
                      instruction: 'The host shortened this page for the model context budget. Follow the returned continuation to inspect more; the unread tail is not evidence.',
                    },
                  }),
                };
              }
              const payloadTokens = estimateToolPayloadTokens(payload);
              if (!controlled.has(call.name) && payloadTokens > toolRemaining) {
                staged.discard();
                return {payload: omitted(), confirm() {}, discard() {}};
              }
              const image = call.name === 'read_image' && (staged.value as ImagePayload | undefined)?.image;
              const result = image ? {...codexImageMetadata(staged.value as ImagePayload), image: {mimeType: image.mimeType, encodedCharacters: image.data.length}} : staged.value;
              emitEvent('mote/agent/tool-result', {runId, tool: call.name, ok: true});
              traceTool({type: 'tool.completed', stage: 'tool', phase: 'completed', tool: call.name, status: 'succeeded', payload: {result}});
              return {payload, confirm() { staged.confirm(); toolRemaining = Math.max(0, toolRemaining - payloadTokens); }, discard: staged.discard};
            } catch (error) {
              try { staged.discard(); }
              catch { trace({type: 'run.cleanup_failed', status: 'failed', payload: {count: 1, resource: 'tool_delivery'}}); }
              throw error;
            }
          } catch (error) {
            const errorName = error instanceof Error ? error.name : 'UnknownError';
            emitEvent('mote/agent/tool-result', {runId, tool: call.name, ok: false, errorName});
            traceTool({type: 'tool.completed', stage: 'tool', phase: 'completed', tool: call.name, status: 'failed', payload: {errorName}});
            throw error;
          }
        };

        const streamEnabled = input.streamMarkdown === true && !input.structuredAnswer && !input.externalCalendarCandidate && (input.responseMode ?? (input.skill ? 'other' : 'answer')) === 'answer';
        const META_FENCE_MARKER = '```mote-meta';
        let streamState: 'leading' | 'streaming' | 'suppressed' = 'leading';
        let streamLead = '';
        let streamTail = '';
        const emitStreamDelta = (delta: string) => {
          if (!delta) return;
          emitEvent('mote/agent/text-delta', {runId, delta});
          try { input.onTextDelta?.(delta); } catch { /* Observer failure never aborts a run. */ }
        };
        const emitStreamReset = () => {
          try { input.onTextReset?.(); } catch { /* Observer failure never aborts a run. */ }
        };
        const flushStreamTail = () => {
          if (!streamTail) return;
          const idx = streamTail.indexOf(META_FENCE_MARKER);
          if (idx >= 0) {
            const before = streamTail.slice(0, idx).replace(/\n+$/, '');
            if (before) emitStreamDelta(before);
            streamTail = '';
            streamState = 'suppressed';
            return;
          }
          let holdFrom = streamTail.length;
          const maxCheck = Math.min(streamTail.length, META_FENCE_MARKER.length + 2);
          for (let len = 1; len <= maxCheck; len++) {
            const suffix = streamTail.slice(streamTail.length - len);
            const stripped = suffix.replace(/^\n+/, '');
            if (!stripped || META_FENCE_MARKER.startsWith(stripped)) {
              holdFrom = streamTail.length - len;
            }
          }
          if (holdFrom > 0) {
            emitStreamDelta(streamTail.slice(0, holdFrom));
            streamTail = streamTail.slice(holdFrom);
          }
        };
        const pushStreamDelta = (chunk: string) => {
          if (!streamEnabled || !chunk || streamState === 'suppressed') return;
          if (streamState === 'leading') {
            streamLead += chunk;
            const trimmedStart = streamLead.trimStart();
            if (!trimmedStart) return;
            if ('```json'.startsWith(trimmedStart) && trimmedStart.length < 7) return;
            if (trimmedStart.startsWith('{') || trimmedStart.startsWith('```json')) {
              streamState = 'suppressed';
              streamLead = '';
              return;
            }
            streamState = 'streaming';
            streamTail = streamLead;
            streamLead = '';
            flushStreamTail();
            return;
          }
          streamTail += chunk;
          flushStreamTail();
        };
        const resetStream = () => {
          if (!streamEnabled) return;
          const hadOutput = streamState === 'streaming';
          streamState = 'leading';
          streamLead = '';
          streamTail = '';
          if (hadOutput) emitStreamReset();
        };

        const finishStream = () => {
          if (!streamEnabled || streamState !== 'streaming' || !streamTail) return;
          const idx = streamTail.indexOf(META_FENCE_MARKER);
          const remaining = idx >= 0 ? streamTail.slice(0, idx).replace(/\n+$/, '') : streamTail;
          streamTail = '';
          if (remaining && !META_FENCE_MARKER.startsWith(remaining.trimStart())) emitStreamDelta(remaining);
        };

        const observeHostRun = (envelope: HostRunEvent) => {
          try { input.onHostRunEvent?.(structuredClone(envelope)); } catch { /* ignore observer errors */ }
          const {event} = envelope;
          if (event.type === 'usage') input.onUsage?.(event.usage);
          else if (event.type === 'progress') reportProgress(input, event.progress);
          else if (event.type === 'text.delta') pushStreamDelta(event.delta);
          else if (event.type === 'text.reset') resetStream();
          else if (event.type === 'attempt.terminal' && event.terminal.kind === 'completed') finishStream();
          else if (event.type === 'tools.ready') trace({type: 'bridge.ready', stage: 'starting', status: 'succeeded', payload: {tools: event.tools.length}});
        };

        const modelValue = {...modelPort.value, contextWindow: window};
        const model = Object.freeze({
          binding: modelPort.binding,
          signal: modelPort.signal,
          assertCurrent: modelPort.assertCurrent,
          release: modelPort.release,
          selection: selection.modelSelection,
          get value() {
            modelPort.assertCurrent();
            return modelValue;
          },
        });
        const runAuthority = {definitions, bindings: [], assertCurrent: assertToolPins};
        const dependencies = {
          runId,
          scope,
          input: {...input, signal},
          runtime,
          model,
          output,
          tools: runAuthority,
          commitFence: runAuthority,
          budget: {activeTimeoutMs: options.agentTimeoutMs === undefined ? DEFAULT_AGENT_EXECUTION_TIMEOUT_MS : options.agentTimeoutMs},
          activeBudget: new ActiveExecutionBudget(options.agentTimeoutMs === undefined ? DEFAULT_AGENT_EXECUTION_TIMEOUT_MS : options.agentTimeoutMs),
        };
        const assembly = {
          systemPrompt: system,
          prompt,
          outputSchema,
          contextUsage: {...metrics, toolResults: 0},
          maxTokens: options.maxTokens,
          evidence: () => bridge!,
          readTool: readHostTool,
          reserveAssistantContext: (tokens: number) => {
            toolRemaining = Math.max(0, toolRemaining - tokens);
          },
          syncContextHeadroom: (remainingTokens: number) => {
            toolRemaining = remainingTokens;
          },
          admit: <T>(task: () => Promise<T>, admissionSignal: AbortSignal) => options.runModel ? options.runModel(task, admissionSignal) : task(),
          close: closeBridge,
          observe: observeHostRun,
          trace,
          cleanupFailed: (errors: readonly unknown[]) => trace({type: 'run.cleanup_failed', status: 'failed', payload: {count: errors.length}}),
        };
        session = await selectedRuntime.prepare(selection, dependencies, assembly);
        releaseControl = input.onRuntimeControl?.(session.control);
        const answer = await session.execute();
        assertCurrent();
        emitEvent('mote/agent/run-complete', {runId, runtimeId: selectedRuntime.id, citations: answer.citations.map(c => c.id), toolCalls: answer.trace.length});
        trace({type: 'run.completed', stage: 'validating', phase: 'completed', status: 'succeeded', payload: {citations: answer.citations.map(citation => citation.id), toolCalls: answer.trace}});
        return answer;
      } catch (error) {
        primary = true;
        if (!session) {
          if (input.signal?.aborted) error = input.signal.reason;
          else if (closed) error = new AgentClosedError();
        }
        const errorName = error instanceof Error ? error.name : 'UnknownError';
        if (error instanceof AgentYieldError) {
          emitEvent('mote/agent/run-error', {runId, runtimeId: selectedRuntime.id, errorName, yielded: true});
          trace({type: 'run.yielded', status: 'waiting'});
        } else {
          emitEvent('mote/agent/run-error', {runId, runtimeId: selectedRuntime.id, errorName});
          trace({type: 'run.failed', status: 'failed', payload: {errorName, reason: error instanceof AgentResponseError ? error.reason : undefined}});
        }
        throw error;
      } finally {
        try {
          await settleHostCleanup([() => releaseControl?.(), () => session?.close(), closeBridge, () => scope.close()], primary, errors => trace({type: 'run.cleanup_failed', status: 'failed', payload: {count: errors.length}}));
        } finally {
          scopes.delete(scope);
        }
      }
    };

    return {
      configured,
      query(input: QueryInput, lease?: QueryRunLease) {
        lease?.onFinalizer?.('host');
        const task = execute(input);
        pending.add(task);
        void task.then(() => pending.delete(task), () => pending.delete(task));
        return task;
      },
      close() {
        closed = true;
        runtimeProvider?.quiesce();
        for (const scope of scopes) scope.stop(new AgentClosedError());
        return closing ??= (async () => {
          await Promise.allSettled([...pending]);
          if (!agentAbort.signal.aborted) agentAbort.abort({kind: 'scope_stopped'});
          await runtimeProvider?.close();
          if (ownedContext) await ownedContext.fiber.dispose();
        })();
      },
    };
  }

  /** Create an import capability resolved through registered Cordis import runtimes. */
  createImportAgent(options: Omit<AgentOptions, 'reader'>, prepareLaunch?: ImportAgentLaunch): ImportCapability {
    validateModelOptions(options);
    if (options.protocol === 'cli-plugin') {
      const binding = options.cliRuntime ?? (options.pluginInstanceId ? this.cliBindings.get(options.pluginInstanceId) : undefined);
      if (!binding) throw new AgentNotConfiguredError();
      return createCliImportAgent(options, binding);
    }
    const registry = new ImportCapabilityRegistry();
    for (const descriptor of this.importCapabilities.values()) registry.register(descriptor);
    return registry.create(options, prepareLaunch);
  }
}

export const httpRuntimePlugin: Plugin = {
  name: 'mote.agent.runtime.http',
  inject: ['moteAgent'],
  apply(ctx) {
    ctx.moteAgent.registerRuntime(HTTP_RUNTIME_DESCRIPTOR);
    ctx.moteAgent.registerImportRuntime(httpImportCapabilityDescriptor);
  },
};

export const codexRuntimePlugin: Plugin = {
  name: 'mote.agent.runtime.codex',
  inject: ['moteAgent'],
  apply(ctx) {
    ctx.moteAgent.registerRuntime(CODEX_RUNTIME_DESCRIPTOR);
    ctx.moteAgent.registerImportRuntime(codexImportCapabilityDescriptor);
  },
};

export const bundledSkillsPlugin: Plugin = {
  name: 'mote.agent.skills.bundled',
  inject: ['moteAgent'],
  apply(ctx) {
    for (const skill of bundledSkills) ctx.moteAgent.registerSkill(skill);
  },
};

/** Installs MoteAgentService and the standard built-in HTTP/Codex runtimes and skills onto a Cordis Context. */
export const moteAgentPlugin: Plugin = {
  name: 'mote.agent',
  apply(ctx) {
    ctx.plugin(MoteAgentService);
    ctx.plugin(httpRuntimePlugin);
    ctx.plugin(codexRuntimePlugin);
    ctx.plugin(bundledSkillsPlugin);
  },
};

/** Synchronously create a self-contained Cordis Context with built-in Agent runtimes and skills. */
export function createDefaultAgentContext(): Context {
  const root = new Context();
  const service = new MoteAgentService(root);
  service.registerRuntime(HTTP_RUNTIME_DESCRIPTOR);
  service.registerRuntime(CODEX_RUNTIME_DESCRIPTOR);
  service.registerImportRuntime(httpImportCapabilityDescriptor);
  service.registerImportRuntime(codexImportCapabilityDescriptor);
  for (const skill of bundledSkills) service.registerSkill(skill);
  return root;
}

/** Public Agent facade. When `options.ctx` carries a live `moteAgent` service,
 * executes inside that shared Cordis plugin tree; otherwise initializes a
 * standalone Cordis Context disposed automatically on `agent.close()`. */
export function createAgent(options: AgentOptions): AgentHandle {
  const existing = options.ctx?.get('moteAgent');
  if (existing) return existing.createAgent(options);
  const owned = createDefaultAgentContext();
  return owned.moteAgent.createAgent(options, owned);
}

/** Public Import Agent facade resolved through Cordis-registered import runtimes. */
export function createImportAgent(options: Omit<AgentOptions, 'reader'>, prepareLaunch?: ImportAgentLaunch): ImportCapability {
  const existing = options.ctx?.get('moteAgent');
  if (existing) return existing.createImportAgent(options, prepareLaunch);
  const owned = createDefaultAgentContext();
  const capability = owned.moteAgent.createImportAgent(options, prepareLaunch);
  return {
    prepare: capability.prepare,
    async close() {
      try { await capability.close(); }
      finally { await owned.fiber.dispose(); }
    },
  };
}
