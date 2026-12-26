import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  javaUnnecessaryLabelOnBreakStatementFixes,
  javaUnnecessaryLabelOnBreakStatementIntentions,
  unnecessaryLabelOnBreakStatementAt,
  unnecessaryLabelOnBreakStatementExtension,
  unnecessaryLabelOnBreakStatements,
} from "./unnecessaryLabelOnBreakStatement";

const INTENTION_ID = "java.removeUnnecessaryLabelOnBreak";
const LABEL = "Remove label";
const PATH = "/p/A.java";
const OTHER_PRODUCER = "other-producer";

const views: EditorView[] = [];

await ensureLanguageSemantics("java");
await ensureLanguageSemantics("python");

/** Turns the inspection on or off in the default profile. */
function setEnabled(enabled: boolean) {
  const profile = { [JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_INSPECTION]: { enabled } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

/** Sets the severity of the inspection in the default profile. */
function setSeverity(severity: string) {
  const profile = { [JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_INSPECTION]: { severity } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

beforeEach(() => setEnabled(true));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, OTHER_PRODUCER, []);
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

interface MountOptions {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  language?: Extension;
  path?: string;
  languageId?: string;
  uiMode?: string;
  plugin?: boolean;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, options: MountOptions = {}) {
  const parts = marked.split("¦");
  const ctx: EditorDocContext = {
    doc: 3,
    path: options.path ?? PATH,
    language: options.languageId ?? "java",
    uiMode: options.uiMode ?? "java",
    readOnly: options.readOnly ?? false,
  };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [
      lspDoc.of(ctx),
      options.language ?? javaWithInjections(),
      ...(options.plugin ? [unnecessaryLabelOnBreakStatementExtension()] : []),
      ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
    ],
  });
  ensureSyntaxTree(state, state.doc.length, 5000);
  // An update takes over the finished tree, whatever the time limit of the first parse left out.
  const view = new EditorView({ state: state.update({}).state });
  views.push(view);
  return view;
}

/** The document after the action at `¦`, or null when it isn't offered. */
function replace(marked: string, options?: MountOptions): string | null {
  const view = mount(marked, options);
  const action = javaUnnecessaryLabelOnBreakStatementIntentions(view)[0];
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

const offsetsOf = (view: EditorView, needle: string, from = 0) => {
  const at = view.state.doc.toString().indexOf(needle, from);
  return { from: at, to: at + needle.length };
};

const labelRangeAfter = (view: EditorView, label: string, from = 0) => {
  const text = view.state.doc.toString();
  const at = text.indexOf(`break ${label}`, from) + "break ".length;
  return offsetsToRange(view.state.doc, at, at + label.length);
};

/** The parsed state of `code`, as the matcher sees it. */
function stateOf(code: string): EditorState {
  const state = EditorState.create({ doc: code, extensions: [javaWithInjections()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state.update({}).state;
}

/** The labels reported for `code`. */
const labels = (code: string) => unnecessaryLabelOnBreakStatements(stateOf(code)).map((found) => found.label);

/** `code` after removing its one unnecessary break label, or null when there isn't exactly one. */
function withoutLabel(code: string): string | null {
  const state = stateOf(code);
  const [found, ...rest] = unnecessaryLabelOnBreakStatements(state);
  if (!found || rest.length) return null;
  return state.update({ changes: { from: found.removeFrom, to: found.removeTo, insert: "" } }).state.doc.toString();
}

describe("unnecessaryLabelOnBreakStatements", () => {
  it.each([
    ["a for loop", "outer: for (int i = 0; i < 3; i++) { if (done) break outer; }", "outer"],
    ["a while loop", "outer: while (running) { { break outer; } }", "outer"],
    ["a switch", "outer: switch (x) { case 1: break outer; }", "outer"],
    ["a do loop", "outer: do { break outer; } while (running);", "outer"],
    ["an enhanced for", "outer: for (int x : xs) { break outer; }", "outer"],
    ["a switch with braces", "outer: switch (x) { case 1: { break outer; } }", "outer"],
    ["a single-statement loop body", "outer: for (;;) break outer;", "outer"],
    ["a single-statement if body", "outer: for (;;) if (done) break outer;", "outer"],
    ["a labeled block inside the loop", "outer: for (;;) { label: { break outer; } }", "outer"],
    ["a comment between break and label", "outer: for (;;) { break /* c */ outer; }", "outer"],
    ["a line comment between break and label", "outer: for (;;) { break // c\n    outer; }", "outer"],
    ["an inner label", "outer: for (;;) { inner: while (x) { break inner; } }", "inner"],
    [
      "a loop label inside a lambda",
      "outer: for (;;) { Runnable r = () -> { inner: for (;;) { break inner; } }; }",
      "inner",
    ],
  ])("reports %s", (_, code, expected) => {
    expect(labels(code)).toEqual([expected]);
  });

  it("reports the matching label name of each case", () => {
    expect(labels("outer: for (int i = 0; i < 3; i++) { if (done) break outer; }")).toEqual(["outer"]);
    expect(labels("outer: for (;;) { inner: while (x) { break inner; } }")).toEqual(["inner"]);
    expect(labels("a: b: for (;;) { break b; }")).toEqual(["b"]);
    expect(labels("outer: for (;;) { inner: switch (x) { case 1: break inner; } }")).toEqual(["inner"]);
    expect(labels("outer: for (;;) { Runnable r = () -> { inner: for (;;) { break inner; } }; }")).toEqual(["inner"]);
  });

  it("reports every unnecessary break in a loop", () => {
    const code = "outer: for (;;) { if (a) break outer; if (b) break outer; }";
    expect(labels(code)).toEqual(["outer", "outer"]);
  });

  it.each([
    ["an unlabeled break", "while (x) { break; }"],
    ["a different label", "outer: for (;;) { break other; }"],
    ["an inner for loop", "outer: for (;;) { for (;;) { break outer; } }"],
    ["an inner while loop", "outer: for (;;) { while (x) { break outer; } }"],
    ["an inner do loop", "outer: for (;;) { do { break outer; } while (x); }"],
    ["an inner switch", "outer: for (;;) { switch (x) { case 1: break outer; } }"],
    ["a for loop inside a switch", "outer: switch (x) { case 1: for (;;) { break outer; } }"],
    ["a while loop inside a switch", "outer: switch (x) { case 1: while (x) { break outer; } }"],
    ["a labeled block", "block: { break block; }"],
    ["a labeled if", "outer: if (x) { break outer; }"],
    ["a labeled try", "outer: try { break outer; } finally {}"],
    ["a loop inside a labeled block", "outside: { for (;;) { break outside; } }"],
    ["a loop inside a labeled if", "outside: if (x) { for (;;) { break outside; } }"],
    ["the outer of stacked labels", "a: b: for (;;) { break a; }"],
    ["an outer label across an inner labeled loop", "outer: for (;;) { inner: for (;;) { break outer; } }"],
    ["a label around a block holding a loop", "outside: { for (;;) { break outside; } }"],
    ["a continue statement", "outer: for (;;) { continue outer; }"],
    ["a break inside a lambda", "outer: for (;;) { Runnable r = () -> { break outer; }; }"],
    ["a break inside a lambda guard", "outer: for (;;) { Runnable r = () -> { if (x) break outer; }; }"],
    [
      "a break inside an anonymous class",
      "outer: for (;;) { Runnable r = new Runnable() { public void run() { break outer; } }; }",
    ],
    ["a break inside a local class", "outer: for (;;) { class C { void m() { break outer; } } }"],
    ["a break without its semicolon", "outer: for (;;) { break outer }"],
  ])("leaves %s alone", (_, code) => {
    expect(labels(code)).toEqual([]);
  });

  it("records the label range and the deletion", () => {
    const code = "outer: for (;;) { break outer; }";
    const breakFrom = code.indexOf("break");
    const labelFrom = code.indexOf("outer", breakFrom);
    const breakTo = code.indexOf(";", breakFrom) + 1;
    expect(unnecessaryLabelOnBreakStatements(stateOf(code))).toEqual([
      {
        label: "outer",
        from: labelFrom,
        to: labelFrom + "outer".length,
        breakFrom,
        breakTo,
        removeFrom: breakFrom + "break".length,
        removeTo: labelFrom + "outer".length,
      },
    ]);
  });

  it("finds the finding containing a caret position", () => {
    const state = stateOf("outer: for (;;) { break outer; }");
    const code = state.doc.toString();
    const breakFrom = code.indexOf("break");
    const labelFrom = code.indexOf("outer", breakFrom);
    for (const pos of [breakFrom, breakFrom + 2, labelFrom, labelFrom + 2, code.lastIndexOf(";")]) {
      expect(unnecessaryLabelOnBreakStatementAt(state, pos)?.label).toBe("outer");
    }
    expect(unnecessaryLabelOnBreakStatementAt(state, 0)).toBeNull();
    expect(unnecessaryLabelOnBreakStatementAt(state, code.length)).toBeNull();
    expect(unnecessaryLabelOnBreakStatementAt(stateOf("outer: for (;;) { break other; }"), labelFrom)).toBeNull();
  });
});

describe("Remove label", () => {
  it.each([
    ["a for loop", "outer: for (;;) { break outer; }", "outer: for (;;) { break; }"],
    [
      "indentation",
      "outer: while (x) {\n    if (y) {\n        break outer;\n    }\n}",
      "outer: while (x) {\n    if (y) {\n        break;\n    }\n}",
    ],
    ["a comment before the label", "outer: for (;;) { break /* c */ outer; }", "outer: for (;;) { break /* c */; }"],
    ["a comment after the label", "outer: for (;;) { break outer /* c */; }", "outer: for (;;) { break /* c */; }"],
    [
      "comments on both sides",
      "outer: for (;;) { break /* a */ outer /* b */; }",
      "outer: for (;;) { break /* a */ /* b */; }",
    ],
    [
      "a comment with no space before the label",
      "outer: for (;;) { break/*c*/outer; }",
      "outer: for (;;) { break/*c*/; }",
    ],
    [
      "a line comment and an indented label",
      "outer: for (;;) { break // c\n    outer; }",
      "outer: for (;;) { break // c\n    ; }",
    ],
    ["a multi-line block comment", "outer: for (;;) { break /*\n*/ outer; }", "outer: for (;;) { break /*\n*/; }"],
    ["stacked labels", "a: b: for (;;) { break b; }", "a: b: for (;;) { break; }"],
    [
      "an inner labeled loop",
      "outer: for (;;) { inner: while (x) { break inner; } }",
      "outer: for (;;) { inner: while (x) { break; } }",
    ],
  ])("removes the label of %s", (_, code, expected) => {
    expect(withoutLabel(code)).toBe(expected);
  });

  it("removes every label in one edit", () => {
    const code = "outer: for (;;) { if (a) break outer; if (b) break outer; }";
    const state = stateOf(code);
    const found = unnecessaryLabelOnBreakStatements(state);
    expect(found).toHaveLength(2);
    const changes = found.map((it) => ({ from: it.removeFrom, to: it.removeTo, insert: "" }));
    expect(state.update({ changes }).state.doc.toString()).toBe("outer: for (;;) { if (a) break; if (b) break; }");
  });

  it("offers the action at the caret with its label and quick-fix mark", () => {
    const view = mount("outer: for (;;) { break ¦outer; }");
    const [action, ...rest] = javaUnnecessaryLabelOnBreakStatementIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
  });

  it.each([
    ["the break keyword", "outer: for (;;) { ¦break outer; }", "outer: for (;;) { break; }"],
    ["the end of the keyword", "outer: for (;;) { break¦ outer; }", "outer: for (;;) { break; }"],
    ["the space before the label", "outer: for (;;) { break ¦outer; }", "outer: for (;;) { break; }"],
    ["the label", "outer: for (;;) { break outer¦; }", "outer: for (;;) { break; }"],
    ["a label after a comment", "outer: for (;;) { break /* c */ ¦outer; }", "outer: for (;;) { break /* c */; }"],
  ])("is offered with the caret on %s", (_, code, expected) => {
    expect(replace(code)).toBe(expected);
  });

  it("isn't offered away from an unnecessary break label", () => {
    expect(replace("outer: for (;;) { break outer; }¦")).toBeNull();
    expect(replace("outer: for (;;) { break ¦other; }")).toBeNull();
    expect(replace("outer: for (;;) { for (;;) { break ¦outer; } }")).toBeNull();
    expect(replace("while (x) { break ¦; }")).toBeNull();
    expect(replace("outer: for (;;) { break /* c */; ¦}")).toBeNull();
  });

  it("leaves the caret after the keyword", () => {
    const view = mount("outer: for (;;) { break ¦outer; }");
    void javaUnnecessaryLabelOnBreakStatementIntentions(view)[0]!.run();
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe("outer: for (;;) { break");
    expect(view.state.sliceDoc(head)).toBe("; }");
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      expect(
        javaUnnecessaryLabelOnBreakStatementIntentions(mount("outer: for (;;) { break ¦outer; }", options)),
      ).toEqual([]);
    }
    expect(javaUnnecessaryLabelOnBreakStatementIntentions(mount("outer: for (;;) { break ¦outer ¦; }"))).toEqual([]);
    expect(
      javaUnnecessaryLabelOnBreakStatementIntentions(mount("outer: for (;;) { break outer¦; }")).map((a) => a.label),
    ).toEqual([LABEL]);
  });

  it("aborts when the document changed while the action waited", () => {
    const view = mount("outer: for (;;) { break ¦outer; }");
    const action = javaUnnecessaryLabelOnBreakStatementIntentions(view)[0]!;
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("outer: for (;;) { break outer; } // changed");
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount("outer: for (;;) { break ¦outer; } const x = 0;");
    const action = javaUnnecessaryLabelOnBreakStatementIntentions(view)[0]!;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    void action.run();
    expect(view.state.doc.toString()).toBe("outer: for (;;) { break outer; } const x = 0;");
  });
});

describe("quick fixes", () => {
  it("fixes the label of a diagnostic range", () => {
    const view = mount("outer: for (;;) { break outer; }");
    const { from, to } = offsetsOf(view, "outer", view.state.doc.toString().indexOf("break"));
    const [fix, ...rest] = javaUnnecessaryLabelOnBreakStatementFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("outer: for (;;) { break; }");
  });

  it("fixes a label around a comment", () => {
    const view = mount("outer: for (;;) { break /* c */ outer; }");
    const { from, to } = offsetsOf(view, "outer", view.state.doc.toString().indexOf("/*"));
    const [fix] = javaUnnecessaryLabelOnBreakStatementFixes(view, from, to);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("outer: for (;;) { break /* c */; }");
  });

  it("returns a fix for each break in a wider range, and none for other code", () => {
    const code = "outer: for (;;) { if (a) break outer; if (b) break outer; }";
    const view = mount(code);
    const start = code.indexOf("break");
    expect(javaUnnecessaryLabelOnBreakStatementFixes(view, start, code.length).map((f) => f.label)).toEqual([
      LABEL,
      LABEL,
    ]);
    const unrelated = offsetsOf(view, "outer: for");
    expect(javaUnnecessaryLabelOnBreakStatementFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("fixes only the break a narrow range names", () => {
    const view = mount("outer: for (;;) { if (a) break outer; if (b) break outer; }");
    const second = view.state.doc.toString().lastIndexOf("outer");
    const [fix, ...rest] = javaUnnecessaryLabelOnBreakStatementFixes(view, second, second + "outer".length);
    expect(rest).toEqual([]);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("outer: for (;;) { if (a) break outer; if (b) break; }");
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("outer: for (;;) { break outer; }");
    const { from, to } = offsetsOf(view, "outer", view.state.doc.toString().indexOf("break"));
    const [fix] = javaUnnecessaryLabelOnBreakStatementFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("outer: for (;;) { break outer; } // changed");
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("outer: for (;;) { break outer; }", options);
      const { from, to } = offsetsOf(view, "outer", view.state.doc.toString().indexOf("break"));
      expect(javaUnnecessaryLabelOnBreakStatementFixes(view, from, to)).toEqual([]);
    }
  });

  it("is not offered while the inspection is off, while the intention still is", () => {
    setEnabled(false);
    const view = mount("outer: for (;;) { break ¦outer; }");
    const { from, to } = offsetsOf(view, "outer", view.state.doc.toString().indexOf("break"));
    expect(javaUnnecessaryLabelOnBreakStatementFixes(view, from, to)).toEqual([]);
    expect(javaUnnecessaryLabelOnBreakStatementIntentions(view).map((a) => a.label)).toEqual([LABEL]);
  });
});

describe("in the Java semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("outer: for (;;) { break ¦outer; }");
    const text = view.state.doc.toString();
    const from = text.indexOf("outer", text.indexOf("break"));
    const semantics = languageSemantics("java")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, from, from + "outer".length).map((i) => i.id)).toEqual([INTENTION_ID]);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount("outer: for (;;) { break ¦outer; }");
    const text = view.state.doc.toString();
    const from = text.indexOf("outer", text.indexOf("break"));
    const python = languageSemantics("python")!;
    expect(python.intentions?.(view).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
    expect(python.quickFixes?.(view, from, from + "outer".length).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  it("reports unnecessary labels after a pause, and ignores the rest", async () => {
    const view = open(
      "outer: for (int i = 0; i < 3; i++) {\n    if (done) break outer;\n}\n" +
        "other: while (x) {\n    for (;;) { break other; }\n}\n" +
        "block: {\n    break block;\n}\n" +
        "while (x) { break; }\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: labelRangeAfter(view, "outer"),
        severity: "warning",
        message: "Unnecessary label outer on break statement",
        source: "Java",
        code: JAVA_UNNECESSARY_LABEL_ON_BREAK_STATEMENT_INSPECTION,
      },
    ]);
  });

  it("reports switch, do and enhanced for labels", async () => {
    const view = open(
      "outer: switch (x) {\n    case 1: break outer;\n}\n" +
        "loop: do {\n    break loop;\n} while (true);\n" +
        "each: for (int x : xs) {\n    break each;\n}\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      expect.objectContaining({
        range: labelRangeAfter(view, "outer"),
        message: "Unnecessary label outer on break statement",
      }),
      expect.objectContaining({
        range: labelRangeAfter(view, "loop"),
        message: "Unnecessary label loop on break statement",
      }),
      expect.objectContaining({
        range: labelRangeAfter(view, "each"),
        message: "Unnecessary label each on break statement",
      }),
    ]);
  });

  it("updates the problems after an edit and clears the one that was fixed", async () => {
    const view = open("outer: for (;;) {\n    if (a) break outer;\n    if (b) break outer;\n}\n");
    await settle();
    const doc = view.state.doc;
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    const first = rangeToOffsets(doc, diagnosticsFor(PATH)[0]!.range);
    void javaUnnecessaryLabelOnBreakStatementFixes(view, first.from, first.to)[0]!.run();
    expect(view.state.doc.toString()).toBe("outer: for (;;) {\n    if (a) break;\n    if (b) break outer;\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const text = view.state.doc.toString();
    const labelAt = text.lastIndexOf("outer");
    expect(rangeToOffsets(view.state.doc, diagnosticsFor(PATH)[0]!.range)).toEqual({
      from: labelAt,
      to: labelAt + "outer".length,
    });
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("outer: for (;;) { break outer; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const text = view.state.doc.toString();
    const at = text.lastIndexOf("outer");
    expect(javaUnnecessaryLabelOnBreakStatementFixes(view, at, at + "outer".length)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(javaUnnecessaryLabelOnBreakStatementFixes(view, at, at + "outer".length)).toHaveLength(1);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    open("outer: for (;;) { break outer; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("uses the severity its profile sets", async () => {
    setSeverity("error");
    open("outer: for (;;) { break outer; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "error",
        message: "Unnecessary label outer on break statement",
      },
    ]);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/A.java";
    open("outer: for (;;) { break outer; }\n", { path });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });

  it("leaves diagnostics from other producers alone", async () => {
    const view = open("outer: for (;;) { break outer; }\n");
    await settle();
    const other: Diagnostic = {
      range: offsetsToRange(view.state.doc, 0, 5),
      severity: "error",
      message: "Other problem",
      source: "Other",
      code: "other",
    };
    setFileDiagnostics(PATH, OTHER_PRODUCER, [other]);
    const messages = () => diagnosticsFor(PATH).map((diagnostic) => diagnostic.message);
    expect(messages()).toEqual(expect.arrayContaining(["Other problem", "Unnecessary label outer on break statement"]));
    setEnabled(false);
    await settle();
    expect(messages()).toEqual(["Other problem"]);
  });
});

describe("in the LSP extensions", () => {
  it("installs the inspection extension for Java files only", () => {
    const ctx = (language: string) => ({ doc: 1, path: "/p/a", language, uiMode: null, readOnly: false }) as never;
    const rust = lspExtensions(ctx("rust")).length;
    // The unnecessary label, for-loop-to-while and unnecessary block inspections are Java-only.
    expect(lspExtensions(ctx("java"))).toHaveLength(rust + 3);
    expect(lspExtensions(ctx("kotlin"))).toHaveLength(rust);
  });
});
