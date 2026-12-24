import type {PgDatabase} from '../pg-database.js';
import { Context, Service, type Plugin } from '@deepseek-ai/cordis';
import { MoteAgentService, type QueryInput, type ToolDescriptor } from '@mote/agent';
import { pluginNavIcon, type PluginNavIcon, type QueryResult } from '@mote/shared';
import type { FastifyRequest } from 'fastify';
import type { ConnectorManifest } from '../connectors/registry.js';
import { StoreError } from '../evidence-store.js';
import { FactStreamReader } from '../fact-stream.js';
import type { FeatureRoute } from '../features/index.js';
import type { ServerRouteRegistry } from '../foundation.js';
import type { BundledCordisConfig, PluginConnectorHost, PluginOutboundHost } from '../plugin-center.js';
import type { InsightAutoAnalyzer, InsightAutoDateState, InsightAutoEnsureResult, InsightAutoRegistration, InsightAutoTarget } from './insight-auto-analyzer.js';
import { PluginContextStorage } from '../plugin-context-storage.js';
import { MoteContextService } from './plugin-context-service.js';
import type { PluginCircuitBreaker } from './plugin-guardrails.js';
import { MotePluginStorageService } from './plugin-storage.js';
import type { OutboundExportDescriptor } from './service-plugin-loader.js';

export interface CordisPluginPageEntry {
  readonly pageId: string;
  readonly packageId: string;
  readonly buildId: string;
  readonly route: string;
  readonly label: string | (() => string);
  readonly navLabel?: string | (() => string);
  readonly icon?: PluginNavIcon;
  readonly group: 'insight' | 'connector' | 'system' | 'custom';
  readonly pinnable?: boolean;
}

export interface CordisPluginRouteRegistration {
  readonly id: string;
  readonly version?: string;
  readonly mount: FeatureRoute['mount'];
}

export interface CordisHostModelDeps {
  readonly isConfigured: () => boolean;
  readonly queryInteractive: (
    pluginId: string,
    input: QueryInput,
    operation?: 'query' | 'insight',
    moduleId?: string,
  ) => Promise<QueryResult>;
  readonly queryAutomatic: (
    input: QueryInput,
    operation?: 'query' | 'insight',
    moduleId?: string,
  ) => Promise<QueryResult>;
}

export interface CordisFactStreamDeps {
  readonly db: PgDatabase;
  readonly facts: FactStreamReader;
  readonly defaultTimeZone?: (explicit?: string) => string | Promise<string>;
  readonly getExcludedSourceIds?: () => readonly string[] | Promise<readonly string[]>;
}

export interface PluginHttpRequest {
  readonly method: string;
  readonly path: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string | readonly string[] | undefined>>;
  readonly body: unknown;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export interface PluginHttpResponse {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: unknown;
}

export interface PluginEndpointRegistration {
  readonly method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly handler: (request: PluginHttpRequest) => Promise<PluginHttpResponse> | PluginHttpResponse;
}

export interface CordisPluginRoutesDeps {
  readonly ownerGuard: (request: FastifyRequest) => void;
  readonly routeRegistry?: Pick<ServerRouteRegistry, 'add'>;
  readonly circuitBreaker?: PluginCircuitBreaker;
}

export interface CordisPluginIngestDeps {
  readonly submitCapture?: (input: Record<string, unknown>) => Promise<{ readonly id: string; readonly duplicate: boolean }>;
}

/** Pure async, JSON-serializable ingest port for Cordis plugins.
 * In Phase 2 (T4-1), this forwards directly to `IngestPipeline.ingest()`. */
export class MotePluginIngestService extends Service {
  private readonly deps: CordisPluginIngestDeps;

  constructor(ctx: Context, deps: CordisPluginIngestDeps = {}) {
    super(ctx, 'moteIngest');
    this.deps = deps;
  }

  async submitCapture(input: Record<string, unknown>): Promise<{ readonly id: string; readonly duplicate: boolean }> {
    if (!this.deps.submitCapture) {
      throw new StoreError('Plugin ingest service is unavailable', 503);
    }
    return this.deps.submitCapture(input);
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    moteConnectors: MoteConnectorsService;
    moteOutboundExport: MoteOutboundExportService;
    moteContext: MoteContextService;
    moteStorage: MotePluginStorageService;
    moteIngest: MotePluginIngestService;
    motePluginModel: MotePluginModelService;
    motePluginJobs: MotePluginJobsService;
    motePluginPages: MotePluginPagesService;
    motePluginRoutes: MotePluginRoutesService;
  }
}

/** Validate connector manifest shape before admitting it to the live host. */
export function validateConnectorManifest(value: unknown, contributionId?: string): ConnectorManifest {
  const connector = value as ConnectorManifest | undefined;
  if (
    !connector ||
    typeof connector !== 'object' ||
    connector.apiVersion !== 1 ||
    typeof connector.id !== 'string' ||
    !connector.id.trim() ||
    typeof connector.create !== 'function'
  ) {
    throw new StoreError(
      contributionId
        ? `Ingress contribution ${contributionId} has no connector export`
        : 'Service package has no connector export',
      422,
    );
  }
  return connector;
}

/** Validate outbound presentation descriptor shape. */
export function validateOutboundExportDescriptor(value: unknown): OutboundExportDescriptor {
  const candidate = value as Partial<OutboundExportDescriptor> | undefined;
  const format = candidate?.format;
  if (
    !candidate ||
    candidate.apiVersion !== 1 ||
    typeof candidate.id !== 'string' ||
    !/^[a-z][a-z0-9.-]{2,127}$/.test(candidate.id) ||
    !format ||
    format.extension !== 'md' ||
    !['yaml', 'none'].includes(format.frontmatter) ||
    typeof format.folder !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(format.folder) ||
    format.folder.includes('..')
  ) {
    throw new StoreError('Outbound export contribution has no valid host contract', 422);
  }
  return Object.freeze({
    apiVersion: 1,
    id: candidate.id,
    format: Object.freeze({ extension: 'md', frontmatter: format.frontmatter, folder: format.folder }),
  });
}

/** Cordis service backing `ctx.moteConnectors`. Holds connector manifest registrations
 * tied to the caller's fiber and late-binds the live `PluginConnectorHost`. */
export class MoteConnectorsService extends Service {
  private readonly manifests = new Map<string, ConnectorManifest>();
  private liveHost?: PluginConnectorHost;

  constructor(ctx: Context, host?: PluginConnectorHost) {
    super(ctx, 'moteConnectors');
    this.liveHost = host;
  }

  bindHost(host: PluginConnectorHost | undefined): void {
    this.liveHost = host;
  }

  host(): PluginConnectorHost | undefined {
    return this.liveHost;
  }

  register(manifest: ConnectorManifest): () => void {
    const validated = validateConnectorManifest(manifest);
    return this.ctx.effect(() => {
      this.manifests.set(validated.id, validated);
      return () => {
        if (this.manifests.get(validated.id) === validated) {
          this.manifests.delete(validated.id);
        }
      };
    }, `moteConnectors:${validated.id}`);
  }

  list(): readonly ConnectorManifest[] {
    return Object.freeze([...this.manifests.values()]);
  }
}

/** Cordis service backing `ctx.moteOutboundExport`. */
export class MoteOutboundExportService extends Service {
  private readonly descriptors = new Map<string, OutboundExportDescriptor>();
  private liveHost?: PluginOutboundHost;

  constructor(ctx: Context, host?: PluginOutboundHost) {
    super(ctx, 'moteOutboundExport');
    this.liveHost = host;
  }

  bindHost(host: PluginOutboundHost | undefined): void {
    this.liveHost = host;
  }

  host(): PluginOutboundHost | undefined {
    return this.liveHost;
  }

  register(descriptor: OutboundExportDescriptor): () => void {
    const validated = validateOutboundExportDescriptor(descriptor);
    return this.ctx.effect(() => {
      this.descriptors.set(validated.id, validated);
      return () => {
        if (this.descriptors.get(validated.id) === validated) {
          this.descriptors.delete(validated.id);
        }
      };
    }, `moteOutboundExport:${validated.id}`);
  }

  list(): readonly OutboundExportDescriptor[] {
    return Object.freeze([...this.descriptors.values()]);
  }
}

/** Cordis host service exposing interactive (owner-manual) and automatic (background-lane) model execution. */
export class MotePluginModelService extends Service {
  private readonly deps: CordisHostModelDeps;

  constructor(ctx: Context, deps: CordisHostModelDeps) {
    super(ctx, 'motePluginModel');
    this.deps = deps;
  }

  isConfigured(): boolean {
    return this.deps.isConfigured();
  }

  queryInteractive(
    pluginId: string,
    input: QueryInput,
    operation?: 'query' | 'insight',
    moduleId?: string,
  ): Promise<QueryResult> {
    return this.deps.queryInteractive(pluginId, input, operation, moduleId);
  }

  queryAutomatic(
    input: QueryInput,
    operation?: 'query' | 'insight',
    moduleId?: string,
  ): Promise<QueryResult> {
    return this.deps.queryAutomatic(input, operation, moduleId);
  }
}

/** Cordis host service wrapping `InsightAutoAnalyzer` with automatic `ctx.effect` teardown. */
export class MotePluginJobsService extends Service {
  private readonly analyzer?: InsightAutoAnalyzer;
  private readonly circuitBreaker?: PluginCircuitBreaker;

  constructor(ctx: Context, analyzer?: InsightAutoAnalyzer, circuitBreaker?: PluginCircuitBreaker) {
    super(ctx, 'motePluginJobs');
    this.analyzer = analyzer;
    this.circuitBreaker = circuitBreaker;
  }

  registerInsightAuto(target: InsightAutoTarget): InsightAutoRegistration {
    if (!this.analyzer) {
      return {
        notifyConfigured() {},
        notifyEnabled() {},
        notifyDisabled() {},
        markAnalyzed() {},
        dispose() {},
      };
    }
    const breaker = this.circuitBreaker;
    const guardedTarget: InsightAutoTarget = breaker
      ? {
          ...target,
          runAutoDay: input => breaker.run(target.pluginId, 'insight.auto', () => target.runAutoDay(input)),
        }
      : target;
    const registration = this.analyzer.register(guardedTarget);
    this.ctx.effect(() => () => {
      registration.dispose();
    }, `motePluginJobs:${target.pluginId}`);
    return registration;
  }

  async insightDateStates(pluginId: string, dates: readonly string[]): Promise<ReadonlyMap<string, InsightAutoDateState>> {
    return this.analyzer?.getDateStates(pluginId, dates) ?? new Map<string, InsightAutoDateState>();
  }

  ensureInsightDates(pluginId: string, dates: readonly string[]): Promise<InsightAutoEnsureResult> {
    return this.analyzer?.ensureDates(pluginId, dates) ?? Promise.resolve({
      queuedDates: [], pendingDates: [], alreadyAnalyzed: 0, modelAuthorized: false,
    });
  }
}

/** Cordis host service tracking live UI pages registered by active plugin fibers.
 * Disposing a plugin fiber automatically removes its live page projection. */
export class MotePluginPagesService extends Service {
  private readonly activePages = new Map<string, CordisPluginPageEntry>();

  constructor(ctx: Context, private readonly changed?: () => void) {
    super(ctx, 'motePluginPages');
  }

  registerPage(page: CordisPluginPageEntry): () => void {
    const normalized: CordisPluginPageEntry = Object.freeze({
      ...page,
      ...(page.icon ? { icon: pluginNavIcon(page.icon) } : {}),
    });
    return this.ctx.effect(() => {
      this.activePages.set(normalized.pageId, normalized);
      this.changed?.();
      return () => {
        if (this.activePages.get(normalized.pageId) === normalized) {
          this.activePages.delete(normalized.pageId);
          this.changed?.();
        }
      };
    }, `motePluginPages:${normalized.pageId}`);
  }

  listActive(): readonly CordisPluginPageEntry[] {
    return Object.freeze([...this.activePages.values()]);
  }

  isPageActive(pageId: string): boolean {
    return this.activePages.has(pageId);
  }
}

/** Cordis host service bridging Fastify `FeatureRoutes` active guards and live plugin controllers.
 * Activating a feature inside a Cordis plugin binds its route availability and controller strictly
 * to the plugin's fiber; calling `fiber.dispose()` immediately flips routes to 503 and `/api/features` to unavailable. */
export class MotePluginRoutesService extends Service {
  private readonly activeFeatures = new Set<string>();
  private readonly controllers = new Map<string, unknown>();
  private readonly endpoints = new Map<string, { readonly pluginId: string; readonly registration: PluginEndpointRegistration }>();
  private readonly deps: CordisPluginRoutesDeps;

  constructor(ctx: Context, deps: CordisPluginRoutesDeps) {
    super(ctx, 'motePluginRoutes');
    this.deps = deps;
  }

  /** Register a pure async, serializable HTTP endpoint scoped to the plugin's fiber
   * and guarded by the host's `PluginCircuitBreaker` (no raw Fastify handles). */
  registerEndpoint(pluginId: string, registration: PluginEndpointRegistration): () => void {
    const key = `${registration.method}:${registration.path}`;
    const entry = { pluginId, registration };
    return this.ctx.effect(() => {
      this.endpoints.set(key, entry);
      return () => {
        if (this.endpoints.get(key) === entry) {
          this.endpoints.delete(key);
        }
      };
    }, `motePluginRoutes:endpoint:${pluginId}:${key}`);
  }

  listEndpoints(pluginId?: string): readonly PluginEndpointRegistration[] {
    const out: PluginEndpointRegistration[] = [];
    for (const entry of this.endpoints.values()) {
      if (!pluginId || entry.pluginId === pluginId) out.push(entry.registration);
    }
    return Object.freeze(out);
  }

  async invokeEndpoint(request: PluginHttpRequest): Promise<PluginHttpResponse> {
    const key = `${request.method.toUpperCase()}:${request.path}`;
    const entry = this.endpoints.get(key);
    if (!entry) {
      throw new StoreError('Plugin endpoint not found', 404);
    }
    const breaker = this.deps.circuitBreaker;
    const run = () => entry.registration.handler(request);
    return breaker ? breaker.run(entry.pluginId, `route:${key}`, run) : run();
  }

  ownerGuard(request: FastifyRequest): void {
    this.deps.ownerGuard(request);
  }

  registerFeatureRoute(route: CordisPluginRouteRegistration): FeatureRoute {
    const featureRoute: FeatureRoute = Object.freeze({
      id: route.id,
      ...(route.version ? { version: route.version } : {}),
      active: () => this.isFeatureActive(route.id),
      mount: route.mount,
    });
    this.deps.routeRegistry?.add(route.id, featureRoute);
    return featureRoute;
  }

  activateFeature<T = unknown>(featureId: string, controller?: T): () => void {
    return this.ctx.effect(() => {
      this.activeFeatures.add(featureId);
      if (controller !== undefined) {
        this.controllers.set(featureId, controller);
      }
      return () => {
        this.activeFeatures.delete(featureId);
        if (controller !== undefined && this.controllers.get(featureId) === controller) {
          this.controllers.delete(featureId);
        } else if (controller === undefined) {
          this.controllers.delete(featureId);
        }
      };
    }, `motePluginRoutes:${featureId}`);
  }

  isFeatureActive(featureId: string): boolean {
    return this.activeFeatures.has(featureId);
  }

  controller<T = unknown>(featureId: string): T | undefined {
    return this.controllers.get(featureId) as T | undefined;
  }

  requireController<T = unknown>(featureId: string): T {
    const active = this.controllers.get(featureId);
    if (!this.activeFeatures.has(featureId) || active === undefined) {
      throw new StoreError('Plugin feature is unavailable', 503);
    }
    return active as T;
  }
}

export interface EarlyCordisServiceDeps {
  readonly connectorHost?: PluginConnectorHost;
  readonly outboundHost?: PluginOutboundHost;
}

/** Stage 1: install early Cordis service-plugin ports before outbound/CLI resume. */
export async function installEarlyCordisHostServices(ctx: Context, deps: EarlyCordisServiceDeps = {}) {
  let connectors!: MoteConnectorsService;
  let outbound!: MoteOutboundExportService;
  await ctx.plugin({
    name: 'mote.host.early-cordis-services',
    apply(child) {
      connectors = new MoteConnectorsService(child, deps.connectorHost);
      outbound = new MoteOutboundExportService(child, deps.outboundHost);
    },
  });
  return Object.freeze({ connectors, outbound });
}

export interface InsightCordisServiceDeps {
  readonly pagesChanged?: () => void;
  readonly factStream: CordisFactStreamDeps;
  readonly model: CordisHostModelDeps;
  readonly autoAnalyzer?: InsightAutoAnalyzer;
  readonly routes: CordisPluginRoutesDeps;
  readonly ingest?: CordisPluginIngestDeps;
  readonly circuitBreaker?: PluginCircuitBreaker;
}

/** Stage 2: install bundled-plugin Cordis services (Context, Storage, Ingest, Model, Jobs, Pages, Routes). */
export async function installInsightCordisHostServices(ctx: Context, deps: InsightCordisServiceDeps) {
  let context!: MoteContextService;
  let storage!: MotePluginStorageService;
  let ingest!: MotePluginIngestService;
  let model!: MotePluginModelService;
  let jobs!: MotePluginJobsService;
  let pages!: MotePluginPagesService;
  let routes!: MotePluginRoutesService;
  await ctx.plugin({
    name: 'mote.host.insight-cordis-services',
    apply(child) {
      context = new MoteContextService(child, new PluginContextStorage(deps.factStream));
      storage = new MotePluginStorageService(child, deps.factStream.db);
      ingest = new MotePluginIngestService(child, deps.ingest);
      model = new MotePluginModelService(child, deps.model);
      jobs = new MotePluginJobsService(child, deps.autoAnalyzer, deps.circuitBreaker);
      pages = new MotePluginPagesService(child, deps.pagesChanged);
      routes = new MotePluginRoutesService(child, { ...deps.routes, circuitBreaker: deps.circuitBreaker ?? deps.routes.circuitBreaker });
    },
  });
  return Object.freeze({ context, storage, ingest, model, jobs, pages, routes });
}

export interface StandaloneInsightHarnessDeps {
  readonly store: import('../evidence-store.js').EvidenceStore;
  readonly facts?: FactStreamReader;
  readonly defaultTimeZone?: (explicit?: string) => string | Promise<string>;
  readonly getExcludedSourceIds?: () => readonly string[] | Promise<readonly string[]>;
  readonly owner: (request: FastifyRequest) => void;
  readonly isModelConfigured: () => boolean;
  readonly queryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly autoQueryAgent?: (input: QueryInput, operation?: 'query' | 'insight', moduleId?: string) => Promise<QueryResult>;
  readonly autoAnalyzer?: InsightAutoAnalyzer;
  readonly registerAgentTools?: (descriptors: readonly ToolDescriptor[]) => () => void;
}

/** Lightweight local Cordis runtime harness used by standalone unit tests calling
 * `create*Plugin(deps)` directly without a full `buildHost()`. Drives the exact same
 * Cordis plugin `apply(ctx, config)` and `fiber.dispose()` lifecycle as production Central. */
export function createStandaloneInsightHarness(deps: StandaloneInsightHarnessDeps) {
  const db = deps.store.db;
  const ctx = new Context();
  const context = new MoteContextService(ctx, new PluginContextStorage({
    db,
    facts: deps.facts ?? new FactStreamReader(deps.store),
    defaultTimeZone: deps.defaultTimeZone,
    getExcludedSourceIds: deps.getExcludedSourceIds,
  }));
  const storage = new MotePluginStorageService(ctx, db);
  new MotePluginIngestService(ctx);
  const missingQuery = async (): Promise<QueryResult> => {
    throw new StoreError('Model query agent is unavailable', 409);
  };
  new MotePluginModelService(ctx, {
    isConfigured: deps.isModelConfigured,
    queryInteractive: (_pluginId, input, operation, moduleId) =>
      deps.queryAgent ? deps.queryAgent(input, operation, moduleId) : missingQuery(),
    queryAutomatic: (input, operation, moduleId) =>
      deps.autoQueryAgent
        ? deps.autoQueryAgent(input, operation, moduleId)
        : deps.queryAgent
          ? deps.queryAgent(input, operation, moduleId)
          : missingQuery(),
  });
  new MotePluginJobsService(ctx, deps.autoAnalyzer);
  new MotePluginPagesService(ctx);
  const routes = new MotePluginRoutesService(ctx, { ownerGuard: deps.owner });
  const agentService = new MoteAgentService(ctx);

  let activeFiber: { dispose(): Promise<void> } | null = null;
  let reconfigureHandler: ((next: Readonly<Record<string, string | number | boolean>>) => Promise<void> | void) | undefined;
  let currentConfig: Record<string, string | number | boolean> = {};
  let disposeCustomTools: (() => void) | null = null;

  const syncCustomTools = () => {
    if (disposeCustomTools) {
      try { disposeCustomTools(); } catch {}
      disposeCustomTools = null;
    }
    if (deps.registerAgentTools) {
      const registered = agentService.listTools();
      if (registered.length) {
        disposeCustomTools = deps.registerAgentTools(registered);
      }
    }
  };

  return {
    ctx,
    context,
    storage,
    routes,
    isActive: () => activeFiber !== null,
    patchConfiguration: async (patch: Readonly<Record<string, string | number | boolean>>) => {
      currentConfig = { ...currentConfig, ...patch };
    },
    setConfiguration: async (next: Readonly<Record<string, string | number | boolean>>) => {
      currentConfig = { ...next };
      if (reconfigureHandler) {
        await reconfigureHandler(currentConfig);
      }
    },
    mount: async (
      plugin: Plugin<BundledCordisConfig>,
      defaultConfig: Readonly<Record<string, string | number | boolean>>,
    ) => {
      if (activeFiber) {
        const prior = activeFiber;
        activeFiber = null;
        reconfigureHandler = undefined;
        await prior.dispose();
      }
      const merged = { ...defaultConfig, ...currentConfig };
      const raw = plugin as unknown as { name?: string; inject?: unknown; apply?: (c: Context, cfg: BundledCordisConfig) => unknown };
      const applyFn = typeof plugin === 'function' ? (plugin as unknown as (c: Context, cfg: BundledCordisConfig) => unknown) : raw.apply!;
      const wrapped = {
        ...(raw.name ? { name: raw.name } : {}),
        ...(raw.inject ? { inject: raw.inject } : {}),
        apply: (c: Context, cfg: BundledCordisConfig) => applyFn(c, cfg),
      } as Plugin<BundledCordisConfig>;
      const fiber = ctx.plugin(wrapped, {
        configuration: merged,
        onReconfigure: (fn: (next: Readonly<Record<string, string | number | boolean>>) => Promise<void> | void) => {
          reconfigureHandler = fn;
        },
        patchConfiguration: async (patch: Readonly<Record<string, string | number | boolean>>) => {
          currentConfig = { ...currentConfig, ...patch };
        },
      });
      await fiber;
      activeFiber = fiber;
      syncCustomTools();
    },
    unmount: async () => {
      if (disposeCustomTools) {
        try { disposeCustomTools(); } catch {}
        disposeCustomTools = null;
      }
      reconfigureHandler = undefined;
      if (activeFiber) {
        const prior = activeFiber;
        activeFiber = null;
        await prior.dispose();
      }
    },
    close: () => {
      if (disposeCustomTools) {
        try { disposeCustomTools(); } catch {}
        disposeCustomTools = null;
      }
      reconfigureHandler = undefined;
      const prior = activeFiber;
      activeFiber = null;
      return Promise.resolve()
        .then(() => prior?.dispose())
        .then(() => ctx.fiber.dispose());
    },
  };
}
