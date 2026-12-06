import Foundation
import MoteCore
import MoteStorage
import Observation

/// Reads and clears the one saved connection shown by 设置 › 连接与设备.
@MainActor
@Observable
final class SettingsModel {
    private(set) var connection: StoredConnection?

    private let fileManager: FileManager
    #if DEBUG
    private let usesPreview: Bool
    #endif

    init(fileManager: FileManager = .default) {
        self.fileManager = fileManager
        #if DEBUG
        usesPreview = false
        #endif
        connection = (try? MoteStorage.connectionStore(fileManager: fileManager).read()) ?? nil
    }

    #if DEBUG
    init(previewConnection: StoredConnection?) {
        fileManager = .default
        usesPreview = true
        connection = previewConnection
    }
    #endif

    func refresh() {
        #if DEBUG
        guard !usesPreview else { return }
        #endif
        connection = (try? MoteStorage.connectionStore(fileManager: fileManager).read()) ?? nil
    }

    func disconnect() {
        #if DEBUG
        guard !usesPreview else {
            connection = nil
            return
        }
        #endif
        try? MoteStorage.connectionStore(fileManager: fileManager).clear()
        connection = nil
    }

    var presentation: ConnectionDevicePresentation {
        ConnectionDevicePresentation(
            serverUrl: connection?.serverUrl,
            scope: connection?.scope,
            deviceName: connection?.deviceName,
            connectedAt: connection?.connectedAt
        )
    }
}
