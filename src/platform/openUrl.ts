import { isTauri } from "./ipc";
import { isWebMode } from "./webBridge";

const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

/** Plugins and rendered content reach this with arbitrary strings: never hand `file:` or app-launching schemes to the OS. */
export function isOpenable(url: string): boolean {
  if (url !== url.trim()) return false;
  try {
    return OPENABLE_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** Opens a web or `mailto:` URL with the system handler (the default browser); other schemes are ignored. */
export async function openExternalUrl(url: string): Promise<void> {
  if (!isOpenable(url)) return;
  if (!isTauri() || isWebMode()) {
    window.open(url, "_blank", "noopener");
    return;
  }
  const { openUrl } = await import("@tauri-apps/plugin-opener");
  await openUrl(url);
}

/** Link targets that load in this window: in the top-level page, `_parent` and `_top` are this window too. */
const THIS_WINDOW_TARGETS = new Set(["", "_self", "_parent", "_top"]);

/**
 * A link no handler took would navigate this window away from the IDE on a click, and open a
 * new webview window on a middle click (`auxclick`), leaving no way back to the workbench. A web
 * or `mailto:` link opens in the default browser instead; a link into the app itself does
 * nothing, except a click on an anchor of this page or a browser-managed download.
 */
export function installLinkClicks(target: Window = window): () => void {
  const pending = new WeakMap<MouseEvent, () => void>();
  const onBubble = (e: MouseEvent) => pending.get(e)?.();
  const onCapture = (e: MouseEvent) => {
    const click = e.type === "click";
    if (e.defaultPrevented || e.button !== (click ? 0 : 1)) return;
    const path = e.composedPath();
    const link = path.find((node) => node instanceof HTMLAnchorElement && node.hasAttribute("href"));
    if (!(link instanceof HTMLAnchorElement)) return;

    // Run after existing listeners on the last node reached, including a node that
    // stops propagation. This lets handlers cancel the link's default action first.
    // A Window capture listener outside the workbench can still bypass this fallback
    // with stopPropagation or stopImmediatePropagation.
    const listeners = new AbortController();
    const cleanup = () => {
      pending.delete(e);
      listeners.abort();
    };
    // Also remove the listeners if an immediate stop kept them from running.
    const timer = setTimeout(cleanup, 0);
    const finish = () => {
      clearTimeout(timer);
      cleanup();
      if (e.defaultPrevented || !link.hasAttribute("href")) return;

      // A primary click for a new window uses the webview's new-window handler.
      if (click && !THIS_WINDOW_TARGETS.has(link.target.toLowerCase())) return;
      const { location } = target;
      const url = new URL(link.href, location.href);
      const sameOrigin = url.protocol === location.protocol && url.host === location.host;
      // Browsers can ignore `download` on cross-origin links and navigate instead.
      if (link.hasAttribute("download") && (sameOrigin || url.protocol === "blob:" || url.protocol === "data:")) {
        return;
      }
      if (sameOrigin) {
        const anchor = url.hash !== "" && url.pathname === location.pathname && url.search === location.search;
        if (!(click && anchor)) e.preventDefault();
        return;
      }
      e.preventDefault();
      void openExternalUrl(url.href);
    };
    const onStopped = (event: Event) => {
      if (event === e && e.cancelBubble) finish();
    };
    pending.set(e, finish);
    for (const node of path.slice(0, -1)) {
      node.addEventListener(e.type, onStopped, { signal: listeners.signal });
      node.addEventListener(e.type, onStopped, { capture: true, signal: listeners.signal });
    }
  };
  target.addEventListener("click", onCapture, true);
  target.addEventListener("auxclick", onCapture, true);
  target.addEventListener("click", onBubble);
  target.addEventListener("auxclick", onBubble);
  return () => {
    target.removeEventListener("click", onCapture, true);
    target.removeEventListener("auxclick", onCapture, true);
    target.removeEventListener("click", onBubble);
    target.removeEventListener("auxclick", onBubble);
  };
}
