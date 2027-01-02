import { history, undo } from "@codemirror/commands";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { headerSpaceInspection, loadMissingHeaderSpaces } from "./headerSpace";

const PATH = "/dev/acme-api/README.md";

describe("missing header spaces", () => {
  /** `text` with each warning in «», and `text` after all fixes. */
  const check = async (text: string) => {
    const doc = Text.of(text.split("\n"));
    const problems = (await loadMissingHeaderSpaces())(doc);
    let marked = text;
    for (const { from, to } of problems.toReversed())
      marked = `${marked.slice(0, from)}«${marked.slice(from, to)}»${marked.slice(to)}`;
    const fixed = EditorState.create({ doc })
      .update({ changes: problems.map((p) => p.changes) })
      .newDoc.toString();
    return [marked, fixed];
  };

  it.each([
    ["a heading", "#Title of it", "«#Title» of it", "# Title of it"],
    ["level six", "######Title", "«######Title»", "###### Title"],
    ["punctuation", "#!Title", "«#!Title»", "# !Title"],
    ["other scripts", "##Заголовок\n\n##标题", "«##Заголовок»\n\n«##标题»", "## Заголовок\n\n## 标题"],
    ["an emoji outside the BMP", "#🚀 Start", "«#🚀» Start", "# 🚀 Start"],
    ["an indented one", "  #Title", "  «#Title»", "  # Title"],
    ["a list item", "- #a\n- b", "- «#a»\n- b", "- # a\n- b"],
    ["a numbered item", "1. #a", "1. «#a»", "1. # a"],
    ["a quote", "> #a\n>\n> - #b", "> «#a»\n>\n> - «#b»", "> # a\n>\n> - # b"],
    ["one with text below it", "#Title\ntext", "«#Title»\ntext", "# Title\ntext"],
    [
      "one after front matter",
      "---\ntitle: A\n---\n#Title",
      "---\ntitle: A\n---\n«#Title»",
      "---\ntitle: A\n---\n# Title",
    ],
  ])("finds %s", async (_, text, marked, fixed) => expect(await check(text)).toEqual([marked, fixed]));

  it.each([
    ["a heading", "# Title\n\n#\n\n##\tTitle"],
    ["seven marks", "#######Title"],
    ["an issue number", "#123 fixed\n\n- #42 Add X"],
    ["a keycap emoji", "#️⃣ Channels\n\n#⃣ Channels"],
    ["a word in a sentence", "Text #tag\n#tag"],
    ["an escaped mark", "\\#tag"],
    ["code", "`#a`\n\n```sh\n#a\n```\n\n    #a"],
    ["HTML", "<div>\n#a\n</div>\n\n<!--\n#a\n-->"],
    ["a table", "#a | b\n--- | ---\n#c | d"],
    ["an underlined heading", "#Title\n==="],
    ["a comment in front matter", "---\n#draft: true\n\ntitle: A\n---\n\nText"],
  ])("leaves %s alone", async (_, text) => expect(await check(text)).toEqual([text, text]));
});

describe("in the editor", () => {
  let views: EditorView[] = [];
  const mount = (doc: string, readOnly = false) => {
    const context = { path: PATH, language: "markdown", doc: 1, readOnly, virtual: false, large: false };
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [EditorState.readOnly.of(readOnly), history(), headerSpaceInspection(context as EditorDocContext)],
      }),
    });
    views.push(view);
    return view;
  };
  const reported = () => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));

  afterEach(() => {
    views.forEach((v) => v.destroy());
    views = [];
    useProject.setState({ settings: null });
  });

  it.each(["##Title here", "> 1. ##Title here", "  * ##Title here"])("warns in %j", async (text) => {
    mount(text);
    await reported();
  });

  it("inserts the space in one undo step, and clears the warning", async () => {
    const view = mount("Text\n\n##Title here");
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { severity: "warning", source: "Markdown", range: { start: { line: 2, col: 0 }, end: { line: 2, col: 7 } } },
    ]);
    expect(contributedIntentions(view)).toEqual([]);
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    expect(contributedIntentions(view)).toEqual([]);
    view.dispatch({ selection: { anchor: 10 } });
    const [fix, ...rest] = contributedIntentions(view);
    expect(rest).toEqual([]);
    expect(fix!.label).toBe("Insert space after header marker");
    void fix!.run();
    expect(view.state.doc.toString()).toBe("Text\n\n## Title here");
    expect(view.state.selection.main.head).toBe(11);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
    undo(view);
    expect(view.state.doc.toString()).toBe("Text\n\n##Title here");
  });

  it("offers one fix, for the heading at the caret, when a selection covers several", async () => {
    const view = mount("#One\n\n#Two");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(2));
    view.dispatch({ selection: { anchor: 0, head: view.state.doc.length } });
    const [fix, ...rest] = contributedIntentions(view);
    expect(rest).toEqual([]);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("#One\n\n# Two");
  });

  it("offers no fix in a read-only file, nor for the inspection turned off", async () => {
    const readOnly = mount("#Title", true);
    const view = mount("#Title");
    await vi.waitFor(() => expect(contributedQuickFixes(view, 0, 6)).toHaveLength(1));
    expect(contributedQuickFixes(readOnly, 0, 6)).toEqual([]);
    const off = { "builtin:markdown-header-space": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 0, 6)).toEqual([]);
  });
});
