/**
 * Lambda gutter icons on Java documents, as IDEA's Lambda line marker (off by default): an icon on
 * the line of a lambda whose functional interface method the server names, which a click opens.
 * The syntax tree finds the arrows on the lines in view; one batched definition request at the
 * arrows asks for the methods. A lambda the server does not resolve gets no icon. A click asks
 * again, at the arrows then on its line, so it never navigates with an answer the text outdated.
 */
import { syntaxTree } from "@codemirror/language";
import type { SyntaxNode } from "@lezer/common";
import type { EditorState, Extension } from "@codemirror/state";
import { GutterMarker, type EditorView } from "@codemirror/view";
import type { EditorDocContext } from "@/editor/api";
import { featureBackoff } from "@/editor/lsp/availability";
import { readManyFileLines } from "@/editor/lsp/files";
import { lspRequest } from "@/editor/lsp/lsp";
import { dedupeLocations, startGesture } from "@/editor/lsp/navigation";
import { offsetToPos, posToOffset } from "@/editor/lsp/positions";
import { commands, isCancelled, nextRequestId, type Location, type Pos } from "@/platform/ipc";
import { tx } from "@/platform/i18n";
import { gutterIconMarkup } from "@/ui";
import { openTargets } from "./implementationGutter";
import { enclosingTypeName, nameList } from "./lineMarkers";
import { lspMarkerGutter, type PlacedMarker } from "./lspMarkerGutter";
import { watchOtherFiles } from "./recursionGutter";
import styles from "./LineMarkers.module.css";

const COMMENTS = new Set(["LineComment", "BlockComment"]);
/** Where a lambda stands in valid Java, as the parser builds it. */
const LAMBDA_PLACES = new Set([
  "CastExpression",
  "VariableDeclarator",
  "AssignmentExpression",
  "ArgumentList",
  "ReturnStatement",
  "ArrayInitializer",
]);
/** Expressions a lambda can sit in on the way to such a place. */
const LAMBDA_THROUGH = new Set(["ParenthesizedExpression", "TernaryExpression", "LambdaExpression"]);

const hasErrorChild = (node: SyntaxNode) => {
  for (let c = node.firstChild; c; c = c.nextSibling) if (c.type.isError) return true;
  return false;
};

/**
 * Whether the parser's `lambda` stands where Java allows one. The parser has no switch
 * expressions: its error recovery reads a switch rule's `case A -> …` as a lambda in a case
 * label, a bare expression statement or an argument list beside error nodes. Those are skipped,
 * and with them the lambdas such a rule returns.
 */
function inLambdaPlace(lambda: SyntaxNode): boolean {
  for (let n = lambda.parent; n; n = n.parent) {
    if (hasErrorChild(n)) return false;
    if (LAMBDA_PLACES.has(n.name)) return true;
    if (!LAMBDA_THROUGH.has(n.name)) return false;
  }
  return false;
}

/**
 * Where the server is asked about each lambda whose arrow is between `from` and `to`: one UTF-16
 * unit into its `->`, so `x->x` does not ask about the parameter that ends where the arrow starts.
 */
export function lambdaArrows(state: EditorState, from = 0, to = state.doc.length): Pos[] {
  const out: Pos[] = [];
  syntaxTree(state).iterate({
    from,
    to,
    enter: (ref) => {
      if (ref.name !== "LambdaExpression") return;
      const params = ref.node.firstChild;
      let body = params?.nextSibling;
      while (body && COMMENTS.has(body.name)) body = body.nextSibling;
      if (!params || !body || !inLambdaPlace(ref.node)) return;
      // The arrow is the one token between the parameters and the body, comments aside.
      let gap = state.sliceDoc(params.to, body.from);
      for (let c = params.nextSibling; c && c.from < body.from; c = c.nextSibling)
        gap = gap.slice(0, c.from - params.to) + " ".repeat(c.to - c.from) + gap.slice(c.to - params.to);
      const arrow = params.to + gap.indexOf("->") + 1;
      if (arrow > params.to && arrow > from && arrow <= to) out.push(offsetToPos(state.doc, arrow));
    },
  });
  return out;
}

interface Lambda {
  arrow: Pos;
}

/** The server's answer for one arrow: the names of the types declaring its methods, for the tooltip. */
interface Answer {
  owners: string[];
}

class LambdaMarker extends GutterMarker {
  readonly tooltip: string;

  constructor(
    /** The line's arrows, as document offsets. */
    readonly arrows: readonly number[],
    owners: readonly string[],
    private readonly view: EditorView,
    private readonly doc: number,
  ) {
    super();
    this.tooltip = tx`Implements method in ${nameList(owners)}`;
  }

  // The DOM's click handler reads the arrows: other arrows need a new button.
  override eq(other: GutterMarker): boolean {
    return (
      other instanceof LambdaMarker &&
      other.tooltip === this.tooltip &&
      other.arrows.length === this.arrows.length &&
      other.arrows.every((a, i) => a === this.arrows[i])
    );
  }

  override toDOM(): Node {
    const button = document.createElement("button");
    button.type = "button";
    button.className = styles.stubMarker ?? "";
    button.dataset.lambda = "";
    button.title = this.tooltip;
    button.setAttribute("aria-label", this.tooltip);
    button.innerHTML = gutterIconMarkup("gutter-lambda") ?? "";
    // Keep the caret where it was; the click navigates, so the icon also works from the keyboard.
    button.addEventListener("mousedown", (event) => {
      event.preventDefault();
      event.stopPropagation();
    });
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      const rect = button.getBoundingClientRect();
      void openLambdaTargets(this.view, this.doc, this.arrows, { x: rect.left, y: rect.bottom + 2 });
    });
    return button;
  }
}

/**
 * A click asks for the methods again, at the lambda arrows now on the icon's line: the icons'
 * answers may predate a change in another file. A later go-to gesture, an edit or a closed
 * editor drops it, even when the chooser is still loading.
 */
async function openLambdaTargets(
  view: EditorView,
  doc: number,
  offsets: readonly number[],
  anchor: { x: number; y: number },
) {
  const superseded = startGesture(view);
  const { state } = view;
  const arrows = [...new Set(offsets.map((o) => state.doc.lineAt(o).number))].flatMap((n) => {
    const line = state.doc.line(n);
    return lambdaArrows(state, line.from, line.to);
  });
  if (!arrows.length) return;
  const request = nextRequestId();
  let answer: Location[][];
  try {
    answer = await lspRequest(
      () => commands.lspGotos(request, doc, "definition", arrows),
      () => !superseded(),
    );
  } catch (e) {
    if (!isCancelled(e)) console.debug("[lambdaGutter]", e);
    return;
  }
  const targets = dedupeLocations(answer.flat());
  if (!targets.length || superseded()) return;
  const title = tx`Choose Super Method of ${"lambda"} (${targets.length} found)`;
  await openTargets(targets, anchor, title, "lambda", { targetKind: "superMethod", isCurrent: () => !superseded() });
}

const key = (p: Pos) => `${p.line}:${p.col}`;

/** Definition positions asked per request. */
const BATCH_POSITIONS = 60;
const backoff = featureBackoff();

/** Java source documents of the project, as the other language-server gutter icons. */
export function lambdaGutter(ctx: EditorDocContext): Extension {
  if (ctx.doc < 0 || ctx.language !== "java") return [];
  return lspMarkerGutter<Lambda & Answer, Answer>(ctx, {
    request: async (request, doc, { view, memo: answers, wanted }) => {
      // A tab switched away from while its edits synced asks once it is shown again.
      if (!wanted()) return { status: "ok", data: [] };
      const seen = new Set<string>();
      const visible: Pos[] = [];
      for (const { from, to } of view.visibleRanges)
        for (const arrow of lambdaArrows(view.state, from, to)) {
          if (seen.has(key(arrow))) continue;
          seen.add(key(arrow));
          visible.push(arrow);
        }
      const fresh = visible.filter((a) => !answers.has(key(a)));
      for (let i = 0; i < fresh.length; i += BATCH_POSITIONS) {
        const batch = fresh.slice(i, i + BATCH_POSITIONS);
        // One request after the other: the pass shares one request id.
        // oxlint-disable-next-line no-await-in-loop -- batches are ordered; each checks it is still wanted
        const answer = await commands.lspGotos(request, doc, "definition", batch);
        if (answer.status === "error") return answer;
        if (!wanted()) return { status: "ok", data: [] };
        const methods = batch.map((_, j) => dedupeLocations(answer.data[j] ?? []));
        // oxlint-disable-next-line no-await-in-loop -- see above
        const files = await readManyFileLines([...new Set(methods.flat().map((m) => m.path))]).catch(
          () => new Map<string, string[] | null>(),
        );
        if (!wanted()) return { status: "ok", data: [] };
        // The server answers no definition for a position whose request failed: unknown, asked again.
        batch.forEach((arrow, j) => {
          if (methods[j]!.length)
            answers.set(key(arrow), { owners: methods[j]!.map((m) => enclosingTypeName(files.get(m.path), m)) });
        });
      }
      return {
        status: "ok",
        data: visible.flatMap((arrow) => {
          const a = answers.get(key(arrow));
          return a ? [{ arrow, ...a }] : [];
        }),
      };
    },
    group: "lambda",
    // Resolution follows the classpath.
    refreshKind: "inheritance",
    // The lines shown move, and the parser reaches lines it had not parsed yet.
    refreshOn: (u) => u.viewportChanged || syntaxTree(u.state) !== syntaxTree(u.startState),
    // Another file changing can change the interface a lambda implements.
    watch: watchOtherFiles(ctx),
    backoff,
    place: (doc, lambdas): PlacedMarker<Lambda & Answer>[] =>
      lambdas.map((l) => ({ marker: l, pos: posToOffset(doc, l.arrow) })),
    kind: () => "lambda",
    marker: (placed, view) =>
      new LambdaMarker(
        placed.map((p) => p.pos),
        [...new Set(placed.flatMap((p) => p.marker.owners))],
        view,
        ctx.doc,
      ),
    order: 55,
  });
}
