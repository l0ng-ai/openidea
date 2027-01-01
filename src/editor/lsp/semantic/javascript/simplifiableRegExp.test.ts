import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { REGEXP_SIMPLIFIABLE_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import { simplifiableParts, simplifiableRegExpExtension, simplifiableRegExpFixes } from "./simplifiableRegExp";

const ID = "javascript.simplifyRegExp";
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
      simplifiableRegExpExtension(),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const settle = () => vi.advanceTimersByTimeAsync(500);

/** `/source/flags` after running the quick fix of the first problem until there is none left. */
function fixed(source: string, flags = ""): string {
  const view = mount(`x(/${source}/${flags})`);
  const current = () => view.state.sliceDoc(3, view.state.doc.length - flags.length - 2);
  for (let found; (found = simplifiableParts(current(), flags)[0]);) {
    const fixes = languageSemantics("typescript")!.quickFixes!(view, 3 + found.from, 3 + found.to);
    void fixes.find((fix) => fix.id === ID)!.run();
  }
  return current();
}

describe("the quick fix", () => {
  it.each([
    // Classes.
    ["[a]", "a"],
    [raw`[\d][\/][\]][\x61][ ]`, raw`\d\/\]\x61 `],
    [raw`[^\d][^\D][^\w][^\W][^\s][^\S]`, raw`\D\d\W\w\S\s`],
    ["[a-abc]", "[abc]"],
    [raw`[\x61-ab]`, raw`[\x61b]`],
    ["[---a][a-b---c]", "[-a][a-b-c]"],
    [raw`[^\^-^]`, raw`[^\^]`],
    // Repeats.
    ["baa*c", "ba+c"],
    ["aaa*?", "aa+?"],
    [raw`[ab][ab]*\d\d*(a)\1\1*`, raw`[ab]+\d+(a)\1+`],
    // Quantifiers.
    ["a{0,1}b{0,}c{1,}d{3,3}e{0,0}", "a?b*c+d{3}e{0}"],
    ["a{0,1}?b{0,}?c{1,}?d{3,3}?", "a??b*?c+?d{3}?"],
    ["a{1}b{1,1}(c){1}?", "ab(c)"],
    // One leads to another.
    ["[a-a][a]{0,}", "a+"],
  ])("turns %j into %j", (source, expected) => {
    expect(fixed(source)).toBe(expected);
  });

  it.each([
    // Not equivalent once `\d` is Unicode-aware, as in IntelliJ.
    "[0-9]",
    // Clearer, or something else, without the brackets.
    "[.][*][$][{][/]",
    raw`[\b][\B][\-][\1][\a]`,
    "[^a][ab][^]",
    // They keep their neighbors apart.
    raw`(a)\1[2]`,
    raw`(a)\1{1}2`,
    raw`\x4[1]`,
    "a{1[,]}",
    // The `-` that is left would make a range.
    "[a-a-z]",
    // The first one is not the same atom.
    "bba*",
    "b?b*",
    raw`\\a*`,
    "(a)(a)*(?:b)(?:b)*",
    // `\18` is `\x01` and an `8`.
    raw`\18\18*`,
    "a{2}b{2,}c{0,2}d{1,2}e{,1}",
    // Not valid.
    "[a](",
    "{1}",
    "a**",
  ])("leaves %j alone", (source) => {
    expect(simplifiableParts(source)).toEqual([]);
  });

  it("knows what the flags change", () => {
    expect(fixed("[😀]😀😀*", "u")).toBe("😀😀+");
    expect(simplifiableParts("[😀]😀😀*")).toEqual([]);
    expect(fixed(raw`[\u{61}][\p{L}]`, "u")).toBe(raw`\u{61}\p{L}`);
    expect(simplifiableParts(raw`[\u{61}][\p{L}]`)).toEqual([]);
    expect(simplifiableParts("[[a]--[b]]", "v")).toEqual([]);
  });

  it("is offered at the part only", () => {
    const view = mount("x(/yz{1}w/)");
    const labels = (caret: number) => {
      view.dispatch({ selection: { anchor: caret } });
      return languageSemantics("typescript")!.intentions!(view)
        .filter((action) => action.id === ID)
        .map((action) => action.label);
    };
    expect([4, 5, 8, 9].map(labels)).toEqual([[], ["Remove '{1}'"], ["Remove '{1}'"], []]);
  });

  it("is not offered in a read-only file", () => {
    expect(simplifiableRegExpFixes(mount("x(/[a]/)", true), 3, 6)).toEqual([]);
  });
});

describe("the inspection", () => {
  it("is on by default", async () => {
    mount('const re = /aa*b{1}c{0,1}/; const s = "[a]";');
    await settle();
    expect(diagnosticsFor("/p/a.ts").map(({ message, code }) => [message, code])).toEqual([
      ["'aa*' can be simplified to 'a+'", REGEXP_SIMPLIFIABLE_INSPECTION],
      ["'{1}' is redundant", REGEXP_SIMPLIFIABLE_INSPECTION],
      ["'{0,1}' can be simplified to '?'", REGEXP_SIMPLIFIABLE_INSPECTION],
    ]);
  });

  it("can be turned off", async () => {
    const profile = { [REGEXP_SIMPLIFIABLE_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    const view = mount("x(/[a]/)");
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([]);
    expect(simplifiableRegExpFixes(view, 3, 6)).toEqual([]);
  });
});
