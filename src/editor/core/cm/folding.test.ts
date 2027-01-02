import { describe, expect, it, vi } from "vitest";
import { EditorSelection, EditorState, StateEffect, StateField } from "@codemirror/state";
import {
  codeFolding,
  foldEffect,
  foldService,
  foldable,
  foldedRanges,
  syntaxTree,
  unfoldEffect,
} from "@codemirror/language";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { javascript } from "@codemirror/lang-javascript";
import {
  backendFoldingChanged,
  backendFolds,
  collapseAll,
  collapseBlock,
  collapseRecursively,
  compactFoldFits,
  enclosingFoldRange,
  expandToLevelEffects,
  foldAtCaret,
  foldRegions,
  foldChipWidth,
  foldSelectionEffects,
  foldsFromRanges,
  markdownImageFolds,
  foldingExtension,
  foldToExpand,
  setBackendFolds,
  unfoldAtCaret,
} from "./folding";
import { findLanguageDescription, loadSupport } from "./languages";
import { gherkinSupport } from "./gherkin";
import { previewHighlights } from "./renderLineContent";

/** Folds `{ … }` blocks whose header line ends with `{`. */
const braces = foldService.of((state, from, to) => {
  const line = state.doc.lineAt(from);
  if (!line.text.trimEnd().endsWith("{")) return null;
  let depth = 0;
  for (let pos = to - 1; pos < state.doc.length; pos++) {
    const ch = state.doc.sliceString(pos, pos + 1);
    if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return { from: to, to: pos };
  }
  return null;
});

const text = "fn a() {\n    if x {\n        y();\n    }\n    z();\n}\n";
const make = () => EditorState.create({ doc: text, extensions: [braces, codeFolding()] });

describe("bottom fold arrows", () => {
  it("collapses the corresponding region and hides nested arrows until expanded", () => {
    const view = new EditorView({ doc: text, extensions: [braces, foldingExtension()], parent: document.body });
    const bottoms = () => [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-foldGutter .cm-openidea-foldBottom")];
    try {
      expect(bottoms()).toHaveLength(2);
      expect(bottoms()[0]!.title).toBe("Collapse");
      expect(bottoms()[0]!.classList.contains("cm-openidea-foldOnHover")).toBe(true);
      bottoms()[1]!.parentElement!.click();
      expect(foldedRanges(view.state).size).toBe(1);
      const fold = foldedRanges(view.state).iter();
      expect([fold.from, fold.to]).toEqual([view.state.doc.line(1).to, text.lastIndexOf("}")]);
      expect(bottoms()).toHaveLength(0);
      view.dom.querySelector<HTMLButtonElement>(".cm-openidea-foldClosed")!.click();
      expect(bottoms()).toHaveLength(2);
    } finally {
      view.destroy();
    }
  });

  it.each([
    [false, true],
    [true, false],
  ])("respects outline %s and bottom arrows %s", (outline, bottom) => {
    const view = new EditorView({ doc: text, extensions: [braces, foldingExtension(outline, "always", bottom)] });
    try {
      expect(view.dom.querySelector(".cm-openidea-foldBottom")).toBeNull();
      expect(!!view.dom.querySelector(".cm-openidea-foldOpen")).toBe(outline);
    } finally {
      view.destroy();
    }
  });

  it("keeps both controls on a shared closing and opening line", () => {
    const doc = "if (ready) {\n  go();\n} else {\n  wait();\n}";
    const view = new EditorView({ doc, extensions: [javascript(), foldingExtension()] });
    try {
      const bottom = view.dom.querySelector<HTMLButtonElement>(".cm-openidea-foldBottom")!;
      expect(bottom.parentElement!.querySelector(".cm-openidea-foldOpen")).not.toBeNull();
      bottom.click();
      const fold = foldedRanges(view.state).iter();
      expect([fold.from, fold.to]).toEqual([view.state.doc.line(1).to, view.state.doc.line(3).from]);
    } finally {
      view.destroy();
    }
  });

  it("finds a Gherkin section without first visiting its header and rebuilds its end index after edits", async () => {
    const doc = [
      "# Feature",
      "Scenario: cold jump",
      ...Array<string>(5).fill("  Given a step"),
      "  Then done",
      "Scenario: next",
      "  Given more",
    ].join("\n");
    const view = new EditorView({ doc, extensions: [gherkinSupport()] });
    // Limit the gutter to the closing line, as on restoring a scrolled editor in the desktop app.
    const end = () => view.state.doc.line(8);
    vi.spyOn(view, "viewport", "get").mockImplementation(() => ({ from: end().from, to: end().to }));
    vi.spyOn(view, "visibleRanges", "get").mockImplementation(() => [view.viewport]);
    vi.spyOn(view, "viewportLineBlocks", "get").mockImplementation(() => [view.lineBlockAt(end().from)]);
    try {
      view.dispatch({ effects: StateEffect.appendConfig.of(foldingExtension()) });
      const bottom = () => view.dom.querySelector<HTMLButtonElement>(".cm-openidea-foldBottom");
      await vi.waitFor(() => expect(bottom()).not.toBeNull());
      view.dispatch({
        changes: [
          { from: 0, insert: "# " },
          { from: view.state.doc.length, insert: "!" },
        ],
      });
      await vi.waitFor(() => expect(bottom()).not.toBeNull());
      bottom()!.click();
      const fold = foldedRanges(view.state).iter();
      expect([fold.from, fold.to]).toEqual([view.state.doc.line(2).to, end().to]);
    } finally {
      view.destroy();
    }
  });

  it("finds the offscreen header of a backend fold after an edit above moved it", () => {
    const doc = ["// a long line above the import run", "import a;", "import b;", "import c;", "run();"].join("\n");
    const view = new EditorView({ doc, extensions: [foldingExtension(true, "always")] });
    const end = () => view.state.doc.line(4);
    vi.spyOn(view, "viewport", "get").mockImplementation(() => ({ from: end().from, to: end().to }));
    vi.spyOn(view, "visibleRanges", "get").mockImplementation(() => [view.viewport]);
    vi.spyOn(view, "viewportLineBlocks", "get").mockImplementation(() => [view.lineBlockAt(end().from)]);
    const bottom = () => view.dom.querySelector<HTMLButtonElement>(".cm-openidea-foldBottom");
    try {
      view.dispatch({ effects: setBackendFolds.of([{ start_line: 1, end_line: 3, kind: "imports" }]) });
      expect(bottom()).not.toBeNull();
      view.dispatch({ changes: { from: 3, to: 30 } });
      expect(bottom()).not.toBeNull();
      bottom()!.click();
      const fold = foldedRanges(view.state).iter();
      expect([fold.from, fold.to]).toEqual([view.state.doc.line(2).to, end().to]);
    } finally {
      view.destroy();
    }
  });

  it("keeps a fold's arrows when an edit above only moves it, and they fold where it is now", () => {
    const view = new EditorView({ doc: text, extensions: [braces, foldingExtension()], parent: document.body });
    const opens = () => [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-foldGutter .cm-openidea-foldOpen")];
    const bottoms = () => [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-foldGutter .cm-openidea-foldBottom")];
    try {
      const firstOpens = opens();
      const firstBottoms = bottoms();
      expect(firstOpens).toHaveLength(2);
      expect(firstBottoms).toHaveLength(2);
      // A keystroke above both folds: each moves one character to the right.
      view.dispatch({ changes: { from: 0, insert: " " } });
      expect(opens().length).toBe(2);
      expect(bottoms().length).toBe(2);
      for (const [i, arrow] of opens().entries()) expect(arrow).toBe(firstOpens[i]);
      for (const [i, arrow] of bottoms().entries()) expect(arrow).toBe(firstBottoms[i]);
      // The kept arrow still folds its own range, where that is now.
      opens()[0]!.click();
      const fold = foldedRanges(view.state).iter();
      expect([fold.from, fold.to]).toEqual([view.state.doc.line(1).to, text.lastIndexOf("}") + 1]);
    } finally {
      view.destroy();
    }
  });

  it("drops the arrows of a fold an edit removes; the ones left fold where they are", () => {
    const view = new EditorView({ doc: text, extensions: [braces, foldingExtension()], parent: document.body });
    const opens = () => [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-foldGutter .cm-openidea-foldOpen")];
    const bottoms = () => [...view.dom.querySelectorAll<HTMLButtonElement>(".cm-foldGutter .cm-openidea-foldBottom")];
    try {
      expect(opens()).toHaveLength(2);
      // The outer block's header no longer ends with `{`; only the inner block can fold.
      view.dispatch({ changes: { from: 7, to: 8, insert: " " } });
      expect(opens()).toHaveLength(1);
      expect(bottoms()).toHaveLength(1);
      const inner = view.state.doc.line(2);
      const expected = foldable(view.state, inner.from, inner.to)!;
      opens()[0]!.click();
      const fold = foldedRanges(view.state).iter();
      expect([fold.from, fold.to]).toEqual([expected.from, expected.to]);
    } finally {
      view.destroy();
    }
  });

  it("omits the bottom arrow for a single-line custom range", () => {
    const single = foldService.of(() => ({ from: 2, to: 6 }));
    const view = new EditorView({ doc: "a(test)", extensions: [single, foldingExtension()] });
    try {
      expect(view.dom.querySelector(".cm-openidea-foldOpen")).not.toBeNull();
      expect(view.dom.querySelector(".cm-openidea-foldBottom")).toBeNull();
    } finally {
      view.destroy();
    }
  });

  it("draws a backend import closing arrow only after ranges arrive", () => {
    const doc = "import a;\nimport b;\nimport c;\n";
    const view = new EditorView({ doc, extensions: [foldingExtension(true, "always")] });
    try {
      expect(view.dom.querySelector(".cm-openidea-foldBottom")).toBeNull();
      view.dispatch({ effects: setBackendFolds.of([{ start_line: 0, end_line: 2, kind: "imports" }]) });
      const bottom = view.dom.querySelector<HTMLButtonElement>(".cm-openidea-foldBottom")!;
      expect(bottom.classList.contains("cm-openidea-foldOnHover")).toBe(false);
      bottom.click();
      const fold = foldedRanges(view.state).iter();
      expect([fold.from, fold.to]).toEqual([view.state.doc.line(1).to, view.state.doc.line(3).to]);
    } finally {
      view.destroy();
    }
  });
});

describe("enclosingFoldRange", () => {
  it("folds the caret line's own region first", () => {
    const s = make();
    const r = enclosingFoldRange(s, s.doc.line(2).from + 2)!;
    expect(s.doc.lineAt(r.from).number).toBe(2);
  });

  it("folds the innermost enclosing region from inside a body", () => {
    const s = make();
    expect(s.doc.lineAt(enclosingFoldRange(s, s.doc.line(3).from + 9)!.from).number).toBe(2);
    expect(s.doc.lineAt(enclosingFoldRange(s, s.doc.line(5).from + 4)!.from).number).toBe(1);
  });

  it("moves outward once the inner region is folded", () => {
    let s = make();
    const inner = enclosingFoldRange(s, s.doc.line(3).from + 9)!;
    s = s.update({ effects: foldEffect.of(inner) }).state;
    expect(s.doc.lineAt(enclosingFoldRange(s, s.doc.line(2).from + 2)!.from).number).toBe(1);
  });
});

describe("foldToExpand", () => {
  it("expands the outermost fold hiding the caret first", () => {
    let s = make();
    const inner = enclosingFoldRange(s, s.doc.line(3).from + 9)!;
    s = s.update({ effects: foldEffect.of(inner) }).state;
    const outer = enclosingFoldRange(s, s.doc.line(3).from + 9)!;
    s = s.update({ effects: foldEffect.of(outer) }).state;
    expect(foldToExpand(s, s.doc.line(3).from + 9)).toEqual(outer);
  });

  it("expands a fold on the caret line when the caret is on its header", () => {
    let s = make();
    const inner = enclosingFoldRange(s, s.doc.line(2).from + 2)!;
    s = s.update({ effects: foldEffect.of(inner) }).state;
    expect(foldToExpand(s, s.doc.line(2).from + 2)).toEqual(inner);
    expect(foldToExpand(s, s.doc.line(5).from + 2)).toBeNull();
  });
});

describe("foldsFromRanges", () => {
  const fold = (start_line: number, end_line: number) => ({ start_line, end_line, kind: "region" as const });

  it("collapses an import group beginning with a multiline statement to import only", () => {
    const s = EditorState.create({
      doc: [
        "import Widget, {",
        "  Formatter,",
        "  parseValue,",
        "} from './format.js';",
        "import { render } from './view.js';",
        "",
      ].join("\n"),
      extensions: [foldingExtension(false)],
    });
    const ranges = [{ start_line: 0, end_line: 4, kind: "imports" as const }];
    const [f] = foldsFromRanges(s, ranges);
    expect(f).toEqual({
      from: "import ".length,
      to: s.doc.line(5).to,
      kind: "imports",
      endLine: 5,
    });
    const state = s.update({ effects: setBackendFolds.of(ranges) }).state;
    expect(foldable(state, state.doc.line(1).from, state.doc.line(1).to)).toEqual({ from: f!.from, to: f!.to });
    const view = new EditorView({ state, parent: document.createElement("div") });
    view.dispatch({ effects: foldEffect.of({ from: f!.from, to: f!.to }) });
    expect(view.dom.querySelector(".cm-line")?.textContent).toBe("import …");
    view.destroy();
  });

  it("shows Go statements with their source highlighting and expands them on click or edit", async () => {
    const support = await loadSupport(findLanguageDescription("Go", "/p/main.go")!);
    const doc = [
      "package main",
      "func print(mode string) error {",
      "  switch mode {",
      '  case "go":',
      '    fmt.Println("ready")',
      "  }",
      '  if mode == "" {',
      '    return fmt.Errorf("missing")',
      "  }",
      "  return nil",
      "}",
    ].join("\n");
    const view = new EditorView({ doc, extensions: [support!, foldingExtension(true)], parent: document.body });
    try {
      view.dispatch({
        effects: setBackendFolds.of([
          { start_line: 3, end_line: 4, kind: "compact" },
          { start_line: 6, end_line: 8, kind: "compact" },
        ]),
      });
      const [singleCase, guard] = view.state.field(backendFolds);
      expect(compactFoldFits(view.state, singleCase!, 40)).toBe(true);
      expect(compactFoldFits(view.state, guard!, 40)).toBe(false);
      view.dispatch({ effects: [foldEffect.of(singleCase!), foldEffect.of(guard!)] });
      const chips = view.dom.querySelectorAll<HTMLElement>(".cm-foldCompact");
      expect([...chips].map((chip) => chip.parentElement?.textContent)).toEqual([
        '  case "go": fmt.Println("ready")',
        '  if mode == "" { return fmt.Errorf("missing") }',
      ]);
      expect([...chips[1]!.querySelectorAll("span")].map((span) => span.textContent)).toContain("return");
      expect([...chips[0]!.querySelectorAll("span")].map((span) => span.textContent)).toContain("Println");
      expect(view.state.doc.toString()).toBe(doc);
      chips[0]!.click();
      const body = view.state.doc.line(8);
      view.dispatch({ changes: { from: body.from, to: body.to, insert: "    return nil" } });
      expect(view.dom.querySelectorAll(".cm-foldCompact")).toHaveLength(0);
      expect(view.dom.textContent).toContain("return nil");
    } finally {
      view.destroy();
    }
  });

  it("highlights a compact Go statement beyond the initial syntax tree", async () => {
    expect.assertions(3);
    const support = await loadSupport(findLanguageDescription("Go", "/p/main.go")!);
    const prefix = ["package main", ...Array.from({ length: 200 }, (_, i) => `var example${i} = "filler"`)];
    let state = EditorState.create({
      doc: [
        ...prefix,
        "func example() error {",
        "  if err != nil {",
        "    return err",
        "  }",
        "  return nil",
        "}",
      ].join("\n"),
      extensions: [support!, foldingExtension(true)],
    });
    state = state.update({
      effects: setBackendFolds.of([{ start_line: prefix.length + 1, end_line: prefix.length + 3, kind: "compact" }]),
    }).state;
    const [fold] = state.field(backendFolds);
    expect(syntaxTree(state).length).toBeLessThan(fold!.from);
    state = state.update({ effects: foldEffect.of(fold!) }).state;
    const view = new EditorView({ state });
    try {
      foldedRanges(state).between(fold!.from, fold!.to, (_from, _to, decoration) => {
        const chip = decoration.spec.widget.toDOM(view);
        expect(chip.textContent).toBe(" return err ");
        expect(chip.querySelector("span")?.textContent).toBe("return");
      });
    } finally {
      view.destroy();
    }
  });

  it("paints a semantic mark inside a compact fold's statement", async () => {
    const support = await loadSupport(findLanguageDescription("Go", "/p/main.go")!);
    const doc = ["package main", "func example(err error) {", "  if err != nil {", "    return err", "  }", "}"].join(
      "\n",
    );
    const at = doc.indexOf("return err") + "return ".length;
    const marks = Decoration.set([Decoration.mark({ class: "tok-param" }).range(at, at + "err".length)]);
    const view = new EditorView({
      doc,
      extensions: [support!, previewHighlights.of(() => marks), foldingExtension(true)],
      parent: document.body,
    });
    try {
      view.dispatch({ effects: setBackendFolds.of([{ start_line: 2, end_line: 3, kind: "compact" }]) });
      const [fold] = view.state.field(backendFolds);
      view.dispatch({ effects: foldEffect.of(fold!) });
      const chip = view.dom.querySelector<HTMLElement>(".cm-foldCompact")!;
      expect(chip.textContent).toBe(" return err");
      const mark = chip.querySelector(".tok-param")!;
      expect(mark.textContent).toBe("err");
      // As in the editor: the semantic mark inside the statement's syntax span.
      expect(mark.parentElement).not.toBe(chip);
    } finally {
      view.destroy();
    }
  });

  it("repaints a compact chip when semantic marks arrive after the fold", async () => {
    const support = await loadSupport(findLanguageDescription("Go", "/p/main.go")!);
    const doc = ["package main", "func example(err error) {", "  if err != nil {", "    return err", "  }", "}"].join(
      "\n",
    );
    const at = doc.indexOf("return err") + "return ".length;
    const marks = Decoration.set([Decoration.mark({ class: "tok-param" }).range(at, at + "err".length)]);
    const setMarks = StateEffect.define<DecorationSet>();
    const marksField = StateField.define<DecorationSet>({
      create: () => Decoration.none,
      update: (set, tr) => {
        for (const e of tr.effects) if (e.is(setMarks)) return e.value;
        return set;
      },
    });
    const view = new EditorView({
      doc,
      extensions: [
        support!,
        marksField,
        previewHighlights.of((state) => state.field(marksField)),
        foldingExtension(true),
      ],
      parent: document.body,
    });
    try {
      view.dispatch({ effects: setBackendFolds.of([{ start_line: 2, end_line: 3, kind: "compact" }]) });
      const [fold] = view.state.field(backendFolds);
      view.dispatch({ effects: foldEffect.of(fold!) });
      const chip = view.dom.querySelector<HTMLElement>(".cm-foldCompact")!;
      expect(chip.querySelector(".tok-param")).toBeNull();
      view.dispatch({ effects: setMarks.of(marks) });
      // The same chip, so its click handler survives, with the statement repainted.
      expect(view.dom.querySelector(".cm-foldCompact")).toBe(chip);
      expect(chip.querySelector(".tok-param")?.textContent).toBe("err");
      expect(chip.textContent).toBe(" return err");
    } finally {
      view.destroy();
    }
  });

  it("starts an Allman block's fold on its declaration line", () => {
    const s = EditorState.create({ doc: "namespace Demo\n{\n    class A\n    {\n    }\n}\n" });
    const folds = foldsFromRanges(s, [fold(1, 5), fold(3, 4)]);
    expect(folds.map((f) => [s.doc.lineAt(f.from).number, s.sliceDoc(f.to, f.to + 1)])).toEqual([
      [1, "}"],
      [3, "}"],
    ]);
  });

  it("hides the closing line of a multiline import at the end of an import run", () => {
    const s = EditorState.create({
      doc: [
        "import { ZodError } from 'zod'",
        "import { Library } from './library.js'",
        "import {",
        "  creationPromptVersion,",
        "  generateCreationIntent,",
        "  validateCreationIntent,",
        "  validationPromptVersion,",
        "  type CreationAgentConfig,",
        "  type CreationIntent,",
        "  type IntentValidation,",
        "} from './mastra/agents/creation-assistant.js'",
        "",
      ].join("\n"),
    });
    expect(foldsFromRanges(s, [{ start_line: 0, end_line: 10, kind: "imports" }])).toEqual([
      { from: s.doc.line(1).to, to: s.doc.line(11).to, kind: "imports", endLine: 11 },
    ]);
  });

  it("keeps a bare closing delimiter of an import block visible", () => {
    const go = EditorState.create({ doc: 'package main\n\nimport (\n  "fmt"\n  "os"\n)\n' });
    expect(foldsFromRanges(go, [{ start_line: 2, end_line: 5, kind: "imports" }])).toEqual([
      { from: go.doc.line(3).to, to: go.doc.line(6).from, kind: "imports", endLine: 6 },
    ]);
    const rust = EditorState.create({ doc: "use a::{\n  b,\n  c,\n};\n" });
    expect(foldsFromRanges(rust, [{ start_line: 0, end_line: 3, kind: "imports" }])).toEqual([
      { from: rust.doc.line(1).to, to: rust.doc.line(4).from, kind: "imports", endLine: 4 },
    ]);
  });

  it("folds a custom region from its start marker through its end marker", () => {
    const s = EditorState.create({
      doc: "class A {\n  //region Fields\n  int a;\n  //endregion\n}\n",
      extensions: [EditorState.languageData.of(() => [{ commentTokens: { line: "//" } }]), foldingExtension(false)],
    });
    const [f] = foldsFromRanges(s, [fold(1, 3)]);
    expect(f).toMatchObject({ from: s.doc.line(2).from + 2, to: s.doc.line(4).to, custom: true });
    const view = new EditorView({
      state: s.update({ effects: setBackendFolds.of([fold(1, 3)]) }).state,
      parent: document.createElement("div"),
    });
    view.dispatch({ effects: foldEffect.of({ from: f!.from, to: f!.to }) });
    expect(view.dom.querySelector(".cm-foldPlaceholder")?.textContent).toBe("Fields");
    view.destroy();
  });

  it("keeps a brace line that follows a statement or comment", () => {
    const s = EditorState.create({ doc: "x();\n{\n    y();\n}\n// c\n{\n}\n" });
    expect(foldsFromRanges(s, [fold(1, 3), fold(5, 6)]).map((f) => s.doc.lineAt(f.from).number)).toEqual([2, 6]);
  });

  it("maps each closing line through edits and newlines", () => {
    const s = EditorState.create({
      doc: "a {\n  b\n}\nc {\n  d\n}\n",
      extensions: [foldingExtension(false)],
    });
    const ranges = [fold(0, 2), fold(3, 5)];
    let state = s.update({ effects: setBackendFolds.of(ranges) }).state;
    state = state.update({ changes: { from: 0, insert: "x" } }).state;
    expect(state.field(backendFolds).map((f) => f.endLine)).toEqual([3, 6]);
    state = state.update({ changes: { from: 0, insert: "// x\n" } }).state;
    expect(state.field(backendFolds).map((f) => f.endLine)).toEqual([4, 7]);
  });
});

describe("foldSelectionEffects (⌘.)", () => {
  it("folds the selection and expands it again from the caret", () => {
    let s = EditorState.create({ doc: text, selection: { anchor: 9, head: 30 }, extensions: [codeFolding()] });
    s = s.update({ effects: foldSelectionEffects(s), selection: { anchor: 30 } }).state;
    const folded: Array<[number, number]> = [];
    foldedRanges(s).between(0, s.doc.length, (a, b) => void folded.push([a, b]));
    expect(folded).toEqual([[9, 30]]);
    s = s.update({ effects: foldSelectionEffects(s) }).state;
    expect(foldedRanges(s).size).toBe(0);
  });
});

describe("collapse commands move a caret out of the new fold", () => {
  const folds = (s: EditorState) => {
    const out: Array<[number, number]> = [];
    foldedRanges(s).between(0, s.doc.length, (a, b) => void out.push([a, b]));
    return out;
  };
  it.each([
    ["Collapse", foldAtCaret, [[19, 37]], 19],
    [
      "Collapse All",
      collapseAll,
      [
        [8, 48],
        [19, 37],
      ],
      8,
    ],
    ["Collapse Recursively", collapseRecursively, [[19, 37]], 19],
  ] as const)("%s", (_, collapse, folded, head) => {
    const state = EditorState.create({ doc: text, selection: { anchor: 29 }, extensions: [braces, codeFolding()] });
    const view = new EditorView({ state, parent: document.body });
    collapse(view);
    expect(view.state.selection.main.head).toBe(head);
    expect(folds(view.state)).toEqual(folded);
    // Typing at a caret left inside the fold would unfold it.
    view.dispatch(view.state.replaceSelection("Q"));
    expect(folds(view.state)).toHaveLength(folded.length);
    view.destroy();
  });

  const open = (selection: { anchor: number; head?: number }) =>
    new EditorView({
      state: EditorState.create({ doc: text, selection, extensions: [braces, codeFolding()] }),
      parent: document.body,
    });

  it("moves past an outer fold that is already collapsed instead of opening it", () => {
    const view = open({ anchor: 29 });
    view.dispatch({ effects: foldEffect.of({ from: 8, to: 48 }) });
    foldAtCaret(view);
    expect(view.state.selection.main.head).toBe(8);
    expect(folds(view.state)).toEqual([
      [8, 48],
      [19, 37],
    ]);
    view.destroy();
  });

  it("moves past a collapsed fold that overlaps the new one", () => {
    const view = open({ anchor: 30 });
    view.dispatch({ effects: foldEffect.of({ from: 3, to: 25 }) });
    foldAtCaret(view);
    expect(view.state.selection.main.head).toBe(3);
    expect(folds(view.state)).toEqual([
      [3, 25],
      [19, 37],
    ]);
    view.destroy();
  });

  it("keeps the fold when carets merge at its start", () => {
    const view = new EditorView({
      state: EditorState.create({
        doc: text,
        selection: EditorSelection.create([EditorSelection.range(30, 22), EditorSelection.cursor(32)]),
        extensions: [braces, codeFolding(), EditorState.allowMultipleSelections.of(true)],
      }),
      parent: document.body,
    });
    foldAtCaret(view);
    expect(view.state.selection.ranges.map((r) => [r.anchor, r.head])).toEqual([[19, 19]]);
    expect(folds(view.state)).toContainEqual([19, 37]);
    view.destroy();
  });

  it("leaves a selection whose head stays visible as it is", () => {
    const view = open({ anchor: 29, head: 44 });
    foldRegions(view, [{ from: 19, to: 37 }], true);
    expect(view.state.selection.main).toMatchObject({ anchor: 29, head: 44 });
    expect(folds(view.state)).toEqual([[19, 37]]);
    view.destroy();
  });

  it.each([
    ["a new fold", [], [[29, 10]]],
    ["a collapsed outer fold", [[8, 48]], [[29, 3]]],
  ] as const)("keeps %s when a caret merges into a visible-head selection", (_, before, ranges) => {
    const view = new EditorView({
      state: EditorState.create({
        doc: text,
        selection: EditorSelection.create([
          ...ranges.map(([anchor, head]) => EditorSelection.range(anchor, head)),
          EditorSelection.cursor(30),
        ]),
        extensions: [braces, codeFolding(), EditorState.allowMultipleSelections.of(true)],
      }),
      parent: document.body,
    });
    for (const [from, to] of before) view.dispatch({ effects: foldEffect.of({ from, to }) });
    foldAtCaret(view);
    const after = folds(view.state);
    expect(after).toEqual(expect.arrayContaining([...before, [19, 37]]));
    for (const r of view.state.selection.ranges)
      expect(after.some(([from, to]) => from < r.head && r.head < to)).toBe(false);
    view.destroy();
  });

  it("keeps a selection's anchor", () => {
    const view = open({ anchor: 3, head: 29 });
    collapseRecursively(view);
    expect(view.state.selection.main).toMatchObject({ anchor: 3, head: 19 });
    view.destroy();
  });

  it("leaves the selection out of the transaction when no caret is folded", () => {
    const view = open({ anchor: 3 });
    let selectionSet = false;
    view.dispatch({
      effects: StateEffect.appendConfig.of(
        EditorView.updateListener.of((u) => void (selectionSet ||= u.transactions.some((t) => t.selection))),
      ),
    });
    collapseAll(view);
    expect(folds(view.state)).toHaveLength(2);
    expect(selectionSet).toBe(false);
    view.destroy();
  });
});

describe("expandToLevelEffects", () => {
  const folded = (s: EditorState) => {
    const out: number[] = [];
    foldedRanges(s).between(0, s.doc.length, (a) => void out.push(s.doc.lineAt(a).number));
    return out;
  };

  it("Expand All to Level 1 keeps top-level regions open and folds nested ones", () => {
    let s = make();
    s = s.update({ effects: expandToLevelEffects(s, 1, true) }).state;
    expect(folded(s)).toEqual([2]);
    s = s.update({ effects: expandToLevelEffects(s, 2, true) }).state;
    expect(folded(s)).toEqual([]);
  });

  it("Expand to Level counts from the region around the caret", () => {
    let s = make().update({ selection: { anchor: text.indexOf("y()") } }).state;
    s = s.update({ effects: expandToLevelEffects(s, 1, true) }).state;
    s = s.update({ selection: { anchor: text.indexOf("z()") } }).state;
    expect(folded(s.update({ effects: expandToLevelEffects(s, 2) }).state)).toEqual([]);
  });
});

describe("fold gutter chevrons", () => {
  const doc = ["def f():", '    """doc', "    more", '    """', "    pass"].join("\n");

  it("backendFoldingChanged fires when backend folds arrive, not on selection moves", () => {
    let changed = false;
    const view = new EditorView({
      state: EditorState.create({
        doc,
        extensions: [
          foldingExtension(true),
          // The same predicate the fold gutter's foldingChanged hook uses.
          EditorView.updateListener.of((u) => {
            if (backendFoldingChanged(u)) changed = true;
          }),
        ],
      }),
      parent: document.body,
    });
    view.dispatch({ effects: setBackendFolds.of([{ start_line: 1, end_line: 3, kind: "comment" }]) });
    expect(changed).toBe(true);
    changed = false;
    view.dispatch({ selection: { anchor: 0 } });
    expect(changed).toBe(false);
    view.destroy();
  });

  it("the gutter shows a chevron after backend folds arrive", () => {
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: [foldingExtension(true)] }),
      parent: document.body,
    });
    const markers = () =>
      Array.from(view.dom.querySelectorAll<HTMLElement>(".cm-foldGutter .cm-gutterElement")).map(
        (el) => el.firstElementChild?.className ?? "",
      );
    const before = markers();
    view.dispatch({ effects: setBackendFolds.of([{ start_line: 1, end_line: 3, kind: "comment" }]) });
    const after = markers();
    expect(after.join("|")).not.toBe(before.join("|"));
    view.destroy();
  });
});

describe("fold placeholder chip", () => {
  const doc = ["def f():", '    """doc', "    more", '    """', "    pass"].join("\n");

  function foldedView() {
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: [foldingExtension(true)] }),
      parent: document.body,
    });
    view.dispatch({ effects: setBackendFolds.of([{ start_line: 1, end_line: 3, kind: "comment" }]) });
    return view;
  }

  function folded(view: ReturnType<typeof foldedView>) {
    const out: Array<[number, number]> = [];
    foldedRanges(view.state).between(0, view.state.doc.length, (a, b) => void out.push([a, b]));
    return out;
  }

  function fold(view: ReturnType<typeof foldedView>) {
    const [f] = view.state.field(backendFolds);
    view.dispatch({ effects: foldEffect.of({ from: f!.from, to: f!.to }) });
  }

  it("clicking the chip expands the fold, repeatedly", () => {
    const view = foldedView();
    for (let i = 0; i < 3; i++) {
      fold(view);
      const chip = view.dom.querySelector<HTMLElement>(".cm-foldPlaceholder");
      expect(chip, `iteration ${i}`).not.toBeNull();
      chip!.click();
      expect(folded(view), `iteration ${i}`).toEqual([]);
    }
    view.destroy();
  });

  it("a chip starting inside a comment still expands", () => {
    const view = foldedView();
    const [f] = view.state.field(backendFolds);
    expect(view.state.doc.sliceString(f!.from, f!.from + 3)).toBe('"""');
    fold(view);
    const chip = view.dom.querySelector<HTMLElement>(".cm-foldPlaceholder")!;
    chip.click();
    expect(folded(view)).toEqual([]);
    view.destroy();
  });

  it("the chip swallows mousedown so a caret move cannot replace it before the click", () => {
    const view = foldedView();
    fold(view);
    const chip = view.dom.querySelector<HTMLElement>(".cm-foldPlaceholder")!;
    // A mousedown must not reach the editor: CM turns it into a mouse selection
    // that moves the caret, and the caret change re-runs the inline blame refresh,
    // which rebuilds this line's DOM and detaches the chip between mousedown and
    // click, so the browser drops the click. jsdom cannot reproduce the DOM
    // replacement; this locks the handler contract.
    let reachedEditor = false;
    view.contentDOM.addEventListener("mousedown", () => (reachedEditor = true));
    const event = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    chip.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
    expect(reachedEditor).toBe(false);
    // The click still expands.
    chip.click();
    expect(folded(view)).toEqual([]);
    view.destroy();
  });
});

describe("comment placeholders", () => {
  it("folds JavaScript documentation through the syntax fallback", () => {
    const doc = "/**\n * Adds a user.\n * More detail.\n */\nfunction addUser() {}";
    const view = new EditorView({
      state: EditorState.create({ doc, extensions: [javascript(), foldingExtension(false)] }),
      parent: document.createElement("div"),
    });
    const first = view.state.doc.line(1);
    const range = foldable(view.state, first.from, first.to)!;
    view.dispatch({ effects: foldEffect.of(range) });
    expect(view.dom.querySelector(".cm-line")?.textContent).toBe("/** Adds a user. ...*/");
    view.dom.querySelector<HTMLElement>(".cm-foldPlaceholder")!.click();
    expect(foldedRanges(view.state).size).toBe(0);
    view.dispatch({ effects: setBackendFolds.of([{ start_line: 0, end_line: 3, kind: "comment" }]) });
    view.dispatch({ effects: foldEffect.of(foldable(view.state, first.from, first.to)!) });
    expect(view.dom.querySelector(".cm-line")?.textContent).toBe("/** Adds a user. ...*/");
    view.destroy();
  });

  it.each([
    ["/** Returns the visitor name.\n * This line is folded.\n */\nconst value = 1;", 2, "/**...*/"],
    [
      "/*\n * Ordinary block comment for comparison.\n * It is not a documentation comment.\n */\nconst value = 1;",
      3,
      "/* Ordinary block comment for comparison. ...*/",
    ],
  ])(
    "folds JavaScript block comments like IDEA with the syntax fallback and backend range in %s",
    (doc, endLine, expected) => {
      const view = new EditorView({
        state: EditorState.create({ doc, extensions: [javascript(), foldingExtension(false)] }),
        parent: document.createElement("div"),
      });
      const first = view.state.doc.line(1);
      view.dispatch({ effects: foldEffect.of(foldable(view.state, first.from, first.to)!) });
      expect(view.dom.querySelector(".cm-line")?.textContent).toBe(expected);
      view.dom.querySelector<HTMLElement>(".cm-foldPlaceholder")!.click();
      view.dispatch({ effects: setBackendFolds.of([{ start_line: 0, end_line: endLine, kind: "comment" }]) });
      view.dispatch({ effects: foldEffect.of(foldable(view.state, first.from, first.to)!) });
      expect(view.dom.querySelector(".cm-line")?.textContent).toBe(expected);
      view.destroy();
    },
  );

  function foldComment(doc: string, endLine: number) {
    const state = EditorState.create({ doc, extensions: [foldingExtension(false)] }).update({
      effects: setBackendFolds.of([{ start_line: 0, end_line: endLine, kind: "comment" }]),
    }).state;
    const view = new EditorView({ state, parent: document.createElement("div") });
    const range = view.state.field(backendFolds)[0]!;
    expect(foldable(view.state, view.state.doc.line(1).from, view.state.doc.line(1).to)).toEqual({
      from: range.from,
      to: range.to,
    });
    view.dispatch({ effects: foldEffect.of({ from: range.from, to: range.to }) });
    return { view, range };
  }

  it.each([
    ["/**\n * Adds a user.\n * More detail.\n */", 3, "/** Adds a user. ...*/"],
    ["/** Saves.\n * More detail.\n */", 2, "/**...*/"],
    ["/**ill-formed summary\n * More detail\n */", 2, "/**...*/"],
    ["/**\n * Saves.\n */", 2, "/** Saves. */"],
    ["/** Saves.\n *\n */", 2, "/**...*/"],
    ["/**\n */", 1, "/***/"],
    ["/*\n * Ordinary comment.\n * More detail.\n */", 3, "/* Ordinary comment. ...*/"],
    ["/*\n * Single summary.\n */", 2, "/* Single summary. */"],
    ["/**\n * 添加 😀 用户。\n * 更多说明。\n */", 3, "/** 添加 😀 用户。 ...*/"],
    ["/**\n * Builds `User` data.\n * @return the result\n */", 3, "/** Builds `User` data. ...*/"],
    [
      "/**\n * @param {number} count total\n * @returns {string} label\n */",
      3,
      "/** @param {number} count total ...*/",
    ],
    ["/**\n * @param int $count total\n * @return string label\n */", 3, "/** @param int $count total ...*/"],
    ["/**\n *\n * Late summary.\n */", 3, "/**...*/"],
    ["/// Adds a user.\n/// More detail.", 1, "/// Adds a user. ..."],
    ["///No space.\n///More detail.", 1, "///No space. ..."],
    ["///\n/// Summary.\n///", 2, "/// Summary. ..."],
    ["//! Module docs.\n//! More detail.", 1, "//! Module docs. ..."],
    ['"""Module docs.\nMore detail.\n"""', 2, '"""Module docs. ..."""'],
    ['@doc ~S"""\n  Function docs.\n  More detail.\n  """', 3, '@doc ~S""" Function docs. ..."""'],
  ])("shows the source syntax and summary for %s", (doc, endLine, expected) => {
    const { view } = foldComment(doc, endLine);
    expect(view.dom.querySelector(".cm-line")?.textContent).toBe(expected);
    view.dom.querySelector<HTMLElement>(".cm-foldPlaceholder")!.click();
    expect(foldedRanges(view.state).size).toBe(0);
    view.destroy();
  });

  it.each([
    ["// Ordinary comment.\n// More detail.", 1, "// Ordinary comment.…"],
    ["/// Docs.\n// Ordinary comment.", 1, "/// Docs.…"],
  ])("keeps the existing placeholder for line comments in %s", (doc, endLine, expected) => {
    const { view } = foldComment(doc, endLine);
    expect(view.dom.querySelector(".cm-line")?.textContent).toBe(expected);
    view.destroy();
  });

  it("preserves code following the closing marker", () => {
    const { view, range } = foldComment("/**\n * First.\n * More detail.\n */ int value;", 3);
    expect(view.state.doc.sliceString(range.to)).toBe(" int value;");
    expect(view.dom.querySelector(".cm-line")?.textContent).toBe("/** First. ...*/ int value;");
    view.destroy();
  });

  it("preserves indentation before a documentation comment", () => {
    const { view, range } = foldComment("  /**\n   * Summary.\n   */\n  class A {}", 2);
    expect(range.from).toBe(2);
    expect(view.dom.querySelector(".cm-line")?.textContent).toBe("  /** Summary. */");
    view.destroy();
  });
});

describe("foldChipWidth", () => {
  function editor(doc: string) {
    return new EditorView({
      state: EditorState.create({ doc, extensions: [foldingExtension()] }),
      parent: document.body,
    });
  }

  it("measures a folded chip drawn after the anchor", () => {
    const view = editor("const a = 1\nconst b = 2");
    view.dispatch({ effects: foldEffect.of({ from: view.state.doc.line(1).to, to: view.state.doc.line(2).to }) });
    // jsdom has no layout: the chip's width is faked like the blame tests' hint boxes.
    const chip = view.dom.querySelector(".cm-foldPlaceholder")!;
    chip.getBoundingClientRect = () => ({ width: 18 }) as DOMRect;
    // Production order: the zero-width anchor sits at the fold start, the chip after it.
    const anchor = document.createElement("span");
    chip.before(anchor);
    expect(foldChipWidth(anchor)).toBe(18);
    view.destroy();
  });

  it("includes kept closing text rendered in flow after the folded chip", () => {
    const view = editor("function f({\n  x\n}) {\n  console.log(1)\n}\n");
    const realCreateRange = document.createRange.bind(document);
    document.createRange = () =>
      ({
        selectNodeContents() {},
        getBoundingClientRect: () => ({ width: 30 }) as DOMRect,
      }) as unknown as Range;
    try {
      // Fold from the end of line 1 to the start of `}` on line 3, keeping `}) {` in flow.
      view.dispatch({ effects: foldEffect.of({ from: view.state.doc.line(1).to, to: view.state.doc.line(3).from }) });
      const chip = view.dom.querySelector(".cm-foldPlaceholder")!;
      chip.getBoundingClientRect = () => ({ width: 18 }) as DOMRect;
      const anchor = document.createElement("span");
      chip.before(anchor);
      expect(view.dom.querySelector(".cm-line")?.textContent).toContain("}) {");
      expect(foldChipWidth(anchor)).toBe(48);
    } finally {
      document.createRange = realCreateRange;
      view.destroy();
    }
  });

  it("is zero with no chip on the line, or when the chip precedes the anchor", () => {
    const view = editor("const a = 1\nconst b = 2");
    const other = document.createElement("span");
    view.dom.querySelectorAll(".cm-line")[1]!.append(other);
    expect(foldChipWidth(other)).toBe(0);
    view.dispatch({ effects: foldEffect.of({ from: view.state.doc.line(1).to, to: view.state.doc.line(2).to }) });
    // A chip earlier in the line (mid-line import folds) cannot overlap a later anchor;
    // passing the chip itself as the anchor (nothing precedes itself) is also 0.
    const chip = view.dom.querySelector(".cm-foldPlaceholder")!;
    chip.getBoundingClientRect = () => ({ width: 18 }) as DOMRect;
    const anchor = document.createElement("span");
    chip.after(anchor);
    expect(foldChipWidth(anchor)).toBe(0);
    view.destroy();
  });

  it("is zero when the chip precedes the anchor even with kept closing text after the chip", () => {
    const view = editor("function f({\n  x\n}) {\n  console.log(1)\n}\n");
    const realCreateRange = document.createRange.bind(document);
    document.createRange = () =>
      ({
        selectNodeContents() {},
        getBoundingClientRect: () => ({ width: 30 }) as DOMRect,
      }) as unknown as Range;
    try {
      view.dispatch({ effects: foldEffect.of({ from: view.state.doc.line(1).to, to: view.state.doc.line(3).from }) });
      const chip = view.dom.querySelector(".cm-foldPlaceholder")!;
      chip.getBoundingClientRect = () => ({ width: 18 }) as DOMRect;
      const anchor = document.createElement("span");
      chip.after(anchor);
      expect(foldChipWidth(anchor)).toBe(0);
    } finally {
      document.createRange = realCreateRange;
      view.destroy();
    }
  });
});

it("folds long embedded image payloads without changing the Markdown source", () => {
  const data = "abcd".repeat(100);
  const url = "data:image/png;base64," + data;
  const first = `![a](<${url}>)`;
  const second = `<img alt="b" src="${url}">`;
  const source = [first, second, "```md", first, "```", "![small](data:image/png;base64,YQ==)"].join("\n");
  const state = EditorState.create({ doc: source, extensions: codeFolding() });
  const folded = state.update({ effects: markdownImageFolds(state) }).state;
  const ranges: number[][] = [];
  foldedRanges(folded).between(0, source.length, (from, to) => {
    ranges.push([from, to]);
  });
  const a = first.indexOf(data),
    b = first.length + 1 + second.indexOf(data);
  expect(ranges).toEqual([
    [a, a + data.length],
    [b, b + data.length],
  ]);
  expect(folded.doc.toString()).toBe(source);
});

describe("the caret across a collapse and expand", () => {
  const doc = "function a() {\n  one();\n  two();\n}\nfunction b() {\n  three();\n}";
  const make = (heads: number[]) =>
    new EditorView({
      doc,
      selection: EditorSelection.create(heads.map((h) => EditorSelection.cursor(h))),
      extensions: [javascript(), foldingExtension(), EditorState.allowMultipleSelections.of(true)],
    });
  const inTwo = doc.indexOf("two") + 1;
  const inThree = doc.indexOf("three") + 2;

  it("goes back to where it was when the block is expanded again", () => {
    const view = make([inTwo]);
    try {
      collapseBlock(view);
      expect(view.state.selection.main.head).toBe(doc.indexOf("{") + 1);
      unfoldAtCaret(view);
      expect(view.state.selection.main.head).toBe(inTwo);
    } finally {
      view.destroy();
    }
  });

  it("goes back when the fold is expanded from the gutter", () => {
    const view = make([inTwo]);
    try {
      collapseBlock(view);
      const fold = foldedRanges(view.state).iter();
      view.dispatch({ effects: unfoldEffect.of({ from: fold.from, to: fold.to }) });
      expect(view.state.selection.main.head).toBe(inTwo);
    } finally {
      view.destroy();
    }
  });

  it("stays put after the caret was moved or the document edited", () => {
    const view = make([inTwo]);
    try {
      collapseBlock(view);
      view.dispatch({ selection: { anchor: 0 } });
      view.dispatch({ selection: { anchor: doc.indexOf("{") + 1 } });
      unfoldAtCaret(view);
      expect(view.state.selection.main.head).toBe(doc.indexOf("{") + 1);
      collapseBlock(view);
      view.dispatch({ changes: { from: doc.length, insert: "\n" } });
      unfoldAtCaret(view);
      expect(view.state.selection.main.head).toBe(doc.indexOf("{") + 1);
    } finally {
      view.destroy();
    }
  });

  it("returns each caret to its own block", () => {
    const view = make([inTwo, inThree]);
    try {
      collapseBlock(view);
      expect(view.state.selection.ranges.map((r) => r.head)).toEqual([doc.indexOf("{") + 1, doc.lastIndexOf("{") + 1]);
      unfoldAtCaret(view);
      expect(view.state.selection.ranges.map((r) => r.head)).toEqual([inTwo, inThree]);
    } finally {
      view.destroy();
    }
  });
});
