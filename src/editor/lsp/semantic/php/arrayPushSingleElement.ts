/**
 * PhpStorm's PhpArrayPushWithOneElementInspection and quick fix.
 *
 * An `array_push($array, $value)` call that adds a single element is reported as "Only one
 * element in 'array_push'". The "Replace with array append" quick fix rewrites it as
 * `$array[] = $value`, which adds no overhead of calling a function.
 *
 * Only a call that is a whole expression statement is reported: its callee must be `array_push`
 * in any case or `\array_push`, and it must have exactly two arguments with no spread, no named
 * arguments and no comments inside; a trailing comma after the value is accepted. The first
 * argument must be writable by `[]`: a variable, a property or static property chain, optionally
 * followed by subscripts with an index. Calls whose return value is used, calls with more or
 * fewer elements, calls with a relative namespace name (such as `Foo\array_push`), method and static calls, non-writable targets,
 * calls with comments inside and incomplete code are left alone.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION,
  PHP_ARRAY_PUSH_SINGLE_ELEMENT_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INTENTION_ID = "php.replaceWithArrayAppend";
const INSPECT_DELAY = 300;

export interface ArrayPushSingleElement {
  /** The whole `array_push(…)` call. */
  from: number;
  to: number;
  /** The PhpStorm message. */
  message: string;
  /** The edit that rewrites the call as `$array[] = $value`. */
  change: { from: number; to: number; insert: string };
  /** Where the caret goes after `change`. */
  caret: number;
}

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION]?.enabled ??
  enabledByDefault(PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION);

function messageOf(): string {
  return tx("Only one element in 'array_push'");
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

const isComment = (node: SyntaxNode) => node.name.endsWith("Comment");

function hasCommentOrError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name, type }) => {
    if (type.isError || name.endsWith("Comment")) found = true;
  });
  return found;
}

/** `array_push` in any case or `\array_push`; never a namespaced name, member or other callee. */
function isArrayPushCallee(node: SyntaxNode, doc: Text): boolean {
  if (node.name === "Name") return doc.sliceString(node.from, node.to).toLowerCase() === "array_push";
  if (node.name !== "QualifiedName") return false;
  const parts = childrenOf(node).filter((part) => !isComment(part));
  return (
    parts.length === 2 &&
    doc.sliceString(parts[0]!.from, parts[0]!.to) === "\\" &&
    parts[1]!.name === "Name" &&
    doc.sliceString(parts[1]!.from, parts[1]!.to).toLowerCase() === "array_push"
  );
}

/** Whether `$target[] = …` is a valid append to `node`. */
function isAppendableTarget(node: SyntaxNode): boolean {
  switch (node.name) {
    case "VariableName":
      return true;
    case "SubscriptExpression": {
      const parts = childrenOf(node);
      return (
        parts.length === 4 &&
        parts[1]?.name === "[" &&
        parts[2]?.name !== "]" &&
        parts[3]?.name === "]" &&
        isAppendableTarget(parts[0]!)
      );
    }
    case "MemberExpression": {
      const parts = childrenOf(node);
      const operator = parts.findIndex((part) => part.name === "->" || part.name === "?->");
      return (
        operator > 0 && parts[operator]!.name === "->" && operator < parts.length - 1 && isAppendableTarget(parts[0]!)
      );
    }
    case "ScopedExpression": {
      const parts = childrenOf(node);
      const [object, operator, member] = parts;
      if (parts.length !== 3 || operator?.name !== "::" || member?.name !== "ClassMemberName") return false;
      if (!object || !["Name", "VariableName", "QualifiedName", "static"].includes(object.name)) return false;
      const inner = childrenOf(member);
      return inner.length === 1 && inner[0]!.name === "VariableName";
    }
    default:
      return false;
  }
}

/** The two arguments of `array_push(array, value)`, with a trailing comma allowed; null otherwise. */
function argumentsOf(call: SyntaxNode): { array: SyntaxNode; value: SyntaxNode } | null {
  const callParts = childrenOf(call);
  if (callParts.length !== 2) return null;
  const argList = callParts[1]!;
  if (argList.name !== "ArgList") return null;
  const argParts = childrenOf(argList);
  if (argParts[0]?.name !== "(" || argParts.at(-1)?.name !== ")") return null;
  const groups: SyntaxNode[][] = [[]];
  for (const part of argParts.slice(1, -1)) {
    if (part.name === ",") groups.push([]);
    else groups[groups.length - 1]!.push(part);
  }
  // PHP 7.3 allows a trailing comma after the value: `array_push($a, $v,)`.
  if (groups.length > 1 && groups.at(-1)!.length === 0) groups.pop();
  if (groups.length !== 2) return null;
  const arrayParts = groups[0]!;
  const valueParts = groups[1]!;
  if (arrayParts.length !== 1 || valueParts.length !== 1) return null;
  const array = arrayParts[0]!;
  const value = valueParts[0]!;
  if (array.name === "SpreadArgument" || array.name === "NamedArgument") return null;
  if (value.name === "SpreadArgument" || value.name === "NamedArgument") return null;
  return { array, value };
}

function findingOf(call: SyntaxNode, doc: Text): ArrayPushSingleElement | null {
  // Only a whole expression statement: `array_push(…);` alone.
  const statement = call.parent;
  if (statement?.name !== "ExpressionStatement") return null;
  const statementParts = childrenOf(statement).filter((part) => !isComment(part));
  if (
    statementParts.length !== 2 ||
    statementParts[0]!.from !== call.from ||
    statementParts[0]!.to !== call.to ||
    statementParts[1]!.name !== ";"
  )
    return null;
  const callParts = childrenOf(call);
  if (callParts.length !== 2) return null;
  const callee = callParts[0]!;
  if (!isArrayPushCallee(callee, doc) || hasCommentOrError(call)) return null;
  const args = argumentsOf(call);
  if (!args || !isAppendableTarget(args.array)) return null;
  // `and`, `or` and `xor` bind looser than `=`: `$a[] = $x and $y` would append `$x`.
  const operator = args.value.name === "BinaryExpression" ? args.value.getChild("LogicOp") : null;
  if (operator && /^(?:and|or|xor)$/i.test(doc.sliceString(operator.from, operator.to))) return null;
  const arrayText = doc.sliceString(args.array.from, args.array.to);
  const valueText = doc.sliceString(args.value.from, args.value.to);
  const insert = `${arrayText}[] = ${valueText}`;
  return {
    from: call.from,
    to: call.to,
    message: messageOf(),
    change: { from: call.from, to: call.to, insert },
    caret: call.from + insert.length,
  };
}

/** Every single-element `array_push()` statement in `state`, in document order. */
export function arrayPushSingleElements(state: EditorState, tree: Tree = syntaxTree(state)): ArrayPushSingleElement[] {
  const { doc } = state;
  const parsed = tree.length;
  const out: ArrayPushSingleElement[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "CallExpression") return;
      // The rest of a long file may not be parsed yet.
      if (parsed < doc.length && ref.to >= parsed) return;
      const found = findingOf(ref.node, doc);
      if (found) out.push(found);
    },
  });
  return out.sort((a, b) => a.from - b.from);
}

/** The single-element `array_push()` call whose range contains `pos`, if any. */
export function arrayPushSingleElementAt(state: EditorState, pos: number): ArrayPushSingleElement | null {
  return arrayPushSingleElements(state).find((found) => pos >= found.from && pos <= found.to) ?? null;
}

function apply(view: EditorView, found: ArrayPushSingleElement) {
  view.dispatch({
    changes: found.change,
    selection: { anchor: found.caret },
    userEvent: "input",
    scrollIntoView: true,
  });
}

function fixOf(view: EditorView, found: ArrayPushSingleElement, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Replace with array append"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const still = arrayPushSingleElementAt(view.state, found.from);
      if (!still || still.from !== found.from || still.to !== found.to) return;
      apply(view, still);
    },
  };
}

/** The "Replace with array append" action at the caret: rewrite `array_push($a, $v)` as `$a[] = $v`. */
export function phpArrayPushSingleElementIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = arrayPushSingleElementAt(state, state.selection.main.head);
  if (!found) return [];
  return [
    {
      id: INTENTION_ID,
      label: tx("Replace with array append"),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup waited for the language server.
        if (view.state.readOnly || docOf(view)?.readOnly) return;
        const now = arrayPushSingleElementAt(view.state, view.state.selection.main.head);
        if (!now) return;
        apply(view, now);
      },
    },
  ];
}

/** The fix for each single-element `array_push()` call of the diagnostic range `from..to`. */
export function phpArrayPushSingleElementFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  const all = arrayPushSingleElements(state);
  const exact = all.filter((found) => found.from === from && found.to === to);
  const inside = all.filter((found) => found.from >= from && found.to <= to);
  const matches = exact.length
    ? exact
    : inside.length
      ? inside
      : all.filter((found) => found.from <= to && found.to >= from);
  return matches.map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: ArrayPushSingleElement): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "info",
    message: found.message,
    source: "PHP",
    code: PHP_ARRAY_PUSH_SINGLE_ELEMENT_INSPECTION,
  };
}

class ArrayPushSingleElementPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, PHP_ARRAY_PUSH_SINGLE_ELEMENT_PRODUCER);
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
    setFileDiagnostics(this.path, PHP_ARRAY_PUSH_SINGLE_ELEMENT_PRODUCER, items);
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
    const diagnostics = arrayPushSingleElements(state, tree).map((found) => diagnosticOf(state.doc, found));
    const now = inspectionProfile();
    this.publish([...applyProfile(now, PHP_ARRAY_PUSH_SINGLE_ELEMENT_PRODUCER, diagnostics)]);
  }
}

/** Reports single-element `array_push()` calls in PHP files. */
export function arrayPushSingleElementExtension(): Extension {
  return ViewPlugin.fromClass(ArrayPushSingleElementPlugin);
}
