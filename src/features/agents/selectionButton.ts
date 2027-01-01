/** The Send to Agent button after the end of the line where a selection ends. */
import type { Extension } from "@codemirror/state";
import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";
import { activeEditor, registerEditorContribution, type EditorDocContext } from "@/editor/api";
import { executeAction, getAction, isActionEnabled } from "@/platform/actions";
import { aiFeaturesEnabled } from "@/platform/aiPolicy";
import { editorPrefs } from "@/platform/editorSettings";
import { useFormFactor } from "@/platform/formFactor";
import { tx } from "@/platform/i18n";
import { shortcutLabel } from "@/platform/keymap";
import { isVirtualUri } from "@/platform/virtualDocs";
import { iconNode } from "@/ui/iconNode";
import styles from "./SelectionButton.module.css";

const ACTION = "agents.sendToAgent";
/** The selection must rest this long, so the button does not flicker while it is being extended. */
const SETTLE_MS = 300;
const GAP = 8;

/** Position whose line the button follows: the selection's moving end, on a line that is part of the selection. */
export function anchorPos({ doc, selection }: EditorView["state"]): number {
  const { head, from, to } = selection.main;
  return head === to && to > from && doc.lineAt(to).from === to ? to - 1 : head;
}

/** `right`, where the line's text ends, plus a gap, but never past the visible edge. */
export function buttonLeft(right: number, visible: { left: number; right: number }, width: number): number {
  return Math.max(visible.left, Math.min(right + GAP, visible.right - width - GAP));
}

class SelectionButton {
  private readonly dom = document.createElement("button");
  private timer: ReturnType<typeof setTimeout> | undefined;
  private shown = false;

  /** Scrolling sideways is no editor update, and it moves the line's end against the visible edge. */
  private readonly onScroll = () => {
    if (this.shown) this.place();
  };

  constructor(private readonly view: EditorView) {
    this.dom.type = "button";
    this.dom.className = `${styles.button} cm-agent-selection`;
    this.dom.hidden = true;
    // Reached from the keyboard through the action itself; Tab in the editor indents.
    this.dom.tabIndex = -1;
    this.dom.appendChild(iconNode("toolwindow-agents", 16));
    // Keeps the editor focused, with its selection.
    this.dom.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    this.dom.addEventListener("click", () => {
      this.hide();
      void executeAction(ACTION);
    });
    view.scrollDOM.appendChild(this.dom);
    view.scrollDOM.addEventListener("scroll", this.onScroll, { passive: true });
    this.schedule();
  }

  update(u: ViewUpdate) {
    if (u.docChanged || u.selectionSet || u.focusChanged) {
      this.hide();
      this.schedule();
    } else if (this.shown) this.place();
  }

  private schedule() {
    clearTimeout(this.timer);
    if (this.view.state.selection.main.empty) return;
    this.timer = setTimeout(() => this.show(), SETTLE_MS);
  }

  private wanted(): boolean {
    const action = getAction(ACTION);
    return (
      aiFeaturesEnabled() &&
      editorPrefs().appearance.agentSelectionButton &&
      useFormFactor.getState().formFactor !== "phone" &&
      this.view.hasFocus &&
      // The action sends the active editor's selection.
      activeEditor()?.view === this.view &&
      !!action &&
      isActionEnabled(action)
    );
  }

  private show() {
    if (!this.wanted()) return;
    const label = tx("Send to Agent");
    const keys = shortcutLabel(ACTION);
    this.dom.title = keys ? `${label} (${keys})` : label;
    this.dom.setAttribute("aria-label", label);
    this.shown = true;
    this.place();
  }

  private hide() {
    this.shown = false;
    this.dom.hidden = true;
  }

  private place() {
    this.view.requestMeasure({
      key: this,
      read: (view) => {
        const row = this.shown ? lineEnd(view, anchorPos(view.state)) : null;
        if (!row) return null;
        const scroller = view.scrollDOM.getBoundingClientRect();
        const gutters = view.scrollDOM.querySelector(".cm-gutters")?.getBoundingClientRect();
        const { scrollLeft, scrollTop, clientWidth } = view.scrollDOM;
        const visible = {
          left: gutters?.right ?? scroller.left,
          right: Math.min(scroller.left + clientWidth, ...overlayLefts(view, row)),
        };
        const left = buttonLeft(row.right, visible, WIDTH);
        return {
          overText: left < row.right,
          left: left - scroller.left + scrollLeft,
          top: (row.top + row.bottom - WIDTH) / 2 - scroller.top + scrollTop,
        };
      },
      write: (at) => {
        this.dom.hidden = !at || !this.shown;
        if (!at) return;
        this.dom.dataset.overText = String(at.overText);
        this.dom.style.left = `${at.left}px`;
        this.dom.style.top = `${at.top}px`;
      },
    });
  }

  destroy() {
    clearTimeout(this.timer);
    this.view.scrollDOM.removeEventListener("scroll", this.onScroll);
    this.dom.remove();
  }
}

/** Left edges of what floats over the text at `row`: the error stripe, and the inspection widget on the first rows. */
function overlayLefts(view: EditorView, row: { top: number; bottom: number }): number[] {
  return [...view.dom.querySelectorAll(":scope > .cm-openidea-overview, :scope > .cm-openidea-corner")]
    .map((el) => el.getBoundingClientRect())
    .filter((r) => r.width > 0 && r.top < row.bottom && r.bottom > row.top)
    .map((r) => r.left);
}

/** Width and height of the button (SelectionButton.module.css). */
const WIDTH = 20;

/**
 * The end of the last visual row of the line at `pos`, after anything drawn behind its text
 * (inline blame, problem messages, inlay hints); null while the line is not rendered.
 */
function lineEnd(view: EditorView, pos: number): { right: number; top: number; bottom: number } | null {
  if (pos < view.viewport.from || pos > view.viewport.to) return null;
  const { node } = view.domAtPos(pos);
  const line = (node instanceof Element ? node : node.parentElement)?.closest(".cm-line");
  if (!line) return null;
  const range = document.createRange();
  range.selectNodeContents(line);
  const rects = [...range.getClientRects()];
  const last = rects.at(-1);
  if (!last) return null;
  // Rects sharing the last one's row: an inline box and its text do not have to come in order.
  const right = Math.max(...rects.filter((r) => r.bottom > last.top && r.top < last.bottom).map((r) => r.right));
  return { right, top: last.top, bottom: last.bottom };
}

export function selectionButtonExtension({ path, virtual }: EditorDocContext): Extension {
  return virtual || isVirtualUri(path) ? [] : ViewPlugin.fromClass(SelectionButton);
}

export const registerSelectionButton = () =>
  registerEditorContribution({ id: "agents.selectionButton", extensions: selectionButtonExtension });
