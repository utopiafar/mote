import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Context, type Plugin } from '@deepseek-ai/cordis';
import { defineToolDescriptor, validateCliRuntimeDriver, type CliRuntimeDriver, type SkillDescriptor, type ToolDescriptor } from '@mote/agent';
import type { ConnectorManifest } from '../connectors/registry.js';
import type { ConnectorActivation } from '../connectors/types.js';
import { PluginHostError } from '../runtime-scope.js';
import { StoreError } from '../evidence-store.js';
import type { BundledCordisConfig, PluginConnectorHost, PluginOutboundHost } from '../plugin-center.js';
import type { PluginManifest } from '../plugin-release.js';
import type { PluginCliRuntimeHost } from './cli-runtime-host.js';
import { validateConnectorManifest, validateOutboundExportDescriptor, type CordisPluginPageEntry, type PluginEndpointRegistration } from './cordis-services.js';
import { assertNoNativeAddons } from './plugin-guardrails.js';
import { ContextProcessorRegistry, type ProcessingRuntime } from '../processing-runtime.js';
import { ProcessorRegistry, type FileProcessorRuntime } from '../file-processors.js';
import { FileOutputRegistry, FileRecipeRegistry } from '../file-recipes.js';
import { MaterialConsumerRegistry } from '../material-consumers.js';
import { ImportIntakeRegistry } from '../import-intake.js';
import { ImageInputRegistry } from '../image-inputs.js';
import { ImageRecipeRegistry } from '../image-recipes.js';
import { HotwordRegistry } from '../hotwords.js';

/** Load an installed service package entry (pure JS/ESM; native `.node` addons are forbidden). */
export async function loadServicePackageModule(directory: string, manifest: PluginManifest) {
  assertNoNativeAddons([manifest.entry]);
  const entry = join(directory, manifest.entry);
  try {
    return await import(pathToFileURL(entry).href);
  } catch (error) {
    throw new StoreError(`Failed to load service package entry: ${error instanceof Error ? error.message : 'unknown'}`, 422);
  }
}

interface CordisPluginShape {
  readonly name?: string;
  readonly inject?: unknown;
  readonly apply: (ctx: unknown, config?: unknown) => unknown;
}

/** Supported B2 Cordis host services shared with full parity by bundled and external plugins.
 * Every service in this set is async and serializable; raw SQLite `db` handles are never exposed. */
export const B2_PLUGIN_HOST_SERVICES = Object.freeze(new Set<string>([
  'moteConnectors',
  'moteOutboundExport',
  'moteContext',
  'moteStorage',
  'moteIngest',
  'motePluginModel',
  'motePluginJobs',
  'motePluginPages',
  'motePluginRoutes',
  'moteAgent',
]));

/** Supported contribution surfaces for unified `runtime: 'service'` packages. */
export const SUPPORTED_SERVICE_SURFACES = Object.freeze(new Set<string>([
  'ingress',
  'processing',
  'agent',
  'page',
  'command',
  'action',
  'panel',
  'settings',
]));

function extractOptionalInjectSet(inject: unknown): ReadonlySet<string> {
  if (!inject || typeof inject !== 'object' || Array.isArray(inject)) return new Set();
  const record = inject as Record<string, unknown>;
  const optional = new Set<string>();
  if (Array.isArray(record.optional)) {
    for (const item of record.optional) {
      if (typeof item === 'string' && item.trim()) optional.add(item);
    }
    return optional;
  }
  for (const [key, value] of Object.entries(record)) {
    if (value === false || (value && typeof value === 'object' && (value as { required?: unknown }).required === false)) {
      optional.add(key);
    }
  }
  return optional;
}

/** Extract all declared Cordis `inject` dependency names regardless of array or object syntax. */
export function extractDeclaredInjectNames(inject: unknown): string[] {
  if (inject === undefined || inject === null) return [];
  if (Array.isArray(inject)) {
    const names: string[] = [];
    for (const item of inject) {
      if (typeof item !== 'string' || !item.trim()) {
        throw new StoreError('Service plugin declares an invalid inject dependency', 422);
      }
      names.push(item);
    }
    return names;
  }
  if (typeof inject === 'object') {
    const record = inject as Record<string, unknown>;
    const names: string[] = [];
    if (Array.isArray(record.required) || Array.isArray(record.optional)) {
      for (const list of [record.required, record.optional]) {
        if (!Array.isArray(list)) continue;
        for (const item of list) {
          if (typeof item !== 'string' || !item.trim()) {
            throw new StoreError('Service plugin declares an invalid inject dependency', 422);
          }
          names.push(item);
        }
      }
      return names;
    }
    for (const key of Object.keys(record)) {
      names.push(key);
    }
    return names;
  }
  throw new StoreError('Service plugin declares an invalid inject specification', 422);
}

/** Assert that declared Cordis `inject` dependencies target supported B2 host services
 * (rejects legacy raw-DB handles such as `moteFactStream` for external packages). */
export function assertAllowedInject(inject: unknown, allowedServices: ReadonlySet<string>): string[] {
  const declared = extractDeclaredInjectNames(inject);
  for (const dep of declared) {
    if (!allowedServices.has(dep)) {
      throw new StoreError(`Service plugin requests unsupported host service "${dep}"`, 422);
    }
  }
  return declared;
}

function extractCordisPlugin(module: Record<string, unknown>): CordisPluginShape | undefined {
  if (typeof module.apply === 'function') {
    return {
      name: typeof module.name === 'string' ? module.name : undefined,
      inject: module.inject,
      apply: module.apply as CordisPluginShape['apply'],
    };
  }
  const def = module.default;
  if (typeof def === 'function') {
    return { apply: def as CordisPluginShape['apply'] };
  }
  if (def && typeof def === 'object' && typeof (def as { apply?: unknown }).apply === 'function') {
    const obj = def as { name?: unknown; inject?: unknown; apply: CordisPluginShape['apply'] };
    return {
      name: typeof obj.name === 'string' ? obj.name : undefined,
      inject: obj.inject,
      apply: obj.apply,
    };
  }
  return undefined;
}

/** Attach instance-scoped port bindings directly onto a child Cordis `Context`
 * without wrapping it in a JS Proxy. */
function attachInstancePorts(ctx: Context, ports: Readonly<Record<string, unknown>>): Context {
  const instanceCtx = ctx.extend();
  for (const [key, value] of Object.entries(ports)) {
    Object.defineProperty(instanceCtx, key, {
      value,
      enumerable: true,
      configurable: true,
      writable: false,
    });
  }
  const baseGet = ctx.get.bind(ctx);
  Object.defineProperty(instanceCtx, 'get', {
    value: (name: string) => (Object.hasOwn(ports, name) ? ports[name] : baseGet(name)),
    enumerable: false,
    configurable: true,
    writable: false,
  });
  return instanceCtx;
}

/** An outbound package declares presentation choices only. The Central host
 * still owns the export cursor, target sandbox, sensitive filtering and all
 * conflict decisions; this descriptor never contains a path to write. */
export type OutboundExportDescriptor = {
  apiVersion: 1;
  id: string;
  format: { extension: 'md'; frontmatter: 'yaml' | 'none'; folder: string };
};

export const isProcessingCapability = (id: string) => id === 'processing.pack' || id.startsWith('processing.');
export const isOutboundExportCapability = (id: string) => id === 'outbound.export' || id.startsWith('outbound.');
export const isAgentRuntimeCapability = (id: string) => id === 'agent.runtime' || id.startsWith('agent.runtime.');
export const isAgentToolsCapability = (id: string) => id === 'agent.tools' || id === 'agent.plugin' || id.startsWith('agent.tools.');

/** Surfaces this Central host can activate for service-runtime packages. */
export function servicePackageSurfaces(manifest: PluginManifest) {
  const surfaces = new Set((manifest.contributions ?? []).map(contribution => contribution.surface));
  const ingress = surfaces.has('ingress');
  const processing = surfaces.has('processing');
  const agent = surfaces.has('agent');
  const page = surfaces.has('page') || surfaces.has('panel') || surfaces.has('settings');
  const command = surfaces.has('command') || surfaces.has('action');
  const hasAnySupported = [...surfaces].some(surface => SUPPORTED_SERVICE_SURFACES.has(surface));
  return { ingress, processing, agent, page, command, hasAnySupported };
}

export function unsupportedServiceContributions(manifest: PluginManifest) {
  return (manifest.contributions ?? []).filter(
    declaration => !SUPPORTED_SERVICE_SURFACES.has(declaration.surface) || declaration.runtime !== 'service',
  );
}

export function assertServicePackageSupported(manifest: PluginManifest) {
  if (manifest.runtime !== 'service') return;
  const surfaces = servicePackageSurfaces(manifest);
  if (!surfaces.hasAnySupported || unsupportedServiceContributions(manifest).length > 0) {
    throw new StoreError('This release requires a service runtime that this host does not provide', 422);
  }
}

/** Return the unified B2 Cordis service set available to a service package manifest.
 * External and bundled plugins share full service parity under the single-owner trust model. */
export function allowedCordisServicesForManifest(_manifest: PluginManifest): ReadonlySet<string> {
  return B2_PLUGIN_HOST_SERVICES;
}

export function processingPluginFromModule(module: Record<string, unknown>): Plugin {
  const cordis = extractCordisPlugin(module);
  const plugin = module.backendPlugin ?? (cordis ? { name: cordis.name, inject: cordis.inject, apply: cordis.apply } : module.default);
  if (typeof plugin !== 'function' && (!plugin || typeof plugin !== 'object' || typeof (plugin as { apply?: unknown }).apply !== 'function')) {
    throw new StoreError('Service package has no valid processing export', 422);
  }
  return plugin as Plugin;
}

export interface CordisServiceProbeResult {
  readonly isCordisPlugin: boolean;
  readonly connectors: readonly ConnectorManifest[];
  readonly outboundExports: readonly OutboundExportDescriptor[];
  readonly cliDrivers: readonly CliRuntimeDriver[];
  readonly agentToolsCount: number;
  readonly pagesCount: number;
  readonly endpointsCount: number;
}

function createNoopStorageScope() {
  return Object.freeze({
    get: async () => null,
    set: async () => {},
    delete: async () => false,
    list: async () => [],
    deleteRange: async () => 0,
    clear: async () => 0,
    batch: async () => {},
  });
}

function createNoopContextPort() {
  return Object.freeze({
    defaultTimeZone: async (explicit?: string) => explicit?.trim() || 'UTC',
    excludedSourceIds: async () => [],
    queryFacts: async () => [],
    queryDayFacts: async () => ({ dated: [], undated: [], totalMatched: 0 }),
    durationFacts: async () => [],
    durationFactsByDay: async () => [],
    factWindows: async () => [],
    summarizeFactRange: async (args: { after: string; before: string }) => ({
      after: args.after,
      before: args.before,
      totalFacts: 0,
      countsBySource: {},
      appDurations: [],
      totalActiveDurationMs: 0,
      totalMediaPlaybackMs: 0,
      windowCount: 0,
    }),
    queryDailyEvidence: async () => [],
    queryAssistantCards: async () => [],
    queryVisibleCaptures: async () => [],
    queryConversationTurns: async () => [],
    queryHistoricalMemories: async () => [],
  });
}

/** Probe a service package inside an ephemeral Cordis `Context` using the full B2
 * async service contract. Never mutates live host state; always disposes the probe fiber. */
export async function probeScopedCordisService(
  module: Record<string, unknown>,
  options: {
    readonly manifest: PluginManifest;
    readonly configuration?: Record<string, string | number | boolean>;
  },
): Promise<CordisServiceProbeResult> {
  const allowedServices = allowedCordisServicesForManifest(options.manifest);
  const surfaces = servicePackageSurfaces(options.manifest);
  const hasOutbound = surfaces.processing && options.manifest.capabilities.some(isOutboundExportCapability);
  const hasAgentRuntime = surfaces.agent && options.manifest.capabilities.some(isAgentRuntimeCapability);
  const hasAgentTools = surfaces.agent && options.manifest.capabilities.some(isAgentToolsCapability);

  const connectors: ConnectorManifest[] = [];
  const outboundExports: OutboundExportDescriptor[] = [];
  const cliDrivers: CliRuntimeDriver[] = [];
  let agentToolsCount = 0;
  let pagesCount = 0;
  let endpointsCount = 0;

  const cordis = extractCordisPlugin(module);
  if (cordis) {
    assertAllowedInject(cordis.inject, allowedServices);
    const probeRoot = new Context();
    try {
      const storageScope = createNoopStorageScope();
      const ports: Record<string, unknown> = {
        moteConnectors: Object.freeze({
          register(value: unknown) {
            connectors.push(validateConnectorManifest(value));
            return () => {};
          },
          list: () => Object.freeze([...connectors]),
        }),
        moteOutboundExport: Object.freeze({
          register(value: unknown) {
            outboundExports.push(validateOutboundExportDescriptor(value));
            return () => {};
          },
          list: () => Object.freeze([...outboundExports]),
        }),
        moteContext: createNoopContextPort(),
        moteStorage: Object.freeze({
          ...storageScope,
          scope: () => storageScope,
        }),
        moteIngest: Object.freeze({
          submitCapture: async () => {
            throw new StoreError('Plugin ingest is unavailable during capability probe', 503);
          },
        }),
        motePluginModel: Object.freeze({
          isConfigured: () => false,
          queryInteractive: async () => {
            throw new StoreError('Model execution is unavailable during capability probe', 503);
          },
          queryAutomatic: async () => {
            throw new StoreError('Model execution is unavailable during capability probe', 503);
          },
        }),
        motePluginJobs: Object.freeze({
          registerInsightAuto: () => ({
            notifyConfigured() {},
            notifyEnabled() {},
            notifyDisabled() {},
            markAnalyzed() {},
            dispose() {},
          }),
        }),
        motePluginPages: Object.freeze({
          registerPage: (_page: CordisPluginPageEntry) => {
            pagesCount++;
            return () => {};
          },
          listActive: () => Object.freeze([]),
          isPageActive: () => false,
        }),
        motePluginRoutes: Object.freeze({
          registerEndpoint: (_pluginId: string, _registration: PluginEndpointRegistration) => {
            endpointsCount++;
            return () => {};
          },
          listEndpoints: () => Object.freeze([]),
          activateFeature: () => () => {},
          isFeatureActive: () => false,
        }),
        moteAgent: Object.freeze({
          registerCliDriver: (value: unknown) => {
            try {
              cliDrivers.push(validateCliRuntimeDriver(value));
            } catch (error) {
              throw new StoreError(error instanceof Error ? error.message : 'Service package has no valid CLI runtime driver export', 422);
            }
            return () => {};
          },
          registerTool: (value: ToolDescriptor) => {
            defineToolDescriptor(value);
            agentToolsCount++;
            return () => {};
          },
          registerTools: (values: readonly ToolDescriptor[]) => {
            for (const tool of values) {
              defineToolDescriptor(tool);
              agentToolsCount++;
            }
            return () => {};
          },
          registerSkill: (_skill: SkillDescriptor) => () => {},
          listTools: () => Object.freeze([]),
          listSkills: () => Object.freeze([]),
        }),
      };

      const configArg: BundledCordisConfig = {
        configuration: Object.freeze({ ...(options.configuration ?? {}) }),
        onReconfigure: () => {},
      };
      const fiber = probeRoot.plugin(
        {
          name: cordis.name ?? `${options.manifest.id}:probe`,
          inject: [],
          apply: async (ctx: Context, cfg?: unknown) => {
            await cordis.apply(attachInstancePorts(ctx, ports), cfg);
          },
        } as Plugin,
        configArg,
      );
      await fiber;
    } finally {
      await probeRoot.fiber.dispose();
    }
    return { isCordisPlugin: true, connectors, outboundExports, cliDrivers, agentToolsCount, pagesCount, endpointsCount };
  }

  // Backward-compatible legacy named-export fallback for older packages without Cordis `apply`.
  if (surfaces.ingress) {
    connectors.push(validateConnectorManifest(module.connector ?? module.default));
  }
  if (hasOutbound) {
    outboundExports.push(validateOutboundExportDescriptor(module.outboundExport ?? module.default));
  }
  if (hasAgentRuntime) {
    try {
      cliDrivers.push(validateCliRuntimeDriver(module.cliRuntimeDriver ?? module.default));
    } catch (error) {
      throw new StoreError(error instanceof Error ? error.message : 'Service package has no valid CLI runtime driver export', 422);
    }
  }
  if (hasAgentTools) {
    throw new StoreError('Service package has no valid Cordis agent plugin export', 422);
  }
  return { isCordisPlugin: false, connectors, outboundExports, cliDrivers, agentToolsCount, pagesCount, endpointsCount };
}

export interface MountScopedCordisServiceOptions {
  readonly instanceId: string;
  readonly packageId: string;
  readonly instanceName: string;
  readonly manifest: PluginManifest;
  readonly configuration: Record<string, string | number | boolean>;
  readonly connectorActivation?: () => ConnectorActivation|Promise<ConnectorActivation>;
  readonly connectorHost?: PluginConnectorHost;
  readonly outboundHost?: PluginOutboundHost;
  readonly cliRuntimeHost?: PluginCliRuntimeHost;
  readonly onConnectorMounted?: (connectorId: string) => void;
  readonly onConnectorDisposed?: (connectorId: string) => void;
  readonly hasOtherConnectorOwner?: (connectorId: string) => boolean;
}

export interface MountedCordisService {
  readonly fiber: { dispose(): Promise<void> };
  readonly connectorIds: readonly string[];
  readonly outboundDescriptors: readonly OutboundExportDescriptor[];
  readonly cliDrivers: readonly CliRuntimeDriver[];
  readonly supportsReconfigure: boolean;
  reconfigure(next: Readonly<Record<string, string | number | boolean>>): Promise<boolean>;
  dispose(): Promise<void>;
}

/** Mount a service package onto a live Cordis `Context` using the exact same
 * `{ configuration, onReconfigure }` contract and B2 async services as bundled plugins.
 * Every registration binds to `ctx.effect(...)` so `dispose()` tears down cleanly. */
export async function mountScopedCordisService(
  parentContext: Context,
  module: Record<string, unknown>,
  options: MountScopedCordisServiceOptions,
): Promise<MountedCordisService> {
  const allowedServices = allowedCordisServicesForManifest(options.manifest);
  const surfaces = servicePackageSurfaces(options.manifest);
  const hasOutbound = surfaces.processing && options.manifest.capabilities.some(isOutboundExportCapability);
  const hasAgentRuntime = surfaces.agent && options.manifest.capabilities.some(isAgentRuntimeCapability);
  const hasAgentTools = surfaces.agent && options.manifest.capabilities.some(isAgentToolsCapability);

  const cordis = extractCordisPlugin(module);
  let declaredInject: string[] = [];
  let optionalInject: ReadonlySet<string> = new Set();
  if (cordis) {
    declaredInject = assertAllowedInject(cordis.inject, allowedServices);
    optionalInject = extractOptionalInjectSet(cordis.inject);
  } else if (hasAgentTools) {
    throw new StoreError('Service package has no valid Cordis agent plugin export', 422);
  }

  // Forward non-port-overridden declared services to Cordis `inject` so direct property
  // access (`ctx.moteContext`, `ctx.motePluginPages`, etc.) works and binds `this.ctx.effect`
  // onto this plugin's fiber. Fail fast (503) instead of hanging when a required service is absent.
  const portOverridden = new Set(['moteConnectors', 'moteOutboundExport', 'moteAgent']);
  const wrapperInject: string[] = [];
  for (const dep of declaredInject) {
    if (portOverridden.has(dep)) continue;
    if (dep === 'moteStorage') {
      if (parentContext.get('moteStorage') === undefined && !optionalInject.has(dep)) {
        throw new StoreError('Host service "moteStorage" is unavailable', 503);
      }
      continue;
    }
    if (parentContext.get(dep) !== undefined) {
      wrapperInject.push(dep);
    } else if (!optionalInject.has(dep)) {
      throw new StoreError(`Host service "${dep}" is unavailable`, 503);
    }
  }

  const connectorIds: string[] = [];
  const outboundDescriptors: OutboundExportDescriptor[] = [];
  const cliDrivers: CliRuntimeDriver[] = [];
  const disposalErrors: unknown[] = [];
  let reconfigureHandler: ((next: Readonly<Record<string, string | number | boolean>>) => Promise<void> | void) | undefined;

  const buildInstancePorts = (ctx: Context, pendingActivations: Promise<void>[]): Record<string, unknown> => {
    const ports: Record<string, unknown> = {};

    ports.moteConnectors = Object.freeze({
      register(value: unknown) {
        const valid = validateConnectorManifest(value);
        const host = options.connectorHost ?? ctx.get('moteConnectors')?.host();
        if (!host) throw new StoreError('Connector host is unavailable', 503);
        const svcReg = ctx.get('moteConnectors')?.register(valid);
        const effectHandle = ctx.effect(async () => {
          const resolved = await options.connectorActivation?.() ?? {configuration:{},secrets:{}};
          const activation = {...resolved,catalog:options.manifest.sourceCatalog};
          const known = host.known?.(valid.id) ?? host.inventory().some(entry => entry.id === valid.id);
          if (known) await host.restart(valid.id, activation);
          else await host.install(valid, activation);
          connectorIds.push(valid.id);
          options.onConnectorMounted?.(valid.id);
          return async () => {
            options.onConnectorDisposed?.(valid.id);
            if (!options.hasOtherConnectorOwner?.(valid.id) && typeof host.stop === 'function') {
              try {
                await host.stop(valid.id);
              } catch (error) {
                disposalErrors.push(error);
              }
            }
          };
        }, `service-connector:${valid.id}`);
        pendingActivations.push(Promise.resolve(effectHandle).then(() => {}));
        return () => {
          svcReg?.();
          return effectHandle();
        };
      },
      list: () => ctx.get('moteConnectors')?.list() ?? Object.freeze([]),
    });

    ports.moteOutboundExport = Object.freeze({
      register(value: unknown) {
        const descriptor = validateOutboundExportDescriptor(value);
        const host = options.outboundHost ?? ctx.get('moteOutboundExport')?.host();
        if (!host) throw new StoreError('Outbound export host is unavailable', 503);
        outboundDescriptors.push(descriptor);
        const svcReg = ctx.get('moteOutboundExport')?.register(descriptor);
        const effectHandle = ctx.effect(async () => {
          await host.activate(options.instanceId, { descriptor, configuration: { ...options.configuration } });
          return async () => {
            try {
              await host.deactivate(options.instanceId);
            } catch (error) {
              disposalErrors.push(error);
            }
          };
        }, `service-outbound:${descriptor.id}`);
        pendingActivations.push(Promise.resolve(effectHandle).then(() => {}));
        return () => {
          svcReg?.();
          return effectHandle();
        };
      },
      list: () => ctx.get('moteOutboundExport')?.list() ?? Object.freeze([]),
    });

    const liveStorage = ctx.get('moteStorage');
    if (liveStorage) {
      const scoped = liveStorage.scope(options.manifest.id);
      ports.moteStorage = Object.freeze({
        ...scoped,
        scope: (id?: string) => liveStorage.scope(id?.trim() || options.manifest.id),
      });
    }

    const liveAgent = ctx.get('moteAgent');
    const agentPort: Record<string, unknown> = {
      registerCliDriver: (value: unknown) => {
        let driver: CliRuntimeDriver;
        try {
          driver = validateCliRuntimeDriver(value);
        } catch (error) {
          throw new StoreError(error instanceof Error ? error.message : 'Service package has no valid CLI runtime driver export', 422);
        }
        const host = options.cliRuntimeHost;
        if (!host) throw new StoreError('CLI runtime host is unavailable', 503);
        cliDrivers.push(driver);
        const effectHandle = ctx.effect(async () => {
          await host.activate(options.instanceId, {
            packageId: options.packageId,
            name: options.instanceName,
            driver,
            configuration: { ...options.configuration },
          });
          return async () => {
            try {
              await host.deactivate(options.instanceId);
            } catch (error) {
              disposalErrors.push(error);
            }
          };
        }, `service-cli-driver:${driver.id}`);
        pendingActivations.push(Promise.resolve(effectHandle).then(() => {}));
        return () => effectHandle();
      },
    };
    if (liveAgent) {
      agentPort.registerTool = (descriptor: ToolDescriptor) => {
        const dispose = liveAgent.registerTool(descriptor);
        return ctx.effect(() => () => { void dispose(); }, `service-tool:${descriptor.name}`);
      };
      agentPort.registerTools = (descriptors: readonly ToolDescriptor[]) => {
        const dispose = liveAgent.registerTools(descriptors);
        return ctx.effect(() => () => { void dispose(); }, `service-tools:${options.instanceId}`);
      };
      agentPort.registerSkill = (skill: SkillDescriptor) => {
        const dispose = liveAgent.registerSkill(skill);
        return ctx.effect(() => () => { void dispose(); }, `service-skill:${skill.id}`);
      };
      agentPort.listTools = () => liveAgent.listTools();
      agentPort.listSkills = () => liveAgent.listSkills();
    } else if (hasAgentTools) {
      throw new StoreError('Agent Cordis context is unavailable', 503);
    }
    ports.moteAgent = Object.freeze(agentPort);

    return ports;
  };

  const configArg: BundledCordisConfig = {
    configuration: Object.freeze({ ...options.configuration }),
    onReconfigure: handler => {
      reconfigureHandler = handler;
    },
  };

  // Unique `apply` closure prevents Cordis registry deduplication across concurrent instances.
  const fiber = parentContext.plugin(
    {
      name: cordis?.name ?? `${options.manifest.id}:${options.instanceId}`,
      inject: wrapperInject,
      apply: async (ctx: Context, cfg?: unknown) => {
        const pendingActivations: Promise<void>[] = [];
        const ports = buildInstancePorts(ctx, pendingActivations);
        const instanceCtx = attachInstancePorts(ctx, ports);
        if (cordis) {
          await cordis.apply(instanceCtx, cfg);
        } else {
          if (surfaces.ingress) {
            (ports.moteConnectors as { register(v: unknown): void }).register(module.connector ?? module.default);
          }
          if (hasOutbound) {
            (ports.moteOutboundExport as { register(v: unknown): void }).register(module.outboundExport ?? module.default);
          }
          if (hasAgentRuntime) {
            (ports.moteAgent as { registerCliDriver(v: unknown): void }).registerCliDriver(module.cliRuntimeDriver ?? module.default);
          }
        }
        if (pendingActivations.length) {
          await Promise.all(pendingActivations);
        }
        if (surfaces.ingress && connectorIds.length === 0) {
          throw new StoreError('Service package has no connector export', 422);
        }
        if (hasOutbound && outboundDescriptors.length === 0) {
          throw new StoreError('Outbound export contribution has no valid host contract', 422);
        }
        if (hasAgentRuntime && cliDrivers.length === 0) {
          throw new StoreError('Service package has no valid CLI runtime driver export', 422);
        }
      },
    } as Plugin,
    configArg,
  );

  try {
    await fiber;
  } catch (error) {
    try {
      await fiber.dispose();
    } catch {
      /* Preserve the primary activation error. */
    }
    throw error;
  }

  let disposed = false;
  return {
    fiber,
    connectorIds,
    outboundDescriptors,
    cliDrivers,
    get supportsReconfigure() {
      return typeof reconfigureHandler === 'function';
    },
    async reconfigure(next) {
      if (disposed || !reconfigureHandler) return false;
      await reconfigureHandler(Object.freeze({ ...next }));
      return true;
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      reconfigureHandler = undefined;
      await fiber.dispose();
      if (disposalErrors.length) {
        const errors = disposalErrors.splice(0);
        throw new AggregateError(errors, 'Service instance disposal failed');
      }
    },
  };
}

/** Synchronous contract-inspection helper for standalone unit tests & validators. */
function inspectDeclarativeCordisExport<T>(
  module: Record<string, unknown>,
  serviceName: 'moteConnectors' | 'moteOutboundExport' | 'moteAgent',
  methodName: string,
): T | undefined {
  const plugin = extractCordisPlugin(module);
  if (!plugin) return undefined;
  assertAllowedInject(plugin.inject, B2_PLUGIN_HOST_SERVICES);
  let captured: T | undefined;
  const service: Record<string, unknown> = {
    [methodName]: (value: T) => {
      captured = value;
      return () => {};
    },
  };
  const probeCtx: Record<string, unknown> = {
    [serviceName]: service,
    get(key: string) {
      return key === serviceName ? service : undefined;
    },
    effect(fn: () => unknown) {
      fn();
      return () => {};
    },
    on() {
      return () => {};
    },
  };
  plugin.apply(probeCtx, { configuration: {}, onReconfigure: () => {} });
  return captured;
}

export function connectorFromModule(module: Record<string, unknown>, contributionId?: string): ConnectorManifest {
  const fromCordis = inspectDeclarativeCordisExport<ConnectorManifest>(module, 'moteConnectors', 'register');
  return validateConnectorManifest(fromCordis ?? module.connector ?? module.default, contributionId);
}

export function outboundExportFromModule(module: Record<string, unknown>): OutboundExportDescriptor {
  const fromCordis = inspectDeclarativeCordisExport<Partial<OutboundExportDescriptor>>(module, 'moteOutboundExport', 'register');
  return validateOutboundExportDescriptor(fromCordis ?? module.outboundExport ?? module.default);
}

export function cliDriverFromModule(module: Record<string, unknown>): CliRuntimeDriver {
  const fromCordis = inspectDeclarativeCordisExport<unknown>(module, 'moteAgent', 'registerCliDriver');
  const candidate = fromCordis ?? module.cliRuntimeDriver ?? module.default;
  try {
    return validateCliRuntimeDriver(candidate);
  } catch (error) {
    throw new StoreError(error instanceof Error ? error.message : 'Service package has no valid CLI runtime driver export', 422);
  }
}

/** Extract a standard Cordis Agent plugin (`apply(ctx, config)`) directly on the
 * live Cordis `Context` (no JS Proxy wrapper). */
export function agentCordisPluginFromModule(module: Record<string, unknown>): Plugin {
  const plugin = extractCordisPlugin(module);
  if (!plugin) throw new StoreError('Service package has no valid Cordis agent plugin export', 422);
  assertAllowedInject(plugin.inject ?? ['moteAgent'], B2_PLUGIN_HOST_SERVICES);
  return {
    name: plugin.name ?? 'installed-agent-plugin',
    inject: ['moteAgent'],
    apply: (ctx: Context, config?: unknown) => plugin.apply(ctx, config),
  } as Plugin;
}

export interface MountedProcessingPackage {
  close(): Promise<void>;
}

export type ProcessingPackageHost = ReturnType<typeof createProcessingPackageHost>;

/** Direct Cordis-fiber registration host for `surface: 'processing'` service packages
 * (replaces the retired legacy 5-phase processing host wrapper). */
export function createProcessingPackageHost(
  workflows: Pick<ProcessingRuntime, 'registry' | 'consumers'>,
  files: FileProcessorRuntime,
  available: () => boolean,
) {
  type RegistryLike = Record<string, (value: any) => () => void>;
  type Declaration = { live?: () => void; remove: () => void; publish: () => () => void; active: boolean };
  return Object.freeze({
    async mount(
      rootContext: Context,
      plugin: Plugin,
      configuration: Record<string, unknown>,
      options: { publish: boolean; signal: AbortSignal; assertCurrent: () => void },
    ): Promise<MountedProcessingPackage> {
      const declarations: Declaration[] = [];
      let sealed = false;
      let closed = false;
      let closing: Promise<void> | undefined;
      const current = () => {
        if (closed) throw new PluginHostError('stale_scope');
        options.signal.throwIfAborted();
        options.assertCurrent();
        if (!available()) throw new StoreError('Processing host is unavailable', 503);
      };
      const revoke = () => {
        for (const declaration of [...declarations].reverse()) {
          declaration.live?.();
          declaration.live = undefined;
        }
      };
      const wrapCallbacks = (value: Record<string, unknown>, functions: readonly string[]) => {
        if (!functions.length) return value;
        const callbacks = new Map<PropertyKey, { entry: Function; callback: Function }>();
        const read = (key: PropertyKey) => {
          if (typeof key === 'string' && functions.includes(key)) current();
          const entry = Reflect.get(value, key, value);
          if (typeof entry !== 'function') return entry;
          const prev = callbacks.get(key);
          if (prev && prev.entry === entry) return prev.callback;
          const callback = function (this: unknown, ...args: unknown[]) {
            current();
            const first = args[0];
            if (first && typeof first === 'object' && (first as { signal?: unknown }).signal instanceof AbortSignal) {
              args[0] = { ...first, signal: AbortSignal.any([(first as { signal: AbortSignal }).signal, options.signal]) };
            }
            const out = Reflect.apply(entry, value, args);
            if (out && typeof (out as { then?: unknown }).then === 'function') {
              return Promise.resolve(out).then(res => { current(); return res; });
            }
            current();
            return out;
          };
          callbacks.set(key, { entry, callback });
          return callback;
        };
        return new Proxy({}, {
          get: (_t, key) => read(key),
          set: (_t, key, next) => { current(); return Reflect.set(value, key, next, value); },
          has: (_t, key) => Reflect.has(value, key),
          ownKeys: () => Reflect.ownKeys(value),
          getOwnPropertyDescriptor: (_t, key) => {
            const d = Reflect.getOwnPropertyDescriptor(value, key);
            return d ? { configurable: true, enumerable: d.enumerable, get: () => { current(); return read(key); } } : undefined;
          },
        });
      };
      const ports: Record<string, unknown> = {};
      const bind = (name: string, validation: object, live: object, methods: Record<string, readonly string[]>) => {
        ports[name] = Object.freeze(Object.fromEntries(Object.entries(methods).map(([method, functions]) => [method, (value: Record<string, unknown>) => {
          current();
          if (sealed) throw new StoreError('Processing declarations are sealed', 409);
          if (!value || (typeof value !== 'object' && typeof value !== 'function') || functions.some(k => typeof value[k] !== 'function')) {
            throw new StoreError('Invalid processing declaration', 422);
          }
          const definition = wrapCallbacks(value, functions);
          const remove = (validation as RegistryLike)[method]!(definition);
          const declaration: Declaration = {
            active: true,
            remove,
            publish: () => { current(); return (live as RegistryLike)[method]!(definition); },
          };
          declarations.push(declaration);
          return () => { declaration.active = false; declaration.live?.(); declaration.live = undefined; remove(); };
        }])));
      };
      bind('moteContextProcessors', new ContextProcessorRegistry(), workflows.registry, { register: ['process'] });
      bind('moteMaterialConsumers', new MaterialConsumerRegistry(), workflows.consumers, { register: [] });
      bind('moteFileProcessors', new ProcessorRegistry(), files.registry, { register: ['process'] });
      bind('moteFileOutputs', new FileOutputRegistry(), files.outputs, { register: ['parse', 'project'] });
      bind('moteFileRecipes', new FileRecipeRegistry(), files.recipes, { registerStage: ['run'], registerRecipe: [] });
      bind('moteImportIntake', new ImportIntakeRegistry(), files.intake, { registerFormat: ['probe'], registerContainer: ['probe', 'expand'] });
      bind('moteImageInputs', new ImageInputRegistry(), files.imageInputs, { register: ['resolve'] });
      bind('moteImageRecipes', new ImageRecipeRegistry(), files.imageRecipes, { registerStage: ['run'], registerRecipe: [] });
      bind('moteHotwordProviders', new HotwordRegistry(), files.hotwords, { register: ['collect'] });

      const exported = plugin as unknown as { name?: string; inject?: unknown; apply?: Function };
      const inject = exported.inject ?? [];
      if (!Array.isArray(inject) || inject.some(name => typeof name !== 'string' || !Object.hasOwn(ports, name))) {
        throw new StoreError('Processing package requires an unsupported registration port', 422);
      }
      const apply = typeof plugin === 'function' ? plugin : exported.apply!;
      const localCtx = (ctx: Context) => Object.create(ctx, {
        ...Object.fromEntries(Object.entries(ports).map(([name, value]) => [name, { value, enumerable: true }])),
        get: {
          value: (name: string) => {
            current();
            if (!Object.hasOwn(ports, name)) throw new StoreError('Processing package requires an unsupported registration port', 422);
            return ports[name];
          },
        },
      });
      const isolated = {
        ...exported,
        name: exported.name ?? 'installed-processing',
        inject: [],
        apply: (ctx: Context, cfg: unknown) => Reflect.apply(apply, plugin, [localCtx(ctx), cfg]),
      } as Plugin;

      let fiber: ReturnType<Context['plugin']> | undefined;
      const close = () => closing ??= (async () => {
        closed = true;
        revoke();
        await fiber?.dispose();
        for (const declaration of [...declarations].reverse()) declaration.remove();
        declarations.length = 0;
      })();
      options.signal.addEventListener('abort', revoke, { once: true });
      try {
        current();
        fiber = rootContext.plugin(isolated, configuration);
        await fiber;
        current();
        sealed = true;
        if (!declarations.some(d => d.active)) throw new StoreError('Processing package registered no capabilities', 422);
        if (options.publish) {
          for (const declaration of declarations) {
            if (declaration.active) declaration.live = declaration.publish();
          }
        }
        return { close };
      } catch (error) {
        await close();
        throw error;
      }
    },
  });
}
