/**
 * Recursive call gutter icons on Java documents, as IDEA's `RecursiveCallLineMarkerProvider`: a call
 * of the enclosing method's name, unqualified or qualified with `this` or a class, outside lambdas
 * and nested class bodies, that the server resolves to that method (so a call of another overload
 * gets none). The syntax tree finds the calls on the lines in view; one batched definition request
 * confirms them and tells a class qualifier from a variable. One icon per statement, and no click
 * action, as in IDEA.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import { GutterMarker } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import type { EditorDocContext } from "@/editor/api";
import { withDocument } from "@/editor/lsp/files";
import { lspRequest } from "@/editor/lsp/lsp";
import { offsetToPos, posToOffset } from "@/editor/lsp/positions";
import { CLASS_BODIES } from "@/editor/lsp/semantic/java/reassigned";
import { commands, type Location, type OutlineItem, type Pos, type SymbolKind } from "@/platform/ipc";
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
  /** A name qualifying the call (`A.f()`), which has to name a class. */
  qualifier: Pos | null;
}

const TYPE_DECLARATIONS = new Set([
  "ClassDeclaration",
  "InterfaceDeclaration",
  "EnumDeclaration",
  "RecordDeclaration",
  "AnnotationTypeDeclaration",
]);
const TYPE_KINDS = new Set<SymbolKind>(["class", "interface", "enum", "struct"]);

/**
 * The call's qualifier: `null` for none or `this` (`A.this` too), the name to resolve for
 * `A.f()` / `a.b.f()`, `false` for any other (`super`, a call's result).
 */
function qualifierOf(call: SyntaxNode): SyntaxNode | null | false {
  const first = call.firstChild;
  if (!first || first.name === "MethodName" || first.name === "this") return null;
  if (call.getChild("super")) return false;
  if (first.name === "Identifier") return first;
  if (first.name !== "FieldAccess") return false;
  const last = first.lastChild;
  return last?.name === "this" ? null : last?.name === "Identifier" ? last : false;
}

/** The method a call is directly in; null inside a lambda or a nested type's body, as in IDEA. */
function enclosingMethod(call: SyntaxNode): SyntaxNode | null {
  for (let n = call.parent; n; n = n.parent) {
    if (n.name === "MethodDeclaration") return n;
    if (
      CLASS_BODIES.has(n.name) ||
      n.name === "LambdaExpression" ||
      n.name === "ConstructorDeclaration" ||
      n.name === "CompactConstructorDeclaration"
    )
      return null;
  }
  return null;
}

function statementOf(call: SyntaxNode): number {
  for (let n = call.parent; n && n.name !== "MethodDeclaration"; n = n.parent)
    if (n.type.is("Statement")) return n.from;
  return call.from;
}

/** Calls between `from` and `to` that may be recursive, in document order. */
export function recursiveCallCandidates(state: EditorState, from = 0, to = state.doc.length): RecursiveCallCandidate[] {
  const text = (n: SyntaxNode) => state.sliceDoc(n.from, n.to);
  const out: RecursiveCallCandidate[] = [];
  syntaxTree(state).iterate({
    from,
    to,
    enter: (ref) => {
      if (ref.name !== "MethodInvocation") return;
      const call = ref.node;
      const name = call.getChild("MethodName");
      const method = name && enclosingMethod(call);
      const declared = method?.getChild("Definition");
      const qualifier = qualifierOf(call);
      if (!name || !method || !declared || qualifier === false || text(declared) !== text(name)) return;
      out.push({
        call: offsetToPos(state.doc, name.from),
        method: { from: method.from, to: declared.to },
        statement: statementOf(call),
        qualifier: qualifier && offsetToPos(state.doc, qualifier.from),
      });
    },
  });
  return out;
}

/** Whether a definition of the call is in the declaration of its enclosing method. */
function resolvesToMethod(state: EditorState, path: string, c: RecursiveCallCandidate, target: Location): boolean {
  const offset = posToOffset(state.doc, target.range.start);
  return target.path === path && offset >= c.method.from && offset <= c.method.to;
}

/** Whether a definition of this document is a type's declaration (up to its name), not a variable's. */
function declaresType(state: EditorState, target: Location): boolean {
  const offset = posToOffset(state.doc, target.range.start);
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(offset, 1); n; n = n.parent)
    if (TYPE_DECLARATIONS.has(n.name)) return offset <= (n.getChild("Definition")?.to ?? -1);
  return false;
}

/** Whether a definition in another file is a type, by that file's outline. */
async function outlinedType(target: Location): Promise<boolean> {
  const { line, col } = target.range.start;
  const at = (p: Pos) => p.line === line && p.col === col;
  const find = (items: readonly OutlineItem[]): boolean =>
    items.some(
      (it) => ((at(it.selection_range.start) || at(it.range.start)) && TYPE_KINDS.has(it.kind)) || find(it.children),
    );
  try {
    return find(await withDocument(target.path, (doc) => lspRequest(() => commands.docOutline(doc))));
  } catch {
    return false;
  }
}

async function namesType(state: EditorState, path: string, targets: readonly Location[]): Promise<boolean> {
  for (const t of targets) {
    // oxlint-disable-next-line no-await-in-loop -- a qualifier has one definition; the loop rarely runs twice
    if (t.path === path ? declaresType(state, t) : await outlinedType(t)) return true;
  }
  return false;
}

interface Checked {
  candidate: RecursiveCallCandidate;
  recursive: boolean;
}

const key = (p: Pos) => `${p.line}:${p.col}`;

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
    request: async (request, doc, { view, memo }) => {
      const state = view.state;
      // The calls on the lines in view are asked once per text and server state.
      const checked = memo as Map<string, Checked>;
      const fresh = recursiveCallCandidates(state, view.viewport.from, view.viewport.to).filter(
        (c) => !checked.has(key(c.call)),
      );
      if (fresh.length) {
        const qualified = fresh.filter((c) => c.qualifier);
        const answer = await commands.lspGotos(request, doc, "definition", [
          ...fresh.map((c) => c.call),
          ...qualified.map((c) => c.qualifier!),
        ]);
        if (answer.status === "error") return answer;
        const results = await Promise.all(
          fresh.map(async (c, i) => {
            if (!(answer.data[i] ?? []).some((t) => resolvesToMethod(state, ctx.path, c, t))) return false;
            const q = qualified.indexOf(c);
            return q < 0 || namesType(state, ctx.path, answer.data[fresh.length + q] ?? []);
          }),
        );
        fresh.forEach((candidate, i) => checked.set(key(candidate.call), { candidate, recursive: results[i]! }));
      }
      const statements = new Set<number>();
      const calls: Pos[] = [];
      for (const { candidate, recursive } of [...checked.values()].sort(
        (a, b) => a.candidate.call.line - b.candidate.call.line || a.candidate.call.col - b.candidate.call.col,
      )) {
        if (!recursive || statements.has(candidate.statement)) continue;
        statements.add(candidate.statement);
        calls.push(candidate.call);
      }
      return { status: "ok", data: calls };
    },
    group: "recursion",
    // Resolution follows the classpath.
    refreshKind: "inheritance",
    // The lines in view move, and the parser reaches lines it had not parsed yet.
    refreshOn: (u) => u.viewportChanged || syntaxTree(u.state) !== syntaxTree(u.startState),
    place: (doc, calls) => calls.map((p) => ({ marker: p, pos: posToOffset(doc, p) })),
    kind: () => "recursion",
    marker: () => new RecursionMarker(),
    order: 54,
  });
}
