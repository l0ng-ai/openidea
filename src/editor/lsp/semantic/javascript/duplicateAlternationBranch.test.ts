import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { svelteLanguage } from "@/editor/core/cm/svelte";
import { REGEXP_DUPLICATE_BRANCH_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  duplicateAlternationBranches,
  duplicateAlternationBranchExtension,
  duplicateAlternationBranchFixes,
  duplicateAlternationBranchIntentions,
  duplicateBranches,
} from "./duplicateAlternationBranch";

const views: EditorView[] = [];

await ensureLanguageSemantics("typescript");

function setEnabled(enabled: boolean) {
  const profile = { [REGEXP_DUPLICATE_BRANCH_INSPECTION]: { enabled } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

beforeEach(() => {
  useProject.setState({ settings: null });
  vi.useFakeTimers();
});
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

interface MountOptions {
  path?: string;
  language?: string;
  support?: Extension;
  readOnly?: boolean;
}

function mount(doc: string, options: MountOptions = {}): EditorView {
  const { path = "/p/a.ts", language = "typescript", readOnly = false } = options;
  const state = EditorState.create({
    doc,
    extensions: [
      lspDoc.of({ doc: 3, path, language, uiMode: language, readOnly }),
      options.support ?? javascript({ typescript: true, jsx: true }),
      duplicateAlternationBranchExtension(),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const settle = () => vi.advanceTimersByTimeAsync(500);

/** `source` with its repeated branches in `«»`. */
function marked(source: string, flags?: string): string {
  let out = source;
  for (const { from, to } of duplicateBranches(source, flags).reverse())
    out = `${out.slice(0, from)}«${out.slice(from, to)}»${out.slice(to)}`;
  return out;
}

/** The code the inspection reports in `view`. */
const reported = (view: EditorView, path = "/p/a.ts") =>
  diagnosticsFor(path).map((d) => {
    const { from, to } = rangeToOffsets(view.state.doc, d.range);
    return view.state.sliceDoc(from, to);
  });

describe("duplicateBranches", () => {
  it.each([
    ["alpha|bravo|charlie|alpha", "alpha|bravo|charlie|«alpha»"],
    ["a|a|a", "a|«a»|«a»"],
    // Without the first `a`, `ab` would win.
    ["a|ab|a", "a|ab|«a»"],
    ["(a|b|a)", "(a|b|«a»)"],
    ["(?:x|x)|y", "(?:x|«x»)|y"],
    ["(?=x|x)(?!x|x)(?<=x|x)(?<!x|x)", "(?=x|«x»)(?!x|«x»)(?<=x|«x»)(?<!x|«x»)"],
    ["(?<year>x|x)", "(?<year>x|«x»)"],
    ["(?i:x|x)(?i-m:x|x)(?-s:x|x)", "(?i:x|«x»)(?i-m:x|«x»)(?-s:x|«x»)"],
    ["(?:a|b)c|(?:a|b)c", "(?:a|b)c|«(?:a|b)c»"],
  ])("finds the repeated branches of %s", (source, expected) => {
    expect(marked(source)).toBe(expected);
  });

  it.each([
    "a|b|A",
    "a|a ",
    "(?:a|b)|a",
    "(a)|b|a",
    // An escaped pipe or one in a class doesn't separate branches.
    String.raw`a\|a`,
    "[a|a]",
    String.raw`[\]|a|a]`,
    "[]|a|b",
    String.raw`a\\|a`,
    // Empty branches.
    "(?:a||)",
    "||",
    // Equal in meaning, not in text.
    "[ab]|[ba]",
  ])("leaves %s alone", (source) => {
    expect(marked(source)).toBe(source);
  });

  it("splits at a pipe after an escaped backslash", () => {
    expect(marked(String.raw`\\|\\`)).toBe(String.raw`\\|«\\»`);
  });

  it("leaves branches with a capturing group alone, at any depth", () => {
    for (const source of ["(a)|(a)", "(?:(a))|(?:(a))", "(?:(a)|b)|(?:(a)|b)", "(?<n>a)|(?<n>a)"])
      expect(marked(source)).toBe(source);
    expect(marked("(a)|b|b")).toBe("(a)|b|«b»");
    expect(marked("(?:(a)|(b))|c|c")).toBe("(?:(a)|(b))|c|«c»");
  });

  it("nests classes with the v flag only", () => {
    expect(marked("[[a]|a|a]", "v")).toBe("[[a]|a|a]");
    expect(marked("[[a]|b]|b]", "")).toBe("[[a]|b]|«b]»");
  });

  it("reports nothing in an incomplete pattern", () => {
    for (const source of ["(a|a", "a|a)", "a|a|[b", "a|a|(?", "a|a|(?<n"]) expect(marked(source)).toBe(source);
  });
});

describe("the inspection", () => {
  it("is on by default and reports each repeated branch", async () => {
    const view = mount('const re = /alpha|bravo|alpha/g;\nconst s = "a|a";\n// /a|a/\n');
    await settle();
    expect(reported(view)).toEqual(["alpha"]);
    expect(diagnosticsFor("/p/a.ts")).toEqual([
      {
        range: { start: { line: 0, col: 24 }, end: { line: 0, col: 29 } },
        severity: "warning",
        message: "Duplicate branch in alternation",
        source: "RegExp",
        code: REGEXP_DUPLICATE_BRANCH_INSPECTION,
      },
    ]);
  });

  it("follows edits and the profile", async () => {
    const view = mount("const re = /a|b/;\n");
    await settle();
    expect(reported(view)).toEqual([]);
    view.dispatch({ changes: { from: 15, insert: "|a" } });
    expect(view.state.doc.line(1).text).toBe("const re = /a|b|a/;");
    await settle();
    expect(reported(view)).toEqual(["a"]);
    setEnabled(false);
    await settle();
    expect(reported(view)).toEqual([]);
    expect(duplicateAlternationBranchFixes(view, 16, 17)).toEqual([]);
  });

  it("reports once the language loads after the file opened", async () => {
    const language = new Compartment();
    const view = mount("const re = /a|a/;\n", { support: language.of([]) });
    await settle();
    expect(reported(view)).toEqual([]);
    view.dispatch({ effects: language.reconfigure(javascript({ typescript: true })) });
    await settle();
    expect(reported(view)).toEqual(["a"]);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/index.js";
    mount("const re = /a|a/;\n", { path, language: "javascript" });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });

  it("covers the script and the template expressions of a Svelte component", async () => {
    const path = "/p/a.svelte";
    const code = "<p>{ /é|é/.test(x) }</p>\n<script>const re = /bc|bc/;</script>\n";
    const view = mount(code, { path, language: "svelte", support: svelteLanguage });
    await settle();
    expect(reported(view, path)).toEqual(["é", "bc"]);
    for (const { from, to } of duplicateAlternationBranches(view.state).reverse())
      void duplicateAlternationBranchFixes(view, from, to)[0]!.run();
    expect(view.state.doc.toString()).toBe("<p>{ /é/.test(x) }</p>\n<script>const re = /bc/;</script>\n");
  });
});

describe("Remove duplicate branch", () => {
  /** Runs the fix of each reported branch in turn. */
  function fixAll(code: string): string {
    const view = mount(code);
    for (let left = 10; left > 0; left--) {
      const [found] = duplicateAlternationBranches(view.state);
      if (!found) break;
      const fixes = duplicateAlternationBranchFixes(view, found.from, found.to);
      expect(fixes.map((fix) => fix.label)).toEqual(["Remove duplicate branch"]);
      void fixes[0]!.run();
    }
    return view.state.doc.toString();
  }

  it("removes the branch with the pipe in front of it", () => {
    expect(fixAll("x(/alpha|bravo|alpha/gi)")).toBe("x(/alpha|bravo/gi)");
    expect(fixAll("x(/(a|a|b|a)+$/)")).toBe("x(/(a|b)+$/)");
    expect(fixAll("x(/(?:a|a)|(?:a|a)/)")).toBe("x(/(?:a)/)");
  });

  it("is a quick fix of the JavaScript semantics, for the reported branch only", () => {
    const view = mount("x(/a|b|a|b/)");
    const fixes = languageSemantics("typescript")!.quickFixes!(view, 7, 8);
    expect(fixes.filter((fix) => fix.id === "javascript.removeDuplicateBranch")).toHaveLength(1);
    void fixes[0]!.run();
    expect(view.state.doc.toString()).toBe("x(/a|b|b/)");
    expect(view.state.selection.main.head).toBe(6);
  });

  it("is offered at the caret, for the innermost repeated branch", () => {
    const code = "x(/(?:a|b)|(?:a|bb|bb)|(?:a|b)/)";
    const labels = (view: EditorView, caret: number) => {
      view.dispatch({ selection: { anchor: caret } });
      return languageSemantics("typescript")!.intentions!(view).filter(
        (action) => action.id === "javascript.removeDuplicateBranch",
      );
    };
    const view = mount(code);
    // In the first `bb`, a `(?:a|b)` seen first, the second `bb`, and past the literal.
    expect(labels(view, 17)).toEqual([]);
    expect(labels(view, 5)).toEqual([]);
    expect(labels(view, code.length)).toEqual([]);
    expect(labels(view, 20)).toHaveLength(1);
    void labels(view, 20)[0]!.run();
    expect(view.state.doc.toString()).toBe("x(/(?:a|b)|(?:a|bb)|(?:a|b)/)");
    void labels(view, 24)[0]!.run();
    expect(view.state.doc.toString()).toBe("x(/(?:a|b)|(?:a|bb)/)");
    const selected = mount("x(/a|a/)");
    selected.dispatch({ selection: { anchor: 5, head: 6 } });
    expect(duplicateAlternationBranchIntentions(selected)).toEqual([]);
  });

  it("is not a fix for a problem of the whole literal", () => {
    expect(duplicateAlternationBranchFixes(mount("x(/a|a/)"), 2, 7)).toEqual([]);
  });

  it("does nothing once the document changed, or in a read-only file", () => {
    const view = mount("x(/a|a/)");
    const [fix] = duplicateAlternationBranchFixes(view, 5, 6);
    view.dispatch({ changes: { from: 0, insert: "y" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("yx(/a|a/)");
    expect(duplicateAlternationBranchFixes(mount("x(/a|a/)", { readOnly: true }), 5, 6)).toEqual([]);
  });
});
