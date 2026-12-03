"""Capture timeline and echo canceller of audio_daemon.swift.

A meeting recording has the microphone on the left channel and system audio on
the right. They come from two devices, and without headphones the microphone
also records the speakers. Two faults made the other side audible twice:

- the two channels were paired by arrival order, and silent system buffers
  were left out, so the channels slid apart by up to a second;
- nothing removed the speakers' sound from the microphone channel.

The region of audio_daemon.swift between the ``capture-dsp`` markers fixes
both and uses Foundation only. The behaviour tests compile that region with
``tests/fixtures/capture_dsp_harness.swift`` and run it against simulated
devices wherever ``swiftc`` exists (macOS CI, or a Linux Swift toolchain); the
source checks run everywhere.
"""

from __future__ import annotations

import shutil
import subprocess
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
SCRIPTS = ROOT / "yulu" / "scripts"
DAEMON = SCRIPTS / "audio_daemon.swift"
HARNESS = ROOT / "tests" / "fixtures" / "capture_dsp_harness.swift"
BEGIN = "// ─── BEGIN capture-dsp"
END = "// ─── END capture-dsp"


def _source() -> str:
    return DAEMON.read_text(encoding="utf-8")


def _region() -> str:
    source = _source()
    start = source.index(BEGIN)
    return source[start : source.index(END, start)]


def _between(source: str, start: str, end: str) -> str:
    begin = source.index(start)
    return source[begin : source.index(end, begin)]


# ── Source contract ──────────────────────────────────


def test_capture_dsp_region_needs_only_foundation():
    region = _region()
    for apple_only in (
        "AVAudio", "AudioObject", "AudioDevice", "CMSampleBuffer", "SCStream",
        "DispatchQueue", "vDSP", "import ", "mach_absolute_time",
    ):
        assert apple_only not in region, f"capture-dsp region must stay portable: {apple_only}"
    for name in (
        "final class RadixTwoFFT", "final class EchoCanceller", "final class StreamResampler",
        "final class TimelineSource", "final class CaptureTimeline",
    ):
        assert name in region


def test_recorder_writes_what_the_timeline_places():
    source = _source()
    body = _between(source, "private func mixAndWriteOnQueue()", "private func flushBuffersOnQueue()")
    assert "timeline.drain()" in body
    # Pairing the two sources by how many frames have arrived is what let the
    # channels slide apart.
    assert "min(sysFrames, micFrames)" not in source
    assert "sysBuf" not in source and "micBuf" not in source
    flush = _between(source, "private func flushBuffersOnQueue()", "private func silenceExpiredOnQueue(")
    assert "timeline.drain(final: true)" in flush
    start = _between(source, "    func start(title: String) -> String? {", "    func stop() -> (path: String?, duration: Int) {")
    assert "dualSource: !SYS_DISABLED" in start, "dictation stays microphone-only"
    assert "echoCancellation: echoCancellationState" in start
    assert "hostClockSeconds() - AudioRecorder.preRollSeconds" in start


def test_process_tap_records_silence_instead_of_dropping_it():
    source = _source()
    body = _between(source, "    private func handleIO(", "    /// Pitfall 3 recovery:")
    assert "don't push silence into the WAV" not in body
    zero_branch = _between(body, "if allZero {", "let int16s = stereoFloats.map")
    assert "return" not in zero_branch, "an all-zero buffer must still reach the recorder"
    assert "recorder.onSysAudio(int16s, hostTime: hostTime, sampleRate: tapSampleRate)" in body


def test_every_capture_arm_reports_capture_time_and_sample_rate():
    source = _source()
    mic = _between(source, "class MicCapture", "// ─── SCStream")
    assert "{ [weak self] buf, when in" in mic
    assert "when.isHostTimeValid ? hostClockSeconds(ticks: when.hostTime) : nil" in mic
    assert "self.recorder.onMicAudio(samples, hostTime: hostTime, sampleRate: buf.format.sampleRate)" in mic

    screen = _between(source, "class SysAudioOutput", "// ─── 捕获后端协议")
    assert "CMSampleBufferGetPresentationTimeStamp(buf)" in screen
    assert "asbd?.mSampleRate" in screen

    tap = _between(source, "final class ProcessTapBackend", "// ─── Socket 服务器")
    assert "(_, inInputData, inInputTime, _, _) in" in tap
    assert "stamp.mFlags.contains(.hostTimeValid)" in tap
    assert "kAudioTapPropertyFormat" in tap
    assert "kAudioDevicePropertyNominalSampleRate" in tap
    assert "tapSampleRate = readTapSampleRate(tap: tap, aggregate: agg)" in tap


def test_echo_cancellation_is_on_unless_the_start_request_turns_it_off():
    source = _source()
    start = _between(source, '        case "start":', '        case "stop":')
    assert 'let echoCancellation = (json["echo_cancellation"] as? Bool) ?? true' in start
    assert "echoCancellation: echoCancellation" in start


def test_daemon_self_test_covers_the_timeline_and_does_not_rely_on_assert():
    source = _source()
    self_test = _between(source, 'if CommandLine.arguments.contains("--self-test") {', "let app = NSApplication.shared")
    assert "    assert(" not in self_test, "an optimized build compiles assert() out; use selfCheck"
    assert "CaptureTimeline(startTime: 10, dualSource: true" in self_test


def test_a_resumed_recording_follows_the_echo_cancellation_setting():
    # A recording resumed after the daemon restarted has no start request.
    source = _source()
    loader = _between(source, "func loadEchoCancellationSetting() -> Bool {", "func safeRecordingSubdirectory(")
    assert 'audio["echo_cancellation"] as? Bool' in loader
    assert "private var echoCancellationState = loadEchoCancellationSetting()" in source


def test_a_live_tap_is_not_probed_and_screen_capture_audio_arrives_in_order():
    source = _source()
    tap = _between(source, "final class ProcessTapBackend", "// ─── Socket 服务器")
    probe = _between(tap, "    func probePermission() {", "    /// Start capturing system audio via the process tap.")
    assert probe.index("if live { return }") < probe.index("buildTap(probe: true)"), (
        "probing while a resumed recording is live would orphan its tap"
    )
    screen = _between(source, "final class ScreenCaptureKitBackend", "// ─── 进程 Tap 捕获")
    assert 'DispatchQueue(label: "com.yulu.sys-capture.samples")' in screen
    assert "sampleHandlerQueue: sampleQueue" in screen
    assert "sampleHandlerQueue: .global()" not in screen


def test_start_payload_passes_echo_cancellation_only_when_off(monkeypatch):
    import platform
    import sys

    # record_audio resolves macOS paths on import; building the start payload
    # itself is platform independent.
    monkeypatch.setattr(platform, "system", lambda: "Darwin")
    monkeypatch.syspath_prepend(str(SCRIPTS))
    monkeypatch.delitem(sys.modules, "record_audio", raising=False)
    import record_audio

    assert "echo_cancellation" not in record_audio._daemon_start_payload("m", {})
    assert "echo_cancellation" not in record_audio._daemon_start_payload("m", {"echo_cancellation": True})
    off = record_audio._daemon_start_payload("m", {"echo_cancellation": False})
    assert off["echo_cancellation"] is False


# ── Behaviour (compiled) ─────────────────────────────


@pytest.fixture(scope="module")
def measured(tmp_path_factory) -> dict[str, float]:
    swiftc = shutil.which("swiftc")
    if swiftc is None:
        pytest.skip("swiftc is not installed")
    build = tmp_path_factory.mktemp("capture-dsp")
    (build / "Region.swift").write_text("import Foundation\n\n" + _region(), encoding="utf-8")
    shutil.copyfile(HARNESS, build / "main.swift")
    binary = build / "harness"
    compiled = subprocess.run(
        [
            swiftc, "-O", "-module-cache-path", str(build / "module-cache"),
            "-o", str(binary), str(build / "Region.swift"), str(build / "main.swift"),
        ],
        capture_output=True, text=True, check=False,
    )
    assert compiled.returncode == 0, compiled.stderr
    run = subprocess.run([str(binary)], capture_output=True, text=True, timeout=600, check=False)
    assert run.returncode == 0, run.stderr
    values: dict[str, float] = {}
    for line in run.stdout.splitlines():
        name, value = line.split()
        values[name] = float(value)
    return values


def test_fft_matches_the_definition(measured):
    assert measured["fft_forward_error"] < 1e-3
    assert measured["fft_round_trip_error"] < 1e-4


@pytest.mark.parametrize("rate", ["44100", "16000", "96000"])
def test_other_sample_rates_are_converted_to_48k(measured, rate):
    assert abs(measured[f"resample_{rate}_frames_per_second"] - 48000) < 60
    assert measured[f"resample_{rate}_snr_db"] > 70
    assert abs(measured[f"resample_{rate}_gain"] - 1) < 0.01


def test_48k_audio_passes_through_untouched(measured):
    assert measured["resample_48000_differences"] == 0
    assert measured["exact_frames"] >= 190000
    assert measured["exact_mic_differences"] == 0
    assert measured["exact_system_differences"] == 0


def test_pauses_on_the_other_side_do_not_shift_the_channels(measured):
    # The reported fault: after each pause the speakers' sound in the
    # microphone channel trailed the system channel by up to a second. It must
    # stay at the 20 ms the simulated room adds.
    assert measured["silent_system_kept_worst_lag_error_ms"] <= 1
    assert measured["silent_system_kept_seconds"] > 29.9
    # Even a backend that withheld silent buffers is re-placed by timestamp.
    assert measured["silent_system_dropped_worst_lag_error_ms"] <= 35


def test_a_microphone_dropout_is_filled_not_pulled_forward(measured):
    assert measured["mic_gap_worst_lag_error_ms"] <= 1
    assert measured["mic_gap_realignments"] == 2


def test_a_drifting_device_clock_is_followed_without_jumps(measured):
    assert measured["drift_worst_lag_error_ms"] <= 4
    assert measured["drift_realignments"] == 0
    assert measured["drift_seconds"] > 599.9


def test_devices_at_different_rates_stay_in_step(measured):
    assert measured["rates_worst_lag_error_ms"] <= 1.5
    assert measured["rates_seconds"] > 29.9


def test_a_wrongly_declared_rate_is_corrected_from_the_timestamps(measured):
    assert measured["wrong_rate_corrections"] == 1
    assert measured["wrong_rate_worst_lag_error_ms"] <= 2
    assert measured["wrong_rate_seconds"] > 29.9
    # Without device timestamps it takes two agreeing two-second stretches.
    assert measured["wrong_rate_untimed_corrections"] == 1
    assert measured["wrong_rate_untimed_worst_lag_error_ms"] <= 15


def test_stale_device_timestamps_do_not_silence_a_source(measured):
    assert measured["stale_stamps_left_energy"] == 1
    assert measured["stale_stamps_worst_lag_error_ms"] <= 12


def test_a_starved_delivery_thread_recovers_its_place(measured):
    assert measured["starved_first_lag_error_ms"] <= 1
    assert measured["starved_later_worst_lag_error_ms"] <= 1
    assert measured["starved_seconds"] > 29.9


def test_a_halt_of_every_source_is_not_written_out_as_silence(measured):
    assert 5.5 <= measured["all_halted_skipped_seconds"] <= 6.5
    assert 23.5 <= measured["all_halted_seconds"] <= 24.5
    assert measured["all_halted_before_lag_error_ms"] <= 1
    assert measured["all_halted_after_lag_error_ms"] <= 1


def test_a_stalled_system_source_does_not_stop_the_recording(measured):
    assert measured["stall_worst_lag_error_ms"] <= 1
    assert measured["stall_seconds"] > 29.9
    assert measured["dead_system_seconds"] > 29.4
    assert measured["dead_system_right_energy"] == 0
    assert measured["dead_system_left_matches"] == 1


def test_timestamps_that_cannot_be_capture_times_fall_back_to_arrival(measured):
    assert measured["late_stamp_worst_lag_error_ms"] <= 12
    assert measured["arrival_worst_lag_error_ms"] <= 15


def test_dictation_stays_microphone_only(measured):
    assert 4.999 <= measured["mic_only_seconds"] <= 5.002
    assert measured["mic_only_right_energy"] == 0
    assert measured["mic_only_tail_differences"] == 0


def test_a_muted_meeting_microphone_is_blank_in_the_file(measured):
    assert measured["muted_energy"] == 0
    assert measured["muted_cancelled_energy"] == 0
    assert measured["unmuted_before_energy"] == 1
    assert measured["unmuted_after_energy"] == 1


def test_echo_of_the_other_side_is_removed(measured):
    assert measured["echo_reduction_10s_db"] >= 5
    assert measured["echo_reduction_20s_db"] >= 12
    # Both channels carry the same delay, so they stay in step.
    assert measured["echo_right_lag_frames"] == 768
    assert measured["echo_overloaded"] == 0
    assert measured["echo_realtime_share"] < 0.5


def test_the_attendees_voice_survives_talking_over_the_other_side(measured):
    assert measured["double_talk_echo_reduction_db"] >= 3
    assert measured["double_talk_voice_to_residual_db"] >= 10
    assert measured["conversation_remote_only_reduction_db"] >= 12
    assert measured["conversation_overlap_reduction_db"] >= 6
    assert measured["conversation_voice_to_residual_db"] >= 15
    assert measured["quiet_echo_voice_to_residual_db"] >= 25


def test_without_an_echo_the_microphone_is_recorded_unchanged(measured):
    # Headphones: nothing the canceller estimates may reach the recording.
    assert measured["headphones_adoptions"] == 0
    assert measured["headphones_worst_difference"] == 0
    assert measured["unrelated_voices_adoptions"] == 0
    assert measured["unrelated_voices_worst_difference"] == 0


def test_a_changed_room_never_makes_the_echo_much_louder(measured):
    assert measured["path_change_worst_added_db"] <= 9
    assert measured["path_change_recovered_reduction_db"] >= 2
