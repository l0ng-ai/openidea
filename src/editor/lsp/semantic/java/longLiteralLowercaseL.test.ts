import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION, type InspectionOverride } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { diagnosticsFor } from "../../diagnostics";
import { intentionsExtension, quickFixesAt } from "../../intentions";
import { lspDoc } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  javaLongLiteralLowercaseLFixes,
  javaLongLiteralLowercaseLIntentions,
  longLiteralLowercaseLExtension,
  lowercaseLongLiterals,
} from "./longLiteralLowercaseL";

const PATH = "/p/A.java";
const LABEL = "Replace 'l' with 'L'";

const views: EditorView[] = [];

await ensureLanguageSemantics("java");

function setInspection(override: InspectionOverride) {
  const profile = { [JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION]: override };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

beforeEach(() => useProject.setState({ settings: null }));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

const inMethod = (statement: string) => `class A { void f() { ${statement} } }`;

const reported = (code: string) =>
  lowercaseLongLiterals(
    completedSyntaxState(EditorState.create({ doc: code, extensions: [javaWithInjections()] })),
  ).map(({ text }) => text);

/** A view of `code` with the caret at `¦`. */
function mount(code: string, { readOnly = false, extensions = [] as Extension[] } = {}) {
  const view = new EditorView({
    state: completedSyntaxState(
      EditorState.create({
        doc: code.replace("¦", ""),
        selection: { anchor: Math.max(code.indexOf("¦"), 0) },
        extensions: [
          lspDoc.of({ doc: 3, path: PATH, language: "java", uiMode: "java", readOnly }),
          javaWithInjections(),
          extensions,
        ],
      }),
    ),
  });
  views.push(view);
  return view;
}

describe("lowercaseLongLiterals", () => {
  it.each(["1l", "0l", "1_000l", "017l", "0x1Fl", "0XABCDEFl", "0b10l", "9223372036854775807l"])(
    "reports %s",
    (literal) => {
      expect(reported(inMethod(`long a = ${literal};`))).toEqual([literal]);
    },
  );

  it("reports them wherever a literal can be", () => {
    expect(
      reported(
        "@B(1l) class A { long a = -2l, b[] = {3l}; long f() { return g(4l) + (5l << 6); } " +
          "long h = switch (x) { case A a -> 7l; default -> 8l; }; }",
      ),
    ).toEqual(["1l", "2l", "3l", "4l", "5l", "7l", "8l"]);
  });

  it.each([
    ["an uppercase suffix", "long a = 1L + 0x1FL;"],
    ["other numbers", "var a = 1 + 0xF + 1.0 + 1f + 1d + 1e1;"],
    ["names", "int l = 1, a1l = l; b.l();"],
    ["text and comments", 'String s = "1l"; // 1l\n /* 1l */ String t = """\n 1l""";'],
    ["code injected into a string", 'String s = /* language=Java */ "class B { long a = 1l; }";'],
  ])("leaves %s alone", (_, code) => {
    expect(reported(inMethod(code))).toEqual([]);
  });
});

describe("Alt+Enter", () => {
  const actions = (code: string, options?: { readOnly?: boolean }) =>
    javaLongLiteralLowercaseLIntentions(mount(code, options)).map(({ label }) => label);

  it("is offered anywhere in the literal and nowhere else", () => {
    expect(actions(inMethod("long a = ¦10l;"))).toEqual([LABEL]);
    expect(actions(inMethod("long a = 1¦0l;"))).toEqual([LABEL]);
    expect(actions(inMethod("long a = 10l¦;"))).toEqual([LABEL]);
    expect(actions(inMethod("long a =¦ 10l;"))).toEqual([]);
    expect(actions(inMethod("long a = 10l;¦"))).toEqual([]);
    expect(actions(inMethod("long a = 10L¦;"))).toEqual([]);
  });

  it("changes only the suffix and keeps the caret", () => {
    const view = mount(inMethod("long a = 0x1¦0l + 2l;"));
    const { head } = view.state.selection.main;
    void javaLongLiteralLowercaseLIntentions(view)[0]!.run();
    expect(view.state.doc.toString()).toBe(inMethod("long a = 0x10L + 2l;"));
    expect(view.state.selection.main.head).toBe(head);
  });

  it("does nothing when the document changed while the popup was open", () => {
    const view = mount(inMethod("long a = 1l¦;"));
    const [action] = javaLongLiteralLowercaseLIntentions(view);
    view.dispatch({ changes: { from: 0, insert: "/**/" } });
    void action!.run();
    expect(view.state.doc.toString()).toBe(`/**/${inMethod("long a = 1l;")}`);
  });

  it("is not offered in a read-only file or with the inspection off", () => {
    expect(actions(inMethod("long a = 1l¦;"), { readOnly: true })).toEqual([]);
    setInspection({ enabled: false });
    expect(actions(inMethod("long a = 1l¦;"))).toEqual([]);
  });

  it("is part of the Java intentions and quick fixes", () => {
    const view = mount(inMethod("long a = 1l¦ + 2l;"));
    const at = view.state.selection.main.head;
    const labels = (list: readonly { label: string }[] | undefined) => list?.map(({ label }) => label) ?? [];
    expect(labels(languageSemantics("java")?.intentions?.(view))).toContain(LABEL);
    expect(labels(languageSemantics("java")?.quickFixes?.(view, at - 2, at))).toEqual([LABEL]);
    expect(javaLongLiteralLowercaseLFixes(view, 0, view.state.doc.length)).toHaveLength(2);
  });
});

describe("quick fixes of a problem", () => {
  const problem = (code: string): Diagnostic => ({
    range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } },
    severity: "error",
    message: "",
    source: "Java",
    code,
  });

  it("are offered for this inspection only", async () => {
    const view = mount(inMethod("int a = 1l¦;"), { extensions: [intentionsExtension()] });
    const at = view.state.selection.main.head;
    const titles = async (code: string) =>
      (await quickFixesAt(view, at - 2, at, problem(code)).catch(() => [])).map((fix) =>
        "title" in fix ? fix.title : "",
      );
    expect(await titles(JAVA_LONG_LITERAL_LOWERCASE_L_INSPECTION)).toEqual([LABEL]);
    expect(await titles("incompatible-types")).toEqual([]);
  });
});

describe("the problems", () => {
  const settle = () => vi.advanceTimersByTimeAsync(400);

  it("cover the literal and go away once it is fixed", async () => {
    vi.useFakeTimers();
    const code = inMethod("long a = 100l;");
    const view = mount(code, { extensions: [longLiteralLowercaseLExtension()] });
    await settle();
    const at = code.indexOf("100l");
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "warning",
        message: "'long' literal 100l ends with lowercase 'l'",
        range: offsetsToRange(view.state.doc, at, at + 4),
      },
    ]);
    void javaLongLiteralLowercaseLFixes(view, at, at + 4)[0]!.run();
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("appear when the grammar loads after the file is opened", async () => {
    vi.useFakeTimers();
    const grammar = new Compartment();
    const view = new EditorView({
      doc: inMethod("long a = 1l;"),
      extensions: [
        lspDoc.of({ doc: 3, path: PATH, language: "java", uiMode: "java", readOnly: false }),
        grammar.of([]),
        longLiteralLowercaseLExtension(),
      ],
    });
    views.push(view);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    view.dispatch({ effects: grammar.reconfigure(javaWithInjections()) });
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("follow the profile", async () => {
    vi.useFakeTimers();
    mount(inMethod("long a = 1l;"), { extensions: [longLiteralLowercaseLExtension()] });
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setInspection({ severity: "error" });
    await settle();
    expect(diagnosticsFor(PATH)).toMatchObject([{ severity: "error" }]);
    setInspection({ enabled: false });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });
});
