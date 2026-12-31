import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { javascript } from "@codemirror/lang-javascript";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import { REGEXP_UNEXPECTED_ANCHOR_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { unexpectedAnchorExtension, unexpectedAnchors } from "./unexpectedAnchor";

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
      javascript({ typescript: true }),
      unexpectedAnchorExtension(),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  views.push(new EditorView({ state }));
}

const settle = () => vi.advanceTimersByTimeAsync(400);

/** `source` with the reported anchors in «». */
function marked(source: string, flags = ""): string {
  return unexpectedAnchors(source, flags).reduceRight(
    (text, { from, to }) => `${text.slice(0, from)}«${text.slice(from, to)}»${text.slice(to)}`,
    source,
  );
}

const TEXTS = ["", "a", "b", "ab", "ba", "aab", "abc", "a\nb", "\na", "a\n", "\n\n", "a^b", "a$b", "1a", " a "];

/** Checks the marks of `expected`, and in the engine that an anchor which never matches does the same in their place. */
function expectReported(expected: string, flags = ""): void {
  const source = expected.replace(/[«»]/g, "");
  expect(marked(source, flags)).toBe(expected);
  const original = new RegExp(source, flags);
  const never = new RegExp(expected.replace(/«.»/g, "[]"), flags);
  for (const text of TEXTS) expect(never.exec(text)).toEqual(original.exec(text));
}

describe("unexpected anchors", () => {
  it.each([
    raw`a«^»b`,
    raw`a«$»b`,
    raw`a«$»«^»b`,
    raw`a+«^»`,
    raw`«$»a{2,}`,
    raw`.«^»`,
    raw`\n«^»a`,
    raw`[^a]«^»`,
    raw`«$»\d`,
    // Through groups and branches.
    raw`a(«^»b|c)`,
    raw`(a|b)«^»`,
    raw`(a?b|c)«^»`,
    raw`(?:a«$»)b`,
    raw`(?<x>(a«$»|b))c`,
    raw`x(?:(?:«^»a)?b)*`,
    raw`a\b«^»`,
    // Meant as `[^\w]`.
    raw`&#(\w+)(«^»\w|;)?`,
    // The character after an optional one.
    raw`ab?«^»`,
    // A lookahead starts where the expression is, a lookbehind ends there.
    raw`a(?=«^»b)`,
    raw`a(?!«^»)b`,
    raw`(?<=a«$»)b`,
    raw`(?=a«$»b)`,
    // In a literal `{` nothing is a quantifier.
    raw`a{,3}«^»`,
    raw`{«^»`,
  ])("reports %s", (expected) => expectReported(expected));

  it.each([
    "",
    raw`^a$`,
    raw`^$`,
    raw`$^`,
    raw`^^a$$`,
    raw`(^|,)a(,|$)`,
    raw`(?:^a|b$)`,
    raw`(?:^a)+`,
    raw`a?^b`,
    raw`a*^`,
    raw`a{0,2}^`,
    raw`a{0}^`,
    raw`$a?`,
    raw`(a|)^b`,
    raw`(a|b?)^`,
    raw`(a)?^`,
    raw`\b^a`,
    raw`(?=a)^a`,
    raw`(?<!a)^a`,
    raw`()\1^`,
    // What follows a lookahead, or precedes a lookbehind, says nothing about its other end.
    raw`(?=a$)a`,
    raw`(?!$)a`,
    raw`a(?<=^a)`,
    raw`a(?<!^)`,
    raw`\B(?=(\d{3})+$)`,
    // Not anchors.
    raw`a\^b\$c`,
    raw`a[$^]b`,
    raw`[a^]`,
    raw`[^a]`,
  ])("leaves %s alone", (source) => {
    expect(() => new RegExp(source)).not.toThrow();
    expect(marked(source)).toBe(source);
  });

  it.each([
    raw`a«^»b`,
    raw`a«$»b`,
    raw`.«^»`,
    raw`\w«^»`,
    raw`\S+«^»`,
    raw`[a-z\d]«^»`,
    raw`\n a«^»`,
    raw`(\na|b)«^»`,
    raw`(?:a«^»b)+`,
    raw`\u0061«^»`,
  ])("reports %s with the m flag", (expected) => expectReported(expected, "m"));

  it.each([
    raw`\n^a`,
    raw`a$\n`,
    raw`a$\r\n`,
    raw`\s^`,
    raw`\s*^a`,
    raw`a\s*^b`,
    raw`[^a]^`,
    raw`[\s\S]*^a`,
    raw`\W^`,
    raw`\u2028^`,
    raw`\x0a^`,
    raw`\cJ^`,
    raw`\012^`,
    raw`$\15`,
    raw`(a|\n)^`,
    raw`(\na?)^`,
    raw`(?:^a\n)+`,
    raw`(?:\na$)+b`,
    raw`(?:a|^b\n)+c`,
  ])("leaves %s with the m flag alone", (source) => {
    expect(() => new RegExp(source, "m")).not.toThrow();
    expect(marked(source, "m")).toBe(source);
  });

  it("knows what the other flags change", () => {
    expect(marked(".^", "ms")).toBe(".^");
    expectReported(raw`\u{61}«^»`, "u");
    // Without the u flag it is ten u's; an optional surrogate pair is one character with it.
    expectReported(raw`\u{10}«^»`);
    expect(marked("😀?^a", "u")).toBe("😀?^a");
    expectReported("😀?«^»a");
    expect(marked(raw`\uD83D\uDE00?^a$\ud83d\ude00?`, "u")).toBe(raw`\uD83D\uDE00?^a$\ud83d\ude00?`);
    expectReported(raw`\uD83D\uDE00?«^»a`);
    expect(marked(raw`\012?^a`)).toBe(raw`\012?^a`);
    expectReported(raw`\061«^»a`);
    expect(marked(raw`\u{a}^`, "mu")).toBe(raw`\u{a}^`);
    expectReported(raw`\p{L}«^»`, "u");
    expect(marked(raw`\P{L}^`, "mu")).toBe(raw`\P{L}^`);
    expectReported(raw`[[a]--[b]]«^»`, "v");
    expect(marked(raw`[\q{a|}]^`, "v")).toBe(raw`[\q{a|}]^`);
  });

  // Node 22 can't run these.
  it("reads modifiers", () => {
    expect(marked(raw`a(?i:^b)`)).toBe(raw`a(?i:«^»b)`);
    expect(marked(raw`\n(?m:^b)`)).toBe(raw`\n(?m:^b)`);
    expect(marked(raw`a(?m:^b)`)).toBe(raw`a(?m:«^»b)`);
    expect(marked(raw`(?ms:.^b)`)).toBe(raw`(?ms:.^b)`);
  });

  it.each([raw`a^(b`, raw`a^b)`, raw`a^[b`, raw`a^(?#b)`, "a^\\"])("reports nothing in the invalid %s", (source) => {
    expect(() => new RegExp(source)).toThrow();
    expect(marked(source)).toBe(source);
  });
});

describe("the inspection", () => {
  it("is on by default", async () => {
    mount(["x(/a^b/, 'a^b')", "x(/a$b/m)", "x(/^a$/)"].join("\n"));
    await settle();
    const found = diagnosticsFor("/p/a.ts");
    expect(found[0]).toEqual({
      range: { start: { line: 0, col: 4 }, end: { line: 0, col: 5 } },
      severity: "warning",
      message: "Anchor '^' in unexpected position: it can never match here",
      source: "RegExp",
      code: REGEXP_UNEXPECTED_ANCHOR_INSPECTION,
    });
    expect(found.slice(1).map(({ range, message }) => [range.start, message])).toEqual([
      [{ line: 1, col: 4 }, "Anchor '$' in unexpected position: it can never match here"],
    ]);
  });

  it("can be turned off", async () => {
    const profile = { [REGEXP_UNEXPECTED_ANCHOR_INSPECTION]: { enabled: false } };
    const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
    useProject.setState({ settings: { inspections } as unknown as Settings });
    mount("x(/a^b/)");
    await settle();
    expect(diagnosticsFor("/p/a.ts")).toEqual([]);
  });
});
