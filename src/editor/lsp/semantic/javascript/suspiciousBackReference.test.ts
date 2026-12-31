import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { REGEXP_SUSPICIOUS_BACK_REFERENCE_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { suspiciousBackReferenceExtension, suspiciousBackReferences } from "./suspiciousBackReference";

const views: EditorView[] = [];
const { raw } = String;

beforeEach(() => {
  useProject.setState({ settings: null });
  vi.useFakeTimers();
});
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

function mount(doc: string): void {
  const state = EditorState.create({
    doc,
    extensions: [
      lspDoc.of({ doc: 3, path: "/p/a.ts", language: "typescript", uiMode: "typescript", readOnly: false }),
      javascript({ typescript: true, jsx: true }),
      suspiciousBackReferenceExtension(),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  views.push(new EditorView({ state: state.update({}).state }));
}

const settle = () => vi.advanceTimersByTimeAsync(500);

/** `source` with its reported references in `«»`. */
function marked(source: string, flags?: string): string {
  let out = source;
  for (const { from, to } of suspiciousBackReferences(source, flags).reverse())
    out = `${out.slice(0, from)}«${out.slice(from, to)}»${out.slice(to)}`;
  return out;
}

/** The references in `«»` are the reported ones, and the engine matches the empty string for them. */
function expectReported(expected: string, flags = "") {
  const source = expected.replace(/[«»]/g, "");
  expect(marked(source, flags)).toBe(expected);
  const without = new RegExp(expected.replace(/«[^»]*»/g, "(?:)"), flags);
  for (const text of ["", "a", "ab", "ba", "aba", "aab", "abab", "bb", "xyz", "xyxyz"])
    expect(new RegExp(source, flags).exec(text)).toEqual(without.exec(text));
}

describe("suspiciousBackReferences", () => {
  it.each([
    raw`«\1»(abc)`,
    raw`a(b)c|(xy)«\1»z`,
    raw`(?:(a)|b«\1»)`,
    raw`(a«\1»)`,
    raw`(a(b«\1»))\2`,
    raw`(?!(a))«\1»b`,
    raw`(?<!(a))«\1»b`,
    raw`(?!(?:(a)))«\1»`,
    // JavaScript forgets the groups of a loop when the next round starts.
    raw`(?:«\1»(a))+`,
    raw`(?:(a)|«\1»b)+`,
    // Right to left.
    raw`(?<=(a)«\1»)b`,
    raw`(?<=(?:(a)b)«\1»)`,
    // A lookahead in a lookbehind goes from left to right again.
    raw`(?<=(?=«\1»(a))a)`,
    raw`«\k<x>»(?<x>a)`,
    raw`(?<x>a)|«\k<x>»b`,
    raw`(?<x>a)|«\1»b`,
    raw`«\10»(1)(2)(3)(4)(5)(6)(7)(8)(9)(a)`,
    raw`\\«\1»(a)`,
    raw`[(](?:«\1»)(a)`,
  ])("finds the reported references of %s", (expected) => {
    expectReported(expected);
  });

  it.each([
    raw`(a)\1`,
    raw`(a)|b`,
    raw`(a)?\1`,
    raw`(?:(a)|b)\1`,
    raw`(a|(b))\2`,
    raw`(a)(?:b|\1)`,
    raw`(?=(a))\1`,
    raw`(?!(a)\1)b`,
    raw`(a)(?!\1)`,
    raw`(?<=\1(a))b`,
    raw`(?<=(a))\1`,
    raw`(a)(?<=\1)`,
    raw`(?<=(?=(a)\1)a)`,
    raw`(?<x>a)\k<x>`,
    // Octal escapes, a class, an escaped backslash and an escaped bracket.
    raw`\1a`,
    raw`\2(a)`,
    raw`\01(a)`,
    raw`[\1](a)`,
    raw`[(]\1`,
    raw`\\1(a)`,
    raw`\((a)\1`,
    // Without a named group `\k` is the letter k.
    raw`\k<x>(a)`,
  ])("leaves %s alone", (source) => {
    expect(() => new RegExp(source)).not.toThrow();
    expect(marked(source)).toBe(source);
  });

  // Node 22 can't run these yet.
  it.each([raw`(?:(?<x>a)|(?<x>b)|«\k<x>»)`, raw`(?:(?<x>a)|(?<x>b))\k<x>`, raw`(?i:(a))\1|«\1»`])(
    "reads the newer syntax of %s",
    (expected) => {
      expect(marked(expected.replace(/[«»]/g, ""))).toBe(expected);
    },
  );

  it("knows the nested classes of the v flag", () => {
    expectReported(raw`[[a]\(]«\1»(b)`, "v");
    expect(marked(raw`[[a]\1](b)`, "v")).toBe(raw`[[a]\1](b)`);
  });

  it.each([raw`\1(a`, raw`\1(a))`, raw`\1(a)[b`, raw`\1(a)(?#b)`, raw`\k<y>(?<x>a)`])(
    "reports nothing in the invalid %s",
    (source) => {
      expect(() => new RegExp(source)).toThrow();
      expect(marked(source)).toBe(source);
    },
  );
});

describe("the inspection", () => {
  it("is on by default and says why the group has no match", async () => {
    mount(
      [
        raw`x(/\1(a)/, "\1(a)")`,
        raw`x(/(a)|\1b/g)`,
        raw`x(/(?<q>a\k<q>)/)`,
        raw`x(/(?<=(a)\1)/)`,
        raw`x(/(?!(a))\1/)`,
      ].join("\n"),
    );
    await settle();
    const found = diagnosticsFor("/p/a.ts");
    expect(found[0]).toEqual({
      range: { start: { line: 0, col: 3 }, end: { line: 0, col: 5 } },
      severity: "warning",
      message: "Group 1 is defined after this back reference",
      source: "RegExp",
      code: REGEXP_SUSPICIOUS_BACK_REFERENCE_INSPECTION,
    });
    expect(found.slice(1).map(({ range, message }) => [range.start.line, message])).toEqual([
      [1, "Group 1 and this back reference are in different branches"],
      [2, "This back reference is inside group q, which it refers to"],
      [3, "Group 1 is matched after this back reference, because a lookbehind matches from right to left"],
      [4, "Group 1 is in a negative lookaround, so it has no match outside it"],
    ]);
  });

  it("can be turned off", async () => {
    const profile = { [REGEXP_SUSPICIOUS_BACK_REFERENCE_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    mount(raw`x(/\1(a)/)`);
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([]);
  });
});
