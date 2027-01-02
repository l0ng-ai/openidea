import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EditorState, Text } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { history, undo } from "@codemirror/commands";
import { javascript } from "@codemirror/lang-javascript";
import { render } from "@testing-library/react";
import type { ConfirmOptions, MessageRequest } from "@/workbench/messages";
import type { LocalSymbol, Location, Locals, OutlineItem, Pos, Range, StructuralRanges, SyntaxNode } from "@/bindings";

// --- backend fakes ---------------------------------------------------------

type Answer<T> = () => { status: "ok"; data: T } | { status: "error"; error: { kind: string; message: string } };
const ok =
  <T>(data: T) =>
  () => ({ status: "ok" as const, data });
const unavailable = () => ({ status: "error" as const, error: { kind: "unavailable", message: "no server" } });

let goto: Answer<Location[]> = ok([]);
let outline: Answer<OutlineItem[]> = ok([]);
/** Outlines of the documents opened for a search, by document id (others answer `outline`). */
let outlinesByDoc: Record<number, OutlineItem[]> = {};
/** Python outlines read by path for the inheritance lookups. */
let pythonOutlines: Record<string, OutlineItem[]> = {};
/** Called with the position searched from. */
let references: (pos: Pos) => ReturnType<Answer<Location[]>> = ok([]);
const lspGoto = vi.fn(async () => goto());
const docOutline = vi.fn(async (doc: number) => (outlinesByDoc[doc] ? ok(outlinesByDoc[doc])() : outline()));
const docPythonOutlineAt = vi.fn(async (path: string) => ({
  status: "ok" as const,
  data: pythonOutlines[path] ?? [],
}));
const lspReferences = vi.fn(async (_request: number, _doc: number, pos: Pos, ..._rest: unknown[]) => {
  const r = references(pos);
  return r.status === "ok" ? { status: "ok" as const, data: { locations: r.data, incomplete: null } } : r;
});
const lspCodeActions = vi.fn(async () => ({ status: "ok", data: [] }));
const lspApplyCodeAction = vi.fn(async () => ({ status: "ok", data: null }));
/** Text of the documents opened for a search, by path. */
const texts: Record<string, string> = {};
const docIds: Record<string, number> = {};
const docOpen = vi.fn(async (path: string) => ({
  status: "ok",
  data: { id: docIds[path] ?? 99, path, text: texts[path] ?? "" },
}));
/** Imports of a file (vtsls' file references); unavailable unless a test serves them. */
let fileRefs: () => ReturnType<Answer<Location[]>> = unavailable;
const lspFileReferences = vi.fn(async (_request: number, _doc: number) => fileRefs());
const docClose = vi.fn(async () => ({ status: "ok", data: null }));
const cancelRequest = vi.fn(async (_request: number) => ({ status: "ok", data: null }));
const languages = vi.fn(async () => [
  { id: "rust", name: "Rust", lineComment: "//", blockComment: ["/*", "*/"] },
  { id: "python", name: "Python", lineComment: "#", blockComment: null },
]);

vi.mock("@/platform/ipc", async (orig) => {
  const actual = await orig<typeof import("@/platform/ipc")>();
  return {
    ...actual,
    isTauri: () => true,
    commands: {
      ...actual.commands,
      lspGoto,
      lspGotoDefinition: async () => {
        const answer = await lspGoto();
        if (answer.status !== "ok") return answer;
        return { status: "ok" as const, data: { targets: answer.data, origin: null } };
      },
      docOutline,
      docPythonOutlineAt,
      lspReferences,
      lspFileReferences,
      lspCodeActions,
      lspApplyCodeAction,
      docOpen,
      docClose,
      cancelRequest,
      languages,
    },
  };
});

let locals: Locals = { status: "noIdentifier" };
let statement: SyntaxNode | null = null;
let identifiers: { range: Range; qualified: boolean }[] = [];
vi.mock("@/editor/structure", () => ({
  structure: {
    locals: vi.fn(async () => locals),
    structuralRanges: vi.fn(async (): Promise<Partial<StructuralRanges>> => ({ statement })),
    identifiers: vi.fn(async () => identifiers),
  },
}));
const showHint = vi.fn();
vi.mock("@/editor/lsp/hint", () => ({ showHint }));
const executeAction = vi.fn();
vi.mock("@/platform/actions", () => ({ executeAction }));
vi.mock("@tauri-apps/api/core", async (orig) => ({
  ...(await orig<object>()),
  Channel: class {
    onmessage = () => {};
  },
}));
let answer = "cancel";
const ask = vi.fn(async (_request: MessageRequest) => ({ button: answer, checked: false }));
let confirmAnswer: { checked: boolean } | null = { checked: false };
const confirmChecked = vi.fn(async (_opts: ConfirmOptions) => confirmAnswer);
vi.mock("@/workbench/messages", () => ({ ask, confirmChecked }));
const python = vi.hoisted(() => ({ hierarchy: null as unknown }));
vi.mock("@/editor/navigation/pythonHierarchy", async (orig) => ({
  ...(await orig<object>()),
  projectPythonHierarchy: async () => python.hierarchy ?? Promise.reject(new Error("no graph")),
}));

const { deletionRange, localDeclaration, outlineItemAt, safeDelete, fileUsages, textOccurrences } =
  await import("./safeDelete");
const { usagesMessage } = await import("./SafeDeleteUsages");
const { closePopup, useLspPopup } = await import("@/editor/lsp/popupStore");
const { lspDoc } = await import("@/editor/lsp/lsp");

// --- helpers ----------------------------------------------------------------

const doc = (s: string) => Text.of(s.split("\n"));
const posOf = (text: string, off: number) => {
  const line = doc(text).lineAt(off);
  return { line: line.number - 1, col: off - line.from };
};
const rangeOf = (text: string, from: number, to: number): Range => ({ start: posOf(text, from), end: posOf(text, to) });
/** Removes `deletionRange` of the `needle` span from `text`. */
function cut(text: string, needle: string, comments?: Parameters<typeof deletionRange>[3]) {
  const from = text.indexOf(needle);
  const r = deletionRange(doc(text), from, from + needle.length, comments);
  return r && text.slice(0, r.from) + r.kept + text.slice(r.to);
}

const views: EditorView[] = [];
function editor(text: string, caretNeedle: string, language = "rust", path = "/p/a.rs") {
  const view = new EditorView({
    state: EditorState.create({
      doc: text,
      selection: { anchor: text.indexOf(caretNeedle) + 1 },
      extensions: [
        history(),
        language === "typescript" ? javascript({ typescript: true }) : [],
        lspDoc.of({ doc: 1, path, language, uiMode: null, readOnly: false }),
      ],
    }),
  });
  views.push(view);
  return view;
}

function item(text: string, name: string, decl: string, kind: OutlineItem["kind"] = "function"): OutlineItem {
  const from = text.indexOf(decl);
  const at = text.indexOf(name, from);
  return {
    name,
    detail: null,
    kind,
    range: rangeOf(text, from, from + decl.length),
    selection_range: rangeOf(text, at, at + name.length),
    children: [],
  };
}

beforeEach(() => {
  goto = ok([]);
  outline = ok([]);
  outlinesByDoc = {};
  pythonOutlines = {};
  python.hierarchy = null;
  references = ok([]);
  locals = { status: "noIdentifier" };
  statement = null;
  identifiers = [];
  confirmAnswer = { checked: false };
});

afterEach(() => {
  views.splice(0).forEach((v) => v.destroy());
  closePopup();
  vi.clearAllMocks();
});

// --- tests --------------------------------------------------------------------

describe("deletionRange", () => {
  it("removes whole lines plus the trailing blank line", () => {
    expect(cut("fn a() {}\n\nfn unused() {}\n\nfn b() {}\n", "fn unused() {}")).toBe("fn a() {}\n\nfn b() {}\n");
  });

  it("takes the doc comment and annotations directly above", () => {
    const text = "fn a() {}\n\n/**\n * Docs.\n */\n#[inline]\nfn unused() {}\n\nfn b() {}\n";
    expect(cut(text, "fn unused() {}")).toBe("fn a() {}\n\nfn b() {}\n");
    const java = "class A {\n  // keep\n\n  /// doc\n  @Deprecated\n  void unused() {}\n\n  void b() {}\n}\n";
    expect(cut(java, "void unused() {}")).toBe("class A {\n  // keep\n\n  void b() {}\n}\n");
  });

  it("takes the blank line above when the declaration ends its block", () => {
    expect(cut("fn f() {\n    a();\n\n    let x = 1;\n}\n", "let x = 1;")).toBe("fn f() {\n    a();\n}\n");
  });

  it("handles the last line of the document", () => {
    expect(cut("fn a() {}\n\nfn unused() {}", "fn unused() {}")).toBe("fn a() {}");
    expect(cut("fn a() {}\nfn unused() {}", "fn unused() {}")).toBe("fn a() {}");
  });

  it("uses the language's comment syntax (Python comments and decorators)", () => {
    const py = "import x\n\n# helper\n@cache\ndef unused():\n    pass\n\ndef b():\n    pass\n";
    expect(cut(py, "def unused():\n    pass", { line: "#", block: null })).toBe("import x\n\ndef b():\n    pass\n");
  });

  it("accepts a trailing separator or comment but refuses shared lines", () => {
    expect(cut("let a = 1;\nlet b = 2; // note\nlet c = 3;\n", "let b = 2")).toBe("let a = 1;\nlet c = 3;\n");
    expect(cut("struct S {\n    a: i32,\n    b: i32,\n}\n", "a: i32")).toBe("struct S {\n    b: i32,\n}\n");
    expect(cut("let a = 1; let b = 2;\n", "let b = 2;")).toBeNull();
    expect(cut("f(a, b);\n", "a")).toBeNull();
  });
});

describe("comments above a declaration that aren't its own", () => {
  const PY = { line: "#", block: null };
  const C: { line: string; block: [string, string] } = { line: "//", block: ["/*", "*/"] };
  const RUST = { ...C, language: "rust" };
  const JS = { ...C, language: "javascript" };
  const fn = "gone() {}";

  it.each([
    ["shebang", "#!/usr/bin/env python3\n", PY],
    ["shebang and coding line", "#!/usr/bin/env python3\n# -*- coding: utf-8 -*-\n", PY],
    ["license of line comments", "# Copyright (c) 2020 Acme\n#\n# See LICENSE for the terms.\n", PY],
    ["license after a shebang", "#!/bin/sh\n\n# SPDX-License-Identifier: MIT\n", PY],
    ["license after <?php", "<?php\n/* Copyright 2020 Acme */\n", C],
    ["license block", "/*\n * Licensed under the MIT license.\n */\n", C],
    ["file description", "/**\n * @fileoverview Helpers.\n */\n", C],
    ["pragma", "/** @jest-environment jsdom */\n", C],
    ["generated mark", "// Code generated by gen. DO NOT EDIT.\n", C],
    ["ESLint globals", "/* global $, jQuery */\n", JS],
    ["whole-file shellcheck", "#!/bin/sh\n# shellcheck disable=SC2034\n", PY],
    ["whole-module type: ignore", "# type: ignore\n", PY],
    ["linter switched off", "/* eslint-disable no-console */\n", C],
    ["linter switched back on", "f();\n// eslint-enable no-console\n", C],
    ["pylint", "import os\n# pylint: disable=invalid-name\n", PY],
    ["formatter switched off", "f();\n// @formatter:off\n", C],
    ["formatter in Python", "x = 1\n# fmt: on\n", PY],
    ["region", "f();\n//#region Helpers\n", C],
    ["license above Rust docs", "// Copyright 2020 Acme\n", RUST],
    ["region in Python", "x = 1\n# endregion\n# region Helpers\n", PY],
    ["type reference", '/// <reference types="node" />\n', C],
    ["end of a region", "f();\n// #endregion\n", C],
    ["editor fold", 'f();\n// <editor-fold desc="x">\n', C],
    ["notebook cell", "x = 1\n# %%\n", PY],
    ["inner line docs", "//! Module docs.\n//! More.\n", RUST],
    ["inner block docs", "/*! Module docs. */\n", RUST],
  ])("leaves the %s", (_, kept, comments) => {
    const doc = comments.line === "#" ? "# Helper.\n" : "/// Helper.\n/**\n * More.\n */\n// Note.\n";
    // The blank line keeps the header apart from the next declaration's comment.
    const rest = "\n// Docs.\nkeep() {}\n# endregion\n";
    expect(cut(`${kept}${fn}\n${rest}`, fn, comments)).toBe(kept + rest);
    // A line comment right below a license can't be told from it.
    if (!kept.includes("Copyright (c)") && !kept.includes("SPDX"))
      expect(cut(`${kept}${doc}${fn}\n${rest}`, fn, comments)).toBe(kept + rest);
  });

  it.each([
    ["docs", "# Helper.\n", "# pylint: disable=invalid-name\n", PY],
    ["docs at the top of a script", "# Helper.\n", "# shellcheck disable=SC2034\n", PY, "#!/bin/sh\n"],
    ["a decorator", "@cache\n", "# fmt: off\n", PY],
    ["an attribute", "/// Helper.\n#[inline]\n", "// clang-format off\n/* eslint-disable */\n", RUST],
  ])("leaves a mark between %s and the declaration", (_, own, mark, comments, above = "x = 1\n") => {
    const text = `${above}${own}${mark}`;
    expect(cut(`${text}${fn}\n\nkeep() {}\n`, fn, comments)).toBe(`${above}${mark}\nkeep() {}\n`);
    expect(cut(`${text}${fn}`, fn, comments)).toBe(`${above}${mark}`.trimEnd());
  });

  it.each([
    ["first comment of the file", "/** Helper. */\n", C],
    ["line comment at the top", "# Helper.\n", PY],
    ["docs that mention a license", "/** Prints the copyright and the license. */\n", C],
    ["license of one function", "f();\n\n// Copyright (c) 2015 Acme, adapted.\n", C],
    ["marks for the next line", "// eslint-disable-next-line no-console\n// @ts-ignore\n// prettier-ignore\n", C],
    ["next-line forms of other tools", "// tslint:disable-next-line\n// swiftlint:disable:next foo\n", C],
    ["ReSharper once", "// ReSharper disable once UnusedMember\n", C],
    ["shellcheck of one function", "x=1\n# shellcheck disable=SC2034\n", PY],
    ["Doxygen docs", "//! Helper.\n/*! More. */\n", C],
    ["wrapped word", "// Reports which files a\n// region covers.\n", C],
    ["docs that mention editing", "/** Opens a view where users do not edit the text. */\n", C],
    ["docs that quote a copyright", '/** Returns "Copyright 2024 Acme". */\n', C],
    ["docs that name an encoding", "f();\n\n// Reads a file.\n// encoding: base64\n", C],
    ["comment about mypy", "# mypy: this is needed\n", PY],
    ["comment about clang-format", "// clang-format on this one is slow\n", C],
    ["sample in the docs", "# Sample:\n#   # -*- coding: utf-8 -*-\n#   %%\n", PY],
    ["type checker's mark for the next line", "# pyright: ignore[reportFoo]\n", PY],
    ["docs that mention a pragma", "/** Renders @jsx nodes. */\n", C],
    ["docs that credit the source", "/** Adapted from x, licensed under MIT. */\n", C],
    ["docs about a copyright", "// Shows a copyright: name and year.\n", C],
    ["mark of one generated message", "/**\n * @generated from message Foo\n */\n", C],
    ["C comment that starts like ESLint's", "/* global counter of the app */\n", C],
    ["docs that start with region", "/** region covered by x. */\n", C],
    ["comment that starts with region", "// region of memory to free\n", C],
    ["prose", "// global state\n// format on save\n", C],
  ])("takes the %s", (_, own, comments) => {
    const above = /^(?:f\(\);\n\n|x=1\n)/.exec(own)?.[0] ?? "";
    expect(cut(`${own}${fn}\nkeep() {}\n`, fn, comments)).toBe(`${above}keep() {}\n`);
  });

  it("tells wrapped prose from the regions around it", () => {
    const rest = "keep() {}\n// #region X\n// #endregion\n";
    const text = `// Reports which files a\n// region covers.\n${fn}\n${rest}`;
    expect(cut(text, fn, C)).toBe(rest);
  });

  it("leaves the header when nothing else is in the file", () => {
    expect(cut(`#!/bin/sh\n${fn}`, fn, PY)).toBe("#!/bin/sh");
  });
});

describe("outlineItemAt", () => {
  it("finds the innermost item whose name contains the position", () => {
    const text = "impl S {\n    fn m() {}\n}\n";
    const m = item(text, "m", "fn m() {}", "method");
    const s = { ...item(text, "S", "impl S {\n    fn m() {}\n}", "struct"), children: [m] };
    expect(outlineItemAt([s], posOf(text, text.indexOf("m()")))).toBe(m);
    expect(outlineItemAt([s], posOf(text, text.indexOf("S")))).toBe(s);
    expect(outlineItemAt([s], posOf(text, text.indexOf("{}")))).toBeNull();
  });
});

describe("localDeclaration", () => {
  const text =
    "fn f(p: i32) {\n    let x = 1;\n    let (a, b) = t;\n    let m: HashMap<K, V> = m();\n    for i in v {}\n}\n";
  const sym = (name: string, kind: LocalSymbol["kind"] = "var", after = "{"): LocalSymbol => {
    const at = text.indexOf(` ${name}`, text.indexOf(after)) + 1;
    return {
      name,
      kind,
      definition: rangeOf(text, at, at + name.length),
      scope: rangeOf(text, 0, text.length),
      references: [],
      certain: true,
      conflicts: [],
    };
  };
  const stmt = (kind: string, needle: string): SyntaxNode => {
    const at = text.indexOf(needle);
    return {
      kind,
      range: rangeOf(text, at, at + needle.length),
      field: null,
      named: true,
      error: false,
      missing: false,
      hasError: false,
    };
  };

  it("returns the declaring statement of a single local", () => {
    expect(localDeclaration(doc(text), sym("x"), stmt("let_declaration", "let x = 1;"))).toEqual(
      stmt("let_declaration", "let x = 1;").range,
    );
    expect(
      localDeclaration(doc(text), sym("m"), stmt("let_declaration", "let m: HashMap<K, V> = m();")),
    ).not.toBeTypeOf("string");
  });

  it("refuses parameters, destructuring, loop variables and ambiguous locals", () => {
    expect(localDeclaration(doc(text), sym("p", "parameter", "f"), null)).toMatch(/Change Signature/);
    expect(localDeclaration(doc(text), sym("b"), stmt("let_declaration", "let (a, b) = t;"))).toMatch(/other names/);
    expect(localDeclaration(doc(text), sym("i"), stmt("for_expression", "for i in v {}"))).toMatch(
      /separate statement/,
    );
    expect(localDeclaration(doc(text), { ...sym("x"), certain: false }, stmt("let_declaration", "let x = 1;"))).toMatch(
      /more than once/,
    );
  });
});

describe("textOccurrences", () => {
  it("checks Unicode identifier boundaries without shifting UTF-16 offsets", () => {
    const text = "𐐀foo αfoo $foo _foo foo 𐐀 foo foo𐐀";
    const hits = textOccurrences(text, "foo", [], { from: -1, to: -1 });
    expect(hits).toEqual([21, 28].map((from) => ({ from, to: from + 3 })));
  });

  it("finds whole-word mentions that are not identifier tokens, outside the declaration", () => {
    const text = 'foo(); // foo and food\nlet s = "foo";\nfn foo() {}';
    const ids = [0, text.lastIndexOf("foo")].map((from) => ({ from, to: from + 3 }));
    const decl = text.indexOf("fn foo");
    const hits = textOccurrences(text, "foo", ids, { from: decl, to: text.length });
    expect(hits.map((h) => text.slice(h.from - 3, h.to))).toEqual(["// foo", '= "foo']);
  });
});

describe("usagesMessage", () => {
  it("says how many usages and where", () => {
    const loc = (path: string): Location => ({ path, range: rangeOf("x", 0, 1) });
    expect(usagesMessage("Function 'f'", [loc("/a")])).toEqual({
      message: "1 usage found",
      detail: "Function 'f' has 1 usage that is not safe to delete.",
    });
    expect(usagesMessage("The 2 files", [loc("/a"), loc("/b")], true).detail).toBe(
      "The 2 files have 2 usages that are not safe to delete (in 2 files).",
    );
  });
});

describe("safeDelete in the editor", () => {
  const text = "fn used() {}\n\nfn unused() {\n    unused();\n}\n\nfn main() {}\n";

  it("deletes an unused declaration as one undo step, ignoring recursive calls", async () => {
    const v = editor(text, "unused() {");
    outline = ok([item(text, "used", "fn used() {}"), item(text, "unused", "fn unused() {\n    unused();\n}")]);
    const self = text.indexOf("unused();");
    references = ok([{ path: "/p/a.rs", range: rangeOf(text, self, self + 6) }]);
    await safeDelete(v);
    expect(v.state.doc.toString()).toBe("fn used() {}\n\nfn main() {}\n");
    expect(lspCodeActions).not.toHaveBeenCalled();
    expect(lspApplyCodeAction).not.toHaveBeenCalled();
    undo(v);
    expect(v.state.doc.toString()).toBe(text);
  });

  it("asks when usages exist: View Usages / Delete Anyway / Cancel", async () => {
    const usage: Location = { path: "/p/b.rs", range: { start: { line: 3, col: 4 }, end: { line: 3, col: 8 } } };
    outline = ok([item(text, "used", "fn used() {}")]);
    references = ok([usage]);

    const run = async (button: string) => {
      const v = editor(text, "used() {}");
      answer = button;
      ask.mockClear();
      await safeDelete(v);
      const request = ask.mock.calls[0]![0];
      expect(request.title).toBe("Usages Detected");
      expect(request.presentation).toBe("form");
      const summary = render(request.body);
      expect(summary.getByRole("heading", { name: "1 usage found" })).toBeInTheDocument();
      expect(summary.getByText("Function 'used' has 1 usage that is not safe to delete.")).toBeInTheDocument();
      summary.unmount();
      expect(request.buttons.map((b) => b.label)).toEqual(["View Usages", "Delete Anyway"]);
      return v;
    };

    expect((await run("cancel")).state.doc.toString()).toBe(text);
    expect(executeAction).not.toHaveBeenCalled();
    expect((await run("view")).state.doc.toString()).toBe(text);
    expect(executeAction).toHaveBeenCalledWith("find.showUsageResults", { symbol: "used", locations: [usage] });
    expect((await run("delete")).state.doc.toString()).toBe("fn unused() {\n    unused();\n}\n\nfn main() {}\n");
  });

  it("counts the calls through the base a Python method overrides as usages", async () => {
    const { pythonHierarchy } = await import("@/editor/navigation/pythonHierarchy");
    python.hierarchy = pythonHierarchy(
      [
        { path: "/p/base.py", line: 0, col: 6, name: "Repository", bases: [] },
        { path: "/p/impl.py", line: 0, col: 6, name: "MysqlRepository", bases: ["Repository"] },
      ],
      { readFiles: async (paths) => new Map(paths.map((p) => [p, null])) },
    );
    const impl = "class MysqlRepository(Repository):\n    def save(self):\n        pass\n";
    const save = item(impl, "save", "def save(self):\n        pass", "method");
    const cls = { ...item(impl, "MysqlRepository", impl.trimEnd(), "class"), children: [save] };
    outline = ok([cls]);
    const base = "class Repository(ABC):\n    @abstractmethod\n    def save(self): ...\n";
    const abstract = item(base, "save", "def save(self): ...", "method");
    docIds["/p/base.py"] = 7;
    pythonOutlines["/p/base.py"] = [{ ...item(base, "Repository", base.trimEnd(), "class"), children: [abstract] }];
    // `self._repo.save()` with `_repo: Repository` is a reference of the base's method only.
    const call: Location = { path: "/p/service.py", range: { start: { line: 9, col: 19 }, end: { line: 9, col: 23 } } };
    references = (pos) => ok(pos.line === abstract.selection_range.start.line ? [call] : [])();
    answer = "view";
    const v = editor(impl, "save(self)", "python", "/p/impl.py");
    await safeDelete(v);
    expect(ask.mock.calls[0]![0].title).toBe("Usages Detected");
    expect(executeAction).toHaveBeenCalledWith("find.showUsageResults", { symbol: "save", locations: [call] });
    expect(v.state.doc.toString()).toBe(impl);
    expect(docPythonOutlineAt).toHaveBeenCalledWith("/p/base.py");
    // The base's method is searched in its own document, under the same request.
    const calls = lspReferences.mock.calls.map(([request, doc, pos]) => ({ request, doc, pos }));
    expect(calls.map((c) => [c.doc, c.pos])).toEqual([
      [1, save.selection_range.start],
      [7, abstract.selection_range.start],
    ]);
    expect(calls[1]!.request).toBe(calls[0]!.request);
    // A count may leave usages out: what is deleted never depends on one.
    expect(lspReferences.mock.calls.map((call) => call[6])).toEqual([false, false]);
  });

  it("refuses to delete a Python override when the calls through its base can't be searched", async () => {
    const { pythonHierarchy } = await import("@/editor/navigation/pythonHierarchy");
    python.hierarchy = pythonHierarchy(
      [
        { path: "/p/base.py", line: 0, col: 6, name: "Repository", bases: [] },
        { path: "/p/impl.py", line: 0, col: 6, name: "MysqlRepository", bases: ["Repository"] },
      ],
      { readFiles: async (paths) => new Map(paths.map((p) => [p, null])) },
    );
    const impl = "class MysqlRepository(Repository):\n    def save(self):\n        pass\n";
    const save = item(impl, "save", "def save(self):\n        pass", "method");
    outline = ok([{ ...item(impl, "MysqlRepository", impl.trimEnd(), "class"), children: [save] }]);
    const base = "class Repository(ABC):\n    @abstractmethod\n    def save(self): ...\n";
    const abstract = item(base, "save", "def save(self): ...", "method");
    docIds["/p/base.py"] = 7;
    pythonOutlines["/p/base.py"] = [{ ...item(base, "Repository", base.trimEnd(), "class"), children: [abstract] }];
    references = (pos) =>
      pos.line === abstract.selection_range.start.line
        ? { status: "error", error: { kind: "protocol", message: "boom" } }
        : ok([])();
    const v = editor(impl, "save(self)", "python", "/p/impl.py");
    await safeDelete(v);
    expect(v.state.doc.toString()).toBe(impl);
    expect(ask).not.toHaveBeenCalled();
    expect(showHint.mock.calls.at(-1)![1]).toContain("could not search the calls through the base method");
  });

  it("confirms first ('Delete Function …?') and searches nothing when cancelled", async () => {
    const v = editor(text, "unused() {");
    outline = ok([item(text, "unused", "fn unused() {\n    unused();\n}")]);
    confirmAnswer = null;
    await safeDelete(v);
    expect(confirmChecked).toHaveBeenCalledTimes(1);
    const opts = confirmChecked.mock.calls[0]![0];
    expect(opts.title).toBe("Safe Delete");
    expect(opts.presentation).toBe("form");
    expect(opts.message).toBe("Delete Function 'unused'?");
    expect(opts.checkbox).toBe("Search in comments and strings");
    expect(lspReferences).not.toHaveBeenCalled();
    expect(v.state.doc.toString()).toBe(text);
  });

  it("with 'Search in comments and strings' previews mentions before deleting", async () => {
    const src = "// calls unused\nfn unused() {}\n\nfn main() {}\n";
    const v = editor(src, "unused() {");
    outline = ok([item(src, "unused", "fn unused() {}")]);
    const decl = src.indexOf("unused() {");
    identifiers = [{ range: rangeOf(src, decl, decl + 6), qualified: false }];
    confirmAnswer = { checked: true };
    await safeDelete(v);
    const popup = useLspPopup.getState().popup;
    expect(popup?.kind).toBe("preview");
    if (popup?.kind !== "preview") return;
    expect(popup.occurrences).toEqual([{ line: 0, text: "// calls unused", from: 9, to: 15 }]);
    expect(v.state.doc.toString()).toBe(src);
    popup.onConfirm();
    expect(v.state.doc.toString()).not.toContain("fn unused");
  });

  it("refuses a declaration in another file instead of doing something else", async () => {
    const v = editor(text, "main");
    goto = ok([{ path: "/p/other.rs", range: rangeOf(text, 0, 1) }]);
    await safeDelete(v);
    expect(showHint).toHaveBeenCalledWith(
      v,
      "Cannot perform refactoring. 'main' is declared in other.rs; Safe Delete it there",
    );
    expect(v.state.doc.toString()).toBe(text);
  });

  it("without a language server deletes only locals, using the syntax references", async () => {
    const body = "fn f() {\n    let x = 1;\n    let y = 2;\n    g(y);\n}\n";
    goto = unavailable;
    references = unavailable;
    const x = body.indexOf("x");
    locals = {
      status: "local",
      symbol: {
        name: "x",
        kind: "var",
        definition: rangeOf(body, x, x + 1),
        scope: rangeOf(body, 0, body.length),
        references: [],
        certain: true,
        conflicts: [],
      },
    };
    const at = body.indexOf("let x");
    statement = {
      kind: "let_declaration",
      range: rangeOf(body, at, at + 10),
      field: null,
      named: true,
      error: false,
      missing: false,
      hasError: false,
    };
    const v = editor(body, " x =");
    v.dispatch({ selection: { anchor: x } });
    await safeDelete(v);
    expect(v.state.doc.toString()).toBe("fn f() {\n    let y = 2;\n    g(y);\n}\n");
    expect(lspReferences).not.toHaveBeenCalled();
  });

  it("without a language server refuses top-level declarations with the reason", async () => {
    goto = unavailable;
    outline = ok([item(text, "used", "fn used() {}")]);
    locals = { status: "notLocal", name: "used", range: rangeOf(text, 3, 7), reason: "topLevel" };
    const v = editor(text, "used() {}");
    await safeDelete(v);
    expect(showHint).toHaveBeenCalledWith(
      v,
      "Cannot perform refactoring. The language server for Rust is not available; only local declarations can be deleted safely without it",
    );
    expect(v.state.doc.toString()).toBe(text);
  });

  it("needs a symbol at the caret", async () => {
    const v = editor("fn a() {}\n\n\n", "\n\n");
    v.dispatch({ selection: { anchor: 11 } });
    await safeDelete(v);
    expect(showHint).toHaveBeenCalledWith(v, "Cannot perform refactoring. Caret should be on a symbol");
  });
});

describe("file references", () => {
  const at = (path: string, line: number, col: number, len = 1): Location => ({
    path,
    range: { start: { line, col }, end: { line, col: col + len } },
  });
  afterEach(() => {
    fileRefs = unavailable;
    references = ok([]);
    outline = ok([]);
  });

  it("finds the default import name before a module specifier", async () => {
    const { defaultImportName } = await import("./fileReferences");
    expect(defaultImportName("import Hello from ")).toEqual({ name: "Hello", col: 7 });
    expect(defaultImportName("import Hello from '")).toEqual({ name: "Hello", col: 7 });
    expect(defaultImportName("  import Hello, { a } from ")).toEqual({ name: "Hello", col: 9 });
    expect(defaultImportName("import type Props from ")).toEqual({ name: "Props", col: 12 });
    expect(defaultImportName("import { Hello } from ")).toBeNull();
    expect(defaultImportName("const Page = () => import(")).toBeNull();
  });

  it("a Vue component: its imports and the tags of the name each import binds", async () => {
    const app = "<script setup>\nimport Hello from './Hello.vue'\n</script>\n<template><Hello /></template>";
    texts["/p/App.vue"] = app;
    docIds["/p/App.vue"] = 7;
    const imported = at("/p/App.vue", 1, 19, 22);
    const tag = at("/p/App.vue", 3, 11, 5);
    fileRefs = ok([imported, at("/p/router.ts", 2, 30, 13)]);
    texts["/p/router.ts"] = "\n\nimport Hello from './components/Hello.vue'";
    // The binding itself comes back too (on the import's line): listed once, as the import.
    references = (pos) =>
      pos.line === 1 && pos.col === 7
        ? {
            status: "ok",
            data: [at("/p/App.vue", 1, 7, 5), tag, at("/p/Hello.vue", 0, 0), at("/p/router.ts", 2, 7, 5)],
          }
        : { status: "ok", data: [] };
    const res = await fileUsages(["/p/Hello.vue"]);
    expect(res).toEqual({ status: "ok", usages: [imported, at("/p/router.ts", 2, 30, 13), tag] });
    expect(lspReferences).toHaveBeenCalledWith(
      expect.anything(),
      7,
      { line: 1, col: 7 },
      false,
      false,
      false,
      false,
      expect.anything(),
    );
  });

  it("other files: the imports of the file beside its symbols' references", async () => {
    lspReferences.mockClear();
    const imported = at("/p/main.ts", 0, 20, 8);
    fileRefs = ok([imported]);
    expect(await fileUsages(["/p/util.ts"])).toEqual({ status: "ok", usages: [imported] });
    expect(lspReferences).not.toHaveBeenCalled();
  });

  it("cancels the file references search when the deletion stops waiting for it", async () => {
    let cancelled: () => void = () => {};
    lspFileReferences.mockImplementationOnce(
      (request) =>
        new Promise((resolve) => {
          cancelled = () => resolve({ status: "error", error: { kind: "cancelled", message: "cancelled" } });
          cancelRequest.mockImplementationOnce(async (r) => {
            if (r === request) cancelled();
            return { status: "ok", data: null };
          });
        }),
    );
    const abort = new AbortController();
    const search = fileUsages(["/p/Button.svelte"], abort.signal);
    await vi.waitFor(() => expect(lspFileReferences).toHaveBeenCalled());
    abort.abort();
    await expect(search).rejects.toMatchObject({ kind: "cancelled" });
    expect(cancelRequest).toHaveBeenCalledWith(lspFileReferences.mock.calls.at(-1)![0]);
  });
});

describe("safeDelete of a declaration the server reports only a part of", () => {
  /** The text after Safe Delete on `name`, reported with the extent `reported`; null when refused. */
  async function deleted(
    language: string,
    text: string,
    reported: string,
    name: string,
    kind: OutlineItem["kind"] = "function",
  ) {
    const from = text.indexOf(reported);
    const at = from + reported.search(new RegExp(`\\b${name}\\b(?!.*\\b${name}\\b)`, "s"));
    outline = ok([
      {
        ...item(text, name, reported, kind),
        selection_range: rangeOf(text, at, at + name.length),
      },
    ]);
    const v = editor(text, "", language);
    v.dispatch({ selection: { anchor: at } });
    await safeDelete(v);
    if (showHint.mock.calls.length) {
      expect(v.state.doc.toString()).toBe(text);
      expect(confirmChecked).not.toHaveBeenCalled();
      return null;
    }
    return v.state.doc.toString();
  }

  // Extents as tsserver 6.0 reports them: a variable's starts at its name.
  describe("TypeScript", () => {
    const ts = (text: string, reported: string, name: string) =>
      deleted("typescript", text, reported, name, "variable");

    it.each([
      ["const", "const a = 1;\nlet b = 2;\n", "a = 1", "let b = 2;\n"],
      [
        "an exported arrow function",
        "/** Doc. */\nexport const a = () => {\n  f();\n};\n\ng();\n",
        "a = () => {\n  f();\n}",
        "g();\n",
      ],
      ["export on its own line", "export\nconst a = 1;\ng();\n", "a = 1", "g();\n"],
      ["declare", "export declare const a: number;\ng();\n", "a: number", "g();\n"],
      ["in a namespace", "namespace N {\n  export const a = 1;\n  f();\n}\n", "a = 1", "namespace N {\n  f();\n}\n"],
      [
        "in a function",
        "function f() {\n  const a = () => 1;\n  g();\n}\n",
        "a = () => 1",
        "function f() {\n  g();\n}\n",
      ],
      [
        "in a case",
        "switch (x) {\n  case 1:\n    const a = 1;\n    g();\n}\n",
        "a = 1",
        "switch (x) {\n  case 1:\n    g();\n}\n",
      ],
      ["one of several names", "const\n  a = 1,\n  b = 2;\n", "a = 1", "const\n  b = 2;\n"],
      ["one name of an object pattern", "const {\n  a,\n  b,\n} = x;\n", "a", "const {\n  b,\n} = x;\n"],
    ])("%s", async (_, text, reported, left) => {
      expect(await ts(text, reported, "a")).toBe(left);
    });

    it.each([
      ["the last of several names", "const b = 2,\n  a = 1;\ng();\n", "a = 1"],
      ["the only statement of an if", "if (x)\n  var a = 1;\ng();\n", "a = 1"],
      ["a name whose comma is on the next line", "const\n  a = 1\n  , b = 2;\n", "a = 1"],
      ["a loop variable", "for (\n  var a = 1;\n  a < 2;\n) {}\n", "a = 1"],
      ["an element of an array pattern", "const [\n  a,\n  b,\n] = x;\n", "a"],
      ["code before it on the line", "f(); const a = 1;\n", "a = 1"],
    ])("refuses %s", async (_, text, reported) => {
      expect(await ts(text, reported, "a")).toBeNull();
    });

    it("counts usages outside the whole statement", async () => {
      const text = "export const a = () => a();\ng();\n";
      references = ok([{ path: "/p/a.rs", range: rangeOf(text, text.indexOf("a()"), text.indexOf("a()") + 1) }]);
      expect(await ts(text, "a = () => a()", "a")).toBe("g();\n");
      expect(ask).not.toHaveBeenCalled();
    });
  });

  // Extents as clangd reports them: without a template header; every declarator from the shared type.
  describe("C++", () => {
    const rest = "int keep(int x) { return x; }\n";
    it.each([
      ["template header", "template <typename T>\n"],
      ["header on the same line", "template <typename T> "],
      ["header over several lines", "template <\n  typename A,\n  typename B\n>\n"],
      ["member template of a class template", "template <typename T>\ntemplate <typename U>\n"],
      ["requires clause", "template <typename T> requires (sizeof(T) > 1)\n"],
      ["requires expression", "template <typename T> requires requires(T t) { t.x; }\n"],
      ["requires expressions", "template <class T>\n  requires C<T> && requires { typename T::x; } && D<T>\n"],
      ["braces in a default argument", "template <class T, T N = T{}>\n"],
      ["attribute", "[[noreturn]]\n"],
      ["header, comment and attribute", "template <typename T>\n// {comment};\n[[nodiscard]]\n"],
      ["linkage", 'extern "C"\n'],
      ["alignment", "alignas(16)\n"],
    ])("takes the %s", async (_, header) => {
      const decl = "void gone(int a, int b) {}";
      for (const before of ["", "#include <vector>\n", "int f() { return 1; }\n", "struct S;\n", "namespace n {\n"])
        // oxlint-disable-next-line no-await-in-loop -- each run uses the shared outline fake
        expect(await deleted("cpp", `${before}${header}${decl}\n${rest}`, decl, "gone")).toBe(before + rest);
    });

    it("leaves the attribute of an earlier enum constant", async () => {
      const text = 'enum class E {\n  Ok\n  [[deprecated("x")]],\n  B,\n  gone,\n};\n';
      expect(await deleted("cpp", text, "gone", "gone", "enum")).toBe(text.replace("  gone,\n", ""));
    });

    it("takes the header of a constructor", async () => {
      const text = "struct S {\n  template <class T, class U>\n  gone(T t, U u);\n  int x;\n};\n";
      expect(await deleted("cpp", text, "gone(T t, U u)", "gone", "constructor")).toBe("struct S {\n  int x;\n};\n");
      expect(confirmChecked.mock.calls[0]![0].message).toBe("Delete Constructor 'gone'?");
    });

    it("leaves what precedes the header", async () => {
      const text = "class Q {\n  Q_OBJECT\npublic:\n  template <class T>\n  void gone();\n  int x;\n};\n";
      expect(await deleted("cpp", text, "void gone()", "gone", "method")).toBe(
        "class Q {\n  Q_OBJECT\npublic:\n  int x;\n};\n",
      );
      const body = "template <class T> T f() requires(C<T>) {\n}\nint gone;\nint x;\n";
      expect(await deleted("cpp", body, "int gone", "gone", "variable")).toBe(
        "template <class T> T f() requires(C<T>) {\n}\nint x;\n",
      );
    });

    it.each([
      ["the second of two names", "int a, gone;\n", "int a, gone"],
      ["a name after an initializer", "int a = f(1, 2), gone;\n", "int a = f(1, 2), gone"],
      ["the first name, the next one on its own line", "int gone,\n  b;\n", "int gone"],
      ["a variable of a named type's declaration", "struct P { int a; } gone;\n", "struct P { int a; } gone"],
      [
        "a typedef of a struct whose name it starts with",
        "typedef struct go { int a; } gone;\n",
        "typedef struct go { int a; } gone",
      ],
      ["a typedef of a named struct", "typedef struct P { int a; } gone;\n", "typedef struct P { int a; } gone"],
    ])("refuses %s", async (_, text, reported) => {
      expect(await deleted("cpp", text + rest, reported, "gone", "variable")).toBeNull();
      expect(showHint.mock.calls.at(-1)![1]).toContain("The declaration declares other names too");
    });

    it.each([
      ["commas in template arguments", "std::map<int, std::pair<int, int>> gone;\n", "variable"],
      ["commas in attribute arguments", "__attribute__((format(printf, 1, 2))) void gone(char *, ...);\n", "function"],
      ["a shift in template arguments", "std::array<int, 1 << 4> gone;\n", "variable"],
      ["commas in a macro", "DEFINE_VAR(int, gone);\n", "variable"],
      ["a typedef of a struct with the same name", "typedef struct gone { struct gone *next; } gone;\n", "struct"],
      ["a named type inside an unnamed one", "typedef struct { union V { int i; } v; } gone;\n", "struct"],
      ["a typedef of an unnamed struct", "typedef struct { int a, b; } gone;\n", "struct"],
      ["the same with an attribute", "typedef struct __attribute__((packed)) { int a; } gone;\n", "struct"],
      // clangd's kind for enum constants is that of the enum.
      ["an enum constant", "enum E {\ngone,\nB };\n", "enum"],
    ] as const)("deletes with %s", async (_, text, kind) => {
      const reported = kind === "enum" ? "gone" : text.slice(0, -2);
      expect(await deleted("cpp", text + rest, reported, "gone", kind)).toBe(
        kind === "enum" ? `enum E {\nB };\n${rest}` : rest,
      );
    });
  });
});

describe("fileUsages", () => {
  const text = "pub fn a() {}\npub struct B;\n";

  it("collects references to top-level symbols from other files", async () => {
    outline = ok([item(text, "a", "pub fn a() {}"), item(text, "B", "pub struct B;", "struct")]);
    const r = (path: string, line: number): Location => ({
      path,
      range: { start: { line, col: 0 }, end: { line, col: 1 } },
    });
    references = ok([r("/p/a.rs", 0), r("/p/main.rs", 4), r("/p/main.rs", 4), r("/p/gone.rs", 1)]);
    const res = await fileUsages(["/p/a.rs", "/p/gone.rs"]);
    expect(res).toEqual({ status: "ok", usages: [r("/p/main.rs", 4)] });
    expect(docClose).toHaveBeenCalledTimes(2);
  });

  // #1656: packages and namespaces are shared with other files; their members are what the file declares.
  describe("searches members of packages and namespaces, not the container", () => {
    const at = (path: string, line: number): Location => ({
      path,
      range: { start: { line, col: 0 }, end: { line, col: 1 } },
    });
    const within = (parent: OutlineItem, ...children: OutlineItem[]): OutlineItem => ({ ...parent, children });
    /** References per searched name; `searched` records the order. */
    function serve(text: string, refs: Record<string, Location[]>) {
      const searched: string[] = [];
      references = (pos) => {
        const off = doc(text).line(pos.line + 1).from + pos.col;
        const name = Object.keys(refs).find((n) => text.startsWith(n, off)) ?? "?";
        searched.push(name);
        return { status: "ok", data: refs[name] ?? [] };
      };
      return searched;
    }

    it("Java: the package's other classes imported elsewhere are not usages", async () => {
      const text = "package com.example.config;\n\npublic class MessageSourceConfig {}\n";
      outline = ok([
        item(text, "com.example.config", "package com.example.config;", "package"),
        item(text, "MessageSourceConfig", "public class MessageSourceConfig {}", "class"),
      ]);
      // References to the package: an import of its sibling class CommunicationConfig.
      const searched = serve(text, {
        "com.example.config": [at("/p/server/CommandSender.java", 2)],
        MessageSourceConfig: [],
      });
      expect(await fileUsages(["/p/config/MessageSourceConfig.java"])).toEqual({ status: "ok", usages: [] });
      expect(searched).toEqual(["MessageSourceConfig"]);
    });

    it("C++: a class inside a namespace is searched", async () => {
      const text = "namespace config {\nclass Used {};\nnamespace detail {\nint helper();\n}\n}\n";
      const ns = item(
        text,
        "config",
        "namespace config {\nclass Used {};\nnamespace detail {\nint helper();\n}\n}",
        "namespace",
      );
      const detail = item(text, "detail", "namespace detail {\nint helper();\n}", "namespace");
      outline = ok([
        within(
          ns,
          item(text, "Used", "class Used {};", "class"),
          within(detail, item(text, "helper", "int helper();")),
        ),
      ]);
      const searched = serve(text, { Used: [at("/p/main.cpp", 4)], helper: [at("/p/main.cpp", 5)] });
      expect(await fileUsages(["/p/config/used.h"])).toEqual({
        status: "ok",
        usages: [at("/p/main.cpp", 4), at("/p/main.cpp", 5)],
      });
      expect(searched).toEqual(["Used", "helper"]);
    });

    it("modules a file declares (TS namespace, Rust mod) are still searched", async () => {
      const text = "export namespace Utils {\n  export const version = 1;\n}\n";
      outline = ok([
        within(
          item(text, "Utils", "export namespace Utils {\n  export const version = 1;\n}", "module"),
          item(text, "version", "version = 1", "variable"),
        ),
      ]);
      const searched = serve(text, { Utils: [at("/p/main.ts", 5)] });
      expect(await fileUsages(["/p/lib/ns.ts"])).toEqual({ status: "ok", usages: [at("/p/main.ts", 5)] });
      expect(searched).toEqual(["Utils"]);
    });
  });

  it("is unsupported when the language server can't search", async () => {
    outline = ok([item(text, "a", "pub fn a() {}")]);
    references = unavailable;
    expect((await fileUsages(["/p/a.rs"])).status).toBe("unsupported");
  });

  it("is cancellable", async () => {
    const abort = new AbortController();
    abort.abort();
    await expect(fileUsages(["/p/a.rs"], abort.signal)).rejects.toMatchObject({ kind: "cancelled" });
  });
});
