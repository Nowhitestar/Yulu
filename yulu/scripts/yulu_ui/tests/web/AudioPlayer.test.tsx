import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AudioPlayer } from "../../web/src/components/AudioPlayer.js";

// Capture handlers registered via .on() so tests can fire 'ready' / 'audioprocess' / 'finish'.
// vi.mock is hoisted to the top of the file; bind mock variables via vi.hoisted so they're
// initialized before the mock factory runs.
const { handlers, playMock, pauseMock, setTimeMock, destroyMock, loadMock, createMock } = vi.hoisted(() => {
  const handlers = new Map<string, (...args: unknown[]) => void>();
  const playMock = vi.fn();
  const pauseMock = vi.fn();
  const setTimeMock = vi.fn();
  const destroyMock = vi.fn();
  const loadMock = vi.fn(() => Promise.resolve());
  const createMock = vi.fn((_options: Record<string, unknown>) => ({
    on: (event: string, cb: (...args: unknown[]) => void) => { handlers.set(event, cb); },
    play: playMock,
    pause: pauseMock,
    setTime: setTimeMock,
    destroy: destroyMock,
    load: loadMock,
    getDuration: () => 12.5,
    isPlaying: () => false,
  }));
  return { handlers, playMock, pauseMock, setTimeMock, destroyMock, loadMock, createMock };
});

vi.mock("wavesurfer.js", () => ({ default: { create: createMock } }));

// jsdom has no media playback; the player stops its element on unmount.
const mediaPause = vi.fn();
const mediaLoad = vi.fn();
Object.defineProperty(HTMLMediaElement.prototype, "pause", { configurable: true, value: mediaPause });
Object.defineProperty(HTMLMediaElement.prototype, "load", { configurable: true, value: mediaLoad });

beforeEach(() => {
  mediaPause.mockClear();
  mediaLoad.mockClear();
  handlers.clear();
  playMock.mockReset();
  pauseMock.mockReset();
  setTimeMock.mockReset();
  destroyMock.mockReset();
  loadMock.mockClear();
  createMock.mockClear();
});

function createOptions(): Record<string, unknown> {
  return (createMock.mock.calls.at(-1) as unknown as [Record<string, unknown>])[0];
}

describe("AudioPlayer", () => {
  it("creates a wavesurfer instance with the right src on mount", () => {
    render(<AudioPlayer src="/files/meetings/foo.wav" />);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(createOptions().url).toBe(new URL("/files/meetings/foo.wav", window.location.href).href);
  });

  it("streams the recording instead of downloading and decoding all of it", () => {
    render(<AudioPlayer src="/files/meetings/foo.m4a" durationHint={3600} />);
    const options = createOptions();
    // Its own media element, loaded as the user plays, and peaks given up
    // front: wavesurfer then neither fetches the file nor decodes it.
    expect(options.media).toBeInstanceOf(HTMLAudioElement);
    expect((options.media as HTMLAudioElement).preload).toBe("metadata");
    expect(options.peaks).toEqual([[0]]);
    expect(options.duration).toBe(3600);
  });

  it("draws the Host's peaks when the player opens with them", () => {
    const waveform = { duration: 61, peaks: [[0.1, 0.5], [0.2, 0.3]] };
    render(<AudioPlayer src="/x.m4a" durationHint={60} waveform={waveform} />);
    expect(createOptions().peaks).toBe(waveform.peaks);
    expect(createOptions().duration).toBe(61);
  });

  it("draws peaks that arrive later without changing the source or reloading the audio", () => {
    const { rerender } = render(<AudioPlayer src="/x.m4a" durationHint={60} />);
    act(() => { handlers.get("ready")?.(); });
    const waveform = { duration: 60, peaks: [[0.4], [0.2]] };
    rerender(<AudioPlayer src="/x.m4a" durationHint={60} waveform={waveform} />);
    expect(createMock).toHaveBeenCalledTimes(1);
    expect(loadMock).toHaveBeenCalledWith(new URL("/x.m4a", window.location.href).href, waveform.peaks, 60);
  });

  it("applies peaks that arrive before the player is ready once it is", () => {
    const { rerender } = render(<AudioPlayer src="/x.m4a" />);
    const waveform = { duration: 60, peaks: [[0.4], [0.2]] };
    rerender(<AudioPlayer src="/x.m4a" waveform={waveform} />);
    expect(loadMock).not.toHaveBeenCalled();
    act(() => { handlers.get("ready")?.(); });
    expect(loadMock).toHaveBeenCalledTimes(1);
  });

  it("says the audio could not be loaded instead of loading forever", () => {
    render(<AudioPlayer src="/x.m4a" durationHint={60} />);
    act(() => { handlers.get("ready")?.(); });
    act(() => { handlers.get("error")?.(new Error("decode failed")); });
    expect(screen.getByRole("status")).toHaveTextContent("音频无法加载");
    expect(screen.getByRole("button", { name: /播放/ })).toBeDisabled();
  });

  it("does not seek again when the peaks arrive during playback", () => {
    const { rerender } = render(<AudioPlayer src="/x.m4a" initialSeek={5.2} />);
    act(() => { handlers.get("ready")?.(); });
    expect(setTimeMock).toHaveBeenCalledTimes(1);
    rerender(<AudioPlayer src="/x.m4a" initialSeek={5.2} waveform={{ duration: 12.5, peaks: [[0.3]] }} />);
    act(() => { handlers.get("ready")?.(); });
    expect(setTimeMock).toHaveBeenCalledTimes(1);
  });

  it("destroys the wavesurfer instance and stops its audio on unmount", () => {
    const { unmount } = render(<AudioPlayer src="/files/meetings/foo.wav" />);
    const media = createOptions().media as HTMLAudioElement;
    unmount();
    expect(destroyMock).toHaveBeenCalledTimes(1);
    expect(mediaPause).toHaveBeenCalledTimes(1);
    expect(media.getAttribute("src")).toBeNull();
    expect(mediaLoad).toHaveBeenCalledTimes(1);
  });

  it("applies initialSeek when the 'ready' event fires", () => {
    render(<AudioPlayer src="/x.wav" initialSeek={5.2} />);
    act(() => { handlers.get("ready")?.(); });
    expect(setTimeMock).toHaveBeenCalledWith(5.2);
  });

  it("clicking the play button calls wavesurfer.play()", async () => {
    render(<AudioPlayer src="/x.wav" />);
    act(() => { handlers.get("ready")?.(); });
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: /播放/ }));
    expect(playMock).toHaveBeenCalled();
  });

  it("emits onSeek when wavesurfer fires 'audioprocess'", () => {
    const onSeek = vi.fn();
    render(<AudioPlayer src="/x.wav" onSeek={onSeek} />);
    act(() => { handlers.get("audioprocess")?.(3.7); });
    expect(onSeek).toHaveBeenCalledWith(3.7);
  });
});
