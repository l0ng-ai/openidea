/**
 * PhpStorm's PhpIssetCanCheckNestedAccessDirectlyInspection
 * (`# noinspection PhpIssetCanCheckNestedAccessDirectlyInspection`) and quick fix.
 *
 * Reports redundant `isset(...)` calls next to a nested `isset(...)` call of the same access chain
 * in an `&&` chain: in `isset($a['a']) && isset($a['a']['b'])` the first call can be dropped, since
 * the second already checks it. The "Delete redundant isset calls" quick fix removes the shorter
 * call together with the `&&` and the whitespace that joins it to its longer neighbour.
 *
 * Only single-argument `isset(...)` calls that are direct operands of an `&&` chain are checked.
 * `&&` chains are flattened left to right (the grammar groups them left-associatively; parentheses
 * start a new chain), and only adjacent operands are compared: the shorter call has to stand right
 * before or after the strictly longer one, which may be separated by comments. An access chain
 * starts at a simple variable and walks non-nullsafe properties (`->name`, not `?->`) and subscripts
 * whose index is a string literal without interpolation, a number literal or a plain variable
 * (`$a['a']`, `$a[0]`, `$a[$i]`); steps compare by their source text. Calls, operators and nested
 * accesses in indices, static access (`::`), dynamic variables and dynamic property names are left
 * alone, as are parenthesized operands, multi-argument `isset`, `||`, `and`, `or` and `xor` chains,
 * and incomplete code.
 *
 * Deleting a check changes how many times offsetExists()/__isset() run for an object implementing
 * ArrayAccess or __isset, since PHP's `&&` short-circuits; as in PhpStorm, it is reported anyway.
 *
 * The inspection is on by default like PhpStorm's (public Qodana configurations exclude it, which
 * suggests it is on by default, though that is not certain); a profile can turn it off.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  PHP_ISSET_NESTED_ACCESS_INSPECTION,
  PHP_ISSET_NESTED_ACCESS_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INTENTION_ID = "php.deleteRedundantIssetCalls";
const INSPECT_DELAY = 300;

interface AccessStep {
  kind: "property" | "subscript";
  /** The property name, or the source text of the subscript index. */
  key: string;
}

interface AccessChain {
  /** The source text of the root variable, such as `$a`. */
  root: string;
  /** Steps from the root to the outermost access. */
  steps: AccessStep[];
}

interface IssetCall {
  call: SyntaxNode;
  chain: AccessChain;
}

export interface RedundantIssetCall {
  /** The redundant `isset(...)` call. */
  from: number;
  to: number;
  message: string;
  /** The edit that deletes the call together with the `&&` joining it to its longer neighbour. */
  change: { from: number; to: number; insert: string };
  /** Where the caret goes after `change`. */
  caret: number;
}

/** On by default; a profile can turn it off. */
const isOn = () =>
  inspectionProfile()[PHP_ISSET_NESTED_ACCESS_INSPECTION]?.enabled ??
  enabledByDefault(PHP_ISSET_NESTED_ACCESS_INSPECTION);

const messageOf = () => tx("'isset' can check nested access directly");

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

const isComment = (node: SyntaxNode) => node.name.endsWith("Comment");

/** Direct children of `node`, comments aside. */
function partsOf(node: SyntaxNode): SyntaxNode[] {
  return childrenOf(node).filter((child) => !isComment(child));
}

function hasError(node: SyntaxNode): boolean {
  if (node.type.isError) return true;
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

/** A constant subscript index: a string literal without interpolation, a number or a plain variable. */
function indexKey(node: SyntaxNode, doc: Text): string | null {
  if (node.name === "String") {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name !== "EscapeSequence") return null;
    }
    return doc.sliceString(node.from, node.to);
  }
  if (node.name === "Integer" || node.name === "Float" || node.name === "VariableName")
    return doc.sliceString(node.from, node.to);
  return null;
}

/** The variable access chain of `node`; null when any step is anything else. */
function accessChainOf(node: SyntaxNode, doc: Text): AccessChain | null {
  const steps: AccessStep[] = [];
  let current = node;
  for (;;) {
    if (current.name === "SubscriptExpression") {
      const parts = partsOf(current);
      if (parts.length !== 4) return null;
      const base = parts[0]!;
      const open = parts[1]!;
      const index = parts[2]!;
      const close = parts[3]!;
      if (open.name !== "[" || close.name !== "]") return null;
      const key = indexKey(index, doc);
      if (key === null) return null;
      steps.push({ kind: "subscript", key });
      current = base;
      continue;
    }
    if (current.name === "MemberExpression") {
      const parts = partsOf(current);
      if (parts.length !== 3) return null;
      const base = parts[0]!;
      const arrow = parts[1]!;
      const name = parts[2]!;
      if (arrow.name !== "->" || name.name !== "Name") return null;
      steps.push({ kind: "property", key: doc.sliceString(name.from, name.to) });
      current = base;
      continue;
    }
    break;
  }
  if (current.name !== "VariableName") return null;
  return { root: doc.sliceString(current.from, current.to), steps: steps.reverse() };
}

/** The single-argument `isset(...)` call at `node`, with the access chain of its argument. */
function issetCallOf(node: SyntaxNode, doc: Text): IssetCall | null {
  if (node.name !== "CallExpression") return null;
  const parts = partsOf(node);
  if (parts.length !== 2) return null;
  const callee = parts[0]!;
  const args = parts[1]!;
  if (callee.name !== "Name" || args.name !== "ArgList") return null;
  if (doc.sliceString(callee.from, callee.to).toLowerCase() !== "isset") return null;
  const inner = partsOf(args);
  if (inner.length !== 3 || inner[0]!.name !== "(" || inner[2]!.name !== ")") return null;
  const chain = accessChainOf(inner[1]!, doc);
  return chain ? { call: node, chain } : null;
}

function isAnd(node: SyntaxNode, doc: Text): boolean {
  if (node.name !== "BinaryExpression") return false;
  const operator = node.getChild("LogicOp");
  return operator !== null && doc.sliceString(operator.from, operator.to) === "&&";
}

/** The operands of a left-associative `&&` chain, left to right; null when it is not a plain one. */
function andChain(node: SyntaxNode, doc: Text): SyntaxNode[] | null {
  const parts = partsOf(node);
  if (parts.length !== 3) return null;
  const left = parts[0]!;
  const operator = parts[1]!;
  const right = parts[2]!;
  if (operator.name !== "LogicOp" || doc.sliceString(operator.from, operator.to) !== "&&") return null;
  if (left.name === "BinaryExpression" && isAnd(left, doc)) {
    const before = andChain(left, doc);
    return before ? [...before, right] : null;
  }
  return [left, right];
}

/** Whether `node` is the left, nested part of a larger `&&` chain, which reports its operands itself. */
function isLeftOfAnd(node: SyntaxNode, doc: Text): boolean {
  const parent = node.parent;
  if (!parent || !isAnd(parent, doc)) return false;
  const left = partsOf(parent)[0];
  return !!left && left.from === node.from && left.to === node.to;
}

/** The nearest statement around `node`, or the root for an expression in a declaration. */
function statementOf(node: SyntaxNode): SyntaxNode {
  let owner = node;
  while (owner.parent && !owner.name.endsWith("Statement")) owner = owner.parent;
  return owner;
}

function isStrictPrefix(shorter: AccessChain, longer: AccessChain): boolean {
  if (shorter.root !== longer.root || shorter.steps.length >= longer.steps.length) return false;
  return shorter.steps.every((step, index) => {
    const other = longer.steps[index]!;
    return step.kind === other.kind && step.key === other.key;
  });
}

function findingOf(call: SyntaxNode, change: { from: number; to: number }, message: string): RedundantIssetCall {
  return {
    from: call.from,
    to: call.to,
    message,
    change: { from: change.from, to: change.to, insert: "" },
    caret: change.from,
  };
}

/** Every redundant `isset(...)` call in `state`, in document order. */
export function redundantIssetCalls(state: EditorState, tree: Tree = syntaxTree(state)): RedundantIssetCall[] {
  const { doc } = state;
  const parsed = tree.length;
  const message = messageOf();
  const out: RedundantIssetCall[] = [];
  const seen = new Set<string>();
  tree.iterate({
    enter(ref) {
      if (ref.name !== "BinaryExpression") return;
      const node = ref.node;
      const operator = node.getChild("LogicOp");
      if (!operator || doc.sliceString(operator.from, operator.to) !== "&&") return;
      if (isLeftOfAnd(node, doc)) return;
      // The rest of a long file may not be parsed yet.
      if (parsed < doc.length && ref.to >= parsed) return;
      const owner = statementOf(node);
      if (parsed < doc.length && owner.to >= parsed) return;
      if (hasError(owner)) return;
      const operands = andChain(node, doc);
      if (!operands) return;
      const calls = operands.map((operand) => issetCallOf(operand, doc));
      for (let index = 0; index + 1 < calls.length; index++) {
        const first = calls[index];
        const second = calls[index + 1];
        if (!first || !second) continue;
        if (isStrictPrefix(first.chain, second.chain)) {
          const key = `${first.call.from}:${first.call.to}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(findingOf(first.call, { from: first.call.from, to: operands[index + 1]!.from }, message));
        } else if (isStrictPrefix(second.chain, first.chain)) {
          const key = `${second.call.from}:${second.call.to}`;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(findingOf(second.call, { from: operands[index]!.to, to: second.call.to }, message));
        }
      }
    },
  });
  return out.sort((a, b) => a.from - b.from);
}

/** The redundant `isset(...)` call whose range contains `pos`, if any. */
export function redundantIssetCallAt(state: EditorState, pos: number): RedundantIssetCall | null {
  return redundantIssetCalls(state).find((found) => pos >= found.from && pos <= found.to) ?? null;
}

function apply(view: EditorView, found: RedundantIssetCall) {
  view.dispatch({
    changes: found.change,
    selection: { anchor: found.caret },
    userEvent: "input",
    scrollIntoView: true,
  });
}

function fixOf(view: EditorView, found: RedundantIssetCall, doc: Text): ContributedIntention {
  return {
    id: INTENTION_ID,
    label: tx("Delete redundant isset calls"),
    icon: "bulb",
    quickFix: true,
    emphasis: true,
    run: () => {
      // The document may have changed while the popup was open.
      if (view.state.doc !== doc || view.state.readOnly || docOf(view)?.readOnly) return;
      const still = redundantIssetCallAt(view.state, found.from);
      const same =
        still &&
        still.from === found.from &&
        still.to === found.to &&
        still.change.from === found.change.from &&
        still.change.to === found.change.to;
      if (!same) return;
      apply(view, still);
    },
  };
}

/** The "Delete redundant isset calls" action at the caret: delete the redundant call and its `&&`. */
export function phpIssetNestedAccessIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const found = redundantIssetCallAt(state, state.selection.main.head);
  if (!found) return [];
  return [
    {
      id: INTENTION_ID,
      label: tx("Delete redundant isset calls"),
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        // The document may have changed while the popup waited for the language server.
        if (view.state.readOnly || docOf(view)?.readOnly) return;
        const now = redundantIssetCallAt(view.state, view.state.selection.main.head);
        if (!now) return;
        apply(view, now);
      },
    },
  ];
}

/** The fix for each redundant `isset(...)` call of the diagnostic range `from..to`. */
export function phpIssetNestedAccessFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly) return [];
  if (!isOn()) return [];
  const doc = state.doc;
  const all = redundantIssetCalls(state);
  const exact = all.filter((found) => found.from === from && found.to === to);
  const inside = all.filter((found) => found.from >= from && found.to <= to);
  const matches = exact.length
    ? exact
    : inside.length
      ? inside
      : all.filter((found) => found.from <= to && found.to >= from);
  return matches.map((found) => fixOf(view, found, doc));
}

function diagnosticOf(text: Text, found: RedundantIssetCall): Diagnostic {
  return {
    range: offsetsToRange(text, found.from, found.to),
    severity: "info",
    message: found.message,
    source: "PHP",
    code: PHP_ISSET_NESTED_ACCESS_INSPECTION,
  };
}

class IssetNestedAccessPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, PHP_ISSET_NESTED_ACCESS_PRODUCER);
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
    setFileDiagnostics(this.path, PHP_ISSET_NESTED_ACCESS_PRODUCER, items);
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
    const diagnostics = redundantIssetCalls(state, tree).map((found) => diagnosticOf(state.doc, found));
    const now = inspectionProfile();
    this.publish([...applyProfile(now, PHP_ISSET_NESTED_ACCESS_PRODUCER, diagnostics)]);
  }
}

/** Reports redundant `isset(...)` calls that a nested `isset(...)` call in the same `&&` chain covers. */
export function phpIssetNestedAccessExtension(): Extension {
  return ViewPlugin.fromClass(IssetNestedAccessPlugin);
}
