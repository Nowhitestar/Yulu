import { closeSync, lstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/**
 * A recording is its stem, `<title>_YYYYMMDD_HHMMSS` (ADR-014). Its audio is the
 * captured `<stem>.wav` until it is compressed to `<stem>.m4a`; after a manual
 * cleanup only `<stem>.audio-removed.json` remains. Sidecars keep `<stem>.*`.
 */
export type RecordingAudioFormat = "wav" | "m4a";

export const RECORDING_STEM_RE = /^(.+?)_(\d{8})_(\d{6})$/;
export const RECORDING_AUDIO_RE = /^(.+?)_(\d{8})_(\d{6})\.(wav|m4a)$/;
export const AUDIO_REMOVED_SUFFIX = ".audio-removed.json";
const AUDIO_REMOVED_RE = /^(.+?)_(\d{8})_(\d{6})\.audio-removed\.json$/;
const AUDIO_EXTENSION_RE = /\.(wav|m4a)$/i;

/** Formats in the order the Host prefers them: a WAV that still exists wins. */
const FORMATS: readonly RecordingAudioFormat[] = ["wav", "m4a"];

export interface RecordingAudioFile {
  path: string;
  format: RecordingAudioFormat;
}

export interface AudioRemovedRecord {
  removedAt: string;
  format: RecordingAudioFormat | null;
  bytes: number | null;
  durationSeconds: number | null;
  /** The removed file's modification time, which orders the recordings list. */
  mtimeMs: number | null;
}

export interface RecordingEntry {
  stem: string;
  title: string;
  date: string;
  time: string;
  audio: RecordingAudioFile | null;
  audioRemoved: boolean;
}

/**
 * Manual actions and audio conversion that must not overlap on one recording,
 * keyed by stem, with the action's name for the conflict message.
 */
export const recordingActionLocks = new Map<string, string>();

export function isRecordingStem(stem: string): boolean {
  return !stem.includes("/") && !stem.includes("\\") && basename(stem) === stem && RECORDING_STEM_RE.test(stem);
}

/** `<dir>/<stem>.wav` → `<stem>`; also for `.m4a`. Other names stay as they are. */
export function recordingStemOf(audioPath: string): string {
  return basename(audioPath).replace(AUDIO_EXTENSION_RE, "");
}

/** The `<stem><suffix>` file next to a recording's audio, whatever its format. */
export function recordingSidecarPath(audioPath: string, suffix: string): string {
  if (!AUDIO_EXTENSION_RE.test(audioPath)) return audioPath;
  return join(dirname(audioPath), `${recordingStemOf(audioPath)}${suffix}`);
}

export function recordingAudioPath(dir: string, stem: string, format: RecordingAudioFormat): string {
  return join(dir, `${stem}.${format}`);
}

export function audioRemovedMarkerPath(dir: string, stem: string): string {
  return join(dir, `${stem}${AUDIO_REMOVED_SUFFIX}`);
}

function isRegularFile(path: string): boolean {
  try { return lstatSync(path).isFile(); } catch { return false; }
}

/** The recording's audio file: the WAV while it exists, else the AAC file. */
export function recordingAudioFile(dir: string, stem: string): RecordingAudioFile | null {
  for (const format of FORMATS) {
    const path = recordingAudioPath(dir, stem, format);
    if (isRegularFile(path)) return { path, format };
  }
  return null;
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function readAudioRemoved(dir: string, stem: string): AudioRemovedRecord | null {
  const path = audioRemovedMarkerPath(dir, stem);
  if (!isRegularFile(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
    return {
      removedAt: typeof raw.removed_at === "string" ? raw.removed_at : "",
      format: raw.format === "wav" || raw.format === "m4a" ? raw.format : null,
      bytes: finiteOrNull(raw.bytes),
      durationSeconds: finiteOrNull(raw.duration_seconds),
      mtimeMs: finiteOrNull(raw.audio_mtime_ms),
    };
  } catch {
    return { removedAt: "", format: null, bytes: null, durationSeconds: null, mtimeMs: null };
  }
}

/** A recording exists while it has audio or a record that its audio was removed. */
export function recordingExists(dir: string, stem: string): boolean {
  return recordingAudioFile(dir, stem) !== null || isRegularFile(audioRemovedMarkerPath(dir, stem));
}

/**
 * The audio a task should read now. Tasks keep the path they were created with;
 * once a WAV is compressed, its `<stem>.m4a` is the same recording.
 */
export function currentRecordingAudioPath(audioPath: string): string | null {
  if (isRegularFile(audioPath)) return audioPath;
  if (!AUDIO_EXTENSION_RE.test(audioPath)) return null;
  return recordingAudioFile(dirname(audioPath), recordingStemOf(audioPath))?.path ?? null;
}

export function audioContentType(path: string): string {
  return /\.m4a$/i.test(path) ? "audio/mp4" : "audio/wav";
}

/** Every recording in the root of `dir`, one entry per stem. */
export function listRecordingEntries(dir: string): RecordingEntry[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const entries = new Map<string, RecordingEntry>();
  const entry = (stem: string, title: string, date: string, time: string): RecordingEntry => {
    let current = entries.get(stem);
    if (!current) {
      current = { stem, title, date, time, audio: null, audioRemoved: false };
      entries.set(stem, current);
    }
    return current;
  };
  for (const name of names) {
    const audio = RECORDING_AUDIO_RE.exec(name);
    if (audio) {
      const [, title, date, time, format] = audio;
      const path = join(dir, name);
      if (!isRegularFile(path)) continue;
      const current = entry(name.slice(0, -4), title!, date!, time!);
      // The WAV wins while both exist (a conversion not yet verified).
      if (!current.audio || format === "wav") current.audio = { path, format: format as RecordingAudioFormat };
      continue;
    }
    const removed = AUDIO_REMOVED_RE.exec(name);
    if (removed && isRegularFile(join(dir, name))) {
      const [, title, date, time] = removed;
      entry(name.slice(0, -AUDIO_REMOVED_SUFFIX.length), title!, date!, time!).audioRemoved = true;
    }
  }
  return [...entries.values()];
}

/** When the recording started, from its stem (local time), in milliseconds. */
export function recordedAtMs(stem: string): number | null {
  const match = RECORDING_STEM_RE.exec(stem);
  if (!match) return null;
  const [date, time] = [match[2]!, match[3]!];
  const value = new Date(
    Number(date.slice(0, 4)), Number(date.slice(4, 6)) - 1, Number(date.slice(6, 8)),
    Number(time.slice(0, 2)), Number(time.slice(2, 4)), Number(time.slice(4, 6)),
  ).getTime();
  return Number.isFinite(value) ? value : null;
}

export interface WavInfo {
  channels: number;
  sampleRate: number;
  byteRate: number;
  /** Bytes per frame (all channels). */
  blockAlign: number;
  bitsPerSample: number;
  /** Where the PCM samples start in the file. */
  dataOffset: number;
  dataBytes: number;
  durationSeconds: number;
}

/** The PCM layout and length of a WAV from its header, or null if it is not one. */
export function readWavInfo(path: string): WavInfo | null {
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    if (size < 44) return null;
    fd = openSync(path, "r");
    const header = Buffer.alloc(12);
    if (readSync(fd, header, 0, 12, 0) < 12) return null;
    if (header.toString("ascii", 0, 4) !== "RIFF" || header.toString("ascii", 8, 12) !== "WAVE") return null;
    let offset = 12;
    let channels = 0;
    let sampleRate = 0;
    let byteRate = 0;
    let blockAlign = 0;
    let bitsPerSample = 0;
    let dataOffset = 0;
    let dataBytes: number | null = null;
    const chunk = Buffer.alloc(8);
    while (offset + 8 <= size) {
      if (readSync(fd, chunk, 0, 8, offset) < 8) break;
      const id = chunk.toString("ascii", 0, 4);
      const chunkSize = chunk.readUInt32LE(4);
      offset += 8;
      if (id === "fmt " && chunkSize >= 16) {
        const fmt = Buffer.alloc(16);
        if (readSync(fd, fmt, 0, 16, offset) >= 16) {
          channels = fmt.readUInt16LE(2);
          sampleRate = fmt.readUInt32LE(4);
          byteRate = fmt.readUInt32LE(8);
          blockAlign = fmt.readUInt16LE(12);
          bitsPerSample = fmt.readUInt16LE(14);
        }
      } else if (id === "data") {
        // A header patched mid-write can claim more than the file holds.
        dataOffset = offset;
        dataBytes = Math.min(chunkSize, Math.max(0, size - offset));
        break;
      }
      offset += chunkSize + (chunkSize % 2);
    }
    if (!byteRate || dataBytes === null) return null;
    return {
      channels, sampleRate, byteRate, blockAlign, bitsPerSample, dataOffset, dataBytes,
      durationSeconds: dataBytes / byteRate,
    };
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

/** Bytes used by regular files directly in `dir` whose names match. */
export function filesIn(dir: string, match: (name: string) => boolean): { path: string; bytes: number; mtimeMs: number }[] {
  let names: string[];
  try { names = readdirSync(dir); } catch { return []; }
  const out: { path: string; bytes: number; mtimeMs: number }[] = [];
  for (const name of names) {
    if (!match(name)) continue;
    const path = join(dir, name);
    try {
      const stat = lstatSync(path);
      if (stat.isFile()) out.push({ path, bytes: stat.size, mtimeMs: stat.mtimeMs });
    } catch { /* removed meanwhile */ }
  }
  return out;
}

function readExact(fd: number, length: number, position: number): Buffer | null {
  const buffer = Buffer.alloc(length);
  return readSync(fd, buffer, 0, length, position) === length ? buffer : null;
}

/** An MPEG-4 file's length from its movie header (`moov/mvhd`), or null. */
export function mp4DurationSeconds(path: string): number | null {
  let fd: number | null = null;
  try {
    const size = statSync(path).size;
    fd = openSync(path, "r");
    // Walk the top-level boxes to `moov`; `mdat` is skipped by its size.
    let offset = 0;
    let moov: { start: number; end: number } | null = null;
    for (let boxes = 0; offset + 8 <= size && boxes < 64; boxes += 1) {
      const header = readExact(fd, 8, offset);
      if (!header) return null;
      let boxSize = header.readUInt32BE(0);
      const type = header.toString("ascii", 4, 8);
      let headerSize = 8;
      if (boxSize === 1) {
        const large = readExact(fd, 8, offset + 8);
        if (!large) return null;
        boxSize = Number(large.readBigUInt64BE(0));
        headerSize = 16;
      } else if (boxSize === 0) {
        boxSize = size - offset;
      }
      if (boxSize < headerSize) return null;
      if (type === "moov") { moov = { start: offset + headerSize, end: Math.min(size, offset + boxSize) }; break; }
      offset += boxSize;
    }
    if (!moov) return null;
    for (let child = moov.start; child + 8 <= moov.end;) {
      const header = readExact(fd, 8, child);
      if (!header) return null;
      const boxSize = header.readUInt32BE(0);
      if (header.toString("ascii", 4, 8) === "mvhd") {
        const body = readExact(fd, 32, child + 8);
        if (!body) return null;
        const version = body.readUInt8(0);
        const timescale = version === 1 ? body.readUInt32BE(20) : body.readUInt32BE(12);
        const duration = version === 1 ? Number(body.readBigUInt64BE(24)) : body.readUInt32BE(16);
        return timescale > 0 ? duration / timescale : null;
      }
      if (boxSize < 8) return null;
      child += boxSize;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

export function audioDurationSeconds(file: RecordingAudioFile): number | null {
  return file.format === "wav" ? readWavInfo(file.path)?.durationSeconds ?? null : mp4DurationSeconds(file.path);
}
