import { afterEach, describe, expect, it, vi } from "vitest";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AudioArchive, SETTLE_MS, type ArchiveFormat } from "../src/audioArchive.js";
import type { AudioCodec, AudioProbe } from "../src/audioCodec.js";
import type { AgentTask } from "../src/hostStore.js";
import { listRecordingEntries, readAudioRemoved, recordingActionLocks } from "../src/recordingAudio.js";

const NOW = Date.parse("2026-11-30T10:00:00Z");
const STEM = "Weekly_20261101_090000";

/** A stereo 48 kHz WAV of `seconds`, as the capture writes. */
function wav(seconds: number): Buffer {
  const data = Buffer.alloc(Math.round(seconds * 48_000) * 4);
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(2, 22);
  header.writeUInt32LE(48_000, 24);
  header.writeUInt32LE(192_000, 28);
  header.writeUInt16LE(4, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

class FakeCodec implements AudioCodec {
  encoded: string[] = [];
  probeOverride: Partial<AudioProbe> | null = null;
  encodeGate: Promise<void> | null = null;
  failEncode = false;

  async encodeAac(source: string, target: string, signal?: AbortSignal): Promise<void> {
    this.encoded.push(source);
    if (this.encodeGate) await this.encodeGate;
    if (signal?.aborted) throw new Error("aborted");
    if (this.failEncode) throw new Error("afconvert failed: no encoder");
    const seconds = (statSync(source).size - 44) / 192_000;
    writeFileSync(target, JSON.stringify({ seconds }));
  }

  async probe(path: string): Promise<AudioProbe> {
    const { seconds } = JSON.parse(readFileSync(path, "utf8")) as { seconds: number };
    return { format: "aac", channels: 2, sampleRate: 48_000, durationSeconds: seconds, ...this.probeOverride };
  }

  async decodeToWav(): Promise<void> {
    throw new Error("not used");
  }
}

interface Harness {
  dir: string;
  dictationDir: string;
  archive: AudioArchive;
  codec: FakeCodec;
  tasks: Map<string, AgentTask>;
  host: { attemptStem: string | null; evidence: boolean };
  published: unknown[];
  setFormat: (format: ArchiveFormat) => void;
  addRecording: (stem: string, seconds?: number, options?: { ageMs?: number; transcript?: string | null }) => string;
}

describe("AudioArchive", () => {
  let root = "";
  let archive: AudioArchive | null = null;

  afterEach(() => {
    archive?.close();
    archive = null;
    recordingActionLocks.clear();
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
  });

  function setup(options: { now?: () => number } = {}): Harness {
    root = mkdtempSync(join(tmpdir(), "yulu-audio-archive-"));
    const dir = join(root, "Yulu");
    const dictationDir = join(dir, "Dictation");
    mkdirSync(dictationDir, { recursive: true });
    const codec = new FakeCodec();
    const tasks = new Map<string, AgentTask>();
    const host = { attemptStem: null as string | null, evidence: false };
    const published: unknown[] = [];
    let format: ArchiveFormat = "aac";
    archive = new AudioArchive({
      moviesDir: dir,
      dictationDir,
      archiveFormat: () => format,
      host: {
        latestForRecording: (stem: string) => tasks.get(stem) ?? null,
        getActivationAttempt: () => (host.attemptStem ? { recordingStem: host.attemptStem } : null) as never,
        getCoreActivationEvidence: () => (host.evidence ? {} : null) as never,
      },
      codec,
      pubsub: { publish: (_channel: string, payload: unknown) => { published.push(payload); } } as never,
      now: options.now ?? (() => NOW),
      log: () => {},
      retryMs: 5,
    });
    const addRecording = (stem: string, seconds = 2, opts: { ageMs?: number; transcript?: string | null } = {}) => {
      const path = join(dir, `${stem}.wav`);
      writeFileSync(path, wav(seconds));
      const time = new Date(NOW - (opts.ageMs ?? 10 * 60_000));
      utimesSync(path, time, time);
      if (opts.transcript !== null) writeFileSync(join(dir, `${stem}.transcript.txt`), opts.transcript ?? "hello\n");
      return path;
    };
    return {
      dir, dictationDir, archive, codec, tasks, host, published,
      setFormat: (value) => { format = value; },
      addRecording,
    };
  }

  function task(state: AgentTask["state"]): AgentTask {
    return { state } as AgentTask;
  }

  it("replaces a processed WAV with a verified AAC file that keeps its time", async () => {
    const h = setup();
    const wavPath = h.addRecording(STEM, 3);
    const before = statSync(wavPath);
    h.tasks.set(STEM, task("completed"));

    h.archive.recordingProcessed(STEM);
    await h.archive.idle();

    const m4a = join(h.dir, `${STEM}.m4a`);
    expect(existsSync(wavPath)).toBe(false);
    expect(existsSync(m4a)).toBe(true);
    expect(statSync(m4a).mtimeMs).toBe(before.mtimeMs);
    expect(statSync(m4a).mode & 0o777).toBe(before.mode & 0o777);
    expect(readdirSync(h.dir).filter((name) => name.startsWith("."))).toEqual([]);
    expect(h.published).toContainEqual({ reason: "changed" });
    expect(listRecordingEntries(h.dir)).toMatchObject([{ stem: STEM, audio: { format: "m4a" } }]);
  });

  it("keeps WAV when the setting says so", async () => {
    const h = setup();
    const wavPath = h.addRecording(STEM);
    h.setFormat("wav");
    h.archive.recordingProcessed(STEM);
    await h.archive.idle();
    expect(existsSync(wavPath)).toBe(true);
    expect(h.codec.encoded).toEqual([]);
  });

  it("keeps the WAV when the AAC file does not match the recording", async () => {
    const h = setup();
    const wavPath = h.addRecording(STEM, 3);
    h.codec.probeOverride = { durationSeconds: 1 };
    h.archive.recordingProcessed(STEM);
    await h.archive.idle();
    expect(existsSync(wavPath)).toBe(true);
    expect(readdirSync(h.dir).filter((name) => name.endsWith(".m4a"))).toEqual([]);
  });

  it("keeps the WAV when the encoder fails, and leaves no partial file", async () => {
    const h = setup();
    const wavPath = h.addRecording(STEM);
    h.codec.failEncode = true;
    h.archive.recordingProcessed(STEM);
    await h.archive.idle();
    expect(existsSync(wavPath)).toBe(true);
    expect(readdirSync(h.dir).filter((name) => name.includes("compressing"))).toEqual([]);
  });

  it.each([
    ["a task still owns it", (h: Harness) => { h.tasks.set(STEM, task("running")); }],
    ["a manual action holds it", () => { recordingActionLocks.set(STEM, "Transcription"); }],
    ["it is the Core Activation recording awaiting evidence", (h: Harness) => { h.host.attemptStem = STEM; }],
  ])("leaves a recording alone while %s", async (_name, arrange) => {
    const h = setup();
    const wavPath = h.addRecording(STEM);
    arrange(h);
    h.archive.recordingProcessed(STEM);
    await h.archive.idle();
    expect(existsSync(wavPath)).toBe(true);
    expect(h.codec.encoded).toEqual([]);
  });

  it("compresses the Core Activation recording once its evidence is recorded", async () => {
    const h = setup();
    h.addRecording(STEM);
    h.host.attemptStem = STEM;
    h.host.evidence = true;
    h.archive.recordingProcessed(STEM);
    await h.archive.idle();
    expect(existsSync(join(h.dir, `${STEM}.m4a`))).toBe(true);
  });

  it("waits for a WAV written moments ago, then tries again", async () => {
    let now = NOW;
    const h = setup({ now: () => now });
    const wavPath = h.addRecording(STEM, 2, { ageMs: 10_000 });
    h.archive.recordingProcessed(STEM);
    await h.archive.idle();
    expect(existsSync(wavPath)).toBe(true);

    now = NOW + SETTLE_MS;
    await vi.waitFor(async () => {
      await h.archive.idle();
      expect(existsSync(join(h.dir, `${STEM}.m4a`))).toBe(true);
    });
    expect(existsSync(wavPath)).toBe(false);
  });

  it("finishes an interrupted conversion after a restart", async () => {
    const h = setup();
    const done = "Done_20261102_090000";
    const foreign = "Foreign_20261103_090000";
    h.addRecording(done, 2);
    h.addRecording(foreign, 2);
    writeFileSync(join(h.dir, `${done}.m4a`), JSON.stringify({ seconds: 2 }));
    writeFileSync(join(h.dir, `${foreign}.m4a`), JSON.stringify({ seconds: 0.5 }));
    writeFileSync(join(h.dir, `.${STEM}.compressing.m4a`), "partial");

    h.archive.recover();
    await h.archive.idle();

    expect(existsSync(join(h.dir, `.${STEM}.compressing.m4a`))).toBe(false);
    expect(existsSync(join(h.dir, `${done}.wav`))).toBe(false);
    expect(existsSync(join(h.dir, `${done}.m4a`))).toBe(true);
    // An AAC file Yulu did not verify is not replaced, and the WAV stays.
    expect(h.codec.encoded).toEqual([]);
    expect(existsSync(join(h.dir, `${foreign}.wav`))).toBe(true);
    expect(JSON.parse(readFileSync(join(h.dir, `${foreign}.m4a`), "utf8"))).toEqual({ seconds: 0.5 });
  });

  it("compresses the oldest recordings first", async () => {
    const h = setup();
    h.addRecording("Zeta_20260101_090000", 1);
    h.addRecording("Alpha_20260301_090000", 1);
    h.archive.compressAll();
    await h.archive.idle();
    expect(h.codec.encoded).toEqual([join(h.dir, "Zeta_20260101_090000.wav"), join(h.dir, "Alpha_20260301_090000.wav")]);
  });

  it("compresses earlier recordings on request and reports progress", async () => {
    const h = setup();
    h.addRecording("A_20260101_090000", 1);
    h.addRecording("B_20260102_090000", 1);
    h.addRecording("Busy_20260103_090000", 1);
    h.tasks.set("Busy_20260103_090000", task("queued"));
    writeFileSync(join(h.dir, "Old_20250101_090000.m4a"), JSON.stringify({ seconds: 1 }));

    const usage = h.archive.usage();
    expect(usage.recordings).toMatchObject({ count: 4, wav: { count: 3 }, m4a: { count: 1 } });
    expect(usage.compressible).toMatchObject({ count: 2, estimatedBytes: 24_000 });

    const started = h.archive.compressAll();
    expect(started).toMatchObject({ state: "running", total: 2 });
    await h.archive.idle();

    expect(h.archive.job()).toMatchObject({ state: "idle", total: 2, done: 2, failed: 0 });
    expect(h.archive.job().savedBytes).toBeGreaterThan(0);
    expect(existsSync(join(h.dir, "Busy_20260103_090000.wav"))).toBe(true);
    expect(h.archive.usage().compressible.count).toBe(0);
  });

  it("stops a compression run on request and keeps what was not converted", async () => {
    const h = setup();
    h.addRecording("A_20260101_090000", 1);
    h.addRecording("B_20260102_090000", 1);
    let release!: () => void;
    h.codec.encodeGate = new Promise((resolve) => { release = resolve; });

    h.archive.compressAll();
    await vi.waitFor(() => expect(h.codec.encoded).toHaveLength(1));
    expect(h.archive.cancelCompression().state).toBe("cancelling");
    release();
    await h.archive.idle();

    expect(h.archive.job()).toMatchObject({ state: "idle", done: 0 });
    expect(h.codec.encoded).toHaveLength(1);
    expect(existsSync(join(h.dir, "A_20260101_090000.wav"))).toBe(true);
    expect(existsSync(join(h.dir, "B_20260102_090000.wav"))).toBe(true);
    expect(readdirSync(h.dir).filter((name) => name.includes("compressing"))).toEqual([]);
  });

  it("removes only the audio of older recordings that have a transcript", () => {
    const h = setup();
    const old = "Old_20260101_090000";
    const noText = "NoText_20260102_090000";
    const recent = "Recent_20261120_090000";
    h.addRecording(old, 1);
    writeFileSync(join(h.dir, `${old}.summary.md`), "# Summary\n");
    writeFileSync(join(h.dir, `${old}.notes.md`), "notes\n");
    h.addRecording(noText, 1, { transcript: null });
    h.addRecording(recent, 1);

    expect(h.archive.removalPlan(90)).toMatchObject({ count: 1, kept: { noTranscript: 1, inUse: 0 } });
    const result = h.archive.removeAudio(90);

    expect(result).toMatchObject({ removed: 1, kept: { noTranscript: 1 } });
    expect(result.freedBytes).toBe(44 + 192_000);
    expect(existsSync(join(h.dir, `${old}.wav`))).toBe(false);
    for (const kept of [".transcript.txt", ".summary.md", ".notes.md"]) {
      expect(existsSync(join(h.dir, `${old}${kept}`))).toBe(true);
    }
    expect(readAudioRemoved(h.dir, old)).toMatchObject({ format: "wav", bytes: 44 + 192_000, durationSeconds: 1 });
    expect(statSync(join(h.dir, `${old}.audio-removed.json`)).mode & 0o777).toBe(0o600);
    expect(existsSync(join(h.dir, `${noText}.wav`))).toBe(true);
    expect(existsSync(join(h.dir, `${recent}.wav`))).toBe(true);
    expect(listRecordingEntries(h.dir).find((entry) => entry.stem === old)).toMatchObject({ audio: null, audioRemoved: true });
    expect(h.archive.usage().recordings.audioRemoved).toBe(1);
  });

  it("does not remove audio a task or manual action is using", () => {
    const h = setup();
    h.addRecording("Old_20260101_090000", 1);
    h.addRecording("Locked_20260102_090000", 1);
    h.tasks.set("Old_20260101_090000", task("transcript_committed"));
    recordingActionLocks.set("Locked_20260102_090000", "Summary generation");
    expect(h.archive.removeAudio(30)).toMatchObject({ removed: 0, kept: { inUse: 2 } });
    expect(existsSync(join(h.dir, "Old_20260101_090000.wav"))).toBe(true);
  });

  it("deletes saved dictation clips except one being recorded", () => {
    const h = setup();
    const old = join(h.dictationDir, "Dictation_20261101_090000.wav");
    const current = join(h.dictationDir, "Dictation_20261130_095930.wav");
    writeFileSync(old, Buffer.alloc(1_000));
    writeFileSync(current, Buffer.alloc(500));
    utimesSync(old, new Date(NOW - 86_400_000), new Date(NOW - 86_400_000));
    utimesSync(current, new Date(NOW - 10_000), new Date(NOW - 10_000));
    writeFileSync(join(h.dictationDir, "notes.txt"), "keep");

    expect(h.archive.usage().dictation).toEqual({ count: 2, bytes: 1_500 });
    expect(h.archive.deleteDictationAudio()).toEqual({ deleted: 1, freedBytes: 1_000 });
    expect(existsSync(old)).toBe(false);
    expect(existsSync(current)).toBe(true);
    expect(existsSync(join(h.dictationDir, "notes.txt"))).toBe(true);
  });
});
