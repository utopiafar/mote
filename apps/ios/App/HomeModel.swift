import Foundation
import MoteCentral
import MoteCore
import MoteStorage
import Observation

/// Local facts tests can inject without touching disk. Production refresh
/// still reads the connection, draft and send-queue through `LocalState`.
struct HomeLocalState: Sendable {
    let connection: StoredConnection?
    let hasDraft: Bool
    let pendingCount: Int

    init(connection: StoredConnection?, hasDraft: Bool, pendingCount: Int) {
        self.connection = connection
        self.hasDraft = hasDraft
        self.pendingCount = pendingCount
    }
}

/// Loads the saved connection, the single draft and durable local records.
/// Central rows remain scoped to the connection that supplied them.
/// Calendar needs and archived discoveries are independent reads and do not
/// replace local saved rows.
@MainActor
@Observable
final class HomeModel {
    typealias LocalStateLoader = @MainActor () -> HomeLocalState
    typealias InsightLoader = @MainActor (StoredConnection) async throws -> [InsightReport]
    typealias OriginalsLoader = @MainActor (StoredConnection) async throws -> [CapturePreview]
    typealias CalendarNeedsLoader = @MainActor (StoredConnection) async throws -> [HomeHighlight]

    private(set) var presentation: HomePresentation
    @ObservationIgnored private(set) var refreshStartedAt: Date?

    private let calendar: Calendar
    private let now: @MainActor () -> Date
    private let session: URLSession
    private let connectionProvider: () -> StoredConnection?
    private let localStateLoader: () -> LocalState
    private let insightLoader: InsightLoader
    private let originalsLoader: OriginalsLoader?
    private let calendarNeedsLoader: CalendarNeedsLoader?
    private var centralOriginals: (readAt: Date, items: [HomeOriginal])?
    private var centralConnection: StoredConnection?
    private var scheduleHighlights: (readAt: Date, items: [HomeHighlight])?
    private var discoveryHighlights: [HomeHighlight] = []
    private var refreshGeneration = 0

    init(calendar: Calendar = .current, session: URLSession = .shared, fileManager: FileManager = .default,
         now: @escaping @MainActor () -> Date = { Date() },
         localState: LocalStateLoader? = nil, insightLoader: InsightLoader? = nil,
         originalsLoader: OriginalsLoader? = nil, calendarNeedsLoader: CalendarNeedsLoader? = nil) {
        self.calendar = calendar
        self.now = now
        self.session = session
        let injected = localState != nil || insightLoader != nil || originalsLoader != nil
        if let localState {
            self.connectionProvider = { localState().connection }
            self.localStateLoader = {
                let injectedState = localState()
                return LocalState(
                    connection: injectedState.connection,
                    hasDraft: injectedState.hasDraft,
                    pendingCount: injectedState.pendingCount,
                    originals: []
                )
            }
        } else {
            // Recheck access without decoding drafts and queued attachments on every page.
            let readConnection = { try? MoteStorage.connectionStore(fileManager: fileManager).read() }
            self.connectionProvider = readConnection
            self.localStateLoader = { Self.readLocalState(connection: readConnection(), fileManager: fileManager) }
        }
        self.insightLoader = insightLoader ?? { connection in
            let client = try CentralClient(serverUrl: connection.serverUrl, token: connection.token, session: session)
            return try await client.insights(limit: 30).items
        }
        self.originalsLoader = originalsLoader
        if injected && calendarNeedsLoader == nil {
            self.calendarNeedsLoader = { _ in [] }
        } else {
            self.calendarNeedsLoader = calendarNeedsLoader
        }
        let local = self.localStateLoader()
        centralConnection = local.connection
        presentation = Self.makePresentation(
            local: local, central: [], highlights: [], calendar: calendar
        )
    }

    private func resetCentral(for connection: StoredConnection?) {
        centralConnection = connection
        centralOriginals = nil
        scheduleHighlights = nil
        discoveryHighlights = []
    }

    private func isCurrent(_ connection: StoredConnection, _ generation: Int, error: Error? = nil) -> Bool {
        // A late failure must not invalidate a newer refresh, even for the same connection.
        guard generation == refreshGeneration else { return false }
        let denied = error.map(InsightPresentation.isDenied) ?? false
        if connectionProvider() != connection || denied {
            refreshGeneration += 1
            resetCentral(for: nil)
            render(localStateLoader())
            return false
        }
        return !Task.isCancelled && !(error is CancellationError) && (error as? URLError)?.code != .cancelled
    }

    func refresh() async {
        guard !Task.isCancelled else { return }
        refreshStartedAt = now()
        refreshGeneration += 1
        let generation = refreshGeneration
        let local = localStateLoader()
        if centralConnection != local.connection {
            resetCentral(for: local.connection)
        }
        render(local)

        guard let connection = local.connection else { return }

        do {
            let items: [CapturePreview]
            if let originalsLoader {
                items = try await originalsLoader(connection)
            } else {
                let client = try CentralClient(
                    serverUrl: connection.serverUrl, token: connection.token, session: session
                )
                items = try await client.originals(limit: 30).items
            }
            guard isCurrent(connection, generation) else { return }
            centralOriginals = (now(), items.prefix(30).map { Self.original(from: $0, now: now) })
            render(local)
        } catch {
            guard isCurrent(connection, generation, error: error) else { return }
        }

        do {
            let needs: [HomeHighlight]
            if let calendarNeedsLoader {
                needs = try await calendarNeedsLoader(connection)
            } else {
                let client = try CentralClient(serverUrl: connection.serverUrl, token: connection.token, session: session)
                // The scan may issue several requests before returning the home highlights.
                let actions = try await CalendarNeeds.scan { @MainActor @Sendable cursor in
                    guard self.isCurrent(connection, generation) else { throw CancellationError() }
                    return try await client.calendarActions(cursor: cursor)
                }
                needs = CalendarActionPolicy.homeHighlights(actions)
            }
            guard isCurrent(connection, generation) else { return }
            scheduleHighlights = (now(), Array(needs.prefix(CalendarNeeds.shown)))
            render(local)
        } catch {
            guard isCurrent(connection, generation, error: error) else { return }
        }

        // A non-authorization failure in the archive clears only discovery.
        do {
            let insights = try await insightLoader(connection)
            guard isCurrent(connection, generation) else { return }
            discoveryHighlights = InsightPresentation.featured(insights).flatMap {
                InsightPresentation.homeHighlight($0, calendar: calendar)
            }.map { [$0] } ?? []
            render(local)
        } catch {
            guard isCurrent(connection, generation, error: error) else { return }
            discoveryHighlights = []
            render(local)
        }
    }

    private struct LocalState {
        let connection: StoredConnection?
        let hasDraft: Bool
        let pendingCount: Int
        let originals: [HomeOriginal]
    }

    private static func readLocalState(connection: StoredConnection?, fileManager: FileManager) -> LocalState {
        let hasDraft = (try? MoteStorage.editorDraftStore(fileManager: fileManager).load())
            .map { !$0.isEmpty } ?? false
        let items = (try? MoteStorage.sendQueue(fileManager: fileManager).pending()) ?? []
        return LocalState(
            connection: connection,
            hasDraft: hasDraft,
            pendingCount: items.count,
            originals: localOriginals(items)
        )
    }

    private func render(_ local: LocalState) {
        // Foreground refresh renders once before awaiting either Central read.
        let current = now()
        func expired(_ readAt: Date) -> Bool {
            let age = current.timeIntervalSince(readAt)
            return age < 0 || age >= 86_400 || !calendar.isDate(readAt, inSameDayAs: current)
        }
        if let readAt = centralOriginals?.readAt, expired(readAt) { centralOriginals = nil }
        if let readAt = scheduleHighlights?.readAt, expired(readAt) { scheduleHighlights = nil }

        presentation = Self.makePresentation(
            local: local,
            central: centralOriginals?.items ?? [],
            highlights: (scheduleHighlights?.items ?? []) + discoveryHighlights,
            calendar: calendar
        )
    }

    private static func makePresentation(
        local: LocalState,
        central: [HomeOriginal],
        highlights: [HomeHighlight] = [],
        calendar: Calendar
    ) -> HomePresentation {
        let connected = local.connection != nil
        // Capture start belongs to IOS09/IOS10. Until that pipeline exists the
        // shared mapping is told the truth: capture is not enabled or live.
        let facts = CaptureStatusFacts(
            connection: connected ? .connected : .unconfigured,
            captureEnabled: false,
            captureLive: false,
            syncState: connected ? (local.pendingCount > 0 ? .waiting : .idle) : .unconfigured,
            pending: local.pendingCount
        )
        return HomePresentation(
            facts: facts,
            hasDraft: local.hasDraft,
            highlights: highlights,
            originals: HomeFeed.merge(local: local.originals, central: central, origin: local.connection?.serverUrl ?? ""),
            calendar: calendar
        )
    }

    private static func localOriginals(_ items: [SendQueueItem]) -> [HomeOriginal] {
        items.compactMap { item -> HomeOriginal? in
            guard let capture = try? JSONDecoder().decode(CaptureUpload.self, from: item.payload),
                  let capturedAt = CentralTimestamp.parse(capture.capturedAt)
            else { return nil }
            let kind = kindLabel(for: capture)
            return HomeOriginal(
                id: capture.id,
                deviceId: capture.deviceId,
                capturedAt: capturedAt,
                title: title(for: capture),
                detail: HomeFeed.detail(capturedAt: capturedAt, kind: kind, saved: true),
                thumbnail: capture.imageBase64.flatMap { Data(base64Encoded: $0) },
                saved: true,
                archiveOrigin: item.archiveOrigin
            )
        }
        .sorted {
            if $0.capturedAt == $1.capturedAt { return $0.id > $1.id }
            return $0.capturedAt > $1.capturedAt
        }
        .prefix(30)
        .map { $0 }
    }

    private static func original(from preview: CapturePreview, now: @MainActor () -> Date) -> HomeOriginal {
        let capturedAt = CentralTimestamp.parse(preview.capturedAt) ?? now()
        return HomeOriginal(
            id: preview.id,
            deviceId: preview.deviceId,
            capturedAt: capturedAt,
            title: title(for: preview),
            detail: HomeFeed.detail(capturedAt: capturedAt, kind: kindLabel(for: preview), saved: false),
            thumbnail: nil
        )
    }

    private static func title(for preview: CapturePreview) -> String {
        firstLine([preview.textPreview, preview.windowTitle, preview.appName]) ?? sourceLabel(preview.source)
    }

    private static func title(for capture: CaptureUpload) -> String {
        firstLine([
            capture.ocrText,
            capture.metadata?.noteOrigin?.text,
            capture.windowTitle,
            capture.appName,
        ]) ?? sourceLabel(capture.source)
    }

    private static func firstLine(_ candidates: [String?]) -> String? {
        for candidate in candidates {
            guard let line = candidate?.split(whereSeparator: \.isNewline).first else { continue }
            let trimmed = String(line).trimmingCharacters(in: .whitespaces)
            if !trimmed.isEmpty { return String(trimmed.prefix(80)) }
        }
        return nil
    }

    private static func kindLabel(for preview: CapturePreview) -> String {
        if preview.source == .media, preview.durationMs > 0 {
            let seconds = preview.durationMs / 1000
            return String(format: "录音 %d:%02d", seconds / 60, seconds % 60)
        }
        return sourceLabel(preview.source)
    }

    private static func kindLabel(for capture: CaptureUpload) -> String {
        if capture.source == .media, capture.durationMs > 0 {
            let seconds = capture.durationMs / 1000
            return String(format: "录音 %d:%02d", seconds / 60, seconds % 60)
        }
        return sourceLabel(capture.source)
    }

    private static func sourceLabel(_ source: CaptureSource) -> String {
        switch source {
        case .note: "记录"
        case .screen: "截图"
        case .uiPage: "网页"
        case .activity: "活动"
        case .media: "媒体"
        case .notification: "通知"
        case .deviceEvent: "设备事件"
        case .file: "文件"
        case .calendar, .event: "日程"
        case .message: "消息"
        case .metric: "指标"
        case .memory: "记忆"
        }
    }
}
