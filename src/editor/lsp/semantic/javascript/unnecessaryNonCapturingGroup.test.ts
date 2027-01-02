import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  unnecessaryNonCapturingGroupExtension,
  unnecessaryNonCapturingGroupFixes,
  unnecessaryNonCapturingGroups,
} from "./unnecessaryNonCapturingGroup";

const ID = "javascript.unwrapNonCapturingGroup";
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
      unnecessaryNonCapturingGroupExtension(),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const settle = () => vi.advanceTimersByTimeAsync(500);

/** What the quick fix of each problem in `/source/flags` leaves of `source`. */
function fixed(source: string, flags = ""): string[] {
  return unnecessaryNonCapturingGroups(source, flags).map(({ from, to }) => {
    const view = mount(`x(/${source}/${flags})`);
    const fixes = languageSemantics("typescript")!.quickFixes!(view, 3 + from, 3 + to);
    void fixes.find((fix) => fix.id === ID)!.run();
    return view.state.sliceDoc(3, view.state.doc.length - flags.length - 2);
  });
}

describe("Unwrap unnecessary non-capturing group", () => {
  it.each([
    ["abc (?:def) ghi", ["abc def ghi"]],
    ["aaa(?:b)+aaa", ["aaab+aaa"]],
    ["a(?:b+)c", ["ab+c"]],
    ["(?:^a$)b", ["^a$b"]],
    [raw`(?:[\w-]+:)[\w-]+`, [raw`[\w-]+:[\w-]+`]],
    [raw`(?:[()|])*?\(`, [raw`[()|]*?\(`]],
    [raw`(?:\d){2,3}(?:\x41)?`, [raw`\d{2,3}(?:\x41)?`, raw`(?:\d){2,3}\x41?`]],
    ["(?:(a|b))+(?:(?<n>c))", ["(a|b)+(?:(?<n>c))", "(?:(a|b))+(?<n>c)"]],
    ["(?:(?:a|b)+c)", ["(?:a|b)+c"]],
    // Either of the two is enough.
    ["(?:(?:ab))+", ["(?:ab)+", "(?:ab)+"]],
    ["x(?:(?:a|b))", ["x(?:a|b)", "x(?:a|b)"]],
    // An alternation that is all there is.
    ["(?:a|b)", ["a|b"]],
    ["(?:a|)", ["a|"]],
    ["((?:a|b))c", ["(a|b)c"]],
    ["(?=(?:a|b))c", ["(?=a|b)c"]],
  ])("turns %s into %s", (source, expected) => {
    expect(fixed(source)).toEqual(expected);
  });

  it.each([
    "(def)",
    "(?=a)(?!b)(?<=c)(?<!d)(?<n>e)(?i:f)",
    // Repeats more than one thing, or something repeated.
    "(?:ab)+",
    "(?:a|b)*",
    "(?:a+)?",
    raw`\d{2}(?:\d{3}){2}`,
    // Alternations with something next to them.
    "aa(?:bb|bbb)cccc",
    "a|(?:b|c)",
    "^(?:a|b)$",
    // Empty ones, which are meant.
    "(?:)",
    "a(?:)+",
    // Assertions can't be repeated on their own.
    "(?:^)*",
    raw`(?:\b)?`,
    "(?:(?=a))*",
    "(?:(?<!a))?",
    // The group keeps its neighbors apart.
    raw`(a)\1(?:2)`,
    raw`(a)(?:\1)2`,
    raw`(?:\0)1`,
    raw`\x4(?:1)`,
    raw`(?:\u004)1`,
    "a{2(?:})",
    "a(?:{)2}",
    // An escape that may be several characters.
    raw`(?:\18)+`,
    raw`(?:\k<n>)+`,
    raw`(?:\c)+`,
    // Not groups.
    raw`\(?:a)`,
    "[(?:a)]",
    // Nothing to repeat.
    "(?:*a)",
    "x(?:?=a)",
    "(?:b)|+a",
    "(?:a{2}{3})",
    // Not complete.
    "(?:a",
    "(?:a)[b",
    "(?:a))",
  ])("leaves %s alone", (source) => {
    expect(unnecessaryNonCapturingGroups(source)).toEqual([]);
  });

  it("knows what the u and v flags change", () => {
    // Without them these are several characters.
    const sources = ["(?:😀)+", raw`(?:\u{61})+`, raw`(?:\p{L})+`, raw`(?:\ud83d\ude00)+`];
    for (const source of sources) expect(fixed(source)).toEqual([]);
    for (const flags of ["u", "v"])
      expect(sources.map((source) => fixed(source, flags))).toEqual([
        ["😀+"],
        [raw`\u{61}+`],
        [raw`\p{L}+`],
        [raw`\ud83d\ude00+`],
      ]);
    // Two halves would become one character.
    expect(fixed(raw`\ud83d(?:\ude00)`)).toEqual([raw`\ud83d\ude00`]);
    expect(fixed(raw`\ud83d(?:\ude00)`, "u")).toEqual([]);
    expect(fixed("(?:[[a-z]--[(?:]])+", "v")).toEqual(["[[a-z]--[(?:]]+"]);
  });

  it("keeps up with an expression of many groups", () => {
    vi.useRealTimers();
    const start = performance.now();
    expect(unnecessaryNonCapturingGroups(Array(3000).fill("(?:abc)").join("|"))).toHaveLength(3000);
    // Reading all of it for each group took most of a minute.
    expect(performance.now() - start).toBeLessThan(5000);
  });

  it("is offered on the opening of the group only", () => {
    const view = mount("x(/y(?:ab)z/)");
    const labels = (caret: number) => {
      view.dispatch({ selection: { anchor: caret } });
      return languageSemantics("typescript")!.intentions!(view)
        .filter((action) => action.id === ID)
        .map((action) => action.label);
    };
    const label = "Unwrap unnecessary non-capturing group";
    expect([3, 4, 5, 7, 8, 10].map(labels)).toEqual([[], [label], [label], [label], [], []]);
  });

  it("is not offered in a read-only file", () => {
    expect(unnecessaryNonCapturingGroupFixes(mount("x(/(?:a)/)", true), 3, 6)).toEqual([]);
  });
});

describe("the inspection", () => {
  it("is on by default", async () => {
    mount(raw`const re = /x(?:ab)/g; const s = "(?:ab)";`);
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([
      {
        range: { start: { line: 0, col: 13 }, end: { line: 0, col: 16 } },
        severity: "warning",
        message: "Unnecessary non-capturing group '(?:ab)'",
        source: "RegExp",
        code: REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_INSPECTION,
      },
    ]);
  });

  it("can be turned off", async () => {
    const profile = { [REGEXP_UNNECESSARY_NON_CAPTURING_GROUP_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    const view = mount("x(/(?:ab)/)");
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([]);
    expect(unnecessaryNonCapturingGroupFixes(view, 3, 6)).toEqual([]);
  });
});
