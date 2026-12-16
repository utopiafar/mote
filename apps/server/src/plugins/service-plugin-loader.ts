import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { Context, type Plugin } from '@deepseek-ai/cordis';
import { defineToolDescriptor, validateCliRuntimeDriver, type CliRuntimeDriver, type SkillDescriptor, type ToolDescriptor } from '@mote/agent';
import type { ConnectorManifest } from '../connectors/registry.js';
import type { ConnectorActivation } from '../connectors/types.js';
import { StoreError } from '../evidence-store.js';
import type { PluginConnectorHost, PluginOutboundHost } from '../plugin-center.js';
import type { PluginManifest } from '../plugin-release.js';
import type { PluginCliRuntimeHost } from './cli-runtime-host.js';
import { validateConnectorManifest, validateOutboundExportDescriptor } from './cordis-services.js';

/** Load a trusted installed service package entry. Official packages have host
 * privileges; the installer never runs npm/shell lifecycle scripts. */
export async function loadServicePackageModule(directory: string, manifest: PluginManifest) {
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

const KNOWN_HOST_SERVICES = new Set([
  'moteConnectors',
  'moteOutboundExport',
  'moteAgent',
  'moteFactStream',
  'motePluginModel',
  'motePluginJobs',
  'motePluginPages',
  'motePluginRoutes',
  'moteContextProcessors',
  'moteMaterialConsumers',
  'moteFileProcessors',
  'moteFileOutputs',
  'moteFileRecipes',
  'moteImportIntake',
  'moteImageInputs',
  'moteImageRecipes',
  'moteHotwordProviders',
]);

const ALLOWED_CORDIS_CONTEXT_KEYS = new Set([
  'effect',
  'on',
  'once',
  'off',
  'emit',
  'parallel',
  'serial',
  'waterfall',
  'bail',
  'logger',
  'config',
  'fiber',
  'scope',
  'setTimeout',
  'setInterval',
  'dispose',
  'isActive',
  'decline',
  'plugin',
  'extend',
  'get',
]);

const BLOCKED_CORDIS_INTERNALS = new Set([
  'root',
  'reflect',
  'registry',
  'provide',
  'inject',
  'mixin',
  'alias',
  'lifecycle',
]);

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

/** Assert that every Cordis `inject` service requested by a plugin is explicitly allowed by its manifest. */
export function assertAllowedInject(inject: unknown, allowedServices: ReadonlySet<string>): string[] {
  const declared = extractDeclaredInjectNames(inject);
  for (const dep of declared) {
    if (!allowedServices.has(dep)) {
      throw new StoreError(`Service plugin requests unauthorized host service "${dep}"`, 422);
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

/** Build a strict capability-gated proxy over a real Cordis `Context`.
 * Any `ctx.get(name)` or direct property access to an unauthorized host service or
 * internal Cordis registry/root property throws `StoreError(..., 422)`. */
export function createScopedCordisContext(
  ctx: Context,
  ports: Readonly<Record<string, unknown>>,
  allowedServices: ReadonlySet<string>,
): Context {
  const scopedPlugin = (childPlugin: unknown, childConfig?: unknown) => {
    const shape = extractCordisPlugin(
      typeof childPlugin === 'function'
        ? { apply: childPlugin }
        : (childPlugin && typeof childPlugin === 'object' ? (childPlugin as Record<string, unknown>) : {}),
    );
    if (!shape) {
      throw new StoreError('Nested plugin export is invalid', 422);
    }
    assertAllowedInject(shape.inject, allowedServices);
    return ctx.plugin(
      {
        name: shape.name ?? 'scoped-child-plugin',
        inject: [],
        apply: (nestedCtx: Context, cfg?: unknown) =>
          shape.apply(createScopedCordisContext(nestedCtx, ports, allowedServices), cfg),
      } as Plugin,
      childConfig,
    );
  };

  return new Proxy(ctx, {
    get(target, prop) {
      if (prop === 'then') return undefined;
      if (typeof prop === 'string') {
        if (Object.hasOwn(ports, prop)) {
          return ports[prop];
        }
        if (prop === 'get') {
          return (name: string) => {
            if (typeof name !== 'string' || !allowedServices.has(name) || !Object.hasOwn(ports, name)) {
              throw new StoreError(`Service plugin is not authorized to access host service "${String(name)}"`, 422);
            }
            return ports[name];
          };
        }
        if (prop === 'plugin') {
          return scopedPlugin;
        }
        if (prop === 'extend') {
          return (meta?: Record<string, unknown>) =>
            createScopedCordisContext(target.extend(meta), ports, allowedServices);
        }
        if (BLOCKED_CORDIS_INTERNALS.has(prop)) {
          throw new StoreError(`Service plugin may not access restricted Cordis property "${prop}"`, 422);
        }
        if (KNOWN_HOST_SERVICES.has(prop)) {
          throw new StoreError(`Service plugin is not authorized to access host service "${prop}"`, 422);
        }
        if (!ALLOWED_CORDIS_CONTEXT_KEYS.has(prop)) {
          let serviceExists = false;
          try {
            serviceExists = target.get(prop) !== undefined;
          } catch {
            serviceExists = false;
          }
          if (serviceExists) {
            throw new StoreError(`Service plugin is not authorized to access host service "${prop}"`, 422);
          }
        }
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
    has(target, prop) {
      if (typeof prop === 'string') {
        if (Object.hasOwn(ports, prop)) return true;
        if (BLOCKED_CORDIS_INTERNALS.has(prop) || KNOWN_HOST_SERVICES.has(prop)) return false;
      }
      return Reflect.has(target, prop);
    },
  });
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
  return {
    ingress: surfaces.has('ingress'),
    processing: surfaces.has('processing'),
    agent: surfaces.has('agent'),
  };
}

export function unsupportedServiceContributions(manifest: PluginManifest) {
  return (manifest.contributions ?? []).filter(
    declaration => !['ingress', 'processing', 'agent'].includes(declaration.surface) || declaration.runtime !== 'service',
  );
}

export function assertServicePackageSupported(manifest: PluginManifest) {
  if (manifest.runtime !== 'service') return;
  const surfaces = servicePackageSurfaces(manifest);
  if ((!surfaces.ingress && !surfaces.processing && !surfaces.agent) || unsupportedServiceContributions(manifest).length > 0) {
    throw new StoreError('This release requires a service runtime that this host does not provide', 422);
  }
}

/** Derive the strict Cordis service allowlist permitted for a given service package manifest. */
export function allowedCordisServicesForManifest(manifest: PluginManifest): ReadonlySet<string> {
  const allowed = new Set<string>();
  const surfaces = servicePackageSurfaces(manifest);
  if (surfaces.ingress) allowed.add('moteConnectors');
  if (surfaces.processing && manifest.capabilities.some(isOutboundExportCapability)) {
    allowed.add('moteOutboundExport');
  }
  if (
    surfaces.agent &&
    (manifest.capabilities.some(isAgentRuntimeCapability) || manifest.capabilities.some(isAgentToolsCapability))
  ) {
    allowed.add('moteAgent');
  }
  return allowed;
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
}

/** Probe a service package inside a real ephemeral Cordis `Context` with strict
 * manifest-capability-gated ports. Never mutates live host state; always disposes the probe fiber. */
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

  const cordis = extractCordisPlugin(module);
  if (cordis) {
    assertAllowedInject(cordis.inject, allowedServices);
    const probeRoot = new Context();
    try {
      const ports: Record<string, unknown> = {};
      if (allowedServices.has('moteConnectors')) {
        ports.moteConnectors = Object.freeze({
          register(value: unknown) {
            connectors.push(validateConnectorManifest(value));
            return () => {};
          },
        });
      }
      if (allowedServices.has('moteOutboundExport')) {
        ports.moteOutboundExport = Object.freeze({
          register(value: unknown) {
            outboundExports.push(validateOutboundExportDescriptor(value));
            return () => {};
          },
        });
      }
      if (allowedServices.has('moteAgent')) {
        const agentPort: Record<string, unknown> = {};
        if (hasAgentRuntime) {
          agentPort.registerCliDriver = (value: unknown) => {
            try {
              cliDrivers.push(validateCliRuntimeDriver(value));
            } catch (error) {
              throw new StoreError(error instanceof Error ? error.message : 'Service package has no valid CLI runtime driver export', 422);
            }
            return () => {};
          };
        }
        if (hasAgentTools) {
          agentPort.registerTool = (value: ToolDescriptor) => {
            defineToolDescriptor(value);
            agentToolsCount++;
            return () => {};
          };
          agentPort.registerTools = (values: readonly ToolDescriptor[]) => {
            for (const tool of values) {
              defineToolDescriptor(tool);
              agentToolsCount++;
            }
            return () => {};
          };
          agentPort.registerSkill = (_skill: SkillDescriptor) => () => {};
          agentPort.listTools = () => Object.freeze([]);
          agentPort.listSkills = () => Object.freeze([]);
        }
        ports.moteAgent = Object.freeze(agentPort);
      }

      const fiber = probeRoot.plugin(
        {
          name: cordis.name ?? `${options.manifest.id}:probe`,
          inject: [],
          apply: async (ctx: Context, cfg?: unknown) => {
            const scoped = createScopedCordisContext(ctx, ports, allowedServices);
            await cordis.apply(scoped, cfg);
          },
        } as Plugin,
        { ...(options.configuration ?? {}) },
      );
      await fiber;
    } finally {
      await probeRoot.fiber.dispose();
    }
    return { isCordisPlugin: true, connectors, outboundExports, cliDrivers, agentToolsCount };
  }

  // Backward-compatible legacy named-export fallback for older fixtures/packages without Cordis `apply`.
  if (surfaces.ingress) {
    const candidate = module.connector ?? module.default;
    connectors.push(validateConnectorManifest(candidate));
  }
  if (hasOutbound) {
    const candidate = module.outboundExport ?? module.default;
    outboundExports.push(validateOutboundExportDescriptor(candidate));
  }
  if (hasAgentRuntime) {
    const candidate = module.cliRuntimeDriver ?? module.default;
    try {
      cliDrivers.push(validateCliRuntimeDriver(candidate));
    } catch (error) {
      throw new StoreError(error instanceof Error ? error.message : 'Service package has no valid CLI runtime driver export', 422);
    }
  }
  if (hasAgentTools) {
    throw new StoreError('Service package has no valid Cordis agent plugin export', 422);
  }
  return { isCordisPlugin: false, connectors, outboundExports, cliDrivers, agentToolsCount };
}

export interface MountScopedCordisServiceOptions {
  readonly instanceId: string;
  readonly packageId: string;
  readonly instanceName: string;
  readonly manifest: PluginManifest;
  readonly configuration: Record<string, string | number | boolean>;
  readonly connectorActivation?: () => ConnectorActivation;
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
  dispose(): Promise<void>;
}

/** Mount a service package onto a live Cordis `Context` inside a strict capability-gated
 * child fiber. Every registered connector, outbound export, CLI driver, or Agent tool is
 * bound to `ctx.effect(...)` so calling `dispose()` tears down the entire instance cleanly. */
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
  if (cordis) {
    assertAllowedInject(cordis.inject, allowedServices);
  } else if (hasAgentTools) {
    throw new StoreError('Service package has no valid Cordis agent plugin export', 422);
  }

  const connectorIds: string[] = [];
  const outboundDescriptors: OutboundExportDescriptor[] = [];
  const cliDrivers: CliRuntimeDriver[] = [];
  const disposalErrors: unknown[] = [];

  const buildLivePorts = (ctx: Context, pendingActivations: Promise<void>[]): Record<string, unknown> => {
    const ports: Record<string, unknown> = {};

    if (allowedServices.has('moteConnectors')) {
      ports.moteConnectors = Object.freeze({
        register(value: unknown) {
          const valid = validateConnectorManifest(value);
          const host = options.connectorHost ?? ctx.get('moteConnectors')?.host();
          if (!host) throw new StoreError('Connector host is unavailable', 503);
          const activation = options.connectorActivation?.();
          const svcReg = ctx.get('moteConnectors')?.register(valid);
          const effectHandle = ctx.effect(async () => {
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
      });
    }

    if (allowedServices.has('moteOutboundExport')) {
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
      });
    }

    if (allowedServices.has('moteAgent')) {
      const agentPort: Record<string, unknown> = {};
      if (hasAgentRuntime) {
        agentPort.registerCliDriver = (value: unknown) => {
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
        };
      }
      if (hasAgentTools) {
        const liveAgent = ctx.get('moteAgent');
        if (!liveAgent) throw new StoreError('Agent Cordis context is unavailable', 503);
        agentPort.registerTool = (descriptor: ToolDescriptor) => liveAgent.registerTool(descriptor);
        agentPort.registerTools = (descriptors: readonly ToolDescriptor[]) => liveAgent.registerTools(descriptors);
        agentPort.registerSkill = (skill: SkillDescriptor) => liveAgent.registerSkill(skill);
        agentPort.listTools = () => liveAgent.listTools();
        agentPort.listSkills = () => liveAgent.listSkills();
      }
      ports.moteAgent = Object.freeze(agentPort);
    }

    return ports;
  };

  // Unique `apply` closure prevents Cordis registry deduplication across concurrent instances.
  const fiber = parentContext.plugin(
    {
      name: cordis?.name ?? `${options.manifest.id}:${options.instanceId}`,
      inject: [],
      apply: async (ctx: Context, cfg?: unknown) => {
        const pendingActivations: Promise<void>[] = [];
        const ports = buildLivePorts(ctx, pendingActivations);
        const scoped = createScopedCordisContext(ctx, ports, allowedServices);
        if (cordis) {
          await cordis.apply(scoped, cfg);
        } else {
          // Legacy named-export adapter: drives the exact same Cordis effect lifecycle.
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
    { ...options.configuration },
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
    async dispose() {
      if (disposed) return;
      disposed = true;
      await fiber.dispose();
      if (disposalErrors.length) {
        const errors = disposalErrors.splice(0);
        throw new AggregateError(errors, 'Service instance disposal failed');
      }
    },
  };
}

/** Synchronous contract-inspection helper for standalone unit tests & validators.
 * Enforces the same single-service `inject` restriction as live Cordis mounting. */
function inspectDeclarativeCordisExport<T>(
  module: Record<string, unknown>,
  serviceName: 'moteConnectors' | 'moteOutboundExport' | 'moteAgent',
  methodName: string,
): T | undefined {
  const plugin = extractCordisPlugin(module);
  if (!plugin) return undefined;
  assertAllowedInject(plugin.inject, new Set([serviceName]));
  let captured: T | undefined;
  const service: Record<string, unknown> = {
    [methodName]: (value: T) => {
      captured = value;
      return () => {};
    },
  };
  const probeCtx = new Proxy(
    {
      [serviceName]: service,
      get(key: string) {
        if (key !== serviceName) {
          throw new StoreError(`Service plugin is not authorized to access host service "${key}"`, 422);
        }
        return service;
      },
      effect(fn: () => unknown) {
        fn();
        return () => {};
      },
      on() {
        return () => {};
      },
    },
    {
      get(target, prop) {
        if (typeof prop === 'string' && KNOWN_HOST_SERVICES.has(prop) && prop !== serviceName) {
          throw new StoreError(`Service plugin is not authorized to access host service "${prop}"`, 422);
        }
        return Reflect.get(target, prop, target);
      },
    },
  );
  plugin.apply(probeCtx, {});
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

/** Extract a standard Cordis Agent plugin (`inject: ['moteAgent']`, `apply(ctx, config)`)
 * wrapped with a capability-gated `ctx` proxy so it can only access `moteAgent`. */
export function agentCordisPluginFromModule(module: Record<string, unknown>): Plugin {
  const plugin = extractCordisPlugin(module);
  if (!plugin) throw new StoreError('Service package has no valid Cordis agent plugin export', 422);
  const allowed = new Set(['moteAgent']);
  assertAllowedInject(plugin.inject ?? ['moteAgent'], allowed);
  return {
    name: plugin.name ?? 'installed-agent-plugin',
    inject: ['moteAgent'],
    apply: (ctx: Context, config?: unknown) => {
      const liveAgent = ctx.get('moteAgent');
      if (!liveAgent) throw new StoreError('Agent Cordis context is unavailable', 503);
      const scopedAgent = Object.freeze({
        registerTool: (descriptor: ToolDescriptor) => liveAgent.registerTool(descriptor),
        registerTools: (descriptors: readonly ToolDescriptor[]) => liveAgent.registerTools(descriptors),
        registerSkill: (skill: SkillDescriptor) => liveAgent.registerSkill(skill),
        listTools: () => liveAgent.listTools(),
        listSkills: () => liveAgent.listSkills(),
      });
      return plugin.apply(createScopedCordisContext(ctx, { moteAgent: scopedAgent }, allowed), config);
    },
  } as Plugin;
}
