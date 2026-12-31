import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { REGEXP_EMPTY_ALTERNATION_BRANCH_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  emptyAlternationBranchExtension,
  emptyAlternationBranchFixes,
  emptyAlternationBranches,
} from "./emptyAlternationBranch";

const ID = "javascript.removeEmptyBranch";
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
      emptyAlternationBranchExtension(),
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
  return emptyAlternationBranches(source, flags).map(({ from, to }) => {
    const view = mount(`x(/${source}/${flags})`);
    const fixes = languageSemantics("typescript")!.quickFixes!(view, 3 + from, 3 + to);
    void fixes.find((fix) => fix.id === ID)!.run();
    return view.state.sliceDoc(3, view.state.doc.length - flags.length - 2);
  });
}

describe("Remove empty branch", () => {
  it.each([
    ["(alpha||bravo)", ["(alpha|bravo)"]],
    ["a||b", ["a|b"]],
    ["a|||b", ["a||b", "a||b"]],
    ["a||b||c", ["a|b||c", "a||b|c"]],
    // One at the start or the end can stay, but not both.
    ["|m|", ["|m"]],
    ["(|m|)s", ["(|m)s"]],
    ["||a", ["|a"]],
    ["a||", ["a|"]],
    ["||", ["|", "|"]],
    ["(|)", ["()"]],
    // Every kind of group.
    ["(?:a||b)", ["(?:a|b)"]],
    ["(?=a||b)(?!a||b)", ["(?=a|b)(?!a||b)", "(?=a||b)(?!a|b)"]],
    ["(?<=a||b)(?<!a||b)", ["(?<=a|b)(?<!a||b)", "(?<=a||b)(?<!a|b)"]],
    ["(?<n>|a|)", ["(?<n>|a)"]],
    ["(?i-s:|a|)", ["(?i-s:|a)"]],
    ["((a|)||b)|", ["((a|)|b)|"]],
    ["|(a|)", []],
    ["(|a)|", []],
    [raw`\\||a`, [raw`\\|a`]],
    ["[|]||[||]", ["[|]|[||]"]],
  ])("turns %s into %s", (source, expected) => {
    expect(fixed(source)).toEqual(expected);
  });

  it("doesn't turn the literal into a comment", () => {
    expect(fixed("|", "g")).toEqual(["(?:)"]);
  });

  it.each([
    "a|b",
    "|right",
    "left|",
    "(|kb|mb|gb)s?",
    "(a|b|)",
    "(a|(?:)|b)",
    "()|a",
    // Not alternations.
    raw`a\||b`,
    raw`a|\|b`,
    "[a||b]",
    raw`[\]||]`,
    // Not complete.
    "(a||b",
    "a||b)",
    "a||[b",
    "a||(?#b)",
  ])("leaves %s alone", (source) => {
    expect(emptyAlternationBranches(source)).toEqual([]);
  });

  it("knows the nested classes of the v flag", () => {
    expect(emptyAlternationBranches("[[a]||]", "v")).toEqual([]);
    expect(fixed("[[a]||]||b", "v")).toEqual(["[[a]||]|b"]);
  });

  it("is offered on the reported | only", () => {
    const view = mount("x(/ab||cd/)");
    const labels = (caret: number) => {
      view.dispatch({ selection: { anchor: caret } });
      return languageSemantics("typescript")!.intentions!(view)
        .filter((action) => action.id === ID)
        .map((action) => action.label);
    };
    expect([4, 5, 6, 7].map(labels)).toEqual([[], ["Remove empty branch"], ["Remove empty branch"], []]);
  });

  it("is not offered in a read-only file", () => {
    expect(emptyAlternationBranchFixes(mount("x(/a||b/)", true), 4, 5)).toEqual([]);
  });
});

describe("the inspection", () => {
  it("is on by default", async () => {
    mount(`const re = /(a||b)/g; const s = "a||b", t = a || b;`);
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([
      {
        range: { start: { line: 0, col: 14 }, end: { line: 0, col: 15 } },
        severity: "warning",
        message: "Empty branch in alternation",
        source: "RegExp",
        code: REGEXP_EMPTY_ALTERNATION_BRANCH_INSPECTION,
      },
    ]);
  });

  it("can be turned off", async () => {
    const profile = { [REGEXP_EMPTY_ALTERNATION_BRANCH_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    const view = mount("x(/a||b/)");
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([]);
    expect(emptyAlternationBranchFixes(view, 4, 5)).toEqual([]);
  });
});
