import AppKit
import CoreGraphics
import CoreImage
import CoreMedia
import CryptoKit
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct ScreenDisplayRect {
    let id: CGDirectDisplayID
    let frame: CGRect
}

private func screenRectSafe(_ rect: CGRect) -> Bool {
    !rect.isNull && !rect.isInfinite &&
    rect.origin.x.isFinite && rect.origin.y.isFinite &&
    rect.size.width.isFinite && rect.size.height.isFinite &&
    rect.size.width > 1 && rect.size.height > 1
}

/// Pure display selector shared with tests. Never silently falls back to main
/// display on a multi-display setup when the focused window cannot be matched.
func selectFocusedDisplay(windowBounds: CGRect?, displays: [ScreenDisplayRect], mainDisplayID: CGDirectDisplayID) -> CGDirectDisplayID? {
    guard !displays.isEmpty else { return nil }
    guard let bounds = windowBounds, screenRectSafe(bounds) else {
        return displays.count == 1 ? displays[0].id : nil
    }
    let center = CGPoint(x: bounds.midX, y: bounds.midY)
    if let containing = displays.first(where: { $0.frame.contains(center) }) {
        return containing.id
    }
    var bestID: CGDirectDisplayID?
    var bestArea: CGFloat = 0
    for display in displays {
        let overlap = display.frame.intersection(bounds)
        guard !overlap.isNull, !overlap.isEmpty else { continue }
        let area = overlap.width * overlap.height
        if area > bestArea {
            bestArea = area
            bestID = display.id
        }
    }
    return bestID
}

private func displayPixelScale(_ displayID: CGDirectDisplayID) -> CGFloat {
    guard let mode = CGDisplayCopyDisplayMode(displayID), mode.width > 0 else { return 1.0 }
    let scale = CGFloat(mode.pixelWidth) / CGFloat(mode.width)
    guard scale.isFinite, scale >= 1.0, scale <= 4.0 else { return 1.0 }
    return scale
}

private func parseNormalizedMasks(_ raw: [[String: Any]]) -> [CGRect]? {
    guard raw.count <= 100 else { return nil }
    var masks: [CGRect] = []
    masks.reserveCapacity(raw.count)
    for item in raw {
        guard let x = (item["x"] as? NSNumber)?.doubleValue,
              let y = (item["y"] as? NSNumber)?.doubleValue,
              let width = (item["width"] as? NSNumber)?.doubleValue,
              let height = (item["height"] as? NSNumber)?.doubleValue,
              [x, y, width, height].allSatisfy({ $0.isFinite }),
              x >= 0, y >= 0, width > 0, height > 0,
              x + width <= 1.0, y + height <= 1.0 else {
            return nil
        }
        masks.append(CGRect(x: x, y: y, width: width, height: height))
    }
    return masks
}

private func focusedWindowBounds(for pid: Int32) -> CGRect? {
    guard pid > 0 else { return nil }
    if AXIsProcessTrusted() {
        let root = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(root, 0.05)
        var focusedRef: CFTypeRef?
        if AXUIElementCopyAttributeValue(root, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
           let focused = focusedRef,
           CFGetTypeID(focused) == AXUIElementGetTypeID() {
            let win = unsafeBitCast(focused, to: AXUIElement.self)
            AXUIElementSetMessagingTimeout(win, 0.05)
            var posRef: CFTypeRef?
            var sizeRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(win, kAXPositionAttribute as CFString, &posRef) == .success,
               AXUIElementCopyAttributeValue(win, kAXSizeAttribute as CFString, &sizeRef) == .success,
               let p = posRef, let s = sizeRef,
               CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() {
                var point = CGPoint.zero
                var size = CGSize.zero
                if AXValueGetValue(unsafeBitCast(p, to: AXValue.self), .cgPoint, &point),
                   AXValueGetValue(unsafeBitCast(s, to: AXValue.self), .cgSize, &size) {
                    let rect = CGRect(origin: point, size: size)
                    if screenRectSafe(rect) { return rect }
                }
            }
        }
    }
    let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
    for window in windows {
        guard (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value == pid,
              (window[kCGWindowLayer as String] as? NSNumber)?.intValue == 0,
              (window[kCGWindowAlpha as String] as? NSNumber)?.doubleValue ?? 1.0 > 0,
              let dict = window[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: dict),
              screenRectSafe(rect) else { continue }
        return rect
    }
    return nil
}

/// Renders CGImage into sRGB 32-bit BGRA resized to <= maxSide, applies black
/// masks in top-left bitmap coordinates (bit-for-bit aligned with privacy.ts),
/// and returns masked BGRA bytes plus the masked CGImage.
func renderMaskedResizedBGRA(image: CGImage, maxSide: Int, masks: [CGRect]) -> (bgra: Data, width: Int, height: Int, maskedImage: CGImage)? {
    let srcW = image.width
    let srcH = image.height
    guard srcW > 0, srcH > 0, maxSide >= 64 else { return nil }
    let longest = max(srcW, srcH)
    let scale = longest > maxSide ? Double(maxSide) / Double(longest) : 1.0
    let dstW = max(1, Int((Double(srcW) * scale).rounded()))
    let dstH = max(1, Int((Double(srcH) * scale).rounded()))
    guard dstW <= 8192, dstH <= 8192, dstW * dstH <= 16_777_216 else { return nil }

    let bytesPerRow = dstW * 4
    var buffer = Data(count: bytesPerRow * dstH)
    guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else { return nil }
    let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue

    let rendered: CGImage? = buffer.withUnsafeMutableBytes { raw -> CGImage? in
        guard let base = raw.baseAddress,
              let ctx = CGContext(
                data: base, width: dstW, height: dstH, bitsPerComponent: 8,
                bytesPerRow: bytesPerRow, space: colorSpace, bitmapInfo: bitmapInfo
              ) else { return nil }
        ctx.interpolationQuality = .medium
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: dstW, height: dstH))

        // Apply privacy masks directly in top-left bitmap coordinates before any
        // JPEG encoding or deduplication feature hashing.
        let bytes = base.assumingMemoryBound(to: UInt8.self)
        for rect in masks {
            let left = max(0, Int(floor(rect.minX * Double(dstW))))
            let top = max(0, Int(floor(rect.minY * Double(dstH))))
            let right = min(dstW, Int(ceil(rect.maxX * Double(dstW))))
            let bottom = min(dstH, Int(ceil(rect.maxY * Double(dstH))))
            if top < bottom && left < right {
                for y in top..<bottom {
                    let rowStart = y * bytesPerRow
                    for x in left..<right {
                        let i = rowStart + x * 4
                        bytes[i] = 0
                        bytes[i + 1] = 0
                        bytes[i + 2] = 0
                        bytes[i + 3] = 255
                    }
                }
            }
        }
        return ctx.makeImage()
    }
    guard let maskedImage = rendered else { return nil }
    return (buffer, dstW, dstH, maskedImage)
}

/// Exact parity with apps/desktop/src/image-dedupe.ts (SHA-256, 64-bit dHash, 32x32 grayscale thumb).
func computeImageFeatures(bgra: Data, width: Int, height: Int) -> [String: Any] {
    let digest = SHA256.hash(data: bgra)
    let exactHash = digest.map { String(format: "%02x", $0) }.joined()
    var thumb = [UInt8](repeating: 0, count: 1024)
    var dHash: UInt64 = 0

    bgra.withUnsafeBytes { raw in
        guard let ptr = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return }
        @inline(__always) func gray(_ x: Int, _ y: Int) -> Int {
            let i = (y * width + x) * 4
            let b = Int(ptr[i])
            let g = Int(ptr[i + 1])
            let r = Int(ptr[i + 2])
            return (r * 299 + g * 587 + b * 114) / 1000
        }

        for y in 0..<32 {
            let y0 = (y * height) / 32
            let y1 = max(y0 + 1, ((y + 1) * height) / 32)
            for x in 0..<32 {
                let x0 = (x * width) / 32
                let x1 = max(x0 + 1, ((x + 1) * width) / 32)
                var sum = 0
                for sy in y0..<y1 {
                    for sx in x0..<x1 {
                        sum += gray(sx, sy)
                    }
                }
                thumb[y * 32 + x] = UInt8(sum / ((x1 - x0) * (y1 - y0)))
            }
        }

        for y in 0..<8 {
            let sy = min(height - 1, Int(floor((Double(y) + 0.5) * Double(height) / 8.0)))
            for x in 0..<8 {
                let sx0 = min(width - 1, Int(floor((Double(x) + 0.5) * Double(width) / 9.0)))
                let sx1 = min(width - 1, Int(floor((Double(x + 1) + 0.5) * Double(width) / 9.0)))
                let bit: UInt64 = gray(sx0, sy) > gray(sx1, sy) ? 1 : 0
                dHash = (dHash << 1) | bit
            }
        }
    }

    return [
        "width": width,
        "height": height,
        "exactHash": exactHash,
        "dHashHex": String(format: "%016llx", dHash),
        "thumbBase64": Data(thumb).base64EncodedString(),
    ]
}

private func encodeJPEG(image: CGImage, quality: Int) -> Data? {
    let clamped = max(40, min(95, quality))
    let data = NSMutableData()
    guard let destination = CGImageDestinationCreateWithData(data as CFMutableData, UTType.jpeg.identifier as CFString, 1, nil) else {
        return nil
    }
    let options: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: Double(clamped) / 100.0]
    CGImageDestinationAddImage(destination, image, options as CFDictionary)
    guard CGImageDestinationFinalize(destination) else { return nil }
    return data as Data
}

/// Single-frame SCStream capture fallback for macOS 13.3–13.9 (preserves SCContentFilter app exclusion).
private final class SingleFrameSCStreamCapture: NSObject, SCStreamOutput {
    private let queue = DispatchQueue(label: "mote.sck.singleframe")
    private let lock = NSLock()
    private var completed = false
    private var stream: SCStream?
    private var completion: ((CGImage?) -> Void)?
    private static let ciContext = CIContext(options: [.useSoftwareRenderer: false])

    func start(filter: SCContentFilter, configuration: SCStreamConfiguration, completion: @escaping (CGImage?) -> Void) {
        self.completion = completion
        let candidate = SCStream(filter: filter, configuration: configuration, delegate: nil)
        self.stream = candidate
        do {
            try candidate.addStreamOutput(self, type: .screen, sampleHandlerQueue: queue)
        } catch {
            finish(nil)
            return
        }
        queue.asyncAfter(deadline: .now() + 3.0) { [weak self] in
            self?.finish(nil)
        }
        candidate.startCapture { [weak self] error in
            if error != nil {
                self?.finish(nil)
            }
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen, sampleBuffer.isValid, let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        let ciImage = CIImage(cvPixelBuffer: pixelBuffer)
        let cgImage = SingleFrameSCStreamCapture.ciContext.createCGImage(ciImage, from: ciImage.extent)
        finish(cgImage)
    }

    private func finish(_ image: CGImage?) {
        lock.lock()
        if completed {
            lock.unlock()
            return
        }
        completed = true
        let callback = completion
        completion = nil
        let activeStream = stream
        stream = nil
        lock.unlock()

        activeStream?.stopCapture { _ in }
        callback?(image)
    }
}

private let screenCaptureWorkQueue = DispatchQueue(label: "mote.capture.screen", qos: .userInitiated)

private let focusTransitionLock = NSLock()
private var focusTransitionEpoch: UInt64 = 0

func bumpNativeFocusTransitionEpoch() {
    focusTransitionLock.lock()
    focusTransitionEpoch &+= 1
    focusTransitionLock.unlock()
}

func currentNativeFocusTransitionEpoch() -> UInt64 {
    focusTransitionLock.lock()
    defer { focusTransitionLock.unlock() }
    return focusTransitionEpoch
}

/// Pure helper selecting only positively identified, permitted applications so
/// newly launched or unknown apps can never slip past an exclusion snapshot.
func selectIncludedAppBundleIDs(
    runningBundleIDs: [String],
    defaultScreenshotsAllowed: Bool,
    excludedAppIds: Set<String>,
    allowedAppIds: Set<String>
) -> Set<String> {
    var included = Set<String>()
    for bid in runningBundleIDs {
        guard !bid.isEmpty else { continue }
        let permitted = defaultScreenshotsAllowed ? !excludedAppIds.contains(bid) : allowedAppIds.contains(bid)
        if permitted {
            included.insert(bid)
        }
    }
    return included
}

struct ScreenWindowDescriptor {
    let windowID: UInt32
    let ownerPID: Int32
    let bundleID: String
    let frame: CGRect
    let isOnScreen: Bool
}

/// Pure helper binding screenshot capture strictly to the AX-validated window identity,
/// owner PID, bounds (within 2pt), and target display so background windows and unmasked
/// sibling windows can never leak into a screenshot.
func selectValidatedCaptureWindow(
    windows: [ScreenWindowDescriptor],
    pid: Int32,
    expectedWindowId: UInt32,
    expectedBounds: CGRect?,
    displayFrame: CGRect
) -> ScreenWindowDescriptor? {
    for win in windows {
        guard win.isOnScreen, win.windowID == expectedWindowId, win.ownerPID == pid else { continue }
        if let expectedBounds, !rectsClose(win.frame, expectedBounds, tolerance: 2.0) {
            return nil
        }
        let inter = win.frame.intersection(displayFrame)
        guard !inter.isNull, !inter.isEmpty else { return nil }
        return win
    }
    return nil
}

/// Asynchronous, non-blocking ScreenCaptureKit screenshot with single-window positive
/// inclusion binding (when expectedWindowId is supplied) or per-application positive
/// inclusion filtering, focused-display targeting + post-capture revalidation, CoreGraphics
/// masking, JPEG encoding and deduplication features.
func captureScreenAsync(_ params: [String: Any], completion: @escaping ([String: Any]) -> Void) {
    screenCaptureWorkQueue.async {
        guard CGPreflightScreenCaptureAccess() else {
            completion(["status": "permission_required"])
            return
        }
        let pid = (params["pid"] as? NSNumber)?.int32Value ?? 0
        let expectedAppId = (params["appId"] as? String) ?? ""
        let expectedWindowId = (params["expectedWindowId"] as? NSNumber)?.uint32Value
        let expectedDisplayId = (params["expectedDisplayId"] as? String).flatMap { UInt32($0) }
        let expectedFocusEpoch = (params["expectedFocusEpoch"] as? NSNumber)?.uint64Value
        let expectedWindowBounds: CGRect? = {
            guard let b = params["expectedWindowBounds"] as? [String: Any],
                  let x = (b["x"] as? NSNumber)?.doubleValue,
                  let y = (b["y"] as? NSNumber)?.doubleValue,
                  let w = (b["width"] as? NSNumber)?.doubleValue,
                  let h = (b["height"] as? NSNumber)?.doubleValue,
                  [x, y, w, h].allSatisfy({ $0.isFinite }), w > 0, h > 0 else { return nil }
            return CGRect(x: x, y: y, width: w, height: h)
        }()
        let expectedDisplayBounds: CGRect? = {
            guard let b = params["expectedDisplayBounds"] as? [String: Any],
                  let x = (b["x"] as? NSNumber)?.doubleValue,
                  let y = (b["y"] as? NSNumber)?.doubleValue,
                  let w = (b["width"] as? NSNumber)?.doubleValue,
                  let h = (b["height"] as? NSNumber)?.doubleValue,
                  [x, y, w, h].allSatisfy({ $0.isFinite }), w > 0, h > 0 else { return nil }
            return CGRect(x: x, y: y, width: w, height: h)
        }()
        let defaultAllowed = (params["defaultScreenshotsAllowed"] as? Bool) ?? false
        let excludedAppIds = Set((params["excludedAppIds"] as? [String]) ?? [])
        let allowedAppIds = Set((params["allowedAppIds"] as? [String]) ?? [])
        let maxSide = max(640, min(2560, (params["captureMaxSide"] as? NSNumber)?.intValue ?? 1600))
        let quality = max(40, min(95, (params["jpegQuality"] as? NSNumber)?.intValue ?? 75))
        let rawMasks = (params["masks"] as? [[String: Any]]) ?? []
        guard let masks = parseNormalizedMasks(rawMasks) else {
            completion(["status": "failed", "error": "invalid_masks"])
            return
        }

        let checkFrontmostOnMain: (@escaping (_ ok: Bool, _ status: String?) -> Void) -> Void = { done in
            guard pid > 0 else { done(true, nil); return }
            DispatchQueue.main.async {
                let front = NSWorkspace.shared.frontmostApplication
                guard let front, front.processIdentifier == pid else {
                    done(false, "stale_app")
                    return
                }
                let bid = front.bundleIdentifier ?? ""
                if !expectedAppId.isEmpty && !bid.isEmpty && bid != expectedAppId {
                    done(false, "stale_app")
                    return
                }
                let permitted = defaultAllowed ? (!bid.isEmpty && !excludedAppIds.contains(bid)) : (!bid.isEmpty && allowedAppIds.contains(bid))
                if !permitted {
                    done(false, "excluded")
                    return
                }
                done(true, nil)
            }
        }

        checkFrontmostOnMain { ok, rejectStatus in
            screenCaptureWorkQueue.async {
                if !ok {
                    completion(["status": rejectStatus ?? "stale_app"])
                    return
                }
                let focusEpochBefore = expectedFocusEpoch ?? currentNativeFocusTransitionEpoch()
                if let expectedFocusEpoch, currentNativeFocusTransitionEpoch() != expectedFocusEpoch {
                    completion(["status": "stale_display"])
                    return
                }
                let windowBounds = focusedWindowBounds(for: pid)
                if let expectedWindowBounds {
                    guard let currentBounds = windowBounds, rectsClose(currentBounds, expectedWindowBounds, tolerance: 2.0) else {
                        completion(["status": "stale_display"])
                        return
                    }
                }

                SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
                    screenCaptureWorkQueue.async {
                        if let error = error {
                            let nsErr = error as NSError
                            if !CGPreflightScreenCaptureAccess() || nsErr.code == -3801 {
                                completion(["status": "permission_required"])
                            } else {
                                completion(["status": "failed", "error": "shareable_content_unavailable"])
                            }
                            return
                        }
                        guard let content = content, !content.displays.isEmpty else {
                            completion(["status": "failed", "error": "no_displays"])
                            return
                        }

                        let displayRects = content.displays.map { ScreenDisplayRect(id: $0.displayID, frame: $0.frame) }
                        let mainDisplayID = CGMainDisplayID()
                        guard let targetID = selectFocusedDisplay(windowBounds: windowBounds, displays: displayRects, mainDisplayID: mainDisplayID),
                              let display = content.displays.first(where: { $0.displayID == targetID }) else {
                            completion(["status": "display_unknown"])
                            return
                        }
                        if let expectedDisplayId, targetID != expectedDisplayId {
                            completion(["status": "stale_display"])
                            return
                        }
                        if let expectedDisplayBounds, !rectsClose(display.frame, expectedDisplayBounds, tolerance: 1.0) {
                            completion(["status": "stale_display"])
                            return
                        }

                        let filter: SCContentFilter
                        if let expectedWindowId, pid > 0 {
                            // Window-bound positive inclusion filter: render ONLY the single AX-validated,
                            // host-validated, mask-covered focused window on this display.
                            let descriptors = content.windows.map { w in
                                ScreenWindowDescriptor(
                                    windowID: w.windowID,
                                    ownerPID: w.owningApplication?.processID ?? 0,
                                    bundleID: w.owningApplication?.bundleIdentifier ?? "",
                                    frame: w.frame,
                                    isOnScreen: w.isOnScreen
                                )
                            }
                            guard let matchedDesc = selectValidatedCaptureWindow(
                                windows: descriptors,
                                pid: pid,
                                expectedWindowId: expectedWindowId,
                                expectedBounds: expectedWindowBounds,
                                displayFrame: display.frame
                            ), let targetSCWindow = content.windows.first(where: { $0.windowID == matchedDesc.windowID }) else {
                                completion(["status": "stale_display"])
                                return
                            }
                            let permitted = selectIncludedAppBundleIDs(
                                runningBundleIDs: [matchedDesc.bundleID],
                                defaultScreenshotsAllowed: defaultAllowed,
                                excludedAppIds: excludedAppIds,
                                allowedAppIds: allowedAppIds
                            )
                            guard permitted.contains(matchedDesc.bundleID) else {
                                completion(["status": "excluded"])
                                return
                            }
                            filter = SCContentFilter(display: display, including: [targetSCWindow])
                        } else {
                            // Fallback positive app inclusion filter (when invoked without AX window binding).
                            let cgWindows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
                            var pidToBundle: [Int32: String] = [:]
                            for app in content.applications {
                                pidToBundle[app.processID] = app.bundleIdentifier
                            }
                            let privateBrowsers = backgroundPrivateBrowserBundleIDs(windows: cgWindows) { winPid in
                                pidToBundle[winPid]
                            }
                            let effectiveExcluded = excludedAppIds.union(privateBrowsers)
                            let effectiveAllowed = allowedAppIds.subtracting(privateBrowsers)
                            let permittedBundleIDs = selectIncludedAppBundleIDs(
                                runningBundleIDs: content.applications.map { $0.bundleIdentifier },
                                defaultScreenshotsAllowed: defaultAllowed,
                                excludedAppIds: effectiveExcluded,
                                allowedAppIds: effectiveAllowed
                            )
                            let includedApps: [SCRunningApplication] = content.applications.filter { app in
                                permittedBundleIDs.contains(app.bundleIdentifier)
                            }
                            guard !includedApps.isEmpty else {
                                completion(["status": "excluded"])
                                return
                            }
                            filter = SCContentFilter(display: display, including: includedApps, exceptingWindows: [])
                        }
                        let scale = displayPixelScale(display.displayID)
                        let nativeW = Double(display.width) * Double(scale)
                        let nativeH = Double(display.height) * Double(scale)
                        let longest = max(nativeW, nativeH)
                        let downscale = longest > Double(maxSide) ? Double(maxSide) / longest : 1.0
                        let cfgW = max(1, Int((nativeW * downscale).rounded()))
                        let cfgH = max(1, Int((nativeH * downscale).rounded()))

                        let config = SCStreamConfiguration()
                        config.width = cfgW
                        config.height = cfgH
                        config.showsCursor = true
                        config.capturesAudio = false
                        config.pixelFormat = kCVPixelFormatType_32BGRA
                        config.colorSpaceName = CGColorSpace.sRGB

                        let handleImage: (CGImage?) -> Void = { cgImage in
                            checkFrontmostOnMain { stillOk, stillReject in
                                screenCaptureWorkQueue.async {
                                    if !stillOk {
                                        completion(["status": stillReject ?? "stale_app"])
                                        return
                                    }
                                    // Revalidate focused window, display, and intervening native focus transitions
                                    // after capture so A->B->A or same-app cross-display movement never attributes the wrong display.
                                    if pid > 0 {
                                        if currentNativeFocusTransitionEpoch() != focusEpochBefore {
                                            completion(["status": "stale_display"])
                                            return
                                        }
                                        let postBounds = focusedWindowBounds(for: pid)
                                        if let expectedWindowBounds {
                                            guard let postBounds, rectsClose(postBounds, expectedWindowBounds, tolerance: 2.0) else {
                                                completion(["status": "stale_display"])
                                                return
                                            }
                                        }
                                        // Freshly query live display layout/bounds (never reuse stale pre-capture displayRects)
                                        // so resolution/arrangement changes during capture invalidate stale normalized masks.
                                        var liveCount: UInt32 = 0
                                        var liveDisplays: [ScreenDisplayRect] = []
                                        if CGGetActiveDisplayList(0, nil, &liveCount) == .success && liveCount > 0 {
                                            var liveIds = [CGDirectDisplayID](repeating: 0, count: Int(liveCount))
                                            if CGGetActiveDisplayList(liveCount, &liveIds, &liveCount) == .success {
                                                liveDisplays = liveIds.prefix(Int(liveCount)).map { ScreenDisplayRect(id: $0, frame: CGDisplayBounds($0)) }
                                            }
                                        }
                                        guard !liveDisplays.isEmpty,
                                              let liveTargetDisplay = liveDisplays.first(where: { $0.id == targetID }),
                                              rectsClose(liveTargetDisplay.frame, expectedDisplayBounds ?? display.frame, tolerance: 1.0) else {
                                            completion(["status": "stale_display"])
                                            return
                                        }
                                        let postDisplayID = selectFocusedDisplay(windowBounds: postBounds, displays: liveDisplays, mainDisplayID: CGMainDisplayID())
                                        if postDisplayID != targetID {
                                            completion(["status": "stale_display"])
                                            return
                                        }
                                    }
                                    guard let cgImage = cgImage else {
                                        completion(["status": CGPreflightScreenCaptureAccess() ? "failed" : "permission_required"])
                                        return
                                    }
                                    guard let processed = renderMaskedResizedBGRA(image: cgImage, maxSide: maxSide, masks: masks),
                                          let jpeg = encodeJPEG(image: processed.maskedImage, quality: quality) else {
                                        completion(["status": "failed", "error": "encode_failed"])
                                        return
                                    }
                                    guard jpeg.count <= 8 * 1024 * 1024 else {
                                        completion(["status": "failed", "error": "image_too_large"])
                                        return
                                    }
                                    let features = computeImageFeatures(bgra: processed.bgra, width: processed.width, height: processed.height)
                                    completion([
                                        "status": "ok",
                                        "displayId": String(display.displayID),
                                        "displayScale": Double(scale),
                                        "width": processed.width,
                                        "height": processed.height,
                                        "jpegBase64": jpeg.base64EncodedString(),
                                        "features": features,
                                    ])
                                }
                            }
                        }

                        if #available(macOS 14.0, *) {
                            SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, captureError in
                                if captureError != nil {
                                    handleImage(nil)
                                } else {
                                    handleImage(image)
                                }
                            }
                        } else {
                            let single = SingleFrameSCStreamCapture()
                            single.start(filter: filter, configuration: config) { image in
                                _ = single // retain until callback fires
                                handleImage(image)
                            }
                        }
                    }
                }
            }
        }
    }
}
