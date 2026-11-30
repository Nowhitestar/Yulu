import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { Maximize2 } from "lucide-react";
import { useT } from "../i18n/LanguageProvider.js";
import { DiagramViewer } from "./DiagramViewer.js";
import { diagramSize, inlineDiagramWidth, type Size } from "./diagramView.js";
import "./MermaidDiagram.css";

type Mermaid = typeof import("mermaid")["default"];

let loading: Promise<Mermaid> | null = null;
function loadMermaid(): Promise<Mermaid> {
  // The renderer is large; load it only when a note actually has a diagram.
  loading ??= import("mermaid").then((module) => module.default);
  return loading;
}

/**
 * A Mermaid diagram from live notes, drawn on this Mac. Strict security keeps
 * labels as text and disables click handlers and links. A diagram that does not
 * parse shows its source instead, so the notes never break.
 *
 * It is never drawn so small that its text gets hard to read: a wide diagram
 * scrolls sideways in the reading column instead. Clicking it opens it at full
 * size, where it can be zoomed and panned.
 */
export function MermaidDiagram({ source }: { source: string }) {
  const t = useT();
  const id = `mermaid-${useId().replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const [svg, setSvg] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [natural, setNatural] = useState<Size | null>(null);
  const [scrolls, setScrolls] = useState(false);
  const [edges, setEdges] = useState({ start: false, end: false });
  const [viewing, setViewing] = useState(false);
  const frameRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    let cancelled = false;
    const dark = document.documentElement.getAttribute("data-theme") === "dark";
    loadMermaid()
      .then(async (mermaid) => {
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: "strict",
          theme: dark ? "dark" : "neutral",
          fontFamily: "inherit",
        });
        const result = await mermaid.render(id, source);
        if (!cancelled) {
          setSvg(result.svg);
          setFailed(false);
        }
      })
      .catch(() => {
        if (!cancelled) setFailed(true);
      });
    return () => { cancelled = true; };
  }, [id, source]);

  const updateEdges = useCallback(() => {
    const frame = frameRef.current;
    if (!frame) return;
    const more = frame.scrollWidth - frame.clientWidth;
    setEdges({ start: frame.scrollLeft > 1, end: more - frame.scrollLeft > 1 });
  }, []);

  // Size the drawing for the column it sits in, and again when the column
  // changes width (the floating panel can be resized).
  useLayoutEffect(() => {
    const frame = frameRef.current;
    const drawing = canvasRef.current?.querySelector("svg");
    if (!svg || !frame || !drawing) return;
    const size = diagramSize(drawing);
    setNatural(size);
    if (!size) return;
    const layout = () => {
      const { width, scrolls: wide } = inlineDiagramWidth(size.width, frame.clientWidth);
      drawing.removeAttribute("width");
      drawing.style.maxWidth = "none";
      drawing.style.width = `${width}px`;
      drawing.style.height = "auto";
      setScrolls(wide);
      updateEdges();
    };
    layout();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(layout);
    observer.observe(frame);
    return () => observer.disconnect();
  }, [svg, updateEdges]);

  if (failed) return <pre className="mermaid-source"><code>{source}</code></pre>;
  if (!svg) return <div className="mermaid-diagram mermaid-diagram--loading" aria-hidden="true" />;

  const open = () => { if (natural) setViewing(true); };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      open();
    }
  };
  const classes = [
    "mermaid-diagram",
    scrolls ? "mermaid-diagram--wide" : "",
    edges.start ? "mermaid-diagram--fade-start" : "",
    edges.end ? "mermaid-diagram--fade-end" : "",
  ].filter(Boolean).join(" ");

  return (
    <figure className={classes}>
      <div
        ref={frameRef}
        className="mermaid-diagram-frame"
        role="button"
        tabIndex={0}
        aria-label={t("diagram.open")}
        title={t("diagram.open")}
        onClick={open}
        onKeyDown={onKeyDown}
        onScroll={updateEdges}
      >
        <div ref={canvasRef} className="mermaid-diagram-canvas" dangerouslySetInnerHTML={{ __html: svg }} />
      </div>
      <span className="mermaid-diagram-expand" aria-hidden="true"><Maximize2 size={13} strokeWidth={1.8} /></span>
      {viewing && natural && <DiagramViewer svg={svg} natural={natural} onClose={() => setViewing(false)} />}
    </figure>
  );
}
