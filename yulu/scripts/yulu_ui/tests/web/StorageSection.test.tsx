import { beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MemoryRouter } from "react-router";
import { LanguageProvider } from "../../web/src/i18n/LanguageProvider.js";

const idleJob = {
  state: "idle", total: 0, done: 0, failed: 0, skipped: 0, savedBytes: 0,
  current: null, startedAt: null, finishedAt: null, lastError: null,
};
let usage: Record<string, unknown>;
let plan: Record<string, unknown>;
const compress = vi.fn(async () => ({ ...idleJob, state: "running", total: 2, startedAt: "2026-11-30T10:00:00.000Z" }));
const cancelCompression = vi.fn(async () => idleJob);
const removeAudio = vi.fn(async () => ({ removed: 12, freedBytes: 8_300_000_000, kept: { noTranscript: 0, inUse: 0 } }));
const deleteDictationAudio = vi.fn(async () => ({ deleted: 4, freedBytes: 2_000_000 }));
const update = vi.fn(async () => ({ daemonsNeedingRestart: [], daemonsNeedingSighup: [] }));

const schema = [
  { path: "audio.archive_format", category: "audio", label: "录音保存格式", type: "select", reload: { kind: "none" } },
];

vi.mock("../../web/src/ws.js", () => ({
  WsProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  useWsChannel: () => {},
}));

vi.mock("../../web/src/trpc.js", () => {
  return {
    trpc: {
      config: {
        get: { useQuery: () => ({ data: { audio: { archive_format: "aac" } }, isPending: false }) },
        schema: { useQuery: () => ({ data: schema, isPending: false }) },
        update: { useMutation: () => ({ mutateAsync: update }) },
      },
      storage: {
        usage: { useQuery: () => ({ data: usage, isPending: false, refetch: async () => ({}) }) },
        removalPlan: { useQuery: () => ({ data: plan, isPending: false, refetch: async () => ({}) }) },
        compress: { useMutation: () => ({ mutateAsync: compress, isPending: false }) },
        cancelCompression: { useMutation: () => ({ mutateAsync: cancelCompression, isPending: false }) },
        removeAudio: { useMutation: () => ({ mutateAsync: removeAudio, isPending: false }) },
        deleteDictationAudio: { useMutation: () => ({ mutateAsync: deleteDictationAudio, isPending: false }) },
      },
      system: {
        dbStats: { useQuery: () => ({ data: [] }) },
        logPaths: { useQuery: () => ({ data: [] }) },
        openInFinder: { useMutation: () => ({ mutate: vi.fn() }) },
      },
      search: { reindex: { useMutation: () => ({ mutateAsync: vi.fn(), isPending: false }) } },
      recording: { state: { useQuery: () => ({ data: { state: "idle" } }) } },
      useUtils: () => ({
        storage: { removalPlan: { invalidate: vi.fn() } },
        recordings: { invalidate: vi.fn() },
        config: { get: { setData: vi.fn(), invalidate: vi.fn() } },
      }),
    },
  };
});

import { StorageSection, formatStorageBytes } from "../../web/src/components/settings/StorageSection.js";

const tracker = { record: vi.fn(), statusFor: () => null, clearDaemon: vi.fn(), daemons: new Map() } as never;

function mount() {
  localStorage.setItem("yulu_ui.lang", "zh");
  return render(<MemoryRouter><LanguageProvider><StorageSection tracker={tracker} /></LanguageProvider></MemoryRouter>);
}

beforeEach(() => {
  vi.clearAllMocks();
  usage = {
    archiveFormat: "aac",
    recordings: { count: 150, wav: { count: 140, bytes: 100_000_000_000 }, m4a: { count: 10, bytes: 430_000_000 }, audioRemoved: 0 },
    compressible: { count: 140, bytes: 100_000_000_000, estimatedBytes: 6_200_000_000 },
    dictation: { count: 4, bytes: 2_000_000 },
    job: idleJob,
  };
  plan = { olderThanDays: 180, count: 12, bytes: 8_300_000_000, kept: { noTranscript: 2, inUse: 0 } };
});

describe("StorageSection", () => {
  it("formats sizes in decimal units, as Finder shows them", () => {
    expect(formatStorageBytes(100_430_000_000)).toBe("100 GB");
    expect(formatStorageBytes(6_200_000_000)).toBe("6.2 GB");
    expect(formatStorageBytes(43_000_000)).toBe("43.0 MB");
    expect(formatStorageBytes(0)).toBe("0 MB");
  });

  it("shows what recordings take and what compressing earlier ones frees", async () => {
    mount();
    expect(screen.getByText("150 个录音 · 100 GB")).toBeInTheDocument();
    expect(screen.getByText(/140 个 WAV 录音占用 100 GB，压缩为 AAC 后约可释放 93.8 GB/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "开始压缩" }));
    expect(compress).toHaveBeenCalledTimes(1);
  });

  it("shows progress while compressing and can stop", async () => {
    usage = { ...usage, job: { ...idleJob, state: "running", total: 140, done: 30, savedBytes: 20_000_000_000, startedAt: "x" } };
    mount();
    expect(screen.getByText("正在压缩 30/140 · 已释放 20.0 GB")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "停止" }));
    expect(cancelCompression).toHaveBeenCalledTimes(1);
  });

  it("removes older audio only after an explicit confirmation that says what is kept", async () => {
    mount();
    expect(screen.getByText("12 个录音 · 8.3 GB")).toBeInTheDocument();
    expect(screen.getByText("2 个较早的录音还没有文字记录，会保留音频。")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "删除音频…" }));
    expect(removeAudio).not.toHaveBeenCalled();
    const dialog = screen.getByRole("alertdialog", { name: "删除旧录音的音频" });
    expect(dialog).toHaveTextContent("删除 180 天前 12 个录音的音频，释放 8.3 GB？此操作无法撤销。");

    await userEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    expect(removeAudio).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "删除音频…" }));
    await userEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "删除音频" }));
    expect(removeAudio).toHaveBeenCalledWith({ olderThanDays: 180, confirmed: true });
    expect(await screen.findByText("已删除 12 个录音的音频，释放了 8.3 GB。")).toBeInTheDocument();
  });

  it("deletes dictation audio after confirmation", async () => {
    mount();
    await userEvent.click(screen.getByRole("button", { name: "删除…" }));
    await userEvent.click(within(screen.getByRole("alertdialog", { name: "听写音频" })).getByRole("button", { name: "删除" }));
    expect(deleteDictationAudio).toHaveBeenCalledWith({ confirmed: true });
  });

  it("offers nothing to do when everything is compressed", () => {
    usage = { ...usage, compressible: { count: 0, bytes: 0, estimatedBytes: 0 }, dictation: { count: 0, bytes: 0 } };
    plan = { ...plan, count: 0, bytes: 0, kept: { noTranscript: 0, inUse: 0 } };
    mount();
    expect(screen.getByText("没有需要压缩的 WAV 录音。")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "开始压缩" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "删除音频…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "删除…" })).toBeDisabled();
  });
});
