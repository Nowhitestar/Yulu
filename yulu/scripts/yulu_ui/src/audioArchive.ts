import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  openSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { AAC_BYTES_PER_SECOND, type AudioCodec } from "./audioCodec.js";
import type { AgentTaskState, HostStore } from "./hostStore.js";
import type { AppChannels, PubSub } from "./pubsub.js";
import {
  audioDurationSeconds,
  audioRemovedMarkerPath,
  filesIn,
  isRecordingStem,
  listRecordingEntries,
  readWavInfo,
  recordedAtMs,
  recordingActionLocks,
  recordingAudioFile,
  recordingAudioPath,
  type RecordingAudioFile,
  type WavInfo,
} from "./recordingAudio.js";

export type ArchiveFormat = "aac" | "wav";

/** A WAV written to this recently may still be captured. */
export const SETTLE_MS = 2 * 60_000;
const AUTO_RETRIES = 3;
const DAY_MS = 24 * 60 * 60_000;
const COMPRESSING_RE = /^\.(.+?_\d{8}_\d{6})\.compressing\.m4a$/;
const DICTATION_AUDIO_RE = /\.(wav|m4a)$/i;

/** Task states that still own a recording's audio. */
const CURRENT_TASK_STATES = new Set<AgentTaskState>([
  "queued", "awaiting_agent", "awaiting_provider", "awaiting_policy", "running",
  "transcript_committed", "artifacts_committed", "sending", "delivery_reported",
  "delivery_unverified", "execution_unverified",
]);

export type SkipReason = "in_use" | "processing" | "activation" | "recent" | "not_wav" | "no_transcript" | "conflict";

export interface CompressionJob {
  state: "idle" | "running" | "cancelling";
  total: number;
  done: number;
  failed: number;
  skipped: number;
  savedBytes: number;
  current: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  lastError: string | null;
}

export interface StorageUsage {
  archiveFormat: ArchiveFormat;
  recordings: {
    count: number;
    wav: { count: number; bytes: number };
    m4a: { count: number; bytes: number };
    audioRemoved: number;
  };
  /** WAV recordings that can be compressed now, and about what they will take. */
  compressible: { count: number; bytes: number; estimatedBytes: number };
  dictation: { count: number; bytes: number };
  job: CompressionJob;
}

export interface AudioRemovalPlan {
  olderThanDays: number;
  count: number;
  bytes: number;
  /** Older recordings whose audio stays: no transcript yet, or in use. */
  kept: { noTranscript: number; inUse: number };
}

export interface AudioArchiveOptions {
  moviesDir: string;
  dictationDir: string;
  archiveFormat: () => ArchiveFormat;
  host: Pick<HostStore, "latestForRecording" | "getActivationAttempt" | "getCoreActivationEvidence">;
  codec: AudioCodec;
  pubsub?: Pick<PubSub<AppChannels>, "publish">;
  now?: () => number;
  log?: (message: string) => void;
  /** Delay before a recent or busy recording is tried again; tests shorten it. */
  retryMs?: number;
}

type Outcome = { kind: "compressed"; savedBytes: number } | { kind: "skipped"; reason: SkipReason };

interface QueueItem {
  stem: string;
  source: "auto" | "job";
  attempt: number;
}

function idleJob(): CompressionJob {
  return {
    state: "idle", total: 0, done: 0, failed: 0, skipped: 0, savedBytes: 0,
    current: null, startedAt: null, finishedAt: null, lastError: null,
  };
}

function fsyncPath(path: string, flags = "r"): void {
  const fd = openSync(path, flags);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function fsyncDir(dir: string): void {
  try { fsyncPath(dir); } catch { /* not every file system syncs directories */ }
}

/**
 * Saves processed recordings as AAC and runs the attendee's manual audio
 * cleanup (ADR-014). Work runs one recording at a time; a conversion replaces
 * the WAV only after the AAC file is verified, and nothing here removes audio
 * unless the attendee asked for it.
 */
export class AudioArchive {
  private readonly queue: QueueItem[] = [];
  private readonly queued = new Set<string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private running: Promise<void> | null = null;
  private currentAbort: AbortController | null = null;
  private currentItem: QueueItem | null = null;
  private jobState: CompressionJob = idleJob();
  private closed = false;

  constructor(private readonly options: AudioArchiveOptions) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private log(message: string): void {
    (this.options.log ?? ((line: string) => console.warn(line)))(`[audio-archive] ${message}`);
  }

  /** A recording's task completed: compress it if the setting says so. */
  recordingProcessed(stem: string): void {
    if (this.closed || this.options.archiveFormat() !== "aac" || !isRecordingStem(stem)) return;
    this.enqueue({ stem, source: "auto", attempt: 0 });
  }

  /**
   * After a restart: drop half-written AAC files and finish conversions that
   * stopped between writing the AAC file and removing the WAV.
   */
  recover(): void {
    let names: string[];
    try { names = readdirSync(this.options.moviesDir); } catch { return; }
    for (const name of names) {
      if (COMPRESSING_RE.test(name)) {
        try { rmSync(join(this.options.moviesDir, name), { force: true }); } catch { /* next run */ }
      }
    }
    for (const entry of listRecordingEntries(this.options.moviesDir)) {
      if (entry.audio?.format === "wav" && this.isFile(recordingAudioPath(this.options.moviesDir, entry.stem, "m4a"))) {
        this.enqueue({ stem: entry.stem, source: "auto", attempt: 0 });
      }
    }
  }

  job(): CompressionJob {
    return { ...this.jobState };
  }

  /** Compress every WAV recording that is not in use, in the background. */
  compressAll(): CompressionJob {
    if (this.jobState.state !== "idle") return this.job();
    // Oldest first: the recordings least likely to be opened again.
    const stems = listRecordingEntries(this.options.moviesDir)
      .filter((entry) => entry.audio?.format === "wav" && this.skipReason(entry.stem) === null)
      .sort((a, b) => `${a.date}${a.time}`.localeCompare(`${b.date}${b.time}`) || a.stem.localeCompare(b.stem))
      .map((entry) => entry.stem);
    this.jobState = {
      ...idleJob(),
      state: stems.length ? "running" : "idle",
      total: stems.length,
      startedAt: new Date(this.now()).toISOString(),
      finishedAt: stems.length ? null : new Date(this.now()).toISOString(),
    };
    for (const stem of stems) this.enqueue({ stem, source: "job", attempt: 0 });
    return this.job();
  }

  cancelCompression(): CompressionJob {
    if (this.jobState.state !== "running") return this.job();
    for (let index = this.queue.length - 1; index >= 0; index -= 1) {
      const item = this.queue[index]!;
      if (item.source !== "job") continue;
      this.queue.splice(index, 1);
      this.queued.delete(item.stem);
    }
    if (this.currentItem?.source === "job") {
      this.jobState.state = "cancelling";
      this.currentAbort?.abort();
    } else {
      this.finishJob();
    }
    return this.job();
  }

  usage(): StorageUsage {
    const dir = this.options.moviesDir;
    const usage: StorageUsage = {
      archiveFormat: this.options.archiveFormat(),
      recordings: { count: 0, wav: { count: 0, bytes: 0 }, m4a: { count: 0, bytes: 0 }, audioRemoved: 0 },
      compressible: { count: 0, bytes: 0, estimatedBytes: 0 },
      dictation: { count: 0, bytes: 0 },
      job: this.job(),
    };
    for (const entry of listRecordingEntries(dir)) {
      usage.recordings.count += 1;
      if (!entry.audio) {
        usage.recordings.audioRemoved += 1;
        continue;
      }
      let bytes = 0;
      try { bytes = statSync(entry.audio.path).size; } catch { continue; }
      usage.recordings[entry.audio.format].count += 1;
      usage.recordings[entry.audio.format].bytes += bytes;
      if (entry.audio.format === "wav" && this.skipReason(entry.stem) === null) {
        const info = readWavInfo(entry.audio.path);
        if (!info?.dataBytes) continue;
        usage.compressible.count += 1;
        usage.compressible.bytes += bytes;
        usage.compressible.estimatedBytes += Math.round(info.durationSeconds * AAC_BYTES_PER_SECOND);
      }
    }
    for (const file of filesIn(this.options.dictationDir, (name) => DICTATION_AUDIO_RE.test(name))) {
      usage.dictation.count += 1;
      usage.dictation.bytes += file.bytes;
    }
    return usage;
  }

  /** What removing the audio of recordings older than `olderThanDays` would do. */
  removalPlan(olderThanDays: number): AudioRemovalPlan & { stems: string[] } {
    const cutoff = this.now() - olderThanDays * DAY_MS;
    const plan: AudioRemovalPlan & { stems: string[] } = {
      olderThanDays, count: 0, bytes: 0, kept: { noTranscript: 0, inUse: 0 }, stems: [],
    };
    for (const entry of listRecordingEntries(this.options.moviesDir)) {
      if (!entry.audio) continue;
      const recordedAt = recordedAtMs(entry.stem);
      if (recordedAt === null || recordedAt >= cutoff) continue;
      const reason = this.skipReason(entry.stem, "remove");
      if (reason === "no_transcript") { plan.kept.noTranscript += 1; continue; }
      if (reason) { plan.kept.inUse += 1; continue; }
      plan.count += 1;
      plan.bytes += this.audioBytes(entry.stem);
      plan.stems.push(entry.stem);
    }
    return plan;
  }

  /**
   * Remove the audio of recordings older than `olderThanDays` that have a
   * transcript. Transcripts, summaries, notes and tags stay.
   */
  removeAudio(olderThanDays: number): { removed: number; freedBytes: number; kept: AudioRemovalPlan["kept"] } {
    const plan = this.removalPlan(olderThanDays);
    let removed = 0;
    let freedBytes = 0;
    for (const stem of plan.stems) {
      if (this.skipReason(stem, "remove") !== null) { plan.kept.inUse += 1; continue; }
      recordingActionLocks.set(stem, "Audio removal");
      try {
        freedBytes += this.removeRecordingAudio(stem);
        removed += 1;
      } catch (error) {
        this.log(`could not remove the audio of ${stem}: ${(error as Error).message}`);
      } finally {
        recordingActionLocks.delete(stem);
      }
    }
    if (removed) this.options.pubsub?.publish("recordings-changed", { reason: "changed" });
    return { removed, freedBytes, kept: plan.kept };
  }

  /** Delete saved dictation clips; dictated text is not kept there. */
  deleteDictationAudio(): { deleted: number; freedBytes: number } {
    let deleted = 0;
    let freedBytes = 0;
    for (const file of filesIn(this.options.dictationDir, (name) => DICTATION_AUDIO_RE.test(name))) {
      if (this.now() - file.mtimeMs < SETTLE_MS) continue; // a dictation may be recording now
      try {
        unlinkSync(file.path);
        deleted += 1;
        freedBytes += file.bytes;
      } catch { /* removed meanwhile */ }
    }
    return { deleted, freedBytes };
  }

  close(): void {
    this.closed = true;
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.queue.length = 0;
    this.queued.clear();
    this.currentAbort?.abort();
  }

  /** Resolves when queued work has run; for tests and shutdown. */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private isFile(path: string): boolean {
    try { return lstatSync(path).isFile(); } catch { return false; }
  }

  private audioBytes(stem: string): number {
    let bytes = 0;
    for (const format of ["wav", "m4a"] as const) {
      try { bytes += lstatSync(recordingAudioPath(this.options.moviesDir, stem, format)).size; } catch { /* absent */ }
    }
    return bytes;
  }

  /** Why a recording's audio must be left alone now, or null. */
  private skipReason(stem: string, purpose: "compress" | "remove" = "compress"): SkipReason | null {
    if (!isRecordingStem(stem)) return "not_wav";
    if (recordingActionLocks.has(stem)) return "in_use";
    const task = this.options.host.latestForRecording(stem);
    if (task && CURRENT_TASK_STATES.has(task.state)) return "processing";
    const attempt = this.options.host.getActivationAttempt();
    if (attempt?.recordingStem === stem && !this.options.host.getCoreActivationEvidence()) return "activation";
    const audio = recordingAudioFile(this.options.moviesDir, stem);
    if (!audio) return "not_wav";
    if (purpose === "compress" && audio.format !== "wav") return "not_wav";
    try {
      if (this.now() - lstatSync(audio.path).mtimeMs < SETTLE_MS) return "recent";
    } catch {
      return "not_wav";
    }
    if (purpose === "remove") {
      try {
        if (statSync(join(this.options.moviesDir, `${stem}.transcript.txt`)).size === 0) return "no_transcript";
      } catch {
        return "no_transcript";
      }
    }
    return null;
  }

  private enqueue(item: QueueItem): void {
    if (this.closed || this.queued.has(item.stem) || this.currentItem?.stem === item.stem) return;
    this.queue.push(item);
    this.queued.add(item.stem);
    if (!this.running) {
      this.running = this.drain().finally(() => { this.running = null; });
    }
  }

  private async drain(): Promise<void> {
    while (!this.closed && this.queue.length) {
      const item = this.queue.shift()!;
      this.queued.delete(item.stem);
      this.currentItem = item;
      this.currentAbort = new AbortController();
      if (item.source === "job") this.jobState.current = item.stem;
      let outcome: Outcome | null = null;
      let failure: string | null = null;
      try {
        outcome = await this.compress(item.stem, this.currentAbort.signal);
      } catch (error) {
        failure = (error as Error).message;
        if (!this.currentAbort.signal.aborted) this.log(`could not compress ${item.stem}: ${failure}`);
      }
      const aborted = this.currentAbort.signal.aborted;
      this.currentItem = null;
      this.currentAbort = null;
      if (item.source === "job") this.recordJobOutcome(outcome, aborted ? null : failure);
      else if (outcome?.kind === "skipped" && (outcome.reason === "recent" || outcome.reason === "in_use" || outcome.reason === "processing")) {
        this.retryLater(item);
      }
    }
  }

  private retryLater(item: QueueItem): void {
    if (item.attempt >= AUTO_RETRIES || this.closed) return;
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (this.options.archiveFormat() === "aac") this.enqueue({ ...item, attempt: item.attempt + 1 });
    }, this.options.retryMs ?? SETTLE_MS);
    timer.unref?.();
    this.timers.add(timer);
  }

  private recordJobOutcome(outcome: Outcome | null, failure: string | null): void {
    const job = this.jobState;
    job.current = null;
    if (outcome?.kind === "compressed") {
      job.done += 1;
      job.savedBytes += outcome.savedBytes;
    } else if (outcome?.kind === "skipped") {
      job.skipped += 1;
    } else if (failure) {
      job.failed += 1;
      job.lastError = failure;
    }
    const remaining = this.queue.some((item) => item.source === "job");
    if (job.state === "cancelling" || !remaining) this.finishJob();
  }

  private finishJob(): void {
    this.jobState.state = "idle";
    this.jobState.current = null;
    this.jobState.finishedAt = new Date(this.now()).toISOString();
  }

  private async verified(path: string, source: WavInfo): Promise<boolean> {
    try {
      const probe = await this.options.codec.probe(path);
      const tolerance = Math.max(1, source.durationSeconds * 0.002);
      return probe.format === "aac" &&
        probe.channels === source.channels &&
        Math.abs(probe.durationSeconds - source.durationSeconds) <= tolerance;
    } catch {
      return false;
    }
  }

  private async compress(stem: string, signal: AbortSignal): Promise<Outcome> {
    const reason = this.skipReason(stem);
    if (reason) return { kind: "skipped", reason };
    const dir = this.options.moviesDir;
    const wav = recordingAudioPath(dir, stem, "wav");
    const m4a = recordingAudioPath(dir, stem, "m4a");
    const temp = join(dir, `.${stem}.compressing.m4a`);
    const info = readWavInfo(wav);
    if (!info?.dataBytes) return { kind: "skipped", reason: "not_wav" };
    recordingActionLocks.set(stem, "Audio compression");
    try {
      const before = statSync(wav);
      // A conversion that stopped after the AAC file was in place. Yulu puts an
      // AAC file there only once it is verified, so one that does not match is
      // not Yulu's to replace: keep both and say so.
      if (this.isFile(m4a)) {
        if (await this.verified(m4a, info)) return this.replaceWav(stem, wav, before.size, m4a);
        this.log(`kept ${stem}.wav: ${stem}.m4a exists and does not match it`);
        return { kind: "skipped", reason: "conflict" };
      }
      rmSync(temp, { force: true });
      await this.options.codec.encodeAac(wav, temp, signal);
      if (signal.aborted) throw new Error("compression was cancelled");
      if (!(await this.verified(temp, info))) throw new Error("the compressed audio did not match the recording");
      fsyncPath(temp, "r+");
      chmodSync(temp, before.mode & 0o777);
      // Keep the recording's time so it keeps its place in the list.
      utimesSync(temp, before.atime, before.mtime);
      const after = statSync(wav);
      if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) {
        rmSync(temp, { force: true });
        return { kind: "skipped", reason: "recent" };
      }
      const task = this.options.host.latestForRecording(stem);
      if (task && CURRENT_TASK_STATES.has(task.state)) {
        rmSync(temp, { force: true });
        return { kind: "skipped", reason: "processing" };
      }
      renameSync(temp, m4a);
      fsyncDir(dir);
      return this.replaceWav(stem, wav, before.size, m4a);
    } catch (error) {
      rmSync(temp, { force: true });
      throw error;
    } finally {
      recordingActionLocks.delete(stem);
    }
  }

  private replaceWav(stem: string, wav: string, wavBytes: number, m4a: string): Outcome {
    unlinkSync(wav);
    fsyncDir(this.options.moviesDir);
    this.options.pubsub?.publish("recordings-changed", { reason: "changed" });
    let m4aBytes = 0;
    try { m4aBytes = statSync(m4a).size; } catch { /* listed meanwhile */ }
    this.log(`compressed ${stem}: ${wavBytes} → ${m4aBytes} bytes`);
    return { kind: "compressed", savedBytes: Math.max(0, wavBytes - m4aBytes) };
  }

  private removeRecordingAudio(stem: string): number {
    const dir = this.options.moviesDir;
    const audio = recordingAudioFile(dir, stem);
    if (!audio) return 0;
    const stat = statSync(audio.path);
    const record = {
      schema_version: 1,
      removed_at: new Date(this.now()).toISOString(),
      format: audio.format,
      bytes: stat.size,
      duration_seconds: audioDurationSeconds(audio),
      audio_mtime_ms: stat.mtimeMs,
    };
    // The record goes first: if the removal stops halfway, the audio that is
    // left still wins over the record.
    const marker = audioRemovedMarkerPath(dir, stem);
    const temp = `${marker}.tmp.${process.pid}`;
    writeFileSync(temp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
    fsyncPath(temp, "r+");
    renameSync(temp, marker);
    let freed = 0;
    const files: RecordingAudioFile[] = [audio];
    if (audio.format === "wav" && this.isFile(recordingAudioPath(dir, stem, "m4a"))) {
      files.push({ path: recordingAudioPath(dir, stem, "m4a"), format: "m4a" });
    }
    const clean = join(dir, `${stem}.clean.wav`);
    for (const path of [...files.map((file) => file.path), clean]) {
      try {
        const bytes = lstatSync(path).size;
        unlinkSync(path);
        freed += bytes;
      } catch { /* absent */ }
    }
    fsyncDir(dir);
    return freed;
  }
}
