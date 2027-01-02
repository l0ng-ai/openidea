import { afterEach, describe, expect, it, vi } from "vitest";
import { Compartment, EditorState, Text, type ChangeSpec, type RangeSet, type Transaction } from "@codemirror/state";
import { EditorView, type Decoration } from "@codemirror/view";
import { ensureSyntaxTree } from "@codemirror/language";
import { history, redo, undo } from "@codemirror/commands";
import { findLanguageDescription, loadSupport } from "../../core/cm/languages";
import type { SemanticTokens } from "@/platform/ipc";
import type { EditorDocContext } from "@/editor/api";
import { lspDoc } from "../lsp";
import { highlightingLevelField, setHighlightingLevel } from "../../core/cm/localAppearance";
import "./javascript";
import "./kotlin";
import "./scala";
import { languageSemantics, semanticExtension, semanticHighlights } from "./index";

const server = vi.hoisted(() => ({ answers: [] as Array<SemanticTokens | null> }));
vi.mock("../lsp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../lsp")>()),
  // Answers each request with the next queued tokens; with none queued, never.
  lspRequest: () => {
    const tokens = server.answers.shift();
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
  server.answers = [];
});

function kotlinSource(lines: number): string {
  const out = ["package demo", "", "class Big {"];
  for (let i = 0; out.length < lines; i++)
    out.push(
      `    @JvmField val name${i}: String = "v${i}"`,
      `    @Deprecated("x") fun pick${i}(items: List<String>, other: Big?): Int {`,
      `        val size = items.size + name${i}.length`,
      `        return other?.pick${i}(items, null) ?: items.first().length + size`,
      `    }`,
      ``,
    );
  out.push("}");
  return out.join("\n");
}

/** A server `property` token on every name the source repeats. */
function tokensFor(text: string): SemanticTokens {
  const data: number[] = [];
  text.split("\n").forEach((t, l) => {
    for (const m of t.matchAll(/\b(?:name|pick|items|size|other)\d*\b/g)) data.push(l, m.index, m[0].length, 0, 0);
  });
  return { data, tokenTypes: ["property"], tokenModifiers: [] };
}

const LANGUAGES = [
  ["Kotlin", "Big.kt", "kotlin"],
  ["Scala", "Big.scala", "scala"],
] as const;

const parser = new Compartment();
const docLanguage = new Compartment();

async function view(
  lang: readonly [string, string, string],
  doc: string,
  answers: Array<SemanticTokens | null>,
  parse = true,
) {
  const [name, file, language] = lang;
  const support = await loadSupport(findLanguageDescription(name, file)!);
  server.answers = answers;
  vi.useFakeTimers();
  const v = new EditorView({
    parent: document.body,
    state: EditorState.create({
      doc,
      extensions: [
        parser.of(support!),
        docLanguage.of(lspDoc.of({ doc: 80, language } as EditorDocContext)),
        history(),
        highlightingLevelField,
        semanticExtension(),
      ],
    }),
  });
  if (parse) ensureSyntaxTree(v.state, v.state.doc.length, 60_000);
  await vi.advanceTimersByTimeAsync(1_000);
  return v;
}

type Mark = [number, number, string];
function list(set: RangeSet<Decoration>, length: number): Mark[] {
  const out: Mark[] = [];
  set.between(0, length, (f, t, d) => void out.push([f, t, String(d.spec.class)]));
  return out.sort((a, b) => a[0] - b[0] || a[1] - b[1] || a[2].localeCompare(b[2]));
}

/** Calls of `sliceString` on any document while `run` runs. */
async function slices(run: () => Promise<void>): Promise<number> {
  const protos = [Object.getPrototypeOf(Text.of(["a"])), Object.getPrototypeOf(Text.of(Array(100).fill("a")))];
  let n = 0;
  const spies = protos.map((p) => {
    const original = p.sliceString;
    return vi.spyOn(p, "sliceString").mockImplementation(function (this: Text, ...args: unknown[]) {
      n++;
      return original.apply(this, args);
    });
  });
  await run();
  for (const s of spies) s.mockRestore();
  return n;
}

describe("server colours of a language without parse-tree colours while editing", () => {
  it.each(LANGUAGES)("%s: keeps exactly the marks whose text is still the server's", async (...lang) => {
    const text = kotlinSource(600);
    const v = await view(lang, text, [tokensFor(text)]);
    const doc = () => v.state.doc;
    const at = (n: number) => doc().line(n).from;
    // What the whole-file pass did on each edit: map the marks, then drop those whose text changed.
    let expected = semanticHighlights(v.state);
    expect(expected.size).toBeGreaterThan(1_000);
    const name = (n: number) => doc().toString().indexOf(`name${n}`);
    const edits: Array<[string, ChangeSpec | "undo" | "redo" | "replace-and-type" | "type-and-replace"]> = [
      ["typing inside a name", { from: name(40) + 2, insert: "x" }],
      ["typing right after a name", { from: name(41) + 6, insert: "x" }],
      ["typing right before a name", { from: name(42), insert: "x" }],
      ["deleting across names", { from: name(43), to: name(44) + 3 }],
      ["Enter", { from: at(300), insert: "\n    " }],
      ["a paste of 40 lines", { from: at(200), insert: kotlinSource(40) }],
      ["edits far apart", [at(5), at(250), at(590)].map((from) => ({ from, insert: "  val q = 1\n" }))],
      ["undo", "undo"],
      ["redo", "redo"],
      ["a deletion of 20 lines", { from: at(100), to: at(120) }],
      ["Replace All and a keystroke before the colours are updated", "replace-and-type"],
      ["a keystroke and Replace All before the colours are updated", "type-and-replace"],
      [
        "Replace All",
        [...doc().toString().matchAll(/items/g)].map((m) => ({ from: m.index, to: m.index + 5, insert: "list" })),
      ],
      ["replacing the whole text", { from: 0, to: doc().length, insert: kotlinSource(600).replace(/size/g, "count") }],
    ];
    for (const [label, edit] of edits) {
      let tr: Transaction | undefined;
      const apply = (t: Transaction) => v.dispatch((tr = t));
      if (edit === "replace-and-type" || edit === "type-and-replace") {
        // As queued edits from the backend arrive: two transactions before a microtask, one in many places.
        const replaceAll = (word: RegExp, by: string) => () =>
          v.state.update({
            changes: [...doc().toString().matchAll(word)].map((m) => ({
              from: m.index,
              to: m.index + m[0].length,
              insert: by,
            })),
          });
        const key = () => v.state.update({ changes: { from: name(45) + 2, insert: "y" } });
        const steps =
          edit === "replace-and-type" ? [replaceAll(/other/g, "rest"), key] : [key, replaceAll(/rest/g, "other")];
        const first = steps[0]!();
        v.dispatch(first);
        const second = steps[1]!();
        v.dispatch(second);
        tr = { changes: first.changes.compose(second.changes) } as Transaction;
      } else if (edit === "undo") undo({ state: v.state, dispatch: apply });
      else if (edit === "redo") redo({ state: v.state, dispatch: apply });
      else apply(v.state.update({ changes: edit }));
      // oxlint-disable-next-line no-await-in-loop -- each edit is checked after its own microtask
      await vi.advanceTimersByTimeAsync(0);
      const now = v.state.doc;
      expected = expected
        .map(tr!.changes)
        .update({ filter: (f, t, d) => !d.spec.languageSyntax && d.spec.symbol === now.sliceString(f, t) });
      expect(list(semanticHighlights(v.state), now.length), label).toEqual(list(expected, now.length));
    }
    v.destroy();
  });

  it.each(LANGUAGES)("%s: a server answer after editing colours as it does when the file opens", async (...lang) => {
    const text = kotlinSource(600);
    const v = await view(lang, text, [tokensFor(text)]);
    v.dispatch({ changes: { from: v.state.doc.line(300).from, insert: "    val added = name1\n" } });
    await vi.advanceTimersByTimeAsync(0);
    const edited = v.state.doc.toString();
    server.answers.push(tokensFor(edited));
    await vi.advanceTimersByTimeAsync(5_000);
    expect(server.answers).toEqual([]);
    const fresh = await view(lang, edited, [tokensFor(edited)]);
    expect(list(semanticHighlights(v.state), edited.length)).toEqual(
      list(semanticHighlights(fresh.state), edited.length),
    );
    fresh.destroy();
    v.destroy();
  });

  it.each([
    [...LANGUAGES[0], kotlinSource],
    [...LANGUAGES[1], kotlinSource],
  ] as const)("%s: does not walk the whole file's marks on each keystroke", async (name, file, language, source) => {
    const perKey = async (lines: number) => {
      const text = source(lines);
      const v = await view([name, file, language], text, [tokensFor(text)]);
      const caret = v.state.doc.line(Math.floor(lines / 2)).from + 8;
      v.dispatch({ selection: { anchor: caret }, effects: EditorView.scrollIntoView(caret, { y: "center" }) });
      await vi.advanceTimersByTimeAsync(1_000);
      const n = await slices(async () => {
        for (let i = 0; i < 10; i++) {
          v.dispatch(v.state.replaceSelection("x"));
          // oxlint-disable-next-line no-await-in-loop -- each keystroke is counted after its own microtask
          await vi.advanceTimersByTimeAsync(0);
        }
      });
      v.destroy();
      return n / 10;
    };
    const small = await perKey(5_000);
    const large = await perKey(25_000);
    expect(large).toBeLessThan(Math.max(small, 1) * 1.5);
  });

  it.each(LANGUAGES)("%s: keeps a server mark whose text an edit changes and the next restores", async (...lang) => {
    const text = kotlinSource(600);
    const v = await view(lang, text, [tokensFor(text)]);
    const before = list(semanticHighlights(v.state), text.length);
    const at = text.indexOf("name40") + 2;
    // Two transactions in one task, as an input method or a command pair dispatches them.
    v.dispatch({ changes: { from: at, insert: "x" } });
    v.dispatch({ changes: { from: at, to: at + 1 } });
    await vi.advanceTimersByTimeAsync(0);
    expect(list(semanticHighlights(v.state), text.length)).toEqual(before);
    v.destroy();
  });

  it("does not classify Kotlin names on each keystroke or new parse tree, which only server answers use", async () => {
    const kotlin = languageSemantics("kotlin")!;
    const symbolKinds = vi.spyOn(kotlin, "symbolKinds");
    const text = kotlinSource(20_000);
    // Without a complete tree: the stream parser replaces it while it parses the rest in the background.
    const v = await view(LANGUAGES[0], text, [], false);
    // The one call when the view opens and decorates without an answer.
    expect(symbolKinds).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(symbolKinds).toHaveBeenCalledTimes(1);
    for (let i = 0; i < 5; i++) {
      v.dispatch(v.state.replaceSelection("x"));
      // oxlint-disable-next-line no-await-in-loop -- each keystroke is checked after its own microtask
      await vi.advanceTimersByTimeAsync(0);
    }
    expect(symbolKinds).toHaveBeenCalledTimes(1);
    v.destroy();
  });
});

describe("semantic colours when the editor's settings change", () => {
  it("drops the server colours on the next edit after the highlighting level becomes None, while the server is silent", async () => {
    const text = kotlinSource(600);
    const v = await view(LANGUAGES[0], text, [tokensFor(text)]);
    expect(semanticHighlights(v.state).size).toBeGreaterThan(0);
    v.dispatch({ changes: { from: 0, insert: " " } });
    await vi.advanceTimersByTimeAsync(0);
    v.dispatch({ effects: setHighlightingLevel.of("none") });
    v.dispatch({ changes: { from: 0, insert: " " } });
    await vi.advanceTimersByTimeAsync(0);
    expect(semanticHighlights(v.state).size).toBe(0);
    v.destroy();
  });

  it("colours a document whose language changes as the new language does, parser first as the editor switches", async () => {
    const text = "@Component() class C {}";
    const v = await view(LANGUAGES[0], text, []);
    const ts = await loadSupport(findLanguageDescription("TypeScript", "c.ts")!);
    v.dispatch({ effects: parser.reconfigure(ts!) });
    v.dispatch({
      effects: docLanguage.reconfigure(lspDoc.of({ doc: 80, language: "typescript" } as EditorDocContext)),
    });
    await vi.advanceTimersByTimeAsync(1_000);
    const at = text.indexOf("Component");
    expect(list(semanticHighlights(v.state), text.length)).toEqual([[at, at + 9, "cm-sem-annotation"]]);
    v.destroy();
  });
});
