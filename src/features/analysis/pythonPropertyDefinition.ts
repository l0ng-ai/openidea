/**
 * PyCharm's "Incorrect property definition" inspection (`PyPropertyDefinitionInspection`):
 * property getters, setters and deleters declared in a class body, and `property(...)` calls
 * assigned in a class body. Syntax only: decorators, signatures, return/yield/raise statements
 * and literal arguments are read from the Lezer tree; names passed to `property(...)` are not
 * resolved. Alt+Enter rewrites a property accessor's parameter list.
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
  PYTHON_PROPERTY_DEFINITION_INSPECTION,
  PYTHON_PROPERTY_DEFINITION_PRODUCER,
  type ProfileOverrides,
} from "@/platform/inspections";
import type { Diagnostic, PythonFacts } from "@/platform/ipc";
import { decoratorInfo, type DecoratorInfo } from "./pythonNestedDecorators";
import { nodesNamed } from "./pythonNodes";
import { isSuppressed, suppressControls } from "./pythonSuppression";
import {
  latestSyntaxFacts,
  latestSyntaxFindings,
  pythonSyntaxInspection,
  pythonSyntaxExtensions,
} from "./pythonSyntaxRunner";

const PYTHON_SOURCE = "Python";

const ABSTRACT_DECORATORS = new Set(["abstractmethod", "abstractproperty"]);
const CALLABLE_ARGUMENTS = new Set(["fget", "fset", "fdel"]);

export type PropertyDefinitionKind =
  | "nameMismatch"
  | "getterSignature"
  | "setterSignature"
  | "deleterSignature"
  | "getterReturn"
  | "setterReturn"
  | "deleterReturn"
  | "docParameter"
  | "callableArgument";

export interface PropertySignatureChange {
  from: number;
  to: number;
  insert: string;
}

export interface PropertyDefinitionFinding {
  from: number;
  to: number;
  kind: PropertyDefinitionKind;
  /** The parameter-list rewrite offered by Alt+Enter for a signature finding, or null. */
  signatureFix: PropertySignatureChange | null;
}

type AccessorRole = "getter" | "setter" | "deleter";

const SIGNATURE_KINDS: Record<AccessorRole, PropertyDefinitionKind> = {
  getter: "getterSignature",
  setter: "setterSignature",
  deleter: "deleterSignature",
};

interface ClassifiedDecorator {
  info: DecoratorInfo;
  role: AccessorRole | null;
  propertyName: string | null;
}

interface FunctionParams {
  names: string[];
  /** Source text of each parameter, annotations and defaults included. */
  texts: string[];
  open: SyntaxNode;
  close: SyntaxNode;
  /** Whether the parameter list is on one line without comments. */
  fixable: boolean;
}

interface BodyEffects {
  returnsValue: boolean;
  yields: boolean;
  raises: boolean;
}

type LiteralKind = "string" | "none" | "boolean" | "number" | "collection";

function allChildren(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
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

function classifyDecorator(node: SyntaxNode, doc: Text): ClassifiedDecorator | null {
  const info = decoratorInfo(node, doc);
  if (!info) return null;
  if (info.text === "property") return { info, role: "getter", propertyName: null };
  const parts: SyntaxNode[] = [];
  for (const child of allChildren(node)) {
    if (child.name === "At" || child.name === "Comment") continue;
    parts.push(child);
  }
  if (parts.length === 3) {
    const [first, dot, second] = parts;
    if (first!.name === "VariableName" && dot!.name === "." && second!.name === "VariableName") {
      const accessor = doc.sliceString(second!.from, second!.to);
      if (accessor === "setter" || accessor === "deleter") {
        return { info, role: accessor, propertyName: doc.sliceString(first!.from, first!.to) };
      }
    }
  }
  return { info, role: null, propertyName: null };
}

/** Whether the class has a base named `Protocol` or `typing.Protocol`. */
function hasProtocolBase(cls: SyntaxNode, doc: Text): boolean {
  for (const child of allChildren(cls)) {
    if (child.name !== "ArgList") continue;
    const segments: SyntaxNode[][] = [[]];
    for (const part of allChildren(child)) {
      if (part.name === "(" || part.name === ")" || part.name === "Comment") continue;
      if (part.name === ",") {
        segments.push([]);
        continue;
      }
      segments[segments.length - 1]!.push(part);
    }
    for (const segment of segments) {
      if (segment.length !== 1) continue;
      const base = segment[0]!;
      if (base.name === "VariableName" && doc.sliceString(base.from, base.to) === "Protocol") return true;
      if (
        base.name === "MemberExpression" &&
        doc.sliceString(base.from, base.to).replace(/\s+/g, "") === "typing.Protocol"
      )
        return true;
    }
    return false;
  }
  return false;
}

function classifyParameter(parts: readonly SyntaxNode[], doc: Text): string | null {
  const assignAt = parts.findIndex((child) => child.name === "AssignOp");
  let head: readonly SyntaxNode[] = parts;
  if (assignAt >= 0) {
    if (doc.sliceString(parts[assignAt]!.from, parts[assignAt]!.to) !== "=") return null;
    head = parts.slice(0, assignAt);
    const value = parts.slice(assignAt + 1);
    if (!value.length || value.some((child) => child.name === "AssignOp")) return null;
  }
  if (head.length < 1 || head.length > 2) return null;
  if (head[0]!.name !== "VariableName") return null;
  if (head.length === 2 && head[1]!.name !== "TypeDef") return null;
  return doc.sliceString(head[0]!.from, head[0]!.to);
}

/** The function's parameters, or null when they cannot be classified safely. */
function functionParams(fn: SyntaxNode, doc: Text): FunctionParams | null {
  const paramList = fn.getChild("ParamList");
  if (!paramList) return null;
  if (hasError(paramList)) return null;
  const open = paramList.firstChild;
  const close = paramList.lastChild;
  if (!open || !close || open.name !== "(" || close.name !== ")" || open.from >= close.from) return null;
  for (let child = paramList.firstChild; child; child = child.nextSibling) {
    const next = child.nextSibling;
    if (next && doc.sliceString(child.to, next.from).includes("/")) return null;
  }
  const segments: SyntaxNode[][] = [[]];
  for (let child = paramList.firstChild; child; child = child.nextSibling) {
    if (child.name === "(" || child.name === ")") continue;
    if (child.name === "*" || child.name === "**") return null;
    if (child.name === ",") {
      segments.push([]);
      continue;
    }
    segments[segments.length - 1]!.push(child);
  }
  const cleaned = segments.map((segment) => segment.filter((child) => child.name !== "Comment"));
  if (cleaned.length && cleaned[cleaned.length - 1]!.length === 0) cleaned.pop();
  const names: string[] = [];
  const texts: string[] = [];
  for (const segment of cleaned) {
    if (!segment.length) return null;
    const name = classifyParameter(segment, doc);
    if (!name) return null;
    names.push(name);
    texts.push(doc.sliceString(segment[0]!.from, segment[segment.length - 1]!.to));
  }
  const fixable = doc.lineAt(paramList.from).number === doc.lineAt(paramList.to).number && !hasComment(paramList);
  return { names, texts, open, close, fixable };
}

function bodyEffects(body: SyntaxNode): BodyEffects {
  const effects: BodyEffects = { returnsValue: false, yields: false, raises: false };
  body.cursor().iterate((ref) => {
    if (ref.name === "FunctionDefinition" || ref.name === "ClassDefinition" || ref.name === "LambdaExpression") {
      return false;
    }
    if (ref.name === "ReturnStatement") {
      for (let child = ref.node.firstChild; child; child = child.nextSibling) {
        if (child.name === "return" || child.name === "Comment") continue;
        effects.returnsValue = true;
        break;
      }
    } else if (ref.name === "YieldStatement" || ref.name === "YieldExpression") {
      effects.yields = true;
    } else if (ref.name === "RaiseStatement") {
      effects.raises = true;
    }
    return true;
  });
  return effects;
}

/** Only the number of parameters counts: the first one may have another name, as `cls` in a metaclass. */
function signatureProblem(role: AccessorRole, names: readonly string[]): boolean {
  return names.length !== (role === "setter" ? 2 : 1);
}

function replacedParameters(role: AccessorRole, params: FunctionParams): string {
  const first = params.texts[0] ?? "self";
  if (role === "setter") return `(${first}, ${params.texts[1] ?? "value"})`;
  return `(${first})`;
}

function signatureChange(role: AccessorRole, params: FunctionParams): PropertySignatureChange | null {
  if (!params.fixable) return null;
  return { from: params.open.from, to: params.close.to, insert: replacedParameters(role, params) };
}

function checkAccessor(
  fn: SyntaxNode,
  nameNode: SyntaxNode,
  role: AccessorRole,
  skipReturnChecks: boolean,
  doc: Text,
  out: PropertyDefinitionFinding[],
): void {
  const params = functionParams(fn, doc);
  if (params && signatureProblem(role, params.names)) {
    out.push({
      from: nameNode.from,
      to: nameNode.to,
      kind: SIGNATURE_KINDS[role],
      signatureFix: signatureChange(role, params),
    });
  }
  if (skipReturnChecks) return;
  const body = fn.getChild("Body");
  if (!body) return;
  const effects = bodyEffects(body);
  if (role === "getter") {
    if (!effects.returnsValue && !effects.yields && !effects.raises) {
      out.push({ from: nameNode.from, to: nameNode.to, kind: "getterReturn", signatureFix: null });
    }
  } else if (role === "setter") {
    if (effects.returnsValue || effects.yields) {
      out.push({ from: nameNode.from, to: nameNode.to, kind: "setterReturn", signatureFix: null });
    }
  } else if (effects.returnsValue || effects.yields) {
    out.push({ from: nameNode.from, to: nameNode.to, kind: "deleterReturn", signatureFix: null });
  }
}

function checkDecoratedMethod(
  decorated: SyntaxNode,
  cls: SyntaxNode,
  doc: Text,
  out: PropertyDefinitionFinding[],
): void {
  let fn: SyntaxNode | null = null;
  const decorators: ClassifiedDecorator[] = [];
  for (const child of allChildren(decorated)) {
    if (child.name === "Decorator") {
      const classified = classifyDecorator(child, doc);
      if (classified) decorators.push(classified);
    } else if (child.name === "FunctionDefinition") {
      fn = child;
    }
  }
  if (!fn || !decorators.length) return;
  const nameNode = fn.getChild("VariableName");
  if (!nameNode) return;
  const functionName = doc.sliceString(nameNode.from, nameNode.to);
  const skipReturnChecks =
    decorators.some((d) => d.info.finalName !== null && ABSTRACT_DECORATORS.has(d.info.finalName)) ||
    hasProtocolBase(cls, doc);
  const checked = new Set<AccessorRole>();
  for (const decorator of decorators) {
    if (decorator.role === "getter") {
      if (checked.has("getter")) continue;
      checked.add("getter");
      checkAccessor(fn, nameNode, "getter", skipReturnChecks, doc, out);
      continue;
    }
    if (!decorator.role || !decorator.propertyName) continue;
    if (functionName !== decorator.propertyName) {
      out.push({
        from: decorator.info.from,
        to: decorator.info.exprTo,
        kind: "nameMismatch",
        signatureFix: null,
      });
      continue;
    }
    if (checked.has(decorator.role)) continue;
    checked.add(decorator.role);
    checkAccessor(fn, nameNode, decorator.role, skipReturnChecks, doc, out);
  }
}

function literalKind(node: SyntaxNode, doc: Text): LiteralKind | null {
  switch (node.name) {
    case "Number":
      return "number";
    case "String":
    case "FormatString":
    case "ContinuedString":
      return "string";
    case "Boolean":
      return "boolean";
    case "None":
      return "none";
    case "ArrayExpression":
    case "DictionaryExpression":
    case "SetExpression":
    case "TupleExpression":
      return "collection";
    case "ParenthesizedExpression": {
      const parts = allChildren(node).filter(
        (child) => child.name !== "(" && child.name !== ")" && child.name !== "Comment",
      );
      return parts.length === 1 ? literalKind(parts[0]!, doc) : null;
    }
    case "UnaryExpression": {
      const parts = allChildren(node).filter((child) => child.name !== "Comment");
      if (parts.length !== 2 || parts[0]!.name !== "ArithOp") return null;
      const op = doc.sliceString(parts[0]!.from, parts[0]!.to);
      return (op === "+" || op === "-") && parts[1]!.name === "Number" ? "number" : null;
    }
    default:
      return null;
  }
}

function checkPropertyCall(statement: SyntaxNode, doc: Text, out: PropertyDefinitionFinding[]): void {
  if (hasError(statement)) return;
  const parts = allChildren(statement).filter((child) => child.name !== "Comment");
  if (parts.length !== 3) return;
  const [target, op, value] = parts;
  if (!target || target.name !== "VariableName") return;
  if (!op || op.name !== "AssignOp" || doc.sliceString(op.from, op.to) !== "=") return;
  if (!value || value.name !== "CallExpression") return;
  const callParts = allChildren(value).filter((child) => child.name !== "Comment");
  if (callParts.length !== 2) return;
  const [callee, args] = callParts;
  if (!callee || callee.name !== "VariableName" || doc.sliceString(callee.from, callee.to) !== "property") return;
  if (!args || args.name !== "ArgList") return;
  const argChildren = allChildren(args);
  if (!argChildren.length) return;
  if (argChildren[0]!.name !== "(" || argChildren[argChildren.length - 1]!.name !== ")") return;
  const segments: SyntaxNode[][] = [[]];
  for (const child of argChildren) {
    if (child.name === "(" || child.name === ")" || child.name === "Comment") continue;
    if (child.name === ",") {
      segments.push([]);
      continue;
    }
    segments[segments.length - 1]!.push(child);
  }
  for (const segment of segments) {
    if (segment.length !== 3) continue;
    const [name, assign, argumentValue] = segment;
    if (!name || !assign || !argumentValue) continue;
    if (name.name !== "VariableName" || assign.name !== "AssignOp") continue;
    if (doc.sliceString(assign.from, assign.to) !== "=") continue;
    const argument = doc.sliceString(name.from, name.to);
    if (argument !== "doc" && !CALLABLE_ARGUMENTS.has(argument)) continue;
    const kind = literalKind(argumentValue, doc);
    if (!kind) continue;
    if (argument === "doc") {
      if (kind !== "string") {
        out.push({ from: argumentValue.from, to: argumentValue.to, kind: "docParameter", signatureFix: null });
      }
    } else if (kind !== "none") {
      out.push({ from: argumentValue.from, to: argumentValue.to, kind: "callableArgument", signatureFix: null });
    }
  }
}

function checkClass(cls: SyntaxNode, doc: Text, out: PropertyDefinitionFinding[]): void {
  const body = cls.getChild("Body");
  if (!body) return;
  for (const child of allChildren(body)) {
    if (child.name === "DecoratedStatement") checkDecoratedMethod(child, cls, doc, out);
    else if (child.name === "AssignStatement") checkPropertyCall(child, doc, out);
  }
}

/** Incorrect property definitions in `state`, in source order. */
export function propertyDefinitionFindings(state: EditorState, tree?: Tree): PropertyDefinitionFinding[] {
  tree ??= ensureSyntaxTree(state, state.doc.length, 50) ?? syntaxTree(state);
  const doc = state.doc;
  const out: PropertyDefinitionFinding[] = [];
  for (const node of nodesNamed(tree, "ClassDefinition")) checkClass(node, doc, out);
  return out.sort((a, b) => a.from - b.from || a.to - b.to);
}

// --- the editor plugin -------------------------------------------------------

const isOn = (profile: ProfileOverrides): boolean =>
  profile[PYTHON_PROPERTY_DEFINITION_INSPECTION]?.enabled ?? enabledByDefault(PYTHON_PROPERTY_DEFINITION_INSPECTION);

function messageOf(kind: PropertyDefinitionKind): string {
  switch (kind) {
    case "nameMismatch":
      return tx`Names of function and decorator don't match; property accessor is not created`;
    case "getterSignature":
      return tx`Getter signature should be (self)`;
    case "setterSignature":
      return tx`Setter signature should be (self, value)`;
    case "deleterSignature":
      return tx`Deleter signature should be (self)`;
    case "getterReturn":
      return tx`Getter should return or yield something`;
    case "setterReturn":
      return tx`Setter should not return a value`;
    case "deleterReturn":
      return tx`Deleter should not return a value`;
    case "docParameter":
      return tx`The doc parameter should be a string`;
    case "callableArgument":
      return tx`Strange argument; a callable is expected`;
  }
}

function sameSignatureFix(a: PropertySignatureChange | null, b: PropertySignatureChange | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.from === b.from && a.to === b.to && a.insert === b.insert;
}

/** Reports incorrect property definitions in Python documents and updates signatures from `Alt+Enter`. */
export function pythonPropertyDefinitionExtension(ctx: EditorDocContext): Extension {
  return pythonSyntaxExtensions(ctx, [pythonPropertyDefinitionInspection]);
}

export const pythonPropertyDefinitionInspection = pythonSyntaxInspection<PropertyDefinitionFinding>({
  producer: PYTHON_PROPERTY_DEFINITION_PRODUCER,
  debugName: "pythonPropertyDefinition",
  isOn,
  find: (state, tree) => propertyDefinitionFindings(state, tree),
  report: (doc: Text, findings: readonly PropertyDefinitionFinding[], facts: PythonFacts) => {
    const diagnostics: Diagnostic[] = [];
    const visible: PropertyDefinitionFinding[] = [];
    for (const finding of findings) {
      const diagnostic: Diagnostic = {
        range: offsetsToRange(doc, finding.from, finding.to),
        severity: "warning",
        message: messageOf(finding.kind),
        source: PYTHON_SOURCE,
        code: PYTHON_PROPERTY_DEFINITION_INSPECTION,
      };
      if (isSuppressed(diagnostic, facts.suppressions)) continue;
      diagnostics.push(diagnostic);
      visible.push(finding);
    }
    return { diagnostics, findings: visible };
  },
  controls: (ctx) => {
    const reports = (doc: Text, pos: number) =>
      inspectionsAt(ctx.path, doc, pos).some((i) => i.id === PYTHON_PROPERTY_DEFINITION_INSPECTION);

    const signatureFixes = (view: EditorView, from: number, to: number): ContributedIntention[] => {
      if (view.state.readOnly) return [];
      const current = latestSyntaxFindings<PropertyDefinitionFinding>(view, PYTHON_PROPERTY_DEFINITION_PRODUCER);
      if (!current || current.doc !== view.state.doc || !isOn(inspectionProfile())) return [];
      const { doc } = current;
      const out: ContributedIntention[] = [];
      for (const finding of current.findings) {
        const fix = finding.signatureFix;
        if (!fix) continue;
        if (from > finding.to || to < finding.from) continue;
        if (!reports(doc, finding.from)) continue;
        out.push({
          id: `python.propertyDefinition.updateParameters:${finding.from}:${finding.to}`,
          label: tx`Update parameters`,
          quickFix: true,
          run: () => {
            // The document or profile may have changed while the popup was open.
            if (view.state.readOnly || view.state.doc !== doc) return;
            const now = inspectionProfile();
            if (!isOn(now)) return;
            const still = propertyDefinitionFindings(view.state).find(
              (f) =>
                f.from === finding.from &&
                f.to === finding.to &&
                f.kind === finding.kind &&
                sameSignatureFix(f.signatureFix, fix),
            );
            if (!still?.signatureFix || !reports(view.state.doc, still.from)) return;
            view.dispatch({
              changes: { from: still.signatureFix.from, to: still.signatureFix.to, insert: still.signatureFix.insert },
              userEvent: "input",
            });
          },
        });
      }
      return out;
    };

    return [
      inspectionControlProviders.of((view, id) =>
        suppressControls(view, id, latestSyntaxFacts(view, PYTHON_PROPERTY_DEFINITION_PRODUCER)),
      ),
      quickFixProviders.of((view, from, to) => signatureFixes(view, from, to)),
      intentionProviders.of((view) => {
        const { head } = view.state.selection.main;
        return signatureFixes(view, head, head);
      }),
    ];
  },
});
