import type { ViewUpdate } from "@codemirror/view";
import { expect, it, vi } from "vitest";

it("keeps overlapping gutter rows in place when scrolling down and back in macOS WebKit", async () => {
  vi.stubGlobal("navigator", { platform: "MacIntel", vendor: "Apple Computer, Inc.", userAgent: "Safari" });
  try {
    const { EditorView, lineNumbers } = await import("@codemirror/view");
    const view = new EditorView({ doc: "abc\n".repeat(20), extensions: lineNumbers(), parent: document.body });
    try {
      // jsdom has no layout. Feed the installed gutter plugin overlapping windows of real line blocks.
      type Gutter = { prevViewport: unknown; update(update: ViewUpdate): void };
      const plugins = (view as unknown as { plugins: { value?: Gutter }[] }).plugins;
      const gutter = plugins.find((plugin) => plugin.value?.prevViewport)!.value!;
      const lines = Array.from({ length: 10 }, (_, i) => view.lineBlockAt(view.state.doc.line(i + 1).from));
      const scroll = (first: number) => {
        const blocks = lines.slice(first, first + 5);
        Object.defineProperty(view, "viewport", {
          configurable: true,
          value: { from: blocks[0]!.from, to: blocks[4]!.to },
        });
        Object.defineProperty(view, "viewportLineBlocks", { configurable: true, value: blocks });
        gutter.update({ view, state: view.state, startState: view.state, viewportChanged: true } as ViewUpdate);
        const rows = [...view.dom.querySelectorAll(".cm-lineNumbers .cm-gutterElement")].slice(1);
        expect(rows.map((row) => row.textContent)).toEqual(
          blocks.map((b) => String(view.state.doc.lineAt(b.from).number)),
        );
        return rows;
      };
      const original = scroll(0);
      expect(scroll(2)[0]).toBe(original[2]);
      expect(scroll(0)[2]).toBe(original[2]);
      scroll(5);
    } finally {
      view.destroy();
    }
  } finally {
    vi.unstubAllGlobals();
  }
});
