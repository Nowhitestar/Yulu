#!/usr/bin/env python3
"""
会议检测守护进程：检测常见会议/通话窗口，触发录制询问。

目标：不依赖日历，发现微信语音/视频电话、腾讯会议、Google Meet、飞书/Lark、Zoom 等会议场景。

策略：
- 优先读取 macOS 前台应用/窗口标题（System Events）
- 用窗口标题关键词判定会议状态，避免仅因微信/浏览器常驻而误报
- 检测持续 stable_sec 后才弹窗
- 同一 meeting signature 有 cooldown，避免重复询问
- 已在录制时不弹窗

录制中还会留意会议是否结束：本次录音期间出现过的会议窗口关闭一段时间、
对方也没有声音了，就询问要不要停止录音（只询问，从不自动停止）。
"""

import argparse
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

from application_paths import (
    CONFIG_PATH,
    CONFIG_READ_PATHS,
    DURABLE_DATA_DIR,
    IPC_DIR,
    LEGACY_READ_ONLY_DATA_DIR,
    LOGS_DIR,
)
from state_store import (
    is_recording_active as state_recording_active,
    load_state as load_recording_state,
    recording_info,
)

CONFIG_DIR = DURABLE_DATA_DIR
STATE_PATH = CONFIG_DIR / ".detector_state.json"
RECORDING_STATE_PATH = CONFIG_DIR / ".state.json"
PID_PATH = IPC_DIR / ".detector.pid"
LOG_PATH = LOGS_DIR / "detector.log"
SCRIPT_DIR = Path(__file__).resolve().parent

DEFAULT_CONFIG = {
    "enabled": True,
    # Ask whether to stop when the recorded meeting's window closes.
    "end_prompt": True,
    "end_window_grace_sec": 20,
    "end_quiet_sec": 30,
    "end_prompt_cooldown_sec": 600,
    "interval_sec": 10,
    "stable_sec": 15,
    "prompt_cooldown_sec": 1800,
    "window_keywords": [
        # Zoom
        "Zoom Meeting", "Zoom 会议", "zoom.us", "Zoom Workplace",
        # Tencent Meeting / VooV
        "腾讯会议", "Tencent Meeting", "VooV Meeting", "WeMeet",
        # Google Meet (browser windows)
        "Google Meet", "meet.google.com", "Meet -",
        # Feishu / Lark
        "飞书会议", "Feishu Meeting", "Lark Meeting", "Lark | Meeting", "视频会议",
        # WeChat / WeCom calls
        "微信通话", "微信电话", "语音通话", "视频通话", "Voice Call", "Video Call",
        "WeChat Call", "WeChat Video", "企业微信", "WeCom",
        # Generic browser/app meeting hints
        "正在通话", "正在会议", "加入会议", "会议中", "通话中",
    ],
    "app_name_hints": [
        "zoom.us", "Zoom", "腾讯会议", "TencentMeeting", "VooV", "WeMeet",
        "Feishu", "Lark", "飞书", "WeChat", "微信", "企业微信", "WeCom",
        "Google Chrome", "Arc", "Safari", "Microsoft Edge", "Firefox",
    ],
    "target_app_names": [
        "zoom.us", "Zoom", "腾讯会议", "TencentMeeting", "VooV Meeting", "WeMeet",
        "Feishu", "Lark", "飞书", "WeChat", "微信", "企业微信", "WeCom",
        "Google Chrome", "Arc", "Safari", "Microsoft Edge", "Firefox"
    ],
    "dedicated_meeting_apps": [
        "zoom.us", "Zoom", "腾讯会议", "TencentMeeting", "VooV Meeting", "WeMeet"
    ],
    "ignore_window_keywords": [
        "Calendar", "日历", "Gmail", "Inbox", "Settings", "Preferences",
        "聊天", "通讯录", "朋友圈", "文件传输助手",
        "PolyMeet",
    ],
}


def log(msg):
    ts = datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{ts}] {msg}"
    print(line, flush=True)


AUDIO_DAEMON_SOCKET = IPC_DIR / "audio_daemon.sock"
WINDOW_SCANNER = SCRIPT_DIR / "window_scanner"


def _query_audio_daemon():
    """通过 Yulu 的 socket 获取窗口列表。"""
    if not AUDIO_DAEMON_SOCKET.exists():
        return None
    try:
        import socket
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(3)
        sock.connect(str(AUDIO_DAEMON_SOCKET))
        sock.sendall(b'{"action":"windows"}')
        sock.shutdown(socket.SHUT_WR)
        data = b""
        while True:
            chunk = sock.recv(4096)
            if not chunk: break
            data += chunk
        sock.close()
        resp = json.loads(data.decode())
        return resp.get("windows", [])
    except Exception:
        return None


def _query_capture_status():
    """The capture daemon's status, or None when it cannot be reached."""
    if not AUDIO_DAEMON_SOCKET.exists():
        return None
    try:
        import socket
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(3)
        sock.connect(str(AUDIO_DAEMON_SOCKET))
        sock.sendall(b'{"action":"status"}')
        sock.shutdown(socket.SHUT_WR)
        data = b""
        while True:
            chunk = sock.recv(4096)
            if not chunk:
                break
            data += chunk
        sock.close()
        status = json.loads(data.decode())
        return status if isinstance(status, dict) else None
    except Exception:
        return None


def _system_quiet_seconds(status):
    """How long the other side (system audio) has been quiet, if known."""
    if not status or status.get("recording") is not True:
        return None
    value = status.get("systemQuietSec")
    return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else None


def _has_permission():
    """Quick check: can we read window titles?"""
    # Try Yulu first (merged scanner)
    wins = _query_audio_daemon()
    if wins is not None:
        return True
    # Fallback: standalone window_scanner
    try:
        r = subprocess.run(
            [str(WINDOW_SCANNER)],
            capture_output=True, text=True, timeout=5,
        )
        return r.returncode == 0 and len(r.stdout.strip()) > 0
    except Exception:
        return False


def collect_windows(target_app_names=None):
    """返回 [{app, title}] 或 None。
    优先用 Yulu 的 socket（如运行中），否则用 window_scanner。"""
    windows = _query_audio_daemon()
    if windows is None:
        try:
            r = subprocess.run(
                [str(WINDOW_SCANNER)],
                capture_output=True, text=True, timeout=5,
            )
            if r.returncode != 0:
                return None
            windows = json.loads(r.stdout)
        except Exception:
            return None

    if not windows:
        return []

    target_app_names = target_app_names or DEFAULT_CONFIG["target_app_names"]
    target_patterns = _compile_patterns(target_app_names)

    rows = []
    for w in windows:
        app = w.get("app", "")
        title = w.get("title", "")
        if not app or not title:
            continue
        if not any(p.search(app) for p in target_patterns):
            continue
        rows.append({"app": app.strip(), "title": title.strip()})
    return rows


def load_config():
    path = CONFIG_PATH if CONFIG_PATH.exists() else next(
        (candidate for candidate in CONFIG_READ_PATHS if candidate.exists()), None
    )
    if path is None:
        return DEFAULT_CONFIG.copy()
    try:
        with path.open() as f:
            full = json.load(f)
    except Exception:
        return DEFAULT_CONFIG.copy()
    cfg = DEFAULT_CONFIG.copy()
    cfg.update(full.get("meeting_detection", {}))
    return cfg


def load_state():
    path = STATE_PATH
    if not path.exists():
        legacy = LEGACY_READ_ONLY_DATA_DIR / ".detector_state.json"
        if legacy.exists():
            path = legacy
    if not path.exists():
        return {"prompted": {}}
    try:
        return json.loads(path.read_text())
    except Exception:
        return {"prompted": {}}


def save_state(state):
    CONFIG_DIR.mkdir(parents=True, exist_ok=True)
    STATE_PATH.write_text(json.dumps(state, indent=2, ensure_ascii=False))


def is_recording_active():
    try:
        state = load_recording_state(RECORDING_STATE_PATH)
        if state_recording_active(state):
            return True
    except Exception:
        pass
    return (IPC_DIR / ".recording_pid").exists()


def _osascript(script, timeout=3):
    return subprocess.run(
        ["osascript", "-e", script],
        capture_output=True,
        text=True,
        timeout=timeout,
    )


def collect_visible_apps():
    """无需辅助功能权限的兜底：只能看到可见 app 名，不能看到窗口标题。"""
    result = subprocess.run(["lsappinfo", "visibleProcessList"], capture_output=True, text=True, timeout=5)
    apps = re.findall(r'\-"([^"]+)"', result.stdout)
    return [a.replace("_", " ") for a in apps]


def _compile_patterns(words):
    return [re.compile(re.escape(w), re.I) for w in words if w]


def detect_meeting(cfg):
    """返回检测结果或 None。"""
    window_patterns = _compile_patterns(cfg.get("window_keywords", []))
    ignore_patterns = _compile_patterns(cfg.get("ignore_window_keywords", []))
    app_hints = _compile_patterns(cfg.get("app_name_hints", []))

    windows = collect_windows(cfg.get("target_app_names"))
    if windows is None:
        # 无辅助功能权限时用可见 app 名做简易检测
        try:
            visible_apps = collect_visible_apps()
            # 只检查你的真实会议 app
            dedicated = _compile_patterns(cfg.get("dedicated_meeting_apps", []))
            for app in visible_apps:
                if any(p.search(app) for p in dedicated):
                    return {
                        "active": True,
                        "title": app,
                        "app": app,
                        "window": "",
                        "signature": signature(app, "visible-app"),
                        "fallback": "visible_app",
                    }
            # 也用窗口关键词匹配 visible app 名（仅当 app 名包含会议词汇才触发）
            for app in visible_apps:
                if any(p.search(app) for p in ignore_patterns):
                    continue
                if any(p.search(app) for p in window_patterns):
                    return {
                        "active": True,
                        "title": app,
                        "app": app,
                        "window": "",
                        "signature": signature(app, "visible-keyword"),
                        "fallback": "visible_keyword",
                    }
        except Exception:
            pass
        return {
            "active": False,
            "permission_hint": "系统设置 → 隐私与安全性 → 辅助功能，添加 Python.app（/opt/homebrew/Cellar/python@3.14/.../Python.app）以获取完整窗口标题检测。",
        }

    matches = []
    for w in windows:
        haystack = f"{w['app']} {w['title']}"
        if any(p.search(haystack) for p in ignore_patterns):
            continue
        app_interesting = any(p.search(w["app"]) for p in app_hints)
        title_match = any(p.search(w["title"]) or p.search(haystack) for p in window_patterns)
        if title_match and app_interesting:
            matches.append(w)

    if matches:
        best = sorted(matches, key=lambda x: len(x.get("title", "")), reverse=True)[0]
        title = best.get("title") or best.get("app") or "检测到会议"
        return {
            "active": True,
            "title": normalize_title(title),
            "app": best.get("app", ""),
            "window": best.get("title", ""),
            "signature": signature(best.get("app", ""), title),
            "matches": matches[:5],
        }

    return {"active": False, "windows": windows[:10]}


# macOS 14+ 会把动态状态短语塞进浏览器窗口标题末尾（"麦克风正在录音"、
# "内存用量高 - 811 MB" 等），还带 "- Google Chrome - <profile>" 尾巴。这些
# 每隔几秒就变，导致 signature 漂移、detector 永远凑不满 stable_sec、
# `🔔 提醒录制` 不触发。剥掉它们让同一会议产生稳定 signature。
_SYSTEM_STATUS_PATTERNS = [
    re.compile(r"\s*[-–—]\s*摄像头正在录像且麦克风正在录音"),
    re.compile(r"\s*[-–—]\s*麦克风正在录音"),
    re.compile(r"\s*[-–—]\s*摄像头正在录像"),
    re.compile(r"\s*[-–—]\s*已分享桌面内容"),
    re.compile(r"\s*[-–—]\s*正在共享屏幕"),
    re.compile(r"\s*[-–—]\s*内存用量高\s*[-–—]\s*[\d.,]+\s*(?:KB|MB|GB|TB)", re.IGNORECASE),
    re.compile(r"\s*[-–—]\s*Audio is playing", re.IGNORECASE),
    re.compile(r"\s*[-–—]\s*Camera (?:and microphone )?is on", re.IGNORECASE),
    re.compile(r"\s*[-–—]\s*Microphone is on", re.IGNORECASE),
    re.compile(r"\s*[-–—]\s*Screen sharing", re.IGNORECASE),
    re.compile(r"\s*[-–—]\s*High memory usage\s*[-–—]\s*[\d.,]+\s*(?:KB|MB|GB|TB)", re.IGNORECASE),
]

_BROWSER_TAIL_PATTERN = re.compile(
    r"\s*[-–—]\s*(?:Google Chrome|Chrome|Arc|Safari|Microsoft Edge|Edge|Firefox|Brave|Vivaldi|Opera)\b.*$",
    re.IGNORECASE,
)

# Chrome 不在前台时窗口标题会丢掉 "- Google Chrome"，只剩 "- <profile>"，
# 例如 "Meet - tcu-oyza-tje - Bill"。这种情况 _BROWSER_TAIL_PATTERN 不命中，
# 兜底剥一次单段尾巴。只匹配 ASCII profile（Chrome 默认 profile 名都是
# 英文："Bill" / "Personal" / "Work"），避免误伤中文会议名末段如
# "腾讯会议 - 周会"。
_TRAILING_PROFILE_PATTERN = re.compile(
    r"\s*[-–—]\s*[A-Za-z][A-Za-z0-9_.\-]{0,19}\s*$"
)


def strip_system_status(title):
    """剥掉 macOS 在标题末尾注入的浏览器状态短语和浏览器/profile 尾巴，
    保留会议本身的标题。让同一会议在 detector 看来 signature 稳定。"""
    if not title:
        return title
    prev = None
    # 反复跑直到没有可剥的，应对多状态叠加（如 麦克风 + 内存）
    while prev != title:
        prev = title
        for pat in _SYSTEM_STATUS_PATTERNS:
            title = pat.sub("", title)
    # 媒体状态短语剥光后，再砍掉浏览器/profile 尾巴。
    new_title = _BROWSER_TAIL_PATTERN.sub("", title)
    if new_title == title:
        # 浏览器名缺失（窗口失焦），用 profile 兜底再剥一次单段尾巴。
        new_title = _TRAILING_PROFILE_PATTERN.sub("", title)
    return new_title.rstrip(" -–—")


def normalize_title(title):
    title = strip_system_status(title)
    title = re.sub(r"\s+", " ", title).strip()
    title = title[:80]
    return title or "检测到会议"


def signature(app, title):
    raw = f"{app}|{title}".encode("utf-8", errors="ignore")
    return hashlib.sha1(raw).hexdigest()[:12]


def recently_prompted(state, sig, cooldown_sec):
    prompted = state.setdefault("prompted", {})
    now = time.time()
    # 顺手清理过期记录
    for key, ts in list(prompted.items()):
        if now - float(ts) > cooldown_sec * 2:
            prompted.pop(key, None)
    return sig in prompted and now - float(prompted[sig]) < cooldown_sec


def mark_prompted(state, sig):
    state.setdefault("prompted", {})[sig] = time.time()
    save_state(state)


def prompt_recording(title):
    daemon = SCRIPT_DIR / "meeting_daemon.py"
    subprocess.Popen(
        [sys.executable, str(daemon), "ask_record", title, f"detected::{signature('', title)}"],
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=os.environ.get("YULU_MANAGED_REMINDERS") != "1",
    )


class MeetingEndWatch:
    """Notices that the meeting being recorded has probably ended.

    Every meeting window seen during this recording is remembered by app and
    title. When one of them has been gone for ``window_grace_sec`` and the
    other side (system audio) has been quiet for ``quiet_sec``, it is time to
    ask. Following each window, not "any meeting window", lets the end of a
    Zoom call count while the Zoom home window stays open; requiring quiet
    keeps a browser tab switch or a minimised window from looking like the end
    of a call. A window is asked about once, and asking never repeats within
    ``cooldown_sec``; whether to stop is always the attendee's choice.
    """

    def __init__(self, window_grace_sec=20, quiet_sec=30, cooldown_sec=600):
        self.window_grace_sec = window_grace_sec
        self.quiet_sec = quiet_sec
        self.cooldown_sec = cooldown_sec
        self._reset(None)

    def _reset(self, key):
        self.recording_key = key
        self.seen = {}  # (app, title) -> {"app", "title", "absent_since"}
        self.last_prompt_at = None

    @staticmethod
    def _windows(meeting):
        rows = meeting.get("matches") or (
            [{"app": meeting.get("app", ""), "title": meeting.get("window", "")}] if meeting.get("active") else []
        )
        keys = {}
        for row in rows:
            app = str(row.get("app") or "").strip()
            title = normalize_title(str(row.get("title") or ""))
            if app or title:
                keys[(app, title)] = {"app": app, "title": title}
        return keys

    def observe(self, now, recording, meeting, system_quiet_sec):
        """Return ``{"app", "title"}`` of a closed meeting window when it is
        time to ask, else None."""
        if not recording:
            self._reset(None)
            return None
        key = (recording.get("audio_path") or recording.get("file_path") or "", recording.get("started_at") or "")
        if key != self.recording_key:
            self._reset(key)
        meeting = meeting or {}
        # A visible app alone (no window titles), or unreadable windows, says
        # nothing about whether the meeting ended.
        if meeting.get("fallback") or meeting.get("permission_hint"):
            return None
        if not meeting.get("active") and "windows" not in meeting:
            return None
        present = self._windows(meeting) if meeting.get("active") else {}
        for window_key, window in present.items():
            self.seen[window_key] = {**window, "absent_since": None}
        closed = []
        for window_key, window in self.seen.items():
            if window_key in present:
                continue
            if window["absent_since"] is None:
                window["absent_since"] = now
            if now - window["absent_since"] >= self.window_grace_sec:
                closed.append(window_key)
        if not closed:
            return None
        if system_quiet_sec is None or system_quiet_sec < self.quiet_sec:
            return None
        if self.last_prompt_at is not None and now - self.last_prompt_at < self.cooldown_sec:
            return None
        self.last_prompt_at = now
        first = self.seen[closed[0]]
        for window_key in closed:
            self.seen.pop(window_key, None)  # asked once; a window that returns is watched again
        return {"app": first["app"], "title": first["title"]}


def _end_watch_for(cfg):
    return MeetingEndWatch(
        window_grace_sec=float(cfg.get("end_window_grace_sec", 20)),
        quiet_sec=float(cfg.get("end_quiet_sec", 30)),
        cooldown_sec=float(cfg.get("end_prompt_cooldown_sec", 600)),
    )


def prompt_stop(app):
    """Ask whether to stop; meeting_daemon owns the dialog and the stop."""
    daemon = SCRIPT_DIR / "meeting_daemon.py"
    command = [sys.executable, str(daemon), "auto_stop", "--reason", "window_closed"]
    if app:
        command += ["--app", app]
    subprocess.Popen(
        command,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=os.environ.get("YULU_MANAGED_REMINDERS") != "1",
    )


def current_recording():
    try:
        return recording_info(load_recording_state(RECORDING_STATE_PATH)) or None
    except Exception:
        return None


def run_once(args):
    cfg = load_config()
    res = detect_meeting(cfg)
    print(json.dumps(res, indent=2, ensure_ascii=False))
    return 0 if res.get("active") else 1


def _ends_watched(cfg):
    return bool(cfg.get("end_prompt", True))


def run_daemon(args):
    cfg = load_config()
    if not cfg.get("enabled", True) and not _ends_watched(cfg):
        log("meeting_detection disabled")
        return

    PID_PATH.parent.mkdir(parents=True, exist_ok=True)
    PID_PATH.write_text(str(os.getpid()))
    interval = int(cfg.get("interval_sec", 10))
    stable_sec = int(cfg.get("stable_sec", 15))
    cooldown = int(cfg.get("prompt_cooldown_sec", 1800))

    state = load_state()
    active_since = None
    active_sig = None
    last_permission_error = 0
    end_watch = _end_watch_for(cfg)

    log(
        f"meeting detector started (interval={interval}s stable={stable_sec}s cooldown={cooldown}s "
        f"start_prompts={bool(cfg.get('enabled', True))} end_prompts={_ends_watched(cfg)})"
    )
    try:
        while True:
            cfg = load_config()
            start_prompts = bool(cfg.get("enabled", True))
            end_prompts = _ends_watched(cfg)
            if not start_prompts and not end_prompts:
                time.sleep(interval)
                continue

            res = detect_meeting(cfg)
            now = time.time()

            hint = res.get("permission_hint")
            if hint and now - last_permission_error > 300:
                log(f"⚠️ {hint}")
                last_permission_error = now

            # While recording: ask whether to stop once the meeting looks over.
            recording = current_recording() if end_prompts else None
            if recording:
                quiet = _system_quiet_seconds(_query_capture_status())
                ended = end_watch.observe(now, recording, res, quiet)
                if ended:
                    log(f"🏁 meeting window closed and the other side is quiet: {ended.get('app')} | {ended.get('title')}")
                    prompt_stop(ended.get("app", ""))
            else:
                end_watch.observe(now, None, res, None)

            if not start_prompts:
                time.sleep(interval)
                continue

            if not res.get("active"):
                active_since = None
                active_sig = None
                time.sleep(interval)
                continue

            sig = res.get("signature")
            if sig != active_sig:
                active_sig = sig
                active_since = now
                log(f"👀 detected candidate: {res.get('app')} | {res.get('window')}")
                time.sleep(interval)
                continue

            if now - (active_since or now) < stable_sec:
                time.sleep(interval)
                continue

            if is_recording_active():
                time.sleep(interval)
                continue

            state = load_state()
            if recently_prompted(state, sig, cooldown):
                time.sleep(interval)
                continue

            title = f"检测到会议：{res.get('title', '会议')}"
            mark_prompted(state, sig)
            log(f"🔔 prompt recording: {title}")
            prompt_recording(title)
            time.sleep(interval)
    finally:
        try:
            PID_PATH.unlink(missing_ok=True)
        except Exception:
            pass


def main():
    parser = argparse.ArgumentParser(description="Detect active meeting/call windows and prompt recording")
    parser.add_argument("command", nargs="?", default="daemon", choices=["daemon", "once"])
    args = parser.parse_args()
    if args.command == "once":
        raise SystemExit(run_once(args))
    run_daemon(args)


if __name__ == "__main__":
    main()
