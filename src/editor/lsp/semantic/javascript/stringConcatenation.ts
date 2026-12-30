/**
 * WebStorm's JSStringConcatenationToES6Template inspection and quick fix: reports a `+` chain that
 * joins string literals with expressions, such as `"result: " + a + "."`, and offers "Replace with
 * template string" to write `` `result: ${a}.` ``.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { NodeProp, type SyntaxNode, type Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JS_STRING_CONCATENATION_INSPECTION,
  JS_STRING_CONCATENATION_PRODUCER,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { parsedTo, rewriteIntention } from "./conditional";
import { COMMENTS, type Source } from "./flipIf";

const INTENTION_ID = "javascript.replaceWithTemplateString";
const INSPECT_DELAY = 300;
const MAX_OPERANDS = 50;
const MAX_DEPTH = 20;
/** Literals whose concatenation is a constant string, with no dynamic expression. */
const CONSTANT_LITERALS = new Set(["String", "Number", "BooleanLiteral", "null"]);

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[JS_STRING_CONCATENATION_INSPECTION]?.enabled ??
  enabledByDefault(JS_STRING_CONCATENATION_INSPECTION);

export interface StringConcatenation {
  /** The whole `+` chain. */
  from: number;
  to: number;
  /** The template literal that replaces the chain. */
  insert: string;
  /** Where the caret goes after the replacement. */
  caret: number;
}

function hasCommentOrError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name, type }) => {
    if (COMMENTS.includes(name) || type.isError) found = true;
  });
  return found;
}

function isPlus(node: SyntaxNode, source: Source): boolean {
  if (node.name !== "BinaryExpression") return false;
  const operator = node.getChild("ArithOp");
  return !!operator && source(operator.from, operator.to) === "+";
}

/** The operands of a left-nested `+` chain, left to right; null when the chain is too large. */
function operandsOf(chain: SyntaxNode, source: Source): SyntaxNode[] | null {
  const operands: SyntaxNode[] = [];
  let node = chain;
  while (isPlus(node, source)) {
    if (operands.length >= MAX_OPERANDS) return null;
    const operator = node.getChild("ArithOp")!;
    const left = node.firstChild;
    const right = node.lastChild;
    if (!left || !right || left === operator || right === operator) return null;
    if (left.to > operator.from || operator.to > right.from) return null;
    operands.push(right);
    node = left;
  }
  operands.push(node);
  if (operands.length > MAX_OPERANDS) return null;
  return operands.reverse();
}

/** Whether the subtree of `node` is nested deeper than `MAX_DEPTH`. */
function tooDeep(node: SyntaxNode): boolean {
  const stack: Array<{ node: SyntaxNode; depth: number }> = [{ node, depth: 1 }];
  while (stack.length) {
    const current = stack.pop()!;
    if (current.depth > MAX_DEPTH) return true;
    for (let child = current.node.firstChild; child; child = child.nextSibling)
      stack.push({ node: child, depth: current.depth + 1 });
  }
  return false;
}

/**
 * The characters and escapes of a `String` literal's source, quotes included, as they are written in a
 * template literal, or null when it can't be one (incomplete literal or a legacy octal escape).
 */
function templateParts(raw: string): string[] | null {
  const quote = raw[0];
  const end = raw.length - 1;
  if ((quote !== '"' && quote !== "'") || end < 1 || raw[end] !== quote) return null;
  const parts: string[] = [];
  for (let i = 1; i < end; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      parts.push(ch === "`" ? "\\`" : ch);
      continue;
    }
    // A backslash before the closing quote escapes it, so the literal is incomplete.
    if (i + 1 >= end) return null;
    const next = raw[i + 1]!;
    // Legacy octal and `\8` / `\9` escapes are syntax errors in template literals.
    const after = raw[i + 2];
    if ((next >= "1" && next <= "9") || (next === "0" && after !== undefined && after >= "0" && after <= "9"))
      return null;
    // An escaped current quote needs no escape in a template; every other escape stays as written.
    parts.push(next === quote ? quote : ch + next);
    i++;
  }
  return parts;
}

/** The template-literal text for adjacent `String` literals, or null when one can't be written as such. */
function templateText(literals: string[]): string | null {
  const parts: string[] = [];
  for (const literal of literals) {
    const own = templateParts(literal);
    if (!own) return null;
    parts.push(...own);
  }
  const text = parts
    .map((part, i) => {
      const next = parts[i + 1] ?? "";
      if (part === "$" && next === "{") return "\\$";
      // `"\0" + "1"`: `\01` would be an octal escape.
      return part === "\\0" && /^\d/.test(next) ? "\\x00" : part;
    })
    .join("");
  // `"</scr" + "ipt>"` is split so that it doesn't end the script of an HTML page.
  return literals.some((literal) => /<\/script/i.test(literal)) ? text : text.replace(/<\/(?=script)/gi, "<\\/");
}

/**
 * The string concatenation at `node`, when it is one. Positions in `node` are local to `offset`:
 * 0 in the main tree, the overlay's start in a Svelte expression.
 */
export function stringConcatenationOf(node: SyntaxNode, source: Source, offset = 0): StringConcatenation | null {
  if (!isPlus(node, source) || hasCommentOrError(node)) return null;
  const operands = operandsOf(node, source);
  if (!operands) return null;
  const first = operands[0];
  if (!first || first.name !== "String") return null;
  if (!operands.some((operand) => !CONSTANT_LITERALS.has(operand.name))) return null;
  if (operands.some(tooDeep)) return null;

  let insert = "`";
  for (let i = 0; i < operands.length; i++) {
    const operand = operands[i]!;
    if (operand.name === "String") {
      const literals = [source(operand.from, operand.to)];
      for (; operands[i + 1]?.name === "String"; i++) literals.push(source(operands[i + 1]!.from, operands[i + 1]!.to));
      const text = templateText(literals);
      if (text === null) return null;
      insert += text;
    } else {
      const text = source(operand.from, operand.to);
      insert += "${" + (operand.name === "SequenceExpression" ? `(${text})` : text) + "}";
    }
  }
  insert += "`";
  const from = offset + node.from;
  return { from, to: offset + node.to, insert, caret: from + insert.length };
}

/** Visits `tree` and the expressions a mixed parser (Svelte) mounted on top of it. */
function collect(
  tree: Tree,
  offset: number,
  doc: Text,
  treeLength: number,
  docLength: number,
  out: StringConcatenation[],
): void {
  const source: Source = (from, to) => doc.sliceString(offset + from, offset + to);
  tree.iterate({
    enter(ref) {
      // Overlaid trees (Svelte's `{…}`) are not visited by `iterate`, so recurse into their mounts.
      if (ref.tree) {
        const mounted = ref.node.prop(NodeProp.mounted);
        const start = mounted?.overlay?.[0];
        if (mounted && start) collect(mounted.tree, offset + ref.from + start.from, doc, treeLength, docLength, out);
      }
      if (ref.name !== "BinaryExpression" || !isPlus(ref.node, source)) return;
      // A left-nested chain is reported once, on its outermost expression.
      const parent = ref.node.parent;
      if (
        parent?.name === "BinaryExpression" &&
        isPlus(parent, source) &&
        parent.firstChild?.from === ref.node.from &&
        parent.firstChild?.to === ref.node.to
      )
        return;
      // The rest of a long file may not be parsed yet.
      if (offset + ref.to >= treeLength && treeLength < docLength) return;
      const found = stringConcatenationOf(ref.node, source, offset);
      if (found) out.push(found);
    },
  });
}

/** Every string concatenation in `state`, in document order. */
export function stringConcatenations(state: EditorState, tree: Tree = syntaxTree(state)): StringConcatenation[] {
  const out: StringConcatenation[] = [];
  collect(tree, 0, state.doc, tree.length, state.doc.length, out);
  return out.sort((a, b) => a.from - b.from);
}

/** The outermost expression of the left-nested `+` chain that `node` is part of. */
function topChain(node: SyntaxNode, source: Source): SyntaxNode {
  let chain = node;
  for (;;) {
    const parent = chain.parent;
    if (
      parent?.name === "BinaryExpression" &&
      isPlus(parent, source) &&
      parent.firstChild?.from === chain.from &&
      parent.firstChild?.to === chain.to
    ) {
      chain = parent;
      continue;
    }
    return chain;
  }
}

/** The string concatenation whose `+` chain contains `pos`. */
export function stringConcatenationAt(state: EditorState, pos: number): StringConcatenation | null {
  const tree = syntaxTree(state);
  const source: Source = (from, to) => state.sliceDoc(from, to);
  const seen = new Set<string>();
  for (const side of [1, -1] as const) {
    for (let node: SyntaxNode | null = tree.resolveInner(pos, side); node; node = node.parent) {
      if (node.name !== "BinaryExpression" || pos < node.from || pos > node.to) continue;
      const key = `${node.from}:${node.to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const top = topChain(node, source);
      if (!isPlus(top, source) || !parsedTo(state, top.to)) continue;
      const found = stringConcatenationOf(top, source);
      if (found) return found;
    }
  }
  return null;
}

function apply(view: EditorView, found: StringConcatenation) {
  view.dispatch({
    changes: { from: found.from, to: found.to, insert: found.insert },
    selection: { anchor: found.caret },
    userEvent: "input",
    scrollIntoView: true,
  });
}

function label(): string {
  return tx("Replace with template string");
}

/** The action at the caret: replace the string concatenation with a template literal. */
export function stringConcatenationIntentions(view: EditorView): ContributedIntention[] {
  return rewriteIntention(view, INTENTION_ID, label(), stringConcatenationAt);
}

function fixOf(view: EditorView, found: StringConcatenation, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: label(),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      apply(view, found);
    },
  };
}

/** The fix for each string concatenation of the diagnostic range `from..to`. */
export function stringConcatenationFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  const all = stringConcatenations(state);
  const exact = all.filter((found) => found.from === from && found.to === to);
  const inside = all.filter((found) => found.from >= from && found.to <= to);
  const matches = exact.length
    ? exact
    : inside.length
      ? inside
      : all.filter((found) => found.from <= to && found.to >= from);
  return matches.map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: StringConcatenation): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "info",
    message: tx("String concatenation is used instead of template literal"),
    source: "JavaScript and TypeScript",
    code: JS_STRING_CONCATENATION_INSPECTION,
  };
}

class StringConcatenationPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JS_STRING_CONCATENATION_PRODUCER);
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
    setFileDiagnostics(this.path, JS_STRING_CONCATENATION_PRODUCER, items);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private run() {
    const doc = docOf(this.view);
    if (!doc || isLibrarySource(doc)) return;
    if (!isOn()) {
      this.publish([]);
      return;
    }
    const state = this.view.state;
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    this.publish(stringConcatenations(state, tree).map((found) => diagnosticOf(state.doc, found)));
  }
}

/** Reports `"result: " + a + "."` as "String concatenation is used instead of template literal". */
export function stringConcatenationExtension(): Extension {
  return ViewPlugin.fromClass(StringConcatenationPlugin);
}
