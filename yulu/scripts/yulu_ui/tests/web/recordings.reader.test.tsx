import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import { MemoryRouter, Routes, Route } from "react-router";

const getMock = vi.fn();
const reprocessMutate = vi.fn();
const transcribeMutate = vi.fn();
const summarizeMutate = vi.fn();
const shareRecordingMutate = vi.fn();
const reconcileRecordingShareMutate = vi.fn();
const abandonRecordingShareMutate = vi.fn();
const renameMutate = vi.fn();
const setTagsMutate = vi.fn();
const deleteMutate = vi.fn();
const confirmDeliveryMutate = vi.fn();
const abandonDeliveryMutate = vi.fn();
const retryTaskMutate = vi.fn();
const createSummaryAttemptFromUnknownMutate = vi.fn();
const renameSpeakerMutate = vi.fn();
const mergeSpeakersMutate = vi.fn();
const assignSegmentSpeakerMutate = vi.fn();
const acknowledgeGuidedCompletionMutate = vi.fn();
const promptListMock = vi.fn();
const navigateMock = vi.fn();
const confirmMock = vi.fn(() => true);
const clipboardWriteText = vi.fn(() => Promise.resolve());

vi.mock("../../web/src/trpc.js", () => ({
  trpc: {
    recordings: {
      get: { useQuery: (...a: unknown[]) => getMock(...a) },
      waveform: { useQuery: () => ({ data: undefined }) },
      reprocess: { useMutation: () => ({ mutate: reprocessMutate, isPending: false }) },
      transcribe: { useMutation: () => ({ mutate: transcribeMutate, isPending: false }) },
      summarize: { useMutation: () => ({ mutate: summarizeMutate, isPending: false }) },
      shareRecording: { useMutation: () => ({ mutate: shareRecordingMutate, isPending: false }) },
      reconcileRecordingShare: { useMutation: () => ({ mutate: reconcileRecordingShareMutate, isPending: false }) },
      abandonRecordingShare: { useMutation: () => ({ mutate: abandonRecordingShareMutate, isPending: false }) },
      rename: { useMutation: () => ({ mutate: renameMutate, isPending: false }) },
      setTags: { useMutation: () => ({ mutate: setTagsMutate, isPending: false }) },
      delete: { useMutation: () => ({ mutate: deleteMutate, isPending: false }) },
      renameSpeaker: { useMutation: () => ({ mutate: renameSpeakerMutate, isPending: false }) },
      mergeSpeakers: { useMutation: () => ({ mutate: mergeSpeakersMutate, isPending: false }) },
      assignSegmentSpeaker: { useMutation: () => ({ mutate: assignSegmentSpeakerMutate, isPending: false }) },
    },
    prompts: {
      list: { useQuery: (...a: unknown[]) => promptListMock(...a) },
    },
    agentTasks: {
      retry: { useMutation: () => ({ mutate: retryTaskMutate, isPending: false }) },
      createSummaryAttemptFromUnknown: {
        useMutation: () => ({ mutate: createSummaryAttemptFromUnknownMutate, isPending: false }),
      },
      confirmNotionDelivery: { useMutation: () => ({ mutate: confirmDeliveryMutate, isPending: false }) },
      abandonNotionDelivery: { useMutation: () => ({ mutate: abandonDeliveryMutate, isPending: false }) },
    },
    activation: {
      acknowledgeGuidedCompletion: {
        useMutation: () => ({ mutate: acknowledgeGuidedCompletionMutate, isPending: false }),
      },
    },
  },
}));
vi.mock("../../web/src/ws.js", () => ({ useWsChannel: () => {} }));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: vi.fn(), setQueryData: vi.fn() }),
}));
vi.mock("react-router", async (orig) => ({
  ...(await orig<typeof import("react-router")>()),
  useNavigate: () => navigateMock,
}));
vi.mock("../../web/src/hooks/useConfirm.js", () => ({ useConfirm: () => confirmMock }));
vi.mock("../../web/src/components/AudioPlayer.js", () => ({ AudioPlayer: () => <div data-testid="audio" /> }));
vi.mock("../../web/src/components/TranscriptView.js", async (orig) => ({
  ...(await orig<typeof import("../../web/src/components/TranscriptView.js")>()),
  TranscriptView: ({ text }: { text: string }) => <div>{text}</div>,
}));
vi.mock("../../web/src/components/MarkdownView.js", () => ({ MarkdownView: ({ text }: { text: string }) => <div data-testid="markdown">{text}</div> }));

import { RecordingReader } from "../../web/src/routes/inbox/recordings.$stem";
import { LanguageProvider } from "../../web/src/i18n/LanguageProvider.js";

const baseData = {
  stem: "TeamSync_20260102_090000", type: "meeting" as const, title: "TeamSync",
  tags: [] as string[], mtimeMs: 1, transcript: "t", summary: "s",
  status: "idle", wavPath: "/tmp/TeamSync_20260102_090000.wav",
  audioPath: "/tmp/TeamSync_20260102_090000.wav", audioFormat: "wav", audioRemoved: false,
};

function renderAt(stem: string, lang?: "zh" | "en", search = "") {
  if (lang) localStorage.setItem("yulu_ui.lang", lang);
  const reader = <Routes><Route path="/inbox/:stem" element={<RecordingReader />} /></Routes>;
  return render(
    <MemoryRouter initialEntries={[`/inbox/${stem}${search}`]}>
      {lang ? <LanguageProvider>{reader}</LanguageProvider> : reader}
    </MemoryRouter>
  );
}

/** Reprocessing, renaming and deleting wait behind the "more" menu. */
function openMore() {
  fireEvent.click(screen.getByRole("button", { name: /^(更多操作|More actions)$/ }));
}

beforeEach(() => {
  localStorage.removeItem("yulu_ui.lang");
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: clipboardWriteText },
    configurable: true,
  });
  clipboardWriteText.mockClear();
  reprocessMutate.mockClear();
  transcribeMutate.mockClear(); summarizeMutate.mockClear(); shareRecordingMutate.mockClear(); abandonRecordingShareMutate.mockClear();
  reconcileRecordingShareMutate.mockReset();
  promptListMock.mockReset();
  promptListMock.mockReturnValue({ data: [] });
  renameMutate.mockClear(); setTagsMutate.mockClear(); deleteMutate.mockClear();
  confirmDeliveryMutate.mockClear(); abandonDeliveryMutate.mockClear();
  retryTaskMutate.mockClear();
  createSummaryAttemptFromUnknownMutate.mockClear();
  acknowledgeGuidedCompletionMutate.mockClear();
  renameSpeakerMutate.mockClear(); mergeSpeakersMutate.mockClear(); assignSegmentSpeakerMutate.mockClear();
  navigateMock.mockClear(); confirmMock.mockClear(); confirmMock.mockReturnValue(true);
});

describe("RecordingReader", () => {
  it("opens the guided saved note before acknowledging completion at the destination", () => {
    getMock.mockReturnValue({ data: baseData, isPending: false });
    renderAt(baseData.stem, "en", "?activation=complete&activationTaskId=guided-task-131");

    expect(screen.getByRole("status")).toHaveTextContent("Core Activation complete");
    expect(screen.getByRole("tab", { name: "Summary" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("markdown")).toHaveTextContent("s");
    expect(acknowledgeGuidedCompletionMutate).toHaveBeenCalledWith({ taskId: "guided-task-131" });
  });

  it("puts live notes between the summary and the transcript, and copies them with the attendee's notes", async () => {
    getMock.mockReturnValue({ data: {
      ...baseData,
      transcriptSource: "realtime",
      liveNotes: {
        markdown: "## Decisions\n\n- Ship incremental sync",
        myNotes: [{ at: new Date(2026, 0, 2, 9, 41).toISOString(), text: "Budget is 200k" }],
        language: "en",
      },
    }, isPending: false });
    renderAt(baseData.stem, "en");

    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Summary", "Notes", "Transcript"]);
    fireEvent.click(screen.getByRole("tab", { name: "Notes" }));
    expect(screen.getByTestId("markdown")).toHaveTextContent("Ship incremental sync");
    expect(screen.getByRole("heading", { name: "My notes" })).toBeInTheDocument();
    expect(screen.getByText("Budget is 200k")).toBeInTheDocument();
    expect(screen.getByText("Written live during the meeting")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Copy notes Markdown" }));
    await waitFor(() => expect(clipboardWriteText).toHaveBeenCalledWith(
      "## Decisions\n\n- Ship incremental sync\n\n## My notes\n\n- 09:41 Budget is 200k",
    ));

    fireEvent.click(screen.getByRole("tab", { name: "Transcript" }));
    expect(screen.getByText(/From the live transcription during the meeting/)).toBeInTheDocument();
  });

  it("shows no notes tab when a recording has no live notes", () => {
    getMock.mockReturnValue({ data: { ...baseData, liveNotes: null, transcriptSource: "full" }, isPending: false });
    renderAt(baseData.stem, "en", "?tab=notes");
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Summary", "Transcript"]);
    expect(screen.getByRole("tab", { name: "Summary" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(screen.getByRole("tab", { name: "Transcript" }));
    expect(screen.queryByText(/From the live transcription/)).toBeNull();
  });

  it("shows the realtime transcript while the final transcript is not ready", () => {
    getMock.mockReturnValue({ data: { ...baseData, transcript: null, summary: null, realtime: "实时中文内容", hasRealtime: true }, isPending: false });
    renderAt("TeamSync_20260102_090000");
    openMore();
    fireEvent.click(screen.getByRole("tab", { name: "转写" }));
    expect(screen.getByText("实时中文内容")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /重新生成摘要/i })).toBeDisabled();
  });

  it("exposes transcription, summarization, and sharing as separate actions", () => {
    getMock.mockReturnValue({ data: { ...baseData, stem: "Memo_20260101_120000", title: "Memo" }, isPending: false });
    renderAt("Memo_20260101_120000");
    openMore();
    expect(screen.getByRole("button", { name: /重新转写/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /重新生成摘要/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /分享摘要/i })).toBeInTheDocument();
  });

  it("keeps only the summary template selector and removes Yulu model/speaker controls", () => {
    getMock.mockReturnValue({
      data: {
        ...baseData,
        summaryTemplateOptions: [
          { id: "p-summary", slug: "summary", name: "标准摘要", isAutoRun: true },
        ],
      },
      isPending: false,
    });
    const { container } = renderAt("TeamSync_20260102_090000");
    openMore();

    const menu = screen.getByRole("menu", { name: "更多操作" });
    expect(menu.querySelectorAll("select")).toHaveLength(1);
    expect(screen.getByRole("combobox", { name: /摘要模板/i })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: /转写模型/i })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /说话人数/i })).toBeNull();
    expect([...menu.querySelectorAll("button")].map((button) => button.textContent)).toEqual([
      "重新生成摘要", "重新转写", "重命名", "删除",
    ]);
    // Up front there is only Share and the way into this menu.
    const upFront = [...container.querySelectorAll<HTMLElement>(".reader-header-actions button")]
      .filter((button) => !button.closest('[role="menu"]'));
    expect(upFront).toHaveLength(2);
    expect(upFront[0]).toHaveAccessibleName(/分享摘要/);
    expect(upFront[1]).toHaveAccessibleName("更多操作");
  });

  it("shows load errors instead of pretending every recording is missing", () => {
    getMock.mockReturnValue({ data: undefined, error: new Error("connect ECONNREFUSED 127.0.0.1:7777"), isPending: false });
    renderAt("TeamSync_20260102_090000");
    expect(screen.getByText(/无法载入录音/)).toBeInTheDocument();
    expect(screen.queryByText(/未找到录音/)).toBeNull();
  });

  it("shows the immutable Share Action snapshot and cancellation makes no mutation", () => {
    getMock.mockReturnValue({ data: {
      ...baseData,
      recordingShare: {
        status: "ready",
        detail: "Ready for a fresh explicit Share Action",
        remediation: "",
        duplicateWarningRequired: false,
        latestAction: null,
        snapshot: {
          hash: "a".repeat(64),
          recordingStem: baseData.stem,
          summary: "s",
          summarySha256: "b".repeat(64),
          connection: { id: "codex", adapter: "codex", label: "Codex", updatedAt: "2026-08-28T09:00:00Z" },
          connector: "notion",
          destination: "Product Notes",
        },
      },
    }, isPending: false });
    renderAt(baseData.stem);

    fireEvent.click(screen.getByRole("button", { name: /分享摘要/i }));
    expect(screen.getByRole("dialog", { name: /确认分享摘要/i })).toHaveTextContent("s");
    expect(screen.getByRole("dialog", { name: /确认分享摘要/i })).toHaveTextContent("Codex");
    expect(screen.getByRole("dialog", { name: /确认分享摘要/i })).toHaveTextContent("Product Notes");
    fireEvent.click(screen.getByRole("button", { name: /取消/i }));
    expect(shareRecordingMutate).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /分享摘要/i }));
    fireEvent.click(screen.getByRole("button", { name: /确认分享/i }));
    expect(shareRecordingMutate).toHaveBeenCalledWith(
      {
        confirmed: true,
        actionId: expect.stringMatching(/^[0-9a-f-]{36}$/i),
        stem: baseData.stem,
        snapshotHash: "a".repeat(64),
        duplicateConfirmed: false,
      },
      expect.anything(),
    );
    expect(transcribeMutate).not.toHaveBeenCalled();
    expect(summarizeMutate).not.toHaveBeenCalled();
  });

  it("requires explicit duplicate confirmation and fences an Unknown Outcome from retry", () => {
    const snapshot = {
      hash: "a".repeat(64),
      recordingStem: baseData.stem,
      summary: "s",
      summarySha256: "b".repeat(64),
      connection: { id: "codex", adapter: "codex", label: "Codex", updatedAt: "2026-08-28T09:00:00Z" },
      connector: "notion" as const,
      destination: "Product Notes",
    };
    getMock.mockReturnValue({
      data: {
        ...baseData,
        recordingShare: {
          status: "ready",
          detail: "Ready",
          remediation: "",
          duplicateWarningRequired: true,
          latestAction: { id: "share-1", status: "verified", receiptId: "page-1", receiptUrl: "", detail: "Verified" },
          snapshot,
        },
      },
      isPending: false,
    });
    const rendered = renderAt(baseData.stem);

    fireEvent.click(screen.getByRole("button", { name: /分享摘要/i }));
    expect(screen.getByRole("alert")).toHaveTextContent("全新的显式 Share Action");
    fireEvent.click(screen.getByRole("button", { name: /确认再次分享/i }));
    expect(shareRecordingMutate).toHaveBeenCalledWith(
      expect.objectContaining({ snapshotHash: snapshot.hash, duplicateConfirmed: true }),
      expect.anything(),
    );

    rendered.unmount();
    shareRecordingMutate.mockClear();
    getMock.mockReturnValue({
      data: {
        ...baseData,
        recordingShare: {
          status: "unknown",
          detail: "Receipt verification timed out",
          remediation: "Do not retry. Reconcile or abandon Share Action share-unknown.",
          duplicateWarningRequired: false,
          latestAction: { id: "share-unknown", status: "unknown", receiptId: "", receiptUrl: "", detail: "Timed out" },
          snapshot,
        },
      },
      isPending: false,
    });
    renderAt(baseData.stem);

    fireEvent.click(screen.getByRole("button", { name: /分享摘要/i }));
    expect(screen.getByText(/Do not retry/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /确认分享/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /核对已有回执/i })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /放弃结果未知的尝试/i }));
    expect(abandonRecordingShareMutate).toHaveBeenCalledWith(
      { actionId: "share-unknown", confirmed: true },
      expect.anything(),
    );
    expect(shareRecordingMutate).not.toHaveBeenCalled();
  });

  it("prefills and pins an unknown receipt for explicit read-only reconciliation, and keeps failures visible in the dialog", () => {
    const receiptUrl = "https://notion.so/existing-page";
    getMock.mockReturnValue({ data: {
      ...baseData,
      recordingShare: {
        status: "unknown", detail: "Read-back timed out", remediation: "Do not retry.", duplicateWarningRequired: false,
        latestAction: { id: "share-unknown", status: "unknown", receiptId: "existing-page", receiptUrl, detail: "Read-back timed out" },
        snapshot: {
          hash: "a".repeat(64), recordingStem: baseData.stem, summary: "s", summarySha256: "b".repeat(64),
          connection: { id: "codex", adapter: "codex", label: "Codex", updatedAt: "2026-09-14" },
          connector: "notion", destination: "Private QA",
        },
      },
    }, isPending: false });
    reconcileRecordingShareMutate.mockImplementationOnce((_input, options) => options.onError(new Error("Original content still does not match")));
    renderAt(baseData.stem);
    fireEvent.click(screen.getByRole("button", { name: /分享摘要/i }));
    expect(screen.getByLabelText("回执 ID")).toHaveValue("existing-page");
    expect(screen.getByLabelText("回执 ID")).toHaveAttribute("readonly");
    expect(screen.getByLabelText("回执 URL")).toHaveValue(receiptUrl);
    expect(screen.getByLabelText("回执 URL")).toHaveAttribute("readonly");
    expect(reconcileRecordingShareMutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /核对已有回执（只读）/i }));
    expect(reconcileRecordingShareMutate).toHaveBeenCalledExactlyOnceWith({
      actionId: "share-unknown", receiptId: "existing-page", receiptUrl, confirmed: true,
    }, expect.anything());
    expect(screen.getByRole("dialog", { name: /确认分享摘要/ })).toHaveTextContent("Original content still does not match");
    expect(screen.getByRole("button", { name: /确认分享/i })).toBeDisabled();
    expect(shareRecordingMutate).not.toHaveBeenCalled();
    expect(abandonRecordingShareMutate).not.toHaveBeenCalled();
    expect(transcribeMutate).not.toHaveBeenCalled();
    expect(summarizeMutate).not.toHaveBeenCalled();
  });

  it("surfaces a durable non-verified Share Action outcome instead of claiming success", () => {
    shareRecordingMutate.mockImplementationOnce((_input, options) => options.onSuccess({
      latestAction: { status: "unknown", detail: "Receipt verification timed out" },
    }));
    getMock.mockReturnValue({
      data: {
        ...baseData,
        recordingShare: {
          status: "ready",
          detail: "Ready",
          remediation: "",
          duplicateWarningRequired: false,
          latestAction: null,
          snapshot: {
            hash: "a".repeat(64),
            recordingStem: baseData.stem,
            summary: "s",
            summarySha256: "b".repeat(64),
            connection: { id: "codex", adapter: "codex", label: "Codex", updatedAt: "2026-08-28T09:00:00Z" },
            connector: "notion",
            destination: "Product Notes",
          },
        },
      },
      isPending: false,
    });
    renderAt(baseData.stem);

    fireEvent.click(screen.getByRole("button", { name: /分享摘要/i }));
    fireEvent.click(screen.getByRole("button", { name: /确认分享/i }));

    expect(screen.getByRole("alert")).toHaveTextContent("Receipt verification timed out");
  });

  it("only disables re-transcription when the WAV is missing", () => {
    getMock.mockReturnValue({
      data: { ...baseData, wavPath: null, audioPath: null },
      isPending: false,
    });
    renderAt(baseData.stem);
    openMore();

    expect(screen.getByRole("button", { name: /重新转写/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /重新生成摘要/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /分享摘要/i })).toBeEnabled();
  });

  it("says when a recording's audio was removed and keeps its text actions", () => {
    getMock.mockReturnValue({
      data: { ...baseData, wavPath: null, audioPath: null, audioFile: null, audioRemoved: true },
      isPending: false,
    });
    renderAt(baseData.stem);

    expect(screen.getByRole("note")).toHaveTextContent("这段录音的音频已删除以节省空间，文字记录、总结和笔记都保留着。");
    expect(screen.queryByTestId("audio")).toBeNull();
    openMore();
    expect(screen.getByRole("button", { name: /重新转写/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /重新生成摘要/i })).toBeEnabled();
  });

  it("offers explicit confirm and abandon actions instead of retrying an uncertain Notion write", () => {
    getMock.mockReturnValue({
      data: {
        ...baseData,
        agentTask: {
          id: "019f0000-0000-7000-8000-000000000123",
          state: "delivery_unverified",
          phase: "failed",
          sendToNotion: true,
          error: "Host restarted during delivery",
        },
        notionDelivery: {
          status: "reported",
          url: "https://app.notion.com/p/0123456789abcdef0123456789abcdef",
          detail: null,
        },
      },
      isPending: false,
    });
    const promptSpy = vi.spyOn(window, "prompt").mockReturnValueOnce("https://app.notion.com/p/0123456789abcdef0123456789abcdef");
    renderAt(baseData.stem);
    openMore();

    expect(screen.getByRole("button", { name: /重新转写/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /重新生成摘要/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /分享摘要/i })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /确认已有页面/i }));
    expect(confirmDeliveryMutate).toHaveBeenCalledWith({
      id: "019f0000-0000-7000-8000-000000000123",
      url: "https://app.notion.com/p/0123456789abcdef0123456789abcdef",
    }, expect.anything());

    fireEvent.click(screen.getByRole("button", { name: /放弃本次投递/i }));
    expect(abandonDeliveryMutate).toHaveBeenCalledWith({
      id: "019f0000-0000-7000-8000-000000000123",
    }, expect.anything());
    expect(reprocessMutate).not.toHaveBeenCalled();
    promptSpy.mockRestore();
  });

  it("shows a paused task's pinned provider and explicit same-provider recovery actions", () => {
    getMock.mockReturnValue({
      data: {
        ...baseData,
        agentTask: {
          id: "019f0000-0000-7000-8000-000000000456",
          state: "awaiting_provider",
          phase: "summarizing",
          trigger: "automatic",
          sendToNotion: false,
          summaryProvider: "xai",
          summaryModel: "grok-4.6-pinned",
          error: "xAI summary request failed (HTTP 403)",
        },
      },
      isPending: false,
    });
    renderAt(baseData.stem);
    openMore();

    expect(screen.getByText(/xAI · grok-4\.6-pinned/i)).toBeInTheDocument();
    const retry = screen.getByRole("button", { name: /重试同一服务/i });
    const settings = screen.getByRole("link", { name: /打开 AI 服务设置/i });
    const keepPaused = screen.getByRole("button", { name: /保持暂停/i });
    expect(retry.parentElement).toHaveClass("reader-reconciliation-actions");
    expect(settings).toHaveAttribute("href", "/settings/llm?connection=direct-xai&capability=summary");
    expect(screen.getByRole("button", { name: /重新生成摘要/i })).toBeDisabled();

    fireEvent.click(retry);
    expect(retryTaskMutate).toHaveBeenCalledWith(
      { id: "019f0000-0000-7000-8000-000000000456" },
      expect.anything(),
    );
    fireEvent.click(keepPaused);
    expect(screen.getByText(/已保持暂停/i)).toBeInTheDocument();
  });

  it("states the pinned summary failure and no-switch recovery contract in English", () => {
    getMock.mockReturnValue({
      data: {
        ...baseData,
        agentTask: {
          id: "019f0000-0000-7000-8000-000000000457",
          state: "awaiting_provider",
          phase: "summarizing",
          trigger: "automatic",
          sendToNotion: false,
          summaryProvider: "xai",
          summaryModel: "grok-4.6-pinned",
          error: "xAI summary request failed (HTTP 403)",
        },
      },
      isPending: false,
    });

    renderAt(baseData.stem, "en");

    expect(screen.getByText("Provider paused")).toBeInTheDocument();
    expect(screen.getByText("xAI · grok-4.6-pinned failed. Yulu did not switch providers.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry same provider" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open AI services" })).toHaveAttribute(
      "href",
      "/settings/llm?connection=direct-xai&capability=summary",
    );
    expect(screen.getByRole("button", { name: "Keep paused" })).toBeInTheDocument();
  });

  it("explains an unknown Summary outcome and requires an explicit new attempt", () => {
    getMock.mockReturnValue({
      data: {
        ...baseData,
        agentTask: {
          id: "019f0000-0000-7000-8000-000000000458",
          state: "execution_unverified",
          phase: "failed",
          trigger: "automatic",
          sendToNotion: false,
          summaryProvider: "claude-code",
          summaryModel: "claude-sonnet-5",
          summaryConnectionId: "claude-code",
          error: "Claude Code Summary outcome is unknown",
        },
      },
      isPending: false,
    });
    renderAt(baseData.stem, "en");

    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent("claude-code · claude-sonnet-5");
    expect(alert).toHaveTextContent("Claude Code Summary outcome is unknown");
    expect(screen.queryByRole("button", { name: "Retry same provider" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open AI services" })).toHaveAttribute(
      "href",
      "/settings/llm?connection=claude-code&capability=summary",
    );
    fireEvent.click(screen.getByRole("button", { name: "Start a new Summary attempt" }));
    expect(createSummaryAttemptFromUnknownMutate).toHaveBeenCalledWith(
      { id: "019f0000-0000-7000-8000-000000000458" },
      expect.anything(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Keep waiting" }));
    expect(screen.getByRole("status")).toHaveTextContent("Kept waiting");
  });

  it("re-transcribes without also summarizing or sharing", () => {
    getMock.mockReturnValue({ data: baseData, isPending: false });
    renderAt(baseData.stem);
    openMore();
    expect(screen.queryByRole("combobox", { name: /转写模型/i })).toBeNull();
    expect(screen.queryByRole("combobox", { name: /说话人数/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /重新转写/i }));
    expect(transcribeMutate).toHaveBeenCalledWith({ stem: baseData.stem }, expect.anything());
    expect(summarizeMutate).not.toHaveBeenCalled();
  });

  it("passes the selected summary template when regenerating summary", () => {
    promptListMock.mockReturnValue({
      data: [
        { id: "p-summary", slug: "summary", name: "标准摘要", is_auto_run: 1 },
        { id: "p-decision", slug: "decisions", name: "决策摘要", is_auto_run: 0 },
      ],
    });
    getMock.mockReturnValue({
      data: {
        ...baseData,
      },
      isPending: false,
    });
    renderAt(baseData.stem);
    openMore();
    fireEvent.change(screen.getByRole("combobox", { name: /摘要模板/i }), { target: { value: "p-decision" } });
    fireEvent.click(screen.getByRole("button", { name: /重新生成摘要/i }));
    expect(summarizeMutate).toHaveBeenCalledWith(
      { stem: baseData.stem, promptId: "p-decision" },
      expect.anything(),
    );
    expect(transcribeMutate).not.toHaveBeenCalled();
  });

  it("allows only transcription when no transcript or summary exists", () => {
    getMock.mockReturnValue({
      data: { ...baseData, transcript: null, summary: null },
      isPending: false,
    });
    renderAt(baseData.stem);
    openMore();
    expect(screen.getByRole("button", { name: /重新转写/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /重新生成摘要/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /分享摘要/i })).toBeDisabled();
  });

  it("disables duplicate manual tasks while a recording task is queued", () => {
    getMock.mockReturnValue({
      data: {
        ...baseData,
        agentTask: {
          id: "task-1",
          state: "queued",
          phase: "queued",
          sendToNotion: false,
          error: null,
        },
      },
      isPending: false,
    });
    const { container } = renderAt(baseData.stem);
    openMore();

    expect(screen.getByRole("button", { name: /分享摘要/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /重新生成摘要/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /重新转写/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /删除录音/i })).toBeDisabled();
    expect(container.querySelector(".reader-actions")).toBeNull();
    expect(screen.getByText("已排队等待处理")).toBeInTheDocument();
  });

  it("allows a paused automatic task to be taken over by an explicit manual action", () => {
    getMock.mockReturnValue({
      data: {
        ...baseData,
        agentTask: {
          id: "task-auto-paused",
          state: "awaiting_policy",
          phase: "queued",
          trigger: "automatic",
          sendToNotion: false,
          error: "Automatic Agent recording processing is paused by policy",
        },
      },
      isPending: false,
    });
    renderAt(baseData.stem);
    openMore();

    const transcribeButton = screen.getByRole("button", { name: /重新转写/i });
    const summarizeButton = screen.getByRole("button", { name: /重新生成摘要/i });
    expect(transcribeButton).toBeEnabled();
    expect(summarizeButton).toBeEnabled();

    fireEvent.click(summarizeButton);
    expect(summarizeMutate).toHaveBeenCalledWith({ stem: baseData.stem, promptId: null }, expect.anything());
    expect(screen.getByRole("button", { name: /删除录音/i })).toBeDisabled();
  });

  it.each(["failed", "cancelled", "completed"])(
    "does not present a historical %s Agent task as the meeting's current status",
    (state) => {
      getMock.mockReturnValue({
        data: {
          ...baseData,
          agentTask: {
            id: "historical-task",
            state,
            phase: state === "completed" ? "completed" : "failed",
            trigger: "automatic",
            sendToNotion: false,
            error: state === "failed" ? "Retired legacy task" : null,
          },
        },
        isPending: false,
      });
      renderAt(baseData.stem);
      openMore();

      expect(screen.queryByTestId("agent-task-status")).toBeNull();
      expect(screen.getByRole("button", { name: /重新转写/i })).toBeEnabled();
      expect(screen.getByRole("button", { name: /重新生成摘要/i })).toBeEnabled();
      expect(screen.getByRole("button", { name: /分享摘要/i })).toBeEnabled();
    },
  );

  it("guides an xAI auth-context expiry to re-authorize", () => {
    const error = "Selected audio engine unavailable after 3 attempts: xAI transcription failed (500): Auth context expired.";
    getMock.mockReturnValue({
      data: {
        ...baseData,
        status: "transcription_failed",
        statusError: error,
        agentTask: {
          id: "expired-xai-task",
          state: "failed",
          phase: "failed",
          trigger: "automatic",
          sendToNotion: false,
          error,
        },
      },
      isPending: false,
    });
    renderAt(baseData.stem);

    expect(screen.getByTestId("agent-task-status")).toHaveTextContent("xAI 授权失效");
    expect(screen.getByRole("link", { name: "重新授权 xAI" }))
      .toHaveAttribute("href", "/settings/transcription");
  });

  it("guides a real xAI 401 failure to re-authorize", () => {
    const error = "Selected audio engine unavailable: xAI transcription failed (401): Unauthorized";
    getMock.mockReturnValue({
      data: {
        ...baseData,
        status: "transcription_failed",
        statusError: error,
        agentTask: {
          id: "unauthorized-xai-task",
          state: "failed",
          phase: "failed",
          trigger: "manual",
          sendToNotion: false,
          error,
        },
      },
      isPending: false,
    });
    renderAt(baseData.stem);

    expect(screen.getByTestId("agent-task-status")).toHaveTextContent("xAI 授权失效");
    expect(screen.getByRole("link", { name: "重新授权 xAI" }))
      .toHaveAttribute("href", "/settings/transcription");
  });

  it("blocks deletion while Notion delivery is unverified", () => {
    getMock.mockReturnValue({
      data: {
        ...baseData,
        agentTask: {
          id: "task-1",
          state: "delivery_unverified",
          phase: "failed",
          sendToNotion: true,
          error: "Host restarted during delivery",
        },
      },
      isPending: false,
    });
    renderAt(baseData.stem);
    openMore();

    expect(screen.getByRole("button", { name: /删除录音/i })).toBeDisabled();
  });

  it("does not render an untrusted legacy Notion URL as a link", () => {
    getMock.mockReturnValue({
      data: {
        ...baseData,
        agentTask: {
          id: "task-1",
          state: "completed",
          phase: "completed",
          sendToNotion: true,
          error: null,
        },
        notionDelivery: {
          status: "reported",
          url: "javascript:alert(document.cookie)",
          detail: null,
        },
      },
      isPending: false,
    });
    const { container } = renderAt(baseData.stem);

    expect(container.querySelector(".reader-agent-task-status")).toBeNull();
  });

  it("surfaces transcription mutation errors on the button", async () => {
    getMock.mockReturnValue({ data: baseData, isPending: false });
    transcribeMutate.mockImplementation((_args: unknown, opts: { onError?: (err: Error) => void }) => {
      opts.onError?.(new Error("Job already running for this recording"));
    });
    renderAt(baseData.stem);
    openMore();
    fireEvent.click(screen.getByRole("button", { name: /重新转写/i }));
    await waitFor(() => {
      expect(screen.getByRole("button", { name: /Job already running/ })).toBeInTheDocument();
    });
    // The reason is also stated in the page, not only on the menu item.
    expect(screen.getByRole("alert")).toHaveTextContent("Job already running for this recording");
  });

  it("renders the summary through MarkdownView, not a raw <pre>", () => {
    getMock.mockReturnValue({ data: { stem: "Memo_20260101_120000", title: "Memo", mtimeMs: 1, transcript: "t", summary: "# Heading", status: "idle" }, isPending: false });
    renderAt("Memo_20260101_120000");
    expect(screen.getByTestId("markdown")).toHaveTextContent("# Heading");
  });

  it("copies the raw summary Markdown", async () => {
    const summary = "# Heading\n\n- keep\n- markdown";
    getMock.mockReturnValue({ data: { ...baseData, summary }, isPending: false });
    renderAt(baseData.stem);
    fireEvent.click(screen.getByRole("button", { name: /复制摘要 Markdown/i }));
    await waitFor(() => expect(clipboardWriteText).toHaveBeenCalledWith(summary));
  });

  // ---- Feature 5: rename / tags / delete ----

  it("inline-renames the title and fires the rename mutation on Enter", () => {
    getMock.mockReturnValue({ data: baseData, isPending: false });
    renderAt(baseData.stem);
    fireEvent.click(screen.getByRole("button", { name: /TeamSync/ }));
    const input = screen.getByLabelText("录音标题") as HTMLInputElement;
    fireEvent.change(input, { target: { value: "Q3 Planning" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(renameMutate).toHaveBeenCalledWith(
      { stem: baseData.stem, title: "Q3 Planning" },
      expect.anything(),
    );
  });

  it("Escape cancels the rename without mutating", () => {
    getMock.mockReturnValue({ data: baseData, isPending: false });
    renderAt(baseData.stem);
    fireEvent.click(screen.getByRole("button", { name: /TeamSync/ }));
    const input = screen.getByLabelText("录音标题");
    fireEvent.change(input, { target: { value: "nope" } });
    fireEvent.keyDown(input, { key: "Escape" });
    expect(renameMutate).not.toHaveBeenCalled();
  });

  it("renders existing tags and adds one through the TagEditor", () => {
    getMock.mockReturnValue({ data: { ...baseData, tags: ["work"] }, isPending: false });
    renderAt(baseData.stem);
    expect(screen.getByText("work")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /添加标签/i }));
    const input = screen.getByPlaceholderText("标签…");
    fireEvent.change(input, { target: { value: "client" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(setTagsMutate).toHaveBeenCalledWith(
      { stem: baseData.stem, tags: ["work", "client"] },
      expect.anything(),
    );
  });

  it("renames a speaker from the speaker panel", () => {
    getMock.mockReturnValue({
      data: {
        ...baseData,
        speakerData: {
          provider: "sherpa-onnx",
          num_speakers_detected: 2,
          segments: [
            { start: 0, end: 1, text: "hello", speaker_id: "spk-0", display_name: "Speaker 1", confident: true },
            { start: 2, end: 3, text: "world", speaker_id: "spk-1", display_name: "Speaker 2", confident: false },
          ],
          speakers: {
            "spk-0": { display_name: "Speaker 1", merged_into: null },
            "spk-1": { display_name: "Speaker 2", merged_into: null },
          },
        },
      },
      isPending: false,
    });
    renderAt(baseData.stem);
    // Speakers belong to the transcript, so they appear with it.
    expect(screen.queryByText("说话人")).toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "转写" }));
    expect(screen.getByText("说话人")).toBeInTheDocument();
    const input = screen.getByLabelText("Speaker 1 的说话人名称");
    fireEvent.change(input, { target: { value: "Lewis" } });
    fireEvent.blur(input);
    expect(renameSpeakerMutate).toHaveBeenCalledWith(
      { stem: baseData.stem, speakerId: "spk-0", displayName: "Lewis" },
      expect.anything(),
    );
  });

  it("deletes after confirm and navigates back to /inbox", () => {
    getMock.mockReturnValue({ data: baseData, isPending: false });
    deleteMutate.mockImplementation((_args: unknown, opts: { onSuccess?: () => void }) => opts.onSuccess?.());
    renderAt(baseData.stem);
    openMore();
    fireEvent.click(screen.getByRole("button", { name: /删除录音/i }));
    expect(confirmMock).toHaveBeenCalled();
    expect(deleteMutate).toHaveBeenCalledWith({ stem: baseData.stem }, expect.anything());
    expect(navigateMock).toHaveBeenCalledWith("/inbox", { replace: true });
  });

  it("does not delete when the confirm is dismissed", () => {
    confirmMock.mockReturnValue(false);
    getMock.mockReturnValue({ data: baseData, isPending: false });
    renderAt(baseData.stem);
    openMore();
    fireEvent.click(screen.getByRole("button", { name: /删除录音/i }));
    expect(deleteMutate).not.toHaveBeenCalled();
  });
});
