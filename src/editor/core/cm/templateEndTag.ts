/** Typing the `%}` of a block tag in a template adds its end tag after the caret (Twig, Jinja2). */
import { EditorSelection, Prec, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";

export interface TemplateTag {
  from: number;
  to: number;
  name: string;
  /** It starts a block: `{% set a %}`, not `{% set a = 1 %}`. */
  opens: boolean;
}

interface TemplateSyntax {
  /** The block tags, but for `raw`, with the middle tags each one allows. */
  blocks: ReadonlyMap<string, readonly string[]>;
  /** The block tag whose content is not parsed: `verbatim`. */
  raw: string;
  /** The tags of a template, but for those in comments and in a `raw` block. */
  tags: (text: string) => TemplateTag[];
}

/**
 * Typing the `}` of a tag's `%}` replaces the `%}` that was paired with its `{%`. A block tag gets its end
 * tag after the caret when it has none, and an end tag typed right before a spare one replaces it.
 */
export function templateEndTag({ blocks, raw, tags: templateTags }: TemplateSyntax): Extension {
  const middleTags = new Set([...blocks.values()].flat());
  const rawStart = new RegExp(`\\{%[-~+]?\\s*${raw}\\b`);
  const isEnd = (name: string) => name == `end${raw}` || (name.startsWith("end") && blocks.has(name.slice(3)));

  /** How many of `tags` are errors: blocks with no end tag, and middle and end tags with no block. */
  function countErrors(tags: readonly TemplateTag[]): number {
    let errors = 0;
    const open: string[] = [];
    for (const { name, opens } of tags) {
      if (opens) open.push(name);
      else if (isEnd(name)) {
        const start = open.lastIndexOf(name.slice(3));
        // The blocks inside the one that ends here have no end tag.
        errors += start < 0 ? 1 : open.length - start - 1;
        if (start >= 0) open.length = start;
      } else if (middleTags.has(name) && !blocks.get(open.at(-1) ?? "")?.includes(name)) errors++;
    }
    return errors + open.length;
  }

  const handler = EditorView.inputHandler.of((view, from, to, text) => {
    const { state } = view;
    if (text != "}" || from != to || state.selection.ranges.length > 1 || state.readOnly) return false;
    if (state.sliceDoc(from - 1, from) != "%") return false;
    const paired = state.sliceDoc(from, from + 2) == "%}" ? 2 : 0;
    const caret = from + 1;
    const doc = `${state.sliceDoc(0, from)}}${state.sliceDoc(from + paired)}`;
    const tags = templateTags(doc);
    const index = tags.findIndex((tag) => tag.to == caret);
    const tag = tags[index];
    if (!tag) return false;

    let end = "";
    let spare = 0;
    const next = tags[index + 1];
    if (tag.opens) {
      const name = `end${tag.name}`;
      const added = { from: caret, to: caret, name, opens: false };
      const closed = [...tags.slice(0, index + 1), added, ...tags.slice(index + 1)];
      // A `raw` block doesn't nest: with another start before the end tag, that one is the other block's.
      const taken = tag.name == raw && rawStart.test(doc.slice(caret, next?.from));
      if (taken || countErrors(closed) < countErrors(tags)) {
        // Written as the start tag is: `{%if` or `{% if`, and `{%-` that trims the text before it.
        const [, open, space] = /^(\{%[-~]?)\+?(\s?)/.exec(doc.slice(tag.from))!;
        // The content of a `raw` block is kept as it is, not trimmed.
        const start = tag.name == raw ? "{%" : open;
        end = space ? `${start} ${name} %}` : `${start}${name}%}`;
      }
    } else if (isEnd(tag.name) && next?.from == caret && next.name == tag.name) {
      if (countErrors(tags.filter((other) => other != next)) < countErrors(tags)) spare = next.to - next.from;
    }
    if (!end && !spare && !paired) return false;
    view.dispatch({
      changes: { from, to: from + paired + spare, insert: `}${end}` },
      selection: EditorSelection.cursor(caret),
      scrollIntoView: true,
      userEvent: "input.type",
    });
    return true;
  });
  // Before the handler that steps over a closing bracket.
  return Prec.high(handler);
}
