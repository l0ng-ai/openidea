/**
 * editor/core: the text editor (CodeMirror 6), document sync with the Rust
 * backend, tabs and splits, find/replace, navigation history and the editor
 * status bar widgets. See editor/api.ts for the extension contract.
 */
import {
  provideEditorArea,
  provideEditorService,
  registerEditorBanner,
  registerOverlay,
  registerStatusItem,
  useContributions,
} from "@/workbench/contributions";
import {
  _provideCodePreview,
  _provideCopyPathChooser,
  _provideDocumentAttacher,
  _provideFieldIndent,
  _provideFieldLanguage,
  editorsFor,
} from "@/editor/api";
import { useDocMeta } from "./model/document";
import { openCopyPathChooser } from "./copyPathChooser";
import { isUntitledUri } from "@/platform/virtualDocs";
import { formatDocument } from "@/editor/lsp/format";
import { chooserTitle, locationItems, pinToFind } from "@/editor/lsp/navigation";
import { openPopup } from "@/editor/lsp/popupStore";
import { editorController, useTabs } from "./controller";
import {
  canMaximizeInSplit,
  isMaximizedInSplit,
  maximizeInSplit,
  restoreSplitLayouts,
  snapshotSplitLayouts,
} from "./splitSizes";
import { fieldLanguage, previewExtensions } from "./cm/preview";
import { fieldIndent } from "./fileTabSize";
import { customDocuments, documentDirty } from "./model/customDocuments";
import { releaseKeptViews } from "./model/slot";
import { registerEditorActions } from "./actions";
import { installMarkdownEditing } from "./cm/markdownEditing";
import { registerLibrarySourcesActions } from "./librarySources";
import { installColorScheme } from "./colorSchemeRuntime";
import { documentBanner } from "./view/Banner";
import { EditorAreaView } from "./view/EditorArea";
import { GotoLineDialog } from "./view/GotoLineDialog";
import { PasteHistoryDialogHost, registerPasteHistoryActions } from "./view/PasteHistoryDialog";
import { useNavBarPopup } from "./view/navBarState";
import { lazyWhen } from "@/ui";
import { installClipboardTracking } from "./clipboardHistory";
import { installEmbeddedDocumentHost } from "./embeddedDocuments";
import {
  CaretStatus,
  EncodingStatus,
  IndentStatus,
  LineEndingStatus,
  ReadOnlyStatus,
  StatusBarBreadcrumbs,
} from "./view/StatusItems";

const NavBarPopup = lazyWhen(
  () => useNavBarPopup((s) => s.open),
  () => import("./view/NavBarPopup").then((m) => m.NavBarPopup),
  { prefetch: true },
);

/** The workbench navigation bar (View › Appearance › Navigation Bar). */
export { Breadcrumbs } from "./view/StatusItems";

export function activate(): void | (() => void) {
  const ctrl = editorController();
  ctrl.start();
  provideEditorService({
    openFile: (path, options) => ctrl.openFile(path, options),
    openInput: (input, options) => ctrl.openInput(input, options),
    openInWindow: (input) => ctrl.openInWindow(input),
    openUntitled: (options) => ctrl.openUntitled(options),
    activePath: () => ctrl.activePath(),
    lastTextEditor: () => ctrl.lastTextEditor(),
    activeCursor: () => ctrl.activeCursor(),
    saveAll: (opts) => ctrl.saveAll(opts),
    copyAs: (path, target) => ctrl.copyAs(path, target),
    openEncoding: (path) => useDocMeta.getState()[path]?.encoding,
    dirtyDocumentIds: () => [...ctrl.manager.byId.values()].filter((m) => m.getMeta().dirty).map((m) => m.doc),
    untitledDirtyDocumentIds: () =>
      [...ctrl.manager.byId.values()].filter((m) => isUntitledUri(m.path) && m.getMeta().dirty).map((m) => m.doc),
    dirtyCustomDocumentCount: () =>
      [...customDocuments(useTabs.getState(), useContributions.getState().editorKinds).values()].filter(documentDirty)
        .length,
    focus: () => ctrl.focus(),
    openPaths: () => ctrl.openPaths(),
    onOpenTabsChange: (fn) => useTabs.subscribe(fn),
    openTabs: () => ctrl.openTabs(),
    tabInput: (paneId, tabId) => ctrl.tabInput(paneId, tabId),
    activeInput: (options) => ctrl.activeInput(options),
    onActiveInputChange: (fn, options) => ctrl.onActiveInputChange(fn, options),
    closePath: (path) => ctrl.closePath(path),
    closeInput: (key) => ctrl.closeInput(key),
    withoutNavigationHistory: (run) => ctrl.withoutNavigationHistory(run),
    reloadFromDisk: (paths) => ctrl.reloadFromDisk(paths),
    suspendAutoSave: () => ctrl.suspendAutoSave(),
    prepareClose: () => ctrl.prepareClose(),
    cancelClose: () => ctrl.cancelClose(),
    forgetSavedTabs: () => ctrl.forgetSavedTabs(),
    keepSavedTabs: () => ctrl.keepSavedTabs(),
    flushSession: () => ctrl.saveSession(),
    documentHistory: (command) => ctrl.documentHistory(command),
    chooseDeclaration: async (targets, name, anchor) =>
      openPopup({
        kind: "list",
        anchor,
        title: chooserTitle("declaration", name, targets.length),
        items: await locationItems(targets),
        pin: pinToFind(name, targets),
      }),
    reformat: async (path) => {
      const handle = editorsFor(path)[0];
      return !!handle && (await formatDocument(handle.view, { explicit: false, selectionOnly: false })).applied;
    },
    snapshotSplitLayouts: () => snapshotSplitLayouts(useTabs.getState().layout),
    canMaximizeActiveSplit: () => {
      const { layout, activePane } = useTabs.getState();
      return canMaximizeInSplit(layout, activePane);
    },
    isActiveSplitMaximized: () => {
      const { layout, activePane } = useTabs.getState();
      return isMaximizedInSplit(layout, activePane);
    },
    maximizeActiveSplit: () => {
      const { layout, activePane } = useTabs.getState();
      return maximizeInSplit(layout, activePane);
    },
    restoreSplitLayouts: (saved) => restoreSplitLayouts(useTabs.getState().layout, saved),
    releaseCaches: () => {
      releaseKeptViews();
    },
  });
  _provideDocumentAttacher((path, options) => ctrl.attachDocument(path, options));
  _provideCopyPathChooser(openCopyPathChooser);
  _provideCodePreview((path, editable) =>
    previewExtensions(path, ctrl.manager.settings()?.editor, ctrl.manager.backend, editable),
  );
  _provideFieldIndent(fieldIndent);
  _provideFieldLanguage((path) => fieldLanguage(path, ctrl.manager.backend));
  const disposers = [
    installColorScheme(),
    provideEditorArea(EditorAreaView),
    registerEditorActions(),
    installMarkdownEditing(),
    registerLibrarySourcesActions(),
    registerPasteHistoryActions(),
    registerEditorBanner(documentBanner),
    registerOverlay({ id: "editor.gotoLine", component: GotoLineDialog }),
    registerOverlay({ id: "editor.pasteHistory", component: PasteHistoryDialogHost }),
    registerOverlay({ id: "editor.navigationBar", component: NavBarPopup }),
    installClipboardTracking(),
    installEmbeddedDocumentHost((path, doc, selection) => ctrl.adoptDocument(path, doc, selection)),
    registerStatusItem({
      id: "editor.breadcrumbs",
      align: "left",
      priority: 0,
      component: StatusBarBreadcrumbs,
      title: "Navigation Bar",
    }),
    registerStatusItem({
      id: "editor.caret",
      align: "right",
      priority: 20,
      component: CaretStatus,
      title: "Line:Column Number",
      lightEdit: true,
    }),
    registerStatusItem({
      id: "editor.lineEnding",
      align: "right",
      priority: 30,
      component: LineEndingStatus,
      title: "Line Separator",
      lightEdit: true,
    }),
    registerStatusItem({
      id: "editor.encoding",
      align: "right",
      priority: 40,
      component: EncodingStatus,
      title: "File Encoding",
      lightEdit: true,
    }),
    registerStatusItem({
      id: "editor.indent",
      align: "right",
      priority: 50,
      component: IndentStatus,
      title: "Indentation",
      lightEdit: true,
    }),
    registerStatusItem({
      id: "editor.readOnly",
      align: "right",
      priority: 55,
      component: ReadOnlyStatus,
      title: "Read-only Attribute",
      lightEdit: true,
    }),
  ];
  return () => {
    disposers.reverse().forEach((d) => d());
    _provideDocumentAttacher(null);
    _provideCodePreview(null);
    _provideFieldIndent(null);
    _provideFieldLanguage(null);
    ctrl.stop();
  };
}
