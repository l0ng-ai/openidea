import { afterEach, describe, expect, it } from "vitest";
import { closeBrackets, insertBracket } from "@codemirror/autocomplete";
import { history, undo } from "@codemirror/commands";
import { java } from "@codemirror/lang-java";
import { javascript } from "@codemirror/lang-javascript";
import { EditorSelection, EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { validateEditorExtras, type EditorExtras } from "@/platform/editorSettings";
import { prefsExtension } from "./prefs";

const views: EditorView[] = [];
afterEach(() => views.splice(0).forEach((v) => v.destroy()));

function show(v: EditorView): string {
  let out = v.state.doc.toString();
  for (const r of [...v.state.selection.ranges].reverse()) out = out.slice(0, r.head) + "|" + out.slice(r.head);
  return out;
}

/** An editor with the default settings, `|` marking the carets, after typing `chars`. */
function type(
  text: string,
  chars = ">",
  {
    language = "java",
    smartKeys = {},
    extra = [],
  }: { language?: string; smartKeys?: Partial<EditorExtras["smartKeys"]>; extra?: Extension } = {},
): EditorView {
  const parts = text.split("|");
  const carets = parts.slice(0, -1).map((_, i) => EditorSelection.cursor(parts.slice(0, i + 1).join("").length));
  const v = new EditorView({
    state: EditorState.create({
      doc: parts.join(""),
      selection: EditorSelection.create(carets),
      extensions: [
        EditorState.allowMultipleSelections.of(true),
        language === "java" ? java() : javascript(),
        history(),
        closeBrackets(),
        prefsExtension({
          prefs: validateEditorExtras({ smartKeys }),
          path: "",
          showWhitespace: false,
          hardWrapAt: 120,
          readOnly: false,
          language,
        }),
        extra,
      ],
    }),
  });
  views.push(v);
  for (const ch of chars) {
    const r = v.state.selection.main;
    const insert = () => v.state.update(v.state.replaceSelection(ch), { userEvent: "input.type" });
    if (!v.state.facet(EditorView.inputHandler).some((h) => h(v, r.from, r.to, ch, insert)))
      v.dispatch(insertBracket(v.state, ch) ?? insert());
  }
  return v;
}

const typed = (...args: Parameters<typeof type>) => show(type(...args));
/** A Javadoc comment with `line` as its text. */
const doc = (line: string) => `/**\n * ${line}\n */\nclass A {}`;

describe("closing an HTML tag in a Javadoc comment", () => {
  it("adds the closing tag after the caret", () => {
    expect(typed(doc("|"), "<b>")).toBe(doc("<b>|</b>"));
    expect(typed(doc("|"), "<b>x")).toBe(doc("<b>x|</b>"));
    expect(typed(doc("a <code| b"))).toBe(doc("a <code>|</code> b"));
    expect(typed("/** <em| */\nclass A {}")).toBe("/** <em>|</em> */\nclass A {}");
    expect(typed(doc("H<sub|"))).toBe(doc("H<sub>|</sub>"));
    expect(typed(doc("<PRE|"))).toBe(doc("<PRE>|</PRE>"));
  });

  it("leaves the attributes out of it", () => {
    expect(typed(doc('<a href="https://example.com/a?b=1"|'))).toBe(doc('<a href="https://example.com/a?b=1">|</a>'));
    expect(typed(doc("<table border=1 summary='x y' |"))).toBe(doc("<table border=1 summary='x y' >|</table>"));
    // Still inside the attribute's value.
    expect(typed(doc('<a title="x|'))).toBe(doc('<a title="x>|'));
  });

  it("is not confused by a `/*` in the text", () => {
    expect(typed(doc("files src/*.java are <b|"))).toBe(doc("files src/*.java are <b>|</b>"));
  });

  it("is undone with the `>`", () => {
    const v = type(doc("<b|"));
    undo(v);
    expect(show(v)).toBe(doc("<b|"));
  });

  it("closes a tag at every caret, and only types the rest", () => {
    expect(typed(doc("<b| <i| 1 |"))).toBe(doc("<b>|</b> <i>|</i> 1 >|"));
  });

  it("closes nothing after an element without content, a closing or an empty tag", () => {
    for (const tag of ["<br", "<hr", "<img src='a.png'", "</b", "<p/", "<!--", "<", "x ", "a <b && c "])
      expect(typed(doc(`${tag}|`))).toBe(doc(`${tag}>|`));
  });

  it("keeps a closing tag that is there already", () => {
    expect(typed(doc("<b|bold</b> and <b>more</b>"))).toBe(doc("<b>|bold</b> and <b>more</b>"));
    expect(typed(doc("<b| and <b>more</b>"))).toBe(doc("<b>|</b> and <b>more</b>"));
  });

  it("finds the closing tag on a later line", () => {
    expect(typed(doc("<ul|\n *   <li>a</li>\n * </ul>"))).toBe(doc("<ul>|\n *   <li>a</li>\n * </ul>"));
    // The `</ul>` below closes the outer list.
    expect(typed(doc("<ul>\n * <li><ul|\n * </ul>"))).toBe(doc("<ul>\n * <li><ul>|</ul>\n * </ul>"));
    expect(typed(doc("<ul|\n * <ul>\n * </ul>"))).toBe(doc("<ul>|</ul>\n * <ul>\n * </ul>"));
    // An earlier paragraph or item without its optional closing tag, and text that is not HTML.
    expect(typed(doc("<p>intro\n * <p|second</p>"))).toBe(doc("<p>intro\n * <p>|second</p>"));
    expect(typed(doc("<li>a\n * <li|b</li>"))).toBe(doc("<li>a\n * <li>|b</li>"));
    expect(typed(doc("{@code <b>} then <b|bold</b>"))).toBe(doc("{@code <b>} then <b>|bold</b>"));
    expect(typed(doc("<i| {@code </i>}"))).toBe(doc("<i>|</i> {@code </i>}"));
    // Another comment's.
    expect(typed(`${doc("<b|")}\n${doc("x</b>")}`)).toBe(`${doc("<b>|</b>")}\n${doc("x</b>")}`);
  });

  it("leaves generics and type parameters alone", () => {
    for (const text of [
      "List<String",
      "Map<S",
      "the <T",
      "the source type <S",
      "Collections.<S",
      "Map.<TR",
      "@param <A",
      "@param <TR",
      "Map<A, B",
    ])
      expect(typed(doc(`${text}|`))).toBe(doc(`${text}>|`));
    expect(typed("/** @param <A| */\nclass X<A> {}")).toBe("/** @param <A>| */\nclass X<A> {}");
    expect(typed(doc("@param a the <b|"))).toBe(doc("@param a the <b>|</b>"));
  });

  it("types `>` in an inline tag, whose text is not HTML", () => {
    expect(typed(doc("{@code <b|}"))).toBe(doc("{@code <b>|}"));
    expect(typed(doc("{@code if (a) { x } <b|}"))).toBe(doc("{@code if (a) { x } <b>|}"));
    expect(typed(doc("{@snippet :\n * <b|\n * }"))).toBe(doc("{@snippet :\n * <b>|\n * }"));
    expect(typed(doc("{@code x} <b|"))).toBe(doc("{@code x} <b>|</b>"));
  });

  it("only works in Javadoc comments", () => {
    for (const text of [
      "/* <b| */",
      "/**/ // <b|",
      "// <b|",
      'class A { String s = "<b|"; }',
      'class A { String s = "/** <b|"; }',
    ])
      expect(typed(text)).toBe(text.replace("|", ">|"));
    expect(typed(doc("<b|"), ">", { language: "javascript" })).toBe(doc("<b>|"));
  });

  it("lets a macro being recorded see the `>`", () => {
    const seen: string[] = [];
    const recorder = EditorView.inputHandler.of((_view, _from, _to, text) => {
      seen.push(text);
      return false;
    });
    expect(typed(doc("|"), "<b>", { extra: recorder })).toBe(doc("<b>|</b>"));
    expect(seen).toEqual(["<", "b", ">"]);
  });

  it("is off with its setting", () => {
    expect(typed(doc("<b|"), ">", { smartKeys: { closeJavadocTags: false } })).toBe(doc("<b>|"));
  });
});
