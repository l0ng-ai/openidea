/**
 * Standalone Run/Debug Configurations window (`run-configs-<parent>`): loads the
 * parent's project, build model and run configurations, opens `EditConfigsDialog`
 * full-window with native window controls, and notifies the parent window when
 * configurations are saved, launched, or the window closes.
 */
import { useEffect, useRef } from "react";
import { create } from "zustand";
import { emitTo } from "@tauri-apps/api/event";
import { getCurrentWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { RunConfigsLaunch } from "@/bindings";
import { AUX_CLOSED, type AuxCloseResult } from "@/platform/auxWindow";
import { useBuildModel } from "@/platform/buildModel";
import { logError } from "@/platform/errorLog";
import { t, tx as currentText, useTx } from "@/platform/i18n";
import { call, commands, isTauri, type RunImportSource } from "@/platform/ipc";
import { useProject } from "@/platform/project";
import { isRemoteWindow } from "@/platform/remote";
import { lazyComponent } from "@/ui";
import { ask } from "@/workbench/messages";
import { OverlayHost } from "@/workbench/OverlayHost";
import { useApplyTheme, windowBackgroundHex } from "@/workbench/theme";
import { WindowResizeHandles } from "@/workbench/WindowResizeHandles";
import type { EditConfigsDialogProps, RunConfigsCloseGuard } from "./EditConfigsDialog";
import { loadConfigs } from "./store";

const EditConfigsDialog = lazyComponent<EditConfigsDialogProps>(() =>
  import("./EditConfigsDialog").then((m) => m.EditConfigsDialog),
);

const LAUNCH_EVENT = "openidea://launch";

export const RUN_CONFIGS_CHANGED = "openidea://run-configs/changed";
export const RUN_CONFIGS_CLOSED = "openidea://run-configs/closed";

export interface RunConfigsChangedPayload {
  selectedId?: string | null;
  launch?: { id: string; debug: boolean };
}

export interface RunConfigsClosedPayload {
  saved: boolean;
}

interface RunConfigsWindowState {
  parent: string | null;
  ready: boolean;
  launch: RunConfigsLaunch | null;
  launchKey: number;
}

const useRunConfigsWindow = create<RunConfigsWindowState>(() => ({
  parent: null,
  ready: false,
  launch: null,
  launchKey: 0,
}));

export async function openRunConfigsWindow(opts?: {
  target?: string | null;
  dirty?: boolean;
  importSource?: RunImportSource | null;
}): Promise<boolean> {
  if (!isTauri() || isRemoteWindow()) return false;
  try {
    await call(
      commands.windowOpenRunConfigs(
        opts?.target ?? null,
        opts?.dirty ?? false,
        opts?.importSource ?? null,
        windowBackgroundHex(),
      ),
    );
    return true;
  } catch (e) {
    logError("cannot open Run/Debug Configurations window", e);
    return false;
  }
}

export function activateRunConfigsWindow(parent: string): () => void {
  let disposed = false;
  let off: (() => void) | undefined;
  useRunConfigsWindow.setState({ parent, ready: false, launch: null, launchKey: 0 });

  void getCurrentWebviewWindow()
    .listen(LAUNCH_EVENT, async () => {
      try {
        const l = await commands.windowTakeLaunch().catch(() => null);
        if (disposed || !l?.runConfigs) return;
        await loadConfigs();
        if (disposed) return;
        useRunConfigsWindow.setState((prev) => ({
          launch: l.runConfigs ?? null,
          launchKey: prev.launchKey + 1,
        }));
      } catch (e) {
        logError("cannot refresh Run/Debug Configurations launch", e);
      }
    })
    .then((u) => (disposed ? u() : (off = u)));

  void (async () => {
    try {
      const project = await commands.projectCurrent();
      if (disposed) return;
      useProject.setState(
        project ? { project, settings: project.settings } : { project: null, settings: await commands.settingsGet() },
      );
      if (project) {
        const model = await call(commands.buildModel()).catch(() => null);
        if (!disposed) useBuildModel.setState({ root: project.root, model });
      }
      await loadConfigs();
      const l = await commands.windowTakeLaunch().catch(() => null);
      if (disposed) return;
      useRunConfigsWindow.setState({
        parent,
        ready: true,
        launch: l?.runConfigs ?? null,
        launchKey: 0,
      });
    } catch (e) {
      logError("cannot initialize Run/Debug Configurations window", e);
      if (!disposed) {
        useRunConfigsWindow.setState({ parent, ready: true, launch: null, launchKey: 0 });
      }
    }
  })();

  return () => {
    disposed = true;
    off?.();
  };
}

async function notifyClosed(parent: string, saved: boolean): Promise<void> {
  try {
    await emitTo<RunConfigsClosedPayload>(parent, RUN_CONFIGS_CLOSED, { saved });
  } catch (err) {
    logError("cannot notify parent that Run/Debug Configurations window closed", err);
    try {
      await emitTo<RunConfigsClosedPayload>(parent, RUN_CONFIGS_CLOSED, { saved });
    } catch (retryErr) {
      logError("retry failed notifying parent that Run/Debug Configurations window closed", retryErr);
    }
  }
}

export function RunConfigsWindow() {
  useApplyTheme();
  const tx = useTx();
  const { parent, ready, launch, launchKey } = useRunConfigsWindow();
  const savedAnyRef = useRef(false);
  const closedSentRef = useRef(false);
  const closingRef = useRef(false);
  const closeGuardRef = useRef<RunConfigsCloseGuard | null>(null);
  const windowTitle = tx("Run/Debug Configurations");

  useEffect(() => {
    if (!isTauri()) return;
    void getCurrentWebviewWindow()
      .setTitle(windowTitle)
      .catch(() => {});
  }, [windowTitle]);

  useEffect(() => {
    if (launch?.dirty) savedAnyRef.current = false;
  }, [launchKey, launch?.dirty]);

  const stayOpen = async (winLabel: string) => {
    if (!parent || !isTauri()) return;
    const result: AuxCloseResult = { label: winLabel, closed: false, documents: [] };
    await emitTo<AuxCloseResult>(parent, AUX_CLOSED, result).catch((err) =>
      logError("cannot report cancelled Run/Debug Configurations close", err),
    );
  };

  const closeWindow = async (force = false) => {
    if (closingRef.current) return;
    closingRef.current = true;
    const win = isTauri() ? getCurrentWebviewWindow() : null;
    try {
      const guard = closeGuardRef.current;
      if (!force && guard?.hasUnapplied()) {
        const invalid = guard.isInvalid();
        const answer = await ask({
          title: t("app.unsaved.title"),
          // The close handler outlives the render that made it, which may precede the language.
          body: t("app.unsaved.fileBody", { name: currentText("Run/Debug Configurations") }),
          buttons: invalid
            ? [{ id: "discard", label: t("app.unsaved.discard") }]
            : [
                { id: "save", label: t("app.unsaved.saveFile"), primary: true },
                { id: "discard", label: t("app.unsaved.discard") },
              ],
          focusCancel: invalid,
        });
        if (answer.button === "save") {
          const saved = await guard.saveForClose();
          if (!saved) {
            if (win) await stayOpen(win.label);
            closingRef.current = false;
            return;
          }
        } else if (answer.button !== "discard") {
          if (invalid) guard.focusFirstInvalid();
          if (win) await stayOpen(win.label);
          closingRef.current = false;
          return;
        }
      }
      if (parent && !closedSentRef.current && win) {
        closedSentRef.current = true;
        await notifyClosed(parent, savedAnyRef.current);
      }
      if (win) await win.destroy();
    } catch (e) {
      logError("cannot close Run/Debug Configurations window", e);
      if (win) await stayOpen(win.label);
      closingRef.current = false;
    }
  };

  useEffect(() => {
    closedSentRef.current = false;
    closingRef.current = false;
    if (!parent || !isTauri()) return;
    let disposed = false;
    let off: (() => void) | undefined;
    void getCurrentWebviewWindow()
      .onCloseRequested((event) => {
        event.preventDefault();
        void closeWindow(false);
      })
      .then((u) => (disposed ? u() : (off = u)));
    return () => {
      disposed = true;
      off?.();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- subscribed per parent window lifecycle
  }, [parent]);

  const handleSaved = async (payload: RunConfigsChangedPayload) => {
    savedAnyRef.current = true;
    if (!parent || !isTauri()) return;
    try {
      await emitTo<RunConfigsChangedPayload>(parent, RUN_CONFIGS_CHANGED, payload);
    } catch (e) {
      logError("cannot notify parent of run configuration changes", e);
    }
  };

  const handleRequestClose = (force = false) => {
    void closeWindow(force);
  };

  const requestedImport =
    launch?.import === "vscode" || launch?.import === "jetbrains"
      ? { source: launch.import as RunImportSource, key: launchKey }
      : null;

  return (
    <>
      {ready && parent && (
        <EditConfigsDialog
          standalone
          initialTarget={launch?.target ?? null}
          initialDirty={launch?.dirty ?? false}
          requestedImport={requestedImport}
          launchKey={launchKey}
          onSaved={handleSaved}
          onRequestClose={handleRequestClose}
          closeGuardRef={closeGuardRef}
        />
      )}
      <OverlayHost />
      <WindowResizeHandles />
    </>
  );
}
