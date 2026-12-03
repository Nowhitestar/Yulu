// web/src/routes/inbox/recordings.$stem.tsx
import { useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties } from "react";
import { Link, useNavigate, useParams, useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { Check, Copy, Ellipsis, GitMerge, Users } from "lucide-react";
import { trpc } from "../../trpc.js";
import { AudioPlayer } from "../../components/AudioPlayer.js";
import { SPEAKER_COLORS, TranscriptView, type SpeakerData } from "../../components/TranscriptView.js";
import { MarkdownView } from "../../components/MarkdownView.js";
import { LiveNotesView, liveNotesMarkdown } from "../../components/LiveNotesView.js";
import { TagEditor } from "../../components/TagEditor.js";
import { EmptyState } from "../../components/EmptyState.js";
import { ReprocessButton, type ReprocessButtonState } from "../../components/ReprocessButton.js";
import { RecordingStatusBadge } from "../../components/RecordingStatusBadge.js";
import { SharePopover, type RecordingShareView } from "../../components/SharePopover.js";
import { useConfirm } from "../../hooks/useConfirm.js";
import { PopoverMenu } from "../../components/PopoverMenu.js";
import { useLocale, useT } from "../../i18n/LanguageProvider.js";
import { useWsChannel } from "../../ws.js";
import "./recordings.reader.css";

const GET_KEY = [["recordings", "get"]] as const;
const LIST_KEY = [["recordings", "list"]] as const;
const AUDIO_MOUNT_DELAY_MS = 250;


type Tab = "transcript" | "summary" | "notes" | "raw";
type ManualAction = "transcribe" | "summarize" | "share";
type AgentTaskState =
  | "queued"
  | "awaiting_agent"
  | "awaiting_provider"
  | "awaiting_policy"
  | "running"
  | "transcript_committed"
  | "artifacts_committed"
  | "sending"
  | "delivery_reported"
  | "delivery_unverified"
  | "execution_unverified"
  | "completed"
  | "failed"
  | "cancelled";

interface AgentTaskView {
  id: string;
  state: AgentTaskState;
  phase: string;
  trigger: "automatic" | "manual";
  sendToNotion: boolean;
  summaryProvider: string;
  summaryModel: string;
  summaryConnectionId?: string | null;
  error: string | null;
}

interface NotionDeliveryView {
  status: "sending" | "reported" | "abandoned";
  url: string | null;
  detail: string | null;
}

interface SummaryTemplateOption {
  id: string;
  slug: string;
  name: string;
  isAutoRun: boolean;
}

const ACTIVE_AGENT_TASK_STATES = new Set<AgentTaskState>([
  "queued",
  "awaiting_agent",
  "awaiting_provider",
  "awaiting_policy",
  "running",
  "transcript_committed",
  "artifacts_committed",
  "sending",
  "delivery_reported",
  "delivery_unverified",
  "execution_unverified",
]);

function allowsManualPolicyOverride(task: AgentTaskView | null | undefined): boolean {
  return task?.state === "awaiting_policy" && task.trigger === "automatic";
}

function isXaiAuthorizationFailure(error: string): boolean {
  return /xAI transcription failed\s*\(401\)|Auth context expired|(?:resolve|refresh|解析|刷新).*xAI OAuth|xAI OAuth.*(?:unavailable|不可用)/i
    .test(error);
}

function isTranscriptionFailure(error: string): boolean {
  return /selected audio engine|xAI transcription failed|speech-to-text|STT (?:failed|unavailable)|语音识别失败|转写失败/i.test(error);
}

function AgentTaskStatus({
  task,
  delivery,
}: {
  task?: AgentTaskView | null;
  delivery?: NotionDeliveryView | null;
}) {
  const t = useT();
  if (task?.state === "failed" && isTranscriptionFailure(task.error ?? "")) {
    const error = task.error ?? "";
    const authorizationFailure = isXaiAuthorizationFailure(error);
    const message = authorizationFailure
      ? t("reader.agentTask.xaiAuthRequired")
      : isTranscriptionFailure(error)
        ? t("reader.agentTask.transcriptionFailed")
        : t("reader.agentTask.failed");
    return (
      <span
        className="reader-agent-task-status failed"
        data-testid="agent-task-status"
        data-state={task.state}
        title={task.error || undefined}
      >
        {message}
        {authorizationFailure && <>{" · "}<Link to="/settings/transcription">{t("reader.agentTask.reauthorizeXai")}</Link></>}
      </span>
    );
  }
  if (!task || !ACTIVE_AGENT_TASK_STATES.has(task.state)) return null;

  let key = "reader.agentTask.processing";
  if (task.state === "queued") key = "reader.agentTask.queued";
  else if (task.state === "awaiting_agent") key = "reader.agentTask.awaiting";
  else if (task.state === "awaiting_provider") key = "reader.agentTask.awaitingProvider";
  else if (task.state === "awaiting_policy") key = "reader.agentTask.awaitingPolicy";
  else if (task.state === "transcript_committed") key = "reader.agentTask.transcriptCommitted";
  else if (task.state === "delivery_unverified") key = "reader.agentTask.deliveryUnverified";
  else if (task.state === "execution_unverified") key = "reader.agentTask.executionUnverified";
  else if (task.phase === "transcribing") key = "reader.agentTask.transcribing";
  else if (task.phase === "summarizing") key = "reader.agentTask.summarizing";
  else if (task.sendToNotion && (task.state === "sending" || task.state === "delivery_reported")) key = "reader.agentTask.sendingNotion";

  const content = t(key);
  const failed = task.state === "delivery_unverified" || task.state === "execution_unverified";
  return (
    <span
      className={`reader-agent-task-status${failed ? " failed" : ""}`}
      data-testid="agent-task-status"
      data-state={task.state}
      title={task.error || delivery?.detail || undefined}
    >
      {content}
    </span>
  );
}
interface SummaryPromptRow {
  id: string;
  slug: string;
  name: string;
  is_auto_run?: number;
}
function mergeSummaryTemplateOptions(
  recordingOptions: SummaryTemplateOption[],
  promptRows: SummaryPromptRow[] | undefined,
): SummaryTemplateOption[] {
  const options = [...recordingOptions];
  const seen = new Set(options.map((option) => option.id));
  for (const prompt of promptRows ?? []) {
    if (!prompt.id || seen.has(prompt.id)) continue;
    seen.add(prompt.id);
    options.push({
      id: prompt.id,
      slug: prompt.slug,
      name: prompt.name,
      isAutoRun: Number(prompt.is_auto_run ?? 0) === 1,
    });
  }
  return options;
}

function defaultSummaryTemplateIdFor(
  options: SummaryTemplateOption[],
  configuredDefault: unknown,
): string {
  const configured = typeof configuredDefault === "string" ? configuredDefault : "";
  if (configured && options.some((option) => option.id === configured)) return configured;
  return options.find((option) => option.slug === "summary")?.id ?? options[0]?.id ?? "";
}

function isTab(v: string | null): v is Tab {
  return v === "transcript" || v === "summary" || v === "notes" || v === "raw";
}

/** The recording's audio URL, or null once its audio was removed (ADR-014). */
function audioSrcFor(data: { stem: string; audioFile?: string | null; audioMtimeMs?: number | null; audioRemoved?: boolean }): string | null {
  if (data.audioRemoved) return null;
  const audioVersion = typeof data.audioMtimeMs === "number" ? `?v=${Math.trunc(data.audioMtimeMs)}` : "";
  return `/files/meetings/${data.audioFile ?? `${data.stem}.wav`}${audioVersion}`;
}

interface SpeakerRow {
  id: string;
  name: string;
  count: number;
  color: string;
}

function SpeakerPanel({
  speakerData,
  onRename,
  onMerge,
}: {
  speakerData?: SpeakerData | null;
  onRename: (speakerId: string, displayName: string) => void;
  onMerge: (fromSpeakerId: string, toSpeakerId: string) => void;
}) {
  const t = useT();
  const rows = speakerRows(speakerData);
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [mergeTargets, setMergeTargets] = useState<Record<string, string>>({});

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const row of rows) next[row.id] = row.name;
    setDrafts(next);
  }, [speakerData]);

  if (!speakerData || rows.length === 0) return null;

  const lowConfidenceCount = (speakerData.segments ?? []).filter((seg) => seg.confident === false).length;
  const provider = typeof (speakerData as { provider?: unknown }).provider === "string"
    ? String((speakerData as { provider?: string }).provider)
    : "diarization";
  const detected = typeof (speakerData as { num_speakers_detected?: unknown }).num_speakers_detected === "number"
    ? Number((speakerData as { num_speakers_detected?: number }).num_speakers_detected)
    : rows.length;

  const commitName = (row: SpeakerRow) => {
    const next = (drafts[row.id] ?? row.name).trim();
    if (!next || next === row.name) {
      setDrafts((prev) => ({ ...prev, [row.id]: row.name }));
      return;
    }
    onRename(row.id, next);
  };

  return (
    <div className="speaker-panel">
      <div className="speaker-panel-head">
        <div className="speaker-panel-title">
          <Users size={14} strokeWidth={1.75} />
          <span>{t("reader.speakers.heading")}</span>
        </div>
        <div className="speaker-panel-meta">
          <span>{t("reader.speakers.meta", { provider, n: detected })}</span>
          {lowConfidenceCount > 0 && (
            <span>{t("reader.speakers.lowConfidence", { n: lowConfidenceCount })}</span>
          )}
        </div>
      </div>
      <div className="speaker-panel-list">
        {rows.map((row) => {
          const targetRows = rows.filter((candidate) => candidate.id !== row.id);
          const savedTarget = mergeTargets[row.id];
          const mergeTarget = targetRows.some((candidate) => candidate.id === savedTarget)
            ? savedTarget!
            : targetRows[0]?.id ?? "";
          return (
            <div
              key={row.id}
              className="speaker-row"
              style={{ "--speaker-color": row.color } as CSSProperties}
            >
              <span className="speaker-row-swatch" />
              <input
                className="speaker-row-name"
                value={drafts[row.id] ?? row.name}
                aria-label={t("reader.speakers.name.aria", { name: row.name })}
                onChange={(e) => setDrafts((prev) => ({ ...prev, [row.id]: e.target.value }))}
                onBlur={() => commitName(row)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") e.currentTarget.blur();
                  if (e.key === "Escape") {
                    setDrafts((prev) => ({ ...prev, [row.id]: row.name }));
                    e.currentTarget.blur();
                  }
                }}
              />
              <span className="speaker-row-count">{t("reader.speakers.count", { n: row.count })}</span>
              {rows.length > 1 && (
                <div className="speaker-row-merge">
                  <select
                    value={mergeTarget}
                    aria-label={t("reader.speakers.mergeTarget.aria", { name: row.name })}
                    onChange={(e) => setMergeTargets((prev) => ({ ...prev, [row.id]: e.target.value }))}
                  >
                    {targetRows.map((candidate) => (
                      <option key={candidate.id} value={candidate.id}>{candidate.name}</option>
                    ))}
                  </select>
                  <button
                    type="button"
                    className="speaker-row-merge-btn"
                    disabled={!mergeTarget}
                    onClick={() => onMerge(row.id, mergeTarget)}
                    aria-label={t("reader.speakers.merge.aria", { from: row.name })}
                    title={t("reader.speakers.merge.aria", { from: row.name })}
                  >
                    <GitMerge size={13} strokeWidth={1.75} />
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}

function speakerRows(speakerData?: SpeakerData | null): SpeakerRow[] {
  if (!speakerData) return [];
  const counts = new Map<string, number>();
  for (const seg of speakerData.segments ?? []) {
    const id = resolveSpeakerId(speakerData, seg.speaker_id || "unknown");
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  const ids = new Set<string>(Object.keys(speakerData.speakers ?? {}).map((id) => resolveSpeakerId(speakerData, id)));
  for (const id of counts.keys()) ids.add(id);
  return [...ids]
    .sort((a, b) => a.localeCompare(b))
    .filter((id) => id && !(speakerData.speakers?.[id]?.merged_into))
    .map((id, index) => ({
      id,
      name: speakerDisplayName(speakerData, id),
      count: counts.get(id) ?? 0,
      color: SPEAKER_COLORS[index % SPEAKER_COLORS.length]!,
    }))
    .filter((row) => row.count > 0);
}

function resolveSpeakerId(speakerData: SpeakerData, speakerId: string): string {
  let cur = speakerId;
  const seen = new Set<string>();
  while (cur && !seen.has(cur)) {
    seen.add(cur);
    const next = speakerData.speakers?.[cur]?.merged_into;
    if (!next) break;
    cur = next;
  }
  return cur;
}

function speakerDisplayName(speakerData: SpeakerData, speakerId: string): string {
  const resolved = resolveSpeakerId(speakerData, speakerId);
  const name = speakerData.speakers?.[resolved]?.display_name;
  if (name && name.trim()) return name;
  if (resolved === "unknown") return "Unknown";
  const m = resolved.match(/^spk-(\d+)$/);
  if (m?.[1]) return `Speaker ${Number(m[1]) + 1}`;
  return resolved;
}

export function RecordingReader() {
  const { stem = "" } = useParams();
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const confirm = useConfirm();
  const t = useT();
  const locale = useLocale();
  const { data, error, isPending } = trpc.recordings.get.useQuery({ stem }, { enabled: stem.length > 0 });
  const { data: summaryPrompts } = trpc.prompts.list.useQuery({ category: "summary" });
  const acknowledgeGuidedCompletion = trpc.activation.acknowledgeGuidedCompletion.useMutation();
  const acknowledgedGuidedTask = useRef<string | null>(null);
  const activationComplete = params.get("activation") === "complete";
  const activationTaskId = params.get("activationTaskId")?.trim() || null;

  useEffect(() => {
    if (!activationComplete || !activationTaskId || acknowledgedGuidedTask.current === activationTaskId) return;
    acknowledgedGuidedTask.current = activationTaskId;
    acknowledgeGuidedCompletion.mutate({ taskId: activationTaskId });
  }, [acknowledgeGuidedCompletion, activationComplete, activationTaskId]);

  const qc = useQueryClient();
  const [completedAction, setCompletedAction] = useState<ManualAction | null>(null);
  const [actionError, setActionError] = useState<{ action: ManualAction; message: string } | null>(null);
  const [summaryTemplateId, setSummaryTemplateId] = useState("");
  const [keptPausedTaskId, setKeptPausedTaskId] = useState<string | null>(null);
  const targetAudioSrc = data ? audioSrcFor(data) : null;

  useEffect(() => {
    setCompletedAction(null);
    setActionError(null);
    setKeptPausedTaskId(null);
  }, [stem]);
  const [mountedAudioSrc, setMountedAudioSrc] = useState<string | null>(null);
  // Computed and cached by the Host; the player streams the audio meanwhile.
  const waveformQuery = trpc.recordings.waveform.useQuery(
    { stem, audioFile: data?.audioFile ?? undefined },
    { enabled: Boolean(targetAudioSrc), staleTime: Infinity, retry: false, refetchOnWindowFocus: false },
  );
  const waveformData = waveformQuery.data;
  const playerWaveform = useMemo(
    () => (waveformData?.status === "ready" && waveformData.audioFile === data?.audioFile
      ? { duration: waveformData.duration, peaks: waveformData.peaks }
      : null),
    [waveformData, data?.audioFile],
  );
  const [copiedSummary, setCopiedSummary] = useState(false);
  const copyResetRef = useRef<number | null>(null);

  const transcribeMut = trpc.recordings.transcribe.useMutation();
  const summarizeMut = trpc.recordings.summarize.useMutation();
  const shareRecordingMut = trpc.recordings.shareRecording.useMutation();
  const reconcileRecordingShareMut = trpc.recordings.reconcileRecordingShare.useMutation();
  const abandonRecordingShareMut = trpc.recordings.abandonRecordingShare.useMutation();
  const renameMut = trpc.recordings.rename.useMutation();
  const setTagsMut = trpc.recordings.setTags.useMutation();
  const deleteMut = trpc.recordings.delete.useMutation();
  const confirmDeliveryMut = trpc.agentTasks.confirmNotionDelivery.useMutation();
  const abandonDeliveryMut = trpc.agentTasks.abandonNotionDelivery.useMutation();
  const retryTaskMut = trpc.agentTasks.retry.useMutation();
  const createSummaryAttemptFromUnknownMut = trpc.agentTasks.createSummaryAttemptFromUnknown.useMutation();
  const renameSpeakerMut = trpc.recordings.renameSpeaker.useMutation();
  const mergeSpeakersMut = trpc.recordings.mergeSpeakers.useMutation();
  const assignSegmentSpeakerMut = trpc.recordings.assignSegmentSpeaker.useMutation();

  // Optimistically patch the cached `get` result for this stem so the UI
  // reflects the edit immediately; invalidate on settle to reconcile with disk.
  const patchGet = (partial: Record<string, unknown>) => {
    qc.setQueryData?.([["recordings", "get"], { input: { stem }, type: "query" }], (prev: unknown) =>
      prev && typeof prev === "object" ? { ...(prev as object), ...partial } : prev,
    );
  };
  const invalidateBoth = () => {
    qc.invalidateQueries({ queryKey: GET_KEY });
    qc.invalidateQueries({ queryKey: LIST_KEY });
  };

  // ---- Rename (inline title edit) ----
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState("");
  const titleInputRef = useRef<HTMLInputElement>(null);
  useEffect(() => { if (editingTitle) titleInputRef.current?.select(); }, [editingTitle]);

  const startRename = () => {
    setTitleDraft(data?.title ?? "");
    setEditingTitle(true);
  };
  const commitRename = () => {
    setEditingTitle(false);
    const next = titleDraft.trim();
    if (next === (data?.title ?? "")) return;
    patchGet({ title: next || data?.title || null });
    renameMut.mutate({ stem, title: next }, {
      onError: (err) => console.error("rename failed:", err.message),
      onSettled: invalidateBoth,
    });
  };

  const handleTagsChange = (tags: string[]) => {
    patchGet({ tags });
    setTagsMut.mutate({ stem, tags }, {
      onError: (err) => console.error("setTags failed:", err.message),
      onSettled: invalidateBoth,
    });
  };

  const handleRenameSpeaker = (speakerId: string, displayName: string) => {
    renameSpeakerMut.mutate({ stem, speakerId, displayName }, {
      onSuccess: (res) => patchGet({ speakerData: res.speakerData }),
      onError: (err) => console.error("renameSpeaker failed:", err.message),
      onSettled: invalidateBoth,
    });
  };

  const handleMergeSpeakers = (fromSpeakerId: string, toSpeakerId: string) => {
    mergeSpeakersMut.mutate({ stem, fromSpeakerId, toSpeakerId }, {
      onSuccess: (res) => patchGet({ speakerData: res.speakerData }),
      onError: (err) => console.error("mergeSpeakers failed:", err.message),
      onSettled: invalidateBoth,
    });
  };

  const handleAssignSegmentSpeaker = (segmentIndex: number, speakerId: string) => {
    assignSegmentSpeakerMut.mutate({ stem, segmentIndex, speakerId }, {
      onSuccess: (res) => patchGet({ speakerData: res.speakerData }),
      onError: (err) => console.error("assignSegmentSpeaker failed:", err.message),
      onSettled: invalidateBoth,
    });
  };

  const handleDelete = () => {
    const task = data?.agentTask as AgentTaskView | null | undefined;
    if (task && (ACTIVE_AGENT_TASK_STATES.has(task.state) || task.state === "delivery_unverified")) return;
    const label = data?.title ?? stem;
    if (!confirm(t("reader.delete.confirm", { label }))) return;
    deleteMut.mutate({ stem }, {
      onError: (err) => console.error("delete failed:", err.message),
      onSuccess: () => {
        qc.invalidateQueries({ queryKey: LIST_KEY });
        navigate("/inbox", { replace: true });
      },
    });
  };

  useWsChannel("jobs", (msg) => {
    if (msg.stem !== stem) return;
    qc.invalidateQueries({ queryKey: [["recordings", "get"]] });
    qc.invalidateQueries({ queryKey: [["recordings", "list"]] });
  });

  useEffect(() => {
    setMountedAudioSrc(null);
    if (!targetAudioSrc) return;
    const timer = window.setTimeout(() => setMountedAudioSrc(targetAudioSrc), AUDIO_MOUNT_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [targetAudioSrc]);

  useEffect(() => {
    if (!data) return;
    const templateOptions = mergeSummaryTemplateOptions(
      (data.summaryTemplateOptions ?? []) as SummaryTemplateOption[],
      summaryPrompts as SummaryPromptRow[] | undefined,
    );
    const defaultTemplateId = defaultSummaryTemplateIdFor(templateOptions, data.defaultSummaryTemplateId);
    setSummaryTemplateId((current) =>
      templateOptions.some((option) => option.id === current) ? current : defaultTemplateId
    );
  }, [data?.stem, data?.defaultSummaryTemplateId, data?.summaryTemplateOptions, summaryPrompts]);

  function deriveButtonState(action: Exclude<ManualAction, "share">): ReprocessButtonState {
    if (actionError?.action === action) return "failed";
    if (action === "transcribe" && transcribeMut.isPending) return "running";
    if (action === "summarize" && summarizeMut.isPending) return "running";
    if (completedAction === action) return "done";
    return "idle";
  }

  function buttonError(action: Exclude<ManualAction, "share">): string | undefined {
    if (actionError?.action === action) return actionError.message;
    return undefined;
  }

  const handleTranscribe = () => {
    setCompletedAction(null);
    setActionError(null);
    transcribeMut.mutate({ stem }, {
      onSuccess: () => setCompletedAction("transcribe"),
      onError: (err) => setActionError({ action: "transcribe", message: err.message }),
      onSettled: invalidateBoth,
    });
  };

  const handleSummarize = () => {
    setCompletedAction(null);
    setActionError(null);
    const templateOptions = mergeSummaryTemplateOptions(
      (data?.summaryTemplateOptions ?? []) as SummaryTemplateOption[],
      summaryPrompts as SummaryPromptRow[] | undefined,
    );
    const promptId = summaryTemplateId || defaultSummaryTemplateIdFor(templateOptions, data?.defaultSummaryTemplateId);
    summarizeMut.mutate({ stem, promptId: promptId || null }, {
      onSuccess: () => setCompletedAction("summarize"),
      onError: (err) => setActionError({ action: "summarize", message: err.message }),
      onSettled: invalidateBoth,
    });
  };

  const handleShare = (input: { snapshotHash: string; duplicateConfirmed: boolean }) => {
    setCompletedAction(null);
    setActionError(null);
    shareRecordingMut.mutate({
      confirmed: true,
      actionId: crypto.randomUUID(),
      stem,
      snapshotHash: input.snapshotHash,
      duplicateConfirmed: input.duplicateConfirmed,
    }, {
      onSuccess: (result) => {
        if (result.latestAction?.status === "verified") {
          setCompletedAction("share");
          return;
        }
        setActionError({
          action: "share",
          message: result.latestAction?.detail || t("share.confirm.unverified"),
        });
      },
      onError: (err) => setActionError({ action: "share", message: err.message }),
      onSettled: () => {
        invalidateBoth();
      },
    });
  };

  const handleReconcileRecordingShare = (input: { actionId: string; receiptId: string; receiptUrl: string }) => {
    setCompletedAction(null);
    setActionError(null);
    reconcileRecordingShareMut.mutate({ ...input, confirmed: true }, {
      onSuccess: (result) => {
        if (result.latestAction?.id === input.actionId && result.latestAction.status === "verified") {
          setCompletedAction("share");
        } else {
          setActionError({ action: "share", message: t("share.confirm.unverified") });
        }
      },
      onError: (err) => setActionError({ action: "share", message: err.message }),
      onSettled: invalidateBoth,
    });
  };

  const handleAbandonRecordingShare = (actionId: string) => {
    abandonRecordingShareMut.mutate({ actionId, confirmed: true }, {
      onError: (err) => setActionError({ action: "share", message: err.message }),
      onSettled: invalidateBoth,
    });
  };

  const handleConfirmDelivery = () => {
    const task = data?.agentTask as AgentTaskView | null | undefined;
    const delivery = data?.notionDelivery as NotionDeliveryView | null | undefined;
    if (!task || task.state !== "delivery_unverified") return;
    const url = window.prompt(t("reader.reconciliation.confirmPrompt"), delivery?.url ?? "");
    if (url === null) return;
    confirmDeliveryMut.mutate({ id: task.id, url: url.trim() || undefined }, {
      onError: (err) => setActionError({ action: "share", message: err.message }),
      onSettled: invalidateBoth,
    });
  };

  const handleProviderRetry = () => {
    const task = data?.agentTask as AgentTaskView | null | undefined;
    if (!task || task.state !== "awaiting_provider") return;
    retryTaskMut.mutate({ id: task.id }, {
      onError: (err) => setActionError({ action: "summarize", message: err.message }),
      onSettled: invalidateBoth,
    });
  };

  const handleUnknownSummaryAttempt = () => {
    const task = data?.agentTask as AgentTaskView | null | undefined;
    if (!task || task.state !== "execution_unverified") return;
    createSummaryAttemptFromUnknownMut.mutate({ id: task.id }, {
      onError: (err) => setActionError({ action: "summarize", message: err.message }),
      onSettled: invalidateBoth,
    });
  };

  const handleAbandonDelivery = () => {
    const task = data?.agentTask as AgentTaskView | null | undefined;
    if (!task || task.state !== "delivery_unverified") return;
    if (!confirm(t("reader.reconciliation.abandonConfirm"))) return;
    abandonDeliveryMut.mutate({ id: task.id }, {
      onError: (err) => setActionError({ action: "share", message: err.message }),
      onSettled: invalidateBoth,
    });
  };

  const handleCopySummary = async () => {
    const summary = (tab === "notes" && data?.liveNotes
      ? liveNotesMarkdown(data.liveNotes, t("liveNotes.mine"), locale)
      : data?.summary) ?? "";
    if (!summary) return;
    try {
      if (!navigator.clipboard?.writeText) throw new Error("clipboard unavailable");
      await navigator.clipboard.writeText(summary);
      setCopiedSummary(true);
      if (copyResetRef.current !== null) window.clearTimeout(copyResetRef.current);
      copyResetRef.current = window.setTimeout(() => {
        setCopiedSummary(false);
        copyResetRef.current = null;
      }, 1500);
    } catch {
      window.prompt(t("reader.copySummary.prompt"), summary);
    }
  };

  // Local override lets clicks switch tabs even if the router's navigation
  // is debounced (or rejected in jsdom test environment). URL is still
  // updated via setSearchParams for shareable deep links.
  const [override, setOverride] = useState<Tab | null>(null);
  const bodyRef = useRef<HTMLDivElement>(null);

  useEffect(() => () => {
    if (copyResetRef.current !== null) window.clearTimeout(copyResetRef.current);
  }, []);

  const tabParam = params.get("tab");
  // Raw is only a real, separate view when the preserved pre-cleanup snapshot
  // differs from the (possibly cleaned) transcript. When identical we drop the
  // duplicate tab — and coerce a stale ?tab=raw deep link back to transcript.
  const showRaw = data?.rawDiffers === true;
  const hasNotes = Boolean(data?.liveNotes);
  const defaultTab: Tab = data?.summary ? "summary" : hasNotes ? "notes" : "transcript";
  let tab: Tab = override ?? (isTab(tabParam) ? tabParam : defaultTab);
  if (tab === "raw" && !showRaw) tab = "transcript";
  if (tab === "notes" && !hasNotes) tab = defaultTab;

  const snippet = (params.get("snippet") ?? "").replace(/\[\/?hit\]/g, "").trim();

  useEffect(() => {
    if (!snippet || !bodyRef.current) return;
    const body = bodyRef.current;
    const text = body.textContent ?? "";
    const idx = text.toLowerCase().indexOf(snippet.toLowerCase());
    if (idx < 0) return;
    const walker = document.createTreeWalker(body, NodeFilter.SHOW_TEXT);
    let acc = 0;
    while (true) {
      const node = walker.nextNode() as Text | null;
      if (!node) break;
      const nodeLen = node.data.length;
      if (acc + nodeLen > idx) {
        const start = idx - acc;
        const span = document.createElement("span");
        span.className = "search-highlight";
        const matched = node.splitText(start);
        const remainder = matched.splitText(Math.min(snippet.length, matched.data.length));
        void remainder;
        span.textContent = matched.data;
        matched.replaceWith(span);
        if (typeof span.scrollIntoView === "function") {
          span.scrollIntoView({ block: "center" });
        }
        const t = setTimeout(() => span.classList.add("fade"), 50);
        const t2 = setTimeout(() => span.classList.remove("search-highlight", "fade"), 2050);
        return () => { clearTimeout(t); clearTimeout(t2); };
      }
      acc += nodeLen;
    }
  }, [snippet, tab, data]);

  if (isPending) return <EmptyState label={t("common.loading")} />;
  if (error) return <EmptyState label={t("reader.loadFailed", { message: error.message })} />;
  if (!data) return <EmptyState label={t("reader.notFound", { stem })} />;

  const setTab = (t: Tab) => {
    setOverride(t);
    const next = new URLSearchParams(params);
    next.set("tab", t);
    setParams(next, { replace: true });
  };

  const seekParam = params.get("seek");
  const parsedSeek = seekParam !== null ? parseFloat(seekParam) : NaN;
  const initialSeek = Number.isFinite(parsedSeek) ? parsedSeek : undefined;

  const audioSrc = audioSrcFor(data);
  const agentTask = data.agentTask as AgentTaskView | null | undefined;
  const summaryRepairConnectionId = agentTask?.summaryConnectionId ??
    (agentTask?.summaryProvider === "xai" ? "direct-xai" : null);
  const summaryRepairPath = summaryRepairConnectionId
    ? `/settings/llm?connection=${encodeURIComponent(summaryRepairConnectionId)}&capability=summary`
    : "/settings/llm?capability=summary";
  const notionDelivery = data.notionDelivery as NotionDeliveryView | null | undefined;
  const taskActive = agentTask ? ACTIVE_AGENT_TASK_STATES.has(agentTask.state) : false;
  const manualPolicyOverrideAllowed = allowsManualPolicyOverride(agentTask);
  const taskBlocksManualActions = taskActive && !manualPolicyOverrideAllowed;
  const taskDeleteBlocked = taskActive;
  const manualActionPending = transcribeMut.isPending || summarizeMut.isPending || shareRecordingMut.isPending || reconcileRecordingShareMut.isPending || abandonRecordingShareMut.isPending;
  const taskActionBlocked = taskBlocksManualActions;
  const actionsDisabledReason = taskActionBlocked
      ? t("reader.disabled.agentTaskActive")
      : undefined;
  const recordingShare = (data.recordingShare ?? null) as RecordingShareView | null;
  const summaryTemplateOptions = mergeSummaryTemplateOptions(
    (data.summaryTemplateOptions ?? []) as SummaryTemplateOption[],
    summaryPrompts as SummaryPromptRow[] | undefined,
  );
  const handleSeek = (time: number) => {
    const next = new URLSearchParams(params);
    next.set("seek", Math.max(0, time).toFixed(2));
    setParams(next, { replace: true });
  };

  const actionAlert = actionError?.message ?? null;
  const recorded = new Date(data.recordedAt ?? data.mtimeMs);

  return (
    <div className="reader">
      {activationComplete && (
        <div className="reader-activation-success notice" data-tone="ok" role="status" aria-live="polite">
          <Check size={16} aria-hidden="true" />
          {t("reader.activation.complete")}
        </div>
      )}
      <header className="reader-header">
        <div className="reader-heading">
          <div className="reader-heading-copy">
            {editingTitle ? (
              <input
                ref={titleInputRef}
                className="reader-title reader-title-input"
                value={titleDraft}
                placeholder={data.title ?? t("reader.title.placeholder")}
                aria-label={t("reader.title.aria")}
                onChange={(e) => setTitleDraft(e.target.value)}
                onBlur={commitRename}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.preventDefault(); commitRename(); }
                  else if (e.key === "Escape") { e.preventDefault(); setEditingTitle(false); }
                }}
              />
            ) : (
              <button type="button" className="reader-title reader-title-edit" onClick={startRename} title={t("reader.title.rename")}>
                {data.title ?? data.stem}
              </button>
            )}
            <div className="reader-meta">
              <span>{recorded.toLocaleString(locale, { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false })}</span>
              {!agentTask && <RecordingStatusBadge state={data.status} error={data.statusError} />}
              <AgentTaskStatus task={agentTask} delivery={notionDelivery} />
              <TagEditor tags={data.tags ?? []} onChange={handleTagsChange} />
            </div>
          </div>
          <div className="reader-header-actions">
            <SharePopover
              className="btn"
              view={recordingShare}
              pending={shareRecordingMut.isPending || reconcileRecordingShareMut.isPending || abandonRecordingShareMut.isPending}
              reconciling={reconcileRecordingShareMut.isPending}
              error={actionError?.action === "share" ? actionError.message : undefined}
              onConfirm={handleShare}
              onReconcileUnknown={handleReconcileRecordingShare}
              onAbandonUnknown={handleAbandonRecordingShare}
              disabled={!data.summary || data.summaryStale || taskActionBlocked || manualActionPending}
            />
            {/* Everything you do rarely: reprocess with another template, or delete. */}
            <PopoverMenu label={t("reader.more")} icon={<Ellipsis size={17} strokeWidth={1.8} />} className="reader-more">
              {summaryTemplateOptions.length > 0 && (
                <label className="reader-menu-field" title={t("reader.summaryTemplate.title")}>
                  <span>{t("reader.summaryTemplate.label")}</span>
                  <select
                    value={summaryTemplateId}
                    aria-label={t("reader.summaryTemplate.aria")}
                    onChange={(e) => setSummaryTemplateId(e.target.value)}
                  >
                    {summaryTemplateOptions.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.isAutoRun ? `${option.name} · ${t("reader.summaryTemplate.autorun")}` : option.name}
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <ReprocessButton
                label={t("reader.action.regenerate")}
                icon={null}
                state={deriveButtonState("summarize")}
                error={buttonError("summarize")}
                onClick={handleSummarize}
                disabled={!data.transcript || taskActionBlocked || manualActionPending}
                disabledReason={!data.transcript ? t("reader.disabled.transcriptFirst") : actionsDisabledReason}
              />
              <ReprocessButton
                label={t("reader.action.retranscribe")}
                icon={null}
                state={deriveButtonState("transcribe")}
                error={buttonError("transcribe")}
                onClick={handleTranscribe}
                disabled={!data.audioPath || taskActionBlocked || manualActionPending}
                disabledReason={!data.audioPath
                  ? t(data.audioRemoved ? "reader.disabled.audioRemoved" : "reader.disabled.wavMissing")
                  : actionsDisabledReason}
              />
              <button type="button" className="menu-item" data-close onClick={startRename}>{t("reader.title.rename")}</button>
              <div className="menu-sep" />
              <button
                type="button"
                className="menu-item danger"
                data-close
                onClick={handleDelete}
                disabled={deleteMut.isPending || taskDeleteBlocked}
                aria-label={t("reader.delete.aria")}
                title={taskDeleteBlocked ? t("reader.disabled.agentTaskActive") : t("reader.delete.title")}
              >
                {t("reader.action.delete")}
              </button>
            </PopoverMenu>
          </div>
        </div>

        {actionAlert && <div className="reader-action-error notice" data-tone="bad" role="alert">{actionAlert}</div>}

        {agentTask?.state === "awaiting_provider" && (
          <div className="reader-reconciliation notice" data-tone="warn" role="alert">
            <div>
              <strong>{t("reader.providerPause.heading")}</strong>
              <p>
                {t("reader.providerPause.body", {
                  provider: agentTask.summaryProvider === "xai" ? "xAI" : agentTask.summaryProvider,
                  model: agentTask.summaryModel,
                })}
              </p>
              {agentTask.error && <p>{agentTask.error}</p>}
            </div>
            {keptPausedTaskId === agentTask.id ? (
              <span role="status">{t("reader.providerPause.kept")}</span>
            ) : (
              <div className="reader-reconciliation-actions">
                <button type="button" className="btn" onClick={handleProviderRetry} disabled={retryTaskMut.isPending}>
                  {t("reader.providerPause.retry")}
                </button>
                <Link className="btn" to={summaryRepairPath}>{t("settings.providers.open")}</Link>
                <button type="button" className="btn btn-quiet" onClick={() => setKeptPausedTaskId(agentTask.id)}>
                  {t("reader.providerPause.keep")}
                </button>
              </div>
            )}
          </div>
        )}

        {agentTask?.state === "execution_unverified" && (
          <div className="reader-reconciliation notice" data-tone="warn" role="alert">
            <div>
              <strong>{t("reader.unknownSummary.heading")}</strong>
              <p>{t("reader.unknownSummary.body", {
                provider: agentTask.summaryProvider === "xai" ? "xAI" : agentTask.summaryProvider,
                model: agentTask.summaryModel,
              })}</p>
              {agentTask.error && <p>{agentTask.error}</p>}
            </div>
            {keptPausedTaskId === agentTask.id ? (
              <span role="status">{t("reader.unknownSummary.kept")}</span>
            ) : (
              <div className="reader-reconciliation-actions">
                <button type="button" className="btn" onClick={handleUnknownSummaryAttempt} disabled={createSummaryAttemptFromUnknownMut.isPending}>
                  {t("reader.unknownSummary.newAttempt")}
                </button>
                <Link className="btn" to={summaryRepairPath}>{t("settings.providers.open")}</Link>
                <button type="button" className="btn btn-quiet" onClick={() => setKeptPausedTaskId(agentTask.id)}>
                  {t("reader.unknownSummary.keep")}
                </button>
              </div>
            )}
          </div>
        )}

        {agentTask?.state === "delivery_unverified" && (
          <div className="reader-reconciliation notice" data-tone="warn" role="alert">
            <div>
              <strong>{t("reader.reconciliation.heading")}</strong>
              <p>{t("reader.reconciliation.description")}</p>
            </div>
            <div className="reader-reconciliation-actions">
              <button type="button" className="btn" onClick={handleConfirmDelivery} disabled={confirmDeliveryMut.isPending || abandonDeliveryMut.isPending}>
                {t("reader.reconciliation.confirmDelivered")}
              </button>
              <button type="button" className="btn btn-quiet" onClick={handleAbandonDelivery} disabled={confirmDeliveryMut.isPending || abandonDeliveryMut.isPending}>
                {t("reader.reconciliation.abandon")}
              </button>
            </div>
          </div>
        )}

        {audioSrc === null ? (
          <p className="reader-audio-removed" role="note">{t("reader.audioRemoved")}</p>
        ) : mountedAudioSrc === audioSrc ? (
          <AudioPlayer
            src={audioSrc}
            durationHint={data.durationSeconds ?? null}
            waveform={playerWaveform}
            initialSeek={initialSeek}
          />
        ) : (
          <div className="audioplayer audioplayer-deferred" aria-hidden="true">
            <button type="button" className="audioplayer-play" disabled />
            <div className="audioplayer-wave" />
            <div className="audioplayer-time">0:00 / 0:00</div>
          </div>
        )}

        <div className="reader-tabbar">
          <div className="reader-tabs seg" role="tablist">
            {([
              "summary",
              ...(hasNotes ? ["notes"] as const : []),
              "transcript",
              ...(showRaw ? ["raw"] as const : []),
            ] as const).map((item) => (
              <button
                key={item}
                type="button"
                role="tab"
                aria-selected={tab === item}
                className={"reader-tab" + (tab === item ? " active" : "")}
                title={item === "raw" ? t("reader.tab.raw.title") : undefined}
                onClick={() => setTab(item)}
              >
                {t(`reader.tab.${item}`)}
              </button>
            ))}
          </div>
          {((tab === "summary" && data.summary) || (tab === "notes" && data.liveNotes)) && (
            <button
              type="button"
              className="reader-copy-summary btn btn-quiet"
              onClick={handleCopySummary}
              aria-label={t(tab === "notes" ? "reader.copyNotes.aria" : "reader.copySummary.aria")}
              title={t(tab === "notes" ? "reader.copyNotes.title" : "reader.copySummary.title")}
            >
              {copiedSummary ? <Check size={14} strokeWidth={2} /> : <Copy size={14} strokeWidth={1.75} />}
              <span>{copiedSummary ? t("reader.copySummary.done") : t("reader.copySummary")}</span>
            </button>
          )}
        </div>
      </header>

      <div className="reader-body" ref={bodyRef}>
        {tab === "summary" && (
          data.summary
            ? <div className="reader-summary"><MarkdownView text={data.summary} /></div>
            : <EmptyState label={t("reader.empty.summary")} />
        )}
        {tab === "notes" && data.liveNotes && (
          <div className="reader-summary">
            <LiveNotesView
              markdown={data.liveNotes.markdown}
              myNotes={data.liveNotes.myNotes}
              footer={data.liveNotes.markdown ? t("liveNotes.madeLive") : undefined}
            />
          </div>
        )}
        {tab === "transcript" && (
          (data.transcript || data.realtime)
            ? (
              <TranscriptView
                text={data.transcript ?? data.realtime ?? ""}
                speakerData={data.speakerData}
                onSeek={handleSeek}
                onAssignSpeaker={handleAssignSegmentSpeaker}
              />
            )
            : <EmptyState label={t("reader.empty.transcript")} />
        )}
        {tab === "transcript" && data.transcript && data.transcriptSource === "realtime" && (
          <p className="reader-provenance">{t("reader.transcript.fromLive")}</p>
        )}
        {tab === "raw" && showRaw && (
          <pre className="reader-raw">{data.raw ?? data.transcript ?? ""}</pre>
        )}
        {tab === "transcript" && (
          <SpeakerPanel
            speakerData={data.speakerData}
            onRename={handleRenameSpeaker}
            onMerge={handleMergeSpeakers}
          />
        )}
      </div>
    </div>
  );
}
