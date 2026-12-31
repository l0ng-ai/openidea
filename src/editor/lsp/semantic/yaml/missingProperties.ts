import { ensureSyntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { decodeQuotedYamlKey } from "@/editor/core/cm/yamlKey";
import { contentEnd } from "@/editor/core/cm/yamlMove";
import { missingPropertyFixes, type MissingPlace } from "../missingProperties";

/** The light bulb asks on the UI thread. */
const PARSE_MS = 50;

/** yaml-language-server fails to write out some defaults and constants that contain objects. */
const BROKEN = /\[object Object\]|\$\{[^}]*$/;

/** The mapping, or the alias that may stand for one, that is the value of `pair`, past its anchor and tag. */
function valueOf(pair: SyntaxNode): SyntaxNode | null {
  let value = pair.lastChild;
  while (value && (value.name === "Tagged" || value.name === "Anchored" || value.name === "Comment"))
    value = value.name === "Comment" ? value.prevSibling : value.lastChild;
  return value && /Mapping$|^Alias$/.test(value.name) ? value : null;
}

/** The server marks the key the mapping belongs to, or without one the mapping's first character. */
function mappingAt(root: SyntaxNode, from: number, to: number): SyntaxNode | null {
  let pair: SyntaxNode | null = root.resolve(from, 1);
  while (pair && pair.name !== "Pair") pair = pair.parent;
  const key = pair?.getChild("Key");
  const mapping = pair?.parent;
  if (!pair || !key || !mapping || key.from !== from) return null;
  const value = valueOf(pair);
  const itself = to === from + 1 && mapping.getChild("Pair")!.from === from;
  const found = key.to !== to ? itself && mapping : itself ? !value && mapping : value;
  return found && found.name === "BlockMapping" ? found : null;
}

function hasError(mapping: SyntaxNode): boolean {
  let found = false;
  mapping.cursor().iterate((node) => {
    found ||= node.type.isError;
    return !found;
  });
  return found;
}

/** Whether `mapping` is an item of a block sequence. */
function isItem(mapping: SyntaxNode): boolean {
  let parent = mapping.parent;
  while (parent && (parent.name === "Tagged" || parent.name === "Anchored")) parent = parent.parent;
  return parent?.name === "Item";
}

function placeIn(state: EditorState, from: number, to: number): MissingPlace | null {
  const { doc } = state;
  const tree = ensureSyntaxTree(state, doc.length, PARSE_MS);
  const mapping = tree && mappingAt(tree.topNode, from, to);
  const pairs = mapping?.getChildren("Pair") ?? [];
  const first = pairs[0];
  if (!mapping || !first || hasError(mapping)) return null;
  const line = doc.lineAt(first.from);
  const indent = line.text.slice(0, first.from - line.from).replace(/\S/g, " ");
  const end = contentEnd(state, pairs.at(-1)!).to;
  // At the only key of an item (`- id: a`) yaml-language-server puts pieces of that line into the
  // further lines of the property it completes.
  const keyOnly = pairs.length === 1 && isItem(mapping);
  const names = pairs.map((pair) => {
    const key = pair.getChild("Key");
    if (!key) return "";
    const raw = state.sliceDoc(key.from, key.to);
    return key.firstChild?.name === "QuotedLiteral" ? (decodeQuotedYamlKey(raw) ?? raw) : raw;
  });
  return {
    has: new Set(names),
    ask: first.from,
    from: end,
    to: end,
    head: "",
    lead: `\n${indent}`,
    between: "",
    tail: "",
    snippet(name, completed) {
      let property = completed ?? (/^[\w./-]+$/.test(name) ? name : JSON.stringify(name).replace(/[\\$}]/g, "\\$&"));
      // An array or object default ends with a line break.
      const broken = keyOnly || BROKEN.test(property);
      property = property.replace(broken ? /\n[^]*/ : /\n\s*$/, "");
      // A colon inside a quoted key is data, even when followed by a space.
      const afterKey = property.replace(/^(?:"(?:[^"\\]|\\.)*"|'(?:[^']|'')*')/, "");
      if (!/:(\s|$)/.test(afterKey)) property += ":";
      if (property.endsWith(":")) property += " ";
      return property.replaceAll("\n", `\n${indent}`);
    },
    emptyValue: "",
  };
}

export const yamlMissingPropertyFixes = (view: EditorView, from: number, to: number): ContributedIntention[] =>
  missingPropertyFixes(view, from, to, placeIn);
