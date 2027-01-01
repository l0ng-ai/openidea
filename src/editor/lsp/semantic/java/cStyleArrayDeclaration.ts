/**
 * IntelliJ's CStyleArrayDeclaration inspection: reports array brackets written after the name of a
 * variable or after a method's parameters, such as `String args[]` or `int sizes()[]`, and offers
 * "Replace with Java-style array declaration" to write `String[] args` and `int[] sizes()`.
 *
 * As in IntelliJ, record components and varargs parameters are left alone: brackets there don't
 * compile. Variables declared together share the type, so their brackets move only when all of them
 * have the same ones; `int a[], b;` is split into two declarations instead.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { ChangeSpec, EditorState, Extension, Text } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import type { SyntaxNode, Tree } from "@lezer/common";
import type { Diagnostic } from "@/bindings";
import { intentionsChanged, isLibrarySource, type ContributedIntention } from "@/editor/api";
import { tx } from "@/platform/i18n";
import {
  JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION,
  JAVA_C_STYLE_ARRAY_DECLARATION_PRODUCER,
  enabledByDefault,
  inspectionOption,
  inspectionProfile,
  subscribeInspectionProfile,
} from "@/platform/inspections";
import { holdFileDiagnostics, setFileDiagnostics } from "../../diagnostics";
import { debounce, docOf } from "../../lsp";
import { offsetsToRange } from "../../positions";
import { elementTypeEnd, multipleVariablesInDeclarationAt } from "./multipleVariablesInDeclaration";

const INTENTION_ID = "java.replaceCStyleArrayDeclaration";
const INSPECT_DELAY = 300;

type Kind = "field" | "parameter" | "local" | "method";

/** What each node that can hold a name and its brackets declares. */
const KINDS: Record<string, Kind> = {
  FieldDeclaration: "field",
  ConstantDeclaration: "field",
  LocalVariableDeclaration: "local",
  Resource: "local",
  FormalParameter: "parameter",
  // The variable of an enhanced `for`, which IntelliJ calls a parameter too.
  ForSpec: "parameter",
  MethodDeclaration: "method",
  AnnotationTypeElementDeclaration: "method",
};
/** The types brackets can follow; not `void`. */
const TYPES = new Set(["PrimitiveType", "TypeName", "ScopedTypeName", "GenericType", "ArrayType"]);

export interface CStyleArrayDeclaration {
  kind: Kind;
  name: string;
  nameFrom: number;
  /** The brackets with their annotations (the diagnostic range). */
  from: number;
  to: number;
  /** The node with the name and the brackets, and the declaration with the type; often the same. */
  holder: SyntaxNode;
  declaration: SyntaxNode;
  type: SyntaxNode;
}

const isOn = () => {
  const profile = inspectionProfile();
  return (
    profile[JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION]?.enabled ??
    enabledByDefault(JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION)
  );
};

const ignoresVariables = () =>
  inspectionOption(inspectionProfile(), JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION, "ignoreVariables");

function childrenOf(node: SyntaxNode): SyntaxNode[] {
  const out: SyntaxNode[] = [];
  for (let child = node.firstChild; child; child = child.nextSibling) out.push(child);
  return out;
}

const incomplete = (node: SyntaxNode) => childrenOf(node).some((child) => child.type.isError);

const hasError = (node: SyntaxNode): boolean => node.type.isError || childrenOf(node).some(hasError);

/** The declaration whose first pair of C-style brackets is `dimension`. */
function findingOf(doc: Text, dimension: SyntaxNode): CStyleArrayDeclaration | null {
  const holder = dimension.parent;
  if (!holder) return null;
  const declaration = holder.name === "VariableDeclarator" ? holder.parent : holder;
  if (!declaration || !Object.hasOwn(KINDS, declaration.name)) return null;
  const dimensions = holder.getChildren("Dimension");
  if (dimensions[0]!.from !== dimension.from) return null;
  const type = childrenOf(declaration).find((child) => TYPES.has(child.name));
  const nameNode = holder.getChild("Definition") ?? holder.getChild("Identifier");
  if (!type || !nameNode || nameNode.from < type.to) return null;
  if ([holder, declaration].some(incomplete) || [type, ...dimensions].some(hasError)) return null;
  // The grammar knows `var` as a keyword only in local variable declarations.
  if (doc.sliceString(type.from, type.to) === "var") return null;
  const name = doc.sliceString(nameNode.from, nameNode.to);
  // An unnamed variable can't have brackets.
  if (name === "_") return null;
  return {
    kind: KINDS[declaration.name]!,
    name,
    nameFrom: nameNode.from,
    from: dimension.from,
    to: dimensions.at(-1)!.to,
    holder,
    declaration,
    type,
  };
}

/** Every C-style array declaration in `state`, in document order; only the methods with `ignoreVariables`. */
export function cStyleArrayDeclarations(
  state: EditorState,
  tree: Tree = syntaxTree(state),
  ignoreVariables = false,
): CStyleArrayDeclaration[] {
  const out: CStyleArrayDeclaration[] = [];
  tree.iterate({
    enter(ref) {
      if (ref.name !== "Dimension") return;
      const found = findingOf(state.doc, ref.node);
      if (!found || (ignoreVariables && found.kind !== "method")) return;
      // The rest of a long file may not be parsed yet.
      if (found.declaration.to >= tree.length && tree.length < state.doc.length) return;
      out.push(found);
    },
  });
  return out;
}

/** The brackets of `holder` as they follow a type: `[][]`, ` @A []`. */
const bracketsOf = (doc: Text, holder: SyntaxNode) =>
  holder
    .getChildren("Dimension")
    .map(({ from, to }) => {
      const text = doc.sliceString(from, to);
      return text.startsWith("@") ? ` ${text}` : text.replace(/^\[\s+\]$/, "[]");
    })
    .join("");

/** Deletes the brackets of `holder` and the space before them; comments between them stay. */
const removalsOf = (holder: SyntaxNode) =>
  holder.getChildren("Dimension").map(({ from, to, prevSibling }) => {
    // The line break after a `//` comment ends it.
    return { from: prevSibling!.name === "LineComment" ? from : prevSibling!.to, to };
  });

/** The edit that moves the brackets into the type, or undefined when there is none. */
export function cStyleArrayChange(state: EditorState, found: CStyleArrayDeclaration): ChangeSpec | undefined {
  const { doc } = state;
  const { declaration, holder, type } = found;
  const holders = holder.name === "VariableDeclarator" ? declaration.getChildren("VariableDeclarator") : [holder];
  const brackets = holders.map((other) => bracketsOf(doc, other));
  if (brackets.some((other) => other !== brackets[0])) {
    const split = multipleVariablesInDeclarationAt(state, declaration.from);
    // With a syntax error in the declaration, that is the one before it, or none.
    return split?.statementFrom === declaration.from ? split.change : undefined;
  }
  // In `int @A [] a @B []` the brackets after the name are the outer ones: `int @B [] @A [] a`.
  return [{ from: elementTypeEnd(type), insert: brackets[0] }, ...holders.flatMap((other) => removalsOf(other))];
}

function fixesOf(view: EditorView, touches: (found: CStyleArrayDeclaration) => boolean): ContributedIntention[] {
  const { state } = view;
  if (state.readOnly || docOf(view)?.readOnly || !isOn()) return [];
  return cStyleArrayDeclarations(state, syntaxTree(state), ignoresVariables())
    .filter(touches)
    .flatMap((found) => {
      const changes = cStyleArrayChange(state, found);
      if (!changes) return [];
      return {
        id: INTENTION_ID,
        label: tx("Replace with Java-style array declaration"),
        icon: "bulb",
        quickFix: true,
        emphasis: true,
        run: () => {
          // The document may have changed while the popup was open.
          if (view.state.doc !== state.doc || view.state.readOnly || docOf(view)?.readOnly) return;
          view.dispatch({ changes, userEvent: "input", scrollIntoView: true });
        },
      };
    });
}

/** The action at the caret, on the name or the brackets. */
export function javaCStyleArrayDeclarationIntentions(view: EditorView): ContributedIntention[] {
  const { empty, head } = view.state.selection.main;
  if (!empty) return [];
  return fixesOf(
    view,
    ({ name, nameFrom, from, to }) =>
      (head >= nameFrom && head <= nameFrom + name.length) || (head >= from && head <= to),
  );
}

/** The fix for each C-style array declaration of the diagnostic range `from..to`. */
export const javaCStyleArrayDeclarationFixes = (view: EditorView, from: number, to: number) =>
  fixesOf(view, (found) => found.from < to && found.to > from);

function messageOf({ kind, name }: CStyleArrayDeclaration): string {
  switch (kind) {
    case "field":
      return tx`Field '${name}' has C-style array type declaration`;
    case "parameter":
      return tx`Parameter '${name}' has C-style array type declaration`;
    case "local":
      return tx`Local variable '${name}' has C-style array type declaration`;
    case "method":
      return tx`Method '${name}()' has C-style array return type declaration`;
  }
}

class CStyleArrayDeclarationPlugin {
  private schedule = debounce(() => this.run(), INSPECT_DELAY);
  private path: string | null;
  private offProfile: () => void;
  private release: (() => void) | undefined;

  constructor(private view: EditorView) {
    this.path = docOf(view)?.path ?? null;
    if (this.path) this.release = holdFileDiagnostics(this.path, JAVA_C_STYLE_ARRAY_DECLARATION_PRODUCER);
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
    setFileDiagnostics(this.path, JAVA_C_STYLE_ARRAY_DECLARATION_PRODUCER, items);
    this.view.dispatch({ effects: intentionsChanged.of(null) });
  }

  private run() {
    const doc = docOf(this.view);
    if (!doc || isLibrarySource(doc)) return;
    if (!isOn()) {
      this.publish([]);
      return;
    }
    const { state } = this.view;
    const tree = ensureSyntaxTree(state, state.doc.length, 500) ?? syntaxTree(state);
    const items = cStyleArrayDeclarations(state, tree, ignoresVariables()).map((found): Diagnostic => ({
      range: offsetsToRange(state.doc, found.from, found.to),
      severity: "warning",
      message: messageOf(found),
      source: "Java",
      code: JAVA_C_STYLE_ARRAY_DECLARATION_INSPECTION,
    }));
    this.publish(items);
  }
}

/** Reports C-style array declarations in Java files. */
export function cStyleArrayDeclarationExtension(): Extension {
  return ViewPlugin.fromClass(CStyleArrayDeclarationPlugin);
}
