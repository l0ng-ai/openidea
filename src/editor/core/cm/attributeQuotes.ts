/**
 * WebStorm's "Add quotes for attribute value on typing '='": `=` after an attribute name in an
 * HTML or XML tag types `=""` with the caret between the quotes. JSX attributes, whose value
 * depends on the prop's type, are in `lsp/jsxAttrValue.ts`.
 */
import { syntaxTree } from "@codemirror/language";
import { EditorSelection, Prec, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";

/** Svelte and Astro stay out: their values are as often `{expressions}`. */
const LANGUAGES = new Set([
  "html",
  "xml",
  "axaml",
  "uxml",
  "vue",
  "jsp",
  "gsp",
  "django-html",
  "jinja-html",
  "gohtml",
  "twig",
  "freemarker",
  "php",
  "razor",
]);

/** How far back an open `{{` or `{%` is looked for. */
const TEMPLATE_CODE_LIMIT = 2000;

/** Whether an attribute name without a value ends at `pos`. */
function endsAttributeName(state: EditorState, pos: number): boolean {
  if (!/^(?:$|[\s/>])/.test(state.sliceDoc(pos, pos + 1))) return false;
  let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, -1);
  while (node && node.name !== "Attribute") node = node.parent;
  const tag = node?.parent;
  if (!node || !tag || !/Tag$/.test(tag.name)) return false;
  if (!/^[^\s=<>"'{}]+$/.test(state.sliceDoc(node.from, pos))) return false;
  if (/^\s*=/.test(state.sliceDoc(pos, tag.to))) return false;
  // `a <b && c` in a template's code reads as a tag with attributes.
  const before = state.sliceDoc(tag.from, node.from).replace(/"[^"]*"|'[^']*'/g, "");
  if (/&&|\|\||;|\s\?\s/.test(before)) return false;
  return !/\{[{%](?:(?![%}]\})[^])*$/.test(state.sliceDoc(Math.max(0, pos - TEMPLATE_CODE_LIMIT), pos));
}

/** CodeMirror reads the composed text from the DOM shortly after the composition ends. */
const COMPOSITION_SETTLE_MS = 50;

const setJustQuoted = StateEffect.define<boolean>();

/** The quotes went in, and nothing but a composition (a dead key's quote) has followed. */
const justQuoted = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setJustQuoted)) return e.value;
    return value && (tr.isUserEvent("input.type.compose") || (!tr.docChanged && !tr.selection));
  },
});

/** Whether every caret is in a pair that just went in, after `typed`. */
const inNewPair = (state: EditorState, typed = "") =>
  state.field(justQuoted) &&
  state.selection.ranges.every(
    (r) => r.empty && state.sliceDoc(r.head - typed.length - 2, r.head + 1) === `="${typed}"`,
  );

const typeEquals = EditorView.inputHandler.of((view, _from, _to, text, insert) => {
  const { state } = view;
  if (text !== "=" || state.readOnly) return false;
  if (!state.selection.ranges.every((r) => r.empty && endsAttributeName(state, r.head))) return false;
  view.dispatch(insert());
  // On its own, so that Tab knows the pair and steps out of it.
  view.dispatch(
    view.state.changeByRange((r) => ({
      changes: { from: r.head, insert: '""' },
      range: EditorSelection.cursor(r.head + 1),
    })),
    { effects: setJustQuoted.of(true), scrollIntoView: true, userEvent: "input.type" },
  );
  return true;
});

/** Takes in an opening `quote` typed out of habit, `typed` when it is in the text already; a `'` changes the pair. */
function takeOpeningQuote(view: EditorView, quote: string, typed = "") {
  view.dispatch(
    view.state.changeByRange((r) => ({
      changes: { from: r.head - typed.length - 1, to: r.head + 1, insert: quote + quote },
      range: EditorSelection.cursor(r.head - typed.length),
    })),
    { effects: setJustQuoted.of(false), userEvent: "input.type" },
  );
}

const typeOpeningQuote = EditorView.inputHandler.of((view, _from, _to, text, insert) => {
  if ((text !== '"' && text !== "'") || !inNewPair(view.state)) return false;
  // A composed quote goes in as it is, past the closing quote handler; `composeOpeningQuote` has the rest.
  if (view.composing || view.compositionStarted) view.dispatch(insert());
  // Without an edit, which Vim's `.` would repeat.
  else if (text === '"') view.dispatch({ effects: setJustQuoted.of(false) });
  else takeOpeningQuote(view, text);
  return true;
});

/** A dead key composes its quote, which has to stay in the text until the composition ends. */
const composeOpeningQuote = EditorView.domEventHandlers({
  compositionend(_event, view) {
    setTimeout(() => {
      if (!view.dom.isConnected || view.composing) return;
      const quote = ['"', "'"].find((q) => inNewPair(view.state, q));
      if (quote) takeOpeningQuote(view, quote, quote);
    }, COMPOSITION_SETTLE_MS);
  },
});

export function attributeQuotes(language: string | undefined): Extension {
  // The macro recorder has to see the `=` first; the quote has to come before the pairing handlers.
  return LANGUAGES.has(language ?? "")
    ? [justQuoted, Prec.low(typeEquals), Prec.highest(typeOpeningQuote), composeOpeningQuote]
    : [];
}
