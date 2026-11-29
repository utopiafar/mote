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
    var canSend: Bool { (try? Binding.current()) != nil }
    private let logger = Logger(subsystem: "dev.mote.ios", category: "send-pipeline")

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
