import { afterEach, describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { toggleBlockComment, toggleLineComment } from "@codemirror/commands";
import { StreamLanguage, getIndentation, indentUnit } from "@codemirror/language";
import { highlightTree, tagHighlighter, tags as t } from "@lezer/highlight";
import type { DocBackend } from "../backend";
import {
  customFileTypes,
  customLanguageInfo,
  EMPTY_CUSTOM_FILE_TYPE,
  validateCustomFileTypes,
  type CustomFileType,
} from "@/platform/customFileTypes";
import { useProject } from "@/platform/project";
import { customFileTypeMode, customFileTypeParser } from "./customFileType";
import {
  _resetLanguages,
  commentTokens,
  findLanguageDescription,
  languageInfo,
  loadLanguageInfos,
  refreshLanguageInfos,
} from "./languages";

const GROUPS = tagHighlighter([
  { tag: t.keyword, class: "k1" },
  { tag: t.atom, class: "k2" },
  { tag: t.annotation, class: "k3" },
  { tag: t.function(t.definition(t.variableName)), class: "k4" },
  { tag: t.comment, class: "comment" },
  { tag: t.string, class: "string" },
  { tag: t.number, class: "number" },
]);

/** `text:class` of every highlighted token. */
function tokens(change: Partial<CustomFileType>, doc: string): string[] {
  const parser = StreamLanguage.define(customFileTypeParser({ ...EMPTY_CUSTOM_FILE_TYPE, ...change })).parser;
  const out: string[] = [];
  highlightTree(parser.parse(doc), GROUPS, (from, to, cls) => out.push(`${doc.slice(from, to)}:${cls}`));
  return out;
}

const keywords = (...groups: string[][]) => [...groups, [], [], [], []].slice(0, 4);

describe("custom file type highlighting", () => {
  it("colours the four keyword groups apart, whole words only", () => {
    expect(
      tokens({ keywords: [["rule"], ["on"], ["allow"], ["log"]] }, "rule rules on _on allow log(x) éon on1"),
    ).toEqual(["rule:k1", "on:k2", "allow:k3", "log:k4"]);
  });

  it("takes keywords with punctuation or spaces, the longest first, the first group on a tie", () => {
    const groups = keywords(["end", "end if", "#define", "@"], ["foo-bar", "end"]);
    expect(tokens({ keywords: groups }, "end if end endif #define #defined @x foo-bar foo-bars")).toEqual([
      "end if:k1",
      "end:k1",
      "#define:k1",
      "@:k1",
      "foo-bar:k2",
    ]);
  });

  it("matches case only when asked to, also around letters that change length", () => {
    expect(tokens({ keywords: keywords(["Rule"]) }, "rule Rule RULE")).toEqual(["Rule:k1"]);
    expect(tokens({ keywords: keywords(["Rule"]), ignoreCase: true }, "İ rule Rule RULE")).toEqual([
      "rule:k1",
      "Rule:k1",
      "RULE:k1",
    ]);
  });

  it("reads line and block comments, over several lines and unterminated", () => {
    const type = { lineComment: "//", blockCommentStart: "/*", blockCommentEnd: "*/", keywords: keywords(["a"]) };
    expect(tokens(type, "a // a\na /* a\n\na */ a /* a")).toEqual([
      "a:k1",
      "// a:comment",
      "a:k1",
      "/* a:comment",
      "a */:comment",
      "a:k1",
      "/* a:comment",
    ]);
  });

  it("tells a block comment from a line comment that starts the same", () => {
    const lua = { lineComment: "--", blockCommentStart: "--[[", blockCommentEnd: "]]", keywords: keywords(["a"]) };
    expect(tokens(lua, "--[[ a ]] a\n-- a")).toEqual(["--[[ a ]]:comment", "a:k1", "-- a:comment"]);
    const hash = { lineComment: "##", blockCommentStart: "#", blockCommentEnd: "#", keywords: keywords(["a"]) };
    expect(tokens(hash, "# a # a\n## a # a")).toEqual(["# a #:comment", "a:k1", "## a # a:comment"]);
  });

  it("ignores a block comment with one delimiter and needs a word boundary after a word delimiter", () => {
    expect(tokens({ blockCommentStart: "/*", keywords: keywords(["a"]) }, "/* a")).toEqual(["a:k1"]);
    expect(tokens({ lineComment: "REM" }, "REMOVE\nREM x")).toEqual(["REM x:comment"]);
    expect(tokens({ lineComment: "$" }, "$GRID 1\na$b")).toEqual(["$GRID 1:comment", "$b:comment"]);
  });

  it("keeps comments and keywords out of strings, which end with the line", () => {
    const type = { lineComment: "#", keywords: keywords(["a"]) };
    expect(tokens(type, `"# a \\" a" a 'a\na 12 0x1F 3.5 v2`)).toEqual([
      `"# a \\" a":string`,
      "a:k1",
      "'a:string",
      "a:k1",
      "12:number",
      "0x1F:number",
      "3.5:number",
    ]);
  });
});

describe("custom file types as editor languages", () => {
  const previous = useProject.getState();
  const apply = (customFileTypes: unknown) =>
    useProject.setState({ settings: { files: { customFileTypes } } as never });
  const backend = {
    languages: async () => [
      {
        id: "java",
        name: "Java",
        extensions: ["java"],
        uiMode: "Java",
        lineComment: "//",
        blockComment: null,
        indent: null,
      },
    ],
  } as Partial<DocBackend> as DocBackend;

  afterEach(() => {
    useProject.setState(previous, true);
    _resetLanguages();
  });

  it("gives the type a mode that stays the same until the type is edited", () => {
    apply({ "custom-acme": { name: "Acme", keywords: [["rule"]] } });
    const mode = findLanguageDescription("custom-acme", "x.java")!;
    expect(mode.name).toBe("custom-acme");
    apply({ "custom-acme": { name: "Acme", keywords: [["rule"]] }, "custom-b": { name: "B" } });
    expect(findLanguageDescription("custom-acme", "x.java")).toBe(mode);
    apply({ "custom-acme": { name: "Acme", keywords: [["rule", "when"]] } });
    expect(findLanguageDescription("custom-acme", "x.java")).not.toBe(mode);
    apply({});
    expect(customFileTypeMode("custom-acme")).toBeNull();
    expect(customFileTypeMode("constructor")).toBeNull();
  });

  it("comments with the type's delimiters, before and after an edit", async () => {
    apply({ "custom-acme": { name: "Acme", lineComment: ";;", blockCommentStart: "(*", blockCommentEnd: "*)" } });
    await loadLanguageInfos(backend);
    expect(languageInfo("custom-acme")?.name).toBe("Acme");
    const run = (command: typeof toggleLineComment) => {
      let state = EditorState.create({
        doc: "rule a",
        selection: { anchor: 0, head: 6 },
        extensions: commentTokens(languageInfo("custom-acme")),
      });
      command({ state, dispatch: (tr) => (state = tr.state) });
      return state.doc.toString();
    };
    expect(run(toggleLineComment)).toBe(";; rule a");
    expect(run(toggleBlockComment)).toBe("(* rule a *)");
    apply({ "custom-acme": { name: "Acme", lineComment: "%" } });
    await refreshLanguageInfos();
    expect(run(toggleLineComment)).toBe("% rule a");
    expect(run(toggleBlockComment)).toBe("rule a");
  });

  it("indents after an opening bracket and dedents the closing one", () => {
    apply({ "custom-acme": { name: "Acme", lineComment: "#" } });
    const state = EditorState.create({
      doc: "rule a { # {\nx\n}",
      extensions: [
        customFileTypeMode("custom-acme")!.support!,
        commentTokens(customLanguageInfo("custom-acme", customFileTypes()["custom-acme"]!)),
      ],
    });
    expect(getIndentation(state, state.doc.line(2).from)).toBe(state.facet(indentUnit).length);
    expect(getIndentation(state, state.doc.line(3).from)).toBe(0);
  });

  it("drops malformed settings", () => {
    expect(validateCustomFileTypes(null)).toEqual({});
    expect(
      validateCustomFileTypes({
        java: { name: "Mine" },
        "custom-x": { name: 3, keywords: ["no", [" a ", "a", "", 4]], ignoreCase: "yes" },
        "custom-y": "text",
      }),
    ).toEqual({ "custom-x": { ...EMPTY_CUSTOM_FILE_TYPE, name: "custom-x", keywords: [[], ["a"], [], []] } });
  });
});
