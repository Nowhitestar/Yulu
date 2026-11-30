import { execFile, type ChildProcess } from "node:child_process";
import { setPriority } from "node:os";
import { envWithFallbackPath, resolveExecutable } from "./executables.js";

/** Target of a compressed recording (ADR-014): AAC-LC, about 96 kbps. */
export const AAC_BIT_RATE = 96_000;
/** Bytes a second of compressed recording takes, for estimates. */
export const AAC_BYTES_PER_SECOND = AAC_BIT_RATE / 8;

export interface AudioProbe {
  /** Core Audio's format code, e.g. `aac` or `lpcm`. */
  format: string;
  channels: number;
  sampleRate: number;
  durationSeconds: number;
}

/** The conversions the Host needs; macOS tools in production, fakes in tests. */
export interface AudioCodec {
  /** Write `target` as AAC in an MPEG-4 container, keeping the channels. */
  encodeAac(source: string, target: string, signal?: AbortSignal): Promise<void>;
  /** Describe an audio file. */
  probe(path: string): Promise<AudioProbe>;
  /** Write `target` as 16-bit PCM WAV, keeping the channels and sample rate. */
  decodeToWav(source: string, target: string): Promise<void>;
}

const AFCONVERT = "/usr/bin/afconvert";
const AFINFO = "/usr/bin/afinfo";
/** Long enough for a six-hour recording on a busy Mac. */
const ENCODE_TIMEOUT_MS = 60 * 60_000;
const DECODE_TIMEOUT_MS = 20 * 60_000;

function run(
  command: string,
  args: string[],
  options: { timeoutMs: number; signal?: AbortSignal; background?: boolean },
): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    let child: ChildProcess | null = null;
    child = execFile(command, args, {
      env: envWithFallbackPath(),
      timeout: options.timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      ...(options.signal ? { signal: options.signal } : {}),
    }, (error, stdout, stderr) => {
      if (error) {
        const detail = String(stderr || "").trim().split("\n").slice(-3).join(" ").trim();
        reject(new Error(`${command.split("/").pop()} failed${detail ? `: ${detail}` : `: ${error.message}`}`, { cause: error }));
        return;
      }
      resolvePromise(String(stdout));
    });
    // Compression runs behind meetings and dictation, never ahead of them.
    if (options.background && child.pid) {
      try { setPriority(child.pid, 15); } catch { /* best effort */ }
    }
  });
}

/** Parse `afinfo` output for the first audio track. */
export function parseAfinfo(output: string): AudioProbe {
  const formatLine = /Data format:\s*(\d+)\s*ch,\s*([\d.]+)\s*Hz,\s*'?([A-Za-z0-9.]+)/.exec(output);
  const duration = /estimated duration:\s*([\d.]+)\s*sec/.exec(output);
  if (!formatLine || !duration) throw new Error("afinfo did not describe the audio");
  return {
    channels: Number(formatLine[1]),
    sampleRate: Number(formatLine[2]),
    format: formatLine[3]!.toLowerCase(),
    durationSeconds: Number(duration[1]),
  };
}

/**
 * Apple's AAC encoder (`afconvert`) for compression and `afinfo` to check the
 * result; the bundled ffmpeg decodes AAC back to PCM for local transcription.
 */
export class MacAudioCodec implements AudioCodec {
  async encodeAac(source: string, target: string, signal?: AbortSignal): Promise<void> {
    await run(AFCONVERT, [
      "-f", "m4af", "-d", "aac", "-b", String(AAC_BIT_RATE), "-q", "127", "-s", "2",
      source, target,
    ], { timeoutMs: ENCODE_TIMEOUT_MS, background: true, ...(signal ? { signal } : {}) });
  }

  async probe(path: string): Promise<AudioProbe> {
    return parseAfinfo(await run(AFINFO, [path], { timeoutMs: 60_000 }));
  }

  async decodeToWav(source: string, target: string): Promise<void> {
    await run(resolveExecutable("ffmpeg"), [
      "-y", "-v", "error", "-i", source, "-vn", "-map_metadata", "-1",
      "-c:a", "pcm_s16le", "-fflags", "+bitexact", "-flags:a", "+bitexact", "-f", "wav", target,
    ], { timeoutMs: DECODE_TIMEOUT_MS });
  }
}
