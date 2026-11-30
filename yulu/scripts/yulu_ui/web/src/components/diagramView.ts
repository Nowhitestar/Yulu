/**
 * Sizing for Mermaid diagrams in notes. Mermaid draws text at 16px; a diagram
 * is never shown so small that its text drops below 11px. In the reading
 * column a diagram that would get smaller scrolls sideways instead, and the
 * enlarged view starts no smaller than that either.
 */
export const DIAGRAM_FONT_PX = 16;
export const MIN_READABLE_PX = 11;
export const MIN_TEXT_SCALE = MIN_READABLE_PX / DIAGRAM_FONT_PX;
export const MIN_ZOOM = 0.2;
export const MAX_ZOOM = 4;

export interface Size { width: number; height: number }
export interface View { scale: number; x: number; y: number }

/** The diagram's own size, from the SVG's viewBox. */
export function diagramSize(svg: Element): Size | null {
  const box = (svg.getAttribute("viewBox") ?? "").trim().split(/[\s,]+/).map(Number);
  if (box.length !== 4 || box.some((value) => !Number.isFinite(value))) return null;
  const [, , width, height] = box as [number, number, number, number];
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * The width to draw a diagram in a column `available` pixels wide: its own
 * width when it fits, the column's width while text stays readable, and the
 * smallest readable width (scrolling sideways) beyond that.
 */
export function inlineDiagramWidth(natural: number, available: number): { width: number; scrolls: boolean } {
  if (available <= 0) return { width: natural, scrolls: false };
  if (natural <= available) return { width: natural, scrolls: false };
  if (available / natural >= MIN_TEXT_SCALE) return { width: available, scrolls: false };
  return { width: natural * MIN_TEXT_SCALE, scrolls: true };
}

export function clampZoom(scale: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, scale));
}

/** The whole diagram when it fits readably; otherwise readable, from its start. */
export function initialView(natural: Size, stage: Size, padding = 24): View {
  const fit = Math.min((stage.width - padding * 2) / natural.width, (stage.height - padding * 2) / natural.height);
  const scale = clampZoom(Math.min(1, Math.max(fit, MIN_TEXT_SCALE)));
  const width = natural.width * scale;
  const height = natural.height * scale;
  return {
    scale,
    x: width <= stage.width - padding * 2 ? (stage.width - width) / 2 : padding,
    y: height <= stage.height - padding * 2 ? (stage.height - height) / 2 : padding,
  };
}

/** The whole diagram, centred, at whatever scale fits (within the zoom range). */
export function fitView(natural: Size, stage: Size, padding = 24): View {
  const scale = clampZoom(Math.min((stage.width - padding * 2) / natural.width, (stage.height - padding * 2) / natural.height));
  return {
    scale,
    x: (stage.width - natural.width * scale) / 2,
    y: (stage.height - natural.height * scale) / 2,
  };
}

/** Zoom by `factor`, keeping the point (cx, cy) of the stage where it is. */
export function zoomAround(view: View, factor: number, cx: number, cy: number): View {
  const scale = clampZoom(view.scale * factor);
  const ratio = scale / view.scale;
  return { scale, x: cx - (cx - view.x) * ratio, y: cy - (cy - view.y) * ratio };
}
