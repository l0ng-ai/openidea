/**
 * Android XML Layout & Jetpack Compose Preview feature: registers the `res/layout*\/**.xml`
 * and `*.kt` text editor wrapper (lightweight per-tab `@Preview` detection, zero disk I/O in `matches`)
 * and the `android.preview.*` workbench actions.
 */
import { activeEditor, editorsFor, registerEditorContribution } from "@/editor/api";
import { registerActions, type Action } from "@/platform/actions";
import { lazyComponent } from "@/ui";
import {
  registerFileIconThumbnailProvider,
  registerTextEditorWrapper,
  textEditorWrapperFor,
  useTextEditorWrappers,
} from "@/workbench/contributions";
import { AndroidPreviewLayoutActions } from "./LayoutActions";
import {
  isTabPreviewAvailable,
  previewTabController,
  setAndroidPreviewMode,
  useAndroidPreviewModes,
  useAndroidPreviewSourceHidden,
  type AndroidPreviewMode,
} from "./modes";
import {
  hasComposePreviewInKotlin,
  hasImageVectorInKotlin,
  isAndroidPreviewCandidatePath,
  isAndroidPreviewXmlPath,
} from "./paths";
import { vectorPreviewGutter } from "./vectorGutter";
import { vectorFileIconThumbnailProvider } from "./vectorIconCache";

function matchesAndroidOpenWith(path: string): boolean {
  if (isAndroidPreviewXmlPath(path)) return true;
  return editorsFor(path).some((ed) => {
    const text = ed.view.state.doc.toString();
    return hasComposePreviewInKotlin(text) || hasImageVectorInKotlin(text);
  });
}

function resolveTargetTab(arg: unknown): string | null {
  if (typeof arg === "string" && arg) return arg;
  const ed = activeEditor();
  if (!ed?.tabId || !isAndroidPreviewCandidatePath(ed.ctx.path)) return null;
  const { wrappers, overrides } = useTextEditorWrappers.getState();
  if (textEditorWrapperFor(wrappers, ed.ctx.path, false, overrides)?.id !== "android.preview") return null;
  if (!isTabPreviewAvailable(useAndroidPreviewModes.getState(), ed.tabId, ed.ctx.path)) return null;
  return ed.tabId;
}

function previewActions(): Action[] {
  const modeAction = (id: string, title: string, mode: AndroidPreviewMode, icon: string): Action => ({
    id,
    title,
    category: "Android Preview",
    icon,
    keywords: ["android", "layout", "xml", "compose", "preview", "design", "split"],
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
      keywords: ["android", "layout", "compose", "preview", "refresh", "compile", "render"],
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
      keywords: ["android", "layout", "compose", "preview", "cancel", "stop"],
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
    registerFileIconThumbnailProvider(vectorFileIconThumbnailProvider),
    registerEditorContribution({
      id: "androidPreview.vectorGutter",
      order: 58,
      extensions: (ctx) => [vectorPreviewGutter(ctx)],
    }),
    registerTextEditorWrapper({
      id: "android.preview",
      title: "Android Preview",
      fallback: true,
      matches: isAndroidPreviewCandidatePath,
      matchesOpenWith: matchesAndroidOpenWith,
      component: lazyComponent(() => import("./AndroidPreviewEditor").then((m) => m.AndroidPreviewEditor)),
      tabActions: AndroidPreviewLayoutActions,
      useSourceHidden: useAndroidPreviewSourceHidden,
    }),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
