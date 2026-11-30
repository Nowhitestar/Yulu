import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";

const renderDiagram = vi.fn(async (_id: string, source: string) => {
  if (source.includes("broken")) throw new Error("Parse error");
  return { svg: `<svg data-testid="diagram" viewBox="0 0 1600 300" width="100%" style="max-width: 1600px;"><text>${source.length}</text></svg>` };
});
const initialize = vi.fn();
vi.mock("mermaid", () => ({ default: { initialize, render: renderDiagram } }));

import { MarkdownView } from "../../web/src/components/MarkdownView.js";

describe("Mermaid in Markdown", () => {
  it("draws a mermaid block in strict mode and leaves other code alone", async () => {
    const { container } = render(<MarkdownView text={"## Arch\n\n```mermaid\nflowchart LR\n  A --> B\n```\n\n```js\nconst x = 1;\n```"} />);
    await waitFor(() => expect(screen.getByTestId("diagram")).toBeInTheDocument());
    expect(initialize).toHaveBeenCalledWith(expect.objectContaining({ securityLevel: "strict", startOnLoad: false }));
    expect(renderDiagram.mock.calls[0]![1]).toBe("flowchart LR\n  A --> B\n");
    expect(container.querySelector("pre code")?.textContent).toContain("const x = 1;");
  });

  it("shows the source when a diagram does not parse", async () => {
    render(<MarkdownView text={"```mermaid\nbroken diagram\n```"} />);
    await waitFor(() => expect(screen.getByText("broken diagram")).toBeInTheDocument());
    expect(screen.queryByTestId("diagram")).toBeNull();
  });

  it("never shrinks a wide diagram below readable text, and opens it full size on click", async () => {
    render(<MarkdownView text={"```mermaid\nflowchart TD\n  A --> B\n```"} />);
    const drawing = await screen.findByTestId("diagram");
    // jsdom has no layout, so the column reads as 0 wide and the diagram keeps its own width.
    expect(drawing.style.width).toBe("1600px");
    expect(drawing.style.maxWidth).toBe("none");
    expect(drawing.getAttribute("width")).toBeNull();

    const frame = screen.getByRole("button", { name: "放大查看图表" });
    await act(async () => { fireEvent.click(frame); });
    const viewer = screen.getByRole("dialog", { name: "图表" });
    expect(viewer.querySelector(".diagram-viewer-canvas svg")).not.toBeNull();
    expect(screen.getByRole("button", { name: "适应窗口" })).toBeInTheDocument();

    await act(async () => { fireEvent.keyDown(viewer, { key: "Escape" }); });
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () => { fireEvent.keyDown(frame, { key: "Enter" }); });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "返回笔记" })); });
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps the diagram and its viewer when the page re-renders with the same notes", async () => {
    const text = "```mermaid\nflowchart TD\n  Keep --> Steady\n```";
    const { rerender } = render(<div data-tick="0"><MarkdownView text={text} /></div>);
    await screen.findByTestId("diagram");
    const calls = renderDiagram.mock.calls.filter(([, source]) => source.includes("Keep")).length;
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "放大查看图表" })); });
    // The live panel re-renders every second for its clock.
    for (let tick = 1; tick <= 3; tick++) rerender(<div data-tick={String(tick)}><MarkdownView text={text} /></div>);
    expect(screen.getByRole("dialog", { name: "图表" })).toBeInTheDocument();
    expect(renderDiagram.mock.calls.filter(([, source]) => source.includes("Keep")).length).toBe(calls);
  });
});

