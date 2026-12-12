import { EventEmitter } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { PassThrough } from 'node:stream';
import { spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { afterEach, describe, expect, test } from 'vitest';
import { FILE_PART_BYTES } from '@mote/shared';
import { sourceAck } from './fixtures';
import { audioCapturePolicy, isAppFullyExcluded, NO_COLLECTION } from '../src/app-collection';
import { isMacOSProcessTapSupported, NativeMeetingAudioBackend } from '../src/meeting-audio';
import { MeetingDetector, matchMeetingBrowserUrl } from '../src/meeting-detector';
import {
  MeetingRecordingManager,
  type MeetingAudioBackend,
  type MeetingCaptureResult,
  type MeetingRecordingPermissions,
} from '../src/meeting-recording';
import { NativeDaemonClient, type DaemonEvent } from '../src/native-daemon';

const roots: string[] = [];
afterEach(async () => {
  for (const dir of roots.splice(0)) {
    await rm(dir, { recursive: true, force: true });
  }
});

async function tempDir(prefix = 'mote-meeting-v2-'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

const hasFfmpegAndFfprobe =
  spawnSync('which', ['ffprobe'], { timeout: 5_000 }).status === 0 &&
  spawnSync('which', ['ffmpeg'], { timeout: 5_000 }).status === 0;

const grantedPermissions: MeetingRecordingPermissions = {
  microphone: 'granted',
  systemAudio: 'granted',
  systemAudioMode: 'process_tap',
};

/**
 * Compiles a clean-checkout-safe, source-faithful Swift binary directly from current
 * `apps/desktop/native/MeetingAudio.swift` supporting both `--harness` and `meeting-recover`.
 */
async function buildSourceFaithfulMeetingBinary(workDir: string): Promise<string> {
  const meetingSwift = resolve(__dirname, '..', 'native', 'MeetingAudio.swift');
  expect(existsSync(meetingSwift)).toBe(true);
  const driverPath = join(workDir, 'meeting_test_driver.swift');
  const binPath = join(workDir, 'meeting_test_bin');
  await writeFile(driverPath, `
import Foundation
import AVFoundation
import CoreAudio

@main
struct MeetingAudioTestDriver {
    static func main() throws {
        let args = Array(CommandLine.arguments.dropFirst())
        if args.first == "meeting-recover" {
            try meetingAudioRecover()
            return
        }
        guard args.first == "--harness", args.count >= 3 else {
            fputs("usage: --harness <dualSessionDir> <sysOnlySessionDir> | meeting-recover\\n", stderr)
            exit(2)
        }
        let dualDir = URL(fileURLWithPath: args[1], isDirectory: true)
        let sysOnlyDir = URL(fileURLWithPath: args[2], isDirectory: true)

        // A. RingBuffer round-trip + overflow + reset
        let ring = AudioRingBuffer(capacityFrames: 4096)
        let inputA: [Float] = (0..<120).map { Float($0) / 120.0 }
        inputA.withUnsafeBufferPointer { ptr in
            ring.pushRealtime(ptr.baseAddress!, frameCount: ptr.count, hostTimeNs: 1_000_000_000)
        }
        var out = [Float](repeating: 0, count: 4096)
        let r1 = ring.drain(into: &out)
        precondition(r1.frameCount == 120 && abs(out[119] - (119.0 / 120.0)) < 1e-5)

        let big = [Float](repeating: 0.5, count: 4200)
        big.withUnsafeBufferPointer { ptr in
            ring.pushRealtime(ptr.baseAddress!, frameCount: ptr.count, hostTimeNs: 2_000_000_000)
        }
        let r2 = ring.drain(into: &out)
        precondition(r2.frameCount == 4096 && r2.dropped >= 104)
        big.withUnsafeBufferPointer { ptr in
            ring.pushRealtime(ptr.baseAddress!, frameCount: 64, hostTimeNs: 3_000_000_000)
        }
        ring.reset()
        precondition(ring.drain(into: &out).frameCount == 0, "reset() must clear pre-ready samples")

        // B. Silence padding math
        precondition(computeSilencePaddingFrames(sessionStartHostNs: 0, arrivalHostNs: 1_000_000_000, chunkFrames: 480, writtenFrames: 48_000) == 0)
        let gapPad = computeSilencePaddingFrames(sessionStartHostNs: 0, arrivalHostNs: 1_500_000_000, chunkFrames: 480, writtenFrames: 48_000)
        precondition(gapPad > 20_000 && gapPad < 25_000)

        // C. Policy selection (blacklist vs defaultExcluded whitelist) & permission-error classifier
        let blacklistPolicy = AudioCapturePolicyConfig(
            defaultExcluded: false,
            excludedBundleIDs: ["com.1password.1password"],
            allowedBundleIDs: [],
            excludedPIDs: [100]
        )
        precondition(shouldSelectProcessForTap(bundleID: "com.1password.1password", pid: 200, policy: blacklistPolicy) == true)
        precondition(shouldSelectProcessForTap(bundleID: "us.zoom.xos", pid: 201, policy: blacklistPolicy) == false)
        precondition(shouldSelectProcessForTap(bundleID: "us.zoom.xos", pid: 100, policy: blacklistPolicy) == true)

        let whitelistPolicy = AudioCapturePolicyConfig(
            defaultExcluded: true,
            excludedBundleIDs: [],
            allowedBundleIDs: ["us.zoom.xos"],
            excludedPIDs: [100]
        )
        precondition(shouldSelectProcessForTap(bundleID: "us.zoom.xos", pid: 201, policy: whitelistPolicy) == true)
        precondition(shouldSelectProcessForTap(bundleID: "com.other.app", pid: 202, policy: whitelistPolicy) == false)
        precondition(shouldSelectProcessForTap(bundleID: "us.zoom.xos", pid: 100, policy: whitelistPolicy) == false)

        precondition(isLikelySystemAudioPermissionError(kAudioHardwareIllegalOperationError) == true)
        precondition(isLikelySystemAudioPermissionError(OSStatus(EPERM)) == true)
        precondition(isLikelySystemAudioPermissionError(kAudioHardwareBadDeviceError) == false)
        precondition(isLikelySystemAudioPermissionError(kAudioHardwareUnspecifiedError) == false)
        precondition(isLikelySystemAudioPermissionError(OSStatus(kAudioHardwareNotRunningError)) == false)
        precondition(isLikelySystemAudioPermissionError(OSStatus(-10851)) == false)
        precondition(parseMoteMeetingBackendFromEncoder("mote-meeting-v2:tracks=microphone,system;backend=sck") == "sck")
        precondition(parseMoteMeetingBackendFromEncoder("mote-meeting-v2:tracks=microphone;backend=process_tap") == "process_tap")
        precondition(parseMoteMeetingBackendFromEncoder("Lavf63.1.102") == nil)

        // D. Exact Mote comment provenance parsing (dual, mic-only, system-only, invalid)
        let dualMeta = parseMoteMeetingCommentMetadata("mote:dual_mono_aac:track0=microphone,track1=system", audioTrackCount: 2)
        precondition(dualMeta?.microphone == true && dualMeta?.systemAudio == true && dualMeta?.trackLayout == "dual_mono_aac")
        let sysOnlyMeta = parseMoteMeetingCommentMetadata("mote:single_mono_aac:track0=system", audioTrackCount: 1)
        precondition(sysOnlyMeta?.microphone == false && sysOnlyMeta?.systemAudio == true && sysOnlyMeta?.trackLayout == "single_mono_aac")
        let micOnlyMeta = parseMoteMeetingCommentMetadata("mote:single_mono_aac:track0=microphone", audioTrackCount: 1)
        precondition(micOnlyMeta?.microphone == true && micOnlyMeta?.systemAudio == false)
        precondition(parseMoteMeetingCommentMetadata("unrelated", audioTrackCount: 1) == nil)
        precondition(parseMoteMeetingCommentMetadata("mote:dual_mono_aac:track0=microphone,track1=system", audioTrackCount: 1) == nil)

        // E. Safe segment filename validation + Downmix stereo Float32 48kHz -> mono 48kHz
        precondition(isSafeSegmentFileName("mic-0000.caf") && isSafeSegmentFileName("sys-0042.caf"))
        precondition(!isSafeSegmentFileName("../mic-0000.caf") && !isSafeSegmentFileName("mic-0000.m4a"))
        var stereo: [Float] = [0.2, 0.8, -0.4, 0.4]
        var scratch = [Float](repeating: 0, count: 16)
        var asbd = AudioStreamBasicDescription(
            mSampleRate: 48_000, mFormatID: kAudioFormatLinearPCM,
            mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
            mBytesPerPacket: 8, mFramesPerPacket: 1, mBytesPerFrame: 8,
            mChannelsPerFrame: 2, mBitsPerChannel: 32, mReserved: 0
        )
        let downmixedCount = stereo.withUnsafeMutableBytes { raw -> Int in
            var abl = AudioBufferList(
                mNumberBuffers: 1,
                mBuffers: AudioBuffer(mNumberChannels: 2, mDataByteSize: UInt32(raw.count), mData: raw.baseAddress)
            )
            return withUnsafePointer(to: &abl) { ablPtr in
                downmixAndResampleToMono48k(bufferList: ablPtr, streamFormat: asbd, scratch: &scratch, scratchCapacity: 16)
            }
        }
        precondition(downmixedCount == 2 && abs(scratch[0] - 0.5) < 1e-5 && abs(scratch[1] - 0.0) < 1e-5)

        // F. Multi-segment lossless ALAC writer with maxTotalFrames enforcement (6s limit, write 7s -> clamped at 6s):
        //    mic: 440Hz in [0..1s], silence in [1..6s] -> mic-0000.caf (5s) + mic-0001.caf (1s)
        //    sys: silence in [0..1s], 880Hz in [1..2s], silence in [2..6s] -> sys-0000.caf (5s) + sys-0001.caf (1s)
        let manifest = SegmentManifestStore(directory: dualDir, sessionId: "e2e-session", audioBackend: "process_tap")
        let sr = 48_000
        let maxFrames = Int64(sr * 6)
        let micWriter = SegmentedAudioTrackWriter(directory: dualDir, trackName: "mic", manifestStore: manifest, sessionStartHostNs: 0, segmentDurationSec: 5.0, maxTotalFrames: maxFrames)
        let sysWriter = SegmentedAudioTrackWriter(directory: dualDir, trackName: "system", manifestStore: manifest, sessionStartHostNs: 0, segmentDurationSec: 5.0, maxTotalFrames: maxFrames)
        let mic1 = (0..<sr).map { Float(sin(2.0 * Double.pi * 440.0 * Double($0) / Double(sr)) * 0.4) }
        let zeros = [Float](repeating: 0, count: sr)
        let sys2 = (0..<sr).map { Float(sin(2.0 * Double.pi * 880.0 * Double($0) / Double(sr)) * 0.4) }

        micWriter.append(samples: mic1, frameCount: sr, arrivalHostNs: 1_000_000_000)
        sysWriter.append(samples: zeros, frameCount: sr, arrivalHostNs: 1_000_000_000)
        micWriter.append(samples: zeros, frameCount: sr, arrivalHostNs: 2_000_000_000)
        sysWriter.append(samples: sys2, frameCount: sr, arrivalHostNs: 2_000_000_000)
        for sec in 3...7 {
            let tNs = UInt64(sec) * 1_000_000_000
            micWriter.append(samples: zeros, frameCount: sr, arrivalHostNs: tNs)
            sysWriter.append(samples: zeros, frameCount: sr, arrivalHostNs: tNs)
        }
        micWriter.finish()
        sysWriter.finish()
        precondition(micWriter.totalWrittenFrames == maxFrames, "expected mic clamped to maxFrames")
        precondition(sysWriter.totalWrittenFrames == maxFrames, "expected sys clamped to maxFrames")

        // G. System-only SCK session assembled directly into meeting.m4a to verify finalized-M4A recovery
        //    preserves both system-only AND audioBackend="sck" provenance even after segments.json is gone,
        //    and is NOT overwritten by leftover partial segments!
        let sysManifest = SegmentManifestStore(directory: sysOnlyDir, sessionId: "sys-only-session", audioBackend: "sck")
        let onlySysWriter = SegmentedAudioTrackWriter(directory: sysOnlyDir, trackName: "system", manifestStore: sysManifest, sessionStartHostNs: 0, segmentDurationSec: 5.0, maxTotalFrames: maxFrames)
        onlySysWriter.append(samples: sys2, frameCount: sr, arrivalHostNs: 1_000_000_000)
        onlySysWriter.append(samples: sys2, frameCount: sr, arrivalHostNs: 2_000_000_000)
        onlySysWriter.finish()
        let sysOutURL = sysOnlyDir.appendingPathComponent("meeting.m4a")
        let sysManifestData = try Data(contentsOf: sysOnlyDir.appendingPathComponent("segments.json"))
        let decodedSysManifest = try JSONDecoder().decode(MeetingSegmentManifest.self, from: sysManifestData)
        _ = try assembleDualTrackM4A(directory: sysOnlyDir, outputURL: sysOutURL, manifest: decodedSysManifest)
        // Intentionally remove segments.json while leaving sys-0000.caf behind:
        // meeting-recover MUST preserve the finalized 2s SCK M4A (audioBackend="sck"), NOT overwrite it!
        try? FileManager.default.removeItem(at: sysOnlyDir.appendingPathComponent("segments.json"))
        print("HARNESS_OK")
    }
}
`);
  const compile = spawnSync('swiftc', [
    '-O', '-parse-as-library', meetingSwift, driverPath, '-o', binPath,
    '-framework', 'AVFoundation', '-framework', 'CoreAudio', '-framework', 'CoreMedia',
    '-framework', 'ScreenCaptureKit', '-framework', 'AppKit',
  ], { encoding: 'utf8', timeout: 90_000 });
  expect(compile.status, compile.stderr).toBe(0);
  return binPath;
}

describe('Meeting Recording 2.0', () => {
  test('isMacOSProcessTapSupported gates Process Tap strictly on macOS 14.2+ (Darwin 23.2+)', () => {
    expect(isMacOSProcessTapSupported('22.4.0', 'darwin')).toBe(false); // macOS 13.3
    expect(isMacOSProcessTapSupported('23.0.0', 'darwin')).toBe(false); // macOS 14.0
    expect(isMacOSProcessTapSupported('23.1.0', 'darwin')).toBe(false); // macOS 14.1
    expect(isMacOSProcessTapSupported('23.2.0', 'darwin')).toBe(true);  // macOS 14.2
    expect(isMacOSProcessTapSupported('23.6.0', 'darwin')).toBe(true);  // macOS 14.6
    expect(isMacOSProcessTapSupported('24.0.0', 'darwin')).toBe(true);  // macOS 15.0
    expect(isMacOSProcessTapSupported('24.0.0', 'linux')).toBe(false);
    expect(isMacOSProcessTapSupported('24.0.0', 'win32')).toBe(false);
  });

  test('effective NO_COLLECTION defaultCollection and appCollectionRules govern both audioCapturePolicy and isAppFullyExcluded', () => {
    const blacklistPolicy = {
      defaultCollection: { duration: true, screenshots: true, structured: true },
      appCollectionRules: { 'com.1password.1password': { ...NO_COLLECTION } },
    };
    expect(isAppFullyExcluded('com.1password.1password', blacklistPolicy)).toBe(true);
    expect(isAppFullyExcluded('us.zoom.xos', blacklistPolicy)).toBe(false);
    expect(audioCapturePolicy(blacklistPolicy)).toEqual({
      defaultExcluded: false,
      excludedAppIds: ['com.1password.1password'],
      allowedAppIds: [],
    });

    const whitelistPolicy = {
      defaultCollection: { ...NO_COLLECTION },
      appCollectionRules: { 'us.zoom.xos': { duration: true, screenshots: false, structured: false } },
    };
    expect(isAppFullyExcluded('us.zoom.xos', whitelistPolicy)).toBe(false);
    expect(isAppFullyExcluded('com.microsoft.teams2', whitelistPolicy)).toBe(true);
    expect(audioCapturePolicy(whitelistPolicy)).toEqual({
      defaultExcluded: true,
      excludedAppIds: [],
      allowedAppIds: ['us.zoom.xos'],
    });
  });

  test('MeetingDetector enforces sustain, 30-min cooldown, recording suppression, and excluded-foreground suppression', () => {
    const detector = new MeetingDetector(10_000, 30 * 60_000);
    const apps = [{ appId: 'us.zoom.xos', appName: 'Zoom' }];

    // Idle mic never fires.
    expect(detector.evaluate({ micActive: false, meetingApps: apps, recordingActive: false, nowMs: 1_000 })).toBeUndefined();

    // Excluded foreground app MUST suppress detection even when another allowed meeting app is running in background!
    expect(detector.evaluate({
      micActive: true,
      meetingApps: [{ appId: 'com.microsoft.teams2', appName: 'Microsoft Teams' }],
      foregroundExcluded: true,
      recordingActive: false,
      nowMs: 5_000,
    })).toBeUndefined();
    expect(detector.evaluate({
      micActive: true,
      meetingApps: [{ appId: 'com.microsoft.teams2', appName: 'Microsoft Teams' }],
      foregroundExcluded: true,
      recordingActive: false,
      nowMs: 20_000,
    })).toBeUndefined();

    // Mic active starts sustain window but does not fire early.
    expect(detector.evaluate({ micActive: true, meetingApps: apps, recordingActive: false, nowMs: 30_000 })).toBeUndefined();
    expect(detector.evaluate({ micActive: true, meetingApps: apps, recordingActive: false, nowMs: 39_999 })).toBeUndefined();

    // Brief mic drop resets the sustain timer.
    expect(detector.evaluate({ micActive: false, meetingApps: apps, recordingActive: false, nowMs: 40_000 })).toBeUndefined();
    expect(detector.evaluate({ micActive: true, meetingApps: apps, recordingActive: false, nowMs: 41_000 })).toBeUndefined();
    expect(detector.evaluate({ micActive: true, meetingApps: apps, recordingActive: false, nowMs: 50_999 })).toBeUndefined();

    // Sustained >= 10s emits user-confirmation suggestion.
    const suggestion = detector.evaluate({ micActive: true, meetingApps: apps, recordingActive: false, nowMs: 51_000 });
    expect(suggestion).toBeDefined();
    expect(suggestion?.key).toBe('app:us.zoom.xos');
    expect(suggestion?.appName).toBe('Zoom');

    // Suppressed during 30-min cooldown.
    expect(detector.evaluate({ micActive: true, meetingApps: apps, recordingActive: false, nowMs: 51_000 + 29 * 60_000 })).toBeUndefined();

    // Suppressed when recording is active.
    const afterCooldown = 51_000 + 30 * 60_000 + 1;
    expect(detector.evaluate({ micActive: true, meetingApps: apps, recordingActive: false, nowMs: afterCooldown })).toBeUndefined();
    expect(detector.evaluate({ micActive: true, meetingApps: apps, recordingActive: true, nowMs: afterCooldown + 15_000 })).toBeUndefined();

    // Dismiss sets cooldown on another meeting app.
    const teams = [{ appId: 'com.microsoft.teams2', appName: 'Microsoft Teams' }];
    detector.dismiss('app:com.microsoft.teams2', afterCooldown);
    expect(detector.evaluate({ micActive: true, meetingApps: teams, recordingActive: false, nowMs: afterCooldown + 15_000 })).toBeUndefined();
  });

  test('matchMeetingBrowserUrl recognizes known web meetings and rejects unrelated or unsafe URLs', () => {
    expect(matchMeetingBrowserUrl('https://meet.google.com/abc-defg-hij')).toEqual({ key: 'web:meet.google.com', label: 'Google Meet' });
    expect(matchMeetingBrowserUrl('https://us05web.zoom.us/j/123456789')).toEqual({ key: 'web:zoom.us', label: 'Zoom' });
    expect(matchMeetingBrowserUrl('https://zoom.us/pricing')).toBeUndefined();
    expect(matchMeetingBrowserUrl('https://vc.feishu.cn/j/987654')).toEqual({ key: 'web:vc.feishu.cn', label: 'Feishu' });
    expect(matchMeetingBrowserUrl('javascript:alert(1)')).toBeUndefined();
    expect(matchMeetingBrowserUrl('not a url')).toBeUndefined();
  });

  test('MeetingRecordingManager persists recording BEFORE backend.start and forwards full audioPolicy', async () => {
    const dir = await tempDir();
    let seenInput: Parameters<MeetingAudioBackend['start']>[0] | undefined;
    let persistedBeforeStart = false;

    const backend: MeetingAudioBackend = {
      async start(input) {
        seenInput = input;
        const stored = JSON.parse(await readFile(join(dir, 'meetings.json'), 'utf8')) as { sessions: { id: string; state: string }[] };
        persistedBeforeStart = stored.sessions.some(s => s.id === input.id && s.state === 'recording');
        return {
          stop: async (): Promise<MeetingCaptureResult> => {
            await writeFile(input.outputFile, Buffer.from('fake-m4a-bytes'));
            return {
              filePath: input.outputFile,
              durationMs: 12_000,
              microphone: true,
              systemAudio: true,
              audioBackend: 'process_tap',
              trackLayout: 'dual_mono_aac',
              warnings: [],
            };
          },
        };
      },
    };

    const manager = new MeetingRecordingManager({
      directory: dir,
      backend,
      permissions: () => grantedPermissions,
      audioPolicy: () => ({
        defaultExcluded: true,
        excludedAppIds: ['com.1password.1password'],
        allowedAppIds: ['us.zoom.xos'],
      }),
      connection: () => ({ deviceId: 'mac-v2-test' }),
      now: () => new Date('2026-12-01T10:00:00Z'),
    });
    await manager.initialize();
    await manager.acknowledgeNotice();
    await manager.start();
    expect(persistedBeforeStart).toBe(true);
    expect(seenInput?.audioDefaultExcluded).toBe(true);
    expect(seenInput?.audioExcludedAppIds).toEqual(['com.1password.1password']);
    expect(seenInput?.audioAllowedAppIds).toEqual(['us.zoom.xos']);

    const afterStop = await manager.stop();
    expect(afterStop.lastSession?.state).toBe('completed');
    expect(afterStop.lastSession?.audioBackend).toBe('process_tap');
    expect(afterStop.lastSession?.trackLayout).toBe('dual_mono_aac');
  });

  test('MeetingRecordingManager keeps transient recovery failures retryable and enforces schema + temporal consistency on recovery', async () => {
    const dir = await tempDir();
    const sessionId = '11111111-2222-4333-8444-555555555555';
    const sessionDir = join(dir, sessionId);
    await mkdir(sessionDir, { recursive: true });
    await writeFile(join(dir, 'meetings.json'), JSON.stringify({
      version: 1,
      noticeAcknowledgedAt: '2026-12-01T09:55:00Z',
      sessions: [{
        id: sessionId,
        startedAt: '2026-12-01T10:00:00.000Z',
        state: 'recording',
        durationMs: 0,
        microphone: false,
        systemAudio: false,
        noticeAcknowledgedAt: '2026-12-01T09:55:00.000Z',
        platform: 'macos',
        deviceId: 'mac-v2-test',
        warnings: [],
      }],
    }));

    let starts = 0;
    let recovers = 0;
    let failFirstRecover = true;
    const manifests: unknown[] = [];
    const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      const ct = new Headers(init?.headers).get('content-type') ?? '';
      const body = ct === 'application/json' && init?.body instanceof Uint8Array
        ? JSON.parse(Buffer.from(init.body).toString('utf8'))
        : init?.body;
      if (url.endsWith('/api/sources')) return new Response(JSON.stringify({ id: (body as { id: string }).id }), { status: 200 });
      if (url.endsWith('/api/file-sync/v1/uploads')) {
        manifests.push(body);
        return new Response(JSON.stringify({ uploadId: 'up-1', partBytes: FILE_PART_BYTES, parts: [] }), { status: 200 });
      }
      if (/\/parts\/\d+$/.test(url)) {
        const part = Number(url.slice(url.lastIndexOf('/') + 1));
        const buf = body as Buffer;
        return new Response(JSON.stringify({ part, bytes: buf.length, hash: createHash('sha256').update(buf).digest('hex') }), { status: 200 });
      }
      if (url.endsWith('/commit')) {
        const m = manifests.at(-1) as { sourceId: string; sha256: string; sizeBytes: number; item: { externalId: string; revision: string } };
        return new Response(JSON.stringify({ ...sourceAck(m.sourceId, m.item, 'file-revision'), sha256: m.sha256, sizeBytes: m.sizeBytes }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as typeof fetch;

    const backend: MeetingAudioBackend = {
      async start() { starts++; throw new Error('must never auto-start on recovery'); },
      async recover(input) {
        recovers++;
        if (failFirstRecover) {
          failFirstRecover = false;
          throw new Error('transient helper timeout');
        }
        await writeFile(input.outputFile, Buffer.from('recovered-dual-m4a'));
        return {
          filePath: input.outputFile,
          durationMs: 300_000, // 5 minutes
          microphone: true,
          systemAudio: true,
          partial: true,
          audioBackend: 'process_tap',
          trackLayout: 'dual_mono_aac',
          warnings: ['trailing segment skipped'],
        };
      },
    };

    const manager = new MeetingRecordingManager({
      directory: dir,
      backend,
      permissions: () => grantedPermissions,
      connection: () => ({ serverUrl: 'https://central.example', token: 'tok', deviceId: 'mac-v2-test' }),
      fetch: fetchMock,
      // Recovery happens 10 minutes after start, while recovered audio is 5 minutes.
      now: () => new Date('2026-12-01T10:10:00.000Z'),
    });

    await manager.initialize();
    expect(starts).toBe(0);
    // initialize() hit transient failure once, then flushUploads() inside initialize() retried and succeeded!
    expect(recovers).toBe(2);
    expect(manager.status().recording).toBe(false);
    const recovered = manager.record(sessionId);
    expect(recovered?.state).toBe('uploaded');
    expect(recovered?.partial).toBe(true);
    expect(recovered?.interrupted).toBe(true);
    // endedAt MUST match startedAt + durationMs (10:05:00Z), NOT the later recovery time (10:10:00Z)!
    expect(recovered?.endedAt).toBe('2026-12-01T10:05:00.000Z');
    const uploadedManifest = manifests[0] as { item: { document: { originalMetadata: { meeting: Record<string, unknown> } } } };
    expect(uploadedManifest.item.document.originalMetadata.meeting).toMatchObject({
      startedAt: '2026-12-01T10:00:00.000Z',
      endedAt: '2026-12-01T10:05:00.000Z',
      durationMs: 300_000,
      partial: true,
      audioBackend: 'process_tap',
      trackLayout: 'dual_mono_aac',
    });
  });

  test('MeetingRecordingManager marks interrupted session failed on genuine empty recovery or invalid metadata', async () => {
    const dir = await tempDir();
    const emptyId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const badMetaId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
    await mkdir(join(dir, badMetaId), { recursive: true });
    await writeFile(join(dir, 'meetings.json'), JSON.stringify({
      version: 1,
      noticeAcknowledgedAt: '2026-12-01T09:55:00.000Z',
      sessions: [
        {
          id: emptyId,
          startedAt: '2026-12-01T10:00:00.000Z',
          state: 'recording',
          durationMs: 0,
          microphone: false,
          systemAudio: false,
          noticeAcknowledgedAt: '2026-12-01T09:55:00.000Z',
          platform: 'macos',
          deviceId: 'mac-v2-test',
          warnings: [],
        },
        {
          id: badMetaId,
          startedAt: 'not-a-timestamp',
          state: 'recording',
          durationMs: 0,
          microphone: false,
          systemAudio: false,
          noticeAcknowledgedAt: 'not-a-timestamp',
          platform: 'macos',
          deviceId: 'mac-v2-test',
          warnings: [],
        },
      ],
    }));
    const backend: MeetingAudioBackend = {
      async start() { throw new Error('must never auto-start'); },
      async recover(input) {
        if (input.id === emptyId) return undefined;
        await writeFile(input.outputFile, Buffer.from('audio-bytes'));
        return { filePath: input.outputFile, durationMs: 5000, microphone: true, systemAudio: false, warnings: [] };
      },
    };
    const manager = new MeetingRecordingManager({
      directory: dir,
      backend,
      permissions: () => grantedPermissions,
      connection: () => ({ deviceId: 'mac-v2-test' }),
    });
    await manager.initialize();
    expect(manager.record(emptyId)?.state).toBe('failed');
    expect(manager.record(emptyId)?.interrupted).toBe(true);
    expect(manager.record(badMetaId)?.state).toBe('failed');
  });

  test('NativeDaemonClient parses valid mic_activity events and ignores malformed payloads', async () => {
    class FakeChild extends EventEmitter {
      readonly stdin = new PassThrough();
      readonly stdout = new PassThrough();
      readonly stderr = new PassThrough();
      kill() { queueMicrotask(() => this.emit('close', 0, 'SIGKILL')); return true; }
      emitLine(obj: Record<string, unknown>) { this.stdout.write(`${JSON.stringify(obj)}\n`); }
      asChild() { return this as unknown as ChildProcessWithoutNullStreams; }
    }
    const child = new FakeChild();
    const client = new NativeDaemonClient('/fake/mote-helper', {
      autoRestart: false,
      spawnImpl: () => child.asChild(),
    });
    const events: DaemonEvent[] = [];
    client.onEvent(ev => events.push(ev));

    const connectPromise = client.ensureConnected();
    child.emitLine({
      event: 'ready', protocolVersion: 1, sessionId: 'sess-mic-1', monotonicMs: 100,
      macOSVersion: '15.0.0',
      capabilities: { sckScreenshot: true, axObserver: true, processTap: true },
      permissions: { screen: true, accessibility: true },
    });
    await connectPromise;

    child.emitLine({
      event: 'mic_activity', sessionId: 'sess-mic-1', seq: 1, monotonicMs: 200, observedAt: '2026-12-01T10:00:00Z',
      payload: {
        micActive: true,
        meetingApps: [
          { appId: 'us.zoom.xos', appName: 'Zoom', pid: 4242 },
          { appId: '', appName: 'invalid', pid: 1 },
        ],
      },
    });
    child.emitLine({
      event: 'mic_activity', sessionId: 'sess-mic-1', seq: 2, monotonicMs: 300, observedAt: '2026-12-01T10:00:01Z',
      payload: { micActive: 'yes', meetingApps: [] },
    });
    await new Promise(r => setTimeout(r, 10));

    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('mic_activity');
    if (events[0]?.event === 'mic_activity') {
      expect(events[0].payload.micActive).toBe(true);
      expect(events[0].payload.meetingApps).toEqual([{ appId: 'us.zoom.xos', appName: 'Zoom', pid: 4242 }]);
    }
    await client.close();
  });

  test.skipIf(process.platform !== 'darwin')(
    'macOS Swift primitives, segmented ALAC recovery, finalized-M4A precedence & system-only provenance (clean-checkout-safe)',
    async () => {
      const workDir = await tempDir('mote-meeting-swift-e2e-');
      const testBin = await buildSourceFaithfulMeetingBinary(workDir);
      const dualDir = join(workDir, 'dual-session');
      const sysOnlyDir = join(workDir, 'sys-only-session');
      await mkdir(dualDir, { recursive: true });
      await mkdir(sysOnlyDir, { recursive: true });

      const run = spawnSync(testBin, ['--harness', dualDir, sysOnlyDir], { encoding: 'utf8', timeout: 25_000 });
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain('HARNESS_OK');
      expect(existsSync(join(dualDir, 'mic-0000.caf'))).toBe(true);
      expect(existsSync(join(dualDir, 'mic-0001.caf'))).toBe(true);
      expect(existsSync(join(dualDir, 'sys-0000.caf'))).toBe(true);
      expect(existsSync(join(dualDir, 'sys-0001.caf'))).toBe(true);
      expect(existsSync(join(dualDir, 'segments.json'))).toBe(true);

      // 1. Corrupt trailing segment in dualDir -> recovered dual-track M4A with warning & cleanup.
      await writeFile(join(dualDir, 'sys-0002.caf'), Buffer.from('corrupt-truncated-caf-tail'));
      const backend = new NativeMeetingAudioBackend(testBin);
      const dualOutput = join(dualDir, 'meeting.m4a');
      const recovered = await backend.recover({ id: 'e2e-session', directory: dualDir, outputFile: dualOutput });
      expect(recovered).toBeDefined();
      expect(recovered?.partial).toBe(true);
      expect(recovered?.microphone).toBe(true);
      expect(recovered?.systemAudio).toBe(true);
      expect(recovered?.audioBackend).toBe('process_tap');
      expect(recovered?.trackLayout).toBe('dual_mono_aac');
      expect(recovered?.durationMs).toBeGreaterThanOrEqual(5800);
      expect(recovered?.durationMs).toBeLessThanOrEqual(6100);
      expect(recovered?.warnings.length).toBeGreaterThan(0);
      expect(existsSync(join(dualDir, 'segments.json'))).toBe(false);
      expect(existsSync(join(dualDir, 'mic-0000.caf'))).toBe(false);
      expect((await stat(dualOutput)).size).toBeGreaterThan(1000);

      // 2. Finalized M4A precedence + system-only provenance accuracy (crash mid-cleanup):
      //    sysOnlyDir ALREADY has finalized 2s meeting.m4a AND leftover sys-0000.caf!
      expect(existsSync(join(sysOnlyDir, 'meeting.m4a'))).toBe(true);
      expect(existsSync(join(sysOnlyDir, 'sys-0000.caf'))).toBe(true);
      const sysM4aBefore = await readFile(join(sysOnlyDir, 'meeting.m4a'));
      // Corrupt leftover segment to prove meeting-recover uses finalized M4A first and does NOT overwrite it.
      await writeFile(join(sysOnlyDir, 'sys-0000.caf'), Buffer.from('leftover-corrupt-partial'));
      const sysRecovered = await backend.recover({ id: 'sys-only-session', directory: sysOnlyDir, outputFile: join(sysOnlyDir, 'meeting.m4a') });
      expect(sysRecovered).toBeDefined();
      expect(sysRecovered?.microphone).toBe(false);
      expect(sysRecovered?.systemAudio).toBe(true);
      expect(sysRecovered?.audioBackend).toBe('sck');
      expect(sysRecovered?.trackLayout).toBe('single_mono_aac');
      expect(sysRecovered?.durationMs).toBeGreaterThanOrEqual(1900);
      expect(await readFile(join(sysOnlyDir, 'meeting.m4a'))).toEqual(sysM4aBefore);
      expect(existsSync(join(sysOnlyDir, 'sys-0000.caf'))).toBe(false);

      // 3. Genuine empty session dir -> returns undefined (not throw).
      const emptyDir = join(workDir, 'empty-session');
      await mkdir(emptyDir, { recursive: true });
      expect(await backend.recover({ id: 'empty', directory: emptyDir, outputFile: join(emptyDir, 'meeting.m4a') })).toBeUndefined();

      // 4. Spawn error -> throws (transient failure, not collapsed to undefined).
      const badBackend = new NativeMeetingAudioBackend(join(workDir, 'does-not-exist-helper'));
      await expect(badBackend.recover({ id: 'e2e', directory: emptyDir, outputFile: join(emptyDir, 'meeting.m4a') })).rejects.toThrow();
    },
    120_000,
  );

  test.skipIf(process.platform !== 'darwin' || !hasFfmpegAndFfprobe)(
    'macOS Swift-assembled dual-track M4A matches ffprobe provenance and mixes both tracks in workers/mote_audio.py',
    async () => {
      const workDir = await tempDir('mote-meeting-ffprobe-e2e-');
      const workersDir = resolve(__dirname, '..', '..', '..', 'workers');
      const testBin = await buildSourceFaithfulMeetingBinary(workDir);
      const dualDir = join(workDir, 'dual-session');
      const sysOnlyDir = join(workDir, 'sys-only-session');
      await mkdir(dualDir, { recursive: true });
      await mkdir(sysOnlyDir, { recursive: true });

      const run = spawnSync(testBin, ['--harness', dualDir, sysOnlyDir], { encoding: 'utf8', timeout: 25_000 });
      expect(run.status, run.stderr).toBe(0);

      const backend = new NativeMeetingAudioBackend(testBin);
      const outputFile = join(dualDir, 'meeting.m4a');
      const recovered = await backend.recover({ id: 'e2e-session', directory: dualDir, outputFile });
      expect(recovered?.trackLayout).toBe('dual_mono_aac');

      const probe = spawnSync(
        'ffprobe',
        ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', outputFile],
        { encoding: 'utf8', timeout: 15_000 },
      );
      expect(probe.status, probe.stderr).toBe(0);
      const parsed = JSON.parse(probe.stdout) as {
        format: { tags?: Record<string, string> };
        streams: { codec_type: string; codec_name: string; channels: number; sample_rate: string }[];
      };
      const audioStreams = parsed.streams.filter(s => s.codec_type === 'audio');
      expect(audioStreams).toHaveLength(2);
      expect(audioStreams[0]).toMatchObject({ codec_name: 'aac', channels: 1, sample_rate: '48000' });
      expect(audioStreams[1]).toMatchObject({ codec_name: 'aac', channels: 1, sample_rate: '48000' });
      expect(parsed.format.tags?.comment).toBe('mote:dual_mono_aac:track0=microphone,track1=system');
      expect(parsed.format.tags?.encoder).toBe('mote-meeting-v2:tracks=microphone,system;backend=process_tap');

      const pyCheck = spawnSync('python3', ['-c', `
import sys, struct
sys.path.insert(0, ${JSON.stringify(workersDir)})
from mote_audio import probe_mote_dual_track, normalize, read_pcm
src = ${JSON.stringify(outputFile)}
dst = ${JSON.stringify(join(workDir, 'normalized.wav'))}
assert probe_mote_dual_track(src) is True, 'Swift M4A not recognized as verified dual-track'
normalize(src, dst, 10000)
pcm = read_pcm(dst)
samples = struct.unpack(f'<{len(pcm)//2}h', pcm)
e1 = sum(abs(s) for s in samples[2000:14000])
e2 = sum(abs(s) for s in samples[18000:30000])
assert e1 > 1_000_000, f'track 0 missing: {e1}'
assert e2 > 1_000_000, f'track 1 missing: {e2}'
print('PY_AUDIO_E2E_OK', e1, e2)
`], { encoding: 'utf8', timeout: 20_000 });
      expect(pyCheck.status, pyCheck.stderr).toBe(0);
      expect(pyCheck.stdout).toContain('PY_AUDIO_E2E_OK');
    },
    120_000,
  );
});
