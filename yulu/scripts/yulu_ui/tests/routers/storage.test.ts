import { afterEach, describe, expect, it } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AudioArchive } from "../../src/audioArchive.js";
import { storageRouter } from "../../src/routers/storage.js";
import { createCaller, type AppContext } from "../../src/trpc.js";

describe("storage router", () => {
  let root = "";
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
    root = "";
  });

  function setup(uiMutationAuthorized = true) {
    root = mkdtempSync(join(tmpdir(), "yulu-storage-router-"));
    const dictationDir = join(root, "Dictation");
    mkdirSync(dictationDir);
    const old = join(root, "Old_20250101_090000.wav");
    writeFileSync(old, Buffer.alloc(1_000));
    writeFileSync(join(root, "Old_20250101_090000.transcript.txt"), "text\n");
    const time = new Date(Date.now() - 86_400_000);
    utimesSync(old, time, time);
    const archive = new AudioArchive({
      moviesDir: root,
      dictationDir,
      archiveFormat: () => "aac",
      host: { latestForRecording: () => null, getActivationAttempt: () => null, getCoreActivationEvidence: () => null },
      codec: { encodeAac: async () => {}, probe: async () => { throw new Error("unused"); }, decodeToWav: async () => {} },
      log: () => {},
    });
    const ctx = { uiMutationAuthorized, audioArchive: archive } as unknown as AppContext;
    return { caller: createCaller(storageRouter, ctx), old, archive };
  }

  it("shows the removal plan without the recordings it names", async () => {
    const { caller } = setup();
    const plan = await caller.removalPlan({ olderThanDays: 30 });
    expect(plan).toEqual({ olderThanDays: 30, count: 1, bytes: 1_000, kept: { noTranscript: 0, inUse: 0 } });
  });

  it("removes audio only with explicit confirmation and the UI bearer", async () => {
    const { caller, old } = setup();
    await expect(caller.removeAudio({ olderThanDays: 30 } as never)).rejects.toThrow();
    await expect(caller.removeAudio({ olderThanDays: 30, confirmed: false } as never)).rejects.toThrow();
    expect(existsSync(old)).toBe(true);
    await expect(caller.removeAudio({ olderThanDays: 30, confirmed: true }))
      .resolves.toMatchObject({ removed: 1, freedBytes: 1_000 });
    expect(existsSync(old)).toBe(false);

    const unauthorized = setup(false);
    await expect(unauthorized.caller.removeAudio({ olderThanDays: 30, confirmed: true })).rejects.toThrow("UI mutation bearer required");
    await expect(unauthorized.caller.compress()).rejects.toThrow("UI mutation bearer required");
    await expect(unauthorized.caller.deleteDictationAudio({ confirmed: true })).rejects.toThrow("UI mutation bearer required");
    expect(existsSync(unauthorized.old)).toBe(true);
  });

  it("is unavailable without the Host's audio archive", async () => {
    const caller = createCaller(storageRouter, {} as AppContext);
    await expect(caller.usage()).rejects.toThrow("Audio storage is unavailable");
  });
});
