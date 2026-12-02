/**
 * A bounded slice of the editor's existing Lezer tree for a plugin. The host
 * does not parse. Node names belong to the parser that produced the tree.
 */
import { syntaxTree } from "@codemirror/language";
import type { EditorState } from "@codemirror/state";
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
  const seen = new Map<string, number>();
  const nodes: { from: number; to: number; name: string; parent: number | null }[] = [];
  const stop = new Error("syntax snapshot limit");
  const take = (span: SyntaxSpan) => {
    const ancestors: number[] = [];
    syntaxTree(state).iterate({
      from: Math.max(0, span.from),
      to: Math.min(state.doc.length, span.to),
      enter(ref) {
        const { from, to, name, type } = ref;
        if (!overlaps(from, to, wanted)) return false;
        const parent = ancestors.at(-1) ?? null;
        const key = `${parent}/${type.id}/${from}/${to}/${name}`;
        let index = seen.get(key);
        if (index === undefined) {
          index = nodes.length;
          seen.set(key, index);
          nodes.push({ from, to, name, parent });
          if (nodes.length >= limit) throw stop;
        }
        ancestors.push(index);
      },
      leave() {
        ancestors.pop();
      },
    });
  };
  try {
    for (const span of wanted) take(span);
  } catch (err) {
    if (err !== stop) throw err;
  }
  const order = nodes
    .map((node, index) => ({ ...node, index }))
    .sort((a, b) => a.from - b.from || a.to - b.to || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const index = new Map(order.map((node, i) => [node.index, i]));
  return order.map(({ name, from, to, parent }) => ({
    name,
    range: offsetsToRange(state.doc, from, to),
    parent: parent === null ? null : index.get(parent)!,
  }));
}
