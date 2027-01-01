import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  defaultNotLastCaseInSwitchAt,
  defaultNotLastCaseInSwitchExtension,
  defaultNotLastCaseInSwitches,
  javaDefaultNotLastCaseInSwitchFixes,
  javaDefaultNotLastCaseInSwitchIntentions,
} from "./defaultNotLastCaseInSwitch";

const INTENTION_ID = "java.makeDefaultLastCase";
const LABEL = "Make 'default' the last case";
const MESSAGE = "'default' branch not last case in 'switch' statement";
const PATH = "/p/A.java";
const OTHER_PRODUCER = "other-producer";

const lines = (...rows: string[]) => rows.join("\n");

const views: EditorView[] = [];

await ensureLanguageSemantics("java");
await ensureLanguageSemantics("python");

/** Turns the inspection on or off in the default profile. */
function setEnabled(enabled: boolean) {
  const profile = { [JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION]: { enabled } };
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

/** Sets the severity of the inspection in the default profile. */
function setSeverity(severity: string) {
  const profile = { [JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION]: { severity } };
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
      ...(options.plugin ? [defaultNotLastCaseInSwitchExtension()] : []),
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
  const action = javaDefaultNotLastCaseInSwitchIntentions(view)[0];
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

const offsetsOf = (view: EditorView, needle: string, from = 0) => {
  const at = view.state.doc.toString().indexOf(needle, from);
  return { from: at, to: at + needle.length };
};

const defaultRangeAfter = (view: EditorView, from = 0) => {
  const text = view.state.doc.toString();
  const at = text.indexOf("default", from);
  return offsetsToRange(view.state.doc, at, at + "default".length);
};

/** The parsed state of `code`, as the matcher sees it. */
function stateOf(code: string): EditorState {
  const state = EditorState.create({ doc: code, extensions: [javaWithInjections()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state.update({}).state;
}

/** The reported defaults for `code`. */
const findings = (code: string) => defaultNotLastCaseInSwitches(stateOf(code));

/** `code` after applying its one move, or null when there isn't exactly one fixable finding. */
function fixed(code: string): string | null {
  const state = stateOf(code);
  const [found, ...rest] = defaultNotLastCaseInSwitches(state);
  if (!found || rest.length || !found.move) return null;
  const { from, to, at, insert } = found.move;
  return state
    .update({
      changes: [
        { from, to, insert: "" },
        { from: at, to: at, insert },
      ],
    })
    .state.doc.toString();
}

describe("defaultNotLastCaseInSwitches", () => {
  it.each([
    ["a case after default", "switch (x) { default: a(); break; case 1: b(); break; }"],
    ["several cases after default", "switch (x) { default: a(); break; case 1: b(); break; case 2: c(); break; }"],
    ["default between two cases", "switch (x) { case 1: a(); break; default: b(); break; case 2: c(); break; }"],
    ["an arrow default before a case rule", "switch (x) { default -> a(); case 1 -> b(); }"],
    ["a switch in a method", "class A { void m(int x) { switch (x) { default: a(); break; case 1: b(); break; } } }"],
    ["a switch in a constructor", "class A { A(int x) { switch (x) { default: a(); break; case 1: b(); break; } } }"],
    ["a single-statement if body", "if (x) switch (y) { default: a(); break; case 1: b(); break; }"],
  ])("reports %s", (_, code) => {
    expect(findings(code)).toHaveLength(1);
  });

  it("reports each switch's default separately", () => {
    const code = lines(
      "switch (a) {",
      "  default:",
      "    switch (b) {",
      "      default: x(); break;",
      "      case 1: y(); break;",
      "    }",
      "    break;",
      "  case 1:",
      "    z(); break;",
      "}",
    );
    const found = findings(code);
    expect(found).toHaveLength(2);
    expect(found.map((it) => code.slice(it.from, it.to))).toEqual(["default", "default"]);
    expect(found[0]!.from).toBeLessThan(found[1]!.from);
  });

  it("checks only the inner default when the outer switch has default last", () => {
    const code = lines(
      "switch (a) {",
      "  case 1:",
      "    switch (b) { default: x(); break; case 1: y(); break; }",
      "    break;",
      "  default:",
      "    break;",
      "}",
    );
    const found = findings(code);
    expect(found).toHaveLength(1);
    expect(found[0]!.from).toBeGreaterThan(code.indexOf("switch (b)"));
  });

  it.each([
    ["a default as the last label", "switch (x) { case 1: a(); break; default: b(); break; }"],
    ["a default as the only label", "switch (x) { default: a(); break; }"],
    ["a switch without default", "switch (x) { case 1: a(); break; case 2: b(); break; }"],
    ["an empty switch", "switch (x) {}"],
    ["an arrow default as the last rule", "switch (x) { case 1 -> a(); default -> b(); }"],
    [
      "a switch expression returned with arrow rules",
      "class A { int m(int x) { return switch (x) { default -> 1; case 1 -> 2; }; } }",
    ],
    [
      "a switch expression returned with yield",
      "class A { int m(int x) { return switch (x) { default: yield 1; case 1: yield 2; }; } }",
    ],
    [
      "a switch expression assigned to a variable",
      "class A { void m(int x) { int y = switch (x) { default -> 1; case 1 -> 2; }; } }",
    ],
    [
      "a switch expression passed as an argument",
      "class A { void m(int x) { f(switch (x) { default -> 1; case 1 -> 2; }); } }",
    ],
    ["a rule with a when guard", "switch (x) { default -> a(); case String s when s.isEmpty() -> b(); }"],
    ["a default rule with a when guard", "switch (x) { default when x -> a(); case 1 -> b(); }"],
    ["a switch missing its closing brace", "switch (x) { default: a(); break; case 1: b(); break;"],
    ["a switch with a syntax error in a branch", "switch (x) { default: a(; break; case 1: b(); break; }"],
    ["a switch with a syntax error in its select", "switch (x +) { default: a(); break; case 1: b(); break; }"],
    ["a default label without its colon", "switch (x) { default a(); break; case 1: b(); break; }"],
  ])("leaves %s alone", (_, code) => {
    expect(findings(code)).toEqual([]);
  });

  it("records the diagnostic range, action range and move of a colon label", () => {
    const code = "switch (x) { default: a(); break; case 1: b(); break; }";
    const state = stateOf(code);
    const [found] = defaultNotLastCaseInSwitches(state);
    const defaultFrom = code.indexOf("default");
    const caseFrom = code.indexOf("case");
    const colon = code.indexOf(":");
    const lastBreak = code.lastIndexOf("break;");
    expect(found).toEqual({
      from: defaultFrom,
      to: defaultFrom + "default".length,
      switchFrom: 0,
      switchTo: code.length,
      actionTo: colon + 1,
      move: {
        from: defaultFrom,
        to: caseFrom,
        at: lastBreak + "break;".length,
        insert: " default: a(); break;",
      },
    });
  });

  it("records the diagnostic range, action range and move of an arrow rule", () => {
    const code = "switch (x) { default -> a(); case 1 -> b(); }";
    const state = stateOf(code);
    const [found] = defaultNotLastCaseInSwitches(state);
    const defaultFrom = code.indexOf("default");
    const caseFrom = code.indexOf("case");
    const ruleTo = code.indexOf("a();") + "a();".length;
    const at = code.indexOf("b();") + "b();".length;
    expect(found).toEqual({
      from: defaultFrom,
      to: defaultFrom + "default".length,
      switchFrom: 0,
      switchTo: code.length,
      actionTo: ruleTo,
      move: { from: defaultFrom, to: caseFrom, at, insert: " default -> a();" },
    });
  });

  it("finds the finding at a caret on the default label", () => {
    const state = stateOf("switch (x) { default: a(); break; case 1: b(); break; }");
    const code = state.doc.toString();
    const from = code.indexOf("default");
    const colon = code.indexOf(":");
    for (const pos of [from, from + 2, from + "default".length, colon, colon + 1]) {
      expect(defaultNotLastCaseInSwitchAt(state, pos)?.from).toBe(from);
    }
    expect(defaultNotLastCaseInSwitchAt(state, 0)).toBeNull();
    expect(defaultNotLastCaseInSwitchAt(state, code.length)).toBeNull();
    expect(defaultNotLastCaseInSwitchAt(state, code.indexOf("a()"))).toBeNull();
    const lastState = stateOf("switch (x) { case 1: a(); break; default: b(); break; }");
    expect(defaultNotLastCaseInSwitchAt(lastState, lastState.doc.toString().indexOf("default"))).toBeNull();
    const arrowCode = "switch (x) { default -> a(); case 1 -> b(); }";
    const arrowState = stateOf(arrowCode);
    expect(defaultNotLastCaseInSwitchAt(arrowState, arrowCode.indexOf("a()"))?.from).toBe(arrowCode.indexOf("default"));
    expect(defaultNotLastCaseInSwitchAt(arrowState, arrowCode.indexOf("case"))).toBeNull();
  });

  it.each([
    ["the branch before the next label has no break", "switch (x) { default: a(); case 1: b(); break; }"],
    ["the branch before default has no break", "switch (x) { case 1: a(); default: b(); break; case 2: c(); break; }"],
    ["the last branch has no terminating statement", "switch (x) { default: a(); break; case 1: b(); }"],
    ["the default branch ends in return", "switch (x) { default: a(); return; case 1: b(); break; }"],
    ["the default branch ends in a block", "switch (x) { default: { a(); break; } case 1: b(); break; }"],
    ["the last branch ends in a block", "switch (x) { default: a(); break; case 1: { b(); break; } }"],
    ["the default branch assigns to a variable named yield", "switch (x) { default: yield = 2; case 1: b(); break; }"],
    ["a line comment ends the last branch", "switch (x) { default: a(); break; case 1: b(); break; // c\n}"],
    ["a line comment ends the default branch", "switch (x) {\n  default: a(); break; // c\n  case 1: b(); break; }"],
  ])("reports %s without a move", (_, code) => {
    const found = findings(code);
    expect(found).toHaveLength(1);
    expect(found[0]!.move).toBeNull();
  });
});

describe("Make 'default' the last case", () => {
  it.each([
    [
      "a single-line switch",
      "switch (x) { default: a(); break; case 1: b(); break; }",
      "switch (x) { case 1: b(); break; default: a(); break; }",
    ],
    [
      "several cases after default",
      "switch (x) { default: a(); break; case 1: b(); break; case 2: c(); break; }",
      "switch (x) { case 1: b(); break; case 2: c(); break; default: a(); break; }",
    ],
    [
      "indentation",
      lines("switch (x) {", "  default:", "    a();", "    break;", "  case 1:", "    b();", "    break;", "}"),
      lines("switch (x) {", "  case 1:", "    b();", "    break;", "  default:", "    a();", "    break;", "}"),
    ],
    [
      "a default between two cases",
      lines(
        "switch (x) {",
        "  case 0:",
        "    z();",
        "    break;",
        "  default:",
        "    a();",
        "    break;",
        "  case 1:",
        "    b();",
        "    break;",
        "}",
      ),
      lines(
        "switch (x) {",
        "  case 0:",
        "    z();",
        "    break;",
        "  case 1:",
        "    b();",
        "    break;",
        "  default:",
        "    a();",
        "    break;",
        "}",
      ),
    ],
    [
      "comments before the next label",
      lines(
        "switch (x) {",
        "  default: // keep",
        "    a();",
        "    break;",
        "  // before case 1",
        "  case 1:",
        "    b();",
        "    break;",
        "}",
      ),
      lines(
        "switch (x) {",
        "  case 1:",
        "    b();",
        "    break;",
        "  default: // keep",
        "    a();",
        "    break;",
        "  // before case 1",
        "}",
      ),
    ],
    [
      "a block comment before the next label",
      "switch (x) { default: a(); break; /* next */ case 1: b(); break; }",
      "switch (x) { case 1: b(); break; default: a(); break; /* next */ }",
    ],
    [
      "a comment before the closing brace",
      lines(
        "switch (x) {",
        "  default:",
        "    a();",
        "    break;",
        "  case 1:",
        "    b();",
        "    break;",
        "  // done",
        "}",
      ),
      lines(
        "switch (x) {",
        "  case 1:",
        "    b();",
        "    break;",
        "  // done",
        "  default:",
        "    a();",
        "    break;",
        "}",
      ),
    ],
    ["an arrow rule", "switch (x) { default -> a(); case 1 -> b(); }", "switch (x) { case 1 -> b(); default -> a(); }"],
    [
      "an arrow rule with a block body",
      lines("switch (x) {", "  default -> {", "    a();", "  }", "  case 1 -> b();", "}"),
      lines("switch (x) {", "  case 1 -> b();", "  default -> {", "    a();", "  }", "}"),
    ],
    [
      "an arrow rule before a block body",
      lines("switch (x) {", "  default -> a();", "  case 1 -> {", "    b();", "  }", "}"),
      lines("switch (x) {", "  case 1 -> {", "    b();", "  }", "  default -> a();", "}"),
    ],
    [
      "a switch in a method",
      lines(
        "class A {",
        "  void m(int x) {",
        "    switch (x) {",
        "      default:",
        "        a();",
        "        break;",
        "      case 1:",
        "        b();",
        "        break;",
        "    }",
        "  }",
        "}",
      ),
      lines(
        "class A {",
        "  void m(int x) {",
        "    switch (x) {",
        "      case 1:",
        "        b();",
        "        break;",
        "      default:",
        "        a();",
        "        break;",
        "    }",
        "  }",
        "}",
      ),
    ],
    [
      "a return in the last branch",
      lines("switch (x) {", "  default:", "    a();", "    break;", "  case 1:", "    return;", "}"),
      lines("switch (x) {", "  case 1:", "    return;", "  default:", "    a();", "    break;", "}"),
    ],
    [
      "a throw in the last branch",
      lines("switch (x) {", "  default:", "    a();", "    break;", "  case 1:", "    throw new E();", "}"),
      lines("switch (x) {", "  case 1:", "    throw new E();", "  default:", "    a();", "    break;", "}"),
    ],
    [
      "a continue in the last branch",
      lines("switch (x) {", "  default:", "    a();", "    break;", "  case 1:", "    continue;", "}"),
      lines("switch (x) {", "  case 1:", "    continue;", "  default:", "    a();", "    break;", "}"),
    ],
    [
      "yield in both branches",
      lines("switch (x) {", "  default:", "    yield 1;", "  case 1:", "    yield 2;", "}"),
      lines("switch (x) {", "  case 1:", "    yield 2;", "  default:", "    yield 1;", "}"),
    ],
  ])("moves the default of %s to the end", (_, code, expected) => {
    expect(fixed(code)).toBe(expected);
  });

  it("offers the action at the caret with its label and quick-fix mark", () => {
    const view = mount("switch (x) { ¦default: a(); break; case 1: b(); break; }");
    const [action, ...rest] = javaDefaultNotLastCaseInSwitchIntentions(view);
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
    [
      "the default keyword",
      "switch (x) { ¦default: a(); break; case 1: b(); break; }",
      "switch (x) { case 1: b(); break; default: a(); break; }",
    ],
    [
      "the end of the keyword",
      "switch (x) { default¦: a(); break; case 1: b(); break; }",
      "switch (x) { case 1: b(); break; default: a(); break; }",
    ],
    [
      "the colon",
      "switch (x) { default:¦ a(); break; case 1: b(); break; }",
      "switch (x) { case 1: b(); break; default: a(); break; }",
    ],
    [
      "an arrow rule",
      "switch (x) { default -> a¦(); case 1 -> b(); }",
      "switch (x) { case 1 -> b(); default -> a(); }",
    ],
  ])("is offered with the caret on %s", (_, code, expected) => {
    expect(replace(code)).toBe(expected);
  });

  it("isn't offered away from a default that is not last", () => {
    expect(replace("switch (x) { default: a(); break; case 1: b(); break; }¦")).toBeNull();
    expect(replace("switch (x) { default: a(); break; case ¦1: b(); break; }")).toBeNull();
    expect(replace("switch (x) { case 1: b(); break; default: a(); break; }¦")).toBeNull();
    expect(replace("switch (x) { case 1: b(); break; ¦default: a(); break; }")).toBeNull();
    expect(replace("switch (x) { default: a(); ¦break; case 1: b(); break; }")).toBeNull();
  });

  it("isn't offered when no safe move exists", () => {
    expect(findings("switch (x) { default: a(); case 1: b(); break; }")).toHaveLength(1);
    expect(replace("switch (x) { ¦default: a(); case 1: b(); break; }")).toBeNull();
  });

  it.each([
    ["a variable read by a later case", "default: int n = 1; a(n); break; case 1: n = 2; b(n); break;"],
    ["a variable only assigned by a later case", "default: int n = 1; a(n); break; case 1: n = 2; break;"],
    ["a variable a later case yields", "default: int n; yield 1; case 1: n = 2; yield n;"],
    ["the second variable of a declaration", "default: int m = 1, n = 2; a(m, n); break; case 1: n = 3; b(n); break;"],
    [
      "a variable with a qualified generic type",
      "default: java.util.function.Supplier<A> n = B::c; a(n); break; case 1: n = null; b(n); break;",
    ],
    [
      "a variable with nested qualified generic types",
      "default: java.util.function.Supplier<java.util.List<A>> n = B::c; a(n); break; case 1: n = null; b(n); break;",
    ],
    ["a constant used as a later label", "default: final int N = 1; a(N); break; case N: b(); break;"],
  ])("isn't offered when default declares %s", (_, body) => {
    expect(findings(`switch (x) { ${body} }`)).toHaveLength(1);
    expect(fixed(`switch (x) { ${body} }`)).toBeNull();
  });

  it.each([
    ["assigns a field of the same name", "default: n = 0; break; case 1: int n = 1; b(n); break;"],
    ["reads a field of the same name", "default: a(n); break; case 1: int n = 1; b(n); break;"],
    ["yields a field of the same name", "default: yield n; case 1: int n = 1; yield n;"],
    ["declares it in a loop", "default: for (int n = 0; n < 2; n++) a(n); break; case 1: int n = 1; b(n); break;"],
    ["declares it as a lambda parameter", "default: a(n -> 1); break; case 1: int n = 1; b(n); break;"],
  ])("isn't offered when a later case declares a name and default %s", (_, body) => {
    expect(findings(`switch (x) { ${body} }`)).toHaveLength(1);
    expect(fixed(`switch (x) { ${body} }`)).toBeNull();
  });

  it.each([
    ["a variable only it uses", "default: int n = 1; a(n); break;", "case 1: b(); break;"],
    ["a variable in a block", "default: { int n = 1; a(n); } break;", "case 1: { int n = 2; b(n); } break;"],
    [
      "a variable named like a later member",
      "default: int n = 1; a(n); break;",
      "case 1: b(o.n, this.n); o.n(); break;",
    ],
    ["a call named like a later variable", "default: n(); o.n(); break;", "case 1: int n = 1; b(n); break;"],
    [
      "a variable read by both, declared before it",
      "case 0: int n; break; default: n = 1; break;",
      "case 1: n = 2; break;",
    ],
    ["a local class named like an outer one", "default: class P {} a(new P()); break;", "case 1: b(new P()); break;"],
    [
      "an outer class named like a later local one",
      "default: a(new P()); break;",
      "case 1: class P {} b(new P()); break;",
    ],
    ["the variable a later case also yields", "default: yield n;", "case 1: yield n;"],
  ])("moves a default with %s", (_, before, after) => {
    const at = before.indexOf("default");
    const expected = `switch (x) { ${before.slice(0, at)}${after} ${before.slice(at)} }`;
    expect(fixed(`switch (x) { ${before} ${after} }`)).toBe(expected);
  });

  it("moves an arrow default whose variables share names with other rules", () => {
    expect(fixed("switch (x) { default -> { int n = 1; a(n); } case 1 -> { int n = 2; b(n); } }")).toBe(
      "switch (x) { case 1 -> { int n = 2; b(n); } default -> { int n = 1; a(n); } }",
    );
  });

  it("leaves the caret on the moved default label", () => {
    const view = mount("switch (x) { ¦default: a(); break; case 1: b(); break; }");
    void javaDefaultNotLastCaseInSwitchIntentions(view)[0]!.run();
    expect(view.state.doc.toString()).toBe("switch (x) { case 1: b(); break; default: a(); break; }");
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(head, head + "default".length)).toBe("default");
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      expect(
        javaDefaultNotLastCaseInSwitchIntentions(
          mount("switch (x) { ¦default: a(); break; case 1: b(); break; }", options),
        ),
      ).toEqual([]);
    }
    expect(
      javaDefaultNotLastCaseInSwitchIntentions(mount("switch (x) { ¦default¦: a(); break; case 1: b(); break; }")),
    ).toEqual([]);
    expect(
      javaDefaultNotLastCaseInSwitchIntentions(mount("switch (x) { default¦: a(); break; case 1: b(); break; }")).map(
        (a) => a.label,
      ),
    ).toEqual([LABEL]);
  });

  it("aborts when the document changed while the action waited", () => {
    const view = mount("switch (x) { ¦default: a(); break; case 1: b(); break; }");
    const action = javaDefaultNotLastCaseInSwitchIntentions(view)[0]!;
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("switch (x) { default: a(); break; case 1: b(); break; } // changed");
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount("switch (x) { ¦default: a(); break; case 1: b(); break; } const x = 0;");
    const action = javaDefaultNotLastCaseInSwitchIntentions(view)[0]!;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    void action.run();
    expect(view.state.doc.toString()).toBe("switch (x) { default: a(); break; case 1: b(); break; } const x = 0;");
  });
});

describe("quick fixes", () => {
  it("fixes the default label of a diagnostic range", () => {
    const view = mount("switch (x) { default: a(); break; case 1: b(); break; }");
    const { from, to } = offsetsOf(view, "default");
    const [fix, ...rest] = javaDefaultNotLastCaseInSwitchFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("switch (x) { case 1: b(); break; default: a(); break; }");
  });

  it("fixes an arrow rule", () => {
    const view = mount("switch (x) { default -> a(); case 1 -> b(); }");
    const { from, to } = offsetsOf(view, "default");
    const [fix, ...rest] = javaDefaultNotLastCaseInSwitchFixes(view, from, to);
    expect(rest).toEqual([]);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("switch (x) { case 1 -> b(); default -> a(); }");
  });

  it("returns a fix for each default in a wider range, and none for other code", () => {
    const code = lines(
      "switch (a) { default: x(); break; case 1: y(); break; }",
      "switch (b) { default: p(); break; case 2: q(); break; }",
    );
    const view = mount(code);
    const start = code.indexOf("default");
    const labels = javaDefaultNotLastCaseInSwitchFixes(view, start, code.length).map((f) => f.label);
    expect(labels).toEqual([LABEL, LABEL]);
    const unrelated = offsetsOf(view, "switch (b) {");
    expect(javaDefaultNotLastCaseInSwitchFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("fixes only the default a narrow range names", () => {
    const view = mount(
      lines(
        "switch (a) { default: x(); break; case 1: y(); break; }",
        "switch (b) { default: p(); break; case 2: q(); break; }",
      ),
    );
    const text = view.state.doc.toString();
    const second = text.lastIndexOf("default");
    const [fix, ...rest] = javaDefaultNotLastCaseInSwitchFixes(view, second, second + "default".length);
    expect(rest).toEqual([]);
    void fix!.run();
    expect(view.state.doc.toString()).toBe(
      lines(
        "switch (a) { default: x(); break; case 1: y(); break; }",
        "switch (b) { case 2: q(); break; default: p(); break; }",
      ),
    );
  });

  it("offers no fix when no safe move exists", () => {
    const view = mount("switch (x) { default: a(); case 1: b(); break; }");
    const { from, to } = offsetsOf(view, "default");
    expect(javaDefaultNotLastCaseInSwitchFixes(view, from, to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("switch (x) { default: a(); break; case 1: b(); break; }");
    const { from, to } = offsetsOf(view, "default");
    const [fix] = javaDefaultNotLastCaseInSwitchFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("switch (x) { default: a(); break; case 1: b(); break; } // changed");
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("switch (x) { default: a(); break; case 1: b(); break; }", options);
      const { from, to } = offsetsOf(view, "default");
      expect(javaDefaultNotLastCaseInSwitchFixes(view, from, to)).toEqual([]);
    }
  });

  it("is not offered while the inspection is off, while the intention still is", () => {
    setEnabled(false);
    const view = mount("switch (x) { ¦default: a(); break; case 1: b(); break; }");
    const { from, to } = offsetsOf(view, "default");
    expect(javaDefaultNotLastCaseInSwitchFixes(view, from, to)).toEqual([]);
    expect(javaDefaultNotLastCaseInSwitchIntentions(view).map((a) => a.label)).toEqual([LABEL]);
  });
});

describe("in the Java semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("switch (x) { ¦default: a(); break; case 1: b(); break; }");
    const { from, to } = offsetsOf(view, "default");
    const semantics = languageSemantics("java")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, from, to).map((i) => i.id)).toEqual([INTENTION_ID]);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount("switch (x) { ¦default: a(); break; case 1: b(); break; }");
    const { from, to } = offsetsOf(view, "default");
    const python = languageSemantics("python")!;
    expect(python.intentions?.(view).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
    expect(python.quickFixes?.(view, from, to).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  it("reports defaults that are not last after a pause, and ignores the rest", async () => {
    const view = open(
      lines(
        "switch (a) {",
        "  default:",
        "    x();",
        "    break;",
        "  case 1:",
        "    y();",
        "    break;",
        "}",
        "switch (b) {",
        "  case 1:",
        "    y();",
        "    break;",
        "  default:",
        "    x();",
        "    break;",
        "}",
        "switch (c) { default -> a(); case 1 -> b(); }",
      ) + "\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: defaultRangeAfter(view, 0),
        severity: "warning",
        message: MESSAGE,
        source: "Java",
        code: JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION,
      },
      {
        range: defaultRangeAfter(view, view.state.doc.toString().indexOf("switch (c)")),
        severity: "warning",
        message: MESSAGE,
        source: "Java",
        code: JAVA_DEFAULT_NOT_LAST_CASE_IN_SWITCH_INSPECTION,
      },
    ]);
  });

  it("updates the problems after an edit and clears the one that was fixed", async () => {
    const view = open(
      lines(
        "switch (a) {",
        "  default:",
        "    x();",
        "    break;",
        "  case 1:",
        "    y();",
        "    break;",
        "}",
        "switch (b) {",
        "  default:",
        "    p();",
        "    break;",
        "  case 2:",
        "    q();",
        "    break;",
        "}",
      ) + "\n",
    );
    await settle();
    const doc = view.state.doc;
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    const first = rangeToOffsets(doc, diagnosticsFor(PATH)[0]!.range);
    void javaDefaultNotLastCaseInSwitchFixes(view, first.from, first.to)[0]!.run();
    expect(view.state.doc.toString()).toBe(
      lines(
        "switch (a) {",
        "  case 1:",
        "    y();",
        "    break;",
        "  default:",
        "    x();",
        "    break;",
        "}",
        "switch (b) {",
        "  default:",
        "    p();",
        "    break;",
        "  case 2:",
        "    q();",
        "    break;",
        "}",
      ) + "\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const text = view.state.doc.toString();
    const at = text.indexOf("default", text.indexOf("switch (b)"));
    expect(rangeToOffsets(view.state.doc, diagnosticsFor(PATH)[0]!.range)).toEqual({
      from: at,
      to: at + "default".length,
    });
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("switch (x) { default: a(); break; case 1: b(); break; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const text = view.state.doc.toString();
    const at = text.indexOf("default");
    expect(javaDefaultNotLastCaseInSwitchFixes(view, at, at + "default".length)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(javaDefaultNotLastCaseInSwitchFixes(view, at, at + "default".length)).toHaveLength(1);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    open("switch (x) { default: a(); break; case 1: b(); break; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("uses the severity its profile sets", async () => {
    setSeverity("error");
    open("switch (x) { default: a(); break; case 1: b(); break; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toMatchObject([
      {
        severity: "error",
        message: MESSAGE,
      },
    ]);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/A.java";
    open("switch (x) { default: a(); break; case 1: b(); break; }\n", { path });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });

  it("leaves diagnostics from other producers alone", async () => {
    const view = open("switch (x) { default: a(); break; case 1: b(); break; }\n");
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
    expect(messages()).toEqual(expect.arrayContaining(["Other problem", MESSAGE]));
    setEnabled(false);
    await settle();
    expect(messages()).toEqual(["Other problem"]);
  });
});
