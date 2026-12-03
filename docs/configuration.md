# Configuration Reference

Yulu reads active configuration from
`~/Library/Application Support/Yulu/config.json`. The Application Runtime creates
it with private per-user defaults. The file contains product preferences, paths,
and Agent selection only; it must not contain Agent or connector secrets.
`~/.config/yulu/config.json` is a legacy, read-only migration input.

The current schema separates the audio engine, Summary Provider, dictation text
provider, live notes provider, and connectors. The explicitly selected audio engine handles the live
transcript, final transcription, and dictation; local is the default and no
capability silently falls back to another provider or model. Yulu owns no
conversation (ADR-010); ask about meetings in your own Agent through Yulu MCP.

## Representative configuration

```json
{
  "audio": {
    "backend": "daemon",
    "output_dir": "~/Movies/Yulu",
    "mic_device": "",
    "silence_threshold": 0.01,
    "silence_duration_sec": 300,
    "half_duplex": true,
    "archive_format": "aac"
  },
  "transcription": {
    "engine": "local",
    "language": "zh",
    "dictation": {
      "text_provider": "none",
      "text_model": "grok-4.6",
      "prompt_slug": "dictation-cleanup",
      "target_language": "English",
      "deadline_sec": 30,
      "timeout_sec": 30,
      "translate_deadline_sec": 30,
      "translate_timeout_sec": 30
    },
    "live_notes": {
      "provider": "xai",
      "model": "grok-4.20-0309-non-reasoning"
    }
  },
  "intelligence": {
    "summary": { "provider": "agent", "model": "runtime-managed" }
  },
  "agent_pipeline": {
    "enabled": true,
    "auto_process_recordings": true
  },
  "llm": {
    "enabled": false,
    "command": null,
    "agent": {
      "provider": "auto"
    }
  },
  "status_agent": {
    "enabled": true,
    "voice_input_mode": "toggle",
    "hotkeys": {
      "dictate": { "key": "Fn", "modifiers": [] },
      "translate": {
        "key": "Fn",
        "modifiers": ["shift"],
        "target_language": "English"
      }
    }
  },
  "calendars": [
    {
      "type": "macos",
      "enabled": true,
      "watch_calendars": []
    }
  ],
  "meeting_detection": {
    "enabled": true,
    "end_prompt": true,
    "interval_sec": 10,
    "stable_sec": 15,
    "prompt_cooldown_sec": 1800
  },
  "ui": {
    "theme": {
      "family": "default",
      "mode": "auto",
      "custom": {
        "light": {},
        "dark": {}
      }
    }
  }
}
```

Unknown keys are generally preserved for forward compatibility, but retired
runtime keys are archived and removed on Host startup.

## `audio`

| Field | Installer value | Meaning |
|---|---:|---|
| `backend` | `"daemon"` | Native `Yulu.app` capture. This is the supported product path. |
| `output_dir` | `~/Movies/Yulu` | Recording content root. The Host accepts completed recordings only from this root. |
| `mic_device` | `""` | Optional native microphone selection. Empty uses the current default. |
| `silence_threshold` | `0.01` | System-audio silence threshold used by capture behavior. |
| `silence_duration_sec` | `300` | After this many seconds with no sound on either the microphone or system audio, Yulu asks whether to stop a meeting recording; dictation stops by itself. |
| `half_duplex` | `true` | Prefer system audio while others speak and microphone during system silence. |
| `archive_format` | `"aac"` | How a recording is kept once its transcript and summary are done: `"aac"` compresses it to `<stem>.m4a` (about 43 MB an hour); `"wav"` keeps the captured WAV (about 690 MB an hour). Capture is always WAV. |
| `echo_cancellation` | `true` | Remove what the speakers played from the microphone channel while recording a meeting. `false` records the microphone as it is. See [Channel timing and echo](#channel-timing-and-echo). |

`mic_device`, `output_dir`, `silence_threshold`, `silence_duration_sec`, and
`echo_cancellation` are read when the next recording starts and do not require
an audio-daemon restart.
The microphone selector is populated by the running native CoreAudio daemon;
an empty `mic_device` keeps the current macOS default input.

Native permission state is not configuration. `Yulu.app` must be allowed under
Microphone and Screen & System Audio Recording in macOS Settings.

### Channel timing and echo

A meeting recording has the microphone on the left channel and system audio on
the right. The two come from different devices, so capture places every chunk
of audio by the time it was captured rather than by the order it arrived:

- Silence in the system audio is recorded as silence. A pause on the other side
  no longer shifts what follows against the microphone.
- A device that runs at another sample rate (44.1 kHz, a Bluetooth headset's
  16 or 24 kHz) is converted to 48 kHz, and a device whose clock runs slightly
  fast or slow is corrected a little at a time, without a click.
- A source that stops delivering (a microphone that is unplugged, system audio
  that stalls) is filled with silence for as long as it is gone.

Without headphones, the microphone also hears the speakers, so the other side
is in both channels. With `echo_cancellation` on (the default), capture uses
the system channel to remove that sound from the microphone channel:

- It only ever subtracts a filtered copy of the system audio, so it cannot
  change your own voice.
- A new estimate of the room is used only after it has cancelled clearly
  better on audio it was not fitted to. While both sides talk, the last proven
  estimate stays in use. With headphones, nothing is proven and the microphone
  is recorded unchanged.
- It needs a few seconds of the other side talking alone before it starts, and
  it removes most of the echo, not every trace: speakers that distort at high
  volume leave some behind. Headphones remain the cleanest recording.
- Speakers with a long delay (some Bluetooth and AirPlay speakers, beyond about
  a quarter of a second) are outside what it can model; the recording is then
  the same as with the setting off.

Echo cancellation adds a small, steady CPU load while a meeting is recorded.
If capture cannot keep up for several seconds, it logs that and records the
rest of the meeting without it.

Dictation records the microphone only and is not affected. The capture log
(`audio_daemon.log`) ends each meeting recording with a
`Capture timeline: …` line that shows whether echo cancellation ran, how many
estimates it adopted, and how often a source had to be re-placed
([what the fields mean](operations.md#the-other-side-is-heard-twice-in-a-recording)).

### Recording audio storage

Yulu always records 48 kHz stereo WAV: the left channel is the microphone, the
right channel is system audio. With `archive_format: "aac"` (the default), the
Host converts a recording to AAC at about 96 kbps once its task completes
(ADR-014). It uses the macOS `afconvert` encoder, checks the result with
`afinfo` (AAC, two channels, the same length), keeps the recording's file time,
and only then removes the WAV. If a conversion fails or the Host stops part
way, the WAV stays and the next start finishes or retries it. Both channels are
kept, so playback and transcribing again work as before; the `local` engine
decodes an AAC file to a temporary WAV first.

A recording is identified by its stem. Its audio is `<stem>.wav` until it is
compressed, then `<stem>.m4a`. After a manual cleanup only
`<stem>.audio-removed.json` remains, next to the transcript, summary and notes.

**Settings → Recording & summaries → Storage** shows what recordings and
dictation clips take and offers three actions, each started by you:

- **Compress earlier recordings** converts every WAV recording that is not in
  use, one at a time in the background, with progress and **Stop**.
- **Remove audio of older recordings** deletes the audio of recordings older
  than the number of days you choose, after a confirmation that names how many
  and how much. Transcripts, summaries and notes stay; recordings without a
  transcript keep their audio.
- **Delete dictation audio** deletes the clips saved in
  `<recordings root>/Dictation/`. What you dictated stays in the dictation
  history.

Yulu never removes audio on its own. Nothing is converted or removed while a
task, a manual action or the capture still uses the recording.

## `agent_pipeline`

This section controls durable recording work, not an AI implementation.

| Field | Default | Meaning |
|---|---:|---|
| `enabled` | `true` | Master switch for automatic recording processing. When false, durable Agent work pauses in `awaiting_policy`; the separately selected audio engine remains available for transcription and dictation. |
| `auto_process_recordings` | `true` | Accept completed recordings and dispatch automatic tasks. When false, recordings remain saved, automatic work pauses, and explicit manual processing stays available. |
| `notion_destination` | `"Yulu Meeting"` | Legacy human-readable destination hint retained for migration. It cannot trigger sharing and is not a credential or database secret. |

Recording Processing always ends after the transcript and summary are durably
committed. The retired `auto_send_notion` compatibility setting is archived and
removed on upgrade and cannot authorize an external write. Sharing begins only
from a new explicit manual Share Action.

The switches have deliberately different scope. `enabled=false` pauses recording
processing at `awaiting_policy`; it does not disable the independently selected
audio engine. `auto_process_recordings=false` pauses only automatic intake and
automatic dispatch. Explicit transcription and dictation remain available, and
choosing a manual summary action for an automatic `awaiting_policy` task promotes
the recording into a new explicit manual summary task after retiring the paused
automatic work.

## `intelligence`

`summary` is the only provider/model selection. `agent`
uses an explicit Agent Connection Center selection in the form
`{ "provider": "agent", "connectionId": "…", "model": "exact-model" }`.
Codex and Claude Code therefore keep both the exact connection ID
and exact tested model; `runtime-managed` is only a legacy compatibility value,
not proof that a current connection is ready. `xai` stores the exact configured
model name and resolves to the direct xAI connection. Summary tasks snapshot
the connection/provider/model identity at creation, so later settings changes
affect only new work. No credential belongs in the object; persisted tasks store
only non-secret credential class/source identities such as `runtime-oauth`,
`oauth`, or `api-key`. Codex and Claude Code readiness evidence also records only a
non-secret authorization class. Codex accepts `chatgpt`; Claude Code accepts
`claude-subscription`. An observed `api-key`, `amazon-bedrock`, or unknown class
does not satisfy their Runtime-owned OAuth contract and invalidates current
readiness without deleting historical evidence.

When a pinned Summary Provider is unavailable after transcript commit, the task
enters `awaiting_provider` and stays there until an explicit same-provider retry.
Yulu never rewrites the existing snapshot from current settings.

Both automatic and manual xAI summaries use only the snapshotted instructions
and the committed transcript. Requests use the exact pinned model with response
storage disabled; the returned Markdown must pass Host staging validation before
the transcript/summary pair and artifact provenance are committed.

`intelligence.conversation` is retired (ADR-010). An upgrade archives it with
the other retired conversation settings (`agent_console`,
`transcription.dictation.voice_chat_scope` and `cleanup_model`, and
`status_agent.hotkeys.voice_chat`) to a mode-`0600`
`config.legacy-conversation.<timestamp>.json` beside `config.json`, removes them
from the active file, and rejects later writes of those keys. Earlier Agent
Console history in `agent-sessions.json` is renamed once to a mode-`0600`
`agent-sessions.retired.<timestamp>.json` and never read again.

## `transcription`

One explicit Yulu audio engine handles the live transcript, final transcription,
and dictation. A complete live transcript from that engine becomes the final
transcript; otherwise the same engine transcribes the file once. The default is local and there is no automatic fallback.

| Field | Installer value | Meaning |
|---|---:|---|
| `engine` | `"local"` | `local` or `xai`; the selected value is used exactly for all audio transcription paths. |
| `language` | `"zh"` | `zh`, `en`, `ja`, or `auto`. Japanese requires the `xai` engine; Settings rejects the unsupported `local` + `ja` combination. |
| `dictation.cleanup_enabled` | `true` | Independent auto-cleanup switch; turning it off preserves the chosen level. Cleanup runs only through the dictation text provider below; local dictation stays on-device. |
| `dictation.text_provider` | `"none"` | `none` keeps recognized text as-is; `xai` sends dictated text to xAI for cleanup and quick translation. It applies only with the `xai` audio engine and after the dictated-text disclosure is accepted in Voice settings. An upgrade sets `xai` only where the retired xAI Conversation selection already did this. |
| `dictation.text_model` | `"grok-4.6"` | Exact xAI text model for dictation cleanup and quick translation. Voice settings offer `grok-4.20-0309-non-reasoning` (fast) and `grok-4.6` (standard); an upgrade keeps the model that was in effect. Summary models are unaffected. |
| `dictation.cleanup_level` | `"medium"` | `light` removes fillers/repeats and fixes grammar; `medium` joins fragments and removes redundant wording; `heavy` adds natural paragraph breaks and uses numbered points only for clear enumerations, preserving the speaker's voice and meaning. Legacy `none` remains an opt-out. |
| `dictation.style` | `"casual"` | `formal` uses full punctuation and normal capitalization; `casual` reduces punctuation; `very_casual` also lowercases ordinary English sentence starts while preserving proper names and code. Applies when cleanup is enabled. |
| `dictation.prompt_slug` | `"dictation-cleanup"` | Legacy compatibility only: `none` retains an existing cleanup opt-out. Normal dictation no longer loads a prompt template. |
| `dictation.translate_prompt_slug` | `"dictation-translate"` | Legacy compatibility only; ignored. Quick translation uses built-in rules and the selected target language. |
| `dictation.target_language` | `"English"` | Default target for dictation translation. |
| `dictation.context_limit` | `240` | Legacy compatibility only; ignored. Built-in translation rules are not truncated. |
| `dictation.deadline_sec` | `30` | End-to-end post-capture budget used by installed shortcuts. |
| `dictation.timeout_sec` | `30` | Host/Agent request budget used by installed shortcuts. |
| `dictation.translate_deadline_sec` | `30` | Translation-specific deadline override. |
| `dictation.translate_timeout_sec` | `30` | Translation-specific request override. |

Dictation cleanup is a bounded text transform in the Host using the existing
stateless xAI client. It sends only the current utterance and matching glossary
entries, with no meeting retrieval, history or tools. It requires
`text_provider: "xai"` and the accepted dictated-text disclosure and never
switches providers. Cleanup allows 8 seconds
for up to 500 characters, adding 2 seconds per additional 500 characters up to
20 seconds within the remaining dictation deadline; setting `prompt_slug` to
`"none"`, `cleanup_enabled` to `false`, or `cleanup_level` to `"none"` disables it.
Short phrases are also cleaned. Supported Grok 4.5/4.6 dictation requests use
low reasoning effort; summary requests are unaffected.
Cleanup and translation use the exact `text_model` over the existing authorized
xAI connection; failures retain the original text, without retrying against a
different model.
During normal xAI dictation, completed sentence groups of at least 240 characters
can be edited while the next sentence is spoken. The unfinished tail is previewed
only after at least 650 ms of microphone silence. Completed paragraphs are reused
when their exact source, preceding context, model, preferences and matched terms
still agree. Only the new tail needs editing at stop. A changed source paragraph
invalidates that paragraph and all later ones; explicit cross-paragraph correction
cues trigger full-text editing so earlier text is not blindly kept. Requests are
bounded to one per 1.5 seconds, one in flight, and 64 previews per recording.
Each segment receives at most 2,000 characters of earlier edited text as reference,
never as instructions. The combined result is inserted once after finalization.
Previews stay in memory and are discarded on cancellation, a new session, or
60 seconds after finalization. Translation, local transcription,
and disabled cleanup do not send previews. Local history records whether cleanup
was reused, its overlap time, stop-to-result time, and insertion time.
Normal dictation uses cleanup level and style directly, without loading legacy
dictation templates. Quick translation uses the same dictation text provider,
`text_model`, and fixed translation rules; it requires the same disclosure and
has no legacy Agent CLI fallback. Translation failure preserves recognized text in history and the recovery
panel, without automatically pasting untranslated text. All modes are fixed when
the recording starts; neither a different stop shortcut nor a prior failed session
can change that recording's mode. Text editing receives only glossary entries
matching the current utterance. Voice-input STT sends no global glossary hints,
including its batch fallback; meeting processing retains its glossary behavior.
Heavy cleanup preserves context, concrete examples, distinct requests, negations,
uncertainty and the speaker's perspective. It reorganizes the dictation without
answering its questions or adding solutions. Explanations, opinions and narratives
remain prose, with paragraph breaks at changes of thought. Only clear enumerations
of questions, requests or parallel items use numbered points, with any useful
introduction retained. Independent questions joined by repeated conjunctions also
become a list, even without spoken numbering. Awkward speech and overlapping
hedges are condensed while retaining meaningful uncertainty and all distinct
details. A short coherent utterance stays a paragraph; existing
sensible paragraphs and lists are preserved. It does not add topic labels or
headings or impose a fixed number of points. Sparse-punctuation styles still
retain the punctuation needed to keep long passages readable.
The utterance is passed as quoted JSON data, and obvious Chinese-to-English
language changes are rejected rather than silently inserted.
Translation skips normal cleanup. Failures retain the text,
with the failure reason and timing in local history. The Voice Input page exposes
the original alongside the final text, with separate copy actions.

Meeting xAI streams include glossary keyterms. Voice-input streams use microphone
PCM only, with no silent system channel. Per-source PCM energy rejects transcript
events wholly inside silence, and checks word intervals when supplied by the
provider. This sanity check is not a substitute for acoustic recognition accuracy.
On stop, voice input requests Finalize and audio.done. It can finish early only
when an utterance final covers the last voiced audio and no partial remains;
otherwise it waits for transcript.done under the existing deadline. Reconnect
replay keeps the correct mono/stereo format. Startup/finalization are bounded and
cancellation clears the matching session.
Automatic insertion reports success only after Accessibility read-back confirms
the text. If insertion cannot be verified, the text is kept on the clipboard for
manual paste.

The Host accepts on-demand audio only from the configured recordings directory
or `~/Library/Application Support/Yulu/dictation`, and only as a valid absolute
WAV path.

Settings → AI Providers is the authoritative Agent Connection Center.
xAI is connected there using Grok CLI-compatible OAuth or an API key the user
explicitly chooses. OAuth tokens and API keys stay
in separate macOS Keychain items; neither is a configuration field or browser
read-back value. OAuth remains primary while present, and an OAuth or entitlement
failure never causes an automatic switch to the saved API key. The page records
separate real-request readiness for transcription and summary.
Opening or deep-linking it performs status inspection only; it does not
implicitly run a capability probe or model request.
Discovery remains non-mutating: it creates Connection Candidates but never
selects an Agent or capability. If a supported runtime is missing, install it
or make it visible on the Yulu Host PATH. Agent Connection Center can open that
runtime's fixed native login command in Terminal; after login, return and
refresh its non-secret native status before explicitly connecting and selecting
a capability. Starting reauthorization invalidates current readiness without
deleting history. Yulu does not read, parse, or copy the runtime's OAuth token
files. Claude Summary remains unavailable unless one isolated invocation proves
both the exact provider and model; missing provider evidence is not readiness.
Upgrades archive and remove the retired `transcription.xai_credential_source`
field; Hermes/OpenClaw credentials are not imported or deleted.

Hermes and OpenClaw are not Agent Connections (ADR-010). Agent Connection
Center neither offers nor tests them, and they are never Summary providers.
They reach Yulu as MCP clients (`yulu mcp install`, or the bundled
`provision.mcp` command for DMG installs; see `docs/operations.md`). Rows saved
for them by earlier versions stay inert.

### `transcription.live_notes`

Live notes have their own selection and disclosure (ADR-012). They are on by
default (ADR-013), but the Host sends nothing until the
`xai-live-notes-v1` disclosure was accepted once and xAI is connected. They are
separate from the dictation text provider and the Summary Provider, and they
work with either audio engine.

| Field | Installer value | Meaning |
|---|---:|---|
| `live_notes.provider` | `"xai"` | The default, also when the key is missing. With `xai`, new transcript text, your notes and matching glossary entries go to xAI while a meeting is recorded, but only with a connected xAI credential and the accepted `xai-live-notes-v1` disclosure; until then nothing is sent and Settings → Recording & summaries shows the disclosure with **Accept and start** and **Turn off live notes**. Accepting saves `xai` explicitly. An explicit `none` turns live notes off and keeps meeting text on the Mac; your own notes are still saved. No migration rewrites an existing value. Audio is never sent. |
| `live_notes.model` | `"grok-4.20-0309-non-reasoning"` | Exact xAI text model for live notes, chosen for speed. It is never replaced by another model on failure. |
| `live_notes.language` | interface language | `zh` or `en`: the language of new live notes. The panel can switch it for one recording. |

Each update carries the previous notes, the transcript text added since the last
update (at most 12,000 characters), a short recent window, your notes, the
language and matching glossary entries. Requests have no tools or history and
response storage is turned off. When a requirement is missing, the Host sends
nothing and the panel names the missing step: `provider_off` (turned off),
`needs_disclosure` or `needs_connection`. A failed update keeps the earlier
notes. See "Live notes" in `docs/operations.md`.

`transcription.captions` (live-caption translation, ADR-011) is retired. An
upgrade archives it with mode `0600` to
`config.legacy-transcription.<stamp>.json` and removes it, and writes to it are
rejected.

Removing the xAI connection clears the live notes disclosure along with the
other xAI receipts.

## `llm`

`llm` is legacy migration input. It does not select transcription, summaries,
dictation text, or live notes: those use `transcription.engine`,
`intelligence.summary`, `transcription.dictation.text_provider`, and
`transcription.live_notes.provider`.

| Field | Default | Meaning |
|---|---:|---|
| `enabled` | `false` | Keep the retired general-Agent path disabled. |
| `command` | `null` | Legacy general-Agent argv, read only to migrate an earlier explicit selection. |
| `agent.provider` | `"auto"` | Legacy general-Agent hint, read only during migration. Supported connections are selected explicitly in AI Providers. |

If the pinned Summary Provider is unavailable, a recording transcript remains
committed while its summary task waits in `awaiting_provider`.

To pause automatic recording processing, set `agent_pipeline.enabled=false`.
The live transcript, transcription, and dictation remain controlled by the selected
audio engine. `llm.enabled` controls only the legacy general-Agent path.

Credentials, OAuth state, connector tools, and actual connection settings
belong to the Agent. The legacy `agent_pipeline.notion_destination` value cannot
independently trigger sharing. A manual Share Action pins its destination separately.

## Sharing configuration

Settings → Sharing is the authoritative destination and Test Share surface. It
selects a Supported Agent Connection independently from `intelligence.summary`,
discovers connector targets with a read-only
operation, and reports Connector Readiness only after a separate bounded probe.
A suggested target remains unconfigured until the user explicitly saves it and
the Host reads back the exact destination. Notion discovery stores the exact
structured `notion_create_pages` parent (`{"page_id":"..."}` or
`{"data_source_id":"..."}`), not a matching page title or nested hint.
Structured parent objects and their JSON-string representation normalize to the
same saved identity; malformed or ambiguous parents are not suggested. A Notion
page link or page ID can also be pasted directly; saving converts it to an
explicit page parent and reads that value back. Page titles, malformed IDs and
untrusted URLs are rejected before sending. Saving alone never creates a page.
A shared Notion page can include only the fixed required title `Yulu Share`, never an inferred
meeting title or additional properties. The approved content remains unchanged.

Sharing connector calls use the connector model saved when the selected
Connection was created (stored as its `conversationModel` setting, which is part
of the revision Test Share receipts are bound to). They pass that exact model to
the CLI instead of inheriting the CLI's mutable global default. A connection
without a model stops before execution; remove and re-add it to choose another
model. There is no implicit model fallback.
Codex connector operations use low reasoning for bounded configuration and
receipt work, without changing the user's global CLI settings.
Notion Apps bridge names are recognized only within the exact Notion namespace;
discovery is limited to one recent-page list (limit 10) or a basic Yulu search,
not shared/private/favorite-page enumeration. Tool lifecycle updates sharing the
same call ID count as one operation; distinct writes never collapse together.

On macOS, runtime scanning also offers Codex CLIs already bundled in the Codex
or ChatGPT desktop App. An alternate path remains a candidate even when a PATH
CLI is connected. Choosing it is explicit, performs the normal runtime/OAuth
status validation and uses the exact model entered; scanning alone never
switches the active runtime or installs/upgrades any global program.

Sharing Readiness additionally requires a freshly confirmed Test Share that
contains only Yulu's connection-verification message. The selected Agent must
then read the external object back through the connector and prove that its
destination, exact content, and receipt match. Connector credentials remain
owned by the selected Agent runtime; Yulu persists only the non-secret
connection, connector, destination, receipt identity, and per-attempt status in
the Host database. Codex runs these operations from a short-lived project that
contains only Yulu's guard, empty config marker, and non-secret audit file while
inheriting the unchanged user `CODEX_HOME`, auth, and connector configuration.
Yulu passes the guard as a per-invocation `PreToolUse` hook overlay because that
is the Codex 0.144.4 path proven to load without mutating persistent trust or
configuration. The hook runs for every tool call: foreign tools are denied before
execution, read phases permit only their explicit read allowlist, and the write
phase permits one selected-connector tool only when its structured destination
and single approved payload match exactly (plus the fixed Notion title). That authorization is
consumed atomically before execution, so a second write in the same Test Share
is denied before it can reach the connector. Before starting any connector
turn, Yulu also requires `codex features list` to report exactly
`hooks stable true`; experimental, disabled, or unavailable hooks fail closed.
Yulu never copies MCP `env`,
`env_vars`, `http_headers`, or `env_http_headers` into the project. A missing,
unsupported, or bypassed hook fails the operation closed.

Codex 0.144.4 can still initialize other servers inherited from its runtime
configuration; it does not expose a credential-safe selected-server-only switch.
Yulu intentionally does not inspect or reconstruct the credential-bearing MCP
inventory. Those foreign servers remain unusable by this operation because the
pre-tool guard denies every non-selected tool call before execution.

Codex connector calls have a bounded 60-second initialization allowance in
addition to their operation deadline: runtime-owned plugin, skill and MCP setup
can otherwise consume the whole readiness probe before `SessionStart`. A timeout
remains a failure, and an uncertain write remains fenced rather than retried.
Yulu preserves structured `turn.failed` errors ahead of secondary hook/audit
diagnostics, distinguishing a CLI/model incompatibility, a timeout, unavailable
hooks and an unproven guard. It does not change the selected model or credentials
to recover. Hook availability alone does not prove the CLI supports that model.

Discovery, access, write, and read-back results are accepted only when the Agent
session contains a successful selected-connector tool call. Write/read-back
evidence must prove the destination, full content, and receipt identity rather
than matching substrings. Transport failures and partial outcomes are rejected.
Standard MCP text envelopes are decoded only when they contain one structured
JSON result. Notion's current fetch envelope is parsed for the actual page URL,
direct parent in its ancestor path, and full enhanced-Markdown content. Only UUID
hyphen/case, trusted page-link presentation, and Notion's discarded empty
paragraph separators normalize; code whitespace, content order, additions and
omissions do not. Conflicting IDs, truncated or unknown blocks, malformed page
wrappers and parent-title hints cannot verify a receipt. Notion's native page
verification state and words such as "error" in the document are not transport
statuses. The Host validates the tool facts and preserves the original receipt;
model-authored JSON cannot substitute for or override that proof. An interrupted or
unverifiable write is fenced as an Unknown Outcome across Host restarts; a hook
feature rejection or guard denial proven to occur before authorization is an
ordinary failed attempt, not an Unknown Outcome. An unknown attempt
cannot be retried until the user reconciles a verified receipt or abandons that
attempt. Each confirmation creates one durable client action ID, making request
replay idempotent, and a prior verified Test Share requires a duplicate-write
confirmation before another is sent. Sharing Readiness also requires a current
Connector Readiness proof for the selected connection revision.

The Unknown Outcome fence is intentionally snapshot-scoped, not global: it
prevents a duplicate external effect for the same Agent Connection, Connector,
explicit destination, and fixed Test Share content. Selecting and saving a
different snapshot creates a different external-effect target; returning to the
old snapshot restores its unresolved fence.

## `status_agent`

The menu-bar Agent exposes recording state and global shortcuts. Hotkey modifiers
are `fn`, `cmd`, `shift`, `alt`, and `ctrl`. The four sided modifiers also accept
`left_` and `right_` prefixes. The default shortcuts are:

- `Fn`: dictation;
- `Fn+Shift` (either Shift): translation.

The earlier `Fn+Space` voice-question shortcut is retired. An upgrade archives a
`voice_chat` entry left in an existing config and removes it.

Standalone modifier keys include `Fn`, `Command`, `Shift`, `Option`, and `Control`.
Use names such as `LeftCommand` or `RightOption` for an exact side. Existing
custom shortcuts are preserved. Voice Input settings can record a shortcut or
select its keys, and restore both defaults without changing the translation
language. Overlapping shortcuts are rejected.

Use `yulu status-agent hotkeys` to inspect the effective values.

`voice_input_mode` defaults to `"toggle"`: press once to start and again to
finish. Modifier-only toggle shortcuts fire on release to disambiguate Fn from
Fn combinations. The optional `"hold"` mode starts on key down (after a 200 ms
chord-selection window for modifier-only keys) and finishes on key release.
A release before capture starts queues one stop after
confirmation; repeated key events cannot start another recording. Canceling
clears the pending gesture, and callbacks from an older command cannot restore
its overlay. Both modes are available in Voice Input settings.

Onboarding and Voice Input settings show live microphone, system-audio, input,
and optional notification access. Fn and sided shortcuts use the App's native
event tap and require its input permission. On macOS 27 the permission is called
Device Control and Data Access; earlier versions call it Accessibility. Returning
from System Settings refreshes the checks. Opening a settings pane never marks
access granted. Existing installations receive a dismissible reminder when access
is missing, without resetting completed onboarding work.

System-audio access is the result of the latest native startup probe or capture
attempt, separate from whether system audio is currently being captured. Mic-only
dictation preserves that access result. A subsequent failed check invalidates the
result and displays "Check failed" instead of assuming macOS denied permission.
Status refreshes read these observations without opening an audio device or
requesting permission; an external permission change is confirmed by the next
native probe or capture attempt. Notifications read the authorization of `Yulu`
itself; permission previously granted to `Yulu Status Agent` does not transfer.

The native voice panel follows the system light/dark appearance. While recording,
it shows the input level, finish and cancel controls. Verified insertion closes
the panel immediately. A dispatched paste that cannot be read back gets only a
brief neutral notice; it does not open a copy panel or retry insertion. A known
failure retains the Copy Text recovery panel. The complete text remains in local
dictation history even if the destination application or clipboard fails.

## Calendars and meeting detection

Calendar/window detection exists only to decide when to offer native capture.
Yulu does not reach calendars through an Agent connector.

The recommended calendar source is `type: "macos"`, which reuses calendars
already visible in macOS Calendar. `watch_calendars` may be empty for all visible
calendars or contain explicit names. `meeting_detection` controls window polling,
stability, and cooldown for recording prompts.

### Asking whether to stop when a meeting ends

Yulu never stops a meeting recording on its own; it asks. **Keep recording**
is the default button and the Escape answer, and a question that is not
answered leaves the recording running. Only one such question is on screen at a
time. Yulu asks when:

- **The meeting window closed** (`meeting_detection.end_prompt`, default
  `true`; **Settings → Meeting reminders → Ask to stop when the meeting
  ends**). While recording, the meeting detector remembers each meeting window
  it sees, such as a Zoom or Tencent Meeting call window, a Google Meet tab or a
  WeChat call. When one of them has been gone for `end_window_grace_sec`
  (default `20`) and the other side has been quiet for `end_quiet_sec`
  (default `30`), it asks. Requiring both keeps a tab switch or a minimised
  window during a conversation from counting. It asks about a window once and
  not more often than every `end_prompt_cooldown_sec` (default `600`). The
  detector needs window titles; with only a visible app name it does not guess.
- **There has been no sound for a while**: both the microphone and system
  audio below `audio.silence_threshold` for `audio.silence_duration_sec`
  (default 300 seconds).
- **The scheduled end time passed** for a recording started from a calendar or
  meeting prompt; keeping the recording asks again 30 minutes later.

The meeting detector runs when either `meeting_detection.enabled` (prompts to
record) or `meeting_detection.end_prompt` is on.

Interactive calendar reasoning and other connector actions belong to the selected
general Agent.

## App icons

**Settings → General** controls `ui.show_dock_icon` and `ui.show_menu_bar_icon`.
Both default to `true` and apply without restarting the App or capture services.
Hiding the Dock icon also removes Yulu from Command-Tab. Hiding the menu bar icon
keeps recording, reminders, and voice shortcuts running; it does not change
`status_agent.enabled`. Even with both icons hidden, reopen Yulu from Spotlight
or Applications to access Settings and restore them.

## Menu bar calendar

The menu bar menu starts with your calendar, read from the week of meetings the
calendar service keeps in `schedule.json`:

- the meeting under way (or one starting within the hour), with how long until
  it ends or starts, **Join … Meeting** when the event has a Google Meet, Zoom,
  Teams, Tencent Meeting, Feishu, Webex or DingTalk link, and **Record This
  Meeting**;
- the rest of today and the next two days that have meetings, eight rows at
  most. Each row's submenu shows the time, the calendar and the join link.

All-day events are left out. With a macOS calendar the bar beside each meeting
uses the calendar's colour.

`status_agent.upcoming_meeting_minutes` (default `30`, `0`–`120`, `0` turns it
off) sets how many minutes before a meeting the menu bar shows its title next to
the icon, for example `Design review · in 12 min`, and then `· now` until it
ends. Long titles are shortened so the text never takes more than 180 points.
**Settings → General → Show the next meeting in the menu bar** offers Off, 10,
15, 30 and 60 minutes.

Dictation and translation are started with their shortcuts; the menu no longer
lists them or recent recordings.

## Open at login

**Settings → General → Open at login** adds Yulu as a macOS login item. It is
not stored in `config.json`: macOS owns it, the switch reads it back, and
**System Settings → General → Login Items** shows and changes the same item. It
is off until you turn it on, and only the App installed in `/Applications`
offers it. Opened at login, Yulu starts its menu bar controls and loads its
window in the background without showing it; click the Dock icon or open Yulu
from the menu bar to see it. If macOS asks for approval, the row links to Login
Items. The Host and Capture background services are separate login items that
the App registers itself; this switch does not change them.

## Themes

`ui.theme.family` is `default`, `ayu`, `paper`, or `custom`.
`ui.theme.mode` is `auto`, `light`, or `dark`. Custom light/dark token maps are
optional and may override wallpaper, surfaces, edges, text, muted text, accent,
and semantic colors.

## Automatic migration of retired settings

When the Host opens the config, it performs one-way, auditable retirement:

- old inference settings are copied to
  `config.legacy-transcription.<timestamp>.json` and removed from the active
  `transcription` object; the retired `realtime_captions` block and Hermes audio
  service fields are archived in the same file and removed as well;
- old Yulu-owned external-delivery settings are copied to
  `config.legacy-connectors.<timestamp>.json`; destination hints and explicit
  Notion opt-in are projected into the Agent-native fields before the active
  blocks are removed;
- archives are written with mode `0600` and are not active runtime inputs.

The settings API rejects attempts to write a retired inference field. Do not copy
archived keys back into `config.json`.

## Validation and safety

Validate syntax without exposing the file contents:

```bash
python3 -m json.tool "$HOME/Library/Application Support/Yulu/config.json" >/dev/null
yulu doctor --json
```

Operational guidance:

- Keep `config.json`, `mcp-token.json`, `host.sqlite`, and task workspaces out of
  Git and cloud-sync folders.
- Store Agent and connector credentials in the Agent's own credential store.
- Prefer the Settings UI or Yulu commands for updates; the Host performs atomic
  writes and rejects stale concurrent edits.
- After changing Agent availability or pipeline settings, restart the Host with
  `yulu restart` and verify `yulu doctor --json`.
