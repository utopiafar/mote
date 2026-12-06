import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig } from '../src/config';
import { DurableQueue } from '../src/queue';
import { imageFeatures } from '../src/image-dedupe';
import { redactSecrets, reviewContentUpload, defaultUploadGate } from '../src/upload-gate';
import { combineAxAndVisionText, matchesExcludedBrowserHost, mergeNormalizedMasks, normalizeExcludedBrowserHosts } from '../src/browser-policy';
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
    desktopCapturer: { getSources: vi.fn(() => { throw new Error('desktopCapturer must not be called'); }) },
    nativeImage: { createFromBitmap: vi.fn() },
    powerMonitor: Object.assign(new EventEmitter(), { getSystemIdleTime: mocks.idle, getSystemIdleState: mocks.idleState }),
    screen: { getPrimaryDisplay: () => ({ id: 1, size: { width: 1440, height: 900 }, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }) },
    systemPreferences: { getMediaAccessStatus: mocks.permission },
  };
});

vi.mock('../src/record-metadata', () => ({ collectRecordMetadata: mocks.metadata }));

import { Collector } from '../src/collector';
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
    protocolVersion: 1, sessionId: 'ax-session', monotonicMs: 1000, macOSVersion: '15.0.0',
    capabilities: { sckScreenshot: true, axObserver: true, processTap: true },
    permissions: { screen: true, accessibility: true },
  };
  requests: { cmd: string; params: Record<string, unknown> }[] = [];
  handlers: Record<string, (params: Record<string, unknown>) => unknown> = {};
  private eventListeners = new Set<(event: DaemonEvent) => void>();
  private seq = 0;

  async ensureConnected(): Promise<DaemonReadyInfo> { return this.readyInfo; }
  async request<T = unknown>(cmd: string, params: Record<string, unknown> = {}): Promise<T> {
    this.requests.push({ cmd, params });
    const handler = this.handlers[cmd];
    if (!handler) throw new Error(`Unhandled mock cmd: ${cmd}`);
    return await handler(params) as T;
  }
  async setWatch(options: DaemonWatchOptions) { return { enabled: options.enabled, observeWindows: options.enabled && options.observeWindows }; }
  onEvent(listener: (event: DaemonEvent) => void) { this.eventListeners.add(listener); return () => this.eventListeners.delete(listener); }
  onReady() { return () => undefined; }
  onDisconnect() { return () => undefined; }
  onReconnect() { return () => undefined; }
  async close() { this.connected = false; }

  emitWindowChanged(appId: string, appName: string, pid: number, monotonicMs: number) {
    this.seq++;
    const event: DaemonEvent = {
      event: 'window_changed', sessionId: this.readyInfo.sessionId, seq: this.seq,
      monotonicMs, observedAt: new Date().toISOString(),
      payload: { appId, appName, pid, notification: 'AXTitleChanged' },
    };
    for (const l of this.eventListeners) l(event);
  }
}

describe('Deterministic secret redaction & browser policy helpers', () => {
  it('redacts PEM keys, AWS keys, GitHub tokens, API keys, JWTs, and credential URLs', () => {
    const sample = [
      'AWS=AKIA1234567890ABCDEF',
      'GH=ghp_abcdefghijklmnopqrstuvwxyz123456',
      'OPENAI=sk-proj-abcdefghijklmnopqrstuvwxyz123456',
      'JWT=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.signatureToken12345',
      'URL=https://alice:supersecret@api.example.com/v1',
      '-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw\n-----END PRIVATE KEY-----',
    ].join('\n');
    const result = redactSecrets(sample);
    expect(result.redacted).toBe(true);
    expect(result.kinds).toEqual(expect.arrayContaining([
      'pem_private_key', 'aws_access_key', 'github_token', 'api_secret_key', 'jwt_token', 'credential_url',
    ]));
    expect(result.text).not.toContain('AKIA1234567890ABCDEF');
    expect(result.text).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz123456');
    expect(result.text).not.toContain('sk-proj-abcdefghijklmnopqrstuvwxyz123456');
    expect(result.text).not.toContain('supersecret');
    expect(result.text).not.toContain('MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcw');
    expect(result.text).toContain('[REDACTED_SECRET]@api.example.com/v1');
  });

  it('drops raw screenshot pixels on detected secrets OR failed pixel OCR even with empty blockedText', async () => {
    const secretReview = await reviewContentUpload(
      { ...defaultUploadGate, failureAction: 'allow', blockedText: [] },
      { text: 'Deploy key: sk-proj-abcdefghijklmnopqrstuvwxyz123456', windowTitle: 'Terminal', hasImage: true },
    );
    expect(secretReview.secretDetected).toBe(true);
    expect(secretReview.dropImage).toBe(true);
    expect(secretReview.decision).toBe('hold');
    expect(secretReview.text).toBe('Deploy key: [REDACTED_SECRET]');

    const ocrFailReview = await reviewContentUpload(
      { ...defaultUploadGate, failureAction: 'allow', blockedText: [] },
      { text: 'Clean AX text', windowTitle: 'Editor', hasImage: true, imageOcrFailed: true },
    );
    expect(ocrFailReview.dropImage).toBe(true);
    expect(ocrFailReview.decision).toBe('hold');

    // Secret located in the tail of a >100k Vision string (past storage truncation) MUST still be detected via extraTexts!
    const hugeAx = 'A'.repeat(16_000);
    const hugeVisionWithTailSecret = 'B'.repeat(85_000) + '\nTAIL=sk-proj-abcdefghijklmnopqrstuvwxyz123456';
    const tailReview = await reviewContentUpload(
      { ...defaultUploadGate, failureAction: 'allow', blockedText: [] },
      {
        text: `${hugeAx}\n${hugeVisionWithTailSecret}`.slice(0, 100_000),
        extraTexts: [hugeAx, hugeVisionWithTailSecret],
        windowTitle: 'Long Doc',
        hasImage: true,
      },
    );
    expect(tailReview.secretDetected).toBe(true);
    expect(tailReview.dropImage).toBe(true);
  });

  it('normalizes excluded browser hosts, canonicalizes trailing dots, and fails closed on missing/malformed URLs', () => {
    expect(normalizeExcludedBrowserHosts(['*.Bank.Example.com.', 'vault.local'])).toEqual(['bank.example.com', 'vault.local']);
    expect(matchesExcludedBrowserHost('https://sub.bank.example.com/login', ['bank.example.com'])).toBe(true);
    expect(matchesExcludedBrowserHost('https://bank.example.com./login', ['bank.example.com'])).toBe(true);
    expect(matchesExcludedBrowserHost('https://notbank.example.com/', ['bank.example.com'])).toBe(false);
    expect(matchesExcludedBrowserHost('not-a-valid-url', ['bank.example.com'])).toBe(true);
    expect(matchesExcludedBrowserHost(undefined, ['bank.example.com'])).toBe(true);
    expect(matchesExcludedBrowserHost('', ['bank.example.com'])).toBe(true);
    expect(matchesExcludedBrowserHost(undefined, [])).toBe(false);
  });

  it('merges owner and rejected-input pixel masks and reports overflow instead of dropping silently', () => {
    const merged = mergeNormalizedMasks(
      [{ x: 0, y: 0, width: 0.2, height: 0.1 }],
      [
        { x: 0, y: 0, width: 0.2, height: 0.1 }, // duplicate
        { x: 0.5, y: 0.2, width: 0.3, height: 0.1 },
      ],
      10,
    );
    expect(merged.overflowed).toBe(false);
    expect(merged.masks).toEqual([
      { x: 0, y: 0, width: 0.2, height: 0.1 },
      { x: 0.5, y: 0.2, width: 0.3, height: 0.1 },
    ]);

    const overflowed = mergeNormalizedMasks(
      [{ x: 0, y: 0, width: 0.2, height: 0.1 }],
      [
        { x: 0.3, y: 0.1, width: 0.1, height: 0.1 },
        { x: 0.5, y: 0.2, width: 0.1, height: 0.1 },
      ],
      2,
    );
    expect(overflowed.overflowed).toBe(true);

    expect(combineAxAndVisionText('Line 1\nLine 2', 'Line 2\nLine 3')).toEqual({
      text: 'Line 1\nLine 2\nLine 3',
      textSource: 'ax_and_ocr',
    });
    expect(combineAxAndVisionText('Line 1', 'Line 1')).toEqual({
      text: 'Line 1',
      textSource: 'ax',
    });
  });
});

describe.skipIf(process.platform !== 'darwin')('Collector PR 2 generic AX, window-bound SCK, browser privacy, pixel secret inspection & dedupe', () => {
  let directory: string;
  let collector: Collector | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'mote-ax-privacy-'));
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
    const items: NonNullable<Awaited<ReturnType<DurableQueue['next']>>>[] = [];
    while (true) {
      const item = await queue.next(Date.now());
      if (!item) break;
      items.push(item);
      await queue.acknowledge(item.record.event.id, item.record.event.stateSeries?.samples.length ?? 0, origin);
    }
    return items;
  }

  it('binds windowId/displayId/masks into capture-screen, runs pixel secret inspection, and never lets visual dedupe suppress changed AX text', async () => {
    const daemon = new MockDaemon();
    const richTextA = 'Project Architecture Specification Document\nSection 1: Overview of ScreenCaptureKit\nSection 2: Generic Accessibility Tree Extraction';
    const richTextB = 'Project Architecture Specification Document\nSection 3: Updated Content After Scrolling Inside Identical Chrome Frame\nSection 4: Search Index';
    let currentAxText = richTextA;
    const sameFrame = makeFakeScreenshot(7, 'display-1');

    daemon.handlers.activity = () => ({ appId: 'com.microsoft.VSCode', appName: 'VS Code', pid: 100, monotonicMs: 10_000 });
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'nominal', powerSave: false } });
    daemon.handlers['ax-context'] = () => ({
      status: 'ok',
      appId: 'com.microsoft.VSCode',
      pid: 100,
      windowTitle: 'architecture.md — mote',
      displayId: 'display-1',
      windowId: 777,
      windowBounds: { x: 10, y: 20, width: 1200, height: 800 },
      focusEpoch: 4,
      browserPrivateState: 'not_browser',
      text: currentAxText,
      textNodeCount: 5,
      truncated: false,
      maskCoverageComplete: true,
      rejectedMasks: [{ x: 0.4, y: 0.5, width: 0.2, height: 0.05 }],
    });
    daemon.handlers['capture-screen'] = () => sameFrame;
    daemon.handlers.ocr = () => ({ text: currentAxText });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      masks: [{ x: 0, y: 0, width: 0.1, height: 0.1 }],
      defaultCollection: { duration: false, screenshots: true, structured: true },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 30 });

    await collector.start();
    await collector.settleCapture();

    // Verify window binding and merged owner + rejected-input masks were forwarded to capture-screen!
    const screenReq = daemon.requests.find(r => r.cmd === 'capture-screen');
    expect(screenReq?.params.expectedWindowId).toBe(777);
    expect(screenReq?.params.expectedDisplayId).toBe('display-1');
    expect(screenReq?.params.expectedFocusEpoch).toBe(4);
    expect(screenReq?.params.masks).toEqual([
      { x: 0, y: 0, width: 0.1, height: 0.1 },
      { x: 0.4, y: 0.5, width: 0.2, height: 0.05 },
    ]);
    expect(daemon.requests.filter(r => r.cmd === 'ocr')).toHaveLength(1);

    // Trigger second capture with IDENTICAL screenshot pixels but CHANGED AX text -> must NOT be visually deduplicated!
    currentAxText = richTextB;
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 11_000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();

    // Reload DurableQueue from disk to confirm windowTitle, ocr.status, and metadata survive reload!
    const reloaded = new DurableQueue(directory, cfg);
    await reloaded.initialize();
    const items = await drainQueue(reloaded, cfg.serverUrl);
    expect(items).toHaveLength(2);
    expect(items[0]!.record.event.windowTitle).toBe('architecture.md — mote');
    expect(items[0]!.record.event.ocr?.status).toBe('completed');
    expect(items[0]!.record.event.metadata?.capture?.textSource).toBe('ax');
    expect(items[0]!.record.event.ocrText).toBe(richTextA);
    expect(items[1]!.record.event.ocrText).toBe(richTextB);
  });

  it('catches pixel-only secrets via mandatory Vision OCR even when AX text is rich, and drops screenshot if OCR fails', async () => {
    const daemon = new MockDaemon();
    const richCleanAx = 'Dashboard Analytics Report\nMonthly Revenue Growth Chart\nRegional Comparison Table\nQuarter Summary Overview';
    let ocrMode: 'secret' | 'throw' = 'secret';

    daemon.handlers.activity = () => ({ appId: 'com.microsoft.VSCode', appName: 'VS Code', pid: 100, monotonicMs: 10_000 });
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'nominal', powerSave: false } });
    daemon.handlers['ax-context'] = () => ({
      status: 'ok', appId: 'com.microsoft.VSCode', pid: 100, windowTitle: 'Dashboard',
      displayId: '1', windowId: 88, focusEpoch: 1, browserPrivateState: 'not_browser',
      text: richCleanAx, textNodeCount: 4, truncated: false, maskCoverageComplete: true, rejectedMasks: [],
    });
    daemon.handlers['capture-screen'] = () => makeFakeScreenshot(15, '1');
    daemon.handlers.ocr = () => {
      if (ocrMode === 'throw') throw new Error('Vision OCR crashed');
      return { text: 'Canvas badge: sk-proj-abcdefghijklmnopqrstuvwxyz123456' };
    };

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      uploadGate: { enabled: true, blockedText: [], failureAction: 'allow' as const },
      defaultCollection: { duration: false, screenshots: true, structured: true },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 30 });

    // 1. Secret rendered only in screenshot pixels -> screenshot dropped, only clean AX text held!
    await collector.start();
    await collector.settleCapture();
    let listed = queue.contentRecords();
    expect(listed).toHaveLength(1);
    expect(listed[0]!.blobHash).toBeUndefined();
    expect(listed[0]!.event.imageMime).toBeUndefined();
    expect(listed[0]!.syncBlocked).toBe(true);
    expect(listed[0]!.event.ocrText).not.toContain('sk-proj-');

    // 2. Vision OCR throws on screenshot even with empty blockedText -> screenshot STILL suppressed!
    ocrMode = 'throw';
    daemon.emitWindowChanged('com.microsoft.VSCode', 'VS Code', 100, 12_000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();
    listed = queue.contentRecords();
    expect(listed.every(r => r.blobHash === undefined)).toBe(true);
  });

  it('suppresses screenshots when AX mask coverage is incomplete or browser AX permission is unavailable', async () => {
    const daemon = new MockDaemon();
    let app = { appId: 'com.google.Chrome', appName: 'Google Chrome', pid: 200, monotonicMs: 10_000 };
    let axResponse: Record<string, unknown> = { status: 'permission_required' };
    daemon.handlers.activity = () => app;
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'nominal', powerSave: false } });
    daemon.handlers['ax-context'] = () => axResponse;
    daemon.handlers['capture-screen'] = () => makeFakeScreenshot(9, 'display-1');
    daemon.handlers.ocr = () => ({ text: 'Should not capture' });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      excludedBrowserHosts: [], // Even with empty host exclusions, browser MUST fail closed without AX!
      defaultCollection: { duration: false, screenshots: true, structured: true },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 30 });

    // 1. Browser + AX permission_required -> zero screenshots!
    await collector.start();
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);
    expect(queue.stats().depth).toBe(0);

    // 2. Non-browser + truncated / incomplete mask coverage -> screenshot suppressed (never uploads unmasked pixels)!
    app = { appId: 'com.apple.Notes', appName: 'Notes', pid: 300, monotonicMs: 11_000 };
    axResponse = {
      status: 'ok', appId: 'com.apple.Notes', pid: 300, windowTitle: 'Long Note',
      displayId: 'display-1', windowId: 301, focusEpoch: 1, browserPrivateState: 'not_browser',
      text: 'Verified leaf text', textNodeCount: 1, truncated: true, maskCoverageComplete: false, rejectedMasks: [],
    };
    daemon.emitWindowChanged('com.apple.Notes', 'Notes', 300, 11_000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);
    // Verified AX leaf text is still preserved without unmasked screenshot pixels.
    expect(queue.contentRecords()).toHaveLength(1);
    expect(queue.contentRecords()[0]!.blobHash).toBeUndefined();
  });

  it('blocks private/unknown browser windows and excludedBrowserHosts fail-closed before taking any screenshot', async () => {
    const daemon = new MockDaemon();
    let axResponse: Record<string, unknown> = {
      status: 'ok', appId: 'com.google.Chrome', pid: 200, windowTitle: '',
      browserPrivateState: 'private', text: '', textNodeCount: 0, truncated: false, maskCoverageComplete: false, rejectedMasks: [],
    };
    daemon.handlers.activity = () => ({ appId: 'com.google.Chrome', appName: 'Google Chrome', pid: 200, monotonicMs: 10_000 });
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'nominal', powerSave: false } });
    daemon.handlers['ax-context'] = () => axResponse;
    daemon.handlers['capture-screen'] = () => makeFakeScreenshot(9, 'display-1');
    daemon.handlers.ocr = () => ({ text: 'Public page text' });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      excludedBrowserHosts: ['bank.example.com'],
      defaultCollection: { duration: false, screenshots: true, structured: true },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 30 });

    // 1. Private browser -> zero screenshots, zero queued events.
    await collector.start();
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);
    expect(queue.stats().depth).toBe(0);

    // 2. Unknown browser state -> fail closed!
    axResponse = {
      status: 'ok', appId: 'com.google.Chrome', pid: 200, windowTitle: '',
      browserPrivateState: 'unknown', text: '', textNodeCount: 0, truncated: false, maskCoverageComplete: false, rejectedMasks: [],
    };
    daemon.emitWindowChanged('com.google.Chrome', 'Google Chrome', 200, 11_000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);

    // 3. Excluded browser host -> fail closed!
    axResponse = {
      status: 'ok', appId: 'com.google.Chrome', pid: 200, windowTitle: 'Account',
      displayId: 'display-1', windowId: 201, focusEpoch: 1,
      browserPrivateState: 'normal', browserUrl: 'https://portal.bank.example.com./balances',
      text: 'Checking balance', textNodeCount: 1, truncated: false, maskCoverageComplete: true, rejectedMasks: [],
    };
    daemon.emitWindowChanged('com.google.Chrome', 'Google Chrome', 200, 12_000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);

    // 4. Normal allowed host -> captures cleanly with browserUrl recorded!
    axResponse = {
      status: 'ok', appId: 'com.google.Chrome', pid: 200, windowTitle: 'Docs',
      displayId: 'display-1', windowId: 201, focusEpoch: 1,
      browserPrivateState: 'normal', browserUrl: 'https://docs.example.org/guide',
      text: 'Short heading', textNodeCount: 1, truncated: false, maskCoverageComplete: true, rejectedMasks: [],
    };
    daemon.emitWindowChanged('com.google.Chrome', 'Google Chrome', 200, 13_000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();
    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(1);
    const items = await drainQueue(queue, cfg.serverUrl);
    expect(items).toHaveLength(1);
    expect(items[0]!.record.event.metadata?.capture?.browserUrl).toBe('https://docs.example.org/guide');
    expect(items[0]!.record.event.metadata?.capture?.textSource).toBe('ax_and_ocr');
    expect(items[0]!.record.event.ocrText).toContain('Public page text');
  });

  it('preserves distinct page identity (windowTitle/browserUrl) in AX-only deduplication and emits image-less records under thermal stress', async () => {
    const daemon = new MockDaemon();
    let title = 'Page One';
    let url = 'https://docs.example.org/page-1';
    daemon.handlers.activity = () => ({ appId: 'com.google.Chrome', appName: 'Google Chrome', pid: 400, monotonicMs: 10_000 });
    daemon.handlers.power = () => ({ onBattery: false, charging: true, batteryPercent: 100 });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'serious', powerSave: false } });
    mocks.metadata.mockResolvedValue({
      version: 1, observedAt: '2026-09-14T01:00:00Z',
      collector: { version: 'synthetic' }, device: { osVersion: '15.0' },
      state: { screenLocked: false, thermalState: 'serious', powerSave: false },
    });
    daemon.handlers['ax-context'] = () => ({
      status: 'ok', appId: 'com.google.Chrome', pid: 400, windowTitle: title,
      displayId: '1', windowId: 401, focusEpoch: 1,
      browserPrivateState: 'normal', browserUrl: url,
      text: 'Identical shared boilerplate body text', textNodeCount: 2, truncated: false, maskCoverageComplete: true, rejectedMasks: [],
    });

    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60_000,
      defaultCollection: { duration: false, screenshots: true, structured: true },
    };
    const queue = new DurableQueue(directory, cfg); await queue.initialize();
    collector = new Collector(cfg, queue, '/unused', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon, eventDebounceMs: 30 });

    await collector.start();
    await collector.settleCapture();

    // Navigate to a different page URL/title with IDENTICAL extracted body text -> must NOT dedupe!
    title = 'Page Two';
    url = 'https://docs.example.org/page-2';
    daemon.emitWindowChanged('com.google.Chrome', 'Google Chrome', 400, 11_000);
    await new Promise(r => setTimeout(r, 80));
    await collector.settleCapture();

    expect(daemon.requests.filter(r => r.cmd === 'capture-screen')).toHaveLength(0);
    expect(daemon.requests.filter(r => r.cmd === 'ocr')).toHaveLength(0);

    const reloaded = new DurableQueue(directory, cfg);
    await reloaded.initialize();
    const items = await drainQueue(reloaded, cfg.serverUrl);
    expect(items).toHaveLength(2);
    expect(items[0]!.record.event.windowTitle).toBe('Page One');
    expect(items[0]!.record.event.metadata?.capture?.browserUrl).toBe('https://docs.example.org/page-1');
    expect(items[1]!.record.event.windowTitle).toBe('Page Two');
    expect(items[1]!.record.event.metadata?.capture?.browserUrl).toBe('https://docs.example.org/page-2');
    expect(items.every(i => i.record.event.imageMime === undefined && i.record.event.ocr?.status === 'completed')).toBe(true);
  });
});
