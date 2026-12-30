import AVFoundation
import PhotosUI
import SwiftUI
import UIKit
import UniformTypeIdentifiers
import MoteDesign
import MoteStorage

struct EditorFlowView: View {
    @StateObject private var model: EditorModel
    @StateObject private var recording: RecordingController
    @State private var didLoad = false
    #if DEBUG
    private let fixtureName: String?
    private let descriptionExpanded: Bool
    #endif
    private let intent: HomeDestination.EditorIntent
    private let onClose: (() -> Void)?

    init(
        store: EditorDraftStore,
        arguments: [String],
        intent: HomeDestination.EditorIntent = .record,
        recording: RecordingController? = nil,
        onClose: (() -> Void)? = nil
    ) {
        let controller = recording ?? RecordingController(store: store, arguments: arguments)
        _recording = StateObject(wrappedValue: controller)
        _model = StateObject(wrappedValue: controller.model ?? EditorModel(store: store))
        #if DEBUG
        fixtureName = Self.argument("-MoteEditorFixture", in: arguments)
        descriptionExpanded = Self.argument("-MoteEditorDescribe", in: arguments) == "true"
        #endif
        self.intent = intent
        self.onClose = onClose
    }

    var body: some View {
        Group {
            if model.isEditorVisible {
                EditorView(model: model, recording: recording, intent: intent, onClose: onClose)
            } else {
                EditorHomeView(model: model)
            }
        }
        .background(MoteDesignTokens.background.color.ignoresSafeArea())
        .onAppear {
            guard !didLoad else { return }
            didLoad = true
            #if DEBUG
            model.load(fixtureName: fixtureName, descriptionExpanded: descriptionExpanded)
            #else
            model.load()
            #endif
            model.isEditorVisible = true
        }
    }

    #if DEBUG
    private static func argument(_ name: String, in arguments: [String]) -> String? {
        guard let index = arguments.firstIndex(of: name), arguments.indices.contains(index + 1) else {
            return nil
        }
        return arguments[index + 1]
    }
    #endif
}

private struct EditorHomeView: View {
    @ObservedObject var model: EditorModel

    var body: some View {
        VStack {
            Spacer()
            MoteCapsuleButton(model.hasDraft ? "继续草稿" : "记录", style: .primary, fullWidth: true) {
                model.isEditorVisible = true
            }
            .padding(.horizontal, 16)
            .padding(.bottom, 12)
        }
        .accessibilityIdentifier("mote-editor-home")
    }
}

private struct EditorView: View {
    @ObservedObject var model: EditorModel
    @ObservedObject var recording: RecordingController
    let intent: HomeDestination.EditorIntent
    let onClose: (() -> Void)?
    @StateObject private var audioPlayer = MoteAudioPlayer()
    @State private var photoItem: PhotosPickerItem?
    @State private var isCameraPresented = false
    @State private var isFileImporterPresented = false
    @State private var didStartIntentCapture = false
    @Environment(\.scenePhase) private var scenePhase

    var body: some View {
        MoteAdaptiveScreen { layout in
            VStack(spacing: 0) {
                topBar(layout)
                ScrollView {
                    VStack(alignment: .leading, spacing: 16) {
                        TextField(
                            "",
                            text: Binding(get: { model.session.draft.text }, set: model.updateText),
                            axis: .vertical
                        )
                        .font(MoteFont.reading)
                        .lineSpacing(7)
                        .tint(MoteDesignTokens.accent.color)
                        .foregroundStyle(MoteDesignTokens.ink.color)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 20)
                        .padding(.top, 6)
                        .accessibilityLabel("记录")
                        .accessibilityIdentifier("mote-editor-text")
                        .overlay(alignment: .topLeading) {
                            if model.session.draft.text.isEmpty {
                                Text("记录")
                                    .font(MoteFont.reading)
                                    .foregroundStyle(MoteDesignTokens.muted.color)
                                    .padding(.horizontal, 20)
                                    .padding(.top, 6)
                                    .allowsHitTesting(false)
                                    .accessibilityHidden(true)
                            }
                        }

                        if model.hasDraft && !recording.isActive {
                            attachmentStack(layout)
                        }
                    }
                    .moteReadableColumn(maxWidth: layout.readingMaxWidth)
                    .padding(.bottom, 20)
                }
                .scrollIndicators(.hidden)
                .scrollDismissesKeyboard(.interactively)

                if let errorMessage = recording.errorMessage ?? model.errorMessage {
                    Text(errorMessage)
                        .font(MoteFont.secondary)
                        .foregroundStyle(MoteDesignTokens.danger.color)
                        .padding(.horizontal, 20)
                        .padding(.bottom, 8)
                        .moteReadableColumn(maxWidth: layout.readingMaxWidth)
                }
                if model.session.canUndoClear {
                    MoteToast(title: "已清空", actionTitle: "撤销") {
                        audioPlayer.stop()
                        model.undoClear()
                    }
                    .padding(.horizontal, 16)
                    .padding(.bottom, 14)
                    .moteReadableColumn(maxWidth: layout.sheetMaxWidth)
                }
                if recording.isActive {
                    RecordingPanel(recording: recording) {
                        model.back()
                        onClose?()
                    }
                } else {
                    toolbar(layout)
                }
            }
            .background(MoteDesignTokens.background.color.ignoresSafeArea())
        }
        .onDisappear {
            audioPlayer.stop()
        }
        .onAppear {
            startIntentCapture()
        }
        .onChange(of: scenePhase) { _, phase in
            if phase == .active { startIntentCapture() }
        }
        .onChange(of: photoItem) { _, item in
            Task { @MainActor in
                await importPhoto(item)
            }
        }
        .fullScreenCover(isPresented: $isCameraPresented) {
            CameraPicker { data in
                do {
                    model.add(try model.store.importData(data, kind: .photo, fileName: "照片.jpg"))
                } catch {
                    model.errorMessage = "照片未能添加"
                }
            }
            .ignoresSafeArea()
        }
        .fileImporter(
            isPresented: $isFileImporterPresented,
            allowedContentTypes: [.data, .audio, .image]
        ) { result in
            importFile(result)
        }
    }

    private func topBar(_ layout: MoteAdaptiveLayout) -> some View {
        HStack(spacing: 6) {
            MoteIconButton(icon: .back, label: "返回") {
                model.back()
                onClose?()
            }
            Spacer()
            if model.hasDraft && !recording.isActive {
                Button("清空") {
                    audioPlayer.stop()
                    model.clear()
                }
                .buttonStyle(.plain)
                .font(MoteFont.action)
                .foregroundStyle(MoteDesignTokens.muted.color)
                .padding(.horizontal, 8)
                .frame(height: 44)
                .contentShape(Rectangle())
            }
            Button {
                if model.save() { onClose?() }
            } label: {
                Text("保存")
                    .font(MoteFont.action)
                    .foregroundStyle(MoteDesignTokens.primaryInk.color)
                    .padding(.horizontal, 12)
                    .frame(height: 34)
                    .background(MoteDesignTokens.primaryBackground.color, in: Capsule())
                    .contentShape(Capsule())
            }
            .buttonStyle(.plain)
            .frame(height: 44)
            .contentShape(Rectangle())
            .disabled(!model.canSave || model.isSaving)
        }
        .padding(.leading, 6)
        .padding(.trailing, 12)
        .frame(height: 44)
        .moteReadableColumn(maxWidth: layout.usesWideColumn ? layout.readingMaxWidth + 24 : .infinity)
    }

    private func attachmentStack(_ layout: MoteAdaptiveLayout) -> some View {
        let photos = model.session.draft.attachments.filter { $0.kind == .photo }
        let nonPhotos = model.session.draft.attachments.filter { $0.kind != .photo }
        return VStack(alignment: .leading, spacing: 10) {
            if !photos.isEmpty {
                if layout.usesWideColumn && photos.count > 1 {
                    LazyVGrid(
                        columns: Array(repeating: GridItem(.fixed(148), spacing: 10, alignment: .leading), count: layout.photoGridColumns),
                        alignment: .leading,
                        spacing: 10
                    ) {
                        ForEach(photos) { attachment in
                            photoAttachment(attachment)
                        }
                    }
                } else {
                    ForEach(photos) { attachment in
                        photoAttachment(attachment)
                    }
                }
            }
            ForEach(nonPhotos) { attachment in
                switch attachment.kind {
                case .photo:
                    EmptyView()
                case .audio:
                    audioAttachment(attachment)
                case .file:
                    fileAttachment(attachment)
                }
            }
            if model.isDescriptionExpanded {
                TextField(
                    "",
                    text: Binding(
                        get: { model.session.draft.sourceDescription },
                        set: model.updateSourceDescription
                    ),
                    axis: .vertical
                )
                .font(MoteFont.body)
                .tint(MoteDesignTokens.accent.color)
                .foregroundStyle(MoteDesignTokens.ink.color)
                .padding(.horizontal, 12)
                .padding(.vertical, 10)
                .frame(minHeight: 76, alignment: .topLeading)
                .background(MoteDesignTokens.surface.color)
                .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
                .overlay {
                    RoundedRectangle(cornerRadius: 12, style: .continuous)
                        .strokeBorder(MoteDesignTokens.controlBorder.color, lineWidth: 1)
                }
                .overlay(alignment: .topLeading) {
                    if model.session.draft.sourceDescription.isEmpty {
                        Text("资料说明")
                            .font(MoteFont.body)
                            .foregroundStyle(MoteDesignTokens.muted.color)
                            .padding(.horizontal, 12)
                            .padding(.top, 10)
                            .allowsHitTesting(false)
                            .accessibilityHidden(true)
                    }
                }
                .accessibilityLabel("资料说明")
                .accessibilityIdentifier("mote-source-description")
            } else {
                Button {
                    model.isDescriptionExpanded = true
                } label: {
                    HStack(spacing: 8) {
                        MoteIcon(.plus, size: 16)
                        Text("资料说明")
                            .font(MoteFont.action)
                    }
                    .foregroundStyle(MoteDesignTokens.accent.color)
                    .padding(.horizontal, 4)
                    .frame(minHeight: 44)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
            }
        }
        .padding(.horizontal, 16)
    }

    private func photoAttachment(_ attachment: EditorAttachment) -> some View {
        ZStack(alignment: .topTrailing) {
            if let image = UIImage(contentsOfFile: model.store.fileURL(for: attachment).path) {
                Image(uiImage: image)
                    .resizable()
                    .scaledToFill()
            } else {
                MoteDesignTokens.surfaceSunken.color
                    .overlay {
                        MoteIcon(.photo, size: 24)
                            .foregroundStyle(MoteDesignTokens.muted.color)
                    }
            }
        }
        .frame(width: 148, height: 112)
        .background(MoteDesignTokens.surfaceSunken.color)
        .clipShape(RoundedRectangle(cornerRadius: 12, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous)
                .strokeBorder(MoteDesignTokens.hair.color, lineWidth: 1)
        }
        .overlay(alignment: .topTrailing) {
            Button {
                model.remove(attachment)
            } label: {
                ZStack {
                    Circle()
                        .fill(Color.black.opacity(0.62))
                        .frame(width: 24, height: 24)
                    MoteIcon(.close, size: 16)
                        .foregroundStyle(.white)
                }
                .frame(width: 44, height: 44)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("移除照片")
            .padding(.top, -4)
            .padding(.trailing, -4)
        }
        .accessibilityIdentifier("mote-photo-attachment")
    }

    private func audioAttachment(_ attachment: EditorAttachment) -> some View {
        MoteGroup {
            HStack(spacing: 8) {
                Button {
                    do {
                        try audioPlayer.toggle(id: attachment.id, url: model.store.fileURL(for: attachment))
                    } catch {
                        model.errorMessage = "录音未能播放"
                    }
                } label: {
                    MoteIcon(audioPlayer.playingID == attachment.id ? .pause : .play, size: 20)
                        .foregroundStyle(MoteDesignTokens.ink.color)
                        .frame(width: 44, height: 44)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(audioPlayer.playingID == attachment.id ? "暂停录音" : "播放录音")
                VStack(alignment: .leading, spacing: 1) {
                    Text("录音")
                        .font(MoteFont.action)
                        .foregroundStyle(MoteDesignTokens.ink.color)
                    Text(Self.duration(attachment.duration ?? ((try? AVAudioPlayer(contentsOf: model.store.fileURL(for: attachment)).duration) ?? 0)))
                        .font(MoteFont.secondary)
                        .foregroundStyle(MoteDesignTokens.muted.color)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                MoteIconButton(icon: .close, label: "移除录音", style: .muted) {
                    audioPlayer.stop()
                    model.remove(attachment)
                }
            }
            .padding(.leading, 6)
            .padding(.trailing, 4)
            .padding(.vertical, 4)
        }
        .accessibilityIdentifier("mote-audio-attachment")
    }

    private func fileAttachment(_ attachment: EditorAttachment) -> some View {
        MoteGroup {
            HStack(spacing: 8) {
                MoteIcon(.file, size: 20)
                    .foregroundStyle(MoteDesignTokens.muted.color)
                    .frame(width: 44, height: 44)
                Text(attachment.fileName)
                    .font(MoteFont.body)
                    .foregroundStyle(MoteDesignTokens.ink.color)
                    .lineLimit(1)
                    .frame(maxWidth: .infinity, alignment: .leading)
                MoteIconButton(icon: .close, label: "移除文件", style: .muted) {
                    model.remove(attachment)
                }
            }
            .padding(.leading, 6)
            .padding(.trailing, 4)
            .padding(.vertical, 4)
        }
        .accessibilityIdentifier("mote-file-attachment")
    }

    private func startIntentCapture() {
        guard !didStartIntentCapture, scenePhase == .active else { return }
        didStartIntentCapture = true
        switch intent {
        case .record:
            break
        case .camera:
            startCamera()
        case .microphone:
            Task { await recording.start() }
        }
    }

    private func startCamera() {
        if UIImagePickerController.isSourceTypeAvailable(.camera) {
            isCameraPresented = true
        } else {
            model.errorMessage = "此设备无法拍照"
        }
    }

    private func toolbar(_ layout: MoteAdaptiveLayout) -> some View {
        HStack(spacing: 2) {
            MoteIconButton(icon: .camera, label: "拍照") {
                startCamera()
            }
            PhotosPicker(selection: $photoItem, matching: .images) {
                photoPickerLabel
            }
            .buttonStyle(.plain)
            .accessibilityLabel("照片")
            MoteIconButton(icon: .mic, label: "录音") {
                audioPlayer.stop()
                Task { await recording.start() }
            }
            MoteIconButton(icon: .file, label: "文件") {
                isFileImporterPresented = true
            }
            Spacer()
        }
        .padding(.horizontal, 8)
        .padding(.top, 4)
        .frame(height: 48)
        .moteReadableColumn(maxWidth: layout.usesWideColumn ? layout.readingMaxWidth + 24 : .infinity)
        .background(MoteDesignTokens.background.color)
        .overlay(alignment: .top) {
            Rectangle()
                .fill(MoteDesignTokens.hair.color)
                .frame(height: 1)
        }
        .accessibilityElement(children: .contain)
        .accessibilityLabel("添加")
    }

    @MainActor
    private var photoPickerLabel: some View {
        MoteIcon(.photo, size: 24)
            .foregroundStyle(MoteDesignTokens.ink.color)
            .frame(width: 44, height: 44)
            .contentShape(Rectangle())
    }

    private func importPhoto(_ item: PhotosPickerItem?) async {
        guard let item else { return }
        do {
            guard let data = try await item.loadTransferable(type: Data.self) else { return }
            model.add(try model.store.importData(data, kind: .photo, fileName: "照片.jpg"))
            photoItem = nil
        } catch {
            model.errorMessage = "照片未能添加"
        }
    }

    private func importFile(_ result: Result<URL, Error>) {
        do {
            let sourceURL = try result.get()
            let accessing = sourceURL.startAccessingSecurityScopedResource()
            defer {
                if accessing { sourceURL.stopAccessingSecurityScopedResource() }
            }
            let type = UTType(filenameExtension: sourceURL.pathExtension)
            let kind: EditorAttachmentKind
            let duration: TimeInterval?
            if type?.conforms(to: .audio) == true {
                kind = .audio
                duration = try? AVAudioPlayer(contentsOf: sourceURL).duration
            } else if type?.conforms(to: .image) == true {
                kind = .photo
                duration = nil
            } else {
                kind = .file
                duration = nil
            }
            model.add(try model.store.importFile(at: sourceURL, kind: kind, duration: duration ?? nil))
        } catch {
            model.errorMessage = "文件未能添加"
        }
    }

    private static func duration(_ duration: TimeInterval) -> String {
        let seconds = max(0, Int(duration.rounded()))
        return String(format: "%02d:%02d", seconds / 60, seconds % 60)
    }
}

@MainActor
final class MoteAudioPlayer: NSObject, ObservableObject, AVAudioPlayerDelegate {
    @Published private(set) var playingID: String?
    private var currentID: String?
    private var player: AVAudioPlayer?

    func toggle(id: String, url: URL) throws {
        if playingID == id {
            player?.pause()
            playingID = nil
            return
        }
        if currentID == id, let player {
            player.play()
            playingID = id
            return
        }
        stop()
        let player = try AVAudioPlayer(contentsOf: url)
        player.delegate = self
        player.prepareToPlay()
        player.play()
        self.player = player
        currentID = id
        playingID = id
    }

    func stop() {
        player?.stop()
        player = nil
        currentID = nil
        playingID = nil
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor [weak self] in
            self?.stop()
        }
    }
}

private struct CameraPicker: UIViewControllerRepresentable {
    let onCapture: (Data) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let controller = UIImagePickerController()
        controller.sourceType = .camera
        controller.cameraCaptureMode = .photo
        controller.delegate = context.coordinator
        return controller
    }

    func updateUIViewController(_ uiViewController: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator {
        Coordinator(onCapture: onCapture) {
            dismiss()
        }
    }

    @MainActor
    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        private let onCapture: (Data) -> Void
        private let close: () -> Void

        init(onCapture: @escaping (Data) -> Void, close: @escaping () -> Void) {
            self.onCapture = onCapture
            self.close = close
        }

        func imagePickerController(
            _ picker: UIImagePickerController,
            didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            if let image = info[.originalImage] as? UIImage, let data = image.jpegData(compressionQuality: 0.9) {
                onCapture(data)
            }
            close()
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            close()
        }
    }
}
