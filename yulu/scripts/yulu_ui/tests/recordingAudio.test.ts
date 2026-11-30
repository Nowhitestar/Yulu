import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AAC_BIT_RATE, MacAudioCodec, parseAfinfo } from "../src/audioCodec.js";
import { parseWavFormat } from "../src/realtimeTranscription.js";
import {
  audioContentType,
  currentRecordingAudioPath,
  isRecordingStem,
  listRecordingEntries,
  mp4DurationSeconds,
  readWavInfo,
  recordedAtMs,
  recordingAudioFile,
  recordingExists,
  recordingSidecarPath,
  recordingStemOf,
} from "../src/recordingAudio.js";

function wav(seconds: number, channels = 2): Buffer {
  const blockAlign = channels * 2;
  const samples = Math.round(seconds * 48_000);
  const data = Buffer.alloc(samples * blockAlign);
  for (let i = 0; i < samples; i += 1) {
    for (let channel = 0; channel < channels; channel += 1) {
      const frequency = channel === 0 ? 440 : 660;
      data.writeInt16LE(Math.round(Math.sin((2 * Math.PI * frequency * i) / 48_000) * 8_000), i * blockAlign + channel * 2);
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
  header.writeUInt16LE(16, 34);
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

/** A minimal MPEG-4 file with the movie header after the media data, as afconvert may write it. */
function mp4(durationSeconds: number, version: 0 | 1 = 0): Buffer {
  const timescale = 48_000;
  const mvhd = Buffer.alloc(version === 1 ? 32 : 24);
  mvhd.writeUInt8(version, 0);
  if (version === 1) {
    mvhd.writeUInt32BE(timescale, 20);
    mvhd.writeBigUInt64BE(BigInt(durationSeconds * timescale), 24);
  } else {
    mvhd.writeUInt32BE(timescale, 12);
    mvhd.writeUInt32BE(durationSeconds * timescale, 16);
  }
  return Buffer.concat([
    box("ftyp", Buffer.from("M4A \0\0\0\0M4A mp42isom", "ascii")),
    box("mdat", Buffer.alloc(4_096, 7)),
    box("moov", Buffer.concat([box("mvhd", Buffer.concat([mvhd, Buffer.alloc(80)])), box("trak", Buffer.alloc(16))])),
  ]);
}

describe("recording audio files", () => {
  let root = "";
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
  });
  function dir(): string {
    root = mkdtempSync(join(tmpdir(), "yulu-recording-audio-"));
    return root;
  }

  it("names a recording by its stem whatever its audio format", () => {
    expect(isRecordingStem("Weekly_sync_20261130_090000")).toBe(true);
    expect(isRecordingStem("../Weekly_20261130_090000")).toBe(false);
    expect(isRecordingStem("Weekly_20261130")).toBe(false);
    expect(recordingStemOf("/r/Weekly_20261130_090000.m4a")).toBe("Weekly_20261130_090000");
    expect(recordingStemOf("/r/Weekly_20261130_090000.WAV")).toBe("Weekly_20261130_090000");
    expect(recordingSidecarPath("/r/Weekly_20261130_090000.m4a", ".notes.md")).toBe("/r/Weekly_20261130_090000.notes.md");
    expect(recordingSidecarPath("/r/Weekly_20261130_090000.wav", ".mynotes.json")).toBe("/r/Weekly_20261130_090000.mynotes.json");
    // Not a recording audio file: no sidecar is derived from it.
    expect(recordingSidecarPath("/r/notes.txt", ".notes.md")).toBe("/r/notes.txt");
    expect(audioContentType("/r/a.m4a")).toBe("audio/mp4");
    expect(audioContentType("/r/a.wav")).toBe("audio/wav");
    expect(recordedAtMs("Weekly_20261130_090000")).toBe(new Date(2026, 10, 30, 9, 0, 0).getTime());
  });

  it("prefers the WAV while a conversion is unverified, then the AAC file, then the removal record", () => {
    const d = dir();
    const stem = "Weekly_20261130_090000";
    writeFileSync(join(d, `${stem}.m4a`), mp4(2));
    writeFileSync(join(d, `${stem}.wav`), wav(0.1));
    writeFileSync(join(d, "Other_20261129_090000.audio-removed.json"), "{}");
    writeFileSync(join(d, "Weekly_20261130_090000.transcript.txt"), "hello");
    writeFileSync(join(d, ".Weekly_20261130_090000.compressing.m4a"), "partial");

    expect(recordingAudioFile(d, stem)).toEqual({ path: join(d, `${stem}.wav`), format: "wav" });
    expect(listRecordingEntries(d).sort((a, b) => a.stem.localeCompare(b.stem))).toEqual([
      { stem: "Other_20261129_090000", title: "Other", date: "20261129", time: "090000", audio: null, audioRemoved: true },
      { stem, title: "Weekly", date: "20261130", time: "090000", audio: { path: join(d, `${stem}.wav`), format: "wav" }, audioRemoved: false },
    ]);

    rmSync(join(d, `${stem}.wav`));
    expect(recordingAudioFile(d, stem)).toEqual({ path: join(d, `${stem}.m4a`), format: "m4a" });
    expect(currentRecordingAudioPath(join(d, `${stem}.wav`))).toBe(join(d, `${stem}.m4a`));
    expect(recordingExists(d, "Other_20261129_090000")).toBe(true);
    expect(recordingExists(d, "Missing_20261129_090000")).toBe(false);
    expect(currentRecordingAudioPath(join(d, "Missing_20261129_090000.wav"))).toBeNull();
  });

  it("does not take a symlink for a recording's audio", () => {
    const d = dir();
    const outside = join(d, "outside.wav");
    writeFileSync(outside, wav(0.1));
    symlinkSync(outside, join(d, "Linked_20261130_090000.wav"));
    expect(recordingAudioFile(d, "Linked_20261130_090000")).toBeNull();
    expect(listRecordingEntries(d)).toEqual([]);
  });

  it("reads a WAV's length, trusting the file over a header patched mid-write", () => {
    const d = dir();
    const path = join(d, "a.wav");
    writeFileSync(path, wav(1.5));
    expect(readWavInfo(path)).toMatchObject({ channels: 2, sampleRate: 48_000, durationSeconds: 1.5 });
    const truncated = wav(1.5).subarray(0, 44 + 96_000);
    writeFileSync(path, truncated);
    expect(readWavInfo(path)?.durationSeconds).toBe(0.5);
    writeFileSync(path, "not audio at all, but long enough to have a header....");
    expect(readWavInfo(path)).toBeNull();
  });

  it("reads an MPEG-4 file's length from its movie header", () => {
    const d = dir();
    const path = join(d, "a.m4a");
    writeFileSync(path, mp4(3_600));
    expect(mp4DurationSeconds(path)).toBe(3_600);
    writeFileSync(path, mp4(90, 1));
    expect(mp4DurationSeconds(path)).toBe(90);
    writeFileSync(path, box("mdat", Buffer.alloc(64)));
    expect(mp4DurationSeconds(path)).toBeNull();
  });

  it("parses afinfo for AAC and PCM files", () => {
    expect(parseAfinfo([
      "File:           Weekly_20261130_090000.m4a",
      "File type ID:   m4af",
      "Num Tracks:     1",
      "----",
      "Data format:     2 ch,  48000 Hz, aac (0x00000000) 0 bits/channel, 0 bytes/packet, 1024 frames/packet, 0 bytes/frame",
      "Channel layout: Stereo (L R)",
      "estimated duration: 3601.253333 sec",
      "bit rate: 96000 bits per second",
    ].join("\n"))).toEqual({ format: "aac", channels: 2, sampleRate: 48_000, durationSeconds: 3601.253333 });
    expect(parseAfinfo("Data format:     2 ch,  48000 Hz, 'lpcm' (0x0000000C) 16-bit little-endian signed integer\nestimated duration: 2.000000 sec"))
      .toMatchObject({ format: "lpcm", channels: 2 });
    expect(() => parseAfinfo("afinfo: no such file")).toThrow("afinfo did not describe the audio");
  });

  // Runs on the macOS CI runner, where Apple's encoder is installed.
  it.runIf(existsSync("/usr/bin/afconvert") && existsSync("/usr/bin/afinfo"))(
    "encodes a stereo recording to AAC that keeps its channels and length",
    async () => {
      const d = dir();
      const source = join(d, "Weekly_20261130_090000.wav");
      const target = join(d, "Weekly_20261130_090000.m4a");
      writeFileSync(source, wav(5));
      const codec = new MacAudioCodec();
      await codec.encodeAac(source, target);
      const probe = await codec.probe(target);
      expect(probe).toMatchObject({ format: "aac", channels: 2, sampleRate: 48_000 });
      expect(Math.abs(probe.durationSeconds - 5)).toBeLessThan(0.1);
      expect(Math.abs((mp4DurationSeconds(target) ?? 0) - 5)).toBeLessThan(0.1);
      // About 96 kbps: far smaller than the 192 kB/s WAV.
      const bytes = (await import("node:fs")).statSync(target).size;
      expect(bytes).toBeLessThan((AAC_BIT_RATE / 8) * 5 * 1.6 + 8_192);
    },
    60_000,
  );

  it("decodes AAC back to the 16-bit stereo WAV local transcription reads", async () => {
    const d = dir();
    const source = join(d, "a.wav");
    const encoded = join(d, "a.m4a");
    const decoded = join(d, "decoded.wav");
    writeFileSync(source, wav(2));
    const codec = new MacAudioCodec();
    try {
      if (existsSync("/usr/bin/afconvert")) await codec.encodeAac(source, encoded);
      else {
        const { execFileSync } = await import("node:child_process");
        execFileSync("ffmpeg", ["-v", "error", "-y", "-i", source, "-c:a", "aac", "-b:a", "96k", encoded]);
      }
    } catch {
      return; // No encoder on this machine; the macOS runner covers this.
    }
    try {
      await codec.decodeToWav(encoded, decoded);
    } catch (error) {
      if (/ENOENT|not found/i.test(String(error))) return; // no ffmpeg here
      throw error;
    }
    expect(parseWavFormat(decoded)).toMatchObject({ channels: 2, sampleRate: 48_000, bitsPerSample: 16 });
    expect(Math.abs((readWavInfo(decoded)?.durationSeconds ?? 0) - 2)).toBeLessThan(0.1);
  });
});
