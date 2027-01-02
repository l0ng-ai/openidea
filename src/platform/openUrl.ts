import { call, commands, isTauri, type OpenBrowserResult } from "./ipc";
import { logError } from "./errorLog";
import { guessOs } from "./osInfo";
import { isPhoneApp } from "./phoneApp";
import { isWebMode } from "./webBridge";
import { resolveBrowserTarget } from "./webBrowsers";

const OPENABLE_PROTOCOLS = new Set(["http:", "https:", "mailto:"]);
const isWebLink = (url: URL) => url.protocol === "http:" || url.protocol === "https:";

/** Maximum time URL handlers may take before OpenIDEA aborts them and opens the browser. */
export const URL_HANDLER_TIMEOUT_MS = 2000;

export interface UrlHandler {
  id: string;
  /** Only plugin handlers with a live permission check can be offered to the loopback API. */
  external?: { label: string; revalidate: (url: URL) => Promise<boolean> };
  hosts: readonly string[];
  pathPrefixes?: readonly string[];
  /** Optional guard evaluated before running `open` (for example capability grants and a plugin's `when` clause). */
  accepts?: (url: URL) => boolean;
  /**
   * Attempts to handle `url` inside the IDE; return `true` when handled, `false` to fall back.
   * `signal` aborts if the handler exceeds the click timeout so backend work can be cancelled.
   */
  open: (url: string, signal: AbortSignal) => boolean | Promise<boolean>;
}

export interface OpenExternalUrlOptions {
  /**
   * Allow registered in-IDE URL handlers (such as enabled plugins) to claim this link.
   * Defaults to `false` so sign-in, OAuth, DevTools, deployment, and system links go straight
   * to the browser; only user-clicked content links opt in.
   */
  allowHandlers?: boolean;
  /** Total time budget for matching URL handlers in milliseconds (defaults to `URL_HANDLER_TIMEOUT_MS`). */
  handlerTimeoutMs?: number;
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

export function matchingUrlHandlers(rawUrl: string): UrlHandler[] {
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

export async function runSingleUrlHandler(handler: UrlHandler, url: string, timeoutMs: number): Promise<boolean> {
  const ac = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race<boolean>([
      Promise.resolve().then(() => handler.open(url, ac.signal)),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => {
          ac.abort();
          resolve(false);
        }, timeoutMs);
      }),
    ]);
  } catch {
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runUrlHandlers(
  handlers: readonly UrlHandler[],
  url: string,
  deadlineMs: number,
  index = 0,
): Promise<boolean> {
  if (index >= handlers.length) return false;
  const remaining = deadlineMs - Date.now();
  if (remaining <= 0) return false;
  if (await runSingleUrlHandler(handlers[index]!, url, remaining)) return true;
  return runUrlHandlers(handlers, url, deadlineMs, index + 1);
}

export interface OpenConfiguredBrowserOptions extends OpenExternalUrlOptions {
  /**
   * Explicit browser id from a run configuration or action (e.g. `"chrome"`).
   * Omit or pass `"default"` / `null` to follow `Settings › Tools › Web Browsers and Preview`.
   */
  browser?: string | null;
}

/**
 * Opens a web URL in the explicit `options.browser` or the IDE's configured Default browser
 * (`Settings › Tools › Web Browsers and Preview`), falling back to the system default browser
 * when the chosen browser is missing or cannot be launched.
 */
export async function openConfiguredBrowser(
  url: string,
  options?: OpenConfiguredBrowserOptions,
): Promise<OpenBrowserResult | null> {
  if (!isOpenable(url)) return null;
  if (options?.allowHandlers) {
    const handlers = matchingUrlHandlers(url);
    const timeoutMs = Math.max(0, options.handlerTimeoutMs ?? URL_HANDLER_TIMEOUT_MS);
    if (handlers.length > 0 && timeoutMs > 0 && (await runUrlHandlers(handlers, url, Date.now() + timeoutMs))) {
      return null;
    }
  }
  if (!isTauri() || isWebMode()) {
    window.open(url, "_blank", "noopener");
    return null;
  }
  const parsed = new URL(url);
  try {
    if (isPhoneApp() || !isWebLink(parsed)) {
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
      return null;
    }
    const target = resolveBrowserTarget(options?.browser);
    return await call(commands.webOpenIn(parsed.href, target));
  } catch (error) {
    logError("Could not open browser URL", error);
    throw error;
  }
}

/**
 * Opens a web or `mailto:` URL. By default it launches the system handler (browser) directly so
 * sign-in, OAuth, DevTools, deployment, and system links cannot be intercepted. Pass
 * `{ allowHandlers: true }` on user-clicked content links to give consented in-IDE URL handlers
 * first chance with a short timeout fallback to the browser. Non-openable schemes are ignored.
 */
export async function openExternalUrl(url: string, options?: OpenExternalUrlOptions): Promise<void> {
  if (!isOpenable(url)) return;
  if (options?.allowHandlers) {
    const handlers = matchingUrlHandlers(url);
    const timeoutMs = Math.max(0, options.handlerTimeoutMs ?? URL_HANDLER_TIMEOUT_MS);
    if (handlers.length > 0 && timeoutMs > 0 && (await runUrlHandlers(handlers, url, Date.now() + timeoutMs))) {
      return;
    }
  }
  if (!isTauri() || isWebMode()) {
    window.open(url, "_blank", "noopener");
    return;
  }
  const parsed = new URL(url);
  try {
    if (isPhoneApp()) {
      // The phone's backend only pairs and forwards: open in the phone's own browser.
      const { openUrl } = await import("@tauri-apps/plugin-opener");
      await openUrl(url);
      return;
    }
    if (guessOs() === "linux" && isWebLink(parsed)) {
      // The Tauri opener would pass the AppImage's library paths to the system launcher.
      await call(commands.webOpen(parsed.href, null));
      return;
    }
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } catch (error) {
    logError("Could not open external URL", error);
  }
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
  const linuxDesktop = isTauri() && !isWebMode() && guessOs() === "linux";
  const pending = new WeakMap<MouseEvent, (beforeOpener?: boolean) => void>();
  const onBubble = (e: MouseEvent) => pending.get(e)?.();
  // Tauri's opener handles _blank and modified clicks on window. On Linux, route external
  // web links first, after the clicked element's own handlers have had a chance to run.
  const onDocumentClick = (e: MouseEvent) => pending.get(e)?.(true);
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
    const finish = (beforeOpener = false) => {
      if (e.defaultPrevented || !link.hasAttribute("href")) return;
      const newWindow = click && !THIS_WINDOW_TARGETS.has(link.target.toLowerCase());
      const { location } = target;
      const url = new URL(link.href, location.href);
      const sameOrigin = url.protocol === location.protocol && url.host === location.host;
      if (
        beforeOpener &&
        (sameOrigin || !isWebLink(url) || e.metaKey || e.altKey || !(newWindow || e.ctrlKey || e.shiftKey))
      ) {
        return;
      }
      clearTimeout(timer);
      cleanup();
      // Otherwise, leave new-window links for the opener or the native popup handler.
      if (newWindow && !beforeOpener) return;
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
  if (linuxDesktop) target.document.addEventListener("click", onDocumentClick);
  return () => {
    if (linuxDesktop) target.document.removeEventListener("click", onDocumentClick);
    target.removeEventListener("click", onCapture, true);
    target.removeEventListener("auxclick", onCapture, true);
    target.removeEventListener("click", onBubble);
    target.removeEventListener("auxclick", onBubble);
  };
}
