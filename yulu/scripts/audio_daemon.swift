// Yulu audio_daemon: AVAudioEngine mic + ScreenCaptureKit sys, source-separated stereo WAV.
// 替代 BlackHole + SoX 的方案。
//
// 编译:
//   swiftc -o audio_daemon audio_daemon.swift \
//     -framework Cocoa -framework ScreenCaptureKit \
//     -framework AVFoundation -framework CoreMedia -framework CoreAudio

import Cocoa
import ScreenCaptureKit
import AVFoundation
import CoreMedia
import CoreAudio
import AudioToolbox

let HOME = FileManager.default.homeDirectoryForCurrentUser
let SERVICE_OWNER = ProcessInfo.processInfo.environment["YULU_SERVICE_OWNER"] ?? "unmanaged"
let PRODUCT_VERSION = Bundle.main.object(forInfoDictionaryKey: "YuluReleaseVersion") as? String ?? ""
let BUNDLE_VERSION = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? ""
let CAPTURE_IPC_VERSION = 1

func realDirectoryURL(_ path: String) -> URL? {
    var buffer = [CChar](repeating: 0, count: Int(PATH_MAX))
    let resolved = buffer.withUnsafeMutableBufferPointer { output in
        path.withCString { input in
            Darwin.realpath(input, output.baseAddress)
        }
    }
    guard resolved != nil else { return nil }
    return URL(fileURLWithPath: String(cString: buffer), isDirectory: true)
}

func canonicalDirectory(_ raw: String) -> URL? {
    let value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !value.isEmpty, !value.contains("\0") else { return nil }
    let expanded = value.hasPrefix("~/")
        ? HOME.appendingPathComponent(String(value.dropFirst(2)), isDirectory: true).path
        : value
    guard expanded.hasPrefix("/") else { return nil }
    let manager = FileManager.default
    var existing = URL(fileURLWithPath: expanded, isDirectory: true).standardizedFileURL
    var missing: [String] = []
    while true {
        var isDirectory: ObjCBool = false
        if manager.fileExists(atPath: existing.path, isDirectory: &isDirectory) {
            guard isDirectory.boolValue,
                  var resolved = realDirectoryURL(existing.path) else { return nil }
            for component in missing {
                resolved.appendPathComponent(component, isDirectory: true)
            }
            return resolved
        }
        if (try? manager.destinationOfSymbolicLink(atPath: existing.path)) != nil {
            return nil
        }
        let parent = existing.deletingLastPathComponent()
        guard parent.path != existing.path else { return nil }
        missing.insert(existing.lastPathComponent, at: 0)
        existing = parent
    }
}

func normalizedPathComponents(_ url: URL) -> [String] {
    url.standardizedFileURL.pathComponents
        .filter { $0 != "/" }
        .map { $0.precomposedStringWithCanonicalMapping.lowercased(with: Locale(identifier: "en_US_POSIX")) }
}

func isSameOrNested(_ candidate: URL, under root: URL) -> Bool {
    let path = normalizedPathComponents(candidate)
    let base = normalizedPathComponents(root)
    return path.count >= base.count && Array(path.prefix(base.count)) == base
}

func pathsOverlap(_ left: URL, _ right: URL) -> Bool {
    isSameOrNested(left, under: right) || isSameOrNested(right, under: left)
}

func environmentDirectory(_ name: String, fallback: URL) -> URL {
    guard let raw = ProcessInfo.processInfo.environment[name],
          raw.hasPrefix("/"),
          !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return fallback
    }
    return URL(fileURLWithPath: raw, isDirectory: true).standardizedFileURL
}

let DURABLE_DATA_DIR = environmentDirectory(
    "YULU_APPLICATION_SUPPORT_DIR",
    fallback: HOME.appendingPathComponent("Library/Application Support/Yulu", isDirectory: true)
)
let IPC_DIR = environmentDirectory(
    "YULU_IPC_DIR",
    fallback: HOME.appendingPathComponent("Library/Caches/Yulu", isDirectory: true)
)
let LOGS_DIR = environmentDirectory(
    "YULU_LOG_DIR",
    fallback: HOME.appendingPathComponent("Library/Logs/Yulu", isDirectory: true)
)
let LEGACY_READ_ONLY_DATA_DIR = environmentDirectory(
    "YULU_LEGACY_READ_ONLY_DATA_DIR",
    fallback: HOME.appendingPathComponent(".config/yulu", isDirectory: true)
)
let CONFIG_DIR = DURABLE_DATA_DIR
let CONFIG_READ_PATHS = [
    DURABLE_DATA_DIR.appendingPathComponent("config.json"),
    LEGACY_READ_ONLY_DATA_DIR.appendingPathComponent("config.json"),
]
let SOCKET_PATH = IPC_DIR.appendingPathComponent("audio_daemon.sock")
let SOCKET_LOCK_PATH = IPC_DIR.appendingPathComponent(".audio_daemon.lock")
let STATE_PATH = DURABLE_DATA_DIR.appendingPathComponent(".state.json")
let PID_PATH = IPC_DIR.appendingPathComponent(".audio_daemon.pid")
let LOG_PATH = LOGS_DIR.appendingPathComponent("audio_daemon.log")
let DEFAULT_SILENCE_THRESHOLD: Float = 0.01
let DEFAULT_SILENCE_SEC: TimeInterval = 300
let SAMPLE_RATE: UInt32 = 48000
let DEFAULT_MIC_GAIN: Float = 2.4

/// Seconds on the host clock, the time base every capture timestamp shares
/// (AVAudioTime.hostTime, AudioTimeStamp.mHostTime, the CoreMedia host clock).
let HOST_CLOCK_SECONDS_PER_TICK: Double = {
    var info = mach_timebase_info_data_t()
    mach_timebase_info(&info)
    return info.denom == 0 ? 1e-9 : Double(info.numer) / Double(info.denom) / 1_000_000_000
}()

func hostClockSeconds(ticks: UInt64 = mach_absolute_time()) -> Double {
    Double(ticks) * HOST_CLOCK_SECONDS_PER_TICK
}

var SYS_READY = false
// Access is observed by an actual probe/capture attempt. Intentionally skipping
// system audio for dictation is not evidence that macOS revoked access.
final class SystemAudioAccessObservation {
    private let lock = NSLock()
    private var value = "unknown"

    var status: String {
        lock.lock(); defer { lock.unlock() }
        return value
    }

    func recordCheck(succeeded: Bool) {
        lock.lock(); defer { lock.unlock() }
        // A device/setup error does not prove permission was denied.
        value = succeeded ? "granted" : "check_failed"
    }
}
let SYS_ACCESS = SystemAudioAccessObservation()

func recordSystemAudioCheck(succeeded: Bool, error: String = "") {
    SYS_READY = succeeded
    SYS_ERROR = error
    SYS_ACCESS.recordCheck(succeeded: succeeded)
}

/// When true, SCStream / ScreenCaptureKit is intentionally not started
/// (voicemail / dictation use case). The WAV's R channel stays at 0.
var SYS_DISABLED = false
var SYS_ERROR = ""
var MIC_READY = false
var MIC_ERROR = ""
var SYS_FORMAT_LOGGED = false

func defaultRecordingDir() -> URL {
    let candidate = HOME.appendingPathComponent("Movies/Yulu", isDirectory: true)
    guard let safe = safeMediaDirectory(candidate.path) else {
        fatalError("no safe Yulu Media Library path")
    }
    return safe
}

func runtimeScriptDir() -> URL {
    if let override = ProcessInfo.processInfo.environment["YULU_SCRIPT_DIR"],
       !override.isEmpty {
        return URL(fileURLWithPath: override, isDirectory: true)
    }
    let bundle = Bundle.main.bundleURL
    if bundle.lastPathComponent == "YuluCapture.app" {
        let productApp = bundle
            .deletingLastPathComponent() // Helpers
            .deletingLastPathComponent() // Contents
            .deletingLastPathComponent() // Yulu.app
        return productApp.appendingPathComponent("Contents/Resources/runtime/yulu/scripts", isDirectory: true)
    }
    return bundle.deletingLastPathComponent()
}

func bundledPythonExecutable() -> URL? {
    let bundle = Bundle.main.bundleURL
    if bundle.lastPathComponent == "YuluCapture.app" {
        let productApp = bundle
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
        let bundled = productApp.appendingPathComponent(
            "Contents/Resources/runtime/python/bin/python3"
        )
        if FileManager.default.isExecutableFile(atPath: bundled.path) {
            return bundled
        }
    }
    if let override = ProcessInfo.processInfo.environment["YULU_PYTHON"],
       override.hasPrefix("/"),
       FileManager.default.isExecutableFile(atPath: override) {
        return URL(fileURLWithPath: override)
    }
    return nil
}

func configuredRecordingDirectory(_ raw: String) -> URL? {
    safeMediaDirectory(raw)
}

func safeMediaDirectory(_ raw: String) -> URL? {
    guard let candidate = canonicalDirectory(raw) else { return nil }
    let operationalRoots = [DURABLE_DATA_DIR, IPC_DIR, LOGS_DIR, LEGACY_READ_ONLY_DATA_DIR]
    for root in operationalRoots {
        guard let canonicalRoot = canonicalDirectory(root.path) else { return nil }
        if pathsOverlap(candidate, canonicalRoot) { return nil }
    }
    return candidate
}

func loadRecordingDir() -> URL {
    if let raw = ProcessInfo.processInfo.environment["YULU_MEDIA_LIBRARY_DIR"],
       let configured = safeMediaDirectory(raw) {
        return configured
    }
    for configPath in CONFIG_READ_PATHS {
        guard let data = try? Data(contentsOf: configPath),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let audio = json["audio"] as? [String: Any],
              let raw = audio["output_dir"] as? String,
              let configured = configuredRecordingDirectory(raw) else {
            continue
        }
        return configured
    }
    return defaultRecordingDir()
}

let RECORDING_DIR = loadRecordingDir()

/// `audio.echo_cancellation` for a recording that starts without a request
/// (one resumed after the daemon restarted). A start request carries its own.
func loadEchoCancellationSetting() -> Bool {
    for configPath in CONFIG_READ_PATHS {
        guard let data = try? Data(contentsOf: configPath),
              let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            continue
        }
        if let audio = json["audio"] as? [String: Any], let enabled = audio["echo_cancellation"] as? Bool {
            return enabled
        }
        return true
    }
    return true
}

func safeRecordingSubdirectory(_ raw: String) -> URL? {
    guard let candidate = canonicalDirectory(raw),
          let recordingRoot = canonicalDirectory(RECORDING_DIR.path),
          isSameOrNested(candidate, under: recordingRoot) else {
        return nil
    }
    return candidate
}

var logFile: FileHandle?
func log(_ msg: String) {
    let df = DateFormatter(); df.dateFormat = "yyyy-MM-dd HH:mm:ss"
    let line = "[\(df.string(from: Date()))] \(msg)"
    print(line); fflush(stdout)
    logFile?.write(Data((line + "\n").utf8))
}

func launchMeetingSilencePrompt() -> Bool {
    let scriptDir = runtimeScriptDir()
    let meetingDaemon = scriptDir.appendingPathComponent("meeting_daemon.py")
    guard FileManager.default.fileExists(atPath: meetingDaemon.path),
          let python = bundledPythonExecutable() else {
        log("Silence prompt adapter missing: \(meetingDaemon.path)")
        return false
    }
    let task = Process()
    task.executableURL = python
    task.arguments = ["-B", meetingDaemon.path, "auto_stop", "--reason", "silence"]
    var environment = ProcessInfo.processInfo.environment
    environment["PYTHONPATH"] = scriptDir.path
    environment["PYTHONDONTWRITEBYTECODE"] = "1"
    task.environment = environment
    task.currentDirectoryURL = scriptDir
    do {
        try task.run()
        log("🔇 Silence threshold reached — asking before stopping meeting recording")
        return true
    } catch {
        log("Silence prompt launch failed: \(error)")
        return false
    }
}

// ─── WAV 写入器 ───────────────────────────────────────

final class AnchoredRecordingDirectory {
    let rootURL: URL
    let targetURL: URL
    private let rootFD: Int32
    private let targetFD: Int32
    private let rootMetadata: stat
    private let targetMetadata: stat

    init?(root: URL, target: URL) {
        let approvedRoot = root
        let approvedTarget = target
        guard isSameOrNested(approvedTarget, under: approvedRoot),
              let openedRoot = Self.openOrCreateAbsoluteDirectory(approvedRoot) else {
            return nil
        }
        var openedRootMetadata = stat()
        guard Darwin.fstat(openedRoot, &openedRootMetadata) == 0 else {
            Darwin.close(openedRoot)
            return nil
        }
        let rootComponents = approvedRoot.pathComponents
        let targetComponents = approvedTarget.pathComponents
        let relativeComponents = Array(targetComponents.dropFirst(rootComponents.count))
        guard let openedTarget = Self.openOrCreateRelativeDirectory(
            parentFD: openedRoot,
            components: relativeComponents
        ) else {
            Darwin.close(openedRoot)
            return nil
        }
        var openedTargetMetadata = stat()
        guard Darwin.fstat(openedTarget, &openedTargetMetadata) == 0,
              Self.pathStillNamesDirectory(approvedRoot, metadata: openedRootMetadata),
              Self.pathStillNamesDirectory(approvedTarget, metadata: openedTargetMetadata) else {
            Darwin.close(openedTarget)
            Darwin.close(openedRoot)
            return nil
        }
        rootURL = approvedRoot
        targetURL = approvedTarget
        rootFD = openedRoot
        targetFD = openedTarget
        rootMetadata = openedRootMetadata
        targetMetadata = openedTargetMetadata
    }

    deinit {
        Darwin.close(targetFD)
        Darwin.close(rootFD)
    }

    func createFile(named filename: String) -> (url: URL, handle: FileHandle)? {
        guard !filename.isEmpty,
              filename != ".",
              filename != "..",
              !filename.contains("/"),
              stillAnchored() else {
            return nil
        }
        let fd = filename.withCString {
            Darwin.openat(
                targetFD,
                $0,
                O_RDWR | O_CREAT | O_EXCL | O_NOFOLLOW,
                mode_t(0o600)
            )
        }
        guard fd >= 0 else { return nil }
        guard stillAnchored() else {
            Darwin.close(fd)
            filename.withCString { _ = Darwin.unlinkat(targetFD, $0, 0) }
            return nil
        }
        return (
            targetURL.appendingPathComponent(filename, isDirectory: false),
            FileHandle(fileDescriptor: fd, closeOnDealloc: true)
        )
    }

    func removeFile(named filename: String) {
        filename.withCString { _ = Darwin.unlinkat(targetFD, $0, 0) }
    }

    private func stillAnchored() -> Bool {
        Self.pathStillNamesDirectory(rootURL, metadata: rootMetadata)
            && Self.pathStillNamesDirectory(targetURL, metadata: targetMetadata)
    }

    private static func openOrCreateAbsoluteDirectory(_ url: URL) -> Int32? {
        var directoryFD = Darwin.open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        guard directoryFD >= 0 else { return nil }
        for component in url.pathComponents where component != "/" {
            guard let nextFD = openOrCreateDirectory(parentFD: directoryFD, name: component) else {
                Darwin.close(directoryFD)
                return nil
            }
            Darwin.close(directoryFD)
            directoryFD = nextFD
        }
        return directoryFD
    }

    private static func openOrCreateRelativeDirectory(
        parentFD: Int32,
        components: [String]
    ) -> Int32? {
        var directoryFD = Darwin.dup(parentFD)
        guard directoryFD >= 0 else { return nil }
        for component in components {
            guard component != ".", component != "..", !component.contains("/"),
                  let nextFD = openOrCreateDirectory(parentFD: directoryFD, name: component) else {
                Darwin.close(directoryFD)
                return nil
            }
            Darwin.close(directoryFD)
            directoryFD = nextFD
        }
        return directoryFD
    }

    private static func openOrCreateDirectory(parentFD: Int32, name: String) -> Int32? {
        let flags = O_RDONLY | O_DIRECTORY | O_NOFOLLOW
        var opened = name.withCString { Darwin.openat(parentFD, $0, flags) }
        if opened < 0 && errno == ENOENT {
            let created = name.withCString { Darwin.mkdirat(parentFD, $0, mode_t(0o700)) }
            guard created == 0 || errno == EEXIST else { return nil }
            opened = name.withCString { Darwin.openat(parentFD, $0, flags) }
        }
        return opened >= 0 ? opened : nil
    }

    private static func pathStillNamesDirectory(_ url: URL, metadata: stat) -> Bool {
        var current = stat()
        let result = url.path.withCString { Darwin.lstat($0, &current) }
        return result == 0
            && (current.st_mode & S_IFMT) == S_IFDIR
            && current.st_dev == metadata.st_dev
            && current.st_ino == metadata.st_ino
    }
}

class WavWriter {
    let url: URL
    private let directory: AnchoredRecordingDirectory
    private var handle: FileHandle?
    private var audioSize: UInt32 = 0
    private var lastHeaderPatch = Date.distantPast
    private let lock = NSLock()

    init?(directory: AnchoredRecordingDirectory, filename: String) {
        guard let created = directory.createFile(named: filename) else { return nil }
        self.url = created.url
        self.directory = directory
        // 82 bytes = RIFF(12) + fmt chunk(24) + LIST-INFO-ICMT chunk(38) + data header(8)
        let h = created.handle
        do {
            try h.write(contentsOf: Data(repeating: 0, count: 82))
        } catch {
            try? h.close()
            directory.removeFile(named: filename)
            return nil
        }
        self.handle = h
        patchHeader(sync: true)
    }

    func append(_ data: Data) {
        lock.lock(); defer { lock.unlock() }
        guard let h = handle, !data.isEmpty else { return }
        do {
            try h.seekToEnd()
            try h.write(contentsOf: data)
            audioSize &+= UInt32(data.count)
            // Crash-resilience: keep the WAV header close to current size so a
            // force-kill still leaves a mostly playable file, not a 0-byte ghost.
            if Date().timeIntervalSince(lastHeaderPatch) >= 5 {
                patchHeaderLocked(sync: true)
            }
        } catch {
            log("WAV append failed: \(error)")
        }
    }

    func finalize() {
        lock.lock(); defer { lock.unlock() }
        patchHeaderLocked(sync: true)
        try? handle?.close()
        handle = nil
    }

    private func patchHeader(sync: Bool) {
        lock.lock(); defer { lock.unlock() }
        patchHeaderLocked(sync: sync)
    }

    private func patchHeaderLocked(sync: Bool) {
        let HDR_BYTES: UInt32 = 82
        let fileSize = audioSize + HDR_BYTES - 8  // RIFF size = total - 8

        var h = Data()
        // RIFF header
        h.append(contentsOf: [0x52,0x49,0x46,0x46] as [UInt8])   // "RIFF"
        var v32 = fileSize.littleEndian
        withUnsafeBytes(of: &v32) { h.append(Data($0)) }
        h.append(contentsOf: [0x57,0x41,0x56,0x45] as [UInt8])   // "WAVE"

        // fmt chunk
        h.append(contentsOf: [0x66,0x6D,0x74,0x20] as [UInt8])   // "fmt "
        v32 = UInt32(16).littleEndian
        withUnsafeBytes(of: &v32) { h.append(Data($0)) }
        var v16 = UInt16(1).littleEndian                          // PCM
        withUnsafeBytes(of: &v16) { h.append(Data($0)) }
        v16 = UInt16(2).littleEndian                              // channels=2
        withUnsafeBytes(of: &v16) { h.append(Data($0)) }
        v32 = UInt32(48000).littleEndian                          // sample rate
        withUnsafeBytes(of: &v32) { h.append(Data($0)) }
        v32 = UInt32(48000 * 2 * 2).littleEndian                  // byte rate
        withUnsafeBytes(of: &v32) { h.append(Data($0)) }
        v16 = UInt16(4).littleEndian                              // block align
        withUnsafeBytes(of: &v16) { h.append(Data($0)) }
        v16 = UInt16(16).littleEndian                             // bits/sample
        withUnsafeBytes(of: &v16) { h.append(Data($0)) }

        // LIST chunk with INFO/ICMT="Yulu DualTrack v1\0"
        h.append(contentsOf: [0x4C,0x49,0x53,0x54] as [UInt8])   // "LIST"
        v32 = UInt32(30).littleEndian                             // LIST body size
        withUnsafeBytes(of: &v32) { h.append(Data($0)) }
        h.append(contentsOf: [0x49,0x4E,0x46,0x4F] as [UInt8])   // "INFO"
        h.append(contentsOf: [0x49,0x43,0x4D,0x54] as [UInt8])   // "ICMT"
        v32 = UInt32(18).littleEndian                             // ICMT payload size
        withUnsafeBytes(of: &v32) { h.append(Data($0)) }
        // "Yulu DualTrack v1\0" = 18 bytes (even, no pad needed)
        h.append("Yulu DualTrack v1".data(using: .ascii)!)
        h.append(contentsOf: [0x00] as [UInt8])                   // null terminator

        // data chunk header
        h.append(contentsOf: [0x64,0x61,0x74,0x61] as [UInt8])   // "data"
        v32 = audioSize.littleEndian
        withUnsafeBytes(of: &v32) { h.append(Data($0)) }

        precondition(h.count == 82, "WAV header must be exactly 82 bytes (got \(h.count))")

        do {
            try handle?.seek(toOffset: 0)
            try handle?.write(contentsOf: h)
            try handle?.seekToEnd()
            if sync { handle?.synchronizeFile() }
            lastHeaderPatch = Date()
        } catch {
            log("WAV header patch failed: \(error)")
        }
    }
}

func normalizeToDBFS(_ samples: [Int16], targetDB: Float = -20) -> [Int16] {
    guard !samples.isEmpty else { return samples }
    var sum: Float = 0; let m = Float(Int(Int16.max) * Int(Int16.max))
    for s in samples { sum += Float(s) * Float(s) / m }
    let rms = sqrt(sum / Float(samples.count))
    guard rms > 0.0001 else { return samples }
    let gain = pow(10.0, targetDB / 20.0) / rms
    let clamped = min(max(gain, 0.1), 10.0)
    return samples.map { Int16(max(-1.0, min(1.0, Float($0) / Float(Int16.max) * clamped)) * Float(Int16.max)) }
}

// ─── 状态管理 ──────────────────────────────────────────

func writeState(recording: Bool, title: String = "", path: String = "") {
    let df = ISO8601DateFormatter()
    var d: [String: Any] = [
        "version": 2,
        "recording": recording,
        "status": recording ? "recording" : "idle",
        "title": recording ? title : "",
        "file_path": recording ? path : "",
        "audio_path": recording ? path : "",
        "backend": "daemon",
        "started_at": recording ? df.string(from: Date()) : "",
        "updated_at": df.string(from: Date()),
    ]
    if recording, let prior = readStateDict(), (prior["recording"] as? Bool) == true {
        var segments = (prior["segments"] as? [String]) ?? []
        if let oldPath = (prior["audio_path"] as? String) ?? (prior["file_path"] as? String),
           !oldPath.isEmpty && !segments.contains(oldPath) {
            segments.append(oldPath)
        }
        if !path.isEmpty && !segments.contains(path) {
            segments.append(path)
        }
        d["segments"] = segments
        d["resume_count"] = prior["resume_count"] ?? 0
        d["meeting_id"] = prior["meeting_id"] ?? ""
    }
    if let data = try? JSONSerialization.data(withJSONObject: d, options: .prettyPrinted) {
        try? data.write(to: STATE_PATH, options: [.atomic])
    }
}

func readStateDict() -> [String: Any]? {
    guard let data = try? Data(contentsOf: STATE_PATH),
          let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
        return nil
    }
    return obj
}

func interruptedRecordingTitle() -> String? {
    guard let state = readStateDict(),
          (state["recording"] as? Bool) == true,
          (state["backend"] as? String ?? "daemon") == "daemon" else {
        return nil
    }
    let title = (state["title"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    return title.isEmpty ? "meeting" : title
}

enum MeetingMicState: String {
    case unmuted
    case muted
    case unknown
}

struct MeetingMuteClassifier {
    private static func normalized(_ value: String) -> String {
        value.lowercased()
            .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
            .trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func actionMatches(_ label: String, _ action: String) -> Bool {
        label == action || label.hasPrefix(action + " ") || label.hasPrefix(action + "(")
    }

    static func classifyControlLabel(_ value: String) -> MeetingMicState? {
        let label = normalized(value)
        let ignored = [
            "mute all", "unmute all", "ask to unmute", "mute participant",
            "全体静音", "将所有人静音", "解除所有人静音", "请求解除静音",
        ]
        guard !label.isEmpty, !ignored.contains(where: label.contains) else { return nil }

        // Button labels describe the action, not the current state: an "Unmute"
        // button means the meeting microphone is currently muted.
        let mutedActions = [
            "unmute my audio", "unmute audio", "unmute", "turn on microphone",
            "start microphone", "解除静音", "取消静音", "开启麦克风", "打开麦克风",
            "麦克风已关闭",
        ]
        if mutedActions.contains(where: { actionMatches(label, $0) }) { return .muted }

        let unmutedActions = [
            "mute my audio", "mute audio", "mute", "turn off microphone",
            "stop microphone", "静音", "关闭麦克风", "麦克风已开启",
        ]
        if unmutedActions.contains(where: { actionMatches(label, $0) }) { return .unmuted }
        return nil
    }

    static func isSupportedApp(appName: String, bundleID: String?) -> Bool {
        let app = normalized("\(appName) \(bundleID ?? "")")
        return [
            "zoom.us", "zoom workplace", "us.zoom.xos",
            "腾讯会议", "tencent meeting", "tencentmeeting", "voov meeting", "wemeet", "com.tencent.meeting",
            "google chrome", "com.google.chrome", " arc ", "company.thebrowser.browser",
            "safari", "microsoft edge", "com.microsoft.edgemac",
        ].contains(where: app.contains)
    }

    static func isSupportedMeetingWindow(appName: String, bundleID: String?, title: String) -> Bool {
        let app = normalized("\(appName) \(bundleID ?? "")")
        if ["zoom.us", "zoom workplace", "us.zoom.xos"].contains(where: app.contains) {
            return true
        }
        if ["腾讯会议", "tencent meeting", "tencentmeeting", "voov meeting", "wemeet", "com.tencent.meeting"].contains(where: app.contains) {
            return true
        }
        let browser = [
            "google chrome", "com.google.chrome", " arc ", "company.thebrowser.browser",
            "safari", "microsoft edge", "com.microsoft.edgemac",
        ].contains(where: app.contains)
        let window = normalized(title)
        return browser && (window.contains("google meet") || window.contains("meet.google.com") || window.hasPrefix("meet -"))
    }
}

func micSamplesForRecording(_ samples: [Float], gain: Float, meetingState: MeetingMicState) -> [Int16] {
    if meetingState == .muted {
        return [Int16](repeating: 0, count: samples.count)
    }
    return samples.map { Int16(max(-1.0, min(1.0, $0 * gain)) * Float(Int16.max)) }
}

// ─── BEGIN capture-dsp ───────────────────────────────
//
// Everything between the BEGIN and END markers uses Foundation only, so
// tests/test_capture_dsp.py can compile and run it without Apple frameworks.
//
// Why this exists: the microphone and the system audio arrive from two
// independent devices. Pairing them by arrival order let the two channels
// slide apart by up to a second, and whatever the speakers played was also
// recorded by the microphone, so the other side was heard twice. The timeline
// below places every sample by the time it was captured, and the echo
// canceller removes the speakers' sound from the microphone channel.

let CAPTURE_RATE: Double = 48000

private func allocateFloats(_ count: Int) -> UnsafeMutablePointer<Float> {
    let pointer = UnsafeMutablePointer<Float>.allocate(capacity: count)
    pointer.initialize(repeating: 0, count: count)
    return pointer
}

private let FLOAT_STRIDE = MemoryLayout<Float>.stride

private func zeroFloats(_ pointer: UnsafeMutablePointer<Float>, _ count: Int) {
    memset(pointer, 0, count * FLOAT_STRIDE)
}

/// In-place complex FFT (radix 2) over caller-owned storage.
final class RadixTwoFFT {
    let size: Int
    private let cosines: UnsafeMutablePointer<Float>
    private let sines: UnsafeMutablePointer<Float>
    private let reversed: UnsafeMutablePointer<Int32>

    init(size: Int) {
        precondition(size >= 2 && size & (size - 1) == 0, "FFT size must be a power of two")
        self.size = size
        cosines = allocateFloats(size / 2)
        sines = allocateFloats(size / 2)
        reversed = UnsafeMutablePointer<Int32>.allocate(capacity: size)
        var index = 0
        while index < size / 2 {
            let angle = 2.0 * Double.pi * Double(index) / Double(size)
            cosines[index] = Float(cos(angle))
            sines[index] = Float(sin(angle))
            index += 1
        }
        var bits = 0
        while (1 << bits) < size { bits += 1 }
        index = 0
        while index < size {
            var value = index
            var mirrored = 0
            var bit = 0
            while bit < bits {
                mirrored = (mirrored << 1) | (value & 1)
                value >>= 1
                bit += 1
            }
            reversed[index] = Int32(mirrored)
            index += 1
        }
    }

    deinit {
        cosines.deallocate()
        sines.deallocate()
        reversed.deallocate()
    }

    /// Unscaled transform; `inverse` uses the conjugate kernel.
    func transform(_ re: UnsafeMutablePointer<Float>, _ im: UnsafeMutablePointer<Float>, inverse: Bool) {
        let count = size
        var index = 0
        while index < count {
            let other = Int(reversed[index])
            if other > index {
                let r = re[index]; re[index] = re[other]; re[other] = r
                let i = im[index]; im[index] = im[other]; im[other] = i
            }
            index += 1
        }
        let sign: Float = inverse ? 1 : -1
        var half = 1
        var stride = count / 2
        while half < count {
            var start = 0
            while start < count {
                var offset = 0
                var twiddle = 0
                while offset < half {
                    let wr = cosines[twiddle]
                    let wi = sign * sines[twiddle]
                    let a = start + offset
                    let b = a + half
                    let xr = re[b] * wr - im[b] * wi
                    let xi = re[b] * wi + im[b] * wr
                    re[b] = re[a] - xr
                    im[b] = im[a] - xi
                    re[a] += xr
                    im[a] += xi
                    offset += 1
                    twiddle += stride
                }
                start += half * 2
            }
            half *= 2
            stride /= 2
        }
    }
}

/// Removes what the speakers played (`far`, the system channel) from the
/// microphone (`near`). It is linear on purpose: it can only subtract a
/// filtered copy of the system channel, so it cannot alter the attendee's own
/// voice. A second filter runs ahead of the one used for the output and is
/// only adopted once it demonstrably cancels better (two-path control), which
/// keeps the output stable while both sides talk.
///
/// The structure is the multidelay block frequency-domain filter with the
/// learning-rate control described by J.-M. Valin, "On Adjusting the Learning
/// Rate in Frequency Domain Echo Cancellation With Double-Talk" (2007).
/// Samples are in 16-bit scale.
final class EchoCanceller {
    let frame: Int
    let partitions: Int
    private let window: Int
    private let bins: Int
    private let fft: RadixTwoFFT
    private let spectrumAverage: Float
    private let beta0: Float
    private let betaMax: Float

    private let reference: UnsafeMutablePointer<Float>       // last `window` far samples
    private let xRe: UnsafeMutablePointer<Float>             // (partitions + 1) spectra, newest first
    private let xIm: UnsafeMutablePointer<Float>
    private let wRe: UnsafeMutablePointer<Float>             // adapting filter
    private let wIm: UnsafeMutablePointer<Float>
    private let fRe: UnsafeMutablePointer<Float>             // filter used for the output
    private let fIm: UnsafeMutablePointer<Float>
    private let cRe: UnsafeMutablePointer<Float>             // snapshot of the adapting filter on trial
    private let cIm: UnsafeMutablePointer<Float>
    private let eRe: UnsafeMutablePointer<Float>             // error spectrum of the adapting filter
    private let eIm: UnsafeMutablePointer<Float>
    private let tRe: UnsafeMutablePointer<Float>
    private let tIm: UnsafeMutablePointer<Float>
    private let power: UnsafeMutablePointer<Float>
    private let stepSize: UnsafeMutablePointer<Float>
    private let errorAverage: UnsafeMutablePointer<Float>
    private let echoAverage: UnsafeMutablePointer<Float>
    private let errorPower: UnsafeMutablePointer<Float>
    private let echoPower: UnsafeMutablePointer<Float>
    private let referencePower: UnsafeMutablePointer<Float>
    private let proportion: UnsafeMutablePointer<Float>
    private let hann: UnsafeMutablePointer<Float>
    private let scratchRe: UnsafeMutablePointer<Float>
    private let scratchIm: UnsafeMutablePointer<Float>
    private let outputEcho: UnsafeMutablePointer<Float>      // estimate from the output filter
    private let adaptingEcho: UnsafeMutablePointer<Float>    // estimate from the adapting filter
    private let candidateEcho: UnsafeMutablePointer<Float>   // estimate from the snapshot on trial
    private let adaptingError: UnsafeMutablePointer<Float>
    private let owned: [UnsafeMutablePointer<Float>]

    private var averageGain1: Float = 0
    private var averageGain2: Float = 0
    private var varianceGain1: Float = 0
    private var varianceGain2: Float = 0
    private var errorEchoCorrelation: Float = 1
    private var echoVariation: Float = 1
    private var adaptationSum: Float = 0
    private var adapted = false
    private var saturated = 0
    private var failing = 0
    private var blocks = 0
    private var echoGain: Float = 1
    private var farHold = 0
    private var hasCandidate = false
    private var outputFilterEmpty = true
    private var pending = Change.none
    private var confirmed = false
    private var unhelpfulTrials = 0
    private var restartAdapting = false
    private var trialBlocks = 0
    private var trialCandidateError: Float = 0
    private var trialOutputError: Float = 0
    private var trialNearEnergy: Float = 0

    private enum Change { case none, adopt, drop }
    /// Blocks with far-end sound in one trial of a snapshot (about half a
    /// second). A snapshot has to pass two trials in a row before it is used.
    static let trialLength = 24
    /// How often the filters had to be cleared because they stopped helping.
    private(set) var resets = 0
    /// How often a trial put a better filter in charge of the output.
    private(set) var adoptions = 0

    init(frame: Int = 1024, partitions: Int = 12, sampleRate: Double = CAPTURE_RATE) {
        precondition(frame >= 2 && frame & (frame - 1) == 0 && partitions >= 1)
        self.frame = frame
        self.partitions = partitions
        window = frame * 2
        bins = frame + 1
        fft = RadixTwoFFT(size: frame * 2)
        spectrumAverage = Float(Double(frame) / sampleRate)
        beta0 = Float(2.0 * Double(frame) / sampleRate)
        betaMax = Float(0.5 * Double(frame) / sampleRate)

        reference = allocateFloats(window)
        xRe = allocateFloats((partitions + 1) * bins)
        xIm = allocateFloats((partitions + 1) * bins)
        wRe = allocateFloats(partitions * bins)
        wIm = allocateFloats(partitions * bins)
        fRe = allocateFloats(partitions * bins)
        fIm = allocateFloats(partitions * bins)
        cRe = allocateFloats(partitions * bins)
        cIm = allocateFloats(partitions * bins)
        eRe = allocateFloats(bins)
        eIm = allocateFloats(bins)
        tRe = allocateFloats(bins)
        tIm = allocateFloats(bins)
        power = allocateFloats(bins)
        stepSize = allocateFloats(bins)
        errorAverage = allocateFloats(bins)
        echoAverage = allocateFloats(bins)
        errorPower = allocateFloats(bins)
        echoPower = allocateFloats(bins)
        referencePower = allocateFloats(bins)
        proportion = allocateFloats(partitions)
        hann = allocateFloats(window)
        scratchRe = allocateFloats(window)
        scratchIm = allocateFloats(window)
        outputEcho = allocateFloats(frame)
        adaptingEcho = allocateFloats(frame)
        candidateEcho = allocateFloats(frame)
        adaptingError = allocateFloats(frame)
        owned = [
            reference, xRe, xIm, wRe, wIm, fRe, fIm, cRe, cIm, eRe, eIm, tRe, tIm, power, stepSize,
            errorAverage, echoAverage, errorPower, echoPower, referencePower, proportion,
            hann, scratchRe, scratchIm, outputEcho, adaptingEcho, candidateEcho, adaptingError,
        ]
        var index = 0
        while index < window {
            let angle: Double = 2.0 * Double.pi * Double(index) / Double(window)
            hann[index] = Float(0.5 - 0.5 * cos(angle))
            index += 1
        }
        resetProportions()
    }

    deinit {
        for pointer in owned { pointer.deallocate() }
    }

    /// The early part of an echo carries most of its energy, so it starts with
    /// a larger share of the adaptation.
    private func resetProportions() {
        let decay = Float(exp(-2.4 / Double(partitions)))
        var sum: Float = 0
        var value: Float = 0.7
        var index = 0
        while index < partitions {
            proportion[index] = value
            sum += value
            value *= decay
            index += 1
        }
        index = 0
        while index < partitions {
            proportion[index] = 0.8 * proportion[index] / sum
            index += 1
        }
    }

    private func clearFilters() {
        let zeroed: [(UnsafeMutablePointer<Float>, Int)] = [
            (reference, window), (xRe, (partitions + 1) * bins), (xIm, (partitions + 1) * bins),
            (wRe, partitions * bins), (wIm, partitions * bins), (fRe, partitions * bins), (fIm, partitions * bins),
            (cRe, partitions * bins), (cIm, partitions * bins),
            (eRe, bins), (eIm, bins), (power, bins), (stepSize, bins),
            (errorAverage, bins), (echoAverage, bins),
        ]
        for (pointer, count) in zeroed { zeroFloats(pointer, count) }
        averageGain1 = 0; averageGain2 = 0; varianceGain1 = 0; varianceGain2 = 0
        errorEchoCorrelation = 1; echoVariation = 1
        adaptationSum = 0; adapted = false; saturated = 0; failing = 0; blocks = 0
        echoGain = 1
        farHold = 0; hasCandidate = false; outputFilterEmpty = true; pending = .none
        confirmed = false; unhelpfulTrials = 0; restartAdapting = false
        resetProportions()
    }

    /// The room changed so much that the filter in use became harmful.
    /// Unlearning it is slower than starting over, so the adapting filter
    /// starts over; the reference history and its power estimate stay.
    private func restartAdaptingFilter() {
        zeroFloats(wRe, partitions * bins)
        zeroFloats(wIm, partitions * bins)
        zeroFloats(eRe, bins)
        zeroFloats(eIm, bins)
        zeroFloats(stepSize, bins)
        zeroFloats(errorAverage, bins)
        zeroFloats(echoAverage, bins)
        averageGain1 = 0; averageGain2 = 0; varianceGain1 = 0; varianceGain2 = 0
        errorEchoCorrelation = 1; echoVariation = 1
        adaptationSum = 0; adapted = false
        resetProportions()
    }

    /// Real signal (`window` samples) → half spectrum scaled by 1/window.
    private func forward(_ time: UnsafePointer<Float>, _ re: UnsafeMutablePointer<Float>, _ im: UnsafeMutablePointer<Float>) {
        memcpy(scratchRe, time, window * FLOAT_STRIDE)
        zeroFloats(scratchIm, window)
        fft.transform(scratchRe, scratchIm, inverse: false)
        let scale = 1 / Float(window)
        var bin = 0
        while bin < bins {
            re[bin] = scratchRe[bin] * scale
            im[bin] = scratchIm[bin] * scale
            bin += 1
        }
    }

    /// Half spectrum → real signal left in `scratchRe`.
    private func inverse(_ re: UnsafePointer<Float>, _ im: UnsafePointer<Float>) {
        var bin = 0
        while bin < bins {
            scratchRe[bin] = re[bin]
            scratchIm[bin] = im[bin]
            bin += 1
        }
        bin = 1
        while bin < frame {
            scratchRe[window - bin] = re[bin]
            scratchIm[window - bin] = -im[bin]
            bin += 1
        }
        scratchIm[0] = 0
        scratchIm[frame] = 0
        fft.transform(scratchRe, scratchIm, inverse: true)
    }

    /// Echo the filter predicts for the newest `frame` reference samples.
    private func predict(_ filterRe: UnsafePointer<Float>, _ filterIm: UnsafePointer<Float>, into echo: UnsafeMutablePointer<Float>) {
        zeroFloats(tRe, bins)
        zeroFloats(tIm, bins)
        var partition = 0
        while partition < partitions {
            let hr = filterRe + partition * bins
            let hi = filterIm + partition * bins
            let sr = xRe + partition * bins
            let si = xIm + partition * bins
            var bin = 0
            while bin < bins {
                tRe[bin] += hr[bin] * sr[bin] - hi[bin] * si[bin]
                tIm[bin] += hr[bin] * si[bin] + hi[bin] * sr[bin]
                bin += 1
            }
            partition += 1
        }
        inverse(tRe, tIm)
        memcpy(echo, scratchRe + frame, frame * FLOAT_STRIDE)
    }

    private func adjustProportions() {
        var largest: Float = 1
        var partition = 0
        while partition < partitions {
            let hr = wRe + partition * bins
            let hi = wIm + partition * bins
            var energy: Float = 1
            var bin = 0
            while bin < bins {
                energy += hr[bin] * hr[bin] + hi[bin] * hi[bin]
                bin += 1
            }
            proportion[partition] = energy.squareRoot()
            if proportion[partition] > largest { largest = proportion[partition] }
            partition += 1
        }
        var sum: Float = 1
        partition = 0
        while partition < partitions {
            proportion[partition] += 0.1 * largest
            sum += proportion[partition]
            partition += 1
        }
        partition = 0
        while partition < partitions {
            proportion[partition] = 0.99 * proportion[partition] / sum
            partition += 1
        }
    }

    /// Process one block of `frame` samples. `out` may alias `near`.
    func process(far: UnsafePointer<Float>, near: UnsafePointer<Float>, out: UnsafeMutablePointer<Float>) {
        let count = frame
        blocks += 1

        memmove(reference, reference + count, count * FLOAT_STRIDE)
        memcpy(reference + count, far, count * FLOAT_STRIDE)
        memmove(xRe + bins, xRe, partitions * bins * FLOAT_STRIDE)
        memmove(xIm + bins, xIm, partitions * bins * FLOAT_STRIDE)
        forward(reference, xRe, xIm)

        var farEnergy: Float = 0
        var nearEnergy: Float = 0
        var clipped = false
        var index = 0
        while index < count {
            farEnergy += far[index] * far[index]
            nearEnergy += near[index] * near[index]
            if near[index] >= 32000 || near[index] <= -32000 { clipped = true }
            index += 1
        }
        var bin = 0
        while bin < bins {
            referencePower[bin] = xRe[bin] * xRe[bin] + xIm[bin] * xIm[bin]
            bin += 1
        }

        if farEnergy > Float(window) * 1000 {
            farHold = partitions
        } else if farHold > 0 {
            farHold -= 1
        }

        // What the output filter leaves behind. A change decided on the
        // previous block is faded in over this one.
        predict(fRe, fIm, into: outputEcho)
        if hasCandidate { predict(cRe, cIm, into: candidateEcho) }
        let changing = pending != .none
        if pending == .adopt {
            index = 0
            while index < count {
                outputEcho[index] = hann[index + count] * outputEcho[index] + hann[index] * candidateEcho[index]
                index += 1
            }
            memcpy(fRe, cRe, partitions * bins * FLOAT_STRIDE)
            memcpy(fIm, cIm, partitions * bins * FLOAT_STRIDE)
            outputFilterEmpty = false
            unhelpfulTrials = 0
            hasCandidate = false
        } else if pending == .drop {
            index = 0
            while index < count {
                outputEcho[index] *= hann[index + count]
                index += 1
            }
            zeroFloats(fRe, partitions * bins)
            zeroFloats(fIm, partitions * bins)
            outputFilterEmpty = true
            hasCandidate = false
            if restartAdapting { restartAdaptingFilter() }
            restartAdapting = false
        }
        pending = .none
        var outputError: Float = 0
        index = 0
        while index < count {
            let error = near[index] - outputEcho[index]
            outputError += error * error
            index += 1
        }

        // Move the adapting filter along the previous block's error.
        if adapted { adjustProportions() }
        if clipped && saturated == 0 { saturated = partitions + 1 }
        if saturated == 0 {
            var partition = 0
            while partition < partitions {
                let share = proportion[partition]
                let sr = xRe + (partition + 1) * bins
                let si = xIm + (partition + 1) * bins
                let hr = wRe + partition * bins
                let hi = wIm + partition * bins
                bin = 0
                while bin < bins {
                    let gain = stepSize[bin] * share
                    hr[bin] += gain * (sr[bin] * eRe[bin] + si[bin] * eIm[bin])
                    hi[bin] += gain * (sr[bin] * eIm[bin] - si[bin] * eRe[bin])
                    bin += 1
                }
                partition += 1
            }
        } else {
            saturated -= 1
        }

        // Keep each partition a causal filter of `frame` taps; the first
        // partition every block, the others in rotation.
        var partition = 0
        while partition < partitions {
            if partition == 0 || (partitions > 1 && blocks % (partitions - 1) == partition - 1) {
                inverse(wRe + partition * bins, wIm + partition * bins)
                zeroFloats(scratchRe + count, count)
                zeroFloats(scratchIm, window)
                fft.transform(scratchRe, scratchIm, inverse: false)
                let scale = 1 / Float(window)
                let hr = wRe + partition * bins
                let hi = wIm + partition * bins
                bin = 0
                while bin < bins {
                    hr[bin] = scratchRe[bin] * scale
                    hi[bin] = scratchIm[bin] * scale
                    bin += 1
                }
            }
            partition += 1
        }

        predict(wRe, wIm, into: adaptingEcho)
        var adaptingErrorEnergy: Float = 0
        var filterDistance: Float = 10
        index = 0
        while index < count {
            let error = near[index] - adaptingEcho[index]
            adaptingError[index] = error
            adaptingErrorEnergy += error * error
            let distance = outputEcho[index] - adaptingEcho[index]
            filterDistance += distance * distance
            index += 1
        }

        // The adapting filter may wander while the attendee talks. When it is
        // reliably worse than a filter already in use, it restarts from that
        // one. With nothing in use yet it is left to find the echo path.
        let gainNow = outputError - adaptingErrorEnergy
        averageGain1 = 0.6 * averageGain1 + 0.4 * gainNow
        averageGain2 = 0.85 * averageGain2 + 0.15 * gainNow
        let spread: Float = outputError * filterDistance
        varianceGain1 = 0.36 * varianceGain1 + 0.16 * spread
        varianceGain2 = 0.7225 * varianceGain2 + 0.0225 * spread
        let worseNow: Bool = -gainNow * abs(gainNow) > 4 * spread
        let worseShort: Bool = -averageGain1 * abs(averageGain1) > 4 * varianceGain1
        let worseLong: Bool = -averageGain2 * abs(averageGain2) > 4 * varianceGain2
        if !outputFilterEmpty && (worseNow || worseShort || worseLong) {
            memcpy(wRe, fRe, partitions * bins * FLOAT_STRIDE)
            memcpy(wIm, fIm, partitions * bins * FLOAT_STRIDE)
            index = 0
            while index < count {
                adaptingEcho[index] = outputEcho[index]
                adaptingError[index] = near[index] - outputEcho[index]
                index += 1
            }
            adaptingErrorEnergy = outputError
            averageGain1 = 0; averageGain2 = 0; varianceGain1 = 0; varianceGain2 = 0
        }

        // The output filter only ever changes to a snapshot of the adapting
        // filter that was frozen and then, twice in a row, cancelled clearly
        // better on sound it had not been fitted to. A filter fitted to the
        // attendee's own voice does not pass, so it never reaches the
        // recording. A filter in use that stops helping is taken out again.
        if hasCandidate && !changing {
            if farHold > 0 {
                var candidateError: Float = 0
                index = 0
                while index < count {
                    let error = near[index] - candidateEcho[index]
                    candidateError += error * error
                    index += 1
                }
                trialCandidateError += candidateError
                trialOutputError += outputError
                trialNearEnergy += nearEnergy
                trialBlocks += 1
            }
            if trialBlocks >= EchoCanceller.trialLength {
                let passed = trialCandidateError < 0.8 * trialOutputError
                    && trialCandidateError < 0.8 * trialNearEnergy
                if passed && confirmed {
                    pending = .adopt
                    adoptions += 1
                    confirmed = false
                } else if passed {
                    confirmed = true
                    trialBlocks = 0; trialCandidateError = 0; trialOutputError = 0; trialNearEnergy = 0
                } else {
                    // While the attendee talks over a quiet echo a good filter
                    // can look useless for a moment, so only clear harm, or
                    // four trials in a row without any gain, takes it out.
                    unhelpfulTrials = trialOutputError > trialNearEnergy ? unhelpfulTrials + 1 : 0
                    if !outputFilterEmpty
                        && (trialOutputError > 1.05 * trialNearEnergy || unhelpfulTrials >= 4) {
                        pending = .drop
                        restartAdapting = trialOutputError > 1.5 * trialNearEnergy
                        unhelpfulTrials = 0
                    }
                    hasCandidate = false
                    confirmed = false
                }
            }
        }
        if !hasCandidate && pending == .none {
            memcpy(cRe, wRe, partitions * bins * FLOAT_STRIDE)
            memcpy(cIm, wIm, partitions * bins * FLOAT_STRIDE)
            hasCandidate = true
            confirmed = false
            trialBlocks = 0; trialCandidateError = 0; trialOutputError = 0; trialNearEnergy = 0
        }

        var errorEchoProduct: Float = 0
        var echoEnergy: Float = 0
        index = 0
        while index < count {
            errorEchoProduct += adaptingError[index] * adaptingEcho[index]
            echoEnergy += adaptingEcho[index] * adaptingEcho[index]
            index += 1
        }

        // Output: the microphone minus the estimate. If subtracting would make
        // the block clearly louder (the echo path just changed), fade the
        // estimate out instead of adding echo.
        var resultEnergy: Float = 0
        index = 0
        while index < count {
            let result = near[index] - outputEcho[index]
            resultEnergy += result * result
            index += 1
        }
        let sane = resultEnergy.isFinite && echoEnergy.isFinite && farEnergy.isFinite && adaptingErrorEnergy.isFinite
        let targetGain: Float = (!sane || resultEnergy > 2 * nearEnergy + 1) ? 0 : 1
        let startGain = echoGain
        index = 0
        while index < count {
            let gain = startGain + (targetGain - startGain) * hann[index]
            let echo = sane ? outputEcho[index] : 0
            out[index] = near[index] - gain * echo
            index += 1
        }
        echoGain = targetGain

        if !sane {
            failing += 50
        } else if outputError > nearEnergy + Float(window) * 10000 {
            failing += 1
        } else {
            failing = 0
        }
        if failing >= 50 {
            resets += 1
            clearFilters()
            return
        }

        // Error and echo of the adapting filter, zero-padded in front.
        zeroFloats(scratchRe, count)
        memcpy(scratchRe + count, adaptingError, count * FLOAT_STRIDE)
        forwardInPlace(eRe, eIm)
        zeroFloats(scratchRe, count)
        memcpy(scratchRe + count, adaptingEcho, count * FLOAT_STRIDE)
        forwardInPlace(tRe, tIm)
        bin = 0
        while bin < bins {
            errorPower[bin] = eRe[bin] * eRe[bin] + eIm[bin] * eIm[bin]
            echoPower[bin] = tRe[bin] * tRe[bin] + tIm[bin] * tIm[bin]
            bin += 1
        }

        let floorEnergy = max(adaptingErrorEnergy, Float(window) * 100)
        let smoothing: Float = 0.35 / Float(partitions)
        bin = 0
        while bin < bins {
            power[bin] = (1 - smoothing) * power[bin] + 1 + smoothing * referencePower[bin]
            bin += 1
        }

        // How much of the remaining error still follows the echo estimate.
        var correlation: Float = 1
        var variation: Float = 1
        bin = 0
        while bin < bins {
            let errorChange = errorPower[bin] - errorAverage[bin]
            let echoChange = echoPower[bin] - echoAverage[bin]
            correlation += errorChange * echoChange
            variation += echoChange * echoChange
            errorAverage[bin] = (1 - spectrumAverage) * errorAverage[bin] + spectrumAverage * errorPower[bin]
            echoAverage[bin] = (1 - spectrumAverage) * echoAverage[bin] + spectrumAverage * echoPower[bin]
            bin += 1
        }
        variation = variation.squareRoot()
        correlation /= variation
        var weight = beta0 * echoEnergy
        if weight > betaMax * floorEnergy { weight = betaMax * floorEnergy }
        let alpha = weight / floorEnergy
        errorEchoCorrelation = (1 - alpha) * errorEchoCorrelation + alpha * correlation
        echoVariation = (1 - alpha) * echoVariation + alpha * variation
        if echoVariation < 1 { echoVariation = 1 }
        if errorEchoCorrelation < 0.005 * echoVariation { errorEchoCorrelation = 0.005 * echoVariation }
        if errorEchoCorrelation > echoVariation { errorEchoCorrelation = echoVariation }
        let leak = errorEchoCorrelation / echoVariation

        var residualRatio = (0.0001 * farEnergy + 3 * leak * echoEnergy) / floorEnergy
        let lowerBound = errorEchoProduct * errorEchoProduct / (1 + floorEnergy * echoEnergy)
        if residualRatio < lowerBound { residualRatio = lowerBound }
        if residualRatio > 0.5 { residualRatio = 0.5 }

        if !adapted && adaptationSum > Float(partitions) && leak > 0.03 { adapted = true }
        if adapted {
            bin = 0
            while bin < bins {
                var residual = leak * echoPower[bin]
                let error = errorPower[bin] + 1
                if residual > 0.5 * error { residual = 0.5 * error }
                residual = 0.7 * residual + 0.3 * residualRatio * error
                stepSize[bin] = residual / (error * (power[bin] + 10))
                bin += 1
            }
        } else {
            var rate: Float = 0
            if farEnergy > Float(window) * 1000 {
                var bounded = 0.25 * farEnergy
                if bounded > 0.25 * floorEnergy { bounded = 0.25 * floorEnergy }
                rate = bounded / floorEnergy
            }
            bin = 0
            while bin < bins {
                stepSize[bin] = rate / (power[bin] + 10)
                bin += 1
            }
            adaptationSum += rate
        }
    }

    /// `scratchRe` holds `window` real samples → half spectrum scaled by 1/window.
    private func forwardInPlace(_ re: UnsafeMutablePointer<Float>, _ im: UnsafeMutablePointer<Float>) {
        zeroFloats(scratchIm, window)
        fft.transform(scratchRe, scratchIm, inverse: false)
        let scale = 1 / Float(window)
        var bin = 0
        while bin < bins {
            re[bin] = scratchRe[bin] * scale
            im[bin] = scratchIm[bin] * scale
            bin += 1
        }
    }
}

/// Streaming windowed-sinc resampler to `CAPTURE_RATE`. `trim` stretches (+) or
/// compresses (−) the stream by a few hundred parts per million so a device
/// whose clock runs fast or slow stays on the shared timeline without a click.
final class StreamResampler {
    static let phases = 256
    let inputRate: Double
    let outputRate: Double
    var trim: Double = 0
    private let half: Int
    private let taps: Int
    private var table: [Float]
    private var history: [Float]
    private var position: Double

    init(inputRate: Double, outputRate: Double = CAPTURE_RATE) {
        self.inputRate = inputRate
        self.outputRate = outputRate
        // Downsampling widens the kernel so it also removes what would alias.
        let scale = max(1.0, inputRate / outputRate)
        half = Int((16.0 * scale).rounded(.up))
        taps = half * 2
        table = [Float](repeating: 0, count: (StreamResampler.phases + 1) * taps)
        for phase in 0...StreamResampler.phases {
            let fraction = Double(phase) / Double(StreamResampler.phases)
            var row = [Double](repeating: 0, count: taps)
            var sum = 0.0
            for tap in 0..<taps {
                let offset = Double(tap - half + 1) - fraction
                let scaled = offset / scale
                let sinc = abs(scaled) < 1e-9 ? 1.0 : sin(Double.pi * scaled) / (Double.pi * scaled)
                let reach = offset / Double(half)
                // Blackman-Harris window
                var shape: Double = 0
                if abs(reach) < 1 {
                    let turn: Double = Double.pi * reach
                    shape = 0.35875 + 0.48829 * cos(turn)
                    shape += 0.14128 * cos(2 * turn)
                    shape += 0.01168 * cos(3 * turn)
                }
                row[tap] = sinc * shape
                sum += row[tap]
            }
            for tap in 0..<taps { table[phase * taps + tap] = Float(row[tap] / sum) }
        }
        history = [Float](repeating: 0, count: half - 1)
        position = Double(half - 1)
    }

    /// Input samples already fed that the next output frame still lies before.
    var pendingInput: Double { Double(history.count) - position }

    func feed(_ input: UnsafeBufferPointer<Float>, into output: inout [Float]) {
        history.append(contentsOf: input)
        let step = (inputRate / outputRate) / (1 + trim)
        let exact = inputRate == outputRate && trim == 0
        let limit = history.count - half
        var position = self.position
        history.withUnsafeBufferPointer { samples in
            table.withUnsafeBufferPointer { kernel in
                while true {
                    let base = Int(position.rounded(.down))
                    if base >= limit { break }
                    let fraction = position - Double(base)
                    if exact && fraction == 0 {
                        output.append(samples[base])
                    } else {
                        let scaled = fraction * Double(StreamResampler.phases)
                        let phase = min(Int(scaled), StreamResampler.phases - 1)
                        let blend = Float(scaled - Double(phase))
                        let first = base - half + 1
                        let rowA = phase * taps
                        let rowB = rowA + taps
                        var sumA: Float = 0
                        var sumB: Float = 0
                        var tap = 0
                        while tap < taps {
                            let sample = samples[first + tap]
                            sumA += sample * kernel[rowA + tap]
                            sumB += sample * kernel[rowB + tap]
                            tap += 1
                        }
                        output.append(sumA + (sumB - sumA) * blend)
                    }
                    position += step
                }
            }
        }
        // Drop what no later output frame can reach.
        let keepFrom = max(0, Int(position.rounded(.down)) - half + 1)
        if keepFrom > 0 {
            history.removeFirst(keepFrom)
            position -= Double(keepFrom)
        }
        self.position = position
    }

    /// Back on the input grid once drift correction has finished, so equal
    /// rates are copied exactly again.
    func settle() {
        if inputRate == outputRate { position = position.rounded() }
    }
}

/// One capture source on the shared recording timeline.
final class TimelineSource {
    /// Frames at `CAPTURE_RATE`, not yet taken by the writer.
    var ready: [Float] = []
    /// Timeline frames produced so far.
    private(set) var produced = 0
    private var resampler: StreamResampler?
    private var declaredRate: Double = 0
    private var rate: Double = CAPTURE_RATE
    private var previousChunk: (time: Double, samples: Int)?
    private var observedRates: [Double] = []
    private var stretchStart: Double?
    private var stretchSamples = 0
    private var stretchRate: Double?
    /// Times the delivered sample rate contradicted the declared one.
    private(set) var rateCorrections = 0
    /// Chunks placed by the device's timestamp, and by arrival time.
    private(set) var deviceTimedChunks = 0
    private(set) var arrivalTimedChunks = 0
    private var placed = false
    private var smoothedError = 0.0
    private var correcting = false
    /// Jumps (inserted silence or dropped overlap) after the first placement.
    private(set) var realignments = 0

    /// Beyond this the stream is re-placed at once: a real gap or overlap. A
    /// chunk timed by its arrival is given more room for delivery jitter.
    static let jumpSeconds = 0.03
    static let arrivalJumpSeconds = 0.12
    static let correctAboveSeconds = 0.003
    static let settledBelowSeconds = 0.0003
    static let standardRates: [Double] = [
        8000, 11025, 16000, 22050, 24000, 32000, 44100, 48000, 88200, 96000, 176400, 192000,
    ]

    private func use(rate newRate: Double) {
        rate = newRate
        resampler = StreamResampler(inputRate: newRate)
        smoothedError = 0
        correcting = false
        observedRates.removeAll()
        stretchStart = nil
        stretchRate = nil
    }

    private func correct(toObserved observed: Double) {
        let nearest = TimelineSource.standardRates.min { abs($0 - observed) < abs($1 - observed) } ?? observed
        let corrected = abs(nearest / observed - 1) < 0.01 ? nearest : observed
        guard corrected != rate, corrected >= 4000, corrected <= 400_000 else { return }
        rateCorrections += 1
        use(rate: corrected)
        // What was placed at the wrong rate has slid; place the next chunk
        // afresh instead of trimming the offset away over a minute.
        placed = false
    }

    /// Sixteen consecutive chunks that agree with each other on a rate more
    /// than 2 % away from the declared one mean the declaration is wrong (a
    /// device changed format underneath the capture).
    private func checkRate(time: Double, samples: Int, precise: Bool) {
        defer { previousChunk = precise ? (time, samples) : nil }
        guard precise else {
            observedRates.removeAll()
            checkRateByArrival(time: time, samples: samples)
            return
        }
        stretchStart = nil
        stretchRate = nil
        guard let previous = previousChunk, time > previous.time else { return }
        observedRates.append(Double(previous.samples) / (time - previous.time))
        if observedRates.count > 16 { observedRates.removeFirst() }
        guard observedRates.count == 16 else { return }
        let mean = observedRates.reduce(0, +) / 16
        guard !observedRates.contains(where: { abs($0 / mean - 1) > 0.015 }), abs(mean / rate - 1) > 0.02 else { return }
        correct(toObserved: mean)
    }

    /// Without device timestamps one chunk's arrival says little, but two
    /// two-second stretches in a row that deliver the same wrong number of
    /// samples do. A dropout spoils one stretch and is ignored.
    private func checkRateByArrival(time: Double, samples: Int) {
        guard let start = stretchStart else {
            stretchStart = time
            stretchSamples = samples
            return
        }
        let span = time - start
        guard span >= 2.0 else {
            stretchSamples += samples
            return
        }
        let observed = Double(stretchSamples) / span
        stretchStart = time
        stretchSamples = samples
        if let previous = stretchRate, abs(observed / previous - 1) < 0.005, abs(observed / rate - 1) > 0.02 {
            correct(toObserved: observed)
        } else {
            stretchRate = observed
        }
    }

    /// Place `samples`, captured from `time` (seconds after the recording
    /// started) at `sampleRate`. `precise` says the device supplied the time.
    func push(_ samples: UnsafeBufferPointer<Float>, sampleRate: Double, time: Double, precise: Bool) {
        guard samples.count > 0, sampleRate >= 4000, sampleRate <= 400_000 else { return }
        if resampler == nil || declaredRate != sampleRate {
            declaredRate = sampleRate
            previousChunk = nil
            use(rate: sampleRate)
        }
        checkRate(time: time, samples: samples.count, precise: precise)
        if precise { deviceTimedChunks += 1 } else { arrivalTimedChunks += 1 }
        let sampleRate = rate
        guard let resampler = resampler else { return }
        let contentTime = time - resampler.pendingInput / sampleRate
        let error = contentTime * CAPTURE_RATE - Double(produced)
        var input = samples
        let jump = (precise ? TimelineSource.jumpSeconds : TimelineSource.arrivalJumpSeconds) * CAPTURE_RATE
        if !placed || abs(error) > jump {
            if placed { realignments += 1 }
            if error > 0 {
                insertSilence(inputSamples: Int((error * sampleRate / CAPTURE_RATE).rounded()))
            } else {
                let drop = min(input.count, Int((-error * sampleRate / CAPTURE_RATE).rounded()))
                input = UnsafeBufferPointer(rebasing: input[drop...])
            }
            smoothedError = 0
            correcting = false
            resampler.trim = 0
            resampler.settle()
            if input.count == 0 { return }
            placed = true
        } else {
            let weight = 1 - exp(-(Double(samples.count) / sampleRate) / 2.0)
            smoothedError += weight * (error - smoothedError)
            let magnitude = abs(smoothedError) / CAPTURE_RATE
            if correcting && magnitude < TimelineSource.settledBelowSeconds {
                correcting = false
                resampler.trim = 0
                resampler.settle()
            } else if correcting || magnitude > TimelineSource.correctAboveSeconds {
                correcting = true
                // Close the gap over about five seconds, never by more than
                // 0.15 % (inaudible), never slower than the drift itself.
                let wanted = smoothedError / (CAPTURE_RATE * 5)
                let bounded = max(0.0002, min(0.0015, abs(wanted)))
                resampler.trim = smoothedError >= 0 ? bounded : -bounded
            }
        }
        let before = ready.count
        resampler.feed(input, into: &ready)
        produced += ready.count - before
    }

    /// Fill with silence up to `frame` (the source delivered nothing).
    func advance(to frame: Int) {
        guard frame > produced else { return }
        guard resampler != nil else {
            ready.append(contentsOf: [Float](repeating: 0, count: frame - produced))
            produced = frame
            return
        }
        insertSilence(inputSamples: Int((Double(frame - produced) * rate / CAPTURE_RATE).rounded(.up)))
    }

    private func insertSilence(inputSamples: Int) {
        guard let resampler = resampler, inputSamples > 0 else { return }
        var remaining = inputSamples
        let silence = [Float](repeating: 0, count: min(remaining, 48000))
        while remaining > 0 {
            let count = min(remaining, silence.count)
            let before = ready.count
            silence.withUnsafeBufferPointer { zeros in
                resampler.feed(UnsafeBufferPointer(rebasing: zeros[0..<count]), into: &ready)
            }
            produced += ready.count - before
            remaining -= count
        }
    }
}

/// Places the microphone and the system audio on one 48 kHz timeline by the
/// time each chunk was captured and returns interleaved 16-bit stereo frames
/// (left = microphone, right = system).
final class CaptureTimeline {
    /// A source this far behind the other is treated as not delivering.
    static let stallSeconds = 1.0
    static let stallMarginSeconds = 0.5
    /// A device timestamp older than this against the chunk's arrival is not
    /// honoured: the stall filler may already have written that stretch as
    /// silence, and the audio would be dropped instead of recorded.
    static let oldestStampSeconds = 0.45
    /// When every source stops delivering (capture itself was halted), only
    /// this much of the stretch is kept as silence.
    static let longestGapSeconds = 1.0
    /// The microphone is delayed by this much against the echo reference so a
    /// timestamp that is a few milliseconds off can never make the echo appear
    /// to arrive before the speakers played it. Both channels carry the same
    /// delay in the file.
    static let echoLeadFrames = 768

    let dualSource: Bool
    let startTime: Double
    let micGain: Float
    private let mic = TimelineSource()
    private let system = TimelineSource()
    private var written = 0
    private var canceller: EchoCanceller?
    private var pendingMic: [Float] = []
    private var pendingSystem: [Float] = []
    private var micLine: [Float] = []
    private var systemLine: [Float] = []
    private var emitted = 0
    private var muteChanges: [(frame: Int, muted: Bool)] = []
    private var lastPushedMute = false
    private var outputMuted = false
    private var load = 0.0
    /// Seconds left out because no source delivered anything.
    private(set) var skipped = 0.0
    /// True once the echo canceller was switched off because it could not keep
    /// up with real time.
    private(set) var echoCancellerOverloaded = false
    /// True while the system source delivers nothing and silence stands in.
    private(set) var systemStalled = false

    init(startTime: Double, dualSource: Bool, echoCancellation: Bool, micGain: Float) {
        self.startTime = startTime
        self.dualSource = dualSource
        self.micGain = micGain
        if dualSource && echoCancellation {
            canceller = EchoCanceller()
            micLine = [Float](repeating: 0, count: CaptureTimeline.echoLeadFrames)
            systemLine = [Float](repeating: 0, count: CaptureTimeline.echoLeadFrames)
        }
    }

    var echoCancellationActive: Bool { canceller != nil && !echoCancellerOverloaded }
    /// Times a better echo estimate took over; zero means nothing was removed.
    var echoAdoptions: Int { canceller?.adoptions ?? 0 }
    var realignments: Int { mic.realignments + system.realignments }
    var rateCorrections: Int { mic.rateCorrections + system.rateCorrections }
    /// How each source's chunks were timed, e.g. `mic=device:812/arrival:0`.
    var timingSummary: String {
        "mic=device:\(mic.deviceTimedChunks)/arrival:\(mic.arrivalTimedChunks) "
            + "system=device:\(system.deviceTimedChunks)/arrival:\(system.arrivalTimedChunks)"
    }

    /// A chunk's capture time: the device timestamp when it is plausible,
    /// otherwise its arrival time minus its length.
    private func chunkTime(hostTime: Double?, now: Double, duration: Double) -> (time: Double, precise: Bool) {
        // A chunk's first sample cannot have been captured after the whole
        // chunk was delivered, so a later timestamp describes something else
        // (the end of the buffer, a presentation time) and is not used.
        let arrival = now - duration
        var time = arrival
        var precise = false
        if let hostTime = hostTime, hostTime.isFinite,
           hostTime > arrival - CaptureTimeline.oldestStampSeconds, hostTime <= arrival + 0.002 {
            time = hostTime
            precise = true
        }
        // Nothing was captured by any source for a while: do not write
        // minutes of silence. One source going quiet alone is the stall
        // filler's job and is not touched here.
        let frontier = Double(dualSource ? max(mic.produced, system.produced) : mic.produced) / CAPTURE_RATE
        let ahead = (time - startTime - skipped) - frontier
        if ahead > CaptureTimeline.longestGapSeconds {
            skipped += ahead - CaptureTimeline.longestGapSeconds
        }
        return (time - startTime - skipped, precise)
    }

    /// Microphone samples in −1…1 before gain. `muted` blanks them in the file
    /// while the canceller keeps listening.
    func pushMic(_ samples: [Float], sampleRate: Double, hostTime: Double?, now: Double, muted: Bool) {
        guard !samples.isEmpty, sampleRate > 0 else { return }
        if muted != lastPushedMute {
            muteChanges.append((frame: mic.produced, muted: muted))
            lastPushedMute = muted
        }
        let placement = chunkTime(hostTime: hostTime, now: now, duration: Double(samples.count) / sampleRate)
        var scaled = samples
        var index = 0
        while index < scaled.count {
            scaled[index] *= 32767
            index += 1
        }
        scaled.withUnsafeBufferPointer {
            mic.push($0, sampleRate: sampleRate, time: placement.time, precise: placement.precise)
        }
    }

    /// System audio, mono, in 16-bit scale.
    func pushSystem(_ samples: [Float], sampleRate: Double, hostTime: Double?, now: Double) {
        guard dualSource, !samples.isEmpty, sampleRate > 0 else { return }
        let placement = chunkTime(hostTime: hostTime, now: now, duration: Double(samples.count) / sampleRate)
        samples.withUnsafeBufferPointer {
            system.push($0, sampleRate: sampleRate, time: placement.time, precise: placement.precise)
        }
    }

    /// Interleaved stereo frames that are ready to be written. `final` also
    /// returns whatever is still buffered.
    func drain(final: Bool = false) -> [Int16] {
        var count: Int
        if dualSource {
            let stall = Int(CaptureTimeline.stallSeconds * CAPTURE_RATE)
            let margin = Int(CaptureTimeline.stallMarginSeconds * CAPTURE_RATE)
            if mic.produced - system.produced > stall {
                system.advance(to: mic.produced - margin)
                systemStalled = true
            } else if system.produced - mic.produced > stall {
                mic.advance(to: system.produced - margin)
            } else if systemStalled && system.produced >= mic.produced {
                systemStalled = false
            }
            if final {
                let end = max(mic.produced, system.produced)
                mic.advance(to: end)
                system.advance(to: end)
            }
            count = min(mic.ready.count, system.ready.count)
        } else {
            // Pushes the resampler's last few samples out.
            if final { mic.advance(to: mic.produced + 32) }
            count = mic.ready.count
        }
        var micFrames = [Float](mic.ready[0..<count])
        mic.ready.removeFirst(count)
        var systemFrames: [Float]
        if dualSource {
            systemFrames = [Float](system.ready[0..<count])
            system.ready.removeFirst(count)
        } else {
            systemFrames = [Float](repeating: 0, count: count)
        }
        written += count

        var muteOffset = 0
        if let canceller = canceller {
            muteOffset = CaptureTimeline.echoLeadFrames
            pendingMic.append(contentsOf: micFrames)
            pendingSystem.append(contentsOf: systemFrames)
            if final {
                // Push out the delay lines and the last partial block.
                let tail = CaptureTimeline.echoLeadFrames
                let padded = (pendingMic.count + tail + canceller.frame - 1) / canceller.frame * canceller.frame
                let padding = padded - pendingMic.count
                pendingMic.append(contentsOf: [Float](repeating: 0, count: padding))
                pendingSystem.append(contentsOf: [Float](repeating: 0, count: padding))
            }
            micFrames = []
            systemFrames = []
            let block = canceller.frame
            var offset = 0
            while pendingMic.count - offset >= block {
                micLine.append(contentsOf: pendingMic[offset..<(offset + block)])
                systemLine.append(contentsOf: pendingSystem[offset..<(offset + block)])
                var cleaned = [Float](micLine[0..<block])
                if !echoCancellerOverloaded {
                    let started = ProcessInfo.processInfo.systemUptime
                    pendingSystem.withUnsafeBufferPointer { far in
                        cleaned.withUnsafeMutableBufferPointer { near in
                            canceller.process(
                                far: far.baseAddress! + offset,
                                near: UnsafePointer(near.baseAddress!),
                                out: near.baseAddress!)
                        }
                    }
                    noteLoad(seconds: ProcessInfo.processInfo.systemUptime - started, block: block)
                }
                micFrames.append(contentsOf: cleaned)
                systemFrames.append(contentsOf: systemLine[0..<block])
                micLine.removeFirst(block)
                systemLine.removeFirst(block)
                offset += block
            }
            pendingMic.removeFirst(offset)
            pendingSystem.removeFirst(offset)
            if final {
                let total = written + CaptureTimeline.echoLeadFrames
                let keep = max(0, min(micFrames.count, total - emitted))
                micFrames.removeLast(micFrames.count - keep)
                systemFrames.removeLast(systemFrames.count - keep)
            }
        }

        return channelInterleave(mic: micFrames, system: systemFrames, muteOffset: muteOffset)
    }

    /// Interleaved stereo PCM: L = microphone (gain applied, blank while the
    /// meeting microphone is muted), R = system audio.
    private func channelInterleave(mic micFrames: [Float], system systemFrames: [Float], muteOffset: Int) -> [Int16] {
        let frames = micFrames.count
        var out = [Int16](repeating: 0, count: frames * 2)
        var index = 0
        while index < frames {
            let position = emitted + index
            while let change = muteChanges.first, change.frame + muteOffset <= position {
                outputMuted = change.muted
                muteChanges.removeFirst()
            }
            if !outputMuted {
                out[2 * index] = Int16(max(-32767, min(32767, micFrames[index] * micGain)))
            }
            out[2 * index + 1] = Int16(max(-32767, min(32767, systemFrames[index])))
            index += 1
        }
        emitted += frames
        return out
    }

    /// The canceller must stay well ahead of real time; a build or machine
    /// that cannot manage that records without it rather than fall behind.
    private func noteLoad(seconds: Double, block: Int) {
        // One block that was preempted says nothing; a couple of seconds at
        // more than 60 % of real time do.
        let share = min(3.0, seconds / (Double(block) / CAPTURE_RATE))
        load += 0.01 * (share - load)
        if load > 0.6 { echoCancellerOverloaded = true }
    }
}

// ─── END capture-dsp ─────────────────────────────────

// ─── 音频数据管理器 + 源分离立体声 (L=mic, R=sys) ───

class AudioRecorder {
    private let recorderQueue = DispatchQueue(label: "com.yulu.audioRecorder")
    private let recorderQueueKey = DispatchSpecificKey<Bool>()

    private var writer: WavWriter?
    private var isRecordingState = false
    private var startTime: Date?
    private var lastMicAudioTime: Date?
    private var lastSysAudioTime: Date?
    private var silenceTimer: DispatchSourceTimer?
    private var silenceSecondsState = DEFAULT_SILENCE_SEC
    private var silenceThresholdState = DEFAULT_SILENCE_THRESHOLD
    private var outputDirState: URL = RECORDING_DIR
    var onStopRequest: (() -> Void)?
    private var sysGapMicFallbackLogged = false
    private var micGainState: Float = DEFAULT_MIC_GAIN
    private var micLevelState: Float = 0
    private var systemLevelState: Float = 0
    private var micLevelUpdatedAt: TimeInterval = 0
    private var systemLevelUpdatedAt: TimeInterval = 0
    private var meetingMicStateState: MeetingMicState = .unknown
    private var autoStopRequested = false
    private var echoCancellationState = loadEchoCancellationSetting()
    private var echoCancellerOverloadLogged = false

    // Both sources placed by capture time; nil while idle.
    private var timeline: CaptureTimeline?
    /// A chunk delivered right after start began slightly before it; that
    /// much is kept so a first word is never clipped.
    private static let preRollSeconds = 0.1

    init() {
        recorderQueue.setSpecific(key: recorderQueueKey, value: true)
    }

    private func onRecorderQueue() -> Bool {
        DispatchQueue.getSpecific(key: recorderQueueKey) == true
    }

    private func syncState<T>(_ body: () -> T) -> T {
        if onRecorderQueue() {
            return body()
        }
        return recorderQueue.sync(execute: body)
    }

    var isRecording: Bool {
        syncState { isRecordingState }
    }

    var currentFilePath: String {
        syncState { writer?.url.path ?? "" }
    }

    // Read the clock and capture state atomically so they always describe the
    // same recording, including when a start/stop command arrives concurrently.
    var recordingStatus: [String: Any] {
        syncState {
            var status: [String: Any] = [
                "recording": isRecordingState,
                "file": writer?.url.path ?? "",
            ]
            if isRecordingState, let startTime {
                status["recordingStartedAt"] = startTime.timeIntervalSince1970 * 1_000
                // How long each side has been quiet: the meeting detector asks
                // whether to stop when the meeting window closes and the
                // other side has gone quiet.
                let now = Date()
                status["systemQuietSec"] = max(0, now.timeIntervalSince(lastSysAudioTime ?? startTime))
                status["micQuietSec"] = max(0, now.timeIntervalSince(lastMicAudioTime ?? startTime))
            }
            return status
        }
    }

    var micGain: Float {
        syncState { micGainState }
    }

    var micLevel: Float {
        syncState { ProcessInfo.processInfo.systemUptime - micLevelUpdatedAt < 0.5 ? micLevelState : 0 }
    }

    var systemLevel: Float {
        syncState { ProcessInfo.processInfo.systemUptime - systemLevelUpdatedAt < 0.5 ? systemLevelState : 0 }
    }

    var meetingMicState: MeetingMicState {
        syncState { meetingMicStateState }
    }

    func updateMeetingMicState(_ state: MeetingMicState) {
        recorderQueue.async { [weak self] in
            guard let self = self, self.meetingMicStateState != state else { return }
            self.meetingMicStateState = state
            guard self.isRecordingState else { return }
            switch state {
            case .muted:
                log("🎤 Meeting mic muted — microphone track suppressed")
            case .unmuted:
                log("🎤 Meeting mic unmuted — microphone track recording")
            case .unknown:
                log("🎤 Meeting mic state unknown — microphone track recording")
            }
        }
    }

    func configure(
        silenceSeconds: TimeInterval, silenceThreshold: Float, outputDir: URL, echoCancellation: Bool = true
    ) {
        syncState {
            silenceSecondsState = silenceSeconds
            silenceThresholdState = silenceThreshold
            outputDirState = outputDir
            echoCancellationState = echoCancellation
        }
    }

    func start(title: String) -> String? {
        return syncState {
            if isRecordingState {
                return writer?.url.path
            }

            let df = DateFormatter(); df.dateFormat = "yyyyMMdd_HHmmss"
            let fn = "\(title.components(separatedBy: .alphanumerics.inverted).joined())_\(df.string(from: Date())).wav"
            guard let directory = AnchoredRecordingDirectory(
                root: RECORDING_DIR,
                target: outputDirState
            ), let w = WavWriter(directory: directory, filename: fn) else {
                log("Recording directory changed or is unsafe: \(outputDirState.path)")
                return nil
            }
            let url = w.url
            writer = w
            isRecordingState = true
            startTime = Date()
            lastMicAudioTime = Date()
            lastSysAudioTime = Date()
            timeline = CaptureTimeline(
                startTime: hostClockSeconds() - AudioRecorder.preRollSeconds,
                dualSource: !SYS_DISABLED,
                echoCancellation: echoCancellationState,
                micGain: micGainState
            )
            echoCancellerOverloadLogged = false
            micLevelState = 0
            systemLevelState = 0
            micLevelUpdatedAt = 0
            systemLevelUpdatedAt = 0
            sysGapMicFallbackLogged = false
            meetingMicStateState = .unknown
            autoStopRequested = false
            writeState(recording: true, title: title, path: url.path)
            log("🎙 \(fn)")
            startSilenceMonitorOnQueue()
            return url.path
        }
    }

    @discardableResult
    func stop() -> (path: String?, duration: Int) {
        return syncState {
            isRecordingState = false
            stopSilenceMonitorOnQueue()
            let dur = startTime.map { Int(Date().timeIntervalSince($0)) } ?? 0
            flushBuffersOnQueue()
            if let timeline = timeline, timeline.dualSource {
                log("🎚 Capture timeline: echoCancellation=\(timeline.echoCancellationActive ? "on" : "off") "
                    + "echoEstimates=\(timeline.echoAdoptions) realignments=\(timeline.realignments) "
                    + "rateCorrections=\(timeline.rateCorrections) skippedSeconds=\(Int(timeline.skipped)) "
                    + timeline.timingSummary)
            }
            let p = writer?.url.path
            writer?.finalize()
            writer = nil
            timeline = nil
            startTime = nil
            lastMicAudioTime = nil
            lastSysAudioTime = nil
            micLevelState = 0
            systemLevelState = 0
            micLevelUpdatedAt = 0
            systemLevelUpdatedAt = 0
            meetingMicStateState = .unknown
            writeState(recording: false)
            log("⏹ \(dur)s")
            return (p, dur)
        }
    }

    /// Interleaved stereo system audio. `hostTime` is when its first sample
    /// was captured (host-clock seconds) when the backend knows it, and
    /// `sampleRate` the rate the backend delivers.
    func onSysAudio(_ samples: [Int16], hostTime: Double? = nil, sampleRate: Double = Double(SAMPLE_RATE)) {
        let arrival = hostClockSeconds()
        recorderQueue.async { [weak self] in
            guard let self = self, self.isRecordingState else { return }
            let rms = self.calcRMS(samples)
            self.systemLevelState = max(rms, self.systemLevelState * 0.72)
            self.systemLevelUpdatedAt = ProcessInfo.processInfo.systemUptime
            if rms > self.silenceThresholdState {
                self.lastSysAudioTime = Date()
            }
            guard let timeline = self.timeline else { return }
            // R = (sysL + sysR) / 2
            let frames = samples.count / 2
            var mono = [Float](repeating: 0, count: frames)
            var index = 0
            while index < frames {
                mono[index] = Float(Int32(samples[2 * index]) + Int32(samples[2 * index + 1])) * 0.5
                index += 1
            }
            timeline.pushSystem(mono, sampleRate: sampleRate, hostTime: hostTime, now: arrival)
            self.mixAndWriteOnQueue()
        }
    }

    /// Mono microphone samples in −1…1; `hostTime` and `sampleRate` as above.
    func onMicAudio(_ samples: [Float], hostTime: Double? = nil, sampleRate: Double = Double(SAMPLE_RATE)) {
        let arrival = hostClockSeconds()
        recorderQueue.async { [weak self] in
            guard let self = self, self.isRecordingState else { return }
            let gain = self.micGainState
            let muted = self.meetingMicStateState == .muted
            let ints = micSamplesForRecording(samples, gain: gain, meetingState: self.meetingMicStateState)
            let rms = self.calcRMS(ints)
            self.micLevelState = self.meetingMicStateState == .muted ? 0 : max(rms, self.micLevelState * 0.72)
            self.micLevelUpdatedAt = ProcessInfo.processInfo.systemUptime
            if !muted && rms > self.silenceThresholdState {
                self.lastMicAudioTime = Date()
            }
            guard let timeline = self.timeline else { return }
            // The timeline receives the real signal even while the meeting
            // microphone is muted, so the echo canceller keeps tracking the
            // room; it blanks the muted stretch in the file itself.
            timeline.pushMic(samples, sampleRate: sampleRate, hostTime: hostTime, now: arrival, muted: muted)
            self.mixAndWriteOnQueue()
        }
    }

    func noteCaptureRouteChange(now: Date = Date()) {
        syncState {
            guard isRecordingState else { return }
            lastMicAudioTime = now
            lastSysAudioTime = now
        }
    }

    func silenceExpired(now: Date = Date()) -> Bool {
        return syncState {
            silenceExpiredOnQueue(now: now)
        }
    }

    func _selfTestSetSilenceState(recording: Bool, micLast: Date?, sysLast: Date?, silenceSeconds: TimeInterval = DEFAULT_SILENCE_SEC) {
        syncState {
            isRecordingState = recording
            lastMicAudioTime = micLast
            lastSysAudioTime = sysLast
            silenceSecondsState = silenceSeconds
        }
    }

    private func calcRMS(_ s: [Int16]) -> Float {
        guard !s.isEmpty else { return 0 }
        var sum: Float = 0; let m = Float(Int(Int16.max) * Int(Int16.max))
        for v in s { sum += Float(v) * Float(v) / m }
        return sqrt(sum / Float(s.count))
    }

    /// 流式 source-separated: write whatever the capture timeline has ready.
    /// The timeline places both sources by the time they were captured, so
    /// neither a silent system channel nor a late callback can slide L=mic
    /// against R=sys downmix(L+R/2); see CaptureTimeline.
    private func mixAndWriteOnQueue() {
        guard let w = writer, let timeline = timeline else { return }
        let out = timeline.drain()
        if timeline.systemStalled != sysGapMicFallbackLogged {
            sysGapMicFallbackLogged = timeline.systemStalled
            if timeline.systemStalled {
                log("⚠️ Sys audio unavailable; preserving mic-only audio until system audio resumes")
            }
        }
        if timeline.echoCancellerOverloaded && !echoCancellerOverloadLogged {
            echoCancellerOverloadLogged = true
            log("⚠️ Echo cancellation could not keep up with real time; recording continues without it")
        }
        guard !out.isEmpty else { return }
        w.append(Data(bytes: out, count: out.count * 2))
    }

    private func flushBuffersOnQueue() {
        guard let w = writer, let timeline = timeline else { return }
        let out = timeline.drain(final: true)
        guard !out.isEmpty else { return }
        w.append(Data(bytes: out, count: out.count * 2))
    }

    private func silenceExpiredOnQueue(now: Date = Date()) -> Bool {
        guard isRecordingState else { return false }
        let seconds = silenceSecondsState
        let micQuiet = (lastMicAudioTime.map { now.timeIntervalSince($0) } ?? .infinity) >= seconds
        let sysQuiet = (lastSysAudioTime.map { now.timeIntervalSince($0) } ?? .infinity) >= seconds
        return micQuiet && sysQuiet
    }

    private func startSilenceMonitorOnQueue() {
        guard silenceTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: recorderQueue)
        timer.schedule(deadline: .now() + 1, repeating: 1)
        timer.setEventHandler { [weak self] in
            guard let self = self, self.silenceExpiredOnQueue() else { return }
            guard !self.autoStopRequested else { return }
            self.autoStopRequested = true
            let action = SYS_DISABLED ? "auto stop" : "confirm before stop"
            log("🔇 silence \(Int(self.silenceSecondsState))s (both channels) — \(action)")
            DispatchQueue.main.async { [weak self] in
                self?.onStopRequest?()
            }
        }
        silenceTimer = timer
        timer.resume()
    }

    private func stopSilenceMonitorOnQueue() {
        silenceTimer?.setEventHandler {}
        silenceTimer?.cancel()
        silenceTimer = nil
        autoStopRequested = false
    }
}

final class MeetingMuteMonitor {
    private let recorder: AudioRecorder
    private let queue = DispatchQueue(label: "com.yulu.meeting-mute-monitor", qos: .utility)
    private var timer: DispatchSourceTimer?

    init(recorder: AudioRecorder) {
        self.recorder = recorder
    }

    func start() {
        queue.async { [weak self] in
            guard let self = self, self.timer == nil else { return }
            let timer = DispatchSource.makeTimerSource(queue: self.queue)
            timer.schedule(deadline: .now(), repeating: 1)
            timer.setEventHandler { [weak self] in
                guard let self = self else { return }
                self.recorder.updateMeetingMicState(self.scan())
            }
            self.timer = timer
            timer.resume()
        }
    }

    func stop() {
        queue.async { [weak self] in
            guard let self = self else { return }
            self.timer?.setEventHandler {}
            self.timer?.cancel()
            self.timer = nil
            self.recorder.updateMeetingMicState(.unknown)
        }
    }

    private func scan() -> MeetingMicState {
        guard AXIsProcessTrusted() else { return .unknown }
        for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
            guard MeetingMuteClassifier.isSupportedApp(
                appName: app.localizedName ?? "",
                bundleID: app.bundleIdentifier
            ) else { continue }
            let appElement = AXUIElementCreateApplication(app.processIdentifier)
            AXUIElementSetMessagingTimeout(appElement, 0.2)
            var windowsRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsRef) == .success,
                  let windows = windowsRef as? [AXUIElement] else { continue }
            for window in windows {
                let title = stringAttribute(window, kAXTitleAttribute as CFString) ?? ""
                guard MeetingMuteClassifier.isSupportedMeetingWindow(
                    appName: app.localizedName ?? "",
                    bundleID: app.bundleIdentifier,
                    title: title
                ) else { continue }
                if let state = muteState(in: window) { return state }
            }
        }
        return .unknown
    }

    private func muteState(in root: AXUIElement) -> MeetingMicState? {
        var stack: [(AXUIElement, Int)] = [(root, 0)]
        var visited = 0
        while let (element, depth) = stack.popLast(), visited < 600 {
            visited += 1
            let role = stringAttribute(element, kAXRoleAttribute as CFString) ?? ""
            if ["AXButton", "AXCheckBox", "AXMenuItem", "AXRadioButton", "AXPopUpButton"].contains(role) {
                for attribute in [kAXTitleAttribute, kAXDescriptionAttribute, kAXHelpAttribute] {
                    if let label = stringAttribute(element, attribute as CFString),
                       let state = MeetingMuteClassifier.classifyControlLabel(label) {
                        return state
                    }
                }
            }
            guard depth < 12 else { continue }
            var childrenRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &childrenRef) == .success,
               let children = childrenRef as? [AXUIElement] {
                for child in children.reversed() { stack.append((child, depth + 1)) }
            }
        }
        return nil
    }

    private func stringAttribute(_ element: AXUIElement, _ attribute: CFString) -> String? {
        var value: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, attribute, &value) == .success else { return nil }
        return value as? String
    }
}

class MicCapture {
    let recorder: AudioRecorder
    private let lifecycleQueue = DispatchQueue(label: "com.yulu.mic-capture.lifecycle")
    private var engine: AVAudioEngine?
    private var configurationObserver: NSObjectProtocol?
    private var generation: UInt64 = 0
    var selectedDeviceUID: String?

    init(recorder: AudioRecorder) { self.recorder = recorder }

    private static func stringProperty(_ device: AudioObjectID, selector: AudioObjectPropertySelector) -> String? {
        var address = AudioObjectPropertyAddress(
            mSelector: selector,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size = UInt32(MemoryLayout<CFString?>.size)
        let pointer = UnsafeMutablePointer<CFString?>.allocate(capacity: 1)
        pointer.initialize(to: nil)
        defer {
            pointer.deinitialize(count: 1)
            pointer.deallocate()
        }
        guard AudioObjectGetPropertyData(device, &address, 0, nil, &size, pointer) == noErr,
              let value = pointer.pointee else { return nil }
        return value as String
    }

    private static func hasStreams(_ device: AudioObjectID, scope: AudioObjectPropertyScope) -> Bool {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioDevicePropertyStreams,
            mScope: scope,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        return AudioObjectGetPropertyDataSize(device, &address, 0, nil, &size) == noErr && size > 0
    }

    static func availableDevices() -> [String: Any] {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else {
            return ["error": "coreaudio_device_size_failed"]
        }
        var devices = [AudioDeviceID](repeating: 0, count: Int(size) / MemoryLayout<AudioDeviceID>.size)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &devices) == noErr else {
            return ["error": "coreaudio_device_list_failed"]
        }
        var input: [[String: String]] = []
        var output: [[String: String]] = []
        for device in devices {
            guard let uid = stringProperty(device, selector: kAudioDevicePropertyDeviceUID) else { continue }
            let item = ["uid": uid, "name": stringProperty(device, selector: kAudioObjectPropertyName) ?? uid]
            if hasStreams(device, scope: kAudioDevicePropertyScopeInput) { input.append(item) }
            if hasStreams(device, scope: kAudioDevicePropertyScopeOutput) { output.append(item) }
        }
        return ["input": input, "output": output]
    }

    private func audioDeviceID(forUID uid: String) -> AudioDeviceID? {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDevices,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var size: UInt32 = 0
        guard AudioObjectGetPropertyDataSize(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size) == noErr else {
            return nil
        }
        let count = Int(size) / MemoryLayout<AudioDeviceID>.size
        var devices = [AudioDeviceID](repeating: 0, count: count)
        guard AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &devices) == noErr else {
            return nil
        }
        for device in devices where Self.stringProperty(device, selector: kAudioDevicePropertyDeviceUID) == uid {
            return device
        }
        return nil
    }

    private func configureInputDevice(_ input: AVAudioInputNode) -> String? {
        guard let uid = selectedDeviceUID?.trimmingCharacters(in: .whitespacesAndNewlines),
              !uid.isEmpty else { return nil }
        guard let deviceID = audioDeviceID(forUID: uid) else {
            return "mic_device_not_found: \(uid)"
        }
        guard let audioUnit = input.audioUnit else {
            return "mic_input_audio_unit_unavailable"
        }
        var selectedID = deviceID
        let status = AudioUnitSetProperty(
            audioUnit,
            kAudioOutputUnitProperty_CurrentDevice,
            kAudioUnitScope_Global,
            0,
            &selectedID,
            UInt32(MemoryLayout<AudioDeviceID>.size)
        )
        if status == noErr {
            log("🎤 Mic input device selected: \(uid)")
            return nil
        } else {
            return "mic_device_selection_failed: \(status)"
        }
    }

    /// Called once at daemon startup: just enough to verify TCC permission, then stop.
    /// Avoids displaying the macOS microphone-in-use indicator while the daemon is idle.
    func probePermission() {
        let engine = AVAudioEngine()
        _ = engine.inputNode  // touching this triggers the TCC prompt
        do {
            try engine.start()
            engine.stop()
            MIC_READY = true; MIC_ERROR = ""; log("🎤 Mic probe OK (idle until recording starts)")
        } catch {
            MIC_READY = false; MIC_ERROR = "\(error)"; log("Mic probe failed: \(error)")
        }
    }

    func start() {
        lifecycleQueue.sync { startOnQueue() }
    }

    private func startOnQueue() {
        guard engine == nil else { return }
        let engine = AVAudioEngine()
        let input = engine.inputNode
        if let error = configureInputDevice(input) {
            MIC_READY = false
            MIC_ERROR = error
            log("🎤 Mic input device configuration failed: \(error)")
            return
        }
        let fmt = input.outputFormat(forBus: 0)

        input.installTap(onBus: 0, bufferSize: 4096, format: fmt) { [weak self] buf, when in
            guard let self = self else { return }
            guard let chData = buf.floatChannelData else { return }
            let len = Int(buf.frameLength)
            let channels = max(1, Int(buf.format.channelCount))
            let samples: [Float]
            if channels == 1 {
                samples = Array(UnsafeBufferPointer(start: chData[0], count: len))
            } else {
                var mixed = [Float](repeating: 0, count: len)
                for channel in 0..<channels {
                    let channelSamples = UnsafeBufferPointer(start: chData[channel], count: len)
                    for i in 0..<len {
                        mixed[i] += channelSamples[i]
                    }
                }
                let divisor = Float(channels)
                samples = mixed.map { $0 / divisor }
            }
            // The input device's own rate and capture time: neither is
            // assumed to be 48 kHz or "now".
            let hostTime: Double? = when.isHostTimeValid ? hostClockSeconds(ticks: when.hostTime) : nil
            self.recorder.onMicAudio(samples, hostTime: hostTime, sampleRate: buf.format.sampleRate)
        }

        do {
            try engine.start()
            self.engine = engine
            generation &+= 1
            let currentGeneration = generation
            configurationObserver = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange,
                object: engine,
                queue: nil
            ) { [weak self, weak engine] _ in
                guard let self = self, let engine = engine else { return }
                self.lifecycleQueue.async {
                    guard self.engine === engine,
                          self.generation == currentGeneration else { return }
                    self.restartAfterConfigurationChange()
                }
            }
            MIC_READY = true; MIC_ERROR = ""
            log("🎤 Mic capture started (channels=\(fmt.channelCount), rate=\(Int(fmt.sampleRate)), gain=\(recorder.micGain)x)")
        }
        catch { MIC_READY = false; MIC_ERROR = "\(error)"; log("Mic start failed: \(error)") }
    }

    private func restartAfterConfigurationChange() {
        log("🎤 Mic audio route changed — restarting capture")
        recorder.noteCaptureRouteChange()
        stopOnQueue(logIdle: false)
        Thread.sleep(forTimeInterval: 0.1)
        startOnQueue()
    }

    func stop() {
        lifecycleQueue.sync { stopOnQueue(logIdle: true) }
    }

    private func stopOnQueue(logIdle: Bool) {
        generation &+= 1
        if let observer = configurationObserver {
            NotificationCenter.default.removeObserver(observer)
            configurationObserver = nil
        }
        if let engine = engine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            self.engine = nil
        }
        if logIdle { log("🎤 Mic idle") }
    }
}

// ─── SCStream 输出处理器 ──────────────────────────────

@available(macOS 12.3, *)
class SysAudioOutput: NSObject, SCStreamOutput {
    unowned let recorder: AudioRecorder
    init(_ r: AudioRecorder) { recorder = r }

    func stream(_ s: SCStream, didOutputSampleBuffer buf: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .audio else { return }
        let asbd = buf.formatDescription.flatMap { CMAudioFormatDescriptionGetStreamBasicDescription($0)?.pointee }
        let flags = asbd?.mFormatFlags ?? 0
        let channels = Int(asbd?.mChannelsPerFrame ?? 2)
        let isFloat = (flags & kAudioFormatFlagIsFloat) != 0
        let isInt = (flags & kAudioFormatFlagIsSignedInteger) != 0
        let nonInterleaved = (flags & kAudioFormatFlagIsNonInterleaved) != 0
        if !SYS_FORMAT_LOGGED, let a = asbd {
            SYS_FORMAT_LOGGED = true
            log("SC audio ASBD: sr=\(a.mSampleRate) ch=\(a.mChannelsPerFrame) bits=\(a.mBitsPerChannel) bytesFrame=\(a.mBytesPerFrame) bytesPacket=\(a.mBytesPerPacket) framesPacket=\(a.mFramesPerPacket) float=\(isFloat) int=\(isInt) nonInterleaved=\(nonInterleaved) flags=0x\(String(flags, radix:16))")
        }
        guard let db = buf.dataBuffer else { return }
        var ptr: UnsafeMutablePointer<Int8>?; var len: Int = 0
        guard CMBlockBufferGetDataPointer(db, atOffset: 0, lengthAtOffsetOut: &len, totalLengthOut: nil, dataPointerOut: &ptr) == noErr,
              let p = ptr, len > 0 else { return }
        let cnt = len / MemoryLayout<Float>.size
        guard cnt > 0 else { return }

        let raw = UnsafeMutableRawPointer(p)
        let floats = [Float](UnsafeBufferPointer(start: raw.assumingMemoryBound(to: Float.self), count: cnt))
        let stereoFloats: [Float]
        if isFloat && nonInterleaved && channels >= 2 {
            // ScreenCaptureKit reports planar Float32. In CMBlockBuffer this is
            // laid out as all left samples followed by all right samples.
            let frames = cnt / channels
            var interleaved = [Float](); interleaved.reserveCapacity(frames * 2)
            for i in 0..<frames {
                interleaved.append(floats[i])
                interleaved.append(floats[frames + i])
            }
            stereoFloats = interleaved
        } else if isFloat && channels == 1 {
            var stereo = [Float](); stereo.reserveCapacity(cnt * 2)
            for v in floats { stereo.append(v); stereo.append(v) }
            stereoFloats = stereo
        } else {
            stereoFloats = floats
        }
        guard !stereoFloats.isEmpty else { return }
        let int16s = stereoFloats.map { Int16(max(-1.0, min(1.0, $0)) * Float(Int16.max)) }
        // Sample buffers are stamped on the host clock; the recorder ignores
        // a stamp that cannot be a capture time.
        let stamp = CMTimeGetSeconds(CMSampleBufferGetPresentationTimeStamp(buf))
        let rate = asbd?.mSampleRate ?? 0
        recorder.onSysAudio(
            int16s,
            hostTime: stamp.isFinite ? stamp : nil,
            sampleRate: rate > 0 ? rate : Double(SAMPLE_RATE)
        )
    }
}

// ─── 捕获后端协议 (CaptureBackend) ────────────────────
//
// PLAT-01 / D-02: the single platform seam for system-audio capture. It hides
// BOTH the ScreenCaptureKit vocabulary (SCStreamConfiguration / SCContentFilter)
// and the macOS-14.4 Core Audio process-tap vocabulary (CATapDescription) behind
// "emit PCM frames + list sources." The frame sink stays exactly as today —
// each conformer converts its native buffer to interleaved Int16 and pushes it
// through `recorder.onSysAudio([Int16])`.
//
// D-09 (interface neutrality): NO SCStreamConfiguration / SCContentFilter /
// CATapDescription / TCC token may appear in this protocol or in CaptureSource.
// The arms own those internally. The 13–14.3 arm is ScreenCaptureKitBackend
// (below); the 14.4+ ProcessTapBackend arm lands in 02-04 behind `if #available`.

/// A capturable audio source (display / app / system). Neutral by design:
/// SCK derives these from SCShareableContent displays; the tap arm will derive
/// them from the process-object list. Hides both representations.
struct CaptureSource {
    let id: String
    let name: String
    let kind: String   // "display" | "app" | "system"
}

protocol CaptureBackend: AnyObject {
    /// True once the backend has verified its capture permission (TCC handshake done).
    var isReady: Bool { get }
    /// Last capture error surfaced by the backend ("" when healthy).
    var lastError: String { get }

    /// Probe permission without leaving the OS recording indicator on (idle daemon).
    func probePermission()

    /// Begin emitting system-audio PCM to the sink. Blocks until actually capturing.
    func startCapture()
    /// Stop capturing; blocks until the OS-level capture indicator clears.
    func stopCapture()

    /// Capturable sources. SCK: SCShareableContent displays; taps: process list.
    func sources() -> [CaptureSource]
}

// ─── 屏幕捕获管理器 (ScreenCaptureKit arm, macOS 13–14.3) ─────
//
// D-03: this is the EXISTING capture code, refactored in place to conform to
// CaptureBackend — NOT rewritten. The planar-Float32 → interleaved-Int16
// conversion (SysAudioOutput, above) and the start/stop/probe bodies are kept
// verbatim; only the type name, conformance, and isReady/lastError/sources()
// bridge are added.

@available(macOS 12.3, *)
final class ScreenCaptureKitBackend: CaptureBackend {
    let recorder: AudioRecorder
    let output: SysAudioOutput
    var stream: SCStream?
    /// Serial, so two audio buffers can never reach the recorder swapped.
    private let sampleQueue = DispatchQueue(label: "com.yulu.sys-capture.samples")

    init(recorder: AudioRecorder) {
        self.recorder = recorder
        self.output = SysAudioOutput(recorder)
    }

    /// CaptureBackend.isReady — bridge the existing process-level SYS_READY global.
    var isReady: Bool { SYS_READY }
    /// CaptureBackend.lastError — bridge the existing process-level SYS_ERROR global.
    var lastError: String { SYS_ERROR }

    /// CaptureBackend.sources() — minimal source list from SCShareableContent
    /// displays. Returns [] if the shareable content cannot be fetched in time;
    /// callers treat an empty list as "no enumerable sources right now."
    func sources() -> [CaptureSource] {
        var result: [CaptureSource] = []
        let sem = DispatchSemaphore(value: 0)
        Task {
            defer { sem.signal() }
            if let content = try? await SCShareableContent.current {
                for d in content.displays {
                    result.append(CaptureSource(
                        id: String(d.displayID),
                        name: "Display \(d.displayID)",
                        kind: "display"
                    ))
                }
            }
        }
        _ = sem.wait(timeout: .now() + 2)
        return result
    }

    /// Called once at daemon startup: open an SCStream just long enough to verify the
    /// TCC permission, then stop it. This means the menu-bar "screen recording in
    /// progress" indicator does NOT light up while the daemon is idle — only when an
    /// actual recording is in flight.
    func probePermission() {
        Task {
            do {
                let content = try await SCShareableContent.current
                guard let d = content.displays.first else {
                    recordSystemAudioCheck(succeeded: false, error: "no display")
                    log("Sys probe failed: no display"); return
                }
                let filter = SCContentFilter(display: d, excludingWindows: [])
                let config = SCStreamConfiguration()
                config.capturesAudio = true
                let s = SCStream(filter: filter, configuration: config, delegate: nil)
                try await s.startCapture()
                try? await s.stopCapture()  // immediately tear down — we just wanted the TCC handshake
                recordSystemAudioCheck(succeeded: true)
                log("🔊 Sys capture probe OK (idle until recording starts)")
            } catch {
                recordSystemAudioCheck(succeeded: false, error: (error as NSError).localizedDescription)
                log("Sys capture probe failed: \(SYS_ERROR)")
            }
        }
    }

    /// Start capturing system audio. Blocks until the SCStream is actually
    /// running (or fails), so that a subsequent stopCapture() call can rely
    /// on `stream` being set. Without this, start/stop racing each other
    /// produced "Sys capture started" messages AFTER "Sys capture idle" —
    /// and worse, left the macOS recording indicator on after stop.
    func startCapture() {
        if SYS_DISABLED {
            log("🔇 SYS_DISABLED — mic-only recording mode")
            SYS_READY = false
            return
        }
        guard stream == nil else { return }  // already capturing — idempotent
        let sem = DispatchSemaphore(value: 0)
        Task {
            defer { sem.signal() }
            do {
                let content = try await SCShareableContent.current
                guard let d = content.displays.first else {
                    recordSystemAudioCheck(succeeded: false, error: "no display")
                    log("No display"); return
                }
                let filter = SCContentFilter(display: d, excludingWindows: [])
                let config = SCStreamConfiguration()
                config.capturesAudio = true
                let s = SCStream(filter: filter, configuration: config, delegate: nil)
                try await s.startCapture()
                try s.addStreamOutput(output, type: .audio, sampleHandlerQueue: sampleQueue)
                self.stream = s
                recordSystemAudioCheck(succeeded: true)
                log("🔊 Sys capture started (display \(d.displayID))")
            } catch {
                recordSystemAudioCheck(succeeded: false, error: (error as NSError).localizedDescription)
                log("Sys capture failed: \(SYS_ERROR)")
            }
        }
        _ = sem.wait(timeout: .now() + 5)  // 5s upper bound for SCStream init
    }

    /// Stop capturing. Blocks until the SCStream has actually stopped, so
    /// the macOS recording indicator clears synchronously with the user's
    /// "stop" command.
    func stopCapture() {
        let s = stream
        stream = nil
        let sem = DispatchSemaphore(value: 0)
        Task {
            defer { sem.signal() }
            try? await s?.stopCapture()
        }
        _ = sem.wait(timeout: .now() + 2)
        log("🔇 Sys capture idle")
    }
}

// ─── 进程 Tap 捕获 (Core Audio process-tap arm, macOS 14.4+) ─────
//
// PLAT-02 / D-01 / D-03: the 14.4+ system-audio arm. On 14.4+ the AppDelegate
// selects this behind `if #available(macOS 14.4, *)`; 13–14.3 stays on
// ScreenCaptureKitBackend (the `else`). The macOS FLOOR is NOT raised — this
// arm is gated at 14.4 ONLY because the underlying Core Audio process-tap +
// aggregate-device APIs are unreliable below it (symbols exist at 14.2, but the
// AudioCap project pins stable behavior to 14.4). Do NOT lower the gate.
//
// Why a tap instead of ScreenCaptureKit: the tap requests the narrower
// "System Audio Recording Only" TCC scope, so 14.4+ users escape the weekly
// "Screen & System Audio Recording" re-permission nag (success criterion 3).
//
// Capture sequence (VERIFIED API names, 02-RESEARCH.md:342-405):
//   CATapDescription(stereoGlobalTapButExcludeProcesses: [])  → whole-system tap
//   → AudioHardwareCreateProcessTap → read the tap UID
//   → AudioHardwareCreateAggregateDevice (TapList = [{SubTapUID: <uid>}])
//   → AudioDeviceCreateIOProcIDWithBlock → AudioDeviceStart
// The IO callback delivers Float32 frames; they are converted to interleaved
// Int16 using the SAME clamp/interleave as SysAudioOutput (no re-derivation)
// and pushed through recorder.onSysAudio([Int16]) — the identical frame sink
// the SCK arm uses.
//
// Pitfall 3 (VERIFIED Apple bug, 02-RESEARCH.md:322-326): the tap can keep
// firing the IO callback with correct frameCounts yet deliver all-zero samples
// (silent recording while audio is audible), triggered by sample-rate
// renegotiation, Bluetooth sleep/wake, or long uptime. This backend detects a
// window of frameCount>0-yet-all-zero buffers and recovers by tearing the whole
// tap+aggregate stack down and rebuilding it (it does NOT merely log). The
// existing silence-monitor (startSilenceMonitor) only auto-stops when BOTH
// channels are quiet, so a sys-only zero-out does not false-stop the recording.

private struct ZeroBufferRecoveryPolicy {
    let threshold: Int
    let maxAttempts: Int
    private(set) var consecutiveZeroCallbacks = 0
    private(set) var attempts = 0
    private(set) var episode: UInt64 = 0
    private var armed = true

    init(threshold: Int, maxAttempts: Int) {
        self.threshold = threshold
        self.maxAttempts = maxAttempts
    }

    mutating func resetForRecording() {
        consecutiveZeroCallbacks = 0
        attempts = 0
        episode &+= 1
        armed = true
    }

    mutating func commitRecoveryAttempt() {
        attempts += 1
        consecutiveZeroCallbacks = 0
    }

    mutating func rearmAfterRecovery() {
        consecutiveZeroCallbacks = 0
        episode &+= 1
        armed = true
    }

    mutating func observe(allZero: Bool, running: Bool, rebuilding: Bool) -> Bool {
        guard running else {
            consecutiveZeroCallbacks = 0
            return false
        }
        guard allZero else {
            if consecutiveZeroCallbacks > 0 || !armed { episode &+= 1 }
            consecutiveZeroCallbacks = 0
            armed = true
            return false
        }
        if consecutiveZeroCallbacks == 0 { episode &+= 1 }
        consecutiveZeroCallbacks += 1
        guard armed, !rebuilding, attempts < maxAttempts,
              consecutiveZeroCallbacks >= threshold else { return false }
        armed = false
        return true
    }
}

@available(macOS 14.4, *)
final class ProcessTapBackend: CaptureBackend {
    let recorder: AudioRecorder

    private var tapID: AudioObjectID = 0
    private var aggID: AudioObjectID = 0
    private var ioProcID: AudioDeviceIOProcID?

    private let lock = NSLock()
    private let lifecycleLock = NSLock()
    private var running = false
    private var _lastError = ""
    /// The tap follows the output device's format; it is not always 48 kHz.
    private var tapSampleRate = Double(SAMPLE_RATE)

    // ── Pitfall 3 zero-buffer detection state ──
    // Real silence and a stuck tap both arrive as all-zero buffers. Recover once
    // per continuous zero-buffer episode, re-arm only after real audio returns,
    // and cap the total attempts so a quiet recording cannot rebuild forever.
    private var zeroRecoveryPolicy = ZeroBufferRecoveryPolicy(
        threshold: 200,
        maxAttempts: 3
    )
    private var rebuilding = false
    private var captureGeneration: UInt64 = 0

    init(recorder: AudioRecorder) {
        self.recorder = recorder
    }

    /// CaptureBackend.isReady — bridge to the process-level SYS_READY global so
    /// the socket "status"/"start" gating treats the tap exactly like the SCK arm.
    var isReady: Bool { SYS_READY }
    /// CaptureBackend.lastError — bridge the process-level SYS_ERROR global.
    var lastError: String { SYS_ERROR }

    /// CaptureBackend.sources() — the tap captures the whole system, so it
    /// exposes a single neutral "system" source rather than a per-display list.
    func sources() -> [CaptureSource] {
        return [CaptureSource(id: "system", name: "System Audio", kind: "system")]
    }

    /// Probe permission without leaving a recording indicator on. Building and
    /// immediately tearing down the tap forces the one-time
    /// "System Audio Recording Only" TCC handshake (NSAudioCaptureUsageDescription
    /// prompt) so SYS_READY is accurate while the daemon is idle.
    func probePermission() {
        // A capture that is already running (a recording resumed at launch)
        // has proved access. Probing would overwrite the ids of its tap and
        // leave that tap running with nothing able to stop it.
        lock.lock()
        let live = running
        lock.unlock()
        if live { return }
        lifecycleLock.lock()
        let ok = buildTap(probe: true)
        teardown()
        lifecycleLock.unlock()
        if ok {
            recordSystemAudioCheck(succeeded: true)
            log("🔊 Sys tap probe OK (idle until recording starts)")
        } else {
            recordSystemAudioCheck(succeeded: false, error: _lastError)
            log("Sys tap probe failed: \(_lastError)")
        }
    }

    /// Start capturing system audio via the process tap. Blocks until the
    /// aggregate device's IO proc is started (or fails), matching the SCK arm's
    /// synchronous start/stop contract.
    func startCapture() {
        if SYS_DISABLED {
            log("🔇 SYS_DISABLED — mic-only recording mode")
            SYS_READY = false
            return
        }
        lock.lock()
        let already = running
        lock.unlock()
        guard !already else { return }   // idempotent — already capturing

        // Defensive: a prior probe / failed build / stale recording may have left
        // a half-open tap+aggregate (non-zero ids while running == false). Tear it
        // down before rebuilding so a re-arm never stacks a second tap or inherits
        // a poisoned one. teardown() is idempotent on zeroed ids, so this is a
        // no-op in the common clean-start case.
        lifecycleLock.lock()
        teardown()

        if buildTap(probe: false) {
            lifecycleLock.unlock()
            lock.lock()
            running = true
            rebuilding = false
            captureGeneration &+= 1
            zeroRecoveryPolicy.resetForRecording()
            lock.unlock()
            recordSystemAudioCheck(succeeded: true)
            log("🔊 Sys tap capture started (rate=\(Int(tapSampleRate)))")
        } else {
            lifecycleLock.unlock()
            recordSystemAudioCheck(succeeded: false, error: _lastError)
            log("Sys tap capture failed: \(_lastError)")
        }
    }

    /// Stop capturing; tears the whole tap+aggregate stack down. Blocks until the
    /// OS-level device is stopped so the recording indicator clears synchronously.
    func stopCapture() {
        lock.lock(); running = false; lock.unlock()
        lifecycleLock.lock()
        teardown()
        lifecycleLock.unlock()
        log("🔇 Sys tap idle")
    }

    // ── Tap construction (02-RESEARCH.md:342-405) ──
    //
    // Builds the global tap, the private aggregate device wrapping it, and the IO
    // proc. Returns true once AudioDeviceStart succeeds. On any failure it records
    // `_lastError`, tears down whatever was partially created, and returns false.
    private func buildTap(probe: Bool) -> Bool {
        // 1. Describe a whole-system tap (empty exclude list = all processes).
        let desc = CATapDescription(stereoGlobalTapButExcludeProcesses: [])
        desc.isPrivate = true            // don't expose the tap device system-wide
        desc.muteBehavior = .unmuted     // passthrough: the user still hears the meeting
        desc.name = "Yulu-SysTap"

        // 2. Create the tap → an AudioObjectID.
        var tap: AudioObjectID = 0
        let tapErr = AudioHardwareCreateProcessTap(desc, &tap)
        guard tapErr == noErr, tap != 0 else {
            _lastError = "AudioHardwareCreateProcessTap failed (OSStatus \(tapErr))"
            return false
        }
        tapID = tap

        // 3. Read the tap's UID string (needed as the aggregate's SubTap UID).
        guard let tapUID = readTapUID(tap) else {
            _lastError = "tap UID read failed"
            teardown()
            return false
        }

        // 4. Build a PRIVATE aggregate device that contains the tap.
        //    IsPrivate keeps it out of the user-visible device list (T-02-14).
        let aggDict: [String: Any] = [
            kAudioAggregateDeviceNameKey as String:         "Yulu-SysTap",
            kAudioAggregateDeviceUIDKey as String:          UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey as String:    true,
            kAudioAggregateDeviceIsStackedKey as String:    false,
            kAudioAggregateDeviceTapAutoStartKey as String: true,
            kAudioAggregateDeviceTapListKey as String: [
                [ kAudioSubTapUIDKey as String: tapUID ],
            ],
        ]
        var agg: AudioObjectID = 0
        let aggErr = AudioHardwareCreateAggregateDevice(aggDict as CFDictionary, &agg)
        guard aggErr == noErr, agg != 0 else {
            _lastError = "AudioHardwareCreateAggregateDevice failed (OSStatus \(aggErr))"
            teardown()
            return false
        }
        aggID = agg

        // A bare permission probe only needs the tap+aggregate to have been
        // accepted by the HAL (that is what forces the TCC handshake). Skip the
        // IO proc so the probe never streams a single frame.
        if probe { return true }
        tapSampleRate = readTapSampleRate(tap: tap, aggregate: agg)

        // 5. Install an IO proc that converts Float32 → interleaved Int16 and feeds
        //    the existing sink. The block runs on a realtime CoreAudio thread.
        var proc: AudioDeviceIOProcID?
        let procErr = AudioDeviceCreateIOProcIDWithBlock(&proc, agg, nil) {
            [weak self] (_, inInputData, inInputTime, _, _) in
            guard let self = self else { return }
            self.handleIO(inInputData, inputTime: inInputTime)
        }
        guard procErr == noErr, let p = proc else {
            _lastError = "AudioDeviceCreateIOProcIDWithBlock failed (OSStatus \(procErr))"
            teardown()
            return false
        }
        ioProcID = p

        let startErr = AudioDeviceStart(agg, p)
        guard startErr == noErr else {
            _lastError = "AudioDeviceStart failed (OSStatus \(startErr))"
            teardown()
            return false
        }
        return true
    }

    /// Read kAudioTapPropertyUID off the tap object → its CFString UID.
    private func readTapUID(_ tap: AudioObjectID) -> String? {
        var addr = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyUID,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var uidCF: CFString = "" as CFString
        var size = UInt32(MemoryLayout<CFString>.size)
        let err = withUnsafeMutablePointer(to: &uidCF) { ptr -> OSStatus in
            AudioObjectGetPropertyData(tap, &addr, 0, nil, &size, ptr)
        }
        guard err == noErr else { return nil }
        return uidCF as String
    }

    /// The rate the tap delivers at: its own stream format, else the
    /// aggregate device's nominal rate. The recorder still checks this against
    /// the timestamps, so a stale answer cannot bend the recording.
    private func readTapSampleRate(tap: AudioObjectID, aggregate: AudioObjectID) -> Double {
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioTapPropertyFormat,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        var format = AudioStreamBasicDescription()
        var size = UInt32(MemoryLayout<AudioStreamBasicDescription>.size)
        if AudioObjectGetPropertyData(tap, &address, 0, nil, &size, &format) == noErr,
           format.mSampleRate >= 8000, format.mSampleRate <= 384_000 {
            return format.mSampleRate
        }
        var nominal: Float64 = 0
        size = UInt32(MemoryLayout<Float64>.size)
        address.mSelector = kAudioDevicePropertyNominalSampleRate
        if AudioObjectGetPropertyData(aggregate, &address, 0, nil, &size, &nominal) == noErr,
           nominal >= 8000, nominal <= 384_000 {
            return nominal
        }
        return Double(SAMPLE_RATE)
    }

    // ── IO callback: Float32 AudioBufferList → interleaved Int16 → sink ──
    private func handleIO(_ inInputData: UnsafePointer<AudioBufferList>, inputTime: UnsafePointer<AudioTimeStamp>) {
        let abl = UnsafeMutableAudioBufferListPointer(UnsafeMutablePointer(mutating: inInputData))
        guard abl.count > 0 else { return }
        let stamp = inputTime.pointee
        let hostTime: Double? = stamp.mFlags.contains(.hostTimeValid) && stamp.mHostTime != 0
            ? hostClockSeconds(ticks: stamp.mHostTime)
            : nil

        // Gather Float32 samples across the buffer list. A tap aggregate may
        // deliver either one interleaved buffer (mChannelsPerFrame > 1) or
        // several mono buffers (non-interleaved). Normalize to interleaved
        // stereo Float32 first, then reuse the SysAudioOutput clamp verbatim.
        var stereoFloats: [Float] = []

        if abl.count == 1 {
            let buf = abl[0]
            let channels = Int(buf.mNumberChannels)
            let cnt = Int(buf.mDataByteSize) / MemoryLayout<Float>.size
            guard cnt > 0, let data = buf.mData else { return }
            let floats = [Float](UnsafeBufferPointer(
                start: data.assumingMemoryBound(to: Float.self), count: cnt))
            if channels >= 2 {
                // already interleaved L/R/L/R…
                stereoFloats = floats
            } else {
                // mono → duplicate into stereo
                stereoFloats.reserveCapacity(cnt * 2)
                for v in floats { stereoFloats.append(v); stereoFloats.append(v) }
            }
        } else {
            // Non-interleaved: buffer 0 = L, buffer 1 = R (extra channels ignored).
            let lBuf = abl[0]
            let rBuf = abl[1]
            let lCnt = Int(lBuf.mDataByteSize) / MemoryLayout<Float>.size
            let rCnt = Int(rBuf.mDataByteSize) / MemoryLayout<Float>.size
            let frames = min(lCnt, rCnt)
            guard frames > 0, let lData = lBuf.mData, let rData = rBuf.mData else { return }
            let lFloats = [Float](UnsafeBufferPointer(
                start: lData.assumingMemoryBound(to: Float.self), count: lCnt))
            let rFloats = [Float](UnsafeBufferPointer(
                start: rData.assumingMemoryBound(to: Float.self), count: rCnt))
            stereoFloats.reserveCapacity(frames * 2)
            for i in 0..<frames {
                stereoFloats.append(lFloats[i])
                stereoFloats.append(rFloats[i])
            }
        }

        guard !stereoFloats.isEmpty else { return }

        // Pitfall 3: detect frameCount>0-yet-all-zero. `allSatisfy { $0 == 0 }`
        // over a non-empty buffer means the tap claimed frames but delivered
        // silence — count the run and recover if it persists.
        let allZero = stereoFloats.allSatisfy { $0 == 0.0 }
        if allZero {
            lock.lock()
            let isRunning = running
            let tripped = zeroRecoveryPolicy.observe(
                allZero: true,
                running: isRunning,
                rebuilding: rebuilding
            )
            let currentZeroRun = zeroRecoveryPolicy.consecutiveZeroCallbacks
            let generation = captureGeneration
            let zeroEpisode = zeroRecoveryPolicy.episode
            if tripped {
                rebuilding = true
            }
            lock.unlock()
            if tripped {
                log("⚠️ Sys tap delivered \(currentZeroRun) all-zero buffers — teardown+rebuild (Pitfall 3)")
                // Rebuild off the realtime IO thread.
                DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                    self?.recoverFromZeroBuffers(
                        generation: generation,
                        zeroEpisode: zeroEpisode
                    )
                }
            }
        } else {
            // Real audio resets and re-arms the current zero-buffer episode.
            lock.lock()
            _ = zeroRecoveryPolicy.observe(
                allZero: false,
                running: running,
                rebuilding: rebuilding
            )
            lock.unlock()
        }

        // Silence is recorded like any other audio. Leaving it out removed
        // that time from the system channel only, which slid everything after
        // it against the microphone: whoever spoke next was heard twice.
        let int16s = stereoFloats.map { Int16(max(-1.0, min(1.0, $0)) * Float(Int16.max)) }
        recorder.onSysAudio(int16s, hostTime: hostTime, sampleRate: tapSampleRate)
    }

    /// Pitfall 3 recovery: full teardown then rebuild of the tap+aggregate stack.
    private func recoverFromZeroBuffers(generation: UInt64, zeroEpisode: UInt64) {
        lifecycleLock.lock()
        defer { lifecycleLock.unlock() }
        lock.lock()
        let sameGeneration = captureGeneration == generation
        let shouldRestart = running && sameGeneration
            && zeroRecoveryPolicy.episode == zeroEpisode
        if shouldRestart {
            zeroRecoveryPolicy.commitRecoveryAttempt()
        } else if sameGeneration {
            rebuilding = false
        }
        lock.unlock()
        guard shouldRestart else { return }

        // A delayed recovery from a previous recording must never tear down the
        // current recording's tap.
        teardown()
        var rebuilt = false
        for delay in [0.0, 0.1, 0.3] {
            if delay > 0 { Thread.sleep(forTimeInterval: delay) }
            lock.lock()
            let stillCurrent = running && captureGeneration == generation
            lock.unlock()
            guard stillCurrent else { break }
            if buildTap(probe: false) {
                rebuilt = true
                break
            }
        }
        if rebuilt {
            recordSystemAudioCheck(succeeded: true)
            log("🔊 Sys tap rebuilt after zero-buffer recovery")
        } else {
            recordSystemAudioCheck(succeeded: false, error: _lastError)
            log("Sys tap rebuild failed: \(_lastError)")
        }
        lock.lock()
        if captureGeneration == generation {
            rebuilding = false
            if rebuilt {
                zeroRecoveryPolicy.rearmAfterRecovery()
            } else {
                running = false
            }
        }
        lock.unlock()
    }

    /// Destroy the IO proc, aggregate device, and tap in the exact order from
    /// 02-RESEARCH.md:399-403. Safe to call repeatedly (idempotent on zeroed ids)
    /// and from both stopCapture() and the Pitfall-3 rebuild path.
    private func teardown() {
        if let proc = ioProcID {
            if aggID != 0 {
                AudioDeviceStop(aggID, proc)
                AudioDeviceDestroyIOProcID(aggID, proc)
            }
            ioProcID = nil
        }
        if aggID != 0 {
            AudioHardwareDestroyAggregateDevice(aggID)
            aggID = 0
        }
        if tapID != 0 {
            AudioHardwareDestroyProcessTap(tapID)
            tapID = 0
        }
    }
}

// ─── Socket 服务器 ────────────────────────────────────

func unixSocketIsReachable(at path: URL) -> Bool {
    guard FileManager.default.fileExists(atPath: path.path) else { return false }
    let fd = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    guard fd >= 0 else { return false }
    defer { close(fd) }

    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    _ = path.path.withCString { strncpy(&addr.sun_path.0, $0, min(path.path.utf8.count, 103)) }
    return withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) == 0
        }
    }
}

func acquireExclusiveFileLock(at path: URL) -> Int32? {
    let fd = Darwin.open(path.path, O_CREAT | O_RDWR, 0o600)
    guard fd >= 0 else { return nil }
    guard flock(fd, LOCK_EX | LOCK_NB) == 0 else {
        close(fd)
        return nil
    }
    return fd
}

enum RecordingStartGateState: String {
    case available
    case busy
    case unsafe
}

final class RecordingStartGateLease {
    let state: RecordingStartGateState
    private var fd: Int32

    init(state: RecordingStartGateState, fd: Int32 = -1) {
        self.state = state
        self.fd = fd
    }

    func release() {
        if fd >= 0 {
            Darwin.close(fd)
            fd = -1
        }
    }

    deinit { release() }
}

private enum ExistingDirectoryResult {
    case opened(Int32)
    case missing
    case unsafe
}

private func openExistingAnchoredDirectory(_ directory: URL) -> ExistingDirectoryResult {
    let components = directory.pathComponents
    guard directory.path.hasPrefix("/"),
          !components.contains("."),
          !components.contains("..") else {
        return .unsafe
    }
    var directoryFD = Darwin.open("/", O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
    guard directoryFD >= 0 else { return .unsafe }
    for component in components where component != "/" {
        let nextFD = component.withCString {
            Darwin.openat(directoryFD, $0, O_RDONLY | O_DIRECTORY | O_NOFOLLOW)
        }
        if nextFD < 0 {
            let failure = errno
            Darwin.close(directoryFD)
            return failure == ENOENT ? .missing : .unsafe
        }
        Darwin.close(directoryFD)
        directoryFD = nextFD
    }
    return .opened(directoryFD)
}

func acquireRecordingStartGate(cacheRoot: URL = IPC_DIR) -> RecordingStartGateLease {
    let lockDirectory = cacheRoot.appendingPathComponent(
        "application-migration",
        isDirectory: true
    )
    let directoryFD: Int32
    switch openExistingAnchoredDirectory(lockDirectory) {
    case .missing:
        return RecordingStartGateLease(state: .available)
    case .unsafe:
        return RecordingStartGateLease(state: .unsafe)
    case .opened(let opened):
        directoryFD = opened
    }
    defer { Darwin.close(directoryFD) }

    var directoryMetadata = stat()
    guard Darwin.fstat(directoryFD, &directoryMetadata) == 0,
          (directoryMetadata.st_mode & S_IFMT) == S_IFDIR,
          directoryMetadata.st_uid == geteuid(),
          (directoryMetadata.st_mode & mode_t(0o777)) == mode_t(0o700) else {
        return RecordingStartGateLease(state: .unsafe)
    }

    let lockFD = "attempt.lock".withCString {
        Darwin.openat(directoryFD, $0, O_RDWR | O_NOFOLLOW)
    }
    if lockFD < 0 {
        return RecordingStartGateLease(state: errno == ENOENT ? .available : .unsafe)
    }
    var lockMetadata = stat()
    guard Darwin.fstat(lockFD, &lockMetadata) == 0,
          (lockMetadata.st_mode & S_IFMT) == S_IFREG,
          lockMetadata.st_uid == geteuid(),
          (lockMetadata.st_mode & mode_t(0o777)) == mode_t(0o600),
          lockMetadata.st_nlink == 1 else {
        Darwin.close(lockFD)
        return RecordingStartGateLease(state: .unsafe)
    }
    if flock(lockFD, LOCK_EX | LOCK_NB) != 0 {
        let failure = errno
        Darwin.close(lockFD)
        return RecordingStartGateLease(
            state: failure == EWOULDBLOCK || failure == EAGAIN ? .busy : .unsafe
        )
    }
    return RecordingStartGateLease(state: .available, fd: lockFD)
}

class SocketServer {
    let recorder: AudioRecorder
    var sock: Int32 = -1
    private(set) var ownsSocketPath = false
    private var singletonLockFD: Int32 = -1
    /// Hooks the daemon uses to start/stop ScreenCaptureKit + microphone capture only
    /// while a recording is in flight, so the macOS menu-bar recording indicator
    /// reflects reality. AppDelegate wires these to the CaptureBackend / MicCapture.
    var onRecordingStart: (() -> Void)?
    var onRecordingStop: (() -> Void)?
    /// Synchronously (re-)arm ONLY the system-audio backend, refreshing SYS_READY /
    /// SYS_ERROR before the "start" readiness gate is evaluated. Needed because a
    /// prior sys-disabled (voicemail / mic-only) recording leaves SYS_READY == false;
    /// without re-arming, the gate would read that stale flag and bail with
    /// sys_capture_not_ready even though the tap could be brought up cleanly.
    /// AppDelegate wires this to CaptureBackend.startCapture(). Mic + the (now
    /// idempotent) sys start still run in onRecordingStart after the reply.
    var rearmSysCapture: (() -> Void)?
    var configureMicDevice: ((String?) -> Void)?
    var listAudioDevices: (() -> [String: Any])?

    // Read requests off the accept thread, then route control actions through a
    // serial queue so recorder mutations stay one-at-a-time. Window scans are
    // intentionally isolated below because macOS Accessibility calls can block
    // for long periods and must not starve status/stop requests during a
    // recording.
    private let requestQueue = DispatchQueue(label: "yulu.audio-daemon.ipc.read", attributes: .concurrent)
    private let ipcQueue = DispatchQueue(label: "yulu.audio-daemon.ipc.control")
    private let windowScanQueue = DispatchQueue(label: "yulu.audio-daemon.window-scan")
    private let windowScanLock = NSLock()
    private var windowScanInFlight = false

    // Cap individual request payloads so a runaway/malicious client cannot
    // grow the read buffer without bound. Real requests are <200 bytes.
    private let maxRequestBytes = 64 * 1024

    init(_ r: AudioRecorder) { recorder = r }

    func stop() {
        if sock >= 0 { close(sock); sock = -1 }
        if ownsSocketPath {
            try? FileManager.default.removeItem(at: SOCKET_PATH)
            ownsSocketPath = false
        }
        if singletonLockFD >= 0 {
            close(singletonLockFD)
            singletonLockFD = -1
        }
    }

    func start() -> Bool {
        guard let lockFD = acquireExclusiveFileLock(at: SOCKET_LOCK_PATH) else {
            log("Socket: another audio daemon holds the process lock")
            return false
        }
        singletonLockFD = lockFD
        if unixSocketIsReachable(at: SOCKET_PATH) {
            log("Socket: another audio daemon is already active")
            stop()
            return false
        }
        try? FileManager.default.removeItem(at: SOCKET_PATH)
        sock = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
        guard sock >= 0 else { log("Socket: create failed"); stop(); return false }
        var addr = sockaddr_un()
        addr.sun_family = sa_family_t(AF_UNIX)
        _ = SOCKET_PATH.path.withCString { strncpy(&addr.sun_path.0, $0, min(SOCKET_PATH.path.utf8.count, 103)) }
        let ok = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { Darwin.bind(sock, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
        }
        guard ok == 0 else { log("Socket: bind failed errno=\(errno)"); stop(); return false }
        ownsSocketPath = true
        // status_agent polls at 1Hz, voicemail.cli polls during recording, and
        // shell scripts ping ad-hoc — a backlog of 5 is trivial to overrun if
        // any handler stalls. 64 absorbs realistic bursts without queueing.
        guard Darwin.listen(sock, 64) == 0 else {
            log("Socket: listen failed errno=\(errno)")
            stop()
            return false
        }
        chmod(SOCKET_PATH.path, 0o600)
        log("Socket ready")
        DispatchQueue.global(qos: .background).async { [weak self] in
            guard let self = self else { return }
            while self.sock >= 0 {
                let c = Darwin.accept(self.sock, nil, nil)
                if c >= 0 {
                    self.prepareClient(c)
                    self.requestQueue.async { [weak self] in
                        guard let self = self else { close(c); return }
                        self.dispatchClient(c)
                    }
                } else if errno == EINTR {
                    continue
                } else {
                    log("Socket: accept failed errno=\(errno)")
                    usleep(200_000)
                }
            }
        }
        return true
    }

    /// Per-accepted-fd hardening:
    ///   * SO_RCVTIMEO / SO_SNDTIMEO bound each read/write so a half-dead
    ///     client cannot tie up the IPC queue indefinitely.
    ///   * SO_NOSIGPIPE keeps `write` to a peer that already disconnected
    ///     from raising SIGPIPE and killing the daemon — the documented
    ///     hazard around the `start` action's late hook callback.
    private func prepareClient(_ c: Int32) {
        var tv = timeval(tv_sec: 5, tv_usec: 0)
        _ = setsockopt(c, SOL_SOCKET, SO_RCVTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        _ = setsockopt(c, SOL_SOCKET, SO_SNDTIMEO, &tv, socklen_t(MemoryLayout<timeval>.size))
        var on: Int32 = 1
        _ = setsockopt(c, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
    }

    private func dispatchClient(_ c: Int32) {
        guard let request = readRequest(c) else {
            close(c)
            return
        }
        if request.action == "windows" {
            handleWindows(c)
            return
        }
        ipcQueue.async { [weak self] in
            defer { close(c) }
            self?.handleParsed(c, action: request.action, json: request.json)
        }
    }

    private func readRequest(_ c: Int32) -> (action: String, json: [String: Any])? {
        // Framing: every in-tree client (Python record_audio /
        // meeting_daemon / voicemail.recorder, Swift status_agent's
        // DaemonClient since #20) writes the request then `shutdown(SHUT_WR)`
        // — read-until-EOF works for everyone. SO_RCVTIMEO (set in
        // prepareClient) bounds the wait at 5s for a misbehaving client.
        //
        // A newline-framing alternative was attempted in an earlier
        // revision of this commit but proved unreliable in practice
        // (`buf.prefix(n).contains(0x0A)` didn't break the loop against
        // the live socket — likely a `&buf` → C `read()` storage-sync
        // issue worth a dedicated debugging pass) and is no longer
        // needed now that the Swift client matches the Python framing.
        var data = Data()
        var buf = [UInt8](repeating: 0, count: 4096)
        while data.count < maxRequestBytes {
            let n = read(c, &buf, buf.count)
            if n <= 0 { break }
            data.append(buf, count: n)
        }
        guard let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
              let action = json["action"] as? String else { send(c, ["error":"invalid"]); return nil }
        return (action: action, json: json)
    }

    private func handleWindows(_ c: Int32) {
        windowScanLock.lock()
        if windowScanInFlight {
            windowScanLock.unlock()
            send(c, ["windows": [], "busy": true, "warning": "window_scan_busy"])
            close(c)
            return
        }
        windowScanInFlight = true
        windowScanLock.unlock()

        windowScanQueue.async { [weak self] in
            guard let self = self else { close(c); return }
            defer {
                self.finishWindowScan()
                close(c)
            }
            self.send(c, self.scanWindows())
        }
    }

    private func finishWindowScan() {
        windowScanLock.lock()
        windowScanInFlight = false
        windowScanLock.unlock()
    }

    private func handleParsed(_ c: Int32, action: String, json: [String: Any]) {
        var resp: [String: Any]
        switch action {
        case "start":
            let startGate = acquireRecordingStartGate()
            guard startGate.state == .available else {
                resp = [
                    "error": startGate.state == .busy
                        ? "application_transaction_in_progress"
                        : "application_transaction_lock_unsafe"
                ]
                send(c, resp)
                return
            }
            defer { startGate.release() }
            // Reset SYS_DISABLED per-request so each "start" reflects the caller's intent
            // cleanly (a sys-disabled recording followed by a normal one must NOT inherit
            // the previous flag).
            SYS_DISABLED = (json["sys_disabled"] as? Bool) ?? false
            // Per-request silence threshold: voicemail uses ~3s, meetings use the default.
            // Omitting the field MUST reset to DEFAULT_SILENCE_SEC so a previous short
            // threshold does not leak into the next recording.
            let silenceSeconds: TimeInterval
            if let s = json["silence_seconds"] as? Int, s > 0 {
                silenceSeconds = Double(s)
            } else if let s = json["silence_seconds"] as? Double, s > 0 {
                silenceSeconds = s
            } else {
                silenceSeconds = DEFAULT_SILENCE_SEC
            }
            let silenceThreshold: Float
            if let t = json["silence_threshold"] as? NSNumber {
                let value = t.floatValue
                silenceThreshold = (value >= 0 && value <= 1) ? value : DEFAULT_SILENCE_THRESHOLD
            } else {
                silenceThreshold = DEFAULT_SILENCE_THRESHOLD
            }
            if let uid = json["mic_device"] as? String {
                let trimmed = uid.trimmingCharacters(in: .whitespacesAndNewlines)
                configureMicDevice?(trimmed.isEmpty ? nil : trimmed)
            } else {
                configureMicDevice?(nil)
            }
            // Per-request output directory: voicemails land in ~/yulu/voicemails,
            // meetings use the default RECORDING_DIR. Omitting the field resets
            // to RECORDING_DIR so a previous voicemail does not leak into the
            // next meeting recording.
            let outputDir: URL
            if let dir = json["output_dir"] as? String, !dir.isEmpty {
                guard let safeOutputDir = safeRecordingSubdirectory(dir) else {
                    resp = ["error":"unsafe_output_dir"]
                    send(c, resp)
                    return
                }
                outputDir = safeOutputDir
            } else {
                outputDir = RECORDING_DIR
            }
            // Echo cancellation is on unless the request turns it off
            // (audio.echo_cancellation); omitting the field resets to on.
            let echoCancellation = (json["echo_cancellation"] as? Bool) ?? true
            recorder.configure(
                silenceSeconds: silenceSeconds,
                silenceThreshold: silenceThreshold,
                outputDir: outputDir,
                echoCancellation: echoCancellation
            )
            // Start the OS capture sources before creating the WAV/replying. The
            // previous deferred-start design returned "recording" while ProcessTap
            // and AVAudioEngine were still starting, so the first seconds after
            // a user pressed record could be missing from the file.
            onRecordingStart?()
            if !SYS_READY && !SYS_DISABLED {
                onRecordingStop?()
                resp = ["error":"sys_capture_not_ready", "sysReady": SYS_READY, "sysError": SYS_ERROR, "micReady": MIC_READY, "micError": MIC_ERROR]
            } else if !MIC_READY {
                onRecordingStop?()
                resp = ["error":"mic_capture_not_ready", "sysReady": SYS_READY, "sysError": SYS_ERROR, "micReady": MIC_READY, "micError": MIC_ERROR]
            } else if let p = recorder.start(title: json["title"] as? String ?? "meeting") {
                resp = ["status":"recording", "file":p]
            }
            else {
                onRecordingStop?()
                resp = ["error":"start_failed"]
            }
        case "stop":
            let wasRecording = recorder.isRecording
            let (p, d) = recorder.stop()
            // Only tear down capture if we actually started it. A spurious "stop"
            // (e.g. client retry after a start_failed) would otherwise log a fake
            // "Sys capture idle" / "Mic idle" while neither was running.
            if wasRecording { onRecordingStop?() }
            resp = ["status":"stopped", "file": p ?? "", "duration": d]
        case "status":
            resp = recorder.recordingStatus
            resp.merge(["micLevel": recorder.micLevel, "systemLevel": recorder.systemLevel, "sysReady": SYS_READY, "sysError": SYS_ERROR, "micReady": MIC_READY, "micError": MIC_ERROR, "meetingMicState": recorder.meetingMicState.rawValue, "serviceOwner": SERVICE_OWNER, "pid": ProcessInfo.processInfo.processIdentifier, "productVersion": PRODUCT_VERSION, "bundleVersion": BUNDLE_VERSION, "captureIPCVersion": CAPTURE_IPC_VERSION]) { _, new in new }
            resp["sysPermission"] = SYS_ACCESS.status
            resp["sysDisabled"] = SYS_DISABLED
        case "audio_devices":
            resp = listAudioDevices?() ?? ["error": "coreaudio_device_provider_unavailable"]
        case "quit": resp = ["status":"bye"]; send(c, resp)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { NSApp.terminate(nil) }; return
        default: resp = ["error":"unknown: \(action)"]
        }
        send(c, resp)
    }

    private func send(_ c: Int32, _ d: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: d) else { return }
        data.withUnsafeBytes { if let b = $0.baseAddress { _ = write(c, b, data.count) } }
    }

    func scanWindows() -> [String: Any] {
        let workspace = NSWorkspace.shared
        var results: [[String: String]] = []
        let apps = workspace.runningApplications
        for app in apps where app.activationPolicy == .regular {
            let appElem = AXUIElementCreateApplication(app.processIdentifier)
            var winList: CFTypeRef?
            guard AXUIElementCopyAttributeValue(appElem, kAXWindowsAttribute as CFString, &winList) == .success,
                  let wins = winList as? [AXUIElement] else { continue }
            for w in wins {
                var title: CFTypeRef?
                AXUIElementCopyAttributeValue(w, kAXTitleAttribute as CFString, &title)
                if let t = title as? String, !t.isEmpty {
                    results.append(["app": app.localizedName ?? "", "title": t])
                }
            }
        }
        return ["windows": results]
    }
}

// ─── App Delegate ──────────────────────────────────────

class AppDelegate: NSObject, NSApplicationDelegate {
    var recorder: AudioRecorder?
    var micCapture: MicCapture?
    var audioCapture: CaptureBackend?   // D-02 seam: SCK arm now, tap arm (02-04) drops in here
    var meetingMuteMonitor: MeetingMuteMonitor?
    var socketServer: SocketServer?

    func applicationDidFinishLaunching(_ n: Notification) {
        for directory in [DURABLE_DATA_DIR, IPC_DIR, LOGS_DIR, RECORDING_DIR] {
            try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        }
        if !FileManager.default.fileExists(atPath: LOG_PATH.path) {
            FileManager.default.createFile(atPath: LOG_PATH.path, contents: nil)
        }
        logFile = try? FileHandle(forWritingTo: LOG_PATH)
        _ = try? logFile?.seekToEnd()
        log("🎧 Audio Daemon (pid=\(ProcessInfo.processInfo.processIdentifier))")

        let rec = AudioRecorder(); recorder = rec
        let muteMonitor = MeetingMuteMonitor(recorder: rec); meetingMuteMonitor = muteMonitor
        rec.onStopRequest = { [weak self] in
            guard let self = self else { return }
            if !SYS_DISABLED && launchMeetingSilencePrompt() {
                return
            }
            let wasRecording = self.recorder?.isRecording ?? false
            _ = self.recorder?.stop()
            if wasRecording {
                self.meetingMuteMonitor?.stop()
                self.audioCapture?.stopCapture()
                self.micCapture?.stop()
            }
        }

        // Probe TCC permissions on launch (each probe opens its underlying capture
        // briefly, then tears it down) so SYS_READY / MIC_READY are accurate without
        // leaving the macOS menu-bar "recording" indicator on while the daemon is idle.
        if #available(macOS 12.3, *) {
            // ── Capture-backend arm selection (PLAT-02 / D-01 / D-03) ──────
            // On macOS 14.4+ use the Core Audio process tap (ProcessTapBackend):
            // it requests the narrower "System Audio Recording Only" TCC scope,
            // so 14.4+ users escape the recurring ScreenCaptureKit re-permission
            // nag (success criterion 3). On 13–14.3 fall back to the
            // ScreenCaptureKit arm. The macOS FLOOR stays 13+ — 14.4 gates ONLY
            // the new tap arm, it does NOT raise the minimum OS (D-01). Do NOT
            // lower this gate to 14.2: the tap symbols exist at 14.2 but the
            // runtime is only reliable at 14.4 (02-RESEARCH.md:459-462).
            let ac: CaptureBackend
            if #available(macOS 14.4, *) {
                ac = ProcessTapBackend(recorder: rec)
            } else {
                ac = ScreenCaptureKitBackend(recorder: rec)
            }
            audioCapture = ac
            DispatchQueue.main.asyncAfter(deadline: .now() + 1) { ac.probePermission() }
        }
        let mic = MicCapture(recorder: rec); micCapture = mic
        DispatchQueue.main.asyncAfter(deadline: .now() + 2) { mic.probePermission() }

        let ss = SocketServer(rec); socketServer = ss
        // Wire the socket "start"/"stop" actions to the actual capture lifecycle.
        // The daemon is idle (no SCStream, no mic engine) until a recording begins.
        ss.onRecordingStart = { [weak self] in
            self?.audioCapture?.startCapture()
            self?.micCapture?.start()
            if !SYS_DISABLED { self?.meetingMuteMonitor?.start() }
        }
        // Pre-gate sys re-arm (self-heal): refresh SYS_READY/SYS_ERROR with a real
        // arm attempt before the "start" readiness gate, so a stale false left by a
        // prior voicemail can't suppress a meeting recording. Idempotent with the
        // sys start in onRecordingStart above.
        ss.rearmSysCapture = { [weak self] in
            self?.audioCapture?.startCapture()
        }
        ss.configureMicDevice = { [weak self] uid in
            self?.micCapture?.selectedDeviceUID = uid
        }
        ss.listAudioDevices = { MicCapture.availableDevices() }
        ss.onRecordingStop = { [weak self] in
            self?.meetingMuteMonitor?.stop()
            self?.audioCapture?.stopCapture()
            self?.micCapture?.stop()
        }
        guard ss.start() else {
            log("Another audio daemon owns the socket; exiting")
            NSApp.terminate(nil)
            return
        }
        try? "\(ProcessInfo.processInfo.processIdentifier)".write(to: PID_PATH, atomically: true, encoding: .utf8)
        if let title = interruptedRecordingTitle() {
            let startGate = acquireRecordingStartGate()
            if startGate.state == .available, let p = rec.start(title: title) {
                log("⚠️ Resuming interrupted recording: \(p)")
                ss.onRecordingStart?()
            } else if startGate.state != .available {
                log("Interrupted recording resume deferred by application transaction")
            }
            startGate.release()
        }
        log("Ready")
    }

    func applicationWillTerminate(_ n: Notification) {
        let ownedSocket = socketServer?.ownsSocketPath ?? false
        recorder?.stop(); socketServer?.stop(); meetingMuteMonitor?.stop(); audioCapture?.stopCapture(); micCapture?.stop()
        if ownedSocket { try? FileManager.default.removeItem(at: PID_PATH) }
        try? logFile?.close()
    }
}

// ─── 入口 ──────────────────────────────────────────────

if CommandLine.arguments.count == 3,
   CommandLine.arguments[1] == "--inspect-recording-start-gate" {
    let gate = acquireRecordingStartGate(
        cacheRoot: URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
    )
    let state = gate.state.rawValue
    gate.release()
    let encoded = try! JSONSerialization.data(
        withJSONObject: ["state": state],
        options: [.sortedKeys]
    )
    FileHandle.standardOutput.write(encoded + Data("\n".utf8))
    exit(0)
}

if CommandLine.arguments.contains("--path-contract-self-test") {
    let manager = FileManager.default
    let testParent = manager.fileExists(atPath: "/private/tmp")
        ? URL(fileURLWithPath: "/private/tmp", isDirectory: true)
        : manager.temporaryDirectory.resolvingSymlinksInPath()
    let testRoot = testParent
        .appendingPathComponent("yulu-audio-path-contract-\(UUID().uuidString)", isDirectory: true)
    let approved = testRoot.appendingPathComponent("approved", isDirectory: true)
    let movedApproved = testRoot.appendingPathComponent("moved-approved", isDirectory: true)
    let external = testRoot.appendingPathComponent("external", isDirectory: true)
    try! manager.createDirectory(at: approved, withIntermediateDirectories: true)
    try! manager.createDirectory(at: external, withIntermediateDirectories: true)
    let cachedApprovedPath = canonicalDirectory(approved.path)!
    guard let initialAnchor = AnchoredRecordingDirectory(
        root: cachedApprovedPath,
        target: cachedApprovedPath
    ), let initialWriter = WavWriter(directory: initialAnchor, filename: "initial.wav") else {
        fputs("path-contract self-test could not anchor approved root: \(cachedApprovedPath.path)\n", stderr)
        try? manager.removeItem(at: testRoot)
        exit(1)
    }
    initialWriter.finalize()
    try! manager.moveItem(at: approved, to: movedApproved)
    try! manager.createSymbolicLink(at: approved, withDestinationURL: external)

    if let redirected = AnchoredRecordingDirectory(
        root: cachedApprovedPath,
        target: cachedApprovedPath
    ) {
        _ = WavWriter(directory: redirected, filename: "redirected.wav")
    }
    if manager.fileExists(atPath: external.appendingPathComponent("redirected.wav").path) {
        fputs("root swap unexpectedly created external audio\n", stderr)
        try? manager.removeItem(at: testRoot)
        exit(1)
    }
    try? manager.removeItem(at: testRoot)
    print("path-contract-self-test passed")
    exit(0)
}

if CommandLine.arguments.contains("--self-test") {
    // Not `assert`, which an optimized build compiles out.
    func selfCheck(_ condition: @autoclosure () -> Bool, line: UInt = #line) {
        if !condition() {
            fputs("audio_daemon self-test failed at line \(line)\n", stderr)
            exit(1)
        }
    }
    let socketTestRoot = FileManager.default.fileExists(atPath: "/private/tmp")
        ? URL(fileURLWithPath: "/private/tmp", isDirectory: true)
        : FileManager.default.temporaryDirectory
    let socketTestDirectory = socketTestRoot
        .appendingPathComponent("yulu-audio-daemon-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(at: socketTestDirectory, withIntermediateDirectories: true)
    let socketTestPath = socketTestDirectory.appendingPathComponent("daemon.sock")
    let socketTestFD = Darwin.socket(AF_UNIX, SOCK_STREAM, 0)
    selfCheck(socketTestFD >= 0)
    var socketTestAddress = sockaddr_un()
    socketTestAddress.sun_family = sa_family_t(AF_UNIX)
    _ = socketTestPath.path.withCString {
        strncpy(&socketTestAddress.sun_path.0, $0, min(socketTestPath.path.utf8.count, 103))
    }
    let socketTestBind = withUnsafePointer(to: &socketTestAddress) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            Darwin.bind(socketTestFD, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    selfCheck(socketTestBind == 0)
    selfCheck(Darwin.listen(socketTestFD, 1) == 0)
    selfCheck(unixSocketIsReachable(at: socketTestPath))
    selfCheck(FileManager.default.fileExists(atPath: socketTestPath.path))
    close(socketTestFD)

    let lockTestPath = socketTestDirectory.appendingPathComponent("daemon.lock")
    let firstLockFD = acquireExclusiveFileLock(at: lockTestPath)
    selfCheck(firstLockFD != nil)
    selfCheck(acquireExclusiveFileLock(at: lockTestPath) == nil)
    close(firstLockFD!)
    let secondLockFD = acquireExclusiveFileLock(at: lockTestPath)
    selfCheck(secondLockFD != nil)
    close(secondLockFD!)
    try? FileManager.default.removeItem(at: socketTestDirectory)

    selfCheck(MeetingMuteClassifier.classifyControlLabel("Unmute My Audio") == .muted)
    selfCheck(MeetingMuteClassifier.classifyControlLabel("开启麦克风 (⌘D)") == .muted)
    selfCheck(MeetingMuteClassifier.classifyControlLabel("Mute") == .unmuted)
    selfCheck(MeetingMuteClassifier.classifyControlLabel("关闭麦克风 (⌘D)") == .unmuted)
    selfCheck(MeetingMuteClassifier.classifyControlLabel("Ask to Unmute") == nil)
    selfCheck(MeetingMuteClassifier.isSupportedMeetingWindow(
        appName: "Google Chrome",
        bundleID: "com.google.Chrome",
        title: "Meet - abc-defg-hij"
    ))
    selfCheck(!MeetingMuteClassifier.isSupportedMeetingWindow(
        appName: "Google Chrome",
        bundleID: "com.google.Chrome",
        title: "Gmail"
    ))
    selfCheck(micSamplesForRecording([0.5], gain: 1, meetingState: .muted) == [0])
    selfCheck(micSamplesForRecording([0.5], gain: 1, meetingState: .unknown)[0] > 0)

    var recovery = ZeroBufferRecoveryPolicy(threshold: 3, maxAttempts: 2)
    selfCheck(!recovery.observe(allZero: true, running: true, rebuilding: false))
    selfCheck(!recovery.observe(allZero: true, running: true, rebuilding: false))
    selfCheck(recovery.observe(allZero: true, running: true, rebuilding: false))
    recovery.commitRecoveryAttempt()
    let firstEpisode = recovery.episode
    selfCheck(!recovery.observe(allZero: true, running: true, rebuilding: false))
    selfCheck(!recovery.observe(allZero: false, running: true, rebuilding: false))
    selfCheck(recovery.episode != firstEpisode)
    selfCheck(!recovery.observe(allZero: true, running: true, rebuilding: false))
    selfCheck(!recovery.observe(allZero: true, running: true, rebuilding: false))
    selfCheck(recovery.observe(allZero: true, running: true, rebuilding: false))
    recovery.commitRecoveryAttempt()
    selfCheck(!recovery.observe(allZero: false, running: true, rebuilding: false))
    selfCheck(!recovery.observe(allZero: true, running: true, rebuilding: false))
    selfCheck(!recovery.observe(allZero: true, running: true, rebuilding: false))
    selfCheck(!recovery.observe(allZero: true, running: true, rebuilding: false))
    recovery.resetForRecording()
    selfCheck(!recovery.observe(allZero: true, running: true, rebuilding: false))
    selfCheck(!recovery.observe(allZero: true, running: true, rebuilding: false))
    selfCheck(recovery.observe(allZero: true, running: true, rebuilding: false))

    let recorder = AudioRecorder()
    // Exercise the real mic-only start path without opening hardware or asking
    // for permissions. Both supported backends must preserve the last check.
    selfCheck(SYS_ACCESS.status == "unknown")
    var permissionBackends: [CaptureBackend] = [ScreenCaptureKitBackend(recorder: recorder)]
    if #available(macOS 14.4, *) {
        permissionBackends.append(ProcessTapBackend(recorder: recorder))
    }
    SYS_DISABLED = true
    for backend in permissionBackends {
        recordSystemAudioCheck(succeeded: true)
        backend.startCapture()
        selfCheck(!SYS_READY && SYS_ACCESS.status == "granted")
        backend.stopCapture()
        selfCheck(SYS_ACCESS.status == "granted")
        recordSystemAudioCheck(succeeded: false, error: "test device unavailable")
        backend.startCapture()
        selfCheck(!SYS_READY && SYS_ACCESS.status == "check_failed")
        recordSystemAudioCheck(succeeded: true)
        selfCheck(SYS_READY && SYS_ACCESS.status == "granted" && SYS_ERROR.isEmpty)
    }
    SYS_DISABLED = false
    recorder._selfTestSetSilenceState(
        recording: true,
        micLast: Date(timeIntervalSinceNow: -2),
        sysLast: Date(timeIntervalSinceNow: -2),
        silenceSeconds: 1
    )
    selfCheck(recorder.silenceExpired())
    recorder._selfTestSetSilenceState(
        recording: true,
        micLast: Date(),
        sysLast: Date(timeIntervalSinceNow: -2),
        silenceSeconds: 1
    )
    selfCheck(!recorder.silenceExpired())
    // The caption envelope includes system audio, while a muted mic stays quiet.
    selfCheck(recorder.micLevel == 0 && recorder.systemLevel == 0)
    recorder.onSysAudio([3_276, -3_276])
    selfCheck(recorder.systemLevel > 0.09 && recorder.micLevel == 0)
    recorder.updateMeetingMicState(.muted)
    recorder.onMicAudio([0.5, -0.5])
    selfCheck(recorder.micLevel == 0)
    Thread.sleep(forTimeInterval: 0.55)
    selfCheck(recorder.systemLevel == 0) // A disconnected/stalled source must not stick.

    // The capture timeline keeps L=mic and R=sys in step by capture time: the
    // system channel starts 50 ms after the microphone here and must land
    // 2400 frames into the file, not at its start.
    let stepTimeline = CaptureTimeline(startTime: 10, dualSource: true, echoCancellation: false, micGain: 1)
    stepTimeline.pushMic([Float](repeating: 0.5, count: 4800), sampleRate: 48000, hostTime: 10.0, now: 10.1, muted: false)
    stepTimeline.pushSystem([Float](repeating: 1000, count: 4800), sampleRate: 48000, hostTime: 10.05, now: 10.15)
    let stepFrames = stepTimeline.drain(final: true)
    selfCheck(stepFrames.count >= 2 * 7000)
    selfCheck(stepFrames[2 * 1000] == 16383 && stepFrames[2 * 1000 + 1] == 0)
    selfCheck(stepFrames[2 * 3000] == 16383 && stepFrames[2 * 3000 + 1] == 1000)
    selfCheck(stepFrames[2 * 6000] == 0 && stepFrames[2 * 6000 + 1] == 1000)
    print("audio_daemon self-test ok")
    exit(0)
}

let app = NSApplication.shared
Darwin.signal(SIGPIPE, SIG_IGN)
let delegate = AppDelegate()
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
