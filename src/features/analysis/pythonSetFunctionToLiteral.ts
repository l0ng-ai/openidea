/**
 * PyCharm's "Function call can be replaced with set literal" inspection
 * (`PySetFunctionToLiteralInspection`): a call to the unshadowed built-in `set` with a single
 * non-empty list, tuple or set literal argument, such as `set([1, 2])`, which can be written as a
 * set literal `{1, 2}`. Syntax only: Alt+Enter replaces a single-line call with the literal.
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
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  inspectionProfile,
  PYTHON_SET_FUNCTION_TO_LITERAL_INSPECTION,
  PYTHON_SET_FUNCTION_TO_LITERAL_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { collectBindings } from "./pythonShadowingBuiltins";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxInspection,
  pythonSyntaxExtensions,
} from "./pythonSyntaxRunner";

const PYTHON_SOURCE = "Python";

export interface SetFunctionToLiteralFinding {
  /** The whole `set(...)` call. */
  from: number;
  to: number;
  /** The set literal replacing the call, or null when the call spans multiple lines. */
  replacement: string | null;
}

function hasError(node: SyntaxNode): boolean {
  let error = node.type.isError;
  if (!error)
    node.cursor().iterate((n) => {
      if (n.type.isError) {
        error = true;
        return false;
      }
      return true;
    });
  return error;
}

function hasComment(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name === "Comment") {
      found = true;
      return false;
    }
    return true;
  });
  return found;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

/** The nodes between the opening and closing brackets of `node`, or null when they are missing. */
function bracketed(node: SyntaxNode, open: string, close: string, doc: Text): SyntaxNode[] | null {
  const first = node.firstChild;
  const last = node.lastChild;
  if (!first || !last || first.from >= last.from) return null;
  if (doc.sliceString(first.from, first.to) !== open || doc.sliceString(last.from, last.to) !== close) return null;
  const out: SyntaxNode[] = [];
  // Nodes are compared by position: `firstChild` and `lastChild` return separate wrappers.
  for (let child = first.nextSibling; child && child.from < last.from; child = child.nextSibling) out.push(child);
  return out;
}

/** The source text between the brackets of a non-empty literal, or null when it is empty. */
function literalContent(node: SyntaxNode, open: string, close: string, doc: Text): string | null {
  const inner = bracketed(node, open, close, doc);
  if (!inner || !inner.some((child) => child.name !== "," && child.name !== "Comment")) return null;
  return doc.sliceString(node.from + open.length, node.to - close.length);
}

function unwrapParentheses(node: SyntaxNode): SyntaxNode {
  let current = node;
  while (current.name === "ParenthesizedExpression") {
    const parts = childrenOf(current).filter(
      (child) => child.name !== "(" && child.name !== ")" && child.name !== "Comment",
    );
    if (parts.length !== 1) break;
    current = parts[0]!;
  }
  return current;
}

/** The single positional argument of an ArgList, or null for none, several, keyword or unpacked ones. */
function singleArgument(args: SyntaxNode, doc: Text): SyntaxNode | null {
  const inner = bracketed(args, "(", ")", doc);
  if (!inner) return null;
  const argument = inner[0];
  if (!argument || argument.name === "," || argument.type.isError) return null;
  if (inner.length === 1) return argument;
  // One positional argument may be followed by a trailing comma.
  if (inner.length === 2 && inner[1]!.name === ",") return argument;
  return null;
}

/** The set literal text replacing `arg`, or null when it is not a supported non-empty literal. */
function setLiteralFor(arg: SyntaxNode, doc: Text): string | null {
  const literal = arg.name === "ParenthesizedExpression" ? unwrapParentheses(arg) : arg;
  if (arg.name === "ParenthesizedExpression" && literal.name !== "TupleExpression") return null;
  switch (literal.name) {
    case "ArrayExpression": {
      const content = literalContent(literal, "[", "]", doc);
      return content === null ? null : `{${content}}`;
    }
    case "TupleExpression": {
      const content = literalContent(literal, "(", ")", doc);
      if (content === null) return null;
      const trimmed = content.replace(/,\s*$/, "");
      return trimmed.trim() ? `{${trimmed}}` : null;
    }
    case "SetExpression": {
      const content = literalContent(literal, "{", "}", doc);
      return content === null ? null : `{${content}}`;
    }
    default:
      return null;
  }
}

/** Names bound by an import statement, in the way Python binds them. */
function importNames(statement: SyntaxNode, doc: Text): string[] {
  const children = childrenOf(statement);
  let importAt = -1;
  let fromImport = false;
  for (let i = 0; i < children.length; i++) {
    const text = doc.sliceString(children[i]!.from, children[i]!.to);
    if (text === "from") fromImport = true;
    else if (text === "import") {
      importAt = i;
      break;
    }
  }
  if (importAt < 0) return [];
  const segments: SyntaxNode[][] = [[]];
  for (let i = importAt + 1; i < children.length; i++) {
    const child = children[i]!;
    if (doc.sliceString(child.from, child.to) === ",") {
      segments.push([]);
      continue;
    }
    if (child.name === "Comment") continue;
    segments[segments.length - 1]!.push(child);
  }
  const out: string[] = [];
  for (const segment of segments) {
    if (!segment.length) continue;
    const asAt = segment.findIndex((child) => doc.sliceString(child.from, child.to) === "as");
    if (asAt >= 0) {
      const alias = segment.slice(asAt + 1).find((child) => child.name === "VariableName");
      if (alias) out.push(doc.sliceString(alias.from, alias.to));
      continue;
    }
    if (fromImport || segment.some((child) => child.name === "VariableName")) {
      const first = segment.find((child) => child.name === "VariableName");
      if (first) out.push(doc.sliceString(first.from, first.to));
    }
  }
  return out;
}

/** Names the file binds anywhere, including imports, so calls to them are not treated as builtins. */
function shadowedNames(tree: Tree, doc: Text): Set<string> {
  const names = new Set<string>();
  for (const binding of collectBindings(tree, doc)) names.add(binding.name);
  tree.iterate({
    enter: (ref) => {
      if (ref.name === "ImportStatement") {
        for (const name of importNames(ref.node, doc)) names.add(name);
      } else if (ref.name === "VariableName") {
        const parent = ref.node.parent?.name;
        if (parent === "CapturePattern" || parent === "TypeParam" || parent === "TypeDefinition")
          names.add(doc.sliceString(ref.from, ref.to));
      }
    },
  });
  return names;
}

function callFinding(node: SyntaxNode, doc: Text): SetFunctionToLiteralFinding | null {
  if (hasError(node) || hasComment(node)) return null;
  const parts = childrenOf(node);
  if (parts.length !== 2) return null;
  const [callee, args] = parts;
  if (callee!.name !== "VariableName" || doc.sliceString(callee!.from, callee!.to) !== "set") return null;
  if (args!.name !== "ArgList") return null;
  const arg = singleArgument(args!, doc);
  if (!arg) return null;
  const literal = setLiteralFor(arg, doc);
  if (literal === null) return null;
  const singleLine = !/[\r\n]/.test(doc.sliceString(node.from, node.to));
  // `{{` in an f-string is an escaped brace, so a literal opening a replacement field needs a space.
  const gap = doc.sliceString(Math.max(0, node.from - 1), node.from) === "{" ? " " : "";
  return { from: node.from, to: node.to, replacement: singleLine ? gap + literal : null };
}

/** `set(...)` calls that can be written as a set literal in `state`, in source order. */
export function setFunctionToLiteralFindings(state: EditorState, tree?: Tree): SetFunctionToLiteralFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  if (shadowedNames(tree, doc).has("set")) return [];
  const out: SetFunctionToLiteralFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "CallExpression") return;
      const finding = callFinding(ref.node, doc);
      if (finding) out.push(finding);
    },
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_SET_FUNCTION_TO_LITERAL_INSPECTION]?.enabled ??
  enabledByDefault(PYTHON_SET_FUNCTION_TO_LITERAL_INSPECTION);

/** Reports `set(...)` calls replaceable by set literals in Python documents and rewrites them from `Alt+Enter`. */
export function pythonSetFunctionToLiteralExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonSetFunctionToLiteralInspection]);
}

export const pythonSetFunctionToLiteralInspection = pythonSyntaxInspection<SetFunctionToLiteralFinding>({
  producer: PYTHON_SET_FUNCTION_TO_LITERAL_PRODUCER,
  debugName: "pythonSetFunctionToLiteral",
  isOn,
  find: (state, tree) => setFunctionToLiteralFindings(state, tree),
  report: (doc: Text, findings: readonly SetFunctionToLiteralFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: SetFunctionToLiteralFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "info",
        message: tx`Function call can be replaced with set literal`,
        source: PYTHON_SOURCE,
        code: PYTHON_SET_FUNCTION_TO_LITERAL_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_SET_FUNCTION_TO_LITERAL_INSPECTION);

    const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<SetFunctionToLiteralFinding>(view, PYTHON_SET_FUNCTION_TO_LITERAL_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      const { doc } = current;
      const out: ContributedIntention[] = [];
      for (const finding of current.findings) {
        if (!finding.replacement) continue;
        if (from > finding.to || to < finding.from) continue;
        if (!reports(doc, finding.from)) continue;
        out.push({
          id: `python.setFunctionToLiteral:${finding.from}:${finding.to}`,
          label: tx`Replace function call with set literal`,
          quickFix: true,
          run: () => {
            // The document or profile may have changed while the popup was open.
            if (view.state.readOnly || view.state.doc !== doc) return;
            const now = inspectionProfile();
            if (!isOn(now)) return;
            const still = setFunctionToLiteralFindings(view.state).find(
              (f) => f.from === finding.from && f.to === finding.to && f.replacement === finding.replacement,
            );
            if (!still?.replacement || !reports(view.state.doc, still.from)) return;
            view.dispatch({
              changes: { from: still.from, to: still.to, insert: still.replacement },
              userEvent: "input",
            });
          },
        });
      }
      return out;
    };

    return [
      inspectionControlProviders.of((view, id) =>
        suppressControls(view, id, latestSyntaxFacts(view, PYTHON_SET_FUNCTION_TO_LITERAL_PRODUCER)),
      ),
      quickFixProviders.of((view, from, to) => fixes(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return fixes(view, head, head);
      }),
    ];
  },
});
