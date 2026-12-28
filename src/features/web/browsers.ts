/** Installed browsers, the built-in server's URLs, and per-file preview state. */
import { hasMachineRoute } from "@/platform/tauriCore";
import { create } from "zustand";
import { executeAction } from "@/platform/actions";
import { hasFileType } from "@/platform/fileTypes";
import { call, commands, isTauri, type Browser } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { useProject } from "@/platform/project";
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

export const useBrowsers = create<{ list: Browser[] }>(() => ({ list: [] }));

let loading: Promise<void> | null = null;

/** Discovers installed browsers once per window; callers share the same request. */
export function loadBrowsers(): Promise<void> {
  return (loading ??= (async () => {
    if (!isTauri() || hasMachineRoute()) return;
    try {
      useBrowsers.setState({ list: await call(commands.webBrowsers()) });
    } catch (e) {
      loading = null;
      console.warn("web browsers", e);
    }
  })());
}

export function _resetBrowsersForTests(): void {
  loading = null;
  useBrowsers.setState({ list: [] });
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
    await call(commands.webOpen(await webUrl(path), browser));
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
