import Foundation

/// Synchronized Central capture policy snapshot for iOS.
/// Mirrors Android's `CentralCapturePolicy` and Desktop's `CapturePolicySync`:
/// - Never weakens local exclusions: effective exclusions are the union of local and Central lists.
/// - Network or parse failures fail safe to the last valid cached policy or defaults.
public struct CentralCapturePolicy: Codable, Equatable, Sendable {
    public let version: Int
    public let revision: Int64
    public let etag: String
    public let fetchedAtMs: Int64
    public let excludedApps: Set<String>
    public let dualCaptureApps: Set<String>
    public let notificationExcludedAppIds: Set<String>
    public let notificationBlockedPatterns: [String]
    public let screenshotMinIntervalMs: Int64
    public let defaultImageDedupeMode: String

    public init(
        version: Int = 1,
        revision: Int64 = 0,
        etag: String = "",
        fetchedAtMs: Int64 = 0,
        excludedApps: Set<String> = [],
        dualCaptureApps: Set<String> = [],
        notificationExcludedAppIds: Set<String> = [],
        notificationBlockedPatterns: [String] = [],
        screenshotMinIntervalMs: Int64 = 15_000,
        defaultImageDedupeMode: String = "balanced"
    ) {
        self.version = version
        self.revision = max(0, revision)
        self.etag = etag
        self.fetchedAtMs = max(0, fetchedAtMs)
        self.excludedApps = excludedApps
        self.dualCaptureApps = dualCaptureApps
        self.notificationExcludedAppIds = notificationExcludedAppIds
        self.notificationBlockedPatterns = notificationBlockedPatterns
        self.screenshotMinIntervalMs = min(max(screenshotMinIntervalMs, 1_000), 300_000)
        self.defaultImageDedupeMode = Self.validDedupeModes.contains(defaultImageDedupeMode) ? defaultImageDedupeMode : "balanced"
    }

    public static let `default` = CentralCapturePolicy()
    private static let validDedupeModes: Set<String> = ["off", "strict", "balanced"]

    public func withFetchedAt(_ fetchedAtMs: Int64) -> CentralCapturePolicy {
        CentralCapturePolicy(
            version: version,
            revision: revision,
            etag: etag,
            fetchedAtMs: fetchedAtMs,
            excludedApps: excludedApps,
            dualCaptureApps: dualCaptureApps,
            notificationExcludedAppIds: notificationExcludedAppIds,
            notificationBlockedPatterns: notificationBlockedPatterns,
            screenshotMinIntervalMs: screenshotMinIntervalMs,
            defaultImageDedupeMode: defaultImageDedupeMode
        )
    }
}

public enum CapturePolicyFetchResult: Equatable, Sendable {
    case notModified
    case updated(data: Data, etag: String?)
}

public enum CapturePolicyParser {
    private static let maxApps = 512
    private static let maxPatterns = 64
    private static let maxAppIdLength = 256
    private static let maxPatternLength = 200

    public static func parseEnvelope(
        data: Data,
        headerETag: String? = nil,
        fetchedAtMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) throws -> CentralCapturePolicy {
        guard let root = try JSONSerialization.jsonObject(with: data) as? [String: Any],
              let policy = root["policy"] as? [String: Any]
        else {
            throw CentralError.invalidResponse
        }
        let revision = (root["revision"] as? NSNumber)?.int64Value ?? 0
        let bodyETag = (root["etag"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let resolvedETag = !bodyETag.isEmpty ? bodyETag : (headerETag?.trimmingCharacters(in: .whitespacesAndNewlines) ?? "")
        let version = (policy["version"] as? NSNumber)?.intValue ?? 1

        let excludedObj = policy["excludedApps"] as? [String: Any]
        let excludedApps = stringSet(excludedObj?["ios"], maxCount: maxApps, maxLength: maxAppIdLength)

        let dualObj = policy["dualCaptureApps"] as? [String: Any]
        let dualApps = stringSet(dualObj?["ios"], maxCount: maxApps, maxLength: maxAppIdLength)

        let notifObj = policy["notificationFilter"] as? [String: Any]
        let notifExcluded = stringSet(notifObj?["excludedAppIds"], maxCount: maxApps, maxLength: maxAppIdLength)
        let notifPatterns = stringList(notifObj?["blockedPatterns"], maxCount: maxPatterns, maxLength: maxPatternLength)

        let cadenceObj = policy["captureCadence"] as? [String: Any]
        let minInterval = (cadenceObj?["screenshotMinIntervalMs"] as? NSNumber)?.int64Value ?? 15_000
        let dedupeMode = (cadenceObj?["defaultImageDedupeMode"] as? String) ?? "balanced"

        return CentralCapturePolicy(
            version: version,
            revision: revision,
            etag: resolvedETag,
            fetchedAtMs: fetchedAtMs,
            excludedApps: excludedApps,
            dualCaptureApps: dualApps,
            notificationExcludedAppIds: notifExcluded,
            notificationBlockedPatterns: notifPatterns,
            screenshotMinIntervalMs: minInterval,
            defaultImageDedupeMode: dedupeMode
        )
    }

    private static func stringSet(_ raw: Any?, maxCount: Int, maxLength: Int) -> Set<String> {
        Set(stringList(raw, maxCount: maxCount, maxLength: maxLength))
    }

    private static func stringList(_ raw: Any?, maxCount: Int, maxLength: Int) -> [String] {
        guard let array = raw as? [Any] else { return [] }
        var out: [String] = []
        out.reserveCapacity(min(array.count, maxCount))
        for item in array.prefix(maxCount) {
            guard let text = item as? String else { continue }
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty && trimmed.count <= maxLength {
                out.append(trimmed)
            }
        }
        return out
    }
}

/// Deterministic privacy exclusion checks shared across iOS capture paths,
/// aligned with Android's `CapturePolicySync.mergeExcludedPackages` and `NotificationFilter`.
public enum CapturePolicyEvaluator {
    public static func mergeExcludedApps(local: Set<String>, central: CentralCapturePolicy) -> Set<String> {
        if central.excludedApps.isEmpty { return local }
        return local.union(central.excludedApps)
    }

    public static func isAppExcluded(
        _ appId: String?,
        localExcluded: Set<String> = [],
        policy: CentralCapturePolicy
    ) -> Bool {
        guard let raw = appId?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
            return false
        }
        let target = raw.lowercased()
        let merged = mergeExcludedApps(local: localExcluded, central: policy)
        return merged.contains { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == target }
    }

    public static func matchesBlockedPattern(text: String, patterns: [String]) -> Bool {
        guard !patterns.isEmpty, !text.isEmpty else { return false }
        for raw in patterns {
            let pattern = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if pattern.isEmpty || pattern.count > 200 { continue }
            if pattern.count >= 2 && pattern.hasPrefix("/") && pattern.hasSuffix("/") {
                let expr = String(pattern.dropFirst().dropLast())
                if let regex = try? NSRegularExpression(pattern: expr, options: [.caseInsensitive, .anchorsMatchLines]),
                   regex.firstMatch(in: text, range: NSRange(text.startIndex..<text.endIndex, in: text)) != nil {
                    return true
                }
            } else if text.range(of: pattern, options: [.caseInsensitive]) != nil {
                return true
            }
        }
        return false
    }

    public static func shouldDropNotification(
        appId: String,
        title: String?,
        text: String?,
        localExcluded: Set<String> = [],
        policy: CentralCapturePolicy
    ) -> Bool {
        if isAppExcluded(appId, localExcluded: localExcluded, policy: policy) { return true }
        let normalizedApp = appId.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if !normalizedApp.isEmpty && policy.notificationExcludedAppIds.contains(where: { $0.lowercased() == normalizedApp }) {
            return true
        }
        let combined = [title, text].compactMap { $0 }.joined(separator: "\n")
        return matchesBlockedPattern(text: combined, patterns: policy.notificationBlockedPatterns)
    }

    public static func shouldExclude(
        capture: CaptureUpload,
        localExcluded: Set<String> = [],
        policy: CentralCapturePolicy
    ) -> Bool {
        if isAppExcluded(capture.appId, localExcluded: localExcluded, policy: policy) {
            return true
        }
        if capture.source == .notification {
            let notification = capture.metadata?.notification
            return shouldDropNotification(
                appId: capture.appId ?? "",
                title: notification?.title,
                text: notification?.text,
                localExcluded: localExcluded,
                policy: policy
            )
        }
        if capture.source == .screen, let ocr = capture.ocrText, !ocr.isEmpty {
            return matchesBlockedPattern(text: ocr, patterns: policy.notificationBlockedPatterns)
        }
        return false
    }
}

/// File-backed atomic store for the last valid synchronized capture policy.
public final class CapturePolicyStore: @unchecked Sendable {
    private let fileURL: URL
    private let fileManager: FileManager
    private let lock = NSLock()
    private var cached: CentralCapturePolicy?

    public init(directoryURL: URL, fileManager: FileManager = .default) {
        self.fileURL = directoryURL.appendingPathComponent("capture-policy.json")
        self.fileManager = fileManager
    }

    public func read() -> CentralCapturePolicy {
        lock.lock()
        defer { lock.unlock() }
        if let cached { return cached }
        guard fileManager.fileExists(atPath: fileURL.path),
              let data = try? Data(contentsOf: fileURL),
              let decoded = try? JSONDecoder().decode(CentralCapturePolicy.self, from: data)
        else {
            cached = .default
            return .default
        }
        cached = decoded
        return decoded
    }

    public func save(_ policy: CentralCapturePolicy) throws {
        lock.lock()
        defer { lock.unlock() }
        try fileManager.createDirectory(at: fileURL.deletingLastPathComponent(), withIntermediateDirectories: true)
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        try encoder.encode(policy).write(to: fileURL, options: .atomic)
        cached = policy
    }

    public func clear() throws {
        lock.lock()
        defer { lock.unlock() }
        if fileManager.fileExists(atPath: fileURL.path) {
            try fileManager.removeItem(at: fileURL)
        }
        cached = nil
    }
}

/// Coordinates periodic ETag-revalidated synchronization of Central's capture policy.
public actor CapturePolicySync {
    public static let defaultIntervalMs: Int64 = 5 * 60 * 1000

    private let store: CapturePolicyStore
    private let fetch: @Sendable (String?) async throws -> CapturePolicyFetchResult
    private let minIntervalMs: Int64

    public init(
        store: CapturePolicyStore,
        minIntervalMs: Int64 = CapturePolicySync.defaultIntervalMs,
        fetch: @escaping @Sendable (String?) async throws -> CapturePolicyFetchResult
    ) {
        self.store = store
        self.minIntervalMs = max(0, minIntervalMs)
        self.fetch = fetch
    }

    public init(store: CapturePolicyStore, client: CentralClient, minIntervalMs: Int64 = CapturePolicySync.defaultIntervalMs) {
        self.init(store: store, minIntervalMs: minIntervalMs) { etag in
            try await client.fetchCapturePolicy(ifNoneMatch: etag)
        }
    }

    public func current() -> CentralCapturePolicy {
        store.read()
    }

    /// Fetches a fresh policy when due. Returns `true` when refreshed (200 or 304),
    /// `false` when skipped (interval not elapsed) or failed (retains last valid cached policy).
    @discardableResult
    public func syncIfDue(
        force: Bool = false,
        nowMs: Int64 = Int64(Date().timeIntervalSince1970 * 1000)
    ) async -> Bool {
        let existing = store.read()
        if !force && existing.fetchedAtMs > 0 && nowMs - existing.fetchedAtMs < minIntervalMs {
            return false
        }
        let ifNoneMatch = existing.etag.isEmpty ? nil : existing.etag
        do {
            switch try await fetch(ifNoneMatch) {
            case .notModified:
                try store.save(existing.withFetchedAt(nowMs))
                return true
            case .updated(let data, let headerETag):
                let parsed = try CapturePolicyParser.parseEnvelope(data: data, headerETag: headerETag, fetchedAtMs: nowMs)
                try store.save(parsed)
                return true
            }
        } catch {
            return false
        }
    }
}
