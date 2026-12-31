import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { REGEXP_REPEATED_SPACE_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { repeatedSpaceExtension, repeatedSpaceFixes, repeatedSpaces } from "./repeatedSpace";

const ID = "javascript.replaceRepeatedSpace";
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
      repeatedSpaceExtension(),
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
  for (const { from, to } of repeatedSpaces(source, flags).reverse()) {
    const fixes = languageSemantics("typescript")!.quickFixes!(view, 3 + from, 3 + to);
    void fixes.find((fix) => fix.id === ID)!.run();
  }
  return view.state.sliceDoc(3, view.state.doc.length - flags.length - 2);
}

describe("Replace with a quantifier", () => {
  it.each([
    ["  ", " {2}"],
    ["a   b", "a {3}b"],
    ["(  |x    )", "( {2}|x {4})"],
    // The last space keeps a quantifier of its own.
    ["a   +b", "a {2} +b"],
    ["   *?|   ?|   {2}|   {2,}|   {2,3}", " {2} *?| {2} ?| {2} {2}| {2} {2,}| {2} {2,3}"],
    // Not quantifiers without the `u` flag.
    ["   {|   {a}|   {,3}", " {3}{| {3}{a}| {3}{,3}"],
    // An escaped space is a space, but not one after an escaped backslash.
    [raw`\ \ `, " {2}"],
    [raw` \ +  \  `, raw` \ + {4}`],
    [raw`\\  `, raw`\\ {2}`],
    [raw`\[  ]`, raw`\[ {2}]`],
    ["[ab]  [  ]", "[ab] {2}[  ]"],
  ])("turns %j into %j", (source, expected) => {
    expect(fixed(source)).toBe(expected);
  });

  it.each(["", " ", "a b c", "a +b", "a  +b", "a  {2}b", "[  ]", raw`[\]  ]`, "\t\t", "\u00a0\u00a0", "  [a"])(
    "leaves %j alone",
    (source) => {
      expect(repeatedSpaces(source)).toEqual([]);
    },
  );

  it("knows nested classes from the v flag", () => {
    expect(repeatedSpaces("[[a]  ]", "v")).toEqual([]);
    expect(repeatedSpaces("[[a]  ]")).toEqual([{ from: 4, to: 6, count: 2 }]);
  });

  it("is offered at the spaces only", () => {
    const view = mount("x(/yy  z/)");
    const labels = (caret: number) => {
      view.dispatch({ selection: { anchor: caret } });
      return languageSemantics("typescript")!.intentions!(view)
        .filter((action) => action.id === ID)
        .map((action) => action.label);
    };
    expect([4, 5, 7, 8].map(labels)).toEqual([[], ["Replace with ' {2}'"], ["Replace with ' {2}'"], []]);
  });

  it("is not offered in a read-only file", () => {
    expect(repeatedSpaceFixes(mount("x(/  /)", true), 3, 5)).toEqual([]);
  });
});

describe("the inspection", () => {
  it("is on by default", async () => {
    mount('const re = /x   y/g; const s = "a   b";');
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([
      {
        range: { start: { line: 0, col: 13 }, end: { line: 0, col: 16 } },
        severity: "warning",
        message: "3 consecutive spaces in RegExp",
        source: "RegExp",
        code: REGEXP_REPEATED_SPACE_INSPECTION,
      },
    ]);
  });

  it("can be turned off", async () => {
    const profile = { [REGEXP_REPEATED_SPACE_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    const view = mount("x(/  /)");
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([]);
    expect(repeatedSpaceFixes(view, 3, 5)).toEqual([]);
  });
});
