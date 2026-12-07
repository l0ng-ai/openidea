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
 * nothing, except a click on an anchor of this page. Listening on the window, this runs after
 * every handler on the page, and leaves alone a click one of them already handled.
 */
export function installLinkClicks(target: Window = window): () => void {
  const onClick = (e: MouseEvent) => {
    const click = e.type === "click";
    if (e.defaultPrevented || e.button !== (click ? 0 : 1)) return;
    const link = (e.target as Element | null)?.closest?.("a[href]");
    if (!(link instanceof HTMLAnchorElement) || link.hasAttribute("download")) return;
    // A left click on a link for a new window opens it through the webview's new-window handler.
    if (click && !THIS_WINDOW_TARGETS.has(link.target.toLowerCase())) return;
    const url = new URL(link.href, location.href);
    if (url.protocol === location.protocol && url.host === location.host) {
      const anchor = url.hash !== "" && url.pathname === location.pathname && url.search === location.search;
      if (!(click && anchor)) e.preventDefault();
      return;
    }
    e.preventDefault();
    void openExternalUrl(url.href);
  };
  target.addEventListener("click", onClick);
  target.addEventListener("auxclick", onClick);
  return () => {
    target.removeEventListener("click", onClick);
    target.removeEventListener("auxclick", onClick);
  };
}
