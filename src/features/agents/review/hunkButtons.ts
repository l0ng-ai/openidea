/** The row of buttons under a hunk. A widget: it is not part of the document. */
import { EditorView, WidgetType } from "@codemirror/view";
import { tx } from "@/platform/i18n";
import { isMacHost, shortcutLabel } from "@/platform/keymap";
import { tooltipAttrs } from "@/ui";
import { reviewActions } from "./context";

export class HunkButtons extends WidgetType {
  constructor(
    readonly hunk: number,
    /** An agent is at work: Undo waits for it. */
    readonly working: boolean,
  ) {
    super();
  }

  override eq(other: HunkButtons) {
    return other.hunk === this.hunk && other.working === this.working;
  }

  override get estimatedHeight() {
    return 24;
  }

  toDOM(view: EditorView) {
    const row = document.createElement("div");
    row.className = "cm-openidea-reviewActions";
    const actions = view.state.facet(reviewActions);
    row.append(
      button({
        label: tx("Undo"),
        title: tx("Undo Agent Change"),
        action: "agents.review.undoChange",
        blocked: this.working ? tx("An agent is working in this project: stop it to undo its changes") : null,
        run: () => actions?.undo(view, this.hunk),
      }),
      // Keep writes nothing: an agent at work is no reason to hold it.
      button({
        label: tx("Keep"),
        title: tx("Keep Agent Change"),
        action: "agents.review.keepChange",
        blocked: null,
        run: () => actions?.keep(view, this.hunk),
      }),
    );
    row.lastElementChild!.classList.add("cm-openidea-reviewKeep");
    return row;
  }
}

function button({
  label,
  title,
  action,
  blocked,
  run,
}: {
  label: string;
  title: string;
  action: string;
  /** Why it cannot run now. */
  blocked: string | null;
  run: () => void;
}): HTMLButtonElement {
  const el = document.createElement("button");
  el.type = "button";
  el.textContent = label;
  const shortcut = shortcutLabel(action);
  // Ctrl+Alt spellings are too long for the row: there the tooltip alone names them.
  if (shortcut && isMacHost()) {
    const key = document.createElement("kbd");
    key.textContent = shortcut;
    el.append(key);
  }
  const tip = blocked ? tooltipAttrs(blocked) : tooltipAttrs(title, shortcut);
  for (const [name, value] of Object.entries(tip)) el.setAttribute(name, value);
  // Not `disabled`, which would also keep the tooltip from saying why.
  if (blocked) el.setAttribute("aria-disabled", "true");
  // The caret stays where the user left it.
  el.addEventListener("mousedown", (e) => e.preventDefault());
  el.addEventListener("click", run);
  return el;
}
