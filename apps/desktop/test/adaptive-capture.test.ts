import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  capturePolicySchema,
  captureSchema,
  DEFAULT_STARTER_UI_PAGE_RULES,
  defaultCapturePolicy,
  uiPageSchema,
  uiPageText,
} from '@mote/shared';
import { defaultConfig } from '../src/config';
import { defaultExcludedAppRules } from '../src/app-collection';
import { CapturePolicyStore, shouldDropNotificationByFilter } from '../src/capture-policy-sync';
import { extractMacStructuredPages } from '../src/semantic-tree';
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

import { Collector } from '../src/collector';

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
    protocolVersion: 1,
    sessionId: 'mock-adaptive-session',
    monotonicMs: 1000,
    macOSVersion: '15.0.0',
    capabilities: { sckScreenshot: true, axObserver: true, processTap: true },
    permissions: { screen: true, accessibility: true },
  };
  private emitter = new EventEmitter();
  requests: { method: string; params: Record<string, unknown> }[] = [];
  handlers: Record<string, (params: Record<string, unknown>) => unknown | Promise<unknown>> = {};

  async request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    this.requests.push({ method, params });
    const handler = this.handlers[method];
    if (!handler) throw new Error(`Unhandled daemon method: ${method}`);
    return await handler(params);
  }
  async setWatch(_options: DaemonWatchOptions): Promise<void> {}
  onEvent(listener: (event: DaemonEvent) => void): () => void {
    this.emitter.on('event', listener);
    return () => this.emitter.off('event', listener);
  }
  onReady(listener: (info: DaemonReadyInfo) => void): () => void {
    this.emitter.on('ready', listener);
    return () => this.emitter.off('ready', listener);
  }
  onDisconnect(listener: () => void): () => void {
    this.emitter.on('disconnect', listener);
    return () => this.emitter.off('disconnect', listener);
  }
}

describe('macOS L1/L2 semantic tree extraction & policy sync', () => {
  it('extracts starter L1 WeChat chat_thread with deterministic [left]/[right] alignment', () => {
    const result = extractMacStructuredPages({
      appId: 'com.tencent.xinWeChat',
      windowTitle: 'Product Team',
      observedAt: '2026-11-02T10:00:00Z',
      truncated: false,
      rules: [...DEFAULT_STARTER_UI_PAGE_RULES],
      nodes: [
        { id: 'root', resourceId: '', role: 'AXWindow', text: '', bounds: { x: 0, y: 0, width: 1000, height: 700 } },
        { id: 'n1', parentId: 'root', childIndex: 0, resourceId: '', role: 'AXStaticText', text: 'Are we shipping batch 2 today?', bounds: { x: 60, y: 120, width: 320, height: 40 } },
        { id: 'n2', parentId: 'root', childIndex: 1, resourceId: '', role: 'AXStaticText', text: 'Yes, running macOS and Android tests now.', bounds: { x: 620, y: 180, width: 320, height: 40 } },
      ],
    });
    expect(result?.layer).toBe('l1');
    expect(result?.pages.length).toBe(1);
    const page = uiPageSchema.parse(result!.pages[0]);
    expect(page.adapterId).toBe('mote.starter.macos.wechat-chat');
    expect(uiPageText(page).split('\n')).toEqual([
      '[left] Are we shipping batch 2 today?',
      '[right] Yes, running macOS and Android tests now.',
    ]);
  });

  it('extracts starter L1 Chrome web_page with browser_url, headings and content', () => {
    const result = extractMacStructuredPages({
      appId: 'com.google.Chrome',
      windowTitle: 'Mote Docs',
      browserUrl: 'https://docs.example.com/guide',
      observedAt: '2026-11-02T10:01:00Z',
      truncated: false,
      rules: [...DEFAULT_STARTER_UI_PAGE_RULES],
      nodes: [
        { id: 'root', resourceId: '', role: 'AXWindow', text: '', bounds: { x: 0, y: 0, width: 1200, height: 800 } },
        { id: 'browser_url', parentId: 'root', childIndex: 0, resourceId: 'browser_url', role: 'AXTextField', text: 'https://docs.example.com/guide', bounds: { x: 0, y: 0, width: 1200, height: 40 } },
        { id: 'h1', parentId: 'root', childIndex: 1, resourceId: '', role: 'AXHeading', text: 'Architecture Overview', bounds: { x: 80, y: 100, width: 800, height: 44 } },
        { id: 'p1', parentId: 'root', childIndex: 2, resourceId: '', role: 'AXStaticText', text: 'Structured accessibility capture runs before fallback screenshots.', bounds: { x: 80, y: 160, width: 900, height: 60 } },
      ],
    });
    expect(result?.layer).toBe('l1');
    const page = uiPageSchema.parse(result!.pages[0]);
    expect(page.adapterId).toBe('mote.starter.macos.chrome-page');
    const urlField = page.objects[0].fields.find(f => f.name === 'url');
    expect(urlField?.values[0].text).toBe('https://docs.example.com/guide');
  });

  it('falls back to L2 mote.semantic-tree page_outline with simplified roles and [left]/[right] tags', () => {
    const result = extractMacStructuredPages({
      appId: 'com.tinyspeck.slackmacgap',
      windowTitle: '#engineering',
      observedAt: '2026-11-02T10:02:00Z',
      truncated: false,
      rules: [...DEFAULT_STARTER_UI_PAGE_RULES],
      nodes: [
        { id: 'root', resourceId: '', role: 'AXWindow', text: '', bounds: { x: 0, y: 0, width: 1000, height: 700 } },
        { id: 'n1', parentId: 'root', childIndex: 0, resourceId: '', role: 'AXHeading', text: 'Release Checklist', bounds: { x: 40, y: 50, width: 900, height: 40 } },
        { id: 'n2', parentId: 'root', childIndex: 1, resourceId: '', role: 'AXStaticText', text: 'Left side message', bounds: { x: 60, y: 120, width: 280, height: 40 } },
        { id: 'n3', parentId: 'root', childIndex: 2, resourceId: '', role: 'AXStaticText', text: 'Right side reply', bounds: { x: 660, y: 180, width: 280, height: 40 } },
      ],
    });
    expect(result?.layer).toBe('l2');
    const page = uiPageSchema.parse(result!.pages[0]);
    expect(page.adapterId).toBe('mote.semantic-tree');
    const outline = uiPageText(page);
    expect(outline).toContain('- [window] #engineering');
    expect(outline).toContain('- [heading] Release Checklist');
    expect(outline).toContain('- [text] [left] Left side message');
    expect(outline).toContain('- [text] [right] Right side reply');
  });

  it('syncs Central capture policy with ETag 304 and persists local cache', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mote-mac-policy-sync-'));
    const originalFetch = globalThis.fetch;
    try {
      const customPolicy = capturePolicySchema.parse({
        ...defaultCapturePolicy(),
        notificationFilter: { excludedAppIds: ['com.example.noisy'], blockedPatterns: ['promo', '/otp:\\s*\\d{6}/'] },
      });
      let calls = 0;
      globalThis.fetch = vi.fn(async (_url, init) => {
        calls++;
        const headers = (init?.headers ?? {}) as Record<string, string>;
        if (headers['If-None-Match'] === '"etag-v2"') return new Response(null, { status: 304 });
        return new Response(JSON.stringify({ revision: 2, etag: '"etag-v2"', policy: customPolicy }), {
          status: 200,
          headers: { 'content-type': 'application/json', etag: '"etag-v2"' },
        });
      }) as typeof fetch;

      const store = new CapturePolicyStore(dir);
      const cfg = { serverUrl: 'http://127.0.0.1:47832', token: 'a'.repeat(40), syncPaused: false };
      expect(await store.syncIfDue(cfg, { force: true, nowMs: 1000 })).toBe(true);
      expect(calls).toBe(1);
      expect(store.meta().revision).toBe(2);
      expect(store.meta().etag).toBe('"etag-v2"');

      // Conditional 304 revalidation
      expect(await store.syncIfDue(cfg, { force: true, nowMs: 2000 })).toBe(true);
      expect(calls).toBe(2);

      // Reload from disk cache
      const reloaded = new CapturePolicyStore(dir);
      await reloaded.load();
      expect(reloaded.meta().revision).toBe(2);
      expect(shouldDropNotificationByFilter('com.example.noisy', 'hi', reloaded.current().notificationFilter)).toBe(true);
      expect(shouldDropNotificationByFilter('com.apple.notificationcenterui', 'Daily promo offer', reloaded.current().notificationFilter)).toBe(true);
      expect(shouldDropNotificationByFilter('com.apple.notificationcenterui', 'Your OTP: 987654', reloaded.current().notificationFilter)).toBe(true);
      expect(shouldDropNotificationByFilter('com.apple.notificationcenterui', 'Meeting in 10 minutes', reloaded.current().notificationFilter)).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform !== 'darwin')('macOS Collector adaptive capture & notification fix', () => {
  let directory = '';
  let collector: Collector | undefined;
  let queue: DurableQueue;
  let daemon: MockDaemon;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'mote-mac-adaptive-collector-'));
    mocks.idle.mockReturnValue(0);
    mocks.idleState.mockReturnValue('active');
    mocks.permission.mockReturnValue('granted');
    mocks.metadata.mockResolvedValue({ state: { screenLocked: false } });
    daemon = new MockDaemon();
    daemon.handlers.power = () => ({ onBattery: false, batteryPercent: 100, charging: true });
    daemon.handlers.device = () => ({ device: { manufacturer: 'Apple' }, state: { thermalState: 'nominal', powerSave: false } });
    daemon.handlers.notifications = () => ({ available: true, items: [] });
  });

  afterEach(async () => {
    collector?.shutdown();
    collector = undefined;
    await rm(directory, { recursive: true, force: true });
  });

  it('suppresses ScreenCaptureKit and Vision OCR when L1/L2 structured AX capture is healthy', async () => {
    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60000,
      defaultCollection: { duration: true, screenshots: true, structured: true },
      appCollectionRules: defaultExcludedAppRules(),
    };
    queue = new DurableQueue(directory, cfg);
    await queue.initialize();

    daemon.handlers.activity = () => ({ appId: 'com.tencent.xinWeChat', appName: 'WeChat', pid: 400, monotonicMs: 1000 });
    daemon.handlers['ax-context'] = () => ({
      status: 'ok',
      appId: 'com.tencent.xinWeChat',
      pid: 400,
      windowTitle: 'Product Team',
      displayId: '1',
      windowId: 88,
      windowBounds: { x: 0, y: 0, width: 1000, height: 700 },
      displayBounds: { x: 0, y: 0, width: 1440, height: 900 },
      focusEpoch: 1,
      browserPrivateState: 'not_browser',
      text: 'Are we shipping batch 2 today?\nYes, running macOS and Android tests now.',
      textNodeCount: 2,
      truncated: false,
      maskCoverageComplete: true,
      rejectedMasks: [],
      largestMediaAreaRatio: 0.05,
      nodes: [
        { id: 'root', resourceId: '', role: 'AXWindow', text: '', bounds: { x: 0, y: 0, width: 1000, height: 700 } },
        { id: 'n1', parentId: 'root', childIndex: 0, resourceId: '', role: 'AXStaticText', text: 'Are we shipping batch 2 today?', bounds: { x: 60, y: 120, width: 320, height: 40 } },
        { id: 'n2', parentId: 'root', childIndex: 1, resourceId: '', role: 'AXStaticText', text: 'Yes, running macOS and Android tests now.', bounds: { x: 620, y: 180, width: 320, height: 40 } },
      ],
    });
    daemon.handlers['capture-screen'] = () => { throw new Error('Screenshot must be suppressed when structured AX succeeded cleanly'); };
    daemon.handlers['ocr'] = () => { throw new Error('Vision OCR must not run when screenshot is suppressed'); };

    collector = new Collector(cfg, queue, '/never', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon });
    await collector.start();
    await collector.settleCapture();

    const records = (await queue.exportArchive()).records;
    const uiPageRecord = records.find(r => r.event.source === 'ui_page');
    expect(uiPageRecord).toBeDefined();
    // Validate against strict Central captureSchema!
    expect(() => captureSchema.parse(uiPageRecord!.event)).not.toThrow();
    expect(uiPageRecord!.event.metadata?.uiPage?.adapterId).toBe('mote.starter.macos.wechat-chat');
    expect(uiPageRecord!.event.ocrText).toContain('[left] Are we shipping batch 2 today?');
    expect(uiPageRecord!.event.ocrText).toContain('[right] Yes, running macOS and Android tests now.');
    expect(records.some(r => r.event.source === 'screen')).toBe(false);
    expect(daemon.requests.some(r => r.method === 'capture-screen')).toBe(false);
  });

  it('triggers adaptive screenshot + Vision OCR when AX reports a large visual media surface', async () => {
    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60000,
      defaultCollection: { duration: true, screenshots: true, structured: true },
      appCollectionRules: defaultExcludedAppRules(),
    };
    queue = new DurableQueue(directory, cfg);
    await queue.initialize();

    daemon.handlers.activity = () => ({ appId: 'com.apple.Preview', appName: 'Preview', pid: 401, monotonicMs: 2000 });
    daemon.handlers['ax-context'] = () => ({
      status: 'ok',
      appId: 'com.apple.Preview',
      pid: 401,
      windowTitle: 'Receipt.png',
      displayId: '1',
      windowId: 89,
      windowBounds: { x: 0, y: 0, width: 1000, height: 700 },
      displayBounds: { x: 0, y: 0, width: 1440, height: 900 },
      focusEpoch: 1,
      browserPrivateState: 'not_browser',
      text: 'Receipt.png toolbar text that is long enough to exceed forty characters easily',
      textNodeCount: 1,
      truncated: false,
      maskCoverageComplete: true,
      rejectedMasks: [],
      largestMediaAreaRatio: 0.62,
      nodes: [
        { id: 'root', resourceId: '', role: 'AXWindow', text: '', bounds: { x: 0, y: 0, width: 1000, height: 700 } },
        { id: 'n1', parentId: 'root', childIndex: 0, resourceId: '', role: 'AXStaticText', text: 'Receipt.png toolbar text that is long enough to exceed forty characters easily', bounds: { x: 40, y: 20, width: 900, height: 30 } },
      ],
    });
    daemon.handlers['capture-screen'] = () => makeFakeScreenshot(42);
    daemon.handlers['ocr'] = () => ({ text: 'Coffee Order Total 38.00' });

    collector = new Collector(cfg, queue, '/never', () => true, () => undefined, undefined, undefined, undefined, undefined, { daemon });
    await collector.start();
    await collector.settleCapture();

    const records = (await queue.exportArchive()).records;
    expect(records.some(r => r.event.source === 'ui_page')).toBe(true);
    const screenRecord = records.find(r => r.event.source === 'screen');
    expect(screenRecord).toBeDefined();
    expect(screenRecord!.event.ocr?.status).toBe('completed');
    expect(screenRecord!.event.ocrText).toContain('Coffee Order Total 38.00');
  });

  it('captures macOS Notification Center alerts even with defaultExcludedAppRules active, and honors decoupled filter', async () => {
    const cfg = {
      ...defaultConfig(),
      syncMode: 'manual' as const,
      intervalMs: 60000,
      notificationCollectionEnabled: true,
      defaultCollection: { duration: true, screenshots: false, structured: true },
      // Default config excludes 8 password managers; this previously broke notifications!
      appCollectionRules: defaultExcludedAppRules(),
    };
    queue = new DurableQueue(directory, cfg);
    await queue.initialize();

    const policyStore = new CapturePolicyStore(undefined, capturePolicySchema.parse({
      ...defaultCapturePolicy(),
      notificationFilter: { excludedAppIds: [], blockedPatterns: ['promo-drop'] },
    }));

    daemon.handlers.notifications = () => ({
      available: true,
      items: [
        { text: 'WeChat: Order shipped via SF Express' },
        { text: 'Store: promo-drop 50% off' },
      ],
    });
    daemon.handlers.activity = () => ({ appId: 'com.apple.Notes', appName: 'Notes', pid: 402, monotonicMs: 3000 });
    daemon.handlers['ax-context'] = () => ({
      status: 'ok',
      appId: 'com.apple.Notes',
      pid: 402,
      windowTitle: 'Scratchpad',
      browserPrivateState: 'not_browser',
      text: '',
      textNodeCount: 0,
      truncated: false,
      maskCoverageComplete: true,
      rejectedMasks: [],
    });

    collector = new Collector(cfg, queue, '/never', () => true, () => undefined, undefined, undefined, undefined, undefined, {
      daemon,
      capturePolicy: policyStore,
    });
    await collector.start();
    await collector.settleCapture();

    const notifRecords = (await queue.exportArchive()).records.filter(r => r.event.source === 'notification');
    expect(notifRecords).toHaveLength(1);
    expect(notifRecords[0].event.metadata?.notification?.text).toBe('WeChat: Order shipped via SF Express');
  });
});
