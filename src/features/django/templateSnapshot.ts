/**
 * One text copy and one Django template parse per CodeMirror `Text` snapshot, shared by the
 * template inspections that run on the same edit. `Text` is immutable and replaced on every
 * edit, so a WeakMap keyed by it never serves a stale parse.
 */
import type { Text } from "@codemirror/state";
import type { Tree } from "@lezer/common";
import { parser as djangoTemplateParser } from "@/editor/core/cm/django/parser";

const texts = new WeakMap<Text, string>();
const trees = new WeakMap<Text, Tree>();

/** The document's text, materialized once per `Text` snapshot. */
export function templateText(doc: Text): string {
  let text = texts.get(doc);
  if (text === undefined) {
    text = doc.toString();
    texts.set(doc, text);
  }
  return text;
}

/** The raw-text Django template parse tree of `doc`, parsed once per `Text` snapshot. */
export function templateTree(doc: Text): Tree {
  let tree = trees.get(doc);
  if (!tree) {
    tree = djangoTemplateParser.parse(templateText(doc));
    trees.set(doc, tree);
  }
  return tree;
}
