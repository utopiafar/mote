import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig } from '../src/config';
import { CapturePolicyStore } from '../src/capture-policy-sync';
import { DurableQueue } from '../src/queue';
import { imageFeatures } from '../src/image-dedupe';
import type { DaemonEvent, DaemonReadyInfo, DaemonWatchOptions, NativeDaemonPort } from '../src/native-daemon';

const mocks = vi.hoisted(() => ({
  idle: vi.fn(),
  idleState: vi.fn(),
  permission: vi.fn(),
  metadata: vi.fn(),
}));

vi.mock('electron', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    desktopCapturer: { getSources: vi.fn(() => { throw new Error('desktopCapturer must not be called when daemon is active'); }) },
    nativeImage: { createFromBitmap: vi.fn() },
    powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleTime: mocks.idle, getSystemIdleState: mocks.idleState }),
    screen: { getPrimaryDisplay: () => ({ id: 1, size: { width: 1440, height: 900 }, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }) },
    systemPreferences: { getMediaAccessStatus: mocks.permission },
  };
});

vi.mock('../src/record-metadata', () => ({ collectRecordMetadata: mocks.metadata }));

import { Collector, deriveScreenCaptureAppFilter } from '../src/collector';
import { powerMonitor } from 'electron';

function makeFakeScreenshot(seed: number, displayId = '1') {
  const bgra = Buffer.alloc(16 * 16 * 4);
  for (let i = 0; i < bgra.length; i += 4) {
    bgra[i] = (seed + i) & 0xff;
    bgra[i + 1] = (seed * 3 + i) & 0xff;
    bgra[i + 2] = (seed * 7 + i) & 0xff;
    bgra[i + 3] = 255;
  }
  const f = imageFeatures(bgra, 16, 16);
  return {
    status: 'ok',
    displayId,
    displayScale: 2,
    width: 16,
    height: 16,
    jpegBase64: Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(16, seed), Buffer.from([0xff, 0xd9])]).toString('base64'),
    features: {
      width: 16,
      height: 16,
      exactHash: f.exactHash,
      dHashHex: f.dHash.toString(16).padStart(16, '0'),
      thumbBase64: Buffer.from(f.thumb).toString('base64'),
    },
  };
}

class MockDaemon implements NativeDaemonPort {
  connected = true;
  readyInfo: DaemonReadyInfo = {
    protocolVersion: 1, sessionId: 'mock-session', monotonicMs: 1000, macOSVersion: '15.0.0',
    capabilities: { sckScreenshot: true, axObserver: true, processTap: true },
    permissions: { screen: true, accessibility: true },
  };
  watchCalls: DaemonWatchOptions[] = [];
  requests: { cmd: string; params: Record<string, unknown> }[] = [];
  handlers: Record<string, (params: Record<string, unknown>) => unknown> = {};
  private eventListeners = new Set<(event: DaemonEvent) => void>();
  private readyListeners = new Set<(info: DaemonReadyInfo) => void>();
  private disconnectListeners = new Set<(info: { reason: string; epoch: number }) => void>();
  private reconnectListeners = new Set<(info: DaemonReadyInfo) => void>();
  private seq = 0;

  async ensureConnected(): Promise<DaemonReadyInfo> { return this.readyInfo; }
  async request<T = unknown>(cmd: string, params: Record<string, unknown> = {}): Promise<T> {
    this.requests.push({ cmd, params });
    const handler = this.handlers[cmd];
    if (!handler) throw new Error(`Unhandled mock cmd: ${cmd}`);
    return await handler(params) as T;
  }
  async setWatch(options: DaemonWatchOptions): Promise<{ enabled: boolean; observeWindows: boolean }> {
    this.watchCalls.push(options);
    return { enabled: options.enabled, observeWindows: options.enabled && options.observeWindows };
  }
  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => this.eventListeners.delete(listener);
  }
  onReady(listener: (info: DaemonReadyInfo) => void): () => void {
    this.readyListeners.add(listener);
    return () => this.readyListeners.delete(listener);
  }
  onDisconnect(listener: (info: { reason: string; epoch: number }) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }
  onReconnect(listener: (info: DaemonReadyInfo) => void): () => void {
    this.reconnectListeners.add(listener);
    return () => this.reconnectListeners.delete(listener);
  }
  async close(): Promise<void> { this.connected = false; }

  emitAppActivated(appId: string, appName: string, pid: number, monotonicMs: number, gapDetected?: boolean): void {
    this.seq++;
    const event: DaemonEvent = {
      event: 'app_activated', sessionId: this.readyInfo.sessionId, seq: this.seq,
      monotonicMs, observedAt: new Date().toISOString(),
      ...(gapDetected ? { gapDetected: true } : {}),
      payload: { appId, appName, pid },
    };
    for (const l of this.eventListeners) l(event);
  }
  emitWindowChanged(appId: string, appName: string, pid: number, monotonicMs: number): void {
    this.seq++;
    const event: DaemonEvent = {
      event: 'window_changed', sessionId: this.readyInfo.sessionId, seq: this.seq,
      monotonicMs, observedAt: new Date().toISOString(),
      payload: { appId, appName, pid, notification: 'AXTitleChanged' },
    };
    for (const l of this.eventListeners) l(event);
  }
  emitSleep(monotonicMs: number): void {
    this.seq++;
    const event: DaemonEvent = {
      event: 'system_sleep', sessionId: this.readyInfo.sessionId, seq: this.seq,
      monotonicMs, observedAt: new Date().toISOString(), payload: {},
    };
    for (const l of this.eventListeners) l(event);
  }
  emitDisconnect(): void {
    this.connected = false;
    for (const l of this.disconnectListeners) l({ reason: 'process_exit', epoch: 1 });
  }
  emitReconnect(): void {
    this.connected = true;
    for (const l of this.readyListeners) l(this.readyInfo);
    for (const l of this.reconnectListeners) l(this.readyInfo);
  }
  emitReady(): void {
    this.connected = true;
    for (const l of this.readyListeners) l(this.readyInfo);
  }
}

let directory: string;
let collector: Collector | undefined;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'mote-collector-daemon-'));
  vi.clearAllMocks();
  mocks.idle.mockReturnValue(0);
  mocks.idleState.mockReturnValue('active');
  mocks.permission.mockReturnValue('granted');
  mocks.metadata.mockResolvedValue({
    version: 1, observedAt: '2026-09-14T01:00:00Z',
    collector: { version: 'synthetic' }, device: { osVersion: '15.0' },
    state: { screenLocked: false, thermalState: 'nominal', powerSave: false },
  });
});

afterEach(async () => {
  collector?.stop();
  await collector?.settleCapture();
  collector?.shutdown();
  collector = undefined;
  (powerMonitor as unknown as EventEmitter).removeAllListeners();
  await rm(directory, { recursive: true, force: true });
});

async function drainQueue(queue: DurableQueue, origin: string) {
  const events: Awaited<ReturnType<DurableQueue['next']>>[] = [];
  while (true) {
    const item = await queue.next(Date.now());
    if (!item) break;
    events.push(item);
    await queue.acknowledge(item.record.event.id, item.record.event.stateSeries?.samples.length ?? 0, origin);
  }
  return events;
}

function activityDurationsByApp(items: Awaited<ReturnType<typeof drainQueue>>): Map<string, number[]> {
  const result = new Map<string, number[]>();
  const push = (appId: string, durationMs: number) => {
    const list = result.get(appId) ?? [];
    list.push(durationMs);
    result.set(appId, list);
  };
  for (const item of items) {
    if (!item || item.record.event.source !== 'activity') continue;
    const samples = item.record.event.stateSeries?.samples;
    if (samples && samples.length > 0) {
      for (const sample of samples) {
        push(item.record.event.appId, sample.durationMs);
      }
    } else {
      push(item.record.event.appId, item.record.event.durationMs);
    }
  }
  return result;
}

describe.skipIf(process.platform !== 'darwin')('Collector event-driven daemon & ScreenCaptureKit path', () => {
  it('enables balanced dedupe and blacklist defaultCollection with built-in password manager exclusions', () => {
    const cfg = defaultConfig();
    expect(cfg.imageDedupeMode).toBe('balanced');
    expect(cfg.defaultCollection).toEqual({ duration: true, screenshots: true, structured: true });
    expect(cfg.appCollectionRules['com.1password.1password']).toEqual({ duration: false, screenshots: false, structured: false });
    expect(cfg.appCollectionRules['com.apple.Passwords']).toEqual({ duration: false, screenshots: false, structured: false });
  });

  it('derives SCK app filters cleanly for both whitelist and blacklist policies', () => {
    expect(deriveScreenCaptureAppFilter({
      defaultCollection: { duration: true, screenshots: false, structured: false },
      appCollectionRules: {
        'com.microsoft.VSCode': { duration: true, screenshots: true, structured: false },
        'com.google.Chrome': { duration: true, screenshots: true, structured: false },
        'com.1password.1password': { duration: false, screenshots: false, structured: false },
      },
    }, ['com.google.Chrome'])).toEqual({
      defaultScreenshotsAllowed: false,
      excludedAppIds: [],
      allowedAppIds: ['com.microsoft.VSCode'],
    });

    expect(deriveScreenCaptureAppFilter({
      defaultCollection: { duration: true, screenshots: true, structured: false },
      appCollectionRules: {
        'com.1password.1password': { duration: false, screenshots: false, structured: false },
        'com.tencent.xinWeChat': { duration: true, screenshots: false, structured: false },
      },
    }, ['com.apple.Safari'])).toEqual({
      defaultScreenshotsAllowed: true,
      excludedAppIds: ['com.1password.1password', 'com.tencent.xinWeChat', 'com.apple.Safari'],
      allowedAppIds: [],
    });
  });

  it('duration-only mode disables AXObserver watch and never touches capture-screen or ocr', async () => {
    const daemon = new MockDaemon();
    daemon.handlers.activity = () => ({ appId: 'com.apple.Terminal', appName: 'Terminal', pid: 100, monotonicMs: 10_000 });
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'nominal', powerSave: false } });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      defaultCollection: { duration: true, screenshots: false, structured: false },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 30 });

    await collector.start();
    await collector.settleCapture();

    expect(daemon.watchCalls[0]).toEqual({ enabled: true, observeWindows: false });
    expect(daemon.requests.some(r => r.cmd === 'capture-screen' || r.cmd === 'ocr')).toBe(false);

    // Switch apps: seals previous app's monotonic duration without any screenshot call.
    daemon.handlers.activity = () => ({ appId: 'com.microsoft.VSCode', appName: 'VS Code', pid: 200, monotonicMs: 15_050 });
    daemon.emitAppActivated('com.microsoft.VSCode', 'VS Code', 200, 15_000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();

    expect(daemon.requests.some(r => r.cmd === 'capture-screen' || r.cmd === 'ocr')).toBe(false);
    const items = await drainQueue(queue, cfg.serverUrl);
    expect(items.every(item => item!.record.event.source === 'activity')).toBe(true);
    const durations = activityDurationsByApp(items);
    expect(durations.get('com.apple.Terminal')).toContain(5000);

    collector.stop();
    expect(daemon.watchCalls.at(-1)).toEqual({ enabled: false, observeWindows: false });
  });

  it('honors Central exclusions at activation, at sealing and while a write is pending', async () => {
    const daemon = new MockDaemon(), capturePolicy = new CapturePolicyStore();
    const exclude = (macos: string[]) => {
      const policy = capturePolicy.current();
      capturePolicy.setPolicy({ ...policy, excludedApps: { ...policy.excludedApps, macos } });
    };
    exclude(['B']);
    daemon.handlers.activity = () => ({ appId: 'B', appName: 'B', pid: 1, monotonicMs: 1000 });
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    const cfg = { ...defaultConfig(), syncMode: 'manual' as const, defaultCollection: { duration: true, screenshots: false, structured: false } };
    const queue = new DurableQueue(directory, cfg);
    await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, capturePolicy, eventDebounceMs: 1000 });
    await collector.start();
    await collector.settleCapture();
    const activate = (id: string, ms: number) => daemon.emitAppActivated(id, id, 1, ms);
    activate('A', 1300);
    activate('B', 1600);
    exclude([]);
    activate('C', 1900);
    activate('D', 2200);
    exclude(['D']);
    activate('E', 2500);
    activate('F', 2800);
    exclude(['E']);
    await collector.settleCapture();
    expect(activityDurationsByApp(await drainQueue(queue, cfg.serverUrl))).toEqual(new Map([['A', [300]], ['C', [300]]]));
  });

  it('caps monotonic duration at 300000ms and never backfills across sleep, disconnect, or excluded apps', async () => {
    const daemon = new MockDaemon();
    let current = { appId: 'com.apple.Notes', appName: 'Notes', pid: 10, monotonicMs: 10_000 };
    daemon.handlers.activity = () => current;

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 300_000,
      defaultCollection: { duration: true, screenshots: false, structured: false },
      appCollectionRules: { 'com.1password.1password': { duration: false, screenshots: false, structured: false } },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 40 });

    await collector.start();
    await collector.settleCapture();

    // 1. Long stay exceeding 300s is capped at 300000ms when switching to excluded 1Password.
    current = { appId: 'com.1password.1password', appName: '1Password', pid: 20, monotonicMs: 410_000 };
    daemon.emitAppActivated('com.1password.1password', '1Password', 20, 410_000);
    await collector.settleCapture();

    // 2. Switching away from excluded 1Password does NOT record any duration for 1Password.
    current = { appId: 'com.apple.Safari', appName: 'Safari', pid: 30, monotonicMs: 440_000 };
    daemon.emitAppActivated('com.apple.Safari', 'Safari', 30, 440_000);
    await collector.settleCapture();

    // 3. Daemon disconnects for 50s -> continuity MUST break, zero backfill on reconnect.
    daemon.emitDisconnect();
    current = { appId: 'com.apple.Safari', appName: 'Safari', pid: 30, monotonicMs: 490_000 };
    daemon.emitReconnect();
    await new Promise(r => setTimeout(r, 40));
    await collector.settleCapture();

    // 4. System sleep breaks continuity -> zero backfill.
    daemon.emitSleep(500_000);
    current = { appId: 'com.apple.Safari', appName: 'Safari', pid: 30, monotonicMs: 600_000 };

    const items = await drainQueue(queue, cfg.serverUrl);
    const durations = activityDurationsByApp(items);
    expect(durations.get('com.apple.Notes')).toContain(300_000);
    expect(durations.has('com.1password.1password')).toBe(false);
    // Safari never got backfilled for the 50s disconnect gap.
    const safariDurations = durations.get('com.apple.Safari') ?? [];
    expect(safariDurations.every(d => d < 10_000)).toBe(true);
  });

  it('coalesces rapid app/window events via debounce and scopes dedupe by appId + displayId + configGeneration', async () => {
    const daemon = new MockDaemon();
    let current = { appId: 'com.microsoft.VSCode', appName: 'VS Code', pid: 100, monotonicMs: 10_000 };
    let nextShot = makeFakeScreenshot(1, 'display-A');
    daemon.handlers.activity = () => current;
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'nominal', powerSave: false } });
    daemon.handlers['capture-screen'] = () => nextShot;
    daemon.handlers['ax-context'] = () => ({ status: 'ok', appId: current.appId, pid: current.pid, windowTitle: 'Workspace', displayId: nextShot.displayId, windowId: 101, windowBounds: { x: 0, y: 0, width: 1000, height: 800 }, focusEpoch: 1, browserPrivateState: 'not_browser', text: '', textNodeCount: 0, truncated: false, maskCoverageComplete: true, rejectedMasks: [] });
    daemon.handlers.ocr = () => ({ text: '' });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      imageDedupeMode: 'balanced' as const,
      defaultCollection: { duration: false, screenshots: true, structured: false },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 60 });

    await collector.start();
    await collector.settleCapture();
    expect(daemon.watchCalls[0]).toEqual({ enabled: true, observeWindows: true });
    expect(queue.stats().depth).toBe(1);

    // Rapid burst of window_changed events coalesces into ONE capture-screen call, and identical frame is deduped.
    const beforeBurst = daemon.requests.filter(r => r.cmd === 'capture-screen').length;
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 10_010);
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 10_020);
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 10_030);
    await new Promise(r => setTimeout(r, 120));
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen').length - beforeBurst).toBe(1);
    expect(queue.stats().depth).toBe(1); // Deduped!

    // Same pixels on a DIFFERENT displayId MUST NOT be deduplicated.
    nextShot = makeFakeScreenshot(1, 'display-B');
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 10_200);
    await new Promise(r => setTimeout(r, 120));
    await collector.settleCapture();
    expect(queue.stats().depth).toBe(2);

    // Same pixels after switching to a DIFFERENT appId MUST NOT be deduplicated.
    current = { appId: 'com.apple.Terminal', appName: 'Terminal', pid: 200, monotonicMs: 10_400 };
    daemon.emitAppActivated('com.apple.Terminal', 'Terminal', 200, 10_400);
    await new Promise(r => setTimeout(r, 120));
    await collector.settleCapture();
    expect(queue.stats().depth).toBe(3);

    // Same appId + displayId + pixels after updateConfig (new configGeneration) MUST NOT be deduplicated.
    collector.stop();
    await collector.settleCapture();
    collector.updateConfig({ ...cfg, masks: [{ x: 0, y: 0, width: 0.1, height: 0.1 }] });
    await collector.start();
    await collector.settleCapture();
    expect(queue.stats().depth).toBe(4);
  });

  it('handles display_unknown cleanly without erroring, and handles permission_required on TCC revocation', async () => {
    const daemon = new MockDaemon();
    daemon.handlers.activity = () => ({ appId: 'com.microsoft.VSCode', appName: 'VS Code', pid: 100, monotonicMs: 5000 });
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'nominal', powerSave: false } });
    daemon.handlers['capture-screen'] = () => ({ status: 'display_unknown' });
    daemon.handlers['ax-context'] = () => ({ status: 'ok', appId: 'com.microsoft.VSCode', pid: 100, windowTitle: 'Editor', displayId: '1', windowId: 101, focusEpoch: 1, browserPrivateState: 'not_browser', text: '', textNodeCount: 0, truncated: false, maskCoverageComplete: true, rejectedMasks: [] });
    daemon.handlers.ocr = () => ({ text: '' });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      defaultCollection: { duration: true, screenshots: true, structured: false },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 30 });

    await collector.start();
    await collector.settleCapture();

    // Duration recorded, screenshot skipped, state stays capturing (NOT paused/error).
    expect(collector.status().state).toBe('capturing');
    expect(queue.stats().depth).toBe(1);

    // Now simulate TCC revocation at capture time.
    daemon.handlers['capture-screen'] = () => ({ status: 'permission_required' });
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 6000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();
    expect(collector.status().state).toBe('permission_required');
  });

  it('degrades screenshots under thermal stress without adding AX and recovers after 2 healthy samples', async () => {
    const daemon = new MockDaemon();
    let thermal: 'nominal' | 'serious' = 'serious';
    let shotSeed = 1;
    daemon.handlers.activity = () => ({ appId: 'com.microsoft.VSCode', appName: 'VS Code', pid: 100, monotonicMs: 5000 + shotSeed * 1000 });
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: thermal, powerSave: false } });
    daemon.handlers['capture-screen'] = () => makeFakeScreenshot(++shotSeed, '1');
    daemon.handlers['ax-context'] = () => ({ status: 'ok', appId: 'com.microsoft.VSCode', pid: 100, windowTitle: 'Editor', displayId: '1', windowId: 101, focusEpoch: 1, browserPrivateState: 'not_browser', text: '', textNodeCount: 0, truncated: false, maskCoverageComplete: true, rejectedMasks: [] });
    daemon.handlers.ocr = () => ({ text: '' });
    mocks.metadata.mockImplementation(async () => ({
      version: 1, observedAt: '2026-09-14T01:00:00Z',
      collector: { version: 'synthetic' }, device: { osVersion: '15.0' },
      state: { screenLocked: false, thermalState: thermal, powerSave: false },
    }));

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      defaultCollection: { duration: true, screenshots: true, structured: false },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 30 });

    // Sample 1 (serious): duration recorded, screenshots degraded (skipped), AX text NOT extracted when structured=false.
    await collector.start();
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);
    expect(daemon.requests.filter(r => r.cmd === 'ax-context')).toHaveLength(0);

    // Sample 2 (1st healthy): still degraded due to hysteresis!
    thermal = 'nominal';
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 7000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);

    // Sample 3 (2nd consecutive healthy): recovers and captures screenshot!
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 8000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(1);
    expect(daemon.requests.filter(r => r.cmd === 'ax-context' && r.params.includeText === true)).toHaveLength(0);
  });

  it('does not double-count or backfill excluded apps when activation arrives mid-deferred enqueue', async () => {
    const daemon = new MockDaemon();
    let current = { appId: 'com.apple.Notes', appName: 'Notes', pid: 10, monotonicMs: 10_000 };
    daemon.handlers.activity = () => current;

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      defaultCollection: { duration: true, screenshots: false, structured: false },
      appCollectionRules: { 'com.1password.1password': { duration: false, screenshots: false, structured: false } },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();

    let releaseSecondEnqueue!: () => void;
    let enqueueCalls = 0;
    const origEnqueue = queue.enqueue.bind(queue);
    vi.spyOn(queue, 'enqueue').mockImplementation(async (...args) => {
      enqueueCalls++;
      if (enqueueCalls === 2) {
        await new Promise<void>(resolve => { releaseSecondEnqueue = resolve; });
      }
      return await origEnqueue(...args);
    });

    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 200 });
    await collector.start();
    await collector.settleCapture(); // enqueue #1 anchors Notes at 10_000

    // Trigger a periodic capture for Notes at 15_000 whose enqueue (#2) pauses mid-write.
    current = { appId: 'com.apple.Notes', appName: 'Notes', pid: 10, monotonicMs: 15_000 };
    daemon.emitWindowChanged('com.apple.Notes', 'Notes', 10, 15_000);
    await new Promise(r => setTimeout(r, 240));
    expect(enqueueCalls).toBe(2);

    // While enqueue #2 is suspended, user switches to excluded 1Password at 16_000,
    // and later to Terminal at 26_000.
    current = { appId: 'com.1password.1password', appName: '1Password', pid: 20, monotonicMs: 16_000 };
    daemon.emitAppActivated('com.1password.1password', '1Password', 20, 16_000);
    releaseSecondEnqueue();
    await new Promise(r => setTimeout(r, 40));

    current = { appId: 'com.apple.Terminal', appName: 'Terminal', pid: 30, monotonicMs: 26_000 };
    daemon.emitAppActivated('com.apple.Terminal', 'Terminal', 30, 26_000);
    await collector.settleCapture();

    const items = await drainQueue(queue, cfg.serverUrl);
    const durations = activityDurationsByApp(items);
    const notesTotal = (durations.get('com.apple.Notes') ?? []).reduce((a, b) => a + b, 0);
    // Exact total for Notes: 5000ms (10_000->15_000) + 1000ms (15_000->16_000) = 6000ms.
    // Neither double-counted nor backfilled with 10_000ms of excluded 1Password time!
    expect(notesTotal).toBe(6000);
    expect(durations.has('com.1password.1password')).toBe(false);
  });

  it('never anchors or seals activation duration while battery-paused', async () => {
    const daemon = new MockDaemon();
    daemon.handlers.activity = () => ({ appId: 'com.apple.Notes', appName: 'Notes', pid: 10, monotonicMs: 10_000 });
    daemon.handlers.power = () => ({ onBattery: true, charging: false, batteryPercent: 30 });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      pauseOnBattery: true,
      defaultCollection: { duration: true, screenshots: false, structured: false },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 200 });

    await collector.start();
    await collector.settleCapture();
    expect(collector.status().state).toBe('paused');
    expect(queue.stats().depth).toBe(0);

    // Rapid app switches while battery-paused must NOT establish or seal any duration!
    daemon.emitAppActivated('com.apple.Terminal', 'Terminal', 20, 12_000);
    daemon.emitAppActivated('com.microsoft.VSCode', 'VS Code', 30, 18_000);
    await collector.settleCapture();
    expect(queue.stats().depth).toBe(0);
  });

  it('reconciles watch on every handshake/resume and clears dead daemon sleep state on disconnect + OS resume', async () => {
    const daemon = new MockDaemon();
    daemon.handlers.activity = () => ({ appId: 'com.apple.Terminal', appName: 'Terminal', pid: 10, monotonicMs: 10_000 });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      defaultCollection: { duration: true, screenshots: false, structured: false },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 30 });

    await collector.start();
    await collector.settleCapture();
    const initialWatches = daemon.watchCalls.length;

    // 1. Daemon emits sleep, then crashes & reconnects WITHOUT emitting system_wake while OS is suspended.
    const pm = powerMonitor as unknown as EventEmitter;
    pm.emit('suspend');
    daemon.emitSleep(11_000);
    daemon.emitDisconnect();
    daemon.emitReconnect(); // Reconnect while OS is still suspended MUST still reconcile watch!
    expect(daemon.watchCalls.length).toBeGreaterThan(initialWatches);
    expect(daemon.watchCalls.at(-1)).toEqual({ enabled: true, observeWindows: false });

    // 2. OS emits resume (no daemon system_wake ever arrives): collector MUST resume capturing!
    const depthBeforeResume = queue.stats().depth;
    daemon.handlers.activity = () => ({ appId: 'com.apple.Terminal', appName: 'Terminal', pid: 10, monotonicMs: 25_000 });
    pm.emit('resume');
    await collector.settleCapture();
    expect(collector.status().state).toBe('capturing');
    expect(queue.stats().depth).toBeGreaterThanOrEqual(depthBeforeResume);

    // 3. Event sequence gap invalidates duration continuity so dropped transitions never backfill.
    daemon.emitAppActivated('com.apple.Notes', 'Notes', 20, 45_000, true);
    await collector.settleCapture();
    const items = await drainQueue(queue, cfg.serverUrl);
    const durations = activityDurationsByApp(items);
    // The 20s interval across the seq gap (25_000 -> 45_000) MUST NOT be credited to Terminal.
    expect(durations.get('com.apple.Terminal') ?? []).not.toContain(20_000);
  });

  it('handles stale_display without erroring and reschedules capture', async () => {
    const daemon = new MockDaemon();
    let captureAttempt = 0;
    daemon.handlers.activity = () => ({ appId: 'com.microsoft.VSCode', appName: 'VS Code', pid: 100, monotonicMs: 5000 + captureAttempt * 100 });
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'nominal', powerSave: false } });
    daemon.handlers['capture-screen'] = () => {
      captureAttempt++;
      return captureAttempt === 1 ? { status: 'stale_display' } : makeFakeScreenshot(42, 'display-2');
    };
    daemon.handlers['ax-context'] = () => ({ status: 'ok', appId: 'com.microsoft.VSCode', pid: 100, windowTitle: 'Editor', displayId: captureAttempt === 0 ? 'display-1' : 'display-2', windowId: 101, focusEpoch: 1, browserPrivateState: 'not_browser', text: '', textNodeCount: 0, truncated: false, maskCoverageComplete: true, rejectedMasks: [] });
    daemon.handlers.ocr = () => ({ text: '' });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      defaultCollection: { duration: false, screenshots: true, structured: false },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 40 });

    await collector.start();
    await new Promise(r => setTimeout(r, 120));
    await collector.settleCapture();

    expect(captureAttempt).toBe(2);
    expect(collector.status().state).toBe('capturing');
    expect(queue.stats().depth).toBe(1);
  });

  it('prevents stale foreground RPC from rewinding duration anchor across A -> excluded B -> A', async () => {
    const daemon = new MockDaemon();
    let releaseStaleActivity!: () => void;
    let activityCalls = 0;
    daemon.handlers.activity = async () => {
      activityCalls++;
      if (activityCalls === 1) {
        // Stale response for A at 1500ms resolves AFTER intervening A->excluded B->A activations.
        await new Promise<void>(resolve => { releaseStaleActivity = resolve; });
        return { appId: 'com.apple.Notes', appName: 'Notes', pid: 10, monotonicMs: 1500 };
      }
      return { appId: 'com.apple.Notes', appName: 'Notes', pid: 10, monotonicMs: 2650 };
    };

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      defaultCollection: { duration: true, screenshots: false, structured: false },
      appCollectionRules: { 'com.1password.1password': { duration: false, screenshots: false, structured: false } },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 200 });

    await collector.start();
    await new Promise(r => setTimeout(r, 20));
    expect(activityCalls).toBe(1);

    // Intervening activation sequence: excluded 1Password at 1600ms, then back to Notes at 2600ms.
    daemon.emitAppActivated('com.1password.1password', '1Password', 20, 1600);
    daemon.emitAppActivated('com.apple.Notes', 'Notes', 10, 2600);
    // Now release the stale foreground RPC (1500ms) -> must NOT rewind the 2600ms anchor!
    releaseStaleActivity();
    await collector.settleCapture();

    // Switch to Terminal at 3000ms -> Notes should get ONLY 400ms (2600->3000), NOT 1500ms!
    daemon.emitAppActivated('com.apple.Terminal', 'Terminal', 30, 3000);
    await collector.settleCapture();

    const items = await drainQueue(queue, cfg.serverUrl);
    const durations = activityDurationsByApp(items);
    const notesDurations = durations.get('com.apple.Notes') ?? [];
    expect(notesDurations).toContain(400);
    expect(notesDurations).not.toContain(1500);
  });

  it('discards screenshot acquired across an intervening A -> B -> A window transition', async () => {
    const daemon = new MockDaemon();
    let releaseFirstShot!: () => void;
    let shotCalls = 0;
    daemon.handlers.activity = () => ({ appId: 'com.microsoft.VSCode', appName: 'VS Code', pid: 100, monotonicMs: 5000 + shotCalls * 100 });
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'nominal', powerSave: false } });
    daemon.handlers['capture-screen'] = async () => {
      shotCalls++;
      if (shotCalls === 1) {
        await new Promise<void>(resolve => { releaseFirstShot = resolve; });
        return makeFakeScreenshot(11, 'display-1');
      }
      return makeFakeScreenshot(22, 'display-2');
    };
    daemon.handlers['ax-context'] = () => ({ status: 'ok', appId: 'com.microsoft.VSCode', pid: 100, windowTitle: 'Editor', displayId: shotCalls === 0 ? 'display-1' : 'display-2', windowId: 101, focusEpoch: 1, browserPrivateState: 'not_browser', text: '', textNodeCount: 0, truncated: false, maskCoverageComplete: true, rejectedMasks: [] });
    daemon.handlers.ocr = () => ({ text: '' });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      defaultCollection: { duration: false, screenshots: true, structured: false },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 40 });

    await collector.start();
    await new Promise(r => setTimeout(r, 20));
    expect(shotCalls).toBe(1);

    // Intervening window transitions while capture #1 is in flight (A -> B -> A).
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 5050);
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 5060);
    releaseFirstShot();

    await new Promise(r => setTimeout(r, 140));
    await collector.settleCapture();

    // First stale frame was discarded; second clean frame was saved (depth == 1, shotCalls == 2).
    expect(shotCalls).toBe(2);
    expect(queue.stats().depth).toBe(1);
  });

  it('resets healthy hysteresis streak when an early battery pause interrupts recovery', async () => {
    const daemon = new MockDaemon();
    let thermal: 'nominal' | 'serious' = 'serious';
    let powerState: { onBattery?: boolean; charging?: boolean; batteryPercent?: number } = { onBattery: false, charging: true, batteryPercent: 100 };
    let seq = 1;
    daemon.handlers.activity = () => ({ appId: 'com.microsoft.VSCode', appName: 'VS Code', pid: 100, monotonicMs: 5000 + seq * 1000 });
    daemon.handlers.power = () => powerState;
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: thermal, powerSave: false } });
    daemon.handlers['capture-screen'] = () => makeFakeScreenshot(++seq, '1');
    daemon.handlers['ax-context'] = () => ({ status: 'ok', appId: 'com.microsoft.VSCode', pid: 100, windowTitle: 'Editor', displayId: '1', windowId: 101, focusEpoch: 1, browserPrivateState: 'not_browser', text: '', textNodeCount: 0, truncated: false, maskCoverageComplete: true, rejectedMasks: [] });
    daemon.handlers.ocr = () => ({ text: '' });
    mocks.metadata.mockImplementation(async () => ({
      version: 1, observedAt: '2026-09-14T01:00:00Z',
      collector: { version: 'synthetic' }, device: { osVersion: '15.0' },
      state: { screenLocked: false, thermalState: thermal, powerSave: false },
    }));

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      pauseOnBattery: true,
      defaultCollection: { duration: false, screenshots: true, structured: false },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 30 });

    // 1. Hot -> degraded (0 screenshots).
    await collector.start();
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);

    // 2. First healthy sample (streak = 1, still degraded).
    thermal = 'nominal';
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 6000);
    await new Promise(r => setTimeout(r, 70));
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);

    // 3. Early battery pause interrupts recovery -> must reset healthy streak to 0!
    powerState = { onBattery: true, charging: false, batteryPercent: 80 };
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 7000);
    await new Promise(r => setTimeout(r, 70));
    await collector.settleCapture();
    expect(collector.status().state).toBe('paused');

    // 4. Back on AC + nominal (1st healthy after pause) -> MUST still be degraded!
    powerState = { onBattery: false, charging: true, batteryPercent: 85 };
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 8000);
    await new Promise(r => setTimeout(r, 70));
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);

    // 5. Second consecutive healthy sample after pause -> recovers and captures screenshot!
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 9000);
    await new Promise(r => setTimeout(r, 70));
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(1);
  });
});
