import { history, undo } from "@codemirror/commands";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { outdatedTableInspection } from "./outdatedTable";
import { outdatedTables } from "./tableOfContents";

const PATH = "/dev/acme-api/README.md";
const toc = (...items: string[]) => ["<!-- TOC -->", ...items, "<!-- TOC -->"].join("\n");
const TABLE = toc("* [A](#a)", "  * [B](#b)");
const outdated = (text: string) => outdatedTables(Text.of(text.split("\n"))).length;

describe("outdatedTables", () => {
  it.each([
    ["a table that fits", `${TABLE}\n\n# A\n\n## B`],
    ["one with other bullets and blank lines", `${toc("", "- [A](#a)", "  - [B](#b)", "")}\n\n# A\n\n## B`],
    ["one indented by four spaces", `${toc("- [A](#a)", "    - [B](#b)")}\n\n# A\n\n## B`],
    ["one indented by tabs", `${toc("* [A](#a)", "\t* [B](#b)")}\n\n# A\n\n## B`],
    ["a numbered one", `${toc("1. [A](#a)", "   1. [B](#b)", "2. [C](#c)")}\n\n# A\n\n## B\n\n# C`],
    ["one with spaces at line ends", `${toc("* [A](#a)  ")}\n\n# A`],
    ["one with a wrapped entry", `${toc("* [A long", "  heading](#a-long-heading)")}\n\n# A long heading`],
    ["one with a title", `${toc("**Contents**", "", "* [A](#a)")}\n\n# A`],
    ["one that leaves out a heading with the comment", `${toc("* [A](#a)")}\n\n# A\n\n<!-- omit from toc -->\n## B`],
    ["a file without a table", "# A"],
    ["a file without headings", TABLE],
    ["markers around other text", "<!-- TOC -->\ntext\n<!-- TOC -->\n\n# A"],
    ["a marker without its pair", "<!-- TOC -->\n\n# A"],
    ["a table in a code block", `\`\`\`\n${TABLE}\n\`\`\`\n\n# C`],
  ])("accepts %s", (_, text) => expect(outdated(text)).toBe(0));

  it.each([
    ["a new heading", `${TABLE}\n\n# A\n\n## B\n\n## C`],
    ["a removed heading", `${TABLE}\n\n# A`],
    ["a renamed heading", `${TABLE}\n\n# A\n\n## B2`],
    ["another level", `${TABLE}\n\n# A\n\n# B`],
    ["another order", `${toc("* [B](#b)", "* [A](#a)")}\n\n# A\n\n# B`],
    ["no entries", `${toc()}\n\n# A`],
    ["a heading now left out", `${TABLE}\n\n# A\n\n<!-- omit from toc -->\n## B`],
  ])("reports a table with %s", (_, text) => expect(outdated(text)).toBe(1));

  it("reports only the outdated one of two", () => {
    const [table, ...rest] = outdatedTables(Text.of(`${toc("* [A](#a)")}\n\n${toc()}\n\n# A`.split("\n")));
    expect(rest).toEqual([]);
    expect(table).toMatchObject({ start: 4, end: 5, insert: "* [A](#a)\n" });
  });
});

describe("in the editor", () => {
  let views: EditorView[] = [];
  const mount = (doc: string, { readOnly = false, virtual = false } = {}) => {
    const context = { path: PATH, language: "markdown", doc: 1, readOnly, virtual, large: false } as EditorDocContext;
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [EditorState.readOnly.of(readOnly), history(), outdatedTableInspection(context)],
      }),
    });
    views.push(view);
    return view;
  };
  const reported = () => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
  const cleared = () => vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  const STALE = `# A\n\n${toc("* [Old](#old)")}\n\n## B\n`;
  const labels = (view: EditorView, at: number) => {
    view.dispatch({ selection: { anchor: at } });
    return contributedIntentions(view).map((i) => i.label);
  };

  afterEach(() => {
    views.forEach((v) => v.destroy());
    views = [];
    useProject.setState({ settings: null });
  });

  it("warns on the first marker and updates the table in one undo step", async () => {
    const view = mount(STALE);
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([
      { severity: "warning", source: "Markdown", range: { start: { line: 2, col: 0 }, end: { line: 2, col: 12 } } },
    ]);
    expect(labels(view, 0)).toEqual([]);
    expect(labels(view, STALE.indexOf("## B"))).toEqual([]);
    expect(labels(view, STALE.indexOf("<!--"))).toEqual(["Update Table of Contents"]);
    expect(labels(view, STALE.lastIndexOf("-->") + 3)).toEqual(["Update Table of Contents"]);
    expect(labels(view, STALE.indexOf("Old"))).toEqual(["Update Table of Contents"]);
    void contributedIntentions(view)[0]!.run();
    expect(view.state.doc.toString()).toBe(`# A\n\n${TABLE}\n\n## B\n`);
    await cleared();
    expect(contributedIntentions(view)).toEqual([]);
    undo(view);
    expect(view.state.doc.toString()).toBe(STALE);
    await reported();
  });

  it("is the quick fix of its own warning only, not of a typo in the table", async () => {
    const view = mount(STALE);
    await reported();
    const marker = STALE.indexOf("<!--");
    const old = STALE.indexOf("Old");
    expect(contributedQuickFixes(view, marker, marker + 12)).toHaveLength(1);
    expect(contributedQuickFixes(view, old, old + 3)).toEqual([]);
  });

  it("does not check a long file", async () => {
    mount(STALE + "x".repeat(100_000));
    const short = mount(STALE);
    await vi.waitFor(() => expect(labels(short, STALE.indexOf("Old"))).toHaveLength(1));
    expect(labels(views[0]!, STALE.indexOf("Old"))).toEqual([]);
  });

  it("follows edits, and offers no fix computed for an earlier text", async () => {
    const view = mount(`${TABLE}\n\n# A\n\n## B`);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "2" } });
    await reported();
    const [fix] = contributedQuickFixes(view, 0, 12);
    view.dispatch({ changes: { from: view.state.doc.length, insert: "3" } });
    expect(contributedQuickFixes(view, 0, 12)).toEqual([]);
    const before = view.state.doc.toString();
    void fix!.run();
    expect(view.state.doc.toString()).toBe(before);
  });

  it("clears the warning with the last editor", async () => {
    mount(STALE);
    mount(STALE);
    await reported();
    views.pop()!.destroy();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    views.pop()!.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("reports nothing after the editor closed during the check", async () => {
    mount(STALE).destroy();
    views = [];
    await import("./tableOfContents");
    await Promise.resolve();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("offers no fix in a read-only file, nor for the inspection turned off", async () => {
    const readOnly = mount(STALE, { readOnly: true });
    const view = mount(STALE);
    await reported();
    await vi.waitFor(() => expect(contributedQuickFixes(view, 5, 17)).toHaveLength(1));
    expect(contributedQuickFixes(readOnly, 5, 17)).toEqual([]);
    const off = { "builtin:markdown-outdated-toc": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, 5, 17)).toEqual([]);
  });

  it("leaves a revision shown in a diff alone", () => {
    expect(outdatedTableInspection({ path: PATH, virtual: true } as EditorDocContext)).toEqual([]);
  });
});
