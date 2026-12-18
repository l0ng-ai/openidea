/**
 * Android XML Layout Preview feature: registers the `res/layout*\/**.xml` text editor wrapper
 * and the `android.preview.*` workbench actions.
 */
import { activeEditor } from "@/editor/api";
import { registerActions, type Action } from "@/platform/actions";
import { lazyComponent } from "@/ui";
import { registerTextEditorWrapper } from "@/workbench/contributions";
import { AndroidPreviewLayoutActions } from "./LayoutActions";
import {
  previewTabController,
  setAndroidPreviewMode,
  useAndroidPreviewSourceHidden,
  type AndroidPreviewMode,
} from "./modes";
import { isAndroidLayoutXmlPath } from "./paths";

function resolveTargetTab(arg: unknown): string | null {
  if (typeof arg === "string" && arg) return arg;
  const ed = activeEditor();
  if (!ed?.tabId || !isAndroidLayoutXmlPath(ed.ctx.path)) return null;
  return ed.tabId;
}

function previewActions(): Action[] {
  const modeAction = (id: string, title: string, mode: AndroidPreviewMode, icon: string): Action => ({
    id,
    title,
    category: "Android Preview",
    icon,
    keywords: ["android", "layout", "xml", "preview", "design", "split"],
    when: "textEditorActive",
    enabled: ({ arg }) => resolveTargetTab(arg) !== null,
    run: ({ arg }) => {
      const tabId = resolveTargetTab(arg);
      if (tabId) setAndroidPreviewMode(tabId, mode);
    },
  });

  return [
    modeAction("android.preview.editorOnly", "Editor Only", "editor", "editor-only"),
    modeAction("android.preview.editorAndPreview", "Editor and Preview", "split", "editor-preview"),
    modeAction("android.preview.previewOnly", "Preview Only", "preview", "preview-only"),
    {
      id: "android.preview.refresh",
      title: "Refresh Android Preview",
      category: "Android Preview",
      icon: "refresh",
      keywords: ["android", "layout", "preview", "refresh", "render"],
      when: "textEditorActive",
      enabled: ({ arg }) => previewTabController(resolveTargetTab(arg)) !== undefined,
      run: ({ arg }) => {
        previewTabController(resolveTargetTab(arg))?.refresh();
      },
    },
    {
      id: "android.preview.cancel",
      title: "Cancel Android Preview",
      category: "Android Preview",
      icon: "stop",
      keywords: ["android", "layout", "preview", "cancel", "stop"],
      when: "textEditorActive",
      enabled: ({ arg }) => previewTabController(resolveTargetTab(arg))?.isRendering() ?? false,
      run: ({ arg }) => {
        previewTabController(resolveTargetTab(arg))?.cancel();
      },
    },
  ];
}

export function activate(): () => void {
  const disposers = [
    registerActions(previewActions()),
    registerTextEditorWrapper({
      id: "android.preview",
      matches: isAndroidLayoutXmlPath,
      component: lazyComponent(() => import("./AndroidPreviewEditor").then((m) => m.AndroidPreviewEditor)),
      tabActions: AndroidPreviewLayoutActions,
      useSourceHidden: useAndroidPreviewSourceHidden,
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
