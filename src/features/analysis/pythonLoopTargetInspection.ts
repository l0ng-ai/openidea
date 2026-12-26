/**
 * PyCharm's "Assignments to 'for' loop or 'with' statement parameter": an inner `for` or
 * `with` target that repeats a name already bound by an enclosing `for` or `with` target
 * in the same scope. The check reads only the Python syntax tree; `# noinspection`
 * comments come from the parser's facts.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { inspectionControlProviders, offsetsToRange, type EditorDocContext } from "@/editor/api";
import { holdFileDiagnostics, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspRequest } from "@/editor/lsp/lsp";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  PYTHON_LOOP_TARGET_INSPECTION,
  PYTHON_LOOP_TARGET_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const DEBOUNCE_MS = 400;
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
export function loopTargetFindings(state: EditorState): LoopTargetFinding[] {
  if (state.doc.length > MAX_LENGTH) return [];
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const findings: LoopTargetFinding[] = [];
  tree.iterate({
    enter(cursor) {
      const statement = cursor.node;
      if (statement.name !== "ForStatement" && statement.name !== "WithStatement") return;
      if (hasError(statement)) return;
      for (const target of statementTargets(statement, doc)) {
        for (let ancestor = statement.parent; ancestor; ancestor = ancestor.parent) {
          if (SCOPES.has(ancestor.name)) break;
          if (ancestor.name !== "ForStatement" && ancestor.name !== "WithStatement") continue;
          const declared = statementTargets(ancestor, doc);
          if (!declared.some((t) => t.name === target.name)) continue;
          // PY-12367: the `else` branch of a `for` loop runs after the loop and may reuse its names.
          if (ancestor.name === "ForStatement" && inElseBody(ancestor, statement.from, statement.to)) break;
          findings.push({ from: target.from, to: target.to, name: target.name });
          break;
        }
      }
    },
  });
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

/** What the last run read, for `# noinspection` Suppress rows. */
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Runs the inspection on Python documents and publishes its findings as local diagnostics. */
export function pythonLoopTargetInspectionExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const isOn = (profile: ProfileOverrides) =>
    profile[PYTHON_LOOP_TARGET_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_LOOP_TARGET_INSPECTION);
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_LOOP_TARGET_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_LOOP_TARGET_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      if (!isOn(inspectionProfile())) {
        clear();
        return;
      }
      const findings = loopTargetFindings(view.state);
      if (!findings.length) {
        clear();
        return;
      }
      try {
        const facts = await lspRequest(() => commands.docPythonFacts(ctx.doc));
        if (destroyed || current !== generation || view.state.doc !== doc) return;
        const profile = inspectionProfile();
        if (!isOn(profile)) {
          clear();
          return;
        }
        const diagnostics: Diagnostic[] = [];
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
        }
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_LOOP_TARGET_PRODUCER, [
          ...applyProfile(profile, PYTHON_LOOP_TARGET_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonLoopTargetInspection]", e);
      }
    };

    const schedule = (delay: number) => {
      clearTimeout(timer);
      generation++;
      timer = setTimeout(() => void run(), delay);
    };

    const offProfile = subscribeInspectionProfile(() => schedule(0));
    schedule(0);

    return {
      update: (update) => {
        if (update.docChanged) schedule(DEBOUNCE_MS);
      },
      destroy: () => {
        destroyed = true;
        generation++;
        clearTimeout(timer);
        offProfile();
        latestFacts.delete(view);
        release();
      },
    };
  });
  return [plugin, inspectionControlProviders.of((view, id) => suppressControls(view, id, latestFacts.get(view)))];
}
