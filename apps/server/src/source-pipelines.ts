import {deleteEvidenceLinksByOwner} from './evidence-links.js';
import { z } from 'zod';
import type { Context, Plugin } from '@deepseek-ai/cordis';
import type { SourceConnection, SourceItem } from '@mote/shared';
import {
  codingGroupCheckpoint,
  forgetCodingSource,
  hasCodingConversationData,
  ingestCodingBatch,
  registerCodingCatalog,
} from './coding-conversation.js';
import { forgetRetiredConversationRoots } from './conversation-retention.js';
import { StoreError, type EvidenceStore as Store } from './evidence-store.js';
import { ExecutionEngine } from './execution-engine.js';
import { IngestPipeline } from './ingest-pipeline.js';
import { MaterialMemoryWork, type MaterialMemoryRunner, type MemoryWorkCandidate } from './material-memory-work.js';
import type { MaterialStore } from './materials.js';
import { PluginEpochs, PluginResourceScope, type HostScope } from './runtime-scope.js';

export interface SourcePipeline {
  id: string;
  version: string;
  priority?: number;
  featureId?: string;
  /** Explicit protocol/source kinds only, never semantic classification. */
  sourceKinds: string[];
  storage: 'records' | 'conversation';
  index: 'none' | 'material';
  modelInput: 'material';
  /** Default named outputs for Memory recipes without their own requirements. */
  memoryDependencies?: string[];
  /** Historical model work requires an explicit user request. */
  reprocess?: 'deterministic' | 'manual';
}

export class SourcePipelineRegistry {
  private entries = new Map<string, SourcePipeline>();
  private admissions = new Map<string, boolean>();
  private revision = 0;
  readonly epochs: PluginEpochs;
  private declaredKinds = new Set<string>();
  constructor(scope?: HostScope) {
    this.epochs = new PluginEpochs(scope);
  }
  authorityEpoch(): number {
    return this.revision;
  }
  register(pipeline: SourcePipeline) {
    if (
      !/^[a-z0-9.-]+$/.test(pipeline.id) ||
      !pipeline.version ||
      this.entries.has(pipeline.id) ||
      !pipeline.sourceKinds.length ||
      pipeline.modelInput !== 'material' ||
      !['records', 'conversation'].includes(pipeline.storage) ||
      !['none', 'material'].includes(pipeline.index)
    ) {
      throw new Error('Invalid source pipeline');
    }
    if (
      [...this.entries.values()].some(
        p => (p.priority ?? 0) === (pipeline.priority ?? 0) && p.sourceKinds.some(kind => pipeline.sourceKinds.includes(kind)),
      )
    ) {
      throw new Error('Ambiguous source pipeline');
    }
    pipeline.sourceKinds.forEach(kind => this.declaredKinds.add(kind));
    const revoke = this.epochs.install(pipeline.id);
    this.entries.set(pipeline.id, pipeline);
    this.admissions.set(pipeline.id, true);
    this.revision++;
    return () => {
      revoke();
      if (this.entries.get(pipeline.id) === pipeline) {
        this.entries.delete(pipeline.id);
        this.admissions.delete(pipeline.id);
        this.revision++;
      }
    };
  }
  start(id: string) {
    if (this.entries.has(id)) {
      this.admissions.set(id, true);
      this.revision++;
    }
  }
  quiesce(id: string) {
    if (this.entries.has(id)) {
      this.admissions.set(id, false);
      this.revision++;
    }
  }
  accepting(id: string) {
    return this.admissions.get(id) === true;
  }
  declaredSourceKinds(){return [...this.declaredKinds];}
  declared(kind: string) {
    return this.declaredKinds.has(kind);
  }
  get(id: string) {
    return this.entries.get(id);
  }
  forKind(kind: string) {
    return [...this.entries.values()]
      .filter(p => p.sourceKinds.includes(kind))
      .sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))[0];
  }
  list() {
    return [...this.entries.values()].map(policy => ({ ...policy }));
  }
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    moteSourcePipelines: SourcePipelineRegistry;
  }
}

const configuration = z
  .object({
    pipelineId: z.string().regex(/^[a-z0-9.-]+$/).optional(),
    index: z.boolean().optional(),
    memoryDependencies: z
      .array(z.string().regex(/^[a-z0-9][a-z0-9._/-]*$/).max(128))
      .min(1)
      .max(16)
      .optional(),
    consumers: z
      .array(z.string().regex(/^[a-zA-Z0-9_.-]{1,100}$/))
      .max(32)
      .refine(values => new Set(values).size === values.length)
      .default([]),
    settleSeconds: z.number().int().min(0).max(86400).default(300),
  })
  .strict();

/** Coordinates source pipeline policy, per-source options, forgetting, and direct
 * Coding-session conversation ingest into the unified `IngestPipeline`. */
export class SourcePipelineRuntime {
  readonly registry: SourcePipelineRegistry;
  readonly context: Context;
  readonly pipeline: IngestPipeline;
  private readonly resources: PluginResourceScope;
  readonly engine: ExecutionEngine;
  private readonly ownsEngine: boolean;
  private closing?: Promise<void>;
  private stopped = false;
  private accepting = true;
  private initializing = true;
  readonly memoryWork: MaterialMemoryWork;
  readonly ready: Promise<void>;
  private productConsumer?: { observeProducts: (ref: string, bindingIds: readonly string[]) => void|Promise<void> };
  private memoryCandidateAllowed?: (candidate: MemoryWorkCandidate) => boolean|Promise<boolean>;

  constructor(
    readonly store: Store,
    readonly materials: MaterialStore,
    plugins: Plugin[] = [],
    scope: HostScope,
    executor?: ExecutionEngine,
    memoryWork?: MaterialMemoryWork,
    _handlers?: Pick<ExecutionEngine, 'register'>,
  ) {
    scope.assertCurrent();
    this.resources = new PluginResourceScope(undefined, 'Source pipeline plugin scope disposal failed');
    this.registry = new SourcePipelineRegistry(scope);
    this.pipeline = new IngestPipeline(store.db);
    scope.defer(() => this.resources.close());
    this.engine = executor ?? new ExecutionEngine(store);
    this.ownsEngine = !executor;
    materials.bindIndexEngine(this.engine);

    const services = scope.cordis.plugin((context: Context) => {
      context.provide('moteSourcePipelines', this.registry);
    });
    this.context = services.ctx;
    this.resources.retire(() => services.dispose());
    this.memoryWork = memoryWork ?? new MaterialMemoryWork(store, materials);

    // Register the built-in Coding conversation pipeline backed directly by `IngestPipeline`.
    const unregisterCatalog = registerCodingCatalog(materials.catalog.registry);
    const unregisterCoding = this.registry.register({
      id: 'mote.coding',
      featureId: 'mote.coding',
      version: '10',
      reprocess: 'manual',
      sourceKinds: ['coding-agent'],
      storage: 'conversation',
      index: 'material',
      modelInput: 'material',
      memoryDependencies: ['conversation'],
    });
    this.resources.defer(() => {
      unregisterCoding();
      unregisterCatalog();
    });

    const install = async (plugin: Plugin) => {
      const raw = plugin as { name?: string; inject?: unknown; apply?: (...args: unknown[]) => unknown };
      const applyFn = typeof plugin === 'function' ? plugin : raw.apply!;
      const wrapped = {
        ...(typeof plugin === 'object' && plugin ? raw : {}),
        inject: Array.isArray(raw.inject) ? raw.inject.filter(k => k !== 'moteMaterialCatalog') : raw.inject,
        apply: (c: Context, cfg: unknown) =>
          Reflect.apply(applyFn, plugin, [
            Object.create(c, { moteMaterialCatalog: { value: materials.catalog.registry, enumerable: true } }),
            cfg,
          ]),
      } as Plugin;
      const fiber = this.context.plugin(wrapped);
      this.resources.defer(() => fiber.dispose());
      await this.resources.join(
        (async () => {
          try {
            await fiber;
          } catch (error) {
            try {
              await fiber.dispose();
            } catch (cleanup) {
              throw new AggregateError([error, cleanup], 'Source pipeline plugin initialization and disposal failed', {
                cause: error,
              });
            }
            throw error;
          }
        })(),
      );
    };

    this.ready = (async () => {
      try {
        await services;
        for (const plugin of plugins) await install(plugin);
      } finally {
        this.initializing = false;
      }
    })();
  }

  setProductConsumer(consumer: { observeProducts: (ref: string, bindingIds: readonly string[]) => void|Promise<void> }) {
    this.productConsumer = consumer;
  }

  setMemoryCandidateAllowed(allowCandidate?: (candidate: MemoryWorkCandidate) => boolean|Promise<boolean>) {
    this.memoryCandidateAllowed = allowCandidate;
  }

  private pauseSource?: (sourceId:string)=>Promise<unknown>;
  bindSourcePause(pause:(sourceId:string)=>Promise<unknown>) { this.pauseSource=pause; }

  private assertAccepting() {
    if (!this.accepting || this.stopped || this.initializing) {
      throw new StoreError('Source pipeline unavailable', 409);
    }
  }

  isAccepting(): boolean {
    return this.accepting && !this.stopped && !this.initializing;
  }

  authorityEpoch(): string {
    return `${this.registry.authorityEpoch()}:${Number(this.accepting)}:${Number(this.stopped)}:${Number(this.initializing)}`;
  }

  start() {
    if (this.stopped) throw new StoreError('Source pipeline unavailable', 409);
    this.accepting = true;
  }

  quiesce() {
    this.accepting = false;
  }

  async groupCheckpoint(sourceId: string, group: string): Promise<string> {
    return await codingGroupCheckpoint(this.store.db, sourceId, group);
  }

  private async configJson(sourceId: string): Promise<string | null> {
    return (
      (
        await this.store.db.get("SELECT metadata_json::text AS json FROM connector_sync_state WHERE id=$1 AND kind='source_pipeline_config'",[`sp_cfg:${sourceId}`]) as { json: string } | undefined
      )?.json ?? null
    );
  }

  private async binding(sourceId: string): Promise<{ pipeline_id: string; storage: string | null } | undefined> {
    const row = await this.store.db.get("SELECT revision AS pipeline_id,content_text AS storage FROM connector_sync_state WHERE id=$1 AND kind='source_pipeline_binding'",[`sp_bind:${sourceId}`]) as { pipeline_id: string; storage: string } | undefined;
    if (!row) return undefined;
    // Legacy `archive` bindings for `mote.coding` map seamlessly to `conversation`.
    const storage = row.pipeline_id === 'mote.coding' && row.storage === 'archive' ? 'conversation' : row.storage || null;
    return { pipeline_id: row.pipeline_id, storage };
  }

  async select(source: SourceConnection): Promise<SourcePipeline | undefined> {
    this.assertAccepting();
    const pipeline = await this.selected(source);
    this.assertAccepting();
    if (pipeline && !this.registry.accepting(pipeline.id)) {
      throw new StoreError('Source pipeline unavailable', 409);
    }
    return pipeline;
  }

  async selectionForRead(source: SourceConnection): Promise<SourcePipeline | undefined> {
    return await this.selected(source);
  }

  private async selected(source: SourceConnection): Promise<SourcePipeline | undefined> {
    if (this.stopped) throw new StoreError('Source pipeline unavailable', 409);
    const binding = await this.binding(source.id);
    const pipeline = binding ? this.registry.get(String(binding.pipeline_id)) : this.registry.forKind(source.kind);
    if (binding && !pipeline) throw new StoreError('Source pipeline unavailable', 409);
    if (pipeline && !pipeline.sourceKinds.includes(source.kind)) {
      throw new StoreError('Source pipeline kind mismatch', 409);
    }
    if (pipeline) {
      if (binding && !binding.storage) throw new StoreError('Source binding requires storage semantics', 409);
      if (binding && binding.storage !== pipeline.storage) {
        throw new StoreError('Changing physical storage requires a fresh source identity', 409);
      }
    }
    if (!pipeline && this.registry.declared(source.kind)) {
      throw new StoreError('Source pipeline unavailable', 409);
    }
    return pipeline;
  }

  async receiveAsync(source: SourceConnection, items: SourceItem[], validate: () => unknown) {
    return await this.receive(source, items, validate);
  }

  async receive(source: SourceConnection, items: SourceItem[], validate: () => unknown) {
    const epoch=this.authorityEpoch();
    const pipeline = await this.select(source);
    if (!pipeline || pipeline.storage !== 'conversation') return undefined;
    return await this.store.db.transaction(async db=>{
      const current=await db.get<{enabled:boolean;kind:string}>('SELECT enabled,kind FROM sources WHERE id=$1 FOR UPDATE',[source.id]);
      if(!current?.enabled||current.kind!==source.kind)throw new StoreError('Source is paused or changed',409);
      await validate();
      if (await this.select(source) !== pipeline) throw new StoreError('Source pipeline changed', 409);
      const opts = await this.storedOptions(source.id);
      const result = await ingestCodingBatch(this.store.db, this.pipeline, this.materials, this.memoryWork, source, items, {
        index: opts.index ?? pipeline.index === 'material',
        memoryDependencies: opts.memoryDependencies ?? pipeline.memoryDependencies ?? ['conversation'],
        settleSeconds: opts.settleSeconds,
        consumers: opts.consumers,
        onProducts: async (ref, bindings) => await this.productConsumer?.observeProducts(ref, bindings),
      });
      await db.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text)
        VALUES($1,$2,'source_pipeline_binding',$3,$4) ON CONFLICT(id) DO NOTHING`,
        ['sp_bind:'+source.id,source.id,pipeline.id,pipeline.storage]);
      await validate();
      if(await this.select(source)!==pipeline||epoch!==this.authorityEpoch())throw new StoreError('Source pipeline changed',409);
      return result;
    });
  }

  async tick(_limit = 10) {
    if (this.stopped || !this.accepting || this.initializing) return 0;
    await this.materials.index?.tick();
    return 0;
  }

  async drainPipeline(_id: string) {
    if (this.stopped || !this.accepting) return;
    await this.materials.index?.tick();
  }

  private async storedOptions(sourceId: string) {
    const json = await this.configJson(sourceId);
    return configuration.parse(json ? JSON.parse(json) : {});
  }

  async options(sourceId: string) {
    return await this.storedOptions(sourceId);
  }

  async configure(sourceId: string, input: unknown) {
    this.assertAccepting();
    const value = configuration.parse(input);
    const nowIso = new Date().toISOString();
    return await this.store.db.transaction(async db=>{
      const sourceRow = await db.get("SELECT config_json::text AS json FROM sources WHERE id=$1 AND config_json->>'id' IS NOT NULL FOR UPDATE",[sourceId]) as { json: string } | undefined;
      const source = sourceRow ? (JSON.parse(sourceRow.json) as SourceConnection) : undefined;
      let selected: SourcePipeline | undefined;
      if (value.pipelineId) {
        if (!source) throw new StoreError('Source not found', 404);
        selected = this.registry.get(value.pipelineId);
        if (!selected || !selected.sourceKinds.includes(source.kind)) {
          throw new StoreError('Pipeline unavailable for source kind', 409);
        }
        const binding = await this.binding(sourceId);
        const storage =
          binding?.storage ??
          (binding ? this.registry.get(String(binding.pipeline_id))?.storage : this.registry.forKind(source.kind)?.storage);
        if (binding && !storage) throw new StoreError('Previous storage contract is unavailable; reconnect this source', 409);
        if (storage && storage !== selected.storage) {
          throw new StoreError('Changing physical storage requires a fresh source identity', 409);
        }
        if (!this.registry.accepting(selected.id)) throw new StoreError('Source pipeline unavailable', 409);
        await db.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
           VALUES($1,$2,'source_pipeline_binding',$3,$4,'{}',true,$5,$6)
           ON CONFLICT(id) DO UPDATE SET revision=excluded.revision,content_text=excluded.content_text,updated_at=excluded.updated_at`,[`sp_bind:${sourceId}`,sourceId,selected.id,selected.storage,nowIso,nowIso]);
      } else if (source) {
        selected = await this.select(source);
      }
      await db.run(`INSERT INTO connector_sync_state(id,item_id,kind,revision,content_text,metadata_json,current,created_at,updated_at)
         VALUES($1,$2,'source_pipeline_config','1','',$3,true,$4,$5)
         ON CONFLICT(id) DO UPDATE SET metadata_json=excluded.metadata_json,updated_at=excluded.updated_at`,[`sp_cfg:${sourceId}`,sourceId,JSON.stringify(value),nowIso,nowIso]);
      this.assertAccepting();
      if(selected&&!this.registry.accepting(selected.id))throw new StoreError('Source pipeline unavailable',409);
      return await this.options(sourceId);
    });
  }

  async memoryAllowed(sourceId: string): Promise<boolean> {
    if (this.stopped || this.initializing) return false;
    try {
      const binding = await this.binding(sourceId);
      if (!binding || binding.storage !== 'conversation') return true;
      const row = await this.store.db.get("SELECT config_json::text AS json FROM sources WHERE id=$1 AND config_json->>'id' IS NOT NULL",[sourceId]) as { json: string } | undefined;
      if(!row)return false;
      const source=JSON.parse(row.json) as SourceConnection;
      return source.enabled&&(await this.selected(source))?.storage==='conversation';
    } catch {
      return false;
    }
  }

  async drainMemory(pipeline: MaterialMemoryRunner, enabled: boolean, _limit = 64) {
    if (!this.accepting || this.stopped || this.initializing) return Promise.resolve(0);
    return await this.memoryWork.drainBounded(
      pipeline,
      enabled,
      64,
      async id => {
        const material = await this.materials.get(id);
        return Boolean(this.accepting && !this.stopped && !this.initializing && material && await this.memoryAllowed(material.origin.sourceId));
      },
      this.memoryCandidateAllowed,
    );
  }

  async forget(sourceId:string) {
    this.assertAccepting();
    const pause=this.pauseSource;
    if(!pause)throw new StoreError('Source control is unavailable',503);
    await this.store.db.transaction(async tx=>{
      await tx.get('SELECT id FROM sources WHERE id=$1 FOR UPDATE',[sourceId]);
      if(!await this.binding(sourceId)&&!await hasCodingConversationData(this.store.db,sourceId)){
        throw new StoreError('Source has no pipeline',409);
      }
      await pause(sourceId);
      await forgetRetiredConversationRoots(this.store,{sourceId});
      await this.store.revokeReleasedMemory({sourceId});
      const deleted=await tx.all<{id:string}>(`DELETE FROM memory_deletions WHERE id IN (
          SELECT d.owner_id FROM evidence_links d
          LEFT JOIN items c ON c.id=d.target_id AND c.fingerprint IS NOT NULL AND c.deleted_at IS NULL
          LEFT JOIN material_state e ON e.id='me:'||d.target_id AND e.kind='material_evidence'
          LEFT JOIN material_state m ON m.id='mh:'||e.item_id AND m.kind='material_head'
          WHERE d.owner_type='memory_deletion' AND d.target_type='item'
            AND (c.payload_json#>>'{provenance,sourceId}'=$1 OR m.content_text=$1))
          OR (json->'derivationSourceIds') ? $1 RETURNING id`,[sourceId]);
      await deleteEvidenceLinksByOwner(tx,'memory_deletion',deleted.map(row=>row.id));
      const heads=await tx.all<{id:string}>("SELECT item_id AS id FROM material_state WHERE kind='material_head' AND content_text=$1 ORDER BY item_id",[sourceId]);
      for(const {id} of heads){
        await this.memoryWork.withdraw(id);
        await this.materials.forget(id);
      }
      await this.memoryWork.inputs.forgetSource(sourceId);
      await tx.run("DELETE FROM pipeline_work_queue WHERE kind='source_pipeline_work' AND item_id=$1",[sourceId]);
      await tx.run("DELETE FROM connector_sync_state WHERE kind IN ('source_pipeline_binding','source_archive_version') AND item_id=$1",[sourceId]);
      await forgetCodingSource(this.store.db,sourceId);
      this.assertAccepting();
      await this.store.invalidation.onItemsForgotten({sourceId});
    });
    return {erased:true,sourcePaused:true};
  }

  status() {
    return { pipelines: this.registry.list(), work: [] };
  }

  close() {
    if (this.closing) return this.closing;
    this.stopped = true;
    this.accepting = false;
    let resolve!: () => void;
    let reject!: (error: unknown) => void;
    this.closing = new Promise<void>((done, failed) => {
      resolve = done;
      reject = failed;
    });
    let resources: Promise<void> | undefined;
    if (this.initializing) {
      try {
        resources = Promise.resolve(this.resources.close());
      } catch (error) {
        resources = Promise.reject(error);
      }
      void resources.catch(() => {});
    }
    void (async () => {
      const errors: unknown[] = [];
      await this.ready.catch(() => {});
      try {
        if (this.ownsEngine) await this.engine.close();
      } catch (error) {
        errors.push(error);
      }
      try {
        await (resources ?? this.resources.close());
      } catch (error) {
        errors.push(error);
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length) throw new AggregateError(errors, 'Source pipeline disposal failed', { cause: errors[0] });
    })().then(resolve, reject);
    return this.closing;
  }
}
