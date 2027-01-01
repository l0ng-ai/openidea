import { history, undo } from "@codemirror/commands";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it } from "vitest";
import { markdownSupport } from "@/editor/core/cm/markdown";
import { omitHeadingIntentions } from "./omitHeading";

let view: EditorView | null = null;
afterEach(() => {
  view?.destroy();
  view = null;
});

const offered = () => omitHeadingIntentions(view!, new AbortController().signal);

/** The intentions offered in `text` with the caret at `|`. */
function open(text: string, extensions: Extension = []) {
  view?.destroy();
  view = new EditorView({
    state: EditorState.create({
      doc: text.replace("|", ""),
      selection: { anchor: text.indexOf("|") },
      extensions: [markdownSupport(() => null), history(), extensions],
    }),
  });
  return offered();
}

/** `text` after the intention, with the caret at `|`. */
async function omit(text: string): Promise<string> {
  const [intention] = await open(text);
  expect(intention!.label).toBe("Omit heading from table of contents");
  void intention!.run();
  const { doc, selection } = view!.state;
  return `${doc.sliceString(0, selection.main.head)}|${doc.sliceString(selection.main.head)}`;
}

describe("Omit heading from table of contents", () => {
  it.each([
    ["a heading", "# A\n\n## B|c\n", "# A\n\n<!-- omit from toc -->\n## B|c\n"],
    ["a heading below a paragraph", "text\n# A|", "text\n<!-- omit from toc -->\n# A|"],
    ["a heading below a list", "- item\n# A|", "- item\n<!-- omit from toc -->\n# A|"],
    ["an underlined heading, from its underline", "A\nb\n==|=\n", "<!-- omit from toc -->\nA\nb\n==|=\n"],
    ["an indented heading, from its indentation", "x\n\n | # A", "x\n\n<!-- omit from toc -->\n | # A"],
    ["a heading below front matter", "---\na: b\n---\n# A|", "---\na: b\n---\n<!-- omit from toc -->\n# A|"],
    ["a heading below another comment", "<!-- x -->\n# A|", "<!-- x -->\n<!-- omit from toc -->\n# A|"],
    ["a heading between rules", "---\n\n# A|\n\n---", "---\n\n<!-- omit from toc -->\n# A|\n\n---"],
  ])("marks %s", async (_, before, after) => {
    expect(await omit(before)).toBe(after);
    expect(await offered()).toEqual([]);
    undo(view!);
    expect(view!.state.doc.toString()).toBe(before.replace("|", ""));
  });

  it("keeps a caret at the start of the heading there", async () => {
    expect(await omit("x\n\n|# A")).toBe("x\n\n<!-- omit from toc -->\n|# A");
  });

  it.each([
    ["text", "# A\n\nte|xt"],
    ["a blank line", "# A\n|\n# B"],
    ["a heading marked above", "<!-- omit from toc -->\n# A|"],
    ["a heading marked above a blank line", "<!-- omit from toc -->\n\n# A|"],
    ["a heading marked at its end", "# A| <!-- omit in toc -->"],
    ["a heading in a quote", "> # A|"],
    ["a heading in a list", "- # A|"],
    ["front matter", "---\ntitle|: x\n---\n# A"],
    ["a heading marked below other HTML", "</p>\n<!-- omit from toc -->\n\n# A|"],
    ["a code block", "```sh\n# A|\n```"],
  ])("is not offered on %s", async (_, text) => {
    expect(await open(text)).toEqual([]);
  });

  it("is not offered in a read-only file", async () => {
    expect(await open("# A|", EditorState.readOnly.of(true))).toEqual([]);
  });

  it("leaves a formula alone", async () => {
    expect(await omit("$$\n# x|\n$$")).toBe("$$\n# x|\n$$");
  });

  it("does nothing once the document has changed", async () => {
    const [intention] = await open("# A|");
    view!.dispatch({ changes: { from: 0, insert: "text\n" } });
    void intention!.run();
    expect(view!.state.doc.toString()).toBe("text\n# A");
  });
});
