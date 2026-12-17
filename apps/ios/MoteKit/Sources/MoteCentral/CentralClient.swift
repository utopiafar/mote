import Foundation
import MoteStorage

public enum CentralError: Error, Equatable {
    case invalidInvitation
    case invitationExpired
    case invalidEndpoint
    case invalidRequest
    case invalidResponse
    case incompatibleProtocol
    case unsupportedPlatform
    case http(status: Int, code: String?)
}

public struct ConversationIdentity: Codable, Equatable, Sendable {
    public let id: String
}

public struct CentralClient: Sendable {
    public static let protocolVersion = "1"

    public let serverUrl: String
    private let token: String
    private let session: URLSession

    public init(serverUrl: String, token: String, session: URLSession = .shared) throws {
        self.serverUrl = try CentralEndpoint.normalize(serverUrl)
        self.token = token
        self.session = session
    }

    public static func redeem(invitation: ConnectionInvitation, deviceId: String, deviceName: String,
                              session: URLSession = .shared) async throws -> DeviceCredential {
        guard invitation.platforms?.contains(.ios) == true else { throw CentralError.unsupportedPlatform }
        guard !deviceId.isEmpty, !deviceName.isEmpty, let expires = CentralTimestamp.parse(invitation.expiresAt), expires > Date() else {
            throw CentralError.invalidRequest
        }
        let client = try CentralClient(serverUrl: invitation.serverUrl, token: "", session: session)
        let request = RedemptionRequest(code: invitation.code, deviceId: deviceId, deviceName: deviceName, platform: .ios)
        let credential: DeviceCredential = try await client.request("POST", "/api/connections/redeem", body: request, authenticated: false)
        guard credential.serverUrl == invitation.serverUrl, credential.scope == "owner",
              !credential.token.isEmpty, !credential.credentialId.isEmpty else { throw CentralError.invalidResponse }
        return credential
    }

    public func verify(deviceId: String, credentialId: String) async throws -> ConnectionIdentity {
        let identity: ConnectionIdentity = try await request("GET", "/api/connections/self")
        guard identity.node.protocol.supportsMote() else { throw CentralError.incompatibleProtocol }
        guard identity.credential.id == credentialId, identity.credential.scope == "owner",
              identity.credential.deviceId == deviceId, identity.credential.platform == .ios,
              identity.credential.serverUrl == serverUrl, identity.capabilities.ingest
        else { throw CentralError.invalidResponse }
        return identity
    }

    public func sendHeartbeat(_ heartbeat: Heartbeat) async throws -> HeartbeatAcknowledgement {
        try await request("POST", "/api/devices/heartbeat", body: heartbeat)
    }

    /// Fetch Central's unified capture policy scoped to iOS, supporting conditional ETag revalidation.
    public func fetchCapturePolicy(ifNoneMatch: String? = nil) async throws -> CapturePolicyFetchResult {
        var request = try makeRequest(
            "GET",
            "/api/capture-policy",
            query: [URLQueryItem(name: "platform", value: "ios")],
            authenticated: true
        )
        if let ifNoneMatch, !ifNoneMatch.isEmpty {
            request.setValue(ifNoneMatch, forHTTPHeaderField: "If-None-Match")
        }
        let (data, response) = try await session.data(for: request, delegate: RejectRedirects.shared)
        guard let http = response as? HTTPURLResponse else { throw CentralError.invalidResponse }
        if http.statusCode == 304 {
            return .notModified
        }
        guard (200..<300).contains(http.statusCode) else {
            throw CentralError.http(status: http.statusCode, code: Self.failureCode(data))
        }
        let headerETag = http.value(forHTTPHeaderField: "ETag")
        return .updated(data: data, etag: headerETag)
    }

    @discardableResult
    public func upload(_ capture: CaptureUpload) async throws -> CaptureReceipt {
        try await upload(payload: JSONEncoder().encode(capture))
    }

    @discardableResult
    public func upload(payload: Data) async throws -> CaptureReceipt {
        var request = try captureUploadRequest()
        request.httpBody = payload
        return try await perform(request)
    }

    func captureUploadRequest() throws -> URLRequest {
        var request = try makeRequest("POST", "/api/captures", query: [], authenticated: true)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.setValue("2", forHTTPHeaderField: "X-Mote-Ingress-Version")
        return request
    }

    public func reconcile(deviceId: String, ids: [String]) async throws -> CaptureReconciliation {
        try await request("POST", "/api/capture-browser/reconcile",
                          body: CaptureReconciliationRequest(deviceId: deviceId, ids: ids))
    }

    public func originals(after: String? = nil, before: String? = nil, source: CaptureSource? = nil,
                          cursor: String? = nil, limit: Int = 30) async throws -> CentralPage<CapturePreview> {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let after { query.append(URLQueryItem(name: "after", value: after)) }
        if let before { query.append(URLQueryItem(name: "before", value: before)) }
        if let source { query.append(URLQueryItem(name: "source", value: source.rawValue)) }
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return try await request("GET", "/api/capture-browser", query: query)
    }

    public func original(id: UUID) async throws -> OriginalRecord {
        try await request("GET", "/api/capture-browser/\(id.uuidString.lowercased())")
    }

    public func originalFile(id: UUID) async throws -> OriginalFileView {
        let pathID = id.uuidString.lowercased()
        let file: OriginalFileView = try await request("GET", "/api/files/\(pathID)/view")
        guard file.captureId == pathID else { throw CentralError.invalidResponse }
        return file
    }

    public func originalFileText(id: UUID, offset: Int = 0) async throws -> OriginalFilePage {
        try await request("GET", "/api/files/\(id.uuidString.lowercased())/chunks",
                          query: [URLQueryItem(name: "offset", value: String(offset))])
    }

    public func originalFileImage(id: UUID) async throws -> Data {
        var request = try originalFileContentRequest(id: id)
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        let (data, response) = try await session.data(for: request, delegate: RejectRedirects.shared)
        if let http = response as? HTTPURLResponse, http.statusCode == 200,
           http.mimeType == "application/octet-stream", !data.isEmpty {
            // Central serves archived non-audio bytes as attachments. ImageIO
            // still validates the actual format before displaying anything.
            return data
        }
        return try Self.image(data: data, response: response)
    }

    public func downloadOriginalAudio(id: UUID) async throws -> URL {
        var request = try originalFileContentRequest(id: id)
        request.setValue("audio/*", forHTTPHeaderField: "Accept")
        let (temporary, response) = try await session.download(for: request, delegate: RejectRedirects.shared)
        guard let http = response as? HTTPURLResponse, (200..<300).contains(http.statusCode),
              http.mimeType?.lowercased().hasPrefix("audio/") == true else {
            try? FileManager.default.removeItem(at: temporary)
            throw CentralError.invalidResponse
        }
        #if os(iOS)
        do {
            try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: temporary.path)
        } catch {
            try? FileManager.default.removeItem(at: temporary)
            throw error
        }
        #endif
        return temporary
    }

    private func originalFileContentRequest(id: UUID) throws -> URLRequest {
        var request = try makeRequest("GET", "/api/files/\(id.uuidString.lowercased())/content",
                                      query: [], authenticated: true)
        request.cachePolicy = .reloadIgnoringLocalCacheData
        return request
    }

    /// The full screenshot or photo behind an original, from the route Web and Android read.
    public func originalImage(id: UUID) async throws -> Data {
        var request = try makeRequest("GET", "/api/capture-browser/\(id.uuidString.lowercased())/image",
                                      query: [], authenticated: true)
        request.setValue("image/*", forHTTPHeaderField: "Accept")
        #if os(iOS)
        try? MoteStorage.runtimeLog().record(.requestStarted)
        #endif
        do {
            let (data, response) = try await session.data(for: request, delegate: RejectRedirects.shared)
            let image = try Self.image(data: data, response: response)
            #if os(iOS)
            try? MoteStorage.runtimeLog().record(.requestCompleted)
            #endif
            return image
        } catch {
            #if os(iOS)
            try? MoteStorage.runtimeLog().record(.requestFailed)
            #endif
            throw error
        }
    }

    /// The calendar suggestions and delivery targets the owner review pages read.
    public func calendarActions(cursor: Int = 0) async throws -> CalendarActionPage {
        try await request("GET", "/api/actions", query: [URLQueryItem(name: "cursor", value: String(cursor))])
    }

    func confirmCalendarAction(id: String, request confirmation: CalendarActionConfirmation) async throws -> CalendarAction {
        guard let id = UUID(uuidString: id) else { throw CentralError.invalidRequest }
        return try await request("POST", "/api/actions/\(id.uuidString.lowercased())/confirm", body: confirmation)
    }

    func dismissCalendarAction(id: String, version: Int) async throws -> CalendarAction {
        guard let id = UUID(uuidString: id) else { throw CentralError.invalidRequest }
        return try await request("POST", "/api/actions/\(id.uuidString.lowercased())/dismiss", body: CalendarDismissal(version: version))
    }

    @discardableResult
    public func deleteOriginal(id: UUID, expectedKind: OriginalDeletionKind) async throws -> DeletionReceipt {
        let pathID = id.uuidString.lowercased()
        let current = try await original(id: id)
        guard current.id == pathID, current.deletion?.available == true,
              current.deletion?.kind == expectedKind
        else { throw OriginalDeletionError.unavailable }
        let receipt: DeletionReceipt = try await request("DELETE", "/api/captures/\(pathID)")
        try OriginalDeletion.requireCompleted(receipt)
        return receipt
    }

    public func mainConversation() async throws -> ConversationIdentity {
        try await request("GET", "/api/conversations/main")
    }

    public func conversation(id: UUID, cursor: String? = nil, limit: Int = 20) async throws -> Conversation {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let cursor { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return try await request("GET", "/api/conversations/\(id.uuidString.lowercased())", query: query)
    }

    public func memories(query: String? = nil, tier: String? = nil, kind: String? = nil,
                         status: String? = nil, cursor: String? = nil,
                         limit: Int = 30) async throws -> CentralPage<MemorySummary> {
        var queryItems = [URLQueryItem(name: "limit", value: String(limit))]
        for (name, value) in [("query", query), ("tier", tier), ("kind", kind), ("status", status), ("cursor", cursor)] {
            if let value { queryItems.append(URLQueryItem(name: name, value: value)) }
        }
        return try await request("GET", "/api/memories", query: queryItems)
    }

    public func memory(id: UUID) async throws -> MemoryRecord {
        try await request("GET", "/api/memories/\(id.uuidString.lowercased())")
    }

    public func memoryEvidence(id: UUID) async throws -> MemoryEvidencePage {
        try await request("GET", "/api/memories/\(id.uuidString.lowercased())/evidence")
    }

    /// The same owner correction route and body as the web and Android detail.
    @discardableResult
    public func correctMemory(id: UUID, request correction: MemoryCorrectionRequest) async throws -> MemoryRecord {
        try await request("POST", "/api/memories/\(id.uuidString.lowercased())/correct", body: correction)
    }

    /// The same owner DELETE as the web and Android detail. Central keeps the
    /// original evidence; the receipt only describes the memory erasure.
    @discardableResult
    public func deleteMemory(id: UUID) async throws -> MemoryDeleteReceipt {
        try await request("DELETE", "/api/memories/\(id.uuidString.lowercased())")
    }

    /// Existing owner library browse used by the web and native library lists.
    public func library(query: String? = nil, after: String? = nil, before: String? = nil,
                        cursor: String? = nil, limit: Int = 30) async throws -> LibraryBrowsePage {
        var queryItems = [URLQueryItem(name: "limit", value: String(limit))]
        for (name, value) in [("query", query), ("after", after), ("before", before), ("cursor", cursor)] {
            if let value, !value.isEmpty { queryItems.append(URLQueryItem(name: name, value: value)) }
        }
        return try await request("GET", "/api/library/browse", query: queryItems)
    }

    /// The same context-tree catalog Android reads before its memory filters.
    public func contextTrees() async throws -> ContextTreeCatalog {
        try await request("GET", "/api/context-trees")
    }

    /// `level=detail` is the existing memory list mode that includes the
    /// statement; it does not add a new data access path.
    public func memoryRecords(query: String? = nil, includeHistory: Bool = false,
                              cursor: String? = nil, limit: Int = 30) async throws -> CentralPage<MemoryRecord> {
        var queryItems = [
            URLQueryItem(name: "level", value: "detail"),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        if let query, !query.isEmpty { queryItems.append(URLQueryItem(name: "query", value: query)) }
        if includeHistory { queryItems.append(URLQueryItem(name: "includeHistory", value: "true")) }
        if let cursor, !cursor.isEmpty { queryItems.append(URLQueryItem(name: "cursor", value: cursor)) }
        return try await request("GET", "/api/memories", query: queryItems)
    }

    /// One filtered memory page from the existing context-tree route. The
    /// route returns overview rows; the caller reads each exact memory body.
    public func memoryContextPage(treeID: String, nodeID: String, query: String? = nil,
                                  includeHistory: Bool = false, cursor: String? = nil,
                                  limit: Int = 30) async throws -> CentralPage<MemorySummary> {
        var queryItems = [URLQueryItem(name: "limit", value: String(limit))]
        if let query, !query.isEmpty { queryItems.append(URLQueryItem(name: "query", value: query)) }
        if includeHistory { queryItems.append(URLQueryItem(name: "includeHistory", value: "true")) }
        if let cursor, !cursor.isEmpty { queryItems.append(URLQueryItem(name: "cursor", value: cursor)) }
        return try await request("GET", "/api/context-trees/\(treeID)/nodes/\(nodeID)", query: queryItems)
    }

    /// Literal capture search used by the library page and Android's search.
    /// The caller reads each exact capture body only when it needs row details.
    public func contextSearch(query: String, after: String? = nil, before: String? = nil,
                              cursor: String? = nil, limit: Int = 20) async throws -> ContextSearchPage {
        var queryItems = [
            URLQueryItem(name: "query", value: query),
            URLQueryItem(name: "limit", value: String(limit)),
        ]
        for (name, value) in [("after", after), ("before", before), ("cursor", cursor)] {
            if let value, !value.isEmpty { queryItems.append(URLQueryItem(name: name, value: value)) }
        }
        return try await request("GET", "/api/context/search", query: queryItems)
    }

    /// Archived insight history. This is a read of reports Central already
    /// saved; the client never asks Central to generate one.
    public func insights(limit: Int = 30, cursor: String? = nil) async throws -> CentralPage<InsightReport> {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let cursor, !cursor.isEmpty { query.append(URLQueryItem(name: "cursor", value: cursor)) }
        return try await request("GET", "/api/insights", query: query)
    }

    /// One saved insight by its result identity, the same route Android reads.
    public func insight(id: String) async throws -> InsightReport {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-._~"))
        let encoded = id.addingPercentEncoding(withAllowedCharacters: allowed) ?? id
        return try await request("GET", "/api/insights/\(encoded)")
    }

    /// Server-declared plugin UI pages projected from Central without rebuilding the app.
    public func pluginPages() async throws -> CentralPluginPagesSnapshot {
        try await request("GET", "/api/ui/plugin-pages")
    }

    func request<Response: Decodable>(_ method: String, _ path: String,
                                      query: [URLQueryItem] = [], authenticated: Bool = true) async throws -> Response {
        try await perform(try makeRequest(method, path, query: query, authenticated: authenticated))
    }

    func request<Body: Encodable, Response: Decodable>(_ method: String, _ path: String,
                                                       query: [URLQueryItem] = [], body: Body,
                                                       authenticated: Bool = true) async throws -> Response {
        var request = try makeRequest(method, path, query: query, authenticated: authenticated)
        request.httpBody = try JSONEncoder().encode(body)
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        return try await perform(request)
    }

    func streamBytes(_ path: String) async throws -> (URLSession.AsyncBytes, URLResponse) {
        var request = try makeRequest("GET", path, query: [], authenticated: true)
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        return try await session.bytes(for: request, delegate: RejectRedirects.shared)
    }

    private func makeRequest(_ method: String, _ path: String, query: [URLQueryItem], authenticated: Bool) throws -> URLRequest {
        guard var components = URLComponents(string: serverUrl + path) else { throw CentralError.invalidEndpoint }
        if !query.isEmpty { components.queryItems = query }
        guard let url = components.url else { throw CentralError.invalidEndpoint }
        var request = URLRequest(url: url)
        request.httpMethod = method
        request.setValue("application/json", forHTTPHeaderField: "Accept")
        request.setValue(Self.protocolVersion, forHTTPHeaderField: "X-Mote-Protocol-Version")
        if authenticated { request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization") }
        return request
    }

    private func perform<Response: Decodable>(_ request: URLRequest) async throws -> Response {
        #if os(iOS)
        try? MoteStorage.runtimeLog().record(.requestStarted)
        #endif
        do {
            let (data, response) = try await session.data(for: request, delegate: RejectRedirects.shared)
            let decoded: Response = try Self.decode(data: data, response: response)
            #if os(iOS)
            try? MoteStorage.runtimeLog().record(.requestCompleted)
            #endif
            return decoded
        } catch {
            #if os(iOS)
            try? MoteStorage.runtimeLog().record(.requestFailed)
            #endif
            throw error
        }
    }

    static func decode<Response: Decodable>(data: Data, response: URLResponse) throws -> Response {
        guard let http = response as? HTTPURLResponse else { throw CentralError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            throw CentralError.http(status: http.statusCode, code: Self.failureCode(data))
        }
        do { return try JSONDecoder().decode(Response.self, from: data) }
        catch { throw CentralError.invalidResponse }
    }

    /// Image bytes only: an error page or JSON body never reaches the image decoder.
    static func image(data: Data, response: URLResponse) throws -> Data {
        guard let http = response as? HTTPURLResponse else { throw CentralError.invalidResponse }
        guard (200..<300).contains(http.statusCode) else {
            throw CentralError.http(status: http.statusCode, code: Self.failureCode(data))
        }
        guard http.mimeType?.lowercased().hasPrefix("image/") == true, !data.isEmpty else { throw CentralError.invalidResponse }
        return data
    }

    private static func failureCode(_ data: Data) -> String? {
        guard let value = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        for candidate in [value["reason"], value["code"], (value["error"] as? [String: Any])?["code"], value["error"]] {
            if let code = candidate as? String,
               code.range(of: #"^[a-z][a-z0-9_.-]{0,99}$"#, options: .regularExpression) != nil { return code }
        }
        return nil
    }
}

private final class RejectRedirects: NSObject, URLSessionTaskDelegate {
    static let shared = RejectRedirects()

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}

private struct RedemptionRequest: Codable {
    let code: String
    let deviceId: String
    let deviceName: String
    let platform: CentralPlatform
}

private struct CalendarDismissal: Codable {
    let version: Int
}
