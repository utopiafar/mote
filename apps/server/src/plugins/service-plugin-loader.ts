import {pathToFileURL} from 'node:url';
import {join} from 'node:path';
import type {PluginManifest} from '../plugin-release.js';
import type {ConnectorManifest} from '../connectors/registry.js';
import {StoreError} from '../evidence-store.js';
import type {Context,Plugin} from '@deepseek-ai/cordis';
import {validateCliRuntimeDriver,type CliRuntimeDriver} from '@mote/agent';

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
  readonly inject?: readonly string[];
  readonly apply: (ctx: unknown, config?: unknown) => unknown;
}

function extractCordisPlugin(module: Record<string, unknown>): CordisPluginShape | undefined {
  if (typeof module.apply === 'function') {
    return {
      name: typeof module.name === 'string' ? module.name : undefined,
      inject: Array.isArray(module.inject) ? module.inject as readonly string[] : undefined,
      apply: module.apply as CordisPluginShape['apply'],
    };
  }
  const def = module.default;
  if (typeof def === 'function') {
    return {apply: def as CordisPluginShape['apply']};
  }
  if (def && typeof def === 'object' && typeof (def as {apply?: unknown}).apply === 'function') {
    const obj = def as {name?: unknown; inject?: unknown; apply: CordisPluginShape['apply']};
    return {
      name: typeof obj.name === 'string' ? obj.name : undefined,
      inject: Array.isArray(obj.inject) ? obj.inject as readonly string[] : undefined,
      apply: obj.apply,
    };
  }
  return undefined;
}

/** Synchronously collect a declarative registration from a standard Cordis plugin
 * (e.g. `export const inject = ['moteConnectors']; export function apply(ctx) { ctx.moteConnectors.register(...); }`). */
function collectCordisRegistration<T>(
  module: Record<string, unknown>,
  serviceName: 'moteConnectors' | 'moteOutboundExport' | 'moteAgent',
  methodName: string,
): T | undefined {
  const plugin = extractCordisPlugin(module);
  if (!plugin) return undefined;
  if (plugin.inject && !plugin.inject.includes(serviceName)) return undefined;
  let captured: T | undefined;
  const service: Record<string, unknown> = {
    [methodName]: (value: T) => { captured = value; return () => {}; },
  };
  const fakeCtx = {
    [serviceName]: service,
    get(key: string) { return key === serviceName ? service : undefined; },
    effect(fn: () => unknown) { fn(); return () => {}; },
    on() { return () => {}; },
  };
  plugin.apply(fakeCtx, {});
  return captured;
}

export function connectorFromModule(module: Record<string, unknown>, contributionId?: string): ConnectorManifest {
  const fromCordis = collectCordisRegistration<ConnectorManifest>(module, 'moteConnectors', 'register');
  const connector = (fromCordis ?? module.connector ?? module.default) as ConnectorManifest | undefined;
  if (!connector || typeof connector !== 'object' || connector.apiVersion !== 1 || typeof connector.id !== 'string' || typeof connector.create !== 'function') {
    throw new StoreError(contributionId
      ? `Ingress contribution ${contributionId} has no connector export`
      : 'Service package has no connector export', 422);
  }
  return connector;
}

export const isProcessingCapability=(id:string)=>id==='processing.pack'||id.startsWith('processing.');
export function processingPluginFromModule(module:Record<string,unknown>):Plugin {
  const cordis = extractCordisPlugin(module);
  const plugin = module.backendPlugin ?? (cordis ? {name: cordis.name, inject: cordis.inject, apply: cordis.apply} : module.default);
  if(typeof plugin!=='function'&&(!plugin||typeof plugin!=='object'||typeof (plugin as {apply?:unknown}).apply!=='function'))throw new StoreError('Service package has no valid processing export',422);
  return plugin as Plugin;
}

/** An outbound package declares presentation choices only. The Central host
 * still owns the export cursor, target sandbox, sensitive filtering and all
 * conflict decisions; this descriptor never contains a path to write. */
export type OutboundExportDescriptor = {
  apiVersion: 1;
  id: string;
  format: {extension: 'md'; frontmatter: 'yaml' | 'none'; folder: string};
};
export const isOutboundExportCapability = (id: string) => id === 'outbound.export' || id.startsWith('outbound.');
export function outboundExportFromModule(module: Record<string, unknown>): OutboundExportDescriptor {
  const fromCordis = collectCordisRegistration<Partial<OutboundExportDescriptor>>(module, 'moteOutboundExport', 'register');
  const value = (fromCordis ?? module.outboundExport ?? module.default) as Partial<OutboundExportDescriptor> | undefined;
  const format = value?.format;
  if (!value || value.apiVersion !== 1 || typeof value.id !== 'string' || !/^[a-z][a-z0-9.-]{2,127}$/.test(value.id)
    || !format || format.extension !== 'md' || !['yaml', 'none'].includes(format.frontmatter)
    || typeof format.folder !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(format.folder) || format.folder.includes('..'))
    throw new StoreError('Outbound export contribution has no valid host contract', 422);
  return Object.freeze({apiVersion: 1, id: value.id, format: Object.freeze({extension: 'md', frontmatter: format.frontmatter, folder: format.folder})});
}

export const isAgentRuntimeCapability=(id:string)=>id==='agent.runtime'||id.startsWith('agent.runtime.');
export const isAgentToolsCapability=(id:string)=>id==='agent.tools'||id==='agent.plugin'||id.startsWith('agent.tools.');

export function cliDriverFromModule(module:Record<string,unknown>):CliRuntimeDriver {
  const fromCordis = collectCordisRegistration<unknown>(module, 'moteAgent', 'registerCliDriver');
  const candidate = fromCordis ?? module.cliRuntimeDriver ?? module.default;
  try{return validateCliRuntimeDriver(candidate);}
  catch(error){throw new StoreError(error instanceof Error?error.message:'Service package has no valid CLI runtime driver export',422);}
}

/** Extract a standard Cordis Agent plugin (`inject: ['moteAgent']`, `apply(ctx, config)`)
 * that can be mounted directly onto the server's live Cordis `Context`. */
export function agentCordisPluginFromModule(module: Record<string, unknown>): Plugin {
  const plugin = extractCordisPlugin(module);
  if (!plugin) throw new StoreError('Service package has no valid Cordis agent plugin export', 422);
  const inject = plugin.inject ?? ['moteAgent'];
  if (inject.some(dep => dep !== 'moteAgent')) {
    throw new StoreError('Agent plugin may only inject moteAgent', 422);
  }
  return {
    name: plugin.name ?? 'installed-agent-plugin',
    inject: ['moteAgent'],
    apply: (ctx: Context, config?: unknown) => plugin.apply(ctx, config),
  } as Plugin;
}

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
