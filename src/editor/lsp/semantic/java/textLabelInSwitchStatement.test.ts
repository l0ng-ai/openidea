import "./index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { textLabelInSwitchStatementExtension, textLabelsInSwitchStatements } from "./textLabelInSwitchStatement";

const ID = JAVA_TEXT_LABEL_IN_SWITCH_STATEMENT_INSPECTION;
const PATH = "/p/A.java";
const LIBRARY_PATH = "/p/node_modules/pkg/A.java";
const OTHER_PRODUCER = "other-producer";

const lines = (...rows: string[]) => rows.join("\n");

const views: EditorView[] = [];

/** Turns the inspection on or off in the default profile. */
function setEnabled(enabled: boolean) {
  const profile = { [ID]: { enabled } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

/** Sets the severity of the inspection in the default profile. */
function setSeverity(severity: string) {
  const profile = { [ID]: { severity } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

beforeEach(() => setEnabled(true));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, OTHER_PRODUCER, []);
  setFileDiagnostics(LIBRARY_PATH, OTHER_PRODUCER, []);
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

/** The parsed state of `code`, as the matcher sees it. */
function stateOf(code: string): EditorState {
  return completedSyntaxState(EditorState.create({ doc: code, extensions: [javaWithInjections()] }));
}

/** The reported labels for `code`. */
const findings = (code: string) => textLabelsInSwitchStatements(stateOf(code));

interface MountOptions {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  path?: string;
  plugin?: boolean;
}

function mount(code: string, options: MountOptions = {}) {
  const ctx: EditorDocContext = {
    doc: 3,
    path: options.path ?? PATH,
    language: "java",
    uiMode: "java",
    readOnly: options.readOnly ?? false,
  };
  const state = completedSyntaxState(
    EditorState.create({
      doc: code,
      extensions: [
        lspDoc.of(ctx),
        javaWithInjections(),
        ...(options.plugin ? [textLabelInSwitchStatementExtension()] : []),
        ...(options.stateReadOnly ? [EditorState.readOnly.of(true)] : []),
      ],
    }),
  );
  const view = new EditorView({ state });
  views.push(view);
  return view;
}

describe("textLabelsInSwitchStatements", () => {
  it.each([
    ["a label before a break", "switch (x) { case 1: case2: break; }", "case2"],
    ["a label followed directly by another case label", "switch (x) { case 1: case2: case 3: break; }", "case2"],
    [
      "a labeled loop directly under a case",
      "switch (x) { case 1: loop: for (int i = 0; i < 3; i++) { break loop; } break; }",
      "loop",
    ],
    ["a label in the default branch", "switch (x) { default: loop: break loop; }", "loop"],
    [
      "a label in a switch in a method",
      "class A { void m(int x) { switch (x) { case 1: loop: break loop; } } }",
      "loop",
    ],
    [
      "a label in a switch in a constructor",
      "class A { A(int x) { switch (x) { case 1: loop: break loop; } } }",
      "loop",
    ],
    ["a label in a switch body of an if", "if (c) switch (x) { case 1: loop: break loop; }", "loop"],
    ["a label used by a nested break", "switch (x) { case 1: loop: while (true) { break loop; } }", "loop"],
  ])("reports %s", (_, code, label) => {
    const found = findings(code);
    expect(found).toHaveLength(1);
    expect(found[0]!.label).toBe(label);
  });

  it("reports the exact range of the label identifier and of the switch", () => {
    const code = "switch (x) { case 1: loop: for (int i = 0; i < 3; i++) { break loop; } }";
    const from = code.indexOf("loop");
    expect(findings(code)).toEqual([
      {
        label: "loop",
        from,
        to: from + "loop".length,
        switchFrom: 0,
        switchTo: code.length,
      },
    ]);
  });

  it("reports a text label left before another case label", () => {
    const code = "switch (x) { case 1: case2: case 3: break; }";
    const from = code.indexOf("case2");
    expect(findings(code)).toEqual([
      {
        label: "case2",
        from,
        to: from + "case2".length,
        switchFrom: 0,
        switchTo: code.length,
      },
    ]);
  });

  it("reports each label separately, in document order", () => {
    const code = lines(
      "switch (x) {",
      "  case 1:",
      "    one: break one;",
      "  case 2:",
      "    two: break two;",
      "  default:",
      "    three: break three;",
      "}",
    );
    const found = findings(code);
    expect(found.map((it) => it.label)).toEqual(["one", "two", "three"]);
    expect(found[0]!.from).toBeLessThan(found[1]!.from);
    expect(found[1]!.from).toBeLessThan(found[2]!.from);
  });

  it("reports only the outer label of stacked labels", () => {
    const code = "switch (x) { case 1: outer: inner: break inner; }";
    const found = findings(code);
    expect(found.map((it) => it.label)).toEqual(["outer"]);
    expect(found[0]!.from).toBe(code.indexOf("outer"));
  });

  it("reports the direct label of a nested switch", () => {
    const code = lines(
      "switch (a) {",
      "  case 1: {",
      "    switch (b) {",
      "      case 2: inner: break inner;",
      "    }",
      "    break;",
      "  }",
      "}",
    );
    const found = findings(code);
    expect(found).toHaveLength(1);
    expect(found[0]!.label).toBe("inner");
    expect(found[0]!.switchFrom).toBe(code.indexOf("switch (b)"));
  });

  it.each([
    ["a label inside a nested block", "switch (x) { case 1: { inner: break inner; } break; }"],
    ["a label inside an if", "switch (x) { case 1: if (c) inner: break inner; }"],
    ["a label outside a switch", "loop: for (int i = 0; i < 3; i++) { break loop; }"],
    ["a labeled loop outside a switch", "class A { void m() { label: while (true) { break label; } } }"],
    ["a switch without labels", "switch (x) { case 1: break; case 2: break; default: break; }"],
    ["a switch with arrow rules", "switch (x) { case 1 -> a(); default -> b(); }"],
    ["a label inside an arrow rule block", "switch (x) { case 1 -> { inner: break inner; } default -> b(); }"],
    ["a labeled statement in an arrow rule", "switch (x) { case 1 -> inner: break inner; default -> b(); }"],
    [
      "a switch expression returned with yield",
      "class A { int m(int x) { return switch (x) { case 1: loop: yield 1; default: yield 2; }; } }",
    ],
    [
      "a switch expression assigned to a variable",
      "class A { void m(int x) { int y = switch (x) { case 1: loop: yield 1; default: yield 2; }; } }",
    ],
    ["a label without a following statement", "switch (x) { case 1: loop: }"],
    ["a switch missing its closing brace", "switch (x) { case 1: loop: break loop;"],
    ["a switch with a syntax error in a branch", "switch (x) { case 1: loop: a(; break loop; }"],
    ["a switch with a syntax error in its select", "switch (x +) { case 1: loop: break loop; }"],
  ])("leaves %s alone", (_, code) => {
    expect(findings(code)).toEqual([]);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (code: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(code, { ...options, plugin: true });
  };
  const labelRange = (view: EditorView, label: string, from = 0) => {
    const at = view.state.doc.toString().indexOf(label, from);
    return offsetsToRange(view.state.doc, at, at + label.length);
  };

  it("reports labels directly inside a switch after a pause, and ignores the rest", async () => {
    const view = open(
      lines(
        "class A {",
        "  void m(int x) {",
        "    switch (x) {",
        "      case 1:",
        "        loop: for (int i = 0; i < 3; i++) { break loop; }",
        "        break;",
        "      default:",
        "        other: break other;",
        "    }",
        "    switch (x) {",
        "      case 1: {",
        "        inner: break inner;",
        "      }",
        "    }",
        "  }",
        "}",
      ) + "\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: labelRange(view, "loop"),
        severity: "warning",
        message: "Text label loop in 'switch' statement",
        source: "Java",
        code: ID,
      },
      {
        range: labelRange(view, "other"),
        severity: "warning",
        message: "Text label other in 'switch' statement",
        source: "Java",
        code: ID,
      },
    ]);
  });

  it("reports the label left before another case label in the problems list", async () => {
    const view = open("switch (x) { case 1: case2: case 3: break; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: labelRange(view, "case2"),
        severity: "warning",
        message: "Text label case2 in 'switch' statement",
        source: "Java",
        code: ID,
      },
    ]);
  });

  it("updates the problems after an edit and clears the one that was fixed", async () => {
    const view = open("switch (x) { case 1: loop: break loop; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "switch (x) { case 1: break; }\n" } });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: "switch (x) { case 1: again: break again; }\n" },
    });
    await settle();
    expect(diagnosticsFor(PATH)).toMatchObject([{ message: "Text label again in 'switch' statement" }]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    open("switch (x) { case 1: loop: break loop; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    open("switch (x) { case 1: loop: break loop; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it.each<[string, string]>([
    ["error", "error"],
    ["weakWarning", "info"],
  ])("uses the %s severity its profile sets", async (level, severity) => {
    setSeverity(level);
    open("switch (x) { case 1: loop: break loop; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity,
        message: "Text label loop in 'switch' statement",
      },
    ]);
  });

  it.each<[string, MountOptions]>([
    ["a read-only file", { readOnly: true }],
    ["a read-only editor", { stateReadOnly: true }],
  ])("still reports in %s", async (_, options) => {
    open("switch (x) { case 1: loop: break loop; }\n", options);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("reports nothing in a library source", async () => {
    open("switch (x) { case 1: loop: break loop; }\n", { path: LIBRARY_PATH });
    await settle();
    expect(diagnosticsFor(LIBRARY_PATH)).toEqual([]);
  });

  it("leaves diagnostics from other producers alone", async () => {
    const view = open("switch (x) { case 1: loop: break loop; }\n");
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
    expect(messages()).toEqual(expect.arrayContaining(["Other problem", "Text label loop in 'switch' statement"]));
    setEnabled(false);
    await settle();
    expect(messages()).toEqual(["Other problem"]);
  });
});

describe("in the LSP extensions", () => {
  it("installs the inspection extension for Java files only", () => {
    const ctx = (language: string) => ({ doc: 1, path: "/p/a", language, uiMode: null, readOnly: false }) as never;
    const plaintext = lspExtensions(ctx("plaintext")).length;
    expect(lspExtensions(ctx("java")).length).toBeGreaterThan(plaintext);
    expect(lspExtensions(ctx("kotlin"))).toHaveLength(plaintext);
  });
});
