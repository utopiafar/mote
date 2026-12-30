import SwiftUI
import UniformTypeIdentifiers
import MoteCentral
import MoteDesign
import MoteStorage

struct ConnectionView: View {
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var screen: Screen = .start
    @State private var invitation: ConnectionInvitation?
    @State private var notice: String?
    @State private var isImporting = false
    @State private var deviceName = "我的 iPhone"
    @State private var pendingCount: Int?
    @State private var connectionState: ConnectionState = .ready
    @State private var connected = false
    @State private var scanCutoutRect: CGRect = .zero
    @FocusState private var editingDeviceName: Bool

    private enum Screen { case start, scan, confirm }
    private enum ConnectionState { case ready, connecting, failed }

    var body: some View {
        MoteAdaptiveScreen { layout in
            ZStack {
                MoteDesignTokens.background.color.ignoresSafeArea()
                switch screen {
                case .start: startScreen(layout)
                case .scan: scanScreen(layout)
                case .confirm: confirmationScreen(layout)
                }
            }
        }
        .onAppear(perform: prepare)
        .fileImporter(isPresented: $isImporting, allowedContentTypes: [.json, .plainText, .data]) { result in
            if case .success(let url) = result { importInvitation(url) }
        }
        .alert("已连接", isPresented: $connected) {
            Button("完成") { screen = .start; invitation = nil; dismiss() }
        }
    }

    private func startScreen(_ layout: MoteAdaptiveLayout) -> some View {
        let contentLayout = layout.usesTwoPaneLayout
            ? AnyLayout(HStackLayout(alignment: .center, spacing: 36))
            : AnyLayout(VStackLayout(alignment: .leading, spacing: layout.isCompactHeight ? 18 : 28))

        return VStack(spacing: 0) {
            HStack {
                MoteIconButton(icon: .back, label: "返回") { dismiss() }
                Spacer()
            }
            .padding(.horizontal, 6)
            .frame(height: 44)

            ScrollView {
                VStack(spacing: 0) {
                    if !layout.isCompactHeight && !layout.usesTwoPaneLayout {
                        Spacer(minLength: 24)
                    }
                    contentLayout {
                        VStack(alignment: .leading, spacing: 18) {
                            MoteMark(size: 40)
                                .frame(width: 52, height: 52)
                                .background(MoteDesignTokens.surface.color, in: RoundedRectangle(cornerRadius: MoteDesignTokens.Dimens.radiusContainer, style: .continuous))
                                .overlay {
                                    RoundedRectangle(cornerRadius: MoteDesignTokens.Dimens.radiusContainer, style: .continuous)
                                        .strokeBorder(MoteDesignTokens.hair.color, lineWidth: MoteDesignTokens.Dimens.borderWidth)
                                }
                            Text("连接你的 Mote")
                                .font(.system(size: 26, weight: .semibold))
                                .tracking(-0.65)
                                .foregroundStyle(MoteDesignTokens.ink.color)
                        }
                        .frame(maxWidth: layout.usesTwoPaneLayout ? 300 : .infinity, alignment: .leading)
                        .padding(.horizontal, layout.usesTwoPaneLayout ? 0 : 4)
                        .padding(.top, layout.usesTwoPaneLayout || layout.isCompactHeight ? 8 : 24)

                        if !layout.usesTwoPaneLayout && !layout.isCompactHeight {
                            Spacer(minLength: 24)
                        }

                        VStack(spacing: 10) {
                            if let notice {
                                warning(notice, horizontalPadding: 0).padding(.bottom, 4)
                            }
                            MoteCapsuleButton("扫描二维码", icon: .qr, style: .primary, fullWidth: true) { screen = .scan }
                            MoteCapsuleButton("粘贴邀请", fullWidth: true) { pasteInvitation() }
                            MoteCapsuleButton("选择邀请文件", fullWidth: true) { isImporting = true }
                            Button {
                                if let url = URL(string: "https://github.com/utopiafar/mote/blob/main/docs/agent-install.md") { openURL(url) }
                            } label: {
                                Text("还没有自己的 Mote？")
                                    .font(MoteFont.action)
                                    .foregroundStyle(MoteDesignTokens.muted.color)
                                    .frame(maxWidth: .infinity, minHeight: 44)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                        }
                        .frame(maxWidth: layout.usesTwoPaneLayout ? 400 : layout.formMaxWidth)
                    }
                    .frame(maxWidth: layout.usesTwoPaneLayout ? 760 : layout.formMaxWidth)
                    .frame(maxWidth: .infinity, minHeight: max(0, layout.size.height - 88), alignment: layout.usesTwoPaneLayout ? .center : .bottom)
                    .padding(.horizontal, layout.pageMargin)
                    .padding(.bottom, 16)
                }
            }
            .scrollIndicators(.hidden)
        }
    }

    private func scanScreen(_ layout: MoteAdaptiveLayout) -> some View {
        let cutout = layout.scanFrameSize
        return ZStack {
            Color(red: 20 / 255, green: 19 / 255, blue: 18 / 255).ignoresSafeArea()
            QRScanner { text in acceptInvitation(text) }
                .ignoresSafeArea()
            GeometryReader { geometry in
                let maskFrame = geometry.frame(in: .global)
                let targetX = scanCutoutRect.width > 0 ? scanCutoutRect.midX - maskFrame.minX : geometry.size.width / 2
                let targetY = scanCutoutRect.width > 0 ? scanCutoutRect.midY - maskFrame.minY : geometry.size.height / 2
                let targetW = scanCutoutRect.width > 0 ? scanCutoutRect.width : cutout
                let targetH = scanCutoutRect.height > 0 ? scanCutoutRect.height : cutout
                ZStack {
                    Color.black.opacity(0.35)
                    RoundedRectangle(cornerRadius: 20)
                        .frame(width: targetW, height: targetH)
                        .position(x: targetX, y: targetY)
                        .blendMode(.destinationOut)
                }
                .compositingGroup()
            }
            .ignoresSafeArea().allowsHitTesting(false)
            VStack(spacing: 0) {
                HStack {
                    Button { screen = .start } label: {
                        MoteIcon(.close, size: 24).foregroundStyle(.white).frame(width: 44, height: 44)
                    }
                    .accessibilityLabel("关闭")
                    Spacer()
                }
                .padding(.leading, 6)
                .frame(height: 44)
                Spacer(minLength: 8)
                RoundedRectangle(cornerRadius: 20)
                    .strokeBorder(.white.opacity(0.9), lineWidth: 2)
                    .frame(width: cutout, height: cutout)
                    .onGeometryChange(for: CGRect.self) { proxy in
                        proxy.frame(in: .global)
                    } action: { newRect in
                        scanCutoutRect = newRect
                    }
                    .accessibilityHidden(true)
                Text("将二维码放入取景框")
                    .font(MoteFont.body).foregroundStyle(.white)
                    .padding(.top, layout.isCompactHeight ? 10 : 20)
                Spacer(minLength: 8)
                Button { pasteInvitation() } label: {
                    Text("粘贴邀请").font(MoteFont.action).foregroundStyle(.white)
                        .frame(maxWidth: .infinity, minHeight: 44).contentShape(Rectangle())
                }
                    .buttonStyle(.plain)
                    .overlay(Capsule().strokeBorder(.white.opacity(0.4), lineWidth: 1))
                    .frame(maxWidth: min(420, layout.formMaxWidth))
                    .padding(.horizontal, layout.pageMargin)
                    .padding(.bottom, 16)
            }
        }
    }

    private func confirmationScreen(_ layout: MoteAdaptiveLayout) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Button {
                    guard connectionState != .connecting else { return }
                    screen = .start; connectionState = .ready
                } label: {
                    Text("取消").font(MoteFont.action).foregroundStyle(MoteDesignTokens.muted.color)
                        .frame(width: 60, height: 44, alignment: .leading).contentShape(Rectangle())
                }
                    .buttonStyle(.plain)
                    .allowsHitTesting(connectionState != .connecting)
                    .accessibilityRepresentation {
                        Button("取消") { screen = .start; connectionState = .ready }
                            .disabled(connectionState == .connecting)
                    }
                Spacer(minLength: 0)
                Text("确认连接").font(MoteFont.appBar).foregroundStyle(MoteDesignTokens.ink.color)
                Spacer(minLength: 0)
                Color.clear.frame(width: 60, height: 44)
            }
            .padding(.horizontal, 16)
            .frame(height: 44)

            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    MoteGroup {
                        HStack(spacing: 12) {
                            MoteMark()
                            VStack(alignment: .leading, spacing: 1) {
                                Text(centralAddress).font(MoteFont.body).foregroundStyle(MoteDesignTokens.ink.color)
                                    .lineLimit(1)
                                Text("本人设备").font(MoteFont.secondary).foregroundStyle(MoteDesignTokens.muted.color)
                            }
                            Spacer()
                        }
                        .padding(.horizontal, 14)
                        .frame(minHeight: 64)
                    }
                    .padding(.top, 16)

                    VStack(alignment: .leading, spacing: 6) {
                        Text("设备名称").font(.system(size: 13, weight: .medium))
                            .foregroundStyle(MoteDesignTokens.muted.color).padding(.leading, 2)
                        TextField("我的 iPhone", text: $deviceName)
                            .font(MoteFont.body).foregroundStyle(MoteDesignTokens.ink.color)
                            .padding(.horizontal, 12).frame(height: 44)
                            .background(MoteDesignTokens.surface.color, in: RoundedRectangle(cornerRadius: 12))
                            .overlay(RoundedRectangle(cornerRadius: 12).strokeBorder(MoteDesignTokens.controlBorder.color, lineWidth: 1))
                            .accessibilityLabel("设备名称")
                            .focused($editingDeviceName)
                            .submitLabel(.done)
                            .onSubmit { editingDeviceName = false }
                            .disabled(connectionState == .connecting)
                    }
                    .padding(.top, 20)

                    MoteGroup {
                        HStack {
                            Text("连接后发送").foregroundStyle(MoteDesignTokens.ink.color)
                            Spacer()
                            Text(pendingCount.map { "\($0) 条记录" } ?? "暂时无法读取")
                                .foregroundStyle(MoteDesignTokens.muted.color)
                        }
                        .font(MoteFont.body).padding(.horizontal, 14).frame(minHeight: 44)
                    }
                    .padding(.top, 20)
                }
                .padding(.horizontal, layout.pageMargin)
                .padding(.bottom, 16)
                .moteReadableColumn(maxWidth: layout.formMaxWidth)
            }
            .scrollIndicators(.hidden)
            .scrollDismissesKeyboard(.interactively)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 12) {
                if connectionState == .failed {
                    warning(notice ?? "连接未完成", horizontalPadding: 0)
                }
                MoteCapsuleButton(connectionLabel, style: .primary, fullWidth: true) { connect() }
                    .compositingGroup()
                    .opacity(connectionState == .connecting ? 0.55 : 1)
                    .disabled(connectionState != .connecting && pendingCount == nil)
                    .allowsHitTesting(connectionState != .connecting)
                    .accessibilityRepresentation {
                        Button(connectionLabel) { connect() }
                            .disabled(connectionState == .connecting || pendingCount == nil)
                    }
            }
            .padding(.horizontal, layout.pageMargin)
            .padding(.top, 10)
            .padding(.bottom, 12)
            .moteReadableColumn(maxWidth: layout.formMaxWidth)
            .background(MoteDesignTokens.background.color)
        }
    }

    private var centralAddress: String {
        guard let value = invitation?.serverUrl, let components = URLComponents(string: value) else { return "" }
        guard let host = components.host else { return value }
        return components.port.map { "\(host):\($0)" } ?? host
    }

    private var connectionLabel: String {
        switch connectionState {
        case .ready: "确认连接"
        case .connecting: "正在连接…"
        case .failed: "重试"
        }
    }

    private func warning(_ text: String, horizontalPadding: CGFloat = 16) -> some View {
        Text(text).font(MoteFont.body).foregroundStyle(MoteDesignTokens.ink.color)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .padding(.leading, 16).padding(.trailing, 8)
            .background(MoteDesignTokens.warningTint.color, in: Capsule())
            .padding(.horizontal, horizontalPadding)
            .accessibilityAddTraits(.isStaticText)
    }

    private func prepare() {
        #if DEBUG && targetEnvironment(simulator)
        if let count = ProcessInfo.processInfo.environment["MOTE_TEST_QUEUE_ITEMS"].flatMap(Int.init),
           let queue = try? sendQueue() {
            for item in (try? queue.pending()) ?? [] { try? queue.acknowledge(id: item.id) }
            for index in 0..<max(0, count) { _ = try? queue.enqueue(Data("generated \(index)".utf8)) }
        }
        pendingCount = readPendingCount()
        if let value = ProcessInfo.processInfo.environment["MOTE_TEST_PASTE"] {
            UIPasteboard.general.string = value
        }
        if let value = ProcessInfo.processInfo.environment["MOTE_TEST_FILE"],
           let directory = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first {
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try? Data(value.utf8).write(to: directory.appendingPathComponent("Mote-invitation.json"), options: .atomic)
        }
        if let state = ProcessInfo.processInfo.environment["MOTE_TEST_STATE"] {
            switch state {
            case "invalid": notice = "邀请已失效"
            case "scan": screen = .scan
            case "confirm", "connecting", "failed":
                if let input = ProcessInfo.processInfo.environment["MOTE_TEST_INVITATION"] {
                    acceptInvitation(input)
                    if state == "connecting" { connectionState = .connecting }
                    if state == "failed" { connectionState = .failed; notice = "连接未完成" }
                }
            default: break
            }
        }
        #else
        pendingCount = readPendingCount()
        #endif
    }

    private func readPendingCount() -> Int? {
        #if DEBUG && targetEnvironment(simulator)
        if let count = ProcessInfo.processInfo.environment["MOTE_TEST_PENDING"].flatMap(Int.init) { return count }
        #endif
        return try? sendQueue().pending().count
    }

    private func sendQueue() throws -> SendQueue {
        #if DEBUG && targetEnvironment(simulator)
        if ProcessInfo.processInfo.environment["MOTE_TEST_QUEUE_ITEMS"] != nil {
            return SendQueue(directoryURL: FileManager.default.temporaryDirectory.appendingPathComponent("MoteUITestQueue"))
        }
        #endif
        return try MoteStorage.sendQueue()
    }

    private func pasteInvitation() {
        guard let text = UIPasteboard.general.string else { screen = .start; notice = "邀请已失效"; return }
        acceptInvitation(text)
    }

    private func importInvitation(_ url: URL) {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        do {
            let file = try FileHandle(forReadingFrom: url)
            defer { try? file.close() }
            guard let data = try file.read(upToCount: ConnectionInvitation.maximumInputBytes + 1),
                  data.count <= ConnectionInvitation.maximumInputBytes,
                  let text = String(data: data, encoding: .utf8) else { throw CentralError.invalidInvitation }
            acceptInvitation(text)
        } catch {
            screen = .start; notice = "邀请已失效"
        }
    }

    private func acceptInvitation(_ text: String) {
        do {
            let value = try ConnectionInvitation.parse(text)
            guard value.platforms?.contains(.ios) == true else {
                screen = .start; notice = "此中央尚不支持 iOS，升级中央后重试"; return
            }
            invitation = value
            notice = nil
            connectionState = .ready
            pendingCount = readPendingCount()
            screen = .confirm
        } catch {
            screen = .start; notice = "邀请已失效"
        }
    }

    private func connect() {
        guard let invitation, connectionState != .connecting else { return }
        pendingCount = readPendingCount()
        guard let pendingCount else { return }
        let name = deviceName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !name.isEmpty, name.count <= 128 else { connectionState = .failed; notice = "设备名称无效"; return }
        connectionState = .connecting
        notice = nil
        Task {
            do {
                let store = try MoteStorage.connectionStore()
                let existing = try store.read()
                if let existing, existing.serverUrl != invitation.serverUrl, pendingCount > 0 {
                    connectionState = .failed; notice = "有待发送记录，无法更换中央"; return
                }
                let defaults = UserDefaults.standard
                let deviceId = existing?.deviceId ?? defaults.string(forKey: "mote.deviceId")
                    ?? UIDevice.current.identifierForVendor?.uuidString.lowercased() ?? UUID().uuidString.lowercased()
                defaults.set(deviceId, forKey: "mote.deviceId")
                let connection = try await ConnectionService.establish(invitation: invitation, deviceId: deviceId, deviceName: name)
                try store.save(StoredConnection(
                    serverUrl: connection.credential.serverUrl,
                    token: connection.credential.token,
                    credentialId: connection.credential.credentialId,
                    scope: connection.credential.scope,
                    deviceId: deviceId,
                    deviceName: name,
                    connectedAt: Date()
                ))
                connectionState = .ready
                connected = true
                await AppSendPipeline.shared.reconcileAndSend()
            } catch CentralError.unsupportedPlatform {
                screen = .start; notice = "此中央尚不支持 iOS，升级中央后重试"
            } catch {
                connectionState = .failed; notice = "连接未完成"
            }
        }
    }
}
