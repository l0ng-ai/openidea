/**
 * Recursive call gutter icons on Java documents, as IDEA's `RecursiveCallLineMarkerProvider`: a call
 * of the enclosing method's name, unqualified or qualified with `this` or an enclosing class's name,
 * outside lambdas and nested class bodies, that the server resolves to that method (so a call of
 * another overload gets none). The syntax tree finds the calls; one batched definition request
 * confirms them. One icon per statement, and no click action, as in IDEA.
 */
import { ensureSyntaxTree, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import { GutterMarker } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { EditorDocContext } from "@/editor/api";
import { commands, type Location, type Pos } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { gutterIconMarkup } from "@/ui";
import { lspMarkerGutter } from "./lspMarkerGutter";
import styles from "./LineMarkers.module.css";

export interface RecursiveCallCandidate {
  /** The called name. */
  call: Pos;
  /** Offsets of the enclosing method's declaration up to the end of its name. */
  method: { from: number; to: number };
  /** Offset of the statement the call is in; IDEA marks a statement once. */
  statement: number;
}

const TYPE_DECLARATIONS = new Set([
  "ClassDeclaration",
  "InterfaceDeclaration",
  "EnumDeclaration",
  "RecordDeclaration",
  "AnnotationTypeDeclaration",
]);

/** Names of the type declarations around `node`. */
function enclosingTypes(node: SyntaxNode, text: (n: SyntaxNode) => string): Set<string> {
  const names = new Set<string>();
  for (let n = node.parent; n; n = n.parent) {
    const name = TYPE_DECLARATIONS.has(n.name) ? n.getChild("Definition") : null;
    if (name) names.add(text(name));
  }
  return names;
}

/**
 * Whether the call's qualifier is none, `this` or a class. A name can't be told from a variable
 * without resolving it: an enclosing class's name, the static call IDEA marks, counts.
 */
function qualifierAllowed(call: SyntaxNode, text: (n: SyntaxNode) => string): boolean {
  const first = call.firstChild;
  if (!first || first.name === "MethodName" || first.name === "this") return true;
  const last = first.name === "Identifier" ? first : first.name === "FieldAccess" ? first.lastChild : null;
  return last?.name === "Identifier" && enclosingTypes(call, text).has(text(last));
}

/** The method a call is directly in; null inside a lambda or a nested class body, as in IDEA. */
function enclosingMethod(call: SyntaxNode): SyntaxNode | null {
  for (let n = call.parent; n; n = n.parent) {
    if (n.name === "MethodDeclaration") return n;
    if (n.name === "LambdaExpression" || n.name === "ClassBody" || n.name === "ConstructorDeclaration") return null;
  }
  return null;
}

function statementOf(call: SyntaxNode): number {
  let statement = call.from;
  for (let n = call.parent; n && n.name !== "MethodDeclaration"; n = n.parent) {
    if (n.type.is("Statement")) {
      statement = n.from;
      break;
    }
  }
  return statement;
}

/** Calls of this document that may be recursive, in document order. */
export function recursiveCallCandidates(state: EditorState): RecursiveCallCandidate[] {
  // shortcut: a file that takes longer than 100 ms to parse is scanned as far as it is parsed; scan
  // the rest when the parse completes if large files miss icons.
  const tree = ensureSyntaxTree(state, state.doc.length, 100) ?? syntaxTree(state);
  const text = (n: SyntaxNode) => state.sliceDoc(n.from, n.to);
  const out: RecursiveCallCandidate[] = [];
  tree.iterate({
    enter: (ref) => {
      if (ref.name !== "MethodInvocation") return;
      const call = ref.node;
      const name = call.getChild("MethodName");
      const method = name && enclosingMethod(call);
      const declared = method?.getChild("Definition");
      if (!name || !method || !declared || text(declared) !== text(name) || !qualifierAllowed(call, text)) return;
      const line = state.doc.lineAt(name.from);
      out.push({
        call: { line: line.number - 1, col: name.from - line.from },
        method: { from: method.from, to: declared.to },
        statement: statementOf(call),
      });
    },
  });
  return out;
}

/** Whether a definition of the call is in the declaration of its enclosing method. */
function resolvesToMethod(state: EditorState, path: string, c: RecursiveCallCandidate, target: Location): boolean {
  const { line, col } = target.range.start;
  if (target.path !== path || line >= state.doc.lines) return false;
  const offset = state.doc.line(line + 1).from + col;
  return offset >= c.method.from && offset <= c.method.to;
}

class RecursionMarker extends GutterMarker {
  override eq(other: GutterMarker): boolean {
    return other instanceof RecursionMarker;
  }

  override toDOM(): Node {
    const el = document.createElement("span");
    el.className = styles.passiveMarker ?? "";
    el.dataset.recursiveCall = "";
    el.title = tx("Recursive call");
    el.setAttribute("role", "img");
    el.setAttribute("aria-label", el.title);
    el.innerHTML = gutterIconMarkup("gutter-recursive") ?? "";
    return el;
  }
}

/** Java source documents of the project, as the other language-server gutter icons. */
export function recursionGutter(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "java") return [];
  return lspMarkerGutter<Pos>(ctx, {
    request: async (request, doc, state) => {
      const candidates = recursiveCallCandidates(state);
      if (!candidates.length) return { status: "ok", data: [] };
      const answer = await commands.lspGotos(
        request,
        doc,
        "definition",
        candidates.map((c) => c.call),
      );
      if (answer.status === "error") return answer;
      const statements = new Set<number>();
      const calls = candidates.filter((c, i) => {
        if (statements.has(c.statement)) return false;
        const recursive = (answer.data[i] ?? []).some((t) => resolvesToMethod(state, ctx.path, c, t));
        if (recursive) statements.add(c.statement);
        return recursive;
      });
      return { status: "ok", data: calls.map((c) => c.call) };
    },
    group: "recursion",
    // Resolution follows the classpath.
    refreshKind: "inheritance",
    place: (doc, calls) =>
      calls
        .filter((p) => p.line < doc.lines)
        .map((p) => {
          const line = doc.line(p.line + 1);
          return { marker: p, pos: line.from + Math.min(p.col, line.length) };
        }),
    kind: () => "recursion",
    marker: () => new RecursionMarker(),
    order: 54,
  });
}
