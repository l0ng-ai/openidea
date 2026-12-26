/**
 * PyCharm's "Division by zero" inspection (`PyDivisionByZeroInspection`): division,
 * floor division and remainder by a syntactically known zero when the dividend is a
 * syntactically known built-in number. The check reads only the Python syntax tree
 * and tracks same-scope literal assignments; `# noinspection` comments come from the
 * parser's facts.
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
  PYTHON_DIVISION_BY_ZERO_INSPECTION,
  PYTHON_DIVISION_BY_ZERO_PRODUCER,
  subscribeInspectionProfile,
  type ProfileOverrides,
} from "@/platform/inspections";
import { commands, isCancelled, isTauri, type Diagnostic } from "@/platform/ipc";
import { isSuppressed, suppressControls, type FactsOf } from "./pythonSuppression";

/** Larger documents are not scanned after each edit. */
const MAX_LENGTH = 200_000;
const DEBOUNCE_MS = 400;
const SOURCE = "Python";

const COMPREHENSIONS = new Set([
  "ComprehensionExpression",
  "ArrayComprehensionExpression",
  "DictionaryComprehensionExpression",
  "SetComprehensionExpression",
]);
const TARGET_CONTAINERS = new Set(["TupleExpression", "ArrayExpression", "ParenthesizedExpression"]);
const STRING_CONSTRUCTORS = new Set([
  "str",
  "builtins.str",
  "bytes",
  "builtins.bytes",
  "bytearray",
  "builtins.bytearray",
]);
const DECIMAL_NUMBER = /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const HEX_NUMBER = /^0[xX]([0-9a-fA-F]+)$/;
const OCT_NUMBER = /^0[oO]([0-7]+)$/;
const BIN_NUMBER = /^0[bB]([01]+)$/;

type NumericKind = "int" | "float" | "complex";

interface KnownValue {
  number: NumericKind | null;
  zero: boolean;
  string: boolean;
}

interface Binding {
  effect: number;
  value: KnownValue | null;
}

interface ScopeInfo {
  bindings: Map<string, Binding[]>;
  external: Set<string>;
}

export interface DivisionByZeroFinding {
  from: number;
  to: number;
}

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) {
    if (child.name !== "Comment") out.push(child);
  }
  return out;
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

function decimalZero(text: string): boolean {
  const mantissa = text.split(/[eE]/)[0]!;
  return !/[1-9]/.test(mantissa);
}

function parseNumber(text: string): { number: NumericKind; zero: boolean } | null {
  const value = text.replace(/_/g, "");
  if (/[jJ]$/.test(value)) {
    const base = value.slice(0, -1);
    if (!DECIMAL_NUMBER.test(base)) return null;
    return { number: "complex", zero: decimalZero(base) };
  }
  const hex = HEX_NUMBER.exec(value);
  if (hex) return { number: "int", zero: !/[1-9a-fA-F]/.test(hex[1]!) };
  const oct = OCT_NUMBER.exec(value);
  if (oct) return { number: "int", zero: !/[1-7]/.test(oct[1]!) };
  const bin = BIN_NUMBER.exec(value);
  if (bin) return { number: "int", zero: !/1/.test(bin[1]!) };
  if (!DECIMAL_NUMBER.test(value)) return null;
  return { number: /[.eE]/.test(value) ? "float" : "int", zero: decimalZero(value) };
}

function parenthesizedContent(node: SyntaxNode): SyntaxNode | null {
  let content: SyntaxNode | null = null;
  for (const child of childrenOf(node)) {
    if (child.name === "(" || child.name === ")") continue;
    if (content || child.type.isError) return null;
    content = child;
  }
  return content;
}

/** `str(x)`, `bytes(x)` and `bytearray(x)` produce text-like values, never a number. */
function isStringConstructorCall(node: SyntaxNode, doc: Text): boolean {
  const children = childrenOf(node);
  if (children.length !== 2 || children[1]!.name !== "ArgList") return false;
  const callee = doc.sliceString(children[0]!.from, children[0]!.to).replace(/\s+/g, "");
  return STRING_CONSTRUCTORS.has(callee);
}

/** The type name in an annotation, keeping only plain built-in numeric and text types. */
function annotationKind(node: SyntaxNode, doc: Text): KnownValue | null {
  let text = doc.sliceString(node.from, node.to).trim();
  if (text.startsWith("->")) text = text.slice(2).trim();
  else if (text.startsWith(":")) text = text.slice(1).trim();
  for (;;) {
    if (text.length >= 2 && text.startsWith("(") && text.endsWith(")")) {
      text = text.slice(1, -1).trim();
      continue;
    }
    if (
      text.length >= 2 &&
      ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
    ) {
      text = text.slice(1, -1).trim();
      continue;
    }
    break;
  }
  const name = text.replace(/\s+/g, "");
  switch (name) {
    case "int":
    case "builtins.int":
      return { number: "int", zero: false, string: false };
    case "float":
    case "builtins.float":
      return { number: "float", zero: false, string: false };
    case "complex":
    case "builtins.complex":
      return { number: "complex", zero: false, string: false };
    case "str":
    case "builtins.str":
    case "bytes":
    case "builtins.bytes":
    case "bytearray":
    case "builtins.bytearray":
      return { number: null, zero: false, string: true };
    default:
      return null;
  }
}

function combineKinds(value: KnownValue | null, annotation: KnownValue | null): KnownValue | null {
  if (!value) return annotation;
  if (!annotation) return value;
  if (value.string || annotation.string) {
    if (!value.string || !annotation.string) return null;
    return value;
  }
  if (value.number !== null && annotation.number !== null) {
    const number: NumericKind =
      value.number === "complex" || annotation.number === "complex" ? "complex" : value.number;
    return { number, zero: value.zero, string: false };
  }
  if (annotation.number !== null) return { number: annotation.number, zero: value.zero, string: false };
  return null;
}

/** Where the outermost loop that evaluates `node` again ends, within its function; or -1. */
function enclosingLoopEnd(node: SyntaxNode): number {
  let end = -1;
  for (let child = node, at = node.parent; at; child = at, at = at.parent) {
    if (at.name === "FunctionDefinition" || at.name === "ClassDefinition" || at.name === "LambdaExpression") break;
    // The expression a `for` iterates over is evaluated once.
    if (at.name === "WhileStatement" || (at.name === "ForStatement" && child.name === "Body")) end = at.to;
  }
  return end;
}

/** The known number, zero-ness or text-ness of an expression; `scope` null forbids name lookups. */
function knownValue(node: SyntaxNode, doc: Text, scope: ScopeInfo | null): KnownValue | null {
  switch (node.name) {
    case "Number": {
      const parsed = parseNumber(doc.sliceString(node.from, node.to));
      return parsed ? { number: parsed.number, zero: parsed.zero, string: false } : null;
    }
    case "Boolean": {
      const text = doc.sliceString(node.from, node.to);
      if (text === "False") return { number: null, zero: true, string: false };
      if (text === "True") return { number: null, zero: false, string: false };
      return null;
    }
    case "String":
    case "FormatString":
    case "ContinuedString":
      return { number: null, zero: false, string: true };
    case "CallExpression":
      return isStringConstructorCall(node, doc) ? { number: null, zero: false, string: true } : null;
    case "ParenthesizedExpression": {
      const content = parenthesizedContent(node);
      return content ? knownValue(content, doc, scope) : null;
    }
    case "UnaryExpression": {
      const children = childrenOf(node);
      if (children.length !== 2) return null;
      const op = doc.sliceString(children[0]!.from, children[0]!.to);
      if (op !== "+" && op !== "-") return null;
      const operand = knownValue(children[1]!, doc, scope);
      if (!operand) return null;
      if (operand.number !== null) return operand;
      if (operand.zero && !operand.string) return { number: "int", zero: true, string: false };
      return null;
    }
    case "VariableName": {
      if (!scope) return null;
      const name = doc.sliceString(node.from, node.to);
      if (scope.external.has(name)) return null;
      const list = scope.bindings.get(name);
      if (!list) return null;
      const loopEnd = enclosingLoopEnd(node);
      let best: Binding | null = null;
      for (const binding of list) {
        // The loop comes back here with the value it binds further down.
        if (binding.effect > node.from && binding.effect <= loopEnd) return null;
        if (binding.effect <= node.from && (!best || binding.effect >= best.effect)) best = binding;
      }
      return best ? best.value : null;
    }
    default:
      return null;
  }
}

function isTopLevelStatement(node: SyntaxNode, container: SyntaxNode | null): boolean {
  if (!container) return false;
  let parent = node.parent;
  if (parent && parent.name === "StatementGroup") parent = parent.parent;
  return (
    parent !== null && parent.name === container.name && parent.from === container.from && parent.to === container.to
  );
}

function enclosingScope(node: SyntaxNode): SyntaxNode {
  let child = node;
  for (let parent = node.parent; parent; child = parent, parent = parent.parent) {
    if (parent.name === "FunctionDefinition" || parent.name === "ClassDefinition") {
      if (child.name === "Body") return parent;
      continue;
    }
    if (parent.name === "LambdaExpression") {
      for (let cursor = parent.firstChild; cursor; cursor = cursor.nextSibling) {
        if (cursor.name === ":") {
          if (child.from > cursor.from) return parent;
          break;
        }
      }
      continue;
    }
    if (COMPREHENSIONS.has(parent.name)) return parent;
    if (parent.name === "Script") return parent;
  }
  let root = node;
  while (root.parent) root = root.parent;
  return root;
}

/** Collects the simple literal bindings, unknown rebindings and global/nonlocal declarations of one scope. */
function collectScope(scope: SyntaxNode, doc: Text): ScopeInfo {
  const info: ScopeInfo = { bindings: new Map(), external: new Set() };
  if (COMPREHENSIONS.has(scope.name)) return info;

  const add = (name: string, effect: number, value: KnownValue | null) => {
    const binding: Binding = { effect, value };
    const list = info.bindings.get(name);
    if (list) list.push(binding);
    else info.bindings.set(name, [binding]);
  };

  const addTarget = (node: SyntaxNode, effect: number, value: KnownValue | null) => {
    if (node.name === "VariableName") {
      add(doc.sliceString(node.from, node.to), effect, value);
      return;
    }
    if (!TARGET_CONTAINERS.has(node.name)) return;
    for (const child of childrenOf(node)) addTarget(child, effect, value);
  };

  const addParameters = (list: SyntaxNode) => {
    const children = childrenOf(list);
    for (let i = 0; i < children.length; i++) {
      const child = children[i]!;
      if (child.name !== "VariableName") continue;
      const before = i > 0 ? children[i - 1] : null;
      if (before?.name === "AssignOp" || before?.name === "*" || before?.name === "**") continue;
      const next = children[i + 1];
      const annotation = next && next.name === "TypeDef" ? annotationKind(next, doc) : null;
      add(doc.sliceString(child.from, child.to), -1, annotation);
    }
  };

  const addAssignment = (node: SyntaxNode, container: SyntaxNode | null) => {
    const children = childrenOf(node);
    const topLevel = isTopLevelStatement(node, container);
    if (topLevel && children.length === 2 && children[0]!.name === "VariableName" && children[1]!.name === "TypeDef") {
      add(doc.sliceString(children[0]!.from, children[0]!.to), node.to, annotationKind(children[1]!, doc));
      return;
    }
    if (topLevel && children[0]?.name === "VariableName") {
      let op: SyntaxNode | undefined;
      let annotation: KnownValue | null = null;
      if (children.length === 3 && children[1]?.name === "AssignOp") op = children[1];
      else if (children.length === 4 && children[1]?.name === "TypeDef" && children[2]?.name === "AssignOp") {
        op = children[2];
        annotation = annotationKind(children[1]!, doc);
      }
      if (op && doc.sliceString(op.from, op.to) === "=") {
        const value = children[children.length - 1]!;
        add(
          doc.sliceString(children[0]!.from, children[0]!.to),
          node.to,
          combineKinds(knownValue(value, doc, null), annotation),
        );
        return;
      }
    }
    const segments: SyntaxNode[][] = [[]];
    for (const child of children) {
      if (child.name === "AssignOp") segments.push([]);
      else segments[segments.length - 1]!.push(child);
    }
    if (segments.length >= 2) {
      const rhs = segments[segments.length - 1]!;
      const chainValue = topLevel && rhs.length === 1 ? knownValue(rhs[0]!, doc, null) : null;
      for (const segment of segments.slice(0, -1)) {
        if (chainValue && segment.length === 1 && segment[0]!.name === "VariableName") {
          add(doc.sliceString(segment[0]!.from, segment[0]!.to), node.to, chainValue);
          continue;
        }
        for (const child of segment) {
          if (child.name !== "TypeDef") addTarget(child, node.to, null);
        }
      }
      return;
    }
    const typeAt = children.findIndex((child) => child.name === "TypeDef");
    const targets = typeAt >= 0 ? children.slice(0, typeAt) : children;
    for (const child of targets) addTarget(child, node.to, null);
  };

  const addUpdateTargets = (node: SyntaxNode) => {
    const children = childrenOf(node);
    const opAt = children.findIndex((child) => child.name === "UpdateOp");
    if (opAt < 0) return;
    for (const child of children.slice(0, opAt)) addTarget(child, node.to, null);
  };

  const addForTargets = (node: SyntaxNode) => {
    const children = childrenOf(node);
    const inAt = children.findIndex((child) => child.name === "in");
    if (inAt < 0) return;
    let effect = node.to;
    for (const child of children.slice(inAt + 1)) {
      if (child.name === "Body") {
        effect = child.from;
        break;
      }
    }
    for (const child of children.slice(0, inAt)) addTarget(child, effect, null);
  };

  const addAsTargets = (node: SyntaxNode) => {
    const children = childrenOf(node);
    for (let i = 0; i + 1 < children.length; i++) {
      if (children[i]!.name !== "as") continue;
      const target = children[i + 1]!;
      if (target.name !== "Body") addTarget(target, target.to, null);
    }
  };

  const addImportBindings = (node: SyntaxNode) => {
    const children = childrenOf(node);
    const importAt = children.findIndex((child) => child.name === "import");
    if (importAt < 0) return;
    const segments: SyntaxNode[][] = [[]];
    for (const child of children.slice(importAt + 1)) {
      if (child.name === ",") segments.push([]);
      else if (child.name !== "(" && child.name !== ")") segments[segments.length - 1]!.push(child);
    }
    for (const segment of segments) {
      if (!segment.length) continue;
      const asAt = segment.findIndex((child) => child.name === "as");
      if (asAt >= 0) {
        const alias = segment[asAt + 1];
        if (alias && alias.name === "VariableName") add(doc.sliceString(alias.from, alias.to), node.to, null);
        continue;
      }
      const first = segment.find((child) => child.name === "VariableName");
      if (first) add(doc.sliceString(first.from, first.to), node.to, null);
    }
  };

  const addNamedExpression = (node: SyntaxNode) => {
    const target = childrenOf(node)[0];
    if (target && target.name === "VariableName") add(doc.sliceString(target.from, target.to), node.to, null);
  };

  const addDeleteTargets = (node: SyntaxNode) => {
    for (const child of childrenOf(node)) {
      if (child.name !== "del") addTarget(child, node.to, null);
    }
  };

  /** A nested function's `nonlocal` rebinds an enclosing function, and its `global` a module name. */
  const addNestedDeclarations = (node: SyntaxNode) => {
    const collect = (current: SyntaxNode): void => {
      if (current.name === "ScopeStatement") {
        const parts = childrenOf(current);
        const first = parts[0];
        const keyword = first ? doc.sliceString(first.from, first.to) : "";
        const relevant =
          (scope.name === "Script" && keyword === "global") ||
          (scope.name === "FunctionDefinition" && keyword === "nonlocal");
        if (relevant) {
          for (const child of parts) {
            if (child.name === "VariableName") info.external.add(doc.sliceString(child.from, child.to));
          }
        }
        return;
      }
      for (const child of childrenOf(current)) collect(child);
    };
    collect(node);
  };

  const walk = (node: SyntaxNode, container: SyntaxNode | null): void => {
    switch (node.name) {
      case "FunctionDefinition":
      case "ClassDefinition": {
        const name = node.getChild("VariableName");
        if (name) add(doc.sliceString(name.from, name.to), node.to, null);
        addNestedDeclarations(node);
        return;
      }
      case "LambdaExpression":
      case "ComprehensionExpression":
      case "ArrayComprehensionExpression":
      case "DictionaryComprehensionExpression":
      case "SetComprehensionExpression":
        return;
      case "ScopeStatement": {
        for (const child of childrenOf(node)) {
          if (child.name === "VariableName") info.external.add(doc.sliceString(child.from, child.to));
        }
        return;
      }
      case "AssignStatement":
        addAssignment(node, container);
        break;
      case "UpdateStatement":
        addUpdateTargets(node);
        break;
      case "NamedExpression":
        addNamedExpression(node);
        break;
      case "ForStatement":
        addForTargets(node);
        break;
      case "WithStatement":
      case "TryStatement":
        addAsTargets(node);
        break;
      case "DeleteStatement":
        addDeleteTargets(node);
        break;
      case "ImportStatement":
        addImportBindings(node);
        return;
      case "TypeDefinition": {
        const name = node.getChild("VariableName");
        if (name) add(doc.sliceString(name.from, name.to), node.to, null);
        return;
      }
      default:
        break;
    }
    for (const child of childrenOf(node)) walk(child, container);
  };

  if (scope.name === "Script") {
    for (const child of childrenOf(scope)) walk(child, scope);
    return info;
  }
  if (scope.name === "FunctionDefinition" || scope.name === "ClassDefinition") {
    if (scope.name === "FunctionDefinition") {
      const params = scope.getChild("ParamList");
      if (params) addParameters(params);
    }
    const body = scope.getChild("Body");
    if (body) for (const child of childrenOf(body)) walk(child, body);
    return info;
  }
  if (scope.name === "LambdaExpression") {
    const params = scope.getChild("ParamList");
    if (params) addParameters(params);
    let inBody = false;
    for (const child of childrenOf(scope)) {
      if (child.name === ":") {
        inBody = true;
        continue;
      }
      if (inBody) walk(child, null);
    }
  }
  return info;
}

function reportsDivision(
  dividendNode: SyntaxNode,
  divisorNode: SyntaxNode,
  operator: "/" | "//" | "%",
  scope: ScopeInfo,
  doc: Text,
): boolean {
  const dividend = knownValue(dividendNode, doc, scope);
  if (!dividend) return false;
  if (operator === "%" && dividend.string) return false;
  if (dividend.number === null) return false;
  if (operator !== "/" && dividend.number === "complex") return false;
  const divisor = knownValue(divisorNode, doc, scope);
  return !!divisor && divisor.zero;
}

/** Divisions, floor divisions, remainders and their augmented assignments by a known zero in `state`. */
export function divisionByZeroFindings(state: EditorState): DivisionByZeroFinding[] {
  if (state.doc.length > MAX_LENGTH) return [];
  const tree = ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const scopes = new Map<string, ScopeInfo>();
  const scopeAt = (node: SyntaxNode): ScopeInfo => {
    const scope = enclosingScope(node);
    const key = `${scope.name}:${scope.from}:${scope.to}`;
    let info = scopes.get(key);
    if (!info) {
      info = collectScope(scope, doc);
      scopes.set(key, info);
    }
    return info;
  };
  const findings: DivisionByZeroFinding[] = [];
  const check = (
    dividend: SyntaxNode,
    divisor: SyntaxNode,
    operator: "/" | "//" | "%",
    scope: ScopeInfo,
    from: number,
    to: number,
  ) => {
    if (reportsDivision(dividend, divisor, operator, scope, doc)) findings.push({ from, to });
  };
  tree.iterate({
    enter(cursor) {
      const node = cursor.node;
      if (node.name === "BinaryExpression") {
        const children = childrenOf(node);
        if (children.length !== 3 || hasError(node)) return;
        const [dividend, op, divisor] = children;
        if (op!.name !== "ArithOp") return;
        const operator = doc.sliceString(op!.from, op!.to);
        if (operator !== "/" && operator !== "//" && operator !== "%") return;
        check(dividend!, divisor!, operator, scopeAt(node), node.from, node.to);
        return;
      }
      if (node.name === "UpdateStatement") {
        if (hasError(node)) return;
        const children = childrenOf(node);
        const opAt = children.findIndex((child) => child.name === "UpdateOp");
        if (opAt < 0) return;
        const op = doc.sliceString(children[opAt]!.from, children[opAt]!.to);
        const operator = op === "/=" ? "/" : op === "//=" ? "//" : op === "%=" ? "%" : null;
        if (!operator) return;
        const targets = children.slice(0, opAt);
        const values = children.slice(opAt + 1);
        if (targets.length !== 1 || values.length !== 1) return;
        check(targets[0]!, values[0]!, operator, scopeAt(node), node.from, node.to);
      }
    },
  });
  return findings.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_DIVISION_BY_ZERO_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_DIVISION_BY_ZERO_INSPECTION);

/** What the last run read, for `# noinspection` Suppress rows. */
const latestFacts = new WeakMap<EditorView, FactsOf>();

/** Reports division by a known zero on Python documents as local diagnostics. */
export function pythonDivisionByZeroExtension(ctx: EditorDocContext): Extension {
  if (ctx.language !== "python" || ctx.virtual || ctx.readOnly || ctx.doc < 0) return [];
  const plugin = ViewPlugin.define((view: EditorView) => {
    if (!isTauri()) return {};
    const release = holdFileDiagnostics(ctx.path, PYTHON_DIVISION_BY_ZERO_PRODUCER);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let generation = 0;
    let destroyed = false;

    const clear = () => {
      latestFacts.delete(view);
      setFileDiagnostics(ctx.path, PYTHON_DIVISION_BY_ZERO_PRODUCER, []);
    };

    const run = async () => {
      const current = ++generation;
      const doc = view.state.doc;
      if (!isOn(inspectionProfile())) {
        clear();
        return;
      }
      const findings = divisionByZeroFindings(view.state);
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
            severity: "warning",
            message: tx`Division by zero`,
            source: SOURCE,
            code: PYTHON_DIVISION_BY_ZERO_INSPECTION,
          };
          if (isSuppressed(diagnostic, facts.suppressions)) continue;
          diagnostics.push(diagnostic);
        }
        latestFacts.set(view, { facts, doc });
        setFileDiagnostics(ctx.path, PYTHON_DIVISION_BY_ZERO_PRODUCER, [
          ...applyProfile(profile, PYTHON_DIVISION_BY_ZERO_PRODUCER, diagnostics),
        ]);
      } catch (e) {
        if (!destroyed && current === generation && !isCancelled(e)) console.debug("[pythonDivisionByZero]", e);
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
