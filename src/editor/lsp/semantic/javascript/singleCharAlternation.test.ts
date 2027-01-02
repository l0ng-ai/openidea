import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { REGEXP_SINGLE_CHAR_ALTERNATION_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  singleCharAlternationExtension,
  singleCharAlternationFixes,
  singleCharAlternations,
} from "./singleCharAlternation";

const ID = "javascript.replaceSingleCharAlternation";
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
      singleCharAlternationExtension(),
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
  for (const { from, to } of singleCharAlternations(source, flags).reverse()) {
    const fixes = languageSemantics("typescript")!.quickFixes!(view, 3 + from, 3 + to);
    void fixes.find((fix) => fix.id === ID)!.run();
  }
  return view.state.sliceDoc(3, view.state.doc.length - flags.length - 2);
}

describe("Replace with a character class", () => {
  it.each([
    ["a|b|c", "[abc]"],
    ["x(?:a|b)+y", "x[ab]+y"],
    ["(a|b)", "([ab])"],
    ["(?<sign>[+]|x)(?<c>a|b)", "(?<sign>[+]|x)(?<c>[ab])"],
    ["(?=a|b)(?!c|d)(?<=e|f)(?<!g|h)", "(?=[ab])(?![cd])(?<=[ef])(?<![gh])"],
    ["(?i:a|b)", "(?i:[ab])"],
    ["((?:a|b)|c)|(?:d|e)", "([ab]|c)|[de]"],
    // Every branch counts, and a repeated one goes.
    ["a|b|a", "[ab]"],
    // What needs a backslash in a class, and what doesn't there.
    [raw`\.|\*|\+|\?|\$|\(|\)|\{|\}|\|`, "[.*+?$(){}|]"],
    [raw`\^|a`, raw`[\^a]`],
    [raw`a|\^`, "[a^]"],
    ["-|a", "[-a]"],
    ["a|-|z", raw`[a\-z]`],
    [raw`]|\]|a`, raw`[\]a]`],
    [raw`\[|\\|\/`, raw`[\[\\\/]`],
    [raw`\||\\|x`, raw`[|\\x]`],
    [raw`\d|\s|_`, raw`[\d\s_]`],
    [raw`\n|\t|\x41|\u0042|\cJ|é`, raw`[\n\t\x41\u0042\cJé]`],
  ])("turns %s into %s", (source, expected) => {
    expect(fixed(source)).toBe(expected);
  });

  it("knows what the u and v flags change", () => {
    for (const flags of ["u", "v"]) expect(fixed(raw`😀|\u{61}`, flags)).toBe(raw`[😀\u{61}]`);
    expect(fixed(raw`-|\(|\||\.`, "u")).toBe("[-(|.]");
    expect(fixed(raw`-|\(|\||\.`, "v")).toBe(raw`[\-\(\|.]`);
  });

  it.each([
    "a",
    "a|",
    "|a|b",
    "a||b",
    "a|a",
    "ab|c",
    "a|b+",
    "(?:a|b*)",
    "(?:a|bc)",
    "^|a",
    "a|$",
    ".|a",
    "[a|b]",
    "[ab]|c",
    raw`\(a|b\)c`,
    // A boundary, a back reference, `\0` before what could be a digit, and properties.
    raw`\b|a`,
    raw`(x)(?:\1|a)`,
    raw`(?:\0|1)`,
    raw`\p{L}|a`,
    // Two characters each without the `u` flag.
    "😀|a",
    raw`\😀|a`,
    raw`\u{61}|b`,
    // Halves of a pair would join in a class.
    raw`\ud83d|\ude00`,
    // Not complete.
    "(?:a|b",
    "(?:a|b)[c",
  ])("leaves %s alone", (source) => {
    expect(singleCharAlternations(source)).toEqual([]);
  });

  it("leaves halves of a pair and properties alone with the u and v flags", () => {
    for (const flags of ["u", "v"])
      for (const source of [raw`\ud83d|\ude00`, raw`\p{L}|a`])
        expect(singleCharAlternations(source, flags)).toEqual([]);
  });

  it("is offered in the alternation only", () => {
    const view = mount("x(/y(?:a|b)z/)");
    const labels = (caret: number) => {
      view.dispatch({ selection: { anchor: caret } });
      return languageSemantics("typescript")!.intentions!(view)
        .filter((action) => action.id === ID)
        .map((action) => action.label);
    };
    expect([3, 6, 7, 10, 11].map(labels)).toEqual([[], [], ["Replace with '[ab]'"], ["Replace with '[ab]'"], []]);
  });

  it("is not offered in a read-only file", () => {
    expect(singleCharAlternationFixes(mount("x(/a|b/)", true), 3, 6)).toEqual([]);
  });
});

describe("the inspection", () => {
  it("is on by default", async () => {
    mount(raw`const re = /x(?:a|b)/g; const s = "a|b";`);
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([
      {
        range: { start: { line: 0, col: 16 }, end: { line: 0, col: 19 } },
        severity: "warning",
        message: "Single character alternation in RegExp",
        source: "RegExp",
        code: REGEXP_SINGLE_CHAR_ALTERNATION_INSPECTION,
      },
    ]);
  });

  it("can be turned off", async () => {
    const profile = { [REGEXP_SINGLE_CHAR_ALTERNATION_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    const view = mount("x(/a|b/)");
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([]);
    expect(singleCharAlternationFixes(view, 3, 6)).toEqual([]);
  });
});
