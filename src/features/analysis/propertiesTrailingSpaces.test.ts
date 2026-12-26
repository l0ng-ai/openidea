import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import {
  PROPERTIES_TRAILING_SPACES_INSPECTION as ID,
  PROPERTIES_TRAILING_SPACES_PRODUCER,
} from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { propertiesTrailingSpacesExtension, trailingSpacesFindings } from "./propertiesTrailingSpaces";

const check = (source: string): string[] => {
  const state = EditorState.create({ doc: source });
  const text = state.doc.toString();
  return trailingSpacesFindings(state).map(({ from, to }) => text.slice(from, to));
};

describe("trailing spaces in property", () => {
  it.each([
    ["value trailing spaces", "key = value   \n", ["   "]],
    ["value trailing spaces at end of file", "key=value   ", ["   "]],
    ["value trailing tab", "key = value\t\n", ["\t"]],
    ["mixed spaces and tabs", "key = value \t \t\n", [" \t \t"]],
    ["colon separator", "key: value   \n", ["   "]],
    ["space separator", "key value   \n", ["   "]],
    ["value after separator spaces", "key=   value   \n", ["   "]],
    ["escaped space", "key = value\\ \n", ["\\ "]],
    ["escaped tab", "key = value\\t\n", ["\\t"]],
    ["escaped newline", "key = value\\n\n", ["\\n"]],
    ["escaped return", "key = value\\r\n", ["\\r"]],
    ["escaped form feed", "key = value\\f\n", ["\\f"]],
    ["escaped unicode space", "key = value\\u0020\n", ["\\u0020"]],
    ["escaped unicode newline", "key = value\\u000A\n", ["\\u000A"]],
    ["escaped whitespace run", "key = value \\t \\n\t\n", [" \\t \\n\t"]],
    ["raw unicode space", "key = value\u2003\n", ["\u2003"]],
    ["escaped key space", "key\\ = value\n", ["\\ "]],
    ["escaped key tab", "key\\t= value\n", ["\\t"]],
    ["escaped key unicode space", "key\\u0020= value\n", ["\\u0020"]],
    ["escaped key whitespace followed by raw spaces", "key\\   = value\n", ["\\ "]],
    ["escaped key whitespace without a value", "key\\ \n", ["\\ "]],
    ["key and value trailing whitespace", "key\\ = value   \n", ["\\ ", "   "]],
    ["value continuation", "key = a \\\n   b   \n", ["   "]],
    ["continued value ending with content", "key = a \\\n   b\\\n   c\n", []],
    ["continued value ending with a tab", "key = a \\\n   b\t\n", ["\t"]],
    ["spaces before a continuation backslash", "key = a  \\\n   b\n", []],
    ["key continuation before content", "key\\\nabc = value\n", []],
    ["comment and blank lines", "# foo   \n! bar   \n\nkey = ok\n", []],
    ["property before a comment", "key = value   \n# other   \n", ["   "]],
    ["key without a separator", "key   \n", []],
    ["separator whitespace only", "key =   \n", []],
    // JetBrains' lexer makes raw spaces before a separator WHITE_SPACE, not part of the key node.
    ["spaces between key and separator", "key   = value\n", []],
    ["escaped non-whitespace unicode", "key = value\\u0041\n", []],
    ["escaped non-breaking space", "key = value\\u00A0\n", []],
    ["raw non-breaking space", "key = value\u00a0\n", []],
    ["escaped non-whitespace char resets the run", "key = value   \\q\n", []],
    ["escaped backslash", "key = value\\\\\n", []],
    ["space after escaped backslash", "key = value\\\\ \n", [" "]],
  ])("reports %s", (_name, source, expected) => {
    expect(check(source)).toEqual(expected);
  });

  it("reports each trailing run at its own offset", () => {
    const source = "one = a   \ntwo = b\t\nthree = c\n";
    const state = EditorState.create({ doc: source });
    const findings = trailingSpacesFindings(state);
    expect(findings.map(({ from, to }) => source.slice(from, to))).toEqual(["   ", "\t"]);
    expect(findings[0]).toEqual({ from: source.indexOf("   "), to: source.indexOf("   ") + 3 });
  });

  it("reports malformed unicode escapes and lone trailing spaces correctly", () => {
    expect(check("key = value\\u002\n")).toEqual([]);
    expect(check("key = value\\u002G\n")).toEqual([]);
    expect(check("key = value\\u0020\\q\n")).toEqual([]);
  });
});

const PATH = "/p/a.properties";
const DOC = 7;
const ctx = (patch: Partial<EditorDocContext> = {}): EditorDocContext => ({
  doc: DOC,
  path: PATH,
  language: "properties",
  uiMode: "Properties",
  readOnly: false,
  virtual: false,
  ...patch,
});
const views: EditorView[] = [];
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 3000 });

function mount(doc: string, extra: Extension[] = [], context: EditorDocContext = ctx()) {
  const view = new EditorView({
    state: EditorState.create({
      doc,
      extensions: [lspDoc.of(context), propertiesTrailingSpacesExtension(context), ...extra],
    }),
  });
  views.push(view);
  return view;
}

const setInspections = (overrides: Record<string, unknown>) => {
  const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as never });
};

beforeEach(() => {
  useProject.setState({ project: null, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, PROPERTIES_TRAILING_SPACES_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the trailing spaces inspection in the editor", () => {
  it("publishes findings with the message, range, severity and code", async () => {
    mount("key = value   \nother = x\t\n");
    await reported(2);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 0, col: 11 }, end: { line: 0, col: 14 } },
        severity: "warning",
        message: "Trailing spaces",
        source: "Properties",
        code: ID,
      },
      {
        range: { start: { line: 1, col: 9 }, end: { line: 1, col: 10 } },
        severity: "warning",
        message: "Trailing spaces",
        source: "Properties",
        code: ID,
      },
    ]);
  });

  it("reports escaped trailing whitespace in a key or value", async () => {
    mount("key\\ = value\\u0020\n");
    await reported(2);
    expect(diagnosticsFor(PATH)).toMatchObject([
      { range: { start: { line: 0, col: 3 }, end: { line: 0, col: 5 } }, code: ID },
      { range: { start: { line: 0, col: 12 }, end: { line: 0, col: 18 } }, code: ID },
    ]);
  });

  it("offers a quick fix that deletes only the reported range", async () => {
    const view = mount("key = value   \nnext = x  \n");
    await reported(2);
    view.dispatch({ selection: { anchor: 11 } });
    expect(contributedIntentions(view).map((i) => i.label)).toEqual(["Remove trailing spaces"]);
    const fixes = contributedQuickFixes(view, 11, 14);
    expect(fixes).toHaveLength(1);
    expect(fixes[0]).toMatchObject({
      id: "properties.trailingSpaces:11:14",
      label: "Remove trailing spaces",
      quickFix: true,
    });
    await fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("key = value\nnext = x  \n");
    await vi.waitFor(
      () =>
        expect(diagnosticsFor(PATH)).toEqual([
          {
            range: { start: { line: 1, col: 8 }, end: { line: 1, col: 10 } },
            severity: "warning",
            message: "Trailing spaces",
            source: "Properties",
            code: ID,
          },
        ]),
      { timeout: 3000 },
    );
  });

  it("preserves CRLF line endings when fixing", async () => {
    const view = mount("key = value   \r\nnext = x  \r\n", [EditorState.lineSeparator.of("\r\n")]);
    await reported(2);
    expect(view.state.sliceDoc()).toBe("key = value   \r\nnext = x  \r\n");
    const fixes = contributedQuickFixes(view, 11, 14);
    expect(fixes).toHaveLength(1);
    await fixes[0]!.run();
    expect(view.state.sliceDoc()).toBe("key = value\r\nnext = x  \r\n");
  });

  it("runs only while the inspection is on, and follows the profile severity", async () => {
    setInspections({ [ID]: { enabled: false } });
    const view = mount("key = value   \n");
    await wait(50);
    expect(diagnosticsFor(PATH)).toEqual([]);
    setInspections({});
    await reported();
    expect(contributedQuickFixes(view, 11, 14)).toHaveLength(1);
    setInspections({ [ID]: { severity: "error" } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]), { timeout: 3000 });
    setInspections({ [ID]: { enabled: false } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
    expect(contributedQuickFixes(view, 11, 14)).toEqual([]);
  });

  it("does not offer or apply a fix after the document changes", async () => {
    const view = mount("key = value   \n");
    await reported();
    const [stale] = contributedQuickFixes(view, 11, 14);
    expect(stale).toMatchObject({ label: "Remove trailing spaces", quickFix: true });
    view.dispatch({ changes: { from: 11, to: 14, insert: "x" } });
    expect(contributedQuickFixes(view, 11, 14)).toEqual([]);
    await stale!.run();
    expect(view.state.doc.toString()).toBe("key = valuex\n");
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
  });

  it("does not offer fixes in a read-only editor", async () => {
    const view = mount("key = value   \n", [EditorState.readOnly.of(true)]);
    await reported();
    view.dispatch({ selection: { anchor: 11 } });
    expect(contributedQuickFixes(view, 11, 14)).toEqual([]);
    expect(contributedIntentions(view)).toEqual([]);
  });

  it("updates diagnostics after an edit, once the debounce passes", async () => {
    const view = mount("key = value   \n");
    await reported();
    view.dispatch({ changes: { from: 11, to: 14 } });
    await vi.waitFor(() => expect(diagnosticsFor(PATH)).toEqual([]), { timeout: 3000 });
    view.dispatch({ changes: { from: 11, insert: "  " } });
    await reported();
    expect(diagnosticsFor(PATH)).toMatchObject([{ range: { start: { line: 0, col: 11 }, end: { line: 0, col: 13 } } }]);
  });

  it("clears diagnostics when the editor is destroyed", async () => {
    const view = mount("key = value   \n");
    await reported();
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("only applies to editable, non-virtual properties documents", () => {
    expect(propertiesTrailingSpacesExtension(ctx())).not.toEqual([]);
    const skipped: Partial<EditorDocContext>[] = [
      { language: "ini" },
      { language: "dotenv" },
      { language: "yaml" },
      { virtual: true },
      { readOnly: true },
      { doc: -1 },
    ];
    for (const patch of skipped) expect(propertiesTrailingSpacesExtension(ctx(patch))).toEqual([]);
  });

  it("ignores ini, dotenv and yaml documents in the editor", async () => {
    for (const language of ["ini", "dotenv", "yaml"]) {
      mount("key = value   \n", [], ctx({ language, path: `/p/a.${language}` }));
    }
    await wait(50);
    for (const language of ["ini", "dotenv", "yaml"]) expect(diagnosticsFor(`/p/a.${language}`)).toEqual([]);
  });
});
