import MoteCentral
import MoteDesign
import SwiftUI
import UIKit

enum OriginalPanel: String, Identifiable {
    case more
    case detail
    case description

    var id: String { rawValue }
}

struct OriginalRootView: View {
    @State private var model: OriginalModel
    let onDeleted: () -> Void
    let onAsk: (OriginalAskScope) -> Void

    init(id: String, highlightedPhrase: String? = nil,
         onDeleted: @escaping () -> Void, onAsk: @escaping (OriginalAskScope) -> Void) {
        _model = State(initialValue: OriginalModel(id: id, highlightedPhrase: highlightedPhrase))
        self.onDeleted = onDeleted
        self.onAsk = onAsk
    }

    var body: some View {
        Group {
            if let presentation = model.presentation {
                OriginalView(
                    presentation: presentation,
                    hero: model.hero,
                    fileNotice: model.fileNotice,
                    downloadAudio: model.canPlayAudio ? { try await model.downloadAudio() } : nil,
                    loadMore: model.nextFileOffset != nil ? { await model.loadMore() } : nil,
                    onBack: onDeleted,
                    onAsk: { onAsk($0) },
                    onDelete: { await model.delete() },
                    onDeleted: onDeleted
                )
            } else if model.isLoading {
                MoteLoading("正在读取原文…")
                    .padding(.horizontal, 20)
                    .padding(.top, MoteMetrics.touchTarget + 8)
                    .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
            } else {
                VStack(spacing: 16) {
                    Text(model.errorMessage ?? "原文不可用")
                        .font(MoteFont.body)
                        .foregroundStyle(MoteDesignTokens.muted.color)
                    if model.errorMessage != "原文不可用" {
                        MoteCapsuleButton("重试") {
                            Task { await model.load() }
                        }
                    }
                    MoteCapsuleButton("返回", style: .plain, action: onDeleted)
                }
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .background(MoteDesignTokens.background.color)
        .task { await model.load() }
    }
}

struct OriginalView: View {
    let presentation: OriginalPresentation
    var hero: OriginalHero? = nil
    var initialPanel: OriginalPanel? = nil
    var initialDeletionError: String? = nil
    var fileNotice: String?
    var downloadAudio: (() async throws -> URL)?
    var loadMore: (() async -> Void)?
    let onBack: () -> Void
    let onAsk: (OriginalAskScope) -> Void
    let onDelete: () async -> String?
    let onDeleted: () -> Void

    @State private var panel: OriginalPanel?
    @State private var imageViewer: OriginalImageSelection?
    @State private var confirmingDeletion = false
    @State private var deleting = false
    @State private var deletionError: String?

    init(
        presentation: OriginalPresentation,
        hero: OriginalHero? = nil,
        fileNotice: String? = nil,
        downloadAudio: (() async throws -> URL)? = nil,
        loadMore: (() async -> Void)? = nil,
        initialPanel: OriginalPanel? = nil,
        initialDeletionError: String? = nil,
        onBack: @escaping () -> Void,
        onAsk: @escaping (OriginalAskScope) -> Void,
        onDelete: @escaping () async -> String?,
        onDeleted: @escaping () -> Void
    ) {
        self.presentation = presentation
        self.hero = hero
        self.fileNotice = fileNotice
        self.downloadAudio = downloadAudio
        self.loadMore = loadMore
        self.initialPanel = initialPanel
        self.initialDeletionError = initialDeletionError
        self.onBack = onBack
        self.onAsk = onAsk
        self.onDelete = onDelete
        self.onDeleted = onDeleted
        _panel = State(initialValue: initialPanel)
        _deletionError = State(initialValue: initialDeletionError)
    }

    var body: some View {
        MoteAdaptiveScreen { layout in
            VStack(spacing: 0) {
                topBar(layout)
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        VStack(alignment: .leading, spacing: 5) {
                            if let headline {
                                Text(headline)
                                    .font(MoteFont.title)
                                    .foregroundStyle(MoteDesignTokens.ink.color)
                                    .accessibilityAddTraits(.isHeader)
                            }
                            Text(metadata)
                                .font(MoteFont.secondary)
                                .foregroundStyle(MoteDesignTokens.muted.color)
                        }
                        .padding(.horizontal, MoteMetrics.pageMargin)
                        if let downloadAudio {
                            OriginalAudioControl(id: presentation.id, download: downloadAudio)
                                .padding(.horizontal, MoteMetrics.pageMargin)
                        }
                        // A screenshot leads and its recognized words follow; a photo follows the words it came with.
                        if isScreen {
                            if let hero { heroView(hero, layout: layout) }
                            Text("识别文字")
                                .font(MoteFont.secondary)
                                .foregroundStyle(MoteDesignTokens.muted.color)
                                .padding(.horizontal, 20)
                                .accessibilityAddTraits(.isHeader)
                        }
                        if isScreen && presentation.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                            Text("暂无识别文字。")
                                .font(MoteFont.body)
                                .foregroundStyle(MoteDesignTokens.muted.color)
                                .padding(.horizontal, 20)
                        } else if !presentation.text.isEmpty {
                            Text(bodyText)
                                .font(MoteFont.reading)
                                .foregroundStyle(MoteDesignTokens.ink.color)
                                .lineSpacing(10)
                                .frame(maxWidth: .infinity, alignment: .leading)
                                .padding(.horizontal, MoteMetrics.pageMargin)
                                .textSelection(.enabled)
                        }
                        if !isScreen, let hero { heroView(hero, layout: layout) }
                        if let fileNotice {
                            Text(fileNotice).font(MoteFont.body)
                                .foregroundStyle(MoteDesignTokens.muted.color)
                                .padding(.horizontal, MoteMetrics.pageMargin)
                        }
                        if let loadMore {
                            MoteCapsuleButton("继续展开", style: .plain) { Task { await loadMore() } }
                                .padding(.horizontal, MoteMetrics.pageMargin)
                        }
                    }
                    .frame(maxWidth: 664, alignment: .leading)
                    .frame(maxWidth: .infinity)
                    .padding(.top, 12)
                    .padding(.bottom, 16)
                }
                .scrollIndicators(.hidden)
                if let deletionError {
                    Text(deletionError)
                        .font(MoteFont.secondary)
                        .foregroundStyle(MoteDesignTokens.danger.color)
                        .padding(.horizontal, 20)
                        .padding(.bottom, 8)
                }
            }
            .background(MoteDesignTokens.background.color.ignoresSafeArea())
            .safeAreaInset(edge: .bottom, spacing: 0) { askDock }
            .accessibilityHidden(panel != nil)
            .overlay {
                if let panel {
                    ZStack(alignment: .bottom) {
                        Color.black.opacity(0.25)
                            .ignoresSafeArea()
                            .contentShape(Rectangle())
                            .onTapGesture { self.panel = nil }
                        sheetContent(panel, layout: layout)
                    }
                }
            }
            .fullScreenCover(item: $imageViewer) { selection in
                OriginalImageViewer(selection: selection)
            }
        }
    }

    private func topBar(_ layout: MoteAdaptiveLayout) -> some View {
        HStack(spacing: 0) {
            MoteIconButton(icon: .back, label: "返回", action: onBack)
            Text("资料详情")
                .font(MoteFont.section)
                .foregroundStyle(MoteDesignTokens.ink.color)
                .lineLimit(1)
            Spacer()
            MoteIconButton(icon: .clock, label: "来源与处理") { panel = .detail }
            if !presentation.text.isEmpty { ShareLink(item: presentation.text) {
                MoteIcon(.share)
                    .foregroundStyle(MoteDesignTokens.ink.color)
                    .frame(width: MoteMetrics.touchTarget, height: MoteMetrics.touchTarget)
                    .contentShape(Rectangle())
            }
            .accessibilityLabel("分享")
            }
            MoteIconButton(icon: .more, label: "更多") {
                deletionError = nil
                panel = .more
            }
        }
        .padding(.horizontal, 8)
        .frame(height: MoteMetrics.touchTarget)
        .moteReadableColumn(maxWidth: layout.usesWideColumn ? 688 : .infinity)
    }

    private var askDock: some View {
        Button {
            onAsk(presentation.askScope)
        } label: {
            HStack {
                Text("围绕这份资料提问")
                    .font(MoteFont.action)
                    .foregroundStyle(MoteDesignTokens.muted.color)
                Spacer()
            }
            .padding(.horizontal, 16)
            .frame(maxWidth: .infinity)
            .frame(minHeight: MoteMetrics.touchTarget)
            .background(MoteDesignTokens.background.color, in: Capsule())
            .overlay {
                Capsule().strokeBorder(MoteDesignTokens.controlBorder.color, lineWidth: 1)
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .padding(.horizontal, MoteMetrics.pageMargin)
        .moteReadableColumn(maxWidth: 664)
        .padding(.top, 12)
        .padding(.bottom, 6)
        .background(MoteDesignTokens.background.color)
        .overlay(alignment: .top) {
            Rectangle().fill(MoteDesignTokens.hair.color).frame(height: 1)
        }
    }

    @ViewBuilder
    private func sheetContent(_ panel: OriginalPanel, layout: MoteAdaptiveLayout) -> some View {
        switch panel {
        case .more: moreSheet(layout)
        case .detail: detailSheet(layout)
        case .description: descriptionSheet(layout)
        }
    }

    private func moreSheet(_ layout: MoteAdaptiveLayout) -> some View {
        MoteBottomSheet {
            MoteSheetBody(maxHeight: layout.sheetMaxHeight) {
                VStack(spacing: 12) {
                    MoteGroup {
                        MoteRow(icon: .clock, title: "详情") {
                            self.panel = .detail
                        }
                        MoteRow(icon: .compose, title: "资料说明", topDivider: true) {
                            self.panel = .description
                        }
                        if !presentation.text.isEmpty { MoteRow(icon: .copy, title: "复制", topDivider: true, action: {
                            UIPasteboard.general.string = presentation.text
                            self.panel = nil
                        }) {
                            EmptyView()
                        }
                        }
                    }
                    if presentation.deletionKind != nil {
                        Button {
                            confirmingDeletion = true
                        } label: {
                            HStack(spacing: 12) {
                                MoteIcon(.trash, size: 20)
                                Text("删除")
                                    .font(MoteFont.body)
                                Spacer()
                            }
                            .foregroundStyle(MoteDesignTokens.danger.color)
                            .padding(.horizontal, 14)
                            .frame(minHeight: MoteMetrics.touchTarget)
                            .background(MoteDesignTokens.surface.color, in: RoundedRectangle(cornerRadius: MoteMetrics.groupRadius))
                            .overlay {
                                RoundedRectangle(cornerRadius: MoteMetrics.groupRadius)
                                    .strokeBorder(MoteDesignTokens.hair.color, lineWidth: 1)
                            }
                            .contentShape(Rectangle())
                        }
                        .buttonStyle(.plain)
                    }
                }
                .padding(.horizontal, MoteMetrics.pageMargin)
                .padding(.top, 8)
                .padding(.bottom, 20)
            }
        }
        .alert(deletionTitle, isPresented: $confirmingDeletion) {
            Button("取消", role: .cancel) {}
            Button("确认", role: .destructive) {
                guard !deleting else { return }
                deleting = true
                Task {
                    let error = await onDelete()
                    deleting = false
                    if let error {
                        deletionError = error
                        panel = nil
                    } else {
                        panel = nil
                        onDeleted()
                    }
                }
            }
        } message: {
            Text(deletionMessage)
        }
    }

    private func detailSheet(_ layout: MoteAdaptiveLayout) -> some View {
        MoteBottomSheet {
            VStack(spacing: 0) {
                HStack {
                    Text("详情")
                        .font(MoteFont.section)
                        .foregroundStyle(MoteDesignTokens.ink.color)
                    Spacer()
                    MoteIconButton(icon: .close, label: "关闭", style: .muted) { panel = nil }
                }
                .padding(.leading, 20)
                .padding(.trailing, 6)
                MoteSheetBody(maxHeight: layout.sheetMaxHeight - 64) {
                    VStack(spacing: 0) {
                        MoteGroup {
                            ForEach(Array(presentation.timeline.enumerated()), id: \.offset) { index, step in
                                HStack(spacing: 12) {
                                    Circle()
                                        .fill(step.completed ? MoteDesignTokens.success.color : MoteDesignTokens.muted.color)
                                        .frame(width: 8, height: 8)
                                    Text(step.title)
                                        .font(MoteFont.body)
                                        .foregroundStyle(MoteDesignTokens.ink.color)
                                    Spacer()
                                    Text(step.date.map(timeString) ?? "—")
                                        .font(MoteFont.secondary)
                                        .foregroundStyle(MoteDesignTokens.muted.color)
                                }
                                .padding(.horizontal, 14)
                                .frame(minHeight: 44)
                                .overlay(alignment: .top) {
                                    if index > 0 {
                                        Rectangle().fill(MoteDesignTokens.hair.color).frame(height: 1)
                                    }
                                }
                            }
                        }
                        .padding(.horizontal, MoteMetrics.pageMargin)
                        .padding(.top, 6)
                        MoteGroup {
                            MoteRow(title: "来源") {
                                Text(presentation.sourceDescription)
                                    .font(MoteFont.body)
                                    .foregroundStyle(MoteDesignTokens.muted.color)
                            }
                        }
                        .padding(.horizontal, MoteMetrics.pageMargin)
                        .padding(.top, 12)
                        .padding(.bottom, 20)
                    }
                }
            }
        }
    }

    private func descriptionSheet(_ layout: MoteAdaptiveLayout) -> some View {
        MoteBottomSheet {
            VStack(alignment: .leading, spacing: 12) {
                HStack {
                    Text("资料说明")
                        .font(MoteFont.section)
                        .foregroundStyle(MoteDesignTokens.ink.color)
                    Spacer()
                    MoteIconButton(icon: .close, label: "关闭", style: .muted) { panel = nil }
                }
                MoteSheetBody(maxHeight: layout.sheetMaxHeight - 80) {
                    Text(presentation.summary?.isEmpty == false ? presentation.summary! : "没有资料说明")
                        .font(MoteFont.body)
                        .foregroundStyle(MoteDesignTokens.ink.color)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 20)
        }
    }

    private var isScreen: Bool { presentation.source == .screen }

    @ViewBuilder
    private func heroView(_ hero: OriginalHero, layout: MoteAdaptiveLayout) -> some View {
        Group {
            switch hero {
            case .loading:
                MoteLoadingTile("正在读取图片…")
            case .image(let image):
                Button {
                    imageViewer = OriginalImageSelection(image: image, title: isScreen ? "截图" : "照片")
                } label: {
                    HeroFrame(aspectRatio: image.size.width / max(image.size.height, 1), maxHeight: layout.heroMaxHeight) {
                        Image(uiImage: image)
                            .resizable()
                            .scaledToFit()
                    }
                    .background(MoteDesignTokens.surfaceSunken.color)
                    .clipShape(RoundedRectangle(cornerRadius: MoteMetrics.groupRadius, style: .continuous))
                    .overlay {
                        RoundedRectangle(cornerRadius: MoteMetrics.groupRadius, style: .continuous)
                            .strokeBorder(MoteDesignTokens.hair.color, lineWidth: 1)
                    }
                    .overlay(alignment: .bottomTrailing) {
                        MoteIcon(.plus, size: 17)
                            .foregroundStyle(MoteDesignTokens.ink.color)
                            .frame(width: 36, height: 36)
                            .background(MoteDesignTokens.surface.color, in: Circle())
                            .padding(8)
                            .accessibilityHidden(true)
                    }
                }
                .buttonStyle(.plain)
                .accessibilityLabel("查看原图")
                .accessibilityIdentifier("original-image")
            case .unavailable:
                Text("图片暂不可用。")
                    .font(MoteFont.body)
                    .foregroundStyle(MoteDesignTokens.muted.color)
            }
        }
        .padding(.horizontal, 20)
    }

    /// The title earns its own line only when it says more than the opening words below it.
    private var headline: String? {
        let title = presentation.title.trimmingCharacters(in: .whitespacesAndNewlines)
        let opening = presentation.text.split(whereSeparator: \.isNewline).first
            .map { String($0.trimmingCharacters(in: .whitespacesAndNewlines).prefix(80)) } ?? ""
        return title.isEmpty || title == "记录" || title == opening ? nil : title
    }

    private var bodyText: AttributedString {
        var text = AttributedString(presentation.text)
        if let phrase = presentation.highlightedPhrase, let range = text.range(of: phrase) {
            text[range].backgroundColor = MoteDesignTokens.tint.color
        }
        return text
    }

    private var metadata: String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateStyle = .medium
        formatter.timeStyle = .short
        formatter.doesRelativeDateFormatting = true
        let date = formatter.string(from: presentation.capturedAt)
        return [presentation.sourceDescription, date].filter { !$0.isEmpty }.joined(separator: " · ")
    }

    private func timeString(_ date: Date) -> String {
        date.formatted(Date.FormatStyle(date: .omitted, time: .shortened).locale(Locale(identifier: "zh_CN")))
    }

    private var deletionTitle: String {
        presentation.deletionKind == .file ? "删除中央文件" : "删除中央记录"
    }

    private var deletionMessage: String {
        if presentation.deletionKind == .file {
            return "删除中央保存的这份文件。不会删除设备上的原件，也不会改变来源同步策略。删除后无法恢复。"
        }
        return "删除中央保存的这条记录。不会删除本机副本或来源原件，也不会改变来源同步策略。删除后无法恢复。"
    }
}

private struct OriginalImageSelection: Identifiable {
    let image: UIImage
    let title: String
    var id: ObjectIdentifier { ObjectIdentifier(image) }
}

private struct OriginalAudioControl: View {
    let id: String
    let download: () async throws -> URL
    @StateObject private var player = MoteAudioPlayer()
    @State private var localFile: URL?
    @State private var loading = false
    @State private var failed = false

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            MoteCapsuleButton(player.playingID == id ? "暂停" : "播放录音", style: .plain) {
                if let localFile {
                    play(localFile)
                } else {
                    loading = true
                    failed = false
                }
            }
            .disabled(loading)
            if loading { MoteLoading("正在读取…") }
            if failed {
                Text("录音暂不可播放").font(MoteFont.secondary).foregroundStyle(MoteDesignTokens.muted.color)
            }
        }
        .task(id: loading) {
            guard loading else { return }
            defer { loading = false }
            do {
                let url = try await download()
                guard !Task.isCancelled else {
                    try? FileManager.default.removeItem(at: url)
                    return
                }
                localFile = url
                play(url)
            } catch {
                if !Task.isCancelled { failed = true }
            }
        }
        .onDisappear {
            player.stop()
            if let localFile { try? FileManager.default.removeItem(at: localFile) }
            localFile = nil
        }
    }

    private func play(_ url: URL) {
        do { try player.toggle(id: id, url: url) }
        catch { failed = true }
    }
}

private struct OriginalImageViewer: View {
    let selection: OriginalImageSelection
    @Environment(\.dismiss) private var dismiss
    @State private var enlarged = false

    var body: some View {
        VStack(spacing: 0) {
            HStack {
                MoteIconButton(icon: .close, label: "关闭原图") { dismiss() }
                Spacer()
                MoteCapsuleButton(enlarged ? "适应宽度" : "放大", style: .plain) { enlarged.toggle() }
            }
            .padding(.horizontal, MoteMetrics.pageMargin)
            GeometryReader { geometry in
                let width = geometry.size.width * (enlarged ? 2 : 1)
                let ratio = selection.image.size.height / max(selection.image.size.width, 1)
                if enlarged {
                    ScrollView([.horizontal, .vertical]) {
                        original.frame(width: width, height: width * ratio)
                    }
                } else {
                    original.frame(width: width, height: geometry.size.height)
                }
            }
        }
        .background(MoteDesignTokens.background.color)
    }

    private var original: some View {
        Image(uiImage: selection.image).resizable().scaledToFit().accessibilityLabel(selection.title)
    }
}

/// Full width and as tall as the image's shape asks, up to `maxHeight`; a taller image is centered within that.
private struct HeroFrame: Layout {
    let aspectRatio: CGFloat
    let maxHeight: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        let ratio = max(aspectRatio, 0.01)
        let width = proposal.width ?? maxHeight * ratio
        return CGSize(width: width, height: min(maxHeight, width / ratio))
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        for subview in subviews {
            subview.place(at: CGPoint(x: bounds.midX, y: bounds.midY), anchor: .center, proposal: ProposedViewSize(bounds.size))
        }
    }
}
