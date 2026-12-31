import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { findLanguageDescription, loadSupport } from "../../core/cm/languages";
import type { SemanticTokens } from "@/platform/ipc";
import type { EditorDocContext } from "@/editor/api";
import { useProject } from "@/platform/project";
import { lspDoc } from "../lsp";
import "./python";
import { languageSemantics, rainbowIndex, semanticExtension, semanticHighlights } from "./index";

const server = vi.hoisted(() => ({ answers: [] as Array<SemanticTokens | null>, asked: 0 }));
vi.mock("../lsp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lsp")>()),
  // Answers each request with the next queued tokens; with none queued, never.
  lspRequest: () => {
    server.asked++;
    const tokens = server.answers.shift();
    return tokens !== undefined ? Promise.resolve(tokens) : new Promise<SemanticTokens>(() => {});
  },
}));
vi.mock("../availability", () => ({
  featureBackoff: () => ({ active: () => false, mark: () => {} }),
  onLspRefresh: () => () => {},
  onServerSettled: () => () => {},
}));

const initialSettings = useProject.getState().settings;
const views: EditorView[] = [];

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  vi.restoreAllMocks();
  vi.useRealTimers();
  server.answers = [];
  server.asked = 0;
  useProject.setState({ settings: initialSettings });
});

/** Classes of Python, long enough for the sliced settle pass, with a server-tokenised call. */
function pythonSource(classes: number): string {
  const out: string[] = [];
  for (let i = 0; i < classes; i++)
    out.push(
      `class Item${i}:`,
      "    def grow(self, by, unused):",
      "        total = by * RATE",
      "        return fetch(total)",
      "",
    );
  return out.join("\n");
}

/** Classes of Python whose method docstrings have a Google `Args:` section. */
function documentedPython(classes: number): string {
  const out: string[] = [];
  for (let i = 0; i < classes; i++)
    out.push(
      `class Item${i}:`,
      "    def grow(self, by, unused):",
      '        """Grow.',
      "",
      "        Args:",
      "            by: factor",
      '        """',
      "        total = by * RATE",
      "        return fetch(total)",
      "",
    );
  return out.join("\n");
}

/** Server tokens on every call, a distinct kind on the new function's call, and on the local. */
function tokensFor(text: string): SemanticTokens {
  const data: number[] = [];
  text.split("\n").forEach((line, l) => {
    for (const m of line.matchAll(/\b(fetch|added_fetch|total)\b/g)) {
      const type = m[0] === "added_fetch" ? 1 : m[0] === "total" ? 2 : 0;
      data.push(l, m.index!, m[0].length, type, 0);
    }
  });
  return { data, tokenTypes: ["function", "property", "variable"], tokenModifiers: [] };
}

async function openPython(doc: string, answers: Array<SemanticTokens | null>) {
  const support = await loadSupport(findLanguageDescription("Python", "demo.py")!);
  server.answers.push(...answers);
  vi.useFakeTimers();
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [support!, lspDoc.of({ doc: 95, language: "python" } as EditorDocContext), semanticExtension()],
    }),
  });
  views.push(view);
  ensureSyntaxTree(view.state, view.state.doc.length, 60_000);
  await vi.advanceTimersByTimeAsync(1_000);
  return view;
}

type Mark = [number, number, string];
function marks(view: EditorView, from = 0, to = view.state.doc.length): Mark[] {
  const out: Mark[] = [];
  semanticHighlights(view.state).between(from, to, (f, t, d) => {
    if (t >= from && f <= to) out.push([f, t, String(d.spec.class)]);
  });
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]));
}

describe("Python server colours after an edit", () => {
  it("applies the whole-file answer in the edited and visible windows and then everywhere", async () => {
    const source = pythonSource(500);
    const view = await openPython(source, [tokensFor(source)]);
    const doc = () => view.state.doc;
    const at = (n: number) => doc().line(n).from;
    const middle = at(1_250);
    view.dispatch({
      selection: { anchor: middle },
      effects: EditorView.scrollIntoView(middle, { y: "center" }),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(view.viewport.from).toBeGreaterThan(0);
    expect(view.viewport.to).toBeLessThan(doc().length);
    const oldBottom = source.lastIndexOf("fetch");
    expect(marks(view, oldBottom, oldBottom + 5).map((m) => m[2])).toContain("cm-sem-function");

    const added = "def added():\n    return added_fetch()\n\n";
    view.dispatch({ changes: { from: 0, insert: added } });
    const text = doc().toString();
    server.answers.push(tokensFor(text));
    await vi.advanceTimersByTimeAsync(1_000);

    // The new call in the edited lines gets the fresh answer's colour.
    const addedAt = text.indexOf("added_fetch");
    expect(marks(view, addedAt, addedAt + "added_fetch".length).map((m) => m[2])).toContain("cm-sem-property");
    // A mark far outside both windows survives, mapped through the insertion.
    const bottom = text.lastIndexOf("fetch");
    expect(bottom).toBe(oldBottom + added.length);
    expect(bottom).toBeGreaterThan(view.viewport.to);
    expect(marks(view, bottom, bottom + 5).map((m) => m[2])).toContain("cm-sem-function");
    // The whole result is what a fresh editor on the final text and answer shows.
    const fresh = await openPython(text, [tokensFor(text)]);
    expect(marks(view)).toEqual(marks(fresh));
  });

  it("shares repeated server marks in the edited window", async () => {
    const source = pythonSource(300);
    const view = await openPython(source, [tokensFor(source)]);
    const insert = "fetch() + fetch()\n";
    view.dispatch({ changes: { from: 0, insert } });
    server.answers.push(tokensFor(insert + source));
    await vi.advanceTimersByTimeAsync(1_000);

    const calls: unknown[] = [];
    semanticHighlights(view.state).between(0, insert.length, (_from, _to, mark) => {
      if (mark.spec.symbol === "fetch") calls.push(mark);
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toBe(calls[1]);
  });

  it("recolours lines off screen that the edit gave another meaning", async () => {
    const source = pythonSource(500);
    const view = await openPython(source, [tokensFor(source)]);
    const bottom = source.lastIndexOf("fetch");
    expect(bottom).toBeGreaterThan(view.viewport.to);
    // The edit turns `fetch` into something else for the server, everywhere.
    view.dispatch({ changes: { from: 0, to: 5, insert: "class" } });
    const text = view.state.doc.toString();
    const answer = tokensFor(text);
    answer.tokenTypes = ["property", "property", "variable"];
    server.answers.push(answer);
    await vi.advanceTimersByTimeAsync(1_000);
    const shown = marks(view, bottom, bottom + 5).map((m) => m[2]);
    expect(shown).toContain("cm-sem-property");
    expect(shown).not.toContain("cm-sem-function");
    const fresh = await openPython(text, [answer]);
    expect(marks(view)).toEqual(marks(fresh));
  });

  it("does not call the whole-file Python symbol builder again for the edited tree", async () => {
    const source = pythonSource(500);
    const view = await openPython(source, [tokensFor(source)]);
    const semantics = languageSemantics("python")!;
    const whole = vi.spyOn(semantics, "symbolKinds");
    const at = (n: number) => view.state.doc.line(n).from;
    const middle = at(1_250);
    view.dispatch({
      selection: { anchor: middle },
      effects: EditorView.scrollIntoView(middle, { y: "center" }),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    view.dispatch({ changes: { from: 0, insert: "def added():\n    return added_fetch()\n\n" } });
    server.answers.push(tokensFor(view.state.doc.toString()));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(whole).not.toHaveBeenCalled();
  });

  it("removes earlier server marks when a fresh answer has no tokens after an edit", async () => {
    const source = pythonSource(250);
    const view = await openPython(source, [tokensFor(source)]);
    const at = (n: number) => view.state.doc.line(n).from;
    const middle = at(625);
    view.dispatch({
      selection: { anchor: middle },
      effects: EditorView.scrollIntoView(middle, { y: "center" }),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(marks(view).filter((m) => m[2] === "cm-sem-function").length).toBeGreaterThan(0);
    view.dispatch({ changes: { from: 0, insert: "# edit\n" } });
    server.answers.push({ data: [], tokenTypes: [], tokenModifiers: [] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(marks(view).filter((m) => m[2] === "cm-sem-function")).toEqual([]);
    const fresh = await openPython(view.state.doc.toString(), [null]);
    expect(marks(view)).toEqual(marks(fresh));
  });

  it("keeps byRange servers on the range path after an edit", async () => {
    const byRange: SemanticTokens = {
      data: [],
      tokenTypes: ["property"],
      tokenModifiers: [],
      byRange: true,
    };
    const rangeAnswer: SemanticTokens = {
      data: [0, 0, 13, 0, 0],
      tokenTypes: ["property"],
      tokenModifiers: [],
      byRange: false,
    };
    const view = await openPython("nasProperties\nother", [byRange, rangeAnswer]);
    expect(marks(view, 0, 13).map((m) => m[2])).toContain("cm-sem-property");
    const asked = server.asked;
    view.dispatch({ changes: { from: view.state.doc.length, insert: "\nmore" } });
    server.answers.push(byRange, rangeAnswer);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(server.asked).toBeGreaterThan(asked + 1);
    expect(marks(view, 0, 13).map((m) => m[2])).toContain("cm-sem-property");
  });

  it("keeps rainbow and docstring settings while editing, and re-decorates on a change", async () => {
    useProject.setState({ settings: { editor: { semanticHighlighting: true, docstringFormat: "google" } } as never });
    const source = documentedPython(250);
    const view = await openPython(source, [tokensFor(source)]);
    const doc = () => view.state.doc;
    const at = (n: number) => doc().line(n).from;
    const middle = at(1_250);
    view.dispatch({
      selection: { anchor: middle },
      effects: EditorView.scrollIntoView(middle, { y: "center" }),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const rainbow = `cm-sem-rainbow-${rainbowIndex("total")}`;
    expect(marks(view).some((m) => m[2].includes(rainbow))).toBe(true);
    expect(marks(view).some((m) => m[2] === "cm-sem-python-docstring-tag")).toBe(true);

    view.dispatch({ changes: { from: 0, insert: "def added():\n    return added_fetch()\n\n" } });
    const text = doc().toString();
    server.answers.push(tokensFor(text));
    await vi.advanceTimersByTimeAsync(1_000);
    const fresh = await openPython(text, [tokensFor(text)]);
    expect(marks(view)).toEqual(marks(fresh));

    // Settings arrive as a compartment reconfiguration: the cached answer re-decorates the whole file.
    useProject.setState({ settings: { editor: { semanticHighlighting: false, docstringFormat: "plain" } } as never });
    const asked = server.asked;
    view.dispatch({ selection: { anchor: 0 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(server.asked).toBe(asked);
    expect(marks(view).some((m) => m[2].includes("cm-sem-rainbow-"))).toBe(false);
    expect(marks(view).some((m) => m[2] === "cm-sem-python-docstring-tag")).toBe(false);
    const freshPlain = await openPython(text, [tokensFor(text)]);
    expect(marks(view)).toEqual(marks(freshPlain));
  });
});
