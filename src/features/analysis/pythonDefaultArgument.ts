/**
 * PyCharm's "The default argument is mutable": a function parameter whose default value is a
 * list, dictionary or set literal or comprehension, or a bare list(), dict() or set() call
 * without arguments. Syntax only: Alt+Enter replaces the default with None and assigns the
 * original value in the function body when the parameter is None.
 */
import { ensureSyntaxTree, indentUnit, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import {
  inspectionControlProviders,
  intentionProviders,
  offsetsToRange,
  quickFixProviders,
  type ContributedIntention,
  type EditorDocContext,
} from "@/editor/api";
import { holdFileDiagnostics, inspectionsAt, setFileDiagnostics } from "@/editor/lsp/diagnostics";
import { lspRequest } from "@/editor/lsp/lsp";
import { stringExpression } from "@/editor/lsp/semantic/python/docstring";
import { tx } from "@/platform/i18n";
import {
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  PYTHON_DEFAULT_ARGUMENT_INSPECTION,
  PYTHON_DEFAULT_ARGUMENT_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { collectBindings } from "./pythonShadowingBuiltins";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

const DEBOUNCE_MS = 400;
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
): DefaultArgumentChange | null {
  const doc = state.doc;
  const br = state.lineBreak;
  if (hasError(body)) return null;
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
  while (index < entries.length && isInitCallEntry(entries[index]!, doc)) {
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

/** The default value of one comma-separated parameter segment, or null when the segment is unusable. */
function parameterDefault(segment: readonly SyntaxNode[], doc: Text): ParameterDefault | null {
  if (!segment.length) return null;
  let assignAt = -1;
  for (let i = 0; i < segment.length; i++) {
    const child = segment[i]!;
    if (child.name === "Comment" || hasError(child) || hasComment(child)) return null;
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
  return {
    name: doc.sliceString(nameNode.from, nameNode.to),
    nameFrom: nameNode.from,
    nameTo: nameNode.to,
    defaultValue: doc.sliceString(defaultNode.from, defaultNode.to),
    defaultNode,
  };
}

function parameterDefaults(fn: SyntaxNode, doc: Text): ParameterDefault[] {
  const paramList = fn.getChild("ParamList");
  if (!paramList) return [];
  const out: ParameterDefault[] = [];
  let segment: SyntaxNode[] = [];
  const flush = () => {
    const param = parameterDefault(segment, doc);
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

/** Mutable default arguments in `state`, in source order. */
export function defaultArgumentFindings(state: EditorState): DefaultArgumentFinding[] {
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const shadowed = shadowedNames(tree, doc);
  const out: DefaultArgumentFinding[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "FunctionDefinition") return;
      const body = ref.node.getChild("Body");
      for (const param of parameterDefaults(ref.node, doc)) {
        if (!isMutableDefault(param.defaultNode, doc, shadowed)) continue;
        const bodyFix = body ? guardChange(ref.node, body, param.name, param.defaultValue, state) : null;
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
    },
  });
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_DEFAULT_ARGUMENT_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_DEFAULT_ARGUMENT_INSPECTION);

interface LatestFindings {
  doc: Text;
  findings: DefaultArgumentFinding[];
}

const latestFindings = new WeakMap<EditorView, LatestFindings>();
const latestFacts = new WeakMap<EditorView, FactsOf>();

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
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_DEFAULT_ARGUMENT_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFindings.delete(view);
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_DEFAULT_ARGUMENT_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      const profile = inspectionProfile();
      if (!isOn(profile)) {
        clear();
        return;
      }
      const findings = defaultArgumentFindings(view.state);
      if (!findings.length) {
        clear();
        return;
      }
      try {
        const facts = await lspRequest(() => commands.docPythonFacts(ctx.doc));
        if (destroyed || current !== generation || view.state.doc !== doc) return;
        const now = inspectionProfile();
        if (!isOn(now)) {
          clear();
          return;
        }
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
        latestFindings.set(view, { doc, findings: visible });
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_DEFAULT_ARGUMENT_PRODUCER, [
          ...applyProfile(now, PYTHON_DEFAULT_ARGUMENT_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonDefaultArgument]", e);
      }
    };

    const schedule = (delay = DEBOUNCE_MS) => {
      clearTimeout(timer);
      generation++;
      latestFindings.delete(view);
      latestFacts.delete(view);
      timer = setTimeout(() => void run(), delay);
    };

    const offProfile = subscribeInspectionProfile(() => schedule(0));
    void run();
    return {
      update: (update) => {
        if (update.docChanged) schedule();
      },
      destroy: () => {
        destroyed = true;
        generation++;
        clearTimeout(timer);
        offProfile();
        latestFindings.delete(view);
        latestFacts.delete(view);
        release();
      },
    };
  });

  const reports = (doc: Text, pos: number) =>
    inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_DEFAULT_ARGUMENT_INSPECTION);

  const fixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
    if (view.state.readOnly) return [];
    const current = latestFindings.get(view);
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
    plugin,
    inspectionControlProviders.of((view, id) => suppressControls(view, id, latestFacts.get(view))),
    quickFixProviders.of((view, from, to) => fixes(view, from, to)),
    intentionProviders.of((view) => {
      const { head } = view.state.selection.main;
      return fixes(view, head, head);
    }),
  ];
}
