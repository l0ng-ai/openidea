import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { onActionExecuted, registerAction } from "@/platform/actions";
import { hoistRefusal } from "@/editor/refactor/introduce";
import { activeEditor } from "@/editor/api";

vi.mock("@/editor/api", async (original) => ({
  ...(await original<typeof import("@/editor/api")>()),
  activeEditor: vi.fn(() => null),
}));
vi.mock("@/editor/refactor/introduce", async (original) => ({
  ...(await original<typeof import("@/editor/refactor/introduce")>()),
  hoistRefusal: vi.fn(async () => null),
}));
vi.mock("../emmet/abbreviationPrompt", () => ({ promptAbbreviation: vi.fn() }));
vi.mock("../editorContext", async (original) => {
  const actual = await original<typeof import("../editorContext")>();
  return { ...actual, inCommentOrString: vi.fn(actual.inCommentOrString) };
});
import { indentUnit } from "@codemirror/language";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, runScopeHandlers } from "@codemirror/view";
import { cursorCharRight, history, redo, standardKeymap, undo } from "@codemirror/commands";
import { nextOccurrence, occurrenceSearch } from "@/editor/core/cm/editing";
import { hasLinkedSnippetField } from "@/editor/core/cm/linkedSnippet";
import { linkedTags } from "@/editor/core/cm/linkedTags";
import { completedSyntaxState } from "@/test/syntax";
import { languages } from "@codemirror/language-data";
import { loadSupport, ownModes } from "@/editor/core/cm/languages";
import {
  CompletionContext,
  acceptCompletion,
  autocompletion,
  completionStatus,
  currentCompletions,
  hasNextSnippetField,
  snippet,
} from "@codemirror/autocomplete";
import {
  EXCLUSIVE_COMPLETION_KEY,
  expandLiveTemplateAtCaret,
  insertLiveTemplate,
  expandPostfixAtCaret,
  saveAsLiveTemplate,
  surroundWith,
  templateCompletionSource,
  templateEditorExtension,
  templatesAt,
} from "../editor";
import { templateFunctions } from "../editorContext";
import { expandTemplate } from "../live/model";
import { snippetTemplates } from "../live/snippets";
import { templateDoc } from "../target";
import { inCommentOrString } from "../editorContext";
import { promptAbbreviation } from "../emmet/abbreviationPrompt";
import { loadEmmet } from "../emmet/model";
import { updateEmmetSettings } from "../emmet/store";
import { userNameFromPath } from "../userName";
import { closeChooser, useChooser } from "../popup/store";
import { lspDoc } from "@/editor/lsp/lsp";
import { useProject } from "@/platform/project";
import { addContributedSnippets } from "@/workbench/contributions";
import type { Settings } from "@/platform/ipc";
import { setInvokeRoute } from "@/platform/tauriCore";
import { completionExtension } from "@/editor/lsp/completion";
import { tabKeymap } from "@/editor/core/cm/smartKeys";
import { liveTemplates, removeTemplate, saveTemplate } from "../live/store";
import {
  removeCustomPostfixTemplate,
  resetPostfixOverride,
  saveCustomPostfixTemplate,
  savePostfixOverride,
  updatePostfixSettings,
} from "../postfix/store";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: (await import("@/test/channel")).TestChannel,
}));

const MODES: Record<string, string> = {
  typescript: "TypeScript",
  rust: "Rust",
  python: "Python",
  java: "Java",
  go: "Go",
  csharp: "C#",
  c: "C",
  cpp: "C++",
  php: "PHP",
  ruby: "Ruby",
  json: "JSON",
  jsonc: "JSON",
  html: "HTML",
  xml: "XML",
  typescriptreact: "TSX",
  kotlin: "Kotlin",
  shellscript: "Shell",
  lua: "Lua",
  powershell: "PowerShell",
};

let view: EditorView | null = null;
const views: EditorView[] = [];
afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  view = null;
  closeChooser();
});

async function editor(language: string, doc: string, cursor = doc.length, extra: Extension[] = []) {
  const support = await [...ownModes, ...languages].find((l) => l.name === MODES[language])!.load();
  const state = EditorState.create({
    doc,
    selection: EditorSelection.cursor(cursor),
    extensions: [
      support,
      EditorState.allowMultipleSelections.of(true),
      templateEditorExtension({
        doc: 1,
        path: `/p/src/Main.${language}`,
        language,
        uiMode: MODES[language]!,
        readOnly: false,
      }),
      ...extra,
    ],
  });
  view = new EditorView({ state: completedSyntaxState(state), parent: document.body });
  views.push(view);
  return view;
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const press = (v: EditorView, key: string) => runScopeHandlers(v, new KeyboardEvent("keydown", { key }), "editor");
const tab = (v: EditorView) => press(v, "Tab");

function carets(v: EditorView, ...heads: number[]) {
  v.dispatch({
    selection: EditorSelection.create(
      heads.map((head) => EditorSelection.cursor(head)),
      heads.length - 1,
    ),
  });
}

it("offers Unity messages only in Unity C# scripts, without competing abbreviations", () => {
  const previous = useProject.getState().project;
  const abbreviations = (language: string) => {
    const state = EditorState.create({
      extensions: [
        templateEditorExtension({ doc: 1, path: "/p/Assets/Main.cs", language, uiMode: "C#", readOnly: false }),
      ],
    });
    return templatesAt(state, 0).map((t) => t.abbrev);
  };
  try {
    useProject.setState({ project: { root: "/p" } as never });
    expect(abbreviations("csharp")).not.toContain("awake");
    useProject.setState({ project: { root: "/p", unity: {} } as never });
    const scripts = abbreviations("csharp");
    expect(scripts).toContain("awake");
    expect(new Set(scripts).size).toBe(scripts.length);
    expect(abbreviations("java")).not.toContain("awake");
  } finally {
    useProject.setState({ project: previous });
  }
});

it("reports Python statement and expression contexts through template language data", async () => {
  const statementId = "user.py-context-statement";
  const expressionId = "user.py-context-expression";
  saveTemplate({
    id: statementId,
    group: "User",
    abbrev: "pyctxstmt",
    description: "",
    body: "$END$",
    contexts: ["python-statement"],
  });
  saveTemplate({
    id: expressionId,
    group: "User",
    abbrev: "pyctxexpr",
    description: "",
    body: "$END$",
    contexts: ["python-expression"],
  });
  try {
    const v = await editor("python", "pyctxstmt\nx = pyctxexpr");
    const atStatement = templatesAt(v.state, "pyctxstmt".length).map((t) => t.abbrev);
    expect(atStatement).toContain("pyctxstmt");
    expect(atStatement).not.toContain("pyctxexpr");
    expect(atStatement).toContain("def");
    const atExpression = templatesAt(v.state, v.state.doc.length).map((t) => t.abbrev);
    expect(atExpression).toContain("pyctxexpr");
    expect(atExpression).not.toContain("pyctxstmt");
    expect(atExpression).toContain("def");
  } finally {
    removeTemplate(statementId);
    removeTemplate(expressionId);
  }
});

it("checks the caret's comment/string context once per Python templatesAt call", async () => {
  const spy = vi.mocked(inCommentOrString);
  const v = await editor("python", "x = abbr");
  const pos = v.state.doc.length;
  spy.mockClear();
  const abbreviations = templatesAt(v.state, pos).map((t) => t.abbrev);
  expect(abbreviations).toContain("def");
  expect(spy).toHaveBeenCalledTimes(1);
  expect(spy).toHaveBeenCalledWith(v.state, pos);
});

describe("Tab expansion", () => {
  it("expands a live template abbreviation", async () => {
    const v = await editor("typescript", "function f() {\n  log");
    expect(tab(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe("function f() {\n  console.log();");
    expect(v.state.selection.main.head).toBe("function f() {\n  console.log(".length);
  });

  it("expands an abbreviation when Tab comes right after the lookup opens", async () => {
    // CodeMirror refuses to accept a completion for 75 ms after the lookup opens; a quick Tab
    // used to fall through to a literal tab character instead of expanding.
    const v = await editor("typescript", "function f() {\n  for", undefined, [completionExtension(), tabKeymap]);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      const end = v.state.doc.length;
      v.dispatch({ changes: { from: end, insert: "i" }, selection: { anchor: end + 1 }, userEvent: "input.type" });
      await vi.waitFor(() => expect(currentCompletions(v.state).length).toBeGreaterThan(0));
      expect(tab(v)).toBe(true);
    } finally {
      now.mockRestore();
    }
    expect(completionStatus(v.state)).toBeNull();
    expect(v.state.doc.toString()).toContain("for (let i = 0; i < ");
    const field = v.state.selection.main.from;
    expect(tab(v)).toBe(true);
    expect(v.state.selection.main.from).toBeGreaterThan(field);
  });

  it("leaves a lookup opened with Insert Live Template to Tab inside the interaction delay", async () => {
    const v = await editor("typescript", "items.for", undefined, [completionExtension(), tabKeymap]);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      insertLiveTemplate(v);
      await vi.waitFor(() => expect(currentCompletions(v.state).length).toBeGreaterThan(0));
      tab(v);
    } finally {
      now.mockRestore();
    }
    expect(v.state.doc.toString()).toMatch(/^items\.for/);
  });

  it("expands a PHP template in a class body", async () => {
    // The PHP grammar's document node is named `Template`: it is code, not a template string.
    const v = await editor("php", "<?php\n\nfinal class A\n{\n    pubsf");
    expect(tab(v)).toBe(true);
    await tick();
    expect(v.state.doc.line(5).text).toBe("    public static function ()");
  });

  it("expands both occurrences selected with Alt+J twice and Right, then undoes them together", async () => {
    const doc = "function first() {\n  log\n}\nfunction second() {\n  log\n}";
    const v = await editor("typescript", doc, doc.indexOf("log") + 1, [history(), occurrenceSearch]);
    expect(nextOccurrence(v)).toBe("selected");
    expect(nextOccurrence(v)).toBe("added");
    expect(cursorCharRight(v)).toBe(true);
    const before = v.state.selection;
    expect(before.ranges.map((r) => r.head)).toEqual([doc.indexOf("log") + 3, doc.lastIndexOf("log") + 3]);

    expect(tab(v)).toBe(true);
    const expanded = doc.replaceAll("log", "console.log();");
    expect(v.state.doc.toString()).toBe(expanded);
    expect(v.state.selection.ranges.map((r) => r.head)).toEqual([
      expanded.indexOf("();") + 1,
      expanded.lastIndexOf("();") + 1,
    ]);
    expect(v.state.selection.mainIndex).toBe(before.mainIndex);
    expect(undo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(doc);
    expect(v.state.selection.eq(before)).toBe(true);
  });

  it("falls through when nothing matches", async () => {
    const v = await editor("typescript", "zzz");
    expect(expandLiveTemplateAtCaret(v)).toBe(false);
  });

  it("does not expand code templates inside comments", async () => {
    const v = await editor("typescript", "// log");
    expect(expandLiveTemplateAtCaret(v)).toBe(false);
  });

  it.each([
    ["different prefixes", "lo\nlog"],
    ["a comment", "// log\nlog"],
    ["a string", '"log"\nlog'],
    ["a postfix key", "value.log\nlog"],
    ["a postfix key at the main caret", "log\nvalue.log"],
  ])("leaves both carets to normal Tab handling with %s", async (_reason, doc) => {
    const v = await editor("typescript", doc);
    carets(v, doc.indexOf("\n") - (doc.startsWith('"') ? 1 : 0), doc.length);
    const before = v.state.selection;
    expect(tab(v)).toBe(false);
    expect(v.state.doc.toString()).toBe(doc);
    expect(v.state.selection).toBe(before);
  });

  it("applies a language-specific template at both Rust carets", async () => {
    const doc = "fn main() {\n  todo\n  todo\n}";
    const v = await editor("rust", doc);
    carets(v, doc.indexOf("todo") + 4, doc.lastIndexOf("todo") + 4);
    expect(tab(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(doc.replaceAll("todo", "// TODO: "));
    expect(v.state.selection.ranges.map((r) => r.head)).toEqual([v.state.doc.line(2).to, v.state.doc.line(3).to]);
  });

  it("offers one chooser for duplicate abbreviations and applies its choice at each caret", async () => {
    const id = "test.second-log";
    saveTemplate({
      id,
      group: "Test",
      abbrev: "log",
      description: "Warning log",
      body: "console.warn($END$);",
      contexts: ["typescript"],
    });
    try {
      const v = await editor("typescript", "log\nlog");
      carets(v, 3, 7);
      expect(tab(v)).toBe(true);
      const req = useChooser.getState().request!;
      expect(req.items).toHaveLength(2);
      req.onPick(
        req.items.find((i) => i.key === id)!,
        "",
      );
      expect(v.state.doc.toString()).toBe("console.warn();\nconsole.warn();");
      expect(v.state.selection.ranges).toHaveLength(2);
    } finally {
      removeTemplate(id);
    }
  });

  it("expands todo with the language's comment start", async () => {
    const v = await editor("python", "x = 1\ntodo");
    expect(expandLiveTemplateAtCaret(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe("x = 1\n# TODO: ");
  });

  it("keeps the braces of a clipboard value at every caret", async () => {
    const id = "test.clipboard-braces";
    saveTemplate({
      id,
      group: "Test",
      abbrev: "clip",
      description: "Log the clipboard",
      body: "log($VALUE$, $LABEL$);$END$",
      contexts: ["typescript"],
      variables: [{ name: "VALUE", expression: "clipboard()" }, { name: "LABEL" }],
    });
    vi.stubGlobal("navigator", { ...navigator, clipboard: { readText: async () => "{ a: { b: 1 } }" } });
    try {
      const v = await editor("typescript", "clip", undefined, [history()]);
      expect(tab(v)).toBe(true);
      await vi.waitFor(() => expect(v.state.doc.toString()).toBe("log({ a: { b: 1 } }, );"));
      const { from, to } = v.state.selection.main;
      expect(v.state.sliceDoc(from, to)).toBe("{ a: { b: 1 } }");
      expect(press(v, "Enter")).toBe(true);
      expect(v.state.selection.main.head).toBe("log({ a: { b: 1 } }, ".length);
      undo(v);
      expect(v.state.doc.toString()).toBe("clip");
      v.destroy();

      const w = await editor("typescript", "clip\nclip");
      carets(w, 4, 9);
      expect(tab(w)).toBe(true);
      const line = "log({ a: { b: 1 } }, );";
      await vi.waitFor(() => expect(w.state.doc.toString()).toBe(`${line}\n${line}`));
      expect(w.state.selection.ranges.map((r) => w.state.sliceDoc(r.from, r.to))).toEqual([
        "{ a: { b: 1 } }",
        "{ a: { b: 1 } }",
      ]);
    } finally {
      vi.unstubAllGlobals();
      removeTemplate(id);
    }
  });

  it("fills the variables of a plugin snippet", async () => {
    const off = addContributedSnippets([
      {
        id: "plugin-snippet:test:vars:0",
        pluginName: "Plugin",
        language: "typescript",
        prefixes: ["head"],
        body: "// $TM_FILENAME $CLIPBOARD\n${1:$TM_FILENAME_BASE}",
        description: "File header",
      },
    ]);
    const readText = vi.fn(async () => "copied");
    vi.stubGlobal("navigator", { ...navigator, clipboard: { readText } });
    try {
      const v = await editor("typescript", "head");
      const file = v.state.facet(templateDoc).path.split("/").pop()!;
      expect(readText).not.toHaveBeenCalled();
      expect(tab(v)).toBe(true);
      const base = file.replace(/\.\w+$/, "");
      await vi.waitFor(() => expect(v.state.doc.toString()).toBe(`// ${file} copied\n${base}`));
      const { from, to } = v.state.selection.main;
      expect(v.state.sliceDoc(from, to)).toBe(base);
      expect(base).not.toBe("");
    } finally {
      vi.unstubAllGlobals();
      off();
    }
  });

  it.each([
    ["run(${1:$CLIPBOARD}) $0", "docker run \\", "run(docker run \\) "],
    ["[${1:$CLIPBOARD}]{$2}", "C:\\dir\\", "[C:\\dir\\]{}"],
    ["$CLIPBOARD{$1}", "a\\", "a\\{}"],
    ["$2 ${1:$CLIPBOARD}", "a\\", " a\\"],
    ["(${1:$CLIPBOARD})", "{\n  a\n}", "({\n  a\n})"],
  ])("expands %s with a clipboard that needs care", async (body, clipboard, expected) => {
    const snippetOf = { id: "plugin-snippet:test:c:0", pluginName: "Plugin", language: "typescript", description: "" };
    const off = addContributedSnippets([{ ...snippetOf, prefixes: ["care"], body }]);
    vi.stubGlobal("navigator", { ...navigator, clipboard: { readText: async () => clipboard } });
    try {
      const v = await editor("typescript", "care");
      expect(tab(v)).toBe(true);
      await vi.waitFor(() => expect(v.state.doc.toString()).toBe(expected));
    } finally {
      vi.unstubAllGlobals();
      off();
    }
  });

  it("names an unsaved file without its scheme", () => {
    const state = EditorState.create({ doc: "" });
    const fns = templateFunctions({ state, pos: 0, path: "untitled:Untitled-1", language: "typescript" });
    const body = "[$TM_FILENAME] [$TM_FILENAME_BASE] [$TM_FILEPATH] [$TM_DIRECTORY]";
    const [template] = snippetTemplates({
      id: "i",
      pluginName: "Plugin",
      language: "typescript",
      prefixes: ["p"],
      body,
      description: "",
    });
    expect(expandTemplate(template!, { fns }).preview).toBe("[Untitled-1] [Untitled-1] [Untitled-1] []");
  });

  it("expands $user$ from a home-style path with either separator", async () => {
    expect(userNameFromPath("/Users/ann/proj")).toBe("ann");
    expect(userNameFromPath("/home/ann/proj")).toBe("ann");
    expect(userNameFromPath("C:\\Users\\ann\\proj")).toBe("ann");
    expect(userNameFromPath("C:/Users/ann/proj")).toBe("ann");
    expect(userNameFromPath("D:/app/proj")).toBe("");

    const { project } = useProject.getState();
    useProject.setState({ project: { root: "D:/app/proj" } as never });
    const id = "test.user-macro";
    saveTemplate({
      id,
      group: "Test",
      abbrev: "by",
      description: "User",
      body: "// by $user$",
      contexts: ["typescript"],
      variables: [{ name: "user", expression: "user()" }],
    });
    try {
      // Outside a home folder the project path gives nothing, so the expression stays empty.
      const v = await editor("typescript", "by");
      expect(tab(v)).toBe(true);
      await tick();
      expect(v.state.doc.toString()).toBe("// by ");
      v.destroy();

      useProject.setState({ project: { root: "C:/Users/ann/proj" } as never });
      const w = await editor("typescript", "by");
      expect(tab(w)).toBe(true);
      await tick();
      expect(w.state.doc.toString()).toBe("// by ann");
    } finally {
      removeTemplate(id);
      useProject.setState({ project });
    }
  });

  it("expands postfix templates replacing the expression", async () => {
    const v = await editor("rust", "fn main() {\n    items.iter().for");
    expect(expandPostfixAtCaret(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe("fn main() {\n    for item in items.iter() {\n      \n    }");
  });

  it("does not expand a postfix key followed by a supplementary-plane letter", async () => {
    const doc = "fn main() {\n    items.iter().for𠮷";
    const v = await editor("rust", doc, doc.length - 2);
    expect(expandPostfixAtCaret(v)).toBe(false);
  });

  it("puts the caret after an expression with nested braces", async () => {
    const v = await editor("typescript", "send({ to: { id: 1 }, meta: {} }).log");
    expect(expandPostfixAtCaret(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe("console.log(send({ to: { id: 1 }, meta: {} }));");
    expect(v.state.selection.main.head).toBe(v.state.doc.length);
  });

  it("wraps compound expressions for .not and offers a chooser", async () => {
    const v = await editor("java", "class A { void f() { boolean b = x > y.not");
    expect(expandPostfixAtCaret(v)).toBe(true);
    const req = useChooser.getState().request!;
    expect(req.items.map((i) => i.label)).toEqual(["y", "x > y"]);
    req.onPick(req.items[1]!, "");
    await tick();
    expect(v.state.doc.toString()).toBe("class A { void f() { boolean b = !(x > y)");
  });
});

describe("postfix templates that compare the expression", () => {
  const BEFORE: Record<string, string> = {
    java: "class A { void f() {\n",
    go: "package a\nfunc f() {\n",
    kotlin: "fun f() {\n",
    csharp: "class A { void F() {\n",
    rust: "fn f() {\n",
  };
  /** The first line of the template expanded on the widest expression. */
  const head = async (language: string, code: string) => {
    const before = BEFORE[language] ?? "";
    const v = await editor(language, before + code);
    expect(expandPostfixAtCaret(v)).toBe(true);
    const req = useChooser.getState().request;
    if (req) req.onPick(req.items.at(-1)!, "");
    await tick();
    return v.state.doc.toString().slice(before.length).split("\n")[0];
  };

  it.each([
    ["typescript", "a ?? b.null", "if ((a ?? b) == null) {"],
    ["typescript", "a || b.nn", "if ((a || b) != null) {"],
    ["typescript", "a && b.notnull", "if ((a && b) != null) {"],
    ["typescript", "a || b.fori", "for (let i = 0; i < (a || b); i++) {"],
    ["typescript", "a || b.cast", "((a || b) as )"],
    ["typescript", "a?.b.null", "if (a?.b == null) {"],
    ["typescript", "xs.length - n.fori", "for (let i = 0; i < xs.length - n; i++) {"],
    ["java", "c ? a : b.null", "if ((c ? a : b) == null) {"],
    ["java", "c ? a : b.notnull", "if ((c ? a : b) != null) {"],
    ["java", "c ? a : b.fori", "for (int i = 0; i < (c ? a : b); i++) {"],
    ["java", "new Box<String>().nn", "if (new Box<String>() != null) {"],
    ["python", "a or b.ifn", "if (a or b) is None:"],
    ["python", "a if c else b.ifnn", "if (a if c else b) is not None:"],
    ["python", "a or b.null", "if (a or b) is None:"],
    ["python", "a or b.nn", "if (a or b) is not None:"],
    ["python", "a + b.nn", "if a + b is not None:"],
    ["go", "a || b.nil", "if (a || b) == nil {"],
    ["go", "a + b.fori", "for i := 0; i < a + b; i++ {"],
    ["kotlin", "a && b.null", "if ((a && b) == null) {"],
    ["kotlin", "a || b.fori", "for (i in 0 until (a || b)) {"],
    ["kotlin", "a && b.cast", "((a && b) as )"],
    ["csharp", "a && b.null", "if ((a && b) == null)"],
    ["csharp", "await F().null", "if (await F() == null)"],
  ])("%s: %s", async (language, code, expected) => {
    expect(await head(language, code)).toBe(expected);
  });

  // Without them the literal's `{` starts the block.
  it.each([
    ["go", "T{1}.ok().if", "if (T{1}.ok()) {"],
    ["go", "T{1}.ok().else", "if !(T{1}.ok()) {"],
    ["go", "&pkg.T{1}.p.nn", "if (&pkg.T{1}.p) != nil {"],
    ["go", "f(x) == Box[int]{1}.if", "if (f(x) == Box[int]{1}) {"],
    ["go", "T{1}.items.for", "for _, v := range (T{1}.items) {"],
    ["go", "T{1}.n.fori", "for i := 0; i < (T{1}.n); i++ {"],
    ["go", "[]int{1, 2}.for", "for _, v := range []int{1, 2} {"],
    ["go", "map[string][]Box[int]{}.forr", "for i, v := range map[string][]Box[int]{} {"],
    ["go", "struct{ X bool }{true}.X.if", "if struct{ X bool }{true}.X {"],
    ["go", "func() bool { return true }().if", "if func() bool { return true }() {"],
    ["go", "f(T{1}, '{').if", "if f(T{1}, '{') {"],
    ["go", "xs[T{1}.i].if", "if xs[T{1}.i] {"],
    ["go", "T{1}.ok().return", "return T{1}.ok()"],
    ["go", "[]byte(s)[0] < T{1}.n.if", "if ([]byte(s)[0] < T{1}.n) {"],
    ["go", "[]int(xs)[0]*T{1}.n.fori", "for i := 0; i < ([]int(xs)[0]*T{1}.n); i++ {"],
    ["go", "func() []*T { return nil }().for", "for _, v := range func() []*T { return nil }() {"],
    ["go", "[]<-chan int{}.for", "for _, v := range []<-chan int{} {"],
    ["rust", "P { x: 1 }.is_ok().if", "if (P { x: 1 }.is_ok()) {"],
    ["rust", "P { x: 1 }.is_ok().else", "if !(P { x: 1 }.is_ok()) {"],
    ["rust", "a::P::<u8> { x: 1 }.kind().match", "match (a::P::<u8> { x: 1 }.kind()) {"],
    ["rust", "a == P { x: 1 }.while", "while (a == P { x: 1 }) {"],
    ["rust", "P { x: 1 }.get().iflet", "if let Some(item) = (P { x: 1 }.get()) {"],
    ["rust", "P { x: 1 }.items.for", "for item in (P { x: 1 }.items) {"],
    ["rust", "vec![P { x: 1 }].for", "for item in vec![P { x: 1 }] {"],
    ["rust", "unsafe { ok() }.if", "if unsafe { ok() } {"],
    ["rust", "match a { _ => b }.if", "if match a { _ => b } {"],
    ["rust", "P { x: 1 }.let", "let x = P { x: 1 };"],
  ])("a literal in a block's header, %s: %s", async (language, code, expected) => {
    expect((await head(language, code))!.replace(/^let \w+/, "let x")).toBe(expected);
  });

  it.each([
    ["go", "[]int{1, 2}.len", "len([]int{1, 2})"],
    ["go", 'n := map[string]*T{"a": t}.len', 'n := len(map[string]*T{"a": t})'],
    ["go", "[]byte(s).len", "len([]byte(s))"],
    ["go", "call([]T{a}.len", "call(len([]T{a})"],
    ["go", "func() []int { return nil }().len", "len(func() []int { return nil }())"],
    ["rust", "P { x: 1 }.some", "Some(P { x: 1 })"],
    ["rust", "let a = a::P { x: 1 }.build().ok", "let a = Ok(a::P { x: 1 }.build())"],
    ["rust", "P { x: 1 }.ref", "&P { x: 1 }"],
    ["rust", "let a = match b { _ => 1 }.some", "let a = Some(match b { _ => 1 })"],
    ["rust", "let a = unsafe { f() }.dbg", "let a = dbg!(unsafe { f() })"],
    ["rust", "let a = <T as D>::f().some", "let a = Some(<T as D>::f())"],
    ["rust", "0..n.ref", "&(0..n)"],
    ["rust", "f(|x| { x }).some", "Some(f(|x| { x }))"],
    ["rust", "v.map(|x| { x }.b().some", "v.map(|x| Some({ x }.b())"],
    ["rust", 'println!("{}", a::P { x: 1 }.some', 'println!("{}", Some(a::P { x: 1 })'],
    ["rust", "vec![P { x: 1 }.build().ok", "vec![Ok(P { x: 1 }.build())"],
    ["rust", "vec![$crate::a::_P { x: 1 }.some", "vec![Some($crate::a::_P { x: 1 })"],
    ["rust", "vec![::a::P { x: 1 }.some", "vec![Some(::a::P { x: 1 })"],
    ["rust", "vec![a > P { x: 1 }.some", "vec![a > Some(P { x: 1 })"],
    ["rust", "vec![a > { b }.some", "vec![a > Some({ b })"],
    ["rust", "vec![return { b }.some", "vec![return Some({ b })"],
  ])("takes the whole expression, %s: %s", async (language, code, expected) => {
    expect(await head(language, code)).toBe(expected);
  });

  // The tree has only tokens there.
  it.each([
    "match a { _ => 1 }",
    "match f(a) { _ => 1 }",
    "match A { _ => 1 }",
    "unsafe { f() }",
    "fooP { x: 1 }",
    "<T as D>::P { x: 1 }",
    "P::<u8>::A { x: 1 }",
    "P::<u8> { x: 1 }",
    "|x| -> P { x }",
  ])("offers nothing in a macro for %s", async (code) => {
    const v = await editor("rust", `fn f() {\n    vec![${code}.some`);
    expect(expandPostfixAtCaret(v)).toBe(false);
  });

  it("puts a literal in the header of the user's own template in parentheses", async () => {
    updatePostfixSettings({
      custom: [{ id: "custom.go.a", group: "go", key: "ifr", description: "", body: "if $EXPR$ { return $END$ }" }],
    });
    try {
      expect(await head("go", "T{1}.ok().ifr")).toBe("if (T{1}.ok()) { return  }");
    } finally {
      updatePostfixSettings({ custom: [] });
    }
  });

  it("takes a struct literal of several lines", async () => {
    const v = await editor("rust", "fn f() {\n    P {\n        x: 1,\n    }.some");
    expect(expandPostfixAtCaret(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe("fn f() {\n    Some(P {\n        x: 1,\n    })");
  });
});

describe("Go postfix templates", () => {
  const expand = async (code: string, signature = "func f() error", rest = "") => {
    const before = `package a\n\n${signature} {\n\t${code}`;
    const v = await editor("go", `${before}\n}\n${rest}`, before.length, [indentUnit.of("\t")]);
    if (!expandPostfixAtCaret(v)) return null;
    await tick();
    const doc = v.state.doc.toString();
    return doc.slice(before.length - code.length, doc.length - `\n}\n${rest}`.length);
  };
  const returned = async (signature: string, rest?: string) =>
    /return.*/.exec((await expand("err.rr", signature, rest))!)![0];

  it.each([
    ["items.forr", "for i, v := range items {\n\t\t\n\t}"],
    ["err.notnil", "if err != nil {\n\t\t\n\t}"],
    ["err.nil", "if err == nil {\n\t\t\n\t}"],
    ["err.panic", "panic(err)"],
    ["s.items.aappend", "s.items = append(s.items, )"],
    ["n := items.cap", "n := cap(items)"],
    ["err.rr", "if err != nil {\n\t\treturn err\n\t}"],
    ["readErr.reterr", "if readErr != nil {\n\t\treturn readErr\n\t}"],
    ["f.Close().rr", "if err := f.Close(); err != nil {\n\t\treturn err\n\t}"],
    ["s.err.rr", "if err := s.err; err != nil {\n\t\treturn err\n\t}"],
    ["Client{url}.Do().rr", "if err := (Client{url}.Do()); err != nil {\n\t\treturn err\n\t}"],
    ["run(func() {}).rr", "if err := run(func() {}); err != nil {\n\t\treturn err\n\t}"],
    ["ctx.Err().varCheckError", "err := ctx.Err()\n\tif err != nil {\n\t\treturn err\n\t}"],
    ["db.Select(q).varCheckError", "selectValue, err := db.Select(q)\n\tif err != nil {\n\t\treturn err\n\t}"],
    ["os.Open(name).varCheckError", "open, err := os.Open(name)\n\tif err != nil {\n\t\treturn err\n\t}"],
  ])("expands %s", async (code, expected) => {
    expect(await expand(code)).toBe(expected);
  });

  it("offers the error checks only where a statement can start", async () => {
    expect(await expand("x := f.Close().rr")).toBeNull();
    expect(await expand("call(os.Open(name).varCheckError")).toBeNull();
  });

  it.each([
    ["func f()", "return"],
    ["func f(open func() error)", "return"],
    ["func (s *S) f()", "return"],
    ["func (s *S) f(n int) (int, error)", "return 0, err"],
    ["func f() (string, bool, float64, any, error)", 'return "", false, 0, nil, err'],
    [
      "func f() (*T, []T, map[string]T, chan T, func() T, interface{ M() }, error)",
      "return nil, nil, nil, nil, nil, nil, err",
    ],
    ["func f() (x, y int, err error)", "return 0, 0, err"],
    ["func f() ([2]int, struct{}, error)", "return [2]int{}, struct{}{}, err"],
    ["func f() (int, error) /* why */", "return 0, err"],
    ["func f() bool", "return false"],
    ["func f() (int, *AppError)", "return 0, err"],
    ["func f() (*ParseError, error)", "return nil, err"],
  ])("returns zero values from %s", async (signature, expected) => {
    expect(await returned(signature)).toBe(expected);
  });

  it("looks up a named type declared in the file", async () => {
    const types =
      "type P struct{ x int }\ntype (\n\tKind int\n\tQ = P\n\tBox[T any] struct{ v T }\n\tR interface{ M() }\n\tL L\n)\n";
    expect(await returned("func f() (P, Q, Box[int], Kind, R, error)", types)).toBe(
      "return P{}, Q{}, Box[int]{}, 0, nil, err",
    );
    // Struct or interface can't be told here; `*new(T)` compiles for both.
    expect(await returned("func f[T any]() (T, io.Reader, Other, L, error)", types)).toBe(
      "return *new(T), *new(io.Reader), *new(Other), *new(L), err",
    );
  });

  it("returns the error when no function is found", async () => {
    const v = await editor("go", "err.rr");
    expect(expandPostfixAtCaret(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toContain("return err");
  });

  it("returns from the closest function literal", async () => {
    expect(await expand("run(func() (int, error) {\n\terr.rr", "func f() error")).toContain("return 0, err");
  });
});

it.each([
  ["return", "  return foo({\n    a,\n  });"],
  ["try", "  try {\n    foo({\n      a,\n    });\n  } catch (e) {\n    \n  }"],
])("keeps the indentation of a multi-line expression in .%s", async (key, expected) => {
  const v = await editor("typescript", `  foo({\n    a,\n  }).${key}`);
  expect(expandPostfixAtCaret(v)).toBe(true);
  await tick();
  expect(v.state.doc.toString()).toBe(expected);
});

it("keeps the indentation of a multi-line expression in a custom postfix template indented with spaces", async () => {
  const id = "custom.py.lock";
  saveCustomPostfixTemplate({
    id,
    group: "py",
    key: "lock",
    description: "",
    body: "with lock:\n    $EXPR$$END$",
  });
  try {
    const v = await editor("python", "def f():\n    foo(\n        a,\n    ).lock");
    expect(expandPostfixAtCaret(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe("def f():\n    with lock:\n        foo(\n            a,\n        )");
  } finally {
    removeCustomPostfixTemplate(id);
  }
});

describe("C# postfix templates", () => {
  const expand = async (code: string, rest = "") => {
    const before = `class A\n{\n    void F()\n    {\n        ${code}`;
    const v = await editor("csharp", `${before}${rest}\n    }\n}\n`, before.length, [indentUnit.of("    ")]);
    if (!expandPostfixAtCaret(v)) return null;
    await tick();
    const doc = v.state.doc.toString();
    return doc.slice(before.length - code.length, doc.length - "\n    }\n}\n".length);
  };
  const block = (head: string) => `${head}\n        {\n            \n        }`;

  it.each([
    ["ok.if", block("if (ok)")],
    ["!list.Contains(x).if", block("if (!list.Contains(x))")],
    ["ok.else", block("if (!ok)")],
    ["await IsOpenAsync().else", block("if (!(await IsOpenAsync()))")],
    ["user.null", block("if (user == null)")],
    ["user!.Name.notnull", block("if (user!.Name != null)")],
    ["user.nn", block("if (user != null)")],
    ["items.foreach", block("foreach (var item in items)")],
    ["items.for", block("for (var i = 0; i < items.Length; i++)")],
    ["items.forr", block("for (var i = items.Length - 1; i >= 0; i--)")],
    ["await LoadAsync().for", block("for (var i = 0; i < (await LoadAsync()).Length; i++)")],
    ["ok.while", block("while (ok)")],
    ["kind.switch", block("switch (kind)")],
    ["_gate.lock", block("lock (_gate)")],
    ["File.OpenRead(path).using", block("using (var resource = File.OpenRead(path))")],
    ["user.Name.to", " = user.Name;"],
    ["args.Object.var", "var objectValue = args.Object;"],
    ["new List<int>().var", "var list = new List<int>();"],
    ["new Person { Name = n }.var", "var person = new Person { Name = n };"],
    ["new { a, b }.var", "var value = new { a, b };"],
    ["await client.GetAsync(url).var", "var getAsync = await client.GetAsync(url);"],
    ['$"hi {name}".return', 'return $"hi {name}";'],
    ["items\n            .ToList().var", "var toList = items\n            .ToList();"],
    ["item.yield", "yield return item;"],
    ["new InvalidOperationException().throw", "throw new InvalidOperationException();"],
    ["var a = ok.not", "var a = !ok"],
    ["var a = LoadAsync().await", "var a = await LoadAsync()"],
    ["var a = b.par", "var a = (b)"],
    ["var a = b.cast", "var a = (() b)"],
    ["var a = b.arg", "var a = Method(b)"],
    ["var a = StringBuilder.new", "var a = new StringBuilder()"],
    ["var a = List<int>.typeof", "var a = typeof(List<int>)"],
    ["var a = text.parse", "var a = int.Parse(text)"],
    ["var a = text.tryparse", "var a = int.TryParse(text, out var value)"],
  ])("expands %s", async (code, expected) => {
    expect(await expand(code)).toBe(expected);
  });

  it("offers statements only where one can start, and nothing in strings and comments", async () => {
    expect(await expand("var a = items.foreach")).toBeNull();
    expect(await expand("return ok.if")).toBeNull();
    expect(await expand('Log("ok.par', '");')).toBeNull();
    expect(await expand("// ok.par")).toBeNull();
  });
});

describe("C and C++ postfix templates", () => {
  const expand = async (language: string, code: string, rest = "") => {
    const before = `void f() {\n    ${code}`;
    const v = await editor(language, `${before}${rest}\n}\n`, before.length, [indentUnit.of("    ")]);
    if (!expandPostfixAtCaret(v)) return null;
    await tick();
    const { items, onPick } = useChooser.getState().request ?? {};
    if (items) {
      onPick!(items.at(-1)!, "");
      await tick();
    }
    const doc = v.state.doc.toString();
    return doc.slice(before.length - code.length, doc.length - "\n}\n".length);
  };
  const block = (head: string, tail = "") => `${head} {\n        \n    }${tail}`;

  it.each([
    ["ok.if", block("if (ok)")],
    ["a == b.if", block("if (a == b)")],
    ["i < n.while", block("while (i < n)")],
    ["!done.while", block("while (!done)")],
    ["a && b.else", block("if (!(a && b))")],
    ["a < b.else", block("if (!(a < b))")],
    ["next(p).do", block("do", " while (next(p));")],
    ["p->kind.switch", block("switch (p->kind)")],
    ["n.fori", block("for (int i = 0; i < n; ++i)")],
    ["*p.return", "return *p;"],
  ])("expands %s in both", async (code, expected) => {
    expect(await expand("c", code)).toBe(expected);
    expect(await expand("cpp", code)).toBe(expected);
  });

  it.each([
    ["c", "p->next.null", block("if (p->next == NULL)")],
    ["c", "p.nn", block("if (p != NULL)")],
    ["c", "load_user(id).var", "int load_user_value = load_user(id);"],
    ["c", "auto x = p.cast", "auto x = (() p)"],
    ["cpp", "p->next.null", block("if (p->next == nullptr)")],
    ["cpp", "p.nn", block("if (p != nullptr)")],
    ["cpp", "user.get_name().var", "auto name = user.get_name();"],
    ["cpp", "std::vector<int>{1, 2}.foreach", block("for (auto &&item : std::vector<int>{1, 2})")],
    ["cpp", "std::sort(items.beg", "std::sort(items.begin(), items.end()"],
    ["cpp", "std::sort(items.cbeg", "std::sort(items.cbegin(), items.cend()"],
    ["cpp", "auto x = p.static_cast", "auto x = static_cast<>(p)"],
    ["cpp", "auto x = p.dynamic_cast", "auto x = dynamic_cast<>(p)"],
    ["cpp", "auto x = p.const_cast", "auto x = const_cast<>(p)"],
    ["cpp", "auto x = p.reinterpret_cast", "auto x = reinterpret_cast<>(p)"],
    ["cpp", "g(arg.forward", "g(std::forward<decltype(arg)>(arg)"],
    ["cpp", "auto x = Foo.new", "auto x = new Foo()"],
    ["cpp", "auto x = std::vector<int>.make_unique", "auto x = std::make_unique<std::vector<int>>()"],
    ["cpp", "auto x = Foo.make_shared", "auto x = std::make_shared<Foo>()"],
    ["cpp", "auto x = load().co_await", "auto x = co_await load()"],
    ["cpp", "x.co_yield", "co_yield x"],
    ["cpp", "x.co_return", "co_return x;"],
  ])("expands in %s: %s", async (language, code, expected) => {
    expect(await expand(language, code)).toBe(expected);
  });

  it("works inside a C++ template", async () => {
    const before = "template <class T>\nvoid f(T a) {\n    a.par";
    const v = await editor("cpp", `${before}\n}\n`, before.length);
    expect(templatesAt(v.state, before.length).map((t) => t.abbrev)).toContain("fori");
    expect(expandPostfixAtCaret(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe("template <class T>\nvoid f(T a) {\n    (a)\n}\n");
  });

  it("offers C++ templates only in C++, statements only where one can start, and nothing in strings", async () => {
    expect(await expand("c", "items.foreach")).toBeNull();
    expect(await expand("c", "p.static_cast")).toBeNull();
    expect(await expand("cpp", "auto a = items.foreach")).toBeNull();
    expect(await expand("cpp", "return ok.if")).toBeNull();
    expect(await expand("cpp", 'log("ok.par', '");')).toBeNull();
    expect(await expand("cpp", "// ok.par")).toBeNull();
    expect(await expand("cpp", 'x = R"(ok.par', ')";')).toBeNull();
  });
});

describe("PHP postfix templates", () => {
  /** The function body after expanding `code` on Tab, or null when nothing expands. */
  async function expand(code: string, after = "", before = "<?php\nfunction f() {\n    ") {
    const v = await editor("php", `${before}${code}${after}\n}\n`, before.length + code.length, [
      indentUnit.of("    "),
    ]);
    if (!expandPostfixAtCaret(v)) return null;
    await tick();
    return v.state.doc.toString().slice(before.length, -"\n}\n".length);
  }

  it.each([
    ["$user.if", "if ($user) {\n        \n    }"],
    ["$user->isActive().else", "if (!$user->isActive()) {\n        \n    }"],
    ["$user?->name.nn", "if ($user?->name !== null) {\n        \n    }"],
    ["$row['id'].null", "if ($row['id'] === null) {\n        \n    }"],
    ["if ($row['id'].isset", "if (isset($row['id'])"],
    ["$user->getName().var", "$name = $user->getName();"],
    ["new \\App\\UserService($db).var", "$userService = new \\App\\UserService($db);"],
    ["$users.foreach", "foreach ($users as $item) {\n        \n    }"],
    ["$users.forek", "foreach ($users as $key => $item) {\n        \n    }"],
    ["count($users).fori", "for ($i = 0; $i < count($users); $i++) {\n        \n    }"],
    ["\\App\\Models\\User::find($id).return", "return \\App\\Models\\User::find($id);"],
    ["'text'.echo", "echo 'text';"],
    ['"Hi $name".echo', 'echo "Hi $name";'],
    [
      "$client->send().try",
      "try {\n        $client->send();\n    } catch (\\Exception $e) {\n        throw $e;\n    }",
    ],
    ["return $kind.match", "return match ($kind) {\n        \n    }"],
  ])("%s", async (code, expanded) => {
    expect(await expand(code)).toBe(expanded);
  });

  it("does not expand in strings, comments and HTML, or statements inside an expression", async () => {
    expect(await expand("'$user.if", "'")).toBeNull();
    expect(await expand('"$user.if', '"')).toBeNull();
    expect(await expand("echo <<<EOT\n$user.par", "\nEOT;")).toBeNull();
    expect(await expand("// $user.if")).toBeNull();
    expect(await expand("`tar $name.count", "`;")).toBeNull();
    expect(await expand("return $user.if")).toBeNull();
    expect(await expand("user.if", "", "<p>")).toBeNull();
    expect(await expand("$user . if")).toBeNull();
  });

  it("names loop variables that the expression and the loops around it don't use", async () => {
    const inItems = "<?php\nforeach ($items as $item) {\n    ";
    const inRows = "<?php\nfor ($i = 0; $i < 9; $i++) {\n    ";
    expect(await expand("$item->children.foreach")).toContain("foreach ($item->children as $child)");
    expect(await expand("$rows.foreach", "", inItems)).toContain("foreach ($rows as $child)");
    expect(await expand("$rows.forek", "", inItems)).toContain("foreach ($rows as $key => $child)");
    expect(await expand("count($rows[$i]).fori")).toContain("for ($j = 0; $j < count($rows[$i]); $j++)");
    expect(await expand("count($cols).fori", "", inRows)).toContain("for ($j = 0; $j < count($cols); $j++)");
    const nested = "<?php\nforeach ($a as $item) {\n    foreach ($item->b as $child) {\n    ";
    expect(await expand("$child->c.foreach", "", nested)).toContain("foreach ($child->c as $child2)");
    const taken = "<?php\nfunction f($item, $rows) {\n    ";
    expect(await expand("$rows.foreach", "", taken)).toContain("foreach ($rows as $child)");
    const inWhile = "<?php\nwhile ($i < 3) {\n    ";
    expect(await expand("count($rows).fori", "", inWhile)).toContain("for ($j = 0;");
    expect(await expand("$b.foreach", "", "<?php\nforeach ($a as $item) {\n}\n")).toContain("$b as $item");
  });

  it("completes after a key is started, not on the concatenation dot", async () => {
    const labels = async (code: string, explicit = false) => {
      const v = await editor("php", `<?php\n${code}`);
      const found = await templateCompletionSource(new CompletionContext(v.state, v.state.doc.length, explicit));
      return found?.options.map((o) => o.label) ?? [];
    };
    expect(await labels("$name.")).toEqual([]);
    expect(await labels("$name.i")).toContain("isset");
    expect(await labels("$name.", true)).toContain("isset");
  });

  it("puts parentheses around a compound expression", async () => {
    const templates = async (code: string) => {
      const doc = `<?php\n${code}`;
      const v = await editor("php", doc, doc.length, [indentUnit.of("    ")]);
      expect(expandPostfixAtCaret(v)).toBe(true);
      return v;
    };
    const v = await templates("$a.$b.else");
    await tick();
    expect(v.state.doc.toString()).toBe("<?php\nif (!($a.$b)) {\n    \n}");
    const w = await templates("$a ?? $b.nn");
    await tick();
    expect(w.state.doc.toString()).toBe("<?php\nif (($a ?? $b) !== null) {\n    \n}");
  });
});

describe("user postfix templates", () => {
  afterEach(() => updatePostfixSettings({ custom: [] }));

  it("expand like the built-in ones, with their variables suggested", async () => {
    updatePostfixSettings({
      custom: [
        {
          id: "custom.java.new",
          group: "java",
          key: "new",
          description: "T name = new T();",
          body: "$EXPR$ $NAME$ = new $EXPR$();$END$",
          variables: [{ name: "NAME", expression: "suggestVariableName()" }],
          statement: true,
        },
      ],
    });
    const doc = "class A { void f() {\n  ModelRoutesVo.new";
    const v = await editor("java", `${doc}\n} }`, doc.length);
    expect(expandPostfixAtCaret(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe(
      "class A { void f() {\n  ModelRoutesVo modelRoutesVo = new ModelRoutesVo();\n} }",
    );
  });
});

describe("postfix customization and expression types", () => {
  afterEach(() => updatePostfixSettings({ custom: [], overrides: {} }));

  it("expands an edited built-in template and restores it", async () => {
    savePostfixOverride("ts.if", { key: "when", description: "when expr", body: "when ($EXPR$) {$END$}" });
    const v = await editor("typescript", "ready.when");
    expect(expandPostfixAtCaret(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe("when (ready) {}");
    v.destroy();

    resetPostfixOverride("ts.if");
    const w = await editor("typescript", "ready.if");
    expect(expandPostfixAtCaret(w)).toBe(true);
    await tick();
    expect(w.state.doc.toString()).toContain("if (ready) {");
  });

  it("filters postfix templates by expression type in Tab and completion", async () => {
    updatePostfixSettings({
      custom: [
        {
          id: "custom.ts.shout",
          group: "ts",
          key: "shout",
          description: "Upper case",
          body: "$EXPR$.toUpperCase()$END$",
          expressionTypes: ["string"],
        },
      ],
    });
    const v = await editor("typescript", '"hi".shout');
    const matched = await templateCompletionSource(new CompletionContext(v.state, v.state.doc.length, false));
    expect(matched?.options.map((option) => option.label)).toContain("shout");
    expect(expandPostfixAtCaret(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe('"hi".toUpperCase()');
    v.destroy();

    const w = await editor("typescript", "count.shout");
    expect(expandPostfixAtCaret(w)).toBe(false);
    const unmatched = await templateCompletionSource(new CompletionContext(w.state, w.state.doc.length, false));
    expect(unmatched).not.toBeNull();
    const labels = unmatched!.options.map((option) => option.label);
    expect(labels).not.toContain("shout");
    expect(labels).toContain("par");
  });
});

describe("Java postfix templates", () => {
  const expand = async (expression: string, key: string) => {
    const before = `class A { void f() {\n  ${expression}.${key}`;
    const v = await editor("java", `${before}\n} }`, before.length);
    if (!expandPostfixAtCaret(v)) return null;
    await vi.waitFor(() => expect(v.state.doc.toString()).not.toContain(`.${key}`));
    return v.state.doc.toString().slice("class A { void f() {\n  ".length, -"\n} }".length);
  };

  it.each([
    ["assert", "assert user.name();"],
    ["forr", "for (int i = user.name() - 1; i >= 0; i--) {\n    \n  }"],
    ["instanceof", "(user.name() instanceof  ? (() user.name()) : null)"],
    ["lambda", "() -> user.name()"],
    ["notnull", "if (user.name() != null) {\n    \n  }"],
    ["opt", "java.util.Optional.ofNullable(user.name())"],
    ["reqnonnull", "java.util.Objects.requireNonNull(user.name())"],
    ["serr", "System.err.println(user.name());"],
    ["souf", 'System.out.printf("", user.name());'],
    ["soutv", 'System.out.println("user.name() = " + user.name());'],
    ["switch", "switch (user.name()) {\n    \n  }"],
    ["synchronized", "synchronized (user.name()) {\n    \n  }"],
    ["twr", "try (var resource = user.name()) {\n    \n  }"],
  ])("expands .%s", async (key, expected) => {
    expect(await expand("user.name()", key)).toBe(expected);
  });

  it("keeps a compound expression together", async () => {
    expect(await expand("a + b", "soutv")).toBe('System.out.println("a + b = " + (a + b));');
    expect(await expand("a + b", "forr")).toContain("int i = (a + b) - 1;");
  });

  it("escapes the expression in the .soutv label", async () => {
    expect(await expand('map.get("a\\n{$x}")', "soutv")).toBe(
      'System.out.println("map.get(\\"a\\\\n{$x}\\") = " + map.get("a\\n{$x}"));',
    );
  });

  it("offers statements only where one can start", async () => {
    expect(await expand("call(user", "switch")).toBeNull();
    expect(await expand("call(user", "reqnonnull")).toBe("call(java.util.Objects.requireNonNull(user)");
  });
});

describe("Java .var", () => {
  it("runs Introduce Variable on the expression, ended as a statement", async () => {
    let seen: { doc: string; selected: string } | null = null;
    const dispose = registerAction({
      id: "refactor.extractVariable",
      title: "Introduce Variable…",
      run: () => {
        const sel = view!.state.selection.main;
        seen = { doc: view!.state.doc.toString(), selected: view!.state.sliceDoc(sel.from, sel.to) };
      },
    });
    // A macro records the key that expanded it, not this action as well.
    const reported = vi.fn();
    const stopListening = onActionExecuted(reported);
    try {
      const v = await editor(
        "java",
        "class A { void f() {\n  list.get(0).var\n} }",
        "class A { void f() {\n  list.get(0).var".length,
      );
      expect(expandPostfixAtCaret(v)).toBe(true);
      const req = useChooser.getState().request;
      if (req)
        req.onPick(
          req.items.find((i) => i.label === "list.get(0)")!,
          "",
        );
      await vi.waitFor(() => expect(seen).not.toBeNull());
      expect(seen).toEqual({ doc: "class A { void f() {\n  list.get(0);\n} }", selected: "list.get(0)" });
      expect(reported).not.toHaveBeenCalled();
    } finally {
      stopListening();
      dispose();
    }
  });

  it("falls back to the var template without Introduce Variable", async () => {
    const v = await editor(
      "java",
      "class A { void f() {\n  name().var\n} }",
      "class A { void f() {\n  name().var".length,
    );
    expect(expandPostfixAtCaret(v)).toBe(true);
    const req = useChooser.getState().request;
    if (req)
      req.onPick(
        req.items.find((i) => i.label === "name()")!,
        "",
      );
    await vi.waitFor(() => expect(v.state.doc.toString()).toContain("var name = name();"));
    expect(v.state.doc.toString()).toBe("class A { void f() {\n  var name = name();\n} }");
  });

  it("introduces a variable for an expression nested in a call (#8517)", async () => {
    let seen: { doc: string; selected: string } | null = null;
    const dispose = registerAction({
      id: "refactor.extractVariable",
      title: "Introduce Variable…",
      run: () => {
        const sel = view!.state.selection.main;
        seen = { doc: view!.state.doc.toString(), selected: view!.state.sliceDoc(sel.from, sel.to) };
      },
    });
    try {
      const v = await editor(
        "java",
        "class A { void f() {\n  a.setName(b.getName().var);\n} }",
        "class A { void f() {\n  a.setName(b.getName().var".length,
      );
      expect(expandPostfixAtCaret(v)).toBe(true);
      await vi.waitFor(() => expect(seen).not.toBeNull());
      expect(seen).toEqual({ doc: "class A { void f() {\n  a.setName(b.getName());\n} }", selected: "b.getName()" });
    } finally {
      dispose();
    }
  });

  it("doesn't run Introduce Variable where the declaration would change evaluation", async () => {
    // A server (JDT LS) would move `check()` before the statement, out of the `&&`.
    const run = vi.fn();
    const dispose = registerAction({ id: "refactor.extractVariable", title: "Introduce Variable…", run });
    vi.mocked(hoistRefusal).mockResolvedValueOnce(
      "the expression is evaluated conditionally or repeatedly by its statement",
    );
    try {
      const doc = "class A { void f() {\n  sink(ready && check().var);\n} }";
      const v = await editor("java", doc, doc.indexOf(".var") + 4);
      expect(expandPostfixAtCaret(v)).toBe(true);
      const req = useChooser.getState().request;
      if (req)
        req.onPick(
          req.items.find((i) => i.label === "check()")!,
          "",
        );
      await vi.waitFor(() => expect(hoistRefusal).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));
      expect(run).not.toHaveBeenCalled();
      expect(v.state.doc.toString()).toBe(doc);
    } finally {
      dispose();
    }
  });

  it("doesn't run Introduce Variable when the syntax can't be checked", async () => {
    const run = vi.fn();
    const dispose = registerAction({ id: "refactor.extractVariable", title: "Introduce Variable…", run });
    vi.mocked(hoistRefusal).mockRejectedValueOnce(new Error("syntax service down"));
    try {
      const doc = "class A { void f() {\n  a.setName(b.getName().var);\n} }";
      const v = await editor("java", doc, doc.indexOf(".var") + 4);
      expect(expandPostfixAtCaret(v)).toBe(true);
      await vi.waitFor(() => expect(hoistRefusal).toHaveBeenCalled());
      await new Promise((r) => setTimeout(r, 0));
      expect(run).not.toHaveBeenCalled();
      expect(v.state.doc.toString()).toBe(doc);
    } finally {
      dispose();
    }
  });

  it("doesn't run Introduce Variable once another editor became active", async () => {
    const run = vi.fn();
    const dispose = registerAction({ id: "refactor.extractVariable", title: "Introduce Variable…", run });
    let answer!: (why: string | null) => void;
    vi.mocked(hoistRefusal).mockReturnValueOnce(new Promise((r) => (answer = r)));
    try {
      const doc = "class A { void f() {\n  a.setName(b.getName().var);\n} }";
      const v = await editor("java", doc, doc.indexOf(".var") + 4);
      expect(expandPostfixAtCaret(v)).toBe(true);
      await vi.waitFor(() => expect(hoistRefusal).toHaveBeenCalled());
      const other = new EditorView();
      views.push(other);
      vi.mocked(activeEditor).mockReturnValueOnce({ view: other } as ReturnType<typeof activeEditor>);
      answer(null);
      await new Promise((r) => setTimeout(r, 0));
      expect(run).not.toHaveBeenCalled();
      expect(v.state.doc.toString()).toBe(doc);
    } finally {
      dispose();
    }
  });

  it("is listed in completion inside a call, so the server's own var isn't used (#8517)", async () => {
    const dispose = registerAction({ id: "refactor.extractVariable", title: "Introduce Variable…", run: () => {} });
    try {
      const doc = "class A { void f() {\n  a.setName(b.getName().var);\n} }";
      const pos = "class A { void f() {\n  a.setName(b.getName().var".length;
      const v = await editor("java", doc, pos);
      const r = await templateCompletionSource(new CompletionContext(v.state, pos, false));
      expect(r?.options.map((o) => o.label)).toContain("var");
    } finally {
      dispose();
    }
  });

  it("ends the statement when an inner operand is picked", async () => {
    let seen: { doc: string; selected: string } | null = null;
    const dispose = registerAction({
      id: "refactor.extractVariable",
      title: "Introduce Variable…",
      run: () => {
        const sel = view!.state.selection.main;
        seen = { doc: view!.state.doc.toString(), selected: view!.state.sliceDoc(sel.from, sel.to) };
      },
    });
    try {
      const v = await editor(
        "java",
        "class A { void f() {\n  a + b.var\n} }",
        "class A { void f() {\n  a + b.var".length,
      );
      expect(expandPostfixAtCaret(v)).toBe(true);
      const req = useChooser.getState().request!;
      expect(req.items.map((i) => i.label)).toEqual(["b", "a + b"]);
      req.onPick(req.items[0]!, "");
      await vi.waitFor(() => expect(seen).not.toBeNull());
      expect(seen).toEqual({ doc: "class A { void f() {\n  a + b;\n} }", selected: "b" });
    } finally {
      dispose();
    }
  });

  it("doesn't expand with the caret inside a longer name", async () => {
    const dispose = registerAction({ id: "refactor.extractVariable", title: "Introduce Variable…", run: () => {} });
    try {
      const doc = "class A { void f() {\n  sink(obj.variant);\n} }";
      const v = await editor("java", doc, doc.indexOf("iant"));
      expect(expandPostfixAtCaret(v)).toBe(false);
      expect(v.state.doc.toString()).toBe(doc);
    } finally {
      dispose();
    }
  });

  it("isn't offered inside an expression without Introduce Variable", async () => {
    const v = await editor(
      "java",
      "class A { void f() {\n  a.setName(b.getName().var);\n} }",
      "class A { void f() {\n  a.setName(b.getName().var".length,
    );
    expect(expandPostfixAtCaret(v)).toBe(false);
  });
});

describe("surround with", () => {
  it.each([
    ["for", "for ($i = 0; $i < ; $i++) {", "}"],
    ["foreach", "foreach ( as $value) {", "}"],
    ["try / catch", "try {", "} catch (\\Exception $e) {\n    \n  }"],
    ["function", "function () {", "}"],
    ["//region...//endregion Comments", "//region Description", "//endregion"],
  ])("wraps PHP lines in %s", async (label, open, close) => {
    const doc = "<?php\nif ($a) {\n  $b = $a['x'];\n  echo \"$b {$a['y']}\";\n}\n";
    const v = await editor("php", doc);
    v.dispatch({ selection: EditorSelection.range(doc.indexOf("  $b"), doc.indexOf('";') + 2) });
    surroundWith(v);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === label)!,
      "",
    );
    await tick();
    const pad = label.startsWith("//") ? "  " : "    ";
    expect(v.state.doc.toString()).toBe(
      `<?php\nif ($a) {\n  ${open}\n${pad}$b = $a['x'];\n${pad}echo "$b {$a['y']}";\n  ${close}\n}\n`,
    );
  });

  it("types the PHP loop variable in every place it is used", async () => {
    const doc = "<?php\nwork();\n";
    const v = await editor("php", doc, doc.indexOf("work"));
    surroundWith(v);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === "for")!,
      "",
    );
    await tick();
    v.dispatch(v.state.replaceSelection("n"));
    expect(v.state.doc.toString()).toBe("<?php\nfor ($n = 0; $n < ; $n++) {\n  work();\n}\n");
  });

  it("starts the PHP foreach on the iterable, then goes to the value", async () => {
    const doc = "<?php\nwork();\n";
    const v = await editor("php", doc, doc.indexOf("work"));
    surroundWith(v);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === "foreach")!,
      "",
    );
    await tick();
    v.dispatch(v.state.replaceSelection("$items"));
    expect(tab(v)).toBe(true);
    v.dispatch(v.state.replaceSelection("item"));
    expect(v.state.doc.toString()).toBe("<?php\nforeach ($items as $item) {\n  work();\n}\n");
  });

  it("wraps the selected lines", async () => {
    const doc = "def f():\n    a()\n    b()\n";
    const v = await editor("python", doc);
    v.dispatch({ selection: EditorSelection.range(doc.indexOf("a()"), doc.indexOf("b()") + 3) });
    surroundWith(v);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === "if")!,
      "",
    );
    await tick();
    expect(v.state.doc.toString()).toBe("def f():\n    if :\n      a()\n      b()\n    \n");
  });

  it("lists the language's surrounders with numeric mnemonics; a mnemonic key picks", async () => {
    const doc = "class A {\n  void f() {\n    a();\n  }\n}\n";
    const v = await editor("java", doc, doc.indexOf("a();"));
    surroundWith(v);
    const req = useChooser.getState().request!;
    expect(req.mnemonics).toBe(true);
    expect(req.items.slice(0, 3).map((i) => [i.mnemonic, i.label])).toEqual([
      ["1", "if"],
      ["2", "if / else"],
      ["3", "while"],
    ]);
    // Expression surrounders need a selection within the line.
    expect(req.items.some((i) => i.label === "(expr)")).toBe(false);
    req.onPick(
      req.items.find((i) => i.mnemonic === "9")!,
      "",
    );
    await tick();
    expect(v.state.doc.toString()).toContain("synchronized (this) {");
  });

  it("offers expression surrounders for a selection inside a line", async () => {
    const doc = "fn main() {\n    let x = a + b;\n}\n";
    const v = await editor("rust", doc);
    v.dispatch({ selection: EditorSelection.range(doc.indexOf("a + b"), doc.indexOf("a + b") + 5) });
    surroundWith(v);
    const labels = useChooser.getState().request!.items.map((i) => i.label);
    expect(labels).toEqual(["(expr)", "!(expr)"]);
  });

  const surround = async (doc: string, selection: string, label: string) => {
    const v = await editor("ruby", doc);
    const from = doc.indexOf(selection);
    v.dispatch({ selection: EditorSelection.range(from, from + selection.length) });
    surroundWith(v);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === label)!,
      "",
    );
    await tick();
    return v;
  };

  it.each([
    ["if", "if ", "end"],
    ["while", "while ", "end"],
    ["unless", "unless ", "end"],
    ["begin / end", "begin", "end"],
    ["BEGIN { }", "BEGIN {", "}"],
    ["END { }", "END {", "}"],
    ["# region...# endregion Comments", "# region Description", "# endregion"],
  ])("wraps Ruby lines in %s", async (label, open, close) => {
    const v = await surround("load_all\nsave if ready?\nputs 1\n", "load_all\nsave if ready?", label);
    const body = label.startsWith("#") ? "load_all\nsave if ready?" : "  load_all\n  save if ready?";
    expect(v.state.doc.toString()).toBe(`${open}\n${body}\n${close}\nputs 1\n`);
  });

  it("keeps the indentation inside a Ruby method and puts the caret on the condition", async () => {
    const v = await surround("def f\n  a\n  b do\n    c\n  end\nend\n", "  a\n  b do\n    c\n  end\n", "unless");
    v.dispatch(v.state.replaceSelection("done?"));
    expect(v.state.doc.toString()).toBe("def f\n  unless done?\n    a\n    b do\n      c\n    end\n  end\nend\n");
  });

  it.each([
    ["a squiggly heredoc", "x = <<~SQL\n  select 1\nSQL"],
    ["a heredoc with a call after it", "run(<<~SQL.strip, 1)\n  select 1\n  SQL"],
    ["two heredocs", "f(<<~A, <<~'B')\none\nA\ntwo\nB"],
    ["a heredoc after a regular expression", "s.gsub(/#/, <<~A)\n  z\nA"],
    ["a heredoc with a quoted delimiter", 'x = <<~"END OF SQL"\n  a\nEND OF SQL'],
  ])("includes the text of %s at the caret", async (_, code) => {
    const v = await editor("ruby", `${code}\nputs 1\n`, 0);
    surroundWith(v);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === "begin / end")!,
      "",
    );
    await tick();
    expect(v.state.doc.toString()).toBe(`begin\n${code.replace(/^/gm, "  ")}\nend\nputs 1\n`);
  });

  it("includes the text of a heredoc opened on the last selected line", async () => {
    const v = await surround("a\nx = <<~SQL\n  select 1\nSQL\n", "a\nx = <<~SQL", "begin / end");
    expect(v.state.doc.toString()).toBe("begin\n  a\n  x = <<~SQL\n    select 1\n  SQL\nend\n");
  });

  it("parenthesizes only the selected heredoc opener", async () => {
    const v = await surround("x = <<~SQL\n  select 1\nSQL\n", "<<~SQL", "(expr)");
    expect(v.state.doc.toString()).toBe("x = (<<~SQL)\n  select 1\nSQL\n");
  });

  it.each(["puts '<<~A'", "a # <<~A", "list <<item"])("takes only the line of %s at the caret", async (code) => {
    const v = await editor("ruby", `${code}\nA\n`, 0);
    surroundWith(v);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === "begin / end")!,
      "",
    );
    await tick();
    expect(v.state.doc.toString()).toBe(`begin\n  ${code}\nend\nA\n`);
  });

  async function surroundIn(language: string, doc: string, selected: string, label: string) {
    const v = await editor(language, doc, 0);
    const from = doc.lastIndexOf(selected);
    v.dispatch({ selection: EditorSelection.range(from, from + selected.length) });
    surroundWith(v);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === label)!,
      "",
    );
    await tick();
    return v;
  }

  async function wrapLine(language: string, doc: string, label: string) {
    const v = await editor(language, doc, 0);
    surroundWith(v);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === label)!,
      "",
    );
    await tick();
    return v;
  }

  it.each([
    ["a shell heredoc", "cat <<EOF | sort\nb\na\nEOF"],
    ["a heredoc after a command substitution", 'cat "$(f)" <<EOF >"$x"\n  a\nEOF'],
    ["a heredoc with a space before the delimiter", "cat << 'END-1'\na\nEND-1"],
    ["two shell heredocs", "diff <(cat <<A) <(cat <<B)\nEOF\nA\nb\nB"],
    ["a tab-indented heredoc", "cat <<-EOF\n\ta\n  EOF\n\tEOF"],
    ["a heredoc after a multi-line string", "awk '\nx' <<EOF\na\nEOF"],
  ])("includes the text of %s at the caret", async (_, code) => {
    const v = await wrapLine("shellscript", `${code}\nls\n`, "{ }");
    expect(v.state.doc.toString()).toBe(`{\n  ${code}\n}\nls\n`);
  });

  it.each([
    ["shellscript", "a command substitution", `git commit -m "Fix #1, it's $(cat <<'EOF'\nfix\nEOF\n)"`, "{ }"],
    ["shellscript", "a multi-line command substitution", "x=$(\n  ls\n)", "{ }"],
    ["shellscript", "a line continuation", "java \\\n  -jar x &", "{ }"],
    ["shellscript", "a list", "a \\\n  b ||\n  c &&\n  d |&\n  e", "{ }"],
    ["powershell", "a pipeline", "ls |\n  sort", "if"],
    ["shellscript", "a pipeline with a comment in it", "a | # b\n  # c\n  d", "{ }"],
    ["shellscript", "a continued line with a # in a word", "nix build .#pkg \\\n  --no-link", "{ }"],
    ["powershell", "a pipeline with a comment in it", "ls |\n  # a\n\n  sort", "if"],
    ["powershell", "a pipeline that starts the next line", "ls\n  | sort", "if"],
    ["powershell", "an operator", "$a = 1,\n  2 +\n  3", "if"],
    ["powershell", "an else after a comment", "if ($a) {\n  b\n}\n# c\nelse {\n  d\n}", "if"],
    ["powershell", "a do loop", "do\n{\n  a\n}\nwhile ($b)", "if"],
    ["powershell", "a pipeline continued with a backtick", "ls `\n  -Force", "if"],
    ["powershell", "a bracket", "foreach ($x in $y) {\n  '}' # }\n}", "if"],
    ["powershell", "an else on its own line", "if ($a) {\n  b\n}\nelse {\n  c\n}", "if"],
    ["powershell", "a brace on its own line", "if ($a)\n{\n  b\n}", "if"],
    ["powershell", "a block comment", "<#\n  a\n#>", "if"],
  ])("includes the rest of %s: %s, at the caret", async (language, _, code, label) => {
    const open = label === "if" ? "if () {" : "{";
    const kept = code.includes("EOF") ? code.replace(/\n\)/, "\n  )") : code.replace(/\n/g, "\n  ");
    const wrapped = `${open}\n  ${kept}\n}`;
    expect((await wrapLine(language, code, label)).state.doc.toString()).toBe(wrapped);
    expect((await wrapLine(language, `${code}\nls\n`, label)).state.doc.toString()).toBe(`${wrapped}\nls\n`);
  });

  it("includes the rest of a PowerShell here-string at the caret", async () => {
    const v = await wrapLine("powershell", '$a = @"\nx }\n"@\nls\n', "if");
    expect(v.state.doc.toString()).toBe('if () {\n  $a = @"\nx }\n"@\n}\nls\n');
  });

  it("includes the rest of a shell heredoc that is selected in part", async () => {
    const v = await surroundIn("shellscript", "cat <<EOF\na\nb\nEOF\nls\n", "cat <<EOF\na", "{ }");
    expect(v.state.doc.toString()).toBe("{\n  cat <<EOF\na\nb\nEOF\n}\nls\n");
  });

  it.each([
    ["a heredoc in a pipeline", "cat <<EOF |\nb\nEOF\nsort", "{\n  cat <<EOF |\nb\nEOF\n  sort\n}\nls\n"],
    ["a string with escapes", "x=$'a\nb'", "{\n  x=$'a\nb'\n}\nls\n"],
  ])("includes the rest of %s", async (_, code, expected) => {
    const v = await wrapLine("shellscript", `${code}\nls\n`, "{ }");
    expect(v.state.doc.toString()).toBe(expected);
  });

  it.each([
    ["shellscript", "cut -d\\|"],
    ["shellscript", "a # b |"],
    ["powershell", "Write-Host 1`("],
    ["powershell", "$i++"],
    ["powershell", "a # {"],
  ])("takes only the caret's line in %s: %s", async (language, code) => {
    const v = await wrapLine(language, `${code}\nb\n`, language === "powershell" ? "if" : "{ }");
    expect(v.state.doc.toString()).toBe(`${language === "powershell" ? "if () {" : "{"}\n  ${code}\n}\nb\n`);
  });

  it("wraps only the caret's line in a PowerShell comment", async () => {
    const v = await editor("powershell", "<#\na\n#>\n", 3);
    surroundWith(v);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === "if")!,
      "",
    );
    await tick();
    expect(v.state.doc.toString()).toBe("<#\nif () {\n  a\n}\n#>\n");
  });

  it("wraps only the line when nothing ends what it opens", async () => {
    const v = await wrapLine("shellscript", "cat <<EOF\na\n", "{ }");
    expect(v.state.doc.toString()).toBe("{\n  cat <<EOF\n}\na\n");
  });

  it.each(["echo '<<A'", 'echo "<<A"', "ls # <<A", "cat <<<A", "x=$((1 << A))", "ls # a\\"])(
    "takes only the line of %s at the caret",
    async (code) => {
      const v = await wrapLine("shellscript", `${code}\nA\n`, "{ }");
      expect(v.state.doc.toString()).toBe(`{\n  ${code}\n}\nA\n`);
    },
  );

  it.each([
    ["shellscript", "ls", "for", ["f", "*.txt"], "for f in *.txt; do\n  ls\ndone|\n"],
    ["shellscript", "ls", "function", ["list"], "list() {\n  ls\n}|\n"],
    ["shellscript", "ls", "if / else", ["true"], "if true; then\n  ls\nelse\n  |\nfi\n"],
    ["lua", "f()", "repeat / until", ["x > 1"], "repeat\n  f()\nuntil x > 1|\n"],
    ["lua", "f()", "for...in", ["_", "v", "t"], "for _, v in pairs(t) do\n  f()\nend|\n"],
    ["powershell", "f", "for", ["n", "3"], "for ($n = 0; $n -lt 3; $n++) {\n  f\n}|\n"],
    ["powershell", "f", "foreach", ["x", "$xs"], "foreach ($x in $xs) {\n  f\n}|\n"],
  ])("fills in the fields in %s around %s: %s", async (language, code, label, fields, expected) => {
    const v = await wrapLine(language, `${code}\n`, label);
    for (const field of fields) {
      v.dispatch(v.state.replaceSelection(field));
      tab(v);
    }
    const { from, to } = v.state.selection.main;
    expect(from).toBe(to);
    expect(`${v.state.sliceDoc(0, from)}|${v.state.sliceDoc(to)}`).toBe(expected);
  });

  it.each([
    ["shellscript", "x=pwd\n", "pwd", "$(command)", "x=$(pwd)\n"],
    ["lua", "x = a\n", "a", "not (expr)", "x = not (a)\n"],
    ["powershell", "$x = $a\n", "$a", "-not (expr)", "$x = -not ($a)\n"],
  ])("wraps an expression in %s", async (language, doc, selected, label, expected) => {
    const v = await surroundIn(language, doc, selected, label);
    expect(v.state.doc.toString()).toBe(expected);
  });

  describe("around a multi-line string", () => {
    async function wrap(language: string, marked: string, label: string) {
      const from = marked.indexOf("«");
      const doc = marked.replace(/[«»]/g, "");
      const v = await editor(language, doc, 0);
      v.dispatch({ selection: EditorSelection.range(from, marked.indexOf("»") - 1) });
      surroundWith(v);
      const req = useChooser.getState().request!;
      req.onPick(
        req.items.find((i) => i.label === label)!,
        "",
      );
      await tick();
      return v;
    }

    it.each([
      [
        "a Python string with text at the margin",
        "python",
        'def f():\n«    a = """x\n  y\n\n      z\n"""\n    b()»\n',
        "def",
        'def f():\n    def ():\n      a = """x\n  y\n\n      z\n"""\n      b()\n    \n',
      ],
      [
        "a template literal, whose interpolated code moves",
        "typescript",
        "«  a = `x\n    y ${f(\n      1,\n    )}\n  z`;\n  b();»\n",
        "try / finally",
        "  try {\n    a = `x\n    y ${f(\n        1,\n      )}\n  z`;\n    b();\n  } finally {\n    \n  }\n",
      ],
      [
        "braces, `$` and tabs in the string",
        "go",
        "func f() {\n«\ta := `\n\t\t{ ${1} #{x}\n`\n\tb()»\n}\n",
        "{ }",
        "func f() {\n\t{\n\t  a := `\n\t\t{ ${1} #{x}\n`\n\t  b()\n\t}\n}\n",
      ],
      [
        "a PHP heredoc",
        "php",
        "<?php\n«$a = <<<A\n  x\nA;\nb();»\n",
        "{ }",
        "<?php\n{\n  $a = <<<A\n  x\nA;\n  b();\n}\n",
      ],
      [
        "a Ruby heredoc that keeps its indentation",
        "ruby",
        "«a = <<SQL\n  x\nSQL\nb»\n",
        "begin / end",
        "begin\n  a = <<SQL\n  x\nSQL\n  b\nend\n",
      ],
      [
        "Ruby heredocs of both kinds",
        "ruby",
        "«f(<<~A, <<-B)\n  x\nA\n  y\n  B\nb»\n",
        "begin / end",
        "begin\n  f(<<~A, <<-B)\n    x\n  A\n  y\n  B\n  b\nend\n",
      ],
      [
        "a Ruby word array, which moves with the code",
        "ruby",
        "«a = %w[\n  x\n  y\n]\nb = 'c\n d'»\n",
        "begin / end",
        "begin\n  a = %w[\n    x\n    y\n  ]\n  b = 'c\n d'\nend\n",
      ],
      [
        "Rust strings: only the space after a backslash moves",
        "rust",
        'fn f() {\n«    a("x \\\n       y\n  z");\n    b(r"x\\\n  y");»\n}\n',
        "{ }",
        'fn f() {\n    {\n      a("x \\\n         y\n  z");\n      b(r"x\\\n  y");\n    }\n}\n',
      ],
      [
        "a Java text block, which moves with the code",
        "java",
        'class A {\n«  String a = """\n    x\n      y\n    """;\n  int b;»\n}\n',
        "{ }",
        'class A {\n  {\n    String a = """\n      x\n        y\n      """;\n    int b;\n  }\n}\n',
      ],
      [
        "shell heredocs",
        "shellscript",
        "«cat <<EOF >a\n  it's $x\nEOF\ncat <<-'E O' <<\\B\n\tx\n\tE O\ny\nB\nb»\n",
        "if",
        "if ; then\n  cat <<EOF >a\n  it's $x\nEOF\n  cat <<-'E O' <<\\B\n\tx\n\tE O\ny\nB\n  b\nfi\n",
      ],
      [
        "a shell heredoc in a command substitution",
        "shellscript",
        '«git commit -m "$(cat <<"EOF"\nfix\n\n  a\nEOF\n)"\nb»\n',
        "{ }",
        '{\n  git commit -m "$(cat <<"EOF"\nfix\n\n  a\nEOF\n  )"\n  b\n}\n',
      ],
      [
        "a shell word continued on the next line",
        "shellscript",
        '«echo "a"\\\n"b" <<A\nx\nA\necho a \\\nb»\n',
        "{ }",
        '{\n  echo "a"\\\n"b" <<A\nx\nA\n  echo a \\\n  b\n}\n',
      ],
      [
        "a shell heredoc after a subshell in a command substitution",
        "shellscript",
        "«x=$((a || b) | c)\ncat <<A\nz\nA\nb»\n",
        "{ }",
        "{\n  x=$((a || b) | c)\n  cat <<A\nz\nA\n  b\n}\n",
      ],
      [
        "a shell heredoc after a multi-line string",
        "shellscript",
        "«a 'x\n y' <<A\nz\nA\nb»\n",
        "{ }",
        "{\n  a 'x\n y' <<A\nz\nA\n  b\n}\n",
      ],
      ["a multi-line shell string", "shellscript", "«a='x\n  y\nz'\nb»\n", "( )", "(\n  a='x\n  y\nz'\n  b\n)\n"],
      [
        "Lua long strings",
        "lua",
        "«a = [[\n  x\ny]]\nb = [==[\n]]\nz]==]\nc()»\n",
        "do / end",
        "do\n  a = [[\n  x\ny]]\n  b = [==[\n]]\nz]==]\n  c()\nend\n",
      ],
      [
        "PowerShell here-strings",
        "powershell",
        "«$a = @\"\n  it's $x\n\"@\n$b = @'\ny\n'@\nc»\n",
        "try / finally",
        "try {\n  $a = @\"\n  it's $x\n\"@\n  $b = @'\ny\n'@\n  c\n} finally {\n  \n}\n",
      ],
    ])("keeps the value of %s", async (_, language, marked, label, expected) => {
      const v = await wrap(language, marked, label);
      expect(v.state.doc.toString()).toBe(expected);
    });

    it("keeps the value of a template literal that holds markup", async () => {
      await loadSupport(ownModes.find((l) => l.name === "HTML") ?? languages.find((l) => l.name === "HTML")!);
      const literal = '`<p class="a\n    b">\n  x</p>`';
      const v = await wrap("typescript", `«a = html${literal};\nb();»\n`, "{ }");
      expect(v.state.doc.toString()).toBe(`{\n  a = html${literal};\n  b();\n}\n`);
    });

    it("puts the caret on the field after the string", async () => {
      const v = await wrap("python", '«a = """x\n  y"""\nb()»\n', "try / except");
      expect(v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)).toBe("Exception");
      tab(v);
      v.dispatch(v.state.replaceSelection("pass"));
      expect(v.state.doc.toString()).toBe('try:\n  a = """x\n  y"""\n  b()\nexcept Exception:\n  pass\n');
    });

    it("fills linked fields around the string", async () => {
      const v = await wrap("php", "<?php\n«$a = 'x\n y';\nb();»\n", "for");
      v.dispatch(v.state.replaceSelection("n"));
      expect(v.state.doc.toString()).toBe("<?php\nfor ($n = 0; $n < ; $n++) {\n  $a = 'x\n y';\n  b();\n}\n");
    });

    it("moves lines selected inside the string", async () => {
      const v = await wrap("python", 'a = """\n«  if x:\n    y»\n"""\n', "if");
      expect(v.state.doc.toString()).toBe('a = """\n  if :\n    if x:\n      y\n  \n"""\n');
    });

    it("keeps it in the expression of a postfix template", async () => {
      const doc = "if (x) {\n  f(`a\n b\n    c`).if\n}\n";
      const v = await editor("typescript", doc, doc.indexOf(".if") + 3);
      expect(expandPostfixAtCaret(v)).toBe(true);
      await tick();
      expect(v.state.doc.toString()).toBe("if (x) {\n  if (f(`a\n b\n    c`)) {\n    \n  }\n}\n");
    });

    it("puts the caret after an expression with several interpolations", async () => {
      const doc = "`${a}\n ${b} ${c}\n${d} ${e}`.return";
      const v = await editor("typescript", doc);
      expect(expandPostfixAtCaret(v)).toBe(true);
      await tick();
      expect(v.state.doc.toString()).toBe("return `${a}\n ${b} ${c}\n${d} ${e}`;");
      expect(v.state.selection.main.head).toBe(v.state.doc.length);
    });

    it("gives the expressions of a custom postfix template the text itself", async () => {
      const id = "custom.ts.escaped";
      saveCustomPostfixTemplate({
        id,
        group: "ts",
        key: "escaped",
        description: "",
        body: "$TEXT$ + $EXPR$$END$",
        variables: [{ name: "TEXT", expression: "escapeString(EXPR)", skipIfDefined: true }],
      });
      try {
        const v = await editor("typescript", "`a\n b`.escaped");
        expect(expandPostfixAtCaret(v)).toBe(true);
        await tick();
        expect(v.state.doc.toString()).toBe("`a\\n b` + `a\n b`");
      } finally {
        removeCustomPostfixTemplate(id);
      }
    });

    it("keeps it when wrapped with an Emmet abbreviation", async () => {
      await loadEmmet();
      vi.mocked(promptAbbreviation).mockResolvedValueOnce("div");
      const v = await wrap("typescriptreact", "const a = (\n«  <p>\n    {`x\n y`}\n  </p>»\n);\n", "Emmet");
      await tick();
      await tick();
      expect(v.state.doc.toString()).toBe("const a = (\n  <div>\n    <p>\n      {`x\n y`}\n    </p>\n  </div>\n);\n");
    });

    it("moves the lines of a markup attribute", async () => {
      await loadEmmet();
      vi.mocked(promptAbbreviation).mockResolvedValueOnce("div");
      const v = await wrap("html", '«<p class="a\n    b">\n</p>»\n', "Emmet");
      await tick();
      await tick();
      expect(v.state.doc.toString()).toBe('<div>\n  <p class="a\n      b">\n  </p>\n</div>\n');
    });
  });

  it("offers BEGIN only in unindented Ruby code", async () => {
    const doc = "a\ndef f\n  b\nend\n";
    const labels = async (at: string) => {
      surroundWith(await editor("ruby", doc, doc.indexOf(at)));
      return useChooser.getState().request!.items.map((i) => i.label);
    };
    expect(await labels("a\n")).toContain("BEGIN { }");
    expect(await labels("b\n")).not.toContain("BEGIN { }");
  });

  it("parenthesizes a Ruby expression", async () => {
    const v = await surround("x = a + b\n", "a + b", "(expr)");
    expect(v.state.doc.toString()).toBe("x = (a + b)\n");
  });
});

describe("surround with in JSON", () => {
  /** An editor with the text between `«` and `»` selected, or the caret at `|`, and the popup open. */
  async function open(marked: string, language = "json") {
    // At a caret, the structure service takes the whole document for the statement.
    const at = marked.search(/[«|]/);
    const text = marked.replace(/[«»|]/g, "");
    const v = await editor(language, text, at);
    if (marked.includes("»")) v.dispatch({ selection: EditorSelection.range(at, marked.indexOf("»") - 1) });
    surroundWith(v, marked.includes("»") ? null : { from: 0, to: text.length });
    return v;
  }
  const offered = () => useChooser.getState().request!.items.map((i) => i.label);
  async function wrap(marked: string, label: string, language?: string) {
    const v = await open(marked, language);
    const req = useChooser.getState().request!;
    req.onPick(
      req.items.find((i) => i.label === label)!,
      "",
    );
    await tick();
    return v;
  }

  it.each([
    ["a value", "[«42»]", '[{\n  "property": 42\n}]'],
    ["a property", '{\n  «"foo": null»\n}', '{\n  "property": {\n    "foo": null\n  }\n}'],
    [
      "properties, the last selected in part",
      '{\n  «"foo": null,\n  "bar": fal»se\n}',
      '{\n  "property": {\n    "foo": null,\n    "bar": false\n  }\n}',
    ],
    [
      "a property with its comma",
      '{\n«  "a": { "b": 1 },\n»  "c": 2\n}',
      '{\n  "property": {\n    "a": { "b": 1 }\n  },\n  "c": 2\n}',
    ],
    [
      "an object that spans lines",
      '{\n  "main": «{\n    "id": 1,\n    "x": [\n      2\n    ]\n  }»\n}',
      '{\n  "main": {\n    "property": {\n      "id": 1,\n      "x": [\n        2\n      ]\n    }\n  }\n}',
    ],
    [
      "the property on the caret line",
      '{\n  "a": 1|,\n  "b": 2\n}',
      '{\n  "property": {\n    "a": 1\n  },\n  "b": 2\n}',
    ],
    [
      "the property that starts on the caret line",
      '{\n  "a": {|\n    "b": 2\n  },\n  "c": 3\n}',
      '{\n  "property": {\n    "a": {\n      "b": 2\n    }\n  },\n  "c": 3\n}',
    ],
    ["the document", "|[null]", '{\n  "property": [null]\n}'],
  ])("wraps %s in an object literal", async (_, marked, expected) => {
    const v = await wrap(marked, "Object Literal");
    expect(v.state.doc.toString()).toBe(expected);
  });

  it("selects the new name, then goes past the object", async () => {
    const v = await wrap('{\n  «"a": "$x"»\n}', "Object Literal");
    v.dispatch(v.state.replaceSelection("env"));
    expect(tab(v)).toBe(true);
    v.dispatch(v.state.replaceSelection(","));
    expect(v.state.doc.toString()).toBe('{\n  "env": {\n    "a": "$x"\n  },\n}');
  });

  it.each([
    ["a value", '{\n  "x": «5»\n}', '{\n  "x": [\n    5\n  ]\n}'],
    ["elements", '{\n  "q": [2, «3, "a"», "b"]\n}', '{\n  "q": [2, [\n    3, "a"\n  ], "b"]\n}'],
    ["elements on lines", "[\n«  1,\n  2,\n»  3\n]", "[\n  [\n    1,\n    2\n  ],\n  3\n]"],
  ])("wraps %s in an array literal", async (_, marked, expected) => {
    const v = await wrap(marked, "Array Literal");
    expect(v.state.doc.toString()).toBe(expected);
  });

  it.each([
    ["a string", '{ "x": «"a"» }', '{ "x": "\\"a\\"" }'],
    ["elements", '[2, «3, "a"», "b"]', '[2, "3, \\"a\\"", "b"]'],
    ["an object that spans lines", '[\n  «{\n    "p": "c:\\\\$d"\n  }»\n]', null],
  ])("makes a string of %s", async (_, marked, expected) => {
    const v = await wrap(marked, "Quotes");
    const text = v.state.doc.toString();
    if (expected) expect(text).toBe(expected);
    else expect(JSON.parse(text)).toEqual(['{\n    "p": "c:\\\\$d"\n  }']);
  });

  it.each([
    ["a value", "[«1»]", ["Object Literal", "Array Literal", "Quotes"]],
    ["elements", "[«1, 2»]", ["Array Literal", "Quotes"]],
    ["properties", '{«"a": 1, "b": 2»}', ["Object Literal"]],
    ["a property name", '{ «"a"»: 1 }', []],
    ["a name and its colon", '{ «"a":» 1 }', []],
    ["part of an object", '{ «"a": { "b": 1», "c": 2 } }', []],
    ["a closing bracket", '{\n  "a": {\n  }|\n}', []],
    ["an empty line", "[\n|\n]", []],
    ["a comma", "[1«,» 2]", []],
    ["documents of a JSON stream", "«{}\n{}»", []],
  ])("offers what applies to %s", async (_, marked, labels) => {
    await open(marked);
    expect(offered()).toEqual(labels);
  });

  it("reads comments and trailing commas in JSON with comments", async () => {
    const v = await wrap(
      '{\n  // "x": [\n«  "a": 1, /* } */\n  // two\n  "b": 2, // last»\n}',
      "Object Literal",
      "jsonc",
    );
    expect(v.state.doc.toString()).toBe(
      '{\n  // "x": [\n  "property": {\n    "a": 1, /* } */\n    // two\n    "b": 2\n  }, // last\n}',
    );
    await open('{\n  // "a": 1|\n}', "jsonc");
    expect(offered()).toEqual([]);
  });

  it("keeps the selection of a live template as it is", async () => {
    saveTemplate({
      id: "user.json",
      group: "User",
      abbrev: "wrapj",
      description: "",
      body: "<$SELECTION$>",
      contexts: ["json"],
    });
    const v = await wrap("[«1, »2]", "wrapj");
    expect(v.state.doc.toString()).toBe("[<1,> 2]");
  });

  it("does nothing once the document changed under the popup", async () => {
    const v = await open('{\n  "a": {|\n    "b": 2\n  }\n}');
    const req = useChooser.getState().request!;
    v.dispatch({ changes: { from: v.state.doc.length - 4, insert: " " } });
    const changed = v.state.doc.toString();
    req.onPick(req.items[0]!, "");
    await tick();
    expect(v.state.doc.toString()).toBe(changed);
  });
});

describe("surround with emmet", () => {
  /** The document after wrapping `selected` with `abbreviation`, `|` at the caret. */
  async function wrap(
    doc: string,
    selected: string,
    abbreviation: string | null,
    whilePrompted = (_: EditorView) => {},
  ) {
    const from = doc.indexOf(selected);
    view = new EditorView({
      doc,
      selection: { anchor: from, head: from + selected.length },
      extensions: [templateDoc.of({ path: "/p/index.html", language: "html" }), indentUnit.of("  ")],
    });
    views.push(view);
    surroundWith(view, null, true);
    const req = useChooser.getState().request!;
    vi.mocked(promptAbbreviation).mockImplementationOnce(async () => {
      whilePrompted(view!);
      return abbreviation;
    });
    req.onPick(
      req.items.find((i) => i.label === "Emmet")!,
      "",
    );
    await vi.waitFor(() => expect(promptAbbreviation).toHaveBeenCalled());
    await tick();
    const text = view.state.doc.toString();
    const { from: start, to: end } = view.state.selection.main;
    return start === end ? `${text.slice(0, start)}|${text.slice(start)}` : text;
  }
  afterEach(() => vi.mocked(promptAbbreviation).mockReset());

  it("wraps the selected lines at their indentation", async () => {
    expect(await wrap("<nav>\n  Home\n  About\n</nav>", "  Home\n  About\n", "ul>li*")).toBe(
      "<nav>\n  <ul>\n    <li>Home</li>\n    <li>About</li>\n  </ul>|\n</nav>",
    );
    expect(await wrap("<nav>\n  <p>\n    x\n  </p>\n</nav>", "<p>\n    x\n  </p>", "div.a")).toBe(
      '<nav>\n  <div class="a">\n    <p>\n      x\n    </p>\n  </div>|\n</nav>',
    );
  });

  it("puts the caret into an empty attribute, within the line", async () => {
    expect(await wrap("<p>see here now</p>", "here", "a")).toBe('<p>see <a href="|">here</a> now</p>');
  });

  it("keeps braces and backslashes of the selection", async () => {
    const code = "{{ a }} ${1:b} \\{c";
    expect(await wrap(`<p>${code}</p>`, code, "b")).toBe(`<p><b>${code}</b>|</p>`);
  });

  it("changes nothing when cancelled, or when the document changed meanwhile", async () => {
    expect(await wrap("<p>x</p>", "x", null)).toBe("<p>x</p>");
    expect(await wrap("<p>x</p>", "x", "b", (v) => v.dispatch({ changes: { from: 0, insert: "y" } }))).toBe(
      "y<p>x</p>",
    );
  });

  it("is listed after the live templates in both popups, in markup only", () => {
    const labels = (language: string, doc: string, templatesOnly: boolean) => {
      view = new EditorView({ doc, extensions: templateDoc.of({ path: "/p/a", language }) });
      views.push(view);
      surroundWith(view, null, templatesOnly);
      return useChooser
        .getState()
        .request!.items.filter((i) => !i.section)
        .map((i) => [i.mnemonic, i.label]);
    };
    for (const only of [true, false])
      expect(labels("html", "text", only)).toEqual([
        ["T", "T"],
        ["E", "Emmet"],
        [undefined, "Configure Live Templates…"],
      ]);
    // Nothing to wrap on a blank line.
    expect(labels("html", "  ", true).map(([, label]) => label)).not.toContain("Emmet");
    expect(labels("css", "a {}", true)).toEqual([]);
    expect(labels("java", "f();", false).map(([, label]) => label)).not.toContain("Emmet");
  });
});

describe("surround with a tag", () => {
  async function chooser(language: string, doc: string, selection: string, templatesOnly = false) {
    const v = await editor(language, doc, 0, [linkedTags, history()]);
    const from = doc.indexOf(selection);
    v.dispatch({ selection: EditorSelection.range(from, from + selection.length) });
    surroundWith(v, null, templatesOnly);
    const { items, onPick } = useChooser.getState().request!;
    return { v, tag: items.find((i) => i.label === "T"), onPick };
  }

  it.each([
    ["html", "<p>see here now</p>", "here", '<p>see <a title="b c">here</a> now</p>'],
    ["xml", "<r><i/></r>", "<i/>", '<r><a title="b c"><i/></a></r>'],
    [
      "typescriptreact",
      "const a = <p>see here now</p>;",
      "see here now",
      'const a = <p><a title="b c">see here now</a></p>;',
    ],
    ["typescriptreact", "const a = <p>see <b/> now</p>;", "<b/>", 'const a = <p>see <a title="b c"><b/></a> now</p>;'],
    ["typescriptreact", "f(<p/>);", "<p/>", 'f(<a title="b c"><p/></a>);'],
  ])("types the name and attributes in %s: %s", async (language, doc, selection, expected) => {
    const { v, tag, onPick } = await chooser(language, doc, selection);
    onPick(tag!, "");
    await tick();
    for (const c of 'a title="b c"') v.dispatch({ ...v.state.replaceSelection(c), userEvent: "input.type" });
    expect(v.state.doc.toString()).toBe(expected);
    expect(tab(v)).toBe(true);
    expect(v.state.sliceDoc(0, v.state.selection.main.head).endsWith("</a>")).toBe(true);
  });

  it.each([
    ["<p>x</p>", true, true],
    ["<p>x</p>", false, true],
    ["f(b)", true, false],
    ["f(b)", false, false],
  ])("is offered in JSX without Emmet: %s, templates only %s → %s", async (selection, templatesOnly, offered) => {
    updateEmmetSettings({ enabled: false });
    try {
      const doc = "const a = n < 1 ? <p>x</p> : f(b);";
      const { tag } = await chooser("typescriptreact", doc, selection, templatesOnly);
      expect(!!tag).toBe(offered);
    } finally {
      updateEmmetSettings({ enabled: true });
    }
  });
});

describe("Emmet expansion settings", () => {
  beforeAll(() => loadEmmet());
  const reset = () => updateEmmetSettings({ enabled: true, expandKey: "Tab", expandUnknown: true });
  afterEach(() => reset());

  it("expands with Tab by default, not with Enter", async () => {
    const v = await editor("html", "  .card");
    expect(press(v, "Enter")).toBe(false);
    expect(v.state.doc.toString()).toBe("  .card");
    expect(tab(v)).toBe(true);
    expect(v.state.doc.toString()).toBe('  <div class="card"></div>');
  });

  it("uses Enter instead of Tab when chosen", async () => {
    updateEmmetSettings({ expandKey: "Enter" });
    const v = await editor("html", "  .card");
    expect(tab(v)).toBe(false);
    expect(v.state.doc.toString()).toBe("  .card");
    expect(press(v, "Enter")).toBe(true);
    expect(v.state.doc.toString()).toBe('  <div class="card"></div>');
  });

  it("expands with Enter again after a multi-field expansion ends", async () => {
    updateEmmetSettings({ expandKey: "Enter" });
    const v = await editor("html", "a");
    expect(press(v, "Enter")).toBe(true);
    expect(v.state.doc.toString()).toBe('<a href=""></a>');
    // Enter moves from the href field to the label field, ending the snippet.
    expect(press(v, "Enter")).toBe(true);
    v.dispatch(v.state.replaceSelection(".card"));
    expect(press(v, "Enter")).toBe(true);
    expect(v.state.doc.toString()).toBe('<a href=""><div class="card"></div></a>');
  });

  it("expands with Enter after a multi-field live template finishes", async () => {
    const id = "test.emmet-after-template";
    saveTemplate({
      id,
      group: "Test",
      abbrev: "ecard",
      description: "Card",
      body: '<span class="$CLS$">$CLS$</span>',
      contexts: ["html"],
    });
    try {
      updateEmmetSettings({ expandKey: "Enter" });
      const v = await editor("html", "ecard");
      expect(tab(v)).toBe(true);
      await tick();
      expect(v.state.doc.toString()).toBe('<span class=""></span>');
      expect(press(v, "Enter")).toBe(true);
      v.dispatch(v.state.replaceSelection(".card"));
      expect(press(v, "Enter")).toBe(true);
      expect(v.state.doc.toString()).toBe('<span class=""></span><div class="card"></div>');
    } finally {
      removeTemplate(id);
    }
  });

  it("does not expand with either key while disabled", async () => {
    updateEmmetSettings({ enabled: false, expandKey: "Tab" });
    const v = await editor("html", "  .card");
    expect(tab(v)).toBe(false);
    expect(v.state.doc.toString()).toBe("  .card");
    updateEmmetSettings({ expandKey: "Enter" });
    expect(press(v, "Enter")).toBe(false);
    expect(v.state.doc.toString()).toBe("  .card");
  });

  it("still expands live templates with Tab when Enter is the Emmet key", async () => {
    updateEmmetSettings({ expandKey: "Enter" });
    const v = await editor("typescript", "function f() {\n  log");
    expect(tab(v)).toBe(true);
    await tick();
    expect(v.state.doc.toString()).toBe("function f() {\n  console.log();");
  });

  it("omits Emmet from Surround with while disabled", () => {
    updateEmmetSettings({ enabled: false });
    view = new EditorView({ doc: "text", extensions: templateDoc.of({ path: "/p/a", language: "html" }) });
    views.push(view);
    surroundWith(view, null, true);
    expect(useChooser.getState().request!.items.map((i) => i.label)).not.toContain("Emmet");
  });
});

describe("template fields", () => {
  const selected = (v: EditorView) => v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to);

  it("edits the Java fori index from a single caret and lets the initializer be edited separately", async () => {
    const doc = "class Main {\n  void f() {\n    fori\n  }\n}";
    const v = await editor("java", doc, doc.indexOf("fori") + 4, [history(), keymap.of(standardKeymap)]);
    expect(tab(v)).toBe(true);
    expect(v.state.selection.ranges).toHaveLength(1);
    expect(selected(v)).toBe("i");
    expect(v.state.selection.main.from).toBe(v.state.doc.toString().indexOf("int i") + "int ".length);

    const expanded = v.state.doc.toString();
    v.dispatch(v.state.replaceSelection("index"));
    const renamed = expanded.replace(/\bi\b/g, "index");
    expect(v.state.doc.toString()).toBe(renamed);
    expect(undo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(expanded);
    expect(redo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(renamed);

    const afterZero = renamed.indexOf(" = 0") + " = 0".length;
    while (v.state.selection.main.head < afterZero) expect(press(v, "ArrowRight")).toBe(true);
    expect(v.state.selection.main.head).toBe(afterZero);
    expect(v.state.selection.ranges).toHaveLength(1);
    expect(press(v, "Backspace")).toBe(true);
    v.dispatch(v.state.replaceSelection("1"));
    expect(v.state.doc.toString()).toBe(renamed.replace(" = 0", " = 1"));
  });

  it("leaves a template that ends in a variable after the typed text", async () => {
    const id = "test.trailing-variable";
    saveTemplate({
      id,
      group: "Test",
      abbrev: "ret",
      description: "Return",
      body: "return $VALUE$",
      contexts: ["typescript"],
      variables: [{ name: "VALUE" }],
    });
    try {
      const v = await editor("typescript", "ret", undefined, [history()]);
      expect(tab(v)).toBe(true);
      await tick();
      v.dispatch(v.state.replaceSelection("a"), { userEvent: "input.type" });
      v.dispatch(v.state.replaceSelection("b"), { userEvent: "input.type" });
      expect(undo(v)).toBe(true);
      expect(redo(v)).toBe(true);
      expect(tab(v)).toBe(true);
      expect(selected(v)).toBe("");
      v.dispatch(v.state.replaceSelection(";"));
      expect(v.state.doc.toString()).toBe("return ab;");
    } finally {
      removeTemplate(id);
    }
  });

  it("keeps one index caret per Java fori expansion", async () => {
    const doc = "class Main {\n  void f() {\n    fori\n    fori\n  }\n}";
    const v = await editor("java", doc);
    carets(v, doc.indexOf("fori") + 4, doc.lastIndexOf("fori") + 4);
    expect(tab(v)).toBe(true);
    expect(v.state.selection.ranges).toHaveLength(2);
    expect(v.state.selection.mainIndex).toBe(1);
    v.dispatch(v.state.replaceSelection("index"));
    expect(v.state.doc.toString().match(/\bindex\b/g)).toHaveLength(6);
    expect(press(v, "Enter")).toBe(true);
    expect(v.state.selection.ranges.every((range) => range.empty)).toBe(true);
    expect(runScopeHandlers(v, new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }), "editor")).toBe(true);
    expect(v.state.selection.ranges.map((r) => v.state.sliceDoc(r.from, r.to))).toEqual(["index", "index"]);
  });

  it("links fields and advances all carets through separately indented expansions", async () => {
    const doc = "function first() {\n  fori\n}\nfunction second() {\n    fori\n}";
    const v = await editor("typescript", doc, undefined, [history()]);
    carets(v, doc.indexOf("fori") + 4, doc.lastIndexOf("fori") + 4);
    const before = v.state.selection;
    expect(tab(v)).toBe(true);
    expect(v.state.selection.ranges.map((r) => v.state.sliceDoc(r.from, r.to))).toEqual(["i", "i"]);
    expect(v.state.selection.mainIndex).toBe(1);
    expect(v.state.doc.line(3).text).toBe("    ");
    expect(v.state.doc.line(8).text).toBe("      ");

    v.dispatch(v.state.replaceSelection("idx"));
    expect(v.state.doc.toString().match(/\bidx\b/g)).toHaveLength(6);
    expect(press(v, "Enter")).toBe(true);
    expect(v.state.selection.ranges).toHaveLength(2);
    expect(v.state.selection.ranges.every((r) => v.state.sliceDoc(r.head, r.head + 7) === ".length")).toBe(true);
    expect(runScopeHandlers(v, new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }), "editor")).toBe(true);
    expect(v.state.selection.ranges).toHaveLength(2);
    expect(tab(v)).toBe(true);
    expect(tab(v)).toBe(true);
    expect(v.state.selection.ranges.map((r) => r.head)).toEqual([v.state.doc.line(3).to, v.state.doc.line(8).to]);
    expect(tab(v)).toBe(false);
    expect(undo(v)).toBe(true);
    expect(undo(v)).toBe(true);
    expect(v.state.doc.toString()).toBe(doc);
    expect(v.state.selection.eq(before)).toBe(true);
  });

  it("keeps matching field identities when a macro produces a value at only one caret", async () => {
    const id = "test.multicaret-macro";
    saveTemplate({
      id,
      group: "Test",
      abbrev: "mac",
      description: "Class macro",
      body: "log($NAME$, $VALUE$)$END$",
      contexts: ["typescript"],
      variables: [{ name: "NAME", expression: "className()", skipIfDefined: true }],
    });
    try {
      const doc = "mac\nclass A {\n  f() { mac }\n}";
      const v = await editor("typescript", doc);
      carets(v, 3, doc.lastIndexOf("mac") + 3);
      expect(tab(v)).toBe(true);
      expect(v.state.doc.toString()).toBe("log(, )\nclass A {\n  f() { log(A, ) }\n}");
      expect(v.state.selection.ranges.map((r) => v.state.sliceDoc(r.from, r.to))).toEqual(["", "A"]);
      expect(tab(v)).toBe(true);
      expect(v.state.selection.ranges).toHaveLength(2);
      expect(v.state.selection.ranges.every((r) => r.empty)).toBe(true);
    } finally {
      removeTemplate(id);
    }
  });

  it("Enter moves to the next field like Tab", async () => {
    const v = await editor("typescript", "fori");
    expect(tab(v)).toBe(true);
    await tick();
    expect(selected(v)).toBe("i");
    expect(press(v, "Enter")).toBe(true);
    expect(v.state.doc.toString()).toBe("for (let i = 0; i < .length; i++) {\n\t\n}".replace("\t", "  "));
    expect(v.state.selection.main.head).toBe("for (let i = 0; i < ".length);
  });

  it("leaves Enter to the editor in a completion's snippet", async () => {
    const v = await editor("typescript", "<dep");
    // An LSP tag completion: `<dependency>$1</dependency>$0`.
    snippet("<dependency>${1}</dependency>${0}")(v, { label: "dependency" }, 0, 4);
    expect(v.state.selection.main.head).toBe("<dependency>".length);
    expect(hasNextSnippetField(v.state)).toBe(true);
    expect(press(v, "Enter")).toBe(false);
    expect(tab(v)).toBe(true);
    expect(v.state.selection.main.head).toBe(v.state.doc.length);
  });

  it("Esc first drops the field's selection, then leaves the template", async () => {
    const v = await editor("typescript", "fori");
    tab(v);
    await tick();
    expect(press(v, "Escape")).toBe(true);
    expect(v.state.selection.main.empty).toBe(true);
    expect(hasLinkedSnippetField(v.state, 1)).toBe(true);
    expect(press(v, "Escape")).toBe(true);
    expect(hasLinkedSnippetField(v.state, 1)).toBe(false);
    // Outside a template Enter and Esc are left to the editor.
    expect(press(v, "Escape")).toBe(false);
  });
});

describe("⌘J Insert Live Template", () => {
  it.each([
    { label: "sout", insert: "System.out.println();" },
    { label: "fori", insert: "for (int i = 0; i < ; i++) {" },
  ])("replaces a backward selection when picking $label", async ({ label, insert }) => {
    const text = "class Main {\n  void f() {\n    payload\n    leftover\n    return;\n  }\n}";
    const from = text.indexOf("payload");
    const to = text.indexOf("leftover") + "leftover".length;
    const v = await editor("java", text, from, [autocompletion()]);
    v.dispatch({ selection: { anchor: to, head: from } });
    insertLiveTemplate(v);
    const result = await templateCompletionSource(new CompletionContext(v.state, from, true));
    const option = result?.options.find((candidate) => candidate.label === label);
    if (typeof option?.apply !== "function") throw new Error("Expected a live template completion");
    option.apply(v, option, result!.from, from);

    expect(v.state.doc.line(3).text.trim()).toBe(insert);
    expect(v.state.doc.toString()).not.toMatch(/payload|leftover/);
    expect(v.state.doc.toString()).toContain("return;");
    expect(v.state.selection.ranges).toHaveLength(1);
  });

  it("opens a lookup restricted to live templates and ends with it", async () => {
    const v = await editor("typescript", "function f() {\n  ", undefined, [autocompletion()]);
    const exclusive = () =>
      v.state
        .languageDataAt<(s: EditorState) => unknown>(EXCLUSIVE_COMPLETION_KEY, v.state.selection.main.head)
        .map((f) => f(v.state))
        .find(Boolean);
    expect(exclusive()).toBeUndefined();
    insertLiveTemplate(v);
    expect(completionStatus(v.state)).not.toBeNull();
    expect(exclusive()).toBeTypeOf("function");
    // No word before the caret: every applicable template, from the caret.
    const r = await templateCompletionSource(new CompletionContext(v.state, v.state.doc.length, true));
    expect(r?.from).toBe(v.state.doc.length);
    expect(r?.options.map((o) => o.label)).toEqual(expect.arrayContaining(["log", "fori"]));
    v.dispatch({ selection: EditorSelection.cursor(0) });
    await tick();
    expect(completionStatus(v.state)).toBeNull();
    expect(exclusive()).toBeUndefined();
  });

  it("lists and expands postfix templates after a dot in the lookup", async () => {
    const v = await editor("typescript", "items.for", undefined, [autocompletion()]);
    insertLiveTemplate(v);
    const result = await templateCompletionSource(new CompletionContext(v.state, v.state.doc.length, true));
    expect(result?.from).toBe(6);
    expect(result?.options.map((option) => option.label)).toEqual(expect.arrayContaining(["if", "for", "par"]));
    const option = result?.options.find((candidate) => candidate.label === "for");
    if (typeof option?.apply !== "function") throw new Error("Expected a postfix template completion");
    option.apply(v, option, result!.from, v.state.doc.length);
    await vi.waitFor(() => expect(v.state.doc.toString()).toContain("for (const item of items)"));
    expect(v.state.doc.toString()).not.toMatch(/\.for/);
  });
});

describe("completion source", () => {
  it.each([false, true])(
    "moves only an exact live template above server items (sort alphabetically: %s)",
    async (sortAlphabetically) => {
      const { settings } = useProject.getState();
      useProject.setState({ settings: { editor: { completion: { sortAlphabetically } } } as unknown as Settings });
      const id = "test.php.dd";
      saveTemplate({ id, group: "Test", abbrev: "dd", description: "Dump", body: "dd($NAME$);", contexts: ["php"] });
      const items = ["dd", "dd_trace"].map((label) => ({
        label,
        insertText: label,
        kind: "function",
        additionalEdits: [],
        commitCharacters: [],
        server: 1,
      }));
      setInvokeRoute((cmd) => Promise.resolve(cmd === "lsp_completion" ? { isIncomplete: false, items } : null));
      try {
        const v = await editor("php", "<?php\n", undefined, [
          lspDoc.of({ doc: 1, path: "/p/test.php", language: "php", uiMode: "PHP", readOnly: false }),
          completionExtension(),
        ]);
        const type = (insert: string) => v.dispatch({ ...v.state.replaceSelection(insert), userEvent: "input.type" });
        const order = () =>
          currentCompletions(v.state)
            .filter((c) => c.label.startsWith("dd"))
            .map((c) => c.type);
        type("d");
        await vi.waitFor(() => expect(order()).toEqual(["function", "function", "snippet"]));
        type("d");
        await vi.waitFor(() => expect(order()).toEqual(["snippet", "function", "function"]));
        expect(currentCompletions(v.state)[0]).toMatchObject({ label: "dd", type: "snippet" });
        type("_");
        await vi.waitFor(() => expect(order()).toEqual(["function"]));
      } finally {
        setInvokeRoute(null);
        removeTemplate(id);
        useProject.setState({ settings });
      }
    },
  );

  it.each([
    ["for", "for", ["forEach", "format"]],
    // A member can be named like any other key.
    ["log", "log", ["log", "logAll"]],
  ])("lists the postfix template %s where it belongs", async (key, typed, members) => {
    const items = members.map((label) => ({
      label,
      insertText: label,
      kind: "method",
      additionalEdits: [],
      commitCharacters: [],
      server: 1,
    }));
    setInvokeRoute((cmd) => Promise.resolve(cmd === "lsp_completion" ? { isIncomplete: false, items } : null));
    try {
      const v = await editor("typescript", "items.", undefined, [
        lspDoc.of({ doc: 1, path: "/p/a.ts", language: "typescript", uiMode: "TypeScript", readOnly: false }),
        completionExtension(),
      ]);
      const order = () => currentCompletions(v.state).map((c) => `${c.type === "snippet" ? "postfix " : ""}${c.label}`);
      const typeIn = (insert: string) => v.dispatch({ ...v.state.replaceSelection(insert), userEvent: "input.type" });
      const own = items.map((item) => item.label);
      typeIn(typed.slice(0, 2));
      await vi.waitFor(() => expect(order().slice(0, own.length + 1)).toEqual([...own, `postfix ${key}`]));
      typeIn(typed.slice(2));
      const expected = key === "for" ? [`postfix ${key}`, ...own] : [...own, `postfix ${key}`];
      await vi.waitFor(() => expect(order().slice(0, expected.length)).toEqual(expected));
      typeIn("E");
      await vi.waitFor(() => expect(order().filter((label) => label === `postfix ${key}`)).toEqual([]));
    } finally {
      setInvokeRoute(null);
    }
  });

  it("offers postfix templates after a dot", async () => {
    const v = await editor("typescript", "items.");
    const r = await templateCompletionSource(new CompletionContext(v.state, v.state.doc.length, false));
    expect(r?.from).toBe(6);
    expect(r?.options.map((o) => o.label)).toContain("for");
  });

  it("offers and expands .if on a comparison ending with a numeric literal in Python and Java (#14275)", async () => {
    const pyPrefix = "def is_prime(origin_number):\n    origin_number < 2";
    const pyView = await editor("python", `${pyPrefix}\n    return True`, pyPrefix.length, [completionExtension()]);
    const typeIn = (targetView: EditorView, insert: string) =>
      targetView.dispatch({ ...targetView.state.replaceSelection(insert), userEvent: "input.type" });

    // Bare `.` after a number stays quiet so typing a decimal like `2.5` is not interrupted.
    typeIn(pyView, ".");
    await tick();
    expect(currentCompletions(pyView.state)).toEqual([]);

    // Typing the postfix key opens the lookup and Tab expands the whole comparison.
    typeIn(pyView, "i");
    await vi.waitFor(() => expect(currentCompletions(pyView.state).map((c) => c.label)).toContain("if"));
    typeIn(pyView, "f");
    expect(expandPostfixAtCaret(pyView)).toBe(true);
    await vi.waitFor(() =>
      expect(pyView.state.doc.toString()).toBe(
        "def is_prime(origin_number):\n    if origin_number < 2:\n      \n    return True",
      ),
    );

    const javaPrefix = "class A { void f(int x) {\n  x < 2";
    const javaView = await editor("java", `${javaPrefix}\n} }`, javaPrefix.length, [completionExtension()]);
    typeIn(javaView, ".");
    await tick();
    expect(currentCompletions(javaView.state)).toEqual([]);
    typeIn(javaView, "i");
    await vi.waitFor(() => expect(currentCompletions(javaView.state).map((c) => c.label)).toContain("if"));
    typeIn(javaView, "f");
    expect(expandPostfixAtCaret(javaView)).toBe(true);
    await vi.waitFor(() =>
      expect(javaView.state.doc.toString()).toBe("class A { void f(int x) {\n  if (x < 2) {\n    \n  }\n} }"),
    );
  });

  it("offers live templates for a word", async () => {
    const v = await editor("typescript", "lo");
    const r = await templateCompletionSource(new CompletionContext(v.state, 2, false));
    expect(r?.options.map((o) => o.label)).toContain("log");
  });

  it("applies a template completion to the same prefix at every caret", async () => {
    const v = await editor("typescript", "lo\nlo");
    carets(v, 2, 5);
    const r = await templateCompletionSource(new CompletionContext(v.state, 5, false));
    const option = r?.options.find((o) => o.label === "log");
    if (typeof option?.apply !== "function") throw new Error("Expected a live template completion");
    option.apply(v, option, r!.from, 5);
    expect(v.state.doc.toString()).toBe("console.log();\nconsole.log();");
    expect(v.state.selection.ranges).toHaveLength(2);
  });

  it("replaces the whole committed word when accepting fori after an IME preedit separator (#15738)", async () => {
    const prefix = "class Main {\n  void f() {\n    ";
    const v = await editor("java", `${prefix}\n  }\n}`, prefix.length, [completionExtension()]);
    const compose = (type: string, data: string) =>
      v.contentDOM.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));

    // WeChat IME composes `fori` with an apostrophe syllable separator (`fo'ri`).
    compose("compositionstart", "");
    v.dispatch({
      changes: { from: prefix.length, insert: "fo'ri" },
      selection: EditorSelection.cursor(prefix.length + 5),
      userEvent: "input.type.compose",
    });
    // Wait past CodeMirror's default activateOnTypingDelay (100ms) while still composing.
    await new Promise((r) => setTimeout(r, 150));
    expect(completionStatus(v.state)).not.toBe("active");

    // First Enter commits `fori`: CodeMirror diffs `fo'ri` -> `fori` as deleting only the `'`.
    compose("compositionend", "fori");
    v.dispatch({
      changes: { from: prefix.length + 2, to: prefix.length + 3, insert: "" },
      selection: EditorSelection.cursor(prefix.length + 4),
      userEvent: "input.type.compose",
    });
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label)).toContain("fori"));
    expect(currentCompletions(v.state)[0]?.label).toBe("fori");

    // Second Enter accepts `fori`: the whole `fori` must be replaced, leaving no `fo` prefix.
    await vi.waitFor(() => expect(acceptCompletion(v)).toBe(true));
    expect(v.state.doc.line(3).text).toBe("    for (int i = 0; i < ; i++) {");
  });
});

describe("Save as Live Template", () => {
  /** Runs the action with `file.settings` stubbed; returns the added templates and the Settings targets. */
  function save(v: EditorView) {
    const run = vi.fn();
    const dispose = registerAction({ id: "file.settings", title: "Settings…", run });
    const before = new Set(liveTemplates().map((t) => t.id));
    try {
      saveAsLiveTemplate(v);
      const added = liveTemplates().filter((t) => !before.has(t.id));
      return { added, opened: run.mock.calls.map(([ctx]) => ctx.arg) };
    } finally {
      dispose();
      for (const t of liveTemplates()) if (!before.has(t.id)) removeTemplate(t.id);
    }
  }

  it("adds a User template with the selection in the file's language and opens it in Settings", async () => {
    const doc = "class A {\n  run() {\n    if (ok) {\n      go($x);\n    }\n  }\n}";
    const v = await editor("typescript", doc, 0);
    v.dispatch({ selection: EditorSelection.range(doc.indexOf("if (ok)"), doc.indexOf("  }\n}") - 1) });
    const { added, opened } = save(v);
    expect(added).toEqual([
      expect.objectContaining({
        group: "User",
        abbrev: "abbr",
        description: "",
        body: "if (ok) {\n  go($$x);\n}",
        contexts: ["typescript"],
      }),
    ]);
    expect(opened).toEqual([`editor.liveTemplates#${added[0]!.id}`]);
    expect(v.state.doc.toString()).toBe(doc);
  });

  it("uses the primary selection, or the first non-empty one when the primary caret has none", async () => {
    const v = await editor("python", "alpha\nbeta\ngamma", 0);
    v.dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.range(6, 10)], 1) });
    expect(save(v).added.map((t) => [t.body, t.contexts])).toEqual([["beta", ["python"]]]);
    v.dispatch({ selection: EditorSelection.create([EditorSelection.range(0, 5), EditorSelection.cursor(8)], 1) });
    expect(save(v).added.map((t) => t.body)).toEqual(["alpha"]);
  });

  it("does nothing without a selection or with only whitespace selected", async () => {
    const v = await editor("typescript", "const a = 1;\n    \nlet b;", 3);
    expect(save(v)).toEqual({ added: [], opened: [] });
    v.dispatch({ selection: EditorSelection.range(12, 18) });
    expect(save(v)).toEqual({ added: [], opened: [] });
  });
});

it("offers only the matching Unity assembly snippet in JSONC files", () => {
  const previous = useProject.getState().project;
  const snippets = (ext: string) => {
    const state = EditorState.create({
      extensions: [
        templateEditorExtension({
          doc: 1,
          path: "/p/Assets/Game.Core." + ext,
          language: "jsonc",
          uiMode: "JSON",
          readOnly: false,
        }),
      ],
    });
    return templatesAt(state, 0)
      .filter((t) => t.group === "Unity JSON")
      .map((t) => t.abbrev);
  };
  try {
    useProject.setState({ project: { root: "/p" } as never });
    expect(snippets("asmdef")).toEqual([]);
    useProject.setState({ project: { root: "/p", unity: {} } as never });
    expect(snippets("jsonc")).toEqual([]);
    expect(snippets("asmdef")).toEqual(["asmdef"]);
    expect(snippets("asmref")).toEqual(["asmref"]);
  } finally {
    useProject.setState({ project: previous });
  }
});
