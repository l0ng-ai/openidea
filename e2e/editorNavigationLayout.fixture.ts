// Helpers for editorNavigationLayout.spec.ts, loaded by the page through Vite so they use the
// app's own CodeMirror (a second copy's extensions would be ignored).
import { StateEffect } from "@codemirror/state";
import { EditorView, hoverTooltip } from "@codemirror/view";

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
