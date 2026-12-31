/**
 * PhpStorm's error for a `return <value>;` in a function, method or closure declared `: void`,
 * which PHP rejects at compile time ("A void function must not return a value"), with its quick
 * fixes: "Change return type from 'void' to '<type>'" when the syntax tells the value's type
 * (`$this` in a class, `new Foo()`, literals, casts, `.` and comparisons), and "Delete return
 * argument", which leaves `return;`.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  PHP_VOID_RETURN_VALUE_INSPECTION,
  PHP_VOID_RETURN_VALUE_PRODUCER,
  applyProfile,
  enabledByDefault,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";

const INSPECT_DELAY = 300;

const FUNCTIONS = new Set(["FunctionDefinition", "MethodDeclaration", "FunctionExpression"]);

const CASTS: Record<string, string> = {
  int: "int",
  integer: "int",
  bool: "bool",
  boolean: "bool",
  float: "float",
  double: "float",
  real: "float",
  string: "string",
  binary: "string",
  array: "array",
  object: "object",
};

export interface VoidReturnValue {
  /** The whole `return …;`. */
  statementFrom: number;
  statementTo: number;
  /** The returned expression. */
  from: number;
  to: number;
  /** The `void` of the declaration. */
  voidFrom: number;
  voidTo: number;
  /** The end of the `return` keyword and the start of the `;`, the span Delete return argument removes. */
  deleteFrom: number;
  deleteTo: number;
  /** The type the value has, when the syntax tells it. */
  type: string | null;
}

const isOn = () =>
  inspectionProfile()[PHP_VOID_RETURN_VALUE_INSPECTION]?.enabled ?? enabledByDefault(PHP_VOID_RETURN_VALUE_INSPECTION);

const text = (doc: Text, node: SyntaxNode) => doc.sliceString(node.from, node.to);

/** The `void` return type of a function-like node, if it has one. */
function voidType(fn: SyntaxNode, doc: Text): SyntaxNode | null {
  for (let child = fn.firstChild; child; child = child.nextSibling) {
    if (child.name === "Block") return null;
    if (child.name !== ":") continue;
    const type = child.nextSibling;
    return type?.name === "NamedType" && text(doc, type).toLowerCase() === "void" ? type : null;
  }
  return null;
}

/** The type of `expr` when its syntax alone tells it. */
function typeOf(expr: SyntaxNode, doc: Text): string | null {
  switch (expr.name) {
    case "String":
    case "Heredoc":
      return "string";
    case "Integer":
      return "int";
    case "Float":
      return "float";
    case "Boolean":
      return "bool";
    case "ArrayExpression":
      return "array";
    case "CastExpression": {
      const cast = expr.getChild("NamedType");
      return cast ? (CASTS[text(doc, cast).toLowerCase()] ?? null) : null;
    }
    case "UnaryExpression":
      return text(doc, expr).startsWith("!") ? "bool" : null;
    case "BinaryExpression": {
      const operator = expr.getChild("CompareOp") ?? expr.getChild("LogicOp") ?? expr.getChild("ConcatOp");
      if (!operator) return null;
      switch (text(doc, operator)) {
        case ".":
          return "string";
        case "<=>":
          return "int";
        // The value of either operand.
        case "??":
          return null;
        default:
          return "bool";
      }
    }
    case "NewExpression": {
      const name = expr.getChild("Name") ?? expr.getChild("QualifiedName");
      return name ? text(doc, name) : null;
    }
    case "VariableName": {
      if (text(doc, expr) !== "$this") return null;
      for (let node = expr.parent; node; node = node.parent) {
        // A named function has no `$this`, even inside a method. A closure with an attribute, which
        // the parser reads as a function with an error in place of the name, keeps it.
        if (node.name === "FunctionDefinition" && !node.getChild("function")?.nextSibling?.type.isError) return null;
        if (node.name === "ClassDeclaration" || node.name === "EnumDeclaration") {
          const name = node.getChild("Name");
          return name ? text(doc, name) : null;
        }
        if (node.name === "TraitDeclaration" || node.name === "InterfaceDeclaration") return null;
        // The body of an anonymous class, which has no name to write.
        if (node.name === "DeclarationList" && node.parent?.name === "NewExpression") return null;
      }
      return null;
    }
    default:
      return null;
  }
}

function hasError(node: SyntaxNode): boolean {
  let found = false;
  node.cursor().iterate(({ type }) => {
    if (type.isError) found = true;
  });
  return found;
}

/** Every `return <value>;` of a `void` function in `state`, in document order. */
export function voidReturnValues(state: EditorState, tree: Tree = syntaxTree(state)): VoidReturnValue[] {
  const { doc } = state;
  const out: VoidReturnValue[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "ReturnStatement") return;
      // The rest of a long file may not be parsed yet.
      if (tree.length < doc.length && ref.to >= tree.length) return;
      const keyword = ref.node.firstChild;
      const expr = keyword?.nextSibling;
      const semicolon = expr?.nextSibling;
      if (keyword?.name !== "return" || !expr || semicolon?.name !== ";" || hasError(ref.node)) return;
      let fn = ref.node.parent;
      while (fn && !FUNCTIONS.has(fn.name) && fn.name !== "ArrowFunction" && fn.name !== "PropertyHook") fn = fn.parent;
      if (!fn || fn.name === "ArrowFunction" || fn.name === "PropertyHook") return;
      const type = voidType(fn, doc);
      if (!type) return;
      out.push({
        statementFrom: ref.from,
        statementTo: ref.to,
        from: expr.from,
        to: expr.to,
        voidFrom: type.from,
        voidTo: type.to,
        deleteFrom: keyword.to,
        deleteTo: semicolon.from,
        type: typeOf(expr, doc),
      });
    },
  });
  return out;
}

function fixesFor(view: EditorView, found: VoidReturnValue): ContributedIntention[] {
  /** The same finding in the current document, or null when it changed. */
  const still = () => {
    if (view.state.readOnly || docOf(view)?.readOnly) return null;
    return (
      voidReturnValues(view.state).find(
        (f) => f.from === found.from && f.to === found.to && f.voidFrom === found.voidFrom && f.type === found.type,
      ) ?? null
    );
  };
  const fixes: ContributedIntention[] = [];
  if (found.type) {
    const type = found.type;
    fixes.push({
      id: "php.changeVoidReturnType",
      label: tx`Change return type from 'void' to '${type}'`,
      icon: "bulb",
      quickFix: true,
      emphasis: true,
      run: () => {
        const now = still();
        if (!now) return;
        view.dispatch({ changes: { from: now.voidFrom, to: now.voidTo, insert: type }, userEvent: "input" });
      },
    });
  }
  fixes.push({
    id: "php.deleteReturnArgument",
    label: tx("Delete return argument"),
    icon: "bulb",
    quickFix: true,
    emphasis: !found.type,
    run: () => {
      const now = still();
      if (!now) return;
      view.dispatch({
        changes: { from: now.deleteFrom, to: now.deleteTo, insert: "" },
        selection: { anchor: now.deleteFrom },
        userEvent: "input",
        scrollIntoView: true,
      });
    },
  });
  return fixes;
}

/** Alt+Enter on the returned value. */
export function phpVoidReturnValueIntentions(view: EditorView): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !state.selection.main.empty) return [];
  const pos = state.selection.main.head;
  // The innermost one: a returned closure can have a return of its own.
  const found = voidReturnValues(state).findLast((f) => pos >= f.statementFrom && pos <= f.statementTo);
  return found ? fixesFor(view, found) : [];
}

/** The fixes for the diagnostics in `from..to`. */
export function phpVoidReturnValueFixes(view: EditorView, from: number, to: number): ContributedIntention[] {
  const { state } = view;
  // Also for Intelephense's own error on the statement, when the inspection is off.
  if (state.readOnly || docOf(view)?.readOnly) return [];
  const found = voidReturnValues(state).filter((f) => f.statementFrom <= to && f.statementTo >= from);
  // In a return of a returned closure, only the closure's own one.
  const inner = found.findLast((f) => f.statementFrom <= from && f.statementTo >= to);
  return found
    .filter((f) => !inner || f === inner || f.statementFrom > inner.statementFrom)
    .flatMap((f) => fixesFor(view, f));
}

function diagnosticOf(doc: Text, found: VoidReturnValue): Diagnostic {
  return {
    range: offsetsToRange(doc, found.from, found.to),
    severity: "error",
    message: tx("A void function must not return a value"),
    source: "PHP",
    code: PHP_VOID_RETURN_VALUE_INSPECTION,
  };
}

class VoidReturnValuePlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, PHP_VOID_RETURN_VALUE_PRODUCER);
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
    setFileDiagnostics(this.path, PHP_VOID_RETURN_VALUE_PRODUCER, items);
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
    const diagnostics = voidReturnValues(state, tree).map((found) => diagnosticOf(state.doc, found));
    this.publish([...applyProfile(inspectionProfile(), PHP_VOID_RETURN_VALUE_PRODUCER, diagnostics)]);
  }
}

/** Reports values returned from `void` functions in PHP files. */
export function phpVoidReturnValueExtension(): Extension {
  return ViewPlugin.fromClass(VoidReturnValuePlugin);
}
