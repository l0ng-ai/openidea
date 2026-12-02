/**
 * A bounded slice of the editor's existing Lezer tree for a plugin. The host
 * does not parse. Node names belong to the parser that produced the tree.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
import type { SyntaxNode } from "@lezer/common";
import { offsetsToRange } from "@/editor/lsp/positions";
import type { SyntaxNodeSnapshot } from "@/bindings";

export const MAX_SYNTAX_NODES = 8192;
export const MAX_SYNTAX_RANGES = 32;

export interface SyntaxSpan {
  from: number;
  to: number;
}

export type { SyntaxNodeSnapshot };

function overlaps(from: number, to: number, spans: readonly SyntaxSpan[]): boolean {
  return spans.some((span) => from < span.to && to > span.from);
}

/** Nodes that overlap `spans`, plus their ancestors, capped at `limit`. */
export function syntaxSnapshot(
  state: EditorState,
  spans: readonly SyntaxSpan[],
  limit = MAX_SYNTAX_NODES,
): SyntaxNodeSnapshot[] {
  const wanted = spans
    .filter((span) => span.from < span.to && span.to > 0 && span.from < state.doc.length)
    .slice(0, MAX_SYNTAX_RANGES);
  if (!wanted.length || limit <= 0) return [];
  const seen = new Set<SyntaxNode>();
  const order: SyntaxNode[] = [];
  const stop = new Error("syntax snapshot limit");
  const take = (span: SyntaxSpan) => {
    syntaxTree(state).iterate({
      from: Math.max(0, span.from),
      to: Math.min(state.doc.length, span.to),
      enter(ref) {
        if (!overlaps(ref.from, ref.to, wanted)) return;
        let node: SyntaxNode | null = ref.node;
        while (node && !seen.has(node)) {
          seen.add(node);
          order.push(node);
          node = node.parent;
          if (order.length >= limit) throw stop;
        }
      },
    });
  };
  try {
    for (const span of wanted) take(span);
  } catch (err) {
    if (err !== stop) throw err;
  }
  order.sort(
    (a, b) => a.from - b.from || a.to - b.to || (a.type.name < b.type.name ? -1 : a.type.name > b.type.name ? 1 : 0),
  );
  const index = new Map(order.map((node, i) => [node, i]));
  return order.map((node) => ({
    name: node.type.name,
    range: offsetsToRange(state.doc, node.from, node.to),
    parent: node.parent != null && index.has(node.parent) ? index.get(node.parent)! : null,
  }));
}
