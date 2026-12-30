import MoteCentral
import MoteCore
import MoteDesign
import MoteStorage
import SwiftUI
import UIKit
import WebKit

/// Serves the bundled offline Central Web static assets from `App/Resources/mote-web`
/// over the custom `mote-app://local` scheme so ES modules and IndexedDB work
/// cleanly inside `WKWebView` with zero public network requests.
private final class MoteBundledSchemeHandler: NSObject, WKURLSchemeHandler {
    private let rootURL: URL

    init(rootURL: URL) {
        self.rootURL = rootURL.standardizedFileURL
    }

    func webView(_ webView: WKWebView, start urlSchemeTask: any WKURLSchemeTask) {
        guard let url = urlSchemeTask.request.url,
              let relative = CentralWebRouteGuard.resolveBundledRelativePath(for: url)
        else {
            urlSchemeTask.didFailWithError(URLError(.badURL))
            return
        }
        let fileURL = rootURL.appendingPathComponent(relative).standardizedFileURL
        guard fileURL.path.hasPrefix(rootURL.path),
              FileManager.default.fileExists(atPath: fileURL.path),
              let data = try? Data(contentsOf: fileURL)
        else {
            let response = HTTPURLResponse(url: url, statusCode: 404, httpVersion: "HTTP/1.1", headerFields: nil)!
            urlSchemeTask.didReceive(response)
            urlSchemeTask.didFinish()
            return
        }
        let mime = CentralWebRouteGuard.mimeType(forPath: relative)
        let response = URLResponse(url: url, mimeType: mime, expectedContentLength: data.count, textEncodingName: "utf-8")
        urlSchemeTask.didReceive(response)
        urlSchemeTask.didReceive(data)
        urlSchemeTask.didFinish()
    }

    func webView(_ webView: WKWebView, stop urlSchemeTask: any WKURLSchemeTask) {}
}

@MainActor
private final class CentralWebViewHolder: ObservableObject {
    weak var webView: WKWebView?
    var onBack: (@MainActor () -> Void)?

    func handleBack(orDismiss dismiss: (@MainActor () -> Void)? = nil) {
        let fallbackDismiss = dismiss ?? onBack ?? {}
        guard let webView else { fallbackDismiss(); return }
        webView.evaluateJavaScript("window.__moteHandleBack ? !!window.__moteHandleBack() : false") { [weak self, weak webView] result, _ in
            let handled = (result as? Bool) ?? ((result as? NSNumber)?.boolValue ?? false)
            Task { @MainActor in
                if handled { return }
                guard let self, let webView, self.webView === webView else { return }
                if webView.canGoBack {
                    webView.goBack()
                } else {
                    (self.onBack ?? fallbackDismiss)()
                }
            }
        }
    }

    func reload() {
        webView?.reload()
    }
}

private struct CentralWebViewRepresentable: UIViewRepresentable {
    let url: URL
    let isDark: Bool
    let serverUrl: String
    let bootstrapJS: String
    let bundledRoot: URL?
    let holder: CentralWebViewHolder
    let onBack: @MainActor () -> Void
    let onGoBack: @MainActor () -> Void
    let onStartRecording: (@MainActor () -> Void)?
    let onShare: @MainActor (String?, String?, String?) -> Void
    let onError: @MainActor (String?) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(
            holder: holder,
            serverUrl: serverUrl,
            isDark: isDark,
            onGoBack: onGoBack,
            onStartRecording: onStartRecording,
            onShare: onShare,
            onError: onError
        )
    }

    func makeUIView(context: Context) -> WKWebView {
        let controller = WKUserContentController()
        let script = WKUserScript(source: bootstrapJS, injectionTime: .atDocumentStart, forMainFrameOnly: true)
        controller.addUserScript(script)
        controller.add(context.coordinator, name: CentralWebBridgeScript.messageHandlerName)

        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.websiteDataStore = .default()
        config.allowsInlineMediaPlayback = true
        if let bundledRoot {
            config.setURLSchemeHandler(MoteBundledSchemeHandler(rootURL: bundledRoot), forURLScheme: CentralWebRouteGuard.bundledScheme)
        }

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        webView.allowsBackForwardNavigationGestures = true
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.contentInsetAdjustmentBehavior = .never
        holder.webView = webView
        holder.onBack = onBack
        context.coordinator.holder = holder
        context.coordinator.appliedDark = isDark
        context.coordinator.initialURLDark = isDark
        webView.load(URLRequest(url: url))
        return webView
    }

    func updateUIView(_ webView: WKWebView, context: Context) {
        holder.webView = webView
        holder.onBack = onBack
        context.coordinator.holder = holder
        context.coordinator.serverUrl = serverUrl
        context.coordinator.onGoBack = onGoBack
        context.coordinator.onStartRecording = onStartRecording
        context.coordinator.onShare = onShare
        context.coordinator.onError = onError
        if context.coordinator.appliedDark != isDark {
            context.coordinator.appliedDark = isDark
            if !context.coordinator.didFinishInitialNavigation {
                context.coordinator.pendingThemeSyncAfterLoad = true
            }
            context.coordinator.applyTheme(isDark, to: webView)
        }
    }

    static func dismantleUIView(_ webView: WKWebView, coordinator: Coordinator) {
        webView.configuration.userContentController.removeScriptMessageHandler(forName: CentralWebBridgeScript.messageHandlerName)
        if coordinator.holder?.webView === webView {
            coordinator.holder?.webView = nil
        }
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        weak var holder: CentralWebViewHolder?
        var serverUrl: String
        var appliedDark: Bool
        var initialURLDark: Bool
        var didFinishInitialNavigation = false
        var pendingThemeSyncAfterLoad = false
        var onGoBack: @MainActor () -> Void
        var onStartRecording: (@MainActor () -> Void)?
        var onShare: @MainActor (String?, String?, String?) -> Void
        var onError: @MainActor (String?) -> Void

        init(
            holder: CentralWebViewHolder,
            serverUrl: String,
            isDark: Bool,
            onGoBack: @escaping @MainActor () -> Void,
            onStartRecording: (@MainActor () -> Void)?,
            onShare: @escaping @MainActor (String?, String?, String?) -> Void,
            onError: @escaping @MainActor (String?) -> Void
        ) {
            self.holder = holder
            self.serverUrl = serverUrl
            self.appliedDark = isDark
            self.initialURLDark = isDark
            self.onGoBack = onGoBack
            self.onStartRecording = onStartRecording
            self.onShare = onShare
            self.onError = onError
        }

        func applyTheme(_ isDark: Bool, to webView: WKWebView) {
            let scheme = isDark ? "dark" : "light"
            let bg = isDark ? "#1c1b1a" : "#f7f5f1"
            let js = """
            (function(s, bg){
              try { sessionStorage.setItem('mote.embed.theme', s); } catch(_) {}
              var r = document.documentElement;
              if (r) {
                r.dataset.colorScheme = s;
                r.style.colorScheme = s;
                r.style.backgroundColor = bg;
              }
              var m = document.querySelector('meta[name="theme-color"]');
              if (m) m.content = bg;
              try { window.dispatchEvent(new CustomEvent('mote:embed-theme', { detail: { scheme: s } })); } catch(_) {}
            })('\(scheme)', '\(bg)');
            """
            webView.evaluateJavaScript(js, completionHandler: nil)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == CentralWebBridgeScript.messageHandlerName,
                  let parsed = CentralWebBridgeScript.parseIncomingMessage(message.body)
            else { return }
            switch parsed {
            case .goBack:
                onGoBack()
            case .themeChange:
                break
            case .startRecording:
                onStartRecording?()
            case .share(let title, let text, let url):
                onShare(title, text, url)
            case .haptic(let style):
                triggerHaptic(style)
            }
        }

        private func triggerHaptic(_ style: String) {
            if style == "selection" {
                let gen = UISelectionFeedbackGenerator()
                gen.selectionChanged()
            } else {
                let feedback: UIImpactFeedbackGenerator.FeedbackStyle = switch style {
                case "heavy": .heavy
                case "medium": .medium
                default: .light
                }
                UIImpactFeedbackGenerator(style: feedback).impactOccurred()
            }
        }

        func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction) async -> WKNavigationActionPolicy {
            guard let target = navigationAction.request.url else { return .cancel }
            if CentralWebRouteGuard.isAllowedOrigin(url: target, serverUrl: serverUrl) {
                return .allow
            }
            if navigationAction.navigationType == .linkActivated,
               let scheme = target.scheme?.lowercased(),
               scheme == "http" || scheme == "https" {
                await UIApplication.shared.open(target)
            }
            return .cancel
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
            onError(nil)
            didFinishInitialNavigation = true
            if pendingThemeSyncAfterLoad || appliedDark != initialURLDark {
                pendingThemeSyncAfterLoad = false
                applyTheme(appliedDark, to: webView)
            }
        }

        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) {
            let nsError = error as NSError
            if nsError.code == NSURLErrorCancelled { return }
            onError("无法加载中央页面，请检查连接后重试。")
        }
    }
}

/// Unified in-app Central Web shell for iOS. Loads the bundled offline Web build
/// (`mote-web/index.html`) when packaged, or falls back to the paired Central URL,
/// injecting `window.moteNative` so the full workbench and all server-declared
/// plugin pages (including the 4 insight plugins) run natively inside the app.
struct CentralWebShellView: View {
    let route: String
    let title: String
    var embedMode: String = "shell"
    var onBack: @MainActor () -> Void
    var onOpenConnection: (@MainActor () -> Void)? = nil
    var onStartRecording: (@MainActor () -> Void)? = nil

    @Environment(\.colorScheme) private var colorScheme
    @StateObject private var holder = CentralWebViewHolder()
    @State private var errorMessage: String?

    static func destinationIdentity(route: String, embedMode: String, serverUrl: String? = nil) -> String {
        if let serverUrl {
            return "\(serverUrl)|\(embedMode)|\(route)"
        }
        return "\(embedMode)|\(route)"
    }

    var body: some View {
        let connection = (try? MoteStorage.connectionStore().read()) ?? nil
        let bundledRoot = Bundle.main.url(forResource: "index", withExtension: "html", subdirectory: "mote-web")?
            .deletingLastPathComponent()
        let isDark = colorScheme == .dark
        MoteAdaptiveScreen { layout in
            if let connection,
               let targetURL = CentralWebRouteGuard.buildShellURL(
                   serverUrl: connection.serverUrl,
                   route: route,
                   dark: isDark,
                   lang: Locale.preferredLanguages.first ?? "zh-CN",
                   embedMode: embedMode,
                   useBundled: bundledRoot != nil
               ) {
                let destinationID = Self.destinationIdentity(
                    route: route,
                    embedMode: embedMode,
                    serverUrl: connection.serverUrl
                )
                let pending = (try? MoteStorage.sendQueue().pending().count) ?? 0
                let policyRev = AppSendPipeline.shared.currentCapturePolicy().revision
                let auth = CentralWebAuthPayload(baseUrl: connection.serverUrl, token: connection.token)
                let status = CentralWebCaptureStatusPayload(
                    capturing: !MoteSendPause.isPaused(),
                    paused: MoteSendPause.isPaused(),
                    pendingUploads: pending,
                    policyRevision: policyRev > 0 ? policyRev : nil
                )
                let js = CentralWebBridgeScript.makeBootstrapJS(auth: auth, captureStatus: status)
                let useLeadingRail = embedMode == "shell" && layout.isCompactHeight
                let chromeLayout = useLeadingRail
                    ? AnyLayout(HStackLayout(spacing: 0))
                    : AnyLayout(VStackLayout(spacing: 0))

                chromeLayout {
                    connectedChrome(useLeadingRail: useLeadingRail)

                    ZStack(alignment: .top) {
                        CentralWebViewRepresentable(
                            url: targetURL,
                            isDark: isDark,
                            serverUrl: connection.serverUrl,
                            bootstrapJS: js,
                            bundledRoot: bundledRoot,
                            holder: holder,
                            onBack: onBack,
                            onGoBack: { holder.handleBack(orDismiss: onBack) },
                            onStartRecording: onStartRecording,
                            onShare: { title, text, url in presentShare(title: title, text: text, url: url) },
                            onError: { errorMessage = $0 }
                        )
                        .id(destinationID)
                        if let errorMessage {
                            MoteNotice(tone: .warning, icon: .alert, title: errorMessage, actionTitle: "重试") {
                                self.errorMessage = nil
                                holder.reload()
                            }
                            .padding(MoteMetrics.pageMargin)
                        }
                    }
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .onChange(of: destinationID) { _, _ in
                    errorMessage = nil
                }
                .background(MoteDesignTokens.background.color.ignoresSafeArea())
            } else {
                VStack(spacing: 0) {
                    HStack(spacing: 8) {
                        MoteIconButton(icon: .back, label: "返回") {
                            holder.handleBack(orDismiss: onBack)
                        }
                        Text(title)
                            .font(MoteFont.body.weight(.semibold))
                            .foregroundStyle(MoteDesignTokens.ink.color)
                            .lineLimit(1)
                        Spacer(minLength: 0)
                    }
                    .padding(.horizontal, 6)
                    .frame(height: 44)
                    .background(MoteDesignTokens.surface.color)

                    VStack(spacing: 12) {
                        MoteMark()
                        Text("尚未连接中央")
                            .font(MoteFont.title)
                            .foregroundStyle(MoteDesignTokens.ink.color)
                        if let onOpenConnection {
                            MoteCapsuleButton("连接 Mote", style: .primary, action: onOpenConnection)
                        }
                    }
                    .padding(24)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
                .background(MoteDesignTokens.background.color.ignoresSafeArea())
            }
        }
    }

    @ViewBuilder
    private func connectedChrome(useLeadingRail: Bool) -> some View {
        if useLeadingRail {
            // In compact-height phone landscape, place native navigation in a slim leading rail
            // so the back control never overlaps WebView navigation and steals zero vertical height
            // from the WebView when the software keyboard is open.
            HStack(spacing: 0) {
                VStack(spacing: 4) {
                    MoteIconButton(icon: .back, label: "返回") {
                        holder.handleBack(orDismiss: onBack)
                    }
                    MoteIconButton(icon: .refresh, label: "刷新") {
                        errorMessage = nil
                        holder.reload()
                    }
                    Spacer(minLength: 0)
                }
                .padding(.vertical, 4)
                .frame(width: 48)
                .frame(maxHeight: .infinity)
                .background(MoteDesignTokens.surface.color.ignoresSafeArea(edges: [.leading, .vertical]))

                Rectangle()
                    .fill(MoteDesignTokens.hair.color)
                    .frame(width: MoteDesignTokens.Dimens.borderWidth)
                    .ignoresSafeArea(edges: .vertical)
            }
        } else {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    MoteIconButton(icon: .back, label: "返回") {
                        holder.handleBack(orDismiss: onBack)
                    }
                    Text(title)
                        .font(MoteFont.body.weight(.semibold))
                        .foregroundStyle(MoteDesignTokens.ink.color)
                        .lineLimit(1)
                    Spacer(minLength: 0)
                    MoteIconButton(icon: .refresh, label: "刷新") {
                        errorMessage = nil
                        holder.reload()
                    }
                }
                .padding(.horizontal, 6)
                .frame(height: 44)
                .background(MoteDesignTokens.surface.color)

                Rectangle()
                    .fill(MoteDesignTokens.hair.color)
                    .frame(height: MoteDesignTokens.Dimens.borderWidth)
            }
        }
    }

    private func presentShare(title: String?, text: String?, url: String?) {
        let items: [Any] = [text, url.flatMap(URL.init(string:)) ?? url, title].compactMap { $0 }
        guard !items.isEmpty,
              let scene = UIApplication.shared.connectedScenes.first as? UIWindowScene,
              let root = scene.windows.first(where: \.isKeyWindow)?.rootViewController
        else { return }
        var top = root
        while let presented = top.presentedViewController { top = presented }
        let sheet = UIActivityViewController(activityItems: items, applicationActivities: nil)
        if let popover = sheet.popoverPresentationController {
            popover.sourceView = top.view
            popover.sourceRect = CGRect(x: top.view.bounds.midX, y: top.view.bounds.midY, width: 1, height: 1)
            popover.permittedArrowDirections = []
        }
        top.present(sheet, animated: true)
    }
}
