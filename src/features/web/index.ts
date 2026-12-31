/**
 * Web browsers (IDEA's Open In › Browser and the editor's browser bar): HTML
 * and SVG files open in an installed browser through the built-in server, and
 * HTML files get a built-in preview beside the editor. ⌃⇧R in an HTML editor
 * opens the default browser, like IDEA's Run for HTML files. HTML files with
 * Django template tags offer the Django Template language.
 */
import { registerActions } from "@/platform/actions";
import { getContext } from "@/platform/context";
import { onFileTypesChange } from "@/platform/fileTypes";
import { onIdeEvent } from "@/platform/ipc";
import { ipcPath } from "@/platform/paths";
import { basename, useProject } from "@/platform/project";
import { lazyComponent, type MenuItem } from "@/ui";
import {
  maybeEditorService,
  registerEditorBanner,
  registerMenuGroup,
  registerOverlay,
  registerTextEditorWrapper,
  setTextEditorWrapperOverride,
  textEditorWrapperFor,
  useTextEditorWrappers,
} from "@/workbench/contributions";
import { UrlApiConfirmHost, listenForUrlRequests } from "./UrlApiConfirm";
import { FileApiConfirmHost } from "./FileApiConfirmDialog";
import { dropFileApiConfirm, enqueueFileApiConfirm, useFileApiConfirm } from "./fileApiConfirm";
import { activeEditor, registerEditorContribution } from "@/editor/api";
import { djangoContentWatcher, djangoTemplateBanner } from "./djangoTemplates";
import {
  browserIcon,
  clearPendingPreviews,
  consumePreviewOnMount,
  isHtmlPath,
  isWebPagePath,
  isWebPath,
  loadBrowsers,
  openInBrowser,
  requestPreviewOnMount,
  togglePreview,
  useBrowsers,
  usePendingWebPreview,
  useWebPreview,
} from "./browsers";
import { tx } from "@/platform/i18n";
import { configuredDefaultBrowserName } from "@/platform/webBrowsers";
import { syncWebSettingsFromStorage, useWebSettings } from "./settings";

interface OpenArg {
  path?: string;
  browser?: string;
}

function targetPath(arg: unknown): string | null {
  if (typeof arg === "string") return arg;
  const path = (arg as OpenArg | undefined)?.path ?? getContext().editorPath;
  return typeof path === "string" ? path : null;
}

function isWebWrapperActive(path: string): boolean {
  const { wrappers, overrides } = useTextEditorWrappers.getState();
  return textEditorWrapperFor(wrappers, path, false, overrides)?.id === "web.html";
}

function enablePreviewForPath(path: string) {
  if (isWebWrapperActive(path)) requestPreviewOnMount(path);
}

async function showPreview(path: string) {
  const editor = maybeEditorService();
  if (!editor) return;
  const previousOverride = useTextEditorWrappers.getState().overrides[ipcPath(path)] ?? null;
  setTextEditorWrapperOverride(path, "web.html");
  try {
    await editor.openFile(path, { asText: true, focus: true });
    if (isWebWrapperActive(path)) requestPreviewOnMount(path);
  } catch {
    setTextEditorWrapperOverride(path, previousOverride);
    consumePreviewOnMount(path);
  }
}

/** The tab a preview button passes, or the focused HTML editor's. */
function previewTarget(arg: unknown): { tabId: string; path?: string } | undefined {
  if (typeof arg === "string") return { tabId: arg };
  const editor = activeEditor();
  return editor?.tabId && isHtmlPath(editor.ctx.path) ? { tabId: editor.tabId, path: editor.ctx.path } : undefined;
}

function browserMenu(path: string): MenuItem {
  const html = isHtmlPath(path);
  const installed = useBrowsers.getState().list;
  const defaultBrowser = useWebSettings.getState().defaultBrowser;
  const defaultName = configuredDefaultBrowserName(defaultBrowser, installed);
  const defaultIcon =
    defaultBrowser.mode === "detected" && defaultBrowser.browserId ? browserIcon(defaultBrowser.browserId) : "web";
  return {
    label: "Browser",
    icon: "web",
    submenu: [
      {
        kind: "action",
        action: "web.openInBrowser",
        arg: { path },
        label: defaultName ? tx`Default Browser (${defaultName})` : "Default Browser",
        ...(defaultName ? { verbatim: true } : {}),
        icon: defaultIcon,
      },
      { kind: "separator" },
      ...(html ? [{ label: "Built-in Preview", icon: "eye", run: () => void showPreview(path) }] : []),
      ...installed.map((b): MenuItem => ({
        label: b.name,
        verbatim: true,
        icon: browserIcon(b.id),
        run: () => void openInBrowser(path, b.id),
      })),
    ],
  };
}

export function activate(): () => void {
  const disposers = [
    syncWebSettingsFromStorage(),
    registerOverlay({ id: "web.urlApiConfirm", component: UrlApiConfirmHost }),
    listenForUrlRequests(),
    registerOverlay({ id: "web.fileApiConfirm", component: FileApiConfirmHost }),
    onIdeEvent("fileApiConfirm", (e) =>
      enqueueFileApiConfirm({ id: e.id, source: e.source, path: e.path, line: e.line }),
    ),
    onIdeEvent("fileApiConfirmDone", (e) => dropFileApiConfirm(e.id)),
    // Open tabs gain or lose the browser bar and preview when File Types change.
    onFileTypesChange(() => useTextEditorWrappers.setState((w) => ({ wrappers: new Map(w.wrappers) }))),
    useProject.subscribe((s, prev) => {
      if (s.project?.root !== prev.project?.root) clearPendingPreviews();
    }),
    useTextEditorWrappers.subscribe(({ wrappers, overrides }) => {
      const pending = usePendingWebPreview.getState();
      for (const path of Object.keys(pending)) {
        if (textEditorWrapperFor(wrappers, path, false, overrides)?.id !== "web.html") consumePreviewOnMount(path);
      }
    }),
    registerEditorBanner(djangoTemplateBanner),
    registerEditorContribution({ id: "web.djangoContent", order: 57, extensions: djangoContentWatcher }),
    registerTextEditorWrapper({
      id: "web.html",
      title: "Built-in Preview",
      fallback: true,
      matches: isHtmlPath,
      component: lazyComponent(() => import("./WebEditor").then((m) => m.WebEditor)),
      onSelected: enablePreviewForPath,
    }),
    registerActions([
      {
        id: "web.openInBrowser",
        title: "Open in Browser",
        description: "Open the HTML or SVG file in the default browser through the built-in server",
        category: "View",
        icon: "web",
        when: "projectOpen",
        keyWhen: "textEditorActive && editorLangId == html",
        keywords: ["browser", "html", "preview", "chrome", "firefox", "safari", "run"],
        run: ({ arg }) => {
          const path = targetPath(arg);
          if (path && isWebPath(path)) return openInBrowser(path, (arg as OpenArg | undefined)?.browser ?? null);
        },
      },
      {
        id: "web.togglePreview",
        title: "Built-in Preview",
        description: "Show the HTML file rendered beside the editor",
        category: "View",
        icon: "eye",
        when: "textEditorActive && editorLangId == html",
        keywords: ["browser", "html", "preview", "live"],
        toggled: () => {
          const target = previewTarget(undefined);
          if (!target?.path) return false;
          const { wrappers, overrides } = useTextEditorWrappers.getState();
          return (
            textEditorWrapperFor(wrappers, target.path, false, overrides)?.id === "web.html" &&
            !!useWebPreview.getState()[target.tabId]
          );
        },
        run: ({ arg }) => {
          const target = previewTarget(arg);
          if (!target) return;
          if (target.path) {
            const { wrappers, overrides } = useTextEditorWrappers.getState();
            if (textEditorWrapperFor(wrappers, target.path, false, overrides)?.id !== "web.html") {
              setTextEditorWrapperOverride(target.path, "web.html");
              togglePreview(target.tabId, true);
              return;
            }
          }
          togglePreview(target.tabId);
        },
      },
    ]),
    registerMenuGroup({
      id: "web.open",
      menus: ["editor", "editorTab", "projectView"],
      order: 5,
      items: (_menu, { paths, dirs }) => {
        const path = paths.length === 1 && !dirs?.[0] ? paths[0]! : null;
        if (!path || !isWebPagePath(path)) return [];
        return [
          {
            kind: "action",
            action: "web.openInBrowser",
            arg: { path },
            label: tx`Open '${basename(path)}' in Browser`,
            icon: "web",
          },
        ];
      },
    }),
    registerMenuGroup({
      id: "web.openIn",
      // The parent menus prepare the Browser submenu from the same context.
      menus: ["editor", "editorTab", "projectView", "openIn"],
      prepare: async (_menu, { paths, dirs }) => {
        const path = paths.length === 1 && !dirs?.[0] ? paths[0]! : null;
        if (path && isWebPath(path)) await loadBrowsers();
      },
      items: (menu, { paths, dirs }) =>
        menu === "openIn" && paths.length === 1 && !dirs?.[0] && isWebPath(paths[0]!) ? [browserMenu(paths[0]!)] : [],
    }),
  ];
  return () => {
    disposers.reverse().forEach((d) => d());
    clearPendingPreviews();
    useFileApiConfirm.setState({ queue: [] });
  };
}
