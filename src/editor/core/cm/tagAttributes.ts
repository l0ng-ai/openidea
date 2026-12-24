/**
 * IDEA's "Put attributes on separate lines" and "Put attributes on one line" (⌥↵ on an
 * attribute) for HTML, XML and JSX tags, from the syntax tree. Only the whitespace around
 * the attributes changes.
 */
import { syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { intentionProviders, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { visibleWidth } from "./visibleColumn";

const isAttribute = (node: SyntaxNode) => /Attribute$/.test(node.name);

interface Gap {
  from: number;
  to: number;
  broken: boolean;
}

interface TagAttributes {
  first: SyntaxNode;
  /** The whitespace before the first attribute, between attributes, and before the tag's end. */
  head: Gap;
  between: Gap[];
  tail: Gap;
  /** An attribute's own text spans lines. */
  multiline: boolean;
}

/** The attribute touching `pos`; code in its value belongs to it, statements and nested elements don't. */
function attributeAt(state: EditorState, pos: number): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(pos, side);
    while (node && !isAttribute(node) && node.name !== "Block" && node.name !== "JSXElement") node = node.parent;
    if (node && isAttribute(node)) return node;
  }
  return null;
}

/** Null when the tag has something besides its name and attributes: a comment, a template tag. */
function tagAttributesAt(state: EditorState, pos: number): TagAttributes | null {
  const tag = attributeAt(state, pos)?.parent;
  // PHP's `#[Attribute]` has nodes of the same name.
  if (!tag || !/Tag$/.test(tag.name)) return null;
  const attributes: SyntaxNode[] = [];
  for (let child = tag.firstChild; child; child = child.nextSibling) {
    if (child.type.isError || /Comment$/.test(child.name)) return null;
    if (isAttribute(child)) attributes.push(child);
  }
  const first = attributes[0]!;
  const last = attributes.at(-1)!;
  const name = first.prevSibling;
  const end = last.nextSibling;
  if (!name || !end) return null;

  const gap = (from: number, to: number): Gap => ({ from, to, broken: state.sliceDoc(from, to).includes("\n") });
  const head = gap(name.to, first.from);
  const between = attributes.slice(1).map((attribute, i) => gap(attributes[i]!.to, attribute.from));
  const tail = gap(last.to, end.from);
  if (![head, ...between].every((g) => /^\s+$/.test(state.sliceDoc(g.from, g.to)))) return null;
  if (state.sliceDoc(tail.from, tail.to).trim()) return null;
  const multiline = attributes.some((a) => state.sliceDoc(a.from, a.to).includes("\n"));
  return { first, head, between, tail, multiline };
}

/** The first attribute stays where it is and the others line up under it. */
function split(state: EditorState, { first, between }: TagAttributes): ChangeSpec[] | null {
  if (between.every((g) => g.broken)) return null;
  const line = state.doc.lineAt(first.from);
  const before = line.text.slice(0, first.from - line.from);
  const indent = /^\s*/.exec(before)![0];
  const width = visibleWidth(before, state.tabSize) - visibleWidth(indent, state.tabSize);
  const insert = state.lineBreak + indent + " ".repeat(width);
  return between.map(({ from, to }) => ({ from, to, insert }));
}

function join(state: EditorState, { head, between, tail, multiline }: TagAttributes): ChangeSpec[] | null {
  if (multiline || ![head, ...between, tail].some((g) => g.broken)) return null;
  const changes = [head, ...between].map(({ from, to }) => ({ from, to, insert: " " }));
  // Without the space, a slash would become part of an unquoted value.
  const insert = state.sliceDoc(tail.to, tail.to + 1) === "/" ? " " : "";
  return tail.broken ? [...changes, { from: tail.from, to: tail.to, insert }] : changes;
}

export function tagAttributeIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || !state.selection.main.empty) return [];
  const found = tagAttributesAt(state, state.selection.main.head);
  if (!found) return [];

  const intention = (id: string, label: string, rewrite: typeof split): ContributedIntention[] =>
    rewrite(state, found)
      ? [
          {
            id: `tagAttributes.${id}`,
            label,
            icon: "bulb",
            run: () => {
              // The document may have changed while the popup waited for the language server.
              const now = tagAttributesAt(view.state, view.state.selection.main.head);
              const changes = now && rewrite(view.state, now);
              if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
            },
          },
        ]
      : [];

  return [
    ...intention("split", tx("Put attributes on separate lines"), split),
    ...intention("join", tx("Put attributes on one line"), join),
  ];
}

export const tagAttributes = intentionProviders.of(tagAttributeIntentions);
