import { languages } from "@codemirror/language-data";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { YAML_RECURSIVE_ALIAS_INSPECTION as ID, YAML_RECURSIVE_ALIAS_PRODUCER } from "@/platform/inspections";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { recursiveAliasFindings, yamlRecursiveAliasExtension } from "./yamlRecursiveAlias";

const yaml = await languages.find((l) => l.name === "YAML")!.load();

const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [yaml] }));
const check = (source: string) => recursiveAliasFindings(stateOf(source)).map(({ from, to }) => source.slice(from, to));

describe("recursiveAliasFindings", () => {
  it.each([
    ["a flow mapping", "x: &an {y: *an}\n", ["*an"]],
    ["a block mapping", "x: &an\n  y: *an\n", ["*an"]],
    ["an alias after the anchor", "x: &an *an\n", ["*an"]],
    ["a merge key", "x: &a {<<: *a}\n", ["*a"]],
    ["a flow sequence", "x: &a [*a]\n", ["*a"]],
    ["a block sequence", "x: &a\n  - *a\n", ["*a"]],
    ["an anchored tag", "x: &an !!map {y: *an}\n", ["*an"]],
    ["a tag before the anchor", "x: !!map &an {y: *an}\n", ["*an"]],
    ["an alias as a key", "x: &a {*a: 1}\n", ["*a"]],
    ["a colon at the end of an alias name", "x: &a: [*a:]\n", ["*a:"]],
    ["a key with a separate mapping colon", "x: &a: { *a: : 1 }\n", ["*a:"]],
    ["several aliases", "x: &a {y: *a, z: *a}\n", ["*a", "*a"]],
  ])("reports %s", (_name, source, expected) => {
    expect(check(source)).toEqual(expected);
  });

  it.each([
    ["an alias outside the anchored value", "x: &an {y: 1}\nk: *an\n"],
    ["an alias outside a block anchored value", "x: &an\n  y: 1\nk: *an\n"],
    ["an unresolved alias", "k: *missing\n"],
    ["an alias before its anchor", "k: *a\nx: &a {y: 1}\n"],
    ["a distinct name ending in a colon", "x: &a: 1\ny: &a [*a:]\n"],
    ["an anchor with no aliases", "x: &an\ny: 1\n"],
    ["a repeated anchor name without aliases", "x: &a 1\ny: &a 2\n"],
  ])("leaves %s alone", (_name, source) => {
    expect(check(source)).toEqual([]);
  });

  it("resolves aliases within their own document only", () => {
    expect(check("---\nx: &an {y: 1}\n---\nk: *an\n")).toEqual([]);
    expect(check("x: &an {y: 1}\n---\nk: *an\n")).toEqual([]);
    expect(check("---\nx: &an {y: 1}\n---\nk: *an\nw: *an\n")).toEqual([]);
  });

  it("resolves each alias to the last anchor of its name before it", () => {
    expect(check("x: &a {y: *a}\nz: &a 1\n")).toEqual(["*a"]);
    expect(check("x: &a {y: 1}\nz: &a {w: *a}\n")).toEqual(["*a"]);
    expect(check("x: &a 1\nz: &a {w: *a}\n")).toEqual(["*a"]);
    expect(check("x: &a 1\nz: &a 2\nk: *a\n")).toEqual([]);
  });

  it("reports the alias range including '*', in source order", () => {
    const source = "x: &an {y: *an}\nz: &a [*a, *a]\n";
    const found = recursiveAliasFindings(stateOf(source)).map(({ from, to }) => [from, to, source.slice(from, to)]);
    const first = source.indexOf("*an");
    const seq = source.indexOf("[*a");
    expect(found).toEqual([
      [first, first + 3, "*an"],
      [seq + 1, seq + 3, "*a"],
      [seq + 5, seq + 7, "*a"],
    ]);
  });
});

const PATH = "/p/a.yaml";
const DOC = 7;
const CONTEXT: EditorDocContext = {
  doc: DOC,
  path: PATH,
  language: "yaml",
  uiMode: "YAML",
  readOnly: false,
  virtual: false,
};

describe("the inspection in the editor", () => {
  const views: EditorView[] = [];
  const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  const mount = (doc: string) => {
    const view = new EditorView({
      state: completedSyntaxState(
        EditorState.create({
          doc,
          extensions: [yaml, yamlRecursiveAliasExtension(CONTEXT)],
        }),
      ),
    });
    views.push(view);
    return view;
  };

  const setInspections = (overrides: Record<string, unknown>) => {
    const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
  };

  beforeEach(() => {
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    setFileDiagnostics(PATH, YAML_RECURSIVE_ALIAS_PRODUCER, []);
    useProject.setState({ project: null, settings: null });
  });

  it("publishes an error on the alias, with no quick fix", async () => {
    const view = mount("x: &an {y: *an}\n");
    await reported();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 11 }, end: { line: 0, col: 14 } },
        severity: "error",
        message: "Alias can't be recursive",
        source: "YAML",
        code: ID,
      },
    ]);
    expect(contributedQuickFixes(view, 11, 14)).toEqual([]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const view = mount("x: &a {y: *a, z: *a}\n");
    await reported(2);
    view.dispatch({ changes: { from: 10, to: 12, insert: "1" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(1), { timeout: 2000 });
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "x: &a 1\n" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    mount("x: &an {y: *an}\n");
    await wait(400);
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    setInspections({ [ID]: { severity: "warning" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "warning" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("installs for editable YAML documents only", () => {
    const ctx = (patch: Partial<EditorDocContext> = {}): EditorDocContext => ({
      doc: DOC,
      path: PATH,
      language: "yaml",
      uiMode: "YAML",
      readOnly: false,
      virtual: false,
      ...patch,
    });
    expect(yamlRecursiveAliasExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "json" },
      { language: "html" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(yamlRecursiveAliasExtension(ctx(patch))).toEqual([]);
  });
});
