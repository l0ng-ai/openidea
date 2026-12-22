import { isTauri } from "./ipc";
import { isWebMode } from "./webBridge";

const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);

export interface UrlHandler {
  id: string;
  hosts: readonly string[];
  pathPrefixes?: readonly string[];
  /** Optional guard evaluated before running `open` (for example a plugin's `when` clause). */
  accepts?: (url: URL) => boolean;
  /** Attempts to handle `url` inside the IDE; return `true` when handled, `false` to fall back. */
  open: (url: string) => boolean | Promise<boolean>;
}

export interface OpenExternalUrlOptions {
  /** Skip registered in-IDE URL handlers (used when a plugin explicitly requests opening in the browser). */
  bypassHandlers?: boolean;
}

interface RegisteredUrlHandler {
  handler: UrlHandler;
  order: number;
}

const urlHandlers = new Set<RegisteredUrlHandler>();
let nextHandlerOrder = 0;

/** Registers an in-IDE URL handler consulted before launching the system browser. */
export function registerUrlHandler(handler: UrlHandler): () => void {
  const entry: RegisteredUrlHandler = { handler, order: nextHandlerOrder++ };
  urlHandlers.add(entry);
  return () => {
    urlHandlers.delete(entry);
  };
}

/** Matches a normalized host pattern (`"slack.com"` or `"*.slack.com"`) against a URL hostname. */
export function matchUrlHandlerHost(pattern: string, hostname: string): number {
  const host = hostname.toLowerCase();
  const pat = pattern.toLowerCase();
  if (!pat || !host) return 0;
  if (pat === host) return 2000 + pat.length;
  if (pat.startsWith("*.")) {
    const suffix = pat.slice(1);
    if (suffix.length > 1 && host.endsWith(suffix) && host.length > suffix.length) {
      return 1000 + suffix.length;
    }
  }
  return 0;
}

function matchUrlHandlerPath(prefixes: readonly string[] | undefined, pathname: string): number {
  if (!prefixes || prefixes.length === 0) return 1;
  let best = 0;
  for (const prefix of prefixes) {
    if (prefix === "/") {
      best = Math.max(best, 1);
    } else if (prefix.endsWith("/")) {
      if (pathname.startsWith(prefix)) best = Math.max(best, 100 + prefix.length);
    } else if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
      best = Math.max(best, 100 + prefix.length);
    }
  }
  return best;
}

function matchingUrlHandlers(rawUrl: string): UrlHandler[] {
  if (urlHandlers.size === 0) return [];
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return [];
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return [];

  const matched: { handler: UrlHandler; hostScore: number; pathScore: number; order: number }[] = [];
  for (const { handler, order } of urlHandlers) {
    let hostScore = 0;
    for (const pattern of handler.hosts) {
      hostScore = Math.max(hostScore, matchUrlHandlerHost(pattern, parsed.hostname));
    }
    if (hostScore === 0) continue;
    const pathScore = matchUrlHandlerPath(handler.pathPrefixes, parsed.pathname);
    if (pathScore === 0) continue;
    if (handler.accepts && !handler.accepts(parsed)) continue;
    matched.push({ handler, hostScore, pathScore, order });
  }
  matched.sort((a, b) => b.hostScore - a.hostScore || b.pathScore - a.pathScore || a.order - b.order);
  return matched.map((m) => m.handler);
}

/** Plugins and rendered content reach this with arbitrary strings: never hand `file:` or app-launching schemes to the OS. */
export function isOpenable(url: string): boolean {
  if (url !== url.trim()) return false;
  try {
    return OPENABLE_PROTOCOLS.has(new URL(url).protocol);
  } catch {
    return false;
  }
}

async function runUrlHandlers(handlers: readonly UrlHandler[], url: string, index = 0): Promise<boolean> {
  if (index >= handlers.length) return false;
  try {
    if (await handlers[index]!.open(url)) return true;
  } catch {
    // Fall through to the next handler or the system browser.
  }
  return runUrlHandlers(handlers, url, index + 1);
}

/**
 * Opens a web or `mailto:` URL. Matching in-IDE URL handlers (such as enabled plugins) are given
 * first chance unless `bypassHandlers` is set; otherwise falls back to the system handler (browser).
 * Non-openable schemes are ignored.
 */
export async function openExternalUrl(url: string, options?: OpenExternalUrlOptions): Promise<void> {
  if (!isOpenable(url)) return;
  if (!options?.bypassHandlers) {
    const handlers = matchingUrlHandlers(url);
    if (handlers.length > 0 && (await runUrlHandlers(handlers, url))) return;
  }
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
