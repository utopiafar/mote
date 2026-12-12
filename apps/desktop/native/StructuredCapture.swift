import AppKit
import ApplicationServices
import CoreGraphics
import Foundation

let knownBrowserBundleIDs: Set<String> = [
    "com.apple.Safari",
    "com.google.Chrome",
    "com.microsoft.edgemac",
    "com.brave.Browser",
    "company.thebrowser.Browser",
    "com.vivaldi.Vivaldi",
    "org.mozilla.firefox",
]

private let privateWindowMarkers: [String] = [
    "incognito",
    "inprivate",
    "private browsing",
    "private window",
    "private —",
    "— private",
    "(private)",
    "无痕",
    "隐私浏览",
    "隐私窗口",
    "私密浏览",
    "私人浏览",
    "プライベート",
    "navigation privée",
    "privates fenster",
    "navegación privada",
    "инкогнито",
]

private let protectedInputRoles: Set<String> = [
    "AXTextField",
    "AXTextArea",
    "AXSecureTextField",
    "AXSearchField",
    "AXComboBox",
]

/// Non-textual numeric/scroll widgets whose settable AXValue is a position scalar,
/// not user-entered text. They are never in `leafTextRoles` either.
private let nonTextValueRoles: Set<String> = [
    "AXScrollBar",
    "AXSplitter",
    "AXSlider",
    "AXValueIndicator",
    "AXProgressIndicator",
    "AXBusyIndicator",
]

private let leafTextRoles: Set<String> = [
    "AXStaticText",
    "AXLink",
    "AXHeading",
    "AXMenuItem",
    "AXButton",
    "AXCell",
    "AXTabButton",
    "AXRadioButton",
    "AXCheckBox",
]

func isBrowserBundleID(_ bundleID: String) -> Bool {
    knownBrowserBundleIDs.contains(bundleID)
}

func matchesPrivateWindowMarker(_ text: String) -> Bool {
    let bounded = boundedUTF8Slice(text, maxBytes: 2048).text
    let lowered = bounded.lowercased()
    return privateWindowMarkers.contains { lowered.contains($0) }
}

/// Bounds string payload in UTF-8 code units BEFORE trimming or grapheme counting
/// so adversarial combining-mark sequences cannot blow past payload or CPU budgets.
func boundedUTF8Slice(_ raw: String, maxBytes: Int) -> (text: String, truncated: Bool) {
    guard maxBytes > 0 else { return ("", !raw.isEmpty) }
    let utf8 = raw.utf8
    if utf8.count <= maxBytes {
        return (raw, false)
    }
    var endIndex = utf8.index(utf8.startIndex, offsetBy: maxBytes)
    while endIndex > utf8.startIndex && endIndex.samePosition(in: raw.unicodeScalars) == nil {
        endIndex = utf8.index(before: endIndex)
    }
    return (String(raw[..<endIndex]), true)
}

/// Strict fail-closed 3-state browser privacy classification ("normal" | "private" | "unknown"),
/// or "not_browser" for non-browser apps.
/// A browser window is classified "normal" ONLY with affirmative evidence:
/// standard window subrole, non-empty title, inspected AXWebArea, sanitized http(s) URL,
/// complete inspection (not truncated), and zero private indicators anywhere in window/chrome/webarea.
func detectBrowserPrivateState(
    bundleID: String,
    windowTitle: String,
    windowDescription: String,
    windowSubrole: String,
    observedPrivateMarker: Bool,
    observedWebArea: Bool,
    browserUrl: String?,
    traversalComplete: Bool
) -> String {
    guard isBrowserBundleID(bundleID) else { return "not_browser" }
    if observedPrivateMarker { return "private" }
    let combined = "\(windowTitle) \(windowDescription) \(windowSubrole)"
    if matchesPrivateWindowMarker(combined) { return "private" }
    let trimmedTitle = boundedUTF8Slice(windowTitle, maxBytes: 1024).text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedTitle.isEmpty,
          windowSubrole == "AXStandardWindow",
          observedWebArea,
          browserUrl != nil,
          traversalComplete else {
        return "unknown"
    }
    return "normal"
}

/// Sanitizes an extracted browser URL: allows only http/https with non-empty host,
/// strips user/password credentials unconditionally, and bounds total byte/character length.
func sanitizeBrowserURL(_ raw: String?) -> String? {
    guard let raw else { return nil }
    guard raw.utf8.count <= 8192 else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty,
          var components = URLComponents(string: trimmed),
          let scheme = components.scheme?.lowercased(),
          (scheme == "http" || scheme == "https"),
          let host = components.host, !host.isEmpty else {
        return nil
    }
    components.user = nil
    components.password = nil
    guard let cleaned = components.string, !cleaned.isEmpty, cleaned.utf8.count <= 4000, cleaned.count <= 4000 else {
        return nil
    }
    return cleaned
}

/// Pure normalized display mask projection for rejected editable/secure subtrees.
func normalizeRectOnDisplay(_ rect: CGRect, displayFrame: CGRect) -> CGRect? {
    guard displayFrame.width > 0, displayFrame.height > 0,
          rect.origin.x.isFinite, rect.origin.y.isFinite,
          rect.size.width.isFinite, rect.size.height.isFinite,
          rect.size.width > 0, rect.size.height > 0 else { return nil }
    let clipped = rect.intersection(displayFrame)
    guard !clipped.isNull, !clipped.isEmpty, clipped.width > 0, clipped.height > 0 else { return nil }
    let x = max(0.0, min(1.0, (clipped.minX - displayFrame.minX) / displayFrame.width))
    let y = max(0.0, min(1.0, (clipped.minY - displayFrame.minY) / displayFrame.height))
    let maxW = max(0.0, 1.0 - x)
    let maxH = max(0.0, 1.0 - y)
    let w = max(0.0, min(maxW, clipped.width / displayFrame.width))
    let h = max(0.0, min(maxH, clipped.height / displayFrame.height))
    guard w > 0.0001, h > 0.0001, x + w <= 1.0, y + h <= 1.0 else { return nil }
    return CGRect(x: x, y: y, width: w, height: h)
}

func rectsClose(_ a: CGRect, _ b: CGRect, tolerance: Double = 2.0) -> Bool {
    abs(a.minX - b.minX) <= tolerance &&
    abs(a.minY - b.minY) <= tolerance &&
    abs(a.width - b.width) <= tolerance &&
    abs(a.height - b.height) <= tolerance
}

/// Matches an AX focused window (pid + bounds + optional title) to its exact on-screen CGWindowID
/// using public CGWindowList APIs. Fails closed (returns nil) when multiple equal-sized overlapping
/// windows of the same PID cannot be uniquely disambiguated.
func matchFocusedCGWindow(pid: Int32, windowBounds: CGRect, windowTitle: String = "", windows: [[String: Any]]) -> (windowID: UInt32, bounds: CGRect)? {
    guard pid > 0, windowBounds.width > 0, windowBounds.height > 0 else { return nil }
    var matches: [(windowID: UInt32, bounds: CGRect, name: String)] = []
    for window in windows {
        let layer = (window[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        if layer != 0 { continue }
        if (window[kCGWindowAlpha as String] as? Double ?? 1.0) <= 0 { continue }
        guard let ownerPid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value, ownerPid == pid,
              let num = (window[kCGWindowNumber as String] as? NSNumber)?.uint32Value, num > 0,
              let boundsDict = window[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: boundsDict),
              rectsClose(rect, windowBounds, tolerance: 2.0) else { continue }
        let name = (window[kCGWindowName as String] as? String) ?? ""
        matches.append((num, rect, name))
    }
    if matches.count == 1 {
        return (matches[0].windowID, matches[0].bounds)
    }
    if matches.count > 1 && !windowTitle.isEmpty {
        let byTitle = matches.filter { $0.name == windowTitle }
        if byTitle.count == 1 {
            return (byTitle[0].windowID, byTitle[0].bounds)
        }
    }
    return nil
}

private let mediaSurfaceRoles: Set<String> = [
    "AXImage",
    "AXMovie",
    "AXVideo",
    "AXCanvas",
]

struct GenericAXSnapshotNode {
    var id: String
    var parentId: String?
    var childIndex: Int
    var resourceId: String
    var role: String
    var text: String
    var bounds: CGRect
}

struct GenericAXDescriptor {
    var role: String
    var subrole: String = ""
    var bounds: CGRect?
    var hidden: Bool = false
    var editable: Bool = false
    var childCount: Int = 0
    var uncertain: Bool = false
}

struct GenericAXReader<Element> {
    var describe: (Element) -> GenericAXDescriptor
    var children: (Element, Int) -> [Element]?
    var text: (Element, String) -> String?
    var valid: () -> Bool = { true }
}

struct GenericAXExtraction {
    var text: String
    var textNodeCount: Int
    var rejectedNormalizedMasks: [CGRect]
    var browserUrl: String?
    var observedWebArea: Bool
    var observedPrivateMarker: Bool
    var truncated: Bool
    var maskCoverageComplete: Bool
    var nodes: [GenericAXSnapshotNode] = []
    var largestMediaAreaRatio: Double = 0.0
}

func isProtectedInputNode(_ d: GenericAXDescriptor) -> Bool {
    d.role == "AXSecureTextField" ||
    d.subrole == "AXSecureTextField" ||
    d.editable ||
    protectedInputRoles.contains(d.role) ||
    protectedInputRoles.contains(d.subrole)
}

/// Bounded generic AX tree traversal shared with pure Swift unit tests.
/// - Checks deadline before and after every AX read.
/// - Enforces UTF-8 byte limits BEFORE trimming/grapheme processing.
/// - Never reads text from editable/password subtrees and records their display-normalized
///   rectangles so screenshots mask those exact pixel regions too.
/// - Sets `maskCoverageComplete = false` on traversal truncation, missing geometry that cannot
///   be conservatively masked, uncertain descriptors, or mask capacity overflow (>64).
/// - Never reads container AXValue/AXDescription to bypass child input filtering.
/// - Skips leaf text when owner masks are active and leaf bounds are unavailable.
func extractGenericAXText<E>(
    _ root: E,
    reader: GenericAXReader<E>,
    windowBounds: CGRect,
    displayFrame: CGRect,
    userDisplayMasks: [CGRect],
    deadline: Date,
    includeText: Bool = true,
    isBrowser: Bool = false,
    hasOwnerMasks: Bool? = nil,
    maxNodes: Int = 2048,
    maxDepth: Int = 24,
    maxChars: Int = 16_000,
    maxTotalUtf8Bytes: Int = 32_768,
    maxMasks: Int = 64
) -> GenericAXExtraction {
    let ownerMasksConfigured = hasOwnerMasks ?? !userDisplayMasks.isEmpty
    var lines: [String] = []
    var lastLine = ""
    var totalChars = 0
    var totalUtf8Bytes = 0
    var textNodeCount = 0
    var rejectedMasks: [CGRect] = []
    var browserUrl: String?
    var observedWebArea = false
    var observedPrivateMarker = false
    var truncated = false
    var maskCoverageComplete = true
    var visited = 0
    var snapshotNodes: [GenericAXSnapshotNode] = []
    var largestMediaAreaRatio = 0.0
    let windowArea = (windowBounds.width > 0 && windowBounds.height > 0) ? (windowBounds.width * windowBounds.height) : 0.0
    let maxSnapshotNodes = 512

    func visit(_ element: E, depth: Int, clip: CGRect, insideWebArea: Bool) {
        if visited >= maxNodes || depth > maxDepth || Date() > deadline {
            truncated = true
            maskCoverageComplete = false
            return
        }
        visited += 1
        let d = reader.describe(element)
        if Date() > deadline {
            truncated = true
            maskCoverageComplete = false
            return
        }
        if d.uncertain {
            truncated = true
            maskCoverageComplete = false
        }
        if d.hidden {
            return
        }

        // Strict input & password protection: skip subtree completely and record pixel mask bounds.
        if isProtectedInputNode(d) {
            let candidateRect: CGRect? = {
                if let b = d.bounds {
                    let inter = b.intersection(clip)
                    if !inter.isNull && !inter.isEmpty { return inter }
                    return nil
                }
                // Missing geometry on a protected input: conservatively cover its enclosing clipped container.
                return !clip.isNull && !clip.isEmpty ? clip : nil
            }()
            if let rect = candidateRect,
               let normalized = normalizeRectOnDisplay(rect, displayFrame: displayFrame) {
                if rejectedMasks.count < maxMasks {
                    rejectedMasks.append(normalized)
                } else {
                    maskCoverageComplete = false
                }
            } else if d.bounds == nil {
                // Protected input without projectable geometry -> cannot guarantee mask coverage.
                maskCoverageComplete = false
            }
            return
        }

        let nextClip: CGRect
        if let bounds = d.bounds, bounds.origin.x.isFinite, bounds.origin.y.isFinite,
           bounds.width.isFinite, bounds.height.isFinite, bounds.width > 0, bounds.height > 0 {
            let intersection = clip.intersection(bounds)
            if intersection.isNull || intersection.isEmpty {
                return
            }
            nextClip = intersection
        } else {
            nextClip = clip
        }

        let nowInWebArea = insideWebArea || d.role == "AXWebArea"

        // Browser chrome private-mode indicator check (outside AXWebArea so web page prose does not false-positive).
        if isBrowser && !insideWebArea && !observedPrivateMarker && depth > 0 && Date() <= deadline {
            if d.role == "AXWebArea" {
                observedWebArea = true
                if browserUrl == nil {
                    let rawUrl = reader.text(element, "AXURL")
                    if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
                    browserUrl = sanitizeBrowserURL(rawUrl)
                }
                let desc = reader.text(element, kAXDescriptionAttribute as String) ?? ""
                if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
                if matchesPrivateWindowMarker(desc) { observedPrivateMarker = true }
            } else if ["AXToolbar", "AXButton", "AXPopUpButton", "AXStaticText", "AXMenuButton", "AXGroup"].contains(d.role) {
                let desc = reader.text(element, kAXDescriptionAttribute as String) ?? ""
                if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
                let title = reader.text(element, kAXTitleAttribute as String) ?? ""
                if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
                let ident = reader.text(element, "AXIdentifier") ?? ""
                if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
                if matchesPrivateWindowMarker("\(title) \(desc) \(ident)") {
                    observedPrivateMarker = true
                }
            }
        } else if isBrowser && d.role == "AXWebArea" {
            observedWebArea = true
            if browserUrl == nil && Date() <= deadline {
                let rawUrl = reader.text(element, "AXURL")
                if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
                browserUrl = sanitizeBrowserURL(rawUrl)
            }
            if !observedPrivateMarker && Date() <= deadline {
                let desc = reader.text(element, kAXDescriptionAttribute as String) ?? ""
                if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
                if matchesPrivateWindowMarker(desc) { observedPrivateMarker = true }
            }
        }

        // Owner mask check: fail closed if owner masks are configured and display projection or leaf geometry is unavailable.
        let maskedByUser: Bool = {
            if !ownerMasksConfigured { return false }
            if userDisplayMasks.isEmpty { return true }
            guard let bounds = d.bounds else { return true }
            return userDisplayMasks.contains { $0.intersects(bounds) }
        }()

        // Track visible media surface ratio (AXImage/AXMovie/AXVideo/AXCanvas) for deterministic adaptive screenshot fallback.
        if windowArea > 0, mediaSurfaceRoles.contains(d.role), let bounds = d.bounds {
            let clippedMedia = bounds.intersection(nextClip)
            if !clippedMedia.isNull && !clippedMedia.isEmpty && clippedMedia.width > 0 && clippedMedia.height > 0 {
                let ratio = min(1.0, max(0.0, (clippedMedia.width * clippedMedia.height) / windowArea))
                if ratio > largestMediaAreaRatio { largestMediaAreaRatio = ratio }
            }
        }

        // Container bypass guard: only read text on explicit leaf text roles with zero children.
        if includeText && !maskedByUser && d.childCount == 0 && leafTextRoles.contains(d.role) && Date() <= deadline {
            let rawText = reader.text(element, kAXValueAttribute as String) ?? reader.text(element, kAXTitleAttribute as String) ?? ""
            if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
            let sliced = boundedUTF8Slice(rawText, maxBytes: 4096)
            if sliced.truncated { truncated = true }
            let candidate = sliced.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
            if !candidate.isEmpty && candidate != lastLine {
                let bounded = candidate.count > 2000 ? String(candidate.prefix(2000)) : candidate
                let boundedBytes = bounded.utf8.count
                if totalChars + bounded.count + 1 <= maxChars && totalUtf8Bytes + boundedBytes + 1 <= maxTotalUtf8Bytes {
                    lines.append(bounded)
                    lastLine = bounded
                    totalChars += bounded.count + 1
                    totalUtf8Bytes += boundedBytes + 1
                    textNodeCount += 1
                    if snapshotNodes.count < maxSnapshotNodes {
                        let nodeBounds = d.bounds ?? nextClip
                        if nodeBounds.width > 0 && nodeBounds.height > 0 {
                            let rawIdent = reader.text(element, "AXIdentifier") ?? ""
                            let ident = String(boundedUTF8Slice(rawIdent, maxBytes: 300).text.prefix(300))
                            snapshotNodes.append(GenericAXSnapshotNode(
                                id: "n\(snapshotNodes.count + 1)",
                                parentId: "root",
                                childIndex: snapshotNodes.count + 1,
                                resourceId: ident,
                                role: d.role,
                                text: bounded,
                                bounds: nodeBounds
                            ))
                        }
                    }
                } else {
                    truncated = true
                }
            }
        }

        if d.childCount < 0 {
            truncated = true
            maskCoverageComplete = false
            return
        }
        guard d.childCount > 0 else { return }
        if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
        let remaining = max(0, maxNodes - visited)
        let limit = min(d.childCount, remaining)
        if limit < d.childCount {
            truncated = true
            maskCoverageComplete = false
        }
        guard limit > 0 else { return }
        guard let children = reader.children(element, limit) else {
            truncated = true
            maskCoverageComplete = false
            return
        }
        if children.count < limit {
            truncated = true
            maskCoverageComplete = false
        }
        if Date() > deadline { truncated = true; maskCoverageComplete = false; return }
        for child in children {
            visit(child, depth: depth + 1, clip: nextClip, insideWebArea: nowInWebArea)
            if truncated && (visited >= maxNodes || Date() > deadline) { break }
        }
    }

    visit(root, depth: 0, clip: windowBounds, insideWebArea: false)
    let readerValid = reader.valid()
    let finalTruncated = truncated || !readerValid || Date() > deadline
    let finalMaskCoverageComplete = maskCoverageComplete && !finalTruncated && readerValid
    var finalNodes: [GenericAXSnapshotNode] = []
    if includeText && (!snapshotNodes.isEmpty || browserUrl != nil) && windowBounds.width > 0 && windowBounds.height > 0 {
        finalNodes.append(GenericAXSnapshotNode(
            id: "root",
            parentId: nil,
            childIndex: 0,
            resourceId: "",
            role: "AXWindow",
            text: "",
            bounds: windowBounds
        ))
        var nextIndex = 0
        if let url = browserUrl {
            finalNodes.append(GenericAXSnapshotNode(
                id: "browser_url",
                parentId: "root",
                childIndex: nextIndex,
                resourceId: "browser_url",
                role: "AXTextField",
                text: url,
                bounds: CGRect(x: windowBounds.minX, y: windowBounds.minY, width: windowBounds.width, height: min(44.0, windowBounds.height))
            ))
            nextIndex += 1
        }
        for node in snapshotNodes {
            var reindexed = node
            reindexed.childIndex = nextIndex
            finalNodes.append(reindexed)
            nextIndex += 1
        }
    }
    return GenericAXExtraction(
        text: lines.joined(separator: "\n"),
        textNodeCount: textNodeCount,
        rejectedNormalizedMasks: rejectedMasks,
        browserUrl: browserUrl,
        observedWebArea: observedWebArea,
        observedPrivateMarker: observedPrivateMarker,
        truncated: finalTruncated,
        maskCoverageComplete: finalMaskCoverageComplete,
        nodes: finalNodes,
        largestMediaAreaRatio: largestMediaAreaRatio
    )
}

/// Defense-in-depth helper inspecting on-screen CGWindowList for browser windows that are
/// either private/incognito OR have missing/empty titles (fail-closed).
func backgroundPrivateBrowserBundleIDs(windows: [[String: Any]], resolveBundle: (Int32) -> String?) -> Set<String> {
    var privateBrowsers = Set<String>()
    for window in windows {
        let layer = (window[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
        if layer != 0 { continue }
        if (window[kCGWindowAlpha as String] as? Double ?? 1.0) <= 0 { continue }
        guard let pid = (window[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
              let bid = resolveBundle(pid), isBrowserBundleID(bid) else { continue }
        let name = ((window[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if name.isEmpty || matchesPrivateWindowMarker(name) {
            privateBrowsers.insert(bid)
        }
    }
    return privateBrowsers
}

// MARK: - Live macOS Accessibility Runtime

private func axAttr(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
    AXUIElementSetMessagingTimeout(element, 0.05)
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, key as CFString, &value) == .success else { return nil }
    return value
}

private func axBounds(_ element: AXUIElement) -> CGRect? {
    guard let p = axAttr(element, kAXPositionAttribute),
          let s = axAttr(element, kAXSizeAttribute),
          CFGetTypeID(p) == AXValueGetTypeID(),
          CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(unsafeBitCast(p, to: AXValue.self), .cgPoint, &point),
          AXValueGetValue(unsafeBitCast(s, to: AXValue.self), .cgSize, &size) else { return nil }
    let rect = CGRect(origin: point, size: size)
    guard rect.origin.x.isFinite, rect.origin.y.isFinite,
          rect.size.width.isFinite, rect.size.height.isFinite,
          rect.size.width > 0, rect.size.height > 0 else { return nil }
    return rect
}

private func sessionScreenLocked() -> Bool {
    (CGSessionCopyCurrentDictionary() as? [String: Any])?["CGSSessionScreenIsLocked"] as? Bool == true
}

private func liveAXReader() -> GenericAXReader<AXUIElement> {
    var failed = false
    func read(_ e: AXUIElement, _ key: String) -> CFTypeRef? {
        AXUIElementSetMessagingTimeout(e, 0.05)
        var value: CFTypeRef?
        let status = AXUIElementCopyAttributeValue(e, key as CFString, &value)
        if status != .success && status != .attributeUnsupported && status != .noValue {
            failed = true
        }
        return status == .success ? value : nil
    }
    return GenericAXReader(
        describe: { e in
            let role = read(e, kAXRoleAttribute) as? String ?? ""
            let subrole = read(e, kAXSubroleAttribute) as? String ?? ""
            var settable = DarwinBoolean(false)
            AXUIElementSetMessagingTimeout(e, 0.05)
            let setter = AXUIElementIsAttributeSettable(e, kAXValueAttribute as CFString, &settable)
            var count: CFIndex = 0
            AXUIElementSetMessagingTimeout(e, 0.05)
            let counted = AXUIElementGetAttributeValueCount(e, kAXChildrenAttribute as CFString, &count)
            let countUncertain = ![AXError.success, AXError.attributeUnsupported, AXError.noValue].contains(counted)
            if countUncertain { failed = true }
            let explicitEditable = (read(e, "AXEditable") as? Bool) == true
            // Never blanket-exempt container roles: any non-scrollbar element whose AXValue is settable,
            // whose AXEditable is true, or whose settability query errored is treated as protected/editable.
            let setterUncertain = ![AXError.success, AXError.attributeUnsupported, AXError.noValue].contains(setter)
            let editable = protectedInputRoles.contains(role) ||
                protectedInputRoles.contains(subrole) ||
                explicitEditable ||
                (!nonTextValueRoles.contains(role) && (settable.boolValue || setterUncertain))
            let hidden = (read(e, "AXHidden") as? Bool == true) || (read(e, "AXVisible") as? Bool == false)
            return GenericAXDescriptor(
                role: role,
                subrole: subrole,
                bounds: axBounds(e),
                hidden: hidden,
                editable: editable,
                childCount: counted == .success ? max(0, count) : ((counted == .attributeUnsupported || counted == .noValue) ? 0 : -1),
                uncertain: role.isEmpty || countUncertain
            )
        },
        children: { e, limit in
            guard limit > 0 else { return [] }
            AXUIElementSetMessagingTimeout(e, 0.05)
            var values: CFArray?
            guard AXUIElementCopyAttributeValues(e, kAXChildrenAttribute as CFString, 0, limit, &values) == .success,
                  let list = values as? [AXUIElement] else { return nil }
            for child in list { AXUIElementSetMessagingTimeout(child, 0.05) }
            return list
        },
        text: { e, attribute in
            guard let value = read(e, attribute) else { return nil }
            if attribute == "AXURL" {
                return (value as? URL)?.absoluteString ?? (value as? String)
            }
            return value as? String
        },
        valid: { !failed }
    )
}

private func activeDisplays() -> [ScreenDisplayRect] {
    var count: UInt32 = 0
    guard CGGetActiveDisplayList(0, nil, &count) == .success, count > 0 else { return [] }
    var ids = [CGDirectDisplayID](repeating: 0, count: Int(count))
    guard CGGetActiveDisplayList(count, &ids, &count) == .success else { return [] }
    return ids.prefix(Int(count)).map { ScreenDisplayRect(id: $0, frame: CGDisplayBounds($0)) }
}

private func isFocusedElementAddressBar(_ appElement: AXUIElement) -> Bool {
    guard let focusedRef = axAttr(appElement, kAXFocusedUIElementAttribute),
          CFGetTypeID(focusedRef) == AXUIElementGetTypeID() else { return false }
    let focused = unsafeBitCast(focusedRef, to: AXUIElement.self)
    let role = axAttr(focused, kAXRoleAttribute) as? String ?? ""
    return protectedInputRoles.contains(role)
}

private func readFrontmostOnMain() -> (pid: pid_t, bundleID: String) {
    let read = { () -> (pid_t, String) in
        let app = NSWorkspace.shared.frontmostApplication
        return (app?.processIdentifier ?? 0, app?.bundleIdentifier ?? "")
    }
    return Thread.isMainThread ? read() : DispatchQueue.main.sync(execute: read)
}

/// Runs bounded generic macOS AX extraction for the requested foreground app.
/// Always called on a background queue; never blocks the daemon main RunLoop.
func captureAXContext(_ params: [String: Any]) -> [String: Any] {
    guard AXIsProcessTrusted() else { return ["status": "permission_required"] }
    guard !sessionScreenLocked() else { return ["status": "locked"] }
    guard let pid = (params["pid"] as? NSNumber)?.int32Value, pid > 0 else {
        return ["status": "failed", "error": "invalid_pid"]
    }
    let expectedAppId = (params["appId"] as? String) ?? ""
    let includeText = (params["includeText"] as? Bool) ?? true
    let budgetMs = max(50, min(1000, (params["budgetMs"] as? NSNumber)?.intValue ?? 250))
    let rawMasks = (params["masks"] as? [[String: Any]]) ?? []
    var normalizedUserMasks: [CGRect] = []
    for item in rawMasks.prefix(100) {
        if let x = (item["x"] as? NSNumber)?.doubleValue,
           let y = (item["y"] as? NSNumber)?.doubleValue,
           let w = (item["width"] as? NSNumber)?.doubleValue,
           let h = (item["height"] as? NSNumber)?.doubleValue,
           [x, y, w, h].allSatisfy({ $0.isFinite }), x >= 0, y >= 0, w > 0, h > 0, x + w <= 1, y + h <= 1 {
            normalizedUserMasks.append(CGRect(x: x, y: y, width: w, height: h))
        }
    }

    let focusEpochBefore = currentNativeFocusTransitionEpoch()
    let (frontPid, frontBundleID) = readFrontmostOnMain()
    guard frontPid == pid, (expectedAppId.isEmpty || frontBundleID == expectedAppId) else {
        return ["status": "stale_app"]
    }

    let deadline = Date().addingTimeInterval(Double(budgetMs) / 1000.0)
    let appElement = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appElement, 0.05)

    guard let winRef = axAttr(appElement, kAXFocusedWindowAttribute),
          CFGetTypeID(winRef) == AXUIElementGetTypeID() else {
        let browserState = isBrowserBundleID(frontBundleID) ? "unknown" : "not_browser"
        return [
            "status": "ok",
            "appId": frontBundleID,
            "pid": Int(pid),
            "windowTitle": "",
            "browserPrivateState": browserState,
            "text": "",
            "textNodeCount": 0,
            "truncated": true,
            "maskCoverageComplete": false,
            "rejectedMasks": [],
        ]
    }
    let window = unsafeBitCast(winRef, to: AXUIElement.self)
    AXUIElementSetMessagingTimeout(window, 0.05)

    let rawTitle = (axAttr(window, kAXTitleAttribute) as? String) ?? ""
    let windowTitle = String(boundedUTF8Slice(rawTitle, maxBytes: 4000).text.prefix(1000))
    let rawDesc = (axAttr(window, kAXDescriptionAttribute) as? String) ?? ""
    let windowDescription = String(boundedUTF8Slice(rawDesc, maxBytes: 2000).text.prefix(500))
    let windowSubrole = (axAttr(window, kAXSubroleAttribute) as? String) ?? ""
    let windowBounds = axBounds(window)

    let displays = activeDisplays()
    let targetDisplayID = selectFocusedDisplay(windowBounds: windowBounds, displays: displays, mainDisplayID: CGMainDisplayID())
    let displayFrame = displays.first(where: { $0.id == targetDisplayID })?.frame ?? CGRect.zero
    let cgWindows = (CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]]) ?? []
    let matchedWindow = windowBounds.flatMap { matchFocusedCGWindow(pid: pid, windowBounds: $0, windowTitle: windowTitle, windows: cgWindows) }

    let userDisplayMasks = displayFrame.width > 0 && displayFrame.height > 0 ? normalizedUserMasks.map { m in
        CGRect(
            x: displayFrame.minX + m.minX * displayFrame.width,
            y: displayFrame.minY + m.minY * displayFrame.height,
            width: m.width * displayFrame.width,
            height: m.height * displayFrame.height
        )
    } : []

    let isBrowser = isBrowserBundleID(frontBundleID)
    if isBrowser && matchesPrivateWindowMarker("\(windowTitle) \(windowDescription) \(windowSubrole)") {
        var blocked: [String: Any] = [
            "status": "ok",
            "appId": frontBundleID,
            "pid": Int(pid),
            "windowTitle": "",
            "browserPrivateState": "private",
            "text": "",
            "textNodeCount": 0,
            "truncated": false,
            "maskCoverageComplete": false,
            "rejectedMasks": [],
        ]
        if let tid = targetDisplayID { blocked["displayId"] = String(tid) }
        return blocked
    }

    let extracted = extractGenericAXText(
        window,
        reader: liveAXReader(),
        windowBounds: windowBounds ?? displayFrame,
        displayFrame: displayFrame,
        userDisplayMasks: userDisplayMasks,
        deadline: deadline,
        includeText: includeText,
        isBrowser: isBrowser,
        hasOwnerMasks: !normalizedUserMasks.isEmpty
    )

    // Fallback URL via AXDocument only when the user is NOT actively typing in an address bar.
    var browserUrl = extracted.browserUrl
    if isBrowser && browserUrl == nil && Date() <= deadline && !isFocusedElementAddressBar(appElement) {
        if let docUrl = axAttr(window, kAXDocumentAttribute) as? String {
            browserUrl = sanitizeBrowserURL(docUrl)
        }
    }

    let finalBrowserState = detectBrowserPrivateState(
        bundleID: frontBundleID,
        windowTitle: windowTitle,
        windowDescription: windowDescription,
        windowSubrole: windowSubrole,
        observedPrivateMarker: extracted.observedPrivateMarker,
        observedWebArea: extracted.observedWebArea,
        browserUrl: browserUrl,
        traversalComplete: extracted.maskCoverageComplete
    )
    if finalBrowserState == "private" || finalBrowserState == "unknown" {
        return [
            "status": "ok",
            "appId": frontBundleID,
            "pid": Int(pid),
            "windowTitle": "",
            "browserPrivateState": finalBrowserState,
            "text": "",
            "textNodeCount": 0,
            "truncated": extracted.truncated,
            "maskCoverageComplete": false,
            "rejectedMasks": [],
        ]
    }

    // Revalidate frontmost PID, focus transition epoch, and focused window identity/bounds after AX traversal
    // so same-app window switches or drags during traversal cannot bind stale masks to a new window.
    let (postPid, _) = readFrontmostOnMain()
    guard postPid == pid, currentNativeFocusTransitionEpoch() == focusEpochBefore else {
        return ["status": "stale_app"]
    }
    if let postWinRef = axAttr(appElement, kAXFocusedWindowAttribute),
       CFGetTypeID(postWinRef) == AXUIElementGetTypeID() {
        let postWin = unsafeBitCast(postWinRef, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(postWin, 0.05)
        let postRawTitle = (axAttr(postWin, kAXTitleAttribute) as? String) ?? ""
        let postTitle = String(boundedUTF8Slice(postRawTitle, maxBytes: 4000).text.prefix(1000))
        let postBounds = axBounds(postWin)
        if postTitle != windowTitle {
            return ["status": "stale_app"]
        }
        if let b1 = windowBounds, let b2 = postBounds, !rectsClose(b1, b2, tolerance: 1.5) {
            return ["status": "stale_app"]
        }
        if (windowBounds == nil) != (postBounds == nil) {
            return ["status": "stale_app"]
        }
    } else {
        return ["status": "stale_app"]
    }

    let geometryBound = targetDisplayID != nil && matchedWindow != nil && displayFrame.width > 0 && displayFrame.height > 0
    let maskCoverageComplete = extracted.maskCoverageComplete && geometryBound
    let maskDicts: [[String: Double]] = extracted.rejectedNormalizedMasks.map { r in
        ["x": r.minX, "y": r.minY, "width": r.width, "height": r.height]
    }
    var serializedNodes: [[String: Any]] = extracted.nodes.map { n in
        var dict: [String: Any] = [
            "id": n.id,
            "childIndex": n.childIndex,
            "resourceId": n.resourceId,
            "role": n.role,
            "text": n.text,
            "bounds": [
                "x": n.bounds.minX,
                "y": n.bounds.minY,
                "width": n.bounds.width,
                "height": n.bounds.height,
            ],
        ]
        if let parentId = n.parentId { dict["parentId"] = parentId }
        return dict
    }
    // If browserUrl came from AXDocument fallback rather than AXWebArea, inject browser_url node too.
    if includeText, let url = browserUrl, !serializedNodes.contains(where: { ($0["id"] as? String) == "browser_url" }),
       let wb = windowBounds ?? (displayFrame.width > 0 ? displayFrame : nil), wb.width > 0, wb.height > 0 {
        if serializedNodes.isEmpty {
            serializedNodes.append([
                "id": "root",
                "childIndex": 0,
                "resourceId": "",
                "role": "AXWindow",
                "text": "",
                "bounds": ["x": wb.minX, "y": wb.minY, "width": wb.width, "height": wb.height],
            ])
        }
        serializedNodes.insert([
            "id": "browser_url",
            "parentId": "root",
            "childIndex": 0,
            "resourceId": "browser_url",
            "role": "AXTextField",
            "text": url,
            "bounds": ["x": wb.minX, "y": wb.minY, "width": wb.width, "height": min(44.0, wb.height)],
        ], at: 1)
    }
    var result: [String: Any] = [
        "status": "ok",
        "appId": frontBundleID,
        "pid": Int(pid),
        "windowTitle": windowTitle,
        "browserPrivateState": finalBrowserState,
        "text": includeText ? extracted.text : "",
        "textNodeCount": includeText ? extracted.textNodeCount : 0,
        "truncated": extracted.truncated,
        "maskCoverageComplete": maskCoverageComplete,
        "focusEpoch": focusEpochBefore,
        "rejectedMasks": maskDicts,
        "largestMediaAreaRatio": extracted.largestMediaAreaRatio,
    ]
    if includeText && !serializedNodes.isEmpty {
        result["nodes"] = serializedNodes
    }
    if let tid = targetDisplayID {
        result["displayId"] = String(tid)
        if displayFrame.width > 0 && displayFrame.height > 0 {
            result["displayBounds"] = [
                "x": displayFrame.minX,
                "y": displayFrame.minY,
                "width": displayFrame.width,
                "height": displayFrame.height,
            ]
        }
    }
    if let url = browserUrl { result["browserUrl"] = url }
    if let mw = matchedWindow {
        result["windowId"] = Int(mw.windowID)
        result["windowBounds"] = [
            "x": mw.bounds.minX,
            "y": mw.bounds.minY,
            "width": mw.bounds.width,
            "height": mw.bounds.height,
        ]
    }
    return result
}
