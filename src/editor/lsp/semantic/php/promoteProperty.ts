/**
 * PhpStorm's fix for Property can be promoted: `private int $x;` with `$this->x = $x;` in the constructor
 * becomes the constructor parameter `private int $x` (PHP 8.0). PHP assigns a promoted property before the
 * constructor's body runs, so this is offered only where nothing ahead of the assignment could tell.
 */
import { ensureSyntaxTree, indentUnit, language } from "@codemirror/language";
import type { ChangeSpec, EditorState, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import { useProject } from "@/platform/project";
import { docOf } from "../../lsp";

const PARSE_BUDGET_MS = 50;
const MODIFIERS = new Set(["Visibility", "readonly", "var"]);

function children(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

const textOf = (node: SyntaxNode, doc: Text) => doc.sliceString(node.from, node.to);
const isComment = (node: SyntaxNode | null) => !!node && node.name.endsWith("Comment");
const indentAt = (doc: Text, pos: number) => /^[ \t]*/.exec(doc.lineAt(pos).text)![0];

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.type.isError) found = true;
    return !found;
  });
  return found;
}

/** A modifier as the parameter has it; `private(set)` is a `private` node with the rest behind it. */
function modifierText(node: SyntaxNode, doc: Text): string {
  if (node.name === "var") return "public";
  const set = node.name === "Visibility" && /^\(set\)/i.test(doc.sliceString(node.to, node.to + 5));
  return doc.sliceString(node.from, set ? node.to + 5 : node.to);
}

interface Property {
  node: SyntaxNode;
  /** With the `$`. */
  name: string;
  attributes: SyntaxNode[];
  modifiers: string;
  type: string | null;
}

/** The property `node` declares; null for one that can't be a parameter as it stands. */
function propertyOf(node: SyntaxNode, doc: Text): Property | null {
  const parts = children(node);
  const declarator = node.getChild("VariableDeclarator");
  const variable = declarator?.firstChild;
  // A default value would be lost, and it is what a subclass that skips this constructor sees.
  if (!declarator || variable?.name !== "VariableName" || variable.nextSibling) return null;
  // Only `;` may follow: not a second property, nor hooks.
  if (parts.at(-1)?.name !== ";" || parts.at(-2)?.from !== declarator.from || hasError(node)) return null;
  const attributes = parts.filter((part) => part.name === "Attributes");
  const modifiers = parts.filter((part) => MODIFIERS.has(part.name));
  const rest = parts.slice(attributes.length + modifiers.length, -2);
  // `static`, `final` and `abstract` are not for parameters; a comment has no sure place there.
  if (rest.length > 1 || rest.some((part) => isComment(part) || /^(static|final|abstract)$/.test(part.name)))
    return null;
  return {
    node,
    name: textOf(variable, doc),
    attributes,
    modifiers: modifiers.map((m) => modifierText(m, doc)).join(" "),
    type: rest[0] ? textOf(rest[0], doc) : null,
  };
}

/** The members of a type, so that `?int` and `null|int` compare equal. */
function typeMembers(type: string): string {
  const text = type.replace(/\s+/g, "").toLowerCase();
  return (text.startsWith("?") ? `null|${text.slice(1)}` : text).split("|").sort().join("|");
}

/** The edit that spells out the type a promoted parameter needs, if any; null when the declared types differ. */
function typeChange(param: SyntaxNode, property: Property, doc: Text): ChangeSpec[] | null {
  const parts = children(param);
  const node = parts.find((part) => part.name.endsWith("Type"));
  if (!node || !property.type) return node || property.type ? null : [];
  const own = typeMembers(textOf(node, doc));
  const value = parts.at(-1)!;
  // `int $x = null` accepts null, but a promoted parameter has to say so.
  const implicit = /^\\?null$/i.test(textOf(value, doc)) && !/(^|\|)(null|mixed)(\||$)/.test(own);
  if (typeMembers(property.type) !== (implicit ? typeMembers(`${own}|null`) : own)) return null;
  return implicit ? [{ from: node.from, to: node.to, insert: property.type }] : [];
}

/** Whether `statement` is `$this->x = $x;` for the variable `name`. */
function assigns(statement: SyntaxNode, name: string, doc: Text): boolean {
  if (statement.name !== "ExpressionStatement" || statement.firstChild?.name !== "AssignmentExpression") return false;
  const [target, op, value, more] = children(statement.firstChild);
  if (more || target?.name !== "MemberExpression" || op?.name !== "AssignOp" || value?.name !== "VariableName")
    return false;
  const [object, arrow, member, rest] = children(target);
  return (
    !rest &&
    textOf(object!, doc) === "$this" &&
    arrow?.name === "->" &&
    member?.name === "Name" &&
    `$${textOf(member, doc)}` === name &&
    textOf(value, doc) === name
  );
}

/** Code that can set a variable without naming it. */
const SETS_ANY = /\$\$|\$\{|\b(extract|eval|(include|require)(_once)?)\b/i;

/** Whether `$x` at `node` is only read there; a call may take its argument by reference. */
function isRead(node: SyntaxNode): boolean {
  const parent = node.parent!;
  if (node.prevSibling?.name === "&") return false;
  switch (parent.name) {
    case "BinaryExpression":
    case "UnaryExpression":
    case "ConditionalExpression":
    case "String":
    case "Interpolation":
      return true;
    case "MemberExpression":
      return parent.firstChild!.from === node.from;
    case "AssignmentExpression":
      return parent.firstChild!.from !== node.from;
    default:
      return false;
  }
}

/** Whether `node` belongs to a function declared inside `statement`. */
function inFunction(node: SyntaxNode, statement: SyntaxNode): boolean {
  for (let p = node.parent; p && p.from >= statement.from; p = p.parent)
    if (/^(FunctionExpression|MethodDeclaration)$/.test(p.name)) return true;
  return false;
}

/** Whether code ahead of the assignment could change the parameter, use the property or leave the constructor. */
function interferes(statement: SyntaxNode, property: Property, doc: Text): boolean {
  let found = SETS_ANY.test(textOf(statement, doc));
  statement.cursor().iterate((n) => {
    if (found) return false;
    const node = n.node;
    if (n.name === "ReturnStatement") found = !inFunction(node, statement);
    else if (n.name === "CallExpression") {
      // `parent::__construct()`, or any method of an ancestor, runs on this object and may use the property.
      found = node.firstChild!.name === "ScopedExpression";
    } else if (n.name === "VariableName") {
      const text = textOf(node, doc);
      if (text === property.name) found = !isRead(node);
      else if (text === "$this") {
        const member = node.parent!;
        const name = member.name === "MemberExpression" ? member.lastChild : null;
        const called = member.parent?.name === "CallExpression" && member.parent.firstChild?.from === member.from;
        found = name?.name !== "Name" || called || `$${textOf(name, doc)}` === property.name;
      }
    }
    return !found;
  });
  return found;
}

/** Whether a comment follows `node` on its last line. */
function hasTrailingComment(node: SyntaxNode, doc: Text): boolean {
  const { nextSibling: after } = node;
  return isComment(after) && after!.from <= doc.lineAt(node.to).to;
}

/** Whether a comment stands on the lines of `node` or right above it. */
function isCommented(node: SyntaxNode, doc: Text): boolean {
  const { prevSibling: before } = node;
  return (isComment(before) && before!.to >= doc.lineAt(node.from).from - 1) || hasTrailingComment(node, doc);
}

/** Whether the comment `above` is about `node`: on its line, or on lines of its own with no blank one between. */
function belongsTo(above: SyntaxNode, node: SyntaxNode, doc: Text): boolean {
  if (/\n\s*\n/.test(doc.sliceString(above.to, node.from))) return false;
  const line = doc.lineAt(above.from);
  return line.to >= node.from || !doc.sliceString(line.from, above.from).trim();
}

/** Removes `from`–`to` with its lines when nothing else is on them, and one of the blank lines that would meet. */
function removal(doc: Text, from: number, to: number): ChangeSpec {
  const first = doc.lineAt(from);
  const last = doc.lineAt(to);
  if (doc.sliceString(first.from, from).trim() || doc.sliceString(to, last.to).trim() || last.number === doc.lines) {
    const before = doc.sliceString(first.from, from);
    return { from: from - (before.length - before.trimEnd().length), to };
  }
  const above = first.number > 1 ? doc.line(first.number - 1).text.trim() : "";
  const next = doc.line(last.number + 1);
  const blank = !next.text.trim() && next.number < doc.lines && (!above || above.endsWith("{"));
  return { from: first.from, to: (blank ? next.to : last.to) + 1 };
}

/** Puts every parameter of `list` on a line of its own, where it isn't already; null when a comment is in the way. */
function splitLines(list: SyntaxNode, indent: string, doc: Text): ChangeSpec[] | null {
  const changes: ChangeSpec[] = [];
  for (const part of children(list).slice(1)) {
    const before = part.prevSibling!;
    if (part.name === "," || isComment(part) || doc.sliceString(before.to, part.from).includes("\n")) continue;
    if (isComment(before)) return null;
    const close = part.name === ")";
    const comma = close && before.name !== "," ? "," : "";
    const insert = `${comma}\n${close ? indentAt(doc, list.parent!.from) : indent}`;
    changes.push({ from: before.to, to: part.from, insert });
  }
  return changes;
}

/** Whether a string in `node` spans lines, so that they can't be indented differently. */
function hasLongString(node: SyntaxNode, doc: Text): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name.endsWith("String") && doc.lineAt(n.from).to < n.to) found = true;
  });
  return found;
}

/** The edits that turn `property` into the parameter of the same name, or null when that isn't possible. */
function promotion(property: Property, constructor: SyntaxNode, state: EditorState): ChangeSpec[] | null {
  const { doc } = state;
  const list = constructor.getChild("ParamList");
  const block = constructor.getChild("Block");
  // Right after each other: a comment between them would be lost.
  if (!list || !block || list.nextSibling?.from !== block.from || hasError(constructor)) return null;
  const param = list.getChildren("Parameter").find((p) => {
    const variable = p.getChild("VariableName");
    return !!variable && textOf(variable, doc) === property.name;
  });
  // By reference, the property would stay tied to the caller's variable.
  if (!param || param.getChild("&")) return null;
  const type = typeChange(param, property, doc);
  if (!type) return null;
  const start = children(param).find((part) => part.name !== "Attributes")!;
  // The attributes of a promoted parameter are read from both: together they could repeat one.
  if (property.attributes.length && start.from !== param.from) return null;

  const body = children(block).slice(1, -1);
  const at = body.findIndex((statement) => assigns(statement, property.name, doc));
  if (at < 0 || isCommented(body[at]!, doc)) return null;
  if (body.slice(0, at).some((statement) => interferes(statement, property, doc))) return null;

  const { node, attributes, modifiers } = property;
  const above = node.prevSibling;
  const comment = above?.name === "BlockComment" && belongsTo(above, node, doc) ? above : null;
  if (hasTrailingComment(node, doc) || isCommented(comment ?? node, doc)) return null;

  const moved = [...(comment ? [comment] : []), ...attributes];
  const first = children(list)[1]!;
  const ownLine = (n: SyntaxNode) => !doc.sliceString(doc.lineAt(n.from).from, n.from).trim();
  const indent = ownLine(first) ? indentAt(doc, first.from) : indentAt(doc, constructor.from) + state.facet(indentUnit);
  const from = indentAt(doc, node.from);
  const lead = moved.map((part) => {
    if (hasLongString(part, doc)) return `${textOf(part, doc)}\n${indent}`;
    const lines = textOf(part, doc).split("\n");
    return `${lines.map((l, i) => (i && l.startsWith(from) ? indent + l.slice(from.length) : l)).join("\n")}\n${indent}`;
  });
  const split = moved.length ? splitLines(list, indent, doc) : [];
  if (!split) return null;
  const changes: ChangeSpec[] = [
    removal(doc, (comment ?? node).from, node.to),
    ...split,
    { from: param.from, insert: lead.join("") },
    { from: start.from, insert: `${modifiers} ` },
    ...type,
  ];
  if (body.length === 1) changes.push({ from: list.to, to: block.to, insert: " {}" });
  else {
    changes.push(removal(doc, body[at]!.from, body[at]!.to));
    // The brace goes with the `)` that now has a line of its own.
    if (moved.length) changes.push({ from: list.to, to: block.from, insert: " " });
  }
  return changes;
}

/** The edits that promote the property whose declaration or constructor parameter is at `pos`, or null. */
export function promotePropertyChanges(state: EditorState, pos: number): ChangeSpec[] | null {
  const { doc } = state;
  const tree = ensureSyntaxTree(state, doc.length, PARSE_BUDGET_MS);
  if (!tree) return null;
  const php = state.facet(language);
  for (const side of [1, -1] as const) {
    // The parser of embedded JavaScript has node names in common.
    if (!php?.isActiveAt(state, pos, side)) continue;
    let node: SyntaxNode | null = tree.resolveInner(pos, side);
    while (node && node.name !== "PropertyDeclaration" && node.name !== "Parameter") node = node.parent;
    const inParameter = node?.name === "Parameter";
    const member = inParameter ? node!.parent?.parent : node;
    const members = member?.parent?.name === "DeclarationList" ? children(member.parent) : [];
    const constructor = members.find((m) => {
      const name = m.name === "MethodDeclaration" ? m.getChild("Name") : null;
      return !!name && textOf(name, doc).toLowerCase() === "__construct";
    });
    if (!node || !constructor || (inParameter && member!.from !== constructor.from)) continue;
    const variable = inParameter ? node.getChild("VariableName") : null;
    const property = (inParameter ? members.filter((m) => m.name === "PropertyDeclaration") : [node])
      .map((m) => propertyOf(m, doc))
      .find((p) => p && (!inParameter || (!!variable && p.name === textOf(variable, doc))));
    const changes = property && promotion(property, constructor, state);
    if (changes) return changes;
  }
  return null;
}

/** Whether the project is set to a PHP version without promoted properties. */
function lacksPromotion(): boolean {
  const level = useProject.getState().settings?.languages?.php?.languageLevel;
  return !!level && Number(level) < 8;
}

export function phpPromotePropertyIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty || lacksPromotion()) return [];
  if (!promotePropertyChanges(state, state.selection.main.head)) return [];
  return [
    {
      id: "php.promoteProperty",
      label: tx("Convert to promoted property"),
      icon: "bulb",
      // The document may have changed while the popup waited for the language server.
      run: () => {
        const changes = promotePropertyChanges(view.state, view.state.selection.main.head);
        if (changes) view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
      },
    },
  ];
}
