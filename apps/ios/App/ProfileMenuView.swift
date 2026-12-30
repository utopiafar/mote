import MoteCentral
import MoteCore
import MoteDesign
import MoteStorage
import SwiftUI
import UIKit

/// 我的 Mote: the settings hub home reaches from the top-left mark. Rows whose
/// screens belong to later units answer with the shared placeholder notice.
struct ProfileMenuView: View {
    enum Screen: Equatable {
        case menu
        case capture
        case settings
        case library
        case schedule
        case original(String)
        case discovery
        case centralWeb(route: String, title: String, embedMode: String)
    }

    private let onOpenConnection: (() -> Void)?
    private let onAsk: ((OriginalAskScope) -> Void)?
    @Environment(\.dismiss) private var dismiss
    @State private var screen: Screen
    @State private var model: ProfileMenuModel
    @State private var settingsModel: SettingsModel
    @State private var showingUnavailable = false

    init(
        model: ProfileMenuModel = ProfileMenuModel(),
        settingsModel: SettingsModel = SettingsModel(),
        screen: Screen = .menu,
        onOpenConnection: (() -> Void)? = nil,
        onAsk: ((OriginalAskScope) -> Void)? = nil
    ) {
        _model = State(initialValue: model)
        _settingsModel = State(initialValue: settingsModel)
        _screen = State(initialValue: screen)
        self.onOpenConnection = onOpenConnection
        self.onAsk = onAsk
    }

    private var isFullCanvasWebShell: Bool {
        if case .centralWeb(_, _, let embedMode) = screen, embedMode == "shell" {
            return true
        }
        return false
    }

    var body: some View {
        MoteAdaptiveScreen { layout in
            let showSidebar = layout.usesTwoPaneLayout && !isFullCanvasWebShell
            ZStack {
                MoteDesignTokens.background.color
                    .ignoresSafeArea()

                HStack(spacing: 0) {
                    if showSidebar {
                        menuPane(isSidebar: true)
                            .frame(width: layout.sidebarWidth)
                            .background(MoteDesignTokens.sidebar.color.ignoresSafeArea())
                        Rectangle()
                            .fill(MoteDesignTokens.hair.color)
                            .frame(width: MoteDesignTokens.Dimens.borderWidth)
                            .ignoresSafeArea()
                    }

                    detailPane(showingSidebar: showSidebar)
                        .frame(maxWidth: .infinity, maxHeight: .infinity)
                }
            }
        }
        .alert("此功能将在后续版本提供", isPresented: $showingUnavailable) {
            Button("好", role: .cancel) {}
        }
    }

    @ViewBuilder
    private func detailPane(showingSidebar: Bool) -> some View {
        switch screen {
        case .menu:
            if showingSidebar {
                wideHubOverview
            } else {
                menuPane(isSidebar: false)
            }
        case .capture:
            CaptureSyncScreen(onBack: { dismiss() }, onOpenConnection: onOpenConnection)
        case .settings:
            SettingsScreen(model: settingsModel, onBack: { screen = .menu }, onOpenConnection: onOpenConnection)
        case .schedule:
            ScheduleScreen(onBack: { screen = .menu })
        case .library:
            LibraryMemoriesView(
                onBack: { screen = .menu },
                onOpenCapture: { id in screen = .original(id) },
                onConnect: onOpenConnection
            )
        case .original(let id):
            OriginalRootView(
                id: id,
                onDeleted: { screen = .library },
                onAsk: { _ in showingUnavailable = true }
            )
        case .discovery:
            DiscoveryHistoryView(onBack: { screen = .menu }, onOpenConnection: onOpenConnection, onAsk: onAsk)
        case .centralWeb(let route, let title, let embedMode):
            CentralWebShellView(
                route: route,
                title: title,
                embedMode: embedMode,
                onBack: { screen = .menu },
                onOpenConnection: onOpenConnection
            )
            .id(CentralWebShellView.destinationIdentity(route: route, embedMode: embedMode))
        }
    }

    private var wideHubOverview: some View {
        VStack(spacing: 12) {
            MoteMark(size: 36)
            Text("我的 Mote")
                .font(MoteFont.title)
                .foregroundStyle(MoteDesignTokens.ink.color)
            if let status = model.captureStatus {
                Text(status.title)
                    .font(MoteFont.secondary)
                    .foregroundStyle(status.tone == .warning
                                     ? MoteDesignTokens.warning.color
                                     : MoteDesignTokens.muted.color)
            } else {
                Text("选择左侧项目以浏览资料、设置或采集状态")
                    .font(MoteFont.secondary)
                    .foregroundStyle(MoteDesignTokens.muted.color)
            }
        }
        .padding(24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MoteDesignTokens.background.color.ignoresSafeArea())
    }

    private func menuPane(isSidebar: Bool) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 0) {
                MoteIconButton(
                    icon: isSidebar ? .close : .back,
                    label: isSidebar && screen != .menu ? "返回首页" : "返回"
                ) { dismiss() }
                    .accessibilityIdentifier("profile-sidebar-back")
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 6)
            .frame(height: 44)

            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    Text("我的 Mote")
                        .font(MoteFont.title)
                        .tracking(-0.55)
                        .foregroundStyle(MoteDesignTokens.ink.color)
                        .padding(.horizontal, 20)
                        .padding(.bottom, 18)

                    MoteGroup {
                        MoteRow(icon: .library, title: "资料与记忆") { screen = .library }
                            .background(selectionFill(isSidebar && isLibrarySelected))
                            .accessibilityIdentifier("menu-library")
                        MoteRow(icon: .pulse, title: "发现历史", topDivider: true) { screen = .discovery }
                            .background(selectionFill(isSidebar && screen == .discovery))
                        MoteRow(icon: .calendar, title: "日程与待办", topDivider: true) { screen = .schedule }
                            .background(selectionFill(isSidebar && screen == .schedule))
                            .accessibilityIdentifier("menu-schedule")
                    }
                    .padding(.horizontal, MoteMetrics.pageMargin)

                    MoteGroup {
                        MoteRow(icon: .refresh, title: "采集与同步", action: { screen = .capture }) {
                            HStack(spacing: 12) {
                                if let status = model.captureStatus {
                                    Text(status.title)
                                        .font(MoteFont.body)
                                        .foregroundStyle(status.tone == .warning
                                                         ? MoteDesignTokens.warning.color
                                                         : MoteDesignTokens.muted.color)
                                        .lineLimit(1)
                                }
                                MoteChevron()
                            }
                        }
                        .background(selectionFill(isSidebar && screen == .capture))
                        .accessibilityIdentifier("menu-capture-sync")
                        MoteRow(icon: .gear, title: "设置", topDivider: true) { screen = .settings }
                            .background(selectionFill(isSidebar && screen == .settings))
                    }
                    .padding(.horizontal, MoteMetrics.pageMargin)
                    .padding(.top, 24)

                    if !model.pluginPages.isEmpty {
                        MoteGroup {
                            ForEach(Array(model.pluginPages.enumerated()), id: \.element.id) { index, page in
                                MoteRow(icon: pluginIcon(page.icon), title: page.label, topDivider: index > 0) {
                                    screen = .centralWeb(route: page.route, title: page.label, embedMode: "mobile")
                                }
                                .background(selectionFill(isSidebar && isPluginSelected(page.route)))
                            }
                        }
                        .padding(.horizontal, MoteMetrics.pageMargin)
                        .padding(.top, 24)
                    }

                    MoteGroup {
                        MoteRow(icon: .globe, title: "中央工作台") {
                            screen = .centralWeb(route: "#/chat", title: "中央工作台", embedMode: "shell")
                        }
                        .accessibilityIdentifier("menu-central-workbench")
                    }
                    .padding(.horizontal, MoteMetrics.pageMargin)
                    .padding(.top, 24)
                }
                .moteReadableColumn(maxWidth: isSidebar ? .infinity : 680)
                .padding(.bottom, 20)
            }
            .scrollIndicators(.hidden)
        }
        .onAppear { model.refresh() }
        .task { await model.refreshPluginPages() }
    }

    private var isLibrarySelected: Bool {
        switch screen {
        case .library, .original: true
        default: false
        }
    }

    private func isPluginSelected(_ route: String) -> Bool {
        if case .centralWeb(let activeRoute, _, _) = screen {
            return activeRoute == route
        }
        return false
    }

    private func selectionFill(_ selected: Bool) -> Color {
        selected ? MoteDesignTokens.sidebarTint.color : .clear
    }

    private func pluginIcon(_ name: String?) -> MoteIconName {
        switch name {
        case "cloud-sun", "chart-pie", "heart": .pulse
        case "receipt": .file
        case "book-open": .library
        case "calendar": .calendar
        case "sparkles": .bolt
        default: .globe
        }
    }
}
