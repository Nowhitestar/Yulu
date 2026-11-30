# ADR-014: Compressed recording audio and manual audio cleanup

**Status**: Accepted
**Date**: 2026-11-30
**Amends**: the WAV wording of the durable invariant "Completed recordings are
real absolute WAV paths…" in the repository guide. Capture, completion events
and the recording stem contract are otherwise unchanged.

## Context

`Yulu.app` captures each meeting as 48 kHz, 16-bit, two-channel PCM WAV (left:
microphone, right: system audio). That is about 690 MB an hour, so a library of
a few hundred meetings reaches 100 GB. Once a recording is processed, the WAV is
used only for playback and for an explicit re-transcription; neither needs
lossless PCM. Attendees asked for smaller recordings and a way to clean up
audio, without Yulu deleting anything on its own.

## Decision

1. **Capture stays WAV.** The native capture, the live transcript and live
   notes read the growing WAV, and the completion event names
   `<stem>.wav`. Nothing about capture or the TCC identity changes.
2. **A processed recording is saved as AAC.** When a recording's task reaches
   `completed`, the Host converts `<stem>.wav` to `<stem>.m4a`: AAC-LC, stereo,
   48 kHz, about 96 kbps (roughly 43 MB an hour). It uses the macOS
   `afconvert` encoder, writes a hidden temporary file, checks with `afinfo`
   that the result is AAC with two channels and the WAV's duration, keeps the
   WAV's modification time, renames the result into place and only then removes
   the WAV. Both channels are kept, so local re-transcription still separates
   the attendee from the other side.
3. **The setting can keep WAV.** `audio.archive_format` is `"aac"` by default;
   `"wav"` keeps captured WAVs as they are. It applies to recordings completed
   after it is set; it never converts an AAC file back.
4. **A recording is its stem.** A recording `<title>_YYYYMMDD_HHMMSS` exists
   while it has one of: `<stem>.wav`, `<stem>.m4a`, or `<stem>.audio-removed.json`.
   If both audio files exist (an interrupted conversion), the WAV wins until the
   conversion is verified again. Sidecars keep their `<stem>.*` names.
5. **Never while it is in use.** The Host converts or removes a recording's
   audio only when no task for it is in a current state, no manual action holds
   it, it is not the Core Activation recording still awaiting evidence, and
   the WAV has not been written to in the last two minutes. A conversion that
   fails or is interrupted leaves the WAV in place; the next run cleans up the
   temporary file and tries again.
6. **Re-transcription reads either format.** The `xai` engine reads the file
   with ffmpeg. The `local` engine decodes an AAC file to a temporary WAV
   first, and removes it afterwards. A completion event for a WAV that has
   since been compressed is a duplicate of the existing task, never new work.
7. **Cleanup is manual.** Settings → Recording & summaries → Storage shows how
   much space recordings and dictation audio use and offers three actions, each
   started by the attendee:
   - **Compress earlier recordings**: converts every eligible WAV recording,
     in the background, one at a time at low priority, with progress and
     cancel.
   - **Remove audio of older recordings**: after confirmation, deletes the
     audio of recordings older than the chosen number of days and writes
     `<stem>.audio-removed.json`. Transcripts, summaries, notes and tags stay;
     the recording can no longer be played or transcribed again. A recording
     without a transcript keeps its audio.
   - **Delete dictation audio**: after confirmation, deletes the saved clips in
     the dictation folder. Dictated text is not stored there and is unaffected.

   Yulu never removes audio automatically.

## Ruled out

- **Compressing during capture.** The live transcript, live notes and crash
  recovery read the growing PCM file; capture stays simple and lossless.
- **Converting the backlog automatically on upgrade.** Converting hundreds of
  hours at once is the attendee's call; it is one click in Settings.
- **Deleting audio by age automatically.** Removal is irreversible.
- **FLAC or Opus.** FLAC halves the size; AAC at 96 kbps cuts it by about 94%
  and plays everywhere on macOS. Opus is smaller still but needs a decoder that
  macOS players and the bundled runtime do not all have.
- **Mono.** Mixing the channels would lose the attendee/other-side separation
  that local transcription uses.

## Consequences

- New recordings take about 43 MB an hour once processed; a 100 GB WAV
  library compresses to about 6 GB.
- A compressed recording is lossy: fine for listening and transcription, not a
  lossless master. Attendees who want masters set `audio.archive_format` to
  `"wav"`.
- Tasks created before a conversion keep their WAV `audio_path`; the Host maps
  a missing `<stem>.wav` to the recording's current audio file when it needs the
  audio again.
- The web UI plays `.m4a` as `audio/mp4` and shows when a recording's audio was
  removed. Recording reads, over tRPC and MCP, add `audioPath`, `audioFormat`
  and `audioRemoved`; the older `wavPath` field names the current audio file,
  which may be `.m4a`, and is null once the audio is removed.
