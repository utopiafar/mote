import type {SourceUploadObserver} from './sync-history';
import {ensureStorageFormat,DESKTOP_STORAGE_VERSION} from './storage-format';
import { connectionToken, requireConnectionToken, sourceConnectionBinding, type LoginSettings } from './login-session';
import {sourceStatusView} from './ipc/capability-publisher';
import { meteredBody } from './upload-meter';
import { moteText, statusMessage } from '@mote/shared/i18n';
import { type EventJournal, failureCode, safeErrorName, httpFailure, TransportFailure } from './support';
import { randomUUID } from 'node:crypto';
import { join, basename, isAbsolute, dirname } from 'node:path';
import { stat,readdir,rm } from 'node:fs/promises';
import {sourceScope} from './source-scope';
import { atomicSourceJson, sourceHash, SourceSync, type PendingSourceSummary } from './source-sync';
import { readLocalContent } from './local-content';
import { codingRoot, getCodingDriver, type CodingProvider } from './coding-agents';
import { calendarHelper, CalendarPermissionError, decodeCalendarChoices } from './source-calendar';
import { normalizeSourceOptions, redactSourceText, sourcePolicySignature, type FileScanDegraded, type SourceStatus, type LocalSource, type CalendarChoice, type SourceDefinition, type SourceOptions, type SourceRequest } from './source-types';
import { builtInSourceAdapters, type SourceAdapterRegistry } from './source-adapters';
import type { Config } from './contracts';
import { readResponseText } from './response-body';
import { ConnectionBindingStore } from './connection-binding';
import { decideSync } from './sync-policy';
import { FileWatcher, type FileWatchEvent } from './file-watcher';
import {INGRESS_VERSION_HEADERS} from './ingress-protocol';
import {SourceContextOutbox,type SourceContextState} from './source-context-outbox';
import {openRegisteredFile,type LocalFileLocator} from './source-file-open';
export const captureContextChannels=['screen','structured','activity','notifications'] as const;
import type { CaptureContextChannel } from './contracts/sources';
export type { CaptureContextChannel } from './contracts/sources';
export function captureContextIdentity(deviceId:string,channel:CaptureContextChannel):string {
  const prefixes={screen:'screen',structured:'ui-page',activity:'activity',notifications:'notification'};
  if(!captureContextChannels.includes(channel))throw Error('Invalid capture context channel');
  return prefixes[channel]+':'+sourceHash(JSON.stringify(deviceId));
}
type SourceConnection = LoginSettings & Pick<Config, 'serverUrl' | 'token' | 'deviceId'> & Partial<Pick<Config, 'syncPaused' | 'syncMode' | 'syncIntervalMinutes' | 'syncBatchSize'>>;
export function sourceDefinition(source: LocalSource): SourceDefinition {
  const { id, name, kind, deviceId, platform, retention, enabled, initialSync } = source;
  return { id, name: redactSourceText(name, source.redactLiterals).slice(0, 200) || moteText("本地来源"), kind, deviceId, platform, retention, enabled, initialSync };
}
export function sourcePolicy(options: SourceOptions): string { return sourceHash(sourcePolicySignature(options)); }
const rootDegraded=(reason:FileScanDegraded|undefined)=>reason==='root_unavailable'||reason==='root_changed';
const degradedMessage=(reason:FileScanDegraded|undefined)=>rootDegraded(reason)?moteText("来源目录不可用。保留本机清单，暂停判断删除。"):moteText("已同步可读取项；扫描不完整，未判断删除");
export class LocalSourceManager {
  private sources: LocalSource[] = [];
  private metadataDirty = new Set<string>();
  private metadataDirtyAt?: string;
  private states = new Map<string, SourceStatus>();
  private connectionEpoch=0;
  get connectionGeneration(){return this.connectionEpoch;}
  private engines = new Map<string, SourceSync>();
  private task?: Promise<void>;
  private uploadTask?:Promise<void>;
  private uploadController?:AbortController;
  private taskForced = false;
  private forceRequested = false;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  private readonly watcher: FileWatcher;
  private sourceSetup?: { ready: Promise<void>; force: boolean };
  private readonly dirtySources = new Set<string>();
  private readonly dirtyPathVersions = new Map<string, Map<string, number>>();
  private readonly sourceWakeVersions = new Map<string, number>();
  private rerunRequested = false;
  private stopped = false;
  private connectionHeld = false;
  private choices: CalendarChoice[] = [];
  private permissionController?: AbortController;
  private permissionTask?: Promise<CalendarChoice[]>;
  private binding: string;
  private contexts!: SourceContextOutbox;
  private contextController?:AbortController;
  private contextTask?:Promise<SourceContextState>;
  readonly nodeBinding: ConnectionBindingStore;
  private readable = new Set<string>();
  private readonly adapters: SourceAdapterRegistry;
  constructor(private directory: string, private connection: SourceConnection, private helperPath: string, private managedUploads = false, private events?: EventJournal, adapters?: SourceAdapterRegistry,private recordedActivity?:()=>{pending:number;inFlight:boolean}) { this.adapters = adapters ?? builtInSourceAdapters(); this.binding = this.connectionBinding(); this.nodeBinding = new ConnectionBindingStore(join(directory, 'connection-binding.json')); this.watcher = new FileWatcher(event => this.onFileWatchEvent(event)); }
  private connectionBinding(): string { return sourceConnectionBinding(this.connection); }
  async initialize(): Promise<void> {
    await ensureStorageFormat(this.directory,['sources.json','nodes','access-markers','ingress-v2.json']);
    try {
      const saved = JSON.parse((await readLocalContent(join(this.directory, 'sources.json'))).toString('utf8')) as { version: number; sources: LocalSource[]; metadataDirty: string[]; metadataDirtyAt?: string };
      if (saved.version !== DESKTOP_STORAGE_VERSION || !Array.isArray(saved.sources)) throw new Error(moteText("本地来源配置无效"));
      this.sources = saved.sources.map(s => {
        if (!/^local-[a-f0-9-]{36}$/.test(s.id) || typeof s.name !== 'string' || s.name.length > 200 || typeof s.enabled !== 'boolean' || typeof s.kind !== 'string') throw new Error(moteText("本地来源配置无效"));
        const normalized = { ...s, ...normalizeSourceOptions(s), deviceId: this.connection.deviceId };
        this.adapters.get(normalized.kind).validateConfiguration(normalized);
        return normalized;
      });
      this.metadataDirty = new Set(saved.metadataDirty || []);
      if (this.metadataDirty.size) this.metadataDirtyAt = saved.metadataDirtyAt ?? (await stat(join(this.directory, 'sources.json'))).mtime.toISOString();
    } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    await this.nodeBinding.initialize(this.connection, this.sources.length > 0);
    this.contexts=this.contextOutbox(this.binding,this.connection.deviceId);await this.contexts.initialize();
    for(const source of this.sources)if(this.contexts.pending(source.id))this.markMetadataDirty(source.id);
    // Include paused sources when guarding a node change: they can still own durable pending bodies.
    for (const source of this.sources) { const engine = new SourceSync(join(this.directory, 'nodes', this.binding, source.id + '.json')); await engine.initialize();await engine.ensurePolicy(sourcePolicy(source),sourceScope(source)); this.engines.set(source.id, engine); if(source.syncContinuously===false){const completed=engine.oneTimeCompletedAt(sourcePolicy(source));if(completed)source.importCompletedAt=completed;} }
    await this.refreshAndSync();
    if (this.stopped) return;
    this.timer = setInterval(() => { if (!this.sourceSetup) void this.refreshAndSync(); }, 5000); this.timer.unref();
  }
  private contextOutbox(binding:string,deviceId:string):SourceContextOutbox {
    return new SourceContextOutbox(join(this.directory,'nodes',binding,'contexts.json'),id=>{
      const channel=captureContextChannels.find(channel=>captureContextIdentity(deviceId,channel)===id);
      return channel?'/api/devices/'+encodeURIComponent(deviceId)+'/capture-context/'+channel:'/api/sources/'+encodeURIComponent(id)+'/context';
    });
  }
  private captureContextIds():string[]{return captureContextChannels.map(channel=>captureContextIdentity(this.connection.deviceId,channel));}
  captureContext(channel:CaptureContextChannel):Promise<SourceContextState>{return this.readContext(captureContextIdentity(this.connection.deviceId,channel));}
  saveCaptureContext(channel:CaptureContextChannel,input:unknown):Promise<SourceContextState>{return this.saveContext(captureContextIdentity(this.connection.deviceId,channel),input);}
  status(): SourceStatus[] { return this.sources.map<SourceStatus>(source => ({ state: source.enabled ? 'idle' : 'paused', message: source.enabled ? moteText("等待首次同步") : moteText("本机已暂停"), pending: 0, items: 0, skipped: 0, ...this.states.get(source.id), ...this.engines.get(source.id)?.status(), source: structuredClone(source), context:this.contexts?.get(source.id), ...(!source.enabled ? { state: 'paused' as const, message: moteText("本机已暂停") } : {}) })).map(row => ({...row, message: statusMessage(row.blocked?moteText("本机待处理 {0} 项",row.blocked):row.message), facts:sourceStatusView(row,Boolean(this.connection.serverUrl&&connectionToken(this.connection)))})); }
  pendingContent(): {source:LocalSource;item:import('./source-types').SourceItem;key:string}[] { return this.sources.flatMap(source => this.engines.get(source.id)?.pendingContent().map(item => ({source:structuredClone(source),item,key:sourceHash(`${item.externalId}\0${item.revision}`)})) ?? []); }
  /** Call-scoped projections never expose the mutable source configuration or original bodies. */
  pendingContentSummaries(): readonly Readonly<{sourceId:string;sourceKind:LocalSource['kind'];sourceName:string;item:PendingSourceSummary;key:string}>[] {
    return this.sources.flatMap(source=>this.engines.get(source.id)?.pendingSummaries().map(item=>({sourceId:source.id,sourceKind:source.kind,sourceName:source.name,item,key:sourceHash(`${item.externalId}\0${item.revision}`)}))??[]);
  }
  async sourceContext(id:string):Promise<SourceContextState>{
    if(!this.sources.some(source=>source.id===id))throw Error(moteText('来源不存在'));
    return this.readContext(id);
  }
  private async readContext(id:string):Promise<SourceContextState>{
    if(this.stopped||this.connectionHeld)throw Error(moteText('操作未完成。检查权限和配置后重试。'));
    if(this.contextTask)await this.contextTask.catch(()=>{});
    const controller=new AbortController();this.contextController=controller;
    const task=this.contextTask=this.contexts.read(id,this.request(controller.signal),controller.signal);
    try{return await task;}finally{if(this.contextTask===task)this.contextTask=undefined;if(this.contextController===controller)this.contextController=undefined;}
  }
  async saveSourceContext(id:string,input:unknown):Promise<SourceContextState>{
    if(!this.sources.some(source=>source.id===id))throw Error(moteText('来源不存在'));
    return this.saveContext(id,input);
  }
  private async saveContext(id:string,input:unknown):Promise<SourceContextState>{
    if(this.stopped||this.connectionHeld)throw Error(moteText('操作未完成。检查权限和配置后重试。'));
    await this.interrupt();
    this.markMetadataDirty(id);
    const task=this.contextTask=this.contexts.stage(id,input);
    try{const state=await task;await this.persist();void this.sync(true);return state;}finally{if(this.contextTask===task)this.contextTask=undefined;}
  }
  pendingForHistory(sourceId: string, versionKey: string): import('./source-types').SourceItem | undefined { return this.engines.get(sourceId)?.pendingForHistory(versionKey); }
  /** Product host adapter; a query tool never receives this method or a local path. */
  openFileOriginal(locator:LocalFileLocator):AsyncGenerator<Buffer>{
    const select=()=>{
      if(this.stopped||this.connectionHeld||!this.nodeBinding.matches(this.connection))return;
      const source=this.sources.find(value=>value.id===locator.sourceId),checkpoint=source&&this.engines.get(locator.sourceId)?.fileOpenCheckpoint(locator.externalId,locator.revision,sourcePolicy(source));
      return source&&checkpoint?{source:structuredClone(source),checkpoint}:undefined;
    };
    const authorize=async()=>{
      if(!select())throw Error('File authorization changed');
    };
    return openRegisteredFile(locator,select,authorize);
  }
  connectionActivity(): { pending: number; inFlight: boolean } { const recorded=this.recordedActivity?.();return { pending: (recorded?.pending??0)+[...this.engines.values()].reduce((sum, engine) => sum + engine.status().pending+engine.status().blocked, 0)+this.sources.filter(source=>this.contexts?.pending(source.id)).length+this.captureContextIds().filter(id=>this.contexts?.pending(id)).length, inFlight: Boolean(recorded?.inFlight||this.task || this.uploadTask || this.permissionTask || this.contextTask) }; }
  async holdConnection(): Promise<() => void> {
    this.connectionEpoch++;
    if (this.connectionHeld || this.permissionTask) throw new Error(moteText("本地来源授权尚未结束，稍后重试连接"));
    this.connectionHeld = true;
    try { await this.interrupt(); return () => { this.connectionHeld = false; }; }
    catch (error) { this.connectionHeld = false; throw error; }
  }
  async prepareReauthorization(connection: Pick<Config, 'serverUrl' | 'token' | 'deviceId'>): Promise<void> {
    if (!this.connectionHeld || this.task || this.uploadTask || this.permissionTask || connection.serverUrl !== this.connection.serverUrl || connection.deviceId !== this.connection.deviceId) throw new Error(moteText("仅允许已暂停同步的同一节点、同一设备重新授权"));
    const binding = sourceConnectionBinding(connection);
    if (binding === this.binding) return;
    for (const [id, engine] of this.engines) await engine.checkpointTo(join(this.directory, 'nodes', binding, id + '.json'));
    await this.contexts.checkpointTo(join(this.directory,'nodes',binding,'contexts.json'));
    await this.nodeBinding.commit(connection, (this.connectionActivity().pending > 0), false, true);
  }
  async prepareInitialConnection(connection: SourceConnection): Promise<void> {
    if (!this.connectionHeld || !this.nodeBinding.unbound() || this.task || this.uploadTask || this.permissionTask || connection.deviceId !== this.connection.deviceId) throw new Error(moteText("仅允许为未绑定的本地来源确认首次连接"));
    const binding = sourceConnectionBinding(connection);
    for (const [id, engine] of this.engines) await engine.checkpointTo(join(this.directory, 'nodes', binding, id + '.json'));
    await this.contexts.checkpointTo(join(this.directory,'nodes',binding,'contexts.json'));
  }
  pendingStats(): { pendingRecords: number; eligibleRecords: number; heldRecords: number; oldestPendingAt?: string; oldestEligibleAt?: string; hasUpdates: boolean; pendingUpdates: number; eligibleUpdates: number; heldUpdates: number; oldestUpdateAt?: string; heldReason?: string } {
    const rows = this.sources.map(source => ({ source, status: this.engines.get(source.id)?.status(), eligible: source.enabled && this.readable.has(source.id) && this.states.get(source.id)?.state !== 'paused' }));
    const pendingRecords = rows.reduce((sum, row) => sum + (row.status?.pending ?? 0) + (row.status?.blocked ?? 0), 0);
    const eligibleRecords = rows.filter(row => row.eligible).reduce((sum, row) => sum + (row.status?.pending ?? 0), 0);
    const captureUpdates=this.captureContextIds().filter(id=>this.contexts.pending(id)).length;
    const pendingUpdates = captureUpdates+rows.filter(row => row.source.enabled && (this.metadataDirty.has(row.source.id)||this.contexts.pending(row.source.id))).length;
    const eligibleUpdates = captureUpdates+rows.filter(row => row.eligible && (this.metadataDirty.has(row.source.id)||this.contexts.pending(row.source.id))).length;
    const held = rows.find(row => !row.eligible && ((row.status?.pending ?? 0) > 0 || (row.source.enabled && (this.metadataDirty.has(row.source.id)||this.contexts.pending(row.source.id)))));
    const heldReason = rows.some(row=>row.status?.blocked)?moteText("本机待处理 {0} 项",rows.reduce((sum,row)=>sum+(row.status?.blocked??0),0)):held ? !held.source.enabled ? moteText("本地来源已暂停，待传版本保留在本机") : this.states.get(held.source.id)?.state === 'paused' ? moteText("中央已暂停来源，待传版本保留在本机") : moteText("等待来源权限或恢复可读取状态，待传版本保留在本机") : undefined;
    const oldestPendingAt = rows.flatMap(row => row.status?.oldestPendingAt ? [row.status.oldestPendingAt] : []).sort()[0];
    const oldestEligibleAt = rows.filter(row => row.eligible).flatMap(row => row.status?.oldestPendingAt ? [row.status.oldestPendingAt] : []).sort()[0];
    return { pendingRecords, eligibleRecords, heldRecords: pendingRecords - eligibleRecords, oldestPendingAt, oldestEligibleAt, pendingUpdates, eligibleUpdates, heldUpdates: pendingUpdates - eligibleUpdates, hasUpdates: pendingUpdates > 0, oldestUpdateAt: eligibleUpdates ? this.metadataDirtyAt : undefined, heldReason };
  }
  async authorizeCalendar(): Promise<CalendarChoice[]> {
    if (this.permissionTask) return this.permissionTask;
    if (this.stopped) throw new Error(moteText("应用正在退出"));
    const controller = new AbortController(); this.permissionController = controller;
    this.permissionTask = calendarHelper(this.helperPath, 'calendar-permission', undefined, controller.signal).then(raw => { this.choices = decodeCalendarChoices(raw); return structuredClone(this.choices); }).finally(() => { this.permissionTask = undefined; this.permissionController = undefined; });
    return this.permissionTask;
  }
  async addCalendar(id: string, input: unknown): Promise<string> {
    const calendar = this.choices.find(c => c.id === id);
    if (!calendar) throw new Error(moteText("先连接日历，再从已授权列表中选择"));
    return this.add({ calendarId: calendar.id, name: calendar.title.slice(0, 200) || moteText("本地日历"), kind: 'local-calendar' }, input);
  }
  async addFiles(path: string, input: unknown): Promise<string> { return this.add({ path, name: basename(path).slice(0, 200) || moteText("本地文件"), kind: 'local-files' }, input); }
  async addCodingAgent(provider: CodingProvider, input: unknown): Promise<string> {
    const driver = getCodingDriver(provider);
    return this.add({ path: codingRoot(provider), name: driver.name, kind: 'coding-agent', agent: provider }, { ...normalizeSourceOptions(input), trackDeletions: false });
  }
  /** Platform integrations can add a registered source without changing the manager's dispatch. */
  async addAdapterSource(fields: Pick<LocalSource, 'name' | 'kind'> & Partial<LocalSource>, input: unknown): Promise<string> { return this.add(fields, input); }
  private async add(fields: Pick<LocalSource, 'name' | 'kind'> & Partial<LocalSource>, input: unknown): Promise<string> {
    const {description,...options} = normalizeSourceOptions(input);
    if(!this.adapters.get(fields.kind).allowsArchive&&options.retention==='archive')options.retention='snapshot';
    // Existing built-ins have a concrete platform identity. An adapter with
    // neither field may represent several separately configured accounts.
    if (this.sources.some(s => s.kind === fields.kind && (
      typeof fields.path === 'string' ? s.path === fields.path :
      typeof fields.calendarId === 'string' ? s.calendarId === fields.calendarId : false
    ))) throw new Error(moteText("此来源已连接，在列表中修改"));
    const source: LocalSource = { ...fields, ...options, id: 'local-' + randomUUID(), deviceId: this.connection.deviceId, platform: 'macos', enabled: true } as LocalSource;
    this.adapters.get(source.kind).validateConfiguration(source);
    await this.refreshAndSync(async () => {
      if (description) await this.contexts.stage(source.id, {expectedVersion: 0, description});
      this.sources.push(source); this.markMetadataDirty(source.id);
      await this.persist();
    });
    return source.id;
  }
  async update(id: string, input: unknown): Promise<void> {
    const source = this.sources.find(s => s.id === id); if (!source) throw new Error(moteText("来源不存在"));
    const value = input as SourceOptions & { enabled: boolean };
    const {description:_initialDescription,...options} = normalizeSourceOptions(value);if(!this.adapters.get(source.kind).allowsArchive&&options.retention==='archive')options.retention='snapshot'; if (typeof value.enabled !== 'boolean') throw new Error(moteText("启停选项无效"));
    this.adapters.get(source.kind).validateConfiguration({ ...source, ...options, enabled: value.enabled });
    await this.refreshAndSync(async () => {
      if (sourcePolicy(source) !== sourcePolicy(options) || options.syncContinuously) delete source.importCompletedAt;
      if (options.syncContinuously) await this.engines.get(id)?.resetOneTimeCompletion();
      Object.assign(source, options, { enabled: value.enabled }); this.markMetadataDirty(id); this.states.delete(id);
      await this.persist();
      await this.engines.get(id)?.ensurePolicy(sourcePolicy(source), sourceScope(source));
    });
  }
  async setSyncPaused(paused:boolean):Promise<void> {
    this.connection={...this.connection,syncPaused:paused};
    if(paused){this.uploadController?.abort();await this.uploadTask?.catch(()=>{});}
  }
  async changeConnection(connection: SourceConnection): Promise<void> {
    this.connectionEpoch++;
    await this.interrupt();
    const binding = sourceConnectionBinding(connection);
    const switchingBucket = binding !== this.binding;
    // Logout suspends authorization, while the durable queue retains its original owner.
    const retainingBinding = connection.authSignedOut === true && !connection.token && !switchingBucket && connection.serverUrl === this.connection.serverUrl;
    if ((!switchingBucket || (connection.authSignedOut && !connection.token)) && !retainingBinding) this.nodeBinding.assertChange(connection, (this.connectionActivity().pending > 0));
    if (switchingBucket) {
      const dirty = new Set(this.sources.map(s => s.id));
      // Persist before mutating the connection so an I/O failure can retain the old in-memory node.
      await atomicSourceJson(join(this.directory, 'sources.json'), { version: DESKTOP_STORAGE_VERSION, sources: this.sources, metadataDirty: [...dirty], metadataDirtyAt: this.metadataDirtyAt ?? new Date().toISOString() });
      const engines = new Map<string, SourceSync>();
      for (const source of this.sources) { const engine = new SourceSync(join(this.directory, 'nodes', binding, source.id + '.json')); await engine.initialize(); engines.set(source.id, engine); }
      const contexts=this.contextOutbox(binding,connection.deviceId);await contexts.initialize();this.contexts=contexts;
      this.binding = binding; this.engines = engines; this.states.clear(); this.readable.clear(); this.metadataDirty = dirty; this.metadataDirtyAt ??= new Date().toISOString();
    }
    if (!retainingBinding) await this.nodeBinding.commit(connection, !switchingBucket && (this.connectionActivity().pending > 0));
    this.connection = connection; void this.sync(true);
  }
  async sync(force = true): Promise<void> {
    if (this.stopped || this.connectionHeld) return;
    if (this.sourceSetup) {
      // A manual request can upgrade a scan that has not started yet.
      this.sourceSetup.force ||= force;
      await this.sourceSetup.ready;
      return this.sync(force);
    }
    if (this.task) { if (force && !this.taskForced) this.forceRequested = true; return this.task; }
    const controller = new AbortController(); this.controller = controller; this.taskForced = force;
    this.forceRequested = false;
    this.task = this.run(force, controller.signal).finally(async () => {
      const forceNext = this.forceRequested, rerun = this.rerunRequested;
      this.forceRequested = false; this.rerunRequested = false;
      this.task = undefined; this.taskForced = false;
      if (this.controller === controller) this.controller = undefined;
      if ((forceNext || rerun) && !controller.signal.aborted) await this.sync(forceNext);
    });
    return this.task;
  }
  private async run(force: boolean, signal: AbortSignal): Promise<void> {
    if(!this.managedUploads&&!this.connection.syncPaused&&this.connection.serverUrl&&connectionToken(this.connection)){
      const policy=decideSync({...this.connection,syncMode:this.connection.syncMode??'realtime',syncIntervalMinutes:this.connection.syncIntervalMinutes??15,syncBatchSize:this.connection.syncBatchSize??20},this.pendingStats(),Date.now(),force);
      if(policy.ready)for(const id of this.captureContextIds())if(this.contexts.pending(id))try{await this.contexts.flush(id,this.request(signal),signal);this.metadataDirty.delete(id);await this.persist();}catch{signal.throwIfAborted();}
    }
    for (const source of this.sources) {
      if (!source.enabled || signal.aborted) continue;
      if(source.kind==='local-files'&&source.retention==='snapshot'&&!source.centralProcessingConsent){
        this.readable.delete(source.id);
        this.states.set(source.id,{source,state:'paused',message:moteText("编辑来源并确认上传完整文件。处理后清理中央临时原件。"),pending:0,items:0,skipped:0});
        continue;
      }
      const last = this.states.get(source.id);
      if (source.syncContinuously === false && source.importCompletedAt) {
        this.readable.add(source.id);
        const engine = this.engines.get(source.id)!;
        this.states.set(source.id, {source, ...engine.status(), skipped:0, scanComplete:true, state:'idle', message:moteText("单次导入已保存在本机；不会检查后续修改")});
        if (!this.managedUploads && !this.connection.syncPaused && (engine.status().pending || this.metadataDirty.has(source.id)||this.contexts.pending(source.id)) && this.connection.serverUrl && connectionToken(this.connection)) {
          try {await engine.ensurePolicy(sourcePolicy(source),sourceScope(source)); const request=this.sourceRequest(source,engine,signal); await this.prepareSource(source,request,signal); await engine.flush(sourceDefinition(source),request,signal); }
          catch { this.states.set(source.id,{source,...engine.status(),skipped:0,state:'error',message:moteText("部分记录未确认，已保留等待重试")}); }
        }
        continue;
      }
      if (!force && !this.dirtySources.has(source.id) && last?.lastSyncAt && Date.now() - Date.parse(last.lastSyncAt) < source.intervalSeconds * 1000) continue;
      // Under managedUploads, `lastSyncAt` only advances when a flush finishes; avoid rescanning
      // an already-complete, clean source on every watcher wake triggered by a sibling source.
      const lastScanAt = (last as (SourceStatus & { lastScanAt?: number }) | undefined)?.lastScanAt;
      if (!force && !this.dirtySources.has(source.id) && last?.scanComplete === true && !last?.degraded && lastScanAt && Date.now() - lastScanAt < source.intervalSeconds * 1000) continue;
      // Failed attempts use a bounded retry interval as well; a timer never floods an unavailable node.
      if (!force && !this.dirtySources.has(source.id) && last?.state === 'error' && (last as SourceStatus & { attemptAt?: number }).attemptAt && Date.now() - (last as SourceStatus & { attemptAt: number }).attemptAt < Math.max(30000, source.intervalSeconds * 1000)) continue;
      const status: SourceStatus & { attemptAt: number } = { source, state: 'syncing', message: moteText("读取所选来源并同步"), pending: 0, items: 0, skipped: 0, ...last, attemptAt: Date.now() }; status.state = 'syncing'; status.degraded = undefined; this.states.set(source.id, status);
      const started = Date.now(); void this.events?.record('SOURCE', 'STARTED', {sourceId:source.id,sourceKind:source.kind});
      let unqueuedScan: import('./source-types').SourceScan | undefined;
      let accessValidated = false;
      try {
        let engine = this.engines.get(source.id);
        if (!engine) { engine = new SourceSync(join(this.directory, 'nodes', this.binding, source.id + '.json')); await engine.initialize(); this.engines.set(source.id, engine); }
        const adapter = this.adapters.get(source.kind);
        await engine.ensurePolicy(sourcePolicy(source),sourceScope(source));
        await engine.ensureAdapterVersion(adapter.version);
        signal.throwIfAborted();
        // Stage locally even when offline; this same revision is retried after process restarts.
        const now = Date.now(); const scope = { start: new Date(now - 30 * 86400000).toISOString(), end: new Date(now + 90 * 86400000).toISOString() };
        // Take both snapshots at the adapter boundary. A wake during engine
        // setup is already represented in the paths this scan will check.
        const wakeVersion = this.sourceWakeVersions.get(source.id) ?? 0;
        const priorityVersions = new Map(this.dirtyPathVersions.get(source.id) ?? []);
        const scan = await this.adapters.scan({ source, signal, checkpoint: adapter.checkpointMode === 'file' ? undefined : engine.checkpoint(), fileCheckpoint: engine.fileCheckpoint(), priorityPaths: [...priorityVersions.keys()], stateDirectory: this.directory, helperPath: this.helperPath, scope });
        unqueuedScan = scan; accessValidated = true;
        if (!scan.queue) scan.queue = source.initialSync === 'all' && !engine.initialized() ? 'history' : 'realtime';
        signal.throwIfAborted(); status.skipped = scan.skipped; status.scanComplete = scan.complete; status.degraded = scan.degraded;
        if (source.kind === 'coding-agent' && scan.skipped) status.message = moteText("部分会话无法读取或格式不支持；保留游标，下次重试");
        this.readable.add(source.id);
        // Freeze the selected bytes durably before any network work, including a lost ACK.
        if (source.syncContinuously === false && scan.complete) {
          await engine.stage(scan, adapter.tracksDeletions && source.trackDeletions,undefined,source.initialSync,scan.queue??'realtime',true);
          source.importCompletedAt = new Date().toISOString(); await this.persist(); await this.refreshWatchers();
        }
        if (this.managedUploads) {
          // Discovery only journals absence. Head reconciliation belongs to the
          // paused/scheduled, bounded transport path in flushPending.
          await engine.stage(scan, adapter.tracksDeletions && source.trackDeletions,undefined,source.initialSync);
          Object.assign(status, engine.status(), { state: scan.degraded?'error':'idle', message: scan.degraded ? degradedMessage(scan.degraded) : !this.connection.serverUrl || !connectionToken(this.connection) ? moteText("已保存在本机；尚未配置中央同步") : moteText("已检查本地变化，按同步设置等待上传") });
        } else {
          const pending = this.pendingStats();
          // The scan has not been staged yet. A first realtime change has
          // no older queue entry to wake it and may be the only native event.
          if ((this.connection.syncMode ?? 'realtime') === 'realtime' &&
              (scan.items.length || (scan.complete && adapter.tracksDeletions && source.trackDeletions))) {
            pending.pendingUpdates++;
          }
          const policy = decideSync({ ...this.connection, syncMode: this.connection.syncMode ?? 'realtime', syncIntervalMinutes: this.connection.syncIntervalMinutes ?? 15, syncBatchSize: this.connection.syncBatchSize ?? 20 }, pending, Date.now(), force);
          if (!policy.ready) { await engine.stage(scan, adapter.tracksDeletions && source.trackDeletions,undefined,source.initialSync); Object.assign(status, engine.status(), { state: scan.degraded?'error':'idle', message: scan.degraded ? degradedMessage(scan.degraded) : policy.message }); }
          else {
            const request = this.sourceRequest(source,engine,signal);
            await this.prepareSource(source,request,signal);
            await this.recoverSnapshot(source,engine,request,signal);
            const { state: ready } = await engine.syncScan(scan, adapter.tracksDeletions && source.trackDeletions, sourceDefinition(source), request, signal, () => this.prepareSource(source, request, signal));
            Object.assign(status, engine.status(), { state: ready === 'paused' ? 'paused' : scan.degraded?'error':'idle', message: ready === 'paused' ? moteText("中央已暂停该来源；待上传版本保留在本机") : scan.complete ? moteText("已同步；后台定时检查变化") : degradedMessage(scan.degraded) });
          }
        }
        if (source.kind === 'coding-agent' && !scan.complete) status.message = scan.skipped ? moteText("部分会话无法读取或超限。进度保留。") : moteText("已保存当前批次。下次扫描继续。");
        // Do not clear a notification that arrived while the reconciliation
        // scan was running; it must trigger another scan after this one.
        if ((this.sourceWakeVersions.get(source.id) ?? 0) === wakeVersion) this.dirtySources.delete(source.id);
        const paths = this.dirtyPathVersions.get(source.id);
        if (paths) {
          const checked=new Set(scan.checkedPriorityPaths??[]);
          for (const [path, version] of priorityVersions) if ((scan.complete||checked.has(path)) && paths.get(path) === version) paths.delete(path);
          if (!paths.size) this.dirtyPathVersions.delete(source.id);
          else if (!scan.degraded) this.dirtySources.add(source.id);
        }
        if (scan.complete && !scan.degraded) (status as SourceStatus & { lastScanAt?: number }).lastScanAt = Date.now();
        void this.events?.record('SOURCE', scan.complete ? 'OK' : 'SCHEDULER', { elapsedMs: Date.now() - started,sourceId:source.id,sourceKind:source.kind });
      } catch (e) {
        if (!accessValidated) this.readable.delete(source.id);
        void this.events?.record('SOURCE', signal.aborted ? 'CANCELLED' : e instanceof CalendarPermissionError ? 'PERMISSION' : failureCode(e, 'SOURCE'), { elapsedMs: Date.now() - started,sourceId:source.id,sourceKind:source.kind,errorName:safeErrorName(e) });
        Object.assign(status, this.engines.get(source.id)?.status(), { state: e instanceof CalendarPermissionError ? 'permission_required' : 'error', message: signal.aborted ? moteText("同步已取消，待传版本已保留") : e instanceof CalendarPermissionError ? e.message : moteText("同步未完成，待传版本保留。核对来源和网络。") });
      } finally { if (unqueuedScan) await this.engines.get(source.id)?.discardUnqueuedOriginals(unqueuedScan.items); }
    }
  }
  private request(signal: AbortSignal, onBytes?: (bytes: number) => void): SourceRequest {
    const generation=this.connectionGeneration,connection=this.connection;
    const current=()=>{signal.throwIfAborted();if(generation!==this.connectionGeneration||this.stopped||this.connectionHeld||connection.serverUrl!==this.connection.serverUrl||connectionToken(connection)!==connectionToken(this.connection))throw Error('Source connection authorization changed');};
    return async (path, body, method, requestSignal) => {
      current();requestSignal?.throwIfAborted();
      if (!this.connection.serverUrl || !connectionToken(this.connection) || !this.nodeBinding.matches(this.connection)) throw new Error(moteText("本地来源没有匹配的中央连接"));
      const response = await fetch(this.connection.serverUrl + path, { method, headers: { ...INGRESS_VERSION_HEADERS,Authorization: 'Bearer ' + requireConnectionToken(this.connection), 'Content-Type': body instanceof Uint8Array?'application/octet-stream':'application/json' }, body: method==='GET'?undefined:meteredBody(body instanceof Uint8Array?body:JSON.stringify(body),onBytes), ...({duplex:'half'} as object), signal: AbortSignal.any([requestSignal || signal, AbortSignal.timeout(20000)]), redirect: 'error' });
      if (!response.ok) { await response.body?.cancel().catch(() => undefined); throw new TransportFailure(response.status === 401 ? moteText("中央认证失败。检查令牌。") : response.status === 409 ? moteText("中央来源已暂停，在中央来源页恢复") : moteText("中央同步失败，已保留本地版本，稍后重试"), httpFailure(response.status), response.status); }
      const result=JSON.parse(await readResponseText(response, 1024 * 1024));current();requestSignal?.throwIfAborted();return result;
    };
  }
  private sourceRequest(source:LocalSource,engine:SourceSync,signal:AbortSignal,onBytes?:(bytes:number)=>void):SourceRequest{
    const policy=sourcePolicy(source),request=this.request(signal,onBytes);
    const current=()=>{signal.throwIfAborted();const selected=this.sources.find(value=>value.id===source.id);if(!selected?.enabled||!this.readable.has(source.id)||selected.kind==='local-files'&&selected.retention==='snapshot'&&!selected.centralProcessingConsent||sourcePolicy(selected)!==policy||!engine.policyMatches(policy))throw Error('Local source authorization changed');};
    return async(...args)=>{current();const result=await request(...args);current();return result;};
  }
  /** Recovery is transport work: local-only scans never contact the central node. */
  private async recoverSnapshot(source:LocalSource,engine:SourceSync,request:SourceRequest,signal:AbortSignal):Promise<void>{
    if(source.kind!=='local-files'||source.retention!=='snapshot')return;
    const oneTime=source.syncContinuously===false&&Boolean(source.importCompletedAt);
    let accepted:import('./source-sync').SnapshotRecovery[]=[];
    try{const response=await request('/api/file-sync/v1/recovery?sourceId='+encodeURIComponent(source.id),undefined,'GET',signal) as {items?:import('./source-sync').SnapshotRecovery[]};
      if(Array.isArray(response.items)&&response.items.length<=200&&response.items.every(item=>typeof item.externalId==='string'&&typeof item.revision==='string'))accepted=await engine.requestSnapshotRecovery(response.items,oneTime);
    }catch(error){if(signal.aborted)throw error;return;/* Older nodes can still receive ordinary revisions. */}
    if(!accepted.length)return;
    const now=Date.now(),adapter=this.adapters.get(source.kind),scan=await this.adapters.scan({source,signal,checkpoint:adapter.checkpointMode==='file'?undefined:engine.checkpoint(),fileCheckpoint:engine.fileCheckpoint(),priorityPaths:[],stateDirectory:this.directory,helperPath:this.helperPath,scope:{start:new Date(now-30*86400000).toISOString(),end:new Date(now+90*86400000).toISOString()},...(oneTime?{recoveryIds:accepted.map(item=>item.externalId)}:{})});
    try{signal.throwIfAborted();const staged=oneTime?engine.recoveredScan(scan,accepted):scan;await engine.stage(staged,oneTime?false:adapter.tracksDeletions&&source.trackDeletions,undefined,source.initialSync);}finally{await engine.discardUnqueuedOriginals(scan.items);}
  }
  private async prepareSource(source: LocalSource, request: SourceRequest, signal: AbortSignal): Promise<void> {
    if (!this.metadataDirty.has(source.id)&&!this.contexts.pending(source.id)) return;
    const registered = await request('/api/sources', sourceDefinition(source), 'POST', signal) as { id?: string };
    if (registered?.id !== source.id) throw new Error(moteText("中央来源注册确认无效"));
    const patched = await request('/api/sources/' + source.id, { retention: source.retention, initialSync: source.initialSync, name: sourceDefinition(source).name }, 'PATCH', signal) as { id?: string };
    if (patched?.id !== source.id) throw new Error(moteText("中央来源配置确认无效"));
    await this.contexts.flush(source.id,request,signal);
    this.metadataDirty.delete(source.id); if (!this.metadataDirty.size) this.metadataDirtyAt = undefined; await this.persist();
  }
  private onFileWatchEvent(event: FileWatchEvent): void {
    if (this.stopped || !this.sources.some(source => source.id === event.sourceId && source.enabled && source.syncContinuously !== false)) return;
    this.dirtySources.add(event.sourceId);
    this.sourceWakeVersions.set(event.sourceId, (this.sourceWakeVersions.get(event.sourceId) ?? 0) + 1);
    // Some backends provide only a root or a relative basename for a watched
    // file. Treat either as a signal for that root rather than losing it.
    const path = !event.path ? event.root : isAbsolute(event.path) ? event.path : event.path===basename(event.root) ? event.root : join(event.root, event.path);
    const paths = this.dirtyPathVersions.get(event.sourceId) ?? new Map<string, number>();
    paths.set(path, (paths.get(path) ?? 0) + 1); this.dirtyPathVersions.set(event.sourceId, paths);
    if (this.task) this.rerunRequested = true;
    void this.events?.record('SOURCE', 'SCHEDULER');
    if (!this.sourceSetup) void this.sync(false);
  }
  // Publish ownership before any target can call back. Startup and periodic
  // checks schedule an ordinary scan. Source edits own a forced scan after
  // persistence, policy changes and all watcher registrations have settled.
  private async refreshAndSync(edit?: () => Promise<void>): Promise<void> {
    const previous = this.sourceSetup;
    const ready = (previous?.ready ?? Promise.resolve()).then(async () => {
      if (edit) { await this.interrupt(); await edit(); }
      await this.refreshWatchers();
    });
    const setup = { ready, force: edit !== undefined || previous?.force === true };
    this.sourceSetup = setup;
    try { await ready; }
    finally { if (this.sourceSetup === setup) this.sourceSetup = undefined; }
    if (!this.sourceSetup) void this.sync(setup.force);
  }
  private async refreshWatchers(): Promise<void> {
    if (this.stopped) return;
    await this.watcher.setTargets(this.sources.filter(source => source.enabled && source.syncContinuously !== false && this.adapters.get(source.kind).watchesPath && source.path).map(source => ({ sourceId: source.id, path: source.path! })));
  }
  /** Managed by the collector's one sync decision across screenshots, notes and source versions. */
  async flushPending(signal: AbortSignal,betweenSlices?:()=>Promise<void>, history?: {observer:SourceUploadObserver;onBytes:(bytes:number)=>void}): Promise<void> {
    if (this.stopped || this.connectionHeld || this.connection.syncPaused) return;
    if(this.uploadTask)return this.uploadTask;
    if(this.stopped||this.connectionHeld)return;
    if(this.uploadTask)return this.uploadTask;
    const controller = new AbortController(); this.uploadController = controller;
    const combined = AbortSignal.any([signal, controller.signal]);
    const run = async () => {
      combined.throwIfAborted();
      // Snapshot source membership, then rotate one bounded transport slice per
      // source. Large originals retain their server-acknowledged parts on yield.
      let pending=[...this.sources]; let failure: unknown;const recovered=new Set<string>();
      for(const id of this.captureContextIds()){
        if(!this.contexts.pending(id))continue;
        try{await this.contexts.flush(id,this.request(combined,history?.onBytes),combined);this.metadataDirty.delete(id);await this.persist();}
        catch(error){combined.throwIfAborted();failure??=error;}
      }
      while(pending.length){
        const again:LocalSource[]=[];
        for (const source of pending) {
          combined.throwIfAborted();
          // Discovery and processing may run concurrently; only a failed access
          // check revokes the right to send already journaled versions.
          if (!source.enabled || source.kind==='local-files'&&source.retention==='snapshot'&&!source.centralProcessingConsent || !this.readable.has(source.id) || this.states.get(source.id)?.state === 'paused') continue;
          const engine = this.engines.get(source.id)!;
          await engine.ensurePolicy(sourcePolicy(source),sourceScope(source));
          const request = this.sourceRequest(source,engine,combined,history?.onBytes);
          try {
          if(!recovered.has(source.id)){
            if(!engine.status().pending&&!this.metadataDirty.has(source.id)&&!this.contexts.pending(source.id)&&source.retention!=='snapshot')continue;
            await this.prepareSource(source, request, combined);
            await this.recoverSnapshot(source,engine,request,combined);recovered.add(source.id);
          }
          if(!engine.status().pending)continue;
          const slice = await engine.flushSlice(sourceDefinition(source), request, combined,history?.observer);
          const previous = this.states.get(source.id);
          this.states.set(source.id, { source, skipped: 0, ...previous, ...engine.status(), state: slice.state === 'paused' ? 'paused' : slice.state==='yielded'?'syncing':'idle', message: slice.state === 'paused' ? moteText("中央已暂停，待传版本保留在本机") : slice.state==='yielded'?moteText("部分内容已上传，等待下一轮同步"):moteText("已同步；后台继续检查本地变化") });
          if(slice.state==='yielded')again.push(source);
          } catch (error) {
            combined.throwIfAborted(); failure ??= error;
            this.states.set(source.id, {source,skipped:0,...this.states.get(source.id),...engine.status(),state:'error',message:moteText("部分记录未确认，已保留等待重试")});
          }
          await betweenSlices?.();
        }
        pending=again;
      }
      if (failure) throw failure;
    };
    // A hold/update can abort and await this network work, just like local scans.
    const task=this.uploadTask=run();
    try { await task; } finally { if(this.uploadTask===task)this.uploadTask = undefined; if (this.uploadController === controller) this.uploadController = undefined; }
  }
  private markMetadataDirty(id: string): void { if (!this.metadataDirty.size) this.metadataDirtyAt = new Date().toISOString(); this.metadataDirty.add(id); }
  private async persist(): Promise<void> { await atomicSourceJson(join(this.directory, 'sources.json'), { version: DESKTOP_STORAGE_VERSION, sources: this.sources, metadataDirty: [...this.metadataDirty], metadataDirtyAt: this.metadataDirtyAt }); }
  private async interrupt(): Promise<void> { this.controller?.abort(); this.uploadController?.abort(); this.contextController?.abort();await Promise.allSettled([this.task,this.uploadTask,this.contextTask]); }
  async close(): Promise<void> { this.connectionEpoch++;this.stopped = true; if (this.timer) clearInterval(this.timer); this.watcher.close(); this.permissionController?.abort(); await Promise.allSettled([this.interrupt(), this.sourceSetup?.ready, this.permissionTask]); }
}
