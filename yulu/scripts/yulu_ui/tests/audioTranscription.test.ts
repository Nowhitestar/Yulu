import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { AudioTranscriptionService } from "../src/audioTranscription.js";
import { buildGlossaryContract } from "../src/glossaryContract.js";

function setup(engine: "local" | "xai", xaiConsent = true) {
  const configValue = { transcription: { engine } };
  const config = { read: () => configValue };
  const local = {
    provider: "local-test",
    status: vi.fn(() => ({ ready: true, error: "" })),
    warm: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    feed: vi.fn(async () => ({ updates: {} })),
    finish: vi.fn(async () => ({ updates: {} })),
    abort: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  const xai = {
    provider: "xai-oauth:yulu",
    credentialStatus: vi.fn(() => ({ connected: true, detail: "connected" })),
    warm: vi.fn(async () => {}),
    start: vi.fn(async () => {}),
    feed: vi.fn(async () => ({ updates: {} })),
    finish: vi.fn(async () => ({ updates: {} })),
    abort: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    transcribeFile: vi.fn(async () => ({ transcript: "xAI transcript", provider: "xai-oauth:yulu", chunks: 1, language: "zh" as const })),
    testCredential: vi.fn(async () => ({ ok: true as const, provider: "xai-oauth:yulu" })),
  };
  const service = new AudioTranscriptionService(
    config as never,
    local as never,
    xai as never,
    () => xaiConsent,
    () => buildGlossaryContract([{ term: "Agent Key", canonical: "AgentKey", scope: "both" }]),
  );
  return { configValue, local, xai, service };
}

describe("AudioTranscriptionService", () => {
  it("keeps every dictation mode mic-only and excludes glossary hints", async () => {
    const { xai, service } = setup("xai");
    await service.start("zh", { dictation: true });
    expect(xai.start).toHaveBeenCalledWith("zh", { dictation: true, glossary: undefined });
    await service.abort();
  });
  it("includes the live glossary in selected xAI realtime sessions", async () => {
    const { xai, service } = setup("xai");
    await service.start("zh");
    expect(xai.start).toHaveBeenCalledWith("zh", expect.objectContaining({ glossary: expect.objectContaining({ prompt: "AgentKey" }) }));
    await service.abort();
  });

  it("rejects realtime and final xAI audio processing without current disclosure consent", async () => {
    const { local, xai, service } = setup("xai", false);

    await expect(service.start("zh")).rejects.toThrow("current Cloud Transcription Consent");
    await expect(service.transcribeFile("/tmp/not-opened.wav", "zh"))
      .rejects.toThrow("current Cloud Transcription Consent");
    expect(xai.start).not.toHaveBeenCalled();
    expect(xai.transcribeFile).not.toHaveBeenCalled();
    expect(local.start).not.toHaveBeenCalled();
  });

  it("does not require cloud consent for selected local transcription", async () => {
    const { local, xai, service } = setup("local", false);

    await service.start("zh");
    expect(local.start).toHaveBeenCalledOnce();
    expect(xai.start).not.toHaveBeenCalled();
  });

  it("does not fall back to local when the selected xAI engine fails", async () => {
    const { local, xai, service } = setup("xai");
    xai.transcribeFile.mockRejectedValueOnce(new Error("xAI offline"));

    await expect(service.transcribeFile("/tmp/not-opened.wav", "zh")).rejects.toThrow("xAI offline");
    expect(local.start).not.toHaveBeenCalled();
  });

  it("preserves the transport cause for actionable dictation errors", async () => {
    const { service, xai } = setup("xai");
    const cause = Object.assign(new Error("TLS connection reset"), { code: "ECONNRESET" });
    const failure = new TypeError("fetch failed", { cause });
    xai.transcribeFile.mockRejectedValueOnce(failure);
    await expect(service.transcribeFile("/tmp/not-opened.wav", "zh")).rejects.toMatchObject({
      name: "AgentUnavailableError", message: "fetch failed", cause: failure,
    });
  });

  it("uses a finished trusted realtime transcript when final xAI transcription fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "yulu-audio-transcription-"));
    const audioPath = join(dir, "Demo_20260805_140009.wav");
    writeFileSync(audioPath.replace(/\.wav$/, ".realtime.transcript.txt"), "完整的实时转写");
    writeFileSync(audioPath.replace(/\.wav$/, ".realtime.coverage.json"), JSON.stringify({
      provider: "xai-oauth:yulu",
      chunks: 231,
      trusted: true,
      finished: true,
    }));
    const { local, xai, service } = setup("xai");
    xai.transcribeFile.mockRejectedValueOnce(new Error("xAI returned an empty transcript"));

    try {
      await expect(service.transcribeFile(audioPath, "zh")).resolves.toEqual({
        transcript: "完整的实时转写",
        provider: "xai-oauth:yulu",
        chunks: 231,
        language: "zh",
      });
      expect(local.start).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("decodes a compressed recording to a temporary WAV for the local engine", async () => {
    const { local, xai } = setup("local");
    const root = mkdtempSync(join(tmpdir(), "yulu-local-m4a-"));
    try {
      const m4a = join(root, "Weekly_20261130_090000.m4a");
      writeFileSync(m4a, "aac");
      let decodedTo = "";
      const decodeToWav = vi.fn(async (_source: string, target: string) => {
        decodedTo = target;
        const pcm = Buffer.alloc(48_000 * 4);
        const header = Buffer.alloc(44);
        header.write("RIFF", 0, "ascii");
        header.writeUInt32LE(36 + pcm.length, 4);
        header.write("WAVEfmt ", 8, "ascii");
        header.writeUInt32LE(16, 16);
        header.writeUInt16LE(1, 20);
        header.writeUInt16LE(2, 22);
        header.writeUInt32LE(48_000, 24);
        header.writeUInt32LE(192_000, 28);
        header.writeUInt16LE(4, 32);
        header.writeUInt16LE(16, 34);
        header.write("data", 36, "ascii");
        header.writeUInt32LE(pcm.length, 40);
        writeFileSync(target, Buffer.concat([header, pcm]));
      });
      local.finish.mockResolvedValueOnce({ updates: { mic: { stable: [{ text: "从压缩录音转写", endMs: 900 }] } } } as never);
      const service = new AudioTranscriptionService(
        { read: () => ({ transcription: { engine: "local" } }) } as never,
        local as never,
        xai as never,
        () => true,
        undefined,
        { decodeToWav },
      );

      await expect(service.transcribeFile(m4a, "zh")).resolves.toMatchObject({ transcript: "从压缩录音转写" });
      expect(decodeToWav).toHaveBeenCalledWith(m4a, expect.stringMatching(/recording\.wav$/));
      expect(local.feed).toHaveBeenCalled();
      expect(existsSync(decodedTo)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("does not fall back to xAI when the selected local engine is unavailable", async () => {
    const { local, xai, service } = setup("local");
    local.status.mockReturnValueOnce({ ready: false, error: "local model missing" });

    await expect(service.transcribeFile("/tmp/not-opened.wav", "zh")).rejects.toThrow("local model missing");
    expect(xai.transcribeFile).not.toHaveBeenCalled();
  });

  it("locks a realtime session to the engine selected at start", async () => {
    const { configValue, local, xai, service } = setup("local");
    await service.start("zh");
    configValue.transcription.engine = "xai";
    await service.feed({ mic: Buffer.alloc(320) });
    await service.finish();

    expect(local.start).toHaveBeenCalledOnce();
    expect(local.feed).toHaveBeenCalledOnce();
    expect(local.finish).toHaveBeenCalledOnce();
    expect(xai.start).not.toHaveBeenCalled();
  });
});
