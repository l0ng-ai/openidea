/**
 * PyCharm's "Assignments to 'for' loop or 'with' statement parameter": an inner `for` or
 * `with` target that repeats a name already bound by an enclosing `for` or `with` target
 * in the same scope. The check reads only the Python syntax tree; `# noinspection`
 * comments come from the parser's facts.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { SyntaxNode, Tree } from "@lezer/common";
import { inspectionControlProviders, offsetsToRange, type EditorDocContext } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  PYTHON_LOOP_TARGET_INSPECTION,
  PYTHON_LOOP_TARGET_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { nodesNamed } from "./pythonNodes";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import { latestSyntaxFacts, pythonSyntaxInspection, pythonSyntaxExtensions } from "./pythonSyntaxRunner";

/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const SOURCE = "Python";

export interface LoopTargetFinding {
  from: number;
  to: number;
  name: string;
}

/** Statements that start a scope of their own: an inner loop never conflicts across them. */
const SCOPES = new Set(["FunctionDefinition", "ClassDefinition", "LambdaExpression"]);
/** Target expressions whose parts are target expressions of their own. */
const CONTAINERS = new Set(["TupleExpression", "ArrayExpression", "ParenthesizedExpression"]);

interface Target {
  name: string;
  from: number;
  to: number;
}

/** Collects the variable names a target expression binds; `_` and attribute/subscript targets are left out. */
function collectTargets(node: SyntaxNode, doc: Text, out: Target[]): void {
  if (node.name === "VariableName") {
    const name = doc.sliceString(node.from, node.to);
    if (name !== "_") out.push({ name, from: node.from, to: node.to });
    return;
  }
  if (!CONTAINERS.has(node.name)) return;
  for (let child = node.firstChild; child; child = child.nextSibling) collectTargets(child, doc, out);
}

/** The target names of a `for` or `with` statement, with the variables that declare them. */
function statementTargets(statement: SyntaxNode, doc: Text): Target[] {
  const out: Target[] = [];
  if (statement.name === "ForStatement") {
    let collecting = false;
    let foundIn = false;
    for (let child = statement.firstChild; child; child = child.nextSibling) {
      if (child.name === "for") {
        collecting = true;
        continue;
      }
      if (!collecting) continue;
      if (child.name === "in") {
        foundIn = true;
        break;
      }
      if (child.name === "Body") break;
      collectTargets(child, doc, out);
    }
    return foundIn ? out : [];
  }
  if (statement.name === "WithStatement") {
    let afterWith = false;
    for (let child = statement.firstChild; child; child = child.nextSibling) {
      if (child.name === "with") {
        afterWith = true;
        continue;
      }
      if (!afterWith) continue;
      if (child.name === "Body") break;
      if (child.name !== "as") continue;
      const target = child.nextSibling;
      if (target && target.name !== "Body") collectTargets(target, doc, out);
    }
    return afterWith ? out : [];
  }
  return [];
}

function hasError(node: SyntaxNode): boolean {
  if (node.type.isError) return true;
  let error = false;
  node.cursor().iterate((n) => {
    if (n.type.isError) error = true;
    return !error;
  });
  return error;
}

/** Whether [from, to) lies inside `statement`'s `else` body. */
function inElseBody(statement: SyntaxNode, from: number, to: number): boolean {
  for (let child = statement.firstChild; child; child = child.nextSibling) {
    if (child.name !== "else") continue;
    const body = child.nextSibling;
    return !!body && body.name === "Body" && from >= body.from && to <= body.to;
  }
  return false;
}

/** Target variables in `state` that repeat a name bound by an enclosing `for` or `with` target. */
export function loopTargetFindings(state: EditorState, tree?: Tree): LoopTargetFinding[] {
  if (state.doc.length > MAX_LENGTH) return [];
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const findings: LoopTargetFinding[] = [];
  const visit = (statement: SyntaxNode) => {
    // Climb first: with no enclosing for/with before a scope, no finding is possible.
    const ancestors: SyntaxNode[] = [];
    for (let ancestor = statement.parent; ancestor; ancestor = ancestor.parent) {
      if (SCOPES.has(ancestor.name)) break;
      if (ancestor.name === "ForStatement" || ancestor.name === "WithStatement") ancestors.push(ancestor);
    }
    if (!ancestors.length) return;
    const targets = statementTargets(statement, doc);
    if (!targets.length) return;
    if (hasError(statement)) return;
    const declared: (Target[] | undefined)[] = new Array(ancestors.length);
    for (const target of targets) {
      for (let i = 0; i < ancestors.length; i++) {
        const ancestor = ancestors[i]!;
        let ancestorTargets = declared[i];
        if (!ancestorTargets) {
          ancestorTargets = statementTargets(ancestor, doc);
          declared[i] = ancestorTargets;
        }
        if (!ancestorTargets.some((t) => t.name === target.name)) continue;
        // PY-12367: the `else` branch of a `for` loop runs after the loop and may reuse its names.
        if (ancestor.name === "ForStatement" && inElseBody(ancestor, statement.from, statement.to)) break;
        findings.push({ from: target.from, to: target.to, name: target.name });
        break;
      }
    }
  };
  for (const name of ["ForStatement", "WithStatement"]) {
    for (const statement of nodesNamed(tree, name)) visit(statement);
  }
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

const isOn = (profile: ProfileOverrides) =>
  profile[PYTHON_LOOP_TARGET_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_LOOP_TARGET_INSPECTION);

/** Runs the inspection on Python documents and publishes its findings as local diagnostics. */
export function pythonLoopTargetInspectionExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonLoopTargetInspection]);
}

export const pythonLoopTargetInspection = pythonSyntaxInspection<LoopTargetFinding>({
  producer: PYTHON_LOOP_TARGET_PRODUCER,
  debugName: "pythonLoopTargetInspection",
  isOn,
  maxLength: MAX_LENGTH,
  find: (state, tree) => loopTargetFindings(state, tree),
  report: (doc: Text, findings: readonly LoopTargetFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: LoopTargetFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "info",
        message: tx`Variable \`${finding.name}\` is already declared in \`for\` loop or \`with\` statement above`,
        source: SOURCE,
        code: PYTHON_LOOP_TARGET_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  keepFactsOnSchedule: true,
  controls: () => [
    inspectionControlProviders.of((view, id) =>
      suppressControls(view, id, latestSyntaxFacts(view, PYTHON_LOOP_TARGET_PRODUCER)),
    ),
  ],
});
