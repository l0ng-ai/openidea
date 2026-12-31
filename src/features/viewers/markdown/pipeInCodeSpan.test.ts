import { history, undo } from "@codemirror/commands";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { loadPipesInCodeSpans, pipeInCodeSpanInspection } from "./pipeInCodeSpan";

const PATH = "/dev/acme-api/README.md";
const HEAD = "| a | b |\n|---|---|\n";

describe("pipes in code spans", () => {
  /** `text` with each warning in «», and `text` after all fixes. */
  const check = async (text: string) => {
    const doc = Text.of(text.split("\n"));
    const problems = (await loadPipesInCodeSpans())(doc);
    let marked = text;
    for (const { from, to } of problems.toReversed())
      marked = `${marked.slice(0, from)}«${marked.slice(from, to)}»${marked.slice(to)}`;
    const fixed = EditorState.create({ doc })
      .update({ changes: problems.map((p) => p.changes) })
      .newDoc.toString();
    return [marked, fixed];
  };

  it.each([
    ["a pipe", "| `x|y` | z |", "| «`x|y`» | z |", "| `x\\|y` | z |"],
    ["several in one span", "| `|x||y|` | z |", "| «`|x||y|`» | z |", "| `\\|x\\|\\|y\\|` | z |"],
    ["two spans in a cell", "| `x|y`, `z|w` | |", "| «`x|y`», «`z|w`» | |", "| `x\\|y`, `z\\|w` | |"],
    ["an escaped pipe before it", "| `x\\|y|z` | |", "| «`x\\|y|z`» | |", "| `x\\|y\\|z` | |"],
    ["longer markers", "| ``x`|`y`` | |", "| «``x`|`y``» | |", "| ``x`\\|`y`` | |"],
    ["an escaped backtick before it", "| \\` `x|y` | |", "| \\` «`x|y`» | |", "| \\` `x\\|y` | |"],
    ["a row without outer pipes", "z | `x|y`", "z | «`x|y`»", "z | `x\\|y`"],
    ["text outside the BMP", "| 🚀 `é|日` | |", "| 🚀 «`é|日`» | |", "| 🚀 `é\\|日` | |"],
  ])("finds %s", async (_, row, marked, fixed) =>
    expect(await check(HEAD + row)).toEqual([HEAD + marked, HEAD + fixed]),
  );

  it.each([
    ["a header", "| `x|y` | z |\n|---|---|\n| 1 | 2 |", "| «`x|y`» | z |\n|---|---|\n| 1 | 2 |"],
    ["a quote", "> | `x|y` |\n> |---|\n> | 1 |", "> | «`x|y`» |\n> |---|\n> | 1 |"],
    ["a list item", "- | a |\n  |---|\n  | `x|y` |", "- | a |\n  |---|\n  | «`x|y`» |"],
    ["a header below text", "Text\n| `x|y` |\n|---|\n| 1 |", "Text\n| «`x|y`» |\n|---|\n| 1 |"],
    ["a header in a list item", "1. Text\n\n   | `x|y` |\n   |---|", "1. Text\n\n   | «`x|y`» |\n   |---|"],
    [
      "a table after front matter",
      `---\ntitle: A\n---\n${HEAD}| \`x|y\` | z |`,
      `---\ntitle: A\n---\n${HEAD}| «\`x|y\`» | z |`,
    ],
    ["the last line", "Text\n\n| a |\n|---|\n| 1 |\n| `x|y` |", "Text\n\n| a |\n|---|\n| 1 |\n| «`x|y`» |"],
  ])("finds one in %s", async (_, text, marked) => expect((await check(text))[0]).toBe(marked));

  it.each([
    ["an escaped pipe", `${HEAD}| \`x\\|y\` | z |`],
    ["code in separate cells", `${HEAD}| \`x\` | \`y\` |`],
    ["a lone backtick before code in the next cell", `${HEAD}| the \` key | \`y\` |`],
    ["a lone backtick in each of two cells", `${HEAD}| Cmd+\` | Ctrl+\` |`],
    ["a delimiter row outside the quote of the header", "> | `x|y` |\n|---|\n| 1 |"],
    ["an indented delimiter row", "| `x|y` |\n    |---|\n| 1 |"],
    ["escaped backticks", `${HEAD}| \\\`x | y\\\` |`],
    ["markers of different lengths", `${HEAD}| \`x | y\`\` |`],
    ["code outside a table", "Run `x|y`\n\n- `x|y`"],
    ["a table in a code block", "```md\n| a |\n|---|\n| `x|y` |\n```"],
    ["a table in front matter", "---\nabout: |\n  Text\n\n  | a |\n  |---|\n  | `x|y` |\n---\n\nText"],
    ["a list below a table", `${HEAD}| 1 | 2 |\n- \`x|y\``],
    ["a header that would no longer fit its columns", "| `x|y` |\n|---|---|\n| 1 | 2 |"],
    ["a paragraph above a rule or a heading", "`x|y`\n---\n\n`x|y`\n==="],
  ])("leaves %s alone", async (_, text) => expect(await check(text)).toEqual([text, text]));
});

describe("in the editor", () => {
  let views: EditorView[] = [];
  const mount = (doc: string, readOnly = false) => {
    const context = { path: PATH, language: "markdown", doc: 1, readOnly, virtual: false, large: false };
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          EditorState.readOnly.of(readOnly),
          history(),
          pipeInCodeSpanInspection(context as EditorDocContext),
        ],
      }),
    });
    views.push(view);
    return view;
  };
  const TABLE = `${HEAD}| \`x|y|z\` | w |`;
  const FIXED = `${HEAD}| \`x\\|y\\|z\` | w |`;
  const at = TABLE.indexOf("x|y");

  afterEach(() => {
    views.forEach((v) => v.destroy());
    views = [];
    useProject.setState({ settings: null });
  });

  it("escapes the pipes in one undo step, and clears the warning", async () => {
    const view = mount(TABLE);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
    expect(diagnosticsFor(PATH)).toMatchObject([
      { severity: "warning", source: "Markdown", range: { start: { line: 2, col: 2 }, end: { line: 2, col: 9 } } },
    ]);
    expect(contributedIntentions(view)).toEqual([]);
    view.dispatch({ selection: { anchor: at } });
    const [fix, ...rest] = contributedIntentions(view);
    expect(rest).toEqual([]);
    expect(fix!.label).toBe("Escape '|'");
    void fix!.run();
    expect(view.state.doc.toString()).toBe(FIXED);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
    undo(view);
    expect(view.state.doc.toString()).toBe(TABLE);
  });

  it("finds the rows of a table once its header is fixed", async () => {
    const view = mount("| `x|y` |\n|---|\n| `z|w` |");
    await vi.waitFor(() => expect(contributedQuickFixes(view, 3, 3)).toHaveLength(1));
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    void contributedQuickFixes(view, 3, 3)[0]!.run();
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ range: { start: { line: 2, col: 2 } } }]));
  });

  it("offers no fix in a read-only file, nor for the inspection turned off", async () => {
    const readOnly = mount(TABLE, true);
    const view = mount(TABLE);
    await vi.waitFor(() => expect(contributedQuickFixes(view, at, at)).toHaveLength(1));
    expect(contributedQuickFixes(readOnly, at, at)).toEqual([]);
    const off = { "builtin:markdown-pipe-in-code-span": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, at, at)).toEqual([]);
  });
});
