import Foundation

/// One server-declared plugin page projected from `GET /api/ui/plugin-pages`.
/// Matches Android's `CentralPluginPage` contract so newly installed server
/// plugins surface automatically on iOS without rebuilding the IPA.
public struct CentralPluginPage: Codable, Equatable, Identifiable, Sendable {
    public let pageId: String
    public let packageId: String
    public let buildId: String?
    public let label: String
    public let navLabel: String?
    public let icon: String?
    public let route: String
    public let group: String?
    public let pinnable: Bool?
    public let enabled: Bool

    public var id: String { pageId }
    public var compactLabel: String {
        let trimmed = navLabel?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return trimmed.isEmpty ? label : trimmed
    }

    public init(
        pageId: String,
        packageId: String,
        buildId: String? = nil,
        label: String,
        navLabel: String? = nil,
        icon: String? = nil,
        route: String,
        group: String? = nil,
        pinnable: Bool? = true,
        enabled: Bool
    ) {
        self.pageId = pageId
        self.packageId = packageId
        self.buildId = buildId
        self.label = label
        self.navLabel = navLabel
        self.icon = icon
        self.route = route
        self.group = group
        self.pinnable = pinnable
        self.enabled = enabled
    }
}

public struct CentralPluginPagesSnapshot: Codable, Equatable, Sendable {
    public let schemaVersion: Int
    public let revision: Int64
    public let pinnedPages: [String]
    public let pages: [CentralPluginPage]

    public var enabledPages: [CentralPluginPage] {
        pages.filter { $0.enabled && CentralWebRouteGuard.isSafeHashRoute($0.route) }
    }

    public var quickAccessPages: [CentralPluginPage] {
        let byId = Dictionary(uniqueKeysWithValues: enabledPages.map { ($0.pageId, $0) })
        let pinned = pinnedPages.compactMap { byId[$0] }
        if !pinned.isEmpty { return pinned }
        return enabledPages.filter { $0.group == "insight" }
    }
}

public struct CentralWebAuthPayload: Codable, Equatable, Sendable {
    public let baseUrl: String
    public let token: String

    public init(baseUrl: String, token: String) {
        self.baseUrl = baseUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        self.token = token
    }
}

public struct CentralWebCaptureStatusPayload: Codable, Equatable, Sendable {
    public let capturing: Bool
    public let paused: Bool
    public let pendingUploads: Int
    public let policyRevision: Int64?

    public init(capturing: Bool, paused: Bool, pendingUploads: Int, policyRevision: Int64? = nil) {
        self.capturing = capturing
        self.paused = paused
        self.pendingUploads = max(0, pendingUploads)
        self.policyRevision = policyRevision
    }
}

public enum CentralWebBridgeMessage: Equatable, Sendable {
    case goBack
    case themeChange(String)
    case startRecording
    case share(title: String?, text: String?, url: String?)
    case haptic(String)
}

public enum CentralWebRouteGuard {
    public static let bundledScheme = "mote-app"
    public static let bundledOrigin = "mote-app://local"

    private static let safeRouteRegex = try! NSRegularExpression(pattern: #"^#/[A-Za-z0-9._/?=&%-]{1,256}$"#)

    public static func isSafeHashRoute(_ route: String) -> Bool {
        let range = NSRange(route.startIndex..<route.endIndex, in: route)
        guard safeRouteRegex.firstMatch(in: route, range: range) != nil else { return false }
        if route.contains("..") { return false }
        if route.range(of: "loginTicket", options: [.caseInsensitive]) != nil { return false }
        return true
    }

    public static func isAllowedOrigin(url: URL, serverUrl: String) -> Bool {
        if url.scheme?.lowercased() == bundledScheme && url.host?.lowercased() == "local" {
            return true
        }
        guard let origin = URL(string: serverUrl),
              let scheme = url.scheme?.lowercased(),
              let originScheme = origin.scheme?.lowercased(),
              (scheme == "http" || scheme == "https"),
              scheme == originScheme,
              url.host?.lowercased() == origin.host?.lowercased(),
              url.user == nil, url.password == nil
        else { return false }
        let port = url.port ?? (scheme == "https" ? 443 : 80)
        let originPort = origin.port ?? (originScheme == "https" ? 443 : 80)
        return port == originPort
    }

    public static func resolveBundledRelativePath(for requestURL: URL) -> String? {
        guard requestURL.scheme?.lowercased() == bundledScheme else { return nil }
        let raw = requestURL.path
        if raw.contains("..") || raw.contains("\\") || raw.contains("\0") { return nil }
        let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        return trimmed.isEmpty ? "index.html" : trimmed
    }

    public static func mimeType(forPath path: String) -> String {
        switch (path as NSString).pathExtension.lowercased() {
        case "html", "htm": "text/html"
        case "js", "mjs": "text/javascript"
        case "css": "text/css"
        case "json": "application/json"
        case "svg": "image/svg+xml"
        case "png": "image/png"
        case "jpg", "jpeg": "image/jpeg"
        case "webp": "image/webp"
        case "ico": "image/x-icon"
        case "woff2": "font/woff2"
        case "woff": "font/woff"
        default: "application/octet-stream"
        }
    }

    public static func buildShellURL(
        serverUrl: String,
        route: String,
        dark: Bool,
        lang: String,
        embedMode: String = "shell",
        useBundled: Bool
    ) -> URL? {
        let safeRoute = isSafeHashRoute(route) ? route : "#/chat"
        let theme = dark ? "dark" : "light"
        let normalizedLang = lang.lowercased().hasPrefix("en") ? "en" : "zh-CN"
        let mode = embedMode == "mobile" ? "mobile" : "shell"
        let base = useBundled ? bundledOrigin : serverUrl.trimmingCharacters(in: .whitespacesAndNewlines).trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !base.isEmpty else { return nil }
        return URL(string: "\(base)/?embed=\(mode)&theme=\(theme)&lang=\(normalizedLang)\(safeRoute)")
    }
}

public enum CentralWebBridgeScript {
    public static let messageHandlerName = "moteNative"

    public static func makeBootstrapJS(
        auth: CentralWebAuthPayload?,
        captureStatus: CentralWebCaptureStatusPayload
    ) -> String {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        let authLiteral = encodeJSLiteral(auth.flatMap { try? encoder.encode($0) })
        let statusLiteral = encodeJSLiteral(try? encoder.encode(captureStatus))
        return """
        (function(){
          var auth = \(authLiteral);
          var status = \(statusLiteral);
          var post = function(action, payload){
            try {
              var h = window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(messageHandlerName);
              if (h) h.postMessage(Object.assign({ action: action }, payload || {}));
            } catch(_) {}
          };
          window.moteNative = Object.freeze({
            platform: 'ios',
            version: '1',
            getAuthConfig: function(){ return auth; },
            goBack: function(){ post('goBack'); return true; },
            onThemeChange: function(theme){ post('themeChange', { theme: String(theme || '') }); },
            startRecording: function(){ post('startRecording'); return true; },
            share: function(payload){ post('share', payload || {}); return true; },
            haptic: function(style){ post('haptic', { style: String(style || 'light') }); },
            captureStatus: function(){ return status; }
          });
        })();
        """
    }

    private static func encodeJSLiteral(_ data: Data?) -> String {
        guard let data, var text = String(data: data, encoding: .utf8) else { return "null" }
        text = text.replacingOccurrences(of: "</", with: "<\\/")
        text = text.replacingOccurrences(of: "\u{2028}", with: "\\u2028")
        text = text.replacingOccurrences(of: "\u{2029}", with: "\\u2029")
        return text
    }

    public static func parseIncomingMessage(_ body: Any) -> CentralWebBridgeMessage? {
        guard let dict = body as? [String: Any], let action = dict["action"] as? String else { return nil }
        switch action {
        case "goBack":
            return .goBack
        case "themeChange":
            guard let theme = dict["theme"] as? String, theme == "light" || theme == "dark" else { return nil }
            return .themeChange(theme)
        case "startRecording":
            return .startRecording
        case "share":
            return .share(
                title: dict["title"] as? String,
                text: dict["text"] as? String,
                url: dict["url"] as? String
            )
        case "haptic":
            let style = (dict["style"] as? String) ?? "light"
            return .haptic(style)
        default:
            return nil
        }
    }
}
