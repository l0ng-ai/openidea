/**
 * Transient editor hints (IDEA's balloon at the caret): "No language server
 * available", "Cannot find declaration to go to", error messages on F2…
 * Dismissed by the next edit / caret move, Escape, or after a timeout.
 */
import { StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, keymap, showTooltip, type Rect, type Tooltip } from "@codemirror/view";
import { Prec } from "@codemirror/state";
import { txTemplate } from "@/platform/i18n";
import { spinnerNode } from "@/ui/iconNode";

interface Hint {
  pos: number;
  /** Text, or DOM built when shown (with `destroy` when it holds e.g. a React root). */
  content:
    | string
    | (() =>
        | HTMLElement
        | { dom: HTMLElement; destroy?: () => void; resize?: boolean; positioned?: (space: Rect) => void });
  tone: "info" | "error" | "warning";
  /** Progress of a request still running (`data-pending` on the hint). */
  pending?: boolean;
  /** `data-*` attributes saying what the hint answers, for tests and tools. */
  data?: Record<string, string>;
}

const setHint = StateEffect.define<Hint | null>();

export const hintField = StateField.define<Hint | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setHint)) return e.value;
    if (value && (tr.docChanged || tr.selection)) return null;
    return value;
  },
  provide: (f) =>
    showTooltip.from(f, (h): Tooltip | null =>
      h
        ? {
            pos: h.pos,
            above: true,
            strictSide: false,
            create: (view) => {
              const dom = document.createElement("div");
              dom.className = `cm-lsp-hint cm-lsp-hint-${h.tone}`;
              // Clicked or focused (a value tree expanded in it): the user works in the hint, so
              // it stays until an edit, a caret move or Escape.
              const keep = () => clearTimeout(timers.get(view));
              dom.addEventListener("pointerdown", keep);
              dom.addEventListener("focusin", keep);
              dom.setAttribute("role", "status");
              if (h.pending) dom.dataset.pending = "true";
              Object.assign(dom.dataset, h.data);
              if (typeof h.content === "string") {
                dom.textContent = txTemplate(h.content);
                if (h.pending) dom.prepend(spinnerNode(12, "cm-lsp-hint-spinner"));
                return { dom };
              }
              const built = h.content();
              if (built instanceof HTMLElement) {
                dom.appendChild(built);
                return { dom };
              }
              dom.appendChild(built.dom);
              return {
                dom,
                destroy: built.destroy,
                get resize() {
                  return built.resize;
                },
                positioned: built.positioned,
              };
            },
          }
        : null,
    ),
});

const timers = new WeakMap<EditorView, ReturnType<typeof setTimeout>>();

export function showHint(
  view: EditorView,
  content: Hint["content"],
  /** `timeout: null`: the hint stays until an edit, a caret move or Escape. */
  opts: { pos?: number; tone?: Hint["tone"]; timeout?: number | null; pending?: boolean; data?: Hint["data"] } = {},
) {
  const pos = opts.pos ?? view.state.selection.main.head;
  const effects: StateEffect<unknown>[] = [
    setHint.of({ pos, content, tone: opts.tone ?? "info", pending: opts.pending, data: opts.data }),
  ];
  if (!view.state.field(hintField, false)) effects.push(StateEffect.appendConfig.of(hintExtension()));
  view.dispatch({ effects });
  clearTimeout(timers.get(view));
  if (opts.timeout === null) return;
  timers.set(
    view,
    // Also while the view is hidden: it would show the hint again when its tab is shown.
    setTimeout(() => hideHint(view), opts.timeout ?? 4000),
  );
}

/**
 * How long a request runs before its pending hint shows: past the answers that come at once,
 * within the 100 ms a user waits for any sign that something is happening.
 */
export const PENDING_HINT_DELAY_MS = 50;

/** Show progress only for slow requests; the disposer removes only its own hint. */
export function showPendingHint(view: EditorView, content: string): () => void {
  const { doc, selection } = view.state;
  const previous = view.state.field(hintField, false);
  let shown: Hint | null = null;
  const timer = setTimeout(() => {
    if (
      !view.dom.isConnected ||
      view.state.doc !== doc ||
      !view.state.selection.eq(selection) ||
      view.state.field(hintField, false) !== previous
    )
      return;
    showHint(view, content, { timeout: 30_000, pending: true });
    shown = view.state.field(hintField);
  }, PENDING_HINT_DELAY_MS);
  return () => {
    clearTimeout(timer);
    // Also when the request ended by opening another tab, which hid this view.
    if (shown && view.state.field(hintField, false) === shown) {
      clearTimeout(timers.get(view));
      hideHint(view);
    }
  };
}

/** The hint `view` shows, to tell later whether it is still the same one. */
export function shownHint(view: EditorView): object | null {
  return view.state.field(hintField, false) ?? null;
}

export function hideHint(view: EditorView): boolean {
  if (!view.state.field(hintField, false)) return false;
  view.dispatch({ effects: setHint.of(null) });
  return true;
}

export function hintExtension(): Extension {
  return [hintField, Prec.high(keymap.of([{ key: "Escape", run: (view) => hideHint(view) }]))];
}
