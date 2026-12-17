import Foundation
import MoteCentral
import MoteCore
import MoteStorage
import Observation

/// Reads the facts the "我的 Mote" menu can show today: the saved connection
/// and the durable send queue. Capture source problems arrive with the units
/// that own those sources; until then only send pause is visible.
@MainActor
@Observable
final class ProfileMenuModel {
    private(set) var captureStatus: MoteMenuStatus?
    private(set) var pluginPages: [CentralPluginPage] = []

    private let fileManager: FileManager
    #if DEBUG
    private let previewStatus: MoteMenuStatus?
    private let usesPreview: Bool
    #endif

    init(fileManager: FileManager = .default) {
        self.fileManager = fileManager
        #if DEBUG
        previewStatus = nil
        usesPreview = false
        #endif
        refresh()
    }

    #if DEBUG
    init(previewStatus: MoteMenuStatus?) {
        fileManager = .default
        self.previewStatus = previewStatus
        usesPreview = true
        captureStatus = previewStatus
    }
    #endif

    func refresh() {
        #if DEBUG
        guard !usesPreview else {
            captureStatus = previewStatus
            return
        }
        #endif
        let connection = (try? MoteStorage.connectionStore(fileManager: fileManager).read()) ?? nil
        let pending = (try? MoteStorage.sendQueue(fileManager: fileManager).pending().count) ?? 0
        let paused = MoteSendPause.isPaused()
        // iOS has no global capture switch: sources capture on their own. The
        // facts still go through the shared status mapping so the row and the
        // home notice always agree.
        let facts = CaptureStatusFacts(
            connection: connection == nil ? .unconfigured : .connected,
            captureEnabled: true,
            captureLive: true,
            syncState: paused ? .paused : (pending > 0 ? .waiting : .idle),
            pending: pending
        )
        captureStatus = MoteMenuPresentation(facts: facts).captureStatus
    }

    func refreshPluginPages() async {
        #if DEBUG
        guard !usesPreview else { return }
        #endif
        guard let connection = (try? MoteStorage.connectionStore(fileManager: fileManager).read()) ?? nil,
              let client = try? CentralClient(serverUrl: connection.serverUrl, token: connection.token),
              let snapshot = try? await client.pluginPages()
        else { return }
        pluginPages = snapshot.enabledPages
    }
}
