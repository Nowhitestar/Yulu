import {
  useCallback, useEffect, useLayoutEffect, useRef, useState,
  type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";
import { Minus, Plus, X } from "lucide-react";
import { useT } from "../i18n/LanguageProvider.js";
import { fitView, initialView, zoomAround, type Size, type View } from "./diagramView.js";

/** Safari's trackpad pinch event; not in the DOM typings. */
interface GestureEvent extends UIEvent { scale: number }

/**
 * A diagram at full size over the notes: pinch, ⌘+ / ⌘− or the buttons zoom,
 * dragging or scrolling pans, and Esc or × goes back to the notes. It stays in
 * the page, so in the floating panel it never covers the meeting window.
 */
export function DiagramViewer({ svg, natural, onClose }: { svg: string; natural: Size; onClose: () => void }) {
  const t = useT();
  const stageRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const [view, setView] = useState<View | null>(null);
  const [panning, setPanning] = useState(false);
  const pan = useRef<{ x: number; y: number; id: number } | null>(null);
  const gesture = useRef<{ scale: number } | null>(null);

  const stageSize = useCallback((): Size => {
    const stage = stageRef.current;
    return { width: stage?.clientWidth ?? 0, height: stage?.clientHeight ?? 0 };
  }, []);

  useLayoutEffect(() => {
    setView(initialView(natural, stageSize()));
  }, [natural, stageSize]);

  const zoomBy = useCallback((factor: number, point?: { x: number; y: number }) => {
    const size = stageSize();
    setView((current) => current && zoomAround(current, factor, point?.x ?? size.width / 2, point?.y ?? size.height / 2));
  }, [stageSize]);
  const fit = useCallback(() => setView(fitView(natural, stageSize())), [natural, stageSize]);
  const actualSize = useCallback(() => {
    const size = stageSize();
    setView((current) => current && zoomAround(current, 1 / current.scale, size.width / 2, size.height / 2));
  }, [stageSize]);

  // Focus the viewer so Esc and the zoom keys reach it; give focus back after.
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => previous?.focus?.();
  }, []);

  // Wheel and pinch need non-passive listeners to keep the page from scrolling.
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const local = (event: { clientX: number; clientY: number }) => {
      const rect = stage.getBoundingClientRect();
      return { x: event.clientX - rect.left, y: event.clientY - rect.top };
    };
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        if (gesture.current) return; // Safari already reports this pinch as a gesture.
        zoomBy(Math.exp(-event.deltaY * 0.01), local(event));
      } else {
        setView((current) => current && { ...current, x: current.x - event.deltaX, y: current.y - event.deltaY });
      }
    };
    let last = 1;
    const onGestureStart = (event: Event) => { event.preventDefault(); gesture.current = { scale: 1 }; last = 1; };
    const onGestureChange = (event: Event) => {
      event.preventDefault();
      const scale = (event as GestureEvent).scale;
      zoomBy(scale / last);
      last = scale;
    };
    const onGestureEnd = (event: Event) => { event.preventDefault(); gesture.current = null; };
    stage.addEventListener("wheel", onWheel, { passive: false });
    stage.addEventListener("gesturestart", onGestureStart);
    stage.addEventListener("gesturechange", onGestureChange);
    stage.addEventListener("gestureend", onGestureEnd);
    return () => {
      stage.removeEventListener("wheel", onWheel);
      stage.removeEventListener("gesturestart", onGestureStart);
      stage.removeEventListener("gesturechange", onGestureChange);
      stage.removeEventListener("gestureend", onGestureEnd);
    };
  }, [zoomBy]);

  const onKeyDown = (event: ReactKeyboardEvent) => {
    if (event.key === "Escape") { event.preventDefault(); onClose(); return; }
    if (event.key === "+" || event.key === "=") { event.preventDefault(); zoomBy(1.25); return; }
    if (event.key === "-" || event.key === "_") { event.preventDefault(); zoomBy(1 / 1.25); return; }
    if (event.key === "0") { event.preventDefault(); fit(); }
  };

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    pan.current = { x: event.clientX, y: event.clientY, id: event.pointerId };
    event.currentTarget.setPointerCapture?.(event.pointerId);
    setPanning(true);
  };
  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = pan.current;
    if (!start || start.id !== event.pointerId) return;
    const dx = event.clientX - start.x;
    const dy = event.clientY - start.y;
    pan.current = { ...start, x: event.clientX, y: event.clientY };
    setView((current) => current && { ...current, x: current.x + dx, y: current.y + dy });
  };
  const endPan = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (pan.current?.id !== event.pointerId) return;
    pan.current = null;
    setPanning(false);
  };
  const onDoubleClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    const rect = event.currentTarget.getBoundingClientRect();
    zoomBy(2, { x: event.clientX - rect.left, y: event.clientY - rect.top });
  };

  return createPortal(
    <div
      ref={dialogRef}
      className="diagram-viewer"
      role="dialog"
      aria-modal="true"
      aria-label={t("diagram.viewer")}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <div
        ref={stageRef}
        className={"diagram-viewer-stage" + (panning ? " is-panning" : "")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endPan}
        onPointerCancel={endPan}
        onDoubleClick={onDoubleClick}
      >
        {view && (
          <div
            className="diagram-viewer-canvas"
            style={{
              width: natural.width,
              height: natural.height,
              transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})`,
            }}
            dangerouslySetInnerHTML={{ __html: svg }}
          />
        )}
      </div>
      <button type="button" className="icon-btn diagram-viewer-close" aria-label={t("diagram.close")} title={t("diagram.close")} onClick={onClose}>
        <X size={16} strokeWidth={1.8} />
      </button>
      <div className="diagram-viewer-bar" role="toolbar" aria-label={t("diagram.zoom")}>
        <button type="button" className="icon-btn" aria-label={t("diagram.zoomOut")} title={t("diagram.zoomOut")} onClick={() => zoomBy(1 / 1.25)}>
          <Minus size={15} strokeWidth={1.8} />
        </button>
        <button type="button" className="diagram-viewer-scale" title={t("diagram.actualSize")} onClick={actualSize}>
          {view ? `${Math.round(view.scale * 100)}%` : ""}
        </button>
        <button type="button" className="icon-btn" aria-label={t("diagram.zoomIn")} title={t("diagram.zoomIn")} onClick={() => zoomBy(1.25)}>
          <Plus size={15} strokeWidth={1.8} />
        </button>
        <button type="button" className="path-btn diagram-viewer-fit" onClick={fit}>{t("diagram.fit")}</button>
      </div>
    </div>,
    document.body,
  );
}
