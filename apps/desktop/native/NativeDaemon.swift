import AppKit
import ApplicationServices
import CoreAudio
import Foundation

private func monotonicMillis() -> Int64 {
    Int64(DispatchTime.now().uptimeNanoseconds / 1_000_000)
}

private func isoNow() -> String {
    let f = ISO8601DateFormatter()
    f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    return f.string(from: Date())
}

/// Dedicated serial stdout writer so large JPEG RPC responses never stall the
/// main RunLoop, and bounded unsolicited events drop cleanly under backpressure.
private final class DaemonStdoutWriter {
    private let queue = DispatchQueue(label: "mote.daemon.stdout", qos: .utility)
    private let lock = NSLock()
    private var pendingEvents = 0
    private let maxPendingEvents = 64

    func writeReply(_ payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else { return }
        var line = data
        line.append(0x0A)
        queue.async {
            FileHandle.standardOutput.write(line)
        }
    }

    func writeEvent(_ payload: [String: Any], critical: Bool = false) {
        if !critical {
            lock.lock()
            if pendingEvents >= maxPendingEvents {
                lock.unlock()
                return
            }
            pendingEvents += 1
            lock.unlock()
        }

        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys]) else {
            if !critical {
                lock.lock(); pendingEvents = max(0, pendingEvents - 1); lock.unlock()
            }
            return
        }
        var line = data
        line.append(0x0A)
        queue.async { [weak self] in
            FileHandle.standardOutput.write(line)
            guard !critical, let self else { return }
            self.lock.lock()
            self.pendingEvents = max(0, self.pendingEvents - 1)
            self.lock.unlock()
        }
    }

    func flush(completion: @escaping () -> Void) {
        queue.async {
            completion()
        }
    }
}

/// Main-thread OS observer for NSWorkspace app activation, sleep/wake, and
/// optional AXObserver focused-window/title notifications. Starts disabled and
/// never reads AX or windows until explicitly enabled via RPC `watch`.
private final class DaemonEventWatcher {
    private let sessionId: String
    private let writer: DaemonStdoutWriter
    private var seq: Int64 = 0
    private var enabled = false
    private var observeWindows = false
    private var workspaceObservers: [NSObjectProtocol] = []
    private var axObserver: AXObserver?
    private var axObservedPid: pid_t = 0
    private var axObservedApp: AXUIElement?
    private var axObservedWindow: AXUIElement?
    private var micListenerDeviceID: AudioDeviceID = AudioDeviceID(kAudioObjectUnknown)
    private var micListenerBlock: AudioObjectPropertyListenerBlock?
    private var defaultInputDeviceBlock: AudioObjectPropertyListenerBlock?
    private var processListBlock: AudioObjectPropertyListenerBlock?
    private var processInputListeners: [AudioObjectID: AudioObjectPropertyListenerBlock] = [:]
    private var lastMicActive: Bool?

    init(sessionId: String, writer: DaemonStdoutWriter) {
        self.sessionId = sessionId
        self.writer = writer
    }

    func configure(enabled: Bool, observeWindows: Bool) {
        assert(Thread.isMainThread)
        self.enabled = enabled
        self.observeWindows = enabled && observeWindows
        if !enabled {
            teardown()
            return
        }
        if workspaceObservers.isEmpty {
            let center = NSWorkspace.shared.notificationCenter
            workspaceObservers.append(center.addObserver(forName: NSWorkspace.didActivateApplicationNotification, object: nil, queue: .main) { [weak self] note in
                bumpNativeFocusTransitionEpoch()
                guard let self, self.enabled else { return }
                let app = note.userInfo?[NSWorkspace.applicationUserInfoKey] as? NSRunningApplication ?? NSWorkspace.shared.frontmostApplication
                let id = foregroundIdentity(bundleID: app?.bundleIdentifier, name: app?.localizedName, pid: app?.processIdentifier)
                self.emit(event: "app_activated", payload: ["appId": id.id, "appName": id.name, "pid": id.pid])
                if self.observeWindows {
                    self.bindAXObserver(pid: pid_t(id.pid))
                } else {
                    self.teardownAX()
                }
            })
            workspaceObservers.append(center.addObserver(forName: NSWorkspace.willSleepNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self, self.enabled else { return }
                self.teardownAX()
                self.emit(event: "system_sleep", payload: [:])
            })
            workspaceObservers.append(center.addObserver(forName: NSWorkspace.didWakeNotification, object: nil, queue: .main) { [weak self] _ in
                guard let self, self.enabled else { return }
                self.emit(event: "system_wake", payload: [:])
                if self.observeWindows, let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier {
                    self.bindAXObserver(pid: pid)
                }
            })
        }
        if self.observeWindows, let pid = NSWorkspace.shared.frontmostApplication?.processIdentifier {
            bindAXObserver(pid: pid)
        } else {
            teardownAX()
        }
        installMicActivityListener()
    }

    func teardown() {
        assert(Thread.isMainThread)
        let center = NSWorkspace.shared.notificationCenter
        for observer in workspaceObservers {
            center.removeObserver(observer)
        }
        workspaceObservers.removeAll()
        teardownAX()
        teardownMicActivityListener()
    }

    private func installMicActivityListener() {
        assert(Thread.isMainThread)
        if defaultInputDeviceBlock == nil {
            var defaultAddr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultInputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            let defaultBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                DispatchQueue.main.async {
                    guard let self, self.enabled else { return }
                    self.rebindMicRunningListener()
                }
            }
            if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &defaultAddr, DispatchQueue.main, defaultBlock) == noErr {
                defaultInputDeviceBlock = defaultBlock
            }
        }
        if #available(macOS 14.2, *), processListBlock == nil {
            var procAddr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyProcessObjectList,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            let pBlock: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                DispatchQueue.main.async {
                    guard let self, self.enabled else { return }
                    self.rebindProcessInputListeners()
                    self.pollAndEmitMicActivity()
                }
            }
            if AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &procAddr, DispatchQueue.main, pBlock) == noErr {
                processListBlock = pBlock
            }
            rebindProcessInputListeners()
        }
        rebindMicRunningListener()
    }

    @available(macOS 14.2, *)
    private func rebindProcessInputListeners() {
        assert(Thread.isMainThread)
        let current = Set(allCoreAudioProcessObjectIDs())
        var inputAddr = AudioObjectPropertyAddress(
            mSelector: kAudioProcessPropertyIsRunningInput,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        // Remove listeners for audio processes that have exited.
        for (objID, block) in processInputListeners where !current.contains(objID) {
            _ = AudioObjectRemovePropertyListenerBlock(objID, &inputAddr, DispatchQueue.main, block)
            processInputListeners.removeValue(forKey: objID)
        }
        // Attach per-process input-running listener so pre-existing playback processes (e.g. Chrome/Zoom
        // already playing speaker audio on a duplex device) emit mic_activity immediately when mic starts.
        for objID in current where processInputListeners[objID] == nil {
            let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
                DispatchQueue.main.async {
                    guard let self, self.enabled else { return }
                    self.pollAndEmitMicActivity()
                }
            }
            if AudioObjectAddPropertyListenerBlock(objID, &inputAddr, DispatchQueue.main, block) == noErr {
                processInputListeners[objID] = block
            }
        }
    }

    private func pollAndEmitMicActivity() {
        assert(Thread.isMainThread)
        let active = isDefaultMicrophoneRunning()
        if lastMicActive == active { return }
        lastMicActive = active
        emit(event: "mic_activity", payload: [
            "micActive": active,
            "meetingApps": runningMeetingApplications(),
        ])
    }

    private func rebindMicRunningListener() {
        assert(Thread.isMainThread)
        if let block = micListenerBlock, micListenerDeviceID != kAudioObjectUnknown {
            var addr = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            _ = AudioObjectRemovePropertyListenerBlock(micListenerDeviceID, &addr, DispatchQueue.main, block)
            micListenerBlock = nil
            micListenerDeviceID = AudioDeviceID(kAudioObjectUnknown)
        }
        let deviceID = defaultInputAudioDeviceID()
        guard deviceID != kAudioObjectUnknown else {
            if lastMicActive == true {
                lastMicActive = false
                emit(event: "mic_activity", payload: [
                    "micActive": false,
                    "meetingApps": runningMeetingApplications(),
                ])
            }
            return
        }
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        let block: AudioObjectPropertyListenerBlock = { [weak self] _, _ in
            DispatchQueue.main.async {
                guard let self, self.enabled else { return }
                self.pollAndEmitMicActivity()
            }
        }
        if AudioObjectAddPropertyListenerBlock(deviceID, &addr, DispatchQueue.main, block) == noErr {
            micListenerDeviceID = deviceID
            micListenerBlock = block
            let previous = lastMicActive
            let active = isDefaultMicrophoneRunning()
            lastMicActive = active
            if (previous != nil && previous != active) || (previous == nil && active) {
                emit(event: "mic_activity", payload: [
                    "micActive": active,
                    "meetingApps": runningMeetingApplications(),
                ])
            }
        }
    }

    private func teardownMicActivityListener() {
        if let defaultBlock = defaultInputDeviceBlock {
            var defaultAddr = AudioObjectPropertyAddress(
                mSelector: kAudioHardwarePropertyDefaultInputDevice,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            _ = AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &defaultAddr, DispatchQueue.main, defaultBlock)
            defaultInputDeviceBlock = nil
        }
        if #available(macOS 14.2, *) {
            if let pBlock = processListBlock {
                var procAddr = AudioObjectPropertyAddress(
                    mSelector: kAudioHardwarePropertyProcessObjectList,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                _ = AudioObjectRemovePropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &procAddr, DispatchQueue.main, pBlock)
                processListBlock = nil
            }
            if !processInputListeners.isEmpty {
                var inputAddr = AudioObjectPropertyAddress(
                    mSelector: kAudioProcessPropertyIsRunningInput,
                    mScope: kAudioObjectPropertyScopeGlobal,
                    mElement: kAudioObjectPropertyElementMain
                )
                for (objID, block) in processInputListeners {
                    _ = AudioObjectRemovePropertyListenerBlock(objID, &inputAddr, DispatchQueue.main, block)
                }
                processInputListeners.removeAll()
            }
        }
        if let block = micListenerBlock, micListenerDeviceID != kAudioObjectUnknown {
            var addr = AudioObjectPropertyAddress(
                mSelector: kAudioDevicePropertyDeviceIsRunningSomewhere,
                mScope: kAudioObjectPropertyScopeGlobal,
                mElement: kAudioObjectPropertyElementMain
            )
            _ = AudioObjectRemovePropertyListenerBlock(micListenerDeviceID, &addr, DispatchQueue.main, block)
        }
        micListenerBlock = nil
        micListenerDeviceID = AudioDeviceID(kAudioObjectUnknown)
        if lastMicActive == true {
            emit(event: "mic_activity", payload: [
                "micActive": false,
                "meetingApps": [],
            ])
        }
        lastMicActive = nil
    }

    private func teardownAX() {
        if let observer = axObserver {
            if let win = axObservedWindow {
                AXObserverRemoveNotification(observer, win, kAXTitleChangedNotification as CFString)
            }
            if let app = axObservedApp {
                AXObserverRemoveNotification(observer, app, kAXFocusedWindowChangedNotification as CFString)
            }
            CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(observer), .defaultMode)
        }
        axObserver = nil
        axObservedPid = 0
        axObservedApp = nil
        axObservedWindow = nil
    }

    private func bindAXObserver(pid: pid_t) {
        assert(Thread.isMainThread)
        teardownAX()
        guard pid > 0, AXIsProcessTrusted() else { return }
        var observer: AXObserver?
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        let callback: AXObserverCallback = { _, _, notification, userData in
            guard let userData else { return }
            let watcher = Unmanaged<DaemonEventWatcher>.fromOpaque(userData).takeUnretainedValue()
            watcher.handleAXNotification(notification as String)
        }
        guard AXObserverCreate(pid, callback, &observer) == .success, let created = observer else { return }
        let appElement = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appElement, 0.05)
        AXObserverAddNotification(created, appElement, kAXFocusedWindowChangedNotification as CFString, refcon)
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .defaultMode)
        axObserver = created
        axObservedPid = pid
        axObservedApp = appElement
        rebindFocusedWindowTitleObserver()
    }

    private func rebindFocusedWindowTitleObserver() {
        guard let observer = axObserver, let appElement = axObservedApp else { return }
        if let oldWin = axObservedWindow {
            AXObserverRemoveNotification(observer, oldWin, kAXTitleChangedNotification as CFString)
            axObservedWindow = nil
        }
        var focusedRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(appElement, kAXFocusedWindowAttribute as CFString, &focusedRef) == .success,
              let focused = focusedRef,
              CFGetTypeID(focused) == AXUIElementGetTypeID() else { return }
        let win = unsafeBitCast(focused, to: AXUIElement.self)
        AXUIElementSetMessagingTimeout(win, 0.05)
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        AXObserverAddNotification(observer, win, kAXTitleChangedNotification as CFString, refcon)
        axObservedWindow = win
    }

    private func handleAXNotification(_ notification: String) {
        bumpNativeFocusTransitionEpoch()
        guard enabled, observeWindows else { return }
        if notification == kAXFocusedWindowChangedNotification as String {
            rebindFocusedWindowTitleObserver()
        }
        let app = NSWorkspace.shared.frontmostApplication
        let id = foregroundIdentity(bundleID: app?.bundleIdentifier, name: app?.localizedName, pid: app?.processIdentifier)
        emit(event: "window_changed", payload: [
            "appId": id.id,
            "appName": id.name,
            "pid": id.pid,
            "notification": notification,
        ])
    }

    private func emit(event: String, payload: [String: Any]) {
        seq += 1
        let critical = (event == "app_activated" || event == "system_sleep" || event == "system_wake" || event == "mic_activity")
        writer.writeEvent([
            "event": event,
            "sessionId": sessionId,
            "seq": seq,
            "monotonicMs": monotonicMillis(),
            "observedAt": isoNow(),
            "payload": payload,
        ], critical: critical)
    }
}

private final class DaemonState {
    private let lock = NSLock()
    private var inFlight = 0
    private var screenCaptureInFlight = false
    private let maxInFlight = 16

    func tryAcquire(isScreenCapture: Bool) -> String? {
        lock.lock()
        defer { lock.unlock() }
        if inFlight >= maxInFlight { return "busy" }
        if isScreenCapture && screenCaptureInFlight { return "coalesced" }
        inFlight += 1
        if isScreenCapture { screenCaptureInFlight = true }
        return nil
    }

    func release(isScreenCapture: Bool) {
        lock.lock()
        inFlight = max(0, inFlight - 1)
        if isScreenCapture { screenCaptureInFlight = false }
        lock.unlock()
    }
}

private func daemonCapabilities() -> [String: Any] {
    var processTap = false
    if #available(macOS 14.2, *) { processTap = true }
    return [
        "sckScreenshot": true,
        "axObserver": true,
        "processTap": processTap,
    ]
}

func runNativeDaemon() {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)

    let sessionId = UUID().uuidString.lowercased()
    let writer = DaemonStdoutWriter()
    let watcher = DaemonEventWatcher(sessionId: sessionId, writer: writer)
    let state = DaemonState()
    let rpcQueue = DispatchQueue(label: "mote.daemon.rpc", qos: .userInitiated, attributes: .concurrent)
    let axQueue = DispatchQueue(label: "mote.daemon.ax", qos: .userInitiated)

    let osVersion = ProcessInfo.processInfo.operatingSystemVersion
    writer.writeReply([
        "event": "ready",
        "protocolVersion": 1,
        "sessionId": sessionId,
        "monotonicMs": monotonicMillis(),
        "macOSVersion": "\(osVersion.majorVersion).\(osVersion.minorVersion).\(osVersion.patchVersion)",
        "capabilities": daemonCapabilities(),
        "permissions": [
            "screen": CGPreflightScreenCaptureAccess(),
            "accessibility": AXIsProcessTrusted(),
        ],
    ])

    let shutdownNow = {
        DispatchQueue.main.async {
            // Tear down BEFORE flushing stdout so any final critical mic_activity(false) event is delivered.
            watcher.teardown()
            writer.flush {
                exit(0)
            }
        }
    }

    DispatchQueue.global(qos: .userInitiated).async {
        let stdinHandle = FileHandle.standardInput
        var buffer = Data()
        let maxLineBytes = 12 * 1024 * 1024

        while true {
            let chunk = stdinHandle.availableData
            if chunk.isEmpty {
                shutdownNow()
                return
            }
            buffer.append(chunk)
            if buffer.count > maxLineBytes {
                buffer.removeAll(keepingCapacity: false)
                continue
            }
            while let newline = buffer.firstIndex(of: 0x0A) {
                let lineData = buffer.subdata(in: buffer.startIndex..<newline)
                buffer.removeSubrange(buffer.startIndex...newline)
                guard !lineData.isEmpty else { continue }
                guard let request = (try? JSONSerialization.jsonObject(with: lineData)) as? [String: Any],
                      let id = request["id"] as? String, !id.isEmpty, id.count <= 128,
                      let cmd = request["cmd"] as? String, !cmd.isEmpty else { continue }
                let params = (request["params"] as? [String: Any]) ?? [:]

                if cmd == "shutdown" {
                    writer.writeReply(["id": id, "ok": true, "result": ["stopped": true]])
                    shutdownNow()
                    return
                }

                let isCapture = (cmd == "capture-screen")
                if let rejection = state.tryAcquire(isScreenCapture: isCapture) {
                    writer.writeReply(["id": id, "ok": false, "error": rejection])
                    continue
                }

                let reply: ([String: Any]?, String?) -> Void = { result, error in
                    state.release(isScreenCapture: isCapture)
                    if let error = error {
                        writer.writeReply(["id": id, "ok": false, "error": error])
                    } else {
                        writer.writeReply(["id": id, "ok": true, "result": result ?? [:]])
                    }
                }

                switch cmd {
                case "ping":
                    reply(["pong": true, "monotonicMs": monotonicMillis(), "sessionId": sessionId], nil)
                case "watch":
                    let enabled = (params["enabled"] as? Bool) ?? false
                    let observeWindows = (params["observeWindows"] as? Bool) ?? false
                    DispatchQueue.main.async {
                        watcher.configure(enabled: enabled, observeWindows: observeWindows)
                        reply(["enabled": enabled, "observeWindows": enabled && observeWindows], nil)
                    }
                case "activity":
                    DispatchQueue.main.async {
                        var res = helperActivity()
                        res["monotonicMs"] = monotonicMillis()
                        reply(res, nil)
                    }
                case "active":
                    DispatchQueue.main.async {
                        do { reply(try helperActive(), nil) }
                        catch { reply(nil, "active_failed") }
                    }
                case "power":
                    rpcQueue.async { reply(helperPowerState(), nil) }
                case "device":
                    rpcQueue.async { reply(helperDeviceInfo(), nil) }
                case "installed-apps":
                    rpcQueue.async { reply(helperInstalledApps(), nil) }
                case "permission-settings-window":
                    DispatchQueue.main.async { reply(helperPermissionSettingsWindow(), nil) }
                case "calendar-status":
                    rpcQueue.async { reply(helperCalendarStatus(), nil) }
                case "notifications":
                    rpcQueue.async { reply(helperNotifications(), nil) }
                case "ocr":
                    rpcQueue.async {
                        guard let b64 = params["imageBase64"] as? String,
                              let bytes = Data(base64Encoded: b64) else {
                            reply(nil, "invalid_image")
                            return
                        }
                        do { reply(try helperRecognizeOcr(bytes), nil) }
                        catch { reply(nil, "ocr_failed") }
                    }
                case "qr":
                    rpcQueue.async {
                        guard let b64 = params["imageBase64"] as? String,
                              let bytes = Data(base64Encoded: b64) else {
                            reply(nil, "invalid_image")
                            return
                        }
                        do { reply(try helperRecognizeQr(bytes), nil) }
                        catch { reply(nil, "qr_failed") }
                    }
                case "ax-context":
                    axQueue.async {
                        reply(captureAXContext(params), nil)
                    }
                case "audio-activity":
                    DispatchQueue.main.async {
                        reply(helperAudioActivity(), nil)
                    }
                case "capture-screen":
                    captureScreenAsync(params) { result in
                        reply(result, nil)
                    }
                default:
                    reply(nil, "unknown_command")
                }
            }
        }
    }

    app.run()
}

// FSEvents can coalesce the first directory change for several seconds.
// Arm a vnode listener before the initial scan. Only opaque subscription
// numbers cross stdout. Closing the parent's pipe releases every descriptor.
func watchSourceRoots() {
    let queue = DispatchQueue(label: "mote.source-roots")
    var roots: [Int: DispatchSourceFileSystemObject] = [:]
    func send(_ event: String, _ id: Int) {
        FileHandle.standardOutput.write(Data("\(event) \(id)\n".utf8))
    }
    while let line = readLine() {
        guard let data = line.data(using: .utf8),
              let request = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
              let id = request["id"] as? Int else { return }
        roots.removeValue(forKey: id)?.cancel()
        guard let path = request["path"] as? String else { continue }
        let fd = open(path, O_EVTONLY | O_NOFOLLOW | O_CLOEXEC)
        guard fd >= 0 else { queue.sync { send("error", id) }; continue }
        let source = DispatchSource.makeFileSystemObjectSource(fileDescriptor: fd,
            eventMask: [.write, .rename, .delete, .revoke], queue: queue)
        source.setRegistrationHandler { send("ready", id) }
        source.setEventHandler { send("change", id) }
        source.setCancelHandler { close(fd) }
        roots[id] = source
        source.activate()
    }
    for source in roots.values { source.cancel() }
}
