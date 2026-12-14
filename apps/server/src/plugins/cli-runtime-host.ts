import {isDeepStrictEqual} from 'node:util';
import type {Context} from '@deepseek-ai/cordis';
import type {CliProbeResult, CliRuntimeBinding, CliRuntimeDriver} from '@mote/agent';
import type {CliRuntimeOption} from '@mote/shared/models';
import {LaneConcurrencyGate} from '../concurrency.js';
import {ModelCatalogError, type CatalogModel} from '../model-catalog.js';
import {StoreError} from '../evidence-store.js';

export interface CliRuntimeActivationInput {
  readonly packageId: string;
  readonly name: string;
  readonly driver: CliRuntimeDriver;
  readonly configuration: Record<string, string | number | boolean>;
}

export interface ActiveCliRuntime {
  readonly instanceId: string;
  readonly packageId: string;
  name: string;
  readonly driver: CliRuntimeDriver;
  configuration: Readonly<Record<string, string | number | boolean>>;
  readonly binding: CliRuntimeBinding;
  readonly gate: LaneConcurrencyGate;
  readonly controller: AbortController;
  disposeCordis?: () => void;
}

export type PluginCliRuntimeHost = {
  probe(driver: CliRuntimeDriver, configuration: Record<string, string | number | boolean>, signal: AbortSignal): Promise<CliProbeResult>;
  activate(instanceId: string, input: CliRuntimeActivationInput): Promise<void>;
  deactivate(instanceId: string): Promise<void>;
  listActive(): CliRuntimeOption[];
  resolve(instanceId: string): {readonly binding: CliRuntimeBinding; readonly gate: LaneConcurrencyGate} | undefined;
  listModels(instanceId: string, signal?: AbortSignal): Promise<{items: CatalogModel[]}>;
  onChange(listener: () => void): () => void;
  close(): Promise<void>;
};

export const DEFAULT_CLI_CONCURRENCY = 2;
export const MAX_CLI_CONCURRENCY = 16;
const PROBE_TIMEOUT_MS = 15_000;
const CATALOG_TIMEOUT_MS = 20_000;

function nonConcurrencyConfiguration(configuration: Record<string, string | number | boolean>): Record<string, string | number | boolean> {
  const normalized: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(configuration)) {
    if (key === 'maxConcurrency' || value === '') continue;
    normalized[key] = value;
  }
  return normalized;
}

function parseConcurrency(configuration: Record<string, string | number | boolean>): number {
  const raw = configuration.maxConcurrency;
  const parsed = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() ? Number(raw) : DEFAULT_CLI_CONCURRENCY;
  if (!Number.isFinite(parsed)) return DEFAULT_CLI_CONCURRENCY;
  return Math.max(1, Math.min(MAX_CLI_CONCURRENCY, Math.trunc(parsed)));
}

/** Central-owned host seam for installed local Coding Agent CLI runtime plugins.
 * Keeps executable/configuration paths inside Central and fences in-flight runs
 * whenever an instance is disabled, replaced or closed. */
export class CliRuntimeHost implements PluginCliRuntimeHost {
  private readonly active = new Map<string, ActiveCliRuntime>();
  private readonly listeners = new Set<() => void>();
  private closed = false;

  constructor(private readonly cordis?: Context) {}

  private notify(): void {
    for (const listener of [...this.listeners]) {
      try { listener(); } catch { /* Observer failure never breaks runtime lifecycle. */ }
    }
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  async probe(
    driver: CliRuntimeDriver,
    configuration: Record<string, string | number | boolean>,
    signal: AbortSignal,
  ): Promise<CliProbeResult> {
    if (this.closed) throw new StoreError('CLI runtime host is closed', 503);
    const bounded = AbortSignal.any([signal, AbortSignal.timeout(PROBE_TIMEOUT_MS)]);
    try {
      const result = await driver.probe(Object.freeze({...configuration}), bounded);
      return {
        ok: Boolean(result?.ok),
        ...(typeof result?.version === 'string' ? {version: result.version.slice(0, 128)} : {}),
        ...(typeof result?.loggedIn === 'boolean' ? {loggedIn: result.loggedIn} : {}),
        ...(typeof result?.reason === 'string' && result.reason.trim() ? {reason: result.reason.slice(0, 128)} : {}),
      };
    } catch {
      return {ok: false, reason: 'cli_probe_failed'};
    }
  }

  async activate(instanceId: string, input: CliRuntimeActivationInput): Promise<void> {
    if (this.closed) throw new StoreError('CLI runtime host is closed', 503);
    const existing = this.active.get(instanceId);
    if (
      existing &&
      !existing.controller.signal.aborted &&
      existing.packageId === input.packageId &&
      existing.driver.id === input.driver.id
    ) {
      if (existing.name === input.name && isDeepStrictEqual(existing.configuration, input.configuration)) {
        return;
      }
      if (isDeepStrictEqual(nonConcurrencyConfiguration(existing.configuration), nonConcurrencyConfiguration(input.configuration))) {
        existing.gate.configure(parseConcurrency(input.configuration));
        existing.name = input.name;
        existing.configuration = Object.freeze({...input.configuration});
        this.notify();
        return;
      }
    }
    await this.deactivate(instanceId);
    const controller = new AbortController();
    const frozenConfig = Object.freeze({...input.configuration});
    const gate = new LaneConcurrencyGate(parseConcurrency(input.configuration));
    const entry: ActiveCliRuntime = {
      instanceId,
      packageId: input.packageId,
      name: input.name,
      driver: input.driver,
      configuration: frozenConfig,
      gate,
      controller,
      binding: Object.freeze({
        instanceId,
        packageId: input.packageId,
        driver: input.driver,
        configuration: frozenConfig,
        signal: controller.signal,
        assertCurrent: () => {
          if (this.closed || controller.signal.aborted || this.active.get(instanceId) !== entry) {
            throw new StoreError('CLI runtime plugin instance is no longer active', 503);
          }
        },
      }),
    };
    const agentService = this.cordis?.get('moteAgent');
    if (agentService) {
      entry.disposeCordis = agentService.registerCliRuntime(entry.binding);
    }
    this.active.set(instanceId, entry);
    this.notify();
  }

  async deactivate(instanceId: string): Promise<void> {
    const current = this.active.get(instanceId);
    if (!current) return;
    this.active.delete(instanceId);
    try { current.disposeCordis?.(); } catch { /* ignore cleanup error */ }
    current.controller.abort({kind: 'revoked'});
    current.gate.close();
    this.notify();
  }

  listActive(): CliRuntimeOption[] {
    if (this.closed) return [];
    return [...this.active.values()]
      .sort((a, b) => a.name.localeCompare(b.name) || a.instanceId.localeCompare(b.instanceId))
      .map(entry => ({
        instanceId: entry.instanceId,
        packageId: entry.packageId,
        driverId: entry.driver.id,
        name: entry.name || entry.driver.name,
        description: entry.driver.description,
        ...(entry.driver.docsUrl ? {docsUrl: entry.driver.docsUrl} : {}),
        ...(entry.driver.defaultModel ? {defaultModel: entry.driver.defaultModel} : {}),
        ...(entry.driver.capabilities.reasoningEfforts ? {reasoningEfforts: [...entry.driver.capabilities.reasoningEfforts]} : {}),
        capabilities: {
          tools: entry.driver.capabilities.tools,
          images: entry.driver.capabilities.images,
          importWorkspace: entry.driver.capabilities.importWorkspace,
        },
      }));
  }

  resolve(instanceId: string): {readonly binding: CliRuntimeBinding; readonly gate: LaneConcurrencyGate} | undefined {
    if (this.closed) return undefined;
    const entry = this.active.get(instanceId);
    if (!entry || entry.controller.signal.aborted) return undefined;
    return {binding: entry.binding, gate: entry.gate};
  }

  async listModels(instanceId: string, signal?: AbortSignal): Promise<{items: CatalogModel[]}> {
    if (this.closed) throw new ModelCatalogError();
    const entry = this.active.get(instanceId);
    if (!entry || entry.controller.signal.aborted) throw new ModelCatalogError();
    if (!entry.driver.listModels) return {items: []};
    const combined = signal
      ? AbortSignal.any([signal, entry.controller.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)])
      : AbortSignal.any([entry.controller.signal, AbortSignal.timeout(CATALOG_TIMEOUT_MS)]);
    try {
      const models = await entry.driver.listModels(entry.configuration, combined);
      const items: CatalogModel[] = [];
      for (const model of models ?? []) {
        if (!model || typeof model.id !== 'string' || !model.id.trim() || model.id.length > 512) continue;
        if (items.some(existing => existing.id === model.id)) continue;
        items.push({
          id: model.id.trim(),
          name: typeof model.name === 'string' && model.name.trim() ? model.name.trim().slice(0, 512) : model.id.trim(),
          ...(Array.isArray(model.reasoningEfforts) && model.reasoningEfforts.length
            ? {reasoningEfforts: [...new Set(model.reasoningEfforts.filter((value): value is string => typeof value === 'string' && /^[a-z]{2,32}$/.test(value)))]}
            : {}),
          ...(typeof model.defaultReasoningEffort === 'string' && /^[a-z]{2,32}$/.test(model.defaultReasoningEffort)
            ? {defaultReasoningEffort: model.defaultReasoningEffort}
            : {}),
        });
      }
      return {items};
    } catch {
      throw new ModelCatalogError();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const instanceId of [...this.active.keys()]) {
      const current = this.active.get(instanceId);
      this.active.delete(instanceId);
      try { current?.disposeCordis?.(); } catch { /* ignore cleanup error */ }
      current?.controller.abort({kind: 'scope_stopped'});
      current?.gate.close();
    }
    this.listeners.clear();
  }
}
