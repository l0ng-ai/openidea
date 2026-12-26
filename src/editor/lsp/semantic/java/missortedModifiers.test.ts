import "./index";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Diagnostic, Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import { JAVA_MISSORTED_MODIFIERS_INSPECTION, inspectionOption } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { diagnosticsFor, setFileDiagnostics } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  DEFAULT_MISSORTED_MODIFIERS_OPTIONS,
  javaMissortedModifiersFixes,
  javaMissortedModifiersIntentions,
  missortedModifiers,
  missortedModifiersAt,
  missortedModifiersExtension,
  missortedModifiersOptions,
  type MissortedModifiersOptions,
} from "./missortedModifiers";

const ID = JAVA_MISSORTED_MODIFIERS_INSPECTION;
const INTENTION_ID = "java.sortModifiers";
const LABEL = "Sort modifiers";
const OPTION = "m_requireAnnotationsFirst";
const TYPE_USE_OPTION = "typeUseWithType";
const PATH = "/p/A.java";
const OTHER_PRODUCER = "other-producer";

const views: EditorView[] = [];

await ensureLanguageSemantics("java");
await ensureLanguageSemantics("python");

interface ProfileEntry {
  enabled?: boolean;
  severity?: string;
  options?: Record<string, boolean>;
}

/** Sets the inspection's entry in the default profile. */
function setProfile(entry: ProfileEntry = {}) {
  const profile = Object.keys(entry).length ? { [ID]: entry } : {};
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

const setEnabled = (enabled: boolean) => setProfile({ enabled });
const setSeverity = (severity: string) => setProfile({ severity });
const setOptions = (options: Record<string, boolean>) => setProfile({ options });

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
      ...(options.plugin ? [missortedModifiersExtension()] : []),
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
  const action = javaMissortedModifiersIntentions(view)[0];
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

function unmount(view: EditorView) {
  view.destroy();
  const at = views.indexOf(view);
  if (at >= 0) views.splice(at, 1);
}

const offsetsOf = (view: EditorView, needle: string, from = 0) => {
  const at = view.state.doc.toString().indexOf(needle, from);
  return { from: at, to: at + needle.length };
};

/** The parsed state of `code`, as the matcher sees it. */
function stateOf(code: string): EditorState {
  return completedSyntaxState(EditorState.create({ doc: code, extensions: [javaWithInjections()] }));
}

/** The findings reported for `code`. */
const findingsOf = (code: string, options?: MissortedModifiersOptions) =>
  missortedModifiers(stateOf(code), undefined, options);

/** `code` after sorting its one reported modifier list, or null when there isn't exactly one. */
function sorted(code: string, options?: MissortedModifiersOptions): string | null {
  const state = stateOf(code);
  const [found, ...rest] = missortedModifiers(state, undefined, options);
  if (!found?.change || rest.length) return null;
  return state.update({ changes: found.change }).state.doc.toString();
}

describe("missortedModifiers", () => {
  it.each([
    ["a field", "class A { private static final int X = 1; }"],
    ["a method", "class A { protected synchronized void m() {} }"],
    ["a class", "public abstract class A {}"],
    ["an interface", "public interface I {}"],
    ["an enum", "public enum E { A }"],
    ["a record", "public record R(int x) {}"],
    ["a sealed class", "public sealed class A permits B {}"],
    ["a non-sealed class", "public non-sealed class A {}"],
    ["a parameter", "class A { void m(final int x) {} }"],
    ["a local variable", "class A { void m() { final int x = 1; } }"],
    ["annotations first", "class A { @Deprecated public static final int X = 1; }"],
    ["a method annotation first", "class A { @Deprecated public void f() {} }"],
    ["several annotations first", "class A { @Deprecated @Override public final void f() {} }"],
    ["a type-adjacent annotation", "class A { public @Nullable String f() { return null; } }"],
    [
      "type-adjacent annotations after sorted keywords",
      "class A { public final @Nullable String f() { return null; } }",
    ],
  ])("accepts %s in canonical order", (_, code) => {
    expect(findingsOf(code)).toEqual([]);
  });

  it.each([
    [
      "public before static",
      "class A { static public final int X = 1; }",
      "class A { public static final int X = 1; }",
      "public static final",
    ],
    [
      "final before static",
      "class A { final static int X = 1; }",
      "class A { static final int X = 1; }",
      "static final",
    ],
    ["public before abstract", "abstract public class A {}", "public abstract class A {}", "public abstract"],
    [
      "public before default",
      "interface I { default public void m() {} }",
      "interface I { public default void m() {} }",
      "public default",
    ],
    [
      "synchronized before native",
      "class A { native synchronized void m(); }",
      "class A { synchronized native void m(); }",
      "synchronized native",
    ],
    [
      "transient before volatile",
      "class A { volatile transient int x; }",
      "class A { transient volatile int x; }",
      "transient volatile",
    ],
    ["public before strictfp", "strictfp public class A {}", "public strictfp class A {}", "public strictfp"],
    [
      "public before sealed",
      "sealed public class A permits B {}",
      "public sealed class A permits B {}",
      "public sealed",
    ],
    ["public before non-sealed", "non-sealed public class A {}", "public non-sealed class A {}", "public non-sealed"],
    [
      "public before static on a method",
      "class A { static public void m() {} }",
      "class A { public static void m() {} }",
      "public static",
    ],
  ])("reports %s", (_, code, expectedCode, expected) => {
    const state = stateOf(code);
    const [found, ...rest] = missortedModifiers(state);
    expect(rest).toEqual([]);
    expect(found?.expected).toBe(expected);
    expect(found?.change).not.toBeNull();
    expect(state.update({ changes: found!.change! }).state.doc.toString()).toBe(expectedCode);
  });

  it("records the modifier range, expected order and change", () => {
    const code = "class A { static public final int X = 1; }";
    const state = stateOf(code);
    const from = code.indexOf("static");
    const to = code.indexOf("final") + "final".length;
    expect(missortedModifiers(state)).toEqual([
      {
        from,
        to,
        expected: "public static final",
        change: { from, to, insert: "public static final" },
      },
    ]);
  });

  it("finds the reported modifier list containing a caret position", () => {
    const code = "class A { static public final int X = 1; }";
    const state = stateOf(code);
    const from = code.indexOf("static");
    const to = code.indexOf("final") + "final".length;
    for (const pos of [from, from + 1, code.indexOf("public"), code.indexOf("public") + 3, code.indexOf("final"), to]) {
      expect(missortedModifiersAt(state, pos)?.expected).toBe("public static final");
    }
    expect(missortedModifiersAt(state, from - 1)).toBeNull();
    expect(missortedModifiersAt(state, to + 1)).toBeNull();
    expect(missortedModifiersAt(state, 0)).toBeNull();
    expect(missortedModifiersAt(state, code.length)).toBeNull();
  });

  it("sorts every modifier list in one pass", () => {
    const code =
      "class A {\n" +
      "  static public final int X = 1;\n" +
      "  static abstract class B {}\n" +
      "  public @Deprecated void f() {}\n" +
      "}\n";
    const state = stateOf(code);
    const found = missortedModifiers(state);
    expect(found.map((item) => item.expected)).toEqual([
      "public static final",
      "abstract static",
      "@Deprecated public",
    ]);
    expect(state.update({ changes: found.map((item) => item.change!) }).state.doc.toString()).toBe(
      "class A {\n" +
        "  public static final int X = 1;\n" +
        "  abstract static class B {}\n" +
        "  @Deprecated public void f() {}\n" +
        "}\n",
    );
  });
});

describe("annotations", () => {
  it.each([
    [
      "a method annotation after a keyword",
      "class A { public @Deprecated void f() {} }",
      "class A { @Deprecated public void f() {} }",
      "@Deprecated public",
    ],
    [
      "an annotation after several keywords",
      "class A { public static @Deprecated void f() {} }",
      "class A { @Deprecated public static void f() {} }",
      "@Deprecated public static",
    ],
    [
      "a method annotation before type parameters",
      "class A { public @Deprecated <T> void f() {} }",
      "class A { @Deprecated public <T> void f() {} }",
      "@Deprecated public",
    ],
    [
      "a class annotation after a keyword",
      "public @Deprecated class A {}",
      "@Deprecated public class A {}",
      "@Deprecated public",
    ],
    [
      "a constructor annotation",
      "class A { public @Deprecated A() {} }",
      "class A { @Deprecated public A() {} }",
      "@Deprecated public",
    ],
    [
      "several annotations after a keyword",
      "class A { public @B @A static final void f() {} }",
      "class A { @B @A public static final void f() {} }",
      "@B @A public static final",
    ],
  ])("moves %s before the keywords", (_, code, expectedCode, expected) => {
    const state = stateOf(code);
    const [found, ...rest] = missortedModifiers(state);
    expect(rest).toEqual([]);
    expect(found?.expected).toBe(expected);
    expect(state.update({ changes: found!.change! }).state.doc.toString()).toBe(expectedCode);
  });

  it("sorts only keyword modifiers when an annotation is directly before a type", () => {
    const code = "class A { static public @Nullable String f() { return null; } }";
    const state = stateOf(code);
    const [found, ...rest] = missortedModifiers(state);
    expect(rest).toEqual([]);
    expect(found).toMatchObject({ expected: "public static @Nullable" });
    expect(state.update({ changes: found!.change! }).state.doc.toString()).toBe(
      "class A { public static @Nullable String f() { return null; } }",
    );
  });

  it.each([
    ["a field", "class A { public @Deprecated int X; }"],
    ["a primitive method return type", "class A { public @Nullable int f() { return 0; } }"],
    ["a parameter", "class A { void m(final @Nullable String s) {} }"],
    ["a local variable", "class A { void m() { final @Nullable String s = null; } }"],
    ["a record component", "record R(final @Nullable String s) {}"],
    ["a catch parameter", "class A { void m() { try {} catch (final @Nullable Exception e) {} } }"],
    ["a for-each variable", "class A { void m(String[] xs) { for (final @Nullable String s : xs) {} } }"],
  ])("leaves a type-adjacent annotation alone on %s", (_, code) => {
    expect(findingsOf(code)).toEqual([]);
  });

  it.each([
    ["a block comment between keywords", "class A { static /* c */ public int X = 1; }"],
    ["a line comment between keywords", "class A { static // c\n  public int X = 1; }"],
    ["a comment between an annotation and a keyword", "class A { public /* c */ @Deprecated void f() {} }"],
  ])("skips modifier lists with %s", (_, code) => {
    expect(findingsOf(code)).toEqual([]);
    expect(sorted(code)).toBeNull();
  });

  it("offers no fix when no safe reordering exists", () => {
    const state = stateOf("class A { public @Nullable String f() { return null; } }");
    expect(missortedModifiers(state)).toEqual([]);
    expect(replace("class A { public @¦Nullable String f() { return null; } }")).toBeNull();
  });
});

describe("Check annotation order", () => {
  const off: MissortedModifiersOptions = { requireAnnotationsFirst: false, typeUseWithType: false };

  it("does not require annotations before keywords when off", () => {
    expect(findingsOf("class A { public @Deprecated void f() {} }", off)).toEqual([]);
    expect(findingsOf("class A { public final @Nullable String f() { return null; } }", off)).toEqual([]);
  });

  it("sorts only keyword slots and keeps annotations in place when off", () => {
    const code = "class A { final public @Deprecated void f() {} }";
    const state = stateOf(code);
    const [found, ...rest] = missortedModifiers(state, undefined, off);
    expect(rest).toEqual([]);
    expect(found?.expected).toBe("public final @Deprecated");
    expect(state.update({ changes: found!.change! }).state.doc.toString()).toBe(
      "class A { public final @Deprecated void f() {} }",
    );
    expect(findingsOf("class A { public @Deprecated final void f() {} }", off)).toEqual([]);
  });

  it("keeps the conservative rule when typeUseWithType is on", () => {
    const withTypeUse: MissortedModifiersOptions = { requireAnnotationsFirst: true, typeUseWithType: true };
    expect(findingsOf("class A { public @Nullable String f() { return null; } }", withTypeUse)).toEqual([]);
    expect(sorted("class A { public @Deprecated void f() {} }", withTypeUse)).toBe(
      "class A { @Deprecated public void f() {} }",
    );
  });
});

describe("Sort modifiers", () => {
  it.each([
    ["multiple spaces", "class A { static   public final int X = 1; }", "class A { public   static final int X = 1; }"],
    ["tabs", "class A {\tstatic\tpublic\tint X = 1; }", "class A {\tpublic\tstatic\tint X = 1; }"],
    [
      "a multi-line modifier list",
      ["class A {", "  static", "  public", "  final int X = 1;", "}"].join("\n"),
      ["class A {", "  public", "  static", "  final int X = 1;", "}"].join("\n"),
    ],
    [
      "a multi-line annotation list",
      ["class A {", "  public", "  @Deprecated", "  void f() {}", "}"].join("\n"),
      ["class A {", "  @Deprecated", "  public", "  void f() {}", "}"].join("\n"),
    ],
  ])("preserves the whitespace with %s", (_, code, expected) => {
    expect(sorted(code)).toBe(expected);
    expect(findingsOf(expected)).toEqual([]);
  });

  it("is idempotent", () => {
    const code = "class A { static public final @Deprecated void f() {} }";
    const once = sorted(code);
    expect(once).toBe("class A { @Deprecated public static final void f() {} }");
    expect(sorted(once!)).toBeNull();
    expect(findingsOf(once!)).toEqual([]);
  });

  it("sorts keyword modifiers in place when an annotation is directly before a type", () => {
    const code = "class A { static public @Nullable String f() { return null; } }";
    const once = sorted(code);
    expect(once).toBe("class A { public static @Nullable String f() { return null; } }");
    expect(sorted(once!)).toBeNull();
  });

  it("offers the action at the caret with its label and quick-fix mark", () => {
    const view = mount("class A { static ¦public final int X = 1; }");
    const [action, ...rest] = javaMissortedModifiersIntentions(view);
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
    ["the first modifier", "class A { ¦static public final int X = 1; }"],
    ["a middle modifier", "class A { static ¦public final int X = 1; }"],
    ["the last modifier", "class A { static public final¦ int X = 1; }"],
    ["an annotation after a keyword", "class A { public ¦@Deprecated void f() {} }"],
    ["the end of an annotation after a keyword", "class A { public @Deprecated¦ void f() {} }"],
  ])("is offered with the caret on %s", (_, code) => {
    expect(replace(code)).toEqual(
      code.includes("@Deprecated")
        ? "class A { @Deprecated public void f() {} }"
        : "class A { public static final int X = 1; }",
    );
  });

  it("isn't offered away from a missorted modifier list", () => {
    expect(replace("class A { static public final int X = 1; }¦")).toBeNull();
    expect(replace("class A { static public final ¦int X = 1; }")).toBeNull();
    expect(replace("class A { public static final int X = 1; }¦")).toBeNull();
    expect(replace("class A { void m() { ¦foo(); } }")).toBeNull();
    expect(replace("class A { public @Nullable String f() { return null; } }¦")).toBeNull();
  });

  it("leaves the caret at the start of the sorted modifier list", () => {
    const view = mount("class A { static public ¦final int X = 1; }");
    void javaMissortedModifiersIntentions(view)[0]!.run();
    expect(view.state.doc.toString()).toBe("class A { public static final int X = 1; }");
    const { head } = view.state.selection.main;
    expect(view.state.sliceDoc(0, head)).toBe("class A { ");
    expect(view.state.sliceDoc(head)).toBe("public static final int X = 1; }");
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      expect(javaMissortedModifiersIntentions(mount("class A { static ¦public final int X = 1; }", options))).toEqual(
        [],
      );
    }
    expect(javaMissortedModifiersIntentions(mount("class A { static ¦public¦ final int X = 1; }"))).toEqual([]);
    expect(
      javaMissortedModifiersIntentions(mount("class A { static public final¦ int X = 1; }")).map((a) => a.label),
    ).toEqual([LABEL]);
  });

  it("aborts when the document changed while the action waited", () => {
    const view = mount("class A { static ¦public final int X = 1; }");
    const action = javaMissortedModifiersIntentions(view)[0]!;
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void action.run();
    expect(view.state.doc.toString()).toBe("class A { static public final int X = 1; } // changed");
  });

  it("aborts when the caret moved away while the action waited", () => {
    const view = mount("class A { static ¦public final int X = 1; }");
    const action = javaMissortedModifiersIntentions(view)[0]!;
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    void action.run();
    expect(view.state.doc.toString()).toBe("class A { static public final int X = 1; }");
  });

  it("honors the profile option at the caret", () => {
    setOptions({ [OPTION]: false });
    expect(replace("class A { public ¦@Deprecated void f() {} }")).toBeNull();
    expect(replace("class A { final public ¦@Deprecated void f() {} }")).toBe(
      "class A { public final @Deprecated void f() {} }",
    );
  });
});

describe("quick fixes", () => {
  it("fixes the modifier list of a diagnostic range", () => {
    const view = mount("class A { static public final int X = 1; }");
    const { from, to } = offsetsOf(view, "static public final");
    const [fix, ...rest] = javaMissortedModifiersFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({
      id: INTENTION_ID,
      label: LABEL,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
    });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A { public static final int X = 1; }");
  });

  it("fixes an annotation list", () => {
    const view = mount("class A { public @Deprecated void f() {} }");
    const { from, to } = offsetsOf(view, "public @Deprecated");
    const [fix, ...rest] = javaMissortedModifiersFixes(view, from, to);
    expect(rest).toEqual([]);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A { @Deprecated public void f() {} }");
  });

  it("returns a fix for each list in a wider range, and none for other code", () => {
    const code = "class A { static public final int X = 1; static public final int Y = 2; }";
    const view = mount(code);
    const start = code.indexOf("static");
    expect(javaMissortedModifiersFixes(view, start, code.length).map((f) => f.label)).toEqual([LABEL, LABEL]);
    const unrelated = offsetsOf(view, "class A");
    expect(javaMissortedModifiersFixes(view, unrelated.from, unrelated.to)).toEqual([]);
  });

  it("fixes only the list a narrow range names", () => {
    const view = mount("class A { static public final int X = 1; static public final int Y = 2; }");
    const text = view.state.doc.toString();
    const second = text.lastIndexOf("static public final");
    const [fix, ...rest] = javaMissortedModifiersFixes(view, second, second + "static public final".length);
    expect(rest).toEqual([]);
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A { static public final int X = 1; public static final int Y = 2; }");
  });

  it("honors the profile option", () => {
    setOptions({ [OPTION]: false });
    const view = mount("class A { final public @Deprecated void f() {} }");
    const { from, to } = offsetsOf(view, "final public @Deprecated");
    const [fix] = javaMissortedModifiersFixes(view, from, to);
    expect(fix).toBeDefined();
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A { public final @Deprecated void f() {} }");
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("class A { static public final int X = 1; }");
    const { from, to } = offsetsOf(view, "static public final");
    const [fix] = javaMissortedModifiersFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A { static public final int X = 1; } // changed");
  });

  it("is not offered in a read-only editor or file", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("class A { static public final int X = 1; }", options);
      const { from, to } = offsetsOf(view, "static public final");
      expect(javaMissortedModifiersFixes(view, from, to)).toEqual([]);
    }
  });

  it("is not offered while the inspection is off, while the intention still is", () => {
    setEnabled(false);
    const view = mount("class A { static ¦public final int X = 1; }");
    const { from, to } = offsetsOf(view, "static public final");
    expect(javaMissortedModifiersFixes(view, from, to)).toEqual([]);
    expect(javaMissortedModifiersIntentions(view).map((a) => a.label)).toEqual([LABEL]);
  });
});

describe("options", () => {
  it("uses the JetBrains option defaults", () => {
    expect(DEFAULT_MISSORTED_MODIFIERS_OPTIONS).toEqual({ requireAnnotationsFirst: true, typeUseWithType: false });
    expect(inspectionOption({}, ID, OPTION)).toBe(true);
    expect(inspectionOption({}, ID, TYPE_USE_OPTION)).toBe(false);
    expect(missortedModifiersOptions({})).toEqual(DEFAULT_MISSORTED_MODIFIERS_OPTIONS);
  });

  it("reads the options from the profile", () => {
    const profile = { [ID]: { options: { [OPTION]: false, [TYPE_USE_OPTION]: true } } };
    expect(missortedModifiersOptions(profile)).toEqual({ requireAnnotationsFirst: false, typeUseWithType: true });
  });
});

describe("in the Java semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("class A { static ¦public final int X = 1; }");
    const found = missortedModifiers(view.state)[0]!;
    const semantics = languageSemantics("java")!;
    expect(semantics.intentions!(view).map((i) => i.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, found.from, found.to).map((i) => i.id)).toContain(INTENTION_ID);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount("class A { static ¦public final int X = 1; }");
    const found = missortedModifiers(view.state)[0]!;
    const python = languageSemantics("python")!;
    expect(python.intentions?.(view).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
    expect(python.quickFixes?.(view, found.from, found.to).map((i) => i.id) ?? []).not.toContain(INTENTION_ID);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  const rangeOfFinding = (view: EditorView, index = 0) => {
    const found = missortedModifiers(view.state)[index]!;
    return offsetsToRange(view.state.doc, found.from, found.to);
  };

  it("reports missorted modifier lists after a pause, and ignores canonical ones", async () => {
    const view = open(
      "class A {\n" +
        "  static public final int X = 1;\n" +
        "  public @Deprecated void f() {}\n" +
        "  public static final int Y = 2;\n" +
        "}\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: rangeOfFinding(view, 0),
        severity: "hint",
        message: "Missorted modifiers public static final",
        source: "Java",
        code: ID,
      },
      {
        range: rangeOfFinding(view, 1),
        severity: "hint",
        message: "Missorted modifiers @Deprecated public",
        source: "Java",
        code: ID,
      },
    ]);
  });

  it("waits for a pause before reporting", async () => {
    open("class A { static public final int X = 1; }\n");
    expect(diagnosticsFor(PATH)).toEqual([]);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("updates the problems after an edit and clears the fixed list", async () => {
    const view = open("class A {\n  static public final int X = 1;\n  static public final int Y = 2;\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(2);
    const first = rangeToOffsets(view.state.doc, diagnosticsFor(PATH)[0]!.range);
    void javaMissortedModifiersFixes(view, first.from, first.to)[0]!.run();
    expect(view.state.doc.toString()).toBe(
      "class A {\n  public static final int X = 1;\n  static public final int Y = 2;\n}\n",
    );
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const remaining = view.state.doc.toString().indexOf("static public final");
    expect(rangeToOffsets(view.state.doc, diagnosticsFor(PATH)[0]!.range)).toEqual({
      from: remaining,
      to: remaining + "static public final".length,
    });
  });

  it("honors Check annotation order", async () => {
    open("class A { public @Deprecated void f() {} }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setOptions({ [OPTION]: false });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setOptions({ [OPTION]: true });
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("leaves the conservative rule in place when typeUseWithType is on", async () => {
    open(
      "class A {\n" + "  public @Nullable String f() { return null; }\n" + "  public @Deprecated void g() {}\n" + "}\n",
    );
    setOptions({ [TYPE_USE_OPTION]: true });
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(diagnosticsFor(PATH)[0]?.message).toBe("Missorted modifiers @Deprecated public");
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("class A { static public final int X = 1; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setEnabled(false);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const found = missortedModifiers(view.state)[0]!;
    expect(javaMissortedModifiersFixes(view, found.from, found.to)).toEqual([]);
    setEnabled(true);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(javaMissortedModifiersFixes(view, found.from, found.to)).toHaveLength(1);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    open("class A { static public final int X = 1; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("reports at hint severity by default and uses the severity its profile sets", async () => {
    open("class A { static public final int X = 1; }\n");
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("hint");
    setSeverity("warning");
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("warning");
    setSeverity("error");
    await settle();
    expect(diagnosticsFor(PATH)[0]?.severity).toBe("error");
  });

  it.each([
    ["a read-only file", { readOnly: true }],
    ["a read-only editor", { stateReadOnly: true }],
  ])("still publishes diagnostics in %s but offers no fix", async (_, options) => {
    const view = open("class A { static ¦public final int X = 1; }\n", options);
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const found = missortedModifiers(view.state)[0]!;
    expect(javaMissortedModifiersFixes(view, found.from, found.to)).toEqual([]);
    expect(javaMissortedModifiersIntentions(view)).toEqual([]);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/A.java";
    open("class A { static public final int X = 1; }\n", { path });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });

  it("cancels a pending report when destroyed", async () => {
    const view = open("class A { static public final int X = 1; }\n");
    unmount(view);
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("clears published diagnostics when destroyed", async () => {
    const view = open("class A { static public final int X = 1; }\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    unmount(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("leaves diagnostics from other producers alone", async () => {
    const view = open("class A { static public final int X = 1; }\n");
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
    expect(messages()).toEqual(expect.arrayContaining(["Other problem", "Missorted modifiers public static final"]));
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
  });
});
