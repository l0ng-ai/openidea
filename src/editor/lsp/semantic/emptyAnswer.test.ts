import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { findLanguageDescription, loadSupport } from "../../core/cm/languages";
import { highlightingLevelField, setHighlightingLevel } from "../../core/cm/localAppearance";
import type { SemanticTokens } from "@/platform/ipc";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../lsp";
import "./javascript";
import "./python";
import { languageSemantics, semanticExtension, semanticHighlights } from "./index";

/** What the server answers: null, as when no server colours the file, unless a test sets tokens. */
const server = vi.hoisted(() => ({ tokens: null as SemanticTokens | null, asked: 0 }));
vi.mock("../lsp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lsp")>()),
  lspRequest: () => {
    server.asked++;
    return Promise.resolve(server.tokens);
  },
}));
vi.mock("../availability", () => ({
  featureBackoff: () => ({ active: () => false, mark: () => {} }),
  onLspRefresh: () => () => {},
  onServerSettled: () => () => {},
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  server.tokens = null;
});

const python = (classes: number) =>
  Array.from({ length: classes }, (_, i) =>
    [`class Order${i}:`, "    def grow(self, by, unused):", "        self.size = by * RATE", ""].join("\n"),
  ).join("\n");
const javascript = (classes: number) =>
  Array.from({ length: classes }, (_, i) => `@Injectable${i}()\nclass Service${i} {}\n`).join("");

async function open(language: "python" | "javascript", doc: string) {
  const support = await loadSupport(
    language === "python" ? findLanguageDescription("Python", "a.py")! : findLanguageDescription("JavaScript", "a.js")!,
  );
  vi.useFakeTimers();
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [
        support!,
        lspDoc.of({ doc: 81, language } as EditorDocContext),
        highlightingLevelField,
        semanticExtension(),
      ],
    }),
  });
  ensureSyntaxTree(view.state, view.state.doc.length, 60_000);
  await vi.advanceTimersByTimeAsync(2_000);
  return view;
}

function marks(view: EditorView) {
  const out: Array<[number, number, string]> = [];
  semanticHighlights(view.state).between(0, view.state.doc.length, (from, to, d) => {
    out.push([from, to, String(d.spec.class)]);
  });
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]));
}

/** The marks of `view` are those a new editor shows for its text. */
async function expectFresh(view: EditorView, language: "python" | "javascript") {
  const fresh = await open(language, view.state.doc.toString());
  expect(marks(view).length).toBeGreaterThan(0);
  expect(marks(view)).toEqual(marks(fresh));
  fresh.destroy();
}

describe("an answer without tokens", () => {
  it("does not colour a large file again after the settle pass", async () => {
    const view = await open("python", python(1_000));
    const whole = vi.spyOn(languageSemantics("python")!, "syntaxRanges");
    const asked = server.asked;
    view.dispatch({ changes: { from: 0, insert: "def RATE(): pass\n" } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(server.asked).toBeGreaterThan(asked);
    expect(whole).not.toHaveBeenCalled();
    await expectFresh(view, "python");
    view.destroy();
  });

  it("lets a settle pass still under way finish", async () => {
    const view = await open("python", python(3_000));
    const semantics = languageSemantics("python")!;
    const whole = vi.spyOn(semantics, "syntaxRanges");
    const windowed = vi.spyOn(semantics, "rangesIn");
    // Each slice starts 150 ms after the last, so the answer comes between two of them.
    const timer = globalThis.setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) =>
      timer(run, ms || 150)) as typeof setTimeout);
    const asked = server.asked;
    view.dispatch({ changes: { from: 0, insert: "def RATE(): pass\n" } });
    await vi.advanceTimersByTimeAsync(650);
    expect(server.asked).toBeGreaterThan(asked);
    const before = windowed.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(windowed.mock.calls.length).toBeGreaterThan(before);
    expect(whole).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    await expectFresh(view, "python");
    view.destroy();
  });

  it("still updates a language with only parse-tree colours after an edit", async () => {
    const view = await open("javascript", javascript(50));
    expect(languageSemantics("javascript")!.rangesIn).toBeUndefined();
    const before = marks(view);
    const whole = vi.spyOn(languageSemantics("javascript")!, "syntaxRanges");
    view.dispatch({ changes: { from: 0, insert: "@Component\nclass Added {}\n" } });
    await vi.advanceTimersByTimeAsync(0);
    const passes = whole.mock.calls.length;
    expect(passes).toBeGreaterThan(0);
    expect(marks(view)).toHaveLength(before.length + 1);
    await vi.advanceTimersByTimeAsync(2_000);
    // The edit's own pass coloured this text; the answer adds nothing.
    expect(whole).toHaveBeenCalledTimes(passes);
    await expectFresh(view, "javascript");
    view.destroy();
  });

  it("takes away the marks of an earlier answer with tokens", async () => {
    const doc = `${python(5)}\nplain\n`;
    const line = doc.split("\n").indexOf("plain");
    server.tokens = { data: [line, 0, 5, 0, 0], tokenTypes: ["macro"], tokenModifiers: [] };
    const view = await open("python", doc);
    const macros = () => marks(view).filter((m) => m[2].includes("cm-sem-macro"));
    expect(macros()).toHaveLength(1);
    server.tokens = null;
    view.dispatch({ changes: { from: 0, insert: "# edit\n" } });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(macros()).toEqual([]);
    await expectFresh(view, "python");
    view.destroy();
  });

  it("still applies a highlighting level chosen between the settle pass and the answer", async () => {
    const view = await open("python", python(1_000));
    view.dispatch({ changes: { from: 0, insert: "# edit\n" } });
    await vi.advanceTimersByTimeAsync(500);
    view.dispatch({ effects: setHighlightingLevel.of("none") });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(marks(view)).toEqual([]);
    view.dispatch({ effects: setHighlightingLevel.of("inspections") });
    await vi.advanceTimersByTimeAsync(2_000);
    await expectFresh(view, "python");
    view.destroy();
  });

  it("colours the file again when its highlighting level comes back after an edit", async () => {
    const view = await open("python", python(1_000));
    view.dispatch({ effects: setHighlightingLevel.of("none") });
    await vi.advanceTimersByTimeAsync(0);
    expect(marks(view)).toEqual([]);
    view.dispatch({ changes: { from: 0, insert: "# edit\n" } });
    view.dispatch({ effects: setHighlightingLevel.of("inspections") });
    await vi.advanceTimersByTimeAsync(2_000);
    await expectFresh(view, "python");
    view.destroy();
  });
});
