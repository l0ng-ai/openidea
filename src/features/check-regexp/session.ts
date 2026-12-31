import { isolateHistory } from "@codemirror/commands";
import { EditorView, ViewPlugin } from "@codemirror/view";
import { create } from "zustand";
import { regExpLiteralAt, regExpLiteralText, type RegExpLiteral } from "./literal";

export interface Session {
  id: number;
  view: EditorView;
  /** The literal as it was when the popup opened. */
  literal: RegExpLiteral;
  /** Where the literal is on screen. */
  anchor: { getBoundingClientRect: () => DOMRect } | null;
}

let sequence = 0;
/** Where the edited expression goes: other edits may move the literal while the popup is open. Null once it's gone. */
let target: { from: number; to: number } | null = null;

/** `source` is the expression as edited in the popup. */
export const useCheckRegExp = create<{ session: Session | null; source: string }>(() => ({
  session: null,
  source: "",
}));

export function openCheckRegExp(view: EditorView) {
  const literal = regExpLiteralAt(view.state, view.state.selection.main.head);
  if (!literal) return;
  const start = view.coordsAtPos(literal.from, 1);
  const rect = start && new DOMRect(start.left, start.top, 0, start.bottom - start.top);
  target = { from: literal.from, to: literal.to };
  useCheckRegExp.setState({
    source: literal.source,
    session: {
      id: ++sequence,
      view,
      literal,
      anchor: rect && { getBoundingClientRect: () => rect },
    },
  });
}

/** Closes the popup and writes the edited expression to the literal as one undo step. */
export function closeCheckRegExp() {
  const { session, source } = useCheckRegExp.getState();
  if (!session) return;
  useCheckRegExp.setState({ session: null });
  const { view, literal } = session;
  if (!target || source === literal.source || view.state.readOnly) return;
  const insert = regExpLiteralText(source, literal.flags);
  if (insert === null) return;
  view.dispatch({
    changes: { ...target, insert },
    userEvent: "input.regexp",
    annotations: isolateHistory.of("full"),
  });
}

/** Follows the literal through edits made elsewhere, and closes the popup when it is changed or its editor goes away. */
export const literalTracker = ViewPlugin.define((view) => {
  const ownSession = () => {
    const { session } = useCheckRegExp.getState();
    return session?.view === view ? session : null;
  };
  // Not during the editor's update.
  const abandon = (id: number) => {
    target = null;
    queueMicrotask(() => {
      if (useCheckRegExp.getState().session?.id === id) closeCheckRegExp();
    });
  };
  return {
    update(update) {
      const session = update.docChanged && ownSession();
      if (!session || !target) return;
      target = { from: update.changes.mapPos(target.from, 1), to: update.changes.mapPos(target.to, -1) };
      const { source, flags } = session.literal;
      if (update.state.sliceDoc(target.from, target.to) !== `/${source}/${flags}`) abandon(session.id);
    },
    destroy() {
      const session = ownSession();
      if (session) abandon(session.id);
    },
  };
});
