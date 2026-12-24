import { afterEach, describe, expect, it } from "vitest";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ensureSyntaxTree, type LanguageSupport } from "@codemirror/language";
import type { EditorSettings } from "@/platform/ipc";
import { commentBlock, commentLine } from "./comments";
import { findLanguageDescription, loadSupport } from "./languages";
import { baseExtensions, type SetupOptions } from "./setup";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

const SLASH: [string, string] = ["/*", "*/"];
const MARKUP: [string, string] = ["<!--", "-->"];
const load = async (path: string) => (await loadSupport(findLanguageDescription(null, path)!))!;
const LANGUAGES: Record<string, { language: LanguageSupport; line?: string; block: [string, string] }> = {
  css: { language: await load("a.css"), block: SLASH },
  java: { language: await load("a.java"), line: "//", block: SLASH },
  typescriptreact: { language: await load("a.tsx"), line: "//", block: SLASH },
  rust: { language: await load("a.rs"), line: "//", block: SLASH },
  html: { language: await load("a.html"), block: MARKUP },
  xml: { language: await load("a.xml"), block: MARKUP },
};

/** An editor on `text`, with `|` as a caret or `«…»` as the selection. */
function editor(id: string, text: string) {
  const { language, line, block } = LANGUAGES[id]!;
  const caret = text.indexOf("|");
  const from = caret >= 0 ? caret : text.indexOf("«");
  const to = caret >= 0 ? caret : text.indexOf("»") - 1;
  const v = new EditorView({
    doc: text.replace(/[|«»]/g, ""),
    selection: EditorSelection.range(from, to),
    extensions: baseExtensions({
      ctx: { doc: 1, path: "a.txt", language: id, uiMode: null, readOnly: false },
      settings: {} as unknown as EditorSettings,
      info: { id, lineComment: line ?? null, blockComment: block } as unknown as SetupOptions["info"],
      language,
      docLength: text.length,
      contributions: [],
    }),
    parent: document.body,
  });
  views.push(v);
  ensureSyntaxTree(v.state, v.state.doc.length, 5000);
  return v;
}

/** `text` after `command`; the command run again must take the comment back out. */
function toggled(id: string, text: string, command: typeof commentLine) {
  const v = editor(id, text);
  const original = v.state.doc.toString();
  const selected = v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to);
  expect(command(v)).toBe(true);
  const commented = v.state.doc.toString();
  ensureSyntaxTree(v.state, v.state.doc.length, 5000);
  command(v);
  expect(v.state.doc.toString()).toBe(original);
  expect(v.state.sliceDoc(v.state.selection.main.from, v.state.selection.main.to)).toBe(selected);
  return commented;
}

describe("a block comment around text with a comment in it", () => {
  it.each([
    ["css", "a {\n  |color: red; /* x */\n}", "a {\n  /* color: red; /* x *//*/ */\n}"],
    ["css", "a {\n«  color: red; /* x */\n  top: 0;\n»}", "a {\n  /* color: red; /* x *//*/\n  top: 0; */\n}"],
    ["html", "<b>\n  |<p>a</p> <!-- x -->\n</b>", "<b>\n  <!-- <p>a</p> &lt;!&ndash; x &ndash;&gt; -->\n</b>"],
    ["xml", "<b>\n«  <p/> <!-- x -->\n  <q/>\n»</b>", "<b>\n  <!-- <p/> &lt;!&ndash; x &ndash;&gt;\n  <q/> -->\n</b>"],
    ["html", "<style>\n|a { top: 0 } /* x */\n</style>", "<style>\n/* a { top: 0 } /* x *//*/ */\n</style>"],
  ])("%s, ⌘/: %j", (id, text, expected) => {
    expect(toggled(id, text, commentLine)).toBe(expected);
  });

  it.each([
    ["java", "int a = «1 /* x */ + 2»;", "int a = /* 1 /* x *//*/ + 2 */;"],
    ["java", "f(«a /* x */»);", "f(/* a /* x *//*/ */);"],
    ["java", "f(«a /* x */ + b /* y */ + c»);", "f(/* a /* x *//*/ + b /* y *//*/ + c */);"],
    ["java", "f(«a /* x *//* y */ + c»);", "f(/* a /* x *//*//* y *//*/ + c */);"],
    ["typescriptreact", 'f(«"src/**/*.ts"»);', 'f(/* "src/**//*/*.ts" */);'],
    ["typescriptreact", "const a = <p>«<b/>{/* x */}<i/>»</p>;", "const a = <p>{/* <b/>{/* x *//*/}<i/> */}</p>;"],
    ["typescriptreact", "const a = («<p>{/* x */}</p>»);", "const a = (/* <p>{/* x *//*/}</p> */);"],
    ["typescriptreact", "const a = <p>«{/* x */} <b/> t»</p>;", "const a = <p>{/* {/* x *//*/} <b/> t */}</p>;"],
    ["typescriptreact", "const a = <p>«{f(/* x */)}»</p>;", "const a = <p>{/* {f(/* x *//*/)} */}</p>;"],
    ["html", "<b>«<i/><!-- x -->»</b>", "<b><!-- <i/>&lt;!&ndash; x &ndash;&gt; --></b>"],
  ])("%s, ⌘⇧/: %j", (id, text, expected) => {
    expect(toggled(id, text, commentBlock)).toBe(expected);
  });

  it("leaves nested comments alone in a language that has them", () => {
    expect(toggled("rust", "f(«a /* x */ + b»);", commentBlock)).toBe("f(/* a /* x */ + b */);");
  });

  it.each([
    ["java", "/* a *//* b */"],
    ["java", "/* see src/* *//* b */"],
    ["html", "<!-- a &ndash;&gt; --> <b>live</b> <!-- y -->"],
  ])("%s: does not merge separate comments: %j", (id, text) => {
    const v = editor(id, `«${text}»`);
    commentBlock(v);
    expect(v.state.doc.toString()).toBe(text);
  });

  it.each([
    ["java", 'f("**/a")', '/* f("**//*/a") */'],
    ["typescriptreact", "s.replace(/\\s*/, '')", "/* s.replace(/\\s*//*/, '') */"],
    ["html", "<a>Next &ndash;&gt;</a>", "<!-- <a>Next &amp;ndash;&gt;</a> -->"],
    ["html", "<i/><!--[if !IE]><!-->", "<!-- <i/>&lt;!&ndash;[if !IE]>&lt;!&ndash;> -->"],
    ["html", "&amp;lt;!&ndash;&gt;", "<!-- &amp;amp;lt;!&ndash;&gt; -->"],
  ])("%s: takes tokens out of comments back too: %j", (id, text, expected) => {
    expect(toggled(id, `«${text}»`, commentBlock)).toBe(expected);
  });

  it.each([
    ["only the inner comment", "/* a /* «x» *//*/ + c */", "/* a x + c */"],
    ["a comment gofmt has spaced", "«/* a /* x */ /*/ + c */»", "a /* x */ + c"],
  ])("takes out %s", (_, text, expected) => {
    const v = editor("java", text);
    commentBlock(v);
    expect(v.state.doc.toString()).toBe(expected);
  });

  it("keeps selections that touch apart", () => {
    const text = "f(a, b /* y */);";
    const v = editor("java", `|${text}`);
    v.dispatch({ selection: EditorSelection.create([EditorSelection.range(2, 3), EditorSelection.range(14, 3)]) });
    commentBlock(v);
    expect(v.state.doc.toString()).toBe("f(/* a *//* , b /* y *//*/ */);");
    expect(v.state.selection.ranges.map((r) => v.state.sliceDoc(r.from, r.to))).toEqual(["a", ", b /* y *//*/"]);
    commentBlock(v);
    expect(v.state.doc.toString()).toBe(text);
  });

  it("comments every selected range on its own", () => {
    const v = editor("java", "«a /* x */»; b;");
    v.dispatch({ selection: EditorSelection.create([v.state.selection.main, EditorSelection.range(11, 12)]) });
    commentBlock(v);
    expect(v.state.doc.toString()).toBe("/* a /* x *//*/ */; /* b */;");
    commentBlock(v);
    expect(v.state.doc.toString()).toBe("a /* x */; b;");
  });
});
