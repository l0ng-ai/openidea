/**
 * Jinja2 templates: `@codemirror/lang-jinja` (template tags, variables and
 * comments; block folding and indentation; completion of tags, filters and
 * tests) over plain text, or over HTML for `.html.j2` and the like, with
 * `{# #}` comments in the markup too. Finishing a block tag adds its end tag.
 */
import { LanguageSupport, StreamLanguage, indentUnit } from "@codemirror/language";
import { jinja as jinjaSupport } from "@codemirror/lang-jinja";
import { htmlLanguage } from "@codemirror/lang-html";
import { EditorSelection, Prec, Text } from "@codemirror/state";
import { keymap, type EditorView } from "@codemirror/view";
import { editorPrefs } from "@/platform/editorSettings";
import { nextLiveSnippetField } from "./linkedSnippet";
import { templateEndTag, type TemplateTag } from "./templateEndTag";

const JINJA_COMMENT = { block: { open: "{#", close: "#}" } };

// The text between the template tags of a config file, YAML or source: no syntax of its own.
const plainText = new LanguageSupport(
  StreamLanguage.define({
    name: "jinja-text",
    token(stream) {
      stream.skipToEnd();
      return null;
    },
  }),
);

/** Jinja's block tags but for `raw`, with the middle tags each one allows. `trans` is of its i18n extension. */
const BLOCK_TAGS = new Map<string, readonly string[]>([
  ["autoescape", []],
  ["block", []],
  ["call", []],
  ["filter", []],
  ["for", ["else"]],
  ["if", ["elif", "else"]],
  ["macro", []],
  ["set", []],
  ["trans", ["pluralize"]],
  ["with", []],
]);

const STRING = /"(?:\\[^]|[^"\\])*"|'(?:\\[^]|[^'\\])*'/.source;
const COMMENT = /\{#[^]*?(?:#\}|$)/.source;
const OUTPUT = `\\{\\{(?:${STRING}|(?!\\}\\}|\\{%)[^"'])*\\}\\}`;
const TAG = `\\{%[-+]?\\s*(\\w+)((?:${STRING}|(?!%\\}|\\{%)[^"'])*)%\\}`;
const END_RAW = /\{%[-+]?\s*endraw\s*[-+]?%\}/g;

/** The finished tags of `text`, but for those in comments, strings and `raw` blocks. */
function templateTags(text: string): TemplateTag[] {
  const tags: TemplateTag[] = [];
  const pattern = new RegExp(`${COMMENT}|${OUTPUT}|${TAG}`, "g");
  for (let m; (m = pattern.exec(text));) {
    const [, name, rest] = m;
    if (!name) continue;
    const to = pattern.lastIndex;
    // The `=` of a filter's argument, as in `{% set a | f(b=1) %}`, assigns nothing.
    const assigns = name == "set" && /^[^|=]*=/.test(rest!);
    tags.push({ from: m.index, to, name, opens: name == "raw" || (BLOCK_TAGS.has(name) && !assigns) });
    if (name != "raw") continue;
    END_RAW.lastIndex = to;
    const end = END_RAW.exec(text);
    if (end) pattern.lastIndex = end.index;
  }
  return tags;
}

const endTag = templateEndTag({ blocks: BLOCK_TAGS, raw: "raw", tags: templateTags });

/**
 * Enter between a start tag and its end tag puts the caret on an indented line of its own. The tags are read
 * from the text: lang-jinja's tree has errors for `not in`, `is sameas`, `{%+` and an empty `raw`.
 */
function enterInBlock(view: EditorView): boolean {
  const { state } = view;
  const { main, ranges } = state.selection;
  if (state.readOnly || ranges.length > 1 || !main.empty || !editorPrefs().smartKeys.smartIndent) return false;
  const { head } = main;
  if (state.sliceDoc(head - 2, head) != "%}" || state.sliceDoc(head, head + 2) != "{%") return false;
  const tags = templateTags(state.doc.toString());
  const index = tags.findIndex((tag) => tag.to == head);
  const start = tags[index];
  const end = tags[index + 1];
  if (!start?.opens || end?.from != head || end.name != `end${start.name}`) return false;
  // In a live template Enter goes to the next field.
  if (nextLiveSnippetField(view)) return true;
  // A tag can take several lines: the block is indented as the first one.
  const indent = /^[ \t]*/.exec(state.doc.lineAt(start.from).text)![0];
  const inner = indent + state.facet(indentUnit);
  view.dispatch({
    changes: { from: head, insert: Text.of(["", inner, indent]) },
    selection: EditorSelection.cursor(head + 1 + inner.length),
    scrollIntoView: true,
    userEvent: "input",
  });
  return true;
}

const blockTyping = [endTag, Prec.high(keymap.of([{ key: "Enter", run: enterInBlock }]))];

/** A Jinja2 template of any text (Ansible's `nginx.conf.j2`, `values.yaml.j2`). */
export function jinja(): LanguageSupport {
  const support = jinjaSupport({ base: plainText });
  return new LanguageSupport(support.language, [
    support.support,
    blockTyping,
    plainText.language.data.of({ commentTokens: JINJA_COMMENT }),
    support.language.data.of({ commentTokens: JINJA_COMMENT }),
  ]);
}

/** A Jinja2 HTML template (`page.html.j2`, Flask's `base.html.jinja`). */
export function jinjaHtml(): LanguageSupport {
  const support = jinjaSupport(); // HTML is the default base
  return new LanguageSupport(support.language, [
    support.support,
    blockTyping,
    // Markup is commented out with a template comment, which Jinja drops from the page.
    htmlLanguage.data.of({ commentTokens: JINJA_COMMENT }),
    support.language.data.of({ commentTokens: JINJA_COMMENT }),
  ]);
}
