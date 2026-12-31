/**
 * PhpStorm's "'switch' can be replaced with 'match' expression" inspection and quick fix (PHP 8.0+).
 *
 * A `switch` whose every branch assigns the same variable, or whose every branch returns a value,
 * becomes one `match` expression:
 *
 *     switch ($x) {                         $r = match ($x) {
 *         case 1: $r = 'a'; break;              1 => 'a',
 *         case 2: case 3: $r = 'b'; break;      2, 3 => 'b',
 *         default: $r = 'c';                    default => 'c',
 *     }                                     };
 *
 * A branch may also throw (`default => throw new E()`). It needs a `default` branch, since `match`
 * throws where `switch` would do nothing; every branch but the last must end with `break;`, except
 * after `return` or `throw`. Branches with other statements, `break 2`, the `switch (): endswitch;`
 * form, comments and incomplete code are left alone. Note that `match` compares with `===`, where
 * `switch` compares with `==`: next to a boolean, as in `switch (true)`, the other side is cast to
 * `bool`, so the same branch runs. A `switch` that mixes boolean and other conditions is left alone,
 * unless its value is a boolean. The check reads only the syntax tree.
 */
import { ensureSyntaxTree, getIndentUnit, indentString, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  PHP_SWITCH_MATCH_INSPECTION,
  PHP_SWITCH_MATCH_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { useProject } from "@/platform/project";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INTENTION_ID = "php.replaceSwitchWithMatch";
const INSPECT_DELAY = 300;

export interface SwitchMatch {
  /** The `switch` keyword, which is reported. */
  keywordFrom: number;
  keywordTo: number;
  /** The `switch (…)` header, where Alt+Enter offers the fix. */
  headerTo: number;
  /** The whole statement, which the fix replaces. */
  from: number;
  to: number;
  insert: string;
}

const isOn = () =>
  inspectionProfile()[PHP_SWITCH_MATCH_INSPECTION]?.enabled ?? enabledByDefault(PHP_SWITCH_MATCH_INSPECTION);

function levelAllows(): boolean {
  const level = Number(useProject.getState().settings?.languages?.php?.languageLevel);
  return !level || level >= 8;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function hasCommentOrError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ name, type }) => {
    if (type.isError || name.endsWith("Comment")) found = true;
  });
  return found;
}

const text = (doc: Text, node: SyntaxNode) => doc.sliceString(node.from, node.to);

/** The leaf tokens of `node`, so that `$a[ 'k' ]` and `$a['k']` compare equal. */
function tokens(node: SyntaxNode, doc: Text): string {
  const out: string[] = [];
  node.cursor().iterate((ref) => {
    if (!ref.node.firstChild) out.push(doc.sliceString(ref.from, ref.to));
  });
  return out.join(" ");
}

/** PHP's own functions that return a boolean, with the `isset` and `empty` constructs. */
const BOOLEAN_CALL = new RegExp(
  `^\\\\?(?:${[
    "isset|empty|defined|checkdate|in_array|array_is_list|array_key_exists|str_(?:contains|starts_with|ends_with)",
    "is_(?:a|array|bool|callable|countable|double|float|int|integer|iterable|long|null|numeric|object|resource|scalar|string)",
    "is_(?:dir|executable|file|finite|infinite|link|nan|readable|subclass_of|writable|writeable)",
    "ctype_\\w+|(?:class|enum|file|function|interface|method|property|trait)_exists",
  ].join("|")})$`,
  "i",
);

/** Whether the syntax of `node` alone says that its value is a boolean. */
function isBoolean(node: SyntaxNode, doc: Text): boolean {
  const parts = childrenOf(node);
  switch (node.name) {
    case "Boolean":
      return true;
    case "QualifiedName":
      return /^\\(?:true|false)$/i.test(text(doc, node));
    case "ParenthesizedExpression":
      return parts.length === 3 && isBoolean(parts[1]!, doc);
    case "UnaryExpression":
      return text(doc, parts[0]!) === "!";
    case "CastExpression":
      return /^bool(?:ean)?$/i.test(text(doc, parts[1]!));
    case "CallExpression":
      return BOOLEAN_CALL.test(text(doc, parts[0]!));
    case "BinaryExpression": {
      const operator = parts[1]!;
      if (operator.name !== "CompareOp" && operator.name !== "LogicOp") return false;
      return !["<=>", "??", "|>"].includes(text(doc, operator));
    }
    default:
      return false;
  }
}

/** Expressions that `(bool)` applies to as a whole. */
const CAST_OPERANDS = new Set([
  "CallExpression",
  "Integer",
  "MemberExpression",
  "ParenthesizedExpression",
  "ScopedExpression",
  "String",
  "SubscriptExpression",
  "VariableName",
]);

/** `node` as a boolean: `preg_match($p, $s)` becomes `(bool) preg_match($p, $s)`. */
function booleanText(node: SyntaxNode, doc: Text): string {
  const source = text(doc, node);
  if (isBoolean(node, doc)) return source;
  return CAST_OPERANDS.has(node.name) ? `(bool) ${source}` : `(bool) (${source})`;
}

type Arm =
  | { kind: "assign"; target: SyntaxNode; value: string }
  | { kind: "return"; value: string }
  | { kind: "throw"; value: string };

/** What a branch's statements do, and whether they end with `break;`; null when it does anything else. */
function armOf(statements: SyntaxNode[], doc: Text): { arm: Arm; breaks: boolean } | null {
  let body = statements;
  let breaks = false;
  const last = body.at(-1);
  if (last?.name === "BreakStatement") {
    if (childrenOf(last).length !== 2) return null; // `break 2;`
    breaks = true;
    body = body.slice(0, -1);
  }
  if (body.length !== 1) return null;
  const statement = body[0]!;
  if (statement.name === "ReturnStatement") {
    const parts = childrenOf(statement);
    if (parts.length !== 3) return null;
    return { arm: { kind: "return", value: text(doc, parts[1]!) }, breaks: true };
  }
  if (statement.name !== "ExpressionStatement") return null;
  const expr = statement.firstChild!;
  if (expr.name === "ThrowExpression") return { arm: { kind: "throw", value: text(doc, expr) }, breaks: true };
  if (expr.name !== "AssignmentExpression") return null;
  const parts = childrenOf(expr);
  if (parts.length !== 3 || text(doc, parts[1]!) !== "=") return null;
  return { arm: { kind: "assign", target: parts[0]!, value: text(doc, parts[2]!) }, breaks };
}

function findingOf(statement: SyntaxNode, state: EditorState): SwitchMatch | null {
  const doc = state.doc;
  const [keyword, subject, block] = childrenOf(statement);
  if (keyword?.name !== "switch" || subject?.name !== "ParenthesizedExpression" || block?.name !== "Block") return null;
  if (hasCommentOrError(statement)) return null;
  const branches = childrenOf(block).filter((n) => n.name === "CaseStatement" || n.name === "DefaultStatement");
  if (!branches.length) return null;

  const arms: Array<{ conditions: SyntaxNode[] | null; arm: Arm }> = [];
  let pending: SyntaxNode[] = [];
  let isDefault = false;
  for (const [index, branch] of branches.entries()) {
    const parts = childrenOf(branch);
    const separator = parts.findIndex((p) => p.name === ":" || p.name === ";");
    if (separator < 0) return null;
    if (branch.name === "DefaultStatement") isDefault = true;
    else {
      if (separator !== 2) return null;
      pending.push(parts[1]!);
    }
    const statements = parts.slice(separator + 1);
    // An empty branch falls through to the next one.
    if (!statements.length) {
      if (index === branches.length - 1) return null;
      continue;
    }
    const found = armOf(statements, doc);
    if (!found || (!found.breaks && index < branches.length - 1)) return null;
    // The conditions next to `default` are dropped, but a later branch could match them.
    if (isDefault && pending.length && index < branches.length - 1) return null;
    arms.push({ conditions: isDefault ? null : pending, arm: found.arm });
    pending = [];
    isDefault = false;
  }
  if (arms.filter((a) => a.conditions === null).length !== 1) return null;

  const valued = arms.filter((a) => a.arm.kind !== "throw");
  if (!valued.length) return null;
  const first = valued[0]!.arm;
  let head: string;
  if (first.kind === "return") {
    if (valued.some((a) => a.arm.kind !== "return")) return null;
    head = "return ";
  } else if (first.kind === "assign") {
    const target = tokens(first.target, doc);
    if (valued.some((a) => a.arm.kind !== "assign" || tokens(a.arm.target, doc) !== target)) return null;
    head = `${text(doc, first.target)} = `;
  } else return null;

  // `==` compares as booleans when either side is one.
  const value = subject.firstChild!.nextSibling!;
  const conditions = arms.flatMap((a) => a.conditions ?? []);
  const booleanSubject = isBoolean(value, doc);
  const castSubject = !booleanSubject && conditions.some((c) => isBoolean(c, doc));
  // `case true:` takes 2 as well as true, and `case 2:` takes only 2: no one value of the subject fits both.
  if (castSubject && !conditions.every((c) => isBoolean(c, doc))) return null;
  const conditionText = (c: SyntaxNode) => (booleanSubject ? booleanText(c, doc) : text(doc, c));

  const line = doc.lineAt(statement.from);
  const indent = /^\s*/.exec(line.text)![0];
  // The arms keep the indentation of the first `case` when it starts a line.
  const caseLine = doc.lineAt(branches[0]!.from);
  const caseIndent = caseLine.text.slice(0, branches[0]!.from - caseLine.from);
  const armIndent =
    caseLine.number > line.number && /^\s*$/.test(caseIndent) && caseIndent.length > indent.length
      ? caseIndent
      : indent + indentString(state, getIndentUnit(state));
  const body = arms
    .map((a) => `${armIndent}${a.conditions?.map(conditionText).join(", ") ?? "default"} => ${a.arm.value},`)
    .join("\n");
  const insert = `${head}match ${castSubject ? `(${booleanText(value, doc)})` : text(doc, subject)} {\n${body}\n${indent}};`;
  return {
    keywordFrom: keyword.from,
    keywordTo: keyword.to,
    headerTo: subject.to,
    from: statement.from,
    to: statement.to,
    insert,
  };
}

/** Every `switch` in `state` that can become a `match` expression, in document order. */
export function switchMatches(state: EditorState, tree: Tree = syntaxTree(state)): SwitchMatch[] {
  if (!levelAllows()) return [];
  const parsed = tree.length;
  const out: SwitchMatch[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "SwitchStatement") return;
      if (parsed < state.doc.length && ref.to >= parsed) return;
      const found = findingOf(ref.node, state);
      if (found) out.push(found);
    },
  });
  return out;
}

const editable = (view: EditorView) => !view.state.readOnly && !docOf(view)?.readOnly;

function intentionOf(view: EditorView, found: SwitchMatch, quickFix: boolean): ContributedIntention {
  const doc = view.state.doc;
  return {
    id: INTENTION_ID,
    label: tx("Replace 'switch' with 'match'"),
    icon: "bulb",
    quickFix,
    emphasis: quickFix,
    run: () => {
      if (view.state.doc !== doc || !editable(view)) return;
      view.dispatch({
        changes: { from: found.from, to: found.to, insert: found.insert },
        selection: { anchor: found.from },
        userEvent: "input",
        scrollIntoView: true,
      });
    },
  };
}

/** "Replace 'switch' with 'match'" with the caret on the `switch (…)` header. */
export function phpSwitchMatchIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (!editable(view) || !state.selection.main.empty) return [];
  const head = state.selection.main.head;
  const found = switchMatches(state).filter((f) => head >= f.keywordFrom && head <= f.headerTo);
  return found.slice(-1).map((f) => intentionOf(view, f, isOn()));
}

/** The fix for the `switch` keyword reported at `from..to`. */
export function phpSwitchMatchFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  if (!editable(view) || !isOn()) return [];
  return switchMatches(view.state)
    .filter((f) => f.keywordFrom === from && f.keywordTo === to)
    .map((f) => intentionOf(view, f, true));
}

class SwitchMatchPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, PHP_SWITCH_MATCH_PRODUCER);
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

  private run() {
    const ctx = docOf(this.view);
    if (!ctx || isLibrarySource(ctx) || !this.path) return;
    const state = this.view.state;
    const items: Diagnostic[] = isOn()
      ? switchMatches(state, ensureSyntaxTree(state, state.doc.length, 500) ?? undefined).map((f) => ({
          range: offsetsToRange(state.doc, f.keywordFrom, f.keywordTo),
          severity: "info",
          message: tx("'switch' can be replaced with 'match' expression"),
          source: "PHP",
          code: PHP_SWITCH_MATCH_INSPECTION,
        }))
      : [];
    setFileDiagnostics(this.path, PHP_SWITCH_MATCH_PRODUCER, [
      ...applyProfile(inspectionProfile(), PHP_SWITCH_MATCH_PRODUCER, items),
    ]);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }
}

/** Reports `switch` statements that can become a `match` expression, in PHP files. */
export function phpSwitchMatchExtension(): Extension {
  return ViewPlugin.fromClass(SwitchMatchPlugin);
}
