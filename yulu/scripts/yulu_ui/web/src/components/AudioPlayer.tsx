import { useEffect, useRef, useState } from "react";
import WaveSurfer from "wavesurfer.js";
import { Play, Pause } from "lucide-react";
import { useT } from "../i18n/LanguageProvider.js";
import "./AudioPlayer.css";

/** Peaks the Host computed for a recording (`recordings.waveform`). */
export interface PlayerWaveform {
  duration: number;
  peaks: number[][];
}

export interface AudioPlayerProps {
  src: string;
  /**
   * The recording's length from its header. With it the player is ready at
   * once; without it, as soon as the audio's metadata arrives.
   */
  durationHint?: number | null;
  /** Drawn when it arrives; until then the bar is flat. */
  waveform?: PlayerWaveform | null;
  initialSeek?: number;
  onSeek?: (time: number) => void;
}

/** A flat line until the Host's peaks arrive. */
const FLAT_PEAKS: number[][] = [[0]];

/**
 * Plays a recording by streaming it with range requests and draws the peaks
 * the Host computed. It never downloads or decodes the whole recording in the
 * page: for an hour-long meeting that took tens of seconds and hundreds of MB,
 * and a failure left the player loading forever.
 */
export function AudioPlayer({ src, durationHint, waveform, initialSeek, onSeek }: AudioPlayerProps) {
  const t = useT();
  const containerRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<ReturnType<typeof WaveSurfer.create> | null>(null);
  const urlRef = useRef("");
  const waveformRef = useRef<PlayerWaveform | null | undefined>(waveform);
  waveformRef.current = waveform;
  /** The waveform the instance last loaded (null: the flat placeholder). */
  const appliedRef = useRef<PlayerWaveform | null>(null);
  const loadedRef = useRef(false);
  const [isPlaying, setIsPlaying] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [ready, setReady] = useState(false);
  const [drawn, setDrawn] = useState(false);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!containerRef.current) return;
    // Reset local state for the new src — prevents stale isPlaying / duration
    // from leaking into the new track's UI before its events fire.
    setIsPlaying(false);
    setCurrentTime(0);
    setDuration(0);
    setReady(false);
    setDrawn(false);
    setFailed(false);
    loadedRef.current = false;

    // The player's own element, so loading new peaks never touches playback.
    // An absolute URL lets wavesurfer see that the source is unchanged.
    const media = document.createElement("audio");
    media.preload = "metadata";
    const url = new URL(src, window.location.href).href;
    urlRef.current = url;
    const initial = waveformRef.current ?? null;
    appliedRef.current = initial;
    const knownDuration = initial?.duration ?? (durationHint && durationHint > 0 ? durationHint : undefined);

    // The waveform is drawn on a canvas, which cannot read CSS variables:
    // resolve the accent once per track. The base colour works in both modes.
    const accent = getComputedStyle(document.documentElement).getPropertyValue("--accent").trim() || "#2c6bd6";
    const ws = WaveSurfer.create({
      container: containerRef.current,
      media,
      url,
      peaks: initial?.peaks ?? FLAT_PEAKS,
      ...(knownDuration ? { duration: knownDuration } : {}),
      waveColor: "rgba(140, 138, 130, 0.5)",
      progressColor: accent,
      cursorColor: "transparent",
      barWidth: 2,
      barRadius: 2,
      barGap: 2,
      height: 32,
      normalize: true,
    });
    wsRef.current = ws;

    const applyWaveform = (next: PlayerWaveform) => {
      appliedRef.current = next;
      ws.load(url, next.peaks, next.duration).catch(() => { /* reported through "error" */ });
    };
    ws.on("ready", () => {
      loadedRef.current = true;
      setDuration(ws.getDuration());
      setReady(true);
      if (appliedRef.current) setDrawn(true);
      // Peaks that arrived while the first load was still running.
      const latest = waveformRef.current;
      if (latest && appliedRef.current !== latest) applyWaveform(latest);
    });
    ws.on("play", () => setIsPlaying(true));
    ws.on("pause", () => setIsPlaying(false));
    ws.on("finish", () => setIsPlaying(false));
    ws.on("audioprocess", (t: number) => {
      setCurrentTime(t);
      onSeek?.(t);
    });
    ws.on("seeking", (t: number) => {
      setCurrentTime(t);
      onSeek?.(t);
    });
    ws.on("error", () => setFailed(true));
    const onMediaError = () => setFailed(true);
    media.addEventListener("error", onMediaError);
    const onMetadata = () => { if (Number.isFinite(media.duration) && media.duration > 0) setDuration(media.duration); };
    media.addEventListener("loadedmetadata", onMetadata);
    return () => {
      media.removeEventListener("error", onMediaError);
      media.removeEventListener("loadedmetadata", onMetadata);
      ws.destroy();
      // wavesurfer leaves an element it did not create alone: stop playback
      // and the stream, or it keeps playing after the page is left.
      media.pause();
      media.removeAttribute("src");
      media.load();
      wsRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  // Peaks that arrive after the player is ready replace the flat line without
  // touching playback: the source stays the same.
  useEffect(() => {
    const ws = wsRef.current;
    if (!ws || !waveform || !loadedRef.current || appliedRef.current === waveform) return;
    appliedRef.current = waveform;
    ws.load(urlRef.current, waveform.peaks, waveform.duration).catch(() => { /* reported through "error" */ });
  }, [waveform]);

  // Seek once the player is ready, and again whenever the page asks.
  useEffect(() => {
    if (!ready || typeof initialSeek !== "number" || initialSeek < 0) return;
    const ws = wsRef.current;
    if (!ws) return;
    const total = ws.getDuration();
    const target = total > 0 ? Math.min(initialSeek, total) : initialSeek;
    ws.setTime(target);
    setCurrentTime(target);
  }, [initialSeek, ready]);

  const toggle = () => {
    const ws = wsRef.current;
    if (!ws || !ready || failed) return;
    if (isPlaying) ws.pause();
    else ws.play();
  };

  return (
    <div className="audioplayer">
      <button
        type="button"
        className="audioplayer-play"
        onClick={toggle}
        disabled={!ready || failed}
        aria-label={isPlaying ? t("player.pause") : t("player.play")}
      >
        {isPlaying ? <Pause size={14} strokeWidth={1.75} /> : <Play size={14} strokeWidth={1.75} />}
      </button>
      <div className="audioplayer-wave-shell">
        <div ref={containerRef} className="audioplayer-wave" />
        {!drawn && !failed && <div className="audioplayer-wave-fallback" aria-hidden="true" />}
      </div>
      {failed ? (
        <div className="audioplayer-time audioplayer-error" role="status">{t("player.unavailable")}</div>
      ) : (
        <div className="audioplayer-time">
          {formatTime(currentTime)} / {formatTime(duration)}
        </div>
      )}
    </div>
  );
}

function formatTime(sec: number): string {
  if (!Number.isFinite(sec) || sec < 0) sec = 0;
  const m = Math.floor(sec / 60);
  const s = Math.floor(sec % 60);
  return `${m}:${String(s).padStart(2, "0")}`;
}
