import { describe, expect, it } from "vitest";
import {
  clampZoom, diagramSize, fitView, initialView, inlineDiagramWidth, MAX_ZOOM, MIN_TEXT_SCALE, MIN_ZOOM, zoomAround,
} from "../../web/src/components/diagramView.js";

describe("diagram sizing", () => {
  it("reads the diagram's own size from its viewBox", () => {
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "-8 -8 1200.5 420");
    expect(diagramSize(svg)).toEqual({ width: 1200.5, height: 420 });
    svg.setAttribute("viewBox", "0 0 0 10");
    expect(diagramSize(svg)).toBeNull();
    svg.removeAttribute("viewBox");
    expect(diagramSize(svg)).toBeNull();
  });

  it("fits the column while text stays readable, and scrolls instead of shrinking further", () => {
    expect(inlineDiagramWidth(300, 340)).toEqual({ width: 300, scrolls: false });
    expect(inlineDiagramWidth(440, 340)).toEqual({ width: 340, scrolls: false });
    const wide = inlineDiagramWidth(1600, 340);
    expect(wide).toEqual({ width: 1600 * MIN_TEXT_SCALE, scrolls: true });
    // The text in a scrolling diagram is at least 11px of the 16px Mermaid draws.
    expect((wide.width / 1600) * 16).toBeCloseTo(11);
  });

  it("opens a small diagram whole and a wide one readable from its start", () => {
    const small = initialView({ width: 200, height: 100 }, { width: 380, height: 700 });
    expect(small.scale).toBe(1);
    expect(small.x).toBeCloseTo(90);
    const wide = initialView({ width: 2400, height: 300 }, { width: 380, height: 700 });
    expect(wide.scale).toBeCloseTo(MIN_TEXT_SCALE);
    expect(wide.x).toBe(24);
    expect(fitView({ width: 2400, height: 300 }, { width: 380, height: 700 }).scale).toBeCloseTo(MIN_ZOOM);
  });

  it("zooms around a point and stays within range", () => {
    const view = zoomAround({ scale: 1, x: 0, y: 0 }, 2, 100, 50);
    expect(view).toEqual({ scale: 2, x: -100, y: -50 });
    expect(clampZoom(100)).toBe(MAX_ZOOM);
    expect(clampZoom(0)).toBe(MIN_ZOOM);
  });
});
