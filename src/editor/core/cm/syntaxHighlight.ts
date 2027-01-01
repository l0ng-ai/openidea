/**
 * Backend/tree-sitter highlighting (`doc_highlights`) for languages without a
 * CodeMirror mode (Elixir, ...) or a mode it supplements (Kotlin, Shell, Unity YAML): backend kinds → Lezer tags, so the colours
 * come from the same highlight style and Color Scheme settings as Lezer
 * highlighting. Refreshed with folding; in between, marks are mapped through
 * the changes.
 */
import { Prec, StateEffect, StateField, type EditorState } from "@codemirror/state";
import { Decoration, EditorView, type DecorationSet } from "@codemirror/view";
import { highlightingFor } from "@codemirror/language";
import { tags as t, type Tag } from "@lezer/highlight";
import {
  parameter,
  scalaClass,
  scalaDocCommentTag,
  scalaEnum,
  scalaEnumEntry,
  scalaImplicitParameter,
  scalaLocalVariable,
  scalaObject,
  scalaPatternVariable,
  scalaTrait,
  scalaTypeAlias,
  scalaTypeParameter,
  scalaVal,
  scalaVar,
  shellCommand,
} from "./highlight";
import { previewHighlights } from "./renderLineContent";
import type { SyntaxHighlightKind, SyntaxHighlights } from "@/platform/ipc";

export const SYNTAX_TAGS: Record<SyntaxHighlightKind, Tag> = {
  keyword: t.keyword,
  string: t.string,
  stringSpecial: t.special(t.string),
  escape: t.escape,
  regexp: t.regexp,
  atom: t.atom,
  number: t.number,
  constant: t.constant(t.variableName),
  comment: t.comment,
  docComment: t.docComment,
  function: t.function(t.definition(t.variableName)),
  functionCall: t.function(t.variableName),
  builtin: t.standard(t.variableName),
  type: t.typeName,
  namespace: t.namespace,
  parameter,
  variable: t.variableName,
  selfVariable: t.self,
  property: t.propertyName,
  attribute: t.annotation,
  macro: t.macroName,
  label: t.labelName,
  tag: t.tagName,
  operator: t.operator,
  punctuation: t.punctuation,
  command: shellCommand,
  class: scalaClass,
  trait: scalaTrait,
  object: scalaObject,
  enum: scalaEnum,
  enumEntry: scalaEnumEntry,
  typeAlias: scalaTypeAlias,
  typeParameter: scalaTypeParameter,
  val: scalaVal,
  var: scalaVar,
  localVariable: scalaLocalVariable,
  patternVariable: scalaPatternVariable,
  implicitParameter: scalaImplicitParameter,
  docCommentTag: scalaDocCommentTag,
};

export const setSyntaxHighlights = StateEffect.define<SyntaxHighlights>();

/** Marks for the backend colours `h` of a text of length `len`. */
export function highlightMarks(state: EditorState, h: SyntaxHighlights, len: number): DecorationSet {
  const marks = h.kinds.map((k) => {
    const cls = highlightingFor(state, [SYNTAX_TAGS[k]]);
    return cls ? Decoration.mark({ class: cls }) : null;
  });
  const ranges = [];
  for (let i = 0; i + 2 < h.data.length; i += 3) {
    const from = h.data[i]!;
    const to = Math.min(h.data[i + 1]!, len);
    const mark = marks[h.data[i + 2]!];
    if (mark && from < to) ranges.push(mark.range(from, to));
  }
  return Decoration.set(ranges, true);
}

export const syntaxHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    for (const e of tr.effects)
      if (e.is(setSyntaxHighlights)) return highlightMarks(tr.state, e.value, tr.state.doc.length);
    return tr.docChanged ? deco.map(tr.changes) : deco;
  },
  provide: (f) => [
    Prec.high(EditorView.decorations.from(f)),
    // Low, so semantic and plugin marks stay inside these in a line preview, as in the editor.
    Prec.low(previewHighlights.of((state) => state.field(f))),
  ],
});
