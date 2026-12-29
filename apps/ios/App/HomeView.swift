import MoteCore
import MoteDesign
import SwiftUI

enum HomeAction: Equatable {
    case profile
    case search
    case notice(HomeNotice.Operation)
    case highlight(HomeHighlight.Kind, String)
    case original(String)
    case ask
    case record
    case camera
    case microphone
}

struct RecordingBarState {
    let elapsed: TimeInterval
    let paused: Bool
}

/// The feature owning a destination handles the corresponding action.
struct HomeView: View {
    let presentation: HomePresentation
    var recording: RecordingBarState? = nil
    var onRecordingStop: () -> Void = {}
    let onAction: (HomeAction) -> Void

    @State private var scrollPosition = ScrollPosition(idType: Date.self)

    var body: some View {
        MoteAdaptiveScreen { layout in
            if layout.usesTwoPaneLayout {
                wideBody(layout)
            } else {
                compactBody(layout)
            }
        }
    }

    private func compactBody(_ layout: MoteAdaptiveLayout) -> some View {
        VStack(spacing: 0) {
            topBar

            if let notice = presentation.notice {
                MoteNotice(
                    tone: notice.level == .needsAction ? .warning : .neutral,
                    icon: noticeIcon(notice),
                    title: notice.title,
                    actionTitle: notice.actionTitle
                ) {
                    onAction(.notice(notice.operation))
                }
                .padding(.horizontal, layout.pageMargin)
                .padding(.top, 6)
                .moteReadableColumn(maxWidth: layout.readingMaxWidth)
            }

            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if !presentation.highlights.isEmpty {
                        highlightsGroup(margin: layout.pageMargin)
                            .padding(.top, 22)
                    }
                    daySections(margin: layout.pageMargin)
                }
                .scrollTargetLayout()
                .moteReadableColumn(maxWidth: layout.readingMaxWidth)
                .padding(.bottom, 16)
            }
            .scrollPosition($scrollPosition)
            .scrollIndicators(.hidden)
        }
        .background(MoteDesignTokens.background.color.ignoresSafeArea())
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 0) {
                if let recording {
                    RecordingBar(state: recording, open: { onAction(.record) }, stop: onRecordingStop)
                        .padding(.horizontal, layout.pageMargin)
                        .padding(.bottom, 10)
                        .moteReadableColumn(maxWidth: layout.readingMaxWidth)
                }
                compactDock(layout)
            }
        }
    }

    private func wideBody(_ layout: MoteAdaptiveLayout) -> some View {
        HStack(spacing: 0) {
            VStack(spacing: 0) {
                topBar
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        if let notice = presentation.notice {
                            MoteNotice(
                                tone: notice.level == .needsAction ? .warning : .neutral,
                                icon: noticeIcon(notice),
                                title: notice.title,
                                actionTitle: notice.actionTitle
                            ) {
                                onAction(.notice(notice.operation))
                            }
                        }

                        if let recording {
                            RecordingBar(state: recording, open: { onAction(.record) }, stop: onRecordingStop)
                        }

                        railActions

                        if !presentation.highlights.isEmpty {
                            highlightsGroup(margin: 0)
                                .padding(.top, 6)
                        }
                    }
                    .padding(.horizontal, MoteMetrics.pageMargin)
                    .padding(.top, 10)
                    .padding(.bottom, 20)
                }
                .scrollIndicators(.hidden)
            }
            .frame(width: layout.homeRailWidth)
            .background(MoteDesignTokens.sidebar.color.ignoresSafeArea())

            Rectangle()
                .fill(MoteDesignTokens.hair.color)
                .frame(width: MoteDesignTokens.Dimens.borderWidth)
                .ignoresSafeArea()

            ScrollView {
                VStack(alignment: .leading, spacing: 0) {
                    if presentation.days.isEmpty {
                        wideEmptyTimeline
                    } else {
                        daySections(margin: layout.pageMargin)
                    }
                }
                .scrollTargetLayout()
                .moteReadableColumn(maxWidth: layout.readingMaxWidth)
                .padding(.top, 6)
                .padding(.bottom, 24)
            }
            .scrollPosition($scrollPosition)
            .scrollIndicators(.hidden)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .background(MoteDesignTokens.background.color.ignoresSafeArea())
        }
    }

    private func highlightsGroup(margin: CGFloat) -> some View {
        MoteGroup {
            ForEach(Array(presentation.highlights.enumerated()), id: \.element.id) { index, highlight in
                HomeContentRow(title: highlight.title, detail: highlight.detail, divided: index > 0) {
                    onAction(.highlight(highlight.kind, highlight.id))
                }
            }
        }
        .padding(.horizontal, margin)
    }

    @ViewBuilder
    private func daySections(margin: CGFloat) -> some View {
        ForEach(presentation.days) { day in
            VStack(alignment: .leading, spacing: 0) {
                Text(dayHeading(day.date))
                    .font(MoteFont.smallAction.weight(.semibold))
                    .foregroundStyle(MoteDesignTokens.muted.color)
                    .padding(.leading, margin + 15)
                    .padding(.top, 22)
                    .padding(.bottom, 8)

                MoteGroup {
                    ForEach(Array(day.originals.enumerated()), id: \.offset) { index, original in
                        HomeContentRow(
                            title: original.title,
                            detail: original.detail,
                            thumbnail: original.thumbnail,
                            divided: index > 0
                        ) {
                            onAction(.original(original.id))
                        }
                    }
                }
                .padding(.horizontal, margin)
            }
            .id(day.id)
        }
    }

    private var wideEmptyTimeline: some View {
        VStack(spacing: 10) {
            MoteMark(size: 32)
            Text("最近的记录会显示在这里")
                .font(MoteFont.body)
                .foregroundStyle(MoteDesignTokens.muted.color)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 120)
        .padding(.horizontal, 24)
    }

    private var railActions: some View {
        VStack(spacing: 10) {
            MoteCapsuleButton("问一问", icon: .ask, fullWidth: true) { onAction(.ask) }
            HStack(spacing: 8) {
                MoteCapsuleButton(presentation.hasDraft ? "继续草稿" : "记录", icon: .compose, style: .primary, fullWidth: true) {
                    onAction(.record)
                }
                MoteIconButton(icon: .camera, label: "拍照", style: .filled) { onAction(.camera) }
                MoteIconButton(icon: .mic, label: "录音", style: .filled) { onAction(.microphone) }
            }
        }
        .padding(12)
        .background(MoteDesignTokens.surface.color, in: RoundedRectangle(cornerRadius: MoteMetrics.groupRadius, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: MoteMetrics.groupRadius, style: .continuous)
                .strokeBorder(MoteDesignTokens.hair.color, lineWidth: MoteDesignTokens.Dimens.borderWidth)
        }
    }

    private var topBar: some View {
        HStack(spacing: 0) {
            Button { onAction(.profile) } label: {
                MoteMark()
                    .frame(width: MoteMetrics.touchTarget, height: MoteMetrics.touchTarget)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("我的 Mote")
            Spacer()
            MoteIconButton(icon: .search, label: "搜索") { onAction(.search) }
        }
        .padding(.horizontal, 8)
        .frame(height: MoteMetrics.touchTarget)
    }

    private func compactDock(_ layout: MoteAdaptiveLayout) -> some View {
        Group {
            if layout.isCompactHeight {
                HStack(spacing: 8) {
                    MoteCapsuleButton("问一问", icon: .ask, fullWidth: true) { onAction(.ask) }
                    MoteCapsuleButton(presentation.hasDraft ? "继续草稿" : "记录", icon: .compose, style: .primary, fullWidth: true) {
                        onAction(.record)
                    }
                    MoteIconButton(icon: .camera, label: "拍照", style: .filled) { onAction(.camera) }
                    MoteIconButton(icon: .mic, label: "录音", style: .filled) { onAction(.microphone) }
                }
            } else {
                VStack(spacing: 10) {
                    MoteCapsuleButton("问一问", icon: .ask, fullWidth: true) { onAction(.ask) }
                    HStack(spacing: 8) {
                        MoteCapsuleButton(presentation.hasDraft ? "继续草稿" : "记录", icon: .compose, style: .primary, fullWidth: true) {
                            onAction(.record)
                        }
                        MoteIconButton(icon: .camera, label: "拍照", style: .filled) { onAction(.camera) }
                        MoteIconButton(icon: .mic, label: "录音", style: .filled) { onAction(.microphone) }
                    }
                }
            }
        }
        .padding(.horizontal, layout.pageMargin)
        .moteReadableColumn(maxWidth: layout.readingMaxWidth)
        .padding(.top, layout.isCompactHeight ? 8 : 12)
        .padding(.bottom, layout.isCompactHeight ? 4 : 2)
        .background(MoteDesignTokens.surface.color)
        .overlay(alignment: .top) {
            Rectangle().fill(MoteDesignTokens.hair.color).frame(height: MoteDesignTokens.Dimens.borderWidth)
        }
    }

    private func noticeIcon(_ notice: HomeNotice) -> MoteIconName {
        if notice.operation == .connect { return .link }
        return notice.level == .needsAction ? .alert : .pause
    }

    private func dayHeading(_ date: Date) -> String {
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "zh_CN")
        formatter.dateStyle = .medium
        formatter.doesRelativeDateFormatting = true
        return formatter.string(from: date)
    }
}

private struct RecordingBar: View {
    let state: RecordingBarState
    let open: () -> Void
    let stop: () -> Void

    var body: some View {
        HStack(spacing: 0) {
            Button(action: open) {
                HStack(spacing: 10) {
                    MoteIcon(state.paused ? .pause : .wave, size: 20)
                        .foregroundStyle(MoteDesignTokens.accent.color)
                    Text(state.paused ? "录音已暂停" : "录音")
                        .foregroundStyle(MoteDesignTokens.ink.color)
                    Text(recordingDuration(state.elapsed))
                        .monospacedDigit()
                        .foregroundStyle(MoteDesignTokens.muted.color)
                    Spacer(minLength: 0)
                }
                .font(MoteFont.body)
                .padding(.leading, 16)
                .frame(height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityIdentifier("mote-recording-bar")
            Button(action: stop) {
                MoteIcon(.stop, size: 16)
                    .foregroundStyle(MoteDesignTokens.ink.color)
                    .frame(width: 42, height: 34)
                    .background(MoteDesignTokens.fill.color, in: Capsule())
                    .frame(width: 44, height: 44)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("停止录音")
            .accessibilityIdentifier("mote-home-recording-stop")
        }
        .padding(.trailing, 4)
        .frame(minHeight: 44)
        .background(MoteDesignTokens.surface.color, in: Capsule())
        .overlay { Capsule().strokeBorder(MoteDesignTokens.hair.color, lineWidth: 1) }
    }
}

func recordingDuration(_ duration: TimeInterval) -> String {
    let seconds = max(0, Int(duration))
    return String(format: "%02d:%02d", seconds / 60, seconds % 60)
}

private struct HomeContentRow: View {
    let title: String
    let detail: String
    var thumbnail: Data? = nil
    let divided: Bool
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            HStack(spacing: 12) {
                VStack(alignment: .leading, spacing: 1) {
                    Text(title)
                        .font(MoteFont.action)
                        .foregroundStyle(MoteDesignTokens.ink.color)
                        .lineLimit(1)
                    Text(detail)
                        .font(MoteFont.secondary)
                        .foregroundStyle(MoteDesignTokens.muted.color)
                        .lineLimit(1)
                }
                .frame(maxWidth: .infinity, alignment: .leading)

                if let thumbnail, let image = UIImage(data: thumbnail) {
                    Image(uiImage: image)
                        .resizable()
                        .scaledToFill()
                        .frame(width: 44, height: 44)
                        .clipShape(RoundedRectangle(cornerRadius: MoteDesignTokens.Dimens.radiusThumbMobile))
                        .overlay {
                            RoundedRectangle(cornerRadius: MoteDesignTokens.Dimens.radiusThumbMobile)
                                .strokeBorder(MoteDesignTokens.hair.color, lineWidth: MoteDesignTokens.Dimens.borderWidth)
                        }
                        .accessibilityHidden(true)
                }
            }
            .padding(.horizontal, 14)
            .padding(.vertical, 10)
            .frame(minHeight: 62)
            .contentShape(Rectangle())
            .overlay(alignment: .top) {
                if divided {
                    Rectangle().fill(MoteDesignTokens.hair.color).frame(height: MoteDesignTokens.Dimens.borderWidth)
                }
            }
        }
        .buttonStyle(.plain)
    }
}
