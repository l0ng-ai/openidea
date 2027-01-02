import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { REGEXP_REDUNDANT_ESCAPE_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { redundantEscapeExtension, redundantEscapeFixes, redundantEscapes } from "./redundantEscape";

const ID = "javascript.removeRedundantEscape";
const views: EditorView[] = [];
const { raw } = String;

await ensureLanguageSemantics("typescript");

beforeEach(() => {
  useProject.setState({ settings: null });
  vi.useFakeTimers();
});
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

function mount(doc: string, readOnly = false): EditorView {
  const state = EditorState.create({
    doc,
    extensions: [
      lspDoc.of({ doc: 3, path: "/p/a.ts", language: "typescript", uiMode: "typescript", readOnly }),
      javascript({ typescript: true, jsx: true }),
      redundantEscapeExtension(),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const settle = () => vi.advanceTimersByTimeAsync(500);

/** `/source/flags` after running the quick fix of each problem, last one first. */
function fixed(source: string, flags = ""): string {
  const view = mount(`x(/${source}/${flags})`);
  for (const { from, to } of redundantEscapes(source, flags).reverse()) {
    const fixes = languageSemantics("typescript")!.quickFixes!(view, 3 + from, 3 + to);
    void fixes.find((fix) => fix.id === ID)!.run();
  }
  return view.state.sliceDoc(3, view.state.doc.length - flags.length - 2);
}

describe("Remove redundant escape", () => {
  it.each([
    [raw`\-\;[\.]`, "-;[.]"],
    [raw`\ \!\"\#\%\&\'\,\-\:\;\<\=\>\@\_\~`, " !\"#%&',-:;<=>@_~"],
    ["\\`[\\`]", "`[`]"],
    [raw`[\.\$\*\+\?\(\)\|\:]`, "[.$*+?()|:]"],
    // A backslash of its own comes first.
    [raw`\\\-`, raw`\\-`],
    [raw`\[\:]`, raw`\[:]`],
    [raw`(\?\:a)`, raw`(\?:a)`],
    [raw`a{2}\,3}`, "a{2},3}"],
    [raw`\c\_`, raw`\c_`],
  ])("turns %j into %j", (source, expected) => {
    expect(fixed(source)).toBe(expected);
  });

  it.each([
    "",
    "a-b",
    raw`\\-`,
    raw`\^\$\.\*\+\?\(\)\[\]\{\}\|\/\\`,
    raw`\d\w\s\b\n\t\0\1\x41\u0041\cA\k\a\e`,
    raw`[\\\]\[\^\-\/\{\}\b\d]`,
    // A quantifier without the backslash.
    raw`a{2\,3}`,
    raw`a{2\,}`,
    // A control character without it.
    raw`[\c\_]`,
    // Not valid.
    raw`\-[\.`,
    "\\",
  ])("leaves %j alone", (source) => {
    expect(redundantEscapes(source)).toEqual([]);
  });

  it("knows what the u flag allows to escape", () => {
    expect(fixed(raw`[\.\(]\-`, "u")).toBe(raw`[.(]\-`);
    expect(redundantEscapes(raw`[\:\-]`, "u")).toEqual([]);
  });

  it("knows what the v flag allows to escape", () => {
    expect(fixed(raw`[[a]\.\:\&]`, "v")).toBe("[[a].:&]");
    expect(redundantEscapes(raw`[\(\)\|\-\'\_[\{]\/]\:`, "v")).toEqual([]);
    // Doubled punctuation is an operator or reserved.
    expect(redundantEscapes(raw`[a\&&b\&\&c.\.]`, "v")).toEqual([]);
  });

  it("is offered at the escape only", () => {
    const view = mount(raw`x(/a\-bc/)`);
    const labels = (caret: number) => {
      view.dispatch({ selection: { anchor: caret } });
      return languageSemantics("typescript")!.intentions!(view)
        .filter((action) => action.id === ID)
        .map((action) => action.label);
    };
    expect([3, 4, 6, 7].map(labels)).toEqual([[], ["Remove redundant escape"], ["Remove redundant escape"], []]);
  });

  it("is not offered in a read-only file", () => {
    expect(redundantEscapeFixes(mount(raw`x(/\-/)`, true), 3, 5)).toEqual([]);
  });
});

describe("the inspection", () => {
  it("is on by default", async () => {
    mount(raw`const re = /x\-y/g; const s = "\-";`);
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([
      {
        range: { start: { line: 0, col: 13 }, end: { line: 0, col: 15 } },
        severity: "warning",
        message: raw`Redundant character escape '\-' in RegExp`,
        source: "RegExp",
        code: REGEXP_REDUNDANT_ESCAPE_INSPECTION,
      },
    ]);
  });

  it("can be turned off", async () => {
    const profile = { [REGEXP_REDUNDANT_ESCAPE_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    const view = mount(raw`x(/\-/)`);
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([]);
    expect(redundantEscapeFixes(view, 3, 5)).toEqual([]);
  });
});
