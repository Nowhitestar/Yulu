import { spawn } from "node:child_process";
import { createReadStream, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { setPriority } from "node:os";
import { basename, join } from "node:path";
import { envWithFallbackPath, resolveExecutable } from "./executables.js";
import { mp4DurationSeconds, readWavInfo, type RecordingAudioFormat, type WavInfo } from "./recordingAudio.js";

/**
 * The waveform a recording page draws, computed once on the Host so the page
 * never downloads and decodes a whole recording before it can play it. The
 * page streams the audio itself with range requests.
 */
export interface Waveform {
  /** Seconds of audio the peaks cover. */
  duration: number;
  /**
   * Peak magnitude, 0…1, for each of `WAVEFORM_POINTS` equal stretches:
   * [microphone, system] for a recording, one channel for mono audio.
   */
  peaks: number[][];
}

export interface WaveformAudio {
  path: string;
  format: RecordingAudioFormat;
}

/**
 * Peaks for each channel. The player is a few hundred pixels wide and draws a
 * bar every 4 px, so this is several times what it can show.
 */
export const WAVEFORM_POINTS = 1200;
/** Compressed audio is decoded at this rate for its peaks; enough for a picture. */
export const DECODE_SAMPLE_RATE = 8000;
const CACHE_VERSION = 1;
const MEMORY_ENTRIES = 16;
const DECODE_TIMEOUT_MS = 10 * 60_000;

/** Decoded 16-bit little-endian PCM at `sampleRate`, `channels` interleaved. */
export type PcmDecoder = (
  path: string,
  options: { sampleRate: number; channels: number; signal: AbortSignal },
) => AsyncIterable<Buffer>;

/** Decodes with the ffmpeg the App bundles, behind everything else on the Mac. */
export const ffmpegPcmDecoder: PcmDecoder = async function* (path, { sampleRate, channels, signal }) {
  const child = spawn(resolveExecutable("ffmpeg"), [
    "-v", "error", "-nostdin", "-i", path, "-vn", "-map", "0:a:0",
    "-ac", String(channels), "-ar", String(sampleRate), "-f", "s16le", "-acodec", "pcm_s16le", "pipe:1",
  ], { env: envWithFallbackPath(), stdio: ["ignore", "pipe", "pipe"], signal });
  if (child.pid) { try { setPriority(child.pid, 15); } catch { /* best effort */ } }
  const timer = setTimeout(() => child.kill("SIGKILL"), DECODE_TIMEOUT_MS);
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (text: string) => { if (stderr.length < 4_000) stderr += text; });
  const exited = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => resolve(code));
  });
  try {
    for await (const chunk of child.stdout) yield chunk as Buffer;
    const code = await exited;
    if (code !== 0) throw new Error(`ffmpeg could not decode the audio${stderr.trim() ? `: ${stderr.trim().split("\n").pop()}` : ""}`);
  } finally {
    clearTimeout(timer);
    if (child.exitCode === null) child.kill("SIGKILL");
  }
};

/** Running maxima of |sample| per channel over `points` equal stretches of `frames`. */
class PeakAccumulator {
  readonly peaks: Float32Array[];
  private readonly points: number;
  private frame = 0;
  private bucket = 0;
  private nextBoundary: number;

  constructor(private readonly frames: number, channels: number, points = WAVEFORM_POINTS) {
    // Audio shorter than the number of points gets one point per frame.
    this.points = Math.max(1, Math.min(points, frames));
    this.peaks = Array.from({ length: channels }, () => new Float32Array(this.points));
    this.nextBoundary = this.boundary(1);
  }

  private boundary(bucket: number): number {
    return bucket >= this.points ? Number.POSITIVE_INFINITY : Math.ceil((bucket * this.frames) / this.points);
  }

  /** Interleaved 16-bit frames; `samples.length` is a whole number of frames. */
  add(samples: Int16Array, channels: number): void {
    const used = this.peaks.length;
    const count = Math.floor(samples.length / channels);
    let index = 0;
    while (index < count) {
      while (this.frame >= this.nextBoundary && this.bucket < this.points - 1) {
        this.bucket += 1;
        this.nextBoundary = this.boundary(this.bucket + 1);
      }
      // Every frame until the next stretch starts belongs to this one; the
      // last stretch also takes anything past the expected length.
      const end = this.bucket === this.points - 1
        ? count
        : Math.min(count, index + Math.max(1, this.nextBoundary - this.frame));
      for (let channel = 0; channel < used; channel += 1) {
        let max = this.peaks[channel]![this.bucket]!;
        for (let at = index * channels + channel, stop = end * channels; at < stop; at += channels) {
          const value = samples[at]!;
          const magnitude = value < 0 ? -value : value;
          if (magnitude > max) max = magnitude;
        }
        this.peaks[channel]![this.bucket] = max;
      }
      this.frame += end - index;
      index = end;
    }
  }

  result(): number[][] {
    return this.peaks.map((channel) => Array.from(channel, (value) => Math.round((value / 32768) * 10_000) / 10_000));
  }
}

/** Feeds byte chunks of interleaved 16-bit PCM to `accumulate`, a whole frame at a time. */
async function readFrames(
  chunks: AsyncIterable<Buffer>,
  channels: number,
  accumulate: (samples: Int16Array) => void,
): Promise<void> {
  const frameBytes = channels * 2;
  let carry: Buffer | null = null;
  for await (const raw of chunks) {
    let chunk: Buffer = carry ? Buffer.concat([carry, raw]) : raw;
    carry = null;
    const whole = chunk.length - (chunk.length % frameBytes);
    if (whole < chunk.length) carry = Buffer.from(chunk.subarray(whole));
    if (whole === 0) continue;
    if (chunk.byteOffset % 2 !== 0) chunk = Buffer.from(chunk.subarray(0, whole));
    accumulate(new Int16Array(chunk.buffer, chunk.byteOffset, whole / 2));
  }
}

async function wavWaveform(path: string, info: WavInfo, readChunkBytes?: number): Promise<Waveform> {
  if (info.bitsPerSample !== 16 || info.channels < 1 || info.blockAlign !== info.channels * 2) {
    throw new Error("only 16-bit PCM WAV recordings have a waveform");
  }
  const frames = Math.floor(info.dataBytes / info.blockAlign);
  const used = Math.min(2, info.channels);
  const accumulator = new PeakAccumulator(Math.max(1, frames), used);
  if (frames > 0) {
    const stream = createReadStream(path, {
      start: info.dataOffset,
      end: info.dataOffset + frames * info.blockAlign - 1,
      highWaterMark: readChunkBytes ?? 1 << 20,
    });
    await readFrames(stream as AsyncIterable<Buffer>, info.channels, (samples) => accumulator.add(samples, info.channels));
  }
  return { duration: frames / info.sampleRate, peaks: accumulator.result() };
}

async function decodedWaveform(path: string, decoder: PcmDecoder, signal: AbortSignal): Promise<Waveform> {
  const headerDuration = mp4DurationSeconds(path);
  // The header's length sizes the stretches; without one, peaks are gathered
  // at a fixed rate and folded into `WAVEFORM_POINTS` afterwards.
  const expectedFrames = headerDuration ? Math.max(1, Math.round(headerDuration * DECODE_SAMPLE_RATE)) : 0;
  const channels = 2;
  let decodedFrames = 0;
  const accumulator = expectedFrames ? new PeakAccumulator(expectedFrames, channels) : null;
  // 10 ms stretches until the length is known.
  const STEP = DECODE_SAMPLE_RATE / 100;
  const perStep: number[][] = [[], []];
  await readFrames(decoder(path, { sampleRate: DECODE_SAMPLE_RATE, channels, signal }), channels, (samples) => {
    const frames = samples.length / channels;
    if (accumulator) {
      accumulator.add(samples, channels);
    } else {
      for (let frame = 0; frame < frames; frame += 1) {
        const step = Math.floor((decodedFrames + frame) / STEP);
        for (let channel = 0; channel < channels; channel += 1) {
          const value = Math.abs(samples[frame * channels + channel]!);
          if (value > (perStep[channel]![step] ?? 0)) perStep[channel]![step] = value;
        }
      }
    }
    decodedFrames += frames;
  });
  if (decodedFrames === 0) throw new Error("the audio has no samples");
  if (accumulator) return { duration: headerDuration!, peaks: accumulator.result() };
  const steps = perStep[0]!.length;
  const folded = new PeakAccumulator(steps, channels);
  const stepped = new Int16Array(steps * channels);
  for (let step = 0; step < steps; step += 1) {
    stepped[step * 2] = Math.min(32767, perStep[0]![step] ?? 0);
    stepped[step * 2 + 1] = Math.min(32767, perStep[1]![step] ?? 0);
  }
  folded.add(stepped, channels);
  return { duration: decodedFrames / DECODE_SAMPLE_RATE, peaks: folded.result() };
}

/** A recording's waveform, computed from its audio file. */
export async function computeWaveform(
  audio: WaveformAudio,
  options: { decoder?: PcmDecoder; signal?: AbortSignal; readChunkBytes?: number } = {},
): Promise<Waveform> {
  if (audio.format === "wav") {
    const info = readWavInfo(audio.path);
    if (!info) throw new Error("the WAV header could not be read");
    return wavWaveform(audio.path, info, options.readChunkBytes);
  }
  return decodedWaveform(audio.path, options.decoder ?? ffmpegPcmDecoder, options.signal ?? new AbortController().signal);
}

interface SourceIdentity {
  format: RecordingAudioFormat;
  size: number;
  mtimeMs: number;
}

interface CachedWaveform extends Waveform {
  version: number;
  source: SourceIdentity;
}

function identityOf(audio: WaveformAudio): SourceIdentity {
  const stat = statSync(audio.path);
  return { format: audio.format, size: stat.size, mtimeMs: stat.mtimeMs };
}

function sameSource(left: SourceIdentity, right: SourceIdentity): boolean {
  return left.format === right.format && left.size === right.size && left.mtimeMs === right.mtimeMs;
}

/** How far a compressed copy may differ in length and still be the same recording (as ADR-014 verifies). */
function durationTolerance(seconds: number): number {
  return Math.max(1, seconds * 0.002);
}

/**
 * Computes waveforms one at a time and keeps them in the Host's cache
 * directory. A recording keeps its waveform when its WAV is compressed: the
 * compressed file is the same recording when it is as long as the WAV was.
 */
export class WaveformStore {
  private readonly memory = new Map<string, CachedWaveform>();
  private readonly pending = new Map<string, Promise<Waveform>>();
  private queue: Promise<unknown> = Promise.resolve();
  private readonly abort = new AbortController();

  constructor(private readonly options: {
    cacheDir: string;
    decoder?: PcmDecoder;
    log?: (message: string) => void;
    /** Read size for WAV files; tests make it small. */
    readChunkBytes?: number;
  }) {}

  private get dir(): string {
    return join(this.options.cacheDir, "waveforms");
  }

  /** One cache entry per recording name; `<stem>.wav` and `<stem>.m4a` share it. */
  private keyOf(audio: WaveformAudio): string {
    return basename(audio.path).replace(/\.(wav|m4a)$/i, "");
  }

  private log(message: string): void {
    (this.options.log ?? ((line: string) => console.warn(line)))(`[waveform] ${message}`);
  }

  /** The cached waveform when it still describes `audio`. */
  private usable(cached: CachedWaveform | null, audio: WaveformAudio, source: SourceIdentity): boolean {
    if (!cached || cached.version !== CACHE_VERSION) return false;
    if (sameSource(cached.source, source)) return true;
    if (cached.source.format !== "wav" || source.format !== "m4a") return false;
    const duration = mp4DurationSeconds(audio.path);
    return duration !== null && Math.abs(duration - cached.duration) <= durationTolerance(cached.duration);
  }

  private readDisk(key: string): CachedWaveform | null {
    try {
      const parsed = JSON.parse(readFileSync(join(this.dir, `${key}.json`), "utf8")) as CachedWaveform;
      return Array.isArray(parsed.peaks) && typeof parsed.duration === "number" ? parsed : null;
    } catch {
      return null;
    }
  }

  private writeDisk(key: string, entry: CachedWaveform): void {
    try {
      mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const target = join(this.dir, `${key}.json`);
      const temp = join(this.dir, `.${key}.${process.pid}.tmp`);
      writeFileSync(temp, JSON.stringify(entry), { mode: 0o600 });
      renameSync(temp, target);
    } catch (error) {
      this.log(`could not cache ${key}: ${(error as Error).message}`);
    }
  }

  private remember(key: string, entry: CachedWaveform): void {
    this.memory.delete(key);
    this.memory.set(key, entry);
    while (this.memory.size > MEMORY_ENTRIES) this.memory.delete(this.memory.keys().next().value!);
  }

  /** The waveform of `audio`, from the cache or computed now. */
  async get(audio: WaveformAudio): Promise<Waveform> {
    const key = this.keyOf(audio);
    const source = identityOf(audio);
    for (const cached of [this.memory.get(key) ?? null, this.readDisk(key)]) {
      if (!this.usable(cached, audio, source)) continue;
      const entry = cached!;
      if (!sameSource(entry.source, source)) {
        // Compressed since: describe the new file so the next check is exact.
        const moved = { ...entry, source };
        this.writeDisk(key, moved);
        this.remember(key, moved);
        return { duration: moved.duration, peaks: moved.peaks };
      }
      this.remember(key, entry);
      return { duration: entry.duration, peaks: entry.peaks };
    }
    const running = this.pending.get(key);
    if (running) return running;
    const work = this.queue.then(() => this.compute(key, audio, source));
    this.queue = work.catch(() => undefined);
    this.pending.set(key, work);
    try {
      return await work;
    } finally {
      this.pending.delete(key);
    }
  }

  private async compute(key: string, audio: WaveformAudio, source: SourceIdentity): Promise<Waveform> {
    const waveform = await computeWaveform(audio, {
      decoder: this.options.decoder,
      signal: this.abort.signal,
      readChunkBytes: this.options.readChunkBytes,
    });
    const entry: CachedWaveform = { version: CACHE_VERSION, source, ...waveform };
    // A file that changed meanwhile (a recording still being written) is not cached.
    let after: SourceIdentity | null = null;
    try { after = identityOf(audio); } catch { /* removed meanwhile */ }
    if (after && sameSource(after, source)) {
      this.writeDisk(key, entry);
      this.remember(key, entry);
    }
    return waveform;
  }

  /** Compute in the background so the first visit is instant; failures are only logged. */
  warm(audio: WaveformAudio): void {
    this.get(audio).catch((error: Error) => this.log(`${basename(audio.path)}: ${error.message}`));
  }

  /** Forget a recording's waveform (its audio was removed). */
  forget(stemOrFile: string): void {
    const key = basename(stemOrFile).replace(/\.(wav|m4a)$/i, "");
    this.memory.delete(key);
    rmSync(join(this.dir, `${key}.json`), { force: true });
  }

  close(): void {
    this.abort.abort();
  }
}
