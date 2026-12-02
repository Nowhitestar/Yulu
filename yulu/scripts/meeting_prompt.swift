import Cocoa

let HOME_DIR = FileManager.default.homeDirectoryForCurrentUser.path

func environmentDirectory(_ name: String, fallback: String) -> String {
    guard let raw = ProcessInfo.processInfo.environment[name],
          raw.hasPrefix("/"),
          !raw.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
        return fallback
    }
    return (raw as NSString).standardizingPath
}

let DURABLE_DATA_DIR = environmentDirectory(
    "YULU_APPLICATION_SUPPORT_DIR",
    fallback: "\(HOME_DIR)/Library/Application Support/Yulu"
)
let LEGACY_READ_ONLY_DATA_DIR = environmentDirectory(
    "YULU_LEGACY_READ_ONLY_DATA_DIR",
    fallback: "\(HOME_DIR)/.config/yulu"
)
let CONFIG_READ_PATHS = [
    "\(DURABLE_DATA_DIR)/config.json",
    "\(LEGACY_READ_ONLY_DATA_DIR)/config.json",
]

func configData() -> Data? {
    for path in CONFIG_READ_PATHS {
        if let data = FileManager.default.contents(atPath: path) { return data }
    }
    return nil
}

enum AppLanguage: String {
    case zh, en
}

func readAppLanguage() -> AppLanguage {
    guard let data = configData(),
          let raw = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let ui = raw["ui"] as? [String: Any],
          let value = ui["language"] as? String,
          let language = AppLanguage(rawValue: value) else { return .zh }
    return language
}

let activeAppLanguage = readAppLanguage()

func L(_ zh: String, _ en: String) -> String {
    activeAppLanguage == .zh ? zh : en
}


/// Native confirmation layout adapts to long titles, appearance and text size.
/// The helper only returns a choice; the capture controller owns the action.
struct MeetingPrompt {
    let title: String
    let link: String
    let primaryAction: String
    let stopping: Bool
    /// Why a stop question is asked: "scheduled" (default), "silence" or
    /// "window_closed"; `app` names the meeting app whose window closed.
    var reason: String = "scheduled"
    var app: String = ""

    /// Yulu noticed the meeting may be over, rather than reaching a set time.
    var detectedEnd: Bool { stopping && (reason == "silence" || reason == "window_closed") }

    var heading: String {
        if !stopping { return L("开始录音？", "Start recording?") }
        return detectedEnd
            ? L("会议可能已经结束，要停止录音吗？", "The meeting may have ended. Stop recording?")
            : L("会议结束了吗？", "Has the meeting ended?")
    }
    var detail: String {
        let clean = title.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }.joined(separator: " ")
        let subject = clean.isEmpty ? L("未命名会议", "Untitled meeting") : String(clean.prefix(240)) + (clean.count > 240 ? "…" : "")
        guard stopping else { return subject }
        let appName = app.trimmingCharacters(in: .whitespacesAndNewlines)
        let why: String
        switch reason {
        case "window_closed":
            why = appName.isEmpty
                ? L("会议窗口已经关闭，也听不到对方的声音了。录音仍在继续。",
                    "The meeting window has closed and the other side has gone quiet. Recording is still running.")
                : L("\(appName) 的会议窗口已经关闭，也听不到对方的声音了。录音仍在继续。",
                    "The \(appName) meeting window has closed and the other side has gone quiet. Recording is still running.")
        case "silence":
            why = L("已经有一段时间听不到任何声音了。录音仍在继续。",
                    "There has been no sound for a while. Recording is still running.")
        default:
            why = L("已到预计结束时间，录音仍在继续。", "The scheduled end time has passed. Recording is still running.")
        }
        return subject + "\n" + why
    }
    var defaultTitle: String { stopping ? L("继续录音", "Keep recording") : L("开始录音", "Start recording") }
    var otherTitle: String { stopping ? L("停止录音", "Stop recording") : L("暂不录音", "Not now") }
    var canJoin: Bool { !stopping && !link.isEmpty }

    func choice(confirmed: Bool, join: Bool) -> String {
        if stopping { return confirmed ? "continue" : "stop" }
        return confirmed ? (canJoin && join ? "record_join" : "record") : "ignore"
    }
}

func promptIcon() -> NSImage? {
    var directory = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL.deletingLastPathComponent()
    for _ in 0..<6 {
        for relative in ["Yulu.icns", "Resources/Yulu.icns", "Contents/Resources/Yulu.icns", "assets/Yulu.icns"] {
            if let icon = NSImage(contentsOf: directory.appendingPathComponent(relative)) { return icon }
        }
        directory.deleteLastPathComponent()
    }
    return NSImage(systemSymbolName: "waveform", accessibilityDescription: "Yulu")
}

final class PromptApp: NSObject, NSApplicationDelegate {
    let prompt: MeetingPrompt
    let timeout: TimeInterval?
    var timer: Timer?
    var timedOut = false

    init(prompt: MeetingPrompt, timeout: TimeInterval?) { self.prompt = prompt; self.timeout = timeout }

    func applicationDidFinishLaunching(_ notification: Notification) {
        let alert = NSAlert()
        alert.messageText = prompt.heading
        alert.informativeText = prompt.detail
        alert.alertStyle = .informational
        alert.icon = promptIcon()
        NSApp.applicationIconImage = alert.icon
        alert.addButton(withTitle: prompt.defaultTitle).keyEquivalent = "\r"
        alert.addButton(withTitle: prompt.otherTitle).keyEquivalent = prompt.stopping ? "" : "\u{1b}"
        // Escape must keep capture running in a stop confirmation.
        let escapeMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if self?.prompt.stopping == true && event.keyCode == 53 {
                NSApp.abortModal()
                return nil
            }
            return event
        }
        defer { if let escapeMonitor { NSEvent.removeMonitor(escapeMonitor) } }
        if prompt.canJoin {
            alert.showsSuppressionButton = true
            alert.suppressionButton?.title = L("同时加入会议", "Also join the meeting")
            alert.suppressionButton?.state = prompt.primaryAction == "record_join" ? .on : .off
        }
        if let timeout, timeout > 0 {
            timer = Timer(timeInterval: timeout, repeats: false) { [weak self] _ in
                self?.timedOut = true
                NSApp.abortModal()
            }
            RunLoop.main.add(timer!, forMode: .modalPanel)
        }
        NSApp.activate(ignoringOtherApps: true)
        let response = alert.runModal()
        timer?.invalidate()
        let join = alert.suppressionButton?.state == .on
        let choice: String
        if timedOut || response == .abort || response == .cancel {
            choice = prompt.stopping ? "continue" : "ignore"
        } else {
            choice = prompt.choice(confirmed: response == .alertFirstButtonReturn, join: join)
        }
        printPayload(["choice": choice, "primary_action": prompt.canJoin && join ? "record_join" : "record"])
        NSApp.terminate(nil)
    }
}

func printPayload(_ payload: [String: String]) {
    let data = try! JSONSerialization.data(withJSONObject: payload)
    print(String(data: data, encoding: .utf8)!)
    fflush(stdout)
}

if CommandLine.arguments.count == 2 && CommandLine.arguments[1] == "--self-test" {
    printPayload(["choice": "record", "primary_action": "record"])
    exit(0)
}
let args = CommandLine.arguments
// After title, link, primary action and mode: an optional timeout in seconds,
// then optional `--reason <scheduled|silence|window_closed>` and `--app <name>`.
var timeoutArgument: TimeInterval?
var stopReason = "scheduled"
var closedApp = ""
var optionIndex = 5
while optionIndex < args.count {
    let option = args[optionIndex]
    if option == "--reason", optionIndex + 1 < args.count {
        stopReason = args[optionIndex + 1]
        optionIndex += 2
    } else if option == "--app", optionIndex + 1 < args.count {
        closedApp = String(args[optionIndex + 1].prefix(80))
        optionIndex += 2
    } else {
        if timeoutArgument == nil { timeoutArgument = TimeInterval(option) }
        optionIndex += 1
    }
}
let prompt = MeetingPrompt(
    title: args.count > 1 ? args[1] : L("未命名会议", "Untitled meeting"),
    link: args.count > 2 ? args[2] : "",
    primaryAction: args.count > 3 ? args[3] : "record",
    stopping: args.count > 4 && args[4] == "stop",
    reason: stopReason,
    app: closedApp
)
let app = NSApplication.shared
let delegate = PromptApp(prompt: prompt, timeout: timeoutArgument)
app.delegate = delegate
app.setActivationPolicy(.accessory)
app.run()
