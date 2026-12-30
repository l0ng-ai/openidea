import { languages } from "@codemirror/language-data";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import type { ProjectInfo, Settings } from "@/bindings";
import { jsonSchemaMappingsCover } from "@/platform/jsonSchemaGlob";
import { YAML_INCOMPATIBLE_TYPES_INSPECTION as ID, YAML_INCOMPATIBLE_TYPES_PRODUCER } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import {
  estimateYamlScalarType,
  yamlIncompatibleTypesExtension,
  yamlIncompatibleTypesFindings,
  type YamlQuoteEdit,
} from "./yamlIncompatibleTypes";

const mocks = vi.hoisted(() => ({
  schemas: vi.fn<(doc: number) => Promise<string[]>>(),
}));
vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    call: (result: unknown) => result,
    commands: { ...actual.commands, lspDocumentSchemas: (doc: number) => mocks.schemas(doc) },
  };
});

const yaml = await languages.find((language) => language.name === "YAML")!.load();
const stateOf = (source: string) => completedSyntaxState(EditorState.create({ doc: source, extensions: [yaml] }));
const findingsOf = (source: string) => yamlIncompatibleTypesFindings(stateOf(source));
const check = (source: string) => findingsOf(source).map(({ from, to }) => source.slice(from, to));

function apply(source: string, edits: readonly YamlQuoteEdit[]): string {
  let out = source;
  for (const edit of [...edits].sort((a, b) => b.from - a.from || b.to - a.to)) {
    out = out.slice(0, edit.from) + edit.insert + out.slice(edit.to);
  }
  return out;
}

describe("estimateYamlScalarType", () => {
  it.each([
    "true",
    "TRUE",
    "True",
    "false",
    "FALSE",
    "False",
    "on",
    "ON",
    "On",
    "off",
    "OFF",
    "Off",
    "yes",
    "YES",
    "Yes",
    "no",
    "NO",
    "No",
  ])("estimates %s as a boolean", (text) => {
    expect(estimateYamlScalarType(text)).toBe("boolean");
  });

  it.each([
    "0",
    "-0",
    "1",
    "234",
    "-1",
    "0b101",
    "0b1_0",
    "-0b11",
    "0123",
    "-0123",
    "0x1",
    "-0x1",
    "0xDEAD_BEEF",
    "1,234",
    "-1,234",
    "3:25:45",
    "-3:25:45",
    "1_000",
    "1.0",
    "3E12",
    ".5",
    "5.",
    "1e3",
    "-1.2e-3",
    "08",
    "1f",
    "1D",
    "NaN",
    "Infinity",
    "-Infinity",
    "0x1p2",
    "0x1.8p1",
  ])("estimates %s as a number", (text) => {
    expect(estimateYamlScalarType(text)).toBe("number");
  });

  it.each([
    "",
    "hello",
    "tRuE",
    "oN",
    "yes please",
    " 1",
    "1 ",
    " null",
    "null",
    "~",
    "0b2",
    "0x",
    "0o7",
    "3:60",
    "0:30",
    "1, 234",
    "1.2.3",
    "1e",
    "1_000.0",
    "nan",
    "inf",
    "1.0.0",
    "1 2",
  ])("estimates %s as a string", (text) => {
    expect(estimateYamlScalarType(text)).toBe("string");
  });

  it("treats quoted scalars as strings regardless of text or tag", () => {
    expect(estimateYamlScalarType("1", { quoted: true })).toBe("string");
    expect(estimateYamlScalarType("true", { quoted: true })).toBe("string");
    expect(estimateYamlScalarType("1", { quoted: true, tag: "!!int" })).toBe("string");
    expect(estimateYamlScalarType("hello", { quoted: true, tag: "!!bool" })).toBe("string");
  });

  it("respects explicit tags", () => {
    expect(estimateYamlScalarType("hello", { tag: "!!int" })).toBe("number");
    expect(estimateYamlScalarType("hello", { tag: "!!float" })).toBe("number");
    expect(estimateYamlScalarType("hello", { tag: "!!double" })).toBe("number");
    expect(estimateYamlScalarType("hello", { tag: "!!number" })).toBe("number");
    expect(estimateYamlScalarType("1", { tag: "!!str" })).toBe("string");
    expect(estimateYamlScalarType("true", { tag: "!!str" })).toBe("string");
    expect(estimateYamlScalarType("true", { tag: "!!bool" })).toBe("boolean");
    expect(estimateYamlScalarType("TRUE", { tag: "!custom_bool" })).toBe("boolean");
    expect(estimateYamlScalarType("hello", { tag: "!!bool" })).toBe("string");
    expect(estimateYamlScalarType("1", { tag: "!custom" })).toBe("string");
  });
});

describe("yamlIncompatibleTypesFindings", () => {
  it("reports a number among strings in a block sequence", () => {
    const source = "items:\n  - abc\n  - sde3\n  - ye2s\n  - 1\n  - '2'\n";
    expect(check(source)).toEqual(["1"]);
    expect(findingsOf(source)[0]).toMatchObject({ actual: "number", popular: "string" });
  });

  it("reports a boolean among numbers", () => {
    const source = "- abc: 1.0\n- abc: 3E12\n- abc: no\n- abc: 3\n";
    expect(check(source)).toEqual(["no"]);
    expect(findingsOf(source)[0]).toMatchObject({ actual: "boolean", popular: "number" });
  });

  it("compares structural siblings only at the same key path", () => {
    const source = [
      "- abc: 1",
      "  inner:",
      '    inner2: "value"',
      "- abc: 3",
      "  inner:",
      '    inner2: "value"',
      "- abc: no",
      "  inner:",
      '    inner2: "value"',
      "- abc: 3",
      "  inner:",
      "    inner2: false",
      "",
    ].join("\n");
    const findings = findingsOf(source);
    expect(findings.map(({ from, to }) => source.slice(from, to))).toEqual(["no", "false"]);
    expect(findings.map(({ actual, popular }) => [actual, popular])).toEqual([
      ["boolean", "number"],
      ["boolean", "string"],
    ]);
  });

  it("keeps different keys and nested paths apart", () => {
    const source = "- a: 1\n  b: x\n- a: y\n  b: 2\n";
    expect(check(source)).toEqual(["y", "2"]);
    expect(findingsOf(source).map(({ actual, popular }) => [actual, popular])).toEqual([
      ["string", "number"],
      ["number", "string"],
    ]);
  });

  it("reports mapping values inside sequences, grouped by keys", () => {
    const source = [
      "items:",
      "  - key: 'string'",
      '    value: "string"',
      '  - key: "string"',
      "    value: string stirng",
      "  - key: also a string",
      "    value: 'yet another'",
      "  - key: 1",
      "    value: !!str true",
      "",
    ].join("\n");
    expect(check(source)).toEqual(["1"]);
    expect(findingsOf(source)[0]).toMatchObject({ actual: "number", popular: "string" });
  });

  it("reports values by their explicit tags and covers the tag in the warning range", () => {
    const source = [
      "- items:",
      "    - key: 'string'",
      "      value: !!int 1",
      '    - key: "string"',
      "      value: !!float 2",
      "    - key: also a string",
      "      value: !!int 3",
      "    - key: 1",
      "      value: !!str 1",
      "",
    ].join("\n");
    const findings = findingsOf(source);
    expect(findings.map(({ from, to }) => source.slice(from, to))).toEqual(["1", "!!str 1"]);
    expect(findings.map(({ actual, popular }) => [actual, popular])).toEqual([
      ["number", "string"],
      ["string", "number"],
    ]);
  });

  it("treats an explicit integer tag as forcing a number", () => {
    const source = "- a: hello\n- a: world\n- a: foo\n- a: !!int hello\n";
    const findings = findingsOf(source);
    expect(findings.map(({ from, to }) => source.slice(from, to))).toEqual(["!!int hello"]);
    expect(findings[0]).toMatchObject({ actual: "number", popular: "string" });
    const tagStart = source.indexOf("!!int hello");
    const helloStart = source.indexOf("hello", source.indexOf("!!int"));
    expect(findings[0]!.fix).toEqual({
      from: helloStart,
      to: tagStart + "!!int hello".length,
      insert: '"hello"',
    });
  });

  it("accepts all non-decimal integers and explicit int tags without warnings", () => {
    const source = [
      "- a: 0",
      "- a: -0",
      "- a: 1,234",
      "- a: -1,234",
      "- a: 3:25:45",
      "- a: -3:25:45",
      "- a: 0123",
      "- a: -0123",
      "- a: 0x1",
      "- a: -0x1",
      "- a: !!int 0",
      "- a: !!int -0",
      "- a: !!int 1,234",
      "- a: !!int -1,234",
      "- a: !!int 3:25:45",
      "- a: !!int -3:25:45",
      "- a: !!int 0123",
      "- a: !!int -0123",
      "- a: !!int 0x1",
      "- a: !!int -0x1",
      "",
    ].join("\n");
    expect(check(source)).toEqual([]);
  });

  it("never reports scalars outside a sequence", () => {
    expect(check("a: 1\nb: hello\n")).toEqual([]);
    expect(check("items: {a: 1, b: hello}\n")).toEqual([]);
    expect(check("items:\n  a: 1\n  b: hello\n")).toEqual([]);
  });

  it("does not report mapping keys, including quoted keys that decode to the same path", () => {
    expect(check("items:\n  - 1: one\n  - '1': one\n")).toEqual([]);
    expect(check("items:\n  - key: one\n  - key: two\n")).toEqual([]);
  });

  it("compares single-quoted keys using their decoded apostrophes", () => {
    expect(check("- user's id: alpha\n- 'user''s id': 1\n")).toEqual(["1"]);
    expect(check("- 'user''s id': alpha\n- \"user's id\": 1\n")).toEqual(["1"]);
  });

  it("keeps two literal apostrophes distinct from one escaped apostrophe", () => {
    expect(check("- user''s id: alpha\n- 'user''s id': 1\n")).toEqual([]);
    expect(check("- \"user''s id\": alpha\n- 'user''s id': 1\n")).toEqual([]);
  });

  it("compares double-quoted keys by their decoded value and quotes only the mismatched scalar", () => {
    const source = '- name: first\n- "na\\u006de": 42\n- "n\\x61me": last\n';
    expect(check(source)).toEqual(["42"]);
    expect(apply(source, [findingsOf(source)[0]!.fix!])).toBe(source.replace("42", '"42"'));
    expect(check(String.raw`[{'a"b': first}, {"a\"b": 1}]`)).toEqual(["1"]);
    expect(check(String.raw`[{🚀: first}, {"\U0001F680": 2}]`)).toEqual(["2"]);
    expect(check(String.raw`[{name: first}, {"n\x61me": 3}]`)).toEqual(["3"]);
  });

  it("distinguishes double-quoted escapes from literal backslashes", () => {
    expect(check(String.raw`[{'one\ntwo': first}, {"one\ntwo": 1}]`)).toEqual([]);
    expect(check(String.raw`[{'one\ntwo': first}, {"one\\ntwo": 1}]`)).toEqual(["1"]);
    expect(check(String.raw`[{name: first}, {"\UFFFFFFFF": 1}]`)).toEqual([]);
  });

  it("breaks ties by the first sibling's type", () => {
    expect(check("items:\n  - first\n  - 1\n")).toEqual(["1"]);
    expect(findingsOf("items:\n  - first\n  - 1\n")[0]).toMatchObject({ actual: "number", popular: "string" });
    expect(check("items:\n  - 1\n  - first\n")).toEqual(["first"]);
    expect(findingsOf("items:\n  - 1\n  - first\n")[0]).toMatchObject({ actual: "string", popular: "number" });
  });

  it("compares flow sequences and mappings inside flow sequences", () => {
    expect(check("items: [abc, sde3, 1]\n")).toEqual(["1"]);
    expect(check("items: [{a: x}, {a: 1}]\n")).toEqual(["1"]);
    expect(check("items: [a: x, a: 1]\n")).toEqual(["1"]);
  });

  it("keeps separate sequences and documents apart", () => {
    expect(check("items:\n  - - 1\n  - - x\n")).toEqual([]);
    expect(check("- 1\n---\n- a\n- 2\n")).toEqual(["2"]);
  });

  it("skips aliases and block scalars", () => {
    expect(check("base: &a 1\nitems:\n  - 1\n  - 2\n  - *a\n")).toEqual([]);
    expect(check("items:\n  - x\n  - y\n  - *a\n")).toEqual([]);
    expect(check("items:\n  - 1\n  - 2\n  - |\n    block text\n")).toEqual([]);
  });

  it("reports multiple mismatching siblings in source order", () => {
    const source = "- a: x\n- a: abc\n- a: 1\n- a: true\n";
    const findings = findingsOf(source);
    expect(findings.map(({ from, to }) => source.slice(from, to))).toEqual(["1", "true"]);
    expect(findings.map(({ actual, popular }) => [actual, popular])).toEqual([
      ["number", "string"],
      ["boolean", "string"],
    ]);
  });

  it("reports nothing for a group of one scalar", () => {
    expect(check("items:\n  - 1\n")).toEqual([]);
    expect(check("items:\n  - true\n")).toEqual([]);
  });
});

describe("quote fixes", () => {
  it("wraps the scalar and all unquoted siblings with double quotes by default", () => {
    const source = "prop:\n  - abc\n  - cde\n  - fgh\n  - 1\n";
    const [finding] = findingsOf(source);
    expect(finding).toBeDefined();
    expect(finding!.fix).toEqual({ from: source.indexOf("1"), to: source.indexOf("1") + 1, insert: '"1"' });
    expect(apply(source, finding!.fixAll!)).toBe('prop:\n  - "abc"\n  - "cde"\n  - "fgh"\n  - "1"\n');
  });

  it("uses the first quoted sibling's quote style", () => {
    const single = "items:\n  - 'z'\n  - abc\n  - 1\n";
    const singleFinding = findingsOf(single)[0]!;
    expect(singleFinding.fix?.insert).toBe("'1'");
    expect(apply(single, singleFinding.fixAll!)).toBe("items:\n  - 'z'\n  - 'abc'\n  - '1'\n");

    const mixed = "items:\n  - 'first'\n  - \"second\"\n  - c\n  - 1\n";
    const mixedFinding = findingsOf(mixed)[0]!;
    expect(mixedFinding.fix?.insert).toBe("'1'");
    expect(apply(mixed, mixedFinding.fixAll!)).toBe("items:\n  - 'first'\n  - \"second\"\n  - 'c'\n  - '1'\n");
  });

  it("offers only Wrap with quotes when every other sibling is quoted", () => {
    const source = 'items:\n  - "value"\n  - "other"\n  - false\n';
    const finding = findingsOf(source)[0]!;
    expect(finding).toMatchObject({ actual: "boolean", popular: "string" });
    expect(finding.fix?.insert).toBe('"false"');
    expect(finding.fixAll).toBeNull();
    expect(apply(source, [finding.fix!])).toBe('items:\n  - "value"\n  - "other"\n  - "false"\n');
  });

  it("does not offer fixes when the popular type is not string", () => {
    const source = "items:\n  - 1\n  - 2\n  - hello\n";
    const finding = findingsOf(source)[0]!;
    expect(finding).toMatchObject({ actual: "string", popular: "number" });
    expect(finding.fix).toBeNull();
    expect(finding.fixAll).toBeNull();
  });

  it("escapes quotes and backslashes in wrapped siblings", () => {
    const source = 'items:\n  - "start"\n  - a"b\n  - c\\d\n  - 1\n';
    const finding = findingsOf(source)[0]!;
    expect(apply(source, finding.fixAll!)).toBe('items:\n  - "start"\n  - "a\\"b"\n  - "c\\\\d"\n  - "1"\n');
    expect(findingsOf(apply(source, finding.fixAll!))).toEqual([]);
  });

  it("escapes single quotes by doubling them", () => {
    const source = "items:\n  - 'start'\n  - a'b\n  - 1\n";
    const finding = findingsOf(source)[0]!;
    expect(apply(source, finding.fixAll!)).toBe("items:\n  - 'start'\n  - 'a''b'\n  - '1'\n");
  });

  it("wraps the scalar part of a tagged value without changing the tag", () => {
    const source = "items:\n  - hello\n  - world\n  - !!int hello\n";
    const finding = findingsOf(source)[0]!;
    expect(apply(source, [finding.fix!])).toBe('items:\n  - hello\n  - world\n  - !!int "hello"\n');
  });

  it("wraps every unquoted scalar in the sequence with quotes from the first quoted sibling", () => {
    const source = "items:\n  - 'abc'\n  - 'no'\n";
    expect(findingsOf(source)).toEqual([]);
    const mismatch = "items:\n  - 'abc'\n  - 'no'\n  - 1\n  - sde3\n";
    const finding = findingsOf(mismatch)[0]!;
    expect(apply(mismatch, finding.fixAll!)).toBe("items:\n  - 'abc'\n  - 'no'\n  - '1'\n  - 'sde3'\n");
  });
});

describe("JSON Schema mappings", () => {
  it("matches project globs and exclusions", () => {
    const mappings = [{ schema: "schema.json", files: ["**/*.yaml", "!vendor/*.yaml"] }];
    expect(jsonSchemaMappingsCover(mappings, "a.yaml")).toBe(true);
    expect(jsonSchemaMappingsCover(mappings, "dir/a.yaml")).toBe(true);
    expect(jsonSchemaMappingsCover(mappings, "vendor/a.yaml")).toBe(false);
    expect(jsonSchemaMappingsCover([{ schema: "", files: ["*.yaml"] }], "a.yaml")).toBe(false);
    expect(jsonSchemaMappingsCover([{ schema: "schema.json", files: ["schema.json"] }], "schema.json")).toBe(false);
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

  const mount = (doc: string, extra: Extension[] = [], context: EditorDocContext = CONTEXT) => {
    const view = new EditorView({
      state: completedSyntaxState(
        EditorState.create({
          doc,
          extensions: [yaml, yamlIncompatibleTypesExtension(context), ...extra],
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
    mocks.schemas.mockReset().mockResolvedValue([]);
    useProject.setState({ project: null, settings: null });
  });

  afterEach(() => {
    for (const view of views.splice(0)) view.destroy();
    setFileDiagnostics(PATH, YAML_INCOMPATIBLE_TYPES_PRODUCER, []);
    useProject.setState({ project: null, settings: null });
    mocks.schemas.mockReset();
  });

  it("publishes a warning with the message, range, severity and code", async () => {
    mount("items:\n  - abc\n  - 1\n");
    await reported();
    expect(mocks.schemas).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 2, col: 4 }, end: { line: 2, col: 5 } },
        severity: "warning",
        message: "The type of value is 'number' while other values use type 'string'",
        source: "YAML",
        code: ID,
      },
    ]);
  });

  it("includes an explicit tag in the reported range", async () => {
    mount("items:\n  - 1\n  - 2\n  - !!str 1\n");
    await reported();
    expect(diagnosticsFor(PATH)[0]?.range).toEqual({ start: { line: 3, col: 4 }, end: { line: 3, col: 11 } });
    expect(diagnosticsFor(PATH)[0]?.message).toBe("The type of value is 'string' while other values use type 'number'");
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const source = "items:\n  - abc\n  - 1\n";
    const pos = source.indexOf("1");
    const view = mount(source);
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(contributedQuickFixes(view, pos, pos + 1).length).toBeGreaterThan(0);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 2000 });
    setInspections({ [ID]: { enabled: false } });
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(contributedQuickFixes(view, pos, pos + 1)).toEqual([]);
  });

  it("skips a file covered by schemas reported by the language server", async () => {
    mocks.schemas.mockResolvedValue(["https://example.com/schema.json"]);
    mount("items:\n  - abc\n  - 1\n");
    await wait(80);
    expect(mocks.schemas).toHaveBeenCalledWith(DOC);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("skips a file covered by the project's JSON Schema mappings", async () => {
    useProject.setState({
      project: { root: "/p" } as ProjectInfo,
      settings: { jsonSchemas: [{ schema: "s.json", files: ["**/*.yaml"] }] } as unknown as Settings,
    });
    mount("items:\n  - abc\n  - 1\n");
    await wait(50);
    expect(mocks.schemas).not.toHaveBeenCalled();
    expect(diagnosticsFor(PATH)).toEqual([]);

    useProject.setState({ settings: null });
    await reported();
  });

  it("does not skip a user-mapped schema when the file belongs to a linked project", async () => {
    useProject.setState({
      project: { root: "/p", workspace: { projects: ["/p/linked"] } } as unknown as ProjectInfo,
      settings: { jsonSchemas: [{ schema: "s.json", files: ["**/*.yaml"] }] } as unknown as Settings,
    });
    const linked = "/p/linked/a.yaml";
    mount("items:\n  - abc\n  - 1\n", [], { ...CONTEXT, path: linked });
    await vi.waitFor(() => expect(diagnosticsFor(linked)).toHaveLength(1), { timeout: 2000 });
    setFileDiagnostics(linked, YAML_INCOMPATIBLE_TYPES_PRODUCER, []);
  });

  it("does not run for non-YAML, virtual or context-read-only documents", async () => {
    mount("items:\n  - abc\n  - 1\n", [], { ...CONTEXT, language: "json" });
    mount("items:\n  - abc\n  - 1\n", [], { ...CONTEXT, virtual: true });
    mount("items:\n  - abc\n  - 1\n", [], { ...CONTEXT, readOnly: true });
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
    expect(mocks.schemas).not.toHaveBeenCalled();
  });

  it("reports in a read-only editor but offers no fix there", async () => {
    const view = mount("items:\n  - abc\n  - 1\n", [EditorState.readOnly.of(true)]);
    await reported();
    expect(contributedQuickFixes(view, 19, 20)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("offers Wrap with quotes and Wrap all scalars in sequence with quotes and applies them", async () => {
    const source = "items:\n  - abc\n  - 1\n";
    const pos = source.indexOf("1");
    const view = mount(source);
    await reported();
    view.dispatch({ selection: { anchor: pos } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual([
      "Wrap with quotes",
      "Wrap all scalars in sequence with quotes",
    ]);
    const fixes = contributedQuickFixes(view, pos, pos + 1);
    expect(fixes.map((f) => f.label)).toEqual(["Wrap with quotes", "Wrap all scalars in sequence with quotes"]);
    expect(fixes.every((f) => f.quickFix)).toBe(true);
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe('items:\n  - abc\n  - "1"\n');
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("applies Wrap all scalars in sequence with quotes from the quick fix", async () => {
    const source = "items:\n  - abc\n  - 1\n";
    const pos = source.indexOf("1");
    const view = mount(source);
    await reported();
    const fixes = contributedQuickFixes(view, pos, pos + 1);
    const wrapAll = fixes.find((f) => f.label === "Wrap all scalars in sequence with quotes")!;
    await wrapAll.run();
    expect(view.state.doc.toString()).toBe('items:\n  - "abc"\n  - "1"\n');
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("offers only Wrap with quotes when every other sibling is quoted", async () => {
    const source = 'items:\n  - "abc"\n  - 1\n';
    const pos = source.indexOf("1");
    const view = mount(source);
    await reported();
    const fixes = contributedQuickFixes(view, pos, pos + 1);
    expect(fixes.map((f) => f.label)).toEqual(["Wrap with quotes"]);
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe('items:\n  - "abc"\n  - "1"\n');
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const source = "items:\n  - abc\n  - 1\n";
    const pos = source.indexOf("1");
    const view = mount(source);
    await reported();
    const stale = contributedQuickFixes(view, pos, pos + 1)[0]!;
    view.dispatch({ changes: { from: 0, to: 0, insert: "#\n" } });
    expect(contributedQuickFixes(view, pos + 2, pos + 3)).toEqual([]);
    const edited = view.state.doc.toString();
    await stale.run();
    expect(view.state.doc.toString()).toBe(edited);
    await vi.waitFor(() => expect(contributedQuickFixes(view, pos + 2, pos + 3)).toHaveLength(2), { timeout: 2000 });
    const fresh = contributedQuickFixes(view, pos + 2, pos + 3)[0]!;
    await fresh.run();
    expect(view.state.doc.toString()).toBe('#\nitems:\n  - abc\n  - "1"\n');
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const source = "items:\n  - abc\n  - 1\n";
    const view = mount(source);
    await reported();
    view.dispatch({ changes: { from: source.length, insert: "  - 2\n" } });
    await vi.waitFor(
      () =>
        expect(diagnosticsFor(PATH)).toEqual([
          {
            range: { start: { line: 1, col: 4 }, end: { line: 1, col: 7 } },
            severity: "warning",
            message: "The type of value is 'string' while other values use type 'number'",
            source: "YAML",
            code: ID,
          },
        ]),
      { timeout: 2000 },
    );
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "items:\n  - abc\n" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 2000 });
  });

  it("clears its diagnostics on destroy", async () => {
    const view = mount("items:\n  - abc\n  - 1\n");
    await reported();
    view.destroy();
    views.splice(views.indexOf(view), 1);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
