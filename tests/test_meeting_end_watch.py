import meeting_detector
from meeting_detector import MeetingEndWatch

RECORDING = {"audio_path": "/r/Weekly_20261202_090000.wav", "started_at": "2026-12-02T09:00:00"}


def meeting(*windows):
    """A detect_meeting() result while windows can be read."""
    rows = [{"app": app, "title": title} for app, title in windows]
    if not rows:
        return {"active": False, "windows": []}
    return {"active": True, "app": rows[0]["app"], "title": rows[0]["title"], "window": rows[0]["title"], "matches": rows}


ZOOM_CALL = ("zoom.us", "Zoom Meeting")
ZOOM_HOME = ("zoom.us", "Zoom Workplace")


def run(watch, steps):
    """Feed (seconds, meeting, quiet) steps; return what each asked."""
    return [watch.observe(t, RECORDING, m, quiet) for t, m, quiet in steps]


def test_asks_once_the_meeting_window_has_closed_and_the_other_side_is_quiet():
    watch = MeetingEndWatch(window_grace_sec=20, quiet_sec=30)
    asked = run(watch, [
        (0, meeting(ZOOM_CALL), 0),
        (10, meeting(), 5),       # window gone, still talking until a moment ago
        (20, meeting(), 15),
        (30, meeting(), 25),      # gone 20 s but the other side quiet only 25 s
        (40, meeting(), 35),      # gone 30 s and quiet 35 s: ask
        (50, meeting(), 45),      # asked once
    ])
    assert asked == [None, None, None, None, {"app": "zoom.us", "title": "Zoom Meeting"}, None]


def test_the_end_of_a_zoom_call_counts_while_the_zoom_home_window_stays_open():
    watch = MeetingEndWatch(window_grace_sec=20, quiet_sec=30)
    asked = run(watch, [
        (0, meeting(ZOOM_CALL, ZOOM_HOME), 0),
        (10, meeting(ZOOM_HOME), 40),
        (30, meeting(ZOOM_HOME), 60),
    ])
    assert asked[-1] == {"app": "zoom.us", "title": "Zoom Meeting"}


def test_a_window_that_comes_back_in_time_is_not_an_end():
    watch = MeetingEndWatch(window_grace_sec=20, quiet_sec=30)
    asked = run(watch, [
        (0, meeting(ZOOM_CALL), 0),
        (10, meeting(), 60),
        (25, meeting(ZOOM_CALL), 60),   # switched back before the grace ran out
        (40, meeting(ZOOM_CALL), 60),
        (60, meeting(ZOOM_CALL), 60),
    ])
    assert asked == [None] * 5


def test_people_still_talking_keep_a_tab_switch_from_looking_like_the_end():
    watch = MeetingEndWatch(window_grace_sec=20, quiet_sec=30)
    meet = ("Google Chrome", "Meet - abc-defg-hij")
    asked = run(watch, [(0, meeting(meet), 0)] + [(t, meeting(), 2) for t in range(10, 200, 10)])
    assert asked == [None] * len(asked)


def test_never_asks_without_a_meeting_window_seen_during_this_recording():
    watch = MeetingEndWatch(window_grace_sec=20, quiet_sec=30)
    assert run(watch, [(t, meeting(), 600) for t in range(0, 120, 10)]) == [None] * 12


def test_unreadable_windows_or_a_visible_app_alone_say_nothing():
    watch = MeetingEndWatch(window_grace_sec=20, quiet_sec=30)
    unreadable = {"active": False, "permission_hint": "grant accessibility"}
    visible_app = {"active": True, "app": "zoom.us", "title": "zoom.us", "fallback": "visible_app"}
    asked = run(watch, [
        (0, meeting(ZOOM_CALL), 0),
        (30, unreadable, 600),
        (60, visible_app, 600),
        (90, unreadable, 600),
    ])
    assert asked == [None] * 4


def test_unknown_quiet_never_asks():
    watch = MeetingEndWatch(window_grace_sec=20, quiet_sec=30)
    asked = run(watch, [(0, meeting(ZOOM_CALL), 0), (30, meeting(), None), (60, meeting(), None)])
    assert asked == [None] * 3


def test_a_new_recording_starts_fresh_and_asking_is_spaced_out():
    watch = MeetingEndWatch(window_grace_sec=20, quiet_sec=30, cooldown_sec=600)
    other = ("飞书", "飞书会议")
    first = run(watch, [(0, meeting(ZOOM_CALL), 0), (10, meeting(), 60), (30, meeting(), 60)])
    assert first[-1] == {"app": "zoom.us", "title": "Zoom Meeting"}
    # Another meeting window in the same recording closes soon after: spaced out.
    assert run(watch, [(40, meeting(other), 0), (80, meeting(), 60)]) == [None, None]
    assert watch.observe(700, RECORDING, meeting(), 600) == {"app": "飞书", "title": "飞书会议"}
    # Stopping and starting another recording forgets earlier windows.
    assert watch.observe(710, None, meeting(), None) is None
    second = dict(RECORDING, audio_path="/r/Next_20261202_100000.wav", started_at="2026-12-02T10:00:00")
    assert watch.observe(720, second, meeting(), 600) is None


def test_quiet_seconds_come_only_from_an_active_capture():
    assert meeting_detector._system_quiet_seconds({"recording": True, "systemQuietSec": 42.5}) == 42.5
    assert meeting_detector._system_quiet_seconds({"recording": False, "systemQuietSec": 42.5}) is None
    assert meeting_detector._system_quiet_seconds({"recording": True}) is None
    assert meeting_detector._system_quiet_seconds({"recording": True, "systemQuietSec": True}) is None
    assert meeting_detector._system_quiet_seconds(None) is None


def test_asking_hands_the_choice_to_meeting_daemon(monkeypatch):
    spawned = []
    monkeypatch.setattr(meeting_detector.subprocess, "Popen", lambda command, **kwargs: spawned.append(command))
    meeting_detector.prompt_stop("zoom.us")
    assert spawned[0][-5:] == ["auto_stop", "--reason", "window_closed", "--app", "zoom.us"]
    assert spawned[0][1].endswith("meeting_daemon.py")


def test_end_prompts_are_on_by_default_and_can_be_turned_off():
    assert meeting_detector.DEFAULT_CONFIG["end_prompt"] is True
    assert meeting_detector._ends_watched({}) is True
    assert meeting_detector._ends_watched({"end_prompt": False}) is False


def test_the_stop_dialog_says_why_it_asks():
    source = (meeting_detector.SCRIPT_DIR / "meeting_prompt.swift").read_text(encoding="utf-8")
    assert 'option == "--reason"' in source and 'option == "--app"' in source
    assert 'case "window_closed":' in source and 'case "silence":' in source
    assert "会议可能已经结束，要停止录音吗？" in source
    assert "The meeting may have ended. Stop recording?" in source
    # Keeping the recording stays the default and the Escape answer.
    assert 'var defaultTitle: String { stopping ? L("继续录音", "Keep recording")' in source
    assert 'choice = prompt.stopping ? "continue" : "ignore"' in source
