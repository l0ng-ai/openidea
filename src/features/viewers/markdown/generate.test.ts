import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { markdownGenerateEntries } from "./generate";

const { showHint } = vi.hoisted(() => ({ showHint: vi.fn() }));
vi.mock("@/editor/lsp/hint", () => ({ showHint }));

let view: EditorView;
const open = (doc: string, readOnly = false) => {
  view = new EditorView({ state: EditorState.create({ doc, extensions: EditorState.readOnly.of(readOnly) }) });
  return markdownGenerateEntries(view);
};

afterEach(() => {
  view.destroy();
  showHint.mockClear();
});

describe("Generate in a Markdown file", () => {
  it("inserts a table of contents, then offers to update it", async () => {
    const [entry] = open("# A\n");
    expect(entry!.label).toBe("Table of Contents");
    await entry!.run();
    expect(view.state.doc.toString()).toBe("<!-- TOC -->\n* [A](#a)\n<!-- TOC -->\n# A\n");

    const [update] = markdownGenerateEntries(view);
    expect(update!.label).toBe("Update Table of Contents");
    view.dispatch({ changes: { from: view.state.doc.length, insert: "## B\n" } });
    await update!.run();
    expect(view.state.doc.toString()).toBe("<!-- TOC -->\n* [A](#a)\n  * [B](#b)\n<!-- TOC -->\n# A\n## B\n");
  });

  it("says so when the file has no headings", async () => {
    await open("text")[0]!.run();
    expect(view.state.doc.toString()).toBe("text");
    expect(showHint).toHaveBeenCalledExactlyOnceWith(view, "No headings for a table of contents");
  });

  it("offers nothing in a read-only file", () => {
    expect(open("# A\n", true)).toEqual([]);
  });
});
