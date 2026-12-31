import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { less } from "@codemirror/lang-less";
import { sass } from "@codemirror/lang-sass";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedIntentions, contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { svelte } from "@/editor/core/cm/svelte";
import { vueLanguage } from "@/editor/core/cm/vue";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { CSS_REDUNDANT_UNIT_INSPECTION as ID, CSS_REDUNDANT_UNIT_PRODUCER } from "@/platform/inspections";
import type { Settings } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { cssRedundantUnitExtension, redundantUnitFindings } from "./cssRedundantUnit";

const SYNTAX: Record<string, () => Extension> = {
  css,
  less,
  scss: () => sass(),
  sass: () => sass({ indented: true }),
  html: () => html(),
  vue: vueLanguage,
  svelte,
};

/** `source` with every reported unit removed. */
function fixed(source: string, language = "css"): string {
  const state = completedSyntaxState(EditorState.create({ doc: source, extensions: SYNTAX[language]!() }));
  const changes = redundantUnitFindings(state, language).map(({ unit, to }) => ({ from: unit, to }));
  return state.update({ changes }).state.sliceDoc();
}

/** The same for declarations in a rule. */
const inRule = (declarations: string, language = "css") =>
  fixed(`a { ${declarations} }`, language).slice("a { ".length, -" }".length);

describe("zero lengths with a unit", () => {
  it.each([
    ["margin: 0px", "margin: 0"],
    ["margin:0px 1px 0em auto;", "margin:0 1px 0 auto;"],
    ["top: 0PX!important", "top: 0!important"],
    ["top: 0.0rem; left: .0vh", "top: 0.0; left: .0"],
    ["width: 0dvw; height: 0cqmin; inset: 0Q", "width: 0; height: 0; inset: 0"],
    ["box-shadow: 0px 0px 3px red, inset 0px 1px blue", "box-shadow: 0 0 3px red, inset 0 1px blue"],
    ["transform: translate(0px, -50%) rotate(0deg)", "transform: translate(0, -50%) rotate(0deg)"],
    ["grid-template-columns: repeat(2, minmax(0px, 1fr))", "grid-template-columns: repeat(2, minmax(0, 1fr))"],
    ["background: linear-gradient(red 0px, blue 9px)", "background: linear-gradient(red 0, blue 9px)"],
    ["flex-basis: 0px", "flex-basis: 0"],
    ["margin: var(--a) 0px", "margin: var(--a) 0"],
  ])("removes the unit in %s", (source, expected) => {
    for (const language of ["css", "scss", "less"]) expect(inRule(source, language), language).toBe(expected);
  });

  it.each([
    ["another number", "margin: 10px 0.5px 1.0em 00.1px"],
    ["a zero without a unit", "margin: 0"],
    ["other kinds of units", "width: 0%; transition: all 0s 0ms; rotate: 0deg; grid-template-rows: 0fr"],
    ["a custom property", "--gap: 0px"],
    ["math functions", "width: calc(0px + 1em); height: max(0px, 1vh); top: clamp(0px, 1vw, 2px)"],
    ["a function in calc()", "width: calc(1px * (0px + 2px))"],
    ["a fallback", "width: var(--w, 0px); top: env(safe-area-inset-top, 0px)"],
    ["the flex shorthand", "flex: 0px; flex: 1 0px; flex: 1 1 0px; -webkit-flex: 1 1 0px; -ms-flex: 1 1 0px"],
    ["a property where browsers need the unit", "overflow-clip-margin: 0px"],
    ["properties where 0 is a number", "line-height: 0px; tab-size: 0px; border-image-width: 0px; font: 0px/0px a"],
    ["a hack for old browsers", "width: 0px\\9"],
    ["text", 'content: "0px"; /* margin: 0px */ background: url(0px)'],
  ])("leaves %s alone", (_name, source) => {
    for (const language of ["css", "scss", "less"]) expect(inRule(source, language), language).toBe(source);
  });

  it("leaves conditions, descriptors and CSS Modules exports alone", () => {
    for (const source of [
      "@media (min-width: 0px) { a { color: red } }",
      "@container (width > 0px) { a { color: red } }",
      "@supports (top: 0px) { a { color: red } }",
      '@property --a { syntax: "<length>"; inherits: false; initial-value: 0px }',
      "@function --gap() { result: 0px }",
      ":export { gap: 0px }",
      "a { $gap: 0px; }",
    ])
      expect(fixed(source)).toBe(source);
  });

  it("leaves Sass variables, arithmetic, maps and arguments alone", () => {
    for (const source of [
      "$gap: 0px;",
      "a { $gap: 0px; }",
      "$map: (top: 0px, left: 0px);",
      "a { width: 0px + $x; width: 0px+1px; width: $x + 0px; width: (0px); width: 0px -$x; }",
      "a { width: spacing(0px); width: math.div(0px, 2); width: if($a, 0px, 1px); }",
      "a { width: 0px#{$x}; width: #{$x}0px; }",
      "a { @include size(0px, $h: 0px); }",
      "@function f($a: 0px) { @return 0px; }",
      "@function inset($v) { @return calc(#{$v} + 1px); } a { width: inset(0px); }",
    ])
      expect(fixed(source, "scss"), source).toBe(source);
  });

  it("leaves Less variables, arithmetic, detached rulesets and arguments alone", () => {
    for (const source of [
      "@gap: 0px;",
      "a { .size(0px); width: 0px + @x; width: (0px + 1px); width: ~'0px'; }",
      "@map: { top: 0px };",
      "each({ a: 0px; b: 4px }, { .p-@{key} { width: calc(@value + 1px) } });",
      "#lib { gap: 0px } a { width: calc(#lib[gap] + 1px) }",
      ".m() { gap: 0px } a { width: calc(.m[$gap] + 1px) }",
      "a { width: 0px; height: calc($width + 1px) }",
    ])
      expect(fixed(source, "less"), source).toBe(source);
  });

  it("reads nested rules, indented Sass and the styles of markup files", () => {
    expect(fixed("a { &:hover { top: 0px } @media print { top: 0px } }", "scss")).toBe(
      "a { &:hover { top: 0 } @media print { top: 0 } }",
    );
    expect(fixed("a\n  top: 0px\n  .b\n    margin: 0px 1px\n", "sass")).toBe("a\n  top: 0\n  .b\n    margin: 0 1px\n");
    expect(fixed('<style>a { top: 0px }</style>\n<p style="top: 0px">0px</p>', "html")).toBe(
      '<style>a { top: 0 }</style>\n<p style="top: 0">0px</p>',
    );
    expect(fixed('<style lang="scss">\na { b { top: 0px } }\n</style>', "vue")).toContain("b { top: 0 }");
    expect(fixed("<p>0px</p>\n<style>\na { top: 0px }\n</style>", "svelte")).toBe(
      "<p>0px</p>\n<style>\na { top: 0 }\n</style>",
    );
  });
});

const PATH = "/p/a.css";
const ctx: EditorDocContext = { doc: 7, path: PATH, language: "css", uiMode: "CSS", readOnly: false, virtual: false };
const views: EditorView[] = [];

const reported = (count = 1) => vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });

function mount(doc: string, extra: Extension = []) {
  const view = new EditorView({
    state: completedSyntaxState(
      EditorState.create({ doc, extensions: [css(), cssRedundantUnitExtension(ctx), extra] }),
    ),
  });
  views.push(view);
  return view;
}

const setInspections = (overrides: Record<string, unknown>) => {
  const inspections = { profile: "default", default: overrides, project: {}, ideProfiles: {}, projectProfiles: {} };
  useProject.setState({ settings: { inspections } as unknown as Settings });
};

beforeEach(() => {
  useProject.setState({ project: null, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, CSS_REDUNDANT_UNIT_PRODUCER, []);
  useProject.setState({ project: null, settings: null });
});

describe("the redundant measure unit inspection in the editor", () => {
  it("publishes the message, range, severity and code", async () => {
    mount("a {\n  margin: 0px;\n}\n");
    await reported();
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 1, col: 10 }, end: { line: 1, col: 13 } },
        severity: "warning",
        message: "Redundant measure unit",
        source: "CSS",
        code: ID,
      },
    ]);
  });

  it("checks again when the syntax tree comes after the editor opened", async () => {
    const language = new Compartment();
    const view = new EditorView({
      doc: "a { margin: 0px }",
      extensions: [language.of([]), cssRedundantUnitExtension(ctx)],
    });
    views.push(view);
    expect(diagnosticsFor(PATH)).toEqual([]);
    view.dispatch({ effects: language.reconfigure(css()) });
    await reported();
  });

  it("removes the unit at the caret and leaves the others", async () => {
    const view = mount("a { margin: 0px 0em }");
    await reported(2);
    expect(contributedIntentions(view)).toEqual([]);
    view.dispatch({ selection: { anchor: 13 } });
    const actions = contributedIntentions(view);
    expect(actions.map((a) => a.label)).toEqual(["Remove unit"]);
    await actions[0]!.run();
    expect(view.state.sliceDoc()).toBe("a { margin: 0 0em }");
    await reported(1);
    expect(contributedQuickFixes(view, 14, 17).map((f) => f.label)).toEqual(["Remove unit"]);
  });

  it("does not apply a fix after the document or the profile changed", async () => {
    const view = mount("a { top: 0px }");
    await reported();
    const [stale] = contributedQuickFixes(view, 9, 12);
    view.dispatch({ changes: { from: 0, insert: "b, " } });
    await stale!.run();
    expect(view.state.sliceDoc()).toBe("b, a { top: 0px }");
    await vi.waitFor(() => expect(contributedQuickFixes(view, 12, 15)).toHaveLength(1), { timeout: 2000 });
    const [off] = contributedQuickFixes(view, 12, 15);
    setInspections({ [ID]: { enabled: false } });
    await off!.run();
    expect(view.state.sliceDoc()).toBe("b, a { top: 0px }");
    await reported(0);
    expect(contributedQuickFixes(view, 12, 15)).toEqual([]);
  });

  it("offers no fix in a read-only editor", async () => {
    const view = mount("a { top: 0px }", EditorState.readOnly.of(true));
    await reported();
    expect(contributedQuickFixes(view, 9, 12)).toEqual([]);
  });

  it("clears its problems when the editor closes", async () => {
    const view = mount("a { top: 0px }");
    await reported();
    views.splice(0);
    view.destroy();
    expect(diagnosticsFor(PATH)).toEqual([]);
  });

  it("only applies to editable files with style sheet code", () => {
    for (const language of ["css", "scss", "sass", "less", "html", "vue", "svelte"])
      expect(cssRedundantUnitExtension({ ...ctx, language }), language).not.toEqual([]);
    for (const patch of [{ language: "typescript" }, { virtual: true }, { readOnly: true }, { doc: -1 }])
      expect(cssRedundantUnitExtension({ ...ctx, ...patch })).toEqual([]);
  });
});
