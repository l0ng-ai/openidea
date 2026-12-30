import { afterEach, describe, expect, it, vi } from "vitest";
import { Compartment, EditorState, type ChangeSpec, type Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { history, redo, undo } from "@codemirror/commands";
import { Tree } from "@lezer/common";
import { findLanguageDescription, loadSupport } from "../../core/cm/languages";
import type { SemanticTokens } from "@/platform/ipc";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../lsp";
import "./java";
import { languageSemantics, semanticExtension, semanticHighlights } from "./index";

const server = vi.hoisted(() => ({ tokens: null as SemanticTokens | null }));
vi.mock("../lsp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lsp")>()),
  // Answers the first request (when the view opens) only, so later edits keep the mapped server marks.
  lspRequest: () => {
    const tokens = server.tokens;
    server.tokens = null;
    return tokens ? Promise.resolve(tokens) : new Promise<SemanticTokens>(() => {});
  },
}));
const { settles } = vi.hoisted(() => ({ settles: [] as Array<() => void> }));
vi.mock("../availability", () => ({
  featureBackoff: () => ({ active: () => false, mark: () => {} }),
  onLspRefresh: () => () => {},
  // Collected so tests can pretend the server ended a long busy spell.
  onServerSettled: (fn: () => void) => {
    settles.push(fn);
    return () => {
      const i = settles.indexOf(fn);
      if (i >= 0) settles.splice(i, 1);
    };
  },
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  server.tokens = null;
  settles.length = 0;
});

/** About `lines` lines of Java with every kind of parse-tree colour: contextual keywords, escapes, unterminated literals, declarations. */
function javaSource(lines: number): string {
  const out = ["package demo;", "", "public sealed class Big permits Big.Sub {"];
  for (let i = 0; out.length < lines; i++)
    out.push(
      `  private static final String NAME_${i} = "a\\tb\\q${i}";`,
      `  protected int count${i}, other${i};`,
      `  record Point${i}(int x, int y) {}`,
      `  static int pick${i}(Object o) {`,
      `    var v = switch (o) {`,
      `      case Integer n when n > ${i} -> { yield n; }`,
      `      default -> 0;`,
      `    };`,
      `    char c = '\\u0041';`,
      `    return v + c;`,
      `  }`,
      ``,
    );
  out.push("  static final class Sub extends Big {}", "}");
  return out.join("\n");
}

/** A server `property` token (absolute `[line, col, len, type, modifiers]`, as the backend decodes them) on each field name. */
function tokensFor(text: string): SemanticTokens {
  const data: number[] = [];
  text.split("\n").forEach((t, l) => {
    for (const m of t.matchAll(/\b(?:count|other)\d+\b/g)) data.push(l, m.index, m[0].length, 0, 0);
  });
  return { data, tokenTypes: ["property"], tokenModifiers: [] };
}

/** Exactly what a server token gives a field name here; declarations made from the parse tree add more classes. */
const SERVER_CLASS = "cm-sem-property cm-sem-java-instance-field";
const language = new Compartment();

async function javaView(doc: string, withTokens: boolean) {
  const support = await loadSupport(findLanguageDescription("Java", "Big.java")!);
  server.tokens = withTokens ? tokensFor(doc) : null;
  vi.useFakeTimers();
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [
        language.of([support!, lspDoc.of({ doc: 70, language: "java" } as EditorDocContext)]),
        history(),
        semanticExtension(),
      ],
    }),
  });
  ensureSyntaxTree(view.state, view.state.doc.length, 60_000);
  // The opening request, the syntax pass after it, and the settled whole-file pass.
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

describe("parse-tree colours of a large Java file while editing", () => {
  it.each([false, true])(
    "on screen and in the edited lines, equal those of a whole-file pass (server tokens: %s)",
    async (withTokens) => {
      const view = await javaView(javaSource(3_000), withTokens);
      const doc = () => view.state.doc;
      const at = (n: number) => doc().line(n).from;
      // Show the middle of the file, so the file has lines on both sides of the viewport.
      view.dispatch({
        selection: { anchor: at(1_500) },
        effects: EditorView.scrollIntoView(at(1_500), { y: "center" }),
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const vp = view.viewport;
      expect(vp.from).toBeGreaterThan(0);
      expect(vp.to).toBeLessThan(doc().length);
      let changed: Array<[number, number]> = [];
      const apply = (tr: Transaction) => {
        changed = [];
        tr.changes.iterChangedRanges((_fa, _ta, f, t) => void changed.push([f, t]));
        view.dispatch(tr);
      };
      const command = (cmd: typeof undo) => () => cmd({ state: view.state, dispatch: apply });
      const insert = (text: string) => () => apply(view.state.update(view.state.replaceSelection(text)));
      const changes = (spec: ChangeSpec) => () => apply(view.state.update({ changes: spec }));
      const edits: Array<[string, () => void]> = [
        ["typing", insert("x")],
        ["Enter", insert("\n    ")],
        ["a keyword", insert("var q = 1; record R(int a) {} ")],
        ["a paste of 40 lines", insert(javaSource(40).split("\n").slice(3, 43).join("\n"))],
        ["an unterminated string", insert('String s = "abc\\')],
        ["a deletion", changes({ from: at(1_480), to: at(1_490) })],
        // As from several carets or Replace All: edits on screen and far off it.
        [
          "edits on and off screen",
          () => changes([at(1_500), at(100), at(2_900)].map((from) => ({ from, insert: "  int yield = 0;\n" })))(),
        ],
        ["undo", command(undo)],
        ["redo", command(redo)],
        ["an unclosed comment", changes({ from: at(1_495), insert: "/* " })],
        ["closing it", changes({ from: at(1_510), insert: " */" })],
        ["a far edit", changes({ from: at(10), insert: "  static int far;\n" })],
        [
          "replacing the whole text",
          changes({ from: 0, to: doc().length, insert: javaSource(3_000).replace(/count/g, "total") }),
        ],
      ];
      for (const [name, edit] of edits) {
        edit();
        // The syntax colours are recomputed in a microtask, before the next frame.
        // oxlint-disable-next-line no-await-in-loop -- each edit is checked after its own microtask, before the next edit
        await vi.advanceTimersByTimeAsync(0);
        const lines = (f: number, t: number) => [doc().lineAt(f).from, doc().lineAt(t).to] as const;
        const windows = [lines(view.viewport.from, view.viewport.to), ...changed.map(([f, t]) => lines(f, t))];
        const typed = windows.map(([f, t]) => marks(view, f, t));
        expect(typed.flat().length, name).toBeGreaterThan(0);
        // The server's marks on screen are kept (mapped), not replaced by the parse-tree guesses.
        if (withTokens && name !== "replacing the whole text")
          expect(
            typed[0]!.some((m) => m[2] === SERVER_CLASS),
            name,
          ).toBe(true);
        // oxlint-disable-next-line no-await-in-loop -- the settled pass of this edit runs before the next edit
        await vi.advanceTimersByTimeAsync(300);
        expect(
          windows.map(([f, t]) => marks(view, f, t)),
          name,
        ).toEqual(typed);
      }
      // A whole-file pass leaves them as they would be after opening the final text (without the server's marks,
      // which a fresh view gets only from a new answer).
      const settled = marks(view);
      const fresh = await javaView(view.state.doc.toString(), false);
      if (!withTokens) expect(settled).toEqual(marks(fresh));
      fresh.destroy();
      view.destroy();
    },
  );

  it("does not walk the whole tree on each keystroke", async () => {
    const entered = { n: 0 };
    const iterate = Tree.prototype.iterate;
    vi.spyOn(Tree.prototype, "iterate").mockImplementation(function (this: Tree, spec) {
      return iterate.call(this, {
        ...spec,
        enter: (node) => {
          entered.n++;
          return spec.enter(node);
        },
      });
    });
    const perKey = async (lines: number) => {
      const view = await javaView(javaSource(lines), false);
      const end = view.state.doc.line(view.state.doc.lines - 3).from;
      view.dispatch({ selection: { anchor: end }, effects: EditorView.scrollIntoView(end) });
      await vi.advanceTimersByTimeAsync(1_000);
      entered.n = 0;
      for (let i = 0; i < 10; i++) {
        view.dispatch(view.state.replaceSelection("x"));
        // oxlint-disable-next-line no-await-in-loop -- each keystroke is counted after its own microtask
        await vi.advanceTimersByTimeAsync(0);
      }
      view.destroy();
      return entered.n / 10;
    };
    const small = await perKey(1_000);
    const large = await perKey(10_000);
    expect(small).toBeGreaterThan(0);
    expect(large).toBeLessThan(small * 1.5);
  });

  it("colours lines scrolled into view before the pause as a whole-file pass would", async () => {
    const view = await javaView(javaSource(3_000), true);
    const at = (n: number) => view.state.doc.line(n).from;
    view.dispatch({
      changes: [
        { from: at(110), insert: "/* a */" },
        { from: at(2_100), insert: "/* b */" },
      ],
      effects: EditorView.scrollIntoView(at(100), { y: "start" }),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    // Removing the first comment's end on screen makes it run to the second one's, far below.
    const close = view.state.doc.toString().indexOf("*/");
    view.dispatch({ changes: { from: close, to: close + 2 } });
    await vi.advanceTimersByTimeAsync(0);
    view.dispatch({ effects: EditorView.scrollIntoView(at(2_000), { y: "start" }) });
    await vi.advanceTimersByTimeAsync(0);
    const { from, to } = view.viewport;
    expect(from).toBeGreaterThan(at(1_900));
    const scrolled = marks(view, from, to);
    await vi.advanceTimersByTimeAsync(300);
    expect(marks(view, from, to)).toEqual(scrolled);
    expect(scrolled.some((m) => m[2].includes("cm-sem-declaration"))).toBe(false);
    view.destroy();
  });

  it("recomputes an edit in many places (Replace All) with one whole-file pass", async () => {
    const view = await javaView(javaSource(10_000), false);
    const java = languageSemantics("java")!;
    const windowed = vi.spyOn(java, "rangesIn");
    const whole = vi.spyOn(java, "syntaxRanges");
    const text = view.state.doc.toString();
    const changes = [...text.matchAll(/count/g)].map((m) => ({ from: m.index, to: m.index + 5, insert: "total" }));
    expect(changes.length).toBeGreaterThan(500);
    view.dispatch({ changes });
    await vi.advanceTimersByTimeAsync(0);
    expect(windowed).not.toHaveBeenCalled();
    expect(whole).toHaveBeenCalledTimes(1);
    // Nothing waits for a pause: the pass was whole.
    await vi.advanceTimersByTimeAsync(300);
    expect(whole).toHaveBeenCalledTimes(1);
    view.destroy();
  });

  it("drops the Java colours at once when the document becomes another language", async () => {
    const view = await javaView(javaSource(3_000), false);
    view.dispatch(view.state.replaceSelection("x"));
    view.dispatch({ effects: language.reconfigure(lspDoc.of({ doc: 70, language: "plaintext" } as EditorDocContext)) });
    await vi.advanceTimersByTimeAsync(0);
    expect(marks(view)).toEqual([]);
    view.destroy();
  });

  it("colours a long method's name once when it is edited in several places", async () => {
    const body = Array.from({ length: 1_000 }, (_, i) => `    int v${i} = ${i};`);
    const view = await javaView(["class A {", "  void run() {", ...body, "  }", "}"].join("\n"), false);
    const at = (n: number) => view.state.doc.line(n).from;
    view.dispatch({
      changes: [
        { from: at(3), insert: "x" },
        { from: at(500), insert: "x" },
      ],
    });
    await vi.advanceTimersByTimeAsync(0);
    const { from, to } = view.viewport;
    const typed = marks(view, from, to);
    expect(typed.filter((m) => view.state.sliceDoc(m[0], m[1]) === "run")).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(300);
    expect(marks(view, from, to)).toEqual(typed);
    view.destroy();
  });

  it("drops a server colour that an edit on the line before turns into a keyword, though off screen", async () => {
    const fields = Array.from({ length: 1_500 }, (_, i) => `  int f${i};`);
    const lines = ["class A {", ...fields, "  public static int", "  yield() { return 42; }", "}"];
    const text = lines.join("\n");
    const yieldLine = lines.length - 2;
    // jdtls: `yield` declares a static method.
    server.tokens = {
      data: [yieldLine, 2, 5, 0, 3],
      tokenTypes: ["method"],
      tokenModifiers: ["static", "declaration"],
    };
    const support = await loadSupport(findLanguageDescription("Java", "A.java")!);
    vi.useFakeTimers();
    const view = new EditorView({
      parent: document.body,
      state: EditorState.create({
        doc: text,
        extensions: [support!, lspDoc.of({ doc: 71, language: "java" } as EditorDocContext), semanticExtension()],
      }),
    });
    ensureSyntaxTree(view.state, view.state.doc.length, 60_000);
    await vi.advanceTimersByTimeAsync(1_000);
    const yieldAt = text.indexOf("yield()");
    const yieldMarks = () => marks(view, yieldAt, yieldAt + 5).map((m) => m[2]);
    expect(yieldMarks()).toEqual(["cm-sem-function cm-sem-static cm-sem-declaration"]);
    expect(view.viewport.to).toBeLessThan(yieldAt);
    // Without the modifiers `yield` follows `;` and is a keyword, which drops the server's mark; typing others
    // back before the pause leaves it a method declared from the parse tree, as a whole-file pass would.
    const modifiers = text.indexOf("public static int");
    view.dispatch({ changes: { from: modifiers, to: modifiers + "public static int".length } });
    await vi.advanceTimersByTimeAsync(0);
    view.dispatch({ changes: { from: modifiers, insert: "public int" } });
    await vi.advanceTimersByTimeAsync(300);
    const at = view.state.doc.toString().indexOf("yield()");
    expect(marks(view, at, at + 5).map((m) => m[2])).toEqual(["cm-sem-function cm-sem-declaration"]);
    view.destroy();
  });
});

describe("the settled whole-file pass of a long file", () => {
  it("runs in slices through rangesIn and ends as a whole-file pass would", async () => {
    const view = await javaView(javaSource(3_000), false);
    const java = languageSemantics("java")!;
    const windowed = vi.spyOn(java, "rangesIn");
    const whole = vi.spyOn(java, "syntaxRanges");
    const mid = view.state.doc.line(1_500).from;
    view.dispatch({
      selection: { anchor: mid },
      effects: EditorView.scrollIntoView(mid, { y: "center" }),
    });
    await vi.advanceTimersByTimeAsync(0);
    view.dispatch({ changes: { from: mid, insert: "/* settle */" } });
    await vi.advanceTimersByTimeAsync(0);
    const afterEdit = windowed.mock.calls.length;
    expect(afterEdit).toBeGreaterThan(0);
    // The pause walks the file in slices, so typing stays free between them; the whole-tree passes never run.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(whole).not.toHaveBeenCalled();
    expect(windowed.mock.calls.length).toBeGreaterThan(afterEdit + 1);
    const settled = marks(view);
    const fresh = await javaView(view.state.doc.toString(), false);
    expect(settled).toEqual(marks(fresh));
    fresh.destroy();
    view.destroy();
  });

  it("cancels the pending slices when the text changes", async () => {
    const view = await javaView(javaSource(3_000), false);
    const java = languageSemantics("java")!;
    const windowed = vi.spyOn(java, "rangesIn");
    const at = (n: number) => view.state.doc.line(n).from;
    view.dispatch({ changes: { from: at(1_500), insert: "/* a */" } });
    await vi.advanceTimersByTimeAsync(300);
    const withSlice = windowed.mock.calls.length;
    expect(withSlice).toBeGreaterThan(1);
    // A second edit while later slices are queued: only its own windowed recomputation runs first.
    view.dispatch({ changes: { from: at(1_600), insert: "/* b */" } });
    await vi.advanceTimersByTimeAsync(0);
    expect(windowed.mock.calls.length).toBe(withSlice + 1);
    await vi.advanceTimersByTimeAsync(1_000);
    const settled = marks(view);
    const fresh = await javaView(view.state.doc.toString(), false);
    expect(settled).toEqual(marks(fresh));
    fresh.destroy();
    view.destroy();
  });

  it("reuses the whole-file answer when the server reports the same tokens again", async () => {
    const view = await javaView(javaSource(500), true);
    const java = languageSemantics("java")!;
    const whole = vi.spyOn(java, "syntaxRanges");
    const fallback = vi.spyOn(java, "fallbackRanges");
    server.tokens = tokensFor(view.state.doc.toString());
    for (const settle of settles) settle();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(whole).not.toHaveBeenCalled();
    expect(fallback).not.toHaveBeenCalled();
    view.destroy();
  });
});
