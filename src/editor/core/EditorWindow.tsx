/**
 * Lightweight editor window (`editor-<parent>-<n>`): one project file, or one tab of another
 * editor kind, in a window of its own ("Open in New Window" without a second workbench).
 */
import clsx from "clsx";
import { create } from "zustand";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { EDITOR_READY, installAuxCloseGuard, type EditorReadyResult } from "@/platform/auxWindow";
import { setContext } from "@/platform/context";
import { logError } from "@/platform/errorLog";
import { t, tx } from "@/platform/i18n";
import { loadHighlightingLevels } from "@/platform/highlightingLevels";
import { isImeKey } from "@/platform/ime";
import { commands, type EditorLaunch } from "@/platform/ipc";
import { keyClaimed } from "@/platform/keymap";
import { basename, useProject } from "@/platform/project";
import { projectLocation, restoreRemote } from "@/platform/remote";
import { usePlatform } from "@/platform/platformInfo";
import { Spinner, T, isPopupOpen } from "@/ui";
import { editorService, notifications, useContributions, type EditorInput } from "@/workbench/contributions";
import { EditorArea } from "@/workbench/EditorArea";
import { OverlayHost } from "@/workbench/OverlayHost";
import { TitleBar } from "@/workbench/TitleBar";
import { WindowResizeHandles } from "@/workbench/WindowResizeHandles";
import { useApplyTheme } from "@/workbench/theme";
import { ask } from "@/workbench/messages";
import { editorController, tabTitle } from "./controller";
import type { DocModel } from "./model/document";
import styles from "./EditorWindow.module.css";

const useEditorWindow = create<{
  path: string | null;
  title: string;
  error: string | null;
}>(() => ({ path: null, title: "", error: null }));

function showCaption(caption: string) {
  if (useEditorWindow.getState().title === caption) return;
  useEditorWindow.setState({ title: caption });
  void getCurrentWindow()
    .setTitle(caption)
    .catch(() => {});
}

async function reportReady(parent: string, result: Omit<EditorReadyResult, "label">) {
  const payload: EditorReadyResult = { label: getCurrentWindow().label, ...result };
  await emitTo(parent, EDITOR_READY, payload).catch((error) =>
    console.warn("cannot report editor window ready", error),
  );
}

/**
 * Settles this window's unsaved files before it closes. Only its own documents count: the project
 * window keeps its processes and any copy of the same file it still has open.
 */
async function settleUnsaved(models: DocModel[], project: string | null): Promise<boolean> {
  let dirty = models.filter((model) => model.getMeta().dirty);
  if (dirty.length === 0) return true;
  if (useProject.getState().settings?.files?.autoSave !== false) {
    // A failed write must not take the whole close down with it: the model that threw stays
    // dirty and the unsaved prompt below stays reachable for the other files (like the
    // manager's own autosave, which logs the failure the same way).
    await Promise.all(
      dirty.map((model) => model.save("auto").catch((e) => logError(`autosave of ${model.path} failed`, e))),
    );
    // Autosave refuses to overwrite a file changed on disk (and untitled drafts have no file to
    // write to): whatever stayed dirty asks before the close, like with autosave off.
    dirty = models.filter((model) => model.getMeta().dirty);
    if (dirty.length === 0) return true;
  }
  const answer = await ask({
    title: t("app.unsaved.title"),
    body: t("app.unsaved.body", { count: dirty.length, project: project ?? t("app.title.default") }),
    buttons: [
      { id: "discard", label: t("app.unsaved.discard") },
      { id: "save", label: t("app.unsaved.save"), primary: true },
    ],
    icon: "warning",
  });
  if (answer.button === "save") {
    await Promise.all(dirty.map((model) => model.save("explicit")));
    // A save the document refused (its file turned read-only, or newer text was typed while it
    // ran) leaves it dirty: the window stays open instead of dropping the edit.
    return models.every((model) => !model.getMeta().dirty);
  }
  return answer.button === "discard";
}

/** Loads the launch's file or tab into this window's editor. */
export function activateEditorWindow(parent: string): () => void {
  let projectName: string | null = null;
  const native = getCurrentWindow();
  let disposed = false;
  const stopClose = installAuxCloseGuard({
    parent,
    warnLabel: "editor window",
    onClose: async () => {
      const models = [...editorController().manager.byId.values()];
      await Promise.all(models.map((model) => model.sync.whenIdle()));
      const closed = await settleUnsaved(models, projectName);
      if (closed) {
        for (const model of models) model.dispose();
        await Promise.all(
          models.map((model) =>
            commands.docClose(model.doc).catch((error) => console.warn("cannot release editor document", error)),
          ),
        );
      }
      return { closed, documents: models.map((model) => model.doc) };
    },
    onError: (error) => {
      notifications().notify({ level: "error", title: tx("Could not close editor"), body: String(error) });
    },
  });
  const onCloseShortcut = (event: KeyboardEvent) => {
    if (isImeKey(event) || isPopupOpen()) return;
    if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "w" && !keyClaimed(event)) {
      event.preventDefault();
      event.stopImmediatePropagation();
      void native.close();
    }
  };
  window.addEventListener("keydown", onCloseShortcut, true);
  void (async () => {
    let path = "";
    let request: string | undefined;
    try {
      await restoreRemote();
      const launch = (await commands.windowTakeLaunch())?.editor as EditorLaunch | null | undefined;
      request = launch?.request ?? undefined;
      let input = launch?.input ? (JSON.parse(launch.input) as EditorInput) : null;
      path = launch?.path ?? input?.key ?? "";
      if (!launch || !path) throw new Error(tx("Missing editor request"));
      const project = await commands.projectCurrent();
      if (!project) throw new Error(tx("The editor’s project is no longer open"));
      projectName = project.name;
      // Other editor kinds read the project; the controller leaves its saved tabs to the main window.
      useProject.setState(input ? { project, settings: project.settings } : { settings: project.settings });
      loadHighlightingLevels(projectLocation(project.root));
      setContext("projectOpen", true);
      if (input) {
        const prepare = useContributions.getState().editorKinds.get(input.kind)?.prepareWindowInput;
        if (prepare) input = await prepare(input);
      }
      if (disposed) return;
      const selection =
        launch.line != null && launch.column != null
          ? {
              line: launch.line,
              col: launch.column,
              ...(launch.endLine != null ? { endLine: launch.endLine, endCol: launch.endColumn ?? 0 } : {}),
            }
          : undefined;
      if (input) await editorService().openInput(input, { focus: true });
      else await editorService().openFile(path, { focus: true, selection });
      useEditorWindow.setState({ path });
      const title = input ? tabTitle(input, useContributions.getState().editorKinds) : basename(path);
      showCaption(`${project.name} — ${title}`);
      if (!disposed && document.hasFocus()) void native.setFocus().catch(() => {});
      requestAnimationFrame(() => {
        if (!disposed) editorService().focus?.();
      });
      const doc = input ? undefined : editorController().manager.get(path)?.doc;
      await reportReady(parent, { path, request, ok: true, ...(doc === undefined ? {} : { doc }) });
    } catch (error) {
      const message = String(error);
      useEditorWindow.setState({ error: message });
      await reportReady(parent, { path, request, ok: false, error: message });
    }
  })();
  return () => {
    disposed = true;
    stopClose();
    window.removeEventListener("keydown", onCloseShortcut, true);
  };
}

export function EditorWindow() {
  useApplyTheme();
  const { path, title, error } = useEditorWindow();
  const os = usePlatform((s) => s.os);
  const ownTitleBar = usePlatform((s) => s.overlayTitleBar || s.framelessTitleBar);
  return (
    <main className={clsx(styles.window, os === "linux" && styles.edge)}>
      {ownTitleBar && <TitleBar minimal title={title} />}
      {error ? (
        <div className={styles.error} role="alert">
          {error}
        </div>
      ) : !path ? (
        <div className={styles.loading} role="status">
          <Spinner />
          <T>Loading…</T>
        </div>
      ) : (
        <div className={styles.body}>
          <EditorArea />
        </div>
      )}
      <OverlayHost />
      <WindowResizeHandles />
    </main>
  );
}
