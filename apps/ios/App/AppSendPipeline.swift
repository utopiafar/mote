import Foundation
import MoteCentral
import MoteCore
import MoteStorage
import OSLog

@MainActor
final class AppSendPipeline {
    static let shared = AppSendPipeline()

    private struct Binding: Equatable, Sendable {
        let connection: StoredConnection
        let deviceId: String

        static func current() throws -> Binding? {
            guard let connection = try MoteStorage.connectionStore().read() else { return nil }
            // Existing installs placed the paired ID in the app's defaults.
            guard let id = connection.deviceId ?? UserDefaults.standard.string(forKey: "mote.deviceId"),
                  !id.isEmpty else { return nil }
            return Binding(connection: connection, deviceId: id)
        }
    }

    private var active: (binding: Binding, pipeline: SendPipeline)?
    private var policySync: (binding: Binding, sync: CapturePolicySync)?
    var canSend: Bool { (try? Binding.current()) != nil }
    private let logger = Logger(subsystem: "dev.mote.ios", category: "send-pipeline")

    func currentCapturePolicy() -> CentralCapturePolicy {
        guard let dir = try? MoteStorage.capturePolicyDirectoryURL() else { return .default }
        return CapturePolicyStore(directoryURL: dir).read()
    }

    func syncCapturePolicy(force: Bool = false) async {
        do {
            guard let binding = try Binding.current() else { policySync = nil; return }
            let sync: CapturePolicySync
            if let existing = policySync, existing.binding == binding {
                sync = existing.sync
            } else {
                let store = CapturePolicyStore(directoryURL: try MoteStorage.capturePolicyDirectoryURL())
                let client = try CentralClient(serverUrl: binding.connection.serverUrl, token: binding.connection.token)
                sync = CapturePolicySync(store: store, client: client)
                policySync = (binding, sync)
            }
            _ = await sync.syncIfDue(force: force)
        } catch {
            logger.debug("Capture policy sync skipped: \(String(describing: error), privacy: .private)")
        }
    }

    private func currentPipeline() throws -> SendPipeline? {
        guard let binding = try Binding.current() else { active = nil; return nil }
        if let active, active.binding == binding { return active.pipeline }
        let pipeline = try SendPipeline.background(queue: MoteStorage.sendQueue(),
            serverUrl: binding.connection.serverUrl, token: binding.connection.token, deviceId: binding.deviceId) {
                !MoteSendPause.isPaused() && (try? Binding.current()) == binding
            }
        active = (binding, pipeline)
        return pipeline
    }

    func reconcileAndSend() async {
        guard !MoteSendPause.isPaused() else { return }
        await syncCapturePolicy()
        do {
            guard let pipeline = try currentPipeline() else { return }
            try? MoteStorage.runtimeLog().record(.sendStarted)
            try await pipeline.reconcileAndSend()
            try? MoteStorage.runtimeLog().record(.sendCompleted)
        } catch {
            try? MoteStorage.runtimeLog().record(.sendFailed)
            logger.error("Reconciliation or upload scheduling failed: \(String(describing: error), privacy: .private)")
        }
    }

    func handleBackgroundEvents(identifier: String, completionHandler: @escaping () -> Void) {
        do {
            let queue = try MoteStorage.sendQueue()
            let session = try BackgroundUploadSession.shared(queue: queue, identifier: identifier)
            session.handleEvents(completionHandler: completionHandler)
        } catch {
            try? MoteStorage.runtimeLog().record(.backgroundRestoreFailed)
            logger.error("Could not restore the background upload session: \(String(describing: error), privacy: .private)")
            completionHandler()
        }
    }
}
