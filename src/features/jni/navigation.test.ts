import { afterEach, describe, expect, it, vi } from "vitest";

const hoisted = vi.hoisted(() => ({
  parsed: 0,
  scanned: 0,
  language: "java",
  contributions: [] as { id: string; extensions: (ctx: unknown) => unknown }[],
  providers: [] as ((view: unknown, offset: number) => Promise<unknown>)[],
}));

vi.mock("@/editor/api", () => ({
  CONTRIBUTED_DEFINITION: "openideaDefinition",
  registerEditorContribution: (c: (typeof hoisted.contributions)[number]) => {
    hoisted.contributions.push(c);
    return () => {};
  },
  registerNavigationProvider: (p: (typeof hoisted.providers)[number]) => {
    hoisted.providers.push(p);
    return () => {};
  },
}));
vi.mock("@/editor/lsp/navigation", () => ({ locationItems: vi.fn(), navigateTo: vi.fn() }));
vi.mock("@/editor/lsp/popupStore", () => ({ caretAnchor: vi.fn(), openPopup: vi.fn() }));
vi.mock("@/editor/lsp/lsp", () => ({
  docOf: () => ({ language: hoisted.language, virtual: false, path: "/p/File" }),
}));
vi.mock("@/platform/ipc", () => ({ onIdeEvent: () => () => {} }));
vi.mock("@/platform/virtualDocs", () => ({ gitRevisionOf: () => null }));
vi.mock("./search", () => ({
  findCppTargets: async (symbol: string) => [{ symbol }],
  findJavaTargets: async (fqn: string, method: string) => [{ fqn, method }],
  invalidateJniCache: () => {},
}));
vi.mock("./names", async (importOriginal) => {
  const names = await importOriginal<typeof import("./names")>();
  return {
    ...names,
    parseJava: (text: string) => {
      hoisted.parsed += text.length;
      return names.parseJava(text);
    },
    scanJniSymbols: (text: string) => {
      hoisted.scanned += text.length;
      return names.scanJniSymbols(text);
    },
  };
});

import { EditorSelection, EditorState, type Extension, type TransactionSpec } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { javaLanguage } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { javaWithInjections } from "@/editor/core/cm/javaInjections";
import type { ContributedDefinition } from "@/editor/api";
import { javaNativeAt, jniSymbolAt, mangleJni, unmangleJni } from "./names";
import { activate } from "./navigation";

activate();
const contribution = hoisted.contributions.find((c) => c.id === "jni.navigation")!;
const provider = hoisted.providers[0]!;
const DEFINITION = "openideaDefinition";

const JAVA = `package org.example.native_demo;

import org.springframework.data.jpa.repository.Query;

/** An alternative layout; native in a comment. */
public class NativeBridge {
    @Query(value = "select native from t", nativeQuery = true)
    public static native void setPort(int port);
    public static int computePort() { return 42; }
    String s = "native";
    static class Inner {
        private native long open(String path);
    }
}
`;

/** A declaration whose name and parameter list are on different lines, after a long comment. */
const JAVA_SPLIT = `package p;

class C {
${"    // filler\n".repeat(400)}    native void foo
        (int a);
}
`;

const CPP = `#include <jni.h>
// Java_not_a_call is only a comment
JNIEXPORT void JNICALL
Java_org_example_native_1demo_NativeBridge_setPort(JNIEnv *env, jclass clazz, jint port) {
    Java_org_example_Other_helper (env);
}
`;

function editorState(doc: string, language: string, extra: Extension[] = []): EditorState {
  return EditorState.create({
    doc,
    extensions: [contribution.extensions({ language, virtual: false }) as Extension, history(), ...extra],
  });
}

/** Whether ⌘-click/Ctrl+B would take the JNI route at `pos`, as `probeNavigation` asks it. */
function navigable(state: EditorState, pos: number): boolean {
  return state
    .languageDataAt<ContributedDefinition>(DEFINITION, pos)
    .some((definition) => definition.canHandle?.(state, pos) ?? true);
}

const freshTrees = new Map<string, ReturnType<typeof javaLanguage.parser.parse>>();
const freshTree = (text: string) =>
  freshTrees.get(text) ?? freshTrees.set(text, javaLanguage.parser.parse(text)).get(text)!;

/** main's answer from a fresh full parse / symbol scan of the current text. */
function expected(state: EditorState, language: string, pos: number) {
  const text = state.doc.toString();
  if (language === "java") {
    if (!text.includes("native")) return null;
    const method = javaNativeAt(text, pos, freshTree(text));
    return method && { from: method.from, to: method.to, targets: [{ symbol: mangleJni(method.fqn) }] };
  }
  if (!text.includes("Java_")) return null;
  const symbol = jniSymbolAt(text, pos);
  const decoded = symbol && unmangleJni(symbol.symbol);
  return decoded ? { from: symbol.from, to: symbol.to, targets: [decoded] } : null;
}

/** Starts every check synchronously (the provider reads `hoisted.language` before it awaits). */
function expectSameEverywhere(state: EditorState, language: string): Promise<unknown> {
  hoisted.language = language;
  const checks: Promise<void>[] = [];
  for (let pos = 0; pos <= state.doc.length; pos++) {
    const want = expected(state, language, pos);
    expect(navigable(state, pos), `${language} at ${pos}`).toBe(want !== null);
    checks.push(provider({ state }, pos).then((got) => expect(got, `${language} at ${pos}`).toEqual(want)));
  }
  return Promise.all(checks);
}

describe("JNI language data", () => {
  it("does not parse the document when the editor queries language data", () => {
    const big = JAVA + "\n" + "class Filler { void f() { int a = 1; } }\n".repeat(2000);
    for (const [language, text] of [
      ["java", big],
      ["cpp", CPP + "int filler() { return 0; }\n".repeat(2000)],
    ] as const) {
      let state = editorState(text, language, language === "java" ? [javaWithInjections()] : []);
      hoisted.parsed = hoisted.scanned = 0;
      for (let i = 0; i < 20; i++) {
        state = state.update({ changes: { from: state.doc.length, insert: "x" } }).state;
        const pos = state.doc.length - 1;
        state.charCategorizer(pos)("x");
        state.languageDataAt("commentTokens", pos);
        state.languageDataAt("indentOnInput", pos);
      }
      expect(hoisted.parsed + hoisted.scanned, language).toBe(0);
      // Navigating parses once per document version, however many positions it asks about.
      for (let pos = 0; pos < 2000; pos += 7) navigable(state, pos);
      expect(hoisted.parsed + hoisted.scanned, language).toBe(state.doc.length);
    }
  });

  afterEach(() => vi.useRealTimers());

  it("parses once the user pauses, not while typing", () => {
    vi.useFakeTimers();
    const view = new EditorView({ state: editorState(JAVA, "java", [javaWithInjections()]) });
    hoisted.parsed = 0;
    for (let i = 0; i < 10; i++) {
      view.dispatch({ changes: { from: view.state.doc.length, insert: "x" } });
      vi.advanceTimersByTime(200);
    }
    expect(hoisted.parsed).toBe(0);
    vi.advanceTimersByTime(300);
    expect(hoisted.parsed).toBe(view.state.doc.length);
    // The first navigation after the pause finds the parse cached.
    expect(navigable(view.state, JAVA.indexOf("setPort"))).toBe(true);
    const parsed = hoisted.parsed;
    expect(parsed).toBe(view.state.doc.length);
    view.dispatch({ changes: { from: 0, insert: "x" } });
    view.destroy();
    vi.advanceTimersByTime(1000);
    expect(hoisted.parsed).toBe(parsed);
  });

  it("navigates from the same positions to the same targets as a full parse, in any editor mode", async () => {
    const checks: Promise<unknown>[] = [];
    for (const text of [JAVA, JAVA_SPLIT]) {
      checks.push(expectSameEverywhere(editorState(text, "java", [javaWithInjections()]), "java"));
      checks.push(expectSameEverywhere(editorState(text, "java"), "java"));
      // A languages/java.toml may keep the `java` id with another editor mode.
      checks.push(expectSameEverywhere(editorState(text, "java", [javascript()]), "java"));
    }
    checks.push(expectSameEverywhere(editorState(CPP, "cpp"), "cpp"));
    await Promise.all(checks);
  });

  it("follows edits, undo, multi-cursor changes and whole-document replacement", async () => {
    const checks: Promise<unknown>[] = [];
    for (const [language, text, extra] of [
      ["java", JAVA, [javaWithInjections()]],
      ["java", JAVA, []],
      ["cpp", CPP, []],
    ] as const) {
      let state = editorState(text, language, [...extra]);
      const native = language === "java" ? "native" : "Java_";
      const first = text.indexOf(native);
      const second = text.indexOf(native, first + 1);
      const steps: ((s: EditorState) => TransactionSpec)[] = [
        () => ({ changes: { from: first, to: first + native.length, insert: "static" } }),
        () => ({
          selection: EditorSelection.create([EditorSelection.cursor(0), EditorSelection.cursor(second)]),
          changes: [
            { from: 0, insert: "\n" },
            { from: second, insert: "  " },
          ],
        }),
        (s) => ({ changes: { from: 0, to: s.doc.length, insert: "class Empty {}\n" } }),
        (s) => ({ changes: { from: 0, to: s.doc.length, insert: text.replace("setPort", "set_Port") } }),
      ];
      for (const step of steps) {
        state = state.update(step(state)).state;
        checks.push(expectSameEverywhere(state, language));
      }
      for (let i = 0; i < steps.length; i++) {
        undo({ state, dispatch: (tr) => (state = tr.state) });
        checks.push(expectSameEverywhere(state, language));
      }
      expect(state.doc.toString()).toBe(text);
    }
    await Promise.all(checks);
  });
});
