import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { REGEXP_DUPLICATE_CHARACTER_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  duplicateClassCharacterExtension,
  duplicateClassCharacterFixes,
  duplicateClassCharacters,
} from "./duplicateClassCharacter";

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

function mount(doc: string): EditorView {
  const state = EditorState.create({
    doc,
    extensions: [
      lspDoc.of({ doc: 3, path: "/p/a.ts", language: "typescript", uiMode: "typescript", readOnly: false }),
      javascript({ typescript: true, jsx: true }),
      duplicateClassCharacterExtension(),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

const settle = () => vi.advanceTimersByTimeAsync(500);

/** `source` with its repeated characters in `«»`. */
function marked(source: string, flags?: string): string {
  let out = source;
  for (const { from, to } of duplicateClassCharacters(source, flags).reverse())
    out = `${out.slice(0, from)}«${out.slice(from, to)}»${out.slice(to)}`;
  return out;
}

const unmarked = (text: string) => text.replace(/[«»]/g, "");

describe("duplicateClassCharacters", () => {
  it.each([
    "[a«a»bc]",
    "[a«a»«a»]",
    "[^a«a»]",
    "[^^«^»]",
    "aa[b]b[b«b»]",
    raw`[-\w.«-»]`,
    raw`[\w-.«\w»]`,
    raw`[\d\s«\d»\D]`,
    // The same character written another way.
    raw`[a«\x61»«\u0061»]`,
    raw`[.«\.»]`,
    raw`[\n«\x0a»«\cJ»«\12»]`,
    raw`[\]«\]»]`,
    raw`[\\«\\»]`,
    // An escaped dash, and the ends of ranges.
    raw`[\-a-z«\-»]`,
    "[😀«😀»]",
  ])("finds the repeated characters of %s", (expected) => {
    expect(marked(unmarked(expected))).toBe(expected);
  });

  it.each([
    "aa",
    "[ab][ab]",
    raw`\[aa]`,
    "[aA]",
    raw`[\w\W\d\D]`,
    // Not without changing the class: `a-z`, `\01` and `b-a` would come out of it.
    raw`[\da\d-z]`,
    raw`[a\0a1]`,
    raw`[\db-\da]`,
    // Ranges and what they cover, as in IDEA.
    "[a-zb]",
    "[a-ca-c]",
    raw`[\w_]`,
    "[a-za]",
    raw`[-\w.-x]`,
    // `\X41` is the letter X.
    raw`[\X41A]`,
    // Emoji share their first half.
    "[😀😁]",
    raw`[\ud83d\ude00\ud83d\ude01]`,
    // Meant for the `u` flag.
    raw`[\u{61}\u{62}]`,
    raw`[\p{L}\p{N}]`,
  ])("leaves %s alone", (source) => {
    expect(marked(source)).toBe(source);
  });

  it("reads code points and properties with the u and v flags", () => {
    for (const flags of ["u", "v"]) {
      expect(marked(raw`[a\u{61}]`, flags)).toBe(raw`[a«\u{61}»]`);
      expect(marked(raw`[\p{L}\p{N}\p{L}]`, flags)).toBe(raw`[\p{L}\p{N}«\p{L}»]`);
    }
  });

  it("leaves classes with set notation alone", () => {
    for (const source of ["[[a]a[a]a]", raw`[\w--a]`, raw`[aa&&\w]`, raw`[\q{ab|ab}aa]`])
      expect(marked(source, "v")).toBe(source);
    // Removing the second `a` would leave the reserved `&&`.
    expect(marked("[a&a&]", "v")).toBe("[a&a«&»]");
  });

  it("reports nothing after a class that doesn't end", () => {
    expect(marked("[aa][b")).toBe("[aa][b");
  });
});

describe("the inspection", () => {
  it("is on by default and names what is repeated", async () => {
    mount(raw`const re = /[aab]|[\w\w]/g; const s = "[aa]";`);
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([
      {
        range: { start: { line: 0, col: 14 }, end: { line: 0, col: 15 } },
        severity: "warning",
        message: "Duplicate character 'a' inside character class",
        source: "RegExp",
        code: REGEXP_DUPLICATE_CHARACTER_INSPECTION,
      },
      expect.objectContaining({ message: raw`Duplicate predefined character class '\w' inside character class` }),
    ]);
  });

  it("can be turned off", async () => {
    const profile = { [REGEXP_DUPLICATE_CHARACTER_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    const view = mount("x(/[aa]/)");
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([]);
    expect(duplicateClassCharacterFixes(view, 5, 6)).toEqual([]);
  });
});

describe("Remove duplicate from character class", () => {
  const ID = "javascript.removeDuplicateClassCharacter";

  it("is a quick fix of the reported character", () => {
    const view = mount(raw`x(/[.\w\.]+/g)`);
    const fixes = languageSemantics("typescript")!.quickFixes!(view, 7, 9).filter((fix) => fix.id === ID);
    expect(fixes.map((fix) => fix.label)).toEqual([raw`Remove duplicate '\.' from character class`]);
    void fixes[0]!.run();
    expect(view.state.doc.toString()).toBe(raw`x(/[.\w]+/g)`);
  });

  it("is the only quick fix of a character in a repeated branch", () => {
    const view = mount("x(/[aa]|[aa]/)");
    const labels = (from: number, to: number) =>
      languageSemantics("typescript")!.quickFixes!(view, from, to).map((fix) => fix.label);
    expect(labels(10, 11)).toEqual(["Remove duplicate 'a' from character class"]);
    expect(labels(8, 12)).toEqual(["Remove duplicate branch"]);
  });

  it("is about the character after the caret when two repeated ones touch it", () => {
    const view = mount("x(/[abab]/)");
    view.dispatch({ selection: { anchor: 7 } });
    const [fix] = languageSemantics("typescript")!.intentions!(view).filter((action) => action.id === ID);
    expect(fix?.label).toBe("Remove duplicate 'b' from character class");
  });

  it("is offered with the caret at the repeated character only", () => {
    const view = mount("x(/[abca]/)");
    const offered = (caret: number) => {
      view.dispatch({ selection: { anchor: caret } });
      return languageSemantics("typescript")!.intentions!(view).filter((action) => action.id === ID).length;
    };
    expect([4, 6, 7, 8, 9].map(offered)).toEqual([0, 0, 1, 1, 0]);
  });
});
