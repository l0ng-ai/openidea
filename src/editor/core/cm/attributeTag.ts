/**
 * IDEA's "Replace attribute with tag" (⌥↵ on an attribute), `<a id="1"/>` to `<a><id>1</id></a>`, and
 * "Replace tag with attribute" (⌥↵ on the name of a tag that has only text), the reverse. For XML files,
 * from the syntax tree.
 */
import { indentUnit, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, TransactionSpec } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { intentionProviders, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";

/** Namespace declarations, `xml:space`, `xsi:type` and the like have a meaning only as attributes. */
const RESERVED = /^(xmlns$|(xmlns|xml|xsi):)/;

/** Only the characters XML treats as whitespace: a no-break space is text. */
const isBlank = (text: string) => !/[^ \t\r\n]/.test(text);

function tagName(state: EditorState, tag: SyntaxNode | null | undefined): string | null {
  const name = tag?.getChild("TagName");
  return name ? state.sliceDoc(name.from, name.to) : null;
}

/** The nodes between the tags of `element`; null when one of its tags is missing or incomplete. */
function contentOf(state: EditorState, element: SyntaxNode): SyntaxNode[] | null {
  const open = element.firstChild!;
  if (open.name === "SelfClosingTag") return open.lastChild!.name === "SelfCloseEndTag" ? [] : null;
  const close = element.lastChild!;
  if (open.name !== "OpenTag" || close.name !== "CloseTag") return null;
  if (open.lastChild!.name !== "EndTag" || close.lastChild!.name !== "EndTag") return null;
  if (tagName(state, open) !== tagName(state, close)) return null;
  const nodes: SyntaxNode[] = [];
  for (let node = open.nextSibling!; node.from < close.from; node = node.nextSibling!) nodes.push(node);
  return nodes;
}

/** The nearest `name` node around the caret, on either side of it. */
function nodeAtCaret(state: EditorState, name: string): SyntaxNode | null {
  for (const side of [1, -1] as const) {
    let node: SyntaxNode | null = syntaxTree(state).resolveInner(state.selection.main.head, side);
    while (node && node.name !== name) node = node.parent;
    if (node) return node;
  }
  return null;
}

/** The indentation of the line at `pos`; null when something else is before `pos` on it. */
function indentationBefore(state: EditorState, pos: number): string | null {
  const line = state.doc.lineAt(pos);
  const before = line.text.slice(0, pos - line.from);
  return isBlank(before) ? before : null;
}

/** Whether `xml:space` makes the whitespace in `element` part of its data. */
function preservesSpace(state: EditorState, element: SyntaxNode): boolean {
  for (let node: SyntaxNode | null = element; node; node = node.parent)
    for (const attribute of node.firstChild?.getChildren("Attribute") ?? []) {
      const space = /^xml:space\s*=\s*["'](\w+)/.exec(state.sliceDoc(attribute.from, attribute.to));
      if (space) return space[1] === "preserve";
    }
  return false;
}

function toTag(state: EditorState): TransactionSpec | null {
  const attribute = nodeAtCaret(state, "Attribute");
  const tag = attribute?.parent;
  const element = tag?.parent;
  const nameNode = attribute?.getChild("AttributeName");
  const valueNode = attribute?.getChild("AttributeValue");
  if (!attribute || !tag || element?.name !== "Element" || !nameNode || !valueNode) return null;
  const name = state.sliceDoc(nameNode.from, nameNode.to);
  const quoted = state.sliceDoc(valueNode.from, valueNode.to);
  if (RESERVED.test(name) || !contentOf(state, element)) return null;
  // An unfinished value, a bare `&`, or a `<`, which would start a tag.
  if (valueNode.getChild("⚠") || quoted.includes("<")) return null;

  // A parser reads a line break or tab in an attribute as a space; text must not have `]]>`.
  const value = quoted
    .slice(1, -1)
    .replace(/\r\n|[\r\n\t]/g, " ")
    .replaceAll("]]>", "]]&gt;");
  const added = value ? `<${name}>${value}</${name}>` : `<${name}/>`;
  const changes: ChangeSpec[] = [{ from: attribute.prevSibling!.to, to: attribute.to }];

  const selfClosing = tag.name === "SelfClosingTag";
  const body = selfClosing ? "" : state.sliceDoc(tag.to, element.lastChild!.from);
  const indentation = indentationBefore(state, element.from);
  const { lineBreak } = state;
  let before = "";
  let after = "";
  const firstLine = /^[ \t]*\r?\n(?:[ \t]*\r?\n)*([ \t]*)[^ \t\r\n]/.exec(body);
  if (preservesSpace(state, element)) before = "";
  else if (firstLine) before = lineBreak + firstLine[1]!;
  else if (indentation !== null && isBlank(body)) {
    before = lineBreak + indentation + state.facet(indentUnit);
    if (!body.includes("\n")) after = lineBreak + indentation;
  }
  const insert = before + added + after;
  if (selfClosing) {
    const from = tag.lastChild!.prevSibling!.to;
    changes.push({ from, to: tag.to, insert: `>${insert}</${tagName(state, tag)}>` });
  } else changes.push({ from: tag.to, insert });

  const set = state.changes(changes);
  // The attribute is gone, and a self-closing tag's end is one `>` now.
  const inserted = selfClosing ? set.mapPos(tag.lastChild!.prevSibling!.to, -1) + 1 : set.mapPos(tag.to, -1);
  return { changes: set, selection: { anchor: inserted + state.toText(before).length + 1 } };
}

function toAttribute(state: EditorState): TransactionSpec | null {
  const tag = nodeAtCaret(state, "TagName")?.parent;
  const element = tag?.parent;
  const parent = element?.parent;
  if (element?.name !== "Element" || parent?.name !== "Element") return null;
  const open = parent.firstChild!;
  const siblings = contentOf(state, parent);
  const content = contentOf(state, element);
  const name = tagName(state, element.firstChild);
  if (!siblings || !content || !name || RESERVED.test(name)) return null;
  // A declared entity may be a file or have tags, which an attribute can't refer to.
  const fitsAttribute = (node: SyntaxNode) =>
    /^(Text|CharacterReference)$/.test(node.name) ||
    (node.name === "EntityReference" && /^&(lt|gt|amp|quot|apos);$/.test(state.sliceDoc(node.from, node.to)));
  if (element.firstChild!.getChild("Attribute") || !content.every(fitsAttribute)) return null;

  // An attribute's value has no line breaks or tabs: a parser reads them as spaces.
  const text = content.map((node) => state.sliceDoc(node.from, node.to)).join("");
  if (/[\r\n\t]/.test(text)) return null;
  const taken = (node: SyntaxNode) =>
    node.name === "Element" && node.from !== element.from && tagName(state, node.firstChild) === name;
  // In `<p>some <b>bold</b> text</p>` the tag's place matters.
  const mixed = (node: SyntaxNode) =>
    node.name !== "Element" && node.name !== "Comment" && !isBlank(state.sliceDoc(node.from, node.to));
  if (siblings.some((node) => taken(node) || mixed(node))) return null;
  const attributes = open.getChildren("Attribute");
  if (attributes.some((a) => state.sliceDoc(a.from, a.getChild("AttributeName")?.to) === name)) return null;

  // The new attribute goes after the others, on its own line if the last one is.
  const end = open.lastChild!;
  const last = attributes.at(-1);
  const indentation = last ? indentationBefore(state, last.from) : null;
  const space = indentation === null ? " " : state.lineBreak + indentation;
  const at = end.prevSibling!.to;
  const insert = `${space}${name}="${text.replaceAll('"', "&quot;")}"`;

  let { from, to } = element;
  const line = state.doc.lineAt(to);
  const preserved = preservesSpace(state, parent);
  if (!preserved && indentationBefore(state, from) !== null && isBlank(line.text.slice(to - line.from))) {
    from = state.doc.lineAt(from).from - 1;
    to = line.to;
  }
  const close = parent.lastChild!;
  const rest = state.sliceDoc(open.to, from) + state.sliceDoc(to, close.from);
  const empty = !rest || (!preserved && isBlank(rest) && rest.includes("\n"));
  const changes = empty
    ? { from: at, to: close.to, insert: `${insert}/>` }
    : [
        { from: at, insert },
        { from, to },
      ];
  return { changes, selection: { anchor: at + state.toText(space).length } };
}

export function attributeTagIntentions(view: EditorView): ContributedIntention[] {
  const intention = (
    id: string,
    label: string,
    replace: (state: EditorState) => TransactionSpec | null,
  ): ContributedIntention[] => {
    const spec = () => {
      const { state } = view;
      if (state.readOnly || state.selection.ranges.length > 1 || !state.selection.main.empty) return null;
      return replace(state);
    };
    if (!spec()) return [];
    const run = () => {
      // The document may have changed while the popup waited for the language server.
      const transaction = spec();
      if (transaction) view.dispatch({ ...transaction, userEvent: "input", scrollIntoView: true });
    };
    return [{ id: `attributeTag.${id}`, label, icon: "bulb", run }];
  };
  return [
    ...intention("toTag", tx("Replace attribute with tag"), toTag),
    ...intention("toAttribute", tx("Replace tag with attribute"), toAttribute),
  ];
}

export const attributeTag = intentionProviders.of(attributeTagIntentions);
