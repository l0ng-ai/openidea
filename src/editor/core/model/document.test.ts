import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redo, redoDepth, undo } from "@codemirror/commands";
import { ChangeSet, EditorState, StateEffect } from "@codemirror/state";
import { showTooltip, type Tooltip } from "@codemirror/view";
import { foldedRanges, indentUnit, language as languageFacet } from "@codemirror/language";
import {
  HEAVY_LIMIT,
  markLibraryFile,
  onEditorEvent,
  registerSaveParticipant,
  remoteChange,
  setLibraryRoots,
  shownAgain,
  transientChange,
  registerEditorContribution,
} from "@/editor/api";
import type { DocId, OutlineItem } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { useProjectRoots } from "@/platform/projectRoots";
import { createMemoryBackend, type DocDirtyEvent, type MemoryBackend } from "../backend";
import { _resetLanguages, findLanguageDescription } from "../cm/languages";
import { backendFolds } from "../cm/folding";
import { heavyExtension } from "../cm/setup";
import { cursorLineDown, cursorLineUp } from "../cm/verticalMotion";
import {
  DocModel,
  DocumentManager,
  HIGHLIGHTS_RETRY_DELAY,
  ModifiedRanges,
  saveCleanupChanges,
  useDocMeta,
} from "./document";
import { EditorSlot, type SlotHost } from "./slot";
import { utf8Length } from "../sync/DocSync";
import { formatOptionsOf } from "@/editor/lsp/format";
import { diagnosticsFor } from "@/editor/lsp/diagnostics";
import { lspDoc } from "@/editor/lsp/lsp";
import { stringConcatenationExtension } from "@/editor/lsp/semantic/javascript/stringConcatenation";
import { convertIndentsToSpacesSpec, convertIndentsToTabsSpec } from "../cm/lines";

const host: SlotHost = {
  onFocus: () => {},
  onBlur: () => {},
  onSelection: () => {},
  onUserEdit: () => {},
  onContextMenu: () => {},
};

const testTooltip: Tooltip = {
  pos: 0,
  create: () => {
    const dom = document.createElement("div");
    dom.className = "test-tab-tooltip";
    return { dom };
  },
};

async function settle() {
  // oxlint-disable-next-line no-await-in-loop -- each tick flushes work scheduled during the previous tick
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function setup(files: Record<string, string>, given = {}) {
  const settings = { files: { ensureFinalNewline: true }, ...given };
  _resetLanguages();
  const backend: MemoryBackend = createMemoryBackend(files);
  const scheduled: Array<() => void> = [];
  const manager = new DocumentManager(backend, { settings: () => settings, notify: vi.fn() }, (fn) =>
    scheduled.push(fn),
  );
  manager.start();
  const frame = async () => {
    scheduled.splice(0).forEach((f) => f());
    await settle();
  };
  return { backend, manager, frame };
}

afterEach(() => useDocMeta.setState({}, true));

it("keeps an indent narrower than the tab size when settings are applied again", async () => {
  const codeStyle = { languages: { typescript: { tabSize: 4, indent: 2 } }, detectIndents: false, editorconfig: false };
  const { manager } = setup({ "/p/a.ts": "let a;\n" }, { editor: { codeStyle } });
  const model = await manager.acquire("/p/a.ts");
  const indent = { tabSize: 4, insertSpaces: true, indentSize: 2 };
  expect(model.effectiveIndent()).toEqual(indent);
  manager.applySettings();
  expect(useDocMeta.getState()["/p/a.ts"]?.indent).toEqual(indent);
  manager.stop();
});

describe("plugin syntax provider retry (#11157)", () => {
  it("re-asks the backend when a plugin language's provider answered empty, and stops once it answers", async () => {
    vi.useFakeTimers();
    try {
      const { backend, manager } = setup({});
      const open = backend.open.bind(backend);
      vi.spyOn(backend, "open").mockImplementation(async (file) => ({ ...(await open(file)), language: "starlark" }));
      const highlights = vi
        .spyOn(backend, "highlights")
        .mockResolvedValueOnce({ kinds: [], data: [] })
        .mockResolvedValue({ kinds: ["function"], data: [0, 5, 0] });
      try {
        const model = await manager.acquire("/p/BUILD.bazel");
        expect(model.desc).toBeNull();
        await vi.advanceTimersByTimeAsync(1500);
        expect(highlights).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(HIGHLIGHTS_RETRY_DELAY);
        expect(highlights).toHaveBeenCalledTimes(2);
        // The provider answered: no further re-asks.
        await vi.advanceTimersByTimeAsync(HIGHLIGHTS_RETRY_DELAY * 3);
        expect(highlights).toHaveBeenCalledTimes(2);
      } finally {
        manager.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives up after a bounded number of re-asks when the provider never answers", async () => {
    vi.useFakeTimers();
    try {
      const { backend, manager } = setup({});
      const open = backend.open.bind(backend);
      vi.spyOn(backend, "open").mockImplementation(async (file) => ({ ...(await open(file)), language: "starlark" }));
      const highlights = vi.spyOn(backend, "highlights").mockResolvedValue({ kinds: [], data: [] });
      try {
        await manager.acquire("/p/BUILD.bazel");
        await vi.advanceTimersByTimeAsync(1500);
        expect(highlights).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(HIGHLIGHTS_RETRY_DELAY * 10);
        expect(highlights).toHaveBeenCalledTimes(6);
      } finally {
        manager.stop();
      }
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("DocumentManager + slots", () => {
  it("keeps a mounted editor and its offline typing when a host assigns a new document id", async () => {
    const { manager, backend, frame } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    try {
      const original = model.doc;
      model.sync.pause();
      await backend.close(original);
      backend.files.set("/p/a.txt", "remote abc");
      slot.dispatchLocal({ changes: { from: 3, insert: "!" }, userEvent: "input.type" });
      await frame();
      await manager.resumeDocuments(new AbortController().signal);
      await frame();
      expect(model.doc).not.toBe(original);
      expect(manager.byId.get(model.doc)).toBe(model);
      expect(manager.byId.has(original)).toBe(false);
      expect(slot.currentState().doc.toString()).toBe("remote abc!");
      expect(await backend.snapshot(model.doc)).toMatchObject({ text: "remote abc!", dirty: true });
    } finally {
      manager.stop();
    }
  });

  it("emits a versioned document change from a real local edit", async () => {
    const { manager, frame } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    const events: unknown[] = [];
    const off = onEditorEvent((event) => {
      if (event.type === "docChanged") events.push(event);
    });
    try {
      slot.dispatchLocal({ changes: { from: 1, to: 2, insert: "XYZ" }, userEvent: "input.type" });
      await frame();
      expect(events).toEqual([
        {
          type: "docChanged",
          doc: model.doc,
          path: "/p/a.txt",
          baseVersion: 0,
          version: 1,
          changes: [{ from: 1, to: 2, insert: "XYZ" }],
        },
      ]);
    } finally {
      off();
      manager.stop();
    }
  });

  it.each([
    ["opening the file", {}, 0, false, [3, 9]],
    ["opening a file that was already loaded", {}, 0, true, [3, 9]],
    ["jumping into a short block", {}, 4, false, [9]],
    ["disabling short Go block folding", { goShortBlocks: false }, 0, false, []],
  ])("applies compact Go folding when %s", async (_reason, folding, caret, loadedFirst, expected) => {
    const path = "/p/main.go";
    const { backend, manager, frame } = setup(
      {
        [path]: [
          "package main",
          "func main() {",
          "  if ok {",
          "    return",
          "  }",
          `  if ${"longCondition".repeat(12)} {`,
          "    return",
          "  }",
          "  if done {",
          "    return",
          "  }",
          "}",
        ].join("\n"),
      },
      { editor: { folding } },
    );
    vi.spyOn(backend, "folding").mockResolvedValue([
      { start_line: 2, end_line: 4, kind: "compact" },
      { start_line: 5, end_line: 7, kind: "compact" },
      { start_line: 8, end_line: 10, kind: "compact" },
    ]);
    try {
      const model = await manager.acquire(path);
      if (loadedFirst) await frame();
      const slot = new EditorSlot(model, "go", host);
      if (caret) slot.dispatchLocal({ selection: { anchor: slot.state.doc.line(caret).from } });
      await vi.waitFor(() => {
        const lines: number[] = [];
        foldedRanges(slot.state).between(0, slot.state.doc.length, (from) => {
          lines.push(slot.state.doc.lineAt(from).number);
        });
        expect(lines).toEqual(expected);
      });
      slot.dispose();
    } finally {
      manager.stop();
    }
  });

  it.each([
    ["off", {}, 0, []],
    ["on", { methodBodies: true }, 0, [4, 9]],
    ["on, with the caret in a method", { methodBodies: true }, 6, [9]],
  ])("folds method bodies by default when %s", async (_state, folding, caret, expected) => {
    const path = "/p/A.java";
    const { backend, manager } = setup(
      {
        [path]: [
          "class A {",
          "  @Override",
          "  public void a(int x,",
          "      int y) {",
          "    if (x > y) {",
          "      run();",
          "    }",
          "  }",
          "  void b() {",
          "    run();",
          "  }",
          "  void c() {}",
          "}",
        ].join("\n"),
      },
      { editor: { folding } },
    );
    vi.spyOn(backend, "folding").mockResolvedValue([
      { start_line: 0, end_line: 12, kind: "region" },
      { start_line: 3, end_line: 7, kind: "region" },
      { start_line: 4, end_line: 6, kind: "region" },
      { start_line: 8, end_line: 10, kind: "region" },
    ]);
    const item = (
      name: string,
      kind: OutlineItem["kind"],
      start: number,
      end: number,
      children: OutlineItem[] = [],
    ): OutlineItem => {
      const range = { start: { line: start, col: 2 }, end: { line: end, col: 3 } };
      return { name, detail: null, kind, range, selection_range: range, children };
    };
    vi.spyOn(backend, "outline").mockResolvedValue([
      item("A", "class", 0, 12, [item("a", "method", 1, 7), item("b", "method", 8, 10), item("c", "method", 11, 11)]),
    ]);
    try {
      const model = await manager.acquire(path);
      const slot = new EditorSlot(model, "java", host);
      if (caret) slot.dispatchLocal({ selection: { anchor: slot.state.doc.line(caret).from } });
      await vi.waitFor(() => expect(slot.state.field(backendFolds)).toHaveLength(4));
      const lines: number[] = [];
      foldedRanges(slot.state).between(0, slot.state.doc.length, (from) => {
        lines.push(slot.state.doc.lineAt(from).number);
      });
      expect(lines).toEqual(expected);
      slot.dispose();
    } finally {
      manager.stop();
    }
  });

  it("requests Kotlin declaration highlights while retaining its CodeMirror language", async () => {
    const { backend, manager, frame } = setup({ "/p/Palette.kt": "class Greeter { fun greet() {} }" });
    const highlights = vi.spyOn(backend, "highlights").mockResolvedValue({ kinds: ["function"], data: [20, 25, 0] });
    const model = await manager.acquire("/p/Palette.kt");
    await frame();
    expect(model.language).not.toBeNull();
    expect(model.getMeta().language).toBe("kotlin");
    await vi.waitFor(() => expect(highlights).toHaveBeenCalledWith(model.doc));
    manager.stop();
  });

  it("skips YAML parsing and background requests for large Unity scenes", async () => {
    const path = "/p/Assets/Large.unity";
    const { backend, manager, frame } = setup({ [path]: "%YAML 1.1\n--- !u!1 &1\nGameObject:\n" });
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementation(async (file) => ({
      ...(await open(file)),
      language: "unity-yaml",
      uiMode: "YAML",
      large: true,
    }));
    const highlights = vi.spyOn(backend, "highlights");
    const outline = vi.spyOn(backend, "outline");
    try {
      const model = await manager.acquire(path);
      await model.loadLanguage();
      model.scheduleRefresh(0);
      await frame();
      expect(model.language).toBeNull();
      expect(highlights).not.toHaveBeenCalled();
      expect(outline).not.toHaveBeenCalled();
    } finally {
      manager.stop();
    }
  });

  it("requests Unity YAML highlights while retaining its CodeMirror YAML language", async () => {
    const path = "/p/Assets/Level.unity";
    const { backend, manager, frame } = setup({ [path]: "%YAML 1.1\n--- !u!1 &1\nGameObject:\n  m_Name: Player\n" });
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementation(async (file) => ({
      ...(await open(file)),
      language: "unity-yaml",
      uiMode: "YAML",
    }));
    const highlights = vi.spyOn(backend, "highlights").mockResolvedValue({ kinds: ["keyword"], data: [0, 5, 0] });
    const model = await manager.acquire(path);
    await frame();
    expect(model.language).not.toBeNull();
    expect(model.getMeta().language).toBe("unity-yaml");
    expect(model.getMeta().uiMode).toBe("YAML");
    await vi.waitFor(() => expect(highlights).toHaveBeenCalledWith(model.doc));
    manager.stop();
  });

  it.each([
    ["allowed by the backend", HEAVY_LIMIT + 1, false, true],
    ["blocked by the backend", 128, true, false],
  ] as const)("loads Go syntax for documents %s", async (_case, size, large, allowed) => {
    const path = "/p/service.pb.go";
    const { backend, manager, frame } = setup({ [path]: "package p\n".padEnd(size, " ") });
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementation(async (file) => ({ ...(await open(file)), uiMode: "Go", large }));
    const folding = vi.spyOn(backend, "folding");
    try {
      const model = await manager.acquire(path);
      await model.loadLanguage();
      await frame();
      expect(Boolean(model.language)).toBe(allowed);
      expect(!!model.ctx().large).toBe(large);
      expect(model.getMeta().readOnly).toBe(false);
      expect(model.getMeta().banner).toBe(allowed ? null : "codeInsightDisabled");
      if (large) expect(folding).not.toHaveBeenCalled();
    } finally {
      manager.stop();
    }
  });

  it("retains the per-line decoration limit independently of language support", () => {
    expect(heavyExtension(HEAVY_LIMIT)).not.toEqual([]);
    expect(heavyExtension(HEAVY_LIMIT + 1)).toEqual([]);
  });

  it.each([
    [false, "codeInsightDisabled"],
    [true, "tooLarge"],
  ] as const)("distinguishes the editing limit from the insight limit (tooLarge=%s)", async (tooLarge, banner) => {
    const path = "/p/generated.go";
    const { backend, manager } = setup({ [path]: "package p" });
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementation(async (file) => ({
      ...(await open(file)),
      readOnly: true,
      large: true,
      tooLarge,
    }));
    try {
      const model = await manager.acquire(path);
      expect(model.getMeta().banner).toBe(banner);
    } finally {
      manager.stop();
    }
  });

  it.each([false, true])("honours the backend size flag in a read-only virtual document (large=%s)", async (large) => {
    const uri = "git:/project/logic.pb.go";
    const { backend, manager } = setup({ [uri]: "package p" });
    const openVirtual = backend.openVirtual.bind(backend);
    vi.spyOn(backend, "openVirtual").mockImplementation(async (path) => ({
      ...(await openVirtual(path)),
      uiMode: "Go",
      large,
    }));
    try {
      const model = await manager.acquire(uri);
      await model.loadLanguage();
      expect(Boolean(model.language)).toBe(!large);
      expect(model.ctx().virtual).toBe(true);
      expect(model.getMeta().banner).toBeNull();
    } finally {
      manager.stop();
    }
  });

  it("enables language support for an untitled buffer without a size flag", async () => {
    const { backend, manager } = setup({});
    try {
      const model = manager.adopt(await backend.openUntitled(null));
      model.setLanguage("go", "Go");
      await model.loadLanguage();
      expect(model.language).not.toBeNull();
      expect(model.ctx().large).toBeFalsy();
      expect(model.ctx().virtual).toBeFalsy();
    } finally {
      manager.stop();
    }
  });

  it.each([
    ["Palette.kt", "fun greet() {}", 1, false],
    ["demo.py", "def greet(): pass", 0, false],
    ["demo.ex", "defmodule Demo do\nend", 1, false],
    ["Large.kt", " ".repeat(HEAVY_LIMIT + 1), 0, true],
  ] as const)("debounces backend highlights after an edit burst in %s", async (name, text, requests, large) => {
    const { backend, manager, frame } = setup({ [`/p/${name}`]: text });
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementation(async (file) => ({ ...(await open(file)), large }));
    const highlights = vi.spyOn(backend, "highlights");
    try {
      const model = await manager.acquire(`/p/${name}`);
      const slot = new EditorSlot(model, name, host);
      await frame();
      expect(highlights).toHaveBeenCalledTimes(requests);
      highlights.mockClear();
      for (let i = 0; i < 5; i++) slot.dispatchLocal({ changes: { from: 0, insert: " " } });
      await frame();
      expect(highlights).not.toHaveBeenCalled();
      await new Promise((resolve) => setTimeout(resolve, 550));
      expect(highlights).toHaveBeenCalledTimes(requests);
    } finally {
      manager.stop();
    }
  });

  it("gives a new slot the Code Style indent for Reformat Code, not the detected one", async () => {
    const settings = {
      editor: {
        codeStyle: {
          languages: { java: { useTab: true, tabSize: 1, indent: 1 } },
          detectIndents: true,
          editorconfig: false,
        },
      },
    };
    const { manager } = setup({ "/p/A.java": "class A {\n    int x;\n}\n" }, settings);
    const model = await manager.acquire("/p/A.java");
    const first = new EditorSlot(model, "t1", host);
    const split = new EditorSlot(model, "t2", host, { from: first });
    for (const slot of [first, split])
      expect(formatOptionsOf(slot.currentState())).toEqual({ tabSize: 1, insertSpaces: false });
  });

  it("reformats with the Code Style indent also without a language override (#2467)", async () => {
    const settings = { editor: { codeStyle: { languages: {}, detectIndents: true, editorconfig: false } } };
    const { manager } = setup({ "/p/A.java": "class A {\n  int x;\n}\n" }, settings);
    const model = await manager.acquire("/p/A.java");
    const slot = new EditorSlot(model, "t1", host);
    // Editing follows the 2-space indent detected in the file; Reformat Code uses Java's 4.
    expect(slot.currentState().facet(indentUnit)).toBe("  ");
    expect(formatOptionsOf(slot.currentState())).toEqual({ tabSize: 4, insertSpaces: true });
  });

  it("detects the indents again after Reformat Code rewrote them", async () => {
    const settings = {
      editor: {
        codeStyle: {
          languages: { java: { useTab: true, tabSize: 1, indent: 1 } },
          detectIndents: true,
          editorconfig: false,
        },
      },
    };
    const { manager } = setup({ "/p/A.java": "class A {\n    int x;\n}\n" }, settings);
    const model = await manager.acquire("/p/A.java");
    const first = new EditorSlot(model, "t1", host);
    const split = new EditorSlot(model, "t2", host, { from: first });
    expect(first.currentState().tabSize).toBe(4);
    // Typing keeps the indents detected when the file was opened.
    first.dispatchLocal({ changes: { from: 10, to: 14, insert: "\t" }, userEvent: "input.type" });
    expect(first.currentState().tabSize).toBe(4);
    first.dispatchLocal({ changes: { from: 10, to: 11, insert: "    " }, userEvent: "undo" });
    first.dispatchLocal({ changes: { from: 10, to: 14, insert: "\t" }, userEvent: "format.reformat" });
    for (const slot of [first, split]) {
      expect(slot.currentState().tabSize).toBe(1);
      expect(slot.currentState().facet(indentUnit)).toBe("\t");
    }
    expect(useDocMeta.getState()["/p/A.java"]?.indent).toEqual({ tabSize: 1, insertSpaces: false });
  });

  it("applies an indent chosen in the status bar to every open file of its language (#9394)", async () => {
    const { manager } = setup({
      "/p/1.ts": "let a = 1;\nlet b = 2;\n",
      "/p/2.ts": "let c = 3;\nlet d = 4;\n",
      "/p/3.ts": "let e = 5;\n",
      "/p/A.java": "class A {}\n",
    });
    const one = await manager.acquire("/p/1.ts");
    const two = await manager.acquire("/p/2.ts");
    const java = await manager.acquire("/p/A.java");
    expect(one.effectiveIndent()).toEqual({ tabSize: 2, insertSpaces: true });
    expect(two.effectiveIndent()).toEqual({ tabSize: 2, insertSpaces: true });
    const javaIndent = java.effectiveIndent();
    manager.setIndent("/p/1.ts", { tabSize: 8, insertSpaces: false });
    // Another language keeps its own Code Style.
    expect(java.effectiveIndent()).toEqual(javaIndent);
    manager.setIndent("/p/1.ts", { tabSize: 4, insertSpaces: true });
    expect(one.effectiveIndent()).toEqual({ tabSize: 4, insertSpaces: true });
    expect(two.effectiveIndent()).toEqual({ tabSize: 4, insertSpaces: true });
    expect(useDocMeta.getState()["/p/1.ts"]?.indent).toEqual({ tabSize: 4, insertSpaces: true });
    expect(useDocMeta.getState()["/p/2.ts"]?.indent).toEqual({ tabSize: 4, insertSpaces: true });
    // A file of the language opened afterwards (a tab not shown yet) takes it too.
    const three = await manager.acquire("/p/3.ts");
    expect(three.effectiveIndent()).toEqual({ tabSize: 4, insertSpaces: true });
  });

  it("marks an indent chosen in the status bar in format requests, so a Java profile doesn't replace it", async () => {
    const settings = { editor: { codeStyle: { languages: { java: { formatter: "intellij" } } } } };
    const { manager } = setup({ "/p/A.java": "class A {\n  int x;\n}\n" }, settings);
    const model = await manager.acquire("/p/A.java");
    const slot = new EditorSlot(model, "t1", host);
    expect(formatOptionsOf(slot.currentState())).toEqual({ tabSize: 4, insertSpaces: true });
    manager.setIndent("/p/A.java", { tabSize: 2, insertSpaces: true });
    expect(formatOptionsOf(slot.currentState())).toEqual({ tabSize: 2, insertSpaces: true, indentChosen: true });
  });

  it("converts indents to tabs with the Code Style tab size, not the detected indent (#5702)", async () => {
    const settings = { editor: { codeStyle: { languages: {}, detectIndents: true, editorconfig: false } } };
    const { manager } = setup({ "/p/A.java": "class A {\n  void f() {\n    g();\n  }\n}\n" }, settings);
    const model = await manager.acquire("/p/A.java");
    const slot = new EditorSlot(model, "t1", host);
    // Editing follows the 2-space indent detected in the file; tabs are still 4 columns wide in Java's Code Style.
    expect(slot.currentState().facet(indentUnit)).toBe("  ");
    slot.dispatchLocal(convertIndentsToTabsSpec(slot.currentState())!);
    expect(slot.currentState().doc.toString()).toBe("class A {\n  void f() {\n\tg();\n  }\n}\n");
  });

  it("detects the indents again after Convert Indents rewrote them (#5702)", async () => {
    const settings = { editor: { codeStyle: { languages: {}, detectIndents: true, editorconfig: false } } };
    const { manager } = setup(
      { "/p/A.java": "class A {\n    int x;\n}\n", "/p/B.java": "class B {\n\tint x;\n}\n" },
      settings,
    );
    const a = new EditorSlot(await manager.acquire("/p/A.java"), "t1", host);
    a.dispatchLocal(convertIndentsToTabsSpec(a.currentState())!);
    expect(a.currentState().doc.toString()).toBe("class A {\n\tint x;\n}\n");
    // The next Enter indents with a tab, like the rest of the file now.
    expect(a.currentState().facet(indentUnit)).toBe("\t");
    expect(useDocMeta.getState()["/p/A.java"]?.indent).toEqual({ tabSize: 4, insertSpaces: false });

    const b = new EditorSlot(await manager.acquire("/p/B.java"), "t2", host);
    expect(b.currentState().facet(indentUnit)).toBe("\t");
    b.dispatchLocal(convertIndentsToSpacesSpec(b.currentState())!);
    expect(b.currentState().doc.toString()).toBe("class B {\n    int x;\n}\n");
    expect(b.currentState().facet(indentUnit)).toBe("    ");
  });

  it("shares one document between split slots and syncs edits to the backend", async () => {
    const { backend, manager, frame } = setup({ "/p/a.txt": "hello\n" });
    const model = await manager.acquire("/p/a.txt");
    expect(await manager.acquire("/p/a.txt")).toBe(model);
    const left = new EditorSlot(model, "t1", host);
    const right = new EditorSlot(model, "t2", host, { from: left });
    left.dispatchLocal({ changes: { from: 5, insert: " world" } });
    expect(right.currentState().doc.toString()).toBe("hello world\n");
    expect(useDocMeta.getState()["/p/a.txt"]?.dirty).toBe(true);
    await frame();
    expect(backend.docs.get(model.doc)?.text).toBe("hello world\n");
    // Undo history stays per slot: the mirrored change is not undoable on the right.
    right.dispatchLocal({ changes: { from: 0, insert: ">" } });
    await frame();
    expect(left.currentState().doc.toString()).toBe(">hello world\n");
    expect(backend.docs.get(model.doc)?.text).toBe(">hello world\n");
  });

  it("clears the modified mark when an edit returns the buffer to the saved text", async () => {
    const { manager, frame } = setup({ "/p/a.txt": "hello\n" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    slot.dispatchLocal({ changes: { from: 0, insert: "x" } });
    await frame();
    expect(model.getMeta().dirty).toBe(true);
    slot.dispatchLocal({ changes: { from: 0, to: 1 }, userEvent: "undo" });
    expect(model.getMeta().dirty).toBe(true);
    await frame();
    expect(model.getMeta().dirty).toBe(false);
  });

  it("applies backend patches to every slot, annotated as remote", async () => {
    const { backend, manager, frame } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    const a = new EditorSlot(model, "t1", host);
    const b = new EditorSlot(model, "t2", host);
    let sawRemote = false;
    const applyExternal = a.applyExternal.bind(a);
    const spy = vi.spyOn(a, "applyExternal").mockImplementation((changes, annotations) => {
      sawRemote = annotations.some((x) => x.type === remoteChange);
      applyExternal(changes, annotations);
    });
    backend.patch(model.doc, [{ from: 3, to: 3, insert: "def" }]);
    expect(sawRemote).toBe(true);
    expect(a.currentState().doc.toString()).toBe("abcdef");
    expect(b.currentState().doc.toString()).toBe("abcdef");
    spy.mockRestore();
    // A local edit after the patch uses the new base version.
    b.dispatchLocal({ changes: { from: 0, insert: "0" } });
    await frame();
    expect(backend.docs.get(model.doc)?.text).toBe("0abcdef");
  });

  it("trims modified lines and adds the final newline on save", async () => {
    const { backend, manager, frame } = setup({ "/p/a.txt": "keep   \nline" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    slot.dispatchLocal({ changes: { from: 12, insert: " x   " } });
    const save = model.save("explicit");
    await frame();
    await save;
    expect(backend.files.get("/p/a.txt")).toBe("keep   \nline x\n");
    expect(useDocMeta.getState()["/p/a.txt"]?.dirty).toBe(false);
  });

  it.each(["dirty before response", "dirty after response", "clean and dirty after response"] as const)(
    "keeps a newer edit dirty with %s",
    async (order) => {
      const path = "/p/a.txt";
      const { backend, manager } = setup({ [path]: "base\n" }, { files: { autoSave: false } });
      const model = await manager.acquire(path);
      const slot = new EditorSlot(model, "t1", host);
      const events: Array<() => void> = [];
      const originalOnDirty = backend.onDirty.bind(backend);
      let deferDirty = false;
      const onDirty = vi.spyOn(backend, "onDirty").mockImplementation((handler) =>
        originalOnDirty((event) => {
          if (deferDirty) events.push(() => handler(event));
          else handler(event);
        }),
      );
      manager.stop();
      manager.start();
      const response = deferred();
      const originalSave = backend.save.bind(backend);
      const save = vi.spyOn(backend, "save").mockImplementationOnce(async (doc) => {
        await originalSave(doc);
        await response.promise;
      });
      const transitions: boolean[] = [];
      const unsubscribe = useDocMeta.subscribe((state, previous) => {
        const dirty = state[path]?.dirty;
        if (dirty !== undefined && dirty !== previous[path]?.dirty) transitions.push(dirty);
      });
      let pending: Promise<string | undefined> | undefined;
      try {
        slot.dispatchLocal({ changes: { from: 4, insert: " saved" } });
        await model.sync.whenIdle();
        expect(transitions).toEqual([true]);

        deferDirty = order === "clean and dirty after response";
        pending = model.save("explicit");
        await vi.waitFor(() => expect(backend.files.get(path)).toBe("base saved\n"));
        expect(await backend.snapshot(model.doc)).toMatchObject({ text: "base saved\n", dirty: false });

        transitions.length = 0;
        deferDirty = order !== "dirty before response";
        slot.dispatchLocal({ changes: { from: 10, insert: " newer" } });
        await model.sync.whenIdle();
        expect(await backend.snapshot(model.doc)).toMatchObject({ text: "base saved newer\n", dirty: true });

        response.resolve();
        await pending;
        expect(slot.currentState().doc.toString()).toBe("base saved newer\n");
        expect(backend.files.get(path)).toBe("base saved\n");
        expect(model.getMeta().dirty).toBe(true);
        const deferredCount = order === "dirty before response" ? 0 : order === "dirty after response" ? 1 : 2;
        expect(events).toHaveLength(deferredCount);
        events.splice(0).forEach((deliver) => deliver());
        expect(useDocMeta.getState()[path]?.dirty).toBe(true);
        expect(transitions).not.toContain(false);

        deferDirty = false;
        await model.save("explicit");
        expect(backend.files.get(path)).toBe("base saved newer\n");
        expect(await backend.snapshot(model.doc)).toMatchObject({ text: "base saved newer\n", dirty: false });
        expect(useDocMeta.getState()[path]?.dirty).toBe(false);
        expect(transitions.at(-1)).toBe(false);
      } finally {
        response.resolve();
        try {
          await pending;
        } finally {
          unsubscribe();
          save.mockRestore();
          onDirty.mockRestore();
          slot.dispose();
          manager.releaseProjectDocuments();
          manager.stop();
        }
      }
    },
  );

  it("marks an unchanged buffer clean when its save succeeds", async () => {
    const path = "/p/a.txt";
    const { backend, manager } = setup({ [path]: "base\n" });
    const model = await manager.acquire(path);
    const slot = new EditorSlot(model, "t1", host);
    const transitions: Array<{ dirty: boolean; persisted: string | undefined }> = [];
    const unsubscribe = useDocMeta.subscribe((state, previous) => {
      const dirty = state[path]?.dirty;
      if (dirty !== undefined && dirty !== previous[path]?.dirty)
        transitions.push({ dirty, persisted: backend.files.get(path) });
    });
    try {
      slot.dispatchLocal({ changes: { from: 4, insert: " saved" } });
      await model.save("explicit");
      expect(slot.currentState().doc.toString()).toBe("base saved\n");
      expect(await backend.snapshot(model.doc)).toMatchObject({ text: "base saved\n", dirty: false });
      expect(transitions).toEqual([
        { dirty: true, persisted: "base\n" },
        { dirty: false, persisted: "base saved\n" },
      ]);
    } finally {
      unsubscribe();
      slot.dispose();
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("reconciles a save that includes an edit whose acknowledgement is still pending", async () => {
    const path = "/p/a.txt";
    const { backend, manager } = setup({ [path]: "base\n" }, { files: { autoSave: false } });
    const model = await manager.acquire(path);
    const slot = new EditorSlot(model, "t1", host);
    const write = deferred();
    const editReply = deferred();
    const originalSave = backend.save.bind(backend);
    const originalEdit = backend.edit.bind(backend);
    const edit = vi.spyOn(backend, "edit");
    const save = vi.spyOn(backend, "save").mockImplementationOnce(async (doc) => {
      await write.promise;
      await originalSave(doc);
    });
    let pending: Promise<string | undefined> | undefined;
    try {
      slot.dispatchLocal({ changes: { from: 4, insert: " first" } });
      await model.sync.whenIdle();
      pending = model.save("explicit");
      await vi.waitFor(() => expect(save).toHaveBeenCalledWith(model.doc));

      edit.mockImplementationOnce(async (...args) => {
        const version = await originalEdit(...args);
        await editReply.promise;
        return version;
      });
      slot.dispatchLocal({ changes: { from: 10, insert: " second" } });
      const synced = model.sync.whenIdle();
      await vi.waitFor(async () => {
        expect(await backend.snapshot(model.doc)).toMatchObject({ text: "base first second\n", dirty: true });
      });
      write.resolve();
      await pending;
      editReply.resolve();
      await synced;
      expect(slot.currentState().doc.toString()).toBe("base first second\n");
      expect(backend.files.get(path)).toBe("base first second\n");
      expect(useDocMeta.getState()[path]?.dirty).toBe(false);
    } finally {
      editReply.resolve();
      write.resolve();
      try {
        await pending;
      } finally {
        edit.mockRestore();
        save.mockRestore();
        slot.dispose();
        manager.releaseProjectDocuments();
        manager.stop();
      }
    }
  });

  it.each(["explicit", "auto", "timed"] as const)(
    "%s save leaves untouched documents byte-for-byte unchanged",
    async (reason) => {
      const files = {
        "/p/src/main/resources/sql/no-final.sql": "SELECT *\nFROM patients\n\tLIMIT 10 OFFSET 0",
        "/p/trailing.sql": "SELECT id   \nFROM patients;\t \n",
        "/p/crlf.sql": "SELECT id\r\nFROM patients;\r\n",
        "/p/Untouched.java": "class Untouched {   \n\tint id;\n}",
        "/p/blank.sql": "SELECT 1;\n\n\n",
        "/p/edited.java": "class Edited {}\n",
      };
      const { backend, manager } = setup(files, {
        editor: { general: { stripTrailingScope: "all", removeTrailingBlankLines: true } },
      });
      const participant = vi.fn();
      const unregister = registerSaveParticipant({ id: "test.save", beforeSave: participant });
      const save = vi.spyOn(backend, "save");
      try {
        const slots = await Promise.all(
          Object.keys(files).map(async (path) => new EditorSlot(await manager.acquire(path), path, host)),
        );
        const edited = slots.at(-1)!;
        edited.dispatchLocal({ changes: { from: 0, insert: "// edited\n" } });
        await manager.saveAll(reason);
        for (const [path, text] of Object.entries(files)) {
          if (path !== "/p/edited.java") expect(backend.files.get(path), path).toBe(text);
        }
        expect(backend.files.get("/p/edited.java")).toBe("// edited\nclass Edited {}\n");
        expect(save.mock.calls).toEqual([[edited.model.doc]]);
        expect(participant).toHaveBeenCalledTimes(reason === "auto" ? 0 : 1);
        if (reason !== "auto") expect(participant.mock.calls[0]![0].path).toBe("/p/edited.java");
        await manager.saveAll(reason);
        expect(save).toHaveBeenCalledTimes(1);
      } finally {
        unregister();
        manager.stop();
      }
    },
  );

  describe("a timer's save (#15664)", () => {
    const path = "/p/main.rs";
    const blanks = "fn a() {\n    b();\n    \n    \n}\n";

    /** `b();` with two blank lines typed after it and `after` on the last of them, saved by a timer. */
    async function timedSave(after = "", general = {}) {
      const { backend, manager } = setup({ [path]: "fn a() {\n    b();\n}\n" }, { editor: { general } });
      const save = vi.spyOn(backend, "save");
      const model = await manager.acquire(path);
      const slot = new EditorSlot(model, "t1", host);
      const view = slot.mount(document.createElement("div"));
      const insert = `\n    \n    ${after}`;
      view.dispatch({ changes: { from: 17, insert }, selection: { anchor: 17 + insert.length }, userEvent: "input" });
      await manager.saveAll("timed");
      const type = (at: number, insert: string) =>
        view.dispatch({ changes: { from: at, insert }, selection: { anchor: at + insert.length }, userEvent: "input" });
      return { backend, manager, model, slot, view, save, type, disk: () => backend.files.get(path) };
    }

    it("lets the caret keep its column between the blank lines at it", async () => {
      const { manager, model, view, disk } = await timedSave();
      try {
        expect(disk()).toBe(blanks);
        expect(model.getMeta().dirty).toBe(false);
        cursorLineUp(view);
        expect(view.state.selection.main.head).toBe(22);
        cursorLineDown(view);
        expect(view.state.selection.main.head).toBe(27);
      } finally {
        manager.stop();
      }
    });

    it("tidies the blank lines above code the caret is on, as nothing may be typed after it", async () => {
      const { manager, disk } = await timedSave("\n    c();");
      try {
        expect(disk()).toBe("fn a() {\n    b();\n\n\n    c();\n}\n");
      } finally {
        manager.stop();
      }
    });

    it("tidies the other lines, and those it left with the next edit once the caret is elsewhere", async () => {
      const { manager, type, disk } = await timedSave();
      try {
        type(0, "// a  \n");
        await manager.saveAll("timed");
        expect(disk()).toBe("// a\nfn a() {\n    b();\n\n\n}\n");
      } finally {
        manager.stop();
      }
    });

    it("remembers the lines it left once when a split shows them too", async () => {
      const { manager, model, type } = await timedSave();
      try {
        new EditorSlot(model, "t2", host).mount(document.createElement("div")).dispatch({ selection: { anchor: 22 } });
        type(27, "\n    ");
        await manager.saveAll("timed");
        const { length } = model.modified.ranges;
        for (let i = 0; i < 3; i++) {
          model.primarySlot()!.dispatchLocal({ changes: { from: 0, insert: "/" } });
          // oxlint-disable-next-line no-await-in-loop -- one save after the other
          await manager.saveAll("timed");
        }
        expect(model.modified.ranges).toHaveLength(length);
      } finally {
        manager.stop();
      }
    });

    it.each(["explicit", "auto", "timed"] as const)(
      "is not followed by another save just to tidy: %s",
      async (reason) => {
        const { manager, model, view, save } = await timedSave();
        try {
          view.dispatch({ selection: { anchor: 0 } });
          await manager.saveAll(reason);
          expect(save).toHaveBeenCalledOnce();
          expect(view.state.doc.toString()).toBe(blanks);
          expect(model.getMeta().dirty).toBe(false);
        } finally {
          manager.stop();
        }
      },
    );

    it("leaves what another program writes into the saved file as it is", async () => {
      const { backend, manager, model, type, disk } = await timedSave();
      try {
        backend.patch(model.doc, [{ from: 27, to: 27, insert: "\n// theirs  " }]);
        await backend.save(model.doc);
        await settle();
        type(0, "// a\n");
        await manager.saveAll("timed");
        expect(disk()).toBe("// a\nfn a() {\n    b();\n    \n    \n// theirs  \n}\n");
      } finally {
        manager.stop();
      }
    });

    it("keeps the blank lines at the caret at the end of the file, too", async () => {
      const { manager, type, disk } = await timedSave("", { removeTrailingBlankLines: true });
      try {
        type(blanks.length, "\n\n");
        await manager.saveAll("timed");
        expect(disk()).toBe("fn a() {\n    b();\n\n\n}\n\n\n");
      } finally {
        manager.stop();
      }
    });

    it("strips them, too, when the caret's line does not keep its spaces", async () => {
      const { manager, disk } = await timedSave("", { keepTrailingOnCaretLine: false });
      try {
        expect(disk()).toBe("fn a() {\n    b();\n\n\n}\n");
      } finally {
        manager.stop();
      }
    });
  });

  it("save cleanup keeps what a rollback put back", async () => {
    const { backend, manager } = setup({ "/p/Posts.php": "<?php\n}\n", "/p/a.txt": "x\n" });
    try {
      const php = new EditorSlot(await manager.acquire("/p/Posts.php"), "t1", host);
      // Reverting an added line break at the end: saving doesn't add it back.
      php.dispatchLocal({ changes: { from: 7, to: 8 }, userEvent: "revert" });
      await php.model.save("auto");
      expect(backend.files.get("/p/Posts.php")).toBe("<?php\n}");
      await php.model.save("explicit");
      expect(backend.files.get("/p/Posts.php")).toBe("<?php\n}");
      // The user's own edit at the end ensures it again.
      php.dispatchLocal({ changes: { from: 7, insert: " " }, userEvent: "input.type" });
      await php.model.save("auto");
      expect(backend.files.get("/p/Posts.php")).toBe("<?php\n}\n");

      // Trailing spaces a rollback restored aren't stripped as an edited line's.
      const txt = new EditorSlot(await manager.acquire("/p/a.txt"), "t2", host);
      txt.dispatchLocal({ changes: { from: 0, to: 1, insert: "y" }, userEvent: "input.type" });
      txt.dispatchLocal({ changes: { from: 0, to: 1, insert: "x  " }, userEvent: "input.rollback" });
      await txt.model.save("auto");
      expect(backend.files.get("/p/a.txt")).toBe("x  \n");
    } finally {
      manager.stop();
    }
  });

  it("checks dirty state when each queued save starts", async () => {
    const { backend, manager } = setup({ "/p/query.sql": "SELECT 1" });
    const model = await manager.acquire("/p/query.sql");
    const slot = new EditorSlot(model, "t1", host);
    slot.dispatchLocal({ changes: { from: 7, to: 8, insert: "2" } });
    const save = vi.spyOn(backend, "save");
    try {
      await Promise.all([model.save("explicit"), model.save("explicit"), model.save("auto")]);
      expect(backend.files.get(model.path)).toBe("SELECT 2\n");
      expect(save).toHaveBeenCalledTimes(1);
    } finally {
      manager.stop();
    }
  });

  it("keeps the buffer dirty when the backend declines an autosave", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    slot.dispatchLocal({ changes: { from: 0, to: 1, insert: "X" } });
    backend.autosave = vi.fn(async () => false);
    const save = vi.spyOn(backend, "save");
    try {
      await model.save("auto");
      expect(backend.autosave).toHaveBeenCalledTimes(1);
      expect(save).not.toHaveBeenCalled();
      expect(model.getMeta().dirty).toBe(true);
      await model.save("explicit");
      expect(save).toHaveBeenCalledTimes(1);
      expect(model.getMeta().dirty).toBe(false);
    } finally {
      manager.stop();
    }
  });

  it("closes the backend document when the last slot goes away", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "x" });
    const model = await manager.acquire("/p/a.txt");
    const a = new EditorSlot(model, "t1", host);
    const b = new EditorSlot(model, "t2", host);
    a.dispose();
    await settle();
    expect(backend.docs.size).toBe(1);
    b.dispose();
    await settle();
    expect(backend.docs.size).toBe(0);
    expect(manager.get("/p/a.txt")).toBeUndefined();
  });

  it("loads the document's own mode over its language's (Angular templates)", async () => {
    const { manager } = setup({ "/p/angular.json": "{}", "/p/src/app.html": '<p [title]="name()"></p>' });
    const model = await manager.acquire("/p/src/app.html");
    expect(model.getMeta().uiMode).toBe("Angular Template");
    await model.loadLanguage();
    const slot = new EditorSlot(model, "t1", host);
    expect(slot.currentState().facet(languageFacet)?.name).toBe("angular");
  });

  it("takes the document's mode from a language change", async () => {
    const { manager } = setup({ "/p/app.txt": "<p></p>" });
    const model = await manager.acquire("/p/app.txt");
    model.setLanguage("html", "Angular Template");
    expect(model.getMeta().uiMode).toBe("Angular Template");
  });

  it("follows a change of the document's mode alone", async () => {
    const { manager } = setup({ "/p/app.html": "<p></p>" });
    const model = await manager.acquire("/p/app.html");
    const slot = new EditorSlot(model, "t1", host);
    model.setLanguage("html", "Angular Template");
    await model.loadLanguage();
    expect(model.getMeta().uiMode).toBe("Angular Template");
    expect(slot.currentState().facet(languageFacet)?.name).toBe("angular");
    model.setLanguage("html", null);
    expect(model.getMeta().uiMode).not.toBe("Angular Template");
    expect(slot.currentState().facet(languageFacet)?.name).not.toBe("angular");
  });

  it("follows the encoding and line ending a reload from disk changed", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "abc" });
    let handler: Parameters<NonNullable<typeof backend.onEncoding>>[0] = () => {};
    backend.onEncoding = (h) => {
      handler = h;
      return () => {};
    };
    manager.stop();
    manager.start();
    const model = await manager.acquire("/p/a.txt");
    try {
      handler({ doc: model.doc, encoding: "utf-16le", hasBom: true, lineEnding: "crLf" });
      expect(useDocMeta.getState()["/p/a.txt"]).toMatchObject({
        encoding: "utf-16le",
        hasBom: true,
        lineEnding: "crLf",
      });
    } finally {
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("follows a file made read-only or writable outside the IDE", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "abc", "/lib/Dep.java": "class Dep {}" });
    let handler: Parameters<NonNullable<typeof backend.onReadOnly>>[0] = () => {};
    backend.onReadOnly = (h) => {
      handler = h;
      return () => {};
    };
    manager.stop();
    manager.start();
    const removeLibraryRoots = setLibraryRoots("test", ["/lib"]);
    const model = await manager.acquire("/p/a.txt");
    const library = await manager.acquire("/lib/Dep.java");
    const slot = new EditorSlot(model, "t1", host);
    try {
      handler({ doc: model.doc, readOnly: true });
      expect(useDocMeta.getState()["/p/a.txt"]).toMatchObject({ readOnly: true, banner: "readOnly" });
      expect(slot.currentState().readOnly).toBe(true);
      handler({ doc: model.doc, readOnly: false });
      expect(useDocMeta.getState()["/p/a.txt"]).toMatchObject({ readOnly: false, banner: null });
      expect(slot.currentState().readOnly).toBe(false);
      // Library sources stay read-only whatever their files allow, as when they open.
      handler({ doc: library.doc, readOnly: false });
      expect(library.getMeta().readOnly).toBe(true);
    } finally {
      slot.dispose();
      removeLibraryRoots();
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  describe("a file that becomes a library source while it is open", () => {
    const file = "/p/gen/a.ts";
    const exclude = (manager: DocumentManager, excluded: string[]) => {
      useProject.setState({ settings: { projectStructure: { excluded } } as never });
      manager.applySettings();
    };
    beforeEach(() => {
      useProject.setState({ project: { root: "/p" } as never, settings: null });
      useProjectRoots.setState({ root: "/p", detected: [], linkedModules: [], librariesListed: true });
    });
    afterEach(() => {
      useProjectRoots.setState({ root: null, detected: [], linkedModules: [], librariesListed: false });
      useProject.setState({ project: null, settings: null });
    });

    it("loses its inspection problems when its folder is marked as Excluded, and has them again after", async () => {
      const remove = registerEditorContribution({
        id: "test.inspection",
        extensions: (ctx) => [lspDoc.of(ctx), stringConcatenationExtension()],
      });
      const { manager } = setup({ [file]: 'const s = "a" + b;\n' });
      const slot = new EditorSlot(await manager.acquire(file), "t1", host);
      const problems = () => diagnosticsFor(file).length;
      try {
        slot.mount(document.body);
        await vi.waitFor(() => expect(problems()).toBe(1), 5000);
        exclude(manager, ["gen"]);
        await vi.waitFor(() => expect(problems()).toBe(0), 5000);
        exclude(manager, []);
        await vi.waitFor(() => expect(problems()).toBe(1), 5000);
      } finally {
        slot.dispose();
        remove();
      }
    });

    it("configures only its own editors, once per change", async () => {
      const { manager } = setup({ [file]: "let a;", "/p/src/b.ts": "let b;" });
      const slot = new EditorSlot(await manager.acquire(file), "t1", host);
      const other = new EditorSlot(await manager.acquire("/p/src/b.ts"), "t2", host);
      const sync = vi.spyOn(slot, "syncContributions");
      const untouched = vi.spyOn(other, "syncContributions");
      exclude(manager, []);
      expect(sync).not.toHaveBeenCalled();
      exclude(manager, ["gen"]);
      exclude(manager, ["gen", "out"]);
      expect(sync).toHaveBeenCalledExactlyOnceWith(true);
      exclude(manager, ["gen/other"]);
      expect(sync).toHaveBeenCalledTimes(2);
      expect(untouched).not.toHaveBeenCalled();
      slot.dispose();
      other.dispose();
    });

    it("follows library roots and detected folders that arrive after it opened, and stays editable", async () => {
      const { manager } = setup({ [file]: "let a;" });
      const model = await manager.acquire(file);
      const slot = new EditorSlot(model, "t1", host);
      const sync = vi.spyOn(slot, "syncContributions");
      const dispose = setLibraryRoots("test", ["/p/gen"]);
      expect(sync).toHaveBeenCalledTimes(1);
      dispose();
      expect(sync).toHaveBeenCalledTimes(2);
      useProjectRoots.setState({ detected: [{ path: "gen", kind: "excluded", detectedFrom: "/p/pom.xml" }] });
      expect(sync).toHaveBeenCalledTimes(3);
      expect(model.getMeta().readOnly).toBe(false);
      slot.dispose();
    });

    it("is not configured anew when another project opens in the window", async () => {
      const { manager } = setup({ [file]: "let a;" });
      const slot = new EditorSlot(await manager.acquire(file), "t1", host);
      const sync = vi.spyOn(slot, "syncContributions");
      useProject.setState({ project: { root: "/q" } as never, settings: {} as never });
      manager.applySettings();
      useProjectRoots.setState({ root: "/q" });
      expect(sync).not.toHaveBeenCalled();
      slot.dispose();
    });

    it("leaves a linked module's file alone while the libraries are listed again", async () => {
      const linked = "/linked/src/Direct.java";
      const { manager } = setup({ [linked]: "class Direct {}" });
      useProjectRoots.setState({
        linkedModules: ["/linked"],
        detected: [{ path: "linked", kind: "source", detectedFrom: "/linked/pom.xml" }],
      });
      const slot = new EditorSlot(await manager.acquire(linked), "t1", host);
      const sync = vi.spyOn(slot, "syncContributions");
      useProjectRoots.setState({ librariesListed: false });
      exclude(manager, ["out"]);
      useProjectRoots.setState({ librariesListed: true });
      expect(sync).not.toHaveBeenCalled();
      slot.dispose();
    });
  });

  describe("a library source whose module is linked to the project", () => {
    const path = "/linked/src/Foo.java";
    const link = (linkedModules: string[], librariesListed = true) =>
      useProjectRoots.setState({
        root: "/p",
        librariesListed,
        linkedModules,
        detected: linkedModules.map((m) => ({ path: m.slice(1), kind: "source", detectedFrom: `${m}/pom.xml` })),
      });
    beforeEach(() => {
      useProject.setState({ project: { root: "/p" } as never });
      link([]);
      markLibraryFile(path);
    });
    afterEach(() => {
      link(["/linked"]);
      useProjectRoots.setState({ root: null, librariesListed: false, linkedModules: [], detected: [] });
      useProject.setState({ project: null });
    });

    it("becomes editable, and stays so with its edits when the module is unlinked", async () => {
      const { manager } = setup({ [path]: "class Foo {}", "/p/Other.java": "class Other {}" });
      const model = await manager.acquire(path);
      const slot = new EditorSlot(model, "t1", host);
      const other = new EditorSlot(await manager.acquire("/p/Other.java"), "t2", host);
      const untouched = other.currentState();
      expect(slot.currentState().readOnly).toBe(true);
      link(["/linked"]);
      expect(model.getMeta()).toMatchObject({ readOnly: false, banner: null });
      expect(slot.currentState().readOnly).toBe(false);
      // A request under way in another document goes on: its editor isn't configured anew.
      expect(other.currentState()).toBe(untouched);
      link([]);
      model.setMeta({ dirty: true });
      await model.save("explicit");
      expect(model.getMeta()).toMatchObject({ dirty: false, readOnly: false });
      slot.dispose();
      other.dispose();
    });

    it("stays read-only when the file itself is", async () => {
      const { backend, manager } = setup({ [path]: "class Foo {}" });
      let handler: Parameters<NonNullable<typeof backend.onReadOnly>>[0] = () => {};
      backend.onReadOnly = (h) => {
        handler = h;
        return () => {};
      };
      manager.stop();
      manager.start();
      const model = await manager.acquire(path);
      handler({ doc: model.doc, readOnly: true });
      link(["/linked"]);
      expect(model.getMeta()).toMatchObject({ readOnly: true, banner: "readOnly" });
      handler({ doc: model.doc, readOnly: false });
      expect(model.getMeta()).toMatchObject({ readOnly: false, banner: null });
    });

    it("keeps what Make File Read-only / Writable set", async () => {
      const { manager } = setup({ [path]: "class Foo {}" });
      const model = await manager.acquire(path);
      model.setReadOnly(false);
      model.setReadOnly(true);
      link(["/linked"]);
      expect(model.getMeta()).toMatchObject({ readOnly: true, banner: "readOnly" });
    });

    it("is read-only again once its folder is listed as a library, but not over unsaved edits", async () => {
      const { manager } = setup({ [path]: "class Foo {}" });
      const model = await manager.acquire(path);
      link(["/linked"]);
      model.setMeta({ dirty: true });
      const dispose = setLibraryRoots("test", ["/linked/src"]);
      try {
        expect(model.getMeta().readOnly).toBe(false);
        await model.save("explicit");
        // Nothing is left to save: it is read-only at once.
        expect(model.getMeta()).toMatchObject({ dirty: false, readOnly: true, banner: null });
      } finally {
        dispose();
      }
      expect(model.getMeta().readOnly).toBe(false);
    });

    it("stays writable after the save when the user made it so meanwhile", async () => {
      const { manager } = setup({ [path]: "class Foo {}" });
      link(["/linked"]);
      const model = await manager.acquire(path);
      model.setMeta({ dirty: true });
      const dispose = setLibraryRoots("test", ["/linked/src"]);
      model.setReadOnly(true);
      model.setReadOnly(false);
      await model.save("explicit");
      expect(model.getMeta()).toMatchObject({ dirty: false, readOnly: false });
      dispose();
    });

    it("waits for both lists before it releases the file", async () => {
      const { manager } = setup({ [path]: "class Foo {}" });
      const model = await manager.acquire(path);
      useProjectRoots.setState({ librariesListed: false });
      link(["/linked"], false);
      expect(model.getMeta().readOnly).toBe(true);
      useProjectRoots.setState({ librariesListed: true });
      expect(model.getMeta().readOnly).toBe(false);
    });

    it("is read-only when a navigation opens it after its module was unlinked and its edits saved", async () => {
      const { manager } = setup({ [path]: "class Foo {}" });
      link(["/linked"]);
      const model = await manager.acquire(path);
      model.setMeta({ dirty: true });
      link([]);
      // Kept without a tab for its unsaved edits, then opened again.
      markLibraryFile(path);
      expect(await manager.acquire(path)).toBe(model);
      expect(model.getMeta().readOnly).toBe(false);
      await model.save("explicit");
      expect(model.getMeta()).toMatchObject({ dirty: false, readOnly: true });
    });

    it.each([
      ["outside the modules", []],
      ["in a module", ["/linked"]],
    ])("leaves a library file %s writable that was made so", async (_, modules) => {
      const dispose = setLibraryRoots("test", ["/linked/src"]);
      const { manager } = setup({ [path]: "class Foo {}" });
      link(modules);
      const model = await manager.acquire(path);
      expect(model.getMeta().readOnly).toBe(true);
      model.setReadOnly(false);
      link([...modules]);
      expect(model.getMeta().readOnly).toBe(false);
      model.setMeta({ dirty: true });
      expect(await manager.acquire(path)).toBe(model);
      await model.save("explicit");
      expect(await manager.acquire(path)).toBe(model);
      expect(model.getMeta()).toMatchObject({ dirty: false, readOnly: false });
      dispose();
    });

    it("leaves a file opened by hand editable when a navigation opens it too", async () => {
      const file = "/elsewhere/Direct.java";
      const { manager } = setup({ [file]: "" });
      const model = await manager.acquire(file);
      markLibraryFile(file);
      expect(await manager.acquire(file)).toBe(model);
      expect(model.getMeta().readOnly).toBe(false);
    });

    it("leaves the files in the project folder and of an unlinked module as they are", async () => {
      const files = ["/p/lib/Own.java", "/linked/src/Direct.java"];
      const { manager } = setup(Object.fromEntries(files.map((f) => [f, ""])));
      link(["/linked"]);
      const models = await Promise.all(files.map((f) => manager.acquire(f)));
      link([]);
      const dispose = setLibraryRoots("test", ["/p/lib", "/linked/src"]);
      expect(models.map((m) => m.getMeta().readOnly)).toEqual([false, false]);
      dispose();
    });

    it("configures the editors of a file opened before the module arrived for the project", async () => {
      const file = "/linked/src/Direct.java";
      const { manager } = setup({ [file]: "class Direct {}" });
      const slot = new EditorSlot(await manager.acquire(file), "t1", host);
      const sync = vi.spyOn(slot, "syncContributions");
      link(["/linked"]);
      expect(sync).toHaveBeenCalledExactlyOnceWith(true);
      link(["/linked"]);
      expect(sync).toHaveBeenCalledOnce();
      slot.dispose();
    });

    it("rebuilds an editor's other extensions only when its document context changes", async () => {
      const file = "/p/src/Contributed.java";
      const built: string[] = [];
      const contribute = (id: string) =>
        registerEditorContribution({
          id,
          extensions: (ctx) => {
            if (ctx.path === file) built.push(id);
            return [];
          },
        });
      const removeFirst = contribute("test.first");
      const { manager } = setup({ [file]: "class Foo {}" });
      const slot = new EditorSlot(await manager.acquire(file), "t1", host);
      built.length = 0;
      const removeLater = contribute("test.later");
      slot.syncContributions();
      expect(built).toEqual(["test.later"]);
      built.length = 0;
      slot.syncContributions(true);
      expect(built).toEqual(["test.first", "test.later"]);
      slot.dispose();
      removeLater();
      removeFirst();
    });

    it("keeps a read-only change that arrives while the document opens", async () => {
      const { backend, manager } = setup({ [path]: "class Foo {}" });
      let handler: Parameters<NonNullable<typeof backend.onReadOnly>>[0] = () => {};
      backend.onReadOnly = (h) => {
        handler = h;
        return () => {};
      };
      manager.stop();
      manager.start();
      const open = vi.spyOn(backend, "open");
      const load = vi.spyOn(DocModel.prototype, "loadLanguage").mockImplementation(async () => {
        const info = await open.mock.results[0]!.value;
        handler({ doc: info.id, readOnly: true });
        link(["/linked"]);
      });
      try {
        expect((await manager.acquire(path)).getMeta()).toMatchObject({ readOnly: true, banner: "readOnly" });
      } finally {
        load.mockRestore();
        manager.stop();
      }
    });

    it("opens editable when the module arrives while the document opens", async () => {
      const { manager } = setup({ [path]: "class Foo {}" });
      const load = vi.spyOn(DocModel.prototype, "loadLanguage").mockImplementation(async () => link(["/linked"]));
      try {
        expect((await manager.acquire(path)).getMeta()).toMatchObject({ readOnly: false, banner: null });
        expect(load).toHaveBeenCalledOnce();
      } finally {
        load.mockRestore();
      }
    });
  });

  it.each(["ts", "mts", "cts"])("loads Angular inline templates for .%s documents", async (ext) => {
    const path = `/p/src/app.${ext}`;
    const { manager } = setup({
      "/p/angular.json": "{}",
      [path]: "@Component({ template: `<r-card/>` }) class App {}",
    });
    const model = await manager.acquire(path);
    const slot = new EditorSlot(model, "t1", host);
    expect(model.getMeta()).toMatchObject({ language: "typescript", uiMode: "Angular TypeScript" });
    expect(slot.currentState().facet(languageFacet)?.name).toBe("angular-typescript");
    slot.dispose();
    manager.stop();
  });

  it("keeps a modified file open when its last tab closes without autosave, and reopens it with the changes", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "a\n", "/p/b.txt": "b\n" }, { files: { autoSave: false } });
    try {
      const a = await manager.acquire("/p/a.txt");
      const slot = new EditorSlot(a, "t1", host);
      backend.patch(a.doc, [{ from: 0, to: 0, insert: "changed " }]);
      slot.dispose();
      const b = await manager.acquire("/p/b.txt");
      new EditorSlot(b, "t2", host).dispose();
      await new Promise((r) => setTimeout(r, 0));
      expect(backend.files.get("/p/a.txt")).toBe("a\n");
      expect(await manager.acquire("/p/a.txt")).toBe(a);
      expect(a.getMeta().dirty).toBe(true);
      expect(manager.byPath.has("/p/b.txt")).toBe(false);
      await manager.saveAll("explicit");
      expect(backend.files.get("/p/a.txt")).toBe("changed a\n");
    } finally {
      manager.stop();
    }
  });

  it("reports the paths its save wrote, and nothing for a file it did not write", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "a\n", "/p/b.txt": "b\n" }, { files: { autoSave: false } });
    try {
      const a = await manager.acquire("/p/a.txt");
      const slot = new EditorSlot(a, "t1", host);
      backend.patch(a.doc, [{ from: 0, to: 0, insert: "changed " }]);
      slot.dispose();
      await manager.acquire("/p/b.txt");
      await new Promise((r) => setTimeout(r, 0));
      const written = new Set<string>();
      await manager.saveAll("explicit", false, undefined, written);
      expect(backend.files.get("/p/a.txt")).toBe("changed a\n");
      expect(written).toEqual(new Set(["/p/a.txt"]));
      // A save that writes nothing reports nothing.
      written.clear();
      await manager.saveAll("explicit", false, undefined, written);
      expect(written.size).toBe(0);
    } finally {
      manager.stop();
    }
  });

  it("drops the modified files kept without a tab when the project goes, but keeps untitled buffers", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "a\n" }, { files: { autoSave: false } });
    try {
      const a = await manager.acquire("/p/a.txt");
      const slot = new EditorSlot(a, "t1", host);
      backend.patch(a.doc, [{ from: 0, to: 0, insert: "changed " }]);
      slot.dispose();
      const untitled = manager.adopt(await backend.openUntitled(null));
      await new Promise((r) => setTimeout(r, 0));
      expect(manager.byPath.get("/p/a.txt")).toBe(a);
      manager.releaseProjectDocuments();
      expect(a.closed).toBe(true);
      expect(manager.byPath.has("/p/a.txt")).toBe(false);
      expect(manager.byId.has(a.doc)).toBe(false);
      expect(useDocMeta.getState()["/p/a.txt"]).toBeUndefined();
      expect(manager.byPath.get(untitled.path)).toBe(untitled);
      expect(await manager.acquire("/p/a.txt")).not.toBe(a);
    } finally {
      manager.stop();
    }
  });

  it("does not reuse an untitled open that is still pending across a project switch", async () => {
    const { backend, manager } = setup({});
    const draft = await backend.openUntitled(null);
    const held = deferred();
    vi.spyOn(backend, "openUntitled")
      .mockImplementationOnce(async () => {
        await held.promise;
        return draft;
      })
      .mockResolvedValueOnce({ ...draft, id: draft.id + 1, text: "new registry" });
    try {
      const stale = Promise.allSettled([manager.acquire(draft.path)]);
      manager.releaseProjectDocuments(false);
      const reopened = manager.acquire(draft.path);
      held.resolve();
      const active = await reopened;
      expect(active.doc).toBe(draft.id + 1);
      expect(manager.get(draft.path)).toBe(active);
      expect(await stale).toEqual([
        {
          status: "rejected",
          reason: expect.objectContaining({ message: "The project changed while opening the document" }),
        },
      ]);
    } finally {
      held.resolve();
      manager.stop();
    }
  });

  it("Save All rejects a failed document save after saving the remaining dirty documents", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "a\n", "/p/b.txt": "b\n" }, { files: { autoSave: false } });
    try {
      const a = await manager.acquire("/p/a.txt");
      const b = await manager.acquire("/p/b.txt");
      backend.patch(a.doc, [{ from: 0, to: 0, insert: "changed " }]);
      backend.patch(b.doc, [{ from: 0, to: 0, insert: "changed " }]);
      const save = backend.save.bind(backend);
      vi.spyOn(backend, "save").mockImplementation(async (id) => {
        if (id === a.doc) throw new Error("disk full");
        await save(id);
      });
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      await expect(manager.saveAll("explicit")).rejects.toThrow("disk full");
      expect(logged).toHaveBeenCalledWith("saving /p/a.txt failed", expect.objectContaining({ message: "disk full" }));
      logged.mockRestore();
      expect(backend.files.get("/p/a.txt")).toBe("a\n");
      expect(backend.files.get("/p/b.txt")).toBe("changed b\n");
      expect(a.getMeta().dirty).toBe(true);
      expect(b.getMeta().dirty).toBe(false);
    } finally {
      manager.stop();
    }
  });

  it("keeps a hidden tab's view and shows it again instead of building a new one", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    const shown: boolean[] = [];
    slot.listeners.add((u) => shown.push(shownAgain(u)));
    const view = slot.mount(document.body);
    slot.unmount();
    expect(slot.view).toBeNull();
    expect(view.dom.isConnected).toBe(false);
    // Changes while hidden go to the kept view.
    backend.patch(model.doc, [{ from: 3, to: 3, insert: "def" }]);
    expect(view.state.doc.toString()).toBe("abcdef");
    expect(slot.currentState()).toBe(view.state);
    shown.length = 0;
    expect(slot.mount(document.body)).toBe(view);
    expect(view.dom.isConnected).toBe(true);
    expect(shown).toContain(true);
    slot.dispose();
    manager.stop();
  });

  it("takes a hidden tab's tooltips off the page with its view, and back when it shows again (#3647)", async () => {
    const { manager } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    const other = new EditorSlot(model, "t2", host);
    const tooltip = () => document.querySelector(".cm-tooltip.test-tab-tooltip");
    const view = slot.mount(document.body);
    // Any tooltip of the tab (a hint, hover, completion…): they live in `document.body`, outside the view.
    view.dispatch({ effects: StateEffect.appendConfig.of(showTooltip.of(testTooltip)) });
    expect(tooltip()).not.toBeNull();
    slot.unmount();
    other.mount(document.body);
    expect(tooltip()).toBeNull();
    other.unmount();
    expect(slot.mount(document.body)).toBe(view);
    expect(tooltip()).not.toBeNull();
    // Disposing the tab leaves nothing of it in the page.
    slot.dispose();
    other.dispose();
    expect(tooltip()).toBeNull();
    manager.stop();
  });

  it("destroys the least recently hidden views beyond the kept ones, and kept views on dispose", async () => {
    const { manager } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    const slots = Array.from({ length: 8 }, (_, i) => new EditorSlot(model, `t${i}`, host));
    const views = slots.map((slot) => {
      const view = slot.mount(document.body);
      slot.unmount();
      return view;
    });
    const destroyed = views.map((view) => vi.spyOn(view, "destroy"));
    slots.push(new EditorSlot(model, "t8", host));
    slots[8]!.mount(document.body);
    slots[8]!.unmount();
    expect(destroyed[0]).toHaveBeenCalled();
    expect(destroyed[1]).not.toHaveBeenCalled();
    // A destroyed view leaves its state behind; showing the tab builds a new view on it.
    expect(slots[0]!.mount(document.body)).not.toBe(views[0]);
    slots[1]!.dispose();
    expect(destroyed[1]).toHaveBeenCalled();
    for (const slot of slots) slot.dispose();
    manager.stop();
  });

  it("restores a destroyed kept view at its exact scroll offset, not its top line", async () => {
    const { manager } = setup({ "/p/a.txt": "line\n".repeat(500) });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t0", host);
    const view = slot.mount(document.body);
    Object.defineProperty(view.scrollDOM, "scrollTop", { value: 137, configurable: true });
    view.scrollDOM.dispatchEvent(new Event("scroll"));
    slot.unmount();
    const expected = view.scrollSnapshot().value as { range: unknown; yMargin: number; isSnapshot: boolean };
    const others = Array.from({ length: 8 }, (_, i) => new EditorSlot(model, `t${i + 1}`, host));
    for (const other of others) {
      other.mount(document.body);
      other.unmount();
    }
    const restored = (slot as unknown as { scroll: { value: typeof expected } }).scroll.value;
    expect(restored.isSnapshot).toBe(true);
    expect(restored.range).toEqual(expected.range);
    expect(restored.yMargin).toBe(expected.yMargin);
    for (const s of [slot, ...others]) s.dispose();
    manager.stop();
  });
});

describe("modified ranges", () => {
  it("drops a range past the end instead of throwing out of the edit", () => {
    const m = new ModifiedRanges();
    m.ranges = [
      [2, 4],
      [580, 587],
    ];
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    m.add(ChangeSet.of({ from: 0, insert: "ab" }, 10));
    expect(m.ranges).toEqual([
      [4, 6],
      [0, 2],
    ]);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();
  });
});

describe("save reliability", () => {
  afterEach(() => vi.restoreAllMocks());

  it("clears the touched ranges when a clean model is reused", async () => {
    const { manager } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    model.modified.ranges = [[0, 2]];
    expect(await manager.acquire("/p/a.txt")).toBe(model);
    expect(model.modified.ranges).toEqual([]);
    manager.stop();
  });

  it("keeps the ranges of a dirty model that is reopened", async () => {
    const { manager } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    model.setMeta({ dirty: true });
    model.modified.ranges = [[0, 2]];
    await manager.acquire("/p/a.txt");
    expect(model.modified.ranges).toEqual([[0, 2]]);
    manager.stop();
  });

  it("keeps the document dirty when its touched ranges cannot be mapped", async () => {
    const { manager } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(model.modified, "add").mockImplementation(() => {
      throw new RangeError("stale range");
    });
    slot.dispatchLocal({ changes: { from: 0, insert: "x" }, userEvent: "input.type" });
    expect(model.getMeta().dirty).toBe(true);
    slot.dispose();
    manager.stop();
  });

  it("writes the buffer when its dirty flag was lost but an edit is still pending", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "abc\n" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    slot.dispatchLocal({ changes: { from: 4, insert: "d" }, userEvent: "input.type" });
    model.setMeta({ dirty: false });
    await model.save("explicit");
    expect(backend.files.get("/p/a.txt")).toBe("abc\nd\n");
    slot.dispose();
    manager.stop();
  });

  it("routes backend dirty events to every model sharing a document", async () => {
    const { backend, manager, frame } = setup({ "/p/a.txt": "abc" });
    const model = await manager.acquire("/p/a.txt");
    const twin = manager.adopt(await backend.open("/p/a.txt"));
    const slot = new EditorSlot(model, "t1", host);
    slot.dispatchLocal({ changes: { from: 3, insert: "d" }, userEvent: "input.type" });
    await frame();
    expect(twin.getMeta().dirty).toBe(true);
    slot.dispose();
    manager.stop();
  });

  it("releases a moved document without saving when the new window is its only owner", async () => {
    const { backend, manager } = setup({ "/p/run.py": "old\n" });
    const model = await manager.acquire("/p/run.py");
    const moved = new EditorSlot(model, "t1", host);
    try {
      moved.dispatchLocal({ changes: { from: 0, insert: "x" } });
      model.handoffRelease = true;
      moved.dispose();
      await settle();
      expect(backend.files.get("/p/run.py")).toBe("old\n");
      expect(manager.get("/p/run.py")).toBeUndefined();
    } finally {
      manager.stop();
    }
  });

  it.each(["a tab", "an attachment"])("saves edits when %s takes over before the deferred handoff", async (owner) => {
    const { backend, manager } = setup({ "/p/run.py": "old\n" });
    const model = await manager.acquire("/p/run.py");
    const moved = new EditorSlot(model, "t1", host);
    try {
      moved.dispatchLocal({ changes: { from: 0, insert: "x" } });
      model.handoffRelease = true;
      moved.dispose();
      const attachment = { applyExternal: vi.fn() };
      const tab = owner === "a tab" ? new EditorSlot(model, "t2", host) : null;
      if (!tab) model.attach(attachment);
      await settle();
      if (tab) tab.dispose();
      else model.detach(attachment);
      await settle();
      expect(backend.files.get("/p/run.py")).toBe("xold\n");
    } finally {
      manager.stop();
    }
  });

  it("keeps edits for Save All if a tab reopens and closes while handoff waits for an edit acknowledgement", async () => {
    const path = "/p/run.py";
    const { backend, manager } = setup({ [path]: "old\n" }, { files: { autoSave: false } });
    const model = await manager.acquire(path);
    const moved = new EditorSlot(model, "t1", host);
    const reply = deferred();
    const edit = backend.edit.bind(backend);
    vi.spyOn(backend, "edit").mockImplementationOnce(async (...args) => {
      const version = await edit(...args);
      await reply.promise;
      return version;
    });
    const idle = vi.spyOn(model.sync, "whenIdle");
    try {
      moved.dispatchLocal({ changes: { from: 0, insert: "x" } });
      model.handoffRelease = true;
      moved.dispose();
      await vi.waitFor(() => expect(idle).toHaveBeenCalled());
      const reopened = new EditorSlot(await manager.acquire(path), "t2", host);
      reopened.dispatchLocal({ changes: { from: 0, insert: "y" } });
      reopened.dispose();
      reply.resolve();
      await model.sync.whenIdle();
      await settle();
      expect(backend.files.get(path)).toBe("old\n");
      await manager.saveAll("explicit");
      expect(backend.files.get(path)).toBe("yxold\n");
    } finally {
      reply.resolve();
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("saves a split document when its last tab closes after the other tab moved to an editor window", async () => {
    const { backend, manager } = setup({ "/p/run.py": "old\n" });
    const model = await manager.acquire("/p/run.py");
    const moved = new EditorSlot(model, "t1", host);
    const kept = new EditorSlot(model, "t2", host);
    try {
      // The tab moved to an editor window: only its own release skips autosave.
      model.handoffRelease = true;
      moved.dispose();
      await settle();
      kept.dispatchLocal({ changes: { from: 0, insert: "x" } });
      kept.dispose();
      await settle();
      expect(backend.files.get("/p/run.py")).toBe("xold\n");
    } finally {
      manager.stop();
    }
  });
  it("keeps a split document's changes when its last tab closes after the other tab moved, with autosave off", async () => {
    const { backend, manager } = setup({ "/p/run.py": "old\n" }, { files: { autoSave: false } });
    const model = await manager.acquire("/p/run.py");
    const moved = new EditorSlot(model, "t1", host);
    const kept = new EditorSlot(model, "t2", host);
    try {
      model.handoffRelease = true;
      moved.dispose();
      await settle();
      kept.dispatchLocal({ changes: { from: 0, insert: "x" } });
      kept.dispose();
      await settle();
      expect(backend.files.get("/p/run.py")).toBe("old\n");
      expect(manager.get("/p/run.py")).toBe(model);
      expect(model.getMeta().dirty).toBe(true);
    } finally {
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });
});

describe("save cleanup", () => {
  it("keeps the caret line and untouched lines", () => {
    const state = EditorState.create({ doc: "a  \nb  \nc  " });
    const m = new ModifiedRanges();
    m.ranges = [
      [0, 3],
      [8, 11],
    ];
    const changes = saveCleanupChanges(state, m, { trim: true, finalNewline: true, protectLines: new Set([3]) });
    expect(changes).toEqual([
      { from: 1, to: 3 },
      { from: 11, to: 11, insert: "\n" },
    ]);
  });

  it("leaves a missing final line break alone unless it is asked for (#13634)", async () => {
    const { backend, manager } = setup({ "/p/a.yml": "a: 1\nb: 2" }, { files: {} });
    let slot: EditorSlot | undefined;
    try {
      const model = await manager.acquire("/p/a.yml");
      slot = new EditorSlot(model, "t1", host);
      slot.dispatchLocal({ changes: { from: 4, insert: "0" }, userEvent: "input.type" });
      await model.save("explicit");
      expect(backend.files.get("/p/a.yml")).toBe("a: 10\nb: 2");
    } finally {
      slot?.dispose();
      manager.stop();
    }
  });

  it("undoes the added final line break together with the edit before it (#14221)", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "a\nb\n" });
    const parent = document.createElement("div");
    let slot: EditorSlot | undefined;
    try {
      const model = await manager.acquire("/p/a.txt");
      slot = new EditorSlot(model, "t1", host);
      const view = slot.mount(parent);
      view.dispatch({ changes: { from: 4, insert: "ENDPROBE" }, selection: { anchor: 12 }, userEvent: "input.type" });
      await model.save("explicit");
      expect(view.state.doc.toString()).toBe("a\nb\nENDPROBE\n");
      expect(backend.files.get("/p/a.txt")).toBe("a\nb\nENDPROBE\n");

      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\n");
      await model.save("auto");
      expect(view.state.doc.toString()).toBe("a\nb\n");
      expect(backend.files.get("/p/a.txt")).toBe("a\nb\n");

      expect(redo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\nENDPROBE\n");
    } finally {
      slot?.dispose();
      manager.stop();
    }
  });

  it("keeps the original end of a file without a final line break when a saved edit is undone (#15223)", async () => {
    const path = "/p/a.txt";
    const { backend, manager } = setup({ [path]: "a\nb" });
    const parent = document.createElement("div");
    let slot: EditorSlot | undefined;
    const saved: string[] = [];
    const off = onEditorEvent((e) => {
      if (e.type === "docSaved" && e.path === path) saved.push(e.path);
    });
    try {
      const model = await manager.acquire(path);
      slot = new EditorSlot(model, "t1", host);
      const view = slot.mount(parent);
      view.dispatch({ changes: { from: 3, insert: "X" }, selection: { anchor: 4 }, userEvent: "input.type" });
      await model.save("explicit");
      expect(backend.files.get(path)).toBe("a\nbX\n");

      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb");
      await model.save("auto");
      expect(backend.files.get(path)).toBe("a\nb");
      expect(model.getMeta().dirty).toBe(false);
      expect(useDocMeta.getState()[path]?.dirty).toBe(false);
      // The VCS store refreshes the saved path from this event.
      expect(saved).toEqual([path, path]);
    } finally {
      off();
      slot?.dispose();
      manager.stop();
    }
  });

  it("does not strip trailing spaces again after undoing the saved edit that touched them (#15223)", async () => {
    const { backend, manager } = setup({ "/p/a.txt": "a   \nb\n" });
    const parent = document.createElement("div");
    let slot: EditorSlot | undefined;
    try {
      const model = await manager.acquire("/p/a.txt");
      slot = new EditorSlot(model, "t1", host);
      const view = slot.mount(parent);
      view.dispatch({ changes: { from: 1, insert: "x" }, selection: { anchor: 6 }, userEvent: "input.type" });
      await model.save("explicit");
      expect(backend.files.get("/p/a.txt")).toBe("ax\nb\n");

      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a   \nb\n");
      // Caret off line 1, so its trailing spaces are not protected from trimming.
      view.dispatch({ selection: { anchor: 6 } });
      await model.save("auto");
      expect(backend.files.get("/p/a.txt")).toBe("a   \nb\n");
      expect(model.getMeta().dirty).toBe(false);
    } finally {
      slot?.dispose();
      manager.stop();
    }
  });

  it("undoes stripped trailing spaces together with the edit before them (#14221)", async () => {
    const { manager } = setup({ "/p/a.txt": "a\nb\n" });
    const parent = document.createElement("div");
    let slot: EditorSlot | undefined;
    try {
      const model = await manager.acquire("/p/a.txt");
      slot = new EditorSlot(model, "t1", host);
      const view = slot.mount(parent);
      view.dispatch({
        changes: { from: 4, insert: "foo   \nbar" },
        selection: { anchor: 14 },
        userEvent: "input.type",
      });
      await model.save("explicit");
      expect(view.state.doc.toString()).toBe("a\nb\nfoo\nbar\n");

      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\n");

      expect(redo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\nfoo\nbar\n");
    } finally {
      slot?.dispose();
      manager.stop();
    }
  });

  it("keeps save cleanup undoable on its own when no edit precedes it (#14221)", async () => {
    const { manager } = setup(
      { "/p/a.txt": "a   \nb\n" },
      { editor: { general: { stripTrailingScope: "all", keepTrailingOnCaretLine: true } } },
    );
    const parent = document.createElement("div");
    let slot: EditorSlot | undefined;
    try {
      const model = await manager.acquire("/p/a.txt");
      slot = new EditorSlot(model, "t1", host);
      const view = slot.mount(parent);
      // Edit line 1 while keeping the caret on line 1 so trailing spaces stay protected on the first save.
      view.dispatch({ changes: { from: 1, insert: "x" }, selection: { anchor: 2 }, userEvent: "input.type" });
      await model.save("explicit");
      expect(view.state.doc.toString()).toBe("ax   \nb\n");

      // Move caret off line 1 and undo: no edit remains in done, and the buffer differs from disk.
      view.dispatch({ selection: { anchor: 6 } });
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a   \nb\n");
      expect(redoDepth(view.state)).toBe(1);

      // Saving strips line 1's trailing spaces as its own undoable step and clears Redo.
      view.dispatch({ selection: { anchor: 5 } });
      await model.save("explicit");
      expect(view.state.doc.toString()).toBe("a\nb\n");
      expect(redoDepth(view.state)).toBe(0);

      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a   \nb\n");

      expect(redo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\n");
    } finally {
      slot?.dispose();
      manager.stop();
    }
  });

  it("keeps a later edit separate from the linked save cleanup step (#14221)", async () => {
    const { manager } = setup({ "/p/a.txt": "a\nb\n" });
    const parent = document.createElement("div");
    let slot: EditorSlot | undefined;
    try {
      const model = await manager.acquire("/p/a.txt");
      slot = new EditorSlot(model, "t1", host);
      const view = slot.mount(parent);
      view.dispatch({ changes: { from: 4, insert: "ENDPROBE" }, selection: { anchor: 12 }, userEvent: "input.type" });
      await model.save("explicit");
      expect(view.state.doc.toString()).toBe("a\nb\nENDPROBE\n");

      view.dispatch({ changes: { from: 13, insert: "NEXT" }, selection: { anchor: 17 }, userEvent: "input.type" });
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\nENDPROBE\n");
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\n");

      expect(redo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\nENDPROBE\n");
      expect(redo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\nENDPROBE\nNEXT");
    } finally {
      slot?.dispose();
      manager.stop();
    }
  });

  it("preserves per-pane undo history and input.save delivery when saving from another pane (#14221)", async () => {
    const { manager } = setup({ "/p/a.txt": "a\nb\n" });
    const parentA = document.createElement("div");
    const parentB = document.createElement("div");
    let slotA: EditorSlot | undefined;
    let slotB: EditorSlot | undefined;
    try {
      const model = await manager.acquire("/p/a.txt");
      slotA = new EditorSlot(model, "t1", host);
      slotB = new EditorSlot(model, "t2", host);
      const viewA = slotA.mount(parentA);
      const viewB = slotB.mount(parentB);
      let sawSaveEventInPaneB = false;
      slotB.listeners.add((update) => {
        if (update.transactions.some((tr) => tr.docChanged && tr.isUserEvent("input.save"))) sawSaveEventInPaneB = true;
      });

      viewA.dispatch({ changes: { from: 4, insert: "ENDPROBE" }, selection: { anchor: 12 }, userEvent: "input.type" });
      model.lastFocused = slotB;
      await model.save("explicit");
      expect(sawSaveEventInPaneB).toBe(true);
      expect(viewA.state.doc.toString()).toBe("a\nb\nENDPROBE\n");
      expect(viewB.state.doc.toString()).toBe("a\nb\nENDPROBE\n");

      expect(undo(viewB)).toBe(true);
      expect(viewB.state.doc.toString()).toBe("a\nb\nENDPROBE");
      expect(undo(viewA)).toBe(true);
      expect(viewA.state.doc.toString()).toBe("a\nb\n");
    } finally {
      slotA?.dispose();
      slotB?.dispose();
      manager.stop();
    }
  });

  it("keeps another pane's edit on its own line across linked Undo and Redo (#14221)", async () => {
    const { manager } = setup({ "/p/a.txt": "a\nb\n" });
    const parentA = document.createElement("div");
    const parentB = document.createElement("div");
    let slotA: EditorSlot | undefined;
    let slotB: EditorSlot | undefined;
    try {
      const model = await manager.acquire("/p/a.txt");
      slotA = new EditorSlot(model, "t1", host);
      slotB = new EditorSlot(model, "t2", host);
      const viewA = slotA.mount(parentA);
      const viewB = slotB.mount(parentB);

      viewA.dispatch({ changes: { from: 4, insert: "ENDPROBE" }, selection: { anchor: 12 }, userEvent: "input.type" });
      model.lastFocused = slotA;
      await model.save("explicit");
      expect(viewA.state.doc.toString()).toBe("a\nb\nENDPROBE\n");

      // Pane B edits on line 4 after the added line break: Undo + Redo in Pane A restores both lines cleanly.
      viewB.dispatch({ changes: { from: 13, insert: "SECOND" }, selection: { anchor: 19 }, userEvent: "input.type" });
      expect(undo(viewA)).toBe(true);
      expect(viewA.state.doc.toString()).toBe("a\nb\nSECOND");
      expect(redo(viewA)).toBe(true);
      expect(viewA.state.doc.toString()).toBe("a\nb\nENDPROBE\nSECOND");

      // Pane A undoes again, then Pane B types on the line before the saved newline.
      expect(undo(viewA)).toBe(true);
      expect(viewA.state.doc.toString()).toBe("a\nb\nSECOND");
      viewB.dispatch({ changes: { from: 4, insert: "SAME" }, selection: { anchor: 8 }, userEvent: "input.type" });
      expect(redo(viewA)).toBe(true);
      expect(viewA.state.doc.toString()).toBe("a\nb\nSAMEENDPROBE\nSECOND");
    } finally {
      slotA?.dispose();
      slotB?.dispose();
      manager.stop();
    }
  });

  it("chains consecutive linked save cleanups into one Undo and Redo step (#14221)", async () => {
    const { manager } = setup(
      { "/p/a.txt": "a\nb\n" },
      { editor: { general: { stripTrailingScope: "all", keepTrailingOnCaretLine: true } } },
    );
    const parent = document.createElement("div");
    let slot: EditorSlot | undefined;
    try {
      const model = await manager.acquire("/p/a.txt");
      slot = new EditorSlot(model, "t1", host);
      const view = slot.mount(parent);
      // Caret stays on line 3, so the first save appends the final newline but keeps trailing spaces.
      view.dispatch({ changes: { from: 4, insert: "foo   " }, selection: { anchor: 10 }, userEvent: "input.type" });
      await model.save("explicit");
      expect(view.state.doc.toString()).toBe("a\nb\nfoo   \n");

      // Move caret to line 1 and save again with `stripTrailingScope: "all"` so a second cleanup strips line 3.
      view.dispatch({ selection: { anchor: 0 } });
      model.setMeta({ dirty: true });
      await model.save("explicit");
      expect(view.state.doc.toString()).toBe("a\nb\nfoo\n");

      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\n");

      expect(redo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe("a\nb\nfoo\n");
    } finally {
      slot?.dispose();
      manager.stop();
    }
  });
});

describe("DocumentManager.acquire", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each([".txt", ".ts"])("keeps another window's edit made while a %s document is opening", async (ext) => {
    const path = `/p/a${ext}`;
    const { backend, manager } = setup({ [path]: "abc" }, { files: { autoSave: false } });
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementationOnce(async (p) => {
      const info = await open(p);
      // Typed in another window after this window's doc_open answered, before its model exists.
      backend.patch(info.id, [{ from: 3, to: 3, insert: "X" }]);
      return info;
    });
    try {
      const model = await manager.acquire(path);
      expect(model.sync.localText.toString()).toBe("abcX");
      expect(model.getMeta().dirty).toBe(true);
    } finally {
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("applies edits made while the language loads in order, once each", async () => {
    const path = "/p/a.ts";
    const { backend, manager } = setup({ [path]: "abc" }, { files: { autoSave: false } });
    const open = backend.open.bind(backend);
    let doc: DocId | undefined;
    vi.spyOn(backend, "open").mockImplementationOnce(async (p) => {
      const pre = await open(p);
      // Already in the text doc_open returns: must not be applied twice.
      backend.patch(pre.id, [{ from: 0, to: 0, insert: "<" }]);
      doc = pre.id;
      return backend.snapshot(pre.id);
    });
    const load = DocModel.prototype.loadLanguage;
    vi.spyOn(DocModel.prototype, "loadLanguage").mockImplementationOnce(async function (this: DocModel) {
      backend.patch(doc!, [{ from: 4, to: 4, insert: "1" }]);
      backend.patch(doc!, [{ from: 5, to: 5, insert: "2" }]);
      return load.call(this);
    });
    try {
      const model = await manager.acquire(path);
      expect(model.sync.localText.toString()).toBe("<abc12");
      expect(model.sync.serverVersion).toBe((await backend.snapshot(model.doc)).version);
      expect(model.getMeta().dirty).toBe(true);
    } finally {
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("gives concurrent first opens of one file the edit made while opening", async () => {
    const path = "/p/a.txt";
    const { backend, manager } = setup({ [path]: "abc" }, { files: { autoSave: false } });
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementationOnce(async (p) => {
      const info = await open(p);
      backend.patch(info.id, [{ from: 3, to: 3, insert: "X" }]);
      return info;
    });
    try {
      const [a, b] = await Promise.all([manager.acquire(path), manager.acquire(path)]);
      expect(a).toBe(b);
      expect(a.sync.localText.toString()).toBe("abcX");
    } finally {
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("keeps the edit for a second path spelling of a document another tab already shows", async () => {
    const path = "/p/a.txt";
    const alias = "/p/link/a.txt";
    const { backend, manager } = setup({ [path]: "abc" }, { files: { autoSave: false } });
    try {
      const first = await manager.acquire(path);
      // The backend resolves a symlinked spelling to the document it already has.
      vi.spyOn(backend, "open").mockImplementationOnce(async () => {
        const info = await backend.snapshot(first.doc);
        backend.patch(info.id, [{ from: 3, to: 3, insert: "X" }]);
        return info;
      });
      const second = await manager.acquire(alias);
      expect(first.sync.localText.toString()).toBe("abcX");
      expect(second.sync.localText.toString()).toBe("abcX");
    } finally {
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("does not replay a dirty state older than the opened text", async () => {
    const path = "/p/a.txt";
    const { backend, manager } = setup({ [path]: "abc" }, { files: { autoSave: false } });
    const held: DocDirtyEvent[] = [];
    let hold = false;
    let replay: (e: DocDirtyEvent) => void = () => {};
    const onDirty = backend.onDirty.bind(backend);
    vi.spyOn(backend, "onDirty").mockImplementation((h) => {
      replay = h;
      return onDirty((e) => {
        if (hold) held.push(e);
        else h(e);
      });
    });
    manager.stop();
    manager.start();
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementationOnce(async (p) => {
      const first = await open(p);
      hold = true;
      // Edited and undone elsewhere before this window's doc_open read the text (version 2, clean).
      await backend.edit(first.id, 0, [{ from: 3, to: 3, insert: "X" }]);
      await backend.edit(first.id, 1, [{ from: 3, to: 4, insert: "" }]);
      const info = await backend.snapshot(first.id);
      // Only the version 1 dirty event reaches this window before its model exists.
      replay(held[0]!);
      return info;
    });
    try {
      const model = await manager.acquire(path);
      expect(held.map((e) => [e.version, e.dirty])).toEqual([
        [1, true],
        [2, false],
      ]);
      expect(model.sync.serverVersion).toBe(2);
      expect(model.getMeta().dirty).toBe(false);
    } finally {
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });
});

describe("dynamic large-file transitions", () => {
  it("disables language, heavy decorations and contributions when a paste crosses maxCodeInsightFileSizeMb and restores on shrink", async () => {
    const path = "/p/console.sql";
    const { backend, manager, frame } = setup({ [path]: "SELECT 1;" }, { editor: { maxCodeInsightFileSizeMb: 1 } });
    const folding = vi.spyOn(backend, "folding");
    const slot = new EditorSlot(await manager.acquire(path), "t1", host);
    const model = slot.model;
    const view = slot.mount(document.body);
    try {
      await model.loadLanguage();
      await frame();
      expect(model.ctx().large).toBeUndefined();
      expect(model.getMeta().banner).toBeNull();
      expect(model.language).not.toBeNull();
      expect(view.state.facet(languageFacet)).not.toBeNull();
      folding.mockClear();

      const big = "x".repeat(1024 * 1024 + 64);
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: big },
        userEvent: "input.paste",
      });
      await frame();
      expect(model.ctx().large).toBe(true);
      expect(model.getMeta().banner).toBe("codeInsightDisabled");
      expect(model.language).toBeNull();
      expect(view.state.facet(languageFacet)).toBeNull();
      expect(folding).not.toHaveBeenCalled();

      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "SELECT 2;" },
        userEvent: "undo",
      });
      await model.loadLanguage();
      await frame();
      expect(model.ctx().large).toBeUndefined();
      expect(model.getMeta().banner).toBeNull();
      expect(model.language).not.toBeNull();
      expect(view.state.facet(languageFacet)).not.toBeNull();
    } finally {
      slot.dispose();
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("enforces maxCodeInsightFileSizeMb on open without info.large and restores on shrink", async () => {
    const path = "/p/persisted-console.sql";
    const big = "x".repeat(1024 * 1024 + 64);
    const { backend, manager, frame } = setup({ [path]: big }, { editor: { maxCodeInsightFileSizeMb: 1 } });
    const folding = vi.spyOn(backend, "folding");
    const slot = new EditorSlot(await manager.acquire(path), "t1", host);
    const model = slot.model;
    const view = slot.mount(document.body);
    try {
      await model.loadLanguage();
      await frame();
      expect(model.ctx().large).toBe(true);
      expect(model.getMeta().banner).toBe("codeInsightDisabled");
      expect(model.language).toBeNull();
      expect(view.state.facet(languageFacet)).toBeNull();
      expect(folding).not.toHaveBeenCalled();

      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: "SELECT 1;" },
        userEvent: "delete",
      });
      await model.loadLanguage();
      await frame();
      expect(model.ctx().large).toBeUndefined();
      expect(model.getMeta().banner).toBeNull();
      expect(model.language).not.toBeNull();
      expect(view.state.facet(languageFacet)).not.toBeNull();
    } finally {
      slot.dispose();
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("ignores a late loadLanguage completion once the buffer turns large", async () => {
    const path = "/p/delayed.erl";
    const desc = findLanguageDescription("Erlang", path)!;
    expect(desc).not.toBeNull();
    const pending = deferred();
    const origLoad = desc.load.bind(desc);
    const loadSpy = vi.spyOn(desc, "load").mockImplementation(async () => {
      await pending.promise;
      return origLoad();
    });
    const { backend, manager, frame } = setup(
      { [path]: "main(_) -> ok." },
      { editor: { maxCodeInsightFileSizeMb: 1 } },
    );
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementation(async (file) => ({ ...(await open(file)), uiMode: "Erlang" }));
    vi.spyOn(DocModel.prototype, "loadLanguage").mockResolvedValueOnce();
    const slot = new EditorSlot(await manager.acquire(path), "t1", host);
    const model = slot.model;
    const view = slot.mount(document.body);
    try {
      expect(model.desc).toBe(desc);
      expect(model.language).toBeNull();
      const loading = model.loadLanguage();
      const big = "x".repeat(1024 * 1024 + 64);
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: big },
        userEvent: "input.paste",
      });
      pending.resolve();
      await loading;
      await frame();
      expect(model.ctx().large).toBe(true);
      expect(model.language).toBeNull();
      expect(view.state.facet(languageFacet)).toBeNull();
    } finally {
      pending.resolve();
      loadSpy.mockRestore();
      slot.dispose();
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("reconciles resume against an offline shrink instead of reinstating the large banner", async () => {
    const path = "/p/offline-shrink.sql";
    const big = "x".repeat(1024 * 1024 + 64);
    const { backend, manager, frame } = setup({ [path]: big }, { editor: { maxCodeInsightFileSizeMb: 1 } });
    const open = backend.open.bind(backend);
    vi.spyOn(backend, "open").mockImplementation(async (file) => ({ ...(await open(file)), large: true }));
    const slot = new EditorSlot(await manager.acquire(path), "t1", host);
    const model = slot.model;
    try {
      expect(model.ctx().large).toBe(true);
      expect(model.getMeta().banner).toBe("codeInsightDisabled");
      model.sync.pause();
      slot.dispatchLocal({ changes: { from: 0, to: slot.currentState().doc.length, insert: "SELECT 1;" } });
      await frame();
      expect(model.ctx().large).toBeUndefined();
      expect(model.getMeta().banner).toBeNull();

      await backend.close(model.doc);
      await manager.resumeDocuments(new AbortController().signal);
      await frame();
      expect(slot.currentState().doc.toString()).toBe("SELECT 1;");
      expect(model.ctx().large).toBeUndefined();
      expect(model.getMeta().banner).toBeNull();
      expect(model.language).not.toBeNull();
    } finally {
      slot.dispose();
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });

  it("toggles large at the exact UTF-8 byte limit for multi-byte text", async () => {
    const path = "/p/multibyte.txt";
    const limit = 1024 * 1024;
    const base = "é".repeat(500_000); // 1,000,000 UTF-8 bytes: inside the byte-scan band (limit / 3, limit]
    const { manager, frame } = setup({ [path]: base }, { editor: { maxCodeInsightFileSizeMb: 1 } });
    const slot = new EditorSlot(await manager.acquire(path), "t1", host);
    const model = slot.model;
    const view = slot.mount(document.body);
    try {
      await frame();
      expect(model.sync.utf8Bytes).toBe(utf8Length(base));
      expect(model.sync.utf8Bytes).toBeLessThanOrEqual(limit);
      expect(model.ctx().large).toBeUndefined();

      const room = limit - utf8Length(base);
      view.dispatch({
        changes: { from: view.state.doc.length, insert: "é".repeat(room / 2) },
        userEvent: "input.type",
      });
      await frame();
      expect(model.sync.utf8Bytes).toBe(limit);
      expect(model.ctx().large).toBeUndefined();
      expect(model.getMeta().banner).toBeNull();

      view.dispatch({
        changes: { from: view.state.doc.length, insert: "é" },
        userEvent: "input.paste",
      });
      await frame();
      expect(model.sync.utf8Bytes).toBe(limit + 2);
      expect(model.ctx().large).toBe(true);
      expect(model.getMeta().banner).toBe("codeInsightDisabled");

      view.dispatch({
        changes: { from: view.state.doc.length - 1, to: view.state.doc.length },
        userEvent: "delete",
      });
      await frame();
      expect(model.sync.utf8Bytes).toBe(limit);
      expect(model.ctx().large).toBeUndefined();
      expect(model.getMeta().banner).toBeNull();
    } finally {
      slot.dispose();
      manager.releaseProjectDocuments();
      manager.stop();
    }
  });
});

describe("IME preedit outside the document model", () => {
  it("keeps a real edit made during a Normal-mode composition", async () => {
    const { backend, manager, frame } = setup({ "/p/a.txt": "abcdef" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    try {
      const view = slot.mount(parent);
      // A Normal-mode composition's preedit: in the view, not the model.
      view.dispatch({
        changes: { from: 3, insert: "ni" },
        userEvent: "input.type.compose",
        annotations: [transientChange.of(true)],
      });
      expect(view.state.doc.toString()).toBe("abcnidef");
      expect(model.sync.localText.toString()).toBe("abcdef");

      // An edit arriving while the preedit is there must reach the model in model coordinates.
      view.dispatch({ changes: { from: 5, insert: "X" }, userEvent: "input.type" });
      expect(model.sync.localText.toString()).toBe("abcXdef");
      expect(view.state.doc.toString()).toBe("abcniXdef");

      // Removing the preedit leaves view and model equal.
      view.dispatch({
        changes: { from: 3, to: 5, insert: "" },
        userEvent: "input.type.compose",
        annotations: [transientChange.of(true)],
      });
      expect(view.state.doc.toString()).toBe("abcXdef");
      expect(model.sync.localText.toString()).toBe("abcXdef");
      await frame();
      expect(await backend.snapshot(model.doc)).toMatchObject({ text: "abcXdef" });
    } finally {
      slot.dispose();
      parent.remove();
      manager.stop();
    }
  });

  it("mirrors a model change into a view that holds a preedit", async () => {
    const { manager } = setup({ "/p/a.txt": "abcdef" });
    const model = await manager.acquire("/p/a.txt");
    const slot = new EditorSlot(model, "t1", host);
    const other = new EditorSlot(model, "t2", host);
    const parent = document.createElement("div");
    document.body.appendChild(parent);
    try {
      const view = slot.mount(parent);
      view.dispatch({
        changes: { from: 3, insert: "ni" },
        userEvent: "input.type.compose",
        annotations: [transientChange.of(true)],
      });
      other.dispatchLocal({ changes: { from: 0, insert: "Y" }, userEvent: "input.type" });
      expect(view.state.doc.toString()).toBe("Yabcnidef");
      expect(model.sync.localText.toString()).toBe("Yabcdef");
    } finally {
      other.dispose();
      slot.dispose();
      parent.remove();
      manager.stop();
    }
  });
});
