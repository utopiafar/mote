import AppKit
import AudioToolbox
import AVFoundation
import CoreAudio
import CoreMedia
import Foundation
import ScreenCaptureKit
import os

private let kMeetingSampleRate: Double = 48_000.0
private let kDefaultSegmentDurationSec: Double = 300.0
private let kMinGapPadFrames: Int64 = 4_800       // 100ms at 48 kHz
private let kMaxSingleGapPadFrames: Int64 = 48_000 * 60 // cap single silence burst to 60s
private let kRingCapacityFrames: Int = 48_000 * 4 // 4s mono Float32 pre-allocated ring buffer

// MARK: - Real-Time Safe Pre-Allocated Ring Buffer

/// Pre-allocated single-producer / single-consumer ring buffer for mono 48kHz Float32 samples.
/// The producer (CoreAudio IOProc / AVAudioEngine tap / SCK callback) NEVER allocates memory
/// and NEVER blocks: it uses `os_unfair_lock_trylock` and drops frames cleanly if contended/full.
final class AudioRingBuffer {
    private var lock = os_unfair_lock()
    private let capacity: Int
    private let storage: UnsafeMutablePointer<Float>
    private var readIndex: Int = 0
    private var writeIndex: Int = 0
    private var count: Int = 0
    private var latestHostTimeNs: UInt64 = 0
    private var droppedFramesCount: Int64 = 0

    init(capacityFrames: Int = kRingCapacityFrames) {
        self.capacity = max(4096, capacityFrames)
        self.storage = UnsafeMutablePointer<Float>.allocate(capacity: self.capacity)
        self.storage.initialize(repeating: 0, count: self.capacity)
    }

    deinit {
        storage.deallocate()
    }

    /// Real-time safe push: zero heap allocation, non-blocking trylock.
    func pushRealtime(_ samples: UnsafePointer<Float>, frameCount: Int, hostTimeNs: UInt64) {
        guard frameCount > 0 else { return }
        guard os_unfair_lock_trylock(&lock) else {
            // Contended with background drain; never stall the realtime audio thread.
            return
        }
        defer { os_unfair_lock_unlock(&lock) }
        let available = capacity - count
        if frameCount > available {
            droppedFramesCount += Int64(frameCount - available)
            let toWrite = available
            if toWrite > 0 {
                writeContiguous(samples, frameCount: toWrite)
                latestHostTimeNs = hostTimeNs
            }
            return
        }
        writeContiguous(samples, frameCount: frameCount)
        latestHostTimeNs = hostTimeNs
    }

    private func writeContiguous(_ samples: UnsafePointer<Float>, frameCount: Int) {
        let firstPart = min(frameCount, capacity - writeIndex)
        storage.advanced(by: writeIndex).update(from: samples, count: firstPart)
        let secondPart = frameCount - firstPart
        if secondPart > 0 {
            storage.update(from: samples.advanced(by: firstPart), count: secondPart)
        }
        writeIndex = (writeIndex + frameCount) % capacity
        count += frameCount
    }

    /// Background-thread drain into caller-owned buffer.
    func drain(into destination: inout [Float]) -> (frameCount: Int, hostTimeNs: UInt64, dropped: Int64) {
        os_unfair_lock_lock(&lock)
        let available = count
        let hostNs = latestHostTimeNs
        let dropped = droppedFramesCount
        if available == 0 {
            os_unfair_lock_unlock(&lock)
            return (0, hostNs, dropped)
        }
        if destination.count < available {
            destination = [Float](repeating: 0, count: available)
        }
        let firstPart = min(available, capacity - readIndex)
        destination.withUnsafeMutableBufferPointer { dst in
            dst.baseAddress!.update(from: storage.advanced(by: readIndex), count: firstPart)
            let secondPart = available - firstPart
            if secondPart > 0 {
                dst.baseAddress!.advanced(by: firstPart).update(from: storage, count: secondPart)
            }
        }
        readIndex = (readIndex + available) % capacity
        count = 0
        os_unfair_lock_unlock(&lock)
        return (available, hostNs, dropped)
    }

    /// Clears any pre-ready buffered samples before starting the session timeline.
    func reset() {
        os_unfair_lock_lock(&lock)
        readIndex = 0
        writeIndex = 0
        count = 0
        latestHostTimeNs = 0
        droppedFramesCount = 0
        os_unfair_lock_unlock(&lock)
    }
}

// MARK: - Durable Segment Manifest & Segmented ALAC Track Writer

struct MeetingSegmentEntry: Codable {
    var track: String       // "mic" | "system"
    var index: Int
    var file: String        // "mic-0000.caf" | "sys-0000.caf"
    var startFrame: Int64
    var frameCount: Int64
    var finalized: Bool
}

struct MeetingSegmentManifest: Codable {
    var version: Int
    var sessionId: String
    var sampleRate: Int
    var audioBackend: String
    var segments: [MeetingSegmentEntry]
}

private func fsyncDirectory(_ url: URL) {
    let fd = open(url.path, O_RDONLY)
    if fd >= 0 {
        _ = fsync(fd)
        close(fd)
    }
}

private func atomicWriteFile(data: Data, to destination: URL) throws {
    let tmp = destination.deletingLastPathComponent().appendingPathComponent(".\(destination.lastPathComponent).\(UUID().uuidString).tmp")
    FileManager.default.createFile(atPath: tmp.path, contents: nil, attributes: [.posixPermissions: 0o600])
    let handle = try FileHandle(forWritingTo: tmp)
    do {
        try handle.write(contentsOf: data)
        try handle.synchronize()
        try handle.close()
    } catch {
        try? handle.close()
        try? FileManager.default.removeItem(at: tmp)
        throw error
    }
    _ = try FileManager.default.replaceItemAt(destination, withItemAt: tmp)
    fsyncDirectory(destination.deletingLastPathComponent())
}

/// Coordinates durable atomic `segments.json` updates across microphone and system tracks.
final class SegmentManifestStore {
    private let lock = NSLock()
    private let manifestURL: URL
    private var manifest: MeetingSegmentManifest

    init(directory: URL, sessionId: String, audioBackend: String) {
        self.manifestURL = directory.appendingPathComponent("segments.json")
        self.manifest = MeetingSegmentManifest(
            version: 1,
            sessionId: sessionId,
            sampleRate: Int(kMeetingSampleRate),
            audioBackend: audioBackend,
            segments: []
        )
    }

    func recordSegment(_ entry: MeetingSegmentEntry) {
        lock.lock()
        if let idx = manifest.segments.firstIndex(where: { $0.track == entry.track && $0.index == entry.index }) {
            manifest.segments[idx] = entry
        } else {
            manifest.segments.append(entry)
        }
        let snapshot = manifest
        lock.unlock()
        persist(snapshot)
    }

    private func persist(_ snapshot: MeetingSegmentManifest) {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        if let data = try? encoder.encode(snapshot) {
            try? atomicWriteFile(data: data, to: manifestURL)
        }
    }
}

/// Pure host-clock alignment calculation (unit-testable in Swift):
/// Given recording epoch `sessionStartHostNs`, chunk `arrivalHostNs`, chunk `chunkFrames`,
/// and current track `writtenFrames`, returns the number of zero-padding frames needed to
/// align the chunk onto the common timeline without over-allocating.
func computeSilencePaddingFrames(
    sessionStartHostNs: UInt64,
    arrivalHostNs: UInt64,
    chunkFrames: Int64,
    writtenFrames: Int64,
    sampleRate: Double = kMeetingSampleRate
) -> Int64 {
    guard arrivalHostNs >= sessionStartHostNs, chunkFrames > 0 else { return 0 }
    let elapsedNs = arrivalHostNs - sessionStartHostNs
    let expectedEndFrame = Int64((Double(elapsedNs) / 1_000_000_000.0) * sampleRate)
    let expectedStartFrame = max(0, expectedEndFrame - chunkFrames)
    let gap = expectedStartFrame - writtenFrames
    guard gap >= kMinGapPadFrames else { return 0 }
    return min(gap, kMaxSingleGapPadFrames)
}

/// Writes mono 48kHz Float32 audio into crash-recoverable 5-minute ALAC `.caf` segments,
/// aligning chunks to a shared host clock with silence padding and persisting `segments.json`.
final class SegmentedAudioTrackWriter {
    private let directory: URL
    private let trackName: String // "mic" | "system"
    private let filePrefix: String // "mic" | "sys"
    private let manifestStore: SegmentManifestStore
    private let sessionStartHostNs: UInt64
    private let segmentMaxFrames: Int64
    private let maxTotalFrames: Int64
    private let monoFormat: AVAudioFormat

    private var currentFile: AVAudioFile?
    private var currentIndex: Int = 0
    private var currentSegmentStartFrame: Int64 = 0
    private var currentSegmentFrames: Int64 = 0
    private(set) var totalWrittenFrames: Int64 = 0
    private(set) var wroteNonSilentOrRealAudio: Bool = false

    init(
        directory: URL,
        trackName: String,
        manifestStore: SegmentManifestStore,
        sessionStartHostNs: UInt64,
        segmentDurationSec: Double = kDefaultSegmentDurationSec,
        maxTotalFrames: Int64 = Int64(kMeetingSampleRate * 24.0 * 3600.0)
    ) {
        self.directory = directory
        self.trackName = trackName
        self.filePrefix = trackName == "mic" ? "mic" : "sys"
        self.manifestStore = manifestStore
        self.sessionStartHostNs = sessionStartHostNs
        self.segmentMaxFrames = max(Int64(kMeetingSampleRate * 5), Int64(kMeetingSampleRate * segmentDurationSec))
        self.maxTotalFrames = max(1, maxTotalFrames)
        self.monoFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: kMeetingSampleRate, channels: 1, interleaved: false)!
    }

    func append(samples: [Float], frameCount: Int, arrivalHostNs: UInt64) {
        guard frameCount > 0, totalWrittenFrames < maxTotalFrames else { return }
        let padFrames = computeSilencePaddingFrames(
            sessionStartHostNs: sessionStartHostNs,
            arrivalHostNs: arrivalHostNs,
            chunkFrames: Int64(frameCount),
            writtenFrames: totalWrittenFrames
        )
        let remainingBeforePad = maxTotalFrames - totalWrittenFrames
        if padFrames > 0, remainingBeforePad > 0 {
            writeZeros(frameCount: min(padFrames, remainingBeforePad))
        }
        let remainingForAudio = maxTotalFrames - totalWrittenFrames
        let clampedFrames = Int(min(Int64(frameCount), max(0, remainingForAudio)))
        guard clampedFrames > 0 else { return }
        writeFloats(samples, frameCount: clampedFrames)
        wroteNonSilentOrRealAudio = true
    }

    func finish() {
        finalizeCurrentSegment()
    }

    private func ensureSegmentOpen() throws {
        if currentFile != nil { return }
        let fileName = String(format: "%@-%04d.caf", filePrefix, currentIndex)
        let url = directory.appendingPathComponent(fileName)
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatAppleLossless,
            AVSampleRateKey: kMeetingSampleRate,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitDepthHintKey: 16,
        ]
        currentFile = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
        currentSegmentStartFrame = totalWrittenFrames
        currentSegmentFrames = 0
        manifestStore.recordSegment(MeetingSegmentEntry(
            track: trackName,
            index: currentIndex,
            file: fileName,
            startFrame: currentSegmentStartFrame,
            frameCount: 0,
            finalized: false
        ))
    }

    private func finalizeCurrentSegment() {
        guard currentFile != nil else { return }
        let fileName = String(format: "%@-%04d.caf", filePrefix, currentIndex)
        // Releasing AVAudioFile closes the underlying ExtAudioFile and flushes CAF packet tables.
        currentFile = nil
        fsyncDirectory(directory)
        manifestStore.recordSegment(MeetingSegmentEntry(
            track: trackName,
            index: currentIndex,
            file: fileName,
            startFrame: currentSegmentStartFrame,
            frameCount: currentSegmentFrames,
            finalized: true
        ))
        currentIndex += 1
        currentSegmentFrames = 0
    }

    private func writeZeros(frameCount: Int64) {
        var remaining = frameCount
        let zeroChunk = [Float](repeating: 0, count: 4096)
        while remaining > 0 {
            let chunk = Int(min(remaining, 4096))
            writeFloats(zeroChunk, frameCount: chunk)
            remaining -= Int64(chunk)
        }
    }

    private func writeFloats(_ samples: [Float], frameCount: Int) {
        var offset = 0
        while offset < frameCount {
            do {
                try ensureSegmentOpen()
                guard let file = currentFile else { return }
                let roomInSegment = Int(max(1, segmentMaxFrames - currentSegmentFrames))
                let chunk = min(frameCount - offset, roomInSegment)
                guard let pcm = AVAudioPCMBuffer(pcmFormat: monoFormat, frameCapacity: AVAudioFrameCount(chunk)) else { return }
                pcm.frameLength = AVAudioFrameCount(chunk)
                samples.withUnsafeBufferPointer { src in
                    pcm.floatChannelData![0].update(from: src.baseAddress!.advanced(by: offset), count: chunk)
                }
                try file.write(from: pcm)
                currentSegmentFrames += Int64(chunk)
                totalWrittenFrames += Int64(chunk)
                offset += chunk
                if currentSegmentFrames >= segmentMaxFrames {
                    finalizeCurrentSegment()
                }
            } catch {
                // Skip single bad write without crashing the recording session.
                return
            }
        }
    }
}

// MARK: - Audio Resampling & Downmix Helper (Real-Time Safe)

/// Pure downmix + optional linear resampling into pre-allocated mono 48kHz buffer.
/// Never allocates heap memory when `scratchCapacity >= outputFrames`.
func downmixAndResampleToMono48k(
    bufferList: UnsafePointer<AudioBufferList>,
    streamFormat: AudioStreamBasicDescription,
    scratch: UnsafeMutablePointer<Float>,
    scratchCapacity: Int
) -> Int {
    let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: bufferList))
    guard !abl.isEmpty else { return 0 }
    let isFloat = (streamFormat.mFormatFlags & kAudioFormatFlagIsFloat) != 0
    let isNonInterleaved = (streamFormat.mFormatFlags & kAudioFormatFlagIsNonInterleaved) != 0
    let channels = max(1, Int(streamFormat.mChannelsPerFrame))
    let srcRate = streamFormat.mSampleRate > 0 ? streamFormat.mSampleRate : kMeetingSampleRate

    let inputFrames: Int
    if isFloat {
        let bytesPerSample = MemoryLayout<Float>.size
        if isNonInterleaved {
            inputFrames = Int(abl[0].mDataByteSize) / bytesPerSample
        } else {
            inputFrames = Int(abl[0].mDataByteSize) / max(1, bytesPerSample * channels)
        }
    } else if streamFormat.mBitsPerChannel == 16 {
        let bytesPerSample = MemoryLayout<Int16>.size
        if isNonInterleaved {
            inputFrames = Int(abl[0].mDataByteSize) / bytesPerSample
        } else {
            inputFrames = Int(abl[0].mDataByteSize) / max(1, bytesPerSample * channels)
        }
    } else {
        return 0
    }
    guard inputFrames > 0 else { return 0 }

    func sampleMono(at idx: Int) -> Float {
        if isFloat {
            if isNonInterleaved {
                var sum: Float = 0
                let activeCh = min(channels, abl.count)
                for ch in 0..<activeCh {
                    if let data = abl[ch].mData?.assumingMemoryBound(to: Float.self) {
                        sum += data[idx]
                    }
                }
                return sum / Float(max(1, activeCh))
            } else if let data = abl[0].mData?.assumingMemoryBound(to: Float.self) {
                var sum: Float = 0
                let base = idx * channels
                for ch in 0..<channels { sum += data[base + ch] }
                return sum / Float(channels)
            }
        } else {
            let inv: Float = 1.0 / 32768.0
            if isNonInterleaved {
                var sum: Float = 0
                let activeCh = min(channels, abl.count)
                for ch in 0..<activeCh {
                    if let data = abl[ch].mData?.assumingMemoryBound(to: Int16.self) {
                        sum += Float(data[idx]) * inv
                    }
                }
                return sum / Float(max(1, activeCh))
            } else if let data = abl[0].mData?.assumingMemoryBound(to: Int16.self) {
                var sum: Float = 0
                let base = idx * channels
                for ch in 0..<channels { sum += Float(data[base + ch]) * inv }
                return sum / Float(channels)
            }
        }
        return 0
    }

    if abs(srcRate - kMeetingSampleRate) < 1.0 {
        let outFrames = min(inputFrames, scratchCapacity)
        for i in 0..<outFrames {
            scratch[i] = sampleMono(at: i)
        }
        return outFrames
    }

    let ratio = srcRate / kMeetingSampleRate
    let outFrames = min(Int(Double(inputFrames) / ratio), scratchCapacity)
    guard outFrames > 0 else { return 0 }
    for outIdx in 0..<outFrames {
        let pos = Double(outIdx) * ratio
        let i0 = min(inputFrames - 1, Int(pos))
        let i1 = min(inputFrames - 1, i0 + 1)
        let frac = Float(pos - Double(i0))
        let s0 = sampleMono(at: i0)
        let s1 = sampleMono(at: i1)
        scratch[outIdx] = s0 + (s1 - s0) * frac
    }
    return outFrames
}

// MARK: - CoreAudio Process Tap System Audio Sink (macOS 14.2+)

struct AudioCapturePolicyConfig {
    let defaultExcluded: Bool
    let excludedBundleIDs: Set<String>
    let allowedBundleIDs: Set<String>
    let excludedPIDs: Set<pid_t>
}

/// Evaluates whether a CoreAudio process object belongs in the tap's process list:
/// - In blacklist mode (`defaultExcluded == false`), returns true for processes to EXCLUDE.
/// - In whitelist mode (`defaultExcluded == true`), returns true for processes to INCLUDE.
func shouldSelectProcessForTap(bundleID: String?, pid: pid_t, policy: AudioCapturePolicyConfig) -> Bool {
    if policy.excludedPIDs.contains(pid) {
        return !policy.defaultExcluded
    }
    if policy.defaultExcluded {
        guard let bundleID, !bundleID.isEmpty else { return false }
        return policy.allowedBundleIDs.contains(bundleID) && !policy.excludedBundleIDs.contains(bundleID)
    }
    if let bundleID, policy.excludedBundleIDs.contains(bundleID) {
        return true
    }
    return false
}

/// Distinguishes permission/TCC denials from unrelated CoreAudio hardware or daemon errors.
func isLikelySystemAudioPermissionError(_ status: OSStatus) -> Bool {
    switch status {
    case kAudioHardwareIllegalOperationError,
         OSStatus(EPERM),
         OSStatus(EACCES):
        return true
    default:
        return false
    }
}

@available(macOS 14.2, *)
func allCoreAudioProcessObjectIDs() -> [AudioObjectID] {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyProcessObjectList,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr, size > 0 else {
        return []
    }
    let count = Int(size) / MemoryLayout<AudioObjectID>.size
    var processIDs = [AudioObjectID](repeating: kAudioObjectUnknown, count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &processIDs) == noErr else {
        return []
    }
    return processIDs
}

@available(macOS 14.2, *)
private func resolveCoreAudioTapProcessObjects(policy: AudioCapturePolicyConfig) -> [AudioObjectID] {
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyProcessObjectList,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    var size: UInt32 = 0
    guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size) == noErr, size > 0 else {
        return []
    }
    let count = Int(size) / MemoryLayout<AudioObjectID>.size
    var processIDs = [AudioObjectID](repeating: kAudioObjectUnknown, count: count)
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &processIDs) == noErr else {
        return []
    }

    var selected: [AudioObjectID] = []
    for objID in processIDs {
        var pid: pid_t = 0
        var pidSize = UInt32(MemoryLayout<pid_t>.size)
        var pidAddr = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyPID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        _ = AudioObjectGetPropertyData(objID, &pidAddr, 0, nil, &pidSize, &pid)

        var bidRef: Unmanaged<CFString>?
        var bidSize = UInt32(MemoryLayout<Unmanaged<CFString>?>.size)
        var bidAddr = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyBundleID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var bundleID: String?
        if AudioObjectGetPropertyData(objID, &bidAddr, 0, nil, &bidSize, &bidRef) == noErr {
            bundleID = bidRef?.takeRetainedValue() as String?
        }

        if shouldSelectProcessForTap(bundleID: bundleID, pid: pid, policy: policy) {
            selected.append(objID)
        }
    }
    return selected
}

@available(macOS 14.2, *)
private func buildTapDescription(policy: AudioCapturePolicyConfig, processes: [AudioObjectID], existingUUID: UUID? = nil) -> CATapDescription {
    let tapDesc: CATapDescription
    if policy.defaultExcluded {
        tapDesc = CATapDescription(stereoMixdownOfProcesses: processes)
    } else {
        tapDesc = CATapDescription(stereoGlobalTapButExcludeProcesses: processes)
    }
    tapDesc.name = "Mote Meeting System Audio Tap"
    if let existingUUID {
        tapDesc.uuid = existingUUID
    }
    tapDesc.isPrivate = true
    tapDesc.muteBehavior = .unmuted
    if #available(macOS 26.0, *) {
        let bundleIDs = policy.defaultExcluded ? Array(policy.allowedBundleIDs).sorted() : Array(policy.excludedBundleIDs).sorted()
        let setBundleIDsSelector = NSSelectorFromString("setBundleIDs:")
        if !bundleIDs.isEmpty, tapDesc.responds(to: setBundleIDsSelector) {
            tapDesc.setValue(bundleIDs, forKey: "bundleIDs")
        }
    }
    return tapDesc
}

@available(macOS 14.2, *)
private final class CoreAudioProcessTapSink {
    private let ringBuffer: AudioRingBuffer
    private let policy: AudioCapturePolicyConfig
    private let ioScratch: UnsafeMutablePointer<Float>
    private let ioScratchCapacity: Int = 16_384
    private let tapUpdateLock = NSLock()
    private let tapUUID: UUID
    private var tapID: AudioObjectID = kAudioObjectUnknown
    private var aggregateDeviceID: AudioObjectID = kAudioObjectUnknown
    private var ioProcID: AudioDeviceIOProcID?
    private var processListListenerBlock: AudioObjectPropertyListenerBlock?
    private let processListenerQueue = DispatchQueue(label: "mote.meeting.tap.processes", qos: .utility)
    private var streamFormat = AudioStreamBasicDescription()
    private var running = false

    init(ringBuffer: AudioRingBuffer, policy: AudioCapturePolicyConfig) throws {
        self.ringBuffer = ringBuffer
        self.policy = policy
        self.ioScratch = UnsafeMutablePointer<Float>.allocate(capacity: ioScratchCapacity)
        self.ioScratch.initialize(repeating: 0, count: ioScratchCapacity)

        let initialProcesses = resolveCoreAudioTapProcessObjects(policy: policy)
        let tapDesc = buildTapDescription(policy: policy, processes: initialProcesses)
        self.tapUUID = tapDesc.uuid

        var createdTapID: AudioObjectID = kAudioObjectUnknown
        let tapStatus = AudioHardwareCreateProcessTap(tapDesc, &createdTapID)
        guard tapStatus == noErr, createdTapID != kAudioObjectUnknown else {
            // Note: all stored properties are initialized, so `deinit` will free `ioScratch`.
            let permissionErr = isLikelySystemAudioPermissionError(tapStatus)
            var userInfo: [String: Any] = [
                NSLocalizedDescriptionKey: permissionErr
                    ? "系统音频捕获权限未授予或不可用"
                    : "无法创建系统音频捕获设备（OSStatus \(tapStatus)）",
                "osStatus": Int(tapStatus),
            ]
            if permissionErr {
                userInfo["code"] = "system_audio_permission_required"
            }
            throw NSError(domain: "Mote", code: 40, userInfo: userInfo)
        }
        self.tapID = createdTapID

        // Query tap's stream format so IOProc converts cleanly regardless of hardware rate.
        var fmtAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var fmtSize = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        let fmtStatus = AudioObjectGetPropertyData(createdTapID, &fmtAddr, 0, nil, &fmtSize, &streamFormat)
        if fmtStatus != noErr || streamFormat.mSampleRate <= 0 {
            streamFormat.mSampleRate = kMeetingSampleRate
            streamFormat.mChannelsPerFrame = 2
            streamFormat.mBitsPerChannel = 32
            streamFormat.mFormatFlags = kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked
        }

        let aggUID = "dev.mote.meeting.tap.\(UUID().uuidString)"
        let aggDesc: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Mote Meeting Tap Aggregate",
            kAudioAggregateDeviceUIDKey: aggUID,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceTapAutoStartKey: true,
            kAudioAggregateDeviceTapListKey: [[
                kAudioSubTapUIDKey: tapDesc.uuid.uuidString,
                kAudioSubTapDriftCompensationKey: true,
            ]],
        ]
        var createdAggID: AudioObjectID = kAudioObjectUnknown
        let aggStatus = AudioHardwareCreateAggregateDevice(aggDesc as CFDictionary, &createdAggID)
        guard aggStatus == noErr, createdAggID != kAudioObjectUnknown else {
            // Note: `deinit` calls `stop()` (destroying `tapID`) and frees `ioScratch`.
            throw NSError(domain: "Mote", code: 41, userInfo: [
                NSLocalizedDescriptionKey: "无法创建系统音频聚合设备（OSStatus \(aggStatus)）",
                "osStatus": Int(aggStatus),
            ])
        }
        self.aggregateDeviceID = createdAggID
    }

    private func refreshTapProcessList() {
        tapUpdateLock.lock()
        let activeTapID = tapID
        let activeRunning = running
        tapUpdateLock.unlock()
        guard activeRunning, activeTapID != kAudioObjectUnknown else { return }

        let processes = resolveCoreAudioTapProcessObjects(policy: policy)
        let updatedDesc = buildTapDescription(policy: policy, processes: processes, existingUUID: tapUUID)
        var descAddr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyDescription,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var descRef = Unmanaged.passUnretained(updatedDesc)
        tapUpdateLock.lock()
        if running && tapID == activeTapID && tapID != kAudioObjectUnknown {
            _ = AudioObjectSetPropertyData(
                activeTapID,
                &descAddr,
                0,
                nil,
                UInt32(MemoryLayout<Unmanaged<CATapDescription>>.size),
                &descRef
            )
        }
        tapUpdateLock.unlock()
    }

    func start() throws {
        tapUpdateLock.lock()
        if running { tapUpdateLock.unlock(); return }
        tapUpdateLock.unlock()

        let ring = self.ringBuffer
        let scratch = self.ioScratch
        let cap = self.ioScratchCapacity
        let fmt = self.streamFormat

        var procID: AudioDeviceIOProcID?
        let createStatus = AudioDeviceCreateIOProcIDWithBlock(&procID, aggregateDeviceID, nil) { _, inInputData, _, _, _ in
            let hostNs = DispatchTime.now().uptimeNanoseconds
            let frames = downmixAndResampleToMono48k(bufferList: inInputData, streamFormat: fmt, scratch: scratch, scratchCapacity: cap)
            if frames > 0 {
                ring.pushRealtime(scratch, frameCount: frames, hostTimeNs: hostNs)
            }
        }
        guard createStatus == noErr, let procID else {
            throw NSError(domain: "Mote", code: 42, userInfo: [
                NSLocalizedDescriptionKey: "无法注册系统音频处理回调（OSStatus \(createStatus)）",
                "osStatus": Int(createStatus),
            ])
        }
        self.ioProcID = procID
        let startStatus = AudioDeviceStart(aggregateDeviceID, procID)
        guard startStatus == noErr else {
            _ = AudioDeviceDestroyIOProcID(aggregateDeviceID, procID)
            self.ioProcID = nil
            let permissionErr = isLikelySystemAudioPermissionError(startStatus)
            var userInfo: [String: Any] = [
                NSLocalizedDescriptionKey: permissionErr
                    ? "系统音频捕获未启动，请检查系统音频权限"
                    : "系统音频捕获设备启动失败（OSStatus \(startStatus)）",
                "osStatus": Int(startStatus),
            ]
            if permissionErr {
                userInfo["code"] = "system_audio_permission_required"
            }
            throw NSError(domain: "Mote", code: 43, userInfo: userInfo)
        }

        tapUpdateLock.lock()
        running = true
        tapUpdateLock.unlock()

        // Dynamically refresh tap process exclusions whenever audio processes start or stop mid-meeting.
        var procListAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let listener: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            self?.refreshTapProcessList()
        }
        if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &procListAddr, processListenerQueue, listener) == noErr {
            processListListenerBlock = listener
            // Run one immediate refresh to catch any process that registered between init() and start().
            processListenerQueue.async { [weak self] in self?.refreshTapProcessList() }
        }
    }

    func stop() {
        if let listener = processListListenerBlock {
            var procListAddr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyProcessObjectList,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            _ = AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &procListAddr, processListenerQueue, listener)
            processListListenerBlock = nil
        }
        tapUpdateLock.lock()
        let wasRunning = running
        running = false
        let procID = ioProcID
        ioProcID = nil
        let aggID = aggregateDeviceID
        aggregateDeviceID = kAudioObjectUnknown
        let activeTapID = tapID
        tapID = kAudioObjectUnknown
        tapUpdateLock.unlock()

        if wasRunning, let procID, aggID != kAudioObjectUnknown {
            _ = AudioDeviceStop(aggID, procID)
            _ = AudioDeviceDestroyIOProcID(aggID, procID)
        }
        if aggID != kAudioObjectUnknown {
            _ = AudioHardwareDestroyAggregateDevice(aggID)
        }
        if activeTapID != kAudioObjectUnknown {
            _ = AudioHardwareDestroyProcessTap(activeTapID)
        }
    }

    deinit {
        stop()
        ioScratch.deallocate()
    }
}

// MARK: - ScreenCaptureKit Audio Fallback (macOS 13.3–14.1)

private final class SCKSystemAudioSink: NSObject, SCStreamOutput {
    private let ringBuffer: AudioRingBuffer
    private let ioScratch: UnsafeMutablePointer<Float>
    private let ioScratchCapacity: Int = 16_384
    private var stream: SCStream?

    init(ringBuffer: AudioRingBuffer) {
        self.ringBuffer = ringBuffer
        self.ioScratch = UnsafeMutablePointer<Float>.allocate(capacity: ioScratchCapacity)
        self.ioScratch.initialize(repeating: 0, count: ioScratchCapacity)
        super.init()
    }

    deinit {
        stop()
        ioScratch.deallocate()
    }

    func start(policy: AudioCapturePolicyConfig) throws {
        guard CGPreflightScreenCaptureAccess() else {
            throw NSError(domain: "Mote", code: 27, userInfo: [
                NSLocalizedDescriptionKey: "系统音频权限未授予",
                "code": "system_audio_permission_required",
            ])
        }
        let sem = DispatchSemaphore(value: 0)
        var shareable: SCShareableContent?
        SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: false) { value, _ in
            shareable = value
            sem.signal()
        }
        sem.wait()
        guard let content = shareable, let display = content.displays.first else {
            throw NSError(domain: "Mote", code: 30, userInfo: [NSLocalizedDescriptionKey: "系统音频不可用"])
        }
        // Honor the exact same effective audio policy (blacklist OR defaultExcluded whitelist) + parent Electron PID.
        let excludedApps = content.applications.filter { app in
            if policy.excludedPIDs.contains(app.processID) { return true }
            let bid = app.bundleIdentifier
            if policy.defaultExcluded {
                return !policy.allowedBundleIDs.contains(bid) || policy.excludedBundleIDs.contains(bid)
            }
            return policy.excludedBundleIDs.contains(bid)
        }
        let filter = SCContentFilter(display: display, excludingApplications: excludedApps, exceptingWindows: [])
        let config = SCStreamConfiguration()
        config.capturesAudio = true
        config.excludesCurrentProcessAudio = true
        config.sampleRate = Int(kMeetingSampleRate)
        config.channelCount = 2
        config.width = 16
        config.height = 16

        let candidate = SCStream(filter: filter, configuration: config, delegate: nil)
        let queue = DispatchQueue(label: "mote.meeting.sck.audio", qos: .userInteractive)
        try candidate.addStreamOutput(self, type: .audio, sampleHandlerQueue: queue)
        let startSem = DispatchSemaphore(value: 0)
        var startErr: Error?
        candidate.startCapture { err in startErr = err; startSem.signal() }
        startSem.wait()
        if let startErr { throw startErr }
        self.stream = candidate
    }

    func stop() {
        guard let active = stream else { return }
        stream = nil
        let sem = DispatchSemaphore(value: 0)
        active.stopCapture { _ in sem.signal() }
        sem.wait()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio, sampleBuffer.isValid, sampleBuffer.numSamples > 0,
              let fmtDesc = CMSampleBufferGetFormatDescription(sampleBuffer),
              let asbdPtr = CMAudioFormatDescriptionGetStreamBasicDescription(fmtDesc) else { return }
        let hostNs = DispatchTime.now().uptimeNanoseconds
        try? sampleBuffer.withAudioBufferList { list, _ in
            let frames = downmixAndResampleToMono48k(
                bufferList: list.unsafePointer,
                streamFormat: asbdPtr.pointee,
                scratch: ioScratch,
                scratchCapacity: ioScratchCapacity
            )
            if frames > 0 {
                ringBuffer.pushRealtime(ioScratch, frameCount: frames, hostTimeNs: hostNs)
            }
        }
    }
}

// MARK: - Microphone Sink with Device-Change Recovery

private final class MeetingMicrophoneSink {
    private let ringBuffer: AudioRingBuffer
    private let targetFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: kMeetingSampleRate, channels: 1, interleaved: false)!
    private var engine = AVAudioEngine()
    private var configObserver: NSObjectProtocol?
    private let controlLock = NSLock()
    private var started = false
    private var stopped = false

    init(ringBuffer: AudioRingBuffer) throws {
        self.ringBuffer = ringBuffer
        let format = engine.inputNode.inputFormat(forBus: 0)
        guard format.sampleRate > 0, format.channelCount > 0 else {
            throw NSError(domain: "Mote", code: 20, userInfo: [NSLocalizedDescriptionKey: "麦克风不可用"])
        }
    }

    func start() throws {
        controlLock.lock()
        defer { controlLock.unlock() }
        guard !started && !stopped else { return }
        try installTapAndStartLocked()
        started = true
        configObserver = NotificationCenter.default.addObserver(
            forName: .AVAudioEngineConfigurationChange,
            object: engine,
            queue: nil
        ) { [weak self] _ in
            self?.handleConfigurationChange()
        }
    }

    private func installTapAndStartLocked() throws {
        let input = engine.inputNode
        let hwFormat = input.inputFormat(forBus: 0)
        guard hwFormat.sampleRate > 0, hwFormat.channelCount > 0 else {
            throw NSError(domain: "Mote", code: 20, userInfo: [NSLocalizedDescriptionKey: "麦克风不可用"])
        }
        let converter = AVAudioConverter(from: hwFormat, to: targetFormat)
        let ring = self.ringBuffer
        let target = self.targetFormat
        input.removeTap(onBus: 0)
        input.installTap(onBus: 0, bufferSize: 2048, format: hwFormat) { buffer, _ in
            let hostNs = DispatchTime.now().uptimeNanoseconds
            if hwFormat.sampleRate == target.sampleRate && hwFormat.channelCount == 1 && hwFormat.commonFormat == .pcmFormatFloat32,
               let ch = buffer.floatChannelData?[0] {
                ring.pushRealtime(ch, frameCount: Int(buffer.frameLength), hostTimeNs: hostNs)
                return
            }
            guard let converter else { return }
            let ratio = target.sampleRate / max(1, hwFormat.sampleRate)
            let capacity = AVAudioFrameCount(Double(buffer.frameLength) * ratio) + 64
            guard let converted = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: capacity) else { return }
            var supplied = false
            var convErr: NSError?
            converter.convert(to: converted, error: &convErr) { _, outStatus in
                if supplied { outStatus.pointee = .noDataNow; return nil }
                supplied = true; outStatus.pointee = .haveData; return buffer
            }
            if convErr == nil, converted.frameLength > 0, let ch = converted.floatChannelData?[0] {
                ring.pushRealtime(ch, frameCount: Int(converted.frameLength), hostTimeNs: hostNs)
            }
        }
        engine.prepare()
        try engine.start()
    }

    private func handleConfigurationChange() {
        controlLock.lock()
        guard started && !stopped else { controlLock.unlock(); return }
        engine.stop()
        engine.inputNode.removeTap(onBus: 0)
        engine.reset()
        let recovered = (try? installTapAndStartLocked()) != nil
        controlLock.unlock()
        if !recovered {
            // Bluetooth/AirPods profile transitions can briefly report sampleRate == 0; retry once after settling.
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.25) { [weak self] in
                guard let self else { return }
                self.controlLock.lock()
                defer { self.controlLock.unlock() }
                guard self.started && !self.stopped else { return }
                self.engine.stop()
                self.engine.inputNode.removeTap(onBus: 0)
                self.engine.reset()
                try? self.installTapAndStartLocked()
            }
        }
    }

    func stop() {
        controlLock.lock()
        defer { controlLock.unlock() }
        stopped = true
        if let obs = configObserver {
            NotificationCenter.default.removeObserver(obs)
            configObserver = nil
        }
        if started {
            engine.stop()
            engine.inputNode.removeTap(onBus: 0)
            started = false
        }
    }
}

// MARK: - Dual-Track Mono AAC M4A Assembly (Clean Stop & Crash Recovery)

struct MeetingAssemblyResult {
    let durationMs: Int
    let microphone: Bool
    let systemAudio: Bool
    let trackLayout: String
    let recoveredSegments: Int
    let skippedSegments: Int
}

private let validSegmentFilenameRegex = try! NSRegularExpression(pattern: "^(mic|sys)-\\d{4}\\.caf$")

func isSafeSegmentFileName(_ name: String) -> Bool {
    guard URL(fileURLWithPath: name).lastPathComponent == name else { return false }
    let range = NSRange(name.startIndex..<name.endIndex, in: name)
    return validSegmentFilenameRegex.firstMatch(in: name, options: [], range: range) != nil
}

private func makeMonoFloatSampleBuffer(samples: UnsafePointer<Float>, frameCount: Int, ptsFrames: Int64) -> CMSampleBuffer? {
    guard frameCount > 0 else { return nil }
    var asbd = AudioStreamBasicDescription(
        mSampleRate: kMeetingSampleRate,
        mFormatID: kAudioFormatLinearPCM,
        mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
        mBytesPerPacket: 4,
        mFramesPerPacket: 1,
        mBytesPerFrame: 4,
        mChannelsPerFrame: 1,
        mBitsPerChannel: 32,
        mReserved: 0
    )
    var fmtDesc: CMAudioFormatDescription?
    guard CMAudioFormatDescriptionCreate(
        allocator: kCFAllocatorDefault, asbd: &asbd, layoutSize: 0, layout: nil,
        magicCookieSize: 0, magicCookie: nil, extensions: nil, formatDescriptionOut: &fmtDesc
    ) == noErr, let fmtDesc else { return nil }

    let byteSize = frameCount * MemoryLayout<Float>.size
    var blockBuf: CMBlockBuffer?
    guard CMBlockBufferCreateWithMemoryBlock(
        allocator: kCFAllocatorDefault, memoryBlock: nil, blockLength: byteSize,
        blockAllocator: kCFAllocatorDefault, customBlockSource: nil,
        offsetToData: 0, dataLength: byteSize, flags: 0, blockBufferOut: &blockBuf
    ) == noErr, let blockBuf else { return nil }
    guard CMBlockBufferReplaceDataBytes(with: samples, blockBuffer: blockBuf, offsetIntoDestination: 0, dataLength: byteSize) == noErr else { return nil }

    var timing = CMSampleTimingInfo(
        duration: CMTime(value: 1, timescale: CMTimeScale(kMeetingSampleRate)),
        presentationTimeStamp: CMTime(value: ptsFrames, timescale: CMTimeScale(kMeetingSampleRate)),
        decodeTimeStamp: .invalid
    )
    var sampleBuf: CMSampleBuffer?
    guard CMSampleBufferCreate(
        allocator: kCFAllocatorDefault, dataBuffer: blockBuf, dataReady: true,
        makeDataReadyCallback: nil, refcon: nil, formatDescription: fmtDesc,
        sampleCount: frameCount, sampleTimingEntryCount: 1, sampleTimingArray: &timing,
        sampleSizeEntryCount: 0, sampleSizeArray: nil, sampleBufferOut: &sampleBuf
    ) == noErr else { return nil }
    return sampleBuf
}

private func collectTrackSegmentURLs(directory: URL, manifest: MeetingSegmentManifest?, track: String, prefix: String) -> [URL] {
    var orderedNames: [String] = []
    var seen = Set<String>()
    if let manifest {
        let entries = manifest.segments
            .filter { $0.track == track && isSafeSegmentFileName($0.file) }
            .sorted { $0.index < $1.index }
        for entry in entries where seen.insert(entry.file).inserted {
            orderedNames.append(entry.file)
        }
    }
    // Also discover any trailing on-disk segments written after the last manifest flush (e.g., mid-segment crash).
    let diskNames = ((try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? [])
        .filter { $0.hasPrefix("\(prefix)-") && isSafeSegmentFileName($0) }
        .sorted()
    for name in diskNames where seen.insert(name).inserted {
        orderedNames.append(name)
    }
    return orderedNames.map { directory.appendingPathComponent($0) }
}

private func probeReadableSegments(_ urls: [URL]) -> (readable: [URL], skipped: Int) {
    var readable: [URL] = []
    var skipped = 0
    for url in urls {
        guard FileManager.default.fileExists(atPath: url.path) else { skipped += 1; continue }
        do {
            let file = try AVAudioFile(forReading: url)
            if file.length > 0 {
                readable.append(url)
            } else {
                skipped += 1
            }
        } catch {
            skipped += 1
        }
    }
    return (readable, skipped)
}

/// Assembles segmented ALAC `.caf` files into a single `.m4a` archive with independent mono
/// 48kHz AAC tracks and explicit Mote container metadata provenance (`dual_mono_aac` or `single_mono_aac`).
func assembleDualTrackM4A(directory: URL, outputURL: URL, manifest: MeetingSegmentManifest?) throws -> MeetingAssemblyResult {
    let micProbe = probeReadableSegments(collectTrackSegmentURLs(directory: directory, manifest: manifest, track: "mic", prefix: "mic"))
    let sysProbe = probeReadableSegments(collectTrackSegmentURLs(directory: directory, manifest: manifest, track: "system", prefix: "sys"))
    let hasMic = !micProbe.readable.isEmpty
    let hasSys = !sysProbe.readable.isEmpty
    guard hasMic || hasSys else {
        throw NSError(domain: "Mote", code: 22, userInfo: [NSLocalizedDescriptionKey: "没有可保存的音频"])
    }

    let tmpOut = directory.appendingPathComponent(".\(outputURL.lastPathComponent).\(UUID().uuidString).m4a")
    try? FileManager.default.removeItem(at: tmpOut)
    let writer = try AVAssetWriter(outputURL: tmpOut, fileType: .m4a)

    let aacSettings: [String: Any] = [
        AVFormatIDKey: kAudioFormatMPEG4AAC,
        AVSampleRateKey: kMeetingSampleRate,
        AVNumberOfChannelsKey: 1,
        AVEncoderBitRateKey: 64_000,
    ]
    let commentValue: String = (hasMic && hasSys)
        ? "mote:dual_mono_aac:track0=microphone,track1=system"
        : (hasMic ? "mote:single_mono_aac:track0=microphone" : "mote:single_mono_aac:track0=system")
    let tracksTag = (hasMic && hasSys) ? "microphone,system" : (hasMic ? "microphone" : "system")
    let backendTag = manifest?.audioBackend
    let encoderValue: String = backendTag.map { "mote-meeting-v2:tracks=\(tracksTag);backend=\($0)" }
        ?? "mote-meeting-v2:tracks=\(tracksTag)"

    let encoderMeta = AVMutableMetadataItem()
    encoderMeta.keySpace = .iTunes
    encoderMeta.key = AVMetadataKey.iTunesMetadataKeyEncodingTool as NSString
    encoderMeta.value = encoderValue as NSString
    let commentMeta = AVMutableMetadataItem()
    commentMeta.keySpace = .iTunes
    commentMeta.key = AVMetadataKey.iTunesMetadataKeyUserComment as NSString
    commentMeta.value = commentValue as NSString
    let artistMeta = AVMutableMetadataItem()
    artistMeta.keySpace = .iTunes
    artistMeta.key = AVMetadataKey.iTunesMetadataKeyArtist as NSString
    artistMeta.value = "mote-meeting-v2" as NSString
    writer.metadata = [encoderMeta, commentMeta, artistMeta]

    var micInput: AVAssetWriterInput?
    var sysInput: AVAssetWriterInput?
    if hasMic {
        let input = AVAssetWriterInput(mediaType: .audio, outputSettings: aacSettings)
        input.expectsMediaDataInRealTime = false
        writer.add(input)
        micInput = input
    }
    if hasSys {
        let input = AVAssetWriterInput(mediaType: .audio, outputSettings: aacSettings)
        input.expectsMediaDataInRealTime = false
        writer.add(input)
        sysInput = input
    }

    guard writer.startWriting() else {
        try? FileManager.default.removeItem(at: tmpOut)
        throw writer.error ?? NSError(domain: "Mote", code: 23, userInfo: [NSLocalizedDescriptionKey: "无法生成会议音频"])
    }
    writer.startSession(atSourceTime: .zero)

    let targetFmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: kMeetingSampleRate, channels: 1, interleaved: false)!

    func feedTrack(urls: [URL], input: AVAssetWriterInput) -> Int64 {
        var ptsFrames: Int64 = 0
        let chunkFrames: AVAudioFrameCount = 8192
        for url in urls {
            guard let audioFile = try? AVAudioFile(forReading: url) else { continue }
            let srcFmt = audioFile.processingFormat
            let converter = (srcFmt.sampleRate == targetFmt.sampleRate && srcFmt.channelCount == 1 && srcFmt.commonFormat == .pcmFormatFloat32)
                ? nil : AVAudioConverter(from: srcFmt, to: targetFmt)
            while audioFile.framePosition < audioFile.length {
                guard let readBuf = AVAudioPCMBuffer(pcmFormat: srcFmt, frameCapacity: chunkFrames) else { break }
                do {
                    try audioFile.read(into: readBuf, frameCount: chunkFrames)
                } catch {
                    break // Recover gracefully from a truncated trailing crash segment.
                }
                if readBuf.frameLength == 0 { break }
                let outBuf: AVAudioPCMBuffer
                if let converter {
                    let cap = AVAudioFrameCount(Double(readBuf.frameLength) * targetFmt.sampleRate / max(1, srcFmt.sampleRate)) + 64
                    guard let conv = AVAudioPCMBuffer(pcmFormat: targetFmt, frameCapacity: cap) else { break }
                    var supplied = false
                    var err: NSError?
                    converter.convert(to: conv, error: &err) { _, status in
                        if supplied { status.pointee = .noDataNow; return nil }
                        supplied = true; status.pointee = .haveData; return readBuf
                    }
                    if err != nil || conv.frameLength == 0 { continue }
                    outBuf = conv
                } else {
                    outBuf = readBuf
                }
                guard let ch = outBuf.floatChannelData?[0] else { continue }
                let frames = Int(outBuf.frameLength)
                guard let sampleBuf = makeMonoFloatSampleBuffer(samples: ch, frameCount: frames, ptsFrames: ptsFrames) else { continue }
                while !input.isReadyForMoreMediaData && writer.status == .writing {
                    Thread.sleep(forTimeInterval: 0.002)
                }
                if writer.status != .writing { break }
                if input.append(sampleBuf) {
                    ptsFrames += Int64(frames)
                }
            }
        }
        input.markAsFinished()
        return ptsFrames
    }

    // Feed both tracks concurrently on dedicated queues so AVAssetWriter interleaves samples cleanly without deadlock.
    let group = DispatchGroup()
    var micFrames: Int64 = 0
    var sysFrames: Int64 = 0
    if let micInput {
        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            micFrames = feedTrack(urls: micProbe.readable, input: micInput)
            group.leave()
        }
    }
    if let sysInput {
        group.enter()
        DispatchQueue.global(qos: .userInitiated).async {
            sysFrames = feedTrack(urls: sysProbe.readable, input: sysInput)
            group.leave()
        }
    }
    group.wait()

    let finishSem = DispatchSemaphore(value: 0)
    writer.finishWriting { finishSem.signal() }
    finishSem.wait()
    guard writer.status == .completed, FileManager.default.fileExists(atPath: tmpOut.path) else {
        try? FileManager.default.removeItem(at: tmpOut)
        throw writer.error ?? NSError(domain: "Mote", code: 24, userInfo: [NSLocalizedDescriptionKey: "会议音频导出失败"])
    }
    let maxFrames = max(micFrames, sysFrames)
    guard maxFrames > 0 else {
        try? FileManager.default.removeItem(at: tmpOut)
        throw NSError(domain: "Mote", code: 22, userInfo: [NSLocalizedDescriptionKey: "没有可保存的音频"])
    }
    if rename(tmpOut.path, outputURL.path) != 0 {
        let code = errno
        try? FileManager.default.removeItem(at: tmpOut)
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(code), userInfo: [NSLocalizedDescriptionKey: "会议音频原子替换失败"])
    }
    fsyncDirectory(directory)
    let durationMs = Int((Double(maxFrames) / kMeetingSampleRate) * 1000.0)
    return MeetingAssemblyResult(
        durationMs: max(1, durationMs),
        microphone: micFrames > 0,
        systemAudio: sysFrames > 0,
        trackLayout: (micFrames > 0 && sysFrames > 0) ? "dual_mono_aac" : "single_mono_aac",
        recoveredSegments: micProbe.readable.count + sysProbe.readable.count,
        skippedSegments: micProbe.skipped + sysProbe.skipped
    )
}

private func cleanupSegments(directory: URL) {
    let names = (try? FileManager.default.contentsOfDirectory(atPath: directory.path)) ?? []
    for name in names where isSafeSegmentFileName(name) {
        try? FileManager.default.removeItem(at: directory.appendingPathComponent(name))
    }
    // Remove manifest last so provenance metadata survives any partial cleanup interruption.
    let manifestURL = directory.appendingPathComponent("segments.json")
    try? FileManager.default.removeItem(at: manifestURL)
}

// MARK: - CoreAudio Default Microphone Activity Query (For Passive Meeting Detection)

private let knownMeetingAppBundleIDs: Set<String> = [
    "us.zoom.xos",
    "com.tencent.meeting",
    "com.electron.lark",
    "com.bytedance.feishu",
    "com.alibaba.DingTalkMac",
    "com.microsoft.teams2",
    "com.microsoft.teams",
    "com.tinyspeck.slackmacgap",
    "com.cisco.webexmeetingsapp",
    "com.apple.FaceTime",
]

func defaultInputAudioDeviceID() -> AudioDeviceID {
    var deviceID = AudioDeviceID(kAudioObjectUnknown)
    var size = UInt32(MemoryLayout<AudioDeviceID>.size)
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioHardwarePropertyDefaultInputDevice,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &addr, 0, nil, &size, &deviceID) == noErr else {
        return AudioDeviceID(kAudioObjectUnknown)
    }
    return deviceID
}

/// Passive microphone-input activity query: NEVER opens the microphone or captures audio.
/// On macOS 14.2+, checks `kAudioProcessPropertyIsRunningInput` across audio processes so
/// output-only playback on duplex devices never reports false microphone activity.
func isDefaultMicrophoneRunning() -> Bool {
    if #available(macOS 14.2, *) {
        var listAddr = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyProcessObjectList,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        if AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &listAddr, 0, nil, &size) == noErr {
            if size == 0 { return false }
            let count = Int(size) / MemoryLayout<AudioObjectID>.size
            var processIDs = [AudioObjectID](repeating: kAudioObjectUnknown, count: count)
            if AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &listAddr, 0, nil, &size, &processIDs) == noErr {
                for objID in processIDs {
                    var runningInput: UInt32 = 0
                    var runSize = UInt32(MemoryLayout<UInt32>.size)
                    var runAddr = AudioObjectPropertyAddress(
                        mSelector: kAudioProcessPropertyIsRunningInput,
                        mScope: kAudioObjectPropertyScopeGlobal,
                        mElement: kAudioObjectPropertyElementMain
                    )
                    if AudioObjectGetPropertyData(objID, &runAddr, 0, nil, &runSize, &runningInput) == noErr, runningInput != 0 {
                        return true
                    }
                }
                return false
            }
        }
    }
    let deviceID = defaultInputAudioDeviceID()
    guard deviceID != kAudioObjectUnknown else { return false }
    var running: UInt32 = 0
    var size = UInt32(MemoryLayout<UInt32>.size)
    var addr = AudioObjectPropertyAddress(
        mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
        mScope: kAudioObjectPropertyScopeGlobal,
        mElement: kAudioObjectPropertyElementMain
    )
    guard AudioObjectGetPropertyData(deviceID, &addr, 0, nil, &size, &running) == noErr else {
        return false
    }
    return running != 0
}

func runningMeetingApplications() -> [[String: Any]] {
    let read = { () -> [[String: Any]] in
        NSWorkspace.shared.runningApplications.compactMap { app in
            guard let bid = app.bundleIdentifier, knownMeetingAppBundleIDs.contains(bid) else { return nil }
            return [
                "appId": bid,
                "appName": app.localizedName ?? bid,
                "pid": Int(app.processIdentifier),
            ]
        }
    }
    return Thread.isMainThread ? read() : DispatchQueue.main.sync(execute: read)
}

func helperAudioActivity() -> [String: Any] {
    [
        "micActive": isDefaultMicrophoneRunning(),
        "meetingApps": runningMeetingApplications(),
    ]
}

// MARK: - Subprocess JSON Entrypoints (`meeting-audio` & `meeting-recover`)

private func meetingEmit(_ value: [String: Any]) throws {
    let data = try JSONSerialization.data(withJSONObject: value, options: [.sortedKeys])
    FileHandle.standardOutput.write(data)
    FileHandle.standardOutput.write(Data("\n".utf8))
}

private func meetingInput() throws -> [String: Any] {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    guard data.count > 0, data.count < 65536, let value = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        throw NSError(domain: "Mote", code: 21, userInfo: [NSLocalizedDescriptionKey: "会议录音输入参数无效"])
    }
    return value
}

private final class DrainStopFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var stopped = false
    func set() {
        lock.lock()
        stopped = true
        lock.unlock()
    }
    func isSet() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return stopped
    }
}

private func meetingRecord(_ input: [String: Any]) throws {
    guard let directory = input["directory"] as? String,
          let output = input["outputFile"] as? String,
          let stopFile = input["stopFile"] as? String,
          let maxDurationMs = (input["maxDurationMs"] as? NSNumber)?.intValue,
          maxDurationMs > 0, maxDurationMs <= 24 * 60 * 60 * 1000 else {
        throw NSError(domain: "Mote", code: 25, userInfo: [NSLocalizedDescriptionKey: "会议录音参数无效"])
    }
    let sessionId = (input["id"] as? String) ?? UUID().uuidString
    let segmentDurationSec = max(5.0, min(600.0, (input["segmentDurationSec"] as? NSNumber)?.doubleValue ?? kDefaultSegmentDurationSec))
    let defaultExcluded = (input["audioDefaultExcluded"] as? Bool) ?? false
    let excludedBundleIDs = Set((input["audioExcludedAppIds"] as? [String]) ?? [])
    let allowedBundleIDs = Set((input["audioAllowedAppIds"] as? [String]) ?? [])
    let preferProcessTap = (input["preferProcessTap"] as? Bool) ?? true

    var excludedPIDs: Set<pid_t> = [getpid()]
    let parent = getppid()
    if parent > 1 { excludedPIDs.insert(parent) }
    let audioPolicy = AudioCapturePolicyConfig(
        defaultExcluded: defaultExcluded,
        excludedBundleIDs: excludedBundleIDs,
        allowedBundleIDs: allowedBundleIDs,
        excludedPIDs: excludedPIDs
    )

    let root = URL(fileURLWithPath: directory, isDirectory: true)
    let outputURL = URL(fileURLWithPath: output)
    guard outputURL.deletingLastPathComponent().standardizedFileURL == root.standardizedFileURL else {
        throw NSError(domain: "Mote", code: 26, userInfo: [NSLocalizedDescriptionKey: "会议音频输出路径无效"])
    }
    try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])

    guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
        throw NSError(domain: "Mote", code: 28, userInfo: [NSLocalizedDescriptionKey: "麦克风权限未授予"])
    }

    let micRing = AudioRingBuffer()
    let sysRing = AudioRingBuffer()

    var warnings: [String] = []
    var audioBackend = "sck"
    var processTapSink: AnyObject?
    var sckSink: SCKSystemAudioSink?

    // Start system audio capture: macOS 14.2+ CoreAudio Process Tap first, SCK fallback on 13.3–14.1.
    if #available(macOS 14.2, *), preferProcessTap {
        let tap = try CoreAudioProcessTapSink(ringBuffer: sysRing, policy: audioPolicy)
        try tap.start()
        processTapSink = tap
        audioBackend = "process_tap"
    } else {
        let sck = SCKSystemAudioSink(ringBuffer: sysRing)
        try sck.start(policy: audioPolicy)
        sckSink = sck
        audioBackend = "sck"
    }

    let micSink: MeetingMicrophoneSink
    do {
        micSink = try MeetingMicrophoneSink(ringBuffer: micRing)
        try micSink.start()
    } catch {
        if #available(macOS 14.2, *), let tap = processTapSink as? CoreAudioProcessTapSink { tap.stop() }
        sckSink?.stop()
        throw NSError(domain: "Mote", code: 31, userInfo: [NSLocalizedDescriptionKey: "麦克风未开始"])
    }

    // Discard any pre-ready buffered frames and capture the session timeline epoch AFTER both
    // hardware capture sinks are live, so authorization/init delays never become leading silence.
    micRing.reset()
    sysRing.reset()
    let sessionStartHostNs = DispatchTime.now().uptimeNanoseconds
    let maxTotalFrames = Int64((Double(maxDurationMs) / 1000.0) * kMeetingSampleRate)

    let manifestStore = SegmentManifestStore(directory: root, sessionId: sessionId, audioBackend: audioBackend)
    let micWriter = SegmentedAudioTrackWriter(directory: root, trackName: "mic", manifestStore: manifestStore, sessionStartHostNs: sessionStartHostNs, segmentDurationSec: segmentDurationSec, maxTotalFrames: maxTotalFrames)
    let sysWriter = SegmentedAudioTrackWriter(directory: root, trackName: "system", manifestStore: manifestStore, sessionStartHostNs: sessionStartHostNs, segmentDurationSec: segmentDurationSec, maxTotalFrames: maxTotalFrames)

    let writerQueue = DispatchQueue(label: "mote.meeting.segment.writer", qos: .utility)
    let stopFlag = DrainStopFlag()
    let drainDone = DispatchSemaphore(value: 0)

    writerQueue.async {
        var micScratch = [Float](repeating: 0, count: 16_384)
        var sysScratch = [Float](repeating: 0, count: 16_384)
        while true {
            let m = micRing.drain(into: &micScratch)
            if m.frameCount > 0 {
                micWriter.append(samples: micScratch, frameCount: m.frameCount, arrivalHostNs: m.hostTimeNs)
            }
            let s = sysRing.drain(into: &sysScratch)
            if s.frameCount > 0 {
                sysWriter.append(samples: sysScratch, frameCount: s.frameCount, arrivalHostNs: s.hostTimeNs)
            }
            if stopFlag.isSet() && m.frameCount == 0 && s.frameCount == 0 {
                break
            }
            Thread.sleep(forTimeInterval: 0.04)
        }
        micWriter.finish()
        sysWriter.finish()
        drainDone.signal()
    }

    try meetingEmit([
        "status": "recording",
        "microphone": true,
        "systemAudio": true,
        "audioBackend": audioBackend,
        "warnings": warnings,
    ])

    let started = Date()
    while Date().timeIntervalSince(started) * 1000 < Double(maxDurationMs) {
        if FileManager.default.fileExists(atPath: stopFile) { break }
        if getppid() == 1 { break }
        Thread.sleep(forTimeInterval: 0.2)
    }

    micSink.stop()
    if #available(macOS 14.2, *), let tap = processTapSink as? CoreAudioProcessTapSink { tap.stop() }
    sckSink?.stop()

    stopFlag.set()
    drainDone.wait()

    let manifestData = try? Data(contentsOf: root.appendingPathComponent("segments.json"))
    let manifest = manifestData.flatMap { try? JSONDecoder().decode(MeetingSegmentManifest.self, from: $0) }

    if !sysWriter.wroteNonSilentOrRealAudio { warnings.append("系统音频没有可保存的声音。") }
    if !micWriter.wroteNonSilentOrRealAudio { warnings.append("麦克风没有可保存的声音。") }

    let assembled = try assembleDualTrackM4A(directory: root, outputURL: outputURL, manifest: manifest)
    cleanupSegments(directory: root)
    try? FileManager.default.removeItem(at: URL(fileURLWithPath: stopFile))

    try meetingEmit([
        "status": "recorded",
        "file": outputURL.path,
        "durationMs": assembled.durationMs,
        "microphone": assembled.microphone,
        "systemAudio": assembled.systemAudio,
        "audioBackend": audioBackend,
        "trackLayout": assembled.trackLayout,
        "warnings": warnings,
    ])
}

/// Parses exact Mote v2 track provenance from container iTunes comment metadata.
/// Returns nil if metadata is absent or inconsistent with the observed audio track count (fail-closed).
func parseMoteMeetingCommentMetadata(_ comment: String?, audioTrackCount: Int) -> (microphone: Bool, systemAudio: Bool, trackLayout: String)? {
    guard let trimmed = comment?.trimmingCharacters(in: .whitespacesAndNewlines) else { return nil }
    if trimmed == "mote:dual_mono_aac:track0=microphone,track1=system", audioTrackCount == 2 {
        return (true, true, "dual_mono_aac")
    }
    if trimmed == "mote:single_mono_aac:track0=microphone", audioTrackCount == 1 {
        return (true, false, "single_mono_aac")
    }
    if trimmed == "mote:single_mono_aac:track0=system", audioTrackCount == 1 {
        return (false, true, "single_mono_aac")
    }
    return nil
}

func parseMoteMeetingBackendFromEncoder(_ encoder: String?) -> String? {
    guard let encoder, encoder.hasPrefix("mote-meeting-v2:") else { return nil }
    for part in encoder.split(separator: ";") {
        if part.hasPrefix("backend=") {
            let value = String(part.dropFirst("backend=".count))
            if value == "process_tap" || value == "sck" { return value }
        }
    }
    return nil
}

private func inspectFinalizedMeetingM4A(outputURL: URL) -> (durationMs: Int, microphone: Bool, systemAudio: Bool, trackLayout: String, audioBackend: String?)? {
    guard FileManager.default.fileExists(atPath: outputURL.path),
          let attrs = try? FileManager.default.attributesOfItem(atPath: outputURL.path),
          let fileSize = (attrs[.size] as? NSNumber)?.int64Value, fileSize > 0 else {
        return nil
    }
    let asset = AVURLAsset(url: outputURL)
    let sem = DispatchSemaphore(value: 0)
    var audioTrackCount = 0
    var durationSec = 0.0
    var commentText: String?
    var encoderText: String?
    Task {
        let tracks = (try? await asset.loadTracks(withMediaType: .audio)) ?? []
        let dur = (try? await asset.load(.duration)) ?? .zero
        let metadata = (try? await asset.load(.metadata)) ?? []
        for item in metadata {
            if item.identifier == .iTunesMetadataUserComment {
                commentText = try? await item.load(.stringValue)
            } else if item.identifier == .iTunesMetadataEncodingTool {
                encoderText = try? await item.load(.stringValue)
            }
        }
        audioTrackCount = tracks.count
        durationSec = dur.seconds.isFinite ? max(0.0, dur.seconds) : 0.0
        sem.signal()
    }
    sem.wait()
    guard audioTrackCount > 0, durationSec > 0,
          let parsed = parseMoteMeetingCommentMetadata(commentText, audioTrackCount: audioTrackCount) else {
        return nil
    }
    return (
        max(1, Int(durationSec * 1000.0)),
        parsed.microphone,
        parsed.systemAudio,
        parsed.trackLayout,
        parseMoteMeetingBackendFromEncoder(encoderText)
    )
}

private func meetingRecover(_ input: [String: Any]) throws {
    guard let directory = input["directory"] as? String,
          let output = input["outputFile"] as? String else {
        throw NSError(domain: "Mote", code: 25, userInfo: [NSLocalizedDescriptionKey: "会议恢复参数无效"])
    }
    let root = URL(fileURLWithPath: directory, isDirectory: true)
    let outputURL = URL(fileURLWithPath: output)
    guard outputURL.deletingLastPathComponent().standardizedFileURL == root.standardizedFileURL else {
        throw NSError(domain: "Mote", code: 26, userInfo: [NSLocalizedDescriptionKey: "会议音频输出路径无效"])
    }
    guard FileManager.default.fileExists(atPath: root.path) else {
        try meetingEmit(["status": "empty"])
        return
    }
    let manifestURL = root.appendingPathComponent("segments.json")
    let manifest = (try? Data(contentsOf: manifestURL)).flatMap { try? JSONDecoder().decode(MeetingSegmentManifest.self, from: $0) }

    // Because normal assembly only places `outputURL` via atomic POSIX rename AFTER finishing
    // the full M4A, an already-valid finalized M4A takes precedence over leftover segments
    // (e.g., if a crash occurred partway through post-assembly segment cleanup).
    if let finalized = inspectFinalizedMeetingM4A(outputURL: outputURL) {
        cleanupSegments(directory: root)
        var payload: [String: Any] = [
            "status": "recovered",
            "file": outputURL.path,
            "durationMs": finalized.durationMs,
            "microphone": finalized.microphone,
            "systemAudio": finalized.systemAudio,
            "trackLayout": finalized.trackLayout,
            "recoveredSegments": 0,
            "partial": true,
            "warnings": [],
        ]
        if let backend = finalized.audioBackend ?? manifest?.audioBackend {
            payload["audioBackend"] = backend
        }
        try meetingEmit(payload)
        return
    }

    do {
        let assembled = try assembleDualTrackM4A(directory: root, outputURL: outputURL, manifest: manifest)
        cleanupSegments(directory: root)
        var warnings: [String] = []
        if assembled.skippedSegments > 0 {
            warnings.append("部分中断尾部音频分段未能完整恢复。")
        }
        var payload: [String: Any] = [
            "status": "recovered",
            "file": outputURL.path,
            "durationMs": assembled.durationMs,
            "microphone": assembled.microphone,
            "systemAudio": assembled.systemAudio,
            "trackLayout": assembled.trackLayout,
            "recoveredSegments": assembled.recoveredSegments,
            "partial": true,
            "warnings": warnings,
        ]
        if let backend = manifest?.audioBackend {
            payload["audioBackend"] = backend
        }
        try meetingEmit(payload)
    } catch let err as NSError where err.code == 22 {
        try meetingEmit(["status": "empty"])
    }
}

func meetingAudioCapture() throws {
    do {
        try meetingRecord(try meetingInput())
    } catch {
        let nsErr = error as NSError
        let message = nsErr.userInfo[NSLocalizedDescriptionKey] as? String ?? "会议录音未完成"
        var payload: [String: Any] = ["status": "failed", "error": message]
        if let code = nsErr.userInfo["code"] as? String {
            payload["code"] = code
        }
        try? meetingEmit(payload)
        exit(1)
    }
}

func meetingAudioRecover() throws {
    do {
        try meetingRecover(try meetingInput())
    } catch {
        let message = (error as NSError).userInfo[NSLocalizedDescriptionKey] as? String ?? "会议录音恢复失败"
        try? meetingEmit(["status": "failed", "error": message])
        exit(1)
    }
}
