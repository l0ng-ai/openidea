import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { less } from "@codemirror/lang-less";
import { sass } from "@codemirror/lang-sass";
import { EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributedQuickFixes, type EditorDocContext } from "@/editor/api";
import { svelte } from "@/editor/core/cm/svelte";
import { vueLanguage } from "@/editor/core/cm/vue";
import { diagnosticsFor, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { CSS_MISPLACED_IMPORT_INSPECTION as ID, CSS_MISPLACED_IMPORT_PRODUCER } from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { completedSyntaxState } from "@/test/syntax";
import { cssMisplacedImportExtension, misplacedImportFindings } from "./cssMisplacedImport";

const SYNTAX: Record<string, () => Extension> = {
  css,
  less,
  scss: () => sass(),
  sass: () => sass({ indented: true }),
  html: () => html(),
  vue: vueLanguage,
  svelte,
};

function reported(source: string, language = "css"): string[] {
  const state = completedSyntaxState(EditorState.create({ doc: source, extensions: SYNTAX[language]!() }));
  return misplacedImportFindings(state, language).map(({ from, to }) => state.sliceDoc(from, to));
}

const LATE = '@import "late.css";';

describe("misplaced @import rules", () => {
  // Compared with the rules that Chromium and WebKit keep.
  it.each([
    "a {}",
    "a { color: red }",
    "@media print {}",
    "@supports (top: 0) {}",
    "@font-face { font-family: A; src: url(a) }",
    "@keyframes k {}",
    "@-webkit-keyframes k {}",
    "@layer a {}",
    "@layer a.b { p {} }",
    '@import "a.css"; @layer a, b.c;',
    "@layer a.b, c.d;\n@layer e.f;\na {}",
    "@layer a /* x; y */ { p {} /* z */ }",
    "a[b='}'] { content: '{' }",
    '@import "a.css"; @layer a;',
    '@namespace "x";',
    "@page {}",
    "@container (width > 0) {}",
    "@scope (a) {}",
    "@starting-style {}",
    '@property --a { syntax: "*"; inherits: false }',
    "@counter-style c { system: cyclic; symbols: a }",
    "@font-feature-values A {}",
    "@font-palette-values --a {}",
    "@view-transition {}",
    "@position-try --a {}",
    "@function --f() { result: 1 }",
  ])("reports one after %s", (rule) => {
    expect(reported(`${rule}\n${LATE}`)).toEqual([LATE]);
  });

  it.each([
    "",
    "/* a {} */",
    '@charset "utf-8";',
    "@layer a, b;",
    "@layer a.b;",
    "@layer ui, a.b, /* { */ a.c;",
    '@import "a.css";',
    '@charset "utf-8"; @layer a; @import url(a.css) print;',
    "@tailwind base;",
    "@theme {}",
    "@tailwind base; /* a {} */ @config 'a;b{}';",
    "{{ placeholder }}",
    '@import "a.css"; @layer;',
    "@import url(data:text/css;base64,YSB7fQ==);",
    "@custom-media --narrow (width < 600px);",
  ])("leaves one alone after %j", (rule) => {
    expect(reported(`${rule}\n${LATE}`)).toEqual([]);
  });

  it("reports every form of the rule and all that follow", () => {
    const imports = [
      "@import url(a.css);",
      "@import url('b.css') layer(x) print;",
      "@import 'c.css' supports(top: 0);",
    ];
    expect(reported(`a {}\n${imports.join("\n")}`)).toEqual(imports);
  });

  it("leaves unfinished and nested ones alone", () => {
    for (const source of ["a {} @import", "a {} @import ;", 'a {} @import "a.css"', `@media print { ${LATE} }`])
      expect(reported(source), source).toEqual([]);
  });

  it("leaves style sheets alone that Tailwind puts together", () => {
    for (const first of [
      '@import "tailwindcss";',
      "@import 'tailwindcss/theme' layer(theme);",
      "@import url(tailwindcss);",
    ])
      expect(reported(`${first}\na {}\n${LATE}`), first).toEqual([]);
    expect(reported(`@import "tailwindcss-animate.css";\na {}\n${LATE}`)).toEqual([]);
    expect(reported(`@reference "../app.css";\na {}\n${LATE}`)).toEqual([]);
    expect(reported(`@import "./tailwind.css";\na {}\n${LATE}`)).toEqual([LATE]);
  });

  it("leaves Sass and Less alone", () => {
    expect(reported(`a {}\n${LATE}`, "scss")).toEqual([]);
    expect(reported(`a\n  top: 0\n@import "late.css"\n`, "sass")).toEqual([]);
    expect(reported(`a {}\n${LATE}`, "less")).toEqual([]);
  });

  it("checks each style sheet of a markup file on its own", () => {
    const late = `<style>a {} ${LATE}</style>`;
    for (const language of ["html", "vue", "svelte"]) {
      expect(reported(`<style>a {}</style>\n<style>${LATE}</style>`, language), language).toEqual([]);
      expect(reported(late, language), language).toEqual([LATE]);
      expect(reported(late.replace("<style", '<style lang="scss"'), language), language).toEqual([]);
      expect(reported(late.replace("<style", "<style lang='less'"), language), language).toEqual([]);
    }
    expect(reported(late.replace("<style", '<style scoped lang="postcss"'), "vue")).toEqual([LATE]);
  });
});

const PATH = "/p/a.css";
const ctx: EditorDocContext = { doc: 7, path: PATH, language: "css", uiMode: "CSS", readOnly: false, virtual: false };
const views: EditorView[] = [];

const published = (count: number) =>
  vi.waitFor(() => expect(diagnosticsFor(PATH)).toHaveLength(count), { timeout: 2000 });

function mount(doc: string, language = "css") {
  const extensions = [SYNTAX[language]!(), cssMisplacedImportExtension({ ...ctx, language })];
  const view = new EditorView({ state: completedSyntaxState(EditorState.create({ doc, extensions })) });
  views.push(view);
  return view;
}

beforeEach(() => {
  useProject.setState({ project: null, settings: null });
});

afterEach(() => {
  for (const view of views.splice(0)) view.destroy();
  setFileDiagnostics(PATH, CSS_MISPLACED_IMPORT_PRODUCER, []);
});

describe("the misplaced @import inspection in the editor", () => {
  it("publishes the message, range, severity and code", async () => {
    mount(`a {}\n${LATE}\n`);
    await published(1);
    expect(diagnosticsFor(PATH)).toEqual([
      {
        range: { start: { line: 1, col: 0 }, end: { line: 1, col: 19 } },
        severity: "warning",
        message: "Misplaced '@import': browsers ignore it after other rules",
        source: "CSS",
        code: ID,
      },
    ]);
  });

  it.each([
    ["to the start", 'a {}\n@import "x";\n', '@import "x";\na {}\n'],
    ["before a comment", '/* A */\na {}\n@import "x";', '@import "x";\n/* A */\na {}'],
    [
      "after the imports in place",
      '@import "a";\n\na {}\n@import "x";\nb {}\n',
      '@import "a";\n@import "x";\n\na {}\nb {}\n',
    ],
    [
      "after a comment on their line",
      '@import "a"; /* A */\na {}\n@import "x";\n',
      '@import "a"; /* A */\n@import "x";\na {}\n',
    ],
    [
      "after @charset and @layer",
      '@charset "utf-8";\n@layer a;\na {}\n@import "x";\n',
      '@charset "utf-8";\n@layer a;\n@import "x";\na {}\n',
    ],
    ["after nested names in @layer", '@layer a, b.c;\na {}\n@import "x";\n', '@layer a, b.c;\n@import "x";\na {}\n'],
    [
      "after a comment in an import",
      '@import /* c */ "a";\n@custom-media --n (width > 1px);\na {}\n@import "x";\n',
      '@import /* c */ "a";\n@import "x";\n@custom-media --n (width > 1px);\na {}\n',
    ],
    ["out of a line", '@import "a"; a {} @import "x"; b {}', '@import "a";\n@import "x"; a {} b {}'],
    ["with Windows line breaks", 'a {}\r\n@import "x";\r\nb {}', '@import "x";\na {}\nb {}'],
  ])("moves one %s", async (_name, source, expected) => {
    const view = mount(source);
    await published(1);
    const [finding] = misplacedImportFindings(view.state, "css");
    const fixes = contributedQuickFixes(view, finding!.from, finding!.to);
    expect(fixes.map((f) => f.label)).toEqual(["Move '@import' to the top"]);
    await fixes[0]!.run();
    expect(view.state.sliceDoc()).toBe(expected);
    await published(0);
  });

  it.each([0, 1, 2])("moves all of them in order from number %i", async (index) => {
    const view = mount('@import "a";\na {}\n@import "x";\nb {}\n@import "y"\n  print;\n@import "z";');
    await published(3);
    const finding = misplacedImportFindings(view.state, "css")[index]!;
    await contributedQuickFixes(view, finding.from, finding.to)[0]!.run();
    expect(view.state.sliceDoc()).toBe('@import "a";\n@import "x";\n@import "y"\n  print;\n@import "z";\na {}\nb {}\n');
    await published(0);
  });

  it.each([
    ["above @layer, which could change the order of the layers", '@import "a";\n@layer reset, base;\n@import "x";'],
    ["above an @layer block", '@layer reset { a {} }\n@import "x" layer(base);'],
    ["above an @layer in another rule", '@media print { @layer a { p {} } }\n@import "x" layer(b);'],
    ["out of the condition of a template", '{% if x %}\na {}\n@import "x";\n{% endif %}'],
    ["above front matter", '---\n---\na {}\n@import "x";'],
  ])("only reports one that would move %s", (_name, source) => {
    const view = mount(source);
    const [finding] = misplacedImportFindings(view.state, "css");
    expect(finding).toBeDefined();
    expect(contributedQuickFixes(view, finding!.from, finding!.to)).toEqual([]);
  });

  it("offers the fix when @layer comes later", async () => {
    const view = mount('a {}\n@import "x";\n@layer b { a {} }');
    await published(1);
    const [finding] = misplacedImportFindings(view.state, "css");
    expect(contributedQuickFixes(view, finding!.from, finding!.to)).toHaveLength(1);
  });

  it("keeps the indentation of a <style> block", async () => {
    const view = mount('<style>\n  a {}\n  @import "x";\n  @import "y";\n</style>', "html");
    await published(2);
    const [finding] = misplacedImportFindings(view.state, "html");
    await contributedQuickFixes(view, finding!.from, finding!.to)[0]!.run();
    expect(view.state.sliceDoc()).toBe('<style>\n  @import "x";\n  @import "y";\n  a {}\n</style>');
  });
});
