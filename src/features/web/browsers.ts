/** Installed browsers, the built-in server's URLs, and per-file preview state. */
import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { hasFileType } from "@/platform/fileTypes";
import { tx } from "@/platform/i18n";
import { call, commands } from "@/platform/ipc";
import { openConfiguredBrowser } from "@/platform/openUrl";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
import { _resetInstalledBrowsersForTests, loadInstalledBrowsers, useInstalledBrowsers } from "@/platform/webBrowsers";
import { hasIcon } from "@/ui";
import { notifications } from "@/workbench/contributions";

/** Django, Jinja2 and Go templates are HTML files retyped (by the banner, or in `templates`): they keep the preview. */
const HTML_LANGUAGES = ["html", "django-html", "jinja-html", "gohtml"];
const HTML_EXTENSIONS = new Set(["html", "htm", "xhtml", "shtml"]);

/** Files that get the browser bar and the built-in preview: HTML by Settings › File Types. */
export function isHtmlPath(path: string): boolean {
  const { settings, project } = useProject.getState();
  return hasFileType(path, HTML_LANGUAGES, HTML_EXTENSIONS, settings?.files, project?.root ?? null);
}

/** Pages a browser can show, also when File Types give their extension to another language. */
export const isWebPagePath = (path: string) => isHtmlPath(path) || /\.(html?|xhtml|shtml)$/i.test(path);

/** Files a browser can show (Open In › Browser). */
export const isWebPath = (path: string) => isWebPagePath(path) || /\.svg$/i.test(path);

export const useBrowsers = useInstalledBrowsers;

/** Discovers installed browsers once per window; callers share the same request. */
export async function loadBrowsers(): Promise<void> {
  await loadInstalledBrowsers();
}

export function _resetBrowsersForTests(): void {
  _resetInstalledBrowsersForTests();
}

export const browserIcon = (id: string) => (hasIcon(`browser-${id}`) ? `browser-${id}` : "web");

/** Editor tabs showing the built-in preview beside the editor (each split pane has its own). */
export const useWebPreview = create<Record<string, boolean>>(() => ({}));

/** Paths explicitly switched to Built-in Preview; consumed reactively by `WebEditor` regardless of mount order. */
export const usePendingWebPreview = create<Record<string, boolean>>(() => ({}));

export function requestPreviewOnMount(path: string) {
  usePendingWebPreview.setState({ [ipcPath(path)]: true });
}

export function consumePreviewOnMount(path: string) {
  const key = ipcPath(path);
  usePendingWebPreview.setState((s) => {
    if (!s[key]) return s;
    const next = { ...s };
    delete next[key];
    return next;
  }, true);
}

export function clearPendingPreviews() {
  usePendingWebPreview.setState({}, true);
}

export function togglePreview(tabId: string, on = !useWebPreview.getState()[tabId]) {
  useWebPreview.setState({ [tabId]: on });
}

/** The built-in server's URL for `path`. */
export function webUrl(path: string): Promise<string> {
  return call(commands.webUrl(path));
}

/** Saves all documents (the server reads the disk), then opens `path` in `browser` or the default browser. */
export async function openInBrowser(path: string, browser: string | null = null): Promise<void> {
  try {
    await executeAction("file.save");
    const result = await openConfiguredBrowser(await webUrl(path), { browser });
    if (result?.fellBack) {
      notifications().notify({
        level: "warning",
        title: tx("Browser not found"),
        body: result.fallbackReason
          ? tx`${result.fallbackReason}. Opened in the system default browser instead.`
          : tx("Opened in the system default browser instead."),
        key: "web-open-fallback",
      });
    }
  } catch (e) {
    notifications().notify({
      level: "error",
      title: "Cannot open the browser",
      body: e instanceof Error ? e.message : String(e),
      key: "web-open",
    });
  }
}

/** Files a page can load besides markup: styles, scripts, data, images, fonts, media. */
const WEB_RESOURCE =
  /\.(css|m?js|cjs|jsx|tsx?|json|map|svg|png|jpe?g|gif|webp|avif|ico|bmp|woff2?|ttf|otf|eot|wasm|mp3|mp4|webm|ogg|wav)$/i;

/** A change to it can change what the built-in preview shows (it reloads for these only). */
export function isWebResource(path: string): boolean {
  return isHtmlPath(path) || WEB_RESOURCE.test(path);
}
