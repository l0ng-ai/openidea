import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { javascript } from "@codemirror/lang-javascript";
import { syntaxHighlighting } from "@codemirror/language";
import { Prec, EditorState } from "@codemirror/state";
import { EditorView, Decoration } from "@codemirror/view";
import { _addEditor, _removeEditor, documentSynced, type TextEditorHandle } from "@/editor/api";
import { openideaHighlightStyle } from "@/editor/core/cm/highlight";
import { renderLineContent, previewHighlights } from "@/editor/core/cm/renderLineContent";
import { lspDoc } from "@/editor/lsp/lsp";
import { completedSyntaxState } from "@/test/syntax";
import {
  SYNTAX_TOKEN_CLASS,
  syntaxDecorationExtensions,
  syntaxDecorationSet,
  syntaxDecorationSpans,
  syntaxDecorationsRefresh,
  PLUGIN_FOREGROUND_CLASS,
  foregroundStyle,
  syntaxTokenTheme,
  syntaxDecorationPluginsChanged,
  type SyntaxDecorationQuery,
  type SyntaxDecorationBatch,
  type SyntaxDecorationMark,
} from "../syntaxDecorations";
import { syntaxSnapshot } from "../syntaxSnapshot";
import { usePlugins } from "../store";

const ctx = { doc: 1, path: "/p/a.js", language: "javascript", uiMode: null, readOnly: false };
const views: EditorView[] = [];

afterEach(() => {
  vi.useRealTimers();
  for (const view of views) view.destroy();
  views.length = 0;
  document.body.replaceChildren();
});

function parsed(doc: string) {
  return completedSyntaxState(EditorState.create({ doc, extensions: [javascript()] }));
}

function mark(token: string, from = 0, to = 5, plugin = "test.syntax"): SyntaxDecorationMark {
  return { plugin, token, foreground: null, range: { start: { line: 0, col: from }, end: { line: 0, col: to } } };
}

function colored(dark: string, light: string, from = 0, to = 5): SyntaxDecorationMark {
  return { ...mark("", from, to), foreground: { dark, light } };
}

describe("syntax snapshot", () => {
  it("includes ancestors that start before the requested range", () => {
    const doc = "function hello() {\n  return 1;\n}\n";
    const state = parsed(doc);
    const line = state.doc.line(2);
    const nodes = syntaxSnapshot(state, [{ from: line.from, to: line.to }]);
    expect(nodes.some((node) => node.range.start.line === 0)).toBe(true);
    expect(nodes.some((node) => node.parent === 0)).toBe(true);
    const inner = nodes.find((node) => node.range.start.line === 1);
    expect(inner?.parent).not.toBeNull();
    const parent = nodes[inner!.parent!];
    expect(parent).toBeTruthy();
    expect(parent!.range.start.line).toBeLessThanOrEqual(inner!.range.start.line);
  });

  it("covers every requested range and keeps parent indexes inside the list", () => {
    const doc = "const a = 1;\nconst b = 2;\n";
    const state = parsed(doc);
    const first = state.doc.line(1);
    const second = state.doc.line(2);
    const nodes = syntaxSnapshot(state, [
      { from: first.from, to: first.to },
      { from: second.from, to: second.to },
    ]);
    expect(nodes.some((node) => node.name.length > 0 && node.range.start.line === 0)).toBe(true);
    expect(nodes.some((node) => node.range.start.line === 1 || node.range.end.line >= 1)).toBe(true);
    for (const node of nodes) if (node.parent != null) expect(nodes[node.parent]).toBeTruthy();
    const variables = nodes.filter((node) => node.name === "VariableDefinition");
    expect(variables).toHaveLength(2);
    expect(variables.map(({ parent }) => nodes[parent!]?.name)).toEqual(["VariableDeclaration", "VariableDeclaration"]);
    expect(nodes.filter((node) => node.name === "Script")).toHaveLength(1);
  });

  it("counts UTF-16 columns", () => {
    const doc = "a😀b";
    const state = parsed(doc);
    const nodes = syntaxSnapshot(state, [{ from: 0, to: doc.length }]);
    expect(nodes.some((node) => node.range.end.col === 4)).toBe(true);
  });

  it("returns nothing for an empty document or an empty range", () => {
    const empty = EditorState.create({ doc: "" });
    expect(syntaxSnapshot(empty, [{ from: 0, to: 0 }])).toEqual([]);
    const state = parsed("const a = 1;\n");
    expect(syntaxSnapshot(state, [{ from: 2, to: 2 }])).toEqual([]);
  });

  it("does not invent nodes where the editor has no syntax tree", () => {
    const state = EditorState.create({ doc: "function a() { return 1 }" });
    expect(syntaxSnapshot(state, [{ from: 0, to: 8 }])).toEqual([]);
  });

  it("stops at the node limit and stays inside the requested window", () => {
    const doc = "let a = 1;\n".repeat(400);
    const state = parsed(doc);
    const limited = syntaxSnapshot(state, [{ from: 0, to: 10 }], 3);
    expect(limited.length).toBeLessThanOrEqual(3);
    for (const [index, node] of limited.entries()) {
      expect(node.parent === null || (node.parent !== index && node.parent >= 0 && node.parent < limited.length)).toBe(
        true,
      );
      const seen = new Set<number>([index]);
      let parent = node.parent;
      while (parent != null) {
        expect(seen.has(parent)).toBe(false);
        seen.add(parent);
        parent = limited[parent]!.parent;
      }
    }
    const window = syntaxSnapshot(state, [{ from: 0, to: 10 }]);
    expect(window.length).toBeGreaterThan(0);
    expect(window.every((node) => node.range.start.line === 0)).toBe(true);
  });

  it("adds sticky header lines that sit outside the visible range", () => {
    const doc = "function hello() {\n  return 1;\n}\n";
    const state = parsed(doc);
    const inner = state.doc.line(2);
    const spans = syntaxDecorationSpans(state, [{ from: inner.from, to: inner.to }]);
    expect(spans.some((span) => span.from === 0)).toBe(true);
    expect(spans.some((span) => span.from === inner.from)).toBe(true);
  });

  it("keeps visible ranges and drops sticky headers once 32 ranges are full", () => {
    const doc = `function hello() {\n${"x ".repeat(40)}\n}\n`;
    const state = parsed(doc);
    const line = state.doc.line(2);
    const visible = Array.from({ length: 32 }, (_, i) => ({ from: line.from + i * 2, to: line.from + i * 2 + 1 }));
    const spans = syntaxDecorationSpans(state, visible);
    expect(spans).toHaveLength(32);
    expect(spans.some((span) => span.from === 0)).toBe(false);
    expect(spans.every((span) => span.from >= line.from)).toBe(true);
  });
});

describe("syntax decorations", () => {
  it("paints an allowlisted token inside the syntax span and ignores the rest", () => {
    const doc = EditorState.create({ doc: "const value = 1;\n", extensions: [javascript()] }).doc;
    const set = syntaxDecorationSet(doc, [
      mark("rainbow-3"),
      mark("red; color: expression(1)"),
      mark("rainbow-1", 0, 0),
      { ...mark("rainbow-1"), plugin: "" },
      { ...mark("rainbow-1", 6, 11), plugin: "other.plugin" },
    ]);
    let painted: string[] = [];
    set.between(0, doc.length, (_from, _to, deco) => {
      painted.push(deco.spec.class as string);
    });
    expect(painted).toEqual([SYNTAX_TOKEN_CLASS["rainbow-3"], SYNTAX_TOKEN_CLASS["rainbow-1"]]);
  });

  it("paints a mark's own colours and rejects anything else", () => {
    const doc = EditorState.create({ doc: "const value = 1;\n" }).doc;
    const set = syntaxDecorationSet(doc, [
      colored("#80cbc4", "#23766f"),
      colored("#80cbc4;color:red", "#23766f"),
      colored("80cbc4", "#23766f"),
      colored("var(--syn-rainbow-1)", "#23766f"),
      mark("cm-plugin-fg"),
    ]);
    const painted: { className: string; style: string }[] = [];
    set.between(0, doc.length, (_from, _to, deco) => {
      painted.push({ className: deco.spec.class as string, style: (deco.spec.attributes?.style as string) ?? "" });
    });
    expect(painted).toEqual([
      { className: PLUGIN_FOREGROUND_CLASS, style: "--plugin-fg-dark:#80cbc4;--plugin-fg-light:#23766f" },
    ]);
    expect(foregroundStyle({ dark: "#80cbc4cc", light: "#23766f" })).toBe(
      "--plugin-fg-dark:#80cbc4cc;--plugin-fg-light:#23766f",
    );
    expect(foregroundStyle(null)).toBeNull();
  });

  it("keeps both theme colours on the sticky line without changing typography", () => {
    const doc = "function hello() {\n  return 1;\n}\n";
    const set = syntaxDecorationSet(EditorState.create({ doc }).doc, [colored("#f0a6ca", "#a13c76", 0, 8)]);
    const state = completedSyntaxState(
      EditorState.create({
        doc,
        extensions: [javascript(), syntaxHighlighting(openideaHighlightStyle), previewHighlights.of(() => set)],
      }),
    );
    const target = document.createElement("div");
    renderLineContent(state, 1, target);
    const painted = target.querySelector(`.${PLUGIN_FOREGROUND_CLASS}`);
    expect(painted?.textContent).toBe("function");
    expect(painted?.getAttribute("style")).toBe("--plugin-fg-dark:#f0a6ca;--plugin-fg-light:#a13c76");
    expect(painted?.getAttribute("style") ?? "").not.toMatch(/font-weight|font-style|text-decoration/i);
  });

  it("uses only the existing rainbow variables and does not change typography", () => {
    const theme = syntaxTokenTheme();
    expect(Object.keys(theme)).toHaveLength(5);
    for (const [selector, style] of Object.entries(theme)) {
      expect(selector).toMatch(/^\.cm-plugin-token-rainbow-[1-5]$/);
      expect(style).toEqual({ color: `var(--syn-${selector.slice(".cm-plugin-token-".length)})` });
      expect(style).not.toHaveProperty("fontWeight");
      expect(style).not.toHaveProperty("fontStyle");
    }
  });

  it("nests the token inside the sticky line's syntax span", () => {
    const doc = "function hello() {\n  return 1;\n}\n";
    const set = syntaxDecorationSet(EditorState.create({ doc }).doc, [mark("rainbow-2", 0, 8)]);
    const state = completedSyntaxState(
      EditorState.create({
        doc,
        extensions: [javascript(), syntaxHighlighting(openideaHighlightStyle), previewHighlights.of(() => set)],
      }),
    );
    const target = document.createElement("div");
    renderLineContent(state, 1, target);
    const painted = target.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-2"]}`);
    expect(painted?.textContent).toBe("function");
    expect(painted?.parentElement).not.toBe(target);
    expect(painted?.getAttribute("style") ?? "").not.toMatch(/font-weight|font-style/i);
  });

  it("nests a later plugin inside an earlier one on the same range", () => {
    const doc = EditorState.create({ doc: "const value = 1;\n" }).doc;
    const set = syntaxDecorationSet(doc, [mark("rainbow-1", 0, 5, "a.plugin"), mark("rainbow-2", 0, 5, "b.plugin")]);
    const view = new EditorView({
      parent: document.body,
      doc,
      extensions: [Prec.highest(EditorView.decorations.of(set))],
    });
    views.push(view);
    const line = view.dom.querySelector(".cm-line");
    expect(
      line?.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-2"]} .${SYNTAX_TOKEN_CLASS["rainbow-1"]}`)?.textContent,
    ).toBe("const");
  });

  it("refreshes on edits, skips selection changes, rejects a stale answer and clears when disabled", async () => {
    vi.useFakeTimers();
    let enabled = true;
    let calls = 0;
    let staleOnce = true;
    const view = new EditorView({
      parent: document.body,
      doc: "const value = 1;\n",
      extensions: [
        javascript(),
        syntaxHighlighting(openideaHighlightStyle),
        lspDoc.of(ctx),
        syntaxDecorationExtensions({
          active: () => enabled,
          query: async (_doc, query) => {
            calls += 1;
            const stale = staleOnce;
            staleOnce = false;
            const batch: SyntaxDecorationBatch = {
              version: 4,
              epoch: query.epoch,
              stale,
              marks: stale ? [] : [mark("rainbow-1", 6, 11)],
            };
            return batch;
          },
        }),
      ],
    });
    views.push(view);
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toBeGreaterThanOrEqual(2);
    expect(view.dom.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-1"]}`)?.textContent).toBe("value");
    const token = view.dom.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-1"]}`)!;
    expect(token.parentElement).not.toBe(token.closest(".cm-line"));
    const afterPaint = calls;
    view.dispatch({ selection: { anchor: 3 } });
    await vi.advanceTimersByTimeAsync(80);
    expect(calls).toBe(afterPaint);
    view.dispatch({ changes: { from: 0, to: 0, insert: " " } });
    await vi.advanceTimersByTimeAsync(80);
    expect(calls).toBeGreaterThan(afterPaint);
    enabled = false;
    view.dispatch({ effects: syntaxDecorationsRefresh.of(null) });
    await vi.advanceTimersByTimeAsync(80);
    expect(view.dom.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-1"]}`)).toBeNull();
  });

  it("does not ask about a document the code insight limit already rejected", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const view = new EditorView({
      parent: document.body,
      doc: "const value = 1;\n",
      extensions: [
        lspDoc.of({ ...ctx, large: true }),
        syntaxDecorationExtensions({
          query: async () => {
            calls += 1;
            return { version: 1, epoch: 1, stale: false, marks: [mark("rainbow-1")] };
          },
        }),
      ],
    });
    views.push(view);
    await vi.advanceTimersByTimeAsync(80);
    expect(calls).toBe(0);
    expect(view.dom.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-1"]}`)).toBeNull();
  });

  it("asks about a document inside the code insight limit", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const view = new EditorView({
      parent: document.body,
      doc: "const value = 1;\n",
      extensions: [
        javascript(),
        lspDoc.of(ctx),
        syntaxDecorationExtensions({
          active: () => true,
          query: async (_doc, query) => {
            calls += 1;
            return { version: 1, epoch: query.epoch, stale: false, marks: [mark("rainbow-1")] };
          },
        }),
      ],
    });
    views.push(view);
    await vi.advanceTimersByTimeAsync(80);
    expect(calls).toBeGreaterThan(0);
    expect(view.dom.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-1"]}`)?.textContent).toBe("const");
  });

  it("has no fixed eight-million-character ceiling beside the code insight flag", () => {
    const editor = readFileSync("src/features/plugins/syntaxDecorations.ts", "utf8");
    const host = readFileSync("crates/ide-host/src/plugins/commands.rs", "utf8");
    expect(editor).not.toContain("8_000_000");
    expect(editor).not.toContain("HEAVY_LIMIT");
    expect(host).not.toContain("8_000_000");
  });

  it("orders a partial overlap by position, with the token inside a styled mark", () => {
    const doc = EditorState.create({ doc: "const value = 1;\n" }).doc;
    const token = syntaxDecorationSet(doc, [mark("rainbow-1", 0, 8, "a.plugin"), mark("rainbow-2", 4, 11, "b.plugin")]);
    const styled = Decoration.set([
      Decoration.mark({ attributes: { style: "color: red; font-weight: 700" } }).range(0, 11),
    ]);
    const view = new EditorView({
      parent: document.body,
      doc,
      extensions: [EditorView.decorations.of(styled), Prec.highest(EditorView.decorations.of(token))],
    });
    views.push(view);
    const line = view.dom.querySelector(".cm-line");
    const early = line?.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-1"]}`);
    const late = line?.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-2"]}`);
    expect(early).not.toBeNull();
    expect(late).not.toBeNull();
    const ownText = (el: Element | null | undefined) =>
      [...(el?.childNodes ?? [])]
        .flatMap((node) => (node.nodeType === Node.TEXT_NODE ? [node.textContent] : []))
        .join("");
    expect(ownText(early)).toBe("cons");
    expect(ownText(late)).toBe("lue");
    expect(line?.textContent).toContain("const value");
    expect(line?.querySelector("[style*='font-weight']")).not.toBeNull();
    expect(early?.getAttribute("style") ?? "").not.toMatch(/font-weight/i);
    expect(late?.getAttribute("style") ?? "").not.toMatch(/font-weight/i);
    const overlap = line?.querySelector(
      `.${SYNTAX_TOKEN_CLASS["rainbow-1"]} .${SYNTAX_TOKEN_CLASS["rainbow-2"]}, .${SYNTAX_TOKEN_CLASS["rainbow-2"]} .${SYNTAX_TOKEN_CLASS["rainbow-1"]}`,
    );
    expect(overlap?.textContent).toBe("t va");
  });
});

describe("syntax decoration lifecycle", () => {
  function deferred() {
    let resolve!: (batch: SyntaxDecorationBatch) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<SyntaxDecorationBatch>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function editor(
    query: (doc: number, query: SyntaxDecorationQuery, signal: AbortSignal) => Promise<SyntaxDecorationBatch>,
    synced: () => Promise<void> = () => Promise.resolve(),
  ) {
    const view = new EditorView({
      parent: document.body,
      doc: "const value = 1;\n",
      extensions: [
        javascript(),
        lspDoc.of(ctx),
        documentSynced.of(synced),
        syntaxDecorationExtensions({ active: () => true, query }),
      ],
    });
    views.push(view);
    return view;
  }

  it("drops a debounce that has not started when the editor is destroyed", async () => {
    vi.useFakeTimers();
    let calls = 0;
    const view = editor(async () => {
      calls += 1;
      return { version: 1, epoch: 1, stale: false, marks: [] };
    });
    expect(calls).toBe(0);
    views.splice(views.indexOf(view), 1);
    view.destroy();
    await vi.advanceTimersByTimeAsync(200);
    expect(calls).toBe(0);
  });

  it("ignores a successful provider answer that arrives after destroy", async () => {
    vi.useFakeTimers();
    let answer = deferred();
    let epoch = 0;
    let signal: AbortSignal | undefined;
    const view = editor((_doc, query, requestSignal) => {
      epoch = query.epoch;
      signal = requestSignal;
      answer = deferred();
      return answer.promise;
    });
    await vi.advanceTimersByTimeAsync(50);
    const pending = answer;
    views.splice(views.indexOf(view), 1);
    view.destroy();
    expect(signal?.aborted).toBe(true);
    pending.resolve({ version: 1, epoch, stale: false, marks: [mark("rainbow-1")] });
    await pending.promise;
  });

  it("coalesces typing, waits for synced edits and cancels superseded requests", async () => {
    vi.useFakeTimers();
    let sync!: () => void;
    const synced = new Promise<void>((resolve) => {
      sync = resolve;
    });
    const signals: AbortSignal[] = [];
    const pending = deferred();
    const view = editor(
      (_doc, _query, signal) => {
        signals.push(signal);
        return pending.promise;
      },
      () => synced,
    );
    const edit = () => view.dispatch({ changes: { from: 0, insert: " " } });
    for (let i = 0; i < 5; i++) {
      edit();
      await vi.advanceTimersByTimeAsync(25);
    }
    await vi.advanceTimersByTimeAsync(50);
    expect(signals).toHaveLength(0);
    sync();
    await vi.advanceTimersByTimeAsync(0);
    expect(signals).toHaveLength(1);
    edit();
    expect(signals[0]?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(50);
    expect(signals).toHaveLength(2);
  });

  it("ignores a rejected provider answer that arrives after destroy", async () => {
    vi.useFakeTimers();
    let answer = deferred();
    const view = editor(() => {
      answer = deferred();
      return answer.promise;
    });
    await vi.advanceTimersByTimeAsync(50);
    const pending = answer;
    views.splice(views.indexOf(view), 1);
    view.destroy();
    pending.reject(new Error("provider failed"));
    await expect(pending.promise).rejects.toThrow("provider failed");
  });
});

describe("syntax decoration plugin set", () => {
  const handles: TextEditorHandle[] = [];

  afterEach(() => {
    for (const handle of handles) _removeEditor(handle);
    handles.length = 0;
    usePlugins.setState({ plugins: [], ui: [], loaded: false });
  });

  async function paint(change: () => void) {
    vi.useFakeTimers();
    const pending: Array<(marks: SyntaxDecorationMark[]) => void> = [];
    const view = new EditorView({
      parent: document.body,
      doc: "const value = 1;\n",
      extensions: [
        javascript(),
        lspDoc.of(ctx),
        syntaxDecorationExtensions({
          active: () => true,
          query: (_doc, query) =>
            new Promise((resolve) => {
              pending.push((marks) => resolve({ version: 1, epoch: query.epoch, stale: false, marks }));
            }),
        }),
      ],
    });
    views.push(view);
    const handle: TextEditorHandle = { view, ctx };
    handles.push(handle);
    _addEditor(handle);
    await vi.advanceTimersByTimeAsync(50);
    expect(pending.length).toBeGreaterThan(0);
    const stale = pending.splice(0, pending.length);
    change();
    for (const resolve of stale) resolve([mark("rainbow-1", 0, 5, "a.plugin"), mark("rainbow-2", 0, 5, "b.plugin")]);
    await vi.advanceTimersByTimeAsync(80);
    expect(view.dom.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-1"]}`)).toBeNull();
    expect(pending.length).toBeGreaterThan(0);
    pending[pending.length - 1]!([mark("rainbow-2", 0, 5, "b.plugin")]);
    await vi.advanceTimersByTimeAsync(0);
    expect(view.dom.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-1"]}`)).toBeNull();
    expect(view.dom.querySelector(`.${SYNTAX_TOKEN_CLASS["rainbow-2"]}`)?.textContent).toBe("const");
  }

  it("does not apply an in-flight answer after a plugin is disabled", async () => {
    await paint(() => {
      usePlugins.setState({ plugins: [], ui: [] });
      syntaxDecorationPluginsChanged();
    });
  });

  it("does not apply an in-flight answer after a plugin is uninstalled", async () => {
    await paint(() => {
      usePlugins.setState({ plugins: [], ui: [], loaded: true });
      syntaxDecorationPluginsChanged();
    });
  });

  it("keeps another plugin's new answer after one provider is disabled", async () => {
    await paint(() => syntaxDecorationPluginsChanged());
  });
});
