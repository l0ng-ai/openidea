/**
 * Non-text editors and the Markdown preview: images open in an image viewer, audio and
 * video in a media player, binary and very large files in a read-only hex view (both through file
 * editor providers consulted by `openFile`), and Markdown, reStructuredText and SVG files get IDEA's
 * Editor / Editor and Preview / Preview layouts around the text editor.
 */
import { registerActions, type Action } from "@/platform/actions";
import { getContext } from "@/platform/context";
import { hostSupports } from "@/platform/hostCommands";
import { call, commands, isErrorKind } from "@/platform/ipc";
import {
  activeEditor,
  asyncIntentionProviders,
  intentionProviders,
  registerAnchorProvider,
  registerEditorContribution,
  useEditorRegistry,
} from "@/editor/api";
import { registerLanguageSemantics } from "@/editor/lsp/semantic/languages";
import { openWithSystemApp } from "@/platform/fileManager";
import { onFileTypesChange } from "@/platform/fileTypes";
import { isArchivePath } from "@/platform/paths";
import { basename, useProject } from "@/platform/project";
import { fileIconName, lazyComponent } from "@/ui";
import {
  defaultTextEditorWrapperFor,
  editorService,
  provideMarkdownDraftEditor,
  registerEditorKind,
  registerExternalFileOpenHandler,
  registerFileEditorProvider,
  registerMenuGroup,
  registerTextEditorWrapper,
  textEditorWrapperFor,
  useTextEditorWrappers,
  type EditorInput,
} from "@/workbench/contributions";
import {
  BINARY_KIND,
  IMAGE_KIND,
  MEDIA_KIND,
  associatedApplication,
  binaryInput,
  imageInput,
  mediaInput,
  isImagePath,
  isMarkdownPath,
  isMarkdownRevision,
  isMdxPath,
  isRstPath,
  isSvgPath,
  wantsHexView,
} from "./fileKinds";
import { ImageViewer, toggleChessboard, toggleGrid, useImageViewers } from "./ImageViewer";
import { HexViewer } from "./HexViewer";
import { MediaViewer } from "./MediaViewer";
import { jsonTextKind, showJsonText } from "./jsonText";
import { isMediaPath, MAX_MEDIA_SIZE } from "./previewMedia";
import { markdownAnchorLine } from "./markdown/anchors";
import { markdownGenerateEntries } from "./markdown/generate";
import { headerSpaceInspection } from "./markdown/headerSpace";
import { linkDefinitionInspections } from "./markdown/linkDefinitionInspections";
import { linkSpacesInspection } from "./markdown/linkSpaces";
import { registerMarkdownLiveSource } from "./markdown/live";
import { pipeInCodeSpanInspection } from "./markdown/pipeInCodeSpan";
import { setMarkdownMode, useMarkdownModes, useMarkdownSourceHidden } from "./markdown/modes";
import { omitHeadingIntentions } from "./markdown/omitHeading";
import { outdatedTableInspection } from "./markdown/outdatedTable";
import { reformatTableIntentions } from "./markdown/reformatTable";
import { tableEditIntentions } from "./markdown/tableEdits";
import { tableNavigationKeys } from "./markdown/tableNavigation";
import { tableNewRow } from "./markdown/tableNewRow";
import type { LayoutMode } from "@/workbench/layoutModes";
import { registerSvgLiveSource } from "./svg/live";
import { registerRstLiveSource } from "./rst/live";
import { rstModes, RstLayoutActions } from "./rst/RstLayoutActions";
import { SvgLayoutActions, svgModes } from "./svg/SvgEditor";
import { MarkdownLayoutActions } from "./markdown/MarkdownLayoutActions";
import { markdownPreviewFontActions } from "./markdown/previewFontActions";
import { toggleMarkdownTocVisible, useMarkdownToc } from "./markdown/toc";
import { canExportMarkdown } from "./markdown/canExport";
import { canExtractImages, extractImages, EXTRACT_IMAGES, EXTRACT_IMAGES_TITLE } from "./markdown/extractImages";

const titleOf = (input: EditorInput) => basename(input.path ?? input.key);
const iconOf = (input: EditorInput) => fileIconName(titleOf(input));

const isPoint = (arg: unknown): arg is { x: number; y: number } =>
  typeof arg === "object" &&
  arg !== null &&
  typeof (arg as { x?: unknown }).x === "number" &&
  typeof (arg as { y?: unknown }).y === "number";

function imageActions(): Action[] {
  const image = (id: string, title: string, run: (arg: unknown) => void, extra: Partial<Action> = {}): Action => ({
    id,
    title,
    category: "Image",
    when: "imageViewerActive",
    keyWhen: "imageViewerFocus",
    run: ({ arg }) => run(arg),
    ...extra,
  });
  const active = () => useImageViewers.getState().active;
  return [
    image("image.zoomIn", "Zoom In", () => active()?.zoom(1), {
      icon: "zoom-in",
    }),
    image("image.zoomOut", "Zoom Out", () => active()?.zoom(-1), {
      icon: "zoom-out",
    }),
    image("image.actualSize", "Actual Size", () => active()?.actualSize(), {
      icon: "actual-size",
    }),
    image("image.fitToWindow", "Fit Zoom to Window", () => active()?.fit(), {
      icon: "maximize",
    }),
    image("image.copyImage", "Copy Image", () => active()?.copyImage(), {
      icon: "copy",
    }),
    image(
      "image.showColorPicker",
      "Show Color Picker",
      (arg) => active()?.showColorPicker(isPoint(arg) ? arg : undefined),
      {
        icon: "eyedropper",
        keywords: ["color", "colour", "pixel", "eyedropper"],
      },
    ),
    image("image.toggleChessboard", "Show Chessboard", toggleChessboard, {
      icon: "chessboard",
      keywords: ["transparency", "background"],
      toggled: () => useImageViewers.getState().chessboard,
    }),
    image("image.toggleGrid", "Show Grid", toggleGrid, {
      icon: "grid",
      keywords: ["pixel", "pixels", "lines"],
      toggled: () => useImageViewers.getState().grid,
    }),
  ];
}

const CONVERT_SVG = "image.convertSvgToPng";

/** The SVG file a PNG can be written next to: the one the Project view's menu is for, else the editor's. */
function svgToConvert(arg: unknown): string | null {
  const editor = activeEditor();
  const path =
    typeof arg === "string"
      ? arg
      : editor?.ctx.virtual || editor?.ctx.readOnly
        ? null
        : (editor?.tabPath ?? editor?.ctx.path);
  return path && isSvgPath(path) && !isArchivePath(path) && hostSupports("fs_replace_file_bytes") ? path : null;
}

function activeWrapperId(path: string, virtual = false): string | undefined {
  const { wrappers, overrides } = useTextEditorWrappers.getState();
  return textEditorWrapperFor(wrappers, path, virtual, overrides)?.id;
}

/**
 * The tab whose layout an Editor Only / Editor and Preview / Preview Only action sets: the one its
 * tab button passes, else the focused editor's when it's a Markdown, reStructuredText or SVG file.
 */
function layoutTarget(
  arg: unknown = getContext().markdownDraftTab,
): { tabId: string; set: (tabId: string, mode: LayoutMode) => void } | null {
  if (typeof arg === "string") {
    const set = svgModes.useModes.getState().byTab[arg]
      ? svgModes.set
      : rstModes.useModes.getState().byTab[arg]
        ? rstModes.set
        : setMarkdownMode;
    return { tabId: arg, set };
  }
  const editor = activeEditor();
  const path = editor?.ctx.path ?? "";
  if (!editor?.tabId) return null;
  const virtual = !!editor.ctx.virtual;
  if (isSvgPath(path)) {
    return activeWrapperId(path, virtual) === "viewers.svg" ? { tabId: editor.tabId, set: svgModes.set } : null;
  }
  if (isRstPath(path)) {
    return activeWrapperId(path, virtual) === "viewers.rst" ? { tabId: editor.tabId, set: rstModes.set } : null;
  }
  if (isMarkdownPath(path)) {
    return activeWrapperId(path, virtual) === "viewers.markdown" ? { tabId: editor.tabId, set: setMarkdownMode } : null;
  }
  if (useMarkdownModes.getState().byTab[editor.tabId]) return { tabId: editor.tabId, set: setMarkdownMode };
  return null;
}

function markdownLiveTarget(arg: unknown = getContext().markdownDraftTab): string | null {
  if (typeof arg === "string") {
    if (svgModes.useModes.getState().byTab[arg] || rstModes.useModes.getState().byTab[arg]) return null;
    for (const ed of useEditorRegistry.getState().editors) {
      if (ed.tabId === arg && isMdxPath(ed.ctx.path)) return null;
    }
    return arg;
  }
  const editor = activeEditor();
  const path = editor?.ctx.path ?? "";
  if (!editor?.tabId || isMdxPath(path)) return null;
  if (isMarkdownPath(path))
    return activeWrapperId(path, !!editor.ctx.virtual) === "viewers.markdown" ? editor.tabId : null;
  if (useMarkdownModes.getState().byTab[editor.tabId]) return editor.tabId;
  return null;
}

function isMarkdownTabTarget(arg: unknown = getContext().markdownDraftTab): boolean {
  if (typeof arg === "string") {
    return !svgModes.useModes.getState().byTab[arg] && !rstModes.useModes.getState().byTab[arg];
  }
  const editor = activeEditor();
  const path = editor?.ctx.path ?? "";
  if (!editor?.tabId) return false;
  if (isMarkdownPath(path)) return activeWrapperId(path, !!editor.ctx.virtual) === "viewers.markdown";
  return Boolean(useMarkdownModes.getState().byTab[editor.tabId]);
}

function markdownActions(): Action[] {
  const untargetedActive = (ctx: { textEditorActive?: unknown; markdownDraftTab?: unknown }) =>
    ctx.textEditorActive !== false || Boolean(ctx.markdownDraftTab);
  const mode = (id: string, title: string, m: LayoutMode, icon: string): Action => ({
    id,
    title,
    category: "Markdown",
    icon,
    keywords: ["markdown", "svg", "preview", "layout"],
    // Keyboard shortcuts apply only to the focused text/draft editor, while tab-strip buttons pass
    // an explicit `tabId` so clicking them on an inactive split still works (including on WebKit,
    // where clicking a `<button>` does not focus its pane).
    keyWhen: "textEditorActive || markdownDraftTab",
    enabled: ({ ctx, arg }) =>
      typeof arg === "string"
        ? !!layoutTarget(arg)
        : untargetedActive(ctx) && !!layoutTarget(arg ?? ctx.markdownDraftTab),
    run: ({ ctx, arg }) => {
      const target = layoutTarget(arg ?? ctx.markdownDraftTab);
      target?.set(target.tabId, m);
    },
  });
  return [
    mode("markdown.editorOnly", "Editor Only", "editor", "editor-only"),
    mode("markdown.editorAndPreview", "Editor and Preview", "split", "editor-preview"),
    {
      id: "markdown.livePreview",
      title: "Live Preview",
      category: "Markdown",
      icon: "live-preview",
      keywords: ["markdown", "live", "preview", "wysiwyg", "layout"],
      keyWhen: "textEditorActive || markdownDraftTab",
      enabled: ({ ctx, arg }) =>
        typeof arg === "string"
          ? !!markdownLiveTarget(arg)
          : untargetedActive(ctx) && !!markdownLiveTarget(arg ?? ctx.markdownDraftTab),
      run: ({ ctx, arg }) => {
        const tabId = markdownLiveTarget(arg ?? ctx.markdownDraftTab);
        if (tabId) setMarkdownMode(tabId, "live");
      },
    },
    mode("markdown.previewOnly", "Preview Only", "preview", "preview-only"),
    {
      id: "markdown.toggleTableOfContents",
      title: "Show Table of Contents",
      category: "Markdown",
      icon: "list",
      keywords: ["markdown", "toc", "outline", "headings", "sidebar", "minimap"],
      toggled: () => useMarkdownToc.getState().visible,
      enabled: ({ ctx, arg }) =>
        typeof arg === "string"
          ? isMarkdownTabTarget(arg)
          : untargetedActive(ctx) && isMarkdownTabTarget(arg ?? ctx.markdownDraftTab),
      run: () => toggleMarkdownTocVisible(),
    },
    {
      id: EXTRACT_IMAGES,
      title: EXTRACT_IMAGES_TITLE,
      category: "Markdown",
      when: "textEditorActive && !editorReadOnly",
      enabled: () => canExtractImages(),
      run: extractImages,
    },
    {
      id: "markdown.exportHtml",
      title: "Export Markdown File to HTML…",
      category: "Markdown",
      icon: "export",
      keywords: ["html", "convert", "save", "print"],
      when: "textEditorActive",
      enabled: () => canExportMarkdown(),
      run: () => import("./markdown/exportHtml").then((m) => m.exportMarkdown()),
    },
  ];
}

export function activate(): () => void {
  registerLanguageSemantics("markdown", { generate: markdownGenerateEntries });
  const disposers = [
    registerAnchorProvider(markdownAnchorLine),
    // Open tabs gain or lose the Markdown preview when File Types change.
    onFileTypesChange(() =>
      useTextEditorWrappers.setState((w) => ({
        wrappers: new Map(w.wrappers),
      })),
    ),
    // Files associated with another application (Settings › Editor › File Types)
    // win over the viewers below; a failed launch falls through to them.
    registerExternalFileOpenHandler({
      id: "viewers.associatedApps",
      order: 1,
      matches: (path) =>
        associatedApplication(path, useProject.getState().settings?.files?.associatedApplications ?? []),
      open: openWithSystemApp,
    }),
    registerEditorKind(jsonTextKind),
    registerEditorKind({
      kind: IMAGE_KIND,
      restorable: true,
      component: ImageViewer,
      title: titleOf,
      icon: iconOf,
    }),
    registerEditorKind({
      kind: BINARY_KIND,
      restorable: true,
      component: HexViewer,
      title: titleOf,
      icon: iconOf,
    }),
    registerEditorKind({
      kind: MEDIA_KIND,
      restorable: true,
      component: MediaViewer,
      title: titleOf,
      icon: iconOf,
    }),
    registerFileEditorProvider({
      id: "viewers.image",
      order: 10,
      matches: (path) =>
        isImagePath(path) && !defaultTextEditorWrapperFor(useTextEditorWrappers.getState().wrappers, path),
      resolve: imageInput,
    }),
    // Audio and video play in the media viewer; past the size it loads, they get the hex view.
    registerFileEditorProvider({
      id: "viewers.media",
      order: 20,
      matches: isMediaPath,
      resolve: async (path, ctx) => {
        const { size } = await ctx.probe();
        return size <= MAX_MEDIA_SIZE ? mediaInput(path, size) : null;
      },
    }),
    registerFileEditorProvider({
      id: "viewers.hex",
      order: 50,
      resolve: async (path, ctx) => {
        // A file that doesn't exist yet (one a template is about to create) isn't binary.
        const found = await ctx.probe().catch((e: unknown) => {
          if (isErrorKind(e, "notFound")) return null;
          throw e;
        });
        return found && wantsHexView(found) ? binaryInput(path, found) : null;
      },
    }),
    registerTextEditorWrapper({
      id: "viewers.markdown",
      title: "Markdown preview",
      fallback: true,
      keepAlive: true,
      matches: isMarkdownPath,
      matchesVirtual: isMarkdownRevision,
      component: lazyComponent(() => import("./markdown/MarkdownEditor").then((m) => m.MarkdownEditor)),
      tabActions: MarkdownLayoutActions,
      useSourceHidden: useMarkdownSourceHidden,
      findBarInSource: true,
    }),
    registerMarkdownLiveSource(),
    registerEditorContribution({
      id: "markdown.reformatTable",
      extensions: ({ language }) =>
        language === "markdown" || language === "mdx" ? intentionProviders.of(reformatTableIntentions) : [],
    }),
    registerEditorContribution({
      id: "markdown.tableEdits",
      extensions: ({ language }) =>
        language === "markdown" || language === "mdx" ? intentionProviders.of(tableEditIntentions) : [],
    }),
    registerEditorContribution({
      id: "markdown.omitHeading",
      extensions: ({ language }) => (language === "markdown" ? asyncIntentionProviders.of(omitHeadingIntentions) : []),
    }),
    registerEditorContribution({
      id: "markdown.outdatedTableOfContents",
      extensions: (doc) => (doc.language === "markdown" ? outdatedTableInspection(doc) : []),
    }),
    registerEditorContribution({
      id: "markdown.headerSpace",
      extensions: (doc) => (doc.language === "markdown" ? headerSpaceInspection(doc) : []),
    }),
    registerEditorContribution({
      id: "markdown.pipeInCodeSpan",
      extensions: (doc) => (doc.language === "markdown" ? pipeInCodeSpanInspection(doc) : []),
    }),
    registerEditorContribution({
      id: "markdown.linkSpaces",
      extensions: (doc) => (doc.language === "markdown" ? linkSpacesInspection(doc) : []),
    }),
    registerEditorContribution({
      id: "markdown.linkDefinitions",
      extensions: (doc) => (doc.language === "markdown" ? linkDefinitionInspections(doc) : []),
    }),
    registerEditorContribution({
      id: "markdown.tableNavigation",
      // After live templates, which Tab expands in a cell too.
      order: 110,
      extensions: ({ language }) => (language === "markdown" || language === "mdx" ? tableNavigationKeys : []),
    }),
    registerEditorContribution({
      id: "markdown.tableNewRow",
      extensions: ({ language }) => (language === "markdown" || language === "mdx" ? tableNewRow : []),
      diffEditExtensions: ({ language }) => (language === "markdown" || language === "mdx" ? tableNewRow : []),
    }),
    provideMarkdownDraftEditor(
      lazyComponent(() => import("./markdown/MarkdownDraftEditor").then((m) => m.MarkdownDraftEditor)),
    ),
    registerTextEditorWrapper({
      id: "viewers.svg",
      title: "SVG image",
      fallback: true,
      matches: isSvgPath,
      component: lazyComponent(() => import("./svg/SvgEditor").then((m) => m.SvgEditor)),
      tabActions: SvgLayoutActions,
      useSourceHidden: svgModes.useSourceHidden,
    }),
    registerSvgLiveSource(),
    registerTextEditorWrapper({
      id: "viewers.rst",
      title: "reStructuredText preview",
      fallback: true,
      matches: isRstPath,
      component: lazyComponent(() => import("./rst/RstEditor").then((m) => m.RstEditor)),
      tabActions: RstLayoutActions,
      useSourceHidden: rstModes.useSourceHidden,
    }),
    registerRstLiveSource(),
    registerMenuGroup({
      id: EXTRACT_IMAGES,
      menus: ["editor"],
      items: (_menu, { paths: [path] }) =>
        path === activeEditor()?.ctx.path && canExtractImages() ? [{ kind: "action", action: EXTRACT_IMAGES }] : [],
    }),
    registerMenuGroup({
      id: CONVERT_SVG,
      menus: ["projectView"],
      items: (_menu, { paths, dirs }) =>
        paths.length === 1 && !dirs?.[0] && svgToConvert(paths[0])
          ? [{ kind: "action", action: CONVERT_SVG, arg: paths[0] }]
          : [],
    }),
    registerActions([
      showJsonText,
      ...imageActions(),
      {
        id: CONVERT_SVG,
        title: "Convert to PNG",
        category: "Image",
        keywords: ["svg", "export", "raster"],
        enabled: ({ arg }) => !!svgToConvert(arg),
        run: async ({ arg }) => {
          const path = svgToConvert(arg);
          if (path) await import("./svg/convertToPng").then((m) => m.convertSvgToPng(path));
        },
      },
      ...markdownActions(),
      ...markdownPreviewFontActions(),
      {
        id: "viewers.openInHex",
        title: "Open in Hex View",
        category: "View",
        hidden: true,
        run: async ({ arg }) => {
          const target =
            typeof arg === "string"
              ? { path: arg }
              : typeof arg === "object" && arg !== null && typeof (arg as { path?: unknown }).path === "string"
                ? (arg as { path: string; size?: number; binary?: boolean })
                : null;
          if (!target) return;
          const probe =
            typeof target.size === "number" && typeof target.binary === "boolean"
              ? { size: target.size, binary: target.binary, tooLarge: true }
              : await call(commands.fsProbe(target.path));
          await editorService().openInput(binaryInput(target.path, probe));
        },
      },
    ]),
  ];
  return () => disposers.reverse().forEach((d) => d());
}
