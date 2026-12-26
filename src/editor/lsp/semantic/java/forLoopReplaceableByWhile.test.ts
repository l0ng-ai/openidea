import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureSyntaxTree } from "@codemirror/language";
import { java } from "@codemirror/lang-java";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { Settings } from "@/bindings";
import type { EditorDocContext } from "@/editor/api";
import { JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { diagnosticsFor } from "../../diagnostics";
import { lspExtensions } from "../../index";
import { lspDoc } from "../../lsp";
import { offsetsToRange, rangeToOffsets } from "../../positions";
import { ensureLanguageSemantics, languageSemantics } from "../languages";
import {
  forLoopReplaceableByWhileExtension,
  forLoopReplaceableByWhileFixes,
  forLoopReplaceableByWhileIntentions,
  forLoopsReplaceableByWhile,
} from "./forLoopReplaceableByWhile";

const ID = JAVA_FOR_LOOP_REPLACEABLE_BY_WHILE_INSPECTION;
const INTENTION_ID = "java.replaceForWithWhile";
const MESSAGE = "for loop statement may be replace by 'while' loop";
const LABEL = "Replace with 'while'";
const PATH = "/p/a.java";

const views: EditorView[] = [];

await ensureLanguageSemantics("java");
await ensureLanguageSemantics("python");

/** Sets the inspection's overrides in the default profile. */
function setProfile(options: { enabled?: boolean; ignoreInfinite?: boolean } = {}) {
  const entry: { enabled?: boolean; options?: Record<string, boolean> } = {};
  if (options.enabled !== undefined) entry.enabled = options.enabled;
  if (options.ignoreInfinite !== undefined) entry.options = { m_ignoreLoopsWithoutConditions: options.ignoreInfinite };
  const profile = Object.keys(entry).length ? { [ID]: entry } : {};
  const inspections = { profile: "default", default: profile, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
}

beforeEach(() => useProject.setState({ settings: null }));
afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  useProject.setState({ settings: null });
  vi.useRealTimers();
});

interface MountOptions {
  readOnly?: boolean;
  stateReadOnly?: boolean;
  language?: Extension;
  path?: string;
  languageId?: string;
  plugin?: boolean;
}

/** A view of `marked` with the caret at `¦`; a second `¦` ends a selection. */
function mount(marked: string, options: MountOptions = {}) {
  const parts = marked.split("¦");
  const languageId = options.languageId ?? "java";
  const ctx: EditorDocContext = {
    doc: 3,
    path: options.path ?? PATH,
    language: languageId,
    uiMode: languageId,
    readOnly: options.readOnly ?? false,
  };
  const anchor = parts[0]!.length;
  const state = EditorState.create({
    doc: parts.join(""),
    selection: { anchor, head: parts.length > 2 ? anchor + parts[1]!.length : anchor },
    extensions: [
      lspDoc.of(ctx),
      options.language ?? java(),
      ...(options.plugin ? [forLoopReplaceableByWhileExtension()] : []),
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
  const action = forLoopReplaceableByWhileIntentions(view)[0];
  if (!action) return null;
  void action.run();
  return view.state.doc.toString();
}

const offsetsOf = (view: EditorView, needle: string) => {
  const from = view.state.doc.toString().indexOf(needle);
  return { from, to: from + needle.length };
};

const keywordOf = (view: EditorView, needle: string) => {
  const { from } = offsetsOf(view, needle);
  return { from, to: from + 3 };
};

const needleRange = (view: EditorView, needle: string) => {
  const { from, to } = offsetsOf(view, needle);
  return offsetsToRange(view.state.doc, from, to);
};

/** The parsed state of `code`, as the matcher sees it. */
function stateOf(code: string): EditorState {
  const state = EditorState.create({ doc: code, extensions: [java()] });
  ensureSyntaxTree(state, state.doc.length, 5000);
  return state.update({}).state;
}

const loopsOf = (code: string, ignoreInfinite?: boolean) =>
  forLoopsReplaceableByWhile(stateOf(code), undefined, ignoreInfinite);

/** The rewritten code when `code` holds exactly one reported loop with a fix, or null. */
function rewritten(code: string, ignoreInfinite = true): string | null {
  const state = stateOf(code);
  const [found, ...rest] = forLoopsReplaceableByWhile(state, undefined, ignoreInfinite);
  if (!found || rest.length || !found.rewrite) return null;
  const { from, to, insert } = found.rewrite;
  return state.update({ changes: { from, to, insert } }).state.doc.toString();
}

describe("forLoopsReplaceableByWhile", () => {
  it("finds loops with no initializer or update and their condition", () => {
    const code = "class A { void m() { for (; it.hasNext(); ) { use(); } for (; i < n; ) i++; } }";
    const found = loopsOf(code);
    expect(found.map((loop) => loop.condition)).toEqual(["it.hasNext()", "i < n"]);
    expect(found.map((loop) => code.slice(loop.keyword.from, loop.keyword.to))).toEqual(["for", "for"]);
    expect(found.map((loop) => code.slice(loop.from, loop.to))).toEqual([
      "for (; it.hasNext(); ) { use(); }",
      "for (; i < n; ) i++;",
    ]);
  });

  it.each([
    ["a declaration initializer and update", "for (int i = 0; i < n; i++) {}"],
    ["a declaration initializer only", "for (int i = 0; ; ) {}"],
    ["a declaration initializer and update only", "for (int i = 0; ; i++) {}"],
    ["an update only", "for (; ; i++) {}"],
    ["an expression initializer", "for (i = 0; i < n; ) {}"],
    ["an expression initializer only", "for (i = 0; ; ) {}"],
    ["several initializer expressions", "for (i = 0, j = 0; ; ) {}"],
    ["an initializer and update", "for (i = 0; i < n; i++) {}"],
    ["an enhanced for loop", "for (String s : xs) {}"],
    ["a while loop", "while (cond) {}"],
    ["a do-while loop", "do {} while (cond);"],
  ])("leaves %s alone", (_, code) => {
    expect(loopsOf(code)).toEqual([]);
  });

  it("ignores for loops without a condition or with a true condition by default", () => {
    expect(loopsOf("for (;;) {}")).toEqual([]);
    expect(loopsOf("for (; true; ) {}")).toEqual([]);
    expect(loopsOf("for (; (true); ) {}")).toEqual([]);
    expect(loopsOf("for (; false; ) {}").map((loop) => loop.condition)).toEqual(["false"]);
  });

  it("reports infinite loops when the option is off", () => {
    expect(loopsOf("for (;;) {}", false).map((loop) => loop.condition)).toEqual(["true"]);
    expect(loopsOf("for (; true; ) {}", false).map((loop) => loop.condition)).toEqual(["true"]);
    expect(loopsOf("for (; (true); ) {}", false).map((loop) => loop.condition)).toEqual(["(true)"]);
  });

  it.each([
    ["before the first semicolon", "for (/* c */ ; cond; ) {}"],
    ["after the condition", "for (; cond /* c */; ) {}"],
    ["between for and the parenthesis", "for /* c */ (; cond; ) {}"],
    ["before the closing parenthesis", "for (; cond; /* c */ ) {}"],
  ])("reports a loop with a header comment %s, without a fix", (_, code) => {
    const [found, ...rest] = loopsOf(code);
    expect(rest).toEqual([]);
    expect(found?.condition).toBe("cond");
    expect(found?.rewrite).toBeNull();
  });
});

describe("the while rewrite", () => {
  it.each([
    [
      "a braced single-line body",
      "class A { void m() { for (; it.hasNext(); ) { use(); } } }",
      "class A { void m() { while (it.hasNext()) { use(); } } }",
    ],
    [
      "a braced multi-line body",
      "class A {\n  void m() {\n    for (; it.hasNext(); ) {\n      use();\n    }\n  }\n}",
      "class A {\n  void m() {\n    while (it.hasNext()) {\n      use();\n    }\n  }\n}",
    ],
    [
      "a comment in a braced body",
      "class A {\n  void m() {\n    for (; c; ) {\n      // note\n      x();\n    }\n  }\n}",
      "class A {\n  void m() {\n    while (c) {\n      // note\n      x();\n    }\n  }\n}",
    ],
    ["an unbraced single-line body", "for (; i < n; ) i++;", "while (i < n) { i++; }"],
    [
      "an unbraced body on the next line",
      "class A {\n  void m() {\n    for (; i < n; )\n      i++;\n  }\n}",
      "class A {\n  void m() {\n    while (i < n) {\n      i++;\n    }\n  }\n}",
    ],
    [
      "an unbraced multi-line if body",
      "class A {\n  void m() {\n    for (; c; ) if (a) {\n      x();\n    }\n  }\n}",
      "class A {\n  void m() {\n    while (c) {\n      if (a) {\n        x();\n      }\n    }\n  }\n}",
    ],
    ["an empty body", "for (; cond; );", "while (cond) {}"],
    ["an empty body on the next line", "for (; cond; )\n  ;", "while (cond) {}"],
    ["a comment inside the condition", "for (; a /* c */ && b; ) { x(); }", "while (a /* c */ && b) { x(); }"],
    ["a comment after the closing parenthesis", "for (; cond; ) /* c */ { x(); }", "while (cond) /* c */ { x(); }"],
    ["a block comment before an unbraced body", "for (; cond; ) /* c */ x();", "while (cond) { /* c */ x(); }"],
  ])("rewrites %s", (_, code, expected) => {
    expect(rewritten(code)).toBe(expected);
  });

  it("rewrites infinite loops only when they are reported", () => {
    expect(rewritten("for (;;) {}", false)).toBe("while (true) {}");
    expect(rewritten("for (; true; ) {}", false)).toBe("while (true) {}");
    expect(rewritten("for (;;) {}")).toBeNull();
    expect(rewritten("for (; true; ) {}")).toBeNull();
    expect(rewritten("for (; (true); ) {}", false)).toBe("while ((true)) {}");
  });

  it("leaves a loop without a rewrite when a comment would be lost", () => {
    expect(rewritten("for (/* c */ ; cond; ) {}")).toBeNull();
    expect(rewritten("for (; cond; ) /* c */\n  x();")).toBeNull();
  });

  it("keeps the lines of a text block body as written", () => {
    const code = [
      "class A {",
      "  void m() {",
      "    for (; c; )",
      '      String s = """',
      "        a",
      "        b",
      '        """;',
      "  }",
      "}",
    ].join("\n");
    expect(rewritten(code)).toBe(
      [
        "class A {",
        "  void m() {",
        "    while (c) {",
        '      String s = """',
        "        a",
        "        b",
        '        """;',
        "    }",
        "  }",
        "}",
      ].join("\n"),
    );
  });
});

describe("Replace with 'while'", () => {
  it("offers the action at the caret with its label and icon, and no quick-fix mark", () => {
    const view = mount("class A { void m() { ¦for (; it.hasNext(); ) { use(); } } }");
    const [action, ...rest] = forLoopReplaceableByWhileIntentions(view);
    expect(rest).toEqual([]);
    expect(action).toMatchObject({ id: INTENTION_ID, label: LABEL, icon: "bulb" });
    expect(action?.quickFix).toBeUndefined();
  });

  it.each([
    ["the for keyword", "class A { void m() { ¦for (; it.hasNext(); ) { use(); } } }"],
    ["the condition", "class A { void m() { for (; it.¦hasNext(); ) { use(); } } }"],
    ["the body", "class A { void m() { for (; it.hasNext(); ) { use(¦); } } }"],
    ["the end of the loop", "class A { void m() { for (; it.hasNext(); ) { use(); }¦ } }"],
  ])("is offered with the caret on %s", (_, code) => {
    expect(replace(code)).toBe("class A { void m() { while (it.hasNext()) { use(); } } }");
  });

  it("isn't offered away from a reported loop or when its fix is blocked", () => {
    expect(replace("class A { void m() { ¦int x = 1; } }")).toBeNull();
    expect(replace("class A { void m() { ¦for (/* c */ ; cond; ) { use(); } } }")).toBeNull();
    expect(replace("class A { void m() { ¦for (;;) { use(); } } }")).toBeNull();
    expect(replace("class A { void m() { ¦for (; true; ) { use(); } } }")).toBeNull();
    expect(replace("class A { void m() { ¦for (int i = 0; i < n; i++) { use(); } } }")).toBeNull();
  });

  it("is offered for infinite loops when the option is off", () => {
    setProfile({ ignoreInfinite: false });
    expect(replace("class A { void m() { ¦for (;;) { use(); } } }")).toBe(
      "class A { void m() { while (true) { use(); } } }",
    );
    expect(replace("class A { void m() { ¦for (; true; ) { use(); } } }")).toBe(
      "class A { void m() { while (true) { use(); } } }",
    );
  });

  it("needs an editable file and an empty selection", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("class A { void m() { ¦for (; it.hasNext(); ) { use(); } } }", options);
      expect(forLoopReplaceableByWhileIntentions(view)).toEqual([]);
    }
    expect(
      forLoopReplaceableByWhileIntentions(mount("class A { void m() { for (; it.¦hasNext¦(); ) { use(); } } }")),
    ).toEqual([]);
  });

  it("aborts when the document changed while the action waited", () => {
    const view = mount("class A { void m() { for (; it.¦hasNext(); ) { use(); } } }");
    const action = forLoopReplaceableByWhileIntentions(view)[0]!;
    view.dispatch({ changes: { from: 0, insert: " " } });
    void action.run();
    expect(view.state.doc.toString()).toBe(" class A { void m() { for (; it.hasNext(); ) { use(); } } }");
  });
});

describe("quick fixes", () => {
  it("fixes the loop of a diagnostic range", () => {
    const view = mount("class A { void m() { for (; it.hasNext(); ) { use(); } } }");
    const { from, to } = keywordOf(view, "for");
    const [fix, ...rest] = forLoopReplaceableByWhileFixes(view, from, to);
    expect(rest).toEqual([]);
    expect(fix).toMatchObject({ id: INTENTION_ID, label: LABEL, icon: "bulb", quickFix: true, emphasis: true });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A { void m() { while (it.hasNext()) { use(); } } }");
  });

  it("returns a fix for each loop in a wider range, and none for other code", () => {
    const view = mount("class A { void m() { for (; a; ) { x(); } for (; b; ) { y(); } } }");
    const start = offsetsOf(view, "for (; a; )").from;
    const end = offsetsOf(view, "for (; b; )").to;
    expect(forLoopReplaceableByWhileFixes(view, start, end).map((fix) => fix.label)).toEqual([LABEL, LABEL]);
    expect(forLoopReplaceableByWhileFixes(view, 0, "class A".length)).toEqual([]);
  });

  it("is not offered in a read-only editor or file, with the inspection off, or for a header comment", () => {
    for (const options of [{ readOnly: true }, { stateReadOnly: true }]) {
      const view = mount("class A { void m() { for (; a; ) { x(); } } }", options);
      const { from, to } = keywordOf(view, "for");
      expect(forLoopReplaceableByWhileFixes(view, from, to)).toEqual([]);
    }
    setProfile({ enabled: false });
    const disabled = mount("class A { void m() { for (; a; ) { x(); } } }");
    const keyword = keywordOf(disabled, "for");
    expect(forLoopReplaceableByWhileFixes(disabled, keyword.from, keyword.to)).toEqual([]);
    useProject.setState({ settings: null });
    const commented = mount("class A { void m() { for (/* c */ ; a; ) { x(); } } }");
    const commentedKeyword = keywordOf(commented, "for");
    expect(forLoopReplaceableByWhileFixes(commented, commentedKeyword.from, commentedKeyword.to)).toEqual([]);
  });

  it("aborts when the document changed while the fix waited", () => {
    const view = mount("class A { void m() { for (; a; ) { x(); } } }");
    const { from, to } = keywordOf(view, "for");
    const [fix] = forLoopReplaceableByWhileFixes(view, from, to);
    view.dispatch({ changes: { from: view.state.doc.length, insert: " // changed" } });
    void fix!.run();
    expect(view.state.doc.toString()).toBe("class A { void m() { for (; a; ) { x(); } } } // changed");
  });
});

describe("in the Java semantics", () => {
  it("contributes the intentions and quick fixes", () => {
    const view = mount("class A { void m() { for (; it.¦hasNext(); ) { use(); } } }");
    const text = view.state.doc.toString();
    const from = text.indexOf("for");
    const semantics = languageSemantics("java")!;
    expect(semantics.intentions!(view).map((action) => action.id)).toContain(INTENTION_ID);
    expect(semantics.quickFixes!(view, from, from + 3).map((action) => action.id)).toEqual([INTENTION_ID]);
  });

  it("is not contributed by another language's semantics", () => {
    const view = mount("class A { void m() { for (; it.¦hasNext(); ) { use(); } } }");
    const text = view.state.doc.toString();
    const from = text.indexOf("for");
    const python = languageSemantics("python")!;
    expect(python.intentions?.(view).map((action) => action.id) ?? []).not.toContain(INTENTION_ID);
    expect(python.quickFixes?.(view, from, from + 3).map((action) => action.id) ?? []).not.toContain(INTENTION_ID);
  });

  it("installs the inspection extension for Java documents only", () => {
    const ctx = (language: string) => ({ path: `/p/a.${language}`, language, doc: 1 }) as never;
    const plaintext = lspExtensions(ctx("plaintext")).length;
    // The unnecessary label and for-loop-to-while inspections are Java-only.
    expect(lspExtensions(ctx("java"))).toHaveLength(plaintext + 2);
    expect(lspExtensions(ctx("kotlin"))).toHaveLength(plaintext);
  });
});

describe("the inspection", () => {
  const settle = () => vi.advanceTimersByTimeAsync(500);
  const open = (text: string, options: MountOptions = {}) => {
    vi.useFakeTimers();
    return mount(text, { ...options, plugin: true });
  };

  it("reports a replaceable for loop after a pause", async () => {
    const view = open("class A {\n  void m() {\n    for (; hasNext(); ) { step(); }\n  }\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: needleRange(view, "for"),
        severity: "warning",
        message: MESSAGE,
        source: "Java",
        code: ID,
      },
    ]);
  });

  it("reports neither loops with an initializer or update nor infinite loops by default", async () => {
    const view = open(
      [
        "class A {",
        "  void m() {",
        "    for (; a; ) { one(); }",
        "    for (int i = 0; i < n; i++) { two(); }",
        "    for (int i = 0; ; ) { three(); }",
        "    for (; ; i++) { four(); }",
        "    for (;;) { five(); }",
        "    for (; true; ) { six(); }",
        "    for (; b; ) seven();",
        "  }",
        "}",
        "",
      ].join("\n"),
    );
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      keywordOf(view, "for (; a; )"),
      keywordOf(view, "for (; b; )"),
    ]);
  });

  it("reports infinite loops when the option is turned off", async () => {
    setProfile({ ignoreInfinite: false });
    const view = open(
      "class A {\n  void m() {\n    for (;;) { one(); }\n    for (; true; ) { two(); }\n    for (; a; ) { three(); }\n  }\n}\n",
    );
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      keywordOf(view, "for (;;)"),
      keywordOf(view, "for (; true; )"),
      keywordOf(view, "for (; a; )"),
    ]);
    const { from, to } = keywordOf(view, "for (;;)");
    expect(forLoopReplaceableByWhileFixes(view, from, to).map((fix) => fix.label)).toEqual([LABEL]);
  });

  it("updates the problems after an edit and clears the one that was fixed", async () => {
    const view = open("class A {\n  void m() {\n    for (; a; ) { one(); }\n    for (; b; ) two();\n  }\n}\n");
    await settle();
    const doc = view.state.doc;
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(doc, d.range))).toEqual([
      keywordOf(view, "for (; a; )"),
      keywordOf(view, "for (; b; )"),
    ]);
    const first = rangeToOffsets(doc, diagnosticsFor(PATH)[0]!.range);
    void forLoopReplaceableByWhileFixes(view, first.from, first.to)[0]!.run();
    expect(view.state.doc.toString()).toBe(
      "class A {\n  void m() {\n    while (a) { one(); }\n    for (; b; ) two();\n  }\n}\n",
    );
    await settle();
    expect(diagnosticsFor(PATH).map((d) => rangeToOffsets(view.state.doc, d.range))).toEqual([
      keywordOf(view, "for (; b; )"),
    ]);
  });

  it("publishes nothing while it is off, and again once it is on", async () => {
    const view = open("class A {\n  void m() {\n    for (; a; ) { one(); }\n  }\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    setProfile({ enabled: false });
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    const { from, to } = keywordOf(view, "for");
    expect(forLoopReplaceableByWhileFixes(view, from, to)).toEqual([]);
    setProfile({ enabled: true });
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    expect(forLoopReplaceableByWhileFixes(view, from, to)).toHaveLength(1);
  });

  it("reports infinite loops once the option is turned off, without a document edit", async () => {
    open("class A {\n  void m() {\n    for (;;) { one(); }\n  }\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toEqual([]);
    setProfile({ ignoreInfinite: false });
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
  });

  it("is on by default", async () => {
    useProject.setState({ settings: null });
    const view = open("class A {\n  void m() {\n    for (; a; ) { one(); }\n  }\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = keywordOf(view, "for");
    expect(forLoopReplaceableByWhileFixes(view, from, to)).toHaveLength(1);
  });

  it("reports a header-comment loop but offers no fix for it", async () => {
    const view = open("class A {\n  void m() {\n    for (/* c */ ; a; ) { one(); }\n  }\n}\n");
    await settle();
    expect(diagnosticsFor(PATH)).toHaveLength(1);
    const { from, to } = keywordOf(view, "for");
    expect(forLoopReplaceableByWhileFixes(view, from, to)).toEqual([]);
  });

  it("reports nothing in a library source", async () => {
    const path = "/p/node_modules/pkg/A.java";
    open("class A {\n  void m() {\n    for (; a; ) { one(); }\n  }\n}\n", { path });
    await settle();
    expect(diagnosticsFor(path)).toEqual([]);
  });
});
