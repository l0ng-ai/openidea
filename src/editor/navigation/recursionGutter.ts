/**
 * Recursive call gutter icons on Java documents, as IDEA's `RecursiveCallLineMarkerProvider`: a call
 * of the enclosing method's name, unqualified or qualified with `this` or a class, outside lambdas
 * and nested class bodies, that the server resolves to that method (so a call of another overload
 * gets none). The syntax tree finds the calls on the lines in view; one batched definition request
 * confirms them and tells a class qualifier from a variable. One icon per statement, and no click
 * action, as in IDEA.
 */
import { foldedRanges, syntaxTree } from "@codemirror/language";
import type { EditorState, Extension } from "@codemirror/state";
import { GutterMarker, type EditorView } from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { onEditorEvent, type EditorDocContext } from "@/editor/api";
import { featureBackoff } from "@/editor/lsp/availability";
import { affectsMarkers, onlyWritten } from "@/editor/navigation/implementationGutter";
import { withDocument } from "@/editor/lsp/files";
import { lspRequest } from "@/editor/lsp/lsp";
import { comparePos, offsetToPos, posToOffset } from "@/editor/lsp/positions";
import { CLASS_BODIES } from "@/editor/lsp/semantic/java/reassigned";
import { commands, onIdeEvent, type Location, type OutlineItem, type Pos, type SymbolKind } from "@/platform/ipc";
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

/**
 * The method a call is directly in; null inside a lambda or a nested type, as in IDEA, where an
 * anonymous class holds its constructor arguments too.
 */
function enclosingMethod(call: SyntaxNode): SyntaxNode | null {
  for (let n = call.parent; n; n = n.parent) {
    if (n.name === "MethodDeclaration") return n;
    if (n.name === "ArgumentList" && n.parent?.name === "ObjectCreationExpression" && n.parent.getChild("ClassBody"))
      return null;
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

/**
 * Offset of the statement a call is in. As in IDEA's PSI, a `for` loop's initialization and update
 * are statements of their own; its condition belongs to the loop.
 */
function statementOf(call: SyntaxNode): number {
  for (let child = call, n = call.parent; n && n.name !== "MethodDeclaration"; child = n, n = n.parent) {
    if (n.type.is("Statement")) return n.from;
    if (n.name !== "ForSpec") continue;
    // A declaration as the initialization holds its own `;`.
    let semicolons = n.firstChild?.name === "LocalVariableDeclaration" ? 1 : 0;
    let last = n.from;
    for (let c = n.firstChild; c && c.from < child.from; c = c.nextSibling)
      if (c.name === ";") {
        semicolons++;
        last = c.from;
      }
    if (semicolons !== 1) return last;
  }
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

/**
 * Whether a definition of this document is a type's declaration (up to its name), not a variable's;
 * undefined where the parser has not reached yet.
 */
function declaresType(state: EditorState, target: Location): boolean | undefined {
  const offset = posToOffset(state.doc, target.range.start);
  if (offset >= syntaxTree(state).length) return undefined;
  for (let n: SyntaxNode | null = syntaxTree(state).resolveInner(offset, 1); n; n = n.parent)
    if (TYPE_DECLARATIONS.has(n.name)) return offset <= (n.getChild("Definition")?.to ?? -1);
  return false;
}

/** Outlines of other files, each asked once per pass; null when it could not be read. */
type Outlines = Map<string, Promise<OutlineItem[] | null>>;

/** Whether a definition in another file is a type, by that file's outline; undefined when unknown. */
async function outlinedType(target: Location, outlines: Outlines, wanted: () => boolean): Promise<boolean | undefined> {
  let outline = outlines.get(target.path);
  if (!outline) {
    outline = withDocument(target.path, (doc) => lspRequest(() => commands.docOutline(doc), wanted)).catch(() => null);
    outlines.set(target.path, outline);
  }
  const items = await outline;
  if (!items) return undefined;
  const { line, col } = target.range.start;
  const at = (p: Pos) => p.line === line && p.col === col;
  const find = (list: readonly OutlineItem[]): boolean =>
    list.some(
      (it) => ((at(it.selection_range.start) || at(it.range.start)) && TYPE_KINDS.has(it.kind)) || find(it.children),
    );
  return find(items);
}

/** Whether a qualifier's definitions name a type; undefined when an outline could not be read. */
async function namesType(
  state: EditorState,
  path: string,
  targets: readonly Location[],
  outlines: Outlines,
  wanted: () => boolean,
): Promise<boolean | undefined> {
  let unknown = false;
  for (const t of targets) {
    // Where the parser has not reached in this document, its outline answers as another file's does.
    // oxlint-disable-next-line no-await-in-loop -- a qualifier has one definition; the loop rarely runs twice
    const type = (t.path === path ? declaresType(state, t) : undefined) ?? (await outlinedType(t, outlines, wanted));
    if (type === false) return false;
    if (type === undefined) unknown = true;
  }
  return unknown ? undefined : true;
}

interface Checked {
  candidate: RecursiveCallCandidate;
  recursive: boolean;
}

const key = (p: Pos) => `${p.line}:${p.col}`;
const callKey = (c: RecursiveCallCandidate) => `${key(c.call)}:${c.qualifier ? key(c.qualifier) : ""}`;

/**
 * Whether the parser still reads the call as `c` says: it may not once it reaches further (an
 * anonymous class body after the arguments).
 */
function stillCandidate(state: EditorState, c: RecursiveCallCandidate): boolean {
  const at = posToOffset(state.doc, c.call);
  return recursiveCallCandidates(state, at, at).some(
    (n) => callKey(n) === callKey(c) && n.statement === c.statement && n.method.from === c.method.from,
  );
}

/** Keep a multiline statement's first known call above the viewport unless it was folded away. */
function hasEarlierCall(state: EditorState, c: RecursiveCallCandidate, checked: ReadonlyMap<string, Checked>): boolean {
  for (const { candidate, recursive } of checked.values()) {
    if (!recursive || comparePos(candidate.call, c.call) >= 0) continue;
    const at = posToOffset(state.doc, candidate.call);
    let folded = false;
    foldedRanges(state).between(at, at, (from, to) => {
      if (from < at && at < to) folded = true;
    });
    if (!folded && stillCandidate(state, candidate)) return true;
  }
  return false;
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

/**
 * The calls whose name is in the rendered lines outside folds. The rendered margin is included:
 * scrolling within it changes no viewport, so its calls are asked ahead.
 */
function visibleCandidates(view: EditorView): RecursiveCallCandidate[] {
  const seen = new Set<string>();
  const out: RecursiveCallCandidate[] = [];
  for (const { from, to } of view.visibleRanges)
    for (const c of recursiveCallCandidates(view.state, from, to)) {
      const offset = posToOffset(view.state.doc, c.call);
      if (offset < from || offset >= to || seen.has(key(c.call))) continue;
      seen.add(key(c.call));
      out.push(c);
    }
  return out;
}

/**
 * Calls `stale` when another file may change what this document's names resolve to: the events Code
 * Vision counts follow, this document's own edits refresh through the view.
 */
export const watchOtherFiles =
  (ctx: EditorDocContext) =>
  (stale: () => void, retry: () => void): (() => void) => {
    const offs = [
      onEditorEvent((e) => {
        if ((e.type === "docChanged" && e.doc !== ctx.doc) || e.type === "docClosed") stale();
      }),
      onIdeEvent("docPatched", (e) => {
        if (e.doc !== ctx.doc) stale();
      }),
      onIdeEvent("workspaceEditApplied", stale),
      onIdeEvent("fsChanged", (e) => {
        // A save of this file keeps its answers; a withdrawn one is missing from them.
        if (onlyWritten(e) === ctx.path) retry();
        else if (affectsMarkers([...e.created, ...e.modified, ...e.removed])) stale();
      }),
    ];
    return () => offs.forEach((off) => off());
  };

/** Definition positions asked per request: the calls and their qualifiers. */
const BATCH_POSITIONS = 60;
const backoff = featureBackoff();

/** Java source documents of the project, as the other language-server gutter icons. */
export function recursionGutter(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "java") return [];
  return lspMarkerGutter<Pos, Map<string, Checked>>(ctx, {
    request: async (request, doc, { view, memo, wanted }) => {
      const state = view.state;
      // A tab switched away from while its edits synced asks once it is shown again.
      if (!wanted()) return { status: "ok", data: [] };
      // Index by statement so scrolling never walks all previously visited methods.
      const statementCalls = (c: RecursiveCallCandidate) => {
        const id = `${c.method.from}:${c.method.to}:${c.statement}`;
        let calls = memo.get(id);
        if (!calls) memo.set(id, (calls = new Map()));
        return calls;
      };
      const visible = visibleCandidates(view);
      const fresh = visible.filter((c) => !statementCalls(c).has(callKey(c)));
      const outlines: Outlines = new Map();
      let next = 0;
      while (next < fresh.length) {
        const batch: RecursiveCallCandidate[] = [];
        let positions = 0;
        while (next < fresh.length && positions + (fresh[next]!.qualifier ? 2 : 1) <= BATCH_POSITIONS) {
          const c = fresh[next++]!;
          batch.push(c);
          positions += c.qualifier ? 2 : 1;
        }
        const qualifiers = new Map<RecursiveCallCandidate, number>();
        const asked = batch.map((c) => c.call);
        for (const c of batch) if (c.qualifier) qualifiers.set(c, asked.push(c.qualifier) - 1);
        // One request after the other: the pass shares one request id.
        // oxlint-disable-next-line no-await-in-loop -- batches are ordered; each checks it is still wanted
        const answer = await commands.lspGotos(request, doc, "definition", asked);
        if (answer.status === "error") return answer;
        if (!wanted()) return { status: "ok", data: [] };
        // oxlint-disable-next-line no-await-in-loop -- see above
        const results = await Promise.all(
          batch.map(async (c, i) => {
            // The server answers no definition for a position whose request failed: unknown, asked again.
            const call = answer.data[i] ?? [];
            if (!call.length) return undefined;
            // Ambiguous overloads can include this method without resolving to it.
            if (!call.every((t) => resolvesToMethod(state, ctx.path, c, t))) return false;
            const q = qualifiers.get(c);
            if (q === undefined) return true;
            const targets = answer.data[q] ?? [];
            return targets.length ? namesType(state, ctx.path, targets, outlines, wanted) : undefined;
          }),
        );
        if (!wanted()) return { status: "ok", data: [] };
        // An outline that could not be read leaves the call unknown: asked again on the next pass.
        batch.forEach((candidate, i) => {
          if (results[i] !== undefined)
            statementCalls(candidate).set(callKey(candidate), { candidate, recursive: results[i]! });
        });
      }
      const statements = new Set<number>();
      const calls: Pos[] = [];
      for (const c of visible) {
        if (statements.has(c.statement)) continue;
        const checked = statementCalls(c);
        if (!checked.get(callKey(c))?.recursive) continue;
        statements.add(c.statement);
        if (!hasEarlierCall(state, c, checked)) calls.push(c.call);
      }
      return { status: "ok", data: calls };
    },
    group: "recursion",
    // Resolution follows the classpath.
    refreshKind: "inheritance",
    // The lines shown move, and the parser reaches lines it had not parsed yet.
    refreshOn: (u) =>
      u.viewportChanged ||
      syntaxTree(u.state) !== syntaxTree(u.startState) ||
      foldedRanges(u.state) !== foldedRanges(u.startState),
    // Another file changing can declare an overload or a class a call resolves to.
    watch: watchOtherFiles(ctx),
    backoff,
    place: (doc, calls) => calls.map((p) => ({ marker: p, pos: posToOffset(doc, p) })),
    kind: () => "recursion",
    marker: () => new RecursionMarker(),
    order: 54,
  });
}
