import SwiftUI

/// Horizontal viewport tiers for adaptive iOS and foldable layouts.
public enum MoteWidthClass: String, Sendable, Equatable {
    /// Standard iPhones, short phones (iPhone SE), and iPhone Duo folded outer display (466x678).
    case compact
    /// Unfolded portrait foldables (iPhone Duo inner 669x951) and compact tablets (iPad mini 744x1133).
    case medium
    /// Unfolded landscape foldables (iPhone Duo inner 951x669) and wider tablet scenes.
    case expanded
}

/// Pure, scene-size-driven adaptive layout metrics for Mote on iOS 18+ and iPhone Duo (iOS 27+).
/// Uses live container geometry and size classes rather than `UIScreen.main` or hinge angles.
public struct MoteAdaptiveLayout: Sendable, Equatable {
    public let size: CGSize
    public let horizontalSizeClass: UserInterfaceSizeClass?
    public let verticalSizeClass: UserInterfaceSizeClass?

    public static let compactBreakpoint: CGFloat = 600
    public static let expandedBreakpoint: CGFloat = 820
    public static let twoPaneMinHeight: CGFloat = 500

    public init(
        size: CGSize,
        horizontalSizeClass: UserInterfaceSizeClass? = nil,
        verticalSizeClass: UserInterfaceSizeClass? = nil
    ) {
        self.size = size
        self.horizontalSizeClass = horizontalSizeClass
        self.verticalSizeClass = verticalSizeClass
    }

    public static let compactDefault = MoteAdaptiveLayout(
        size: CGSize(width: 393, height: 852),
        horizontalSizeClass: .compact,
        verticalSizeClass: .regular
    )

    public var widthClass: MoteWidthClass {
        if size.width >= Self.expandedBreakpoint { return .expanded }
        if size.width >= Self.compactBreakpoint { return .medium }
        return .compact
    }

    /// True when vertical height is tight (landscape phones or shallow split scenes).
    public var isCompactHeight: Bool {
        if verticalSizeClass == .compact { return true }
        return size.height > 0 && size.height < Self.twoPaneMinHeight
    }

    /// True on shorter portrait phones such as iPhone SE (375x667) and iPhone Duo outer (466x678).
    public var isShortPortrait: Bool {
        size.width < Self.compactBreakpoint && size.height > 0 && size.height < 700
    }

    /// True whenever width is wide enough to cap readable measures and center forms/sheets.
    public var usesWideColumn: Bool {
        size.width >= Self.compactBreakpoint
    }

    /// True on unfolded inner foldable screens (669x951, 951x669) and tablets with enough height
    /// to sustain side-by-side panes comfortably without cramping.
    public var usesTwoPaneLayout: Bool {
        size.width >= Self.compactBreakpoint && !isCompactHeight
    }

    public var pageMargin: CGFloat {
        widthClass == .expanded && !isCompactHeight ? 24 : MoteMetrics.pageMargin
    }

    public var sidebarWidth: CGFloat {
        size.width >= 860 ? 304 : 264
    }

    public var homeRailWidth: CGFloat {
        size.width >= 860 ? 316 : 268
    }

    public var readingMaxWidth: CGFloat { 680 }
    public var formMaxWidth: CGFloat { 540 }
    public var sheetMaxWidth: CGFloat { 560 }

    public var conversationBubbleMaxWidth: CGFloat {
        if usesWideColumn {
            return min(440, max(304, min(size.width, readingMaxWidth) * 0.66))
        }
        guard size.width > 0 else { return 304 }
        return min(304, max(220, size.width - 86))
    }

    public var scanFrameSize: CGFloat {
        guard size.width > 0, size.height > 0 else { return 236 }
        return min(236, max(148, min(size.width - 64, size.height - 190)))
    }

    public var heroMaxHeight: CGFloat {
        guard size.height > 0 else { return 360 }
        return isCompactHeight ? min(220, max(140, size.height * 0.48)) : 360
    }

    public var sheetMaxHeight: CGFloat {
        guard size.height > 0 else { return 600 }
        return max(220, size.height * (isCompactHeight ? 0.88 : 0.84))
    }

    public var photoGridColumns: Int {
        guard usesWideColumn else { return 1 }
        let usable = min(size.width, readingMaxWidth) - 32
        return max(2, min(4, Int(usable / 158)))
    }
}

private struct MoteAdaptiveLayoutKey: EnvironmentKey {
    static let defaultValue = MoteAdaptiveLayout.compactDefault
}

public extension EnvironmentValues {
    var moteAdaptiveLayout: MoteAdaptiveLayout {
        get { self[MoteAdaptiveLayoutKey.self] }
        set { self[MoteAdaptiveLayoutKey.self] = newValue }
    }
}

/// Full-screen adaptive root wrapper that measures the live scene bounds synchronously
/// and injects `MoteAdaptiveLayout` into the SwiftUI environment.
/// Scene height ignores the software keyboard so focusing a text input on unfolded
/// landscape or tablet displays never collapses two-pane layouts while preserving
/// native keyboard avoidance for child content.
public struct MoteAdaptiveScreen<Content: View>: View {
    @Environment(\.horizontalSizeClass) private var horizontalSizeClass
    @Environment(\.verticalSizeClass) private var verticalSizeClass
    @State private var sceneSize: CGSize = .zero
    private let content: (MoteAdaptiveLayout) -> Content

    public init(@ViewBuilder content: @escaping (MoteAdaptiveLayout) -> Content) {
        self.content = content
    }

    public var body: some View {
        ZStack {
            GeometryReader { sceneProxy in
                Color.clear
                    .onAppear { sceneSize = sceneProxy.size }
                    .onChange(of: sceneProxy.size) { _, newSize in
                        sceneSize = newSize
                    }
            }
            .ignoresSafeArea(.keyboard)
            .allowsHitTesting(false)
            .accessibilityHidden(true)

            GeometryReader { contentProxy in
                let resolvedSize = Self.resolveSceneSize(
                    contentSize: contentProxy.size,
                    keyboardIgnoredSceneSize: sceneSize
                )
                let layout = MoteAdaptiveLayout(
                    size: resolvedSize,
                    horizontalSizeClass: horizontalSizeClass,
                    verticalSizeClass: verticalSizeClass
                )
                content(layout)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .environment(\.moteAdaptiveLayout, layout)
            }
        }
    }

    public static func resolveSceneSize(contentSize: CGSize, keyboardIgnoredSceneSize: CGSize) -> CGSize {
        guard keyboardIgnoredSceneSize.width > 0, keyboardIgnoredSceneSize.height > 0 else {
            return contentSize
        }
        if abs(keyboardIgnoredSceneSize.width - contentSize.width) < 1 {
            return CGSize(width: contentSize.width, height: keyboardIgnoredSceneSize.height)
        }
        return contentSize
    }
}

/// Centers content inside a readable maximum column width on wide screens while keeping
/// compact phone layouts full-width.
public struct MoteReadableColumnModifier: ViewModifier {
    let maxWidth: CGFloat
    let alignment: Alignment

    public func body(content: Content) -> some View {
        content
            .frame(maxWidth: maxWidth, alignment: alignment)
            .frame(maxWidth: .infinity, alignment: .center)
    }
}

public extension View {
    func moteReadableColumn(maxWidth: CGFloat = 680, alignment: Alignment = .leading) -> some View {
        modifier(MoteReadableColumnModifier(maxWidth: maxWidth, alignment: alignment))
    }
}
