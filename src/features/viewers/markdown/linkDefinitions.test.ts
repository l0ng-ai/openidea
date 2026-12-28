import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { linkDefinitionInspections } from "./linkDefinitionInspections";
import { linkDefinitionProblems } from "./linkDefinitions";

const URL = "https://example.com";
/** The problems of `text` as `kind:label@line`, lines counted from 1. */
const problems = (text: string) => {
  const doc = Text.of(text.split("\n"));
  return linkDefinitionProblems(doc).map(
    ({ kind, from, to }) => `${kind}:${doc.sliceString(from, to)}@${doc.lineAt(from).number}`,
  );
};

describe("unused link definitions", () => {
  it.each([
    ["[text][label]"],
    ["[label][]"],
    ["[label]"],
    ["![alt][label]"],
    ["![label][]"],
    ["![label]"],
    ["[text][LaBeL]"],
    ["[text][ label ]"],
    [`[![label]](${URL})`],
    ["[*styled* `code [x]` text][label]"],
    ["# Heading [label]"],
    ["> - quoted item [label]"],
    ["| a |\n| - |\n| [label] |"],
    ["**[label]**"],
    ["Text[^1]\n\n[^1]: A note\n\n    with [label]"],
    ["[^1]: [label]"],
    ["\\[[label]\\]"],
    ["Paper \\[[text][label]\\]"],
    ["(see \\([label]\\))"],
    ["$HOME/[label]:$PATH"],
  ])("accepts one used by %j", (use) => {
    expect(problems(`${use}\n\n[label]: ${URL}`)).toEqual([]);
    expect(problems(`[label]: ${URL}\n\n${use}`)).toEqual([]);
  });

  it.each([
    ["label"],
    ["`[label]`"],
    [`[label](${URL})`],
    [`![label](${URL}/a.png)`],
    ["<!-- [label] -->"],
    ["\\[label]"],
    [`[label][other]\n\n[other]: ${URL}`],
    ["```md\n[label]\n```"],
    ["    [label]"],
    [`[used]\n\n[used]: ${URL} "[label]"`],
    [`${URL}/[label]`],
  ])("reports one beside %j", (text) => {
    expect(problems(`[label]: ${URL}\n\n${text}`)).toEqual(["unused:label@1"]);
  });

  it("reads labels with spaces, escaped brackets and line breaks", () => {
    expect(problems(`[a][link\nlabel] [b][x\\[1\\]]\n\n[link  label]: ${URL}\n[x\\[1\\]]: ${URL}`)).toEqual([]);
    expect(problems(`[a][\\[]\n\n[\\[]: ${URL}`)).toEqual([]);
  });

  it("finds definitions in lists and quotes, and places them after front matter", () => {
    expect(problems(`---\ntitle: a\n---\n\n> [quoted]: ${URL}\n\n- item\n\n  [nested]: ${URL}`)).toEqual([
      "unused:quoted@5",
      "unused:nested@9",
    ]);
  });

  it.each([
    ["a footnote", "[^note]: text"],
    ["comments", "[//]: # (One)\n[//]: # (Two)\n[comment]: <> (Three)"],
    ["an incomplete definition", "[label]:\n\n[label"],
    ["one in a code block", `\`\`\`\n[label]: ${URL}\n\`\`\``],
    ["one in an HTML comment", `<!--\n[label]: ${URL}\n-->`],
    ["one in front matter", `---\ntags:\n  [label]: ${URL}\n---`],
    // The preview shows these lines as text.
    ["one with a no-break space before its address", `[label]\n\n[label]:\u00a0${URL}\n[other]: ${URL}`],
    ["such a line after a definition", `[label]\n\n[label]: ${URL}\n\n[label]:\u00a0${URL}`],
    ["such a line before a definition", `[label]\n\n[label]:\u00a0${URL}\n\n[label]: ${URL}`],
    ["an empty file", ""],
  ])("ignores %s", (_, text) => expect(problems(text)).toEqual([]));

  it("stays fast on an embedded image inside a reference link", () => {
    const image = `![a](data:image/png;base64,${"A".repeat(90_000)})`;
    const started = performance.now();
    expect(problems(`[${image}][label]\n\n[label]: ${URL}`)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(2000);
  });
});

describe("duplicate link definitions", () => {
  it("reports every later one, whatever its address, case and spacing", () => {
    const text = `[link label]\n\n[link label]: ${URL}\n\n# Next\n\n[LINK  label]: ${URL}/b\n> [link label]: ${URL}`;
    expect(problems(text)).toEqual(["duplicate:LINK  label@7", "duplicate:link label@8"]);
  });

  it("reports the first one as unused when nothing refers to the label", () => {
    expect(problems(`[a]: ${URL}\n[A]: ${URL}`)).toEqual(["unused:a@1", "duplicate:A@2"]);
  });

  it("accepts different labels with one address", () => {
    expect(problems(`[a] [b]\n\n[a]: ${URL}\n[b]: ${URL}`)).toEqual([]);
  });
});

describe("in the editor", () => {
  const PATH = "/dev/acme-api/README.md";
  const views: EditorView[] = [];
  const mount = (doc: string) => {
    const context = { path: PATH, language: "markdown", doc: 1, virtual: false } as EditorDocContext;
    const view = new EditorView({ state: EditorState.create({ doc, extensions: linkDefinitionInspections(context) }) });
    views.push(view);
    return view;
  };
  const reported = (expected: object[]) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject(expected));

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    useProject.setState({ settings: null });
  });

  it("marks the labels, follows edits and clears with the last editor", async () => {
    const view = mount(`[a]: ${URL}\n[a]: ${URL}\n`);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(2));
    expect(diagnosticsFor(PATH)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message: "Unused link definition",
          severity: "warning",
          unnecessary: true,
          range: { start: { line: 0, col: 1 }, end: { line: 0, col: 2 } },
        }),
        expect.objectContaining({
          message: "Duplicate link definition",
          severity: "warning",
          unnecessary: false,
          range: { start: { line: 1, col: 1 }, end: { line: 1, col: 2 } },
        }),
      ]),
    );
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\n[a]" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
    await reported([{ message: "Duplicate link definition" }]);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "text" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
    view.dispatch({ changes: { from: 0, to: 4, insert: `[b]: ${URL}` } });
    await reported([{ message: "Unused link definition" }]);
    views.pop()!.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("turns off each inspection by itself", async () => {
    mount(`[a]: ${URL}\n[a]: ${URL}\n`);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(2));
    const off = { "builtin:markdown-unused-link-definition": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Duplicate link definition" }]);
  });

  it("does not check a long file, nor a revision shown in a diff", async () => {
    const long = mount(`[a]: ${URL}\n\n${"x ".repeat(50_000)}`);
    await import("./linkDefinitions");
    await Promise.resolve();
    expect(diagnosticsFor(PATH)).toEqual([]);
    long.dispatch({ changes: { from: 100, to: long.state.doc.length } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1));
    expect(linkDefinitionInspections({ path: PATH, virtual: true } as EditorDocContext)).toEqual([]);
  });
});
