# Operations Guide

This guide covers the current native-capture and durable provider runtime.
Capture ends at the local Host boundary. Summary work keeps its creation-time
connection/provider/model identity and never switches or replays automatically.

## DMG and CLI entry points

The DMG does not install a global `yulu` command. Start and stop recordings from
the App's menu bar, inspect recordings/tasks in the local workspace, and use
System Settings for macOS permissions. The `yulu ...` examples in this guide
apply only to an existing repository/CLI installation; do not reinstall the old
shell distribution or modify the signed App just to obtain those commands.

External Agent control is optional. With Yulu running and the chosen Agent CLI
already installed, the App includes a registration helper that uses its bundled
Python. For Codex, run:

```bash
(
  cd /Applications/Yulu.app/Contents/Resources/runtime/yulu/scripts || exit 1
  /Applications/Yulu.app/Contents/Resources/runtime/python/bin/python3.13 -B -m provision.mcp install --agent codex
  /Applications/Yulu.app/Contents/Resources/runtime/python/bin/python3.13 -B -m provision.mcp test
)
```

For Claude Code the MCP helper's agent name is `claude`. Register only Agents
you choose to use. The helper manages local authentication without displaying
the bearer token; do not read or copy the token yourself. Add the
[Yulu skill](../skills/yulu/SKILL.md) using the chosen Agent's skill installer,
then refresh that Agent's MCP connection. A skill alone does not register MCP.
This helper neither installs a global CLI nor requires external Python/Node.
The App's AI Provider settings select summary connections; they do not install
this external Agent-to-Yulu MCP registration. Ask about meetings in that Agent:
Yulu itself hosts no conversation (ADR-010).

## Daily commands

```bash
# Service and native capture state
yulu status
yulu doctor
yulu doctor --json

# Manual meeting recording
yulu record start "Test Meeting"
yulu record status
yulu record stop

# Service lifecycle and logs
yulu restart
yulu logs audio_daemon
yulu logs ui

# Agent integration
yulu mcp status
yulu mcp test

# Local library
yulu search "decision" --since 7d
yulu where
yulu version --json
```

`yulu record stop` stops native capture and submits the completed WAV to the
Host. It does not synchronously run speech or summary code in Python.

## Verify the runtime

### Native recording controls in the product App

The signed App includes its menu-bar controls and dictation/translation hotkeys
in the visible Yulu process. It does not require a second
StatusAgent installation. Closing the window keeps these controls running;
quitting Yulu removes them after current native commands finish. Reopen the App
to restore controls.

`recording.state` reporting `unknown` means the native control endpoint is not
available; it is not proof that Capture is idle. Check the installed App's build
contract with `/Applications/Yulu.app/Contents/MacOS/yulu_app --inspect-build`:
`nativeRecordingControls` must be true. If the shell reports an existing IPC owner,
quit the older Yulu instance and reopen the installed App. Do not remove a live
socket or manually install a legacy StatusAgent to repair the product bundle.

Native commands use the App's sealed Python and helper paths. Updates defer while
owned native work runs, then reject new commands until update completion. A failed
or timed-out toggle is not replayed automatically; confirm the current recording
state before explicitly trying again.

### Updates in the product App

The installed App checks its signed update feed about once a day. A found
update is never installed silently: Sparkle's update window asks first, and the
App defers installation while native work such as a recording runs. When a
scheduled check finds an update while Yulu is in the background, the App posts
an **update available** notification instead of opening that window behind
other apps; clicking the notification, or choosing **Check for Updates…**,
brings the window forward.

Manual checks are available from the menu-bar menu (**Check for Updates…**),
**Settings → General → Updates** (which also turns scheduled checks off or on
and shows the last check), and the App menu while the Dock icon is shown. The
Settings controls talk to the App through a loopback-only bridge that can read
update state, start a check, or change the schedule; it cannot install. A copy
outside `/Applications` cannot update itself; its **Check for Updates…** opens
the latest GitHub Release instead.

### Meeting reminder services in the product App

The installed App also owns the calendar poller, scheduler, and meeting detector.
They start after migration and native-control readiness, respect the saved
calendar/detection settings, and recover exited children. Closing the window
keeps them running; quitting or updating Yulu drains the services and their
pending prompt processes. There are no additional reminder LaunchAgents to load
manually for the DMG installation.

While a meeting is being recorded, the detector also asks whether to stop once
the meeting looks over: the meeting window it saw has closed and the other side
has gone quiet (see [Asking whether to stop when a meeting ends](configuration.md#asking-whether-to-stop-when-a-meeting-ends)).
`detector.log` records each question as `🏁 meeting window closed and the other
side is quiet`, and the answer is applied only to the recording it was asked
about.

Use Settings → Meeting reminders to inspect the selected calendar, access check,
schedule freshness, and meeting-detection toggles. Runtime status → Advanced
diagnostics retains the schedule, service controls, and logs. For an installed
App these controls reach the App-owned supervisor rather than retired user
LaunchAgents. Restarting a stopped reminder service does not enable a disabled
calendar or detector preference.

The internal `YULU_MANAGE_REMINDERS=1` flag enables supervision only in the
installed native App. Its children receive `YULU_MANAGED_REMINDERS=1` so dialogs
remain in the supervisor-owned process groups. No user environment change,
credential migration, or calendar reauthorization is required when updating.

### 1. Native capture

```bash
echo '{"action":"status"}' | nc -w 2 -U "$HOME/Library/Caches/Yulu/audio_daemon.sock"
```

The response should be JSON and should report usable microphone and system-audio
permission state. `recording` may be true or false.

### 2. Loopback Host

```bash
curl -fsS http://127.0.0.1:7777/healthz
plutil -p ~/Library/LaunchAgents/com.yulu.ui.plist
lsof -nP -iTCP:7777 -sTCP:LISTEN
```

`/healthz` proves only that the Host process is reachable. It does not prove that
Hermes is installed or that a recording task can finish. Do not use
`launchctl print` for diagnosis: a service document can include credential-bearing
environment fields. The plist, listening socket, logs, health endpoint, and doctor
provide the required secret-safe read-back.

### Fresh-install database preparation

The RC15 Host initializes missing `prompts.sqlite`, `vocab.sqlite`, and
`search.sqlite` before accepting requests in the standard application-data
location. It uses the bundled Python schemas and seeds in private staging,
validates them, and publishes without replacing an existing database. User-edited
templates and migrated data are preserved. `setup.sh`, package managers and
external Agents are not part of this first-start path.

This repair is not included in public RC14. On that candidate, a first recording
detail may fail with `unable to open database file` even though `/healthz` is
healthy. Preserve the data and report the candidate version; do not create empty
SQLite files or edit the signed App to make an acceptance checkpoint pass.
The repaired candidate still requires separate installed acceptance.

### 3. Authenticated MCP

```bash
yulu mcp status
yulu mcp test
```

The MCP endpoint and mutating Host endpoints require the per-install token in
`~/Library/Application Support/Yulu/mcp-token.json`. Do not paste or log that token. Rotate it with
`yulu mcp rotate-token` if it is exposed.

Install the `yulu` MCP registration only into each supported Agent you explicitly
choose to use. Hermes and OpenClaw are optional MCP clients in the current product;
Hermes's historical `yulu_artifact` and `yulu_delivery` registrations are compatibility
signals, not installation or overall health requirements.

### 4. Host and Agent health

```bash
yulu doctor --json
```

Inspect these report sections:

| JSON field | Healthy signal |
|---|---|
| `socket` | `ok=true`; permission readiness fields are not false |
| `yulu_ui` | built server present and `healthz_ok=true` |
| `host_tasks` | database readable; state counts match expected work |
| `host_capabilities` | native capabilities and the recording directory are usable |
| `agent_connections` | each configured adapter reports version/feature compatibility, capability matrix, current readiness, history, and repair path independently |
| `agent_pipeline.components.hermes_phase_mcp` | compatibility-only; inspect only for a preserved legacy Hermes workflow |
| `legacy_processes` | empty |

`agent_connections.compatibility.runtime_version` is the observed `actual`, not
the required target. Supported local Agent CLIs use `version_source=live-runtime`;
direct xAI reports `actual=null` with `version_source=not-applicable`. Unknown
Outcome and stale readiness history remain explanatory and cannot establish
compatibility. An unverified or
incompatible configured adapter makes `doctor` exit non-zero, while current
readiness and persisted readiness history remain separate fields.

The doctor is read-only. A successful process check does not mutate or retry a
task.

## End-to-end recording check

Use a short synthetic meeting that contains no private information:

```bash
yulu record start "Yulu Smoke Test"
# Speak a short sentence and allow a few seconds of system audio.
yulu record stop
```

Then open `http://127.0.0.1:7777/inbox` or inspect recent Host task state:

```bash
python3 - <<'PY'
import sqlite3
from pathlib import Path

path = Path.home() / "Library/Application Support/Yulu/host.sqlite"
con = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
for row in con.execute(
    "SELECT id, recording_stem, state, phase, attempt, error "
    "FROM agent_tasks ORDER BY created_at DESC LIMIT 5"
):
    print(row)
con.close()
PY
```

A successful task reaches `completed` and creates both:

```text
~/Movies/Yulu/<stem>.transcript.txt
~/Movies/Yulu/<stem>.summary.md
```

The Host durably commits the transcript first, then dispatches only to the task's
pinned Summary Provider. A transcript can therefore remain valid when summary
generation is unavailable; inspect the Host task state for progress.

The transcript normally comes from the live transcription made during the
recording (`<stem>.realtime.transcript.txt`), so the audio is not transcribed a
second time. The Host reuses it only when the live session finished, was trusted,
used the same audio engine family and language as the task, and covered at least
98% of the recording. Otherwise the selected engine transcribes the whole WAV once,
as before; this is the same engine, not a fallback to another one. The transcript
artifact's provenance records `transcriptSource` (`realtime` or `full`) and, for a
full pass, `realtimeNotReused` with the reason. **重新转写** in the reading page
always runs a full pass.

Manual summary regeneration creates the same durable summary-only task shape and
adopts the already committed transcript; it does not re-run audio transcription.
Successful xAI artifacts record the exact provider/model and storage-disabled
contract without persisting instructions, transcript content, or credentials in
provenance.

### Compressed recording audio

With `audio.archive_format: "aac"` (the default), a completed recording's
`<stem>.wav` is replaced by `<stem>.m4a` shortly after the task completes
(ADR-014). `ui.log` records each conversion as
`[audio-archive] compressed <stem>: <before> → <after> bytes`, and a failure as
`[audio-archive] could not compress <stem>: …`; after a failure the WAV stays.
A recording whose WAV was written in the last two minutes, that a task or manual
action is using, or that is the onboarding recording awaiting its evidence is
left alone and tried again later.

To check a converted file without changing anything:

```bash
afinfo ~/Movies/Yulu/<stem>.m4a
```

It should report `2 ch, 48000 Hz, aac` and the recording's length. Earlier
recordings stay WAV until **Settings → Recording & summaries → Storage →
Compress earlier recordings**; audio is removed only from the same page, after
a confirmation.

### Recording playback

A recording page streams the audio with range requests and can play as soon as
it opens; it never downloads or decodes the whole file in the page. The
waveform is drawn from peaks the Host computes once per recording and keeps in
`~/Library/Caches/Yulu/waveforms/<stem>.json`:

- A new recording's peaks are computed from its WAV when its task completes
  (about a second for an hour), before it is compressed; the `.m4a` keeps them
  because it is as long as the WAV was.
- A recording compressed before v0.35.2 gets its peaks the first time its page
  opens: the Host decodes the AAC file once with the bundled `ffmpeg`, which
  can take several seconds for a long meeting. The audio plays meanwhile, with
  a flat line where the waveform will be.
- If the page says **Audio could not be loaded**, check that the file exists
  and plays: `afinfo ~/Movies/Yulu/<stem>.m4a` (or `.wav`). `ui.log` records a
  waveform that could not be computed as `[waveform] <file>: …`; the audio
  still plays without it.

Deleting the `waveforms` folder is safe; peaks are computed again when needed.

## Live notes panel

Starting a meeting recording opens the live notes panel: a tall glass card on the
right edge of the active display (ADR-012). It shows the notes Yulu writes during
the meeting, your own notes, and one line to add another. Live notes are on by
default but send nothing until you accept their data notice and xAI is
connected (see [Live notes](#live-notes)); the panel still takes your own notes
either way.

The default audio engine is the local sherpa-onnx Paraformer INT8 model, which
handles both the live transcript and the durable final transcript. Open
Settings → Transcription to install, test, or remove it. The first install
downloads about 1 GB and keeps about 320 MB; it has no usage fee and does not
upload audio. Users may instead explicitly select xAI cloud speech-to-text, which
uses native realtime streaming and final transcription. Before any recording
audio leaves the computer, the Host also requires the current versioned Cloud
Transcription Consent acknowledging xAI processing and possible provider charges.
Selecting xAI or saving its credential is not consent. Yulu never switches engines
automatically when the selected engine is unavailable.

Settings → AI Providers owns the authoritative Agent Connection Center,
including direct xAI and supported local Agent connections. Opening it does
not probe a model. Its capability readiness results are independent: a green
Summary result does not establish Transcription readiness (or vice versa). An API key is used only after the user explicitly saves it,
never as an automatic response to OAuth/probe failure.

The Core Activation page shows the selected Summary Provider and model. An xAI
summary requires both the current successful summary probe and the current
versioned disclosure that transcript text goes to xAI. Authorization alone does
not satisfy that disclosure. Declining it is durable and leaves xAI selected but
blocked, with remediation at `/settings/llm`; there is no fallback. Activation
lists only Summary connections whose shared contract currently proves explicit
identity, readiness, and accepted disclosure: xAI, Codex, or Claude Code.
Hermes and OpenClaw are not Agent Connections.

`/activate` records through the production recording command and correlates the
returned Host task identity to a durable Activation Attempt. The page reads task
state from the Host, so transcription and summary processing continue after the
page is left and resume after UI or Host restart. Core Activation Evidence is
committed only after the Host verifies nonempty audio and transcript, a current
summary, artifact integrity, and provider provenance. Optional connector
delivery happens afterward and cannot gate activation. A guided completion opens
the saved note; manual, scheduled, and verified historical completions announce
the saved note without navigating or moving focus.

Before capture starts, the Activation Attempt durably snapshots the exact ready
Summary connection, provider, model, non-secret credential class, disclosure
version, and probe time. Changing Settings while that recording is active cannot
replace its Summary authority; a different provider requires a new explicit
attempt. The snapshot contains no OAuth token or API key. An unbound attempt
created before this snapshot existed must be recorded again; Yulu never fills
missing authority from the current Settings.

Drag the empty part of the panel's header to move it, and drag any of its edges
to resize it: from 320 × 360 points up to 60% of the screen's width and its full
height. The next recording opens the panel where and as large as you left it.
The down arrow collapses it
to the Yulu icon in the same corner, whose mark keeps writing and follows the
sound while the meeting is recorded; click the icon to open it again, or drag it
to move it. The red square stops the recording; the panel
closes after capture stops, and a failed or unconfirmed stop shows a notice in
the panel. Typing a note does not bring Yulu to the front, so the meeting app
keeps its place. The panel opens only Yulu's own Settings and Inbox pages, and a
link inside the notes opens in the browser only when you click it.
The model cannot be removed while a recording is active.

### Live notes

Live notes are on by default (ADR-012, amended 2026-11-20), but they send
nothing until:

1. The `xai-live-notes-v1` disclosure is accepted once. While **Live notes** is
   on in Settings → Recording & summaries and the disclosure is not accepted,
   that section shows it right away, with **Accept and start** and **Turn off
   live notes**. Accepting also saves `transcription.live_notes.provider` as
   `xai`; turning off saves `none`, which keeps meeting text on the Mac.
2. A connected xAI account in Settings → Connections.

They work with either audio engine. While a meeting is recorded, the Host sends
xAI the transcript text added since the last update (at most 12,000
characters), a short recent window for context, the notes so far, your own
notes, the chosen language and the glossary entries that match. Audio is never
sent for live notes, and response storage is turned off. The text includes
what other people in the meeting say. The request uses the exact
`transcription.live_notes.model` (default `grok-4.20-0309-non-reasoning`). It
has no tools or history.

An update runs when at least 160 new characters arrived and 45 seconds have
passed since the last one, or after 90 seconds with any new text. A note you add
starts one as soon as 20 seconds have passed since the last update, and a final
update runs when the recording stops.
A changed section is briefly highlighted. A failed update keeps the earlier
notes and shows a quiet line; the next update is a new request, never another
model or provider. Notes are mostly lists and tables. A Mermaid diagram, drawn
on the Mac, is added only when the meeting works through a process with several
steps and branches, a hand-off between several parties, or a structure of
connected parts that bullets would make hard to follow; the notes hold at most
two, never two for the same topic, and an earlier diagram that does not meet
that bar is turned back into bullets. Diagrams are small and read top to bottom
to suit the narrow panel. A diagram is never shrunk below readable text (11 points): a
wider one scrolls sideways, with the hidden side fading out. Click a diagram, or
focus it and press Return, to open it full size over the notes: pinch, ⌘+ / ⌘−
or the buttons zoom, dragging or scrolling pans, **Fit** shows all of it, the
percentage returns to actual size, and Esc or × goes back. The recording's
**Notes** tab works the same way.

Choose `中` or `EN` in the panel's header to write the notes in Chinese or
English; switching rewrites them in the other language. The default comes from
`transcription.live_notes.language`, or the interface language.

Your own notes are plain text, up to 500 characters each and 200 per
recording. They are saved on the Mac with their time whether or not live notes
are on. When live notes are on they inform each update, and every Summary
Provider receives them with the transcript as data, never as instructions.

When live notes cannot run, the Host sends nothing and the panel says which
step is missing:

| Panel notice | Cause | Fix |
|---|---|---|
| `实时笔记未开启` / "Live notes are off" | `live_notes.provider` was set to `none` | Turn on **Live notes** in Settings → Recording & summaries |
| `实时笔记还没开始` / "Live notes haven't started", with "…确认数据说明…" / "…accept how meeting text is sent to xAI…" | The disclosure is not accepted yet, for example on a new install, after an upgrade, or after the xAI connection was removed | **Open Settings** opens the Live notes section, which shows the disclosure; accept it there |
| `实时笔记还没开始` / "Live notes haven't started", with "…连接 xAI" / "Connect xAI…" | No xAI credential is connected | Connect xAI in Settings → Connections |

When an update itself fails, the panel shows `上一次更新没成功，下一次更新会再试。` /
"The last update didn't come through…", keeps the earlier notes, and tries again
with the next update. The Host prints one line per failure to its standard
error, `[live-notes] update failed: <reason>`, where the reason is an HTTP status,
a timeout or a provider check and never meeting text.

Each recording keeps its live notes next to the audio:

| File | Contents |
|---|---|
| `<stem>.notes.md` | The latest live notes, written atomically with mode `0600` |
| `<stem>.mynotes.json` | Your own notes with their times, mode `0600` |

The reading page shows them under **笔记**, next to **摘要** and **转写**, and MCP
`recording_get` returns them. Deleting the recording deletes them. They are not
task artifacts, so a recording completes without them.

Live-caption translation (ADR-011) is retired. An upgrade archives
`transcription.captions` with mode `0600` to
`config.legacy-transcription.<stamp>.json`, removes it from the active config and
rejects it on write, and drops the old caption-text consent. Nobody starts
sending meeting text after an upgrade without accepting the live notes
disclosure: `transcription.live_notes.provider` defaults to `xai`, an explicit
`none` stays off, and no migration rewrites it. `yulu doctor --json` reports the
switch (not the disclosure receipt) under `privacy_opt_in.live_notes`.

## Dictation and voice input

Dictation uses mic-only native capture and the authenticated Host transcription
endpoint backed by the explicitly selected Yulu audio engine.

```bash
# Verify the selected audio engine can become ready
yulu dictate warm --json

# Record once without changing the clipboard or focused app
yulu dictate once --no-paste --no-copy --json

# Normal global-shortcut flow
yulu status-agent hotkeys
yulu dictate toggle
```

On-demand audio paths are restricted to `~/Movies/Yulu` and
`~/Library/Application Support/Yulu/dictation`. The Host rejects relative paths, non-WAV input,
missing/incomplete files, and paths outside those roots.

## Durable task states

| State | Meaning | Operator action |
|---|---|---|
| `queued` | Persisted and waiting to be claimed | Usually none; confirm Host is running |
| `awaiting_agent` | The selected audio/runtime dependency is unavailable before transcript commit | Restore the selected dependency; Yulu retries this pre-summary stage with bounded backoff |
| `awaiting_provider` | The pinned Summary Provider/model is unavailable after transcript commit | Keep paused, or explicitly retry the same snapshot; Settings changes affect new tasks only |
| `awaiting_policy` | Recording processing is paused by configuration | Re-enable the applicable policy, or explicitly take over an automatic task as manual work when only `auto_process_recordings` is false |
| `running` | A leased attempt is transcribing or summarizing | Watch `phase` and UI log |
| `artifacts_committed` | Transcript and summary are safely committed | Normally transitions immediately; inspect if stuck |
| `sending` | Legacy external delivery had already started before migration; no new task may enter this state | Do not replay; reconcile the historical outcome |
| `delivery_reported` | Legacy delivery reported a page URL or ID; retained for audit only | Inspect the historical receipt if needed |
| `completed` | Required transcript and summary artifacts are committed | No action |
| `failed` | Deterministic processing or validation failure | Read `error`, fix the cause, then use the UI/task retry surface where offered |
| `execution_unverified` | Host cannot prove whether the pinned Summary request executed or produced a result | Do not use ordinary retry. Wait, repair the exact connection, or explicitly create a new Summary attempt; the original remains closed and is never replayed automatically |
| `delivery_unverified` | Host cannot prove whether Notion already changed | Reconcile the destination manually before any new delivery attempt |
| `cancelled` | Task was intentionally ended | No action |

Leases are per attempt. A stale Agent session cannot commit with an old lease.
Do not edit task state directly in SQLite.

## Failure recovery

### Host was down when recording stopped

The Python capture edge writes an atomic completion event under:

```text
~/Library/Application Support/Yulu/recording-events/
```

Restart the Host:

```bash
yulu restart
curl -fsS http://127.0.0.1:7777/healthz
yulu logs ui
```

The Host registers its watcher before the startup scan and rescans every 15
seconds to recover from dropped filesystem events and transient Host failures.
Valid events are removed only after they have been accepted into the durable task store.
Rejected event files remain available with a `.rejected` suffix for diagnosis.
If automatic processing is disabled, the Host permanently acknowledges the
policy result and archives an already-spooled event with `.policy-disabled`;
such a file is diagnostic history, not a backlog that will run after re-enable.

### Task is `awaiting_agent`

The recording is safe; no Agent owns a lease. Check the same environment the UI
LaunchAgent receives:

```bash
yulu doctor --json
yulu logs ui
```

Use Settings → AI Providers to inspect the exact pinned dependency.
Current Summary connections are xAI, Codex, or Claude Code; a
legacy already-pinned Hermes task may still require a stable Hermes executable
path. Reinstall or reload Yulu when a required runtime is visible only through a
shell-specific PATH and therefore unavailable to `com.yulu.ui`.

### Task is `awaiting_policy`

The recording is safe and no Agent owns a lease. Check both
`agent_pipeline.enabled` and `agent_pipeline.auto_process_recordings`. When the
global `enabled` switch is false, all recording intelligence—including manual
processing and dictation—remains stopped until it is re-enabled. When only
`auto_process_recordings` is false, explicit manual reprocessing stays available
and replaces paused automatic work with a new explicit manual summary task. The
generic retry action never bypasses either policy.

### Task is `awaiting_provider`

The transcript is safely committed and automatic dispatch is stopped. Repair the
pinned provider/model and use the explicit retry action to resume that same
snapshot. Changing provider settings does not rebind this task; create new work
if a different provider or model is intended. The recording surface also links
to AI Providers for future work and allows the current task to remain paused
without issuing another request. A missing or declined current Data Path
Disclosure is also an `awaiting_provider` condition: accept the exact disclosure
at `/settings/llm`, then retry the same pinned task.

### Task is `failed`

Read the task `error`, then inspect:

```bash
yulu logs ui
yulu doctor --json
```

Common deterministic failures include an invalid recording path, incomplete WAV,
a Summary Provider returning empty or mismatched content, missing staged
artifacts, an expired lease, or a legacy Hermes workflow that exited without the
required Host commit calls.

### Task is `execution_unverified`

This state is deliberately not equivalent to `failed`. The pinned xAI, Codex,
or Claude Code Summary request may already have executed, so Yulu
does not offer ordinary same-execution retry and never replays it on restart.
The Activation and recording-reader surfaces preserve the exact connection,
provider, model, and failure reason. Choose one explicit action:

- **Keep waiting** leaves the original task unchanged while you inspect the
  provider or native session.
- **Open AI Provider Settings** repairs the exact pinned connection and Summary
  capability; it does not replay the task.
- **Create new Summary attempt** retires the unknown original and creates a new
  task from the same committed transcript with the same pinned identity. This is
  a new execution, not a retry of the unknown one.

If the pinned connection was deleted, the Settings deep link opens a focused
tombstone explaining that existing work remains pinned and is not reconnected,
switched, or replayed automatically.

### Task is `delivery_unverified`

This state is deliberately not equivalent to `failed`. Hermes may already have
created or updated a page. Search the configured Notion destination for the
stable marker `yulu-<task-id>` and reconcile the page before authorizing another
delivery. The task UI provides two explicit exits:

- **Confirm existing page** records a trusted Notion page URL/ID and completes
  the task without another connector write.
- **Abandon delivery** cancels this uncertain delivery while preserving the
  recording and local artifacts.

Ordinary retry and reprocess operations reject `delivery_unverified`. Never
repeatedly trigger delivery just to see whether it succeeds. Once a delivery was
reported, its identity remains tied to the recording and destination even if a
later reprocessing attempt fails; the next explicit send reuses that task and
stable delivery key.

### WAV exists but capture is silent

RC15 fresh-install acceptance found a packaging defect: macOS attributed the
bundled Capture service's permissions to `com.yulu.app`, whose signature lacked
the audio-input entitlement and whose Info.plist lacked capture usage descriptions.
TCC refused microphone and system-audio access, yet native readiness reported
success and the saved WAV contained only zero samples. xAI capability probes
passed separately; retrying OAuth or transcription cannot recover missing audio.

The RC16 source repair adds these declarations to the containing App and makes
Application Runtime verification reject missing descriptions or signed audio-input
entitlements on either the product or Capture. Valid package metadata does not
prove granted permission or captured signal. Use the corrected, signed whole-App
candidate; do not
edit or re-sign an installed release, reset TCC to compensate for missing bundle
metadata, or replace the failed recording with a fixture. #170 remains open until
new installed-App permission and production-recording evidence passes.

For ordinary permission diagnosis, check native status:

```bash
echo '{"action":"status"}' | nc -w 2 -U "$HOME/Library/Caches/Yulu/audio_daemon.sock"
yulu repair-permissions
```

In System Settings → Privacy & Security, enable `Yulu.app` for:

- Microphone;
- Screen & System Audio Recording.

Then restart Yulu and verify actual captured signal and saved transcription.
Readiness flags and successful audio-engine initialization alone do not prove
that macOS granted access or that a recording contains sound.

### The other side is heard twice in a recording

Without headphones the microphone records the speakers, so the other side is
in both channels of the WAV. Capture keeps the channels in step and removes
that sound from the microphone channel (see
[Channel timing and echo](configuration.md#channel-timing-and-echo)). To see
what a recording did, read the line capture logs when it stops:

```bash
grep "Capture timeline" "$HOME/Library/Logs/Yulu/audio_daemon.log" | tail -3
```

- `echoCancellation=on echoEstimates=0` after a meeting where the other side
  talked through the speakers means no estimate of the room was good enough to
  use: the echo was too quiet to matter, the speakers are too far delayed
  (some Bluetooth and AirPlay speakers), or both sides talked the whole time.
- `echoCancellation=off` means `audio.echo_cancellation` is `false`, or capture
  logged `Echo cancellation could not keep up with real time` and went on
  without it.
- `realignments` counts how often a source was re-placed after a gap, such as
  a changed microphone; `rateCorrections` counts a device that delivered
  another sample rate than it declared. A few are normal; many in one
  recording point at an unstable audio device.
- `skippedSeconds` is time in which neither source delivered anything
  (capture itself was halted); it is left out of the file.
- `mic=device:N/arrival:M` and `system=…` say how each source's audio was
  timed: by the device's own timestamp, or by when it arrived when the
  timestamp could not be a capture time. Arrival timing is a few milliseconds
  less exact and is what to report if echo removal does little on a Mac.

A recording made before v0.35.1 keeps the repetition it was saved with.

## Logs and local state

| Path | Purpose |
|---|---|
| `~/Library/Logs/Yulu/ui.log` | Host, Agent gateway, migration, and web-service log |
| `~/Library/Logs/Yulu/audio_daemon.log` | Native capture log |
| `~/Library/Logs/Yulu/{scheduler,detector,status_agent,calendar_services}.log` | Per-service scheduling, detection, status, and calendar logs |
| `~/Library/Application Support/Yulu/host.sqlite` | Durable task, event, artifact, and delivery audit store |
| `~/Library/Application Support/Yulu/agent-tasks/` | Private task staging directories |
| `~/Library/Application Support/Yulu/recording-events/` | Capture-completion recovery inbox |
| `~/Library/Application Support/Yulu/config.json` | Active non-secret preferences |
| `~/Library/Application Support/Yulu/mcp-token.json` | Local bearer token; do not print or copy |
| `~/Library/Caches/Yulu/` | Runtime sockets and process state |
| `~/Library/Caches/Yulu/waveforms/` | Cached recording waveforms; safe to delete |
| `~/.config/yulu/` | Legacy read-only migration input, not active state |
| macOS Keychain service `com.yulu.xai-oauth` | Yulu-owned Grok-compatible xAI OAuth grant; never print or export |
| macOS Keychain service `com.yulu.provider-secret`, account `direct.xai` | Explicitly saved xAI API key; never print, export, or place in config/SQLite/logs/argv |
| `~/Movies/Yulu/` | Recording content (`<stem>.wav`, or `<stem>.m4a` once compressed) and committed sidecars |
| `~/Movies/Yulu/Dictation/` | Saved dictation clips; **Settings → Storage** can delete them |

Use `yulu where` to confirm the effective installation and recording paths.

## Upgrade and migration checks

Legacy `local-caption/venv` interpreters are not relocatable Application Runtime
Packs. RC17 leaves that directory untouched in the legacy rollback source;
other local-caption data, including an existing Runtime Pack, is preserved. If
only a legacy virtualenv was installed, set up the verified local Runtime Pack
from Transcription settings before using local transcription. A failed migration
reports its cause with the rollback result instead of claiming it was cancelled.
Explicit Retry also accepts a verified early rollback before snapshots existed;
it does not require deleting or editing that migration journal.

The legacy `~/Library/LaunchAgents` directory is shared by the user's applications,
not Yulu-private state. Migration preserves a user-owned `0700`, `0750`, or `0755`
directory and each allowlisted plist's original mode, while rejecting foreign
ownership, symlinks, and group/world-writable sources. Journals and rollback
directories remain private (`0700`). RC17 incorrectly requires this shared source
directory to be `0700`; that candidate can report `unsafe private migration
directory owner or mode` for a normal install. Use a signed App containing the
LaunchAgents permission repair; do not chmod the shared directory or edit the
migration journal to get past that error.

Stable releases publish `yulu-macos-arm64-<tag>.dmg`, `appcast.xml`, and
`checksums.txt`. The local-caption Runtime Pack remains a separate optional ZIP;
it is not an installation path and is never inside the DMG. Release CI verifies
the Developer ID Application signature for Team ID `WMU9678ZQL`, Gatekeeper
assessment, the exact two-item mounted layout, and the self-contained
Application Runtime before publishing. Starting with v0.27.2, releases are
signed but not Apple-notarized: a Gatekeeper result of `Unnotarized Developer ID`
is expected, while invalid signatures, revoked identities, and other rejection
reasons still block publication. Older notarized releases must also have valid
App and DMG notarization tickets.

Sparkle and manual recovery use the same DMG. Sparkle verifies both the signed
feed and the DMG enclosure signature before installation. For manual recovery,
quit Yulu, download the matching DMG from GitHub Releases, open it, drag
`Yulu.app` onto `/Applications`, and relaunch. Do not use a repository ZIP,
`install.sh`, or pkg as a release bridge. Replacing the immutable App leaves
configuration, credentials, and recordings outside the bundle unchanged.
If macOS blocks a first launch of a release marked as not notarized, verify its
official download and signature, then use **System Settings → Privacy & Security
→ Open Anyway**. See [Apple's instructions](https://support.apple.com/102445).

After a whole-App upgrade, open **Components → Background Services**. The two
active owners are `com.yulu.app.host` and `com.yulu.app.capture`; signing and TCC
continue to use the existing Capture identity. For a read-only diagnostic report
without installing a separate CLI or Python:

```bash
"/Applications/Yulu.app/Contents/Resources/runtime/python/bin/python3" \
  "/Applications/Yulu.app/Contents/Resources/runtime/yulu/scripts/doctor.py" --json
```

Expected behavior:

- an enabled/disabled override retained by `launchd` after service
  unregistration does not by itself trigger legacy migration when no legacy
  data root, allowlisted LaunchAgent plist, or loaded legacy job remains;
  unreadable or unexpected `launchctl` observations still fail closed;
- retired services are unloaded and their plist files removed;
- retired active config keys are copied to private timestamped archives before
  removal;
- unfinished historical queue entries are archived without execution; use the
  current recording UI to reprocess a preserved recording explicitly;
- source archives and migration audit files are preserved for inspection;
- only the Host coordinates Agent processing.

Data preparation first verifies the exact legacy copy, then performs offline
configuration and database-schema initialization before starting Host. Final
health validates the prepared schema; a legitimate schema upgrade is not a
reason to roll back. An already committed migration is not repeated after a
manual App replacement: only old App-managed services are retired and current
owners are registered, with an idle-recording guard.

If an initialized runtime rolls back, its transaction-created data, WAL files,
configuration archives and recording-event files are moved into the private
`application-migration/retained-runtime-data/<transaction-id>/` recovery directory
with an identity manifest. Preexisting standard data and the original legacy
root are not moved by that recovery. The retained directory is never an automatic
processing/replay source; keep it until the installed runtime is verified.

Do not delete migration archives until the upgraded runtime and all expected
artifacts have been verified.

If the migration recovery sheet is visible, **Cancel Service Migration** rolls
back the current transaction without pretending it completed. Inspect the
preserved source/audit evidence, correct the blocking condition, then use
**Retry Service Migration**; Retry creates a new attempt linked to the rolled
back transaction. Do not manually edit the journal or databases, and do not
remove the old runtime until the committed state is stable after relaunch.

For the `v0.23.0-rc.19` public-DMG acceptance harness, keep the target ledger
private (`0700` directory, exact `0600` files) and outside any snapshot rollback
boundary. The harness is resumable after logout/login and records only bounded,
secret-safe machine evidence; the operator performs the actual App/UI actions.
Return the unchanged ledger privately to the controller, which binds it to the
public tag/DMG/checksums, runs `gh attestation verify` and `verify_dmg.sh`, and
still reports `formalAcceptance: false` pending #170 human review. CI policy
tests do not perform or stand in for formal public-DMG acceptance.

`yulu update` allows at least 30 minutes for setup because Homebrew and Node can
be slow on a fresh machine. A timeout terminates the entire setup process group,
restores the prior runtime, and reruns that runtime's upgrade setup to repair its
LaunchAgents before returning failure.

## Codex and Claude Code native OAuth classes

Codex and Claude Code connections are OAuth-only. Yulu reads only the
runtime's non-secret authorization class: Codex must report ChatGPT OAuth and
Claude Code must report a Claude subscription login. API-key, Amazon Bedrock,
or unknown authorization is shown as disconnected and cannot reuse an earlier
ready result. The earlier result remains visible as history; current readiness
returns to untested until the required native OAuth login is restored and the
capability is tested explicitly. Use the exact native login remediation shown
by Agent Connection Center; Yulu never changes or copies runtime credentials.
The center launches only the detected runtime's fixed command: `codex login` or
`claude auth login`. It does not accept
arbitrary arguments or inspect the interactive login output. Complete login in
the runtime-owned Terminal session, return to Yulu, refresh status, and then run
the desired capability test explicitly. Launching reauthorization clears only
current in-process readiness because the runtime account may change; non-secret
readiness history remains available for diagnosis. Candidate refresh performs a
read-only native status check and never creates a connection or selection.

On the 2026-08-28 Phase 12 acceptance machine, Claude Code is externally
blocked: its runtime reports API-key authorization rather than a Claude
subscription login, and the current CLI contract cannot prove that managed
hooks are empty or expose exact invocation-provider identity for a Summary
request. Keep Claude Summary fail-closed and marked as an external acceptance
blocker; this does not block direct xAI or Codex selection.

Hermes compatibility is feature-gated rather than inferred from a version
string. `yulu doctor --json` probes the required `serve`, `sessions export`,
`config set`, and toolset command surfaces. Treat a failed
`agent_pipeline.components.hermes_contract` check as an incompatible Hermes
installation and update Hermes before retrying a recording.

## Hermes and OpenClaw

ADR-010 retired Yulu-owned conversation, including the Conversation-only Hermes
and OpenClaw connections. Register Yulu MCP in either Agent and ask about
meetings there; that Agent keeps its own history, model, and connectors.

- Agent Connection Center no longer discovers, tests, or selects them. Rows
  saved for them by earlier versions stay inert in `host.sqlite`.
- Earlier Agent Console history is renamed once to the mode-`0600`
  `agent-sessions.retired.<timestamp>.json` in the Application Support data
  directory and is never read or sent anywhere. Retired conversation settings
  are in `config.legacy-conversation.<timestamp>.json` beside `config.json`.
- Yulu never deletes runtime OAuth, tokens, configuration, or native session
  history.

## Build and codesign native capture

For a development checkout:

```bash
yulu/scripts/build_audio_daemon.sh
```

To pin a signing identity:

```bash
YULU_CODESIGN_IDENTITY="Developer ID Application: Your Name (TEAMID)" \
  yulu/scripts/build_audio_daemon.sh
```

After rebuilding the bundle, reload the installed runtime through the normal
development install path rather than launching multiple capture copies:

```bash
make dev-install
python3 yulu/scripts/doctor.py --json
```

## Operational rules

- Never store live Host SQLite files, task workspaces, tokens, sockets, or event
  inboxes in a cloud-sync directory.
- Never claim a recording task succeeded from Agent prose alone; use Host state.
- Never retry an uncertain external side effect without reconciliation.
- Never add Agent credentials or Yulu's xAI OAuth grant to config or logs.
- Separate capture health, Host durability, selected provider readiness, artifact
  commit, and manual Share Action outcome when diagnosing a user-visible failure.
