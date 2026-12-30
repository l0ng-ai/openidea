/**
 * PyCharm's "The default argument is mutable": a function parameter whose default value is a
 * list, dictionary or set literal or comprehension, or a bare list(), dict() or set() call
 * without arguments. Syntax only: Alt+Enter replaces the default with None and assigns the
 * original value in the function body when the parameter is None.
 */
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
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
import { isBinding } from "@/editor/lsp/semantic/python/dictForm";
import { stringExpression } from "@/editor/lsp/semantic/python/docstring";
import { bindingScope, readsName } from "@/editor/lsp/semantic/python/loopVariables";
import { tx } from "@/platform/i18n";
import {
  enabledByDefault,
  inspectionProfile,
  PYTHON_DEFAULT_ARGUMENT_INSPECTION,
  PYTHON_DEFAULT_ARGUMENT_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { fileBoundNames } from "./pythonBoundNames";
import { nodesNamed } from "./pythonNodes";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxInspection,
  pythonSyntaxExtensions,
} from "./pythonSyntaxRunner";

const PYTHON_SOURCE = "Python";

/** Collection literal and comprehension nodes whose values are mutable. */
const MUTABLE_LITERALS = new Set([
  "ArrayExpression",
  "DictionaryExpression",
  "SetExpression",
  "ArrayComprehensionExpression",
  "DictionaryComprehensionExpression",
  "SetComprehensionExpression",
]);
const BUILTIN_DEFAULTS = new Set(["list", "dict", "set"]);
const BODY_TOKENS = new Set([":", "newline", "indent", "dedent", "Comment", ";"]);

export interface DefaultArgumentChange {
  from: number;
  to: number;
  insert: string;
}

export interface DefaultArgumentFinding {
  /** The mutable default value the problem is reported on. */
  from: number;
  to: number;
  /** The parameter name. */
  name: string;
  /** The default value's source text. */
  defaultValue: string;
  /** The edits for Alt+Enter, or null when the function body cannot be rewritten safely. */
  changes: DefaultArgumentChange[] | null;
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
  for (let child = first.nextSibling; child && child.from < last.from; child = child.nextSibling) out.push(child);
  return out;
}

/** The direct statements of a body, with punctuation, indentation and comments left out. */
function bodyEntries(body: SyntaxNode): SyntaxNode[] {
  return childrenOf(body).filter((child) => !BODY_TOKENS.has(child.name));
}

/** The single statement of a `a = 1; b = 2` group, or null when it is not a plain single statement. */
function singleStatement(entry: SyntaxNode): SyntaxNode | null {
  if (entry.name !== "StatementGroup") return entry;
  const children = childrenOf(entry);
  if (children.some((child) => child.name === ";" || child.name === "Comment")) return null;
  const statements = children.filter((child) => !BODY_TOKENS.has(child.name));
  return statements.length === 1 ? statements[0]! : null;
}

/** The first statement of an entry, even when it sits in a multi-statement group. */
function groupFirstStatement(entry: SyntaxNode): SyntaxNode | null {
  if (entry.name !== "StatementGroup") return entry;
  for (const child of childrenOf(entry)) {
    if (BODY_TOKENS.has(child.name)) continue;
    return child;
  }
  return null;
}

function isDocstringStatement(statement: SyntaxNode, doc: Text): boolean {
  if (statement.name !== "ExpressionStatement") return false;
  const parts = childrenOf(statement).filter((child) => child.name !== "Comment");
  return parts.length === 1 && stringExpression(parts[0]!, doc);
}

function isDocstringEntry(entry: SyntaxNode, doc: Text): boolean {
  const statement = singleStatement(entry);
  return !!statement && isDocstringStatement(statement, doc);
}

function entryStartsDocstring(entry: SyntaxNode, doc: Text): boolean {
  const statement = singleStatement(entry) ?? groupFirstStatement(entry);
  return !!statement && isDocstringStatement(statement, doc);
}

function isInitCallStatement(statement: SyntaxNode, doc: Text): boolean {
  if (statement.name !== "ExpressionStatement") return false;
  const parts = childrenOf(statement).filter((child) => child.name !== "Comment");
  if (parts.length !== 1) return false;
  const call = parts[0]!;
  if (call.name !== "CallExpression") return false;
  const callParts = childrenOf(call);
  if (callParts.length !== 2 || callParts[1]!.name !== "ArgList") return false;
  const callee = callParts[0]!;
  if (callee.name === "VariableName") return doc.sliceString(callee.from, callee.to) === "__init__";
  if (callee.name !== "MemberExpression") return false;
  const member = childrenOf(callee);
  if (member.length !== 3) return false;
  const [, dot, property] = member;
  if (!dot || !property || doc.sliceString(dot.from, dot.to) !== ".") return false;
  return property.name === "PropertyName" && doc.sliceString(property.from, property.to) === "__init__";
}

function isInitCallEntry(entry: SyntaxNode, doc: Text): boolean {
  const statement = singleStatement(entry);
  return !!statement && isInitCallStatement(statement, doc);
}

const within = (node: SyntaxNode, outer: SyntaxNode) => node.from >= outer.from && node.to <= outer.to;

function mentions(node: SyntaxNode, name: string, doc: Text): boolean {
  let found = false;
  node.cursor().iterate((n) => {
    if (n.name === "VariableName" && doc.sliceString(n.from, n.to) === name) found = true;
    return !found;
  });
  return found;
}

interface NameUse {
  /** The name in a statement that binds it or in `global` or `nonlocal`. */
  node: SyntaxNode;
  /** The scope the name is bound in, or null for `global` and `nonlocal`. */
  owner: SyntaxNode | null;
}

const nodesByTree = new WeakMap<Tree, Map<string, SyntaxNode[]>>();
const usesByTree = new WeakMap<Tree, Map<string, NameUse[]>>();

/** Where `name` is bound or declared in the file. Defaults that read the same names share the work. */
function bindingsOf(name: string, state: EditorState, tree: Tree): NameUse[] {
  let nodes = nodesByTree.get(tree);
  if (!nodes) {
    nodesByTree.set(tree, (nodes = new Map()));
    for (const node of nodesNamed(tree, "VariableName")) {
      const text = state.sliceDoc(node.from, node.to);
      const same = nodes.get(text);
      if (same) same.push(node);
      else nodes.set(text, [node]);
    }
  }
  let known = usesByTree.get(tree);
  if (!known) usesByTree.set(tree, (known = new Map()));
  let uses = known.get(name);
  if (!uses) {
    uses = [];
    for (const node of nodes.get(name) ?? []) {
      if (node.parent!.name === "ScopeStatement") uses.push({ node, owner: null });
      else if (isBinding(state, node)) uses.push({ node, owner: bindingScope(node) });
    }
    known.set(name, uses);
  }
  return uses;
}

/**
 * Whether the default `value` means the same in the body of `fn`, on each call, as on its `def` line,
 * once: `[i]` doesn't when `i` is a loop variable, an attribute of the class around `fn` or a
 * parameter of `fn`.
 */
function movesIntoBody(fn: SyntaxNode, value: SyntaxNode, state: EditorState, tree: Tree): boolean {
  const { doc } = state;
  const names = new Set<string>();
  let movable = true;
  value.cursor().iterate((n) => {
    if (/^(?:NamedExpression|YieldExpression|AwaitExpression|async)$/.test(n.name)) movable = false;
    else if (n.name === "VariableName") names.add(doc.sliceString(n.from, n.to));
    return movable;
  });
  if (!movable) return false;
  for (const name of names) if (!readsName(state, value, name)) names.delete(name);
  if (!names.size) return true;
  // The rest of a long file, which may change the names, may not be parsed yet.
  if (tree.length < doc.length) return false;

  let loop: SyntaxNode | null = null;
  for (let up = fn.parent; up; up = up.parent) if (/^(?:For|While)Statement$/.test(up.name)) loop = up;
  const around = bindingScope(fn);
  const changes = ({ node, owner }: NameUse) => {
    if (within(node, value)) return false;
    if (!owner || (owner.name === fn.name && owner.from === fn.from)) return true;
    if (owner.name === "ClassDefinition") return around.name === owner.name && around.from === owner.from;
    // A value given before the `def` runs is still there when the function is called.
    return within(fn, owner) && (node.from > fn.from || (!!loop && within(node, loop)));
  };
  return ![...names].some((name) => bindingsOf(name, state, tree).some(changes));
}

/** Whether `entry` occupies whole lines at `indent`, with no code before or after it. */
function ownLineEntry(doc: Text, entry: SyntaxNode, indent: string): boolean {
  const first = doc.lineAt(entry.from);
  if (doc.sliceString(first.from, entry.from) !== indent) return false;
  const last = doc.lineAt(entry.to);
  const suffix = doc.sliceString(entry.to, last.to);
  return /^[ \t]*(?:#.*)?$/.test(suffix);
}

function guardLines(
  indent: string,
  unit: string,
  name: string,
  defaultValue: string,
  br: string,
  comment = "",
): string {
  return `${indent}if ${name} is None:${comment}${br}${indent}${unit}${name} = ${defaultValue}`;
}

function bodyColon(body: SyntaxNode): SyntaxNode | null {
  for (const child of childrenOf(body)) {
    if (child.name === ":") return child;
    if (child.name === "Comment" || child.name === "newline" || child.name === "indent" || child.name === "dedent")
      continue;
    break;
  }
  return null;
}

/** The edit that adds the `if name is None` guard at the top of `body`, or null when unsafe. */
function guardChange(
  fn: SyntaxNode,
  body: SyntaxNode,
  name: string,
  defaultValue: string,
  state: EditorState,
  bodyHasError: boolean,
): DefaultArgumentChange | null {
  const doc = state.doc;
  const br = state.lineBreak;
  if (bodyHasError) return null;
  const colon = bodyColon(body);
  if (!colon) return null;
  const entries = bodyEntries(body);
  if (!entries.length) return null;
  const colonLine = doc.lineAt(colon.from);
  const first = entries[0]!;
  const inline = doc.lineAt(first.from).number === colonLine.number;

  if (inline) {
    if (entries.length !== 1) return null;
    const statement = singleStatement(first);
    if (!statement || hasError(first) || hasComment(first)) return null;
    if (doc.lineAt(statement.to).number !== colonLine.number) return null;
    const gap = doc.sliceString(colon.to, first.from);
    if (gap.trim() !== "" || gap.includes("\n") || gap.includes("\r")) return null;
    if (doc.sliceString(first.to, colonLine.to).trim() !== "") return null;
    const defLine = doc.lineAt(fn.from);
    if (doc.sliceString(defLine.from, fn.from).trim() !== "") return null;
    const defIndent = /^[ \t]*/.exec(defLine.text)![0];
    const unit = state.facet(indentUnit) || "    ";
    const bodyIndent = defIndent + unit;
    const guard = guardLines(bodyIndent, unit, name, defaultValue, br);
    const statementText = doc.sliceString(statement.from, statement.to);
    let replacement: string;
    if (statement.name === "PassStatement") replacement = `${br}${guard}`;
    else if (isDocstringStatement(statement, doc)) replacement = `${br}${bodyIndent}${statementText}${br}${guard}`;
    else replacement = `${br}${guard}${br}${bodyIndent}${statementText}`;
    return { from: colon.to, to: colonLine.to, insert: replacement };
  }

  const firstLine = doc.lineAt(first.from);
  const bodyIndent = doc.sliceString(firstLine.from, first.from);
  if (!/^[ \t]+$/.test(bodyIndent)) return null;
  const defLine = doc.lineAt(fn.from);
  const defIndent = doc.sliceString(defLine.from, fn.from);
  if (!/^[ \t]*$/.test(defIndent)) return null;
  if (bodyIndent.length <= defIndent.length || !bodyIndent.startsWith(defIndent)) return null;
  const unit = bodyIndent.slice(defIndent.length);
  if (!/^[ \t]+$/.test(unit)) return null;

  let index = 0;
  if (index < entries.length && entryStartsDocstring(entries[index]!, doc)) {
    if (!isDocstringEntry(entries[index]!, doc) || !ownLineEntry(doc, entries[index]!, bodyIndent)) return null;
    index++;
  }
  // `super().__init__(x)` needs the guard before it.
  while (index < entries.length && isInitCallEntry(entries[index]!, doc) && !mentions(entries[index]!, name, doc)) {
    if (!ownLineEntry(doc, entries[index]!, bodyIndent)) return null;
    index++;
  }

  const remaining = entries.slice(index);
  if (remaining.length === 1) {
    const pass = singleStatement(remaining[0]!);
    if (pass?.name === "PassStatement" && ownLineEntry(doc, remaining[0]!, bodyIndent)) {
      const line = doc.lineAt(pass.from);
      const suffix = doc.sliceString(pass.to, line.to).trim();
      const guard = guardLines(bodyIndent, unit, name, defaultValue, br, suffix ? ` ${suffix}` : "");
      return { from: line.from, to: line.to, insert: guard };
    }
  }

  if (index > 0) {
    const last = entries[index - 1]!;
    const line = doc.lineAt(last.to);
    const next = entries[index];
    if (next && doc.lineAt(next.from).number === line.number) return null;
    return {
      from: line.to,
      to: line.to,
      insert: `${br}${guardLines(bodyIndent, unit, name, defaultValue, br)}`,
    };
  }

  return {
    from: firstLine.from,
    to: firstLine.from,
    insert: `${guardLines(bodyIndent, unit, name, defaultValue, br)}${br}`,
  };
}

interface ParameterDefault {
  name: string;
  nameFrom: number;
  nameTo: number;
  defaultValue: string;
  defaultNode: SyntaxNode;
}

/** The mutable default value of one comma-separated parameter segment, or null when the segment is unusable. */
function parameterDefault(
  segment: readonly SyntaxNode[],
  doc: Text,
  shadowed: ReadonlySet<string>,
): ParameterDefault | null {
  if (!segment.length) return null;
  let assignAt = -1;
  for (let i = 0; i < segment.length; i++) {
    const child = segment[i]!;
    if (child.name === "Comment") return null;
    if (child.name === "*" || child.name === "**" || child.name === "/") return null;
    if (child.name === "AssignOp") {
      if (assignAt >= 0 || doc.sliceString(child.from, child.to) !== "=") return null;
      assignAt = i;
    }
  }
  if (assignAt < 0) return null;
  let nameNode: SyntaxNode | null = null;
  let sawType = false;
  for (let i = 0; i < assignAt; i++) {
    const child = segment[i]!;
    if (child.name === "VariableName" && !nameNode && !sawType) {
      nameNode = child;
      continue;
    }
    if (child.name === "TypeDef" && !sawType && nameNode) {
      sawType = true;
      continue;
    }
    return null;
  }
  if (!nameNode) return null;
  const after = segment.slice(assignAt + 1);
  if (after.length !== 1) return null;
  const defaultNode = after[0]!;
  if (!isMutableDefault(defaultNode, doc, shadowed)) return null;
  for (const child of segment) if (hasError(child) || hasComment(child)) return null;
  return {
    name: doc.sliceString(nameNode.from, nameNode.to),
    nameFrom: nameNode.from,
    nameTo: nameNode.to,
    defaultValue: doc.sliceString(defaultNode.from, defaultNode.to),
    defaultNode,
  };
}

function parameterDefaults(fn: SyntaxNode, doc: Text, shadowed: ReadonlySet<string>): ParameterDefault[] {
  const paramList = fn.getChild("ParamList");
  if (!paramList) return [];
  const out: ParameterDefault[] = [];
  let segment: SyntaxNode[] = [];
  const flush = () => {
    const param = parameterDefault(segment, doc, shadowed);
    if (param) out.push(param);
    segment = [];
  };
  for (const child of childrenOf(paramList)) {
    if (child.name === "(" || child.name === ")") continue;
    if (child.name === ",") {
      flush();
      continue;
    }
    segment.push(child);
  }
  flush();
  return out;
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

function isEmptyCall(args: SyntaxNode, doc: Text): boolean {
  const inner = bracketed(args, "(", ")", doc);
  return inner !== null && inner.length === 0;
}

function isMutableDefault(node: SyntaxNode, doc: Text, shadowed: ReadonlySet<string>): boolean {
  const inner = unwrapParentheses(node);
  if (MUTABLE_LITERALS.has(inner.name)) return true;
  if (inner.name !== "CallExpression") return false;
  const parts = childrenOf(inner);
  if (parts.length !== 2) return false;
  const [callee, args] = parts;
  if (callee!.name !== "VariableName" || args!.name !== "ArgList") return false;
  const name = doc.sliceString(callee!.from, callee!.to);
  if (!BUILTIN_DEFAULTS.has(name) || shadowed.has(name)) return false;
  return isEmptyCall(args!, doc);
}

/** Mutable default arguments in `state`, in source order. */
export function defaultArgumentFindings(state: EditorState, tree?: Tree): DefaultArgumentFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const shadowed = fileBoundNames(tree, doc);
  const out: DefaultArgumentFinding[] = [];
  for (const node of nodesNamed(tree, "FunctionDefinition")) {
    const body = node.getChild("Body");
    let bodyHasError: boolean | undefined;
    for (const param of parameterDefaults(node, doc, shadowed)) {
      let bodyFix: DefaultArgumentChange | null = null;
      if (body) {
        if (bodyHasError === undefined) bodyHasError = hasError(body);
        if (!bodyHasError && movesIntoBody(node, param.defaultNode, state, tree)) {
          bodyFix = guardChange(node, body, param.name, param.defaultValue, state, bodyHasError);
        }
      }
      const changes: DefaultArgumentChange[] | null = bodyFix
        ? [{ from: param.nameFrom, to: param.defaultNode.to, insert: `${param.name}=None` }, bodyFix]
        : null;
      out.push({
        from: param.defaultNode.from,
        to: param.defaultNode.to,
        name: param.name,
        defaultValue: param.defaultValue,
        changes,
      });
    }
  }
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_DEFAULT_ARGUMENT_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_DEFAULT_ARGUMENT_INSPECTION);

function sameChanges(a: DefaultArgumentChange[] | null, b: DefaultArgumentChange[] | null): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every((change, i) => {
    const other = b[i]!;
    return change.from === other.from && change.to === other.to && change.insert === other.insert;
  });
}

/** Reports mutable default arguments in Python documents and rewrites them from `Alt+Enter`. */
export function pythonDefaultArgumentExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonDefaultArgumentInspection]);
}

export const pythonDefaultArgumentInspection = pythonSyntaxInspection<DefaultArgumentFinding>({
  producer: PYTHON_DEFAULT_ARGUMENT_PRODUCER,
  debugName: "pythonDefaultArgument",
  isOn,
  find: (state, tree) => defaultArgumentFindings(state, tree),
  report: (doc: Text, findings: readonly DefaultArgumentFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: DefaultArgumentFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: tx`Default argument value is mutable`,
        source: PYTHON_SOURCE,
        code: PYTHON_DEFAULT_ARGUMENT_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_DEFAULT_ARGUMENT_INSPECTION);

    const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<DefaultArgumentFinding>(view, PYTHON_DEFAULT_ARGUMENT_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      const { doc } = current;
      const out: ContributedIntention[] = [];
      for (const finding of current.findings) {
        if (!finding.changes) continue;
        const start = finding.changes[0]!.from;
        if (from > finding.to || to < start) continue;
        if (!reports(doc, finding.from)) continue;
        out.push({
          id: `python.defaultArgument:${finding.from}:${finding.to}`,
          label: tx`Replace mutable default argument`,
          quickFix: true,
          run: () => {
            // The document or profile may have changed while the popup was open.
            if (view.state.readOnly || view.state.doc !== doc) return;
            const now = inspectionProfile();
            if (!isOn(now)) return;
            const still = defaultArgumentFindings(view.state).find(
              (f) =>
                f.from === finding.from &&
                f.to === finding.to &&
                f.name === finding.name &&
                f.defaultValue === finding.defaultValue &&
                sameChanges(f.changes, finding.changes),
            );
            if (!still?.changes || !reports(view.state.doc, still.from)) return;
            view.dispatch({ changes: still.changes, userEvent: "input" });
          },
        });
      }
      return out;
    };

    return [
      inspectionControlProviders.of((view, id) =>
        suppressControls(view, id, latestSyntaxFacts(view, PYTHON_DEFAULT_ARGUMENT_PRODUCER)),
      ),
      quickFixProviders.of((view, from, to) => fixes(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return fixes(view, head, head);
      }),
    ];
  },
});
