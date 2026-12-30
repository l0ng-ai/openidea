/**
 * PyCharm's "Shadowing built-in names" inspection: function and class definitions, parameters
 * and unqualified assignment targets named like a Python built-in. Syntax only: declarations are
 * collected from the Lezer tree, and those whose scope owner is a class are left alone, as in
 * PyCharm's `PyShadowingBuiltinsInspection`.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import {
  inspectionControlProviders,
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { inspectionsAt } from "@/editor/lsp/diagnostics";
import { startRename } from "@/editor/lsp/rename";
import { PYTHON_BUILTIN_NAMES } from "@/editor/lsp/semantic/python/highlight";
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  inspectionProfile,
  PYTHON_SHADOWING_BUILTINS_INSPECTION,
  PYTHON_SHADOWING_BUILTINS_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxInspection,
  pythonSyntaxExtensions,
} from "./pythonSyntaxRunner";

const PYTHON_SOURCE = "Python";
const COMPREHENSIONS = new Set([
  "ArrayComprehensionExpression",
  "SetComprehensionExpression",
  "DictionaryComprehensionExpression",
  "ComprehensionExpression",
]);
const TARGET_CONTAINERS = new Set(["TupleExpression", "ArrayExpression", "ParenthesizedExpression"]);

export interface ShadowingBuiltinFinding {
  from: number;
  to: number;
  name: string;
}

type ScopeKind = "module" | "class" | "function" | "lambda" | "comprehension";

interface Scope {
  kind: ScopeKind;
}

export interface Binding {
  name: string;
  from: number;
  to: number;
  scope: Scope;
  report: boolean;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

function firstDirect(node: SyntaxNode, name: string): SyntaxNode | null {
  for (let child = node.firstChild; child; child = child.nextSibling) if (child.name === name) return child;
  return null;
}

function walkBindings(tree: Tree, doc: Text): Binding[] {
  const bindings: Binding[] = [];
  const add = (scope: Scope, node: SyntaxNode, report: boolean) => {
    bindings.push({
      name: doc.sliceString(node.from, node.to),
      from: node.from,
      to: node.to,
      scope,
      report,
    });
  };

  /** Unqualified variable targets of a pattern; attribute and subscript targets bind nothing here. */
  const addTarget = (node: SyntaxNode, scope: Scope, report: boolean) => {
    if (node.name === "VariableName") {
      add(scope, node, report);
      return;
    }
    if (!TARGET_CONTAINERS.has(node.name)) return;
    for (let child = node.firstChild; child; child = child.nextSibling) addTarget(child, scope, report);
  };

  const addParameters = (list: SyntaxNode, scope: Scope) => {
    let previous: SyntaxNode | null = null;
    for (let child = list.firstChild; child; child = child.nextSibling) {
      if (child.name === "Comment") continue;
      const skipped =
        previous !== null && (previous.name === "AssignOp" || previous.name === "*" || previous.name === "**");
      if (child.name === "VariableName" && !skipped) add(scope, child, true);
      previous = child;
    }
  };

  /** `with ... as name` and `except ... as name` targets: the node following an `as` token. */
  const addAsTargets = (node: SyntaxNode, scope: Scope) => {
    const children = childrenOf(node);
    for (let i = 0; i < children.length; i++) {
      if (children[i]!.name !== "as") continue;
      let next = i + 1;
      while (next < children.length && children[next]!.name === "Comment") next++;
      if (next < children.length) addTarget(children[next]!, scope, true);
    }
  };

  const addAssignmentTargets = (node: SyntaxNode, scope: Scope) => {
    const children = childrenOf(node);
    const typeAt = children.findIndex((child) => child.name === "TypeDef");
    if (typeAt >= 0) {
      for (let i = 0; i < typeAt; i++) addTarget(children[i]!, scope, true);
      return;
    }
    const segments: SyntaxNode[][] = [[]];
    for (const child of children) {
      if (child.name === "AssignOp") segments.push([]);
      else segments[segments.length - 1]!.push(child);
    }
    if (segments.length < 2) return;
    for (const segment of segments.slice(0, -1)) for (const child of segment) addTarget(child, scope, true);
  };

  const addUpdateTargets = (node: SyntaxNode, scope: Scope) => {
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === "UpdateOp") break;
      addTarget(child, scope, true);
    }
  };

  const addForTargets = (node: SyntaxNode, scope: Scope) => {
    let target = false;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === "for") {
        target = true;
        continue;
      }
      if (!target) continue;
      if (child.name === "in") break;
      addTarget(child, scope, true);
    }
  };

  const addComprehensionTargets = (node: SyntaxNode, scope: Scope) => {
    let target = false;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      if (child.name === "for") {
        target = true;
        continue;
      }
      if (!target) continue;
      if (child.name === "in") {
        target = false;
        continue;
      }
      addTarget(child, scope, true);
    }
  };

  const walkChildren = (node: SyntaxNode, scope: Scope) => {
    for (let child = node.firstChild; child; child = child.nextSibling) walk(child, scope);
  };

  const walk = (node: SyntaxNode, scope: Scope) => {
    switch (node.name) {
      case "FunctionDefinition": {
        const name = firstDirect(node, "VariableName");
        if (name) add(scope, name, true);
        const inner: Scope = { kind: "function" };
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.name === "Body") walk(child, inner);
          else if (child.name === "ParamList") {
            addParameters(child, inner);
            // Defaults and annotations evaluate in the enclosing scope.
            walkChildren(child, scope);
          } else walk(child, scope);
        }
        return;
      }
      case "ClassDefinition": {
        const name = firstDirect(node, "VariableName");
        if (name) add(scope, name, true);
        const inner: Scope = { kind: "class" };
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.name === "Body") walk(child, inner);
          else walk(child, scope);
        }
        return;
      }
      case "LambdaExpression": {
        const inner: Scope = { kind: "lambda" };
        let body = false;
        for (let child = node.firstChild; child; child = child.nextSibling) {
          if (child.name === "ParamList") {
            addParameters(child, inner);
            walkChildren(child, scope);
          } else if (child.name === ":") body = true;
          else if (body) walk(child, inner);
          else walk(child, scope);
        }
        return;
      }
      case "ForStatement":
        addForTargets(node, scope);
        walkChildren(node, scope);
        return;
      case "AssignStatement":
        addAssignmentTargets(node, scope);
        walkChildren(node, scope);
        return;
      case "UpdateStatement":
        addUpdateTargets(node, scope);
        walkChildren(node, scope);
        return;
      case "NamedExpression": {
        const target = node.firstChild;
        if (target?.name === "VariableName") add(scope, target, true);
        walkChildren(node, scope);
        return;
      }
      case "WithStatement":
      case "TryStatement":
        addAsTargets(node, scope);
        walkChildren(node, scope);
        return;
      default: {
        if (COMPREHENSIONS.has(node.name)) {
          const inner: Scope = { kind: "comprehension" };
          addComprehensionTargets(node, inner);
          walkChildren(node, inner);
          return;
        }
        walkChildren(node, scope);
      }
    }
  };

  walk(tree.topNode, { kind: "module" });
  return bindings;
}

const bindingsByTree = new WeakMap<Tree, Binding[]>();

/**
 * The bindings of `tree` (parsed from `doc`), collected once per syntax tree: the shadowing
 * built-ins and default-argument inspections run in the same pass and share one walk.
 */
export function collectBindings(tree: Tree, doc: Text): Binding[] {
  let bindings = bindingsByTree.get(tree);
  if (!bindings) {
    bindings = walkBindings(tree, doc);
    bindingsByTree.set(tree, bindings);
  }
  return bindings;
}

/** Names that shadow a Python built-in in `state`, in source order. */
export function shadowingBuiltinFindings(state: EditorState, tree?: Tree): ShadowingBuiltinFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const bindings = collectBindings(tree, state.doc);
  const out: ShadowingBuiltinFinding[] = [];
  for (const binding of bindings) {
    if (!binding.report) continue;
    const { name } = binding;
    if (!PYTHON_BUILTIN_NAMES.has(name)) continue;
    if (name.startsWith("_") && !name.startsWith("__")) continue;
    if (binding.scope.kind === "class") continue;
    out.push({ from: binding.from, to: binding.to, name });
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_SHADOWING_BUILTINS_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_SHADOWING_BUILTINS_INSPECTION);

/** Reports names that shadow Python built-ins and renames them from `Alt+Enter`. */
export function pythonShadowingBuiltinsExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonShadowingBuiltinsInspection]);
}

export const pythonShadowingBuiltinsInspection = pythonSyntaxInspection<ShadowingBuiltinFinding>({
  producer: PYTHON_SHADOWING_BUILTINS_PRODUCER,
  debugName: "pythonShadowingBuiltins",
  isOn,
  find: (state, tree) => shadowingBuiltinFindings(state, tree),
  report: (doc: Text, findings: readonly ShadowingBuiltinFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: ShadowingBuiltinFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "info",
        message: tx`Shadows built-in name '${finding.name}'`,
        source: PYTHON_SOURCE,
        code: PYTHON_SHADOWING_BUILTINS_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_SHADOWING_BUILTINS_INSPECTION);

    const renameFix = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<ShadowingBuiltinFinding>(view, PYTHON_SHADOWING_BUILTINS_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      const { doc } = current;
      const out: ContributedIntention[] = [];
      for (const finding of current.findings) {
        if (from > finding.to || to < finding.from) continue;
        const pos = Math.max(finding.from, Math.min(finding.to, from));
        if (!reports(doc, pos)) continue;
        out.push({
          id: `python.shadowingBuiltins.rename:${finding.from}:${finding.to}`,
          label: tx("Rename element"),
          quickFix: true,
          run: () => {
            // The document may have changed while the popup was open.
            if (view.state.readOnly || view.state.doc !== doc) return;
            if (!reports(doc, finding.from)) return;
            view.dispatch({ selection: { anchor: finding.to, head: finding.from }, userEvent: "select" });
            void startRename(view);
          },
        });
      }
      return out;
    };

    return [
      inspectionControlProviders.of((view, id) =>
        suppressControls(view, id, latestSyntaxFacts(view, PYTHON_SHADOWING_BUILTINS_PRODUCER)),
      ),
      quickFixProviders.of((view, from, to) => renameFix(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return renameFix(view, head, head);
      }),
    ];
  },
});
