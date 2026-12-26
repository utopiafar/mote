import { SyncHistory, captureHistoryItem } from './sync-history';
import { connectionToken } from './login-session';
import {collectorStatusView} from './ipc/capability-publisher';
import { reviewContentUpload, reviewUpload, uploadGateConfig } from './upload-gate';
import { uploadMeter } from './upload-meter';
import { moteText, statusMessage } from '@mote/shared/i18n';
import type { DiagnosticsRecorder } from './diagnostics';
import { randomUUID, createHash } from 'node:crypto';
import { desktopCapturer, nativeImage, powerMonitor, screen, systemPreferences } from 'electron';
import type { NativeImage } from 'electron';
import type { Config, Status, Platform, CaptureEvent } from './contracts';
import { imageFeatures, duplicateImage, dedupeScopeKey, type FrameFeatures } from './image-dedupe';
import { decideSync } from './sync-policy';
import type { LocalSourceManager } from './source-manager';
import { MAX_IMAGE_BYTES, publicConfig } from './config';
import { DurableQueue } from './queue';
import { readVisibleNotifications, activeApplication, foregroundApplication, recognizeText, readPowerState, readDeviceMetadata, captureScreenNative, captureAxContextNative } from './native';
import type { DaemonEvent, NativeAxContextResult, NativeDaemonPort } from './native-daemon';
import { applyDegradedChannels, PowerDegradePolicy } from './power-degrade';
import { combineAxAndVisionText, isBrowserAppId, matchesExcludedBrowserHost, mergeNormalizedMasks, type CaptureTextSource } from './browser-policy';
import { imageWork } from './background';

import { decideAdaptiveScreenshot, uiPageText } from '@mote/shared';
import { CapturePolicyStore } from './capture-policy-sync';
import { extractMacStructuredPages } from './semantic-tree';
import { collectionForApp, NO_COLLECTION, permitsVisibleContent, UNKNOWN_FOREGROUND } from './app-collection';
import { collectRecordMetadata } from './record-metadata';
import { heartbeat, uploadCaptureBatch, uploadCapture, DeletedCaptureFailure } from './transport';
import { EventJournal, failureCode, safeErrorName, TransportFailure, type EventStage } from './support';

export const currentPlatform: Platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'linux';
const MAX_DURATION_SEGMENT_MS = 300_000;
const DEFAULT_EVENT_DEBOUNCE_MS = 1500;

export type CaptureTrigger = 'app_activated' | 'window_changed' | 'fallback' | 'manual';

export interface CollectorRuntimeOptions {
  readonly onConnectionVerified?: () => void;
  readonly daemon?: NativeDaemonPort;
  readonly eventDebounceMs?: number;
  readonly durationMaxSegmentMs?: number;
  readonly observeWindows?: boolean;
  readonly capturePolicy?: CapturePolicyStore;
}

export function deriveScreenCaptureAppFilter(
  cfg: Pick<Config, 'defaultCollection' | 'appCollectionRules'>,
  extraExcludedAppIds: readonly string[] = [],
): { defaultScreenshotsAllowed: boolean; excludedAppIds: string[]; allowedAppIds: string[] } {
  const defaultScreenshotsAllowed = cfg.defaultCollection.screenshots;
  const extraSet = new Set(extraExcludedAppIds);
  const excludedAppIds: string[] = [];
  const allowedAppIds: string[] = [];
  for (const [appId, mode] of Object.entries(cfg.appCollectionRules)) {
    if (defaultScreenshotsAllowed) {
      if (!mode.screenshots) excludedAppIds.push(appId);
    } else if (mode.screenshots && !extraSet.has(appId)) {
      allowedAppIds.push(appId);
    }
  }
  if (defaultScreenshotsAllowed) {
    for (const id of extraSet) {
      if (!excludedAppIds.includes(id)) excludedAppIds.push(id);
    }
  }
  return { defaultScreenshotsAllowed, excludedAppIds, allowedAppIds };
}

export class Collector {
  private notificationSeen=new Set<string>();
  private authorizationGeneration = 0;
  private captureConfigGeneration = 0;
  private notificationSession=randomUUID();
  private running = false;
  private locked = false;
  private sleeping = false;
  private daemonSleeping = false;
  private batteryPaused = false;
  private batteryChecked = false;
  private capturing = false;
  private pendingDurationSeals = 0;
  private durationSealChain: Promise<void> = Promise.resolve();
  private sampleAnchorVersion = 0;
  private focusGeneration = 0;
  private captureOnResume = false;
  private uploading = false;
  private heartbeatInFlight = false;
  private heartbeatAbort?: AbortController;
  private readonly shutdownAbort = new AbortController();
  private connectionHeld = false;
  private config: Config;
  private captureAbort?: AbortController;
  private uploadAbort?: AbortController;
  private timer?: ReturnType<typeof setTimeout>;
  private debounceTimer?: ReturnType<typeof setTimeout>;
  private pendingTrigger: CaptureTrigger = 'fallback';
  private uploadTimer?: ReturnType<typeof setInterval>;
  private heartbeatTimer?: ReturnType<typeof setInterval>;
  private closed = false;
  private stopIntent = 0;
  private lastImageFeatures?: FrameFeatures;
  private lastImageScopeKey?: string;
  private lastImageAxTextHash?: string;
  private lastAxOnlyScopeKey?: string;
  private lastAxOnlyTextHash?: string;
  private lastUiPageScopeKey?: string;
  private lastUiPageHash?: string;
  private readonly lastScreenshotByPage = new Map<string, number>();
  private readonly capturePolicy: CapturePolicyStore;
  private lastSample?: { at: number; monotonicMs?: number; appId: string; appName: string };
  private lastImageAppId?:string;
  private lastImageAt?:number;
  private readonly powerDegrade = new PowerDegradePolicy();
  private readonly onConnectionVerified?: () => void;
  private readonly daemon?: NativeDaemonPort;
  private readonly eventDebounceMs: number;
  private readonly durationMaxSegmentMs: number;
  private readonly observeWindowsPreference?: boolean;
  private daemonUnsubs: (() => void)[] = [];
  private state: Status['state'] = 'stopped';
  private message = moteText("采集未开始。确认隐私设置后手动开始。");
  private lastCaptureAt?: string;
  private lastUploadAt?: string;
  private archiveAcknowledgment?:{at:string;origin:string};
  private lastUploadError?: string;
  private lastBrowserObservation?: { readonly appId: string; readonly url: string; readonly observedAtMs: number };
  private powerWatchersBound = false;
  private readonly onLockScreen = () => { this.locked = true; this.pause(moteText("屏幕已锁定，暂停采集")); };
  private readonly onUnlockScreen = () => { this.locked = false; this.batteryPaused = false; this.batteryChecked = false; this.resumeCapture(); };
  private readonly onSuspend = () => { this.sleeping = true; this.pause(moteText("电脑休眠，暂停采集")); };
  private readonly onResume = () => { this.sleeping = false; this.daemonSleeping = false; this.batteryPaused = false; this.batteryChecked = false; this.resumeCapture(); };
  constructor(config: Config, private readonly queue: DurableQueue, private readonly helperPath: string, private readonly tokenStorageAvailable: () => boolean, private readonly onChange: (status: Status) => void, private readonly diagnostics?: DiagnosticsRecorder, private readonly events?: EventJournal, private readonly sources?: LocalSourceManager, private readonly history?: SyncHistory, runtime?: CollectorRuntimeOptions) {
    this.config = config; this.lastUploadAt = this.queue.stats().lastUploadAt; this.archiveAcknowledgment=this.queue.stats().archiveAcknowledgment;
    this.daemon = runtime?.daemon;
    this.onConnectionVerified = runtime?.onConnectionVerified;
    this.capturePolicy = runtime?.capturePolicy ?? new CapturePolicyStore(this.queue.directory);
    this.eventDebounceMs = Math.max(0, runtime?.eventDebounceMs ?? DEFAULT_EVENT_DEBOUNCE_MS);
    this.durationMaxSegmentMs = Math.max(1000, Math.min(MAX_DURATION_SEGMENT_MS, runtime?.durationMaxSegmentMs ?? MAX_DURATION_SEGMENT_MS));
    this.observeWindowsPreference = runtime?.observeWindows;
    if (this.daemon) {
      this.daemonUnsubs = [
        this.daemon.onEvent(event => this.handleDaemonEvent(event)),
        this.daemon.onReady(() => this.handleDaemonReady()),
        this.daemon.onDisconnect(() => this.handleDaemonDisconnect()),
      ];
    }
    powerMonitor.on('lock-screen', this.onLockScreen);
    powerMonitor.on('unlock-screen', this.onUnlockScreen);
    powerMonitor.on('suspend', this.onSuspend);
    powerMonitor.on('resume', this.onResume);
    this.powerWatchersBound = true;
  }
  initialize(): void {
    this.uploadTimer = setInterval(() => { if (this.uploading) this.publish(); else void this.upload(); }, 1000);
    this.heartbeatTimer = setInterval(() => void this.sendHeartbeat(), 30000);
    void this.upload();
  }
  observedBrowserUrl(): { readonly appId: string; readonly url: string; readonly observedAtMs: number } | undefined {
    if (!this.running || this.closed || this.locked || this.sleeping || this.daemonSleeping) return undefined;
    return this.lastBrowserObservation;
  }
  status(): Status {
    const queue = this.queue.stats(), sync = this.syncStatus();
    return {
      authorizationGeneration: this.authorizationGeneration,
      facts: collectorStatusView({...sync,lastUploadAt:this.archiveAcknowledgment?.origin===this.config.serverUrl?this.archiveAcknowledgment.at:undefined}, queue.blocked),
      running: this.running, state: this.state, message: statusMessage(this.message), sync,
      queueDepth: queue.depth,queueRecords:queue.records, queueBytes: queue.bytes, nextRetryAt: queue.nextRetryAt,
      lastCaptureAt: this.lastCaptureAt, lastUploadAt: this.lastUploadAt, lastUploadError: this.lastUploadError,
      screenPermission: currentPlatform === 'macos' ? systemPreferences.getMediaAccessStatus('screen') : 'unsupported',
      platform: currentPlatform, encryptedTokenStorage: this.tokenStorageAvailable(), config: publicConfig(this.config), diagnostics: this.diagnostics?.status(),
    };
  }
  private pendingSync() {
    const queue = this.queue.stats(), sources = this.sources?.pendingStats();
    const oldestPendingAt = [queue.oldestPendingAt, (sources?.eligibleRecords === undefined ? sources?.oldestPendingAt : sources.oldestEligibleAt), sources?.oldestUpdateAt].filter((date): date is string => Boolean(date)).sort()[0];
    return { pendingRecords: queue.depth + (sources?.pendingRecords ?? 0), eligibleRecords: queue.eligibleDepth + (sources?.eligibleRecords ?? sources?.pendingRecords ?? 0), heldRecords: queue.depth - queue.eligibleDepth + (sources?.heldRecords ?? 0), heldUpdates: sources?.heldUpdates ?? 0, heldReason: queue.blocked ? moteText("部分记录待处理。查看采集记录。") : sources?.heldReason, pendingUpdates: sources?.eligibleUpdates ?? sources?.pendingUpdates ?? 0, oldestPendingAt, lastUploadAt: this.lastUploadAt ?? queue.lastUploadAt, nextRetryAt: queue.nextRetryAt };
  }
  private syncStatus(): Status['sync'] {
    const pending = this.pendingSync();
    const { ready: _, ...policy } = decideSync(this.config, { ...pending, pendingRecords: pending.eligibleRecords });
    const decision = { ...policy, pendingRecords: pending.pendingRecords };
    const localBacklogUnbound = decision.pendingRecords > 0 && this.queue.binding.unbound() && (!this.sources || this.sources.nodeBinding.unbound());
    if (decision.state !== 'unconfigured' && !pending.eligibleRecords && !pending.pendingUpdates && (pending.heldRecords || pending.heldUpdates)) return { ...decision, state: 'waiting', message: pending.heldReason ?? moteText("来源待传版本等待恢复"), localBacklogUnbound };
    if (this.uploading) return { ...decision, state: 'uploading', uploadBytesPerSecond: uploadMeter.rate(), message: moteText("正在同步本地记录"), localBacklogUnbound };
    if (!this.config.syncPaused && decision.state !== 'unconfigured' && this.lastUploadError) return { ...decision, state: 'error', message: this.lastUploadError, localBacklogUnbound };
    return { ...decision, localBacklogUnbound };
  }
  private shouldObserveWindows(): boolean {
    if (this.observeWindowsPreference === false) return false;
    const cfg = this.config;
    return cfg.defaultCollection.screenshots || cfg.defaultCollection.structured ||
      Object.values(cfg.appCollectionRules).some(mode => mode.screenshots || mode.structured);
  }
  private batteryPolicyEnabled(cfg: Config = this.config): boolean {
    return cfg.pauseOnBattery || cfg.batteryPauseBelowPct > 0;
  }
  private invalidateAnchor(): void {
    this.lastSample = undefined;
    this.sampleAnchorVersion++;
  }
  private effectiveCollection(appId: string, cfg: Config) {
    return this.capturePolicy.isCentralExcludedApp(appId) ? NO_COLLECTION : collectionForApp(appId, cfg);
  }
  private syncDaemonWatch(): void {
    if (!this.daemon || this.closed) return;
    const enabled = this.running && !this.connectionHeld;
    const observeWindows = enabled && this.shouldObserveWindows();
    void this.daemon.setWatch({ enabled, observeWindows }).catch(() => undefined);
  }
  private enqueueActivitySerialized(
    event: CaptureEvent,
    captureGeneration: number,
    options?: { readonly propagateError?: boolean },
  ): Promise<void> {
    this.pendingDurationSeals++;
    const work = this.durationSealChain.then(async () => {
      if (!this.running || this.closed || this.captureConfigGeneration !== captureGeneration) return;
      if (!this.effectiveCollection(event.appId, this.config).duration) return;
      await this.queue.enqueue(event);
      this.lastCaptureAt = event.capturedAt;
    });
    this.durationSealChain = work.catch(() => undefined).finally(() => {
      this.pendingDurationSeals = Math.max(0, this.pendingDurationSeals - 1);
    });
    return options?.propagateError ? work : work.catch(() => undefined);
  }
  private clearDebounce(): void {
    if (this.debounceTimer) { clearTimeout(this.debounceTimer); this.debounceTimer = undefined; }
  }
  private scheduleDebouncedCapture(delayMs = this.eventDebounceMs, trigger: CaptureTrigger = 'window_changed'): void {
    if (!this.running || this.closed || this.connectionHeld || this.locked || this.sleeping || this.daemonSleeping) return;
    this.clearDebounce();
    this.pendingTrigger = trigger;
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = undefined;
      const fireTrigger = this.pendingTrigger;
      if (!this.running || this.closed || this.connectionHeld || this.locked || this.sleeping || this.daemonSleeping) return;
      if (this.capturing) { this.captureOnResume = true; return; }
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
      void this.capture(fireTrigger);
    }, delayMs);
  }
  private handleDaemonDisconnect(): void {
    this.clearDebounce();
    // Sleep state and duration continuity belong strictly to the ended daemon epoch.
    this.daemonSleeping = false;
    this.invalidateAnchor();
    this.captureAbort?.abort();
  }
  private handleDaemonReady(): void {
    if (this.closed) return;
    // Always reconcile desired watch state on every successful handshake (initial or reconnect),
    // even while temporarily locked/sleeping so wake and resume keep working.
    this.syncDaemonWatch();
    if (!this.running || this.connectionHeld || this.locked || this.sleeping || this.daemonSleeping) return;
    this.scheduleDebouncedCapture(0, 'fallback');
  }
  private handleDaemonEvent(event: DaemonEvent): void {
    // Sequence gap means an intervening app transition or sleep may have been lost;
    // break duration continuity immediately before any accounting.
    if (event.gapDetected) {
      this.invalidateAnchor();
    }
    if (event.event === 'mic_activity') {
      return;
    }
    if (event.event === 'system_sleep') {
      this.daemonSleeping = true;
      this.clearDebounce();
      this.pause(moteText("电脑休眠，暂停采集"));
      return;
    }
    if (event.event === 'system_wake') {
      this.daemonSleeping = false;
      this.batteryPaused = false;
      this.batteryChecked = false;
      this.resumeCapture();
      return;
    }
    if (!this.running || this.closed || this.connectionHeld || this.locked || this.sleeping || this.daemonSleeping) return;
    if (event.event === 'window_changed') {
      this.focusGeneration++;
      this.scheduleDebouncedCapture(this.eventDebounceMs, 'window_changed');
      return;
    }
    this.focusGeneration++;
    this.lastBrowserObservation = undefined;
    // app_activated: enforce shared lock/idle/battery eligibility before anchoring or sealing.
    const cfg = this.config;
    if (powerMonitor.getSystemIdleState(60) === 'locked') {
      this.clearDebounce();
      this.pause(moteText("锁屏或休眠中，暂停采集"));
      return;
    }
    if (cfg.idlePauseSeconds > 0 && powerMonitor.getSystemIdleTime() >= cfg.idlePauseSeconds) {
      this.clearDebounce();
      this.pause(moteText("已达到空闲阈值，暂停采集；操作电脑后恢复"));
      return;
    }
    if (this.batteryPolicyEnabled(cfg) && (this.batteryPaused || !this.batteryChecked)) {
      this.invalidateAnchor();
      this.scheduleDebouncedCapture(this.eventDebounceMs, 'app_activated');
      return;
    }
    const prev = this.lastSample;
    const captureGeneration = this.captureConfigGeneration;
    let sealedEvent: CaptureEvent | undefined;
    if (prev && prev.monotonicMs !== undefined && prev.appId !== UNKNOWN_FOREGROUND) {
      const prevSelected = this.effectiveCollection(prev.appId, cfg);
      const rawDelta = event.monotonicMs - prev.monotonicMs;
      const maxContinuousGap = Math.max(MAX_DURATION_SEGMENT_MS, cfg.intervalMs * 3);
      if (prevSelected.duration && rawDelta > 0 && rawDelta <= maxContinuousGap) {
        const durationMs = Math.min(MAX_DURATION_SEGMENT_MS, this.durationMaxSegmentMs, rawDelta);
        const at = event.observedAt;
        sealedEvent = {
          id: randomUUID(),
          deviceId: cfg.deviceId,
          deviceName: cfg.deviceName,
          platform: currentPlatform,
          capturedAt: at,
          durationMs,
          appId: prev.appId,
          appName: prev.appName,
          source: 'activity',
          privacy: { excluded: false, redacted: false, mode: 'none', collection: 'activity' },
          metadata: {
            version: 1,
            observedAt: at,
            capture: { intervalMs: cfg.intervalMs },
            captureObservation: { id: randomUUID(), selected: { ...prevSelected } },
          },
        };
      }
    }
    // Atomically advance anchor BEFORE enqueueing so concurrent periodic capture cannot double-count.
    const next = event.payload;
    if (this.effectiveCollection(next.appId, cfg).duration) {
      this.lastSample = { at: Date.now(), monotonicMs: event.monotonicMs, appId: next.appId, appName: next.appName };
      this.sampleAnchorVersion++;
    } else {
      this.invalidateAnchor();
    }
    if (sealedEvent) {
      void this.enqueueActivitySerialized(sealedEvent, captureGeneration).then(() => {
        if (this.running && !this.closed) {
          this.publish();
          void this.upload();
        }
      });
    }
    this.scheduleDebouncedCapture(this.eventDebounceMs, 'app_activated');
  }
  private publish(): void { this.onChange(this.status()); }
  private pause(message: string): void {
    this.lastBrowserObservation = undefined;
    this.clearDebounce();
    this.invalidateAnchor();
    this.captureAbort?.abort();
    if (this.running) { this.state = 'paused'; this.message = message; this.publish(); }
  }
  private resumeCapture(): void {
    this.clearDebounce();
    this.invalidateAnchor();
    if (!this.running || this.locked || this.sleeping || this.daemonSleeping) return;
    this.syncDaemonWatch();
    if (this.timer) clearTimeout(this.timer);
    // A cancelled native capture may still be draining. Its finally schedules the retry.
    if (this.capturing) { this.captureOnResume = true; return; }
    void this.capture('fallback');
  }
  connectionActivity(): { inFlight: boolean } { return { inFlight: this.capturing || this.pendingDurationSeals > 0 || this.uploading || this.heartbeatInFlight }; }
  async holdConnection(): Promise<() => void> {
    if (this.running || this.connectionHeld) throw new Error(moteText("停止采集后更换连接。"));
    this.connectionHeld = true;
    this.heartbeatAbort?.abort(); this.captureAbort?.abort(); this.uploadAbort?.abort();
    // Cancel old-credential requests before changing the local binding.
    while (this.connectionActivity().inFlight) await new Promise(resolve => setTimeout(resolve, 25));
    return () => { this.connectionHeld = false; };
  }
  /** Freeze every producer/consumer before applying settings; preserve the user's running intent. */
  async suspendForSettings(): Promise<() => Promise<void>> {
    if (this.connectionHeld || this.closed) throw new Error(moteText("设置正在应用或应用正在退出，稍后重试"));
    const resume = this.running, intent = this.stopIntent;
    this.connectionHeld = true; this.running = false; this.invalidateAnchor();
    this.clearDebounce();
    if (this.timer) clearTimeout(this.timer);
    this.syncDaemonWatch();
    this.heartbeatAbort?.abort(); this.captureAbort?.abort(); this.uploadAbort?.abort();
    this.state = 'paused'; this.message = moteText("正在安全应用设置，已有记录保留"); this.publish();
    while (this.connectionActivity().inFlight) await new Promise(resolve => setTimeout(resolve, 25));
    let released = false;
    return async () => {
      if (released) return; released = true; this.connectionHeld = false;
      if (this.closed) return;
      if (resume && intent === this.stopIntent) {
        try { await this.start(); }
        catch (error) { this.state = 'error'; this.message = moteText("设置已应用，采集暂未恢复：{0}", error instanceof Error ? error.message : moteText("检查采集条件")); this.publish(); }
      } else { this.state = 'stopped'; this.message = moteText("设置已应用；采集保持停止"); this.publish(); }
      void this.upload();
    };
  }
  async setSyncPaused(paused:boolean):Promise<void> {
    this.config={...this.config,syncPaused:paused};
    if(paused){this.uploadAbort?.abort();this.heartbeatAbort?.abort();while(this.uploading||this.heartbeatInFlight)await new Promise(resolve=>setTimeout(resolve,25));}
    this.publish();if(!paused)void this.upload();
  }
  updateConfig(config: Config): void {
    // Config edits cannot change a privacy policy in the middle of capture.
    if (this.running || this.capturing) throw new Error(moteText("先停止采集，再修改配置"));
    this.uploadAbort?.abort();

    if (config.token !== this.config.token || config.serverUrl !== this.config.serverUrl || config.deviceId !== this.config.deviceId || config.authSignedOut !== this.config.authSignedOut) this.authorizationGeneration++;
    this.captureConfigGeneration++;this.lastImageFeatures=undefined;this.lastImageScopeKey=undefined;this.lastImageAxTextHash=undefined;this.lastAxOnlyScopeKey=undefined;this.lastAxOnlyTextHash=undefined;this.lastUiPageScopeKey=undefined;this.lastUiPageHash=undefined;this.lastScreenshotByPage.clear();this.lastImageAt=undefined;this.batteryPaused=false;this.batteryChecked=false;
    this.config = config;
    this.queue.setConnection(config);
    this.publish();
  }
  async start(): Promise<void> {
    if (this.closed || this.connectionHeld) throw new Error(moteText("正在应用设置或退出，稍后重试"));
    if (this.running) return;
    if (this.capturing) throw new Error(moteText("正在结束上一轮采集，稍后再试"));
    if (currentPlatform !== 'macos') throw new Error(moteText("此 MVP 只支持 macOS 采集；Windows/Linux 需要接入可靠前台应用识别后才可启用"));
    const intent = this.stopIntent;
    await this.capturePolicy.load();
    if (this.running || this.closed || this.connectionHeld || this.stopIntent !== intent) return;
    void this.events?.record('CAPTURE', 'STARTED');
    this.running = true; this.daemonSleeping = false; this.batteryPaused = false; this.batteryChecked = false;
    this.state = 'capturing'; this.message = moteText("已开启；按应用级别记录，完整内容先经过本地隐私过滤");
    this.invalidateAnchor();this.lastImageFeatures=undefined;this.lastImageScopeKey=undefined;this.lastImageAxTextHash=undefined;this.lastAxOnlyScopeKey=undefined;this.lastAxOnlyTextHash=undefined;this.lastUiPageScopeKey=undefined;this.lastUiPageHash=undefined;this.lastScreenshotByPage.clear();this.lastImageAt=undefined;
    this.powerDegrade.reset();
    this.syncDaemonWatch();
    this.publish(); void this.capture('fallback'); void this.sendHeartbeat();
  }
  stop(): void {
    this.stopIntent++;
    void this.events?.record('CAPTURE', 'STOPPED');
    this.running = false; this.daemonSleeping = false; this.batteryPaused = false; this.batteryChecked = false;
    this.lastBrowserObservation = undefined;
    this.invalidateAnchor(); this.powerDegrade.reset();
    this.clearDebounce();
    this.captureAbort?.abort();
    if (this.timer) clearTimeout(this.timer);
    this.syncDaemonWatch();
    this.state = 'stopped'; this.message = moteText("采集已停止；本地记录保留，同步按设置独立运行"); this.publish(); void this.sendHeartbeat();
  }
  async settleCapture(): Promise<void> {
    while (this.capturing || this.pendingDurationSeals > 0) await new Promise(resolve => setTimeout(resolve, 25));
    if (this.closed) await this.capturePolicy.settle();
  }
  shutdown(): void {
    this.closed = true; this.shutdownAbort.abort(); this.heartbeatAbort?.abort();
    this.running = false; this.captureAbort?.abort(); this.uploadAbort?.abort();
    this.clearDebounce();
    void this.daemon?.setWatch({ enabled: false, observeWindows: false }).catch(() => undefined);
    for (const unsub of this.daemonUnsubs) unsub();
    this.daemonUnsubs = [];
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.uploadTimer) { clearInterval(this.uploadTimer); this.uploadTimer = undefined; }
    if (this.heartbeatTimer) { clearInterval(this.heartbeatTimer); this.heartbeatTimer = undefined; }
    if (this.powerWatchersBound) {
      powerMonitor.off('lock-screen', this.onLockScreen);
      powerMonitor.off('unlock-screen', this.onUnlockScreen);
      powerMonitor.off('suspend', this.onSuspend);
      powerMonitor.off('resume', this.onResume);
      this.powerWatchersBound = false;
    }
    void this.diagnostics?.close();
  }
  requireRecovery(message: string): void { this.shutdown(); this.state = 'error'; this.message = message; this.publish(); }
  async retry(): Promise<void> { if (this.closed || this.connectionHeld) return; await this.queue.resetRetries(); await this.upload(true); await this.sendHeartbeat(true); }
  private async finalImage(image: NativeImage, rectangles: Config['masks']): Promise<NativeImage> {
    const { width, height } = image.getSize();
    return nativeImage.createFromBitmap(Buffer.from(await imageWork.run<Uint8Array>({ kind: 'mask', bytes: image.toBitmap(), width, height, rectangles })), { width, height });
  }
  private async encodeImage(image: NativeImage, quality: number): Promise<Buffer> {
    const { width, height } = image.getSize();
    return Buffer.from(await imageWork.run<Uint8Array>({ kind: 'jpeg', bytes: image.toBitmap(), width, height, quality }));
  }
  private async capture(trigger: CaptureTrigger = 'fallback'): Promise<void> {
    if (!this.running || this.capturing) return;
    this.capturing = true;
    // Clear cached browser URL at the start of every capture cycle so early returns
    // (duration-only, excluded app, locked/stale AX) never expose a stale URL.
    this.lastBrowserObservation = undefined;
    const startedAt = Date.now();
    const cfg = this.config,captureGeneration=this.captureConfigGeneration;
    let inferenceMs = 0, ocrMs = 0;
    let stage: EventStage = 'CAPTURE';
    const abort = this.captureAbort = new AbortController();
    const valid = () => this.running && this.captureConfigGeneration===captureGeneration && !abort.signal.aborted && !this.locked && !this.sleeping && !this.daemonSleeping;
    try {
      if (this.locked || this.sleeping || this.daemonSleeping || powerMonitor.getSystemIdleState(60) === 'locked') { this.pause(moteText("锁屏或休眠中，暂停采集")); return; }
      if (cfg.idlePauseSeconds > 0 && powerMonitor.getSystemIdleTime() >= cfg.idlePauseSeconds) { this.pause(moteText("已达到空闲阈值，暂停采集；操作电脑后恢复")); return; }
      let powerSnapshot: { onBattery?: boolean; batteryPercent?: number; charging?: boolean } | undefined;
      if (this.batteryPolicyEnabled(cfg)) {
        powerSnapshot = await readPowerState(this.helperPath, abort.signal, this.daemon);
        if (powerSnapshot.onBattery === undefined || (cfg.batteryPauseBelowPct > 0 && powerSnapshot.batteryPercent === undefined)) {
          this.batteryPaused = true; this.batteryChecked = true;
          this.powerDegrade.notePause();
          this.pause(moteText("无法确认电量，按你启用的电量策略暂停"));
          return;
        }
        if (powerSnapshot.onBattery && (cfg.pauseOnBattery || (powerSnapshot.batteryPercent ?? 100) <= cfg.batteryPauseBelowPct)) {
          this.batteryPaused = true; this.batteryChecked = true;
          this.powerDegrade.notePause();
          this.pause(moteText("已达到你设置的电量暂停条件"));
          return;
        }
      }
      this.batteryPaused = false;
      this.batteryChecked = true;
      // Notifications have their own opt-in; default-excluded password managers must not silence Notification Center.
      if (cfg.notificationCollectionEnabled && collectionForApp('com.apple.notificationcenterui', cfg).structured) {
        const visible=await readVisibleNotifications(this.helperPath,abort.signal,this.daemon);
        const observedAt=new Date().toISOString();
        for(const text of visible){
          const key=createHash('sha256').update(text).digest('hex');if(this.notificationSeen.has(key))continue;
          if(this.capturePolicy.shouldDropNotification('com.apple.notificationcenterui', text))continue;
          const gate=await reviewUpload(uploadGateConfig(cfg.uploadGate),async()=>text);
          if(gate==='drop')continue;
          if(!valid())return;
          await this.queue.enqueue({id:randomUUID(),deviceId:cfg.deviceId,deviceName:cfg.deviceName,platform:currentPlatform,capturedAt:observedAt,durationMs:0,source:'notification',appId:'com.apple.notificationcenterui',appName:'Notification Center',ocrText:'',privacy:{excluded:false,redacted:false,mode:'none',collection:'content',reason:gate==='hold'?'upload review pending':'explicit notification text rules'},metadata:{version:1,observedAt,collector:{method:'accessibility'},observation:{sessionId:this.notificationSession,elapsedRealtimeMs:Math.floor(process.uptime()*1000)},notification:{action:'posted',notificationKey:key,postedAt:observedAt,ongoing:false,groupSummary:false,text}}},undefined,gate==='hold');
          this.notificationSeen.add(key);
        }
        if(this.notificationSeen.size>1000)this.notificationSeen=new Set([...this.notificationSeen].slice(-500));
      }
      // Snapshot anchor version BEFORE awaiting foreground RPC so intervening activation
      // events that arrive in the same stdout batch prevent stale anchor rewinds.
      const anchorVersionBeforeForeground = this.sampleAnchorVersion;
      const foreground = await foregroundApplication(this.helperPath, abort.signal, this.daemon);
      if (!valid()) return;
      const selected = this.effectiveCollection(foreground.appId, cfg);
      if (!selected.duration&&!selected.screenshots&&!selected.structured) { this.pause(moteText("当前应用设置为不记录，已跳过本次采样")); return; }
      this.state = 'capturing'; this.message = moteText("已开启；按应用级别记录，完整内容先经过本地隐私过滤"); this.publish();
      const observationId=randomUUID(),at=new Date(startedAt).toISOString();
      const observation={id:observationId,selected:{...selected}};
      const base={deviceId:cfg.deviceId,deviceName:cfg.deviceName,platform:currentPlatform,capturedAt:at,appId:foreground.appId,appName:foreground.appName};
      const sameForeground=async()=>{const after=await foregroundApplication(this.helperPath,abort.signal,this.daemon);return valid()&&after.appId===foreground.appId&&after.pid===foreground.pid&&!this.capturePolicy.isCentralExcludedApp(after.appId);};
      let durationMetadata: import('@mote/shared').RecordMetadata | undefined;
      // Duration is the sole usage accumulator. It does not require window or content access.
      if(selected.duration){
        durationMetadata=cfg.metadataEnabled?await collectRecordMetadata(this.helperPath,this.queue.directory,undefined,abort.signal,this.daemon):undefined;
        const stillSame = await sameForeground();
        if(!stillSame||durationMetadata?.state?.screenLocked){
          if(durationMetadata?.state?.screenLocked||this.sampleAnchorVersion===anchorVersionBeforeForeground)this.invalidateAnchor();
          return;
        }
        // Only seal and advance if no intervening OS transition already mutated the anchor
        // and the foreground monotonic timestamp never rewinds a newer anchor.
        const wouldRewind = this.lastSample?.monotonicMs !== undefined && foreground.monotonicMs !== undefined && foreground.monotonicMs < this.lastSample.monotonicMs;
        if (this.sampleAnchorVersion === anchorVersionBeforeForeground && !wouldRewind) {
          let durationMs = 0;
          if (this.lastSample?.appId === foreground.appId) {
            if (foreground.monotonicMs !== undefined && this.lastSample.monotonicMs !== undefined) {
              const delta = foreground.monotonicMs - this.lastSample.monotonicMs;
              const maxContinuousGap = Math.max(MAX_DURATION_SEGMENT_MS, cfg.intervalMs * 3);
              durationMs = delta > 0 && delta <= maxContinuousGap ? Math.min(MAX_DURATION_SEGMENT_MS, this.durationMaxSegmentMs, delta) : 0;
            } else {
              durationMs = Math.max(0, Math.min(cfg.intervalMs, startedAt - this.lastSample.at));
            }
          }
          // Atomically advance anchor BEFORE awaiting durable enqueue so activation events
          // arriving mid-write cannot double-count or be overwritten by stale completions.
          this.lastSample={at:startedAt,monotonicMs:foreground.monotonicMs,appId:foreground.appId,appName:foreground.appName};
          const claimedVersion = ++this.sampleAnchorVersion;
          const activityEvent: CaptureEvent = {...base,id:randomUUID(),durationMs,source:'activity',privacy:{excluded:false,redacted:false,mode:'none',collection:'activity'},metadata:{...durationMetadata,version:1,observedAt:at,capture:{intervalMs:cfg.intervalMs},captureObservation:observation}};
          try {
            await this.enqueueActivitySerialized(activityEvent, captureGeneration, { propagateError: true });
          } catch (error) {
            if (this.sampleAnchorVersion === claimedVersion) this.invalidateAnchor();
            throw error;
          }
        }
      }else if(this.lastSample?.appId===foreground.appId)this.invalidateAnchor();
      if(!valid())return;

      // Power / thermal degradation only shrinks selected screenshot capture and never adds channels.
      let effectiveSelected = selected;
      let powerDegraded = false;
      if (selected.screenshots && (this.daemon || cfg.lowPowerDegradeEnabled === true)) {
        const power = powerSnapshot ?? await readPowerState(this.helperPath, abort.signal, this.daemon).catch(() => ({}));
        const deviceState = durationMetadata?.state ?? (this.daemon ? (await readDeviceMetadata(this.helperPath, abort.signal, this.daemon).catch(() => undefined))?.state : undefined);
        const decision = this.powerDegrade.evaluate({
          pauseOnBattery: cfg.pauseOnBattery,
          batteryPauseBelowPct: cfg.batteryPauseBelowPct,
          lowPowerDegradeEnabled: cfg.lowPowerDegradeEnabled,
          power,
          thermalState: deviceState?.thermalState,
          powerSave: deviceState?.powerSave,
        });
        if (decision.action === 'pause') {
          this.batteryPaused = true; this.batteryChecked = true;
          this.pause(decision.reason === 'battery_unknown' ? moteText("无法确认电量，按你启用的电量策略暂停") : moteText("已达到你设置的电量暂停条件"));
          return;
        }
        powerDegraded = decision.action === 'degrade';
        effectiveSelected = applyDegradedChannels(selected, powerDegraded);
      }

      if (!effectiveSelected.screenshots && !effectiveSelected.structured) {
        this.state = 'capturing'; this.publish(); void this.upload(); return;
      }

      // Unified Mac v2 daemon path: generic AX + fail-closed 3-state browser incognito +
      // window-bound ScreenCaptureKit positive inclusion + rejected-input pixel masking +
      // mandatory on-device Apple Vision pixel secret inspection.
      if (this.daemon) {
        const foregroundIsBrowser = isBrowserAppId(foreground.appId);
        // Fence the ENTIRE AX-to-screenshot flow from before AX extraction so same-app
        // window switches or drags can never apply stale masks to a new window/display.
        const focusGenBeforeAx = this.focusGeneration;
        let ax: NativeAxContextResult | undefined;
        if (effectiveSelected.structured || effectiveSelected.screenshots) {
          ax = await captureAxContextNative(this.daemon, {
            pid: foreground.pid,
            appId: foreground.appId,
            masks: cfg.masks,
            includeText: effectiveSelected.structured,
          }, abort.signal);
          if (!valid()) return;
          if (this.focusGeneration !== focusGenBeforeAx) {
            this.scheduleDebouncedCapture(this.eventDebounceMs, 'window_changed');
            this.state = 'capturing'; this.publish(); void this.upload(); return;
          }
          if (ax.status === 'stale_app' || ax.status === 'locked') {
            this.state = 'capturing'; this.publish(); void this.upload(); return;
          }
        }

        // Strict fail-closed 3-state browser privacy & host-exclusion guard:
        // EVERY browser observation requires verified `normal` state (never allows `permission_required`,
        // `failed`, `private`, `unknown`, or excluded/unavailable host when exclusions exist).
        if (foregroundIsBrowser) {
          if (ax?.status !== 'ok' || ax.browserPrivateState !== 'normal') {
            this.lastBrowserObservation = undefined;
            this.state = 'capturing'; this.publish(); void this.upload(); return;
          }
          if (matchesExcludedBrowserHost(ax.browserUrl, cfg.excludedBrowserHosts)) {
            this.lastBrowserObservation = undefined;
            this.state = 'capturing'; this.publish(); void this.upload(); return;
          }
          this.lastBrowserObservation = ax.browserUrl
            ? { appId: foreground.appId, url: ax.browserUrl, observedAtMs: Date.now() }
            : undefined;
        } else {
          this.lastBrowserObservation = undefined;
        }

        const axOk = ax?.status === 'ok' ? ax : undefined;
        const axText = effectiveSelected.structured && axOk ? axOk.text.trim() : '';
        const windowTitle = axOk?.windowTitle ?? '';
        const browserUrl = axOk?.browserUrl;
        const axIdentityHash = createHash('sha256').update(JSON.stringify([windowTitle, browserUrl ?? '', axText])).digest('hex');
        const merged = mergeNormalizedMasks(cfg.masks, axOk?.rejectedMasks ?? [], 100);
        const mergedMasks = merged.masks;

        // Dual-layer macOS structured capture (L1 declarative uiPageRules + L2 mote.semantic-tree).
        // Emits schema-valid `ui_page` v3 and applies deterministic adaptive screenshot suppression
        // when structured AX capture is complete and healthy.
        let structuredUiPageAttempted = false;
        let structuredUiPageSaved = false;
        let structuredUiPageTextChars = 0;
        let structuredUiPageTruncated = Boolean(axOk?.truncated);
        if (effectiveSelected.structured && axOk?.nodes && axOk.nodes.length > 0) {
          structuredUiPageAttempted = true;
          const extracted = extractMacStructuredPages({
            appId: foreground.appId,
            windowTitle,
            browserUrl,
            observedAt: at,
            truncated: axOk.truncated,
            nodes: axOk.nodes,
            rules: this.capturePolicy.effectiveRulePacks(cfg.uiPageRules ?? []),
          });
          if (extracted && extracted.pages.length > 0) {
            const combinedPageText = extracted.pages.map(page => uiPageText(page)).join('\n');
            const pageReview = await reviewContentUpload(uploadGateConfig(cfg.uploadGate), {
              text: combinedPageText,
              windowTitle,
              browserUrl,
              hasImage: false,
            });
            if (!valid() || this.focusGeneration !== focusGenBeforeAx) return;
            if (pageReview.decision === 'drop') {
              this.state = 'capturing'; this.publish(); void this.upload(); return;
            }
            if (pageReview.redacted) {
              if (pageReview.text.trim()) {
                const meta = cfg.metadataEnabled ? await collectRecordMetadata(this.helperPath, this.queue.directory, 'accessibility', abort.signal, this.daemon) : undefined;
                if (valid() && !meta?.state?.screenLocked && await sameForeground() && this.focusGeneration === focusGenBeforeAx) {
                  await this.queue.enqueue({
                    ...base,
                    id: randomUUID(),
                    durationMs: 0,
                    source: 'screen',
                    ...(pageReview.windowTitle ? { windowTitle: pageReview.windowTitle } : {}),
                    ocrText: pageReview.text,
                    ocr: { status: 'completed', updatedAt: at },
                    privacy: { excluded: false, redacted: true, mode: 'local', collection: 'content', reason: pageReview.decision === 'hold' ? 'upload review pending' : 'secret redacted in accessibility text; screenshot suppressed' },
                    metadata: {
                      ...meta,
                      version: 1,
                      observedAt: at,
                      collector: { method: 'accessibility' },
                      captureObservation: observation,
                      capture: { intervalMs: cfg.intervalMs, ...(axOk.displayId ? { displayId: axOk.displayId } : {}), ...(pageReview.browserUrl ? { browserUrl: pageReview.browserUrl } : {}), trigger, textSource: 'ax', ocrEnabled: false, maskCount: mergedMasks.length },
                    },
                  }, undefined, pageReview.decision === 'hold');
                  this.lastCaptureAt = at;
                }
              }
              this.state = 'capturing'; this.publish(); void this.upload(); return;
            }
            structuredUiPageTextChars = combinedPageText.length;
            structuredUiPageTruncated = structuredUiPageTruncated || extracted.pages.some(p => p.truncated);
            const uiScopeKey = dedupeScopeKey(foreground.appId, axOk.displayId ?? 'ax', captureGeneration);
            const uiHash = createHash('sha256').update(JSON.stringify([windowTitle, browserUrl ?? '', combinedPageText])).digest('hex');
            const duplicateUiPage = this.lastUiPageScopeKey === uiScopeKey && this.lastUiPageHash === uiHash;
            if (!duplicateUiPage) {
              const pageMeta = cfg.metadataEnabled
                ? await collectRecordMetadata(this.helperPath, this.queue.directory, 'accessibility', abort.signal, this.daemon)
                : undefined;
              if (!valid() || pageMeta?.state?.screenLocked || !await sameForeground() || this.focusGeneration !== focusGenBeforeAx) return;
              for (const page of extracted.pages) {
                const uiEvent: CaptureEvent = {
                  ...base,
                  id: randomUUID(),
                  durationMs: 0,
                  source: 'ui_page',
                  ocrText: uiPageText(page),
                  privacy: {
                    excluded: false,
                    redacted: mergedMasks.length > 0,
                    mode: 'local',
                    collection: 'content',
                    reason: pageReview.decision === 'hold' ? 'upload review pending' : `mac ${extracted.layer} accessibility structured capture`,
                  },
                  metadata: {
                    ...pageMeta,
                    version: 1,
                    observedAt: at,
                    collector: { method: 'accessibility' },
                    captureObservation: observation,
                    uiPage: page,
                  },
                };
                stage = 'QUEUE';
                await this.queue.enqueue(uiEvent, undefined, pageReview.decision === 'hold');
              }
              this.lastUiPageScopeKey = uiScopeKey;
              this.lastUiPageHash = uiHash;
              this.lastCaptureAt = at;
              structuredUiPageSaved = true;
            } else if (duplicateUiPage) {
              structuredUiPageSaved = true;
            }
          }
        }

        if (structuredUiPageAttempted && effectiveSelected.screenshots) {
          const pageKey = `${foreground.appId}:${windowTitle}`;
          const lastShotAt = this.lastScreenshotByPage.get(pageKey);
          const adaptiveDecision = decideAdaptiveScreenshot({
            platform: 'macos',
            appId: foreground.appId,
            structuredSucceeded: structuredUiPageSaved,
            structuredTextChars: structuredUiPageTextChars,
            truncated: structuredUiPageTruncated,
            emptyTree: !axOk?.nodes?.length,
            largestMediaAreaRatio: axOk?.largestMediaAreaRatio ?? 0,
            ...(lastShotAt !== undefined ? { lastScreenshotAgeMs: Math.max(0, startedAt - lastShotAt) } : {}),
          }, this.capturePolicy.current());
          if (!adaptiveDecision.takeScreenshot) {
            this.state = 'capturing'; this.publish(); void this.upload(); return;
          }
        }

        const enqueueTextOnlyScreen = async (
          text: string,
          title: string,
          url: string | undefined,
          redacted: boolean,
          held: boolean,
          displayId: string | undefined,
          textSource: CaptureTextSource,
          reason: string,
        ) => {
          const cleanText = text.trim();
          if (!cleanText || !selected.structured) return;
          const axScopeKey = dedupeScopeKey(foreground.appId, displayId ?? 'ax', captureGeneration);
          // Include page identity (windowTitle + browserUrl) alongside text so navigating to a
          // distinct page with identical extracted text is never falsely deduplicated.
          const textHash = createHash('sha256').update(JSON.stringify([title, url ?? '', cleanText])).digest('hex');
          if (this.lastAxOnlyScopeKey === axScopeKey && this.lastAxOnlyTextHash === textHash) return;
          const metadata = cfg.metadataEnabled ? await collectRecordMetadata(this.helperPath, this.queue.directory, 'accessibility', abort.signal, this.daemon) : undefined;
          if (!valid() || metadata?.state?.screenLocked || !await sameForeground()) return;
          const event: CaptureEvent = {
            ...base,
            id: randomUUID(),
            durationMs: 0,
            source: 'screen',
            ...(title ? { windowTitle: title } : {}),
            ocrText: cleanText,
            ocr: { status: 'completed', updatedAt: at },
            privacy: { excluded: false, redacted: redacted || mergedMasks.length > 0, mode: 'local', collection: 'content', reason: held ? 'upload review pending' : reason },
            metadata: {
              ...metadata,
              version: 1,
              observedAt: at,
              collector: { method: 'accessibility' },
              captureObservation: observation,
              capture: {
                intervalMs: cfg.intervalMs,
                ...(displayId ? { displayId } : {}),
                ...(url ? { browserUrl: url } : {}),
                trigger,
                textSource,
                ocrEnabled: false,
                maskCount: mergedMasks.length,
              },
            },
          };
          stage = 'QUEUE';
          await this.queue.enqueue(event, undefined, held);
          this.lastAxOnlyScopeKey = axScopeKey;
          this.lastAxOnlyTextHash = textHash;
          this.lastCaptureAt = at;
        };

        // Image-less AX-only screen observation when screenshots are disabled or thermally degraded.
        if (!effectiveSelected.screenshots) {
          if (!structuredUiPageSaved && axText) {
            const review = await reviewContentUpload(uploadGateConfig(cfg.uploadGate), {
              text: axText, windowTitle, browserUrl, hasImage: false,
            });
            if (!valid()) return;
            if (review.decision !== 'drop' && review.text.trim()) {
              await enqueueTextOnlyScreen(
                review.text, review.windowTitle, review.browserUrl, review.redacted,
                review.decision === 'hold', axOk?.displayId, 'ax',
                'generic accessibility text capture',
              );
            }
          }
          this.state = 'capturing'; this.publish(); void this.upload(); return;
        }

        if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
          if (axText && selected.structured) {
            const review = await reviewContentUpload(uploadGateConfig(cfg.uploadGate), {
              text: axText, windowTitle, browserUrl, hasImage: false,
            });
            if (valid() && review.decision !== 'drop' && review.text.trim()) {
              await enqueueTextOnlyScreen(
                review.text, review.windowTitle, review.browserUrl, review.redacted,
                review.decision === 'hold', axOk?.displayId, 'ax',
                'generic accessibility text capture',
              );
            }
          }
          this.state = 'permission_required'; this.message = moteText("录屏未授权，仅应用活动可采。打开系统权限设置。");
          void this.events?.record('CAPTURE', 'PERMISSION'); this.publish(); return;
        }

        // Fail closed on incomplete AX input masking, mask cap overflow, or missing window/display binding:
        // never persist unmasked or unbound screenshot pixels.
        const maskAndWindowBound = Boolean(
          axOk &&
          axOk.maskCoverageComplete &&
          !merged.overflowed &&
          axOk.windowId !== undefined &&
          axOk.displayId !== undefined,
        );
        if (!maskAndWindowBound) {
          if (axText && selected.structured) {
            const review = await reviewContentUpload(uploadGateConfig(cfg.uploadGate), {
              text: axText, windowTitle, browserUrl, hasImage: false,
            });
            if (valid() && review.decision !== 'drop' && review.text.trim()) {
              await enqueueTextOnlyScreen(
                review.text, review.windowTitle, review.browserUrl, review.redacted,
                review.decision === 'hold', axOk?.displayId, 'ax',
                'incomplete input masking; screenshot suppressed',
              );
            }
          }
          this.state = 'capturing'; this.publish(); void this.upload(); return;
        }

        if (!valid() || !await sameForeground() || this.focusGeneration !== focusGenBeforeAx) return;

        const filter = deriveScreenCaptureAppFilter(cfg, this.capturePolicy.syncedExcludedApps());
        const captured = await captureScreenNative(this.daemon, {
          pid: foreground.pid,
          appId: foreground.appId,
          expectedWindowId: axOk!.windowId,
          expectedDisplayId: axOk!.displayId,
          expectedDisplayBounds: axOk!.displayBounds,
          expectedWindowBounds: axOk!.windowBounds,
          expectedFocusEpoch: axOk!.focusEpoch,
          ...filter,
          masks: mergedMasks,
          captureMaxSide: cfg.captureMaxSide,
          jpegQuality: cfg.jpegQuality,
        }, abort.signal);
        if (!valid()) return;
        // Reject frames acquired across an intervening focus/window change or mismatched display.
        if (this.focusGeneration !== focusGenBeforeAx || (captured.status === 'ok' && axOk!.displayId && captured.displayId !== axOk!.displayId)) {
          this.scheduleDebouncedCapture(this.eventDebounceMs, 'window_changed');
          this.state = 'capturing'; this.publish(); void this.upload(); return;
        }
        if (captured.status === 'permission_required') {
          this.state = 'permission_required'; this.message = moteText("录屏未授权，仅应用活动可采。打开系统权限设置。");
          void this.events?.record('CAPTURE', 'PERMISSION'); this.publish(); return;
        }
        if (captured.status === 'display_unknown' || captured.status === 'excluded' || captured.status === 'stale_app' || captured.status === 'stale_display' || captured.status === 'coalesced') {
          if (captured.status === 'stale_display') this.scheduleDebouncedCapture(this.eventDebounceMs, 'window_changed');
          if (captured.status === 'display_unknown' && axText && selected.structured) {
            const review = await reviewContentUpload(uploadGateConfig(cfg.uploadGate), {
              text: axText, windowTitle, browserUrl, hasImage: false,
            });
            if (valid() && review.decision !== 'drop' && review.text.trim()) {
              await enqueueTextOnlyScreen(
                review.text, review.windowTitle, review.browserUrl, review.redacted,
                review.decision === 'hold', axOk?.displayId, 'ax',
                'generic accessibility text capture',
              );
            }
          }
          this.state = 'capturing'; this.publish(); void this.upload(); return;
        }
        if (captured.status !== 'ok') {
          throw new Error(moteText("无法获取主屏截图，本次采集已跳过"));
        }
        if (captured.jpeg.length > MAX_IMAGE_BYTES) throw new Error(moteText("截图超出单张大小限制，本次采集已跳过"));

        const mode = cfg.imageDedupeMode ?? 'balanced';
        const scopeKey = dedupeScopeKey(foreground.appId, captured.displayId, captureGeneration);
        const features = mode === 'off' ? undefined : captured.features;
        const visualDuplicate = Boolean(
          features &&
          this.lastImageScopeKey === scopeKey &&
          duplicateImage(this.lastImageFeatures, features, mode) &&
          this.lastImageAt !== undefined &&
          startedAt - this.lastImageAt <= Math.max(cfg.intervalMs * 2, 60000),
        );
        const axIdentityUnchanged = axIdentityHash === (this.lastImageAxTextHash ?? '');
        // Never let visual dedupe suppress changed AX text, window title, or browser URL!
        if (visualDuplicate && axIdentityUnchanged) {
          this.lastImageAt = startedAt; this.publish(); void this.upload(); return;
        }

        // Mandatory pixel secret & blockedText inspection on every screenshot via on-device Apple Vision OCR.
        // Separate privacy inspection from AX extraction: even rich AX cannot see secrets rendered inside images/canvases.
        let visionText = '';
        let ocrErrored = false;
        let ocrStatus: 'completed' | 'disabled' | 'failed' = 'disabled';
        const ocrStarted = Date.now();
        try {
          visionText = (await recognizeText(this.helperPath, captured.jpeg, abort.signal, this.daemon)).trim();
          ocrMs += Date.now() - ocrStarted;
          ocrStatus = 'completed';
        } catch (ocrErr) {
          if (abort.signal.aborted) throw ocrErr;
          ocrErrored = true;
          ocrStatus = axText ? 'completed' : 'failed';
        }

        // Inspect full, untruncated AX text AND full, untruncated Vision pixel text BEFORE
        // combining/truncating to the 100k storage limit so tail secrets/blocked terms can never slip through.
        const combined = combineAxAndVisionText(axText, visionText);
        const gateCfg = uploadGateConfig(cfg.uploadGate);
        const review = await reviewContentUpload(gateCfg, {
          text: combined.text,
          extraTexts: [axText, visionText],
          windowTitle,
          browserUrl,
          hasImage: true,
          imageOcrFailed: ocrErrored,
        });
        if (!valid() || this.focusGeneration !== focusGenBeforeAx) return;
        if (review.decision === 'drop') { this.publish(); return; }

        // If a secret was detected OR pixel OCR inspection failed, NEVER persist or upload raw screenshot pixels.
        if (review.dropImage) {
          if (review.text.trim() && selected.structured && axText) {
            const axOnlyReview = await reviewContentUpload(gateCfg, {
              text: axText, windowTitle, browserUrl, hasImage: false,
            });
            if (valid() && axOnlyReview.decision !== 'drop' && axOnlyReview.text.trim()) {
              await enqueueTextOnlyScreen(
                axOnlyReview.text, axOnlyReview.windowTitle, axOnlyReview.browserUrl, true,
                review.decision === 'hold' || axOnlyReview.decision === 'hold',
                captured.displayId, 'ax',
                ocrErrored ? 'pixel inspection unavailable; screenshot dropped' : 'secret detected; screenshot dropped',
              );
            }
          }
          this.state = 'capturing'; this.publish(); void this.upload(); return;
        }

        const metadata = cfg.metadataEnabled ? await collectRecordMetadata(this.helperPath, this.queue.directory, 'screen_capture', abort.signal, this.daemon) : undefined;
        if (!valid() || metadata?.state?.screenLocked || !await sameForeground() || this.focusGeneration !== focusGenBeforeAx) return;

        const event: CaptureEvent = {
          ...base,
          id: randomUUID(),
          durationMs: 0,
          source: 'screen',
          ...(review.windowTitle ? { windowTitle: review.windowTitle } : {}),
          imageMime: 'image/jpeg',
          ocrText: review.text,
          ocr: { status: ocrStatus, updatedAt: at },
          privacy: {
            excluded: false,
            redacted: review.redacted || mergedMasks.length > 0,
            mode: 'local',
            collection: 'content',
            reason: review.decision === 'hold' ? 'upload review pending' : 'explicit screenshot channel and mask rules',
          },
          metadata: {
            ...metadata,
            version: 1,
            observedAt: at,
            captureObservation: observation,
            capture: {
              intervalMs: cfg.intervalMs,
              width: captured.width,
              height: captured.height,
              displayScale: captured.displayScale,
              displayId: captured.displayId,
              ...(review.browserUrl ? { browserUrl: review.browserUrl } : {}),
              trigger,
              textSource: combined.textSource,
              ocrEnabled: ocrStatus === 'completed',
              maskCount: mergedMasks.length,
            },
          },
        };
        stage = 'QUEUE'; await this.queue.enqueue(event, captured.jpeg, review.decision === 'hold');
        this.lastImageFeatures = features; this.lastImageScopeKey = scopeKey; this.lastImageAxTextHash = axIdentityHash;
        this.lastImageAppId = foreground.appId; this.lastImageAt = startedAt; this.lastCaptureAt = at;
        const pageKey = `${foreground.appId}:${windowTitle}`;
        this.lastScreenshotByPage.set(pageKey, startedAt);
        if (this.lastScreenshotByPage.size > 32) {
          const oldest = this.lastScreenshotByPage.keys().next().value;
          if (oldest !== undefined) this.lastScreenshotByPage.delete(oldest);
        }
        this.diagnostics?.recordCapture({ outcome: 'saved', imageBytes: captured.jpeg.length, inferenceMs, ocrMs, durationMs: Date.now() - startedAt });
        this.state = 'capturing'; this.publish(); void this.upload();
        return;
      }

      // Non-daemon fallback path (used in legacy Electron unit tests without daemon).
      if (!effectiveSelected.screenshots) { this.state = 'capturing'; this.publish(); void this.upload(); return; }
      if (systemPreferences.getMediaAccessStatus('screen') !== 'granted') {
        this.state = 'permission_required'; this.message = moteText("录屏未授权，仅应用活动可采。打开系统权限设置。");
        void this.events?.record('CAPTURE', 'PERMISSION'); this.publish(); return;
      }
      if (!valid() || !await sameForeground()) return;
      const before = await activeApplication(this.helperPath, abort.signal);
      if (!valid()||before.appId !== foreground.appId || before.pid !== foreground.pid || !this.effectiveCollection(before.appId,cfg).screenshots || !permitsVisibleContent(before.visibleAppIds, before.unknownVisibleWindows, cfg)) return;
      const display = screen.getPrimaryDisplay();
      const scale = Math.min(1, cfg.captureMaxSide / Math.max(display.size.width, display.size.height));
      const sources = await desktopCapturer.getSources({ types: ['screen'], thumbnailSize: { width: Math.round(display.size.width * scale), height: Math.round(display.size.height * scale) }, fetchWindowIcons: false });
      const source = sources.find(s => s.display_id === String(display.id));
      if (!source || source.thumbnail.isEmpty()) throw new Error(moteText("无法获取主屏截图，本次采集已跳过"));
      const after = await activeApplication(this.helperPath, abort.signal);
      if (!valid()||before.appId!==after.appId||before.pid!==after.pid||!permitsVisibleContent(after.visibleAppIds,after.unknownVisibleWindows,cfg)||before.visibleAppIds.join('\n')!==after.visibleAppIds.join('\n')||before.unknownVisibleWindows!==after.unknownVisibleWindows) return;
      const sanitized = await this.finalImage(source.thumbnail, cfg.masks);
      const jpeg = await this.encodeImage(sanitized, cfg.jpegQuality);
      if (jpeg.length > MAX_IMAGE_BYTES) throw new Error(moteText("截图超出单张大小限制，本次采集已跳过"));
      const mode = cfg.imageDedupeMode ?? 'balanced';
      const size=sanitized.getSize();
      const dedupeScale=mode!=='off'&&mode!=='exact'&&Math.max(size.width,size.height)>96?96/Math.max(size.width,size.height):1;
      const sample=dedupeScale<1?sanitized.resize({width:Math.max(1,Math.floor(size.width*dedupeScale)),height:Math.max(1,Math.floor(size.height*dedupeScale))}):sanitized;
      const features=mode==='off'?undefined:imageFeatures(sample.toBitmap(),sample.getSize().width,sample.getSize().height);
      const scopeKey = dedupeScopeKey(foreground.appId, String(display.id), captureGeneration);
      if(features&&this.lastImageScopeKey===scopeKey&&duplicateImage(this.lastImageFeatures,features,mode)&&this.lastImageAppId===foreground.appId&&this.lastImageAt!==undefined&&startedAt-this.lastImageAt<=cfg.intervalMs*2){this.lastImageAt=startedAt;this.publish();void this.upload();return;}
      const gate=await reviewUpload(uploadGateConfig(cfg.uploadGate),()=>recognizeText(this.helperPath,jpeg,abort.signal));
      const metadata=cfg.metadataEnabled?await collectRecordMetadata(this.helperPath,this.queue.directory,'screen_capture',abort.signal):undefined;
      if(!valid()||metadata?.state?.screenLocked||!await sameForeground())return;
      if(gate==='drop'){this.publish();return;}
      const event:CaptureEvent={...base,id:randomUUID(),durationMs:0,source:'screen',imageMime:'image/jpeg',ocrText:'',ocr:{status:'disabled'},privacy:{excluded:false,redacted:cfg.masks.length>0,mode:'local',collection:'content',reason:gate==='hold'?'upload review pending':'explicit screenshot channel and mask rules'},metadata:{...metadata,version:1,observedAt:at,captureObservation:observation,capture:{intervalMs:cfg.intervalMs,...sanitized.getSize(),displayScale:display.scaleFactor,ocrEnabled:false,maskCount:cfg.masks.length}}};
      stage='QUEUE';await this.queue.enqueue(event,jpeg,gate==='hold');
      this.lastImageFeatures=features;this.lastImageScopeKey=scopeKey;this.lastImageAppId=foreground.appId;this.lastImageAt=startedAt;this.lastCaptureAt=at;
      this.diagnostics?.recordCapture({outcome:'saved',imageBytes:jpeg.length,inferenceMs,ocrMs,durationMs:Date.now()-startedAt});
      this.state='capturing';this.publish();void this.upload();
    } catch (error) {
      void this.events?.record(stage, failureCode(error, stage), { elapsedMs: Date.now() - startedAt, errorName:safeErrorName(error) });
      this.invalidateAnchor();
      this.diagnostics?.recordCapture({ outcome: 'failed', inferenceMs, ocrMs, durationMs: Date.now() - startedAt });
      if (!this.running || abort.signal.aborted) return;
      if(['ENOSPC','EDQUOT'].includes((error as NodeJS.ErrnoException)?.code??'')){this.stop();this.state='error';}
      else this.state='paused';
      this.message=error instanceof Error?error.message:moteText('采集失败，已跳过本次记录');
      this.publish();
    } finally {
      this.capturing = false;
      const resume = this.captureOnResume && !this.locked && !this.sleeping && !this.daemonSleeping;
      this.captureOnResume = false;
      if (this.running) this.timer = setTimeout(() => void this.capture('fallback'), resume ? 0 : Math.max(1000, cfg.intervalMs - (Date.now() - startedAt)));
    }
  }
  async upload(explicit = false): Promise<void> {
    if (this.closed || this.uploading || this.connectionHeld) return;
    const pending = this.pendingSync();
    const policy = decideSync(this.config, { ...pending, pendingRecords: pending.eligibleRecords }, Date.now(), explicit);
    if (!pending.eligibleRecords && !pending.pendingUpdates && (pending.heldRecords || pending.heldUpdates)) { this.publish(); return; }
    if (!policy.ready) { this.publish(); return; }
    if (!this.queue.binding.matches(this.config)) { this.lastUploadError = moteText("待传队列属于原中央。恢复原连接。"); this.publish(); return; }
    const historyRun = this.history?.begin(this.config, explicit ? 'manual' : 'automatic');
    const onBytes = historyRun ? (bytes: number) => this.history!.addBytes(historyRun, bytes) : undefined;
    this.uploading = true; this.lastUploadError = undefined;
    const abort = this.uploadAbort = new AbortController(),configuration=this.config,generation=this.authorizationGeneration,credential=connectionToken(configuration);
    const current=()=>{abort.signal.throwIfAborted();if(this.closed||this.authorizationGeneration!==generation||connectionToken(this.config)!==credential)throw Error('Capture upload authorization changed');};
    let received = false;
    const acknowledge = async (id: string, observations: number) => {
      current();
      await this.queue.acknowledge(id, observations, configuration.serverUrl, current);
      current();
      received = true;
    };
    this.publish();
    try {
      const captureRounds=this.queue.stats().depth,liveSince=Date.now();let liveBytes=0;
      const flushCaptures=async()=>{
      let sliceBytes=0,completed=0;const sliceStarted=performance.now(),preferSince=liveBytes<16*1024*1024?liveSince:undefined;
      // Bound each flush so the UI and new capture policy changes stay responsive.
      for (let count = 0, limit = Math.min(25,this.queue.stats().depth); count < limit && sliceBytes<4*1024*1024 && (count===0||performance.now()-sliceStarted<15000) && !abort.signal.aborted; count++) {
        let entry: Awaited<ReturnType<DurableQueue['next']>>;
        let attempted: NonNullable<typeof entry>[] = [];
        let uploadStarted = 0;
        const startAttempt = (first: NonNullable<typeof entry>) => {
          entry = first; attempted = [first]; uploadStarted = Date.now();
          void this.events?.record('UPLOAD', 'STARTED');
        };
        if (!configuration.packedUpload) {
          const first = await this.queue.next(Date.now(),preferSince);
          if (!first) break;
          startAttempt(first);
        }
        try {
          if (configuration.packedUpload) {
            const batch = await this.queue.nextBatch(25, Date.now(), preferSince, startAttempt);
            if (!entry) break;
            sliceBytes+=batch.reduce((sum,item)=>sum+Buffer.byteLength(JSON.stringify(item.record.event))+Math.ceil((item.image?.length??0)/3)*4+64,0);
            attempted = batch;
            if (historyRun) this.history!.attempt(historyRun, batch.map(item => captureHistoryItem(item.record.event)));
            const receipts = await uploadCaptureBatch(configuration, batch.map(item => ({ event: item.record.event, image: item.image })), abort.signal, onBytes,
              historyRun ? (id, code) => this.history!.settle(historyRun, id, code === 200 || code === 201, id, code) : undefined);
            let incomplete = false;
            for (const item of batch) {
              const code = receipts.get(item.record.event.id);
              if (historyRun) this.history!.settle(historyRun, item.record.event.id, code === 200 || code === 201, item.record.event.id, code);
              if (code === 200 || code === 201) {
                await acknowledge(item.record.event.id, item.record.event.stateSeries?.samples.length ?? 0);
                if (this.diagnostics?.status().enabled) this.diagnostics.recordUpload(Buffer.byteLength(JSON.stringify({ ...item.record.event, ...(item.image ? {imageBase64: item.image.toString('base64')} : {}) })));
                this.lastUploadAt = new Date().toISOString(); this.archiveAcknowledgment={at:this.lastUploadAt,origin:configuration.serverUrl};
              }
              else if (code === 409 || code === 410) await this.queue.blockSync(item.record.event.id, moteText("中央记录冲突或已删除，本机副本保留待处理。"));
              else { await this.queue.failed(item.record.event.id); incomplete = true; }
            }
            if (incomplete) { this.lastUploadError = moteText("部分记录未确认，已保留等待重试"); break; }
            count += batch.length - 1;
          } else {
            if (!entry) break;
            sliceBytes+=Buffer.byteLength(JSON.stringify(entry.record.event))+Math.ceil((entry.image?.length??0)/3)*4+64;
            if (historyRun) this.history!.attempt(historyRun, [captureHistoryItem(entry.record.event)]);
            await uploadCapture(configuration, entry.record.event, entry.image, abort.signal, onBytes);
            if (historyRun) this.history!.settle(historyRun, entry.record.event.id, true, entry.record.event.id);
            await acknowledge(entry.record.event.id, entry.record.event.stateSeries?.samples.length ?? 0);
          }
          void this.events?.record('UPLOAD', 'OK', { elapsedMs: Date.now() - uploadStarted });
          if (!configuration.packedUpload && this.diagnostics?.status().enabled) this.diagnostics.recordUpload(Buffer.byteLength(JSON.stringify({ ...entry.record.event, ...(entry.image ? { imageBase64: entry.image.toString('base64') } : {}) })));
          this.lastUploadAt = new Date().toISOString(); if(!configuration.packedUpload)this.archiveAcknowledgment={at:this.lastUploadAt,origin:configuration.serverUrl}; this.lastUploadError = undefined;completed++;
        } catch (error) {
          // Reading/validating the first item has never been an upload attempt.
          if (!entry) throw error;
          if (historyRun) for (const item of attempted) this.history!.settle(historyRun, item.record.event.id, false, undefined, error instanceof TransportFailure ? error.httpStatus : undefined, abort.signal.aborted);
          if (abort.signal.aborted||this.closed||this.authorizationGeneration!==generation) break;
          const stage: EventStage = error instanceof TransportFailure ? 'UPLOAD' : 'QUEUE';
          void this.events?.record(stage, failureCode(error, stage), {errorName:safeErrorName(error),...(error instanceof TransportFailure ? { httpStatus: error.httpStatus } : {})});
          if (error instanceof DeletedCaptureFailure || (error instanceof TransportFailure && (error.httpStatus === 410 || error.httpStatus === 409))) {
            await this.queue.blockSync(entry.record.event.id, error.httpStatus === 409 ? moteText("中央记录冲突或已删除，本机副本保留待处理。") : moteText("中央已删除此记录，不会重新创建；本机副本保留待处理。"));
            this.lastUploadError = error.message;
            continue; // A permanent conflict on one item must not hold up unrelated records.
          } else await this.queue.failed(entry.record.event.id);
          this.lastUploadError = error instanceof Error ? error.message : moteText("上传失败，队列已保留");
          break;
        }
      }
      liveBytes=preferSince===undefined?0:liveBytes+sliceBytes;
      return completed;
      };
      await flushCaptures();current();
      if (!abort.signal.aborted && !this.lastUploadError) {
        await this.sources?.flushPending(abort.signal,async()=>{await flushCaptures();if(this.lastUploadError)throw new Error(this.lastUploadError);}, historyRun ? {observer:this.history!.observer(historyRun),onBytes:onBytes!} : undefined);
        for(let round=1;round<captureRounds&&!abort.signal.aborted&&!this.lastUploadError;round++){
          if(!await flushCaptures())break;
        }
        current();
        if (pending.pendingRecords > this.pendingSync().pendingRecords || pending.pendingUpdates > this.pendingSync().pendingUpdates) this.lastUploadAt = new Date().toISOString();
        if(pending.pendingRecords>this.pendingSync().pendingRecords)this.archiveAcknowledgment={at:this.lastUploadAt!,origin:configuration.serverUrl};
        await this.queue.syncCheckpoint(this.lastUploadAt,undefined,this.archiveAcknowledgment);
      }
    } catch (error) {
      if (!abort.signal.aborted&&!this.closed&&this.authorizationGeneration===generation) { this.lastUploadError = error instanceof Error ? error.message : moteText("同步失败，本地记录已保留"); await this.queue.syncCheckpoint(this.lastUploadAt, new Date(Date.now() + 30000).toISOString(),this.archiveAcknowledgment).catch(() => undefined); }
      void this.events?.record('QUEUE', 'STORAGE', {errorName:safeErrorName(error)}); }
    finally { try { if (historyRun) this.history!.finish(historyRun, abort.signal.aborted); } finally { this.uploading = false; this.publish(); } }
    if (received && !abort.signal.aborted && !this.closed && this.authorizationGeneration === generation && connectionToken(this.config) === credential) this.onConnectionVerified?.();
  }
  private async sendHeartbeat(explicit = false): Promise<void> {
    if (this.config.syncPaused || this.closed || this.connectionHeld || this.heartbeatInFlight || !this.config.serverUrl || !connectionToken(this.config) || (this.config.syncMode === 'manual' && !explicit) || !this.queue.binding.matches(this.config)) return;
    this.heartbeatInFlight = true;
    const abort=this.heartbeatAbort=new AbortController(),generation=this.authorizationGeneration;
    const state = this.state === 'stopped' ? 'paused' : this.state;
    try {
      const metadata = this.config.metadataEnabled ? await collectRecordMetadata(this.helperPath, this.queue.directory, undefined, abort.signal, this.daemon) : undefined;
      const sync = this.syncStatus();
      const connected = await heartbeat(this.config, {
        metadata, deviceId: this.config.deviceId, deviceName: this.config.deviceName, platform: currentPlatform,
        status: state, queueDepth: this.queue.stats().depth, lastCaptureAt: this.lastCaptureAt, error: this.lastUploadError,
        sync: {
          mode: sync.mode, state: explicit && !sync.pendingRecords && !this.pendingSync().pendingUpdates && !this.pendingSync().heldUpdates && !this.lastUploadError ? 'idle' : sync.state,
          intervalMinutes: this.config.syncIntervalMinutes, batchSize: this.config.syncBatchSize,
          pendingRecords: Math.min(1_000_000, sync.pendingRecords), lastUploadAt: sync.lastUploadAt, nextUploadAt: sync.nextUploadAt,
        },
      }, this.events, abort.signal);
      if (connected && !abort.signal.aborted && !this.closed && this.authorizationGeneration === generation && connectionToken(this.config)) this.onConnectionVerified?.();
      void this.capturePolicy.syncIfDue(this.config, { force: explicit, signal: AbortSignal.any([abort.signal, this.shutdownAbort.signal]) }).then(() => {
        if (this.lastSample && this.capturePolicy.isCentralExcludedApp(this.lastSample.appId)) this.invalidateAnchor();
      }).catch(() => undefined);
    } catch (error) { void this.events?.record('HEARTBEAT', failureCode(error, 'HEARTBEAT'), {errorName:safeErrorName(error)}); }
    finally { this.heartbeatInFlight = false; }
  }
}
