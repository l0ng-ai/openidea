import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, Prec, StateEffect, type Extension } from "@codemirror/state";
import { EditorView, runScopeHandlers } from "@codemirror/view";
import { java } from "@codemirror/lang-java";
import type { CompletionItem } from "@/bindings";
import { remoteChange, type EditorDocContext } from "@/editor/api";
import { lspDoc } from "./lsp";
import "./semantic/php";
import * as signature from "./signature";
import { insertTab, tabOut, tabOutOfScope } from "@/editor/core/cm/smartKeys";
import {
  completionSymbolKind,
  identifierEnd,
  toCmCompletion,
  triggerCharacter,
  typeColumnText,
  withoutDuplicates,
} from "./completionItems";
import {
  applyLspCompletion,
  callParens,
  changesSince,
  recentChanges,
  offersPaths,
  commitsLookup,
  completionExtension,
  explicitCompletion,
  makeCompletion,
  matchRanges,
  mergeResults,
  completionValidFor,
  pruneItems,
  positionCompletionInfo,
  compareNearest,
  sortAlphabetically,
  sortByNearest,
} from "./completion";
import {
  acceptCompletion,
  closeCompletion,
  completionStatus,
  currentCompletions,
  snippet,
  startCompletion,
  type CompletionResult,
  type CompletionSource,
  selectedCompletion,
  setSelectedCompletion,
} from "@codemirror/autocomplete";
import { getContext } from "@/platform/context";
import { useKeymap } from "@/platform/keymap";
import { useProject } from "@/platform/project";
import type { Settings } from "@/platform/ipc";
import { setInvokeRoute } from "@/platform/tauriCore";
import type { TestChannel } from "@/test/channel";
import { clearBackoffs } from "./availability";

vi.mock("@tauri-apps/api/core", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/core")>()),
  Channel: (await import("@/test/channel")).TestChannel,
}));

function item(over: Partial<CompletionItem> = {}): CompletionItem {
  return {
    label: "create",
    labelDetail: null,
    labelDescription: null,
    detail: null,
    kind: "method",
    documentation: null,
    sortText: null,
    filterText: null,
    preselect: false,
    deprecated: false,
    insertText: "create",
    isSnippet: false,
    replaceRange: null,
    replaceRangeTab: null,
    additionalEdits: [],
    commitCharacters: [],
    command: null,
    data: null,
    server: 1,
    ...over,
  };
}

describe("PHP construct completion documentation", () => {
  const req = { doc: 1, path: "/p/a.php", language: "PHP", pos: 3, text: EditorState.create({ doc: "emp" }).doc };

  it("documents a keyword without changing its insertion", () => {
    const c = makeCompletion(item({ label: "empty", kind: "keyword", insertText: "empty" }), req);
    expect(c.lsp.documentation?.value).toContain("empty(mixed $var): bool");
    expect(c.lsp.insertText).toBe("empty");
  });

  it("preserves server documentation and leaves methods and other languages alone", () => {
    const documentation = { kind: "markdown" as const, value: "Server documentation" };
    expect(makeCompletion(item({ label: "empty", kind: "keyword", documentation }), req).lsp.documentation).toEqual(
      documentation,
    );
    expect(makeCompletion(item({ label: "empty", kind: "method" }), req).lsp.documentation).toBeNull();
    expect(
      makeCompletion(item({ label: "empty", kind: "keyword" }), { ...req, language: "JavaScript" }).lsp.documentation,
    ).toBeNull();
  });
});

describe("toCmCompletion", () => {
  it("maps label, detail, kind and sort text", () => {
    const c = toCmCompletion(
      item({ labelDetail: "(req: CreateOrderRequest)", detail: "Order", sortText: "0001", commitCharacters: ["("] }),
    );
    expect(c).toMatchObject({
      label: "create",
      detail: "(req: CreateOrderRequest)",
      type: "method",
      sortText: "0001",
      commitCharacters: ["("],
    });
    expect(c.displayLabel).toBeUndefined();
    expect(c.boost).toBeUndefined();
  });

  it("filters on filterText while displaying the label", () => {
    const c = toCmCompletion(item({ label: "@GetMapping", filterText: "GetMapping" }));
    expect(c.label).toBe("GetMapping");
    expect(c.displayLabel).toBe("@GetMapping");
  });

  it("filters on the label when filterText only adds the call or body", () => {
    for (const filterText of ["String(${0})", "List<>()", "Runnable() {\n\t${0}\n};"]) {
      const label = filterText.match(/^\w+/)![0];
      const c = toCmCompletion(item({ label, filterText }));
      expect(c.label).toBe(label);
      expect(c.displayLabel).toBeUndefined();
    }
    expect(toCmCompletion(item({ label: "foo", filterText: "foo_bar" })).label).toBe("foo_bar");
  });

  it("lists identical items once", () => {
    const ctor = item({ label: "String()", kind: "constructor", data: "1" });
    const overload = item({ label: "String()", kind: "constructor", labelDetail: "(bytes: ByteArray)" });
    const out = withoutDuplicates([ctor, { ...ctor, data: "2" }, overload, { ...ctor, server: 2 }]);
    expect(out).toEqual([ctor, overload, { ...ctor, server: 2 }]);
  });

  it("boosts preselected and demotes deprecated items", () => {
    expect(toCmCompletion(item({ preselect: true })).boost).toBe(99);
    expect(toCmCompletion(item({ deprecated: true })).boost).toBeLessThan(0);
  });

  it("maps completion kinds to symbol badges", () => {
    expect(completionSymbolKind("function")).toBe("function");
    expect(completionSymbolKind("enumMember")).toBe("constant");
    expect(completionSymbolKind("typeParameter")).toBe("type");
    expect(completionSymbolKind(null)).toBe("text");
  });
});

describe("completion label presentation", () => {
  // gopls v0.24.0: labelDetails.detail includes a leading space for field types; description is absent.
  it.each([
    ["Cap", "field", " int", "int", null, null, "int"],
    ["Array", "field", " []any", "[]any", null, null, "[]any"],
    ["Add", "method", "() error", "func() error", null, "()", "error"],
    [
      "MakeArray",
      "function",
      "(capacity int) *LRUArray",
      "func(capacity int) *LRUArray",
      null,
      "(capacity int)",
      "*LRUArray",
    ],
    ["Format", "method", "(layout string) string", "func(layout string) string", null, "(layout string)", "string"],
    [
      "Lookup",
      "function",
      "(x int) (string, error)",
      "func(x int) (string, error)",
      null,
      "(x int)",
      "(string, error)",
    ],
    ["Identity", "function", "[T any](x T) T", "func[T any](x T) T", null, "[T any](x T)", "T"],
    [
      "Apply",
      "function",
      "[T interface{ ~[]byte | ~[2]byte }](f func(T) (T, error), xs []T) (T, error)",
      "func[T interface{ ~[]byte | ~[2]byte }](f func(T) (T, error), xs []T) (T, error)",
      null,
      "[T interface{ ~[]byte | ~[2]byte }](f func(T) (T, error), xs []T)",
      "(T, error)",
    ],
    ["Run", "function", "()", "func()", null, "()", "func()"],
    ["broken", "function", "(f func() error", "func(f func() error", null, "(f func() error", "func(f func() error"],
    ["callback", "field", " func() error", "func() error", null, null, "func() error"],
    ["pair", "field", " (int, error)", "(int, error)", null, null, "(int, error)"],
    ["repeat", "function", "(x: number)", null, "number", "(x: number)", "number"],
    ["len", "method", "(…)", "fn len(&self) -> usize", "fn(…) -> usize", "(…)", "fn(…) -> usize"],
    ["print", "function", null, "(value: object, /) -> None", null, null, "(value: object, /) -> None"],
    ["size", "method", "() const", "size_t", null, "()", "size_t"],
    ["Other", "function", "() error", "func(x int) error", null, "()", "func(x int) error"],
    ["Named", "function", "() error", "func() error", "description", "()", "description"],
    ["fmt", "module", ' "fmt"', '"fmt"', null, null, '"fmt"'],
    ["count", "field", "int", null, null, null, "int"],
    ["count", "field", null, "int", null, null, "int"],
    ["pair", "field", "(i32, i32)", null, null, null, "(i32, i32)"],
    ["callback", "property", "(value: string) => void", null, null, null, "(value: string) => void"],
    ["print", "method", "(Object obj)", "PrintStream.print(Object obj) : void", "void", "(Object obj)", "void"],
    ["map", "method", "<T>(value: T)", null, "T[]", "<T>(value: T)", "T[]"],
    [
      "map",
      "method",
      "<T extends (x: number) => number>(value: T)",
      null,
      "T[]",
      "<T extends (x: number) => number>(value: T)",
      "T[]",
    ],
    ["literal", "function", '(value: ")" | "(")', null, "void", '(value: ")" | "(")', "void"],
    ["literal", "function", '<T extends ">">(value: T)', null, "T", '<T extends ">">(value: T)', "T"],
    ["literal", "function", "(value: ')' | '(')", null, "void", "(value: ')' | '(')", "void"],
    [
      "borrow",
      "function",
      "<'a>(value: &'a str)",
      "fn borrow<'a>(value: &'a str)",
      "&'a str",
      "<'a>(value: &'a str)",
      "&'a str",
    ],
    ["str", "function", "(value: object)", null, "str", "(value: object)", "str"],
    ["println!", "function", "(…)", null, "std", "(…)", "std"],
    ["size", "property", "number", "(property) size: number", "number", null, "number"],
    ["value", "variable", "  ", "Order", " ", null, "Order"],
    // rust-analyzer 1.98 names the import of an item that isn't in scope yet.
    ["Block", "struct", "(use crate::a::Block)", null, "Block", null, "crate::a"],
    ["HashMap<…>", "struct", "(use std::collections::HashMap)", null, "HashMap<K, V, S, A>", null, "std::collections"],
    ["Blocky", "interface", "(use crate::b::Blocky)", null, null, null, "crate::b"],
    ["Named", "struct", "(alias zork) (use crate::a::Named)", null, "Named", null, "crate::a"],
    ["MAX", "constant", "(use crate::b::MAX)", null, "u8", null, "u8 (crate::b)"],
    ["make(…)", "function", "(use crate::a::make)", null, "fn(u8) -> Block", null, "fn(u8) -> Block (crate::a)"],
    ["shout()", "method", "(use crate::a::Shout)", null, "fn(&self)", null, "fn(&self) (crate::a::Shout)"],
    ["count()", "method", "(as Iterator)", null, "fn(self) -> usize", "(as Iterator)", "fn(self) -> usize"],
  ] as const)(
    "renders %s (%s) as name, signature suffix and type",
    (label, kind, labelDetail, detail, labelDescription, suffix, type) => {
      const source = item({ label, kind, labelDetail, detail, labelDescription });
      const completion = toCmCompletion(source);
      expect(completion.label).toBe(label);
      expect(completion.detail ?? null).toBe(suffix);
      expect(typeColumnText(source)).toBe(type);
      expect(source.labelDetail).toBe(labelDetail);
    },
  );
});

describe("completion helpers", () => {
  it("detects trigger characters", () => {
    expect(triggerCharacter("a.")).toBe(".");
    expect(triggerCharacter("..")).toBeNull();
    expect(triggerCharacter('text="@string/', "xml")).toBe("/");
    expect(triggerCharacter("</", "xml")).toBeNull();
    expect(triggerCharacter('id="@+id/', "xml")).toBeNull();
    expect(triggerCharacter("  android:", "xml")).toBe(":");
    expect(triggerCharacter('android:gravity="', "xml")).toBe('"');
    expect(triggerCharacter('android:gravity="top|', "xml")).toBe("|");
    expect(triggerCharacter('app:srcCompat="', "xml")).toBeNull();
    expect(triggerCharacter('android:gravity="', "html")).toBeNull();
    expect(triggerCharacter('"@string/', "java")).toBeNull();
    expect(triggerCharacter("a::")).toBe(":");
    expect(triggerCharacter("a:")).toBeNull();
    // A declared extra trigger (Lua's `:` or a plugin's quote) opens completion on that character.
    expect(triggerCharacter("obj:", "lua", [":", "."])).toBe(":");
    expect(triggerCharacter("obj:", "lua")).toBeNull();
    expect(triggerCharacter("obj", "lua", ["j"])).toBeNull();
    expect(triggerCharacter('include { "', "xidl")).toBeNull();
    expect(triggerCharacter('include { "', "xidl", ['"'])).toBe('"');
    expect(triggerCharacter("a->")).toBe(">");
    expect(triggerCharacter("a>")).toBeNull();
    expect(triggerCharacter(" @")).toBe("@");
    expect(triggerCharacter("ab")).toBeNull();
    // `(` asks for annotation attributes in Java documents only.
    expect(triggerCharacter("@Test(", "java")).toBe("(");
    expect(triggerCharacter("  @org.junit.Test (", "java")).toBe("(");
    expect(triggerCharacter("foo(", "java")).toBeNull();
    expect(triggerCharacter("if (", "java")).toBeNull();
    expect(triggerCharacter("foo(", "kotlin")).toBeNull();
    expect(triggerCharacter("foo(")).toBeNull();
    // `new ` opens the class lookup in Java, as in IDEA.
    expect(triggerCharacter("Foo foo = new ", "java")).toBe(" ");
    expect(triggerCharacter("return new ", "java")).toBe(" ");
    expect(triggerCharacter("new ", "java")).toBe(" ");
    expect(triggerCharacter("renew ", "java")).toBeNull();
    expect(triggerCharacter("a.new ", "java")).toBeNull();
    expect(triggerCharacter("new  ", "java")).toBeNull();
    expect(triggerCharacter("x = new ", "kotlin")).toBeNull();
  });

  it("finds identifier ends", () => {
    expect(identifierEnd("foo.barBaz(1)", 4)).toBe(10);
    expect(identifierEnd("x ", 1)).toBe(1);
    expect(identifierEnd("a𐐀\u0301;", 1)).toBe(4);
  });
});

describe("applying completions", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
  });

  /** `|` marks the caret where completion was requested; `typed` is typed afterwards. */
  function setup(text: string, typed = "", extensions: Extension[] = []) {
    const pos = text.indexOf("|");
    const doc = text.replace("|", "");
    const state = EditorState.create({ doc, selection: { anchor: pos }, extensions });
    view = new EditorView({ state, parent: document.body });
    const req = { doc: 1, path: "/p/a.ts", language: null, pos, text: view.state.doc };
    if (typed) view.dispatch({ changes: { from: pos, insert: typed }, selection: { anchor: pos + typed.length } });
    return { view, req, pos };
  }

  const apply = (v: EditorView, c: ReturnType<typeof makeCompletion>, from: number) =>
    (c.apply as (v: EditorView, c: unknown, f: number, t: number) => void)(v, c, from, v.state.selection.main.head);

  it("inserts over the typed prefix and keeps text after the caret (↵)", () => {
    const { view, req } = setup("service.cr|Order()");
    apply(view, makeCompletion(item({ insertText: "create" }), req), 8);
    expect(view.state.doc.toString()).toBe("service.createOrder()");
    expect(view.state.selection.main.head).toBe(14);
  });

  it.each([
    { doc: "    @Over|\n", prefix: "Over", label: "Override", expected: "    @Override|\n" },
    { doc: '@Supp|("unused")', prefix: "Supp", label: "SuppressWarnings", expected: '@SuppressWarnings|("unused")' },
    { doc: "@java.lang.Over|", prefix: "Over", label: "Override", expected: "@java.lang.Override|" },
    {
      doc: "@Over| public void run() {}",
      prefix: "Over",
      label: "Override",
      expected: "@Override| public void run() {}",
    },
    {
      doc: "@Over|public void run() {}",
      prefix: "Over",
      label: "Override",
      expected: "@Override |public void run() {}",
    },
    { doc: "implements Run|\n", prefix: "Run", label: "Runnable", expected: "implements Runnable |\n" },
  ])("applies a Java interface completion in $doc", ({ doc, prefix, label, expected }) => {
    const { view, req, pos } = setup(doc);
    const suggestion = item({ label, kind: "interface", insertText: `${label} `, isSnippet: true });
    apply(view, makeCompletion(suggestion, { ...req, languageId: "java" }), pos - prefix.length);
    expect(view.state.doc.toString()).toBe(expected.replace("|", ""));
    expect(view.state.selection.main.head).toBe(expected.indexOf("|"));
  });

  it.each([
    {
      name: "break in a switch case",
      doc: "switch (c) {\n  case A:\n    bre|\n  default:\n}",
      label: "break",
      expected: "switch (c) {\n  case A:\n    break;|\n  default:\n}",
    },
    {
      name: "continue in a loop",
      doc: "for (var e : list) {\n  if (e == null) cont|\n}",
      label: "continue",
      expected: "for (var e : list) {\n  if (e == null) continue;|\n}",
    },
    {
      name: "break inside a labeled loop, which can name the label",
      doc: "outer:\nfor (int i = 0; i < n; i++) {\n  while (true) {\n    bre|\n  }\n}",
      label: "break",
      expected: "outer:\nfor (int i = 0; i < n; i++) {\n  while (true) {\n    break |\n  }\n}",
    },
    { name: "break before its semicolon", doc: "bre|;", label: "break", expected: "break|;" },
    { name: "break before a label", doc: "bre| outer;", label: "break", expected: "break| outer;" },
  ])("completes a Java $name as IDEA does (#7358)", ({ doc, label, expected }) => {
    const { view, req, pos } = setup(doc);
    const typed = doc.slice(0, doc.indexOf("|")).match(/\w+$/)![0];
    apply(
      view,
      makeCompletion(item({ label, kind: "keyword", insertText: label }), { ...req, languageId: "java" }),
      pos - typed.length,
    );
    expect(view.state.doc.toString()).toBe(expected.replace("|", ""));
    expect(view.state.selection.main.head).toBe(expected.indexOf("|"));
  });

  it("leaves other languages' break alone", () => {
    const { view, req, pos } = setup("bre|");
    apply(view, makeCompletion(item({ label: "break", kind: "keyword", insertText: "break" }), req), pos - 3);
    expect(view.state.doc.toString()).toBe("break");
  });

  it("replaces a Java annotation name before its existing arguments with Tab", () => {
    const { view, req, pos } = setup('@Sup|pressWarnings("unused")');
    const suggestion = item({
      label: "SuppressWarnings",
      kind: "interface",
      insertText: "SuppressWarnings ",
      isSnippet: true,
      replaceRange: { start: { line: 0, col: 1 }, end: { line: 0, col: pos } },
      replaceRangeTab: { start: { line: 0, col: 1 }, end: { line: 0, col: 17 } },
    });
    applyLspCompletion(view, makeCompletion(suggestion, { ...req, languageId: "java" }), 1, pos, "replace");
    expect(view.state.doc.toString()).toBe('@SuppressWarnings("unused")');
    expect(view.state.selection.main.head).toBe(17);
  });

  it("keeps spacing in a Java annotation attribute completion", () => {
    const { view, req } = setup("@Tag(va|)");
    const suggestion = item({ label: "value", kind: "field", insertText: "value = ", isSnippet: true });
    apply(view, makeCompletion(suggestion, { ...req, languageId: "java" }), 5);
    expect(view.state.doc.toString()).toBe("@Tag(value = )");
    expect(view.state.selection.main.head).toBe(13);
  });

  it("accounts for what follows each Java annotation when completing at several carets", () => {
    const { view, req } = setup("@Ov|\n@Ovpublic void run() {}", "", [EditorState.allowMultipleSelections.of(true)]);
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(3), EditorSelection.cursor(7)]) });
    const suggestion = item({ label: "Override", kind: "interface", insertText: "Override ", isSnippet: true });
    applyLspCompletion(view, makeCompletion(suggestion, { ...req, languageId: "java" }), 1, 3, "insert");
    expect(view.state.doc.toString()).toBe("@Override\n@Override public void run() {}");
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([9, 20]);
  });

  it("lets Tab step out of the parentheses a completion inserted", () => {
    const { view, req } = setup("service.cr|", "", [tabOut]);
    applyLspCompletion(view, makeCompletion(item(), req), 8, 10, "insert");
    expect(view.state.doc.toString()).toBe("service.create()");
    expect(view.state.selection.main.head).toBe(15);
    expect(insertTab(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("service.create()");
    expect(view.state.selection.main.head).toBe(16);
  });

  it("lets Tab step out of a call snippet without stops", async () => {
    const { view, req } = setup("new Arr|", "", [tabOut]);
    view.dispatch({ effects: StateEffect.appendConfig.of(lspDoc.of({ doc: 1 } as EditorDocContext)) });
    apply(view, makeCompletion(item({ kind: "constructor", insertText: "ArrayList<>()", isSnippet: true }), req), 4);
    expect(view.state.doc.toString()).toBe("new ArrayList<>()");
    expect(view.state.selection.main.head).toBe(16);
    expect(insertTab(view)).toBe(true);
    expect(view.state.doc.toString()).toBe("new ArrayList<>()");
    expect(view.state.selection.main.head).toBe(17);
    // The parameter-info fallback also moves past `)`; let it settle before teardown.
    await vi.waitFor(() => expect(view.state.selection.main.head).toBe(17));
  });

  it("edits repeated LSP placeholders from one selection", () => {
    const { view, req } = setup("lo|", "", [EditorState.allowMultipleSelections.of(true)]);
    const completion = makeCompletion(
      item({ kind: "snippet", insertText: "log(${1:value}, $1, ${2:label})$0", isSnippet: true }),
      req,
    );
    apply(view, completion, 0);
    expect(view.state.selection.ranges).toHaveLength(1);
    expect(view.state.doc.toString()).toBe("log(value, value, label)");
    view.dispatch(view.state.replaceSelection("name"));
    expect(view.state.doc.toString()).toBe("log(name, name, label)");
    expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Enter" }), "editor")).toBe(false);
    expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Tab" }), "editor")).toBe(true);
    const { from, to } = view.state.selection.main;
    expect(view.state.sliceDoc(from, to)).toBe("label");
  });

  it.each([true, false])("keeps the file's keywords out of an embedded fragment (in it: %s)", async (inside) => {
    setInvokeRoute((cmd) => Promise.resolve(cmd === "lsp_completion" ? { items: [], isIncomplete: false } : null));
    try {
      const { view } = setup('q = "SELECT * FROM u|";', "", [completionExtension()]);
      const sql: CompletionSource = () => ({ from: 19, options: [{ label: "users" }] });
      view.dispatch({
        effects: StateEffect.appendConfig.of([
          lspDoc.of({ doc: 1 } as EditorDocContext),
          EditorState.languageData.of(() => [
            { autocomplete: ["uint", "ulong"], openideaCompletion: sql },
            ...(inside ? [{ openideaEmbeddedAt: (_: EditorState, pos: number) => pos >= 5 && pos <= 20 }] : []),
          ]),
        ]),
      });
      startCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state).map((c) => c.label)).toContain("users"));
      await new Promise((resolve) => setTimeout(resolve, 100));
      const labels = currentCompletions(view.state).map((c) => c.label);
      expect(labels).toEqual(inside ? ["users"] : ["uint", "ulong", "users"]);
    } finally {
      setInvokeRoute(null);
    }
  });

  it.each([true, false])("stops the keyword fallback at an explicit empty source (stopped: %s)", async (stopped) => {
    let calls = 0;
    setInvokeRoute((cmd) => {
      if (cmd === "lsp_completion") {
        calls++;
        return Promise.reject({ kind: "unavailable", message: "no running language server" });
      }
      return Promise.resolve(null);
    });
    try {
      const stop: CompletionSource = (ctx) => ({ from: ctx.pos, options: [], filter: false });
      const { view } = setup("an|", "", [
        completionExtension(),
        lspDoc.of({ doc: 1 } as EditorDocContext),
        EditorState.languageData.of(() => [{ autocomplete: [{ label: "and", type: "keyword" }] }]),
        ...(stopped ? [Prec.highest(EditorState.languageData.of(() => [{ autocomplete: stop }]))] : []),
      ]);
      startCompletion(view);
      await expect.poll(() => calls, { timeout: 2000 }).toBe(1);
      await expect.poll(() => completionStatus(view.state), { timeout: 2000 }).not.toBe("pending");
      expect(currentCompletions(view.state).map((c) => c.label)).toEqual(stopped ? [] : ["and"]);
    } finally {
      setInvokeRoute(null);
    }
  });

  it("leaves an item its server inserts to the server, and puts the caret after what it inserted", async () => {
    const executed: string[] = [];
    setInvokeRoute((cmd) => {
      executed.push(cmd);
      return Promise.resolve(null);
    });
    try {
      const { view, req } = setup("p.ref|\n", "", [completionExtension()]);
      view.dispatch({ effects: StateEffect.appendConfig.of(lspDoc.of({ doc: 1 } as EditorDocContext)) });
      // kotlin-lsp: an empty text, inserted by `jetbrains.kotlin.completion.apply` as a workspace edit.
      const command = { title: "Apply Completion", command: "jetbrains.kotlin.completion.apply", arguments: ["1"] };
      const kotlin = item({ label: "refreshName", labelDetail: "()", insertText: "", command });
      applyLspCompletion(view, makeCompletion(kotlin, req), 5, 5, "insert");
      expect(view.state.doc.toString()).toBe("p.ref\n");
      await vi.waitFor(() => expect(executed).toContain("lsp_execute_command"));
      view.dispatch({ changes: { from: 5, insert: "reshName()" }, annotations: remoteChange.of(true) });
      expect(view.state.doc.toString()).toBe("p.refreshName()\n");
      expect(view.state.selection.main.head).toBe(15);
      // Later edits from elsewhere leave the caret alone.
      view.dispatch({ changes: { from: 15, insert: " " }, annotations: remoteChange.of(true) });
      expect(view.state.selection.main.head).toBe(15);
    } finally {
      setInvokeRoute(null);
    }
  });

  it("puts the caret inside the parentheses of a server-inserted call that takes arguments", async () => {
    setInvokeRoute(() => Promise.resolve(null));
    try {
      const { view, req } = setup("x.rea|\n", "", [completionExtension()]);
      view.dispatch({ effects: StateEffect.appendConfig.of(lspDoc.of({ doc: 1 } as EditorDocContext)) });
      const command = { title: "Apply Completion", command: "jetbrains.kotlin.completion.apply", arguments: ["1"] };
      const kotlin = item({ label: "read", kind: "method", labelDetail: "(name: String)", insertText: "", command });
      applyLspCompletion(view, makeCompletion(kotlin, req), 5, 5, "insert");
      view.dispatch({ changes: { from: 5, insert: "d()" }, annotations: remoteChange.of(true) });
      expect(view.state.doc.toString()).toBe("x.read()\n");
      expect(view.state.selection.main.head).toBe(7);
    } finally {
      setInvokeRoute(null);
    }
  });

  it("completes at every caret whose typed prefix matches the main caret's", () => {
    const { view, req } = setup("a.cr|\nb.cr\nc.xy", "", [EditorState.allowMultipleSelections.of(true)]);
    // Carets after both `cr`s (the main one first) and after `xy`.
    view.dispatch({
      selection: EditorSelection.create(
        [EditorSelection.cursor(4), EditorSelection.cursor(9), EditorSelection.cursor(14)],
        0,
      ),
    });
    applyLspCompletion(view, makeCompletion(item({ insertText: "create", kind: "property" }), req), 2, 4, "insert");
    expect(view.state.doc.toString()).toBe("a.create\nb.create\nc.xy");
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([8, 17]);
    expect(view.state.selection.main.head).toBe(8);
  });

  it("inserts a snippet at several carets as text, each caret at its first stop", () => {
    const { view, req } = setup("x = ma|\ny = ma", "", [EditorState.allowMultipleSelections.of(true)]);
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(6), EditorSelection.cursor(13)], 0) });
    const snippet = item({ label: "max", kind: "function", insertText: "max(${1:a}, ${2:b})", isSnippet: true });
    applyLspCompletion(view, makeCompletion(snippet, req), 4, 6, "insert");
    expect(view.state.doc.toString()).toBe("x = max(a, b)\ny = max(a, b)");
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([8, 22]);
    expect(view.state.selection.mainIndex).toBe(0);
  });

  it("repeats an item its server inserts at the other carets when the edit lands", async () => {
    setInvokeRoute(() => Promise.resolve(null));
    try {
      const { view, req } = setup("p.ref|\nq.ref\n", "", [
        completionExtension(),
        EditorState.allowMultipleSelections.of(true),
      ]);
      view.dispatch({ effects: StateEffect.appendConfig.of(lspDoc.of({ doc: 1 } as EditorDocContext)) });
      view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(5), EditorSelection.cursor(11)], 0) });
      const command = { title: "Apply Completion", command: "jetbrains.kotlin.completion.apply", arguments: ["1"] };
      const kotlin = item({ label: "refreshName", labelDetail: "()", insertText: "", command });
      applyLspCompletion(view, makeCompletion(kotlin, req), 5, 5, "insert");
      expect(view.state.selection.ranges).toHaveLength(2);
      const local: string[] = [];
      view.dispatch({
        effects: StateEffect.appendConfig.of(
          EditorView.updateListener.of((u) => {
            for (const tr of u.transactions)
              if (tr.docChanged && !tr.annotation(remoteChange)) local.push(tr.newDoc.toString());
          }),
        ),
      });
      view.dispatch({ changes: { from: 5, insert: "reshName()" }, annotations: remoteChange.of(true) });
      await vi.waitFor(() => expect(view.state.doc.toString()).toBe("p.refreshName()\nq.refreshName()\n"));
      // The repeated edit is the editor's own: the document model receives it.
      expect(local).toEqual(["p.refreshName()\nq.refreshName()\n"]);
      expect(view.state.selection.ranges.map((r) => r.head)).toEqual([15, 31]);
      expect(view.state.selection.main.head).toBe(15);
    } finally {
      setInvokeRoute(null);
    }
  });

  it("repeats a server's insertion only at carets after the same typed text", async () => {
    setInvokeRoute(() => Promise.resolve(null));
    try {
      const { view, req } = setup("p.ref|\nq.oth\n", "", [
        completionExtension(),
        EditorState.allowMultipleSelections.of(true),
      ]);
      view.dispatch({ effects: StateEffect.appendConfig.of(lspDoc.of({ doc: 1 } as EditorDocContext)) });
      view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(5), EditorSelection.cursor(11)], 0) });
      const command = { title: "Apply Completion", command: "jetbrains.kotlin.completion.apply", arguments: ["1"] };
      const kotlin = item({ label: "refreshName", labelDetail: "()", insertText: "", command });
      applyLspCompletion(view, makeCompletion(kotlin, req), 2, 5, "insert");
      view.dispatch({ changes: { from: 5, insert: "reshName()" }, annotations: remoteChange.of(true) });
      await new Promise((r) => setTimeout(r, 0));
      expect(view.state.doc.toString()).toBe("p.refreshName()\nq.oth\n");
    } finally {
      setInvokeRoute(null);
    }
  });

  it("adds parentheses at each caret only where no call follows", () => {
    const { view, req } = setup("a.cr|\nb.cr()", "", [EditorState.allowMultipleSelections.of(true)]);
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(4), EditorSelection.cursor(9)], 0) });
    applyLspCompletion(view, makeCompletion(item({ insertText: "create" }), req), 2, 4, "insert");
    expect(view.state.doc.toString()).toBe("a.create()\nb.create()");
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([9, 19]);
  });

  it("leaves a LaTeX command without parentheses at several carets", () => {
    const { view, req } = setup("\\sec|\n\\sec", "", [EditorState.allowMultipleSelections.of(true)]);
    view.dispatch({ selection: EditorSelection.create([EditorSelection.cursor(4), EditorSelection.cursor(9)], 0) });
    const command = item({ kind: "function", insertText: "section", detail: "built-in" });
    applyLspCompletion(view, makeCompletion(command, { ...req, languageId: "latex" }), 1, 4, "insert");
    expect(view.state.doc.toString()).toBe("\\section\n\\section");
    expect(view.state.selection.ranges.map((r) => r.head)).toEqual([8, 17]);
  });

  it.each([false, true])("keeps Java references free of parameter hints with multiple carets: %s", async (multiple) => {
    const { view, req } = setup(multiple ? "Demo::getOr|\ndemo.getOr" : "Demo::getOr|", "", [
      EditorState.allowMultipleSelections.of(true),
    ]);
    if (multiple) {
      view.dispatch({
        selection: EditorSelection.create([
          EditorSelection.cursor(req.pos),
          EditorSelection.cursor(view.state.doc.length),
        ]),
      });
    }
    const hints = vi.spyOn(signature, "triggerSignatureHelp").mockImplementation(() => {});
    try {
      const method = item({
        insertText: "getOrderNo",
        labelDetail: "()",
        command: { title: "Show parameter hints", command: "editor.action.triggerParameterHints", arguments: [] },
      });
      applyLspCompletion(view, makeCompletion(method, { ...req, languageId: "java" }), 6, req.pos, "insert");
      const reference = "Demo::getOrderNo";
      const expected = multiple ? reference + "\ndemo.getOrderNo()" : reference;
      expect(view.state.doc.toString()).toBe(expected);
      expect(view.state.selection.ranges.map((range) => range.head)).toEqual(
        multiple ? [reference.length, expected.length] : [reference.length],
      );
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(hints).not.toHaveBeenCalled();
    } finally {
      hints.mockRestore();
    }
  });

  it("does not register a scope when jumping outside closing brackets is off", () => {
    const { view, req } = setup("service.cr|");
    applyLspCompletion(view, makeCompletion(item(), req), 8, 10, "insert");
    expect(tabOutOfScope(view)).toBe(false);
  });

  it("keeps overloads sharing a filterText apart", () => {
    const { req } = setup("x.ti|");
    const [a, b] = ["times(other: Int)", "times(other: Long)"].map((label) =>
      makeCompletion(item({ label, filterText: "times" }), req),
    );
    expect([a!.label, b!.label]).toEqual(["times", "times"]);
    expect(a!.apply).not.toBe(b!.apply);
  });

  it("keeps same-name imports from different modules apart", () => {
    const { req } = setup("@RequestBod|");
    const packages = ["org.springframework.web.bind.annotation", "io.swagger.v3.oas.annotations.parameters"];
    const [a, b] = packages.map((labelDescription) =>
      makeCompletion(
        item({ label: "RequestBody", kind: "interface", insertText: "RequestBody", labelDescription }),
        req,
      ),
    );
    expect([a!.label, b!.label]).toEqual(["RequestBody", "RequestBody"]);
    expect(a!.detail).toBeUndefined();
    expect(b!.detail).toBeUndefined();
    expect(typeColumnText(a!.lsp)).toBe(packages[0]);
    expect(typeColumnText(b!.lsp)).toBe(packages[1]);
    expect(a!.apply).not.toBe(b!.apply);
  });

  it("completes a keyword rather than a declaration snippet with the same name", async () => {
    const { view } = setup("public interf| Demo {}");
    setInvokeRoute((cmd) => {
      if (cmd === "cancel_request") return Promise.resolve(null);
      if (cmd === "lsp_completion") {
        return Promise.resolve({
          isIncomplete: false,
          items: [
            item({ label: "interface", kind: "keyword", insertText: "interface" }),
            item({
              label: "interface",
              kind: "snippet",
              insertText: "public interface ${1:Demo} {\n\t$0\n}",
              isSnippet: true,
            }),
          ],
        });
      }
      return Promise.resolve(null);
    });
    try {
      view.dispatch({
        effects: StateEffect.appendConfig.of([
          lspDoc.of({ doc: 7151, path: "/p/Demo.java", language: "java", uiMode: "Java", readOnly: false }),
          completionExtension(),
        ]),
      });
      startCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(1));
      expect((currentCompletions(view.state)[0] as unknown as { lsp: CompletionItem }).lsp.kind).toBe("keyword");
    } finally {
      setInvokeRoute(null);
    }
  });

  it.each([
    { doc: "    @Over|\n", label: "Override", kind: "interface" as const, expected: "    @Override\n" },
    { doc: "for (;;) { brea|\n}", label: "break", kind: "keyword" as const, expected: "for (;;) { break;\n}" },
    { doc: "    whi|\n", label: "while", kind: "keyword" as const, expected: "    while ()\n" },
  ])("applies Java-specific text for $label in a Java editor", async ({ doc, label, kind, expected }) => {
    const { view } = setup(doc);
    setInvokeRoute((cmd) => {
      if (cmd === "cancel_request") return Promise.resolve(null);
      if (cmd === "lsp_completion") {
        const insertText = kind === "interface" ? `${label} ` : label;
        return Promise.resolve({ isIncomplete: false, items: [item({ label, kind, insertText, isSnippet: true })] });
      }
      return Promise.resolve(null);
    });
    try {
      view.dispatch({
        effects: StateEffect.appendConfig.of([
          lspDoc.of({ doc: 7234, path: "/p/Demo.java", language: "java", uiMode: "Java", readOnly: false }),
          completionExtension(),
        ]),
      });
      startCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(1));
      // The lookup ignores an accept right after it opens.
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(acceptCompletion(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(expected);
    } finally {
      setInvokeRoute(null);
    }
  });

  it.each(["(", " "])("takes %j as part of the parentheses a keyword already got", async (key) => {
    const { view } = setup("    whi|\n", "", [java()]);
    setInvokeRoute((cmd) =>
      Promise.resolve(
        cmd === "lsp_completion"
          ? { isIncomplete: false, items: [item({ label: "while", kind: "keyword", insertText: "while" })] }
          : null,
      ),
    );
    try {
      view.dispatch({
        effects: StateEffect.appendConfig.of([
          lspDoc.of({ doc: 7235, path: "/p/Demo.java", language: "java", uiMode: "Java", readOnly: false }),
          completionExtension(),
        ]),
      });
      startCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 100));
      // ↓ focuses the lookup, so a commit character accepts the item.
      view.contentDOM.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
      view.contentDOM.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
      expect(view.state.doc.toString()).toBe("    while ()\n");
      expect(view.state.selection.main.head).toBe("    while (".length);
    } finally {
      setInvokeRoute(null);
    }
  });

  it.each([
    { source: "Demo::getOr|", insertText: "getOrderNo", isSnippet: false, expected: "Demo::getOrderNo" },
    { source: "Demo::getOr|", insertText: "getOrderNo(${1:index})", isSnippet: true, expected: "Demo::getOrderNo" },
    { source: "Demo::getOr|", insertText: "getOrderNo$0", isSnippet: true, expected: "Demo::getOrderNo" },
    {
      source: "Demo::<String>getOr|",
      insertText: "getOrderNo",
      isSnippet: false,
      expected: "Demo::<String>getOrderNo",
    },
    {
      source: "Demo:: /* getter */ getOr|",
      insertText: "getOrderNo",
      isSnippet: false,
      expected: "Demo:: /* getter */ getOrderNo",
    },
    { source: "demo.getOr|", insertText: "getOrderNo", isSnippet: false, expected: "demo.getOrderNo()" },
    {
      source: "demo.getOr|::anotherMethod",
      insertText: "getOrderNo",
      isSnippet: false,
      expected: "demo.getOrderNo()::anotherMethod",
    },
  ])("accepts $insertText at $source in Java", async ({ source, insertText, isSnippet, expected }) => {
    const { view } = setup(source, "", [java()]);
    setInvokeRoute((cmd) =>
      Promise.resolve(
        cmd === "lsp_completion"
          ? {
              isIncomplete: false,
              items: [item({ label: "getOrderNo", kind: "method", insertText, isSnippet })],
            }
          : null,
      ),
    );
    try {
      view.dispatch({
        effects: StateEffect.appendConfig.of([
          lspDoc.of({ doc: 7512, path: "/p/Demo.java", language: "java", uiMode: "Java", readOnly: false }),
          completionExtension(),
        ]),
      });
      startCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(acceptCompletion(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(expected);
    } finally {
      setInvokeRoute(null);
    }
  });

  it.each([
    { prefix: "€pri", name: "€price", isSnippet: false },
    { prefix: "‿val", name: "‿value", isSnippet: true },
    { prefix: "get€", name: "get€code", isSnippet: false },
    { prefix: "co\u200C", name: "co\u200Cde", isSnippet: true },
  ])("inserts only the Java reference name $name", ({ prefix, name, isSnippet }) => {
    const qualifier = "Demo::";
    const { view, req } = setup(`${qualifier}${prefix}|`, "", [java()]);
    const method = item({
      kind: "method",
      label: name,
      insertText: isSnippet ? name + "(${1:value})" : name,
      labelDetail: "()",
      isSnippet,
    });
    applyLspCompletion(
      view,
      makeCompletion(method, { ...req, languageId: "java" }),
      qualifier.length,
      req.pos,
      "insert",
    );
    expect(view.state.doc.toString()).toBe(qualifier + name);
  });

  it("lists same-name Java imports from different packages", async () => {
    const { view } = setup("@RequestBod|");
    const packages = ["org.springframework.web.bind.annotation", "io.swagger.v3.oas.annotations.parameters"];
    setInvokeRoute((cmd) => {
      if (cmd === "cancel_request") return Promise.resolve(null);
      if (cmd === "lsp_completion") {
        return Promise.resolve({
          isIncomplete: false,
          items: packages.map((labelDescription) =>
            item({ label: "RequestBody", kind: "interface", insertText: "RequestBody", labelDescription }),
          ),
        });
      }
      return Promise.resolve(null);
    });
    try {
      view.dispatch({
        effects: StateEffect.appendConfig.of([
          lspDoc.of({ doc: 7144, path: "/p/Demo.java", language: "java", uiMode: "Java", readOnly: false }),
          completionExtension(),
        ]),
      });
      startCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(2));
      expect(
        currentCompletions(view.state).map((c) => typeColumnText((c as unknown as { lsp: CompletionItem }).lsp)),
      ).toEqual(packages);
    } finally {
      setInvokeRoute(null);
    }
  });

  it("replaces the rest of the identifier with ⇥", () => {
    const { view, req } = setup("service.cr|Order()");
    applyLspCompletion(view, makeCompletion(item({ insertText: "create" }), req), 8, 10, "replace");
    expect(view.state.doc.toString()).toBe("service.create()");
  });

  it("leaves the caret inside a call snippet without stops, past `)` once nothing takes arguments", async () => {
    const { view, req } = setup("new Arr|");
    view.dispatch({ effects: StateEffect.appendConfig.of(lspDoc.of({ doc: 1 } as EditorDocContext)) });
    apply(view, makeCompletion(item({ kind: "constructor", insertText: "ArrayList<>()", isSnippet: true }), req), 4);
    expect(view.state.doc.toString()).toBe("new ArrayList<>()");
    expect(view.state.selection.main.head).toBe(16);
    // Signature help fails outside Tauri: nothing to pass.
    await vi.waitFor(() => expect(view.state.selection.main.head).toBe(17));
  });

  it("uses the server's ⇥ range when given", () => {
    const { view, req } = setup("a.cr|Order.x");
    const c = makeCompletion(
      item({
        kind: "field",
        insertText: "create",
        replaceRange: { start: { line: 0, col: 2 }, end: { line: 0, col: 4 } },
        replaceRangeTab: { start: { line: 0, col: 2 }, end: { line: 0, col: 9 } },
      }),
      req,
    );
    applyLspCompletion(view, c, 2, 4, "replace");
    expect(view.state.doc.toString()).toBe("a.create.x");
  });

  it("honours the server's replace range shifted by text typed since the request", () => {
    const { view, req } = setup("x.c|", "re");
    const c = makeCompletion(
      item({ insertText: "create()", replaceRange: { start: { line: 0, col: 2 }, end: { line: 0, col: 3 } } }),
      req,
    );
    apply(view, c, 2);
    expect(view.state.doc.toString()).toBe("x.create()");
  });

  // An auto-import from the previous item lands above while this item's list is open.
  it.each([false, true])(
    "keeps the typed text when an import was added above since the request (snippet: %s)",
    (isSnippet) => {
      const { view, req } = setup("let a: MyAlias;\nlet b: Rec|", "", [recentChanges]);
      const header = 'import { MyAlias } from "./a";\n\n';
      view.dispatch({ changes: { from: 0, insert: header } });
      view.dispatch({
        changes: { from: view.state.doc.length, insert: "o" },
        selection: { anchor: view.state.doc.length + 1 },
      });
      const start = "let b: ".length;
      const c = makeCompletion(
        item({
          label: "Record",
          kind: "interface",
          insertText: "Record",
          isSnippet,
          replaceRange: { start: { line: 1, col: start }, end: { line: 1, col: start + 3 } },
        }),
        req,
      );
      const head = view.state.selection.main.head;
      applyLspCompletion(view, c, head - 4, head, "insert");
      expect(view.state.doc.toString()).toBe(`${header}let a: MyAlias;\nlet b: Record`);
      expect(view.state.selection.main.head).toBe(view.state.doc.length);
    },
  );

  it("maps an item through edits made since its request", () => {
    const state = EditorState.create({ doc: "ab", extensions: [recentChanges] });
    const start = state.doc;
    const next = state
      .update({ changes: { from: 0, insert: "x" } })
      .state.update({ changes: { from: 3, insert: "y" } }).state;
    expect(changesSince(next, start)?.mapPos(2, 1)).toBe(4);
    expect(changesSince(next, next.doc)?.empty).toBe(true);
    expect(changesSince(next, EditorState.create({ doc: "ab" }).doc)).toBeNull();
  });

  for (const mode of ["insert", "replace"] as const) {
    for (const prefix of ["", "v"]) {
      it(`${mode} leaves the caret after a field snippet accepted at root.${prefix}`, () => {
        const { view, req, pos } = setup(`int a = root.${prefix}|Suffix`);
        const start = "int a = root.".length;
        const c = makeCompletion(
          item({
            label: "val",
            kind: "field",
            insertText: "val",
            isSnippet: true,
            replaceRange: { start: { line: 0, col: start }, end: { line: 0, col: pos } },
          }),
          req,
        );
        applyLspCompletion(view, c, start, pos, mode);
        expect(view.state.doc.toString()).toBe(`int a = root.val${mode === "insert" ? "Suffix" : ""}`);
        expect(view.state.selection.main.head).toBe(start + 3);
      });
    }

    it(`${mode} places a fieldless snippet after imports and a cached UTF-16 prefix`, () => {
      const { view, req, pos } = setup("\n/* 😀 */ root.|Suffix", "v");
      const c = makeCompletion(
        item({
          label: "val",
          kind: "field",
          insertText: "val",
          isSnippet: true,
          replaceRange: { start: { line: 1, col: pos - 1 }, end: { line: 1, col: pos - 1 } },
          additionalEdits: [{ range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } }, new_text: "import X;" }],
        }),
        req,
      );
      applyLspCompletion(view, c, pos, pos + 1, mode);
      expect(view.state.doc.toString()).toBe(`import X;\n/* 😀 */ root.val${mode === "insert" ? "Suffix" : ""}`);
      expect(view.state.selection.main.head).toBe(pos + "import X;val".length);
    });

    for (const typed of ["", "iter"]) {
      it(`${mode} removes the expression a postfix item expands when "${typed}" was typed after the request`, () => {
        const { view, req, pos } = setup("  list.|", typed);
        const at = (from: number, to: number) => ({ start: { line: 0, col: from }, end: { line: 0, col: to } });
        const c = makeCompletion(
          item({
            label: "iter",
            kind: "snippet",
            insertText: "for (String ${1:item} : list) {}",
            isSnippet: true,
            replaceRange: at(pos, pos),
            additionalEdits: [{ range: at(2, pos), new_text: "" }],
          }),
          req,
        );
        applyLspCompletion(view, c, pos, pos + typed.length, mode);
        expect(view.state.doc.toString()).toBe("  for (String item : list) {}");
        const { from, to } = view.state.selection.main;
        expect(view.state.sliceDoc(from, to)).toBe("item");
      });
    }

    for (const shape of ["textEdit", "insertReplace", "noEdit"] as const) {
      for (const isSnippet of [false, true]) {
        it(`${mode} replaces a mixed-case prefix typed after a ${shape} request (snippet: ${isSnippet})`, () => {
          const { view, req, pos } = setup("/* 😀 */ System.out.|Suffix", "Print");
          const range = { start: { line: 0, col: pos }, end: { line: 0, col: pos } };
          const c = makeCompletion(
            item({
              label: "print",
              filterText: "print(Object obj) : void",
              insertText: isSnippet ? "print(${0})" : "print()",
              isSnippet,
              replaceRange: shape === "noEdit" ? null : range,
              replaceRangeTab: shape === "insertReplace" ? { ...range, end: { line: 0, col: pos + 6 } } : null,
            }),
            req,
          );
          applyLspCompletion(view, c, pos, pos + 5, mode);
          expect(view.state.doc.toString()).toBe(`/* 😀 */ System.out.print()${mode === "insert" ? "Suffix" : ""}`);
        });
      }
    }

    it(`${mode} accepts the fresh JDT.LS Print response range`, () => {
      const { view, req } = setup("        System.out.Print|");
      const c = makeCompletion(
        item({
          label: "print",
          filterText: "print(Object obj) : void",
          insertText: "print(${0});",
          isSnippet: true,
          replaceRange: { start: { line: 0, col: 19 }, end: { line: 0, col: 24 } },
        }),
        req,
      );
      applyLspCompletion(view, c, 19, 24, mode);
      expect(view.state.doc.toString()).toBe("        System.out.print();");
    });
  }

  for (const mode of ["insert", "replace"] as const) {
    it(`${mode} accepts a cached lookup requested before typing Print`, async () => {
      const { view, req, pos } = setup("System.out.|Suffix");
      const c = makeCompletion(
        item({
          label: "print",
          filterText: "print(Object obj) : void",
          insertText: "print(${0})",
          isSnippet: true,
          replaceRange: { start: { line: 0, col: pos }, end: { line: 0, col: pos } },
        }),
        req,
      );
      const source = vi.fn(() => ({ from: pos, options: [c], validFor: /^\w*$/ }));
      view.dispatch({
        effects: StateEffect.appendConfig.of([
          completionExtension(),
          EditorState.languageData.of(() => [{ openideaCompletion: source }]),
        ]),
      });
      startCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(1));
      view.dispatch({
        changes: { from: pos, insert: "Print" },
        selection: { anchor: pos + 5 },
        userEvent: "input.type",
      });
      await vi.waitFor(() => expect(currentCompletions(view.state)[0]).toBe(c));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(
        mode === "insert"
          ? acceptCompletion(view)
          : runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Tab" }), "editor"),
      ).toBe(true);
      expect(source).toHaveBeenCalledTimes(1);
      expect(view.state.doc.toString()).toBe(`System.out.print()${mode === "insert" ? "Suffix" : ""}`);
    });
  }

  for (const template of [false, true]) {
    it(`replaces mixed-case prefixes in contributed ${template ? "snippet" : "word"} completions`, async () => {
      const { view } = setup("Print|");
      const source: CompletionSource = () => ({
        from: 0,
        options: [{ label: "print", apply: template ? snippet("print(#{})") : "print" }],
      });
      view.dispatch({
        effects: StateEffect.appendConfig.of([
          completionExtension(),
          EditorState.languageData.of(() => [{ openideaCompletion: source }]),
        ]),
      });
      startCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(acceptCompletion(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(template ? "print()" : "print");
    });
  }

  it.each(['return render(request, "shop/pro|", context)', '{% include "shop/pro|" %}'])(
    "keeps the full path range ahead of word templates in %s",
    async (doc) => {
      const { view, pos } = setup(doc);
      const word: CompletionSource = () => ({
        from: pos - 3,
        options: [{ label: "todo" }, { label: "date" }],
        validFor: /^\w*$/,
      });
      const path: CompletionSource = () => ({
        from: pos - "shop/pro".length,
        options: [{ label: "shop/product_list.html", type: "file" }],
        validFor: /^[^"'\n]*$/,
      });
      view.dispatch({
        effects: StateEffect.appendConfig.of([
          completionExtension(),
          EditorState.languageData.of(() => [{ openideaCompletion: word }, { openideaCompletion: path }]),
        ]),
      });
      startCompletion(view);
      await vi.waitFor(() =>
        expect(currentCompletions(view.state).map((option) => option.label)).toEqual(["shop/product_list.html"]),
      );
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(acceptCompletion(view)).toBe(true);
      expect(view.state.doc.toString()).toBe(doc.replace("shop/pro|", "shop/product_list.html"));
    },
  );

  it("preserves filter: false and extra metadata when a single longest-prefix source wins", () => {
    const shorter: CompletionResult = {
      from: 8,
      options: [{ label: "todo" }],
      validFor: /^\w*$/,
    };
    const validFor = () => true;
    const getMatch = () => [0, 2];
    const update = () => null;
    const longest: CompletionResult = {
      from: 5,
      to: 10,
      options: [{ label: "^4.19.0" }],
      filter: false,
      validFor,
      getMatch,
      update,
      commitCharacters: ["."],
    };
    const merged = mergeResults([shorter, longest]);
    expect(merged).toBe(longest);
    expect(merged?.filter).toBe(false);
    expect(merged?.validFor).toBe(validFor);
    expect(merged?.getMatch).toBe(getMatch);
    expect(merged?.update).toBe(update);
    expect(merged?.commitCharacters).toEqual(["."]);
  });

  it("merges equal-prefix winners in registration order and drops shorter prefixes", () => {
    const first: CompletionResult = {
      from: 4,
      to: 9,
      options: [{ label: "first-a" }, { label: "first-b" }],
      validFor: /^\w*$/,
    };
    const shorter: CompletionResult = {
      from: 7,
      options: [{ label: "shorter" }],
      validFor: /^\w*$/,
    };
    const second: CompletionResult = {
      from: 4,
      to: 10,
      options: [{ label: "second-a" }],
      validFor: /^\w*$/,
    };
    const merged = mergeResults([first, shorter, second]);
    expect(merged).toEqual({
      from: 4,
      to: 9,
      options: [{ label: "first-a" }, { label: "first-b" }, { label: "second-a" }],
      validFor: /^\w*$/,
    });

    const differentValidFor = mergeResults([first, { ...second, validFor: /^[\w-]*$/ }]);
    expect(differentValidFor?.options.map((o) => o.label)).toEqual(["first-a", "first-b", "second-a"]);
    expect(differentValidFor?.validFor).toBeUndefined();
  });

  it("applies additional edits (imports) in the same change", () => {
    const { view, req } = setup("\nfoo.ba|");
    const c = makeCompletion(
      item({
        kind: "field",
        insertText: "bar",
        additionalEdits: [{ range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } }, new_text: "import bar;" }],
      }),
      req,
    );
    apply(view, c, 5);
    expect(view.state.doc.toString()).toBe("import bar;\nfoo.bar");
  });

  it("adds parentheses to a called function and opens its parameters", () => {
    const { view, req } = setup("svc.cr|");
    apply(view, makeCompletion(item({ insertText: "create", labelDetail: "(req: Req)" }), req), 4);
    expect(view.state.doc.toString()).toBe("svc.create()");
    expect(view.state.selection.main.head).toBe(11);
  });

  it("places the caret after the parentheses of a parameterless call", () => {
    const { view, req } = setup("svc.cl|");
    apply(view, makeCompletion(item({ insertText: "close", labelDetail: "()" }), req), 4);
    expect(view.state.doc.toString()).toBe("svc.close()");
    expect(view.state.selection.main.head).toBe(11);
  });

  it("inserts a LaTeX command without parentheses (TexLab lists every command as a function)", () => {
    const { view, req } = setup("\\sec|");
    const command = item({ kind: "function", insertText: "section", detail: "built-in" });
    apply(view, makeCompletion(command, { ...req, languageId: "latex" }), 1);
    expect(view.state.doc.toString()).toBe("\\section");
    expect(view.state.selection.main.head).toBe(8);
  });

  it("adds parentheses to a completed control-flow keyword where the language uses them", () => {
    const { view, req, pos } = setup("i|");
    const keyword = item({ label: "if", kind: "keyword", insertText: "if" });
    apply(view, makeCompletion(keyword, { ...req, languageId: "java" }), pos - 1);
    expect(view.state.doc.toString()).toBe("if ()");
    expect(view.state.selection.main.head).toBe(4);
  });

  it("leaves a completed control-flow keyword alone in a language written without parentheses", () => {
    const { view, req, pos } = setup("i|");
    const keyword = item({ label: "if", kind: "keyword", insertText: "if" });
    apply(view, makeCompletion(keyword, { ...req, languageId: "swift" }), pos - 1);
    expect(view.state.doc.toString()).toBe("if");
    expect(view.state.selection.main.head).toBe(2);
  });

  it("keeps control-flow keyword parentheses off when the setting is off", () => {
    useProject.setState({ settings: { editor: { completion: { insertParentheses: false } } } as unknown as Settings });
    try {
      const { view, req, pos } = setup("i|");
      const keyword = item({ label: "if", kind: "keyword", insertText: "if" });
      apply(view, makeCompletion(keyword, { ...req, languageId: "java" }), pos - 1);
      expect(view.state.doc.toString()).toBe("if");
      expect(view.state.selection.main.head).toBe(2);
    } finally {
      useProject.setState({ settings: null });
    }
  });

  it("expands snippets with fields", () => {
    const { view, req } = setup("pri|");
    apply(view, makeCompletion(item({ insertText: "println!(${1:arg})$0", isSnippet: true }), req), 0);
    expect(view.state.doc.toString()).toBe("println!(arg)");
    const sel = view.state.selection.main;
    expect(view.state.sliceDoc(sel.from, sel.to)).toBe("arg");
  });
});

describe("insert parentheses", () => {
  const line = (text: string) => ({ from: 0, text });
  it("applies to plain callables only", () => {
    expect(callParens(item(), "typescript", line("a.cr"), 2, 4)).toBe("inside");
    expect(callParens(item(), "typescript", line("a.cr𠮷"), 2, 4)).toBeNull();
    expect(callParens(item({ kind: "field" }), "typescript", line("a.cr"), 2, 4)).toBeNull();
    expect(callParens(item({ isSnippet: true }), "typescript", line("a.cr"), 2, 4)).toBeNull();
    expect(callParens(item({ insertText: "create()" }), "typescript", line("a.cr"), 2, 4)).toBeNull();
    expect(callParens(item({ insertText: "" }), "typescript", line("a.cr"), 4, 4)).toBeNull();
  });

  it("skips calls that already have parentheses and imports", () => {
    expect(callParens(item(), "typescript", line("a.cr(x)"), 2, 4)).toBeNull();
    expect(callParens(item(), "typescript", line("cr'"), 0, 2)).toBeNull();
    expect(callParens(item(), "typescript", line('cr"'), 0, 2)).toBeNull();
    expect(callParens(item(), "typescript", line("import { cr"), 9, 11)).toBeNull();
    expect(callParens(item(), "rust", line("use crate::cr"), 11, 13)).toBeNull();
  });

  it("adds parentheses to control-flow keywords in languages whose syntax requires them", () => {
    for (const [language, keyword] of [
      ["java", "if"],
      ["typescript", "while"],
      ["javascript", "for"],
      ["php", "foreach"],
      ["kotlin", "catch"],
      ["csharp", "switch"],
    ] as const) {
      expect(
        callParens(
          item({ label: keyword, kind: "keyword", insertText: keyword }),
          language,
          line(keyword),
          0,
          keyword.length,
        ),
      ).toBe("inside");
    }
  });

  it("leaves control-flow keywords alone in languages written without parentheses", () => {
    const keyword = item({ label: "if", kind: "keyword", insertText: "if" });
    for (const language of ["swift", "python", "go", "rust", "ruby", undefined])
      expect(callParens(keyword, language, line("if"), 0, 2)).toBeNull();
    expect(
      callParens(
        item({ label: "if", kind: "keyword", insertText: "if (${1:condition})", isSnippet: true }),
        "java",
        line("if"),
        0,
        2,
      ),
    ).toBeNull();
    expect(
      callParens(item({ label: "iffy", kind: "keyword", insertText: "iffy" }), "java", line("iffy"), 0, 4),
    ).toBeNull();
    for (const text of ["if(", "if (ready) {"]) expect(callParens(keyword, "java", line(text), 0, 2)).toBeNull();
    expect(callParens(keyword, "java", line("if {"), 0, 2)).toBe("inside");
  });

  it("leaves a LaTeX command alone (TexLab lists every command with the function kind)", () => {
    const command = item({ kind: "function", insertText: "section", detail: "built-in" });
    expect(callParens(command, "latex", line("\\sec"), 0, 4)).toBeNull();
    expect(callParens(command, "typescript", line("cr"), 0, 2)).toBe("inside");
  });

  it("leaves functions alone where a call has no parentheses, but not .NET methods", () => {
    const fn = item({ kind: "function", insertText: "deploy" });
    for (const language of ["haskell", "ocaml", "fsharp", "powershell", "shellscript"])
      expect(callParens(fn, language, line("de"), 0, 2)).toBeNull();
    for (const language of ["fsharp", "powershell"])
      expect(callParens(item({ kind: "method" }), language, line("s.cr"), 2, 4)).toBe("inside");
  });

  // TypeScript lists an imported function as a variable; its resolved detail shows the signature.
  it.each([
    ["variable", "(alias) function getFolderIdFromPath(path: string, options?: {\n}): string | null", "inside"],
    ["variable", "(alias) function now(): Date", "after"],
    // vtsls appends the import line.
    ["variable", "(alias) function nowStamp(): number\nimport nowStamp", "after"],
    ["variable", "(alias) const arrowHelper: (x: number) => number\nimport arrowHelper", "inside"],
    ["variable", "(alias) function f<T>(x: T): T", "inside"],
    ["constant", "const arrow: (x: number) => number", "inside"],
    ["constant", "(alias) const log: (...args: any[]) => void", "inside"],
    ["variable", "let run: <T extends () => void>(f: T) => void", "inside"],
    ["property", "(property) onDone?: () => void", "after"],
    ["field", "(property) K.handler: (e: Event) => void", "inside"],
  ] as const)("adds them to a %s whose detail is a function: %s", (kind, detail, expected) => {
    expect(callParens(item({ kind, detail }), "typescript", line("cr"), 0, 2)).toBe(expected);
  });

  it.each([
    ["variable", null],
    ["variable", "(alias) class Order"],
    ["constant", "const limit: number"],
    ["variable", "let done: (() => void) | undefined"],
    ["variable", "(alias) namespace Utils"],
    ["variable", 'Add import from "@scope/lib"'],
    ["class", "(alias) function create(): Order"],
  ] as const)("leaves a %s with detail %s alone", (kind, detail) => {
    expect(callParens(item({ kind, detail }), "typescript", line("cr"), 0, 2)).toBeNull();
  });

  it("puts the caret after the parentheses of a TypeScript function that takes no arguments", () => {
    expect(
      callParens(item({ kind: "function", detail: "function noArgs(): number" }), "typescript", line("cr"), 0, 2),
    ).toBe("after");
    expect(callParens(item({ detail: "(method) K.stop(): void" }), "typescript", line("cr"), 0, 2)).toBe("after");
    expect(callParens(item({ detail: "(method) K.run(a: number): void" }), "typescript", line("cr"), 0, 2)).toBe(
      "inside",
    );
    expect(callParens(item({ detail: "(method) K.f(): void (+1 overload)" }), "typescript", line("cr"), 0, 2)).toBe(
      "inside",
    );
  });
});

describe("file paths in strings", () => {
  it("are offered in PHP and Blade only once the string reads like a path", () => {
    expect(offersPaths("php", "config('app.")).toBe(false);
    expect(offersPaths("php", "User::create(['na")).toBe(false);
    expect(offersPaths("php", "require './")).toBe(true);
    expect(offersPaths("blade", "@include('partials/")).toBe(true);
  });

  it("are offered as before in other languages", () => {
    expect(offersPaths("typescript", "import x from 'mod")).toBe(true);
    expect(offersPaths("rust", 'include_str!("da')).toBe(true);
  });
});

describe("sort suggestions alphabetically", () => {
  const result = (labels: string[]) => ({ from: 0, options: labels.map((label) => ({ label })), validFor: /^\w*$/ });

  it("filters and orders by name", () => {
    const sorted = sortAlphabetically(result(["zeta", "Alpha", "beta", "gamma", "alphabet"]), "a");
    expect(sorted.filter).toBe(false);
    expect(sorted.options.map((o) => o.label)).toEqual(["Alpha", "alphabet", "beta", "gamma", "zeta"]);
    expect(sortAlphabetically(result(["zeta", "Alpha", "beta"]), "al").options.map((o) => o.label)).toEqual(["Alpha"]);
  });

  it("breaks case and accent ties by display name while keeping each option's highlight", () => {
    const names = ["getÉ", "getE", "gete", "getEA", "get2", "get10"];
    const options = names.map((displayLabel, index) => ({ label: "get" + index, displayLabel }));
    const expected = [...names].sort(
      (a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }) || a.localeCompare(b),
    );
    const sorted = sortAlphabetically({ from: 0, options }, "get");
    expect(sorted.options.map((option) => option.displayLabel)).toEqual(expected);
    for (const option of sorted.options) expect(sorted.getMatch?.(option)).toEqual([0, 3]);
  });

  it("lists names that start with what was typed before matches in their middle", () => {
    const sorted = sortAlphabetically(
      result(["audio", "bdi", "datalist", "details", "dialog", "div", "linearGradient"]),
      "di",
    );
    expect(sorted.options.map((o) => o.label)).toEqual([
      "dialog",
      "div",
      "audio",
      "bdi",
      "datalist",
      "details",
      "linearGradient",
    ]);
    expect(
      sortAlphabetically(result(["blockquote", "button", "feGaussianBlur", "feTurbulence"]), "bu").options.map(
        (o) => o.label,
      ),
    ).toEqual(["button", "blockquote", "feGaussianBlur", "feTurbulence"]);
  });

  it("sorts CamelHumps starts alongside literal prefixes, ignoring leading underscores", () => {
    const sorted = sortAlphabetically(result(["aGv", "getValue", "gvList", "_gv"]), "gv");
    const names = sorted.options.map((o) => o.label);
    expect(names.at(-1)).toBe("aGv");
    expect(names.indexOf("getValue")).toBeLessThan(names.indexOf("gvList"));
  });

  it("highlights the match in the displayed label when lookup text differs", () => {
    const alias = { label: "getValue", displayLabel: "@getValue" };
    const sorted = sortAlphabetically({ from: 0, options: [{ label: "budget" }, alias] }, "get");
    expect(sorted.options[0]).toBe(alias);
    expect(sorted.getMatch?.(alias)).toEqual([1, 4]);
  });

  it("highlights single-character and prefix matches after a display-label prefix", () => {
    const name = { label: "name", displayLabel: "@name" };
    const nearest = (typed: string) =>
      sortByNearest({ from: 0, options: [name], validFor: /^\w*$/ }, typed).getMatch?.(name);
    expect(nearest("n")).toEqual([1, 2]);
    expect(nearest("na")).toEqual([1, 3]);

    const shown = { label: "display", displayLabel: "@shown" };
    const unmatched = sortByNearest({ from: 0, options: [shown], validFor: /^\w*$/ }, "disp");
    expect(unmatched.options).toEqual([shown]);
    expect(unmatched.getMatch?.(shown)).toEqual([]);
  });

  it("orders by the declaration's distance, nearest first", () => {
    const opts = [
      { label: "a_global", sortText: "12.9999.a_global", distance: 900 },
      { label: "z_param", sortText: "12.9999.z_param", distance: 2 },
      { label: "m_local", sortText: "12.9999.m_local", distance: 5 },
      { label: "abs", sortText: "12.9999.abs" },
      { label: "bar_arg", sortText: "12.9999.bar_arg", distance: 1 },
    ];
    const sorted = sortByNearest({ from: 0, options: opts, validFor: /^\w*$/ }, "");
    // A candidate with no known declaration (a builtin) ranks after every measured one.
    expect(sorted.options.map((o) => o.label)).toEqual(["bar_arg", "z_param", "m_local", "a_global", "abs"]);
  });

  it("ranks exact and prefix matches above scattered middle fuzzy matches (#10076)", () => {
    const opts = [
      { label: "baseUserInfoService", type: "field", sortText: "0001", distance: 1 },
      { label: "getCarInfo", type: "method", sortText: "0002", distance: 2 },
      { label: "smsVerifyCode", type: "method", sortText: "0003", distance: 3 },
      { label: "ifState", type: "variable", sortText: "0010", distance: 5 },
      { label: "if", type: "keyword", sortText: "0099" },
    ];
    const sorted = sortByNearest({ from: 0, options: opts, validFor: /^\w*$/ }, "if");
    expect(sorted.options.map((o) => o.label)).toEqual([
      "if",
      "ifState",
      "smsVerifyCode",
      "baseUserInfoService",
      "getCarInfo",
    ]);
  });

  it("keeps the server's own groups: a keyword argument beats an excluded library name", () => {
    // What basedpyright sends: keyword arguments in 06., declared names in 12., excluded in 15.
    const opts = [
      { label: "PRIO_DARWIN_BG", sortText: "15.9999.PRIO_DARWIN_BG.02.os", distance: 1 },
      { label: "print", sortText: "12.9999.print" },
      { label: "end=", sortText: "06.9999.end" },
      { label: "sep=", sortText: "06.9999.sep" },
    ];
    expect([...opts].sort(compareNearest).map((o) => o.label)).toEqual(["end=", "sep=", "print", "PRIO_DARWIN_BG"]);
  });

  it("does not let a nearer excluded name overtake the name the server ranks first", () => {
    // `print` is what the user typed; a same-prefix library name measures "nearer" by line only.
    const opts = [
      { label: "print_call_graph", sortText: "15.9999.print_call_graph.07.asyncio", distance: 0 },
      { label: "print", sortText: "12.9999.print" },
    ];
    expect([...opts].sort(compareNearest).map((o) => o.label)).toEqual(["print", "print_call_graph"]);
  });

  it("keeps a ranking that sortText encodes without the name (rust-analyzer, jdtls)", () => {
    const opts = [
      { label: "far_best", sortText: "7ffffff0", distance: 900 },
      { label: "near_worse", sortText: "7ffffff9", distance: 1 },
    ];
    expect([...opts].sort(compareNearest).map((o) => o.label)).toEqual(["far_best", "near_worse"]);
  });

  it("reorders by distance within a score clangd writes before the name", () => {
    const opts = [
      { label: "far", sortText: "3f800000far", distance: 900 },
      { label: "near", sortText: "3f800000near", distance: 1 },
      { label: "worse", sortText: "3f7fffffworse", distance: 0 },
    ];
    expect([...opts].sort(compareNearest).map((o) => o.label)).toEqual(["worse", "near", "far"]);
  });

  it("lists values before callables when they are equally near", () => {
    // What basedpyright sends for `A.`: the method and the attribute share one bucket.
    const opts = [
      { label: "meth", type: "method", sortText: "10.9999.meth" },
      { label: "attr", type: "variable", sortText: "10.9999.attr" },
      { label: "Inner", type: "class", sortText: "10.9999.Inner" },
    ];
    expect([...opts].sort(compareNearest).map((o) => o.label)).toEqual(["attr", "meth", "Inner"]);
  });

  it("puts a nearer callable above a farther value", () => {
    const opts = [
      { label: "compute", type: "function", sortText: "12.9999.compute", distance: 1 },
      { label: "total", type: "variable", sortText: "12.9999.total", distance: 40 },
    ];
    expect([...opts].sort(compareNearest).map((o) => o.label)).toEqual(["compute", "total"]);
  });

  it("keeps the order a function's keyword arguments come in, not their names'", () => {
    // Same bucket and no distances: the server's own text decides, so `print(sep, end, file,
    // flush)` keeps the signature's order instead of the alphabetical one.
    const opts = [
      { label: "flush=", sortText: "06.9999.flush" },
      { label: "sep=", sortText: "06.9999.sep" },
      { label: "file=", sortText: "06.9999.file" },
      { label: "end=", sortText: "06.9999.end" },
    ];
    // basedpyright numbers them by position in the signature; keep exactly what it sent.
    expect([...opts].sort(compareNearest).map((o) => o.label)).toEqual(["end=", "file=", "flush=", "sep="]);
  });

  it("does not reorder keyword arguments the server already placed", () => {
    // With positions in sortText the order is the signature's, and nothing here changes it.
    const opts = [
      { label: "flush=", sortText: "06.0003.flush" },
      { label: "sep=", sortText: "06.0000.sep" },
      { label: "file=", sortText: "06.0002.file" },
      { label: "end=", sortText: "06.0001.end" },
    ];
    expect([...opts].sort(compareNearest).map((o) => o.label)).toEqual(["sep=", "end=", "file=", "flush="]);
  });

  it("keeps the name order among candidates at the same distance", () => {
    const opts = [
      { label: "gamma", distance: 3 },
      { label: "Alpha", distance: 3 },
      { label: "beta", distance: 3 },
    ];
    const sorted = sortByNearest({ from: 0, options: opts, validFor: /^\w*$/ }, "");
    expect(sorted.options.map((o) => o.label)).toEqual(["Alpha", "beta", "gamma"]);
  });

  it("filters as the server's list does while ordering", () => {
    const opts = [
      { label: "zeta", distance: 1 },
      { label: "alpha", distance: 9 },
    ];
    expect(sortByNearest({ from: 0, options: opts, validFor: /^\w*$/ }, "al").options.map((o) => o.label)).toEqual([
      "alpha",
    ]);
  });

  it("matches substrings, then subsequences", () => {
    expect(matchRanges("getValue", "val")).toEqual([3, 6]);
    expect(matchRanges("getValue", "gv")).toEqual([0, 1, 3, 4]);
    expect(matchRanges("getValue", "x")).toBeNull();
  });
});

describe("lookup commit characters", () => {
  it("finishes only focused lookups unless the setting asks for it (IDEA)", () => {
    expect(commitsLookup(".", true, false)).toBe(true);
    expect(commitsLookup(".", false, false)).toBe(false);
    expect(commitsLookup(".", false, true)).toBe(true);
    expect(commitsLookup("-", true, false)).toBe(false);
    expect(commitsLookup("[", true, false, ["["])).toBe(true);
  });

  it("leaves server commit characters to the lookup", () => {
    const req = { doc: 1, path: "/a.ts", language: "typescript", pos: 0, text: EditorState.create().doc };
    expect(makeCompletion(item({ commitCharacters: ["."] }), req).commitCharacters).toBeUndefined();
  });
});

describe("explicit completion", () => {
  function editor(labels: string[], doc = "pri|", serverItems = false) {
    const source: CompletionSource = (ctx) => {
      const word = ctx.matchBefore(/\w*/);
      const from = word?.from ?? ctx.pos;
      const options = labels.map((label) =>
        serverItems
          ? makeCompletion(item({ label, insertText: label, kind: "field" }), {
              doc: 1,
              path: "/p/a.ts",
              language: "typescript",
              pos: ctx.pos,
              text: ctx.state.doc,
            })
          : { label },
      );
      return { from, options };
    };
    const view = new EditorView({
      state: EditorState.create({
        doc: doc.replace("|", ""),
        selection: { anchor: doc.indexOf("|") },
        extensions: [completionExtension(), EditorState.languageData.of(() => [{ openideaCompletion: source }])],
      }),
      parent: document.body,
    });
    return view;
  }

  it.each([
    ["pri|", "println"],
    ["pri|;", "println;"],
  ])("inserts a sole candidate right away at the end of a prefix (%s)", async (doc, expected) => {
    const view = editor(["println"], doc);
    explicitCompletion(view);
    await vi.waitFor(() => expect(view.state.doc.toString()).toBe(expected), { timeout: 2000 });
    view.destroy();
  });

  it.each(["first|Name", "fir|Name", "first|𐐀Name"])(
    "leaves the lookup open inside an identifier (%s)",
    async (reference) => {
      const doc = `const person = { firstName: "Ada", lastName: "Lovelace" };\nconst value = person.${reference};`;
      const view = editor(["firstName"], doc, true);
      try {
        explicitCompletion(view);
        await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(1));
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(view.state.doc.toString()).toBe(doc.replace("|", ""));
        expect(currentCompletions(view.state)).toHaveLength(1);
        expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Tab" }), "editor")).toBe(true);
        expect(view.state.doc.toString()).toBe(doc.replace(reference, "firstName"));
      } finally {
        view.destroy();
      }
    },
  );

  it("inserts with Tab only while Choose Lookup Item Replace has that shortcut", async () => {
    const view = editor(["println", "print"]);
    const { overrides } = useKeymap.getState();
    const tab = () => runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Tab" }), "editor");
    try {
      explicitCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(2));
      expect(getContext().lookupVisible).toBe(true);
      await new Promise((resolve) => setTimeout(resolve, 100));
      useKeymap.setState({ overrides: { ...overrides, "editor.chooseLookupItemReplace": [] } });
      expect(tab()).toBe(false);
      expect(view.state.doc.toString()).toBe("pri");
      useKeymap.setState({ overrides });
      expect(tab()).toBe(true);
      expect(view.state.doc.toString()).toMatch(/^print/);
      expect(getContext().lookupVisible).toBe(false);
    } finally {
      useKeymap.setState({ overrides });
      view.destroy();
    }
  });

  it("keeps Tab for an explicit lookup that is still inside the interaction delay", async () => {
    const view = editor(["println", "print"]);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    try {
      explicitCompletion(view);
      await vi.waitFor(() => expect(currentCompletions(view.state)).toHaveLength(2));
      expect(runScopeHandlers(view, new KeyboardEvent("keydown", { key: "Tab" }), "editor")).toBe(false);
      expect(completionStatus(view.state)).toBe("active");
      expect(view.state.doc.toString()).toBe("pri");
    } finally {
      now.mockRestore();
      view.destroy();
    }
  });

  it("keeps a sole candidate in the list when auto-insert is off", async () => {
    useProject.setState({ settings: { editor: { completion: { autoInsertSingle: false } } } as unknown as Settings });
    const view = editor(["println"]);
    explicitCompletion(view);
    await new Promise((r) => setTimeout(r, 300));
    expect(view.state.doc.toString()).toBe("pri");
    view.destroy();
    useProject.setState({ settings: null });
  });

  it("shows the list when there are several candidates", async () => {
    const view = editor(["println", "print"]);
    explicitCompletion(view);
    await new Promise((r) => setTimeout(r, 300));
    expect(view.state.doc.toString()).toBe("pri");
    view.destroy();
  });
});

describe("documentation beside the lookup", () => {
  const view = {} as EditorView;
  const space = { left: 0, top: 0, right: 1200, bottom: 800 };
  const option = { left: 100, right: 300, top: 120, bottom: 144 };
  const info = { left: 0, right: 400, top: 0, bottom: 300 };
  const beside = { left: 100, right: 520, top: 100, bottom: 400 };

  const originalWidth = document.documentElement.clientWidth;
  afterEach(() => {
    Object.defineProperty(document.documentElement, "clientWidth", { value: originalWidth, configurable: true });
  });

  /** `windowWidth` is the room the pane may use; the editor's own box does not limit it. */
  function place(list: typeof beside, windowWidth = 1200, bounds = space) {
    Object.defineProperty(document.documentElement, "clientWidth", { value: windowWidth, configurable: true });
    return positionCompletionInfo(view, list, option, info, bounds);
  }

  it("sits right of the list when there is room, top edges aligned", () => {
    const pos = place(beside);
    expect(pos.class).toBe("cm-completionInfo-right");
    expect(pos.style).toContain("top: 0");
    expect(pos.style).toContain("left: calc(100% + 6px)");
    expect(pos.style).toContain("max-width: 440px");
    expect(pos.style).toContain("max-height: 320px");
  });

  it("moves to the left of the list when the right side is narrower", () => {
    const pos = place({ ...beside, left: 700, right: 1120 });
    expect(pos.class).toBe("cm-completionInfo-left");
    expect(pos.style).toContain("right: calc(100% + 6px)");
  });

  it("narrows the pane to the room the window has, not the editor's", () => {
    // A 620px-wide editor would leave 94px; the window leaves 274px.
    const pos = place(beside, 800, { ...space, right: 620 });
    expect(pos.class).toBe("cm-completionInfo-right");
    expect(pos.style).toContain("max-width: 274px");
  });

  it("keeps a readable width in a narrow window rather than covering the list", () => {
    const pos = place(beside, 620);
    expect(pos.class).toBe("cm-completionInfo-right");
    expect(pos.style).toContain("max-width: 220px");
  });

  it("caps the height to the room below the list and to 320px", () => {
    expect(place({ ...beside, top: 700, bottom: 780 }).style).toContain("max-height: 100px");
    expect(place(beside, 1200, { ...space, bottom: 600 }).style).toContain("max-height: 320px");
  });
});

describe("completion footer", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
  });

  it("formats partial results while the language server is still answering", async () => {
    let finishReply = () => {};
    const reply = new Promise((resolve) => {
      finishReply = () => resolve({ isIncomplete: false, items: [] });
    });
    setInvokeRoute((cmd) => (cmd === "lsp_completion" ? reply : Promise.resolve(null)));
    const source: CompletionSource = (ctx) => ({ from: ctx.pos, options: [{ label: "localSuggestion" }] });
    view = new EditorView({
      state: EditorState.create({
        doc: "thing.",
        selection: { anchor: 6 },
        extensions: [
          lspDoc.of({ doc: 902, path: "/p/Example.java", language: "java", uiMode: "Java", readOnly: false }),
          completionExtension(),
          EditorState.languageData.of(() => [{ openideaCompletion: source }]),
        ],
      }),
      parent: document.body,
    });
    try {
      startCompletion(view);
      await vi.waitFor(() => {
        expect(completionStatus(view!.state)).toBe("pending");
        expect(document.querySelector(".cm-tooltip-autocomplete > .cm-lsp-completion-footer")).not.toBeNull();
      });
    } finally {
      closeCompletion(view);
      setInvokeRoute(null);
      finishReply();
    }
  });

  it("stays below the list after CodeMirror rebuilds the options", async () => {
    const source: CompletionSource = (ctx) => ({
      from: ctx.pos,
      options: [{ label: "println" }, { label: "print" }],
    });
    view = new EditorView({
      state: EditorState.create({
        doc: "pri",
        selection: { anchor: 3 },
        extensions: [completionExtension(), EditorState.languageData.of(() => [{ openideaCompletion: source }])],
      }),
      parent: document.body,
    });
    startCompletion(view);
    await vi.waitFor(() =>
      expect(document.querySelector(".cm-tooltip-autocomplete > .cm-lsp-completion-footer")).not.toBeNull(),
    );
    const tooltip = document.querySelector<HTMLElement>(".cm-tooltip-autocomplete")!;
    const footer = tooltip.querySelector<HTMLElement>(":scope > .cm-lsp-completion-footer")!;
    expect(footer.previousElementSibling?.tagName).toBe("UL");

    // CodeMirror removes the <ul> and appends a fresh one when the results change.
    tooltip.querySelector(":scope > ul")!.remove();
    tooltip.appendChild(document.createElement("ul"));
    expect(footer.previousElementSibling).toBeNull();

    view.dispatch({});
    await vi.waitFor(() => expect(footer.previousElementSibling?.tagName).toBe("UL"));
    expect(tooltip.querySelectorAll(":scope > .cm-lsp-completion-footer")).toHaveLength(1);
  });
});

describe("typeColumnText", () => {
  const edit = (new_text: string) => [{ range: { start: { line: 0, col: 0 }, end: { line: 0, col: 0 } }, new_text }];

  it("names the module an auto-import comes from", () => {
    expect(
      typeColumnText({ detail: "Auto-import", additionalEdits: edit("\nfrom collections import OrderedDict") }),
    ).toBe("collections");
    expect(typeColumnText({ detail: "Map<K, V>", additionalEdits: edit("import java.util.HashMap;\n") })).toBe(
      "Map<K, V> (java.util)",
    );
    expect(typeColumnText({ detail: null, additionalEdits: edit("use std::collections::HashMap;\n") })).toBe(
      "std::collections",
    );
    expect(typeColumnText({ detail: null, additionalEdits: edit('import { a } from "./money";\n') })).toBe("./money");
  });

  it("shows the type, not the repeated signature, when the server sends both (JDT.LS `print`)", () => {
    expect(
      typeColumnText({
        labelDescription: "void",
        detail: "PrintStream.print(Object obj) : void",
        additionalEdits: [],
      }),
    ).toBe("void");
    expect(typeColumnText({ labelDescription: "String", detail: "Person.name : String", additionalEdits: [] })).toBe(
      "String",
    );
  });

  it("falls back to the detail when the server sends no description, and names the import source", () => {
    expect(typeColumnText({ labelDescription: null, detail: "Order", additionalEdits: [] })).toBe("Order");
    expect(
      typeColumnText({
        labelDescription: "Auto-import",
        detail: "Auto import from './money'",
        additionalEdits: edit('import { a } from "./money";\n'),
      }),
    ).toBe("./money");
  });

  it.each([
    ["TypeScript", "(method) String.toUpperCase(): string"],
    ["Python", "(value: object) -> str"],
    ["Rust", "fn len(&self) -> usize"],
    ["Go", "func() error"],
  ])("keeps %s details unchanged without label details", (_language, detail) => {
    expect(typeColumnText(item({ detail }))).toBe(detail);
  });

  it.each(["", " \n\t "])("falls back to the signature for a blank description (%j)", (labelDescription) => {
    expect(typeColumnText(item({ labelDescription, detail: "Order" }))).toBe("Order");
  });

  it("keeps a detail that already says where", () => {
    expect(
      typeColumnText({ detail: "java.util.ArrayList", additionalEdits: edit("import java.util.ArrayList;\n") }),
    ).toBe("java.util.ArrayList");
    expect(typeColumnText({ detail: "fn()  ", additionalEdits: [] })).toBe("fn() ");
  });
});

describe("completionBackoff", () => {
  afterEach(() => {
    setInvokeRoute(null);
    clearBackoffs();
  });

  it("backs off automatic typing after unavailable, but lets explicit completion retry and clear backoff", async () => {
    let available = false;
    let completionCalls = 0;
    setInvokeRoute((cmd) => {
      if (cmd === "cancel_request") return Promise.resolve(null);
      if (cmd === "lsp_completion") {
        completionCalls++;
        if (!available) return Promise.reject({ kind: "unavailable", message: "no running language server" });
        return Promise.resolve({
          isIncomplete: false,
          items: [
            item({ label: "volumes", insertText: "volumes" }),
            item({ label: "volumeMounts", insertText: "volumeMounts" }),
          ],
        });
      }
      return Promise.resolve(null);
    });

    const ctx: EditorDocContext = {
      doc: 901,
      path: "/p/deployment.yaml",
      language: "yaml",
      uiMode: "YAML",
      readOnly: false,
    };
    const view = new EditorView({
      state: EditorState.create({
        doc: "v",
        selection: { anchor: 1 },
        extensions: [lspDoc.of(ctx), completionExtension()],
      }),
      parent: document.body,
    });

    // 1. Typing 'o' triggers automatic completion -> backend unavailable -> marks backoff
    view.dispatch({ changes: { from: 1, insert: "o" }, selection: { anchor: 2 }, userEvent: "input.type" });
    await vi.waitFor(() => expect(completionCalls).toBe(1), { timeout: 2000 });

    // 2. Typing 'l' while backed off does not hit `lsp_completion` again
    view.dispatch({ changes: { from: 2, insert: "l" }, selection: { anchor: 3 }, userEvent: "input.type" });
    await new Promise((r) => setTimeout(r, 150));
    expect(completionCalls).toBe(1);

    // 3. Backend/plugin becomes available; explicit completion (Ctrl+Space) bypasses backoff and clears it
    available = true;
    startCompletion(view);
    await vi.waitFor(() => expect(completionCalls).toBe(2), { timeout: 2000 });
    await vi.waitFor(() => expect(currentCompletions(view.state).map((c) => c.label)).toContain("volumes"), {
      timeout: 2000,
    });

    // 4. Close the active popup and start typing a new word: automatic completion queries `lsp_completion` again
    closeCompletion(view);
    view.dispatch({ changes: { from: 3, insert: "\n" }, selection: { anchor: 4 }, userEvent: "input.type" });
    view.dispatch({ changes: { from: 4, insert: "v" }, selection: { anchor: 5 }, userEvent: "input.type" });
    await vi.waitFor(() => expect(completionCalls).toBeGreaterThanOrEqual(3), { timeout: 2000 });

    view.destroy();
  });
});

describe("incomplete completion lists", () => {
  afterEach(() => {
    setInvokeRoute(null);
    clearBackoffs();
  });

  it("keeps filtering a list the server marked incomplete while typing on, then swaps in the server's newer answer", async () => {
    const answers: { col: number; resolve: (list: unknown) => void }[] = [];
    setInvokeRoute((cmd, args) => {
      if (cmd === "cancel_request") return Promise.resolve(null);
      if (cmd === "lsp_completion") {
        const { col } = (args as { pos: { col: number } }).pos;
        return new Promise((resolve) => answers.push({ col, resolve }));
      }
      return Promise.resolve(null);
    });
    const list = (...labels: string[]) => ({
      isIncomplete: true,
      items: labels.map((label) => item({ label, insertText: label, kind: "function" })),
    });
    const view = new EditorView({
      state: EditorState.create({
        doc: "",
        extensions: [
          lspDoc.of({ doc: 902, path: "/p/App.kt", language: "kotlin", uiMode: "Kotlin", readOnly: false }),
          completionExtension(),
        ],
      }),
      parent: document.body,
    });
    const type = (text: string) => {
      const at = view.state.selection.main.head;
      view.dispatch({ changes: { from: at, insert: text }, selection: { anchor: at + 1 }, userEvent: "input.type" });
    };
    const labels = () => currentCompletions(view.state).map((c) => c.label);
    try {
      type("m");
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      // The server is slower than the typist: its answer for `m` arrives after `mut`.
      type("u");
      type("t");
      answers[0]!.resolve(list("mutableListOf", "mutableMapOf", "maxOf"));
      await vi.waitFor(() => expect(labels()).toEqual(["mutableListOf", "mutableMapOf"]));
      // Meanwhile the server is asked again for `mut`; its answer replaces the list on screen.
      await vi.waitFor(() => expect(answers.at(-1)?.col).toBe(3));
      answers.at(-1)!.resolve(list("mutableListOf", "mutableSetOf"));
      await vi.waitFor(() => expect(labels()).toEqual(["mutableListOf", "mutableSetOf"]));
      expect(view.state.doc.toString()).toBe("mut");
    } finally {
      view.destroy();
    }
  });

  it("shows the plugins' items while the server is still answering, then adds the server's", async () => {
    let early!: TestChannel<unknown>;
    let answer!: (list: unknown) => void;
    const cancelled = vi.fn();
    setInvokeRoute((cmd, args) => {
      if (cmd === "cancel_request") cancelled();
      if (cmd !== "lsp_completion") return Promise.resolve(null);
      early = (args as { onEarly: TestChannel<unknown> }).onEarly;
      return new Promise((resolve) => (answer = resolve));
    });
    const list = (isIncomplete: boolean, ...labels: string[]) => ({
      isIncomplete,
      items: labels.map((label) => item({ label, insertText: label })),
    });
    const view = new EditorView({
      state: EditorState.create({
        doc: "C",
        selection: { anchor: 1 },
        extensions: [
          lspDoc.of({ doc: 903, path: "/p/App.axaml", language: "axaml", uiMode: "AXAML", readOnly: false }),
          completionExtension(),
        ],
      }),
      parent: document.body,
    });
    const labels = () => currentCompletions(view.state).map((c) => c.label);
    try {
      explicitCompletion(view);
      await vi.waitFor(() => expect(early).toBeDefined());
      early.onmessage(list(true, "Center"));
      await vi.waitFor(() => expect(labels()).toEqual(["Center"]));
      // One early item is not inserted by itself: the server may list more.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(view.state.doc.toString()).toBe("C");
      answer(list(false, "Center", "Canvas"));
      await vi.waitFor(() => expect(labels().toSorted()).toEqual(["Canvas", "Center"]));
      expect(cancelled).not.toHaveBeenCalled();
    } finally {
      view.destroy();
    }
  });

  it("waits for the server when none of the plugins' early items matches what is typed", async () => {
    let early!: TestChannel<unknown>;
    let answer!: (list: unknown) => void;
    const cancelled = vi.fn();
    setInvokeRoute((cmd, args) => {
      if (cmd === "cancel_request") cancelled();
      if (cmd !== "lsp_completion") return Promise.resolve(null);
      early = (args as { onEarly: TestChannel<unknown> }).onEarly;
      return new Promise((resolve) => (answer = resolve));
    });
    const list = (isIncomplete: boolean, ...labels: string[]) => ({
      isIncomplete,
      items: labels.map((label) => item({ label, insertText: label })),
    });
    const view = new EditorView({
      state: EditorState.create({
        doc: "Ce",
        selection: { anchor: 2 },
        extensions: [
          lspDoc.of({ doc: 904, path: "/p/App.axaml", language: "axaml", uiMode: "AXAML", readOnly: false }),
          completionExtension(),
        ],
      }),
      parent: document.body,
    });
    const labels = () => currentCompletions(view.state).map((c) => c.label);
    try {
      explicitCompletion(view);
      await vi.waitFor(() => expect(early).toBeDefined());
      early.onmessage(list(true, "Stretch"));
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(labels()).toEqual([]);
      answer(list(false, "Stretch", "Center"));
      await vi.waitFor(() => expect(labels()).toEqual(["Center"]));
      expect(cancelled).not.toHaveBeenCalled();
    } finally {
      view.destroy();
    }
  });

  /** An editor whose requests are answered by hand: `early` for the plugins' items, `answer` for the full list. */
  function slowServer(id: number, doc: string) {
    const requests: { col: number; early: (list: unknown) => void; answer: (list: unknown) => void }[] = [];
    setInvokeRoute((cmd, args) => {
      if (cmd !== "lsp_completion") return Promise.resolve(null);
      const { pos, onEarly } = args as { pos: { col: number }; onEarly: TestChannel<unknown> };
      return new Promise((answer) => requests.push({ col: pos.col, early: (list) => onEarly.onmessage(list), answer }));
    });
    const view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: doc.length },
        extensions: [
          lspDoc.of({ doc: id, path: "/p/App.axaml", language: "axaml", uiMode: "AXAML", readOnly: false }),
          completionExtension(),
        ],
      }),
      parent: document.body,
    });
    return {
      view,
      requests,
      labels: () => currentCompletions(view.state).map((c) => c.label),
      type: (text: string) => {
        const at = view.state.selection.main.head;
        view.dispatch({
          changes: { from: at, insert: text },
          selection: { anchor: at + text.length },
          userEvent: "input.type",
        });
      },
    };
  }
  const answerOf = (isIncomplete: boolean, ...labels: string[]) => ({
    isIncomplete,
    items: labels.map((label) => item({ label, insertText: label })),
  });
  const settle = () => new Promise((resolve) => setTimeout(resolve, 150));

  it("keeps waiting for the server's items while typing on in the word after the early list", async () => {
    const { view, requests, labels, type } = slowServer(905, "C");
    try {
      explicitCompletion(view);
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      requests[0]!.early(answerOf(true, "Center", "Circle"));
      await vi.waitFor(() => expect(labels()).toEqual(["Center", "Circle"]));
      for (const letter of "en") {
        type(letter);
        // oxlint-disable-next-line no-await-in-loop -- one keystroke after the other
        await settle();
      }
      expect(labels()).toEqual(["Center"]);
      requests[0]!.answer(answerOf(false, "Center", "Circle", "Century"));
      await vi.waitFor(() => expect(labels().toSorted()).toEqual(["Center", "Century"]));
      expect(requests).toHaveLength(1);
      acceptCompletion(view);
      await vi.waitFor(() => expect(view.state.doc.toString()).toBe("Center()"));
    } finally {
      view.destroy();
    }
  });

  it("asks again for the typed text when the answer after the early list is incomplete", async () => {
    const { view, requests, labels, type } = slowServer(906, "C");
    try {
      explicitCompletion(view);
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      requests[0]!.early(answerOf(true, "Center"));
      await vi.waitFor(() => expect(labels()).toEqual(["Center"]));
      type("e");
      await settle();
      requests[0]!.answer(answerOf(true, "Center", "Century"));
      await vi.waitFor(() => expect(labels()).toContain("Century"));
      await vi.waitFor(() => expect(requests.map((r) => r.col)).toEqual([1, 2]));
      requests[1]!.answer(answerOf(false, "Center", "Century", "Cell"));
      await vi.waitFor(() => expect(labels()).toContain("Cell"));
    } finally {
      view.destroy();
    }
  });

  it("asks anew when a new word starts while the early list's answer is on its way", async () => {
    const { view, requests, labels, type } = slowServer(907, "C");
    try {
      explicitCompletion(view);
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      requests[0]!.early(answerOf(true, "Center"));
      await vi.waitFor(() => expect(labels()).toEqual(["Center"]));
      type(" ");
      type("C");
      await vi.waitFor(() => expect(requests.at(-1)!.col).toBe(3));
      requests[0]!.answer(answerOf(false, "Century"));
      await settle();
      expect(labels()).toEqual([]);
    } finally {
      view.destroy();
    }
  });

  it("adds the server's items around the item the user moved to in the early list", async () => {
    const { view, requests, labels } = slowServer(908, "C");
    try {
      explicitCompletion(view);
      await vi.waitFor(() => expect(requests).toHaveLength(1));
      requests[0]!.early(answerOf(true, "Center", "Circle"));
      await vi.waitFor(() => expect(labels()).toEqual(["Center", "Circle"]));
      view.dispatch({ effects: setSelectedCompletion(1) });
      requests[0]!.answer(answerOf(false, "Canvas", "Center", "Circle"));
      await vi.waitFor(() => expect(labels()).toEqual(["Canvas", "Center", "Circle"]));
      expect(selectedCompletion(view.state)?.label).toBe("Circle");
    } finally {
      view.destroy();
    }
  });
});

describe("`(` completion trigger", () => {
  afterEach(() => {
    setInvokeRoute(null);
    clearBackoffs();
  });

  /** Types `(` into a document of `language` and counts the `lsp_completion` requests. */
  async function parensTypedInto(language: string, uiMode: string, doc: number): Promise<number> {
    let completionCalls = 0;
    setInvokeRoute((cmd) => {
      if (cmd === "cancel_request") return Promise.resolve(null);
      if (cmd === "lsp_completion") {
        completionCalls++;
        return Promise.resolve({ isIncomplete: false, items: [item({ label: "value" })] });
      }
      return Promise.resolve(null);
    });
    const ctx: EditorDocContext = {
      doc,
      path: `/p/Example.${language}`,
      language,
      uiMode,
      readOnly: false,
    };
    const view = new EditorView({
      state: EditorState.create({
        doc: "@Test",
        selection: { anchor: 5 },
        extensions: [lspDoc.of(ctx), completionExtension()],
      }),
      parent: document.body,
    });
    try {
      view.dispatch({ changes: { from: 5, insert: "(" }, selection: { anchor: 6 }, userEvent: "input.type" });
      await new Promise((r) => setTimeout(r, 150));
      return completionCalls;
    } finally {
      view.destroy();
    }
  }

  it("asks the server when ( is typed after a Java annotation", async () => {
    expect(await parensTypedInto("java", "Java", 903)).toBe(1);
  });

  it("does not ask the server when ( is typed in other languages", async () => {
    expect(await parensTypedInto("kotlin", "Kotlin", 904)).toBe(0);
  });
});

describe("declared completion triggers", () => {
  afterEach(() => {
    setInvokeRoute(null);
    clearBackoffs();
  });

  async function triggerTypedInto(
    language: string,
    triggers: string[],
    before: string,
    typed: string,
    doc: number,
  ): Promise<number> {
    let completionCalls = 0;
    setInvokeRoute((cmd) => {
      if (cmd === "cancel_request") return Promise.resolve(null);
      if (cmd === "lsp_completion_triggers") return Promise.resolve(triggers);
      if (cmd === "lsp_completion") {
        completionCalls++;
        return Promise.resolve({ isIncomplete: false, items: [item({ label: "method" })] });
      }
      return Promise.resolve(null);
    });
    const ctx: EditorDocContext = {
      doc,
      path: `/p/Example.${language}`,
      language,
      uiMode: language === "lua" ? "Lua" : null,
      readOnly: false,
    };
    const view = new EditorView({
      state: EditorState.create({
        doc: before,
        selection: { anchor: before.length },
        extensions: [lspDoc.of(ctx), completionExtension()],
      }),
      parent: document.body,
    });
    try {
      view.dispatch({
        changes: { from: before.length, insert: typed },
        selection: { anchor: before.length + typed.length },
        userEvent: "input.type",
      });
      await new Promise((r) => setTimeout(r, 150));
      return completionCalls;
    } finally {
      view.destroy();
    }
  }

  async function colonTypedInto(language: string, triggers: string[], doc: number): Promise<number> {
    return triggerTypedInto(language, triggers, "obj", ":", doc);
  }

  it("asks for completion when the typed character is declared", async () => {
    expect(await colonTypedInto("lua", [".", ":"], 907)).toBe(1);
  });

  it("asks for completion when a plugin declares a quote in XIDL", async () => {
    expect(await triggerTypedInto("xidl", ['"'], "include { ", '"', 910)).toBe(1);
  });

  it("keeps the usual triggers of a language that has its own", async () => {
    expect(await colonTypedInto("rust", [".", ":"], 909)).toBe(0);
  });

  it("does not ask when no declaration includes the character", async () => {
    expect(await colonTypedInto("lua", ["."], 908)).toBe(0);
  });
});

describe("hyphenated completion tokens", () => {
  let view: EditorView | null = null;
  let calls = 0;
  let docId = 950;

  afterEach(() => {
    view?.destroy();
    view = null;
    setInvokeRoute(null);
    calls = 0;
  });

  /** A server item whose replace range covers `[0, end)` of the line. */
  const ranged = (label: string, end: number, start = 0) =>
    item({
      label,
      insertText: label,
      replaceRange: { start: { line: 0, col: start }, end: { line: 0, col: end } },
    });

  function mount(doc: string, caret: number, reply: CompletionItem[], language = "typescriptreact") {
    const id = ++docId;
    setInvokeRoute((cmd, args) => {
      if (cmd === "cancel_request") return Promise.resolve(null);
      if (cmd === "lsp_completion") {
        // A query CodeMirror has scheduled still runs after its view is destroyed, so count only this view's.
        if ((args as { doc: number }).doc === id) calls++;
        return Promise.resolve({ isIncomplete: false, items: reply });
      }
      return Promise.resolve(null);
    });
    view = new EditorView({
      state: EditorState.create({
        doc,
        selection: { anchor: caret },
        extensions: [
          lspDoc.of({
            doc: id,
            path: language === "java" ? "/p/A.java" : "/p/a.tsx",
            language,
            uiMode: language === "java" ? "Java" : "TypeScript React",
            readOnly: false,
          }),
          completionExtension(),
        ],
      }),
      parent: document.body,
    });
    return view;
  }

  const labels = () => currentCompletions(view!.state).map((c) => c.label);

  it("offers Java method completions when Inheritors and both gutter groups are off", async () => {
    const previous = useProject.getState().settings;
    const editor = {
      gutterIconsDisabled: ["inheritors", "supers"],
      inlay: { codeVision: true, codeVisionInheritors: false },
    };
    try {
      useProject.setState({ settings: { editor } as never });
      const text = "result.setS";
      mount(text, text.length, [ranged("setSuccess", text.length, 7)], "java");
      startCompletion(view!);
      await vi.waitFor(() => expect(labels()).toContain("setSuccess"));
    } finally {
      useProject.setState({ settings: previous });
    }
  });

  it("offers items-center when the caret sits after items-c", async () => {
    mount("items-c", 7, [ranged("items-baseline", 7), ranged("items-center", 7)]);
    startCompletion(view!);
    await vi.waitFor(() => expect(labels()).toContain("items-center"));
  });

  it("keeps the list across the hyphen instead of asking again", async () => {
    mount("items", 5, [ranged("items-baseline", 5), ranged("items-center", 5)]);
    startCompletion(view!);
    await vi.waitFor(() => expect(labels()).toHaveLength(2));
    const at = view!.state.selection.main.head;
    view!.dispatch({ changes: { from: at, insert: "-" }, selection: { anchor: at + 1 }, userEvent: "input.type" });

    view!.dispatch({ changes: { from: at + 1, insert: "c" }, selection: { anchor: at + 2 }, userEvent: "input.type" });

    await vi.waitFor(() => expect(labels()).toEqual(["items-center"]));
    expect(completionStatus(view!.state)).toBe("active");
    expect(calls).toBe(1);
  });

  it("ignores a stray item whose range starts later than the rest", async () => {
    mount("items-c", 7, [
      ranged("items-baseline", 7),
      ranged("items-center", 7),
      ranged("items-start", 7),
      ranged("items-end", 7),
      ranged("items-stretch", 7),
      ranged("center", 7, 6),
    ]);
    startCompletion(view!);
    await vi.waitFor(() => expect(labels()).toContain("items-center"));
  });

  it("does not widen a range that is not a single token", async () => {
    mount("this.foo", 8, [ranged("foobar", 8)], "javascript");
    startCompletion(view!);
    await vi.waitFor(() => expect(labels()).toContain("foobar"));
  });

  it("still re-queries when a hyphen does not continue any option", async () => {
    mount("a", 1, [ranged("alpha", 1)], "javascript");
    startCompletion(view!);
    await vi.waitFor(() => expect(labels()).toEqual(["alpha"]));
    const at = view!.state.selection.main.head;
    view!.dispatch({ changes: { from: at, insert: "-b" }, selection: { anchor: at + 2 }, userEvent: "input.type" });
    await vi.waitFor(() => expect(completionStatus(view!.state)).not.toBe("active"));
    await vi.waitFor(() => expect(calls).toBe(2));
  });

  it("prunes a huge list to the options the typed token can still reach", () => {
    const many = Array.from({ length: 3000 }, (_, i) => item({ label: `items-${i}`, insertText: `items-${i}` }));
    many.push(item({ label: "items-center", insertText: "items-center" }));
    const pruned = pruneItems(many, "items-c");
    expect(pruned.items.map((i) => i.label)).toEqual(["items-center"]);
    expect(pruned.prunedBy).toBe("items-c");
  });

  it("leaves small, empty, or unmatched lists alone", () => {
    expect(pruneItems([item({ label: "a" })], "a").prunedBy).toBeNull();
    const many = Array.from({ length: 3000 }, (_, i) => item({ label: `items-${i}` }));
    expect(pruneItems(many, "").prunedBy).toBeNull();
    expect(pruneItems(many, "zzz").prunedBy).toBeNull();
  });

  it("asks again when backspacing below the pruned token", () => {
    const validFor = completionValidFor([item({ label: "items-center" })], "items-c");
    expect(validFor("items-c")).toBe(true);
    expect(validFor("items-cent")).toBe(true);
    expect(validFor("items-")).toBe(false);
    expect(validFor("foo-bar")).toBe(false);
    expect(completionValidFor([item({ label: "alpha" })], null)("alpha")).toBe(true);
  });

  it("asks the server again after backspacing below the pruned token", async () => {
    const reply = [
      ...Array.from({ length: 1100 }, (_, i) =>
        item({
          label: `ite-${i}`,
          insertText: `ite-${i}`,
          replaceRange: { start: { line: 0, col: 0 }, end: { line: 0, col: 3 } },
        }),
      ),
      ...Array.from({ length: 1100 }, (_, i) =>
        item({
          label: `zzz-${i}`,
          insertText: `zzz-${i}`,
          replaceRange: { start: { line: 0, col: 0 }, end: { line: 0, col: 3 } },
        }),
      ),
    ];
    mount("ite", 3, reply);
    startCompletion(view!);
    await vi.waitFor(() => expect(labels()).toContain("ite-0"));
    expect(calls).toBe(1);
    view!.dispatch({ changes: { from: 2, to: 3 }, selection: { anchor: 2 }, userEvent: "delete.backward" });
    await vi.waitFor(() => expect(calls).toBe(2));
  });

  it("completes CSS properties across the hyphen too", async () => {
    mount(
      "background-c",
      12,
      [
        item({
          label: "background-color",
          insertText: "background-color",
          replaceRange: { start: { line: 0, col: 0 }, end: { line: 0, col: 12 } },
        }),
      ],
      "css",
    );
    startCompletion(view!);
    await vi.waitFor(() => expect(labels()).toContain("background-color"));
  });
});

describe("IME composition and token boundaries", () => {
  let view: EditorView | null = null;
  afterEach(() => {
    view?.destroy();
    view = null;
  });

  function wordSource(options: readonly string[]): CompletionSource {
    return (ctx) => {
      const word = ctx.matchBefore(/\w+/);
      if (!word) return null;
      return {
        from: word.from,
        options: options.map((label) => ({ label })),
        validFor: /^\w*$/,
      };
    };
  }

  function open(doc: string, options: readonly string[]) {
    view = new EditorView({
      state: EditorState.create({
        doc,
        selection: EditorSelection.cursor(doc.length),
        extensions: [
          completionExtension(),
          EditorState.languageData.of(() => [{ openideaCompletion: wordSource(options) }]),
        ],
      }),
      parent: document.body,
    });
    return view;
  }

  const compose = (v: EditorView, type: string, data: string) =>
    v.contentDOM.dispatchEvent(new CompositionEvent(type, { data, bubbles: true }));

  it("defers auto-popup while composing and completes the committed word after compositionend", async () => {
    const v = open("", ["fori"]);
    compose(v, "compositionstart", "");
    v.dispatch({
      changes: { from: 0, insert: "fo'ri" },
      selection: EditorSelection.cursor(5),
      userEvent: "input.type.compose",
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(completionStatus(v.state)).not.toBe("active");

    compose(v, "compositionend", "fori");
    v.dispatch({
      changes: { from: 2, to: 3, insert: "" },
      selection: EditorSelection.cursor(4),
      userEvent: "input.type.compose",
    });
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label)).toEqual(["fori"]));
    await vi.waitFor(() => expect(acceptCompletion(v)).toBe(true));
    expect(v.state.doc.toString()).toBe("fori");
  });

  it("opens auto-popup after compositionend even when a raw ASCII commit leaves the DOM unchanged", async () => {
    const v = open("", ["fori"]);
    compose(v, "compositionstart", "");
    v.dispatch({
      changes: { from: 0, insert: "for" },
      selection: EditorSelection.cursor(3),
      userEvent: "input.type.compose",
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(completionStatus(v.state)).toBeNull();

    compose(v, "compositionend", "for");
    await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label)).toEqual(["fori"]));
  });

  it("closes an active lookup when IME composition starts", async () => {
    const v = open("fo", ["fori"]);
    startCompletion(v);
    await vi.waitFor(() => expect(completionStatus(v.state)).toBe("active"));

    compose(v, "compositionstart", "");
    await vi.waitFor(() => expect(completionStatus(v.state)).toBeNull());
  });

  it("does not open auto-popup after committing non-ASCII IME text", async () => {
    const v = open("", ["fori"]);
    compose(v, "compositionstart", "");
    v.dispatch({
      changes: { from: 0, insert: "ni" },
      selection: EditorSelection.cursor(2),
      userEvent: "input.type.compose",
    });
    await new Promise((r) => setTimeout(r, 150));
    compose(v, "compositionend", "你好");
    v.dispatch({
      changes: { from: 0, to: 2, insert: "你好" },
      selection: EditorSelection.cursor(2),
      userEvent: "input.type.compose",
    });
    await new Promise((r) => setTimeout(r, 150));
    expect(completionStatus(v.state)).not.toBe("active");
  });

  it.each([false, true])(
    "re-queries when deleting a separator before from merges into a longer word (sortAlphabetically: %s)",
    async (sortAlphabetically) => {
      const { settings } = useProject.getState();
      useProject.setState({ settings: { editor: { completion: { sortAlphabetically } } } as unknown as Settings });
      try {
        const v = open("fo'ri", ["fori"]);
        startCompletion(v);
        await vi.waitFor(() => expect(currentCompletions(v.state).map((c) => c.label)).toEqual(["fori"]));

        // Removing the `'` merges `fo` and `ri` into `fori`: `from` must not stay stuck at index 2.
        v.dispatch({
          changes: { from: 2, to: 3, insert: "" },
          selection: EditorSelection.cursor(4),
          userEvent: "input.type.compose",
        });
        await vi.waitFor(() => expect(acceptCompletion(v)).toBe(true));
        expect(v.state.doc.toString()).toBe("fori");
      } finally {
        useProject.setState({ settings });
      }
    },
  );
});
