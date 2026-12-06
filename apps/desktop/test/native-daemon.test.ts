import { describe, expect, it } from 'vitest';
import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { NativeDaemonClient, parseNativeScreenCaptureResult, type DaemonEvent } from '../src/native-daemon';
import { imageFeatures, parseNativeImageFeatures } from '../src/image-dedupe';

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly sentLines: Record<string, unknown>[] = [];
  killed = false;
  private stdinBuf = '';

  constructor(private readonly onCommand?: (msg: Record<string, unknown>, child: FakeChildProcess) => void) {
    super();
    this.stdin.on('data', (chunk: Buffer) => {
      this.stdinBuf += chunk.toString('utf8');
      let nl = this.stdinBuf.indexOf('\n');
      while (nl >= 0) {
        const raw = this.stdinBuf.slice(0, nl).trim();
        this.stdinBuf = this.stdinBuf.slice(nl + 1);
        nl = this.stdinBuf.indexOf('\n');
        if (!raw) continue;
        const msg = JSON.parse(raw) as Record<string, unknown>;
        this.sentLines.push(msg);
        this.onCommand?.(msg, this);
      }
    });
  }

  emitLine(obj: Record<string, unknown>): void {
    this.stdout.write(`${JSON.stringify(obj)}\n`);
  }

  kill(): boolean {
    this.killed = true;
    queueMicrotask(() => this.emit('close', 0, 'SIGKILL'));
    return true;
  }

  asChild(): ChildProcessWithoutNullStreams {
    return this as unknown as ChildProcessWithoutNullStreams;
  }
}

function readyFrame(sessionId: string) {
  return {
    event: 'ready',
    protocolVersion: 1,
    sessionId,
    monotonicMs: 1000,
    macOSVersion: '15.0.0',
    capabilities: { sckScreenshot: true, axObserver: true, processTap: true },
    permissions: { screen: true, accessibility: true },
  };
}

describe('NativeDaemonClient protocol', () => {
  it('completes handshake, routes RPCs, drops stale session events, and closes cleanly', async () => {
    const children: FakeChildProcess[] = [];
    const client = new NativeDaemonClient('/fake/mote-helper', {
      autoRestart: false,
      spawnImpl: () => {
        const child = new FakeChildProcess((msg, proc) => {
          if (msg.cmd === 'ping') {
            proc.emitLine({ id: msg.id, ok: true, result: { pong: true } });
          } else if (msg.cmd === 'shutdown') {
            proc.emitLine({ id: msg.id, ok: true, result: { stopped: true } });
            queueMicrotask(() => proc.emit('close', 0, null));
          }
        });
        children.push(child);
        queueMicrotask(() => child.emitLine(readyFrame('sess-1')));
        return child.asChild();
      },
    });

    const events: DaemonEvent[] = [];
    client.onEvent(e => events.push(e));

    const info = await client.ensureConnected();
    expect(info.sessionId).toBe('sess-1');
    expect(client.connected).toBe(true);
    expect(await client.request('ping')).toEqual({ pong: true });

    // Event with mismatched sessionId is ignored; matching sessionId is delivered.
    children[0]!.emitLine({ event: 'app_activated', sessionId: 'stale-sess', seq: 1, monotonicMs: 1100, observedAt: '2026-01-01T00:00:00Z', payload: { appId: 'com.stale', appName: 'Stale', pid: 1 } });
    children[0]!.emitLine({ event: 'app_activated', sessionId: 'sess-1', seq: 1, monotonicMs: 1200, observedAt: '2026-01-01T00:00:01Z', payload: { appId: 'com.apple.Finder', appName: 'Finder', pid: 2 } });
    // Sequence gap (1 -> 3) must set gapDetected: true so Collector breaks duration continuity.
    children[0]!.emitLine({ event: 'app_activated', sessionId: 'sess-1', seq: 3, monotonicMs: 1400, observedAt: '2026-01-01T00:00:02Z', payload: { appId: 'com.apple.Terminal', appName: 'Terminal', pid: 3 } });
    await new Promise(r => setTimeout(r, 10));
    expect(events).toHaveLength(2);
    expect(events[0]!.payload).toEqual({ appId: 'com.apple.Finder', appName: 'Finder', pid: 2 });
    expect(events[0]!.gapDetected).toBeUndefined();
    expect(events[1]!.gapDetected).toBe(true);

    await client.close();
    expect(client.connected).toBe(false);
    expect(children[0]!.sentLines.some(m => m.cmd === 'shutdown')).toBe(true);
  });

  it('rejects in-flight RPCs on crash, auto-restarts without auto-enabling watch, and notifies listeners', async () => {
    let spawnCount = 0;
    const children: FakeChildProcess[] = [];
    const client = new NativeDaemonClient('/fake/mote-helper', {
      autoRestart: true,
      backoffInitialMs: 25,
      backoffMaxMs: 100,
      spawnImpl: () => {
        spawnCount++;
        const sid = `sess-${spawnCount}`;
        const child = new FakeChildProcess((msg, proc) => {
          if (msg.cmd === 'shutdown') {
            proc.emitLine({ id: msg.id, ok: true, result: { stopped: true } });
            queueMicrotask(() => proc.emit('close', 0, null));
          }
          // Intentionally never reply to 'hang' on first process so crash rejects it.
        });
        children.push(child);
        queueMicrotask(() => child.emitLine(readyFrame(sid)));
        return child.asChild();
      },
    });

    const disconnects: number[] = [];
    const reconnects: string[] = [];
    client.onDisconnect(info => disconnects.push(info.epoch));
    client.onReconnect(info => reconnects.push(info.sessionId));

    await client.ensureConnected();
    const pending = client.request('hang', {}, { timeoutMs: 5000 });

    // Crash the first child process.
    children[0]!.emit('close', 1, null);
    await expect(pending).rejects.toThrow('disconnected');
    expect(disconnects).toEqual([1]);

    // Wait for automatic reconnect.
    await new Promise(r => setTimeout(r, 80));
    expect(reconnects).toEqual(['sess-2']);
    expect(client.readyInfo?.sessionId).toBe('sess-2');
    // Client itself must NEVER automatically re-enable watch; Collector owns watch policy.
    expect(children[1]!.sentLines.some(m => m.cmd === 'watch')).toBe(false);

    await client.close();
  });

  it('keeps retrying after pre-ready replacement failures and enforces backoff for ordinary RPCs', async () => {
    let spawnCount = 0;
    const spawnTimes: number[] = [];
    const children: FakeChildProcess[] = [];
    const client = new NativeDaemonClient('/fake/mote-helper', {
      autoRestart: true,
      backoffInitialMs: 40,
      backoffMaxMs: 200,
      spawnImpl: () => {
        spawnCount++;
        spawnTimes.push(Date.now());
        const current = spawnCount;
        const child = new FakeChildProcess((msg, proc) => {
          if (msg.cmd === 'ping') proc.emitLine({ id: msg.id, ok: true, result: { pong: true, attempt: current } });
          else if (msg.cmd === 'shutdown') {
            proc.emitLine({ id: msg.id, ok: true, result: { stopped: true } });
            queueMicrotask(() => proc.emit('close', 0, null));
          }
        });
        children.push(child);
        if (current === 2) {
          // Replacement #2 crashes BEFORE emitting ready.
          queueMicrotask(() => child.emit('close', 1, null));
        } else {
          queueMicrotask(() => child.emitLine(readyFrame(`sess-${current}`)));
        }
        return child.asChild();
      },
    });

    const readyIds: string[] = [];
    client.onReady(info => readyIds.push(info.sessionId));

    await client.ensureConnected();
    expect(readyIds).toEqual(['sess-1']);

    // Crash process #1 -> backoff 40ms -> process #2 fails pre-ready -> backoff 80ms -> process #3 succeeds.
    const crashAt = Date.now();
    children[0]!.emit('close', 1, null);

    // An ordinary RPC arriving immediately inside the backoff window MUST wait for backoff rather than spawn immediately.
    const pingPromise = client.request<{ pong: boolean; attempt: number }>('ping', {}, { timeoutMs: 2000 });
    await new Promise(r => setTimeout(r, 15));
    expect(spawnCount).toBe(1); // Backoff NOT bypassed!

    // Once process #2 fails, wait for process #3 automatic recovery.
    await expect(pingPromise).rejects.toThrow();
    await new Promise(r => setTimeout(r, 200));
    expect(spawnCount).toBe(3);
    expect(spawnTimes[1]! - crashAt).toBeGreaterThanOrEqual(30);
    expect(spawnTimes[2]! - spawnTimes[1]!).toBeGreaterThanOrEqual(60);
    expect(readyIds).toEqual(['sess-1', 'sess-3']);
    expect(await client.request('ping')).toEqual({ pong: true, attempt: 3 });

    await client.close();
  });

  it('keeps retrying when a replacement spawn throws synchronously', async () => {
    let spawnCount = 0;
    const children: FakeChildProcess[] = [];
    const client = new NativeDaemonClient('/fake/mote-helper', {
      autoRestart: true,
      backoffInitialMs: 30,
      backoffMaxMs: 120,
      spawnImpl: () => {
        spawnCount++;
        const current = spawnCount;
        if (current === 2) {
          throw new Error('EAGAIN synchronous spawn failure');
        }
        const child = new FakeChildProcess((msg, proc) => {
          if (msg.cmd === 'ping') proc.emitLine({ id: msg.id, ok: true, result: { pong: true, attempt: current } });
          else if (msg.cmd === 'shutdown') {
            proc.emitLine({ id: msg.id, ok: true, result: { stopped: true } });
            queueMicrotask(() => proc.emit('close', 0, null));
          }
        });
        children.push(child);
        queueMicrotask(() => child.emitLine(readyFrame(`sync-sess-${current}`)));
        return child.asChild();
      },
    });

    await client.ensureConnected();
    children[0]!.emit('close', 1, null);

    // Wait for backoff -> attempt 2 sync throw -> backoff -> attempt 3 recovery.
    await new Promise(r => setTimeout(r, 180));
    expect(spawnCount).toBe(3);
    expect(client.readyInfo?.sessionId).toBe('sync-sess-3');
    expect(await client.request('ping')).toEqual({ pong: true, attempt: 3 });

    await client.close();
  });

  it('enforces request timeout, AbortSignal, and 16 in-flight limit', async () => {
    const client = new NativeDaemonClient('/fake/mote-helper', {
      autoRestart: false,
      spawnImpl: () => {
        const child = new FakeChildProcess((msg, proc) => {
          if (msg.cmd === 'shutdown') {
            proc.emitLine({ id: msg.id, ok: true, result: { stopped: true } });
            queueMicrotask(() => proc.emit('close', 0, null));
          }
        });
        queueMicrotask(() => child.emitLine(readyFrame('sess-limit')));
        return child.asChild();
      },
    });
    await client.ensureConnected();

    await expect(client.request('slow', {}, { timeoutMs: 25 })).rejects.toThrow('timeout');

    const ac = new AbortController();
    const aborted = client.request('slow', {}, { timeoutMs: 5000, signal: ac.signal });
    ac.abort();
    await expect(aborted).rejects.toThrow('Aborted');

    // Fill all 16 in-flight slots; 17th must reject immediately with daemon_busy.
    const inflight = Array.from({ length: 16 }, () => client.request('slow', {}, { timeoutMs: 5000 }));
    await expect(client.request('slow', {}, { timeoutMs: 5000 })).rejects.toThrow('daemon_busy');
    await client.close();
    await Promise.allSettled(inflight);
  });

  it('validates parseNativeScreenCaptureResult and parseNativeImageFeatures strictly', () => {
    const bgra = Buffer.alloc(4 * 4 * 4, 42);
    const features = imageFeatures(bgra, 4, 4);
    const parsed = parseNativeImageFeatures({
      width: 4,
      height: 4,
      exactHash: features.exactHash,
      dHashHex: features.dHash.toString(16).padStart(16, '0'),
      thumbBase64: Buffer.from(features.thumb).toString('base64'),
    });
    expect(parsed).toBeDefined();
    expect(parsed!.exactHash).toBe(features.exactHash);
    expect(parsed!.dHash).toBe(features.dHash);
    expect(Buffer.from(parsed!.thumb).equals(Buffer.from(features.thumb))).toBe(true);

    expect(parseNativeImageFeatures({ width: 0, height: 4, exactHash: features.exactHash, dHashHex: '0'.repeat(16), thumbBase64: Buffer.alloc(1024).toString('base64') })).toBeUndefined();
    expect(parseNativeImageFeatures({ width: 4, height: 4, exactHash: 'bad', dHashHex: '0'.repeat(16), thumbBase64: Buffer.alloc(1024).toString('base64') })).toBeUndefined();
    expect(parseNativeImageFeatures({ width: 4, height: 4, exactHash: features.exactHash, dHashHex: '0'.repeat(16), thumbBase64: Buffer.alloc(10).toString('base64') })).toBeUndefined();

    expect(parseNativeScreenCaptureResult({ status: 'display_unknown' })).toEqual({ status: 'display_unknown' });
    expect(parseNativeScreenCaptureResult({ status: 'permission_required' })).toEqual({ status: 'permission_required' });
    expect(parseNativeScreenCaptureResult({ status: 'stale_app' })).toEqual({ status: 'stale_app' });
    expect(parseNativeScreenCaptureResult({
      status: 'ok',
      displayId: '1',
      displayScale: 2,
      width: 4,
      height: 4,
      jpegBase64: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64'),
      features: {
        width: 4, height: 4,
        exactHash: features.exactHash,
        dHashHex: features.dHash.toString(16).padStart(16, '0'),
        thumbBase64: Buffer.from(features.thumb).toString('base64'),
      },
    })).toMatchObject({ status: 'ok', displayId: '1', displayScale: 2, width: 4, height: 4 });
  });
});

const helperBinary = join(__dirname, '..', 'native', 'bin', 'mote-helper');

describe.skipIf(process.platform !== 'darwin' || !existsSync(helperBinary))('live macOS mote-helper daemon & Swift pixel parity', () => {
  it('completes real daemon lifecycle (ready -> ping/activity/power/device/watch -> shutdown)', async () => {
    const client = new NativeDaemonClient(helperBinary, { autoRestart: false });
    try {
      const ready = await client.ensureConnected();
      expect(ready.protocolVersion).toBe(1);
      expect(ready.capabilities.sckScreenshot).toBe(true);
      expect(ready.capabilities.axObserver).toBe(true);
      expect(ready.monotonicMs).toBeGreaterThan(0);

      const ping = await client.request<{ pong: boolean; sessionId: string }>('ping');
      expect(ping.pong).toBe(true);
      expect(ping.sessionId).toBe(ready.sessionId);

      const activity = await client.request<{ appId: string; appName: string; pid: number; monotonicMs: number }>('activity');
      expect(typeof activity.appId).toBe('string');
      expect(activity.monotonicMs).toBeGreaterThanOrEqual(ready.monotonicMs);

      const power = await client.request<Record<string, unknown>>('power');
      expect(typeof power).toBe('object');

      const device = await client.request<{ device?: Record<string, unknown>; state?: Record<string, unknown> }>('device');
      expect(device.device?.manufacturer).toBe('Apple');
      expect(typeof device.state?.thermalState).toBe('string');

      expect(await client.setWatch({ enabled: true, observeWindows: false })).toEqual({ enabled: true, observeWindows: false });
      expect(await client.setWatch({ enabled: false, observeWindows: false })).toEqual({ enabled: false, observeWindows: false });
    } finally {
      await client.close();
    }
    expect(client.connected).toBe(false);
  }, 15000);

  it('matches TypeScript imageFeatures bit-for-bit and passes pure selectFocusedDisplay cases in Swift', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mote-swift-parity-'));
    try {
      // Build deterministic 64x48 BGRA pattern and verify Swift computeImageFeatures == TS imageFeatures.
      const width = 64, height = 48;
      const bgra = Buffer.alloc(width * height * 4);
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const i = (y * width + x) * 4;
          bgra[i] = (x * 7 + y * 3) & 0xff;
          bgra[i + 1] = (x * 5 + y * 11) & 0xff;
          bgra[i + 2] = (x * 13 + y * 2) & 0xff;
          bgra[i + 3] = 255;
        }
      }
      const bgraPath = join(dir, 'pattern.bgra');
      await writeFile(bgraPath, bgra);

      const mainSwift = join(dir, 'main.swift');
      await writeFile(mainSwift, `
import ApplicationServices
import CoreGraphics
import Foundation

let data = try! Data(contentsOf: URL(fileURLWithPath: CommandLine.arguments[1]))
let features = computeImageFeatures(bgra: data, width: ${width}, height: ${height})

// Verify selectFocusedDisplay across negative display coords, intersection fallback, and multi-display unknown.
let dMain = ScreenDisplayRect(id: 1, frame: CGRect(x: 0, y: 0, width: 1440, height: 900))
let dLeft = ScreenDisplayRect(id: 2, frame: CGRect(x: -1920, y: 0, width: 1920, height: 1080))
let multi = [dMain, dLeft]
let selNeg = selectFocusedDisplay(windowBounds: CGRect(x: -1500, y: 100, width: 800, height: 600), displays: multi, mainDisplayID: 1)
let selOverlap = selectFocusedDisplay(windowBounds: CGRect(x: -100, y: 100, width: 1200, height: 600), displays: multi, mainDisplayID: 1)
let selOffscreen = selectFocusedDisplay(windowBounds: CGRect(x: 5000, y: 5000, width: 400, height: 400), displays: multi, mainDisplayID: 1)
let selNilMulti = selectFocusedDisplay(windowBounds: nil, displays: multi, mainDisplayID: 1)
let selNilSingle = selectFocusedDisplay(windowBounds: nil, displays: [dMain], mainDisplayID: 1)

// Verify positive inclusion filter excludes disallowed apps, empty bundle IDs, and newly launched unenumerated apps.
let incBlacklist = selectIncludedAppBundleIDs(
  runningBundleIDs: ["com.microsoft.VSCode", "com.1password.1password", "", "com.apple.Terminal"],
  defaultScreenshotsAllowed: true,
  excludedAppIds: Set(["com.1password.1password"]),
  allowedAppIds: Set()
).sorted()
let incWhitelist = selectIncludedAppBundleIDs(
  runningBundleIDs: ["com.microsoft.VSCode", "com.1password.1password", "com.apple.Terminal"],
  defaultScreenshotsAllowed: false,
  excludedAppIds: Set(),
  allowedAppIds: Set(["com.microsoft.VSCode"])
).sorted()

// Verify StructuredCapture generic AX extraction, browser 3-state privacy, URL sanitization, UTF-8 bounds, window binding, and background private browser detection.
let privNormal = detectBrowserPrivateState(bundleID: "com.google.Chrome", windowTitle: "Docs - Google Chrome", windowDescription: "", windowSubrole: "AXStandardWindow", observedPrivateMarker: false, observedWebArea: true, browserUrl: "https://docs.example.com", traversalComplete: true)
let privMissingUrl = detectBrowserPrivateState(bundleID: "com.google.Chrome", windowTitle: "Docs - Google Chrome", windowDescription: "", windowSubrole: "AXStandardWindow", observedPrivateMarker: false, observedWebArea: true, browserUrl: nil, traversalComplete: true)
let privTruncated = detectBrowserPrivateState(bundleID: "com.google.Chrome", windowTitle: "Docs - Google Chrome", windowDescription: "", windowSubrole: "AXStandardWindow", observedPrivateMarker: false, observedWebArea: true, browserUrl: "https://docs.example.com", traversalComplete: false)
let privIncognito = detectBrowserPrivateState(bundleID: "com.google.Chrome", windowTitle: "Secret - Google Chrome (Incognito)", windowDescription: "", windowSubrole: "AXStandardWindow", observedPrivateMarker: false, observedWebArea: true, browserUrl: "https://docs.example.com", traversalComplete: true)
let privChinese = detectBrowserPrivateState(bundleID: "com.apple.Safari", windowTitle: "无痕浏览", windowDescription: "", windowSubrole: "AXStandardWindow", observedPrivateMarker: false, observedWebArea: true, browserUrl: "https://docs.example.com", traversalComplete: true)
let privUnknown = detectBrowserPrivateState(bundleID: "org.mozilla.firefox", windowTitle: "", windowDescription: "", windowSubrole: "", observedPrivateMarker: false, observedWebArea: false, browserUrl: nil, traversalComplete: true)
let privNonBrowser = detectBrowserPrivateState(bundleID: "com.microsoft.VSCode", windowTitle: "", windowDescription: "", windowSubrole: "", observedPrivateMarker: false, observedWebArea: false, browserUrl: nil, traversalComplete: true)

let urlClean = sanitizeBrowserURL("https://user:secretpass@docs.example.com/path?a=1") ?? ""
let urlFile = sanitizeBrowserURL("file:///Users/alice/secret.txt") ?? ""
let urlJs = sanitizeBrowserURL("javascript:alert(1)") ?? ""

// UTF-8 byte cap before grapheme processing (combining marks cannot bypass byte limit).
let combiningAdversary = "a" + String(repeating: "\\u{0301}", count: 5000)
let boundedUtf8 = boundedUTF8Slice(combiningAdversary, maxBytes: 128)
let utf8WithinCap = boundedUtf8.text.utf8.count <= 128 && boundedUtf8.truncated

// Background private browser detection fails closed on empty browser window titles too.
let bgPrivate = Array(backgroundPrivateBrowserBundleIDs(
  windows: [
    [kCGWindowOwnerPID as String: NSNumber(value: 10), kCGWindowName as String: "Work - Google Chrome", kCGWindowAlpha as String: 1.0, kCGWindowLayer as String: 0],
    [kCGWindowOwnerPID as String: NSNumber(value: 20), kCGWindowName as String: "Bank - InPrivate - Microsoft Edge", kCGWindowAlpha as String: 1.0, kCGWindowLayer as String: 0],
    [kCGWindowOwnerPID as String: NSNumber(value: 25), kCGWindowName as String: "", kCGWindowAlpha as String: 1.0, kCGWindowLayer as String: 0],
    [kCGWindowOwnerPID as String: NSNumber(value: 30), kCGWindowName as String: "Hidden Incognito", kCGWindowAlpha as String: 0.0, kCGWindowLayer as String: 0],
    [kCGWindowOwnerPID as String: NSNumber(value: 40), kCGWindowName as String: "Incognito notes.md", kCGWindowAlpha as String: 1.0, kCGWindowLayer as String: 0],
  ],
  resolveBundle: { pid in
    switch pid {
    case 10: return "com.google.Chrome"
    case 20: return "com.microsoft.edgemac"
    case 25: return "com.apple.Safari"
    case 30: return "com.brave.Browser"
    case 40: return "com.microsoft.VSCode"
    default: return nil
    }
  }
)).sorted()

// Window binding helper rejects moved/wrong-PID/offscreen windows.
let winMatched = selectValidatedCaptureWindow(
  windows: [
    ScreenWindowDescriptor(windowID: 501, ownerPID: 100, bundleID: "com.google.Chrome", frame: CGRect(x: 10, y: 20, width: 800, height: 600), isOnScreen: true),
    ScreenWindowDescriptor(windowID: 502, ownerPID: 100, bundleID: "com.google.Chrome", frame: CGRect(x: 50, y: 50, width: 800, height: 600), isOnScreen: true),
  ],
  pid: 100,
  expectedWindowId: 501,
  expectedBounds: CGRect(x: 11, y: 20, width: 800, height: 600),
  displayFrame: CGRect(x: 0, y: 0, width: 1440, height: 900)
)?.windowID ?? 0
let winMoved = selectValidatedCaptureWindow(
  windows: [
    ScreenWindowDescriptor(windowID: 501, ownerPID: 100, bundleID: "com.google.Chrome", frame: CGRect(x: 300, y: 20, width: 800, height: 600), isOnScreen: true),
  ],
  pid: 100,
  expectedWindowId: 501,
  expectedBounds: CGRect(x: 10, y: 20, width: 800, height: 600),
  displayFrame: CGRect(x: 0, y: 0, width: 1440, height: 900)
)?.windowID ?? 0

struct FakeNode {
  let id: String
  let desc: GenericAXDescriptor
  let children: [FakeNode]
  let attrs: [String: String]
}

let tree = FakeNode(
  id: "win",
  desc: GenericAXDescriptor(role: "AXWindow", subrole: "AXStandardWindow", bounds: CGRect(x: 0, y: 0, width: 1000, height: 800), childCount: 2),
  children: [
    FakeNode(
      id: "web",
      desc: GenericAXDescriptor(role: "AXWebArea", bounds: CGRect(x: 0, y: 0, width: 1000, height: 800), childCount: 4),
      children: [
        // Container holding a password field + a container AXValue attempt (must be blocked by container bypass guard).
        FakeNode(
          id: "form",
          desc: GenericAXDescriptor(role: "AXGroup", bounds: CGRect(x: 100, y: 100, width: 400, height: 200), childCount: 2),
          children: [
            FakeNode(
              id: "pw",
              desc: GenericAXDescriptor(role: "AXSecureTextField", bounds: CGRect(x: 100, y: 100, width: 200, height: 40), editable: true, childCount: 0),
              children: [],
              attrs: [kAXValueAttribute as String: "TOP_SECRET_PASSWORD"]
            ),
            FakeNode(
              id: "label",
              desc: GenericAXDescriptor(role: "AXStaticText", bounds: CGRect(x: 100, y: 160, width: 200, height: 30), childCount: 0),
              children: [],
              attrs: [kAXValueAttribute as String: "Sign in to workspace"]
            ),
          ],
          attrs: [kAXValueAttribute as String: "CONTAINER_BYPASS_SECRET"]
        ),
        // Editable text field must be skipped AND projected as a rejected display mask.
        FakeNode(
          id: "input",
          desc: GenericAXDescriptor(role: "AXTextField", bounds: CGRect(x: 500, y: 200, width: 300, height: 100), editable: true, childCount: 0),
          children: [],
          attrs: [kAXValueAttribute as String: "draft_api_key_value"]
        ),
        // Masked user area text must NOT be extracted.
        FakeNode(
          id: "masked",
          desc: GenericAXDescriptor(role: "AXStaticText", bounds: CGRect(x: 10, y: 10, width: 50, height: 20), childCount: 0),
          children: [],
          attrs: [kAXValueAttribute as String: "USER_MASKED_TEXT"]
        ),
        // Leaf with missing bounds while owner masks are active MUST be skipped (fail-closed!).
        FakeNode(
          id: "unbounded",
          desc: GenericAXDescriptor(role: "AXStaticText", bounds: nil, childCount: 0),
          children: [],
          attrs: [kAXValueAttribute as String: "NO_GEOMETRY_SECRET"]
        ),
      ],
      attrs: ["AXURL": "https://alice:hunter2@app.example.com/board"]
    ),
    FakeNode(
      id: "heading",
      desc: GenericAXDescriptor(role: "AXHeading", bounds: CGRect(x: 100, y: 400, width: 400, height: 40), childCount: 0),
      children: [],
      attrs: [kAXTitleAttribute as String: "Quarterly Roadmap"]
    ),
  ],
  attrs: [:]
)
let fakeReader = GenericAXReader<FakeNode>(
  describe: { $0.desc },
  children: { node, limit in Array(node.children.prefix(limit)) },
  text: { node, attr in node.attrs[attr] }
)
let axExtracted = extractGenericAXText(
  tree,
  reader: fakeReader,
  windowBounds: CGRect(x: 0, y: 0, width: 1000, height: 800),
  displayFrame: CGRect(x: 0, y: 0, width: 1000, height: 800),
  userDisplayMasks: [CGRect(x: 0, y: 0, width: 80, height: 50)],
  deadline: Date().addingTimeInterval(5.0),
  includeText: true,
  isBrowser: true
)
// Verify mask overflow sets maskCoverageComplete = false.
let axOverflow = extractGenericAXText(
  tree,
  reader: fakeReader,
  windowBounds: CGRect(x: 0, y: 0, width: 1000, height: 800),
  displayFrame: CGRect(x: 0, y: 0, width: 1000, height: 800),
  userDisplayMasks: [],
  deadline: Date().addingTimeInterval(5.0),
  includeText: true,
  isBrowser: true,
  maxMasks: 1
)
// Verify Finding A: failed enumeration (childCount = -1) and short child array invalidate maskCoverageComplete.
let failedEnumNode = FakeNode(
  id: "bad-count",
  desc: GenericAXDescriptor(role: "AXGroup", bounds: CGRect(x: 0, y: 0, width: 500, height: 500), childCount: -1),
  children: [],
  attrs: [:]
)
let axFailedEnum = extractGenericAXText(
  failedEnumNode,
  reader: fakeReader,
  windowBounds: CGRect(x: 0, y: 0, width: 500, height: 500),
  displayFrame: CGRect(x: 0, y: 0, width: 500, height: 500),
  userDisplayMasks: [],
  deadline: Date().addingTimeInterval(5.0)
)
let shortChildNode = FakeNode(
  id: "short-children",
  desc: GenericAXDescriptor(role: "AXGroup", bounds: CGRect(x: 0, y: 0, width: 500, height: 500), childCount: 3),
  children: [FakeNode(id: "only-one", desc: GenericAXDescriptor(role: "AXStaticText", bounds: CGRect(x: 10, y: 10, width: 50, height: 20), childCount: 0), children: [], attrs: [kAXValueAttribute as String: "Hi"])],
  attrs: [:]
)
let axShortChildren = extractGenericAXText(
  shortChildNode,
  reader: fakeReader,
  windowBounds: CGRect(x: 0, y: 0, width: 500, height: 500),
  displayFrame: CGRect(x: 0, y: 0, width: 500, height: 500),
  userDisplayMasks: [],
  deadline: Date().addingTimeInterval(5.0)
)
// Verify Finding C: owner masks configured with unprojectable display (userDisplayMasks = []) suppresses ALL leaf text.
let axUnprojectedOwnerMask = extractGenericAXText(
  tree,
  reader: fakeReader,
  windowBounds: CGRect(x: 0, y: 0, width: 1000, height: 800),
  displayFrame: CGRect.zero,
  userDisplayMasks: [],
  deadline: Date().addingTimeInterval(5.0),
  includeText: true,
  isBrowser: false,
  hasOwnerMasks: true
)
// Verify Finding B: matchFocusedCGWindow rejects ambiguous equal-sized overlapping windows of same PID,
// and disambiguates when exact non-empty windowTitle matches uniquely.
let boundsDict = CGRect(x: 0, y: 0, width: 800, height: 600).dictionaryRepresentation
let cgOverlap: [[String: Any]] = [
  [kCGWindowOwnerPID as String: NSNumber(value: 100), kCGWindowNumber as String: NSNumber(value: 701), kCGWindowLayer as String: 0, kCGWindowAlpha as String: 1.0, kCGWindowBounds as String: boundsDict, kCGWindowName as String: "Window A"],
  [kCGWindowOwnerPID as String: NSNumber(value: 100), kCGWindowNumber as String: NSNumber(value: 702), kCGWindowLayer as String: 0, kCGWindowAlpha as String: 1.0, kCGWindowBounds as String: boundsDict, kCGWindowName as String: "Window B"],
]
let cgAmbiguous = matchFocusedCGWindow(pid: 100, windowBounds: CGRect(x: 0, y: 0, width: 800, height: 600), windowTitle: "", windows: cgOverlap)?.windowID ?? 0
let cgDisambiguated = matchFocusedCGWindow(pid: 100, windowBounds: CGRect(x: 0, y: 0, width: 800, height: 600), windowTitle: "Window B", windows: cgOverlap)?.windowID ?? 0
let rejectedMasksJson: [[String: Double]] = axExtracted.rejectedNormalizedMasks.map {
  ["x": $0.minX, "y": $0.minY, "width": $0.width, "height": $0.height]
}

let out: [String: Any] = [
  "features": features,
  "selNeg": selNeg.map { Int($0) } ?? -1,
  "selOverlap": selOverlap.map { Int($0) } ?? -1,
  "selOffscreen": selOffscreen.map { Int($0) } ?? -1,
  "selNilMulti": selNilMulti.map { Int($0) } ?? -1,
  "selNilSingle": selNilSingle.map { Int($0) } ?? -1,
  "incBlacklist": incBlacklist,
  "incWhitelist": incWhitelist,
  "privNormal": privNormal,
  "privMissingUrl": privMissingUrl,
  "privTruncated": privTruncated,
  "privIncognito": privIncognito,
  "privChinese": privChinese,
  "privUnknown": privUnknown,
  "privNonBrowser": privNonBrowser,
  "urlClean": urlClean,
  "urlFile": urlFile,
  "urlJs": urlJs,
  "utf8WithinCap": utf8WithinCap,
  "bgPrivate": bgPrivate,
  "winMatched": Int(winMatched),
  "winMoved": Int(winMoved),
  "cgAmbiguous": Int(cgAmbiguous),
  "cgDisambiguated": Int(cgDisambiguated),
  "axText": axExtracted.text,
  "axNodeCount": axExtracted.textNodeCount,
  "axUrl": axExtracted.browserUrl ?? "",
  "axMaskComplete": axExtracted.maskCoverageComplete,
  "axOverflowComplete": axOverflow.maskCoverageComplete,
  "axFailedEnumComplete": axFailedEnum.maskCoverageComplete,
  "axShortChildrenComplete": axShortChildren.maskCoverageComplete,
  "axUnprojectedOwnerMaskText": axUnprojectedOwnerMask.text,
  "axMasks": rejectedMasksJson,
]
let json = try! JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
FileHandle.standardOutput.write(json)
`);
      const runnerBin = join(dir, 'parity-runner');
      const nativeDir = join(__dirname, '..', 'native');
      const compile = spawnSync('swiftc', [
        '-target', `${process.arch === 'arm64' ? 'arm64' : 'x86_64'}-apple-macos13.3`,
        join(nativeDir, 'WindowIdentity.swift'),
        join(nativeDir, 'StructuredCapture.swift'),
        join(nativeDir, 'ScreenCapture.swift'),
        mainSwift,
        '-module-cache-path', join(nativeDir, 'bin', 'swift-module-cache'),
        '-o', runnerBin,
      ], { encoding: 'utf8' });
      expect(compile.status, compile.stderr).toBe(0);

      const run = spawnSync(runnerBin, [bgraPath], { encoding: 'utf8' });
      expect(run.status, run.stderr).toBe(0);
      const output = JSON.parse(run.stdout) as {
        features: unknown;
        selNeg: number; selOverlap: number; selOffscreen: number; selNilMulti: number; selNilSingle: number;
        incBlacklist: string[]; incWhitelist: string[];
        privNormal: string; privMissingUrl: string; privTruncated: string; privIncognito: string; privChinese: string; privUnknown: string; privNonBrowser: string;
        urlClean: string; urlFile: string; urlJs: string; utf8WithinCap: boolean;
        bgPrivate: string[]; winMatched: number; winMoved: number; cgAmbiguous: number; cgDisambiguated: number;
        axText: string; axNodeCount: number; axUrl: string; axMaskComplete: boolean; axOverflowComplete: boolean;
        axFailedEnumComplete: boolean; axShortChildrenComplete: boolean; axUnprojectedOwnerMaskText: string;
        axMasks: { x: number; y: number; width: number; height: number }[];
      };

      const expected = imageFeatures(bgra, width, height);
      const swiftFeatures = parseNativeImageFeatures(output.features);
      expect(swiftFeatures).toBeDefined();
      expect(swiftFeatures!.exactHash).toBe(expected.exactHash);
      expect(swiftFeatures!.dHash).toBe(expected.dHash);
      expect(Buffer.from(swiftFeatures!.thumb).equals(Buffer.from(expected.thumb))).toBe(true);

      expect(output.selNeg).toBe(2);
      expect(output.selOverlap).toBe(1);
      expect(output.selOffscreen).toBe(-1);
      expect(output.selNilMulti).toBe(-1);
      expect(output.selNilSingle).toBe(1);
      expect(output.incBlacklist).toEqual(['com.apple.Terminal', 'com.microsoft.VSCode']);
      expect(output.incWhitelist).toEqual(['com.microsoft.VSCode']);

      expect(output.privNormal).toBe('normal');
      expect(output.privMissingUrl).toBe('unknown');
      expect(output.privTruncated).toBe('unknown');
      expect(output.privIncognito).toBe('private');
      expect(output.privChinese).toBe('private');
      expect(output.privUnknown).toBe('unknown');
      expect(output.privNonBrowser).toBe('not_browser');
      expect(output.urlClean).toBe('https://docs.example.com/path?a=1');
      expect(output.urlFile).toBe('');
      expect(output.urlJs).toBe('');
      expect(output.utf8WithinCap).toBe(true);
      expect(output.bgPrivate).toEqual(['com.apple.Safari', 'com.microsoft.edgemac']);
      expect(output.winMatched).toBe(501);
      expect(output.winMoved).toBe(0);
      expect(output.cgAmbiguous).toBe(0);
      expect(output.cgDisambiguated).toBe(702);
      expect(output.axText).toBe('Sign in to workspace\nQuarterly Roadmap');
      expect(output.axNodeCount).toBe(2);
      expect(output.axUrl).toBe('https://app.example.com/board');
      expect(output.axMaskComplete).toBe(true);
      expect(output.axOverflowComplete).toBe(false);
      expect(output.axFailedEnumComplete).toBe(false);
      expect(output.axShortChildrenComplete).toBe(false);
      expect(output.axUnprojectedOwnerMaskText).toBe('');
      expect(output.axMasks).toEqual([
        { x: 0.1, y: 0.125, width: 0.2, height: 0.05 },
        { x: 0.5, y: 0.25, width: 0.3, height: 0.125 },
      ]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 30000);
});
