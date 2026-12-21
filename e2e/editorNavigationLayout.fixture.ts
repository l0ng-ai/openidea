// Helpers for editorNavigationLayout.spec.ts, loaded by the page through Vite so they use the
// app's own CodeMirror (a second copy's extensions would be ignored).
import { StateEffect, StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, hoverTooltip, type DecorationSet } from "@codemirror/view";

/** A hover popup on every word, as quick documentation is. */
export function addHover(view: EditorView) {
  const popup = hoverTooltip(
    (_v, pos) => ({
      pos,
      create: () => {
        const dom = document.createElement("div");
        dom.className = "test-quick-doc";
        dom.textContent = "Orders / int compute(int)";
        return { dom };
      },
    }),
    { hoverTime: 10 },
  );
  view.dispatch({ effects: StateEffect.appendConfig.of(popup) });
}

class Usages extends WidgetType {
  toDOM() {
    const dom = document.createElement("div");
    dom.textContent = "3 usages";
    dom.style.height = "40px";
    return dom;
  }
}

/** Code vision ("N usages") arriving late: a 40px block widget above each of `lines` (1-based). */
export function addBlockWidgets(view: EditorView, lines: number[]) {
  const widgets = Decoration.set(
    lines.map((n) =>
      Decoration.widget({ widget: new Usages(), block: true, side: -1 }).range(view.state.doc.line(n).from),
    ),
  );
  const field = StateField.define<DecorationSet>({
    create: () => widgets,
    update: (value) => value,
    provide: (f) => EditorView.decorations.from(f),
  });
  view.dispatch({ effects: StateEffect.appendConfig.of(field) });
}

/**
 * A diff in a tool window (the Commit window's preview), with a switch for the tool window being
 * shown: hidden, it stays mounted, as ToolWindows keeps it.
 */
export async function mountToolWindowDiff(data: unknown): Promise<(shown: boolean) => void> {
  const [{ createElement }, { createRoot }, { DiffEditor }, { diffInput }, { ToolWindowShownProvider }] =
    await Promise.all([
      import("react"),
      import("react-dom/client"),
      import("../src/features/vcs/DiffEditor"),
      import("../src/features/vcs/diffInput"),
      import("../src/workbench/contributions"),
    ]);
  const host = document.createElement("div");
  host.id = "tool-window-diff";
  host.style.cssText = "position:fixed;left:0;right:0;bottom:0;height:320px;display:flex;background:var(--bg-island)";
  document.body.appendChild(host);
  const root = createRoot(host);
  const render = (shown: boolean) => {
    host.style.visibility = shown ? "visible" : "hidden";
    root.render(
      createElement(
        ToolWindowShownProvider,
        { value: shown },
        createElement(DiffEditor, { input: diffInput(data as never) }),
      ),
    );
  };
  render(true);
  return render;
}
