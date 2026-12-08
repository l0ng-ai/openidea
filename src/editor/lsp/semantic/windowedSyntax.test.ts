import { afterEach, describe, expect, it, vi } from "vitest";
import { EditorState, type ChangeSpec, type Transaction } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { history, redo, undo } from "@codemirror/commands";
import { Tree } from "@lezer/common";
import { findLanguageDescription, loadSupport } from "../../core/cm/languages";
import type { SemanticTokens } from "@/platform/ipc";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../lsp";
import { semanticExtension, semanticHighlights } from "./index";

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
vi.mock("../availability", () => ({
  featureBackoff: () => ({ active: () => false, mark: () => {} }),
  onLspRefresh: () => () => {},
  onServerSettled: () => () => {},
}));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  server.tokens = null;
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

/** A server token (`variable`) on every identifier, as jdtls sends one per name. */
function tokensFor(text: string): SemanticTokens {
  const data: number[] = [];
  let line = 0,
    col = 0;
  text.split("\n").forEach((t, l) => {
    for (const m of t.matchAll(/\b[a-z][A-Za-z0-9]*\b/g)) {
      data.push(l - line, l === line ? m.index - col : m.index, m[0].length, 0, 0);
      line = l;
      col = m.index;
    }
  });
  return { data, tokenTypes: ["variable"], tokenModifiers: ["static"] };
}

async function javaView(doc: string, withTokens: boolean) {
  const support = await loadSupport(findLanguageDescription("Java", "Big.java")!);
  server.tokens = withTokens ? tokensFor(doc) : null;
  vi.useFakeTimers();
  const view = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [
        support!,
        history(),
        lspDoc.of({ doc: 70, language: "java" } as EditorDocContext),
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
        // oxlint-disable-next-line no-await-in-loop -- the settled pass of this edit runs before the next edit
        await vi.advanceTimersByTimeAsync(300);
        expect(
          windows.map(([f, t]) => marks(view, f, t)),
          name,
        ).toEqual(typed);
      }
      // A whole-file pass leaves them as they would be after opening the final text.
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
});
