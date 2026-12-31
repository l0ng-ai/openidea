import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Diagnostic } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { diagnosticsFor, installDiagnosticsEvents } from "@/editor/lsp/diagnostics";
import { emitLocalIdeEvent, type Settings } from "@/platform/ipc";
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

describe("unresolved link labels", () => {
  it.each([
    ["[text][label]", "label@1"],
    ["![alt][label]", "label@1"],
    ["![label][]", "label@1"],
    ["![label]", "label@1"],
    ["![label] [other]", "label@1"],
    ["[text][ label ]", " label @1"],
    [`[![label]](${URL})`, "label@1"],
    [`[![label][]](${URL})`, "label@1"],
    [`[![alt][label]][outer]\n\n[outer]: ${URL}`, "label@1"],
    ["[*styled* `code [x]` text][label]", "label@1"],
    ["# Heading [text][label]", "label@1"],
    ["> - item\n>   [text][label]", "label@2"],
    ["| a |\n| - |\n| [text][label] |", "label@3"],
    ["---\ntitle: a\n---\n\n[text][label]", "label@5"],
    [`[foobar] [text][foo bar]\n\n[foobar]: ${URL}`, "foo bar@1"],
    ["[text][x\\[1\\]]", "x\\[1\\]@1"],
    // The preview shows these definitions as text.
    ["[text][label]\n\n[label]:", "label@1"],
    [`[text][label]\n\n\`\`\`\n[label]: ${URL}\n\`\`\``, "label@1"],
    [`[text][label]\n\nText\n[label]: ${URL}`, "label@1"],
  ])("reports the one in %j", (text, label) => expect(problems(text)).toEqual([`unresolved:${label}`]));

  it("reports every use, and only the labels without a definition", () => {
    const text = `[a][one] [b][two]\n\n[c][one] [d][ONE]\n\n[two]: ${URL}`;
    expect(problems(text)).toEqual(["unresolved:one@1", "unresolved:one@3", "unresolved:ONE@3"]);
  });

  it.each([
    ["[label]"],
    ["[label][]"],
    ["## [2.7.18] - 2026-11-04"],
    ["- [ ] T030 [P] [US3] Implement"],
    ["[text] [label]"],
    [`[text](${URL})`],
    [`![alt [text]](${URL}/a.png)`],
    [`![alt [text][label]](${URL}/a.png)`],
    ["Text[^1] and [text][^1]\n\n[^1]: A note"],
    ["![[embedded.png]]"],
    ["[text][ ]"],
    [`[text][LaBeL]\n\n[label]: ${URL}`],
    [`[text][ foo\nbar ]\n\n[Foo  bar]: ${URL}`],
    [`[text][label]\n\n> [label]: ${URL}`],
    [`> [text][foo\n> bar] ![foo\n> bar]\n\n[foo bar]: ${URL}`],
    [`| a |\n| - |\n| [text][a\\|b] |\n\n[a|b]: ${URL}`],
    // Text before a link.
    [`[note][label](${URL})`],
    [`[note][text][label]\n\n[label]: ${URL}`],
    ["`[text][label]`"],
    ["```\n[text][label]\n```"],
    ["    [text][label]"],
    ["<!-- [text][label] -->"],
    ["<div>\n[text][label]\n</div>"],
    ["\\[text][label]"],
    ["$M[i][j]$"],
    ["$$\nM[i][j]\n$$"],
    ["---\ntags: [a][b]\n---"],
  ])("accepts %j", (text) => expect(problems(text)).toEqual([]));

  it("reports an image and the link around it", () => {
    expect(problems("[![alt][image]][page] [a][b]")).toEqual([
      "unresolved:image@1",
      "unresolved:page@1",
      "unresolved:b@1",
    ]);
  });

  it("tells math from a link with the same label", () => {
    expect(problems("$M[i][1]$ and [1]")).toEqual([]);
    expect(problems("$M[i][j]$\n\n[text][j]")).toEqual(["unresolved:j@3"]);
  });

  it("stays fast on a long paragraph of brackets", () => {
    const started = performance.now();
    expect(problems("a[1][2] = b[3][4]; ".repeat(5000))).toEqual([]);
    expect(problems(`${"![".repeat(45_000)}x][label]`)).toEqual([]);
    expect(problems(`# ${"a[1][2] ".repeat(10_000)}`)).toEqual([]);
    expect(problems(`| a |\n| - |\n| ${"a[1][2] ".repeat(10_000)} |`)).toEqual([]);
    expect(performance.now() - started).toBeLessThan(5000);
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

  it("names an unresolved label until its definition is there", async () => {
    const view = mount("[text][label]\n");
    await reported([
      {
        message: "Cannot resolve link label 'label'",
        severity: "warning",
        range: { start: { line: 0, col: 7 }, end: { line: 0, col: 12 } },
      },
    ]);
    view.dispatch({ changes: { from: view.state.doc.length, insert: `\n[label]: ${URL}` } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]));
  });

  it("leaves a link to Marksman when that reports it", async () => {
    const stop = installDiagnosticsEvents();
    const publish = (items: Diagnostic[]) =>
      emitLocalIdeEvent({ type: "diagnostics", path: PATH, source: "marksman", items });
    mount("[![image][other]][label]\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(2));
    const broken: Diagnostic = {
      range: { start: { line: 0, col: 0 }, end: { line: 0, col: 24 } },
      severity: "warning",
      message: "Link to non-existent link definition with the label 'label'",
      source: "Marksman",
      code: "2",
    };
    publish([broken]);
    await vi.waitFor(() =>
      expect(
        diagnosticsFor(PATH)
          .map((d) => d.message)
          .sort(),
      ).toEqual(["Cannot resolve link label 'other'", broken.message]),
    );
    const off = { "lsp:marksman:2": { enabled: false } };
    const inspections = { profile: "default", default: off, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    expect(diagnosticsFor(PATH).map((d) => d.message)).toEqual([
      "Cannot resolve link label 'other'",
      "Cannot resolve link label 'label'",
    ]);
    useProject.setState({ settings: null });
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    publish([]);
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(2));
    stop();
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
