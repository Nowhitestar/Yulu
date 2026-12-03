import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeWaveform,
  DECODE_SAMPLE_RATE,
  ffmpegPcmDecoder,
  WAVEFORM_POINTS,
  WaveformStore,
  type PcmDecoder,
} from "../src/audioWaveform.js";

/** A 48 kHz 16-bit WAV whose sample for each frame and channel `level` gives (−1…1). */
function wav(frames: number, channels: number, level: (frame: number, channel: number) => number, bits = 16): Buffer {
  const blockAlign = channels * (bits / 8);
  const data = Buffer.alloc(frames * blockAlign);
  if (bits === 16) {
    for (let frame = 0; frame < frames; frame += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        data.writeInt16LE(Math.round(level(frame, channel) * 32767), frame * blockAlign + channel * 2);
      }
    }
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(channels, 22);
  header.writeUInt32LE(48_000, 24);
  header.writeUInt32LE(48_000 * blockAlign, 28);
  header.writeUInt16LE(blockAlign, 32);
  header.writeUInt16LE(bits, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function box(type: string, body: Buffer): Buffer {
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, "ascii");
  return Buffer.concat([header, body]);
}

/** An MPEG-4 file whose movie header says `seconds`; its samples come from the test's decoder. */
function mp4(seconds: number): Buffer {
  const mvhd = Buffer.alloc(24);
  mvhd.writeUInt32BE(1000, 12);
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16);
  return Buffer.concat([
    box("ftyp", Buffer.from("M4A \0\0\0\0M4A mp42isom", "ascii")),
    box("mdat", Buffer.alloc(1_024, 7)),
    box("moov", box("mvhd", Buffer.concat([mvhd, Buffer.alloc(80)]))),
  ]);
}

/** A decoder that yields `seconds` of stereo PCM at the decode rate, in odd-sized pieces. */
function fakeDecoder(seconds: number, level: (frame: number, channel: number) => number) {
  const calls: string[] = [];
  const decoder: PcmDecoder = async function* (path, { sampleRate, channels }) {
    calls.push(path);
    const frames = Math.round(seconds * sampleRate);
    const pcm = Buffer.alloc(frames * channels * 2);
    for (let frame = 0; frame < frames; frame += 1) {
      for (let channel = 0; channel < channels; channel += 1) {
        pcm.writeInt16LE(Math.round(level(frame, channel) * 32767), (frame * channels + channel) * 2);
      }
    }
    for (let offset = 0; offset < pcm.length; offset += 1_001) yield pcm.subarray(offset, offset + 1_001);
  };
  return { decoder, calls };
}

describe("computeWaveform", () => {
  let root = "";
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
  });
  function file(name: string, contents: Buffer): string {
    root ||= mkdtempSync(join(tmpdir(), "yulu-waveform-"));
    const path = join(root, name);
    writeFileSync(path, contents);
    return path;
  }

  it("gives the microphone and system peaks of each stretch of a recording", async () => {
    // 3 s: the microphone speaks in the first second, the other side in the last.
    const frames = 3 * 48_000;
    const path = file("Sync_20261203_100000.wav", wav(frames, 2, (frame, channel) => {
      if (channel === 0) return frame < 48_000 ? (frame % 2 ? 0.5 : -0.5) : 0;
      return frame >= 96_000 ? (frame % 2 ? -0.25 : 0.25) : 0;
    }));
    // An odd read size makes frames straddle reads.
    const waveform = await computeWaveform({ path, format: "wav" }, { readChunkBytes: 1_001 });
    expect(waveform.duration).toBe(3);
    expect(waveform.peaks).toHaveLength(2);
    const [mic, system] = waveform.peaks as [number[], number[]];
    expect(mic).toHaveLength(WAVEFORM_POINTS);
    const third = WAVEFORM_POINTS / 3;
    expect(mic.slice(0, third).every((peak) => Math.abs(peak - 0.5) < 0.001)).toBe(true);
    expect(mic.slice(third).every((peak) => peak === 0)).toBe(true);
    expect(system.slice(0, 2 * third).every((peak) => peak === 0)).toBe(true);
    expect(system.slice(2 * third).every((peak) => Math.abs(peak - 0.25) < 0.001)).toBe(true);
  });

  it("draws mono audio as one channel and very short audio with one point per frame", async () => {
    const mono = await computeWaveform({ path: file("Mono_20261203_100000.wav", wav(48_000, 1, () => 0.1)), format: "wav" });
    expect(mono.peaks).toHaveLength(1);
    expect(mono.peaks[0]).toHaveLength(WAVEFORM_POINTS);
    const short = await computeWaveform({ path: file("Short_20261203_100000.wav", wav(100, 2, () => 0.3)), format: "wav" });
    expect(short.peaks[0]).toHaveLength(100);
    expect(short.duration).toBeCloseTo(100 / 48_000, 6);
  });

  it("refuses a WAV it cannot read as 16-bit PCM", async () => {
    const path = file("Float_20261203_100000.wav", wav(10, 2, () => 0, 32));
    await expect(computeWaveform({ path, format: "wav" })).rejects.toThrow(/16-bit/);
    const broken = file("Broken_20261203_100000.wav", Buffer.from("not a wav file at all, really not"));
    await expect(computeWaveform({ path: broken, format: "wav" })).rejects.toThrow(/header/);
  });

  it("decodes compressed audio and sizes the stretches from its header", async () => {
    const path = file("Sync_20261203_100000.m4a", mp4(2));
    const { decoder } = fakeDecoder(2, (frame, channel) => (channel === 1 && frame >= DECODE_SAMPLE_RATE ? 0.4 : 0.1));
    const waveform = await computeWaveform({ path, format: "m4a" }, { decoder });
    expect(waveform.duration).toBe(2);
    const [mic, system] = waveform.peaks as [number[], number[]];
    expect(mic).toHaveLength(WAVEFORM_POINTS);
    expect(mic.every((peak) => Math.abs(peak - 0.1) < 0.001)).toBe(true);
    expect(system.slice(0, WAVEFORM_POINTS / 2).every((peak) => Math.abs(peak - 0.1) < 0.001)).toBe(true);
    expect(system.slice(WAVEFORM_POINTS / 2).every((peak) => Math.abs(peak - 0.4) < 0.001)).toBe(true);
  });

  it("measures compressed audio itself when its header has no length", async () => {
    const path = file("Sync_20261203_100000.m4a", Buffer.from("no movie header here"));
    const { decoder } = fakeDecoder(30, (frame) => (frame < 15 * DECODE_SAMPLE_RATE ? 0.2 : 0.6));
    const waveform = await computeWaveform({ path, format: "m4a" }, { decoder });
    expect(waveform.duration).toBe(30);
    const mic = waveform.peaks[0]!;
    expect(mic).toHaveLength(WAVEFORM_POINTS);
    expect(Math.abs(mic[10]! - 0.2)).toBeLessThan(0.001);
    expect(Math.abs(mic[WAVEFORM_POINTS - 10]! - 0.6)).toBeLessThan(0.001);
  });

  it.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)("decodes a real AAC file with ffmpeg", async () => {
    const source = file("Real_20261203_100000.wav", wav(2 * 48_000, 2, (frame, channel) => (channel === 0 ? 0.5 : 0.05) * Math.sin(frame / 7)));
    const target = join(root, "Real_20261203_100000.m4a");
    const encoded = spawnSync("ffmpeg", ["-v", "error", "-y", "-i", source, "-c:a", "aac", "-b:a", "96k", target]);
    if (encoded.status !== 0) return;
    const waveform = await computeWaveform({ path: target, format: "m4a" }, { decoder: ffmpegPcmDecoder });
    expect(waveform.duration).toBeGreaterThan(1.9);
    expect(waveform.duration).toBeLessThan(2.2);
    const [mic, system] = waveform.peaks as [number[], number[]];
    const middle = mic.slice(100, -100);
    expect(Math.min(...middle)).toBeGreaterThan(0.3);
    expect(Math.max(...system.slice(100, -100))).toBeLessThan(0.15);
  });
});

describe("WaveformStore", () => {
  let root = "";
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
  });
  function setup() {
    root = mkdtempSync(join(tmpdir(), "yulu-waveform-store-"));
    const cacheDir = join(root, "cache");
    const movies = join(root, "movies");
    mkdirSync(movies);
    return { cacheDir, movies };
  }

  it("computes a recording once and keeps the result across restarts", async () => {
    const { cacheDir, movies } = setup();
    const path = join(movies, "Sync_20261203_100000.m4a");
    writeFileSync(path, mp4(2));
    const { decoder, calls } = fakeDecoder(2, () => 0.3);
    const store = new WaveformStore({ cacheDir, decoder });
    const first = await store.get({ path, format: "m4a" });
    const again = await store.get({ path, format: "m4a" });
    expect(again).toEqual(first);
    expect(calls).toHaveLength(1);

    const cached = join(cacheDir, "waveforms", "Sync_20261203_100000.json");
    expect(statSync(cached).mode & 0o777).toBe(0o600);
    const restarted = new WaveformStore({ cacheDir, decoder });
    expect(await restarted.get({ path, format: "m4a" })).toEqual(first);
    expect(calls).toHaveLength(1);
  });

  it("computes again when the audio file changed", async () => {
    const { cacheDir, movies } = setup();
    const path = join(movies, "Sync_20261203_100000.m4a");
    writeFileSync(path, mp4(2));
    const { decoder, calls } = fakeDecoder(2, () => 0.3);
    const store = new WaveformStore({ cacheDir, decoder });
    await store.get({ path, format: "m4a" });
    writeFileSync(path, mp4(2));
    utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    await store.get({ path, format: "m4a" });
    expect(calls).toHaveLength(2);
  });

  it("keeps a recording's waveform when its WAV is compressed to the same length", async () => {
    const { cacheDir, movies } = setup();
    const wavPath = join(movies, "Sync_20261203_100000.wav");
    writeFileSync(wavPath, wav(2 * 48_000, 2, () => 0.2));
    const { decoder, calls } = fakeDecoder(2, () => 0.9);
    const store = new WaveformStore({ cacheDir, decoder });
    const fromWav = await store.get({ path: wavPath, format: "wav" });

    // Compressed (ADR-014): the WAV is replaced by an AAC file as long as it.
    rmSync(wavPath);
    const m4aPath = join(movies, "Sync_20261203_100000.m4a");
    writeFileSync(m4aPath, mp4(2.001));
    const restarted = new WaveformStore({ cacheDir, decoder });
    expect(await restarted.get({ path: m4aPath, format: "m4a" })).toEqual(fromWav);
    // The cache now names the compressed file, so later checks are exact.
    expect(await restarted.get({ path: m4aPath, format: "m4a" })).toEqual(fromWav);
    expect(calls).toHaveLength(0);
  });

  it("does not reuse a WAV's waveform for compressed audio of another length", async () => {
    const { cacheDir, movies } = setup();
    const wavPath = join(movies, "Sync_20261203_100000.wav");
    // A partial WAV, read while it was still being written.
    writeFileSync(wavPath, wav(48_000, 2, () => 0.2));
    const { decoder, calls } = fakeDecoder(3, () => 0.9);
    const store = new WaveformStore({ cacheDir, decoder });
    await store.get({ path: wavPath, format: "wav" });
    rmSync(wavPath);
    const m4aPath = join(movies, "Sync_20261203_100000.m4a");
    writeFileSync(m4aPath, mp4(3));
    const waveform = await store.get({ path: m4aPath, format: "m4a" });
    expect(calls).toHaveLength(1);
    expect(waveform.duration).toBe(3);
  });

  it("computes once for simultaneous requests and one recording at a time", async () => {
    const { cacheDir, movies } = setup();
    let running = 0;
    let most = 0;
    const calls: string[] = [];
    const decoder: PcmDecoder = async function* (path) {
      calls.push(path);
      running += 1;
      most = Math.max(most, running);
      await new Promise((resolve) => setTimeout(resolve, 20));
      yield Buffer.alloc(DECODE_SAMPLE_RATE * 4);
      running -= 1;
    };
    const store = new WaveformStore({ cacheDir, decoder });
    const paths = ["A_20261203_100000.m4a", "B_20261203_100000.m4a"].map((name) => {
      const path = join(movies, name);
      writeFileSync(path, mp4(1));
      return path;
    });
    await Promise.all([
      store.get({ path: paths[0]!, format: "m4a" }),
      store.get({ path: paths[0]!, format: "m4a" }),
      store.get({ path: paths[1]!, format: "m4a" }),
    ]);
    expect(calls).toEqual(paths);
    expect(most).toBe(1);
  });

  it("does not cache audio that changed while it was read", async () => {
    const { cacheDir, movies } = setup();
    const path = join(movies, "Sync_20261203_100000.m4a");
    writeFileSync(path, mp4(1));
    const decoder: PcmDecoder = async function* () {
      yield Buffer.alloc(DECODE_SAMPLE_RATE * 4);
      // Still being written.
      utimesSync(path, new Date(), new Date(Date.now() + 5_000));
    };
    const store = new WaveformStore({ cacheDir, decoder });
    await store.get({ path, format: "m4a" });
    expect(() => readFileSync(join(cacheDir, "waveforms", "Sync_20261203_100000.json"))).toThrow();
  });

  it("logs instead of throwing when warming fails", async () => {
    const { cacheDir, movies } = setup();
    const log = vi.fn();
    const store = new WaveformStore({ cacheDir, log });
    const path = join(movies, "Broken_20261203_100000.wav");
    writeFileSync(path, Buffer.from("not a wav"));
    store.warm({ path, format: "wav" });
    await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining("Broken_20261203_100000.wav")));
  });
});
