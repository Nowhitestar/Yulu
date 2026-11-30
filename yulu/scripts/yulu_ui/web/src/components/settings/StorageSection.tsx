import { useEffect, useState } from "react";
import { trpc } from "../../trpc.js";
import { AdvancedDisclosure } from "./AdvancedDisclosure.js";
import { InlineEditRow } from "../InlineEditRow.js";
import { DbStatsRow } from "../DbStatsRow.js";
import { useConfigField } from "../../hooks/useConfigField.js";
import { useT } from "../../i18n/LanguageProvider.js";
import type { SettingsRestartTracker } from "../../hooks/useSettingsRestartTracker.js";

export interface StorageSectionProps {
  tracker: SettingsRestartTracker;
}

const DEFAULT_REMOVAL_DAYS = 180;

/** 640 MB, 1.2 GB: decimal units, as Finder counts them. */
export function formatStorageBytes(value: number): string {
  if (value <= 0) return "0 MB";
  const units = ["B", "KB", "MB", "GB", "TB"];
  let amount = value;
  let unit = 0;
  while (amount >= 1000 && unit < units.length - 1) {
    amount /= 1000;
    unit += 1;
  }
  return `${amount >= 100 || unit < 2 ? amount.toFixed(0) : amount.toFixed(1)} ${units[unit]}`;
}

/** One or more sentences; each is shown on its own line. */
type Notice = { kind: "done" | "error"; text: string | string[] } | null;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Recording audio: its format, how much space it takes, and cleanup (ADR-014). */
function RecordingAudioStorage({ tracker }: StorageSectionProps) {
  const t = useT();
  const utils = trpc.useUtils();
  const { data: cfg } = trpc.config.get.useQuery();
  const { commit, isBlocked } = useConfigField(tracker);
  const [polling, setPolling] = useState(false);
  const usage = trpc.storage.usage.useQuery(undefined, { refetchInterval: polling ? 1_500 : false });
  const [days, setDays] = useState(DEFAULT_REMOVAL_DAYS);
  const plan = trpc.storage.removalPlan.useQuery({ olderThanDays: days });
  const compress = trpc.storage.compress.useMutation();
  const cancel = trpc.storage.cancelCompression.useMutation();
  const removeAudio = trpc.storage.removeAudio.useMutation();
  const deleteDictation = trpc.storage.deleteDictationAudio.useMutation();
  const [confirming, setConfirming] = useState<"remove" | "dictation" | null>(null);
  const [notice, setNotice] = useState<Notice>(null);

  const job = usage.data?.job;
  const running = job?.state === "running" || job?.state === "cancelling";
  useEffect(() => { setPolling(running); }, [running]);

  // When a compression run ends, say what it did and refresh what depends on it.
  const [watchedRun, setWatchedRun] = useState<string | null>(null);
  useEffect(() => {
    if (!job || running || !watchedRun || job.startedAt !== watchedRun) return;
    setWatchedRun(null);
    setNotice({
      kind: job.failed ? "error" : "done",
      text: [
        t("settings.storage.compress.finished", { done: job.done, saved: formatStorageBytes(job.savedBytes) }),
        job.failed ? t("settings.storage.compress.failed", { count: job.failed }) : "",
      ].filter(Boolean),
    });
    void utils.storage.removalPlan.invalidate();
    void utils.recordings.invalidate();
  }, [job, running, watchedRun, t, utils]);

  if (!cfg || !usage.data) return null;
  const data = usage.data;
  const totalBytes = data.recordings.wav.bytes + data.recordings.m4a.bytes;
  const saving = Math.max(0, data.compressible.bytes - data.compressible.estimatedBytes);

  const refresh = async () => {
    await Promise.all([usage.refetch(), plan.refetch()]);
    void utils.recordings.invalidate();
  };
  const startCompression = async () => {
    setNotice(null);
    try {
      const started = await compress.mutateAsync();
      setWatchedRun(started.startedAt);
      await usage.refetch();
    } catch (error) {
      setNotice({ kind: "error", text: errorText(error) });
    }
  };
  const stopCompression = async () => {
    try { await cancel.mutateAsync(); } finally { await usage.refetch(); }
  };
  const confirmRemoval = async () => {
    setConfirming(null);
    setNotice(null);
    try {
      const result = await removeAudio.mutateAsync({ olderThanDays: days, confirmed: true });
      setNotice({
        kind: "done",
        text: t("settings.storage.remove.done", { count: result.removed, size: formatStorageBytes(result.freedBytes) }),
      });
    } catch (error) {
      setNotice({ kind: "error", text: errorText(error) });
    }
    await refresh();
  };
  const confirmDictation = async () => {
    setConfirming(null);
    setNotice(null);
    try {
      const result = await deleteDictation.mutateAsync({ confirmed: true });
      setNotice({
        kind: "done",
        text: t("settings.storage.dictation.done", { count: result.deleted, size: formatStorageBytes(result.freedBytes) }),
      });
    } catch (error) {
      setNotice({ kind: "error", text: errorText(error) });
    }
    await refresh();
  };

  const progress = job && job.total > 0 ? Math.round(((job.done + job.failed + job.skipped) / job.total) * 100) : 0;
  const removal = plan.data;

  return (
    <>
      <InlineEditRow
        label={t("settings.storage.format.label")}
        type="select"
        value={cfg.audio.archive_format ?? "aac"}
        options={[
          { value: "aac", label: t("settings.storage.format.aac") },
          { value: "wav", label: t("settings.storage.format.wav") },
        ]}
        help={t("settings.storage.format.help")}
        onCommit={commit("audio.archive_format") as (v: string) => void}
        disabled={isBlocked("audio.archive_format")}
        status={tracker.statusFor("audio.archive_format")}
      />
      <div className="row">
        <div className="row-label">
          <div>{t("settings.storage.usage.label")}</div>
          <div className="row-help">
            {[
              t("settings.storage.usage.wav", { count: data.recordings.wav.count, size: formatStorageBytes(data.recordings.wav.bytes) }),
              t("settings.storage.usage.m4a", { count: data.recordings.m4a.count, size: formatStorageBytes(data.recordings.m4a.bytes) }),
              data.recordings.audioRemoved ? t("settings.storage.usage.removed", { count: data.recordings.audioRemoved }) : "",
            ].filter(Boolean).join(" · ")}
          </div>
        </div>
        <div className="row-value storage-usage-value">
          {t("settings.storage.usage.value", { count: data.recordings.count, size: formatStorageBytes(totalBytes) })}
        </div>
      </div>

      <div className="storage-card" aria-live="polite">
        <div className="storage-card-title">{t("settings.storage.compress.title")}</div>
        {running && job ? (
          <div className="local-caption-progress">
            <span>{t("settings.storage.compress.progress", {
              done: job.done + job.failed + job.skipped, total: job.total, saved: formatStorageBytes(job.savedBytes),
            })}</span>
            <div className="local-caption-progress-track"><span style={{ width: `${progress}%` }} /></div>
          </div>
        ) : (
          <p className="storage-card-sub">
            {data.compressible.count > 0
              ? t("settings.storage.compress.help", {
                count: data.compressible.count,
                size: formatStorageBytes(data.compressible.bytes),
                saved: formatStorageBytes(saving),
              })
              : t("settings.storage.compress.none")}
          </p>
        )}
        <div className="storage-card-actions">
          {running ? (
            <button type="button" className="settings-action" onClick={() => void stopCompression()} disabled={job?.state === "cancelling" || cancel.isPending}>
              {t("settings.storage.compress.stop")}
            </button>
          ) : (
            <button type="button" className="settings-action primary" onClick={() => void startCompression()} disabled={!data.compressible.count || compress.isPending}>
              {t("settings.storage.compress.start")}
            </button>
          )}
        </div>
      </div>

      <div className="storage-card">
        <div className="storage-card-title">{t("settings.storage.remove.title")}</div>
        <p className="storage-card-sub">{t("settings.storage.remove.help")}</p>
        <div className="storage-card-actions">
          <label className="storage-days">
            <span>{t("settings.storage.remove.olderThan")}</span>
            <input
              type="number"
              min={1}
              max={3650}
              step={1}
              value={days}
              onChange={(event) => {
                const value = Math.round(Number(event.target.value));
                if (Number.isFinite(value)) setDays(Math.min(3650, Math.max(1, value)));
              }}
            />
            <span>{t("settings.storage.remove.days")}</span>
          </label>
          <span className="storage-card-meta">
            {removal
              ? removal.count
                ? t("settings.storage.remove.plan", { count: removal.count, size: formatStorageBytes(removal.bytes) })
                : t("settings.storage.remove.none")
              : ""}
          </span>
          <button
            type="button"
            className="settings-action"
            onClick={() => setConfirming("remove")}
            disabled={!removal?.count || removeAudio.isPending}
          >
            {t("settings.storage.remove.start")}
          </button>
        </div>
        {removal && removal.kept.noTranscript > 0 && (
          <p className="storage-card-meta">{t("settings.storage.remove.keptNoTranscript", { count: removal.kept.noTranscript })}</p>
        )}
        {confirming === "remove" && removal && (
          <div className="storage-confirm" role="alertdialog" aria-label={t("settings.storage.remove.title")}>
            <p>{t("settings.storage.remove.confirm", { count: removal.count, days, size: formatStorageBytes(removal.bytes) })}</p>
            <div className="storage-card-actions">
              <button type="button" className="settings-action" onClick={() => setConfirming(null)}>{t("settings.storage.cancel")}</button>
              <button type="button" className="settings-action danger" onClick={() => void confirmRemoval()}>{t("settings.storage.remove.confirmButton")}</button>
            </div>
          </div>
        )}
      </div>

      <div className="storage-card">
        <div className="storage-card-title">{t("settings.storage.dictation.title")}</div>
        <p className="storage-card-sub">
          {data.dictation.count
            ? t("settings.storage.dictation.help", { count: data.dictation.count, size: formatStorageBytes(data.dictation.bytes) })
            : t("settings.storage.dictation.none")}
        </p>
        <div className="storage-card-actions">
          <button type="button" className="settings-action" onClick={() => setConfirming("dictation")} disabled={!data.dictation.count || deleteDictation.isPending}>
            {t("settings.storage.dictation.delete")}
          </button>
        </div>
        {confirming === "dictation" && (
          <div className="storage-confirm" role="alertdialog" aria-label={t("settings.storage.dictation.title")}>
            <p>{t("settings.storage.dictation.confirm", { count: data.dictation.count, size: formatStorageBytes(data.dictation.bytes) })}</p>
            <div className="storage-card-actions">
              <button type="button" className="settings-action" onClick={() => setConfirming(null)}>{t("settings.storage.cancel")}</button>
              <button type="button" className="settings-action danger" onClick={() => void confirmDictation()}>{t("settings.storage.dictation.confirmButton")}</button>
            </div>
          </div>
        )}
      </div>
      {notice && (
        <p className={`storage-notice${notice.kind === "error" ? " is-error" : ""}`} role="status">
          {(Array.isArray(notice.text) ? notice.text : [notice.text]).map((line) => <span key={line}>{line}</span>)}
        </p>
      )}
    </>
  );
}

export function StorageSection({ tracker }: StorageSectionProps) {
  const { data: cfg } = trpc.config.get.useQuery();
  const { data: dbStats } = trpc.system.dbStats.useQuery();
  const { data: logPaths } = trpc.system.logPaths.useQuery();
  const reindexMut = trpc.search.reindex.useMutation();
  const t = useT();

  if (!cfg) return null;

  return (
    <section id="storage" className="settings-section">
      <h2 className="settings-section-h">{t("settings.storage.heading")}</h2>
      <p className="settings-section-sub">{t("settings.storage.sub")}</p>
      <RecordingAudioStorage tracker={tracker} />
      <AdvancedDisclosure title={t("settings.storage.maintenance")} note="">
      <div className="storage-section">{t("settings.storage.databases")}</div>
      {(dbStats ?? []).map((d) => (
        <DbStatsRow
          key={d.name}
          name={d.name}
          path={d.path}
          size={d.size}
          rows={d.rows}
          actionLabel={d.name === "search" ? t("settings.storage.reindex") : undefined}
          onAction={d.name === "search" ? () => { reindexMut.mutateAsync(); } : undefined}
          actionDisabled={d.name === "search" && reindexMut.isPending}
        />
      ))}

      <div className="storage-section">{t("settings.storage.logs")}</div>
      {(logPaths ?? []).map((lp) => (
        <InlineEditRow key={lp.name} label={lp.name} type="readonly" value={lp.path} revealInFinder />
      ))}
      </AdvancedDisclosure>
    </section>
  );
}
