import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { Rectangle } from './contracts';
import { parseNativeImageFeatures, type FrameFeatures } from './image-dedupe';

export const DAEMON_PROTOCOL_VERSION = 1;
const MAX_LINE_BYTES = 16 * 1024 * 1024;
const MAX_IN_FLIGHT = 16;
const MAX_JPEG_BYTES = 8 * 1024 * 1024;
const DEFAULT_READY_TIMEOUT_MS = 5000;
const DEFAULT_REQUEST_TIMEOUT_MS = 5000;
const BACKOFF_INITIAL_MS = 500;
const BACKOFF_MAX_MS = 10000;
const HEALTHY_RESET_MS = 30000;

export interface DaemonCapabilities {
  readonly sckScreenshot: boolean;
  readonly axObserver: boolean;
  readonly processTap: boolean;
}

export interface DaemonPermissions {
  readonly screen: boolean;
  readonly accessibility: boolean;
}

export interface DaemonReadyInfo {
  readonly protocolVersion: number;
  readonly sessionId: string;
  readonly monotonicMs: number;
  readonly macOSVersion: string;
  readonly capabilities: DaemonCapabilities;
  readonly permissions: DaemonPermissions;
}

export type DaemonEvent =
  | {
      readonly event: 'app_activated';
      readonly sessionId: string;
      readonly seq: number;
      readonly monotonicMs: number;
      readonly observedAt: string;
      readonly gapDetected?: boolean;
      readonly payload: { readonly appId: string; readonly appName: string; readonly pid: number };
    }
  | {
      readonly event: 'window_changed';
      readonly sessionId: string;
      readonly seq: number;
      readonly monotonicMs: number;
      readonly observedAt: string;
      readonly gapDetected?: boolean;
      readonly payload: { readonly appId: string; readonly appName: string; readonly pid: number; readonly notification: string };
    }
  | {
      readonly event: 'system_sleep';
      readonly sessionId: string;
      readonly seq: number;
      readonly monotonicMs: number;
      readonly observedAt: string;
      readonly gapDetected?: boolean;
      readonly payload: Record<string, never>;
    }
  | {
      readonly event: 'system_wake';
      readonly sessionId: string;
      readonly seq: number;
      readonly monotonicMs: number;
      readonly observedAt: string;
      readonly gapDetected?: boolean;
      readonly payload: Record<string, never>;
    }
  | {
      readonly event: 'mic_activity';
      readonly sessionId: string;
      readonly seq: number;
      readonly monotonicMs: number;
      readonly observedAt: string;
      readonly gapDetected?: boolean;
      readonly payload: {
        readonly micActive: boolean;
        readonly meetingApps: readonly { readonly appId: string; readonly appName: string; readonly pid: number }[];
      };
    };

export interface DaemonWatchOptions {
  readonly enabled: boolean;
  readonly observeWindows: boolean;
}

export type BrowserPrivateState = 'normal' | 'private' | 'unknown' | 'not_browser';

export interface NativeAxContextParams {
  readonly pid: number;
  readonly appId?: string;
  readonly masks: readonly Rectangle[];
  readonly includeText: boolean;
  readonly budgetMs?: number;
}

export interface WindowBoundsRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface NativeAxSnapshotNode {
  readonly id: string;
  readonly parentId?: string;
  readonly childIndex?: number;
  readonly resourceId: string;
  readonly role: string;
  readonly text: string;
  readonly bounds: WindowBoundsRect;
}

export type NativeAxContextResult =
  | {
      readonly status: 'ok';
      readonly appId: string;
      readonly pid: number;
      readonly windowTitle: string;
      readonly displayId?: string;
      readonly displayBounds?: WindowBoundsRect;
      readonly windowId?: number;
      readonly windowBounds?: WindowBoundsRect;
      readonly focusEpoch?: number;
      readonly browserUrl?: string;
      readonly browserPrivateState: BrowserPrivateState;
      readonly text: string;
      readonly textNodeCount: number;
      readonly truncated: boolean;
      readonly maskCoverageComplete: boolean;
      readonly rejectedMasks: readonly Rectangle[];
      readonly nodes?: readonly NativeAxSnapshotNode[];
      readonly largestMediaAreaRatio?: number;
    }
  | {
      readonly status: 'permission_required' | 'stale_app' | 'locked' | 'failed';
      readonly error?: string;
    };

export interface NativeScreenCaptureParams {
  readonly pid: number;
  readonly appId?: string;
  readonly expectedWindowId?: number;
  readonly expectedDisplayId?: string;
  readonly expectedDisplayBounds?: WindowBoundsRect;
  readonly expectedWindowBounds?: WindowBoundsRect;
  readonly expectedFocusEpoch?: number;
  readonly defaultScreenshotsAllowed: boolean;
  readonly excludedAppIds: readonly string[];
  readonly allowedAppIds: readonly string[];
  readonly masks: readonly Rectangle[];
  readonly captureMaxSide: number;
  readonly jpegQuality: number;
}

export type NativeScreenCaptureResult =
  | {
      readonly status: 'ok';
      readonly displayId: string;
      readonly displayScale: number;
      readonly width: number;
      readonly height: number;
      readonly jpeg: Buffer;
      readonly features: FrameFeatures;
    }
  | {
      readonly status: 'permission_required' | 'display_unknown' | 'excluded' | 'stale_app' | 'stale_display' | 'coalesced' | 'failed';
      readonly error?: string;
    };

export interface NativeDaemonPort {
  readonly connected: boolean;
  readonly readyInfo?: DaemonReadyInfo;
  ensureConnected(signal?: AbortSignal): Promise<DaemonReadyInfo>;
  request<T = unknown>(cmd: string, params?: Record<string, unknown>, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
  setWatch(options: DaemonWatchOptions, signal?: AbortSignal): Promise<{ enabled: boolean; observeWindows: boolean }>;
  onEvent(listener: (event: DaemonEvent) => void): () => void;
  onReady(listener: (info: DaemonReadyInfo) => void): () => void;
  onDisconnect(listener: (info: { reason: string; epoch: number }) => void): () => void;
  onReconnect(listener: (info: DaemonReadyInfo) => void): () => void;
  close(): Promise<void>;
}

export function parseNativeAxContextResult(raw: unknown): NativeAxContextResult {
  if (!raw || typeof raw !== 'object') return { status: 'failed', error: 'invalid_response' };
  const record = raw as Record<string, unknown>;
  const status = record.status;
  if (status === 'permission_required' || status === 'stale_app' || status === 'locked') {
    return { status };
  }
  if (status !== 'ok') {
    return { status: 'failed', error: typeof record.error === 'string' ? record.error : 'ax_failed' };
  }
  const appId = typeof record.appId === 'string' ? record.appId : '';
  const pid = typeof record.pid === 'number' && Number.isInteger(record.pid) ? record.pid : 0;
  const windowTitle = typeof record.windowTitle === 'string' ? record.windowTitle.slice(0, 1000) : '';
  const displayId = typeof record.displayId === 'string' && record.displayId.length > 0 && record.displayId.length <= 128 ? record.displayId : undefined;
  const windowId = typeof record.windowId === 'number' && Number.isSafeInteger(record.windowId) && record.windowId > 0 ? record.windowId : undefined;
  const focusEpoch = typeof record.focusEpoch === 'number' && Number.isSafeInteger(record.focusEpoch) && record.focusEpoch >= 0 ? record.focusEpoch : undefined;
  let windowBounds: WindowBoundsRect | undefined;
  const parseRect = (rawRect: unknown): WindowBoundsRect | undefined => {
    if (!rawRect || typeof rawRect !== 'object') return undefined;
    const b = rawRect as Record<string, unknown>;
    if (
      typeof b.x === 'number' && typeof b.y === 'number' && typeof b.width === 'number' && typeof b.height === 'number' &&
      [b.x, b.y, b.width, b.height].every(n => Number.isFinite(n)) && b.width > 0 && b.height > 0
    ) {
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    }
    return undefined;
  };
  windowBounds = parseRect(record.windowBounds);
  const displayBounds = parseRect(record.displayBounds);
  const browserUrl = typeof record.browserUrl === 'string' && record.browserUrl.length > 0 && record.browserUrl.length <= 4000 ? record.browserUrl : undefined;
  const rawPrivate = record.browserPrivateState;
  const browserPrivateState: BrowserPrivateState =
    rawPrivate === 'normal' || rawPrivate === 'private' || rawPrivate === 'unknown' || rawPrivate === 'not_browser'
      ? rawPrivate
      : 'unknown';
  const text = typeof record.text === 'string' ? record.text.slice(0, 100_000) : '';
  const textNodeCount = typeof record.textNodeCount === 'number' && Number.isSafeInteger(record.textNodeCount) && record.textNodeCount >= 0 ? record.textNodeCount : 0;
  const truncated = record.truncated === true;
  const maskCoverageComplete = record.maskCoverageComplete === true && !truncated;
  const rejectedMasks: Rectangle[] = [];
  if (Array.isArray(record.rejectedMasks)) {
    for (const item of record.rejectedMasks.slice(0, 64)) {
      if (!item || typeof item !== 'object') continue;
      const r = item as Record<string, unknown>;
      const { x, y, width, height } = r;
      if (
        typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number' &&
        [x, y, width, height].every(n => Number.isFinite(n)) &&
        x >= 0 && y >= 0 && width > 0 && height > 0 && x + width <= 1 && y + height <= 1
      ) {
        rejectedMasks.push({ x, y, width, height });
      }
    }
  }
  const largestMediaAreaRatio = typeof record.largestMediaAreaRatio === 'number' && Number.isFinite(record.largestMediaAreaRatio)
    ? Math.max(0, Math.min(1, record.largestMediaAreaRatio))
    : undefined;
  let nodes: NativeAxSnapshotNode[] | undefined;
  if (Array.isArray(record.nodes)) {
    const parsedNodes: NativeAxSnapshotNode[] = [];
    for (const rawNode of record.nodes.slice(0, 600)) {
      if (!rawNode || typeof rawNode !== 'object') continue;
      const n = rawNode as Record<string, unknown>;
      const id = typeof n.id === 'string' && n.id.length > 0 && n.id.length <= 300 ? n.id : undefined;
      const role = typeof n.role === 'string' && n.role.length <= 300 ? n.role : undefined;
      const bounds = parseRect(n.bounds);
      if (!id || role === undefined || !bounds) continue;
      const parentId = typeof n.parentId === 'string' && n.parentId.length > 0 && n.parentId.length <= 300 ? n.parentId : undefined;
      const childIndex = typeof n.childIndex === 'number' && Number.isSafeInteger(n.childIndex) && n.childIndex >= 0 && n.childIndex <= 4095 ? n.childIndex : undefined;
      const resourceId = typeof n.resourceId === 'string' ? n.resourceId.slice(0, 300) : '';
      const nodeText = typeof n.text === 'string' ? n.text.slice(0, 4000) : '';
      parsedNodes.push({
        id,
        ...(parentId ? { parentId } : {}),
        ...(childIndex !== undefined ? { childIndex } : {}),
        resourceId,
        role,
        text: nodeText,
        bounds,
      });
    }
    if (parsedNodes.length > 0) nodes = parsedNodes;
  }
  return {
    status: 'ok',
    appId,
    pid,
    windowTitle,
    ...(displayId ? { displayId } : {}),
    ...(displayBounds ? { displayBounds } : {}),
    ...(windowId !== undefined ? { windowId } : {}),
    ...(windowBounds ? { windowBounds } : {}),
    ...(focusEpoch !== undefined ? { focusEpoch } : {}),
    ...(browserUrl ? { browserUrl } : {}),
    browserPrivateState,
    text,
    textNodeCount,
    truncated,
    maskCoverageComplete,
    rejectedMasks,
    ...(nodes ? { nodes } : {}),
    ...(largestMediaAreaRatio !== undefined ? { largestMediaAreaRatio } : {}),
  };
}

export function parseNativeScreenCaptureResult(raw: unknown): NativeScreenCaptureResult {
  if (!raw || typeof raw !== 'object') return { status: 'failed', error: 'invalid_response' };
  const record = raw as Record<string, unknown>;
  const status = record.status;
  if (status === 'permission_required' || status === 'display_unknown' || status === 'excluded' || status === 'stale_app' || status === 'stale_display' || status === 'coalesced') {
    return { status };
  }
  if (status !== 'ok') {
    return { status: 'failed', error: typeof record.error === 'string' ? record.error : 'capture_failed' };
  }
  const displayId = record.displayId;
  const displayScale = record.displayScale;
  const width = record.width;
  const height = record.height;
  const jpegBase64 = record.jpegBase64;
  const features = parseNativeImageFeatures(record.features);
  if (
    typeof displayId !== 'string' || !displayId || displayId.length > 128 ||
    typeof displayScale !== 'number' || !Number.isFinite(displayScale) || displayScale <= 0 || displayScale > 16 ||
    typeof width !== 'number' || !Number.isSafeInteger(width) || width < 1 || width > 8192 ||
    typeof height !== 'number' || !Number.isSafeInteger(height) || height < 1 || height > 8192 ||
    typeof jpegBase64 !== 'string' || jpegBase64.length === 0 ||
    !features || features.width !== width || features.height !== height
  ) {
    return { status: 'failed', error: 'invalid_capture_payload' };
  }
  const jpeg = Buffer.from(jpegBase64, 'base64');
  if (jpeg.length === 0 || jpeg.length > MAX_JPEG_BYTES) {
    return { status: 'failed', error: 'invalid_jpeg_size' };
  }
  return { status: 'ok', displayId, displayScale, width, height, jpeg, features };
}

function parseReadyFrame(raw: Record<string, unknown>): DaemonReadyInfo | undefined {
  if (raw.event !== 'ready' || raw.protocolVersion !== DAEMON_PROTOCOL_VERSION) return undefined;
  if (typeof raw.sessionId !== 'string' || !raw.sessionId || raw.sessionId.length > 128) return undefined;
  if (typeof raw.monotonicMs !== 'number' || !Number.isSafeInteger(raw.monotonicMs) || raw.monotonicMs < 0) return undefined;
  if (typeof raw.macOSVersion !== 'string') return undefined;
  const caps = (raw.capabilities ?? {}) as Record<string, unknown>;
  const perms = (raw.permissions ?? {}) as Record<string, unknown>;
  return {
    protocolVersion: DAEMON_PROTOCOL_VERSION,
    sessionId: raw.sessionId,
    monotonicMs: raw.monotonicMs,
    macOSVersion: raw.macOSVersion,
    capabilities: {
      sckScreenshot: caps.sckScreenshot === true,
      axObserver: caps.axObserver === true,
      processTap: caps.processTap === true,
    },
    permissions: {
      screen: perms.screen === true,
      accessibility: perms.accessibility === true,
    },
  };
}

function parseDaemonEvent(raw: Record<string, unknown>, expectedSessionId: string): DaemonEvent | undefined {
  const event = raw.event;
  if (event !== 'app_activated' && event !== 'window_changed' && event !== 'system_sleep' && event !== 'system_wake' && event !== 'mic_activity') return undefined;
  if (raw.sessionId !== expectedSessionId) return undefined;
  if (typeof raw.seq !== 'number' || !Number.isSafeInteger(raw.seq) || raw.seq < 1) return undefined;
  if (typeof raw.monotonicMs !== 'number' || !Number.isSafeInteger(raw.monotonicMs) || raw.monotonicMs < 0) return undefined;
  if (typeof raw.observedAt !== 'string' || !raw.observedAt) return undefined;
  const payload = (raw.payload ?? {}) as Record<string, unknown>;
  if (event === 'app_activated') {
    if (typeof payload.appId !== 'string' || !payload.appId || typeof payload.appName !== 'string' || !payload.appName || typeof payload.pid !== 'number' || !Number.isInteger(payload.pid)) {
      return undefined;
    }
    return { event, sessionId: expectedSessionId, seq: raw.seq, monotonicMs: raw.monotonicMs, observedAt: raw.observedAt, payload: { appId: payload.appId, appName: payload.appName, pid: payload.pid } };
  }
  if (event === 'window_changed') {
    if (typeof payload.appId !== 'string' || !payload.appId || typeof payload.appName !== 'string' || !payload.appName || typeof payload.pid !== 'number' || !Number.isInteger(payload.pid) || typeof payload.notification !== 'string') {
      return undefined;
    }
    return { event, sessionId: expectedSessionId, seq: raw.seq, monotonicMs: raw.monotonicMs, observedAt: raw.observedAt, payload: { appId: payload.appId, appName: payload.appName, pid: payload.pid, notification: payload.notification } };
  }
  if (event === 'mic_activity') {
    if (typeof payload.micActive !== 'boolean') return undefined;
    const rawApps = Array.isArray(payload.meetingApps) ? payload.meetingApps.slice(0, 32) : [];
    const meetingApps: { appId: string; appName: string; pid: number }[] = [];
    for (const item of rawApps) {
      if (!item || typeof item !== 'object') continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry.appId === 'string' && entry.appId && typeof entry.appName === 'string' && entry.appName && typeof entry.pid === 'number' && Number.isInteger(entry.pid)) {
        meetingApps.push({ appId: entry.appId.slice(0, 256), appName: entry.appName.slice(0, 256), pid: entry.pid });
      }
    }
    return {
      event,
      sessionId: expectedSessionId,
      seq: raw.seq,
      monotonicMs: raw.monotonicMs,
      observedAt: raw.observedAt,
      payload: { micActive: payload.micActive, meetingApps },
    };
  }
  return { event, sessionId: expectedSessionId, seq: raw.seq, monotonicMs: raw.monotonicMs, observedAt: raw.observedAt, payload: {} };
}

interface PendingRpc {
  readonly epoch: number;
  readonly timer: ReturnType<typeof setTimeout>;
  readonly cleanupAbort?: () => void;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

export interface NativeDaemonClientOptions {
  readonly readyTimeoutMs?: number;
  readonly defaultTimeoutMs?: number;
  readonly autoRestart?: boolean;
  readonly backoffInitialMs?: number;
  readonly backoffMaxMs?: number;
  readonly spawnImpl?: (command: string, args: readonly string[]) => ChildProcessWithoutNullStreams;
}

export class NativeDaemonClient implements NativeDaemonPort {
  private child?: ChildProcessWithoutNullStreams;
  private epoch = 0;
  private sessionId?: string;
  private lastEventSeq = 0;
  private info?: DaemonReadyInfo;
  private connecting?: Promise<DaemonReadyInfo>;
  private closed = false;
  private hasConnectedOnce = false;
  private shouldMaintainConnection = false;
  private pending = new Map<string, PendingRpc>();
  private eventListeners = new Set<(event: DaemonEvent) => void>();
  private readyListeners = new Set<(info: DaemonReadyInfo) => void>();
  private disconnectListeners = new Set<(info: { reason: string; epoch: number }) => void>();
  private reconnectListeners = new Set<(info: DaemonReadyInfo) => void>();
  private restartTimer?: ReturnType<typeof setTimeout>;
  private backoffWaitTimer?: ReturnType<typeof setTimeout>;
  private cancelBackoffWait?: () => void;
  private nextConnectAt = 0;
  private healthyTimer?: ReturnType<typeof setTimeout>;
  private backoffMs: number;
  private readonly readyTimeoutMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly autoRestart: boolean;
  private readonly backoffInitialMs: number;
  private readonly backoffMaxMs: number;
  private readonly spawnImpl: (command: string, args: readonly string[]) => ChildProcessWithoutNullStreams;

  constructor(private readonly helperPath: string, options: NativeDaemonClientOptions = {}) {
    this.readyTimeoutMs = options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
    this.autoRestart = options.autoRestart ?? true;
    this.backoffInitialMs = options.backoffInitialMs ?? BACKOFF_INITIAL_MS;
    this.backoffMaxMs = options.backoffMaxMs ?? BACKOFF_MAX_MS;
    this.backoffMs = this.backoffInitialMs;
    this.spawnImpl = options.spawnImpl ?? ((command, args) => spawn(command, args, { stdio: ['pipe', 'pipe', 'pipe'] }));
  }

  get connected(): boolean {
    return Boolean(this.child && this.info && !this.closed);
  }

  get readyInfo(): DaemonReadyInfo | undefined {
    return this.info;
  }

  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => { this.eventListeners.delete(listener); };
  }

  onReady(listener: (info: DaemonReadyInfo) => void): () => void {
    this.readyListeners.add(listener);
    return () => { this.readyListeners.delete(listener); };
  }

  onDisconnect(listener: (info: { reason: string; epoch: number }) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => { this.disconnectListeners.delete(listener); };
  }

  onReconnect(listener: (info: DaemonReadyInfo) => void): () => void {
    this.reconnectListeners.add(listener);
    return () => { this.reconnectListeners.delete(listener); };
  }

  async ensureConnected(signal?: AbortSignal): Promise<DaemonReadyInfo> {
    if (this.closed) throw new Error('Native daemon is closed');
    if (signal?.aborted) throw new Error('Aborted');
    this.shouldMaintainConnection = true;
    if (this.info && this.child) return this.info;
    if (!this.connecting) {
      this.connecting = this.connectRespectingBackoff().finally(() => {
        this.connecting = undefined;
      });
    }
    if (!signal) return this.connecting;
    return await new Promise<DaemonReadyInfo>((resolve, reject) => {
      const onAbort = () => reject(new Error('Aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      this.connecting!.then(
        value => { signal.removeEventListener('abort', onAbort); resolve(value); },
        error => { signal.removeEventListener('abort', onAbort); reject(error); },
      );
    });
  }

  private async connectRespectingBackoff(): Promise<DaemonReadyInfo> {
    const remaining = this.nextConnectAt - Date.now();
    if (remaining > 0) {
      await new Promise<void>((resolve, reject) => {
        this.cancelBackoffWait = () => {
          if (this.backoffWaitTimer) { clearTimeout(this.backoffWaitTimer); this.backoffWaitTimer = undefined; }
          this.cancelBackoffWait = undefined;
          reject(new Error('Native daemon is closed'));
        };
        this.backoffWaitTimer = setTimeout(() => {
          this.backoffWaitTimer = undefined;
          this.cancelBackoffWait = undefined;
          resolve();
        }, remaining);
        this.backoffWaitTimer.unref?.();
      });
    }
    if (this.closed) throw new Error('Native daemon is closed');
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = undefined;
    }
    this.nextConnectAt = 0;
    return await this.startChild();
  }

  async request<T = unknown>(
    cmd: string,
    params: Record<string, unknown> = {},
    options: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<T> {
    if (this.closed) throw new Error('Native daemon is closed');
    if (options.signal?.aborted) throw new Error('Aborted');
    if (this.pending.size >= MAX_IN_FLIGHT) throw new Error('daemon_busy');
    if (!this.info || !this.child) {
      await this.ensureConnected(options.signal);
    }
    if (options.signal?.aborted) throw new Error('Aborted');
    const child = this.child;
    const epoch = this.epoch;
    if (!child || !this.info || this.closed) throw new Error('Native daemon unavailable');
    if (this.pending.size >= MAX_IN_FLIGHT) throw new Error('daemon_busy');

    const id = randomUUID();
    const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
    return await new Promise<T>((resolve, reject) => {
      const finish = (fn: () => void) => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanupAbort?.();
        fn();
      };
      const timer = setTimeout(() => {
        finish(() => reject(new Error(`Daemon RPC timeout: ${cmd}`)));
      }, timeoutMs);
      let cleanupAbort: (() => void) | undefined;
      if (options.signal) {
        const onAbort = () => finish(() => reject(new Error('Aborted')));
        options.signal.addEventListener('abort', onAbort, { once: true });
        cleanupAbort = () => options.signal!.removeEventListener('abort', onAbort);
      }
      this.pending.set(id, {
        epoch,
        timer,
        cleanupAbort,
        resolve: value => resolve(value as T),
        reject,
      });
      try {
        child.stdin.write(`${JSON.stringify({ id, cmd, params })}\n`);
      } catch (error) {
        finish(() => reject(error instanceof Error ? error : new Error('Daemon write failed')));
      }
    });
  }

  async setWatch(options: DaemonWatchOptions, signal?: AbortSignal): Promise<{ enabled: boolean; observeWindows: boolean }> {
    const result = await this.request<{ enabled?: unknown; observeWindows?: unknown }>(
      'watch',
      { enabled: options.enabled, observeWindows: options.observeWindows },
      { signal },
    );
    return {
      enabled: result?.enabled === true,
      observeWindows: result?.observeWindows === true,
    };
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.shouldMaintainConnection = false;
    if (this.restartTimer) { clearTimeout(this.restartTimer); this.restartTimer = undefined; }
    if (this.healthyTimer) { clearTimeout(this.healthyTimer); this.healthyTimer = undefined; }
    this.cancelBackoffWait?.();
    const child = this.child;
    const epoch = this.epoch;
    this.rejectAllPending(epoch, new Error('Native daemon closed'));
    if (!child) return;

    await new Promise<void>(resolve => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(killTimer);
        resolve();
      };
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* already exited */ }
        done();
      }, 1000);
      child.once('close', done);
      try {
        child.stdin.write(`${JSON.stringify({ id: randomUUID(), cmd: 'shutdown', params: {} })}\n`);
        child.stdin.end();
      } catch {
        try { child.kill('SIGTERM'); } catch { /* ignore */ }
      }
    });
    this.child = undefined;
    this.info = undefined;
    this.sessionId = undefined;
  }

  private startChild(): Promise<DaemonReadyInfo> {
    const epoch = ++this.epoch;
    const wasConnectedBefore = this.hasConnectedOnce;
    return new Promise<DaemonReadyInfo>((resolve, reject) => {
      let readySettled = false;
      let readyTimer: ReturnType<typeof setTimeout> | undefined;
      const failReady = (error: Error) => {
        if (readySettled) return;
        readySettled = true;
        if (readyTimer) { clearTimeout(readyTimer); readyTimer = undefined; }
        reject(error);
      };

      let child: ChildProcessWithoutNullStreams;
      try {
        child = this.spawnImpl(this.helperPath, ['daemon']);
      } catch (error) {
        failReady(error instanceof Error ? error : new Error('Failed to spawn native daemon'));
        this.scheduleAutoRestart();
        return;
      }

      this.child = child;
      this.info = undefined;
      this.sessionId = undefined;
      this.lastEventSeq = 0;
      let stdoutBuffer: Buffer = Buffer.alloc(0);

      readyTimer = setTimeout(() => {
        failReady(new Error('Native daemon handshake timeout'));
        this.teardownChild(child, epoch, 'handshake_timeout', true);
      }, this.readyTimeoutMs);

      child.stderr.resume();
      child.stdin.on('error', () => undefined);

      child.stdout.on('data', (chunk: Buffer) => {
        if (epoch !== this.epoch || this.child !== child) return;
        stdoutBuffer = stdoutBuffer.length === 0 ? chunk : Buffer.concat([stdoutBuffer, chunk]);
        if (stdoutBuffer.length > MAX_LINE_BYTES) {
          stdoutBuffer = Buffer.alloc(0);
          failReady(new Error('Native daemon frame exceeded limit'));
          this.teardownChild(child, epoch, 'frame_limit', true);
          return;
        }
        let newline = stdoutBuffer.indexOf(0x0a);
        while (newline >= 0) {
          const line = stdoutBuffer.subarray(0, newline).toString('utf8').trim();
          stdoutBuffer = stdoutBuffer.subarray(newline + 1);
          newline = stdoutBuffer.indexOf(0x0a);
          if (!line) continue;
          let parsed: unknown;
          try { parsed = JSON.parse(line); } catch { continue; }
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
          const record = parsed as Record<string, unknown>;

          if (!readySettled) {
            const ready = parseReadyFrame(record);
            if (!ready) continue;
            readySettled = true;
            clearTimeout(readyTimer);
            this.info = ready;
            this.sessionId = ready.sessionId;
            this.lastEventSeq = 0;
            this.nextConnectAt = 0;
            this.hasConnectedOnce = true;
            if (this.healthyTimer) clearTimeout(this.healthyTimer);
            this.healthyTimer = setTimeout(() => { this.backoffMs = this.backoffInitialMs; }, HEALTHY_RESET_MS);
            this.healthyTimer.unref?.();
            resolve(ready);
            for (const listener of this.readyListeners) {
              try { listener(ready); } catch { /* isolate listener failure */ }
            }
            if (wasConnectedBefore) {
              for (const listener of this.reconnectListeners) {
                try { listener(ready); } catch { /* isolate listener failure */ }
              }
            }
            continue;
          }

          if (typeof record.id === 'string') {
            const entry = this.pending.get(record.id);
            if (!entry || entry.epoch !== epoch) continue;
            this.pending.delete(record.id);
            clearTimeout(entry.timer);
            entry.cleanupAbort?.();
            if (record.ok === true) {
              entry.resolve(record.result);
            } else {
              entry.reject(new Error(typeof record.error === 'string' ? record.error : 'daemon_rpc_failed'));
            }
            continue;
          }

          if (typeof record.event === 'string' && this.sessionId) {
            const event = parseDaemonEvent(record, this.sessionId);
            if (!event) continue;
            const gapDetected = event.seq !== this.lastEventSeq + 1;
            this.lastEventSeq = Math.max(this.lastEventSeq, event.seq);
            const delivered: DaemonEvent = gapDetected ? { ...event, gapDetected: true } : event;
            for (const listener of this.eventListeners) {
              try { listener(delivered); } catch { /* isolate listener failure */ }
            }
          }
        }
      });

      child.on('error', () => {
        failReady(new Error('Native daemon process error'));
        this.teardownChild(child, epoch, 'spawn_error', false);
      });

      child.on('close', () => {
        failReady(new Error('Native daemon exited before ready'));
        this.teardownChild(child, epoch, 'process_exit', false);
      });
    });
  }

  private scheduleAutoRestart(): void {
    if (!this.autoRestart || !this.shouldMaintainConnection || this.closed || this.restartTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMaxMs, this.backoffMs * 2);
    this.nextConnectAt = Date.now() + delay;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = undefined;
      if (!this.closed) void this.ensureConnected().catch(() => undefined);
    }, delay);
    this.restartTimer.unref?.();
  }

  private teardownChild(child: ChildProcessWithoutNullStreams, epoch: number, reason: string, killProcess: boolean): void {
    if (killProcess) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    }
    if (epoch !== this.epoch || this.child !== child) return;
    if (this.healthyTimer) { clearTimeout(this.healthyTimer); this.healthyTimer = undefined; }
    const wasReady = Boolean(this.info);
    this.child = undefined;
    this.info = undefined;
    this.sessionId = undefined;
    this.lastEventSeq = 0;
    this.rejectAllPending(epoch, new Error(`Native daemon disconnected: ${reason}`));
    if (wasReady && !this.closed) {
      for (const listener of this.disconnectListeners) {
        try { listener({ reason, epoch }); } catch { /* isolate listener failure */ }
      }
    }
    // Continue bounded automatic recovery even if a replacement fails before readiness.
    this.scheduleAutoRestart();
  }

  private rejectAllPending(epoch: number, error: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      if (entry.epoch !== epoch) continue;
      this.pending.delete(id);
      clearTimeout(entry.timer);
      entry.cleanupAbort?.();
      entry.reject(error);
    }
  }
}
