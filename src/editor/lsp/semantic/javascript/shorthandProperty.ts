/**
 * WebStorm's ES6 shorthand object property inspection and the inverse intention.
 *
 * `{foo: foo}` in an object literal and `const {foo: foo = 1} = o` in a destructuring pattern are
 * reported as "Property can be replaced with shorthand", with the quick fix "Replace with shorthand
 * property" (`{foo}` / `{foo = 1}`). "Expand shorthand property" writes the longhand form back.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { NodeProp, type SyntaxNode, type Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JS_SHORTHAND_PROPERTY_INSPECTION,
  JS_SHORTHAND_PROPERTY_PRODUCER,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const COMMENTS = new Set(["LineComment", "BlockComment"]);
const INSPECT_DELAY = 300;

export interface ShorthandProperty {
  /** How the property is written now. */
  kind: "longhand" | "shorthand";
  /** The whole property, from its key to its value or default. */
  from: number;
  to: number;
  /** The key and the variable, which have this same name. */
  name: string;
  /** The edit that writes the other form. */
  change: { from: number; to: number; insert: string };
  /** Where the caret goes after `change`. */
  caret: number;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const children: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) children.push(child);
  return children;
}

function hasComment(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name }) => {
    if (COMMENTS.has(name)) found = true;
  });
  return found;
}

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

const TAG_WITH_TYPE_ARGUMENTS = /(?:^|[^\p{L}\w$])<[\p{L}_$][\p{L}\w$.]*\s*</u;
/** How far above an attribute or child its tag is looked for. */
const TAG_LOOKBACK = 10_000;

/**
 * Whether the braces of `object` are those of a JSX attribute or child: the parser takes the tag of
 * `<List<T> items={items}>{item}</List>` for comparisons, and `{items}` for an object.
 */
function isJsxBraces(object: SyntaxNode, text: (from: number, to: number) => string): boolean {
  if (!TAG_WITH_TYPE_ARGUMENTS.test(text(Math.max(0, object.from - TAG_LOOKBACK), object.from))) return false;
  // A child, after a tag or another child.
  if (/(?:[^=]>|\})\s*$/.test(text(Math.max(0, object.from - 200), object.from))) return true;
  if (!/[\p{L}\w$]=$/u.test(text(Math.max(0, object.from - 2), object.from))) return false;
  // `items={items}/>` is read as `items = ({items} / …)`.
  let value = object;
  while (!value.prevSibling && value.parent) value = value.parent;
  const { parent } = value;
  if (parent?.name === "AssignmentExpression") {
    // `a.b={c}` can't be an attribute.
    return value.prevSibling?.prevSibling?.name !== "MemberExpression";
  }
  for (let child = parent?.firstChild; child; child = child.nextSibling) if (child.type.isError) return true;
  return false;
}

/**
 * The `Property` or `PatternProperty` at `node`, when it is a shorthand candidate. Positions in
 * `node` are local to `offset`: 0 in the main tree, the overlay's start in a Svelte expression.
 */
function propertyOf(
  node: SyntaxNode,
  offset: number,
  doc: Text,
  treeLength: number,
  docLength: number,
): ShorthandProperty | null {
  const parent = node.parent;
  if (!parent) return null;
  const literal = parent.name === "ObjectExpression";
  if (!literal && parent.name !== "ObjectPattern") return null;
  if (node.name !== (literal ? "Property" : "PatternProperty")) return null;
  // The rest of a long file may not be parsed yet, and an object with a syntax error is left alone.
  if (offset + parent.to >= treeLength && treeLength < docLength) return null;
  if (hasError(parent) || hasComment(node)) return null;

  const parts = childrenOf(node);
  const key = parts[0];
  if (!key) return null;
  const text = (part: SyntaxNode) => doc.sliceString(offset + part.from, offset + part.to);
  const name = text(key);
  const sameName = (value: SyntaxNode | undefined) => value !== undefined && text(value) === name;

  const longhand = literal
    ? parts.length === 3 &&
      key.name === "PropertyDefinition" &&
      parts[1]!.name === ":" &&
      parts[2]!.name === "VariableName"
    : (parts.length === 3 || parts.length === 5) &&
      key.name === "PropertyName" &&
      parts[1]!.name === ":" &&
      parts[2]!.name === "VariableDefinition" &&
      (parts.length === 3 || parts[3]!.name === "Equals");
  if (longhand) {
    const value = parts[2]!;
    if (!sameName(value)) return null;
    // `{__proto__: value}` sets the prototype, while `{__proto__}` creates a property of that name.
    if (literal && name === "__proto__") return null;
    return {
      kind: "longhand",
      from: offset + node.from,
      to: offset + node.to,
      name,
      change: { from: offset + key.to, to: offset + value.to, insert: "" },
      caret: offset + key.to,
    };
  }

  const shorthand = literal
    ? parts.length === 1 && key.name === "PropertyDefinition"
    : (parts.length === 1 || parts.length === 3) &&
      key.name === "VariableDefinition" &&
      (parts.length === 1 || parts[1]!.name === "Equals");
  if (!shorthand || (literal && name === "__proto__")) return null;
  return {
    kind: "shorthand",
    from: offset + node.from,
    to: offset + node.to,
    name,
    change: { from: offset + key.from, to: offset + key.to, insert: `${name}: ${name}` },
    caret: offset + key.to,
  };
}

/** Visits `tree` and the expressions a mixed parser (Svelte) mounted on top of it. */
function collect(
  tree: Tree,
  offset: number,
  doc: Text,
  treeLength: number,
  docLength: number,
  out: ShorthandProperty[],
): void {
  tree.iterate({
    enter(ref) {
      // Overlaid trees (Svelte's `{…}`) are not visited by `iterate`, so recurse into their mounts.
      if (ref.tree) {
        const mounted = ref.node.prop(NodeProp.mounted);
        const start = mounted?.overlay?.[0];
        if (mounted && start) collect(mounted.tree, offset + ref.from + start.from, doc, treeLength, docLength, out);
      }
      if (ref.name !== "Property" && ref.name !== "PatternProperty") return;
      const found = propertyOf(ref.node, offset, doc, treeLength, docLength);
      if (found) out.push(found);
    },
  });
}

/** Every longhand and shorthand property in `state`, in document order. */
export function shorthandProperties(state: EditorState, tree: Tree = syntaxTree(state)): ShorthandProperty[] {
  const out: ShorthandProperty[] = [];
  collect(tree, 0, state.doc, tree.length, state.doc.length, out);
  return out.sort((a, b) => a.from - b.from);
}

function enclosingProperty(tree: Tree, pos: number, side: 1 | -1): SyntaxNode | null {
  let node: SyntaxNode | null = tree.resolveInner(pos, side);
  while (node && node.name !== "Property" && node.name !== "PatternProperty") node = node.parent;
  return node;
}

/** The property whose shorthand action the caret or selection selects. */
function propertyAt(state: EditorState): ShorthandProperty | null {
  const tree = syntaxTree(state);
  const selection = state.selection.main;
  let node: SyntaxNode | null;
  if (selection.empty) {
    node = enclosingProperty(tree, selection.head, 1) ?? enclosingProperty(tree, selection.head, -1);
  } else {
    const start = enclosingProperty(tree, selection.from, 1);
    const end = enclosingProperty(tree, selection.to, -1);
    if (!start || !end || start.from !== end.from || start.to !== end.to) return null;
    node = start;
  }
  if (!node) return null;
  const found = propertyOf(node, 0, state.doc, tree.length, state.doc.length);
  if (!found) return null;
  if (found.kind === "shorthand" && isJsxBraces(node.parent!, (from, to) => state.sliceDoc(from, to))) return null;
  if (!selection.empty && (found.from > selection.from || selection.to > found.to)) return null;
  return found;
}

function apply(view: EditorView, property: ShorthandProperty) {
  view.dispatch({
    changes: property.change,
    selection: { anchor: property.caret },
    userEvent: "input",
    scrollIntoView: true,
  });
}

function intentionOf(view: EditorView, property: ShorthandProperty, doc: Text): ContributedIntention {
  const longhand = property.kind === "longhand";
  return {
    id: longhand ? "javascript.shorthandProperty" : "javascript.expandShorthandProperty",
    label: longhand ? tx("Replace with shorthand property") : tx("Expand shorthand property"),
    icon: "bulb",
    ...(longhand ? { quickFix: true, emphasis: true } : {}),
    run: () => {
      // The document may have changed while the popup waited for the language server.
      if (view.state.doc !== doc) return;
      const current = propertyAt(view.state);
      if (!current || current.kind !== property.kind) return;
      apply(view, current);
    },
  };
}

function fixOf(view: EditorView, property: ShorthandProperty, doc: Text): ContributedIntention {
  return {
    id: "javascript.shorthandProperty",
    label: tx("Replace with shorthand property"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      apply(view, property);
    },
  };
}

/** The shorthand action at the caret: replace `{foo: foo}` or expand `{foo}`. */
export function shorthandPropertyIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  const property = propertyAt(state);
  return property ? [intentionOf(view, property, state.doc)] : [];
}

/** The fix for each longhand property of the diagnostic range `from..to`. */
export function shorthandPropertyFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (inspectionProfile()[JS_SHORTHAND_PROPERTY_INSPECTION]?.enabled === false) return [];
  const doc = state.doc;
  return shorthandProperties(state)
    .filter((property) => property.kind === "longhand" && property.from <= to && property.to >= from)
    .map((property) => fixOf(view, property, doc));
}

function diagnosticOf(text: Text, property: ShorthandProperty): Diagnostic {
  return {
    range: offsetsToRange(text, property.from, property.to),
    severity: "info",
    message: tx("Property can be replaced with shorthand"),
    source: "JavaScript and TypeScript",
    code: JS_SHORTHAND_PROPERTY_INSPECTION,
  };
}

class ShorthandPropertyPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JS_SHORTHAND_PROPERTY_PRODUCER);
    this.offProfile = subscribeInspectionProfile(() => this.schedule());
    this.schedule();
  }

  update(u: ViewUpdate) {
    if (u.docChanged) this.schedule();
  }

  destroy() {
    this.schedule.cancel();
    this.offProfile();
    this.release?.();
  }

  private publish(items: Diagnostic[]) {
    if (!this.path) return;
    setFileDiagnostics(this.path, JS_SHORTHAND_PROPERTY_PRODUCER, items);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private run() {
    const doc = docOf(this.view);
    if (!doc || isLibrarySource(doc)) return;
    if (inspectionProfile()[JS_SHORTHAND_PROPERTY_INSPECTION]?.enabled === false) {
      this.publish([]);
      return;
    }
    const state = this.view.state;
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    this.publish(
      shorthandProperties(state, tree)
        .filter((property) => property.kind === "longhand")
        .map((property) => diagnosticOf(state.doc, property)),
    );
  }
}

/** Reports `{foo: foo}` as "Property can be replaced with shorthand" in JavaScript-family files. */
export function shorthandPropertyExtension(): Extension {
  return ViewPlugin.fromClass(ShorthandPropertyPlugin);
}
